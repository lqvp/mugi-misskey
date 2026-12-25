"""Refuse specified (DM) notes without invoking the LLM."""
from __future__ import annotations

import logging
from typing import Any

from . import config, misskey_api

LOG = logging.getLogger("mugi_runtime.specified")
SPECIFIED_TEXT = "すみません、DMでは反応できません。"
NOTE_TYPES = {"mention", "reply", "quote"}


class SpecifiedReplyError(RuntimeError):
    """The fixed refusal could not be posted."""


def is_owner(item: dict[str, Any]) -> bool:
    actor_id = item.get("actor_id")
    return (
        isinstance(actor_id, str)
        and bool(actor_id)
        and actor_id == config.OWNER_ID
    )


def fixed_reply_payload(item: dict[str, Any]) -> dict[str, Any] | None:
    note_id = item.get("note_id")
    actor_id = item.get("actor_id")
    if (
        not isinstance(note_id, str)
        or not note_id
        or not isinstance(actor_id, str)
        or not actor_id
    ):
        return None
    return {
        "text": SPECIFIED_TEXT,
        "visibility": "specified",
        "visibleUserIds": [actor_id],
        "replyId": note_id,
    }


def handle_item(job_store: Any, item: dict[str, Any], source: str = "event") -> bool:
    """Return True when the item was blocked as a specified note/event."""
    if not isinstance(item, dict) or item.get("visibility") != "specified":
        return False
    if is_owner(item):
        return False
    if item.get("type") not in NOTE_TYPES:
        LOG.info(
            "specified event blocked source=%s type=%s",
            source,
            item.get("type"),
        )
        return True

    payload = fixed_reply_payload(item)
    if payload is None:
        LOG.warning("specified note missing ids source=%s", source)
        return True

    item_id = item.get("id") or item.get("note_id")
    key = f"fixed-reply:{item_id}"
    if not job_store.claim_fixed_reply(key):
        LOG.info("specified duplicate source=%s", source)
        return True
    day = config.jst_now().date().isoformat()
    if not job_store.take_fixed_reply_slot(
        day,
        item.get("actor_id"),
        config.FIXED_REPLY_DAILY_LIMIT,
    ):
        LOG.info("specified rate limited source=%s", source)
        return True

    actor_id = item.get("actor_id")
    try:
        # A retry after an ambiguous response can create a duplicate DM.
        misskey_api.api("notes/create", payload, retry=False)
    except misskey_api.MisskeyApiError as exc:
        if exc.outcome_unknown:
            LOG.error(
                "specified reply outcome unknown; keeping claim and slot source=%s: %s",
                source,
                exc,
            )
        else:
            try:
                job_store.release_fixed_reply(key)
                job_store.release_fixed_reply_slot(day, actor_id)
            except Exception:
                LOG.exception(
                    "failed to release specified reply claim or slot source=%s",
                    source,
                )
        LOG.error("specified reply failed source=%s: %s", source, exc)
        raise SpecifiedReplyError("specified reply failed") from exc
    LOG.info("specified blocked source=%s type=%s", source, item.get("type"))
    return True
