"""Run the Devin-era preflight scripts with the same file contract."""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

from . import config, misskey_api

LOG = logging.getLogger("mugi_runtime.preflight")
NOTE_TYPES = {"mention", "reply", "quote"}
MAX_THREAD_DEPTH = 20


class PreflightError(RuntimeError):
    pass


def _run_script(script: Path, env: dict[str, str], timeout: int = 30) -> dict[str, Any]:
    if not script.is_file():
        raise PreflightError(f"preflight script missing: {script}")
    proc = subprocess.run(
        [sys.executable, str(script)],
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        raise PreflightError(f"preflight exited with {proc.returncode}")
    return {}


def _read_output(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise PreflightError("preflight did not write output") from exc
    except (OSError, ValueError) as exc:
        raise PreflightError("preflight wrote invalid output") from exc
    if not isinstance(data, dict):
        raise PreflightError("preflight output is not an object")
    return data


def resolve_thread_root(note_id: str, *, max_depth: int = MAX_THREAD_DEPTH) -> str:
    """Walk replyId to the top of the reply tree, falling back to the last known note."""
    current = note_id
    seen: set[str] = set()
    for _ in range(max_depth):
        if current in seen:
            LOG.warning("thread root lookup hit a cycle at %s", current)
            return current
        seen.add(current)
        try:
            note = misskey_api.api("notes/show", {"noteId": current}, timeout=3.0)
        except misskey_api.MisskeyApiError as exc:
            LOG.warning("thread root lookup failed for %s: %s", current, exc)
            return current
        if not isinstance(note, dict):
            LOG.warning("thread root lookup returned a non-object for %s", current)
            return current
        parent = note.get("replyId")
        if not isinstance(parent, str) or not parent:
            return current
        current = parent
    LOG.warning("thread root lookup exceeded %s hops for %s", max_depth, note_id)
    return current


def run_webhook(payload: dict[str, Any], run_id: str | None = None) -> dict[str, Any]:
    run_id = run_id or uuid.uuid4().hex
    script = config.RUNTIME_DIR / "preflight" / "webhook_check.py"
    with tempfile.TemporaryDirectory(prefix="mugi-webhook-preflight-") as tmp:
        event_path = Path(tmp) / "event.json"
        output_path = Path(tmp) / "output.json"
        event_path.write_text(
            json.dumps({"payload": payload}, ensure_ascii=False), encoding="utf-8"
        )
        env = os.environ.copy()
        env.update(
            {
                "EVENT_FILE": str(event_path),
                "OUTPUT_FILE": str(output_path),
                "RUN_ID": run_id,
                "BOT_USERNAME": config.BOT_USERNAME,
            }
        )
        _run_script(script, env)
        result = _read_output(output_path)
    if "run" not in result and isinstance(result.get("items"), list):
        result["run"] = True
    if result.get("run") is True and isinstance(result.get("items"), list):
        for item in result["items"]:
            if not isinstance(item, dict) or item.get("type") not in NOTE_TYPES:
                continue
            note_id = item.get("note_id")
            if isinstance(note_id, str) and note_id:
                item["thread_root_id"] = resolve_thread_root(note_id)
    result["run_id"] = run_id
    return result


def run_wander(run_id: str | None = None) -> dict[str, Any]:
    run_id = run_id or uuid.uuid4().hex
    script = config.RUNTIME_DIR / "preflight" / "wander_check.py"
    with tempfile.TemporaryDirectory(prefix="mugi-wander-preflight-") as tmp:
        output_path = Path(tmp) / "output.json"
        env = os.environ.copy()
        env.update(
            {
                "OUTPUT_FILE": str(output_path),
                "STATE_FILE": str(config.WANDER_STATE_PATH),
                "RUN_ID": run_id,
            }
        )
        _run_script(script, env)
        result = _read_output(output_path)
    result["run_id"] = run_id
    return result
