import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, events, gate, misskey_api, preflight, specified, store


def mention_payload(note_id="note1", server="https://misskey.example.com"):
    return {
        "server": server,
        "type": "mention",
        "body": {
            "note": {
                "id": note_id,
                "text": "hello",
                "user": {
                    "id": "owner-id",
                    "username": "owner",
                    "host": None,
                    "isBot": False,
                },
            }
        },
    }


class EventTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.store = store.JobStore(root / "jobs.sqlite3")
        self.preflight_result = {
            "run": True,
            "run_id": "run1",
            "items": [
                {
                    "id": "note:note1",
                    "type": "mention",
                    "actor_id": "owner-id",
                    "note_id": "note1",
                    "actor": "@owner",
                    "text": "hello",
                }
            ],
        }
        self.api_calls = []

        def fake_api(endpoint, params, timeout=5, retry=True):
            self.api_calls.append((endpoint, params))
            return {}

        self.patches = [
            mock.patch.object(config, "MISSKEY_HOST", "https://misskey.example.com"),
            mock.patch.object(config, "DB_PATH", root / "jobs.sqlite3"),
            mock.patch.object(preflight, "run_webhook", return_value=self.preflight_result),
            mock.patch.object(gate, "check_note_hook", return_value=None),
            mock.patch.object(misskey_api, "api", side_effect=fake_api),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.store.close()
        self.tmp.cleanup()

    def test_accepts_and_deduplicates_an_event(self):
        first = events.accept_event(self.store, mention_payload())
        self.assertTrue(first["accepted"])
        self.assertTrue(first["queued"])
        self.assertFalse(first["duplicate"])
        second = events.accept_event(self.store, mention_payload())
        self.assertTrue(second["duplicate"])
        self.assertFalse(second["queued"])
        self.assertEqual(self.store.counts()["queued"], 1)

    def test_records_the_source(self):
        events.accept_event(self.store, mention_payload(), source="stream")
        job = self.store.claim_next()
        self.assertEqual(job["payload"]["source"], "stream")
        self.assertEqual(job["kind"], "webhook")

    def test_rejects_unknown_server_and_type(self):
        with self.assertRaises(events.EventError) as ctx:
            events.accept_event(self.store, mention_payload(server="https://other.example"))
        self.assertEqual(ctx.exception.status, 403)
        payload = mention_payload()
        payload["type"] = "poll"
        with self.assertRaises(events.EventError) as ctx:
            events.accept_event(self.store, payload)
        self.assertEqual(ctx.exception.status, 400)

    def test_preflight_rejection_does_not_enqueue(self):
        self.preflight_result = {"run": False, "reason": "not-mutual"}
        with mock.patch.object(preflight, "run_webhook", return_value=self.preflight_result):
            result = events.accept_event(self.store, mention_payload())
        self.assertFalse(result["run"])
        self.assertEqual(result["reason"], "not-mutual")
        self.assertEqual(self.store.counts()["queued"], 0)

    def test_specified_mention_sends_fixed_reply_without_enqueueing(self):
        self.preflight_result["items"][0]["visibility"] = "specified"
        result = events.accept_event(self.store, mention_payload())
        self.assertTrue(result["accepted"])
        self.assertFalse(result["run"])
        self.assertEqual(result["reason"], "specified-blocked")
        self.assertEqual(self.store.counts()["queued"], 0)
        self.assertEqual(len(self.api_calls), 1)
        endpoint, params = self.api_calls[0]
        self.assertEqual(endpoint, "notes/create")
        self.assertEqual(params["text"], specified.SPECIFIED_TEXT)
        self.assertEqual(params["visibility"], "specified")
        self.assertEqual(params["visibleUserIds"], ["owner-id"])
        events.accept_event(self.store, mention_payload())
        self.assertEqual(len(self.api_calls), 1)

    def test_owner_specified_mention_is_enqueued(self):
        self.preflight_result["items"][0]["visibility"] = "specified"
        with mock.patch.object(config, "OWNER_ID", "owner-id"):
            result = events.accept_event(self.store, mention_payload())
        self.assertTrue(result["queued"])
        self.assertEqual(self.store.counts()["queued"], 1)
        self.assertEqual(self.api_calls, [])

    def test_preflight_error_is_reported(self):
        with mock.patch.object(
            preflight,
            "run_webhook",
            side_effect=preflight.PreflightError("missing"),
        ):
            with self.assertRaises(events.EventError) as ctx:
                events.accept_event(self.store, mention_payload())
        self.assertEqual(ctx.exception.status, 500)

    def test_relation_failure_is_unavailable(self):
        with mock.patch.object(
            gate,
            "check_note_hook",
            side_effect=gate.RelationCheckUnavailable("relation"),
        ):
            with self.assertRaises(events.EventError) as ctx:
                events.accept_event(self.store, mention_payload())
        self.assertEqual(ctx.exception.status, 503)

    def test_stdin_cli_enqueues_a_stream_event(self):
        stdout = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(json.dumps(mention_payload()))), \
                mock.patch("sys.stdout", stdout):
            code = events.enqueue_from_stdin()
        self.assertEqual(code, 0)
        result = json.loads(stdout.getvalue())
        self.assertTrue(result["accepted"])
        self.assertTrue(result["queued"])
        check = store.JobStore(config.DB_PATH)
        try:
            self.assertEqual(check.counts()["queued"], 1)
        finally:
            check.close()


if __name__ == "__main__":
    unittest.main()
