from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
import multiprocessing
import os
import subprocess
import tempfile
import threading
import unittest

from harness.guarded_writer.git_journal import GitJournalStore, deserialize, serialize
from harness.guarded_writer.reply_transaction import Candidate, Entry, Journal, Stop, dispatch
from test_reply_transaction_guarded import Fake, stamp


def git(directory, *args):
    return subprocess.run(['git', *args], cwd=directory, check=True, capture_output=True).stdout


class Tests(unittest.TestCase):
    ref = 'refs/heads/main'
    path = 'state/journal.json'

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.remote = self.root / 'remote'
        git(self.root, 'init', '--bare', str(self.remote))
        self.start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.base = Journal(1, self.start, frozenset({'historic'}))
        self.a = self.clone('a')
        (self.a / 'state').mkdir()
        (self.a / self.path).write_bytes(serialize(self.base))
        git(self.a, 'add', self.path)
        git(self.a, 'commit', '-m', 'Initial journal fixture')
        git(self.a, 'push', str(self.remote), 'HEAD:' + self.ref)
        self.b = self.clone('b')

    def clone(self, name):
        directory = self.root / name
        git(self.root, 'clone', '--no-checkout', str(self.remote), str(directory))
        git(directory, 'config', 'user.name', 'Fixture')
        git(directory, 'config', 'user.email', 'fixture@example.invalid')
        return directory

    def store(self, checkout, cls=GitJournalStore, witness=lambda tip, value: True):
        return cls(checkout, str(self.remote), self.ref, self.path, signed=False, witness=witness)

    def pending(self, note):
        return replace(self.base, generation=2, entries=(Entry(note, 'pending', actor_id='actor', bot_id='bot',
                                                               started_at=self.start, visibility='specified', local_only=True),))

    def test_roundtrip_pending_survives_restart(self):
        a = self.store(self.a)
        expected = self.pending('one')
        self.assertEqual(a.read(), self.base)
        self.assertTrue(a.compare_and_put(self.base, expected))
        self.assertEqual(self.store(self.b).read(), expected)
        self.assertEqual(deserialize(serialize(expected)), expected)

    def test_stale_pin_cannot_replace_committed_pending(self):
        a, b = self.store(self.a), self.store(self.b)
        a.read(); b.read()
        self.assertTrue(a.compare_and_put(self.base, self.pending('one')))
        self.assertFalse(b.compare_and_put(self.base, self.pending('two')))
        self.assertEqual(b.read(), self.pending('one'))

    def test_two_simultaneous_lease_updates_only_one_wins(self):
        barrier = threading.Barrier(2, timeout=8)
        class Racing(GitJournalStore):
            def git(self, *args, **kwargs):
                if args[0] == 'push':
                    barrier.wait()
                return super().git(*args, **kwargs)
        a, b = self.store(self.a, Racing), self.store(self.b, Racing)
        a.read(); b.read()
        def compete(store, value):
            try:
                return store.compare_and_put(self.base, value)
            except Stop:
                return False
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(compete, a, self.pending('one')), pool.submit(compete, b, self.pending('two'))]
            self.assertEqual(sorted(f.result() for f in results), [False, True])
        self.assertIn(a.read(), (self.pending('one'), self.pending('two')))

    def test_push_result_lost_leaves_verified_pending_on_fresh_checkout(self):
        class Lost(GitJournalStore):
            def git(self, *args, **kwargs):
                result = super().git(*args, **kwargs)
                if args[0] == 'push':
                    raise Stop('Lost result fixture')
                return result
        a = self.store(self.a, Lost)
        a.read()
        with self.assertRaises(Stop):
            a.compare_and_put(self.base, self.pending('one'))
        self.assertEqual(self.store(self.b).read(), self.pending('one'))

    def test_witness_blocks_rollback_between_runs(self):
        a = self.store(self.a, witness=lambda tip, value: value.generation >= 2)
        with self.assertRaisesRegex(Stop, 'witness'):
            a.read()

    def interrupt_dispatch(self, stage):
        fixture = self.root / 'fake_delivery_receipt'
        origin = self
        class CutStore(GitJournalStore):
            def compare_and_put(self, before, after):
                if stage == 'before_id_write' and after.entries[-1].reply_id is not None:
                    os._exit(29)
                ok = super().compare_and_put(before, after)
                if ok and stage == 'after_pending' and after.entries[-1].reply_id is None:
                    os._exit(29)
                if ok and stage == 'before_confirmation' and after.entries[-1].reply_id is not None:
                    os._exit(29)
                return ok
        class CutApi(Fake):
            def reply(self, payload):
                result = super().reply(payload)
                with fixture.open('w') as stream:
                    stream.write('simulated acceptance')
                    stream.flush()
                    os.fsync(stream.fileno())
                if stage == 'after_remote_acceptance':
                    os._exit(29)
                return result
        def process():
            store = origin.store(origin.a, CutStore)
            api = CutApi(store)
            candidate = Candidate('note1','local1','mention',stamp(2),'event1')
            dispatch(store,api,candidate,'bot1',lambda _:'やっほー',now=stamp(3))
        proc = multiprocessing.get_context('fork').Process(target=process)
        proc.start(); proc.join(15)
        if proc.is_alive():
            proc.kill(); proc.join(3)
        self.assertEqual(proc.exitcode,29)
        self.assertEqual(fixture.exists(),stage!='after_pending')
        restarted=self.store(self.b)
        entry=restarted.read().entries[0]
        self.assertEqual(entry.state,'pending')
        self.assertEqual(entry.reply_id,'reply1' if stage=='before_confirmation' else None)
        api=Fake(restarted)
        with self.assertRaisesRegex(Stop,'prior send'):
            dispatch(restarted,api,Candidate('note1','local1','mention',stamp(2),'event1'), 'bot1',lambda _:'やっほー', now=stamp(3))
        self.assertEqual(api.calls,[])

    def test_interruption_after_pending_before_post(self):
        self.interrupt_dispatch('after_pending')

    def test_interruption_after_post_acceptance(self):
        self.interrupt_dispatch('after_remote_acceptance')

    def test_interruption_during_reply_id_save(self):
        self.interrupt_dispatch('before_id_write')

    def test_interruption_before_confirmation_after_id_save(self):
        self.interrupt_dispatch('before_confirmation')

    def test_corrupt_json_fails_closed(self):
        for encoded in (b'{}', b'null', b'not-json', b'{"generation":2}'):
            with self.assertRaises(Stop):
                deserialize(encoded)


if __name__ == '__main__':
    unittest.main()
