from contextlib import contextmanager
from dataclasses import replace
import unittest

from harness.guarded_writer.api_transport import MisskeyApi
from harness.guarded_writer.reply_transaction import Journal, Stop
from test_api_transport_guarded import Transport
from test_reply_transaction_guarded import Memory, stamp
from harness.guarded_writer.writer_runner import Cursor, Identity, run_once


def event(key, note='note1'):
    return {'id':key,'type':'mention','createdAt':stamp(2).isoformat(),'userId':'local1',
            'note':{'id':note,'userId':'local1'}}


def notice(key):
    return {'id':key,'type':'unreadAntenna'}


class WriterIntegrationTests(unittest.TestCase):
    fixed=Identity('example.invalid','bot','bot1')
    verified={'id':'bot1','host':None,'username':'bot'}
    note={'id':'note1','userId':'local1','createdAt':stamp(2).isoformat(),'text':'source','localOnly':True,
          'visibility':'home','hasDeliveryTargets':False,'dontShowOnLtl':False,'reactionAcceptance':None,
          'user':{'id':'local1','host':None,'isBot':False},'mentions':['bot1']}
    result={'id':'reply1','userId':'bot1','replyId':'note1','text':'hello','localOnly':True,'visibility':'home',
            'hasDeliveryTargets':False,'dontShowOnLtl':False}

    def setUp(self):
        self.journal=Memory(); self.journal.value=Journal(1,stamp(1),frozenset())
        self.cursor=Memory(); self.cursor.value=Cursor(1,'START')
        self.ticks=[]
        self.counts=[]

    @contextmanager
    def admit(self, now):
        if self.ticks and (now-self.ticks[-1]).total_seconds()<3600:
            yield False
        else:
            self.ticks.append(now)
            yield True

    def tick(self, fixtures, *, hour=3, write_enabled=True, approve_ack=lambda _:True, approve_reply=lambda _:'hello'):
        self.transport=Transport(fixtures)
        def create(*args, **kwargs):
            self.counts.append(1)
            return MisskeyApi(*args, **kwargs, connection=self.transport)
        return run_once(self.fixed,'TOKEN_TEST_ONLY',journal=self.journal,cursor=self.cursor,admit_tick=self.admit,
                        now=stamp(hour),approve_ack=approve_ack,approve_reply=approve_reply,api_factory=create,
                        write_enabled=write_enabled)

    def paths(self):
        return [name for name,*_ in self.transport.calls if name.startswith('/api/')]

    def test_ack_then_defer_reply_does_not_advance_over_event(self):
        other = {**self.note,'id':'note0','text':'ignore'}
        rows=[event('N1'),event('OLD','note0'),notice('START')]
        self.assertEqual(self.tick([(200,self.verified),(200,rows),(200,other),(200,other),
                                   (200,self.note),(204,None),(200,{**self.note,'myReaction':'👀'})],
                                   approve_ack=lambda n:n['text']!='ignore',
                                   approve_reply=lambda n:'hello' if n['text']!='ignore' else None),'deferred-budget')
        self.assertEqual(self.cursor.value,Cursor(2,'OLD'))
        self.assertEqual([(e.action,e.state) for e in self.journal.value.entries],[('ack','confirmed')])
        self.assertNotIn('/api/notes/create',self.paths())
        self.assertEqual(self.tick([],hour=3),'not-admitted')
        self.assertEqual(len(self.counts),1)
        self.assertEqual(self.tick([(200,self.verified),(200,rows),(200,self.note),
                                    (200,{'createdNote':self.result}),(200,self.result)],hour=4),'caught-up')
        self.assertEqual(self.cursor.value,Cursor(3,'N1'))
        self.assertEqual([(e.action,e.state) for e in self.journal.value.entries],
                         [('ack','confirmed'),('reply','confirmed')])
        self.assertNotIn('/api/notes/reactions/create',self.paths())

    def test_total_with_three_notification_pages_is_eight_reads(self):
        source={**self.note,'localOnly':False}
        anonymous={k:v for k,v in source.items() if k != 'hasDeliveryTargets'}
        result={**self.result,'localOnly':False}
        responses=[(200,self.verified),(200,[notice('N2')]),(200,[event('N1')]),(200,[notice('START')]),
                   (200,source),(200,source),(200,anonymous),(200,{'createdNote':result}),(200,result)]
        self.assertEqual(self.tick(responses,approve_ack=lambda _:False),'caught-up')
        reads=[p for p in self.paths() if p not in MisskeyApi.SEND_ROUTES.values()]
        self.assertEqual(len(reads),8)
        self.assertEqual(len(self.paths()),9)
        self.assertEqual(self.cursor.value.boundary,'N2')
        anon=[(p,h) for p,h in self.transport.headers if 'Authorization' not in h]
        self.assertEqual([p for p,_ in anon],['/api/notes/show'])

    def test_local_only_two_writes_can_finish_at_ten_request_ceiling(self):
        fixtures=[(200,self.verified),(200,[notice('N2')]),(200,[event('N1')]),(200,[notice('START')]),
                  (200,self.note),(204,None),(200,{**self.note,'myReaction':'👀'}),
                  (200,self.note),(200,{'createdNote':self.result}),(200,self.result)]
        self.assertEqual(self.tick(fixtures),'caught-up')
        self.assertEqual(len(self.paths()),10)
        self.assertEqual(self.cursor.value.boundary,'N2')
        self.assertTrue(all('Authorization' in h for _,h in self.transport.headers))

    def test_incomplete_200_source_never_advances_cursor(self):
        source={k:v for k,v in self.note.items() if k!='hasDeliveryTargets'}
        with self.assertRaisesRegex(Stop,'incomplete'):
            self.tick([(200,self.verified),(200,[event('N1'),notice('START')]),(200,source)])
        self.assertEqual(self.journal.writes,0)
        self.assertEqual(self.cursor.writes,0)

    def test_missing_boundary_prevents_all_lookups_and_writes(self):
        with self.assertRaisesRegex(Stop,'boundary'):
            self.tick([(200,self.verified),(200,[event('N1')]),(200,[])])
        self.assertEqual(self.journal.writes,0)
        self.assertEqual(self.cursor.writes,0)
        self.assertNotIn('/api/notes/show',self.paths())

    def test_malformed_known_event_never_consumes_contiguous_prefix(self):
        with self.assertRaisesRegex(Stop,'incomplete'):
            self.tick([(200,self.verified),(200,[{**event('N2'),'userId':None},event('N1'),notice('START')])])
        self.assertEqual(self.journal.writes,0)
        self.assertEqual(self.cursor.writes,0)

    def test_hidden_anon_result_is_skipped_without_a_pending(self):
        source={**self.note,'localOnly':False}
        self.assertEqual(self.tick([(200,self.verified),(200,[event('N1'),notice('START')]),
                                    (200,source),(200,source),(200,{'id':'note1','isHidden':True})],
                                   approve_ack=lambda _:False),'caught-up')
        self.assertEqual(self.journal.writes,0)
        self.assertEqual(self.cursor.value.boundary,'N1')

    def test_transport_failure_during_post_stops_restart_and_keeps_boundary(self):
        responses=[(200,self.verified),(200,[event('N1'),notice('START')]),(200,self.note),(429,None)]
        with self.assertRaisesRegex(Stop,'outcome unknown'):
            self.tick(responses)
        self.assertEqual(self.journal.value.entries[0].state,'pending')
        self.assertEqual(self.cursor.value.boundary,'START')
        with self.assertRaisesRegex(Stop,'prior send'):
            self.tick([],hour=4)
        self.assertEqual(self.paths(),[])

    def test_wrong_fixed_identity_rejects_all_other_calls(self):
        with self.assertRaisesRegex(Stop,'fixed local account'):
            self.tick([(200,{**self.verified,'id':'OTHER'})])
        self.assertEqual(self.paths(),['/api/i'])
        self.assertEqual(self.cursor.writes,0)

    def test_disabled_writer_never_admits_run(self):
        self.assertEqual(self.tick([],write_enabled=False),'writer-disabled')
        self.assertEqual(self.ticks,[])
        self.assertEqual(self.counts,[])

    def test_second_candidate_stays_unprocessed_when_first_uses_read_budget(self):
        source={**self.note,'localOnly':False}
        anonymous={k:v for k,v in source.items() if k != 'hasDeliveryTargets'}
        result={**self.result,'localOnly':False}
        responses=[(200,self.verified),(200,[event('N2','note2'),event('N1'),notice('START')]),
                   (200,source),(200,source),(200,anonymous),(200,{'createdNote':result}),(200,result)]
        self.assertEqual(self.tick(responses,approve_ack=lambda _:False),'deferred-budget')
        self.assertEqual(self.cursor.value.boundary,'N1')
        self.assertEqual(len(self.journal.value.entries),1)
        self.assertEqual(self.paths().count('/api/notes/create'),1)
        self.assertFalse(any(call[1].get('noteId')=='note2' for call in self.transport.calls if call[0]=='/api/notes/show'))


if __name__=='__main__':
    unittest.main()
