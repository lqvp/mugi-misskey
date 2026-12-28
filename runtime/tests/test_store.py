import tempfile
import threading
import unittest
import sqlite3
from pathlib import Path

from mugi_runtime.store import JobStore


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = JobStore(Path(self.tmp.name) / "jobs.sqlite3")

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def test_enqueue_deduplicates(self):
        first_id, first_created = self.store.enqueue("webhook", "webhook:note:1", {"items": []})
        second_id, second_created = self.store.enqueue("webhook", "webhook:note:1", {"items": []})
        self.assertTrue(first_created)
        self.assertIsNotNone(first_id)
        self.assertFalse(second_created)
        self.assertIsNone(second_id)
        self.assertEqual(self.store.counts()["queued"], 1)

    def test_claim_marks_running_and_recover_marks_failed(self):
        job_id, _ = self.store.enqueue("notify", "notify:slot", {"slot": "x"})
        claimed = self.store.claim_next()
        self.assertEqual(claimed["id"], job_id)
        self.assertEqual(claimed["status"], "running")
        self.assertEqual(claimed["payload"], {"slot": "x"})
        self.assertEqual(self.store.recover_running(), 1)
        self.assertEqual(self.store.counts()["failed"], 1)
        self.assertEqual(self.store.counts()["running"], 0)

    def test_mark_done(self):
        job_id, _ = self.store.enqueue("notify", "notify:slot2", {})
        self.store.claim_next()
        self.store.mark_done(job_id)
        self.assertEqual(self.store.counts()["done"], 1)

    def test_get_by_id_and_dedupe_key(self):
        job_id, _ = self.store.enqueue("notify", "notify:lookup", {"slot": "x"})
        self.assertEqual(self.store.get(job_id)["payload"], {"slot": "x"})
        self.assertEqual(self.store.get_by_dedupe_key("notify:lookup")["id"], job_id)
        self.assertIsNone(self.store.get(999999))
        self.assertIsNone(self.store.get_by_dedupe_key("notify:missing"))
        self.assertEqual(len(self.store.list_jobs()), 1)
        self.assertEqual(len(self.store.list_jobs("queued")), 1)
        self.assertEqual(len(self.store.list_jobs("done")), 0)

    def test_daily_slot_limit(self):
        day = "2026-12-24"
        self.assertTrue(self.store.take_daily_slot(day, "u1", 2))
        self.assertTrue(self.store.take_daily_slot(day, "u1", 2))
        self.assertFalse(self.store.take_daily_slot(day, "u1", 2))
        self.assertEqual(self.store.daily_count(day, "u1"), 2)

    def test_fixed_reply_slot_is_atomic_across_connections(self):
        day = "2026-12-24"
        other = JobStore(self.store.path)
        barrier = threading.Barrier(2)
        results = []

        def take(store):
            barrier.wait()
            results.append(store.take_fixed_reply_slot(day, "u1", 1))

        threads = [
            threading.Thread(target=take, args=(self.store,)),
            threading.Thread(target=take, args=(other,)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        other.close()
        self.assertEqual(sorted(results), [False, True])

    def test_claim_order_uses_kind_priority(self):
        self.store.enqueue("wander", "w1", {})
        self.store.enqueue("notify", "n1", {})
        self.store.enqueue("notify-thread", "nt1", {})
        self.store.enqueue("webhook", "h1", {})
        claimed = [self.store.claim_next()["kind"] for _ in range(4)]
        self.assertEqual(claimed, ["webhook", "notify-thread", "notify", "wander"])

    def test_maintenance_jobs_yield_to_conversation_and_wander(self):
        self.store.enqueue("self-improve", "si1", {})
        self.store.enqueue("memory-organize", "mo1", {})
        self.store.enqueue("wander", "w1", {})
        claimed = [self.store.claim_next()["kind"] for _ in range(3)]
        self.assertEqual(claimed, ["wander", "memory-organize", "self-improve"])

    def test_old_schema_is_migrated(self):
        db = Path(self.tmp.name) / "old.sqlite3"
        conn = sqlite3.connect(db)
        conn.executescript(
            """
            CREATE TABLE jobs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              kind TEXT NOT NULL,
              dedupe_key TEXT NOT NULL UNIQUE,
              payload TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'queued',
              created_at REAL NOT NULL,
              started_at REAL,
              finished_at REAL,
              error TEXT
            );
            """
        )
        conn.execute(
            "INSERT INTO jobs(kind, dedupe_key, payload, status, created_at) VALUES(?, ?, ?, 'queued', 1)",
            ("notify", "old", "{}"),
        )
        conn.commit()
        conn.close()
        store = JobStore(db)
        try:
            columns = {
                row["name"]
                for row in store._conn.execute("PRAGMA table_info(jobs)").fetchall()
            }
            self.assertIn("priority", columns)
            self.assertIn("sync_status", columns)
            self.assertIn("sync_error", columns)
            self.assertEqual(store.get_by_dedupe_key("old")["kind"], "notify")
        finally:
            store.close()

    def test_sync_failure_is_recorded_separately_from_job_status(self):
        job_id, _ = self.store.enqueue("webhook", "sync-1", {})
        self.store.claim_next()
        self.store.mark_done(job_id)
        self.store.mark_sync(job_id, "failed", "push failed")
        job = self.store.get(job_id)
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["sync_status"], "failed")
        self.assertEqual(job["sync_error"], "push failed")
        self.assertEqual(len(self.store.sync_failed_jobs()), 1)
        self.store.mark_sync(job_id, "ok")
        self.assertEqual(self.store.sync_failed_jobs(), [])


if __name__ == "__main__":
    unittest.main()
