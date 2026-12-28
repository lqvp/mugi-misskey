import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import gate, misskey_api
from mugi_runtime.store import JobStore


class GateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = JobStore(Path(self.tmp.name) / "jobs.sqlite3")
        self.day = "2026-12-24"
        self.patches = [
            mock.patch.object(gate, "PRIVILEGED_USERS", {"owner-id": None}),
            mock.patch.object(gate, "RATE_LIMIT_EXEMPT_USERS", {"exempt-id": "exempt.example"}),
            mock.patch.object(
                gate, "DAILY_LIMIT_DISABLED_FILE", Path(self.tmp.name) / "disabled"
            ),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.store.close()
        self.tmp.cleanup()

    def test_privileged_skips_relation_and_limit(self):
        item = {"actor_id": "owner-id", "actor_host": None}
        with mock.patch.object(misskey_api, "api", side_effect=AssertionError("no api")):
            gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(self.store.daily_count(self.day, "owner-id"), 0)

    def test_mutual_user_takes_daily_slot(self):
        item = {"actor_id": "u1", "actor_host": None}
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": True, "isFollowed": True}
        ) as api:
            gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(api.call_args.args[0], "users/relation")
        self.assertEqual(self.store.daily_count(self.day, "u1"), 1)

    def test_not_mutual_is_dropped(self):
        item = {"actor_id": "u1", "actor_host": None}
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": True, "isFollowed": False}
        ):
            with self.assertRaises(gate.GateDrop) as ctx:
                gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(str(ctx.exception), "not-mutual")
        self.assertEqual(self.store.daily_count(self.day, "u1"), 0)

    def test_daily_limit_is_checked_before_relation(self):
        item = {"actor_id": "u1", "actor_host": None}
        for _ in range(gate.DAILY_LIMIT):
            self.assertTrue(self.store.take_daily_slot(self.day, "u1", gate.DAILY_LIMIT))
        with mock.patch.object(misskey_api, "api", side_effect=AssertionError("no api")):
            with self.assertRaises(gate.GateDrop) as ctx:
                gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(str(ctx.exception), "rate-limited")

    def test_relation_error_is_unavailable(self):
        item = {"actor_id": "u1", "actor_host": None}
        with mock.patch.object(
            misskey_api, "api", side_effect=misskey_api.MisskeyApiError("down")
        ):
            with self.assertRaises(gate.RelationCheckUnavailable):
                gate.check_note_hook(item, self.store, self.day)

    def test_exempt_user_skips_daily_limit_but_still_checks_mutual(self):
        item = {"actor_id": "exempt-id", "actor_host": "exempt.example"}
        for _ in range(gate.DAILY_LIMIT):
            self.assertTrue(
                self.store.take_daily_slot(self.day, "exempt-id", gate.DAILY_LIMIT)
            )
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": True, "isFollowed": True}
        ) as api:
            gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(api.call_args.args[0], "users/relation")
        self.assertEqual(self.store.daily_count(self.day, "exempt-id"), gate.DAILY_LIMIT)

    def test_daily_limit_disabled_file_lifts_limit(self):
        item = {"actor_id": "u1", "actor_host": None}
        for _ in range(gate.DAILY_LIMIT):
            self.assertTrue(self.store.take_daily_slot(self.day, "u1", gate.DAILY_LIMIT))
        gate.DAILY_LIMIT_DISABLED_FILE.write_text("")
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": True, "isFollowed": True}
        ) as api:
            gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(api.call_args.args[0], "users/relation")
        self.assertEqual(self.store.daily_count(self.day, "u1"), gate.DAILY_LIMIT)

    def test_daily_limit_disabled_file_still_checks_mutual(self):
        item = {"actor_id": "u1", "actor_host": None}
        gate.DAILY_LIMIT_DISABLED_FILE.write_text("")
        with mock.patch.object(
            misskey_api, "api", return_value={"isFollowing": True, "isFollowed": False}
        ):
            with self.assertRaises(gate.GateDrop) as ctx:
                gate.check_note_hook(item, self.store, self.day)
        self.assertEqual(str(ctx.exception), "not-mutual")


if __name__ == "__main__":
    unittest.main()
