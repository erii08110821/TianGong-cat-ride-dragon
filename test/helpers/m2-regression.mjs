// G6 is a local, sequential run. Only reports produced by a process launched
// here are admissible. No external fork, host or real Codex task is involved.
import { isBuiltin } from 'node:module';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { buildSync } from 'esbuild';
import { fullTestSummary, npmCommand, runVerification } from '../../scripts/lib/verification.mjs';
import { releaseVersion, verifyDistribution } from '../../scripts/verify-distribution.mjs';
import { DEPLOY_FILES } from '../../src/core/release-package.mjs';
import { git, verifiedHistory, sha256 } from './m2-replay.mjs';

const gates = ['baseline', 'worktree', 'integration', 'blueprint', 'panel', 'distribution'];
const legacy = ['cli-guards', 'packaging', 'ui-rpc', 'audit', 'full-suite'];
const zero = ['fail', 'skipped', 'cancelled', 'todo'];
class GateFailure extends Error {}
function check(ok, reason) {
  if (!ok) throw new GateFailure(reason);
}

export function verifyCounts(tests) {
  check(tests?.exitCode === 0 && Number.isSafeInteger(tests.tests) && tests.tests > 0 &&
    tests.tests === tests.pass && zero.every(key => tests[key] === 0), 'incomplete test run');
}

export function verifyChild(raw, { id, sha, startedAt, completedAt, revision }) {
  check(sha256(raw) === sha, 'report checksum');
  const child = JSON.parse(raw);
  check(Number.isSafeInteger(child.startedAt) && Number.isSafeInteger(child.completedAt) &&
    child.startedAt >= startedAt && child.completedAt >= child.startedAt && child.completedAt <= completedAt,
  'stale child report');
  const cases = child.cases;
  check(Array.isArray(cases) && cases.length && cases.every(c => c.status === 'passed' &&
    Array.isArray(c.assertions) && c.assertions.length && c.assertions.every(a => a.status === 'passed')),
  'failed or empty assertions');
  const index = Number(id.slice(1));
  if (id.startsWith('R')) {
    check(child.environment === 'isolated' && child.scope === 'local' && child.kind === 'test' &&
      cases.flatMap(c => c.assertions).length === [9, 6, 7, 2, 3][index - 1], 'legacy evidence');
    return child;
  }

  check(child.status === 'passed' && !child.failure && child.gate === gates[index] &&
    child.platform === process.platform && child.node === process.version, 'unexpected gate');
  check(child.revision?.head === revision.head && child.revision.worktreeSha256 === revision.worktreeSha256 &&
    child.revision.candidateTree === revision.candidateTree, 'different candidate');
  verifyCounts(child.tests);
  check(child.cleanup?.scratchRemoved === true, 'child cleanup');
  if (id === 'G0') {
    check(child.buildExitCode === 0, 'G0 build');
    check(child.replay?.local?.cleaned && child.replay.local.trees.length === 3 &&
      child.cleanup.copies === 1 && child.cleanup.removed === 1, 'M1 replay');
    for (let i = 1; i <= 12; i++) {
      check(cases.some(c => c.id.startsWith(String(i).padStart(2, '0') + '-')), 'missing negative case');
    }
    check(cases.some(c => c.assertions.some(a => a.id.startsWith('zero reverse imports'))), 'core boundary test');
  } else {
    check(child.cleanup.remainingFixtures === 0 && child.fixtureTests > 0 &&
      child.fixturesRemoved >= child.fixtureTests, 'fixture cleanup');
  }
  return child;
}

export function verifyMcpServer(previous, current, from, to) {
  const tools = text => [...text.matchAll(/server\.registerTool\(\s*'([^']+)'/g)].map(m => m[1]);
  const names = tools(previous);
  check(names.length > 0 && JSON.stringify(names) === JSON.stringify(tools(current)), 'MCP tools changed');
  const fallback = version => "export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '" + version + "';";
  check(previous.split(fallback(from)).length === 2 &&
    current === previous.replace(fallback(from), fallback(to)), 'unexpected MCP source or version');
  return names;
}

export function verifySource(root) {
  const baseCommit = verifiedHistory(root).m1;
  const read = p => readFileSync(join(root, p));
  const names = [...git(root, 'ls-files', '-z').split('\0'),
    ...git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')].filter(Boolean);
  const text = names.filter(p => /\.(?:[cm]?[jt]sx?|css|html|md|ya?ml|sh|json)$/i.test(p));
  const bom = Buffer.from([239, 187, 191]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const file of text) {
    check(lstatSync(join(root, file)).isFile(), 'non-regular source file');
    const bytes = read(file);
    decoder.decode(bytes);
    check(!bytes.subarray(0, 3).equals(bom), 'unexpected BOM');
  }
  check(read('scripts/install.ps1').subarray(0, 3).equals(bom) && !read('scripts/install.sh').includes(13),
    'installer encoding');
  const rulesBytes = read('rules/AGENTS.md').length;
  check(rulesBytes <= 12_000 && read('AGENTS.md').length <= 12_000, 'rules budget');
  const manifest = JSON.parse(read('package.json'));
  check(manifest.license === 'GPL-3.0-only' && read('LICENSE').includes('GNU GENERAL PUBLIC LICENSE') &&
    read('README.md').includes(read('packages/cat-ride-dragon/LICENSE').toString().trim()), 'licenses');
  const base = JSON.parse(git(root, 'show', baseCommit + ':package.json'));
  check(JSON.stringify(base.dependencies) === JSON.stringify(manifest.dependencies), 'runtime dependencies');
  const entries = names.filter(p => /^(src\/(core|modules|sidecar)\/|packages\/cat-ride-dragon\/).*\.(?:mjs|js)$/.test(p));
  const { metafile } = buildSync({ absWorkingDir: root, entryPoints: entries, bundle: true, write: false,
    outdir: 'coverage/g6-source', platform: 'node', packages: 'external', format: 'esm', metafile: true, logLevel: 'silent' });
  const core = 'packages/cat-ride-dragon/';
  for (const [path, input] of Object.entries(metafile.inputs)) {
    for (const ref of input.imports) {
      if (ref.external) check(isBuiltin(ref.path), 'external runtime import');
      else if (path.startsWith(core)) check(ref.path.startsWith(core), 'reverse core import');
    }
  }

  const paths = ['rules/AGENTS.md', 'src/mcp', 'mcp_config.json'];
  const server = 'src/mcp/server.mjs';
  const changed = git(root, 'diff', '--name-only', baseCommit, '--', ...paths).split('\n').filter(Boolean);
  check(changed.every(path => path === server) && !git(root, 'diff', '--summary', baseCommit, '--', ...paths) &&
    !git(root, 'ls-files', '--others', '--exclude-standard', '--', ...paths), 'rules or MCP changed');
  const mcpTools = verifyMcpServer(git(root, 'show', baseCommit + ':' + server) + '\n',
    read(server).toString(), base.version, manifest.version);
  const skills = list => list.filter(p => /^skills\/[^/]+\/SKILL\.md$/.test(p)).sort();
  const baseline = skills(git(root, 'ls-tree', '--name-only', '-r', baseCommit, 'skills').split('\n'));
  check(JSON.stringify(skills(names)) === JSON.stringify(baseline), 'skill inventory');
  for (const path of baseline) {
    const header = s => s.match(/^---\n[\s\S]*?\n---\n/)?.[0];
    const current = header(read(path).toString());
    check(current && current === header(git(root, 'show', baseCommit + ':' + path)), 'skill header');
  }
  return { utf8Files: text.length, rulesBytes, installerBom: true, installShLf: true, skills: baseline.length,
    runtimeModules: entries.length, externalRuntimeImports: 0, reverseCoreImports: 0, mcpTools, newMcpTools: 0 };
}

export function runRegression({ root, out, scratch, report, revision, record }) {
  const evidence = mkdtempSync(join(out, 'g6-'));
  const before = git(root, 'worktree', 'list', '--porcelain');
  const files = readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.mjs')).length;
  report.version = releaseVersion();
  report.history = verifiedHistory(root);
  const baseCommit = report.base = report.history.m1;
  report.steps = [];
  report.evidence = relative(root, evidence);
  function step(id, action) {
    const info = { id, startedAt: Date.now(), status: 'failed' };
    report.steps.push(info);
    console.log('G6 start ' + id);
    try {
      const home = join(scratch, id.replace(':', '-'));
      mkdirSync(home);
      const env = { ...process.env, TMPDIR: home, TMP: home, TEMP: home, HOME: home, USERPROFILE: home,
        PLUGIN_DATA: join(home, 'data'), TIANGONG_HOME: join(home, 'tg'), TIANGONG_HOME_PER_DATA_DIR: '1',
        ANTIGRAVITY_APP_DATA_DIR: join(home, 'host'), ANTIGRAVITY_CDP_PORT_FILE: join(home, 'missing.port'),
        CLAUDE_CONFIG_DIR: join(home, 'no-claude'), CODEX_HOME: join(home, 'mock-cli') };
      const execute = (cmd, args) => {
        const res = runVerification(cmd, args, { cwd: root, env, timeout: 2_100_000 });
        info.exitCode = res.status;
        info.stdoutSha256 = sha256(res.stdout);
        return res;
      };
      action(info, execute);
      if ('exitCode' in info) check(info.exitCode === 0, 'process exit');
      const current = revision();
      check(current.head === report.revision.head && current.candidateTree === report.revision.candidateTree &&
        current.worktreeSha256 === report.revision.worktreeSha256, 'revision drift');
      info.status = 'passed';
    } catch (err) {
      info.failure = err instanceof GateFailure ? err.message : 'verification error';
      throw err;
    } finally {
      info.completedAt = Date.now();
      record(id, [['verified', info.status === 'passed']]);
      console.log(JSON.stringify({ id, status: info.status, exitCode: info.exitCode, tests: info.tests?.tests,
        elapsedMs: info.completedAt - info.startedAt, failure: info.failure, failedCases: info.tests?.failedCases }));
    }
  }

  function runChild(id, name) {
    step(id, (info, execute) => {
      const m2 = id.startsWith('G');
      const path = join(evidence, id + '.json');
      const args = m2 ? ['test/helpers/m2-acceptance-runner.mjs', '--gate', name]
        : ['test/helpers/p2-acceptance-runner.mjs', '--gate', name, '--report', path];
      const result = execute(process.execPath, args);
      const lines = result.stdout.trim().split(/\r?\n/);
      const last = lines.at(-1);
      const meta = m2 && last.startsWith('{') ? JSON.parse(last) : null;
      info.gate = name;
      info.sha256 = m2 ? meta?.sha256 : last.match(/^TG-ACCEPTANCE-V1 ([a-f0-9]{64})$/)?.[1];
      if (!m2) {
        info.operations = lines.filter(s => s.startsWith('{"operation":')).map(s => JSON.parse(s));
        const expected = { R1: ['unit'], R2: ['unit', 'unit'], R3: ['unit', 'unit'], R4: [],
          R5: ['build', 'test', 'build:release'] };
        check(JSON.stringify(info.operations.map(s => s.operation)) === JSON.stringify(expected[id]), 'legacy operations');
        for (const op of info.operations) {
          check(op.ok && op.exitCode === 0, 'legacy subprocess');
          if (op.operation === 'unit' || op.operation === 'test') verifyCounts(op);
        }
      }
      check(result.ok, 'child process exit');
      const raw = readFileSync(m2 ? join(out, 'm2-' + name + '.json') : path);
      const child = verifyChild(raw, { ...info, sha: info.sha256, completedAt: Date.now(), revision: report.revision });
      if (m2) {
        writeFileSync(path, raw, { flag: 'wx' });
        info.tests = child.tests;
        info.cleanup = { ...child.cleanup, fixturesRemoved: child.fixturesRemoved };
      }
      info.assertions = child.cases.flatMap(c => c.assertions).length;
      if (id === 'G0') {
        check(sha256(readFileSync(join(root, child.replay.manifest))) === child.replay.sha256, 'replay digest');
        check(JSON.stringify(JSON.parse(readFileSync(join(root, child.replay.manifest))).history) ===
          JSON.stringify(report.history), 'replay mapping');
        report.negativeCases = child.cases.filter(c => /^\d\d-/.test(c.id));
      }
      if (id === 'G5') {
        check(child.buildExitCode === 0 && child.distribution?.assets?.length === 3, 'G5 assets');
        report.distribution = child.distribution;
      }
      if (id === 'R5') {
        info.tests = info.operations[1];
        check(info.tests.files === files && info.tests.tests === report.tests.tests &&
          JSON.stringify(info.tests.batches) === JSON.stringify(report.tests.batches), 'full test counts differ');
        comparePackages(info);
      }
    });
  }

  function comparePackages(info) {
    const { summary } = verifyDistribution(join(root, 'release'));
    check(JSON.stringify(summary.assets) === JSON.stringify(report.distribution.assets) &&
      summary.version === report.distribution.version && summary.jsonBytes === report.distribution.jsonBytes,
    'release differs from G5');
    info.assets = summary.assets;
  }

  gates.forEach((gate, i) => runChild('G' + i, gate));
  step('build', (info, execute) => {
    check(execute(...npmCommand('build')).ok, 'build exit');
    const dist = DEPLOY_FILES.filter(path => path.startsWith('dist/')).concat('dist/sidebar-panel.js', 'dist/session-tabs.js');
    check(dist.every(path => lstatSync(join(root, path)).size > 0), 'build artifacts');
    info.files = dist.length;
  });
  step('test', (info, execute) => {
    const result = execute(...npmCommand('test'));
    report.tests = info.tests = fullTestSummary(result, files);
    verifyCounts(info.tests);
    check(result.ok && info.tests.ok, 'full test summary');
  });
  step('build:release', (info, execute) => {
    check(execute(...npmCommand('build:release')).ok, 'release build exit');
    comparePackages(info);
  });
  for (const cli of ['ui', 'hygiene']) {
    step(cli + '-audit', (info, execute) => {
      const res = execute(process.execPath, ['dist/' + cli + '-audit-cli.mjs', '--git-diff', '--json']);
      const audit = JSON.parse(res.stdout);
      check(res.ok && audit.ok && audit.exitCode === 0 && audit.summary.total === 0 && !audit.findings.length,
        'working tree audit');
      info.files = audit.scannedFiles.length;
      info.summary = audit.summary;
    });
  }
  step('interval', (info, execute) => {
    const result = execute(process.execPath, ['scripts/ci-audit.mjs', baseCommit, '--include-untracked']);
    const audit = info.audit = JSON.parse(result.stdout);
    check(result.ok && audit.base === baseCommit && audit.changed === audit.interval &&
      audit.untracked === report.revision.untracked && audit.interval > 0 && audit.intervalUi > 0 &&
      audit.special.includes('package-lock.json') && audit.scanned === audit.files && audit.ui === audit.uiScanned &&
      audit.block === 0 && audit.warn === 0 && audit.uiFindings === 0, 'interval audit');
  });
  step('notes', (info, execute) => {
    const path = join(evidence, 'release-notes.md');
    const result = execute(process.execPath, ['scripts/extract-release-notes.mjs', releaseVersion(), path, '--strict']);
    check(result.ok && existsSync(path) && lstatSync(path).size > 0, 'strict release notes');
    info.sha256 = sha256(readFileSync(path));
  });
  legacy.forEach((gate, i) => runChild('R' + (i + 1), gate));
  step('source', info => {
    info.checks = verifySource(root);
    check(before === git(root, 'worktree', 'list', '--porcelain'), 'worktree registrations');
    info.worktreesUnchanged = true;
  });
}
