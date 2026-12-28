import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, dsh_runner, thread_sessions


class DshRunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.state = root / "state"
        self.memory = root / "memory"
        self.memory.mkdir()
        self.argv_log = root / "argv.log"
        self.prompt_log = root / "prompt.log"
        self.context_log = root / "context.log"
        self.script = root / "fake-dsh"
        self.script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            f"open({str(self.argv_log)!r}, 'a', encoding='utf-8').write(json.dumps(sys.argv) + '\\n')\n"
            f"open({str(self.prompt_log)!r}, 'a', encoding='utf-8').write(sys.stdin.read() + '\\n---\\n')\n"
            f"open({str(self.context_log)!r}, 'a', encoding='utf-8').write(json.dumps(dict(cwd=os.getcwd(), memory=os.environ.get('MUGI_MEMORY_DIR'), maintenance=os.environ.get('MUGI_MAINTENANCE_MODE'))) + '\\n')\n"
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
            mock.patch.object(config, "THREAD_SESSIONS_FILE", self.state / "thread_sessions.json"),
            mock.patch.object(config, "THREAD_SESSION_TTL_DAYS", 14),
            mock.patch.object(config, "THREAD_SESSION_MAX", 500),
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
        self.assertEqual(result["prompt_chars"], len("hello"))
        self.assertIn("duration_ms", result)
        self.assertEqual(config.SESSION_FILE.read_text(encoding="utf-8").strip(), "session-test")

    def test_prompt_is_passed_via_stdin(self):
        dsh_runner.run_agent("hello via stdin", dry_run=False)
        calls = self._argv_calls()
        self.assertEqual(calls[-1][-1], "-")
        self.assertIn("hello via stdin", self.prompt_log.read_text(encoding="utf-8"))

    def test_debug_log_rotation_keeps_the_newest_100(self):
        config.ensure_state_dirs()
        for index in range(105):
            (config.LOG_DIR / f"dsh-20200101T000000-{index}.log").write_text(
                "old", encoding="utf-8"
            )
        dsh_runner._write_debug_log(1, "out", "err")
        logs = list(config.LOG_DIR.glob("dsh-*.log"))
        self.assertLessEqual(len(logs), 100)

    def _argv_calls(self):
        if not self.argv_log.exists():
            return []
        return [
            json.loads(line)
            for line in self.argv_log.read_text(encoding="utf-8").splitlines()
            if line
        ]

    def test_thread_mode_creates_and_resumes_a_thread_session(self):
        with mock.patch.object(config, "SESSION_MODE", "thread"):
            first = dsh_runner.run_agent(
                "hello",
                dry_run=False,
                session_key="thread:root1",
            )
            second = dsh_runner.run_agent(
                "hello again",
                dry_run=False,
                session_key="thread:root1",
            )
        self.assertEqual(first["session_id"], "session-test")
        self.assertEqual(second["session_id"], "session-test")
        calls = self._argv_calls()
        self.assertEqual(len(calls), 2)
        self.assertNotIn("--session-id", calls[0])
        self.assertIn("--session-id", calls[1])
        self.assertEqual(calls[1][calls[1].index("--session-id") + 1], "session-test")
        self.assertEqual(
            thread_sessions.get("thread:root1"),
            "session-test",
        )

    def test_thread_mode_uses_a_fresh_session_for_another_thread(self):
        with mock.patch.object(config, "SESSION_MODE", "thread"):
            dsh_runner.run_agent("one", dry_run=False, session_key="thread:root1")
            dsh_runner.run_agent("two", dry_run=False, session_key="thread:root2")
        calls = self._argv_calls()
        self.assertNotIn("--session-id", calls[0])
        self.assertNotIn("--session-id", calls[1])

    def test_thread_mode_retries_fresh_when_the_saved_session_is_missing(self):
        self.script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            f"open({str(self.argv_log)!r}, 'a', encoding='utf-8').write(json.dumps(sys.argv) + '\\n')\n"
            "if '--session-id' in sys.argv and sys.argv[sys.argv.index('--session-id') + 1] == 'session-missing':\n"
            "    print(json.dumps({'type':'error','message':'session \\\"session-missing\\\" does not exist; omit --session-id to start a new Session'}))\n"
            "    sys.exit(1)\n"
            "print(json.dumps({'type':'session','sessionId':'session-new'}))\n"
            "print(json.dumps({'type':'final','reason':{'kind':'completed'},'text':'OK'}))\n",
            encoding="utf-8",
        )
        self.script.chmod(0o755)
        thread_sessions.remember("thread:root1", "session-missing", now=time.time())
        with mock.patch.object(config, "SESSION_MODE", "thread"):
            result = dsh_runner.run_agent("hello", dry_run=False, session_key="thread:root1")
        self.assertEqual(result["session_id"], "session-new")
        self.assertEqual(thread_sessions.get("thread:root1"), "session-new")
        calls = self._argv_calls()
        self.assertEqual(len(calls), 2)
        self.assertIn("--session-id", calls[0])
        self.assertNotIn("--session-id", calls[1])

    def test_thread_mode_does_not_save_a_failed_session(self):
        self.script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "print(json.dumps({'type':'session','sessionId':'session-bad'}))\n"
            "print(json.dumps({'type':'final','reason':{'kind':'error'}}))\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        self.script.chmod(0o755)
        with mock.patch.object(config, "SESSION_MODE", "thread"):
            with self.assertRaises(dsh_runner.AgentError):
                dsh_runner.run_agent("hello", dry_run=False, session_key="thread:root1")
        self.assertIsNone(thread_sessions.get("thread:root1"))

    def test_harness_dirs_are_added_to_the_dsh_command(self):
        harness = Path(self.tmp.name) / "harness"
        harness.mkdir()
        missing = Path(self.tmp.name) / "missing"
        with mock.patch.object(config, "HARNESS_DIRS", (harness, missing)):
            dsh_runner.run_agent("hello", dry_run=False, add_dirs=config.HARNESS_DIRS)
        calls = self._argv_calls()
        self.assertEqual(len(calls), 1)
        args = calls[0]
        dirs = [args[i + 1] for i, value in enumerate(args) if value == "--add-dir"]
        self.assertIn(str(config.CACHE_DIR), dirs)
        self.assertIn(str(harness), dirs)
        self.assertNotIn(str(missing), dirs)

    def test_harness_dirs_are_not_added_by_default(self):
        harness = Path(self.tmp.name) / "harness"
        harness.mkdir()
        with mock.patch.object(config, "HARNESS_DIRS", (harness,)):
            dsh_runner.run_agent("hello", dry_run=False)
        args = self._argv_calls()[0]
        dirs = [args[i + 1] for i, value in enumerate(args) if value == "--add-dir"]
        self.assertNotIn(str(harness), dirs)

    def test_maintenance_lane_uses_its_workspace_and_environment(self):
        workspace = Path(self.tmp.name) / "maintenance"
        workspace.mkdir()
        harness = Path(self.tmp.name) / "harness"
        harness.mkdir()
        with mock.patch.object(config, "HARNESS_DIRS", (harness,)):
            dsh_runner.run_agent(
                "hello",
                dry_run=False,
                workspace=workspace,
                add_dirs=(self.memory,),
                memory_dir=self.memory,
                maintenance=True,
                fresh=True,
                timeout=12,
            )
        context = json.loads(self.context_log.read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual(Path(context["cwd"]), workspace)
        self.assertEqual(context["memory"], str(self.memory))
        self.assertEqual(context["maintenance"], "1")
        args = self._argv_calls()[-1]
        dirs = [args[i + 1] for i, value in enumerate(args) if value == "--add-dir"]
        self.assertIn(str(config.CACHE_DIR), dirs)
        self.assertIn(str(self.memory), dirs)
        self.assertNotIn(str(harness), dirs)

    def test_fresh_maintenance_run_ignores_saved_thread_sessions(self):
        thread_sessions.remember("thread:root1", "session-old", now=time.time())
        with mock.patch.object(config, "SESSION_MODE", "thread"):
            result = dsh_runner.run_agent(
                "hello",
                dry_run=False,
                session_key="thread:root1",
                maintenance=True,
                fresh=True,
            )
        self.assertEqual(result["session_id"], "session-test")
        args = self._argv_calls()[-1]
        self.assertNotIn("--session-id", args)
        self.assertEqual(thread_sessions.get("thread:root1"), "session-old")

    def test_lane_timeout_is_passed_to_the_invoke_boundary(self):
        outcome = {
            "returncode": 0,
            "stdout": "",
            "stderr": "",
            "timed_out": False,
            "session_seen": "session-test",
            "final": {"type": "final", "reason": {"kind": "completed"}, "text": "OK"},
            "error_message": None,
        }
        with mock.patch.object(dsh_runner, "_invoke", return_value=outcome) as invoke:
            dsh_runner.run_agent(
                "hello",
                dry_run=False,
                workspace=self.memory,
                add_dirs=(),
                memory_dir=self.memory,
                maintenance=True,
                fresh=True,
                timeout=7,
            )
        self.assertEqual(invoke.call_args.kwargs["timeout"], 7)
        self.assertEqual(invoke.call_args.kwargs["maintenance"], True)
        self.assertEqual(invoke.call_args.kwargs["memory_dir"], self.memory)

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
