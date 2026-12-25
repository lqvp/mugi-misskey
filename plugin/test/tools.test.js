import assert from 'node:assert/strict';
import test from 'node:test';

import { buildMugiTools } from '../lib/tools.js';

function defineTool(definition) {
  return definition;
}

function fakeClient(overrides = {}) {
  const calls = [];
  const record = (name) => async (...args) => {
    calls.push({ name, args });
    return { ok: true };
  };
  return {
    calls,
    notifs: record('notifs'),
    thread: record('thread'),
    note: record('note'),
    react: record('react'),
    unreact: record('unreact'),
    searchEmoji: record('searchEmoji'),
    timeline: record('timeline'),
    relation: record('relation'),
    follow: record('follow'),
    unfollow: record('unfollow'),
    user: record('user'),
    bumpAffinity: record('bumpAffinity'),
    checkPendingReplies: record('checkPendingReplies'),
    api: record('api'),
    ...overrides,
  };
}

test('buildMugiTools registers the expected tool names', () => {
  const tools = buildMugiTools({ defineTool, client: fakeClient() });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      'mugi_notifs',
      'mugi_thread',
      'mugi_note',
      'mugi_react',
      'mugi_unreact',
      'mugi_emoji',
      'mugi_tl',
      'mugi_relation',
      'mugi_follow',
      'mugi_unfollow',
      'mugi_user',
      'mugi_aff',
      'mugi_check_replies',
      'mugi_api',
      'mugi_fetch',
      'mugi_exec',
      'mugi_tool',
    ],
  );
});

test('maintenance mode disables every mugi_* tool before it reaches the client', async () => {
  const client = fakeClient({ maintenanceMode: true });
  const tools = buildMugiTools({ defineTool, client });
  for (const tool of tools) {
    await assert.rejects(
      tool.execute({}, {}),
      /Misskey tools are disabled in maintenance mode/,
    );
  }
  assert.deepEqual(client.calls, []);
});

test('mugi_notifs and mugi_thread forward their arguments', async () => {
  const client = fakeClient();
  const tools = buildMugiTools({ defineTool, client });
  const notifs = tools.find((tool) => tool.name === 'mugi_notifs');
  const thread = tools.find((tool) => tool.name === 'mugi_thread');
  await notifs.execute({ limit: 5 }, {});
  await thread.execute({ note_id: 'n1', limit: 7 }, {});
  assert.deepEqual(client.calls[0], { name: 'notifs', args: [{ limit: 5, signal: undefined }] });
  assert.deepEqual(client.calls[1], {
    name: 'thread',
    args: [{ noteId: 'n1', limit: 7, maxAncestors: 6, signal: undefined }],
  });
});

test('mugi_note maps snake_case parameters to the client', async () => {
  const client = fakeClient();
  const tools = buildMugiTools({ defineTool, client });
  const note = tools.find((tool) => tool.name === 'mugi_note');
  await note.execute(
    {
      text: 'hello',
      reply: 'n1',
      local_only: true,
      to: ['@alice'],
      file: ['/tmp/a.png'],
    },
    {},
  );
  assert.deepEqual(client.calls[0].args[0], {
    text: 'hello',
    cw: undefined,
    visibility: 'public',
    reply: 'n1',
    renote: undefined,
    force: false,
    localOnly: true,
    to: ['@alice'],
    file: ['/tmp/a.png'],
  });
});

test('mugi_react maps keep_ack and force', async () => {
  const client = fakeClient();
  const tools = buildMugiTools({ defineTool, client });
  const react = tools.find((tool) => tool.name === 'mugi_react');
  await react.execute({ note_id: 'n1', reaction: '👍', keep_ack: true }, {});
  assert.deepEqual(client.calls[0].args, [
    'n1',
    '👍',
    { force: false, keepAck: true, signal: undefined },
  ]);
});

test('mugi_unreact and mugi_follow forward their arguments', async () => {
  const client = fakeClient();
  const tools = buildMugiTools({ defineTool, client });
  const unreact = tools.find((tool) => tool.name === 'mugi_unreact');
  const follow = tools.find((tool) => tool.name === 'mugi_follow');
  const unfollow = tools.find((tool) => tool.name === 'mugi_unfollow');
  await unreact.execute({ note_id: 'n1', reaction: '👍' }, {});
  await follow.execute({ acct: '@alice@example.com' }, {});
  await unfollow.execute({ acct: '@alice@example.com' }, {});
  assert.deepEqual(client.calls[0].args, ['n1', '👍', { signal: undefined }]);
  assert.deepEqual(client.calls[1].args, [
    '@alice@example.com',
    { force: false, signal: undefined },
  ]);
  assert.deepEqual(client.calls[2].args, ['@alice@example.com', { signal: undefined }]);
});

test('compact output is the default for read tools and raw restores full JSON', async () => {
  const user = {
    id: 'u1',
    username: 'alice',
    host: null,
    name: 'Alice',
    isBot: false,
    avatarUrl: 'https://example.com/avatar.png',
    description: 'hello',
  };
  const note = {
    id: 'n1',
    text: 'hi',
    visibility: 'public',
    user,
    avatarUrl: 'https://example.com/note.png',
  };
  const notification = {
    id: 'notif1',
    type: 'mention',
    user,
    note,
    extra: 'drop-me',
  };
  const client = fakeClient({
    notifs: async () => [notification],
    timeline: async () => [note],
    thread: async () => ({ note, ancestors: [note], children: [note] }),
    user: async () => ({ user, notes: [note] }),
  });
  const tools = buildMugiTools({ defineTool, client });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  const notifs = await byName.mugi_notifs.execute({}, {});
  assert.equal(notifs.includes('\n'), false);
  assert.equal(JSON.parse(notifs)[0].extra, undefined);
  const notifsRaw = await byName.mugi_notifs.execute({ raw: true }, {});
  assert.equal(JSON.parse(notifsRaw)[0].extra, 'drop-me');

  const tl = JSON.parse(await byName.mugi_tl.execute({}, {}));
  assert.equal(tl[0].avatarUrl, undefined);
  assert.equal(JSON.parse(await byName.mugi_tl.execute({ raw: true }, {}))[0].avatarUrl, 'https://example.com/note.png');

  const thread = JSON.parse(await byName.mugi_thread.execute({ note_id: 'n1' }, {}));
  assert.equal(thread.note.avatarUrl, undefined);
  assert.equal(thread.ancestors.length, 1);
  assert.equal(thread.children.length, 1);
  const threadRaw = JSON.parse(await byName.mugi_thread.execute({ note_id: 'n1', raw: true }, {}));
  assert.equal(threadRaw.note.avatarUrl, 'https://example.com/note.png');

  const userResult = JSON.parse(await byName.mugi_user.execute({ acct: '@alice' }, {}));
  assert.equal(userResult.user.avatarUrl, undefined);
  assert.equal(userResult.notes.length, 1);
  const userRaw = JSON.parse(await byName.mugi_user.execute({ acct: '@alice', raw: true }, {}));
  assert.equal(userRaw.user.avatarUrl, 'https://example.com/avatar.png');
});

test('mugi_api parses a JSON string and rejects a non-object', async () => {
  const client = fakeClient();
  const tools = buildMugiTools({ defineTool, client });
  const api = tools.find((tool) => tool.name === 'mugi_api');
  await api.execute({ endpoint: 'i', params: '{"x":1}' }, {});
  assert.deepEqual(client.calls[0].args, ['i', { x: 1 }, { auth: true, signal: undefined }]);
  await assert.rejects(
    api.execute({ endpoint: 'i', params: '[]' }, {}),
    /params must be a JSON object/,
  );
});
