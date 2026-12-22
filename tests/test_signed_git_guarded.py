"""Exercise signed ancestry with local synthetic Git repositories and ephemeral test keys."""
from dataclasses import replace
from datetime import datetime, timezone
import multiprocessing
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from harness.guarded_writer.git_journal import GitJournalStore, serialize
from harness.guarded_writer.reply_transaction import Entry, Journal, Stop
from test_durable_state_guarded import provision_fixture
from harness.guarded_writer.witness import Pin


@unittest.skipUnless(shutil.which('gpg') and shutil.which('git'), 'git and gpg required')
class SignedTests(unittest.TestCase):
    ref = 'refs/heads/journal'
    path = 'state/journal.json'

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(); cls.addClassCleanup(tmp.cleanup)
        cls.gpg_home = Path(tmp.name)
        cls.test_env = dict(os.environ, GNUPGHOME=tmp.name)
        def key(uid):
            subprocess.run(['gpg', '--batch', '--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key',
                            uid, 'ed25519', 'sign', '1d'], env=cls.test_env, check=True, capture_output=True)
            output = subprocess.run(['gpg', '--batch', '--with-colons', '--list-keys', uid], env=cls.test_env,
                                    check=True, capture_output=True).stdout
            return next(x.split(b':')[9].decode() for x in output.splitlines() if x.startswith(b'fpr:'))
        cls.signer = key('Synthetic Journal <journal-test@example.invalid>')
        cls.other_signer = key('Different Fixture <other-test@example.invalid>')

    def git(self, *args, directory=None):
        return subprocess.run(['git', *args], cwd=self.checkout if directory is None else directory,
                              env=self.test_env, check=True, capture_output=True).stdout

    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.remote, self.checkout = root / 'origin', root / 'checkout'
        self.git('init', '--bare', str(self.remote), directory=root)
        self.git('init', str(self.checkout), directory=root)
        self.git('config','user.name','Synthetic Journal')
        self.git('config','user.email','journal-test@example.invalid')
        self.git('config','user.signingkey', self.signer)
        self.now = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.gen1 = Journal(1,self.now,frozenset({'archived'}))
        self.gen2 = replace(self.gen1,generation=2,entries=(Entry('note','pending',actor_id='author',bot_id='bot',
                                                                started_at=self.now,visibility='home',local_only=True),))
        (self.checkout / self.path).parent.mkdir()
        self.genesis = self.commit(self.gen1)
        self.pin = Pin(self.genesis, 1)

    def commit(self, value, *extra_files):
        (self.checkout / self.path).write_bytes(serialize(value))
        for name in extra_files:
            (self.checkout / name).write_text('synthetic fixture', encoding='utf-8')
        self.git('add', self.path, *extra_files)
        self.git('commit', '-S', '-m', 'Synthetic journal fixture')
        self.git('push',str(self.remote),'HEAD:'+self.ref)
        return self.git('rev-parse','HEAD').decode().strip()

    def save_pin(self, old, new):
        if self.pin != old:
            return False
        self.pin = new
        return True

    def store(self, *, genesis=None, load_pin=None, save_pin=None, protected=False, live_check=None):
        fixture=self
        class LocalSigned(GitJournalStore):
            def git(self, *args, env=None, **kwargs):
                return super().git(*args, env=dict(os.environ if env is None else env,
                                                   GNUPGHOME=str(fixture.gpg_home)), **kwargs)
        store=LocalSigned(self.checkout,'https://github.com/synthetic/synthetic.git',self.ref,self.path,signed=True,
                          signer_fingerprint=self.signer,genesis=self.genesis if genesis is None else genesis,
                          load_pin=None if protected else ((lambda:self.pin) if load_pin is None else load_pin),
                          save_pin=None if protected else (self.save_pin if save_pin is None else save_pin),
                          protected_ref_only=protected,verify_protection=live_check)
        store.remote=str(self.remote)  # Test override: never reach an external repository.
        return store

    def test_signed_round_trip_and_independent_rollback_rejection(self):
        store=self.store()
        self.assertEqual(store.read(),self.gen1)
        self.assertTrue(store.compare_and_put(self.gen1,self.gen2))
        self.assertEqual(self.store().read(),self.gen2)
        self.assertEqual(self.pin.generation,2)
        self.git('update-ref',self.ref,self.genesis,directory=self.remote)
        with self.assertRaisesRegex(Stop,'rollback witness'):
            self.store().read()

    def test_restart_between_signed_ref_push_and_durable_witness_save(self):
        state=provision_fixture(self.checkout.parent/'witness',oid=self.genesis)
        def interrupted():
            def die_before_pin(_, __):
                os._exit(27)
            store=self.store(load_pin=state.load_pin,save_pin=die_before_pin)
            store.read()
            store.compare_and_put(self.gen1,self.gen2)
        proc=multiprocessing.get_context('fork').Process(target=interrupted)
        proc.start(); proc.join(12)
        if proc.is_alive():
            proc.kill(); proc.join(3)
        self.assertEqual(proc.exitcode,27)
        self.assertEqual(state.load_pin(),Pin(self.genesis,1))
        restarted=self.store(load_pin=state.load_pin,save_pin=state.save_pin)
        self.assertEqual(restarted.read(),self.gen2)
        self.assertEqual(state.load_pin().generation,2)
        self.assertEqual(restarted.read().entries[0].state,'pending')
        self.git('update-ref',self.ref,self.genesis,directory=self.remote)
        with self.assertRaisesRegex(Stop,'rollback witness'):
            self.store(load_pin=state.load_pin,save_pin=state.save_pin).read()

    def test_protected_only_reverifies_full_chain_on_restart_and_ref_guard(self):
        observed=[]
        def branch_check(remote,ref,tip):
            observed.append(tip)
            return self.git('rev-parse',ref,directory=self.remote).decode().strip()==tip
        store=self.store(protected=True,live_check=branch_check)
        self.assertEqual(store.read(),self.gen1)
        self.assertFalse(store.compare_and_put(self.gen1,self.gen2))
        from harness.guarded_writer.protected_runner import bootstrap_disabled
        bootstrap_disabled(store,'START')
        reloaded=self.store(protected=True,live_check=branch_check).read()
        self.assertEqual(reloaded.generation,2)
        self.assertFalse(reloaded.run.enabled)
        self.assertIsNone(reloaded.run.lease)
        self.assertGreaterEqual(observed.count(self.genesis),2)
        with self.assertRaisesRegex(Stop,'protection'):
            self.store(protected=True,live_check=lambda *_:False).read()

    def test_protected_only_refuses_signed_history_with_bad_transition(self):
        self.commit(replace(self.gen2,no_repeat=frozenset()))
        with self.assertRaisesRegex(Stop,'protected ref'):
            self.store(protected=True,live_check=lambda *_:True).read()

    def test_runtime_bootstrap_and_activation_survive_restart_on_same_signed_ref(self):
        from harness.guarded_writer.protected_runner import ProtectedRunner, activate, bootstrap_disabled
        from test_reply_transaction_guarded import stamp
        def test_branch_guard(remote,ref,tip):
            return self.git('rev-parse',ref,directory=self.remote).decode().strip()==tip
        def new():
            return self.store(protected=True,live_check=test_branch_guard)
        self.assertFalse(bootstrap_disabled(new(),'START').enabled)
        self.assertFalse(new().read().run.enabled)
        with self.assertRaises(Stop): activate(new(),stamp(2),gate=lambda:False)
        self.assertTrue(activate(new(),stamp(2),gate=lambda:True).enabled)
        runner=ProtectedRunner(new())
        with runner.admit_tick(stamp(3)) as admitted:
            self.assertTrue(admitted)
            with self.assertRaisesRegex(Stop,'unresolved'):
                with ProtectedRunner(new()).admit_tick(stamp(4)):
                    self.fail('Concurrent runner admitted')
        self.assertEqual(new().read().run.activated_at,stamp(2))
        self.assertIsNone(new().read().run.lease)
        with ProtectedRunner(new()).admit_tick(stamp(3)) as admitted:
            self.assertFalse(admitted)

    def test_protected_runtime_interrupted_lease_never_reopens_by_timer(self):
        from harness.guarded_writer.protected_runner import ProtectedRunner, activate, bootstrap_disabled
        from test_reply_transaction_guarded import stamp
        def check(remote,ref,tip):
            return self.git('rev-parse',ref,directory=self.remote).decode().strip()==tip
        def new(): return self.store(protected=True,live_check=check)
        bootstrap_disabled(new(),'START'); activate(new(),stamp(2),gate=lambda:True)
        def interrupted():
            with ProtectedRunner(new()).admit_tick(stamp(3)):
                os._exit(28)
        process=multiprocessing.get_context('fork').Process(target=interrupted)
        process.start(); process.join(12)
        if process.is_alive(): process.kill(); process.join(3)
        self.assertEqual(process.exitcode,28)
        self.assertIsNotNone(new().read().run.lease)
        with self.assertRaisesRegex(Stop,'no automatic takeover'):
            with ProtectedRunner(new()).admit_tick(stamp(10)):
                self.fail('Restart reused interrupted lease')

    def test_protected_runner_disabled_or_uninitialized_never_builds_http(self):
        from harness.guarded_writer.protected_runner import ProtectedRunner, bootstrap_disabled
        from test_reply_transaction_guarded import stamp
        from harness.guarded_writer.writer_runner import Identity
        def check(remote,ref,tip):
            return self.git('rev-parse',ref,directory=self.remote).decode().strip()==tip
        def new(): return self.store(protected=True,live_check=check)
        def no_http(*_,**__): self.fail('Disabled writer constructed transport')
        settings={'now':stamp(3),'approve_ack':lambda _:True,'approve_reply':lambda _:'hello',
                  'api_factory':no_http,'write_enabled':True}
        with self.assertRaisesRegex(Stop,'not initialized'):
            ProtectedRunner(new()).run(Identity('example.invalid','bot','bot1'),'test',**settings)
        bootstrap_disabled(new(),'START')
        self.assertEqual(ProtectedRunner(new()).run(Identity('example.invalid','bot','bot1'),'test',**settings),'not-admitted')

    def test_protected_runner_integrates_signed_ref_with_fake_misskey_and_retires_uncertain(self):
        from harness.guarded_writer.api_transport import MisskeyApi
        from harness.guarded_writer.protected_runner import ProtectedRunner, activate, bootstrap_disabled, retire_lease_with_writer_stopped
        from test_api_transport_guarded import Transport
        from test_reply_transaction_guarded import stamp
        from test_writer_runner_guarded import WriterIntegrationTests, event, notice
        from harness.guarded_writer.writer_runner import Identity
        def check(remote,ref,tip):
            return self.git('rev-parse',ref,directory=self.remote).decode().strip()==tip
        def new(): return self.store(protected=True,live_check=check)
        bootstrap_disabled(new(),'START'); activate(new(),stamp(1),gate=lambda:True)
        fixtures=WriterIntegrationTests
        simulated=Transport([(200,fixtures.verified),(200,[event('N1'),notice('START')]),
                             (200,fixtures.note),(429,None)])
        with self.assertRaisesRegex(Stop,'outcome unknown'):
            ProtectedRunner(new()).run(Identity('example.invalid','bot','bot1'),'TOKEN_TEST_ONLY',now=stamp(3),
                                       approve_ack=lambda _:True,approve_reply=lambda _:'hello',write_enabled=True,
                                       api_factory=lambda *args,**kw:MisskeyApi(*args,**kw,connection=simulated))
        stuck=new().read()
        self.assertEqual(stuck.entries[-1].state,'pending')
        self.assertIsNotNone(stuck.run.lease)
        self.assertEqual(stuck.run.boundary,'START')
        with self.assertRaisesRegex(Stop,'process is absent'):
            retire_lease_with_writer_stopped(new(),disabled_proof=lambda:False,now=stamp(4))
        class ReadOnly:
            expected_id='bot1'
            def verify_identity(self): pass
            def show(self, key): return {}
        with self.assertRaisesRegex(Stop,'explicit operator decision'):
            retire_lease_with_writer_stopped(new(),disabled_proof=lambda:True,now=stamp(4))
        resolved=retire_lease_with_writer_stopped(new(),disabled_proof=lambda:True,now=stamp(4),
                                                  api=ReadOnly(),decision=lambda *_:'retire')
        self.assertFalse(resolved.enabled)
        self.assertIsNone(resolved.lease)
        self.assertEqual(new().read().entries[-1].state,'retired')

    def test_reject_commit_with_extra_file(self):
        self.commit(self.gen2,'unrelated.txt')
        with self.assertRaisesRegex(Stop,'nothing else'):
            self.store().read()

    def test_reject_valid_signature_by_wrong_key(self):
        self.git('config','user.signingkey',self.other_signer)
        self.commit(self.gen2)
        with self.assertRaisesRegex(Stop,'pinned signing key'):
            self.store().read()

    def test_reject_valid_signature_with_invalid_journal_transition(self):
        self.commit(replace(self.gen2,no_repeat=frozenset()))
        with self.assertRaisesRegex(Stop,'rollback witness'):
            self.store().read()

    def test_reject_signed_missing_witness(self):
        self.pin=None
        with self.assertRaisesRegex(Stop,'missing'):
            self.store().read()

    def test_reject_wrong_genesis_even_when_ancestor_is_signed(self):
        bad_genesis=self.commit(self.gen2)
        with self.assertRaisesRegex(Stop,'generation 1'):
            self.store(genesis=bad_genesis).read()


if __name__=='__main__':
    unittest.main()
