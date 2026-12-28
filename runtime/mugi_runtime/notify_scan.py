"""Scan Misskey notifications and split them into per-thread DSH jobs."""
from __future__ import annotations

import json
import logging
import time
import uuid
from pathlib import Path
from typing import Any

from . import config, misskey_api, preflight

LOG = logging.getLogger("mugi_runtime.notify_scan")
NOTE_TYPES = {"mention", "reply", "quote"}
NOTIFY_JOB_KINDS = {"notify", "notify-thread"}
MAX_PAGES = 10
PAGE_LIMIT = 100
MAX_RETRIES = 3


class NotifyScanError(RuntimeError):
    pass


def _read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except (OSError, ValueError) as exc:
        raise NotifyScanError(f"could not read {path.name}: {type(exc).__name__}") from exc


def _write_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(path)


def load_state() -> dict[str, Any]:
    data = _read_json(config.NOTIFY_SCAN_PATH, {"since": None, "pending": None})
    if not isinstance(data, dict):
        raise NotifyScanError("notify scan state is not an object")
    since = data.get("since")
    if since is not None and not isinstance(since, str):
        raise NotifyScanError("notify scan state since is not a string")
    pending = data.get("pending")
    if pending is not None and not isinstance(pending, dict):
        raise NotifyScanError("notify scan state pending is not an object")
    return {"since": since, "pending": pending}


def save_state(state: dict[str, Any]) -> None:
    _write_json_atomic(config.NOTIFY_SCAN_PATH, state)


def load_retries() -> list[dict[str, Any]]:
    data = _read_json(config.NOTIFY_RETRY_PATH, [])
    if not isinstance(data, list):
        raise NotifyScanError("notify retry state is not a list")
    return [entry for entry in data if isinstance(entry, dict)]


def save_retries(retries: list[dict[str, Any]]) -> None:
    _write_json_atomic(config.NOTIFY_RETRY_PATH, retries)


def load_dead_letters() -> list[dict[str, Any]]:
    data = _read_json(config.NOTIFY_DEAD_LETTER_PATH, [])
    if not isinstance(data, list):
        raise NotifyScanError("notify dead letter state is not a list")
    return [entry for entry in data if isinstance(entry, dict)]


def save_dead_letters(entries: list[dict[str, Any]]) -> None:
    _write_json_atomic(config.NOTIFY_DEAD_LETTER_PATH, entries)


def _legacy_since() -> str | None:
    path = config.MEMORY_DIR / "files" / "misskey-social" / "state.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        LOG.warning("could not read legacy notification cursor: %s", type(exc).__name__)
        return None
    if not isinstance(data, dict):
        LOG.warning("legacy notification cursor is not an object")
        return None
    since = data.get("since")
    return since if isinstance(since, str) and since else None


def initialize_cursor() -> str | None:
    items = misskey_api.api("i/notifications", {"limit": 1}, timeout=10.0)
    if not isinstance(items, list) or not items:
        return None
    first = items[0]
    if not isinstance(first, dict):
        return None
    notification_id = first.get("id")
    return notification_id if isinstance(notification_id, str) and notification_id else None


def fetch_notifications(
    since_id: str,
    *,
    limit: int = PAGE_LIMIT,
    max_pages: int = MAX_PAGES,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    seen: set[str] = set()
    until_id: str | None = None
    for _page in range(max_pages):
        params: dict[str, Any] = {"limit": limit, "sinceId": since_id}
        if until_id:
            params["untilId"] = until_id
        items = misskey_api.api("i/notifications", params, timeout=10.0)
        if not isinstance(items, list):
            raise NotifyScanError("i/notifications returned a non-list")
        for item in items:
            if not isinstance(item, dict):
                continue
            notification_id = item.get("id")
            if not isinstance(notification_id, str) or not notification_id:
                continue
            if notification_id == since_id or notification_id in seen:
                continue
            seen.add(notification_id)
            results.append(item)
        if len(items) < limit:
            return results
        if not items:
            return results
        oldest = items[-1].get("id")
        if not isinstance(oldest, str) or not oldest or oldest == since_id:
            return results
        until_id = oldest
    raise NotifyScanError(f"notification scan exceeded {max_pages} pages")


def _is_quote_note(note: dict[str, Any]) -> bool:
    if note.get("renoteId") is None:
        return False
    return (
        note.get("text") is not None
        or note.get("cw") is not None
        or note.get("replyId") is not None
        or note.get("poll") is not None
        or bool(note.get("fileIds"))
    )


def notification_item(notification: dict[str, Any]) -> dict[str, Any] | None:
    note = notification.get("note")
    if not isinstance(note, dict):
        note = {}
    user = notification.get("user")
    if not isinstance(user, dict):
        user = note.get("user") if isinstance(note.get("user"), dict) else {}
    if user.get("isBot") is True:
        return None
    if user.get("username") == config.BOT_USERNAME and not user.get("host"):
        return None
    raw_type = notification.get("type")
    if not isinstance(raw_type, str) or not raw_type:
        return None
    typ = "quote" if raw_type == "renote" and _is_quote_note(note) else raw_type
    notification_id = notification.get("id")
    note_id = note.get("id")
    if typ in NOTE_TYPES:
        if not isinstance(note_id, str) or not note_id:
            return None
        item_id = f"note:{note_id}"
    else:
        item_id = f"notification:{notification_id}"
    username = user.get("username")
    host = user.get("host")
    acct = "@" + str(username) if username else ""
    if host:
        acct += "@" + str(host)
    return {
        "id": item_id,
        "type": typ,
        "actor": acct,
        "actor_id": user.get("id"),
        "actor_host": host,
        "note_id": note_id,
        "text": (note.get("text") or "")[:3000] if isinstance(note.get("text"), str) else "",
        "reply_id": note.get("replyId"),
        "visibility": note.get("visibility"),
        "cw": note.get("cw"),
        "is_sensitive": bool(note.get("isSensitive")),
        "reaction": notification.get("reaction") if typ == "reaction" else None,
        "notification_id": notification_id,
        "created_at": notification.get("createdAt"),
    }


def group_notifications(
    notifications: list[dict[str, Any]],
) -> tuple[dict[str, list[dict[str, Any]]], list[dict[str, Any]]]:
    threads: dict[str, list[dict[str, Any]]] = {}
    other: list[dict[str, Any]] = []
    for notification in notifications:
        item = notification_item(notification)
        if item is None:
            continue
        if item["type"] in NOTE_TYPES and item.get("note_id"):
            root = preflight.resolve_thread_root(item["note_id"])
            item["thread_root_id"] = root
            threads.setdefault(root, []).append(item)
        else:
            other.append(item)
    return threads, other


def _latest_notification_id(items: list[dict[str, Any]]) -> str:
    ids = [
        str(item.get("notification_id"))
        for item in items
        if isinstance(item, dict) and item.get("notification_id")
    ]
    if not ids:
        raise NotifyScanError("notification batch has no notification id")
    return max(ids)


def build_jobs(
    notifications: list[dict[str, Any]],
    *,
    slot: str,
    run_id: str,
) -> list[tuple[str, str, dict[str, Any]]]:
    threads, other = group_notifications(notifications)
    jobs: list[tuple[str, str, dict[str, Any]]] = []
    for root, items in threads.items():
        latest = _latest_notification_id(items)
        payload = {
            "slot": slot,
            "run_id": run_id,
            "thread_root_id": root,
            "items": items,
            "session_key": f"thread:{root}",
            "source": "notify",
        }
        jobs.append(("notify-thread", f"notify-thread:{root}:{latest}", payload))
    if other:
        latest = _latest_notification_id(other)
        payload = {
            "slot": slot,
            "run_id": run_id,
            "items": other,
            "session_key": None,
            "source": "notify",
        }
        jobs.append(("notify", f"notify:{latest}", payload))
    return jobs


def record_retry(kind: str, payload: dict[str, Any], error: str) -> None:
    retries = load_retries()
    items = payload.get("items") if isinstance(payload.get("items"), list) else []
    ids = ",".join(
        str(item.get("notification_id") or item.get("id") or "")
        for item in items
        if isinstance(item, dict)
    )
    key = f"{kind}:{payload.get('session_key') or ''}:{ids}"
    now = time.time()
    retry_attempt = int(payload.get("retry_attempt") or 0) + 1
    entry = {
        "key": key,
        "kind": kind,
        "payload": payload,
        "failed_at": now,
        "attempts": retry_attempt,
        "next_retry_at": now + min(3600, 60 * 2 ** max(0, retry_attempt - 1)),
        "error": str(error)[:500],
    }
    if retry_attempt > MAX_RETRIES:
        retries = [existing for existing in retries if existing.get("key") != key]
        save_retries(retries)
        dead = load_dead_letters()
        dead_entry = {
            "key": key,
            "kind": kind,
            "payload": payload,
            "attempts": retry_attempt,
            "dead_at": now,
            "error": str(error)[:500],
        }
        for index, existing in enumerate(dead):
            if existing.get("key") == key:
                dead[index] = dead_entry
                break
        else:
            dead.append(dead_entry)
        save_dead_letters(dead)
        return
    for index, existing in enumerate(retries):
        if existing.get("key") == key:
            retries[index] = entry
            break
    else:
        retries.append(entry)
    save_retries(retries)


def enqueue_retries(job_store: Any) -> int:
    retries = load_retries()
    remaining: list[dict[str, Any]] = []
    count = 0
    now = time.time()
    for entry in retries:
        kind = entry.get("kind")
        payload = entry.get("payload")
        if kind not in NOTIFY_JOB_KINDS or not isinstance(payload, dict):
            LOG.error("dropping invalid notify retry entry")
            continue
        attempts = int(entry.get("attempts") or 1)
        next_retry_at = float(entry.get("next_retry_at") or 0)
        if next_retry_at > now:
            remaining.append(entry)
            continue
        key = entry.get("key") or (
            f"{kind}:{payload.get('session_key') or ''}:"
            + json.dumps(payload, ensure_ascii=False, sort_keys=True)
        )
        retry_payload = dict(payload)
        retry_payload["retry_attempt"] = attempts
        job_store.enqueue(kind, f"notify-retry:{key}:{attempts}", retry_payload)
        count += 1
    save_retries(remaining)
    return count


def resolve_pending(state: dict[str, Any], job_store: Any) -> tuple[dict[str, Any], str]:
    pending = state.get("pending")
    if not isinstance(pending, dict):
        state["pending"] = None
        return state, "none"
    remaining: list[dict[str, Any]] = []
    for entry in pending.get("jobs") or []:
        if not isinstance(entry, dict):
            continue
        job_id = entry.get("job_id")
        job = job_store.get(job_id) if isinstance(job_id, int) else None
        kind = entry.get("kind")
        payload = entry.get("payload")
        if not isinstance(kind, str) or not isinstance(payload, dict):
            LOG.error("dropping invalid pending notify job entry")
            continue
        if job is None:
            record_retry(kind, payload, "job missing")
            continue
        status = job.get("status")
        if status == "done":
            continue
        if status in ("queued", "running"):
            remaining.append(entry)
            continue
        record_retry(kind, payload, str(job.get("error") or f"job {status}"))
    if remaining:
        pending["jobs"] = remaining
        save_state(state)
        return state, "pending"
    state["since"] = pending.get("next_since")
    state["pending"] = None
    save_state(state)
    return state, "resolved"


def dispatch_notify(job_store: Any, *, slot: str, now: Any) -> str:
    state = load_state()
    if state.get("pending"):
        state, pending_result = resolve_pending(state, job_store)
        if pending_result == "pending":
            return "pending"
    retried = enqueue_retries(job_store)
    since = state.get("since")
    if not since:
        since = _legacy_since()
        if since:
            state["since"] = since
            save_state(state)
        else:
            newest = initialize_cursor()
            if newest:
                state["since"] = newest
                save_state(state)
                return "initialized"
            return "no-notifications"
    notifications = fetch_notifications(since)
    if not notifications:
        return "retried" if retried else "no-notifications"
    newest = notifications[0].get("id")
    if not isinstance(newest, str) or not newest:
        raise NotifyScanError("notification scan returned an item without an id")
    jobs = build_jobs(notifications, slot=slot, run_id=uuid.uuid4().hex)
    pending_jobs: list[dict[str, Any]] = []
    for kind, dedupe_key, payload in jobs:
        job_id, created = job_store.enqueue(kind, dedupe_key, payload)
        if not created:
            existing = job_store.get_by_dedupe_key(dedupe_key)
            if existing is None:
                raise NotifyScanError(f"duplicate job without an existing row: {dedupe_key}")
            job_id = existing.get("id")
        pending_jobs.append({"job_id": job_id, "kind": kind, "payload": payload})
    state["pending"] = {"next_since": newest, "jobs": pending_jobs}
    save_state(state)
    return f"queued:{len(pending_jobs)}"
