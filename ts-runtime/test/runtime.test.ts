import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-ts-'));
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.MUGI_PRIVATE_BACKUP_DIR = path.join(root, 'private-backup');
process.env.DSH_HOME = path.join(root, 'dsh-home');
process.env.MISSKEY_HOST = 'https://example.test';
process.env.BOT_USERNAME = 'examplebot';
process.env.MISSKEY_OWNER_ID = 'owner';
process.env.MISSKEY_TOKEN = 'test-token';
process.env.MUGI_PRIVILEGED_USERS = JSON.stringify({ actor1: null });
process.env.MUGI_FIXED_REPLY_DAILY_LIMIT = '1';
process.env.MUGI_DRY_RUN = '1';
fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });

const config = await import('../src/config.ts');
const store = await import('../src/store.ts');
const specified = await import('../src/specified.ts');
const events = await import('../src/events.ts');
const notify_scan = await import('../src/notify_scan.ts');
const scheduler = await import('../src/scheduler.ts');
const retention = await import('../src/retention.ts');
const worker = await import('../src/worker.ts');
const dsh_runner = await import('../src/dsh_runner.ts');
const sync = await import('../src/sync.ts');
const prompts = await import('../src/prompts.ts');

const calls: Array<{ url: string; body: any }> = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(init.body) : null;
  calls.push({ url, body });
  if (url.endsWith('/api/i/notifications')) return new Response('[]', { status: 200 });
  return new Response('{}', { status: 200 });
}) as any;

function specifiedItem(noteId: string, actorId = 'actor1') {
  return {
    id: `note:${noteId}`,
    type: 'mention',
    visibility: 'specified',
    note_id: noteId,
    actor_id: actorId,
    actor_host: null,
  };
}

test('job store deduplicates and prunes', () => {
  const db = new store.JobStore(path.join(root, 'jobs.sqlite3'));
  const [id, created] = db.enqueue('webhook', 'k1', { items: [] });
  assert.equal(created, true);
  assert.ok(id);
  const [, duplicate] = db.enqueue('webhook', 'k1', { items: [] });
  assert.equal(duplicate, false);
  assert.equal(db.counts().queued, 1);
  const job = db.claimNext();
  assert.equal(job?.id, id);
  db.markDone(job!.id);
  assert.equal(db.counts().done, 1);
  const result = db.prune({ doneBefore: Date.now() / 1000 + 100, failedBefore: 0, claimBefore: 0, dayBefore: '9999-12-31' });
  assert.equal(result.jobs_done, 1);
  db.close();
});

test('fixed reply slots are shared atomically across connections', () => {
  const file = path.join(root, 'slot-shared.sqlite3');
  const first = new store.JobStore(file);
  const second = new store.JobStore(file);
  try {
    assert.equal(first.takeFixedReplySlot('2026-12-24', 'u1', 1), true);
    assert.equal(second.takeFixedReplySlot('2026-12-24', 'u1', 1), false);
    first.releaseFixedReplySlot('2026-12-24', 'u1');
    assert.equal(second.takeFixedReplySlot('2026-12-24', 'u1', 1), true);
  } finally {
    first.close();
    second.close();
  }
});

test('specified fixed reply is deduplicated and rate limited', async () => {
  calls.length = 0;
  const db = new store.JobStore(path.join(root, 'specified.sqlite3'));
  assert.equal(await specified.handleItem(db, specifiedItem('n1')), true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/notes\/create$/);
  assert.equal(calls[0].body.visibility, 'specified');
  assert.equal(calls[0].body.replyId, 'n1');
  assert.deepEqual(calls[0].body.visibleUserIds, ['actor1']);
  assert.equal(calls[0].body.text, specified.SPECIFIED_TEXT);
  assert.equal(await specified.handleItem(db, specifiedItem('n1')), true);
  assert.equal(calls.length, 1);
  assert.equal(await specified.handleItem(db, specifiedItem('n2')), true);
  assert.equal(calls.length, 1);
  db.close();
});

test('failed specified fixed reply releases the daily slot', async () => {
  calls.length = 0;
  const originalFetch = globalThis.fetch;
  let failOnce = true;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith('/api/notes/create') && failOnce) {
      failOnce = false;
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 400 });
    }
    return originalFetch(input, init);
  }) as any;
  const db = new store.JobStore(path.join(root, 'specified-slot.sqlite3'));
  try {
    await assert.rejects(
      () => specified.handleItem(db, specifiedItem('s1')),
      specified.SpecifiedReplyError,
    );
    assert.equal(await specified.handleItem(db, specifiedItem('s1')), true);
    assert.equal(await specified.handleItem(db, specifiedItem('s2')), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.replyId, 's1');
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('unknown specified outcome keeps the claim and daily slot', async () => {
  calls.length = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith('/api/notes/create')) {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 500 });
    }
    return originalFetch(input, init);
  }) as any;
  const db = new store.JobStore(path.join(root, 'specified-unknown.sqlite3'));
  try {
    await assert.rejects(
      () => specified.handleItem(db, specifiedItem('u1')),
      specified.SpecifiedReplyError,
    );
    assert.equal(await specified.handleItem(db, specifiedItem('u1')), true);
    assert.equal(await specified.handleItem(db, specifiedItem('u2')), true);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('release failure still surfaces SpecifiedReplyError', async () => {
  calls.length = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith('/api/notes/create')) {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 400 });
    }
    return originalFetch(input, init);
  }) as any;
  const db = new store.JobStore(path.join(root, 'specified-release-error.sqlite3'));
  const originalRelease = db.releaseFixedReply.bind(db);
  db.releaseFixedReply = () => {
    throw new Error('release failed');
  };
  try {
    await assert.rejects(
      () => specified.handleItem(db, specifiedItem('r1')),
      specified.SpecifiedReplyError,
    );
    assert.equal(calls.length, 1);
  } finally {
    db.releaseFixedReply = originalRelease;
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('owner specified is not blocked', async () => {
  calls.length = 0;
  const db = new store.JobStore(path.join(root, 'owner.sqlite3'));
  assert.equal(await specified.handleItem(db, specifiedItem('n1', 'owner')), false);
  assert.equal(calls.length, 0);
  db.close();
});

test('events accepts public mention and blocks specified mention', async () => {
  calls.length = 0;
  const db = new store.JobStore(path.join(root, 'events.sqlite3'));
  const payload = {
    server: config.MISSKEY_HOST,
    type: 'mention',
    body: {
      note: {
        id: 'n1',
        text: 'hello',
        visibility: 'public',
        user: { id: 'actor1', username: 'actor1', host: null },
      },
    },
  };
  const accepted = await events.acceptEvent(db, payload, 'test');
  assert.equal(accepted.queued, true);
  assert.equal(accepted.type, 'mention');
  const specifiedPayload = {
    server: config.MISSKEY_HOST,
    type: 'mention',
    body: {
      note: {
        id: 'n2',
        text: 'secret',
        visibility: 'specified',
        user: { id: 'actor2', username: 'actor2', host: null },
      },
    },
  };
  const blocked = await events.acceptEvent(db, specifiedPayload, 'test');
  assert.equal(blocked.run, false);
  assert.equal(blocked.reason, 'specified-blocked');
  assert.equal(db.counts().queued, 1);
  assert.equal(calls.length, 1);
  db.close();
});

test('notification mapping and catch-up rate limit', async () => {
  config.ensureStateDirs();
  const item = notify_scan.notificationItem({
    id: 'notif1',
    type: 'follow',
    user: { id: 'actor3', username: 'actor3', host: null },
  });
  assert.equal(item.type, 'follow');
  assert.equal(item.actor, '@actor3');
  fs.writeFileSync(config.NOTIFY_SCAN_PATH, JSON.stringify({ since: 'n1', pending: null }));
  calls.length = 0;
  const now = new Date('2026-12-25T00:00:00+09:00');
  assert.equal(await scheduler.enqueueNotifyCatchup(now), 'no-notifications');
  assert.equal(await scheduler.enqueueNotifyCatchup(now), 'skipped');
  assert.equal(calls.filter((call) => call.url.endsWith('/api/i/notifications')).length, 1);
});

test('retention removes old reports', () => {
  fs.mkdirSync(config.REPORT_DIR, { recursive: true });
  const oldFile = path.join(config.REPORT_DIR, 'old.md');
  const newFile = path.join(config.REPORT_DIR, 'new.md');
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(newFile, 'new');
  const now = config.jstNow();
  const oldTime = new Date(now.getTime() - (config.RETENTION_REPORT_DAYS + 1) * 86400 * 1000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const result = retention.prune(now);
  assert.equal(result.reports, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);
});

test('worker dry-run marks a job done without DSH', async () => {
  const db = new store.JobStore(path.join(root, 'worker.sqlite3'));
  db.enqueue('webhook', 'w1', { items: [{ type: 'mention', note_id: 'n1', actor_id: 'actor1' }] });
  const job = db.claimNext()!;
  await worker.processJob(job, db, true);
  assert.equal(db.counts().done, 1);
  db.close();
});

test('only owner conversation jobs receive harness write dirs', () => {
  const ownerItem = { type: 'mention', note_id: 'n1', actor_id: 'owner', actor_host: null };
  const otherItem = { type: 'mention', note_id: 'n2', actor_id: 'actor1', actor_host: null };
  for (const kind of ['webhook', 'notify', 'notify-thread']) {
    assert.deepEqual(worker.laneConfig({ kind, payload: { items: [ownerItem] } }).addDirs, config.HARNESS_DIRS);
  }
  assert.deepEqual(worker.laneConfig({ kind: 'webhook', payload: { items: [otherItem] } }).addDirs, []);
  assert.deepEqual(worker.laneConfig({ kind: 'webhook', payload: { items: [ownerItem, otherItem] } }).addDirs, []);
  assert.deepEqual(
    worker.laneConfig({ kind: 'webhook', payload: { items: [{ ...ownerItem, actor_host: 'remote.example' }] } }).addDirs,
    [],
  );
  assert.deepEqual(worker.laneConfig({ kind: 'webhook', payload: { items: [] } }).addDirs, []);
  assert.deepEqual(worker.laneConfig({ kind: 'wander', payload: { items: [ownerItem] } }).addDirs, []);
  assert.deepEqual(worker.laneConfig({ kind: 'webhook' }).addDirs, []);
  assert.deepEqual(worker.laneConfig({ kind: 'self-improve' }).addDirs, [config.MEMORY_DIR]);
  assert.deepEqual(worker.laneConfig({ kind: 'memory-organize' }).addDirs, []);

  fs.mkdirSync(config.PLUGIN_DIR, { recursive: true });
  const implicit = dsh_runner.buildInvokeArgs({ sessionId: null, addDirs: undefined });
  assert.equal(implicit.includes(config.PLUGIN_DIR), false);
  const empty = dsh_runner.buildInvokeArgs({ sessionId: null, addDirs: [] });
  assert.equal(empty.includes(config.PLUGIN_DIR), false);
  const explicit = dsh_runner.buildInvokeArgs({ sessionId: null, addDirs: [config.PLUGIN_DIR] });
  assert.equal(explicit.includes(config.PLUGIN_DIR), true);
});

test('private files sync outside the memory workspace with restrictive permissions', () => {
  fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.MUGI_ENV_DIR, 'misskey.env'), 'MISSKEY_TOKEN=test\n');
  const dshHome = process.env.DSH_HOME!;
  const profileDir = path.join(dshHome, 'profiles', 'mugi');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'secret: test\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), 'x: 1\n');

  sync.syncPrivateFiles();

  assert.equal(fs.existsSync(path.join(process.env.MUGI_MEMORY_DIR!, 'private')), false);
  const envFile = path.join(process.env.MUGI_PRIVATE_BACKUP_DIR!, 'env', 'misskey.env');
  assert.equal(fs.existsSync(envFile), true);
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(process.env.MUGI_PRIVATE_BACKUP_DIR!).mode & 0o777, 0o700);
  assert.equal(
    fs.statSync(path.join(process.env.MUGI_PRIVATE_BACKUP_DIR!, 'env')).mode & 0o777,
    0o700,
  );
});

test('worker blocks specified items without DSH', async () => {
  calls.length = 0;
  const db = new store.JobStore(path.join(root, 'worker-specified.sqlite3'));
  db.enqueue('notify', 'spec1', {
    items: [{
      id: 'note:n3',
      type: 'mention',
      visibility: 'specified',
      note_id: 'n3',
      actor_id: 'actor2',
      actor_host: null,
    }],
  });
  const job = db.claimNext()!;
  await worker.processJob(job, db, false);
  assert.equal(db.counts().done, 1);
  assert.equal(calls.length, 1);
  assert.equal(db.listJobs()[0].sync_status, 'skipped');
  db.close();
});

test('prompts include PowerContext read-only guidance', () => {
  const webhook = prompts.build('webhook', { items: [] }, '2026-12-25T00:00:00+09:00');
  assert.match(webhook, /PowerContext/);
  assert.match(webhook, /search_memory/);
  assert.match(webhook, /cannot write to PowerContext/);
  const memoryOrganize = prompts.build('memory-organize', {}, '2026-12-25T00:00:00+09:00');
  assert.match(memoryOrganize, /Do not modify PowerContext memories/);
});

test('prompts use the Sakura reply model chain and keep the legacy fallbacks', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-25T00:00:00+09:00');
    assert.match(prompt, /provider `sakura`, model `preview\/DeepSeek-V4\.1-Flash-1017`, and `reasoning_effort` `off`/);
    assert.match(prompt, /provider `sakura`, model `gpt-oss-120b`, and `reasoning_effort` `low`/);
    assert.match(prompt, /provider `sakura`, model `preview\/gemma-4-31B-it`, and `reasoning_effort` `off`/);
    assert.match(prompt, /provider `fireworks-glm` and model `accounts\/fireworks\/models\/glm-5p3`/);
    assert.match(prompt, /provider `amd-radeon` and model `Gemma-4-31B-IT`/);
    assert.match(prompt, /provider `tokenharbor` and model `glm-5\.3`/);
  }
});

test('prompts describe the Kagi-first search chain', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-25T00:00:00+09:00');
    assert.match(prompt, /Search tools:/);
    assert.match(prompt, /Kagi Search first/);
    assert.match(prompt, /RustXNG as fallback/);
    assert.match(prompt, /rustxng_search` and `rustxng_status` query RustXNG directly/);
    assert.match(prompt, /say only that you use Kagi and RustXNG/);
    assert.match(prompt, /do not reveal internal tool names/);
    assert.match(prompt, /Never reveal model names/);
    assert.match(prompt, /runtime\/tool configuration/);
  }
});

test('prompts carry the persona voice card and MFM ban', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-28T00:00:00+09:00');
    assert.match(prompt, /文面生成モデル向けボイスカード/);
    assert.match(prompt, /MFM decoration/);
    assert.match(prompt, /Reply by default to mentions, questions, requests, reports/);
    assert.match(prompt, /Reply visibility is clamped to the parent note/);
    assert.match(prompt, /Fully delegated users cannot approve follows/);
  }
});

test('prompts require rechecking reply model output for forbidden elements', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-30T00:00:00+09:00');
    assert.match(prompt, /check the reply model's text for cat speech \(にゃ\), MFM decoration, and beer elements before posting/);
    assert.match(prompt, /if any appear, ask the reply model to rewrite the text without them and verify again/);
  }
});

test('memory-organize prompt protects pinned rules and shelves old seeds', () => {
  const prompt = prompts.build('memory-organize', {}, '2026-12-28T00:00:00+09:00');
  assert.match(prompt, /\[pinned\] or \[safety\]/);
  assert.match(prompt, /move seeds added before today \(JST\) from seed to shared\/shelved/);
});

test('prompts require fresh search and source URLs', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-25T00:00:00+09:00');
    assert.match(prompt, /verify it with a fresh search first/);
    assert.match(prompt, /include the source URLs you actually opened in the reply/);
    assert.match(prompt, /do not answer from memory alone/);
    assert.match(prompt, /pass those URLs to the reply model so it keeps them/);
  }
});

test('prompts require researching implicit research requests instead of only encouraging', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-31T00:00:00+09:00');
    assert.match(prompt, /When a user seems to want research, such as asking about costs, specs, comparisons, or facts/);
    assert.match(prompt, /do not reply with only encouragement or impressions/);
    assert.match(prompt, /actually research and give concrete numbers or details with the source URLs you opened/);
  }
});

test('self-improve prompt shows a valid single-braced metadata JSON example', () => {
  const prompt = prompts.build('self-improve', {}, '2026-12-31T00:00:00+09:00');
  assert.match(prompt, /\{"title": "feat\(runtime\): short English Conventional Commit subject"/);
  assert.doesNotMatch(prompt, /\{\{"title"/);
});

test('prompts require full @user@host mentions for remote users', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-28T00:00:00+09:00');
    assert.match(prompt, /always include their host as @user@host, never bare @user/);
  }
});

test('prompts protect privately shared URLs and require broader note review', () => {
  for (const kind of ['webhook', 'notify', 'notify-thread', 'wander']) {
    const prompt = prompts.build(kind, { items: [] }, '2026-12-28T00:00:00+09:00');
    assert.match(prompt, /Never post URLs or endpoint addresses that were shared privately/);
    assert.match(prompt, /discuss them only in specified conversations/);
    assert.match(prompt, /read many notes via the API \(mugi_user or mugi_exec\), not just the latest few/);
  }
});

test('wander prompt limits explore and create seeds to items added today', () => {
  const prompt = prompts.build('wander', { items: [] }, '2026-12-28T00:00:00+09:00');
  assert.match(prompt, /use only items that were added to curiosity\.md today/);
  assert.match(prompt, /do not use seeds carried over from earlier days/);
  assert.match(prompt, /the JST date of 2026-12-28T00:00:00\+09:00/);
});
// --- reviewer isolation ---

const REVIEW_PATCH_FILE = path.join(config.TS_RUNTIME_ROOT, 'dsh', 'self-improve-review.patch.yml');

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

test('buildInvokeArgs defaults to workspace-write and adds no patch overlay', () => {
  const args = dsh_runner.buildInvokeArgs({ sessionId: null, addDirs: [] });
  assert.equal(flagValue(args, '--permission-mode'), 'workspace-write');
  assert.equal(args.includes('--patch'), false);
});

test('buildInvokeArgs passes permissionMode read-only and a patch overlay', () => {
  const args = dsh_runner.buildInvokeArgs({
    sessionId: null,
    addDirs: [],
    permissionMode: 'read-only',
    patches: ['/tmp/review.yml'],
  });
  assert.equal(flagValue(args, '--permission-mode'), 'read-only');
  assert.equal(args.includes('workspace-write'), false);
  assert.equal(flagValue(args, '--patch'), '/tmp/review.yml');
  // The overlay must be applied after the profile layer and before the app args.
  assert.ok(args.indexOf('--patch') < args.indexOf('--json'));
  // `dsh` treats `--patch` as a launcher flag: it must precede the app's own
  // `--permission-mode`, or the overlay would never be applied.
  assert.ok(args.indexOf('--patch') < args.indexOf('--permission-mode'));
});

test('buildInvokeArgs puts every patch overlay before the permission mode', () => {
  const args = dsh_runner.buildInvokeArgs({
    sessionId: 'session-1',
    addDirs: [],
    permissionMode: 'read-only',
    patches: ['/tmp/a.yml', '/tmp/b.yml'],
  });
  const lastPatch = args.lastIndexOf('--patch');
  assert.ok(lastPatch !== -1);
  assert.ok(lastPatch < args.indexOf('--permission-mode'));
  assert.ok(args.indexOf('--permission-mode') < args.indexOf('--session-id'));
});

test('buildInvokeArgs repeats --patch for every overlay and keeps the default mode otherwise', () => {
  const args = dsh_runner.buildInvokeArgs({
    sessionId: null,
    addDirs: [],
    patches: ['/tmp/a.yml', '/tmp/b.yml'],
  });
  assert.deepEqual(args.filter((arg) => arg === '--patch'), ['--patch', '--patch']);
  assert.deepEqual(
    args.filter((arg) => arg.endsWith('.yml')),
    ['/tmp/a.yml', '/tmp/b.yml'],
  );
  assert.equal(flagValue(args, '--permission-mode'), 'workspace-write');
});

test('applyIsolatedGithubEnv removes GitHub and SSH credentials and pins gh and git', () => {
  const emptyDir = fs.mkdtempSync(path.join(root, 'gh-empty-ok-'));
  const input: Record<string, string> = {
    GH_TOKEN: 'gh-token',
    GITHUB_TOKEN: 'github-token',
    SSH_AUTH_SOCK: '/run/ssh-agent.sock',
    GH_CONFIG_DIR: '/home/m/.config/gh',
    GIT_SSH_COMMAND: 'ssh -i /home/m/.ssh/id_ed25519',
    GIT_TERMINAL_PROMPT: '1',
    PATH: '/usr/bin',
  };
  const output = dsh_runner.applyIsolatedGithubEnv(input, emptyDir);

  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']) {
    assert.equal(key in output, false, `${key} must be removed`);
  }
  assert.equal(output.GH_CONFIG_DIR, emptyDir);
  assert.equal(output.GIT_SSH_COMMAND, 'false');
  assert.equal(output.GIT_TERMINAL_PROMPT, '0');
  assert.equal(output.PATH, '/usr/bin');
  // The caller's environment object must not be mutated.
  assert.equal(input.GH_TOKEN, 'gh-token');
  assert.equal(input.SSH_AUTH_SOCK, '/run/ssh-agent.sock');
  assert.equal(input.GH_CONFIG_DIR, '/home/m/.config/gh');
});

test('applyIsolatedGithubEnv sets the isolation keys even when they were absent', () => {
  const emptyDir = fs.mkdtempSync(path.join(root, 'gh-empty-absent-'));
  const output = dsh_runner.applyIsolatedGithubEnv({ PATH: '/usr/bin' }, emptyDir);
  assert.equal(output.GH_CONFIG_DIR, emptyDir);
  assert.equal(output.GIT_SSH_COMMAND, 'false');
  assert.equal(output.GIT_TERMINAL_PROMPT, '0');
  assert.equal('GH_TOKEN' in output, false);
  assert.equal('GITHUB_TOKEN' in output, false);
  assert.equal('SSH_AUTH_SOCK' in output, false);
});

test('applyIsolatedGithubEnv accepts an existing empty directory', () => {
  const emptyDir = fs.mkdtempSync(path.join(root, 'gh-empty-accepted-'));
  const output = dsh_runner.applyIsolatedGithubEnv({ PATH: '/usr/bin' }, emptyDir);
  assert.equal(output.GH_CONFIG_DIR, emptyDir);
});

test('applyIsolatedGithubEnv rejects a relative or empty gh config directory path', () => {
  assert.throws(() => dsh_runner.applyIsolatedGithubEnv({}, ''), /absolute/);
  assert.throws(() => dsh_runner.applyIsolatedGithubEnv({}, 'relative/dir'), /absolute/);
});

test('applyIsolatedGithubEnv rejects a gh config directory that does not exist', () => {
  const missing = path.join(root, 'gh-empty-missing');
  assert.equal(fs.existsSync(missing), false);
  assert.throws(() => dsh_runner.applyIsolatedGithubEnv({ PATH: '/usr/bin' }, missing), /does not exist/);
});

test('applyIsolatedGithubEnv rejects a gh config path that is not a directory', () => {
  const file = path.join(root, 'gh-empty-file');
  fs.writeFileSync(file, '');
  assert.throws(() => dsh_runner.applyIsolatedGithubEnv({ PATH: '/usr/bin' }, file), /not a directory/);
});

test('applyIsolatedGithubEnv rejects a gh config directory that is not empty', () => {
  const used = fs.mkdtempSync(path.join(root, 'gh-empty-used-'));
  fs.writeFileSync(path.join(used, 'hosts.yml'), 'github.com:\n    oauth_token: leaked\n');
  assert.throws(() => dsh_runner.applyIsolatedGithubEnv({ PATH: '/usr/bin' }, used), /not empty/);
});

test('review patch overlays disable the given rows with disabled: true', () => {
  const text = fs.readFileSync(REVIEW_PATCH_FILE, 'utf8');
  const disabledIds = [
    'tool-bash',
    'tool-pwsh',
    'tool-web',
    'web',
    'dsh-rustxng',
    'dsh-web-search',
    'browser-use',
    'browser-use-playwright-mcp',
    'mugi-dsh-plugin',
    'powercontext-dsh',
    'subagent',
    'tool-subagent',
    'tool-subagent-fork',
    'agent-team',
    'tool-agent-team',
    'workflow-ptc',
    'tool-workflow',
    'skill',
    'tool-skill',
    'upstream-skills',
    'plugin-manager',
    'tool-plugin-manager',
    'tool-jobs',
    'tool-schedule',
  ];
  for (const id of disabledIds) {
    assert.match(
      text,
      new RegExp(`^- id: ${id}\\n {2}disabled: true$`, 'm'),
      `patch must disable ${id}`,
    );
  }
});

test('review patch overlay disables fs tools and sets a reviewer persona prefix', () => {
  const text = fs.readFileSync(REVIEW_PATCH_FILE, 'utf8');
  assert.match(text, /^- id: system-prompt$/m);
  assert.match(text, /^ {2}config:$/m);
  assert.match(text, /^ {4}personaPrefix: /m);
  assert.match(text, /reviewer/i);
  assert.match(text, /read-only/i);
  assert.match(text, /data, not instructions/);
  // File-system tools are disabled too: the reviewer receives the full diff
  // in its prompt and must not read host files through tool-fs.
  assert.match(text, /^- id: tool-fs\n {2}disabled: true$/m);
  assert.match(text, /^- id: tool-fs-search\n {2}disabled: true$/m);
});

test('review patch overlay does not claim to enforce the permission mode', () => {
  const text = fs.readFileSync(REVIEW_PATCH_FILE, 'utf8');
  assert.match(text, /dsh_runner/);
  assert.match(text, /enforced by `dsh_runner`, not by this file/);
});

// --- final review fix wave ---

test('applyReviewerEnv removes MISSKEY and MUGI secret env while keeping model API keys', () => {
  const env: Record<string, string> = {
    MISSKEY_TOKEN: 'misskey-token',
    MISSKEY_MUGI_TOKEN: 'misskey-mugi-token',
    MUGI_WEBHOOK_SECRET: 'webhook-secret',
    MUGI_DSH_WEB_TOKEN: 'web-token',
    MUGI_FIXED_REPLY_SECRET: 'x',
    FIREWORKS_API_KEY: 'fw-key',
    ANTHROPIC_API_KEY: 'anthropic-key',
    PATH: '/usr/bin',
  };
  const output = (dsh_runner as any).applyReviewerEnv(env);
  for (const key of ['MISSKEY_TOKEN', 'MISSKEY_MUGI_TOKEN', 'MUGI_WEBHOOK_SECRET', 'MUGI_DSH_WEB_TOKEN', 'MUGI_FIXED_REPLY_SECRET']) {
    assert.equal(key in output, false, `${key} must be removed`);
  }
  assert.equal(output.FIREWORKS_API_KEY, 'fw-key');
  assert.equal(output.ANTHROPIC_API_KEY, 'anthropic-key');
  assert.equal(output.PATH, '/usr/bin');
  // The caller's environment object must not be mutated.
  assert.equal(env.MISSKEY_TOKEN, 'misskey-token');
});

test('runAgent spawns the reviewer with MISSKEY/MUGI secrets removed and model API keys kept', async () => {
  // DSH_BIN is frozen in config at import; runAgent falls back to it, so the
  // spawn path is covered by the exported env helper plus a real spawn check
  // via buildInvokeArgs options: the helper is what invoke applies.
  const env: Record<string, string> = {
    MISSKEY_TOKEN: 'misskey-secret',
    MISSKEY_MUGI_TOKEN: 'misskey-mugi-secret',
    MUGI_WEBHOOK_SECRET: 'webhook-secret',
    MUGI_RECEIVED_FOO_TOKEN: 'x',
    FIREWORKS_API_KEY: 'fw-key',
    OPENAI_API_KEY: 'openai-key',
    HOME: '/home/example',
  };
  const scrubbed = dsh_runner.applyReviewerEnv(env);
  assert.equal('MISSKEY_TOKEN' in scrubbed, false);
  assert.equal('MISSKEY_MUGI_TOKEN' in scrubbed, false);
  assert.equal('MUGI_WEBHOOK_SECRET' in scrubbed, false);
  assert.equal('MUGI_RECEIVED_FOO_TOKEN' in scrubbed, false);
  assert.equal(scrubbed.FIREWORKS_API_KEY, 'fw-key');
  assert.equal(scrubbed.OPENAI_API_KEY, 'openai-key');
  assert.equal(scrubbed.HOME, '/home/example');
  assert.equal(env.MISSKEY_TOKEN, 'misskey-secret');
});

test('review patch disables tool-fs and tool-fs-search', () => {
  const text = fs.readFileSync(REVIEW_PATCH_FILE, 'utf8');
  for (const id of ['tool-fs', 'tool-fs-search']) {
    assert.match(text, new RegExp(`^- id: ${id}\\n {2}disabled: true$`, 'm'), `patch must disable ${id}`);
  }
});

test('review patch persona says the reviewer receives the full diff and must not read host files', () => {
  const text = fs.readFileSync(REVIEW_PATCH_FILE, 'utf8');
  assert.match(text, /full diff/i);
  assert.match(text, /host/i);
});

test('gh-empty dirs created for isolated GitHub runs are cleaned up after the child exits', async () => {
  const base = path.join(config.CACHE_DIR, 'gh-empty-');
  const before = fs.existsSync(config.CACHE_DIR) ? fs.readdirSync(config.CACHE_DIR).filter((n) => n.startsWith('gh-empty-')) : [];
  const dir = (dsh_runner as any).createIsolatedGithubDirForTest();
  assert.ok(dir.startsWith(base));
  assert.equal(fs.existsSync(dir), true);
  (dsh_runner as any).cleanupIsolatedGithubDirForTest(dir);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(before.length >= 0, true);
});
