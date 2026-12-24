"""Prune old queue rows and maintenance reports."""
from __future__ import annotations

import json
import logging
import time
from datetime import timedelta

from . import config, store

LOG = logging.getLogger("mugi_runtime.retention")


def prune(now=None) -> dict[str, int]:
    now = now or config.jst_now()
    now_ts = now.timestamp()
    done_before = now_ts - config.RETENTION_DONE_DAYS * 86400
    failed_before = now_ts - config.RETENTION_FAILED_DAYS * 86400
    claim_before = now_ts - config.RETENTION_DONE_DAYS * 86400
    day_before = (now - timedelta(days=config.RETENTION_DONE_DAYS)).strftime(
        "%Y-%m-%d"
    )
    job_store = store.JobStore(config.DB_PATH)
    try:
        counts = job_store.prune(
            done_before=done_before,
            failed_before=failed_before,
            claim_before=claim_before,
            day_before=day_before,
        )
    finally:
        job_store.close()
    counts["reports"] = prune_reports(
        now_ts - config.RETENTION_REPORT_DAYS * 86400
    )
    return counts


def prune_reports(cutoff: float) -> int:
    if not config.REPORT_DIR.is_dir():
        return 0
    removed = 0
    for path in config.REPORT_DIR.glob("*.md"):
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink()
                removed += 1
        except OSError as exc:
            LOG.warning("could not prune report %s: %s", path.name, exc)
    return removed


def main_prune() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    config.ensure_state_dirs()
    result = prune()
    LOG.info("prune result=%s", json.dumps(result, ensure_ascii=False))
    print(json.dumps(result, ensure_ascii=False))
