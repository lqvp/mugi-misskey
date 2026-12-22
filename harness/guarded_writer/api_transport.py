"""Bounded Misskey API transport. The caller owns credentials and send authority."""
from contextlib import contextmanager
from datetime import datetime
import http.client
import json
import re
from threading import RLock

from .reply_transaction import SourceUnavailable, Stop, candidate_from_notification, valid_id


class MisskeyApi:
    MAX_RESPONSE = 2_000_000
    MAX_PAGE = 40
    PATHS = {'/api/i': 200, '/api/i/notifications': 200, '/api/notes/show': 200,
             '/api/notes/create': 200, '/api/notes/reactions/create': 204}
    CAPS = {'/api/i': 1, '/api/i/notifications': 3, '/api/notes/show': 4,
            '/api/notes/create': 1, '/api/notes/reactions/create': 1}
    SEND_ROUTES = {'reply': '/api/notes/create', 'ack': '/api/notes/reactions/create'}
    DISPATCH_READS = {'reply': 2, 'ack': 2}

    def __init__(self, host, token, username, expected_id, *, connection=http.client.HTTPSConnection, write_enabled=False):
        if not (isinstance(host, str) and re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?', host)
                and isinstance(token, str) and re.fullmatch(r'[!-~]{1,1024}', token)
                and isinstance(username, str) and re.fullmatch(r'[A-Za-z0-9_]{1,64}', username)
                and valid_id(expected_id) and type(write_enabled) is bool):
            raise Stop('Invalid website or account binding')
        self.__token = token
        self.host, self.username, self.expected_id = host, username, expected_id
        self.connection = connection
        self.writes_enabled = write_enabled
        self.authenticated = False
        self.counts = dict.fromkeys(self.PATHS, 0)
        self._lock = RLock()
        self._send_route = None

    @contextmanager
    def reserve(self, action, bot_id):
        """Keep the required read and write slots exclusive through verification."""
        with self._lock:
            route = self.SEND_ROUTES.get(action)
            if not self.authenticated or bot_id != self.expected_id:
                raise Stop('Account has not been matched')
            if not self.writes_enabled:
                raise Stop('Misskey writes are disabled')
            if route is None or self._send_route is not None:
                raise Stop('Invalid or overlapping action reservation')
            if (self.counts[route] >= self.CAPS[route]
                    or self.counts['/api/notes/show'] + self.DISPATCH_READS[action] > self.CAPS['/api/notes/show']):
                yield False
                return
            self._send_route = route
            try:
                yield True
            finally:
                self._send_route = None

    def reserve_anonymous_read(self):
        # The caller already owns the reply reservation. Keep one read for verification.
        with self._lock:
            return (self._send_route == self.SEND_ROUTES['reply']
                    and self.counts['/api/notes/show'] + 2 <= self.CAPS['/api/notes/show'])

    def _request(self, path, data, *, anonymous=False):
        with self._lock:
            return self._exchange(path, data, anonymous=anonymous)

    def _exchange(self, path, data, *, anonymous):
        if path not in self.PATHS:
            raise Stop('Route not allowed')
        if path != '/api/i' and not self.authenticated:
            raise Stop('Account has not been matched')
        if anonymous and path != '/api/notes/show':
            raise Stop('Anonymous route not allowed')
        if path in self.SEND_ROUTES.values():
            if not self.writes_enabled:
                raise Stop('Misskey writes are disabled')
            if path != self._send_route:
                raise Stop('No matching write reservation')
        if self.counts[path] >= self.CAPS[path]:
            raise Stop('Misskey request cap reached; no retry')
        self.counts[path] += 1
        c = self.connection(self.host, timeout=12)
        try:
            headers = {'User-Agent': 'mugi-misskey/1', 'Accept': 'application/json', 'Content-Type': 'application/json'}
            if not anonymous:
                headers['Authorization'] = 'Bearer ' + self.__token
            c.request('POST', path, json.dumps(data).encode(), headers)
            with c.getresponse() as r:
                challenged = r.headers.get('cf-mitigated', '').lower() == 'challenge'
                if (path == '/api/notes/show' and r.status in (400, 403, 404) and not challenged
                        and r.headers.get_content_type() == 'application/json'):
                    error = self._json(r)
                    code = error.get('error', {}).get('code') if isinstance(error, dict) and isinstance(error.get('error'), dict) else None
                    if anonymous and code in ('NO_SUCH_NOTE','CONTENT_RESTRICTED_BY_USER','CONTENT_RESTRICTED_BY_SERVER'):
                        return None
                    if not anonymous and code == 'NO_SUCH_NOTE':
                        raise SourceUnavailable('Misskey reports that the source no longer exists')
                if r.status != self.PATHS[path] or challenged:
                    raise Stop(f'Misskey response HTTP {r.status}; no retry')
                if r.status == 204:
                    return None
                if r.headers.get_content_type() != 'application/json':
                    raise Stop('Misskey returned an unexpected content type')
                return self._json(r)
        except (OSError, ValueError, http.client.HTTPException):
            raise Stop('Misskey response unavailable; no retry') from None
        finally:
            c.close()

    def _json(self, response):
        payload = response.read(self.MAX_RESPONSE + 1)
        if len(payload) > self.MAX_RESPONSE:
            raise Stop('Misskey returned an oversized response')
        return json.loads(payload)

    def verify_identity(self):
        if self.authenticated:
            raise Stop('Account verification is only performed once per run')
        record = self._request('/api/i', {})
        if not isinstance(record, dict) or record.get('id') != self.expected_id or record.get('username') != self.username or 'host' not in record or record['host'] is not None:
            raise Stop('Misskey credentials do not match the fixed local account')
        self.authenticated = True

    def notifications(self, *, until_id=None):
        if until_id is not None and not valid_id(until_id):
            raise Stop('Invalid notification boundary')
        args = {'limit': self.MAX_PAGE, 'markAsRead': False}
        if until_id is not None:
            args['untilId'] = until_id
        return self._request('/api/i/notifications', args)

    def show(self, note_id):
        if not valid_id(note_id):
            raise Stop('Invalid note ID')
        return self._request('/api/notes/show', {'noteId': note_id})

    def show_anonymous(self, note_id):
        if not valid_id(note_id):
            raise Stop('Invalid note ID')
        return self._request('/api/notes/show', {'noteId': note_id}, anonymous=True)

    def reply(self, payload):
        allowed = {'text', 'replyId', 'visibility', 'localOnly', 'visibleUserIds', 'deliveryTargets'}
        required = {'text', 'replyId', 'visibility', 'localOnly'}
        if (not isinstance(payload, dict) or not required <= set(payload) <= allowed or not valid_id(payload['replyId'])
                or type(payload['localOnly']) is not bool or payload['visibility'] not in ('public', 'public_non_ltl', 'home', 'specified')):
            raise Stop('Invalid reply payload')
        recipients = payload.get('visibleUserIds')
        if ((payload['visibility'] == 'specified' and (not isinstance(recipients, list) or len(recipients) != 1
                                                      or not valid_id(recipients[0])))
                or (payload['visibility'] != 'specified' and recipients is not None)):
            raise Stop('Invalid reply audience')
        return self._request('/api/notes/create', payload)

    def acknowledge(self, note_id):
        if not valid_id(note_id):
            raise Stop('Invalid acknowledgement target')
        self._request('/api/notes/reactions/create', {'noteId': note_id, 'reaction': '👀'})


def scan_to_boundary(api: MisskeyApi, previous: str):
    """Validate the whole notification prefix before exposing any candidate.

    Returns (event_id, optional_candidate) pairs in oldest-first order.
    Commit only a contiguous fully handled prefix. A stopped write therefore
    leaves its notification and every newer notification unconsumed.
    """
    if not valid_id(previous):
        raise Stop('A verified notification boundary is required')
    api.verify_identity()
    tail, seen, events = None, set(), []
    for _ in range(3):
        rows = api.notifications(until_id=tail)
        if not isinstance(rows, list) or len(rows) > api.MAX_PAGE:
            raise Stop('Unexpected notification page')
        if any(not isinstance(row, dict) or not valid_id(row.get('id')) for row in rows):
            raise Stop('Malformed notification ID')
        ids = [row['id'] for row in rows]
        if len(ids) != len(set(ids)) or seen.intersection(ids):
            raise Stop('Notification page overlap; no partial processing')
        for row in rows:
            key = row['id']
            if key == previous:
                return tuple((r['id'], candidate_from_notification(r, api.expected_id)) for r in reversed(events))
            if row.get('type') in ('mention', 'reply'):
                note = row.get('note')
                actor = row.get('userId')
                if (not valid_id(actor) or not isinstance(note, dict) or not valid_id(note.get('id'))
                        or note.get('userId') != actor):
                    raise Stop('Known notification type is incomplete; do not advance the boundary')
                # Parse even self-notifications, which are otherwise ineligible.
                try:
                    received = datetime.fromisoformat(row['createdAt'].replace('Z', '+00:00'))
                except (AttributeError, KeyError, TypeError, ValueError):
                    raise Stop('Known notification type has no valid time') from None
                if received.utcoffset() is None:
                    raise Stop('Known notification type has no timezone')
            events.append(row)
        if not ids:
            break
        tail = ids[-1]
        seen.update(ids)
    raise Stop('Previous notification boundary not reached; no partial processing')
