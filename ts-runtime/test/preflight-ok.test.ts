import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-preflight-ok-'));
process.env.HOME = root;
process.env.MUGI_ENV_DIR = path.join(root, '.config/mugi');
process.env.MUGI_STATE_DIR = path.join(root, 'state');
process.env.MUGI_RUNTIME_DIR = path.join(root, 'runtime');
process.env.MUGI_MEMORY_DIR = path.join(root, 'memory');
process.env.DSH_HOME = path.join(root, 'dsh-home');
const dsh = path.join(root, 'fake-dsh');
fs.writeFileSync(dsh, '#!/bin/sh\nexit 0\n');
fs.chmodSync(dsh, 0o755);
process.env.MUGI_DSH_BIN = dsh;
process.env.MISSKEY_HOST = 'https://example.test';
process.env.MISSKEY_TOKEN = 'test-token';
process.env.BOT_USERNAME = 'examplebot';
fs.mkdirSync(process.env.MUGI_ENV_DIR, { recursive: true });
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });

const worker = await import('../src/worker.ts');

test('runtime preflight accepts a configured runtime', () => {
  assert.equal(worker.runtimePreflight({ kind: 'webhook' }), null);
});
