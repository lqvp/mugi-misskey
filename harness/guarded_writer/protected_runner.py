"""Use the same protected signed ref for cursor, activation floor and sticky execution lease."""
from contextlib import contextmanager
from dataclasses import dataclass, replace
import re
import secrets

from .reply_transaction import RunState, Stop, advance, aware, valid_id, validate_journal
from .writer_runner import Cursor, run_once


def journal_state(store):
    return validate_journal(store.read())


def bootstrap_disabled(store, boundary):
    if not valid_id(boundary):
        raise Stop('A verified existing boundary is required')
    base=journal_state(store)
    if base.run is not None or base.generation!=1 or base.entries:
        raise Stop('Runtime initialization is only allowed once, after the fixed genesis')
    after=replace(base,generation=2,run=RunState(boundary))
    advance(store,base,after)
    return after.run


def activate(store, now, *, gate):
    if not aware(now) or gate() is not True:
        raise Stop('Activation requires explicit final authorization and verified preflight')
    before=journal_state(store)
    run=before.run
    if run is None or run.enabled or run.lease is not None or run.activated_at is not None or now<before.send_after:
        raise Stop('No clean disabled runtime to activate')
    after=replace(before,generation=before.generation+1,run=replace(run,activated_at=now,enabled=True))
    advance(store,before,after)
    return after.run


def retire_lease_with_writer_stopped(store, *, disabled_proof, now, api=None, decision=None):
    """Never use from the hourly writer. Retain the lease on any uncertainty.

    disabled_proof must prove the external launcher is stopped and its prior
    process absent, for the full manual maintenance window. Do not rearm here.
    """
    if disabled_proof() is not True or not aware(now):
        raise Stop('Stop new launches and prove the previous writer process is absent')
    state=journal_state(store)
    if state.run is None or state.run.lease is None:
        raise Stop('No protected execution lease to reconcile')
    expected=state.run.lease
    def still_stopped():
        current=journal_state(store)
        return (disabled_proof() is True and current.run is not None and current.run.lease==expected)
    if any(entry.state=='pending' for entry in state.entries):
        from .reconcile import reconcile
        if api is None or not callable(decision):
            raise Stop('Pending send requires a separate explicit operator decision')
        reconcile(store,api,decision=decision,now=now,sender_disabled=still_stopped)
    if not still_stopped():
        raise Stop('The external stop or protected execution lease has changed')
    state=journal_state(store)
    if any(entry.state=='pending' for entry in state.entries) or state.run.lease!=expected:
        raise Stop('Pending send or lease remains unresolved')
    after=replace(state,generation=state.generation+1,run=replace(state.run,lease=None,enabled=False,conversation=None))
    advance(store,state,after)
    return after.run


@dataclass(frozen=True)
class Signal:
    digest: str
    received_at: object


def event_keys(signals, run, now):
    if not isinstance(signals,tuple) or not 1<=len(signals)<=16:
        raise Stop('Invalid signal batch')
    for s in signals:
        if (not isinstance(s,Signal) or not isinstance(s.digest,str) or re.fullmatch(r'[0-9a-f]{64}',s.digest) is None
                or not aware(s.received_at) or not run.activated_at < s.received_at <= now
                or (now-s.received_at).total_seconds()>1200):
            raise Stop('Signal is stale, invalid, or not in the active period')
    new=tuple(dict.fromkeys(s.digest for s in signals if s.digest not in run.event_keys))
    if len(run.event_keys)+len(new)>1024:
        raise Stop('Durable signal history is full; do not prune or restart it')
    return new


class ProtectedRunner:
    def __init__(self, store, *, event_signals=None):
        self.store=store
        self.event_signals=event_signals
        self.claim=None
        self.cursor=LeasedCursor(self)
        self.journal=LeasedJournal(self)

    def checked(self):
        state=journal_state(self.store)
        if self.claim is None or state.run is None or state.run.lease!=self.claim or not state.run.enabled:
            raise Stop('The original signed execution lease is not held')
        return state

    @contextmanager
    def admit_tick(self, now):
        state=journal_state(self.store)
        run=state.run
        if not aware(now) or run is None:
            raise Stop('Signed runtime state is not initialized')
        if run.lease is not None or any(e.state=='pending' for e in state.entries):
            raise Stop('A prior run or send is unresolved; no automatic takeover')
        if not run.enabled or now<run.activated_at:
            yield False
            return
        added=() if self.event_signals is None else event_keys(self.event_signals,run,now)
        if self.event_signals is not None and not added:
            yield False
            return
        spacing=3600 if self.event_signals is None else 300
        if run.last_attempt is not None and (now-run.last_attempt).total_seconds()<spacing:
            yield False
            return
        if self.claim is not None:
            raise Stop('A runner instance cannot hold overlapping claims')
        claim=secrets.token_hex(16)
        held=replace(state,generation=state.generation+1,run=replace(run,lease=claim,last_attempt=now,
                                                                    event_keys=run.event_keys+added))
        advance(self.store,state,held)
        self.claim=claim
        try:
            yield True
            end=self.checked()
            if any(e.state=='pending' for e in end.entries):
                raise Stop('A prior send is unresolved; keep the signed lease')
            if end.run.conversation is not None:
                if end.run.conversation.decision_digest is not None:
                    raise Stop('Unexpected concurrent conversation finisher')
                return  # Deliberately keep the signed claim until the designated completion.
            clear=replace(end,generation=end.generation+1,run=replace(end.run,lease=None))
            advance(self.store,end,clear)
        finally:
            self.claim=None

    def run(self, identity, token, **settings):
        return run_once(identity,token,journal=self.journal,cursor=self.cursor,admit_tick=self.admit_tick,**settings)


class LeasedCursor:
    def __init__(self, runner):
        self.runner=runner

    def read(self):
        current=self.runner.checked().run
        return Cursor(current.cursor_generation,current.boundary)

    def compare_and_put(self, before, after):
        current=self.runner.checked()
        run=current.run
        if (before!=Cursor(run.cursor_generation,run.boundary) or after.generation!=before.generation+1
                or not valid_id(after.boundary) or before.boundary==after.boundary):
            return False
        target=replace(current,generation=current.generation+1,
                       run=replace(run,boundary=after.boundary,cursor_generation=after.generation))
        return self.runner.store.compare_and_put(current,target)


class LeasedJournal:
    def __init__(self, runner):
        self.runner=runner

    def read(self):
        return self.runner.checked()

    def compare_and_put(self, before, after):
        if self.runner.checked()!=before or before.run!=after.run:
            return False
        return self.runner.store.compare_and_put(before,after)
