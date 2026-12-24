/**
 * Model-facing tools for the mugi Misskey account.
 *
 * Each tool is intentionally small and maps to one social operation. The
 * plugin's client owns validation and state updates so the model does not need
 * to shell out to mk.py.
 */

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

function text(value) {
  return JSON.stringify(value, null, 2);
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
  const notifs = defineTool({
    name: 'mugi_notifs',
    description:
      'Read Misskey notifications as raw JSON. Use this to catch up on unprocessed mentions, replies, quotes, reactions and follows. The runtime preflight items identify the triggering note.',
    parameters: {
      limit: {
        type: 'number',
        description: 'Maximum notifications to return (default 20).',
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await client.notifs({ limit: args.limit ?? 20, signal: exec?.signal }));
    },
  });

  const thread = defineTool({
    name: 'mugi_thread',
    description:
      'Read one Misskey note and its direct replies (notes/show and notes/children). Use before replying to merge follow-ups from the same thread into one reply.',
    parameters: {
      note_id: { type: 'string', required: true, description: 'Note ID to inspect.' },
      limit: { type: 'number', description: 'Maximum direct replies (default 30).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.thread({
          noteId: args.note_id,
          limit: args.limit ?? 30,
          signal: exec?.signal,
        }),
      );
    },
  });

  const note = defineTool({
    name: 'mugi_note',
    description:
      'Post a Misskey note or reply. For replies, adds the @mention automatically, refuses a second reply to the same note unless force=true, and refuses non-mutual targets unless force=true. Records the reply in ledger.json.',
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

  const react = defineTool({
    name: 'mugi_react',
    description:
      "Add a reaction to a note. Replaces the runtime's 👀 ACK unless keep_ack=true. Refuses unknown, sensitive or role-restricted emoji; refuses recently used or cooldown-blocked reactions unless force=true. Records the reaction in ledger.json.",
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

  const unreact = defineTool({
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

  const emoji = defineTool({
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

  const timeline = defineTool({
    name: 'mugi_tl',
    description:
      'Read the home timeline as raw JSON. Only the home timeline is allowed; local, hybrid and global timelines are refused.',
    parameters: {
      limit: { type: 'number', description: 'Maximum notes to return (default 20).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await client.timeline({ limit: args.limit ?? 20, signal: exec?.signal }));
    },
  });

  const relation = defineTool({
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

  const follow = defineTool({
    name: 'mugi_follow',
    description:
      'Follow an account. Use only after the owner explicitly approves the follow-back.',
    parameters: {
      acct: { type: 'string', required: true, description: '@user@host or @user.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(await client.follow(args.acct, { signal: exec?.signal }));
    },
  });

  const unfollow = defineTool({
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

  const user = defineTool({
    name: 'mugi_user',
    description: 'Read a user profile and their recent notes as raw JSON.',
    parameters: {
      acct: { type: 'string', required: true, description: '@user@host or @user.' },
      limit: { type: 'number', description: 'Maximum notes to return (default 10).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.user({
          acct: args.acct,
          limit: args.limit ?? 10,
          signal: exec?.signal,
        }),
      );
    },
  });

  const affinity = defineTool({
    name: 'mugi_aff',
    description:
      'Read or adjust a user affinity score in affinity.json. With no delta or set_score, returns the current entry. Positive deltas resolve pending replies.',
    parameters: {
      acct: { type: 'string', required: true, description: 'Account key, e.g. @user@host.' },
      delta: { type: 'number', description: 'Score change, clamped to -100..100.' },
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

  const checkReplies = defineTool({
    name: 'mugi_check_replies',
    description:
      'Check outgoing replies older than the given hours for no reaction or reply; applies the -2 affinity penalty and resolves the ledger entries.',
    parameters: {
      hours: { type: 'number', description: 'Age threshold in hours (default 24).' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return text(
        await client.checkPendingReplies({
          hours: args.hours ?? 24,
          signal: exec?.signal,
        }),
      );
    },
  });

  const api = defineTool({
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

  return [notifs, thread, note, react, unreact, emoji, timeline, relation, follow, unfollow, user, affinity, checkReplies, api];
}
