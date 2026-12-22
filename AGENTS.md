# AGENTS.md

Start with `README.md` and `social/CURRENT-PLAYBOOK.md`. The Devin setup, relay, social rules and ADRs describe the old workflow; do not treat them as instructions to enable a second writer or as current grants.

- Keep credentials, live callback URLs, account identifiers, the live journal, and personal information out of this repository, commits, logs and chats. Configuration examples must use dummy values.
- Only the guarded writer may apply live replies and eyes reactions. Never use the old CLI, relay, or another process to bypass its lease, deduplication, audience checks, or readback. Do not auto-retry when the outcome is uncertain.
- Preserve old tooling as reference unless changing it is part of the task. Bump `CODE_VERSION` if changing `relay/worker.js`.
- Tests: `python3 -m unittest discover -s tests` and `cd relay && node --test test/*.test.mjs`.
- Use English Conventional Commits.
