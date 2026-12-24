# mugi-stream-plugin

A Host-only DSH bundle that receives Misskey streaming notifications in the
long-lived DSH Web host and enqueues them into the existing mugi runtime queue.

- Connects to `wss://{host}/streaming?i={token}` with the bot token.
- Subscribes to the `main` channel and handles `notification` events:
  `mention`, `reply`, `quote`, `renote`, `follow` (mapped to `followed`), and
  `reaction`.
- Converts each notification into the same payload shape as a Misskey webhook
  and calls `python3 -m mugi_runtime.cli enqueue-event`.
- Reuses the runtime preflight, gate, ledger, and `webhook:<item>` dedupe key.
  The stream plugin and the webhook receiver can run in parallel without
  double-enqueueing the same note or notification.
- Reconnects with exponential backoff. Misskey streaming has no replay, so the
  plugin calls the runtime `notify-catchup` on each open. It uses the
  TypeScript runtime CLI when `~/mugi/runtime-ts/src/cli.ts` exists, otherwise
  the Python CLI as a fallback. The runtime rate-limits catch-up to once every
  10 minutes. The existing `notify` poll remains a second catch-up path.
- Writes `~/.local/state/mugi/stream_status.json` so `/health` can expose
  `stream_connected`, `stream_last_event_at`, and `stream_last_error_at`.

## Install

Install the bundle into the long-lived Web profile:

```sh
DSH_HOME=/home/m/.local/share/mugi/dsh-home \
  dsh plugin --profile web add /home/m/mugi/mugi-misskey/stream-plugin
```

Restart `mugi-dsh-web.service` once after installing. Keep the webhook
receiver running while the stream plugin is verified in parallel. After a
stable period, the public webhook ingress and receiver can be retired; keep
the notify poll as the streaming catch-up path.

## Configuration

Environment variables:

- `MISSKEY_HOST` — Misskey origin, for example `https://misskey.example.com`
- `MISSKEY_TOKEN` — Misskey access token with notification read permission
- `MUGI_RUNTIME_DIR` — runtime directory (default `~/mugi/runtime`)
- `MUGI_PYTHON` — Python executable (default `/usr/bin/python3`)
- `MUGI_STATE_DIR` — state directory (default `~/.local/state/mugi`)
- `MUGI_STREAM_STATUS_PATH` — status file (default
  `$MUGI_STATE_DIR/stream_status.json`)

The DSH profile can pass `enabled`, `runtimeDir`, `python`, or `statusPath`
as plugin config. The Web service already loads `misskey.env`, so the host
and token are available without adding them to the profile.

## Hot reload

The Web profile enables HMR. The plugin registers its socket and timers with
`ctx.effect`, so editing the plugin reloads it in the running Web host. Add
the plugin directory to `hmr.root` to watch source files:

```yaml
- id: hmr
  disabled: false
  config:
    root:
      - /home/m/mugi/mugi-misskey/scheduler-plugin
      - /home/m/mugi/mugi-misskey/stream-plugin
```

## Logs

The plugin writes `mugi-stream: plugin loaded`, `connected`, reconnect, and
enqueue results to the DSH Web service log. The token is never logged.
