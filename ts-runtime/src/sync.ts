import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as config from './config.ts';

export class SyncError extends Error {}

function git(args: string[], check = true): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync('git', args, { cwd: config.MEMORY_DIR, encoding: 'utf8' });
  const stdout = proc.stdout || '';
  const stderr = proc.stderr || '';
  if (check && proc.status !== 0) {
    const detail = (stderr || stdout).trim().split(/\r?\n/);
    const message = detail.length ? detail[detail.length - 1] : `git exited with ${proc.status}`;
    throw new SyncError(`git ${args.slice(0, 2).join(' ')} failed: ${message}`);
  }
  return { status: proc.status, stdout, stderr };
}

function copyPrivate(src: string, dst: string): void {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, 0o600);
}

export function readSyncState(): Record<string, any> {
  try {
    const data = JSON.parse(fs.readFileSync(config.SYNC_STATE_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function writeSyncState(ok: boolean, error?: string | null): void {
  fs.mkdirSync(config.STATE_DIR, { recursive: true });
  const tmp = `${config.SYNC_STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    ok: Boolean(ok),
    error: error ? String(error).slice(0, 500) : null,
    at: Date.now() / 1000,
  }), 'utf8');
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, config.SYNC_STATE_PATH);
}

export function trimWanderState(): boolean {
  const file = path.join(config.MEMORY_DIR, 'files', 'misskey-social', 'wander.json');
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.recent) || data.recent.length <= config.WANDER_RECENT_LIMIT) return false;
  data.recent = data.recent.slice(-config.WANDER_RECENT_LIMIT);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, 'utf8');
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return true;
}

export function syncPrivateFiles(): void {
  if (!fs.existsSync(config.ENV_DIR) || !fs.statSync(config.ENV_DIR).isDirectory()) throw new SyncError(`env dir not found: ${config.ENV_DIR}`);
  const envFiles = fs.readdirSync(config.ENV_DIR)
    .filter((name) => name.endsWith('.env') && !name.startsWith('.') && fs.statSync(path.join(config.ENV_DIR, name)).isFile())
    .sort();
  if (!envFiles.length) throw new SyncError(`no env files found in ${config.ENV_DIR}`);
  const privateDir = config.PRIVATE_BACKUP_DIR;
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(privateDir, 0o700);
  for (const name of envFiles) copyPrivate(path.join(config.ENV_DIR, name), path.join(privateDir, 'env', name));
  if (!fs.existsSync(config.DSH_HOME) || !fs.statSync(config.DSH_HOME).isDirectory()) throw new SyncError(`DSH home not found: ${config.DSH_HOME}`);
  const credentials = path.join(config.DSH_HOME, '.credentials.yaml');
  if (fs.existsSync(credentials) && fs.statSync(credentials).isFile()) copyPrivate(credentials, path.join(privateDir, 'dsh', 'credentials.yaml'));
  for (const name of ['settings.yaml', 'settings.json', 'cordis.yml', 'cordis.patch.yml']) {
    const src = path.join(config.DSH_HOME, name);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) copyPrivate(src, path.join(privateDir, 'dsh', name));
  }
  const profiles = path.join(config.DSH_HOME, 'profiles');
  if (!fs.existsSync(profiles) || !fs.statSync(profiles).isDirectory()) throw new SyncError(`DSH profiles dir not found: ${profiles}`);
  for (const profile of fs.readdirSync(profiles).sort()) {
    const profileDir = path.join(profiles, profile);
    if (!fs.statSync(profileDir).isDirectory()) continue;
    for (const name of ['cordis.patch.yml', 'cordis.yml', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
      const src = path.join(profileDir, name);
      if (fs.existsSync(src) && fs.statSync(src).isFile()) copyPrivate(src, path.join(privateDir, 'dsh', 'profiles', profile, name));
    }
  }
}

export function syncPrivateBackup(): void {
  syncPrivateFiles();
}

function integrateOriginMain(): void {
  git(['fetch', 'origin', 'main']);
  const ancestor = git(['merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD'], false);
  if (ancestor.status === 0) return;
  if (ancestor.status !== 1) {
    const detail = (ancestor.stderr || ancestor.stdout).trim().split(/\r?\n/).filter(Boolean);
    const message = detail.length ? detail[detail.length - 1] : `git merge-base exited with ${ancestor.status}`;
    throw new SyncError(`git merge-base failed: ${message}`);
  }
  const merged = git(['merge', '-m', 'chore: merge origin/main into mugi memory', 'FETCH_HEAD'], false);
  if (merged.status === 0) return;
  const detail = (merged.stderr || merged.stdout).trim().split(/\r?\n/).filter(Boolean);
  const message = detail.length ? detail[detail.length - 1] : `git merge exited with ${merged.status}`;
  let extra = '';
  const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], false);
  if (mergeHead.status === 0) {
    const conflicted = git(['diff', '--name-only', '--diff-filter=U'], false);
    const files = conflicted.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (files.length) extra = ` (conflicted: ${files.slice(0, 5).join(', ')})`;
    const aborted = git(['merge', '--abort'], false);
    if (aborted.status !== 0) {
      const abortDetail = (aborted.stderr || aborted.stdout).trim().split(/\r?\n/).filter(Boolean);
      const abortMessage = abortDetail.length ? abortDetail[abortDetail.length - 1] : `git merge --abort exited with ${aborted.status}`;
      extra += `; merge abort failed: ${abortMessage}`;
    }
  }
  throw new SyncError(`git merge origin/main failed: ${message}${extra}`);
}

export function syncMemory(message = 'chore: sync mugi memory'): boolean {
  if (!fs.existsSync(path.join(config.MEMORY_DIR, '.git'))) throw new SyncError(`memory repo not found at ${config.MEMORY_DIR}`);
  trimWanderState();
  syncPrivateBackup();
  git(['add', '-A']);
  const staged = git(['diff', '--cached', '--quiet'], false);
  let committed = false;
  if (staged.status === 1) {
    git(['commit', '-m', message]);
    committed = true;
  } else if (staged.status !== 0) {
    throw new SyncError(`git diff --cached failed with ${staged.status}`);
  }
  integrateOriginMain();
  git(['push', 'origin', 'main']);
  return committed;
}
