import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as config from './config.ts';
import { runCommand } from './command.ts';
import type { CommandResult, CommandRunner } from './command.ts';
import { JobStore } from './store.ts';

export type DeployPaths = {
  repoDir: string;
  pluginDir: string;
  tsRuntimeDir: string;
  runtimeDir: string;
  backupRoot: string;
};

export type DeployPending = {
  jobId: number;
  reportPath: string;
  backupDir: string;
  previousCommit: string;
  mergeCommit: string;
  services: string[];
  createdAt: number;
  attempts: number;
};

export type VerifyDeployOptions = {
  runner?: CommandRunner;
  fetchHealth?: () => Promise<any>;
  sleep?: (ms: number) => Promise<void>;
  pendingFile?: string;
  healthTimeoutSeconds?: number;
  healthUrl?: string;
  jobStore?: JobStore;
  paths?: DeployPaths;
};

export type VerifyDeployResult = { ok: boolean; rolledBack: boolean; reason?: string };

export const DEFAULT_DEPLOY_SERVICES = ['mugi-receiver.service', 'mugi-worker.service'];

export const SYNC_MANIFEST_FILE = 'sync-manifest.json';

// Target name -> relative file paths copied from the repo source directory.
export type SyncManifest = Record<string, string[]>;

const DEFAULT_HEALTH_TIMEOUT_SECONDS = 120;
const HEALTH_POLL_INTERVAL_MS = 1000;
const SERVICE_POLL_INTERVAL_MS = 1000;
const SERVICE_ACTIVE_ATTEMPTS = 30;
const DEFAULT_BACKUP_KEEP = 5;

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.ts');

export function defaultDeployPaths(): DeployPaths {
  return {
    repoDir: config.MISSKEY_REPO_DIR,
    pluginDir: config.DEPLOY_PLUGIN_DIR,
    tsRuntimeDir: config.DEPLOY_TS_RUNTIME_DIR,
    runtimeDir: config.DEPLOY_RUNTIME_DIR,
    backupRoot: config.DEPLOY_BACKUP_DIR,
  };
}

function defaultPendingFile(): string {
  return config.DEPLOY_PENDING_PATH;
}

function defaultHealthUrl(): string {
  return config.HEALTH_URL;
}

function stampNow(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function requireOk(result: CommandResult, what: string): void {
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exited with ${result.status}`;
    throw new Error(`${what} failed: ${detail}`);
  }
}

function git(repoDir: string, args: string[], runner: CommandRunner): CommandResult {
  return runner('git', ['-C', repoDir, ...args]);
}

// --- backup / restore ---

export function backupDeployDirs(paths: DeployPaths, stamp: string): string {
  const backupDir = path.join(paths.backupRoot, stamp);
  fs.mkdirSync(backupDir, { recursive: true });
  const sources: Array<[string, string]> = [
    [paths.repoDir, 'repo'],
    [paths.pluginDir, 'plugin'],
    [paths.tsRuntimeDir, 'ts-runtime'],
    [paths.runtimeDir, 'runtime'],
  ];
  for (const [src, name] of sources) {
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(backupDir, name), { recursive: true, verbatimSymlinks: true });
  }
  return backupDir;
}

export function restoreDeployDirs(paths: DeployPaths, backupDir: string): void {
  if (!fs.existsSync(backupDir)) {
    throw new Error(`backup directory is missing: ${backupDir}`);
  }
  const manifest = readSyncManifest(backupDir);
  const targets: Array<[string, string]> = [
    [path.join(backupDir, 'repo'), paths.repoDir],
    [path.join(backupDir, 'plugin'), paths.pluginDir],
    [path.join(backupDir, 'ts-runtime'), paths.tsRuntimeDir],
    [path.join(backupDir, 'runtime'), paths.runtimeDir],
  ];
  for (const [src, dest] of targets) {
    if (!fs.existsSync(src)) continue;
    const name = path.basename(src);
    const listed = manifest ? manifest[name] ?? [] : [];
    restoreTarget(src, dest, listed);
  }
}

function readSyncManifest(backupDir: string): SyncManifest | null {
  const file = path.join(backupDir, SYNC_MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const manifest: SyncManifest = {};
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        manifest[key] = value as string[];
      }
    }
    return manifest;
  } catch {
    return null;
  }
}

// Restore a single target from its backup. Only files listed in the sync manifest
// and absent from the backup are removed (deploy-added files). Everything else in
// the target that is not in the manifest (host-only files) is left untouched.
function restoreTarget(src: string, dest: string, listed: string[]): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of listed) {
    const destPath = path.join(dest, rel);
    const backupPath = path.join(src, rel);
    if (!fs.existsSync(backupPath) && isFileOrSymlink(destPath)) {
      fs.rmSync(destPath, { recursive: true, force: true });
      pruneEmptyParents(path.dirname(destPath), dest);
    }
  }
  copyOverwrite(src, dest);
}

// Only regular files and symlinks are removed during a restore. If a manifest
// path is now a directory, it may hold host-only files that were never part of
// the deploy, so it is left alone.
function isFileOrSymlink(target: string): boolean {
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() || stat.isSymbolicLink();
  } catch (error: any) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

function pruneEmptyParents(dir: string, stopAt: string): void {
  let current = dir;
  while (current !== stopAt && current.startsWith(stopAt + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

function copyOverwrite(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    const destEntry = fs.existsSync(destPath) ? fs.lstatSync(destPath) : null;
    if (entry.isSymbolicLink()) {
      fs.rmSync(destPath, { recursive: true, force: true });
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    } else if (entry.isDirectory()) {
      if (destEntry && !destEntry.isDirectory()) fs.rmSync(destPath, { recursive: true, force: true });
      copyOverwrite(srcPath, destPath);
    } else {
      if (destEntry && destEntry.isDirectory()) fs.rmSync(destPath, { recursive: true, force: true });
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function pruneBackups(backupRoot: string, keep: number): void {
  if (!fs.existsSync(backupRoot)) return;
  const entries = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const removeCount = entries.length - Math.max(0, keep);
  for (const name of entries.slice(0, Math.max(0, removeCount))) {
    fs.rmSync(path.join(backupRoot, name), { recursive: true, force: true });
  }
}

// --- sync ---

export function syncDeployDirs(paths: DeployPaths, runner: CommandRunner = runCommand): void {
  const copies: Array<[string, string]> = [
    [path.join(paths.repoDir, 'ts-runtime/'), paths.tsRuntimeDir],
    [path.join(paths.repoDir, 'plugin/'), paths.pluginDir],
    [path.join(paths.repoDir, 'runtime/'), paths.runtimeDir],
  ];
  for (const [src, dest] of copies) {
    // Never pass --delete: host-only files such as .daily_limit_disabled must survive.
    const result = runner('rsync', ['-a', src, dest]);
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout).trim() || `exited with ${result.status}`;
      throw new Error(`rsync failed for ${src}: ${detail}`);
    }
  }
}

// --- git checkout update ---

export function updateMainCheckout(
  repoDir: string,
  mergeCommit: string,
  runner: CommandRunner = runCommand,
): { previousCommit: string; currentCommit: string } {
  const status = git(repoDir, ['status', '--porcelain'], runner);
  requireOk(status, 'git status');
  if (status.stdout.trim() !== '') {
    throw new Error(`main checkout is dirty: ${status.stdout.trim().split(/\r?\n/)[0]}`);
  }

  const branch = git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], runner);
  requireOk(branch, 'git rev-parse --abbrev-ref HEAD');
  if (branch.stdout.trim() !== 'main') {
    throw new Error(`main checkout is on ${branch.stdout.trim()} instead of main`);
  }

  const headBefore = git(repoDir, ['rev-parse', 'HEAD'], runner);
  requireOk(headBefore, 'git rev-parse HEAD');
  const previousCommit = headBefore.stdout.trim();

  requireOk(git(repoDir, ['fetch', 'origin', 'main'], runner), 'git fetch origin main');
  requireOk(git(repoDir, ['merge', '--ff-only', 'origin/main'], runner), 'git merge --ff-only origin/main');

  const headAfter = git(repoDir, ['rev-parse', 'HEAD'], runner);
  requireOk(headAfter, 'git rev-parse HEAD');
  const currentCommit = headAfter.stdout.trim();

  const ancestor = git(repoDir, ['merge-base', '--is-ancestor', mergeCommit, 'origin/main'], runner);
  if (ancestor.status !== 0) {
    throw new Error(`merge commit ${mergeCommit} is not an ancestor of origin/main`);
  }

  return { previousCommit, currentCommit };
}

// --- prepare ---

export function prepareDeploy(
  opts: { jobId: number; reportPath: string; mergeCommit: string },
  paths: DeployPaths = defaultDeployPaths(),
  runner: CommandRunner = runCommand,
  extra: { pendingFile?: string; now?: () => number; backupKeep?: number } = {},
): { backupDir: string; previousCommit: string } {
  const { previousCommit } = updateMainCheckout(paths.repoDir, opts.mergeCommit, runner);
  const backupDir = backupDeployDirs(paths, uniqueStamp(paths.backupRoot, stampNow()));
  writeSyncManifest(backupDir, buildSyncManifest(paths));
  const pending: DeployPending = {
    jobId: opts.jobId,
    reportPath: opts.reportPath,
    backupDir,
    previousCommit,
    mergeCommit: opts.mergeCommit,
    services: [...config.DEPLOY_SERVICES],
    createdAt: (extra.now ?? (() => Date.now()))(),
    attempts: 1,
  };
  // Everything after the backup must leave the deploy verifiable: if the sync
  // or the pending state write fails, the backup is restored and no pending
  // state is left behind. Pruning old backups is best-effort and runs last so
  // it can never block the deploy or the rollback path.
  try {
    syncDeployDirs(paths, runner);
    writePending(pending, extra.pendingFile);
  } catch (error) {
    try {
      restoreDeployDirs(paths, backupDir);
    } catch (restoreError) {
      throw new Error(`${(error as Error).message}; restore also failed: ${(restoreError as Error).message}`);
    }
    throw error;
  }
  try {
    pruneBackups(paths.backupRoot, extra.backupKeep ?? DEFAULT_BACKUP_KEEP);
  } catch (error: any) {
    console.error(`could not prune old deploy backups: ${error?.message ?? error}`);
  }
  return { backupDir, previousCommit };
}

const SYNC_SOURCES: Array<{ name: string; source: (repoDir: string) => string }> = [
  { name: 'ts-runtime', source: (repoDir) => path.join(repoDir, 'ts-runtime') },
  { name: 'plugin', source: (repoDir) => path.join(repoDir, 'plugin') },
  { name: 'runtime', source: (repoDir) => path.join(repoDir, 'runtime') },
];

export function buildSyncManifest(paths: DeployPaths): SyncManifest {
  const manifest: SyncManifest = {};
  for (const { name, source } of SYNC_SOURCES) {
    const dir = source(paths.repoDir);
    if (!fs.existsSync(dir)) continue;
    manifest[name] = listRelativeFiles(dir);
  }
  return manifest;
}

function listRelativeFiles(root: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listRelativeFiles(full, rel));
    } else {
      files.push(rel);
    }
  }
  return files.sort();
}

function writeSyncManifest(backupDir: string, manifest: SyncManifest): void {
  fs.writeFileSync(path.join(backupDir, SYNC_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
}

function uniqueStamp(backupRoot: string, base: string): string {
  if (!fs.existsSync(path.join(backupRoot, base))) return base;
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!fs.existsSync(path.join(backupRoot, candidate))) return candidate;
  }
  throw new Error(`could not allocate a unique backup directory under ${backupRoot}`);
}

// --- pending state ---

export function readPending(file: string = defaultPendingFile()): DeployPending | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const data = JSON.parse(text);
  return data as DeployPending;
}

export function writePending(pending: DeployPending, file: string = defaultPendingFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(pending, null, 2));
  fs.renameSync(tmp, file);
}

export function clearPending(file: string = defaultPendingFile()): void {
  fs.rmSync(file, { force: true });
}

// --- report ---

/**
 * Append a section to a report. A missing or unwritable report must never
 * break the deploy: the pending state has already been cleared by the time the
 * caller appends, so a throw here would lose the result. Failures are logged
 * and swallowed.
 */
export function appendReport(file: string, section: string): void {
  if (!file) {
    console.error('deploy report path is empty; skipping the report section');
    return;
  }
  try {
    appendReportStrict(file, section);
  } catch (error: any) {
    console.error(`could not append to ${file}: ${error?.message ?? error}`);
  }
}

function appendReportStrict(file: string, section: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = section.endsWith('\n') ? section : `${section}\n`;
  fs.appendFileSync(file, body, 'utf8');
}

// --- verification and rollback ---

function serviceActive(runner: CommandRunner, service: string): boolean {
  const result = runner('systemctl', ['--user', 'is-active', service]);
  return result.status === 0 && result.stdout.trim() === 'active';
}

async function waitForServices(
  services: string[],
  runner: CommandRunner,
  sleep: (ms: number) => Promise<void>,
  attempts: number,
): Promise<{ ok: boolean; reason?: string }> {
  for (const service of services) {
    let active = false;
    for (let i = 0; i < attempts; i += 1) {
      if (serviceActive(runner, service)) {
        active = true;
        break;
      }
      if (i < attempts - 1) await sleep(SERVICE_POLL_INTERVAL_MS);
    }
    if (!active) return { ok: false, reason: `service not active: ${service}` };
  }
  return { ok: true };
}

async function waitForHealth(
  fetchHealth: () => Promise<any>,
  sleep: (ms: number) => Promise<void>,
  timeoutSeconds: number,
): Promise<{ ok: boolean; reason?: string; payload?: any }> {
  const deadline = Date.now() + Math.max(0, timeoutSeconds) * 1000;
  let lastReason = 'health endpoint did not respond';
  for (;;) {
    try {
      const payload = await fetchHealth();
      if (payload && payload.ok === true && payload.worker_alive === true) {
        return { ok: true, payload };
      }
      lastReason = `health not ready: ${JSON.stringify(payload)}`;
    } catch (error: any) {
      lastReason = `health request failed: ${error?.message ?? error}`;
    }
    if (Date.now() >= deadline) return { ok: false, reason: lastReason };
    await sleep(HEALTH_POLL_INTERVAL_MS);
  }
}

function restartServices(services: string[], runner: CommandRunner): { ok: boolean; reason?: string } {
  for (const service of services) {
    const result = runner('systemctl', ['--user', 'restart', service]);
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout).trim() || `exited with ${result.status}`;
      return { ok: false, reason: `service restart failed: ${service}: ${detail}` };
    }
  }
  return { ok: true };
}

// The backup directory must exist and be readable before any service is
// restarted; otherwise a rollback could not restore the previous files.
function checkBackupDir(backupDir: string): string | null {
  if (!backupDir) return 'pending state has no backup directory';
  let stat: fs.Stats;
  try {
    stat = fs.statSync(backupDir);
  } catch (error: any) {
    return `backup directory is not accessible: ${backupDir}: ${error?.message ?? error}`;
  }
  if (!stat.isDirectory()) return `backup path is not a directory: ${backupDir}`;
  try {
    fs.readdirSync(backupDir);
  } catch (error: any) {
    return `backup directory is not readable: ${backupDir}: ${error?.message ?? error}`;
  }
  return null;
}

export async function verifyPendingDeploy(opts: VerifyDeployOptions = {}): Promise<VerifyDeployResult> {
  const runner = opts.runner ?? runCommand;
  const paths = opts.paths ?? defaultDeployPaths();
  const pendingFile = opts.pendingFile ?? defaultPendingFile();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchHealth = opts.fetchHealth ?? (async () => {
    const url = opts.healthUrl ?? defaultHealthUrl();
    const response = await fetch(url);
    return response.json();
  });
  const healthTimeoutSeconds = opts.healthTimeoutSeconds ?? DEFAULT_HEALTH_TIMEOUT_SECONDS;

  const pending = readPending(pendingFile);
  if (!pending) return { ok: true, rolledBack: false };

  // Never restart the services unless the backup can be restored: a failed
  // health check without a readable backup would leave the deploy stuck.
  const backupProblem = checkBackupDir(pending.backupDir);
  if (backupProblem) {
    appendReport(
      pending.reportPath,
      `\n## Deploy verification blocked\n\n- reason: ${backupProblem}\n- merge commit: ${pending.mergeCommit}\n- previous commit: ${pending.previousCommit}\n- backup: ${pending.backupDir}\n- services were not restarted and the pending state was kept\n`,
    );
    return { ok: false, rolledBack: false, reason: backupProblem };
  }

  const restart = restartServices(pending.services, runner);
  if (!restart.ok) {
    return rollbackDeploy(pending, paths, pendingFile, runner, opts.jobStore, restart.reason!);
  }

  const active = await waitForServices(pending.services, runner, sleep, SERVICE_ACTIVE_ATTEMPTS);
  if (!active.ok) {
    return rollbackDeploy(pending, paths, pendingFile, runner, opts.jobStore, active.reason!);
  }

  const health = await waitForHealth(fetchHealth, sleep, healthTimeoutSeconds);
  if (!health.ok) {
    return rollbackDeploy(pending, paths, pendingFile, runner, opts.jobStore, health.reason!);
  }

  clearPending(pendingFile);
  appendReport(
    pending.reportPath,
    `\n## Deploy success\n\n- merge commit: ${pending.mergeCommit}\n- previous commit: ${pending.previousCommit}\n- services restarted: ${pending.services.join(', ')}\n- health: ok\n`,
  );
  return { ok: true, rolledBack: false };
}

async function rollbackDeploy(
  pending: DeployPending,
  paths: DeployPaths,
  pendingFile: string,
  runner: CommandRunner,
  jobStore: JobStore | undefined,
  reason: string,
): Promise<VerifyDeployResult> {
  const rollbackLines: string[] = [];
  try {
    restoreDeployDirs(paths, pending.backupDir);
    rollbackLines.push('- files restored from backup');
  } catch (error: any) {
    rollbackLines.push(`- restore failed: ${error?.message ?? error}`);
  }
  const restarted = restartServices(pending.services, runner);
  if (!restarted.ok) rollbackLines.push(`- rollback restart failed: ${restarted.reason}`);
  else rollbackLines.push('- services restarted after restore');
  appendReport(
    pending.reportPath,
    `\n## Deploy rollback\n\n- reason: ${reason}\n- merge commit: ${pending.mergeCommit}\n- previous commit: ${pending.previousCommit}\n- backup: ${pending.backupDir}\n${rollbackLines.join('\n')}\n`,
  );
  if (jobStore) {
    try {
      jobStore.markFailed(pending.jobId, `deploy verification failed: ${reason}`);
      rollbackLines.push(`- job ${pending.jobId} marked failed`);
    } catch (error: any) {
      // A busy or locked job store must not leave the pending state behind:
      // the next worker start would otherwise report a successful deploy.
      rollbackLines.push(`- job row update failed: ${error?.message ?? error}`);
    }
  }
  appendReport(
    pending.reportPath,
    `\n## Deploy rollback result\n\n${rollbackLines.join('\n')}\n`,
  );
  clearPending(pendingFile);
  return { ok: false, rolledBack: true, reason };
}

// --- deploy-verify helper ---

/**
 * Non-secret configuration the transient `deploy-verify` unit needs. The unit
 * does not inherit the worker's `Environment=`, so every value the verifier
 * reads from `config.ts` is forwarded explicitly with `systemd-run --setenv`.
 */
export function deployVerifyEnv(): Record<string, string> {
  return {
    MUGI_STATE_DIR: config.STATE_DIR,
    MUGI_RUNTIME_DIR: config.RUNTIME_DIR,
    MUGI_MISSKEY_DIR: config.MISSKEY_REPO_DIR,
    MUGI_PLUGIN_DIR: config.PLUGIN_DIR,
    MUGI_DEPLOY_PENDING_PATH: config.DEPLOY_PENDING_PATH,
    MUGI_DEPLOY_BACKUP_DIR: config.DEPLOY_BACKUP_DIR,
    MUGI_DEPLOY_PLUGIN_DIR: config.DEPLOY_PLUGIN_DIR,
    MUGI_DEPLOY_TS_RUNTIME_DIR: config.DEPLOY_TS_RUNTIME_DIR,
    MUGI_DEPLOY_RUNTIME_DIR: config.DEPLOY_RUNTIME_DIR,
    MUGI_DEPLOY_SERVICES: config.DEPLOY_SERVICES.join(','),
    MUGI_HEALTH_URL: config.HEALTH_URL,
    MUGI_RECEIVER_HOST: config.RECEIVER_HOST,
    MUGI_RECEIVER_PORT: String(config.RECEIVER_PORT),
    MUGI_SELF_IMPROVE_HEALTH_TIMEOUT: String(config.SELF_IMPROVE_HEALTH_TIMEOUT_SECONDS),
  };
}

export function buildDeployVerifyArgs(
  nodePath: string,
  cliPath: string,
  unitName: string,
  env: Record<string, string> = deployVerifyEnv(),
): string[] {
  const setenv = Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`);
  return ['--user', '--collect', `--unit=${unitName}`, ...setenv, nodePath, cliPath, 'deploy-verify'];
}

export function spawnDeployVerify(runner: CommandRunner = runCommand): boolean {
  // Use a fixed unit name: if a verification is already active, systemd-run
  // refuses the duplicate instead of restarting the worker a second time.
  const unit = 'mugi-deploy-verify';
  const args = buildDeployVerifyArgs(process.execPath, CLI_PATH, unit);
  const result = runner('systemd-run', args);
  return result.status === 0;
}

export async function mainDeployVerify(opts: VerifyDeployOptions = {}): Promise<number> {
  const result = await verifyPendingDeploy({
    // The design default is 60s; `deploy.ts` keeps 120s for direct callers
    // that do not go through the CLI.
    healthTimeoutSeconds: config.SELF_IMPROVE_HEALTH_TIMEOUT_SECONDS,
    ...opts,
  });
  return result.ok ? 0 : 1;
}
