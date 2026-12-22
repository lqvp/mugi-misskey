"""Inspect uncertain sends. This module cannot send to Misskey."""
from dataclasses import replace
import hashlib

from .reply_transaction import Stop, advance, aware, validate_journal, visibility_profile


def pending(journal):
    entries = [(i, item) for i, item in enumerate(validate_journal(journal).entries) if item.state == 'pending']
    if len(entries) != 1:
        raise Stop('Exactly one unsettled operation is required for reconciliation')
    return entries[0]


def inspect(api, entry):
    """Only a positive match is usable; missing API data does not prove no send occurred."""
    api.verify_identity()
    if api.expected_id != entry.bot_id:
        raise Stop('Reconciliation credentials do not match the recorded bot')
    if entry.action == 'reply' and entry.reply_id is None:
        return 'unknown'
    key = entry.reply_id if entry.action == 'reply' else entry.note_id
    try:
        note = api.show(key)
    except Stop:
        return 'unknown'
    if (not isinstance(note, dict) or note.get('id') != key or note.get('channel') is not None
            or note.get('channelId') is not None or note.get('deletedAt') is not None
            or note.get('isHidden', False) is not False or note.get('isDeleted', False) is not False):
        return 'unknown'
    profile = visibility_profile(note)
    if profile is None or (profile[0], profile[1], profile[3]) != (entry.visibility, entry.local_only, entry.delivery_fingerprint):
        return 'unknown'
    if entry.action == 'reply':
        text = note.get('text')
        if (note.get('replyId') != entry.note_id or note.get('userId') != entry.bot_id
                or not isinstance(text, str) or entry.text_digest != hashlib.sha256(text.encode('utf-8')).hexdigest()
                or (entry.visibility == 'specified' and note.get('visibleUserIds') != [entry.actor_id])):
            return 'unknown'
    else:
        reactions = note.get('myReactions')
        if (note.get('userId') != entry.actor_id or (note.get('myReaction') != '👀'
                and not (isinstance(reactions, list) and '👀' in reactions))):
            return 'unknown'
    return 'confirmed'


def reconcile(store, api, *, decision, now, sender_disabled):
    """Apply an operator's explicit decision after the sender is confirmed disabled.

    decision(entry, evidence) must return literal 'confirm' or 'retire'.
    A retire is a permanent never-repeat marker, not proof of no send.
    """
    if sender_disabled() is not True or not aware(now):
        raise Stop('Stop the sender and verify that it is stopped before reconciliation')
    before = store.read()
    index, old = pending(before)
    if now < old.started_at:
        raise Stop('Reconciliation time predates the saved operation')
    evidence = inspect(api, old)
    choice = decision(old, evidence)
    if choice == 'confirm' and evidence == 'confirmed':
        sealed = replace(old, state='confirmed', reconciled_at=now)
    elif choice == 'retire':
        sealed = replace(old, state='retired', reconciled_at=now)
    else:
        raise Stop('No supported positive confirmation or retirement was approved')
    if sender_disabled() is not True:
        raise Stop('Sender is no longer confirmed stopped')
    after = replace(before, generation=before.generation + 1,
                    entries=before.entries[:index] + (sealed,) + before.entries[index+1:])
    advance(store, before, after)
    return sealed.state
