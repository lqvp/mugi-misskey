import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as config from './config.ts';
import * as dsh_runner from './dsh_runner.ts';
import * as health from './health.ts';
import * as misskey_api from './misskey_api.ts';
import * as notify_scan from './notify_scan.ts';
import * as preflight from './preflight.ts';
import * as prompts from './prompts.ts';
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
    addDirs: [],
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

function gitOutput(workspace: string, args: string[]): string {
  const proc = spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
  if (proc.status !== 0) throw new Error(proc.stderr || `git exited with ${proc.status}`);
  return (proc.stdout || '').trim();
}

function repoSnapshot(dir: string): string | null {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  try {
    const head = gitOutput(dir, ['rev-parse', 'HEAD']);
    const status = gitOutput(dir, ['status', '--porcelain']);
    return `${head}\n${status}`;
  } catch {
    return null;
  }
}

function maintenancePreflight(job: any): { context: any | null; error: string | null } {
  const workspace = laneConfig(job).workspace;
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    return { context: null, error: `maintenance workspace missing: ${workspace}` };
  }
  let branch: string;
  let head: string;
  try {
    gitOutput(workspace, ['rev-parse', '--show-toplevel']);
    branch = gitOutput(workspace, ['branch', '--show-current']);
    head = gitOutput(workspace, ['rev-parse', 'HEAD']);
  } catch (error: any) {
    return { context: null, error: `maintenance workspace is not a git worktree: ${error.message}` };
  }
  if (!branch || branch === 'main') {
    return { context: null, error: `maintenance workspace must be on a maintenance branch, got ${branch || 'detached'}` };
  }
  const context: any = { workspace, branch, head };
  if (job.kind === 'self-improve') context.memorySnapshot = repoSnapshot(config.MEMORY_DIR);
  return { context, error: null };
}

function maintenancePostflight(job: any, context: any): string | null {
  const workspace = context.workspace;
  try {
    const branch = gitOutput(workspace, ['branch', '--show-current']);
    if (branch !== context.branch) return `maintenance guard: branch changed from ${context.branch} to ${branch || 'detached'}`;
    if (job.kind === 'self-improve' && context.memorySnapshot !== null && repoSnapshot(config.MEMORY_DIR) !== context.memorySnapshot) {
      return 'maintenance guard: memory workspace changed during self-improve';
    }
    if (job.kind !== 'memory-organize') return null;
    let base = 'origin/main';
    try {
      gitOutput(workspace, ['rev-parse', '--verify', base]);
    } catch {
      base = context.head;
    }
    const changed = new Set<string>();
    const diff = gitOutput(workspace, ['diff', '--name-only', `${base}...HEAD`]);
    for (const line of diff.split(/\r?\n/)) if (line) changed.add(line);
    const status = gitOutput(workspace, ['status', '--porcelain']);
    for (const line of status.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const raw = line.slice(3);
      changed.add(raw);
      if (raw.includes(' -> ')) for (const part of raw.split(' -> ')) changed.add(part.trim());
    }
    const forbidden = [...changed].filter((p) => p.startsWith('private/') || MAINTENANCE_FORBIDDEN_PATHS.has(p)).sort();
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

export async function processJob(job: any, jobStore: store.JobStore, dryRun?: boolean): Promise<void> {
  const effectiveDryRun = dryRun ?? config.DRY_RUN;
  if (effectiveDryRun) {
    const prompt = buildPrompt(job);
    log(`dry-run job=${job.id} kind=${job.kind} session_key=${sessionKey(job)} prompt_chars=${prompt.length}`);
    jobStore.markDone(job.id);
    return;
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
    const preflightResult = maintenancePreflight(job);
    maintenanceContext = preflightResult.context;
    if (preflightResult.error) {
      errorLog(`maintenance guard job=${job.id} kind=${job.kind} error=${preflightResult.error}`);
      jobStore.markFailed(job.id, preflightResult.error);
      return;
    }
  }
  const prompt = buildPrompt(job);
  const key = sessionKey(job);
  let result: any;
  try {
    result = await dsh_runner.runAgent(prompt, {
      jobId: job.id,
      dryRun: false,
      sessionKey: key,
      workspace: lane.workspace,
      addDirs: lane.addDirs,
      memoryDir: lane.memoryDir,
      maintenance,
      fresh: Boolean(lane.fresh),
      timeout: lane.timeout,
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
    const guardError = maintenancePostflight(job, maintenanceContext);
    if (guardError) {
      errorLog(`maintenance guard job=${job.id} kind=${job.kind} error=${guardError}`);
      jobStore.markFailed(job.id, guardError);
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
  let lastMaintenance = 0;
  try {
    while (!stopping) {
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
      await processJob(job, jobStore);
    }
  } finally {
    jobStore.close();
    try { fs.closeSync(lockFd); } catch { /* ignore */ }
    try { fs.unlinkSync(config.WORKER_LOCK); } catch { /* ignore */ }
    log('worker stopped');
  }
}
