import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from mugi_runtime import config, notify_scan
from mugi_runtime.store import JobStore


def _user(username="alice", host=None, is_bot=False):
    return {
        "id": f"id-{username}",
        "username": username,
        "host": host,
        "isBot": is_bot,
    }


def _notification(nid, typ, note_id=None, user=None, text="hello", reaction=None, renote_id=None, cw=None):
    note = None
    if note_id is not None:
        note = {
            "id": note_id,
            "text": text,
            "renoteId": renote_id,
            "cw": cw,
        }
    return {
        "id": nid,
        "type": typ,
        "user": user or _user(),
        "note": note,
        "reaction": reaction,
        "createdAt": "2026-12-24T05:00:00.000Z",
    }


class NotifyScanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.memory = self.root / "memory"
        self.memory.mkdir()
        self.patches = [
            mock.patch.object(config, "STATE_DIR", self.root),
            mock.patch.object(config, "DB_PATH", self.root / "jobs.sqlite3"),
            mock.patch.object(config, "NOTIFY_SCAN_PATH", self.root / "notify_scan.json"),
            mock.patch.object(config, "NOTIFY_RETRY_PATH", self.root / "notify_retry.json"),
            mock.patch.object(config, "NOTIFY_DEAD_LETTER_PATH", self.root / "notify_dead_letter.json"),
            mock.patch.object(config, "MEMORY_DIR", self.memory),
            mock.patch.object(config, "BOT_USERNAME", "examplebot"),
        ]
        for patch in self.patches:
            patch.start()
        self.store = JobStore(config.DB_PATH)

    def tearDown(self):
        self.store.close()
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def _write_legacy_state(self, since):
        path = self.memory / "files" / "misskey-social" / "state.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"since": since}), encoding="utf-8")

    def test_fetch_notifications_paginates_with_since_and_until(self):
        calls = []
        pages = [
            [{"id": "n4"}, {"id": "n3"}],
            [{"id": "n2"}],
        ]

        def fake_api(endpoint, params, **kwargs):
            calls.append((endpoint, params))
            return pages[len(calls) - 1]

        with mock.patch.object(notify_scan.misskey_api, "api", side_effect=fake_api):
            items = notify_scan.fetch_notifications("n1", limit=2)
        self.assertEqual([item["id"] for item in items], ["n4", "n3", "n2"])
        self.assertEqual(calls[0], ("i/notifications", {"limit": 2, "sinceId": "n1"}))
        self.assertEqual(
            calls[1],
            ("i/notifications", {"limit": 2, "sinceId": "n1", "untilId": "n3"}),
        )

    def test_fetch_notifications_rejects_too_many_pages(self):
        with mock.patch.object(
            notify_scan.misskey_api,
            "api",
            return_value=[{"id": "n2"}, {"id": "n1"}],
        ):
            with self.assertRaises(notify_scan.NotifyScanError):
                notify_scan.fetch_notifications("n0", limit=2, max_pages=2)

    def test_group_notifications_separates_threads_and_other(self):
        notifications = [
            _notification("n4", "mention", note_id="note1"),
            _notification("n3", "reply", note_id="note2"),
            _notification("n2", "follow", note_id=None),
            _notification("n1", "reaction", note_id="note3", reaction="👍"),
        ]
        with mock.patch.object(
            notify_scan.preflight,
            "resolve_thread_root",
            side_effect=lambda note_id: "rootA" if note_id in {"note1", "note2"} else "rootB",
        ):
            threads, other = notify_scan.group_notifications(notifications)
        self.assertEqual(list(threads), ["rootA"])
        self.assertEqual([item["notification_id"] for item in threads["rootA"]], ["n4", "n3"])
        self.assertTrue(all(item["thread_root_id"] == "rootA" for item in threads["rootA"]))
        self.assertEqual([item["type"] for item in other], ["follow", "reaction"])
        self.assertEqual(other[1]["reaction"], "👍")

    def test_group_notifications_normalizes_quote_renote(self):
        notification = _notification(
            "n1",
            "renote",
            note_id="note4",
            text="quote",
            renote_id="target",
        )
        with mock.patch.object(notify_scan.preflight, "resolve_thread_root", return_value="rootQ"):
            threads, other = notify_scan.group_notifications([notification])
        self.assertEqual(list(threads), ["rootQ"])
        self.assertEqual(threads["rootQ"][0]["type"], "quote")
        self.assertEqual(other, [])

    def test_group_notifications_skips_bots_and_self(self):
        notifications = [
            _notification("n3", "mention", note_id="note1", user=_user("bot", is_bot=True)),
            _notification("n2", "mention", note_id="note2", user=_user("examplebot")),
            _notification("n1", "mention", note_id="note3", user=_user("alice")),
        ]
        with mock.patch.object(notify_scan.preflight, "resolve_thread_root", return_value="rootA"):
            threads, other = notify_scan.group_notifications(notifications)
        self.assertEqual(len(threads["rootA"]), 1)
        self.assertEqual(threads["rootA"][0]["actor"], "@alice")
        self.assertEqual(other, [])

    def test_dispatch_creates_thread_jobs_and_pending_batch(self):
        self._write_legacy_state("n0")
        notifications = [
            _notification("n3", "follow", note_id=None),
            _notification("n2", "reply", note_id="note2"),
            _notification("n1", "mention", note_id="note1"),
        ]
        with mock.patch.object(
            notify_scan.misskey_api, "api", return_value=notifications
        ), mock.patch.object(
            notify_scan.preflight, "resolve_thread_root", return_value="rootA"
        ):
            result = notify_scan.dispatch_notify(
                self.store,
                slot="2026-12-24-06",
                now=datetime(2026, 12, 24, 6, 0, tzinfo=config.JST),
            )
        self.assertEqual(result, "queued:2")
        state = notify_scan.load_state()
        self.assertEqual(state["since"], "n0")
        self.assertEqual(state["pending"]["next_since"], "n3")
        jobs = state["pending"]["jobs"]
        self.assertEqual(len(jobs), 2)
        kinds = {job["kind"] for job in jobs}
        self.assertEqual(kinds, {"notify-thread", "notify"})
        thread_job = next(job for job in jobs if job["kind"] == "notify-thread")
        self.assertEqual(thread_job["payload"]["session_key"], "thread:rootA")
        self.assertEqual(
            [item["notification_id"] for item in thread_job["payload"]["items"]],
            ["n2", "n1"],
        )
        stored = self.store.get(thread_job["job_id"])
        self.assertEqual(stored["status"], "queued")
        self.assertEqual(notify_scan.load_retries(), [])

    def test_dispatch_resolves_pending_and_advances_cursor(self):
        self._write_legacy_state("n0")
        notifications = [_notification("n1", "mention", note_id="note1")]
        with mock.patch.object(
            notify_scan.misskey_api, "api", return_value=notifications
        ), mock.patch.object(
            notify_scan.preflight, "resolve_thread_root", return_value="rootA"
        ):
            notify_scan.dispatch_notify(self.store, slot="slot1", now=None)
        state = notify_scan.load_state()
        for entry in state["pending"]["jobs"]:
            self.store.mark_done(entry["job_id"])
        with mock.patch.object(notify_scan.misskey_api, "api", return_value=[]):
            result = notify_scan.dispatch_notify(self.store, slot="slot2", now=None)
        self.assertEqual(result, "no-notifications")
        state = notify_scan.load_state()
        self.assertEqual(state["since"], "n1")
        self.assertIsNone(state["pending"])

    def test_dispatch_moves_failed_pending_job_to_retry(self):
        self._write_legacy_state("n0")
        notifications = [
            _notification("n2", "follow", note_id=None),
            _notification("n1", "mention", note_id="note1"),
        ]
        with mock.patch.object(
            notify_scan.misskey_api, "api", return_value=notifications
        ), mock.patch.object(
            notify_scan.preflight, "resolve_thread_root", return_value="rootA"
        ):
            notify_scan.dispatch_notify(self.store, slot="slot1", now=None)
        state = notify_scan.load_state()
        for entry in state["pending"]["jobs"]:
            if entry["kind"] == "notify-thread":
                self.store.mark_failed(entry["job_id"], "dsh failed")
            else:
                self.store.mark_done(entry["job_id"])
        with mock.patch.object(notify_scan.misskey_api, "api", return_value=[]):
            result = notify_scan.dispatch_notify(self.store, slot="slot2", now=None)
        self.assertEqual(result, "no-notifications")
        state = notify_scan.load_state()
        self.assertEqual(state["since"], "n2")
        self.assertIsNone(state["pending"])
        retries = notify_scan.load_retries()
        self.assertEqual(len(retries), 1)
        self.assertEqual(retries[0]["attempts"], 1)
        due = retries[0]["next_retry_at"] + 1
        with mock.patch.object(notify_scan.time, "time", return_value=due):
            self.assertEqual(notify_scan.enqueue_retries(self.store), 1)
        self.assertEqual(notify_scan.load_retries(), [])
        retry_jobs = [
            job
            for job in self.store.list_jobs()
            if job["dedupe_key"].startswith("notify-retry:")
        ]
        self.assertEqual(len(retry_jobs), 1)
        self.assertEqual(retry_jobs[0]["kind"], "notify-thread")

    def test_dispatch_returns_pending_when_jobs_are_running(self):
        self._write_legacy_state("n0")
        notifications = [_notification("n1", "mention", note_id="note1")]
        with mock.patch.object(
            notify_scan.misskey_api, "api", return_value=notifications
        ), mock.patch.object(
            notify_scan.preflight, "resolve_thread_root", return_value="rootA"
        ):
            notify_scan.dispatch_notify(self.store, slot="slot1", now=None)
        with mock.patch.object(
            notify_scan.misskey_api, "api", side_effect=AssertionError("should not fetch")
        ):
            result = notify_scan.dispatch_notify(self.store, slot="slot2", now=None)
        self.assertEqual(result, "pending")
        self.assertIsNotNone(notify_scan.load_state()["pending"])

    def test_dispatch_initializes_from_legacy_state(self):
        self._write_legacy_state("n0")
        with mock.patch.object(notify_scan.misskey_api, "api", return_value=[]):
            result = notify_scan.dispatch_notify(self.store, slot="slot1", now=None)
        self.assertEqual(result, "no-notifications")
        self.assertEqual(notify_scan.load_state()["since"], "n0")

    def test_dispatch_initializes_fresh_cursor_without_processing(self):
        with mock.patch.object(
            notify_scan.misskey_api, "api", return_value=[{"id": "n9"}]
        ):
            result = notify_scan.dispatch_notify(self.store, slot="slot1", now=None)
        self.assertEqual(result, "initialized")
        self.assertEqual(notify_scan.load_state()["since"], "n9")
        self.assertEqual(self.store.counts()["queued"], 0)

    def test_record_retry_dedupes(self):
        payload = {"session_key": "thread:root1", "items": [{"notification_id": "n1"}]}
        notify_scan.record_retry("notify-thread", payload, "first")
        notify_scan.record_retry("notify-thread", payload, "second")
        retries = notify_scan.load_retries()
        self.assertEqual(len(retries), 1)
        self.assertEqual(retries[0]["error"], "second")

    def test_retry_backoff_attempts_and_dead_letter(self):
        payload = {"items": [{"notification_id": "n1"}]}
        with mock.patch.object(notify_scan.time, "time", return_value=1000):
            notify_scan.record_retry("notify", payload, "first")
        retries = notify_scan.load_retries()
        self.assertEqual(len(retries), 1)
        self.assertEqual(retries[0]["attempts"], 1)
        self.assertGreater(retries[0]["next_retry_at"], 1000)

        with mock.patch.object(notify_scan.time, "time", return_value=1000):
            self.assertEqual(notify_scan.enqueue_retries(self.store), 0)
        with mock.patch.object(notify_scan.time, "time", return_value=2000):
            self.assertEqual(notify_scan.enqueue_retries(self.store), 1)
        job = self.store.claim_next()
        self.assertIsNotNone(job)
        self.assertEqual(job["payload"]["retry_attempt"], 1)

        with mock.patch.object(notify_scan.time, "time", return_value=2000):
            notify_scan.record_retry(job["kind"], job["payload"], "second")
        self.assertEqual(notify_scan.load_retries()[0]["attempts"], 2)

        with mock.patch.object(notify_scan.time, "time", return_value=3000):
            notify_scan.record_retry(
                "notify",
                {"items": [{"notification_id": "n1"}], "retry_attempt": 3},
                "fourth",
            )
        self.assertEqual(notify_scan.load_retries(), [])
        dead = notify_scan.load_dead_letters()
        self.assertEqual(len(dead), 1)
        self.assertEqual(dead[0]["attempts"], 4)


if __name__ == "__main__":
    unittest.main()
