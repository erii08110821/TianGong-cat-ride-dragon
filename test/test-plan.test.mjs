import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batches, executionWaves, gitChanges, planTests } from '../scripts/test-plan.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const write = (file, text = '') => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('test/fresh-env-e2e.test.mjs');
  write('test/other.test.mjs');
  return { root, write, related: (...paths) => planTests({ root, mode: 'related', paths }) };
}

test('全量自动纳入所有测试且每个文件只执行一次，计时独占一批', async () => {
  const { files } = await planTests();
  const expected = readdirSync('test').filter(file => file.endsWith('.test.mjs')).map(file => 'test/' + file).sort();
  const groups = batches(files);
  assert.deepEqual(groups[0], ['test/fresh-env-e2e.test.mjs']);
  const waves = groups.map(executionWaves);
  assert.equal(waves.length, 2);
  assert.deepEqual(waves[0], [groups[0]]);
  assert.deepEqual(waves[1][0], ['test/dev-servers-topo.test.mjs']);
  assert.deepEqual(waves[1][1], ['test/sidecar-bridge.test.mjs']);
  assert.deepEqual(executionWaves(waves[1][1]), [waves[1][1]]);
  assert.deepEqual(executionWaves([...waves[1][1], ...waves[1][0]]), waves[1].slice(0, 2));
  assert.deepEqual(executionWaves([]), []);
  assert.deepEqual(waves.flat(2).sort(), expected);
  assert.deepEqual(executionWaves(waves[1][0]), [waves[1][0]]);
  assert.deepEqual(groups.flat().sort(), expected);
  assert.deepEqual(batches(groups[0]), [groups[0]]);
  assert.deepEqual(batches(['test/x.test.mjs']), [['test/x.test.mjs']]);
  assert.ok(groups[1].slice(0, 3).includes('test/w2b-replay.test.mjs'));
});

test('首批失败仍执行第二批，各执行组均有预载，最终退出码保持失败', t => {
  const { root, write } = fixture(t);
  write('dist/hook-dispatch.mjs');
  write('test/helpers/isolate-tiangong-home.mjs', 'globalThis.preloaded = true;');
  const prefix = "import test from 'node:test'; import assert from 'node:assert/strict';";
  write('test/fresh-env-e2e.test.mjs', prefix + "test('first', () => { assert.ok(globalThis.preloaded); assert.fail('first-batch-error'); });");
  write('test/dev-servers-topo.test.mjs', prefix + "test('latency', () => { assert.ok(globalThis.preloaded); console.log('latency-done'); });");
  write('test/other.test.mjs', prefix + "test('second', () => { assert.ok(globalThis.preloaded); console.log('second-batch-done'); });");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const script = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /first-batch-error/);
  assert.match(result.stdout, /second-batch-done/);
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    assert.match(result.stdout, /latency-done[\s\S]*second-batch-done/);
    assert.match(result.stdout, /合计 3 条，通过 2，失败 1/);
  }
});

test('快速回归覆盖钩子和记忆，排除大型回放和进程树', async () => {
  const { files } = await planTests({ mode: 'quick' });
  for (const name of ['hooks', 'memory-model']) assert.ok(files.includes('test/' + name + '.test.mjs'));
  assert.equal(new Set(files).size, files.length);
  assert.ok(!files.some(file => /fresh-env-e2e|w2b-replay|dev-servers-(supervisor|topo)/.test(file)));
});

test('关联测试沿静态导入、再导出和动态导入反查，合并多条路径并处理环', async t => {
  const { write, related } = fixture(t);
  write('src/value.mjs', "import './index.mjs'; export const value = 1;");
  write('src/index.mjs', "export { value } from './value.mjs';");
  write('test/direct.test.mjs', "import '../src/value.mjs';");
  write('test/indirect.test.mjs', "await import('../src/index.mjs');");
  const { files } = await related('src\\value.mjs', 'test/direct.test.mjs');
  assert.deepEqual(files, ['test/direct.test.mjs', 'test/indirect.test.mjs']);
  assert.deepEqual((await related('test/other.test.mjs')).files, ['test/other.test.mjs']);
});

test('关联测试补足产物与 UI 入口，未知路径、删除文件和解析错误都回退全量', async t => {
  const { root, write, related } = fixture(t);
  write('src/ui/app.ts', "import '../core/format.mjs';");
  write('src/core/format.mjs');
  write('test/settings-panel.test.mjs');
  const paths = ['src/ui/app.ts'];
  assert.deepEqual((await related(...paths)).files, ['test/settings-panel.test.mjs']);
  assert.deepEqual((await related('src/core/format.mjs')).files, ['test/settings-panel.test.mjs']);
  const all = (await planTests({ root })).files;
  write('unknown.txt');
  write('package.json', '{}');
  for (const file of ['unknown.txt', 'src/deleted.mjs', 'package.json']) {
    assert.deepEqual((await related(...paths, file)).files, all);
  }
  write('test/other.test.mjs', 'import (');
  assert.deepEqual((await related(...paths)).files, all);
});

test('自动选测包括暂存、未暂存、删除和未跟踪文件，保留含空格和中文的文件名', async t => {
  const { root, write, related } = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=disabled-hooks', ...args], {
    cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'no-config') }
  });
  git('init', '-q');
  const quick = await planTests({ mode: 'quick' });
  for (const file of quick.files) write(file);
  git('add', 'test');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  assert.deepEqual(gitChanges(root), []);
  assert.deepEqual((await related()).files, quick.files);
  write('new file.mjs');
  git('add', 'new file.mjs');
  write('test/other.test.mjs', 'export {};');
  rmSync(join(root, 'test/fresh-env-e2e.test.mjs'));
  write('中文.mjs');
  assert.deepEqual(gitChanges(root).sort(), [
    'new file.mjs', 'test/fresh-env-e2e.test.mjs', 'test/other.test.mjs', '中文.mjs'
  ]);
});
