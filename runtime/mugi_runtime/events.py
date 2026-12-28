"""Shared Misskey event acceptance for webhooks and streaming."""
from __future__ import annotations

import json
import logging
import sys
import time
from typing import Any

from . import config, gate, preflight, specified, store

LOG = logging.getLogger("mugi_runtime.events")
HOOK_TYPES = {"mention", "reply", "renote", "quote", "followed", "reaction"}
NOTE_TYPES = {"mention", "reply", "quote"}


class EventError(Exception):
    """An event that could not be accepted."""

    def __init__(self, status: int, error: str, reason: str | None = None) -> None:
        super().__init__(error)
        self.status = status
        self.error = error
        self.reason = reason


def accept_event(
    job_store: Any,
    payload: dict[str, Any],
    source: str = "webhook",
) -> dict[str, Any]:
    """Run the same preflight, gate, and enqueue path for every event source."""
    if not isinstance(payload, dict):
        raise EventError(400, "json object required")

    server = payload.get("server")
    if not isinstance(server, str) or server.rstrip("/") != config.MISSKEY_HOST:
        raise EventError(403, "unknown server")
    event_type = payload.get("type")
    if event_type not in HOOK_TYPES:
        raise EventError(400, "unsupported type")

    try:
        result = preflight.run_webhook(payload)
    except preflight.PreflightError as exc:
        LOG.error("preflight failed: %s", exc)
        raise EventError(500, "preflight failed") from exc

    if result.get("run") is not True:
        return {"accepted": True, "run": False, "reason": result.get("reason")}

    items = result.get("items")
    if not isinstance(items, list) or not items or not isinstance(items[0], dict):
        LOG.error("preflight returned run=true without items")
        raise EventError(500, "preflight returned no items")

    item = items[0]
    try:
        handled = specified.handle_item(job_store, item, source=source)
    except specified.SpecifiedReplyError:
        return {
            "accepted": True,
            "run": False,
            "reason": "specified-reply-failed",
        }
    if handled:
        return {"accepted": True, "run": False, "reason": "specified-blocked"}

    item_type = item.get("type")
    note_id = item.get("note_id")
    actor_id = item.get("actor_id")
    if item_type in NOTE_TYPES:
        if (
            not isinstance(note_id, str)
            or not note_id
            or not isinstance(actor_id, str)
            or not actor_id
        ):
            return {"accepted": True, "run": False, "reason": "invalid-note"}
        try:
            gate.check_note_hook(
                item,
                job_store,
                config.jst_now().date().isoformat(),
            )
        except gate.GateDrop as exc:
            return {"accepted": True, "run": False, "reason": str(exc)}
        except gate.RelationCheckUnavailable as exc:
            LOG.error("relation check failed: %s", exc)
            raise EventError(503, "relation check unavailable") from exc

    item_id = item.get("id")
    if not isinstance(item_id, str) or not item_id:
        item_id = result.get("run_id") or f"event:{time.time_ns()}"
    dedupe_key = f"webhook:{item_id}"
    job_payload = {
        "items": items,
        "run_id": result.get("run_id"),
        "received_at": time.time(),
        "source": source,
    }
    job_id, created = job_store.enqueue("webhook", dedupe_key, job_payload)
    LOG.info(
        "event accepted source=%s type=%s key=%s job=%s queued=%s",
        source,
        item_type,
        dedupe_key,
        job_id,
        created,
    )
    return {
        "accepted": True,
        "duplicate": not created,
        "job_id": job_id,
        "queued": created,
        "type": item_type,
        "dedupe_key": dedupe_key,
    }


def enqueue_from_stdin() -> int:
    """CLI entry point for the stream plugin. Reads one event JSON from stdin."""
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    config.ensure_state_dirs()
    try:
        payload = json.load(sys.stdin)
    except (ValueError, UnicodeDecodeError):
        print(json.dumps({"accepted": False, "error": "invalid json"}, ensure_ascii=False))
        return 2
    if not isinstance(payload, dict):
        print(
            json.dumps(
                {"accepted": False, "error": "json object required"},
                ensure_ascii=False,
            )
        )
        return 2

    job_store = store.JobStore(config.DB_PATH)
    try:
        result = accept_event(job_store, payload, source="stream")
    except EventError as exc:
        print(
            json.dumps(
                {
                    "accepted": False,
                    "error": exc.error,
                    "reason": exc.reason,
                },
                ensure_ascii=False,
            )
        )
        return 1
    finally:
        job_store.close()
    print(json.dumps(result, ensure_ascii=False))
    return 0
