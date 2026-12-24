"""SQLite-backed job queue shared by the receiver, scheduler and worker."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

PRIORITY_BY_KIND = {
    "webhook": 100,
    "notify-thread": 50,
    "notify": 20,
    "wander": 0,
    "memory-organize": -10,
    "self-improve": -20,
}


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
            CREATE TABLE IF NOT EXISTS fixed_replies (
              dedupe_key TEXT PRIMARY KEY,
              created_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS fixed_reply_limits (
              day TEXT NOT NULL,
              user_id TEXT NOT NULL,
              count INTEGER NOT NULL,
              PRIMARY KEY(day, user_id)
            );
            """
        )
        columns = {
            row["name"]
            for row in self._conn.execute("PRAGMA table_info(jobs)").fetchall()
        }
        if "priority" not in columns:
            self._conn.execute(
                "ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0"
            )
        if "sync_status" not in columns:
            self._conn.execute("ALTER TABLE jobs ADD COLUMN sync_status TEXT")
        if "sync_error" not in columns:
            self._conn.execute("ALTER TABLE jobs ADD COLUMN sync_error TEXT")
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_status_priority "
            "ON jobs(status, priority DESC, id)"
        )
        self._conn.commit()

    def enqueue(
        self,
        kind: str,
        dedupe_key: str,
        payload: dict[str, Any],
        *,
        priority: int | None = None,
    ) -> tuple[int | None, bool]:
        now = time.time()
        if priority is None:
            priority = PRIORITY_BY_KIND.get(kind, 0)
        with self._lock:
            try:
                cur = self._conn.execute(
                    "INSERT INTO jobs(kind, dedupe_key, payload, status, created_at, priority) "
                    "VALUES(?, ?, ?, 'queued', ?, ?)",
                    (
                        kind,
                        dedupe_key,
                        json.dumps(payload, ensure_ascii=False),
                        now,
                        int(priority),
                    ),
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

    def claim_fixed_reply(self, dedupe_key: str) -> bool:
        with self._lock:
            try:
                self._conn.execute(
                    "INSERT INTO fixed_replies(dedupe_key, created_at) VALUES(?, ?)",
                    (dedupe_key, time.time()),
                )
                self._conn.commit()
                return True
            except sqlite3.IntegrityError:
                self._conn.rollback()
                return False

    def release_fixed_reply(self, dedupe_key: str) -> None:
        with self._lock:
            self._conn.execute(
                "DELETE FROM fixed_replies WHERE dedupe_key = ?",
                (dedupe_key,),
            )
            self._conn.commit()

    def take_fixed_reply_slot(self, day: str, user_id: str, limit: int) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT count FROM fixed_reply_limits WHERE day = ? AND user_id = ?",
                (day, user_id),
            ).fetchone()
            if limit > 0 and row is not None and int(row["count"]) >= limit:
                return False
            if row is None:
                self._conn.execute(
                    "INSERT INTO fixed_reply_limits(day, user_id, count) VALUES(?, ?, 1)",
                    (day, user_id),
                )
            else:
                self._conn.execute(
                    "UPDATE fixed_reply_limits SET count = count + 1 "
                    "WHERE day = ? AND user_id = ?",
                    (day, user_id),
                )
            self._conn.commit()
            return True

    def release_fixed_reply_slot(self, day: str, user_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE fixed_reply_limits SET count = count - 1 "
                "WHERE day = ? AND user_id = ? AND count > 0",
                (day, user_id),
            )
            self._conn.execute(
                "DELETE FROM fixed_reply_limits "
                "WHERE day = ? AND user_id = ? AND count <= 0",
                (day, user_id),
            )
            self._conn.commit()

    def prune(
        self,
        *,
        done_before: float,
        failed_before: float,
        claim_before: float,
        day_before: str,
    ) -> dict[str, int]:
        with self._lock:
            done = self._conn.execute(
                "DELETE FROM jobs WHERE status = 'done' "
                "AND COALESCE(finished_at, created_at) < ? "
                "AND (sync_status IS NULL OR sync_status != 'failed')",
                (done_before,),
            ).rowcount
            failed = self._conn.execute(
                "DELETE FROM jobs WHERE status = 'failed' "
                "AND COALESCE(finished_at, created_at) < ? "
                "AND (sync_status IS NULL OR sync_status != 'failed')",
                (failed_before,),
            ).rowcount
            fixed = self._conn.execute(
                "DELETE FROM fixed_replies WHERE created_at < ?",
                (claim_before,),
            ).rowcount
            rate = self._conn.execute(
                "DELETE FROM rate_limits WHERE day < ?",
                (day_before,),
            ).rowcount
            fixed_rate = self._conn.execute(
                "DELETE FROM fixed_reply_limits WHERE day < ?",
                (day_before,),
            ).rowcount
            self._conn.commit()
            return {
                "jobs_done": int(done),
                "jobs_failed": int(failed),
                "fixed_replies": int(fixed),
                "rate_limits": int(rate),
                "fixed_reply_limits": int(fixed_rate),
            }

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
                "SELECT * FROM jobs WHERE status = 'queued' "
                "ORDER BY priority DESC, id ASC LIMIT 1"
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

    def mark_sync(self, job_id: int, status: str, error: str | None = None) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE jobs SET sync_status = ?, sync_error = ? WHERE id = ?",
                (status, error[:2000] if error else None, job_id),
            )
            self._conn.commit()

    def sync_failed_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM jobs WHERE sync_status = 'failed' ORDER BY id"
            ).fetchall()
            return [self._job_from_row(row) for row in rows if row is not None]

    def oldest_queued_age_sec(self, now: float | None = None) -> float | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT MIN(created_at) AS oldest FROM jobs WHERE status = 'queued'"
            ).fetchone()
        if row is None or row["oldest"] is None:
            return None
        return max(0.0, (time.time() if now is None else now) - float(row["oldest"]))

    def last_job_created_at(self, kind: str) -> float | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT MAX(created_at) AS latest FROM jobs WHERE kind = ?",
                (kind,),
            ).fetchone()
        if row is None or row["latest"] is None:
            return None
        return float(row["latest"])

    def count_created_since(self, since: float) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM jobs WHERE created_at >= ?",
                (since,),
            ).fetchone()
        return int(row["n"]) if row is not None else 0

    def recent_failure_count(self, since: float) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM jobs "
                "WHERE status = 'failed' AND finished_at >= ? "
                "AND (error IS NULL OR error NOT LIKE 'circuit breaker%')",
                (since,),
            ).fetchone()
        return int(row["n"]) if row is not None else 0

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
