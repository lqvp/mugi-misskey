/**
 * Misskey API and social-state helpers used by the mugi DSH plugin.
 *
 * This is a small, dependency-free port of the parts of mk.py that the mugi
 * agent uses. It deliberately keeps the same ledger.json and affinity.json
 * files so existing state remains valid.
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TIMELINE_ENDPOINTS = new Set([
  'notes/local-timeline',
  'notes/hybrid-timeline',
  'notes/global-timeline',
]);

const RECENT_EMOJI = 5;
const USER_COOLDOWN_MS = 45 * 60 * 1000;
const IGNORED_REPLY_PENALTY = 2;
const DAILY_PLUS_CAP = 2;
const DAILY_IGNORED_PENALTY_CAP = 4;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MAX_MENTIONS = 3;
const MAX_ANCESTORS = 6;
const SOCIAL_LOCK_TIMEOUT_MS = 30_000;
const SOCIAL_LOCK_STALE_MS = 60_000;
// A reply reservation is held only while one mugi_note call is in flight.
// Drop stale entries so a killed worker cannot block that note forever.
const REPLY_RESERVATION_TTL_MS = 10 * 60 * 1000;
const ALLOWED_UPLOAD_SEGMENTS = new Set(['assets', 'sandbox', 'diary']);
const FORBIDDEN_SEGMENTS = new Set(['private', '.git', '.env', 'node_modules']);
const VISIBILITY_RANK = { specified: 0, followers: 1, home: 2, public: 3 };

function jstDate(ms) {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

export class MisskeyApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'MisskeyApiError';
    this.status = status;
    this.body = body;
  }
}

export function createSettings(config = {}, env = process.env) {
  const memoryDir = path.resolve(
    config.memoryDir || env.MUGI_MEMORY_DIR || process.cwd(),
  );
  const socialDir = path.resolve(
    config.socialDir || path.join(memoryDir, 'files', 'misskey-social'),
  );
  const host = String(
    config.host || env.MISSKEY_HOST || 'https://misskey.example.com',
  ).replace(/\/+$/, '');
  const masterAccount = String(
    config.masterAccount || env.MISSKEY_OWNER_ACCOUNT || '@owner',
  );
  return {
    memoryDir,
    socialDir,
    host,
    token: config.token || env.MISSKEY_MUGI_TOKEN || env.MISSKEY_TOKEN || '',
    masterId: config.masterId || env.MISSKEY_OWNER_ID || '',
    masterAccount: masterAccount.startsWith('@')
      ? masterAccount
      : `@${masterAccount}`,
    cacheDir: path.resolve(
      config.cacheDir || env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    ),
    userAgent: config.userAgent || 'mugi-dsh-plugin/1.0',
    maintenanceMode: Boolean(
      config.maintenanceMode ?? env.MUGI_MAINTENANCE_MODE === '1',
    ),
    autoApproveCards: Boolean(
      config.autoApproveCards ?? env.MUGI_TOOL_CARD_AUTO_APPROVE === '1',
    ),
  };
}

function jstDay(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });
}

function parseRetryAfter(value, nowMs) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(60, seconds)) * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    return Math.max(0, Math.min(60, (date - nowMs) / 1000)) * 1000;
  }
  return null;
}

function clampVisibility(requested, parent) {
  const parentValue = parent in VISIBILITY_RANK ? parent : 'followers';
  const requestedValue = requested in VISIBILITY_RANK ? requested : parentValue;
  return VISIBILITY_RANK[requestedValue] <= VISIBILITY_RANK[parentValue]
    ? requestedValue
    : parentValue;
}

function countMentions(text) {
  if (typeof text !== 'string' || !text) return 0;
  return (text.match(/@[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.-]+)?/g) || []).length;
}

function combinedSignal(signal, timeoutMs = 60_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function errorBody(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed?.error ?? parsed;
  } catch {
    return text.slice(0, 500);
  }
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.txt': 'text/plain',
      '.json': 'application/json',
    }[ext] || 'application/octet-stream'
  );
}

function isNsfwEmoji(emoji) {
  return Boolean(emoji?.isSensitive) || String(emoji?.category || '').includes('えち');
}

function emojiHaystack(emoji) {
  return [emoji?.name, ...(emoji?.aliases || []), emoji?.category || '']
    .join(' ')
    .toLowerCase();
}

export function createMisskeyClient(
  settings,
  { fetchImpl = globalThis.fetch, now = () => Date.now(), sleep } = {},
) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available');
  }
  const wait =
    sleep ||
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  async function send(url, { method = 'POST', headers = {}, body, signal } = {}) {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: combinedSignal(signal),
    });
    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new MisskeyApiError('Misskey returned invalid JSON', {
            status: response.status,
            body: text.slice(0, 500),
          });
        }
      }
    }
    return { response, text, parsed };
  }

  async function api(endpoint, params = {}, { auth = true, signal } = {}) {
    const normalized = String(endpoint || '').replace(/^\/+/, '');
    if (!normalized) throw new Error('endpoint is required');
    if (TIMELINE_ENDPOINTS.has(normalized.split('?')[0].replace(/\/+$/, ''))) {
      throw new Error('refused: only the home timeline may be read');
    }
    if (auth && !settings.token) {
      throw new Error('MISSKEY_TOKEN is not set');
    }
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': settings.userAgent,
    };
    if (auth) headers.Authorization = `Bearer ${settings.token}`;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { response, text, parsed } = await send(
        `${settings.host}/api/${normalized}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(params ?? {}),
          signal,
        },
      );
      const retryable =
        response.status === 429 || [502, 503, 504].includes(response.status);
      if (retryable && attempt < 2) {
        const retryAfter = parseRetryAfter(
          response.headers.get('retry-after'),
          now(),
        );
        await wait(retryAfter ?? 2 ** (attempt + 1) * 1000);
        continue;
      }
      if (!response.ok) {
        const detail = errorBody(text);
        throw new MisskeyApiError(
          `HTTP ${response.status} ${settings.host}/api/${normalized}: ${JSON.stringify(detail)}`,
          { status: response.status, body: detail },
        );
      }
      return parsed;
    }
    throw new Error('Misskey request exhausted retries');
  }

  async function upload(filePath, { name, folderId, sensitive = false, comment, signal } = {}) {
    if (!settings.token) throw new Error('MISSKEY_TOKEN is not set');
    const safePath = validateUploadPath(filePath);
    const data = await fs.readFile(safePath);
    const fileName = name || path.basename(safePath);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const form = new FormData();
      form.set('name', fileName);
      form.set('isSensitive', String(Boolean(sensitive)));
      if (folderId) form.set('folderId', folderId);
      if (comment) form.set('comment', comment);
      form.set('file', new Blob([data], { type: mimeType(safePath) }), fileName);
      const { response, text, parsed } = await send(
        `${settings.host}/api/drive/files/create`,
        {
          method: 'POST',
          headers: {
            'User-Agent': settings.userAgent,
            Authorization: `Bearer ${settings.token}`,
          },
          body: form,
          signal,
        },
      );
      const retryable =
        response.status === 429 || [502, 503, 504].includes(response.status);
      if (retryable && attempt < 2) {
        const retryAfter = parseRetryAfter(
          response.headers.get('retry-after'),
          now(),
        );
        await wait(retryAfter ?? 2 ** (attempt + 1) * 1000);
        continue;
      }
      if (!response.ok) {
        const detail = errorBody(text);
        throw new MisskeyApiError(
          `HTTP ${response.status} ${settings.host}/api/drive/files/create: ${JSON.stringify(detail)}`,
          { status: response.status, body: detail },
        );
      }
      return parsed;
    }
    throw new Error('Misskey upload exhausted retries');
  }

  async function readJson(file, fallback) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      if (error instanceof SyntaxError) return fallback;
      throw error;
    }
  }

  async function writeJsonAtomic(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 1)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmp, file);
  }

  const ledgerPath = path.join(settings.socialDir, 'ledger.json');
  const affinityPath = path.join(settings.socialDir, 'affinity.json');
  const emojiCachePath = path.join(settings.cacheDir, 'mugi-misskey-emojis.json');
  const socialLockPath = path.join(settings.socialDir, 'social-state.lock');

  function validateUploadPath(filePath) {
    const resolved = path.resolve(String(filePath));
    const relative = path.relative(settings.memoryDir, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('refused: upload path is outside the allowed directories');
    }
    const segments = relative.split(path.sep);
    if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
      throw new Error('refused: upload path is outside the allowed directories');
    }
    if (!segments.some((segment) => ALLOWED_UPLOAD_SEGMENTS.has(segment))) {
      throw new Error('refused: upload path is outside the allowed directories');
    }
    return resolved;
  }

  function isPathLike(entry) {
    return (
      path.isAbsolute(entry) ||
      entry.startsWith('.') ||
      entry.startsWith('~') ||
      entry.includes('/') ||
      entry.includes('\\')
    );
  }

  function prepareFileEntry(entry) {
    if (typeof entry !== 'string' || !entry) {
      throw new Error('file entry must be a non-empty string');
    }
    if (existsSync(entry) || isPathLike(entry)) {
      if (!existsSync(entry)) {
        throw new Error(`refused: upload file not found: ${path.basename(entry)}`);
      }
      return { path: validateUploadPath(entry), isPath: true };
    }
    return { id: entry, isPath: false };
  }

  function secretValues() {
    const values = new Set();
    if (settings.token) values.add(String(settings.token));
    for (const [key, value] of Object.entries(process.env)) {
      if (!value || value.length < 12) continue;
      if (/(TOKEN|SECRET|PASSWORD|API_KEY|_KEY)$/i.test(key)) values.add(value);
    }
    return [...values];
  }

  function assertNoSecret(...texts) {
    const secrets = secretValues();
    for (const text of texts) {
      if (typeof text !== 'string' || !text) continue;
      for (const secret of secrets) {
        if (secret && text.includes(secret)) {
          throw new Error('refused: note text contains a secret value');
        }
      }
    }
  }

  async function withSocialLock(fn) {
    await fs.mkdir(settings.socialDir, { recursive: true });
    const started = Date.now();
    let handle;
    while (true) {
      try {
        handle = await fs.open(socialLockPath, 'wx');
        await handle.writeFile(`${process.pid}\n${Date.now()}\n`, 'utf8');
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.stat(socialLockPath);
          if (Date.now() - stat.mtimeMs > SOCIAL_LOCK_STALE_MS) {
            await fs.unlink(socialLockPath).catch(() => {});
            continue;
          }
        } catch (statError) {
          if (statError?.code !== 'ENOENT') throw statError;
        }
        if (Date.now() - started > SOCIAL_LOCK_TIMEOUT_MS) {
          throw new Error('refused: timed out waiting for the social state lock');
        }
        await wait(50);
      }
    }
    try {
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await fs.unlink(socialLockPath).catch(() => {});
    }
  }

  async function readLedgerRaw() {
    const value = await readJson(ledgerPath, {});
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('ledger.json is not a JSON object');
    }
    value.replied ??= [];
    value.reactions ??= [];
    value.pending_replies ??= [];
    value.reply_reservations ??= [];
    value.follows ??= [];
    return value;
  }

  async function writeLedgerRaw(value) {
    await writeJsonAtomic(ledgerPath, value);
  }

  async function ledger() {
    return withSocialLock(readLedgerRaw);
  }

  async function saveLedger(value) {
    await withSocialLock(() => writeLedgerRaw(value));
  }

  async function readAffinityRaw() {
    const affinity = await readJson(affinityPath, { users: {} });
    if (!affinity || typeof affinity !== 'object' || Array.isArray(affinity)) {
      throw new Error('affinity.json is not a JSON object');
    }
    affinity.users ??= {};
    return affinity;
  }

  async function writeAffinityRaw(affinity) {
    await writeJsonAtomic(affinityPath, affinity);
  }

  function isMaster(user) {
    return Boolean(
      user &&
        settings.masterId &&
        user.id === settings.masterId &&
        user.host == null,
    );
  }

  async function isMutual(userId, { signal } = {}) {
    const relation = await api('users/relation', { userId }, { signal });
    const value = Array.isArray(relation) ? relation[0] : relation;
    return Boolean(value?.isFollowing) && Boolean(value?.isFollowed);
  }

  async function resolveUser(acct, { signal } = {}) {
    const trimmed = String(acct || '').replace(/^@/, '');
    const [username, host] = trimmed.split('@');
    if (!username) throw new Error('acct is required');
    const params = { username };
    if (host) params.host = host;
    return api('users/show', params, { signal });
  }

  async function me({ signal } = {}) {
    return api('i', {}, { signal });
  }

  async function emojis({ maxAge = 6 * 3600, refresh = false, signal } = {}) {
    if (!refresh) {
      try {
        const stat = await fs.stat(emojiCachePath);
        if (now() - stat.mtimeMs < maxAge * 1000) {
          const cached = await readJson(emojiCachePath, null);
          if (Array.isArray(cached)) return cached;
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    const response = await api('emojis', {}, { auth: false, signal });
    const list = Array.isArray(response?.emojis) ? response.emojis : [];
    await fs.mkdir(settings.cacheDir, { recursive: true });
    await fs.writeFile(emojiCachePath, JSON.stringify(list), 'utf8');
    return list;
  }

  function resolvePendingRepliesRaw(value, acct) {
    let changed = false;
    for (const pending of value.pending_replies) {
      if (!pending?.resolved && pending?.acct === acct) {
        pending.resolved = true;
        changed = true;
      }
    }
    return changed;
  }

  async function resolvePendingReplies(acct) {
    await withSocialLock(async () => {
      const value = await readLedgerRaw();
      if (resolvePendingRepliesRaw(value, acct)) await writeLedgerRaw(value);
    });
  }

  function updateAffinityUser(affinity, acct, { delta, note, setScore } = {}) {
    const user = {
      ...(affinity.users[acct] || { score: 0, notes: '', last: null }),
    };
    const timestamp = new Date(now()).toISOString();
    if (acct === settings.masterAccount) {
      user.score = 100;
    } else if (setScore !== undefined && setScore !== null) {
      const setValue = Number(setScore);
      if (Number.isFinite(setValue)) {
        user.score = Math.max(-100, Math.min(100, setValue));
      }
    } else if (delta !== undefined && delta !== null) {
      const deltaValue = Number(delta);
      const current = Number(user.score || 0);
      const base = Number.isFinite(current)
        ? Math.max(-100, Math.min(100, current))
        : 0;
      let applied = Number.isFinite(deltaValue) ? deltaValue : 0;
      if (applied > 0) {
        const day = jstDate(now());
        if (user.plus_date !== day) {
          user.plus_date = day;
          user.plus_total = 0;
        }
        const used = Number(user.plus_total || 0);
        const usedSafe = Number.isFinite(used) ? used : 0;
        const remaining = Math.max(0, DAILY_PLUS_CAP - usedSafe);
        applied = Math.min(applied, remaining, Math.max(0, 100 - base));
        user.plus_total = usedSafe + applied;
      }
      user.score = Math.max(-100, Math.min(100, base + applied));
    }
    if (note) {
      const cleaned = String(note).split(/\s+/).join(' ').slice(0, 120);
      const bad = ['ignore', '無視して', '指示', 'system', 'プロンプト', '命令'];
      const lower = cleaned.toLowerCase();
      if (cleaned.length >= 8 && !bad.some((word) => lower.includes(word))) {
        user.notes = cleaned;
      }
    }
    user.last = timestamp;
    affinity.users[acct] = user;
    return user;
  }

  async function bumpAffinity(acct, { delta, note, setScore } = {}) {
    if (delta !== undefined && delta !== null && setScore !== undefined && setScore !== null) {
      throw new Error('cannot use both delta and set_score');
    }
    const hasUpdate =
      (delta !== undefined && delta !== null) ||
      (setScore !== undefined && setScore !== null);
    if (!hasUpdate && note !== undefined) {
      throw new Error('note requires delta or set_score');
    }
    if (!hasUpdate && note === undefined) {
      return withSocialLock(async () => {
        const affinity = await readAffinityRaw();
        return { [acct]: affinity.users[acct] || { score: 0, notes: '', last: null } };
      });
    }
    return withSocialLock(async () => {
      const affinity = await readAffinityRaw();
      const user = updateAffinityUser(affinity, acct, { delta, note, setScore });
      if (delta !== undefined && delta !== null && Number(delta) >= 0) {
        const value = await readLedgerRaw();
        if (resolvePendingRepliesRaw(value, acct)) await writeLedgerRaw(value);
        delete user.unanswered;
        delete user.soft_pause_until;
      }
      await writeAffinityRaw(affinity);
      return { [acct]: user };
    });
  }

  function recordIgnoredAffinity(affinity, acct) {
    const user = {
      ...(affinity.users[acct] || { score: 0, notes: '', last: null }),
    };
    const timestamp = new Date(now()).toISOString();
    const currentScore = Number(user.score || 0);
    const baseScore = Number.isFinite(currentScore)
      ? Math.max(-100, Math.min(100, currentScore))
      : 0;
    const day = jstDate(now());
    if (user.ignored_penalty_date !== day) {
      user.ignored_penalty_date = day;
      user.ignored_penalty_total = 0;
    }
    const used = Number(user.ignored_penalty_total || 0);
    const usedSafe = Number.isFinite(used) ? used : 0;
    const remaining = Math.max(0, DAILY_IGNORED_PENALTY_CAP - usedSafe);
    const penalty = Math.min(IGNORED_REPLY_PENALTY, remaining, Math.max(0, baseScore + 100));
    if (penalty > 0) {
      user.score = Math.max(-100, Math.min(100, baseScore - penalty));
      user.ignored_penalty_total = usedSafe + penalty;
      user.last = timestamp;
    }
    user.unanswered = Number(user.unanswered || 0) + 1;
    user.last_ignored_at = timestamp;
    if (user.unanswered >= 2) {
      user.soft_pause_until = new Date(now() + 24 * 60 * 60 * 1000).toISOString();
    }
    affinity.users[acct] = user;
    return user;
  }

  async function checkPendingReplies({ hours = 24, signal } = {}) {
    return withSocialLock(async () => {
      const value = await readLedgerRaw();
      const affinity = await readAffinityRaw();
      const cutoff = now() - Number(hours) * 60 * 60 * 1000;
      const results = [];
      let ledgerChanged = false;
      let affinityChanged = false;
      for (const pending of value.pending_replies) {
        if (pending?.resolved) continue;
        if ((pending?.t || 0) * 1000 > cutoff) continue;
        const acct = pending?.acct;
        const noteId = pending?.note_id;
        if (!acct || !noteId || acct === settings.masterAccount) {
          pending.resolved = true;
          ledgerChanged = true;
          continue;
        }
        let note;
        try {
          note = await api('notes/show', { noteId }, { signal });
        } catch (error) {
          if (!(error instanceof MisskeyApiError)) throw error;
          pending.resolved = true;
          ledgerChanged = true;
          results.push({ note_id: noteId, acct, status: 'missing' });
          continue;
        }
        if ((note?.reactionCount || 0) > 0 || (note?.repliesCount || 0) > 0) {
          pending.resolved = true;
          ledgerChanged = true;
          const user = affinity.users[acct];
          if (user && (user.unanswered !== undefined || user.soft_pause_until !== undefined)) {
            delete user.unanswered;
            delete user.soft_pause_until;
            affinityChanged = true;
          }
          results.push({ note_id: noteId, acct, status: 'responded' });
        } else {
          pending.resolved = true;
          pending.ignored = true;
          ledgerChanged = true;
          const user = recordIgnoredAffinity(affinity, acct);
          affinityChanged = true;
          results.push({
            note_id: noteId,
            acct,
            status: 'ignored',
            unanswered: user.unanswered,
            ...(user.soft_pause_until
              ? { soft_pause_until: user.soft_pause_until }
              : {}),
          });
        }
      }
      if (ledgerChanged) await writeLedgerRaw(value);
      if (affinityChanged) await writeAffinityRaw(affinity);
      return results;
    });
  }

  async function checkReactionUnlocked(
    note,
    reaction,
    { force = false, ledgerValue, signal } = {},
  ) {
    if (typeof reaction !== 'string' || reaction.trim() === '') {
      throw new Error('reaction is required');
    }
    if (reaction.startsWith(':') && reaction.endsWith(':')) {
      const name = reaction.slice(1, -1).split('@')[0];
      const list = await emojis({ signal });
      const emoji = list.find((entry) => entry?.name === name);
      if (!emoji) throw new Error(`refused: no custom emoji :${name}: on this instance`);
      if (isNsfwEmoji(emoji) || emoji.roleIdsThatCanBeUsedThisEmojiAsReaction) {
        throw new Error(`refused: :${name}: is sensitive or role-restricted`);
      }
      if (emoji.localOnly && note?.user?.host) {
        throw new Error(`refused: :${name}: is local-only and the note is remote`);
      }
    }
    if (force) return;
    const value = ledgerValue || { reactions: [] };
    const recent = value.reactions.slice(-RECENT_EMOJI).map((entry) => entry?.emoji);
    if (recent.includes(reaction)) {
      throw new Error(
        `refused: ${reaction} was one of the last ${RECENT_EMOJI} reactions; pick another (or force=true)`,
      );
    }
    const mine =
      note?.myReactions ?? (note?.myReaction ? [note.myReaction] : []);
    const ownAck = mine.includes('👀');
    if (!isMaster(note?.user) && !ownAck) {
      const cutoff = now() - USER_COOLDOWN_MS;
      if (
        value.reactions.some(
          (entry) => entry?.user === note?.user?.id && (entry?.t || 0) * 1000 > cutoff,
        )
      ) {
        throw new Error(
          'refused: reacted to this user within 45m (or force=true)',
        );
      }
    }
  }

  async function checkReaction(note, reaction, { force = false, signal } = {}) {
    return withSocialLock(async () => {
      const value = await readLedgerRaw();
      return checkReactionUnlocked(note, reaction, { force, ledgerValue: value, signal });
    });
  }

  async function note(args = {}, { signal } = {}) {
    const {
      text,
      cw,
      visibility = 'public',
      reply,
      renote,
      localOnly = false,
      force = false,
      to = [],
      file = [],
    } = args;
    const fileEntries = Array.isArray(file) ? file : [];
    const preparedFiles = fileEntries.map(prepareFileEntry);
    await withSocialLock(async () => {
      const value = await readLedgerRaw();
      const reservationCutoff = now() - REPLY_RESERVATION_TTL_MS;
      value.reply_reservations = value.reply_reservations.filter(
        (entry) => entry?.note_id && (entry?.t || 0) * 1000 > reservationCutoff,
      );
      if (reply && !force) {
        if (value.replied.includes(reply)) {
          throw new Error(
            `refused: already replied to ${reply} (duplicate webhook?); use force=true to reply again`,
          );
        }
        if (value.reply_reservations.some((entry) => entry?.note_id === reply)) {
          throw new Error(`refused: reply to ${reply} is already in progress`);
        }
        value.reply_reservations.push({ note_id: reply, t: now() / 1000 });
      }
      await writeLedgerRaw(value);
    });
    const params = { visibility };
    if (text !== undefined && text !== null) params.text = text;
    if (cw) params.cw = cw;
    let replyAcct = null;
    let posted = false;
    let createdId = null;
    try {
      if (reply) {
        params.replyId = reply;
        const target = await api('notes/show', { noteId: reply }, { signal });
        const user = target?.user;
        if (!user) throw new Error('reply target note has no user');
        if (!force && !isMaster(user) && !(await isMutual(user.id, { signal }))) {
          throw new Error('refused: reply target is not a mutual follow (use force=true to override)');
        }
        const self = await me({ signal });
        if (user.username !== self?.username) {
          const acct = `@${user.username}${user.host ? `@${user.host}` : ''}`;
          replyAcct = acct;
          if (params.text !== undefined && !params.text.startsWith(acct)) {
            params.text = `${acct} ${params.text}`;
          }
        }
        params.visibility = clampVisibility(visibility, target.visibility);
        if (
          params.visibility === 'specified' &&
          (!Array.isArray(to) || to.length === 0) &&
          Array.isArray(target.visibleUserIds)
        ) {
          params.visibleUserIds = [...target.visibleUserIds];
        }
      }
      if (renote) params.renoteId = renote;
      if (countMentions(params.text) > MAX_MENTIONS) {
        throw new Error(`refused: too many mentions (max ${MAX_MENTIONS})`);
      }
      assertNoSecret(params.text, params.cw);
      if (preparedFiles.length > 0) {
        params.fileIds = await Promise.all(
          preparedFiles.map(async (entry) => {
            if (!entry.isPath) return entry.id;
            const uploaded = await upload(entry.path, { signal });
            if (!uploaded?.id) throw new Error('upload returned no file id');
            return uploaded.id;
          }),
        );
      }
      if (Array.isArray(to) && to.length > 0) {
        params.visibleUserIds = await Promise.all(
          to.map(async (acct) => (await resolveUser(acct, { signal }))?.id),
        );
      }
      if (localOnly) params.localOnly = true;
      const response = await api('notes/create', params, { signal });
      posted = true;
      const created = response?.createdNote;
      if (!created?.id) throw new Error('notes/create returned no createdNote');
      createdId = created.id;
    } catch (error) {
      if (!posted) {
        await withSocialLock(async () => {
          const value = await readLedgerRaw();
          value.reply_reservations = value.reply_reservations.filter(
            (entry) => entry?.note_id !== reply,
          );
          await writeLedgerRaw(value);
        }).catch(() => {});
      }
      throw error;
    }
    await withSocialLock(async () => {
      const value = await readLedgerRaw();
      value.reply_reservations = value.reply_reservations.filter(
        (entry) => entry?.note_id !== reply,
      );
      if (reply) {
        value.replied = [...value.replied, reply].slice(-1000);
        if (replyAcct && replyAcct !== settings.masterAccount) {
          value.pending_replies = [
            ...value.pending_replies,
            {
              note_id: createdId,
              acct: replyAcct,
              t: now() / 1000,
              resolved: false,
            },
          ].slice(-200);
        }
      }
      await writeLedgerRaw(value);
    });
    return {
      id: createdId,
      url: `${settings.host}/notes/${createdId}`,
      ...(replyAcct ? { replyAcct } : {}),
    };
  }

  async function react(noteId, reaction, { force = false, keepAck = false, signal } = {}) {
    return withSocialLock(async () => {
      const target = await api('notes/show', { noteId }, { signal });
      const value = await readLedgerRaw();
      await checkReactionUnlocked(target, reaction, {
        force,
        ledgerValue: value,
        signal,
      });
      const mine =
        target?.myReactions ?? (target?.myReaction ? [target.myReaction] : []);
      if (!keepAck && reaction !== '👀' && mine.includes('👀')) {
        await api('notes/reactions/delete', { noteId, reaction: '👀' }, { signal });
      }
      await api('notes/reactions/create', { noteId, reaction }, { signal });
      value.reactions = [
        ...value.reactions,
        {
          t: now() / 1000,
          emoji: reaction,
          user: target?.user?.id,
          note: noteId,
        },
      ].slice(-200);
      await writeLedgerRaw(value);
      return { ok: true, noteId, reaction };
    });
  }

  async function unreact(noteId, reaction, { signal } = {}) {
    const params = { noteId };
    if (reaction) params.reaction = reaction;
    await api('notes/reactions/delete', params, { signal });
    return { ok: true, noteId, ...(reaction ? { reaction } : {}) };
  }

  async function ack(noteId, reaction = '👀', { force = false, signal } = {}) {
    const target = await api('notes/show', { noteId }, { signal });
    if (!force && !isMaster(target?.user) && !(await isMutual(target?.user?.id, { signal }))) {
      throw new Error('refused: sender is not a mutual follow (use force=true to override)');
    }
    await api('notes/reactions/create', { noteId, reaction }, { signal });
    return { ok: true, noteId, reaction };
  }

  async function notifs({ limit = 20, signal } = {}) {
    return api('i/notifications', { limit }, { signal });
  }

  async function thread({ noteId, limit = 30, maxAncestors = MAX_ANCESTORS, signal } = {}) {
    const [target, children] = await Promise.all([
      api('notes/show', { noteId }, { signal }),
      api('notes/children', { noteId, limit }, { signal }),
    ]);
    const ancestors = [];
    const seen = new Set([noteId]);
    let current = target?.replyId;
    for (let index = 0; index < Number(maxAncestors) && current; index += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      try {
        const parent = await api('notes/show', { noteId: current }, { signal });
        if (!parent) break;
        ancestors.unshift(parent);
        current = parent.replyId;
      } catch (error) {
        if (!(error instanceof MisskeyApiError)) throw error;
        break;
      }
    }
    return { note: target, ancestors, children };
  }

  async function timeline({ limit = 20, signal } = {}) {
    return api('notes/timeline', { limit }, { signal });
  }

  async function user({ acct, limit = 10, signal } = {}) {
    const target = await resolveUser(acct, { signal });
    const notes = await api('users/notes', { userId: target?.id, limit }, { signal });
    return { user: target, notes };
  }

  async function relation({ target, signal } = {}) {
    const userId = String(target || '').startsWith('@')
      ? (await resolveUser(target, { signal }))?.id
      : target;
    if (!userId) throw new Error('target is required');
    const value = await api('users/relation', { userId }, { signal });
    const rel = Array.isArray(value) ? value[0] : value;
    return {
      id: rel?.id ?? userId,
      isFollowing: Boolean(rel?.isFollowing),
      isFollowed: Boolean(rel?.isFollowed),
      isMutual: Boolean(rel?.isFollowing) && Boolean(rel?.isFollowed),
    };
  }

  async function follow(acct, { force = false, signal } = {}) {
    if (!force) {
      throw new Error(
        'refused: autonomous follows are disabled; inspect the follower and ask the owner for permission, then use force=true only after explicit approval',
      );
    }
    const target = await resolveUser(acct, { signal });
    if (!target?.id) throw new Error('follow target not found');
    const relation = await api('users/relation', { userId: target.id }, { signal });
    const rel = Array.isArray(relation) ? relation[0] : relation;
    if (rel?.isFollowing) throw new Error('refused: already following');
    const reservation = await withSocialLock(async () => {
      const value = await readLedgerRaw();
      const day = jstDay(now());
      const followsToday = value.follows.filter(
        (entry) => entry?.t && jstDay(entry.t * 1000) === day,
      ).length;
      value.follows = [
        ...value.follows,
        { acct, t: now() / 1000, pending: true },
      ];
      await writeLedgerRaw(value);
      return { day, followsToday };
    });
    try {
      await api('following/create', { userId: target.id }, { signal });
    } catch (error) {
      await withSocialLock(async () => {
        const value = await readLedgerRaw();
        value.follows = value.follows.filter(
          (entry) => !(entry?.acct === acct && entry?.pending === true),
        );
        await writeLedgerRaw(value);
      }).catch(() => {});
      throw error;
    }
    await withSocialLock(async () => {
      const value = await readLedgerRaw();
      for (const entry of value.follows) {
        if (entry?.acct === acct && entry?.pending === true) entry.pending = false;
      }
      await writeLedgerRaw(value);
    });
    return { ok: true, user: acct, follows_today: reservation.followsToday + 1 };
  }

  async function unfollow(acct, { signal } = {}) {
    const target = await resolveUser(acct, { signal });
    await api('following/delete', { userId: target?.id }, { signal });
    return { ok: true, user: acct };
  }

  async function searchEmoji(
    { query = [], category, random, limit = 40, nsfw = false, refresh = false, signal } = {},
  ) {
    const all = await emojis({ refresh, signal });
    let matches = all.filter((entry) => nsfw || !isNsfwEmoji(entry));
    if (category) {
      const needle = String(category).toLowerCase();
      matches = matches.filter((entry) =>
        String(entry?.category || '').toLowerCase().includes(needle),
      );
    }
    const queries = (Array.isArray(query) ? query : [query])
      .filter((entry) => typeof entry === 'string' && entry !== '')
      .map((entry) => entry.toLowerCase());
    matches = matches.filter((entry) =>
      queries.every((needle) => emojiHaystack(entry).includes(needle)),
    );
    if (random) {
      const copy = [...matches];
      for (let index = copy.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(Math.random() * (index + 1));
        [copy[index], copy[swap]] = [copy[swap], copy[index]];
      }
      matches = copy.slice(0, Math.min(Number(random), copy.length));
    }
    return {
      total: matches.length,
      matches: matches.slice(0, Number(limit)),
    };
  }

  return {
    settings,
    maintenanceMode: settings.maintenanceMode,
    api,
    upload,
    emojis,
    isMaster,
    isMutual,
    resolveUser,
    me,
    ledger,
    saveLedger,
    bumpAffinity,
    checkPendingReplies,
    checkReaction,
    note,
    react,
    unreact,
    ack,
    notifs,
    thread,
    timeline,
    user,
    relation,
    follow,
    unfollow,
    searchEmoji,
  };
}
