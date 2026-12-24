import os
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from mugi_runtime import config, preflight, scheduler
from mugi_runtime.store import JobStore

ROOT = Path(__file__).resolve().parents[1]


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.patches = [
            mock.patch.object(config, "STATE_DIR", self.root),
            mock.patch.object(config, "DB_PATH", self.root / "jobs.sqlite3"),
            mock.patch.object(config, "NOTIFY_STATE_PATH", self.root / "notify_state.json"),
            mock.patch.object(config, "WANDER_STATE_PATH", self.root / "wander_state.json"),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def test_notify_enqueues_once_per_slot(self):
        now = datetime(2026, 12, 24, 0, 17, tzinfo=config.JST)
        with mock.patch.object(
            scheduler.notify_scan, "dispatch_notify", return_value="queued:2"
        ) as dispatch:
            self.assertEqual(scheduler.enqueue_notify(now), "queued:2")
            self.assertEqual(scheduler.enqueue_notify(now), "skipped")
        dispatch.assert_called_once()
        self.assertEqual(dispatch.call_args.kwargs["slot"], "2026-12-24-00")

    def test_notify_does_not_consume_slot_when_dispatch_fails(self):
        now = datetime(2026, 12, 24, 6, 17, tzinfo=config.JST)
        with mock.patch.object(
            scheduler.notify_scan, "dispatch_notify", side_effect=RuntimeError("scan failed")
        ):
            with self.assertRaises(RuntimeError):
                scheduler.enqueue_notify(now)
        self.assertFalse(config.NOTIFY_STATE_PATH.exists())

    def test_wander_skips_outside_hours(self):
        now = datetime(2026, 12, 24, 8, 0, tzinfo=config.JST)
        self.assertEqual(scheduler.enqueue_wander(now), "outside-hours")

    def test_wander_enqueues_when_preflight_runs(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=config.JST)
        with mock.patch.object(
            preflight, "run_wander", return_value={"run": True, "items": [{"timeline": "home"}]}
        ):
            self.assertEqual(scheduler.enqueue_wander(now), "queued")
        store = JobStore(config.DB_PATH)
        try:
            self.assertEqual(store.counts()["queued"], 1)
        finally:
            store.close()

    def test_wander_enqueues_with_the_real_preflight(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=config.JST)
        with mock.patch.object(config, "RUNTIME_DIR", ROOT), \
                mock.patch.dict(os.environ, {"WANDER_P_RUN": "1.0"}):
            self.assertEqual(scheduler.enqueue_wander(now), "queued")
        store = JobStore(config.DB_PATH)
        try:
            self.assertEqual(store.counts()["queued"], 1)
        finally:
            store.close()


if __name__ == "__main__":
    unittest.main()
