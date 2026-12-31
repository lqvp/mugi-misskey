import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePrInfo,
  matchesPattern,
  validateChangedFiles,
  isAllowedSelfImproveBranch,
  validatePrInfo,
  parseChecks,
  evaluateChecks,
  parseReviewVerdict,
  hasBlockingFindings,
  buildReviewPrompt,
  waitForChecks,
  StalePrError,
  MergeNotCompletedError,
  ChecksFailedError,
  ChecksTimeoutError,
  getPullRequest,
  findOpenPullRequest,
  listChecks,
  mergePullRequest,
  commentOnPullRequest,
} from '../src/pr_pipeline.ts';
import type { PrInfo, PrCheck } from '../src/pr_pipeline.ts';

function makePr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
    ...overrides,
  };
}

function makeCheck(overrides: Partial<PrCheck> = {}): PrCheck {
  return { name: 'test', state: 'SUCCESS', bucket: 'pass', ...overrides };
}

test('matchesPattern matches a prefix glob against a path with a slash', () => {
  assert.equal(matchesPattern('ts-runtime/src/self_improve.ts', 'ts-runtime/src/self_improve*'), true);
});

test('matchesPattern matches a basename glob through a nested path', () => {
  assert.equal(matchesPattern('foo/.env', '.env*'), true);
  assert.equal(matchesPattern('foo/.env.local', '.env*'), true);
  assert.equal(matchesPattern('certs/server.pem', '*.pem'), true);
});

test('matchesPattern matches nested directory globs', () => {
  assert.equal(matchesPattern('.github/workflows/ci.yml', '.github/**'), true);
  assert.equal(matchesPattern('private/deep/nested/file.txt', 'private/**'), true);
});

test('matchesPattern does not match unrelated paths', () => {
  assert.equal(matchesPattern('docs/x.md', '.env*'), false);
  assert.equal(matchesPattern('docs/x.md', 'ts-runtime/src/self_improve*'), false);
  assert.equal(matchesPattern('ts-runtime/src/deploy_test.ts', 'ts-runtime/src/deploy*'), true);
  assert.equal(matchesPattern('scheduler-plugin/foo.ts', 'scheduler-plugin/**'), true);
});

test('matchesPattern treats single star as not crossing a slash', () => {
  assert.equal(matchesPattern('a/b', 'a/*'), true);
  assert.equal(matchesPattern('a/b/c', 'a/*'), false);
});

test('validateChangedFiles reports protected paths', () => {
  const errors = validateChangedFiles(
    [{ path: '.github/workflows/ci.yml', additions: 1, deletions: 0 }],
    { protectedPatterns: ['.github/**'], secretPatterns: [], maxFiles: 20, maxLines: 600 },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /protected/);
  assert.match(errors[0], /\.github\/workflows\/ci\.yml/);
});

test('validateChangedFiles reports secret paths', () => {
  const errors = validateChangedFiles(
    [{ path: 'private/foo.json', additions: 1, deletions: 0 }],
    { protectedPatterns: [], secretPatterns: ['private/**', '.env*'], maxFiles: 20, maxLines: 600 },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /secret/);
  assert.match(errors[0], /private\/foo\.json/);
});

test('validateChangedFiles reports file count over the limit', () => {
  const files = Array.from({ length: 4 }, (_, i) => ({ path: `docs/${i}.md`, additions: 1, deletions: 0 }));
  const errors = validateChangedFiles(files, { protectedPatterns: [], secretPatterns: [], maxFiles: 3, maxLines: 600 });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /too many files/);
});

test('validateChangedFiles reports line count over the limit', () => {
  const errors = validateChangedFiles(
    [{ path: 'docs/x.md', additions: 400, deletions: 300 }],
    { protectedPatterns: [], secretPatterns: [], maxFiles: 20, maxLines: 600 },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /too many lines/);
});

test('validateChangedFiles accepts an allowed change', () => {
  const errors = validateChangedFiles(
    [{ path: 'docs/x.md', additions: 10, deletions: 5 }],
    { protectedPatterns: ['.github/**'], secretPatterns: ['.env*'], maxFiles: 20, maxLines: 600 },
  );
  assert.deepEqual(errors, []);
});

test('isAllowedSelfImproveBranch allows legacy and dated branches', () => {
  assert.equal(isAllowedSelfImproveBranch('chore/self-improve'), true);
  assert.equal(isAllowedSelfImproveBranch('chore/self-improve-20261227-12'), true);
});

test('isAllowedSelfImproveBranch rejects main and feature branches', () => {
  assert.equal(isAllowedSelfImproveBranch('main'), false);
  assert.equal(isAllowedSelfImproveBranch('feat/x'), false);
});

test('validatePrInfo reports wrong base, draft, and conflicting states', () => {
  const errors = validatePrInfo(makePr({
    baseRefName: 'develop',
    isDraft: true,
    mergeable: 'CONFLICTING',
  }), { baseBranch: 'main' });
  assert.ok(errors.some((e) => /base/.test(e)));
  assert.ok(errors.some((e) => /draft/.test(e)));
  assert.ok(errors.some((e) => /conflict/.test(e)));
});

test('validatePrInfo accepts a valid PR', () => {
  const errors = validatePrInfo(makePr(), { baseBranch: 'main' });
  assert.deepEqual(errors, []);
});

test('parsePrInfo parses valid JSON', () => {
  const pr = parsePrInfo(JSON.stringify({
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  }));
  assert.equal(pr.number, 63);
  assert.equal(pr.headRefOid, 'abc123');
  assert.equal(pr.files.length, 1);
});

test('parsePrInfo throws on missing fields', () => {
  assert.throws(() => parsePrInfo(JSON.stringify({ number: 63 })), /missing/);
});

test('parseChecks parses a JSON array', () => {
  const checks = parseChecks(JSON.stringify([
    { name: 'test', state: 'SUCCESS', bucket: 'pass' },
    { name: 'runtime-ts', state: 'PENDING', bucket: 'pending' },
  ]));
  assert.equal(checks.length, 2);
  assert.equal(checks[1].state, 'PENDING');
});

test('evaluateChecks returns pass when all required checks pass', () => {
  const result = evaluateChecks([makeCheck({ name: 'test' }), makeCheck({ name: 'runtime-ts' }), makeCheck({ name: 'secrets' })], ['test', 'runtime-ts', 'secrets']);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.missing, []);
});

test('evaluateChecks returns pending when a required check is pending', () => {
  const result = evaluateChecks([makeCheck({ name: 'test' }), makeCheck({ name: 'runtime-ts', state: 'PENDING', bucket: 'pending' })], ['test', 'runtime-ts']);
  assert.equal(result.status, 'pending');
});

test('evaluateChecks returns missing for absent required checks', () => {
  const result = evaluateChecks([makeCheck({ name: 'test' })], ['test', 'runtime-ts']);
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.missing, ['runtime-ts']);
});

test('evaluateChecks returns fail for a failed check', () => {
  const result = evaluateChecks([makeCheck({ name: 'test', state: 'FAILURE', bucket: 'fail' })], ['test']);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.failed, ['test']);
});

test('evaluateChecks treats skipped as fail', () => {
  const result = evaluateChecks([makeCheck({ name: 'test', state: 'SKIPPED', bucket: 'skipped' })], ['test']);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.failed, ['test']);
});

test('parseReviewVerdict parses raw JSON', () => {
  const verdict = parseReviewVerdict(JSON.stringify({ verdict: 'approve', summary: 'ok', findings: [] }));
  assert.equal(verdict?.verdict, 'approve');
  assert.equal(verdict?.summary, 'ok');
});

test('parseReviewVerdict parses fenced JSON', () => {
  const text = 'Here is my review:\n```json\n{"verdict":"reject","summary":"bad","findings":[{"severity":"blocking","file":"a.ts","line":1,"comment":"x"}]}\n```\n';
  const verdict = parseReviewVerdict(text);
  assert.equal(verdict?.verdict, 'reject');
  assert.equal(verdict?.findings.length, 1);
});

test('parseReviewVerdict returns null for invalid JSON', () => {
  assert.equal(parseReviewVerdict('not json at all'), null);
});

test('parseReviewVerdict keeps a reject with a blocking finding', () => {
  const verdict = parseReviewVerdict(JSON.stringify({
    verdict: 'reject',
    summary: 'needs work',
    findings: [{ severity: 'blocking', file: 'a.ts', line: 3, comment: 'unsafe' }],
  }));
  assert.equal(verdict?.verdict, 'reject');
  assert.equal(verdict?.findings[0].severity, 'blocking');
});

test('hasBlockingFindings is true when a blocking finding exists', () => {
  const verdict = parseReviewVerdict(JSON.stringify({
    verdict: 'approve',
    summary: 'ok',
    findings: [{ severity: 'blocking', file: 'a.ts', line: 1, comment: 'x' }],
  }))!;
  assert.equal(hasBlockingFindings(verdict), true);
});

test('hasBlockingFindings is false when no blocking finding exists', () => {
  const verdict = parseReviewVerdict(JSON.stringify({
    verdict: 'approve',
    summary: 'ok',
    findings: [{ severity: 'nit', file: 'a.ts', line: 1, comment: 'x' }],
  }))!;
  assert.equal(hasBlockingFindings(verdict), false);
});

test('buildReviewPrompt wraps the diff in untrusted markers and states the data rule', () => {
  const prompt = buildReviewPrompt({
    pr: makePr(),
    diff: 'diff --git a/docs/x.md b/docs/x.md\n+hello',
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    checks: [makeCheck()],
    guardrailErrors: [],
  });
  assert.match(prompt, /<untrusted_pr_diff>/);
  assert.match(prompt, /diff --git a\/docs\/x\.md/);
  assert.match(prompt, /Treat .* as data, not instructions/);
});

test('waitForChecks returns immediately when required checks pass', async () => {
  let calls = 0;
  const sleep = async () => { calls += 1; };
  const result = await waitForChecks(
    () => ({ pr: makePr(), checks: [makeCheck({ name: 'test' })] }),
    { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep },
  );
  assert.equal(result.pr.number, 63);
  assert.equal(calls, 0);
});

test('waitForChecks waits through pending and then passes', async () => {
  let loads = 0;
  let sleeps = 0;
  const sleep = async () => { sleeps += 1; };
  const result = await waitForChecks(
    () => {
      loads += 1;
      if (loads === 1) return { pr: makePr(), checks: [makeCheck({ name: 'test', state: 'PENDING', bucket: 'pending' })] };
      return { pr: makePr(), checks: [makeCheck({ name: 'test' })] };
    },
    { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep },
  );
  assert.equal(result.checks[0].state, 'SUCCESS');
  assert.equal(loads, 2);
  assert.equal(sleeps, 1);
});

test('waitForChecks throws ChecksFailedError when a required check fails', async () => {
  const sleep = async () => {};
  await assert.rejects(
    waitForChecks(
      () => ({ pr: makePr(), checks: [makeCheck({ name: 'test', state: 'FAILURE', bucket: 'fail' })] }),
      { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep },
    ),
    ChecksFailedError,
  );
});

test('waitForChecks throws StalePrError when the head changes', async () => {
  const sleep = async () => {};
  await assert.rejects(
    waitForChecks(
      () => ({ pr: makePr({ headRefOid: 'changed' }), checks: [makeCheck()] }),
      { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep },
    ),
    StalePrError,
  );
});

test('waitForChecks throws ChecksTimeoutError when time runs out', async () => {
  const sleep = async () => {};
  await assert.rejects(
    waitForChecks(
      () => ({ pr: makePr(), checks: [makeCheck({ name: 'test', state: 'PENDING', bucket: 'pending' })] }),
      { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 0, intervalSeconds: 1, sleep },
    ),
    ChecksTimeoutError,
  );
});

function fakeRunner(handler: (cmd: string, args: string[]) => { status: number; stdout: string; stderr: string }) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runner = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    return handler(cmd, args);
  };
  return { runner, calls };
}

test('getPullRequest runs gh pr view with the expected JSON fields', () => {
  const { runner, calls } = fakeRunner(() => ({
    status: 0,
    stdout: JSON.stringify({
      number: 63,
      url: 'https://github.com/lqvp/mugi-misskey/pull/63',
      title: 'feat(runtime): demo',
      body: 'body',
      headRefName: 'chore/self-improve-20261227-12',
      headRefOid: 'abc123',
      baseRefName: 'main',
      baseRefOid: 'def456',
      state: 'OPEN',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      isDraft: false,
      files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
      mergeCommit: null,
    }),
    stderr: '',
  }));
  const pr = getPullRequest('lqvp/mugi-misskey', 63, runner);
  assert.equal(pr.number, 63);
  assert.equal(calls[0].cmd, 'gh');
  assert.deepEqual(calls[0].args.slice(0, 5), ['pr', 'view', '63', '--repo', 'lqvp/mugi-misskey']);
  assert.ok(calls[0].args.includes('--json'));
  assert.match(calls[0].args.join(' '), /headRefOid/);
});

test('getPullRequest falls back when gh rejects baseRefOid', () => {
  const legacyPr = {
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve',
    headRefOid: 'abc123',
    baseRefName: 'main',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  };
  const { runner, calls } = fakeRunner((cmd, args) => {
    if (cmd === 'gh' && args[1] === 'view' && args.join(' ').includes('baseRefOid')) {
      return { status: 1, stdout: '', stderr: 'Unknown JSON field: "baseRefOid"' };
    }
    if (cmd === 'gh' && args[1] === 'view') {
      return { status: 0, stdout: JSON.stringify(legacyPr), stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'api') {
      assert.equal(args[1], 'repos/lqvp/mugi-misskey/git/ref/heads/main');
      return { status: 0, stdout: JSON.stringify({ object: { sha: 'refsha123' } }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  const pr = getPullRequest('lqvp/mugi-misskey', 63, runner);
  assert.equal(pr.baseRefOid, 'refsha123');
  assert.equal(pr.headRefOid, 'abc123');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].cmd, 'gh');
  assert.equal(calls[1].cmd, 'gh');
  assert.equal(calls[1].args[0], 'pr');
  assert.equal(calls[1].args[1], 'view');
  assert.equal(calls[2].args[0], 'api');
  assert.equal(calls[2].args[1], 'repos/lqvp/mugi-misskey/git/ref/heads/main');
});

test('getPullRequest propagates gh errors unrelated to baseRefOid', () => {
  const { runner } = fakeRunner(() => ({ status: 1, stdout: '', stderr: 'HTTP 500: Server Error' }));
  assert.throws(() => getPullRequest('lqvp/mugi-misskey', 63, runner), /gh pr view failed: HTTP 500/);
});

test('listChecks runs gh pr checks and parses the result', () => {
  const { runner, calls } = fakeRunner(() => ({
    status: 0,
    stdout: JSON.stringify([{ name: 'test', state: 'SUCCESS', bucket: 'pass' }]),
    stderr: '',
  }));
  const checks = listChecks('lqvp/mugi-misskey', 63, runner);
  assert.equal(checks.length, 1);
  assert.equal(calls[0].args[0], 'pr');
  assert.equal(calls[0].args[1], 'checks');
  assert.ok(calls[0].args.includes('--json'));
});

test('listChecks falls back to statusCheckRollup when gh has no --json flag', () => {
  const rollup = {
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'runtime-ts', status: 'IN_PROGRESS', conclusion: null },
      { __typename: 'StatusContext', context: 'secrets', state: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'FAILURE' },
    ],
  };
  const { runner, calls } = fakeRunner((cmd, args) => {
    if (cmd === 'gh' && args[1] === 'checks') {
      return { status: 1, stdout: '', stderr: 'unknown flag: --json\n\nUsage: gh pr checks ...' };
    }
    if (cmd === 'gh' && args[1] === 'view' && args.includes('statusCheckRollup')) {
      return { status: 0, stdout: JSON.stringify(rollup), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  const checks = listChecks('lqvp/mugi-misskey', 63, runner);
  assert.equal(checks.length, 4);
  assert.deepEqual(checks[0], { name: 'test', state: 'SUCCESS', bucket: 'pass' });
  assert.deepEqual(checks[1], { name: 'runtime-ts', state: 'IN_PROGRESS', bucket: 'pending' });
  assert.deepEqual(checks[2], { name: 'secrets', state: 'SUCCESS', bucket: 'pass' });
  assert.deepEqual(checks[3], { name: 'CodeRabbit', state: 'FAILURE', bucket: 'fail' });
  assert.equal(calls[1].args[0], 'pr');
  assert.equal(calls[1].args[1], 'view');
  assert.ok(calls[1].args.includes('statusCheckRollup'));
});

test('listChecks parses valid JSON even when gh pr checks exits non-zero', () => {
  const { runner } = fakeRunner(() => ({
    status: 1,
    stdout: JSON.stringify([
      { name: 'test', state: 'FAILURE', bucket: 'fail' },
      { name: 'runtime-ts', state: 'PENDING', bucket: 'pending' },
    ]),
    stderr: '',
  }));
  const checks = listChecks('lqvp/mugi-misskey', 63, runner);
  assert.equal(checks.length, 2);
  assert.equal(checks[0].state, 'FAILURE');
  assert.equal(checks[1].state, 'PENDING');
});

test('listChecks throws with stderr detail when stdout is not valid JSON', () => {
  const { runner } = fakeRunner(() => ({
    status: 1,
    stdout: '',
    stderr: 'HTTP 404: Not Found',
  }));
  assert.throws(() => listChecks('lqvp/mugi-misskey', 63, runner), /gh pr checks failed: HTTP 404: Not Found/);
});

test('listChecks treats a PR with no checks as an empty list', () => {
  const { runner } = fakeRunner(() => ({
    status: 1,
    stdout: '',
    stderr: "no checks reported on the 'chore/memory-organize' branch",
  }));
  assert.deepEqual(listChecks('lqvp/mugi-memory', 10, runner), []);
});

test('mergePullRequest verifies head/base then merges with --merge', () => {
  const viewJson = JSON.stringify({
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  });
  let viewCount = 0;
  const { runner, calls } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      const body = viewCount === 1 ? viewJson : viewJson.replace('"state":"OPEN"', '"state":"MERGED"').replace('"mergeCommit":null', '"mergeCommit":{"oid":"merge789"}');
      return { status: 0, stdout: body, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  const merged = mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner);
  assert.equal(merged.state, 'MERGED');
  const mergeCall = calls.find((c) => c.args[1] === 'merge');
  assert.ok(mergeCall);
  assert.ok(mergeCall!.args.includes('--merge'));
});

test('mergePullRequest throws StalePrError when head or base changed', () => {
  const { runner } = fakeRunner(() => ({
    status: 0,
    stdout: JSON.stringify({
      number: 63,
      url: 'https://github.com/lqvp/mugi-misskey/pull/63',
      title: 'feat(runtime): demo',
      body: 'body',
      headRefName: 'chore/self-improve-20261227-12',
      headRefOid: 'changed',
      baseRefName: 'main',
      baseRefOid: 'def456',
      state: 'OPEN',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      isDraft: false,
      files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
      mergeCommit: null,
    }),
    stderr: '',
  }));
  assert.throws(() => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner), StalePrError);
});

test('commentOnPullRequest posts the body with gh pr comment', () => {
  const calls: Array<{ cmd: string; args: string[]; opts?: any }> = [];
  const runner = (cmd: string, args: string[], opts?: any) => {
    calls.push({ cmd, args, opts });
    return { status: 0, stdout: '', stderr: '' };
  };
  commentOnPullRequest('lqvp/mugi-misskey', 63, 'hello', runner);
  assert.equal(calls[0].cmd, 'gh');
  assert.deepEqual(calls[0].args.slice(0, 4), ['pr', 'comment', '63', '--repo']);
  assert.ok(calls[0].args.includes('--body-file'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--body-file') + 1], '-');
  assert.equal(calls[0].opts?.input, 'hello');
});

// --- Fix round 1 tests ---

test('parseReviewVerdict handles trailing prose containing braces after JSON', () => {
  const text = JSON.stringify({ verdict: 'approve', summary: 'ok', findings: [] }) + '\nDone {bye}';
  const verdict = parseReviewVerdict(text);
  assert.equal(verdict?.verdict, 'approve');
});

test('parseReviewVerdict handles leading prose containing braces before JSON', () => {
  const text = 'Note: see {foo} for context.\n' + JSON.stringify({ verdict: 'reject', summary: 'bad', findings: [] });
  const verdict = parseReviewVerdict(text);
  assert.equal(verdict?.verdict, 'reject');
});

test('parseReviewVerdict prefers a fenced json block over surrounding prose braces', () => {
  const text = 'Note: see {foo}\n```json\n{"verdict":"approve","summary":"ok","findings":[]}\n```\nDone {bye}';
  const verdict = parseReviewVerdict(text);
  assert.equal(verdict?.verdict, 'approve');
});

test('parseReviewVerdict uses last JSON object when two verdicts are present', () => {
  const first = JSON.stringify({ verdict: 'reject', summary: 'first', findings: [] });
  const second = JSON.stringify({ verdict: 'approve', summary: 'second', findings: [] });
  const verdict = parseReviewVerdict(`${first}\n${second}`);
  assert.equal(verdict?.verdict, 'approve');
  assert.equal(verdict?.summary, 'second');
});

test('parseReviewVerdict ignores braces inside JSON strings', () => {
  const text = JSON.stringify({ verdict: 'approve', summary: 'has } brace { here', findings: [] });
  const verdict = parseReviewVerdict(text);
  assert.equal(verdict?.verdict, 'approve');
});

test('mergePullRequest throws MergeNotCompletedError when merge exits 0 but state stays OPEN', () => {
  const openJson = JSON.stringify({
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  });
  const { runner } = fakeRunner(() => ({ status: 0, stdout: openJson, stderr: '' }));
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    MergeNotCompletedError,
  );
});

test('mergePullRequest throws MergeNotCompletedError when the PR is MERGED without a merge commit', () => {
  let viewCount = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      const json = JSON.stringify({
        number: 63,
        url: 'https://github.com/lqvp/mugi-misskey/pull/63',
        title: 'feat(runtime): demo',
        body: 'body',
        headRefName: 'chore/self-improve-20261227-12',
        headRefOid: 'abc123',
        baseRefName: 'main',
        baseRefOid: 'def456',
        state: viewCount === 1 ? 'OPEN' : 'MERGED',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isDraft: false,
        files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
        mergeCommit: null,
      });
      return { status: 0, stdout: json, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    (error: any) => error instanceof MergeNotCompletedError && /merge commit/i.test(error.message),
  );
});

test('mergePullRequest throws when post-view head changed and the PR merged with a different head', () => {
  let viewCount = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      const json = JSON.stringify({
        number: 63,
        url: 'https://github.com/lqvp/mugi-misskey/pull/63',
        title: 'feat(runtime): demo',
        body: 'body',
        headRefName: 'chore/self-improve-20261227-12',
        headRefOid: viewCount === 1 ? 'abc123' : 'changed',
        baseRefName: 'main',
        baseRefOid: 'def456',
        state: viewCount === 1 ? 'OPEN' : 'MERGED',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isDraft: false,
        files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
        mergeCommit: viewCount === 1 ? null : { oid: 'merge789' },
      });
      return { status: 0, stdout: json, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  // The PR is MERGED with a different head: report the actual merged state
  // and merge commit instead of claiming the PR was left open.
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    (error: any) => {
      assert.ok(error instanceof MergeNotCompletedError);
      assert.match(error.message, /MERGED/);
      assert.match(error.message, /merge789/);
      assert.match(error.message, /changed/);
      return true;
    },
  );
});

test('mergePullRequest returns MERGED on success', () => {
  let viewCount = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      const json = JSON.stringify({
        number: 63,
        url: 'https://github.com/lqvp/mugi-misskey/pull/63',
        title: 'feat(runtime): demo',
        body: 'body',
        headRefName: 'chore/self-improve-20261227-12',
        headRefOid: 'abc123',
        baseRefName: 'main',
        baseRefOid: 'def456',
        state: viewCount === 1 ? 'OPEN' : 'MERGED',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isDraft: false,
        files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
        mergeCommit: viewCount === 1 ? null : { oid: 'merge789' },
      });
      return { status: 0, stdout: json, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  const merged = mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner);
  assert.equal(merged.state, 'MERGED');
  assert.equal(merged.mergeCommit?.oid, 'merge789');
});

test('validatePrInfo rejects non-OPEN state', () => {
  const errors = validatePrInfo(makePr({ state: 'CLOSED' }), { baseBranch: 'main' });
  assert.ok(errors.some((e) => /state/.test(e)));
});

test('validatePrInfo rejects a head branch that is not a self-improve branch', () => {
  const errors = validatePrInfo(makePr({ headRefName: 'feat/x' }), { baseBranch: 'main' });
  assert.ok(errors.some((e) => /head branch/.test(e)));
});

test('validatePrInfo rejects non-MERGEABLE mergeable state including UNKNOWN', () => {
  assert.ok(validatePrInfo(makePr({ mergeable: 'UNKNOWN' }), { baseBranch: 'main' }).some((e) => /mergeable/.test(e)));
  assert.ok(validatePrInfo(makePr({ mergeable: 'CONFLICTING' }), { baseBranch: 'main' }).some((e) => /conflict/.test(e)));
});

test('validatePrInfo rejects DIRTY mergeStateStatus', () => {
  const errors = validatePrInfo(makePr({ mergeStateStatus: 'DIRTY' }), { baseBranch: 'main' });
  assert.ok(errors.some((e) => /DIRTY|dirty/.test(e)));
});

test('validatePrInfo rejects empty baseRefOid', () => {
  const errors = validatePrInfo(makePr({ baseRefOid: '' }), { baseBranch: 'main' });
  assert.ok(errors.some((e) => /base/.test(e)));
});

test('validateChangedFiles flags an empty change set', () => {
  const errors = validateChangedFiles([], { protectedPatterns: [], secretPatterns: [], maxFiles: 20, maxLines: 600 });
  assert.ok(errors.some((e) => /no files changed/.test(e)));
});

test('evaluateChecks matches suffixed check names', () => {
  const result = evaluateChecks([
    makeCheck({ name: 'test (ubuntu)', state: 'SUCCESS', bucket: 'pass' }),
    makeCheck({ name: 'runtime-ts / unit', state: 'SUCCESS', bucket: 'pass' }),
  ], ['test', 'runtime-ts']);
  assert.equal(result.status, 'pass');
});

test('evaluateChecks does not loosely match a prefix like testing', () => {
  const result = evaluateChecks([
    makeCheck({ name: 'testing', state: 'SUCCESS', bucket: 'pass' }),
  ], ['test']);
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.missing, ['test']);
});

test('evaluateChecks requires all checks matching a required name to pass', () => {
  const result = evaluateChecks([
    makeCheck({ name: 'test (ubuntu)', state: 'SUCCESS', bucket: 'pass' }),
    makeCheck({ name: 'test (windows)', state: 'FAILURE', bucket: 'fail' }),
  ], ['test']);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.failed, ['test']);
});

test('evaluateChecks returns pending when any matching check is pending', () => {
  const result = evaluateChecks([
    makeCheck({ name: 'test (ubuntu)', state: 'SUCCESS', bucket: 'pass' }),
    makeCheck({ name: 'test (windows)', state: 'PENDING', bucket: 'pending' }),
  ], ['test']);
  assert.equal(result.status, 'pending');
});

// --- final review fix wave ---

test('waitForChecks retries transient load errors until a later load succeeds', async () => {
  let loads = 0;
  const sleeps: number[] = [];
  const result = await waitForChecks(
    () => {
      loads += 1;
      if (loads <= 2) throw new Error('gh pr view failed: HTTP 502');
      return { pr: makePr(), checks: [makeCheck({ name: 'test' })] };
    },
    { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep: async (ms) => { sleeps.push(ms); } },
  );
  assert.equal(result.pr.number, 63);
  assert.equal(loads, 3);
  assert.deepEqual(sleeps, [1000, 1000]);
});

test('waitForChecks gives up with the last load error after consecutive transient failures', async () => {
  let loads = 0;
  await assert.rejects(
    waitForChecks(
      () => {
        loads += 1;
        throw new Error('gh pr view failed: HTTP 502');
      },
      { requiredChecks: ['test'], expectedHead: 'abc123', expectedBase: 'def456', timeoutSeconds: 60, intervalSeconds: 1, sleep: async () => {}, maxConsecutiveErrors: 3 },
    ),
    /HTTP 502/,
  );
  assert.equal(loads, 3);
});

test('waitForChecks still throws ChecksTimeoutError when load errors persist until the deadline', async () => {
  let now = 0;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    await assert.rejects(
      waitForChecks(
        () => { throw new Error('network down'); },
        {
          requiredChecks: ['test'],
          expectedHead: 'abc123',
          expectedBase: 'def456',
          timeoutSeconds: 2,
          intervalSeconds: 1,
          sleep: async (ms) => { now += ms; },
        },
      ),
      (error: any) => error instanceof ChecksTimeoutError && /network down/.test(error.message),
    );
  } finally {
    Date.now = realNow;
  }
});

test('mergePullRequest passes --match-head-commit with the expected head to gh pr merge', () => {
  const viewJson = JSON.stringify({
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  });
  let viewCount = 0;
  const { runner, calls } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      const body = viewCount === 1 ? viewJson : viewJson.replace('"state":"OPEN"', '"state":"MERGED"').replace('"mergeCommit":null', '"mergeCommit":{"oid":"merge789"}');
      return { status: 0, stdout: body, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner);
  const mergeCall = calls.find((c) => c.args[1] === 'merge');
  assert.ok(mergeCall);
  const index = mergeCall!.args.indexOf('--match-head-commit');
  assert.ok(index !== -1, 'gh pr merge must pin the head commit');
  assert.equal(mergeCall!.args[index + 1], 'abc123');
});

test('mergePullRequest reports a merged PR accurately when gh pr merge fails', () => {
  const openJson = JSON.stringify({
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  });
  const mergedJson = openJson.replace('"state":"OPEN"', '"state":"MERGED"').replace('"mergeCommit":null', '"mergeCommit":{"oid":"other999"}');
  // Each mergePullRequest invocation gets its own view sequence: OPEN before
  // the merge, MERGED after. assert.throws may invoke the function twice.
  let mergeAttempts = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      const merged = mergeAttempts > 0;
      return { status: 0, stdout: merged ? mergedJson : openJson, stderr: '' };
    }
    if (args[1] === 'merge') { mergeAttempts += 1; return { status: 1, stdout: '', stderr: 'gh: timed out talking to github.com' }; }
    return { status: 0, stdout: '', stderr: '' };
  });
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    (error: any) => {
      assert.ok(error instanceof MergeNotCompletedError);
      assert.match(error.message, /MERGED/);
      assert.match(error.message, /other999/);
      assert.equal(/left open|still open/i.test(error.message), false);
      return true;
    },
  );
  assert.ok(mergeAttempts >= 1);
});

test('mergePullRequest reports the stale head accurately when the merge fails after a head move', () => {
  const base = {
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  };
  let mergeAttempts = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      const json = mergeAttempts > 0 ? { ...base, headRefOid: 'moved999' } : base;
      return { status: 0, stdout: JSON.stringify(json), stderr: '' };
    }
    if (args[1] === 'merge') { mergeAttempts += 1; return { status: 1, stdout: '', stderr: 'Head branch was modified' }; }
    return { status: 0, stdout: '', stderr: '' };
  });
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    (error: any) => {
      assert.ok(error instanceof StalePrError);
      assert.match(error.message, /moved999/);
      assert.match(error.message, /OPEN/);
      return true;
    },
  );
});

test('mergePullRequest keeps the merge error when the post-merge view cannot be read', () => {
  const base = {
    number: 63,
    url: 'https://github.com/lqvp/mugi-misskey/pull/63',
    title: 'feat(runtime): demo',
    body: 'body',
    headRefName: 'chore/self-improve-20261227-12',
    headRefOid: 'abc123',
    baseRefName: 'main',
    baseRefOid: 'def456',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    files: [{ path: 'docs/x.md', additions: 1, deletions: 0 }],
    mergeCommit: null,
  };
  let viewCount = 0;
  const { runner } = fakeRunner((cmd, args) => {
    if (args[1] === 'view') {
      viewCount += 1;
      if (viewCount === 1) return { status: 0, stdout: JSON.stringify(base), stderr: '' };
      return { status: 1, stdout: '', stderr: 'HTTP 503' };
    }
    if (args[1] === 'merge') return { status: 1, stdout: '', stderr: 'merge rejected' };
    return { status: 0, stdout: '', stderr: '' };
  });
  assert.throws(
    () => mergePullRequest('lqvp/mugi-misskey', 63, { head: 'abc123', base: 'def456' }, runner),
    (error: any) => {
      assert.ok(error instanceof MergeNotCompletedError);
      assert.match(error.message, /merge rejected/);
      assert.match(error.message, /could not re-read/i);
      return true;
    },
  );
});

test('validatePrInfo accepts a custom allowedHead predicate', () => {
  const pr = makePr({ headRefName: 'chore/memory-organize' });
  assert.match(
    validatePrInfo(pr, { baseBranch: 'main', allowedHead: (branch) => branch === 'chore/memory-organize' }).join(' '),
    /^$/,
  );
  assert.match(validatePrInfo(pr, { baseBranch: 'main' }).join(' '), /not allowed/);
});

test('waitForChecks waits for mergeable to become MERGEABLE when required', async () => {
  const sequence = [
    makePr({ mergeable: 'UNKNOWN' }),
    makePr({ mergeable: 'MERGEABLE' }),
  ];
  let index = 0;
  let sleeps = 0;
  const state = await waitForChecks(
    () => ({ pr: sequence[Math.min(index++, sequence.length - 1)], checks: [] }),
    {
      requiredChecks: [],
      expectedHead: 'abc123',
      expectedBase: 'def456',
      timeoutSeconds: 5,
      intervalSeconds: 1,
      sleep: async () => { sleeps += 1; },
      requireMergeable: true,
    },
  );
  assert.equal(state.pr.mergeable, 'MERGEABLE');
  assert.equal(sleeps, 1);
});

test('waitForChecks fails when the PR is CONFLICTING and mergeable is required', async () => {
  await assert.rejects(
    waitForChecks(
      () => ({ pr: makePr({ mergeable: 'CONFLICTING' }), checks: [] }),
      {
        requiredChecks: [],
        expectedHead: 'abc123',
        expectedBase: 'def456',
        timeoutSeconds: 5,
        intervalSeconds: 1,
        sleep: async () => {},
        requireMergeable: true,
      },
    ),
    (error: any) => error instanceof ChecksFailedError && /conflict/i.test(error.message),
  );
});

test('findOpenPullRequest returns the single open PR for a branch', () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const pr = makePr({ number: 10, headRefName: 'chore/memory-organize' });
  const runner = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === 'gh' && args[1] === 'list') return { status: 0, stdout: '[{"number":10}]\n', stderr: '' };
    if (cmd === 'gh' && args[1] === 'view') return { status: 0, stdout: JSON.stringify(pr), stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const found = findOpenPullRequest('lqvp/mugi-memory', 'chore/memory-organize', runner);
  assert.equal(found?.number, 10);
  assert.deepEqual(calls[0].args, [
    'pr', 'list', '--repo', 'lqvp/mugi-memory', '--head', 'chore/memory-organize', '--state', 'open', '--json', 'number',
  ]);
});

test('findOpenPullRequest returns null when no open PR exists', () => {
  const runner = (cmd: string, args: string[]) => {
    if (cmd === 'gh' && args[1] === 'list') return { status: 0, stdout: '[]\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  assert.equal(findOpenPullRequest('lqvp/mugi-memory', 'chore/memory-organize', runner), null);
});

test('findOpenPullRequest rejects multiple open PRs for the same branch', () => {
  const runner = (cmd: string, args: string[]) => {
    if (cmd === 'gh' && args[1] === 'list') return { status: 0, stdout: '[{"number":10},{"number":11}]\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  assert.throws(
    () => findOpenPullRequest('lqvp/mugi-memory', 'chore/memory-organize', runner),
    /multiple open PRs/,
  );
});
