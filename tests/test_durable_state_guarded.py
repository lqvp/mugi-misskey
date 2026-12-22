from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
import unittest

from harness.guarded_writer.durable_state import DurableState, SCHEMA
from harness.guarded_writer.reply_transaction import Stop
from test_reply_transaction_guarded import stamp
from harness.guarded_writer.witness import Pin
from harness.guarded_writer.writer_runner import Cursor


def provision_fixture(directory, *, enabled=True, deployment='fixture', oid='a'*40):
    directory.mkdir(mode=0o700)
    (directory/'writer-state.lock').touch(mode=0o600)
    db=directory/'writer-state.db'
    with sqlite3.connect(db) as conn:
        conn.executescript(SCHEMA)
        lock_info=(directory/'writer-state.lock').stat()
        conn.execute('INSERT INTO state VALUES(1,?,?,1,?,1,?,NULL,?,?)',
                     (deployment,oid,'START',int(enabled),lock_info.st_dev,lock_info.st_ino))
    db.chmod(0o600)
    return DurableState(directory,deployment)


class DurableStateTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.dir=Path(tmp.name)/'state'
        self.data=provision_fixture(self.dir)

    def fresh(self):
        return DurableState(self.dir,'fixture')

    def test_missing_database_is_not_created(self):
        self.data.db.unlink()
        with self.assertRaisesRegex(Stop,'do not recreate'):
            self.fresh().load_pin()
        self.assertFalse(self.data.db.exists())

    def test_witness_stays_durable_on_reopen_and_rejects_stale_cas(self):
        start=self.data.load_pin(); next=Pin('b'*40,2)
        self.assertTrue(self.data.save_pin(start,next))
        self.assertFalse(self.fresh().save_pin(start,Pin('c'*40,2)))
        self.assertFalse(self.fresh().save_pin(next,start))
        self.assertEqual(self.fresh().load_pin(),next)

    def test_witness_parallel_competitors_only_one_succeeds(self):
        start=self.data.load_pin()
        with ThreadPoolExecutor(2) as executor:
            answers=list(executor.map(lambda oid:self.fresh().save_pin(start,Pin(oid*40,2)),('b','c')))
        self.assertEqual(sorted(answers),[False,True])

    def test_cursor_cas_does_not_reset_or_skip_generation(self):
        with self.data.admit_tick(stamp(2)) as admitted:
            self.assertTrue(admitted)
            start=self.data.read(); next=Cursor(2,'NEW')
            self.assertTrue(self.data.compare_and_put(start,next))
            self.assertFalse(self.fresh().compare_and_put(start,Cursor(2,'OTHER')))
            self.assertFalse(self.fresh().compare_and_put(next,Cursor(4,'NEWER')))
            self.assertEqual(self.fresh().read(),next)

    def test_hourly_attempt_persists_on_reopen_and_rejects_clock_reversal(self):
        with self.data.admit_tick(stamp(3)) as admitted:
            self.assertTrue(admitted)
        for tick in (stamp(2),stamp(3)):
            with self.fresh().admit_tick(tick) as admitted:
                self.assertFalse(admitted)
        with self.fresh().admit_tick(stamp(4)) as admitted:
            self.assertTrue(admitted)

    def test_reconciliation_and_send_are_mutually_exclusive_and_pause_persists(self):
        with self.data.admit_tick(stamp(2)) as admitted:
            self.assertTrue(admitted)
            with self.assertRaisesRegex(Stop,'already holds'):
                with self.fresh().reconciliation():
                    self.fail('reconciliation ran during write admission')
        with self.fresh().reconciliation() as paused:
            self.assertTrue(paused())
            with self.assertRaisesRegex(Stop,'already holds'):
                with self.data.admit_tick(stamp(3)):
                    self.fail('writer ran during reconciliation')
        with self.fresh().admit_tick(stamp(4)) as admitted:
            self.assertFalse(admitted)

    def test_unverified_run_stops_later_runs(self):
        with self.assertRaisesRegex(Stop,'fixture unknown'):
            with self.data.admit_tick(stamp(2)) as admitted:
                self.assertTrue(admitted)
                raise Stop('fixture unknown')
        self.assertFalse(self.fresh().verify().enabled)
        with self.fresh().admit_tick(stamp(3)) as admitted:
            self.assertFalse(admitted)

    def test_replaced_lock_inode_does_not_admit_even_with_same_permissions(self):
        self.data.lock.rename(self.dir/'old.lock')
        self.data.lock.touch(mode=0o600)
        with self.assertRaisesRegex(Stop,'differs from the pinned'):
            with self.fresh().admit_tick(stamp(2)):
                self.fail('replacement lock admitted writer')

    def test_wrong_deployment_or_symlink_does_not_pass(self):
        with self.assertRaisesRegex(Stop,'deployment'):
            DurableState(self.dir,'other').read()
        alternate=self.dir/'other.db'; self.data.db.rename(alternate); self.data.db.symlink_to(alternate)
        with self.assertRaisesRegex(Stop,'private owned inode'):
            self.fresh().read()


if __name__=='__main__':
    unittest.main()
