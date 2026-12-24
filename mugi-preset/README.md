# mugi-preset

An agent preset for the DSH Web profile that gives the agent the mugi persona,
the `mugi_*` Misskey tools, and the standard agent tools.

## Install

Install the bundle into the web profile:

```sh
DSH_HOME=/home/m/.local/share/mugi/dsh-home \
  dsh plugin --profile web add /home/m/mugi/mugi-misskey/mugi-preset
```

The preset provides the mugi persona and the standard agent tools. Install
`mugi-dsh-plugin` at the Host level in the same web profile so the `mugi_*`
tools are available:

```sh
DSH_HOME=/home/m/.local/share/mugi/dsh-home \
  dsh plugin --profile web add /home/m/mugi/mugi-misskey/plugin
```

Add `EnvironmentFile=%h/.config/mugi/misskey.env` to the web service so the
Misskey tools have credentials. Restart `mugi-dsh-web.service`.

Use the preset in the `~/mugi/mugi-memory` workspace. The persona reads
`files/misskey-social/PLAYBOOK.md` and `MEMORY.md` from that workspace.

The preset includes the standard agent tools. The `mugi_*` tools come from the
Host-level `mugi-dsh-plugin` and are therefore available to other Web sessions
in this owner-only profile too. The preset does not include the browser-use
plugins or the RustXNG web provider; add those to the web profile if needed.
