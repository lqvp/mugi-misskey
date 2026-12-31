import fs from 'node:fs';
import path from 'node:path';
import * as config from './config.ts';
import { runCommand } from './command.ts';
import type { CommandRunner } from './command.ts';
import * as deploy from './deploy.ts';
import * as dsh_runner from './dsh_runner.ts';
import * as health from './health.ts';
import * as memory_organize from './memory_organize.ts';
import * as misskey_api from './misskey_api.ts';
import * as notify_scan from './notify_scan.ts';
import * as preflight from './preflight.ts';
import * as prompts from './prompts.ts';
import * as pr_pipeline from './pr_pipeline.ts';
import * as self_improve from './self_improve.ts';
import * as specified from './specified.ts';
import * as store from './store.ts';
import * as sync from './sync.ts';

const NOTE_TYPES = new Set(['mention', 'reply', 'quote']);
const MAINTENANCE_FORBIDDEN_PATHS = new Set([
  'MEMORY.md',
  'files/misskey-social/persona.md',
  'files/misskey-social/PLAYBOOK.md',
  'files/misskey-social/ledger.json',
  'files/misskey-social/affinity.json',
  'files/misskey-social/state.json',
  'files/misskey-social/wander.json',
]);

function log(...args: any[]): void { console.log(...args); }
function warn(...args: any[]): void { console.error(...args); }
function errorLog(...args: any[]): void { console.error(...args); }

function buildPrompt(job: any): string {
  return prompts.build(job.kind, job.payload, config.jstIso());
}

function sessionKey(job: any): string | null {
  const payload = job.payload || {};
  if (typeof payload.session_key === 'string' && payload.session_key) return payload.session_key;
  const items = payload.items;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (item && typeof item === 'object' && typeof item.thread_root_id === 'string' && item.thread_root_id) {
        return `thread:${item.thread_root_id}`;
      }
    }
  }
  return null;
}

const OWNER_CONVERSATION_KINDS = new Set(['webhook', 'notify', 'notify-thread']);

/**
 * True only when every input item in a conversation job comes from the owner.
 * Other jobs, third-party conversations, and mixed batches must not receive
 * write access to the harness.
 */
export function isOwnerConversation(job: any): boolean {
  if (!job || !OWNER_CONVERSATION_KINDS.has(job.kind)) return false;
  if (!config.OWNER_ID || config.OWNER_ID === 'owner_id_placeholder') return false;
  const items = job.payload?.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  return items.every((item: any) => (
    item && typeof item === 'object'
    && item.actor_id === config.OWNER_ID
    && (item.actor_host == null || item.actor_host === '')
  ));
}

export function laneConfig(job: any): any {
  if (job.kind === 'self-improve') {
    return {
      workspace: config.SELF_IMPROVE_WORKSPACE,
      addDirs: [config.MEMORY_DIR],
      memoryDir: config.MEMORY_DIR,
      maintenance: true,
      fresh: true,
      timeout: config.SELF_IMPROVE_TIMEOUT_SECONDS,
      sync: false,
    };
  }
  if (job.kind === 'memory-organize') {
    return {
      workspace: config.MEMORY_ORGANIZE_WORKSPACE,
      addDirs: [],
      memoryDir: config.MEMORY_ORGANIZE_WORKSPACE,
      maintenance: true,
      fresh: true,
      timeout: config.MEMORY_ORGANIZE_TIMEOUT_SECONDS,
      sync: false,
    };
  }
  return {
    workspace: config.MEMORY_DIR,
    addDirs: isOwnerConversation(job) ? config.HARNESS_DIRS : [],
    memoryDir: config.MEMORY_DIR,
    maintenance: false,
    fresh: false,
    timeout: config.DSH_TIMEOUT_SECONDS,
    sync: true,
  };
}

/**
 * Cheap pre-dispatch checks. Avoid spending an LLM turn when the runtime is
 * obviously unable to run the job.
 */
export function runtimePreflight(job: any): string | null {
  try {
    fs.accessSync(config.DSH_BIN, fs.constants.X_OK);
  } catch {
    return `dsh binary is not executable: ${config.DSH_BIN}`;
  }
  if (!fs.existsSync(config.DSH_HOME) || !fs.statSync(config.DSH_HOME).isDirectory()) {
    return `DSH home is missing: ${config.DSH_HOME}`;
  }
  const maintenance = job.kind === 'self-improve' || job.kind === 'memory-organize';
  if (!maintenance) {
    if (!config.MISSKEY_HOST) return 'MISSKEY_HOST is not set';
    if (!(process.env.MISSKEY_MUGI_TOKEN || process.env.MISSKEY_TOKEN)) {
      return 'MISSKEY_TOKEN is not set';
    }
    if (!config.BOT_USERNAME) return 'BOT_USERNAME is not set';
  }
  return null;
}

function gitOutput(workspace: string, args: string[], runner: CommandRunner = runCommand): string {
  const result = runner('git', ['-C', workspace, ...args]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git exited with ${result.status}`);
  return (result.stdout || '').trim();
}

function repoSnapshot(dir: string, runner: CommandRunner = runCommand): string | null {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  try {
    const head = gitOutput(dir, ['rev-parse', 'HEAD'], runner);
    const status = gitOutput(dir, ['status', '--porcelain'], runner);
    return `${head}\n${status}`;
  } catch {
    return null;
  }
}

export type MainSnapshot = { head: string; branch: string; mainRef: string };

/**
 * The three main-repository values the self-improve agent must not move.
 * The agent never gets write access to the main `.git`, so a difference here
 * means a guardrail was bypassed.
 */
export function mainRepoSnapshot(dir: string, runner: CommandRunner = runCommand): MainSnapshot {
  return {
    head: gitOutput(dir, ['rev-parse', 'HEAD'], runner),
    // `git branch --show-current` prints nothing on a detached HEAD; the
    // symbolic name is what identifies the checked-out branch.
    branch: gitOutput(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], runner),
    mainRef: gitOutput(dir, ['rev-parse', 'refs/heads/main'], runner),
  };
}

/**
 * Self-improve preflight: rebuild the worktree from `origin/main` on a branch
 * unique to this job, then record the snapshots the postflight compares.
 */
export function selfImprovePreflight(job: any, deps: { runner?: CommandRunner } = {}): any {
  const runner = deps.runner ?? runCommand;
  const workspace = config.SELF_IMPROVE_WORKSPACE;
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error(`maintenance workspace missing: ${workspace}`);
  }
  // The agent gets the memory directory as an extra read/write dir. A dirty
  // memory tree left by an earlier run would be committed and pushed by the
  // next normal job's sync, so refuse to start until it is clean.
  const memoryStatus = repoStatusOutput(config.MEMORY_DIR, runner);
  if (memoryStatus !== null && memoryStatus !== '') {
    throw new Error(`memory workspace is not clean: ${memoryStatus.split(/\r?\n/)[0]}`);
  }
  const mainSnapshot = mainRepoSnapshot(config.MISSKEY_REPO_DIR, runner);
  const branch = self_improve.branchNameForJob(job.id);
  const { baseHead } = self_improve.prepareWorktree(workspace, branch, runner);
  return {
    workspace,
    branch,
    head: baseHead,
    mainSnapshot,
    memorySnapshot: repoSnapshot(config.MEMORY_DIR, runner),
  };
}

function repoStatusOutput(dir: string, runner: CommandRunner = runCommand): string | null {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  try {
    return gitOutput(dir, ['status', '--porcelain'], runner);
  } catch {
    return null;
  }
}

/**
 * Restore the memory worktree to its committed state after a self-improve run
 * that changed it. The agent must not edit memory; a dirty tree would otherwise
 * be picked up by the next normal job's sync and pushed to the public repo.
 */
export function revertMemoryWorkspace(deps: { runner?: CommandRunner } = {}): string | null {
  const runner = deps.runner ?? runCommand;
  if (!fs.existsSync(config.MEMORY_DIR) || !fs.statSync(config.MEMORY_DIR).isDirectory()) return null;
  try {
    gitOutput(config.MEMORY_DIR, ['checkout', '--', '.'], runner);
    gitOutput(config.MEMORY_DIR, ['clean', '-fd'], runner);
    return null;
  } catch (error: any) {
    return `could not restore memory workspace: ${error?.message ?? error}`;
  }
}

function maintenancePreflight(job: any, runner: CommandRunner = runCommand): { context: any | null; error: string | null } {
  const workspace = laneConfig(job).workspace;
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    return { context: null, error: `maintenance workspace missing: ${workspace}` };
  }
  let branch: string;
  let head: string;
  try {
    gitOutput(workspace, ['rev-parse', '--show-toplevel'], runner);
    branch = gitOutput(workspace, ['branch', '--show-current'], runner);
    if (!branch && job.kind === 'memory-organize') {
      // The review checkout detaches HEAD. If a previous run stopped between
      // checkout and restore, recover the persistent maintenance branch.
      gitOutput(workspace, ['switch', config.MEMORY_ORGANIZE_BRANCH], runner);
      branch = gitOutput(workspace, ['branch', '--show-current'], runner);
    }
    head = gitOutput(workspace, ['rev-parse', 'HEAD'], runner);
  } catch (error: any) {
    return { context: null, error: `maintenance workspace is not a git worktree: ${error.message}` };
  }
  if (!branch || branch === 'main') {
    return { context: null, error: `maintenance workspace must be on a maintenance branch, got ${branch || 'detached'}` };
  }
  const context: any = { workspace, branch, head };
  if (job.kind === 'self-improve') context.memorySnapshot = repoSnapshot(config.MEMORY_DIR, runner);
  return { context, error: null };
}

export function maintenancePostflight(
  job: any,
  context: any,
  deps: { runner?: CommandRunner; memorySnapshot?: () => string | null } = {},
): string | null {
  const runner = deps.runner ?? runCommand;
  const workspace = context.workspace;
  try {
    const branch = gitOutput(workspace, ['branch', '--show-current'], runner);
    if (branch !== context.branch) return `maintenance guard: branch changed from ${context.branch} to ${branch || 'detached'}`;
    if (job.kind === 'self-improve') {
      if (context.mainSnapshot) {
        const current = mainRepoSnapshot(config.MISSKEY_REPO_DIR, runner);
        for (const key of ['head', 'branch', 'mainRef'] as const) {
          if (current[key] !== context.mainSnapshot[key]) {
            return `maintenance guard: main repository ${key} changed from ${context.mainSnapshot[key]} to ${current[key]}`;
          }
        }
      }
      if (context.memorySnapshot !== null) {
        const snapshot = deps.memorySnapshot ? deps.memorySnapshot() : repoSnapshot(config.MEMORY_DIR, runner);
        if (snapshot !== context.memorySnapshot) {
          const revertError = revertMemoryWorkspace({ runner });
          if (revertError) {
            return `maintenance guard: memory workspace changed during self-improve; ${revertError}`;
          }
          return 'maintenance guard: memory workspace changed during self-improve';
        }
      }
    }
    if (job.kind !== 'memory-organize') return null;
    let base = 'origin/main';
    try {
      gitOutput(workspace, ['rev-parse', '--verify', base], runner);
    } catch {
      base = context.head;
    }
    const changed = new Set<string>();
    const diff = gitOutput(workspace, ['diff', '--name-only', `${base}...HEAD`], runner);
    for (const line of diff.split(/\r?\n/)) if (line) changed.add(line);
    const status = gitOutput(workspace, ['status', '--porcelain'], runner);
    for (const line of status.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const raw = line.slice(3);
      changed.add(raw);
      if (raw.includes(' -> ')) for (const part of raw.split(' -> ')) changed.add(part.trim());
    }
    const forbidden = [...changed].filter((p) => (
      p.startsWith('private/')
      || MAINTENANCE_FORBIDDEN_PATHS.has(p)
      || config.MEMORY_ORGANIZE_PROTECTED_PATTERNS.some((pattern) => pr_pipeline.matchesPattern(p, pattern))
      || config.MEMORY_ORGANIZE_SECRET_PATTERNS.some((pattern) => pr_pipeline.matchesPattern(p, pattern))
    )).sort();
    if (forbidden.length) return `maintenance guard: forbidden paths changed: ${forbidden.slice(0, 5).join(', ')}`;
  } catch (error: any) {
    return `maintenance guard failed: ${error.message}`;
  }
  return null;
}

function saveReport(job: any, result: any, context: any | null): string | null {
  try {
    config.ensureStateDirs();
    const file = path.join(config.REPORT_DIR, `${job.kind || 'job'}-${job.id}.md`);
    const lines = [
      `# ${job.kind || 'job'} job ${job.id}`,
      '',
      `- run_id: ${job.payload?.run_id ?? ''}`,
      `- workspace: ${context ? context.workspace : config.MEMORY_DIR}`,
      `- branch: ${context ? context.branch : ''}`,
      `- session: ${result.session_id || ''}`,
      `- duration_ms: ${result.duration_ms ?? ''}`,
      `- prompt_chars: ${result.prompt_chars ?? ''}`,
      '',
      '## Report',
      '',
      String(result.text || ''),
      '',
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    fs.chmodSync(file, 0o600);
    return file;
  } catch (error: any) {
    warn(`could not write maintenance report for job ${job.id}: ${error.message}`);
    return null;
  }
}

async function prepareJob(job: any): Promise<any> {
  const payload = job.payload;
  if (!payload || typeof payload !== 'object') return job;
  const items = payload.items;
  if (!Array.isArray(items)) return job;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const noteId = item.note_id;
    if (NOTE_TYPES.has(item.type) && typeof noteId === 'string' && noteId && !item.thread_root_id) {
      item.thread_root_id = await preflight.resolveThreadRoot(noteId);
    }
  }
  if (job.kind === 'webhook') {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const noteId = item.note_id;
      if (NOTE_TYPES.has(item.type) && typeof noteId === 'string' && noteId) {
        try {
          await misskey_api.api('notes/reactions/create', { noteId, reaction: '👀' });
        } catch (error: any) {
          warn(`ack failed for ${noteId}: ${error.message}`);
        }
        break;
      }
    }
  }
  if (!payload.session_key) {
    for (const item of items) {
      if (item && typeof item === 'object' && typeof item.thread_root_id === 'string' && item.thread_root_id) {
        payload.session_key = `thread:${item.thread_root_id}`;
        break;
      }
    }
  }
  return job;
}

async function handleSpecified(job: any, jobStore: store.JobStore): Promise<boolean> {
  const payload = job.payload;
  if (!payload || typeof payload !== 'object') return false;
  const items = payload.items;
  if (!Array.isArray(items)) return false;
  const remaining: any[] = [];
  let handledAny = false;
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.visibility !== 'specified') {
      remaining.push(item);
      continue;
    }
    if (specified.isOwner(item)) {
      remaining.push(item);
      continue;
    }
    handledAny = true;
    try {
      await specified.handleItem(jobStore, item, String(job.kind || 'worker'));
    } catch (error) {
      if (error instanceof specified.SpecifiedReplyError) {
        const message = 'specified reply failed';
        errorLog(`failed job=${job.id} kind=${job.kind} error=${message}`);
        if (notify_scan.NOTIFY_JOB_KINDS.has(job.kind)) {
          try { notify_scan.recordRetry(job.kind, job.payload, message); } catch (retryError: any) {
            errorLog(`failed to record notify retry job=${job.id} error=${retryError.message}`);
          }
        }
        jobStore.markFailed(job.id, message);
        return true;
      }
      throw error;
    }
  }
  if (!handledAny) return false;
  if (!remaining.length) {
    jobStore.markDone(job.id);
    jobStore.markSync(job.id, 'skipped');
    log(`done job=${job.id} kind=${job.kind} specified-blocked`);
    return true;
  }
  payload.items = remaining;
  return false;
}

export type ProcessJobDeps = {
  finish?: (job: any, jobStore: store.JobStore) => Promise<{ restartRequested?: boolean }>;
  runner?: CommandRunner;
  runAgent?: typeof dsh_runner.runAgent;
  finalizeMemoryOrganize?: typeof memory_organize.finalizeMemoryOrganize;
};

export async function processJob(
  job: any,
  jobStore: store.JobStore,
  dryRun?: boolean,
  deps: ProcessJobDeps = {},
): Promise<{ restartRequested?: boolean } | void> {
  const effectiveDryRun = dryRun ?? config.DRY_RUN;
  if (effectiveDryRun) {
    // A manual finish job has no DSH prompt of its own.
    if (job.kind !== 'self-improve-finish') {
      const prompt = buildPrompt(job);
      log(`dry-run job=${job.id} kind=${job.kind} session_key=${sessionKey(job)} prompt_chars=${prompt.length}`);
    }
    jobStore.markDone(job.id);
    return;
  }
  if (job.kind === 'self-improve-finish') {
    const finish = deps.finish ?? ((target: any, store_: store.JobStore) => self_improve.processFinishJob(target, store_));
    try {
      const outcome = await finish(job, jobStore);
      jobStore.markDone(job.id);
      jobStore.markSync(job.id, 'skipped');
      log(`done job=${job.id} kind=${job.kind} restart_requested=${Boolean(outcome?.restartRequested)}`);
      return outcome?.restartRequested ? { restartRequested: true } : undefined;
    } catch (error: any) {
      const message = `${error?.name || 'Error'}: ${error?.message || error}`;
      errorLog(`failed job=${job.id} kind=${job.kind} error=${message}`);
      jobStore.markFailed(job.id, message);
      return;
    }
  }
  if (await handleSpecified(job, jobStore)) return;
  if (job.kind === 'wander' && health.wanderCircuitOpen(jobStore)) {
    const message = 'circuit breaker: wander paused after recent failures or daily limit';
    warn(`job=${job.id} kind=wander skipped: ${message}`);
    jobStore.markFailed(job.id, message);
    return;
  }
  const preflightError = runtimePreflight(job);
  if (preflightError) {
    errorLog(`runtime preflight job=${job.id} kind=${job.kind} error=${preflightError}`);
    jobStore.markFailed(job.id, preflightError);
    return;
  }
  job = await prepareJob(job);
  const lane = laneConfig(job);
  const maintenance = Boolean(lane.maintenance);
  let maintenanceContext: any = null;
  if (maintenance) {
    if (job.kind === 'self-improve') {
      try {
        maintenanceContext = selfImprovePreflight(job, { runner: deps.runner });
      } catch (error: any) {
        const message = `self-improve preflight failed: ${error?.message || error}`;
        errorLog(`maintenance guard job=${job.id} kind=${job.kind} error=${message}`);
        jobStore.markFailed(job.id, message);
        return;
      }
    } else {
      const preflightResult = maintenancePreflight(job, deps.runner);
      maintenanceContext = preflightResult.context;
      if (preflightResult.error) {
        errorLog(`maintenance guard job=${job.id} kind=${job.kind} error=${preflightResult.error}`);
        jobStore.markFailed(job.id, preflightResult.error);
        return;
      }
    }
  }
  const prompt = buildPrompt(job);
  const key = sessionKey(job);
  let result: any;
  try {
    result = await (deps.runAgent ?? dsh_runner.runAgent)(prompt, {
      jobId: job.id,
      dryRun: false,
      sessionKey: key,
      workspace: lane.workspace,
      addDirs: lane.addDirs,
      memoryDir: lane.memoryDir,
      maintenance,
      fresh: Boolean(lane.fresh),
      timeout: lane.timeout,
      // The self-improve agent must not be able to reach GitHub or push over
      // SSH: the runtime owns every commit, push, PR, and merge.
      isolatedGithub: job.kind === 'self-improve',
    });
  } catch (error: any) {
    let message = `${error?.name || 'Error'}: ${error?.message || error}`;
    errorLog(`failed job=${job.id} kind=${job.kind} error=${message}`);
    if (notify_scan.NOTIFY_JOB_KINDS.has(job.kind)) {
      try { notify_scan.recordRetry(job.kind, job.payload, message); } catch (retryError: any) {
        const retryMessage = `${retryError?.name || 'Error'}: ${retryError?.message || retryError}`;
        errorLog(`failed to record notify retry job=${job.id} error=${retryMessage}`);
        message = `${message} (retry record failed: ${retryMessage})`;
      }
    }
    jobStore.markFailed(job.id, message);
    return;
  }
  if (maintenance) {
    const report = saveReport(job, result, maintenanceContext);
    const guardError = maintenancePostflight(job, maintenanceContext, { runner: deps.runner });
    if (guardError) {
      errorLog(`maintenance guard job=${job.id} kind=${job.kind} error=${guardError}`);
      jobStore.markFailed(job.id, guardError);
      return;
    }
    if (job.kind === 'self-improve') {
      let outcome: self_improve.FinalizeOutcome;
      try {
        outcome = await self_improve.finalizeSelfImprove({
          job,
          result,
          context: maintenanceContext,
          reportPath: report,
          jobStore,
          runner: deps.runner,
        });
      } catch (error: any) {
        const message = `${error?.name || 'Error'}: ${error?.message || error}`;
        errorLog(`self-improve finalize failed job=${job.id} error=${message}`);
        jobStore.markFailed(job.id, message);
        return;
      }
      if (outcome.status === 'failed') {
        errorLog(`failed job=${job.id} kind=${job.kind} error=${outcome.error}`);
        jobStore.markFailed(job.id, outcome.error || 'self-improve pipeline failed');
        return;
      }
      jobStore.markDone(job.id);
      jobStore.markSync(job.id, 'skipped');
      log(`done job=${job.id} kind=${job.kind} session=${result.session_id} report=${report || ''} restart_requested=${Boolean(outcome.restartRequested)}`);
      return outcome.restartRequested ? { restartRequested: true } : undefined;
    }
    if (job.kind === 'memory-organize') {
      let outcome: self_improve.FinalizeOutcome;
      try {
        const finalize = deps.finalizeMemoryOrganize ?? memory_organize.finalizeMemoryOrganize;
        outcome = await finalize({
          job,
          result,
          context: maintenanceContext,
          reportPath: report,
          jobStore,
          runner: deps.runner,
        });
      } catch (error: any) {
        const message = `${error?.name || 'Error'}: ${error?.message || error}`;
        errorLog(`memory-organize finalize failed job=${job.id} error=${message}`);
        jobStore.markFailed(job.id, message);
        return;
      }
      if (outcome.status === 'failed') {
        errorLog(`failed job=${job.id} kind=${job.kind} error=${outcome.error}`);
        jobStore.markFailed(job.id, outcome.error || 'memory-organize pipeline failed');
        return;
      }
      jobStore.markDone(job.id);
      jobStore.markSync(job.id, 'skipped');
      log(`done job=${job.id} kind=${job.kind} session=${result.session_id} report=${report || ''}`);
      return;
    }
    jobStore.markDone(job.id);
    jobStore.markSync(job.id, 'skipped');
    log(`done job=${job.id} kind=${job.kind} session=${result.session_id} report=${report || ''}`);
    return;
  }
  jobStore.markDone(job.id);
  try {
    const committed = sync.syncMemory();
    sync.writeSyncState(true);
    jobStore.markSync(job.id, 'ok');
    log(`done job=${job.id} kind=${job.kind} session=${result.session_id} session_key=${key} committed=${committed}`);
  } catch (error: any) {
    const message = `${error?.name || 'Error'}: ${error?.message || error}`;
    errorLog(`sync failed job=${job.id} kind=${job.kind} error=${message}`);
    try { sync.writeSyncState(false, message); } catch (stateError: any) {
      warn(`could not record sync state: ${stateError.message}`);
    }
    try { jobStore.markSync(job.id, 'failed', message); } catch (markError: any) {
      errorLog(`could not record sync failure: ${markError.message}`);
    }
  }
}

function retryFailedSync(jobStore: store.JobStore): void {
  const failed = jobStore.syncFailedJobs();
  if (!failed.length) return;
  try {
    sync.syncMemory();
  } catch (error: any) {
    const message = `${error?.name || 'Error'}: ${error?.message || error}`;
    errorLog(`sync retry failed: ${message}`);
    try { sync.writeSyncState(false, message); } catch (stateError: any) {
      warn(`could not record sync state: ${stateError.message}`);
    }
    for (const job of failed) {
      try { jobStore.markSync(job.id, 'failed', message); } catch (markError: any) {
        errorLog(`could not record sync failure: ${markError.message}`);
      }
    }
    return;
  }
  try { sync.writeSyncState(true); } catch (stateError: any) {
    warn(`could not record sync state: ${stateError.message}`);
  }
  for (const job of failed) {
    try { jobStore.markSync(job.id, 'ok'); } catch (markError: any) {
      errorLog(`could not clear sync failure: ${markError.message}`);
    }
  }
  log(`sync retry succeeded for ${failed.length} job(s)`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Drain after a deploy: stop claiming jobs and wait for the restart unit's
 * SIGTERM. Returns `true` when the signal arrived, `false` on timeout.
 */
export async function drainForRestart(
  isStopping: () => boolean,
  opts: {
    timeoutSeconds?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const timeoutSeconds = opts.timeoutSeconds ?? config.SELF_IMPROVE_RESTART_TIMEOUT_SECONDS;
  const pollMs = opts.pollMs ?? 500;
  const wait = opts.sleep ?? sleep;
  const clock = opts.now ?? Date.now;
  const deadline = clock() + Math.max(0, timeoutSeconds) * 1000;
  for (;;) {
    if (isStopping()) return true;
    if (clock() >= deadline) return false;
    await wait(pollMs);
  }
}

export type WorkerLoopDeps = {
  createJobStore?: () => store.JobStore;
  readPending?: () => deploy.DeployPending | null;
  spawnDeployVerify?: () => boolean;
  processJob?: (job: any, jobStore: store.JobStore) => Promise<{ restartRequested?: boolean } | void>;
  drain?: (isStopping: () => boolean) => Promise<boolean>;
  isStopping?: () => boolean;
  pollSeconds?: number;
};

/**
 * The claim/process/drain loop without the lock file, signal handlers, or
 * process exit code, so the restart path can be tested with injected
 * dependencies. Returns the exit code the caller should apply (`1` when the
 * restart unit never stopped the worker).
 */
export async function runWorkerLoop(deps: WorkerLoopDeps = {}): Promise<{ exitCode: number }> {
  const jobStore = (deps.createJobStore ?? (() => new store.JobStore(config.DB_PATH)))();
  const runJob = deps.processJob ?? ((job: any, store_: store.JobStore) => processJob(job, store_));
  const isStopping = deps.isStopping ?? (() => false);
  const pollSeconds = deps.pollSeconds ?? 1;
  let lastMaintenance = 0;
  let restartRequested = false;
  let exitCode = 0;
  try {
    while (!isStopping()) {
      const job = jobStore.claimNext();
      if (!job) {
        const now = Date.now() / 1000;
        if (now - lastMaintenance >= config.SYNC_RETRY_SECONDS) {
          try { retryFailedSync(jobStore); } catch (error: any) { errorLog(`idle sync retry failed: ${error.message}`); }
          try { notify_scan.enqueueRetries(jobStore); } catch (error: any) { errorLog(`idle notify retry enqueue failed: ${error.message}`); }
          lastMaintenance = now;
        }
        await sleep(pollSeconds * 1000);
        continue;
      }
      const outcome = await runJob(job, jobStore);
      if (outcome?.restartRequested) {
        restartRequested = true;
        break;
      }
    }
    if (restartRequested) {
      // The job row is already done; hand the restart to a transient unit that
      // runs outside this worker's cgroup, then wait to be replaced.
      const spawn = deps.spawnDeployVerify ?? (() => deploy.spawnDeployVerify());
      if (!spawn()) errorLog('deploy verify spawn failed; the worker will exit non-zero after the drain timeout');
      log('draining for restart');
      const drain = deps.drain ?? ((stopping: () => boolean) => drainForRestart(stopping));
      const terminated = await drain(isStopping);
      if (!terminated) {
        errorLog(`no SIGTERM within ${config.SELF_IMPROVE_RESTART_TIMEOUT_SECONDS}s; exiting non-zero so systemd restarts the worker`);
        exitCode = 1;
      }
    }
  } finally {
    jobStore.close();
  }
  return { exitCode };
}

export async function runWorker(pollSeconds = 1): Promise<void> {
  config.ensureStateDirs();
  let lockFd: number;
  try {
    lockFd = fs.openSync(config.WORKER_LOCK, 'wx');
  } catch (error: any) {
    if (error?.code === 'EEXIST') {
      if (health.workerAlive()) {
        errorLog('another worker is already running');
        return;
      }
      fs.writeFileSync(config.WORKER_LOCK, '', 'utf8');
      lockFd = fs.openSync(config.WORKER_LOCK, 'r+');
    } else {
      throw error;
    }
  }
  fs.writeFileSync(lockFd, `${process.pid}\n`, 'utf8');
  const jobStore = new store.JobStore(config.DB_PATH);
  const recovered = jobStore.recoverRunning();
  if (recovered) warn(`marked ${recovered} stale running job(s) as failed`);
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log(`worker started dry_run=${config.DRY_RUN} db=${config.DB_PATH}`);
  try {
    // A previous worker may have been killed between writing the pending state
    // and the restart unit finishing; re-run the verification once.
    if (deploy.readPending()) {
      warn('deploy pending state found on startup; spawning deploy verify');
      if (!deploy.spawnDeployVerify()) errorLog('deploy verify spawn failed on startup');
    }
  } catch (error: any) {
    errorLog(`deploy pending check failed on startup: ${error?.message || error}`);
  }

  try {
    const { exitCode } = await runWorkerLoop({
      createJobStore: () => jobStore,
      isStopping: () => stopping,
      pollSeconds,
    });
    if (exitCode !== 0) process.exitCode = exitCode;
  } finally {
    try { fs.closeSync(lockFd); } catch { /* ignore */ }
    try { fs.unlinkSync(config.WORKER_LOCK); } catch { /* ignore */ }
    log('worker stopped');
  }
}
