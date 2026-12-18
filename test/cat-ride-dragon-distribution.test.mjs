import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  buildZipFromBundle, collectReleaseBundle, DEPLOY_FILES, encodeReleaseBundle, MAX_BUNDLE_RAW_BYTES,
  MAX_BUNDLE_UNZIPPED_BYTES, releaseBundleFilename, releaseZipFilename, sha256Hex,
} from '../src/core/release-package.mjs';
import { releaseVersion, verifyDistribution, verifyZip } from '../scripts/verify-distribution.mjs';
import { npmCommand, runVerification, testSummary } from '../scripts/lib/verification.mjs';
import { buildReleaseNotes } from '../scripts/extract-release-notes.mjs';
import { FORK_REPOSITORY } from '../src/core/fork-meta.mjs';

const version = releaseVersion();
const root = process.cwd();
const gzipName = releaseBundleFilename(version);
const zipName = releaseZipFilename(version);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-G5 中文 '));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    assert.equal(existsSync(dir), false);
    t.diagnostic('G5 fixture removed');
  });
  return dir;
}

function node(cwd, args, input = '') {
  const home = join(cwd === root ? dirname(args[1]) : dirname(cwd), 'profile');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMP: tmpdir(), TEMP: tmpdir(), TMPDIR: tmpdir(),
    HOME: home, USERPROFILE: home, PLUGIN_ROOT: cwd, PLUGIN_DATA: join(home, 'data'),
    TIANGONG_HOME: join(home, 'tiangong'), CODEX_HOME: join(home, 'mock-cli'),
    ANTIGRAVITY_APP_DATA_DIR: join(home, 'host'), ANTIGRAVITY_CDP_PORT_FILE: join(home, 'missing.port'),
    CLAUDE_CONFIG_DIR: join(home, 'mock-host'), TIANGONG_SIDECAR_NO_AUTOSTART: '1',
  };
  const proc = spawnSync(process.execPath, ['--no-global-search-paths', ...args], {
    cwd, encoding: 'utf8', input, timeout: 60_000, windowsHide: true, env,
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr.slice(0, 1500));
  return proc.stdout;
}

test('G5 package: fresh three assets, independent ZIP, CLI, hook, isolated Sidecar RPC and shutdown', t => {
  const dir = fixture(t);
  const out = join(dir, 'release');
  node(root, ['scripts/build-release.mjs', out]);
  assert.deepEqual(readdirSync(out).sort(), [gzipName, gzipName + '.sha256', zipName].sort());
  const { summary, files } = verifyDistribution(out);
  assert.ok(summary.jsonBytes <= 24 * 1024 * 1024 && summary.assets[0].bytes <= 16 * 1024 * 1024);
  assert.equal(files.size, DEPLOY_FILES.length);
  const plugin = join(dir, 'tiangong');
  mkdirSync(plugin);
  assert.deepEqual(readdirSync(plugin), []);
  let skills = 0;
  for (const [path, data] of files) {
    const target = join(plugin, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
    assert.ok(readFileSync(target).equals(data));
    if (path.endsWith('/SKILL.md')) {
      const name = path.split('/')[1];
      assert.match(data.toString(), /^---\r?\n[\s\S]*?\r?\n---\r?\n/);
      assert.ok(data.toString().includes('name: ' + name), name);
      skills++;
    }
  }
  assert.ok(skills && existsSync(join(plugin, 'skills/ride-dragon/SKILL.md')));
  const cli = JSON.parse(node(plugin, ['dist/catdragon-cli.mjs', 'status', '--json']));
  assert.ok(cli.ok && cli.exitCode === 0);
  assert.deepEqual(cli.runs, []);
  const hook = JSON.parse(node(plugin, ['dist/hook-dispatch.mjs', 'PreToolUse'], '{"toolName":"read_file","toolInput":{}}\n'));
  assert.equal(hook.decision, 'allow');
  const probe = readFileSync('test/helpers/m2-distribution-smoke.mjs', 'utf8');
  assert.match(node(plugin, ['--input-type=module'], probe), /sidecar: rpc and shutdown verified/);
  assert.ok(!existsSync(join(plugin, 'node_modules')));
  assert.ok(!readdirSync(join(dir, 'profile'), { recursive: true }).some(p => p.endsWith('sidecar.lock')));
  t.diagnostic('G5 artifacts ' + JSON.stringify({ ...summary, skills }));
});

test('G5 manifest: reject stale checksum, foreign origin, damaged manifest, wrong repository and size overflow', t => {
  const dir = fixture(t);
  const original = collectReleaseBundle(root);
  const plugin = original.files.find(f => f.path === 'plugin.json');
  const small = { ...original, files: original.files.map(f => f.path.startsWith('dist/')
    ? { path: f.path, data: 'YQ==', sha256: sha256Hex('a') } : f) };
  function put(gz) {
    writeFileSync(join(dir, gzipName), gz);
    writeFileSync(join(dir, gzipName + '.sha256'), sha256Hex(gz) + '  ' + gzipName + '\n');
  }
  writeFileSync(join(dir, zipName), buildZipFromBundle(small));
  put(encodeReleaseBundle(small));
  assert.throws(() => verifyDistribution(dir), /stale build/);
  writeFileSync(join(dir, gzipName + '.sha256'), '0'.repeat(64) + '  ' + gzipName + '\n');
  assert.throws(() => verifyDistribution(dir), /checksum/);
  for (const [changes, pattern] of [
    [{ forkOrigin: 'upstream' }, /Fork/],
    [{ id: 'other' }, /标识/],
    [{ files: small.files.filter(f => f.path !== 'dist/sidecar.mjs') }, /缺少必要文件/],
    [{ files: small.files.filter(f => f.path !== 'README.md') }, /distribution manifest/],
    [{ files: [...small.files, { ...plugin, path: 'dist/SIDECAR.mjs' }] }, /重复路径/],
    [{ files: [{ ...plugin, sha256: '0'.repeat(64) }] }, /校验失败/],
  ]) {
    put(gzipSync(JSON.stringify({ ...small, ...changes })));
    assert.throws(() => verifyDistribution(dir), pattern);
  }
  const data = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(plugin.data, 'base64')), repository: 'https://example.invalid/fork' }));
  const other = { ...small, files: small.files.map(f => f === plugin
    ? { ...f, data: data.toString('base64'), sha256: sha256Hex(data) } : f) };
  put(encodeReleaseBundle(other));
  writeFileSync(join(dir, zipName), buildZipFromBundle(other));
  assert.throws(() => verifyDistribution(dir), /target repository/);
  put(Buffer.alloc(MAX_BUNDLE_RAW_BYTES + 1));
  assert.throws(() => verifyDistribution(dir), /size/);
  const large = { ...small, padding: ' '.repeat(MAX_BUNDLE_UNZIPPED_BYTES) };
  assert.throws(() => encodeReleaseBundle(large), /JSON/);
  put(gzipSync(JSON.stringify(large)));
  assert.throws(() => verifyDistribution(dir), { code: 'ERR_BUFFER_TOO_LARGE' });
});

test('G5 zip: reject path traversal, wrong root, case collisions, mismatched records and changed content', t => {
  fixture(t);
  const bundle = collectReleaseBundle(root);
  const zip = buildZipFromBundle(bundle);
  const prefix = 'tiangong-v' + version + '/';
  function change(from, to, both = true) {
    const modified = Buffer.from(zip);
    assert.equal(from.length, to.length);
    for (const pos of both ? [zip.indexOf(from), zip.lastIndexOf(from)] : [zip.indexOf(from)]) {
      assert.ok(pos > 0);
      modified.write(to, pos);
    }
    return modified;
  }
  for (const [from, to] of [[prefix, 'x' + prefix.slice(1)], ['dist/', '../x/']]) {
    const file = prefix + 'dist/sidecar.mjs';
    assert.throws(() => verifyZip(change(file, file.replace(from, to)), bundle), /ZIP path/);
  }
  const a = prefix + 'dist/ui-audit-cli.mjs';
  const b = prefix + 'dist/blueprint-cli.mjs';
  assert.throws(() => verifyZip(change(a, a.toUpperCase(), false), bundle), /ZIP names/);
  for (const dest of [b, prefix + 'dist/BLUEPRINT-cli.mjs']) {
    assert.throws(() => verifyZip(change(prefix + 'dist/catdragon-cli.mjs', dest), bundle), /ZIP collision/);
  }
  const broken = Buffer.from(zip);
  broken[zip.indexOf(b) + b.length] ^= 1;
  assert.throws(() => verifyZip(broken, bundle), /ZIP content/);
  assert.throws(() => verifyZip(zip.subarray(0, -1), bundle), /ZIP trailer/);
});

const source = file => readFileSync(file, 'utf8');

test('G5 workflow: read-only matrix, matching protected release tag and one immutable artifact', t => {
  const dir = fixture(t);
  const ci = source('.github/workflows/ci.yml');
  for (const marker of ["os: windows-latest\n            node: '24'\n            profile: full",
    "os: windows-latest\n            node: '22.13.0'\n            profile: core",
    'node scripts/ci-verify.mjs ${{ matrix.profile }}',
    'workflow_call:', 'contents: read', 'persist-credentials: false', 'coverage/ci/summary.json',
    'fetch-depth: 0', 'github.event.before', 'github.event.pull_request.base.sha',
    "C:\\Program Files\\nodejs\\npm.cmd' ci"]) assert.ok(ci.includes(marker), marker);
  assert.equal(ci.match(/- os:/g)?.length, 2);
  assert.doesNotMatch(ci, /ubuntu-|macos-|contents: write|pull_request_target|secrets\./);
  const release = source('.github/workflows/release.yml');
  const [verify, publish] = release.split('\n  publish:');
  assert.ok(verify.includes('uses: ./.github/workflows/ci.yml') && verify.includes('needs: verify'));
  assert.ok(verify.includes('default: false') && verify.includes('contents: read') && verify.includes('--strict'));
  assert.equal(release.match(/contents: write/g)?.length, 1);
  assert.doesNotMatch(verify, /contents: write/);
  for (const marker of ["github.repository == '" + FORK_REPOSITORY + "'", 'needs: [verify, package]',
    "github.ref_type == 'tag'", 'github.ref_protected', 'github.ref_name == needs.package.outputs.tag',
    'inputs.publish == true', 'environment: release', 'contents: write', 'GITHUB_SHA', 'gh release create',
    'actions/download-artifact', 'sha256sum --check', '--verify-tag']) assert.ok(publish.includes(marker), marker);
  assert.doesNotMatch(publish, /actions\/checkout|npm |git tag|--clobber|gh release (edit|upload|delete)/);
  const audit = runVerification(process.execPath,
    ['--import', './test/helpers/isolate-tiangong-home.mjs', 'scripts/ci-audit.mjs'],
    { env: { ...process.env, PLUGIN_DATA: dir } });
  assert.ok(audit.ok, audit.stdout);
  const info = JSON.parse(audit.stdout);
  assert.ok(info.scanned > 0 && info.files === info.scanned && info.ui > 0 && info.ui === info.uiScanned);
  assert.equal(info.block + info.warn + info.uiFindings, 0);
});

test('G5 subprocess: fixed Windows npm commands, nonzero status and sanitized failure counts', t => {
  const dir = fixture(t);
  const [command, args] = npmCommand('build:release', 'win32');
  assert.equal(command, 'powershell.exe');
  assert.deepEqual(args.slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.equal(args.at(-1), 'build:release');
  assert.match(source(args[4]), /C:\\Program Files\\nodejs\\npm\.cmd/);
  assert.throws(() => npmCommand('test & echo invalid', 'win32'), /Unknown/);
  assert.deepEqual(npmCommand('test', 'linux'), ['npm', ['test']]);
  const failure = runVerification(process.execPath, ['-e', "console.log('✖ G5 zip: PRIVATE_FIXTURE\\ntest at /private/project/demo.test.mjs:42:1');process.exitCode=7"], { cwd: dir });
  const summary = testSummary(failure);
  assert.equal(summary.exitCode, 7);
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.failedCases, ['G5 zip', 'demo.test.mjs:42']);
  assert.doesNotMatch(JSON.stringify(summary), /private|fixture/i);
  const totals = '合计 3 条，通过 3，失败 0，取消 0，跳过 0，待办 0';
  assert.equal(testSummary({ status: 0, stdout: totals }).ok, true);
  assert.equal(testSummary({ status: 0, stdout: totals.replace('跳过 0', '跳过 1') }).ok, false);
  assert.equal(testSummary({ status: 0, stdout: '' }).ok, false);
  assert.equal(testSummary({ status: 0, stdout: '# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n' }).ok, true);
});

test('G5 docs: strict notes, bilingual recovery, source links and license notices', t => {
  const dir = fixture(t);
  const notes = buildReleaseNotes(version, { strict: true });
  assert.match(notes, /worktree/);
  assert.throws(() => buildReleaseNotes(version, { strict: true, rootDir: dir }), /CHANGELOG/);
  assert.ok(source('README.md').includes(source('packages/cat-ride-dragon/LICENSE').trim()));
  for (const file of ['README.md', 'README.en.md', 'NOTICE-FORK.md']) {
    const text = source(file);
    for (const marker of [FORK_REPOSITORY, 'Copyright (C) 2026 jlxzl', '05cba78', '2026-12-18',
      'GPL-3.0-only', 'MIT', 'packages/cat-ride-dragon/LICENSE', 'LICENSE']) assert.ok(text.includes(marker), marker);
    if (file.startsWith('README')) {
      for (const marker of ['releases/latest', 'tiangong-v*/', '--revoke', 'in-place', 'worktree', 'patch-only',
        'apply --verify', 'rollback', 'APPLIED', 'audit --cleanup']) assert.ok(text.includes(marker), marker);
    }
  }
  for (const file of ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'SECURITY.md', 'NOTICE-FORK.md',
    'docs/upstream-map.md', 'docs/codex-cli-compat.md']) {
    const text = source(file);
    assert.doesNotMatch(text, /[a-z]:\\Users\\|\/Users\/[^/]+\/|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i);
    for (const [, link] of text.matchAll(/\]\(([^)#\s]+)\)/g)) {
      if (!/^https?:/.test(link)) assert.ok(existsSync(join(dirname(file), link)), link);
    }
  }
});
