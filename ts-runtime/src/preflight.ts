import fs from 'node:fs';
import crypto from 'node:crypto';
import * as config from './config.ts';
import * as misskey_api from './misskey_api.ts';

export class PreflightError extends Error {}

export const NOTE_TYPES = new Set(['mention', 'reply', 'quote']);
const ALLOWED = new Set(['mention', 'reply', 'quote', 'followed', 'reaction']);
const MAX_THREAD_DEPTH = 20;

function isQuote(note: any): boolean {
  if (!note || typeof note !== 'object' || note.renoteId === null || note.renoteId === undefined) return false;
  return note.text !== null && note.text !== undefined
    || note.cw !== null && note.cw !== undefined
    || note.replyId !== null && note.replyId !== undefined
    || note.poll !== null && note.poll !== undefined
    || Boolean(note.fileIds && note.fileIds.length);
}

export function decide(payload: any, botUsername?: string): Record<string, any> {
  const bot = botUsername || process.env.BOT_USERNAME || 'examplebot';
  const nested = payload?.body;
  const mk = nested && typeof nested === 'object' && 'type' in nested ? nested : payload;
  const inner = mk?.body && typeof mk.body === 'object' ? mk.body : {};
  const note = inner.note && typeof inner.note === 'object' ? inner.note : {};
  const typ = mk?.type === 'renote' && isQuote(note) ? 'quote' : mk?.type;
  if (!ALLOWED.has(typ)) return { run: false, reason: `type ${JSON.stringify(typ)} not handled` };
  const actor = NOTE_TYPES.has(typ)
    ? (note.user || {})
    : (inner.user || inner.reaction?.user || {});
  if (actor.isBot === true) return { run: false, reason: 'actor is bot-flagged' };
  if (actor.username === bot && !actor.host) return { run: false, reason: 'actor is the bot itself' };
  const noteId = note.id;
  const eventId = mk?.eventId;
  const key = NOTE_TYPES.has(typ) && noteId ? `note:${noteId}` : `event:${eventId || process.env.RUN_ID}`;
  const acct = `@${String(actor.username)}${actor.host ? `@${actor.host}` : ''}`;
  return {
    items: [{
      id: key,
      type: typ,
      actor: acct,
      actor_id: actor.id,
      actor_host: actor.host,
      note_id: noteId,
      text: String(note.text || '').slice(0, 3000),
      reply_id: note.replyId,
      visibility: note.visibility,
      cw: note.cw,
      is_sensitive: Boolean(note.isSensitive),
      reaction: typ === 'reaction' ? inner.reaction : null,
      event_id: eventId,
    }],
  };
}

export async function resolveThreadRoot(noteId: string, maxDepth = MAX_THREAD_DEPTH): Promise<string> {
  let current = noteId;
  const seen = new Set<string>();
  for (let i = 0; i < maxDepth; i += 1) {
    if (seen.has(current)) return current;
    seen.add(current);
    let note: any;
    try {
      note = await misskey_api.api('notes/show', { noteId: current }, 3);
    } catch {
      return current;
    }
    if (!note || typeof note !== 'object') return current;
    const parent = note.replyId;
    if (typeof parent !== 'string' || !parent) return current;
    current = parent;
  }
  return current;
}

export async function runWebhook(payload: any, runId?: string): Promise<Record<string, any>> {
  const id = runId || crypto.randomUUID().replace(/-/g, '');
  let result: Record<string, any>;
  try {
    result = decide(payload, config.BOT_USERNAME);
  } catch (error: any) {
    result = { run: false, reason: `preflight error: ${error?.name || 'Error'}` };
  }
  if (result.run === undefined && Array.isArray(result.items)) result.run = true;
  result.run_id = id;
  return result;
}

function readJson(path: string): any {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

export async function runWander(runId?: string): Promise<Record<string, any>> {
  const id = runId || crypto.randomUUID().replace(/-/g, '');
  const stateFile = config.WANDER_STATE_PATH;
  let state = readJson(stateFile);
  if (!state || typeof state !== 'object') state = {};
  const now = Date.now() / 1000;
  const today = config.jstDay();
  if (state.day !== today) {
    state = { day: today, count: 0, last: state.last || 0, last_mode: state.last_mode };
  }
  state.count ??= 0;
  state.last ??= 0;
  const pRun = Number(process.env.WANDER_P_RUN ?? '0.5');
  let out: Record<string, any>;
  if (state.count >= 10) {
    out = { run: false, reason: 'daily cap' };
  } else if (now - state.last < 55 * 60) {
    out = { run: false, reason: 'too soon' };
  } else if (Math.random() > pRun) {
    out = { run: false, reason: 'dice' };
  } else {
    state.count += 1;
    state.last = now;
    const hour = config.jstNow().getHours();
    let candidates: string[];
    if (hour >= 9 && hour <= 11) candidates = ['explore', 'social'];
    else if (hour >= 12 && hour <= 15) candidates = ['social', 'explore'];
    else if (hour >= 16 && hour <= 20) candidates = ['create', 'explore', 'social'];
    else candidates = ['diary', 'social'];
    if (state.last_mode && candidates.includes(state.last_mode) && candidates.length > 1) {
      candidates = candidates.filter((mode) => mode !== state.last_mode);
    }
    const suggestedMode = candidates[Math.floor(Math.random() * candidates.length)];
    state.last_mode = suggestedMode;
    const values = [1, 2, 3, 4, 5];
    const weights = [2, 3, 3, 2, 1];
    const total = weights.reduce((a, b) => a + b, 0);
    let roll = Math.random() * total;
    let maxReactions = 1;
    for (let i = 0; i < values.length; i += 1) {
      roll -= weights[i];
      if (roll <= 0) { maxReactions = values[i]; break; }
    }
    out = {
      items: [{
        id: id,
        timeline: 'home',
        max_reactions: maxReactions,
        suggested_mode: suggestedMode,
        curiosity_path: 'files/misskey-social/curiosity.md',
        diary_path: `files/misskey-social/diary/${today}.md`,
        sandbox_dir: 'files/misskey-social/sandbox',
        soft_budget: { reactions: maxReactions, posts: 2, replies: 2 },
      }],
      run: true,
    };
  }
  try {
    fs.mkdirSync(config.STATE_DIR, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
    try { fs.chmodSync(stateFile, 0o600); } catch { /* advisory */ }
  } catch {
    // The scheduler reports the failure.
  }
  out.run_id = id;
  return out;
}
