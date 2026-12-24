"""SQLite-backed job queue shared by the receiver, scheduler and worker."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any


class JobStore:
    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.path, timeout=30, check_same_thread=False)
        self._lock = threading.RLock()
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=30000")
        self._init_schema()

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS jobs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              kind TEXT NOT NULL,
              dedupe_key TEXT NOT NULL UNIQUE,
              payload TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'queued',
              created_at REAL NOT NULL,
              started_at REAL,
              finished_at REAL,
              error TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id);
            CREATE TABLE IF NOT EXISTS rate_limits (
              day TEXT NOT NULL,
              user_id TEXT NOT NULL,
              count INTEGER NOT NULL,
              PRIMARY KEY(day, user_id)
            );
            """
        )
        self._conn.commit()

    def enqueue(self, kind: str, dedupe_key: str, payload: dict[str, Any]) -> tuple[int | None, bool]:
        now = time.time()
        with self._lock:
            try:
                cur = self._conn.execute(
                    "INSERT INTO jobs(kind, dedupe_key, payload, status, created_at) VALUES(?, ?, ?, 'queued', ?)",
                    (kind, dedupe_key, json.dumps(payload, ensure_ascii=False), now),
                )
                self._conn.commit()
                return int(cur.lastrowid), True
            except sqlite3.IntegrityError:
                self._conn.rollback()
                return None, False

    def _job_from_row(self, row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        job = dict(row)
        job["payload"] = json.loads(job["payload"])
        return job

    def get(self, job_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM jobs WHERE id = ?",
                (job_id,),
            ).fetchone()
            return self._job_from_row(row)

    def get_by_dedupe_key(self, dedupe_key: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM jobs WHERE dedupe_key = ?",
                (dedupe_key,),
            ).fetchone()
            return self._job_from_row(row)

    def list_jobs(self, status: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if status is None:
                rows = self._conn.execute("SELECT * FROM jobs ORDER BY id").fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM jobs WHERE status = ? ORDER BY id",
                    (status,),
                ).fetchall()
            return [self._job_from_row(row) for row in rows if row is not None]

    def claim_next(self) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1"
            ).fetchone()
            if row is None:
                return None
            updated = self._conn.execute(
                "UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'",
                (time.time(), row["id"]),
            )
            self._conn.commit()
            if updated.rowcount != 1:
                return None
            job = dict(row)
            job["payload"] = json.loads(job["payload"])
            job["status"] = "running"
            return job

    def mark_done(self, job_id: int) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE jobs SET status = 'done', finished_at = ?, error = NULL WHERE id = ?",
                (time.time(), job_id),
            )
            self._conn.commit()

    def mark_failed(self, job_id: int, error: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?",
                (time.time(), error[:2000], job_id),
            )
            self._conn.commit()

    def recover_running(self) -> int:
        with self._lock:
            cur = self._conn.execute(
                "UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE status = 'running'",
                (time.time(), "worker restarted while job was running"),
            )
            self._conn.commit()
            return int(cur.rowcount)

    def counts(self) -> dict[str, int]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT status, COUNT(*) AS n FROM jobs GROUP BY status"
            ).fetchall()
            result = {row["status"]: int(row["n"]) for row in rows}
            for status in ("queued", "running", "done", "failed"):
                result.setdefault(status, 0)
            return result

    def daily_count(self, day: str, user_id: str) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT count FROM rate_limits WHERE day = ? AND user_id = ?",
                (day, user_id),
            ).fetchone()
            return int(row["count"]) if row else 0

    def take_daily_slot(self, day: str, user_id: str, limit: int) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT count FROM rate_limits WHERE day = ? AND user_id = ?",
                (day, user_id),
            ).fetchone()
            count = int(row["count"]) if row else 0
            if count >= limit:
                return False
            self._conn.execute(
                "INSERT INTO rate_limits(day, user_id, count) VALUES(?, ?, 1) "
                "ON CONFLICT(day, user_id) DO UPDATE SET count = count + 1",
                (day, user_id),
            )
            self._conn.commit()
            return True

    def close(self) -> None:
        with self._lock:
            self._conn.close()
