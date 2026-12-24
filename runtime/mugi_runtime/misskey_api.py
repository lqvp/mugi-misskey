"""Minimal Misskey API helper for relation checks and the 👀 ACK."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any

from . import config


class MisskeyApiError(RuntimeError):
    pass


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
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = response.read()
            return json.loads(data) if data else None
    except urllib.error.HTTPError as exc:
        raise MisskeyApiError(f"{endpoint} failed: HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        raise MisskeyApiError(f"{endpoint} failed: {type(exc).__name__}") from exc
