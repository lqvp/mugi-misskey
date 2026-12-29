import stat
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
        self.patch = mock.patch.object(config, "MEMORY_DIR", self.repo)
        self.patch.start()

        self.env_dir = root / "env"
        self.env_dir.mkdir()
        (self.env_dir / "dsh.env").write_text("TEST_VALUE=dummy\n", encoding="utf-8")
        (self.env_dir / "misskey.env").write_text(
            "MISSKEY_HOST=https://misskey.example.com\n", encoding="utf-8"
        )
        self.dsh_home = root / "dsh"
        (self.dsh_home / "profiles" / "mugi").mkdir(parents=True)
        (self.dsh_home / "profiles" / "web").mkdir(parents=True)
        (self.dsh_home / ".credentials.yaml").write_text("test: true\n", encoding="utf-8")
        (self.dsh_home / "profiles" / "mugi" / "cordis.patch.yml").write_text(
            "[]\n", encoding="utf-8"
        )
        (self.dsh_home / "profiles" / "mugi" / "package.json").write_text(
            "{}\n", encoding="utf-8"
        )
        (self.dsh_home / "profiles" / "web" / "cordis.patch.yml").write_text(
            "[]\n", encoding="utf-8"
        )
        self.env_patch = mock.patch.object(config, "ENV_DIR", self.env_dir)
        self.dsh_patch = mock.patch.object(config, "DSH_HOME", self.dsh_home)
        self.env_patch.start()
        self.dsh_patch.start()

        sync.sync_private_files()
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-m", "init")
        subprocess.run(
            ["git", "init", "--bare", "-b", "main", str(self.remote)],
            check=True,
            capture_output=True,
            text=True,
        )
        git(self.repo, "remote", "add", "origin", self.remote)
        git(self.repo, "push", "-u", "origin", "main")

    def tearDown(self):
        self.dsh_patch.stop()
        self.env_patch.stop()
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

    def test_sync_merges_upstream_and_pushes(self):
        upstream = Path(self.tmp.name) / "upstream"
        subprocess.run(["git", "clone", str(self.remote), str(upstream)], check=True, capture_output=True, text=True)
        git(upstream, "config", "user.name", "test")
        git(upstream, "config", "user.email", "test@example.com")
        (upstream / "upstream.md").write_text("upstream\n", encoding="utf-8")
        git(upstream, "add", "-A")
        git(upstream, "commit", "-m", "docs(memory): upstream")
        git(upstream, "push", "origin", "main")

        (self.repo / "state.json").write_text('{"since": "merged"}\n', encoding="utf-8")
        self.assertTrue(sync.sync_memory())

        files = subprocess.run(
            ["git", "--git-dir", str(self.remote), "ls-tree", "-r", "--name-only", "main"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.splitlines()
        self.assertIn("upstream.md", files)
        self.assertIn("state.json", files)

    def test_sync_aborts_conflicting_merge_without_pushing(self):
        upstream = Path(self.tmp.name) / "upstream-conflict"
        subprocess.run(["git", "clone", str(self.remote), str(upstream)], check=True, capture_output=True, text=True)
        git(upstream, "config", "user.name", "test")
        git(upstream, "config", "user.email", "test@example.com")
        (upstream / "state.json").write_text('{"upstream": true}\n', encoding="utf-8")
        git(upstream, "add", "-A")
        git(upstream, "commit", "-m", "docs(memory): conflicting upstream")
        git(upstream, "push", "origin", "main")
        before = subprocess.run(
            ["git", "--git-dir", str(self.remote), "rev-parse", "main"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

        (self.repo / "state.json").write_text('{"local": true}\n', encoding="utf-8")
        with self.assertRaisesRegex(sync.SyncError, r"conflicted: state\.json"):
            sync.sync_memory()

        after = subprocess.run(
            ["git", "--git-dir", str(self.remote), "rev-parse", "main"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        self.assertEqual(after, before)
        self.assertEqual((self.repo / "state.json").read_text(encoding="utf-8"), '{"local": true}\n')
        status = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=self.repo,
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        self.assertEqual(status, "")

    def test_sync_private_files_copies_env_and_dsh(self):
        env_file = self.repo / "private" / "env" / "dsh.env"
        self.assertEqual(env_file.read_text(encoding="utf-8"), "TEST_VALUE=dummy\n")
        self.assertEqual(stat.S_IMODE(env_file.stat().st_mode), 0o600)
        self.assertEqual(
            (self.repo / "private" / "dsh" / "credentials.yaml").read_text(encoding="utf-8"),
            "test: true\n",
        )
        self.assertTrue(
            (self.repo / "private" / "dsh" / "profiles" / "mugi" / "cordis.patch.yml").is_file()
        )
        self.assertTrue(
            (self.repo / "private" / "dsh" / "profiles" / "web" / "cordis.patch.yml").is_file()
        )

    def test_sync_commits_private_files(self):
        (self.env_dir / "dsh.env").write_text("TEST_VALUE=changed\n", encoding="utf-8")
        self.assertTrue(sync.sync_memory())
        names = subprocess.run(
            ["git", "--git-dir", str(self.remote), "show", "--name-only", "--format=", "main"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        self.assertIn("private/env/dsh.env", names)

    def test_trim_wander_state_keeps_the_latest_entries(self):
        path = self.repo / "files" / "misskey-social" / "wander.json"
        path.parent.mkdir(parents=True)
        path.write_text(
            '{"recent": [' + ",".join(f'{{"n": {index}}}' for index in range(205)) + "]}",
            encoding="utf-8",
        )
        self.assertTrue(sync.trim_wander_state())
        import json

        data = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(len(data["recent"]), 200)
        self.assertEqual(data["recent"][-1], {"n": 204})


if __name__ == "__main__":
    unittest.main()
