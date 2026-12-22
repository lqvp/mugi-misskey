from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime, timezone
import unittest

from harness.guarded_writer.reply_transaction import Candidate, Entry, Journal, Stop, candidate_from_notification, dispatch


def stamp(h):
    return datetime(2026, 1, 2, h, tzinfo=timezone.utc)


class Memory:
    def __init__(self):
        self.value = Journal(1, stamp(1), frozenset())
        self.writes = 0
        self.refuse = False

    def read(self):
        return self.value

    def compare_and_put(self, before, after):
        self.writes += 1
        if self.refuse or self.value != before:
            return False
        self.value = after
        return True


class Fake:
    def __init__(self, store):
        self.store = store
        self.calls = []
        self.send_calls = 0
        self.timeout = False
        self.ack_calls = 0
        self.allow_reservation = True
        self.override_anonymous = False
        self.anonymous_value = None
        self.anonymous_reads = []
        self.original = {'id': 'note1', 'userId': 'local1', 'createdAt': stamp(2).isoformat(),
                         'visibility': 'home', 'localOnly': True, 'text': 'hello', 'mentions': ['bot1'],
                         'dontShowOnLtl': False, 'hasDeliveryTargets': False, 'reactionAcceptance': None,
                         'user': {'id': 'local1', 'host': None, 'isBot': False}}
        self.result = {'id': 'reply1', 'replyId': 'note1', 'userId': 'bot1', 'visibility': 'home',
                       'localOnly': True, 'text': 'やっほー',
                       'dontShowOnLtl': False, 'hasDeliveryTargets': False}

    @contextmanager
    def reserve(self, action, bot_id):
        yield self.allow_reservation

    def reserve_anonymous_read(self):
        return self.allow_reservation

    def show_anonymous(self, key):
        self.anonymous_reads.append(key)
        return self.anonymous_value if self.override_anonymous else self.original

    def show(self, key):
        self.calls.append(('show', key))
        return self.original if key == 'note1' else self.result

    def reply(self, payload):
        self.calls.append(('reply', payload))
        self.send_calls += 1
        assert self.store.read().entries[-1].state == 'pending'
        assert self.store.read().entries[-1].note_id == 'note1'
        if self.timeout:
            raise TimeoutError
        return {'createdNote': {'id': 'reply1'}}

    def acknowledge(self, key):
        self.ack_calls += 1
        assert self.store.read().entries[-1].state == 'pending'
        assert self.store.read().entries[-1].action == 'ack'
        if self.timeout:
            raise TimeoutError
        self.original['myReactions'] = ['👀']


class Tests(unittest.TestCase):
    def setUp(self):
        self.store = Memory()
        self.api = Fake(self.store)
        self.candidate = Candidate('note1', 'local1', 'mention', stamp(2), 'notif1')

    def send(self, approve=lambda _: 'やっほー', action='reply'):
        return dispatch(self.store, self.api, self.candidate, 'bot1', approve, now=stamp(3), action=action)

    def test_hidden_anonymous_view_does_not_make_pending_or_send(self):
        self.api.original['localOnly'] = False
        for view in (None, {'id':'note1','isHidden':True}):
            self.api.override_anonymous = True
            self.api.anonymous_value = view
            self.assertEqual(self.send(), 'not-anonymously-readable')
        self.api.anonymous_value = {**self.api.original,'text':'different'}
        with self.assertRaisesRegex(Stop,'did not match'):
            self.send()
        self.assertEqual(self.store.writes,0)
        self.assertEqual(self.api.send_calls,0)

    def test_local_only_reply_keeps_visitor_restriction_without_anonymous_lookup(self):
        self.api.override_anonymous = True
        self.assertEqual(self.send(), 'confirmed')
        self.assertEqual(self.api.anonymous_reads,[])
        self.assertIs(self.api.calls[1][1]['localOnly'],True)

    def test_nonlocal_reply_accepts_anonymous_pack_without_delivery_metadata(self):
        self.api.original['localOnly'] = False
        self.api.result['localOnly'] = False
        self.api.override_anonymous = True
        self.api.anonymous_value = {k:v for k,v in self.api.original.items() if k != 'hasDeliveryTargets'}
        self.assertEqual(self.send(), 'confirmed')
        self.assertEqual(self.api.anonymous_reads,['note1'])

    def test_budget_defers_without_any_show_or_pending(self):
        self.api.allow_reservation = False
        self.assertEqual(self.send(), 'deferred-budget')
        self.assertEqual(self.store.writes,0)
        self.assertEqual(self.api.calls,[])

    def test_known_send_only_once(self):
        self.assertEqual(self.send(), 'confirmed')
        self.assertEqual(self.api.calls[1], ('reply', {'text': 'やっほー', 'replyId': 'note1', 'visibility': 'home',
                                                       'localOnly': True}))
        self.assertEqual(self.store.read().entries[0].reply_id, 'reply1')
        self.assertEqual(self.store.read().entries[0].state, 'confirmed')
        self.assertEqual(self.store.read().generation, 4)
        self.assertEqual(self.send(), 'already-handled')
        self.assertEqual(self.api.send_calls, 1)

    def test_archive_key_excluded(self):
        self.store.value = replace(self.store.value, no_repeat=frozenset({'note1'}))
        self.assertEqual(self.send(), 'already-handled')
        self.assertEqual(self.api.calls, [])

    def test_prior_pending_blocks_any_new_send(self):
        self.store.value = replace(self.store.value, entries=(Entry('other1', 'pending', actor_id='local1',
                                                                       bot_id='bot1', started_at=stamp(2),
                                                                       visibility='specified', local_only=True),))
        with self.assertRaisesRegex(Stop, 'prior send'):
            self.send()
        self.assertEqual(self.api.calls, [])

    def test_no_capability_without_approval(self):
        self.assertEqual(self.send(lambda _: None), 'not-authorized')
        self.assertEqual(self.send(lambda _: '@somebody'), 'not-authorized')
        self.assertEqual(self.send(lambda _: 'https://example.invalid/'), 'not-authorized')
        self.assertEqual(self.store.writes, 0)
        self.assertEqual(self.api.send_calls, 0)

    def test_author_visibility_and_account_validated(self):
        self.api.original['userId']='wrong'
        with self.assertRaisesRegex(Stop,'did not match'):
            self.send()
        self.api.original['userId']='local1'
        self.api.original['visibility']='public_non_ltl'
        with self.assertRaisesRegex(Stop,'incomplete'):
            self.send()
        self.api.original['visibility']='followers'
        self.assertEqual(self.send(), 'unverified-note')
        self.api.original['visibility']='public'
        self.api.original['user']['host'] = 'example.invalid'
        self.assertEqual(self.send(), 'unverified-note')
        self.assertEqual(self.api.send_calls, 0)

    def test_note_predating_cutover_is_rejected(self):
        self.api.original['createdAt'] = stamp(1).isoformat()
        self.assertEqual(self.send(), 'ineligible')
        self.assertEqual(self.api.send_calls, 0)

    def test_timeouts_leave_durable_pending(self):
        self.api.timeout = True
        with self.assertRaisesRegex(Stop, 'outcome unknown'):
            self.send()
        self.assertEqual(self.store.read().entries[0].state, 'pending')
        self.assertIsNone(self.store.read().entries[0].reply_id)
        with self.assertRaisesRegex(Stop, 'prior send'):
            self.send()
        self.assertEqual(self.api.send_calls, 1)

    def test_mismatched_remote_audience_leaves_durable_pending(self):
        self.api.result['visibility'] = 'public'
        with self.assertRaisesRegex(Stop, 'outcome unknown'):
            self.send()
        self.assertEqual(self.store.read().entries[0].state, 'pending')
        self.assertEqual(self.store.read().entries[0].reply_id, 'reply1')
        self.assertEqual(self.api.send_calls, 1)

    def test_concurrent_update_refuses_to_send(self):
        self.store.refuse = True
        with self.assertRaisesRegex(Stop, 'Journal write uncertain'):
            self.send()
        self.assertEqual(self.api.send_calls, 0)

    def test_ack_and_reply_are_independently_deduplicated(self):
        self.assertEqual(self.send(lambda _: True, action='ack'), 'confirmed')
        self.assertEqual(self.send(lambda _: True, action='ack'), 'already-handled')
        self.assertEqual(self.send(), 'confirmed')
        self.assertEqual(self.api.ack_calls, 1)
        self.assertEqual(self.api.send_calls, 1)

    def test_ambiguous_ack_pauses_all_sends(self):
        self.api.timeout = True
        with self.assertRaisesRegex(Stop, 'outcome unknown'):
            self.send(lambda _: True, action='ack')
        with self.assertRaisesRegex(Stop, 'prior send'):
            self.send()
        self.assertEqual(self.api.ack_calls, 1)
        self.assertEqual(self.api.send_calls, 0)

    def test_existing_eyes_do_not_trigger_write(self):
        self.api.original['myReactions'] = ['👀']
        self.assertEqual(self.send(lambda _: True, action='ack'), 'already-handled')
        self.assertEqual(self.api.ack_calls, 0)

    def test_channel_note_never_written(self):
        for key, value in [('channelId', 'channel1'), ('channel', {'id': 'channel1'})]:
            self.api.original[key] = value
            self.assertEqual(self.send(), 'unverified-note')
            self.assertEqual(self.send(lambda _: True, action='ack'), 'unverified-note')
            del self.api.original[key]
        self.assertEqual(self.api.send_calls, 0)
        self.assertEqual(self.api.ack_calls, 0)
        self.assertEqual(self.store.writes, 0)

    def test_direct_audience_is_restricted_to_author(self):
        self.api.original.update(visibility='specified', visibleUserIds=['bot1','someone_else'])
        self.api.result.update(visibility='specified', visibleUserIds=['local1'])
        self.assertEqual(self.send(), 'confirmed')
        payload = self.api.calls[1][1]
        self.assertEqual(payload['visibleUserIds'], ['local1'])
        self.assertIs(payload['localOnly'], True)

    def test_public_local_only_preserved(self):
        self.api.original.update(visibility='public', localOnly=False)
        self.api.result.update(visibility='public', localOnly=False)
        self.assertEqual(self.send(), 'confirmed')
        self.assertEqual(self.api.calls[1][1]['visibility'], 'public')
        self.assertIs(self.api.calls[1][1]['localOnly'], False)

    def test_public_non_ltl_and_delivery_targets_preserved(self):
        targets = {'mode': 'include', 'hosts': ['remote2.example', 'remote1.example']}
        self.api.original.update(visibility='public', dontShowOnLtl=True, localOnly=False,
                                 hasDeliveryTargets=True, deliveryTargets=targets)
        self.api.result.update(visibility='public', dontShowOnLtl=True, localOnly=False,
                               hasDeliveryTargets=True, deliveryTargets=targets)
        self.assertEqual(self.send(), 'confirmed')
        payload = self.api.calls[1][1]
        self.assertEqual(payload['visibility'], 'public_non_ltl')
        self.assertEqual(payload['deliveryTargets'], {'mode': 'include', 'hosts': sorted(targets['hosts'])})
        self.assertIs(payload['localOnly'], False)

    def test_incomplete_visibility_and_hidden_notes_refuse(self):
        original = dict(self.api.original)
        for key, value in [('hasDeliveryTargets', True), ('dontShowOnLtl', True), ('deliveryTargets', {})]:
            self.api.original = {**original,key:value}
            with self.assertRaisesRegex(Stop,'delivery controls'):
                self.send()
        for key, value in [('isHidden',True),('isDeleted',True),('deletedAt',stamp(2).isoformat()),('cw','cw')]:
            self.api.original = {**original,key:value}
            self.assertEqual(self.send(), 'unverified-note')
        self.api.original=original
        del self.api.original['dontShowOnLtl']
        with self.assertRaisesRegex(Stop,'incomplete'):
            self.send()
        self.assertEqual(self.api.send_calls, 0)

    def test_ack_does_not_federate(self):
        self.api.original['localOnly'] = False
        self.assertEqual(self.send(lambda _: True, action='ack'), 'not-authorized')
        self.assertEqual(self.api.ack_calls, 0)

    def test_original_must_actually_mention_bot(self):
        self.api.original['mentions'] = ['other']
        self.assertEqual(self.send(), 'unverified-note')
        self.assertEqual(self.api.send_calls, 0)

    def test_reply_parent_must_actually_be_bots(self):
        self.candidate = replace(self.candidate, event_kind='reply')
        self.api.original.update(replyId='parent1', reply={'id': 'parent1', 'userId': 'other'})
        self.assertEqual(self.send(), 'unverified-note')
        self.api.original['reply']['userId'] = 'bot1'
        self.assertEqual(self.send(), 'confirmed')

    def test_candidate_extraction_binds_note_actor_and_id(self):
        row = {'id': 'notif1', 'type': 'mention', 'userId': 'local1', 'createdAt': stamp(2).isoformat(),
               'note': {'id': 'note1', 'userId': 'local1'}}
        self.assertEqual(candidate_from_notification(row, 'bot1'), self.candidate)
        row['note']['userId'] = 'other'
        self.assertIsNone(candidate_from_notification(row, 'bot1'))

    def test_direct_without_bot_recipient_is_rejected(self):
        self.api.original.update(visibility='specified', visibleUserIds=['someone_else'])
        self.assertEqual(self.send(), 'unverified-note')
        self.assertEqual(self.api.send_calls, 0)

    def test_like_only_reaction_is_rejected(self):
        self.api.original['reactionAcceptance'] = 'likeOnly'
        self.assertEqual(self.send(lambda _: True, action='ack'), 'not-authorized')
        self.assertEqual(self.api.ack_calls, 0)

    def test_reply_text_is_trimmed_before_send(self):
        self.assertEqual(self.send(lambda _: '  やっほー  '), 'confirmed')
        self.assertEqual(self.api.calls[1][1]['text'], 'やっほー')

    def test_event_predating_cutover_blocks_without_api(self):
        self.candidate = replace(self.candidate, event_at=stamp(1))
        self.assertEqual(self.send(), 'ineligible')
        self.assertEqual(self.api.calls, [])


if __name__ == '__main__':
    unittest.main()
