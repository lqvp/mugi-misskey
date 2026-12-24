import unittest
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


if __name__ == "__main__":
    unittest.main()
