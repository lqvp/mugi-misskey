import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, sync


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.repo = root / "memory"
        self.remote = root / "remote.git"
        self.repo.mkdir()
        git(self.repo, "init", "-b", "main")
        git(self.repo, "config", "user.name", "test")
        git(self.repo, "config", "user.email", "test@example.com")
        (self.repo / "state.json").write_text("{}\n", encoding="utf-8")
        git(self.repo, "add", "state.json")
        git(self.repo, "commit", "-m", "init")
        subprocess.run(["git", "init", "--bare", str(self.remote)], check=True, capture_output=True, text=True)
        git(self.repo, "remote", "add", "origin", str(self.remote))
        git(self.repo, "push", "-u", "origin", "main")
        self.patch = mock.patch.object(config, "MEMORY_DIR", self.repo)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def test_sync_commits_and_pushes(self):
        (self.repo / "state.json").write_text('{"since": "x"}\n', encoding="utf-8")
        self.assertTrue(sync.sync_memory())
        log = subprocess.run(
            ["git", "--git-dir", str(self.remote), "log", "--oneline", "-1", "main"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        self.assertIn("chore: sync mugi memory", log)

    def test_sync_without_changes_pushes_cleanly(self):
        self.assertFalse(sync.sync_memory())


if __name__ == "__main__":
    unittest.main()
