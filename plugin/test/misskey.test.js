import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createMisskeyClient,
  createSettings,
  MisskeyApiError,
} from '../lib/misskey.js';

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const endpoint = new URL(url).pathname.replace(/^\/api\//, '');
    let body = init.body;
    if (typeof body === 'string' && body !== '') body = JSON.parse(body);
    calls.push({ endpoint, body, headers: init.headers, method: init.method });
    const handler = routes[endpoint];
    if (!handler) {
      return new Response(JSON.stringify({ error: `no route ${endpoint}` }), { status: 404 });
    }
    const value = await handler(body, calls);
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  impl.calls = calls;
  return impl;
}

async function fixture(routes, overrides = {}, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mugi-plugin-'));
  const socialDir = path.join(root, 'social');
  const cacheDir = path.join(root, 'cache');
  await fs.mkdir(socialDir, { recursive: true });
  const settings = {
    ...createSettings(
      {
        memoryDir: root,
        socialDir,
        cacheDir,
        host: 'https://misskey.example.com',
        token: 'test-token',
        masterId: 'master',
        masterAccount: '@owner',
      },
      {},
    ),
    ...overrides,
  };
  const fetchImpl = fakeFetch(routes);
  const client = createMisskeyClient(settings, {
    fetchImpl,
    now: options.now || (() => 1_800_000_000_000),
    sleep: async () => {},
  });
  return { root, socialDir, cacheDir, settings, client, fetchImpl };
}

test('settings derive paths and read environment values', () => {
  const settings = createSettings(
    { memoryDir: '/srv/mugi/memory' },
    {
      MISSKEY_HOST: 'https://misskey.example.com/',
      MISSKEY_MUGI_TOKEN: 'token-from-env',
      MISSKEY_OWNER_ID: 'owner-id',
      MISSKEY_OWNER_ACCOUNT: 'owner',
      XDG_CACHE_HOME: '/srv/cache',
    },
  );
  assert.equal(settings.memoryDir, '/srv/mugi/memory');
  assert.equal(settings.socialDir, '/srv/mugi/memory/files/misskey-social');
  assert.equal(settings.host, 'https://misskey.example.com');
  assert.equal(settings.token, 'token-from-env');
  assert.equal(settings.masterId, 'owner-id');
  assert.equal(settings.masterAccount, '@owner');
  assert.equal(settings.cacheDir, '/srv/cache');
});

test('settings read maintenance mode from the environment', () => {
  const settings = createSettings(
    { memoryDir: '/srv/mugi/memory' },
    { MUGI_MAINTENANCE_MODE: '1' },
  );
  assert.equal(settings.maintenanceMode, true);
});

test('settings read tool card auto approval from config and environment', () => {
  const fromConfig = createSettings(
    { memoryDir: '/srv/mugi/memory', autoApproveCards: true },
    {},
  );
  assert.equal(fromConfig.autoApproveCards, true);
  const fromEnv = createSettings(
    { memoryDir: '/srv/mugi/memory' },
    { MUGI_TOOL_CARD_AUTO_APPROVE: '1' },
  );
  assert.equal(fromEnv.autoApproveCards, true);
  const off = createSettings({ memoryDir: '/srv/mugi/memory' }, {});
  assert.equal(off.autoApproveCards, false);
});

test('api refuses non-home timelines before touching the network', async () => {
  const { client, fetchImpl } = await fixture({});
  await assert.rejects(
    client.api('notes/local-timeline', {}),
    /only the home timeline/,
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test('api sends auth and retries a 429', async () => {
  let attempts = 0;
  const { client } = await fixture({
    'i/notifications': async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: 'slow down' }), { status: 429 });
      }
      return [{ id: 'n1', type: 'mention' }];
    },
  });
  const value = await client.notifs({ limit: 5 });
  assert.deepEqual(value, [{ id: 'n1', type: 'mention' }]);
  assert.equal(attempts, 2);
});

test('api retries a 503 with Retry-After', async () => {
  let attempts = 0;
  const { client } = await fixture({
    'notes/show': async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: 'busy' }), {
          status: 503,
          headers: { 'retry-after': '0' },
        });
      }
      return { id: 'n1' };
    },
  });
  const value = await client.api('notes/show', { noteId: 'n1' });
  assert.equal(value.id, 'n1');
  assert.equal(attempts, 2);
});

test('api surfaces an HTTP error with status and detail', async () => {
  const { client } = await fixture({
    'notes/show': async () =>
      new Response(JSON.stringify({ error: 'no such note' }), { status: 404 }),
  });
  await assert.rejects(
    client.api('notes/show', { noteId: 'missing' }),
    (error) => {
      assert.ok(error instanceof MisskeyApiError);
      assert.equal(error.status, 404);
      assert.match(error.message, /no such note/);
      return true;
    },
  );
});

test('note replies with an automatic mention and records the ledger', async () => {
  const { client, socialDir, fetchImpl } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      visibility: 'public',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  const result = await client.note({
    text: 'ありがとう',
    reply: 'n1',
    visibility: 'home',
  });
  assert.equal(result.id, 'n2');
  assert.equal(result.replyAcct, '@alice');
  const create = fetchImpl.calls.find((call) => call.endpoint === 'notes/create');
  assert.equal(create.body.replyId, 'n1');
  assert.equal(create.body.text, '@alice ありがとう');
  assert.equal(create.body.visibility, 'home');
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.deepEqual(ledger.replied, ['n1']);
  assert.equal(ledger.pending_replies.length, 1);
  assert.equal(ledger.pending_replies[0].acct, '@alice');
  assert.equal(ledger.pending_replies[0].note_id, 'n2');
});

test('note refuses a duplicate reply unless forced', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({ replied: ['n1'], reactions: [], pending_replies: [] }),
  );
  await assert.rejects(client.note({ text: 'again', reply: 'n1' }), /already replied/);
});

test('note refuses a reply while another reply reservation is fresh', async () => {
  const nowMs = 1_800_000_000_000;
  const { client, socialDir } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [],
      reply_reservations: [{ note_id: 'n1', t: nowMs / 1000 - 60 }],
    }),
  );
  await assert.rejects(
    client.note({ text: 'hello', reply: 'n1' }),
    /already in progress/,
  );
});

test('note clears a stale reply reservation after an interrupted reply', async () => {
  const nowMs = 1_800_000_000_000;
  const { client, socialDir } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [],
      reply_reservations: [{ note_id: 'n1', t: nowMs / 1000 - 11 * 60 }],
    }),
  );
  const result = await client.note({ text: 'hello', reply: 'n1' });
  assert.equal(result.id, 'n2');
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.deepEqual(ledger.reply_reservations, []);
  assert.deepEqual(ledger.replied, ['n1']);
});

test('note refuses a non-mutual reply unless forced', async () => {
  const { client } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: false }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await assert.rejects(
    client.note({ text: 'hello', reply: 'n1' }),
    /not a mutual follow/,
  );
  const forced = await client.note({ text: 'hello', reply: 'n1', force: true });
  assert.equal(forced.id, 'n2');
});

test('react replaces the runtime ACK and records the reaction', async () => {
  const { client, socialDir, fetchImpl } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
      myReactions: ['👀'],
    }),
    'notes/reactions/delete': async () => null,
    'notes/reactions/create': async () => null,
  });
  const result = await client.react('n1', '👍');
  assert.deepEqual(result, { ok: true, noteId: 'n1', reaction: '👍' });
  const deletes = fetchImpl.calls.filter((call) => call.endpoint === 'notes/reactions/delete');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].body.reaction, '👀');
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.reactions.at(-1).emoji, '👍');
});

test('react refuses unknown, repeated and cooldown-blocked reactions', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
      myReactions: [],
    }),
    emojis: async () => ({ emojis: [] }),
    'notes/reactions/create': async () => null,
  });
  await assert.rejects(client.react('n1', ':missing:'), /no custom emoji/);
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [
        { t: 1_800_000_000, emoji: '👍', user: 'u1', note: 'n0' },
        { t: 1_800_000_000, emoji: '🎉', user: 'u2', note: 'n0' },
        { t: 1_800_000_000, emoji: '🔥', user: 'u2', note: 'n0' },
        { t: 1_800_000_000, emoji: '✨', user: 'u2', note: 'n0' },
        { t: 1_800_000_000, emoji: '😊', user: 'u2', note: 'n0' },
      ],
      pending_replies: [],
    }),
  );
  await assert.rejects(client.react('n1', '👍'), /last 5 reactions/);
  await assert.rejects(client.react('n1', '💯'), /within 45m/);
  const forced = await client.react('n1', '💯', { force: true });
  assert.equal(forced.ok, true);
});

test('react allows replacing the bot own ACK despite the cooldown', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      user: { id: 'u1', username: 'alice', host: null },
      myReactions: ['👀'],
    }),
    'notes/reactions/delete': async () => null,
    'notes/reactions/create': async () => null,
  });
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [{ t: 1_800_000_000, emoji: '👍', user: 'u1', note: 'n0' }],
      pending_replies: [],
    }),
  );
  const result = await client.react('n1', '🎉');
  assert.equal(result.ok, true);
});

test('checkPendingReplies penalizes ignored replies and resolves answered ones', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async ({ noteId }) => ({
      id: noteId,
      reactionCount: noteId === 'answered' ? 1 : 0,
      repliesCount: 0,
    }),
  });
  const old = 1_800_000_000 - 48 * 3600;
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [
        { note_id: 'ignored', acct: '@alice', t: old, resolved: false },
        { note_id: 'answered', acct: '@bob', t: old, resolved: false },
      ],
    }),
  );
  const results = await client.checkPendingReplies({ hours: 24 });
  assert.deepEqual(
    results.map((entry) => entry.status).sort(),
    ['ignored', 'responded'],
  );
  const affinity = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(affinity.users['@alice'].score, -2);
  assert.equal(affinity.users['@alice'].unanswered, 1);
  assert.ok(affinity.users['@alice'].last_ignored_at);
  assert.equal(affinity.users['@alice'].last, affinity.users['@alice'].last_ignored_at);
  assert.equal(affinity.users['@bob'], undefined);
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.pending_replies.every((entry) => entry.resolved), true);
});

test('checkPendingReplies clamps ignored penalties and soft-pauses consecutive ignores', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async ({ noteId }) => ({
      id: noteId,
      reactionCount: 0,
      repliesCount: 0,
    }),
  });
  const old = 1_800_000_000 - 48 * 3600;
  await fs.writeFile(
    path.join(socialDir, 'affinity.json'),
    JSON.stringify({ users: { '@carol': { score: -99, notes: '', last: null } } }),
  );
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [
        { note_id: 'ignored-1', acct: '@carol', t: old, resolved: false },
        { note_id: 'ignored-2', acct: '@carol', t: old, resolved: false },
      ],
    }),
  );
  const results = await client.checkPendingReplies({ hours: 24 });
  assert.equal(results.length, 2);
  assert.equal(results.every((entry) => entry.status === 'ignored'), true);
  const affinity = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(affinity.users['@carol'].score, -100);
  assert.equal(affinity.users['@carol'].unanswered, 2);
  assert.ok(affinity.users['@carol'].soft_pause_until);
});

test('checkPendingReplies clears unanswered state when the user responds', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async ({ noteId }) => ({
      id: noteId,
      reactionCount: 1,
      repliesCount: 0,
    }),
  });
  const old = 1_800_000_000 - 48 * 3600;
  await fs.writeFile(
    path.join(socialDir, 'affinity.json'),
    JSON.stringify({
      users: {
        '@dave': {
          score: 10,
          notes: '',
          last: null,
          unanswered: 2,
          soft_pause_until: new Date(1_800_000_000_000 + 3600_000).toISOString(),
        },
      },
    }),
  );
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [{ note_id: 'answered', acct: '@dave', t: old, resolved: false }],
    }),
  );
  const results = await client.checkPendingReplies({ hours: 24 });
  assert.equal(results[0].status, 'responded');
  const affinity = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(affinity.users['@dave'].score, 10);
  assert.equal(affinity.users['@dave'].unanswered, undefined);
  assert.equal(affinity.users['@dave'].soft_pause_until, undefined);
});

test('bumpAffinity with a non-negative delta clears unanswered state and resolves pending replies', async () => {
  const { client, socialDir } = await fixture({});
  const old = 1_800_000_000 - 48 * 3600;
  await fs.writeFile(
    path.join(socialDir, 'affinity.json'),
    JSON.stringify({
      users: {
        '@erin': {
          score: 20,
          notes: '',
          last: null,
          unanswered: 2,
          soft_pause_until: new Date(1_800_000_000_000 + 3600_000).toISOString(),
        },
      },
    }),
  );
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [{ note_id: 'out', acct: '@erin', t: old, resolved: false }],
    }),
  );
  const result = await client.bumpAffinity('@erin', { delta: 3 });
  assert.equal(result['@erin'].score, 22);
  assert.equal(result['@erin'].plus_total, 2);
  assert.equal(result['@erin'].unanswered, undefined);
  assert.equal(result['@erin'].soft_pause_until, undefined);
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.pending_replies[0].resolved, true);
});

test('checkPendingReplies defaults to a 24 hour threshold', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async ({ noteId }) => ({
      id: noteId,
      reactionCount: 0,
      repliesCount: 0,
    }),
  });
  const nowMs = 1_800_000_000_000;
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [
        { note_id: 'old', acct: '@gina', t: (nowMs - 25 * 3600 * 1000) / 1000, resolved: false },
        { note_id: 'new', acct: '@gina', t: (nowMs - 12 * 3600 * 1000) / 1000, resolved: false },
      ],
    }),
  );
  const results = await client.checkPendingReplies();
  assert.deepEqual(results.map((entry) => entry.note_id), ['old']);
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.pending_replies.find((entry) => entry.note_id === 'old').ignored, true);
  assert.equal(ledger.pending_replies.find((entry) => entry.note_id === 'new').resolved, false);
  const affinity = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(affinity.users['@gina'].score, -2);
});

test('checkPendingReplies caps ignored penalties at -4 per day', async () => {
  const { client, socialDir } = await fixture({
    'notes/show': async ({ noteId }) => ({
      id: noteId,
      reactionCount: 0,
      repliesCount: 0,
    }),
  });
  const old = 1_800_000_000 - 48 * 3600;
  await fs.writeFile(
    path.join(socialDir, 'affinity.json'),
    JSON.stringify({ users: { '@henry': { score: 10, notes: '', last: null } } }),
  );
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({
      replied: [],
      reactions: [],
      pending_replies: [
        { note_id: 'ignored-1', acct: '@henry', t: old, resolved: false },
        { note_id: 'ignored-2', acct: '@henry', t: old, resolved: false },
        { note_id: 'ignored-3', acct: '@henry', t: old, resolved: false },
      ],
    }),
  );
  const results = await client.checkPendingReplies({ hours: 24 });
  assert.equal(results.length, 3);
  assert.equal(results.every((entry) => entry.status === 'ignored'), true);
  const affinity = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(affinity.users['@henry'].score, 6);
  assert.equal(affinity.users['@henry'].ignored_penalty_total, 4);
  assert.equal(affinity.users['@henry'].unanswered, 3);
  assert.ok(affinity.users['@henry'].soft_pause_until);
});

test('bumpAffinity caps positive deltas at +2 per day and resets the next day', async () => {
  let nowMs = 1_800_000_000_000;
  const { client, socialDir } = await fixture({}, {}, { now: () => nowMs });
  const first = await client.bumpAffinity('@frank', { delta: 3 });
  assert.equal(first['@frank'].score, 2);
  assert.equal(first['@frank'].plus_total, 2);
  const second = await client.bumpAffinity('@frank', { delta: 2 });
  assert.equal(second['@frank'].score, 2);
  nowMs += 24 * 60 * 60 * 1000;
  const third = await client.bumpAffinity('@frank', { delta: 2 });
  assert.equal(third['@frank'].score, 4);
  assert.equal(third['@frank'].plus_total, 2);
  const stored = JSON.parse(await fs.readFile(path.join(socialDir, 'affinity.json'), 'utf8'));
  assert.equal(stored.users['@frank'].score, 4);
});

test('affinity caps consume only the applied amount near the score bounds', async () => {
  const { client, socialDir } = await fixture({});
  await fs.writeFile(
    path.join(socialDir, 'affinity.json'),
    JSON.stringify({ users: { '@ivan': { score: 99, notes: '', last: null } } }),
  );
  const result = await client.bumpAffinity('@ivan', { delta: 5 });
  assert.equal(result['@ivan'].score, 100);
  assert.equal(result['@ivan'].plus_total, 1);
});

test('searchEmoji filters sensitive, category and query terms', async () => {
  const { client } = await fixture({
    emojis: async () => ({
      emojis: [
        { name: 'arigato', aliases: ['thanks'], category: 'greeting' },
        { name: 'thanks2', aliases: [], category: 'greeting' },
        { name: 'secret', aliases: [], category: 'えち' },
      ],
    }),
  });
  const result = await client.searchEmoji({ query: ['thanks'] });
  assert.deepEqual(
    result.matches.map((entry) => entry.name),
    ['arigato', 'thanks2'],
  );
  const nsfw = await client.searchEmoji({ query: ['secret'], nsfw: true });
  assert.deepEqual(nsfw.matches.map((entry) => entry.name), ['secret']);
});

test('thread returns the note and its direct children', async () => {
  const { client } = await fixture({
    'notes/show': async () => ({ id: 'n1' }),
    'notes/children': async () => [{ id: 'n2' }, { id: 'n3' }],
  });
  const result = await client.thread({ noteId: 'n1' });
  assert.equal(result.note.id, 'n1');
  assert.equal(result.children.length, 2);
});

test('thread includes ancestors up to the configured depth', async () => {
  const notes = {
    n1: { id: 'n1', replyId: 'n2' },
    n2: { id: 'n2', replyId: 'n3' },
    n3: { id: 'n3', replyId: null },
  };
  const { client } = await fixture({
    'notes/show': async ({ noteId }) => notes[noteId],
    'notes/children': async () => [],
  });
  const result = await client.thread({ noteId: 'n1' });
  assert.deepEqual(result.ancestors.map((note) => note.id), ['n3', 'n2']);
});

test('note refuses a secret value before posting', async () => {
  const { client, fetchImpl } = await fixture(
    {
      'notes/create': async () => ({ createdNote: { id: 'n2' } }),
    },
    { token: 'super-secret-token-12345' },
  );
  await assert.rejects(
    client.note({ text: 'token is super-secret-token-12345' }),
    /secret/,
  );
  assert.equal(fetchImpl.calls.some((call) => call.endpoint === 'notes/create'), false);
});

test('note rejects uploads outside the allowed directories', async () => {
  const { client, root, fetchImpl } = await fixture({
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  const forbidden = path.join(root, 'private', 'secret.txt');
  await fs.mkdir(path.dirname(forbidden), { recursive: true });
  await fs.writeFile(forbidden, 'secret');
  await assert.rejects(client.note({ file: [forbidden] }), /allowed/);
  assert.equal(fetchImpl.calls.some((call) => call.endpoint === 'drive/files/create'), false);
});

test('note uploads files from the sandbox directory', async () => {
  const { client, socialDir, fetchImpl } = await fixture({
    'drive/files/create': async () => ({ id: 'file1' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  const allowed = path.join(socialDir, 'sandbox', 'pic.png');
  await fs.mkdir(path.dirname(allowed), { recursive: true });
  await fs.writeFile(allowed, 'image');
  await client.note({ text: '見て', file: [allowed] });
  const create = fetchImpl.calls.find((call) => call.endpoint === 'notes/create');
  assert.deepEqual(create.body.fileIds, ['file1']);
});

test('note clamps reply visibility to the parent note', async () => {
  const { client, fetchImpl } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      visibility: 'followers',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await client.note({ text: 'hello', reply: 'n1', visibility: 'public' });
  const create = fetchImpl.calls.find((call) => call.endpoint === 'notes/create');
  assert.equal(create.body.visibility, 'followers');
});

test('note inherits visible users for a specified parent note', async () => {
  const { client, fetchImpl } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      visibility: 'specified',
      visibleUserIds: ['u1'],
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await client.note({ text: 'hello', reply: 'n1', visibility: 'public' });
  const create = fetchImpl.calls.find((call) => call.endpoint === 'notes/create');
  assert.equal(create.body.visibility, 'specified');
  assert.deepEqual(create.body.visibleUserIds, ['u1']);
});

test('note refuses more than three mentions', async () => {
  const { client, fetchImpl } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      visibility: 'public',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  await assert.rejects(
    client.note({ text: '@bob @carol @dave', reply: 'n1' }),
    /mentions/,
  );
  assert.equal(fetchImpl.calls.some((call) => call.endpoint === 'notes/create'), false);
});

test('note does not enforce a daily note limit', async () => {
  const { client, socialDir } = await fixture({
    'notes/create': async () => ({ createdNote: { id: 'n2' } }),
  });
  const day = new Date(1_800_000_000_000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Tokyo',
  });
  await fs.writeFile(
    path.join(socialDir, 'ledger.json'),
    JSON.stringify({ note_daily: { day, count: 30 } }),
  );
  const result = await client.note({ text: 'hello' });
  assert.equal(result.id, 'n2');
});

test('concurrent replies to the same note do not duplicate', async () => {
  const { client } = await fixture({
    'notes/show': async () => ({
      id: 'n1',
      visibility: 'public',
      user: { id: 'u1', username: 'alice', host: null },
    }),
    'users/relation': async () => [{ isFollowing: true, isFollowed: true }],
    i: async () => ({ username: 'mugi' }),
    'notes/create': async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { createdNote: { id: 'n2' } };
    },
  });
  const results = await Promise.allSettled([
    client.note({ text: 'first', reply: 'n1' }),
    client.note({ text: 'second', reply: 'n1' }),
  ]);
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 1);
  assert.equal(results.filter((entry) => entry.status === 'rejected').length, 1);
});

test('follow requires explicit owner approval', async () => {
  const oldDate = '2020-01-01T00:00:00.000Z';
  const routes = {
    'users/show': async () => ({
      id: 'u1',
      username: 'alice',
      host: null,
      isBot: false,
      createdAt: oldDate,
      notesCount: 5,
    }),
    'users/notes': async () => [{ id: 'n1', text: 'こんにちは' }],
    'users/relation': async () => ({ isFollowing: false, isFollowed: false }),
    'following/create': async () => null,
  };
  const { client, socialDir } = await fixture(routes);
  await assert.rejects(
    client.follow('@alice'),
    /autonomous follows are disabled/,
  );
  const result = await client.follow('@alice', { force: true });
  assert.equal(result.ok, true);
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.follows.length, 1);
});

test('follow back still requires owner approval', async () => {
  const routes = {
    'users/show': async () => ({
      id: 'u1',
      username: 'alice',
      host: null,
      isBot: false,
      createdAt: '2020-01-01T00:00:00.000Z',
      notesCount: 5,
    }),
    'users/notes': async () => [{ id: 'n1', text: 'こんにちは' }],
    'users/relation': async () => ({ isFollowing: false, isFollowed: true }),
    'following/create': async () => null,
  };
  const { client, socialDir } = await fixture(routes);
  await assert.rejects(
    client.follow('@alice'),
    /autonomous follows are disabled/,
  );
  const result = await client.follow('@alice', { force: true });
  assert.equal(result.ok, true);
  const ledger = JSON.parse(await fs.readFile(path.join(socialDir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.follows.length, 1);
});
