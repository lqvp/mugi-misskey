import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
