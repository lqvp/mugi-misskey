import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildMugiTools } from '../lib/tools.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mugi-tool-cards-'));
  const socialDir = path.join(root, 'files', 'misskey-social');
  const toolsDir = path.join(socialDir, 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  const echoSource =
    `// @description: Echo the input value\n` +
    `export default async function(input) { return { echo: input.value }; }\n`;
  const threadSource =
    `import { mugi_thread } from './mugi_tools.mjs';\n` +
    `export default async function(input) { const value = await mugi_thread({ note_id: input.id }); return { id: value.note.id }; }\n`;
  fs.writeFileSync(path.join(toolsDir, 'echo.mjs'), echoSource);
  fs.writeFileSync(path.join(toolsDir, 'thread.mjs'), threadSource);
  const hash = (source) => crypto.createHash('sha256').update(source).digest('hex');
  const toolManifestPath = path.join(root, 'tool-manifest.json');
  fs.writeFileSync(toolManifestPath, JSON.stringify({
    version: 1,
    cards: {
      echo: { sha256: hash(echoSource), allow_fetch: false },
      thread: { sha256: hash(threadSource), allow_fetch: false },
    },
  }));
  const client = {
    maintenanceMode: false,
    settings: { socialDir, toolManifestPath },
    thread: async ({ noteId }) => ({ note: { id: noteId } }),
    notifs: async () => ({}),
    timeline: async () => [],
    relation: async () => ({}),
    user: async () => ({}),
    bumpAffinity: async () => ({}),
    searchEmoji: async () => ({}),
  };
  const tools = buildMugiTools({ defineTool: (spec) => spec, client });
  return {
    root,
    toolsDir,
    toolManifestPath,
    tool: tools.find((entry) => entry.name === 'mugi_tool'),
  };
}

test('mugi_tool lists cards and runs a card with input', async () => {
  const { root, tool } = setup();
  try {
    const listed = JSON.parse(await tool.execute({}, {}));
    assert.deepEqual(listed.tools.map((card) => card.name), ['echo', 'thread']);
    assert.equal(listed.tools[0].description, 'Echo the input value');
    const result = JSON.parse(await tool.execute({ name: 'echo', input: { value: 'hello' } }, {}));
    assert.equal(result.status, 'ok');
    assert.deepEqual(JSON.parse(result.output.trim()), { echo: 'hello' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mugi_tool cards can call the read-only mugi RPC tools', async () => {
  const { root, tool } = setup();
  try {
    const result = JSON.parse(await tool.execute({ name: 'thread', input: { id: 'n1' } }, {}));
    assert.equal(result.status, 'ok');
    assert.deepEqual(JSON.parse(result.output.trim()), { id: 'n1' });
    assert.equal(result.tool_calls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mugi_tool rejects a card whose hash does not match the manifest', async () => {
  const { root, toolsDir, tool } = setup();
  try {
    fs.appendFileSync(path.join(toolsDir, 'echo.mjs'), '\n// changed\n');
    await assert.rejects(
      () => tool.execute({ name: 'echo', input: { value: 'hello' } }, {}),
      /hash does not match manifest/,
    );
    const listed = JSON.parse(await tool.execute({}, {}));
    assert.deepEqual(listed.tools.map((card) => card.name), ['thread']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mugi_tool rejects path traversal and invalid names', async () => {
  const { root, tool } = setup();
  try {
    await assert.rejects(() => tool.execute({ name: '../echo' }, {}), /tool name/);
    await assert.rejects(() => tool.execute({ name: 'Bad Name' }, {}), /tool name/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
