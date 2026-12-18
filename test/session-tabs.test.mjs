import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { buildInjectionScript } from '../src/sidecar/cdp-bridge.mjs';

const ROOT_DIR = new URL('..', import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT_DIR);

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

async function buildSessionTabsBundleInMemory() {
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.8.0').trim();
  const cssText = readFileSync(new URL('../src/ui/session-views.css', import.meta.url), 'utf8');
  const rawSvg = readFileSync(new URL('../assets/logo.svg', import.meta.url), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor">`);

  const logoAst = ['svg', { viewBox: '0 0 128 128', fill: 'none', stroke: 'currentColor', 'stroke-width': '12' }, []];
  assert.ok(rawSvg.includes('currentColor'));

  const result = await esbuild.build({
    entryPoints: [join(ROOT_PATH, 'src/sidecar/session-tabs.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_LOGO_AST__: JSON.stringify(logoAst),
      __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify(cssText)
    },
    write: false,
    minify: true
  });
  return result.outputFiles[0].text;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function createSessionTabsMockDom({
  pathname = '/c/conv-a',
  title = 'Antigravity',
  workspaceUri = 'file:///D:/Demo%20Workspace',
  withTitlebarAnchor = true,
  withOverviewHost = true,
  overviewInsideHost = true
} = {}) {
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
      this.inert = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.scrollHeight = 400;
      this.scrollTop = 0;
      this.clientHeight = 300;
      this._textContent = '';
      this.shadowRoot = null;
      this.activeElement = null;
      this.focusCalls = 0;
      this.ownerDocument = null;
      this.dataset = new Proxy({}, {
        get: (_t, prop) => {
          const key = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return this.attributes.get(key);
        },
        set: (_t, prop, val) => {
          const key = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          this.attributes.set(key, String(val));
          return true;
        }
      });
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
    get childNodes() {
      return this.children;
    }
    get id() {
      return this.attributes.get('id') || '';
    }
    set id(v) {
      this.attributes.set('id', String(v || ''));
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return null;
      for (let i = idx + 1; i < this.parentNode.children.length; i += 1) {
        if (this.parentNode.children[i]?.nodeType === 1) return this.parentNode.children[i];
      }
      return null;
    }
    get lastChild() {
      return this.children[this.children.length - 1] || null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === documentElement) return true;
        cur = cur.parentNode || cur.host || null;
      }
      return false;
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
    get firstChild() {
      return this.children[0] || null;
    }
    get firstElementChild() {
      return this.children.find((c) => c.nodeType === 1) || null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'type') this.type = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'placeholder') this.placeholder = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'inert') this.inert = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
      if (k === 'inert') this.inert = false;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    toggleAttribute(k, force) {
      const has = this.attributes.has(k);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.setAttribute(k, '');
      else this.removeAttribute(k);
      return next;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    attachShadow() {
      const sr = new MockNode('#SHADOW');
      sr.host = this;
      sr.ownerDocument = documentObj;
      sr.activeElement = null;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      this.shadowRoot = sr;
      return sr;
    }
    focus() {
      if (!this.isConnected || this.disabled) return;
      let cur = this;
      while (cur) {
        if (cur.hidden || cur.inert || cur.style?.display === 'none' || cur.style?.visibility === 'hidden') {
          return;
        }
        if (cur !== this && cur.tagName === 'FIELDSET' && cur.disabled) {
          return;
        }
        cur = cur.parentNode || cur.host || null;
      }
      this.focusCalls += 1;
      if (!documentObj) return;
      let prev = documentObj._activeElement || null;
      const seen = new Set();
      while (prev && prev.shadowRoot && !seen.has(prev)) {
        seen.add(prev);
        const sr = prev.shadowRoot;
        prev = sr.activeElement || null;
        sr.activeElement = null;
      }
      let node = this;
      while (node) {
        let root = node;
        while (root && root.parentNode) {
          root = root.parentNode;
        }
        if (root && root.tagName === '#SHADOW' && root.host) {
          root.activeElement = node;
          node = root.host;
          continue;
        }
        documentObj._activeElement = node;
        break;
      }
    }
    blur() {
      if (!documentObj) return;
      let root = this;
      while (root && root.parentNode) {
        root = root.parentNode;
      }
      if (root && root.tagName === '#SHADOW' && root.activeElement === this) {
        root.activeElement = null;
      }
      if (documentObj._activeElement === this) {
        documentObj._activeElement = body;
      }
    }
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return this._rect || { left: 248, top: 44, right: 1200, bottom: 800, width: 952, height: 756 };
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || null;
      }
      return false;
    }
    closest(sel) {
      const parts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && parts.some((p) => cur.matchesSelector(p))) return cur;
        cur = cur.parentNode || null;
      }
      return null;
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      const parts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((p) => this.matchesSelector(p));
    }
    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        const moved = [...child.children];
        child.children = [];
        for (const c of moved) this.appendChild(c);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      child.ownerDocument = documentObj;
      this.children.push(child);
      return child;
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.remove();
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      child.ownerDocument = documentObj;
      this.children.splice(idx, 0, child);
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
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) {
        fn({ target: this, button: 0, preventDefault() {}, stopPropagation() {} });
      }
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      const s = sel.trim();
      if (s.startsWith('#')) return this.getAttribute('id') === s.slice(1);
      if (/^\.[a-zA-Z0-9_-]+$/.test(s)) return this.classList.contains(s.slice(1));
      const tagMatch = s.match(/^([a-zA-Z0-9_-]*)/);
      const tag = tagMatch ? tagMatch[1] : '';
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      let rest = s.slice(tag.length);
      if (!rest) return Boolean(tag);
      while (rest.length > 0) {
        if (rest.startsWith('.')) {
          const cm = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!cm || !this.classList.contains(cm[1])) return false;
          rest = rest.slice(cm[0].length);
          continue;
        }
        const am = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\^=|\*=|=)"([^"]*)")?\]/);
        if (!am) return false;
        const [, attr, op, val] = am;
        if (!op) {
          if (!this.hasAttribute(attr)) return false;
        } else {
          const actual = this.getAttribute(attr);
          if (actual === null) return false;
          if (op === '=' && actual !== val) return false;
          if (op === '^=' && !actual.startsWith(val)) return false;
          if (op === '*=' && !actual.includes(val)) return false;
        }
        rest = rest.slice(am[0].length);
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const found = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSelector(p))) {
            found.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const head = new MockNode('head');
  const body = new MockNode('body');
  const documentElement = new MockNode('html');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const rootEl = new MockNode('div');
  rootEl.setAttribute('id', 'root');

  const sidebarNav = new MockNode('nav');
  sidebarNav.setAttribute('data-testid', 'sidebar-navigation-items');
  sidebarNav._rect = { left: 0, top: 0, right: 248, bottom: 800, width: 248, height: 800 };
  const customizationsLink = new MockNode('a');
  customizationsLink.setAttribute('href', '/customizations');
  customizationsLink.textContent = '自定义';
  sidebarNav.appendChild(customizationsLink);
  rootEl.appendChild(sidebarNav);

  let titlebarContainer = null;
  let titlebarMoreBtn = null;
  if (withTitlebarAnchor) {
    titlebarContainer = new MockNode('div');
    titlebarContainer.setAttribute('data-testid', 'titlebar-actions');
    titlebarContainer._rect = { left: 260, top: 0, right: 1200, bottom: 40, width: 940, height: 40 };
    titlebarMoreBtn = new MockNode('button');
    titlebarMoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    titlebarMoreBtn._rect = { left: 1120, top: 6, right: 1152, bottom: 34, width: 32, height: 28 };
    titlebarMoreBtn.textContent = '更多';
    titlebarContainer.appendChild(titlebarMoreBtn);
    rootEl.appendChild(titlebarContainer);
  }

  const overviewPanel = new MockNode('div');
  overviewPanel.setAttribute('data-testid', 'overview-panel');
  overviewPanel._rect = { left: 960, top: 40, right: 1280, bottom: 800, width: 320, height: 760 };
  const otherPluginSection = new MockNode('section');
  otherPluginSection.setAttribute('data-existing-sibling', 'keep-me');
  otherPluginSection.textContent = '其他区块';
  overviewPanel.appendChild(otherPluginSection);

  const chatPane = new MockNode('div');
  chatPane.setAttribute('data-testid', 'chat-main-pane');
  chatPane._rect = { left: 248, top: 40, right: 960, bottom: 800, width: 712, height: 760 };
  const messageList = new MockNode('div');
  messageList.setAttribute('data-testid', 'message-list');
  messageList.scrollTop = 432;
  const msg1 = new MockNode('div');
  msg1.setAttribute('data-testid', 'user-input-step');
  msg1.textContent = '第一条用户消息';
  const msg2 = new MockNode('div');
  msg2.setAttribute('data-testid', 'agent-response');
  msg2.textContent = '正在流式输出的模型回复';
  messageList.appendChild(msg1);
  messageList.appendChild(msg2);
  const composer = new MockNode('textarea');
  composer.setAttribute('aria-label', 'Message input');
  composer.value = '未发送草稿内容';
  chatPane.appendChild(messageList);
  chatPane.appendChild(composer);

  let overviewPanelHost = null;
  if (withOverviewHost) {
    overviewPanelHost = new MockNode('div');
    overviewPanelHost.setAttribute('data-testid', 'overview-panel-host');
    overviewPanelHost._rect = { left: 248, top: 40, right: 1280, bottom: 800, width: 1032, height: 760 };
    overviewPanelHost.appendChild(chatPane);
    if (overviewInsideHost) {
      overviewPanelHost.appendChild(overviewPanel);
    } else {
      rootEl.appendChild(overviewPanel);
    }
    rootEl.appendChild(overviewPanelHost);
  } else {
    rootEl.appendChild(chatPane);
    rootEl.appendChild(overviewPanel);
  }

  body.appendChild(rootEl);

  const convId = pathname.replace(/^\/c\//, '');
  let summariesState = {
    [convId]: {
      title: '测试主会话',
      status: 1,
      stepCount: 8,
      trajectoryMetadata: {
        workspaces: workspaceUri ? [{ workspaceFolderAbsoluteUri: workspaceUri }] : []
      }
    }
  };
  const subscribers = new Set();
  const mockStore = {
    getState: () => ({
      trajectorySummaries: {
        summaries: summariesState
      }
    }),
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    }
  };

  const navigated = [];
  const mockRouter = {
    routesById: {},
    buildRouteTree() {},
    navigate(opts) {
      navigated.push(opts);
      locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };

  // 构建标准 React tag===10 Context Provider Fiber 链
  const routerFiber = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };
  const storeFiber = {
    tag: 10,
    memoizedProps: { value: { store: mockStore } },
    return: routerFiber
  };
  const leafFiber = {
    tag: 5,
    memoizedProps: {},
    return: storeFiber
  };
  composer.__reactFiber$test = leafFiber;
  customizationsLink.__reactFiber$test = leafFiber;
  rootEl.__reactFiber$test = leafFiber;

  const storage = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const clipboardWrites = [];
  const locationObj = { pathname };
  const origPushState = (_s, _t, url) => {
    if (typeof url === 'string' && url) locationObj.pathname = url;
  };
  const origReplaceState = (_s, _t, url) => {
    if (typeof url === 'string' && url) locationObj.pathname = url;
  };

  documentObj = {
    title,
    hidden: false,
    head,
    body,
    documentElement,
    _activeElement: body,
    get activeElement() {
      if (
        this._activeElement &&
        this._activeElement !== body &&
        this._activeElement !== documentElement &&
        !this._activeElement.isConnected
      ) {
        this._activeElement = body;
      }
      return this._activeElement;
    },
    set activeElement(v) {
      this._activeElement = v;
    },
    createElement: (tag) => {
      const n = new MockNode(tag);
      n.ownerDocument = documentObj;
      return n;
    },
    createElementNS: (_ns, tag) => {
      const n = new MockNode(tag);
      n.ownerDocument = documentObj;
      return n;
    },
    createTextNode: (text) => {
      const n = new MockNode('#TEXT');
      n._textContent = String(text ?? '');
      n.ownerDocument = documentObj;
      return n;
    },
    createDocumentFragment: () => new MockNode('#FRAGMENT'),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    }
  };

  for (const node of [
    documentElement,
    head,
    body,
    rootEl,
    sidebarNav,
    customizationsLink,
    titlebarContainer,
    titlebarMoreBtn,
    overviewPanel,
    otherPluginSection,
    chatPane,
    messageList,
    msg1,
    msg2,
    composer,
    overviewPanelHost
  ]) {
    if (node) node.ownerDocument = documentObj;
  }

  const historyObj = {
    pushState: origPushState,
    replaceState: origReplaceState
  };

  let prefersDark = false;
  const mediaListeners = new Set();
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (query) => ({
      matches: query.includes('dark') ? prefersDark : false,
      addEventListener: (_type, fn) => { mediaListeners.add(fn); },
      removeEventListener: (_type, fn) => { mediaListeners.delete(fn); }
    }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    }
  };

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  return {
    documentObj,
    documentElement,
    windowObj,
    historyObj,
    locationObj,
    head,
    body,
    rootEl,
    titlebarContainer,
    titlebarMoreBtn,
    overviewPanelHost,
    overviewPanel,
    otherPluginSection,
    chatPane,
    messageList,
    msg1,
    msg2,
    composer,
    navigated,
    clipboardWrites,
    subscribers,
    winListeners,
    docListeners,
    observers,
    mediaListeners,
    setPrefersDark: (next) => {
      prefersDark = Boolean(next);
      for (const fn of [...mediaListeners]) fn({ matches: prefersDark });
    },
    clearHostRouter: () => {
      storeFiber.return = null;
    },
    navigatorObj: {
      clipboard: {
        writeText: (text) => {
          clipboardWrites.push(text);
          return Promise.resolve();
        }
      }
    },
    localStorageObj: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    MutationObserver: MockMutationObserver,
    setSummaries: (next) => {
      summariesState = next;
      for (const fn of [...subscribers]) fn();
    },
    triggerMutations: (records) => {
      for (const obs of observers) {
        if (!obs.disconnected) obs.cb(records);
      }
    }
  };
}

function createMockSessionResponse(conversationId) {
  return {
    schemaVersion: 1,
    found: true,
    meta: {
      conversationId,
      title: '上下文洞察会话',
      workspaceName: 'Demo Workspace',
      workspacePath: 'D:/Demo Workspace',
      workspaceUris: ['file:///D:/Demo%20Workspace'],
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      status: 'CASCADE_RUN_STATUS_IDLE',
      isRunning: false,
      isChild: false,
      agentName: '',
      parentConversationId: '',
      createdAtMs: 1700000000000,
      lastActiveMs: 1700000120000,
      childCount: 2
    },
    stats: {
      turnsCount: 2,
      generationsCount: 2,
      stepsCount: 4,
      estimatedCostUsd: 0.042,
      costBreakdown: { inputUsd: 0.01, cacheUsd: 0.012, outputUsd: 0.02, totalUsd: 0.042 },
      totalInputTokens: 84000,
      uncachedInputTokens: 14000,
      cacheReadTokens: 70000,
      outputTokens: 3200,
      thinkingTokens: 1200,
      answerTokens: 2000,
      cacheHitRatePct: 83.3,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.015,
      totalDurationMs: 12000,
      modelDurationMs: 8000,
      toolDurationMs: 4000,
      avgTtftMs: 520,
      avgStreamingMs: 3480
    },
    composition: {
      authoritativeUsedTokens: 42000,
      contextMaxTokens: 100000,
      fillPct: 42.0,
      staticPrefixTotalTokens: 12000,
      localPrefixTokens: 3000,
      hostPrefixTokens: 9000,
      segments: [
        { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', tokens: 3000, sharePct: 3.0, estimated: true },
        { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', tokens: 9000, sharePct: 9.0, estimated: true },
        { key: 'user', label: '用户消息', tone: 'blue', tokens: 5000, sharePct: 5.0, estimated: true },
        { key: 'answer', label: '助手回答', tone: 'emerald', tokens: 25000, sharePct: 25.0, estimated: true },
        { key: 'free', label: '剩余窗口', tone: 'muted', tokens: 58000, sharePct: 58.0, estimated: false }
      ],
      localPrefixFiles: [],
      nativeBreakdown: []
    },
    timeline: [
      {
        index: 0,
        turnIndex: 0,
        generationIdx: 1,
        stepIndex: 1,
        stepIndices: [0, 1],
        tsMs: 1700000010000,
        model: 'gemini-4-neon-xhigh',
        modelLabel: 'Gemini 4 Neon',
        totalCtxTokens: 42000,
        deltaCtxTokens: 42000,
        inputTokens: 42000,
        cacheReadTokens: 0,
        outputTokens: 1600,
        thinkingTokens: 600,
        answerTokens: 1000,
        cacheHitRatePct: 0,
        estimatedCostUsd: 0.02,
        ttftMs: 500,
        streamingMs: 3200,
        retries: 0,
        byCategory: { user: 5000, answer: 25000 },
        deltaByCategory: { user: 5000, answer: 25000 },
        summaryLines: ['User: 请分析上下文构成', 'In: 42k', 'Response: 已分析完成'],
        events: []
      }
    ],
    events: [
      {
        id: 'evt-drop-1',
        type: 'cache_drop',
        label: '缓存重建',
        tsMs: 1700000020000,
        stepIndex: 2,
        generationIdx: 2,
        turnIndex: 1,
        severity: 'warn',
        summary: '规则文件变更导致缓存失效',
        cause: 'prefix_rule_changed'
      }
    ],
    steps: [
      {
        stepIndex: 0,
        turnIndex: 0,
        generationIdx: null,
        stepType: 'USER_INPUT',
        category: 'user',
        status: 'DONE',
        tsMs: 1700000005000,
        durationMs: null,
        role: 'user',
        title: '用户提问',
        preview: '请分析上下文构成',
        estimatedTokens: 120,
        deltaTokens: 120,
        thinkingTokens: 0,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      }
    ],
    fileActivity: [],
    commandActivity: { totalCommands: 0, errorCount: 0, programs: [], executions: [] },
    available: { hasDb: true, hasTranscript: true, hasFullTranscript: false }
  };
}

function runSandbox(dom, bundle, rpcHandler, extraSandbox = {}) {
  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: dom.navigatorObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    ...extraSandbox,
    __tiangongHost: (raw) => {
      const msg = JSON.parse(raw);
      hostCalls.push(msg);
      if (typeof rpcHandler === 'function') {
        void Promise.resolve(rpcHandler(msg)).then((result) => {
          if (result !== undefined) {
            sandbox.__tiangongReceive?.({
              type: 'response',
              id: msg.id,
              ok: true,
              result
            });
          }
        }).catch((err) => {
          sandbox.__tiangongReceive?.({
            type: 'response',
            id: msg.id,
            ok: false,
            error: String(err?.message || err)
          });
        });
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildInjectionScript('0.8.0-test', undefined, '', bundle), sandbox);
  return { sandbox, hostCalls };
}

test('静态安全门禁：session-tabs.js / session-context-view.ts / session-fleet-view.ts / session-views.css 无 BOM、零禁用 API、零 emoji 且类名以 .tg-ctx- 开头', async () => {
  for (const rel of [
    '../src/sidecar/session-tabs.js',
    '../src/ui/session-context-view.ts',
    '../src/ui/session-fleet-view.ts',
    '../src/ui/session-views.css'
  ]) {
    const rawBuf = readFileSync(new URL(rel, import.meta.url));
    assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, `${rel} 不得含 UTF-8 BOM`);
    const src = rawBuf.toString('utf8');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `${rel} 禁止 HTML 注入 API`);
    assert.equal(src.includes('agy-powertools'), false, `${rel} 禁止引用外部插件符号`);
    assert.equal(src.includes('/main.js'), false, `${rel} 禁止包含脚本抓取路径`);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `${rel} 禁止包含 emoji`);
  }

  const tabsSrc = readFileSync(new URL('../src/sidecar/session-tabs.js', import.meta.url), 'utf8');
  const styleMatch = tabsSrc.match(/const TABBAR_STYLE_CSS = `([\s\S]*?)`;/);
  assert.ok(styleMatch, 'session-tabs.js 应定义 TABBAR_STYLE_CSS');
  const classTokens = styleMatch[1].match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || [];
  assert.ok(classTokens.length >= 10, 'TABBAR_STYLE_CSS 应定义足够数量的 .tg-ctx- 类名');
  for (const cls of classTokens) {
    assert.ok(cls.startsWith('.tg-ctx-'), `宿主轻 DOM 样式类名必须以 .tg-ctx- 开头，发现非法类名：${cls}`);
  }

  const viewsCss = readFileSync(new URL('../src/ui/session-views.css', import.meta.url), 'utf8');
  const sec6Marker = '6. 轻量 Overview 上下文卡、聊天 Jump 按钮、输入框触发器与居中 ContextModal 样式';
  const sec6Idx = viewsCss.indexOf(sec6Marker);
  assert.ok(sec6Idx > 0, 'session-views.css 末尾必须包含第 6 节 Phase 4 追加样式');
  const sec6Css = viewsCss.slice(sec6Idx).replace(/\/\*[\s\S]*?\*\//g, '');
  const sec6SelectorBlocks = [...sec6Css.matchAll(/([^{}@]+)\{/g)].map((m) => m[1]);
  const sec6Classes = new Set();
  for (const sel of sec6SelectorBlocks) {
    for (const match of sel.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
      sec6Classes.add(match[1]);
    }
  }
  assert.ok(sec6Classes.size >= 25, 'session-views.css 第 6 节应包含完整 Phase 4 样式类名');
  for (const cls of sec6Classes) {
    assert.ok(cls.startsWith('tg-ctx-'), `session-views.css 第 6 节新增类名必须以 tg-ctx- 开头，发现：${cls}`);
  }
  assert.match(
    sec6Css,
    /:host\(\[data-tiangong-root="session-ctx-modal"\]\)\s*\{[^}]*background:\s*transparent\b/,
    'session-views.css 第 6 节必须为 session-ctx-modal 宿主声明透明背景'
  );
  assert.match(
    tabsSrc,
    /:host\(\[data-tiangong-root="session-ctx-modal"\]\)\s*,\s*:host\(\[data-tiangong-root="session-ctx-modal"\]\[data-theme="dark"\]\)\s*\{[^}]*background:\s*transparent\b/,
    'session-tabs.js FALLBACK_SHADOW_CSS 必须为 session-ctx-modal 双主题宿主声明透明背景'
  );
  assert.match(
    styleMatch[1],
    /\.tg-ctx-ovcard-quick-btn:focus-visible[\s\S]*outline:/,
    'TABBAR_STYLE_CSS 必须为交互按钮提供 :focus-visible 焦点环'
  );
  assert.match(
    tabsSrc,
    /\.tg-views-main\s*\{[^}]*overscroll-behavior:\s*contain;/,
    'session-tabs.js FALLBACK_SHADOW_CSS .tg-views-main 必须包含 overscroll-behavior: contain'
  );
  assert.match(
    tabsSrc,
    /\.tg-drawer-body\s*\{[^}]*overscroll-behavior:\s*contain;/,
    'session-tabs.js FALLBACK_SHADOW_CSS .tg-drawer-body 必须包含 overscroll-behavior: contain'
  );
  assert.match(
    styleMatch[1],
    /@media\s*\(\s*max-width:\s*640px\s*\)\s*\{[\s\S]*?\.tg-ctx-tabbar\s*\{[\s\S]*?\.tg-ctx-tab-btn\s*\{[\s\S]*?\.tg-ctx-tab-icon\s*\{[^}]*display:\s*none;[\s\S]*?\.tg-ctx-badge\s*\{/,
    'TABBAR_STYLE_CSS 必须在 @media (max-width: 640px) 中提供窄屏紧凑自适应规则'
  );

  const buildSrc = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  assert.ok(buildSrc.includes('__TIANGONG_SESSION_VIEWS_CSS__'), 'scripts/build.mjs 必须注入 __TIANGONG_SESSION_VIEWS_CSS__');

  const bundled = await buildSessionTabsBundleInMemory();
  assert.ok(bundled.includes('currentColor'), 'session-tabs 产物必须保留 currentColor');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(bundled), false);
  assert.equal(bundled.includes('agy-powertools'), false);
  assert.equal(bundled.includes('/main.js'), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(bundled)), false);
  assert.doesNotThrow(() => new vm.Script(buildInjectionScript('0.8.0-gate', undefined, '', bundled)));

  if (existsSync(new URL('../dist/session-tabs.js', import.meta.url))) {
    const distSrc = readFileSync(new URL('../dist/session-tabs.js', import.meta.url), 'utf8');
    assert.doesNotThrow(() => new vm.Script(distSrc));
  }
});

test('顶栏三 Tab 挂载、零破坏 Shadow DOM 覆层切换、主题同步与切回对话保留聊天节点', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a', withTitlebarAnchor: true, withOverviewHost: true });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') {
      return {
        schemaVersion: 1,
        found: true,
        anchorConversationId: msg.params.conversationId,
        rootConversationId: msg.params.conversationId,
        hasSwarmPlan: false,
        swarmPlanPath: '',
        summary: { totalMembers: 3, runningCount: 1, idleCount: 2, killedCount: 0, totalTokens: 12000, totalCostUsd: 0.05, avgCacheHitRatePct: 80 },
        members: [
          { conversationId: 'conv-a', parentConversationId: '', agentName: '', displayName: '主会话', title: '主会话', kind: 'root', depth: 0, isSelf: true, isRoot: true, status: 'IDLE', isRunning: false, killed: false, model: 'm', modelLabel: 'Neon', stepsCount: 4, turnsCount: 2, ctxTokens: 42000, contextMaxTokens: 100000, contextFillPct: 42, cacheHitRatePct: 80, estimatedCostUsd: 0.04, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 },
          { conversationId: 'conv-child-1', parentConversationId: 'conv-a', agentName: 'worker-1', displayName: 'worker-1', title: 'worker-1', kind: 'swarm_worker', depth: 1, isSelf: false, isRoot: false, status: 'RUNNING', isRunning: true, killed: false, model: 'm', modelLabel: 'Hydrogen', stepsCount: 2, turnsCount: 1, ctxTokens: 8000, contextMaxTokens: 100000, contextFillPct: 8, cacheHitRatePct: 75, estimatedCostUsd: 0.01, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 }
        ],
        edges: [],
        tasks: [],
        swimlanes: [],
        messages: []
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.ok(ctrl && ctrl.active);
    assert.equal(ctrl.getMode(), 'titlebar');
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(ctrl.getCurrentConversationId(), 'conv-a');

    const tabbar = dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]');
    assert.ok(tabbar, '应在 titlebar-more-actions 左侧挂载胶囊 Tab 栏');
    assert.equal(dom.titlebarContainer.children[0], tabbar);
    assert.equal(dom.titlebarContainer.children[1], dom.titlebarMoreBtn);
    assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="session-tabs"]').length, 1);

    const ctxBtn = tabbar.querySelector('[data-tg-tab="context"]');
    const fleetBtn = tabbar.querySelector('[data-tg-tab="fleet"]');
    const chatBtn = tabbar.querySelector('[data-tg-tab="chat"]');
    assert.ok(chatBtn && ctxBtn && fleetBtn);
    assert.equal(chatBtn.getAttribute('aria-selected'), 'true');

    // 记录原生 React 聊天节点引用
    const initialChatChildren = [...dom.chatPane.children];

    // 切到「上下文」Tab
    ctxBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
    await waitFor(() => ctxBtn.textContent.includes('42%'));

    assert.equal(ctrl.getActiveTab(), 'context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay, 'Shadow DOM 覆层应挂载在 chatPane 内');
    assert.equal(overlay.style.display, 'flex');
    assert.ok(overlay.shadowRoot, '覆层必须封装在 open ShadowRoot 内部');
    assert.equal(overlay.getAttribute('data-theme'), 'light');
    assert.equal(dom.overviewPanel.contains(overlay), false, '覆层严禁覆盖右侧 overview-panel');

    // 验证警告小点、主题切换与无关 DOM 变动零重插抖动
    const warnDot = ctxBtn.querySelector('.tg-ctx-dot-warn');
    assert.equal(warnDot.hidden, false);
    dom.documentElement.classList.add('dark');
    dom.triggerMutations([{ target: dom.documentElement }]);
    assert.equal(overlay.getAttribute('data-theme'), 'dark');
    dom.documentElement.classList.remove('dark');
    dom.triggerMutations([{ target: dom.documentElement }]);
    assert.equal(overlay.getAttribute('data-theme'), 'light');
    dom.setPrefersDark(true);
    assert.equal(overlay.getAttribute('data-theme'), 'dark');
    dom.setPrefersDark(false);
    dom.triggerMutations([{ target: dom.otherPluginSection }]);
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), tabbar, '无关 DOM 变动不得重建顶栏胶囊');

    // 铁律：原生 React 聊天节点零移除、零移动、零改写
    assert.equal(dom.chatPane.children[0], initialChatChildren[0]);
    assert.equal(dom.chatPane.children[1], initialChatChildren[1]);
    assert.equal(dom.messageList.children[0], dom.msg1);
    assert.equal(dom.messageList.children[1], dom.msg2);
    assert.equal(dom.msg1.style.display, undefined);
    assert.equal(dom.composer.value, '未发送草稿内容');
    assert.equal(dom.messageList.scrollTop, 432);

    // 切到「编队」Tab
    fleetBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.fleet'));
    await waitFor(() => fleetBtn.textContent.includes('编队 3'));
    assert.equal(ctrl.getActiveTab(), 'fleet');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    assert.equal(fleetPane.hidden, false);
    assert.ok(fleetPane.textContent.includes('worker-1'));

    // 切回「对话」Tab：仅隐藏覆层，聊天节点 100% 原样保留
    chatBtn.click();
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(overlay.style.display, 'none');
    assert.equal(dom.chatPane.children[0], dom.messageList);
    assert.equal(dom.chatPane.children[1], dom.composer);
    assert.equal(dom.composer.value, '未发送草稿内容');
    assert.equal(dom.messageList.scrollTop, 432);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('切会话自动复位、非会话页自动隐藏卸载、以及 settings 配置实时响应', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a' });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-a'));
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.equal(overlay.style.display, 'flex');

    // 切换会话 /c/conv-a -> /c/conv-b 应自动复位回 chat 并隐藏覆层
    dom.historyObj.pushState({}, '', '/c/conv-b');
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-b');
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(overlay.style.display, 'none');

    // 导航到非会话页 /tiangong 应自动卸载顶栏 Tab 与覆层
    dom.historyObj.pushState({}, '', '/tiangong');
    await waitFor(() => ctrl.getCurrentConversationId() === '');
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);

    // 回到 /c/conv-c 应自动重新挂载
    dom.historyObj.pushState({}, '', '/c/conv-c');
    await waitFor(() => dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]') !== null);

    // 关闭 resetTabOnConversationChange 且设为 when-children（单会话无子代理应隐藏编队按钮）
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          resetTabOnConversationChange: false,
          fleetTabVisibility: 'when-children'
        }
      }
    });
    const fleetBtn = dom.titlebarContainer.querySelector('[data-tg-tab="fleet"]');
    assert.equal(fleetBtn.hidden, true);

    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-c'));
    dom.historyObj.pushState({}, '', '/c/conv-d');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-d'));
    assert.equal(ctrl.getActiveTab(), 'context', '关闭自动复位后切会话应保持在 context Tab');

    // sessionTabsEnabled: false 时卸载 Tab 与覆层，同时保留 __tiangongNative 通道运行
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: false
        }
      }
    });
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);
    assert.equal(sandbox.__tiangongNative.active, true);

    // 恢复 sessionTabsEnabled 后，关闭全局总开关 globalEnabled: false 应卸载顶栏与覆层，重新开启后自动恢复
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));

    ctrl.setActiveTab('context');
    assert.ok(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: false,
        globalEnabled: false,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('缺失顶栏锚点与宿主容器时 Fail-Open 降级挂载至 overview-panel 顶部与固定覆层，且支持备用锚点回退', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-fallback',
    withTitlebarAnchor: false,
    withOverviewHost: false
  });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.equal(ctrl.getMode(), 'overview-fallback');
    const fallbackBar = dom.overviewPanel.querySelector('[data-tiangong-root="session-tabs-fallback"]');
    assert.ok(fallbackBar, '缺失顶栏锚点时应降级挂载至 overview-panel 顶部');
    assert.equal(dom.overviewPanel.children[0], fallbackBar);
    assert.equal(dom.overviewPanel.children[1], dom.otherPluginSection);

    ctrl.setActiveTab('context');
    const fixedOverlay = dom.body.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(fixedOverlay, '缺失 overview-panel-host 时覆层应降级挂至 body 固定定位容器');
    assert.equal(fixedOverlay.classList.contains('tg-ctx-overlay-fixed'), true);
    assert.equal(fixedOverlay.style.left, '248px');
    assert.equal(fixedOverlay.style.right, '320px');

    // 宿主动态挂出备用顶栏锚点 [data-testid="toggle-overview-panel"] 时应自动升级并清理 overview-panel 降级入口
    const toggleWrap = dom.documentObj.createElement('div');
    const toggleBtn = dom.documentObj.createElement('button');
    toggleBtn.setAttribute('data-testid', 'toggle-overview-panel');
    toggleWrap.appendChild(toggleBtn);
    dom.rootEl.appendChild(toggleWrap);
    dom.triggerMutations([{ target: dom.rootEl }]);
    await waitFor(() => ctrl.getMode() === 'titlebar');
    assert.ok(toggleWrap.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    assert.equal(dom.overviewPanel.querySelector('[data-tiangong-root="session-tabs-fallback"]'), null);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Redux store.subscribe 实时驱动编队角标与运行脉冲，且 dispose 彻底退订与清理', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-root' });
  dom.setSummaries({
    'conv-root': { title: '根会话', status: 1, stepCount: 5 },
    'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 2 }
  });

  const { sandbox } = runSandbox(dom, bundled);
  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.equal(dom.subscribers.size, 1, '应已订阅宿主 Redux Store');

    const fleetBtn = dom.titlebarContainer.querySelector('[data-tg-tab="fleet"]');
    const liveDot = fleetBtn.querySelector('.tg-ctx-dot-live');
    assert.ok(fleetBtn.textContent.includes('编队 2'));
    assert.equal(liveDot.hidden, true);

    // 推送子代理与孙代助跑态变更（包含一个无关会话验证家族隔离）
    dom.setSummaries({
      'conv-root': { title: '根会话', status: 1, stepCount: 6 },
      'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 3 },
      'conv-w2': { title: 'worker-2', parentConversationId: 'conv-root', status: 2, notFullyIdle: true, stepCount: 1 },
      'conv-helper': { title: 'helper-1', parentConversationId: 'conv-w2', status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 1 },
      'conv-other-family': { title: '无关会话', status: 2, stepCount: 9 }
    });

    await waitFor(() => fleetBtn.textContent.includes('编队 4'));
    assert.equal(liveDot.hidden, false, '有运行中家族成员时应点亮运行脉冲点');
    assert.equal(ctrl.getState().badge.fleetRunningCount, 2);

    // 全部子代理结束运行
    dom.setSummaries({
      'conv-root': { title: '根会话', status: 1, stepCount: 8 },
      'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 4 },
      'conv-w2': { title: 'worker-2', parentConversationId: 'conv-root', status: 1, stepCount: 5 },
      'conv-helper': { title: 'helper-1', parentConversationId: 'conv-w2', status: 1, stepCount: 3 }
    });
    await waitFor(() => liveDot.hidden === true);
    assert.equal(ctrl.getState().badge.fleetRunningCount, 0);
  } finally {
    sandbox.__tiangongNative.dispose();
  }

  assert.equal(dom.subscribers.size, 0, 'dispose 后必须彻底退订 Redux Store');
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="session-tabs"]').length, 0);
  assert.equal(dom.documentObj.querySelectorAll('[data-tiangong-root="session-tabs-bar"]').length, 0);
  assert.equal(dom.documentObj.querySelectorAll('[data-tiangong-root="session-tabs-overlay"]').length, 0);
  assert.equal(sandbox.__tiangongNative.sessionTabs, undefined);
});

test('停靠预览抽屉：代码行号、Markdown、图片尺寸、越界拦截、子 Agent 跳转与 Escape 关闭', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a' });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'insights.session') {
      const targetId = msg.params.conversationId;
      return {
        ...createMockSessionResponse(targetId),
        meta: {
          ...createMockSessionResponse(targetId).meta,
          agentName: targetId === 'conv-child-1' ? 'worker-1' : '',
          title: '子代理详情'
        }
      };
    }
    if (msg.method === 'insights.previewFile') {
      const fp = msg.params.filePath;
      if (fp === 'src/demo.ts') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/src/demo.ts',
          displayPath: 'src/demo.ts',
          name: 'demo.ts',
          kind: 'code',
          language: 'typescript',
          mimeType: 'text/plain',
          bytes: 128,
          truncated: false,
          lineCount: 2,
          content: 'const x = 1;\nexport default x;'
        };
      }
      if (fp === 'README.md') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/README.md',
          displayPath: 'README.md',
          name: 'README.md',
          kind: 'markdown',
          language: 'markdown',
          mimeType: 'text/markdown',
          bytes: 64,
          truncated: false,
          lineCount: 3,
          content: '# 标题\n\n- 列表 **加粗** `code` [官网](https://example.com)'
        };
      }
      if (fp === 'shot.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/shot.png',
          displayPath: 'shot.png',
          name: 'shot.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 2048,
          truncated: false,
          dataUrl: 'data:image/png;base64,iVBORw0KGgo='
        };
      }
      if (fp === 'big.log') {
        return {
          schemaVersion: 1,
          ok: false,
          code: 'TOO_LARGE',
          error: '文件过大',
          path: '',
          displayPath: fp,
          name: fp,
          kind: 'text',
          language: '',
          mimeType: '',
          bytes: 0,
          truncated: false
        };
      }
      return {
        schemaVersion: 1,
        ok: false,
        code: 'OUT_OF_BOUNDS',
        error: '路径越界',
        path: '',
        displayPath: fp,
        name: fp,
        kind: 'text',
        language: '',
        mimeType: '',
        bytes: 0,
        truncated: false
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. 代码行号预览 + 复制路径
    ctrl.openPreviewDrawer({ kind: 'file', title: 'demo.ts', conversationId: 'conv-a', filePath: 'src/demo.ts' });
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const drawer = overlay.shadowRoot.querySelector('.tg-drawer');
    await waitFor(() => drawer.querySelectorAll('.tg-drawer-line').length === 2);
    assert.equal(drawer.classList.contains('is-open'), true);
    assert.ok(drawer.textContent.includes('const x = 1;'));
    const copyBtn = drawer.querySelector('[data-tg-drawer-action="copy-path"]');
    copyBtn.click();
    await waitFor(() => dom.clipboardWrites.includes('D:/Demo Workspace/src/demo.ts'));

    // 2. Markdown 纯 DOM 渲染
    ctrl.openPreviewDrawer({ kind: 'file', title: 'README.md', conversationId: 'conv-a', filePath: 'README.md' });
    await waitFor(() => drawer.querySelector('.tg-drawer-markdown'));
    const mdEl = drawer.querySelector('.tg-drawer-markdown');
    assert.ok(mdEl.querySelector('h1'));
    assert.ok(mdEl.querySelector('strong'));
    assert.ok(mdEl.querySelector('a'));

    // 3. 图片预览与宽高读数
    ctrl.openPreviewDrawer({ kind: 'file', title: 'shot.png', conversationId: 'conv-a', filePath: 'shot.png' });
    const img = await waitFor(() => drawer.querySelector('.tg-drawer-image'));
    assert.equal(img.getAttribute('src'), 'data:image/png;base64,iVBORw0KGgo=');
    img.naturalWidth = 800;
    img.naturalHeight = 600;
    for (const fn of img.listeners.get('load') || []) fn();
    assert.ok(drawer.querySelector('.tg-drawer-image-info').textContent.includes('800 x 600 px'));

    // 4. 越界与超限文件友好报错
    ctrl.openPreviewDrawer({ kind: 'file', title: 'secret', conversationId: 'conv-a', filePath: '../../secret.txt' });
    const errEl = await waitFor(() => drawer.querySelector('.tg-drawer-error'));
    assert.ok(errEl.textContent.includes('路径越界'));

    ctrl.openPreviewDrawer({ kind: 'file', title: 'big.log', conversationId: 'conv-a', filePath: 'big.log' });
    await waitFor(() => drawer.querySelector('.tg-drawer-error')?.textContent.includes('512KB'));

    // 5. 子 Agent 预览 + 一键跳转（含无 Router 回退 location.pathname）+ Escape 关闭
    ctrl.openPreviewDrawer({ kind: 'agent', title: 'worker-1', conversationId: 'conv-a', targetConversationId: 'conv-child-1' });
    const jumpBtn = await waitFor(() => drawer.querySelector('[data-tg-drawer-action="jump-conversation"]'));
    await waitFor(() => drawer.querySelector('.tg-drawer-agent-card'));
    jumpBtn.click();
    assert.equal(dom.navigated.length, 1);
    assert.equal(dom.navigated[0].to, '/c/conv-child-1');
    assert.equal(drawer.classList.contains('is-open'), false);

    // 移除 Router 验证无 Router 时回退 location.pathname
    dom.clearHostRouter();
    ctrl.openPreviewDrawer({ kind: 'agent', title: 'worker-2', conversationId: 'conv-child-1', targetConversationId: 'conv-child-2' });
    const jumpBtn2 = await waitFor(() => drawer.querySelector('[data-tg-drawer-action="jump-conversation"]'));
    await waitFor(() => drawer.querySelector('.tg-drawer-agent-card'));
    jumpBtn2.click();
    assert.equal(dom.locationObj.pathname, '/c/conv-child-2');

    // 再次打开并用 Escape 关闭
    ctrl.openPreviewDrawer({ kind: 'file', title: 'demo.ts', conversationId: 'conv-child-2', filePath: 'src/demo.ts' });
    await waitFor(() => drawer.classList.contains('is-open'));
    for (const fn of dom.winListeners.get('keydown') || []) fn({ key: 'Escape' });
    assert.equal(drawer.classList.contains('is-open'), false);
    assert.equal(drawer.hidden, true);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('C1: HTMLCollection children 识别挂载进聊天主区，ResizeObserver 同步重算 fixedBounds 并正确断开', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-c1',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 将 overviewPanelHost.children 伪装成真实 Chromium 的非数组 HTMLCollection
  const rawHostChildren = [...dom.overviewPanelHost.children];
  const htmlCollection = {
    0: rawHostChildren[0],
    1: rawHostChildren[1],
    length: rawHostChildren.length,
    item(i) {
      return rawHostChildren[i] || null;
    },
    [Symbol.iterator]: () => rawHostChildren[Symbol.iterator]()
  };
  Object.defineProperty(dom.overviewPanelHost, 'children', {
    configurable: true,
    get: () => htmlCollection
  });
  assert.equal(Array.isArray(dom.overviewPanelHost.children), false);

  const resizeObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(node) {
      this.observed.push(node);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const { sandbox, hostCalls } = runSandbox(
    dom,
    bundled,
    (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    },
    {
      ResizeObserver: MockResizeObserver,
      getComputedStyle: () => ({ position: 'static' })
    }
  );

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));

    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay, 'HTMLCollection 下覆层必须正确挂载进 chatPane');
    assert.equal(dom.overviewPanel.contains(overlay), false, '覆层不得挂载在 overviewPanel 内部');
    assert.equal(overlay.style.left, '248px');
    assert.equal(overlay.style.right, '320px');

    assert.ok(resizeObservers.length >= 1);
    const activeObserver = resizeObservers.at(-1);
    assert.equal(activeObserver.disconnected, false);

    // 模拟宿主拖拽侧栏或概览面板改变 chatPane 尺寸并触发 ResizeObserver 回调
    dom.chatPane._rect = { left: 180, top: 40, right: 920, bottom: 800, width: 740, height: 760 };
    activeObserver.cb([]);
    assert.equal(overlay.style.left, '180px');
    assert.equal(overlay.style.right, '360px');

    sandbox.__tiangongNative.dispose();
    assert.equal(resizeObservers.every((o) => o.disconnected === true), true, 'dispose 后所有 ResizeObserver 必须断开');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('C2 & M6: 编队接收全量 liveMap 实时刷新、隐藏态脏标记切回刷新、以及抽屉内联样式与图片错误态修复', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-c2', withTitlebarAnchor: true, withOverviewHost: true });
  let fleetCallCount = 0;

  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') {
      fleetCallCount += 1;
      return {
        schemaVersion: 1,
        found: true,
        anchorConversationId: msg.params.conversationId,
        rootConversationId: msg.params.conversationId,
        hasSwarmPlan: false,
        swarmPlanPath: '',
        summary: { totalMembers: 2, runningCount: 1, idleCount: 1, killedCount: 0, totalTokens: 12000, totalCostUsd: 0.05, avgCacheHitRatePct: 80 },
        members: [
          { conversationId: 'conv-c2', parentConversationId: '', agentName: '', displayName: '主会话', title: '主会话', kind: 'root', depth: 0, isSelf: true, isRoot: true, status: 'IDLE', isRunning: false, killed: false, model: 'm', modelLabel: 'Neon', stepsCount: 4, turnsCount: 2, ctxTokens: 42000, contextMaxTokens: 100000, contextFillPct: 42, cacheHitRatePct: 80, estimatedCostUsd: 0.04, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 },
          { conversationId: 'conv-child-1', parentConversationId: 'conv-c2', agentName: 'worker-1', displayName: 'worker-1', title: 'worker-1', kind: 'swarm_worker', depth: 1, isSelf: false, isRoot: false, status: 'RUNNING', isRunning: true, killed: false, model: 'm', modelLabel: 'Hydrogen', stepsCount: 2, turnsCount: 1, ctxTokens: 8000, contextMaxTokens: 100000, contextFillPct: 8, cacheHitRatePct: 75, estimatedCostUsd: 0.01, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 }
        ],
        edges: [{ fromId: 'conv-c2', toId: 'conv-child-1', kind: 'spawn', label: 'swarm', count: 1 }],
        tasks: [],
        swimlanes: [
          { conversationId: 'conv-c2', agentName: '主会话', startMs: 1000, endMs: 2000, status: 'idle', label: '主会话' },
          { conversationId: 'conv-child-1', agentName: 'worker-1', startMs: 1200, endMs: 2000, status: 'running', label: 'worker-1' }
        ],
        messages: []
      };
    }
    if (msg.method === 'insights.previewFile') {
      const fp = msg.params.filePath;
      if (fp === 'bad.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/bad.png',
          displayPath: 'bad.png',
          name: 'bad.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 120,
          dataUrl: '',
          truncated: false
        };
      }
      if (fp === 'corrupt.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/corrupt.png',
          displayPath: 'corrupt.png',
          name: 'corrupt.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 64,
          dataUrl: 'data:image/png;base64,AAAA',
          truncated: false
        };
      }
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. C2: 切入编队视图并验证全量 liveMap 实时推送
    ctrl.setActiveTab('fleet');
    await waitFor(() => fleetCallCount === 1);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-1"]')?.textContent.includes('步数：2'));

    dom.setSummaries({
      'conv-c2': {
        title: '主会话',
        status: 1,
        stepCount: 4,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Demo%20Workspace' }] }
      },
      'conv-child-1': {
        title: 'worker-1',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 9,
        trajectoryMetadata: { parentConversationId: 'conv-c2', agentName: 'worker-1' }
      },
      'conv-child-2': {
        title: 'worker-2',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 3,
        trajectoryMetadata: { parentConversationId: 'conv-c2', agentName: 'worker-2' }
      }
    });

    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-2"]') !== null);
    assert.ok(fleetPane.querySelector('[data-member-id="conv-child-1"]').textContent.includes('步数：9'));

    // 切回对话期间收到 insights-updated，再切回编队应触发一次刷新
    ctrl.setActiveTab('chat');
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fleetCallCount, 1);

    ctrl.setActiveTab('fleet');
    await waitFor(() => fleetCallCount === 2);

    // 2. M6: 预览抽屉与视图容器不写入内联 display；无效 dataUrl 与解码失败均有错误提示
    ctrl.openPreviewDrawer({ kind: 'file', title: 'bad.png', conversationId: 'conv-c2', filePath: 'bad.png' });
    const backdrop = overlay.shadowRoot.querySelector('.tg-drawer-backdrop');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    const drawer = overlay.shadowRoot.querySelector('.tg-drawer');
    assert.equal(backdrop.style.display, '');
    assert.equal(fleetPane.style.display, '');
    assert.equal(drawer.style.display, '');

    await waitFor(() => drawer.querySelector('.tg-drawer-error'));
    assert.equal(drawer.querySelector('.tg-drawer-code-table'), null);

    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
    assert.equal(contextPane.style.display, '');

    ctrl.openPreviewDrawer({ kind: 'file', title: 'corrupt.png', conversationId: 'conv-c2', filePath: 'corrupt.png' });
    const img = await waitFor(() => drawer.querySelector('.tg-drawer-image'));
    for (const fn of img.listeners.get('error') || []) fn();
    await waitFor(() => drawer.querySelector('.tg-drawer-error')?.textContent.includes('图片解码失败'));
    assert.equal(backdrop.style.display, '');
    assert.equal(contextPane.style.display, '');

    // 3. m1: resetTabOnConversationChange=false 且 fleetTabVisibility=when-children 切入单会话时同步复位 activeTab
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          resetTabOnConversationChange: false,
          fleetTabVisibility: 'when-children'
        }
      }
    });
    ctrl.setActiveTab('fleet');
    assert.equal(ctrl.getActiveTab(), 'fleet');
    dom.setSummaries({
      'conv-solo-m1': { title: '单会话', status: 1, stepCount: 1 }
    });
    dom.historyObj.pushState({}, '', '/c/conv-solo-m1');
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-solo-m1');
    assert.equal(ctrl.getActiveTab(), 'chat');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R2-m1: 隐藏上下文视图期间 stepCount 更新并收到 insights-updated，切回时仅触发 1 次 insights.session RPC', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-r2m1', withTitlebarAnchor: true, withOverviewHost: true });
  let sessionCallCount = 0;

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') {
      sessionCallCount += 1;
      const resp = createMockSessionResponse(msg.params.conversationId);
      resp.stats.stepsCount = sessionCallCount === 1 ? 4 : 12;
      return resp;
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 1);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane.textContent.includes('4 步'));

    // 切回 chat 后更新 Redux stepCount 并推送 insights-updated
    ctrl.setActiveTab('chat');
    dom.setSummaries({
      'conv-r2m1': {
        title: '测试主会话',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 12,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Demo%20Workspace' }] }
      }
    });
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(sessionCallCount, 1);

    // 切回 context 应只追加 1 次 insights.session RPC（不可重复发 2 次）
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sessionCallCount, 2);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Minor-2 & Minor-3: 同会话更新 workspaceRoot 不吞 contextPendingRefresh，且单独 dispose() 反注册全部 6 个宿主回调', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-m3',
    workspaceUri: '',
    withTitlebarAnchor: true,
    withOverviewHost: true
  });
  let sessionCallCount = 0;

  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: dom.navigatorObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => {
      const msg = JSON.parse(raw);
      hostCalls.push(msg);
      let result;
      if (msg.method === 'servers.ping') result = { ok: true, settings: { enabled: true, globalEnabled: true } };
      else if (msg.method === 'servers.list') result = { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      else if (msg.method === 'insights.session') {
        sessionCallCount += 1;
        const fx = createMockSessionResponse(msg.params.conversationId);
        fx.meta.workspaceName = '';
        fx.meta.workspacePath = '';
        fx.stats.stepsCount = sessionCallCount === 1 ? 4 : 9;
        result = fx;
      }
      if (result !== undefined) {
        sandbox.__tiangongReceive?.({ type: 'response', id: msg.id, ok: true, result });
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // 1. 先加载 overview-client，包裹 registerCleanup / registerOwnNode / registerSync 记录退订回调
  vm.runInContext(buildInjectionScript('0.8.0-m3', undefined, '', ''), sandbox);
  const unsubRecords = [];
  for (const method of ['registerCleanup', 'registerOwnNode', 'registerSync']) {
    const orig = sandbox.__tiangongNative[method];
    sandbox.__tiangongNative[method] = (fn) => {
      const realUnsub = orig(fn);
      const rec = { method, called: false };
      unsubRecords.push(rec);
      return () => {
        rec.called = true;
        return realUnsub();
      };
    };
  }

  // 2. 注入 session-tabs，校验注册了 6 个回调
  vm.runInContext(
    bundled.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, () => JSON.stringify('0.8.0-m3')),
    sandbox
  );
  assert.equal(unsubRecords.length, 6);

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 1);

    // 切到 chat 期间同时更新 workspaceUri（触发 contextMountedWsRoot 变化）并推送 insights-updated（置 contextPendingRefresh）
    ctrl.setActiveTab('chat');
    dom.setSummaries({
      'conv-m3': {
        title: '测试主会话',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 9,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Late/Ws' }] }
      }
    });
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(sessionCallCount, 1);

    // 切回 context：不得吞掉 contextPendingRefresh，且头栏显示补齐后的工作区
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 2);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => overlay.shadowRoot.querySelector('.tg-ctx-header')?.textContent.includes('D:/Late/Ws'));

    // 3. 单独调用 sessionTabs.dispose()，必须触发全部 6 个退订回调
    assert.equal(unsubRecords.some((r) => r.called), false);
    ctrl.dispose();
    assert.equal(unsubRecords.every((r) => r.called), true, '单独调用 native.sessionTabs.dispose() 必须反注册全部 6 个宿主回调');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v2.37.0 适配: 外部拖拽进入覆层自动切回对话，且 Split View 聚焦第二分屏时跟随挂载至对应分屏', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-pane1',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 搭建第二个分屏窗格（Split View pane 2）
  const splitPane2 = dom.documentObj.createElement('div');
  const pane2Titlebar = dom.documentObj.createElement('div');
  const pane2MoreBtn = dom.documentObj.createElement('button');
  pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
  pane2Titlebar.appendChild(pane2MoreBtn);
  const pane2Host = dom.documentObj.createElement('div');
  pane2Host.setAttribute('data-testid', 'overview-panel-host');
  const pane2Chat = dom.documentObj.createElement('div');
  const pane2Input = dom.documentObj.createElement('textarea');
  pane2Chat.appendChild(pane2Input);
  const pane2Overview = dom.documentObj.createElement('aside');
  pane2Overview.setAttribute('data-testid', 'overview-panel');
  pane2Host.appendChild(pane2Chat);
  pane2Host.appendChild(pane2Overview);
  splitPane2.appendChild(pane2Titlebar);
  splitPane2.appendChild(pane2Host);
  pane2Host.__reactFiber$split = { memoizedProps: { conversationId: 'conv-pane2' }, return: null };
  pane2Overview.__reactFiber$split = { memoizedProps: { conversationId: 'conv-pane2' }, return: null };
  dom.rootEl.appendChild(splitPane2);

  dom.setSummaries({
    'conv-pane1': {
      title: '分屏 1',
      status: 'IDLE',
      stepCount: 3,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
    },
    'conv-pane2': {
      title: '分屏 2',
      status: 'IDLE',
      stepCount: 5,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
    }
  });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    // 1. 切入「上下文」覆层，验证内部 dragstart 不会误切，外部拖拽进入覆层自动切回对话
    ctrl.setActiveTab('context');
    const overlay1 = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay1);
    assert.equal(ctrl.getActiveTab(), 'context');

    // 模拟天工覆层内部拖拽（例如选字拖动），不得误切回对话
    for (const fn of overlay1.listeners.get('dragstart') || []) fn({ target: overlay1 });
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay1 });
    assert.equal(ctrl.getActiveTab(), 'context', '覆层内部拖拽不得误切回对话');
    for (const fn of overlay1.listeners.get('dragend') || []) fn({ target: overlay1 });

    // 模拟从 Antigravity 侧栏外部拖入会话/链接进入覆层：自动切回对话防遮挡
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay1 });
    assert.equal(ctrl.getActiveTab(), 'chat', '外部拖拽进入覆层时必须自动切回对话');

    // 2. 模拟用户点击聚焦第二分屏（Split View pane 2），三 Tab、覆层与概览服务器区块应自动迁移至 pane 2
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ target: pane2Input });
    assert.equal(ctrl.getCurrentConversationId(), 'conv-pane2', '聚焦分屏 2 时应识别分屏 2 的会话 ID');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '三 Tab 应挂载到分屏 2 顶栏');

    ctrl.setActiveTab('context');
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'), '分屏 2 覆层应挂载在分屏 2 聊天区内');
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null, '分屏 1 不应残留分屏 2 的覆层');

    // 验证 overview-client 的服务器区块也随聚焦分屏 2 迁移并切换至分屏 2 工作区
    await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));
    assert.equal(sandbox.__tiangongNative.getState().workspaceRoot, 'D:/WsTwo', '聚焦分屏 2 后概览服务器应切至分屏 2 工作区');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R1 Major-6 回归: Split View 侧栏点击不回跳(chat/context)、4层不对称嵌套精准命中、同工作区关闭分屏2自动回迁分屏1', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-sp1',
    workspaceUri: 'file:///D:/WsShared',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 将分屏 1 收拢至独立 splitPane1 容器，使侧栏成为分屏外兄弟节点（点击侧栏时到两分屏 LCA 均为 rootEl）
  const splitPane1 = dom.documentObj.createElement('div');
  splitPane1.appendChild(dom.titlebarContainer);
  splitPane1.appendChild(dom.overviewPanelHost);
  dom.rootEl.appendChild(splitPane1);
  dom.overviewPanelHost.__reactFiber$p1 = {
    tag: 10,
    memoizedProps: { value: { conversationId: 'conv-sp1' } },
    return: null
  };

  // 构建分屏 2：在 titlebar、host、overview 外部各多套 4 层不对称嵌套 div，并仅在 Context Provider / Message input 放 conversationId
  const wrapDepth = (node, layers) => {
    let cur = node;
    for (let i = 0; i < layers; i++) {
      const box = dom.documentObj.createElement('div');
      box.appendChild(cur);
      cur = box;
    }
    return cur;
  };
  const splitPane2 = dom.documentObj.createElement('div');
  const pane2Titlebar = dom.documentObj.createElement('div');
  const pane2MoreBtn = dom.documentObj.createElement('button');
  pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
  pane2Titlebar.appendChild(pane2MoreBtn);

  const pane2Host = dom.documentObj.createElement('div');
  pane2Host.setAttribute('data-testid', 'overview-panel-host');
  const pane2Chat = dom.documentObj.createElement('div');
  const pane2Input = dom.documentObj.createElement('textarea');
  pane2Input.setAttribute('aria-label', 'Message input');
  pane2Input.__reactFiber$p2 = {
    tag: 10,
    memoizedProps: { value: { trajectoryId: 'conv-sp2' } },
    return: null
  };
  pane2Chat.appendChild(pane2Input);

  const pane2Overview = dom.documentObj.createElement('aside');
  pane2Overview.setAttribute('data-testid', 'overview-panel');
  pane2Host.appendChild(pane2Chat);
  pane2Host.appendChild(wrapDepth(pane2Overview, 4));
  splitPane2.appendChild(wrapDepth(pane2Titlebar, 4));
  splitPane2.appendChild(wrapDepth(pane2Host, 4));
  dom.rootEl.appendChild(splitPane2);

  // 两分屏共享同一工作区，验证关闭分屏 2 即使工作区不变也能通过 contextTimer 检测到 detached 自动回迁分屏 1
  dom.setSummaries({
    'conv-sp1': {
      title: '分屏 1',
      status: 'IDLE',
      stepCount: 3,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsShared' }] }
    },
    'conv-sp2': {
      title: '分屏 2',
      status: 'IDLE',
      stepCount: 6,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsShared' }] }
    }
  });

  const capturedIntervals = [];
  const customSetInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    capturedIntervals.push(entry);
    return entry;
  };
  const customClearInterval = (handle) => {
    if (handle && typeof handle === 'object') handle.cleared = true;
  };

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  }, {
    setInterval: customSetInterval,
    clearInterval: customClearInterval
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const sidebarLink = dom.documentObj.querySelector('a[href="/customizations"]');
    assert.ok(sidebarLink);

    // 1) 不对称 4 层嵌套下点击分屏 2 输入框，精准命中分屏 2（含 Context Provider value.trajectoryId 解析）
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Input });
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '不对称 4 层嵌套下三 Tab 应命中分屏 2');
    await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));

    // 2) chat 态点击侧栏不得回跳分屏 1
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarLink });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'chat 态点击侧栏不得回跳分屏 1');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), 'chat 态点击侧栏后三 Tab 仍须留在分屏 2');
    assert.ok(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]'), 'chat 态点击侧栏后概览区块仍须留在分屏 2');

    // 3) context 态点击侧栏及点击 dev-servers-modal 内部同样不得回跳分屏 1
    ctrl.setActiveTab('context');
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'));
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarLink });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'context 态点击侧栏不得回跳分屏 1');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'));
    assert.ok(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]'));

    const fakeModal = dom.documentObj.createElement('div');
    fakeModal.setAttribute('data-tiangong-root', 'dev-servers-modal');
    const fakeModalBtn = dom.documentObj.createElement('button');
    fakeModal.appendChild(fakeModalBtn);
    dom.body.appendChild(fakeModal);
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: fakeModalBtn });
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '点击 dev-servers-modal 内节点不得改变分屏焦点');
    fakeModal.remove();

    // 4) 关闭分屏 2（同工作区场景）：主动触发 contextTimer 轮询，overview-client 与 session-tabs 均须自动回迁至分屏 1
    splitPane2.remove();
    for (const entry of capturedIntervals) {
      if (!entry.cleared) entry.fn();
    }
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp1', '关闭分屏 2 后应回迁至分屏 1 会话');
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), '关闭分屏 2 后三 Tab 应回迁分屏 1');
    assert.ok(dom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]'), '同工作区下关闭分屏 2 后概览服务器区块应通过 detached 探测回迁分屏 1');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R1 Major-7 回归: 覆层异常拖拽状态自愈（切 Tab / 外部 dragstart / pointerdown）、composedPath 命中与 dispose 监听器彻底清零', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-drag',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay);

    // 1) 覆层内 dragstart 缺失 dragend，随后切到 chat 再切回 context：internalDragActive 必须已自愈清零，外部 dragenter 能切回 chat
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    ctrl.setActiveTab('chat');
    ctrl.setActiveTab('context');
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay });
    assert.equal(ctrl.getActiveTab(), 'chat', '切 Tab 复位后外部 dragenter 必须成功切回 chat');

    // 2) 覆层内 dragstart 缺失 dragend，随后外部节点触发 window 捕获阶段 dragstart：必须实时重写 internalDragActive=false，随后外部 dragenter 成功切回 chat
    ctrl.setActiveTab('context');
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    const sidebarLink = dom.documentObj.querySelector('a[href="/customizations"]');
    for (const fn of dom.winListeners.get('dragstart') || []) fn({ target: sidebarLink });
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay });
    assert.equal(ctrl.getActiveTab(), 'chat', '外部新 dragstart 覆盖内部拖拽标志后 dragenter 必须切回 chat');

    // 3) 覆层内 dragstart 缺失 dragend，随后 pointerdown 触发复位：外部 dragenter（仅通过 composedPath 命中 overlay）必须成功切回 chat
    ctrl.setActiveTab('context');
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: overlay });
    const shadowInnerTarget = dom.documentObj.createElement('span');
    for (const fn of dom.winListeners.get('dragenter') || []) {
      fn({
        target: shadowInnerTarget,
        composedPath: () => [shadowInnerTarget, overlay, dom.chatPane, dom.body]
      });
    }
    assert.equal(ctrl.getActiveTab(), 'chat', 'composedPath 包含 overlayEl 时 dragenter 必须成功切回 chat');

    // 4) dispose() 后 overlay、document、window 全部监听集合必须清零
    ctrl.setActiveTab('context');
    assert.ok((overlay.listeners.get('dragstart')?.size || 0) >= 1);
    assert.ok((dom.winListeners.get('dragstart')?.size || 0) >= 1);
    assert.ok((dom.docListeners.get('pointerdown')?.size || 0) >= 1);

    sandbox.__tiangongNative.dispose();

    assert.equal(overlay.listeners.get('dragstart')?.size || 0, 0, 'unmountOverlay 必须移除 overlay dragstart 监听');
    assert.equal(overlay.listeners.get('dragend')?.size || 0, 0, 'unmountOverlay 必须移除 overlay dragend 监听');
    assert.equal(overlay.listeners.get('drop')?.size || 0, 0, 'unmountOverlay 必须移除 overlay drop 监听');
    for (const [evType, set] of dom.docListeners.entries()) {
      assert.equal(set.size, 0, `dispose 后 document 监听 ${evType} 必须清零`);
    }
    for (const [evType, set] of dom.winListeners.entries()) {
      assert.equal(set.size, 0, `dispose 后 window 监听 ${evType} 必须清零`);
    }
  } finally {
    sandbox.__tiangongNative?.dispose();
  }
});

test('R2 Major-1 回归: (a) 侧栏 Fiber 不得劫持会话 ID，(b) 3 分屏关闭聚焦分屏后断连 anchor 不得滞留已关闭会话 ID', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // (a) 2 分屏场景：分屏 2 仅在消息子项挂 conv-sp2，侧栏节点挂 conv-other -> 点侧栏不得劫持为 conv-other，且三 Tab 留在分屏 2
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Msg = dom.documentObj.createElement('div');
    pane2Msg.__reactFiber$msg = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Chat.appendChild(pane2Msg);
    const pane2Overview = dom.documentObj.createElement('aside');
    pane2Overview.setAttribute('data-testid', 'overview-panel');
    pane2Host.appendChild(pane2Chat);
    pane2Host.appendChild(pane2Overview);
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    const sidebarNav = dom.documentObj.querySelector('[data-testid="sidebar-navigation-items"]');
    const sidebarConvRow = dom.documentObj.createElement('button');
    sidebarConvRow.textContent = '其他历史会话';
    sidebarConvRow.__reactFiber$side = { memoizedProps: { conversationId: 'conv-other' }, return: null };
    sidebarNav.appendChild(sidebarConvRow);

    dom.setSummaries({
      'conv-sp1': { title: '分屏 1', status: 'IDLE', stepCount: 2 },
      'conv-sp2': { title: '分屏 2', status: 'IDLE', stepCount: 5 },
      'conv-other': { title: '侧栏其他会话', status: 'IDLE', stepCount: 9 }
    });

    const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      // 聚焦分屏 2 消息子项，确认准确命中 conv-sp2 并挂载至分屏 2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Msg });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2');
      assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));

      // 点击带 conv-other Fiber 的侧栏节点：严格保持在 conv-sp2 且三 Tab 留在分屏 2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarConvRow });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '侧栏外层点击不得污染或劫持聚焦分屏会话 ID');
      assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '点击侧栏后三 Tab 仍须留在分屏 2');

      // 聚焦 pane2Msg 后点击分屏 2 顶栏自有 Tab 按钮（依次触发 pointerdown -> focusin -> click）
      const ctxTabBtn = pane2Titlebar.querySelector('[data-tg-tab="context"]');
      assert.ok(ctxTabBtn);
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: ctxTabBtn });
      for (const fn of dom.docListeners.get('focusin') || []) fn({ type: 'focusin', target: ctxTabBtn });
      ctxTabBtn.click();
      await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '点击自有 Tab 按钮不得回落为分屏 1');
      assert.equal(ctrl.getActiveTab(), 'context');
      assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'), '覆层应挂在分屏 2 聊天区');
      const lastSessionCall = hostCalls.filter((c) => c.method === 'insights.session').at(-1);
      assert.equal(lastSessionCall?.params?.conversationId, 'conv-sp2', 'insights.session RPC 参数必须为 conv-sp2');

      // context 态下点击侧栏节点：保持 context 态且会话 ID 仍为 conv-sp2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarConvRow });
      assert.equal(ctrl.getActiveTab(), 'context', 'context 态点击侧栏不得复位为 chat');
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'context 态点击侧栏不得污染会话 ID');
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }

  // (b) 3 分屏场景：分屏 3 仅在 pane3MoreBtn 挂 conv-sp3；点击无 Fiber 的 pane3.chat 仍保 conv-sp3，移除分屏 3 后回退 conv-sp1
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);

    const makeSplitPane = (convId, attachOnlyToAnchor = false) => {
      const pane = dom.documentObj.createElement('div');
      const titlebar = dom.documentObj.createElement('div');
      const moreBtn = dom.documentObj.createElement('button');
      moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
      titlebar.appendChild(moreBtn);
      const host = dom.documentObj.createElement('div');
      host.setAttribute('data-testid', 'overview-panel-host');
      const chat = dom.documentObj.createElement('div');
      const overview = dom.documentObj.createElement('aside');
      overview.setAttribute('data-testid', 'overview-panel');
      host.appendChild(chat);
      host.appendChild(overview);
      pane.appendChild(titlebar);
      pane.appendChild(host);
      if (attachOnlyToAnchor) {
        moreBtn.__reactFiber$anc = { memoizedProps: { conversationId: convId }, return: null };
      } else {
        host.__reactFiber$host = { memoizedProps: { conversationId: convId }, return: null };
      }
      dom.rootEl.appendChild(pane);
      return { pane, titlebar, moreBtn, host, chat, overview };
    };

    makeSplitPane('conv-sp2', false);
    const pane3 = makeSplitPane('conv-sp3', true);

    dom.setSummaries({
      'conv-sp1': { title: '分屏 1', status: 'IDLE', stepCount: 2 },
      'conv-sp2': { title: '分屏 2', status: 'IDLE', stepCount: 4 },
      'conv-sp3': { title: '分屏 3', status: 'IDLE', stepCount: 6 }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      // 聚焦分屏 3（仅 pane3.moreBtn 上有 conv-sp3 Fiber）
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane3.moreBtn });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp3');
      assert.ok(pane3.titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));

      // 再点击无 Fiber 的 pane3.chat：仍通过同分屏 connectedAnchor 保住 conv-sp3
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane3.chat });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp3', '点击同分屏无 Fiber 聊天区仍应通过 connectedAnchor 识别为 conv-sp3');

      // 移除分屏 3（剩余分屏 1 与分屏 2 仍处于 Split View），触发 sync 后必须回退为存活分屏 conv-sp1
      pane3.pane.remove();
      sandbox.__tiangongNative.refresh();
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp1', '关闭分屏 3 后不得滞留在已关闭的 conv-sp3，应回退为 URL 对应存活分屏 conv-sp1');
      assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }
});

test('Final Major-2 回归: Split View 单侧折叠/关闭 Overview 时 session-tabs 与 overview-client 零跨分屏串扰', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // 用例 1：分屏 1 保留 pane1Overview(conv-sp1)，分屏 2 移除 pane2Overview 且仅 pane2Input 挂 conv-sp2 -> 聚焦分屏 2 切 context 挂 pane2Chat 且 right === '0'
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);
    dom.overviewPanel.__reactFiber$ov1 = { memoizedProps: { conversationId: 'conv-sp1' }, return: null };

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Input = dom.documentObj.createElement('textarea');
    pane2Input.setAttribute('aria-label', 'Message input');
    pane2Input.__reactFiber$in2 = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Chat.appendChild(pane2Input);
    pane2Host.appendChild(pane2Chat);
    // 分屏 2 不包含 overview-panel（模拟用户已折叠/关闭分屏 2 右侧概览面板）
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    dom.setSummaries({
      'conv-sp1': {
        title: '分屏 1',
        status: 'IDLE',
        stepCount: 3,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
      },
      'conv-sp2': {
        title: '分屏 2',
        status: 'IDLE',
        stepCount: 5,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
      }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Input });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '分屏 2 无 Overview 时不得误读分屏 1 的 pane1Overview Fiber');

      ctrl.setActiveTab('context');
      const overlay = pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]');
      assert.ok(overlay, '分屏 2 无 Overview 时覆层应稳定挂载在 pane2Chat 内');
      assert.equal(overlay.style.right, '0', '分屏 2 无 Overview 时不得预留分屏 1 的 Overview 右侧宽度');
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }

  // 用例 2：分屏 1 移除 pane1Overview，仅分屏 2 保留 pane2Overview(conv-sp2) -> overview-client 挂载至 pane2Overview 且 workspaceRoot === 'D:/WsTwo'
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);
    // 移除分屏 1 的 overview-panel
    dom.overviewPanel.remove();

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Overview = dom.documentObj.createElement('aside');
    pane2Overview.setAttribute('data-testid', 'overview-panel');
    pane2Overview.__reactFiber$ov2 = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Host.appendChild(pane2Chat);
    pane2Host.appendChild(pane2Overview);
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    dom.setSummaries({
      'conv-sp1': {
        title: '分屏 1',
        status: 'IDLE',
        stepCount: 3,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
      },
      'conv-sp2': {
        title: '分屏 2',
        status: 'IDLE',
        stepCount: 5,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
      }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      sandbox.__tiangongNative.refresh();
      await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));
      assert.equal(
        sandbox.__tiangongNative.getState().workspaceRoot,
        'D:/WsTwo',
        '仅分屏 2 展开 Overview 时必须从 pane2Overview Fiber 解析出 conv-sp2 及其工作区 D:/WsTwo'
      );
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }
});

function createPhase4RichSessionResponse(conversationId) {
  const base = createMockSessionResponse(conversationId);
  base.stats.toolSummary = [
    { name: 'read_file', source: '内置', count: 5, errorCount: 0, estimatedTokens: 1200, sampleArgKeys: ['Path'] },
    { name: 'run_command', source: '内置', count: 8, errorCount: 1, estimatedTokens: 600, sampleArgKeys: ['CommandLine'] }
  ];
  base.steps = [
    {
      stepIndex: 0,
      turnIndex: 0,
      generationIdx: null,
      stepType: 'USER_INPUT',
      category: 'user',
      status: 'DONE',
      tsMs: 1700000005000,
      durationMs: null,
      role: 'user',
      title: '用户提问',
      preview: '请分析上下文构成',
      estimatedTokens: 120,
      deltaTokens: 120,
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
      turnIndex: 0,
      generationIdx: 1,
      stepType: 'PLANNER_RESPONSE',
      category: 'answer',
      status: 'DONE',
      tsMs: 1700000010000,
      durationMs: 1800,
      role: 'assistant',
      title: '首条助手回复',
      preview: '已完成初步分析',
      estimatedTokens: 650,
      deltaTokens: 650,
      thinkingTokens: 100,
      answerTokens: 550,
      hasMedia: false,
      mediaCount: 0,
      hasError: false,
      hasTruncatedContent: false,
      hasFullDetail: false
    },
    {
      stepIndex: 2,
      turnIndex: 1,
      generationIdx: 2,
      stepType: 'GENERIC',
      category: 'tools',
      status: 'DONE',
      tsMs: 1700000015000,
      durationMs: 420,
      role: 'tool',
      title: 'run_command',
      preview: 'node --test test/session-tabs.test.mjs',
      estimatedTokens: 320,
      deltaTokens: 320,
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
      turnIndex: 1,
      generationIdx: 2,
      stepType: 'PLANNER_RESPONSE',
      category: 'answer',
      status: 'DONE',
      tsMs: 1700000025000,
      durationMs: 2200,
      role: 'assistant',
      title: '第二条助手回复',
      preview: '测试已全部通过',
      estimatedTokens: 900,
      deltaTokens: 900,
      thinkingTokens: 120,
      answerTokens: 780,
      hasMedia: false,
      mediaCount: 0,
      hasError: false,
      hasTruncatedContent: false,
      hasFullDetail: false
    }
  ];
  base.fileActivity = [
    {
      path: 'D:/Demo Workspace/src/a.ts',
      displayPath: 'src/a.ts',
      name: 'a.ts',
      reads: 5,
      writes: 0,
      edits: 0,
      searches: 0,
      images: 0,
      totalOps: 5,
      linesAdded: 2,
      linesRemoved: 1,
      lastStepIndex: 1,
      lastTsMs: 1700000010000,
      previewable: true
    },
    {
      path: 'D:/Demo Workspace/src/b.ts',
      displayPath: 'src/b.ts',
      name: 'b.ts',
      reads: 1,
      writes: 1,
      edits: 1,
      searches: 0,
      images: 0,
      totalOps: 3,
      linesAdded: 80,
      linesRemoved: 12,
      lastStepIndex: 2,
      lastTsMs: 1700000015000,
      previewable: true
    }
  ];
  base.commandActivity = {
    totalCommands: 1,
    errorCount: 0,
    programs: [{ program: 'node', count: 1, errorCount: 0, totalDurationMs: 420 }],
    executions: [
      {
        stepIndex: 2,
        tsMs: 1700000015000,
        program: 'node',
        command: 'node --test test/session-tabs.test.mjs',
        cwd: 'D:/Demo Workspace',
        durationMs: 420,
        exitCode: 0,
        status: 'ok',
        outputPreview: 'pass 15'
      }
    ]
  };
  base.timeline = [
    ...base.timeline,
    {
      index: 1,
      turnIndex: 1,
      generationIdx: 2,
      stepIndex: 3,
      stepIndices: [2, 3],
      tsMs: 1700000025000,
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      totalCtxTokens: 56000,
      deltaCtxTokens: 14000,
      inputTokens: 56000,
      cacheReadTokens: 48000,
      outputTokens: 1600,
      thinkingTokens: 400,
      answerTokens: 1200,
      cacheHitRatePct: 85.7,
      estimatedCostUsd: 0.022,
      ttftMs: 480,
      streamingMs: 2800,
      retries: 0,
      byCategory: { user: 5000, tools: 4000, answer: 35000 },
      deltaByCategory: { tools: 4000, answer: 10000 },
      summaryLines: ['Command: node --test', 'Response: 测试已全部通过'],
      events: base.events
    }
  ];
  return base;
}

function createPhase4OverviewCardResponse(conversationId) {
  return {
    schemaVersion: 1,
    found: true,
    conversationId,
    usedTokens: 56000,
    maxTokens: 100000,
    freeTokens: 44000,
    fillPct: 56.0,
    cacheHitRatePct: 85.7,
    estimatedCostUsd: 0.042,
    unexpectedDrops: 1,
    segments: [
      { key: 'tools', label: '工具调用与输出', tone: 'cyan', tokens: 24000, sharePct: 24.0 },
      { key: 'answer', label: '模型回答', tone: 'emerald', tokens: 12000, sharePct: 12.0 },
      { key: 'prefixHost', label: '宿主底座估算', tone: 'slate', tokens: 8500, sharePct: 8.5, detail: '含宿主系统提示与工具定义估算' },
      {
        key: 'prefixLocal',
        label: '本地规则与技能',
        tone: 'indigo',
        tokens: 7000,
        sharePct: 7.0,
        children: [{ label: '规则', tokens: 4500 }, { label: '技能', tokens: 2500 }]
      },
      { key: 'user', label: '用户消息', tone: 'blue', tokens: 4500, sharePct: 4.5 }
    ],
    counts: {
      tools: 13,
      commands: 4,
      skills: 2,
      subagents: 1
    }
  };
}

function createPhase4FleetResponse(anchorId) {
  return {
    schemaVersion: 1,
    found: true,
    anchorConversationId: anchorId,
    rootConversationId: anchorId,
    hasSwarmPlan: true,
    swarmPlanPath: 'docs/plan.md',
    summary: {
      totalMembers: 2,
      runningCount: 1,
      idleCount: 1,
      killedCount: 0,
      totalTokens: 70000,
      totalCostUsd: 0.08,
      avgCacheHitRatePct: 82.0
    },
    members: [
      {
        conversationId: anchorId,
        parentConversationId: '',
        agentName: 'coordinator',
        displayName: '主协调者',
        title: '主协调者',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'gemini-4-neon-xhigh',
        modelLabel: 'Gemini 4 Neon',
        stepsCount: 4,
        turnsCount: 2,
        ctxTokens: 56000,
        contextMaxTokens: 100000,
        contextFillPct: 56,
        cacheHitRatePct: 85.7,
        estimatedCostUsd: 0.05,
        unexpectedDrops: 1,
        startedAtMs: 1700000000000,
        lastActiveMs: 1700000025000,
        activeDurationMs: 12000
      },
      {
        conversationId: 'conv-child-1',
        parentConversationId: anchorId,
        agentName: 'worker-1',
        displayName: 'worker-1',
        title: 'worker-1 子代理',
        kind: 'swarm_worker',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'RUNNING',
        isRunning: true,
        killed: false,
        model: 'gemini-4-hydrogen',
        modelLabel: 'Gemini 4 Hydrogen',
        stepsCount: 4,
        turnsCount: 2,
        ctxTokens: 14000,
        contextMaxTokens: 100000,
        contextFillPct: 14,
        cacheHitRatePct: 78.5,
        estimatedCostUsd: 0.03,
        unexpectedDrops: 0,
        startedAtMs: 1700000005000,
        lastActiveMs: 1700000020000,
        activeDurationMs: 8000,
        initialPromptPreview: '请实现 Phase 4 宿主入口并补充测试',
        lastReplyPreview: '已完成核心功能自测'
      }
    ],
    edges: [{ fromId: anchorId, toId: 'conv-child-1', kind: 'spawn', label: 'swarm_add', count: 1 }],
    tasks: [
      {
        id: 'T1',
        title: '实施 Phase 4 入口',
        status: 'in_progress',
        owner: 'worker-1',
        group: 'Phase 4',
        dependencies: [],
        writeScopes: ['src/sidecar/session-tabs.js'],
        source: 'swarm_plan',
        stepIndex: 1,
        detail: '完成 7 项偏好与概览卡联动'
      }
    ],
    swimlanes: [
      { conversationId: anchorId, agentName: '主协调者', startMs: 1700000000000, endMs: 1700000025000, status: 'idle', label: '主协调者' },
      { conversationId: 'conv-child-1', agentName: 'worker-1', startMs: 1700000005000, endMs: 1700000020000, status: 'running', label: 'worker-1' }
    ],
    messages: [
      {
        id: 'm1',
        tsMs: 1700000006000,
        fromId: anchorId,
        fromName: 'coordinator',
        toId: 'conv-child-1',
        toName: 'worker-1',
        kind: 'swarm_add',
        summary: '派发 Phase 4 任务',
        stepIndex: 1
      }
    ]
  };
}

test('Phase 4: 7 项偏好设置联动、contextPlacement 四态、applySettings 透传与 Fleet onOpenContextTab 跳转', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-p4-1', withTitlebarAnchor: true, withOverviewHost: true });
  const composerCard = dom.documentObj.createElement('div');
  composerCard.className = 'surface-composer-card';
  dom.composer.remove();
  composerCard.appendChild(dom.composer);
  dom.chatPane.appendChild(composerCard);

  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') return createPhase4FleetResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const ctxBtn = dom.titlebarContainer.querySelector('[data-tg-tab="context"]');
    const fleetBtn = dom.titlebarContainer.querySelector('[data-tg-tab="fleet"]');

    // 1. 默认 'all'：顶栏 Tab、右侧轻量概览卡、Jump 按钮、输入框触发器全部显示
    await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard') !== null);
    assert.equal(ctxBtn.hidden, false);
    assert.ok(dom.msg2.querySelector('.tg-ctx-jump-btn'));
    assert.ok(composerCard.querySelector('.tg-ctx-modal-trigger'));

    // 2. 透传新设置（overviewAutoSteps=2 -> 自动切换丝带总览，defaultToolSort='count'，defaultFileSort='lines'）
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          contextPlacement: 'all',
          overviewAutoSteps: 2,
          defaultDeltaBase: 'step',
          defaultToolSort: 'count',
          defaultFileSort: 'lines',
          contextJumpEnabled: true,
          contextModalShortcut: 'Alt+Shift+C'
        }
      }
    });
    assert.ok(
      composerCard.querySelector('.tg-ctx-modal-trigger').getAttribute('title').includes('Alt+Shift+C'),
      '输入框触发按钮 title 应随 contextModalShortcut 实时更新'
    );

    ctrl.setActiveTab('context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane.querySelector('.tg-ctx-ribbon-wrap') !== null);
    const toolItems = [...contextPane.querySelectorAll('.tg-ctx-tool-summary-item')];
    assert.ok(toolItems.length >= 2);
    assert.ok(toolItems[0].textContent.includes('run_command'), 'defaultToolSort=count 应将调用次数最多的 run_command 排在首位');
    const fileRows = [...contextPane.querySelectorAll('.tg-ctx-file-row')];
    assert.ok(fileRows.length >= 2);
    assert.ok(fileRows[0].textContent.includes('b.ts'), 'defaultFileSort=lines 应将增删行数最多的 b.ts 排在首位');

    // 3. 'tab' 态：保留顶栏 Tab 与 Jump，卸载右侧轻量概览卡
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, sessionTabsEnabled: true, contextPlacement: 'tab' }
      }
    });
    assert.equal(ctxBtn.hidden, false);
    assert.equal(dom.overviewPanel.querySelector('.tg-ctx-ovcard'), null, 'tab 态必须卸载右侧轻量概览卡');
    assert.ok(dom.msg2.querySelector('.tg-ctx-jump-btn'));

    // 4. 'sidebar' 态：隐藏顶栏 Context Tab（当前在 context 自动切回 chat），保留右侧概览卡与 Jump
    assert.equal(ctrl.getActiveTab(), 'context');
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, sessionTabsEnabled: true, contextPlacement: 'sidebar' }
      }
    });
    assert.equal(ctxBtn.hidden, true, 'sidebar 态必须隐藏顶栏上下文 Tab');
    assert.equal(ctrl.getActiveTab(), 'chat', '切到 sidebar 态若原在 context Tab 必须自动切回对话');
    assert.equal(overlay.style.display, 'none');
    await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard') !== null);
    assert.ok(dom.msg2.querySelector('.tg-ctx-jump-btn'));

    // 5. 'hide' 态：隐藏 Context Tab、右侧概览卡、Jump 与输入框触发器，但 fleetTabVisibility 保持独立
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          contextPlacement: 'hide',
          fleetTabVisibility: 'always'
        }
      }
    });
    assert.equal(ctxBtn.hidden, true);
    assert.equal(fleetBtn.hidden, false, 'fleetTabVisibility 必须独立于 contextPlacement=hide');
    assert.equal(dom.overviewPanel.querySelector('.tg-ctx-ovcard'), null);
    assert.equal(dom.msg2.querySelector('.tg-ctx-jump-btn'), null);
    assert.equal(composerCard.querySelector('.tg-ctx-modal-trigger'), null);

    // 6. 恢复 'all'，验证 Fleet onOpenContextTab（跨会话跳转直入目标会话上下文视图）
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, sessionTabsEnabled: true, contextPlacement: 'all', resetTabOnConversationChange: true }
      }
    });
    ctrl.setActiveTab('fleet');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-1"]') !== null);
    fleetPane.querySelector('[data-member-id="conv-child-1"]').click();
    const openCtxBtn = await waitFor(() => fleetPane.querySelector('[data-tg-ctx-agent-action="open-context"]'));
    openCtxBtn.click();
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-child-1');
    assert.equal(ctrl.getActiveTab(), 'context', 'Fleet onOpenContextTab 导航跨会话后应直入目标会话上下文 Tab');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-child-1'));
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Phase 4: 右侧 Overview 轻量概览卡渲染、localStorage 容错、4 快捷跳链与 Split View 零串扰', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-ov', withTitlebarAnchor: true, withOverviewHost: true });

  // 制造禁用抛错的 localStorage 验证容错
  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('SecurityError'); }
  };

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') return createPhase4FleetResponse(msg.params.conversationId);
    return undefined;
  }, { localStorage: throwingStorage });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const ovCard = await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard'));
    await waitFor(() => ovCard.querySelector('.tg-ctx-ovcard-meter') !== null);

    // 验证不破坏 dev-servers 兄弟卡片
    await waitFor(() => dom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]') !== null);
    assert.ok(ovCard.textContent.includes('上下文'));
    assert.ok(ovCard.textContent.includes('已使用 56%'));
    assert.ok(ovCard.textContent.includes('56k / 100k'));
    assert.ok(ovCard.textContent.includes('可用空间'));
    assert.ok(ovCard.textContent.includes('44k'));
    assert.ok(ovCard.textContent.includes('44.0%'));
    assert.ok(ovCard.textContent.includes('85.7%'));
    assert.ok(ovCard.textContent.includes('$0.042'));
    assert.ok(ovCard.querySelector('.tg-ctx-ovcard-drop-dot'), '有异常掉缓存时应渲染红点');
    assert.equal(ovCard.querySelectorAll('.tg-ctx-ovcard-bar').length, 0, '概览区块不应再渲染近 10 步微柱');
    assert.equal(ovCard.querySelector('.tg-ctx-ovcard-spark'), null, '概览区块不应再渲染微柱容器');
    assert.equal(ovCard.querySelector('.tg-ctx-ovcard-expand-btn'), null, '概览区块底部不应再渲染大按钮');

    const trackSegs = ovCard.querySelectorAll('.tg-ctx-ovcard-seg');
    assert.equal(trackSegs.length, 5, '多段彩色进度条应渲染全部 5 个非空分段');
    assert.equal(trackSegs[0].classList.contains('tg-ctx-tone-cyan'), true);
    const segRows = ovCard.querySelectorAll('[data-tg-ovcard-seg]');
    assert.equal(segRows.length, 5);
    assert.ok(segRows[2].querySelector('.tg-ctx-has-detail'), '含 detail 的分段应带虚线下划线标记');
    assert.ok(segRows[3].querySelector('.tg-ctx-has-detail'), '含 children 的分段应带虚线下划线标记');
    assert.ok(segRows[3].getAttribute('title').includes('规则 4,500'));

    // 折叠态切换在 localStorage 抛错时仍正常生效
    const toggleBtn = ovCard.querySelector('[data-tg-ovcard-action="toggle"]');
    const bodyEl = ovCard.querySelector('.tg-ctx-ovcard-body');
    assert.equal(bodyEl.hidden, false);
    toggleBtn.click();
    assert.equal(ovCard.querySelector('.tg-ctx-ovcard-body').hidden, true);
    ovCard.querySelector('[data-tg-ovcard-action="toggle"]').click();
    assert.equal(ovCard.querySelector('.tg-ctx-ovcard-body').hidden, false);

    // 点击分段行直达 browser；头部展开图标可进入完整上下文视图
    ovCard.querySelector('[data-tg-ovcard-seg="tools"]').click();
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane.getAttribute('data-tg-focus-section') === 'browser');
    assert.equal(ctrl.getActiveTab(), 'context');

    ctrl.setActiveTab('chat');
    ovCard.querySelector('[data-tg-ovcard-action="expand"]').click();
    assert.equal(ctrl.getActiveTab(), 'context');

    // 4 快捷按钮语义跳转（all 态：工具->browser、命令->commands、技能->events、子代理->fleet）
    ovCard.querySelector('[data-tg-ovcard-jump="commands"]').click();
    await waitFor(() => contextPane.getAttribute('data-tg-focus-section') === 'commands');
    assert.equal(ctrl.getActiveTab(), 'context');

    ovCard.querySelector('[data-tg-ovcard-jump="skills"]').click();
    await waitFor(() => contextPane.getAttribute('data-tg-focus-section') === 'events');

    ovCard.querySelector('[data-tg-ovcard-jump="tools"]').click();
    await waitFor(() => contextPane.getAttribute('data-tg-focus-section') === 'browser');

    ovCard.querySelector('[data-tg-ovcard-jump="subagents"]').click();
    assert.equal(ctrl.getActiveTab(), 'fleet');

    // 切到 sidebar 态：点击命令快捷钮打开居中 ContextModal 并定位 commands
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextPlacement: 'sidebar' } }
    });
    const ovCard2 = await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard'));
    await waitFor(() => ovCard2.querySelector('[data-tg-ovcard-jump="commands"]') !== null);
    ovCard2.querySelector('[data-tg-ovcard-jump="commands"]').click();
    const modalHost = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    const modalCtxPane = modalHost.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => modalCtxPane.getAttribute('data-tg-focus-section') === 'commands');
    ctrl.closeContextModal();
  } finally {
    sandbox.__tiangongNative.dispose();
  }

  // Split View 聚焦无 Overview 的分屏 2 时严禁把概览卡挂载到分屏 1
  const dom2 = createSessionTabsMockDom({ pathname: '/c/conv-sp1', withTitlebarAnchor: true, withOverviewHost: true });
  const splitPane1 = dom2.documentObj.createElement('div');
  splitPane1.appendChild(dom2.titlebarContainer);
  splitPane1.appendChild(dom2.overviewPanelHost);
  dom2.rootEl.appendChild(splitPane1);

  const splitPane2 = dom2.documentObj.createElement('div');
  const pane2Titlebar = dom2.documentObj.createElement('div');
  const pane2More = dom2.documentObj.createElement('button');
  pane2More.setAttribute('data-testid', 'titlebar-more-actions');
  pane2Titlebar.appendChild(pane2More);
  const pane2Host = dom2.documentObj.createElement('div');
  pane2Host.setAttribute('data-testid', 'overview-panel-host');
  const pane2Chat = dom2.documentObj.createElement('div');
  const pane2Input = dom2.documentObj.createElement('textarea');
  pane2Input.setAttribute('aria-label', 'Message input');
  pane2Input.__reactFiber$sp2 = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
  pane2Chat.appendChild(pane2Input);
  pane2Host.appendChild(pane2Chat);
  splitPane2.appendChild(pane2Titlebar);
  splitPane2.appendChild(pane2Host);
  dom2.rootEl.appendChild(splitPane2);
  dom2.setSummaries({ 'conv-sp1': { title: 'P1', status: 1 }, 'conv-sp2': { title: 'P2', status: 1 } });

  const { sandbox: sb2 } = runSandbox(dom2, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    await waitFor(() => dom2.overviewPanel.querySelector('.tg-ctx-ovcard') !== null);
    for (const fn of dom2.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Input });
    assert.equal(sb2.__tiangongNative.sessionTabs.getCurrentConversationId(), 'conv-sp2');
    assert.equal(dom2.overviewPanel.querySelector('.tg-ctx-ovcard'), null, 'Split View 分屏 2 无 Overview 时不得残留挂载在分屏 1');
    assert.equal(dom2.localStorageObj.getItem('tiangong:ctx-ovcard-folded'), null);
  } finally {
    sb2.__tiangongNative.dispose();
  }
});

test('Phase 4: 聊天流 Context Jump 幂等挂载、Fiber/序号双定位、sidebar 呼出浮层与开关关闭清理', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-jump', withTitlebarAnchor: true, withOverviewHost: true });

  // 第二条助手回复挂 Fiber stepIndex=3，第一条 dom.msg2 无 Fiber（走序号映射 -> stepIndex 1）
  const msg3 = dom.documentObj.createElement('div');
  msg3.setAttribute('data-testid', 'agent-response');
  msg3.textContent = '第二条带有 Fiber 的助手回复';
  msg3.__reactFiber$msg3 = { memoizedProps: { stepIndex: 3 }, return: null };
  dom.messageList.appendChild(msg3);
  const initialMsgChildrenCount = dom.messageList.children.length;

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const j1 = dom.msg2.querySelector('[data-tg-ctx-jump="1"]');
    const j2 = msg3.querySelector('[data-tg-ctx-jump="1"]');
    assert.ok(j1 && j2, '应为每条 agent-response 幂等挂载 Jump 按钮');
    assert.equal(dom.messageList.children.length, initialMsgChildrenCount, '不得改动或重排原生 messageList 子节点');

    // 多次触发 sync 保持幂等不重复挂载
    sandbox.__tiangongNative.refresh();
    assert.equal(dom.msg2.querySelectorAll('[data-tg-ctx-jump="1"]').length, 1);
    assert.equal(msg3.querySelectorAll('[data-tg-ctx-jump="1"]').length, 1);

    // 点击无 Fiber 的第 1 条回复 Jump -> 通过序号映射定位到 stepIndex=1
    j1.click();
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => {
      const highlighted = [...contextPane.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#1');
    });

    // 切到 sidebar 模式并点击带 Fiber stepIndex=3 的第 2 条回复 Jump -> 打开居中 ContextModal 并高亮 #3
    ctrl.setActiveTab('chat');
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextPlacement: 'sidebar' } }
    });
    msg3.querySelector('[data-tg-ctx-jump="1"]').click();
    const modalHost = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    await waitFor(() => {
      const highlighted = [...modalHost.shadowRoot.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
    ctrl.closeContextModal();

    // 关闭 contextJumpEnabled 开关 -> 彻底清理全部注入按钮
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextJumpEnabled: false } }
    });
    assert.equal(dom.chatPane.querySelectorAll('.tg-ctx-jump-btn').length, 0);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
  assert.equal(dom.documentObj.querySelectorAll('.tg-ctx-jump-btn').length, 0);
});

test('Phase 4: 快捷键与 .surface-composer-card 按钮唤起居中 ContextModal、内嵌预览 Escape 分级关闭与切会话/dispose 清理', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-modal', withTitlebarAnchor: true, withOverviewHost: true });
  const composerCard = dom.documentObj.createElement('div');
  composerCard.className = 'surface-composer-card';
  dom.composer.remove();
  composerCard.appendChild(dom.composer);
  dom.chatPane.appendChild(composerCard);

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.previewFile') {
      return {
        schemaVersion: 1,
        ok: true,
        path: 'D:/Demo Workspace/src/b.ts',
        displayPath: 'src/b.ts',
        name: 'b.ts',
        kind: 'code',
        language: 'typescript',
        mimeType: 'text/plain',
        bytes: 42,
        lineCount: 1,
        truncated: false,
        content: 'export const ok = true;'
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const triggerBtn = composerCard.querySelector('.tg-ctx-modal-trigger');
    assert.ok(triggerBtn, '应在 .surface-composer-card 内挂载极简触发按钮');
    assert.equal(triggerBtn.getAttribute('title'), '打开上下文快捷视图 (Ctrl+Alt+K)');

    // 1. 通过默认 Ctrl+Alt+K（兼容大小写与 target）打开居中 Modal
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'k', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, target: dom.composer, preventDefault() {}, stopPropagation() {} });
    }
    const modalHost = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    assert.ok(modalHost.shadowRoot);
    assert.equal(ctrl.getState().modalOpen, true);
    assert.ok(
      modalHost.shadowRoot.querySelector('.tg-ctx-modal-dialog.tg-ctx-modal-compact'),
      '快捷键唤起居中 ContextModal 应默认以紧凑精简模式打开'
    );

    // 2. 在 Modal 内打开文件预览抽屉，验证 Escape 优先关闭内层抽屉，第二次 Escape 再关闭 Modal
    ctrl.openPreviewDrawer({ kind: 'file', title: 'b.ts', conversationId: 'conv-modal', filePath: 'src/b.ts' });
    const modalDrawer = modalHost.shadowRoot.querySelector('.tg-drawer');
    await waitFor(() => modalDrawer.querySelector('.tg-drawer-line') !== null);
    assert.equal(modalDrawer.classList.contains('is-open'), true);

    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(modalDrawer.classList.contains('is-open'), false, '首次 Escape 应先关闭 Modal 内层抽屉');
    assert.equal(ctrl.getState().modalOpen, true, '首次 Escape 不应直接关闭整个 Modal');

    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false, '第二次 Escape 应关闭 Modal 并销毁挂载');
    assert.equal(dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'), null);

    // 3. 点击触发按钮打开并点击遮罩关闭
    triggerBtn.click();
    const modalHost2 = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    const backdrop2 = modalHost2.shadowRoot.querySelector('.tg-ctx-modal-backdrop');
    for (const fn of backdrop2.listeners.get('click') || []) {
      fn({ target: backdrop2 });
    }
    assert.equal(ctrl.getState().modalOpen, false);

    // 4. 快捷键再次切换开关 & 切会话自动卸载释放
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'K', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, true);
    dom.historyObj.pushState({}, '', '/c/conv-modal-next');
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-modal-next');
    assert.equal(ctrl.getState().modalOpen, false, '切会话时必须自动关闭并卸载 ContextModal');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
  assert.equal(dom.docListeners.get('keydown')?.size || 0, 0, 'dispose 后必须彻底移除 doc keydown 监听');
  assert.equal(dom.documentObj.querySelectorAll('.tg-ctx-modal-trigger').length, 0);
  assert.equal(dom.body.querySelectorAll('[data-tiangong-root="session-ctx-modal"]').length, 0);
});

test('Phase 4: 右侧停靠抽屉升级为完整 AgentInspector，并验证单边失败 Fail-Open 兜底', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-agent-host', withTitlebarAnchor: true, withOverviewHost: true });
  let failFleet = false;
  let failSession = false;

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') {
      if (failFleet) throw new Error('fleet unavailable');
      return createPhase4FleetResponse(msg.params.conversationId);
    }
    if (msg.method === 'insights.session') {
      if (failSession) throw new Error('session unavailable');
      return createPhase4RichSessionResponse(msg.params.conversationId);
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.openPreviewDrawer({
      kind: 'agent',
      title: 'worker-1',
      conversationId: 'conv-agent-host',
      targetConversationId: 'conv-child-1'
    });
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const drawer = overlay.shadowRoot.querySelector('.tg-drawer');

    // 1. 正常双源并行拉取：渲染完整 AgentInspector（含任务、消息、步骤、事件及查看上下文/跳转按钮）
    const inspector = await waitFor(() => drawer.querySelector('.tg-ctx-agent-inspector'));
    await waitFor(() => inspector.textContent.includes('实施 Phase 4 入口') && inspector.textContent.includes('第二条助手回复'));
    assert.ok(inspector.textContent.includes('派发 Phase 4 任务'));
    assert.ok(inspector.textContent.includes('src/sidecar/session-tabs.js'));
    assert.ok(inspector.querySelector('[data-tg-ctx-agent-action="open-context"]'));
    assert.ok(inspector.querySelector('[data-tg-ctx-agent-action="jump-session"]'));

    // 点击「查看上下文」应关闭抽屉、导航至 conv-child-1 并直接切入其上下文视图
    inspector.querySelector('[data-tg-ctx-agent-action="open-context"]').click();
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-child-1');
    assert.equal(ctrl.getActiveTab(), 'context');
    assert.equal(drawer.classList.contains('is-open'), false);

    // 2. 单边 insights.fleet 失败 Fail-Open：仅凭 insights.session 仍渲染 AgentInspector
    failFleet = true;
    failSession = false;
    ctrl.openPreviewDrawer({
      kind: 'agent',
      title: 'worker-only-session',
      conversationId: 'conv-child-1',
      targetConversationId: 'conv-child-2'
    });
    const ins2 = await waitFor(() => drawer.querySelector('.tg-ctx-agent-inspector'));
    await waitFor(() => ins2.textContent.includes('第二条助手回复'));

    // 3. 单边 insights.session 失败 Fail-Open：仅凭 insights.fleet 仍渲染 AgentInspector
    failFleet = false;
    failSession = true;
    ctrl.openPreviewDrawer({
      kind: 'agent',
      title: 'worker-only-fleet',
      conversationId: 'conv-agent-host',
      targetConversationId: 'conv-child-1'
    });
    const ins3 = await waitFor(() => drawer.querySelector('.tg-ctx-agent-inspector'));
    await waitFor(() => ins3.textContent.includes('实施 Phase 4 入口'));

    // 4. 双边均失败：显示友好错误与跳转按钮
    failFleet = true;
    failSession = true;
    ctrl.openPreviewDrawer({
      kind: 'agent',
      title: 'worker-broken',
      conversationId: 'conv-agent-host',
      targetConversationId: 'conv-child-9'
    });
    await waitFor(() => drawer.querySelector('.tg-drawer-error') !== null);
    assert.ok(drawer.querySelector('[data-tg-drawer-action="jump-conversation"]'));
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Phase 4 R1 回归: ovcard 在途卸载重挂恢复、subagents 按钮实时同步与连续跳链高亮单选', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-r1-ov', withTitlebarAnchor: true, withOverviewHost: true });

  let ovCardReqCount = 0;
  let resolvePendingCard = null;
  const cardPayload = createPhase4OverviewCardResponse('conv-r1-ov');
  cardPayload.counts.subagents = 0;

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') {
      ovCardReqCount += 1;
      if (ovCardReqCount === 1) {
        return new Promise((resolve) => {
          resolvePendingCard = resolve;
        });
      }
      return cardPayload;
    }
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') return createPhase4FleetResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ovCard1 = await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard'));
    assert.equal(ovCardReqCount, 1);
    assert.ok(ovCard1.textContent.includes('正在加载上下文'));

    // 1. 在途期间切至 tab 卸载 ovcard，随后旧 Promise 才 resolve，再切回 all 必须重新拉取并完成渲染
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextPlacement: 'tab' } }
    });
    assert.equal(dom.overviewPanel.querySelector('.tg-ctx-ovcard'), null);
    resolvePendingCard({ ...cardPayload, fillPct: 11.1 });
    await new Promise((r) => setTimeout(r, 40));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextPlacement: 'all' } }
    });
    const ovCard2 = await waitFor(() => dom.overviewPanel.querySelector('.tg-ctx-ovcard'));
    await waitFor(() => ovCardReqCount >= 2 && ovCard2.querySelector('.tg-ctx-ovcard-meter') !== null);
    assert.ok(ovCard2.textContent.includes('已使用 56%'));

    // 2. subagents=0 时按钮随 fleetTabVisibility 三态实时更新
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, contextPlacement: 'all', fleetTabVisibility: 'when-children' }
      }
    });
    const subBtnWhen = ovCard2.querySelector('[data-tg-ovcard-jump="subagents"]');
    assert.equal(subBtnWhen.disabled, true);
    assert.ok(subBtnWhen.getAttribute('title').includes('暂无子代理'));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, contextPlacement: 'all', fleetTabVisibility: 'always' }
      }
    });
    assert.equal(ovCard2.querySelector('[data-tg-ovcard-jump="subagents"]').disabled, false);

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, contextPlacement: 'all', fleetTabVisibility: 'hidden' }
      }
    });
    const subBtnHidden = ovCard2.querySelector('[data-tg-ovcard-jump="subagents"]');
    assert.equal(subBtnHidden.disabled, true);
    assert.ok(subBtnHidden.getAttribute('title').includes('隐藏'));

    // 3. 连续跳 commands -> events 仅单张卡片保留 is-highlighted
    ovCard2.querySelector('[data-tg-ovcard-jump="commands"]').click();
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane.querySelectorAll('.tg-ctx-card.is-highlighted').length === 1);
    const firstHighlightedTitle = contextPane.querySelector('.tg-ctx-card.is-highlighted .tg-ctx-card-title')?.textContent || '';

    ovCard2.querySelector('[data-tg-ovcard-jump="skills"]').click();
    await waitFor(() => {
      const active = contextPane.querySelectorAll('.tg-ctx-card.is-highlighted');
      return active.length === 1 && active[0].querySelector('.tg-ctx-card-title')?.textContent !== firstHighlightedTitle;
    });
    assert.equal(contextPane.querySelectorAll('.tg-ctx-card.is-highlighted').length, 1);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Phase 4 R1 回归: 无关配置变更不重置排序、hide 态屏蔽 Modal/快捷键、repeat 过滤与孤儿触发器重绑', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-r1-settings', withTitlebarAnchor: true, withOverviewHost: true });
  const composerCard = dom.documentObj.createElement('div');
  composerCard.className = 'surface-composer-card';
  dom.composer.remove();
  composerCard.appendChild(dom.composer);
  dom.chatPane.appendChild(composerCard);

  // 预埋无任何 click 监听的孤儿触发按钮
  const orphanTrigger = dom.documentObj.createElement('button');
  orphanTrigger.type = 'button';
  orphanTrigger.className = 'tg-ctx-modal-trigger';
  orphanTrigger.setAttribute('data-tiangong-root', 'session-ctx-modal-trigger');
  composerCard.appendChild(orphanTrigger);

  const sessionPayload = createPhase4RichSessionResponse('conv-r1-settings');
  sessionPayload.stats.toolSummary.push({
    name: 'apply_patch',
    source: '内置',
    count: 1,
    errorCount: 0,
    estimatedTokens: 100,
    sampleArgKeys: ['Path']
  });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return sessionPayload;
    if (msg.method === 'insights.fleet') return createPhase4FleetResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    // 1. 孤儿触发按钮必须被替换并能正常弹出 Modal
    assert.equal(orphanTrigger.parentNode, null, '旧实例孤儿触发按钮必须被移除');
    const freshTrigger = composerCard.querySelector('[data-tiangong-root="session-ctx-modal-trigger"]');
    assert.ok(freshTrigger && freshTrigger !== orphanTrigger);
    freshTrigger.click();
    await waitFor(() => ctrl.getState().modalOpen === true);

    // 2. Modal 打开态调用 setActiveTab('context') 必须同步关闭 Modal
    ctrl.setActiveTab('context');
    assert.equal(ctrl.getState().modalOpen, false, '切入 context Tab 必须关闭顶层 ContextModal');
    assert.equal(ctrl.getActiveTab(), 'context');

    // 3. 手动切工具排序为 name 后，推送无关设置变更不得覆写排序
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    const nameSortBtn = await waitFor(() => contextPane.querySelector('[data-tool-sort="name"]'));
    nameSortBtn.click();
    await waitFor(() => contextPane.querySelector('[data-tool-sort="name"]')?.getAttribute('aria-pressed') === 'true');
    assert.ok(contextPane.querySelectorAll('.tg-ctx-tool-summary-item')[0].textContent.includes('apply_patch'));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextJumpEnabled: false } }
    });
    assert.equal(contextPane.querySelector('[data-tool-sort="name"]')?.getAttribute('aria-pressed'), 'true');
    assert.ok(contextPane.querySelectorAll('.tg-ctx-tool-summary-item')[0].textContent.includes('apply_patch'));

    // 4. repeat:true 快捷键不触发 toggle；打开态切 contextPlacement='hide' 自动关闭且不再弹出
    ctrl.setActiveTab('chat');
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'k', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, repeat: true, preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false, 'repeat:true 长按快捷键不得触发开关');

    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'k', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, repeat: false, preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, true);

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: { enabled: true, globalEnabled: true, insights: { enabled: true, contextPlacement: 'hide', fleetTabVisibility: 'always' } }
    });
    assert.equal(ctrl.getState().modalOpen, false, '切到 hide 态必须自动关闭已打开的 Modal');
    assert.equal(dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'), null);

    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'k', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, repeat: false, preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false, 'hide 态下按快捷键不得再弹出 Modal');

    // 5. hide 态下从编队显式点击「查看上下文」打开 Modal 后，后续 sync/refresh 不得误关，Escape 可正常关闭
    ctrl.setActiveTab('fleet');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-1"]') !== null);
    fleetPane.querySelector('[data-member-id="conv-child-1"]').click();
    const openCtxBtn = await waitFor(() => fleetPane.querySelector('[data-tg-ctx-agent-action="open-context"]'));
    openCtxBtn.click();
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-child-1' && ctrl.getState().modalOpen === true);
    sandbox.__tiangongNative.refresh();
    assert.equal(ctrl.getState().modalOpen, true, 'hide 态显式打开的 ContextModal 在后续 refresh 中不得被秒关');
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false, 'Escape 应正常关闭 hide 态下显式打开的 Modal');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Phase 4 R1 回归: Fiber 祖先 index/getter 抛错隔离、旧缓存失效重定位与 AgentInspector 去重稳定', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // 场景 1a（无抛错）：自身 memoizedProps 为空，遍历到 hops===1 父级 Fiber 含 props.index:0 时必须忽略并命中 #3
  const dom1a = createSessionTabsMockDom({ pathname: '/c/conv-r1-fiber-hops', withTitlebarAnchor: true, withOverviewHost: true });
  const msgNoThrow = dom1a.documentObj.createElement('div');
  msgNoThrow.setAttribute('data-testid', 'agent-response');
  msgNoThrow.textContent = '第 2 条助手回复（hops=1 父级含 index:0）';
  msgNoThrow.__reactFiber$noThrow = { memoizedProps: {}, return: { memoizedProps: { index: 0 }, return: null } };
  dom1a.messageList.appendChild(msgNoThrow);

  const { sandbox: sb1a } = runSandbox(dom1a, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const jNoThrow = await waitFor(() => msgNoThrow.querySelector('[data-tg-ctx-jump="1"]'));
    jNoThrow.click();
    const overlay1a = dom1a.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane1a = overlay1a.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => {
      const highlighted = [...contextPane1a.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
  } finally {
    sb1a.__tiangongNative.dispose();
  }

  // 场景 1b（抛错 Fail-Open）：节点 stepIndex getter 抛错时不中断点击，安全回退序号映射命中 #3
  const dom1b = createSessionTabsMockDom({ pathname: '/c/conv-r1-fiber-throw', withTitlebarAnchor: true, withOverviewHost: true });
  const msgThrow = dom1b.documentObj.createElement('div');
  msgThrow.setAttribute('data-testid', 'agent-response');
  msgThrow.textContent = '第 2 条助手回复（getter 抛错）';
  const throwingProps = {};
  Object.defineProperty(throwingProps, 'stepIndex', {
    enumerable: true,
    get() {
      throw new Error('simulated fiber getter error');
    }
  });
  msgThrow.__reactFiber$bad = { memoizedProps: throwingProps, return: null };
  dom1b.messageList.appendChild(msgThrow);

  const { sandbox: sb1b } = runSandbox(dom1b, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const jThrow = await waitFor(() => msgThrow.querySelector('[data-tg-ctx-jump="1"]'));
    jThrow.click();
    const overlay1b = dom1b.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane1b = overlay1b.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => {
      const highlighted = [...contextPane1b.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
  } finally {
    sb1b.__tiangongNative.dispose();
  }

  // 场景 2：旧缓存仅 1 条回复，切回 chat 新增第 2 条回复并派发 insights-updated 后点第 2 条 Jump 高亮新步骤 #3
  const dom2 = createSessionTabsMockDom({ pathname: '/c/conv-r1-cache', withTitlebarAnchor: true, withOverviewHost: true });
  const oneReplyPayload = createPhase4RichSessionResponse('conv-r1-cache');
  oneReplyPayload.steps = oneReplyPayload.steps.slice(0, 2);
  let useTwoReplies = false;

  const { sandbox: sb2 } = runSandbox(dom2, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') {
      return useTwoReplies
        ? createPhase4RichSessionResponse(msg.params.conversationId)
        : oneReplyPayload;
    }
    return undefined;
  });

  try {
    const ctrl2 = sb2.__tiangongNative.sessionTabs;
    ctrl2.setActiveTab('context');
    const overlay2 = dom2.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane2 = overlay2.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane2.querySelectorAll('.tg-ctx-cat-group').length >= 1);

    ctrl2.setActiveTab('chat');
    useTwoReplies = true;
    const msgNew = dom2.documentObj.createElement('div');
    msgNew.setAttribute('data-testid', 'agent-response');
    msgNew.textContent = '新到达的第 2 条回复';
    dom2.messageList.appendChild(msgNew);
    dom2.triggerMutations([{ target: dom2.messageList }]);

    sb2.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { conversationId: 'conv-r1-cache' }
    });

    const jNew = await waitFor(() => msgNew.querySelector('[data-tg-ctx-jump="1"]'));
    jNew.click();
    await waitFor(() => {
      const highlighted = [...contextPane2.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
  } finally {
    sb2.__tiangongNative.dispose();
  }

  // 场景 3：fleet 先成功而 session 延迟失败时，.tg-ctx-agent-inspector DOM 引用保持不变
  const dom3 = createSessionTabsMockDom({ pathname: '/c/conv-r1-agent', withTitlebarAnchor: true, withOverviewHost: true });
  let sessionFailed = false;
  const { sandbox: sb3 } = runSandbox(dom3, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') return createPhase4FleetResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') {
      return new Promise((_resolve, reject) => {
        setTimeout(() => {
          sessionFailed = true;
          reject(new Error('delayed session failure'));
        }, 60);
      });
    }
    return undefined;
  });

  try {
    const ctrl3 = sb3.__tiangongNative.sessionTabs;
    ctrl3.openPreviewDrawer({
      kind: 'agent',
      title: 'worker-1',
      conversationId: 'conv-r1-agent',
      targetConversationId: 'conv-child-1'
    });
    const overlay3 = dom3.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const drawer3 = overlay3.shadowRoot.querySelector('.tg-drawer');
    const insRef = await waitFor(() => drawer3.querySelector('.tg-ctx-agent-inspector'));
    await waitFor(() => sessionFailed === true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      drawer3.querySelector('.tg-ctx-agent-inspector'),
      insRef,
      'fleet 已渲染且 session 失败时不得无谓重绘销毁 AgentInspector DOM'
    );
  } finally {
    sb3.__tiangongNative.dispose();
  }
});

test('Phase 4 Final 回归: 待刷新态 Fiber/API 正序号跳新步、分段空态兜底、孤儿 Jump 重绑与全家族成员数保护', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // 场景 1a：旧缓存 2 步切回 chat，新增带 Fiber stepIndex:3 回复并派发 insights-updated，点 Jump 等新数据高亮 #3 且无未找到提示
  const domA = createSessionTabsMockDom({ pathname: '/c/conv-fin-fiber', withTitlebarAnchor: true, withOverviewHost: true });
  const twoStepsA = createPhase4RichSessionResponse('conv-fin-fiber');
  twoStepsA.steps = twoStepsA.steps.slice(0, 2);
  let useRichA = false;

  const { sandbox: sbA } = runSandbox(domA, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') {
      if (!useRichA) return twoStepsA;
      return new Promise((resolve) => {
        setTimeout(() => resolve(createPhase4RichSessionResponse(msg.params.conversationId)), 30);
      });
    }
    return undefined;
  });

  try {
    const ctrlA = sbA.__tiangongNative.sessionTabs;
    ctrlA.setActiveTab('context');
    const overlayA = domA.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPaneA = overlayA.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPaneA.querySelectorAll('.tg-ctx-cat-group').length >= 1);

    ctrlA.setActiveTab('chat');
    useRichA = true;
    const msgFiber3 = domA.documentObj.createElement('div');
    msgFiber3.setAttribute('data-testid', 'agent-response');
    msgFiber3.textContent = '新到达带 Fiber stepIndex:3 的回复';
    msgFiber3.__reactFiber$step3 = { memoizedProps: { stepIndex: 3 }, return: null };
    domA.messageList.appendChild(msgFiber3);
    domA.triggerMutations([{ target: domA.messageList }]);

    sbA.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { conversationId: 'conv-fin-fiber' }
    });

    const j3 = await waitFor(() => msgFiber3.querySelector('[data-tg-ctx-jump="1"]'));
    j3.click();
    await waitFor(() => {
      const highlighted = [...contextPaneA.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
    assert.equal(contextPaneA.textContent.includes('未找到步骤'), false, '待刷新态 Fiber Jump 不得在旧数据上残留未找到步骤误报');
  } finally {
    sbA.__tiangongNative.dispose();
  }

  // 场景 1b：旧缓存 2 步切回 chat，派发 insights-updated 后通过 focusStepInContext(3) 跳新步，等新数据高亮 #3 且无未找到提示
  const domB = createSessionTabsMockDom({ pathname: '/c/conv-fin-bar', withTitlebarAnchor: true, withOverviewHost: true });
  const twoStepsB = createPhase4RichSessionResponse('conv-fin-bar');
  twoStepsB.steps = twoStepsB.steps.slice(0, 2);
  let useRichB = false;

  const { sandbox: sbB } = runSandbox(domB, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') {
      if (!useRichB) return twoStepsB;
      return new Promise((resolve) => {
        setTimeout(() => resolve(createPhase4RichSessionResponse(msg.params.conversationId)), 30);
      });
    }
    return undefined;
  });

  try {
    const ctrlB = sbB.__tiangongNative.sessionTabs;
    const ovCardB = await waitFor(() => domB.overviewPanel.querySelector('.tg-ctx-ovcard'));
    await waitFor(() => ovCardB.querySelector('[data-tg-ovcard-seg="tools"]') !== null);

    ctrlB.setActiveTab('context');
    const overlayB = domB.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPaneB = overlayB.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPaneB.querySelectorAll('.tg-ctx-cat-group').length >= 1);

    ctrlB.setActiveTab('chat');
    useRichB = true;
    sbB.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { conversationId: 'conv-fin-bar' }
    });

    ctrlB.focusStepInContext(3, 'browser');
    await waitFor(() => {
      const highlighted = [...contextPaneB.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });
    assert.equal(contextPaneB.textContent.includes('未找到步骤'), false, '待刷新态聚焦新步骤不得在旧数据上残留未找到步骤误报');
  } finally {
    sbB.__tiangongNative.dispose();
  }

  // 场景 2 & 3：孤儿 Jump 按钮替换重绑、分段空态/非法 tone 安全兜底与全家族 fleetMemberCount 不被局部 subCount 缩减
  const domC = createSessionTabsMockDom({ pathname: '/c/conv-fin-misc', withTitlebarAnchor: true, withOverviewHost: true });
  const orphanJump = domC.documentObj.createElement('button');
  orphanJump.type = 'button';
  orphanJump.className = 'tg-ctx-jump-btn';
  orphanJump.setAttribute('data-tiangong-root', 'session-ctx-jump');
  orphanJump.setAttribute('data-tg-ctx-jump', '1');
  domC.msg2.appendChild(orphanJump);

  let cardFetchCount = 0;
  const fiveMemberFleet = createPhase4FleetResponse('conv-fin-misc');
  for (let i = 2; i <= 4; i++) {
    fiveMemberFleet.members.push({
      ...fiveMemberFleet.members[1],
      conversationId: `conv-child-${i}`,
      agentName: `worker-${i}`,
      displayName: `worker-${i}`,
      title: `worker-${i} 子代理`
    });
  }
  fiveMemberFleet.summary.totalMembers = 5;

  const { sandbox: sbC } = runSandbox(domC, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') {
      cardFetchCount += 1;
      const card = createPhase4OverviewCardResponse(msg.params.conversationId);
      card.counts.subagents = 1;
      card.segments = [
        { key: 'free', label: '可用空间', tone: 'muted', tokens: 44000, sharePct: 44 },
        { key: 'empty', label: '空项', tone: 'evil-tone', tokens: 0, sharePct: 0 }
      ];
      return card;
    }
    if (msg.method === 'insights.fleet') return fiveMemberFleet;
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrlC = sbC.__tiangongNative.sessionTabs;
    // 1. 孤儿 Jump 节点必须被替换重绑，且再次 refresh 保持新节点引用幂等
    assert.equal(orphanJump.parentNode, null, '未在当前实例登记的孤儿 Jump 按钮必须被移除');
    const freshJump = domC.msg2.querySelector('[data-tg-ctx-jump="1"]');
    assert.ok(freshJump && freshJump !== orphanJump);
    sbC.__tiangongNative.refresh();
    assert.equal(domC.msg2.querySelector('[data-tg-ctx-jump="1"]'), freshJump, '本实例已挂载 Jump 按钮在重复同步时必须保持幂等');

    freshJump.click();
    const overlayC = domC.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPaneC = overlayC.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => {
      const highlighted = [...contextPaneC.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#1');
    });

    // 2. 分段空态安全过滤并回退单色进度条，不渲染微柱
    const ovCardC = await waitFor(() => domC.overviewPanel.querySelector('.tg-ctx-ovcard'));
    await waitFor(() => ovCardC.querySelector('.tg-ctx-ovcard-fill') !== null);
    assert.equal(ovCardC.querySelectorAll('.tg-ctx-ovcard-seg').length, 0);
    assert.equal(ovCardC.querySelectorAll('.tg-ctx-ovcard-bar').length, 0);

    // 3. insights.fleet 上报 5 成员后，再触发 ovcard 刷新（subagents: 1），fleetMemberCount 仍保持 5
    ctrlC.setActiveTab('fleet');
    await waitFor(() => ctrlC.getState().badge.fleetMemberCount === 5);
    ctrlC.setActiveTab('chat');
    const prevCardCount = cardFetchCount;
    ovCardC.querySelector('[data-tg-ovcard-action="refresh"]').click();
    await waitFor(() => cardFetchCount > prevCardCount);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      ctrlC.getState().badge.fleetMemberCount,
      5,
      'ovcard 局部 subagents 计数不得缩减 insights.fleet 已知的全家族成员数'
    );
  } finally {
    sbC.__tiangongNative.dispose();
  }
});

test('v2.38.0 适配: 对话快捷按钮挂到时间后方、流式等待不占正文行、输入框按钮紧跟模型选择器同行与 body 主题覆盖同步', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-v238-layout', withTitlebarAnchor: true, withOverviewHost: true });

  // 清空旧简化消息，构造真实 Antigravity 回合 DOM：
  // 1) 已完成回复：turn1 > [agent-response > markdown-root] + [outerRow > [actionRow > Copy/Good/Bad] + <span>4m ago</span>]
  // 2) 正在流式回复：turn2 > [agent-response > markdown-root]（暂无操作栏）
  dom.msg2.remove();
  const turn1 = dom.documentObj.createElement('div');
  const resp1 = dom.documentObj.createElement('div');
  resp1.setAttribute('data-testid', 'agent-response');
  resp1.__reactFiber$r1 = { memoizedProps: { stepIndex: 1 }, return: null };
  const md1 = dom.documentObj.createElement('div');
  md1.setAttribute('data-markdown-root', '');
  md1.textContent = '已完成回复正文';
  resp1.appendChild(md1);

  const outerRow1 = dom.documentObj.createElement('div');
  outerRow1.style.display = 'flex';
  const actionRow1 = dom.documentObj.createElement('div');
  actionRow1.style.display = 'flex';
  const copyBtn = dom.documentObj.createElement('button');
  copyBtn.setAttribute('aria-label', 'Copy');
  const goodBtn = dom.documentObj.createElement('button');
  goodBtn.setAttribute('aria-label', 'Good response');
  const badBtn = dom.documentObj.createElement('button');
  badBtn.setAttribute('aria-label', 'Bad response');
  actionRow1.appendChild(copyBtn);
  actionRow1.appendChild(goodBtn);
  actionRow1.appendChild(badBtn);
  const timeEl1 = dom.documentObj.createElement('span');
  timeEl1.textContent = '4m ago';
  outerRow1.appendChild(actionRow1);
  outerRow1.appendChild(timeEl1);

  turn1.appendChild(resp1);
  turn1.appendChild(outerRow1);
  dom.messageList.appendChild(turn1);

  const turn2 = dom.documentObj.createElement('div');
  const resp2 = dom.documentObj.createElement('div');
  resp2.setAttribute('data-testid', 'agent-response');
  resp2.__reactFiber$r2 = { memoizedProps: { stepIndex: 3 }, return: null };
  const md2 = dom.documentObj.createElement('div');
  md2.setAttribute('data-markdown-root', '');
  md2.textContent = '流式输出中的第二条回复';
  resp2.appendChild(md2);
  turn2.appendChild(resp2);
  dom.messageList.appendChild(turn2);

  // 构造真实输入框卡片：输入区 + 底部横向工具栏（+ / model-selector-trigger / 右侧官方指示器）
  const composerCard = dom.documentObj.createElement('div');
  composerCard.className = 'surface-composer-card';
  composerCard.style.display = 'flex';
  composerCard.style.flexDirection = 'column';
  dom.composer.remove();
  composerCard.appendChild(dom.composer);

  const toolbarRow = dom.documentObj.createElement('div');
  toolbarRow.style.display = 'flex';
  const leftGroup = dom.documentObj.createElement('div');
  leftGroup.style.display = 'flex';
  const addBtn = dom.documentObj.createElement('button');
  addBtn.textContent = '+';
  const modelTrigger = dom.documentObj.createElement('button');
  modelTrigger.setAttribute('data-testid', 'model-selector-trigger');
  modelTrigger.textContent = 'Gemini 4 Neon Extra High';
  const spacerBtn = dom.documentObj.createElement('span');
  spacerBtn.textContent = 'trailing';
  leftGroup.appendChild(addBtn);
  leftGroup.appendChild(modelTrigger);
  leftGroup.appendChild(spacerBtn);
  toolbarRow.appendChild(leftGroup);
  composerCard.appendChild(toolbarRow);
  dom.chatPane.appendChild(composerCard);

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    // 1. 已完成回复的直跳按钮必须挂在时间戳 4m ago 之后，且不得插入 resp1 正文内部
    assert.ok(resp1.querySelector('[data-tg-ctx-jump="1"]') === null, '不得再追加在回复正文下方');
    const j1 = outerRow1.querySelector('[data-tg-ctx-jump="1"]');
    assert.ok(Boolean(j1), '直跳按钮应挂载在含时间戳的操作栏行中');
    assert.ok(timeEl1.nextSibling === j1, '直跳按钮应紧跟在 4m ago 时间节点之后');

    // 2. 流式输出中尚未出现操作栏的第二条回复不得误挂到正文下方
    assert.ok(turn2.querySelector('[data-tg-ctx-jump="1"]') === null, '流式回复未出操作栏时不应提前占行');

    // 流式完成挂出操作栏与时间戳后，同步自动挂到时间后面并精准跳至 stepIndex=3
    const outerRow2 = dom.documentObj.createElement('div');
    outerRow2.style.display = 'flex';
    const good2 = dom.documentObj.createElement('button');
    good2.setAttribute('aria-label', '有帮助');
    const timeEl2 = dom.documentObj.createElement('span');
    timeEl2.textContent = '刚刚';
    outerRow2.appendChild(good2);
    outerRow2.appendChild(timeEl2);
    turn2.appendChild(outerRow2);

    sandbox.__tiangongNative.refresh();
    const j2 = outerRow2.querySelector('[data-tg-ctx-jump="1"]');
    assert.ok(Boolean(j2), '操作栏出现后应自动挂载直跳按钮');
    assert.ok(timeEl2.nextSibling === j2, '中文时间戳「刚刚」后应紧跟直跳按钮');

    j2.click();
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => {
      const highlighted = [...contextPane.querySelectorAll('.tg-ctx-step-row')].find((r) => r.classList.contains('is-highlighted'));
      return highlighted && highlighted.textContent.includes('#3');
    });

    // 3. 对话框快捷按钮必须紧跟 [data-testid="model-selector-trigger"] 右侧同行，不再掉到 composerCard 末尾换行
    const triggerBtn = leftGroup.querySelector('.tg-ctx-modal-trigger');
    assert.ok(Boolean(triggerBtn), '对话框快捷按钮应挂载在模型选择器所在的工具栏行内');
    assert.ok(modelTrigger.nextSibling === triggerBtn, '对话框快捷按钮应紧跟模型选择器右侧同行');
    assert.ok(composerCard.lastChild === toolbarRow, '不得再直接追加在 .surface-composer-card 末尾撑高输入框');

    // 重复刷新保持位置与节点引用幂等，不重复移动
    sandbox.__tiangongNative.refresh();
    assert.ok(modelTrigger.nextSibling === triggerBtn);
    assert.equal(leftGroup.querySelectorAll('.tg-ctx-modal-trigger').length, 1);

    // 4. body data-theme 变更（插件主题预览 overlay）能驱动覆层主题同步
    dom.body.setAttribute('data-theme', 'dark');
    sandbox.__tiangongNative.refresh();
    assert.equal(overlay.getAttribute('data-theme'), 'dark');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('弹层/抽屉焦点归还（1）：ContextModal 单级归还、多层 Shadow DOM 触发源、重复打开不覆写与搜索框保焦', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-focus-modal', withTitlebarAnchor: true, withOverviewHost: true });

  const composerCard = dom.documentObj.createElement('div');
  composerCard.className = 'surface-composer-card';
  dom.composer.remove();
  composerCard.appendChild(dom.composer);
  dom.chatPane.appendChild(composerCard);

  // 构造双层嵌套 Shadow DOM 外部触发器：outerHost -> outerShadow -> innerHost -> innerShadow -> shadowTriggerBtn
  const outerHost = dom.documentObj.createElement('div');
  const outerShadow = outerHost.attachShadow({ mode: 'open' });
  const innerHost = dom.documentObj.createElement('div');
  const innerShadow = innerHost.attachShadow({ mode: 'open' });
  const shadowTriggerBtn = dom.documentObj.createElement('button');
  shadowTriggerBtn.type = 'button';
  shadowTriggerBtn.textContent = 'Shadow 触发按钮';
  innerShadow.appendChild(shadowTriggerBtn);
  outerShadow.appendChild(innerHost);
  dom.body.appendChild(outerHost);

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. Light DOM 外部触发按钮打开 -> 关闭后精准归还；重复调用 openContextModal 不覆写原外部触发器
    const triggerBtn = composerCard.querySelector('.tg-ctx-modal-trigger');
    assert.ok(triggerBtn);
    triggerBtn.focus();
    assert.equal(dom.documentObj.activeElement, triggerBtn);
    triggerBtn.click();

    const modalHost1 = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    const modalDialog1 = modalHost1.shadowRoot.querySelector('.tg-ctx-modal-dialog');
    assert.equal(dom.documentObj.activeElement, modalHost1);
    assert.equal(modalHost1.shadowRoot.activeElement, modalDialog1, '打开 ContextModal 时初始焦点应平稳移入弹窗容器');

    await waitFor(() => modalHost1.shadowRoot.querySelector('input[type="search"]') !== null);
    const searchInput = modalHost1.shadowRoot.querySelector('input[type="search"]');
    searchInput.focus();
    assert.equal(modalHost1.shadowRoot.activeElement, searchInput);

    // 重复调用同模式 openContextModal 与升级 fullView 模式均不得破坏搜索框焦点，也不得覆写原外部触发元素
    ctrl.openContextModal();
    assert.equal(modalHost1.shadowRoot.activeElement, searchInput, '重复调用同模式 openContextModal 不得抢走搜索框焦点');
    ctrl.openContextModal({ fullView: true });
    const modalHost1Upgraded = dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]');
    assert.ok(modalHost1Upgraded);
    ctrl.closeContextModal();
    assert.equal(dom.documentObj.activeElement, triggerBtn, '升级 fullView 后关闭仍应将焦点归还至最初的外部触发元素');

    // 2. 双层 Shadow DOM 触发源：openContextModal -> 点击关闭按钮 -> 精确穿透回到 innerShadow 内的 shadowTriggerBtn
    shadowTriggerBtn.focus();
    assert.equal(dom.documentObj.activeElement, outerHost);
    assert.equal(outerShadow.activeElement, innerHost);
    assert.equal(innerShadow.activeElement, shadowTriggerBtn);

    ctrl.openContextModal();
    const modalHost2 = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    assert.equal(dom.documentObj.activeElement, modalHost2);

    const closeModalBtn = modalHost2.shadowRoot.querySelector('[data-tg-ctx-modal-action="close"]');
    assert.ok(closeModalBtn);
    closeModalBtn.click();
    assert.equal(ctrl.getState().modalOpen, false);
    assert.equal(dom.documentObj.activeElement, outerHost);
    assert.equal(outerShadow.activeElement, innerHost);
    assert.equal(innerShadow.activeElement, shadowTriggerBtn, '关闭 ContextModal 后应穿透归还焦点至 Shadow DOM 原触发按钮');

    // 3. 遮罩点击与 Escape 关闭同样精准归还焦点
    shadowTriggerBtn.focus();
    ctrl.openContextModal();
    const modalHost3 = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    const backdrop3 = modalHost3.shadowRoot.querySelector('.tg-ctx-modal-backdrop');
    for (const fn of backdrop3.listeners.get('click') || []) fn({ target: backdrop3 });
    assert.equal(innerShadow.activeElement, shadowTriggerBtn, '点击遮罩关闭 ContextModal 后应归还焦点');

    dom.composer.focus();
    ctrl.openContextModal();
    assert.notEqual(dom.documentObj.activeElement, dom.composer);
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false);
    assert.equal(dom.documentObj.activeElement, dom.composer, '按 Escape 关闭 ContextModal 后应归还焦点至输入框');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('弹层/抽屉焦点归还（2）：ContextModal 嵌套 Modal 预览抽屉两级精准归还与独立 Overlay 抽屉归还', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-focus-nested', withTitlebarAnchor: true, withOverviewHost: true });

  const externalBtn = dom.documentObj.createElement('button');
  externalBtn.type = 'button';
  externalBtn.textContent = '外部入口按钮';
  dom.body.appendChild(externalBtn);

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.previewFile') {
      return {
        schemaVersion: 1,
        ok: true,
        path: 'D:/Demo Workspace/src/a.ts',
        displayPath: 'src/a.ts',
        name: 'a.ts',
        kind: 'code',
        language: 'typescript',
        mimeType: 'text/plain',
        bytes: 28,
        lineCount: 1,
        truncated: false,
        content: 'export const a = 1;'
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 场景 A：openContextModal -> openPreviewDrawer('modal') -> closeModalPreviewDrawer -> closeContextModal 两级精准归还
    externalBtn.focus();
    assert.equal(dom.documentObj.activeElement, externalBtn);

    ctrl.openContextModal({ fullView: true });
    const modalHost = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    await waitFor(() => [...modalHost.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));

    const modalFileBtn = [...modalHost.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    assert.ok(modalFileBtn, 'ContextModal 内应渲染真实文件预览按钮');
    modalFileBtn.focus();
    assert.equal(modalHost.shadowRoot.activeElement, modalFileBtn);

    modalFileBtn.click();
    const modalDrawer = modalHost.shadowRoot.querySelector('.tg-drawer');
    assert.equal(modalDrawer.classList.contains('is-open'), true);
    assert.equal(modalHost.shadowRoot.activeElement, modalDrawer, '打开 Modal 内嵌抽屉后初始焦点应进入抽屉容器');

    await waitFor(() => modalDrawer.querySelector('.tg-drawer-line') !== null);

    // 用 closeModalPreviewDrawer 关闭第一级抽屉：焦点必须精确回到 modalFileBtn，且不破坏外层 externalBtn 槽位
    ctrl.closeModalPreviewDrawer();
    assert.equal(modalDrawer.classList.contains('is-open'), false);
    assert.equal(ctrl.getState().modalOpen, true);
    assert.equal(modalHost.shadowRoot.activeElement, modalFileBtn, '关闭 Modal 抽屉后应将焦点归还至弹窗内原触发按钮');

    // 再次从 modalFileBtn 打开并通过 Escape 逐级关闭验证两级归还
    modalFileBtn.click();
    assert.equal(modalHost.shadowRoot.activeElement, modalDrawer);
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(modalDrawer.classList.contains('is-open'), false);
    assert.equal(modalHost.shadowRoot.activeElement, modalFileBtn, '首次 Escape 关闭内嵌抽屉后焦点归还 modalFileBtn');

    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ctrl.getState().modalOpen, false);
    assert.equal(dom.documentObj.activeElement, externalBtn, '第二次 Escape 关闭 ContextModal 后焦点归还至外部触发元素');

    // 场景 B：独立 overlay 模式 openPreviewDrawer -> closeOverlayDrawer 焦点归还
    ctrl.setActiveTab('context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay && overlay.shadowRoot);
    await waitFor(() => [...overlay.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));

    const overlayFileBtn = [...overlay.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    assert.ok(overlayFileBtn);
    overlayFileBtn.focus();
    assert.equal(overlay.shadowRoot.activeElement, overlayFileBtn);

    overlayFileBtn.click();
    const overlayDrawer = overlay.shadowRoot.querySelector('.tg-drawer');
    assert.equal(overlayDrawer.classList.contains('is-open'), true);
    assert.equal(overlay.shadowRoot.activeElement, overlayDrawer, '打开独立 Overlay 抽屉后焦点应进入抽屉容器');

    await waitFor(() => overlayDrawer.querySelector('.tg-drawer-line') !== null);
    ctrl.closeOverlayDrawer();
    assert.equal(overlayDrawer.classList.contains('is-open'), false);
    assert.equal(dom.documentObj.activeElement, overlay);
    assert.equal(overlay.shadowRoot.activeElement, overlayFileBtn, 'closeOverlayDrawer 后应将焦点精准归还至 overlay 内原触发按钮');

    // 通过抽屉关闭按钮点击同样归还焦点
    overlayFileBtn.focus();
    overlayFileBtn.click();
    await waitFor(() => overlayDrawer.querySelector('.tg-drawer-close') !== null);
    overlayDrawer.querySelector('.tg-drawer-close').click();
    assert.equal(overlay.shadowRoot.activeElement, overlayFileBtn, '点击 Overlay 抽屉关闭按钮后应归还焦点');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('弹层/抽屉焦点安全降级与顶层 <dialog open> 让权不抢焦点', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-focus-guard', withTitlebarAnchor: true, withOverviewHost: true });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.sessionOverviewCard') return createPhase4OverviewCardResponse(msg.params.conversationId);
    if (msg.method === 'insights.session') return createPhase4RichSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.previewFile') {
      return {
        schemaVersion: 1,
        ok: true,
        path: 'D:/Demo Workspace/src/a.ts',
        displayPath: 'src/a.ts',
        name: 'a.ts',
        kind: 'code',
        language: 'typescript',
        mimeType: 'text/plain',
        bytes: 16,
        lineCount: 1,
        truncated: false,
        content: 'const x = 1;'
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. 触发元素已从 DOM 卸载（isConnected=false）或不可用（disabled/hidden/inert）时的安全降级
    const ephemeralBtn = dom.documentObj.createElement('button');
    ephemeralBtn.type = 'button';
    dom.body.appendChild(ephemeralBtn);
    ephemeralBtn.focus();
    const callsBeforeRemove = ephemeralBtn.focusCalls;
    ctrl.openContextModal();
    ephemeralBtn.remove();
    assert.equal(ephemeralBtn.isConnected, false);
    assert.doesNotThrow(() => ctrl.closeContextModal());
    assert.equal(ephemeralBtn.focusCalls, callsBeforeRemove, '原触发元素已卸载时不得调用其 focus()');
    assert.equal(dom.documentObj.activeElement, dom.body);

    const inertWrap = dom.documentObj.createElement('div');
    const inertBtn = dom.documentObj.createElement('button');
    inertBtn.type = 'button';
    inertWrap.appendChild(inertBtn);
    dom.body.appendChild(inertWrap);
    inertBtn.focus();
    const inertCallsBefore = inertBtn.focusCalls;
    ctrl.openContextModal();
    inertWrap.setAttribute('inert', '');
    ctrl.closeContextModal();
    assert.equal(inertBtn.focusCalls, inertCallsBefore, '触发元素祖先处于 inert 态时不得调用 focus()');

    // disabled 态同样不得强行 focus()
    inertWrap.removeAttribute('inert');
    inertBtn.focus();
    const disabledCallsBefore = inertBtn.focusCalls;
    ctrl.openContextModal();
    inertBtn.disabled = true;
    ctrl.closeContextModal();
    assert.equal(inertBtn.focusCalls, disabledCallsBefore, '触发元素处于 disabled 态时不得调用 focus()');
    inertBtn.disabled = false;

    // 2. Modal 内嵌套触发源卸载时：不调用已卸载节点 focus()，焦点安全停留于弹窗容器
    inertBtn.focus();
    ctrl.openContextModal({ fullView: true });
    const modalHost = await waitFor(() => dom.body.querySelector('[data-tiangong-root="session-ctx-modal"]'));
    const modalDialog = modalHost.shadowRoot.querySelector('.tg-ctx-modal-dialog');
    await waitFor(() => [...modalHost.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));
    const modalInnerBtn = [...modalHost.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    modalInnerBtn.focus();
    const innerCallsBefore = modalInnerBtn.focusCalls;
    ctrl.openPreviewDrawer({ kind: 'file', title: 'a.ts', conversationId: 'conv-focus-guard', filePath: 'src/a.ts' }, 'modal');
    modalInnerBtn.remove();
    assert.equal(modalInnerBtn.isConnected, false);
    ctrl.closeModalPreviewDrawer();
    assert.equal(modalInnerBtn.focusCalls, innerCallsBefore, 'Modal 内嵌套触发源卸载后关闭抽屉不得调用其 focus()');
    assert.equal(modalHost.shadowRoot.activeElement, modalDialog, '嵌套触发源卸载后焦点应安全回落到仍开启的 ContextModal 容器');

    // 3. 顶层 <dialog open>（release-notes-modal ShadowRoot 内更新说明弹窗）打开时：捕获期 Escape 与关闭均不抢焦点
    const rnHost = dom.documentObj.createElement('div');
    rnHost.setAttribute('data-tiangong-root', 'release-notes-modal');
    const rnShadow = rnHost.attachShadow({ mode: 'open' });
    const rnDialog = dom.documentObj.createElement('dialog');
    rnDialog.setAttribute('open', '');
    rnDialog.open = true;
    rnShadow.appendChild(rnDialog);
    dom.body.appendChild(rnHost);
    rnDialog.focus();
    assert.equal(dom.documentObj.activeElement, rnHost);
    assert.equal(rnShadow.activeElement, rnDialog);

    let prevented = 0;
    let stopped = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'Escape',
        preventDefault() { prevented += 1; },
        stopPropagation() { stopped += 1; }
      });
    }
    assert.equal(prevented, 0, '顶层更新说明 <dialog open> 打开时捕获期 Escape 不得 preventDefault');
    assert.equal(stopped, 0, '顶层更新说明 <dialog open> 打开时捕获期 Escape 不得 stopPropagation');
    assert.equal(ctrl.getState().modalOpen, true, 'Escape 让权期间不得关闭下层 ContextModal');

    let shortcutStopped = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'k',
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        preventDefault() { shortcutStopped += 1; },
        stopPropagation() { shortcutStopped += 1; }
      });
    }
    assert.equal(shortcutStopped, 0, '顶层 <dialog open> 打开时全局快捷键 Ctrl+Alt+K 同样必须让权');
    assert.equal(ctrl.getState().modalOpen, true);

    // 顶层 <dialog open> 打开时通过外部 API 关闭 ContextModal，严禁从 <dialog open> 强抢焦点
    const inertCallsDuringDialog = inertBtn.focusCalls;
    ctrl.closeContextModal();
    assert.equal(ctrl.getState().modalOpen, false);
    assert.equal(inertBtn.focusCalls, inertCallsDuringDialog, '顶层 <dialog open> 开启时关闭 ContextModal 严禁强抢焦点');
    assert.equal(dom.documentObj.activeElement, rnHost);
    assert.equal(rnShadow.activeElement, rnDialog);

    // 关闭顶层更新说明弹窗并挂载 sidebar-panel（panel-overlay ShadowRoot 内 <dialog open>）与 direct <dialog open> 同样让权且不抢焦点
    rnHost.remove();

    ctrl.setActiveTab('context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => [...overlay.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));
    const ovBtn = [...overlay.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    ovBtn.focus();
    const ovCallsBefore = ovBtn.focusCalls;
    ovBtn.click();
    const ovDrawer = overlay.shadowRoot.querySelector('.tg-drawer');
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    const panelHost = dom.documentObj.createElement('div');
    panelHost.setAttribute('data-tiangong-root', 'panel-overlay');
    const panelShadow = panelHost.attachShadow({ mode: 'open' });
    const panelDialog = dom.documentObj.createElement('dialog');
    panelDialog.open = true;
    panelShadow.appendChild(panelDialog);
    dom.body.appendChild(panelHost);
    panelDialog.focus();

    let panelPrevented = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() { panelPrevented += 1; }, stopPropagation() {} });
    }
    assert.equal(panelPrevented, 0, 'panel-overlay ShadowRoot 内 <dialog open> 存在时捕获期 Escape 必须让权');
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    ctrl.closeOverlayDrawer();
    assert.equal(ovDrawer.classList.contains('is-open'), false);
    assert.equal(ovBtn.focusCalls, ovCallsBefore, '顶层 <dialog open> 打开时关闭 Overlay 抽屉严禁强抢焦点');
    assert.equal(dom.documentObj.activeElement, panelHost);
    assert.equal(panelShadow.activeElement, panelDialog);

    // 卸载 panel-overlay 后测试直接挂在 document.body 的原生 <dialog open> 让权；关闭后恢复正常 Escape
    panelHost.remove();
    ovBtn.focus();
    ovBtn.click();
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    const directDlg = dom.documentObj.createElement('dialog');
    directDlg.setAttribute('open', '');
    dom.body.appendChild(directDlg);
    directDlg.focus();
    let directStopped = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() { directStopped += 1; } });
    }
    assert.equal(directStopped, 0, 'light DOM 原生 <dialog open> 存在时捕获期 Escape 必须让权');
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    directDlg.remove();
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(ovDrawer.classList.contains('is-open'), false, '顶层 <dialog open> 关闭后 Escape 应恢复关闭抽屉并归还焦点');
    assert.equal(overlay.shadowRoot.activeElement, ovBtn);

    // 4. 非用户主动关闭路径（contextPlacement='hide' / setActiveTab('context')）禁止跨区强抢键盘焦点
    ctrl.setActiveTab('chat');
    const nonUserTrigger = dom.documentObj.createElement('button');
    nonUserTrigger.type = 'button';
    dom.body.appendChild(nonUserTrigger);
    nonUserTrigger.focus();
    ctrl.openContextModal();
    assert.equal(ctrl.getState().modalOpen, true);

    const settingsSelect = dom.documentObj.createElement('select');
    dom.body.appendChild(settingsSelect);
    settingsSelect.focus();
    const callsBeforeHide = nonUserTrigger.focusCalls;

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, contextPlacement: 'hide' }
      }
    });
    assert.equal(ctrl.getState().modalOpen, false, 'contextPlacement=hide 设置更新应自动关闭 ContextModal');
    assert.equal(nonUserTrigger.focusCalls, callsBeforeHide, '设置更新关闭 ContextModal 严禁把焦点抢回原触发按钮');
    assert.equal(dom.documentObj.activeElement, settingsSelect, '设置更新关闭 ContextModal 时焦点必须留在设置页 <select>');

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: { enabled: true, contextPlacement: 'all' }
      }
    });
    nonUserTrigger.focus();
    ctrl.openContextModal();
    assert.equal(ctrl.getState().modalOpen, true);
    const callsBeforeTabSwitch = nonUserTrigger.focusCalls;
    ctrl.setActiveTab('context');
    assert.equal(ctrl.getState().modalOpen, false);
    assert.equal(ctrl.getState().tab, 'context');
    assert.equal(nonUserTrigger.focusCalls, callsBeforeTabSwitch, '切到 context 页签隐式关闭 ContextModal 时不得向原外部触发按钮归还焦点');

    // 5. Major-3: 无 <dialog open> 的纯 panel-overlay 覆层打开且底层 overlay 抽屉打开时，捕获期 Escape 与 Ctrl+Alt+K 均必须让权、closeOverlayDrawer 不跨区强抢焦点
    ctrl.setActiveTab('context');
    const ov2 = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => [...ov2.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));
    const ovBtn2 = [...ov2.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    ovBtn2.focus();
    ovBtn2.click();
    const ovDrawer2 = ov2.shadowRoot.querySelector('.tg-drawer');
    assert.equal(ovDrawer2.classList.contains('is-open'), true);
    assert.equal(ctrl.getState().modalOpen, false);

    const purePanelHost = dom.documentObj.createElement('div');
    purePanelHost.setAttribute('data-tiangong-root', 'panel-overlay');
    const purePanelShadow = purePanelHost.attachShadow({ mode: 'open' });
    const panelFocusBtn = dom.documentObj.createElement('button');
    panelFocusBtn.type = 'button';
    purePanelShadow.appendChild(panelFocusBtn);
    dom.body.appendChild(purePanelHost);
    panelFocusBtn.focus();
    assert.equal(dom.documentObj.activeElement, purePanelHost);
    assert.equal(purePanelShadow.activeElement, panelFocusBtn);

    let purePanelEscPrevented = 0;
    let purePanelEscStopped = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'Escape',
        preventDefault() { purePanelEscPrevented += 1; },
        stopPropagation() { purePanelEscStopped += 1; }
      });
    }
    assert.equal(purePanelEscPrevented, 0, 'panel-overlay 打开时捕获期 Escape 不得 preventDefault');
    assert.equal(purePanelEscStopped, 0, 'panel-overlay 打开时捕获期 Escape 不得 stopPropagation');
    assert.equal(ovDrawer2.classList.contains('is-open'), true, 'panel-overlay 让权期间底层 overlay 抽屉必须保持打开');
    assert.equal(dom.documentObj.activeElement, purePanelHost);
    assert.equal(purePanelShadow.activeElement, panelFocusBtn, '焦点必须继续留在 panel-overlay 内');
    assert.equal(ctrl.getState().modalOpen, false);

    let purePanelShortcutTriggered = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'k',
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        preventDefault() { purePanelShortcutTriggered += 1; },
        stopPropagation() { purePanelShortcutTriggered += 1; }
      });
    }
    assert.equal(purePanelShortcutTriggered, 0, 'panel-overlay 打开且 !modalOpen 时全局快捷键 Ctrl+Alt+K 必须让权');
    assert.equal(ctrl.getState().modalOpen, false, 'panel-overlay 打开时 Ctrl+Alt+K 不得唤起 ContextModal');

    const ovBtn2CallsBefore = ovBtn2.focusCalls;
    ctrl.closeOverlayDrawer();
    assert.equal(ovDrawer2.classList.contains('is-open'), false);
    assert.equal(ovBtn2.focusCalls, ovBtn2CallsBefore, 'panel-overlay 打开时显式关闭底层 overlay 抽屉严禁跨区强抢焦点');
    assert.equal(dom.documentObj.activeElement, purePanelHost);
    assert.equal(purePanelShadow.activeElement, panelFocusBtn);

    // 不变量：ContextModal 在 z-index: 2147483000 顶层已打开时，即使 panel-overlay 存在仍可按 Escape 关闭并归还焦点
    ctrl.openContextModal();
    assert.equal(ctrl.getState().modalOpen, true);
    let modalOverPanelEsc = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'Escape',
        preventDefault() { modalOverPanelEsc += 1; },
        stopPropagation() {}
      });
    }
    assert.equal(modalOverPanelEsc, 1, '顶层 ContextModal 已打开时按 Escape 仍应优先关闭 Modal');
    assert.equal(ctrl.getState().modalOpen, false);

    // 移除 panel-overlay 后重新打开底层抽屉，Escape 立即恢复关闭抽屉并归还焦点至 ovBtn2
    purePanelHost.remove();
    ctrl.setActiveTab('context');
    ovBtn2.focus();
    ovBtn2.click();
    assert.equal(ovDrawer2.classList.contains('is-open'), true);
    let afterPanelCloseEsc = 0;
    for (const fn of dom.docListeners.get('keydown') || []) {
      fn({
        key: 'Escape',
        preventDefault() { afterPanelCloseEsc += 1; },
        stopPropagation() {}
      });
    }
    assert.equal(afterPanelCloseEsc, 1, 'panel-overlay 关闭后 Escape 应立刻恢复关闭底层抽屉');
    assert.equal(ovDrawer2.classList.contains('is-open'), false);
    assert.equal(ov2.shadowRoot.activeElement, ovBtn2);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

function parseHtmlBodyToAstForTest(fragment) {
  const voidTags = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);
  const rootChildren = [];
  const stack = [{ lowerTag: '#root', children: rootChildren }];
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
      pos = end === -1 ? len : end + 3;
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
    if (gt >= len) break;
    const inner = fragment.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner) continue;
    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped.lowerTag === closeName) break;
      }
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const clean = selfClosing ? inner.slice(0, -1).trim() : inner;
    const tm = clean.match(/^([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*)$/);
    if (!tm) continue;
    const tagName = tm[1];
    const lowerTag = tagName.toLowerCase();
    const attrs = {};
    let hasAttrs = false;
    const ar = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = ar.exec(tm[2])) !== null) {
      attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
      hasAttrs = true;
    }
    const node = [tagName, hasAttrs ? attrs : null];
    stack[stack.length - 1].children.push(node);
    if (!selfClosing && !voidTags.has(lowerTag)) {
      const children = [];
      node[2] = children;
      stack.push({ lowerTag, children });
    }
  }
  return rootChildren;
}

async function buildSidebarPanelBundleInMemory() {
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.21.0').trim();
  const rootPath = ROOT_PATH;
  const cssText = readFileSync(join(rootPath, 'src/ui/styles.css'), 'utf8');
  const htmlText = readFileSync(join(rootPath, 'src/ui/index.html'), 'utf8');
  const bodyMatch = htmlText.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyMarkup = (bodyMatch ? bodyMatch[1] : '')
    .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
    .replace('<!-- __TIANGONG_LOGO_SVG__ -->', '<svg viewBox="0 0 128 128"></svg>');
  const templateAst = parseHtmlBodyToAstForTest(bodyMarkup);
  const logoAst = ['svg', { viewBox: '0 0 128 128' }, []];
  const result = await esbuild.build({
    entryPoints: [join(rootPath, 'src/sidecar/sidebar-panel.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_PANEL_TEMPLATE_AST__: JSON.stringify(templateAst),
      __TIANGONG_PANEL_STYLES_CSS__: JSON.stringify(cssText),
      __TIANGONG_LOGO_AST__: JSON.stringify(logoAst)
    },
    write: false,
    minify: true
  });
  return result.outputFiles[0].text;
}

test('v0.21.0 三端轻提醒联动: 标题前缀 (N) 基线防叠加、侧栏角标、focus 清零与系统通知权限门禁', async () => {
  const stBundle = await buildSessionTabsBundleInMemory();
  const spBundle = await buildSidebarPanelBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-rem-1', title: 'Antigravity - DemoApp' });

  let notifPermRequests = 0;
  const sentNotifs = [];
  function MockNotification(title, opts) {
    sentNotifs.push({ title, opts });
  }
  MockNotification.permission = 'default';
  MockNotification.requestPermission = async () => {
    notifPermRequests += 1;
    return 'default';
  };

  class MockHTMLInputElement {}
  class MockHTMLSelectElement {}
  class MockHTMLDialogElement {}

  const { sandbox, hostCalls } = runSandbox(
    dom,
    stBundle,
    async (msg) => {
      if (msg.method === 'servers.ping') {
        return { ok: true, settings: { enabled: true, insights: { reminders: { titleBadgeEnabled: true, systemNotificationEnabled: true } } } };
      }
      if (msg.method === 'servers.list') {
        return { servers: [], detected: [], otherRunning: [], groups: {} };
      }
      if (msg.method === 'panel.getState') {
        return { version: '0.21.0', updateState: { status: 'current', currentVersion: '0.21.0' }, reminders: { unreadCount: 0, items: [] } };
      }
      if (msg.method === 'panel.ackReminder') {
        return { unreadCount: 0, items: [] };
      }
      if (msg.method === 'insights.getSettings') {
        return { enabled: true, sessionTabsEnabled: true };
      }
      if (msg.method === 'insights.session') {
        return createMockSessionResponse(msg.params?.conversationId || 'conv-rem-1');
      }
      return {};
    },
    {
      Notification: MockNotification,
      HTMLInputElement: MockHTMLInputElement,
      HTMLSelectElement: MockHTMLSelectElement,
      HTMLDialogElement: MockHTMLDialogElement
    }
  );

  // 追加注入 sidebar-panel.js（共用同一 __tiangongNative）
  const versionedSp = spBundle.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, JSON.stringify('0.8.0-test'));
  vm.runInContext(versionedSp, sandbox);

  try {
    await waitFor(() => dom.documentObj.querySelector('[data-testid="tiangong-sidebar-reminder-badge"]'));
    await waitFor(() => hostCalls.some((c) => c.method === 'servers.ping'));
    await waitFor(() => sandbox.__tiangongNative.getClientSettings().reminders?.systemNotificationEnabled === true);
    const remBadge = dom.documentObj.querySelector('[data-testid="tiangong-sidebar-reminder-badge"]');
    assert.equal(remBadge.hasAttribute('hidden'), true);

    // 1. permission === 'default' 时收到 reminder：更新 document.title "(1) ..." 与侧栏角标，但绝不发系统通知也不自动申请权限
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder',
      payload: {
        id: 'rem-1',
        kind: 'cache_idle',
        conversationId: 'conv-rem-1',
        titleBadgeEnabled: true,
        systemNotificationEnabled: true,
        title: '缓存即将过期',
        message: '还剩 5 分钟进入冷启动窗口',
        unreadCount: 1
      }
    });
    assert.equal(dom.documentObj.title, '(1) Antigravity - DemoApp');
    assert.equal(remBadge.textContent, '1');
    assert.equal(remBadge.hasAttribute('hidden'), false);
    assert.equal(sentNotifs.length, 0, '未授权状态严禁发送系统 Notification');
    assert.equal(notifPermRequests, 0, '严禁自动调用 Notification.requestPermission()');

    // 2. 第二次 reminder：不得叠加成 "(2) (1) ..."
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder',
      payload: {
        id: 'rem-2',
        kind: 'cache_idle',
        conversationId: 'conv-rem-1',
        titleBadgeEnabled: true,
        systemNotificationEnabled: true,
        title: '二次提醒',
        message: '缓存即将到期',
        unreadCount: 2
      }
    });
    assert.equal(dom.documentObj.title, '(2) Antigravity - DemoApp');
    assert.equal(remBadge.textContent, '2');

    // 3. 授权变为 granted 且开启 systemNotificationEnabled 时才发送系统通知
    MockNotification.permission = 'granted';
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder',
      payload: {
        id: 'rem-3',
        kind: 'cache_idle',
        conversationId: 'conv-rem-1',
        titleBadgeEnabled: true,
        systemNotificationEnabled: true,
        title: '第三次提醒',
        message: '可以点击通知回访',
        unreadCount: 3
      }
    });
    assert.equal(sentNotifs.length, 1);
    assert.equal(dom.documentObj.title, '(3) Antigravity - DemoApp');

    // 4. 窗口 focus 时恢复基线标题并调用 panel.ackReminder；收到 reminder-cleared 隐藏侧栏角标
    for (const fn of dom.winListeners.get('focus') || []) {
      fn({});
    }
    assert.equal(dom.documentObj.title, 'Antigravity - DemoApp');
    await waitFor(() => hostCalls.some((c) => c.method === 'panel.ackReminder'));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder-cleared',
      payload: { unreadCount: 0, items: [] }
    });
    assert.equal(remBadge.hasAttribute('hidden'), true);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v0.21.0 三客户端 Escape 捕获让权协同: 任意 Shadow DOM <dialog open> 均阻止侧栏浮层/概览浮窗/抽屉误关', async () => {
  const stBundle = await buildSessionTabsBundleInMemory();
  const spBundle = await buildSidebarPanelBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-esc-3scripts', title: 'Antigravity' });

  class MockHTMLInputElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'INPUT'); }
  }
  class MockHTMLSelectElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'SELECT'); }
  }
  class MockHTMLDialogElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'DIALOG'); }
  }

  const { sandbox } = runSandbox(
    dom,
    stBundle,
    async (msg) => {
      if (msg.method === 'servers.ping') {
        return { ok: true, settings: { enabled: true } };
      }
      if (msg.method === 'servers.list') {
        return {
          servers: [
            { instanceKey: 'ws::api', workspaceRoot: 'D:/Demo Workspace', name: 'api', status: 'running', pid: 101, actualPort: 3000 }
          ],
          detected: [],
          otherRunning: [],
          groups: { dev: ['api'] }
        };
      }
      if (msg.method === 'servers.logs') {
        return { name: 'api', status: 'running', actualPort: 3000, lines: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'ready' }] };
      }
      if (msg.method === 'panel.getState') {
        return {
          version: '0.21.0',
          settings: { enabled: true, modules: { quotaGuard: { enabled: true, quota: {}, cacheProtection: {}, modelRouting: { roles: {} }, swarmWorkflow: {}, sessionRelay: {} }, devServers: {}, insights: {} } },
          quota: { available: false },
          events: [],
          routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
          updateState: { status: 'current', currentVersion: '0.21.0' },
          catalog: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high'] }], effortLabels: { high: 'High' }, researchSubagentModels: [{ id: 'flash', label: 'flash' }] }
        };
      }
      if (msg.method === 'insights.getSettings') {
        return { enabled: true, sessionTabsEnabled: true, contextModalShortcut: 'Ctrl+Alt+K' };
      }
      if (msg.method === 'insights.sessionOverviewCard') {
        return createPhase4OverviewCardResponse(msg.params?.conversationId || 'conv-esc-3scripts');
      }
      if (msg.method === 'insights.session') {
        return createPhase4RichSessionResponse(msg.params?.conversationId || 'conv-esc-3scripts');
      }
      if (msg.method === 'insights.previewFile') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/src/a.ts',
          displayPath: 'src/a.ts',
          name: 'a.ts',
          kind: 'code',
          language: 'typescript',
          mimeType: 'text/plain',
          bytes: 16,
          lineCount: 1,
          truncated: false,
          content: 'const x = 1;'
        };
      }
      return {};
    },
    {
      HTMLInputElement: MockHTMLInputElement,
      HTMLSelectElement: MockHTMLSelectElement,
      HTMLDialogElement: MockHTMLDialogElement
    }
  );

  const versionedSp = spBundle.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, JSON.stringify('0.8.0-test'));
  vm.runInContext(versionedSp, sandbox);

  try {
    // 1. 打开 session-tabs 停靠抽屉
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    const ov = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => [...ov.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));
    const previewBtn = [...ov.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览');
    previewBtn.click();
    const ovDrawer = ov.shadowRoot.querySelector('.tg-drawer');
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    // 2. 打开 overview-client 宽日志浮窗
    await waitFor(() => dom.overviewPanel.querySelector('[data-tg-action="toggle-log"]'));
    dom.overviewPanel.querySelector('[data-tg-action="toggle-log"]').click();
    const expandBtn = await waitFor(() =>
      [...dom.overviewPanel.querySelectorAll('button')].find((b) => b.textContent === '浮窗')
    );
    expandBtn.click();
    await waitFor(() => dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'));

    // 3. 打开 sidebar-panel 降级面板
    sandbox.__tiangongNative.panel.open();
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), true);

    // 4. 在独立 Shadow DOM 中打开原生 <dialog open>
    const customHost = dom.documentObj.createElement('div');
    customHost.setAttribute('data-tiangong-root', 'panel-overlay');
    const customShadow = customHost.attachShadow({ mode: 'open' });
    const dlg = dom.documentObj.createElement('dialog');
    dlg.open = true;
    dlg.setAttribute('open', '');
    customShadow.appendChild(dlg);
    dom.body.appendChild(customHost);
    dlg.focus();

    let escPrevented = 0;
    let escStopped = 0;
    const escEv = {
      key: 'Escape',
      preventDefault() { escPrevented += 1; },
      stopPropagation() { escStopped += 1; }
    };
    for (const fn of dom.docListeners.get('keydown') || []) fn(escEv);
    for (const fn of dom.winListeners.get('keydown') || []) fn(escEv);

    assert.equal(escPrevented, 0, '任意 Shadow DOM <dialog open> 打开时 Escape 不得被拦截');
    assert.equal(escStopped, 0, '任意 Shadow DOM <dialog open> 打开时 Escape 不得阻止冒泡');
    assert.equal(ovDrawer.classList.contains('is-open'), true, 'session-tabs 抽屉必须让权保持打开');
    assert.ok(dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'), 'overview-client 浮窗必须让权保持打开');
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), true, 'sidebar-panel 浮层必须让权保持打开');

    // 5. 关闭 <dialog open> 与面板/浮窗后，Escape 恢复关闭抽屉
    dlg.open = false;
    dlg.removeAttribute('open');
    customHost.remove();
    for (const fn of dom.winListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), false);
    for (const fn of dom.winListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'), null);
    for (const fn of dom.docListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(ovDrawer.classList.contains('is-open'), false);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v0.21.0 P4 overview-client 端口排查 .owner 解包/commandSummary、滚动隔离与长操作超时放宽', async () => {
  const stBundle = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-port-p4', title: 'Antigravity' });
  const recordedTimeouts = [];
  let ownerLookupCalls = 0;

  class MockHTMLInputElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'INPUT'); }
  }
  class MockHTMLSelectElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'SELECT'); }
  }
  class MockHTMLDialogElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'DIALOG'); }
  }

  const { sandbox, hostCalls } = runSandbox(
    dom,
    stBundle,
    async (msg) => {
      if (msg.method === 'servers.ping') {
        return { ok: true, settings: { enabled: true } };
      }
      if (msg.method === 'servers.list') {
        return {
          servers: [
            {
              instanceKey: 'ws::web',
              workspaceRoot: 'D:/Demo Workspace',
              name: 'web',
              status: 'crashed',
              configuredPort: 5173,
              error: '端口 5173 已被占用'
            }
          ],
          detected: [],
          otherRunning: [],
          groups: { dev: ['web'] }
        };
      }
      if (msg.method === 'servers.findPortOwner') {
        ownerLookupCalls += 1;
        if (ownerLookupCalls === 1) {
          return {
            ok: true,
            found: true,
            port: 5173,
            owner: {
              port: 5173,
              pid: 4321,
              processName: 'node.exe',
              commandSummary: 'node vite.js --port 5173'
            }
          };
        }
        return { ok: true, found: false, port: 5173, owner: null };
      }
      if (msg.method === 'servers.killPortOwner') {
        return { ok: true, killed: true, port: 5173, pid: 4321, retried: true };
      }
      if (msg.method === 'servers.startGroup') {
        return { ok: true, group: 'dev', order: ['web'], started: ['web'], remaining: [], failed: null };
      }
      if (msg.method === 'insights.getSettings') {
        return { enabled: false, sessionTabsEnabled: false };
      }
      return {};
    },
    {
      HTMLInputElement: MockHTMLInputElement,
      HTMLSelectElement: MockHTMLSelectElement,
      HTMLDialogElement: MockHTMLDialogElement,
      setTimeout: (fn, ms, ...args) => {
        if (typeof ms === 'number') recordedTimeouts.push(ms);
        return setTimeout(fn, ms, ...args);
      }
    }
  );

  try {
    // 1. Minor-5: 独立滚动容器 overscroll-behavior: contain
    const srvStyle = dom.head.querySelector('style[data-tiangong-style="dev-servers"]');
    assert.ok(srvStyle, '应注入 dev-servers 内联样式');
    assert.match(srvStyle.textContent, /\.tg-srv-log-box\s*\{[^}]*overscroll-behavior:\s*contain;/);
    assert.match(srvStyle.textContent, /\.tg-srv-form-fields\s*\{[^}]*overscroll-behavior:\s*contain;/);

    // 2. Critical-2: 解包 .owner 并展示 commandSummary，确认清理传 confirmPid
    const diagBtn = await waitFor(() => dom.overviewPanel.querySelector('[data-tg-action="diagnose-port"]'));
    diagBtn.click();
    const ownerTextEl = await waitFor(() => dom.overviewPanel.querySelector('.tg-srv-port-owner-text'));
    assert.match(ownerTextEl.textContent, /PID 4321/);
    assert.match(ownerTextEl.textContent, /node\.exe/);
    assert.match(ownerTextEl.textContent, /node vite\.js --port 5173/);

    const killBtn = dom.overviewPanel.querySelector('[data-tg-action="confirm-kill-port"]');
    recordedTimeouts.length = 0;
    killBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'servers.killPortOwner'));
    const killCall = hostCalls.find((c) => c.method === 'servers.killPortOwner');
    assert.equal(killCall.params.confirmPid, 4321);
    assert.equal(killCall.params.retryStart, true);
    assert.equal(recordedTimeouts.some((ms) => ms >= 60000), true, 'servers.killPortOwner 超时必须放宽至 >= 60s');

    // 3. found: false 时不展示确认框并提示未检测到占用
    const diagBtn2 = await waitFor(() => dom.overviewPanel.querySelector('[data-tg-action="diagnose-port"]'));
    diagBtn2.click();
    await waitFor(() => ownerLookupCalls >= 2);
    await waitFor(() => {
      const errBox = dom.overviewPanel.querySelector('.tg-srv-err-text');
      return errBox && errBox.textContent.includes('未检测到活跃占用进程');
    });
    assert.equal(dom.overviewPanel.querySelector('.tg-srv-port-owner-box'), null);

    // 4. Minor-5: servers.startGroup 超时放宽至至少 60s
    const groupBtn = dom.overviewPanel.querySelector('[data-tg-action="start-group"]');
    assert.ok(groupBtn);
    recordedTimeouts.length = 0;
    groupBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'servers.startGroup'));
    assert.equal(recordedTimeouts.some((ms) => ms >= 60000), true, 'servers.startGroup 超时必须放宽至 >= 60s');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v0.21.0 P4 轻提醒防误清旧会话与不回弹: 点击 /c/conv-b 精准确认 conv-b、focus 传 all:true', async () => {
  const stBundle = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a', title: 'Antigravity - DemoApp' });
  const ackCalls = [];

  class MockHTMLInputElement {}
  class MockHTMLSelectElement {}
  class MockHTMLDialogElement {}

  const { sandbox } = runSandbox(
    dom,
    stBundle,
    async (msg) => {
      if (msg.method === 'servers.ping') {
        return { ok: true, settings: { enabled: true, insights: { reminders: { titleBadgeEnabled: true, systemNotificationEnabled: false } } } };
      }
      if (msg.method === 'servers.list') {
        return { servers: [], detected: [], otherRunning: [], groups: {} };
      }
      if (msg.method === 'panel.getState') {
        return { version: '0.21.0', updateState: { status: 'current', currentVersion: '0.21.0' }, reminders: { unreadCount: 0, items: [] } };
      }
      if (msg.method === 'panel.ackReminder') {
        ackCalls.push(msg.params || {});
        if (msg.params?.all === true || msg.params?.conversationId === 'conv-b') {
          return { unreadCount: 0, items: [] };
        }
        return { unreadCount: 1, items: [{ conversationId: 'conv-b' }] };
      }
      if (msg.method === 'insights.getSettings') {
        return { enabled: false, sessionTabsEnabled: false };
      }
      return {};
    },
    {
      HTMLInputElement: MockHTMLInputElement,
      HTMLSelectElement: MockHTMLSelectElement,
      HTMLDialogElement: MockHTMLDialogElement
    }
  );

  try {
    await waitFor(() => Boolean(sandbox.__tiangongNative?.active));

    // 当前位于 conv-a，收到后台 conv-b 提醒
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder',
      payload: {
        id: 'rem-b-1',
        kind: 'cache_idle',
        conversationId: 'conv-b',
        titleBadgeEnabled: true,
        systemNotificationEnabled: false,
        title: 'conv-b 提醒',
        message: '后台会话即将过期',
        unreadCount: 1
      }
    });
    assert.equal(dom.documentObj.title, '(1) Antigravity - DemoApp');

    // (a) 点击 conv-a 链接不得提前乐观清零，标题应保持 (1)
    const linkA = dom.documentObj.createElement('a');
    linkA.setAttribute('href', '/c/conv-a');
    dom.rootEl.appendChild(linkA);
    for (const fn of dom.docListeners.get('pointerdown') || []) {
      fn({ type: 'pointerdown', target: linkA });
    }
    await waitFor(() => ackCalls.some((p) => p.conversationId === 'conv-a'));
    assert.equal(dom.documentObj.title, '(1) Antigravity - DemoApp', '非目标会话确认不得提前清零导致后续回弹');

    // (b) 点击 <a href="/c/conv-b"> 必须提取 conv-b 发送 panel.ackReminder({ conversationId: 'conv-b' })
    const linkB = dom.documentObj.createElement('a');
    linkB.setAttribute('href', '/c/conv-b');
    dom.rootEl.appendChild(linkB);
    for (const fn of dom.docListeners.get('pointerdown') || []) {
      fn({ type: 'pointerdown', target: linkB });
    }
    await waitFor(() => ackCalls.some((p) => p.conversationId === 'conv-b'));
    await waitFor(() => dom.documentObj.title === 'Antigravity - DemoApp');

    // (c) 再次收到提醒后触发 window focus，必须带 { all: true }
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'reminder',
      payload: {
        id: 'rem-c-1',
        kind: 'cache_idle',
        conversationId: 'conv-c',
        titleBadgeEnabled: true,
        systemNotificationEnabled: false,
        title: 'conv-c 提醒',
        message: '后台会话提醒',
        unreadCount: 1
      }
    });
    assert.equal(dom.documentObj.title, '(1) Antigravity - DemoApp');

    // (d) Major-1 回归：真实后端嵌套结构 settings-changed 实时撤除与恢复标题栏 "(1) "
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        insights: {
          reminders: {
            titleBadgeEnabled: false,
            systemNotificationEnabled: false
          }
        }
      }
    });
    assert.equal(dom.documentObj.title, 'Antigravity - DemoApp', '关闭 insights.reminders.titleBadgeEnabled 后必须立即撤除 (1) 前缀');

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        insights: {
          reminders: {
            titleBadgeEnabled: true,
            systemNotificationEnabled: false
          }
        }
      }
    });
    assert.equal(dom.documentObj.title, '(1) Antigravity - DemoApp', '重新开启 insights.reminders.titleBadgeEnabled 后必须立即恢复 (1) 前缀');

    for (const fn of dom.winListeners.get('focus') || []) fn({});
    await waitFor(() => ackCalls.some((p) => p.all === true));
    assert.equal(dom.documentObj.title, 'Antigravity - DemoApp');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v0.21.0 P4 三端 Escape 捕获协同: 普通 ShadowRoot <dialog open> 让权、单次 Escape 不双关且捕获监听器对称卸载', async () => {
  const stBundle = await buildSessionTabsBundleInMemory();
  const spBundle = await buildSidebarPanelBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-esc-p4', title: 'Antigravity' });

  const trackedWinKeydown = [];
  const origWinAdd = dom.windowObj.addEventListener;
  const origWinRemove = dom.windowObj.removeEventListener;
  dom.windowObj.addEventListener = (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    if (type === 'keydown') {
      trackedWinKeydown.push({ fn, capture });
    }
    return origWinAdd(type, fn, opts);
  };
  dom.windowObj.removeEventListener = (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    if (type === 'keydown') {
      const idx = trackedWinKeydown.findIndex((item) => item.fn === fn && item.capture === capture);
      if (idx >= 0) trackedWinKeydown.splice(idx, 1);
    }
    return origWinRemove(type, fn, opts);
  };

  class MockHTMLInputElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'INPUT'); }
  }
  class MockHTMLSelectElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'SELECT'); }
  }
  class MockHTMLDialogElement {
    static [Symbol.hasInstance](inst) { return Boolean(inst && inst.tagName === 'DIALOG'); }
  }

  const { sandbox } = runSandbox(
    dom,
    stBundle,
    async (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true } };
      if (msg.method === 'servers.list') {
        return {
          servers: [{ instanceKey: 'ws::api', workspaceRoot: 'D:/Demo Workspace', name: 'api', status: 'running', pid: 101, actualPort: 3000 }],
          detected: [],
          otherRunning: [],
          groups: {}
        };
      }
      if (msg.method === 'servers.logs') {
        return { name: 'api', status: 'running', actualPort: 3000, lines: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'ready' }] };
      }
      if (msg.method === 'panel.getState') {
        return {
          version: '0.21.0',
          settings: { enabled: true, modules: { quotaGuard: { enabled: true, quota: {}, cacheProtection: {}, modelRouting: { roles: {} }, swarmWorkflow: {}, sessionRelay: {} }, devServers: {}, insights: {} } },
          quota: { available: false },
          events: [],
          routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
          updateState: { status: 'current', currentVersion: '0.21.0' },
          catalog: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high'] }], effortLabels: { high: 'High' }, researchSubagentModels: [{ id: 'flash', label: 'flash' }] }
        };
      }
      if (msg.method === 'insights.getSettings') {
        return { enabled: true, sessionTabsEnabled: true, contextModalShortcut: 'Ctrl+Alt+K' };
      }
      if (msg.method === 'insights.sessionOverviewCard') {
        return createPhase4OverviewCardResponse(msg.params?.conversationId || 'conv-esc-p4');
      }
      if (msg.method === 'insights.session') {
        return createPhase4RichSessionResponse(msg.params?.conversationId || 'conv-esc-p4');
      }
      if (msg.method === 'insights.previewFile') {
        return {
          schemaVersion: 1, ok: true, path: 'D:/Demo Workspace/src/a.ts', displayPath: 'src/a.ts', name: 'a.ts',
          kind: 'code', language: 'typescript', mimeType: 'text/plain', bytes: 16, lineCount: 1, truncated: false, content: 'const x = 1;'
        };
      }
      return {};
    },
    {
      HTMLInputElement: MockHTMLInputElement,
      HTMLSelectElement: MockHTMLSelectElement,
      HTMLDialogElement: MockHTMLDialogElement
    }
  );

  const versionedSp = spBundle.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, JSON.stringify('0.8.0-test'));
  vm.runInContext(versionedSp, sandbox);

  const dispatchRealEscape = () => {
    let prevented = false;
    let stopped = false;
    const ev = {
      key: 'Escape',
      get defaultPrevented() { return prevented; },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; }
    };
    const captureListeners = trackedWinKeydown.filter((item) => item.capture).map((item) => item.fn);
    const bubbleListeners = trackedWinKeydown.filter((item) => !item.capture).map((item) => item.fn);
    for (const fn of captureListeners) fn(ev);
    if (!stopped) {
      for (const fn of [...(dom.docListeners.get('keydown') || [])]) fn(ev);
    }
    if (!stopped) {
      for (const fn of bubbleListeners) fn(ev);
    }
    return { prevented, stopped };
  };

  try {
    // 验证 overview-client 与 sidebar-panel 均在 window capture 注册 keydown
    assert.equal(trackedWinKeydown.filter((i) => i.capture).length >= 2, true);

    // 1. 打开 session-tabs 抽屉、overview-client 浮窗、sidebar-panel 浮层
    sandbox.__tiangongNative.sessionTabs.setActiveTab('context');
    const ov = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => [...ov.shadowRoot.querySelectorAll('button')].some((b) => b.textContent === '预览'));
    [...ov.shadowRoot.querySelectorAll('button')].find((b) => b.textContent === '预览').click();
    const ovDrawer = ov.shadowRoot.querySelector('.tg-drawer');
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    await waitFor(() => dom.overviewPanel.querySelector('[data-tg-action="toggle-log"]'));
    dom.overviewPanel.querySelector('[data-tg-action="toggle-log"]').click();
    const expandBtn = await waitFor(() => [...dom.overviewPanel.querySelectorAll('button')].find((b) => b.textContent === '浮窗'));
    expandBtn.click();
    await waitFor(() => dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'));

    sandbox.__tiangongNative.panel.open();
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), true);

    // 2. 在无 data-tiangong-root 属性的 body 子 ShadowRoot 中打开 <dialog open>，且焦点在 document.body
    const plainHost = dom.documentObj.createElement('div');
    const plainShadow = plainHost.attachShadow({ mode: 'open' });
    const dlg = dom.documentObj.createElement('dialog');
    dlg.open = true;
    dlg.setAttribute('open', '');
    plainShadow.appendChild(dlg);
    dom.body.appendChild(plainHost);
    dom.documentObj.activeElement = dom.body;

    const r0 = dispatchRealEscape();
    assert.equal(r0.prevented, false);
    assert.equal(r0.stopped, false);
    assert.ok(dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'));
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), true);
    assert.equal(ovDrawer.classList.contains('is-open'), true);

    // 3. 移除 <dialog open> 后，单次 Escape 仅关闭最顶层 1 个浮层（不双关）
    dlg.open = false;
    dlg.removeAttribute('open');
    plainHost.remove();

    const r1 = dispatchRealEscape();
    assert.equal(r1.prevented, true);
    assert.equal(r1.stopped, true);
    assert.equal(dom.documentObj.querySelector('[data-tiangong-root="dev-servers-modal"]'), null, '第 1 次 Escape 仅关闭 dev-servers-modal');
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), true, '第 1 次 Escape 不得同时关闭 sidebar-panel');
    assert.equal(ovDrawer.classList.contains('is-open'), true, '第 1 次 Escape 不得同时关闭 session-tabs 抽屉');

    const r2 = dispatchRealEscape();
    assert.equal(r2.prevented, true);
    assert.equal(r2.stopped, true);
    assert.equal(sandbox.__tiangongNative.panel.isOpen(), false, '第 2 次 Escape 仅关闭 sidebar-panel');
    assert.equal(ovDrawer.classList.contains('is-open'), true, '第 2 次 Escape 不得同时关闭 session-tabs 抽屉');

    const r3 = dispatchRealEscape();
    assert.equal(r3.prevented, true);
    assert.equal(ovDrawer.classList.contains('is-open'), false, '第 3 次 Escape 关闭 session-tabs 抽屉');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
  assert.equal(trackedWinKeydown.length, 0, 'dispose() 必须按匹配 capture 标志对称反注册全部 window keydown 监听器');
});
