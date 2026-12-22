"""Reply transaction for a Misskey bot. No network or storage implementation."""
from dataclasses import dataclass, replace
from datetime import datetime
import hashlib
import json
import re
from typing import Callable, Protocol


class Stop(RuntimeError):
    """The caller must stop sends and reconcile against the durable journal."""


class SourceUnavailable(Stop):
    """Server positively identified a missing or unavailable note."""


_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')


def valid_id(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


@dataclass(frozen=True)
class Candidate:
    note_id: str
    actor_id: str
    event_kind: str
    event_at: datetime
    notification_id: str


@dataclass(frozen=True)
class Entry:
    note_id: str
    state: str
    reply_id: str | None = None
    action: str = 'reply'
    actor_id: str | None = None
    bot_id: str | None = None
    started_at: datetime | None = None
    visibility: str | None = None
    local_only: bool | None = None
    delivery_fingerprint: str | None = None
    reconciled_at: datetime | None = None
    text_digest: str | None = None


@dataclass(frozen=True)
class ConversationPhase:
    note_id: str
    notification_id: str
    actor_id: str
    bot_id: str
    event_kind: str
    event_at: datetime
    fingerprint: str
    pages: int
    local_only: bool
    decision_digest: str | None = None
    reply_text_digest: str | None = None


@dataclass(frozen=True)
class RunState:
    boundary: str
    cursor_generation: int = 1
    activated_at: datetime | None = None
    last_attempt: datetime | None = None
    lease: str | None = None
    enabled: bool = False
    event_keys: tuple[str, ...] = ()
    conversation: ConversationPhase | None = None
    conversation_started: datetime | None = None


@dataclass(frozen=True)
class Journal:
    generation: int
    send_after: datetime
    no_repeat: frozenset[str]
    entries: tuple[Entry, ...] = ()
    run: RunState | None = None


class Store(Protocol):
    def read(self) -> Journal:
        """Load the latest persisted version, not an in-memory copy."""

    def compare_and_put(self, before: Journal, after: Journal) -> bool:
        """Atomically replace before with after if before is still current."""


class Misskey(Protocol):
    def reserve(self, action: str, bot_id: str):
        """Hold a context with verified send authority and read/write slots, or yield False."""

    def reserve_anonymous_read(self) -> bool:
        """Verify that the held reply reservation can also fit the anonymous read."""

    def show_anonymous(self, note_id: str) -> dict | None:
        """Look up a note without transmitting any authentication."""

    def show(self, note_id: str) -> dict:
        """Fetch a note by ID as the bot."""

    def reply(self, payload: dict) -> dict:
        """Send a single request; never retry inside this method."""

    def acknowledge(self, note_id: str) -> None:
        """Send one fixed received reaction; return only on confirmed API acknowledgement."""


def aware(value):
    return isinstance(value, datetime) and value.utcoffset() is not None


def validate_journal(journal):
    if (not isinstance(journal, Journal) or type(journal.generation) is not int or journal.generation < 1
            or not aware(journal.send_after) or not isinstance(journal.entries, tuple)
            or not isinstance(journal.no_repeat, frozenset) or not all(map(valid_id, journal.no_repeat))):
        raise Stop('Journal cannot be verified')
    run=journal.run
    if run is not None and (not isinstance(run,RunState) or not valid_id(run.boundary)
            or type(run.cursor_generation) is not int or run.cursor_generation<1 or type(run.enabled) is not bool
            or not isinstance(run.event_keys,tuple) or len(run.event_keys)>1024
            or not all(isinstance(k,str) and re.fullmatch(r'[a-f0-9]{64}',k) for k in run.event_keys)
            or len(set(run.event_keys))!=len(run.event_keys)
            or (run.event_keys and run.last_attempt is None)
            or (run.activated_at is not None and (not aware(run.activated_at) or run.activated_at<journal.send_after))
            or (run.enabled and run.activated_at is None)
            or (run.lease is not None and (not isinstance(run.lease,str) or re.fullmatch(r'[a-f0-9]{32}',run.lease) is None
                    or not run.enabled or run.last_attempt is None))
            or (run.last_attempt is not None and (not aware(run.last_attempt) or run.activated_at is None
                                                or run.last_attempt<run.activated_at))):
        raise Stop('Journal runtime state cannot be verified')
    if run is not None and run.conversation_started is not None:
        if (not aware(run.conversation_started) or run.activated_at is None
                or run.conversation_started<=run.activated_at):
            raise Stop('Invalid conversation policy floor')
    if run is not None and run.conversation is not None:
        p=run.conversation
        if (not isinstance(p,ConversationPhase) or run.lease is None or not run.enabled
                or not all(map(valid_id,(p.note_id,p.notification_id,p.actor_id,p.bot_id))) or p.actor_id==p.bot_id
                or p.event_kind not in ('mention','reply') or not aware(p.event_at)
                or not aware(run.conversation_started) or not run.conversation_started < p.event_at <= run.last_attempt
                or type(p.pages) is not int or not 1<=p.pages<=3 or type(p.local_only) is not bool
                or not isinstance(p.fingerprint,str) or re.fullmatch(r'[a-f0-9]{64}',p.fingerprint) is None
                or (p.decision_digest is not None and (not isinstance(p.decision_digest,str)
                         or re.fullmatch(r'[a-f0-9]{64}',p.decision_digest) is None))
                or (p.reply_text_digest is not None and (p.decision_digest is None or not isinstance(p.reply_text_digest,str)
                         or re.fullmatch(r'[a-f0-9]{64}',p.reply_text_digest) is None))):
            raise Stop('Conversation staging state is invalid')
    keys = set()
    for entry in journal.entries:
        if (not isinstance(entry, Entry) or not valid_id(entry.note_id) or (entry.action, entry.note_id) in keys
                or entry.action not in ('reply', 'ack') or entry.state not in ('pending', 'confirmed', 'retired')
                or (entry.state == 'retired' and not aware(entry.reconciled_at))
                or (entry.state == 'pending' and entry.reconciled_at is not None)
                or (entry.state == 'confirmed' and entry.reconciled_at is not None and not aware(entry.reconciled_at))
                or not valid_id(entry.actor_id) or not valid_id(entry.bot_id) or not aware(entry.started_at)
                or entry.actor_id == entry.bot_id or entry.visibility not in ('public', 'public_non_ltl', 'home', 'specified')
                or type(entry.local_only) is not bool
                or (entry.action == 'ack' and entry.text_digest is not None)
                or (entry.text_digest is not None and (not isinstance(entry.text_digest, str)
                    or re.fullmatch(r'[0-9a-f]{64}', entry.text_digest) is None))
                or (entry.delivery_fingerprint is not None and (not isinstance(entry.delivery_fingerprint, str)
                    or re.fullmatch(r'[0-9a-f]{64}', entry.delivery_fingerprint) is None))
                or (entry.reply_id is not None if entry.action == 'ack'
                    else (entry.reply_id is not None and not valid_id(entry.reply_id))
                         or (entry.state == 'confirmed' and entry.reply_id is None))):
            raise Stop('Journal entry cannot be verified')
        keys.add((entry.action, entry.note_id))
    return journal


def advance(store, before, after):
    try:
        if not store.compare_and_put(before, after) or store.read() != after:
            raise Stop('Journal write and readback did not agree')
    except Exception:
        raise Stop('Journal write uncertain; do not continue sending') from None


def candidate_from_notification(row: dict, bot_id: str) -> Candidate | None:
    """Extract only authenticated, complete-scan notification fields."""
    if not isinstance(row, dict) or not valid_id(bot_id) or not valid_id(row.get('id')):
        return None
    kind, actor, note = row.get('type'), row.get('userId'), row.get('note')
    if (kind not in ('mention', 'reply') or not valid_id(actor) or actor == bot_id or not isinstance(note, dict)
            or not valid_id(note.get('id')) or note.get('userId') != actor):
        return None
    try:
        stamp = datetime.fromisoformat(row['createdAt'].replace('Z', '+00:00'))
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
    return Candidate(note['id'], actor, kind, stamp, row['id']) if aware(stamp) else None


def is_addressed(note, candidate, bot_id):
    if candidate.event_kind == 'mention':
        mentions = note.get('mentions')
        if not isinstance(mentions, list) or not all(map(valid_id, mentions)):
            raise Stop('Mention notification has no complete packed mentions; do not advance')
        return bot_id in mentions
    reply = note.get('reply')
    parent = note.get('replyId')
    return valid_id(parent) and isinstance(reply, dict) and reply.get('id') == parent and reply.get('userId') == bot_id


def visibility_profile(note):
    wire, off_ltl = note.get('visibility'), note.get('dontShowOnLtl')
    local, flag = note.get('localOnly'), note.get('hasDeliveryTargets')
    raw = note.get('deliveryTargets')
    if wire not in ('public', 'home', 'specified') or any(type(v) is not bool for v in (off_ltl, local, flag)):
        return None
    if off_ltl:
        if wire != 'public':
            return None
        wire = 'public_non_ltl'
    if raw is None:
        return (wire, local, None, None) if not flag else None
    if not isinstance(raw, dict) or set(raw) != {'mode', 'hosts'} or raw['mode'] not in ('include', 'exclude'):
        return None
    hosts = raw['hosts']
    if (not isinstance(hosts, list) or len(hosts) > 256 or any(not isinstance(h, str)
            or not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,247}(?::[1-9][0-9]{0,4})?', h)
            or len(h) > 253 or h.endswith(':443') for h in hosts) or len(hosts) != len(set(hosts))
            or flag != (raw['mode'] == 'include' or bool(hosts))):
        return None
    canonical = {'mode': raw['mode'], 'hosts': sorted(hosts)}
    if wire == 'specified':
        return None
    digest = hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return wire, local, canonical, digest


def dispatch(store: Store, api: Misskey, candidate: Candidate, bot_id: str,
             approved: Callable[[dict], str | bool | None], *, now: datetime, action='reply') -> str:
    """Dispatch one eligible reply or fixed acknowledgement after separate authorization.

    The caller supplies candidates only from a complete, authenticated scan.
    The author must be a verified local person and the audience never grows.
    """
    if action not in ('reply', 'ack'):
        raise Stop('Unsupported action')
    before = validate_journal(store.read())
    if any(entry.state == 'pending' for entry in before.entries):
        raise Stop('A prior send is unresolved; no sends are allowed')
    cutoff = max(before.send_after,before.run.activated_at) if before.run is not None and before.run.activated_at is not None else before.send_after
    if (not valid_id(bot_id) or not isinstance(candidate, Candidate) or not valid_id(candidate.note_id)
            or not valid_id(candidate.notification_id) or not valid_id(candidate.actor_id)
            or candidate.actor_id == bot_id or not aware(candidate.event_at)
            or not aware(now) or not cutoff < candidate.event_at <= now
            or candidate.event_kind not in ('mention', 'reply')):
        return 'ineligible'
    key = candidate.note_id
    if key in before.no_repeat or any(entry.note_id == key and (entry.action == action or entry.state == 'retired')
                                      for entry in before.entries):
        return 'already-handled'
    with api.reserve(action, bot_id) as reserved:
        if reserved is not True:
            return 'deferred-budget'
        return dispatch_reserved(store, api, before, candidate, bot_id, approved, now=now, action=action, cutoff=cutoff)


def dispatch_reserved(store, api, before, candidate, bot_id, approved, *, now, action, cutoff):
    key = candidate.note_id
    try:
        note = api.show(key)
    except SourceUnavailable:
        return 'unverified-note'
    if not isinstance(note, dict) or note.get('id') != key or note.get('userId') != candidate.actor_id:
        raise Stop('Authenticated source response did not match the notification')
    if note.get('isHidden') is True or note.get('isDeleted') is True or note.get('deletedAt') is not None:
        return 'unverified-note'
    user = note.get('user')
    if (not isinstance(user, dict) or user.get('id') != candidate.actor_id or 'host' not in user
            or type(user.get('isBot')) is not bool or 'text' not in note
            or (note['text'] is not None and not isinstance(note['text'], str))
            or type(note.get('localOnly')) is not bool or type(note.get('dontShowOnLtl')) is not bool
            or type(note.get('hasDeliveryTargets')) is not bool
            or note.get('visibility') not in ('public', 'home', 'specified', 'followers')
            or any(type(note.get(flag, False)) is not bool for flag in ('isHidden', 'isDeleted'))):
        raise Stop('Authenticated source response is incomplete; do not advance the boundary')
    if (user['host'] is not None or user['isBot'] or user.get('requireSigninToViewContents', False) is not False
            or user.get('makeNotesFollowersOnlyBefore') is not None or user.get('makeNotesHiddenBefore') is not None
            or note['visibility'] == 'followers' or note.get('channelId') is not None or note.get('channel') is not None
            or note.get('cw') is not None or not note['text'] or not note['text'].strip()
            or not is_addressed(note, candidate, bot_id)):
        return 'unverified-note'
    if visibility_profile(note) is None:
        raise Stop('Authenticated source delivery controls are inconsistent')
    try:
        created = datetime.fromisoformat(note['createdAt'].replace('Z', '+00:00'))
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Stop('Authenticated source has no valid creation time') from None
    if not aware(created):
        raise Stop('Authenticated source creation time has no timezone')
    if not cutoff < created <= candidate.event_at:
        return 'ineligible'
    if note['visibility'] == 'specified':
        recipients = note.get('visibleUserIds')
        if not isinstance(recipients, list) or not all(map(valid_id, recipients)):
            raise Stop('Authenticated source has malformed direct recipients')
        if bot_id not in recipients:
            return 'unverified-note'
    audience, local_only, targets, digest = visibility_profile(note)
    # The callback cannot change the verified original note or delivery controls.
    decision = approved({'id': key, 'text': note['text'], 'userId': candidate.actor_id, 'visibility': audience})
    record = Entry(key, 'pending', action=action, actor_id=candidate.actor_id, bot_id=bot_id, started_at=now,
                   visibility=audience, local_only=local_only, delivery_fingerprint=digest)
    if action == 'ack':
        if (decision is not True or note['localOnly'] is not True or 'reactionAcceptance' not in note
                or note['reactionAcceptance'] not in (None, 'nonSensitiveOnly', 'nonSensitiveOnlyForLocalLikeOnlyForRemote',
                                                     'likeOnlyForRemote')):
            return 'not-authorized'
        prior = note.get('myReactions')
        if note.get('myReaction') == '👀' or (isinstance(prior, list) and '👀' in prior):
            return 'already-handled'
        if note.get('myReaction') is not None or (prior is not None and prior != []):
            return 'not-authorized'
        pending = replace(before, generation=before.generation + 1,
                          entries=before.entries + (record,))
        advance(store, before, pending)
        try:
            api.acknowledge(key)
            after = api.show(key)
            reactions = after.get('myReactions')
            if (after.get('id') != key or after.get('userId') != candidate.actor_id
                    or (after.get('myReaction') != '👀' and not (isinstance(reactions, list) and '👀' in reactions))):
                raise Stop('Reaction was not verified on the intended note')
        except Exception:
            raise Stop('Send or verification outcome unknown; leave pending and never retry automatically') from None
        confirmed = replace(pending, generation=pending.generation + 1,
                            entries=before.entries + (replace(record, state='confirmed'),))
        advance(store, pending, confirmed)
        return 'confirmed'
    text = decision.strip() if isinstance(decision, str) else None
    if not text or len(text) > 500 or '@' in text or re.search(r'(?i)https?://', text):
        return 'not-authorized'
    # This server hides localOnly notes from anonymous visitors even for public or home;
    # retaining that flag also retains the visitor restriction. Federated replies need
    # separate evidence that a visitor can read the source.
    if audience != 'specified' and not local_only:
        if api.reserve_anonymous_read() is not True:
            return 'deferred-budget'
        view = api.show_anonymous(key)
        # Anonymous packs intentionally omit delivery controls; the authenticated
        # source and post-send readback are authoritative for those fields.
        if view is None or (isinstance(view, dict) and (view.get('isHidden') is True
                           or view.get('isDeleted') is True or view.get('deletedAt') is not None)):
            return 'not-anonymously-readable'
        if (not isinstance(view, dict) or not {'id','userId','text','visibility','dontShowOnLtl','localOnly'} <= set(view)
                or type(view['dontShowOnLtl']) is not bool or type(view['localOnly']) is not bool):
            raise Stop('Anonymous source response is incomplete; do not advance the boundary')
        if (view.get('id') != key or view.get('userId') != candidate.actor_id
                or view.get('isHidden', False) is not False or view.get('isDeleted', False) is not False
                or view.get('text') != note['text'] or view.get('cw') is not None
                or view.get('channelId') is not None or view.get('channel') is not None
                or view.get('visibility') != note['visibility'] or view['dontShowOnLtl'] is not note['dontShowOnLtl']
                or view['localOnly'] is not False):
            raise Stop('Anonymous and authenticated source changed or did not match')
    record = replace(record, text_digest=hashlib.sha256(text.encode('utf-8')).hexdigest())
    payload = {'text': text, 'replyId': key, 'visibility': audience, 'localOnly': local_only}
    if audience == 'specified':
        payload['visibleUserIds'] = [candidate.actor_id]
    if targets is not None:
        payload['deliveryTargets'] = targets
    pending = replace(before, generation=before.generation + 1, entries=before.entries + (record,))
    advance(store, before, pending)
    try:
        result = api.reply(payload)
        remote_id = result['createdNote']['id']
        if not valid_id(remote_id) or remote_id == key:
            raise Stop('Invalid remote result ID')
        with_id = replace(record, reply_id=remote_id)
        recorded = replace(pending, generation=pending.generation + 1, entries=before.entries + (with_id,))
        advance(store, pending, recorded)
        confirmed_note = api.show(remote_id)
        if (confirmed_note.get('id') != remote_id or confirmed_note.get('replyId') != key
                or confirmed_note.get('userId') != bot_id or confirmed_note.get('text') != text
                or visibility_profile(confirmed_note) != (audience, local_only, targets, digest)
                or confirmed_note.get('deletedAt') is not None or confirmed_note.get('isDeleted', False) is not False
                or confirmed_note.get('isHidden', False) is not False
                or confirmed_note.get('channelId') is not None or confirmed_note.get('channel') is not None
                or (audience == 'specified' and confirmed_note.get('visibleUserIds') != [candidate.actor_id])):
            raise Stop('Remote result did not match intended sender, note, or audience')
    except Exception:
        raise Stop('Send or verification outcome unknown; leave pending and never retry automatically') from None
    confirmed = replace(recorded, generation=recorded.generation + 1,
                        entries=before.entries + (replace(with_id, state='confirmed'),))
    advance(store, recorded, confirmed)
    return 'confirmed'
