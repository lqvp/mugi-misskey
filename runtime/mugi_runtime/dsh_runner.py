"""Invoke the mugi DSH profile for one agent turn."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import time
from typing import Any

from . import config


class AgentError(RuntimeError):
    pass


def _read_session_id() -> str | None:
    try:
        value = config.SESSION_FILE.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None
    return value or None


def _write_session_id(session_id: str) -> None:
    config.ensure_state_dirs()
    tmp = config.SESSION_FILE.with_suffix(".tmp")
    tmp.write_text(session_id + "\n", encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(config.SESSION_FILE)


def _write_debug_log(job_id: int | None, stdout: str, stderr: str) -> None:
    try:
        config.ensure_state_dirs()
        stamp = time.strftime("%Y%m%dT%H%M%S")
        path = config.LOG_DIR / f"dsh-{stamp}-{job_id if job_id is not None else 'manual'}.log"
        path.write_text(
            "=== stdout ===\n" + stdout + "\n=== stderr ===\n" + stderr,
            encoding="utf-8",
        )
        path.chmod(0o600)
    except OSError:
        pass


def run_agent(prompt: str, *, job_id: int | None = None, dry_run: bool | None = None) -> dict[str, Any]:
    if dry_run is None:
        dry_run = config.DRY_RUN
    if dry_run:
        return {"dry_run": True, "session_id": None, "reason": {"kind": "dry-run"}}

    config.ensure_state_dirs()
    env = os.environ.copy()
    env["DSH_HOME"] = str(config.DSH_HOME)
    env["XDG_CACHE_HOME"] = str(config.CACHE_DIR)
    env["BOT_USERNAME"] = config.BOT_USERNAME
    env["MISSKEY_HOST"] = config.MISSKEY_HOST
    env["MISSKEY_OWNER_ID"] = config.OWNER_ID
    env["MISSKEY_OWNER_ACCOUNT"] = config.OWNER_ACCOUNT

    session_id = _read_session_id() if config.SESSION_MODE == "persistent" else None
    cmd = [
        str(config.DSH_BIN),
        "--profile",
        config.DSH_PROFILE,
        "--permission-mode",
        "workspace-write",
        "--approval-policy",
        "never",
        "--add-dir",
        str(config.CACHE_DIR),
        "--json",
    ]
    if session_id:
        cmd.extend(["--session-id", session_id])
    cmd.append(prompt)

    proc = subprocess.Popen(
        cmd,
        cwd=str(config.MEMORY_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=config.DSH_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout, stderr = proc.communicate()
        _write_debug_log(job_id, stdout or "", stderr or "")
        raise AgentError("dsh timed out")

    session_seen: str | None = None
    final: dict[str, Any] | None = None
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") == "session":
            value = event.get("sessionId")
            if isinstance(value, str) and value:
                session_seen = value
        elif event.get("type") == "final":
            final = event

    if session_seen and config.SESSION_MODE == "persistent" and not session_id:
        _write_session_id(session_seen)

    if proc.returncode != 0 or final is None:
        _write_debug_log(job_id, stdout or "", stderr or "")
        reason = final.get("reason") if isinstance(final, dict) else None
        kind = reason.get("kind") if isinstance(reason, dict) else None
        raise AgentError(f"dsh failed rc={proc.returncode} reason={kind}")

    reason = final.get("reason") or {}
    if isinstance(reason, dict) and reason.get("kind") not in (None, "completed"):
        _write_debug_log(job_id, stdout or "", stderr or "")
        raise AgentError(f"dsh turn ended with {reason.get('kind')}")

    return {
        "dry_run": False,
        "session_id": session_seen or session_id,
        "reason": reason,
    }
