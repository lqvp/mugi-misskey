from dataclasses import replace
from datetime import timedelta
import unittest

from harness.guarded_writer.git_journal import deserialize, serialize
from harness.guarded_writer.protected_runner import ProtectedRunner, Signal, activate, bootstrap_disabled
from harness.guarded_writer.reply_transaction import Journal, Stop
from test_reply_transaction_guarded import stamp
from harness.guarded_writer.witness import check_transition


class Memory:
    def __init__(self): self.value=Journal(1,stamp(0),frozenset())
    def read(self): return self.value
    def compare_and_put(self,before,after):
        if before!=self.value or not check_transition(before,after):
            return False
        self.value=after
        return True


class EventTests(unittest.TestCase):
    def setUp(self):
        self.store=Memory(); bootstrap_disabled(self.store,'START'); activate(self.store,stamp(1),gate=lambda:True)

    def admit(self,seconds,digests):
        now=stamp(2)+timedelta(seconds=seconds)
        signals=None if digests is None else tuple(Signal(k*64,now-timedelta(seconds=1)) for k in digests)
        with ProtectedRunner(self.store,event_signals=signals).admit_tick(now) as ready:
            return ready

    def test_coalesces_all_distinct_events_resists_replay_and_preserves_hourly_fallback(self):
        self.assertTrue(self.admit(0,['a','b','a']))
        self.assertEqual(self.store.value.run.event_keys,('a'*64,'b'*64))
        self.assertFalse(self.admit(120,['c']))
        self.assertFalse(self.admit(300,['a','b']))
        self.assertTrue(self.admit(300,['c']))
        self.assertFalse(self.admit(3800,None))
        self.assertTrue(self.admit(3900,None))

    def test_stale_signal_from_before_activation_never_starts(self):
        with self.assertRaisesRegex(Stop,'stale'):
            with ProtectedRunner(self.store,event_signals=(Signal('a'*64,stamp(0)),)).admit_tick(stamp(2)):
                self.fail('Stale signal admitted')

    def test_existing_runtime_bytes_do_not_gain_new_fields_until_first_event(self):
        original=serialize(self.store.value)
        self.assertNotIn(b'event_keys',original)
        self.assertEqual(serialize(deserialize(original)),original)
        self.assertTrue(self.admit(0,['a']))
        updated=serialize(self.store.value)
        self.assertIn(b'event_keys',updated)
        self.assertEqual(serialize(deserialize(updated)),updated)

    def test_processing_exception_keeps_lease_and_no_automatic_takeover_for_same_or_new_event(self):
        signal=Signal('a'*64,stamp(2)-timedelta(seconds=1))
        with self.assertRaisesRegex(Stop,'target error'):
            with ProtectedRunner(self.store,event_signals=(signal,)).admit_tick(stamp(2)):
                raise Stop('target error')
        self.assertIsNotNone(self.store.value.run.lease)
        with self.assertRaisesRegex(Stop,'unresolved'):
            self.admit(300,['b'])


if __name__=='__main__': unittest.main()
