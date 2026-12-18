// node test/helpers/m2-acceptance-runner.mjs --gate baseline|worktree|integration|blueprint|panel|distribution|regression [--fork <local bare repo>]
// No network or real Codex sessions. A missing fork is never counted as external evidence.
import './isolate-tiangong-home.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { git, sha256, verifyM1Replay } from './m2-replay.mjs';
import { releaseVersion } from '../../scripts/verify-distribution.mjs';
import { DEPLOY_FILES } from '../../src/core/release-package.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { values } = parseArgs({ options: { gate: { type: 'string' }, fork: { type: 'string' } } });
const worktree = values.gate === 'worktree';
const integration = values.gate === 'integration';
const blueprint = values.gate === 'blueprint';
const panel = values.gate === 'panel';
const distribution = values.gate === 'distribution';
const regression = values.gate === 'regression';
const fixtureGate = worktree ? 'G1' : integration ? 'G2' : blueprint ? 'G3' : panel ? 'G4' : distribution ? 'G5' : '';
if (!fixtureGate && !regression && values.gate !== 'baseline') throw new Error('Unknown local acceptance gate');
if (values.gate !== 'baseline' && values.fork) throw new Error('--fork applies to baseline only');
const files = distribution ? [
  'test/cat-ride-dragon-distribution.test.mjs', 'test/cat-ride-dragon-foundation.test.mjs',
  'test/mcp-and-bundle.test.mjs', 'test/policy-drift.test.mjs', 'test/updater.test.mjs',
] : panel ? [
  'test/cat-ride-dragon-panel.test.mjs', 'test/settings-panel.test.mjs', 'test/cat-ride-dragon-ui.test.mjs',
  'test/diagnostic-export.test.mjs', 'test/cat-ride-dragon-guards.test.mjs', 'test/cat-ride-dragon-foundation.test.mjs',
] : blueprint ? [
  'test/cat-ride-dragon-blueprint.test.mjs', 'test/blueprint.test.mjs', 'test/blueprint-evidence.test.mjs',
  'test/engineering-dispatch-v2.test.mjs', 'test/engineering-recovery.test.mjs', 'test/engineering-review.test.mjs',
  'test/cat-ride-dragon-guards.test.mjs', 'test/cat-ride-dragon-ui.test.mjs',
] : integration ? [
  'test/cat-ride-dragon-integration.test.mjs', 'test/cat-ride-dragon-foundation.test.mjs', 'test/cat-ride-dragon-ui.test.mjs',
] : worktree ? ['test/cat-ride-dragon-worktree.test.mjs'] : [
  'cat-ride-dragon-foundation', 'cat-ride-dragon-core', 'cat-ride-dragon-guards', 'cat-ride-dragon-ui',
  'cat-ride-dragon-m2a', 'blueprint', 'blueprint-evidence', 'updater',
].map(name => 'test/' + name + '.test.mjs');

const checks = distribution ? [
  ['bundle', 'G5 package:', 'fork-meta 与发行版本身份契约'],
  ['negative', 'G5 manifest:', 'G5 zip:', 'updater & release-package:', 'updater E2E:'],
  ['ci', 'G5 workflow:', 'G5 subprocess:'],
  ['docs', 'G5 docs:', '站内文档链接回归'],
] : panel ? [
  ['counts', 'G4 paging:', 'G4 archive:'],
  ['read-only', 'G4 saturation:', 'G4 cache:', 'G4 partial:'],
  ['status-card', 'G4 card:', 'G4 lifecycle:', 'settings-panel: 静态模板 AST'],
  ['settings', 'cat-ride-dragon UI: DOM AST', 'M2-C worktree policy', 'M2-A private policy'],
  ['sidecar', 'cat-ride-dragon RPC: doctor', 'cat-ride-dragon RPC: runs', 'POST /rpc 鉴权与 W4'],
  ['diagnostics', 'G4 privacy:', 'cat-ride-dragon 诊断脱敏', 'panel.exportDiagnostics 扩展脱敏'],
  ['guard-ownership', '[conversation-isolation]', '[stop-outside-qg-shortcircuit]', '[commit-gate]'],
] : blueprint ? [
  ['plan', 'G3 plan:', 'G3 amendment:', '旧图保持原指纹', 'cat-ride-dragon UI: DOM AST'],
  ['lease', 'G3 reservation:', 'G3 authorization:', '同批资源与读写冲突全量原子拒绝'],
  ['authorization', 'G3 revocation:', 'G3 generation:', '[coordinator-lock-gate]: a switch', '[coordinator-lock-gate]: compound'],
  ['handoff', 'G3 delivery:', 'G3 interruption:'],
  ['evidence', 'G3 evidence:', 'G3 identity:', '受控审改转修权'],
  ['recovery', 'G3 rollback:', 'G3 preflight:'],
  ['native-isolation', 'Swarm 新版 worker', '主规划已创建同 ID 子代理', '只读及沙箱子代理'],
] : integration ? [
  ['net-changes', 'G2 net:', 'G2 fresh:'],
  ['review', 'G2 review:', 'G2 restrictions:'],
  ['authorization', 'G2 authorization:', 'G2 conflicts:'],
  ['verification', 'G2 receipts:', 'G2 verification:', 'G2 postcheck:'],
  ['recovery', 'G2 rollback:', 'G2 interruption:', 'G2 crash:'],
  ['configuration', 'M2-C worktree policy', 'cat-ride-dragon UI: DOM AST'],
] : worktree ? [
  ['execution', 'G1 isolation:'],
  ['preflight', 'G1 preflight:', 'G1 inputs:', 'G1 checkout screening:'],
  ['locks', 'G1 occupancy:', 'G1 checks:'],
  ['recovery', 'G1 cancellation:', 'G1 failures:', 'G1 scope:'],
  ['cleanup-safety', 'G1 deltas:', 'G1 ownership:'],
] : [
  ['01-context', 'BUILTIN_DENY_READ_GLOBS has', 'TaskContract rejects traversal'],
  ['02-protected-paths', 'TaskContract rejects traversal'],
  ['03-policy', 'project-policy: 原有 10 键', 'M2-A private policy'],
  ['04-contract', 'clampContractToPolicy rejects loosening'],
  ['05-disabled-trust-lock', 'gates: disabled, untrusted workspace'],
  ['06-stale-lock', 'stale_lock_recovered marks crashed run'],
  ['07-copy', 'independent copyFileSync backup'],
  ['08-rollback', 'two-phase rollback aborts'],
  ['09-ignored', '.gitignore-ignored'],
  ['10-pending', '[stop-outside-qg-shortcircuit]', '[commit-gate]', '[conversation-isolation]'],
  ['11-cancel', 'dual-PID cancel kills childPid'],
  ['12-jsonl', 'forged command receipt self-report'],
  ['compatibility', 'settings: 老配置迁移', 'updater & release-package:', 'updater E2E:', '旧图保持原指纹',
    'cat-ride-dragon 诊断脱敏', 'cat-ride-dragon RPC: doctor', 'cat-ride-dragon RPC: runs',
    '[cli-entry]', 'patch-only full flow', 'Q4 review threshold', 'zero reverse imports'],
  ['G3-denials', '[coordinator-lock-gate]: a switch', '[coordinator-lock-gate]: locked CLI',
    '[coordinator-lock-gate]: recheck', '[coordinator-lock-gate]: compound',
    'Swarm 新版 worker', '主规划已创建同 ID 子代理', '只读及沙箱子代理'],
  ['worktree-spike', 'M2-A binary replay', 'M2-A detached worktree', 'M2-A unavailable worktree'],
];

function record(id, assertions) {
  const items = assertions.map(([name, ok]) => ({ id: name, status: ok ? 'passed' : 'failed' }));
  const status = items.length && items.every(item => item.status === 'passed') ? 'passed' : 'failed';
  report.cases.push({ id, status, assertions: items });
}

function revision() {
  const head = git(root, 'rev-parse', 'HEAD');
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  const changes = git(root, 'diff', '--name-only', '-z', 'HEAD').split('\0');
  if ([...changes, ...untracked].some(path => /(?:^|\/)(?:\.env(?:\.|$)|auth\.json$)/i.test(path))) {
    throw new Error('Sensitive paths are outside the acceptance scope');
  }
  const extra = untracked.map(path => {
    const file = join(root, path);
    if (!lstatSync(file).isFile()) throw new Error('Untracked entry is not a regular file');
    return path + '\0' + sha256(readFileSync(file));
  }).join('\0');
  const diff = git(root, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', 'HEAD');
  const candidateTree = !untracked.length && !git(root, 'diff', '--name-only') ? git(root, 'write-tree') : null;
  return { head, candidateTree, worktreeSha256: sha256(head + '\0' + diff + '\0' + extra), untracked: untracked.length };
}

const report = {
  gate: values.gate, startedAt: Date.now(), platform: process.platform, arch: process.arch,
  node: process.version, git: git(root, '--version'), revision: revision(), cases: [],
};
const out = join(root, 'coverage', 'm2-reports');
mkdirSync(out, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), 'tg-m2-' + values.gate + '-'));
function verifyReplay() {
  const replay = verifyM1Replay(root, join(root, 'coverage', 'm2-replay'), values.fork);
  report.replay = {
    manifest: relative(root, join(replay.dir, 'manifest.json')), sha256: replay.sha256,
    baseTree: replay.baseTree, local: replay.local, fork: replay.fork || null,
  };
  for (const [name, run] of [['zip', replay.local], ['fork', replay.fork]]) {
    if (!run) continue;
    record('replay-' + name, replay.steps.map((step, i) => [step.commit, run.trees[i] === step.tree]));
  }

}

function runGateTests() {
  if (!fixtureGate) verifyReplay();
  // G0 updater fixtures collect the distribution, including on a clean clone.
  if (!fixtureGate || distribution) {
    const build = spawnSync(process.execPath, ['scripts/build.mjs'], {
      cwd: root, timeout: 300_000, windowsHide: true, encoding: 'utf8',
    });
    report.buildExitCode = build.status ?? 1;
    record('build', [['fresh-build', !build.error && build.status === 0]]);
    if (build.error || build.status !== 0) throw new Error('Build failed');
  }
  const result = spawnSync(process.execPath, [
    '--import', './test/helpers/isolate-tiangong-home.mjs', '--test', '--test-reporter=tap', ...files,
  ], {
    cwd: root, encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    env: {
      ...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch, CODEX_HOME: join(scratch, 'fake-home'),
      ANTIGRAVITY_CDP_PORT_FILE: join(scratch, 'nonexistent.port'),
    },
  });
  if (result.error) throw result.error;
  const tap = result.stdout;
  if (distribution) {
    const metadata = tap.match(/^# G5 artifacts (.+)$/m)?.[1];
    const pkg = metadata && JSON.parse(metadata);
    report.distribution = pkg;
    record('artifacts', [
      ['identity', pkg?.version === releaseVersion() && pkg?.forkOrigin === 'cat-ride-dragon'],
      ['manifest', pkg?.fileCount === DEPLOY_FILES.length && pkg?.skills > 0],
      ['checksums', pkg?.assets.length === 3 && pkg.assets.every(a => a.bytes > 0 && /^[0-9a-f]{64}$/.test(a.sha256))],
      ['budgets', pkg?.assets[0].bytes <= 16 * 1024 * 1024 && pkg.jsonBytes > 0 && pkg.jsonBytes <= 24 * 1024 * 1024],
    ]);
  }
  if (fixtureGate) report.fixturesRemoved = tap.split('# ' + fixtureGate + ' fixture removed').length - 1;
  const count = key => Number(tap.match(new RegExp('^# ' + key + ' (\\d+)$', 'm'))?.[1]);
  const tests = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(key => [key, count(key)]));
  report.tests = { ...tests, files, exitCode: result.status, tapSha256: sha256(tap) };
  const passed = [...tap.matchAll(/^\s*ok \d+ - (.+)$/gm)].map(m => m[1]);
  if (fixtureGate) report.fixtureTests = passed.filter(title => title.startsWith(fixtureGate + ' ')).length;
  for (const [id, ...names] of checks) {
    record(id, names.map(name => {
      const title = passed.find(s => s.includes(name));
      return [title || name, Boolean(title)];
    }));
  }
  record('suite', [
    ['process-exit', result.status === 0], ['tests', tests.tests > 0 && tests.tests === tests.pass],
    ...['fail', 'cancelled', 'skipped', 'todo'].map(key => [key, tests[key] === 0]),
    ['same-revision', report.revision.worktreeSha256 === revision().worktreeSha256],
  ]);
  if (result.status !== 0) report.failure = distribution
    ? (tap.match(/^not ok \d+ - (G5 [a-z-]+):/m)?.[1] || 'distribution tests failed')
    : tap.match(/^\s*not ok \d+ - .+$/m)?.[0]?.trim() || 'test process failed';
}

try {
  if (regression) {
    const { runRegression } = await import('./m2-regression.mjs');
    runRegression({ root, out, scratch, report, revision, record });
  } else runGateTests();
} catch (error) {
  report.failure = regression ? 'G6 failed at ' + (report.steps?.at(-1)?.id || 'initialization')
    : String(error.message).split('\n')[0];
} finally {
  const remaining = readdirSync(scratch).filter(name => name.startsWith('tg-' + fixtureGate + ' ')).length;
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    report.failure ||= 'Unable to clean temporary test directory';
  }
  const copies = [report.replay?.local, report.replay?.fork].filter(Boolean);
  report.cleanup = { copies: copies.length, removed: copies.filter(c => c.cleaned).length, scratchRemoved: !existsSync(scratch) };
  if (fixtureGate) report.cleanup.remainingFixtures = remaining;
  record('cleanup', [regression ? ['child-gates', report.steps?.length > 0 && report.steps.every(step => step.status === 'passed')]
    : fixtureGate ? [distribution ? 'package-fixtures' : 'worktree-fixtures', remaining === 0 && report.fixtureTests > 0
    && report.fixturesRemoved >= report.fixtureTests]
    : ['copies', copies.length > 0 && copies.every(c => c.cleaned)], ['scratch', report.cleanup.scratchRemoved]]);
  const failed = report.cases.filter(c => c.status !== 'passed');
  report.status = !report.failure && !failed.length ? 'passed' : 'failed';
  report.completedAt = Date.now();
  const json = JSON.stringify(report, null, 2) + '\n';
  const path = join(out, 'm2-' + values.gate + '.json');
  writeFileSync(path, json);
  writeFileSync(path + '.sha256', sha256(json) + '\n');
  console.log(JSON.stringify({ status: report.status, tests: report.tests?.tests, cases: report.cases.length,
    failed, failure: report.failure, path, sha256: sha256(json) }));
  if (report.status !== 'passed') process.exitCode = 1;
}
