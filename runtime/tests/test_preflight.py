import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, misskey_api, preflight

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
        self.notes = {}

        def fake_api(endpoint, params, timeout=5, retry=True):
            if endpoint == "notes/show":
                note_id = params["noteId"]
                return self.notes.get(note_id, {"id": note_id, "replyId": None})
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        self.api_patch = mock.patch.object(misskey_api, "api", side_effect=fake_api)
        self.api_patch.start()

    def tearDown(self):
        self.api_patch.stop()
        self.patch.stop()
        self.bot_patch.stop()

    def test_mention_from_user_runs(self):
        payload = {
            "type": "mention",
            "body": {
                "note": {
                    "id": "note1",
                    "text": "hi",
                    "user": note_actor(),
                    "visibility": "followers",
                    "cw": "long",
                    "isSensitive": True,
                }
            },
        }
        out = preflight.run_webhook(payload)
        self.assertTrue(out["run"])
        self.assertEqual(out["items"][0]["id"], "note:note1")
        self.assertEqual(out["items"][0]["type"], "mention")
        self.assertEqual(out["items"][0]["visibility"], "followers")
        self.assertEqual(out["items"][0]["cw"], "long")
        self.assertTrue(out["items"][0]["is_sensitive"])

    def test_reply_tree_root_is_resolved(self):
        self.notes = {
            "note1": {"id": "note1", "replyId": "note2"},
            "note2": {"id": "note2", "replyId": "note3"},
            "note3": {"id": "note3"},
        }
        self.assertEqual(preflight.resolve_thread_root("note1"), "note3")

    def test_top_level_note_is_its_own_thread_root(self):
        self.assertEqual(preflight.resolve_thread_root("note1"), "note1")

    def test_thread_root_lookup_failure_falls_back_to_the_note(self):
        with mock.patch.object(
            misskey_api,
            "api",
            side_effect=misskey_api.MisskeyApiError("notes/show failed"),
        ):
            self.assertEqual(preflight.resolve_thread_root("note1"), "note1")

    def test_thread_root_cycle_is_bounded(self):
        self.notes = {
            "note1": {"id": "note1", "replyId": "note2"},
            "note2": {"id": "note2", "replyId": "note1"},
        }
        self.assertIn(preflight.resolve_thread_root("note1"), {"note1", "note2"})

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

    def test_wander_preflight_returns_run_true_and_mode_suggestions(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "wander_state.json"
            with mock.patch.object(config, "WANDER_STATE_PATH", state_path), \
                    mock.patch.dict(os.environ, {"WANDER_P_RUN": "1.0"}):
                out = preflight.run_wander(run_id="test-wander")
        self.assertIs(out["run"], True)
        self.assertEqual(out["run_id"], "test-wander")
        self.assertEqual(len(out["items"]), 1)
        item = out["items"][0]
        self.assertIn(item["suggested_mode"], {"social", "explore", "create", "diary"})
        self.assertIn("curiosity_path", item)
        self.assertIn("diary_path", item)
        self.assertIn("sandbox_dir", item)
        self.assertIn("soft_budget", item)


if __name__ == "__main__":
    unittest.main()
