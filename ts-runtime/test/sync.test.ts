import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-sync-'));
const memoryDir = path.join(root, 'memory');
const remoteDir = path.join(root, 'remote.git');
const upstreamDir = path.join(root, 'upstream');
const envDir = path.join(root, '.config/mugi');
const stateDir = path.join(root, 'state');
const privateDir = path.join(root, 'private-backup');

process.env.HOME = root;
process.env.MUGI_ENV_DIR = envDir;
process.env.MUGI_STATE_DIR = stateDir;
process.env.MUGI_MEMORY_DIR = memoryDir;
process.env.MUGI_PRIVATE_BACKUP_DIR = privateDir;
process.env.DSH_HOME = path.join(root, 'dsh-home');

fs.mkdirSync(memoryDir, { recursive: true });
fs.mkdirSync(envDir, { recursive: true });
fs.writeFileSync(path.join(envDir, 'dsh.env'), 'TEST_VALUE=dummy\n');
fs.mkdirSync(path.join(process.env.DSH_HOME!, 'profiles', 'mugi'), { recursive: true });
fs.mkdirSync(path.join(memoryDir, 'files', 'misskey-social'), { recursive: true });

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

git(root, 'init', '--bare', '--initial-branch=main', remoteDir);
git(memoryDir, 'init', '--initial-branch=main');
git(memoryDir, 'config', 'user.name', 'test');
git(memoryDir, 'config', 'user.email', 'test@example.com');
git(memoryDir, 'config', 'commit.gpgsign', 'false');
fs.writeFileSync(path.join(memoryDir, 'MEMORY.md'), 'initial\n');
git(memoryDir, 'add', '-A');
git(memoryDir, 'commit', '-m', 'chore: initial memory');
git(memoryDir, 'remote', 'add', 'origin', remoteDir);
git(memoryDir, 'push', '-u', 'origin', 'main');

git(root, 'clone', remoteDir, upstreamDir);
git(upstreamDir, 'config', 'user.name', 'test');
git(upstreamDir, 'config', 'user.email', 'test@example.com');
git(upstreamDir, 'config', 'commit.gpgsign', 'false');

const sync = await import('../src/sync.ts');

function upstreamCommit(file: string, content: string, message: string): string {
  git(upstreamDir, 'fetch', 'origin', 'main');
  git(upstreamDir, 'reset', '--hard', 'origin/main');
  fs.mkdirSync(path.dirname(path.join(upstreamDir, file)), { recursive: true });
  fs.writeFileSync(path.join(upstreamDir, file), content);
  git(upstreamDir, 'add', '-A');
  git(upstreamDir, 'commit', '-m', message);
  git(upstreamDir, 'push', 'origin', 'main');
  return git(upstreamDir, 'rev-parse', 'HEAD');
}

test('syncMemory merges upstream main and pushes when histories diverged', () => {
  upstreamCommit('state/upstream.md', 'upstream change\n', 'docs(memory): upstream change');
  fs.writeFileSync(path.join(memoryDir, 'files', 'misskey-social', 'ledger.json'), '{"local": true}\n');

  assert.equal(sync.syncMemory(), true);

  const files = git(root, '--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  assert.ok(files.includes('state/upstream.md'));
  assert.ok(files.includes('files/misskey-social/ledger.json'));
  const subjects = git(root, '--git-dir', remoteDir, 'log', '--format=%s', 'main').split('\n');
  assert.ok(subjects.includes('chore: sync mugi memory'));
  assert.match(
    git(root, '--git-dir', remoteDir, 'log', '-1', '--merges', '--format=%s', 'main'),
    /chore: merge origin\/main into mugi memory/,
  );
});

test('syncMemory fast-forwards to upstream main when there is nothing local to commit', () => {
  const upstreamHead = upstreamCommit('state/upstream-only.md', 'upstream only\n', 'docs(memory): upstream only');

  assert.equal(sync.syncMemory(), false);

  assert.equal(fs.readFileSync(path.join(memoryDir, 'state', 'upstream-only.md'), 'utf8'), 'upstream only\n');
  assert.equal(git(root, '--git-dir', remoteDir, 'rev-parse', 'main'), upstreamHead);
});

test('syncMemory merges non-conflicting upstream changes and keeps local memory edits', () => {
  upstreamCommit('state/fast-forward-again.md', 'another upstream\n', 'docs(memory): another upstream');
  fs.writeFileSync(path.join(memoryDir, 'state', 'local-note.md'), 'local note\n');

  assert.equal(sync.syncMemory(), true);

  assert.equal(fs.readFileSync(path.join(memoryDir, 'state', 'fast-forward-again.md'), 'utf8'), 'another upstream\n');
  assert.equal(
    git(root, '--git-dir', remoteDir, 'show', 'main:state/local-note.md'),
    'local note',
  );
});

test('syncMemory aborts a conflicting merge, reports the conflicted files, and does not push', () => {
  upstreamCommit('files/misskey-social/shared.md', 'upstream side\n', 'docs(memory): conflicting upstream');
  const before = git(root, '--git-dir', remoteDir, 'rev-parse', 'main');
  fs.writeFileSync(path.join(memoryDir, 'files', 'misskey-social', 'shared.md'), 'local side\n');

  assert.throws(
    () => sync.syncMemory(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /git merge origin\/main failed/);
      assert.match(error.message, /conflicted: files\/misskey-social\/shared\.md/);
      return true;
    },
  );

  assert.equal(git(root, '--git-dir', remoteDir, 'rev-parse', 'main'), before);
  const mergeHead = spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: memoryDir, encoding: 'utf8' });
  assert.notEqual(mergeHead.status, 0);
  assert.equal(git(memoryDir, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(memoryDir, 'files', 'misskey-social', 'shared.md'), 'utf8'), 'local side\n');
});
