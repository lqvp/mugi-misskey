import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from './command.ts';
import type { CommandResult, CommandRunner } from './command.ts';
import { getPullRequest } from './pr_pipeline.ts';
import type { PrInfo } from './pr_pipeline.ts';

export const META_FILE = '.mugi-self-improve.json';

export type SelfImproveMeta = {
  title: string;
  commit_message: string;
  pr_body: string;
  tests: string[];
};

// English Conventional Commits: type(scope)?: description
const CONVENTIONAL_TITLE = /^[a-z]+(?:\([^)]+\))?!?: \S/;

function requireOk(result: CommandResult, what: string): void {
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exited with ${result.status}`;
    throw new Error(`${what} failed: ${detail}`);
  }
}

function git(workspace: string, args: string[], runner: CommandRunner): CommandResult {
  return runner('git', ['-C', workspace, ...args]);
}

export function parseSelfImproveMeta(text: string): SelfImproveMeta {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('self-improve metadata is invalid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('self-improve metadata must be a JSON object');
  }
  if (typeof data.title !== 'string' || !data.title.trim()) {
    throw new Error('self-improve metadata title is empty');
  }
  if (typeof data.pr_body !== 'string' || !data.pr_body.trim()) {
    throw new Error('self-improve metadata pr_body is empty');
  }
  if (typeof data.commit_message !== 'string' || !data.commit_message.trim()) {
    throw new Error('self-improve metadata commit_message is empty');
  }
  if (!CONVENTIONAL_TITLE.test(data.title.trim())) {
    throw new Error(`title must be an English Conventional Commit: ${data.title}`);
  }
  const firstLine = data.commit_message.trim().split(/\r?\n/)[0];
  if (firstLine !== data.title.trim()) {
    throw new Error('title must equal the first line of commit_message');
  }
  if (!Array.isArray(data.tests) || !data.tests.every((t: any) => typeof t === 'string')) {
    throw new Error('self-improve metadata tests must be an array of strings');
  }
  return {
    title: data.title.trim(),
    commit_message: data.commit_message,
    pr_body: data.pr_body,
    tests: data.tests,
  };
}

export function branchNameForJob(jobId: number, now: Date = new Date()): string {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  return `chore/self-improve-${y}${m}${d}-${jobId}`;
}

export function parsePrNumberFromUrl(url: string): number {
  const match = url.trim().match(/\/pull\/(\d+)(?:[/?#]|$)/);
  if (!match) throw new Error(`could not parse PR number from URL: ${url}`);
  return Number(match[1]);
}

export function prepareWorktree(workspace: string, branch: string, runner: CommandRunner = runCommand): { baseHead: string } {
  requireOk(git(workspace, ['fetch', 'origin', 'main'], runner), 'git fetch origin main');

  const remote = git(workspace, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`], runner);
  if (remote.status === 0) {
    throw new Error(`remote branch already exists: ${branch}`);
  }
  if (remote.status !== 2) {
    const detail = (remote.stderr || remote.stdout).trim() || `exited with ${remote.status}`;
    throw new Error(`git ls-remote failed: ${detail}`);
  }

  requireOk(git(workspace, ['reset', '--hard', 'origin/main'], runner), 'git reset --hard origin/main');
  requireOk(git(workspace, ['clean', '-fd'], runner), 'git clean -fd');
  requireOk(git(workspace, ['switch', '-C', branch, 'origin/main'], runner), `git switch -C ${branch} origin/main`);

  const head = git(workspace, ['rev-parse', 'HEAD'], runner);
  requireOk(head, 'git rev-parse HEAD');
  return { baseHead: head.stdout.trim() };
}

export function prepareReviewCheckout(workspace: string, branch: string, headSha: string, runner: CommandRunner = runCommand): void {
  requireOk(git(workspace, ['fetch', 'origin', branch], runner), `git fetch origin ${branch}`);
  requireOk(git(workspace, ['reset', '--hard', `origin/${branch}`], runner), `git reset --hard origin/${branch}`);
  requireOk(git(workspace, ['clean', '-fd'], runner), 'git clean -fd');
  requireOk(git(workspace, ['checkout', '--detach', headSha], runner), `git checkout --detach ${headSha}`);

  const head = git(workspace, ['rev-parse', 'HEAD'], runner);
  requireOk(head, 'git rev-parse HEAD');
  const actual = head.stdout.trim();
  if (actual !== headSha) {
    throw new Error(`review checkout HEAD mismatch: ${actual} !== ${headSha}`);
  }
}

export function readMetaFile(workspace: string): SelfImproveMeta | null {
  const file = path.join(workspace, META_FILE);
  if (!fs.existsSync(file)) return null;
  return parseSelfImproveMeta(fs.readFileSync(file, 'utf8'));
}

export function removeMetaFile(workspace: string): void {
  fs.rmSync(path.join(workspace, META_FILE), { force: true });
}

export function commitAndPush(workspace: string, branch: string, meta: SelfImproveMeta, runner: CommandRunner = runCommand): void {
  removeMetaFile(workspace);
  requireOk(git(workspace, ['add', '-A'], runner), 'git add -A');

  const messageFile = writeTempFile('mugi-commit-', 'msg.txt', meta.commit_message);
  try {
    requireOk(git(workspace, ['commit', '-F', messageFile], runner), 'git commit');
  } finally {
    removeTempFile(messageFile);
  }

  requireOk(git(workspace, ['push', '-u', 'origin', branch], runner), `git push -u origin ${branch}`);
}

export function createPullRequest(
  repo: string,
  branch: string,
  meta: SelfImproveMeta,
  cwd: string,
  runner: CommandRunner = runCommand,
): PrInfo {
  const bodyFile = writeTempFile('mugi-pr-body-', 'body.md', meta.pr_body);
  let url: string;
  try {
    const result = runner(
      'gh',
      ['pr', 'create', '--repo', repo, '--base', 'main', '--head', branch, '--title', meta.title, '--body-file', bodyFile],
      { cwd },
    );
    requireOk(result, 'gh pr create');
    url = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  } finally {
    removeTempFile(bodyFile);
  }
  const number = parsePrNumberFromUrl(url);
  return getPullRequest(repo, number, runner);
}

function writeTempFile(prefix: string, name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
  return file;
}

function removeTempFile(file: string): void {
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}
