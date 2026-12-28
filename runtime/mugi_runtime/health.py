"""Health and circuit-breaker helpers shared by the receiver and worker."""
from __future__ import annotations

import fcntl
import json
import time
from datetime import datetime, time as dt_time
from typing import Any

from . import config, notify_scan, sync


def worker_alive() -> bool:
    path = config.WORKER_LOCK
    try:
        with path.open("a+") as handle:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                return False
    except OSError:
        return False


def _day_start_timestamp(now: datetime | None = None) -> float:
    now = now or config.jst_now()
    start = datetime.combine(now.date(), dt_time.min, tzinfo=config.JST)
    return start.timestamp()


def wander_circuit_open(job_store: Any, now: float | None = None) -> bool:
    now_ts = time.time() if now is None else now
    recent = job_store.recent_failure_count(
        now_ts - config.WANDER_CIRCUIT_WINDOW_SECONDS
    )
    if recent >= config.WANDER_CIRCUIT_FAILURES:
        return True
    return job_store.count_created_since(_day_start_timestamp()) >= config.WANDER_DAILY_JOB_LIMIT


def _length(loader) -> int | None:
    try:
        return len(loader())
    except Exception:  # noqa: BLE001 - health must remain readable
        return None


def health_payload(job_store: Any, now: float | None = None) -> dict[str, Any]:
    now_ts = time.time() if now is None else now
    sync_state = sync.read_sync_state()
    stream = _stream_status(now_ts)
    return {
        "ok": True,
        "jobs": job_store.counts(),
        "worker_alive": worker_alive(),
        "oldest_queued_age_sec": job_store.oldest_queued_age_sec(now_ts),
        "last_wander_queued_at": job_store.last_job_created_at("wander"),
        "last_self_improve_queued_at": job_store.last_job_created_at("self-improve"),
        "last_memory_organize_queued_at": job_store.last_job_created_at("memory-organize"),
        "retry_queue_len": _length(notify_scan.load_retries),
        "dead_letter_len": _length(notify_scan.load_dead_letters),
        "last_sync_ok": sync_state.get("ok") if sync_state else None,
        "sync_failed": len(job_store.sync_failed_jobs()),
        "wander_circuit_open": wander_circuit_open(job_store, now_ts),
        "stream_connected": stream.get("connected", False),
        "stream_last_event_at": stream.get("last_event_at"),
        "stream_last_error_at": stream.get("last_error_at"),
    }


def _stream_status(now_ts: float) -> dict[str, Any]:
    try:
        raw = json.loads(config.STREAM_STATUS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    updated = raw.get("updated_at")
    fresh = isinstance(updated, (int, float)) and now_ts - updated <= 120
    connected = bool(raw.get("connected")) and fresh
    return {
        "connected": connected,
        "last_event_at": raw.get("last_event_at"),
        "last_error_at": raw.get("last_error_at"),
    }
