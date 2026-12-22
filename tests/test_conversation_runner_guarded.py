from dataclasses import replace
from datetime import timedelta
import unittest

from harness.guarded_writer.api_transport import MisskeyApi
from harness.guarded_writer.conversation_runner import ConversationRunner,activate_conversation_policy
from harness.guarded_writer.git_journal import deserialize,serialize
from harness.guarded_writer.protected_runner import Signal
from harness.guarded_writer.reply_transaction import Entry,Journal,RunState,Stop
from test_api_transport_guarded import Transport
from test_reply_transaction_guarded import Memory,stamp
from test_writer_runner_guarded import notice
from harness.guarded_writer.witness import check_transition
from harness.guarded_writer.writer_runner import Identity


class StrictMemory(Memory):
    def compare_and_put(self,before,after):
        if not check_transition(before,after):
            return False
        return super().compare_and_put(before,after)


class ConversationRunnerTests(unittest.TestCase):
    identity=Identity('example.invalid','bot','BOT')
    who={'id':'BOT','username':'bot','host':None}
    answer='夜か朝なら、私は朝のほうが好きだよ。'

    def setUp(self):
        self.state=StrictMemory(); self.state.value=Journal(3,stamp(1),frozenset(),run=RunState('B0',activated_at=stamp(2),enabled=True,conversation_started=stamp(3)))
        self.now=stamp(4); self.floor=stamp(3)
        self.note={'id':'N1','userId':'OWNER','createdAt':(self.floor+timedelta(seconds=1)).isoformat(),
                   'text':'朝と夜ならどっちが好き？','localOnly':True,'visibility':'public','dontShowOnLtl':False,
                   'hasDeliveryTargets':False,'mentions':['BOT'],'reactionAcceptance':None,
                   'user':{'id':'OWNER','host':None,'isBot':False}}
        self.event={'id':'E1','type':'mention','createdAt':(self.floor+timedelta(seconds=2)).isoformat(),
                    'userId':'OWNER','note':self.note}

    def factory(self, fixtures):
        self.t=Transport(fixtures)
        return lambda *a,**kw: MisskeyApi(*a,**kw,connection=self.t)

    def prepare(self, *, one_page=True, salt='a'):
        notifications=[(200,[self.event,notice('B0')])] if one_page else [(200,[self.event]),(200,[notice('A1')]),(200,[notice('B0')])]
        runner=ConversationRunner(self.state,policy_expected=self.floor,event_signals=(Signal(salt*64,self.now-timedelta(seconds=1)),))
        return runner.prepare(self.identity,'TOKEN_TEST_ONLY', now=self.now,
                             api_factory=self.factory([(200,self.who),*notifications]))

    def finish(self,ticket,fixtures,**overrides):
        return ConversationRunner(self.state,policy_expected=self.floor).finish(self.identity,'TOKEN_TEST_ONLY',api_factory=self.factory(fixtures),**(
            {'now':self.now+timedelta(seconds=25),'lease':ticket['lease'],'source':ticket['source_digest'],'decision':self.answer}|overrides))

    def local_reply(self):
        return {'id':'R1','userId':'BOT','replyId':'N1','visibility':'public','localOnly':True,'text':self.answer,
                'dontShowOnLtl':False,'hasDeliveryTargets':False}

    def test_preparation_is_read_only_and_resumes_by_signed_ticket(self):
        ticket=self.prepare()
        calls=[x[0] for x in self.t.calls if x[0].startswith('/api/')]
        self.assertEqual(calls,['/api/i','/api/i/notifications'])
        phase=self.state.value.run.conversation
        self.assertEqual(phase.pages,1)
        self.assertEqual(deserialize(serialize(self.state.value)),self.state.value)
        self.assertNotIn(self.note['text'].encode(),serialize(self.state.value))
        self.assertEqual(self.state.value.run.boundary,'B0')
        result=self.finish(ticket,[(200,self.who),(200,self.note),(204,None),(200,self.note|{'myReaction':'👀'}),
                                   (200,self.note|{'myReaction':'👀'}),(200,{'createdNote':self.local_reply()}),(200,self.local_reply())])
        self.assertEqual(result,{'outcome':'conversation-processed','actions':[('ack','confirmed'),('reply','confirmed')],'reads':7})
        self.assertIsNone(self.state.value.run.lease)
        self.assertEqual(self.state.value.run.boundary,'E1')
        with self.assertRaises(Stop): self.finish(ticket,[])
        self.assertEqual(self.t.calls,[])

    def test_unknown_outcome_retains_pending_and_never_reacquires(self):
        ticket=self.prepare()
        with self.assertRaises(Stop):
            self.finish(ticket,[(200,self.who),(200,self.note),(503,None)])
        self.assertEqual(self.state.value.entries[0].state,'pending')
        with self.assertRaises(Stop): self.finish(ticket,[])
        self.assertEqual(self.t.calls,[])
        self.assertEqual(self.state.value.run.boundary,'B0')

    def test_changed_source_stops_before_any_send(self):
        ticket=self.prepare()
        with self.assertRaisesRegex(Stop,'audience changed'):
            self.finish(ticket,[(200,self.who),(200,self.note|{'localOnly':False})])
        self.assertEqual([x[0] for x in self.t.calls if x[0].startswith('/api/')],['/api/i','/api/notes/show'])
        self.assertEqual(self.state.value.run.boundary,'B0')
        self.assertEqual(self.state.value.entries,())

    def test_three_page_budget_never_crosses_ack_only_candidate(self):
        ticket=self.prepare(one_page=False)
        result=self.finish(ticket,[(200,self.who),(200,self.note),(204,None),(200,self.note|{'myReaction':'👀'})])
        self.assertEqual(result,{'outcome':'deferred-budget','actions':[('ack','confirmed'),('reply','deferred-budget')],'reads':7})
        self.assertEqual(self.state.value.run.boundary,'A1')
        self.assertIsNone(self.state.value.run.lease)
        self.now+=timedelta(seconds=325)
        runner=ConversationRunner(self.state,policy_expected=self.floor,event_signals=(Signal('b'*64,self.now-timedelta(seconds=1)),))
        second=runner.prepare(self.identity,'TOKEN_TEST_ONLY',now=self.now,
                    api_factory=self.factory([(200,self.who),(200,[self.event,notice('A1')])]))
        result=self.finish(second,[(200,self.who),(200,self.note|{'myReaction':'👀'}),
                                   (200,{'createdNote':self.local_reply()}),(200,self.local_reply())])
        self.assertEqual(result['actions'],[('ack','already-handled'),('reply','confirmed')])
        self.assertNotIn('/api/notes/reactions/create',[x[0] for x in self.t.calls])

    def test_three_page_nonlocal_reply_uses_eight_reads_and_no_ack(self):
        self.note['localOnly']=False
        ticket=self.prepare(one_page=False)
        reply=self.local_reply()|{'localOnly':False}
        result=self.finish(ticket,[(200,self.who),(200,self.note),(200,self.note),
                                   (200,{'createdNote':reply}),(200,reply)])
        self.assertEqual(result['reads'],8)
        self.assertEqual(result['actions'],[('reply','confirmed')])

    def test_answer_problem_does_not_block_receipt_or_consume_notification(self):
        ticket=self.prepare()
        result=self.finish(ticket,[(200,self.who),(200,self.note),(204,None),(200,self.note|{'myReaction':'👀'})],decision='@third')
        self.assertEqual(result['actions'],[('ack','confirmed'),('reply','deferred-editorial')])
        self.assertEqual(self.state.value.run.boundary,'B0')
        self.assertIsNone(self.state.value.run.lease)

    def test_policy_anchored_once_and_refuses_missing_or_changed(self):
        original=self.state.value
        self.state.value=replace(original,run=replace(original.run,conversation_started=None))
        with self.assertRaisesRegex(Stop,'floor is missing'):
            self.prepare()
        anchored=activate_conversation_policy(self.state,self.floor,self.now,operator_stopped=lambda:True)
        self.assertEqual(anchored.run.conversation_started,self.floor)
        with self.assertRaises(Stop):
            activate_conversation_policy(self.state,self.floor-timedelta(seconds=1),self.now,operator_stopped=lambda:True)
        wrong=ConversationRunner(self.state,policy_expected=self.floor-timedelta(seconds=1))
        with self.assertRaisesRegex(Stop,'floor is missing'):
            wrong.prepare(self.identity,'TOKEN_TEST_ONLY',now=self.now,api_factory=self.factory([]))
        self.assertEqual(self.t.calls,[])

    def test_expired_preview_holds_the_lease_and_does_not_read(self):
        ticket=self.prepare()
        with self.assertRaisesRegex(Stop,'preview expired'):
            self.finish(ticket,[],now=self.now+timedelta(seconds=601))
        self.assertEqual(self.t.calls,[])
        self.assertEqual(self.state.value.run.lease,ticket['lease'])
        self.assertEqual(self.state.value.run.boundary,'B0')

    def test_pending_entry_has_to_match_signed_phase_and_normalized_decision(self):
        ticket=self.prepare()
        with self.assertRaises(Stop):
            self.finish(ticket,[(200,self.who),(200,self.note|{'text':'edited'})],decision=' '+self.answer+' ')
        before=self.state.value; phase=before.run.conversation
        self.assertIsNotNone(phase.reply_text_digest)
        item=Entry(phase.note_id,'pending',action='reply',actor_id=phase.actor_id,bot_id=phase.bot_id,
                   started_at=self.now,visibility='public',local_only=True,text_digest=phase.reply_text_digest)
        mutated=lambda r,e:replace(before,generation=before.generation+1,run=r,entries=(e,))
        self.assertTrue(check_transition(before,mutated(before.run,item)))
        for patch in ({'note_id':'OTHER'},{'actor_id':'OTHER'},{'bot_id':'OTHER'},{'text_digest':'0'*64},{'local_only':False}):
            self.assertFalse(check_transition(before,mutated(before.run,replace(item,**patch))))
        detached=replace(before,run=replace(before.run,conversation=None))
        self.assertFalse(check_transition(detached,mutated(detached.run,item)))

    def test_old_note_is_not_staged_by_a_new_notification(self):
        self.note['createdAt']=(self.floor-timedelta(seconds=1)).isoformat()
        self.assertEqual(self.prepare(),{'outcome':'caught-up'})
        self.assertEqual(self.state.value.run.boundary,'E1')
        self.assertEqual(self.state.value.entries,())

    def test_no_boundary_or_incomplete_address_never_opens_a_ticket(self):
        self.note.pop('mentions')
        with self.assertRaises(Stop): self.prepare()
        self.assertIsNone(self.state.value.run.conversation)
        self.assertEqual(self.state.value.run.boundary,'B0')


if __name__=='__main__': unittest.main()
