import * as config from './config.ts';
import * as gate from './gate.ts';
import * as preflight from './preflight.ts';
import * as specified from './specified.ts';
import * as store from './store.ts';

const HOOK_TYPES = new Set(['mention', 'reply', 'renote', 'quote', 'followed', 'reaction']);
const NOTE_TYPES = new Set(['mention', 'reply', 'quote']);

export class EventError extends Error {
  status: number;
  reason?: string;
  constructor(status: number, error: string, reason?: string) {
    super(error);
    this.status = status;
    this.reason = reason;
  }
}

export async function acceptEvent(jobStore: store.JobStore, payload: any, source = 'webhook'): Promise<Record<string, any>> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new EventError(400, 'json object required');
  const server = payload.server;
  if (typeof server !== 'string' || server.replace(/\/+$/, '') !== config.MISSKEY_HOST) throw new EventError(403, 'unknown server');
  const eventType = payload.type;
  if (!HOOK_TYPES.has(eventType)) throw new EventError(400, 'unsupported type');
  let result: Record<string, any>;
  try {
    result = await preflight.runWebhook(payload);
  } catch {
    throw new EventError(500, 'preflight failed');
  }
  if (result.run !== true) return { accepted: true, run: false, reason: result.reason };
  const items = result.items;
  if (!Array.isArray(items) || items.length === 0 || !items[0] || typeof items[0] !== 'object') {
    throw new EventError(500, 'preflight returned no items');
  }
  const item = items[0];
  try {
    if (await specified.handleItem(jobStore, item, source)) {
      return { accepted: true, run: false, reason: 'specified-blocked' };
    }
  } catch (error) {
    if (error instanceof specified.SpecifiedReplyError) {
      return { accepted: true, run: false, reason: 'specified-reply-failed' };
    }
    throw error;
  }
  const itemType = item.type;
  const noteId = item.note_id;
  const actorId = item.actor_id;
  if (NOTE_TYPES.has(itemType)) {
    if (typeof noteId !== 'string' || !noteId || typeof actorId !== 'string' || !actorId) {
      return { accepted: true, run: false, reason: 'invalid-note' };
    }
    try {
      await gate.checkNoteHook(item, jobStore, config.jstDay());
    } catch (error: any) {
      if (error instanceof gate.GateDrop) return { accepted: true, run: false, reason: error.message };
      if (error instanceof gate.RelationCheckUnavailable) throw new EventError(503, 'relation check unavailable');
      throw error;
    }
  }
  let itemId = item.id;
  if (typeof itemId !== 'string' || !itemId) itemId = result.run_id || `event:${Date.now()}`;
  const dedupeKey = `webhook:${itemId}`;
  const jobPayload = {
    items,
    run_id: result.run_id,
    received_at: Date.now() / 1000,
    source,
  };
  const [jobId, created] = jobStore.enqueue('webhook', dedupeKey, jobPayload);
  return {
    accepted: true,
    duplicate: !created,
    job_id: jobId,
    queued: created,
    type: itemType,
    dedupe_key: dedupeKey,
  };
}

export async function enqueueFromStdin(): Promise<number> {
  config.ensureStateDirs();
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(`${JSON.stringify({ accepted: false, error: 'invalid json' })}\n`);
    return 2;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    process.stdout.write(`${JSON.stringify({ accepted: false, error: 'json object required' })}\n`);
    return 2;
  }
  const jobStore = new store.JobStore(config.DB_PATH);
  try {
    const result = await acceptEvent(jobStore, payload, 'stream');
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error: any) {
    if (error instanceof EventError) {
      process.stdout.write(`${JSON.stringify({ accepted: false, error: error.message, reason: error.reason })}\n`);
      return 1;
    }
    throw error;
  } finally {
    jobStore.close();
  }
}
