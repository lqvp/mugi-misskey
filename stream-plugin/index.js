/**
 * mugi stream plugin — receive Misskey notifications from the long-lived DSH
 * Web host and enqueue them into the existing mugi runtime queue.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createStatusWriter, createStream } from './lib/stream.js';

export const name = 'mugi-stream-plugin';

const DEFAULT_RUNTIME_DIR = process.env.MUGI_RUNTIME_DIR
  ?? path.join(process.env.HOME ?? '/home/m', 'mugi', 'runtime');
const DEFAULT_PYTHON = process.env.MUGI_PYTHON ?? '/usr/bin/python3';
const DEFAULT_STATE_DIR = process.env.MUGI_STATE_DIR
  ?? path.join(process.env.HOME ?? '/home/m', '.local/state/mugi');
const DEFAULT_STATUS_PATH = process.env.MUGI_STREAM_STATUS_PATH
  ?? path.join(DEFAULT_STATE_DIR, 'stream_status.json');
const TS_CLI = process.env.MUGI_RUNTIME_TS_CLI
  ?? path.join(process.env.HOME ?? '/home/m', 'mugi', 'runtime-ts', 'src', 'cli.ts');

function useTsRuntime(options = {}) {
  if (options.useTs !== undefined) return options.useTs;
  if (process.env.MUGI_RUNTIME_IMPL === 'ts') return true;
  if (process.env.MUGI_RUNTIME_IMPL === 'python') return false;
  return fs.existsSync(TS_CLI);
}

export function enqueueViaCli(payload, options = {}) {
  const useTs = useTsRuntime(options);
  const runtimeDir = options.runtimeDir
    ?? (useTs ? path.dirname(path.dirname(TS_CLI)) : DEFAULT_RUNTIME_DIR);
  const python = options.python ?? DEFAULT_PYTHON;
  const timeoutMs = options.timeoutMs ?? 30000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(
      useTs ? process.execPath : python,
      useTs ? [TS_CLI, 'enqueue-event'] : ['-m', 'mugi_runtime.cli', 'enqueue-event'],
      {
        cwd: runtimeDir,
        env: { ...process.env, PYTHONPATH: runtimeDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // The process may already be gone.
      }
      finish(reject, new Error('enqueue-event timed out'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr ? `: ${String(stderr).trim()}` : '';
        finish(reject, new Error(`enqueue-event exited with ${code}${detail}`));
        return;
      }
      try {
        finish(resolve, JSON.parse(stdout.trim() || '{}'));
      } catch (error) {
        finish(reject, new Error(`enqueue-event returned invalid JSON: ${error.message}`));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export function runCliCommand(command, options = {}) {
  const useTs = useTsRuntime(options);
  const runtimeDir = options.runtimeDir
    ?? (useTs ? path.dirname(path.dirname(TS_CLI)) : DEFAULT_RUNTIME_DIR);
  const python = options.python ?? DEFAULT_PYTHON;
  const timeoutMs = options.timeoutMs ?? 30000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(
      useTs ? process.execPath : python,
      useTs ? [TS_CLI, command] : ['-m', 'mugi_runtime.cli', command],
      {
        cwd: runtimeDir,
        env: { ...process.env, PYTHONPATH: runtimeDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // The process may already be gone.
      }
      finish(reject, new Error(`${command} timed out`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr ? `: ${String(stderr).trim()}` : '';
        finish(reject, new Error(`${command} exited with ${code}${detail}`));
        return;
      }
      finish(resolve, stdout.trim());
    });
  });
}

export function createStreamPlugin(ctx, options = {}) {
  const logger = options.logger ?? ctx.logger ?? console;
  const useTs = useTsRuntime(options);
  const runtimeDir = options.runtimeDir
    ?? (useTs ? path.dirname(path.dirname(TS_CLI)) : DEFAULT_RUNTIME_DIR);
  const python = options.python ?? DEFAULT_PYTHON;
  const host = options.host ?? process.env.MISSKEY_HOST;
  const token = options.token ?? process.env.MISSKEY_TOKEN;
  const status = options.status ?? createStatusWriter({
    path: options.statusPath ?? DEFAULT_STATUS_PATH,
    intervalMs: options.statusIntervalMs ?? 30000,
  });
  const enqueue = options.enqueue ?? ((payload) => enqueueViaCli(payload, {
    runtimeDir,
    python,
    useTs,
    timeoutMs: options.enqueueTimeoutMs,
  }));
  const notifyCatchup = options.notifyCatchup ?? (() => runCliCommand('notify-catchup', {
    runtimeDir,
    python,
    useTs,
    timeoutMs: options.catchupTimeoutMs,
  }));
  const stream = options.stream ?? createStream({
    host,
    token,
    enqueue,
    logger,
    onStatus: (update) => status.onStatus(update),
    onOpen: options.onOpen ?? (() => {
      Promise.resolve()
        .then(() => notifyCatchup())
        .then((output) => {
          logger.info?.(`mugi-stream: notify catch-up finished${output ? `: ${output}` : ''}`);
        })
        .catch((error) => {
          logger.warn?.(`mugi-stream: notify catch-up failed: ${error?.message ?? error}`);
        });
    }),
    ...(options.streamOptions ?? {}),
  });
  return {
    stream,
    status,
    start() {
      status.start();
      stream.start();
    },
    stop() {
      stream.stop();
      status.stop();
    },
  };
}

export function apply(ctx, config = {}) {
  const live = typeof config?.get === 'function' ? config.get() : (config ?? {});
  if (live.enabled === false) {
    console.log('mugi-stream: disabled');
    return;
  }
  const plugin = createStreamPlugin(ctx, live);
  console.log('mugi-stream: plugin loaded');
  return ctx.effect(() => {
    plugin.start();
    return () => plugin.stop();
  });
}
