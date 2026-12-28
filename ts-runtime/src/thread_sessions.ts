import fs from 'node:fs';
import * as config from './config.ts';

export class ThreadSessionError extends Error {}

type ThreadSessions = { version: number; sessions: Record<string, { session_id: string; updated_at: number }> };

function empty(): ThreadSessions {
  return { version: 1, sessions: {} };
}

function load(): ThreadSessions {
  let text: string;
  try {
    text = fs.readFileSync(config.THREAD_SESSIONS_FILE, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return empty();
    throw error;
  }
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ThreadSessionError('thread session map is not valid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data.sessions !== undefined && (typeof data.sessions !== 'object' || data.sessions === null || Array.isArray(data.sessions)))) {
    throw new ThreadSessionError('thread session map must be an object with a sessions object');
  }
  data.version ??= 1;
  data.sessions ??= {};
  return data as ThreadSessions;
}

function prune(data: ThreadSessions, now: number): [ThreadSessions, boolean] {
  const sessions = data.sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) {
    throw new ThreadSessionError('thread session map sessions must be an object');
  }
  const cutoff = now - config.THREAD_SESSION_TTL_DAYS * 86400;
  const kept: ThreadSessions['sessions'] = {};
  for (const [key, value] of Object.entries(sessions)) {
    if (!key || !value || typeof value !== 'object') continue;
    if (typeof value.session_id !== 'string' || !value.session_id) continue;
    if (typeof value.updated_at !== 'number') continue;
    if (value.updated_at < cutoff) continue;
    kept[key] = { session_id: value.session_id, updated_at: Number(value.updated_at) };
  }
  const ordered = Object.entries(kept)
    .sort((a, b) => b[1].updated_at - a[1].updated_at)
    .slice(0, Math.max(1, config.THREAD_SESSION_MAX));
  const result: ThreadSessions = { ...data, version: 1, sessions: Object.fromEntries(ordered) };
  return [result, JSON.stringify(result) !== JSON.stringify(data)];
}

function save(data: ThreadSessions): void {
  config.ensureStateDirs();
  const tmp = config.THREAD_SESSIONS_FILE.replace(/\.json$/, '.tmp');
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, 'utf8');
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, config.THREAD_SESSIONS_FILE);
}

function validKey(threadId: string): string {
  if (typeof threadId !== 'string' || !threadId) throw new ThreadSessionError('thread_id is required');
  return threadId;
}

export function get(threadId: string, now?: number): string | null {
  const key = validKey(threadId);
  const data = load();
  const [pruned, changed] = prune(data, now ?? Date.now() / 1000);
  if (changed) save(pruned);
  return pruned.sessions[key]?.session_id ?? null;
}

export function remember(threadId: string, sessionId: string, now?: number): void {
  const key = validKey(threadId);
  if (typeof sessionId !== 'string' || !sessionId) throw new ThreadSessionError('session_id is required');
  const stamp = now ?? Date.now() / 1000;
  const data = load();
  const [pruned] = prune(data, stamp);
  pruned.sessions[key] = { session_id: sessionId, updated_at: stamp };
  const [final] = prune(pruned, stamp);
  save(final);
}

export function forget(threadId: string, now?: number): void {
  const key = validKey(threadId);
  const data = load();
  let [pruned, changed] = prune(data, now ?? Date.now() / 1000);
  if (key in pruned.sessions) {
    delete pruned.sessions[key];
    changed = true;
  }
  if (changed) save(pruned);
}
