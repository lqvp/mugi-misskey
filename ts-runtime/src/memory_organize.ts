import path from 'node:path';
import * as config from './config.ts';
import * as dsh_runner from './dsh_runner.ts';
import * as pr_pipeline from './pr_pipeline.ts';
import * as self_improve from './self_improve.ts';
import { runCommand } from './command.ts';
import type { CommandRunner } from './command.ts';
import type { PrInfo } from './pr_pipeline.ts';
import type { JobStore } from './store.ts';

export type MemoryOrganizeOptions = {
  job: any;
  result: any;
  context: any;
  reportPath: string | null;
  jobStore: JobStore;
  runner?: CommandRunner;
  runReview?: self_improve.ReviewRunner;
  deploy?: self_improve.DeployDeps;
  sleep?: (ms: number) => Promise<void>;
  autoMerge?: boolean;
  repo?: string;
  requiredChecks?: string[];
  ciTimeoutSeconds?: number;
};

export function memoryOrganizeGuardrails(): self_improve.GuardrailConfig {
  return {
    protectedPatterns: config.MEMORY_ORGANIZE_PROTECTED_PATTERNS,
    secretPatterns: config.MEMORY_ORGANIZE_SECRET_PATTERNS,
    maxFiles: config.MEMORY_ORGANIZE_MAX_FILES,
    maxLines: config.MEMORY_ORGANIZE_MAX_LINES,
  };
}

function git(workspace: string, args: string[], runner: CommandRunner) {
  return runner('git', ['-C', workspace, ...args]);
}

function appendSection(
  reportPath: string | null,
  deps: self_improve.DeployDeps,
  title: string,
  lines: string[],
): void {
  if (!reportPath) return;
  try {
    deps.appendReport(reportPath, `\n## ${title}\n\n${lines.join('\n')}\n`);
  } catch (error: any) {
    console.error(`could not append ${title} to ${reportPath}: ${error?.message ?? error}`);
  }
}

/**
 * The review checkout detaches HEAD. Put the persistent maintenance worktree
 * back on its branch so the next scheduled run starts from the expected state.
 */
function restoreBranch(workspace: string, branch: string, runner: CommandRunner): string | null {
  const current = git(workspace, ['branch', '--show-current'], runner);
  if (current.status === 0 && current.stdout.trim() === branch) return null;
  const switched = git(workspace, ['switch', branch], runner);
  if (switched.status !== 0) {
    return (switched.stderr || switched.stdout).trim() || `git switch ${branch} failed`;
  }
  return null;
}

/**
 * Post-agent pipeline for a `memory-organize` job. The agent has already
 * committed, pushed, and opened or updated the PR on the persistent branch.
 * The runtime validates that PR, waits for it to become mergeable, runs an
 * independent read-only review, and merges it when approved. The memory
 * repository has no deploy step, so nothing is restarted.
 */
export async function finalizeMemoryOrganize(
  opts: MemoryOrganizeOptions,
): Promise<self_improve.FinalizeOutcome> {
  const runner = opts.runner ?? runCommand;
  const deployDeps = opts.deploy ?? self_improve.resolveDeployDeps();
  const autoMerge = opts.autoMerge ?? config.MEMORY_ORGANIZE_AUTO_MERGE;
  const repo = opts.repo ?? config.MEMORY_ORGANIZE_REPO;
  const workspace: string = opts.context?.workspace ?? config.MEMORY_ORGANIZE_WORKSPACE;
  const branch: string = opts.context?.branch ?? '';
  const reportPath = opts.reportPath ?? null;
  const jobId = opts.job?.id ?? 0;
  const deployReportPath = reportPath ?? path.join(config.REPORT_DIR, `memory-organize-${jobId}.md`);

  if (branch !== config.MEMORY_ORGANIZE_BRANCH) {
    return {
      status: 'failed',
      error: `memory-organize workspace is on unexpected branch: ${branch || 'detached'}`,
    };
  }

  const status = git(workspace, ['status', '--porcelain'], runner);
  if (status.status !== 0) {
    return {
      status: 'failed',
      error: `git status failed: ${(status.stderr || status.stdout).trim() || `exited with ${status.status}`}`,
    };
  }
  if (status.stdout.trim()) {
    appendSection(reportPath, deployDeps, 'Uncommitted changes', [
      '- the worktree has uncommitted changes; no PR was processed',
      ...status.stdout.trim().split(/\r?\n/).slice(0, 20).map((line) => `- ${line}`),
    ]);
    return { status: 'failed', error: 'memory-organize worktree has uncommitted changes' };
  }

  let pr: PrInfo | null;
  try {
    pr = pr_pipeline.findOpenPullRequest(repo, branch, runner);
  } catch (error: any) {
    return { status: 'failed', error: `memory-organize PR lookup failed: ${error?.message ?? error}` };
  }
  if (!pr) {
    // The agent normally fetched origin/main already, but a no-op run may not
    // have. Refresh the base before deciding whether there is anything to do.
    const fetched = git(workspace, ['fetch', 'origin', 'main'], runner);
    if (fetched.status !== 0) {
      const detail = (fetched.stderr || fetched.stdout).trim() || `exited with ${fetched.status}`;
      appendSection(reportPath, deployDeps, 'Pull request', [
        `- git fetch origin main failed: ${detail}`,
      ]);
      return { status: 'failed', error: `git fetch origin main failed: ${detail}` };
    }
    const ahead = git(workspace, ['rev-list', '--count', 'origin/main..HEAD'], runner);
    if (ahead.status === 0 && ahead.stdout.trim() === '0') {
      appendSection(reportPath, deployDeps, 'No changes', [
        '- no changes were pushed; no PR was processed',
      ]);
      return { status: 'done' };
    }
    appendSection(reportPath, deployDeps, 'Pull request', [
      `- no open PR found for branch ${branch}`,
    ]);
    return { status: 'failed', error: `no open PR found for branch ${branch}` };
  }

  const nameStatus = git(workspace, ['diff', '--name-status', 'origin/main...HEAD'], runner);
  if (nameStatus.status !== 0) {
    const detail = (nameStatus.stderr || nameStatus.stdout).trim() || `exited with ${nameStatus.status}`;
    return { status: 'failed', error: `git diff --name-status failed: ${detail}` };
  }
  const deleted = nameStatus.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('D\t') || line.startsWith('D '))
    .map((line) => line.replace(/^D\s+/, ''))
    .filter(Boolean);
  if (deleted.length) {
    appendSection(reportPath, deployDeps, 'Deleted files', [
      '- memory-organize must not delete files; archive or move them instead',
      ...deleted.slice(0, 20).map((file) => `- ${file}`),
    ]);
    return { status: 'failed', error: `memory-organize PR deletes files: ${deleted.slice(0, 5).join(', ')}` };
  }

  appendSection(reportPath, deployDeps, 'Pull request', [
    `- pr: ${pr.url}`,
    `- branch: ${pr.headRefName}`,
    `- head: ${pr.headRefOid}`,
    `- base: ${pr.baseRefOid}`,
  ]);
  if (!autoMerge) {
    appendSection(reportPath, deployDeps, 'Auto merge disabled', ['- PR left open for owner review']);
    return { status: 'done' };
  }

  let result: self_improve.PipelineResult | null = null;
  let pipelineError: any = null;
  let restoreError: string | null = null;
  try {
    result = await self_improve.runPullRequestPipeline({
      repo,
      pr,
      jobId,
      workspace,
      reportPath,
      deployReportPath,
      runner,
      runReview: opts.runReview ?? dsh_runner.runAgent,
      deployDeps,
      sleep: opts.sleep ?? self_improve.defaultSleep,
      autoMerge,
      requiredChecks: opts.requiredChecks ?? config.MEMORY_ORGANIZE_REQUIRED_CHECKS,
      ciTimeoutSeconds: opts.ciTimeoutSeconds ?? config.MEMORY_ORGANIZE_CI_TIMEOUT_SECONDS,
      guardrails: memoryOrganizeGuardrails(),
      allowedHead: (name) => name === config.MEMORY_ORGANIZE_BRANCH,
      deployAfterMerge: false,
      deleteBranch: false,
      requireMergeable: true,
      reviewTimeoutSeconds: config.MEMORY_ORGANIZE_REVIEW_TIMEOUT_SECONDS,
      reviewMemoryDir: config.MEMORY_ORGANIZE_WORKSPACE,
    });
  } catch (error: any) {
    pipelineError = error;
  } finally {
    restoreError = restoreBranch(workspace, branch, runner);
  }

  if (restoreError) {
    appendSection(reportPath, deployDeps, 'Workspace restore', [`- error: ${restoreError}`]);
    return { status: 'failed', error: `memory-organize workspace restore failed: ${restoreError}` };
  }
  if (pipelineError) {
    appendSection(reportPath, deployDeps, 'Pipeline failed', [
      `- error: ${pipelineError?.message ?? pipelineError}`,
    ]);
    return { status: 'failed', error: `memory-organize pipeline failed: ${pipelineError?.message ?? pipelineError}` };
  }
  if (!result) {
    return { status: 'failed', error: 'memory-organize pipeline returned no result' };
  }
  if (result.failed) return { status: 'failed', error: result.error };
  return { status: 'done', error: result.error };
}
