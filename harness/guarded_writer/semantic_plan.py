"""Pure conversation staging primitives. This file cannot call Misskey or send."""
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import re
import unicodedata

from .reply_transaction import Candidate, Stop, aware, valid_id


@dataclass(frozen=True)
class Conversation:
    """Bind an editorial decision to one immutable verified observation."""
    boundary: str
    candidate: Candidate
    source_digest: str
    read_count: int
    observed_at: datetime


def source_digest(note, candidate, *, bot_id):
    if not isinstance(note, dict) or not isinstance(candidate, Candidate) or not valid_id(bot_id):
        raise Stop('No verified conversation source')
    if note.get('id') != candidate.note_id or note.get('userId') != candidate.actor_id:
        raise Stop('Conversation source identity changed')
    author = note.get('user')
    text = note.get('text')
    if (not isinstance(author, dict) or author.get('id') != candidate.actor_id or 'host' not in author
            or type(author.get('isBot')) is not bool or not isinstance(text, str) or not text.strip()):
        raise Stop('Conversation source fields are incomplete')
    fields = ('id', 'userId', 'text', 'createdAt', 'visibility', 'localOnly', 'dontShowOnLtl',
              'hasDeliveryTargets', 'deliveryTargets', 'visibleUserIds', 'channelId', 'cw', 'mentions',
              'replyId', 'isHidden', 'isDeleted', 'deletedAt', 'reactionAcceptance')
    scope = {key: note[key] for key in fields if key in note}
    if isinstance(note.get('reply'), dict):
        scope['reply'] = {k: note['reply'].get(k) for k in ('id', 'userId')}
    scope['author'] = {k: author[k] for k in ('id', 'host', 'isBot', 'requireSigninToViewContents',
                        'makeNotesFollowersOnlyBefore', 'makeNotesHiddenBefore') if k in author}
    scope['event'] = [candidate.notification_id, candidate.event_kind, candidate.event_at.isoformat(), bot_id]
    try:
        data = json.dumps(scope, sort_keys=True, ensure_ascii=True, separators=(',', ':'), allow_nan=False).encode('ascii')
    except (ValueError, TypeError):
        raise Stop('Invalid conversation source fields') from None
    return hashlib.sha256(data).hexdigest()


def stage(note, candidate, *, bot_id, boundary, read_count, after, now):
    if (not valid_id(boundary) or not isinstance(candidate, Candidate) or candidate.notification_id==boundary
            or not aware(after) or not aware(now) or not aware(candidate.event_at) or not after < candidate.event_at <= now
            or type(read_count) is not int or not 2 <= read_count <= 5):
        raise Stop('Conversation staging requires a new complete notification scan')
    try:
        created = datetime.fromisoformat(note['createdAt'].replace('Z', '+00:00'))
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Stop('Conversation source creation time is not established') from None
    if not aware(created) or not after < created <= candidate.event_at:
        raise Stop('Conversation is outside the new policy period')
    if len(note.get('text', '') or '') > 4000:
        raise Stop('Conversation source is too long to stage without review')
    return Conversation(boundary, candidate, source_digest(note, candidate, bot_id=bot_id), read_count, now)


def check_source(ticket, note, *, bot_id, now):
    """Authenticate the staged source, independently from the reply payload."""
    if not isinstance(ticket, Conversation) or not aware(now) or not aware(ticket.observed_at):
        raise Stop('Conversation decision has no verified staging ticket')
    if not 0 <= (now - ticket.observed_at).total_seconds() <= 600:
        raise Stop('Conversation snapshot expired; keep its notification unconsumed')
    if source_digest(note, ticket.candidate, bot_id=bot_id) != ticket.source_digest:
        raise Stop('Conversation source or audience changed; no reply')


def normalize_decision(decision):
    if decision is None:
        return None
    if not isinstance(decision, str):
        raise Stop('Conversation decision is not plain text')
    answer = decision.strip()
    if (not 1 <= len(answer) <= 500 or '@' in unicodedata.normalize('NFKC', answer)
            or re.search(r'(?i)https?://',unicodedata.normalize('NFKC',answer))):
        raise Stop('Conversation response violates the existing send policy')
    return answer


def check_decision(ticket, note, decision, *, bot_id, now):
    check_source(ticket,note,bot_id=bot_id,now=now)
    return normalize_decision(decision)
