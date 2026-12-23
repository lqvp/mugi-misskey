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
            with patch.object(mk, "resolve_pending_replies") as resolve:
                self.assertEqual(mk.bump_affinity("@alice", 101)["@alice"]["score"], 100)
                self.assertEqual(mk.bump_affinity("@alice", set_score=-150)["@alice"]["score"], -100)
                self.assertEqual(mk.bump_affinity(mk.MASTER_ACCOUNT, -5)[mk.MASTER_ACCOUNT]["score"], 100)
                self.assertEqual(mk.bump_affinity(mk.MASTER_ACCOUNT, set_score=0)[mk.MASTER_ACCOUNT]["score"], 100)
                resolve.assert_called_once_with("@alice")

    def test_read_affinity_does_not_decay_or_write(self):
        entry = {"score": -2, "notes": "", "last": "2026-01-01T00:00:00Z"}
        with patch.object(mk, "_load", return_value={"users": {"@alice": entry}}), patch.object(mk, "_save") as save:
            with patch.object(mk, "datetime", wraps=mk.datetime) as clock:
                clock.now.return_value = mk.datetime.fromisoformat("2026-01-15T00:00:00+00:00")
                with patch("sys.argv", ["mk.py", "aff", "@alice"]), patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
                self.assertEqual(json.loads(out.getvalue())["@alice"], entry)
                save.assert_not_called()

    def test_affinity_accepts_negative_delta_after_note(self):
        args = ["mk.py", "aff", "@alice", "--note", "friendly conversation", "-3"]
        with patch("sys.argv", args), patch.object(mk, "bump_affinity", return_value={}) as bump:
            with patch("sys.stdout", new_callable=io.StringIO):
                mk.main()
            bump.assert_called_once_with("@alice", -3, "friendly conversation", set_score=None)

    def test_affinity_set_score_and_conflict_validation(self):
        with patch("sys.argv", ["mk.py", "aff", "@alice", "--set", "40", "--note", "owner override"]), \
             patch.object(mk, "bump_affinity", return_value={}) as bump, \
             patch("sys.stdout", new_callable=io.StringIO):
            mk.main()
            bump.assert_called_once_with("@alice", None, "owner override", set_score=40)
        for bad_args in (
            ["mk.py", "aff", "@alice", "5", "--set", "40"],
            ["mk.py", "aff", "@alice", "--note", "only note"],
        ):
            with self.subTest(args=bad_args), patch("sys.argv", bad_args), patch("sys.stderr", new_callable=io.StringIO):
                with self.assertRaises(SystemExit) as err:
                    mk.main()
                self.assertEqual(err.exception.code, 2)

    def test_reply_tracks_pending_replies_for_non_owner(self):
        lg = {"replied": [], "reactions": [], "pending_replies": []}

        def fake_api(endpoint, params=None, auth=True):
            if endpoint == "notes/show":
                return {"user": {"id": "user-1", "username": "alice", "host": None}}
            if endpoint == "users/relation":
                self.assertEqual(params, {"userId": "user-1"})
                return [{"isFollowing": True, "isFollowed": True}]
            if endpoint == "i":
                return {"username": "examplebot"}
            if endpoint == "notes/create":
                return {"createdNote": {"id": "reply-1"}}
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        with patch.object(mk, "ledger", return_value=lg), patch.object(mk, "_save") as save, \
             patch.object(mk, "api", side_effect=fake_api), patch.object(mk.time, "time", return_value=1_000.0), \
             patch("sys.argv", ["mk.py", "note", "hi", "--reply", "orig-1"]), \
             patch("sys.stdout", new_callable=io.StringIO):
            mk.main()
        self.assertEqual(lg["replied"], ["orig-1"])
        self.assertEqual(lg["pending_replies"], [{"note_id": "reply-1", "acct": "@alice", "t": 1_000.0, "resolved": False}])
        save.assert_called_once_with(mk.LEDGER, lg)

    def test_check_pending_replies_handles_responded_ignored_missing_and_recent(self):
        now = 200_000.0
        old = now - 25 * 3600
        recent = now - 2 * 3600
        lg = {
            "replied": [],
            "reactions": [],
            "pending_replies": [
                {"note_id": "n-recent", "acct": "@bob", "t": recent, "resolved": False},
                {"note_id": "n-owner", "acct": mk.MASTER_ACCOUNT, "t": old, "resolved": False},
                {"note_id": "n-resp", "acct": "@carol", "t": old, "resolved": False},
                {"note_id": "n-ign", "acct": "@dave", "t": old, "resolved": False},
                {"note_id": "n-miss", "acct": "@eve", "t": old, "resolved": False},
            ],
        }

        def fake_api(endpoint, params=None, auth=True):
            self.assertEqual(endpoint, "notes/show")
            nid = params["noteId"]
            if nid == "n-resp":
                return {"reactionCount": 1, "repliesCount": 0}
            if nid == "n-ign":
                return {"reactionCount": 0, "repliesCount": 0}
            if nid == "n-miss":
                raise mk.ApiError("HTTP 400", status=400, error_code="NO_SUCH_NOTE")
            raise AssertionError(f"unexpected noteId: {nid}")

        with patch.object(mk, "ledger", return_value=lg), patch.object(mk, "_save") as save, \
             patch.object(mk, "api", side_effect=fake_api), patch.object(mk.time, "time", return_value=now), \
             patch.object(mk, "bump_affinity") as bump:
            res = mk.check_pending_replies(hours=24, penalty=-2)
        self.assertEqual(res, [
            {"note_id": "n-resp", "acct": "@carol", "status": "responded"},
            {"note_id": "n-ign", "acct": "@dave", "status": "ignored", "delta": -2},
            {"note_id": "n-miss", "acct": "@eve", "status": "missing"},
        ])
        bump.assert_called_once_with("@dave", -2, note="リプライに24時間反応なし")
        self.assertFalse(lg["pending_replies"][0]["resolved"])
        self.assertTrue(all(x["resolved"] for x in lg["pending_replies"][1:]))
        self.assertTrue(lg["pending_replies"][3]["ignored"])
        save.assert_called_once_with(mk.LEDGER, lg)

    def test_ack_sends_reaction_without_ledger_guards(self):
        note = {"user": {"id": "user-1", "host": None}}
        relation = {"isFollowing": True, "isFollowed": True}
        with patch.object(mk, "api", side_effect=[note, relation, None] * 2) as api, \
             patch.object(mk, "ledger") as ledger, patch.object(mk, "_save") as save, \
             patch("sys.stdout", new_callable=io.StringIO):
            with patch("sys.argv", ["mk.py", "ack", "note-1"]):
                mk.main()
            with patch("sys.argv", ["mk.py", "ack", "note-2", ":arigato:"]):
                mk.main()
        self.assertEqual([c.args for c in api.call_args_list], [
            ("notes/show", {"noteId": "note-1"}),
            ("users/relation", {"userId": "user-1"}),
            ("notes/reactions/create", {"noteId": "note-1", "reaction": "👀"}),
            ("notes/show", {"noteId": "note-2"}),
            ("users/relation", {"userId": "user-1"}),
            ("notes/reactions/create", {"noteId": "note-2", "reaction": ":arigato:"}),
        ])
        ledger.assert_not_called()
        save.assert_not_called()

    def test_ack_and_reply_refuse_without_mutual_follow(self):
        note = {"user": {"id": "owner-id", "username": "owner", "host": "remote.example.com"}}
        for args in (["ack", "note-1"], ["note", "hi", "--reply", "note-1"]):
            for relation in ({"isFollowing": True}, [{"isFollowed": True}], [],
                             SystemExit("HTTP 403")):
                with self.subTest(command=args[0], relation=relation), \
                     patch.object(mk, "MASTER_ID", "owner-id"), \
                     patch.object(mk, "api", side_effect=[note, relation]) as api, \
                     patch.object(mk, "ledger", return_value={"replied": []}), \
                     patch.object(mk, "_save") as save, patch("sys.argv", ["mk.py", *args]):
                    error = "HTTP 403" if isinstance(relation, SystemExit) else "not a mutual follow"
                    with self.assertRaisesRegex(SystemExit, error):
                        mk.main()
                    self.assertEqual([c.args for c in api.call_args_list], [
                        ("notes/show", {"noteId": "note-1"}),
                        ("users/relation", {"userId": "owner-id"}),
                    ])
                    save.assert_not_called()

    def test_ack_and_reply_bypass_relation_for_local_owner_or_force(self):
        for force in (False, True):
            note = {"user": {"id": "user-1" if force else "owner-id", "username": "alice", "host": None}}
            for args, responses, write in (
                (["ack", "note-1"], [None], ("notes/reactions/create", {"noteId": "note-1", "reaction": "👀"})),
                (["note", "hi", "--reply", "note-1"], [{"username": "examplebot"}, {"createdNote": {"id": "reply-1"}}],
                 ("notes/create", {"visibility": "public", "text": "@alice hi", "replyId": "note-1"})),
            ):
                lg = {"replied": ["note-1"] if force else [], "pending_replies": []}
                with self.subTest(command=args[0], force=force), patch.object(mk, "MASTER_ID", "owner-id"), \
                     patch.object(mk, "api", side_effect=[note, *responses]) as api, \
                     patch.object(mk, "ledger", return_value=lg), patch.object(mk, "_save"), \
                     patch("sys.stdout", new_callable=io.StringIO), \
                     patch("sys.argv", ["mk.py", *args, *(["--force"] if force else [])]):
                    mk.main()
                    self.assertEqual(api.call_args.args, write)
                    self.assertNotIn("users/relation", [c.args[0] for c in api.call_args_list])

    def test_relation_accepts_user_id_and_defaults_missing_flags(self):
        with patch.object(mk, "api", return_value=[]) as api, \
             patch("sys.argv", ["mk.py", "relation", "user-1"]), \
             patch("sys.stdout", new_callable=io.StringIO) as stdout:
            mk.main()
        api.assert_called_once_with("users/relation", {"userId": "user-1"})
        self.assertEqual(json.loads(stdout.getvalue()), {
            "id": "user-1", "isFollowing": False, "isFollowed": False, "isMutual": False,
        })

    def test_relation_resolves_account_and_outputs_summary_or_raw_record(self):
        relation = {"id": "user-1", "isFollowing": True, "isFollowed": True, "isBlocking": False}
        for opts, expected in (([], {
            "id": "user-1", "isFollowing": True, "isFollowed": True, "isMutual": True,
        }), (["--raw"], relation)):
            with self.subTest(opts=opts), patch.object(mk, "api", side_effect=[{"id": "user-1"}, [relation]]) as api, \
                 patch("sys.argv", ["mk.py", *opts, "relation", "@alice@remote.example.com"]), \
                 patch("sys.stdout", new_callable=io.StringIO) as stdout:
                mk.main()
            self.assertEqual([c.args for c in api.call_args_list], [
                ("users/show", {"username": "alice", "host": "remote.example.com"}),
                ("users/relation", {"userId": "user-1"}),
            ])
            self.assertEqual(json.loads(stdout.getvalue()), expected)

    def test_react_keeps_existing_ack_unless_replace_ack(self):
        note_multi = {"user": {"id": "u1", "host": None}, "myReactions": ["👀"]}
        note_single = {"user": {"id": "u1", "host": None}, "myReaction": "👀"}
        empty_lg = {"replied": [], "reactions": [], "pending_replies": []}

        for label, note_obj, reaction, extra_args, expect_delete in (
            ("default keeps ack", note_multi, "👍", [], False),
            ("compat keep-ack keeps ack", note_multi, "👍", ["--keep-ack"], False),
            ("explicit replace removes ack", note_multi, "👍", ["--replace-ack"], True),
            ("explicit replace removes single ack", note_single, "👍", ["--replace-ack"], True),
            ("replace does not delete when reacting with ack", note_multi, "👀", ["--replace-ack"], False),
        ):
            with self.subTest(label=label):
                calls = []

                def fake_api(endpoint, params=None, auth=True):
                    calls.append((endpoint, params))
                    return note_obj if endpoint == "notes/show" else None

                with patch.object(mk, "api", side_effect=fake_api), \
                     patch.object(mk, "ledger", return_value=dict(empty_lg)), \
                     patch.object(mk, "_save"), \
                     patch("sys.argv", ["mk.py", "react", "note-1", reaction, *extra_args]), \
                     patch("sys.stdout", new_callable=io.StringIO):
                    mk.main()
                expected = [("notes/show", {"noteId": "note-1"})]
                if expect_delete:
                    expected.append(("notes/reactions/delete", {"noteId": "note-1", "reaction": "👀"}))
                expected.append(("notes/reactions/create", {"noteId": "note-1", "reaction": reaction}))
                self.assertEqual(calls, expected)

    def test_unreact_deletes_reaction_with_or_without_emoji(self):
        with patch.object(mk, "api", return_value=None) as api, patch("sys.stdout", new_callable=io.StringIO):
            with patch("sys.argv", ["mk.py", "unreact", "note-1"]):
                mk.main()
            with patch("sys.argv", ["mk.py", "unreact", "note-2", "👀"]):
                mk.main()
        self.assertEqual([c.args for c in api.call_args_list], [
            ("notes/reactions/delete", {"noteId": "note-1"}),
            ("notes/reactions/delete", {"noteId": "note-2", "reaction": "👀"}),
        ])


class Robustness(unittest.TestCase):
    def test_remote_same_username_is_not_self(self):
        author = {"username": "bot", "host": "remote.example.com"}
        self.assertEqual(mk.with_mention("hi", author, "bot"), "@bot@remote.example.com hi")

    def test_mention_prefix_requires_a_boundary(self):
        author = {"username": "alice", "host": None}
        self.assertEqual(mk.with_mention("@alice_sub hi", author, "bot"), "@alice @alice_sub hi")
        self.assertEqual(mk.with_mention("@alice\nhi", author, "bot"), "@alice\nhi")

    def test_pending_reply_transient_error_stays_unresolved(self):
        now = 200_000.0
        lg = {"replied": [], "reactions": [], "pending_replies": [
            {"note_id": "n-err", "acct": "@eve", "t": now - 25 * 3600, "resolved": False},
        ]}
        with patch.object(mk, "ledger", return_value=lg), patch.object(mk, "_save") as save, \
             patch.object(mk, "api", side_effect=mk.ApiError("HTTP 500", status=500)), \
             patch.object(mk.time, "time", return_value=now):
            res = mk.check_pending_replies(hours=24)
        self.assertEqual(res[0]["status"], "error")
        self.assertFalse(lg["pending_replies"][0]["resolved"])
        save.assert_not_called()

    def test_multipart_quote_escapes_header_parameter(self):
        self.assertEqual(mk.multipart_quote('a"b\\c\r\nd'), 'a\\"b\\\\cd')


    def test_upload_escapes_multipart_filename_header(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            path = pathlib.Path(td) / 'bad"na\nme.txt'
            path.write_bytes(b"x")
            requests = []

            def fake_send(req):
                requests.append(req)
                return {"id": "drive-file"}

            with patch.object(mk, "token", return_value="token"), patch.object(mk, "_send", side_effect=fake_send):
                mk.upload(str(path))
        self.assertIn(b'filename="bad\\"name.txt"', requests[0].data)

    def test_emoji_cache_write_is_atomic(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            cache = str(pathlib.Path(td) / "emojis.json")
            with patch.object(mk, "EMOJI_CACHE", cache), \
                 patch.object(mk, "api", return_value={"emojis": [{"name": "x"}]}):
                self.assertEqual(mk.emojis(0), [{"name": "x"}])
            self.assertTrue(pathlib.Path(cache).exists())
            self.assertFalse(pathlib.Path(cache + ".tmp").exists())



    def test_network_errors_are_retried_only_for_read_endpoints(self):
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b"{}"

        with patch.object(mk.urllib.request, "urlopen", side_effect=[mk.urllib.error.URLError("temporary"), Response()]) as open_, \
             patch.object(mk.time, "sleep"):
            self.assertEqual(mk.api("notes/show", {"noteId": "n"}, auth=False), {})
        self.assertEqual(open_.call_count, 2)

        with patch.object(mk, "token", return_value="token"), \
             patch.object(mk.urllib.request, "urlopen", side_effect=mk.urllib.error.URLError("lost after create")) as open_, \
             patch.object(mk.time, "sleep") as sleep:
            with self.assertRaises(mk.ApiError):
                mk.api("notes/create", {"text": "hello"})
        self.assertEqual(open_.call_count, 1)
        sleep.assert_not_called()

    def test_http_error_preserves_status_and_misskey_error_code(self):
        body = json.dumps({"error": {"code": "NO_SUCH_NOTE", "message": "No such note."}}).encode()
        err = mk.urllib.error.HTTPError("https://misskey.example.com/api/notes/show", 400, "Bad Request", None, io.BytesIO(body))
        req = mk.urllib.request.Request("https://misskey.example.com/api/notes/show", data=b"{}")
        with patch.object(mk.urllib.request, "urlopen", side_effect=err):
            with self.assertRaises(mk.ApiError) as raised:
                mk._send(req, retries=1)
        self.assertEqual(raised.exception.status, 400)
        self.assertEqual(raised.exception.error_code, "NO_SUCH_NOTE")

    def test_network_errors_are_retried(self):
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b"{}"

        req = mk.urllib.request.Request("https://misskey.example.com/api/x", data=b"{}")
        with patch.object(mk.urllib.request, "urlopen", side_effect=[mk.urllib.error.URLError("temporary"), Response()]) as open_, \
             patch.object(mk.time, "sleep") as sleep:
            self.assertEqual(mk._send(req, retry_network=True), {})
        self.assertEqual(open_.call_count, 2)
        sleep.assert_called_once_with(2)


if __name__ == "__main__":
    unittest.main()
