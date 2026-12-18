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
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g, (_m, hi, lo) => {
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

let cachedVizModulePromise = null;
async function loadCompiledVizModule() {
  if (!cachedVizModulePromise) {
    cachedVizModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/context-timeline-viz.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled context-timeline-viz.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedVizModulePromise;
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
      this.title = '';
      this._rect = null;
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
    }
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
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
      let stopped = false;
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {
          stopped = true;
        },
        ...extra
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
      return !stopped;
    }
    click() {
      this.dispatch('click', { button: 0 });
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      let rest = sel.trim();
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
  return { doc };
}

function assertAllClassesPrefixed(root, prefix = 'tg-ctx-') {
  const walk = (node) => {
    if (node.nodeType === 1) {
      const rawClass = node.getAttribute('class') || '';
      const tokens = rawClass.split(/\s+/).filter(Boolean);
      for (const cls of tokens) {
        assert.ok(cls.startsWith(prefix), `发现非 ${prefix} 前缀类名：${cls}`);
      }
    }
    for (const child of node.children || []) {
      walk(child);
    }
  };
  walk(root);
}

function makeSamplePoints() {
  const baseTs = Date.UTC(2026, 11, 2, 10, 0, 0);
  return [
    {
      index: 0,
      turnIndex: 1,
      generationIdx: 1,
      stepIndex: 1,
      stepIndices: [0, 1],
      tsMs: baseTs,
      model: 'gemini-4-neon',
      modelLabel: 'Neon',
      totalCtxTokens: 120_000,
      deltaCtxTokens: 120_000,
      inputTokens: 120_000,
      cacheReadTokens: 0,
      outputTokens: 600,
      thinkingTokens: 200,
      answerTokens: 400,
      cacheHitRatePct: 0,
      estimatedCostUsd: 0.04,
      ttftMs: 400,
      streamingMs: 800,
      durationMs: 1200,
      tps: 42.5,
      retries: 0,
      byCategory: { prefixLocal: 20_000, prefixHost: 10_000, user: 30_000, answer: 60_000 },
      deltaByCategory: { user: 30_000, answer: 60_000 },
      summaryLines: ['首轮上下文'],
      events: []
    },
    {
      index: 1,
      turnIndex: 2,
      generationIdx: 2,
      stepIndex: 3,
      stepIndices: [2, 3],
      tsMs: baseTs + 10_000,
      model: 'claude-sonnet-4-5',
      modelLabel: 'Sonnet 4.5',
      totalCtxTokens: 320_000,
      deltaCtxTokens: 200_000,
      inputTokens: 80_000,
      cacheReadTokens: 240_000,
      outputTokens: 1400,
      thinkingTokens: 500,
      answerTokens: 900,
      cacheHitRatePct: 75.0,
      estimatedCostUsd: 0.09,
      ttftMs: 600,
      streamingMs: 2400,
      durationMs: 3000,
      tps: 58.3,
      retries: 0,
      byCategory: { prefixLocal: 20_000, prefixHost: 10_000, user: 50_000, answer: 140_000, tools: 100_000 },
      deltaByCategory: { user: 20_000, answer: 80_000, tools: 100_000 },
      summaryLines: ['切模型与大增量'],
      events: [
        {
          id: 'ev-switch',
          type: 'model_switch',
          label: '模型切换',
          tsMs: baseTs + 10_000,
          stepIndex: 3,
          generationIdx: 2,
          turnIndex: 2,
          severity: 'info',
          summary: 'Neon -> Sonnet 4.5'
        }
      ]
    },
    {
      index: 2,
      turnIndex: 3,
      generationIdx: 3,
      stepIndex: 5,
      stepIndices: [4, 5],
      tsMs: baseTs + 25_000,
      model: 'claude-sonnet-4-5',
      modelLabel: 'Sonnet 4.5',
      totalCtxTokens: 780_000,
      deltaCtxTokens: 460_000,
      inputTokens: 700_000,
      cacheReadTokens: 80_000,
      outputTokens: 2200,
      thinkingTokens: 900,
      answerTokens: 1300,
      cacheHitRatePct: 10.3,
      estimatedCostUsd: 0.22,
      ttftMs: 900,
      streamingMs: 4100,
      durationMs: 5000,
      tps: 53.7,
      retries: 0,
      byCategory: { prefixLocal: 20_000, prefixHost: 10_000, user: 80_000, thinking: 120_000, answer: 300_000, tools: 250_000 },
      deltaByCategory: { thinking: 120_000, answer: 160_000, tools: 150_000 },
      summaryLines: ['掉缓存与最慢节点'],
      events: [
        {
          id: 'ev-drop',
          type: 'cache_drop',
          label: '缓存重建',
          tsMs: baseTs + 25_000,
          stepIndex: 5,
          generationIdx: 3,
          turnIndex: 3,
          severity: 'danger',
          summary: '缓存命中率骤降'
        }
      ]
    },
    {
      index: 3,
      turnIndex: 4,
      generationIdx: 4,
      stepIndex: 7,
      stepIndices: [6, 7],
      tsMs: baseTs + 40_000,
      model: 'claude-sonnet-4-5',
      modelLabel: 'Sonnet 4.5',
      totalCtxTokens: 260_000,
      deltaCtxTokens: -520_000,
      inputTokens: 30_000,
      cacheReadTokens: 230_000,
      outputTokens: 900,
      thinkingTokens: 300,
      answerTokens: 600,
      cacheHitRatePct: 88.5,
      estimatedCostUsd: 0.05,
      ttftMs: 350,
      streamingMs: 1150,
      durationMs: 1500,
      tps: 66.2,
      retries: 0,
      byCategory: { prefixLocal: 20_000, prefixHost: 10_000, user: 40_000, answer: 110_000, tools: 80_000 },
      deltaByCategory: {},
      summaryLines: ['触发上下文压缩'],
      events: [
        {
          id: 'ev-compact',
          type: 'compaction',
          label: '上下文压缩',
          tsMs: baseTs + 40_000,
          stepIndex: 7,
          generationIdx: 4,
          turnIndex: 4,
          severity: 'warn',
          summary: '上下文压缩回收 520k'
        }
      ]
    }
  ];
}

test('静态安全门禁：无 BOM、零 emoji、无受限注入 API', async () => {
  for (const rel of ['src/ui/context-timeline-viz.ts', 'test/context-timeline-viz.test.mjs']) {
    const full = join(ROOT_PATH, rel);
    const buf = readFileSync(full);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertCleanClientText(rel, buf.toString('utf8'));
  }
  await loadCompiledVizModule();
});

test('renderTimelineRibbon：堆叠面积带、压缩警戒线、分类高亮与单点/空态处理', async () => {
  const { renderTimelineRibbon } = await loadCompiledVizModule();
  const { doc } = createMockDom();

  // 空态
  const emptyWrap = renderTimelineRibbon(doc, { points: [] });
  assert.ok(emptyWrap.classList.contains('tg-ctx-ribbon-wrap'));
  assert.ok(emptyWrap.querySelector('.tg-ctx-inline-empty'));
  assertAllClassesPrefixed(emptyWrap);

  // 单点兜底（无 byCategory 时回退绘制满宽丝带）
  const singlePts = [{ ...makeSamplePoints()[0], byCategory: {} }];
  const singleWrap = renderTimelineRibbon(doc, { points: singlePts });
  const singlePaths = singleWrap.querySelectorAll('path.tg-ctx-ribbon-band');
  assert.equal(singlePaths.length, 1);
  assert.equal(singlePaths[0].getAttribute('data-cat'), 'user');
  assertAllClassesPrefixed(singleWrap);

  // 正常多点 + 可视区间内压缩警戒线
  const hoveredCategories = [];
  const hoveredPoints = [];
  const selectedPoints = [];
  const pts = makeSamplePoints();

  const wrap = renderTimelineRibbon(doc, {
    points: pts,
    contextMaxTokens: 1_000_000,
    compactThresholdTokens: 800_000,
    activeCategory: 'tools',
    onHoverCategory: (cat) => hoveredCategories.push(cat),
    onHoverPoint: (idx) => hoveredPoints.push(idx),
    onSelectPoint: (idx) => selectedPoints.push(idx)
  });

  assert.ok(wrap.classList.contains('tg-ctx-ribbon-wrap'));
  const svg = wrap.querySelector('svg.tg-ctx-ribbon-svg');
  assert.ok(svg);
  assert.equal(svg.getAttribute('viewBox'), '0 0 800 180');

  // 堆叠类别 <path> 渲染与初始 activeCategory 高亮
  const bands = svg.querySelectorAll('path.tg-ctx-ribbon-band');
  assert.equal(bands.length, 6);
  const toolsBand = svg.querySelector('path[data-cat="tools"]');
  const userBand = svg.querySelector('path[data-cat="user"]');
  assert.ok(toolsBand.classList.contains('tg-ctx-is-active'));
  assert.ok(userBand.classList.contains('tg-ctx-is-dim'));

  // 悬停分类带高亮整条分类并回调
  userBand.dispatch('mouseenter');
  assert.equal(hoveredCategories[hoveredCategories.length - 1], 'user');
  assert.ok(userBand.classList.contains('tg-ctx-is-active'));
  assert.ok(toolsBand.classList.contains('tg-ctx-is-dim'));

  userBand.dispatch('mouseleave');
  assert.equal(hoveredCategories[hoveredCategories.length - 1], null);
  assert.ok(toolsBand.classList.contains('tg-ctx-is-active'));

  // 点击/悬停列定位步骤
  const cols = svg.querySelectorAll('rect.tg-ctx-ribbon-col');
  assert.equal(cols.length, 4);
  cols[2].dispatch('mouseenter');
  assert.equal(hoveredPoints[hoveredPoints.length - 1], 2);
  cols[2].click();
  assert.equal(selectedPoints[selectedPoints.length - 1], 2);

  // 800k 压缩警戒线处于可视区间（peak=780k -> scaleMax=858k）内，应绘制虚线与标签
  const thLine = svg.querySelector('.tg-ctx-ribbon-threshold-line');
  const thLabel = svg.querySelector('.tg-ctx-ribbon-threshold-label');
  assert.ok(thLine);
  assert.ok(thLine.getAttribute('stroke-dasharray'));
  assert.ok(thLabel.textContent.includes('800k'));

  // 阈值远超当前数据可视区间（peak=50k, threshold=800k）时不应绘制警戒线
  const lowPts = pts.slice(0, 2).map((p) => ({
    ...p,
    totalCtxTokens: 50_000,
    byCategory: { user: 20_000, answer: 30_000 }
  }));
  const noThWrap = renderTimelineRibbon(doc, {
    points: lowPts,
    contextMaxTokens: 1_000_000,
    compactThresholdTokens: 800_000
  });
  assert.equal(noThWrap.querySelector('.tg-ctx-ribbon-threshold-line'), null);
  assertAllClassesPrefixed(wrap);
});

test('renderTimelineRibbon：3 种副轴曲线、5 类里程碑旗标、selectedIndex 光标与键盘步进', async () => {
  const { renderTimelineRibbon } = await loadCompiledVizModule();
  const { doc } = createMockDom();
  const pts = makeSamplePoints();

  // 1. 分别校验 duration / tps / cache 三种叠加曲线与右轴刻度
  for (const metric of ['duration', 'tps', 'cache']) {
    const wrap = renderTimelineRibbon(doc, {
      points: pts,
      overlayMetric: metric
    });
    const curveGroup = wrap.querySelector('.tg-ctx-ribbon-curve');
    assert.ok(curveGroup, `${metric} 应渲染曲线组`);
    assert.equal(curveGroup.getAttribute('data-metric'), metric);
    assert.ok(curveGroup.querySelectorAll('polyline').length >= 1, `${metric} 应包含 polyline`);
    assert.equal(curveGroup.querySelectorAll('circle').length, 4, `${metric} 应包含 4 个数据点 circle`);
    const rightAxis = wrap.querySelector('.tg-ctx-ribbon-axis-right');
    assert.ok(rightAxis, `${metric} 应渲染右轴刻度标注`);
    if (metric === 'cache') {
      assert.ok(rightAxis.textContent.includes('100%'));
    } else if (metric === 'tps') {
      assert.ok(rightAxis.textContent.includes('tok/s'));
    } else {
      assert.ok(rightAxis.textContent.includes('5.0s'));
    }
    assertAllClassesPrefixed(wrap);
  }

  // none 不应渲染副轴与曲线
  const noneWrap = renderTimelineRibbon(doc, { points: pts, overlayMetric: 'none' });
  assert.equal(noneWrap.querySelector('.tg-ctx-ribbon-curve'), null);
  assert.equal(noneWrap.querySelector('.tg-ctx-ribbon-axis-right'), null);

  // 2. 校验顶部 5 类里程碑旗标点与键盘步进
  const hovered = [];
  const selected = [];
  const msWrap = renderTimelineRibbon(doc, {
    points: pts,
    selectedIndex: 1,
    onHoverPoint: (idx) => hovered.push(idx),
    onSelectPoint: (idx) => selected.push(idx)
  });

  for (const kind of ['compaction', 'cache_drop', 'model_switch', 'longest', 'largest_growth']) {
    const msEl = msWrap.querySelector(`.tg-ctx-ribbon-ms[data-kind="${kind}"]`);
    assert.ok(msEl, `顶部里程碑带应包含 ${kind} 旗标`);
    const msCode = msEl.querySelector('.tg-ctx-ribbon-ms-code');
    assert.ok(msCode, `${kind} 旗标应包含字母元素`);
    assert.equal(
      msCode.getAttribute('fill'),
      'var(--tg-v-card, #ffffff)',
      'Major-7: .tg-ctx-ribbon-ms-code 必须使用双主题卡片底色变量 var(--tg-v-card, #ffffff)'
    );
  }

  // selectedIndex 垂直光标线
  const selLine = msWrap.querySelector('.tg-ctx-ribbon-cursor-selected');
  assert.ok(selLine);
  assert.equal(selLine.getAttribute('data-index'), '1');

  // ArrowRight / ArrowLeft / Home / End 键盘步进与 Enter 选中
  msWrap.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(msWrap.getAttribute('data-active-index'), '2');
  assert.equal(hovered[hovered.length - 1], 2);
  assert.equal(msWrap.querySelector('.tg-ctx-ribbon-cursor-hover').getAttribute('data-index'), '2');

  msWrap.dispatch('keydown', { key: 'End' });
  assert.equal(msWrap.getAttribute('data-active-index'), '3');
  assert.equal(hovered[hovered.length - 1], 3);

  msWrap.dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(msWrap.getAttribute('data-active-index'), '2');

  msWrap.dispatch('keydown', { key: 'Home' });
  assert.equal(msWrap.getAttribute('data-active-index'), '0');

  msWrap.dispatch('keydown', { key: 'Enter' });
  assert.equal(selected[selected.length - 1], 0);
  assert.equal(msWrap.querySelector('.tg-ctx-ribbon-cursor-selected').getAttribute('data-index'), '0');

  // 点击/回车里程碑旗标跳转到对应节点
  const compactMs = msWrap.querySelector('.tg-ctx-ribbon-ms[data-kind="compaction"]');
  compactMs.click();
  assert.equal(selected[selected.length - 1], 3);
  const switchMs = msWrap.querySelector('.tg-ctx-ribbon-ms[data-kind="model_switch"]');
  switchMs.dispatch('keydown', { key: 'Enter' });
  assert.equal(selected[selected.length - 1], 1);
  assertAllClassesPrefixed(msWrap);
});

test('renderMetricCurveOverlay：none/无数据返回 null、断档分割折线与绝对定位属性', async () => {
  const { renderMetricCurveOverlay } = await loadCompiledVizModule();
  const { doc } = createMockDom();
  const pts = makeSamplePoints();

  assert.equal(renderMetricCurveOverlay(doc, pts, 'none'), null);
  assert.equal(renderMetricCurveOverlay(doc, [], 'tps'), null);
  assert.equal(
    renderMetricCurveOverlay(
      doc,
      pts.map((p) => ({ ...p, tps: null })),
      'tps'
    ),
    null
  );

  // 含断档（中间 tps: null）应切分为 2 段 polyline，circle 为 3 个
  const gappedPts = pts.map((p, i) => (i === 1 ? { ...p, tps: null } : p));
  gappedPts[2].tps = 50;
  // i=0 (valid), i=1 (null), i=2 (valid), i=3 (valid) -> 1 polyline (2..3) + 3 circles
  const tpsRes = renderMetricCurveOverlay(doc, gappedPts, 'tps');
  assert.ok(tpsRes);
  assert.equal(tpsRes.unit, 'tok/s');
  assert.equal(tpsRes.maxLabel, '66.2 tok/s');
  assert.equal(tpsRes.svg.getAttribute('preserveAspectRatio'), 'none');
  assert.equal(tpsRes.svg.style.position, 'absolute');
  assert.equal(tpsRes.svg.querySelectorAll('polyline.tg-ctx-curve-line').length, 1);
  assert.equal(tpsRes.svg.querySelectorAll('circle.tg-ctx-curve-dot').length, 3);
  assertAllClassesPrefixed(tpsRes.svg);

  // 缓存命中率曲线固定上限 100%
  const cacheRes = renderMetricCurveOverlay(doc, pts, 'cache');
  assert.ok(cacheRes);
  assert.equal(cacheRes.maxLabel, '100%');
  assert.equal(cacheRes.unit, '%');
  assert.equal(cacheRes.svg.querySelectorAll('circle.tg-ctx-curve-dot').length, 4);

  // 耗时曲线支持回退 ttftMs + streamingMs
  const durPts = pts.map((p) => ({ ...p, durationMs: undefined }));
  const durRes = renderMetricCurveOverlay(doc, durPts, 'duration');
  assert.ok(durRes);
  assert.equal(durRes.maxLabel, '5.0s');

  // 单点指标曲线应输出 1 个圆点且 0 条折线
  const singleRes = renderMetricCurveOverlay(doc, [{ ...pts[0], tps: 50 }], 'tps');
  assert.ok(singleRes);
  assert.equal(singleRes.svg.querySelectorAll('polyline').length, 0);
  assert.equal(singleRes.svg.querySelectorAll('circle.tg-ctx-curve-dot').length, 1);
  assert.equal(singleRes.svg.querySelector('circle.tg-ctx-curve-dot').getAttribute('cx'), '500');
});

test('computeReservedZone：自动压缩阈值占比、输出预留占比、余量与越线状态', async () => {
  const { computeReservedZone } = await loadCompiledVizModule();

  assert.equal(computeReservedZone(100, 0), null);
  assert.equal(computeReservedZone(100, -10), null);
  assert.equal(computeReservedZone(Number.NaN, 100_000), null);

  // 默认规则：threshold = 80%, output = min(65536, 10%)
  const info1 = computeReservedZone(500_000, 1_000_000);
  assert.deepEqual(info1, {
    compactThresholdTokens: 800_000,
    reservedOutputTokens: 65_536,
    headroomTokens: 300_000,
    thresholdPct: 80,
    outputReservePct: 6.5536,
    usedPct: 50,
    overThreshold: false
  });

  // 显式参数 + 越线校验
  const info2 = computeReservedZone(170_000, 200_000, 160_000, 24_000);
  assert.deepEqual(info2, {
    compactThresholdTokens: 160_000,
    reservedOutputTokens: 24_000,
    headroomTokens: 0,
    thresholdPct: 80,
    outputReservePct: 12,
    usedPct: 85,
    overThreshold: true
  });

  // 显式 0 输出预留
  const info3 = computeReservedZone(0, 100_000, 80_000, 0);
  assert.equal(info3.reservedOutputTokens, 0);
  assert.equal(info3.outputReservePct, 0);
  assert.equal(info3.headroomTokens, 80_000);
  assert.equal(info3.overThreshold, false);
});

test('renderTimingStrip：普通分段点击跳步、边界 600 段与 >600 段 gradient 降级模式', async () => {
  const { renderTimingStrip } = await loadCompiledVizModule();
  const { doc } = createMockDom();

  // 空态
  const emptyStrip = renderTimingStrip(doc, { spans: [], totalDurationMs: 0 });
  assert.ok(emptyStrip.classList.contains('tg-ctx-timing-strip'));
  assert.ok(emptyStrip.querySelector('.tg-ctx-inline-empty'));

  // 普通模式（3 段：model / tool / idle）
  const selectedSteps = [];
  const strip = renderTimingStrip(doc, {
    spans: [
      { kind: 'model', startMs: 0, endMs: 3000, durationMs: 3000, stepIndex: 0, label: 'Neon' },
      { kind: 'tool', startMs: 3000, endMs: 4000, durationMs: 1000, stepIndex: 2, label: 'run_command' },
      { kind: 'idle', startMs: 4000, endMs: 8000, durationMs: 4000, stepIndex: null, label: '人工等待' }
    ],
    totalDurationMs: 8000,
    activeDurationMs: 4000,
    idleWaitMs: 4000,
    onSelectStep: (idx) => selectedSteps.push(idx)
  });

  assert.equal(strip.getAttribute('data-dense'), 'false');
  const segs = strip.querySelectorAll('.tg-ctx-timing-seg');
  assert.equal(segs.length, 3);
  assert.equal(strip.querySelector('.tg-ctx-timing-gradient'), null);

  // 颜色类别与比例
  assert.ok(segs[0].classList.contains('tg-ctx-tone-indigo'));
  assert.ok(segs[1].classList.contains('tg-ctx-tone-cyan'));
  assert.ok(segs[2].classList.contains('tg-ctx-tone-muted'));
  assert.equal(segs[0].style.width, '37.5000%');
  assert.equal(segs[1].style.width, '12.5000%');
  assert.equal(segs[2].style.width, '50.0000%');

  // 悬停提示与点击跳步（含 stepIndex === 0 边界）
  segs[1].dispatch('mouseenter');
  assert.ok(strip.querySelector('.tg-ctx-timing-tip').textContent.includes('run_command'));
  segs[1].click();
  segs[0].dispatch('keydown', { key: 'Enter' });
  segs[2].click(); // idle stepIndex=null 不应触发跳步
  assert.deepEqual(selectedSteps, [2, 0]);

  // 摘要占比检查
  const ratioText = strip.querySelector('.tg-ctx-timing-ratio').textContent;
  assert.ok(ratioText.includes('50%'));
  assertAllClassesPrefixed(strip);

  // 边界 600 段仍使用独立 DOM 分段
  const exact600 = Array.from({ length: 600 }, (_, i) => ({
    kind: i % 3 === 0 ? 'model' : (i % 3 === 1 ? 'tool' : 'idle'),
    startMs: i * 100,
    endMs: (i + 1) * 100,
    durationMs: 100,
    stepIndex: i % 3 === 2 ? null : i
  }));
  const strip600 = renderTimingStrip(doc, { spans: exact600, totalDurationMs: 60_000 });
  assert.equal(strip600.getAttribute('data-dense'), 'false');
  assert.equal(strip600.querySelectorAll('.tg-ctx-timing-seg').length, 600);

  // >600 段自动降级为单元素 CSS linear-gradient 渲染
  const denseSpans = Array.from({ length: 650 }, (_, i) => ({
    kind: i % 2 === 0 ? 'model' : 'tool',
    startMs: i * 100,
    endMs: (i + 1) * 100,
    durationMs: 100,
    stepIndex: i + 10
  }));
  const denseSelected = [];
  const denseStrip = renderTimingStrip(doc, {
    spans: denseSpans,
    totalDurationMs: 65_000,
    onSelectStep: (idx) => denseSelected.push(idx)
  });
  assert.equal(denseStrip.getAttribute('data-dense'), 'true');
  assert.equal(denseStrip.querySelectorAll('.tg-ctx-timing-seg').length, 0);
  const gradEl = denseStrip.querySelector('.tg-ctx-timing-gradient');
  assert.ok(gradEl);
  assert.ok(String(gradEl.style.background).startsWith('linear-gradient(to right,'));

  // 降级模式下也支持按位置反查点击跳步
  const denseTrack = denseStrip.querySelector('.tg-ctx-timing-track');
  denseTrack._rect = { left: 0, top: 0, width: 650, height: 12, right: 650, bottom: 12 };
  denseTrack.dispatch('mousemove', { clientX: 0.5 });
  assert.equal(denseTrack.style.cursor, 'pointer', 'Minor-3: 降级模式悬停可跳转段应置 cursor=pointer');
  denseTrack.dispatch('mouseleave');
  assert.equal(denseTrack.style.cursor, '', 'Minor-3: 降级模式 mouseleave 应复位 cursor');
  denseTrack.dispatch('click', { clientX: 0.5 });
  assert.deepEqual(denseSelected, [10]);
  assertAllClassesPrefixed(denseStrip);
});

test('R1 回归 Minor-3：cacheHitRatePct 为 undefined/NaN 不抛异常，降级时间带不可跳转段不显示 pointer', async () => {
  const { renderTimelineRibbon, renderTimingStrip } = await loadCompiledVizModule();
  const { doc } = createMockDom();

  const pts = makeSamplePoints();
  pts[0].cacheHitRatePct = undefined;
  pts[1].cacheHitRatePct = Number.NaN;
  pts[1].events = [];

  const ribbon = renderTimelineRibbon(doc, {
    points: pts,
    selectedIndex: 0
  });
  assert.ok(ribbon.querySelector('.tg-ctx-ribbon-readout-sub').textContent.includes('--'));
  ribbon.dispatch('keydown', { key: 'ArrowRight' });
  assert.ok(ribbon.querySelector('.tg-ctx-ribbon-readout-sub').textContent.includes('--'));

  // 降级模式下悬停无 stepIndex 的 idle 段或未传 onSelectStep 时不得置为 pointer
  const mixedDense = Array.from({ length: 620 }, (_, i) => ({
    kind: i === 0 ? 'idle' : 'model',
    startMs: i * 100,
    endMs: (i + 1) * 100,
    durationMs: 100,
    stepIndex: i === 0 ? null : i
  }));
  const stripNoStep = renderTimingStrip(doc, {
    spans: mixedDense,
    totalDurationMs: 62_000,
    onSelectStep: () => {}
  });
  const track = stripNoStep.querySelector('.tg-ctx-timing-track');
  track._rect = { left: 0, top: 0, width: 620, height: 12, right: 620, bottom: 12 };
  track.dispatch('mousemove', { clientX: 5 });
  assert.equal(track.style.cursor, 'pointer');
  track.dispatch('mousemove', { clientX: 0.1 });
  assert.equal(track.style.cursor, '');
});
