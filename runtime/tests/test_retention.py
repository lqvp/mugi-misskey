import os
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

from mugi_runtime import config, retention
from mugi_runtime.store import JobStore


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.patches = [
            mock.patch.object(config, "DB_PATH", self.root / "jobs.sqlite3"),
            mock.patch.object(config, "REPORT_DIR", self.root / "reports"),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def test_store_prune_removes_old_jobs_and_keeps_sync_failures(self):
        store = JobStore(config.DB_PATH)
        try:
            done_id, _ = store.enqueue("webhook", "done1", {})
            store.claim_next()
            store.mark_done(done_id)
            failed_id, _ = store.enqueue("webhook", "failed1", {})
            store.claim_next()
            store.mark_failed(failed_id, "failed")
            sync_id, _ = store.enqueue("webhook", "sync1", {})
            store.claim_next()
            store.mark_done(sync_id)
            store.mark_sync(sync_id, "failed", "push failed")
            store.claim_fixed_reply("fixed:1")
            store.take_fixed_reply_slot("2026-12-24", "user1", 3)
            store.take_daily_slot("2026-12-24", "user1", 10)
            counts = store.prune(
                done_before=time.time() + 100,
                failed_before=time.time() + 100,
                claim_before=time.time() + 100,
                day_before="9999-12-31",
            )
            self.assertEqual(counts["jobs_done"], 1)
            self.assertEqual(counts["jobs_failed"], 1)
            self.assertEqual(counts["fixed_replies"], 1)
            self.assertEqual(counts["rate_limits"], 1)
            self.assertEqual(counts["fixed_reply_limits"], 1)
            remaining = store.list_jobs()
            self.assertEqual([job["id"] for job in remaining], [sync_id])
        finally:
            store.close()

    def test_reports_are_pruned_by_age(self):
        now = config.jst_now()
        old = config.REPORT_DIR / "old.md"
        new = config.REPORT_DIR / "new.md"
        old.parent.mkdir(parents=True, exist_ok=True)
        old.write_text("old", encoding="utf-8")
        new.write_text("new", encoding="utf-8")
        old_ts = now.timestamp() - (config.RETENTION_REPORT_DAYS + 1) * 86400
        os.utime(old, (old_ts, old_ts))
        os.utime(new, (now.timestamp(), now.timestamp()))
        result = retention.prune(now=now)
        self.assertEqual(result["reports"], 1)
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())


if __name__ == "__main__":
    unittest.main()
