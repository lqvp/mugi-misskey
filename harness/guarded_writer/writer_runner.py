"""One bounded write run. Durable cursor and hourly lease implementations are injected."""
from dataclasses import dataclass, replace

from .api_transport import MisskeyApi, scan_to_boundary
from .reply_transaction import Stop, advance, aware, dispatch, valid_id, validate_journal


@dataclass(frozen=True)
class Identity:
    host: str
    username: str
    bot_id: str


@dataclass(frozen=True)
class Cursor:
    generation: int
    boundary: str


TERMINAL = {'confirmed', 'already-handled', 'ineligible', 'unverified-note',
            'not-anonymously-readable', 'not-authorized'}


def run_once(identity, token, *, journal, cursor, admit_tick, now, approve_ack, approve_reply,
             api_factory=MisskeyApi, write_enabled=False):
    """Call admit_tick(now) to acquire the exclusive persisted hourly writer lease.

    It must persist its attempt before yielding True, and exclude reconciliation.
    There is no retry or second transport in one run. The caller reports Stop.
    """
    if write_enabled is not True:
        return 'writer-disabled'
    if not isinstance(identity, Identity) or not aware(now):
        raise Stop('Run requires pinned identity and timezone-aware time')
    with admit_tick(now) as admitted:
        if admitted is not True:
            return 'not-admitted'
        original = cursor.read()
        if (not isinstance(original, Cursor) or type(original.generation) is not int or original.generation < 1
                or not valid_id(original.boundary)):
            raise Stop('Persisted notification boundary is missing or invalid')
        state = validate_journal(journal.read())
        if any(item.state == 'pending' for item in state.entries):
            raise Stop('A prior send is unresolved; no sends are allowed')
        api = api_factory(identity.host, token, identity.username, identity.bot_id, write_enabled=True)
        if (api.host, api.username, api.expected_id) != (identity.host, identity.username, identity.bot_id):
            raise Stop('Transport identity does not match the fixed writer configuration')
        events = scan_to_boundary(api, original.boundary)
        completed = original.boundary
        deferred = False
        for key, candidate in events:
            if candidate is not None:
                for action, authorize in (('ack', approve_ack), ('reply', approve_reply)):
                    result = dispatch(journal, api, candidate, identity.bot_id, authorize, now=now, action=action)
                    if result == 'deferred-budget':
                        deferred = True
                        break
                    if result not in TERMINAL:
                        raise Stop('Dispatch outcome could not be classified')
                if deferred:
                    break
            completed = key
        if completed != original.boundary:
            advance(cursor, original, replace(original, generation=original.generation + 1, boundary=completed))
        if deferred:
            return 'deferred-budget'
        return 'caught-up'
