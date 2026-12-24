"""Scheduled jobs: 6-hour notification check and hourly home-timeline wander."""
from __future__ import annotations

import json
import logging
import os
import time
import uuid
from pathlib import Path

from . import config, preflight, store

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
        _, created = job_store.enqueue(
            "notify",
            f"notify:{slot}",
            {"slot": slot, "run_id": uuid.uuid4().hex},
        )
    finally:
        job_store.close()
    _write_json_atomic(config.NOTIFY_STATE_PATH, {"last_slot": slot, "at": time.time()})
    LOG.info("notify slot=%s queued=%s", slot, created)
    return "queued" if created else "duplicate"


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


def main_notify() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_notify()


def main_wander() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config.ensure_state_dirs()
    enqueue_wander()
