import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT_PATH = fileURLToPath(new URL('..', import.meta.url));

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fC-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function assertCleanClientText(label, text) {
  const forbiddenDomApis = new RegExp(
    ['inner', 'outer', 'insertAdjacent'].map((p) => `${p}HTML`).join('|')
  );
  const forbiddenPlugin = ['agy', 'powertools'].join('-');
  const forbiddenMain = ['', 'main.js'].join('/');
  assert.equal(forbiddenDomApis.test(text), false, `${label} 禁止出现受限 DOM 注入 API`);
  assert.equal(text.includes(forbiddenPlugin), false, `${label} 禁止出现受限外部插件标识`);
  assert.equal(text.includes(forbiddenMain), false, `${label} 禁止出现受限脚本路径`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 禁止包含 emoji 字符`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 禁止包含转义 emoji 字符`);
}

let cachedFleetModulePromise = null;
async function loadCompiledFleetModule() {
  if (!cachedFleetModulePromise) {
    cachedFleetModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/session-fleet-view.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled session-fleet-view.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedFleetModulePromise;
}

function createMockDom() {
  let doc = null;

  class MockElement {
    constructor(tagName, isSvg = false) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.isSvg = isSvg;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this._textContent = '';
      this.ownerDocument = null;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          this.attributes.set('class', [...set].join(' '));
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.attributes.set('class', [...set].join(' '));
        },
        contains: (n) => this.className.split(/\s+/).filter(Boolean).includes(n),
        toggle: (n, force) => {
          const has = this.classList.contains(n);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(n);
          else this.classList.remove(n);
          return next;
        }
      };
    }

    get childNodes() {
      return this.children;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
      // 真实浏览器中 SVGElement.className 为只读对象，借此门禁确保不误赋值
      if (this.isSvg) {
        throw new TypeError('SVGElement.className 不可直接赋值，请使用 setAttribute("class", ...)');
      }
      this.attributes.set('class', String(v || ''));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'type') this.type = String(v);
      if (k === 'placeholder') this.placeholder = String(v);
      if (k === 'title') this.title = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      child.ownerDocument = doc;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, extra = {}) {
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
    }
    click() {
      this.dispatch('click', { button: 0 });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode || null;
      }
      return null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400 };
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      const s = sel.trim();
      let rest = s;
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch && !rest.startsWith('.') && !rest.startsWith('[') && !rest.startsWith('#')) {
        if (this.tagName !== tagMatch[1].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith('.')) {
          const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!m || !this.classList.contains(m[1])) return false;
          rest = rest.slice(m[0].length);
          continue;
        }
        if (rest.startsWith('[')) {
          const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
          if (!m) return false;
          if (m[2] === undefined) {
            if (!this.hasAttribute(m[1])) return false;
          } else if (this.getAttribute(m[1]) !== m[2]) {
            return false;
          }
          rest = rest.slice(m[0].length);
          continue;
        }
        return false;
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSelector(p))) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const rootContainer = new MockElement('div');
  doc = {
    createElement: (tag) => {
      const el = new MockElement(tag, false);
      el.ownerDocument = doc;
      return el;
    },
    createElementNS: (_ns, tag) => {
      const el = new MockElement(tag, true);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (text) => {
      const el = new MockElement('#TEXT', false);
      el._textContent = String(text ?? '');
      el.ownerDocument = doc;
      return el;
    }
  };
  rootContainer.ownerDocument = doc;
  return { doc, container: rootContainer };
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待异步断言超时');
}

function buildThreeTierFleetFixture() {
  const base = Date.UTC(2026, 11, 1, 14, 0, 0);
  return {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-root',
    rootConversationId: 'conv-root',
    hasSwarmPlan: true,
    swarmPlanPath: 'brain/conv-root/.system_generated/swarm/plan.json',
    summary: {
      totalMembers: 5,
      runningCount: 1,
      idleCount: 3,
      killedCount: 1,
      totalTokens: 185400,
      totalCostUsd: 0.245,
      avgCacheHitRatePct: 81.2
    },
    members: [
      {
        conversationId: 'conv-root',
        parentConversationId: '',
        agentName: '',
        displayName: '主协调会话',
        title: '编队总控',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon XHigh',
        stepsCount: 12,
        turnsCount: 4,
        ctxTokens: 64000,
        contextMaxTokens: 1000000,
        contextFillPct: 6.4,
        cacheHitRatePct: 86.5,
        estimatedCostUsd: 0.11,
        unexpectedDrops: 0,
        startedAtMs: base,
        lastActiveMs: base + 120_000,
        activeDurationMs: 14500
      },
      {
        conversationId: 'conv-w1',
        parentConversationId: 'conv-root',
        agentName: 'wave3-fleet',
        displayName: 'wave3-fleet',
        title: '编队视图开发',
        kind: 'swarm_worker',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'RUNNING',
        isRunning: true,
        killed: false,
        model: 'hydrogen',
        modelLabel: 'Hydrogen High',
        stepsCount: 7,
        turnsCount: 2,
        ctxTokens: 48000,
        contextMaxTokens: 200000,
        contextFillPct: 24.0,
        cacheHitRatePct: 74.2,
        estimatedCostUsd: 0.08,
        unexpectedDrops: 1,
        startedAtMs: base + 15_000,
        lastActiveMs: base + 115_000,
        activeDurationMs: 42300
      },
      {
        conversationId: 'conv-mon',
        parentConversationId: 'conv-root',
        agentName: 'monitor',
        displayName: 'monitor',
        title: '看门狗巡检',
        kind: 'monitor',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 3,
        turnsCount: 1,
        ctxTokens: 12000,
        contextMaxTokens: 200000,
        contextFillPct: 6.0,
        cacheHitRatePct: 90.0,
        estimatedCostUsd: 0.015,
        unexpectedDrops: 0,
        startedAtMs: base + 20_000,
        lastActiveMs: base + 50_000,
        activeDurationMs: 3200
      },
      {
        conversationId: 'conv-sub',
        parentConversationId: 'conv-root',
        agentName: 'research',
        displayName: 'research',
        title: '接口探查',
        kind: 'subagent',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 4,
        turnsCount: 1,
        ctxTokens: 18000,
        contextMaxTokens: 200000,
        contextFillPct: 9.0,
        cacheHitRatePct: 80.0,
        estimatedCostUsd: 0.02,
        unexpectedDrops: 0,
        startedAtMs: base + 25_000,
        lastActiveMs: base + 70_000,
        activeDurationMs: 5600
      },
      {
        conversationId: 'conv-helper',
        parentConversationId: 'conv-w1',
        agentName: 'svg-helper',
        displayName: 'svg-helper',
        title: '拓扑连线助手',
        kind: 'swarm_worker',
        depth: 2,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: true,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 5,
        turnsCount: 1,
        ctxTokens: 14000,
        contextMaxTokens: 200000,
        contextFillPct: 7.0,
        cacheHitRatePct: 78.5,
        estimatedCostUsd: 0.02,
        unexpectedDrops: 0,
        startedAtMs: base + 40_000,
        lastActiveMs: base + 95_000,
        activeDurationMs: 8900
      }
    ],
    edges: [
      { fromId: 'conv-root', toId: 'conv-w1', kind: 'spawn', label: 'swarm', count: 1 },
      { fromId: 'conv-root', toId: 'conv-mon', kind: 'spawn', label: 'monitor', count: 1 },
      { fromId: 'conv-root', toId: 'conv-sub', kind: 'spawn', label: 'subagent', count: 1 },
      { fromId: 'conv-w1', toId: 'conv-helper', kind: 'spawn', label: 'swarm', count: 1 },
      { fromId: 'conv-w1', toId: 'conv-root', kind: 'message', label: '1 条消息', count: 1 }
    ],
    tasks: [
      {
        id: 't1',
        title: '冻结契约审阅',
        status: 'done',
        owner: 'research',
        group: '后端与契约',
        dependencies: [],
        detail: '核查 insights-types.ts 与 fleet-view.mjs 字段契约。'
      },
      {
        id: 't2',
        title: '编队视图核心渲染',
        status: 'running',
        owner: 'wave3-fleet',
        group: '前端视图',
        dependencies: ['t1'],
        detail: '实现网络拓扑、泳道、任务与事件检查四区块。'
      },
      {
        id: 't3',
        title: '视觉走查与联调',
        status: 'pending',
        owner: 'wave3-fleet',
        group: '前端视图',
        dependencies: ['t2'],
        detail: '全链路验证聚焦联动、停靠预览与会话跳转。'
      }
    ],
    swimlanes: [
      { conversationId: 'conv-root', agentName: '主协调会话', startMs: base, endMs: base + 120_000, status: 'idle', label: '主协调会话 · Neon XHigh' },
      { conversationId: 'conv-w1', agentName: 'wave3-fleet', startMs: base + 15_000, endMs: base + 115_000, status: 'running', label: 'wave3-fleet · Hydrogen High' },
      { conversationId: 'conv-mon', agentName: 'monitor', startMs: base + 20_000, endMs: base + 50_000, status: 'idle', label: 'monitor · Flash' },
      { conversationId: 'conv-sub', agentName: 'research', startMs: base + 25_000, endMs: base + 70_000, status: 'idle', label: 'research · Flash' },
      { conversationId: 'conv-helper', agentName: 'svg-helper', startMs: base + 40_000, endMs: base + 95_000, status: 'killed', label: 'svg-helper · Flash' }
    ],
    messages: [
      {
        id: 'm1',
        tsMs: base + 15_000,
        fromId: 'conv-root',
        fromName: 'coordinator',
        toId: 'conv-w1',
        toName: 'wave3-fleet',
        kind: 'swarm_add',
        summary: '派生 wave3-fleet 负责编队 UI 实现',
        stepIndex: 3
      },
      {
        id: 'm2',
        tsMs: base + 25_000,
        fromId: 'conv-root',
        fromName: 'coordinator',
        toId: 'conv-sub',
        toName: 'research',
        kind: 'invoke_subagent',
        summary: '委派 research 调研协议字段',
        stepIndex: 4
      },
      {
        id: 'm3',
        tsMs: base + 40_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-helper',
        toName: 'svg-helper',
        kind: 'send_message',
        summary: '请计算三层贝塞尔连线锚点',
        stepIndex: 2
      },
      {
        id: 'm4',
        tsMs: base + 95_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-helper',
        toName: 'svg-helper',
        kind: 'status',
        summary: '退役成员 svg-helper',
        stepIndex: 5
      },
      {
        id: 'm5',
        tsMs: base + 110_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-root',
        toName: 'coordinator',
        kind: 'swarm_post',
        summary: '@coordinator 编队视图四区块初版已就绪',
        stepIndex: 7
      }
    ]
  };
}

test('源码编码、安全门禁与 esbuild 内存态打包校验', async () => {
  for (const rel of ['src/ui/session-fleet-view.ts', 'src/ui/session-views.css', 'test/fleet-ui.test.mjs']) {
    const full = join(ROOT_PATH, rel);
    const buf = readFileSync(full);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不能带 UTF-8 BOM`);
    assertCleanClientText(rel, buf.toString('utf8'));
  }

  const pkgMeta = JSON.parse(readFileSync(join(ROOT_PATH, 'package.json'), 'utf8'));
  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  const tabsBuilt = await esbuild.build({
    entryPoints: [join(ROOT_PATH, 'src/sidecar/session-tabs.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(String(pkgMeta.version || '0.7.1')),
      __TIANGONG_LOGO_AST__: JSON.stringify(['svg', { viewBox: '0 0 128 128', fill: 'none', stroke: 'currentColor' }, []]),
      __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify(cssText)
    },
    write: false,
    minify: true
  });
  const tabsBundle = tabsBuilt.outputFiles[0].text;
  assert.ok(tabsBundle.length > 500);
  assertCleanClientText('compiled session-tabs.js', tabsBundle);
});

test('三层家族拓扑、摘要条、角标联动、悬停谱系高亮与停靠预览/跳转回调', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const badges = [];
  const previews = [];
  const jumps = [];
  const rpcCalls = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params });
      return fixture;
    },
    onBadgeUpdate: (patch) => badges.push(patch),
    onOpenPreview: (req) => previews.push(req),
    onNavigateConversation: (cid) => jumps.push(cid)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 校验 RPC 参数与角标同步
  assert.equal(rpcCalls[0].method, 'insights.fleet');
  assert.deepEqual(rpcCalls[0].params, { conversationId: 'conv-root', forceRefresh: false });
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 5,
    fleetRunningCount: 1
  });

  // 校验顶部摘要条、Swarm 计划标与三层分组
  const text = container.textContent;
  assert.ok(text.includes('Swarm 计划已加载'));
  assert.ok(text.includes('185k'));
  assert.ok(text.includes('$0.245'));
  assert.ok(text.includes('81.2%'));
  assert.ok(text.includes('异常掉缓存 x1'));

  const tiers = container.querySelectorAll('.tg-fleet-tier');
  assert.equal(tiers.length, 3);
  assert.equal(tiers[0].getAttribute('data-depth'), '0');
  assert.equal(tiers[1].getAttribute('data-depth'), '1');
  assert.equal(tiers[2].getAttribute('data-depth'), '2');

  // 校验 SVG 谱系连线（4 条派生边 + 1 条消息边）
  const svg = container.querySelector('.tg-fleet-edge-svg');
  assert.ok(svg);
  assert.equal(svg.querySelectorAll('.tg-fleet-edge').length, 5);
  assert.equal(svg.querySelectorAll('.tg-fleet-edge.is-message').length, 1);

  // 校验当前会话跳转禁用，子成员预览与跳转正常触发
  const rootCard = container.querySelector('[data-member-id="conv-root"]');
  const rootJumpBtn = rootCard.querySelector('[data-tg-fleet-action="jump"]');
  assert.equal(rootJumpBtn.disabled, true);
  assert.equal(rootJumpBtn.textContent, '当前会话');
  rootJumpBtn.click();
  assert.equal(jumps.length, 0);

  const w1Card = container.querySelector('[data-member-id="conv-w1"]');
  const helperCard = container.querySelector('[data-member-id="conv-helper"]');
  const monCard = container.querySelector('[data-member-id="conv-mon"]');

  // 悬停高亮同谱系节点（w1 谱系为 root -> w1 -> helper；mon 应被弱化）
  w1Card.dispatch('mouseenter');
  assert.equal(rootCard.classList.contains('is-lineage'), true);
  assert.equal(w1Card.classList.contains('is-lineage'), true);
  assert.equal(helperCard.classList.contains('is-lineage'), true);
  assert.equal(monCard.classList.contains('is-dimmed'), true);
  w1Card.dispatch('mouseleave');
  assert.equal(monCard.classList.contains('is-dimmed'), false);

  // 点击按钮停靠预览与跳转
  w1Card.querySelector('[data-tg-fleet-action="preview"]').click();
  assert.deepEqual(previews[0], {
    kind: 'agent',
    title: 'wave3-fleet',
    conversationId: 'conv-root',
    targetConversationId: 'conv-w1'
  });

  w1Card.querySelector('[data-tg-fleet-action="jump"]').click();
  assert.deepEqual(jumps, ['conv-w1']);

  handle.unmount();
});

test('聚焦成员收窄泳道/任务/事件、泳道排序搜索收起安静、任务依赖链高亮与事件检查联动', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const previews = [];
  const jumps = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture,
    onOpenPreview: (req) => previews.push(req),
    onNavigateConversation: (cid) => jumps.push(cid)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 1. 泳道排序切换（最早优先 -> 最新优先）与收起安静泳道（conv-mon 无消息且空闲应隐藏）
  let laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(laneIds, ['conv-root', 'conv-w1', 'conv-mon', 'conv-sub', 'conv-helper']);

  container.querySelector('[data-tg-fleet-sort="desc"]').click();
  laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(laneIds, ['conv-helper', 'conv-sub', 'conv-mon', 'conv-w1', 'conv-root']);

  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();
  laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.equal(laneIds.includes('conv-mon'), false, '无消息且空闲的 monitor 泳道应被收起');
  assert.equal(laneIds.includes('conv-w1'), true);

  // 泳道关键词搜索保持输入框实例不销毁
  const laneSearch = container.querySelector('[data-tg-fleet-control="lane-search"]');
  laneSearch.value = 'svg-helper';
  laneSearch.dispatch('input');
  assert.equal(container.querySelector('[data-tg-fleet-control="lane-search"]'), laneSearch);
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-helper']
  );
  laneSearch.value = '';
  laneSearch.dispatch('input');
  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();

  // 2. 点击泳道事件点 m4，联动打开事件检查明细与参与方快捷按钮
  const dotM4 = container.querySelector('.tg-fleet-lane-dot[data-msg-id="m4"]');
  assert.ok(dotM4);
  dotM4.click();
  const detailCard = container.querySelector('.tg-fleet-inspector-detail');
  assert.ok(detailCard);
  assert.equal(detailCard.getAttribute('data-selected-msg-id'), 'm4');
  assert.ok(detailCard.textContent.includes('步骤 #5'));
  assert.ok(detailCard.textContent.includes('退役成员 svg-helper'));
  detailCard.querySelector('[data-tg-fleet-action="inspector-preview"][data-target-id="conv-helper"]').click();
  assert.equal(previews.at(-1).targetConversationId, 'conv-helper');
  detailCard.querySelector('[data-tg-fleet-action="inspector-jump"][data-target-id="conv-helper"]').click();
  assert.equal(jumps.at(-1), 'conv-helper');

  // 3. 任务分组、状态筛选、点击任务展开描述与高亮前置依赖链 t3 -> t2 -> t1
  const t3Card = container.querySelector('.tg-fleet-task-item[data-task-id="t3"]');
  t3Card.click();
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t3"]').classList.contains('is-selected'), true);
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t2"]').classList.contains('is-dep-upstream'), true);
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t1"]').classList.contains('is-dep-upstream'), true);
  assert.ok(container.querySelector('.tg-fleet-task-detail').textContent.includes('t2 (编队视图核心渲染) -> t1 (冻结契约审阅)'));

  container.querySelector('[data-tg-task-status="done"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t1']
  );
  container.querySelector('[data-tg-task-status="all"]').click();

  container.querySelector('[data-tg-task-group="前端视图"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t2', 't3']
  );
  container.querySelector('[data-tg-task-group="all"]').click();

  // 4. 点击成员卡片、泳道行或任务归属成员触发聚焦收窄与清除聚焦
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'));
  assert.ok(container.textContent.includes('仅看成员：wave3-fleet'));
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-w1']
  );
  // 再次点击同一成员卡片应取消聚焦
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);

  // 点击泳道行应聚焦对应成员
  container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-helper"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-helper"]'));
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();

  container.querySelector('.tg-fleet-task-item[data-task-id="t1"]').querySelector('[data-tg-fleet-action="focus-owner"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-sub"]'));
  assert.ok(container.textContent.includes('仅看成员：research'));
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-sub']
  );
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t1']
  );
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m2']
  );

  // 清除聚焦恢复全量
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-focus-pill="conv-sub"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);
  assert.equal(container.querySelectorAll('.tg-fleet-task-item').length, 3);
  assert.equal(container.querySelectorAll('.tg-fleet-msg-item').length, 5);

  // 5. 事件检查类型胶囊与搜索过滤
  container.querySelector('[data-tg-msg-kind="swarm_post"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m5']
  );
  container.querySelector('[data-tg-msg-kind="all"]').click();
  const msgSearch = container.querySelector('[data-tg-fleet-control="msg-search"]');
  msgSearch.value = '贝塞尔';
  msgSearch.dispatch('input');
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m3']
  );

  handle.unmount();
});

test('Redux notifyLiveUpdate 原地实时刷新运行态/步数/新派生节点与角标推送', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const badges = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture,
    onBadgeUpdate: (b) => badges.push(b)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  const w1CardBefore = container.querySelector('[data-member-id="conv-w1"]');
  const rootCardBefore = container.querySelector('[data-member-id="conv-root"]');

  // 传入单条 LiveConversationSummary（模拟 session-tabs.js 实时推送）：root 启动运行且步数上涨
  handle.notifyLiveUpdate({
    conversationId: 'conv-root',
    title: '主协调会话',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 19,
    agentName: '',
    parentConversationId: '',
    workspaceUris: [],
    lastModifiedMs: Date.now(),
    unread: false
  });

  // 验证原地刷新（未销毁原卡片 DOM 实例）
  assert.equal(container.querySelector('[data-member-id="conv-root"]'), rootCardBefore);
  assert.equal(rootCardBefore.classList.contains('is-running'), true);
  assert.ok(rootCardBefore.textContent.includes('步数：19'));
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 5,
    fleetRunningCount: 2
  });

  // 传入完整 liveMap：w1 完成运行（步数 15），同时新派生出一个 worker-2
  const liveMap = new Map([
    ['conv-root', { conversationId: 'conv-root', title: '主协调会话', status: 'IDLE', isRunning: false, notFullyIdle: false, killed: false, stepCount: 20, agentName: '', parentConversationId: '', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }],
    ['conv-w1', { conversationId: 'conv-w1', title: '编队视图开发', status: 'IDLE', isRunning: false, notFullyIdle: false, killed: false, stepCount: 15, agentName: 'wave3-fleet', parentConversationId: 'conv-root', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }],
    ['conv-w2', { conversationId: 'conv-w2', title: '测试验证', status: 'RUNNING', isRunning: true, notFullyIdle: true, killed: false, stepCount: 3, agentName: 'wave3-verifier', parentConversationId: 'conv-root', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }]
  ]);
  handle.notifyLiveUpdate(liveMap);

  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 6);
  const w2Card = container.querySelector('[data-member-id="conv-w2"]');
  assert.ok(w2Card);
  assert.equal(w2Card.classList.contains('is-running'), true);
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 6,
    fleetRunningCount: 1
  });

  // 再次仅更新步数时原地更新 w1CardBefore / w2Card
  const w2Before = container.querySelector('[data-member-id="conv-w2"]');
  liveMap.set('conv-w2', {
    ...liveMap.get('conv-w2'),
    stepCount: 8,
    isRunning: false,
    status: 'IDLE'
  });
  handle.notifyLiveUpdate(liveMap);
  assert.equal(container.querySelector('[data-member-id="conv-w2"]'), w2Before);
  assert.equal(w2Before.classList.contains('is-running'), false);
  assert.ok(w2Before.textContent.includes('步数：8'));
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 6,
    fleetRunningCount: 0
  });
  assert.ok(w1CardBefore);

  handle.unmount();
});

test('单会话优雅降级、慢回包竞态丢弃、强制刷新与 unmount 彻底清理', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const badges = [];
  let resolveSlow = null;
  let callIndex = 0;

  const singleFixture = {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-solo',
    rootConversationId: 'conv-solo',
    hasSwarmPlan: false,
    swarmPlanPath: '',
    summary: {
      totalMembers: 1,
      runningCount: 0,
      idleCount: 1,
      killedCount: 0,
      totalTokens: 25000,
      totalCostUsd: 0.032,
      avgCacheHitRatePct: 70.0
    },
    members: [
      {
        conversationId: 'conv-solo',
        parentConversationId: '',
        agentName: '',
        displayName: '独立单会话',
        title: '独立单会话',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon',
        stepsCount: 4,
        turnsCount: 2,
        ctxTokens: 25000,
        contextMaxTokens: 1000000,
        contextFillPct: 2.5,
        cacheHitRatePct: 70.0,
        estimatedCostUsd: 0.032,
        unexpectedDrops: 0,
        startedAtMs: 1000,
        lastActiveMs: 2000,
        activeDurationMs: 1000
      }
    ],
    edges: [],
    tasks: [],
    swimlanes: [
      { conversationId: 'conv-solo', agentName: '独立单会话', startMs: 1000, endMs: 2000, status: 'idle', label: '独立单会话' }
    ],
    messages: []
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-old',
    callHost: (method, params) => {
      assert.equal(method, 'insights.fleet');
      callIndex += 1;
      if (params.conversationId === 'conv-old') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (params.conversationId === 'conv-solo' && params.forceRefresh) {
        return Promise.reject(new Error('模拟短暂超时'));
      }
      return Promise.resolve(singleFixture);
    },
    onBadgeUpdate: (b) => badges.push(b)
  });

  // 在旧请求未返回前切换到新会话 conv-solo
  handle.setConversation('conv-solo');
  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 1);

  // 让慢回包晚到达，应被 seq/conv 竞态防护彻底丢弃
  resolveSlow(buildThreeTierFleetFixture());
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 1);
  assert.ok(container.textContent.includes('独立单会话'));
  assert.ok(
    container.textContent.includes('当前会话暂无派生的 Swarm Worker 或子代理，启动多代理协作后将实时呈现拓扑与消息泳道')
  );
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-solo',
    fleetMemberCount: 1,
    fleetRunningCount: 0
  });

  // 强制刷新失败时应保留既有卡片并以非阻断警告条提示
  container.querySelector('[data-tg-fleet-action="refresh"]').click();
  await waitFor(() => container.querySelector('.tg-fleet-warn-banner'));
  assert.ok(container.querySelector('.tg-fleet-warn-banner').textContent.includes('模拟短暂超时'));
  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 1);
  assert.ok(callIndex >= 3);

  // unmount 彻底清理 DOM 并忽略后续通知
  handle.unmount();
  assert.equal(container.children.length, 0);
  handle.notifyLiveUpdate(null);
  handle.setConversation('conv-after-unmount');
  assert.equal(container.children.length, 0);
});

test('实时更新后事件检查交互不回退泳道状态、hide-quiet 唤醒与空成员字段防护', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  fixture.members[2].agentName = null;
  fixture.members[2].displayName = undefined;
  fixture.tasks.push({
    id: 't-null-owner',
    title: '空成员名称回归验证',
    status: 'pending',
    owner: 'unknown-owner',
    group: '前端视图',
    dependencies: [],
    detail: ''
  });

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 将 conv-root 置为运行中
  handle.notifyLiveUpdate({
    conversationId: 'conv-root',
    title: '主协调会话',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 22,
    agentName: '',
    parentConversationId: '',
    workspaceUris: [],
    lastModifiedMs: Date.now(),
    unread: false
  });

  // 点击事件行 m5 不得把 conv-root 泳道回退为 T0 旧快照
  const msgM5 = container.querySelector('.tg-fleet-msg-item[data-msg-id="m5"]');
  assert.ok(msgM5);
  msgM5.click();
  const rootLane = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  assert.ok(rootLane);
  assert.equal(rootLane.querySelector('.tg-fleet-lane-bar').classList.contains('is-running'), true);
  assert.ok(rootLane.textContent.includes('运行中'));

  // 聚焦含 null/undefined 名称字段的成员不应抛 TypeError
  container.querySelector('[data-member-id="conv-mon"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-mon"]'));
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();

  // 开启收起安静泳道后 conv-mon 隐藏；转为 running 时应立即显现
  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), null);

  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 23,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 4,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));

  const monLane = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]');
  assert.ok(monLane, '安静泳道转为运行中后应立即重建显现');
  assert.equal(monLane.querySelector('.tg-fleet-lane-bar').classList.contains('is-running'), true);

  // R2-M1: hideQuietLanes=true 下存在有消息的 idle 泳道与 running 泳道，仅步数变化时必须原地刷新零重建
  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 24,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 5,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));
  const rootLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  const monLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]');
  assert.ok(rootLaneRef && monLaneRef);

  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 25,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 6,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));

  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]'), rootLaneRef, '有消息的 idle 泳道不应被误重建');
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), monLaneRef, 'visible running 泳道不应被误重建');
  assert.ok(container.querySelector('[data-member-id="conv-mon"]').textContent.includes('步数：6'));

  // 聚焦某成员隐藏另一 running 成员时，同样不应触发无意义泳道重建
  container.querySelector('[data-member-id="conv-root"]').click();
  const focusedRootLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), null);
  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 26,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 7,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]'), focusedRootLaneRef, '被聚焦过滤隐藏的 running 成员不应导致反复重建');

  // 校验 narrator 角色徽标与编队分工提示文案
  assert.ok(
    container.querySelector('[data-tg-fleet-scope-hint="swarm"]')?.textContent.includes('原生 Swarm 面板'),
    '存在 Swarm 成员时顶部应明确提示与原生 Swarm 面板的分工边界'
  );

  handle.unmount();
});

test('R1 Major-9 回归: 纯子代理家族显示 family 分工提示，实时推送 narrator-1 后升级 swarm 提示并渲染叙事观察员徽标与卡片', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 10, 0, 0);

  const familyOnlyFixture = {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-root',
    rootConversationId: 'conv-root',
    hasSwarmPlan: false,
    swarmPlanPath: '',
    summary: {
      totalMembers: 2,
      runningCount: 0,
      idleCount: 2,
      killedCount: 0,
      totalTokens: 42000,
      totalCostUsd: 0.05,
      avgCacheHitRatePct: 80.0
    },
    members: [
      {
        conversationId: 'conv-root',
        parentConversationId: '',
        agentName: '',
        displayName: '主会话',
        title: '纯子代理测试',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon',
        stepsCount: 6,
        turnsCount: 2,
        ctxTokens: 30000,
        contextMaxTokens: 1000000,
        contextFillPct: 3.0,
        cacheHitRatePct: 82.0,
        estimatedCostUsd: 0.04,
        unexpectedDrops: 0,
        startedAtMs: base,
        lastActiveMs: base + 60_000,
        activeDurationMs: 4000
      },
      {
        conversationId: 'conv-sub-only',
        parentConversationId: 'conv-root',
        agentName: 'research',
        displayName: 'research',
        title: '只读调研',
        kind: 'subagent',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 3,
        turnsCount: 1,
        ctxTokens: 12000,
        contextMaxTokens: 200000,
        contextFillPct: 6.0,
        cacheHitRatePct: 75.0,
        estimatedCostUsd: 0.01,
        unexpectedDrops: 0,
        startedAtMs: base + 10_000,
        lastActiveMs: base + 30_000,
        activeDurationMs: 1800
      }
    ],
    edges: [
      { fromId: 'conv-root', toId: 'conv-sub-only', kind: 'spawn', label: 'subagent', count: 1 }
    ],
    tasks: [],
    swimlanes: [
      { conversationId: 'conv-root', agentName: '主会话', startMs: base, endMs: base + 60_000, status: 'idle', label: '主会话 · Neon' },
      { conversationId: 'conv-sub-only', agentName: 'research', startMs: base + 10_000, endMs: base + 30_000, status: 'idle', label: 'research · Flash' }
    ],
    messages: []
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => familyOnlyFixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 2);

  // 1) 仅 root + subagent（hasSwarmPlan: false）时渲染 family 分工提示且不含原生 Swarm 面板字样
  const familyHint = container.querySelector('[data-tg-fleet-scope-hint="family"]');
  assert.ok(familyHint, '仅 root + subagent 且无 Swarm 计划时应渲染 family 分工提示');
  assert.equal(familyHint.textContent.includes('原生 Swarm 面板'), false, '非 Swarm 家族不应提示原生 Swarm 面板');
  assert.equal(container.querySelector('[data-tg-fleet-scope-hint="swarm"]'), null);

  // 2) 实时推送 narrator-1（parentConversationId: 'conv-root'）后，渲染 narrator 节点卡片、叙事观察员徽标并升级为 swarm 提示
  handle.notifyLiveUpdate({
    conversationId: 'conv-nar-live',
    title: 'narrator-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 2,
    agentName: 'narrator-1',
    parentConversationId: 'conv-root',
    workspaceUris: [],
    lastModifiedMs: base + 70_000,
    unread: false
  });

  const narCard = container.querySelector('[data-member-id="conv-nar-live"]');
  assert.ok(narCard, '推送实时 narrator-1 后必须渲染对应节点卡片');
  const narBadge = narCard.querySelector('.tg-fleet-badge.is-narrator');
  assert.ok(narBadge, 'narrator 节点卡片必须渲染 .tg-fleet-badge.is-narrator');
  assert.equal(narBadge.textContent, '叙事观察员');

  const swarmHint = container.querySelector('[data-tg-fleet-scope-hint="swarm"]');
  assert.ok(swarmHint, '纳入 narrator 成员后顶部分工提示必须升级为 swarm');
  assert.ok(swarmHint.textContent.includes('原生 Swarm 面板'));

  handle.unmount();
});

test('Phase 3 静态门禁：第 5 节追加 CSS 与 renderAgentInspector 全类名以 tg-ctx- 开头', async () => {
  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  const section5Marker = '5. 编队成员检视器（AgentInspector）与编队任务范围增强样式';
  const sec5Idx = cssText.indexOf(section5Marker);
  assert.ok(sec5Idx > 0, 'session-views.css 末尾必须包含第 5 节追加样式');
  const sec5Css = cssText.slice(sec5Idx).replace(/\/\*[\s\S]*?\*\//g, '');

  const selectorBlocks = [...sec5Css.matchAll(/([^{}@]+)\{/g)].map((m) => m[1]);
  const cssClasses = new Set();
  for (const sel of selectorBlocks) {
    for (const match of sel.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
      cssClasses.add(match[1]);
    }
  }
  assert.ok(cssClasses.size >= 30, '第 5 节应包含完整 AgentInspector 与任务增强样式');
  for (const cls of cssClasses) {
    assert.ok(cls.startsWith('tg-ctx-'), `第 5 节新增 CSS 类名必须以 tg-ctx- 开头，发现：${cls}`);
  }

  const { renderAgentInspector } = await loadCompiledFleetModule();
  assert.equal(typeof renderAgentInspector, 'function');
  const { doc } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 11, 0, 0);
  const el = renderAgentInspector(doc, {
    member: {
      conversationId: 'conv-gate',
      parentConversationId: 'conv-root',
      agentName: 'p3-fleet',
      displayName: 'p3-fleet',
      title: 'Gate Check',
      kind: 'swarm_worker',
      depth: 1,
      isSelf: false,
      isRoot: false,
      status: 'RUNNING',
      isRunning: true,
      killed: false,
      model: 'custom-model',
      modelLabel: 'Custom Model',
      stepsCount: 3,
      turnsCount: 1,
      ctxTokens: 16000,
      contextMaxTokens: 200000,
      contextFillPct: 8.0,
      cacheHitRatePct: 65.0,
      estimatedCostUsd: 0.012,
      unexpectedDrops: 1,
      startedAtMs: base,
      lastActiveMs: base + 10_000,
      activeDurationMs: 4200,
      initialPromptPreview: '初始任务说明',
      lastReplyPreview: '最新回复摘要',
      unpricedCalls: 2,
      dataTruncated: true
    },
    tasks: [
      {
        id: 't-gate',
        title: '静态门禁任务',
        status: 'in_progress',
        owner: 'p3-fleet',
        group: 'UI',
        dependencies: [],
        source: 'delegation',
        stepIndex: 5,
        writeScopes: ['src/ui/session-fleet-view.ts']
      }
    ],
    messages: [
      {
        id: 'm-gate',
        tsMs: base + 5000,
        fromId: 'conv-gate',
        fromName: 'p3-fleet',
        toId: 'conv-root',
        toName: 'coordinator',
        kind: 'swarm_post',
        summary: '门禁消息',
        stepIndex: 3
      }
    ],
    recentSteps: [
      {
        stepIndex: 1,
        turnIndex: 1,
        generationIdx: 1,
        stepType: 'ASSISTANT_RESPONSE',
        category: 'answer',
        status: 'DONE',
        tsMs: base + 6000,
        durationMs: 1200,
        role: 'assistant',
        title: '完成校验',
        preview: '完成校验',
        estimatedTokens: 320,
        deltaTokens: 320,
        thinkingTokens: 100,
        answerTokens: 220,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: true
      }
    ],
    recentEvents: [
      {
        id: 'ev-1',
        type: 'cache_drop',
        label: '缓存重建',
        tsMs: base + 4000,
        stepIndex: 1,
        generationIdx: 1,
        turnIndex: 1,
        severity: 'warn',
        summary: '前缀变化导致重建'
      }
    ]
  });

  const walkElements = (node, visitor) => {
    visitor(node);
    for (const c of node.children) {
      if (c.nodeType === 1) walkElements(c, visitor);
    }
  };
  walkElements(el, (node) => {
    const clsAttr = node.getAttribute('class') || '';
    for (const token of clsAttr.split(/\s+/).filter(Boolean)) {
      assert.ok(token.startsWith('tg-ctx-'), `renderAgentInspector DOM 类名必须以 tg-ctx- 开头，发现：${token}`);
    }
  });
});

test('renderAgentInspector 完整渲染：头部徽标、指标网格、回调与 5 个可折叠区块及最新 8 条通信截断', async () => {
  const { renderAgentInspector } = await loadCompiledFleetModule();
  const { doc } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 12, 0, 0);
  const jumped = [];
  const openedCtx = [];

  const messages = [];
  for (let i = 1; i <= 12; i++) {
    const isOut = i % 2 === 0;
    messages.push({
      id: `msg-${i}`,
      tsMs: base + i * 1000,
      fromId: isOut ? 'conv-w1' : 'conv-root',
      fromName: isOut ? 'wave3-fleet' : 'coordinator',
      toId: isOut ? 'conv-root' : 'conv-w1',
      toName: isOut ? 'coordinator' : 'wave3-fleet',
      kind: isOut ? 'swarm_post' : 'send_message',
      summary: `第 ${i} 条跨 Agent 通信摘要`,
      stepIndex: i
    });
  }

  const el = renderAgentInspector(doc, {
    member: {
      conversationId: 'conv-w1',
      parentConversationId: 'conv-root',
      agentName: 'wave3-fleet',
      displayName: 'wave3-fleet',
      title: '编队视图升级',
      kind: 'swarm_worker',
      depth: 1,
      isSelf: false,
      isRoot: false,
      status: 'RUNNING',
      isRunning: true,
      killed: false,
      model: 'neon-xhigh',
      modelLabel: 'Neon XHigh',
      stepsCount: 14,
      turnsCount: 4,
      ctxTokens: 160000,
      contextMaxTokens: 200000,
      contextFillPct: 80.0,
      cacheHitRatePct: 76.4,
      estimatedCostUsd: 0.142,
      unexpectedDrops: 2,
      startedAtMs: base,
      lastActiveMs: base + 30_000,
      activeDurationMs: 18500,
      initialPromptPreview: '实现编队成员检视器与写入范围重叠检测。',
      lastReplyPreview: '已完成 renderAgentInspector 与任务聚焦泳道联动。',
      unpricedCalls: 3,
      dataTruncated: true
    },
    tasks: [
      {
        id: 't-insp-1',
        title: '导出 AgentInspector 组件',
        status: 'in_progress',
        owner: 'wave3-fleet',
        group: 'Phase 3',
        dependencies: [],
        source: 'swarm_plan',
        writeScopes: ['src/ui/session-fleet-view.ts', 'src/ui/session-views.css'],
        detail: '严格遵循纯 DOM 与 tg-ctx- 前缀门禁。'
      }
    ],
    messages,
    recentSteps: [
      {
        stepIndex: 13,
        turnIndex: 4,
        generationIdx: 4,
        stepType: 'TOOL_CALL',
        category: 'tools',
        status: 'ERROR',
        tsMs: base + 25_000,
        durationMs: 920,
        role: 'tool',
        title: 'edit_file 失败重试',
        preview: 'edit_file 失败重试',
        estimatedTokens: 450,
        deltaTokens: 450,
        thinkingTokens: 0,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: true,
        hasTruncatedContent: false,
        hasFullDetail: true
      }
    ],
    recentEvents: [
      {
        id: 'evt-drop',
        type: 'cache_drop',
        label: '异常掉缓存',
        tsMs: base + 20_000,
        stepIndex: 12,
        generationIdx: 3,
        turnIndex: 3,
        severity: 'danger',
        summary: '系统前缀规则变更引发重建'
      }
    ],
    onJumpSession: (cid) => jumped.push(cid),
    onOpenContextTab: (cid) => openedCtx.push(cid)
  });

  assert.equal(el.classList.contains('tg-ctx-agent-inspector'), true);
  const fullText = el.textContent;
  assert.ok(fullText.includes('wave3-fleet'));
  assert.ok(fullText.includes('Swarm Worker'));
  assert.ok(fullText.includes('运行中'));
  assert.ok(fullText.includes('Neon XHigh'));
  assert.ok(fullText.includes('未定价 · 3 次'));
  assert.ok(fullText.includes('数据已裁剪'));
  assert.ok(fullText.includes('80.0% (160k/200k)'));
  assert.ok(fullText.includes('76.4%'));
  assert.ok(fullText.includes('$0.142'));
  assert.ok(fullText.includes('14 / 4'));
  assert.ok(fullText.includes('18.5s'));
  assert.ok(fullText.includes('2 次'));

  // 校验水位条阈值高亮与脉动点
  const ctxFill = el.querySelector('.tg-ctx-agent-ctx-fill');
  assert.ok(ctxFill.classList.contains('tg-ctx-is-warn'));
  assert.equal(ctxFill.style.width, '80.0%');
  assert.ok(el.querySelector('.tg-ctx-agent-pulse'));

  // 校验头部按钮回调
  el.querySelector('[data-tg-ctx-agent-action="open-context"]').click();
  el.querySelector('[data-tg-ctx-agent-action="jump-session"]').click();
  assert.deepEqual(openedCtx, ['conv-w1']);
  assert.deepEqual(jumped, ['conv-w1']);

  // 校验 5 个可折叠区块内容与折叠切换
  const sections = el.querySelectorAll('[data-tg-agent-section]');
  assert.equal(sections.length, 5);
  const promptSec = el.querySelector('[data-tg-agent-section="initial-prompt"]');
  assert.ok(promptSec.textContent.includes('实现编队成员检视器与写入范围重叠检测。'));
  const promptToggle = promptSec.querySelector('.tg-ctx-agent-section-toggle');
  const promptBody = promptSec.querySelector('.tg-ctx-agent-section-body');
  assert.equal(promptToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(promptBody.hidden, false);
  promptToggle.click();
  assert.equal(promptToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(promptBody.hidden, true);
  assert.equal(promptSec.classList.contains('tg-ctx-is-collapsed'), true);

  const replySec = el.querySelector('[data-tg-agent-section="last-reply"]');
  assert.ok(replySec.textContent.includes('已完成 renderAgentInspector 与任务聚焦泳道联动。'));

  const tasksSec = el.querySelector('[data-tg-agent-section="tasks"]');
  assert.ok(tasksSec.textContent.includes('导出 AgentInspector 组件'));
  assert.ok(tasksSec.textContent.includes('src/ui/session-fleet-view.ts'));

  // 通信列表仅渲染最新 8 条（msg-5 .. msg-12），不渲染旧的 msg-1 .. msg-4
  const msgItems = el.querySelectorAll('.tg-ctx-agent-msg-item');
  assert.equal(msgItems.length, 8);
  assert.ok(el.querySelector('[data-tg-agent-section="messages"]').textContent.includes('最新 8 / 共 12 条'));
  assert.equal(msgItems[0].getAttribute('data-tg-agent-msg-id'), 'msg-12');
  assert.equal(msgItems[0].getAttribute('data-tg-agent-msg-dir'), 'out');
  assert.ok(msgItems[0].textContent.includes('发出'));
  assert.equal(msgItems[1].getAttribute('data-tg-agent-msg-dir'), 'in');
  assert.ok(msgItems[1].textContent.includes('收到'));
  assert.equal(el.querySelector('[data-tg-agent-msg-id="msg-4"]'), null);

  // 第 5 区块最近步骤与事件
  const stepsEventsSec = el.querySelector('[data-tg-agent-section="steps-events"]');
  assert.ok(stepsEventsSec);
  assert.ok(stepsEventsSec.textContent.includes('系统前缀规则变更引发重建'));
  assert.ok(stepsEventsSec.textContent.includes('edit_file 失败重试'));
  assert.ok(stepsEventsSec.textContent.includes('错误'));
});

test('Fleet 主视图：全局 dataTruncated 提示条、成员 unpriced/truncated 轻标与网格下方内嵌检视卡', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  fixture.dataTruncated = false;
  fixture.summary.dataTruncated = true;
  fixture.members[1].unpricedCalls = 4;
  fixture.members[1].dataTruncated = true;
  fixture.members[1].initialPromptPreview = '负责实现编队内嵌检视面板';
  fixture.members[1].lastReplyPreview = '正在跑单测验证';

  const previews = [];
  const jumps = [];
  const ctxTabs = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture,
    onOpenPreview: (req) => previews.push(req),
    onNavigateConversation: (cid) => jumps.push(cid),
    onOpenContextTab: (cid) => ctxTabs.push(cid)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 1. 顶部 KPI 下方渲染超大编队窗口化提示条
  const truncBanner = container.querySelector('[data-tg-fleet-truncated="true"]');
  assert.ok(truncBanner, 'summary.dataTruncated 为 true 时应渲染提示条');
  assert.ok(truncBanner.textContent.includes('4MB 安全预算'));

  // 2. 成员卡片展示 unpricedCalls 与 dataTruncated 轻标
  const w1Card = container.querySelector('[data-member-id="conv-w1"]');
  const unpricedFlag = w1Card.querySelector('[data-tg-member-flag="unpriced"]');
  const truncFlag = w1Card.querySelector('[data-tg-member-flag="truncated"]');
  assert.ok(unpricedFlag);
  assert.equal(unpricedFlag.textContent, '未定价 x4');
  assert.ok(truncFlag);
  assert.equal(truncFlag.textContent, '数据已裁剪');

  // 3. 选中成员在网格下方展开内嵌 renderAgentInspector 紧凑检视卡
  w1Card.click();
  const inlineWrap = container.querySelector('[data-tg-fleet-inline-inspector="conv-w1"]');
  assert.ok(inlineWrap, '选中成员后应在成员网格下方展开内嵌检视卡');
  const inspectorEl = inlineWrap.querySelector('.tg-ctx-agent-inspector.tg-ctx-is-compact');
  assert.ok(inspectorEl);
  assert.ok(inspectorEl.textContent.includes('负责实现编队内嵌检视面板'));
  assert.ok(inspectorEl.textContent.includes('正在跑单测验证'));

  // 检验内嵌操作按钮：停靠侧栏查看 / 跳转会话 / 查看上下文
  inlineWrap.querySelector('[data-tg-fleet-action="inline-dock"]').click();
  inlineWrap.querySelector('[data-tg-fleet-action="inline-jump"]').click();
  inspectorEl.querySelector('[data-tg-ctx-agent-action="open-context"]').click();
  assert.equal(previews.at(-1).targetConversationId, 'conv-w1');
  assert.equal(jumps.at(-1), 'conv-w1');
  assert.equal(ctxTabs.at(-1), 'conv-w1');

  // 用户收起其中「初始任务提示」后推送 live update，检视卡应原地更新步数且保持折叠态
  const promptToggle = inspectorEl
    .querySelector('[data-tg-agent-section="initial-prompt"]')
    .querySelector('.tg-ctx-agent-section-toggle');
  promptToggle.click();
  assert.equal(promptToggle.getAttribute('aria-expanded'), 'false');

  handle.notifyLiveUpdate({
    conversationId: 'conv-w1',
    title: '编队视图开发',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 18,
    agentName: 'wave3-fleet',
    parentConversationId: 'conv-root',
    workspaceUris: [],
    lastModifiedMs: Date.now(),
    unread: false
  });
  const refreshedInspector = container
    .querySelector('[data-tg-fleet-inline-inspector="conv-w1"]')
    .querySelector('.tg-ctx-agent-inspector');
  assert.ok(refreshedInspector.textContent.includes('18 / 2'));
  assert.equal(
    refreshedInspector
      .querySelector('[data-tg-agent-section="initial-prompt"]')
      .querySelector('.tg-ctx-agent-section-toggle')
      .getAttribute('aria-expanded'),
    'false',
    '实时刷新应保留用户手动折叠态'
  );

  // 4. 一键收起检视卡（不取消成员聚焦过滤），再次展开或切换成员恢复
  container.querySelector('[data-tg-fleet-action="inline-collapse"]').click();
  assert.equal(container.querySelector('.tg-ctx-agent-inspector'), null);
  assert.ok(container.querySelector('[data-tg-fleet-inline-collapsed="conv-w1"]'));
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'), '一键收起不应取消成员过滤');

  container.querySelector('[data-tg-fleet-action="inline-expand"]').click();
  assert.ok(
    container
      .querySelector('[data-tg-fleet-inline-inspector="conv-w1"]')
      .querySelector('.tg-ctx-agent-inspector')
  );

  // 切换到另一成员 conv-sub 自动展开对应检视卡
  container.querySelector('[data-member-id="conv-sub"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-inline-inspector="conv-sub"]'));

  handle.unmount();
});

test('协作任务板：source 来源徽标、stepIndex、writeScopes 重叠冲突预警与按任务聚焦泳道联动', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  fixture.tasks = [
    {
      id: 't-a',
      title: 'UI 视图重构',
      status: 'in_progress',
      owner: 'wave3-fleet',
      group: '前端',
      dependencies: [],
      source: 'swarm_plan',
      writeScopes: ['src/ui/']
    },
    {
      id: 't-b',
      title: '委派协议审阅',
      status: 'pending',
      owner: 'research',
      group: '调研',
      dependencies: [],
      source: 'delegation',
      stepIndex: 9,
      writeScopes: ['src/ui/session-fleet-view.ts']
    },
    {
      id: 't-c',
      title: '核心模块与旧UI清理',
      status: 'todo',
      owner: 'monitor',
      group: '核心',
      dependencies: [],
      source: 'swarm_plan',
      writeScopes: ['src/ui-legacy/other.ts', 'src/core/a.ts']
    },
    {
      id: 't-d',
      title: '已完成历史任务',
      status: 'done',
      owner: 'svg-helper',
      group: '归档',
      dependencies: [],
      source: 'swarm_plan',
      writeScopes: ['src/ui/session-fleet-view.ts']
    },
    {
      id: 't-e',
      title: '核心目录改造',
      status: 'running',
      owner: 'wave3-fleet',
      group: '核心',
      dependencies: [],
      source: 'swarm_plan',
      writeScopes: ['src/core/*']
    }
  ];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-task-item').length === 5);

  const cardA = container.querySelector('.tg-fleet-task-item[data-task-id="t-a"]');
  const cardB = container.querySelector('.tg-fleet-task-item[data-task-id="t-b"]');
  const cardC = container.querySelector('.tg-fleet-task-item[data-task-id="t-c"]');
  const cardD = container.querySelector('.tg-fleet-task-item[data-task-id="t-d"]');
  const cardE = container.querySelector('.tg-fleet-task-item[data-task-id="t-e"]');

  // 1. 来源徽标与委派 stepIndex
  assert.equal(cardA.querySelector('[data-tg-task-source="swarm_plan"]').textContent, 'Swarm 计划');
  assert.equal(cardB.querySelector('[data-tg-task-source="delegation"]').textContent, '子代理委派');
  assert.equal(cardB.querySelector('[data-tg-task-step="9"]').textContent, '#9');

  // 2. writeScopes 胶囊与目录前缀/通配冲突预警（已完成任务不参与冲突，兄弟目录不误报）
  assert.ok(cardA.textContent.includes('写入范围重叠: src/ui/session-fleet-view.ts'));
  assert.ok(cardB.textContent.includes('写入范围重叠: src/ui/session-fleet-view.ts'));
  assert.equal(
    cardA.querySelector('[data-tg-scope-path="src/ui/"]').classList.contains('tg-ctx-is-conflict'),
    true
  );
  assert.equal(
    cardB.querySelector('[data-tg-scope-path="src/ui/session-fleet-view.ts"]').classList.contains('tg-ctx-is-conflict'),
    true
  );

  // t-c 的 src/ui-legacy/other.ts 不冲突，但 src/core/a.ts 与 t-e 的 src/core/* 重叠
  assert.equal(
    cardC.querySelector('[data-tg-scope-path="src/ui-legacy/other.ts"]').classList.contains('tg-ctx-is-conflict'),
    false,
    '兄弟目录前缀不得误报重叠'
  );
  assert.equal(
    cardC.querySelector('[data-tg-scope-path="src/core/a.ts"]').classList.contains('tg-ctx-is-conflict'),
    true
  );
  assert.ok(cardC.textContent.includes('写入范围重叠: src/core/a.ts'));
  assert.ok(cardE.textContent.includes('写入范围重叠: src/core/a.ts'));

  // 已完成任务 t-d 不应被标记冲突
  assert.equal(cardD.querySelector('[data-tg-task-conflict]'), null);
  assert.equal(cardD.classList.contains('tg-ctx-task-has-conflict'), false);

  // 3. 按任务聚焦泳道联动：聚焦 t-b (owner = research -> conv-sub, 关联消息 m2: conv-root -> conv-sub)
  cardB.querySelector('[data-tg-fleet-action="focus-task"]').click();
  const taskPill = container.querySelector('[data-tg-fleet-task-pill="t-b"]');
  assert.ok(taskPill, '点击按此任务聚焦泳道后顶部应出现任务过滤胶囊');
  assert.ok(taskPill.textContent.includes('委派协议审阅'));

  // 泳道收窄为 conv-root 与 conv-sub，且 conv-root 泳道上仅保留关联消息点 m2
  const focusedLaneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(focusedLaneIds, ['conv-root', 'conv-sub']);
  const rootLaneDots = container
    .querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]')
    .querySelectorAll('.tg-fleet-lane-dot')
    .map((d) => d.getAttribute('data-msg-id'));
  assert.deepEqual(rootLaneDots, ['m2']);

  // 网络图中归属成员与通信方高亮，其余成员弱化
  assert.equal(container.querySelector('[data-member-id="conv-sub"]').classList.contains('tg-ctx-is-task-owner'), true);
  assert.equal(container.querySelector('[data-member-id="conv-root"]').classList.contains('is-lineage'), true);
  assert.equal(container.querySelector('[data-member-id="conv-mon"]').classList.contains('is-dimmed'), true);

  // 再次点击任务聚焦按钮取消聚焦，恢复全量泳道与消息点
  container
    .querySelector('.tg-fleet-task-item[data-task-id="t-b"]')
    .querySelector('[data-tg-fleet-action="focus-task"]')
    .click();
  assert.equal(container.querySelector('[data-tg-fleet-task-pill="t-b"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);
  assert.equal(
    container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]').querySelectorAll('.tg-fleet-lane-dot').length,
    3
  );

  // 也可通过顶部清除按钮取消任务聚焦
  container
    .querySelector('.tg-fleet-task-item[data-task-id="t-b"]')
    .querySelector('[data-tg-fleet-action="focus-task"]')
    .click();
  assert.ok(container.querySelector('[data-tg-fleet-task-pill="t-b"]'));
  container.querySelector('[data-tg-fleet-action="clear-task-focus"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-task-pill="t-b"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);

  handle.unmount();
});

test('Phase 3 R1 回归(Major-1): writeScopes Windows 大小写、前导斜杠/多重./、通配符正反例与终态过滤', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();

  async function checkScopePair(scopeA, scopeB, expectOverlap, statusB = 'pending') {
    const { container } = createMockDom();
    const fixture = buildThreeTierFleetFixture();
    fixture.tasks = [
      {
        id: 'pair-a',
        title: '范围 A',
        status: 'in_progress',
        owner: 'wave3-fleet',
        group: '验证',
        dependencies: [],
        source: 'swarm_plan',
        writeScopes: Array.isArray(scopeA) ? scopeA : [scopeA]
      },
      ...(scopeB === null
        ? []
        : [{
          id: 'pair-b',
          title: '范围 B',
          status: statusB,
          owner: 'research',
          group: '验证',
          dependencies: [],
          source: 'swarm_plan',
          writeScopes: Array.isArray(scopeB) ? scopeB : [scopeB]
        }])
    ];

    const handle = mountSessionFleetView(container, {
      conversationId: 'conv-root',
      callHost: async () => fixture
    });
    const expectedCount = scopeB === null ? 1 : 2;
    await waitFor(() => container.querySelectorAll('.tg-fleet-task-item').length === expectedCount);
    const cardA = container.querySelector('.tg-fleet-task-item[data-task-id="pair-a"]');
    const hasConflict = Boolean(cardA.querySelector('[data-tg-task-conflict]'));
    assert.equal(
      hasConflict,
      expectOverlap,
      `scopeA=${JSON.stringify(scopeA)} vs scopeB=${JSON.stringify(scopeB)} (statusB=${statusB}) 期望冲突=${expectOverlap}`
    );
    handle.unmount();
  }

  // 1. 正例：Windows 大小写/反斜杠、前导斜杠与多重 ./、全局根与通配符、目录与双边 glob
  await checkScopePair('src\\UI\\App.ts', 'src/ui/app.ts', true);
  await checkScopePair('D:\\Repo\\a.ts', 'd:/repo/a.ts', true);
  await checkScopePair('/src/ui/a.ts', 'src/ui/a.ts', true);
  await checkScopePair('././src/ui/a.ts', 'src/ui/a.ts', true);
  await checkScopePair('.//src/ui/a.ts', 'src/ui/a.ts', true);
  await checkScopePair('src/./ui/a.ts', 'src/ui/a.ts', true);
  await checkScopePair('/**', 'src/ui/a.ts', true);
  await checkScopePair('**', 'src/ui/a.ts', true);
  await checkScopePair('*', 'src/ui/a.ts', true);
  await checkScopePair('/', 'src/ui/a.ts', true);
  await checkScopePair('./', 'src/ui/a.ts', true);
  await checkScopePair('**/*', 'src/ui/a.ts', true);
  await checkScopePair('src/ui/', 'src/ui/*.ts', true);
  await checkScopePair('src/ui', 'src/ui/*.ts', true);
  await checkScopePair('src/**', 'src/ui/*.ts', true);
  await checkScopePair('src/**/*.ts', 'src/ui/a/b.ts', true);
  await checkScopePair('src/**/*.ts', 'src/a.ts', true);
  await checkScopePair('src/ui/*.ts', 'src/ui/app.*', true);
  await checkScopePair('src/ui/a*.ts', 'src/ui/*b.ts', true);
  await checkScopePair('src/ui/test?.ts', 'src/ui/test1.ts', true);

  // 2. 反例：兄弟前缀、不相交后缀、单星不跨目录、? 长度不符、终态过滤与单任务自身重叠
  await checkScopePair('src/a', 'src/ab', false);
  await checkScopePair('src/ui/*.ts', 'src/ui/*.css', false);
  await checkScopePair('src/**/*.ts', 'src/ui/foo.css', false);
  await checkScopePair('src/core/*', 'src/core/sub/a.ts', false);
  await checkScopePair('src/ui/test?.ts', 'src/ui/test.ts', false);
  await checkScopePair('src/ui/a.ts', 'src/ui/a.ts', false, 'skipped');
  await checkScopePair('src/ui/a.ts', 'src/ui/a.ts', false, '已完成');
  await checkScopePair('src/ui/a.ts', 'src/ui/a.ts', false, '已取消');
  await checkScopePair('src/ui/a.ts', 'src/ui/a.ts', false, '已退役');
  await checkScopePair(['src/ui/', 'src/ui/a.ts'], null, false);
});

test('Phase 3 R1 回归(Major-4/5 & Minor-4): 内嵌检视折叠保持、刷新/切会话复位、stepIndex 防串台与边界防护', async () => {
  const { mountSessionFleetView, renderAgentInspector } = await loadCompiledFleetModule();
  const { doc, container } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 13, 0, 0);

  let currentConv = 'conv-root';
  let snapshotMode = 'full';

  const makeFullFixture = () => {
    const f = buildThreeTierFleetFixture();
    f.members[0].isSelf = false; // 验证即使 isSelf=false 但 conversationId===currentConvId 时内嵌检视卡仍禁用跳转
    f.members[1].initialPromptPreview = '验证跨拓扑刷新折叠态保留';
    f.tasks = [
      {
        id: 't-a',
        title: '任务 A',
        status: 'in_progress',
        owner: 'wave3-fleet',
        group: '前端',
        dependencies: [],
        source: 'swarm_plan',
        detail: '任务 A 详情',
        writeScopes: ['src/ui/a.ts']
      },
      {
        id: 't-b',
        title: '委派协议审阅',
        status: 'pending',
        owner: 'research',
        group: '调研',
        dependencies: [],
        source: 'delegation',
        stepIndex: 9,
        writeScopes: ['src/ui/b.ts']
      },
      {
        id: 't-empty-step',
        title: '空字符串 stepIndex 防护',
        status: 'pending',
        owner: 'monitor',
        group: '调研',
        dependencies: [],
        source: 'delegation',
        stepIndex: ''
      },
      {
        id: 't-zero-step',
        title: '零号步骤有效显示',
        status: 'pending',
        owner: 'monitor',
        group: '调研',
        dependencies: [],
        source: 'delegation',
        stepIndex: 0
      }
    ];
    f.messages.push({
      id: 'm-noise-step9',
      tsMs: base + 80_000,
      fromId: 'conv-w1',
      fromName: 'wave3-fleet',
      toId: 'conv-helper',
      toName: 'svg-helper',
      kind: 'send_message',
      summary: '无关 worker 在 stepIndex=9 的消息',
      stepIndex: 9
    });
    return f;
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async (_method, params) => {
      currentConv = params.conversationId;
      if (currentConv === 'conv-other') {
        const other = buildThreeTierFleetFixture();
        other.anchorConversationId = 'conv-other';
        other.rootConversationId = 'conv-other';
        return other;
      }
      if (snapshotMode === 'reduced') {
        const reduced = makeFullFixture();
        reduced.tasks = [
          {
            id: 't-other',
            title: '新保留任务',
            status: 'pending',
            owner: 'monitor',
            group: '其他',
            dependencies: [],
            source: 'swarm_plan'
          }
        ];
        return reduced;
      }
      if (snapshotMode === 'with-w2') {
        const next = makeFullFixture();
        next.members.push({
          conversationId: 'conv-w2',
          parentConversationId: 'conv-root',
          agentName: 'p3-verifier',
          displayName: 'p3-verifier',
          title: 'R1 验证节点',
          kind: 'swarm_worker',
          depth: 1,
          isSelf: false,
          isRoot: false,
          status: 'RUNNING',
          isRunning: true,
          killed: false,
          model: 'flash',
          modelLabel: 'Flash',
          stepsCount: 2,
          turnsCount: 1,
          ctxTokens: 8000,
          contextMaxTokens: 200000,
          contextFillPct: 4.0,
          cacheHitRatePct: 80.0,
          estimatedCostUsd: 0.01,
          unexpectedDrops: 0,
          startedAtMs: base,
          lastActiveMs: base + 5000,
          activeDurationMs: 2000
        });
        return next;
      }
      if (snapshotMode === 'empty') {
        return {
          schemaVersion: 1,
          found: true,
          anchorConversationId: 'conv-root',
          rootConversationId: 'conv-root',
          hasSwarmPlan: false,
          swarmPlanPath: '',
          summary: {
            totalMembers: 0,
            runningCount: 0,
            idleCount: 0,
            killedCount: 0,
            totalTokens: 0,
            totalCostUsd: 0,
            avgCacheHitRatePct: null
          },
          members: [],
          edges: [],
          tasks: [],
          swimlanes: [],
          messages: []
        };
      }
      return makeFullFixture();
    }
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // Minor-4: 验证聚焦当前会话(isSelf=false)时内嵌检视卡跳转按钮仍禁用并提示
  container.querySelector('[data-member-id="conv-root"]').click();
  const rootInlineJump = container
    .querySelector('[data-tg-fleet-inline-inspector="conv-root"]')
    .querySelector('[data-tg-ctx-agent-action="jump-session"]');
  assert.equal(rootInlineJump.disabled, true);
  assert.equal(rootInlineJump.title, '当前已在目标会话中');

  // Major-4: 聚焦 conv-w1 并折叠 initial-prompt
  container.querySelector('[data-member-id="conv-w1"]').click();
  const getPromptExpanded = () =>
    container
      .querySelector('[data-tg-fleet-inline-inspector="conv-w1"]')
      .querySelector('[data-tg-agent-section="initial-prompt"]')
      .querySelector('.tg-ctx-agent-section-toggle')
      .getAttribute('aria-expanded');
  assert.equal(getPromptExpanded(), 'true');
  container
    .querySelector('[data-tg-fleet-inline-inspector="conv-w1"]')
    .querySelector('[data-tg-agent-section="initial-prompt"]')
    .querySelector('.tg-ctx-agent-section-toggle')
    .click();
  assert.equal(getPromptExpanded(), 'false');

  // (1) live 推送全新派生节点触发 topologyChanged = true
  handle.notifyLiveUpdate({
    conversationId: 'conv-w2',
    title: 'R1 验证节点',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 2,
    agentName: 'p3-verifier',
    parentConversationId: 'conv-root',
    workspaceUris: [],
    lastModifiedMs: base + 90_000,
    unread: false
  });
  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 6);
  assert.equal(container.querySelectorAll('[data-tg-fleet-inline-inspector]').length, 1);
  assert.equal(getPromptExpanded(), 'false', '新节点派生重建 DOM 后应保留折叠态');

  // (2) handle.refresh() 后仍保留折叠态
  snapshotMode = 'with-w2';
  await handle.refresh();
  assert.equal(getPromptExpanded(), 'false', 'refresh() 后应保留折叠态');

  // (3) 点 inline-collapse 再点 inline-expand 后仍保留折叠态
  container.querySelector('[data-tg-fleet-action="inline-collapse"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-inline-collapsed="conv-w1"]'));
  container.querySelector('[data-tg-fleet-action="inline-expand"]').click();
  assert.equal(getPromptExpanded(), 'false', '一键收起再展开后应保留折叠态');

  // (4) 切换其他成员再切回 conv-w1 恢复默认展开
  container.querySelector('[data-member-id="conv-sub"]').click();
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.equal(getPromptExpanded(), 'true', '切换成员再切回后应恢复默认展开');
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();

  // Major-5: stepIndex 空串与 0 校验 + 防无关 worker 同编号串台
  snapshotMode = 'full';
  await handle.refresh();
  assert.equal(
    container.querySelector('.tg-fleet-task-item[data-task-id="t-empty-step"]').querySelector('[data-tg-task-step]'),
    null,
    '空字符串 stepIndex 不得误渲染为 #0'
  );
  assert.equal(
    container.querySelector('.tg-fleet-task-item[data-task-id="t-zero-step"]').querySelector('[data-tg-task-step]').textContent,
    '#0'
  );

  // 聚焦 t-b (owner=research, stepIndex=9)，无关 worker conv-w1 的 stepIndex=9 消息不得拉入泳道
  container.querySelector('.tg-fleet-task-item[data-task-id="t-b"]').querySelector('[data-tg-fleet-action="focus-task"]').click();
  const taskFocusedLanes = container
    .querySelectorAll('.tg-fleet-lane-row')
    .map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(taskFocusedLanes, ['conv-root', 'conv-sub']);
  assert.equal(taskFocusedLanes.includes('conv-w1'), false, '无关 worker stepIndex=9 不得串台进入任务聚焦泳道');

  // 展开 t-a 后刷新移除 t-a/t-b 的快照，再刷回含 t-a 快照时 t-a 不得自动展开
  container.querySelector('.tg-fleet-task-item[data-task-id="t-a"]').click();
  assert.equal(
    container.querySelector('.tg-fleet-task-item[data-task-id="t-a"]').classList.contains('is-selected'),
    true
  );

  snapshotMode = 'reduced';
  await handle.refresh();
  assert.equal(container.querySelector('[data-tg-fleet-task-pill]'), null, '任务消失后顶部任务胶囊应清理');
  assert.equal(
    container.querySelectorAll('.tg-fleet-lane-row').length,
    container.querySelectorAll('.tg-fleet-card').length,
    '任务消失后泳道应全恢复'
  );
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 6);

  snapshotMode = 'full';
  await handle.refresh();
  assert.equal(
    container.querySelector('.tg-fleet-task-item[data-task-id="t-a"]').classList.contains('is-selected'),
    false,
    '曾移除的 t-a 再次出现时不得保留残留展开态'
  );

  // 成员为空快照时复位聚焦胶囊
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'));
  snapshotMode = 'empty';
  await handle.refresh();
  assert.equal(container.querySelector('[data-tg-fleet-focus-pill]'), null);

  // 开启 hideQuietLanes 与 desc 排序后切会话，新会话必须复位 hide-quiet=false & sort=asc
  snapshotMode = 'full';
  await handle.refresh();
  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();
  container.querySelector('[data-tg-fleet-sort="desc"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-control="hide-quiet"]').getAttribute('aria-pressed'), 'true');
  handle.setConversation('conv-other');
  await waitFor(() => container.textContent.includes('当前锚点：conv-other') && container.querySelectorAll('.tg-fleet-card').length === 5);
  assert.equal(container.querySelector('[data-tg-fleet-control="hide-quiet"]').getAttribute('aria-pressed'), 'false');
  assert.equal(container.querySelector('[data-tg-fleet-sort="asc"]').classList.contains('is-active'), true);

  handle.unmount();

  // Minor-4 独立验证 renderAgentInspector NaN/回调缺失禁用提示/writeScopes trim 与 CSS 滚动上限
  const inspectorEl = renderAgentInspector(doc, {
    member: {
      conversationId: 'conv-nan',
      parentConversationId: 'conv-root',
      agentName: 'nan-guard',
      displayName: 'nan-guard',
      title: '边界防护',
      kind: 'swarm_worker',
      depth: 1,
      isSelf: false,
      isRoot: false,
      status: 'IDLE',
      isRunning: false,
      killed: false,
      model: 'flash',
      modelLabel: 'Flash',
      stepsCount: Number.NaN,
      turnsCount: -3,
      ctxTokens: 100,
      contextMaxTokens: 0,
      contextFillPct: Number.NaN,
      cacheHitRatePct: null,
      estimatedCostUsd: 0,
      unexpectedDrops: Number.NaN,
      startedAtMs: null,
      lastActiveMs: null,
      activeDurationMs: null
    },
    tasks: [
      {
        id: 't-trim',
        title: '范围去空格',
        status: 'pending',
        owner: 'nan-guard',
        group: 'UI',
        dependencies: [],
        source: 'delegation',
        stepIndex: '',
        writeScopes: ['  src/ui/a.ts  ', '   ', '']
      }
    ],
    messages: []
  });
  assert.equal(inspectorEl.textContent.includes('NaN'), false, '非有限指标不得渲染 NaN');
  assert.ok(inspectorEl.textContent.includes('0 / 0'));
  assert.ok(inspectorEl.textContent.includes('0 次'));
  const ctxBtn = inspectorEl.querySelector('[data-tg-ctx-agent-action="open-context"]');
  const jumpBtn = inspectorEl.querySelector('[data-tg-ctx-agent-action="jump-session"]');
  assert.equal(ctxBtn.disabled, true);
  assert.equal(ctxBtn.title, '当前入口未提供上下文页签切换回调');
  assert.equal(jumpBtn.disabled, true);
  assert.equal(jumpBtn.title, '当前入口未提供会话跳转回调');
  const scopePills = inspectorEl.querySelectorAll('.tg-ctx-scope-pill');
  assert.equal(scopePills.length, 1);
  assert.equal(scopePills[0].textContent, 'src/ui/a.ts');

  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  assert.match(cssText, /\.tg-ctx-agent-preview-text\s*\{[^}]*max-block-size:\s*240px;[^}]*overflow-y:\s*auto;/);
  assert.match(cssText, /\.tg-ctx-agent-task-detail,\s*\.tg-ctx-agent-msg-summary\s*\{[^}]*max-block-size:\s*160px;[^}]*overflow-y:\s*auto;/);
});

test('Phase 3 Final 回归(Major-3 & Minor-1/2): 并行同 stepIndex 排他隔离与 CSS 归属卡/冲突徽章门禁', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 14, 0, 0);

  const fixture = buildThreeTierFleetFixture();
  fixture.tasks = [
    {
      id: 't-parallel-sub',
      title: '并行派发子任务 research',
      status: 'in_progress',
      owner: 'research',
      group: '调研',
      dependencies: [],
      source: 'delegation',
      stepIndex: 9
    },
    {
      id: 't-parallel-w1',
      title: '并行派发兄弟任务 wave3-fleet',
      status: 'in_progress',
      owner: 'wave3-fleet',
      group: '开发',
      dependencies: [],
      source: 'delegation',
      stepIndex: 9
    }
  ];
  fixture.messages = [
    {
      id: 'm-sub-9',
      tsMs: base + 1000,
      fromId: 'conv-root',
      fromName: 'coordinator',
      toId: 'conv-sub',
      toName: 'research',
      kind: 'invoke_subagent',
      summary: '第 9 步并行委派 research',
      stepIndex: 9
    },
    {
      id: 'm-w1-9',
      tsMs: base + 1050,
      fromId: 'conv-root',
      fromName: 'coordinator',
      toId: 'conv-w1',
      toName: 'wave3-fleet',
      kind: 'invoke_subagent',
      summary: '第 9 步并行委派兄弟 wave3-fleet',
      stepIndex: 9
    },
    {
      id: 'm-unbound-9',
      tsMs: base + 1100,
      fromId: 'conv-root',
      fromName: 'coordinator',
      toId: '',
      toName: '',
      kind: 'invoke_subagent',
      summary: '第 9 步未绑定目标的父级同步骤消息',
      stepIndex: 9
    }
  ];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 聚焦 research 的 stepIndex=9 任务：不得拉入明确指向兄弟 conv-w1 的同步骤派发消息，同时保留未绑定目标的父级消息兜底
  container
    .querySelector('.tg-fleet-task-item[data-task-id="t-parallel-sub"]')
    .querySelector('[data-tg-fleet-action="focus-task"]')
    .click();

  const focusedLanes = container
    .querySelectorAll('.tg-fleet-lane-row')
    .map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(focusedLanes, ['conv-root', 'conv-sub']);
  assert.equal(focusedLanes.includes('conv-w1'), false, '同 stepIndex=9 并行派发给兄弟成员的消息不得串台拉入 conv-w1');

  const rootDots = container
    .querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]')
    .querySelectorAll('.tg-fleet-lane-dot')
    .map((d) => d.getAttribute('data-msg-id'));
  assert.deepEqual(rootDots, ['m-sub-9', 'm-unbound-9']);
  assert.equal(rootDots.includes('m-w1-9'), false);
  assert.equal(container.querySelector('[data-member-id="conv-w1"]').classList.contains('is-dimmed'), true);

  handle.unmount();

  // Minor-1 & Minor-2: 验证 session-views.css 第 5 节归属卡特异度规则与冲突徽章 inline-block 截断规则
  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const ownerRule = cssText.match(/\[data-member-id\]\.tg-ctx-is-task-owner:not\(\[aria-pressed="true"\]\)\s*\{([^}]*)\}/);
  assert.ok(ownerRule, 'session-views.css 必须包含 [data-member-id].tg-ctx-is-task-owner:not([aria-pressed="true"])');
  assert.match(ownerRule[1], /border-color\s*:/);
  assert.match(ownerRule[1], /background\s*:[^;]*var\(--tg-v-card\)/);

  const conflictRule = cssText.match(/\.tg-ctx-task-conflict\s*\{([^}]*)\}/);
  assert.ok(conflictRule, 'session-views.css 必须包含 .tg-ctx-task-conflict');
  assert.match(conflictRule[1], /display\s*:\s*inline-block\s*;/);
  assert.match(conflictRule[1], /text-overflow\s*:\s*ellipsis\s*;/);
});

test('Fleet 视图全链路 5 段蓝图卡片渲染与片外改动预警', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { doc, container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  fixture.blueprint = {
    id: 'bp-fleet-ui',
    kind: 'engineering',
    status: 'executing',
    projectTitle: '蓝图看板测试',
    goal: '验证 5 段进度与越界预警',
    workspaceMode: 'inherit',
    relayLinked: true,
    confirmationReasons: [],
    envGaps: [],
    activePhaseId: 'P1',
    incompleteGates: ['review', 'verify', 'land'],
    scopeAudit: {
      phaseId: 'P1',
      totalChanged: 3,
      inScopeCount: 2,
      outOfScopeCount: 1,
      outOfScope: ['src/outside/leak.mjs']
    },
    phases: [
      {
        id: 'P1',
        title: '底座实施',
        status: 'in_progress',
        baselineCommit: '',
        sliceCount: 2,
        completedSliceCount: 1,
        reviewRounds: 1,
        reviewCleanZero: false,
        verifyMode: 'live',
        stages: {
          freeze: 'completed',
          build: 'in_progress',
          review: 'pending',
          verify: 'pending',
          land: 'pending'
        }
      },
      {
        id: 'P2',
        title: '面板扩展',
        status: 'pending',
        baselineCommit: '',
        sliceCount: 1,
        completedSliceCount: 0,
        reviewRounds: 0,
        reviewCleanZero: false,
        verifyMode: 'live',
        stages: {
          freeze: 'skipped',
          build: 'pending',
          review: 'pending',
          verify: 'pending',
          land: 'pending'
        }
      }
    ]
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture
  });

  await waitFor(() => Boolean(container.querySelector('.tg-fleet-blueprint')));
  const bpEl = container.querySelector('.tg-fleet-blueprint');
  assert.ok(bpEl, '存在 blueprint 时应渲染全链路施工蓝图卡片');
  assert.equal(bpEl.querySelectorAll('.tg-fleet-bp-stage').length, 5, '应渲染 5 段闭环进度条');
  assert.equal(bpEl.querySelectorAll('.tg-fleet-bp-phase-pill').length, 2, '多 Phase 时应渲染全部阶段胶囊');
  const alertText = bpEl.querySelector('.tg-fleet-bp-alert-text')?.textContent || '';
  assert.match(alertText, /src\/outside\/leak\.mjs/, '应提示片外越界改动文件');
  assert.match(bpEl.textContent, /自动接力已联动/);

  const bp = fixture.blueprint;
  bp.version = 3;
  bp.scheduleSummary = {
    lines: ['切片：已交回 2/3，已验收 1/3。', '阶段：独立终审 0/2，验证 0/2，落地 0/2。',
      '建议同批：A、C', '阻塞 1 项，解锁：冻结契约', '跨片待核：<b>接口</b>', '工程：无进展棒数 暂无数据'],
    ready: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], inProgress: [], inReview: [],
    blocked: [{ id: 'B', phaseId: 'P1', reason: '等待契约' }], frozenContracts: [], activeResources: []
  };
  await handle.refresh({ forceRefresh: true });
  const active = container.querySelector('.tg-fleet-blueprint');
  for (const line of bp.scheduleSummary.lines) assert.ok(active.textContent.includes(line));
  assert.equal(active.querySelector('b'), null, '摘要只能作为纯文本显示');
  assert.doesNotMatch(active.textContent, /可派就绪 3/);
  assert.match(active.textContent, /阻塞原因：B\[P1\].*等待契约/);

  bp.status = 'completed';
  bp.phases = [bp.phases[0]];
  const phase = bp.phases[0];
  phase.status = 'unverified';
  phase.stages = { freeze: 'completed', build: 'unverified', review: 'unverified', verify: 'unverified', land: 'unverified' };
  bp.scheduleSummary.lines = ['阶段：独立终审 0/1，验证 0/1，落地 0/1。', '工程：无进展棒数 1'];
  await handle.refresh({ forceRefresh: true });
  const ended = container.querySelector('.tg-fleet-blueprint');
  assert.match(ended.textContent, /已结束 · 未核验.*落地 0\/1.*无进展棒数 1/);
  assert.doesNotMatch(ended.textContent, /已闭环|轮清零|阻塞原因/);
  assert.equal(ended.querySelectorAll('.tg-fleet-bp-stage.is-unverified').length, 4);

  phase.status = 'completed';
  for (const stage of Object.keys(phase.stages)) phase.stages[stage] = 'completed';
  phase.completedSliceCount = phase.sliceCount;
  bp.scheduleSummary.lines = ['阶段：独立终审 1/1，验证 1/1，落地 1/1。'];
  await handle.refresh({ forceRefresh: true });
  assert.match(container.querySelector('.tg-fleet-blueprint').textContent, /已闭环.*落地 1\/1/);
  delete bp.scheduleSummary;
  await handle.refresh({ forceRefresh: true });
  assert.doesNotMatch(container.querySelector('.tg-fleet-blueprint').textContent, /已闭环|已完成|已验收/);
  bp.kind = 'research';
  await handle.refresh({ forceRefresh: true });
  const research = container.querySelector('.tg-fleet-blueprint');
  assert.match(research.textContent, /只读调研/);
  assert.doesNotMatch(research.textContent, /未核验|无进展棒数|已验收/);
  handle.unmount();
  void doc;
});
