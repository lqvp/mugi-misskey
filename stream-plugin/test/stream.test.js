import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHANNEL_ID,
  createStatusWriter,
  createStream,
  streamUrl,
  toWebhookPayload,
} from '../lib/stream.js';
import { createStreamPlugin } from '../index.js';

const HOST = 'https://misskey.example.com/';
const TOKEN = 'dummy-token';

test('streamUrl converts the host and adds the token', () => {
  const url = new URL(streamUrl(HOST, TOKEN));
  assert.equal(url.protocol, 'wss:');
  assert.equal(url.host, 'misskey.example.com');
  assert.equal(url.pathname, '/streaming');
  assert.equal(url.searchParams.get('i'), TOKEN);
  assert.equal(streamUrl('http://misskey.example.com', TOKEN).startsWith('ws://'), true);
});

test('toWebhookPayload maps notification types and strips the original type', () => {
  const mention = toWebhookPayload(
    {
      id: 'notification1',
      type: 'mention',
      user: { id: 'user1', username: 'owner' },
      note: { id: 'note1', text: 'hello' },
    },
    HOST,
  );
  assert.equal(mention.server, 'https://misskey.example.com');
  assert.equal(mention.type, 'mention');
  assert.equal(mention.eventId, 'notification1');
  assert.equal(mention.body.type, undefined);
  assert.equal(mention.body.note.id, 'note1');

  const follow = toWebhookPayload(
    { id: 'notification2', type: 'follow', user: { id: 'user2' } },
    HOST,
  );
  assert.equal(follow.type, 'followed');
  assert.equal(follow.body.user.id, 'user2');

  const reaction = toWebhookPayload(
    { id: 'notification3', type: 'reaction', reaction: 'like', user: { id: 'user3' } },
    HOST,
  );
  assert.equal(reaction.type, 'reaction');
  assert.equal(reaction.body.reaction, 'like');

  assert.equal(toWebhookPayload({ id: 'x', type: 'pollEnded' }, HOST), null);
});

test('createStream subscribes to main and enqueues notifications', async () => {
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      FakeWebSocket.last = this;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.onclose?.({});
    }
  }
  const statuses = [];
  const enqueued = [];
  const opens = [];
  const stream = createStream({
    WebSocketImpl: FakeWebSocket,
    host: HOST,
    token: TOKEN,
    enqueue: async (payload) => {
      enqueued.push(payload);
      return { queued: true, duplicate: false };
    },
    logger: { info() {}, warn() {}, error() {} },
    onStatus: (update) => statuses.push(update),
    onOpen: (update) => opens.push(update),
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
  });

  stream.start();
  FakeWebSocket.last.onopen();
  assert.deepEqual(FakeWebSocket.last.sent, [
    { type: 'connect', body: { channel: 'main', id: CHANNEL_ID, pong: true } },
  ]);
  assert.equal(stream.getState().connected, true);
  assert.equal(statuses.some((update) => update.connected === true), true);
  assert.deepEqual(opens, [{ connected: true }]);

  FakeWebSocket.last.onmessage({
    data: JSON.stringify({
      type: 'channel',
      body: {
        id: CHANNEL_ID,
        type: 'notification',
        body: {
          id: 'notification1',
          type: 'reply',
          user: { id: 'user1' },
          note: { id: 'note1', text: 'hello' },
        },
      },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].type, 'reply');
  assert.equal(enqueued[0].eventId, 'notification1');
  assert.equal(enqueued[0].body.note.id, 'note1');
  assert.equal(statuses.some((update) => update.eventAt !== undefined), true);

  stream.stop();
  assert.equal(stream.getState().connected, false);
});

test('createStream schedules a reconnect after close', () => {
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      FakeWebSocket.created.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.onclose?.({});
    }
  }
  FakeWebSocket.created = [];
  let reconnect;
  const stream = createStream({
    WebSocketImpl: FakeWebSocket,
    host: HOST,
    token: TOKEN,
    enqueue: async () => ({ queued: true }),
    logger: { info() {}, warn() {}, error() {} },
    setTimeoutFn: (fn, wait) => {
      reconnect = { fn, wait };
      return { unref() {} };
    },
    clearTimeoutFn: () => {},
  });
  stream.start();
  FakeWebSocket.created[0].onclose();
  assert.equal(FakeWebSocket.created.length, 1);
  assert.equal(reconnect.wait, 1000);
  reconnect.fn();
  assert.equal(FakeWebSocket.created.length, 2);
  stream.stop();
});

test('createStatusWriter writes connection and event timestamps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-stream-'));
  const file = path.join(dir, 'stream_status.json');
  const writer = createStatusWriter({
    path: file,
    intervalMs: 60000,
    now: () => 1000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  writer.start();
  writer.onStatus({ connected: true });
  writer.onStatus({ eventAt: 900 });
  writer.stop();
  const status = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(status.connected, false);
  assert.equal(status.connected_at, 1000);
  assert.equal(status.last_event_at, 900);
  assert.equal(status.updated_at, 1000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createStreamPlugin starts and stops the injected stream and status writer', () => {
  const calls = [];
  const fakeStream = {
    start() { calls.push('stream-start'); },
    stop() { calls.push('stream-stop'); },
  };
  const fakeStatus = {
    start() { calls.push('status-start'); },
    stop() { calls.push('status-stop'); },
    onStatus() {},
  };
  const plugin = createStreamPlugin(
    { logger: { info() {}, warn() {}, error() {} } },
    { stream: fakeStream, status: fakeStatus },
  );
  plugin.start();
  plugin.stop();
  assert.deepEqual(calls, [
    'status-start',
    'stream-start',
    'stream-stop',
    'status-stop',
  ]);
});
