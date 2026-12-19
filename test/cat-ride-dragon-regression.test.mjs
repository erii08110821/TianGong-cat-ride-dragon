import './helpers/isolate-tiangong-home.mjs';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { receiptCommand } from '../packages/cat-ride-dragon/src/runner.mjs';
import { ids, verifyRound, runReal } from './helpers/m2-codex-e2e.mjs';
import { diffEvidence, runSample, threadLedger } from './helpers/codex-fixture.mjs';
import { fullTestSummary, runVerification } from '../scripts/lib/verification.mjs';
import { verifyReleaseLock } from '../scripts/lib/release-lock.mjs';
import { buildReleaseNotes } from '../scripts/extract-release-notes.mjs';
import { verifyMcpServer, verifyChild } from './helpers/m2-regression.mjs';
import { git, sha256 } from './helpers/m2-replay.mjs';

test('G6 isolation: Git, Node and fixture children receive the same physical temporary root', () => {
  const canonical = realpathSync.native(tmpdir());
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(process.env[key], canonical);
  assert.equal(tmpdir(), canonical);
});

test('G6 counters: require both batches and all execution groups, zero skips, matching totals and exit code', () => {
  const group = n => 'ℹ tests ' + n + '\nℹ pass ' + n + '\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n';
  const text = '[TianGong test] 全量测试 · 3 个文件\n[TianGong test] 第 1/2 批\n' + group(4) +
    '[TianGong test] 第 2/2 批\n' + group(10) + group(2) +
    '[TianGong test] 合计 16 条，通过 16，失败 0，取消 0，跳过 0，待办 0\n';
  const parse = (stdout, status = 0) => fullTestSummary({ stdout, status }, 3);
  const good = parse(text);
  assert.equal(good.ok, true);
  assert.deepEqual(good.batches, [[4], [10, 2]]);
  assert.equal(parse(text, 7).ok, false);
  for (const bad of [text.replace('2/2', '1/2'), text.replace('3 个文件', '1 个文件'),
    text.replace(group(10), ''), text.replace('通过 16', '通过 12'), text.replace('ℹ skipped 0', 'ℹ skipped 1'),
    text.replace('ℹ todo 0', ''), text.split('[TianGong test] 第 2/2')[0]]) {
    assert.equal(parse(bad).ok, false);
  }
});

test('G6 evidence: reject stale, mismatched, incomplete or uncleared reports even when the process returned zero', () => {
  const revision = { head: 'base', worktreeSha256: 'work', candidateTree: 'candidate' };
  const child = { gate: 'worktree', status: 'passed', platform: process.platform, node: process.version,
    startedAt: 12, completedAt: 20, revision, fixtureTests: 2, fixturesRemoved: 2,
    cleanup: { scratchRemoved: true, remainingFixtures: 0 },
    tests: { exitCode: 0, tests: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0, todo: 0 },
    cases: [{ status: 'passed', assertions: [{ status: 'passed' }] }] };
  function accept(changes = {}, options = {}) {
    const raw = Buffer.from(JSON.stringify({ ...child, ...changes }));
    return verifyChild(raw, { id: 'G1', sha: sha256(raw), startedAt: 10, completedAt: 21, revision, ...options });
  }
  assert.equal(accept().status, 'passed');
  assert.throws(() => accept({}, { sha: 'wrong' }), /checksum/);
  for (const patch of [{ startedAt: 1 }, { completedAt: 22 }, { gate: 'baseline' },
    { revision: { ...revision, candidateTree: 'changed' } }, { fixturesRemoved: 1 },
    { cleanup: { scratchRemoved: true, remainingFixtures: 1 } }, { tests: { ...child.tests, skipped: 1 } },
    { tests: { ...child.tests, exitCode: 2 } }, { cases: [] },
    { cases: [{ status: 'passed', assertions: [{ status: 'failed' }] }] }]) {
    assert.throws(() => accept(patch));
  }
});

test('G6 interval: audit committed, staged, unstaged and untracked paths exactly once, reject unread scope', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-g6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const write = file => writeFileSync(join(dir, file), '// synthetic\n');
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'src', 'ui'), { recursive: true });
  mkdirSync(join(dir, 'test'));
  write('tracked.mjs');
  function commit(message) {
    git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
  }
  git(dir, 'add', '--', 'tracked.mjs');
  commit('base');
  const base = git(dir, 'rev-parse', 'HEAD');
  write('src/ui/styles.css');
  git(dir, 'add', '--', 'src/ui/styles.css');
  commit('ui');
  write('staged.mjs');
  git(dir, 'add', '--', 'staged.mjs');
  writeFileSync(join(dir, 'tracked.mjs'), '// changed\n');
  write('test/untracked.test.mjs');
  const audit = () => runVerification(process.execPath,
    [resolve('scripts/ci-audit.mjs'), base, '--include-untracked'], { cwd: dir });
  const result = audit();
  assert.ok(result.ok);
  const info = JSON.parse(result.stdout);
  assert.equal(info.interval, 4);
  assert.equal(info.intervalUi, 1);
  assert.equal(info.untracked, 1);
  assert.equal(info.scanned, 4);
  write('unknown.binary');
  assert.equal(audit().ok, false);
});

test('G6 release: reject version drift, lockfile changes, extra MCP tools and upstream namesakes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = path => readFileSync(path, 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const old = structuredClone(lock);
  old.version = old.packages[''].version = '1.0.1';
  assert.ok(verifyReleaseLock(pkg, lock, old));
  assert.throws(() => verifyReleaseLock(pkg, { ...lock, version: '0.0.0' }, old), /drift/);
  lock.packages['node_modules/zod'].version = '0.0.0';
  assert.throws(() => verifyReleaseLock(pkg, lock, old), /graph/);
  const server = read('src/mcp/server.mjs');
  const previous = server.replace("'" + pkg.version + "'", "'0.1.0'");
  const verify = src => verifyMcpServer(previous, src, '0.1.0', pkg.version);
  assert.equal(verify(server).length, 10);
  assert.throws(() => verify(server.replace('memory_save', 'other_tool')), /MCP/);
  assert.throws(() => verify(server + '\n'), /source/);
  assert.throws(() => verify(server.replace("'" + pkg.version + "'", "'9.9.9'")), /version/);
  const notes = () => buildReleaseNotes(pkg.version, { rootDir: dir, strict: true });
  const section = body => '## v' + pkg.version + '\n\n' + body + '\n\n';
  const upstream = section('Upstream');
  const fork = section('猫猫骑龙 erii08110821/TianGong-cat-ride-dragon');
  const write = body => writeFileSync(join(dir, 'CHANGELOG.md'), body);
  write(fork + upstream);
  assert.doesNotMatch(notes(), /Upstream/);
  for (const input of [upstream, upstream + fork, '## v9.9.9\n\n' + fork]) {
    write(input);
    assert.throws(notes, /Fork/);
  }
});

test('G7 entry: reject missing opt-in, missing model and offline test processes before touching reports', () => {
  const run = (...args) => runVerification(process.execPath, ['--import', './test/helpers/isolate-tiangong-home.mjs',
    'test/helpers/m2-acceptance-runner.mjs', '--gate', 'codex-e2e', ...args]);
  for (const flags of [['--model', 'fixture'], ['--allow-real'], ['--allow-real', '--model', 'fixture']]) {
    const result = run(...flags);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

test('G7 commands: only a standalone verification command matches a shell receipt', () => {
  const cmd = 'node verify.mjs';
  const pwsh = '<USER_HOME>\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe';
  const desktop = '"' + pwsh + '" -Command \'' + cmd + "'";
  assert.notEqual(receiptCommand(desktop.replace('codex-runtimes', 'other')), cmd);
  assert.notEqual(receiptCommand(desktop + ' && echo ok'), cmd);
  for (const text of [cmd, desktop, '/bin/bash -lc \'' + cmd + "'", '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "' + cmd + '"']) {
    assert.equal(receiptCommand(text), cmd);
  }
  for (const text of ['echo ' + cmd, '/bin/sh -c "echo node verify.mjs"', 'pwsh -Command "node verify.mjs; exit 0"',
    'tool -Command "node verify.mjs"', 'pwsh -Command "node verify.mjs" extra']) {
    assert.notEqual(receiptCommand(text), cmd);
  }
});

test('G7 detached fixture: reject edits to the seed and remove the linked checkout on failure', async () => {
  const spawnFn = (bin, args, options) => {
    assert.equal(bin, 'fixture');
    const output = args.includes('--version') ? 'codex-cli 0.0.1' : 'Logged in using ChatGPT';
    return spawn(process.execPath, ['-e', 'console.log(' + JSON.stringify(output) + ')'], options);
  };
  const result = await runSample('R6-1', async f => {
    f.init({ 'src/one.txt': 'initial\n' });
    const source = git(f.ws, 'worktree', 'list', '--porcelain').split('\n')[0].slice('worktree '.length);
    assert.notEqual(resolve(source), resolve(f.ws));
    writeFileSync(join(source, 'src/one.txt'), 'independent change\n');
    assert.equal(f.read('src/one.txt'), 'initial\n');
    await f.step('audit', Promise.resolve({ exitCode: 0 }));
  }, { signal: new AbortController().signal, model: 'offline', spawnFn });
  assert.equal(result.status, 'failed');
  assert.equal(result.failure, 'seed-unchanged');
  assert.equal(result.cleanup.seedUnchanged, false);
  assert.equal(result.cleanup.detachedRemoved, true);
  assert.equal(result.cleanup.worktrees, 0);
  assert.equal(result.cleanup.removed, true);
  assert.equal(result.turns.length, 0);
});

test('G7 diagnostics: retain diff counts and violation categories without raw paths', () => {
  const record = diffEvidence({ receipt: { changedFiles: ['src/fixture', 'private-name'],
    diffStat: { filesChanged: 2, added: 1, modified: 1 }, scopeViolations: [
      { path: '.agents/private-name', reason: 'protected_or_sensitive_modified' },
      { path: 'private-name', reason: 'unknown-private-message' },
    ] } });
  assert.equal(record.files, 2);
  assert.equal(record.diff.modified, 1);
  assert.equal(record.violations[0].group, '.agents');
  assert.equal(record.violations[0].reason, 'protected_or_sensitive_modified');
  assert.equal(record.violations[1].reason, 'other');
  assert.doesNotMatch(JSON.stringify(record), /private/);
});

test('G7 cleanup: reject unowned resume and pending deletion, never delete ephemeral or closed sessions', async () => {
  const calls = [];
  const ledger = threadLedger(async id => {
    calls.push(id);
    return { ok: id === auto, exitCode: id === auto ? 0 : 1 };
  });
  const [auto, ephemeral, pending, other] = Array.from({ length: 4 }, () => crypto.randomUUID());
  assert.ok(ledger.started(auto, false));
  assert.ok(ledger.started(auto, false, true));
  ledger.started(ephemeral, true);
  assert.equal(ledger.started(other, false, true), false);
  ledger.started(pending, false);
  await ledger.close(other);
  await ledger.close(auto);
  const result = await ledger.finish();
  assert.deepEqual(calls, [auto, pending]);
  assert.equal(result.pending, 1);
  assert.equal(result.unknown, true);
  assert.equal(result.ephemeral, 1);
  assert.equal(result.automatic, 1);
  await assert.rejects(runReal(), /separate/);
});

test('G7 evidence: require exactly eight ordered cases from one clean round and candidate', () => {
  const revision = { head: '1'.repeat(40), tree: '2'.repeat(40), version: '0.2.0' };
  const round = 'a'.repeat(32), version = 'codex-cli fixture';
  function sample(id, names, steps, checks = [0]) {
    const linked = id.startsWith('R6-');
    const modes = id === 'R6-4' ? ['exec', 'exec'] : ['R6-2', 'T1'].includes(id) ? ['exec', 'resume'] : ['exec'];
    const results = {
      dispatch: ['dispatch', 0, 'IN_REVIEW'], draft: ['dispatch', 3, 'IN_REVIEW'], patch: ['dispatch', 0, 'PATCH_READY'],
      scope: ['dispatch', 3, 'SCOPE_VIOLATION'], revert: ['rollback', 0, 'SCOPE_REVERTED'],
      audit: ['audit', 0, 'IN_REVIEW'], resume: ['resume', 0, 'IN_REVIEW'], apply: ['apply', 0, 'APPLIED', [0]],
      approve: ['approve', 0, 'APPROVED'], rollback: ['rollback', 0, 'ROLLED_BACK'],
      conflict: ['apply', 4, undefined, undefined, 'worktree_dirty_inputs'],
      failure: ['apply', 1, 'APPLIED', [7], 'verification_failed'],
      denied: ['approve', 4, undefined, undefined, 'verification_failed'],
      preserve: ['rollback', 4, undefined, undefined, 'worktree_rollback_conflict'],
      stale: ['dispatch', 4, undefined, undefined, 'DRAGON_STALE_ATTEMPT'],
      bound: ['dispatch', 4, undefined, undefined, 'DRAGON_ALREADY_BOUND'],
    };
    const operations = steps.split(' ').map(key => {
      const [operation, exitCode, state, verify, reason] = results[key];
      return { operation, exitCode, state, verify, reason };
    });
    const labels = ['cli-login', 'isolated-before-trust', ...(linked ? ['detached-fixture'] : []),
      'trusted-only-fixture', ...names.split(' '), ...checks.map(() => 'independent-verification'), 'owned-turns'];
    if (linked || id === 'T3') labels.push(...operations.map(() => linked ? 'seed-unchanged' : 'cli-exit'));
    const automatic = id === 'R6-3' ? 0 : 1;
    const explicit = id === 'R6-4' ? 1 : 0;
    return { version, status: 'passed', operations, assertions: labels.map(id => ({ id, status: 'passed' })),
      checks: checks.map(exitCode => ({ expected: exitCode, exitCode })),
      turns: modes.map(mode => ({ mode, owned: true, completed: true, timedOut: false, cancelled: false, exitCode: 0 })),
      review: { files: id === 'T3' ? 1 : 2, round: modes.length, digest: 'b'.repeat(64), patchSha256: 'a'.repeat(64) },
      cleanup: { detachedRemoved: linked, seedUnchanged: linked, started: 1 + explicit, ephemeral: 1 - automatic,
        automatic, explicit, pending: 0, unknown: false, children: 0, locks: 0, worktrees: 0, removed: true,
        outcomes: Array.from({ length: automatic + explicit }, (_, i) => ({ automatic: i === 0, exitCode: 0 })) } };
  }
  const samples = [
    [sample('R6-1', 'in-review audit approved', 'dispatch audit approve')],
    [sample('R6-2', 'defect same-thread approved', 'draft resume approve', [1, 0])],
    [sample('R6-3', 'read-only patch-verified approved', 'patch apply approve')],
    [sample('R6-4', 'scope-violation restored fresh-thread preserved approved', 'scope revert resume approve')],
    [sample('R6-5', 'pending both-blocked one-time-bypass both-cleared', 'dispatch approve')],
    [sample('T1', 'outside-and-index source-not-written draft-in-checkout outside-and-index source-not-written ' +
      'thread-and-checkout-reused review-net-changes diff-verified outside-and-index source-not-written ' +
      'source-verified outside-and-index approved outside-and-index', 'draft resume audit apply approve')],
    [sample('T2', 'candidate review-net-changes diff-verified atomic-conflict discard-checkout',
      'dispatch audit conflict rollback', []),
    sample('T2', 'candidate review-net-changes diff-verified failed-source-check approval-denied preserve-second-edit full-rollback',
      'dispatch audit failure denied preserve rollback', [])],
    [sample('T3', 'plan-approved unauthorized reserved confirmed unique-binding review-net-changes diff-verified writeback ' +
      'handed-back pending-review planner-required accepted independent-review', 'stale dispatch bound audit apply approve')],
  ];
  const good = { revision, round, version, g6Sha256: 'f'.repeat(64), gate: 'codex-e2e', executor: 'official-cli', host: 'simulated',
    startedAt: 0, completedAt: 10, cases: ids.map((id, i) => ({
      id, round, revision, status: 'passed', startedAt: i, completedAt: i + 1, samples: samples[i],
    })) };
  assert.ok(verifyRound(good, revision));
  assert.throws(() => verifyRound({ ...good, g6Sha256: '' }, revision));
  for (const [i, group] of samples.entries()) {
    for (const j of group.keys()) {
      const report = structuredClone(good);
      report.cases[i].samples[j].assertions.splice(4, 1);
      assert.throws(() => verifyRound(report, revision));
    }
  }
  for (const mutate of [cases => cases.pop(), cases => { cases[1] = cases[0]; },
    cases => { cases[3].revision = { ...revision, head: 'other' }; }, cases => { cases[0].round = 'old'; },
    cases => { cases[6].samples.pop(); }, cases => { cases[0].samples[0].cleanup.removed = false; },
    cases => { cases[0].samples[0].cleanup.seedUnchanged = false; },
    cases => { cases[0].samples[0].cleanup.detachedRemoved = false; },
    cases => { cases[0].samples[0].checks.pop(); },
    cases => { cases[1].samples[0].turns[1].mode = 'exec'; },
    cases => { cases[2].samples[0].operations[1].verify = [1]; },
    cases => { cases[3].samples[0].cleanup.outcomes.pop(); },
    cases => { cases[4].samples[0].cleanup.outcomes[0].exitCode = 1; },
    cases => { cases[5].samples[0].review.digest = ''; },
    cases => { cases[5].samples[0].operations.reverse(); },
    cases => { cases[6].samples.reverse(); },
    cases => { cases[6].samples[1].operations[2].verify = [0]; },
    cases => { cases[6].samples[0].operations[2].reason = 'verification_failed'; },
    cases => { cases[7].samples[0].operations.at(-1).exitCode = 4; },
    cases => { cases[7].samples[0].assertions = cases[7].samples[0].assertions.filter(a => a.id !== 'independent-review'); },
    cases => { cases[1].samples[0].cleanup.pending = 1; }, cases => { cases[1].samples[0].turns.pop(); }]) {
    const report = structuredClone(good);
    mutate(report.cases);
    assert.throws(() => verifyRound(report, revision));
  }
});
