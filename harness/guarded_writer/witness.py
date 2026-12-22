"""Enforce append-only journal generations from a separately persisted pin."""
from dataclasses import dataclass, replace
import re
from typing import Callable

from .reply_transaction import Journal, RunState, Stop, validate_journal


@dataclass(frozen=True)
class Pin:
    oid: str
    generation: int


def checked_pin(value):
    if (not isinstance(value, Pin) or not isinstance(value.oid, str)
            or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', value.oid)
            or type(value.generation) is not int or value.generation < 1):
        raise Stop('Rollback witness is missing or invalid; do not recreate it')
    return value


def run_transition(before, after):
    old, new = before.run, after.run
    if before.entries != after.entries or any(entry.state=='pending' for entry in before.entries) or new is None:
        return False
    if old is None:
        return before.generation==1 and not before.entries and new==RunState(new.boundary)
    if (old.conversation_started is None and new.conversation_started is not None and old.enabled
            and old.lease is None and new==replace(old,conversation_started=new.conversation_started)):
        return True
    if new.conversation_started!=old.conversation_started:
        return False
    if old.lease is not None:
        p, q = old.conversation, new.conversation
        if p is None and q is not None:
            return old.conversation_started is not None and q.decision_digest is None and new == replace(old,conversation=q)
        if p is not None:
            if p.decision_digest is None and q is not None and q.decision_digest is not None:
                age=(new.last_attempt-old.last_attempt).total_seconds()
                return (0<=age<=600 and q==replace(p,decision_digest=q.decision_digest,reply_text_digest=q.reply_text_digest)
                        and new==replace(old,conversation=q,last_attempt=new.last_attempt))
            if new==replace(old,lease=None,enabled=False,conversation=None):
                return True  # Operator reconciliation path, never a timeout takeover.
            if p.decision_digest is None:
                return False
            if new==replace(old,lease=None,conversation=None):
                return True  # Verified finisher, e.g. budget deferral without cursor advance.
            return (old.boundary!=p.notification_id and new==replace(old,boundary=p.notification_id,
                    cursor_generation=old.cursor_generation+1))
        if new == replace(old,lease=None) or new == replace(old,lease=None,enabled=False):
            return True
        return (new.boundary!=old.boundary and new==replace(old,boundary=new.boundary,
                                                          cursor_generation=old.cursor_generation+1))
    if old.activated_at is None:
        return new.activated_at is not None and new==replace(old,activated_at=new.activated_at,enabled=True)
    if new == replace(old,enabled=not old.enabled):
        return True
    if not old.enabled or new.lease is None or new.last_attempt is None:
        return False
    delta=(new.last_attempt-old.last_attempt).total_seconds() if old.last_attempt is not None else float('inf')
    if new.event_keys==old.event_keys:
        return delta>=3600 and new==replace(old,lease=new.lease,last_attempt=new.last_attempt)
    added=len(new.event_keys)-len(old.event_keys)
    return (1<=added<=16 and new.event_keys[:len(old.event_keys)]==old.event_keys and delta>=300
            and new==replace(old,lease=new.lease,last_attempt=new.last_attempt,event_keys=new.event_keys))


def check_transition(before, after):
    """Require exactly one allowed send-state transition per journal commit."""
    validate_journal(before); validate_journal(after)
    if (after.generation != before.generation + 1 or after.send_after != before.send_after
            or after.no_repeat != before.no_repeat):
        return False
    if before.run != after.run:
        return run_transition(before,after)
    if before.run is not None:
        r=before.run
        if (r.lease is None or (r.conversation_started is not None and r.conversation is None)
                or (r.conversation is not None and r.conversation.decision_digest is None)):
            return False
    prior = [index for index, item in enumerate(before.entries) if item.state == 'pending']
    if len(prior) > 1:
        return False
    if not prior:
        p=before.run.conversation if before.run is not None else None
        if p is not None:
            if len(after.entries)!=len(before.entries)+1:
                return False
            e=after.entries[-1]
            if ((e.note_id,e.actor_id,e.bot_id,e.local_only)!=(p.note_id,p.actor_id,p.bot_id,p.local_only)
                    or (e.action=='ack' and not p.local_only)
                    or (e.action=='reply' and (p.reply_text_digest is None or e.text_digest!=p.reply_text_digest))):
                return False
        return (len(after.entries) == len(before.entries) + 1
                and after.entries[:-1] == before.entries and after.entries[-1].state == 'pending'
                and after.entries[-1].note_id not in before.no_repeat and after.entries[-1].reply_id is None
                and not any(e.state == 'retired' and e.note_id == after.entries[-1].note_id for e in before.entries))
    if len(after.entries) != len(before.entries):
        return False
    index = prior[0]
    if after.entries[:index] != before.entries[:index] or after.entries[index+1:] != before.entries[index+1:]:
        return False
    old, new = before.entries[index], after.entries[index]
    if new.reconciled_at is not None:
        return (new.reconciled_at >= old.started_at
                and (new == replace(old, state='retired', reconciled_at=new.reconciled_at)
                     or ((old.action == 'ack' or old.reply_id is not None)
                         and new == replace(old, state='confirmed', reconciled_at=new.reconciled_at))))
    if old.action == 'reply' and old.reply_id is None and new.reply_id is not None:
        return new == replace(old, reply_id=new.reply_id)
    if old.action == 'ack' or old.reply_id is not None:
        return new == replace(old, state='confirmed')
    return False


class HistoryWitness:
    """Reads history from fetched Git objects and writes an independent pin.

    load_pin and save_pin operate on the durable witness. save_pin must refuse
    if old is no longer current and verify the exact replacement before return.
    parents_and_journal must return only objects with validated signer and tree.
    """
    def __init__(self, load_pin: Callable, save_pin: Callable, parents_and_journal: Callable):
        self.load_pin = load_pin
        self.save_pin = save_pin
        self.parents_and_journal = parents_and_journal

    def __call__(self, tip: str, latest: Journal):
        known = checked_pin(self.load_pin())
        target = checked_pin(Pin(tip, latest.generation))
        gap = target.generation - known.generation
        if gap == 0:
            return target == known
        if not 1 <= gap <= 32:
            return False
        pointer = tip
        value = latest
        for _ in range(gap):
            parents, found = self.parents_and_journal(pointer)
            if len(parents) != 1 or found != value:
                return False
            parent = parents[0]
            checked_pin(Pin(parent, value.generation - 1))
            _, prior = self.parents_and_journal(parent)
            if not check_transition(prior, value):
                return False
            pointer, value = parent, prior
        if pointer != known.oid or value.generation != known.generation:
            return False
        if self.save_pin(known, target) is not True:
            return False
        return checked_pin(self.load_pin()) == target
