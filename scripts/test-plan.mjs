// 仅供本仓库开发选测。全量入口直接枚举文件，不依赖 Git 或依赖图。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const quick = [
  'core', 'settings-schema', 'hooks', 'mcp-and-bundle', 'dev-servers-config',
  'memory-model', 'memory-delivery-guards', 'secret-redaction', 'untrusted-fence',
  'ui-safety', 'test-plan'
].map(name => 'test/' + name + '.test.mjs');

const timing = 'test/fresh-env-e2e.test.mjs';
// 让耗时较长的文件尽早进入并行队列，避免最后只剩一份回放占用单个进程。
const slow = ['dev-servers-supervisor', 'w2b-replay'].map(name => 'test/' + name + '.test.mjs');

// HTTP cancellation and Sidecar polling/exit have independent timing budgets.
// Keep both away from concurrent Git and process-tree tests without retries.
export function executionWaves(batch) {
  const timed = ['test/dev-servers-topo.test.mjs', 'test/sidecar-bridge.test.mjs'];
  const waves = timed.filter(file => batch.includes(file)).map(file => [file]);
  const rest = batch.filter(file => !timed.includes(file));
  if (rest.length) waves.push(rest);
  return waves;
}

export function batches(files) {
  const regular = files.filter(file => file !== timing);
  const first = slow.filter(file => regular.includes(file));
  return [
    files.filter(file => file === timing),
    [...first, ...regular.filter(file => !first.includes(file))]
  ].filter(batch => batch.length);
}

export function gitChanges(root) {
  const read = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).split('\0').filter(Boolean);
  return [...new Set([
    ...read('diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'),
    ...read('ls-files', '-z', '--others', '--exclude-standard')
  ])];
}

// 用已有的 esbuild 解析本地 import、再导出和字面量动态导入，仅读取元数据，不执行测试模块。
async function importers(root, files) {
  const { build } = await import('esbuild');
  // 这些入口由构建脚本读取，测试模块不会直接 import。保留其到共享层的依赖边。
  const entries = files.concat([
    'src/ui/app.ts', 'src/sidecar/sidebar-panel.js', 'src/sidecar/session-tabs.js'
  ].filter(file => existsSync(join(root, file))));
  const { metafile } = await build({
    absWorkingDir: root,
    stdin: { contents: entries.map(file => 'import ' + JSON.stringify('./' + file)).join('\n'), resolveDir: root },
    platform: 'node', format: 'esm', packages: 'external', bundle: true, write: false, metafile: true, logLevel: 'silent'
  });
  const reverse = new Map();
  for (const [file, input] of Object.entries(metafile.inputs)) {
    for (const dependency of input.imports) {
      if (dependency.external) continue;
      if (!reverse.has(dependency.path)) reverse.set(dependency.path, new Set());
      reverse.get(dependency.path).add(file);
    }
  }
  return reverse;
}

// 产物、浏览器脚本和静态资源主要经子进程、文件读取或内联加载，需要额外映射。
const indirect = [
  [/^(?:scripts\/(?:ci-audit|lib\/verification)\.mjs|test\/helpers\/(?:m2-(?:regression|acceptance-runner|local-gates|replay)|p2-acceptance-runner)\.mjs)$/, /^cat-ride-dragon-regression\./],
  [/^(?:\.github\/workflows\/|scripts\/(?:ci-|verify-|build-release|lib\/verification)|test\/helpers\/(?:m2-distribution|m2-acceptance|m2-local-gates|p2-acceptance)|(?:README(?:\.en)?|NOTICE-FORK|CONTRIBUTING|SECURITY|CHANGELOG)\.md|docs\/(?:upstream-map|codex-cli-compat)\.md|skills\/ride-dragon\/SKILL\.md)/, /^cat-ride-dragon-distribution\./],
  [/^src\/ui\/(?:app\.ts|cat-ride-dragon-.*\.ts|index\.html|styles\.css)$/, /^cat-ride-dragon-ui\./],
  [/^test\/helpers\/m2-panel\.mjs$/, /^(settings-panel|cat-ride-dragon-panel)\./],
  [/^src\/ui\/|^src\/sidecar\/.*\.js$/, /^(ui-|context-|session-|settings-panel|fleet-ui|insights-overview|sidecar-bridge|mcp-and-bundle|w3a-build-sidecar)/],
  [/^src\/hooks\/|^src\/modules\/quota-guard\//, /^(hooks|fresh-env-e2e)\./],
  [/^src\/mcp\//, /^mcp-and-bundle\./],
  [/^src\/sidecar\/.*\.mjs$/, /^(sidecar-bridge|w3a-build-sidecar)\./],
  [/^src\/cli\//, /^(cli-contract-and-output|evolution-cli|blueprint|relay|fresh-env-e2e)\./],
  [/^scripts\/replay-memory-evolution\.mjs$/, /^w2b-replay\./],
  [/^scripts\/replay-evolution-labels\.mjs$/, /^w2a-rules-replay\./],
  [/^scripts\/replay-command-guard\.mjs$/, /^w3a-replay\./],
  [/^scripts\/replay-memory\.mjs$/, /^memory-replay\./],
  [/^(README\.md|AGENTS\.md|CHANGELOG\.md|docs\/)/, /^(policy-drift|encoding-guard|mcp-and-bundle)\./]
];

export async function planTests({ root = process.cwd(), mode = 'full', paths = [] } = {}) {
  const all = readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.mjs')).sort().map(name => 'test/' + name);
  if (!all.includes(timing)) throw new Error('缺少全新环境端到端测试');
  const full = (reason) => ({ files: all, reason });
  const smoke = (reason) => {
    for (const file of quick) if (!all.includes(file)) throw new Error('快速测试文件不存在：' + file);
    return { files: quick, reason };
  };
  if (mode === 'full') return full('全量测试');
  if (mode === 'quick') return smoke('快速回归');
  if (mode !== 'related') throw new Error('未知测试模式：' + mode);

  let changes;
  if (paths.length) {
    changes = paths.map(path => relative(root, resolve(root, path.replaceAll('\\', '/'))).replaceAll('\\', '/'));
  } else {
    try { changes = gitChanges(root); }
    catch { return full('无法读取 Git 改动，执行全量'); }
  }
  if (!changes.length) return smoke('工作区无改动，执行快速回归');
  for (const file of changes) {
    if (!file || file.startsWith('../') || !existsSync(join(root, file)) ||
        /^(package(-lock)?\.json|scripts\/(?:test[^/]*|build)\.mjs|test\/helpers\/isolate-tiangong-home\.mjs)$/.test(file)) {
      return full('全局配置、删除或未知路径，执行全量：' + file);
    }
  }

  let reverse;
  try { reverse = await importers(root, all); }
  catch { return full('依赖解析失败，执行全量'); }
  const selected = new Set();
  for (const file of changes) {
    const affected = new Set([file]);
    for (const item of affected) {
      for (const next of reverse.get(item) || []) affected.add(next);
    }
    const modules = [...affected];
    const patterns = indirect.filter(([source]) => modules.some(item => source.test(item))).map(([, tests]) => tests);
    const matches = all.filter(test => affected.has(test) || patterns.some(re => re.test(test.slice(5))));
    if (!matches.length) return full('没有可靠映射，执行全量：' + file);
    for (const test of matches) selected.add(test);
  }
  return { files: all.filter(file => selected.has(file)), reason: '关联测试（' + changes.length + ' 个改动路径）' };
}
