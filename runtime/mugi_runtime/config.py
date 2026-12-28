"""Configuration and path helpers for the mugi runtime."""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

JST = timezone(timedelta(hours=9))


def _load_env_file(path: Path) -> None:
    """Load KEY=VALUE lines without shell evaluation. Existing env wins."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


HOME = Path(os.environ.get("HOME") or Path.home())
ENV_DIR = Path(os.environ.get("MUGI_ENV_DIR", HOME / ".config/mugi"))
for _name in ("dsh.env", "misskey.env", "runtime.env", "gate.env"):
    _load_env_file(ENV_DIR / _name)

RUNTIME_DIR = Path(os.environ.get("MUGI_RUNTIME_DIR", HOME / "mugi/runtime"))
TS_RUNTIME_DIR = Path(os.environ.get("MUGI_RUNTIME_TS_DIR", HOME / "mugi/runtime-ts"))
MEMORY_DIR = Path(os.environ.get("MUGI_MEMORY_DIR", HOME / "mugi/mugi-memory"))
MISSKEY_REPO_DIR = Path(os.environ.get("MUGI_MISSKEY_DIR", HOME / "mugi/mugi-misskey"))
PLUGIN_DIR = Path(os.environ.get("MUGI_PLUGIN_DIR", HOME / "mugi/dsh-plugin"))
DSH_HOME = Path(os.environ.get("DSH_HOME", HOME / ".local/share/mugi/dsh-home"))
DSH_PROFILE = os.environ.get("MUGI_DSH_PROFILE", "mugi")
DSH_PROFILE_DIR = DSH_HOME / "profiles" / DSH_PROFILE
DSH_WEB_PROFILE_DIR = DSH_HOME / "profiles" / "web"
DSH_WEB_SEARCH_DIR = Path(os.environ.get("MUGI_WEB_SEARCH_DIR", HOME / "mugi/dsh-web-search"))
DSH_BIN = Path(os.environ.get("MUGI_DSH_BIN", HOME / ".local/bin/dsh"))
HARNESS_DIRS = (
    TS_RUNTIME_DIR,
    RUNTIME_DIR,
    PLUGIN_DIR,
    DSH_PROFILE_DIR,
    DSH_WEB_PROFILE_DIR,
    MISSKEY_REPO_DIR,
    DSH_WEB_SEARCH_DIR,
    ENV_DIR,
)
WORKTREE_DIR = Path(os.environ.get("MUGI_WORKTREE_DIR", HOME / "mugi/worktrees"))
SELF_IMPROVE_WORKSPACE = Path(
    os.environ.get(
        "MUGI_SELF_IMPROVE_WORKSPACE",
        WORKTREE_DIR / "mugi-misskey-self-improve",
    )
)
MEMORY_ORGANIZE_WORKSPACE = Path(
    os.environ.get(
        "MUGI_MEMORY_ORGANIZE_WORKSPACE",
        WORKTREE_DIR / "mugi-memory-organize",
    )
)
STATE_DIR = Path(os.environ.get("MUGI_STATE_DIR", HOME / ".local/state/mugi"))
CACHE_DIR = STATE_DIR / "cache"
LOG_DIR = STATE_DIR / "logs"
REPORT_DIR = STATE_DIR / "reports"
DB_PATH = STATE_DIR / "jobs.sqlite3"
WANDER_STATE_PATH = STATE_DIR / "wander_state.json"
NOTIFY_STATE_PATH = STATE_DIR / "notify_state.json"
NOTIFY_SCAN_PATH = STATE_DIR / "notify_scan.json"
NOTIFY_RETRY_PATH = STATE_DIR / "notify_retry.json"
NOTIFY_DEAD_LETTER_PATH = STATE_DIR / "notify_dead_letter.json"
NOTIFY_CATCHUP_PATH = STATE_DIR / "notify_catchup.json"
SYNC_STATE_PATH = STATE_DIR / "sync_state.json"
STREAM_STATUS_PATH = STATE_DIR / "stream_status.json"
SESSION_FILE = STATE_DIR / "session_id"
THREAD_SESSIONS_FILE = STATE_DIR / "thread_sessions.json"
WORKER_LOCK = STATE_DIR / "worker.lock"
WANDER_CIRCUIT_FAILURES = int(os.environ.get("MUGI_WANDER_CIRCUIT_FAILURES", "5"))
WANDER_CIRCUIT_WINDOW_SECONDS = int(
    os.environ.get("MUGI_WANDER_CIRCUIT_WINDOW_SECONDS", "3600")
)
WANDER_DAILY_JOB_LIMIT = int(os.environ.get("MUGI_WANDER_DAILY_JOB_LIMIT", "200"))
SYNC_RETRY_SECONDS = int(os.environ.get("MUGI_SYNC_RETRY_SECONDS", "60"))
NOTIFY_CATCHUP_SECONDS = int(
    os.environ.get("MUGI_NOTIFY_CATCHUP_SECONDS", "600")
)
FIXED_REPLY_DAILY_LIMIT = int(
    os.environ.get("MUGI_FIXED_REPLY_DAILY_LIMIT", "3")
)
RETENTION_DONE_DAYS = int(os.environ.get("MUGI_RETENTION_DONE_DAYS", "30"))
RETENTION_FAILED_DAYS = int(os.environ.get("MUGI_RETENTION_FAILED_DAYS", "90"))
RETENTION_REPORT_DAYS = int(os.environ.get("MUGI_RETENTION_REPORT_DAYS", "30"))
WANDER_RECENT_LIMIT = int(os.environ.get("MUGI_WANDER_RECENT_LIMIT", "200"))
SELF_IMPROVE_TIMEOUT_SECONDS = int(
    os.environ.get("MUGI_SELF_IMPROVE_TIMEOUT", "1800")
)
MEMORY_ORGANIZE_TIMEOUT_SECONDS = int(
    os.environ.get("MUGI_MEMORY_ORGANIZE_TIMEOUT", "900")
)

BOT_USERNAME = os.environ.get("BOT_USERNAME", "examplebot")
MISSKEY_HOST = os.environ.get("MISSKEY_HOST", "https://misskey.example.com").rstrip("/")
OWNER_ID = os.environ.get("MISSKEY_OWNER_ID", "owner_id_placeholder")
OWNER_ACCOUNT = os.environ.get("MISSKEY_OWNER_ACCOUNT", "@owner")

RECEIVER_HOST = os.environ.get("MUGI_RECEIVER_HOST", "127.0.0.1")
RECEIVER_PORT = int(os.environ.get("MUGI_RECEIVER_PORT", "8787"))
MAX_BODY_BYTES = 1024 * 1024
DSH_TIMEOUT_SECONDS = int(os.environ.get("MUGI_DSH_TIMEOUT", "0"))
DRY_RUN = os.environ.get("MUGI_DRY_RUN", "").lower() in {"1", "true", "yes"}
SESSION_MODE = os.environ.get("MUGI_SESSION_MODE", "fresh").lower()
THREAD_SESSION_TTL_DAYS = int(os.environ.get("MUGI_THREAD_SESSION_TTL_DAYS", "14"))
THREAD_SESSION_MAX = int(os.environ.get("MUGI_THREAD_SESSION_MAX", "500"))


def ensure_state_dirs() -> None:
    for path in (STATE_DIR, CACHE_DIR, LOG_DIR, REPORT_DIR):
        path.mkdir(parents=True, exist_ok=True)
        try:
            path.chmod(0o700)
        except OSError:
            pass


def jst_now() -> datetime:
    return datetime.now(JST)


def jst_iso() -> str:
    return jst_now().isoformat(timespec="seconds")
