"""Minimal Misskey API helper for relation checks and the 👀 ACK."""
from __future__ import annotations

import json
import os
import time
import http.client
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

from . import config


class MisskeyApiError(RuntimeError):
    def __init__(self, message: str, *, outcome_unknown: bool = False):
        super().__init__(message)
        self.outcome_unknown = outcome_unknown


RETRY_STATUS = {429, 502, 503, 504}
# The server answered with a definite client-side rejection, so no note was
# created. Other HTTP statuses (notably 5xx and 408) may hide a created note.
DEFINITELY_NOT_POSTED_STATUS = {400, 401, 403, 404, 405, 409, 410, 422, 429}
MAX_ATTEMPTS = 3


def _retry_delay(headers: Any, attempt: int) -> float:
    value = headers.get("Retry-After") if headers else None
    if value:
        try:
            seconds = float(value)
        except (TypeError, ValueError):
            try:
                seconds = (
                    parsedate_to_datetime(value) - datetime.now(timezone.utc)
                ).total_seconds()
            except (TypeError, ValueError):
                seconds = None
        if seconds is not None:
            return max(0.0, min(60.0, seconds))
    return float(2 ** attempt)


def api(
    endpoint: str,
    params: dict[str, Any],
    timeout: float = 5.0,
    retry: bool = True,
) -> Any:
    token = os.environ.get("MISSKEY_MUGI_TOKEN") or os.environ.get("MISSKEY_TOKEN")
    if not token:
        raise MisskeyApiError("missing Misskey token")
    url = f"{config.MISSKEY_HOST}/api/{endpoint}"
    body = json.dumps(params, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
            "User-Agent": "mugi-runtime/1.0",
        },
        method="POST",
    )
    attempts = MAX_ATTEMPTS if retry else 1
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                data = response.read()
                return json.loads(data) if data else None
        except urllib.error.HTTPError as exc:
            if retry and exc.code in RETRY_STATUS and attempt < attempts - 1:
                time.sleep(_retry_delay(exc.headers, attempt))
                try:
                    exc.close()
                except OSError:
                    pass
                continue
            try:
                exc.close()
            except OSError:
                pass
            raise MisskeyApiError(
                f"{endpoint} failed: HTTP {exc.code}",
                outcome_unknown=exc.code not in DEFINITELY_NOT_POSTED_STATUS,
            ) from exc
        except (urllib.error.URLError, TimeoutError) as exc:
            if retry and attempt < attempts - 1:
                time.sleep(float(2 ** attempt))
                continue
            raise MisskeyApiError(
                f"{endpoint} failed: {type(exc).__name__}",
                outcome_unknown=True,
            ) from exc
        except ValueError as exc:
            raise MisskeyApiError(
                f"{endpoint} failed: ValueError",
                outcome_unknown=True,
            ) from exc
        except (OSError, http.client.HTTPException) as exc:
            raise MisskeyApiError(
                f"{endpoint} failed: {type(exc).__name__}",
                outcome_unknown=True,
            ) from exc
    raise MisskeyApiError(f"{endpoint} failed: retries exhausted")
