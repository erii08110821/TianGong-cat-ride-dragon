import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { auditFrontendFiles, formatUiAuditFindings } from '../src/core/ui-static-audit.mjs';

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

let cachedContextModulePromise = null;
async function loadCompiledContextModule() {
  if (!cachedContextModulePromise) {
    cachedContextModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/session-context-view.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled session-context-view.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedContextModulePromise;
}

function createMockDom(opts = {}) {
  const assertMountedOnFocus = Boolean(opts.assertMountedOnFocus);
  let doc = null;
  const focusRecords = [];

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
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.selectionCalls = [];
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
    getRootNode() {
      return doc;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() {
      const mounted = rootContainer.contains(this);
      if (assertMountedOnFocus && !mounted) {
        throw new Error(`禁止对游离节点调用 focus(): ${this.tagName}.${this.className}`);
      }
      doc.activeElement = this;
      focusRecords.push({ el: this, mounted });
    }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionCalls.push([start, end]);
    }
    scrollIntoView() {}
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
    activeElement: null,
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
  return { container: rootContainer, doc, focusRecords };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function buildContextSessionFixture(conversationId = 'conv-ctx-1', granularity = 'turn') {
  const baseTs = Date.UTC(2026, 11, 1, 12, 0, 0);
  return {
    schemaVersion: 1,
    found: true,
    meta: {
      conversationId,
      title: `上下文测试 ${conversationId}`,
      workspaceName: 'TianGong',
      workspacePath: 'D:/Demo/TianGong',
      workspaceUris: ['file:///D:/Demo/TianGong'],
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      status: 'CASCADE_RUN_STATUS_IDLE',
      isRunning: false,
      isChild: false,
      agentName: '',
      parentConversationId: '',
      createdAtMs: baseTs,
      lastActiveMs: baseTs + 60_000,
      childCount: 1
    },
    stats: {
      turnsCount: 2,
      generationsCount: 2,
      stepsCount: 4,
      estimatedCostUsd: 0.088,
      costBreakdown: { inputUsd: 0.02, cacheUsd: 0.018, outputUsd: 0.05 },
      totalInputTokens: 100000,
      uncachedInputTokens: 20000,
      cacheReadTokens: 80000,
      outputTokens: 3200,
      thinkingTokens: 1200,
      answerTokens: 2000,
      cacheHitRatePct: 80.0,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.025,
      totalDurationMs: 12000,
      modelDurationMs: 9000,
      toolDurationMs: 3000,
      avgTtftMs: 420,
      avgStreamingMs: 1200
    },
    composition: {
      authoritativeUsedTokens: 100000,
      contextMaxTokens: 1000000,
      fillPct: 10.0,
      staticPrefixTotalTokens: 14000,
      localPrefixTokens: 6000,
      hostPrefixTokens: 8000,
      segments: [
        { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', tokens: 6000, sharePct: 6, estimated: false },
        { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', tokens: 8000, sharePct: 8, estimated: true },
        { key: 'user', label: '用户消息', tone: 'blue', tokens: 12000, sharePct: 12, estimated: true },
        { key: 'answer', label: '模型回答', tone: 'green', tokens: 74000, sharePct: 74, estimated: true }
      ],
      localPrefixFiles: [
        { path: 'AGENTS.md', label: 'AGENTS.md', tokens: 6000, chars: 18000 }
      ],
      nativeBreakdown: []
    },
    timeline: granularity === 'step'
      ? [
          {
            index: 0,
            turnIndex: 1,
            generationIdx: 1,
            stepIndex: 0,
            stepIndices: [0],
            tsMs: baseTs + 10_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 40000,
            deltaCtxTokens: 40000,
            inputTokens: 40000,
            cacheReadTokens: 0,
            outputTokens: 800,
            thinkingTokens: 300,
            answerTokens: 500,
            cacheHitRatePct: 0,
            estimatedCostUsd: 0.03,
            ttftMs: 400,
            streamingMs: 900,
            retries: 0,
            byCategory: { user: 40000 },
            deltaByCategory: { user: 40000 },
            summaryLines: ['Step 粒度节点 0'],
            events: []
          },
          {
            index: 1,
            turnIndex: 2,
            generationIdx: 2,
            stepIndex: 1,
            stepIndices: [1],
            tsMs: baseTs + 30_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 100000,
            deltaCtxTokens: 60000,
            inputTokens: 20000,
            cacheReadTokens: 80000,
            outputTokens: 2400,
            thinkingTokens: 900,
            answerTokens: 1500,
            cacheHitRatePct: 80.0,
            estimatedCostUsd: 0.058,
            ttftMs: 440,
            streamingMs: 1500,
            retries: 0,
            byCategory: { user: 12000, answer: 88000 },
            deltaByCategory: { answer: 60000 },
            summaryLines: ['Step 粒度节点 1'],
            events: []
          }
        ]
      : [
          {
            index: 0,
            turnIndex: 1,
            generationIdx: 1,
            stepIndex: 1,
            stepIndices: [0, 1],
            tsMs: baseTs + 10_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 100000,
            deltaCtxTokens: 100000,
            inputTokens: 20000,
            cacheReadTokens: 80000,
            outputTokens: 3200,
            thinkingTokens: 1200,
            answerTokens: 2000,
            cacheHitRatePct: 80.0,
            estimatedCostUsd: 0.088,
            ttftMs: 420,
            streamingMs: 1200,
            retries: 0,
            byCategory: { user: 12000, answer: 88000 },
            deltaByCategory: { answer: 100000 },
            summaryLines: ['第 1 轮分析摘要'],
            events: []
          }
        ],
    events: [
      {
        id: 'ev-1',
        type: 'unexpected_drop',
        label: '异常掉缓存',
        tsMs: baseTs + 25_000,
        stepIndex: 1,
        generationIdx: 2,
        turnIndex: 2,
        severity: 'danger',
        summary: '前缀变化触发缓存重建',
        cause: 'prefix_changed'
      }
    ],
    steps: [
      {
        stepIndex: 0,
        turnIndex: 1,
        generationIdx: 1,
        stepType: 'USER_INPUT',
        category: 'user',
        status: 'DONE',
        tsMs: baseTs + 5_000,
        durationMs: 100,
        role: 'user',
        title: '用户提问',
        preview: '请检查构建链路',
        estimatedTokens: 1500,
        deltaTokens: 1500,
        thinkingTokens: 0,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        generationIdx: 1,
        stepType: 'PLANNER_RESPONSE',
        category: 'answer',
        status: 'DONE',
        tsMs: baseTs + 15_000,
        durationMs: 2500,
        role: 'assistant',
        title: '助手推理与回答',
        preview: '分析结果如下',
        estimatedTokens: 3000,
        deltaTokens: 0,
        thinkingTokens: 900,
        answerTokens: 2100,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: true,
        hasFullDetail: true
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        generationIdx: 2,
        stepType: 'PLANNER_ACTION',
        category: 'skills',
        status: 'DONE',
        tsMs: baseTs + 28_000,
        durationMs: 800,
        role: 'assistant',
        title: '执行命令检查',
        preview: '执行构建检查',
        estimatedTokens: 1200,
        deltaTokens: 1200,
        thinkingTokens: 0,
        answerTokens: 0,
        toolName: 'run_command',
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        generationIdx: 2,
        stepType: 'PLANNER_RESPONSE',
        category: 'thinking',
        status: 'DONE',
        tsMs: baseTs + 35_000,
        durationMs: 1400,
        role: 'assistant',
        title: '思考推理步骤',
        preview: '验证细节',
        estimatedTokens: 800,
        deltaTokens: 800,
        thinkingTokens: 800,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      }
    ],
    fileActivity: [
      {
        path: 'D:/Demo/TianGong/src/app.ts',
        displayPath: 'src/app.ts',
        name: 'app.ts',
        reads: 2,
        writes: 0,
        edits: 0,
        searches: 0,
        images: 0,
        totalOps: 2,
        linesAdded: 0,
        linesRemoved: 0,
        lastStepIndex: 1,
        lastTsMs: baseTs + 15_000,
        previewable: true
      },
      {
        path: 'D:/Demo/TianGong/src/out.png',
        displayPath: 'src/out.png',
        name: 'out.png',
        reads: 0,
        writes: 1,
        edits: 0,
        searches: 0,
        images: 1,
        totalOps: 2,
        linesAdded: 10,
        linesRemoved: 2,
        lastStepIndex: 2,
        lastTsMs: baseTs + 28_000,
        previewable: true
      }
    ],
    commandActivity: {
      totalCommands: 2,
      errorCount: 1,
      programs: [
        { program: 'git', count: 1, errorCount: 0, totalDurationMs: 120 },
        { program: 'node', count: 1, errorCount: 1, totalDurationMs: 450 }
      ],
      executions: [
        {
          stepIndex: 2,
          tsMs: baseTs + 28_000,
          program: 'git',
          command: 'git status',
          cwd: 'D:/Demo/TianGong',
          durationMs: 120,
          exitCode: 0,
          status: 'ok'
        },
        {
          stepIndex: 2,
          tsMs: baseTs + 29_000,
          program: 'node',
          command: 'node fail.mjs',
          cwd: 'D:/Demo/TianGong',
          durationMs: 450,
          exitCode: 1,
          status: 'error'
        }
      ]
    },
    available: { hasDb: true, hasTranscript: true, hasFullTranscript: true }
  };
}

test('静态安全门禁与 CSS 适应模式规则校验', async () => {
  for (const rel of ['src/ui/session-context-view.ts', 'src/ui/session-views.css', 'test/session-context-view.test.mjs']) {
    const full = join(ROOT_PATH, rel);
    const buf = readFileSync(full);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertCleanClientText(rel, buf.toString('utf8'));
  }

  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  assert.ok(cssText.includes('.tg-ctx-tl-wrap'), 'CSS 必须包含 .tg-ctx-tl-wrap 定位容器');
  assert.match(
    cssText,
    /\.tg-ctx-tl-viewport\.is-fit\s+\.tg-ctx-tl-col[\s\S]*?min-inline-size:\s*0/,
    'CSS 必须为适应模式覆盖 .tg-ctx-tl-col 的 min-inline-size: 0'
  );
  for (const requiredCls of [
    '.tg-ctx-reserved-hatch',
    '.tg-ctx-compact-line',
    '.tg-ctx-treemap-stage',
    '.tg-ctx-tok-keyword',
    '.tg-ctx-json-tree',
    'mark.tg-ctx-find-mark',
    '.tg-ctx-ribbon-wrap',
    '.tg-ctx-timing-track',
    '.tg-ctx-cmd-attention',
    '.tg-ctx-snapshot-bar',
    '.tg-ctx-history-bar',
    '.tg-ctx-focus-notice',
    '.tg-ctx-file-ops-row'
  ]) {
    assert.ok(cssText.includes(requiredCls), `CSS 必须包含新增样式类 ${requiredCls}`);
  }

  // Major-7: 查找当前命中高对比度双主题令牌与引用校验
  assert.ok(cssText.includes('--tg-find-curr-bg-light: #fde68a;'));
  assert.ok(cssText.includes('--tg-find-curr-bg-dark: #fbbf24;'));
  assert.ok(cssText.includes('--tg-find-curr-fg-light: #0f172a;'));
  assert.ok(cssText.includes('--tg-find-curr-fg-dark: #13161b;'));
  assert.match(cssText, /@media\s*\(prefers-color-scheme:\s*dark\)[\s\S]*?--tg-find-curr-bg:\s*var\(--tg-find-curr-bg-dark\)/);
  assert.match(cssText, /@media\s*\(prefers-color-scheme:\s*dark\)[\s\S]*?--tg-find-curr-fg:\s*var\(--tg-find-curr-fg-dark\)/);
  assert.match(cssText, /light-dark\(var\(--tg-find-curr-bg-light\),\s*var\(--tg-find-curr-bg-dark\)\)/);
  assert.match(cssText, /light-dark\(var\(--tg-find-curr-fg-light\),\s*var\(--tg-find-curr-fg-dark\)\)/);
  assert.match(cssText, /:host\(\[data-theme="light"\]\)[\s\S]*?--tg-find-curr-bg:\s*var\(--tg-find-curr-bg-light\)/);
  assert.match(cssText, /:host\(\[data-theme="dark"\]\)[\s\S]*?--tg-find-curr-bg:\s*var\(--tg-find-curr-bg-dark\)/);
  assert.match(
    cssText,
    /mark\.tg-ctx-find-mark\.is-current\s*\{[\s\S]*?background:\s*var\(--tg-find-curr-bg\);[\s\S]*?color:\s*var\(--tg-find-curr-fg\);/
  );

  // Minor-2: 弹性/网格防撑爆约束校验
  for (const selectorRegex of [
    /\.tg-ctx-rich-md-wrap\s*\{[\s\S]*?min-inline-size:\s*0;[\s\S]*?overflow-x:\s*auto;/,
    /\.tg-ctx-ribbon-wrap\s*\{[\s\S]*?min-inline-size:\s*0;[\s\S]*?overflow:\s*hidden;/,
    /\.tg-ctx-cmd-attention\s*\{[\s\S]*?min-inline-size:\s*0;/,
    /\.tg-ctx-cmd-attention-item\s*\{[\s\S]*?min-inline-size:\s*0;/,
    /\.tg-ctx-cmd-output-box\s*\{[\s\S]*?min-inline-size:\s*0;/,
    /\.tg-ctx-delta-panel\s*\{[\s\S]*?min-inline-size:\s*0;/,
    /\.tg-ctx-file-op-item\s*\{[\s\S]*?min-inline-size:\s*0;[\s\S]*?word-break:\s*break-word;/
  ]) {
    assert.match(cssText, selectorRegex);
  }

  await loadCompiledContextModule();
});

test('时间线 Turn/Step、Total/Delta、真实峰值读数、Tooltip 容器、柱子固定详情与 jumpToStep', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const rpcCalls = [];

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-tl-1',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, params.granularity || 'turn');
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 500,
          model: 'gemini-4-neon',
          text: '步骤详情',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-tl-axis-row'));

  // 1. 峰值读数必须是真实峰值 100k，不得虚高为 110k
  const axisText = container.querySelector('.tg-ctx-tl-axis-row').textContent;
  assert.ok(axisText.includes('峰值 100k tok'), `期望包含真实峰值 100k tok，实际为：${axisText}`);
  assert.equal(axisText.includes('110k'), false, '峰值读数不得虚高 10%');

  // 2. Tooltip 挂在 .tg-ctx-tl-wrap 下而非滚动容器 .tg-ctx-tl-viewport 内
  const tooltip = container.querySelector('.tg-ctx-tl-tooltip');
  assert.ok(tooltip);
  assert.equal(tooltip.parentNode.classList.contains('tg-ctx-tl-wrap'), true);
  assert.equal(tooltip.parentNode.classList.contains('tg-ctx-tl-viewport'), false);

  // 3. 切换 Step / Turn 粒度触发 RPC
  const stepBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Step');
  assert.ok(stepBtn);
  stepBtn.click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'insights.session' && c.params.granularity === 'step'));
  await waitFor(() => container.querySelectorAll('.tg-ctx-tl-col').length === 2);

  // 4. 切换 Delta / Total 模式
  const deltaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Delta');
  assert.ok(deltaBtn);
  deltaBtn.click();
  assert.ok(container.querySelector('.tg-ctx-tl-zero-line'));
  const totalBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Total');
  totalBtn.click();
  assert.equal(container.querySelector('.tg-ctx-tl-zero-line'), null);

  // 5. 点击柱子固定详情，点击摘要行 jumpToStep 高亮并加载步骤详情
  container.querySelectorAll('.tg-ctx-tl-col')[1].click();
  const summaryBtn = container.querySelector('.tg-ctx-tl-summary-lines');
  assert.ok(summaryBtn);
  summaryBtn.click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'insights.stepDetail' && c.params.stepIndex === 1));
  assert.ok(container.querySelector('.tg-ctx-step-row.is-highlighted'));

  handle.unmount();
});

test('分类/DNA 切换、Thinking/Tools/Answer 筛选、按需加载全文、并发 refresh 不孤立与 Markdown XSS 防护', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const detailCalls = [];
  let resolveStep1Base = null;
  let sessionCallCount = 0;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-ctx-browser',
    callHost: (method, params) => {
      if (method === 'insights.session') {
        sessionCallCount += 1;
        return Promise.resolve(buildContextSessionFixture(params.conversationId, 'turn'));
      }
      if (method === 'insights.stepDetail') {
        detailCalls.push(params);
        if (params.stepIndex === 1 && !params.includeFull) {
          return new Promise((resolve) => {
            resolveStep1Base = resolve;
          });
        }
        return Promise.resolve({
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 320,
          model: 'gemini-4-neon',
          text: '完整全文已加载',
          thinking: '完整思考内容',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript_full',
          tokens: { inputTokens: 200, cacheReadTokens: 100, outputTokens: 50, thinkingTokens: 20, answerTokens: 30, estimatedTokens: 250 }
        });
      }
      return Promise.resolve({});
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-cat-group'));

  // 默认对齐 dsh-context：7 大分类初始全部折叠，点击「全部展开」后再检查步骤行
  assert.equal(container.querySelectorAll('.tg-ctx-step-row').length, 0, '上下文浏览器分类默认应全部折叠');
  assert.ok(container.querySelector('.tg-ctx-bento-head'), '应采用 Bento Row 1 布局');
  assert.ok(container.querySelectorAll('.tg-ctx-donut-svg').length >= 2, 'Row 2 应展示 Token 与耗时双 Donut');

  const expandAllBtn = container.querySelectorAll('button').find((b) => b.textContent === '全部展开');
  assert.ok(expandAllBtn);
  expandAllBtn.click();

  // 验证 step.deltaTokens === 0 时只标「所在轮次较上一轮」，不误标「本步变化」
  const initialStep1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  assert.ok(initialStep1Row);
  const step1Diff = initialStep1Row.querySelector('.tg-ctx-diff');
  assert.ok(step1Diff, 'deltaTokens 为 0 时应显示轮次 diff 提示');
  assert.ok((step1Diff.getAttribute('title') || '').includes('所在轮次 T1 较上一轮'));
  assert.equal((step1Diff.getAttribute('title') || '').includes('本步变化'), false);

  // Tools 筛选应匹配仅携带 step.toolName 的步骤
  const toolsPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Tools');
  assert.ok(toolsPill);
  toolsPill.click();
  let visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#2']);

  // 搜索 step.toolName ('run_command') 应唯一匹配 #2，清空后保持展开态并恢复全部步骤
  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部').click();
  const browserSearchInput = container.querySelector('input[placeholder="搜索步骤、工具名或正文摘要..."]');
  assert.ok(browserSearchInput);
  browserSearchInput.value = 'run_command';
  browserSearchInput.dispatch('input');
  visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#2']);
  const browserSearchClear = container.querySelector('input[placeholder="搜索步骤、工具名或正文摘要..."]');
  assert.ok(browserSearchClear);
  browserSearchClear.value = '';
  browserSearchClear.dispatch('input');
  assert.equal(container.querySelectorAll('.tg-ctx-step-idx').length, 4);

  // Thinking 筛选与 Answer 筛选
  const thinkingPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Thinking');
  thinkingPill.click();
  visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#3', '#1']);

  const allPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部');
  allPill.click();

  // DNA 倒排平铺切换
  const dnaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺');
  dnaBtn.click();
  const dnaOrder = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(dnaOrder, ['#3', '#2', '#1', '#0']);

  // 展开 step #1（挂起 includeFull: false），期间触发并发 refresh() 并先返回
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => typeof resolveStep1Base === 'function');
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'));

  await handle.refresh({ forceRefresh: false });
  assert.equal(sessionCallCount, 2);

  // 并发 refresh 返回后，再 resolve 在途的 stepDetail，不得被 requestSeq 丢弃
  resolveStep1Base({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-ctx-browser',
    stepIndex: 1,
    stepType: 'PLANNER_RESPONSE',
    category: 'answer',
    role: 'assistant',
    status: 'DONE',
    tsMs: null,
    durationMs: 250,
    model: 'gemini-4-neon',
    text: '安全链接 [https](https://example.com) [mail](mailto:test@example.com) 危险链接 [x](javascript:alert(1)) [y](data:text/html,1)',
    thinking: '',
    toolCalls: undefined,
    toolOutput: '',
    media: undefined,
    truncated: true,
    source: 'transcript',
    tokens: undefined
  });

  await waitFor(() => container.querySelector('.tg-ctx-md'));
  assert.equal(container.textContent.includes('正在按需加载步骤全文与工具参数...'), false);

  // 校验 renderSafeMarkdown XSS 防护：仅放行 https:// 与 mailto:
  const mdBox = container.querySelector('.tg-ctx-md');
  const links = mdBox.querySelectorAll('a');
  assert.deepEqual(links.map((a) => a.getAttribute('href')), ['https://example.com', 'mailto:test@example.com']);
  assert.ok(mdBox.textContent.includes('x'));
  assert.ok(mdBox.textContent.includes('y'));

  // 点击「加载完整全文」触发 includeFull: true
  const fullBtn = container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文');
  assert.ok(fullBtn);
  fullBtn.click();
  await waitFor(() => detailCalls.some((p) => p.stepIndex === 1 && p.includeFull === true));
  await waitFor(() => container.textContent.includes('完整全文已加载'));

  handle.unmount();
});

test('文件活动筛选与预览回调、命令筛选、跨会话 stepDetail 隔离、慢回包丢弃与 unmount 清理', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const previews = [];
  const sessionResolvers = new Map();
  const detailResolvers = new Map();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-a',
    onOpenPreview: (req) => previews.push(req),
    callHost: (method, params) => {
      if (method === 'insights.session') {
        return new Promise((resolve) => {
          const list = sessionResolvers.get(params.conversationId) || [];
          list.push(resolve);
          sessionResolvers.set(params.conversationId, list);
        });
      }
      if (method === 'insights.stepDetail') {
        return new Promise((resolve) => {
          detailResolvers.set(`${params.conversationId}:${params.stepIndex}`, resolve);
        });
      }
      return Promise.resolve({});
    }
  });

  await waitFor(() => (sessionResolvers.get('conv-a') || []).length === 1);
  const convASessionResolve = sessionResolvers.get('conv-a').shift();
  convASessionResolve(buildContextSessionFixture('conv-a', 'turn'));
  await waitFor(() => container.querySelector('.tg-ctx-mini-table'));

  // 文件活动筛选与 onOpenPreview
  const imgPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Images');
  imgPill.click();
  const fileTable = container.querySelector('.tg-ctx-mini-table');
  assert.ok(fileTable);
  const fileTbody = fileTable.querySelector('tbody');
  assert.equal(fileTbody.querySelectorAll('tr').length, 1);
  assert.ok(fileTable.textContent.includes('out.png'));

  const previewBtn = fileTbody.querySelectorAll('button').find((b) => b.textContent === '预览');
  assert.ok(previewBtn);
  previewBtn.click();
  assert.equal(previews.length, 1);
  assert.equal(previews[0].kind, 'file');
  assert.equal(previews[0].filePath, 'D:/Demo/TianGong/src/out.png');

  // 命令执行按程序和状态筛选
  const gitProgBtn = container.querySelectorAll('.tg-ctx-prog-item').find((b) => b.textContent.includes('git'));
  gitProgBtn.click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('git status'));
  container.querySelectorAll('.tg-ctx-prog-item').find((b) => b.textContent.includes('git')).click();
  const errStatusPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '失败');
  errStatusPill.click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('node fail.mjs'));

  // 展开 conv-a 的 #0（挂起）后切会话到 conv-b 并展开 conv-b 的 #0（挂起）
  const dnaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺');
  dnaBtn.click();
  const step0A = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#0');
  step0A.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => detailResolvers.has('conv-a:0'));

  // 发起一个挂起的 conv-a 刷新请求以测试慢回包丢弃
  const slowAPromise = handle.refresh({ forceRefresh: false });
  await waitFor(() => (sessionResolvers.get('conv-a') || []).length === 1);
  const slowAResolve = sessionResolvers.get('conv-a').shift();

  handle.setConversation('conv-b');
  await waitFor(() => (sessionResolvers.get('conv-b') || []).length === 1);
  const convBSessionResolve = sessionResolvers.get('conv-b').shift();

  // 先让 conv-a 的慢回包到达，应被丢弃
  const staleRespA = buildContextSessionFixture('conv-a', 'turn');
  staleRespA.meta.title = '旧会话脏标题';
  slowAResolve(staleRespA);
  await slowAPromise;
  assert.equal(container.textContent.includes('旧会话脏标题'), false);

  convBSessionResolve(buildContextSessionFixture('conv-b', 'turn'));
  await waitFor(() => container.textContent.includes('上下文测试 conv-b'));

  // 展开 conv-b 的 #0（进入 loading）
  container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺').click();
  const step0B = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#0');
  step0B.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => detailResolvers.has('conv-b:0'));
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'));

  // resolve conv-a 的 #0，不得清掉 conv-b 的 #0 加载态也不得写入 conv-b
  detailResolvers.get('conv-a:0')({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-a',
    stepIndex: 0,
    stepType: 'USER_INPUT',
    category: 'user',
    role: 'user',
    status: 'DONE',
    tsMs: null,
    durationMs: 10,
    model: 'm',
    text: 'A会话污染内容',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'transcript',
    tokens: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, thinkingTokens: 0, answerTokens: 1, estimatedTokens: 2 }
  });
  await new Promise((r) => setTimeout(r, 20));
  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部').click();
  assert.equal(container.textContent.includes('A会话污染内容'), false);
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'), 'conv-a 的 finally 不得清除 conv-b 的加载态');

  // resolve conv-b 的 #0
  detailResolvers.get('conv-b:0')({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-b',
    stepIndex: 0,
    stepType: 'USER_INPUT',
    category: 'user',
    role: 'user',
    status: 'DONE',
    tsMs: null,
    durationMs: 10,
    model: 'm',
    text: 'B会话正常内容',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'transcript',
    tokens: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, thinkingTokens: 0, answerTokens: 1, estimatedTokens: 2 }
  });
  await waitFor(() => container.textContent.includes('B会话正常内容'));

  handle.unmount();
  assert.equal(container.children.length, 0);
});

test('Minor-1: 已有摘要缓存时加载完整全文失败必须保留摘要并展示错误条', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-minor-1',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, 'turn');
      }
      if (method === 'insights.stepDetail') {
        if (params.includeFull) {
          throw new Error('RESPONSE_TOO_LARGE: 响应体积超过 8MB 限制');
        }
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 120,
          model: 'gemini-4-neon',
          text: '摘要正文保留内容',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: true,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-cat-group'));
  container.querySelectorAll('button').find((b) => b.textContent === '全部展开').click();
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();

  await waitFor(() => container.textContent.includes('摘要正文保留内容'));
  const fullBtn = container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文');
  assert.ok(fullBtn);
  fullBtn.click();

  await waitFor(() => container.querySelector('.tg-ctx-step-detail')?.querySelector('.tg-ctx-badge.is-danger')?.textContent.includes('RESPONSE_TOO_LARGE'));
  const errBadges = container.querySelector('.tg-ctx-step-detail').querySelectorAll('.tg-ctx-badge.is-danger').filter((el) => el.textContent.includes('RESPONSE_TOO_LARGE'));
  assert.equal(errBadges.length, 1);
  assert.ok(container.textContent.includes('摘要正文保留内容'), '加载完整全文失败时不得清空已缓存摘要正文');
  assert.equal(container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文').disabled, false);

  handle.unmount();
});

test('Minor-2: 同会话补齐 workspaceRoot 仅轻量刷新头栏、不增发 RPC 且保留展开步骤与筛选态', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  let sessionCallCount = 0;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-minor-2',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        sessionCallCount += 1;
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.meta.workspaceName = '';
        fx.meta.workspacePath = '';
        return fx;
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 120,
          model: 'gemini-4-neon',
          text: '已展开步骤正文',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => sessionCallCount === 1 && container.querySelector('.tg-ctx-cat-group'));

  // 展开分类与步骤 #1 并切到 Thinking 筛选态
  container.querySelectorAll('button').find((b) => b.textContent === '全部展开').click();
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => container.textContent.includes('已展开步骤正文'));

  const thinkingPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Thinking');
  thinkingPill.click();
  assert.equal(container.querySelector('.tg-ctx-browser-toolbar').querySelector('.tg-ctx-pill.is-active')?.textContent, 'Thinking');
  assert.equal(container.textContent.includes('D:/Late/Workspace'), false);

  // 延迟解析出同会话 workspaceRoot
  handle.setConversation('conv-minor-2', 'D:/Late/Workspace');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sessionCallCount, 1, '同会话补齐 workspaceRoot 不得重发 insights.session RPC');
  assert.ok(container.querySelector('.tg-ctx-header')?.textContent.includes('D:/Late/Workspace'));
  assert.ok(container.textContent.includes('已展开步骤正文'), '已展开步骤必须原样保留');
  assert.equal(container.querySelector('.tg-ctx-browser-toolbar').querySelector('.tg-ctx-pill.is-active')?.textContent, 'Thinking', '当前筛选态必须保留');

  handle.unmount();
});

test('Phase 2 增强：Stats 未定价/TPS/TimingStrip/工具来源排序 与 Composition 压缩预留线/来源/文件预览', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const previews = [];

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-p2-stats-comp',
    defaultToolSort: 'count',
    onOpenPreview: (req) => {
      if (req.filePath === 'D:/Fail/preview.md') {
        throw new Error('模拟回调 Fail-Open 异常');
      }
      previews.push(req);
    },
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.stats.unpricedCalls = 2;
        fx.stats.unpricedModels = ['custom-local-model'];
        fx.stats.pricingNote = '费用统计不含未定价模型（共 2 次调用）';
        fx.stats.avgTps = 64.8;
        fx.stats.activeDurationMs = 9000;
        fx.stats.idleWaitMs = 3000;
        fx.stats.timingSpans = [
          { kind: 'model', startMs: 0, endMs: 5000, durationMs: 5000, stepIndex: 1, label: '思考与回答' },
          { kind: 'tool', startMs: 5000, endMs: 8000, durationMs: 3000, stepIndex: 2, label: 'run_command' },
          { kind: 'idle', startMs: 8000, endMs: 11000, durationMs: 3000, stepIndex: null }
        ];
        fx.stats.toolSummary = [
          { name: 'alpha_tool', source: 'MCP:demo', count: 2, errorCount: 1, estimatedTokens: 4500, sampleArgKeys: ['path', 'query'] },
          { name: 'zeta_tool', source: '内置', count: 8, errorCount: 0, estimatedTokens: 1200, sampleArgKeys: ['cmd'] },
          { name: 'beta_plugin', source: '插件:tg-ext', count: 4, errorCount: 0, estimatedTokens: 2000, sampleArgKeys: ['mode'] }
        ];
        fx.composition.compactThresholdTokens = 800000;
        fx.composition.reservedOutputTokens = 65536;
        fx.composition.headroomTokens = 700000;
        fx.composition.prefixSnapshotSource = 'historical';
        fx.composition.localPrefixFiles = [
          { path: 'D:/Demo/TianGong/AGENTS.md', displayPath: 'AGENTS.md', kind: 'rule', bytes: 2048, estimatedTokens: 600, mtimeMs: 1, sha256: 'abc' },
          { path: 'D:/Fail/preview.md', displayPath: 'preview.md', kind: 'skill', bytes: 512, estimatedTokens: 150, mtimeMs: 1, sha256: 'def' }
        ];
        return fx;
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_ACTION',
          category: 'skills',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 200,
          model: 'gemini-4-neon',
          text: '步骤2详情',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-tool-summary-card'));

  // 1. 费用卡未定价提示
  assert.ok(container.querySelector('.tg-ctx-unpriced-badge')?.textContent.includes('不含未定价模型'));
  assert.ok(container.querySelector('.tg-ctx-stat-pricing-note')?.textContent.includes('不含未定价模型'));

  // 2. 耗时卡 avgTps、活跃耗时占比 与 TimingStrip 点击跳步
  assert.ok(container.textContent.includes('64.8 tok/s'));
  assert.ok(container.textContent.includes('75%'));
  const timingTrack = container.querySelector('.tg-ctx-timing-track');
  assert.ok(timingTrack);
  const segStep2 = timingTrack.querySelector('[data-step-index="2"]');
  assert.ok(segStep2);
  segStep2.click();
  await waitFor(() => container.querySelector('.tg-ctx-step-row.is-highlighted'));
  assert.equal(container.querySelector('.tg-ctx-step-row.is-highlighted')?.querySelector('.tg-ctx-step-idx')?.textContent, '#2');

  // 3. 工具来源摘要默认按 count 排序，并切换 size / name
  const getToolOrder = () => container.querySelectorAll('.tg-ctx-tool-summary-name').map((el) => el.textContent);
  assert.deepEqual(getToolOrder(), ['zeta_tool', 'beta_plugin', 'alpha_tool']);
  assert.ok(container.textContent.includes('MCP:demo'));
  assert.ok(container.textContent.includes('插件:tg-ext'));
  assert.ok(container.textContent.includes('1 错'));

  container.querySelector('[data-tool-sort="size"]').click();
  assert.deepEqual(getToolOrder(), ['alpha_tool', 'beta_plugin', 'zeta_tool']);

  container.querySelector('[data-tool-sort="name"]').click();
  assert.deepEqual(getToolOrder(), ['alpha_tool', 'beta_plugin', 'zeta_tool']);

  // 4. 构成条压缩预留线、斜线预留区、历史快照徽章与前缀文件预览按钮
  assert.ok(container.querySelector('.tg-ctx-compact-badge')?.textContent.includes('距自动压缩余量'));
  assert.ok(container.querySelector('.tg-ctx-reserved-hatch'));
  assert.ok(container.querySelector('.tg-ctx-compact-line'));
  assert.ok(container.textContent.includes('历史快照'));

  const prefixToggleBtn = container.querySelectorAll('.tg-ctx-details-toggle').find((b) => b.textContent.includes('本机前缀文件明细'));
  assert.ok(prefixToggleBtn);
  prefixToggleBtn.click();
  const prefixPreviewBtns = container.querySelector('.tg-ctx-details-body').querySelectorAll('button').filter((b) => b.textContent === '预览');
  assert.equal(prefixPreviewBtns.length, 2);
  prefixPreviewBtns[0].click();
  assert.equal(previews.length, 1);
  assert.equal(previews[0].filePath, 'D:/Demo/TianGong/AGENTS.md');
  // Fail-Open 测试：第二个回调抛异常不得崩断
  prefixPreviewBtns[1].click();

  handle.unmount();
});

test('Phase 2 增强：丝带总览自动触发、双轴曲线切换、键盘步进、悬停实时预览条与 milestones', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-p2-timeline',
    overviewAutoSteps: 3,
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        const basePt = fx.timeline[0];
        fx.timeline = [0, 1, 2, 3].map((i) => ({
          ...basePt,
          index: i,
          turnIndex: i + 1,
          generationIdx: i + 1,
          stepIndex: i < 4 ? i : 3,
          stepIndices: [i],
          totalCtxTokens: 20000 * (i + 1),
          deltaCtxTokens: 20000,
          durationMs: 800 + i * 400,
          tps: 40 + i * 10,
          cacheHitRatePct: 50 + i * 10,
          milestones: i === 3 ? [{ kind: 'longest', label: '耗时最长', severity: 'warn' }] : []
        }));
        return fx;
      }
      if (method === 'insights.sessionDelta') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          seq: params.seq,
          baseSeq: 0,
          approximate: false,
          totalTokens: 3000,
          baseTotalTokens: 1500,
          tokenUp: 1500,
          tokenDown: 0,
          netDeltaTokens: 1500,
          snapshotSteps: buildContextSessionFixture(params.conversationId, 'turn').steps.slice(0, 2),
          addedSteps: [buildContextSessionFixture(params.conversationId, 'turn').steps[1]],
          removedSteps: [],
          categoryDiffs: []
        };
      }
      return {};
    }
  });

  // 1. 节点数 >= overviewAutoSteps (4 >= 3) 自动切入丝带总览
  await waitFor(() => container.querySelector('.tg-ctx-ribbon-wrap'));
  assert.equal(container.querySelector('.tg-ctx-tl-col'), null);

  // 2. 点击「丝带总览」切换回柱状视图，切换双轴指标曲线
  const ribbonToggleBtn = container.querySelectorAll('button').find((b) => b.textContent === '丝带总览');
  assert.ok(ribbonToggleBtn);
  ribbonToggleBtn.click();
  await waitFor(() => container.querySelectorAll('.tg-ctx-tl-col').length === 4);

  // 切换 TPS 曲线
  container.querySelector('[data-overlay-metric="tps"]').click();
  assert.ok(container.querySelector('.tg-ctx-metric-overlay'));
  assert.ok(container.querySelector('.tg-ctx-tl-right-axis')?.textContent.includes('70 tok/s'));

  // 切换 耗时 曲线
  container.querySelector('[data-overlay-metric="duration"]').click();
  assert.ok(container.querySelector('.tg-ctx-tl-right-axis')?.textContent.includes('2.0s'));

  // 3. 悬停柱体时在浏览器顶部显示轻量实时预览条（不重绘浏览器状态），移出恢复
  const cols = container.querySelectorAll('.tg-ctx-tl-col');
  const hoverBar = container.querySelector('.tg-ctx-hover-preview');
  assert.ok(hoverBar);
  assert.equal(hoverBar.hidden, true);
  cols[2].dispatch('mouseenter');
  assert.equal(hoverBar.hidden, false);
  assert.ok(hoverBar.textContent.includes('T3'));
  cols[2].dispatch('mouseleave');
  assert.equal(hoverBar.hidden, true);

  // 4. 柱状视图键盘 ArrowRight / End / ArrowLeft 步进切换选中点
  const viewport = container.querySelector('.tg-ctx-tl-viewport');
  viewport.dispatch('keydown', { key: 'ArrowRight' });
  assert.ok(container.querySelector('.tg-ctx-tl-col.is-selected'));
  assert.equal(container.querySelector('.tg-ctx-tl-col.is-selected')?.getAttribute('data-index'), '0');

  viewport.dispatch('keydown', { key: 'End' });
  assert.equal(container.querySelector('.tg-ctx-tl-col.is-selected')?.getAttribute('data-index'), '3');
  assert.ok(container.querySelector('.tg-ctx-tl-pinned')?.textContent.includes('耗时最长'));
  assert.ok(container.querySelector('.tg-ctx-tl-pinned')?.textContent.includes('70.0 tok/s'));

  // 5. 点击固定详情卡「按此步还原快照」触发快照模式
  const snapBtn = container.querySelectorAll('button').find((b) => b.textContent === '按此步还原快照');
  assert.ok(snapBtn);
  snapBtn.click();
  await waitFor(() => container.querySelector('.tg-ctx-delta-panel')?.textContent.includes('快照 #3'));

  handle.unmount();
});

test('Phase 2 增强：Treemap 下钻、历史快照 Step Picker Delta Diff、RichTextViewer JSON/查找 与游标分页合并', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const deltaCalls = [];
  const historyCalls = [];

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-p2-browser',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.pagination = {
          stepsTotal: 6,
          stepsTruncated: true,
          stepsNextBefore: 2,
          eventsTotal: 2,
          eventsTruncated: true,
          commandsTotal: 3,
          commandsTruncated: true,
          filesTotal: 2
        };
        return fx;
      }
      if (method === 'insights.sessionDelta') {
        deltaCalls.push(params);
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          seq: params.seq,
          baseSeq: params.baseSeq ?? 0,
          approximate: true,
          totalTokens: 5200,
          baseTotalTokens: 1500,
          tokenUp: 4200,
          tokenDown: 500,
          netDeltaTokens: 3700,
          snapshotSteps: [fx.steps[0], fx.steps[2]],
          addedSteps: [fx.steps[2]],
          removedSteps: [fx.steps[1]],
          categoryDiffs: [
            { key: 'skills', label: '技能注入', tokens: 1200, baseTokens: 0, deltaTokens: 1200, addedCount: 1, removedCount: 0 },
            { key: 'answer', label: '助手回答', tokens: 0, baseTokens: 500, deltaTokens: -500, addedCount: 0, removedCount: 1 }
          ]
        };
      }
      if (method === 'insights.sessionHistory') {
        historyCalls.push(params);
        if (params.part === 'steps') {
          return {
            schemaVersion: 1,
            found: true,
            conversationId: params.conversationId,
            part: 'steps',
            total: 6,
            hasMore: false,
            nextBeforeStepIndex: null,
            items: [
              {
                stepIndex: -1, // 非法兜底跳过测试（实际上合法步号为非负，这里模拟更早步骤 0 重复去重 + 99 测试，正常为 100 起）
                turnIndex: 0,
                generationIdx: 0,
                stepType: 'USER_INPUT',
                category: 'user',
                status: 'DONE',
                tsMs: 1,
                durationMs: 10,
                role: 'user',
                title: '极早步骤',
                preview: 'earlier',
                estimatedTokens: 200,
                deltaTokens: 200,
                thinkingTokens: 0,
                answerTokens: 0,
                hasMedia: false,
                mediaCount: 0,
                hasError: false,
                hasTruncatedContent: false,
                hasFullDetail: false
              },
              buildContextSessionFixture(params.conversationId, 'turn').steps[0]
            ].map((s, idx) => (idx === 0 ? { ...s, stepIndex: 10, title: '补全历史步骤10' } : s))
          };
        }
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          part: params.part,
          total: 2,
          hasMore: false,
          nextBeforeStepIndex: null,
          items: []
        };
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_ACTION',
          category: 'skills',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 200,
          model: 'gemini-4-neon',
          text: '富文本关键词命中测试 alpha beta alpha',
          thinking: '思考 alpha 节点',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'read_file',
              argsText: '{"target":"alpha.ts","nested":{"flag":true}}',
              resultText: '{"ok":true,"rows":[10,20]}',
              isError: false,
              truncated: false
            }
          ],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 50, thinkingTokens: 10, answerTokens: 40, estimatedTokens: 150 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-history-bar'));

  // 1. 游标分页：验证截断提示与点击「加载更早历史」去重合并（steps / events / commands）
  assert.ok(container.textContent.includes('已显示最近 4 / 共 6 条（避免单次超限）'));
  const loadStepsHistBtn = container.querySelector('[data-history-load="steps"]');
  assert.ok(loadStepsHistBtn);
  loadStepsHistBtn.click();
  await waitFor(() => historyCalls.some((c) => c.part === 'steps'));
  container.querySelectorAll('button').find((b) => b.textContent === '全部展开').click();
  await waitFor(() => container.textContent.includes('补全历史步骤10'));
  // #0 去重后只能出现一次
  assert.equal(container.querySelectorAll('.tg-ctx-step-idx').filter((el) => el.textContent === '#0').length, 1);

  const loadEventsHistBtn = container.querySelector('[data-history-load="events"]');
  assert.ok(loadEventsHistBtn);
  loadEventsHistBtn.click();
  await waitFor(() => historyCalls.some((c) => c.part === 'events'));

  const loadCmdsHistBtn = container.querySelector('[data-history-load="commands"]');
  assert.ok(loadCmdsHistBtn);
  loadCmdsHistBtn.click();
  await waitFor(() => historyCalls.some((c) => c.part === 'commands'));

  // 2. Treemap 树图切换与类别/步骤下钻
  const tmBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Treemap 树图');
  assert.ok(tmBtn);
  tmBtn.click();
  await waitFor(() => container.querySelector('.tg-ctx-treemap-stage'));

  // 点击分类标题下钻回分类视图
  const skillsCatHead = container.querySelectorAll('.tg-ctx-treemap-cat-head').find((el) => el.getAttribute('data-category') === 'skills');
  assert.ok(skillsCatHead);
  skillsCatHead.click();
  await waitFor(() => container.querySelector('.tg-ctx-cat-group'));

  // 切回 Treemap 点击步骤子块 #2 下钻展开并高亮
  container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Treemap 树图').click();
  const step2Block = container.querySelector('.tg-ctx-treemap-block[data-step-index="2"]');
  assert.ok(step2Block);
  step2Block.click();
  await waitFor(() => container.querySelector('.tg-ctx-step-row.is-highlighted'));

  // 3. RichTextViewer：JSON Tree + 内置查找 <mark class="tg-ctx-find-mark">
  await waitFor(() => container.querySelector('.tg-ctx-json-tree'));
  assert.ok(container.querySelector('.tg-ctx-json-copy-path'));
  const findInputs = container.querySelectorAll('.tg-ctx-find-input');
  assert.ok(findInputs.length > 0);
  // 对正文查看器输入查找关键词 alpha
  const bodyFindInput = findInputs[1];
  bodyFindInput.value = 'alpha';
  bodyFindInput.dispatch('input');
  assert.ok(container.querySelectorAll('mark.tg-ctx-find-mark').length >= 2);
  bodyFindInput.dispatch('keydown', { key: 'Enter' });
  assert.ok(container.querySelector('mark.tg-ctx-find-mark.is-current'));

  // 4. Step Picker 历史快照与 Delta Diff
  const snapSelect = container.querySelector('select[aria-label="选择历史快照步骤"]');
  assert.ok(snapSelect);
  snapSelect.value = '2';
  snapSelect.dispatch('change');
  await waitFor(() => deltaCalls.some((c) => c.seq === 2));
  await waitFor(() => container.querySelector('.tg-ctx-delta-approx'));

  assert.ok(container.querySelector('.tg-ctx-delta-panel').textContent.includes('+4.2k'));
  assert.ok(container.querySelector('.tg-ctx-delta-panel').textContent.includes('-500'));
  assert.ok(container.querySelector('.tg-ctx-delta-tag-added')?.textContent.includes('[+新增]'));
  assert.ok(container.querySelector('.tg-ctx-delta-tag-removed')?.textContent.includes('[-已移出]'));

  // 切换基准模式为 step 并测试自定义基准步
  container.querySelector('[data-delta-base="step"]').click();
  await waitFor(() => deltaCalls.some((c) => c.baseMode === 'step'));
  const baseSelect = container.querySelector('select[aria-label="自定义基准步骤"]');
  baseSelect.value = '0';
  baseSelect.dispatch('change');
  await waitFor(() => deltaCalls.some((c) => c.baseSeq === 0));

  handle.unmount();
});

test('Phase 2 增强：文件 5 种排序与展开逐次操作明细、命令 Attention/词法高亮/输出展开 与 focusStep/applySettings', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  let resolveSlowSession = null;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-p2-files-cmds',
    defaultFileSort: 'count',
    callHost: (method, params) => {
      if (method === 'insights.session') {
        return new Promise((resolve) => {
          resolveSlowSession = () => {
            const fx = buildContextSessionFixture(params.conversationId, 'turn');
            fx.fileActivity = [
              {
                path: 'D:/Demo/TianGong/src/z_alpha.ts',
                displayPath: 'src/z_alpha.ts',
                name: 'z_alpha.ts',
                reads: 1,
                writes: 0,
                edits: 1,
                searches: 0,
                images: 0,
                totalOps: 2,
                linesAdded: 120,
                linesRemoved: 10,
                lastStepIndex: 1,
                lastTsMs: 1000,
                previewable: true,
                operations: [
                  { stepIndex: 1, tsMs: 1000, op: 'edit', toolName: 'replace_file_content', linesAdded: 120, linesRemoved: 10 }
                ]
              },
              {
                path: 'D:/Demo/TianGong/src/a_beta.ts',
                displayPath: 'src/a_beta.ts',
                name: 'a_beta.ts',
                reads: 5,
                writes: 0,
                edits: 0,
                searches: 0,
                images: 0,
                totalOps: 5,
                linesAdded: 0,
                linesRemoved: 0,
                lastStepIndex: 3,
                lastTsMs: 3000,
                previewable: true,
                operations: []
              }
            ];
            fx.commandActivity = {
              totalCommands: 3,
              errorCount: 1,
              slowCount: 1,
              backgroundCount: 1,
              attention: [
                {
                  stepIndex: 2,
                  tsMs: 2000,
                  program: 'node',
                  command: 'node slow-build.mjs --prod',
                  cwd: 'D:/Demo',
                  durationMs: 18500,
                  exitCode: 0,
                  status: 'ok',
                  isSlow: true,
                  outputPreview: '慢命令输出预览内容'
                }
              ],
              programs: [
                { program: 'node', count: 2, errorCount: 1, totalDurationMs: 19000 },
                { program: 'pwsh', count: 1, errorCount: 0, totalDurationMs: 100 }
              ],
              executions: [
                {
                  stepIndex: 1,
                  tsMs: 1000,
                  program: 'node',
                  command: 'node err.mjs',
                  cwd: 'D:/Demo',
                  durationMs: 500,
                  exitCode: 1,
                  status: 'error',
                  outputPreview: '出错预览'
                },
                {
                  stepIndex: 2,
                  tsMs: 2000,
                  program: 'node',
                  command: 'node slow-build.mjs --prod',
                  cwd: 'D:/Demo',
                  durationMs: 18500,
                  exitCode: 0,
                  status: 'ok',
                  isSlow: true,
                  outputPreview: '慢命令输出预览内容',
                  hasOutput: true
                },
                {
                  stepIndex: 3,
                  tsMs: 3000,
                  program: 'pwsh',
                  command: 'pwsh -File watch.ps1',
                  cwd: 'D:/Demo',
                  durationMs: 100,
                  exitCode: null,
                  status: 'running',
                  isBackground: true
                }
              ]
            };
            resolve(fx);
          };
        });
      }
      if (method === 'insights.stepDetail') {
        return Promise.resolve({
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_ACTION',
          category: 'tools',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 18500,
          model: 'gemini-4-neon',
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'cmd-1',
              name: 'run_command',
              argsText: '{"CommandLine":"node slow-build.mjs --prod"}',
              resultText: '完整命令构建输出日志_FULL_OK',
              isError: false,
              truncated: false
            }
          ],
          toolOutput: '完整命令构建输出日志_FULL_OK',
          media: [],
          truncated: false,
          source: 'transcript_full',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        });
      }
      return Promise.resolve({});
    }
  });

  // 首轮加载未完成前先调用 focusStep('files') 验证延后聚焦执行
  await waitFor(() => typeof resolveSlowSession === 'function');
  handle.focusStep(1, 'files');
  resolveSlowSession();

  await waitFor(() => container.querySelector('.tg-ctx-file-ops-row'));
  assert.ok(container.querySelector('.tg-ctx-file-ops-row').textContent.includes('replace_file_content'));
  assert.ok(container.querySelector('.tg-ctx-file-ops-row').textContent.includes('+120'));

  // 5 种文件排序切换
  const getFileNames = () => container.querySelectorAll('.tg-ctx-file-name-wrap').map((el) => el.querySelector('strong').textContent);
  assert.deepEqual(getFileNames(), ['a_beta.ts', 'z_alpha.ts']); // 默认 count

  container.querySelector('[data-file-sort="lines"]').click();
  assert.deepEqual(getFileNames(), ['z_alpha.ts', 'a_beta.ts']);

  container.querySelector('[data-file-sort="latest"]').click();
  assert.deepEqual(getFileNames(), ['a_beta.ts', 'z_alpha.ts']);

  container.querySelector('[data-file-sort="path"]').click();
  assert.deepEqual(getFileNames(), ['a_beta.ts', 'z_alpha.ts']);

  container.querySelector('[data-file-sort="name"]').click();
  assert.deepEqual(getFileNames(), ['a_beta.ts', 'z_alpha.ts']);

  // 无 operations 的文件点击展开优雅回退
  const betaRow = container.querySelectorAll('.tg-ctx-file-row').find((r) => r.textContent.includes('a_beta.ts'));
  betaRow.click();
  assert.ok(container.textContent.includes('暂无该文件的逐次操作时间明细'));

  // 命令 Attention 关注区、状态筛选（慢命令/后台）、词法高亮与展开输出
  assert.ok(container.querySelector('.tg-ctx-cmd-attention'));
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 3);
  assert.ok(container.querySelector('.tg-ctx-code-highlighted'));

  // 状态筛选：慢命令 与 后台
  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '慢命令').click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('slow-build.mjs'));

  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '后台').click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('watch.ps1'));

  // 点击 Attention 的「定位命令」自动复位过滤并展开输出
  const locateBtn = container.querySelector('.tg-ctx-cmd-attention').querySelectorAll('button').find((b) => b.textContent === '定位命令');
  assert.ok(locateBtn);
  locateBtn.click();
  await waitFor(() => container.querySelector('.tg-ctx-cmd-output-box'));
  assert.ok(container.querySelector('.tg-ctx-cmd-output-box').textContent.includes('慢命令输出预览内容'));

  // 点击「加载完整输出」调用 insights.stepDetail({ includeFull: true })
  const loadFullOutBtn = container.querySelector('.tg-ctx-cmd-output-box').querySelectorAll('button').find((b) => b.textContent === '加载完整输出');
  assert.ok(loadFullOutBtn);
  loadFullOutBtn.click();
  await waitFor(() => container.querySelector('.tg-ctx-cmd-output-box')?.textContent.includes('完整命令构建输出日志_FULL_OK'));

  // 切换命令排序：最慢 -> 最新
  container.querySelector('[data-cmd-sort="slowest"]').click();
  const cmdItemsSlowest = container.querySelectorAll('.tg-ctx-cmd-item');
  assert.ok(cmdItemsSlowest[0].textContent.includes('slow-build.mjs'));

  // 外部 focusStep 切换 events、commands 与 browser，以及 applySettings 动态应用设置
  handle.focusStep(1, 'events');
  assert.ok(container.querySelector('.tg-ctx-event-item.is-highlighted'));

  handle.focusStep(3, 'commands');
  assert.ok(container.querySelector('.tg-ctx-cmd-item.is-highlighted')?.textContent.includes('watch.ps1'));

  handle.focusStep(0, 'browser');
  assert.equal(container.querySelector('.tg-ctx-step-row.is-highlighted')?.querySelector('.tg-ctx-step-idx')?.textContent, '#0');

  handle.applySettings({ defaultFileSort: 'lines', overviewAutoSteps: 1 });
  assert.deepEqual(getFileNames(), ['z_alpha.ts', 'a_beta.ts']);
  assert.ok(container.querySelector('.tg-ctx-ribbon-wrap'));

  handle.unmount();
});

test('R1 回归 Major-1：游标单调前移防死循环、非法 stepIndex 过滤、并发双点防重与 refresh 写穿隔离', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();

  // (a) non-advancing / negative / null cursor 立即耗尽并隐藏加载按钮；非法 stepIndex=-1 被过滤
  for (const badPage of [
    { hasMore: true, nextBeforeStepIndex: 2, itemsLen: 1 },
    { hasMore: true, nextBeforeStepIndex: 5, itemsLen: 1 },
    { hasMore: true, nextBeforeStepIndex: -1, itemsLen: 1 },
    { hasMore: true, nextBeforeStepIndex: null, itemsLen: 1 },
    { hasMore: true, nextBeforeStepIndex: 1, itemsLen: 0 }
  ]) {
    const { container } = createMockDom();
    let histCount = 0;
    const h = mountSessionContextView(container, {
      conversationId: `conv-bad-cursor-${String(badPage.nextBeforeStepIndex)}-${badPage.itemsLen}`,
      callHost: async (method, params) => {
        if (method === 'insights.session') {
          const fx = buildContextSessionFixture(params.conversationId, 'turn');
          fx.pagination = {
            stepsTotal: 10,
            stepsTruncated: true,
            stepsNextBefore: 2,
            eventsTotal: 2,
            eventsTruncated: false,
            commandsTotal: 0,
            commandsTruncated: false,
            filesTotal: 0
          };
          return fx;
        }
        if (method === 'insights.sessionHistory') {
          histCount += 1;
          const templateStep = buildContextSessionFixture(params.conversationId, 'turn').steps[0];
          const items = badPage.itemsLen > 0
            ? [{ ...templateStep, stepIndex: -1, title: '非法负步号' }, { ...templateStep, stepIndex: 1, title: '合法历史步1' }]
            : [];
          return {
            schemaVersion: 1,
            found: true,
            conversationId: params.conversationId,
            part: 'steps',
            total: 10,
            hasMore: badPage.hasMore,
            nextBeforeStepIndex: badPage.nextBeforeStepIndex,
            items
          };
        }
        return {};
      }
    });

    await waitFor(() => container.querySelector('[data-history-load="steps"]'));
    container.querySelector('[data-history-load="steps"]').click();
    await waitFor(() => histCount === 1);
    await waitFor(() => container.querySelector('[data-history-load="steps"]') === null);
    assert.equal(container.textContent.includes('非法负步号'), false, 'stepIndex=-1 不得进入合并列表');
    h.unmount();
  }

  // (b) loadOlderHistory 挂起期间同会话 refresh() 返回新数据，旧分页回包被丢弃且加载按钮恢复可用
  // (c) 并发双点同一分区仅发出 1 次 insights.sessionHistory
  const { container: raceContainer } = createMockDom();
  let sessionCallCount = 0;
  let resolveSlowHistory = null;
  let historyCalls = [];

  const raceHandle = mountSessionContextView(raceContainer, {
    conversationId: 'conv-hist-race',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        sessionCallCount += 1;
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        if (sessionCallCount === 1) {
          fx.pagination = {
            stepsTotal: 10,
            stepsTruncated: true,
            stepsNextBefore: 5,
            eventsTotal: 0,
            eventsTruncated: false,
            commandsTotal: 0,
            commandsTruncated: false,
            filesTotal: 0
          };
        } else {
          fx.steps = fx.steps.map((s) => ({ ...s, title: `新会话刷新_${s.stepIndex}` }));
          fx.pagination = {
            stepsTotal: 12,
            stepsTruncated: true,
            stepsNextBefore: 8,
            eventsTotal: 0,
            eventsTruncated: false,
            commandsTotal: 0,
            commandsTruncated: false,
            filesTotal: 0
          };
        }
        return fx;
      }
      if (method === 'insights.sessionHistory') {
        historyCalls.push(params);
        if (historyCalls.length === 1) {
          return new Promise((resolve) => {
            resolveSlowHistory = () => {
              const templateStep = buildContextSessionFixture(params.conversationId, 'turn').steps[0];
              resolve({
                schemaVersion: 1,
                found: true,
                conversationId: params.conversationId,
                part: 'steps',
                total: 10,
                hasMore: false,
                nextBeforeStepIndex: null,
                items: [{ ...templateStep, stepIndex: 1, title: '陈旧历史脏数据_SHOULD_DROP' }]
              });
            };
          });
        }
        const templateStep = buildContextSessionFixture(params.conversationId, 'turn').steps[0];
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          part: 'steps',
          total: 12,
          hasMore: true,
          nextBeforeStepIndex: 4,
          items: [{ ...templateStep, stepIndex: 6, title: '新代次历史步6' }]
        };
      }
      return {};
    }
  });

  await waitFor(() => raceContainer.querySelector('[data-history-load="steps"]'));
  const firstBtn = raceContainer.querySelector('[data-history-load="steps"]');
  // 并发双点同一分区，仅发出 1 次 RPC
  firstBtn.click();
  firstBtn.click();
  await waitFor(() => typeof resolveSlowHistory === 'function');
  assert.equal(historyCalls.length, 1, '并发双点同一分页只能发出 1 次 RPC');

  // 挂起期间触发同会话 refresh() 返回新数据
  await raceHandle.refresh({ forceRefresh: true });
  await waitFor(() => raceContainer.textContent.includes('新会话刷新_0'));
  const newLoadBtn = raceContainer.querySelector('[data-history-load="steps"]');
  assert.ok(newLoadBtn, 'refresh 后新会话应重新展示分页加载按钮');
  assert.equal(newLoadBtn.disabled, false, 'refresh 后 loadingHistoryParts 必须清零，按钮不得卡死');

  // 放行旧分页慢回包：应被 historyEpoch 拦截丢弃
  resolveSlowHistory();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(raceContainer.textContent.includes('陈旧历史脏数据_SHOULD_DROP'), false);
  assert.equal(raceContainer.querySelector('[data-history-load="steps"]').disabled, false);

  // 新代次下再点加载历史可正常拉取并合并
  raceContainer.querySelector('[data-history-load="steps"]').click();
  await waitFor(() => raceContainer.textContent.includes('新代次历史步6'));
  assert.equal(historyCalls.length, 2);
  assert.equal(historyCalls[1].beforeStepIndex, 8);

  // Minor-1: setConversation('') 后 refresh 不留残留 loading 状态
  raceHandle.setConversation('');
  await raceHandle.refresh({ forceRefresh: true });
  assert.ok(raceContainer.textContent.includes('未关联会话'));

  raceHandle.unmount();
});

test('R1 回归 Major-2：focusStep/jumpToStep 跨分页缺失提示、一键加载兑现定位与关闭交互', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-focus-notice',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.steps = fx.steps.map((s, idx) => ({ ...s, stepIndex: 20 + idx }));
        fx.pagination = {
          stepsTotal: 30,
          stepsTruncated: true,
          stepsNextBefore: 20,
          eventsTotal: 5,
          eventsTruncated: true,
          commandsTotal: 4,
          commandsTruncated: false,
          filesTotal: 1
        };
        return fx;
      }
      if (method === 'insights.sessionHistory' && params.part === 'steps') {
        const baseStep = buildContextSessionFixture(params.conversationId, 'turn').steps[0];
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          part: 'steps',
          total: 30,
          hasMore: false,
          nextBeforeStepIndex: null,
          items: [
            {
              ...baseStep,
              stepIndex: 10,
              category: 'user',
              title: '更早分页目标步骤10',
              preview: '来自更早分页的记录'
            }
          ]
        };
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'USER_INPUT',
          category: 'user',
          role: 'user',
          status: 'DONE',
          tsMs: 1000,
          durationMs: 10,
          model: 'gemini-4-neon',
          text: `详情正文 #${params.stepIndex}`,
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, thinkingTokens: 0, answerTokens: 5, estimatedTokens: 15 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('[data-history-load="steps"]'));

  // 1. stepsTruncated: true 时调用 focusStep(10, 'browser') 展示提示条与加载按钮
  handle.focusStep(10, 'browser');
  const noticeEl = container.querySelector('.tg-ctx-focus-notice[data-focus-notice-step="10"]');
  assert.ok(noticeEl);
  assert.equal(noticeEl.getAttribute('data-focus-notice-section'), 'browser');
  assert.ok(noticeEl.textContent.includes('步骤 #10 位于更早历史分页中，尚未加载'));

  const loadFromNoticeBtn = noticeEl.querySelector('[data-focus-load-history="steps"]');
  assert.ok(loadFromNoticeBtn);

  // 2. 点击提示条加载按钮后拉取 #10：提示条自动消失且 #10 被展开高亮
  loadFromNoticeBtn.click();
  await waitFor(() => container.querySelector('.tg-ctx-step-row.is-highlighted'));
  assert.equal(container.querySelector('.tg-ctx-focus-notice[data-focus-notice-section="browser"]'), null);
  const highlightedIdx = container.querySelector('.tg-ctx-step-row.is-highlighted')?.querySelector('.tg-ctx-step-idx')?.textContent;
  assert.equal(highlightedIdx, '#10');

  // 3. 当前已耗尽分页时请求不存在步骤 -> 提示未找到，且点击「关闭」移除提示条
  handle.focusStep(999, 'browser');
  const missingNotice = container.querySelector('.tg-ctx-focus-notice[data-focus-notice-step="999"]');
  assert.ok(missingNotice);
  assert.ok(missingNotice.textContent.includes('当前已加载记录中未找到步骤 #999'));
  assert.equal(missingNotice.querySelector('[data-focus-load-history]'), null);
  missingNotice.querySelector('button[aria-label="关闭提示"]').click();
  assert.equal(container.querySelector('.tg-ctx-focus-notice[data-focus-notice-section="browser"]'), null);

  // 4. events（分页未耗尽）与 files（无分页）缺失提示同样工作
  handle.focusStep(88, 'events');
  const evNotice = container.querySelector('.tg-ctx-focus-notice[data-focus-notice-section="events"][data-focus-notice-step="88"]');
  assert.ok(evNotice);
  assert.ok(evNotice.querySelector('[data-focus-load-history="events"]'));

  handle.focusStep(88, 'files');
  const fileNotice = container.querySelector('.tg-ctx-focus-notice[data-focus-notice-section="files"][data-focus-notice-step="88"]');
  assert.ok(fileNotice);
  assert.ok(fileNotice.textContent.includes('未找到步骤 #88'));

  handle.unmount();
});

test('R1 回归 Major-3：时间线柱状/丝带键盘聚焦仅在挂载后触发，搜索框保留选区且异步重绘不失焦', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container, doc, focusRecords } = createMockDom({ assertMountedOnFocus: true });

  let resolveAsyncStepDetail = null;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-focus-preserve',
    overviewAutoSteps: 100,
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, 'turn');
      }
      if (method === 'insights.stepDetail') {
        return new Promise((resolve) => {
          resolveAsyncStepDetail = () => {
            resolve({
              schemaVersion: 1,
              found: true,
              conversationId: params.conversationId,
              stepIndex: params.stepIndex,
              stepType: 'PLANNER_ACTION',
              category: 'skills',
              role: 'assistant',
              status: 'DONE',
              tsMs: null,
              durationMs: 120,
              model: 'gemini-4-neon',
              text: '异步详情文本 alpha',
              thinking: '',
              toolCalls: [],
              toolOutput: '',
              media: [],
              truncated: false,
              source: 'transcript',
              tokens: { inputTokens: 20, cacheReadTokens: 0, outputTokens: 10, thinkingTokens: 0, answerTokens: 10, estimatedTokens: 30 }
            });
          };
        });
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-tl-col'));

  // 1. 柱状图 ArrowRight 聚焦：createMockDom({ assertMountedOnFocus: true }) 已在节点未挂载时直接抛错
  const tlViewport = container.querySelector('.tg-ctx-tl-viewport');
  tlViewport.focus();
  const focusCountBeforeArrow = focusRecords.length;
  tlViewport.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(focusRecords.length, focusCountBeforeArrow + 1);
  assert.equal(doc.activeElement.classList.contains('tg-ctx-tl-col'), true);
  assert.equal(doc.activeElement.getAttribute('data-index'), '0');
  assert.equal(container.contains(doc.activeElement), true);

  // 2. 丝带模式聚焦后按 Enter 选中节点：重建后焦点仍停留在新 .tg-ctx-ribbon-wrap 且节点已挂载
  const ribbonToggleBtn = container.querySelectorAll('.tg-ctx-btn').find((b) => b.textContent === '丝带总览');
  ribbonToggleBtn.click();
  const ribbonWrap = container.querySelector('.tg-ctx-ribbon-wrap');
  assert.ok(ribbonWrap);
  ribbonWrap.focus();
  ribbonWrap.dispatch('keydown', { key: 'ArrowRight' });
  ribbonWrap.dispatch('keydown', { key: 'Enter' });

  const newRibbonWrap = container.querySelector('.tg-ctx-ribbon-wrap');
  assert.ok(newRibbonWrap);
  assert.notEqual(newRibbonWrap, ribbonWrap, '丝带重绘后应生成新 .tg-ctx-ribbon-wrap 实例');
  assert.equal(doc.activeElement, newRibbonWrap, 'Enter 后焦点必须恢复至新 .tg-ctx-ribbon-wrap');
  assert.equal(container.contains(doc.activeElement), true);

  // 3. 搜索框中间位置 (2, 2) 输入后选区恢复为 (2, 2)，且异步 stepDetail 回包重绘后焦点仍停留搜索框
  // 先展开浏览器分类，再点击步骤 #2 触发挂起的异步 stepDetail 请求
  container.querySelectorAll('button').find((b) => b.textContent === '全部展开').click();
  const stepRow2 = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.textContent.includes('#2'));
  assert.ok(stepRow2);
  stepRow2.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => typeof resolveAsyncStepDetail === 'function');

  // 聚焦搜索框并模拟在字符串中间位置 (2, 2) 编辑输入（命中步骤 #2，使异步回包仍显示步骤 #2 正文）
  const searchInput = container.querySelector('input[data-tg-search-key="browser"]');
  assert.ok(searchInput);
  searchInput.focus();
  searchInput.value = '命令检查';
  searchInput.selectionStart = 2;
  searchInput.selectionEnd = 2;
  searchInput.dispatch('input');

  const rebuiltInput1 = container.querySelector('input[data-tg-search-key="browser"]');
  assert.ok(rebuiltInput1);
  assert.notEqual(rebuiltInput1, searchInput);
  assert.equal(doc.activeElement, rebuiltInput1);
  assert.deepEqual(rebuiltInput1.selectionCalls[rebuiltInput1.selectionCalls.length - 1], [2, 2]);
  assert.equal(rebuiltInput1.selectionStart, 2);
  assert.equal(rebuiltInput1.selectionEnd, 2);

  // 此时放行异步 stepDetail 回包引发 renderBrowser() 全量重绘：搜索框焦点与选区 (2, 2) 必须保持不丢失
  resolveAsyncStepDetail();
  await waitFor(() => container.textContent.includes('异步详情文本 alpha'));
  const rebuiltInput2 = container.querySelector('input[data-tg-search-key="browser"]');
  assert.ok(rebuiltInput2);
  assert.equal(doc.activeElement, rebuiltInput2, '异步回包重绘后焦点必须仍停留在搜索框');
  assert.equal(rebuiltInput2.selectionStart, 2);
  assert.equal(rebuiltInput2.selectionEnd, 2);

  handle.unmount();
});

test('终审回归 Major-1：长会话分页截断时 resolveTimelineStepIndex 保留早期节点 stepIndex，固定卡还原与摘要行跳转均正常', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const deltaCalls = [];

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-final-m1',
    overviewAutoSteps: 100,
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.steps = fx.steps.map((s, idx) => ({ ...s, stepIndex: 20 + idx }));
        fx.timeline[0].stepIndex = 5;
        fx.timeline[0].stepIndices = [5];
        fx.timeline[0].summaryLines = ['早期 Turn 1 摘要'];
        fx.pagination = {
          stepsTotal: 24,
          stepsTruncated: true,
          stepsNextBefore: 20,
          eventsTotal: 0,
          eventsTruncated: false,
          commandsTotal: 0,
          commandsTruncated: false,
          filesTotal: 0
        };
        return fx;
      }
      if (method === 'insights.sessionDelta') {
        deltaCalls.push(params);
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          seq: params.seq,
          baseSeq: params.baseSeq ?? 0,
          approximate: false,
          totalTokens: 1500,
          baseTotalTokens: 0,
          tokenUp: 1500,
          tokenDown: 0,
          netDeltaTokens: 1500,
          snapshotSteps: [{ ...fx.steps[0], stepIndex: 5 }],
          addedSteps: [{ ...fx.steps[0], stepIndex: 5 }],
          removedSteps: [],
          categoryDiffs: []
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-tl-col[data-index="0"]'));

  // 选中早期 timeline[0]（stepIndex = 5，未在当前 steps #20..#23 窗口中）
  container.querySelector('.tg-ctx-tl-col[data-index="0"]').click();
  const pinned = container.querySelector('.tg-ctx-tl-pinned');
  assert.ok(pinned);

  // 1. 点击摘要行触发 jumpToStep(5)，在未加载窗口外触发浏览器跨分页缺失提示
  const summaryBtn = pinned.querySelector('.tg-ctx-tl-summary-lines');
  assert.ok(summaryBtn);
  summaryBtn.click();
  const notice = container.querySelector('.tg-ctx-focus-notice[data-focus-notice-step="5"]');
  assert.ok(notice, '点击早期时间线摘要行必须触发跨分页缺失提示');
  assert.ok(notice.querySelector('[data-focus-load-history="steps"]'));

  // 2. 固定检查卡必须展示「按此步还原快照」按钮并可触发 insights.sessionDelta({ seq: 5 })
  const snapBtn = pinned.querySelectorAll('button').find((b) => b.textContent === '按此步还原快照');
  assert.ok(snapBtn, '长会话早期时间线节点必须保留「按此步还原快照」按钮');
  snapBtn.click();
  await waitFor(() => deltaCalls.some((c) => c.seq === 5));

  handle.unmount();
});

test('终审回归 Minor-1 & Minor-2：切换快照加载期隔离旧 deltaData，且切会话清零 isRefreshing 状态', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();

  // 1. Minor-1: 快照 #2 -> 切至挂起中的快照 #1 时，不得残留 #2 步骤或 [+新增]/[-已移出] 标签
  const { container: snapContainer } = createMockDom();
  let resolveDelta1 = null;
  const snapHandle = mountSessionContextView(snapContainer, {
    conversationId: 'conv-final-minor1',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, 'turn');
      }
      if (method === 'insights.sessionDelta') {
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        if (params.seq === 2) {
          return {
            schemaVersion: 1,
            found: true,
            conversationId: params.conversationId,
            seq: 2,
            baseSeq: 1,
            approximate: false,
            totalTokens: 5200,
            baseTotalTokens: 4500,
            tokenUp: 1200,
            tokenDown: 500,
            netDeltaTokens: 700,
            snapshotSteps: [{ ...fx.steps[2], title: '快照2专属步骤' }],
            addedSteps: [fx.steps[2]],
            removedSteps: [fx.steps[1]],
            categoryDiffs: []
          };
        }
        return new Promise((resolve) => {
          resolveDelta1 = () => {
            resolve({
              schemaVersion: 1,
              found: true,
              conversationId: params.conversationId,
              seq: 1,
              baseSeq: 0,
              approximate: false,
              totalTokens: 4500,
              baseTotalTokens: 1500,
              tokenUp: 3000,
              tokenDown: 0,
              netDeltaTokens: 3000,
              snapshotSteps: [{ ...fx.steps[1], title: '快照1专属步骤' }],
              addedSteps: [fx.steps[1]],
              removedSteps: [],
              categoryDiffs: []
            });
          };
        });
      }
      return {};
    }
  });

  await waitFor(() => snapContainer.querySelector('select[aria-label="选择历史快照步骤"]'));
  const snapSelect = snapContainer.querySelector('select[aria-label="选择历史快照步骤"]');
  snapSelect.value = '2';
  snapSelect.dispatch('change');
  await waitFor(() => snapContainer.textContent.includes('快照2专属步骤'));
  assert.ok(snapContainer.querySelector('.tg-ctx-delta-tag-added'));
  assert.ok(snapContainer.querySelector('.tg-ctx-delta-tag-removed'));

  // 切换至快照 #1（挂起中）
  snapSelect.value = '1';
  snapSelect.dispatch('change');
  await waitFor(() => typeof resolveDelta1 === 'function');
  assert.ok(snapContainer.textContent.includes('正在计算历史快照 #1 变化...'));
  assert.equal(snapContainer.textContent.includes('快照2专属步骤'), false, '加载快照 #1 期间不得残留快照 #2 步骤');
  assert.equal(snapContainer.querySelector('.tg-ctx-delta-tag-added'), null);
  assert.equal(snapContainer.querySelector('.tg-ctx-delta-tag-removed'), null);

  resolveDelta1();
  await waitFor(() => snapContainer.textContent.includes('快照1专属步骤'));
  assert.ok(snapContainer.textContent.includes('快照 #1'));
  snapHandle.unmount();

  // 2. Minor-2: conv-a refresh 挂起期间 setConversation('conv-b') 不得残留 tg-ctx-spinning / 扫描中...
  const { container: convContainer } = createMockDom();
  let callIdx = 0;
  let resolveConvARefresh = null;
  let resolveConvBInit = null;

  const convHandle = mountSessionContextView(convContainer, {
    conversationId: 'conv-a',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        callIdx += 1;
        if (callIdx === 1) {
          return buildContextSessionFixture(params.conversationId, 'turn');
        }
        if (params.conversationId === 'conv-a') {
          return new Promise((resolve) => {
            resolveConvARefresh = () => resolve(buildContextSessionFixture('conv-a', 'turn'));
          });
        }
        return new Promise((resolve) => {
          resolveConvBInit = () => resolve(buildContextSessionFixture('conv-b', 'turn'));
        });
      }
      return {};
    }
  });

  await waitFor(() => convContainer.querySelector('.tg-ctx-header'));
  const pendingRefresh = convHandle.refresh({ forceRefresh: true });
  await waitFor(() => typeof resolveConvARefresh === 'function');
  const spinningBtn = convContainer.querySelector('.tg-ctx-header')?.querySelectorAll('button').find((b) => b.textContent.includes('扫描中'));
  assert.ok(spinningBtn, 'conv-a 刷新中按钮应处于扫描中状态');

  // 在 conv-a refresh 挂起期切换到 conv-b（首屏加载亦挂起）
  convHandle.setConversation('conv-b');
  await waitFor(() => typeof resolveConvBInit === 'function');
  const headerBtns = convContainer.querySelector('.tg-ctx-header')?.querySelectorAll('button') || [];
  const refreshBtnB = headerBtns.find((b) => b.textContent.includes('刷新') || b.textContent.includes('扫描中'));
  assert.ok(refreshBtnB);
  assert.equal(refreshBtnB.classList.contains('tg-ctx-spinning'), false, '切至 conv-b 首屏加载期间按钮不得残留 tg-ctx-spinning');
  assert.equal(refreshBtnB.textContent.includes('扫描中...'), false, '切至 conv-b 首屏加载期间不得显示扫描中...');

  resolveConvARefresh();
  resolveConvBInit();
  await pendingRefresh;
  convHandle.unmount();
});

test('session-context-view: guardContext 冷静渲染与默认静默 + 4处筛选零结果一键清除筛选救援与静态零缺陷', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();

  // 0. 静态扫描零缺陷校验（session-views.css + session-context-view.ts）
  const cssPath = join(ROOT_PATH, 'src/ui/session-views.css');
  const tsPath = join(ROOT_PATH, 'src/ui/session-context-view.ts');
  const cssText = readFileSync(cssPath, 'utf8');
  assertCleanClientText('src/ui/session-views.css', cssText);
  const auditRes = auditFrontendFiles(['src/ui/session-views.css', 'src/ui/session-context-view.ts'], { cwd: ROOT_PATH });
  assert.equal(auditRes.scannedFiles.length, 2, '应成功扫描 2 个前端文件');
  assert.equal(auditRes.findings.length, 0, `静态扫描应为 0 命中，实际: ${formatUiAuditFindings(auditRes)}`);

  // 1. 默认静默（hasAnyActiveSignal=false）不渲染占位卡片
  const { container: silentContainer } = createMockDom();
  const silentHandle = mountSessionContextView(silentContainer, {
    conversationId: 'conv-guard-silent',
    callHost: async (method, params) => {
      if (method !== 'insights.session') return {};
      const fx = buildContextSessionFixture(params.conversationId, 'turn');
      fx.guardContext = {
        onDemandInjections: [],
        nonDefaultOverrides: [],
        escapeHatches: [],
        windDownState: { level: 'none', label: '正常', active: false },
        uiCraftMode: 'default',
        hasAnyActiveSignal: false
      };
      return fx;
    }
  });
  await waitFor(() => silentContainer.querySelector('.tg-ctx-header'));
  assert.equal(silentContainer.querySelector('.tg-ctx-guard-card'), null, '全默认无活跃信号时不得渲染守卫卡片');
  assert.equal(silentContainer.querySelector('.tg-ctx-slot-guard')?.hidden, true);
  silentHandle.unmount();

  // 2. 活跃 guardContext 完整渲染（按需注入通道、非默认覆写、逃生口、soft_freeze 与 hard_wind_down）
  const { container: guardContainer } = createMockDom();
  let useHardWindDown = false;
  const guardHandle = mountSessionContextView(guardContainer, {
    conversationId: 'conv-guard-active',
    callHost: async (method, params) => {
      if (method !== 'insights.session') return {};
      const fx = buildContextSessionFixture(params.conversationId, 'turn');
      fx.guardContext = {
        onDemandInjections: [
          {
            channel: 'swarm_table',
            label: 'Swarm 配表',
            detail: '已注入 Swarm 角色模型配表',
            compactionCount: 1,
            injectedAtMs: Date.UTC(2026, 11, 5, 10, 0, 0)
          },
          {
            channel: 'ui_craft',
            label: 'UI Craft',
            detail: 'Preset: AI工具与控制台 · 信号: 前端意图',
            preset: 'AI工具与控制台',
            signal: 'intent',
            mode: 'audit_only',
            compactionCount: 1,
            injectedAtMs: Date.UTC(2026, 11, 5, 10, 1, 0)
          }
        ],
        nonDefaultOverrides: [
          {
            key: 'liveVerification',
            label: '实机流程验证',
            mode: 'guidance_only',
            detail: '仅规范引导（已关闭 Stop 兜底门禁）'
          },
          {
            key: 'uiCraft',
            label: 'UI Craft',
            mode: 'audit_only',
            detail: '仅保留前端静态扫描'
          }
        ],
        escapeHatches: ['#skip-review', '#continue'],
        windDownState: useHardWindDown
          ? {
              level: 'hard_wind_down',
              label: '低配额强收尾',
              active: true,
              trigger5h: true,
              triggerWeekly: true,
              resetTimeMs: Date.UTC(2026, 11, 5, 15, 0, 0)
            }
          : {
              level: 'soft_freeze',
              label: '低配额只收不发',
              active: true,
              trigger5h: true,
              resetTimeMs: Date.UTC(2026, 11, 5, 13, 0, 0)
            },
        uiCraftMode: 'audit_only',
        activeUiCraftPreset: 'AI工具与控制台',
        hasAnyActiveSignal: true
      };
      return fx;
    }
  });
  await waitFor(() => guardContainer.querySelector('.tg-ctx-guard-card'));
  const softCard = guardContainer.querySelector('.tg-ctx-guard-card');
  assert.ok(softCard);
  assert.equal(guardContainer.querySelector('.tg-ctx-slot-guard')?.hidden, false);
  assert.ok(softCard.classList.contains('is-soft'));
  assert.ok(softCard.textContent.includes('生效守卫与按需注入'));
  assert.ok(softCard.textContent.includes('UI Preset: AI工具与控制台'));
  assert.ok(softCard.querySelector('[data-guard-channel="swarm_table"]'));
  assert.ok(softCard.querySelector('[data-guard-channel="ui_craft"]'));
  assert.ok(softCard.querySelector('[data-guard-override="liveVerification"]'));
  assert.ok(softCard.querySelector('[data-guard-override="uiCraft"]'));
  assert.ok(softCard.querySelector('[data-guard-escape="#skip-review"]'));
  assert.ok(softCard.querySelector('[data-guard-escape="#continue"]'));
  assert.ok(softCard.querySelector('.tg-ctx-guard-winddown.is-warn')?.textContent.includes('低配额只收不发'));

  useHardWindDown = true;
  await guardHandle.refresh({ forceRefresh: true });
  const hardCard = guardContainer.querySelector('.tg-ctx-guard-card');
  assert.ok(hardCard?.classList.contains('is-hard'));
  assert.ok(hardCard.querySelector('.tg-ctx-guard-winddown.is-danger')?.textContent.includes('低配额强收尾'));
  guardHandle.unmount();

  // 3. 原集合本就为空时，仅展示纯空态文案，严禁出现「清除筛选」按钮
  const { container: emptySourceContainer } = createMockDom();
  const emptySourceHandle = mountSessionContextView(emptySourceContainer, {
    conversationId: 'conv-empty-source',
    callHost: async (method, params) => {
      if (method !== 'insights.session') return {};
      const fx = buildContextSessionFixture(params.conversationId, 'turn');
      fx.events = [];
      fx.steps = [];
      fx.fileActivity = [];
      fx.commandActivity = {
        totalCommands: 0,
        errorCount: 0,
        slowCount: 0,
        backgroundCount: 0,
        attention: [],
        programs: [],
        executions: []
      };
      return fx;
    }
  });
  await waitFor(() => emptySourceContainer.querySelector('.tg-ctx-events-card'));
  // 即便点击事件筛选药丸，原集合为空仍不显示重置按钮
  const emptyEvCompPill = emptySourceContainer
    .querySelector('.tg-ctx-events-card')
    ?.querySelectorAll('button.tg-ctx-pill')
    .find((b) => b.textContent.startsWith('压缩'));
  emptyEvCompPill?.click();
  assert.equal(
    emptySourceContainer.querySelectorAll('button[data-action="clear-filter"]').length,
    0,
    '原集合为空时 4 处均不得展示清除筛选按钮'
  );
  emptySourceHandle.unmount();

  // 4. 非空集合下 4 处筛选/搜索零结果：展示「清除筛选」按钮并一键清零恢复视图
  const { container: rescueContainer } = createMockDom();
  const rescueHandle = mountSessionContextView(rescueContainer, {
    conversationId: 'conv-filter-rescue',
    callHost: async (method, params) => {
      if (method !== 'insights.session') return {};
      return buildContextSessionFixture(params.conversationId, 'turn');
    }
  });
  await waitFor(() => rescueContainer.querySelector('.tg-ctx-cmd-card'));

  // 4.1 上下文事件筛选零结果救援
  const eventsCard = () => rescueContainer.querySelector('.tg-ctx-events-card');
  const compPill = eventsCard().querySelectorAll('button.tg-ctx-pill').find((b) => b.textContent.startsWith('压缩'));
  assert.ok(compPill);
  compPill.click();
  assert.ok(eventsCard().textContent.includes('当前筛选条件下无匹配事件'));
  const evResetBtn = eventsCard().querySelector('.tg-ctx-inline-empty')?.querySelector('button[type="button"]');
  assert.ok(evResetBtn && evResetBtn.textContent === '清除筛选');
  evResetBtn.click();
  assert.equal(eventsCard().querySelector('.tg-ctx-inline-empty'), null);
  assert.ok(eventsCard().querySelectorAll('.tg-ctx-event-item').length > 0);

  // 4.2 上下文浏览器筛选 + 搜索零结果救援
  const browserCard = () => rescueContainer.querySelector('.tg-ctx-browser-card');
  const thinkingPill = browserCard().querySelectorAll('button.tg-ctx-pill').find((b) => b.textContent === 'Thinking');
  thinkingPill?.click();
  const browserInput = browserCard().querySelector('input[data-tg-search-key="browser"]');
  assert.ok(browserInput);
  browserInput.value = '__no_matching_step__';
  browserInput.dispatch('input');
  assert.ok(browserCard().textContent.includes('当前筛选或搜索无匹配步骤'));
  const brResetBtn = browserCard().querySelector('.tg-ctx-inline-empty')?.querySelector('button[type="button"]');
  assert.ok(brResetBtn && brResetBtn.textContent === '清除筛选');
  brResetBtn.click();
  assert.equal(browserCard().querySelector('.tg-ctx-inline-empty'), null);
  assert.equal(browserCard().querySelector('input[data-tg-search-key="browser"]').value, '');
  assert.ok(
    browserCard()
      .querySelectorAll('button.tg-ctx-pill')
      .find((b) => b.textContent === '全部')
      ?.classList.contains('is-active')
  );

  // 4.3 文件活动筛选 + 搜索零结果救援
  const filesCard = () => rescueContainer.querySelector('.tg-ctx-files-card');
  const imagesPill = filesCard().querySelectorAll('button.tg-ctx-pill').find((b) => b.textContent === 'Images');
  imagesPill?.click();
  const fileInput = filesCard().querySelector('input[data-tg-search-key="files"]');
  assert.ok(fileInput);
  fileInput.value = '__no_matching_file__';
  fileInput.dispatch('input');
  assert.ok(filesCard().textContent.includes('当前筛选条件下无匹配文件'));
  const fileResetBtn = filesCard().querySelector('.tg-ctx-inline-empty')?.querySelector('button[type="button"]');
  assert.ok(fileResetBtn && fileResetBtn.textContent === '清除筛选');
  fileResetBtn.click();
  assert.equal(filesCard().querySelector('.tg-ctx-inline-empty'), null);
  assert.equal(filesCard().querySelector('input[data-tg-search-key="files"]').value, '');
  assert.equal(filesCard().querySelectorAll('.tg-ctx-file-row').length, 2);

  // 4.4 命令执行程序筛选 + 状态筛选 + 搜索零结果救援
  const cmdCard = () => rescueContainer.querySelector('.tg-ctx-cmd-card');
  const gitProgBtn = cmdCard().querySelectorAll('button.tg-ctx-prog-item').find((b) => b.textContent.includes('git'));
  gitProgBtn?.click();
  const errPill = cmdCard().querySelectorAll('button.tg-ctx-pill').find((b) => b.textContent === '失败');
  errPill?.click();
  const cmdInput = cmdCard().querySelector('input[data-tg-search-key="commands"]');
  assert.ok(cmdInput);
  cmdInput.value = '__no_matching_cmd__';
  cmdInput.dispatch('input');
  assert.ok(cmdCard().textContent.includes('当前筛选条件下无命令执行记录'));
  const cmdResetBtn = cmdCard().querySelector('.tg-ctx-inline-empty')?.querySelector('button[type="button"]');
  assert.ok(cmdResetBtn && cmdResetBtn.textContent === '清除筛选');
  cmdResetBtn.click();
  assert.equal(cmdCard().querySelector('.tg-ctx-inline-empty'), null);
  assert.equal(cmdCard().querySelector('input[data-tg-search-key="commands"]').value, '');
  assert.equal(cmdCard().textContent.includes('程序筛选:'), false, '清除筛选必须同时清除程序选中筛选');
  assert.equal(cmdCard().querySelectorAll('.tg-ctx-cmd-item').length, 2);

  rescueHandle.unmount();
});
