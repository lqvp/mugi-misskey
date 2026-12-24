import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PRIORITY_BY_KIND: Record<string, number> = {
  webhook: 100,
  'notify-thread': 50,
  notify: 20,
  wander: 0,
  'memory-organize': -10,
  'self-improve': -20,
};

export type Job = {
  id: number;
  kind: string;
  dedupe_key: string;
  payload: any;
  status: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  priority: number;
  sync_status: string | null;
  sync_error: string | null;
};

export class JobStore {
  path: string;
  db: DatabaseSync;

  constructor(dbPath: string) {
    this.path = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA busy_timeout=30000');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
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
    `);
    const columns = new Set((this.db.prepare('PRAGMA table_info(jobs)').all() as any[]).map((row) => row.name));
    if (!columns.has('priority')) this.db.exec('ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('sync_status')) this.db.exec('ALTER TABLE jobs ADD COLUMN sync_status TEXT');
    if (!columns.has('sync_error')) this.db.exec('ALTER TABLE jobs ADD COLUMN sync_error TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_status_priority ON jobs(status, priority DESC, id)');
  }

  private jobFromRow(row: any): Job | null {
    if (!row) return null;
    const job = { ...row } as Job;
    job.payload = JSON.parse(job.payload);
    return job;
  }

  enqueue(kind: string, dedupeKey: string, payload: any, priority?: number): [number | null, boolean] {
    const now = Date.now() / 1000;
    const effectivePriority = priority ?? PRIORITY_BY_KIND[kind] ?? 0;
    try {
      const result = this.db.prepare(
        'INSERT INTO jobs(kind, dedupe_key, payload, status, created_at, priority) VALUES(?, ?, ?, ?, ?, ?)'
      ).run(kind, dedupeKey, JSON.stringify(payload), 'queued', now, effectivePriority);
      return [Number(result.lastInsertRowid), true];
    } catch (error: any) {
      if (String(error?.message || '').includes('UNIQUE')) return [null, false];
      throw error;
    }
  }

  get(jobId: number): Job | null {
    return this.jobFromRow(this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId));
  }

  getByDedupeKey(dedupeKey: string): Job | null {
    return this.jobFromRow(this.db.prepare('SELECT * FROM jobs WHERE dedupe_key = ?').get(dedupeKey));
  }

  claimFixedReply(dedupeKey: string): boolean {
    try {
      this.db.prepare('INSERT INTO fixed_replies(dedupe_key, created_at) VALUES(?, ?)').run(dedupeKey, Date.now() / 1000);
      return true;
    } catch (error: any) {
      if (String(error?.message || '').includes('UNIQUE')) return false;
      throw error;
    }
  }

  releaseFixedReply(dedupeKey: string): void {
    this.db.prepare('DELETE FROM fixed_replies WHERE dedupe_key = ?').run(dedupeKey);
  }

  takeFixedReplySlot(day: string, userId: string, limit: number): boolean {
    const row = this.db.prepare('SELECT count FROM fixed_reply_limits WHERE day = ? AND user_id = ?').get(day, userId) as any;
    if (limit > 0 && row && Number(row.count) >= limit) return false;
    if (!row) {
      this.db.prepare('INSERT INTO fixed_reply_limits(day, user_id, count) VALUES(?, ?, 1)').run(day, userId);
    } else {
      this.db.prepare('UPDATE fixed_reply_limits SET count = count + 1 WHERE day = ? AND user_id = ?').run(day, userId);
    }
    return true;
  }

  releaseFixedReplySlot(day: string, userId: string): void {
    this.db.prepare(
      'UPDATE fixed_reply_limits SET count = count - 1 WHERE day = ? AND user_id = ? AND count > 0'
    ).run(day, userId);
    this.db.prepare(
      'DELETE FROM fixed_reply_limits WHERE day = ? AND user_id = ? AND count <= 0'
    ).run(day, userId);
  }

  prune(args: { doneBefore: number; failedBefore: number; claimBefore: number; dayBefore: string }): Record<string, number> {
    const done = this.db.prepare(
      "DELETE FROM jobs WHERE status = 'done' AND COALESCE(finished_at, created_at) < ? AND (sync_status IS NULL OR sync_status != 'failed')"
    ).run(args.doneBefore).changes;
    const failed = this.db.prepare(
      "DELETE FROM jobs WHERE status = 'failed' AND COALESCE(finished_at, created_at) < ? AND (sync_status IS NULL OR sync_status != 'failed')"
    ).run(args.failedBefore).changes;
    const fixed = this.db.prepare('DELETE FROM fixed_replies WHERE created_at < ?').run(args.claimBefore).changes;
    const rate = this.db.prepare('DELETE FROM rate_limits WHERE day < ?').run(args.dayBefore).changes;
    const fixedRate = this.db.prepare('DELETE FROM fixed_reply_limits WHERE day < ?').run(args.dayBefore).changes;
    return {
      jobs_done: Number(done),
      jobs_failed: Number(failed),
      fixed_replies: Number(fixed),
      rate_limits: Number(rate),
      fixed_reply_limits: Number(fixedRate),
    };
  }

  listJobs(status?: string): Job[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM jobs WHERE status = ? ORDER BY id').all(status)
      : this.db.prepare('SELECT * FROM jobs ORDER BY id').all();
    return (rows as any[]).map((row) => this.jobFromRow(row)).filter((job): job is Job => job !== null);
  }

  claimNext(): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, id ASC LIMIT 1").get() as any;
    if (!row) return null;
    const updated = this.db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(Date.now() / 1000, row.id);
    if (Number(updated.changes) !== 1) return null;
    const job = this.jobFromRow(row);
    if (job) job.status = 'running';
    return job;
  }

  markDone(jobId: number): void {
    this.db.prepare("UPDATE jobs SET status = 'done', finished_at = ?, error = NULL WHERE id = ?").run(Date.now() / 1000, jobId);
  }

  markFailed(jobId: number, error: string): void {
    this.db.prepare("UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(Date.now() / 1000, error.slice(0, 2000), jobId);
  }

  markSync(jobId: number, status: string, error?: string | null): void {
    this.db.prepare('UPDATE jobs SET sync_status = ?, sync_error = ? WHERE id = ?').run(status, error ? error.slice(0, 2000) : null, jobId);
  }

  syncFailedJobs(): Job[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE sync_status = 'failed' ORDER BY id").all() as any[])
      .map((row) => this.jobFromRow(row)).filter((job): job is Job => job !== null);
  }

  oldestQueuedAgeSec(now?: number): number | null {
    const row = this.db.prepare("SELECT MIN(created_at) AS oldest FROM jobs WHERE status = 'queued'").get() as any;
    if (!row || row.oldest === null) return null;
    return Math.max(0, (now ?? Date.now() / 1000) - Number(row.oldest));
  }

  lastJobCreatedAt(kind: string): number | null {
    const row = this.db.prepare('SELECT MAX(created_at) AS latest FROM jobs WHERE kind = ?').get(kind) as any;
    return row && row.latest !== null ? Number(row.latest) : null;
  }

  countCreatedSince(since: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE created_at >= ?').get(since) as any;
    return Number(row?.n || 0);
  }

  recentFailureCount(since: number): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed' AND finished_at >= ? AND (error IS NULL OR error NOT LIKE 'circuit breaker%')"
    ).get(since) as any;
    return Number(row?.n || 0);
  }

  recoverRunning(): number {
    const result = this.db.prepare(
      "UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE status = 'running'"
    ).run(Date.now() / 1000, 'worker restarted while job was running');
    return Number(result.changes);
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all() as any[];
    const result: Record<string, number> = {};
    for (const row of rows) result[row.status] = Number(row.n);
    for (const status of ['queued', 'running', 'done', 'failed']) result[status] ??= 0;
    return result;
  }

  dailyCount(day: string, userId: string): number {
    const row = this.db.prepare('SELECT count FROM rate_limits WHERE day = ? AND user_id = ?').get(day, userId) as any;
    return row ? Number(row.count) : 0;
  }

  takeDailySlot(day: string, userId: string, limit: number): boolean {
    const row = this.db.prepare('SELECT count FROM rate_limits WHERE day = ? AND user_id = ?').get(day, userId) as any;
    const count = row ? Number(row.count) : 0;
    if (count >= limit) return false;
    this.db.prepare(
      'INSERT INTO rate_limits(day, user_id, count) VALUES(?, ?, 1) ON CONFLICT(day, user_id) DO UPDATE SET count = count + 1'
    ).run(day, userId);
    return true;
  }

  close(): void {
    this.db.close();
  }
}
