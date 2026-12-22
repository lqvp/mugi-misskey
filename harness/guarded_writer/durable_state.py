"""Private single-host SQLite state for the writer; never initialize on open.

The database is independent of the Git remote. Provision it and its lock inode
explicitly as a separate administration step. Do not copy a live DB or run a
second writer against a different copy. This adapter assumes a trusted local
filesystem that supports fsync, SQLite locks, and flock, not an NFS mount.
"""
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
import fcntl
import os
from pathlib import Path
import sqlite3
import stat

from .reply_transaction import Stop, aware, valid_id
from .witness import Pin, checked_pin
from .writer_runner import Cursor


SCHEMA = '''
CREATE TABLE state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  deployment TEXT NOT NULL,
  ref_oid TEXT NOT NULL,
  ref_generation INTEGER NOT NULL CHECK (ref_generation >= 1),
  boundary TEXT NOT NULL,
  cursor_generation INTEGER NOT NULL CHECK (cursor_generation >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  last_attempt TEXT,
  lock_device INTEGER NOT NULL,
  lock_inode INTEGER NOT NULL
);
'''


@dataclass(frozen=True)
class State:
    pin: Pin
    cursor: Cursor
    enabled: bool
    last_attempt: datetime | None


class DurableState:
    def __init__(self, directory: Path, deployment: str):
        if not directory.is_absolute() or not valid_id(deployment):
            raise Stop('A pinned private writer directory and deployment ID are required')
        self.directory = directory
        self.db = directory / 'writer-state.db'
        self.lock = directory / 'writer-state.lock'
        self.deployment = deployment

    @staticmethod
    def private(info, *, directory=False):
        expected = stat.S_ISDIR if directory else stat.S_ISREG
        if (info.st_uid != os.getuid() or not expected(info.st_mode)
                or info.st_mode & 0o077 or (not directory and info.st_nlink != 1)):
            raise Stop('Writer state path is not a private owned inode')

    @contextmanager
    def exclusive(self):
        try:
            self.private(self.directory.lstat(), directory=True)
            fd = os.open(self.lock, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            raise Stop('Writer lock or its directory is missing or inaccessible') from None
        try:
            self.private(os.fstat(fd))
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Stop('Writer or reconciliation already holds the single-host lock') from None
            opened = os.fstat(fd)
            try:
                named = self.lock.lstat()
            except OSError:
                raise Stop('Writer lock inode is no longer at its fixed path') from None
            self.private(named)
            ident = (opened.st_dev, opened.st_ino)
            with self.transaction() as connection:
                pinned = connection.execute('SELECT lock_device, lock_inode FROM state WHERE singleton=1').fetchone()
            if pinned != ident or (named.st_dev, named.st_ino) != ident:
                raise Stop('Writer lock inode differs from the pinned deployment')
            yield
        finally:
            os.close(fd)

    @contextmanager
    def transaction(self, write=False):
        connection = None
        try:
            self.private(self.directory.lstat(), directory=True)
            self.private(self.db.lstat())
            connection = sqlite3.connect(self.db.as_uri() + '?mode=rw', uri=True, isolation_level=None, timeout=4)
            if connection.execute('PRAGMA journal_mode').fetchone() != ('delete',):
                raise Stop('Writer state requires SQLite rollback journal mode')
            connection.execute('PRAGMA synchronous=EXTRA')
            if connection.execute('PRAGMA synchronous').fetchone() != (3,):
                raise Stop('Writer database does not support full synchronous commits')
            connection.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            yield connection
            connection.execute('COMMIT')
        except (sqlite3.Error, OSError):
            raise Stop('Writer state unavailable or transaction outcome uncertain; do not recreate or retry') from None
        finally:
            if connection is not None:
                connection.close()

    def load_state(self, connection):
        values = connection.execute('SELECT singleton, deployment, ref_oid, ref_generation, boundary, '
                                    'cursor_generation, enabled, last_attempt FROM state').fetchall()
        if len(values) != 1:
            raise Stop('Writer state must contain exactly one deployment row')
        singleton, deployment, oid, generation, boundary, cursor_generation, enabled, attempt = values[0]
        if (singleton != 1 or deployment != self.deployment or not valid_id(boundary)
                or type(cursor_generation) is not int or cursor_generation < 1
                or enabled not in (0, 1) or type(enabled) is not int):
            raise Stop('Writer deployment, cursor or enable state cannot be verified')
        if attempt is not None:
            try:
                attempt = datetime.fromisoformat(attempt)
            except (TypeError, ValueError):
                raise Stop('Recorded attempt time is invalid') from None
            if not aware(attempt):
                raise Stop('Recorded attempt time has no timezone')
        return State(checked_pin(Pin(oid, generation)), Cursor(cursor_generation, boundary), bool(enabled), attempt)

    def verify(self):
        with self.transaction() as connection:
            return self.load_state(connection)

    def load_pin(self):
        return self.verify().pin

    def save_pin(self, before, after):
        checked_pin(before); checked_pin(after)
        if after.generation <= before.generation or after.oid == before.oid:
            return False
        with self.transaction(write=True) as connection:
            if self.load_state(connection).pin != before:
                return False
            connection.execute('UPDATE state SET ref_oid=?, ref_generation=? WHERE singleton=1', (after.oid,after.generation))
        return self.load_pin() == after

    def read(self):
        return self.verify().cursor

    def compare_and_put(self, before, after):
        if (not isinstance(before, Cursor) or not isinstance(after, Cursor) or not valid_id(after.boundary)
                or after.boundary == before.boundary or after.generation != before.generation + 1):
            return False
        with self.transaction(write=True) as connection:
            if self.load_state(connection).cursor != before:
                return False
            connection.execute('UPDATE state SET boundary=?, cursor_generation=? WHERE singleton=1',
                               (after.boundary, after.generation))
        return self.read() == after

    @contextmanager
    def admit_tick(self, now):
        if not aware(now):
            raise Stop('Writer attempt must have a timezone')
        with self.exclusive():
            with self.transaction(write=True) as connection:
                current = self.load_state(connection)
                admitted = current.enabled and (current.last_attempt is None or
                                                 (now - current.last_attempt).total_seconds() >= 3600)
                if admitted:
                    connection.execute('UPDATE state SET last_attempt=? WHERE singleton=1', (now.isoformat(),))
            if admitted and self.verify().last_attempt != now:
                raise Stop('Writer attempt was not durably recorded')
            try:
                yield admitted
            except Exception:
                if admitted:
                    self.pause_held()
                raise

    def pause_held(self):
        with self.transaction(write=True) as connection:
            self.load_state(connection)
            connection.execute('UPDATE state SET enabled=0 WHERE singleton=1')
        if self.verify().enabled:
            raise Stop('Writer pause was not durably confirmed')

    @contextmanager
    def reconciliation(self):
        """Hold the same process lock, and leave the durable writer disabled upon exit."""
        with self.exclusive():
            self.pause_held()
            yield lambda: self.verify().enabled is False
