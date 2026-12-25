# Mugi Misskey tools — detail

`mugi-dsh-plugin` is a Host-only bundle for the mugi DSH profile. It provides
the account operations the agent needs while keeping the existing social state
files.

## What is included

- A Misskey API client with token authentication, retry on HTTP 429 and
  bounded error messages.
- The social guards from `mk.py`: duplicate replies, mutual-follow checks,
  reaction cooldowns, sensitive custom-emoji checks and affinity updates.
- Sixteen high-level tools plus a generic `mugi_api` escape hatch.
- `mugi_fetch` opens public web pages and follows cross-origin redirects.
- `mugi_exec` runs one-shot read-only scripts that call mugi tools over RPC.
- `mugi_tool` runs named read-only tool cards from the memory repository.
- `mugi_tool` can auto-approve cards written to the memory workspace when the
  `autoApproveCards` setting or `MUGI_TOOL_CARD_AUTO_APPROVE=1` is enabled.
- `mugi_follow` requires `force=true` after explicit owner approval, including for follow-backs.
- Unit tests with a fake `fetch`.

## What is not included

- A webhook receiver.
- A scheduler.
- A DSH session manager.
- A replacement for `mugi-memory` synchronization.

The Python runtime still owns those parts. The plugin only changes how the
agent talks to Misskey.

## State files

`ledger.json` and `affinity.json` live under `files/misskey-social/` in the
memory workspace. The plugin reads and writes them atomically. The agent still
updates `state.json`, `wander.json` and the memory notes with the normal file
tools.

## Installation check

```sh
DSH_HOME="$HOME/.local/share/mugi/dsh-home" \
  dsh --profile mugi --dump-config | grep -A2 mugi-dsh-plugin
```

The composed configuration should show the `mugi-dsh-plugin` row. If the row is
missing, check that `mugi-dsh-plugin` appears in the profile's
`dsh.profile.bundles` list and that the package is installed.
