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
`files/misskey-social/persona.md`, `PLAYBOOK.md`, `feedback.md`, and `MEMORY.md`
from that workspace.

The preset includes the standard agent tools. The `mugi_*` tools come from the
Host-level `mugi-dsh-plugin`, and the browser-use plugins and Kagi / RustXNG web search
are installed in the Web profile, so they are available to the preset too. They
are therefore available to other Web sessions in this owner-only profile as
well.

The base mugi voice is the same for every reader. If a user asks for a different
speaking style, the agent stores that preference in
`files/misskey-social/users/<user.id>.md` in the memory workspace and applies it
only to that user.

The agent decides whether a message needs a reply or only a reaction. Simple
acknowledgements, thanks, emoji, or closing remarks can be answered with a
reaction alone; reaction-only replies do not call `mugi_note` or Sarashina.
