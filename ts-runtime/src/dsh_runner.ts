import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as config from './config.ts';
import * as thread_sessions from './thread_sessions.ts';
import { modelPatchContent } from './model_patch.ts';

export class AgentError extends Error {}

const LOG_RETENTION_COUNT = 100;
const LOG_RETENTION_DAYS = 14;

function readSessionId(): string | null {
  try {
    const value = fs.readFileSync(config.SESSION_FILE, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function writeSessionId(sessionId: string): void {
  config.ensureStateDirs();
  const tmp = `${config.SESSION_FILE}.tmp`;
  fs.writeFileSync(tmp, `${sessionId}\n`, 'utf8');
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, config.SESSION_FILE);
}

function rotateDebugLogs(): void {
  try {
    const logs = fs.readdirSync(config.LOG_DIR)
      .filter((name) => /^dsh-.*\.log$/.test(name))
      .map((name) => ({ path: path.join(config.LOG_DIR, name), mtime: fs.statSync(path.join(config.LOG_DIR, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 86400 * 1000;
    for (let i = 0; i < logs.length; i += 1) {
      if (i >= LOG_RETENTION_COUNT || logs[i].mtime < cutoff) {
        try { fs.unlinkSync(logs[i].path); } catch { /* advisory */ }
      }
    }
  } catch {
    // Advisory.
  }
}

function writeDebugLog(jobId: number | null, stdout: string, stderr: string): void {
  try {
    config.ensureStateDirs();
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const file = path.join(config.LOG_DIR, `dsh-${stamp}-${jobId ?? 'manual'}.log`);
    fs.writeFileSync(file, `=== stdout ===\n${stdout}\n=== stderr ===\n${stderr}`, 'utf8');
    fs.chmodSync(file, 0o600);
    rotateDebugLogs();
  } catch {
    // Advisory.
  }
}

function parseEvents(stdout: string): { sessionSeen: string | null; final: any; errorMessage: string | null; toolCalls: number } {
  let sessionSeen: string | null = null;
  let final: any = null;
  let errorMessage: string | null = null;
  let toolCalls = 0;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'session' && typeof event.sessionId === 'string' && event.sessionId) sessionSeen = event.sessionId;
    else if (event.type === 'final') final = event;
    else if (event.type === 'error' && typeof event.message === 'string' && event.message) errorMessage = event.message;
    else if (event.type === 'tool_call') toolCalls += 1;
  }
  return { sessionSeen, final, errorMessage, toolCalls };
}

function isMissingSession(outcome: any): boolean {
  const message = `${outcome.errorMessage || outcome.stderr || ''}`;
  return message.includes('session') && (message.includes('does not exist') || message.includes('unknown'));
}

/**
 * True when a failed DSH turn looks like a provider quota or rate-limit
 * failure. A failed turn that already executed tool calls is never eligible:
 * replaying it could duplicate Misskey writes or file edits.
 */
export function isLimitFailure(outcome: any): boolean {
  if (!outcome || outcome.timedOut) return false;
  const reason = outcome.final?.reason;
  const failed = outcome.returncode !== 0
    || !outcome.final
    || Boolean(reason && typeof reason === 'object' && reason.kind && reason.kind !== 'completed');
  if (!failed) return false;
  const error = reason && typeof reason === 'object' ? reason.error : null;
  const text = [
    error?.code,
    error?.status,
    error?.message,
    outcome.errorMessage,
    outcome.stderr,
  ].filter((value) => value !== undefined && value !== null && value !== '').map(String).join(' ');
  return /billing_error|usage cap|quota|rate[-_ ]?limit|\b402\b|\b429\b/i.test(text);
}

function createFallbackModelPatch(): string | null {
  if (!config.DSH_FALLBACK_PROVIDER || !config.DSH_FALLBACK_MODEL) return null;
  config.ensureStateDirs();
  const file = path.join(
    config.CACHE_DIR,
    `fallback-model-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`,
  );
  fs.writeFileSync(
    file,
    modelPatchContent(
      config.DSH_FALLBACK_PROVIDER,
      config.DSH_FALLBACK_MODEL,
      config.DSH_FALLBACK_REASONING_EFFORT,
    ),
    { mode: 0o600 },
  );
  return file;
}

export type InvokeOptions = {
  sessionId: string | null;
  jobId: number | null;
  workspace?: string;
  addDirs?: string[] | null;
  memoryDir?: string;
  maintenance?: boolean;
  timeout?: number;
  permissionMode?: string;
  patches?: string[];
  isolatedGithub?: boolean;
  isolatedGithubDir?: string;
};

export const DEFAULT_PERMISSION_MODE = 'workspace-write';

// Environment keys an isolated agent must not inherit: GitHub API credentials
// and the SSH agent socket would allow `gh`, `git push`, or `git fetch` over
// SSH to act on the repository the worker owns.
const ISOLATED_GITHUB_REMOVED_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK'];

/**
 * Create a fresh empty directory for `GH_CONFIG_DIR` so an isolated agent finds
 * no `gh` credentials. The directory lives under the state dir, holds no
 * secrets, and is removed by `invoke` after the child exits; a caller that
 * wants a specific location passes `isolatedGithubDir`.
 */
function createIsolatedGithubDir(): string {
  config.ensureStateDirs();
  const dir = fs.mkdtempSync(path.join(config.CACHE_DIR, 'gh-empty-'));
  try { fs.chmodSync(dir, 0o700); } catch { /* advisory */ }
  return dir;
}

function cleanupIsolatedGithubDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Advisory: a leftover empty directory holds no secrets.
  }
}

// Keys removed from the environment of a reviewer (read-only) agent. The
// reviewer receives the full PR diff in its prompt and must not be able to
// reach Misskey or any mugi secret through env vars; model API keys stay so
// the DSH can talk to its LLM provider.
const REVIEWER_REMOVED_KEYS = [
  'MISSKEY_TOKEN',
  'MISSKEY_MUGI_TOKEN',
  'MISSKEY_WEBHOOK_SECRET',
  'MUGI_WEBHOOK_SECRET',
  'MUGI_DSH_WEB_TOKEN',
  'MUGI_FIXED_REPLY_SECRET',
  'MUGI_FIXED_REPLY_SECRET',
];

/**
 * Return a copy of `env` with MISSKEY/MUGI secret variables removed. Model
 * provider API keys (FIREWORKS_API_KEY, ANTHROPIC_API_KEY, ...) are kept.
 */
export function applyReviewerEnv(env: Record<string, string>): Record<string, string> {
  const scrubbed: Record<string, string> = { ...env };
  for (const key of REVIEWER_REMOVED_KEYS) delete scrubbed[key];
  for (const key of Object.keys(scrubbed)) {
    if (/^MUGI_.*(TOKEN|SECRET|PASSWORD)/i.test(key)) delete scrubbed[key];
    if (/^MISSKEY_.*(TOKEN|SECRET|PASSWORD)/i.test(key)) delete scrubbed[key];
  }
  return scrubbed;
}

/**
 * Return a copy of `env` that cannot reach GitHub through `gh`, `git`, or SSH.
 *
 * `emptyDir` is used as `GH_CONFIG_DIR`, so it must be an absolute path to an
 * existing **empty** directory: a missing path would let `gh` create its own
 * config, and a directory that already holds `hosts.yml` would hand the agent
 * a usable token. Anything else is rejected instead of silently weakening the
 * isolation. `runAgent` passes a fresh `mkdtemp` directory by default.
 */
export function applyIsolatedGithubEnv(env: Record<string, string>, emptyDir: string): Record<string, string> {
  if (!path.isAbsolute(emptyDir)) {
    throw new AgentError(`isolated GitHub config dir must be an absolute path: ${emptyDir}`);
  }
  let entries: string[];
  try {
    if (!fs.statSync(emptyDir).isDirectory()) {
      throw new AgentError(`isolated GitHub config dir is not a directory: ${emptyDir}`);
    }
    entries = fs.readdirSync(emptyDir);
  } catch (error: any) {
    if (error instanceof AgentError) throw error;
    if (error?.code === 'ENOENT') {
      throw new AgentError(`isolated GitHub config dir does not exist: ${emptyDir}`);
    }
    throw new AgentError(`isolated GitHub config dir is not usable: ${emptyDir}: ${error?.message ?? error}`);
  }
  if (entries.length > 0) {
    throw new AgentError(`isolated GitHub config dir is not empty: ${emptyDir}`);
  }
  const isolated: Record<string, string> = { ...env };
  for (const key of ISOLATED_GITHUB_REMOVED_KEYS) delete isolated[key];
  isolated.GH_CONFIG_DIR = emptyDir;
  isolated.GIT_SSH_COMMAND = 'false';
  isolated.GIT_TERMINAL_PROMPT = '0';
  return isolated;
}

export function buildInvokeArgs(
  options: Pick<InvokeOptions, 'sessionId' | 'addDirs' | 'permissionMode' | 'patches'>,
): string[] {
  const cmd = [
    config.DSH_BIN,
    '--profile', config.DSH_PROFILE,
  ];
  // `--patch` is a dsh launcher flag: it must precede the profile's own app
  // arguments (`--permission-mode`, `--json`, the task positional).
  for (const patch of options.patches ?? []) cmd.push('--patch', patch);
  cmd.push(
    '--permission-mode', options.permissionMode ?? DEFAULT_PERMISSION_MODE,
    '--approval-policy', 'never',
    '--add-dir', config.CACHE_DIR,
  );
  const dirs = options.addDirs ?? [];
  for (const dir of dirs) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) cmd.push('--add-dir', dir);
  }
  cmd.push('--json');
  if (options.sessionId) cmd.push('--session-id', options.sessionId);
  cmd.push('-');
  return cmd;
}

function invoke(prompt: string, options: InvokeOptions): Promise<any> {
  config.ensureStateDirs();
  const workspace = options.workspace || config.MEMORY_DIR;
  const memoryDir = options.memoryDir || config.MEMORY_DIR;
  let env = { ...process.env } as Record<string, string>;
  env.DSH_HOME = config.DSH_HOME;
  env.XDG_CACHE_HOME = config.CACHE_DIR;
  env.BOT_USERNAME = config.BOT_USERNAME;
  env.MISSKEY_HOST = config.MISSKEY_HOST;
  env.MISSKEY_OWNER_ID = config.OWNER_ID;
  env.MISSKEY_OWNER_ACCOUNT = config.OWNER_ACCOUNT;
  env.MUGI_MEMORY_DIR = memoryDir;
  if (options.maintenance) env.MUGI_MAINTENANCE_MODE = '1';
  else delete env.MUGI_MAINTENANCE_MODE;
  if (options.permissionMode === 'read-only') env = applyReviewerEnv(env);
  if (options.isolatedGithub) {
    env = applyIsolatedGithubEnv(env, options.isolatedGithubDir ?? createIsolatedGithubDir());
  }

  const cmd = buildInvokeArgs(options);
  const createdGithubDir = options.isolatedGithub && !options.isolatedGithubDir ? env.GH_CONFIG_DIR : null;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeoutSeconds = options.timeout ?? config.DSH_TIMEOUT_SECONDS;
    const timer = timeoutSeconds > 0
      ? setTimeout(() => {
        timedOut = true;
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        try { child.stdin?.destroy(); } catch { /* ignore */ }
      }, timeoutSeconds * 1000)
      : null;
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      if (createdGithubDir) cleanupIsolatedGithubDir(createdGithubDir);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (createdGithubDir) cleanupIsolatedGithubDir(createdGithubDir);
      const parsed = parseEvents(stdout);
      resolve({
        returncode: code ?? -1,
        stdout,
        stderr,
        timedOut,
        sessionSeen: parsed.sessionSeen,
        final: parsed.final,
        errorMessage: parsed.errorMessage,
        toolCalls: parsed.toolCalls,
      });
    });
    child.stdin.end(prompt);
  });
}

export async function runAgent(
  prompt: string,
  options: {
    jobId?: number | null;
    dryRun?: boolean;
    sessionKey?: string | null;
    workspace?: string;
    addDirs?: string[] | null;
    memoryDir?: string;
    maintenance?: boolean;
    fresh?: boolean;
    timeout?: number;
    permissionMode?: string;
    patches?: string[];
    isolatedGithub?: boolean;
    isolatedGithubDir?: string;
  } = {},
): Promise<any> {
  const dryRun = options.dryRun ?? config.DRY_RUN;
  if (dryRun) {
    return { dry_run: true, session_id: null, session_key: options.sessionKey ?? null, reason: { kind: 'dry-run' }, duration_ms: 0, prompt_chars: prompt.length };
  }
  let sessionId: string | null = null;
  if (!options.fresh) {
    if (config.SESSION_MODE === 'persistent') sessionId = readSessionId();
    else if (config.SESSION_MODE === 'thread' && options.sessionKey) sessionId = thread_sessions.get(options.sessionKey);
  }
  const usedThreadSession = Boolean(sessionId && config.SESSION_MODE === 'thread' && options.sessionKey);
  const started = Date.now();
  // An isolated invocation must not reuse an isolation directory from a previous
  // attempt: a retry starts from a fresh empty `GH_CONFIG_DIR`.
  let isolatedGithubDir = options.isolatedGithubDir;
  let outcome = await invoke(prompt, {
    sessionId,
    jobId: options.jobId ?? null,
    workspace: options.workspace,
    addDirs: options.addDirs,
    memoryDir: options.memoryDir,
    maintenance: options.maintenance,
    timeout: options.timeout,
    permissionMode: options.permissionMode,
    patches: options.patches,
    isolatedGithub: options.isolatedGithub,
    isolatedGithubDir,
  });
  if (usedThreadSession && isMissingSession(outcome)) {
    thread_sessions.forget(options.sessionKey!);
    sessionId = null;
    if (options.isolatedGithub && !options.isolatedGithubDir) isolatedGithubDir = createIsolatedGithubDir();
    outcome = await invoke(prompt, {
      sessionId: null,
      jobId: options.jobId ?? null,
      workspace: options.workspace,
      addDirs: options.addDirs,
      memoryDir: options.memoryDir,
      maintenance: options.maintenance,
      timeout: options.timeout,
      permissionMode: options.permissionMode,
      patches: options.patches,
      isolatedGithub: options.isolatedGithub,
      isolatedGithubDir,
    });
  }
  if (isLimitFailure(outcome) && (outcome.toolCalls ?? 0) === 0) {
    const fallbackPatch = createFallbackModelPatch();
    if (fallbackPatch) {
      try {
        // Replay on the fallback model in a fresh session. A failed primary
        // session may hold a partial failed turn; replaying its prompt into it
        // could duplicate content. The thread mapping is updated to the new
        // session after a successful fallback below.
        sessionId = null;
        outcome = await invoke(prompt, {
          sessionId,
          jobId: options.jobId ?? null,
          workspace: options.workspace,
          addDirs: options.addDirs,
          memoryDir: options.memoryDir,
          maintenance: options.maintenance,
          timeout: options.timeout,
          permissionMode: options.permissionMode,
          patches: [...(options.patches ?? []), fallbackPatch],
          isolatedGithub: options.isolatedGithub,
          isolatedGithubDir: options.isolatedGithubDir,
        });
      } finally {
        try { fs.rmSync(fallbackPatch, { force: true }); } catch { /* advisory */ }
      }
    }
  }
  const durationMs = Date.now() - started;
  if (outcome.sessionSeen && config.SESSION_MODE === 'persistent' && !sessionId && !options.fresh) writeSessionId(outcome.sessionSeen);
  if (outcome.timedOut) {
    writeDebugLog(options.jobId ?? null, outcome.stdout, outcome.stderr);
    throw new AgentError('dsh timed out');
  }
  if (outcome.returncode !== 0 || !outcome.final) {
    writeDebugLog(options.jobId ?? null, outcome.stdout, outcome.stderr);
    const reason = outcome.final?.reason;
    throw new AgentError(`dsh failed rc=${outcome.returncode} reason=${reason?.kind}`);
  }
  const reason = outcome.final.reason || {};
  if (reason && typeof reason === 'object' && reason.kind && reason.kind !== 'completed') {
    writeDebugLog(options.jobId ?? null, outcome.stdout, outcome.stderr);
    throw new AgentError(`dsh turn ended with ${reason.kind}`);
  }
  if (outcome.sessionSeen && config.SESSION_MODE === 'thread' && options.sessionKey && !options.fresh) {
    thread_sessions.remember(options.sessionKey, outcome.sessionSeen);
  }
  return {
    dry_run: false,
    session_id: outcome.sessionSeen || sessionId,
    session_key: options.sessionKey ?? null,
    reason,
    text: outcome.final.text,
    duration_ms: durationMs,
    prompt_chars: prompt.length,
  };
}

// Test hooks for the isolated GitHub directory helpers.
export const createIsolatedGithubDirForTest = createIsolatedGithubDir;
export { cleanupIsolatedGithubDir as cleanupIsolatedGithubDirForTest };
