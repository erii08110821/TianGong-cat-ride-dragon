import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { FORK_META, FORK_ORIGIN, FORK_REPOSITORY, UPSTREAM_REPOSITORY_URL } from '../src/core/fork-meta.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { auditFrontendFiles } from '../src/core/ui-static-audit.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { redactDragonText, summarizeCatRideDragonForDiagnostics } from '../src/sidecar/cat-ride-dragon-rpc.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_SUPERVISOR = {
  listAllRunning: () => [],
  hasRunningServers: () => false
};

function parseAttributes(attrText) {
  const attrs = {};
  let hasAny = false;
  const regex = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = regex.exec(attrText)) !== null) {
    const name = match[1];
    if (name.toLowerCase().startsWith('on')) {
      throw new Error(`静态模板严禁包含内联事件属性：${name}`);
    }
    const rawVal = match[2] !== undefined
      ? match[2]
      : (match[3] !== undefined ? match[3] : (match[4] !== undefined ? match[4] : ''));
    attrs[name] = rawVal;
    hasAny = true;
  }
  return hasAny ? attrs : null;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function parseStaticHtmlToAst(fragment) {
  const rootChildren = [];
  const stack = [{ tag: '#root', lowerTag: '#root', children: rootChildren }];
  const len = fragment.length;
  let pos = 0;

  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt === -1) {
      const tail = fragment.slice(pos);
      if (tail && !/^\s+$/.test(tail)) stack[stack.length - 1].children.push(tail.replace(/\s+/g, ' '));
      break;
    }
    if (lt > pos) {
      const chunk = fragment.slice(pos, lt);
      if (chunk && !/^\s+$/.test(chunk)) stack[stack.length - 1].children.push(chunk.replace(/\s+/g, ' '));
    }
    if (fragment.startsWith('<!--', lt)) {
      const end = fragment.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('HTML 注释未闭合');
      pos = end + 3;
      continue;
    }
    let gt = lt + 1;
    let quote = '';
    while (gt < len) {
      const ch = fragment[gt];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    const inner = fragment.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner) continue;
    if (inner.startsWith('/')) {
      stack.pop();
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const cleanInner = selfClosing ? inner.slice(0, -1).trim() : inner;
    const tagMatch = cleanInner.match(/^([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*)$/);
    const tagName = tagMatch[1];
    const lowerTag = tagName.toLowerCase();
    const attrs = parseAttributes(tagMatch[2]);
    const children = [];
    const node = [tagName, attrs];
    stack[stack.length - 1].children.push(node);
    if (!selfClosing && !VOID_TAGS.has(lowerTag)) {
      node[2] = children;
      stack.push({ tag: tagName, lowerTag, children });
    }
  }
  return rootChildren;
}

function findAstNodeById(nodes, targetId) {
  for (const node of nodes || []) {
    if (!Array.isArray(node)) continue;
    if (node[1]?.id === targetId) return node;
    if (Array.isArray(node[2])) {
      const hit = findAstNodeById(node[2], targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function assertSafeText(label, text) {
  const forbiddenApiPattern = new RegExp(
    `\\b(?:${['inner', 'HTML'].join('')}|${['outer', 'HTML'].join('')}|${['insert', 'Adjacent', 'HTML'].join('')})\\b`
  );
  assert.equal(forbiddenApiPattern.test(text), false, `${label} 不得包含受限 DOM 注入 API`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 不得包含 emoji`);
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

function createMockDom() {
  let documentObj = null;
  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.open = false;
      this._textContent = '';
      this.shadowRoot = null;
      this.validity = { badInput: false, rangeUnderflow: false, rangeOverflow: false };
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(' ');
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
    get ownerDocument() { return documentObj; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === documentObj.documentElement || cur === documentObj.body) return true;
        if (cur.tagName === '#SHADOW') { cur = cur.host || null; continue; }
        cur = cur.parentNode || null;
      }
      return false;
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v || '')); }
    get className() { return this.attributes.get('class') || ''; }
    set className(v) { this.attributes.set('class', String(v || '')); }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    get firstChild() { return this.children[0] || null; }
    get options() { return this.children.filter((c) => c.tagName === 'OPTION'); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'type') this.type = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    hasAttribute(k) { return this.attributes.has(k); }
    toggleAttribute(k, force) {
      const has = this.hasAttribute(k);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.setAttribute(k, '');
      else this.removeAttribute(k);
      return next;
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    attachShadow() {
      const sr = new MockNode('#SHADOW');
      sr.host = this;
      sr.activeElement = null;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      this.shadowRoot = sr;
      return sr;
    }
    focus() {
      let targetForScope = this;
      let cur = this;
      while (cur) {
        if (cur.tagName === '#SHADOW') {
          cur.activeElement = targetForScope;
          targetForScope = cur.host || cur;
          cur = cur.host || null;
          continue;
        }
        cur = cur.parentNode || null;
      }
      if (documentObj) documentObj.activeElement = targetForScope;
    }
    scrollIntoView() {}
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || null;
      }
      return false;
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        if (this.options.length === 1 || child.hasAttribute('selected')) {
          this.value = child.value;
        }
      }
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') this.appendChild(documentObj.createTextNode(n));
        else if (n) this.appendChild(n);
      }
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.remove();
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    dispatch(type, eventObj = {}) {
      let defaultPrevented = false;
      const ev = {
        type,
        target: this,
        currentTarget: this,
        button: 0,
        get defaultPrevented() { return defaultPrevented; },
        preventDefault() { defaultPrevented = true; },
        stopPropagation() {},
        ...eventObj
      };
      let cur = this;
      let stopped = false;
      ev.stopPropagation = () => { stopped = true; };
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(type) || []) fn(ev);
        cur = cur.parentNode || null;
      }
      return ev;
    }
    click() { return this.dispatch('click', { button: 0 }); }
    matchesSingle(sel) {
      if (this.nodeType !== 1) return false;
      let rest = sel.trim();
      if (!rest) return false;
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch) {
        if (this.tagName !== tagMatch[1].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith('#')) {
          const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
          if (!m || this.id !== m[1]) return false;
          rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
          const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!m || !this.classList.contains(m[1])) return false;
          rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
          const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
          if (!m) return false;
          if (m[2] === undefined) {
            if (!this.hasAttribute(m[1])) return false;
          } else if (this.getAttribute(m[1]) !== m[2]) {
            return false;
          }
          rest = rest.slice(m[0].length);
        } else {
          return false;
        }
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const found = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSingle(p))) found.push(c);
          walk(c);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const head = new MockNode('head');
  const body = new MockNode('body');
  const documentElement = new MockNode('html');
  documentElement.appendChild(head);
  documentElement.appendChild(body);
  documentObj = {
    hidden: false,
    activeElement: body,
    head,
    body,
    documentElement,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (text) => { const n = new MockNode('#TEXT'); n._textContent = String(text ?? ''); return n; },
    createDocumentFragment: () => new MockNode('#FRAGMENT'),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };
  return {
    MockNode,
    documentObj,
    body,
    MockHTMLInputElement: class { static [Symbol.hasInstance](i) { return Boolean(i && i.tagName === 'INPUT'); } },
    MockHTMLSelectElement: class { static [Symbol.hasInstance](i) { return Boolean(i && i.tagName === 'SELECT'); } },
    MockHTMLDialogElement: class { static [Symbol.hasInstance](i) { return Boolean(i && i.tagName === 'DIALOG'); } },
    windowObj: { innerHeight: 900, setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {}, removeEventListener() {} }
  };
}

test('cat-ride-dragon RPC: doctor 异步非阻塞、单并发互斥、异常释放锁与彻底脱敏', async () => {
  assert.equal(redactDragonText('alice_secret@example.com'), '<REDACTED_EMAIL>');
  assert.equal(redactDragonText('contact u+1@sub.example.co.uk now'), 'contact <REDACTED_EMAIL> now');
  const t0 = performance.now();
  assert.equal(redactDragonText('X'.repeat(100_000)).length, 100_000);
  const redosInput = 'a@' + 'a.'.repeat(20_000);
  assert.equal(typeof redactDragonText(redosInput), 'string');
  assert.ok(performance.now() - t0 < 100, 'redactDragonText 必须为线性时间复杂度（< 100ms）');

  const dir = mkdtempSync(join(tmpdir(), 'tg-crd-rpc-doc-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });

  let resolveProbe;
  let probeCalls = 0;
  let shouldThrow = false;
  const fakeOpenAiKey = ['sk-proj-', '9876543210ABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('');
  const fakeGhToken = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('');

  const bridge = createCdpBridge({
    dataDir,
    supervisor: MOCK_SUPERVISOR,
    appDataDir: join(dir, 'app'),
    pluginRoot: join(dir, 'plugin'),
    portFile: join(dir, 'missing-DevToolsActivePort'),
    runCatRideDragonDoctorAsync: async () => {
      probeCalls += 1;
      if (shouldThrow) {
        throw new Error(`probe failed for C:\\Users\\alice_secret\\bin with Bearer secret_tok_12345678`);
      }
      if (probeCalls === 1) {
        return new Promise((resolvePromise) => {
          resolveProbe = resolvePromise;
        });
      }
      return {
        ok: false,
        node: { ok: true, version: 'v22.14.0' },
        git: { ok: true, version: 'git version 2.48.0' },
        codex: { ok: true, version: 'codex-cli 0.178.0', resolvedPath: 'C:\\Users\\alice_secret\\codex.exe' },
        loggedIn: false,
        loginStatus: 'not_logged_in',
        windowsSandbox: 'elevated',
        proxyMode: 'inherit_system',
        warnings: [`user alice_secret@example.com token ${fakeOpenAiKey}`],
        remediation: [`codex login # bearer ${fakeGhToken}`]
      };
    }
  });

  try {
    // 1. 并发互斥 + 主事件循环不阻塞验证
    let timerTickedWhileProbing = false;
    const tickTimer = setTimeout(() => { timerTickedWhileProbing = true; }, 10);

    const p1 = bridge.dispatchRpc('panel.catRideDragonDoctor', {});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(timerTickedWhileProbing, true, 'Doctor 异步探测期间不得阻塞 Sidecar 主事件循环');

    const busyRes = await bridge.dispatchRpc('panel.catRideDragonDoctor', {});
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.busy, true, '在途探活期间第 2 次请求必须返回 busy: true');
    assert.equal(probeCalls, 1);

    resolveProbe({
      ok: true,
      node: { ok: true, version: 'v22.14.0' },
      git: { ok: true, version: 'git version 2.48.0' },
      codex: { ok: true, version: 'codex-cli 0.178.0' },
      loggedIn: true,
      loginStatus: 'logged_in',
      windowsSandbox: 'unelevated',
      proxyMode: 'inherit_system',
      guidance: []
    });
    const res1 = await p1;
    clearTimeout(tickTimer);
    assert.equal(res1.ok, true);
    assert.equal(res1.loginStatus, 'logged_in');
    assert.equal(res1.codexFound, true);

    // 2. 抛错后 finally 必须释放互斥锁，第 3 次仍可恢复调用并脱敏
    shouldThrow = true;
    await assert.rejects(bridge.dispatchRpc('panel.catRideDragonDoctor', {}), /probe failed/);
    shouldThrow = false;

    const res3 = await bridge.dispatchRpc('panel.catRideDragonDoctor', {});
    assert.equal(res3.ok, false);
    assert.equal(res3.loginStatus, 'not_logged_in');
    const serialized = JSON.stringify(res3);
    for (const secret of ['alice_secret@example.com', 'alice_secret', fakeOpenAiKey, fakeGhToken]) {
      assert.equal(serialized.includes(secret), false, `Doctor 响应不得泄露：${secret}`);
    }
    assert.ok(serialized.includes('<REDACTED_EMAIL>'));
  } finally {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cat-ride-dragon RPC: 子进程 fallback 解析 dist/catdragon-cli.mjs 与非零退出码 JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-crd-subproc-'));
  const dataDir = join(dir, 'data');
  const pluginRoot = join(dir, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(pluginRoot, 'dist'), { recursive: true });

  const fakeCliPath = join(pluginRoot, 'dist', 'catdragon-cli.mjs');
  writeFileSync(
    fakeCliPath,
    [
      'console.log(JSON.stringify({',
      '  ok: false,',
      '  node: { ok: true, version: process.version },',
      '  git: { ok: true, version: "git version 2.47.0" },',
      '  codex: { ok: false, version: "" },',
      '  loginStatus: "not_logged_in",',
      '  windowsSandbox: "",',
      '  proxyMode: "none",',
      '  remediation: ["npm install -g @openai/codex", "email test_owner@example.com"]',
      '}));',
      'process.exit(4);'
    ].join('\n'),
    'utf8'
  );

  const bridge = createCdpBridge({
    dataDir,
    supervisor: MOCK_SUPERVISOR,
    appDataDir: join(dir, 'app'),
    pluginRoot,
    portFile: join(dir, 'missing-DevToolsActivePort')
  });

  try {
    const res = await bridge.dispatchRpc('panel.catRideDragonDoctor', {});
    assert.equal(res.ok, false);
    assert.equal(res.codexFound, false);
    assert.equal(res.loginStatus, 'not_logged_in');
    assert.equal(res.proxyMode, 'none');
    assert.equal(JSON.stringify(res).includes('test_owner@example.com'), false);
    assert.ok(res.guidance.some((g) => g.includes('@openai/codex')));
  } finally {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cat-ride-dragon RPC: runs 过滤、禁止泄露 events.jsonl 与 512 KB 体积封顶', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-crd-runs-'));
  const dataDir = join(dir, 'data');
  const runsRoot = join(dataDir, 'dragon-runs');
  mkdirSync(runsRoot, { recursive: true });

  const hugeRuns = [];
  for (let i = 0; i < 60; i += 1) {
    const runId = `run-${String(i).padStart(3, '0')}`;
    const wsHash = i % 2 === 0 ? 'ws-alpha' : 'ws-beta';
    const runDir = join(runsRoot, wsHash, runId);
    mkdirSync(runDir, { recursive: true });
    // 写入绝不可出现在 RPC 响应中的 events.jsonl 诱饵
    writeFileSync(
      join(runDir, 'round-1-events.jsonl'),
      JSON.stringify({ secretEvent: `RAW_EVENT_LEAK_MARKER_${runId}` }) + '\n',
      'utf8'
    );
    writeFileSync(
      join(runDir, 'events.jsonl'),
      JSON.stringify({ secretEvent: `DIRECT_EVENTS_JSONL_${runId}` }) + '\n',
      'utf8'
    );
    hugeRuns.push({
      runId,
      wsHash,
      workspaceName: i % 2 === 0 ? 'C:\\Users\\bob_secret\\proj-alpha' : 'proj-beta',
      state: i % 3 === 0 ? 'APPROVED' : 'IN_REVIEW',
      currentRound: (i % 3) + 1,
      maxRounds: 3,
      changedFileCount: i + 1,
      durationMs: 1200 + i * 100,
      updatedAt: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
      artifactsDir: join(runDir),
      summary: 'A'.repeat(20000)
    });
  }
  writeFileSync(join(runsRoot, 'index.json'), JSON.stringify({ schemaVersion: 1, runs: hugeRuns }), 'utf8');

  const bridge = createCdpBridge({
    dataDir,
    supervisor: MOCK_SUPERVISOR,
    appDataDir: join(dir, 'app'),
    pluginRoot: join(dir, 'plugin'),
    portFile: join(dir, 'missing-DevToolsActivePort')
  });

  try {
    const defRes = await bridge.dispatchRpc('panel.catRideDragonRuns', {});
    assert.equal(defRes.ok, true);
    assert.equal(defRes.runs.length, 20, '默认最多返回 20 条');
    assert.equal(defRes.totalAll, 60);
    const jsonDef = JSON.stringify(defRes);
    assert.equal(jsonDef.includes('RAW_EVENT_LEAK_MARKER'), false, '绝不可泄露 round-1-events.jsonl');
    assert.equal(jsonDef.includes('DIRECT_EVENTS_JSONL'), false, '绝不可泄露 events.jsonl');
    assert.equal(jsonDef.includes('bob_secret'), false, '工作区展示名不得泄露本机用户名');
    assert.equal(defRes.runs[0].rollbackCommand, `catdragon rollback --run ${defRes.runs[0].runId}`);

    const filteredRes = await bridge.dispatchRpc('panel.catRideDragonRuns', {
      workspaceKey: 'ws-alpha',
      status: 'APPROVED',
      limit: 999
    });
    assert.equal(filteredRes.limit, 50, 'limit 必须被钳位在 1..50');
    assert.ok(filteredRes.runs.every((r) => r.wsHash === 'ws-alpha' && r.status === 'APPROVED'));

    // 极端体积防护：即使传 limit=50 且每条带超长字段，响应严格 <= 512 KB（远低于 8 MB CDP 上限）
    const oversizedIndex = hugeRuns.slice(0, 50).map((r) => ({ ...r, artifactsDir: 'X'.repeat(16000) }));
    writeFileSync(join(runsRoot, 'index.json'), JSON.stringify({ schemaVersion: 1, runs: oversizedIndex }), 'utf8');
    const cappedRes = await bridge.dispatchRpc('panel.catRideDragonRuns', { limit: 50 });
    const byteLen = Buffer.byteLength(JSON.stringify(cappedRes), 'utf8');
    assert.ok(byteLen <= 512 * 1024, `Runs 响应体积 (${byteLen}) 必须 <= 512 KB`);
    assert.equal(cappedRes.truncated, true);
  } finally {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cat-ride-dragon 诊断脱敏、Fork 元数据与设置迁移拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-crd-diag-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });

  const secretKey = ['sk-ant-', 'api03-SECRET1234567890ABCDEFGH'].join('');
  const summary = summarizeCatRideDragonForDiagnostics({
    modules: {
      catRideDragon: {
        enabled: true,
        codexPath: 'D:\\private_owner\\tools\\codex.exe',
        defaultModel: `gpt-5 ${secretKey}`
      }
    }
  });
  assert.equal(summary.codexPath.includes('private_owner'), false, 'summarizeCatRideDragonForDiagnostics 必须脱敏 codexPath');
  assert.equal(summary.codexPath, '<LOCAL_PATH>/codex.exe');
  assert.equal(summary.defaultModel.includes(secretKey), false);

  saveSettings({
    modules: {
      catRideDragon: {
        enabled: true,
        codexPath: 'D:\\private_owner\\tools\\codex.exe',
        defaultModel: 'gpt-5'
      }
    }
  }, { dataDir });

  const bridge = createCdpBridge({
    dataDir,
    supervisor: MOCK_SUPERVISOR,
    appDataDir: join(dir, 'app'),
    pluginRoot: join(dir, 'plugin'),
    portFile: join(dir, 'missing-DevToolsActivePort')
  });

  try {
    const state = await bridge.dispatchRpc('panel.getState', {});
    assert.deepEqual(state.forkMeta, FORK_META);
    assert.equal(state.upstreamRepositoryUrl, UPSTREAM_REPOSITORY_URL);

    // saveSettings / importSettings / resetSettings 均须阻止切回 jlxzl/TianGong
    const savedBack = await bridge.dispatchRpc('panel.saveSettings', {
      patch: { autoUpdate: { repository: 'jlxzl/TianGong', autoInstallOnIdle: true } }
    });
    assert.equal(savedBack.settings.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(savedBack.settings.autoUpdate.autoInstallOnIdle, false);
    assert.equal(savedBack.settings.forkOrigin, FORK_ORIGIN);

    const diag = await bridge.dispatchRpc('panel.exportDiagnostics', {});
    const diagText = readFileSync(diag.filePath, 'utf8');
    assert.equal(diagText.includes('private_owner'), false, '诊断导出不得包含未脱敏 codexPath');
    assert.equal(diagText.includes(secretKey), false);
    assert.equal(diag.diagnostics.modules.catRideDragon.codexPath, '<LOCAL_PATH>/codex.exe');

    const imported = await bridge.dispatchRpc('panel.importSettings', {
      confirmOverwrite: true,
      settings: { schemaVersion: 7, autoUpdate: { repository: 'jlxzl/TianGong', autoInstallOnIdle: true } }
    });
    assert.equal(imported.settings.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(imported.settings.autoUpdate.autoInstallOnIdle, false);

    const resetRes = await bridge.dispatchRpc('panel.resetSettings', {});
    assert.equal(resetRes.settings.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(resetRes.settings.forkOrigin, FORK_ORIGIN);
  } finally {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cat-ride-dragon UI: DOM AST、设置双向读写、Doctor/Runs 四态、Fork 入口与静态扫描零命中', async () => {
  const uiFiles = ['src/ui/index.html', 'src/ui/styles.css', 'src/ui/app.ts', 'src/ui/cat-ride-dragon-settings.ts'];
  for (const rel of uiFiles) {
    const buf = readFileSync(join(ROOT_DIR, rel));
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertSafeText(rel, buf.toString('utf8'));
  }

  const templateHtml = readFileSync(join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  assert.equal(/step="10"|step="5"/.test(templateHtml), false, 'index.html 不得含 step="5" 或 step="10"');

  const auditReport = auditFrontendFiles(uiFiles, { cwd: ROOT_DIR });
  assert.equal(auditReport.summary.total, 0, `ui-audit-cli 必须零命中，实际：${JSON.stringify(auditReport.findings)}`);

  const pkgVersion = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')).version;
  const cssText = readFileSync(join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  const rawLogo = readFileSync(join(ROOT_DIR, 'assets/logo.svg'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor" stroke-width="8">`);
  const bodyHtml = templateHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i)[1]
    .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
    .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => rawLogo);
  const templateAst = parseStaticHtmlToAst(bodyHtml);

  const fsCrd = findAstNodeById(templateAst, 'fs-cat-ride-dragon');
  assert.ok(fsCrd, '缺少 #fs-cat-ride-dragon');
  const sandboxSel = findAstNodeById([fsCrd], 'crd-default-sandbox');
  const sandboxVals = (sandboxSel[2] || []).filter((n) => Array.isArray(n) && n[0] === 'option').map((n) => n[1]?.value);
  assert.deepEqual(sandboxVals, ['workspace-write', 'read-only'], '绝不可在 UI 提供 danger-full-access');
  const workspaceSel = findAstNodeById([fsCrd], 'crd-workspace-mode');
  assert.deepEqual(workspaceSel[2].filter(n => Array.isArray(n) && n[0] === 'option').map(n => n[1].value),
    ['in-place', 'worktree', 'patch-only']);

  // 打包并运行真实 UI 控制器与 app.ts 交互测试
  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongPanelMod',
    target: 'es2022',
    define: { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) },
    write: false,
    minify: false
  });
  const bundleText = built.outputFiles[0].text;
  assertSafeText('app.ts bundle', bundleText);

  const dir = mkdtempSync(join(tmpdir(), 'tg-crd-ui-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  let state = loadSettings({ dataDir });
  const copiedTexts = [];
  const externalUrls = [];

  let runsScenario = 'normal';
  let doctorScenario = 'normal';
  let doctorDelayMs = 20;
  let resolveFirstSlowDoctor = null;
  let customRunsHandler = null;
  const doctorTimeouts = [];

  const dom = createMockDom();
  const hostEl = new dom.MockNode('div');
  dom.body.appendChild(hostEl);
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    navigator: {
      clipboard: {
        writeText: async (text) => { copiedTexts.push(text); }
      }
    },
    HTMLInputElement: dom.MockHTMLInputElement,
    HTMLSelectElement: dom.MockHTMLSelectElement,
    HTMLDialogElement: dom.MockHTMLDialogElement,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleText, sandbox);

  const rpcLog = [];
  const panel = sandbox.TianGongPanelMod.mountTianGongPanel(hostEl, {
    version: pkgVersion,
    templateAst,
    stylesCss: cssText,
    initialTab: 'settings',
    callHost: async (method, params, timeoutMs) => {
      rpcLog.push({ method, params: structuredClone(params || {}), timeoutMs });
      if (method === 'panel.getState') {
        return {
          version: pkgVersion,
          repositoryUrl: FORK_META.repositoryUrl,
          upstreamRepositoryUrl: UPSTREAM_REPOSITORY_URL,
          forkMeta: FORK_META,
          dataDir,
          settings: structuredClone(state),
          quota: { available: false, fiveHour: null, weekly: null },
          events: [],
          routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
          cacheStats: null,
          updateState: { status: 'current', currentVersion: pkgVersion },
          catalog: {
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
            effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
            researchSubagentModels: [{ id: 'flash', label: 'flash' }]
          }
        };
      }
      if (method === 'panel.saveSettings') {
        state = saveSettings(params?.patch || {}, { dataDir });
        return { savedAt: Date.now(), settings: structuredClone(state) };
      }
      if (method === 'panel.openExternalUrl') {
        externalUrls.push(params?.url);
        return { ok: true };
      }
      if (method === 'panel.catRideDragonDoctor') {
        doctorTimeouts.push(timeoutMs);
        if (doctorScenario === 'error') throw new Error('Codex CLI 未响应');
        if (doctorScenario === 'resolved-error') {
          return {
            ok: false,
            checkedAt: '2026-12-18T01:10:00.000Z',
            nodeVersion: 'v22.14.0',
            gitVersion: '',
            codexVersion: '',
            codexFound: false,
            loginStatus: 'unknown',
            windowsSandbox: '',
            proxyMode: 'inherit_system',
            guidance: ['确认本机 Codex CLI 响应正常'],
            error: '环境自检超时（15 秒），请检查本机 Codex CLI 响应或代理设置。'
          };
        }
        if (doctorScenario === 'slow') {
          return new Promise((r) => { resolveFirstSlowDoctor = r; });
        }
        await new Promise((r) => setTimeout(r, doctorDelayMs));
        return {
          ok: true,
          checkedAt: '2026-12-18T01:00:00.000Z',
          nodeVersion: 'v22.14.0',
          gitVersion: 'git version 2.48.0',
          codexVersion: 'codex-cli 0.178.0',
          codexFound: true,
          loginStatus: 'logged_in',
          windowsSandbox: 'elevated',
          proxyMode: 'inherit_system',
          guidance: ['codex login --status']
        };
      }
      if (method === 'panel.catRideDragonRuns') {
        if (typeof customRunsHandler === 'function') {
          return customRunsHandler(params);
        }
        if (runsScenario === 'error') throw new Error('读取索引失败');
        if (runsScenario === 'empty') return { ok: true, runs: [], total: 0, totalAll: 0, limit: 20 };
        if (runsScenario === 'filtered-empty' || params?.status === 'ESCALATED') {
          return { ok: true, runs: [], total: 0, totalAll: 2, limit: 20 };
        }
        return {
          ok: true,
          runs: [
            {
              runId: 'run-ui-001',
              wsHash: 'ws1',
              workspaceName: 'repo-one',
              round: 2,
              maxRounds: 3,
              status: 'IN_REVIEW',
              changedFilesCount: 4,
              durationMs: 4200,
              updatedAt: '2026-12-18T01:00:00.000Z',
              rollbackCommand: 'catdragon rollback --run run-ui-001',
              artifactsDir: '<USER_HOME>/dragon-runs/ws1/run-ui-001'
            }
          ],
          total: 1,
          totalAll: 1,
          limit: 20
        };
      }
      return {};
    }
  });

  try {
    const sr = hostEl.shadowRoot;
    await waitFor(() => rpcLog.some((c) => c.method === 'panel.getState'));
    await new Promise((r) => setTimeout(r, 20));

    // 默认关闭态应给子区挂 .is-disabled-area
    assert.equal(sr.getElementById('cat-ride-dragon-fields-area').classList.contains('is-disabled-area'), true);

    // 切到 Agent 配置页触发 Runs 首次加载
    sr.getElementById('snav-agent').click();
    await waitFor(() => sr.getElementById('crd-runs-tbody').textContent.includes('run-ui-001'));

    // 表格结构与只读复制动作（无破坏性回滚按钮）
    const tbody = sr.getElementById('crd-runs-tbody');
    assert.equal(tbody.querySelectorAll('th').length, 1);
    assert.equal(tbody.querySelector('[data-crd-copy-rollback="run-ui-001"]') !== null, true);
    assert.equal(tbody.querySelector('[data-crd-copy-dir="run-ui-001"]') !== null, true);
    assert.equal(tbody.textContent.includes('执行回滚'), false, 'UI 不得提供无确认一键回滚按钮');

    tbody.querySelector('[data-crd-copy-rollback="run-ui-001"]').click();
    await waitFor(() =>
      copiedTexts.includes('catdragon rollback --run run-ui-001') &&
      sr.getElementById('crd-runs-feedback').textContent.includes('已复制回滚命令')
    );

    tbody.querySelector('[data-crd-copy-dir="run-ui-001"]').click();
    await waitFor(() =>
      copiedTexts.includes('<USER_HOME>/dragon-runs/ws1/run-ui-001') &&
      sr.getElementById('crd-runs-feedback').textContent.includes('已复制目录路径')
    );

    // 筛选零匹配 -> 「清除筛选」救援按钮（且切换筛选不得触发 panel.saveSettings）
    const savesBeforeFilter = rpcLog.filter((c) => c.method === 'panel.saveSettings').length;
    const filterSel = sr.getElementById('crd-runs-status-filter');
    filterSel.value = 'ESCALATED';
    filterSel.dispatch('change');
    await waitFor(() => sr.getElementById('btn-crd-runs-clear-filter') !== null);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      rpcLog.filter((c) => c.method === 'panel.saveSettings').length,
      savesBeforeFilter,
      '切换只读运行记录状态筛选不得冒泡触发 panel.saveSettings'
    );
    sr.getElementById('btn-crd-runs-clear-filter').click();
    await waitFor(() => sr.getElementById('crd-runs-tbody').textContent.includes('run-ui-001'));
    assert.equal(filterSel.value, '');

    // 重叠 refreshRuns() 竞态：旧请求 20ms 返回不得取消新请求的 160ms 加载行，也不得提前解锁按钮
    let resolveSlowRuns2;
    let runsCallIdx = 0;
    customRunsHandler = () => {
      runsCallIdx += 1;
      if (runsCallIdx === 1) {
        return new Promise((r) => setTimeout(() => r({ ok: true, runs: [], total: 0, totalAll: 0, limit: 20 }), 20));
      }
      return new Promise((r) => { resolveSlowRuns2 = r; });
    };
    const runsRefreshBtn = sr.getElementById('btn-crd-runs-refresh');
    runsRefreshBtn.click();
    filterSel.value = 'APPROVED';
    filterSel.dispatch('change');
    assert.equal(runsRefreshBtn.disabled, true);
    assert.equal(runsRefreshBtn.getAttribute('aria-busy'), 'true');
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(runsRefreshBtn.disabled, true, '旧请求先返回不得提前解锁刷新按钮');
    assert.equal(runsRefreshBtn.getAttribute('aria-busy'), 'true');
    await waitFor(() => sr.getElementById('crd-runs-tbody').textContent.includes('正在读取最近运行记录'));
    resolveSlowRuns2({ ok: true, runs: [], total: 0, totalAll: 1, limit: 20 });
    await waitFor(() => runsRefreshBtn.disabled === false);
    assert.equal(runsRefreshBtn.hasAttribute('aria-busy'), false);
    customRunsHandler = null;
    filterSel.value = '';

    // Runs 真全量空态与错误态重试
    runsScenario = 'empty';
    sr.getElementById('btn-crd-runs-refresh').click();
    await waitFor(() => sr.getElementById('crd-runs-tbody').textContent.includes('暂无猫猫骑龙运行记录'));

    runsScenario = 'error';
    sr.getElementById('btn-crd-runs-refresh').click();
    await waitFor(() => sr.getElementById('btn-crd-runs-retry') !== null);

    // Doctor 防闪烁加载（200ms 延迟后出现 loading）+ Normal + 复制指引 + Error 重试
    doctorScenario = 'slow';
    const docBtn = sr.getElementById('btn-crd-doctor');
    docBtn.click();
    assert.equal(docBtn.disabled, true);
    assert.equal(docBtn.getAttribute('aria-busy'), 'true');
    assert.equal(sr.getElementById('crd-doctor-panel').getAttribute('data-state'), 'empty', '160ms 内不得闪烁切换 loading');
    await waitFor(() => sr.getElementById('crd-doctor-panel').getAttribute('data-state') === 'loading');
    resolveFirstSlowDoctor({
      ok: true,
      checkedAt: '2026-12-18T01:05:00.000Z',
      nodeVersion: 'v22.14.0',
      gitVersion: 'git version 2.48.0',
      codexVersion: 'codex-cli 0.178.0',
      codexFound: true,
      loginStatus: 'logged_in',
      windowsSandbox: 'elevated',
      proxyMode: 'inherit_system',
      guidance: ['codex --version']
    });
    await waitFor(() => sr.getElementById('crd-doctor-panel').getAttribute('data-state') === 'normal');
    assert.equal(docBtn.disabled, false);
    assert.match(sr.getElementById('crd-doctor-panel').textContent, /已登录/);

    doctorScenario = 'error';
    docBtn.click();
    await waitFor(() => sr.getElementById('crd-doctor-panel').getAttribute('data-state') === 'error');
    assert.ok(sr.getElementById('btn-crd-doctor-retry'));

    // Sidecar 返回 ok: false + error（即使附带 nodeVersion）也必须进入 UI Error 态并展示超时提示
    doctorScenario = 'resolved-error';
    docBtn.click();
    await waitFor(() =>
      sr.getElementById('crd-doctor-panel').getAttribute('data-state') === 'error' &&
      sr.getElementById('crd-doctor-panel').textContent.includes('环境自检超时')
    );
    assert.ok(sr.getElementById('btn-crd-doctor-retry'));
    assert.ok(doctorTimeouts.every((t) => typeof t === 'number' && t >= 20000), 'Doctor RPC timeoutMs 必须 >= 20000');

    // 设置往返保存 + 恢复本区默认
    const enabledToggle = sr.getElementById('cat-ride-dragon-enabled');
    enabledToggle.checked = true;
    enabledToggle.dispatch('change');
    assert.equal(sr.getElementById('cat-ride-dragon-fields-area').classList.contains('is-disabled-area'), false);

    const globsTa = sr.getElementById('crd-extra-deny-globs');
    globsTa.value = 'secrets/**\n*.local\nsecrets/**';
    globsTa.dispatch('change');

    const workspaceInput = sr.getElementById('crd-workspace-mode');
    const syncInput = sr.getElementById('crd-sync-blueprint');
    assert.equal(syncInput.checked, false);
    syncInput.checked = true;
    syncInput.dispatch('change');
    assert.equal(workspaceInput.value, 'in-place');
    workspaceInput.value = 'worktree';
    workspaceInput.dispatch('change');
    const timeoutInput = sr.getElementById('crd-timeout-sec');
    timeoutInput.value = '1200';
    timeoutInput.dispatch('change');

    await waitFor(() => loadSettings({ dataDir }).modules.catRideDragon.timeoutSec === 1200);
    const savedCrd = loadSettings({ dataDir }).modules.catRideDragon;
    assert.equal(savedCrd.enabled, true);
    assert.equal(savedCrd.defaultWorkspaceMode, 'worktree');
    assert.equal(savedCrd.syncBlueprint, true);
    assert.deepEqual(savedCrd.extraDenyReadGlobs, ['secrets/**', '*.local']);

    sr.getElementById('btn-crd-reset').click();
    await waitFor(() => loadSettings({ dataDir }).modules.catRideDragon.enabled === false);
    assert.equal(loadSettings({ dataDir }).modules.catRideDragon.timeoutSec, 900);
    assert.equal(loadSettings({ dataDir }).modules.catRideDragon.defaultWorkspaceMode, 'in-place');
    assert.equal(loadSettings({ dataDir }).modules.catRideDragon.syncBlueprint, false);

    // 「系统与关于」Fork 基线与只跳 Releases（不改写 repository）
    sr.getElementById('snav-about').click();
    assert.match(sr.getElementById('about-fork-baseline').textContent, /上游基线 v1\.0\.1（jlxzl\/TianGong）/);
    assert.equal(sr.getElementById('about-fork-repo').textContent, FORK_REPOSITORY);
    sr.getElementById('btn-open-upstream-releases').click();
    await waitFor(() => externalUrls.includes(`${UPSTREAM_REPOSITORY_URL}/releases`));
    assert.equal(loadSettings({ dataDir }).autoUpdate.repository, FORK_REPOSITORY, '前往上游 Releases 不得回改更新源');
  } finally {
    panel.unmount();
    rmSync(dir, { recursive: true, force: true });
  }
});
