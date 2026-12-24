"""Run the Devin-era preflight scripts with the same file contract."""
from __future__ import annotations

import importlib.util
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
_WEBHOOK_CHECK = None
_WEBHOOK_CHECK_PATH: Path | None = None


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


def _load_webhook_check():
    global _WEBHOOK_CHECK, _WEBHOOK_CHECK_PATH
    script = config.RUNTIME_DIR / "preflight" / "webhook_check.py"
    if not script.is_file():
        raise PreflightError(f"preflight script missing: {script}")
    if _WEBHOOK_CHECK is None or _WEBHOOK_CHECK_PATH != script:
        spec = importlib.util.spec_from_file_location("mugi_webhook_check", script)
        if spec is None or spec.loader is None:
            raise PreflightError(f"could not load preflight script: {script}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _WEBHOOK_CHECK = module
        _WEBHOOK_CHECK_PATH = script
    return _WEBHOOK_CHECK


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
    try:
        result = _load_webhook_check().decide(
            {"payload": payload}, bot_username=config.BOT_USERNAME
        )
    except PreflightError:
        raise
    except Exception as exc:  # noqa: BLE001 - malformed external payload boundary
        result = {"run": False, "reason": f"preflight error: {type(exc).__name__}"}
    if "run" not in result and isinstance(result.get("items"), list):
        result["run"] = True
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
    if "run" not in result and isinstance(result.get("items"), list):
        result["run"] = True
    result["run_id"] = run_id
    return result
