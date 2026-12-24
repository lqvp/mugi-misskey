"""Minimal Misskey API helper for relation checks and the 👀 ACK."""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

from . import config


class MisskeyApiError(RuntimeError):
    pass


RETRY_STATUS = {429, 502, 503, 504}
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


def api(endpoint: str, params: dict[str, Any], timeout: float = 5.0) -> Any:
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
    for attempt in range(MAX_ATTEMPTS):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                data = response.read()
                return json.loads(data) if data else None
        except urllib.error.HTTPError as exc:
            if exc.code in RETRY_STATUS and attempt < MAX_ATTEMPTS - 1:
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
            raise MisskeyApiError(f"{endpoint} failed: HTTP {exc.code}") from exc
        except (urllib.error.URLError, TimeoutError) as exc:
            if attempt < MAX_ATTEMPTS - 1:
                time.sleep(float(2 ** attempt))
                continue
            raise MisskeyApiError(f"{endpoint} failed: {type(exc).__name__}") from exc
        except ValueError as exc:
            raise MisskeyApiError(f"{endpoint} failed: ValueError") from exc
    raise MisskeyApiError(f"{endpoint} failed: retries exhausted")
