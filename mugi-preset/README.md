# mugi-preset

An agent preset for the DSH Web profile that gives the agent the mugi persona,
the `mugi_*` Misskey tools, and the standard agent tools.

## Install

Install the bundle into the web profile:

```sh
DSH_HOME=/home/m/.local/share/mugi/dsh-home \
  dsh plugin --profile web add /home/m/mugi/mugi-misskey/mugi-preset
```

The bundle depends on `mugi-dsh-plugin` via `../plugin`. Add
`EnvironmentFile=%h/.config/mugi/misskey.env` to the web service so the
Misskey tools have credentials. Restart `mugi-dsh-web.service`.

Use the preset in the `~/mugi/mugi-memory` workspace. The persona reads
`files/misskey-social/PLAYBOOK.md` and `MEMORY.md` from that workspace.

The preset includes the standard agent tools and the mugi tools. It does not
include the browser-use plugins or the RustXNG web provider; add those to the
web profile if needed.
