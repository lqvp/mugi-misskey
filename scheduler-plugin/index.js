/**
 * mugi scheduler plugin — run the runtime's notification and wander
 * enqueue commands from the long-lived DSH Web host.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { dueCommands } from './lib/schedule.js';

export const name = 'mugi-scheduler-plugin';

const DEFAULT_RUNTIME_DIR = process.env.MUGI_RUNTIME_DIR
  ?? path.join(process.env.HOME ?? '/home/m', 'mugi', 'runtime');
const DEFAULT_PYTHON = process.env.MUGI_PYTHON ?? '/usr/bin/python3';
const TS_CLI = process.env.MUGI_RUNTIME_TS_CLI
  ?? path.join(process.env.HOME ?? '/home/m', 'mugi', 'runtime-ts', 'src', 'cli.ts');

function useTsRuntime(options = {}) {
  if (options.useTs !== undefined) return options.useTs;
  if (options.python) return false;
  if (process.env.MUGI_RUNTIME_IMPL === 'ts') return true;
  if (process.env.MUGI_RUNTIME_IMPL === 'python') return false;
  return fs.existsSync(TS_CLI);
}

export function createScheduler(ctx, options = {}) {
  const logger = options.logger ?? ctx.logger ?? console;
  const exec = options.execFile ?? execFile;
  const useTs = useTsRuntime(options);
  const runtimeDir = options.runtimeDir
    ?? (useTs ? path.dirname(path.dirname(TS_CLI)) : DEFAULT_RUNTIME_DIR);
  const python = options.python ?? DEFAULT_PYTHON;
  const lastFired = {};
  const running = new Set();

  function runCli(command) {
    if (running.has(command)) {
      logger.warn(`mugi-scheduler: ${command} is still running`);
      return;
    }
    running.add(command);
    const started = Date.now();
    exec(
      useTs ? process.execPath : python,
      useTs ? [TS_CLI, command] : ['-m', 'mugi_runtime.cli', command],
      {
        cwd: runtimeDir,
        env: { ...process.env, PYTHONPATH: runtimeDir },
        timeout: 120000,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        running.delete(command);
        const elapsed = Date.now() - started;
        if (error) {
          const detail = stderr ? `: ${String(stderr).trim()}` : '';
          const message = `mugi-scheduler: ${command} failed after ${elapsed}ms: ${error.message}${detail}`;
          logger.error(message);
          console.error(message);
          return;
        }
        const output = String(stdout ?? '').trim();
        const message = `mugi-scheduler: ${command} finished in ${elapsed}ms${output ? `: ${output}` : ''}`;
        logger.info(message);
        console.log(message);
      },
    );
  }

  function tick(now = new Date()) {
    const due = dueCommands(now, lastFired);
    for (const item of due) {
      lastFired[item.command] = item.key;
      runCli(item.command);
    }
  }

  return { tick, lastFired, running, runCli };
}

export function apply(ctx, config = {}) {
  const live = typeof config?.get === 'function' ? config.get() : (config ?? {});
  const scheduler = createScheduler(ctx, live);
  const intervalMs = live.intervalMs ?? 30000;
  console.log(`mugi-scheduler: plugin loaded (intervalMs=${intervalMs})`);
  return ctx.effect(() => {
    scheduler.tick();
    const timer = setInterval(() => scheduler.tick(), intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  });
}
