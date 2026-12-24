import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, dsh_runner


class DshRunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.state = root / "state"
        self.memory = root / "memory"
        self.memory.mkdir()
        self.script = root / "fake-dsh"
        self.script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "print(json.dumps({'type':'session','sessionId':'session-test'}))\n"
            "print(json.dumps({'type':'final','reason':{'kind':'completed'},'text':'OK'}))\n",
            encoding="utf-8",
        )
        self.script.chmod(0o755)
        self.patches = [
            mock.patch.object(config, "STATE_DIR", self.state),
            mock.patch.object(config, "CACHE_DIR", self.state / "cache"),
            mock.patch.object(config, "LOG_DIR", self.state / "logs"),
            mock.patch.object(config, "SESSION_FILE", self.state / "session_id"),
            mock.patch.object(config, "MEMORY_DIR", self.memory),
            mock.patch.object(config, "DSH_BIN", self.script),
            mock.patch.object(config, "DSH_HOME", root / "dsh-home"),
            mock.patch.object(config, "DSH_TIMEOUT_SECONDS", 30),
            mock.patch.object(config, "SESSION_MODE", "persistent"),
            mock.patch.object(config, "DRY_RUN", False),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        self.tmp.cleanup()

    def test_persistent_session_is_saved(self):
        result = dsh_runner.run_agent("hello", dry_run=False)
        self.assertEqual(result["session_id"], "session-test")
        self.assertEqual(config.SESSION_FILE.read_text(encoding="utf-8").strip(), "session-test")

    def test_dry_run_does_not_call_dsh(self):
        result = dsh_runner.run_agent("hello", dry_run=True)
        self.assertTrue(result["dry_run"])
        self.assertFalse(config.SESSION_FILE.exists())

    def test_failure_raises_agent_error(self):
        self.script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "print(json.dumps({'type':'session','sessionId':'session-bad'}))\n"
            "print(json.dumps({'type':'final','reason':{'kind':'error','error':{'message':'x'}}}))\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        with self.assertRaises(dsh_runner.AgentError):
            dsh_runner.run_agent("hello", dry_run=False)


if __name__ == "__main__":
    unittest.main()
