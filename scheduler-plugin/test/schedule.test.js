import test from 'node:test';
import assert from 'node:assert/strict';
import { dueCommands, jstParts } from '../lib/schedule.js';
import { createScheduler } from '../index.js';

test('notify fires at minute 17 JST', () => {
  const due = dueCommands(new Date('2026-12-24T06:17:00Z'), {});
  assert.deepEqual(due, [{ command: 'notify', key: '2026-12-24T15:17' }]);
});

test('wander fires at minute 0 JST', () => {
  const due = dueCommands(new Date('2026-12-24T06:00:00Z'), {});
  assert.deepEqual(due, [{ command: 'wander', key: '2026-12-24T15:00' }]);
});

test('no command fires at other minutes', () => {
  assert.deepEqual(dueCommands(new Date('2026-12-24T06:18:00Z'), {}), []);
});

test('the same minute is not fired twice', () => {
  const lastFired = {};
  const first = dueCommands(new Date('2026-12-24T06:17:00Z'), lastFired);
  assert.equal(first.length, 1);
  lastFired.notify = first[0].key;
  const second = dueCommands(new Date('2026-12-24T06:17:30Z'), lastFired);
  assert.deepEqual(second, []);
});

test('JST day boundary is used', () => {
  const parts = jstParts(new Date('2026-12-24T15:17:00Z'));
  assert.equal(parts.year, '2026');
  assert.equal(parts.month, '12');
  assert.equal(parts.day, '25');
  assert.equal(parts.hour, '00');
  assert.equal(parts.minute, '17');
  assert.equal(parts.weekday, 'Fri');
});

test('memory-organize fires at 03:30 JST every day', () => {
  const due = dueCommands(new Date('2026-12-24T18:30:00Z'), {});
  assert.deepEqual(due, [{ command: 'memory-organize', key: '2026-12-25T03:30' }]);
});

test('prune fires at 03:00 JST every day', () => {
  const due = dueCommands(new Date('2026-12-24T18:00:00Z'), {});
  assert.deepEqual(
    due.map((item) => item.command),
    ['wander', 'prune'],
  );
});

test('self-improve fires every day at 04:00 JST', () => {
  const due = dueCommands(new Date('2026-12-24T19:00:00Z'), {});
  assert.deepEqual(
    due.map((item) => item.command),
    ['wander', 'self-improve'],
  );
});

test('createScheduler runs the CLI for due commands', () => {
  const calls = [];
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduler({ logger }, {
    runtimeDir: '/tmp/mugi-runtime',
    python: '/usr/bin/python3',
    execFile: (file, args, options, callback) => {
      calls.push({ file, args, options });
      callback(null, '', '');
    },
  });
  scheduler.tick(new Date('2026-12-24T06:17:00Z'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/usr/bin/python3');
  assert.deepEqual(calls[0].args, ['-m', 'mugi_runtime.cli', 'notify']);
  assert.equal(calls[0].options.cwd, '/tmp/mugi-runtime');
  assert.equal(calls[0].options.env.PYTHONPATH, '/tmp/mugi-runtime');
  scheduler.tick(new Date('2026-12-24T06:17:30Z'));
  assert.equal(calls.length, 1);
  scheduler.tick(new Date('2026-12-24T06:00:00Z'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ['-m', 'mugi_runtime.cli', 'wander']);
});

test('createScheduler runs the maintenance CLI commands', () => {
  const calls = [];
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduler({ logger }, {
    runtimeDir: '/tmp/mugi-runtime',
    python: '/usr/bin/python3',
    execFile: (file, args, options, callback) => {
      calls.push({ file, args, options });
      callback(null, '', '');
    },
  });
  scheduler.tick(new Date('2026-12-24T18:30:00Z'));
  scheduler.tick(new Date('2026-12-26T19:00:00Z'));
  const commands = calls.map((call) => call.args.at(-1));
  assert.ok(commands.includes('memory-organize'));
  assert.ok(commands.includes('self-improve'));
});

test('createScheduler skips a command that is still running', () => {
  const calls = [];
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduler({ logger }, {
    runtimeDir: '/tmp/mugi-runtime',
    python: '/usr/bin/python3',
    execFile: (file, args, options) => {
      calls.push({ file, args, options });
      // Do not call the callback; the command remains in flight.
    },
  });
  scheduler.tick(new Date('2026-12-24T06:17:00Z'));
  scheduler.tick(new Date('2026-12-24T07:17:00Z'));
  assert.equal(calls.length, 1);
  assert.equal(scheduler.running.has('notify'), true);
});
