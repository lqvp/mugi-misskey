import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-preflight-'));
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.DSH_HOME = path.join(root, 'dsh-home');
process.env.MUGI_DSH_BIN = path.join(root, 'missing-dsh');
process.env.MISSKEY_TOKEN = 'test-token';
fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });

const worker = await import('../src/worker.ts');

test('runtime preflight rejects a missing dsh binary without calling an LLM', () => {
  const error = worker.runtimePreflight({ kind: 'webhook' });
  assert.match(error ?? '', /dsh binary is not executable/);
});
