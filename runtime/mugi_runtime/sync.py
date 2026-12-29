"""Commit and push the mugi memory workspace."""
from __future__ import annotations

import json
import shutil
import subprocess
import time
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


def read_sync_state() -> dict:
    try:
        data = json.loads(config.SYNC_STATE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def write_sync_state(ok: bool, error: str | None = None) -> None:
    path = config.SYNC_STATE_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(
        json.dumps(
            {
                "ok": bool(ok),
                "error": (str(error)[:500] if error else None),
                "at": time.time(),
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    tmp.chmod(0o600)
    tmp.replace(path)


def trim_wander_state() -> bool:
    path = config.MEMORY_DIR / "files" / "misskey-social" / "wander.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    recent = data.get("recent")
    if not isinstance(recent, list) or len(recent) <= config.WANDER_RECENT_LIMIT:
        return False
    data["recent"] = recent[-config.WANDER_RECENT_LIMIT:]
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(path)
    return True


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
    trim_wander_state()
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
    _integrate_origin_main()
    _git(["push", "origin", "main"])
    return committed


def _integrate_origin_main() -> None:
    _git(["fetch", "origin", "main"])
    ancestor = _git(["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"], check=False)
    if ancestor.returncode == 0:
        return
    if ancestor.returncode != 1:
        detail = (ancestor.stderr or ancestor.stdout or "").strip().splitlines()
        message = detail[-1] if detail else f"git merge-base exited with {ancestor.returncode}"
        raise SyncError(f"git merge-base failed: {message}")
    merged = _git(
        ["merge", "-m", "chore: merge origin/main into mugi memory", "FETCH_HEAD"],
        check=False,
    )
    if merged.returncode == 0:
        return
    detail = (merged.stderr or merged.stdout or "").strip().splitlines()
    message = detail[-1] if detail else f"git merge exited with {merged.returncode}"
    extra = ""
    merge_head = _git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], check=False)
    if merge_head.returncode == 0:
        conflicted = _git(["diff", "--name-only", "--diff-filter=U"], check=False)
        files = [line for line in conflicted.stdout.splitlines() if line]
        if files:
            extra = f" (conflicted: {', '.join(files[:5])})"
        aborted = _git(["merge", "--abort"], check=False)
        if aborted.returncode != 0:
            abort_detail = (aborted.stderr or aborted.stdout or "").strip().splitlines()
            abort_message = abort_detail[-1] if abort_detail else f"git merge --abort exited with {aborted.returncode}"
            extra += f"; merge abort failed: {abort_message}"
    raise SyncError(f"git merge origin/main failed: {message}{extra}")
