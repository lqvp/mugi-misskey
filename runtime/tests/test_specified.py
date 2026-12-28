import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, misskey_api, specified
from mugi_runtime.store import JobStore


def item(visibility="specified", note_type="mention", note_id="note1"):
    return {
        "id": f"note:{note_id}",
        "type": note_type,
        "visibility": visibility,
        "note_id": note_id,
        "actor_id": "actor1",
    }


class SpecifiedTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = JobStore(Path(self.tmp.name) / "jobs.sqlite3")
        self.calls = []

        def fake_api(endpoint, params, timeout=5, retry=True):
            self.calls.append((endpoint, params))
            return {}

        self.api = mock.patch.object(misskey_api, "api", side_effect=fake_api)
        self.api.start()

    def tearDown(self):
        self.api.stop()
        self.store.close()
        self.tmp.cleanup()

    def test_non_specified_is_ignored(self):
        self.assertFalse(specified.handle_item(self.store, item(visibility="public")))
        self.assertEqual(self.calls, [])

    def test_owner_specified_is_allowed(self):
        with mock.patch.object(config, "OWNER_ID", "actor1"):
            self.assertFalse(specified.handle_item(self.store, item()))
        self.assertEqual(self.calls, [])

    def test_fixed_reply_is_specified_and_deduplicated(self):
        self.assertTrue(specified.handle_item(self.store, item()))
        self.assertEqual(len(self.calls), 1)

    def test_non_owner_fixed_replies_are_rate_limited(self):
        with mock.patch.object(config, "FIXED_REPLY_DAILY_LIMIT", 1):
            self.assertTrue(specified.handle_item(self.store, item(note_id="note1")))
            self.assertTrue(specified.handle_item(self.store, item(note_id="note2")))
        self.assertEqual(len(self.calls), 1)
        endpoint, params = self.calls[0]
        self.assertEqual(endpoint, "notes/create")
        self.assertEqual(params["text"], specified.SPECIFIED_TEXT)
        self.assertEqual(params["visibility"], "specified")
        self.assertEqual(params["visibleUserIds"], ["actor1"])
        self.assertEqual(params["replyId"], "note1")
        self.assertTrue(specified.handle_item(self.store, item()))
        self.assertEqual(len(self.calls), 1)

    def test_reaction_is_blocked_without_a_reply(self):
        self.assertTrue(specified.handle_item(self.store, item(note_type="reaction")))
        self.assertEqual(self.calls, [])

    def test_failure_releases_the_dedupe_claim(self):
        with mock.patch.object(
            misskey_api,
            "api",
            side_effect=misskey_api.MisskeyApiError("failed"),
        ):
            with self.assertRaises(specified.SpecifiedReplyError):
                specified.handle_item(self.store, item())
        self.assertTrue(specified.handle_item(self.store, item()))
        self.assertEqual(len(self.calls), 1)

    def test_failure_releases_the_daily_slot(self):
        calls = []
        state = {"fail": True}

        def fake_api(endpoint, params, timeout=5, retry=True):
            if state["fail"]:
                state["fail"] = False
                raise misskey_api.MisskeyApiError("failed")
            calls.append((endpoint, params))
            return {}

        with mock.patch.object(config, "FIXED_REPLY_DAILY_LIMIT", 1):
            with mock.patch.object(misskey_api, "api", side_effect=fake_api):
                with self.assertRaises(specified.SpecifiedReplyError):
                    specified.handle_item(self.store, item(note_id="note1"))
                self.assertTrue(specified.handle_item(self.store, item(note_id="note1")))
                self.assertTrue(specified.handle_item(self.store, item(note_id="note2")))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]["replyId"], "note1")

    def test_unknown_outcome_keeps_claim_and_daily_slot(self):
        calls = []

        def fake_api(endpoint, params, timeout=5, retry=True):
            calls.append((endpoint, params))
            raise misskey_api.MisskeyApiError("timeout", outcome_unknown=True)

        with mock.patch.object(config, "FIXED_REPLY_DAILY_LIMIT", 1):
            with mock.patch.object(misskey_api, "api", side_effect=fake_api):
                with self.assertRaises(specified.SpecifiedReplyError):
                    specified.handle_item(self.store, item(note_id="note1"))
                self.assertTrue(specified.handle_item(self.store, item(note_id="note1")))
                self.assertTrue(specified.handle_item(self.store, item(note_id="note2")))
        self.assertEqual(len(calls), 1)

    def test_release_failure_still_raises_specified_error(self):
        with mock.patch.object(
            misskey_api,
            "api",
            side_effect=misskey_api.MisskeyApiError("failed"),
        ), mock.patch.object(
            self.store,
            "release_fixed_reply",
            side_effect=RuntimeError("release failed"),
        ):
            with self.assertRaises(specified.SpecifiedReplyError):
                specified.handle_item(self.store, item())


if __name__ == "__main__":
    unittest.main()
