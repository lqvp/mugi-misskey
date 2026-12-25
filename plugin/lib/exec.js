/**
 * One-shot programmatic tool calling for the read-only mugi tools.
 *
 * This is the lightweight part of Hermes-style code execution: a short child
 * script calls tools over RPC and only its stdout returns to the model. There
 * is no persistent kernel and no Misskey write tool.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

export const READ_ONLY_EXEC_TOOLS = [
  'mugi_notifs',
  'mugi_thread',
  'mugi_tl',
  'mugi_relation',
  'mugi_user',
  'mugi_aff',
  'mugi_emoji',
  'mugi_fetch',
];

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function buildReadOnlyHandlers({ client, fetchPublicPage, signal, allowFetch = true }) {
  const handlers = {
    async mugi_notifs(args = {}) {
      return client.notifs({ limit: numberOr(args.limit, 20), signal });
    },
    async mugi_thread(args = {}) {
      if (!args.note_id) throw new Error('mugi_thread requires note_id');
      return client.thread({
        noteId: String(args.note_id),
        limit: numberOr(args.limit, 30),
        maxAncestors: numberOr(args.max_ancestors, 6),
        signal,
      });
    },
    async mugi_tl(args = {}) {
      return client.timeline({ limit: numberOr(args.limit, 20), signal });
    },
    async mugi_relation(args = {}) {
      if (!args.target) throw new Error('mugi_relation requires target');
      return client.relation({ target: String(args.target), signal });
    },
    async mugi_user(args = {}) {
      if (!args.acct) throw new Error('mugi_user requires acct');
      return client.user({ acct: String(args.acct), limit: numberOr(args.limit, 10), signal });
    },
    async mugi_aff(args = {}) {
      if (!args.acct) throw new Error('mugi_aff requires acct');
      if (args.delta !== undefined || args.set_score !== undefined || args.note !== undefined) {
        throw new Error('mugi_exec is read-only: call mugi_aff directly to change affinity');
      }
      return client.bumpAffinity(String(args.acct), {});
    },
    async mugi_emoji(args = {}) {
      return client.searchEmoji({
        query: Array.isArray(args.query) ? args.query : [],
        category: args.category,
        random: args.random,
        limit: numberOr(args.limit, 40),
        nsfw: false,
        refresh: false,
        signal,
      });
    },
  };
  if (allowFetch) {
    handlers.mugi_fetch = async (args = {}) => {
      if (!args.url) throw new Error('mugi_fetch requires url');
      return fetchPublicPage(String(args.url), {
        maxChars: args.max_chars,
        timeoutMs: args.timeout_ms,
        signal,
      });
    };
  }
  return handlers;
}

function stubSource(socketPath) {
  return `
import net from 'node:net';
const socketPath = ${JSON.stringify(socketPath)};
const socket = net.createConnection(socketPath);
socket.unref();
socket.setEncoding('utf8');
let buffer = '';
let nextId = 1;
const pending = new Map();
const ready = new Promise((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});
socket.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\\n');
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const entry = pending.get(message.id);
    if (!entry) continue;
    pending.delete(message.id);
    if (pending.size === 0) socket.unref();
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.result);
  }
});
socket.on('close', () => {
  for (const entry of pending.values()) entry.reject(new Error('RPC connection closed'));
  pending.clear();
});
function call(name, args = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    socket.ref();
    pending.set(id, { resolve, reject });
    ready.then(() => socket.write(JSON.stringify({ id, name, args }) + '\\n')).catch(reject);
  });
}
export const mugi_notifs = (args = {}) => call('mugi_notifs', args);
export const mugi_thread = (args = {}) => call('mugi_thread', args);
export const mugi_tl = (args = {}) => call('mugi_tl', args);
export const mugi_relation = (args = {}) => call('mugi_relation', args);
export const mugi_user = (args = {}) => call('mugi_user', args);
export const mugi_aff = (args = {}) => call('mugi_aff', args);
export const mugi_emoji = (args = {}) => call('mugi_emoji', args);
export const mugi_fetch = (args = {}) => call('mugi_fetch', args);
`;
}

export async function runExecScript(code, options = {}) {
  const handlers = options.handlers;
  if (!handlers) throw new Error('mugi_exec handlers are required');
  const timeoutMs = Math.min(30_000, Math.max(100, Number(options.timeoutMs) || 30_000));
  const maxToolCalls = 50;
  const maxStdout = 50_000;
  const maxStderr = 10_000;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-exec-'));
  const socketPath = path.join(tempDir, 'rpc.sock');
  const stubPath = path.join(tempDir, 'mugi_tools.mjs');
  const scriptPath = path.join(tempDir, 'script.mjs');
  fs.writeFileSync(stubPath, stubSource(socketPath), 'utf8');
  for (const [name, content] of Object.entries(options.files ?? {})) {
    const target = path.join(tempDir, name);
    if (path.dirname(target) !== tempDir) {
      throw new Error(`invalid extra file name: ${name}`);
    }
    fs.writeFileSync(target, String(content), 'utf8');
  }
  fs.writeFileSync(scriptPath, String(code ?? ''), 'utf8');

  let toolCalls = 0;
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const { id, name, args } = message;
        if (!READ_ONLY_EXEC_TOOLS.includes(name) || typeof handlers[name] !== 'function') {
          socket.write(JSON.stringify({ id, error: `tool not allowed: ${name}` }) + '\n');
          continue;
        }
        toolCalls += 1;
        if (toolCalls > maxToolCalls) {
          socket.write(JSON.stringify({ id, error: `tool call limit exceeded (${maxToolCalls})` }) + '\n');
          continue;
        }
        Promise.resolve()
          .then(() => handlers[name](args ?? {}))
          .then((result) => socket.write(JSON.stringify({ id, result }) + '\n'))
          .catch((error) => socket.write(JSON.stringify({ id, error: String(error?.message ?? error) }) + '\n'));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  const started = Date.now();
  let stdout = '';
  let stderr = '';
  let truncated = false;
  let timedOut = false;
  let child;
  try {
    const sandboxed = Number(process.versions.node.split('.')[0]) >= 23;
    const nodeArgs = sandboxed
      ? ['--permission', '--allow-net', `--allow-fs-read=${tempDir}`, scriptPath]
      : [scriptPath];
    child = spawn(process.execPath, nodeArgs, {
      cwd: options.cwd ?? tempDir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: tempDir,
        MUGI_EXEC_SOCKET: socketPath,
        NODE_NO_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    if (stdout.length > maxStdout) {
      stdout = stdout.slice(0, maxStdout);
      truncated = true;
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > maxStderr) stderr = stderr.slice(0, maxStderr);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  const exitCode = await new Promise((resolve) => {
    child.once('close', (code) => resolve(code ?? -1));
    child.once('error', () => resolve(-1));
  });
  clearTimeout(timer);
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
  return {
    status: timedOut ? 'timeout' : exitCode === 0 ? 'ok' : 'error',
    exit_code: exitCode,
    output: stdout,
    stderr,
    tool_calls: toolCalls,
    duration_ms: Date.now() - started,
    truncated,
  };
}
