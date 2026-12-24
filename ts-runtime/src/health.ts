import fs from 'node:fs';
import * as config from './config.ts';
import * as notify_scan from './notify_scan.ts';
import * as sync from './sync.ts';
import type { JobStore } from './store.ts';

export function workerAlive(): boolean {
  try {
    const pid = Number(fs.readFileSync(config.WORKER_LOCK, 'utf8').trim());
    if (!Number.isFinite(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function dayStartTimestamp(now: Date = config.jstNow()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime() / 1000;
}

export function wanderCircuitOpen(jobStore: JobStore, now?: number): boolean {
  const nowTs = now ?? Date.now() / 1000;
  if (jobStore.recentFailureCount(nowTs - config.WANDER_CIRCUIT_WINDOW_SECONDS) >= config.WANDER_CIRCUIT_FAILURES) return true;
  return jobStore.countCreatedSince(dayStartTimestamp()) >= config.WANDER_DAILY_JOB_LIMIT;
}

function length(loader: () => any[]): number | null {
  try {
    return loader().length;
  } catch {
    return null;
  }
}

function streamStatus(nowTs: number): Record<string, any> {
  try {
    const raw = JSON.parse(fs.readFileSync(config.STREAM_STATUS_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object') return {};
    const updated = raw.updated_at;
    const fresh = typeof updated === 'number' && nowTs - updated <= 120;
    return {
      connected: Boolean(raw.connected) && fresh,
      last_event_at: raw.last_event_at,
      last_error_at: raw.last_error_at,
    };
  } catch {
    return {};
  }
}

export function healthPayload(jobStore: JobStore, now?: number): Record<string, any> {
  const nowTs = now ?? Date.now() / 1000;
  const syncState = sync.readSyncState();
  const stream = streamStatus(nowTs);
  return {
    ok: true,
    jobs: jobStore.counts(),
    worker_alive: workerAlive(),
    oldest_queued_age_sec: jobStore.oldestQueuedAgeSec(nowTs),
    last_wander_queued_at: jobStore.lastJobCreatedAt('wander'),
    last_self_improve_queued_at: jobStore.lastJobCreatedAt('self-improve'),
    last_memory_organize_queued_at: jobStore.lastJobCreatedAt('memory-organize'),
    retry_queue_len: length(notify_scan.loadRetries),
    dead_letter_len: length(notify_scan.loadDeadLetters),
    last_sync_ok: syncState.ok ?? null,
    sync_failed: jobStore.syncFailedJobs().length,
    wander_circuit_open: wanderCircuitOpen(jobStore, nowTs),
    stream_connected: stream.connected ?? false,
    stream_last_event_at: stream.last_event_at ?? null,
    stream_last_error_at: stream.last_error_at ?? null,
  };
}
