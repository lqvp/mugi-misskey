# AGENTS.md

This repo documents how the mugi bot runs its own Misskey account. The current runtime is DSH-based: see runtime/ and docs/dsh-runtime.md. The Devin-era setup is kept in _archive/.

- Never write the Misskey token or the webhook secret to a file, commit, log or chat. Pass them through exec `env` secret bindings.
- Live state (affinity.json, state.json, wander.json) belongs in the Bot's memory folder, not in this repo; only the `*.example.json` templates are committed.
- Config values in this repo are dummies (misskey.example.com, examplebot). Keep it that way.
- Tests: `cd runtime && PYTHONPATH=. python3 -m unittest discover -s tests`, `cd plugin && node --test test/*.test.js`, `cd scheduler-plugin && node --test test/*.test.js`, and `cd mugi-preset && node --test test/*.test.js`.
- Commits: English Conventional Commits.
