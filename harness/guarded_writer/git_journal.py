"""Compare-and-update one metadata-only journal in a Git repository."""
from dataclasses import asdict
from datetime import datetime
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile

from .reply_transaction import ConversationPhase, Entry, Journal, RunState, Stop, validate_journal
from .witness import HistoryWitness, check_transition


_OID = re.compile(r'[a-f0-9]{40}|[a-f0-9]{64}')
_MAX_BYTES = 1_000_000


def serialize(journal):
    checked = validate_journal(journal)
    data = {'generation': checked.generation, 'send_after': checked.send_after.isoformat(),
            'no_repeat': sorted(checked.no_repeat),
            'entries': [dict(asdict(row), started_at=row.started_at.isoformat(),
                             reconciled_at=row.reconciled_at.isoformat() if row.reconciled_at is not None else None)
                        for row in checked.entries]}
    if checked.run is not None:
        data['run'] = dict(asdict(checked.run),
                           activated_at=checked.run.activated_at.isoformat() if checked.run.activated_at else None,
                           last_attempt=checked.run.last_attempt.isoformat() if checked.run.last_attempt else None)
        if not checked.run.event_keys:
            del data['run']['event_keys']
        if checked.run.conversation_started is None:
            del data['run']['conversation_started']
        else:
            data['run']['conversation_started']=checked.run.conversation_started.isoformat()
        if checked.run.conversation is None:
            del data['run']['conversation']
        else:
            data['run']['conversation']['event_at']=checked.run.conversation.event_at.isoformat()
    encoded = json.dumps(data,sort_keys=True,separators=(',',':')).encode()
    if len(encoded) > _MAX_BYTES:
        raise Stop('Journal exceeded the maximum supported size')
    return encoded


def deserialize(encoded):
    try:
        if len(encoded) > _MAX_BYTES:
            raise ValueError
        raw = json.loads(encoded)
        core={'generation','send_after','no_repeat','entries'}
        if set(raw) not in (core,core|{'run'}):
            raise ValueError
        if not isinstance(raw['no_repeat'], list) or len(raw['no_repeat']) != len(set(raw['no_repeat'])):
            raise ValueError
        entry_keys = {'note_id', 'state', 'reply_id', 'action', 'actor_id', 'bot_id', 'started_at', 'visibility',
                      'local_only', 'delivery_fingerprint', 'reconciled_at', 'text_digest'}
        if not isinstance(raw['entries'], list) or any(not isinstance(e, dict) or set(e) != entry_keys for e in raw['entries']):
            raise ValueError
        def load_entry(row):
            started = datetime.fromisoformat(row['started_at'])
            ended = datetime.fromisoformat(row['reconciled_at']) if row['reconciled_at'] is not None else None
            return Entry(**dict(row, started_at=started, reconciled_at=ended))
        run=raw.get('run')
        if 'run' in raw:
            run_fields={'boundary','cursor_generation','activated_at','last_attempt','lease','enabled'}
            if not isinstance(run,dict) or not run_fields <= set(run) <= run_fields|{'event_keys','conversation','conversation_started'}:
                raise ValueError
            if 'event_keys' in run and (not isinstance(run['event_keys'],list) or not run['event_keys']):
                raise ValueError
            phase=run.get('conversation')
            if 'conversation' in run:
                if not isinstance(phase,dict) or set(phase)!={'note_id','notification_id','actor_id','bot_id','event_kind','event_at','fingerprint','pages','local_only','decision_digest','reply_text_digest'}:
                    raise ValueError
                phase=ConversationPhase(**dict(phase,event_at=datetime.fromisoformat(phase['event_at'])))
            floor=datetime.fromisoformat(run['conversation_started']) if 'conversation_started' in run else None
            run=RunState(**dict(run,event_keys=tuple(run.get('event_keys',())),conversation=phase,conversation_started=floor,
                                activated_at=datetime.fromisoformat(run['activated_at']) if run['activated_at'] is not None else None,
                                last_attempt=datetime.fromisoformat(run['last_attempt']) if run['last_attempt'] is not None else None))
        return validate_journal(Journal(raw['generation'], datetime.fromisoformat(raw['send_after']),
                                       frozenset(raw['no_repeat']), tuple(load_entry(e) for e in raw['entries']),run))
    except (TypeError, KeyError, ValueError, OverflowError):
        raise Stop('Journal encoding is unverified; no fallback') from None


class GitJournalStore:
    """A transaction requires a pinned remote tip and an exact read after push.

    Use a private checkout owned by just one process. Different writable
    processes must use separate checkouts. Production must set signed=True and
    install a witness callback that rejects any rollback across restarts.
    """

    def __init__(self, checkout: Path, remote: str, ref: str, journal_path: str, *, signed: bool,
                 witness=None, signer_fingerprint=None, genesis=None, load_pin=None, save_pin=None,
                 protected_ref_only=False, verify_protection=None):
        if not (re.fullmatch(r'refs/heads/[A-Za-z0-9_-]{1,48}', ref)
                and re.fullmatch(r'[A-Za-z0-9_-]+/[A-Za-z0-9_-]+\.json', journal_path)
                and (re.fullmatch(r'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.git', remote)
                     or (not signed and remote.startswith('/')))):
            raise Stop('Invalid Git journal settings')
        if type(protected_ref_only) is not bool or (protected_ref_only and (not signed or not callable(verify_protection)
                or any(item is not None for item in (witness, load_pin, save_pin)))):
            raise Stop('Protected-ref-only mode requires explicit live protection verification and no second witness')
        if signed and not (isinstance(signer_fingerprint, str) and re.fullmatch(r'[A-F0-9]{40}|[A-F0-9]{64}', signer_fingerprint)
                           and isinstance(genesis, str) and _OID.fullmatch(genesis)
                           and (protected_ref_only or (callable(load_pin) and callable(save_pin)))):
            raise Stop('Signed journal requires pinned signer, genesis and a supported rollback guard')
        if not signed and callable(witness) is False:
            raise Stop('Local test journal requires a witness')
        self.checkout, self.remote, self.ref, self.path = checkout, remote, ref, journal_path
        self.signed = signed
        self.signer_fingerprint, self.genesis = signer_fingerprint, genesis
        self.protected_ref_only = protected_ref_only
        self.verify_protection = verify_protection
        self._known_protected_ref = None
        self.witness = (self._verify_protected_history if protected_ref_only else
                        HistoryWitness(load_pin, save_pin, self.verified_history) if signed else witness)
        self.pinned = None

    def git(self, *args, payload=None, env=None, include_stderr=False):
        try:
            env = dict(os.environ if env is None else env, GIT_NO_REPLACE_OBJECTS='1')
            p = subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false', *args],
                               cwd=self.checkout, input=payload, capture_output=True, timeout=20, check=True, env=env)
            return p.stdout + p.stderr if include_stderr else p.stdout
        except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
            raise Stop('Git journal operation failed or has unknown result; no retry') from None

    @staticmethod
    def oid(blob):
        txt = blob.decode('ascii').strip()
        if not _OID.fullmatch(txt):
            raise Stop('Invalid Git object ID')
        return txt

    def remote_tip(self):
        # FETCH_HEAD is safe only because the checkout is private to this process.
        self.git('fetch', '--no-tags', '--no-write-commit-graph', self.remote, self.ref)
        return self.oid(self.git('rev-parse', '--verify', 'FETCH_HEAD^{commit}'))

    def verify_signature(self, oid):
        if not isinstance(oid, str) or not _OID.fullmatch(oid):
            raise Stop('Invalid signed commit ID')
        if not self.signed:
            return
        raw = self.git('verify-commit', '--raw', oid, include_stderr=True)
        matches = [line.split() for line in raw.splitlines() if line.startswith(b'[GNUPG:] VALIDSIG ')]
        if len(matches) != 1 or not any(field == self.signer_fingerprint.encode() for field in (matches[0][2], matches[0][-1])):
            raise Stop('Journal commit does not match the pinned signing key')

    def verified_history(self, oid):
        self.verify_signature(oid)
        fields = self.git('rev-list', '--parents', '-n', '1', oid).decode('ascii').split()
        if fields[0] != oid or not all(map(_OID.fullmatch, fields)):
            raise Stop('Git journal history is malformed')
        field = self.git('ls-tree', '-z', oid, '--', self.path).split(b'\x00')
        if (len(field) != 2 or field[1] or not field[0].startswith(b'100644 blob ')
                or not field[0].endswith(b'\t' + self.path.encode())):
            raise Stop('Journal path is missing or is not a regular tracked file')
        if self.signed and oid != self.genesis:
            if len(fields) != 2 or self.git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', fields[1], oid) != self.path.encode() + b'\x00':
                raise Stop('Journal commit must change the journal file and nothing else')
        encoded = self.git('show', f'{oid}:{self.path}')
        value = deserialize(encoded)
        if self.signed and serialize(value) != encoded:
            raise Stop('Signed journal encoding is not canonical')
        return fields[1:], value

    def transition_allowed(self,before,after):
        if self.protected_ref_only and after.run is None:
            return False
        return check_transition(before,after)

    def _verify_protected_history(self, tip, state):
        """Walk every signed transition from genesis on startup, then only successors."""
        if self.verify_protection(self.remote, self.ref, tip) is not True:
            raise Stop('Canonical GitHub ref or its live monotonic protection is unverified')
        checked = self._known_protected_ref
        if checked is not None and checked[0] == tip:
            return checked[1] == state
        anchor_oid, anchor_state = checked if checked is not None else (self.genesis, None)
        pointer, value = tip, state
        for _ in range(4097):
            if pointer == anchor_oid:
                if anchor_state is not None and value != anchor_state:
                    return False
                if anchor_state is None and (value.generation != 1 or value.entries):
                    return False
                self._known_protected_ref = (tip,state)
                return True
            parents, parsed = self.verified_history(pointer)
            if len(parents) != 1 or parsed != value:
                return False
            parent = parents[0]
            _, previous = self.verified_history(parent)
            if not self.transition_allowed(previous,value):
                return False
            pointer, value = parent, previous
        raise Stop('Signed journal history exceeds the startup verification bound')

    def read(self):
        tip = self.remote_tip()
        if self.signed:
            self.git('merge-base', '--is-ancestor', self.genesis, tip)
            _, initial = self.verified_history(self.genesis)
            if initial.generation != 1 or initial.entries or initial.run is not None:
                raise Stop('Signed journal genesis must begin at generation 1 with no sends')
        _, value = self.verified_history(tip)
        if self.witness(tip, value) is not True:
            raise Stop('Canonical journal did not match the rollback witness or protected ref')
        self.pinned = (tip, value)
        return value

    def compare_and_put(self, before, after):
        if self.pinned is None or self.pinned[1] != before or not self.transition_allowed(before, after):
            return False
        expected = self.pinned[0]
        self.pinned = None
        if self.remote_tip() != expected:
            return False
        if self.protected_ref_only and self.verify_protection(self.remote,self.ref,expected) is not True:
            raise Stop('Live GitHub ref protection no longer matches; do not attempt update')
        data = serialize(after)
        with tempfile.TemporaryDirectory(prefix='git-journal-index-') as scratch:
            env = dict(os.environ, GIT_INDEX_FILE=str(Path(scratch) / 'index'))
            self.git('read-tree', expected, env=env)
            blob = self.oid(self.git('hash-object', '-w', '--stdin', payload=data))
            self.git('update-index', '--add', '--cacheinfo', f'100644,{blob},{self.path}', env=env)
            tree = self.oid(self.git('write-tree', env=env))
            opts = ('-S',) if self.signed else ()
            message = 'Advance send journal\n\nTransaction: ' + secrets.token_hex(16) + '\n'
            commit = self.oid(self.git('commit-tree', *opts, tree, '-p', expected, payload=message.encode()))
        parents = self.git('rev-list', '--parents', '-n', '1', commit).decode('ascii').split()
        if parents != [commit, expected]:
            raise Stop('Journal commit has an unexpected parent')
        _, candidate = self.verified_history(commit)
        if candidate != after:
            raise Stop('Candidate Git journal content does not match intended state')
        result = self.git('push', '--porcelain', f'--force-with-lease={self.ref}:{expected}',
                          self.remote, f'{commit}:{self.ref}')
        # " " signifies a new fast-forward. "=" (up-to-date) is not evidence.
        changed = [line for line in result.splitlines() if line.startswith(b' \t')]
        expected_dest = (':' + self.ref).encode()
        if len(changed) != 1 or not changed[0].split(b'\t')[1].endswith(expected_dest):
            raise Stop('Git did not report one fast-forward journal update')
        tip = self.remote_tip()
        if tip != commit or self.git('show', f'{tip}:{self.path}') != data:
            raise Stop('Remote journal tip or content does not match this transaction')
        if self.witness(tip, after) is not True:
            raise Stop('Rollback witness or protected ref did not confirm the committed state')
        return True
