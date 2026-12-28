import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mugi_runtime import config, worker


class FakeJobStore:
    def __init__(self):
        self.done = []
        self.failed = []
        self.synced = []

    def mark_done(self, job_id):
        self.done.append(job_id)

    def mark_failed(self, job_id, error):
        self.failed.append((job_id, error))

    def mark_sync(self, job_id, status, error=None):
        self.synced.append((job_id, status, error))

    def sync_failed_jobs(self):
        return []


class WorkerTests(unittest.TestCase):
    def test_session_key_from_payload(self):
        job = {"kind": "webhook", "payload": {"session_key": "thread:root1"}}
        self.assertEqual(worker._session_key(job), "thread:root1")

    def test_session_key_falls_back_to_thread_root(self):
        job = {
            "kind": "webhook",
            "payload": {"items": [{"thread_root_id": "root1"}]},
        }
        self.assertEqual(worker._session_key(job), "thread:root1")

    def test_notify_and_wander_have_no_thread_key(self):
        self.assertIsNone(worker._session_key({"kind": "notify", "payload": {"slot": "x"}}))
        self.assertIsNone(worker._session_key({"kind": "wander", "payload": {"items": [{}]}}))

    def test_only_owner_conversation_jobs_receive_harness_dirs(self):
        owner_item = {"actor_id": "owner1", "actor_host": None}
        other_item = {"actor_id": "other", "actor_host": None}
        with mock.patch.object(config, "OWNER_ID", "owner1"):
            for kind in ("webhook", "notify", "notify-thread"):
                lane = worker._lane_config({"kind": kind, "payload": {"items": [owner_item]}})
                self.assertEqual(lane["add_dirs"], config.HARNESS_DIRS)
            self.assertEqual(
                worker._lane_config({"kind": "webhook", "payload": {"items": [other_item]}})["add_dirs"],
                (),
            )
            self.assertEqual(
                worker._lane_config(
                    {"kind": "webhook", "payload": {"items": [{**owner_item, "actor_host": "remote.example"}]}}
                )["add_dirs"],
                (),
            )
            self.assertEqual(
                worker._lane_config({"kind": "webhook", "payload": {"items": [owner_item, other_item]}})["add_dirs"],
                (),
            )
            self.assertEqual(
                worker._lane_config({"kind": "wander", "payload": {"items": [owner_item]}})["add_dirs"],
                (),
            )
            self.assertEqual(
                worker._lane_config({"kind": "webhook", "payload": {"items": []}})["add_dirs"],
                (),
            )
        with mock.patch.object(config, "OWNER_ID", "owner_id_placeholder"):
            self.assertEqual(
                worker._lane_config({"kind": "webhook", "payload": {"items": [{"actor_id": "owner_id_placeholder"}]}})["add_dirs"],
                (),
            )

    def test_specified_webhook_skips_llm_and_ack(self):
        store = FakeJobStore()
        job = {
            "id": 20,
            "kind": "webhook",
            "payload": {
                "items": [
                    {
                        "id": "note:n1",
                        "type": "mention",
                        "visibility": "specified",
                        "note_id": "n1",
                        "actor_id": "u1",
                    }
                ]
            },
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.specified, "handle_item", return_value=True) as handle, \
                mock.patch.object(worker.dsh_runner, "run_agent") as run_agent, \
                mock.patch.object(worker.misskey_api, "api") as api:
            worker.process_job(job, store)
        handle.assert_called_once()
        run_agent.assert_not_called()
        api.assert_not_called()
        self.assertEqual(store.done, [20])
        self.assertEqual(store.synced, [(20, "skipped", None)])

    def test_specified_notify_batch_keeps_non_specified_items(self):
        store = FakeJobStore()
        job = {
            "id": 21,
            "kind": "notify",
            "payload": {
                "items": [
                    {
                        "id": "note:n1",
                        "type": "mention",
                        "visibility": "specified",
                        "note_id": "n1",
                        "actor_id": "u1",
                    },
                    {
                        "id": "note:n2",
                        "type": "mention",
                        "visibility": "public",
                        "note_id": "n2",
                        "actor_id": "u2",
                        "thread_root_id": "n2",
                    },
                ]
            },
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.specified, "handle_item", return_value=True) as handle, \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(
                    worker.dsh_runner,
                    "run_agent",
                    return_value={"session_id": "s1", "final": "ok"},
                ) as run_agent, \
                mock.patch.object(worker.sync, "sync_memory", return_value=False), \
                mock.patch.object(worker.sync, "write_sync_state"):
            worker.process_job(job, store)
        handle.assert_called_once()
        run_agent.assert_called_once()
        self.assertEqual(store.done, [21])
        self.assertEqual(len(job["payload"]["items"]), 1)
        self.assertEqual(job["payload"]["items"][0]["note_id"], "n2")

    def test_specified_owner_is_not_blocked(self):
        store = FakeJobStore()
        job = {
            "id": 22,
            "kind": "notify",
            "payload": {
                "items": [
                    {
                        "id": "note:n1",
                        "type": "mention",
                        "visibility": "specified",
                        "note_id": "n1",
                        "actor_id": "owner-id",
                        "thread_root_id": "n1",
                    }
                ]
            },
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(config, "OWNER_ID", "owner-id"), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(
                    worker.dsh_runner,
                    "run_agent",
                    return_value={"session_id": "s1", "final": "ok"},
                ) as run_agent, \
                mock.patch.object(worker.sync, "sync_memory", return_value=False), \
                mock.patch.object(worker.sync, "write_sync_state"):
            worker.process_job(job, store)
        run_agent.assert_called_once()
        self.assertEqual(store.done, [22])

    def test_notify_failure_is_recorded_for_retry(self):
        store = FakeJobStore()
        job = {
            "id": 8,
            "kind": "notify-thread",
            "payload": {
                "session_key": "thread:root1",
                "items": [{"notification_id": "n1"}],
            },
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(
                    worker.dsh_runner,
                    "run_agent",
                    side_effect=RuntimeError("dsh failed"),
                ), \
                mock.patch.object(worker.notify_scan, "record_retry") as record_retry:
            worker.process_job(job, store)
        self.assertEqual(store.done, [])
        self.assertEqual(len(store.failed), 1)
        record_retry.assert_called_once()
        self.assertEqual(record_retry.call_args.args[0], "notify-thread")
        self.assertEqual(record_retry.call_args.args[1], job["payload"])
        self.assertIn("dsh failed", store.failed[0][1])

    def test_notify_retry_record_failure_is_reported(self):
        store = FakeJobStore()
        job = {
            "id": 9,
            "kind": "notify",
            "payload": {"items": [{"notification_id": "n2"}]},
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(
                    worker.dsh_runner,
                    "run_agent",
                    side_effect=RuntimeError("dsh failed"),
                ), \
                mock.patch.object(
                    worker.notify_scan,
                    "record_retry",
                    side_effect=OSError("disk full"),
                ):
            worker.process_job(job, store)
        self.assertEqual(len(store.failed), 1)
        self.assertIn("retry record failed", store.failed[0][1])
        self.assertIn("disk full", store.failed[0][1])

    def test_process_job_passes_session_key_to_the_runner(self):
        store = FakeJobStore()
        job = {
            "id": 7,
            "kind": "webhook",
            "payload": {"items": [{"thread_root_id": "root1"}]},
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(
                    worker.dsh_runner,
                    "run_agent",
                    return_value={"session_id": "session-1"},
                ) as run_agent, \
                mock.patch.object(worker.sync, "sync_memory", return_value=True):
            worker.process_job(job, store)
        self.assertEqual(store.done, [7])
        self.assertEqual(store.failed, [])
        self.assertEqual(run_agent.call_args.kwargs["session_key"], "thread:root1")
        self.assertEqual(run_agent.call_args.kwargs["job_id"], 7)

    def test_job_is_marked_done_before_sync_failure(self):
        store = FakeJobStore()
        job = {"id": 10, "kind": "webhook", "payload": {"items": [{"thread_root_id": "root1"}]}}
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(worker, "_prepare_job", side_effect=lambda value: value), \
                mock.patch.object(worker.dsh_runner, "run_agent", return_value={"session_id": "s1"}), \
                mock.patch.object(worker.sync, "sync_memory", side_effect=RuntimeError("push failed")):
            worker.process_job(job, store)
        self.assertEqual(store.done, [10])
        self.assertEqual(store.failed, [])
        self.assertEqual(store.synced[-1][0], 10)
        self.assertEqual(store.synced[-1][1], "failed")
        self.assertIn("push failed", store.synced[-1][2])

    def test_webhook_job_resolves_thread_root_and_acks_before_running(self):
        store = FakeJobStore()
        job = {
            "id": 11,
            "kind": "webhook",
            "payload": {
                "items": [
                    {
                        "id": "note:n1",
                        "type": "mention",
                        "note_id": "n1",
                        "actor_id": "u1",
                    }
                ]
            },
        }
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(worker.preflight, "resolve_thread_root", return_value="root1") as resolve, \
                mock.patch.object(worker.misskey_api, "api") as api, \
                mock.patch.object(worker.dsh_runner, "run_agent", return_value={"session_id": "s1"}) as run_agent, \
                mock.patch.object(worker.sync, "sync_memory", return_value=True):
            worker.process_job(job, store)
        resolve.assert_called_once_with("n1")
        api.assert_called_once_with(
            "notes/reactions/create",
            {"noteId": "n1", "reaction": "👀"},
        )
        self.assertEqual(job["payload"]["session_key"], "thread:root1")
        self.assertEqual(run_agent.call_args.kwargs["session_key"], "thread:root1")

    def test_wander_is_skipped_when_circuit_breaker_is_open(self):
        store = FakeJobStore()
        job = {"id": 12, "kind": "wander", "payload": {"items": [{"timeline": "home"}]}}
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.health, "wander_circuit_open", return_value=True), \
                mock.patch.object(worker.dsh_runner, "run_agent") as run_agent:
            worker.process_job(job, store)
        run_agent.assert_not_called()
        self.assertEqual(len(store.failed), 1)
        self.assertIn("circuit breaker", store.failed[0][1])

    def test_maintenance_job_skips_memory_sync_and_saves_report(self):
        store = FakeJobStore()
        job = {
            "id": 13,
            "kind": "self-improve",
            "payload": {"run_id": "self-improve:2026-12-24"},
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            workspace = root / "self-improve"
            workspace.mkdir()
            state = root / "state"
            context = {"workspace": workspace, "branch": "chore/self-improve", "head": "abc"}
            with mock.patch.object(config, "DRY_RUN", False), \
                    mock.patch.object(config, "STATE_DIR", state), \
                    mock.patch.object(config, "CACHE_DIR", state / "cache"), \
                    mock.patch.object(config, "LOG_DIR", state / "logs"), \
                    mock.patch.object(config, "REPORT_DIR", state / "reports"), \
                    mock.patch.object(config, "SELF_IMPROVE_WORKSPACE", workspace), \
                    mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                    mock.patch.object(worker, "_maintenance_preflight", return_value=(context, None)), \
                    mock.patch.object(worker, "_maintenance_postflight", return_value=None), \
                    mock.patch.object(
                        worker.dsh_runner,
                        "run_agent",
                        return_value={
                            "session_id": "s1",
                            "text": "report body",
                            "duration_ms": 5,
                            "prompt_chars": 6,
                        },
                    ) as run_agent, \
                    mock.patch.object(worker.sync, "sync_memory") as sync_memory:
                worker.process_job(job, store)
            report = state / "reports" / "self-improve-13.md"
            self.assertTrue(report.is_file())
            self.assertIn("report body", report.read_text(encoding="utf-8"))
        self.assertEqual(store.done, [13])
        self.assertEqual(store.failed, [])
        self.assertEqual(store.synced, [(13, "skipped", None)])
        sync_memory.assert_not_called()
        kwargs = run_agent.call_args.kwargs
        self.assertTrue(kwargs["maintenance"])
        self.assertTrue(kwargs["fresh"])
        self.assertEqual(kwargs["workspace"], workspace)
        self.assertEqual(kwargs["timeout"], config.SELF_IMPROVE_TIMEOUT_SECONDS)

    def test_maintenance_guard_failure_marks_the_job_failed(self):
        store = FakeJobStore()
        job = {"id": 14, "kind": "memory-organize", "payload": {}}
        context = {"workspace": Path("/tmp/memory"), "branch": "chore/memory-organize", "head": "abc"}
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(worker.prompts, "build", return_value="prompt"), \
                mock.patch.object(worker, "_maintenance_preflight", return_value=(context, None)), \
                mock.patch.object(
                    worker,
                    "_maintenance_postflight",
                    return_value="maintenance guard: forbidden paths changed: private/x",
                ), \
                mock.patch.object(worker, "_save_report", return_value=None), \
                mock.patch.object(worker.dsh_runner, "run_agent", return_value={"session_id": "s1"}), \
                mock.patch.object(worker.sync, "sync_memory") as sync_memory:
            worker.process_job(job, store)
        self.assertEqual(store.done, [])
        self.assertEqual(len(store.failed), 1)
        self.assertIn("forbidden paths", store.failed[0][1])
        sync_memory.assert_not_called()

    def test_maintenance_workspace_missing_fails_before_dsh(self):
        store = FakeJobStore()
        job = {"id": 15, "kind": "self-improve", "payload": {}}
        with mock.patch.object(config, "DRY_RUN", False), \
                mock.patch.object(
                    worker,
                    "_maintenance_preflight",
                    return_value=(None, "maintenance workspace missing: /tmp/missing"),
                ), \
                mock.patch.object(worker.dsh_runner, "run_agent") as run_agent:
            worker.process_job(job, store)
        run_agent.assert_not_called()
        self.assertEqual(len(store.failed), 1)
        self.assertIn("workspace missing", store.failed[0][1])

    def test_memory_organize_guard_blocks_private_and_core_rules(self):
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp) / "memory"
            workspace.mkdir()
            subprocess.run(["git", "-C", str(workspace), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(workspace), "config", "user.email", "test@example.com"], check=True)
            subprocess.run(["git", "-C", str(workspace), "config", "user.name", "test"], check=True)
            (workspace / "curiosity.md").write_text("x\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(workspace), "add", "."], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(workspace), "commit", "-m", "init"], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(workspace), "switch", "-c", "chore/memory-organize"],
                check=True,
                capture_output=True,
            )
            job = {"id": 16, "kind": "memory-organize", "payload": {}}
            with mock.patch.object(config, "MEMORY_ORGANIZE_WORKSPACE", workspace):
                context, error = worker._maintenance_preflight(job)
            self.assertIsNone(error)
            self.assertEqual(context["branch"], "chore/memory-organize")
            (workspace / "private").mkdir()
            (workspace / "private" / "secret.txt").write_text("x\n", encoding="utf-8")
            self.assertIn("forbidden", worker._maintenance_postflight(job, context) or "")
            (workspace / "private" / "secret.txt").unlink()
            (workspace / "curiosity.md").write_text("changed\n", encoding="utf-8")
            self.assertIsNone(worker._maintenance_postflight(job, context))

    def test_self_improve_guard_blocks_memory_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            memory = root / "memory"
            workspace = root / "self-improve"
            for path in (memory, workspace):
                path.mkdir()
                subprocess.run(["git", "-C", str(path), "init", "-b", "main"], check=True, capture_output=True)
                subprocess.run(["git", "-C", str(path), "config", "user.email", "test@example.com"], check=True)
                subprocess.run(["git", "-C", str(path), "config", "user.name", "test"], check=True)
                (path / "file.txt").write_text("x\n", encoding="utf-8")
                subprocess.run(["git", "-C", str(path), "add", "."], check=True, capture_output=True)
                subprocess.run(["git", "-C", str(path), "commit", "-m", "init"], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(workspace), "switch", "-c", "chore/self-improve"],
                check=True,
                capture_output=True,
            )
            job = {"id": 17, "kind": "self-improve", "payload": {}}
            with mock.patch.object(config, "MEMORY_DIR", memory), \
                    mock.patch.object(config, "SELF_IMPROVE_WORKSPACE", workspace):
                context, error = worker._maintenance_preflight(job)
                self.assertIsNone(error)
                (memory / "file.txt").write_text("changed\n", encoding="utf-8")
                error = worker._maintenance_postflight(job, context)
            self.assertIn("memory workspace changed", error or "")


if __name__ == "__main__":
    unittest.main()
