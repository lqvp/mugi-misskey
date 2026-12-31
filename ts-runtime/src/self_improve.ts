import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as config from './config.ts';
import * as deploy from './deploy.ts';
import * as dsh_runner from './dsh_runner.ts';
import * as pr_pipeline from './pr_pipeline.ts';
import { modelPatchContent } from './model_patch.ts';
import { runCommand } from './command.ts';
import type { CommandResult, CommandRunner } from './command.ts';
import { getPullRequest } from './pr_pipeline.ts';
import type { ChangedFile, PrCheck, PrInfo, ReviewVerdict } from './pr_pipeline.ts';
import type { JobStore } from './store.ts';

export const META_FILE = '.mugi-self-improve.json';

export function reviewModelPatchContent(provider: string, model: string, reasoningEffort = ''): string {
  return modelPatchContent(provider, model, reasoningEffort);
}

function createReviewModelPatch(): string | null {
  const provider = process.env.MUGI_SELF_IMPROVE_REVIEW_PROVIDER || '';
  const model = process.env.MUGI_SELF_IMPROVE_REVIEW_MODEL || '';
  if (!provider || !model) return null;
  config.ensureStateDirs();
  const file = path.join(
    config.CACHE_DIR,
    `review-model-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`,
  );
  const effort = process.env.MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT || '';
  fs.writeFileSync(file, modelPatchContent(provider, model, effort), { mode: 0o600 });
  return file;
}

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

/**
 * List the files the agent changed in the worktree, ignoring the metadata file
 * it writes for the runtime. `git status --porcelain` is used instead of a
 * diff against a base commit because the agent may add, delete, or rename
 * files and may not have committed anything.
 */
export function listChangedFiles(workspace: string, runner: CommandRunner = runCommand): string[] {
  const result = git(workspace, ['status', '--porcelain'], runner);
  requireOk(result, 'git status --porcelain');
  const files: string[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    let entry = line.slice(3).trim();
    if (entry.includes(' -> ')) entry = entry.slice(entry.lastIndexOf(' -> ') + 4).trim();
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    if (!entry || entry === META_FILE) continue;
    files.push(entry);
  }
  return files;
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

// --- orchestration ---

export type ReviewRunner = (prompt: string, options: any) => Promise<any>;

export type DeployDeps = {
  prepareDeploy: (
    opts: { jobId: number; reportPath: string; mergeCommit: string },
    paths?: deploy.DeployPaths,
    runner?: CommandRunner,
    extra?: { pendingFile?: string; now?: () => number; backupKeep?: number },
  ) => { backupDir: string; previousCommit: string };
  writePending: (pending: deploy.DeployPending, file?: string) => void;
  appendReport: (file: string, section: string) => void;
  readPending: (file?: string) => deploy.DeployPending | null;
};

export type FinalizeOptions = {
  job: any;
  result: any;
  context: any;
  reportPath: string | null;
  jobStore: JobStore;
  runner?: CommandRunner;
  runReview?: ReviewRunner;
  deploy?: DeployDeps;
  sleep?: (ms: number) => Promise<void>;
  autoMerge?: boolean;
  repo?: string;
  requiredChecks?: string[];
  ciTimeoutSeconds?: number;
};

export type FinalizeOutcome = {
  status: 'done' | 'failed';
  error?: string;
  restartRequested?: boolean;
};

export type GuardrailConfig = {
  protectedPatterns: string[];
  secretPatterns: string[];
  maxFiles: number;
  maxLines: number;
};

export function selfImproveGuardrails(): GuardrailConfig {
  return {
    protectedPatterns: config.SELF_IMPROVE_PROTECTED_PATTERNS,
    secretPatterns: config.SELF_IMPROVE_SECRET_PATTERNS,
    maxFiles: config.SELF_IMPROVE_MAX_FILES,
    maxLines: config.SELF_IMPROVE_MAX_LINES,
  };
}

export type FinishOptions = {
  runner?: CommandRunner;
  workspace?: string;
  runReview?: ReviewRunner;
  deploy?: DeployDeps;
  sleep?: (ms: number) => Promise<void>;
  autoMerge?: boolean;
  repo?: string;
  requiredChecks?: string[];
  reportPath?: string | null;
  ciTimeoutSeconds?: number;
};

export type PipelineResult = { merged: boolean; restartRequested: boolean; failed: boolean; error?: string };

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Deploy functions and the reviewer DSH come from their modules directly; the
// `deploy`/`runReview` options exist only so tests can inject fakes.
export function resolveDeployDeps(deps?: DeployDeps): DeployDeps {
  return deps ?? {
    prepareDeploy: deploy.prepareDeploy,
    writePending: deploy.writePending,
    appendReport: deploy.appendReport,
    readPending: deploy.readPending,
  };
}

function appendSection(reportPath: string | null, deps: DeployDeps, title: string, lines: string[]): void {
  if (!reportPath) return;
  try {
    deps.appendReport(reportPath, `\n## ${title}\n\n${lines.join('\n')}\n`);
  } catch (error: any) {
    console.error(`could not append ${title} to ${reportPath}: ${error?.message ?? error}`);
  }
}

function summarizeChecks(checks: PrCheck[]): string[] {
  if (!checks.length) return ['- no checks reported'];
  return checks.map((check) => `- ${check.name}: ${check.state} (${check.bucket})`);
}

function guardrailLines(files: ChangedFile[]): string[] {
  return [
    `- files: ${files.length}`,
    `- lines: ${files.reduce((sum, file) => sum + file.additions + file.deletions, 0)}`,
    ...files.map((file) => `- ${file.path} (+${file.additions}/-${file.deletions})`),
  ];
}

function reviewComment(verdict: ReviewVerdict | null, approved: boolean): string {
  const lines = ['## Automated self-review', ''];
  if (!verdict) {
    // Never post raw reviewer output: it may contain host data or text that
    // was not meant for a public PR. A generic notice is enough.
    lines.push('Verdict: **unparsable** (fail closed, not merged).');
    return lines.join('\n');
  }
  lines.push(`Verdict: **${verdict.verdict}**${approved ? '' : ' (not merged)'}`, '', verdict.summary);
  if (verdict.findings.length) {
    lines.push('', 'Findings:');
    for (const finding of verdict.findings) {
      lines.push(`- ${finding.severity}: ${finding.file}:${finding.line} ${finding.comment}`);
    }
  }
  return lines.join('\n');
}

/**
 * Guardrail pre-check on the local worktree, before anything is committed or
 * pushed. Only path patterns and the file count are checked here: the
 * authoritative file/line limits run against the created PR.
 */
export function checkLocalGuardrailsWith(files: string[], guardrails: GuardrailConfig): string[] {
  const errors: string[] = [];
  if (files.length === 0) errors.push('no files changed');
  if (files.length > guardrails.maxFiles) errors.push(`too many files changed: ${files.length} > ${guardrails.maxFiles}`);
  for (const file of files) {
    errors.push(...pr_pipeline.validateChangedFiles([{ path: file, additions: 0, deletions: 0 }], {
      protectedPatterns: guardrails.protectedPatterns,
      secretPatterns: guardrails.secretPatterns,
      maxFiles: Number.MAX_SAFE_INTEGER,
      maxLines: Number.MAX_SAFE_INTEGER,
    }));
  }
  return errors;
}

export function checkLocalGuardrails(files: string[], maxFiles: number = config.SELF_IMPROVE_MAX_FILES): string[] {
  return checkLocalGuardrailsWith(files, { ...selfImproveGuardrails(), maxFiles });
}

/**
 * Diff of the PR as GitHub computes it (base...head), so the reviewer sees
 * exactly what would be merged. Falls back to the local two-dot diff when the
 * merge base is not reachable in the worktree.
 */
function reviewDiff(repo: string, pr: PrInfo, workspace: string, runner: CommandRunner): string {
  const ghResult = runner('gh', ['pr', 'diff', String(pr.number), '--repo', repo]);
  if (ghResult.status === 0 && ghResult.stdout.trim()) return ghResult.stdout;
  const local = git(workspace, ['diff', `${pr.baseRefOid}...${pr.headRefOid}`], runner);
  requireOk(local, 'git diff for review');
  return local.stdout;
}

/**
 * Best-effort removal of the merged head branch. The branch is not required
 * for the deploy, so a failure is reported and ignored.
 */
function deleteRemoteBranch(branch: string, workspace: string, runner: CommandRunner): string | null {
  const result = runner('git', ['-C', workspace, 'push', 'origin', '--delete', branch]);
  return result.status === 0 ? null : (result.stderr || result.stdout).trim();
}

export type PipelineOptions = {
  repo: string;
  pr: PrInfo;
  jobId: number;
  workspace: string;
  reportPath: string | null;
  // Path stored in the pending state. It equals `reportPath` when the worker
  // wrote a report, and the default report location otherwise.
  deployReportPath: string;
  runner: CommandRunner;
  runReview: ReviewRunner;
  deployDeps: DeployDeps;
  sleep: (ms: number) => Promise<void>;
  autoMerge: boolean;
  requiredChecks: string[];
  ciTimeoutSeconds: number;
  guardrails?: GuardrailConfig;
  allowedHead?: (branch: string) => boolean;
  deployAfterMerge?: boolean;
  deleteBranch?: boolean;
  requireMergeable?: boolean;
  reviewTimeoutSeconds?: number;
  reviewPatch?: string;
  reviewMemoryDir?: string;
};

export async function runPullRequestPipeline(opts: PipelineOptions): Promise<PipelineResult> {
  const { repo, workspace, reportPath, runner, runReview, deployDeps, sleep } = opts;
  const expected = { head: opts.pr.headRefOid, base: opts.pr.baseRefOid };
  const guardrails = opts.guardrails ?? selfImproveGuardrails();
  const allowedHead = opts.allowedHead ?? pr_pipeline.isAllowedSelfImproveBranch;
  const deployAfterMerge = opts.deployAfterMerge ?? true;
  const deleteBranch = opts.deleteBranch ?? true;
  const requireMergeable = opts.requireMergeable ?? false;
  const reviewTimeoutSeconds = opts.reviewTimeoutSeconds ?? config.SELF_IMPROVE_REVIEW_TIMEOUT_SECONDS;
  const reviewPatch = opts.reviewPatch ?? config.SELF_IMPROVE_REVIEW_PATCH;
  const reviewMemoryDir = opts.reviewMemoryDir ?? config.MEMORY_DIR;

  // Files are available on the PR as soon as it is created: check the
  // guardrails first so a protected/secret path fails fast instead of waiting
  // for the full CI timeout.
  const earlyErrors = [
    ...pr_pipeline.validateChangedFiles(opts.pr.files, {
      protectedPatterns: guardrails.protectedPatterns,
      secretPatterns: guardrails.secretPatterns,
      maxFiles: guardrails.maxFiles,
      maxLines: guardrails.maxLines,
    }),
  ];
  if (earlyErrors.length) {
    appendSection(reportPath, deployDeps, 'Guardrails', [
      ...guardrailLines(opts.pr.files),
      ...earlyErrors.map((error) => `- error: ${error}`),
    ]);
    appendSection(reportPath, deployDeps, 'Guardrails failed', [
      '- PR left open for owner review',
      ...earlyErrors.map((error) => `- ${error}`),
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `guardrails failed: ${earlyErrors.join('; ')}` };
  }

  // `mergeable` is UNKNOWN on a freshly created PR, so CI runs first: the wait
  // re-reads the PR on every poll and pins head and base to the reviewed commit.
  let finalPr: PrInfo;
  let checks: PrCheck[];
  try {
    const state = await pr_pipeline.waitForChecks(
      () => ({
        pr: getPullRequest(repo, opts.pr.number, runner),
        checks: pr_pipeline.listChecks(repo, opts.pr.number, runner),
      }),
      {
        requiredChecks: opts.requiredChecks,
        expectedHead: expected.head,
        expectedBase: expected.base,
        timeoutSeconds: opts.ciTimeoutSeconds,
        intervalSeconds: config.SELF_IMPROVE_CI_POLL_SECONDS,
        sleep,
        requireMergeable,
      },
    );
    finalPr = state.pr;
    checks = state.checks;
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'CI checks', [
      `- pr: ${opts.pr.url}`,
      `- error: ${error?.message ?? error}`,
      '- PR left open for owner review',
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `CI checks did not pass: ${error?.message ?? error}` };
  }

  appendSection(reportPath, deployDeps, 'CI checks', [
    `- pr: ${finalPr.url}`,
    `- head: ${finalPr.headRefOid}`,
    `- base: ${finalPr.baseRefOid}`,
    ...summarizeChecks(checks),
  ]);

  const guardrailErrors = [
    ...pr_pipeline.validatePrInfo(finalPr, { baseBranch: 'main', allowedHead }),
    ...pr_pipeline.validateChangedFiles(finalPr.files, {
      protectedPatterns: guardrails.protectedPatterns,
      secretPatterns: guardrails.secretPatterns,
      maxFiles: guardrails.maxFiles,
      maxLines: guardrails.maxLines,
    }),
  ];
  appendSection(reportPath, deployDeps, 'Guardrails', [
    ...guardrailLines(finalPr.files),
    ...(guardrailErrors.length ? guardrailErrors.map((error) => `- error: ${error}`) : ['- passed']),
  ]);
  if (guardrailErrors.length) {
    appendSection(reportPath, deployDeps, 'Guardrails failed', [
      '- PR left open for owner review',
      ...guardrailErrors.map((error) => `- ${error}`),
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `guardrails failed: ${guardrailErrors.join('; ')}` };
  }
  if (!opts.autoMerge) {
    appendSection(reportPath, deployDeps, 'Auto merge disabled', ['- PR left open for owner review']);
    return { merged: false, restartRequested: false, failed: false };
  }

  // Review the exact commit that will be merged. The checkout and the diff
  // fetch are part of the review step: any failure is reported as a review
  // failure and leaves the PR open for the owner.
  try {
    prepareReviewCheckout(workspace, finalPr.headRefName, finalPr.headRefOid, runner);
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Review', [
      `- failed: review checkout failed: ${error?.message ?? error}`,
      '- PR left open for owner review',
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `review checkout failed: ${error?.message ?? error}` };
  }

  let reviewPrompt: string;
  try {
    reviewPrompt = pr_pipeline.buildReviewPrompt({
      pr: finalPr,
      diff: reviewDiff(repo, finalPr, workspace, runner),
      files: finalPr.files,
      checks,
      guardrailErrors,
    });
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Review', [
      `- failed: review diff failed: ${error?.message ?? error}`,
      '- PR left open for owner review',
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `review diff failed: ${error?.message ?? error}` };
  }

  let reviewText = '';
  let modelPatch: string | null = null;
  try {
    modelPatch = createReviewModelPatch();
    const patches = modelPatch
      ? [reviewPatch, modelPatch]
      : [reviewPatch];
    const reviewResult = await runReview(reviewPrompt, {
      jobId: null,
      dryRun: false,
      workspace,
      addDirs: [],
      memoryDir: reviewMemoryDir,
      maintenance: true,
      fresh: true,
      timeout: reviewTimeoutSeconds,
      permissionMode: 'read-only',
      patches,
      isolatedGithub: true,
    });
    reviewText = String(reviewResult?.text ?? '');
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Review', [
      `- failed: ${error?.message ?? error}`,
      '- PR left open for owner review',
    ]);
    return { merged: false, restartRequested: false, failed: false, error: `review failed: ${error?.message ?? error}` };
  } finally {
    if (modelPatch) {
      try { fs.rmSync(modelPatch, { force: true }); } catch { /* advisory */ }
    }
  }

  const verdict = pr_pipeline.parseReviewVerdict(reviewText);
  const approved = verdict !== null
    && verdict.verdict === 'approve'
    && !pr_pipeline.hasBlockingFindings(verdict);
  appendSection(reportPath, deployDeps, 'Review', [
    `- verdict: ${verdict ? verdict.verdict : 'unparsable'}`,
    `- summary: ${verdict ? verdict.summary : reviewText.slice(0, 500)}`,
    ...(verdict?.findings ?? []).map((f) => `- ${f.severity}: ${f.file}:${f.line} ${f.comment}`),
  ]);
  // The PR author and the reviewer share one account, so the verdict is
  // recorded as a comment instead of a GitHub review. A comment failure never
  // changes the merge decision; it is reported instead.
  try {
    pr_pipeline.commentOnPullRequest(repo, finalPr.number, reviewComment(verdict, approved), runner);
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Review comment', [`- failed: ${error?.message ?? error}`]);
  }
  if (!approved) {
    appendSection(reportPath, deployDeps, 'Merge skipped', ['- review did not approve; PR left open for owner review']);
    return { merged: false, restartRequested: false, failed: false, error: 'review did not approve; PR left open for owner review' };
  }

  let merged: PrInfo;
  try {
    merged = pr_pipeline.mergePullRequest(repo, finalPr.number, expected, runner);
  } catch (error: any) {
    // Distinguish a merged PR (possibly with a moved head or no merge commit)
    // from one that is still open: the report must state what actually happened.
    let stateLine = '- PR left open for owner review';
    let failed: boolean;
    if (error instanceof pr_pipeline.MergeNotCompletedError && /MERGED/.test(error.message)) {
      stateLine = '- PR is MERGED (not deployed); owner must check the merge commit and deploy manually';
      failed = true;
    } else {
      failed = false;
    }
    appendSection(reportPath, deployDeps, 'Merge failed', [
      `- pr: ${finalPr.url}`,
      `- error: ${error?.message ?? error}`,
      stateLine,
    ]);
    return { merged: false, restartRequested: false, failed, error: `merge failed: ${error?.message ?? error}` };
  }
  const mergeCommit = merged.mergeCommit?.oid ?? '';
  appendSection(reportPath, deployDeps, 'Merge', [
    `- pr: ${merged.url}`,
    `- merge commit: ${mergeCommit}`,
  ]);
  if (!mergeCommit) {
    return { merged: true, restartRequested: false, failed: true, error: 'merge did not produce a merge commit' };
  }
  // The report is advisory: a missing path must not block the deploy. The
  // pending state still needs a path the deploy-verify unit can append to, so
  // the caller supplies the fallback report location.
  const deployReportPath = opts.deployReportPath;

  if (deleteBranch) {
    const deleteError = deleteRemoteBranch(finalPr.headRefName, workspace, runner);
    if (deleteError) {
      appendSection(reportPath, deployDeps, 'Branch cleanup', [
        `- branch: ${finalPr.headRefName}`,
        `- error: ${deleteError}`,
      ]);
    }
  }
  if (!deployAfterMerge) {
    appendSection(reportPath, deployDeps, 'Deploy skipped', [
      '- no deploy is configured for this repository',
    ]);
    return { merged: true, restartRequested: false, failed: false };
  }

  let prepared: { backupDir: string; previousCommit: string };
  try {
    prepared = deployDeps.prepareDeploy({ jobId: opts.jobId, reportPath: deployReportPath, mergeCommit });
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Deploy preparation failed', [
      `- merge commit: ${mergeCommit}`,
      `- error: ${error?.message ?? error}`,
    ]);
    return { merged: true, restartRequested: false, failed: true, error: `deploy preparation failed: ${error?.message ?? error}` };
  }
  deployDeps.writePending({
    jobId: opts.jobId,
    reportPath: deployReportPath,
    backupDir: prepared.backupDir,
    previousCommit: prepared.previousCommit,
    mergeCommit,
    services: [...config.DEPLOY_SERVICES],
    createdAt: Date.now(),
    attempts: 1,
  });
  appendSection(reportPath, deployDeps, 'Deploy pending', [
    `- merge commit: ${mergeCommit}`,
    `- previous commit: ${prepared.previousCommit}`,
    `- backup: ${prepared.backupDir}`,
    `- services: ${config.DEPLOY_SERVICES.join(', ')}`,
    '- health and rollback are handled by the deploy-verify unit',
  ]);
  return { merged: true, restartRequested: true, failed: false };
}

/**
 * Post-agent pipeline for a `self-improve` job: validate the metadata, commit,
 * push, open the PR, then (optionally) wait for CI, review, merge, and prepare
 * the deploy. Never touches the job row: the worker marks it done or failed.
 */
export async function finalizeSelfImprove(opts: FinalizeOptions): Promise<FinalizeOutcome> {
  const runner = opts.runner ?? runCommand;
  const deployDeps = resolveDeployDeps(opts.deploy);
  const autoMerge = opts.autoMerge ?? config.SELF_IMPROVE_AUTO_MERGE;
  const repo = opts.repo ?? config.SELF_IMPROVE_REPO;
  const workspace: string = opts.context?.workspace ?? config.SELF_IMPROVE_WORKSPACE;
  const branch: string = opts.context?.branch ?? '';
  const reportPath = opts.reportPath ?? null;
  const jobId = opts.job?.id ?? 0;
  const deployReportPath = reportPath ?? path.join(config.REPORT_DIR, `self-improve-${jobId}.md`);
  if (!reportPath) {
    console.error(`self-improve report was not written for job ${jobId}; deploy verification will write to ${deployReportPath}`);
  }

  const changed = listChangedFiles(workspace, runner);
  if (changed.length === 0) {
    appendSection(reportPath, deployDeps, 'No changes', [
      '- the agent made no changes; no commit, branch, or PR was created',
    ]);
    return { status: 'done' };
  }

  let meta: SelfImproveMeta | null;
  try {
    meta = readMetaFile(workspace);
  } catch (error: any) {
    return { status: 'failed', error: `self-improve metadata is invalid: ${error?.message ?? error}` };
  }
  if (!meta) {
    return { status: 'failed', error: `self-improve metadata file is missing: ${path.join(workspace, META_FILE)}` };
  }

  const localErrors = checkLocalGuardrails(changed);
  if (localErrors.length) {
    appendSection(reportPath, deployDeps, 'Guardrails', [
      ...changed.map((file) => `- ${file}`),
      ...localErrors.map((error) => `- error: ${error}`),
    ]);
    return { status: 'failed', error: `guardrails failed: ${localErrors.join('; ')}` };
  }

  let pr: PrInfo;
  try {
    commitAndPush(workspace, branch, meta, runner);
    pr = createPullRequest(repo, branch, meta, workspace, runner);
  } catch (error: any) {
    return { status: 'failed', error: `commit/push/PR failed: ${error?.message ?? error}` };
  }
  appendSection(reportPath, deployDeps, 'Pull request', [
    `- pr: ${pr.url}`,
    `- branch: ${pr.headRefName}`,
    `- head: ${pr.headRefOid}`,
    `- base: ${pr.baseRefOid}`,
    `- tests: ${meta.tests.join(' | ') || 'none reported'}`,
  ]);
  if (!autoMerge) {
    appendSection(reportPath, deployDeps, 'Auto merge disabled', ['- PR left open for owner review']);
    return { status: 'done' };
  }

  const result = await runPullRequestPipeline({
    repo,
    pr,
    jobId,
    workspace,
    reportPath,
    deployReportPath,
    runner,
    runReview: opts.runReview ?? dsh_runner.runAgent,
    deployDeps,
    sleep: opts.sleep ?? defaultSleep,
    autoMerge,
    requiredChecks: opts.requiredChecks ?? config.SELF_IMPROVE_REQUIRED_CHECKS,
    ciTimeoutSeconds: opts.ciTimeoutSeconds ?? config.SELF_IMPROVE_CI_TIMEOUT_SECONDS,
  });
  if (result.failed) return { status: 'failed', error: result.error };
  return { status: 'done', error: result.error, restartRequested: result.restartRequested || undefined };
}

/**
 * Manual `finish-pr` pipeline for a PR that already exists (for example the
 * legacy `chore/self-improve` branch). Nothing is committed or created; the
 * worktree is checked out at the PR head so the reviewer sees that commit.
 */
export async function processFinishJob(
  job: any,
  _jobStore: JobStore,
  deps: FinishOptions = {},
): Promise<{ restartRequested?: boolean }> {
  const prNumber = Number(job?.payload?.pr);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`finish-pr job has no valid PR number: ${JSON.stringify(job?.payload ?? null)}`);
  }
  const runner = deps.runner ?? runCommand;
  const workspace = deps.workspace ?? config.SELF_IMPROVE_WORKSPACE;
  const reportPath = deps.reportPath === undefined
    ? path.join(config.REPORT_DIR, `${job?.kind || 'self-improve-finish'}-${job?.id ?? 0}.md`)
    : deps.reportPath;
  const repo = deps.repo ?? config.SELF_IMPROVE_REPO;
  const deployReportPath = reportPath ?? path.join(config.REPORT_DIR, `${job?.kind || 'self-improve-finish'}-${job?.id ?? 0}.md`);

  const pr = getPullRequest(repo, prNumber, runner);
  const prErrors = pr_pipeline.validatePrInfo(pr, { baseBranch: 'main' })
    .filter((error) => !/not mergeable/i.test(error));
  if (prErrors.length) {
    throw new Error(`PR #${prNumber} cannot be finished: ${prErrors.join('; ')}`);
  }
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error(`self-improve workspace is missing: ${workspace}`);
  }
  try {
    prepareReviewCheckout(workspace, pr.headRefName, pr.headRefOid, runner);
  } catch (error: any) {
    throw new Error(`review checkout failed for PR #${prNumber}: ${error?.message ?? error}`);
  }

  const deployDeps = resolveDeployDeps(deps.deploy);
  let result: PipelineResult;
  try {
    result = await runPullRequestPipeline({
      repo,
      pr,
      jobId: job?.id ?? 0,
      workspace,
      reportPath,
      deployReportPath,
      runner,
      runReview: deps.runReview ?? dsh_runner.runAgent,
      deployDeps,
      sleep: deps.sleep ?? defaultSleep,
      autoMerge: deps.autoMerge ?? config.SELF_IMPROVE_AUTO_MERGE,
      requiredChecks: deps.requiredChecks ?? config.SELF_IMPROVE_REQUIRED_CHECKS,
      ciTimeoutSeconds: deps.ciTimeoutSeconds ?? config.SELF_IMPROVE_CI_TIMEOUT_SECONDS,
    });
  } catch (error: any) {
    appendSection(reportPath, deployDeps, 'Finish failed', [
      `- error: ${error?.message ?? error}`,
    ]);
    throw error;
  }
  if (result.failed) {
    appendSection(reportPath, deployDeps, 'Finish failed', [
      `- error: ${result.error ?? 'finish-pr pipeline failed'}`,
    ]);
    throw new Error(result.error ?? 'finish-pr pipeline failed');
  }
  return { restartRequested: result.restartRequested || undefined };
}
