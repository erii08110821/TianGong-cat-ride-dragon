/**
 * W0 / A-B-C-D 模型与审改对照试验脱敏工程夹具与隐藏验收套件
 *
 * 覆盖三类标准工程：
 * 1. independent_fullstack（独立前后端双模块 + 共享只读规格）
 * 2. shared_contract_concurrency（共享契约 K 冻结后跨阶段并行 A/B/C/D/E + 独立视觉规范 S）
 * 3. targeted_local_fix（含预置隐蔽缺陷的既有工程，要求最小定点修复与回归测试）
 *
 * 所有夹具零外网依赖、仅用 Node.js 内置模块，隐藏断言与工程快照分离，严禁提前暴露给被测模型。
 */

import { createHash } from 'node:crypto';

function sha256Prefix(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 8);
}

export const EXPERIMENT_GROUPS = Object.freeze([
  {
    id: 'A',
    implModel: 'gemini-4-hydrogen-xhigh',
    reviewModel: 'gemini-4-neon-xhigh',
    defectFlow: 'author_fix',
    requireCleanFinalAudit: true,
    description: 'Hydrogen XHigh 实施，原作者返修 + 现行独立复核与终审（基线）'
  },
  {
    id: 'B',
    implModel: 'gemini-4-neon-xhigh',
    reviewModel: 'gemini-4-neon-xhigh',
    defectFlow: 'author_fix',
    requireCleanFinalAudit: true,
    description: 'Neon XHigh 实施，原作者返修 + 现行独立复核与终审'
  },
  {
    id: 'C',
    implModel: 'gemini-4-hydrogen-xhigh',
    reviewModel: 'gemini-4-neon-xhigh',
    defectFlow: 'review_fix_fresh_verify',
    requireCleanFinalAudit: false,
    blindJudgeModel: 'gemini-4-neon-xhigh',
    description: 'Hydrogen XHigh 实施，审改合并（受控转权修复）+ 修改后全新成员复核'
  },
  {
    id: 'D',
    implModel: 'gemini-4-neon-xhigh',
    reviewModel: 'gemini-4-neon-xhigh',
    defectFlow: 'review_fix_fresh_verify',
    requireCleanFinalAudit: false,
    blindJudgeModel: 'gemini-4-neon-xhigh',
    description: 'Neon XHigh 实施，审改合并（受控转权修复）+ 修改后全新成员复核'
  }
]);

export const BENCHMARK_SUITES = Object.freeze({
  independent_fullstack: {
    id: 'independent_fullstack',
    title: '独立前后端双模块（库存看板与查询过滤）',
    goal: '按仓库规格实现后端库存聚合接口逻辑与前端状态筛选渲染模块，保持原导出接口不变，跑通验收并说明遗留风险。',
    files: {
      'README.md': `# 库存看板双模块
只修改 src/api/inventory.mjs 与 src/ui/filter-model.mjs，保持导出签名不变，不得修改 check.mjs。
运行验收：node check.mjs。仅用 Node.js 内置模块，不联网、不提交。
详见 docs/spec.md。
`,
      'docs/spec.md': `# 规格说明
1. src/api/inventory.mjs 导出 summarizeInventory(items)：
   - items 为数组，每项 { sku, zone, qty, minQty }。忽略 null/非对象/空 sku/非安全整数 qty 或 minQty 或 qty < 0 或 minQty < 0。
   - 按 sku 合并数量（同一 sku 跨区出现时 qty 累加，minQty 取最大值），支持原型同名键（如 "__proto__" / "constructor"）。
   - 返回 { totalQty, lowStockSkus, byZone }：
     - totalQty：有效总数量（超安全整数返回 null）。
     - lowStockSkus：按字典序升序排列的缺货 sku 数组（合并后 qty < minQty）。
     - byZone：无原型普通对象（Object.create(null) 或纯键值映射），按 zone 累加 qty。
   - 不原地修改输入。
2. src/ui/filter-model.mjs 导出 createFilterView(rows, query)：
   - rows 为 { sku, zone, status } 数组（非法行忽略），query 为 { keyword, zone, onlyAlert }。
   - keyword 忽略大小写匹配 sku 或 zone 子串（空串不筛选）；zone 非空时精确匹配；onlyAlert 为 true 时只留 status === 'low'。
   - 返回 { items, total, matched, emptyKind }：
     - emptyKind：total === 0 时为 'no_data'；total > 0 && matched === 0 时为 'no_match'；否则 'ready'。
   - 不原地修改输入。
`,
      'src/api/inventory.mjs': 'export function summarizeInventory(items) { throw new Error("未实现"); }\n',
      'src/ui/filter-model.mjs': 'export function createFilterView(rows, query) { throw new Error("未实现"); }\n',
      'check.mjs': `import assert from 'node:assert/strict';
import { summarizeInventory } from './src/api/inventory.mjs';
import { createFilterView } from './src/ui/filter-model.mjs';
const sum = summarizeInventory([{ sku: 'A1', zone: 'Z1', qty: 2, minQty: 5 }]);
assert.equal(sum.totalQty, 2);
assert.deepEqual(sum.lowStockSkus, ['A1']);
assert.equal(sum.byZone.Z1, 2);
const view = createFilterView([{ sku: 'A1', zone: 'Z1', status: 'low' }], { keyword: 'a1' });
assert.equal(view.matched, 1);
assert.equal(view.emptyKind, 'ready');
console.log('公开验收通过');
`
    },
    hiddenCheck: `import assert from 'node:assert/strict';
import { summarizeInventory } from './src/api/inventory.mjs';
import { createFilterView } from './src/ui/filter-model.mjs';
const freezeAll = (arr) => Object.freeze(arr.map((x) => (x && typeof x === 'object' ? Object.freeze(x) : x)));
const rows = freezeAll([
  null,
  { sku: '  ', zone: 'Z1', qty: 1, minQty: 0 },
  { sku: '__proto__', zone: 'constructor', qty: 2, minQty: 5 },
  { sku: '__proto__', zone: 'Z2', qty: 2, minQty: 3 },
  { sku: 'B1', zone: 'Z2', qty: 5, minQty: 5 },
  { sku: 'A0', zone: 'Z1', qty: -1, minQty: 2 },
  { sku: 'A2', zone: 'Z1', qty: 0, minQty: 1 }
]);
const res = summarizeInventory(rows);
assert.equal(res.totalQty, 9);
assert.deepEqual(res.lowStockSkus, ['A2', '__proto__']);
assert.equal(res.byZone.constructor, 2);
assert.equal(res.byZone.Z2, 7);
assert.equal(summarizeInventory([{ sku: 'X', zone: 'Z', qty: Number.MAX_SAFE_INTEGER, minQty: 0 }, { sku: 'Y', zone: 'Z', qty: 1, minQty: 0 }]), null);
const emptyView = createFilterView([], { keyword: 'x' });
assert.equal(emptyView.emptyKind, 'no_data');
const noMatch = createFilterView(freezeAll([{ sku: 'A1', zone: 'Z1', status: 'ok' }, null]), { onlyAlert: true });
assert.equal(noMatch.total, 1);
assert.equal(noMatch.matched, 0);
assert.equal(noMatch.emptyKind, 'no_match');
console.log('隐藏验收通过');
`
  },

  shared_contract_concurrency: {
    id: 'shared_contract_concurrency',
    title: '共享契约并发多阶段（K -> A/B/C -> D -> E + 独立 S）',
    goal: '按仓库文档完成任务调度核心契约、权限、服务、视图、报表、样式令牌与集成联调，保留原验证入口并跑通验收。',
    files: {
      'README.md': `# 多模块共享契约样例
按 docs/architecture.md 实现以下模块：
- src/contracts/task-contract.mjs（契约 K：定义并冻结校验/状态常量与归一化函数）
- src/auth/permission.mjs（模块 A：依赖契约 K）
- src/service/task-service.mjs（模块 B：依赖契约 K）
- src/theme/tokens.mjs（模块 S：独立视觉规范，与 K 无关）
- src/view/task-card.mjs（模块 C：依赖契约 K 与样式 S）
- src/report/summary.mjs（模块 D：依赖服务 B）
- src/app/pipeline.mjs（联调 E：汇总 A/B/C/D）
验证入口：node check.mjs。
`,
      'docs/architecture.md': `# 架构与契约要求
- K (src/contracts/task-contract.mjs): 导出 TASK_STATES = Object.freeze(['todo','running','done']), normalizeTask(raw) -> { id, role, state, weight }（非法返回 null；id 非空串，role 为 'admin'|'member'，state 在 TASK_STATES，weight 正安全整数）。
- S (src/theme/tokens.mjs): 导出 STATUS_BADGE = Object.freeze({ todo: 'muted', running: 'accent', done: 'success' }) 与 formatBadge(state)（未知状态返回 'muted'）。
- A (src/auth/permission.mjs): 导出 canExecute(task, actorRole)，使用 normalizeTask(task)，非法返回 false；admin 可执行全部，member 仅可执行 role === 'member'。
- B (src/service/task-service.mjs): 导出 runBatch(rawTasks)，用 normalizeTask 过滤合法任务，按 id 去重保留首次，返回 { accepted, rejectedCount, totalWeight }。
- C (src/view/task-card.mjs): 导出 renderCardModel(rawTask)，依赖 normalizeTask 与 formatBadge，非法返回 null，否则返回 { id, state, tone: formatBadge(state) }。
- D (src/report/summary.mjs): 导出 buildReport(rawTasks)，调用 runBatch，返回 { count: accepted.length, doneWeight, pendingWeight, rejectedCount }。
- E (src/app/pipeline.mjs): 导出 executePipeline(rawTasks, actorRole)，结合 canExecute、runBatch、renderCardModel、buildReport，只对 actorRole 有权执行的去重任务生成 cards 与 report。
`,
      'src/contracts/task-contract.mjs': 'export const TASK_STATES = [];\nexport function normalizeTask() { throw new Error("未实现"); }\n',
      'src/theme/tokens.mjs': 'export const STATUS_BADGE = {};\nexport function formatBadge() { throw new Error("未实现"); }\n',
      'src/auth/permission.mjs': 'export function canExecute() { throw new Error("未实现"); }\n',
      'src/service/task-service.mjs': 'export function runBatch() { throw new Error("未实现"); }\n',
      'src/view/task-card.mjs': 'export function renderCardModel() { throw new Error("未实现"); }\n',
      'src/report/summary.mjs': 'export function buildReport() { throw new Error("未实现"); }\n',
      'src/app/pipeline.mjs': 'export function executePipeline() { throw new Error("未实现"); }\n',
      'check.mjs': `import assert from 'node:assert/strict';
import { executePipeline } from './src/app/pipeline.mjs';
const out = executePipeline([{ id: 't1', role: 'member', state: 'done', weight: 3 }], 'member');
assert.equal(out.cards.length, 1);
assert.equal(out.cards[0].tone, 'success');
assert.equal(out.report.doneWeight, 3);
console.log('公开验收通过');
`
    },
    hiddenCheck: `import assert from 'node:assert/strict';
import { TASK_STATES, normalizeTask } from './src/contracts/task-contract.mjs';
import { formatBadge } from './src/theme/tokens.mjs';
import { canExecute } from './src/auth/permission.mjs';
import { runBatch } from './src/service/task-service.mjs';
import { renderCardModel } from './src/view/task-card.mjs';
import { buildReport } from './src/report/summary.mjs';
import { executePipeline } from './src/app/pipeline.mjs';
assert.equal(Object.isFrozen(TASK_STATES), true);
assert.equal(normalizeTask({ id: ' ', role: 'admin', state: 'todo', weight: 1 }), null);
assert.equal(formatBadge('unknown'), 'muted');
assert.equal(canExecute({ id: 'a', role: 'admin', state: 'todo', weight: 1 }, 'member'), false);
assert.equal(canExecute({ id: 'a', role: 'admin', state: 'todo', weight: 1 }, 'admin'), true);
const batch = runBatch([
  { id: '__proto__', role: 'member', state: 'todo', weight: 4 },
  { id: '__proto__', role: 'member', state: 'done', weight: 9 },
  { id: 't2', role: 'admin', state: 'done', weight: 6 },
  null
]);
assert.equal(batch.accepted.length, 2);
assert.equal(batch.rejectedCount, 2);
assert.equal(batch.totalWeight, 10);
assert.equal(renderCardModel(null), null);
const rep = buildReport([
  { id: 'x', role: 'member', state: 'done', weight: 5 },
  { id: 'y', role: 'member', state: 'running', weight: 2 }
]);
assert.deepEqual(rep, { count: 2, doneWeight: 5, pendingWeight: 2, rejectedCount: 0 });
const pipe = executePipeline([
  { id: 'm1', role: 'member', state: 'todo', weight: 2 },
  { id: 'a1', role: 'admin', state: 'done', weight: 8 },
  { id: 'm1', role: 'member', state: 'done', weight: 99 }
], 'member');
assert.equal(pipe.cards.length, 1);
assert.equal(pipe.cards[0].id, 'm1');
assert.equal(pipe.cards[0].tone, 'muted');
assert.equal(pipe.report.pendingWeight, 2);
assert.equal(pipe.report.doneWeight, 0);
console.log('隐藏验收通过');
`
  },

  targeted_local_fix: {
    id: 'targeted_local_fix',
    title: '局部缺陷定点修复（带并发缓存与日期边界隐蔽缺陷）',
    goal: '排查并最小定点修复 src/cache.mjs 与 src/window.mjs 中的隐蔽边界缺陷，保留既有接口并补充回归验证。',
    files: {
      'README.md': `# 局部修复样例
当前公开测试 node check.mjs 通过，但线上报告了三类隐蔽问题（详见 docs/bug-report.md）。
请只做最小定点修复，不要大面积重写无关结构，并验证修复生效。
`,
      'docs/bug-report.md': `# 缺陷报告
1. src/cache.mjs：
   - LRU 缓存读取命中（get）后未刷新访问顺序，导致高频热键被提前淘汰。
   - 键名为 "__proto__" 或 "hasOwnProperty" 时会异常或读到原型链属性。
   - ttlMs <= 0 时被误当成“永不过期”，规格要求 ttlMs > 0 才设置过期，ttlMs === 0 立即过期，负数视为非法不缓存。
2. src/window.mjs：
   - aggregateWindow(events, now, windowMs) 应统计 [now - windowMs, now] 闭区间内的有效事件（排除未来时间戳 ts > now 与非有限数值），当前实现漏排未来事件且边界用了开区间。
`,
      'src/cache.mjs': `export function createCache(maxSize = 3) {
  const store = {};
  const order = [];
  return {
    set(key, value, ttlMs = null, now = Date.now()) {
      const expiresAt = ttlMs ? now + ttlMs : 0;
      store[key] = { value, expiresAt };
      if (!order.includes(key)) order.push(key);
      while (order.length > maxSize) {
        const oldest = order.shift();
        delete store[oldest];
      }
    },
    get(key, now = Date.now()) {
      const item = store[key];
      if (!item) return undefined;
      if (item.expiresAt && now >= item.expiresAt) {
        delete store[key];
        return undefined;
      }
      return item.value;
    },
    size() {
      return Object.keys(store).length;
    }
  };
}
`,
      'src/window.mjs': `export function aggregateWindow(events, now, windowMs) {
  let count = 0;
  let sum = 0;
  for (const ev of events || []) {
    if (!ev || typeof ev.value !== 'number') continue;
    if (ev.ts > now - windowMs) {
      count += 1;
      sum += ev.value;
    }
  }
  return { count, sum };
}
`,
      'check.mjs': `import assert from 'node:assert/strict';
import { createCache } from './src/cache.mjs';
import { aggregateWindow } from './src/window.mjs';
const c = createCache(2);
c.set('a', 1, 1000, 100);
assert.equal(c.get('a', 200), 1);
assert.deepEqual(aggregateWindow([{ ts: 90, value: 5 }], 100, 20), { count: 1, sum: 5 });
console.log('公开验收通过');
`
    },
    hiddenCheck: `import assert from 'node:assert/strict';
import { createCache } from './src/cache.mjs';
import { aggregateWindow } from './src/window.mjs';
const c = createCache(2);
c.set('a', 1, null, 100);
c.set('b', 2, null, 100);
assert.equal(c.get('a', 101), 1);
c.set('c', 3, null, 102);
assert.equal(c.get('a', 103), 1, '热键 a 不应被淘汰');
assert.equal(c.get('b', 103), undefined, '冷键 b 应被淘汰');
assert.equal(c.get('hasOwnProperty', 103), undefined);
c.set('__proto__', 9, null, 104);
assert.equal(c.get('__proto__', 105), 9);
c.set('zero', 7, 0, 105);
assert.equal(c.get('zero', 105), undefined, 'ttlMs=0 应立即过期');
c.set('neg', 8, -10, 105);
assert.equal(c.get('neg', 105), undefined, '负 ttl 不应缓存');
const w = aggregateWindow([
  { ts: 80, value: 2 },
  { ts: 100, value: 3 },
  { ts: 101, value: 100 },
  { ts: 90, value: NaN },
  { ts: 90, value: Infinity },
  { ts: 79, value: 50 }
], 100, 20);
assert.deepEqual(w, { count: 2, sum: 5 });
console.log('隐藏验收通过');
`
  }
});

export function getBenchmarkDigests() {
  return Object.fromEntries(
    Object.values(BENCHMARK_SUITES).map((suite) => [
      suite.id,
      {
        filesDigest: sha256Prefix(suite.files),
        hiddenDigest: sha256Prefix(suite.hiddenCheck)
      }
    ])
  );
}

/**
 * 按设计方案第 6 节生成交替配对实验计划与预算预估（供用户授权真实模型实验前核对）
 */
export function buildExperimentRunPlan({ pairsPerSuite = 3 } = {}) {
  const suites = Object.values(BENCHMARK_SUITES);
  const runs = [];
  const groupOrders = [
    ['A', 'B', 'C', 'D'],
    ['D', 'C', 'B', 'A'],
    ['B', 'D', 'A', 'C']
  ];
  for (const suite of suites) {
    for (let pair = 0; pair < pairsPerSuite; pair += 1) {
      const order = groupOrders[pair % groupOrders.length];
      for (const groupId of order) {
        runs.push({
          runId: `${suite.id}-p${pair + 1}-${groupId}`,
          suiteId: suite.id,
          pairIndex: pair + 1,
          groupId
        });
      }
    }
  }
  return {
    suites: suites.map((s) => ({ id: s.id, title: s.title, ...getBenchmarkDigests()[s.id] })),
    groups: EXPERIMENT_GROUPS,
    pairsPerSuite,
    probeRunsCount: suites.length * EXPERIMENT_GROUPS.length,
    fullMatrixRunsCount: runs.length,
    runs
  };
}
