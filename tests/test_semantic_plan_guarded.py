from dataclasses import replace
from datetime import timedelta
import unittest

from harness.guarded_writer.semantic_plan import check_decision, source_digest, stage
from harness.guarded_writer.reply_transaction import Candidate, Stop
from test_reply_transaction_guarded import stamp


class SemanticBindingTests(unittest.TestCase):
    def setUp(self):
        self.candidate = Candidate('N001','U001','mention',stamp(3),'A001')
        self.note = {'id':'N001','userId':'U001','createdAt':stamp(2).isoformat(),
                     'text':'このことば、どう思う？','visibility':'public','localOnly':True,
                     'mentions':['B001'],'dontShowOnLtl':False,'hasDeliveryTargets':False,
                     'user':{'id':'U001','host':None,'isBot':False}}
        self.ticket = stage(self.note,self.candidate,bot_id='B001',boundary='ZZZ',read_count=4,after=stamp(1),now=stamp(4))

    def test_content_aware_plain_reply_is_permitted(self):
        self.assertEqual(check_decision(self.ticket,self.note,'  やさしい言い方だと思う。  ',bot_id='B001',now=stamp(4)),
                         'やさしい言い方だと思う。')
        self.assertIsNone(check_decision(self.ticket,self.note,None,bot_id='B001',now=stamp(4)))

    def test_changes_in_text_author_audience_or_delivery_are_not_approved(self):
        for patch in ({'text':'別の内容'},{'userId':'U002'},{'visibility':'home'},{'localOnly':False},
                      {'mentions':['B002']},{'reactionAcceptance':'likeOnly'},{'channelId':'C001'},
                      {'deliveryTargets':{'mode':'include','hosts':['public.invalid']}}):
            with self.subTest(patch=patch),self.assertRaises(Stop):
                check_decision(self.ticket,self.note|patch,'答え',bot_id='B001',now=stamp(4))

    def test_notification_limits_and_policy_cutoff(self):
        for patch in ({'boundary':'A001'},{'read_count':6},{'after':stamp(2)},{'now':stamp(2)}):
            with self.subTest(patch=patch),self.assertRaises(Stop):
                stage(self.note,self.candidate,**({'bot_id':'B001','boundary':'ZZZ','read_count':4,
                       'after':stamp(1),'now':stamp(4)}|patch))

    def test_no_expired_ticket_or_cross_account_substitution(self):
        with self.assertRaises(Stop):
            check_decision(self.ticket,self.note,'答え',bot_id='B001',now=stamp(4)+timedelta(seconds=601))
        with self.assertRaises(Stop):
            check_decision(self.ticket,self.note,'答え',bot_id='B002',now=stamp(4))

    def test_no_embedded_links_mentions_or_invalid_type(self):
        for decision in ('@third 実施', '＠third 実施', 'https://example.invalid', 'ｈｔｔｐ://example.invalid', '', True, 'x'*501):
            with self.subTest(decision=decision), self.assertRaises(Stop):
                check_decision(self.ticket,self.note,decision,bot_id='B001',now=stamp(4))

    def test_only_guard_significant_stable_fields_are_bound(self):
        self.assertEqual(source_digest(self.note|{'myReaction':'👀'},self.candidate,bot_id='B001'),self.ticket.source_digest)
        with self.assertRaises(Stop):
            check_decision(replace(self.ticket,candidate=replace(self.candidate,notification_id='A002')),
                           self.note,'答え',bot_id='B001',now=stamp(4))


if __name__ == '__main__': unittest.main()
