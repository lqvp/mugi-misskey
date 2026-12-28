import fs from 'node:fs';
import crypto from 'node:crypto';
import * as config from './config.ts';
import * as misskey_api from './misskey_api.ts';
import * as preflight from './preflight.ts';
import type { JobStore } from './store.ts';

export class NotifyScanError extends Error {}

export const NOTE_TYPES = new Set(['mention', 'reply', 'quote']);
export const NOTIFY_JOB_KINDS = new Set(['notify', 'notify-thread']);
const MAX_PAGES = 10;
const PAGE_LIMIT = 100;
const MAX_RETRIES = 3;

function readJson(path: string, fallback: any): any {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (error: any) {
    if (error?.code === 'ENOENT') return fallback;
    throw new NotifyScanError(`could not read ${path.split('/').pop()}: ${error?.name || 'Error'}`);
  }
}

function writeJsonAtomic(path: string, data: any): void {
  fs.mkdirSync(path.substring(0, path.lastIndexOf('/')) || '.', { recursive: true });
  const tmp = `${path}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try { fs.chmodSync(tmp, 0o600); } catch { /* advisory */ }
  fs.renameSync(tmp, path);
}

export function loadState(): { since: string | null; pending: any | null } {
  const data = readJson(config.NOTIFY_SCAN_PATH, { since: null, pending: null });
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new NotifyScanError('notify scan state is not an object');
  if (data.since !== null && typeof data.since !== 'string') throw new NotifyScanError('notify scan state since is not a string');
  if (data.pending !== null && (typeof data.pending !== 'object' || Array.isArray(data.pending))) throw new NotifyScanError('notify scan state pending is not an object');
  return { since: data.since, pending: data.pending };
}

export function saveState(state: any): void {
  writeJsonAtomic(config.NOTIFY_SCAN_PATH, state);
}

export function loadRetries(): any[] {
  const data = readJson(config.NOTIFY_RETRY_PATH, []);
  if (!Array.isArray(data)) throw new NotifyScanError('notify retry state is not a list');
  return data.filter((entry) => entry && typeof entry === 'object');
}

export function saveRetries(retries: any[]): void {
  writeJsonAtomic(config.NOTIFY_RETRY_PATH, retries);
}

export function loadDeadLetters(): any[] {
  const data = readJson(config.NOTIFY_DEAD_LETTER_PATH, []);
  if (!Array.isArray(data)) throw new NotifyScanError('notify dead letter state is not a list');
  return data.filter((entry) => entry && typeof entry === 'object');
}

export function saveDeadLetters(entries: any[]): void {
  writeJsonAtomic(config.NOTIFY_DEAD_LETTER_PATH, entries);
}

function legacySince(): string | null {
  const path = `${config.MEMORY_DIR}/files/misskey-social/state.json`;
  try {
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    return data && typeof data === 'object' && typeof data.since === 'string' && data.since ? data.since : null;
  } catch {
    return null;
  }
}

export async function initializeCursor(): Promise<string | null> {
  const items = await misskey_api.api('i/notifications', { limit: 1 }, 10);
  if (!Array.isArray(items) || items.length === 0 || !items[0] || typeof items[0] !== 'object') return null;
  const id = items[0].id;
  return typeof id === 'string' && id ? id : null;
}

export async function fetchNotifications(sinceId: string, limit = PAGE_LIMIT, maxPages = MAX_PAGES): Promise<any[]> {
  const results: any[] = [];
  const seen = new Set<string>();
  let untilId: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const params: Record<string, any> = { limit, sinceId };
    if (untilId) params.untilId = untilId;
    const items = await misskey_api.api('i/notifications', params, 10);
    if (!Array.isArray(items)) throw new NotifyScanError('i/notifications returned a non-list');
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id;
      if (typeof id !== 'string' || !id) continue;
      if (id === sinceId || seen.has(id)) continue;
      seen.add(id);
      results.push(item);
    }
    if (items.length < limit || items.length === 0) return results;
    const oldest = items[items.length - 1]?.id;
    if (typeof oldest !== 'string' || !oldest || oldest === sinceId) return results;
    untilId = oldest;
  }
  throw new NotifyScanError(`notification scan exceeded ${maxPages} pages`);
}

function isQuoteNote(note: any): boolean {
  if (!note || typeof note !== 'object' || note.renoteId === null || note.renoteId === undefined) return false;
  return note.text !== null && note.text !== undefined
    || note.cw !== null && note.cw !== undefined
    || note.replyId !== null && note.replyId !== undefined
    || note.poll !== null && note.poll !== undefined
    || Boolean(note.fileIds && note.fileIds.length);
}

export function notificationItem(notification: any): any | null {
  const note = notification?.note && typeof notification.note === 'object' ? notification.note : {};
  let user = notification?.user && typeof notification.user === 'object' ? notification.user : null;
  if (!user) user = note.user && typeof note.user === 'object' ? note.user : {};
  if (user.isBot === true) return null;
  if (user.username === config.BOT_USERNAME && !user.host) return null;
  const rawType = notification?.type;
  if (typeof rawType !== 'string' || !rawType) return null;
  const typ = rawType === 'renote' && isQuoteNote(note) ? 'quote' : rawType;
  const notificationId = notification?.id;
  const noteId = note.id;
  if (NOTE_TYPES.has(typ)) {
    if (typeof noteId !== 'string' || !noteId) return null;
  }
  const itemId = NOTE_TYPES.has(typ) ? `note:${noteId}` : `notification:${notificationId}`;
  const username = user.username;
  const host = user.host;
  let acct = username ? `@${String(username)}` : '';
  if (host) acct += `@${String(host)}`;
  return {
    id: itemId,
    type: typ,
    actor: acct,
    actor_id: user.id,
    actor_host: host,
    note_id: noteId,
    text: typeof note.text === 'string' ? note.text.slice(0, 3000) : '',
    reply_id: note.replyId,
    visibility: note.visibility,
    cw: note.cw,
    is_sensitive: Boolean(note.isSensitive),
    reaction: typ === 'reaction' ? notification.reaction : null,
    notification_id: notificationId,
    created_at: notification.createdAt,
  };
}

export async function groupNotifications(notifications: any[]): Promise<{ threads: Record<string, any[]>; other: any[] }> {
  const threads: Record<string, any[]> = {};
  const other: any[] = [];
  for (const notification of notifications) {
    const item = notificationItem(notification);
    if (!item) continue;
    if (NOTE_TYPES.has(item.type) && item.note_id) {
      const root = await preflight.resolveThreadRoot(item.note_id);
      item.thread_root_id = root;
      (threads[root] ??= []).push(item);
    } else {
      other.push(item);
    }
  }
  return { threads, other };
}

function latestNotificationId(items: any[]): string {
  const ids = items.filter((item) => item && typeof item === 'object' && item.notification_id).map((item) => String(item.notification_id));
  if (!ids.length) throw new NotifyScanError('notification batch has no notification id');
  return ids.sort().at(-1)!;
}

export async function buildJobs(notifications: any[], slot: string, runId: string): Promise<Array<[string, string, any]>> {
  const { threads, other } = await groupNotifications(notifications);
  const jobs: Array<[string, string, any]> = [];
  for (const [root, items] of Object.entries(threads)) {
    const latest = latestNotificationId(items);
    jobs.push(['notify-thread', `notify-thread:${root}:${latest}`, {
      slot,
      run_id: runId,
      thread_root_id: root,
      items,
      session_key: `thread:${root}`,
      source: 'notify',
    }]);
  }
  if (other.length) {
    const latest = latestNotificationId(other);
    jobs.push(['notify', `notify:${latest}`, {
      slot,
      run_id: runId,
      items: other,
      session_key: null,
      source: 'notify',
    }]);
  }
  return jobs;
}

export function recordRetry(kind: string, payload: any, error: string): void {
  const retries = loadRetries();
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const ids = items.filter((item: any) => item && typeof item === 'object').map((item: any) => String(item.notification_id || item.id || '')).join(',');
  const key = `${kind}:${payload?.session_key || ''}:${ids}`;
  const now = Date.now() / 1000;
  const retryAttempt = Number(payload?.retry_attempt || 0) + 1;
  const entry = {
    key,
    kind,
    payload,
    failed_at: now,
    attempts: retryAttempt,
    next_retry_at: now + Math.min(3600, 60 * 2 ** Math.max(0, retryAttempt - 1)),
    error: String(error).slice(0, 500),
  };
  if (retryAttempt > MAX_RETRIES) {
    saveRetries(retries.filter((existing) => existing.key !== key));
    const dead = loadDeadLetters();
    const deadEntry = { key, kind, payload, attempts: retryAttempt, dead_at: now, error: String(error).slice(0, 500) };
    const index = dead.findIndex((existing) => existing.key === key);
    if (index >= 0) dead[index] = deadEntry; else dead.push(deadEntry);
    saveDeadLetters(dead);
    return;
  }
  const index = retries.findIndex((existing) => existing.key === key);
  if (index >= 0) retries[index] = entry; else retries.push(entry);
  saveRetries(retries);
}

export function enqueueRetries(jobStore: JobStore): number {
  const retries = loadRetries();
  const remaining: any[] = [];
  let count = 0;
  const now = Date.now() / 1000;
  for (const entry of retries) {
    const kind = entry.kind;
    const payload = entry.payload;
    if (!NOTIFY_JOB_KINDS.has(kind) || !payload || typeof payload !== 'object') continue;
    const attempts = Number(entry.attempts || 1);
    const nextRetryAt = Number(entry.next_retry_at || 0);
    if (nextRetryAt > now) {
      remaining.push(entry);
      continue;
    }
    const key = entry.key || `${kind}:${payload.session_key || ''}:${JSON.stringify(payload)}`;
    const retryPayload = { ...payload, retry_attempt: attempts };
    jobStore.enqueue(kind, `notify-retry:${key}:${attempts}`, retryPayload);
    count += 1;
  }
  saveRetries(remaining);
  return count;
}

export function resolvePending(state: any, jobStore: JobStore): [any, string] {
  const pending = state.pending;
  if (!pending || typeof pending !== 'object') {
    state.pending = null;
    return [state, 'none'];
  }
  const remaining: any[] = [];
  for (const entry of pending.jobs || []) {
    if (!entry || typeof entry !== 'object') continue;
    const jobId = entry.job_id;
    const job = typeof jobId === 'number' ? jobStore.get(jobId) : null;
    const kind = entry.kind;
    const payload = entry.payload;
    if (typeof kind !== 'string' || !payload || typeof payload !== 'object') continue;
    if (!job) {
      recordRetry(kind, payload, 'job missing');
      continue;
    }
    if (job.status === 'done') continue;
    if (job.status === 'queued' || job.status === 'running') {
      remaining.push(entry);
      continue;
    }
    recordRetry(kind, payload, String(job.error || `job ${job.status}`));
  }
  if (remaining.length) {
    pending.jobs = remaining;
    saveState(state);
    return [state, 'pending'];
  }
  state.since = pending.next_since;
  state.pending = null;
  saveState(state);
  return [state, 'resolved'];
}

export async function dispatchNotify(jobStore: JobStore, args: { slot: string; now: any }): Promise<string> {
  let state = loadState();
  if (state.pending) {
    const [resolved, pendingResult] = resolvePending(state, jobStore);
    state = resolved;
    if (pendingResult === 'pending') return 'pending';
  }
  const retried = enqueueRetries(jobStore);
  let since = state.since;
  if (!since) {
    since = legacySince();
    if (since) {
      state.since = since;
      saveState(state);
    } else {
      const newest = await initializeCursor();
      if (newest) {
        state.since = newest;
        saveState(state);
        return 'initialized';
      }
      return 'no-notifications';
    }
  }
  const notifications = await fetchNotifications(since);
  if (!notifications.length) return retried ? 'retried' : 'no-notifications';
  const newest = notifications[0]?.id;
  if (typeof newest !== 'string' || !newest) throw new NotifyScanError('notification scan returned an item without an id');
  const jobs = await buildJobs(notifications, args.slot, crypto.randomUUID().replace(/-/g, ''));
  const pendingJobs: any[] = [];
  for (const [kind, dedupeKey, payload] of jobs) {
    let [jobId, created] = jobStore.enqueue(kind, dedupeKey, payload);
    if (!created) {
      const existing = jobStore.getByDedupeKey(dedupeKey);
      if (!existing) throw new NotifyScanError(`duplicate job without an existing row: ${dedupeKey}`);
      jobId = existing.id;
    }
    pendingJobs.push({ job_id: jobId, kind, payload });
  }
  state.pending = { next_since: newest, jobs: pendingJobs };
  saveState(state);
  return `queued:${pendingJobs.length}`;
}
