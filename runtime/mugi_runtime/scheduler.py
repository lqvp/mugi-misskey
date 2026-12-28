"""Scheduled jobs: 6-hour notification check and hourly home-timeline wander."""
from __future__ import annotations

import json
import logging
import os
import time
from pathlib import Path

from . import config, notify_scan, preflight, store

LOG = logging.getLogger("mugi_runtime.scheduler")


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(path)


def _notify_slot(now) -> str:
    hour = (now.hour // 6) * 6
    return f"{now.strftime('%Y-%m-%d')}-{hour:02d}"


def enqueue_notify(now=None) -> str:
    now = now or config.jst_now()
    slot = _notify_slot(now)
    state = _read_json(config.NOTIFY_STATE_PATH)
    if state.get("last_slot") == slot:
        LOG.info("notify already enqueued for slot %s", slot)
        return "skipped"
    job_store = store.JobStore(config.DB_PATH)
    try:
        result = notify_scan.dispatch_notify(job_store, slot=slot, now=now)
    finally:
        job_store.close()
    _write_json_atomic(config.NOTIFY_STATE_PATH, {"last_slot": slot, "at": time.time()})
    LOG.info("notify slot=%s result=%s", slot, result)
    return result


def enqueue_notify_catchup(now=None) -> str:
    now = now or config.jst_now()
    now_ts = now.timestamp()
    state = _read_json(config.NOTIFY_CATCHUP_PATH)
    last = state.get("last_at")
    if (
        isinstance(last, (int, float))
        and now_ts - last < config.NOTIFY_CATCHUP_SECONDS
    ):
        LOG.info("notify catch-up skipped: within interval")
        return "skipped"
    slot = f"catchup:{now.strftime('%Y-%m-%dT%H:%M')}"
    job_store = store.JobStore(config.DB_PATH)
    try:
        result = notify_scan.dispatch_notify(job_store, slot=slot, now=now)
    finally:
        job_store.close()
    _write_json_atomic(config.NOTIFY_CATCHUP_PATH, {"last_at": now_ts})
    LOG.info("notify catch-up slot=%s result=%s", slot, result)
    return result


def enqueue_wander(now=None) -> str:
    now = now or config.jst_now()
    if now.hour < 9 or now.hour > 23:
        LOG.info("wander outside hours: %s JST", now.isoformat(timespec="seconds"))
        return "outside-hours"
    run_id = f"wander:{now.strftime('%Y-%m-%dT%H')}"
    result = preflight.run_wander(run_id=run_id)
    if result.get("run") is not True:
        LOG.info("wander skipped: %s", result.get("reason"))
        return "skipped"
    items = result.get("items")
    if not isinstance(items, list) or not items:
        raise preflight.PreflightError("wander preflight returned no items")
    job_store = store.JobStore(config.DB_PATH)
    try:
        _, created = job_store.enqueue(
            "wander",
            run_id,
            {"items": items, "run_id": run_id},
        )
    finally:
        job_store.close()
    LOG.info("wander run_id=%s queued=%s", run_id, created)
    return "queued" if created else "duplicate"


def _enqueue_maintenance(kind: str, workspace: Path, now) -> str:
    if not workspace.is_dir():
        LOG.info("%s workspace missing: %s", kind, workspace)
        return "workspace-missing"
    slot = now.strftime("%Y-%m-%d")
    key = f"{kind}:{slot}"
    job_store = store.JobStore(config.DB_PATH)
    try:
        _, created = job_store.enqueue(
            kind,
            key,
            {"run_id": key, "lane": kind, "trigger": "schedule"},
        )
    finally:
        job_store.close()
    LOG.info("%s run_id=%s queued=%s", kind, key, created)
    return "queued" if created else "duplicate"


def enqueue_self_improve(now=None) -> str:
    now = now or config.jst_now()
    return _enqueue_maintenance("self-improve", config.SELF_IMPROVE_WORKSPACE, now)


def enqueue_memory_organize(now=None) -> str:
    now = now or config.jst_now()
    return _enqueue_maintenance(
        "memory-organize", config.MEMORY_ORGANIZE_WORKSPACE, now
    )


def main_notify() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_notify()


def main_notify_catchup() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_notify_catchup()


def main_wander() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_wander()


def main_self_improve() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_self_improve()


def main_memory_organize() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_memory_organize()
