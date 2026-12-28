import fcntl
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, health, sync
from mugi_runtime.store import JobStore


class HealthTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.store = JobStore(root / "jobs.sqlite3")
        self.patches = [
            mock.patch.object(config, "WORKER_LOCK", root / "worker.lock"),
            mock.patch.object(config, "NOTIFY_RETRY_PATH", root / "notify_retry.json"),
            mock.patch.object(config, "NOTIFY_DEAD_LETTER_PATH", root / "notify_dead_letter.json"),
            mock.patch.object(config, "SYNC_STATE_PATH", root / "sync_state.json"),
            mock.patch.object(config, "STREAM_STATUS_PATH", root / "stream_status.json"),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.store.close()
        self.tmp.cleanup()

    def test_health_payload_includes_worker_and_queue_metrics(self):
        self.store.enqueue("wander", "w1", {})
        self.store.enqueue("webhook", "h1", {})
        sync.write_sync_state(True)
        payload = health.health_payload(self.store, now=10**10)
        self.assertTrue(payload["ok"])
        self.assertIn("worker_alive", payload)
        self.assertIn("oldest_queued_age_sec", payload)
        self.assertIsNotNone(payload["last_wander_queued_at"])
        self.assertIn("last_self_improve_queued_at", payload)
        self.assertIn("last_memory_organize_queued_at", payload)
        self.assertEqual(payload["retry_queue_len"], 0)
        self.assertEqual(payload["dead_letter_len"], 0)
        self.assertTrue(payload["last_sync_ok"])
        self.assertFalse(payload["wander_circuit_open"])
        self.assertFalse(payload["stream_connected"])
        self.assertIsNone(payload["stream_last_event_at"])

    def test_stream_status_is_read_from_the_status_file(self):
        config.STREAM_STATUS_PATH.write_text(
            json.dumps(
                {
                    "connected": True,
                    "updated_at": 10**10 - 10,
                    "last_event_at": 10**10 - 20,
                    "last_error_at": None,
                }
            ),
            encoding="utf-8",
        )
        payload = health.health_payload(self.store, now=10**10)
        self.assertTrue(payload["stream_connected"])
        self.assertEqual(payload["stream_last_event_at"], 10**10 - 20)
        config.STREAM_STATUS_PATH.write_text(
            json.dumps(
                {
                    "connected": True,
                    "updated_at": 10**10 - 300,
                    "last_event_at": 10**10 - 20,
                    "last_error_at": None,
                }
            ),
            encoding="utf-8",
        )
        payload = health.health_payload(self.store, now=10**10)
        self.assertFalse(payload["stream_connected"])

    def test_circuit_opens_after_recent_failures(self):
        for index in range(5):
            job_id, _ = self.store.enqueue("webhook", f"h{index}", {})
            self.store.claim_next()
            self.store.mark_failed(job_id, "dsh failed")
        self.assertTrue(health.wander_circuit_open(self.store))

    def test_worker_alive_detects_the_worker_lock(self):
        with config.WORKER_LOCK.open("a+") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                self.assertTrue(health.worker_alive())
            finally:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        self.assertFalse(health.worker_alive())


if __name__ == "__main__":
    unittest.main()
