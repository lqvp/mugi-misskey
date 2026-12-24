import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, thread_sessions


class ThreadSessionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.state = root / "state"
        self.patches = [
            mock.patch.object(config, "STATE_DIR", self.state),
            mock.patch.object(config, "CACHE_DIR", self.state / "cache"),
            mock.patch.object(config, "LOG_DIR", self.state / "logs"),
            mock.patch.object(config, "THREAD_SESSIONS_FILE", self.state / "thread_sessions.json"),
            mock.patch.object(config, "THREAD_SESSION_TTL_DAYS", 14),
            mock.patch.object(config, "THREAD_SESSION_MAX", 500),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def test_remember_and_get_roundtrip(self):
        thread_sessions.remember("thread:root1", "session-1", now=1000)
        self.assertEqual(thread_sessions.get("thread:root1", now=1000), "session-1")
        self.assertEqual(
            config.THREAD_SESSIONS_FILE.stat().st_mode & 0o777,
            0o600,
        )

    def test_missing_thread_returns_none(self):
        self.assertIsNone(thread_sessions.get("thread:missing", now=1000))

    def test_expired_entry_is_pruned(self):
        thread_sessions.remember("thread:old", "session-old", now=1000)
        later = 1000 + config.THREAD_SESSION_TTL_DAYS * 86400 + 1
        self.assertIsNone(thread_sessions.get("thread:old", now=later))
        data = json.loads(config.THREAD_SESSIONS_FILE.read_text(encoding="utf-8"))
        self.assertEqual(data["sessions"], {})

    def test_map_keeps_only_the_most_recent_entries(self):
        with mock.patch.object(config, "THREAD_SESSION_MAX", 2):
            thread_sessions.remember("thread:a", "session-a", now=1)
            thread_sessions.remember("thread:b", "session-b", now=2)
            thread_sessions.remember("thread:c", "session-c", now=3)
            self.assertIsNone(thread_sessions.get("thread:a", now=3))
            self.assertEqual(thread_sessions.get("thread:b", now=3), "session-b")
            self.assertEqual(thread_sessions.get("thread:c", now=3), "session-c")

    def test_forget_removes_the_entry(self):
        thread_sessions.remember("thread:root1", "session-1", now=1000)
        thread_sessions.forget("thread:root1", now=1000)
        self.assertIsNone(thread_sessions.get("thread:root1", now=1000))

    def test_invalid_map_raises(self):
        config.THREAD_SESSIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
        config.THREAD_SESSIONS_FILE.write_text("not json", encoding="utf-8")
        with self.assertRaises(thread_sessions.ThreadSessionError):
            thread_sessions.get("thread:root1", now=1000)


if __name__ == "__main__":
    unittest.main()
