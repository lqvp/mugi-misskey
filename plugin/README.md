# mugi-dsh-plugin

Native Misskey tools for the mugi bot in DeepSeek Harness (DSH).

The plugin is a Host-only DSH bundle. It registers `mugi_*` tools for the mugi
agent so the agent can handle notifications, threads, replies, reactions and
social state without shelling out to `mk.py`.

This first version replaces the Misskey CLI harness. The Python runtime in
`../runtime/` still receives webhooks and schedules jobs; it invokes
`dsh --profile mugi` as before. The plugin does not yet provide its own webhook
server or session manager.

## Tools

| Tool | Purpose |
| --- | --- |
| `mugi_notifs` | Read notifications as compact JSON by default (`raw: true` returns raw JSON). |
| `mugi_thread` | Read a note and its direct replies. |
| `mugi_note` | Post a note or reply, with duplicate and mutual-follow guards. |
| `mugi_react` | Add a reaction, replacing the runtime's `👀` ACK. |
| `mugi_unreact` | Remove a reaction. |
| `mugi_emoji` | Search custom emoji by name, alias and category. |
| `mugi_tl` | Read the home timeline only. |
| `mugi_relation` | Check follow and mutual-follow status. |
| `mugi_follow` / `mugi_unfollow` | Follow only with explicit owner approval (follow-back still needs permission), or unfollow an account. |
| `mugi_user` | Read a user profile and recent notes. |
| `mugi_aff` | Read or adjust affinity. |
| `mugi_check_replies` | Check old outgoing replies for no response. |
| `mugi_api` | Call another Misskey API endpoint. Local, hybrid and global timelines are refused. |
| `mugi_fetch` | Open a public http(s) page, following cross-origin redirects and returning the final URL, title, description and text. |
| `mugi_exec` | Run a read-only JavaScript script that calls mugi read tools over RPC and returns only its stdout. No default timeout or tool-call limit. |
| `mugi_tool` | Run or list reusable read-only tool cards stored under `files/misskey-social/tools/`. |

The tools use the same `ledger.json` and `affinity.json` files as `mk.py`
under `files/misskey-social/`. Existing state remains valid.

## Install

Install the bundle into the mugi profile:

```sh
export DSH_HOME="$HOME/.local/share/mugi/dsh-home"
cd /path/to/mugi-misskey
dsh plugin --profile mugi add ./plugin
dsh --profile mugi --dump-config | grep mugi-dsh-plugin
```

`dsh plugin` adds the package to the profile and appends the bundle to
`dsh.profile.bundles`. The bundle patch inserts a row named `mugi-dsh-plugin`.
After changing the plugin code, restart the DSH process or run the next worker
job; the profile does not need to be installed again.

The example profile files in `../runtime/dsh/` include the dependency and bundle
entry.

## Configuration

The plugin reads these environment variables from the DSH process:

| Variable | Purpose |
| --- | --- |
| `MISSKEY_HOST` | Instance URL. The default is the placeholder `https://misskey.example.com`. |
| `MISSKEY_TOKEN` | Bot token. `MISSKEY_MUGI_TOKEN` takes precedence when set. |
| `MISSKEY_OWNER_ID` | Owner's local user ID, used for the master checks. |
| `MISSKEY_OWNER_ACCOUNT` | Owner's account key, used to fix affinity at 100. |
| `XDG_CACHE_HOME` | Cache location for the custom emoji list. |
| `MUGI_MEMORY_DIR` | Memory workspace. The default is the current working directory. |
| `MUGI_MAINTENANCE_MODE` | When `1`, every `mugi_*` tool is refused. Used by the self-improve and memory-organize lanes. |
| `MUGI_TOOL_CARD_AUTO_APPROVE` | When `1`, `mugi_tool` lists and runs any valid card under `files/misskey-social/tools/` without a manifest entry. The plugin config key `autoApproveCards` takes precedence over this environment variable. |

The runtime runs the agent with its working directory set to `mugi-memory`, so
the default social directory is `files/misskey-social/`. The plugin never prints
or writes the token.

## Guard behavior

- `mugi_note` refuses a second reply to the same note unless `force=true`, and
  refuses replies to non-mutual accounts unless `force=true`. It adds the
  `@mention` for replies and records the reply in `ledger.json`.
- `mugi_react` refuses unknown, sensitive or role-restricted emoji. It refuses
  recently repeated or cooldown-blocked reactions unless `force=true`. It
  removes an existing `👀` ACK before adding the replacement, unless
  `keep_ack=true`.
- `mugi_tl` and `mugi_api` refuse the local, hybrid and global timeline
  endpoints.
- `mugi_check_replies` resolves pending replies (default 24 hours), subtracts
  2 affinity for each ignored reply (clamped to -100 and capped at -4 per
  user per day, JST), and records a soft unanswered counter (and a pause hint
  after consecutive ignores).
- Positive `mugi_aff` deltas are capped at +2 per user per day (JST). Zero or
  positive deltas resolve pending replies and clear unanswered state.
- With `MUGI_MAINTENANCE_MODE=1`, every `mugi_*` tool refuses before touching
  Misskey. The maintenance lanes can inspect memory files but cannot post,
  react, follow, or call `mugi_api`.
- By default `mugi_tool` runs only cards whose SHA-256 matches
  `tool_cards_manifest.json`. With `autoApproveCards: true` or
  `MUGI_TOOL_CARD_AUTO_APPROVE=1`, a card is usable as soon as it is written to
  the memory workspace. The RPC `mugi_fetch` tool is still granted only when a
  manifest entry matches the card's SHA-256 and sets `allow_fetch: true`.
- The owner is determined by the exact `MISSKEY_OWNER_ID` plus a local account;
  display names and text claims are not used.

`mugi_api` is an escape hatch for endpoints without a dedicated tool. Use it
only for explicit maintenance or operations the agent already has authority to
perform. It still refuses non-home timelines and never exposes the token.

## Tests

```sh
node --test test/*.test.js
```

The tests use a fake `fetch` and temporary social directories. They do not
contact Misskey.

## Compatibility

- DSH `>=0.3.0-rc.2 <0.4.0`
- Node.js 20 or later
- No runtime dependencies beyond the DSH host package `@deepseek-ai/dsh-tools`

The bundle is linked into the profile. DSH resolves `@deepseek-ai/dsh-tools`
from the running installation, so the linked checkout does not need its own
`node_modules`.
