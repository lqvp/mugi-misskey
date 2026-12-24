# mugi-scheduler-plugin

A Host-only DSH bundle that runs the mugi runtime's notification and wander
enqueue commands from the long-lived DSH Web process.

- `notify` runs every hour at minute 17 JST. The Python runtime picks the
  6-hour slot and skips duplicate slots.
- `wander` runs every hour at minute 0 JST. The Python runtime applies the
  configured hours and random preflight.
- `prune` runs every day at 03:00 JST. It removes old queue rows, fixed-reply
  claims, rate-limit counters, and maintenance reports.
- `self-improve` runs every day at 04:00 JST and `memory-organize` runs every
  day at 03:30 JST. Both are maintenance lanes that open PRs.
- The plugin calls the TypeScript runtime CLI when
  `~/mugi/runtime-ts/src/cli.ts` exists, otherwise
  `python3 -m mugi_runtime.cli` as a fallback. Set `MUGI_RUNTIME_IMPL=python`
  to force the Python runtime. It does not handle webhooks, the job queue, or
  memory sync.

## Install

Install the bundle into the long-lived Web profile that is already used by
`mugi-dsh-web.service`:

```sh
DSH_HOME=/home/m/.local/share/mugi/dsh-home \
  dsh plugin --profile web add /home/m/mugi/mugi-misskey/scheduler-plugin
```

Restart `mugi-dsh-web.service`, then disable the legacy systemd timers:

```sh
systemctl --user disable --now mugi-notify.timer mugi-wander.timer
```

The timers are intentionally left installed so they can be re-enabled as a
fallback. Do not run both schedules at the same time; the notify slot guard
and wander dedupe reduce duplicates, but the plugin is the intended owner.

## Configuration

Environment variables:

- `MUGI_RUNTIME_DIR` — runtime directory (default `~/mugi/runtime`)
- `MUGI_PYTHON` — Python executable (default `/usr/bin/python3`)

The DSH profile can also pass `runtimeDir`, `python`, or `intervalMs` as
plugin config. The default interval is 30 seconds.

## Hot reload

The `web` profile enables `@deepseek-ai/dsh-hmr`. The plugin registers its
timer with `ctx.effect`, so editing files under `scheduler-plugin/` reloads the
plugin in the running Web host. Add the plugin directory to `hmr.root` in the
web profile patch to watch source files:

```yaml
- id: hmr
  disabled: false
  config:
    root:
      - /home/m/mugi/mugi-misskey/scheduler-plugin
```

The `mugi` profile used by the headless worker disables HMR. Python runtime and
prompt changes still require a worker restart.

## Logs

The plugin writes `mugi-scheduler: plugin loaded` and one line for each
finished or failed CLI run to the DSH Web service log. The same messages go
through the DSH logger.
