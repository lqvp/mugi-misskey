"""Single-flight worker that turns queued jobs into DSH agent turns."""
from __future__ import annotations

import fcntl
import logging
import signal
import time
from typing import Any

from . import config, dsh_runner, health, misskey_api, notify_scan, preflight, prompts, store, sync

LOG = logging.getLogger("mugi_runtime.worker")
NOTE_TYPES = {"mention", "reply", "quote"}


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


def _prepare_job(job: dict[str, Any]) -> dict[str, Any]:
    payload = job.get("payload")
    if not isinstance(payload, dict):
        return job
    items = payload.get("items")
    if not isinstance(items, list):
        return job
    for item in items:
        if not isinstance(item, dict):
            continue
        note_id = item.get("note_id")
        if (
            item.get("type") in NOTE_TYPES
            and isinstance(note_id, str)
            and note_id
            and not item.get("thread_root_id")
        ):
            item["thread_root_id"] = preflight.resolve_thread_root(note_id)
    if job.get("kind") == "webhook":
        for item in items:
            if not isinstance(item, dict):
                continue
            note_id = item.get("note_id")
            if item.get("type") in NOTE_TYPES and isinstance(note_id, str) and note_id:
                try:
                    misskey_api.api(
                        "notes/reactions/create",
                        {"noteId": note_id, "reaction": "👀"},
                    )
                except misskey_api.MisskeyApiError as exc:
                    LOG.warning("ack failed for %s: %s", note_id, exc)
                break
    if not payload.get("session_key"):
        for item in items:
            if not isinstance(item, dict):
                continue
            root = item.get("thread_root_id")
            if isinstance(root, str) and root:
                payload["session_key"] = f"thread:{root}"
                break
    return job


def process_job(job: dict[str, Any], job_store: store.JobStore, *, dry_run: bool | None = None) -> None:
    if dry_run is None:
        dry_run = config.DRY_RUN
    if dry_run:
        prompt = _build_prompt(job)
        session_key = _session_key(job)
        LOG.info(
            "dry-run job=%s kind=%s session_key=%s prompt_chars=%s",
            job["id"],
            job["kind"],
            session_key,
            len(prompt),
        )
        job_store.mark_done(job["id"])
        return
    if job.get("kind") == "wander" and health.wander_circuit_open(job_store):
        message = "circuit breaker: wander paused after recent failures or daily limit"
        LOG.warning("job=%s kind=wander skipped: %s", job["id"], message)
        job_store.mark_failed(job["id"], message)
        return
    job = _prepare_job(job)
    prompt = _build_prompt(job)
    session_key = _session_key(job)
    try:
        result = dsh_runner.run_agent(
            prompt,
            job_id=job["id"],
            dry_run=False,
            session_key=session_key,
        )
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
        return
    job_store.mark_done(job["id"])
    try:
        committed = sync.sync_memory()
        sync.write_sync_state(True)
        job_store.mark_sync(job["id"], "ok")
        LOG.info(
            "done job=%s kind=%s session=%s session_key=%s committed=%s",
            job["id"],
            job["kind"],
            result.get("session_id"),
            session_key,
            committed,
        )
    except Exception as exc:  # noqa: BLE001 - the reply is already posted
        message = f"{type(exc).__name__}: {exc}"
        LOG.error("sync failed job=%s kind=%s error=%s", job["id"], job["kind"], message)
        try:
            sync.write_sync_state(False, message)
        except Exception as state_exc:  # noqa: BLE001 - keep the job done
            LOG.warning("could not record sync state: %s", state_exc)
        try:
            job_store.mark_sync(job["id"], "failed", message)
        except Exception as mark_exc:  # noqa: BLE001 - keep the worker alive
            LOG.error("could not record sync failure: %s", mark_exc)


def _retry_failed_sync(job_store: store.JobStore) -> None:
    failed = job_store.sync_failed_jobs()
    if not failed:
        return
    try:
        sync.sync_memory()
    except Exception as exc:  # noqa: BLE001 - retry on a later idle tick
        message = f"{type(exc).__name__}: {exc}"
        LOG.error("sync retry failed: %s", message)
        try:
            sync.write_sync_state(False, message)
        except Exception as state_exc:  # noqa: BLE001 - keep the worker alive
            LOG.warning("could not record sync state: %s", state_exc)
        for job in failed:
            try:
                job_store.mark_sync(job["id"], "failed", message)
            except Exception as mark_exc:  # noqa: BLE001 - keep the worker alive
                LOG.error("could not record sync failure: %s", mark_exc)
        return
    try:
        sync.write_sync_state(True)
    except Exception as state_exc:  # noqa: BLE001 - keep the worker alive
        LOG.warning("could not record sync state: %s", state_exc)
    for job in failed:
        try:
            job_store.mark_sync(job["id"], "ok")
        except Exception as mark_exc:  # noqa: BLE001 - keep the worker alive
            LOG.error("could not clear sync failure: %s", mark_exc)
    LOG.info("sync retry succeeded for %s job(s)", len(failed))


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
    last_maintenance = 0.0
    try:
        while not stopping["value"]:
            job = job_store.claim_next()
            if job is None:
                now = time.time()
                if now - last_maintenance >= config.SYNC_RETRY_SECONDS:
                    try:
                        _retry_failed_sync(job_store)
                    except Exception as exc:  # noqa: BLE001 - keep the worker alive
                        LOG.error("idle sync retry failed: %s", exc)
                    try:
                        notify_scan.enqueue_retries(job_store)
                    except Exception as exc:  # noqa: BLE001 - keep the worker alive
                        LOG.error("idle notify retry enqueue failed: %s", exc)
                    last_maintenance = now
                time.sleep(poll_seconds)
                continue
            process_job(job, job_store)
    finally:
        job_store.close()
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()
        LOG.info("worker stopped")
