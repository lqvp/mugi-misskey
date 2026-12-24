"""HTTP receiver for direct Misskey webhooks."""
from __future__ import annotations

import hmac
import json
import logging
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from . import config, gate, misskey_api, preflight, store

LOG = logging.getLogger("mugi_runtime.receiver")
ACCEPTED_PATHS = {"/webhook", "/mugi/webhook"}
HOOK_TYPES = {"mention", "reply", "renote", "quote", "followed", "reaction"}
NOTE_TYPES = {"mention", "reply", "quote"}


class MugiHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], job_store: store.JobStore) -> None:
        super().__init__(address, Handler)
        self.job_store = job_store


class Handler(BaseHTTPRequestHandler):
    server: MugiHTTPServer

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args: object) -> None:
        LOG.info("%s %s", self.address_string(), fmt % args)

    def do_GET(self) -> None:  # noqa: N802 - stdlib handler API
        if self.path in {"/health", "/mugi/health"}:
            self._send_json(200, {"ok": True, "jobs": self.server.job_store.counts()})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802 - stdlib handler API
        if self.path not in ACCEPTED_PATHS:
            self._send_json(404, {"error": "not found"})
            return

        expected = os.environ.get("MUGI_HOOK_SECRET", "")
        provided = (
            self.headers.get("X-Misskey-Hook-Secret")
            or self.headers.get("X-Webhook-Secret")
            or ""
        )
        if not expected or not provided or not hmac.compare_digest(provided, expected):
            self._send_json(401, {"error": "unauthorized"})
            return

        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self._send_json(411, {"error": "content length required"})
            return
        if length < 0 or length > config.MAX_BODY_BYTES:
            self._send_json(413, {"error": "payload too large"})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._send_json(400, {"error": "invalid json"})
            return
        if not isinstance(payload, dict):
            self._send_json(400, {"error": "json object required"})
            return

        server = payload.get("server")
        if not isinstance(server, str) or server.rstrip("/") != config.MISSKEY_HOST:
            self._send_json(403, {"error": "unknown server"})
            return
        event_type = payload.get("type")
        if event_type not in HOOK_TYPES:
            self._send_json(400, {"error": "unsupported type"})
            return

        try:
            result = preflight.run_webhook(payload)
        except preflight.PreflightError as exc:
            LOG.error("preflight failed: %s", exc)
            self._send_json(500, {"error": "preflight failed"})
            return

        if result.get("run") is not True:
            reason = result.get("reason")
            self._send_json(200, {"accepted": True, "run": False, "reason": reason})
            return

        items = result.get("items")
        if not isinstance(items, list) or not items or not isinstance(items[0], dict):
            LOG.error("preflight returned run=true without items")
            self._send_json(500, {"error": "preflight returned no items"})
            return

        item = items[0]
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
                self._send_json(200, {"accepted": True, "run": False, "reason": "invalid-note"})
                return
            try:
                gate.check_note_hook(
                    item,
                    self.server.job_store,
                    config.jst_now().date().isoformat(),
                )
            except gate.GateDrop as exc:
                self._send_json(200, {"accepted": True, "run": False, "reason": str(exc)})
                return
            except gate.RelationCheckUnavailable as exc:
                LOG.error("relation check failed: %s", exc)
                self._send_json(503, {"error": "relation check unavailable"})
                return

        item_id = item.get("id")
        if not isinstance(item_id, str) or not item_id:
            item_id = result.get("run_id") or f"event:{time.time_ns()}"
        dedupe_key = f"webhook:{item_id}"
        thread_root_id = item.get("thread_root_id")
        session_key = (
            f"thread:{thread_root_id}"
            if isinstance(thread_root_id, str) and thread_root_id
            else None
        )
        job_payload = {
            "items": items,
            "run_id": result.get("run_id"),
            "received_at": time.time(),
            "session_key": session_key,
        }
        job_id, created = self.server.job_store.enqueue("webhook", dedupe_key, job_payload)
        LOG.info(
            "webhook accepted type=%s key=%s job=%s queued=%s",
            item_type,
            dedupe_key,
            job_id,
            created,
        )

        if created and item_type in NOTE_TYPES:
            try:
                misskey_api.api(
                    "notes/reactions/create",
                    {"noteId": note_id, "reaction": "👀"},
                )
            except misskey_api.MisskeyApiError as exc:
                LOG.warning("ack failed: %s", exc)

        self._send_json(202 if created else 200, {"accepted": True, "duplicate": not created})


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    config.ensure_state_dirs()
    if not os.environ.get("MUGI_HOOK_SECRET"):
        raise SystemExit("MUGI_HOOK_SECRET is not set")
    job_store = store.JobStore(config.DB_PATH)
    server = MugiHTTPServer((config.RECEIVER_HOST, config.RECEIVER_PORT), job_store)
    LOG.info("receiver listening on %s:%s", config.RECEIVER_HOST, config.RECEIVER_PORT)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        job_store.close()
