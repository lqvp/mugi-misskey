import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TZ = 'Asia/Tokyo';

export const HOME = process.env.HOME || os.homedir();
export const ENV_DIR = process.env.MUGI_ENV_DIR || path.join(HOME, '.config/mugi');

function loadEnvFile(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && ['"', "'"].includes(value[0])) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

for (const name of ['dsh.env', 'misskey.env', 'runtime.env', 'gate.env']) {
  loadEnvFile(path.join(ENV_DIR, name));
}

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

function envList(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const items = raw.split(',').map((item) => item.trim()).filter(Boolean);
  return items.length ? items : fallback;
}

export const RUNTIME_DIR = process.env.MUGI_RUNTIME_DIR || path.join(HOME, 'mugi/runtime');
export const MEMORY_DIR = process.env.MUGI_MEMORY_DIR || path.join(HOME, 'mugi/mugi-memory');
export const PRIVATE_BACKUP_DIR = process.env.MUGI_PRIVATE_BACKUP_DIR || path.join(HOME, 'mugi/mugi-private-backup');
export const MISSKEY_REPO_DIR = process.env.MUGI_MISSKEY_DIR || path.join(HOME, 'mugi/mugi-misskey');
export const PLUGIN_DIR = process.env.MUGI_PLUGIN_DIR || path.join(HOME, 'mugi/dsh-plugin');
export const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.local/share/mugi/dsh-home');
export const DSH_PROFILE = process.env.MUGI_DSH_PROFILE || 'mugi';
export const DSH_PROFILE_DIR = path.join(DSH_HOME, 'profiles', DSH_PROFILE);
export const DSH_WEB_PROFILE_DIR = path.join(DSH_HOME, 'profiles', 'web');
export const DSH_BIN = process.env.MUGI_DSH_BIN || path.join(HOME, '.local/bin/dsh');
export const DSH_WEB_SEARCH_DIR = process.env.MUGI_WEB_SEARCH_DIR || path.join(HOME, 'mugi/dsh-web-search');
export const HARNESS_DIRS = [
  runtimeRoot,
  RUNTIME_DIR,
  PLUGIN_DIR,
  DSH_PROFILE_DIR,
  DSH_WEB_PROFILE_DIR,
  MISSKEY_REPO_DIR,
  DSH_WEB_SEARCH_DIR,
  ENV_DIR,
];
export const WORKTREE_DIR = process.env.MUGI_WORKTREE_DIR || path.join(HOME, 'mugi/worktrees');
export const SELF_IMPROVE_WORKSPACE = process.env.MUGI_SELF_IMPROVE_WORKSPACE || path.join(WORKTREE_DIR, 'mugi-misskey-self-improve');
export const MEMORY_ORGANIZE_WORKSPACE = process.env.MUGI_MEMORY_ORGANIZE_WORKSPACE || path.join(WORKTREE_DIR, 'mugi-memory-organize');
export const STATE_DIR = process.env.MUGI_STATE_DIR || path.join(HOME, '.local/state/mugi');
export const CACHE_DIR = path.join(STATE_DIR, 'cache');
export const LOG_DIR = path.join(STATE_DIR, 'logs');
export const REPORT_DIR = path.join(STATE_DIR, 'reports');
export const DB_PATH = path.join(STATE_DIR, 'jobs.sqlite3');
export const WANDER_STATE_PATH = path.join(STATE_DIR, 'wander_state.json');
export const NOTIFY_STATE_PATH = path.join(STATE_DIR, 'notify_state.json');
export const NOTIFY_SCAN_PATH = path.join(STATE_DIR, 'notify_scan.json');
export const NOTIFY_RETRY_PATH = path.join(STATE_DIR, 'notify_retry.json');
export const NOTIFY_DEAD_LETTER_PATH = path.join(STATE_DIR, 'notify_dead_letter.json');
export const NOTIFY_CATCHUP_PATH = path.join(STATE_DIR, 'notify_catchup.json');
export const SYNC_STATE_PATH = path.join(STATE_DIR, 'sync_state.json');
export const STREAM_STATUS_PATH = path.join(STATE_DIR, 'stream_status.json');
export const SESSION_FILE = path.join(STATE_DIR, 'session_id');
export const THREAD_SESSIONS_FILE = path.join(STATE_DIR, 'thread_sessions.json');
export const WORKER_LOCK = path.join(STATE_DIR, 'worker.lock');
export const DAILY_LIMIT_DISABLED_FILE = path.join(RUNTIME_DIR, '.daily_limit_disabled');
export const TS_RUNTIME_ROOT = runtimeRoot;

export const WANDER_CIRCUIT_FAILURES = envInt('MUGI_WANDER_CIRCUIT_FAILURES', 5);
export const WANDER_CIRCUIT_WINDOW_SECONDS = envInt('MUGI_WANDER_CIRCUIT_WINDOW_SECONDS', 3600);
export const WANDER_DAILY_JOB_LIMIT = envInt('MUGI_WANDER_DAILY_JOB_LIMIT', 200);
export const SYNC_RETRY_SECONDS = envInt('MUGI_SYNC_RETRY_SECONDS', 60);
export const NOTIFY_CATCHUP_SECONDS = envInt('MUGI_NOTIFY_CATCHUP_SECONDS', 600);
export const FIXED_REPLY_DAILY_LIMIT = envInt('MUGI_FIXED_REPLY_DAILY_LIMIT', 3);
export const RETENTION_DONE_DAYS = envInt('MUGI_RETENTION_DONE_DAYS', 30);
export const RETENTION_FAILED_DAYS = envInt('MUGI_RETENTION_FAILED_DAYS', 90);
export const RETENTION_REPORT_DAYS = envInt('MUGI_RETENTION_REPORT_DAYS', 30);
export const WANDER_RECENT_LIMIT = envInt('MUGI_WANDER_RECENT_LIMIT', 200);
export const SELF_IMPROVE_TIMEOUT_SECONDS = envInt('MUGI_SELF_IMPROVE_TIMEOUT', 1800);
export const MEMORY_ORGANIZE_TIMEOUT_SECONDS = envInt('MUGI_MEMORY_ORGANIZE_TIMEOUT', 900);

// --- memory-organize PR pipeline ---

export const MEMORY_ORGANIZE_BRANCH = process.env.MUGI_MEMORY_ORGANIZE_BRANCH || 'chore/memory-organize';
export const MEMORY_ORGANIZE_AUTO_MERGE = envBool('MUGI_MEMORY_ORGANIZE_AUTO_MERGE', true);
export const MEMORY_ORGANIZE_REPO = process.env.MUGI_MEMORY_ORGANIZE_REPO || 'lqvp/mugi-memory';
// The memory repository has no GitHub Actions checks; CodeRabbit is advisory.
export const MEMORY_ORGANIZE_REQUIRED_CHECKS = envList('MUGI_MEMORY_ORGANIZE_REQUIRED_CHECKS', []);
export const MEMORY_ORGANIZE_CI_TIMEOUT_SECONDS = envInt('MUGI_MEMORY_ORGANIZE_CI_TIMEOUT', 900);
export const MEMORY_ORGANIZE_REVIEW_TIMEOUT_SECONDS = envInt('MUGI_MEMORY_ORGANIZE_REVIEW_TIMEOUT', 600);
export const MEMORY_ORGANIZE_MAX_FILES = envInt('MUGI_MEMORY_ORGANIZE_MAX_FILES', 20);
export const MEMORY_ORGANIZE_MAX_LINES = envInt('MUGI_MEMORY_ORGANIZE_MAX_LINES', 600);
export const MEMORY_ORGANIZE_PROTECTED_PATTERNS = envList('MUGI_MEMORY_ORGANIZE_PROTECTED_PATTERNS', [
  'MEMORY.md',
  'files/misskey-social/persona.md',
  'files/misskey-social/PLAYBOOK.md',
  'files/misskey-social/ledger.json',
  'files/misskey-social/affinity.json',
  'files/misskey-social/state.json',
  'files/misskey-social/wander.json',
  'files/misskey-social/users/**',
]);
export const MEMORY_ORGANIZE_SECRET_PATTERNS = envList('MUGI_MEMORY_ORGANIZE_SECRET_PATTERNS', [
  'private/**',
  '.env*',
  '*.pem',
  '*.key',
  'credentials*',
]);

// --- self-improve PR pipeline ---

// `0` keeps the previous behaviour: the runtime creates the PR and stops.
export const SELF_IMPROVE_AUTO_MERGE = envBool('MUGI_SELF_IMPROVE_AUTO_MERGE', true);
export const SELF_IMPROVE_REPO = process.env.MUGI_SELF_IMPROVE_REPO || 'lqvp/mugi-misskey';
export const SELF_IMPROVE_REQUIRED_CHECKS = envList('MUGI_SELF_IMPROVE_REQUIRED_CHECKS', ['test', 'runtime-ts', 'secrets']);
export const SELF_IMPROVE_CI_TIMEOUT_SECONDS = envInt('MUGI_SELF_IMPROVE_CI_TIMEOUT', 900);
export const SELF_IMPROVE_CI_POLL_SECONDS = envInt('MUGI_SELF_IMPROVE_CI_POLL', 15);
export const SELF_IMPROVE_REVIEW_TIMEOUT_SECONDS = envInt('MUGI_SELF_IMPROVE_REVIEW_TIMEOUT', 600);
export const SELF_IMPROVE_MAX_FILES = envInt('MUGI_SELF_IMPROVE_MAX_FILES', 20);
export const SELF_IMPROVE_MAX_LINES = envInt('MUGI_SELF_IMPROVE_MAX_LINES', 600);
export const SELF_IMPROVE_HEALTH_TIMEOUT_SECONDS = envInt('MUGI_SELF_IMPROVE_HEALTH_TIMEOUT', 60);
// How long the draining worker waits for the restart unit's SIGTERM before it
// exits non-zero and lets systemd's Restart=on-failure take over.
export const SELF_IMPROVE_RESTART_TIMEOUT_SECONDS = envInt('MUGI_SELF_IMPROVE_RESTART_TIMEOUT', 60);
export const SELF_IMPROVE_PROTECTED_PATTERNS = envList('MUGI_SELF_IMPROVE_PROTECTED_PATTERNS', [
  '.github/**',
  'scheduler-plugin/**',
  'runtime/systemd/**',
  'ts-runtime/src/self_improve*',
  'ts-runtime/src/deploy*',
  // The reviewer overlay decides which plugins mount for the review DSH, so a
  // self-improve PR must not be able to weaken reviewer isolation.
  'ts-runtime/dsh/**',
  'plugin/tool_cards_manifest.json',
]);
export const SELF_IMPROVE_SECRET_PATTERNS = envList('MUGI_SELF_IMPROVE_SECRET_PATTERNS', [
  'private/**',
  '.env*',
  '*.pem',
  '*.key',
  'credentials*',
]);
// Reviewer overlay, resolved against this runtime's own directory so the
// deployed copy (`~/mugi/runtime-ts`) finds it without extra configuration.
export const SELF_IMPROVE_REVIEW_PATCH = process.env.MUGI_SELF_IMPROVE_REVIEW_PATCH
  || path.join(runtimeRoot, 'dsh', 'self-improve-review.patch.yml');

export const BOT_USERNAME = process.env.BOT_USERNAME || 'examplebot';
export const MISSKEY_HOST = (process.env.MISSKEY_HOST || 'https://misskey.example.com').replace(/\/+$/, '');
export const OWNER_ID = process.env.MISSKEY_OWNER_ID || 'owner_id_placeholder';
export const OWNER_ACCOUNT = process.env.MISSKEY_OWNER_ACCOUNT || '@owner';
export const RECEIVER_HOST = process.env.MUGI_RECEIVER_HOST || '127.0.0.1';
export const RECEIVER_PORT = envInt('MUGI_RECEIVER_PORT', 8787);
export const MAX_BODY_BYTES = 1024 * 1024;
export const DSH_TIMEOUT_SECONDS = envInt('MUGI_DSH_TIMEOUT', 0);
// When the primary model fails with a quota/rate-limit error before running
// any tools, the runner retries the same prompt on this fallback model. Empty
// provider or model disables the fallback.
export const DSH_FALLBACK_PROVIDER = process.env.MUGI_DSH_FALLBACK_PROVIDER || '';
export const DSH_FALLBACK_MODEL = process.env.MUGI_DSH_FALLBACK_MODEL || '';
export const DSH_FALLBACK_REASONING_EFFORT = process.env.MUGI_DSH_FALLBACK_REASONING_EFFORT || '';
export const DRY_RUN = ['1', 'true', 'yes'].includes((process.env.MUGI_DRY_RUN || '').toLowerCase());
export const SESSION_MODE = (process.env.MUGI_SESSION_MODE || 'fresh').toLowerCase();
export const THREAD_SESSION_TTL_DAYS = envInt('MUGI_THREAD_SESSION_TTL_DAYS', 14);
export const THREAD_SESSION_MAX = envInt('MUGI_THREAD_SESSION_MAX', 500);

// --- deploy ---

export const DEPLOY_BACKUP_DIR = process.env.MUGI_DEPLOY_BACKUP_DIR || path.join(STATE_DIR, 'deploy-backups');
export const DEPLOY_PENDING_PATH = process.env.MUGI_DEPLOY_PENDING_PATH || path.join(STATE_DIR, 'deploy_pending.json');
export const DEPLOY_PLUGIN_DIR = process.env.MUGI_DEPLOY_PLUGIN_DIR || PLUGIN_DIR;
export const DEPLOY_TS_RUNTIME_DIR = process.env.MUGI_DEPLOY_TS_RUNTIME_DIR || path.join(HOME, 'mugi/runtime-ts');
export const DEPLOY_RUNTIME_DIR = process.env.MUGI_DEPLOY_RUNTIME_DIR || RUNTIME_DIR;
// `mugi-dsh-web.service` is deliberately absent: it is never restarted automatically.
export const DEPLOY_SERVICES = envList('MUGI_DEPLOY_SERVICES', ['mugi-receiver.service', 'mugi-worker.service']);
export const HEALTH_URL = process.env.MUGI_HEALTH_URL || `http://${RECEIVER_HOST}:${RECEIVER_PORT}/health`;

export function ensureStateDirs(): void {
  for (const dir of [STATE_DIR, CACHE_DIR, LOG_DIR, REPORT_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Advisory.
    }
  }
}

export function jstNow(): Date {
  return new Date();
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function jstDay(now: Date = jstNow()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function jstIso(now: Date = jstNow()): string {
  return `${jstDay(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}+09:00`;
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}
