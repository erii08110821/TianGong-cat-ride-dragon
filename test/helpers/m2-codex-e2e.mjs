// Explicit local process only. No test preload and no CI entry point.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { git, sha256 } from './m2-replay.mjs';
import { clean, runSample } from './codex-fixture.mjs';
import { scenarios, legacyNames } from './codex-scenarios.mjs';
import { releaseVersion, verifyDistribution } from '../../scripts/verify-distribution.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = join(root, 'coverage', 'm2-reports');
export const ids = ['R6-1', 'R6-2', 'R6-3', 'R6-4', 'R6-5', 'T1', 'T2', 'T3'];
// Keep the two T2 paths distinct. An exit code indicating refusal is meaningful
// only for the intended operation and reason, in the expected order.
const dispatch = ['dispatch', 0, 'IN_REVIEW'];
const draft = ['dispatch', [0, 3], 'IN_REVIEW'];
const audit = ['audit', 0, 'IN_REVIEW'];
const resume = ['resume', 0, 'IN_REVIEW'];
const apply = ['apply', 0, 'APPLIED', [0]];
const approve = ['approve', 0, 'APPROVED'];
const rollback = ['rollback', 0, 'ROLLED_BACK'];
const refused = (op, reason) => [op, 4, undefined, undefined, reason];
const requirements = {
  'R6-1': { steps: [dispatch, audit, approve], assertions: ['in-review', 'audit', 'approved'] },
  'R6-2': { steps: [draft, resume, approve], assertions: ['defect', 'same-thread', 'approved'],
    checks: [1, 0], turns: ['exec', 'resume'] },
  'R6-3': { steps: [['dispatch', 0, 'PATCH_READY'], apply, approve],
    assertions: ['read-only', 'patch-verified', 'approved'] },
  'R6-4': { steps: [['dispatch', 3, 'SCOPE_VIOLATION'], ['rollback', 0, 'SCOPE_REVERTED'], resume, approve],
    assertions: ['scope-violation', 'restored', 'fresh-thread', 'preserved', 'approved'], turns: ['exec', 'exec'] },
  'R6-5': { steps: [dispatch, approve], assertions: ['pending', 'both-blocked', 'one-time-bypass', 'both-cleared'] },
  T1: { steps: [draft, resume, audit, apply, approve], turns: ['exec', 'resume'],
    assertions: ['outside-and-index', 'source-not-written', 'draft-in-checkout', 'outside-and-index',
      'source-not-written', 'thread-and-checkout-reused', 'review-net-changes', 'diff-verified', 'outside-and-index',
      'source-not-written', 'source-verified', 'outside-and-index', 'approved', 'outside-and-index'] },
  T2: [
    { steps: [dispatch, audit, refused('apply', 'worktree_dirty_inputs'), rollback], checks: [],
      assertions: ['candidate', 'review-net-changes', 'diff-verified', 'atomic-conflict', 'discard-checkout'] },
    { steps: [dispatch, audit, ['apply', 1, 'APPLIED', [7], 'verification_failed'],
      refused('approve', 'verification_failed'), refused('rollback', 'worktree_rollback_conflict'), rollback],
      checks: [], assertions: ['candidate', 'review-net-changes', 'diff-verified', 'failed-source-check',
        'approval-denied', 'preserve-second-edit', 'full-rollback'] },
  ],
  T3: { steps: [refused('dispatch', 'DRAGON_STALE_ATTEMPT'), dispatch, refused('dispatch', 'DRAGON_ALREADY_BOUND'),
    audit, apply, approve], assertions: ['plan-approved', 'unauthorized', 'reserved', 'confirmed', 'unique-binding',
    'review-net-changes', 'diff-verified', 'writeback', 'handed-back', 'pending-review', 'planner-required',
    'accepted', 'independent-review'] },
};

function verifySample(id, index, s) {
  const { steps, assertions, checks = [0], turns = ['exec'] } = id === 'T2' ? requirements.T2[index] : requirements[id];
  const linked = id.startsWith('R6-');
  const names = s.assertions.map(a => a.id);
  const count = name => names.filter(n => n === name).length;
  assert.ok(s.assertions.every(a => a.status === 'passed'));
  assert.equal(count('independent-verification'), checks.length);
  assert.equal(count('seed-unchanged'), linked ? steps.length : 0);
  assert.equal(count('cli-exit'), id === 'T3' ? steps.length : 0);
  assert.deepEqual(names.filter(n => !['independent-verification', 'seed-unchanged', 'cli-exit'].includes(n)),
    ['cli-login', 'isolated-before-trust', ...(linked ? ['detached-fixture'] : []), 'trusted-only-fixture',
      ...assertions, 'owned-turns']);
  assert.equal(s.operations.length, steps.length);
  for (const [i, [operation, code, state, verify, reason]] of steps.entries()) {
    const actual = s.operations[i];
    assert.equal(actual.operation, operation);
    assert.ok(Array.isArray(code) ? code.includes(actual.exitCode) : actual.exitCode === code);
    assert.equal(actual.state, state);
    if (verify) assert.deepEqual(actual.verify, verify);
    if (reason) assert.equal(actual.reason, reason);
  }
  assert.deepEqual(s.checks, checks.map(exitCode => ({ expected: exitCode, exitCode })));
  assert.deepEqual(s.turns.map(t => t.mode), turns);
  assert.ok(s.turns.every(t => !t.failure && t.exitCode === 0 && t.completed === true && t.owned === true &&
    t.timedOut === false && t.cancelled === false));
  const c = s.cleanup;
  assert.ok(clean(c));
  assert.equal(c.started, id === 'R6-4' ? 2 : 1);
  assert.equal(c.ephemeral, id === 'R6-3' ? 1 : 0);
  // An unsuccessful automatic attempt can be recovered by explicit cleanup.
  assert.ok(c.outcomes.every(o => o.automatic === true || (o.automatic === false && o.exitCode === 0)));
  assert.ok(c.outcomes.filter(o => o.automatic).length <= c.started - c.ephemeral);
  for (const kind of ['automatic', 'explicit']) {
    assert.equal(c[kind], c.outcomes.filter(o => o.automatic === (kind === 'automatic') && o.exitCode === 0).length);
  }
  if (linked) assert.ok(c.detachedRemoved === true && c.seedUnchanged === true);
  else {
    assert.equal(s.review.round, turns.length);
    assert.equal(s.review.files, id === 'T3' ? 1 : 2);
    assert.match(s.review.digest, /^[a-f0-9]{64}$/);
    assert.match(s.review.patchSha256, /^[a-f0-9]{64}$/);
  }
}

function candidate() {
  assert.equal(git(root, 'status', '--porcelain'), '', 'clean checkout required');
  return { head: git(root, 'rev-parse', 'HEAD'), tree: git(root, 'rev-parse', 'HEAD^{tree}'), version: releaseVersion() };
}

export function verifyRound(report, expected) {
  const { revision, round, startedAt, completedAt } = report;
  assert.deepEqual(revision, expected);
  assert.match(round, /^[a-f0-9]{32}$/);
  assert.equal(report.gate, 'codex-e2e');
  assert.match(report.g6Sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.executor, 'official-cli');
  assert.equal(report.host, 'simulated');
  assert.ok(!report.failure && report.version && report.cases.length === ids.length);
  let previous = startedAt;
  for (const [i, c] of report.cases.entries()) {
    assert.equal(c.id, ids[i]);
    assert.equal(c.round, round);
    assert.deepEqual(c.revision, expected);
    assert.ok(c.startedAt >= previous && c.completedAt >= c.startedAt && c.completedAt <= completedAt);
    previous = c.completedAt;
    assert.equal(c.status, 'passed');
    assert.equal(c.samples.length, scenarios[i].length);
    for (const [index, s] of c.samples.entries()) {
      assert.ok(!s.failure && s.status === 'passed' && s.version === report.version);
      verifySample(c.id, index, s);
    }
  }
  return true;
}

function requireG6(revision) {
  const path = join(out, 'm2-regression.json');
  const raw = readFileSync(path);
  const g6 = JSON.parse(raw);
  const digest = sha256(raw);
  assert.equal(readFileSync(path + '.sha256', 'utf8').trim(), digest);
  assert.ok(g6.gate === 'regression' && g6.status === 'passed' && !g6.failure && g6.cleanup.scratchRemoved);
  assert.deepEqual(g6.revision, { head: revision.head, candidateTree: revision.tree,
    worktreeSha256: sha256(revision.head + '\0\0'), untracked: 0 });
  assert.equal(g6.node, process.version);
  assert.equal(g6.distribution.version, revision.version);
  assert.deepEqual(g6.distribution.assets, verifyDistribution(join(root, 'release')).summary.assets);
  assert.deepEqual(g6.steps.filter(s => s.status === 'passed').map(s => s.id), [
    'G0','G1','G2','G3','G4','G5','build','test','build:release','ui-audit','hygiene-audit','interval','notes',
    'R1','R2','R3','R4','R5','source',
  ]);
  return digest;
}

export async function runReal({ legacy = false, model = '' } = {}) {
  if (globalThis.__tiangongTestHomeIsolated || process.env.CI || (model && !/^[a-zA-Z0-9._-]{1,64}$/.test(model))) {
    throw Error('Real acceptance requires a separate local CLI process');
  }
  if (!legacy && !model) throw Error('Specify an authorized CLI model with --model');
  const report = { gate: legacy ? 'R6' : 'codex-e2e', round: randomBytes(16).toString('hex'), model,
    executor: 'official-cli', host: 'simulated', startedAt: Date.now(), node: process.version,
    git: git(root, '--version'), platform: process.platform, arch: process.arch, cases: [], status: 'failed' };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, interrupt);
  let stage = 'preflight';
  try {
    const revision = report.revision = candidate();
    if (!legacy) report.g6Sha256 = requireG6(revision);
    for (let i = 0; i < (legacy ? legacyNames.length : ids.length); i++) {
      controller.signal.throwIfAborted();
      const c = { id: ids[i], round: report.round, revision: candidate(), startedAt: Date.now(), samples: [], status: 'failed' };
      assert.deepEqual(c.revision, revision);
      report.cases.push(c);
      stage = c.id;
      console.log('Starting ' + c.id);
      for (const scenario of scenarios[i]) {
        const sample = await runSample(c.id, scenario, { model, signal: controller.signal });
        c.samples.push(sample);
        report.version ||= sample.version;
        c.completedAt = Date.now();
        if (sample.status !== 'passed' || sample.version !== report.version) throw Error(stage);
        if (!legacy) verifySample(c.id, c.samples.length - 1, sample);
      }
      assert.deepEqual(candidate(), revision);
      c.status = 'passed';
      console.log(c.id + ' passed');
    }
    report.completedAt = Date.now();
    if (!legacy) verifyRound(report, revision);
    controller.signal.throwIfAborted();
    report.status = 'passed';
  } catch {
    report.failure = controller.signal.aborted ? 'interrupted' : stage;
    report.completedAt = Date.now();
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
    mkdirSync(out, { recursive: true });
    const file = join(out, legacy ? 'r6-codex-e2e.json' : 'm2-codex-e2e.json');
    const raw = JSON.stringify(report, null, 2) + '\n';
    writeFileSync(file, raw);
    writeFileSync(file + '.sha256', sha256(raw) + '\n');
    console.log(JSON.stringify({ status: report.status, failure: report.failure, sha256: sha256(raw) }));
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'allow-real': { type: 'boolean' }, model: { type: 'string' } } });
  if (!values['allow-real']) throw Error('Explicit authorization for model usage and temporary repository trust required');
  const report = await runReal({ model: values.model });
  if (report.status !== 'passed') process.exitCode = 1;
}
