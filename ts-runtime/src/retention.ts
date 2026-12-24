import fs from 'node:fs';
import path from 'node:path';
import * as config from './config.ts';
import * as store from './store.ts';

export function pruneReports(cutoff: number): number {
  if (!fs.existsSync(config.REPORT_DIR) || !fs.statSync(config.REPORT_DIR).isDirectory()) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(config.REPORT_DIR)) {
    if (!name.endsWith('.md')) continue;
    const file = path.join(config.REPORT_DIR, name);
    try {
      if (fs.statSync(file).mtimeMs / 1000 < cutoff) {
        fs.unlinkSync(file);
        removed += 1;
      }
    } catch {
      // Advisory.
    }
  }
  return removed;
}

export function prune(now: Date = config.jstNow()): Record<string, number> {
  const nowTs = now.getTime() / 1000;
  const doneBefore = nowTs - config.RETENTION_DONE_DAYS * 86400;
  const failedBefore = nowTs - config.RETENTION_FAILED_DAYS * 86400;
  const claimBefore = nowTs - config.RETENTION_DONE_DAYS * 86400;
  const dayBefore = config.jstDay(new Date(now.getTime() - config.RETENTION_DONE_DAYS * 86400 * 1000));
  const jobStore = new store.JobStore(config.DB_PATH);
  let counts: Record<string, number>;
  try {
    counts = jobStore.prune({ doneBefore, failedBefore, claimBefore, dayBefore });
  } finally {
    jobStore.close();
  }
  counts.reports = pruneReports(nowTs - config.RETENTION_REPORT_DAYS * 86400);
  return counts;
}

export function mainPrune(): void {
  config.ensureStateDirs();
  const result = prune();
  const text = JSON.stringify(result);
  console.log(text);
}
