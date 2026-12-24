import importlib.util
import io
import json
import os
import pathlib
import sys
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("mk", pathlib.Path(__file__).parent.parent / "harness" / "mk.py")
mk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mk)


class ReadOnlySafety(unittest.TestCase):
    def setUp(self):
        self.old_reads = mk._read_calls
        self.old_notification_pages = mk._notification_pages
        self.old_scope = os.environ.get("MISSKEY_WRITE_SCOPE")
        mk._read_calls = 0
        mk._notification_pages = 0
        os.environ.pop("MISSKEY_WRITE_SCOPE", None)

    def tearDown(self):
        mk._read_calls = self.old_reads
        mk._notification_pages = self.old_notification_pages
        if self.old_scope is None:
            os.environ.pop("MISSKEY_WRITE_SCOPE", None)
        else:
            os.environ["MISSKEY_WRITE_SCOPE"] = self.old_scope

    def test_direct_write_endpoint_is_blocked_even_with_scope_env(self):
        with patch.dict(os.environ, {"MISSKEY_WRITE_SCOPE": "post"}), patch.object(mk, "_send") as send:
            with self.assertRaisesRegex(SystemExit, "direct API calls are read-only"):
                mk.api("notes/create", {"text": "offline"})
            with self.assertRaisesRegex(SystemExit, "direct API calls are read-only"):
                mk.api("following/create", {"userId": "offline"}, write_scope="post")
            send.assert_not_called()

    def test_write_scope_must_match_endpoint_and_operation(self):
        with patch.dict(os.environ, {"MISSKEY_WRITE_SCOPE": "reply"}):
            mk.require_write("reply")
            with self.assertRaises(SystemExit):
                mk.require_write("follow")
            with patch.object(mk, "_send", return_value={}) as send:
                mk.api("notes/create", {}, auth=False, write_scope="reply")
                with self.assertRaises(SystemExit):
                    mk.api("notes/create", {}, auth=False, write_scope="post")
                self.assertEqual(send.call_count, 1)

    def test_cli_api_cannot_write_even_when_scope_is_set(self):
        with patch.dict(os.environ, {"MISSKEY_WRITE_SCOPE": "post"}), \
             patch.object(sys, "argv", ["mk.py", "api", "notes/create", '{"text":"offline"}']), \
             patch.object(mk, "_send") as send:
            with self.assertRaisesRegex(SystemExit, "direct API calls are read-only"):
                mk.main()
            send.assert_not_called()

    def test_write_commands_are_disabled_by_default_before_api_reads(self):
        with patch.object(sys, "argv", ["mk.py", "react", "note-1", "👍"]), \
             patch.object(mk, "api") as api:
            with self.assertRaisesRegex(SystemExit, "writes are disabled"):
                mk.main()
            api.assert_not_called()

    def test_reads_stop_at_eight_calls(self):
        with patch.object(mk, "_send", return_value={}) as send:
            for _ in range(mk.READ_BUDGET):
                mk.api("i", auth=False)
            with self.assertRaisesRegex(SystemExit, "read budget"):
                mk.api("i", auth=False)
        self.assertEqual(send.call_count, mk.READ_BUDGET)

    def test_notifications_stop_at_three_pages_and_cap_page_size(self):
        with patch.object(mk, "_send", return_value=[]) as send:
            for _ in range(mk.NOTIFICATION_PAGE_BUDGET):
                mk.api("i/notifications", {"limit": 500}, auth=False)
            request = send.call_args.args[0]
            self.assertEqual(json.loads(request.data)["limit"], mk.PAGE_LIMIT)
            with self.assertRaisesRegex(SystemExit, "notification page budget"):
                mk.api("i/notifications", {"limit": 10}, auth=False)
        self.assertEqual(send.call_count, mk.NOTIFICATION_PAGE_BUDGET)

    def test_all_read_page_endpoints_are_clamped(self):
        with patch.object(mk, "_send", return_value=[]) as send:
            for endpoint in ("notes/timeline", "users/notes"):
                mk.api(endpoint, {"limit": 999}, auth=False)
        self.assertEqual([json.loads(c.args[0].data)["limit"] for c in send.call_args_list], [30, 30])

    def test_malformed_endpoint_is_rejected(self):
        with patch.object(mk, "_send") as send:
            with self.assertRaisesRegex(SystemExit, "malformed API endpoint"):
                mk.api("notes/../notes/create", auth=False)
            send.assert_not_called()

    def test_429_is_not_retried(self):
        req = mk.urllib.request.Request("https://example.invalid/api/i")
        error = mk.urllib.error.HTTPError(
            req.full_url, 429, "Too many requests", {}, io.BytesIO(b'{"error":{"code":"RATE_LIMIT"}}')
        )
        with patch.object(mk.urllib.request, "urlopen", side_effect=error) as urlopen:
            with self.assertRaises(mk.ApiError) as caught:
                mk._send(req)
        self.assertEqual(caught.exception.status, 429)
        self.assertEqual(caught.exception.error_code, "RATE_LIMIT")
        self.assertEqual(urlopen.call_count, 1)

    def test_duplicate_reaction_guard_is_not_bypassed_by_force_semantics(self):
        previous = {"replied": [], "reactions": [{"note": "note-1", "emoji": "👀"}], "pending_replies": []}
        with patch.object(mk, "ledger", return_value=previous):
            with self.assertRaisesRegex(SystemExit, "already recorded"):
                mk.check_duplicate_reaction("note-1", "👀")

    def test_upload_scope_is_checked_before_file_access_or_send(self):
        with patch.object(mk, "_send") as send:
            with self.assertRaisesRegex(SystemExit, "writes are disabled"):
                mk.upload("missing-file")
            send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
