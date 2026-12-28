import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from mugi_runtime import config, gate, misskey_api, receiver
from mugi_runtime.store import JobStore

ROOT = Path(__file__).resolve().parents[1]


def mention_payload(
    note_id="note1",
    username="owner",
    user_id="owner-id",
    host=None,
    server="https://misskey.example.com",
):
    return {
        "server": server,
        "type": "mention",
        "body": {
            "note": {
                "id": note_id,
                "text": "hello",
                "user": {
                    "id": user_id,
                    "username": username,
                    "host": host,
                    "isBot": False,
                },
            }
        },
    }


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = JobStore(Path(self.tmp.name) / "jobs.sqlite3")
        self.server = receiver.MugiHTTPServer(("127.0.0.1", 0), self.store)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]
        self.api_calls = []

        def fake_api(endpoint, params, timeout=5, retry=True):
            self.api_calls.append((endpoint, params))
            if endpoint == "users/relation":
                return {"isFollowing": True, "isFollowed": True}
            if endpoint == "notes/reactions/create":
                return {}
            if endpoint == "notes/show":
                return {"id": params["noteId"], "replyId": None}
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        self.patches = [
            mock.patch.dict(os.environ, {"MUGI_HOOK_SECRET": "test-secret"}),
            mock.patch.object(config, "RUNTIME_DIR", ROOT),
            mock.patch.object(config, "BOT_USERNAME", "examplebot"),
            mock.patch.object(config, "MISSKEY_HOST", "https://misskey.example.com"),
            mock.patch.object(config, "WORKER_LOCK", Path(self.tmp.name) / "worker.lock"),
            mock.patch.object(misskey_api, "api", side_effect=fake_api),
            mock.patch.object(gate, "PRIVILEGED_USERS", {"owner-id": None}),
            mock.patch.object(gate, "RATE_LIMIT_EXEMPT_USERS", {}),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        self.store.close()
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def post(self, payload, secret="test-secret", path="/webhook"):
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=data,
            headers={"Content-Type": "application/json", "X-Misskey-Hook-Secret": secret},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as err:
            try:
                return err.code, json.loads(err.read())
            finally:
                err.close()

    def test_rejects_bad_secret(self):
        status, body = self.post(mention_payload(), secret="wrong")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"], "unauthorized")

    def test_rejects_bad_json(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/webhook",
            data=b"not json",
            headers={"Content-Type": "application/json", "X-Misskey-Hook-Secret": "test-secret"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        try:
            self.assertEqual(ctx.exception.code, 400)
        finally:
            ctx.exception.close()

    def test_rejects_unknown_server(self):
        status, body = self.post(mention_payload(server="https://example.com"))
        self.assertEqual(status, 403)
        self.assertEqual(body["error"], "unknown server")

    def test_rejects_unknown_type(self):
        payload = {"server": "https://misskey.example.com", "type": "poll", "body": {}}
        status, body = self.post(payload)
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "unsupported type")

    def test_accepts_mention_and_deduplicates(self):
        status, body = self.post(mention_payload())
        self.assertEqual(status, 202)
        self.assertTrue(body["accepted"])
        self.assertFalse(body["duplicate"])
        status, body = self.post(mention_payload())
        self.assertEqual(status, 200)
        self.assertTrue(body["duplicate"])
        self.assertEqual(self.store.counts()["queued"], 1)
        acks = [c for c in self.api_calls if c[0] == "notes/reactions/create"]
        self.assertEqual(acks, [])

    def test_mention_job_leaves_thread_resolution_to_the_worker(self):
        status, body = self.post(mention_payload())
        self.assertEqual(status, 202)
        job = self.store.claim_next()
        self.assertIsNotNone(job)
        self.assertIsNone(job["payload"].get("session_key"))
        self.assertIsNone(job["payload"]["items"][0].get("thread_root_id"))

    def test_preflight_rejection_does_not_enqueue(self):
        status, body = self.post(mention_payload(username="examplebot"))
        self.assertEqual(status, 200)
        self.assertTrue(body["accepted"])
        self.assertFalse(body["run"])
        self.assertEqual(self.store.counts()["queued"], 0)

    def test_non_mutual_actor_is_dropped(self):
        payload = mention_payload(username="alice", user_id="u1")
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": False, "isFollowed": False}
        ):
            status, body = self.post(payload)
        self.assertEqual(status, 200)
        self.assertFalse(body["run"])
        self.assertEqual(body["reason"], "not-mutual")
        self.assertEqual(self.store.counts()["queued"], 0)

    def test_health(self):
        for path in ("/health", "/mugi/health"):
            with urllib.request.urlopen(
                f"http://127.0.0.1:{self.port}{path}", timeout=5
            ) as res:
                body = json.loads(res.read())
            self.assertTrue(body["ok"])
            self.assertIn("jobs", body)
            self.assertIn("worker_alive", body)
            self.assertIn("oldest_queued_age_sec", body)
            self.assertIn("last_wander_queued_at", body)
            self.assertIn("retry_queue_len", body)
            self.assertIn("dead_letter_len", body)
            self.assertIn("last_sync_ok", body)


if __name__ == "__main__":
    unittest.main()
