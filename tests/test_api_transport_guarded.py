from email.message import Message
import json
import unittest

from harness.guarded_writer.api_transport import MisskeyApi, scan_to_boundary
from harness.guarded_writer.reply_transaction import Stop


class Response:
    def __init__(self, status, payload):
        self.status = status
        self.headers = Message()
        self.headers['Content-Type'] = 'application/json'
        self.payload = json.dumps(payload).encode()

    def read(self, n):
        return self.payload[:n]

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


class Transport:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []
        self.headers = []

    def __call__(self, host, *, timeout):
        self.calls.append(('connection', host, timeout))
        return self

    def request(self, method, path, data, headers):
        assert method == 'POST'
        assert headers.get('Authorization') in (None, 'Bearer TOKEN_TEST_ONLY')
        self.headers.append((path, dict(headers)))
        self.calls.append((path, json.loads(data)))

    def getresponse(self):
        return Response(*next(self.responses))

    def close(self):
        pass


def row(id):
    return {'id': id, 'userId': 'actor', 'type': 'mention', 'createdAt': '2026-01-01T00:00:00Z',
            'note': {'id': 'note' + id, 'userId': 'actor'}}


class Tests(unittest.TestCase):
    identity = (200, {'username': 'bot', 'host': None, 'id': 'BOT1'})

    def api(self, responses, *, writes=False):
        self.transport = Transport(responses)
        return MisskeyApi('example.invalid', 'TOKEN_TEST_ONLY', 'bot', 'BOT1', connection=self.transport,
                          write_enabled=writes)

    def test_full_boundary_match_paginates_without_marking_read(self):
        batch = [row(f'N{i}') for i in range(40, 0, -1)]
        api = self.api([self.identity, (200, batch), (200, [row('BEFORE')])])
        events = scan_to_boundary(api, 'BEFORE')
        self.assertEqual(len(events), 40)
        self.assertEqual([events[0][0], events[-1][0]], ['N1', 'N40'])
        calls = [c for c in self.transport.calls if c[0] == '/api/i/notifications']
        self.assertEqual(calls, [('/api/i/notifications', {'limit': 40, 'markAsRead': False}),
                                 ('/api/i/notifications', {'limit': 40, 'markAsRead': False, 'untilId': 'N1'})])

    def test_duplicate_notification_page_does_not_expose_prefix(self):
        batch = [row(f'N{i}') for i in range(40, 0, -1)]
        api = self.api([self.identity, (200, batch), (200, [row('N1'), row('BEFORE')])])
        with self.assertRaisesRegex(Stop, 'overlap'):
            scan_to_boundary(api, 'BEFORE')

    def test_wrong_api_identity_blocks_all_other_actions(self):
        api = self.api([(200, {'username': 'bot', 'host': None, 'id': 'OTHER'})], writes=True)
        with self.assertRaisesRegex(Stop, 'fixed local account'):
            scan_to_boundary(api, 'START')
        with self.assertRaisesRegex(Stop, 'not been matched'):
            api.acknowledge('note1')
        self.assertEqual(len([x for x in self.transport.calls if x[0].startswith('/api')]), 1)

    def test_write_DISABLED_by_default(self):
        api = self.api([self.identity]); api.verify_identity()
        with self.assertRaisesRegex(Stop, 'writes are disabled'):
            api.acknowledge('note1')

    def test_204_is_required_and_throttle_is_not_retried(self):
        for response in ((204, None), (429, None)):
            api = self.api([self.identity, response], writes=True); api.verify_identity()
            with api.reserve('ack', 'BOT1') as reserved:
                self.assertTrue(reserved)
                if response[0] == 204:
                    api.acknowledge('note1')
                else:
                    with self.assertRaisesRegex(Stop, 'no retry'):
                        api.acknowledge('note1')
            self.assertEqual([c[0] for c in self.transport.calls].count('/api/notes/reactions/create'), 1)

    def test_nonempty_short_page_can_still_reach_boundary(self):
        api = self.api([self.identity, (200, [row('N1')]), (200, [row('START')])])
        self.assertEqual([key for key, _ in scan_to_boundary(api, 'START')], ['N1'])
        self.assertEqual(self.transport.calls[-1][1]['untilId'],'N1')

    def test_incomplete_mention_is_not_silently_consumed(self):
        malformed = {**row('N2'), 'note': None}
        api = self.api([self.identity, (200, [malformed, row('START')])])
        with self.assertRaisesRegex(Stop, 'incomplete'):
            scan_to_boundary(api, 'START')

    def test_second_write_slot_cannot_be_reserved_even_without_note_reads(self):
        api = self.api([self.identity,(204,None)], writes=True); api.verify_identity()
        with api.reserve('ack','BOT1') as reserved:
            self.assertTrue(reserved)
            api.acknowledge('note1')
        with api.reserve('ack','BOT1') as reserved:
            self.assertFalse(reserved)
        self.assertEqual(api.counts['/api/notes/show'],0)

    def test_anonymous_note_read_never_includes_token(self):
        api = self.api([self.identity, (400, {'error':{'code':'CONTENT_RESTRICTED_BY_USER'}})]); api.verify_identity()
        self.assertIsNone(api.show_anonymous('note1'))
        self.assertNotIn('Authorization',self.transport.headers[-1][1])
        self.assertIn('Authorization',self.transport.headers[0][1])

    def test_never_process_without_reaching_boundary(self):
        api = self.api([self.identity, (200, [row('N1')]), (200, [])]);
        with self.assertRaisesRegex(Stop, 'boundary not reached'):
            scan_to_boundary(api, 'BEFORE')


if __name__ == '__main__':
    unittest.main()
