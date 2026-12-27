import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  META_FILE,
  parseSelfImproveMeta,
  branchNameForJob,
  parsePrNumberFromUrl,
  prepareWorktree,
  prepareReviewCheckout,
  readMetaFile,
  removeMetaFile,
  commitAndPush,
  createPullRequest,
} from '../src/self_improve.ts';
import type { SelfImproveMeta } from '../src/self_improve.ts';
import type { CommandResult, CommandRunner } from '../src/command.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validMeta(): SelfImproveMeta {
  return {
    title: 'feat(runtime): add self-improve helpers',
    commit_message: 'feat(runtime): add self-improve helpers\n\nBody line.',
    pr_body: '## What changed\n- helpers\n\n## Tests\n- node --test',
    tests: ['cd ts-runtime && node --test test/*.test.ts'],
  };
}

type Call = { cmd: string; args: string[]; opts?: { cwd?: string; input?: string } };

function recordingRunner(
  handler: (cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => CommandResult,
): { runner: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: CommandRunner = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return handler(cmd, args, opts);
  };
  return { runner, calls };
}

function ok(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '' };
}

// --- metadata ---

test('META_FILE is the self-improve metadata filename', () => {
  assert.equal(META_FILE, '.mugi-self-improve.json');
});

test('parseSelfImproveMeta accepts valid metadata', () => {
  const meta = parseSelfImproveMeta(JSON.stringify(validMeta()));
  assert.equal(meta.title, 'feat(runtime): add self-improve helpers');
  assert.deepEqual(meta.tests, ['cd ts-runtime && node --test test/*.test.ts']);
});

test('parseSelfImproveMeta throws on invalid JSON', () => {
  assert.throws(() => parseSelfImproveMeta('not json'), /invalid JSON/i);
});

test('parseSelfImproveMeta throws on an empty title', () => {
  const meta = { ...validMeta(), title: '   ' };
  assert.throws(() => parseSelfImproveMeta(JSON.stringify(meta)), /title/i);
});

test('parseSelfImproveMeta throws on an empty pr_body', () => {
  const meta = { ...validMeta(), pr_body: '' };
  assert.throws(() => parseSelfImproveMeta(JSON.stringify(meta)), /pr_body/i);
});

test('parseSelfImproveMeta throws on a non-Conventional title', () => {
  const meta = { ...validMeta(), title: 'Update stuff', commit_message: 'Update stuff\n\nbody' };
  assert.throws(() => parseSelfImproveMeta(JSON.stringify(meta)), /Conventional/i);
});

test('parseSelfImproveMeta throws when title does not match the first commit_message line', () => {
  const meta = { ...validMeta(), commit_message: 'fix(runtime): different\n\nbody' };
  assert.throws(() => parseSelfImproveMeta(JSON.stringify(meta)), /first line/i);
});

test('parseSelfImproveMeta throws when tests is not an array of strings', () => {
  const meta = { ...validMeta(), tests: [123] };
  assert.throws(() => parseSelfImproveMeta(JSON.stringify(meta)), /tests/i);
});

// --- branch naming ---

test('branchNameForJob uses the JST date', () => {
  assert.equal(
    branchNameForJob(12, new Date('2026-12-27T04:00:00+09:00')),
    'chore/self-improve-20261227-12',
  );
});

test('branchNameForJob rolls to the next JST date at UTC 15:00', () => {
  assert.equal(
    branchNameForJob(7, new Date('2026-12-26T15:00:00Z')),
    'chore/self-improve-20261227-7',
  );
});

// --- PR URL parsing ---

test('parsePrNumberFromUrl extracts the PR number from a GitHub URL', () => {
  assert.equal(parsePrNumberFromUrl('https://github.com/lqvp/mugi-misskey/pull/63'), 63);
  assert.equal(parsePrNumberFromUrl('https://github.com/lqvp/mugi-misskey/pull/63/'), 63);
});

test('parsePrNumberFromUrl throws when the URL has no PR number', () => {
  assert.throws(() => parsePrNumberFromUrl('https://github.com/lqvp/mugi-misskey'), /PR number/i);
});

// --- worktree preparation ---

test('prepareWorktree fetches, resets, cleans, switches, and returns rev-parse HEAD', () => {
  const { runner, calls } = recordingRunner((cmd, args) => {
    if (args.includes('ls-remote')) return { status: 2, stdout: '', stderr: '' };
    if (args.includes('rev-parse')) return ok('abc123\n');
    return ok();
  });
  const workspace = '/tmp/worktree';
  const result = prepareWorktree(workspace, 'chore/self-improve-20261227-12', runner);
  assert.equal(result.baseHead, 'abc123');
  assert.equal(calls[0].cmd, 'git');
  assert.deepEqual(calls[0].args, ['-C', workspace, 'fetch', 'origin', 'main']);
  assert.deepEqual(calls[1].args, ['-C', workspace, 'ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/chore/self-improve-20261227-12']);
  assert.deepEqual(calls[2].args, ['-C', workspace, 'reset', '--hard', 'origin/main']);
  assert.deepEqual(calls[3].args, ['-C', workspace, 'clean', '-fd']);
  assert.deepEqual(calls[4].args, ['-C', workspace, 'switch', '-C', 'chore/self-improve-20261227-12', 'origin/main']);
  assert.deepEqual(calls[5].args, ['-C', workspace, 'rev-parse', 'HEAD']);
});

test('prepareWorktree aborts when the remote branch already exists', () => {
  const { runner, calls } = recordingRunner((cmd, args) => {
    if (args.includes('ls-remote')) return { status: 0, stdout: 'abc123\trefs/heads/chore\n', stderr: '' };
    return ok();
  });
  assert.throws(
    () => prepareWorktree('/tmp/worktree', 'chore/self-improve-20261227-12', runner),
    /already exists/i,
  );
  assert.equal(calls.length, 2);
  assert.ok(calls.some((c) => c.args.includes('ls-remote')));
});

test('prepareWorktree throws when ls-remote fails for a reason other than branch absence', () => {
  const { runner } = recordingRunner((cmd, args) => {
    if (args.includes('ls-remote')) return { status: 128, stdout: '', stderr: 'fatal: network error' };
    return ok();
  });
  assert.throws(
    () => prepareWorktree('/tmp/worktree', 'chore/self-improve-20261227-12', runner),
    /ls-remote/,
  );
});

test('prepareWorktree throws when fetch fails', () => {
  const { runner } = recordingRunner((cmd, args) => {
    if (args.includes('fetch')) return { status: 1, stdout: '', stderr: 'fetch failed' };
    return ok();
  });
  assert.throws(
    () => prepareWorktree('/tmp/worktree', 'chore/self-improve-20261227-12', runner),
    /fetch/,
  );
});

test('prepareReviewCheckout fetches, resets, cleans, detaches, and verifies HEAD', () => {
  const { runner, calls } = recordingRunner((cmd, args) => {
    if (args.includes('rev-parse')) return ok('deadbeef\n');
    return ok();
  });
  prepareReviewCheckout('/tmp/worktree', 'chore/self-improve-20261227-12', 'deadbeef', runner);
  assert.deepEqual(calls[0].args, ['-C', '/tmp/worktree', 'fetch', 'origin', 'chore/self-improve-20261227-12']);
  assert.deepEqual(calls[1].args, ['-C', '/tmp/worktree', 'reset', '--hard', 'origin/chore/self-improve-20261227-12']);
  assert.deepEqual(calls[2].args, ['-C', '/tmp/worktree', 'clean', '-fd']);
  assert.deepEqual(calls[3].args, ['-C', '/tmp/worktree', 'checkout', '--detach', 'deadbeef']);
  assert.deepEqual(calls[4].args, ['-C', '/tmp/worktree', 'rev-parse', 'HEAD']);
});

test('prepareReviewCheckout throws when HEAD does not match the requested sha', () => {
  const { runner } = recordingRunner((cmd, args) => {
    if (args.includes('rev-parse')) return ok('other\n');
    return ok();
  });
  assert.throws(
    () => prepareReviewCheckout('/tmp/worktree', 'chore/self-improve-20261227-12', 'deadbeef', runner),
    /HEAD/,
  );
});

// --- metadata file helpers ---

test('readMetaFile returns null when the file is missing and parses when present', () => {
  const dir = tempDir('mugi-self-improve-meta-');
  assert.equal(readMetaFile(dir), null);
  fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(validMeta()), 'utf8');
  const meta = readMetaFile(dir);
  assert.equal(meta?.title, validMeta().title);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('removeMetaFile deletes the metadata file and is idempotent', () => {
  const dir = tempDir('mugi-self-improve-remove-');
  const file = path.join(dir, META_FILE);
  fs.writeFileSync(file, '{}', 'utf8');
  removeMetaFile(dir);
  assert.equal(fs.existsSync(file), false);
  removeMetaFile(dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- commit and push ---

test('commitAndPush removes the metadata file before git add -A, commits with -F, and pushes', () => {
  const dir = tempDir('mugi-self-improve-commit-');
  fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(validMeta()), 'utf8');
  const meta = validMeta();
  let messageAtCommit = '';
  const { runner, calls } = recordingRunner((cmd, args) => {
    if (args.includes('-F')) {
      const idx = args.indexOf('-F');
      messageAtCommit = fs.readFileSync(args[idx + 1], 'utf8');
    }
    return ok();
  });
  commitAndPush(dir, 'chore/self-improve-20261227-12', meta, runner);
  assert.equal(fs.existsSync(path.join(dir, META_FILE)), false);
  assert.equal(messageAtCommit, meta.commit_message);
  const commitMessageFile = calls[1].args[calls[1].args.indexOf('-F') + 1];
  assert.deepEqual(calls.map((c) => c.args), [
    ['-C', dir, 'add', '-A'],
    ['-C', dir, 'commit', '-F', commitMessageFile],
    ['-C', dir, 'push', '-u', 'origin', 'chore/self-improve-20261227-12'],
  ]);
  // The temp message file must be cleaned up after the commit.
  assert.equal(fs.existsSync(commitMessageFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('commitAndPush throws when git commit fails', () => {
  const dir = tempDir('mugi-self-improve-commit-fail-');
  const { runner } = recordingRunner((cmd, args) => {
    if (args.includes('commit')) return { status: 1, stdout: '', stderr: 'nothing to commit' };
    return ok();
  });
  assert.throws(
    () => commitAndPush(dir, 'chore/self-improve-20261227-12', validMeta(), runner),
    /commit/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- pull request creation ---

test('createPullRequest writes a body file and passes exact gh pr create arguments', () => {
  const dir = tempDir('mugi-self-improve-pr-');
  const meta = validMeta();
  let bodyAtCreate = '';
  let bodyFile = '';
  const { runner, calls } = recordingRunner((cmd, args, opts) => {
    if (args[0] === 'pr' && args[1] === 'create') {
      const idx = args.indexOf('--body-file');
      bodyFile = args[idx + 1];
      bodyAtCreate = fs.readFileSync(bodyFile, 'utf8');
      return ok('https://github.com/lqvp/mugi-misskey/pull/63\n');
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      return ok(JSON.stringify({
        number: 63,
        url: 'https://github.com/lqvp/mugi-misskey/pull/63',
        title: meta.title,
        body: meta.pr_body,
        headRefName: 'chore/self-improve-20261227-12',
        headRefOid: 'abc123',
        baseRefName: 'main',
        baseRefOid: 'def456',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isDraft: false,
        files: [],
        mergeCommit: null,
      }));
    }
    return ok();
  });
  const pr = createPullRequest('lqvp/mugi-misskey', 'chore/self-improve-20261227-12', meta, dir, runner);
  assert.equal(pr.number, 63);
  assert.equal(bodyAtCreate, meta.pr_body);
  const createCall = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create')!;
  assert.equal(createCall.cmd, 'gh');
  assert.equal(createCall.opts?.cwd, dir);
  assert.deepEqual(createCall.args, [
    'pr', 'create',
    '--repo', 'lqvp/mugi-misskey',
    '--base', 'main',
    '--head', 'chore/self-improve-20261227-12',
    '--title', meta.title,
    '--body-file', bodyFile,
  ]);
  assert.equal(fs.existsSync(bodyFile), false);
  assert.equal(calls[calls.length - 1].args[1], 'view');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createPullRequest throws when gh pr create fails', () => {
  const dir = tempDir('mugi-self-improve-pr-fail-');
  const { runner } = recordingRunner((cmd, args) => {
    if (args[0] === 'pr' && args[1] === 'create') return { status: 1, stdout: '', stderr: 'a PR already exists' };
    return ok();
  });
  assert.throws(
    () => createPullRequest('lqvp/mugi-misskey', 'chore/self-improve-20261227-12', validMeta(), dir, runner),
    /gh pr create/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
