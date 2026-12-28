"""Invoke the mugi DSH profile for one agent turn."""
from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import time
from pathlib import Path
from typing import Any

from . import config, thread_sessions

LOG = logging.getLogger("mugi_runtime.dsh_runner")
LOG_RETENTION_COUNT = 100
LOG_RETENTION_DAYS = 14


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
        _rotate_debug_logs()
    except OSError as exc:
        LOG.warning("could not write dsh debug log: %s", exc)


def _rotate_debug_logs() -> None:
    try:
        logs = sorted(
            config.LOG_DIR.glob("dsh-*.log"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    except OSError:
        return
    cutoff = time.time() - LOG_RETENTION_DAYS * 86400
    for index, path in enumerate(logs):
        try:
            if index >= LOG_RETENTION_COUNT or path.stat().st_mtime < cutoff:
                path.unlink(missing_ok=True)
        except OSError:
            continue


def _parse_events(stdout: str) -> tuple[str | None, dict[str, Any] | None, str | None]:
    session_seen: str | None = None
    final: dict[str, Any] | None = None
    error_message: str | None = None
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
        elif event.get("type") == "error":
            value = event.get("message")
            if isinstance(value, str) and value:
                error_message = value
    return session_seen, final, error_message


def _is_missing_session(outcome: dict[str, Any]) -> bool:
    message = outcome.get("error_message") or outcome.get("stderr") or ""
    return "session" in message and ("does not exist" in message or "unknown" in message)


def _invoke(
    prompt: str,
    *,
    session_id: str | None,
    job_id: int | None,
    workspace: Path | None = None,
    add_dirs: tuple[Path, ...] | list[Path] | None = None,
    memory_dir: Path | None = None,
    maintenance: bool = False,
    timeout: int | None = None,
) -> dict[str, Any]:
    config.ensure_state_dirs()
    workspace = workspace or config.MEMORY_DIR
    memory_dir = memory_dir or config.MEMORY_DIR
    env = os.environ.copy()
    env["DSH_HOME"] = str(config.DSH_HOME)
    env["XDG_CACHE_HOME"] = str(config.CACHE_DIR)
    env["BOT_USERNAME"] = config.BOT_USERNAME
    env["MISSKEY_HOST"] = config.MISSKEY_HOST
    env["MISSKEY_OWNER_ID"] = config.OWNER_ID
    env["MISSKEY_OWNER_ACCOUNT"] = config.OWNER_ACCOUNT
    env["MUGI_MEMORY_DIR"] = str(memory_dir)
    if maintenance:
        env["MUGI_MAINTENANCE_MODE"] = "1"
    else:
        env.pop("MUGI_MAINTENANCE_MODE", None)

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
    ]
    dirs = config.HARNESS_DIRS if add_dirs is None else add_dirs
    for path in dirs:
        if path.is_dir():
            cmd.extend(["--add-dir", str(path)])
    cmd.append("--json")
    if session_id:
        cmd.extend(["--session-id", session_id])
    cmd.append("-")

    proc = subprocess.Popen(
        cmd,
        cwd=str(workspace),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        timeout_seconds = timeout or config.DSH_TIMEOUT_SECONDS
        stdout, stderr = proc.communicate(
            input=prompt,
            timeout=timeout_seconds if timeout_seconds > 0 else None,
        )
        timed_out = False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except OSError:
            pass
        stdout, stderr = proc.communicate()
        timed_out = True

    session_seen, final, error_message = _parse_events(stdout or "")
    return {
        "returncode": proc.returncode,
        "stdout": stdout or "",
        "stderr": stderr or "",
        "timed_out": timed_out,
        "session_seen": session_seen,
        "final": final,
        "error_message": error_message,
    }


def run_agent(
    prompt: str,
    *,
    job_id: int | None = None,
    dry_run: bool | None = None,
    session_key: str | None = None,
    workspace: Path | None = None,
    add_dirs: tuple[Path, ...] | list[Path] | None = None,
    memory_dir: Path | None = None,
    maintenance: bool = False,
    fresh: bool = False,
    timeout: int | None = None,
) -> dict[str, Any]:
    if dry_run is None:
        dry_run = config.DRY_RUN
    if dry_run:
        return {
            "dry_run": True,
            "session_id": None,
            "session_key": session_key,
            "reason": {"kind": "dry-run"},
            "duration_ms": 0,
            "prompt_chars": len(prompt),
        }

    session_id: str | None = None
    if not fresh:
        if config.SESSION_MODE == "persistent":
            session_id = _read_session_id()
        elif config.SESSION_MODE == "thread" and session_key:
            session_id = thread_sessions.get(session_key)

    used_thread_session = bool(
        session_id and config.SESSION_MODE == "thread" and session_key
    )
    started = time.monotonic()
    outcome = _invoke(
        prompt,
        session_id=session_id,
        job_id=job_id,
        workspace=workspace,
        add_dirs=add_dirs,
        memory_dir=memory_dir,
        maintenance=maintenance,
        timeout=timeout,
    )
    if used_thread_session and _is_missing_session(outcome):
        LOG.warning("thread session missing for %s; starting a fresh session", session_key)
        thread_sessions.forget(session_key)
        session_id = None
        outcome = _invoke(
            prompt,
            session_id=None,
            job_id=job_id,
            workspace=workspace,
            add_dirs=add_dirs,
            memory_dir=memory_dir,
            maintenance=maintenance,
            timeout=timeout,
        )
    duration_ms = int((time.monotonic() - started) * 1000)
    LOG.info(
        "dsh job=%s duration_ms=%s prompt_chars=%s",
        job_id,
        duration_ms,
        len(prompt),
    )

    session_seen = outcome["session_seen"]
    final = outcome["final"]

    if session_seen and config.SESSION_MODE == "persistent" and not session_id and not fresh:
        _write_session_id(session_seen)

    if outcome["timed_out"]:
        _write_debug_log(job_id, outcome["stdout"], outcome["stderr"])
        raise AgentError("dsh timed out")

    if outcome["returncode"] != 0 or final is None:
        _write_debug_log(job_id, outcome["stdout"], outcome["stderr"])
        reason = final.get("reason") if isinstance(final, dict) else None
        kind = reason.get("kind") if isinstance(reason, dict) else None
        raise AgentError(f"dsh failed rc={outcome['returncode']} reason={kind}")

    reason = final.get("reason") or {}
    if isinstance(reason, dict) and reason.get("kind") not in (None, "completed"):
        _write_debug_log(job_id, outcome["stdout"], outcome["stderr"])
        raise AgentError(f"dsh turn ended with {reason.get('kind')}")

    if session_seen and config.SESSION_MODE == "thread" and session_key and not fresh:
        thread_sessions.remember(session_key, session_seen)

    return {
        "dry_run": False,
        "session_id": session_seen or session_id,
        "session_key": session_key,
        "reason": reason,
        "text": final.get("text"),
        "duration_ms": duration_ms,
        "prompt_chars": len(prompt),
    }
