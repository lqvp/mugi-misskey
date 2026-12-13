import importlib.util
import io
import json
import pathlib
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("mk", pathlib.Path(__file__).parent.parent / "harness" / "mk.py")
mk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mk)


class WithMention(unittest.TestCase):
    def test_local_user(self):
        self.assertEqual(mk.with_mention("hi", {"username": "alice", "host": None}, "bot"), "@alice hi")

    def test_remote_user(self):
        self.assertEqual(mk.with_mention("hi", {"username": "bob", "host": "example.net"}, "bot"), "@bob@example.net hi")

    def test_already_mentioned(self):
        self.assertEqual(mk.with_mention("@alice hi", {"username": "alice", "host": None}, "bot"), "@alice hi")

    def test_self_reply(self):
        self.assertEqual(mk.with_mention("hi", {"username": "bot", "host": None}, "bot"), "hi")

    def test_no_text(self):
        self.assertIsNone(mk.with_mention(None, {"username": "alice", "host": None}, "bot"))


class EmojiMatch(unittest.TestCase):
    EMOJI = {"name": "arigato", "aliases": ["thanks"], "category": "Kotoba"}
    NSFW = {"name": "etchi", "aliases": [], "category": "えちげーと"}
    SENSITIVE = {"name": "warn", "aliases": [], "category": "Kotoba", "isSensitive": True}

    def test_name_match(self):
        self.assertTrue(mk.emoji_match(self.EMOJI, ["ariga"]))

    def test_alias_and_category_match(self):
        self.assertTrue(mk.emoji_match(self.EMOJI, ["thanks"], "koto"))

    def test_case_insensitive(self):
        self.assertTrue(mk.emoji_match(self.EMOJI, ["ARIGATO"]))

    def test_all_queries_must_match(self):
        self.assertFalse(mk.emoji_match(self.EMOJI, ["ariga", "nope"]))

    def test_category_filter(self):
        self.assertFalse(mk.emoji_match(self.EMOJI, ["ariga"], "blob"))

    def test_no_category_on_emoji(self):
        e = {"name": "plain", "aliases": []}
        self.assertTrue(mk.emoji_match(e, ["plain"]))
        self.assertFalse(mk.emoji_match(e, ["plain"], "blob"))


class IsNsfw(unittest.TestCase):
    def test_sensitive_flag(self):
        self.assertTrue(mk.is_nsfw(EmojiMatch.SENSITIVE))

    def test_etchi_category(self):
        self.assertTrue(mk.is_nsfw(EmojiMatch.NSFW))

    def test_normal(self):
        self.assertFalse(mk.is_nsfw(EmojiMatch.EMOJI))


class Token(unittest.TestCase):
    def test_missing_token_exits(self):
        env = mk.os.environ
        saved = {k: env.pop(k) for k in ("MISSKEY_MUGI_TOKEN", "MISSKEY_TOKEN") if k in env}
        try:
            with self.assertRaises(SystemExit):
                mk.token()
        finally:
            env.update(saved)


class Timeline(unittest.TestCase):
    def test_only_home_timeline_can_be_requested(self):
        with patch.object(mk, "api", return_value=[]) as api, patch("sys.stdout", new_callable=io.StringIO):
            for args in (["tl"], ["tl", "home", "-n", "30"]):
                with patch("sys.argv", ["mk.py", "--raw", *args]):
                    mk.main()
            self.assertEqual([c.args for c in api.call_args_list], [
                ("notes/timeline", {"limit": 20}), ("notes/timeline", {"limit": 30}),
            ])
            api.reset_mock()
            for kind in ("local", "hybrid", "global"):
                with self.subTest(kind=kind), patch("sys.argv", ["mk.py", "tl", kind]), patch("sys.stderr", new_callable=io.StringIO):
                    with self.assertRaises(SystemExit) as error:
                        mk.main()
                    self.assertEqual(error.exception.code, 2)
            api.assert_not_called()

    def test_raw_api_cannot_call_non_home_timelines(self):
        with patch.object(mk, "_send") as send:
            for kind in ("local", "hybrid", "global"):
                with self.subTest(kind=kind):
                    with self.assertRaisesRegex(SystemExit, "only the home timeline"):
                        mk.api(f"/notes/{kind}-timeline", auth=False)
            send.assert_not_called()


class SocialGuards(unittest.TestCase):
    def test_reply_already_in_ledger_is_refused_before_any_api_call(self):
        with patch.object(mk, "ledger", return_value={"replied": ["note-example"]}):
            with patch.object(mk, "api") as api, patch("sys.argv", ["mk.py", "note", "hello", "--reply", "note-example"]):
                with self.assertRaisesRegex(SystemExit, "already replied"):
                    mk.main()
                api.assert_not_called()

    def test_recent_reaction_is_refused(self):
        note = {"user": {"id": "example-user", "host": None}}
        history = {"reactions": [{"emoji": "👍", "user": "example-user", "t": 100_000}]}
        with patch.object(mk, "ledger", return_value=history), patch.object(mk.time, "time", return_value=100_001):
            with self.assertRaisesRegex(SystemExit, "last 5 reactions"):
                mk.check_reaction(note, "👍", False)
            with self.assertRaisesRegex(SystemExit, "within 3h"):
                mk.check_reaction(note, "🎉", False)
            mk.check_reaction(note, "👍", True)

    def test_affinity_is_clamped_and_owner_is_pinned(self):
        with patch.object(mk, "_load", return_value={"users": {}}), patch.object(mk, "_save"):
            self.assertEqual(mk.bump_affinity("@alice", 101)["@alice"]["score"], 100)
            self.assertEqual(mk.bump_affinity(mk.MASTER_ACCOUNT, -5)[mk.MASTER_ACCOUNT]["score"], 100)

    def test_read_affinity_applies_idle_weeks_without_writing(self):
        entry = {"score": -2, "notes": "", "last": "2026-01-01T00:00:00Z"}
        with patch.object(mk, "_load", return_value={"users": {"@alice": entry}}), patch.object(mk, "_save") as save:
            with patch.object(mk, "datetime", wraps=mk.datetime) as clock:
                clock.now.return_value = mk.datetime.fromisoformat("2026-01-15T00:00:00+00:00")
                with patch("sys.argv", ["mk.py", "aff", "@alice"]), patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
                self.assertEqual(json.loads(out.getvalue())["@alice"], {**entry, "score": 0})
                self.assertEqual(entry["score"], -2)
                save.assert_not_called()

    def test_affinity_accepts_negative_delta_after_note(self):
        args = ["mk.py", "aff", "@alice", "--note", "friendly conversation", "-3"]
        with patch("sys.argv", args), patch.object(mk, "bump_affinity", return_value={}) as bump:
            with patch("sys.stdout", new_callable=io.StringIO):
                mk.main()
            bump.assert_called_once_with("@alice", -3, "friendly conversation")


if __name__ == "__main__":
    unittest.main()
