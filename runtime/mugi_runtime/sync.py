"""Commit and push the mugi memory workspace."""
from __future__ import annotations

import subprocess

from . import config


class SyncError(RuntimeError):
    pass


def _git(args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(config.MEMORY_DIR),
        capture_output=True,
        text=True,
    )
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        message = detail[-1] if detail else f"git exited with {proc.returncode}"
        raise SyncError(f"git {' '.join(args[:2])} failed: {message}")
    return proc


def sync_memory(message: str = "chore: sync mugi memory") -> bool:
    if not (config.MEMORY_DIR / ".git").exists():
        raise SyncError(f"memory repo not found at {config.MEMORY_DIR}")
    _git(["add", "-A"])
    staged = _git(["diff", "--cached", "--quiet"], check=False)
    if staged.returncode == 1:
        _git(["commit", "-m", message])
        committed = True
    elif staged.returncode == 0:
        committed = False
    else:
        raise SyncError(f"git diff --cached failed with {staged.returncode}")
    _git(["push", "origin", "main"])
    return committed
