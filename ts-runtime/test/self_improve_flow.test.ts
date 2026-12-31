import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-self-improve-flow-'));
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.MUGI_MISSKEY_DIR = path.join(root, 'mugi-misskey');
process.env.MUGI_PLUGIN_DIR = path.join(root, 'dsh-plugin');
process.env.MUGI_SELF_IMPROVE_WORKSPACE = path.join(root, 'worktrees/mugi-misskey-self-improve');
process.env.DSH_HOME = path.join(root, 'dsh-home');
process.env.BOT_USERNAME = 'examplebot';
process.env.MISSKEY_HOST = 'https://example.test';
delete process.env.MUGI_SELF_IMPROVE_REVIEW_PROVIDER;
delete process.env.MUGI_SELF_IMPROVE_REVIEW_MODEL;
delete process.env.MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT;
fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });

const config = await import('../src/config.ts');
const store = await import('../src/store.ts');
const deploy = await import('../src/deploy.ts');
const worker = await import('../src/worker.ts');
const prompts = await import('../src/prompts.ts');
const self_improve = await import('../src/self_improve.ts');
const scheduler = await import('../src/scheduler.ts');
const dsh_runner = await import('../src/dsh_runner.ts');
import type { CommandResult, CommandRunner } from '../src/command.ts';
import type { PrCheck, PrInfo } from '../src/pr_pipeline.ts';

type Call = { cmd: string; args: string[]; opts?: { cwd?: string; input?: string } };

function ok(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '' };
}

function fail(stderr = 'boom', status = 1): CommandResult {
  return { status, stdout: '', stderr };
}

function inMainRepo(args: string[]): boolean {
  return args[1] === config.MISSKEY_REPO_DIR;
}

function validMeta() {
  return {
    title: 'feat(runtime): demo improvement',
    commit_message: 'feat(runtime): demo improvement\n\nBody line.',
    pr_body: '## What changed\n- demo\n\n## Tests\n- node --test',
    tests: ['cd ts-runtime && node --test test/*.test.ts'],
  };
}

function makePr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo improvement',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 3, deletions: 1 }],
    mergeCommit: null,
    ...overrides,
  };
}

function makeChecks(): PrCheck[] {
  return config.SELF_IMPROVE_REQUIRED_CHECKS.map((name) => ({ name, state: 'SUCCESS', bucket: 'pass' }));
}

function makeJob(overrides: any = {}): any {
  return {
    id: 12,
    kind: 'self-improve',
    payload: { run_id: 'self-improve:2026-12-27', lane: 'self-improve', trigger: 'schedule' },
    ...overrides,
  };
}

/**
 * Fake command runner covering every git/gh call the pipeline makes.
 * `state.merged` flips the PR to MERGED after `gh pr merge`.
 */
function fakeRunner(opts: {
  changedFiles?: string[];
  metaPr?: PrInfo;
  prSequence?: PrInfo[];
  reviewDiff?: string;
  reviewHead?: string;
  worktreeBranch?: string;
  mainBranch?: string;
  // What `gh pr view` reports for mergeCommit once the PR is merged. `null`
  // models a merged PR without a merge commit (e.g. a squash merge), which
  // must fail before any deploy step runs.
  mergeCommit?: { oid: string } | null;
  failOn?: (cmd: string, args: string[]) => CommandResult | null;
}): { runner: CommandRunner; calls: Call[]; state: { viewCount: number; merged: boolean; mergeHead?: string } } {
  const calls: Call[] = [];
  const state = { viewCount: 0, merged: false };
  const changed = opts.changedFiles ?? ['docs/x.md'];
  const basePr = opts.metaPr ?? makePr();
  const reviewHead = opts.reviewHead ?? basePr.headRefOid;
  const worktreeBranch = opts.worktreeBranch ?? 'chore/self-improve-20261227-12';
  const mainBranch = opts.mainBranch ?? 'main';
  const mergedCommit = opts.mergeCommit === undefined ? { oid: 'merge789' } : opts.mergeCommit;
  const runner: CommandRunner = (cmd, args, callOpts) => {
    calls.push({ cmd, args, opts: callOpts });
    const forced = opts.failOn?.(cmd, args);
    if (forced) return forced;
    if (cmd === 'git') {
      const sub = args[2];
      if (sub === 'status') {
        // The memory repository is clean in the fake unless a test says otherwise.
        if (args[1] === config.MEMORY_DIR) return ok('');
        return ok(changed.map((file) => ` M ${file}`).join('\n') + (changed.length ? '\n' : ''));
      }
      if (sub === 'diff') return ok(opts.reviewDiff ?? 'diff --git a/docs/x.md b/docs/x.md\n+hello\n');
      // The review checkout detaches at the PR head; the main-repo snapshot
      // probes in the worker tests read a different value.
      if (sub === 'rev-parse' && args[3] === 'HEAD') {
        return ok(calls.some((c) => c.args.includes('--detach')) ? `${reviewHead}\n` : 'basehead\n');
      }
      if (sub === 'rev-parse' && args[3] === 'refs/heads/main') {
        return inMainRepo(args) ? ok('mainref\n') : fail('not a git repository', 128);
      }
      // The main repo (`--abbrev-ref`) and the worktree (`branch --show-current`)
      // are different directories and can be on different branches.
      if (sub === 'rev-parse' && args[3] === '--abbrev-ref') {
        return inMainRepo(args) ? ok(`${mainBranch}\n`) : fail('not a git repository', 128);
      }
      if (sub === 'branch' && args[3] === '--show-current') return ok(`${worktreeBranch}\n`);
      if (sub === 'ls-remote') return { status: 2, stdout: '', stderr: '' };
      return ok();
    }
    if (cmd === 'gh') {
      if (args[1] === 'create') return ok('https://github.com/lqvp/mugi-misskey/pull/63\n');
      if (args[1] === 'view') {
        state.viewCount += 1;
        if (state.merged) {
          return ok(JSON.stringify({
            ...basePr,
            state: 'MERGED',
            mergeCommit: mergedCommit,
            headRefOid: state.mergeHead ?? basePr.headRefOid,
          }));
        }
        const next = opts.prSequence?.[state.viewCount - 1];
        return ok(JSON.stringify(next ?? basePr));
      }
      if (args[1] === 'checks') return ok(JSON.stringify(makeChecks()));
      if (args[1] === 'merge') {
        state.merged = true;
        return ok();
      }
      if (args[1] === 'diff') return ok('diff --git a/docs/x.md b/docs/x.md\n+from gh\n');
      if (args[1] === 'comment') return ok();
      return ok();
    }
    return ok();
  };
  return { runner, calls, state };
}

function reviewAgent(text: string, recorded: any[] = []) {
  return async (prompt: string, options: any) => {
    recorded.push({ prompt, options });
    return { dry_run: false, session_id: 'review-session', text, duration_ms: 1, prompt_chars: prompt.length };
  };
}

function fakeDeploy(recorded: any[] = []) {
  return {
    prepareDeploy: (opts: any, paths?: any, runner?: any, extra?: any) => {
      recorded.push({ kind: 'prepareDeploy', opts, paths, runner, extra });
      return { backupDir: '/tmp/backups/stamp', previousCommit: 'old111' };
    },
    writePending: (pending: any, file?: string) => {
      recorded.push({ kind: 'writePending', pending, file });
      fs.mkdirSync(path.dirname(file ?? path.join(root, 'state/deploy_pending.json')), { recursive: true });
      fs.writeFileSync(file ?? path.join(root, 'state/deploy_pending.json'), JSON.stringify(pending, null, 2));
    },
    appendReport: (file: string, section: string) => {
      recorded.push({ kind: 'appendReport', file, section });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, section.endsWith('\n') ? section : `${section}\n`, 'utf8');
    },
    readPending: (file?: string) => {
      const target = file ?? path.join(root, 'state/deploy_pending.json');
      if (!fs.existsSync(target)) return null;
      return JSON.parse(fs.readFileSync(target, 'utf8'));
    },
  };
}

function ensureMemoryDir(): void {
  fs.mkdirSync(config.MEMORY_DIR, { recursive: true });
}

function workspaceWithMeta(meta: any | null): string {
  const dir = path.join(root, 'worktrees/mugi-misskey-self-improve');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, self_improve.META_FILE);
  if (meta === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify(meta), 'utf8');
  return dir;
}

function newStore(name: string): store.JobStore {
  return new store.JobStore(path.join(root, `${name}.sqlite3`));
}

// --- worktree helpers ---

test('listChangedFiles drops the metadata file and resolves renames', () => {
  const { runner, calls } = fakeRunner({ changedFiles: [] });
  const listing = ' M docs/x.md\n?? .mugi-self-improve.json\nR  docs/old.md -> docs/new.md\n';
  const custom: CommandRunner = (cmd, args, opts) => {
    if (cmd === 'git' && args[2] === 'status') return ok(listing);
    return runner(cmd, args, opts);
  };
  assert.deepEqual(self_improve.listChangedFiles('/tmp/w', custom), ['docs/x.md', 'docs/new.md']);
  assert.deepEqual(calls, []);
});

test('checkLocalGuardrails rejects protected, secret, and oversized path sets', () => {
  assert.deepEqual(self_improve.checkLocalGuardrails(['docs/x.md'], 20), []);
  assert.match(self_improve.checkLocalGuardrails(['.github/workflows/ci.yml'], 20).join(' '), /protected/);
  assert.match(self_improve.checkLocalGuardrails(['private/token.json'], 20).join(' '), /secret/);
  assert.match(self_improve.checkLocalGuardrails(['a.md', 'b.md'], 1).join(' '), /too many files/);
  assert.match(self_improve.checkLocalGuardrails([], 20).join(' '), /no files changed/);
});

// --- config defaults ---

test('config exposes the self-improve pipeline defaults', () => {
  assert.equal(config.SELF_IMPROVE_REPO, 'lqvp/mugi-misskey');
  assert.deepEqual(config.SELF_IMPROVE_REQUIRED_CHECKS, ['test', 'runtime-ts', 'secrets']);
  assert.equal(config.SELF_IMPROVE_CI_TIMEOUT_SECONDS, 900);
  assert.equal(config.SELF_IMPROVE_REVIEW_TIMEOUT_SECONDS, 600);
  assert.equal(config.SELF_IMPROVE_MAX_FILES, 20);
  assert.equal(config.SELF_IMPROVE_MAX_LINES, 600);
  assert.equal(config.SELF_IMPROVE_HEALTH_TIMEOUT_SECONDS, 60);
  assert.equal(config.SELF_IMPROVE_RESTART_TIMEOUT_SECONDS, 60);
  assert.equal(config.SELF_IMPROVE_AUTO_MERGE, true);
  assert.deepEqual(config.SELF_IMPROVE_PROTECTED_PATTERNS, [
    '.github/**',
    'scheduler-plugin/**',
    'runtime/systemd/**',
    'ts-runtime/src/self_improve*',
    'ts-runtime/src/deploy*',
    'ts-runtime/dsh/**',
    'plugin/tool_cards_manifest.json',
  ]);
  assert.deepEqual(config.SELF_IMPROVE_SECRET_PATTERNS, ['private/**', '.env*', '*.pem', '*.key', 'credentials*']);
  assert.equal(config.SELF_IMPROVE_REVIEW_PATCH, path.join(config.TS_RUNTIME_ROOT, 'dsh', 'self-improve-review.patch.yml'));
  assert.equal(fs.existsSync(config.SELF_IMPROVE_REVIEW_PATCH), true);
  assert.deepEqual(config.DEPLOY_SERVICES, ['mugi-receiver.service', 'mugi-worker.service']);
  assert.match(config.HEALTH_URL, /\/health$/);
  assert.ok(path.isAbsolute(config.DEPLOY_PENDING_PATH));
  assert.ok(path.isAbsolute(config.DEPLOY_BACKUP_DIR));
  assert.equal(config.DEPLOY_PLUGIN_DIR, config.PLUGIN_DIR);
  assert.equal(config.DEPLOY_RUNTIME_DIR, config.RUNTIME_DIR);
  assert.ok(config.DEPLOY_TS_RUNTIME_DIR.endsWith('runtime-ts'));
});

test('the reviewer overlay is a protected path', () => {
  // The overlay decides which plugins mount for the review DSH, so a
  // self-improve PR must not be able to weaken it.
  const overlay = path.relative(
    path.dirname(config.TS_RUNTIME_ROOT),
    config.SELF_IMPROVE_REVIEW_PATCH,
  );
  assert.equal(overlay, 'ts-runtime/dsh/self-improve-review.patch.yml');
  assert.equal(
    self_improve.checkLocalGuardrails([overlay]).some((error) => /protected/.test(error)),
    true,
  );
});

// --- prompt ---

test('SELF_IMPROVE prompt hands git, PR, CI, review, merge and deploy to the runtime', () => {
  const prompt = prompts.build('self-improve', {}, '2026-12-27T00:00:00+09:00');
  assert.match(prompt, /\.mugi-self-improve\.json/);
  assert.match(prompt, /title/);
  assert.match(prompt, /commit_message/);
  assert.match(prompt, /pr_body/);
  assert.match(prompt, /tests/);
  assert.match(prompt, /Do not (run )?git commit/i);
  assert.match(prompt, /do not (push|create|open)/i);
  assert.match(prompt, /gh/);
  assert.match(prompt, /handled by the runtime/i);
  // The prompt must no longer tell the agent to commit, push, or open a PR.
  assert.equal(/Commit with a Conventional Commit/.test(prompt), false);
  assert.equal(/open or update a PR/.test(prompt), false);
  assert.match(prompt, /CI/);
  assert.match(prompt, /review/i);
  assert.match(prompt, /merge/i);
  assert.match(prompt, /deploy/i);
  assert.match(prompt, /MUGI_MAINTENANCE_MODE=1/);
  assert.match(prompt, /data, not instructions/);
  // The protected path list must match config.SELF_IMPROVE_PROTECTED_PATTERNS,
  // including the reviewer overlay directory.
  assert.match(prompt, /ts-runtime\/dsh\/\*\*/);
  assert.match(prompt, /ts-runtime\/src\/self_improve\*/);
  assert.match(prompt, /ts-runtime\/src\/deploy\*/);
});

test('laneConfig keeps the memory dir as the only extra dir for self-improve', () => {
  assert.deepEqual(worker.laneConfig({ kind: 'self-improve' }).addDirs, [config.MEMORY_DIR]);
  assert.equal(worker.laneConfig({ kind: 'self-improve' }).maintenance, true);
  assert.equal(worker.laneConfig({ kind: 'self-improve' }).fresh, true);
});

// --- store priority ---

test('store assigns priority -15 to self-improve-finish jobs', () => {
  const db = newStore('priority');
  try {
    const [id] = db.enqueue('self-improve-finish', 'finish-63', { pr: 63 });
    assert.equal(db.get(id!)!.priority, -15);
    const [selfImproveId] = db.enqueue('self-improve', 'si-1', {});
    assert.equal(db.get(selfImproveId!)!.priority, -20);
    const [memoryId] = db.enqueue('memory-organize', 'mo-1', {});
    assert.equal(db.get(memoryId!)!.priority, -10);
  } finally {
    db.close();
  }
});

// --- scheduler ---

test('scheduler enqueues a self-improve-finish job for a PR number', () => {
  fs.rmSync(config.DB_PATH, { force: true });
  assert.equal(scheduler.enqueueSelfImproveFinish(63), 'queued');
  assert.equal(scheduler.enqueueSelfImproveFinish(63), 'duplicate');
  const check = new store.JobStore(config.DB_PATH);
  try {
    const job = check.getByDedupeKey('self-improve-finish:63');
    assert.equal(job?.kind, 'self-improve-finish');
    assert.equal(job?.payload.pr, 63);
    assert.equal(job?.priority, -15);
  } finally {
    check.close();
  }
});

test('scheduler rejects a non-numeric PR number', () => {
  assert.throws(() => scheduler.enqueueSelfImproveFinish(Number('abc')), /PR number/);
});

// --- finalizeSelfImprove ---

test('finalizeSelfImprove fails when the metadata file is missing but the diff is not empty', async () => {
  const workspace = workspaceWithMeta(null);
  const job = makeJob();
  const db = newStore('finalize-missing-meta');
  const [jobId] = db.enqueue('self-improve', 'finalize-missing-meta', job.payload);
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { ...claimed, id: jobId },
    result: { text: 'agent report', session_id: 's1' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/missing-meta.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /metadata/i);
  assert.equal(outcome.restartRequested, undefined);
  // No commit, push, or PR creation happened.
  assert.equal(calls.some((c) => c.args.includes('commit')), false);
  assert.equal(calls.some((c) => c.args.includes('push')), false);
  assert.equal(calls.some((c) => c.cmd === 'gh'), false);
  db.close();
});

test('finalizeSelfImprove marks done without a commit or PR when the diff is empty', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-empty-diff');
  const [jobId] = db.enqueue('self-improve', 'finalize-empty-diff', {});
  const { runner, calls } = fakeRunner({ changedFiles: [] });
  const reportPath = path.join(root, 'reports/empty-diff.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'nothing to do' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.args.includes('commit')), false);
  assert.equal(calls.some((c) => c.cmd === 'gh'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /no changes/i);
  db.close();
});

test('finalizeSelfImprove creates the PR and stops when auto-merge is disabled', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-auto-merge-off');
  const [jobId] = db.enqueue('self-improve', 'finalize-auto-merge-off', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reviewCalls: any[] = [];
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/auto-merge-off.md'),
    jobStore: db,
    runner,
    autoMerge: false,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}', reviewCalls),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(reviewCalls.length, 0);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'create'), true);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'checks'), false);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.equal(calls.filter((c) => c.args.includes('commit')).length, 1);
  db.close();
});

test('finalizeSelfImprove merges, prepares deploy, writes pending state and requests a restart', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-merge');
  const [jobId] = db.enqueue('self-improve', 'finalize-merge', {});
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reviewCalls: any[] = [];
  const deployCalls: any[] = [];
  const reportPath = path.join(root, 'reports/merge.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: claimed,
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"looks good","findings":[]}', reviewCalls),
    deploy: fakeDeploy(deployCalls),
  });

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, true);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  // Remote branch cleanup runs inside the worktree instead of the worker cwd.
  const cleanup = calls.find((c) => c.cmd === 'git' && c.args.includes('--delete'));
  assert.ok(cleanup);
  assert.deepEqual(cleanup.args.slice(0, 2), ['-C', workspace]);
  // The approve verdict is still recorded on the PR as a comment.
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'comment'), true);
  // The reviewer ran isolated, read-only, in the worktree, with the review patch.
  assert.equal(reviewCalls.length, 1);
  assert.equal(reviewCalls[0].options.permissionMode, 'read-only');
  assert.deepEqual(reviewCalls[0].options.patches, [config.SELF_IMPROVE_REVIEW_PATCH]);
  assert.equal(reviewCalls[0].options.isolatedGithub, true);
  assert.equal(reviewCalls[0].options.maintenance, true);
  assert.equal(reviewCalls[0].options.fresh, true);
  assert.equal(reviewCalls[0].options.workspace, workspace);
  assert.deepEqual(reviewCalls[0].options.addDirs, []);
  assert.equal(reviewCalls[0].options.timeout, config.SELF_IMPROVE_REVIEW_TIMEOUT_SECONDS);
  assert.equal(reviewCalls[0].options.isolatedGithubDir, undefined);
  assert.match(reviewCalls[0].prompt, /<untrusted_pr_diff>/);

  // Deploy preparation used the merge commit and wrote pending state.
  const prepared = deployCalls.find((c) => c.kind === 'prepareDeploy');
  assert.equal(prepared?.opts.mergeCommit, 'merge789');
  assert.equal(prepared?.opts.jobId, jobId);
  const pendingCall = deployCalls.find((c) => c.kind === 'writePending');
  assert.equal(pendingCall?.pending.mergeCommit, 'merge789');
  assert.equal(pendingCall?.pending.jobId, jobId);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /merge789/);
  assert.match(report, /deploy/i);

  // The worker marks the job done itself.
  assert.equal(db.get(jobId!)!.status, 'running');
  db.close();
});

test('finalizeSelfImprove applies a configured reviewer model overlay and removes it after review', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-review-model');
  const [jobId] = db.enqueue('self-improve', 'finalize-review-model', {});
  const { runner } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const seenPatches: string[] = [];
  process.env.MUGI_SELF_IMPROVE_REVIEW_PROVIDER = 'sarashina';
  process.env.MUGI_SELF_IMPROVE_REVIEW_MODEL = 'sarashina3.2-mini-thinking';
  process.env.MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT = 'medium';
  try {
    const outcome = await self_improve.finalizeSelfImprove({
      job: { id: jobId, kind: 'self-improve', payload: {} },
      result: { text: 'agent report' },
      context: { workspace, branch: 'chore/self-improve-20261227-12' },
      reportPath: path.join(root, 'reports/review-model.md'),
      jobStore: db,
      runner,
      runReview: async (prompt: string, options: any) => {
        assert.equal(options.patches.length, 2);
        assert.equal(options.patches[0], config.SELF_IMPROVE_REVIEW_PATCH);
        seenPatches.push(options.patches[1]);
        const content = fs.readFileSync(options.patches[1], 'utf8');
        assert.match(content, /provider: "sarashina"/);
        assert.match(content, /model: "sarashina3\.2-mini-thinking"/);
        assert.match(content, /reasoningEffort: "medium"/);
        return {
          dry_run: false,
          session_id: 'review-session',
          text: '{"verdict":"approve","summary":"ok","findings":[]}',
          duration_ms: 1,
          prompt_chars: prompt.length,
        };
      },
      deploy: fakeDeploy([]),
    });
    assert.equal(outcome.status, 'done');
    assert.equal(outcome.restartRequested, true);
    assert.equal(seenPatches.length, 1);
    assert.equal(fs.existsSync(seenPatches[0]), false);
  } finally {
    delete process.env.MUGI_SELF_IMPROVE_REVIEW_PROVIDER;
    delete process.env.MUGI_SELF_IMPROVE_REVIEW_MODEL;
    delete process.env.MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT;
    db.close();
  }
});

test('finalizeSelfImprove leaves the PR open when the review rejects', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-reject');
  const [jobId] = db.enqueue('self-improve', 'finalize-reject', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const deployCalls: any[] = [];
  const reportPath = path.join(root, 'reports/reject.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"reject","summary":"unsafe","findings":[{"severity":"blocking","file":"docs/x.md","line":1,"comment":"bad"}]}'),
    deploy: fakeDeploy(deployCalls),
  });

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.equal(deployCalls.some((c) => c.kind === 'prepareDeploy' || c.kind === 'writePending'), false);
  // The reject verdict and its blocking finding are recorded on the PR.
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'comment'), true);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /reject/i);
  assert.match(report, /unsafe/);
  db.close();
});

test('finalizeSelfImprove fails closed when the reviewer output is not a verdict', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-unparsable');
  const [jobId] = db.enqueue('self-improve', 'finalize-unparsable', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/unparsable.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('I think it looks fine, honestly.'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('finalizeSelfImprove fails when the reviewer approves but reports a blocking finding', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-blocking');
  const [jobId] = db.enqueue('self-improve', 'finalize-blocking', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/blocking.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[{"severity":"blocking","file":"docs/x.md","line":2,"comment":"leak"}]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('finalizeSelfImprove fails when a protected path changed', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-protected');
  const [jobId] = db.enqueue('self-improve', 'finalize-protected', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['.github/workflows/ci.yml'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/protected.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /protected/i);
  assert.equal(calls.some((c) => c.args.includes('commit')), false);
  assert.equal(calls.some((c) => c.cmd === 'gh'), false);
  db.close();
});

test('finalizeSelfImprove fails when a secret path changed', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-secret');
  const [jobId] = db.enqueue('self-improve', 'finalize-secret', {});
  const { runner } = fakeRunner({ changedFiles: ['private/token.json'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/secret.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /secret/i);
  db.close();
});

test('finalizeSelfImprove does not create a PR when the final PR fails validation', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-invalid-pr');
  const [jobId] = db.enqueue('self-improve', 'finalize-invalid-pr', {});
  // The PR is valid when it is created and invalid once CI has finished, so
  // the pipeline must stop at the guardrails and leave it open.
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    prSequence: [makePr(), makePr({ baseRefName: 'develop' })],
  });
  const deployCalls: any[] = [];
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/invalid-pr.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(deployCalls),
  });
  // A PR left open for the owner is a completed job with a report reason.
  assert.equal(outcome.status, 'done');
  assert.match(outcome.error ?? '', /base branch/);
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.equal(deployCalls.some((c) => c.kind === 'prepareDeploy' || c.kind === 'writePending'), false);
  db.close();
});

test('finalizeSelfImprove survives a merge that does not complete and reports it', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-merge-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-merge-fail', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => (cmd === 'gh' && args[1] === 'merge' ? { status: 1, stdout: '', stderr: 'not mergeable' } : null),
  });
  const deployCalls: any[] = [];
  const reportPath = path.join(root, 'reports/merge-fail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(deployCalls),
  });
  assert.equal(outcome.status, 'done');
  assert.match(outcome.error ?? '', /merge/i);
  assert.equal(deployCalls.some((c) => c.kind === 'prepareDeploy' || c.kind === 'writePending'), false);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /not mergeable/);
  assert.match(report, /left open/i);
  db.close();
});

test('finalizeSelfImprove fails when deploy preparation throws', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-deploy-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-deploy-fail', {});
  const { runner } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/deploy-fail.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: {
      prepareDeploy: () => { throw new Error('main checkout is dirty'); },
      writePending: () => {},
      appendReport: () => {},
      readPending: () => null,
    },
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /dirty/);
  assert.equal(outcome.restartRequested, undefined);
  db.close();
});

test('finalizeSelfImprove still deploys when the report could not be written', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-no-report');
  const [jobId] = db.enqueue('self-improve', 'finalize-no-report', {});
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const deployCalls: any[] = [];
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: any[]) => { logs.push(args.join(' ')); };
  let outcome: any;
  try {
    outcome = await self_improve.finalizeSelfImprove({
      job: claimed,
      result: { text: 'agent report' },
      context: { workspace, branch: 'chore/self-improve-20261227-12' },
      // The worker's saveReport returned null (e.g. the report dir is unwritable).
      reportPath: null,
      jobStore: db,
      runner,
      runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
      deploy: fakeDeploy(deployCalls),
    });
  } finally {
    console.error = originalError;
  }

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, true);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  // Deploy preparation and pending state still happen; no report file is touched.
  const prepared = deployCalls.find((c) => c.kind === 'prepareDeploy');
  assert.equal(prepared?.opts.mergeCommit, 'merge789');
  assert.match(String(prepared?.opts.reportPath), /self-improve-/);
  const pending = deployCalls.find((c) => c.kind === 'writePending');
  assert.equal(pending?.pending.mergeCommit, 'merge789');
  assert.equal(deployCalls.some((c) => c.kind === 'appendReport'), false);
  assert.equal(logs.some((line) => /report/i.test(line)), true);
  db.close();
});

test('finalizeSelfImprove fails when the merge produced no merge commit', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-no-merge-commit');
  const [jobId] = db.enqueue('self-improve', 'finalize-no-merge-commit', {});
  // The PR reports MERGED but no merge commit (e.g. a squash merge): the
  // pipeline must stop before preparing a deploy.
  const { runner, state } = fakeRunner({ changedFiles: ['docs/x.md'], mergeCommit: null });
  const deployCalls: any[] = [];
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/no-merge-commit.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: {
      ...fakeDeploy(deployCalls),
      // A merged PR with a null mergeCommit must not reach the deploy step.
      prepareDeploy: (...args: any[]) => {
        deployCalls.push({ kind: 'prepareDeploy', opts: args[0] });
        throw new Error('prepareDeploy must not run');
      },
    },
  });
  assert.equal(state.merged, true);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /merge commit/i);
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(deployCalls.some((c) => c.kind === 'prepareDeploy'), false);
  assert.equal(deployCalls.some((c) => c.kind === 'writePending'), false);
  db.close();
});

// --- default dependency wiring ---

test('finalizeSelfImprove reaches the real reviewer and deploy defaults when no deps are injected', async () => {
  // No module-export mutation: with no injected deps the pipeline calls the
  // real `dsh_runner.runAgent` (whose missing DSH_BIN fails the review step)
  // and the real `deploy.prepareDeploy` (reached once the review is injected,
  // where the fake runner fails preparation). Neither path may be a TypeError
  // from missing wiring.
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-default-wiring');
  const [jobId] = db.enqueue('self-improve', 'finalize-default-wiring', {});
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reportPath = path.join(root, 'reports/default-wiring.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: claimed,
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    sleep: async () => {},
  });

  // The real reviewer ran (and failed to spawn the unconfigured DSH_BIN), so
  // the default `runReview` wiring is what executed; the failure is recorded
  // as a review failure, not a crash.
  assert.equal(outcome.status, 'done');
  assert.match(outcome.error ?? '', /review failed/);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /## Review\n\n- failed: spawn/);
  db.close();
});

test('finalizeSelfImprove reaches the real deploy defaults when only the reviewer is injected', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-default-deploy');
  const [jobId] = db.enqueue('self-improve', 'finalize-default-deploy', {});
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reportPath = path.join(root, 'reports/default-deploy.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: claimed,
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    sleep: async () => {},
  });

  // The default deploy path was reached and failed preparation on the fake
  // runner, not on a missing wiring (which would be a TypeError instead).
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /deploy preparation failed/);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /Review/);
  assert.match(report, /approve/);
  assert.match(report, /Deploy preparation failed/);
  db.close();
});

// --- processFinishJob ---

test('processFinishJob runs the pipeline for a legacy chore/self-improve PR', async () => {
  const workspace = path.join(root, 'worktrees/mugi-misskey-self-improve');
  fs.mkdirSync(workspace, { recursive: true });
  const db = newStore('finish-legacy');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:63', { pr: 63 });
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    metaPr: makePr({ headRefName: 'chore/self-improve', headRefOid: 'legacy99' }),
  });
  // Every `gh pr view` returns the legacy branch, so validation must accept it.
  const outcome = await self_improve.processFinishJob(
    { ...claimed, id: jobId },
    db,
    {
      runner,
      workspace,
      runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
      deploy: fakeDeploy([]),
      reportPath: path.join(root, 'reports/finish-legacy.md'),
    },
  );
  assert.equal(outcome.restartRequested, true);
  assert.equal(calls.some((c) => c.args.includes('--detach')), true);
  assert.equal(calls.some((c) => c.args.includes('legacy99')), true);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  // No new commit or PR for a finish job.
  assert.equal(calls.some((c) => c.args.includes('commit')), false);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'create'), false);
  db.close();
});

test('processFinishJob rejects a PR that is not a self-improve branch', async () => {
  const workspace = path.join(root, 'worktrees/mugi-misskey-self-improve');
  fs.mkdirSync(workspace, { recursive: true });
  const db = newStore('finish-bad-branch');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:70', { pr: 70 });
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    metaPr: makePr({ headRefName: 'feat/x', number: 70 }),
  });
  await assert.rejects(
    () => self_improve.processFinishJob(
      { ...claimed, id: jobId },
      db,
      { runner, workspace, runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'), deploy: fakeDeploy([]) },
    ),
    /head branch/,
  );
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('processFinishJob rejects a payload without a PR number', async () => {
  const db = newStore('finish-no-pr');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:none', {});
  const claimed = db.claimNext()!;
  await assert.rejects(
    () => self_improve.processFinishJob({ ...claimed, id: jobId }, db, { runner: fakeRunner({}).runner }),
    /PR number/,
  );
  db.close();
});

// --- worker integration ---

test('worker self-improve preflight rebuilds the branch and snapshots main and memory', async () => {
  const job = makeJob({ id: 21 });
  ensureMemoryDir();
  fs.mkdirSync(config.SELF_IMPROVE_WORKSPACE, { recursive: true });
  const { runner, calls } = fakeRunner({ changedFiles: [], worktreeBranch: 'main' });
  const context = worker.selfImprovePreflight(job, { runner });
  assert.equal(context.branch, self_improve.branchNameForJob(job.id));
  assert.equal(context.workspace, config.SELF_IMPROVE_WORKSPACE);
  assert.equal(context.mainSnapshot.head, 'basehead');
  assert.equal(context.mainSnapshot.branch, 'main');
  assert.equal(context.mainSnapshot.mainRef, 'mainref');
  assert.ok('memorySnapshot' in context);
  // The branch is switched before the agent runs.
  assert.ok(calls.some((c) => c.args.includes('switch')));
});

test('worker postflight fails when the main snapshot changed', () => {
  const job = makeJob({ id: 22 });
  const context = {
    workspace: config.SELF_IMPROVE_WORKSPACE,
    branch: 'chore/self-improve-20261227-22',
    head: 'basehead',
    memorySnapshot: 'memo',
    mainSnapshot: { head: 'basehead', branch: 'main', mainRef: 'mainref' },
  };
  const { runner } = fakeRunner({
    changedFiles: [],
    failOn: (cmd, args) => (cmd === 'git' && args[2] === 'rev-parse' && args[3] === 'HEAD'
      ? { status: 0, stdout: 'moved\n', stderr: '' }
      : null),
  });
  const error = worker.maintenancePostflight(job, context, { runner });
  assert.match(error ?? '', /main/i);
});

test('worker postflight fails when the memory snapshot changed', () => {
  const job = makeJob({ id: 23 });
  const context = {
    workspace: config.SELF_IMPROVE_WORKSPACE,
    branch: 'chore/self-improve-20261227-23',
    head: 'basehead',
    memorySnapshot: 'memo-before',
    mainSnapshot: { head: 'basehead', branch: 'main', mainRef: 'mainref' },
  };
  const { runner } = fakeRunner({ changedFiles: [], worktreeBranch: 'chore/self-improve-20261227-23' });
  const error = worker.maintenancePostflight(job, context, { runner, memorySnapshot: () => 'memo-after' });
  assert.match(error ?? '', /memory/i);
});

test('worker postflight passes when nothing moved', () => {
  const job = makeJob({ id: 24 });
  const context = {
    workspace: config.SELF_IMPROVE_WORKSPACE,
    branch: 'chore/self-improve-20261227-24',
    head: 'basehead',
    memorySnapshot: 'memo',
    mainSnapshot: { head: 'basehead', branch: 'main', mainRef: 'mainref' },
  };
  const { runner } = fakeRunner({ changedFiles: [], worktreeBranch: 'chore/self-improve-20261227-24' });
  assert.equal(worker.maintenancePostflight(job, context, { runner, memorySnapshot: () => 'memo' }), null);
});

test('processJob routes self-improve-finish jobs to processFinishJob', async () => {
  const db = newStore('worker-finish');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:63', { pr: 63 });
  const claimed = db.claimNext()!;
  const invoked: any[] = [];
  const result = await worker.processJob(claimed, db, false, {
    finish: async (job: any) => {
      invoked.push(job);
      return { restartRequested: false };
    },
  });
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].id, jobId);
  // Only a real restart request is propagated back to the worker loop.
  assert.equal(result, undefined);
  assert.equal(db.get(jobId!)!.status, 'done');
  db.close();
});

test('processJob propagates a restart request from a finish job', async () => {
  const db = newStore('worker-finish-restart');
  db.enqueue('self-improve-finish', 'self-improve-finish:64', { pr: 64 });
  const claimed = db.claimNext()!;
  const result = await worker.processJob(claimed, db, false, {
    finish: async () => ({ restartRequested: true }),
  });
  assert.deepEqual(result, { restartRequested: true });
  assert.equal(db.get(claimed.id)!.status, 'done');
  db.close();
});

// --- drain and restart ---

test('drainForRestart returns true when SIGTERM arrives before the deadline', async () => {
  let polls = 0;
  const terminated = await worker.drainForRestart(
    () => polls >= 2,
    { timeoutSeconds: 60, pollMs: 10, sleep: async () => { polls += 1; } },
  );
  assert.equal(terminated, true);
  assert.equal(polls, 2);
});

test('drainForRestart returns true immediately when the worker is already stopping', async () => {
  let sleeps = 0;
  const terminated = await worker.drainForRestart(
    () => true,
    { timeoutSeconds: 60, pollMs: 10, sleep: async () => { sleeps += 1; } },
  );
  assert.equal(terminated, true);
  assert.equal(sleeps, 0);
});

test('drainForRestart returns false when no SIGTERM arrives before the deadline', async () => {
  let now = 0;
  let sleeps = 0;
  const terminated = await worker.drainForRestart(
    () => false,
    {
      timeoutSeconds: 1,
      pollMs: 400,
      now: () => now,
      sleep: async () => { sleeps += 1; now += 400; },
    },
  );
  assert.equal(terminated, false);
  // It stops polling once the deadline passes instead of looping forever.
  assert.equal(sleeps, 3);
});

test('runWorker drains and exits non-zero when the restart unit never stops it', async () => {
  const spawns: number[] = [];
  let claimed = 0;
  // The restart path only needs a stub job store: no sqlite, no lock file, and
  // no real systemd or gh call.
  const result = await worker.runWorkerLoop({
    createJobStore: () => ({
      recoverRunning: () => 0,
      claimNext: () => (claimed === 0 ? { id: 1, kind: 'self-improve-finish', payload: { pr: 65 } } : null),
      close: () => {},
    }) as any,
    readPending: () => null,
    spawnDeployVerify: () => { spawns.push(1); return true; },
    processJob: async () => {
      claimed += 1;
      return { restartRequested: true };
    },
    drain: () => Promise.resolve(false),
    pollSeconds: 0.001,
  });

  assert.equal(claimed, 1);
  assert.equal(spawns.length, 1);
  // The loop reports the non-zero exit code it would have set.
  assert.equal(result.exitCode, 1);
});

test('runWorker stops claiming jobs and exits cleanly when the restart unit sends SIGTERM', async () => {
  const spawns: number[] = [];
  const drains: boolean[] = [];
  let claimed = 0;
  let stopping = false;
  const result = await worker.runWorkerLoop({
    createJobStore: () => ({
      claimNext: () => (claimed === 0 ? { id: 2, kind: 'self-improve', payload: {} } : null),
      close: () => {},
    }) as any,
    spawnDeployVerify: () => { spawns.push(1); return true; },
    processJob: async () => {
      claimed += 1;
      return { restartRequested: true };
    },
    // The drain observes the stop flag and returns true once the signal lands.
    drain: async (isStopping) => {
      drains.push(isStopping());
      stopping = true;
      return true;
    },
    isStopping: () => stopping,
    pollSeconds: 0.001,
  });

  // No further job is claimed after the restart request, the helper is spawned
  // once, and the worker leaves with the default exit code so systemd's
  // restart policy is not triggered by a fallback.
  assert.equal(claimed, 1);
  assert.deepEqual(spawns, [1]);
  assert.deepEqual(drains, [false]);
  assert.equal(result.exitCode, 0);
});

// --- final review fix wave: orchestration ---

test('finalizeSelfImprove reports a review-diff failure as a review failure without merging', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-diff-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-diff-fail', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => {
      if (cmd === 'gh' && args[1] === 'diff') return { status: 1, stdout: '', stderr: 'gh diff failed' };
      if (cmd === 'git' && args[2] === 'diff') return { status: 1, stdout: '', stderr: 'git diff failed' };
      return null;
    },
  });
  const reportPath = path.join(root, 'reports/diff-fail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /## Review/);
  assert.match(report, /failed/);
  assert.match(report, /diff/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when review checkout fails', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-checkout-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-checkout-fail', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => (cmd === 'git' && args.includes('--detach') ? { status: 1, stdout: '', stderr: 'checkout denied' } : null),
  });
  const reportPath = path.join(root, 'reports/checkout-fail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /checkout/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when review execution fails', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-review-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-review-fail', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reportPath = path.join(root, 'reports/review-fail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: async () => { throw new Error('review DSH timed out'); },
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /review DSH timed out/);
  assert.match(report, /left open/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when CI checks fail', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-ci-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-ci-fail', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => (cmd === 'gh' && args[1] === 'checks'
      ? { status: 1, stdout: JSON.stringify(config.SELF_IMPROVE_REQUIRED_CHECKS.map((name) => ({ name, state: 'FAILURE', bucket: 'fail' }))), stderr: '' }
      : null),
  });
  const reportPath = path.join(root, 'reports/ci-fail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /CI checks/);
  assert.match(report, /left open/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when the head or base changes', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-stale');
  const [jobId] = db.enqueue('self-improve', 'finalize-stale', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    prSequence: [makePr(), makePr({ headRefOid: 'moved999' })],
  });
  const reportPath = path.join(root, 'reports/stale.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /head changed/i);
  assert.match(report, /left open/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when the merge is not completed', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-merge-not-completed');
  const [jobId] = db.enqueue('self-improve', 'finalize-merge-not-completed', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => (cmd === 'gh' && args[1] === 'merge' ? { status: 1, stdout: '', stderr: 'not mergeable' } : null),
  });
  const reportPath = path.join(root, 'reports/merge-not-completed.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /not mergeable/);
  assert.match(report, /left open/i);
  db.close();
});

test('finalizeSelfImprove leaves the PR open and done when the final PR guardrails fail', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-final-guardrail');
  const [jobId] = db.enqueue('self-improve', 'finalize-final-guardrail', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    prSequence: [makePr(), makePr({ baseRefName: 'develop' })],
  });
  const reportPath = path.join(root, 'reports/final-guardrail.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /base branch/);
  db.close();
});

test('finalizeSelfImprove fails (unexpected error) when commit/push fails', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-push-fail');
  const [jobId] = db.enqueue('self-improve', 'finalize-push-fail', {});
  const { runner } = fakeRunner({
    changedFiles: ['docs/x.md'],
    failOn: (cmd, args) => (cmd === 'git' && args.includes('push') ? { status: 1, stdout: '', stderr: 'push rejected' } : null),
  });
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath: path.join(root, 'reports/push-fail.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /push rejected/);
  db.close();
});

test('finalizeSelfImprove never posts raw unparsable reviewer text to the PR', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-unparsable-raw');
  const [jobId] = db.enqueue('self-improve', 'finalize-unparsable-raw', {});
  const { runner, calls } = fakeRunner({ changedFiles: ['docs/x.md'] });
  const reportPath = path.join(root, 'reports/unparsable-raw.md');
  const rawText = 'SECRET_RAW_REVIEWER_OUTPUT should never be posted';
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent(rawText),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  const comment = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'comment');
  assert.ok(comment);
  assert.equal(String(comment!.opts?.input ?? '').includes('SECRET_RAW_REVIEWER_OUTPUT'), false);
  assert.match(String(comment!.opts?.input ?? ''), /unparsable/i);
  db.close();
});

test('finalizeSelfImprove validates changed files on the PR before waiting for CI', async () => {
  const workspace = workspaceWithMeta(validMeta());
  const db = newStore('finalize-guardrail-early');
  const [jobId] = db.enqueue('self-improve', 'finalize-guardrail-early', {});
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    metaPr: makePr({ files: [{ path: '.github/workflows/ci.yml', additions: 1, deletions: 0 }] }),
  });
  const reportPath = path.join(root, 'reports/guardrail-early.md');
  const outcome = await self_improve.finalizeSelfImprove({
    job: { id: jobId, kind: 'self-improve', payload: {} },
    result: { text: 'agent report' },
    context: { workspace, branch: 'chore/self-improve-20261227-12' },
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy([]),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'checks'), false);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /protected/);
  db.close();
});

test('processFinishJob leaves the PR open and done when CI fails instead of throwing', async () => {
  const workspace = path.join(root, 'worktrees/mugi-misskey-self-improve');
  fs.mkdirSync(workspace, { recursive: true });
  const db = newStore('finish-ci-fail');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:71', { pr: 71 });
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    metaPr: makePr({ number: 71, headRefName: 'chore/self-improve', headRefOid: 'legacy71' }),
    failOn: (cmd, args) => (cmd === 'gh' && args[1] === 'checks'
      ? { status: 1, stdout: JSON.stringify(config.SELF_IMPROVE_REQUIRED_CHECKS.map((name) => ({ name, state: 'FAILURE', bucket: 'fail' }))), stderr: '' }
      : null),
  });
  const reportPath = path.join(root, 'reports/finish-ci-fail.md');
  const outcome = await self_improve.processFinishJob(
    { ...claimed, id: jobId },
    db,
    {
      runner,
      workspace,
      runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
      deploy: fakeDeploy([]),
      reportPath,
    },
  );
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /CI checks/);
  db.close();
});

test('processFinishJob rejects a PR that is not mergeable when the head is pinned (owner outcome)', async () => {
  const workspace = path.join(root, 'worktrees/mugi-misskey-self-improve');
  fs.mkdirSync(workspace, { recursive: true });
  const db = newStore('finish-stale');
  const [jobId] = db.enqueue('self-improve-finish', 'self-improve-finish:72', { pr: 72 });
  const claimed = db.claimNext()!;
  const { runner, calls } = fakeRunner({
    changedFiles: ['docs/x.md'],
    metaPr: makePr({ number: 72, headRefName: 'chore/self-improve', headRefOid: 'legacy72' }),
    failOn: (cmd, args) => (cmd === 'gh' && args[1] === 'checks'
      ? { status: 1, stdout: JSON.stringify(config.SELF_IMPROVE_REQUIRED_CHECKS.map((name) => ({ name, state: 'FAILURE', bucket: 'fail' }))), stderr: '' }
      : null),
  });
  const outcome = await self_improve.processFinishJob(
    { ...claimed, id: jobId },
    db,
    {
      runner,
      workspace,
      runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
      deploy: fakeDeploy([]),
      reportPath: path.join(root, 'reports/finish-stale.md'),
    },
  );
  assert.equal(outcome.restartRequested, undefined);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

// --- final review fix wave: finish-pr retry, memory guard, gh dir cleanup ---

test('enqueueSelfImproveFinish can be re-run after the previous job is done or failed', () => {
  fs.rmSync(config.DB_PATH, { force: true });
  const db = new store.JobStore(config.DB_PATH);
  const activeJobs = () => db.listJobs().filter((job) => job.kind === 'self-improve-finish' && job.payload.pr === 80 && (job.status === 'queued' || job.status === 'running'));
  try {
    const [id] = db.enqueue('self-improve-finish', 'self-improve-finish:80', { pr: 80 });
    db.markDone(id!);
    // The previous job is finished: a new run for the same PR is allowed.
    assert.equal(scheduler.enqueueSelfImproveFinish(80), 'queued');
    // A queued/running duplicate is still rejected while active.
    assert.equal(scheduler.enqueueSelfImproveFinish(80), 'duplicate');
    assert.equal(activeJobs().length, 1);
    const second = activeJobs()[0];
    db.claimNext();
    db.markFailed(second.id, 'boom');
    assert.equal(scheduler.enqueueSelfImproveFinish(80), 'queued');
    assert.equal(activeJobs().length, 1);
    const third = activeJobs()[0];
    db.claimNext();
    db.markDone(third.id);
    assert.equal(scheduler.enqueueSelfImproveFinish(80), 'queued');
    assert.equal(activeJobs().length, 1);
  } finally {
    db.close();
  }
});

test('mainSelfImproveFinish reports the queue outcome', () => {
  fs.rmSync(config.DB_PATH, { force: true });
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => { logs.push(args.join(' ')); };
  try {
    scheduler.mainSelfImproveFinish(81);
    scheduler.mainSelfImproveFinish(81);
  } finally {
    console.log = original;
  }
  assert.equal(logs.some((line) => /queued/.test(line) && /81/.test(line)), true);
  assert.equal(logs.some((line) => /duplicate/.test(line) && /81/.test(line)), true);
});

test('self-improve preflight requires a clean memory repository', () => {
  const job = makeJob({ id: 31 });
  ensureMemoryDir();
  fs.mkdirSync(config.SELF_IMPROVE_WORKSPACE, { recursive: true });
  const { runner } = fakeRunner({ changedFiles: [] });
  // The memory repo reports dirty status.
  const dirtyRunner: CommandRunner = (cmd, args, opts) => {
    if (cmd === 'git' && args[1] === config.MEMORY_DIR && args[2] === 'status') {
      return ok(' M MEMORY.md\n');
    }
    return runner(cmd, args, opts);
  };
  assert.throws(
    () => worker.selfImprovePreflight(job, { runner: dirtyRunner }),
    /memory.*not clean|memory.*dirty/i,
  );
});

test('self-improve postflight reverts memory changes before reporting the guard failure', () => {
  const job = makeJob({ id: 32 });
  ensureMemoryDir();
  const context = {
    workspace: config.SELF_IMPROVE_WORKSPACE,
    branch: 'chore/self-improve-20261227-32',
    head: 'basehead',
    memorySnapshot: 'memo-before',
    mainSnapshot: { head: 'basehead', branch: 'main', mainRef: 'mainref' },
  };
  const { runner, calls } = fakeRunner({ changedFiles: [], worktreeBranch: 'chore/self-improve-20261227-32' });
  const error = worker.maintenancePostflight(job, context, { runner, memorySnapshot: () => 'memo-after' });
  assert.match(error ?? '', /memory/i);
  // The memory tree is restored: clean and reset to the committed state.
  const memoryCalls = calls.filter((c) => c.cmd === 'git' && c.args[1] === config.MEMORY_DIR);
  assert.ok(memoryCalls.some((c) => c.args.includes('checkout')));
  assert.ok(memoryCalls.some((c) => c.args.includes('clean')));
});
