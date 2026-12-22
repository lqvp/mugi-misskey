from dataclasses import replace
from datetime import datetime, timezone
import hashlib
import unittest

from harness.guarded_writer.reconcile import reconcile
from harness.guarded_writer.reply_transaction import Entry, Journal, Stop
from harness.guarded_writer.witness import HistoryWitness, Pin, check_transition


def when(h):
    return datetime(2026, 1, 1, h, tzinfo=timezone.utc)


class Store:
    def __init__(self, initial):
        self.current = initial

    def read(self):
        return self.current

    def compare_and_put(self, before, after):
        if self.current != before or not check_transition(before, after):
            return False
        self.current = after
        return True


class ReadApi:
    expected_id = 'bot'

    def __init__(self, note):
        self.note = note
        self.calls = []

    def verify_identity(self):
        self.calls.append('identity')

    def show(self, key):
        self.calls.append(key)
        return self.note


class Tests(unittest.TestCase):
    def setUp(self):
        self.one = Journal(1, when(0), frozenset({'old'}))
        self.entry = Entry('note', 'pending', reply_id=None, bot_id='bot', actor_id='author',
                           started_at=when(1), visibility='specified', local_only=True,
                           text_digest=hashlib.sha256(b'test').hexdigest())
        self.two = replace(self.one, generation=2, entries=(self.entry,))
        self.three = replace(self.two, generation=3, entries=(replace(self.entry, reply_id='reply'),))
        self.note = {'id':'reply', 'userId':'bot', 'replyId':'note', 'visibility':'specified',
                     'localOnly':True, 'dontShowOnLtl':False, 'hasDeliveryTargets':False, 'visibleUserIds':['author'],
                     'text':'test'}

    def test_discard_generations_and_history_rewrite(self):
        self.assertTrue(check_transition(self.one, self.two))
        self.assertTrue(check_transition(self.two, self.three))
        self.assertFalse(check_transition(self.two, replace(self.two, generation=3, entries=())))
        self.assertFalse(check_transition(self.two, replace(self.three, no_repeat=frozenset())))
        self.assertFalse(check_transition(self.two, replace(self.three, send_after=when(1))))

    def test_witness_walks_exact_history_and_refuses_sibling(self):
        oid1, oid2, oid3, bad = [x * 40 for x in 'abcd']
        states = {oid1:((),self.one), oid2:((oid1,),self.two), oid3:((oid2,),self.three), bad:((oid1,),self.two)}
        current = [Pin(oid1,1)]
        def save(old,new):
            if current[0]!=old:
                return False
            current[0]=new
            return True
        witness=HistoryWitness(lambda:current[0],save,states.__getitem__)
        self.assertTrue(witness(oid2,self.two))
        self.assertFalse(witness(bad,self.two))
        self.assertFalse(witness(oid1,self.one))
        self.assertTrue(witness(oid3,self.three))
        self.assertEqual(current[0],Pin(oid3,3))

    def test_witness_unconfirmed_save_blocks(self):
        oid1, oid2 = 'a'*40,'b'*40
        states={oid1:((),self.one),oid2:((oid1,),self.two)}
        self.assertFalse(HistoryWitness(lambda:Pin(oid1,1),lambda *_:True,states.__getitem__)(oid2,self.two))

    def test_known_reply_verified_before_confirmation(self):
        store=Store(self.three); api=ReadApi(self.note)
        state=reconcile(store,api,decision=lambda row,evidence:'confirm',now=when(2),sender_disabled=lambda:True)
        self.assertEqual(state,'confirmed')
        self.assertEqual(api.calls,['identity','reply'])
        self.assertEqual(store.read().entries[0].reconciled_at,when(2))

    def test_cannot_confirm_unknown_or_audience_mismatch(self):
        for journal in (self.two,self.three):
            store=Store(journal); api=ReadApi({**self.note,'visibleUserIds':['stranger']})
            with self.assertRaises(Stop):
                reconcile(store,api,decision=lambda *_:'confirm',now=when(2),sender_disabled=lambda:True)
            self.assertEqual(store.read(),journal)

    def test_cannot_confirm_mismatched_text(self):
        store=Store(self.three); api=ReadApi({**self.note,'text':'wrong'})
        with self.assertRaises(Stop):
            reconcile(store,api,decision=lambda *_:'confirm',now=when(2),sender_disabled=lambda:True)
        self.assertEqual(store.read(),self.three)

    def test_manual_retire_preserves_never_repeat_entry(self):
        store=Store(self.two); api=ReadApi(None)
        self.assertEqual(reconcile(store,api,decision=lambda *_:'retire',now=when(2),sender_disabled=lambda:True),'retired')
        self.assertEqual(api.calls,['identity'])
        self.assertEqual(store.read().entries[0].note_id,'note')
        self.assertEqual(store.read().entries[0].state,'retired')

    def test_never_reconcile_while_sender_can_run(self):
        store=Store(self.two); api=ReadApi(None)
        with self.assertRaises(Stop):
            reconcile(store,api,decision=lambda *_:'retire',now=when(2),sender_disabled=lambda:False)
        self.assertEqual(api.calls,[])


if __name__=='__main__':
    unittest.main()
