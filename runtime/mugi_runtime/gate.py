"""Devin-era note-hook gate: mutual follow and per-user daily limit."""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from . import misskey_api

DAILY_LIMIT = 10
# Creating this file in the runtime directory lifts the daily limit without a restart.
DAILY_LIMIT_DISABLED_FILE = Path(__file__).resolve().parent.parent / ".daily_limit_disabled"


def daily_limit_enabled() -> bool:
    return not DAILY_LIMIT_DISABLED_FILE.exists()


def _load_users(name: str) -> dict[str, str | None]:
    raw = os.environ.get(name, "")
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"{name} is not valid JSON") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{name} must be a JSON object")
    return {str(k): (None if v is None else str(v)) for k, v in data.items()}


PRIVILEGED_USERS = _load_users("MUGI_PRIVILEGED_USERS")

RATE_LIMIT_EXEMPT_USERS = _load_users("MUGI_RATE_LIMIT_EXEMPT_USERS")


class GateDrop(Exception):
    pass


class RelationCheckUnavailable(Exception):
    pass


def _matches(users: dict[str, str | None], item: dict[str, Any]) -> bool:
    actor_id = item.get("actor_id")
    if not isinstance(actor_id, str) or not actor_id:
        return False
    return actor_id in users and users[actor_id] == item.get("actor_host")


def check_note_hook(item: dict[str, Any], job_store: Any, day: str) -> None:
    if _matches(PRIVILEGED_USERS, item):
        return
    exempt = _matches(RATE_LIMIT_EXEMPT_USERS, item)
    limit_enabled = daily_limit_enabled()
    actor_id = item.get("actor_id")
    if not isinstance(actor_id, str) or not actor_id:
        raise GateDrop("invalid-actor")
    if not exempt and limit_enabled and job_store.daily_count(day, actor_id) >= DAILY_LIMIT:
        raise GateDrop("rate-limited")
    try:
        relation = misskey_api.api("users/relation", {"userId": actor_id})
    except misskey_api.MisskeyApiError as exc:
        raise RelationCheckUnavailable("relation check unavailable") from exc
    if isinstance(relation, list):
        relation = relation[0] if relation else {}
    if (
        not isinstance(relation, dict)
        or relation.get("isFollowing") is not True
        or relation.get("isFollowed") is not True
    ):
        raise GateDrop("not-mutual")
    if not exempt and limit_enabled and not job_store.take_daily_slot(day, actor_id, DAILY_LIMIT):
        raise GateDrop("rate-limited")
