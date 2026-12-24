"""Commit and push the mugi memory workspace."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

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


def _copy_private(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    dst.chmod(0o600)


def sync_private_files() -> None:
    """Copy env files and DSH credentials/profile configs into the private memory tree."""
    env_dir = config.ENV_DIR
    if not env_dir.is_dir():
        raise SyncError(f"env dir not found: {env_dir}")
    env_files = sorted(
        path
        for path in env_dir.iterdir()
        if path.is_file() and path.name.endswith(".env") and not path.name.startswith(".")
    )
    if not env_files:
        raise SyncError(f"no env files found in {env_dir}")

    private = config.MEMORY_DIR / "private"
    for src in env_files:
        _copy_private(src, private / "env" / src.name)

    dsh_home = config.DSH_HOME
    if not dsh_home.is_dir():
        raise SyncError(f"DSH home not found: {dsh_home}")
    credentials = dsh_home / ".credentials.yaml"
    if credentials.is_file():
        _copy_private(credentials, private / "dsh" / "credentials.yaml")
    for name in ("settings.yaml", "settings.json", "cordis.yml", "cordis.patch.yml"):
        src = dsh_home / name
        if src.is_file():
            _copy_private(src, private / "dsh" / name)

    profiles = dsh_home / "profiles"
    if not profiles.is_dir():
        raise SyncError(f"DSH profiles dir not found: {profiles}")
    for profile in sorted(path for path in profiles.iterdir() if path.is_dir()):
        for name in (
            "cordis.patch.yml",
            "cordis.yml",
            "package.json",
            "pnpm-workspace.yaml",
            "pnpm-lock.yaml",
        ):
            src = profile / name
            if src.is_file():
                _copy_private(src, private / "dsh" / "profiles" / profile.name / name)


def sync_memory(message: str = "chore: sync mugi memory") -> bool:
    if not (config.MEMORY_DIR / ".git").exists():
        raise SyncError(f"memory repo not found at {config.MEMORY_DIR}")
    sync_private_files()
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
