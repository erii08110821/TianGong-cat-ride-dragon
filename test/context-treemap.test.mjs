import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT_PATH = fileURLToPath(new URL('..', import.meta.url));
const SRC_PATH = join(ROOT_PATH, 'src/ui/context-treemap.ts');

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
  assert.equal(forbiddenDomApis.test(text), false, `${label} 禁止出现受限 DOM 注入 API`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 禁止包含 emoji 字符`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 禁止包含转义 emoji 字符`);
}

let cachedModulePromise = null;
async function loadTreemapModule() {
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [SRC_PATH],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        metafile: true,
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled context-treemap.ts', code);

      // 校验零第三方运行时依赖：输入源码全部位于仓库 src/ui/ 下
      const inputs = Object.keys(built.metafile?.inputs || {});
      for (const inp of inputs) {
        assert.equal(inp.includes('node_modules'), false, `禁止引入第三方运行时依赖: ${inp}`);
      }

      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedModulePromise;
}

function createMockDom() {
  let doc = null;

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.type = '';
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

    get firstChild() {
      return this.children[0] || null;
    }
    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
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
      if (k === 'type') this.type = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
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
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    dispatch(type, extra = {}) {
      let defaultPrevented = false;
      const event = {
        type,
        target: this,
        currentTarget: this,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {},
        ...extra
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
      return event;
    }
    click() {
      this.dispatch('click', { button: 0 });
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      let rest = sel.trim();
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch && !rest.startsWith('.') && !rest.startsWith('[')) {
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

  const container = new MockElement('div');
  doc = {
    createElement: (tag) => {
      const el = new MockElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (text) => {
      const el = new MockElement('#TEXT');
      el._textContent = String(text ?? '');
      el.ownerDocument = doc;
      return el;
    }
  };
  container.ownerDocument = doc;
  return { container, doc };
}

function makeStep(overrides = {}) {
  return {
    stepIndex: 1,
    turnIndex: 1,
    generationIdx: 1,
    stepType: 'PLANNER_RESPONSE',
    category: 'answer',
    status: 'DONE',
    tsMs: 1730000000000,
    durationMs: 250,
    role: 'assistant',
    title: '模型回复',
    preview: '回复摘要',
    estimatedTokens: 500,
    deltaTokens: 500,
    thinkingTokens: 0,
    answerTokens: 500,
    hasMedia: false,
    mediaCount: 0,
    hasError: false,
    hasTruncatedContent: false,
    hasFullDetail: true,
    ...overrides
  };
}

function assertValidTreemapPartition(laid, container, items) {
  let maxTok = 0;
  for (const it of items) {
    if (it.tokens > maxTok) maxTok = it.tokens;
  }
  const totalWeight = items.reduce((sum, it) => sum + (it.tokens > 0 && maxTok > 0 ? it.tokens / maxTok : 0), 0);
  const totalArea = container.w * container.h;
  let sumArea = 0;

  for (let i = 0; i < laid.length; i++) {
    const r = laid[i].rect;
    assert.ok(Number.isFinite(r.x) && r.x >= container.x && r.x >= 0, `rect[${i}].x 非法: ${r.x}`);
    assert.ok(Number.isFinite(r.y) && r.y >= container.y && r.y >= 0, `rect[${i}].y 非法: ${r.y}`);
    assert.ok(Number.isFinite(r.w) && r.w >= 0, `rect[${i}].w 非法: ${r.w}`);
    assert.ok(Number.isFinite(r.h) && r.h >= 0, `rect[${i}].h 非法: ${r.h}`);
    assert.ok(r.x + r.w <= container.x + container.w + 1e-9, `rect[${i}] 横向越界: ${r.x + r.w}`);
    assert.ok(r.y + r.h <= container.y + container.h + 1e-9, `rect[${i}] 纵向越界: ${r.y + r.h}`);

    const area = r.w * r.h;
    sumArea += area;

    const itemWeight = maxTok > 0 ? laid[i].item.tokens / maxTok : 0;
    const expectedArea = totalWeight > 0 ? (itemWeight / totalWeight) * totalArea : 0;
    assert.ok(Math.abs(area - expectedArea) <= Math.max(1e-7, expectedArea * 1e-9), '矩形面积比例偏差过大');

    for (let j = i + 1; j < laid.length; j++) {
      const b = laid[j].rect;
      const ix = Math.max(0, Math.min(r.x + r.w, b.x + b.w) - Math.max(r.x, b.x));
      const iy = Math.max(0, Math.min(r.y + r.h, b.y + b.h) - Math.max(r.y, b.y));
      assert.ok(ix * iy <= 1e-9, `rect[${i}] 与 rect[${j}] 存在重叠面积: ${ix * iy}`);
    }
  }

  assert.ok(Math.abs(sumArea - totalArea) <= 1e-7, `矩形面积总和未填满容器: ${sumArea} vs ${totalArea}`);
}

test('静态源码与编译产物门禁：UTF-8 无 BOM、零受限 DOM API、零 emoji、全 tg-ctx- 类名', async () => {
  const rawBytes = readFileSync(SRC_PATH);
  assert.equal(
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
    false,
    'src/ui/context-treemap.ts 严禁包含 UTF-8 BOM'
  );
  const rawText = rawBytes.toString('utf8');
  assertCleanClientText('src/ui/context-treemap.ts', rawText);

  await loadTreemapModule();
});

test('squarifyLayout 边界处理：空输入、非法矩形、单元素与极小占比', async () => {
  const mod = await loadTreemapModule();
  const box = { x: 0, y: 0, w: 640, h: 260 };

  assert.deepEqual(mod.squarifyLayout([], box), []);
  assert.deepEqual(mod.squarifyLayout([{ tokens: 0 }, { tokens: -10 }, { tokens: Number.NaN }], box), []);
  assert.deepEqual(mod.squarifyLayout([{ tokens: 100 }], { x: 0, y: 0, w: 0, h: 100 }), []);
  assert.deepEqual(mod.squarifyLayout([{ tokens: 100 }], { x: 0, y: 0, w: 100, h: -5 }), []);
  assert.deepEqual(mod.squarifyLayout([{ tokens: 100 }], { x: -1, y: 0, w: 100, h: 100 }), []);

  // 单元素精确填满容器（含非零原点）
  const offsetBox = { x: 12, y: 8, w: 300, h: 120 };
  const single = mod.squarifyLayout([{ id: 'only', tokens: 2500 }], offsetBox);
  assert.equal(single.length, 1);
  assert.equal(single[0].item.id, 'only');
  assert.deepEqual(single[0].rect, offsetBox);

  // 极小占比元素不崩溃、不越界、无 NaN
  const extremeItems = [
    { id: 'huge', tokens: 100000 },
    { id: 'mid', tokens: 1200 },
    { id: 'tiny', tokens: 1 }
  ];
  const extremeLaid = mod.squarifyLayout(extremeItems, box);
  assert.equal(extremeLaid.length, 3);
  assertValidTreemapPartition(extremeLaid, box, extremeItems);
});

test('squarifyLayout 多元素剖分：降序排列、无重叠越界、面积精确填满容器', async () => {
  const mod = await loadTreemapModule();

  // 无序输入应自动降序排列
  const brulsUnsorted = [
    { id: 'g', tokens: 1 },
    { id: 'c', tokens: 4 },
    { id: 'a', tokens: 6 },
    { id: 'e', tokens: 2 },
    { id: 'b', tokens: 6 },
    { id: 'd', tokens: 3 },
    { id: 'f', tokens: 2 }
  ];
  const brulsBox = { x: 0, y: 0, w: 6, h: 4 };
  const brulsLaid = mod.squarifyLayout(brulsUnsorted, brulsBox);
  assert.equal(brulsLaid.length, 7);
  assert.deepEqual(brulsLaid.map((x) => x.item.tokens), [6, 6, 4, 3, 2, 2, 1]);
  assertValidTreemapPartition(brulsLaid, brulsBox, brulsUnsorted);

  // 校验竖长容器与多元素（15 项）剖分同样严格闭合
  const tallBox = { x: 4, y: 6, w: 180, h: 420 };
  const manyItems = Array.from({ length: 15 }, (_, idx) => ({
    id: `n-${idx}`,
    tokens: (idx + 1) * 137
  }));
  const manyLaid = mod.squarifyLayout(manyItems, tallBox);
  assert.equal(manyLaid.length, 15);
  assertValidTreemapPartition(manyLaid, tallBox, manyItems);
});

test('buildTreemapData 聚合：静态前缀、分类排序与超过 25 步时合并为“其余 N 步”尾块', async () => {
  const mod = await loadTreemapModule();

  assert.deepEqual(mod.buildTreemapData({ steps: [] }), []);
  assert.deepEqual(
    mod.buildTreemapData({
      steps: [makeStep({ stepIndex: 1, estimatedTokens: 0 })],
      prefixLocalTokens: 0,
      prefixHostTokens: -5
    }),
    []
  );

  // 25 步不产生多余“其余 1 步”尾块
  const steps25 = Array.from({ length: 25 }, (_, i) =>
    makeStep({
      stepIndex: i + 1,
      category: 'tools',
      toolName: `tool_${i + 1}`,
      estimatedTokens: (i + 1) * 10
    })
  );
  const res25 = mod.buildTreemapData({ steps: steps25 });
  assert.equal(res25.length, 1);
  assert.equal(res25[0].blocks.length, 25);
  assert.equal(res25[0].blocks.every((b) => b.stepIndex !== null), true);

  // 30 步合并前 24 大块 + 1 聚合尾块“其余 6 步”，同时包含静态前缀
  const steps30 = Array.from({ length: 30 }, (_, i) =>
    makeStep({
      stepIndex: i,
      category: 'tools',
      toolName: `cmd_${i}`,
      estimatedTokens: (i + 1) * 100
    })
  );
  steps30.push(makeStep({ stepIndex: 99, category: 'user', preview: '请排查 treemap 性能', estimatedTokens: 1800 }));
  steps30.push(makeStep({ stepIndex: 100, category: 'unknown_cat', title: '未知类别兜底', estimatedTokens: 600 }));

  const data = mod.buildTreemapData({
    steps: steps30,
    prefixLocalTokens: 3200,
    prefixHostTokens: 1500
  });

  // 分类按 tokens 降序排列：tools (46500) > prefixLocal (3200) > user (1800) > prefixHost (1500) > system (600)
  assert.deepEqual(
    data.map((c) => c.category),
    ['tools', 'prefixLocal', 'user', 'prefixHost', 'system']
  );

  const toolsCat = data[0];
  assert.equal(toolsCat.tone, 'cyan');
  assert.equal(toolsCat.tokens, 46500);
  assert.equal(toolsCat.blocks.length, 25);

  const top24 = toolsCat.blocks.slice(0, 24);
  assert.equal(top24[0].stepIndex, 29);
  assert.equal(top24[0].tokens, 3000);
  assert.equal(top24[23].stepIndex, 6);
  assert.equal(top24[23].tokens, 700);
  assert.equal(top24.every((b) => b.stepIndex !== null && b.count === 1), true);

  const tail = toolsCat.blocks[24];
  assert.equal(tail.label, '其余 6 步');
  assert.equal(tail.count, 6);
  assert.equal(tail.stepIndex, null);
  assert.equal(tail.tokens, 100 + 200 + 300 + 400 + 500 + 600);

  const prefixLocalCat = data[1];
  assert.equal(prefixLocalCat.tone, 'indigo');
  assert.equal(prefixLocalCat.blocks[0].stepIndex, null);
  assert.equal(prefixLocalCat.blocks[0].tokens, 3200);
});

test('renderContextTreemap 空状态、百分比定位、宽高比与全 tg-ctx- 类名门禁', async () => {
  const mod = await loadTreemapModule();
  const { container: emptyHost, doc: emptyDoc } = createMockDom();
  const emptyEl = mod.renderContextTreemap(emptyDoc, { steps: [] });
  emptyHost.appendChild(emptyEl);
  assert.equal(emptyEl.classList.contains('tg-ctx-inline-empty'), true);
  assert.ok(emptyHost.querySelector('.tg-ctx-inline-empty'));

  const { container, doc } = createMockDom();
  const steps = [
    makeStep({ stepIndex: 0, category: 'user', preview: '初始需求说明', estimatedTokens: 1200 }),
    makeStep({ stepIndex: 1, category: 'thinking', title: '深度推理', estimatedTokens: 2800 }),
    makeStep({ stepIndex: 2, category: 'tools', toolName: 'read_file', estimatedTokens: 4500 }),
    makeStep({ stepIndex: 3, category: 'answer', title: '输出结论', estimatedTokens: 1500 })
  ];
  const el = mod.renderContextTreemap(doc, {
    width: 800,
    height: 400,
    steps,
    prefixLocalTokens: 1000,
    activeCategory: 'tools'
  });
  container.appendChild(el);

  assert.equal(el.classList.contains('tg-ctx-treemap'), true);
  const stage = el.querySelector('.tg-ctx-treemap-stage');
  assert.ok(stage);
  assert.equal(stage.style.aspectRatio, '800 / 400');

  const cats = el.querySelectorAll('.tg-ctx-treemap-cat');
  assert.equal(cats.length, 5);
  const activeCats = el.querySelectorAll('.tg-ctx-treemap-cat-active');
  assert.equal(activeCats.length, 1);
  assert.equal(activeCats[0].getAttribute('data-category'), 'tools');
  assert.equal(activeCats[0].classList.contains('tg-ctx-tone-cyan'), true);

  // 校验所有节点类名统一以 tg-ctx- 开头，且定位均使用百分比
  const checkClasses = (node) => {
    if (node.nodeType === 1 && node.className) {
      for (const cls of node.className.split(/\s+/).filter(Boolean)) {
        assert.equal(cls.startsWith('tg-ctx-'), true, `发现非 tg-ctx- 前缀类名: ${cls}`);
      }
    }
    for (const child of node.children || []) {
      checkClasses(child);
    }
  };
  checkClasses(el);

  for (const node of [...cats, ...el.querySelectorAll('.tg-ctx-treemap-block')]) {
    for (const prop of ['left', 'top', 'width', 'height']) {
      const val = node.style[prop];
      assert.equal(typeof val === 'string' && val.endsWith('%'), true, `${prop} 应为百分比: ${val}`);
      const num = Number.parseFloat(val);
      assert.ok(Number.isFinite(num) && num >= 0 && num <= 100, `${prop} 百分比越界: ${num}`);
    }
  }
});

test('renderContextTreemap 交互：悬停/聚焦更新提示条，点击与键盘下钻准确路由回调', async () => {
  const mod = await loadTreemapModule();
  const { doc } = createMockDom();

  const pickedCategories = [];
  const pickedSteps = [];

  // 构造 27 个 tools 步骤以同时覆盖步骤块、stepIndex=0 边界与聚合尾块回退
  const steps = Array.from({ length: 27 }, (_, i) =>
    makeStep({
      stepIndex: i,
      category: 'tools',
      toolName: `tool_${i}`,
      estimatedTokens: i === 0 ? 3500 : (i === 26 ? 4000 : (i + 1) * 100)
    })
  );
  steps.push(makeStep({ stepIndex: 50, category: 'user', preview: '分析上下文占用', estimatedTokens: 5000 }));

  const treeEl = mod.renderContextTreemap(doc, {
    width: 720,
    height: 320,
    steps,
    prefixLocalTokens: 3000,
    onPickCategory: (cat) => pickedCategories.push(cat),
    onPickStep: (stepIndex, cat) => pickedSteps.push({ stepIndex, cat })
  });

  const tipBar = treeEl.querySelector('.tg-ctx-treemap-tip');
  assert.ok(tipBar);
  const idleText = tipBar.textContent;
  assert.match(idleText, /3 个上下文分类/);

  // 悬停普通步骤块更新提示条并高亮对应分类
  const stepBlock26 = treeEl.querySelector('.tg-ctx-treemap-block[data-step-index="26"]');
  assert.ok(stepBlock26);
  stepBlock26.dispatch('mouseenter');
  assert.match(tipBar.textContent, /工具调用与返回/);
  assert.match(tipBar.textContent, /tool_26/);
  assert.match(tipBar.textContent, /4\.0k tok/);
  assert.match(tipBar.textContent, /%/);
  assert.equal(stepBlock26.classList.contains('tg-ctx-treemap-block-hover'), true);

  stepBlock26.dispatch('mouseleave');
  assert.equal(tipBar.textContent, idleText);
  assert.equal(stepBlock26.classList.contains('tg-ctx-treemap-block-hover'), false);

  // 聚焦分类标题更新提示条并支持点击与键盘 Enter/Space
  const userCatHead = treeEl.querySelector('.tg-ctx-treemap-cat-head[data-category="user"]');
  assert.ok(userCatHead);
  userCatHead.dispatch('focus');
  assert.match(tipBar.textContent, /用户消息/);
  assert.match(tipBar.textContent, /5\.0k tok/);
  userCatHead.dispatch('blur');
  assert.equal(tipBar.textContent, idleText);

  userCatHead.click();
  userCatHead.dispatch('keydown', { key: 'Enter' });
  userCatHead.dispatch('keydown', { key: ' ' });
  assert.deepEqual(pickedCategories, ['user', 'user', 'user']);

  // 点击普通步骤块与 stepIndex=0 步骤块触发 onPickStep，不触发 onPickCategory
  stepBlock26.click();
  const stepBlock0 = treeEl.querySelector('.tg-ctx-treemap-block[data-step-index="0"]');
  assert.ok(stepBlock0);
  stepBlock0.dispatch('keydown', { key: 'Enter' });
  stepBlock0.dispatch('keydown', { key: ' ' });
  assert.deepEqual(pickedSteps, [
    { stepIndex: 26, cat: 'tools' },
    { stepIndex: 0, cat: 'tools' },
    { stepIndex: 0, cat: 'tools' }
  ]);
  assert.equal(pickedCategories.length, 3);

  // 点击“其余 N 步”尾块与静态前缀块（无 stepIndex）回退触发 onPickCategory
  const tailBlock = treeEl.querySelector('.tg-ctx-treemap-block-tail');
  assert.ok(tailBlock);
  assert.equal(tailBlock.getAttribute('data-step-index'), null);
  tailBlock.click();

  const prefixBlock = treeEl.querySelector('.tg-ctx-treemap-block[data-category="prefixLocal"]');
  assert.ok(prefixBlock);
  assert.equal(prefixBlock.getAttribute('data-step-index'), null);
  prefixBlock.dispatch('keydown', { key: 'Enter' });

  assert.deepEqual(pickedCategories, ['user', 'user', 'user', 'tools', 'prefixLocal']);
  assert.equal(pickedSteps.length, 3);

  // 未传 onPickStep 时点击步骤块亦回退到 onPickCategory
  const fallbackPicked = [];
  const fallbackEl = mod.renderContextTreemap(doc, {
    steps: [makeStep({ stepIndex: 7, category: 'answer', estimatedTokens: 900 })],
    onPickCategory: (cat) => fallbackPicked.push(cat)
  });
  const fallbackBlock = fallbackEl.querySelector('.tg-ctx-treemap-block[data-step-index="7"]');
  assert.ok(fallbackBlock);
  fallbackBlock.click();
  assert.deepEqual(fallbackPicked, ['answer']);
});

test('R1 回归 Major-4 & Minor-4：极大/极小 tokens 防溢出闭合布局 + keydown 屏蔽 repeat 与修饰键', async () => {
  const mod = await loadTreemapModule();
  const { doc } = createMockDom();
  const box = { x: 0, y: 0, w: 640, h: 260 };

  // 1. Major-4: 极大有限数不溢出返回空数组，严格按 2:2:1 面积比闭合填满容器
  const hugeItems = [
    { id: 'c', tokens: 5e307 },
    { id: 'a', tokens: 1e308 },
    { id: 'b', tokens: 1e308 }
  ];
  const hugeLaid = mod.squarifyLayout(hugeItems, box);
  assert.equal(hugeLaid.length, 3);
  assertValidTreemapPartition(hugeLaid, box, hugeItems);
  const areaOf = (r) => r.w * r.h;
  const totalBoxArea = box.w * box.h;
  const aEntry = hugeLaid.find((x) => x.item.id === 'a');
  const bEntry = hugeLaid.find((x) => x.item.id === 'b');
  const cEntry = hugeLaid.find((x) => x.item.id === 'c');
  assert.ok(Math.abs(areaOf(aEntry.rect) - totalBoxArea * 0.4) < 1e-6);
  assert.ok(Math.abs(areaOf(bEntry.rect) - totalBoxArea * 0.4) < 1e-6);
  assert.ok(Math.abs(areaOf(cEntry.rect) - totalBoxArea * 0.2) < 1e-6);

  // 极小正有限数同样不因下溢丢失
  const tinyItems = [
    { id: 's1', tokens: 1e-305 },
    { id: 's2', tokens: 1e-305 }
  ];
  const tinyLaid = mod.squarifyLayout(tinyItems, box);
  assert.equal(tinyLaid.length, 2);
  assertValidTreemapPartition(tinyLaid, box, tinyItems);

  // buildTreemapData + renderContextTreemap 处理 2 个 1e308 步骤不回退空态、无 NaN% / Infinity
  const hugeSteps = [
    makeStep({ stepIndex: 1, category: 'tools', toolName: 'big_a', estimatedTokens: 1e308 }),
    makeStep({ stepIndex: 2, category: 'user', preview: 'big_b', estimatedTokens: 1e308 })
  ];
  const hugeData = mod.buildTreemapData({ steps: hugeSteps });
  assert.equal(hugeData.length, 2);
  assert.equal(Number.isFinite(hugeData[0].tokens), true);
  assert.equal(Number.isFinite(hugeData[1].tokens), true);

  const hugeTree = mod.renderContextTreemap(doc, { steps: hugeSteps });
  assert.equal(hugeTree.classList.contains('tg-ctx-treemap'), true);
  assert.equal(hugeTree.querySelectorAll('.tg-ctx-treemap-cat').length, 2);
  assert.equal(hugeTree.textContent.includes('NaN'), false);
  assert.equal(hugeTree.textContent.includes('Infinity'), false);
  const block1 = hugeTree.querySelector('.tg-ctx-treemap-block[data-step-index="1"]');
  assert.ok(block1);
  assert.equal(block1.getAttribute('title').includes('NaN%'), false);
  assert.equal(block1.getAttribute('title').includes('50.0%'), true);

  // 2. Minor-4: 长按 repeat 或按住 Ctrl/Meta/Alt 修饰键的 Enter/Space 不得触发下钻回调
  const pickedCats = [];
  const pickedSteps = [];
  const guardTree = mod.renderContextTreemap(doc, {
    steps: [makeStep({ stepIndex: 9, category: 'tools', toolName: 'guard_tool', estimatedTokens: 1500 })],
    onPickCategory: (cat) => pickedCats.push(cat),
    onPickStep: (stepIndex, cat) => pickedSteps.push({ stepIndex, cat })
  });
  const catHead = guardTree.querySelector('.tg-ctx-treemap-cat-head[data-category="tools"]');
  const stepBlock = guardTree.querySelector('.tg-ctx-treemap-block[data-step-index="9"]');
  assert.ok(catHead && stepBlock);

  for (const modEvent of [
    { key: 'Enter', repeat: true },
    { key: 'Enter', ctrlKey: true },
    { key: ' ', metaKey: true },
    { key: 'Enter', altKey: true }
  ]) {
    catHead.dispatch('keydown', modEvent);
    stepBlock.dispatch('keydown', modEvent);
  }
  assert.equal(pickedCats.length, 0);
  assert.equal(pickedSteps.length, 0);

  stepBlock.dispatch('keydown', { key: 'Enter', repeat: false });
  assert.deepEqual(pickedSteps, [{ stepIndex: 9, cat: 'tools' }]);
});
