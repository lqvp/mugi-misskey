import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultDeployPaths,
  backupDeployDirs,
  restoreDeployDirs,
  pruneBackups,
  syncDeployDirs,
  updateMainCheckout,
  prepareDeploy,
  readPending,
  writePending,
  clearPending,
  appendReport,
  verifyPendingDeploy,
  buildDeployVerifyArgs,
  spawnDeployVerify,
  mainDeployVerify,
  DEFAULT_DEPLOY_SERVICES,
} from '../src/deploy.ts';
import * as config from '../src/config.ts';
import type { DeployPaths, DeployPending } from '../src/deploy.ts';
import { JobStore } from '../src/store.ts';
import type { CommandResult, CommandRunner } from '../src/command.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePaths(root: string): DeployPaths {
  return {
    repoDir: path.join(root, 'mugi-misskey'),
    pluginDir: path.join(root, 'dsh-plugin'),
    tsRuntimeDir: path.join(root, 'runtime-ts'),
    runtimeDir: path.join(root, 'runtime'),
    backupRoot: path.join(root, 'deploy-backups'),
  };
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function writeManifest(backupDir: string, manifest: Record<string, string[]>): void {
  fs.writeFileSync(path.join(backupDir, 'sync-manifest.json'), JSON.stringify(manifest));
}

type Call = { cmd: string; args: string[]; opts?: { cwd?: string; input?: string } };

function recordingRunner(
  handler: (cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => CommandResult,
): { runner: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: CommandRunner = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return handler(cmd, args, opts);
  };
  return { runner, calls };
}

function ok(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '' };
}

function fail(stderr = 'boom', status = 1): CommandResult {
  return { status, stdout: '', stderr };
}

// --- default paths ---

test('defaultDeployPaths derives deploy locations from existing config constants', () => {
  const paths = defaultDeployPaths();
  assert.ok(paths.repoDir.endsWith('mugi-misskey'));
  assert.ok(paths.pluginDir.endsWith('dsh-plugin'));
  assert.ok(paths.tsRuntimeDir.endsWith('runtime-ts'));
  assert.ok(paths.runtimeDir.endsWith('runtime'));
  assert.ok(paths.backupRoot.endsWith('deploy-backups'));
});

// --- backup / restore ---

test('backupDeployDirs copies the three deploy targets and restore round-trips while keeping host-only files', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/a.ts'), 'old-a');
  write(path.join(paths.repoDir, 'ts-runtime/src/nested/b.ts'), 'old-b');
  write(path.join(paths.pluginDir, 'index.js'), 'old-plugin');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  write(path.join(paths.runtimeDir, '.daily_limit_disabled'), 'disabled');
  write(path.join(paths.runtimeDir, 'keep.txt'), 'old-keep');

  const backupDir = backupDeployDirs(paths, '20261226-120000');
  assert.equal(backupDir, path.join(paths.backupRoot, '20261226-120000'));
  assert.equal(read(path.join(backupDir, 'repo/ts-runtime/src/nested/b.ts')), 'old-b');
  assert.equal(read(path.join(backupDir, 'plugin/index.js')), 'old-plugin');
  assert.equal(read(path.join(backupDir, 'ts-runtime/src/cli.ts')), 'old-cli');
  assert.equal(read(path.join(backupDir, 'runtime/.daily_limit_disabled')), 'disabled');

  // Deploy changed tracked files and added a new file, but a host-only file appeared afterwards.
  write(path.join(paths.repoDir, 'ts-runtime/src/a.ts'), 'new-a');
  write(path.join(paths.repoDir, 'ts-runtime/src/nested/b.ts'), 'new-b');
  write(path.join(paths.pluginDir, 'index.js'), 'new-plugin');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
  write(path.join(paths.runtimeDir, 'keep.txt'), 'new-keep');
  write(path.join(paths.runtimeDir, '.host_only'), 'host-only');

  restoreDeployDirs(paths, backupDir);

  assert.equal(read(path.join(paths.repoDir, 'ts-runtime/src/a.ts')), 'old-a');
  assert.equal(read(path.join(paths.repoDir, 'ts-runtime/src/nested/b.ts')), 'old-b');
  assert.equal(read(path.join(paths.pluginDir, 'index.js')), 'old-plugin');
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'old-cli');
  assert.equal(read(path.join(paths.runtimeDir, 'keep.txt')), 'old-keep');
  // Host-only files survive; a host-only file absent from the backup and not in the manifest is left untouched.
  assert.equal(read(path.join(paths.runtimeDir, '.daily_limit_disabled')), 'disabled');
  assert.equal(read(path.join(paths.runtimeDir, '.host_only')), 'host-only');
});

test('restoreDeployDirs with a manifest removes deploy-added manifest files and preserves host-only files', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  write(path.join(paths.runtimeDir, '.daily_limit_disabled'), 'disabled');
  write(path.join(paths.pluginDir, 'index.js'), 'old-plugin');

  const backupDir = backupDeployDirs(paths, '20261226-120000');
  writeManifest(backupDir, {
    'ts-runtime': ['src/cli.ts', 'src/new.ts', 'src/deep/nested/extra.ts'],
    plugin: ['index.js', 'new-plugin.js'],
    runtime: ['new-runtime.py'],
  });

  // Simulate a deploy: overwrite tracked files, add manifest-listed new files/dirs,
  // and a host-only file created after the backup (not in the manifest).
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
  write(path.join(paths.tsRuntimeDir, 'src/new.ts'), 'deploy-added');
  write(path.join(paths.tsRuntimeDir, 'src/deep/nested/extra.ts'), 'deploy-added-nested');
  write(path.join(paths.pluginDir, 'new-plugin.js'), 'deploy-added-plugin');
  write(path.join(paths.runtimeDir, 'new-runtime.py'), 'deploy-added-runtime');
  write(path.join(paths.runtimeDir, '.host_only_after'), 'host-only-after');

  restoreDeployDirs(paths, backupDir);

  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'old-cli');
  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/new.ts')), false);
  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/deep/nested/extra.ts')), false);
  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/deep')), false);
  assert.equal(fs.existsSync(path.join(paths.pluginDir, 'new-plugin.js')), false);
  assert.equal(read(path.join(paths.pluginDir, 'index.js')), 'old-plugin');
  assert.equal(fs.existsSync(path.join(paths.runtimeDir, 'new-runtime.py')), false);
  // Host-only files present in the backup and created after the backup both survive.
  assert.equal(read(path.join(paths.runtimeDir, '.daily_limit_disabled')), 'disabled');
  assert.equal(read(path.join(paths.runtimeDir, '.host_only_after')), 'host-only-after');
});

test('restoreDeployDirs without a manifest overwrites from backup and deletes nothing', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  const backupDir = backupDeployDirs(paths, '20261226-120000');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
  write(path.join(paths.tsRuntimeDir, 'src/deploy_added.ts'), 'deploy-added');
  write(path.join(paths.runtimeDir, '.host_only_after'), 'host-only-after');

  restoreDeployDirs(paths, backupDir);

  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'old-cli');
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/deploy_added.ts')), 'deploy-added');
  assert.equal(read(path.join(paths.runtimeDir, '.host_only_after')), 'host-only-after');
});

test('restoreDeployDirs throws when the backup directory is missing', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  assert.throws(() => restoreDeployDirs(paths, path.join(paths.backupRoot, 'missing')), /backup/i);
});

test('pruneBackups keeps the newest N backups', () => {
  const root = tempDir('mugi-deploy-');
  const backupRoot = path.join(root, 'deploy-backups');
  for (const stamp of ['20261224-000000', '20261225-000000', '20261226-000000', '20261227-000000']) {
    write(path.join(backupRoot, stamp, 'marker'), stamp);
  }
  pruneBackups(backupRoot, 2);
  const remaining = fs.readdirSync(backupRoot).sort();
  assert.deepEqual(remaining, ['20261226-000000', '20261227-000000']);
});

test('pruneBackups is a no-op when the backup root does not exist', () => {
  const root = tempDir('mugi-deploy-');
  assert.doesNotThrow(() => pruneBackups(path.join(root, 'missing'), 3));
});

// --- sync ---

test('syncDeployDirs runs rsync -a without --delete for repo, plugin and runtime-ts', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  const { runner, calls } = recordingRunner(() => ok());
  syncDeployDirs(paths, runner);

  assert.equal(calls.length, 3);
  const expected: Array<[string, string]> = [
    [path.join(paths.repoDir, 'ts-runtime/'), paths.tsRuntimeDir],
    [path.join(paths.repoDir, 'plugin/'), paths.pluginDir],
    [path.join(paths.repoDir, 'runtime/'), paths.runtimeDir],
  ];
  for (const [src, dest] of expected) {
    const call = calls.find((c) => c.cmd === 'rsync' && c.args[1] === src);
    assert.ok(call, `expected rsync for ${src}`);
    assert.equal(call!.args[0], '-a');
    assert.equal(call!.args[2], dest);
    assert.equal(call!.args.includes('--delete'), false);
    assert.equal(call!.args.includes('--delete-after'), false);
  }
});

test('syncDeployDirs throws when rsync fails', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  const { runner } = recordingRunner((cmd, args) => (args[1].endsWith('dsh-plugin') || args[1].includes('plugin/') ? fail('denied') : ok()));
  assert.throws(() => syncDeployDirs(paths, runner), /rsync failed for .*denied/);
});

// --- updateMainCheckout ---

function gitRunner(opts: {
  dirty?: string;
  head?: string;
  branch?: string;
  fetchOk?: boolean;
  ffOk?: boolean;
  revParseNew?: string;
  mergeCommit?: string;
  rsyncOk?: boolean;
}): { runner: CommandRunner; calls: Call[] } {
  const state = {
    dirty: opts.dirty ?? '',
    head: opts.head ?? 'old111',
    branch: opts.branch ?? 'main',
    mergeCommit: opts.mergeCommit ?? 'merge789',
  };
  return recordingRunner((cmd, args) => {
    if (cmd === 'rsync') return opts.rsyncOk === false ? fail('rsync denied') : ok();
    assert.equal(cmd, 'git');
    const sub = args[2];
    if (sub === 'status') return ok(state.dirty);
    if (sub === 'rev-parse' && args[3] === '--abbrev-ref') return ok(`${state.branch}\n`);
    if (sub === 'rev-parse' && args[3] === 'HEAD') return ok(`${state.head}\n`);
    if (sub === 'fetch') return opts.fetchOk === false ? fail('fetch failed') : ok();
    if (sub === 'merge' && args[3] === '--ff-only') {
      if (opts.ffOk === false) return fail('not fast-forward');
      state.head = state.mergeCommit;
      return ok();
    }
    if (sub === 'merge-base') return ok();
    if (sub === 'rev-parse' && args[3] === 'origin/main') return ok(`${opts.revParseNew ?? state.head}\n`);
    if (sub === 'rev-parse' && args[3] === '--verify') return ok();
    return fail(`unexpected git ${args.join(' ')}`);
  });
}

test('updateMainCheckout aborts on a dirty tree', () => {
  const root = tempDir('mugi-deploy-');
  const { runner, calls } = gitRunner({ dirty: ' M ts-runtime/src/cli.ts\n' });
  assert.throws(() => updateMainCheckout(path.join(root, 'repo'), 'merge789', runner), /dirty/i);
  assert.equal(calls.some((c) => c.args.includes('fetch')), false);
  assert.equal(calls.some((c) => c.args.includes('merge')), false);
});

test('updateMainCheckout aborts when not on main', () => {
  const root = tempDir('mugi-deploy-');
  const { runner } = gitRunner({ branch: 'chore/self-improve-1' });
  assert.throws(() => updateMainCheckout(path.join(root, 'repo'), 'merge789', runner), /main/);
});

test('updateMainCheckout aborts when fast-forward merge fails', () => {
  const root = tempDir('mugi-deploy-');
  const { runner } = gitRunner({ ffOk: false });
  assert.throws(() => updateMainCheckout(path.join(root, 'repo'), 'merge789', runner), /merge --ff-only origin\/main failed/);
});

test('updateMainCheckout succeeds and verifies the merge commit is an ancestor of origin/main', () => {
  const root = tempDir('mugi-deploy-');
  const { runner, calls } = gitRunner({});
  const result = updateMainCheckout(path.join(root, 'repo'), 'merge789', runner);
  assert.deepEqual(result, { previousCommit: 'old111', currentCommit: 'merge789' });
  const fetch = calls.find((c) => c.args[2] === 'fetch');
  assert.deepEqual(fetch?.args, ['-C', path.join(root, 'repo'), 'fetch', 'origin', 'main']);
  const merge = calls.find((c) => c.args[2] === 'merge');
  assert.deepEqual(merge?.args, ['-C', path.join(root, 'repo'), 'merge', '--ff-only', 'origin/main']);
  const ancestor = calls.find((c) => c.args[2] === 'merge-base');
  assert.ok(ancestor);
  assert.ok(ancestor!.args.includes('merge789'));
  assert.ok(ancestor!.args.includes('origin/main'));
});

test('updateMainCheckout throws when mergeCommit is not an ancestor of origin/main', () => {
  const root = tempDir('mugi-deploy-');
  const { runner } = recordingRunner((cmd, args) => {
    const sub = args[2];
    if (sub === 'status') return ok('');
    if (sub === 'rev-parse' && args[3] === '--abbrev-ref') return ok('main\n');
    if (sub === 'rev-parse' && args[3] === 'HEAD') return ok('old111\n');
    if (sub === 'fetch') return ok();
    if (sub === 'merge') return ok();
    if (sub === 'merge-base') return fail('not ancestor', 1);
    return fail(`unexpected git ${args.join(' ')}`);
  });
  assert.throws(() => updateMainCheckout(path.join(root, 'repo'), 'deadbeef', runner), /ancestor|merge/i);
});

// --- prepareDeploy ---

test('prepareDeploy updates main, backs up, syncs, prunes old backups and writes pending state', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'cli');
  write(path.join(paths.repoDir, 'plugin/index.js'), 'plugin');
  write(path.join(paths.repoDir, 'runtime/app.py'), 'runtime');
  write(path.join(paths.runtimeDir, '.daily_limit_disabled'), 'disabled');
  const oldBackup = path.join(paths.backupRoot, '20200101-000000');
  write(path.join(oldBackup, 'marker'), 'old');

  const { runner, calls } = gitRunner({});
  const pendingFile = path.join(root, 'state/deploy_pending.json');
  const reportPath = path.join(root, 'reports/job.md');
  const result = prepareDeploy(
    { jobId: 7, reportPath, mergeCommit: 'merge789' },
    paths,
    runner,
    { pendingFile, now: () => 1700000000000 },
  );

  assert.equal(result.previousCommit, 'old111');
  assert.ok(result.backupDir.startsWith(paths.backupRoot));
  assert.ok(fs.existsSync(path.join(result.backupDir, 'runtime/.daily_limit_disabled')));
  assert.equal(fs.readdirSync(paths.backupRoot).filter((n) => n !== path.basename(result.backupDir)).length <= 5, true);

  const syncCalls = calls.filter((c) => c.cmd === 'rsync');
  assert.equal(syncCalls.length, 3);
  for (const c of syncCalls) assert.equal(c.args.includes('--delete'), false);

  const manifest = JSON.parse(read(path.join(result.backupDir, 'sync-manifest.json')));
  assert.deepEqual(manifest['ts-runtime'], ['src/cli.ts']);
  assert.deepEqual(manifest.plugin, ['index.js']);
  assert.deepEqual(manifest.runtime, ['app.py']);

  const pending = readPending(pendingFile)!;
  assert.equal(pending.jobId, 7);
  assert.equal(pending.reportPath, reportPath);
  assert.equal(pending.backupDir, result.backupDir);
  assert.equal(pending.previousCommit, 'old111');
  assert.equal(pending.mergeCommit, 'merge789');
  assert.deepEqual(pending.services, DEFAULT_DEPLOY_SERVICES);
  assert.equal(pending.createdAt, 1700000000000);
  assert.equal(pending.attempts, 1);
});

test('prepareDeploy restores the backup and throws when sync fails', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'old-cli');
  write(path.join(paths.repoDir, 'ts-runtime/src/new-deploy.ts'), 'new-deploy');
  write(path.join(paths.repoDir, 'plugin/index.js'), 'old-plugin');
  write(path.join(paths.repoDir, 'runtime/app.py'), 'old-runtime');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'before-cli');
  write(path.join(paths.pluginDir, 'index.js'), 'before-plugin');
  write(path.join(paths.runtimeDir, 'app.py'), 'before-runtime');

  let rsyncCount = 0;
  const { runner } = recordingRunner((cmd, args) => {
    if (cmd === 'rsync') {
      rsyncCount += 1;
      if (rsyncCount === 1) {
        // First rsync simulates a successful copy of the changed file before the next one fails.
        write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
        write(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts'), 'new-deploy');
        return ok();
      }
      return fail('disk full');
    }
    const sub = args[2];
    if (sub === 'status') return ok('');
    if (sub === 'rev-parse' && args[3] === 'HEAD') return ok('old111\n');
    if (sub === 'rev-parse' && args[3] === '--abbrev-ref') return ok('main\n');
    if (sub === 'fetch') return ok();
    if (sub === 'merge') return ok();
    if (sub === 'merge-base') return ok();
    return fail(`unexpected ${cmd} ${args.join(' ')}`);
  });

  const pendingFile = path.join(root, 'state/deploy_pending.json');
  assert.throws(
    () => prepareDeploy(
      { jobId: 7, reportPath: path.join(root, 'reports/job.md'), mergeCommit: 'merge789' },
      paths,
      runner,
      { pendingFile, now: () => 1700000000000 },
    ),
    /rsync failed for .*disk full/,
  );
  // The first rsync's partial change was rolled back to the pre-deploy contents.
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'before-cli');
  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts')), false);
  assert.equal(read(path.join(paths.pluginDir, 'index.js')), 'before-plugin');
  assert.equal(read(path.join(paths.runtimeDir, 'app.py')), 'before-runtime');
  assert.equal(readPending(pendingFile), null);
});

// --- pending state ---

function samplePending(overrides: Partial<DeployPending> = {}): DeployPending {
  return {
    jobId: 42,
    reportPath: '/tmp/reports/42.md',
    backupDir: '/tmp/backups/20261226-120000',
    previousCommit: 'old111',
    mergeCommit: 'merge789',
    services: ['mugi-receiver.service', 'mugi-worker.service'],
    createdAt: 1700000000000,
    attempts: 1,
    ...overrides,
  };
}

test('readPending returns null when the file is missing', () => {
  const root = tempDir('mugi-deploy-');
  assert.equal(readPending(path.join(root, 'missing.json')), null);
});

test('writePending writes atomically and readPending round-trips', () => {
  const root = tempDir('mugi-deploy-');
  const file = path.join(root, 'state/deploy_pending.json');
  const pending = samplePending();
  writePending(pending, file);
  assert.deepEqual(readPending(file), pending);
  // No temp files are left behind.
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['deploy_pending.json']);
});

test('clearPending removes the pending file and is idempotent', () => {
  const root = tempDir('mugi-deploy-');
  const file = path.join(root, 'state/deploy_pending.json');
  writePending(samplePending(), file);
  clearPending(file);
  assert.equal(readPending(file), null);
  assert.doesNotThrow(() => clearPending(file));
});

test('appendReport creates the report and appends sections', () => {
  const root = tempDir('mugi-deploy-');
  const file = path.join(root, 'reports/job.md');
  appendReport(file, '## First\n');
  appendReport(file, '## Second\n');
  const text = read(file);
  assert.match(text, /## First/);
  assert.match(text, /## Second/);
  assert.ok(text.indexOf('## First') < text.indexOf('## Second'));
});

// --- verifyPendingDeploy ---

function verifyRunner(opts: {
  inactiveServices?: string[];
  restartFail?: boolean;
  healthState?: { ok: boolean; worker_alive: boolean };
  inactiveAlways?: string[];
}): { runner: CommandRunner; calls: Call[] } {
  return recordingRunner((cmd, args) => {
    if (cmd !== 'systemctl') return fail(`unexpected ${cmd} ${args.join(' ')}`);
    assert.equal(args[0], '--user');
    const action = args[1];
    const service = args[2];
    if (action === 'restart') {
      return opts.restartFail ? fail('restart failed') : ok();
    }
    if (action === 'is-active') {
      if ((opts.inactiveAlways || []).includes(service)) return fail('inactive', 3);
      if ((opts.inactiveServices || []).includes(service)) return ok('activating\n');
      return ok('active\n');
    }
    return fail(`unexpected systemctl ${args.join(' ')}`);
  });
}

function healthy(): Promise<any> {
  return Promise.resolve({ ok: true, worker_alive: true });
}

function writePendingFixture(root: string, overrides: Partial<DeployPending> = {}): {
  pendingFile: string;
  reportPath: string;
  backupDir: string;
  paths: DeployPaths;
} {
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'old-cli');
  write(path.join(paths.repoDir, 'plugin/index.js'), 'old-plugin');
  write(path.join(paths.repoDir, 'runtime/app.py'), 'old-runtime');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  write(path.join(paths.pluginDir, 'index.js'), 'old-plugin');
  write(path.join(paths.runtimeDir, 'app.py'), 'old-runtime');
  const backupDir = backupDeployDirs(paths, '20261226-120000');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
  write(path.join(paths.pluginDir, 'index.js'), 'new-plugin');
  write(path.join(paths.runtimeDir, 'app.py'), 'new-runtime');
  const reportPath = path.join(root, 'reports/job-42.md');
  const pendingFile = path.join(root, 'state/deploy_pending.json');
  writePending(samplePending({ reportPath, backupDir, ...overrides }), pendingFile);
  return { pendingFile, reportPath, backupDir, paths };
}

test('verifyPendingDeploy restarts pending services, polls health, appends success and clears pending', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, reportPath, paths } = writePendingFixture(root);
  let healthCalls = 0;
  let healthResponse: { ok: boolean; worker_alive: boolean } = { ok: false, worker_alive: false };
  const { runner, calls } = verifyRunner({});
  const sleeps: number[] = [];
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    healthUrl: 'http://127.0.0.1:8787/health',
    healthTimeoutSeconds: 30,
    fetchHealth: () => {
      healthCalls += 1;
      return Promise.resolve(healthResponse);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      if (healthCalls >= 2) healthResponse = { ok: true, worker_alive: true };
    },
  });
  assert.deepEqual(result, { ok: true, rolledBack: false });
  const restarts = calls.filter((c) => c.args[1] === 'restart').map((c) => c.args[2]);
  assert.deepEqual(restarts, ['mugi-receiver.service', 'mugi-worker.service']);
  assert.ok(healthCalls >= 2);
  assert.ok(sleeps.length >= 1);
  assert.equal(readPending(pendingFile), null);
  const report = read(reportPath);
  assert.match(report, /deploy/i);
  assert.match(report, /merge789/);
  assert.equal(calls.some((c) => c.args.includes('mugi-dsh-web.service')), false);
});

test('verifyPendingDeploy returns ok when there is no pending state', async () => {
  const root = tempDir('mugi-deploy-');
  const { runner } = verifyRunner({});
  const result = await verifyPendingDeploy({
    runner,
    pendingFile: path.join(root, 'missing.json'),
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.deepEqual(result, { ok: true, rolledBack: false });
});

test('verifyPendingDeploy rolls back on health timeout, marks the job failed, clears pending and appends rollback text', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, reportPath, paths } = writePendingFixture(root);
  const db = new JobStore(path.join(root, 'jobs.sqlite3'));
  const [jobId] = db.enqueue('self-improve-finish', 'finish-42', { pr: 42 });
  const pending = readPending(pendingFile)!;
  writePending({ ...pending, jobId: jobId! }, pendingFile);

  const { runner, calls } = verifyRunner({});
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    jobStore: db,
    healthTimeoutSeconds: 0,
    fetchHealth: () => Promise.resolve({ ok: false, worker_alive: false }),
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.reason!, /health/i);

  // Files restored to the pre-deploy backup.
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'old-cli');
  assert.equal(read(path.join(paths.pluginDir, 'index.js')), 'old-plugin');
  assert.equal(read(path.join(paths.runtimeDir, 'app.py')), 'old-runtime');

  // Services restarted once for the deploy and once again after the rollback restore.
  const restarts = calls.filter((c) => c.args[1] === 'restart').map((c) => c.args[2]);
  assert.deepEqual(restarts, [
    'mugi-receiver.service', 'mugi-worker.service',
    'mugi-receiver.service', 'mugi-worker.service',
  ]);

  const job = db.get(jobId!)!;
  assert.equal(job.status, 'failed');
  assert.match(job.error!, /health/i);

  assert.equal(readPending(pendingFile), null);
  const report = read(reportPath);
  assert.match(report, /rollback/i);
  assert.match(report, /restored|restore/i);
  db.close();
});

test('verifyPendingDeploy rolls back when a service never becomes active', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, paths } = writePendingFixture(root);
  const { runner } = verifyRunner({ inactiveAlways: ['mugi-worker.service'] });
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    healthTimeoutSeconds: 0,
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.reason!, /mugi-worker\.service/);
});

test('verifyPendingDeploy rolls back when a service restart fails', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, paths } = writePendingFixture(root);
  const { runner } = verifyRunner({ restartFail: true });
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    healthTimeoutSeconds: 0,
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.reason!, /restart/i);
});

// --- deploy-verify helper spawning ---

test('buildDeployVerifyArgs includes --user --collect --unit=<unit> <node> <cli> deploy-verify', () => {
  const args = buildDeployVerifyArgs('/usr/bin/node', '/home/example/mugi/runtime-ts/src/cli.ts', 'mugi-deploy-verify-123');
  assert.deepEqual(args.slice(0, 3), [
    '--user',
    '--collect',
    '--unit=mugi-deploy-verify-123',
  ]);
  assert.deepEqual(args.slice(-3), [
    '/usr/bin/node',
    '/home/example/mugi/runtime-ts/src/cli.ts',
    'deploy-verify',
  ]);
});

test('spawnDeployVerify uses a fixed unit name so concurrent verifications cannot duplicate', () => {
  const { runner, calls } = recordingRunner(() => ok());
  assert.equal(spawnDeployVerify(runner), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'systemd-run');
  assert.equal(calls[0].args[0], '--user');
  assert.equal(calls[0].args[1], '--collect');
  assert.equal(calls[0].args[2], '--unit=mugi-deploy-verify');
  const setenv = calls[0].args.filter((arg) => arg.startsWith('--setenv='));
  assert.ok(setenv.length > 0);
  const nodeIndex = calls[0].args.findIndex((arg) => /node/.test(arg) && !arg.startsWith('--'));
  assert.ok(nodeIndex > 0);
  assert.ok(calls[0].args[nodeIndex + 1].endsWith('cli.ts'));
  assert.equal(calls[0].args[nodeIndex + 2], 'deploy-verify');
});

test('spawnDeployVerify returns false when systemd-run fails', () => {
  const { runner } = recordingRunner(() => fail('no systemd'));
  assert.equal(spawnDeployVerify(runner), false);
});

test('mainDeployVerify returns 0 on success and 1 on rollback', async () => {
  const root = tempDir('mugi-deploy-');
  const okRunner = verifyRunner({}).runner;
  const okCode = await mainDeployVerify({
    runner: okRunner,
    pendingFile: path.join(root, 'missing.json'),
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(okCode, 0);

  const { pendingFile, paths } = writePendingFixture(root);
  const failCode = await mainDeployVerify({
    runner: verifyRunner({ inactiveAlways: ['mugi-worker.service'] }).runner,
    paths,
    pendingFile,
    healthTimeoutSeconds: 0,
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(failCode, 1);
});

// --- final review fix wave ---

test('buildDeployVerifyArgs forwards the deploy config env to the transient unit', () => {
  const args = buildDeployVerifyArgs('/usr/bin/node', '/cli.ts', 'u1');
  const expected: Record<string, string> = {
    MUGI_STATE_DIR: config.STATE_DIR,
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
    MUGI_MISSKEY_DIR: config.MISSKEY_REPO_DIR,
    MUGI_RUNTIME_DIR: config.RUNTIME_DIR,
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(
      args.includes(`--setenv=${key}=${value}`),
      `expected --setenv=${key}=${value} in ${args.join(' ')}`,
    );
  }
  // Every --setenv precedes the program and its arguments.
  const firstNonOption = args.findIndex((arg) => !arg.startsWith('--'));
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--setenv=')) assert.ok(i < firstNonOption);
  }
});

test('restoreDeployDirs does not delete a host-only directory that replaced a manifest file path', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  const backupDir = backupDeployDirs(paths, '20261226-120000');
  writeManifest(backupDir, { 'ts-runtime': ['src/cli.ts', 'src/new.ts', 'src/added.ts'] });
  // A manifest-listed file path is now a directory holding a host-only file.
  write(path.join(paths.tsRuntimeDir, 'src/new.ts/host-only.txt'), 'keep-me');
  // A deploy-added manifest file (regular file, absent from backup) is still removed.
  write(path.join(paths.tsRuntimeDir, 'src/added.ts'), 'deploy-added');

  restoreDeployDirs(paths, backupDir);

  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/new.ts/host-only.txt')), 'keep-me');
  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/added.ts')), false);
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'old-cli');
});

test('restoreDeployDirs removes a deploy-added manifest symlink', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'old-cli');
  const backupDir = backupDeployDirs(paths, '20261226-120000');
  writeManifest(backupDir, { 'ts-runtime': ['src/cli.ts', 'src/link.ts'] });
  fs.mkdirSync(path.join(paths.tsRuntimeDir, 'src'), { recursive: true });
  fs.symlinkSync('/etc/hostname', path.join(paths.tsRuntimeDir, 'src/link.ts'));

  restoreDeployDirs(paths, backupDir);

  assert.equal(fs.existsSync(path.join(paths.tsRuntimeDir, 'src/link.ts')), false);
});

test('prepareDeploy uses the configured deploy services for the pending state', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'cli');
  const { runner } = gitRunner({});
  const pendingFile = path.join(root, 'state/deploy_pending.json');
  prepareDeploy(
    { jobId: 7, reportPath: path.join(root, 'reports/job.md'), mergeCommit: 'merge789' },
    paths,
    runner,
    { pendingFile, now: () => 1700000000000 },
  );
  assert.deepEqual(readPending(pendingFile)!.services, config.DEPLOY_SERVICES);
});

test('prepareDeploy restores the backup and throws when pruneBackups fails', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'new-cli');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'before-cli');
  // A deploy-added file that the restore must remove.
  write(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts'), 'before-deploy-added');
  // backupKeep 0 makes prune visit a backup directory entry; the backup root
  // itself is a regular file here, so reading its entries throws ENOTDIR.
  fs.mkdirSync(path.dirname(paths.backupRoot), { recursive: true });
  fs.writeFileSync(paths.backupRoot, 'not a dir');

  let rsyncCount = 0;
  const { runner } = recordingRunner((cmd, args) => {
    if (cmd === 'rsync') {
      rsyncCount += 1;
      if (rsyncCount === 1) {
        write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
        write(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts'), 'deploy-added');
        return ok();
      }
      return ok();
    }
    const sub = args[2];
    if (sub === 'status') return ok('');
    if (sub === 'rev-parse' && args[3] === 'HEAD') return ok('old111\n');
    if (sub === 'rev-parse' && args[3] === '--abbrev-ref') return ok('main\n');
    if (sub === 'fetch') return ok();
    if (sub === 'merge') return ok();
    if (sub === 'merge-base') return ok();
    return fail(`unexpected ${cmd} ${args.join(' ')}`);
  });

  const pendingFile = path.join(root, 'state/deploy_pending.json');
  assert.throws(
    () => prepareDeploy(
      { jobId: 7, reportPath: path.join(root, 'reports/job.md'), mergeCommit: 'merge789' },
      paths,
      runner,
      { pendingFile, now: () => 1700000000000 },
    ),
  );
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'before-cli');
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts')), 'before-deploy-added');
  assert.equal(readPending(pendingFile), null);
});

test('prepareDeploy restores the backup and throws when writePending fails', () => {
  const root = tempDir('mugi-deploy-');
  const paths = makePaths(root);
  write(path.join(paths.repoDir, 'ts-runtime/src/cli.ts'), 'new-cli');
  write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'before-cli');
  write(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts'), 'before-deploy-added');
  const { runner } = gitRunner({});

  // The pending path is a directory, so the atomic rename into it fails.
  const pendingFile = path.join(root, 'state/deploy_pending.json');
  fs.mkdirSync(pendingFile, { recursive: true });

  let rsyncCount = 0;
  const syncRunner: CommandRunner = (cmd, args, opts) => {
    if (cmd === 'rsync') {
      rsyncCount += 1;
      if (rsyncCount === 1) {
        write(path.join(paths.tsRuntimeDir, 'src/cli.ts'), 'new-cli');
        write(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts'), 'deploy-added');
        return ok();
      }
      return ok();
    }
    return runner(cmd, args, opts);
  };

  assert.throws(
    () => prepareDeploy(
      { jobId: 7, reportPath: path.join(root, 'reports/job.md'), mergeCommit: 'merge789' },
      paths,
      syncRunner,
      { pendingFile, now: () => 1700000000000 },
    ),
    /EISDIR|EEXIST|ENOTDIR|rename/i,
  );
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/cli.ts')), 'before-cli');
  assert.equal(read(path.join(paths.tsRuntimeDir, 'src/new-deploy.ts')), 'before-deploy-added');
});

test('verifyPendingDeploy does not restart services and keeps pending when backupDir is missing', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, paths } = writePendingFixture(root);
  const pending = readPending(pendingFile)!;
  fs.rmSync(pending.backupDir, { recursive: true, force: true });
  const { runner, calls } = verifyRunner({});
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    healthTimeoutSeconds: 0,
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false);
  assert.match(result.reason!, /backup/i);
  assert.equal(calls.some((c) => c.args[1] === 'restart'), false);
  assert.notEqual(readPending(pendingFile), null);
  assert.equal(readPending(pendingFile)!.mergeCommit, pending.mergeCommit);
});

test('verifyPendingDeploy does not restart services and keeps pending when backupDir is unreadable', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, paths, backupDir } = writePendingFixture(root);
  // Replace the backup directory with a regular file.
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.writeFileSync(backupDir, 'not a dir');
  const { runner, calls } = verifyRunner({});
  const result = await verifyPendingDeploy({
    runner,
    paths,
    pendingFile,
    healthTimeoutSeconds: 0,
    fetchHealth: healthy,
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false);
  assert.match(result.reason!, /backup/i);
  assert.equal(calls.some((c) => c.args[1] === 'restart'), false);
  assert.notEqual(readPending(pendingFile), null);
});

test('rollbackDeploy still clears pending and records the job-row failure when markFailed throws', async () => {
  const root = tempDir('mugi-deploy-');
  const { pendingFile, reportPath, paths } = writePendingFixture(root);
  const db = new JobStore(path.join(root, 'jobs.sqlite3'));
  const [jobId] = db.enqueue('self-improve-finish', 'finish-43', { pr: 43 });
  const pending = readPending(pendingFile)!;
  writePending({ ...pending, jobId: jobId! }, pendingFile);
  const failingStore = {
    markFailed: () => { throw new Error('database is locked'); },
  } as unknown as JobStore;

  const result = await verifyPendingDeploy({
    runner: verifyRunner({}).runner,
    paths,
    pendingFile,
    jobStore: failingStore,
    healthTimeoutSeconds: 0,
    fetchHealth: () => Promise.resolve({ ok: false, worker_alive: false }),
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(readPending(pendingFile), null);
  const report = read(reportPath);
  assert.match(report, /rollback/i);
  assert.match(report, /database is locked/);
  db.close();
});
