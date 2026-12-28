"""Single-flight worker that turns queued jobs into DSH agent turns."""
from __future__ import annotations

import fcntl
import logging
import signal
import subprocess
import time
from pathlib import Path
from typing import Any

from . import (
    config,
    dsh_runner,
    health,
    misskey_api,
    notify_scan,
    preflight,
    prompts,
    specified,
    store,
    sync,
)

LOG = logging.getLogger("mugi_runtime.worker")
NOTE_TYPES = {"mention", "reply", "quote"}
MAINTENANCE_FORBIDDEN_PATHS = {
    "MEMORY.md",
    "files/misskey-social/persona.md",
    "files/misskey-social/PLAYBOOK.md",
    "files/misskey-social/ledger.json",
    "files/misskey-social/affinity.json",
    "files/misskey-social/state.json",
    "files/misskey-social/wander.json",
}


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


_OWNER_CONVERSATION_KINDS = {"webhook", "notify", "notify-thread"}


def _is_owner_conversation(job: dict[str, Any]) -> bool:
    if not isinstance(job, dict) or job.get("kind") not in _OWNER_CONVERSATION_KINDS:
        return False
    owner_id = getattr(config, "OWNER_ID", "")
    if not owner_id or owner_id == "owner_id_placeholder":
        return False
    payload = job.get("payload")
    items = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(items, list) or not items:
        return False
    for item in items:
        if not isinstance(item, dict):
            return False
        if item.get("actor_id") != owner_id:
            return False
        if item.get("actor_host") not in (None, ""):
            return False
    return True


def _lane_config(job: dict[str, Any]) -> dict[str, Any]:
    kind = job.get("kind")
    if kind == "self-improve":
        return {
            "workspace": config.SELF_IMPROVE_WORKSPACE,
            "add_dirs": (config.MEMORY_DIR,),
            "memory_dir": config.MEMORY_DIR,
            "maintenance": True,
            "fresh": True,
            "timeout": config.SELF_IMPROVE_TIMEOUT_SECONDS,
            "sync": False,
        }
    if kind == "memory-organize":
        return {
            "workspace": config.MEMORY_ORGANIZE_WORKSPACE,
            "add_dirs": (),
            "memory_dir": config.MEMORY_ORGANIZE_WORKSPACE,
            "maintenance": True,
            "fresh": True,
            "timeout": config.MEMORY_ORGANIZE_TIMEOUT_SECONDS,
            "sync": False,
        }
    return {
        "workspace": config.MEMORY_DIR,
        "add_dirs": config.HARNESS_DIRS if _is_owner_conversation(job) else (),
        "memory_dir": config.MEMORY_DIR,
        "maintenance": False,
        "fresh": False,
        "timeout": config.DSH_TIMEOUT_SECONDS,
        "sync": True,
    }


def _git_output(workspace: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(workspace), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def _repo_snapshot(path: Path) -> str | None:
    if not path.is_dir():
        return None
    try:
        head = _git_output(path, "rev-parse", "HEAD")
        status = _git_output(path, "status", "--porcelain")
    except (OSError, subprocess.CalledProcessError):
        return None
    return f"{head}\n{status}"


def _maintenance_preflight(job: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    workspace = _lane_config(job)["workspace"]
    if not workspace.is_dir():
        return None, f"maintenance workspace missing: {workspace}"
    try:
        _git_output(workspace, "rev-parse", "--show-toplevel")
        branch = _git_output(workspace, "branch", "--show-current")
        head = _git_output(workspace, "rev-parse", "HEAD")
    except (OSError, subprocess.CalledProcessError) as exc:
        return None, f"maintenance workspace is not a git worktree: {exc}"
    if not branch or branch == "main":
        return None, f"maintenance workspace must be on a maintenance branch, got {branch or 'detached'}"
    context: dict[str, Any] = {"workspace": workspace, "branch": branch, "head": head}
    if job.get("kind") == "self-improve":
        context["memory_snapshot"] = _repo_snapshot(config.MEMORY_DIR)
    return context, None


def _maintenance_postflight(
    job: dict[str, Any], context: dict[str, Any]
) -> str | None:
    workspace = context["workspace"]
    try:
        branch = _git_output(workspace, "branch", "--show-current")
        if branch != context["branch"]:
            return (
                "maintenance guard: branch changed from "
                f"{context['branch']} to {branch or 'detached'}"
            )
        if job.get("kind") == "self-improve" and context.get("memory_snapshot") is not None:
            if _repo_snapshot(config.MEMORY_DIR) != context["memory_snapshot"]:
                return "maintenance guard: memory workspace changed during self-improve"
        if job.get("kind") != "memory-organize":
            return None
        base = "origin/main"
        try:
            _git_output(workspace, "rev-parse", "--verify", base)
        except (OSError, subprocess.CalledProcessError):
            base = context["head"]
        changed: set[str] = set()
        diff = _git_output(workspace, "diff", "--name-only", f"{base}...HEAD")
        changed.update(line for line in diff.splitlines() if line)
        status = _git_output(workspace, "status", "--porcelain")
        for line in status.splitlines():
            if len(line) < 4:
                continue
            path = line[3:]
            changed.add(path)
            if " -> " in path:
                changed.update(part.strip() for part in path.split(" -> "))
        forbidden = sorted(
            path
            for path in changed
            if path.startswith("private/") or path in MAINTENANCE_FORBIDDEN_PATHS
        )
        if forbidden:
            return "maintenance guard: forbidden paths changed: " + ", ".join(forbidden[:5])
    except (OSError, subprocess.CalledProcessError) as exc:
        return f"maintenance guard failed: {exc}"
    return None


def _save_report(job: dict[str, Any], result: dict[str, Any], context: dict[str, Any] | None) -> Path | None:
    try:
        config.ensure_state_dirs()
        path = config.REPORT_DIR / f"{job.get('kind', 'job')}-{job['id']}.md"
        lines = [
            f"# {job.get('kind', 'job')} job {job['id']}",
            "",
            f"- run_id: {(job.get('payload') or {}).get('run_id', '')}",
            f"- workspace: {context['workspace'] if context else config.MEMORY_DIR}",
            f"- branch: {context['branch'] if context else ''}",
            f"- session: {result.get('session_id') or ''}",
            f"- duration_ms: {result.get('duration_ms', '')}",
            f"- prompt_chars: {result.get('prompt_chars', '')}",
            "",
            "## Report",
            "",
            str(result.get("text") or ""),
            "",
        ]
        path.write_text("\n".join(lines), encoding="utf-8")
        path.chmod(0o600)
        return path
    except OSError as exc:
        LOG.warning("could not write maintenance report for job %s: %s", job.get("id"), exc)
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


def _handle_specified(job: dict[str, Any], job_store: store.JobStore) -> bool:
    """Stop specified items before the 👀 ACK and before the LLM."""
    payload = job.get("payload")
    if not isinstance(payload, dict):
        return False
    items = payload.get("items")
    if not isinstance(items, list):
        return False
    remaining = []
    handled_any = False
    for item in items:
        if not isinstance(item, dict) or item.get("visibility") != "specified":
            remaining.append(item)
            continue
        if specified.is_owner(item):
            remaining.append(item)
            continue
        handled_any = True
        try:
            specified.handle_item(job_store, item, source=str(job.get("kind", "worker")))
        except specified.SpecifiedReplyError:
            message = "specified reply failed"
            LOG.error("failed job=%s kind=%s error=%s", job["id"], job["kind"], message)
            if job.get("kind") in notify_scan.NOTIFY_JOB_KINDS:
                try:
                    notify_scan.record_retry(job["kind"], job["payload"], message)
                except Exception as exc:  # noqa: BLE001 - keep the original failure visible
                    LOG.error("failed to record notify retry job=%s error=%s", job["id"], exc)
            job_store.mark_failed(job["id"], message)
            return True
    if not handled_any:
        return False
    if not remaining:
        job_store.mark_done(job["id"])
        job_store.mark_sync(job["id"], "skipped")
        LOG.info("done job=%s kind=%s specified-blocked", job["id"], job["kind"])
        return True
    payload["items"] = remaining
    return False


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
    if _handle_specified(job, job_store):
        return
    if job.get("kind") == "wander" and health.wander_circuit_open(job_store):
        message = "circuit breaker: wander paused after recent failures or daily limit"
        LOG.warning("job=%s kind=wander skipped: %s", job["id"], message)
        job_store.mark_failed(job["id"], message)
        return
    job = _prepare_job(job)
    lane = _lane_config(job)
    maintenance = bool(lane["maintenance"])
    maintenance_context = None
    if maintenance:
        maintenance_context, guard_error = _maintenance_preflight(job)
        if guard_error:
            LOG.error(
                "maintenance guard job=%s kind=%s error=%s",
                job["id"],
                job["kind"],
                guard_error,
            )
            job_store.mark_failed(job["id"], guard_error)
            return
    prompt = _build_prompt(job)
    session_key = _session_key(job)
    try:
        result = dsh_runner.run_agent(
            prompt,
            job_id=job["id"],
            dry_run=False,
            session_key=session_key,
            workspace=lane["workspace"],
            add_dirs=lane["add_dirs"],
            memory_dir=lane["memory_dir"],
            maintenance=maintenance,
            fresh=bool(lane["fresh"]),
            timeout=lane["timeout"],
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
    if maintenance:
        report = _save_report(job, result, maintenance_context)
        guard_error = _maintenance_postflight(job, maintenance_context)
        if guard_error:
            LOG.error(
                "maintenance guard job=%s kind=%s error=%s",
                job["id"],
                job["kind"],
                guard_error,
            )
            job_store.mark_failed(job["id"], guard_error)
            return
        job_store.mark_done(job["id"])
        job_store.mark_sync(job["id"], "skipped")
        LOG.info(
            "done job=%s kind=%s session=%s report=%s",
            job["id"],
            job["kind"],
            result.get("session_id"),
            report or "",
        )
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
