import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, preflight

ROOT = Path(__file__).resolve().parents[1]


def note_actor(**overrides):
    actor = {"id": "u1", "username": "alice", "host": None, "isBot": False}
    actor.update(overrides)
    return actor


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.patch = mock.patch.object(config, "RUNTIME_DIR", ROOT)
        self.patch.start()
        self.bot_patch = mock.patch.object(config, "BOT_USERNAME", "examplebot")
        self.bot_patch.start()

    def tearDown(self):
        self.patch.stop()
        self.bot_patch.stop()

    def test_mention_from_user_runs(self):
        payload = {
            "type": "mention",
            "body": {"note": {"id": "note1", "text": "hi", "user": note_actor()}},
        }
        out = preflight.run_webhook(payload)
        self.assertTrue(out["run"])
        self.assertEqual(out["items"][0]["id"], "note:note1")
        self.assertEqual(out["items"][0]["type"], "mention")

    def test_mention_from_bot_is_rejected(self):
        payload = {
            "type": "mention",
            "body": {"note": {"id": "note2", "text": "hi", "user": note_actor(username="examplebot")}},
        }
        out = preflight.run_webhook(payload)
        self.assertFalse(out["run"])
        self.assertIn("bot itself", out["reason"])

    def test_quote_renote_is_normalized(self):
        payload = {
            "type": "renote",
            "body": {
                "note": {
                    "id": "note3",
                    "renoteId": "renote1",
                    "text": "quote",
                    "user": note_actor(),
                }
            },
        }
        out = preflight.run_webhook(payload)
        self.assertTrue(out["run"])
        self.assertEqual(out["items"][0]["type"], "quote")

    def test_plain_renote_is_rejected(self):
        payload = {
            "type": "renote",
            "body": {"note": {"id": "note4", "renoteId": "renote2", "user": note_actor()}},
        }
        out = preflight.run_webhook(payload)
        self.assertFalse(out["run"])

    def test_malformed_payload_fails_closed(self):
        out = preflight.run_webhook({"type": "mention", "body": "not-a-dict"})
        self.assertFalse(out["run"])
        self.assertIn("preflight error", out["reason"])


if __name__ == "__main__":
    unittest.main()
