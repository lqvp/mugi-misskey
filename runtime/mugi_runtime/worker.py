"""Single-flight worker that turns queued jobs into DSH agent turns."""
from __future__ import annotations

import fcntl
import logging
import signal
import time
from typing import Any

from . import config, dsh_runner, notify_scan, prompts, store, sync

LOG = logging.getLogger("mugi_runtime.worker")


def _build_prompt(job: dict[str, Any]) -> str:
    return prompts.build(job["kind"], job["payload"], config.jst_iso())


def _session_key(job: dict[str, Any]) -> str | None:
    payload = job.get("payload") or {}
    key = payload.get("session_key")
    if isinstance(key, str) and key:
        return key
    items = payload.get("items")
    if isinstance(items, list):
        for item in items:
            if not isinstance(item, dict):
                continue
            root = item.get("thread_root_id")
            if isinstance(root, str) and root:
                return f"thread:{root}"
    return None


def process_job(job: dict[str, Any], job_store: store.JobStore, *, dry_run: bool | None = None) -> None:
    prompt = _build_prompt(job)
    session_key = _session_key(job)
    if dry_run is None:
        dry_run = config.DRY_RUN
    if dry_run:
        LOG.info(
            "dry-run job=%s kind=%s session_key=%s prompt_chars=%s",
            job["id"],
            job["kind"],
            session_key,
            len(prompt),
        )
        job_store.mark_done(job["id"])
        return
    try:
        result = dsh_runner.run_agent(
            prompt,
            job_id=job["id"],
            dry_run=False,
            session_key=session_key,
        )
        committed = sync.sync_memory()
        LOG.info(
            "done job=%s kind=%s session=%s session_key=%s committed=%s",
            job["id"],
            job["kind"],
            result.get("session_id"),
            session_key,
            committed,
        )
        job_store.mark_done(job["id"])
    except Exception as exc:  # noqa: BLE001 - boundary for a long-running worker
        message = f"{type(exc).__name__}: {exc}"
        LOG.error("failed job=%s kind=%s error=%s", job["id"], job["kind"], message)
        if job["kind"] in notify_scan.NOTIFY_JOB_KINDS:
            try:
                notify_scan.record_retry(job["kind"], job["payload"], message)
            except Exception as retry_exc:  # noqa: BLE001 - keep the original failure visible
                retry_error = f"{type(retry_exc).__name__}: {retry_exc}"
                LOG.error(
                    "failed to record notify retry job=%s error=%s",
                    job["id"],
                    retry_error,
                )
                message = f"{message} (retry record failed: {retry_error})"
        job_store.mark_failed(job["id"], message)


def run_worker(poll_seconds: float = 1.0) -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    config.ensure_state_dirs()
    lock = config.WORKER_LOCK.open("a+")
    try:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        LOG.error("another worker is already running")
        lock.close()
        return

    job_store = store.JobStore(config.DB_PATH)
    recovered = job_store.recover_running()
    if recovered:
        LOG.warning("marked %s stale running job(s) as failed", recovered)

    stopping = {"value": False}

    def _stop(_signum: int, _frame: object) -> None:
        stopping["value"] = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    LOG.info("worker started dry_run=%s db=%s", config.DRY_RUN, config.DB_PATH)
    try:
        while not stopping["value"]:
            job = job_store.claim_next()
            if job is None:
                time.sleep(poll_seconds)
                continue
            process_job(job, job_store)
    finally:
        job_store.close()
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()
        LOG.info("worker stopped")
