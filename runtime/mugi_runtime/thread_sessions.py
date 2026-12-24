"""Persistent map from Misskey reply-tree roots to DSH session IDs."""
from __future__ import annotations

import json
import time
from typing import Any

from . import config


class ThreadSessionError(RuntimeError):
    pass


def _empty() -> dict[str, Any]:
    return {"version": 1, "sessions": {}}


def _load() -> dict[str, Any]:
    try:
        raw = config.THREAD_SESSIONS_FILE.read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty()
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise ThreadSessionError("thread session map is not valid JSON") from exc
    if not isinstance(data, dict) or not isinstance(data.get("sessions", {}), dict):
        raise ThreadSessionError("thread session map must be an object with a sessions object")
    data.setdefault("version", 1)
    data.setdefault("sessions", {})
    return data


def _prune(data: dict[str, Any], now: float) -> tuple[dict[str, Any], bool]:
    sessions = data.get("sessions")
    if not isinstance(sessions, dict):
        raise ThreadSessionError("thread session map sessions must be an object")
    cutoff = now - config.THREAD_SESSION_TTL_DAYS * 86400
    kept: dict[str, dict[str, Any]] = {}
    for key, value in sessions.items():
        if not isinstance(key, str) or not key:
            continue
        if not isinstance(value, dict):
            continue
        session_id = value.get("session_id")
        updated_at = value.get("updated_at")
        if not isinstance(session_id, str) or not session_id:
            continue
        if not isinstance(updated_at, (int, float)):
            continue
        if updated_at < cutoff:
            continue
        kept[key] = {"session_id": session_id, "updated_at": float(updated_at)}
    ordered = sorted(
        kept.items(),
        key=lambda item: item[1]["updated_at"],
        reverse=True,
    )[: max(1, config.THREAD_SESSION_MAX)]
    result = {**data, "version": 1, "sessions": dict(ordered)}
    return result, result != data


def _save(data: dict[str, Any]) -> None:
    config.ensure_state_dirs()
    tmp = config.THREAD_SESSIONS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(config.THREAD_SESSIONS_FILE)


def _valid_key(thread_id: str) -> str:
    if not isinstance(thread_id, str) or not thread_id:
        raise ThreadSessionError("thread_id is required")
    return thread_id


def get(thread_id: str, *, now: float | None = None) -> str | None:
    key = _valid_key(thread_id)
    data = _load()
    pruned, changed = _prune(data, time.time() if now is None else now)
    if changed:
        _save(pruned)
    entry = pruned["sessions"].get(key)
    return entry["session_id"] if entry else None


def remember(thread_id: str, session_id: str, *, now: float | None = None) -> None:
    key = _valid_key(thread_id)
    if not isinstance(session_id, str) or not session_id:
        raise ThreadSessionError("session_id is required")
    stamp = time.time() if now is None else now
    data = _load()
    pruned, _ = _prune(data, stamp)
    pruned["sessions"][key] = {"session_id": session_id, "updated_at": float(stamp)}
    final, _ = _prune(pruned, stamp)
    _save(final)


def forget(thread_id: str, *, now: float | None = None) -> None:
    key = _valid_key(thread_id)
    data = _load()
    pruned, changed = _prune(data, time.time() if now is None else now)
    if key in pruned["sessions"]:
        del pruned["sessions"][key]
        changed = True
    if changed:
        _save(pruned)
