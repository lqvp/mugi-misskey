import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMugiTools } from '../lib/tools.js';

function makeClient() {
  return {
    maintenanceMode: false,
    thread: async ({ noteId }) => ({ note: { id: noteId } }),
    notifs: async () => ({ items: [] }),
    timeline: async () => [],
    relation: async ({ target }) => ({ target }),
    user: async ({ acct }) => ({ user: { acct } }),
    bumpAffinity: async (acct) => ({ acct }),
    searchEmoji: async () => ({ matches: [] }),
  };
}

function execTool() {
  const tools = buildMugiTools({
    defineTool: (spec) => spec,
    client: makeClient(),
  });
  return tools.find((tool) => tool.name === 'mugi_exec');
}

test('mugi_exec runs a one-shot script and returns only stdout', async () => {
  const tool = execTool();
  const result = JSON.parse(await tool.execute({
    code: `import { mugi_thread } from './mugi_tools.mjs';
const value = await mugi_thread({ note_id: 'n1' });
console.log(value.note.id);`,
  }, {}));
  assert.equal(result.status, 'ok');
  assert.equal(result.exit_code, 0);
  assert.equal(result.output.trim(), 'n1');
  assert.equal(result.tool_calls, 1);
});

test('mugi_exec allows more than 50 tool calls', async () => {
  const tool = execTool();
  const result = JSON.parse(await tool.execute({
    code: `import { mugi_thread } from './mugi_tools.mjs';
for (let i = 0; i < 60; i += 1) await mugi_thread({ note_id: String(i) });
console.log('done');`,
  }, {}));
  assert.equal(result.status, 'ok');
  assert.equal(result.tool_calls, 60);
  assert.equal(result.output.trim(), 'done');
});

test('mugi_exec scrubs credentials from the child environment', async () => {
  const previous = process.env.MISSKEY_TOKEN;
  process.env.MISSKEY_TOKEN = 'secret-test-value';
  try {
    const tool = execTool();
    const result = JSON.parse(await tool.execute({
      code: `console.log(process.env.MISSKEY_TOKEN ?? 'absent');`,
    }, {}));
    assert.equal(result.status, 'ok');
    assert.equal(result.output.trim(), 'absent');
  } finally {
    if (previous === undefined) delete process.env.MISSKEY_TOKEN;
    else process.env.MISSKEY_TOKEN = previous;
  }
});

test('mugi_exec keeps affinity writes out of the read-only bridge', async () => {
  const tool = execTool();
  const result = JSON.parse(await tool.execute({
    code: `import { mugi_aff } from './mugi_tools.mjs';
try {
  await mugi_aff({ acct: '@user', delta: 1 });
  console.log('BAD');
} catch (error) {
  console.log(error.message);
}`,
  }, {}));
  assert.equal(result.status, 'ok');
  assert.match(result.output, /read-only/);
  assert.equal(result.tool_calls, 1);
});

test(
  'mugi_exec blocks fs reads outside the temp workspace',
  { skip: Number(process.versions.node.split('.')[0]) < 23 },
  async () => {
  const tool = execTool();
  const result = JSON.parse(await tool.execute({
    code: `import fs from 'node:fs';
try {
  fs.readFileSync(process.execPath);
  console.log('BAD');
} catch (error) {
  console.log(error.code);
}`,
  }, {}));
  assert.equal(result.status, 'ok');
  assert.match(result.output, /ERR_ACCESS_DENIED/);
  },
);

test('mugi_exec times out a stuck script', async () => {
  const tool = execTool();
  const result = JSON.parse(await tool.execute({
    code: `await new Promise((resolve) => setTimeout(resolve, 2000)); console.log('late');`,
    timeout_ms: 100,
  }, {}));
  assert.equal(result.status, 'timeout');
});
