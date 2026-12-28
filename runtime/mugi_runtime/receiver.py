"""HTTP receiver for direct Misskey webhooks."""
from __future__ import annotations

import hmac
import json
import logging
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from . import config, events, health, store

LOG = logging.getLogger("mugi_runtime.receiver")
ACCEPTED_PATHS = {"/webhook", "/mugi/webhook"}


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
            self._send_json(200, health.health_payload(self.server.job_store))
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

        try:
            result = events.accept_event(
                self.server.job_store,
                payload,
                source="webhook",
            )
        except events.EventError as exc:
            self._send_json(exc.status, {"error": exc.error})
            return
        self._send_json(202 if result.get("queued") else 200, result)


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
