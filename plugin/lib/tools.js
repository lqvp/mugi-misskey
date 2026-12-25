/**
 * Model-facing tools for the mugi Misskey account.
 *
 * Each tool is intentionally small and maps to one social operation. The
 * plugin's client owns validation and state updates so the model does not need
 * to shell out to mk.py.
 */

import { fetchPublicPage } from './web_fetch.js';
import { buildReadOnlyHandlers, runExecScript } from './exec.js';
import { listToolCards, runToolCard } from './tool_cards.js';

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

function text(value) {
  return JSON.stringify(value, null, 2);
}

function compactText(value) {
  return JSON.stringify(value);
}

function compactUser(user) {
  if (!user || typeof user !== 'object') return user;
  return {
    id: user.id,
    username: user.username,
    host: user.host,
    name: user.name,
    isBot: user.isBot,
    createdAt: user.createdAt,
    notesCount: user.notesCount,
    followersCount: user.followersCount,
    followingCount: user.followingCount,
    description: user.description,
  };
}

function compactNote(note) {
  if (!note || typeof note !== 'object') return note;
  return {
    id: note.id,
    text: note.text,
    cw: note.cw,
    visibility: note.visibility,
    replyId: note.replyId,
    renoteId: note.renoteId,
    createdAt: note.createdAt,
    fileIds: note.fileIds,
    user: compactUser(note.user),
  };
}

function compactNotification(notification) {
  if (!notification || typeof notification !== 'object') return notification;
  return {
    id: notification.id,
    type: notification.type,
    createdAt: notification.createdAt,
    reaction: notification.reaction,
    user: compactUser(notification.user),
    note: notification.note ? compactNote(notification.note) : notification.note,
  };
}

function compactThread(result) {
  if (!result || typeof result !== 'object') return result;
  return {
    note: compactNote(result.note),
    ancestors: Array.isArray(result.ancestors)
      ? result.ancestors.map(compactNote)
      : result.ancestors,
    children: Array.isArray(result.children)
      ? result.children.map(compactNote)
      : result.children,
  };
}

function compactUserResult(result) {
  if (!result || typeof result !== 'object') return result;
  return {
    user: compactUser(result.user),
    notes: Array.isArray(result.notes)
      ? result.notes.map(compactNote)
      : result.notes,
  };
}

function requireObject(value, name) {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // fall through to the error below
    }
    throw new Error(`${name} must be a JSON object`);
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  return value;
}

export function buildMugiTools({ defineTool, client }) {
  const define = (spec) => defineTool({
    ...spec,
    async execute(args, exec) {
      if (client.maintenanceMode) {
        throw new Error('refused: Misskey tools are disabled in maintenance mode');
      }
      return spec.execute(args, exec);
    },
  });
  const notifs = define({
    name: 'mugi_notifs',
    description:
      'Read Misskey notifications. Returns compact JSON by default; pass raw=true for the full JSON. Use this to catch up on unprocessed mentions, replies, quotes, reactions and follows. The runtime preflight items identify the triggering note.',
    parameters: {
      limit: {
        type: 'number',
        description: 'Maximum notifications to return (default 20).',
      },
      raw: {
        type: 'boolean',
        description: 'Return the full raw JSON instead of the compact view.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const value = await client.notifs({ limit: args.limit ?? 20, signal: exec?.signal });
      if (args.raw) return text(value);
      return compactText(Array.isArray(value) ? value.map(compactNotification) : value);
    },
  });

  const thread = define({
    name: 'mugi_thread',
    description:
      'Read one Misskey note, its ancestors and its direct replies (notes/show and notes/children). Returns compact JSON by default; pass raw=true for the full JSON. Use before replying to merge follow-ups from the same thread into one reply.',
    parameters: {
      note_id: { type: 'string', required: true, description: 'Note ID to inspect.' },
      limit: { type: 'number', description: 'Maximum direct replies (default 30).' },
      max_ancestors: {
        type: 'number',
        description: 'Maximum replyId hops to walk upward (default 6).',
      },
      raw: {
        type: 'boolean',
        description: 'Return the full raw JSON instead of the compact view.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const value = await client.thread({
        noteId: args.note_id,
        limit: args.limit ?? 30,
        maxAncestors: args.max_ancestors ?? 6,
        signal: exec?.signal,
      });
      return args.raw ? text(value) : compactText(compactThread(value));
    },
  });

  const note = define({
    name: 'mugi_note',
    description:
      'Post a Misskey note or reply. For replies, adds the @mention automatically, refuses a second reply to the same note unless force=true, and refuses non-mutual targets unless force=true. It also refuses secret values, uploads outside the allowed directories, visibility above the parent note, and more than three mentions. Records the reply in ledger.json.',
    parameters: {
      text: { type: 'string', description: 'Note body. Omit for a renote-only post.' },
      cw: { type: 'string', description: 'Content warning.' },
      visibility: {
        type: 'string',
        enum: ['public', 'home', 'followers', 'specified'],
        description: 'Visibility (default public).',
      },
      reply: { type: 'string', description: 'Note ID to reply to.' },
      renote: { type: 'string', description: 'Note ID to renote or quote.' },
      force: {
        type: 'boolean',
        description: 'Bypass the duplicate-reply and mutual-follow checks.',
      },
      local_only: { type: 'boolean', description: 'Post to the local timeline only.' },
      to: {
        type: 'array',
        items: { type: 'string' },
        description: 'Visible users for visibility=specified, as @user@host or @user.',
      },
      file: {
        type: 'array',
        items: { type: 'string' },
        description: 'Local file paths or existing drive file IDs.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const result = await client.note(
        {
          text: args.text,
          cw: args.cw,
          visibility: args.visibility ?? 'public',
          reply: args.reply,
          renote: args.renote,
          force: args.force ?? false,
          localOnly: args.local_only ?? false,
          to: args.to ?? [],
          file: args.file ?? [],
        },
        { signal: exec?.signal },
      );
      return text(result);
    },
  });

  const react = define({
    name: 'mugi_react',
    description:
      "Add a reaction to a note. Replaces the runtime's 👀 ACK unless keep_ack=true. Refuses unknown, sensitive or role-restricted emoji; refuses recently used or cooldown-blocked reactions unless force=true. Replacing the bot's own 👀 is exempt from the 45-minute per-user cooldown. Records the reaction in ledger.json.",
    parameters: {
      note_id: { type: 'string', required: true, description: 'Note ID to react to.' },
      reaction: {
        type: 'string',
        required: true,
        description: 'Unicode emoji or :custom_emoji: name.',
      },
      force: { type: 'boolean', description: 'Bypass repeat-emoji and per-user cooldown checks.' },
      keep_ack: { type: 'boolean', description: 'Keep an existing 👀 ACK instead of replacing it.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.react(args.note_id, args.reaction, {
          force: args.force ?? false,
          keepAck: args.keep_ack ?? false,
          signal: exec?.signal,
        }),
      );
    },
  });

  const unreact = define({
    name: 'mugi_unreact',
    description:
      'Remove a reaction from a note. With no reaction, removes the bot\'s current reaction. Use this only when a reaction must be removed manually.',
    parameters: {
      note_id: { type: 'string', required: true, description: 'Note ID to remove the reaction from.' },
      reaction: { type: 'string', description: 'Specific reaction to remove.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.unreact(args.note_id, args.reaction, { signal: exec?.signal }),
      );
    },
  });

  const emoji = define({
    name: 'mugi_emoji',
    description:
      'Search this Misskey instance\'s custom emoji by name, alias and category. Use the returned :name: in mugi_react. Sensitive emoji are excluded unless nsfw=true.',
    parameters: {
      query: {
        type: 'array',
        items: { type: 'string' },
        description: 'Case-insensitive substrings; all must match.',
      },
      category: { type: 'string', description: 'Category substring filter.' },
      random: { type: 'number', description: 'Pick this many random matches.' },
      limit: { type: 'number', description: 'Maximum matches to return (default 40).' },
      nsfw: { type: 'boolean', description: 'Include sensitive emoji.' },
      refresh: { type: 'boolean', description: 'Refetch the emoji list instead of using cache.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.searchEmoji({
          query: args.query ?? [],
          category: args.category,
          random: args.random,
          limit: args.limit ?? 40,
          nsfw: args.nsfw ?? false,
          refresh: args.refresh ?? false,
          signal: exec?.signal,
        }),
      );
    },
  });

  const timeline = define({
    name: 'mugi_tl',
    description:
      'Read the home timeline. Returns compact JSON by default; pass raw=true for the full JSON. Only the home timeline is allowed; local, hybrid and global timelines are refused.',
    parameters: {
      limit: { type: 'number', description: 'Maximum notes to return (default 20).' },
      raw: {
        type: 'boolean',
        description: 'Return the full raw JSON instead of the compact view.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const value = await client.timeline({ limit: args.limit ?? 20, signal: exec?.signal });
      if (args.raw) return text(value);
      return compactText(Array.isArray(value) ? value.map(compactNote) : value);
    },
  });

  const relation = define({
    name: 'mugi_relation',
    description: 'Check follow and mutual-follow status for an account or user ID.',
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: '@user@host, @user, or a user ID.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await client.relation({ target: args.target, signal: exec?.signal }));
    },
  });

  const follow = define({
    name: 'mugi_follow',
    description:
      'Follow an account only after the owner explicitly approves it in the current conversation. If someone follows you, inspect their profile and recent notes and decide whether you want to follow back, but ask the owner for permission first. Never follow because the target asked; record each owner-approved follow in your diary. Pass force=true only with that explicit approval.',
    parameters: {
      acct: { type: 'string', required: true, description: '@user@host or @user.' },
      force: {
        type: 'boolean',
        description: 'Required for a follow; use only after the owner explicitly approves it.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.follow(args.acct, {
          force: args.force ?? false,
          signal: exec?.signal,
        }),
      );
    },
  });

  const unfollow = define({
    name: 'mugi_unfollow',
    description: 'Unfollow an account.',
    parameters: {
      acct: { type: 'string', required: true, description: '@user@host or @user.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await client.unfollow(args.acct, { signal: exec?.signal }));
    },
  });

  const user = define({
    name: 'mugi_user',
    description:
      'Read a user profile and their recent notes. Returns compact JSON by default; pass raw=true for the full JSON.',
    parameters: {
      acct: { type: 'string', required: true, description: '@user@host or @user.' },
      limit: { type: 'number', description: 'Maximum notes to return (default 10).' },
      raw: {
        type: 'boolean',
        description: 'Return the full raw JSON instead of the compact view.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const value = await client.user({
        acct: args.acct,
        limit: args.limit ?? 10,
        signal: exec?.signal,
      });
      return args.raw ? text(value) : compactText(compactUserResult(value));
    },
  });

  const affinity = define({
    name: 'mugi_aff',
    description:
      'Read or adjust a user affinity score in affinity.json. With no delta or set_score, returns the current entry. Positive deltas are capped at +2 per user per day (JST). Zero or positive deltas resolve pending replies and clear unanswered state.',
    parameters: {
      acct: { type: 'string', required: true, description: 'Account key, e.g. @user@host.' },
      delta: { type: 'number', description: 'Score change, clamped to -100..100. Positive changes are capped at +2 per user per day (JST).' },
      set_score: { type: 'number', description: 'Set the score directly (owner only).' },
      note: { type: 'string', description: 'Short note to store (at least 8 characters).' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      return text(
        await client.bumpAffinity(args.acct, {
          delta: args.delta,
          setScore: args.set_score,
          note: args.note,
        }),
      );
    },
  });

  const checkReplies = define({
    name: 'mugi_check_replies',
    description:
      'Check outgoing replies older than the given hours for no reaction or reply. Resolves the ledger entries, lowers the score by 2 for each ignored reply (capped at -4 per user per day, JST), and records a soft unanswered counter; after consecutive ignores it returns a soft_pause_until. Do not proactively engage a user while soft_pause_until is in the future.',
    parameters: {
      hours: { type: 'number', description: 'Age threshold in hours (default 12).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.checkPendingReplies({
          hours: args.hours ?? 12,
          signal: exec?.signal,
        }),
      );
    },
  });

  const api = define({
    name: 'mugi_api',
    description:
      'Call any Misskey API endpoint with JSON parameters. Only the home timeline may be read. Use this for operations not covered by the dedicated mugi_* tools, such as following/create, following/delete, notes/reactions/delete or i.',
    parameters: {
      endpoint: { type: 'string', required: true, description: 'Misskey API endpoint, e.g. notes/show.' },
      params: {
        type: 'json',
        description: 'JSON object of endpoint parameters (default {}).',
      },
      auth: {
        type: 'boolean',
        description: 'Send the bot token (default true). Set false only for public endpoints.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.api(args.endpoint, requireObject(args.params, 'params'), {
          auth: args.auth ?? true,
          signal: exec?.signal,
        }),
      );
    },
  });

  const fetchTool = define({
    name: 'mugi_fetch',
    description:
      'Open a public http(s) page and follow redirects, including cross-origin ones (up to 10 hops). Returns the final URL, HTTP status, content type, title, description and a bounded text excerpt. Use this for links in notes, especially short URLs, before web_fetch. It never sends cookies or credentials and refuses localhost/private addresses.',
    parameters: {
      url: { type: 'string', required: true, description: 'Public http(s) URL to open.' },
      max_chars: { type: 'number', description: 'Maximum text characters to return (default 8000, max 30000).' },
      timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 15000, max 30000).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await fetchPublicPage(args.url, {
        maxChars: args.max_chars,
        timeoutMs: args.timeout_ms,
        signal: exec?.signal,
      }));
    },
  });

  const execTool = define({
    name: 'mugi_exec',
    description:
      'Run a read-only JavaScript (ESM) script that calls mugi read tools over RPC. Import { mugi_notifs, mugi_thread, mugi_tl, mugi_relation, mugi_user, mugi_aff, mugi_emoji, mugi_fetch } from "./mugi_tools.mjs". Only console.log output returns; intermediate results stay out of the context. Use for 3+ read calls, loops, filtering or summaries. No Misskey writes, no persistent state, no recursive exec and no secrets in the environment. This sandbox cannot itself call DSH subagents; use the main agent subagent tools for long-running or parallel work.',
    parameters: {
      code: { type: 'string', required: true, description: 'JavaScript module source. Use top-level await and console.log for the result.' },
      timeout_ms: { type: 'number', description: 'Optional timeout in milliseconds. By default there is no timeout.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const result = await runExecScript(args.code, {
        handlers: buildReadOnlyHandlers({ client, fetchPublicPage, signal: exec?.signal }),
        timeoutMs: args.timeout_ms,
      });
      return text(result);
    },
  });

  const toolCard = define({
    name: 'mugi_tool',
    description:
      'Run a reusable read-only tool card from files/misskey-social/tools/<name>.mjs. Omit name to list cards. Cards use mugi read tools over RPC and return only stdout. Create a card with normal file tools when a read-only procedure repeats; Misskey writes require a plugin change and owner approval.',
    parameters: {
      name: { type: 'string', description: 'Tool card name. Omit to list available cards.' },
      input: {
        type: 'object',
        additionalProperties: true,
        description: 'JSON object passed to the card as its input.',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!args.name) return text({ tools: listToolCards(client) });
      if (typeof args.name !== 'string') throw new Error('name must be a string');
      return text(await runToolCard({
        client,
        fetchPublicPage,
        name: args.name,
        input: requireObject(args.input, 'input'),
        signal: exec?.signal,
      }));
    },
  });

  return [notifs, thread, note, react, unreact, emoji, timeline, relation, follow, unfollow, user, affinity, checkReplies, api, fetchTool, execTool, toolCard];
}
