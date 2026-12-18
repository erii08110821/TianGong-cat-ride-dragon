import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fullTestSummary, runVerification } from '../scripts/lib/verification.mjs';
import { verifyReleaseLock } from '../scripts/lib/release-lock.mjs';
import { buildReleaseNotes } from '../scripts/extract-release-notes.mjs';
import { verifyMcpServer, verifyChild } from './helpers/m2-regression.mjs';
import { git, sha256 } from './helpers/m2-replay.mjs';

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
