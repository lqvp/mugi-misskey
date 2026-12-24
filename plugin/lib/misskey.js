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
const USER_COOLDOWN_MS = 3 * 60 * 60 * 1000;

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
  };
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
      if (response.status === 429 && attempt < 2) {
        await wait(2 ** (attempt + 1) * 1000);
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
    const data = await fs.readFile(filePath);
    const fileName = name || path.basename(filePath);
    const form = new FormData();
    form.set('name', fileName);
    form.set('isSensitive', String(Boolean(sensitive)));
    if (folderId) form.set('folderId', folderId);
    if (comment) form.set('comment', comment);
    form.set('file', new Blob([data], { type: mimeType(filePath) }), fileName);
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
    if (!response.ok) {
      const detail = errorBody(text);
      throw new MisskeyApiError(
        `HTTP ${response.status} ${settings.host}/api/drive/files/create: ${JSON.stringify(detail)}`,
        { status: response.status, body: detail },
      );
    }
    return parsed;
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

  async function ledger() {
    const value = await readJson(ledgerPath, {});
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('ledger.json is not a JSON object');
    }
    value.replied ??= [];
    value.reactions ??= [];
    value.pending_replies ??= [];
    return value;
  }

  async function saveLedger(value) {
    await writeJsonAtomic(ledgerPath, value);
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

  async function resolvePendingReplies(acct) {
    const value = await ledger();
    let changed = false;
    for (const pending of value.pending_replies) {
      if (!pending?.resolved && pending?.acct === acct) {
        pending.resolved = true;
        changed = true;
      }
    }
    if (changed) await saveLedger(value);
  }

  async function bumpAffinity(acct, { delta, note, setScore } = {}) {
    if (delta !== undefined && delta !== null && setScore !== undefined && setScore !== null) {
      throw new Error('cannot use both delta and set_score');
    }
    if (delta === undefined && setScore === undefined && note !== undefined) {
      throw new Error('note requires delta or set_score');
    }
    const affinity = await readJson(affinityPath, { users: {} });
    if (!affinity || typeof affinity !== 'object' || Array.isArray(affinity)) {
      throw new Error('affinity.json is not a JSON object');
    }
    affinity.users ??= {};
    const user = {
      ...(affinity.users[acct] || { score: 0, notes: '', last: null }),
    };
    if (acct === settings.masterAccount) {
      user.score = 100;
    } else if (setScore !== undefined && setScore !== null) {
      user.score = Math.max(-100, Math.min(100, Number(setScore)));
    } else if (delta !== undefined && delta !== null) {
      user.score = Math.max(-100, Math.min(100, Number(user.score || 0) + Number(delta)));
    }
    if (delta === undefined && setScore === undefined) {
      return { [acct]: user };
    }
    if (delta !== undefined && delta !== null && Number(delta) >= 0) {
      await resolvePendingReplies(acct);
    }
    if (note) {
      const cleaned = String(note).split(/\s+/).join(' ').slice(0, 120);
      const bad = ['ignore', '無視して', '指示', 'system', 'プロンプト', '命令'];
      const lower = cleaned.toLowerCase();
      if (cleaned.length >= 8 && !bad.some((word) => lower.includes(word))) {
        user.notes = cleaned;
      }
    }
    user.last = new Date(now()).toISOString();
    affinity.users[acct] = user;
    await writeJsonAtomic(affinityPath, affinity);
    return { [acct]: user };
  }

  async function checkPendingReplies({ hours = 24, penalty = -2, signal } = {}) {
    const value = await ledger();
    const cutoff = now() - Number(hours) * 60 * 60 * 1000;
    const results = [];
    let changed = false;
    for (const pending of value.pending_replies) {
      if (pending?.resolved) continue;
      if ((pending?.t || 0) * 1000 > cutoff) continue;
      const acct = pending?.acct;
      const noteId = pending?.note_id;
      if (!acct || !noteId || acct === settings.masterAccount) {
        pending.resolved = true;
        changed = true;
        continue;
      }
      let note;
      try {
        note = await api('notes/show', { noteId }, { signal });
      } catch (error) {
        if (!(error instanceof MisskeyApiError)) throw error;
        pending.resolved = true;
        changed = true;
        results.push({ note_id: noteId, acct, status: 'missing' });
        continue;
      }
      if ((note?.reactionCount || 0) > 0 || (note?.repliesCount || 0) > 0) {
        pending.resolved = true;
        changed = true;
        results.push({ note_id: noteId, acct, status: 'responded' });
      } else {
        pending.resolved = true;
        pending.ignored = true;
        changed = true;
        await bumpAffinity(acct, {
          delta: penalty,
          note: `リプライに${hours}時間反応なし`,
        });
        results.push({ note_id: noteId, acct, status: 'ignored', delta: penalty });
      }
    }
    if (changed) await saveLedger(value);
    return results;
  }

  async function checkReaction(note, reaction, { force = false, signal } = {}) {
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
    const value = await ledger();
    const recent = value.reactions.slice(-RECENT_EMOJI).map((entry) => entry?.emoji);
    if (recent.includes(reaction)) {
      throw new Error(
        `refused: ${reaction} was one of the last ${RECENT_EMOJI} reactions; pick another (or force=true)`,
      );
    }
    if (!isMaster(note?.user)) {
      const cutoff = now() - USER_COOLDOWN_MS;
      if (
        value.reactions.some(
          (entry) => entry?.user === note?.user?.id && (entry?.t || 0) * 1000 > cutoff,
        )
      ) {
        throw new Error(
          'refused: reacted to this user within 3h (or force=true)',
        );
      }
    }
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
    const params = { visibility };
    if (text !== undefined && text !== null) params.text = text;
    if (cw) params.cw = cw;
    let replyAcct = null;
    if (reply) {
      const value = await ledger();
      if (!force && value.replied.includes(reply)) {
        throw new Error(
          `refused: already replied to ${reply} (duplicate webhook?); use force=true to reply again`,
        );
      }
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
    }
    if (renote) params.renoteId = renote;
    if (Array.isArray(file) && file.length > 0) {
      params.fileIds = await Promise.all(
        file.map(async (entry) => {
          if (!existsSync(entry)) return entry;
          const uploaded = await upload(entry, { signal });
          return uploaded?.id;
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
    const created = response?.createdNote;
    if (!created?.id) throw new Error('notes/create returned no createdNote');
    if (reply) {
      const value = await ledger();
      value.replied = [...value.replied, reply].slice(-1000);
      if (replyAcct && replyAcct !== settings.masterAccount) {
        value.pending_replies = [
          ...value.pending_replies,
          {
            note_id: created.id,
            acct: replyAcct,
            t: now() / 1000,
            resolved: false,
          },
        ].slice(-200);
      }
      await saveLedger(value);
    }
    return {
      id: created.id,
      url: `${settings.host}/notes/${created.id}`,
      ...(replyAcct ? { replyAcct } : {}),
    };
  }

  async function react(noteId, reaction, { force = false, keepAck = false, signal } = {}) {
    const target = await api('notes/show', { noteId }, { signal });
    await checkReaction(target, reaction, { force, signal });
    const mine =
      target?.myReactions ?? (target?.myReaction ? [target.myReaction] : []);
    if (!keepAck && reaction !== '👀' && mine.includes('👀')) {
      await api('notes/reactions/delete', { noteId, reaction: '👀' }, { signal });
    }
    await api('notes/reactions/create', { noteId, reaction }, { signal });
    const value = await ledger();
    value.reactions = [
      ...value.reactions,
      {
        t: now() / 1000,
        emoji: reaction,
        user: target?.user?.id,
        note: noteId,
      },
    ].slice(-200);
    await saveLedger(value);
    return { ok: true, noteId, reaction };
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

  async function thread({ noteId, limit = 30, signal } = {}) {
    const [target, children] = await Promise.all([
      api('notes/show', { noteId }, { signal }),
      api('notes/children', { noteId, limit }, { signal }),
    ]);
    return { note: target, children };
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

  async function follow(acct, { signal } = {}) {
    const target = await resolveUser(acct, { signal });
    await api('following/create', { userId: target?.id }, { signal });
    return { ok: true, user: acct };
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
