import tempfile
import unittest
from pathlib import Path

from mugi_runtime import powercontext_sync


class PowerContextSyncTests(unittest.TestCase):
    def test_collects_shared_markdown_only(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "files/misskey-social/users").mkdir(parents=True)
            (root / "files/misskey-social/diary").mkdir(parents=True)
            (root / "repos").mkdir(parents=True)
            (root / "MEMORY.md").write_text("# Memory\n\n- Shared rule one.\n- Shared rule two.\n", encoding="utf-8")
            (root / "files/misskey-social/PLAYBOOK.md").write_text("# Playbook\n\n- Never leak tokens.\n", encoding="utf-8")
            (root / "files/misskey-social/feedback.md").write_text("# Feedback\n\n- Owner rule.\n", encoding="utf-8")
            (root / "files/misskey-social/persona.md").write_text("# Persona\n\n- Likes tea.\n", encoding="utf-8")
            (root / "files/misskey-social/users/u1.md").write_text("# User\n\n- private\n", encoding="utf-8")
            (root / "files/misskey-social/diary/2026-12-25.md").write_text("# Diary\n\n- secret diary\n", encoding="utf-8")
            (root / "repos/repo.md").write_text("# Repo\n\n- Repo fact.\n", encoding="utf-8")

            records = powercontext_sync.collect_records(root)
            texts = "\n".join(record.text for record in records)
            self.assertIn("Shared rule one.", texts)
            self.assertIn("Never leak tokens.", texts)
            self.assertIn("Owner rule.", texts)
            self.assertIn("Likes tea.", texts)
            self.assertIn("Repo fact.", texts)
            self.assertNotIn("private", texts)
            self.assertNotIn("secret diary", texts)
            self.assertTrue(any(record.kind == "constraint" for record in records))

    def test_skips_secret_like_lines(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "MEMORY.md").write_text(
                "# Memory\n\n- API_KEY=abcdefghijklmnop\n- Safe shared rule.\n",
                encoding="utf-8",
            )
            records = powercontext_sync.collect_records(root)
            texts = "\n".join(record.text for record in records)
            self.assertNotIn("API_KEY", texts)
            self.assertIn("Safe shared rule.", texts)

    def test_splits_long_text(self):
        text = "\n".join("x" * 100 for _ in range(200))
        parts = powercontext_sync._split_text(text)
        self.assertGreater(len(parts), 1)
        self.assertTrue(all(len(part.encode("utf-8")) <= powercontext_sync.MAX_BYTES for part in parts))


if __name__ == "__main__":
    unittest.main()
