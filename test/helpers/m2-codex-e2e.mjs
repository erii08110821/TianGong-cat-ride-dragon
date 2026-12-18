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
const counts = [1, 2, 1, 2, 1, 2, 1, 1];
function candidate() {
  assert.equal(git(root, 'status', '--porcelain'), '', 'clean checkout required');
  return { head: git(root, 'rev-parse', 'HEAD'), tree: git(root, 'rev-parse', 'HEAD^{tree}'), version: releaseVersion() };
}

export function verifyRound(report, expected) {
  const { revision, round, startedAt, completedAt } = report;
  assert.deepEqual(revision, expected);
  assert.match(round, /^[a-f0-9]{32}$/);
  assert.equal(report.gate, 'codex-e2e');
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
    for (const s of c.samples) {
      assert.ok(!s.failure && s.status === 'passed' && s.version === report.version && clean(s.cleanup));
      assert.ok(s.assertions.length > 0 && s.assertions.every(a => a.status === 'passed'));
      assert.ok(s.operations.length && s.operations.every(o => Number.isInteger(o.exitCode)));
      assert.ok(s.turns.length === counts[i] && s.turns.every(t =>
        t.exitCode === 0 && t.completed && t.owned && !t.timedOut && !t.cancelled));
      assert.equal(s.cleanup.started, i === 3 ? 2 : 1);
      assert.equal(s.cleanup.ephemeral, i === 2 ? 1 : 0);
      assert.ok(s.checks.every(c => c.expected === c.exitCode));
      if (i < 5) assert.ok(s.cleanup.detachedRemoved && s.cleanup.seedUnchanged);
      if (i >= 5) assert.match(s.review.patchSha256, /^[a-f0-9]{64}$/);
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
