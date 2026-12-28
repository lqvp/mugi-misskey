import fs from 'node:fs';
import path from 'node:path';
import * as config from './config.ts';
import * as notify_scan from './notify_scan.ts';
import * as preflight from './preflight.ts';
import * as store from './store.ts';

function readJson(file: string): any {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(file: string, data: any): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try { fs.chmodSync(tmp, 0o600); } catch { /* advisory */ }
  fs.renameSync(tmp, file);
}

function notifySlot(now: Date): string {
  const hour = Math.floor(now.getHours() / 6) * 6;
  return `${config.jstDay(now)}-${String(hour).padStart(2, '0')}`;
}

export async function enqueueNotify(now: Date = config.jstNow()): Promise<string> {
  const slot = notifySlot(now);
  const state = readJson(config.NOTIFY_STATE_PATH);
  if (state.last_slot === slot) return 'skipped';
  const jobStore = new store.JobStore(config.DB_PATH);
  let result: string;
  try {
    result = await notify_scan.dispatchNotify(jobStore, { slot, now });
  } finally {
    jobStore.close();
  }
  writeJsonAtomic(config.NOTIFY_STATE_PATH, { last_slot: slot, at: Date.now() / 1000 });
  return result;
}

export async function enqueueNotifyCatchup(now: Date = config.jstNow()): Promise<string> {
  const nowTs = now.getTime() / 1000;
  const state = readJson(config.NOTIFY_CATCHUP_PATH);
  if (typeof state.last_at === 'number' && nowTs - state.last_at < config.NOTIFY_CATCHUP_SECONDS) return 'skipped';
  const slot = `catchup:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const jobStore = new store.JobStore(config.DB_PATH);
  let result: string;
  try {
    result = await notify_scan.dispatchNotify(jobStore, { slot, now });
  } finally {
    jobStore.close();
  }
  writeJsonAtomic(config.NOTIFY_CATCHUP_PATH, { last_at: nowTs });
  return result;
}

export async function enqueueWander(now: Date = config.jstNow()): Promise<string> {
  if (now.getHours() < 9 || now.getHours() > 23) return 'outside-hours';
  const runId = `wander:${config.jstDay(now)}T${String(now.getHours()).padStart(2, '0')}`;
  const result = await preflight.runWander(runId);
  if (result.run !== true) return 'skipped';
  const items = result.items;
  if (!Array.isArray(items) || !items.length) throw new preflight.PreflightError('wander preflight returned no items');
  const jobStore = new store.JobStore(config.DB_PATH);
  try {
    const [, created] = jobStore.enqueue('wander', runId, { items, run_id: runId });
    return created ? 'queued' : 'duplicate';
  } finally {
    jobStore.close();
  }
}

function enqueueMaintenance(kind: string, workspace: string, now: Date): string {
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) return 'workspace-missing';
  const slot = config.jstDay(now);
  const key = `${kind}:${slot}`;
  const jobStore = new store.JobStore(config.DB_PATH);
  try {
    const [, created] = jobStore.enqueue(kind, key, { run_id: key, lane: kind, trigger: 'schedule' });
    return created ? 'queued' : 'duplicate';
  } finally {
    jobStore.close();
  }
}

export function enqueueSelfImprove(now: Date = config.jstNow()): string {
  return enqueueMaintenance('self-improve', config.SELF_IMPROVE_WORKSPACE, now);
}

export function enqueueSelfImproveFinish(pr: number): string {
  if (!Number.isInteger(pr) || pr <= 0) {
    throw new Error(`PR number must be a positive integer, got ${pr}`);
  }
  const jobStore = new store.JobStore(config.DB_PATH);
  try {
    // `self-improve-finish:<pr>` is the dedupe key of every finish job for this
    // PR. A queued or running job still blocks a duplicate, but a finished
    // (done or failed) one may be re-run: the owner retries `finish-pr` after
    // a failure or after reviewing the PR.
    const existing = jobStore.getByDedupeKey(`self-improve-finish:${pr}`);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) return 'duplicate';
    if (existing) jobStore.deleteJob(existing.id);
    const [, created] = jobStore.enqueue('self-improve-finish', `self-improve-finish:${pr}`, { pr, lane: 'self-improve-finish', trigger: 'manual' });
    return created ? 'queued' : 'duplicate';
  } finally {
    jobStore.close();
  }
}

export function enqueueMemoryOrganize(now: Date = config.jstNow()): string {
  return enqueueMaintenance('memory-organize', config.MEMORY_ORGANIZE_WORKSPACE, now);
}

export async function mainNotify(): Promise<void> {
  config.ensureStateDirs();
  await enqueueNotify();
}

export async function mainNotifyCatchup(): Promise<void> {
  config.ensureStateDirs();
  await enqueueNotifyCatchup();
}

export async function mainWander(): Promise<void> {
  config.ensureStateDirs();
  await enqueueWander();
}

export function mainSelfImprove(): void {
  config.ensureStateDirs();
  enqueueSelfImprove();
}

export function mainSelfImproveFinish(pr: number): void {
  config.ensureStateDirs();
  const outcome = enqueueSelfImproveFinish(pr);
  console.log(`finish-pr ${pr}: ${outcome}`);
}

export function mainMemoryOrganize(): void {
  config.ensureStateDirs();
  enqueueMemoryOrganize();
}
