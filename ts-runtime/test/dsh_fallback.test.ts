import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-dsh-fallback-'));
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.DSH_HOME = path.join(root, 'dsh-home');
process.env.MISSKEY_HOST = 'https://example.test';
process.env.BOT_USERNAME = 'examplebot';
process.env.MUGI_DRY_RUN = '0';
fs.mkdirSync(process.env.MUGI_MEMORY_DIR, { recursive: true });
process.env.MUGI_DSH_FALLBACK_PROVIDER = 'tokenharbor';
process.env.MUGI_DSH_FALLBACK_MODEL = 'deepseek-v4.1-flash-1214';
process.env.MUGI_DSH_FALLBACK_REASONING_EFFORT = 'medium';
const fakeLog = path.join(root, 'fake-dsh.jsonl');
process.env.FAKE_DSH_LOG = fakeLog;

const script = path.join(root, 'fake-dsh.mjs');
fs.writeFileSync(
  script,
  `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const patches = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--patch' && args[i + 1]) patches.push(args[i + 1]);
}
const fallbackPatch = patches.find((p) => p.includes('fallback-model-')) ?? null;
const patchContent = fallbackPatch ? fs.readFileSync(fallbackPatch, 'utf8') : null;
fs.appendFileSync(process.env.FAKE_DSH_LOG, JSON.stringify({ args, prompt, fallbackPatch, patchContent }) + '\\n');
const mode = process.env.FAKE_DSH_MODE;
const session = fallbackPatch ? 'session-fallback' : 'session-primary';
if (mode === 'limit-then-success' && !fallbackPatch) {
  const reason = { kind: 'error', error: { message: '402 billing_error: usage cap reached', code: 'PI_AI_ERROR', status: 402 } };
  console.log(JSON.stringify({ type: 'session', sessionId: session }));
  console.log(JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason }));
  console.log(JSON.stringify({ type: 'final', sessionId: session, reason, text: '' }));
  process.exit(1);
}
if (mode === 'toolcall-then-limit') {
  const reason = { kind: 'error', error: { message: '402 billing_error: usage cap reached', code: 'PI_AI_ERROR', status: 402 } };
  console.log(JSON.stringify({ type: 'session', sessionId: session }));
  console.log(JSON.stringify({ type: 'tool_call', name: 'mugi_note' }));
  console.log(JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason }));
  console.log(JSON.stringify({ type: 'final', sessionId: session, reason, text: '' }));
  process.exit(1);
}
if (mode === 'always-limit') {
  const reason = { kind: 'error', error: { message: '429 rate limit', code: 'RATE_LIMIT', status: 429 } };
  console.log(JSON.stringify({ type: 'session', sessionId: session }));
  console.log(JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason }));
  console.log(JSON.stringify({ type: 'final', sessionId: session, reason, text: '' }));
  process.exit(1);
}
if (mode === 'auth-fail') {
  const reason = { kind: 'error', error: { message: 'invalid api key', code: 'AUTH', status: 401 } };
  console.log(JSON.stringify({ type: 'session', sessionId: session }));
  console.log(JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason }));
  console.log(JSON.stringify({ type: 'final', sessionId: session, reason, text: '' }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'session', sessionId: session }));
console.log(JSON.stringify({ type: 'final', sessionId: session, reason: { kind: 'completed' }, text: fallbackPatch ? 'fallback ok' : 'primary ok' }));
process.exit(0);
`,
  { mode: 0o755 },
);
process.env.MUGI_DSH_BIN = script;

const config = await import('../src/config.ts');
const dsh_runner = await import('../src/dsh_runner.ts');

function calls(): any[] {
  if (!fs.existsSync(fakeLog)) return [];
  return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function resetLog(): void {
  fs.rmSync(fakeLog, { force: true });
}

test('fallback config is read from the environment', () => {
  assert.equal(config.DSH_FALLBACK_PROVIDER, 'tokenharbor');
  assert.equal(config.DSH_FALLBACK_MODEL, 'deepseek-v4.1-flash-1214');
  assert.equal(config.DSH_FALLBACK_REASONING_EFFORT, 'medium');
});

test('runAgent retries a limit failure on the fallback model without tool calls', async () => {
  resetLog();
  process.env.FAKE_DSH_MODE = 'limit-then-success';
  const result = await dsh_runner.runAgent('answer this', {
    jobId: 42,
    fresh: true,
    patches: ['/tmp/base.patch.yml'],
  });
  assert.equal(result.text, 'fallback ok');
  const log = calls();
  assert.equal(log.length, 2);
  assert.equal(log[0].fallbackPatch, null);
  assert.ok(log[0].args.includes('/tmp/base.patch.yml'));
  assert.ok(log[1].fallbackPatch);
  assert.ok(log[1].args.includes('/tmp/base.patch.yml'));
  assert.match(log[1].patchContent, /provider: "tokenharbor"/);
  assert.match(log[1].patchContent, /model: "deepseek-v4\.1-flash-1214"/);
  assert.match(log[1].patchContent, /reasoningEffort: "medium"/);
  assert.equal(fs.existsSync(log[1].fallbackPatch), false);
});

test('runAgent does not fall back after a turn already made a tool call', async () => {
  resetLog();
  process.env.FAKE_DSH_MODE = 'toolcall-then-limit';
  await assert.rejects(
    () => dsh_runner.runAgent('do something', { jobId: 43, fresh: true }),
    /dsh failed/,
  );
  assert.equal(calls().length, 1);
});

test('runAgent does not fall back on a non-limit failure', async () => {
  resetLog();
  process.env.FAKE_DSH_MODE = 'auth-fail';
  await assert.rejects(
    () => dsh_runner.runAgent('do something', { jobId: 44, fresh: true }),
    /dsh failed/,
  );
  assert.equal(calls().length, 1);
});

test('runAgent attempts fallback only once when both models fail with a limit', async () => {
  resetLog();
  process.env.FAKE_DSH_MODE = 'always-limit';
  await assert.rejects(
    () => dsh_runner.runAgent('do something', { jobId: 45, fresh: true }),
    /dsh failed/,
  );
  const log = calls();
  assert.equal(log.length, 2);
  assert.ok(log[1].fallbackPatch);
  assert.equal(fs.existsSync(log[1].fallbackPatch), false);
});
