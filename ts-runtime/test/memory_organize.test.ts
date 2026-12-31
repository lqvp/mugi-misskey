import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-memory-organize-'));
const dshBin = path.join(root, 'dsh');
fs.writeFileSync(dshBin, '#!/bin/sh\n', { mode: 0o755 });
fs.mkdirSync(path.join(root, 'dsh-home'), { recursive: true });
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.MUGI_MISSKEY_DIR = path.join(root, 'mugi-misskey');
process.env.MUGI_PLUGIN_DIR = path.join(root, 'dsh-plugin');
process.env.MUGI_MEMORY_ORGANIZE_WORKSPACE = path.join(root, 'worktrees/mugi-memory-organize');
process.env.MUGI_DSH_BIN = dshBin;
process.env.DSH_HOME = path.join(root, 'dsh-home');
process.env.BOT_USERNAME = 'examplebot';
process.env.MISSKEY_HOST = 'https://example.test';
delete process.env.MUGI_SELF_IMPROVE_REVIEW_PROVIDER;
delete process.env.MUGI_SELF_IMPROVE_REVIEW_MODEL;
delete process.env.MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT;
fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });

const config = await import('../src/config.ts');
const memory_organize = await import('../src/memory_organize.ts');
const prompts = await import('../src/prompts.ts');
const store = await import('../src/store.ts');
const worker = await import('../src/worker.ts');
import type { CommandResult, CommandRunner } from '../src/command.ts';
import type { PrInfo } from '../src/pr_pipeline.ts';

type Call = { cmd: string; args: string[]; opts?: any };

function ok(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '' };
}

function makePr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 10,
    url: 'https://github.com/lqvp/mugi-memory/pull/10',
    title: 'chore(memory): archive overflow curiosity entries',
    body: 'body',
    headRefName: 'chore/memory-organize',
    headRefOid: 'm10',
    baseRefName: 'main',
    baseRefOid: 'main10',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [
      { path: 'files/misskey-social/curiosity.md', additions: 2, deletions: 4 },
      { path: 'files/misskey-social/curiosity-archive.md', additions: 10, deletions: 0 },
    ],
    mergeCommit: null,
    ...overrides,
  };
}

function fakeRunner(opts: {
  pr?: PrInfo | null;
  dirty?: string;
  ahead?: string;
  unknownViews?: number;
  mergeCommit?: { oid: string } | null;
  switchFail?: boolean;
  nameStatus?: string;
  fetchFail?: boolean;
  failOn?: (cmd: string, args: string[]) => CommandResult | null;
} = {}) {
  const calls: Call[] = [];
  const state = { viewCount: 0, merged: false, detached: false };
  const basePr = opts.pr === undefined ? makePr() : opts.pr;
  const unknownViews = opts.unknownViews ?? 0;
  const mergedCommit = opts.mergeCommit === undefined ? { oid: 'merge10' } : opts.mergeCommit;
  const runner: CommandRunner = (cmd, args, callOpts) => {
    calls.push({ cmd, args, opts: callOpts });
    const forced = opts.failOn?.(cmd, args);
    if (forced) return forced;
    if (cmd === 'git') {
      const sub = args[2];
      if (sub === 'status') return ok(opts.dirty ?? '');
      if (sub === 'branch' && args[3] === '--show-current') {
        return ok(state.detached ? '' : 'chore/memory-organize');
      }
      if (sub === 'rev-list') return ok(opts.ahead ?? '0');
      if (sub === 'fetch' && opts.fetchFail) return { status: 128, stdout: '', stderr: 'network down' };
      if (sub === 'diff' && args.includes('--name-status')) return ok(opts.nameStatus ?? '');
      if (sub === 'rev-parse' && args[3] === 'HEAD') return ok('m10');
      if (sub === 'checkout' && args.includes('--detach')) {
        state.detached = true;
        return ok();
      }
      if (sub === 'switch') {
        if (opts.switchFail) return { status: 1, stdout: '', stderr: 'cannot switch' };
        state.detached = false;
        return ok();
      }
      return ok();
    }
    if (cmd === 'gh') {
      if (args[1] === 'list') {
        if (!basePr) return ok('[]\n');
        return ok(`${JSON.stringify([{ number: basePr.number }])}\n`);
      }
      if (args[1] === 'view') {
        state.viewCount += 1;
        if (!basePr) return { status: 1, stdout: '', stderr: 'no PR' };
        if (state.merged) {
          return ok(JSON.stringify({
            ...basePr,
            state: 'MERGED',
            mergeCommit: mergedCommit,
            headRefOid: basePr.headRefOid,
          }));
        }
        const mergeable = state.viewCount <= unknownViews ? 'UNKNOWN' : basePr.mergeable;
        return ok(JSON.stringify({ ...basePr, mergeable }));
      }
      if (args[1] === 'checks') return ok('[]');
      if (args[1] === 'merge') {
        state.merged = true;
        return ok();
      }
      if (args[1] === 'diff') {
        return ok('diff --git a/files/misskey-social/curiosity.md b/files/misskey-social/curiosity.md\n');
      }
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
    return {
      dry_run: false,
      session_id: 'review-session',
      text,
      duration_ms: 1,
      prompt_chars: prompt.length,
    };
  };
}

function fakeDeploy(recorded: any[] = []) {
  return {
    prepareDeploy: (opts: any) => {
      recorded.push({ kind: 'prepareDeploy', opts });
      return { backupDir: '/tmp/backup', previousCommit: 'previous' };
    },
    writePending: (pending: any) => {
      recorded.push({ kind: 'writePending', pending });
    },
    appendReport: (file: string, section: string) => {
      recorded.push({ kind: 'appendReport', file, section });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, section.endsWith('\n') ? section : `${section}\n`, 'utf8');
    },
    readPending: () => null,
  };
}

function context(): any {
  return {
    workspace: process.env.MUGI_MEMORY_ORGANIZE_WORKSPACE,
    branch: 'chore/memory-organize',
  };
}

function newStore(name: string): store.JobStore {
  return new store.JobStore(path.join(root, `${name}.sqlite3`));
}

test('memoryOrganizeGuardrails uses memory-specific protected and secret paths', () => {
  const guardrails = memory_organize.memoryOrganizeGuardrails();
  assert.equal(guardrails.protectedPatterns.includes('MEMORY.md'), true);
  assert.equal(guardrails.protectedPatterns.includes('files/misskey-social/users/**'), true);
  assert.equal(guardrails.secretPatterns.includes('private/**'), true);
  assert.equal(guardrails.maxFiles, config.MEMORY_ORGANIZE_MAX_FILES);
  assert.equal(guardrails.maxLines, config.MEMORY_ORGANIZE_MAX_LINES);
});

test('config exposes the memory-organize pipeline defaults', () => {
  assert.equal(config.MEMORY_ORGANIZE_BRANCH, 'chore/memory-organize');
  assert.equal(config.MEMORY_ORGANIZE_REPO, 'lqvp/mugi-memory');
  assert.equal(config.MEMORY_ORGANIZE_AUTO_MERGE, true);
  assert.deepEqual(config.MEMORY_ORGANIZE_REQUIRED_CHECKS, []);
});

test('maintenancePostflight blocks memory-organize changes to protected users files', () => {
  const runner: CommandRunner = (cmd, args) => {
    if (cmd === 'git') {
      if (args[2] === 'branch' && args[3] === '--show-current') return ok('chore/memory-organize\n');
      if (args[2] === 'diff' && args.includes('--name-only')) {
        return ok('files/misskey-social/users/u1.md\n');
      }
      if (args[2] === 'status') return ok('');
      if (args[2] === 'rev-parse' && args[3] === '--verify') return ok('main10\n');
    }
    return ok();
  };
  const error = worker.maintenancePostflight(
    { kind: 'memory-organize' },
    { workspace: context().workspace, branch: 'chore/memory-organize', head: 'm10' },
    { runner },
  );
  assert.match(error ?? '', /forbidden paths changed/);
  assert.match(error ?? '', /users\/u1\.md/);
});

test('memory-organize prompt tells the agent to resolve conflicts and leaves review and merge to the runtime', () => {
  const prompt = prompts.build('memory-organize', {}, '2026-12-31T00:00:00+09:00');
  assert.match(prompt, /resolve the conflict in the affected memory files/);
  assert.match(prompt, /keeping both sides' entries without deleting any/);
  assert.match(prompt, /open or update a PR/);
  assert.match(prompt, /Review and merge are handled after you finish; do not wait for them/);
});

test('finalizeMemoryOrganize reviews and merges the open PR without deploy or branch deletion', async () => {
  const db = newStore('merge');
  const [jobId] = db.enqueue('memory-organize', 'merge', {});
  const job = db.claimNext()!;
  const { runner, calls, state } = fakeRunner();
  const reviewCalls: any[] = [];
  const deployCalls: any[] = [];
  const reportPath = path.join(root, 'reports/merge.md');
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"looks good","findings":[]}', reviewCalls),
    deploy: fakeDeploy(deployCalls),
  });

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.restartRequested, undefined);
  const merge = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'merge');
  assert.ok(merge);
  assert.equal(merge.args.includes('--match-head-commit'), true);
  assert.equal(merge.args.includes('m10'), true);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'comment'), true);
  assert.equal(calls.some((c) => c.cmd === 'git' && c.args.includes('--delete')), false);
  assert.equal(deployCalls.some((c) => c.kind === 'prepareDeploy' || c.kind === 'writePending'), false);
  assert.equal(reviewCalls.length, 1);
  assert.equal(reviewCalls[0].options.permissionMode, 'read-only');
  assert.deepEqual(reviewCalls[0].options.patches, [config.SELF_IMPROVE_REVIEW_PATCH]);
  assert.equal(reviewCalls[0].options.isolatedGithub, true);
  assert.equal(reviewCalls[0].options.maintenance, true);
  assert.equal(reviewCalls[0].options.fresh, true);
  assert.equal(reviewCalls[0].options.workspace, context().workspace);
  assert.deepEqual(reviewCalls[0].options.addDirs, []);
  assert.equal(reviewCalls[0].options.memoryDir, config.MEMORY_ORGANIZE_WORKSPACE);
  assert.equal(reviewCalls[0].options.timeout, config.MEMORY_ORGANIZE_REVIEW_TIMEOUT_SECONDS);
  assert.equal(state.detached, false);
  assert.equal(calls.some((c) => c.cmd === 'git' && c.args[2] === 'switch'), true);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /Merge/);
  assert.match(report, /merge10/);
  assert.match(report, /Deploy skipped/);
  assert.equal(db.get(jobId!)!.status, 'running');
  db.close();
});

test('finalizeMemoryOrganize leaves the PR open when the review rejects', async () => {
  const db = newStore('reject');
  const [jobId] = db.enqueue('memory-organize', 'reject', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner();
  const reportPath = path.join(root, 'reports/reject.md');
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent(
      '{"verdict":"reject","summary":"unsafe","findings":[{"severity":"blocking","file":"files/misskey-social/curiosity.md","line":1,"comment":"bad"}]}',
    ),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'comment'), true);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /reject/i);
  db.close();
});

test('finalizeMemoryOrganize leaves the PR open when a protected memory path changed', async () => {
  const db = newStore('protected');
  db.enqueue('memory-organize', 'protected', {});
  const job = db.claimNext()!;
  const pr = makePr({
    files: [{ path: 'files/misskey-social/users/u1.md', additions: 1, deletions: 0 }],
  });
  const { runner, calls } = fakeRunner({ pr });
  const reviewCalls: any[] = [];
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath: path.join(root, 'reports/protected.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}', reviewCalls),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'done');
  assert.match(outcome.error ?? '', /protected/i);
  assert.equal(reviewCalls.length, 0);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('finalizeMemoryOrganize fails when the worktree has uncommitted changes', async () => {
  const db = newStore('dirty');
  db.enqueue('memory-organize', 'dirty', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner({ dirty: ' M files/misskey-social/curiosity.md\n' });
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath: path.join(root, 'reports/dirty.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /uncommitted/i);
  assert.equal(calls.some((c) => c.cmd === 'gh'), false);
  db.close();
});

test('finalizeMemoryOrganize fails when the PR deletes a file', async () => {
  const db = newStore('deleted');
  db.enqueue('memory-organize', 'deleted', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner({
    nameStatus: 'M\tfiles/misskey-social/curiosity.md\nD\tfiles/misskey-social/diary/2026-12-01.md\n',
  });
  const reviewCalls: any[] = [];
  const reportPath = path.join(root, 'reports/deleted.md');
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}', reviewCalls),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /deletes files/);
  assert.equal(reviewCalls.length, 0);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /Deleted files/);
  db.close();
});

test('finalizeMemoryOrganize fails when the no-PR base refresh fails', async () => {
  const db = newStore('fetch-fail');
  db.enqueue('memory-organize', 'fetch-fail', {});
  const job = db.claimNext()!;
  const { runner } = fakeRunner({ pr: null, fetchFail: true });
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'nothing to do' },
    context: context(),
    reportPath: path.join(root, 'reports/fetch-fail.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /git fetch origin main failed/);
  db.close();
});

test('finalizeMemoryOrganize skips a run with no open PR and no commits ahead', async () => {
  const db = newStore('no-pr');
  db.enqueue('memory-organize', 'no-pr', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner({ pr: null, ahead: '0' });
  const reviewCalls: any[] = [];
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'nothing to do' },
    context: context(),
    reportPath: path.join(root, 'reports/no-pr.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}', reviewCalls),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(reviewCalls.length, 0);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('finalizeMemoryOrganize fails when commits were pushed but no PR exists', async () => {
  const db = newStore('missing-pr');
  db.enqueue('memory-organize', 'missing-pr', {});
  const job = db.claimNext()!;
  const { runner } = fakeRunner({ pr: null, ahead: '1' });
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'pushed without PR' },
    context: context(),
    reportPath: path.join(root, 'reports/missing-pr.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /no open PR/i);
  db.close();
});

test('finalizeMemoryOrganize stops without review when auto merge is disabled', async () => {
  const db = newStore('disabled');
  db.enqueue('memory-organize', 'disabled', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner();
  const reviewCalls: any[] = [];
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath: path.join(root, 'reports/disabled.md'),
    jobStore: db,
    runner,
    autoMerge: false,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}', reviewCalls),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'done');
  assert.equal(reviewCalls.length, 0);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), false);
  db.close();
});

test('finalizeMemoryOrganize waits for UNKNOWN mergeability before merging', async () => {
  const db = newStore('mergeable-wait');
  db.enqueue('memory-organize', 'mergeable-wait', {});
  const job = db.claimNext()!;
  const { runner, calls } = fakeRunner({ unknownViews: 2 });
  let sleeps = 0;
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath: path.join(root, 'reports/mergeable-wait.md'),
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(),
    sleep: async () => { sleeps += 1; },
  });
  assert.equal(outcome.status, 'done');
  assert.ok(sleeps >= 1);
  assert.equal(calls.some((c) => c.cmd === 'gh' && c.args[1] === 'merge'), true);
  db.close();
});

test('finalizeMemoryOrganize reports a workspace restore failure after detaching for review', async () => {
  const db = newStore('restore-fail');
  db.enqueue('memory-organize', 'restore-fail', {});
  const job = db.claimNext()!;
  const { runner } = fakeRunner({ switchFail: true });
  const reportPath = path.join(root, 'reports/restore-fail.md');
  const outcome = await memory_organize.finalizeMemoryOrganize({
    job,
    result: { text: 'agent report' },
    context: context(),
    reportPath,
    jobStore: db,
    runner,
    runReview: reviewAgent('{"verdict":"approve","summary":"ok","findings":[]}'),
    deploy: fakeDeploy(),
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /restore/i);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /Workspace restore/);
  db.close();
});

test('processJob routes memory-organize through finalizeMemoryOrganize', async () => {
  const workspace = process.env.MUGI_MEMORY_ORGANIZE_WORKSPACE!;
  fs.mkdirSync(workspace, { recursive: true });
  const db = newStore('route');
  const [jobId] = db.enqueue('memory-organize', 'route', { run_id: 'memory-organize:2026-12-31' });
  const job = db.claimNext()!;
  const calls: Call[] = [];
  const runner: CommandRunner = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'git') {
      if (args[2] === 'rev-parse' && args[3] === '--show-toplevel') return ok(workspace);
      if (args[2] === 'rev-parse' && args[3] === 'HEAD') return ok('m10');
      if (args[2] === 'rev-parse' && args[3] === '--verify') return ok('main10');
      if (args[2] === 'branch' && args[3] === '--show-current') return ok('chore/memory-organize');
      if (args[2] === 'diff') return ok('');
      if (args[2] === 'status') return ok('');
    }
    return ok();
  };
  const finalized: any[] = [];
  const outcome = await worker.processJob(job, db, false, {
    runner,
    runAgent: async () => ({
      dry_run: false,
      session_id: 's1',
      text: 'agent report',
      duration_ms: 1,
      prompt_chars: 10,
    }),
    finalizeMemoryOrganize: async (opts: any) => {
      finalized.push(opts);
      return { status: 'done' };
    },
  });
  assert.equal(outcome, undefined);
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].context.branch, 'chore/memory-organize');
  assert.equal(db.get(jobId!)!.status, 'done');
  assert.equal(db.get(jobId!)!.sync_status, 'skipped');
  db.close();
});
