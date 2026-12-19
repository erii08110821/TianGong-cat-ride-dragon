import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { cloneDefaults, loadSettings, saveSettings } from '../src/core/settings.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const FORBIDDEN_TAGS = new Set(['script', 'link', 'iframe', 'object', 'embed']);

function decodeHtmlEntities(raw) {
  return String(raw || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (_m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent === 'nbsp') return '\u00a0';
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    return _m;
  });
}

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
    attrs[name] = decodeHtmlEntities(rawVal);
    hasAny = true;
  }
  return hasAny ? attrs : null;
}

function parseStaticHtmlToAst(fragment) {
  const rootChildren = [];
  const stack = [{ tag: '#root', lowerTag: '#root', children: rootChildren }];
  const len = fragment.length;
  let pos = 0;

  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt === -1) {
      const tail = fragment.slice(pos);
      if (tail && !/^\s+$/.test(tail)) {
        stack[stack.length - 1].children.push(decodeHtmlEntities(tail.replace(/\s+/g, ' ')));
      }
      break;
    }
    if (lt > pos) {
      const textChunk = fragment.slice(pos, lt);
      if (textChunk && !/^\s+$/.test(textChunk)) {
        stack[stack.length - 1].children.push(decodeHtmlEntities(textChunk.replace(/\s+/g, ' ')));
      }
    }
    if (fragment.startsWith('<!--', lt)) {
      const endComment = fragment.indexOf('-->', lt + 4);
      if (endComment === -1) throw new Error('静态模板包含未闭合的 HTML 注释');
      pos = endComment + 3;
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
    if (gt >= len) throw new Error(`静态模板标签未闭合：${fragment.slice(lt, lt + 60)}`);

    const inner = fragment.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner) continue;

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      const top = stack[stack.length - 1];
      if (stack.length <= 1 || top.lowerTag !== closeName) {
        throw new Error(`静态模板闭合标签不匹配：期望 </${top.tag}>，实际 </${closeName}>`);
      }
      stack.pop();
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const cleanInner = selfClosing ? inner.slice(0, -1).trim() : inner;
    const tagMatch = cleanInner.match(/^([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*)$/);
    if (!tagMatch) throw new Error(`静态模板标签语法无效：<${inner.slice(0, 60)}>`);

    const tagName = tagMatch[1];
    const lowerTag = tagName.toLowerCase();
    if (FORBIDDEN_TAGS.has(lowerTag)) throw new Error(`静态模板严禁包含标签 <${tagName}>`);
    const attrs = parseAttributes(tagMatch[2]);
    const children = [];
    const node = [tagName, attrs];
    stack[stack.length - 1].children.push(node);

    if (!selfClosing && !VOID_HTML_TAGS.has(lowerTag)) {
      node[2] = children;
      stack.push({ tag: tagName, lowerTag, children, node });
    }
  }

  if (stack.length !== 1) throw new Error(`静态模板存在未闭合标签：<${stack[stack.length - 1].tag}>`);

  function compact(nodes) {
    return nodes.map((n) => {
      if (typeof n === 'string') return n;
      const [t, a, c] = n;
      if (Array.isArray(c) && c.length > 0) return [t, a, compact(c)];
      return a ? [t, a] : [t, null];
    });
  }
  return compact(rootChildren);
}

function findAstNodeById(nodes, targetId) {
  for (const node of nodes || []) {
    if (!Array.isArray(node)) continue;
    const [, attrs, children] = node;
    if (attrs && attrs.id === targetId) return node;
    if (Array.isArray(children)) {
      const hit = findAstNodeById(children, targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function collectAstText(node) {
  if (typeof node === 'string') return node;
  if (!Array.isArray(node)) return '';
  return (node[2] || []).map(collectAstText).join('');
}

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

function assertSafeText(label, text) {
  const forbiddenApiPattern = new RegExp(
    `\\b(?:${['inner', 'HTML'].join('')}|${['outer', 'HTML'].join('')}|${['insert', 'Adjacent', 'HTML'].join('')})\\b`
  );
  assert.equal(forbiddenApiPattern.test(text), false, `${label} 严禁包含受限 DOM 注入 API`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 严禁包含 emoji`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 严禁包含转义 emoji`);
}

function loadTemplateAstAndStyles() {
  const pkgMeta = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.9.0').trim();
  const cssText = readFileSync(join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  const templateHtml = readFileSync(join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  const rawLogo = readFileSync(join(ROOT_DIR, 'assets/logo.svg'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor" stroke-width="8">`);

  const bodyMatch = templateHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.ok(bodyMatch, 'src/ui/index.html 必须包含 <body> 节点');
  const bodyMarkup = bodyMatch[1]
    .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
    .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => rawLogo);

  return {
    pkgVersion,
    cssText,
    templateHtml,
    panelTemplateAst: parseStaticHtmlToAst(bodyMarkup),
    navLogoAst: parseStaticHtmlToAst(rawLogo)[0] || null
  };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待异步断言条件超时');
}

function createMockDomSandbox() {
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
      this.scrollHeight = 400;
      this.scrollTop = 0;
      this.clientHeight = 300;
      this._textContent = '';
      this.shadowRoot = null;
      this.validity = { badInput: false, rangeUnderflow: false, rangeOverflow: false };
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
    get ownerDocument() {
      return documentObj;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === documentObj.documentElement || cur === documentObj.body) return true;
        if (cur.tagName === '#SHADOW') {
          cur = cur.host || null;
          continue;
        }
        if (cur.parentNode) {
          if (Array.isArray(cur.parentNode.children) && !cur.parentNode.children.includes(cur)) {
            return false;
          }
          cur = cur.parentNode;
        } else {
          return false;
        }
      }
      return false;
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
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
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
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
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
      sr.activeElement = null;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      this.shadowRoot = sr;
      return sr;
    }
    showModal() {
      this.open = true;
      const autoFocusEl =
        this.querySelector('[autofocus]') ||
        this.querySelector('button, input, select, [tabindex]') ||
        this;
      if (autoFocusEl && typeof autoFocusEl.focus === 'function') {
        autoFocusEl.focus();
      }
    }
    close() {
      this.open = false;
      this.dispatch('close', { target: this });
    }
    focus(opts) {
      this.lastFocusOptions = opts;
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
      if (documentObj) {
        documentObj.activeElement = targetForScope;
      }
      this.dispatch('focus', { target: this });
    }
    select() {}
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
      if (child.tagName === '#FRAGMENT') {
        const moved = [...child.children];
        child.children = [];
        for (const c of moved) this.appendChild(c);
        return child;
      }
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
        if (typeof n === 'string') {
          this.appendChild(documentObj.createTextNode(n));
        } else if (n) {
          this.appendChild(n);
        }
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
    dispatch(type, eventObj = {}) {
      let defaultPrevented = false;
      const ev = {
        type,
        target: this,
        currentTarget: this,
        button: 0,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {},
        ...eventObj
      };
      let cur = this;
      let stopped = false;
      ev.stopPropagation = () => { stopped = true; };
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(type) || []) {
          fn(ev);
        }
        cur = cur.parentNode || null;
      }
      return ev;
    }
    click() {
      return this.dispatch('click', { button: 0 });
    }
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
          const [, attr, val] = m;
          if (val === undefined) {
            if (!this.hasAttribute(attr)) return false;
          } else if (this.getAttribute(attr) !== val) {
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
          if (c.nodeType === 1 && parts.some((p) => c.matchesSingle(p))) {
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

  documentObj = {
    hidden: false,
    activeElement: body,
    head,
    body,
    documentElement,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (text) => {
      const n = new MockNode('#TEXT');
      n._textContent = String(text ?? '');
      return n;
    },
    createDocumentFragment: () => new MockNode('#FRAGMENT'),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };

  class MockHTMLInputElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'INPUT');
    }
  }
  class MockHTMLSelectElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'SELECT');
    }
  }
  class MockHTMLDialogElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'DIALOG');
    }
  }

  const windowObj = {
    innerHeight: 900,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {}
  };

  return {
    MockNode,
    documentObj,
    windowObj,
    body,
    MockHTMLInputElement,
    MockHTMLSelectElement,
    MockHTMLDialogElement
  };
}

async function mountPanelInMockSandbox({ initialSettings, callHostImpl, onOpenReleaseNotes, extraGlobals = {}, mountOptions = {} }) {
  const { pkgVersion, cssText, panelTemplateAst } = loadTemplateAstAndStyles();
  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongPanelMod',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion)
    },
    write: false,
    minify: false
  });
  assert.equal(built.errors.length, 0);
  assert.equal(built.warnings.length, 0);
  const appCode = built.outputFiles[0].text;
  assertSafeText('src/ui/app.ts bundle', appCode);

  const dom = createMockDomSandbox();
  const hostEl = new dom.MockNode('div');
  dom.body.appendChild(hostEl);

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    navigator: {},
    HTMLInputElement: dom.MockHTMLInputElement,
    HTMLSelectElement: dom.MockHTMLSelectElement,
    HTMLDialogElement: dom.MockHTMLDialogElement,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    console,
    ...extraGlobals
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox);

  const rpcCalls = [];
  let state = structuredClone(initialSettings);

  const panel = sandbox.TianGongPanelMod.mountTianGongPanel(hostEl, {
    version: pkgVersion,
    templateAst: panelTemplateAst,
    stylesCss: cssText,
    initialTab: 'settings',
    ...(typeof onOpenReleaseNotes === 'function' ? { onOpenReleaseNotes } : {}),
    ...mountOptions,
    callHost: async (method, params) => {
      rpcCalls.push({ method, params: params ? structuredClone(params) : {} });
      if (typeof callHostImpl === 'function') {
        return callHostImpl(method, params, {
          getState: () => state,
          setState: (next) => { state = next; }
        });
      }
      if (method === 'panel.getState') {
        return {
          version: pkgVersion,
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
      if (method === 'panel.getRuntimeHealth') {
        return {
          checkedAt: Date.now(),
          overallStatus: 'ok',
          sidecar: { id: 'tiangong-bridge', version: pkgVersion, pid: 1000, startedAt: Date.now(), uptimeMs: 1000, dataDir: '', runningServersCount: 0 },
          cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
          launcher: null,
          tasks: []
        };
      }
      return {};
    }
  });

  await waitFor(() => rpcCalls.some((c) => c.method === 'panel.getState'));
  await new Promise((r) => setTimeout(r, 20));

  return {
    panel,
    shadowRoot: hostEl.shadowRoot,
    rpcCalls,
    sandbox,
    dom
  };
}

test('G4 card: mounted panel reads isolated Sidecar, keeps disabled history, supports keyboard and shows only 20 rows', async t => {
  const { panelFixture, withPanelSidecar } = await import('./helpers/m2-panel.mjs');
  const f = panelFixture(t);
  f.index(Array.from({ length: 21 }, (_, i) => f.row(i, { state: i === 0 ? 'RUNNING' : 'IN_REVIEW' })));
  await withPanelSidecar(f, async rpc => {
    const session = await mountPanelInMockSandbox({
      initialSettings: f.settings,
      callHostImpl: (method, params) => {
        if (['panel.getState', 'panel.catRideDragonRuns'].includes(method)) return rpc(method, params);
        if (method === 'panel.getCapabilities') return { hooks: [], roles: [] };
        return {};
      },
    });
    const { panel, shadowRoot: sr, rpcCalls } = session;
    const byId = id => sr.getElementById(id);
    const card = byId('crd-status-card');
    const body = byId('crd-status-body');
    try {
      // The loopback RPC can outlast the mock mount delay. A late boot refresh
      // would invalidate the first card request while we inspect its notice.
      await waitFor(() => byId('save-status').textContent === '已同步最新状态');
      assert.ok(byId('subpanel-guard-capabilities').contains(card));
      assert.deepEqual(sr.querySelector('.primary-tablist').querySelectorAll('button').map(b => b.id),
        ['tab-insights', 'tab-evolution', 'tab-dev-servers', 'tab-guard', 'tab-services', 'tab-settings']);
      assert.equal(card.querySelectorAll('button').length, 1);
      assert.equal(card.querySelector('button').id, 'btn-crd-status-refresh');
      assert.equal(card.querySelectorAll('input, select, a').length, 0);
      assert.equal(rpcCalls.filter(c => c.method === 'panel.catRideDragonRuns').length, 0);
      panel.selectTab('guard');
      byId('subtab-guard-audit').dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
      assert.equal(sr.activeElement, byId('subtab-guard-capabilities'));
      await waitFor(() => body.children.length === 20);
      assert.equal(byId('crd-status-running').textContent, '1 条');
      assert.equal(byId('crd-status-pending').textContent, '20 条');
      assert.equal(byId('crd-status-total').textContent, '21 条');
      assert.match(byId('crd-status-switches').textContent, /全局 开.*模块 关.*守卫 开.*未生效/);
      assert.match(byId('crd-status-notice').textContent, /仍有未审结/);
      assert.deepEqual(body.children[0].children.map(c => c.textContent), ['示例0', '执行中', '2/4', '3', '1.3s']);
      assert.doesNotMatch(card.textContent, /fixture-run|rollback|[A-Z]:\\/);
      const region = byId('crd-status-region');
      assert.equal(region.getAttribute('tabindex'), '0');
      region.scrollTop = 90;
      region.focus();
      f.index([f.row(42, { archived: true })]);
      saveSettings({ modules: { catRideDragon: { enabled: true } } }, f);
      byId('btn-cap-refresh').click();
      await waitFor(() => body.textContent.includes('示例42'));
      assert.match(body.textContent, /已归档/);
      assert.equal(byId('crd-status-badge').textContent, '已生效');
      assert.equal(sr.activeElement, region);
      assert.equal(region.scrollTop, 90);
      assert.ok(rpcCalls.filter(c => c.method === 'panel.catRideDragonRuns').every(c => c.params.summaryOnly));
      f.index([]);
      byId('btn-crd-status-refresh').click();
      await waitFor(() => byId('crd-status-notice').textContent.includes('暂无'));
      assert.equal(region.hidden, true);
      assert.equal(sr.activeElement, byId('btn-crd-status-refresh'));
      assert.equal(byId('crd-status-total').textContent, '0 条');
      panel.selectTab('settings');
      byId('snav-agent').click();
      await waitFor(() => rpcCalls.some(c => c.method === 'panel.catRideDragonRuns' && !c.params.summaryOnly));
      const search = byId('settings-search-input');
      for (const term of ['联动工程蓝图', 'worktree']) {
        search.value = term;
        search.dispatch('input');
        assert.equal(byId('fs-cat-ride-dragon').hasAttribute('hidden'), false);
      }
    } finally { panel.unmount(); }
  });
});

test('G4 lifecycle: delayed loading, incomplete counts, retry, refresh races, tab changes and disposal', async t => {
  const { panelFixture } = await import('./helpers/m2-panel.mjs');
  const f = panelFixture(t);
  const pending = [];
  const response = name => ({
    ok: true,
    summary: { scope: 'all-local-workspaces', complete: false, running: null, pending: 2, total: 2,
      switches: { globalEnabled: true, moduleEnabled: true, stopGuardEnabled: false } },
    runs: [{ workspaceName: name, round: 1, maxRounds: 3, status: 'FAILED', changedFilesCount: 2, durationMs: 80 }],
  });
  const { panel, shadowRoot: sr, dom } = await mountPanelInMockSandbox({
    initialSettings: f.settings,
    callHostImpl: (method, params) => {
      if (method === 'panel.getState') return { settings: f.settings, events: [] };
      if (method === 'panel.getCapabilities') return { hooks: [], roles: [] };
      if (method === 'panel.catRideDragonRuns' && params.summaryOnly) {
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      }
      return {};
    },
  });
  const byId = id => sr.getElementById(id);
  const body = byId('crd-status-body');
  const notice = byId('crd-status-notice');
  const refresh = byId('btn-crd-status-refresh');
  const caps = byId('subtab-guard-capabilities');
  const timers = [];
  const later = dom.windowObj.setTimeout;
  dom.windowObj.setTimeout = (fn, ms) => { timers.push(ms); return later(fn, ms); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  let unmounted = false;
  try {
    panel.selectTab('guard');
    caps.click();
    assert.equal(notice.textContent, '');
    assert.ok(timers.some(ms => ms >= 150 && ms <= 200));
    await waitFor(() => notice.textContent.includes('正在读取'));
    pending.shift().reject(new Error('private failure text'));
    await waitFor(() => notice.textContent.includes('重试'));
    assert.doesNotMatch(notice.textContent, /private/);
    refresh.focus();
    refresh.click();
    refresh.click();
    const stale = pending.shift();
    pending.shift().resolve(response('当前'));
    await waitFor(() => body.textContent.includes('当前'));
    stale.resolve(response('旧结果'));
    await settle();
    assert.equal(sr.activeElement, refresh);
    assert.match(body.textContent, /当前/);
    assert.doesNotMatch(body.textContent, /旧结果/);
    assert.equal(byId('crd-status-running').textContent, '未知');
    assert.equal(byId('crd-status-pending').textContent, '至少 2 条');
    assert.match(notice.textContent, /数据不完整/);
    refresh.click();
    byId('subtab-guard-audit').click();
    pending.shift().resolve(response('失效子视图'));
    await settle();
    assert.match(body.textContent, /当前/);
    caps.click();
    panel.selectTab('settings');
    pending.shift().resolve(response('失效视图'));
    await settle();
    assert.match(body.textContent, /当前/);
    panel.selectTab('guard');
    const afterDispose = pending.shift();
    assert.ok(afterDispose);
    panel.unmount();
    unmounted = true;
    afterDispose.resolve(response('卸载后'));
    await settle();
    assert.doesNotMatch(body.textContent, /失效|卸载后/);
  } finally {
    dom.windowObj.setTimeout = later;
    if (!unmounted) panel.unmount();
  }
});

test('命令提醒单独核对七天回放，排除其他工作区、过期和非 AG 命令，取消不写入', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createCdpBridge } = await import('../src/sidecar/cdp-bridge.mjs');
  const { createInboxProposal, listInboxProposals } = await import('../src/core/evolution-store.mjs');
  const { initSearchFtsSchema, getSearchFtsDbPath } = await import('../src/core/session-search-fts.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tg-panel-command-'));
  const dataDir = join(dir, 'data');
  const bridge = createCdpBridge({ dataDir, supervisor: {}, appDataDir: join(dir, 'app'),
    pluginRoot: join(dir, 'plugin'), portFile: join(dir, 'none') });
  t.after(async () => { await bridge.stop(); rmSync(dir, { recursive: true, force: true }); });
  const initialSettings = saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, { dataDir });
  const item = createInboxProposal({ title: '检查构建条件', targetKind: 'memory_private',
    workspaceHash: 'a123456789abcdef', evidence: { source: 'fixture' }, draftPayload: { guidance: '核对版本',
      triggers: [{ kind: 'command', value: 'example build' }] } }, { dataDir });
  const args = { proposalId: item.id, targetKind: 'memory_private' };
  assert.equal((await bridge.dispatchRpc('evolution.previewReminders', args)).available, false);
  mkdirSync(join(dataDir, 'db'), { recursive: true });
  const db = new DatabaseSync(getSearchFtsDbPath({ dataDir }));
  try {
    initSearchFtsSchema(db, { ftsAvailable: false });
    const insert = db.prepare('INSERT INTO search_docs(source,conversation_id,turn_index,ts,workspace_hash,role,cmd_or_err,indexed_ms) VALUES(?,?,?,?,?,?,?,1)');
    for (let i = 0; i < 7; i++) insert.run(i === 3 ? 'claude' : 'antigravity', i === 1 ? 'one' : 'two', i,
      Date.now() - (i === 4 ? 8 * 86400000 : 10), i === 5 ? 'other' : 'a123456789abcdef',
      i === 6 ? 'error' : 'command', i === 2 ? 'other' : 'example build private-argument');
  } finally { db.close(); }
  const result = await bridge.dispatchRpc('evolution.previewReminders', args);
  assert.equal(result.sampled, 3);
  assert.deepEqual(result.counts, [{ hits: 2, sessions: 2 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-argument/);
  const methods = new Set(['panel.getState', 'evolution.listInbox', 'evolution.getSummary', 'evolution.previewReminders']);
  const { panel, shadowRoot: sr } = await mountPanelInMockSandbox({
    initialSettings, callHostImpl: async (method, params) =>
      methods.has(method) ? bridge.dispatchRpc(method, structuredClone(params || {})) : {}
  });
  t.after(() => panel.unmount());
  panel.selectTab('evolution');
  const card = () => sr.querySelector('[data-proposal-id="' + item.id + '"]');
  await waitFor(card);
  card().querySelector('[data-evo-action="approve_private"]').click();
  const dialog = sr.getElementById('evo-choice-dialog');
  await waitFor(() => dialog.open);
  assert.match(dialog.textContent, /匹配 2 次，涉及 2 个会话/);
  sr.getElementById('evo-choice-cancel').click();
  assert.equal(listInboxProposals({ dataDir })[0].status, 'pending');
});

test('审批与撤销后同步可校准项，旧表单和延迟保存不覆盖新设置', async t => {
  const { createCdpBridge } = await import('../src/sidecar/cdp-bridge.mjs');
  const { createServerSupervisor } = await import('../src/modules/dev-servers/supervisor.mjs');
  const { createInboxProposal } = await import('../src/core/evolution-store.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tg-panel-cal-'));
  const dataDir = join(dir, 'data');
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir, supervisor, appDataDir: join(dir, 'app'), pluginRoot: join(dir, 'plugin'), portFile: join(dir, 'none')
  });
  const methods = new Set(['panel.getState', 'panel.saveSettings', 'evolution.listInbox', 'evolution.getSummary',
    'evolution.decideProposal', 'evolution.undoCalibration', 'evolution.listCalibrations', 'evolution.listRulePatches']);
  const initialSettings = saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, { dataDir });
  const cases = [
    ['uiCraft', 'autoInjectEnabled', 'ui-craft-auto-inject', true, false],
    ['sculta3d', 'autoInjectEnabled', 'sculta-3d-auto-inject', true, false],
    ['dailyReview', 'minSubstantiveFiles', 'daily-review-min-files', 3, 7]
  ];
  const proposals = cases.map(([group, field, , currentValue, suggestedValue]) => createInboxProposal({
    title: '校准 ' + group, targetKind: 'tiangong_calibration',
    draftPayload: { settingPath: group + '.' + field, currentValue, suggestedValue, reason: '调整频率' }
  }, { dataDir }));
  const { panel, shadowRoot: sr, rpcCalls } = await mountPanelInMockSandbox({
    initialSettings, callHostImpl: async (method, params) =>
      methods.has(method) ? bridge.dispatchRpc(method, structuredClone(params || {})) : {}
  });
  t.after(async () => {
    panel.unmount();
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(dir, { recursive: true, force: true });
  });
  panel.selectTab('evolution');
  for (const [i, item] of proposals.entries()) {
    const [group, field, control, before, after] = cases[i];
    const displayed = () => typeof before === 'boolean' ? sr.getElementById(control).checked : Number(sr.getElementById(control).value);
    const actual = () => loadSettings({ dataDir }).modules.quotaGuard[group][field];
    const card = () => sr.querySelector('[data-proposal-id="' + item.id + '"]');
    await waitFor(card);
    card().querySelector('[data-evo-action="approve_private"]').click();
    await waitFor(() => sr.getElementById('evo-choice-dialog').open);
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => sr.querySelector('[data-undo-calibration="' + (i + 1) + '"]'));
    assert.equal(actual(), after);
    panel.notifyEvolutionUpdated({ action: 'approve_private', targetKind: 'tiangong_calibration' });
    await waitFor(() => displayed() === after);
    panel.selectTab('settings');
    const other = sr.getElementById('ui-craft-static-audit');
    other.checked = !other.checked;
    other.dispatch('change');
    await waitFor(() => loadSettings({ dataDir }).modules.quotaGuard.uiCraft.staticAuditEnabled === other.checked);
    const patch = rpcCalls.filter(c => c.method === 'panel.saveSettings').at(-1).params.patch;
    assert.equal(Object.hasOwn(patch.modules.quotaGuard[group], field), false);
    assert.equal(actual(), after);
    await bridge.dispatchRpc('evolution.undoCalibration', { id: i + 1 });
    panel.notifyEvolutionUpdated({ action: 'calibrationUndone' });
    await waitFor(() => displayed() === before);
    assert.equal(actual(), before);
    panel.selectTab('evolution');
  }
  const stale = { modules: { quotaGuard: { dailyReview: { minSubstantiveFiles: 6 } } } };
  saveSettings(stale, { dataDir });
  await assert.rejects(bridge.dispatchRpc('panel.saveSettings', {
    patch: { modules: { quotaGuard: { dailyReview: { minSubstantiveFiles: 4 } } } },
    expectedCalibration: { dailyReview: { minSubstantiveFiles: 3 } }
  }), /已变化/);
  assert.equal(loadSettings({ dataDir }).modules.quotaGuard.dailyReview.minSubstantiveFiles, 6);
});

test('settings-panel: 静态模板 AST 闭合门禁、7 项新控件存在性、编码安全及 CSS 规则校验', async () => {
  const checkedFiles = ['src/ui/index.html', 'src/ui/app.ts', 'src/ui/quota-history-view.ts', 'src/ui/styles.css'];
  for (const rel of checkedFiles) {
    const buf = readFileSync(join(ROOT_DIR, rel));
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertSafeText(rel, buf.toString('utf8'));
  }

  const { templateHtml, panelTemplateAst, cssText, pkgVersion, navLogoAst } = loadTemplateAstAndStyles();
  assert.ok(panelTemplateAst.length > 0);
  const idCounts = new Map();
  for (const m of templateHtml.matchAll(/\bid="([^"]+)"/g)) {
    idCounts.set(m[1], (idCounts.get(m[1]) || 0) + 1);
  }
  const dupIds = [...idCounts.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(dupIds, [], `index.html 严禁出现重复 id: ${JSON.stringify(dupIds)}`);
  assert.match(cssText, /\.insights-options-grid\s*\{/);
  assert.match(cssText, /\.confirm-dialog p\s*\{[\s\S]*?white-space:\s*pre-wrap;/);
  const policyHintNode = findAstNodeById(panelTemplateAst, 'policy-allow-repo-hint');
  assert.ok(policyHintNode, '模板缺少 #policy-allow-repo-hint');
  assert.match(collectAstText(policyHintNode), /\.tiangong\/policy\.json/);
  assert.match(cssText, /\.hint\.is-error\s*\{[\s\S]*?color:\s*var\(--danger\);/);
  assert.match(cssText, /input\.is-invalid[\s\S]*?border-color:\s*var\(--danger\);/);

  const expectedSelectControls = [
    { id: 'insights-context-placement', name: 'insights.contextPlacement', values: ['all', 'tab', 'sidebar', 'hide'] },
    { id: 'insights-auto-overview-steps', name: 'insights.overviewAutoSteps', values: ['0', '100', '200', '300'] },
    { id: 'insights-delta-base', name: 'insights.defaultDeltaBase', values: ['turn', 'step'] },
    { id: 'insights-tool-sort', name: 'insights.defaultToolSort', values: ['size', 'count', 'name'] },
    { id: 'insights-file-sort', name: 'insights.defaultFileSort', values: ['count', 'lines', 'latest', 'path', 'name'] }
  ];

  for (const spec of expectedSelectControls) {
    const node = findAstNodeById(panelTemplateAst, spec.id);
    assert.ok(node, `模板缺少控件 #${spec.id}`);
    assert.equal(node[0].toLowerCase(), 'select');
    assert.equal(node[1]?.name, spec.name);
    const optValues = (node[2] || [])
      .filter((c) => Array.isArray(c) && c[0].toLowerCase() === 'option')
      .map((c) => c[1]?.value);
    assert.deepEqual(optValues, spec.values, `#${spec.id} option 枚举值不匹配`);
  }

  const jumpNode = findAstNodeById(panelTemplateAst, 'insights-context-jump');
  assert.ok(jumpNode, '模板缺少控件 #insights-context-jump');
  assert.equal(jumpNode[0].toLowerCase(), 'input');
  assert.equal(jumpNode[1]?.type, 'checkbox');
  assert.equal(jumpNode[1]?.name, 'insights.contextJumpEnabled');

  const shortcutNode = findAstNodeById(panelTemplateAst, 'insights-modal-shortcut');
  assert.ok(shortcutNode, '模板缺少控件 #insights-modal-shortcut');
  assert.equal(shortcutNode[0].toLowerCase(), 'input');
  assert.equal(shortcutNode[1]?.type, 'text');
  assert.equal(shortcutNode[1]?.name, 'insights.contextModalShortcut');
  assert.equal(shortcutNode[1]?.placeholder, 'Ctrl+Alt+K');

  const shortcutHint = findAstNodeById(panelTemplateAst, 'insights-modal-shortcut-hint');
  assert.ok(shortcutHint, '模板缺少 #insights-modal-shortcut-hint 提示文案');
  assert.match(collectAstText(shortcutHint), /修饰键\+字母\/数字.*Ctrl\+Alt\+K/);

  const fsUiCraft = findAstNodeById(panelTemplateAst, 'fs-ui-craft');
  assert.ok(fsUiCraft, '模板缺少 #fs-ui-craft 设置卡片');
  const fsRepoHygiene = findAstNodeById(panelTemplateAst, 'fs-repo-hygiene');
  assert.ok(fsRepoHygiene, '模板缺少 #fs-repo-hygiene 设置卡片');
  const fsSculta3d = findAstNodeById(panelTemplateAst, 'fs-sculta-3d');
  assert.ok(fsSculta3d, '模板缺少 #fs-sculta-3d 设置卡片');
  const fsCatRideDragon = findAstNodeById(panelTemplateAst, 'fs-cat-ride-dragon');
  assert.ok(fsCatRideDragon, '模板缺少 #fs-cat-ride-dragon 设置卡片');
  const qgFieldsArea = findAstNodeById(panelTemplateAst, 'quota-guard-fields-area');
  const qgCardIds = (qgFieldsArea?.[2] || []).filter((n) => Array.isArray(n) && n[1]?.id).map((n) => n[1].id);
  const dailyIdx = qgCardIds.indexOf('fs-daily-review');
  const uiCraftIdx = qgCardIds.indexOf('fs-ui-craft');
  const repoHygieneIdx = qgCardIds.indexOf('fs-repo-hygiene');
  const scultaIdx = qgCardIds.indexOf('fs-sculta-3d');
  const catRideDragonIdx = qgCardIds.indexOf('fs-cat-ride-dragon');
  const workflowIdx = qgCardIds.indexOf('fs-workflow');
  assert.ok(
    dailyIdx >= 0 &&
    uiCraftIdx === dailyIdx + 1 &&
    repoHygieneIdx === uiCraftIdx + 1 &&
    scultaIdx === repoHygieneIdx + 1 &&
    catRideDragonIdx === scultaIdx + 1 &&
    workflowIdx === catRideDragonIdx + 1,
    '#fs-ui-craft、#fs-repo-hygiene、#fs-sculta-3d 与 #fs-cat-ride-dragon 必须依次紧邻于 #fs-daily-review 后、#fs-workflow 前'
  );

  for (const spec of [
    { id: 'sculta-3d-enabled', name: 'sculta3d.enabled' },
    { id: 'sculta-3d-auto-inject', name: 'sculta3d.autoInjectEnabled' }
  ]) {
    const node = findAstNodeById(panelTemplateAst, spec.id);
    assert.ok(node, `模板缺少控件 #${spec.id}`);
    assert.equal(node[0].toLowerCase(), 'input');
    assert.equal(node[1]?.type, 'checkbox');
    assert.equal(node[1]?.name, spec.name);
  }
  assert.ok(findAstNodeById(panelTemplateAst, 'cap-dr-stats-grid'), '模板缺少日常审查门禁观测容器 #cap-dr-stats-grid');
  assert.ok(findAstNodeById(panelTemplateAst, 'cap-plugin-tax-table'), '模板缺少插件上下文税表格 #cap-plugin-tax-table');

  for (const spec of [
    { id: 'ui-craft-enabled', name: 'uiCraft.enabled' },
    { id: 'ui-craft-auto-inject', name: 'uiCraft.autoInjectEnabled' },
    { id: 'ui-craft-static-audit', name: 'uiCraft.staticAuditEnabled' }
  ]) {
    const node = findAstNodeById(panelTemplateAst, spec.id);
    assert.ok(node, `模板缺少控件 #${spec.id}`);
    assert.equal(node[0].toLowerCase(), 'input');
    assert.equal(node[1]?.type, 'checkbox');
    assert.equal(node[1]?.name, spec.name);
  }

  const findLabelFor = (nodes, targetId) => {
    for (const n of nodes || []) {
      if (!Array.isArray(n)) continue;
      if (n[0].toLowerCase() === 'label' && n[1]?.for === targetId) return n;
      const hit = findLabelFor(n[2], targetId);
      if (hit) return hit;
    }
    return null;
  };

  for (const spec of [
    { id: 'repo-hygiene-enabled', name: 'repoHygiene.enabled', tag: 'input', type: 'checkbox' },
    { id: 'repo-hygiene-commit-gate', name: 'repoHygiene.commitGateEnabled', tag: 'input', type: 'checkbox' },
    { id: 'repo-hygiene-review-attach', name: 'repoHygiene.reviewAttachEnabled', tag: 'input', type: 'checkbox' },
    { id: 'repo-hygiene-personal-paths', name: 'repoHygiene.blockPersonalPaths', tag: 'select' },
    { id: 'repo-hygiene-max-intercepts', name: 'repoHygiene.maxInterceptsPerBatch', tag: 'input', type: 'number' }
  ]) {
    const node = findAstNodeById([fsRepoHygiene], spec.id);
    assert.ok(node, `模板 #fs-repo-hygiene 缺少控件 #${spec.id}`);
    assert.equal(node[0].toLowerCase(), spec.tag);
    assert.equal(node[1]?.name, spec.name);
    if (spec.type) assert.equal(node[1]?.type, spec.type);
    const labelNode = findLabelFor([fsRepoHygiene], spec.id);
    assert.ok(labelNode && collectAstText(labelNode).trim().length > 0, `#${spec.id} 缺少 <label for="${spec.id}">`);
    const describedBy = node[1]?.['aria-describedby'];
    assert.ok(describedBy, `#${spec.id} 必须绑定 aria-describedby`);
    const hintNode = findAstNodeById([fsRepoHygiene], describedBy);
    assert.ok(hintNode && collectAstText(hintNode).trim().length > 0, `#${spec.id} aria-describedby 指向的 #${describedBy} 不存在或为空`);
  }

  const rhPolicySelect = findAstNodeById([fsRepoHygiene], 'repo-hygiene-personal-paths');
  const rhPolicyValues = (rhPolicySelect[2] || [])
    .filter((c) => Array.isArray(c) && c[0].toLowerCase() === 'option')
    .map((c) => c[1]?.value);
  assert.deepEqual(rhPolicyValues, ['remote_only', 'always', 'warn_only']);

  const rhMaxIntNode = findAstNodeById([fsRepoHygiene], 'repo-hygiene-max-intercepts');
  assert.equal(rhMaxIntNode[1]?.min, '1');
  assert.equal(rhMaxIntNode[1]?.max, '5');
  assert.equal(rhMaxIntNode[1]?.step, '1');
  assert.equal(rhMaxIntNode[1]?.inputmode, 'numeric');

  const scrollBottomBtn = findAstNodeById(panelTemplateAst, 'btn-logs-scroll-bottom');
  assert.ok(scrollBottomBtn, '日志弹窗缺少 #btn-logs-scroll-bottom 回底按钮');
  assert.equal(scrollBottomBtn[1]?.type, 'button');
  const serverLogsDialogAst = findAstNodeById(panelTemplateAst, 'server-logs-dialog');
  assert.ok(serverLogsDialogAst, '模板缺少 #server-logs-dialog 浮层');
  assert.ok(findAstNodeById([serverLogsDialogAst], 'logs-close-top'), '#server-logs-dialog 必须保留 #logs-close-top 关闭按钮');
  assert.equal(findAstNodeById([serverLogsDialogAst], 'btn-logs-close'), null, '#server-logs-dialog 不得存在重复的 #btn-logs-close 关闭按钮');
  assert.match(cssText, /\.logs-viewer\s*\{[\s\S]*?overscroll-behavior:\s*contain/);
  assert.match(cssText, /\.doc-preview-body\s*\{[\s\S]*?overscroll-behavior:\s*contain/);
  assert.match(cssText, /\.logs-viewer\s*\{[\s\S]*?font-variant-numeric:\s*tabular-nums/);
  assert.match(cssText, /\.events-empty-state\s*\{/);
  assert.match(
    cssText,
    /:host\(\[data-tiangong-root="panel-overlay"\]\)\s*\{[^}]*width:\s*auto;/,
    'styles.css 必须为 panel-overlay 宿主设置 width: auto 防止右溢出裁切'
  );
  assert.match(
    cssText,
    /@media\s*\(\s*max-width:\s*640px\s*\)\s*\{[\s\S]*?:host\(\[data-tiangong-root="panel-overlay"\]\)\s*\{[^}]*left:\s*0\s*!important;[^}]*right:\s*0\s*!important;[^}]*width:\s*auto;/,
    'styles.css 必须在 @media (max-width: 640px) 中为 panel-overlay 强制 left: 0 !important'
  );
  assert.match(
    cssText,
    /@media\s*\(\s*max-width:\s*640px\s*\)\s*\{[\s\S]*?\.numeric-grid[\s\S]*?grid-template-columns:\s*1fr;/,
    'styles.css 必须在 @media (max-width: 640px) 中使 .numeric-grid 单列排布防窄屏溢出'
  );

  // 验证 sidebar-panel.js 整体浏览器打包零报错且零受限 DOM API
  const sidebarBuilt = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/sidecar/sidebar-panel.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_PANEL_TEMPLATE_AST__: JSON.stringify(panelTemplateAst),
      __TIANGONG_PANEL_STYLES_CSS__: JSON.stringify(cssText),
      __TIANGONG_LOGO_AST__: JSON.stringify(navLogoAst)
    },
    write: false,
    minify: true
  });
  assert.equal(sidebarBuilt.errors.length, 0);
  assert.equal(sidebarBuilt.warnings.length, 0);
  assertSafeText('sidebar-panel bundle', sidebarBuilt.outputFiles[0].text);
});

test('settings-panel: renderSettings 非法/缺失值安全回退、全量双向往返保存与非法快捷键回退', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-settings-panel-'));
  try {
    // 1. 构造含非法值与缺失字段的初始配置，验证 renderSettings 安全回退默认值
    const dirtySettings = cloneDefaults();
    dirtySettings.modules.insights = {
      enabled: true,
      sessionTabsEnabled: true,
      resetTabOnConversationChange: true,
      fleetTabVisibility: 'always',
      defaultOverviewRange: '7d',
      defaultTimelineGranularity: 'turn',
      defaultTimelineMode: 'total',
      contextPlacement: 'invalid-place',
      overviewAutoSteps: 999,
      defaultDeltaBase: 'invalid-base',
      defaultToolSort: 'invalid-tool',
      defaultFileSort: 'invalid-file',
      contextJumpEnabled: 'not-a-boolean',
      contextModalShortcut: 'Ctrl+Alt+Shift+Meta+K'
    };

    const sessionA = await mountPanelInMockSandbox({ initialSettings: dirtySettings });
    try {
      const sr = sessionA.shadowRoot;
      assert.equal(sr.getElementById('insights-context-placement').value, 'all');
      assert.equal(sr.getElementById('insights-auto-overview-steps').value, '200');
      assert.equal(sr.getElementById('insights-delta-base').value, 'turn');
      assert.equal(sr.getElementById('insights-tool-sort').value, 'size');
      assert.equal(sr.getElementById('insights-file-sort').value, 'count');
      assert.equal(sr.getElementById('insights-context-jump').checked, true);
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Alt+K');
    } finally {
      sessionA.panel.unmount();
    }

    // 1b. 完全缺失 modules.insights 对象时同样安全回退默认值
    const missingInsights = cloneDefaults();
    delete missingInsights.modules.insights;
    const sessionMissing = await mountPanelInMockSandbox({ initialSettings: missingInsights });
    try {
      const sr = sessionMissing.shadowRoot;
      assert.equal(sr.getElementById('insights-context-placement').value, 'all');
      assert.equal(sr.getElementById('insights-auto-overview-steps').value, '200');
      assert.equal(sr.getElementById('insights-delta-base').value, 'turn');
      assert.equal(sr.getElementById('insights-tool-sort').value, 'size');
      assert.equal(sr.getElementById('insights-file-sort').value, 'count');
      assert.equal(sr.getElementById('insights-context-jump').checked, true);
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Alt+K');
    } finally {
      sessionMissing.panel.unmount();
    }

    // 2. 使用真实 settings.mjs 持久化闭环，验证非默认回填 + 修改 7 项字段提交 + 非法快捷键回退
    const customInitial = saveSettings({
      modules: {
        insights: {
          contextPlacement: 'tab',
          overviewAutoSteps: 100,
          defaultDeltaBase: 'step',
          defaultToolSort: 'count',
          defaultFileSort: 'lines',
          contextJumpEnabled: false,
          contextModalShortcut: 'Alt+M'
        }
      }
    }, { dataDir });

    const sessionB = await mountPanelInMockSandbox({
      initialSettings: customInitial,
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.9.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.9.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.9.0' }
          };
        }
        if (method === 'panel.getRuntimeHealth') {
          return {
            checkedAt: Date.now(),
            overallStatus: 'ok',
            sidecar: { id: 'tiangong-bridge', version: '0.9.0', pid: 1000, startedAt: Date.now(), uptimeMs: 1000, dataDir, runningServersCount: 0 },
            cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
            launcher: null,
            tasks: []
          };
        }
        return {};
      }
    });

    try {
      const sr = sessionB.shadowRoot;
      const placementEl = sr.getElementById('insights-context-placement');
      const autoStepsEl = sr.getElementById('insights-auto-overview-steps');
      const deltaBaseEl = sr.getElementById('insights-delta-base');
      const toolSortEl = sr.getElementById('insights-tool-sort');
      const fileSortEl = sr.getElementById('insights-file-sort');
      const jumpEl = sr.getElementById('insights-context-jump');
      const shortcutEl = sr.getElementById('insights-modal-shortcut');
      const shortcutHintEl = sr.getElementById('insights-modal-shortcut-hint');
      const formEl = sr.getElementById('settings-form');

      // 校验首次挂载回填非默认值
      assert.equal(placementEl.value, 'tab');
      assert.equal(autoStepsEl.value, '100');
      assert.equal(deltaBaseEl.value, 'step');
      assert.equal(toolSortEl.value, 'count');
      assert.equal(fileSortEl.value, 'lines');
      assert.equal(jumpEl.checked, false);
      assert.equal(shortcutEl.value, 'Alt+M');

      // 阻止表单回车默认提交
      const submitEv = formEl.dispatch('submit');
      assert.equal(submitEv.defaultPrevented, true, 'settings-form 必须拦截 submit 默认提交');

      // 修改全部 7 项新偏好设置（含快捷键首尾空白自动 trim）
      placementEl.value = 'sidebar';
      placementEl.dispatch('change');
      autoStepsEl.value = '300';
      autoStepsEl.dispatch('change');
      deltaBaseEl.value = 'turn';
      deltaBaseEl.dispatch('change');
      toolSortEl.value = 'name';
      toolSortEl.dispatch('change');
      fileSortEl.value = 'path';
      fileSortEl.dispatch('change');
      jumpEl.checked = true;
      jumpEl.dispatch('change');
      shortcutEl.value = '  Ctrl+Alt+P  ';
      shortcutEl.dispatch('change');

      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
      await waitFor(() => loadSettings({ dataDir }).modules.insights.contextModalShortcut === 'Ctrl+Alt+P');

      const saveCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      const savedInsightsPatch = saveCall.params.patch.modules.insights;
      assert.equal(savedInsightsPatch.contextPlacement, 'sidebar');
      assert.strictEqual(savedInsightsPatch.overviewAutoSteps, 300, 'overviewAutoSteps 必须采集为数字');
      assert.equal(savedInsightsPatch.defaultDeltaBase, 'turn');
      assert.equal(savedInsightsPatch.defaultToolSort, 'name');
      assert.equal(savedInsightsPatch.defaultFileSort, 'path');
      assert.strictEqual(savedInsightsPatch.contextJumpEnabled, true);
      assert.equal(savedInsightsPatch.contextModalShortcut, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P', '提交后快捷键输入框应同步为 trim 后结果');

      const persisted = loadSettings({ dataDir }).modules.insights;
      assert.equal(persisted.contextPlacement, 'sidebar');
      assert.strictEqual(persisted.overviewAutoSteps, 300);
      assert.equal(persisted.defaultDeltaBase, 'turn');
      assert.equal(persisted.defaultToolSort, 'name');
      assert.equal(persisted.defaultFileSort, 'path');
      assert.strictEqual(persisted.contextJumpEnabled, true);
      assert.equal(persisted.contextModalShortcut, 'Ctrl+Alt+P');

      // 校验输入中间态（Ctrl+）触发轻量错误提示且不保存非法字符串
      const savesBeforeInvalidInput = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Ctrl+';
      shortcutEl.dispatch('input');
      assert.equal(shortcutHintEl.classList.contains('is-error'), true);
      assert.equal(shortcutEl.classList.contains('is-invalid'), true);
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      await new Promise((r) => setTimeout(r, 520));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesBeforeInvalidInput,
        '键入非法中间态不得触发保存'
      );

      // 提交非法快捷键（change + focusout）时还原为当前已保存有效快捷键 Ctrl+Alt+P，不得发覆盖保存 RPC
      shortcutEl.value = 'bad-shortcut-F12';
      shortcutEl.dispatch('change');
      shortcutEl.dispatch('focusout');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesBeforeInvalidInput,
        '提交非法快捷键不得触发覆盖保存 RPC'
      );
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);
      assert.equal(shortcutHintEl.classList.contains('is-error'), true);
      assert.match(shortcutHintEl.textContent, /Ctrl\+Alt\+P/);

      // 校验合法 input 防抖保存（450ms 后自动保存 Alt+J）与失焦 focusout 兜底还原
      const savesBeforeDebounce = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Alt+J';
      shortcutEl.dispatch('input');
      assert.equal(shortcutHintEl.classList.contains('is-error'), false);
      assert.equal(shortcutEl.classList.contains('is-invalid'), false);
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);
      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeDebounce);
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1).params.patch.modules.insights.contextModalShortcut,
        'Alt+J'
      );

      // 重复修饰键 Ctrl+Ctrl+K 必须被拒收，且触发 change+focusout 后仍保留 Alt+J 不发 RPC
      const savesAfterAltJ = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Ctrl+Ctrl+K';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      shortcutEl.dispatch('change');
      shortcutEl.dispatch('focusout');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(shortcutEl.value, 'Alt+J', '重复修饰键应被拒收并还原为已保存的 Alt+J');
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesAfterAltJ,
        '重复修饰键不得触发保存 RPC'
      );

      // 合法输入启动 450ms 防抖后，100ms 退格成非法态必须取消防抖定时器且不再发 RPC
      shortcutEl.value = 'Ctrl+Alt+M';
      shortcutEl.dispatch('input');
      await new Promise((r) => setTimeout(r, 100));
      shortcutEl.value = 'Ctrl+Alt+';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      await new Promise((r) => setTimeout(r, 520));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesAfterAltJ,
        '合法输入后退格成非法态必须取消防抖不再发 RPC'
      );
      assert.equal(loadSettings({ dataDir }).modules.insights.contextModalShortcut, 'Alt+J');

      // 直接 focusout 还原已保存快捷键 Alt+J
      shortcutEl.value = 'still-invalid';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      shortcutEl.dispatch('focusout');
      assert.equal(shortcutEl.value, 'Alt+J', 'focusout 时非法未提交值应还原为当前已保存有效快捷键');
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);

      // 验证关闭自动切换（0）和 hide/latest/name 边界组合，以及快捷键未提交非法态时改其他控件仍保留已保存 Alt+J
      const savesBeforeZero = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'invalid-raw-value';
      autoStepsEl.value = '0';
      placementEl.value = 'hide';
      fileSortEl.value = 'latest';
      fileSortEl.dispatch('change');

      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeZero);
      const lastCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      assert.strictEqual(lastCall.params.patch.modules.insights.overviewAutoSteps, 0);
      assert.equal(lastCall.params.patch.modules.insights.contextPlacement, 'hide');
      assert.equal(lastCall.params.patch.modules.insights.defaultFileSort, 'latest');
      assert.equal(
        lastCall.params.patch.modules.insights.contextModalShortcut,
        'Alt+J',
        '改动其他控件时，非法编辑态快捷键必须回退为已保存的 Alt+J 而非默认值'
      );

      // 验证小写输入 ctrl+alt+p 自动规范保存为 Ctrl+Alt+P
      const savesBeforeLower = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = '  ctrl+alt+p  ';
      shortcutEl.dispatch('change');
      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeLower);
      const lowerCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      assert.equal(lowerCall.params.patch.modules.insights.contextModalShortcut, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P');
      assert.equal(loadSettings({ dataDir }).modules.insights.contextModalShortcut, 'Ctrl+Alt+P');
    } finally {
      sessionB.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v2.38.0 适配: 账号邮箱隐私联动（auto / mask / show）零明文脱敏与冷启动自动化豁免开关', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-privacy-'));
  const secretEmailA = 'alice.secret@example.com';
  const secretEmailB = 'bob.work@corp.example.com';
  try {
    const quotaFixture = {
      available: true,
      accountEmail: secretEmailA,
      fiveHour: { remainingPct: 68, resetTimeMs: Date.now() + 3600_000, ageMinutes: 1, fresh: true },
      weekly: { remainingPct: 82, resetTimeMs: Date.now() + 86400_000, ageMinutes: 1, fresh: true }
    };
    const quotaHistoryFixture = {
      accounts: [secretEmailA, secretEmailB],
      cycles: [
        {
          cycleKey: `${secretEmailA}::gemini-5h@${Date.now() + 3600_000}`,
          id: 'c1',
          accountEmail: secretEmailA,
          window: '5h',
          active: true,
          fresh: true,
          remainingPct: 68,
          usedPct: 32,
          cycleStartMs: Date.now() - 3600_000,
          resetTimeMs: Date.now() + 3600_000,
          lastAt: Date.now() - 60_000,
          checkpointCount: 4,
          observedCostUsd: 1.2,
          usdPerPct: 0.04,
          estimateUsd: 4.0,
          remainingUsd: 2.72
        },
        {
          cycleKey: `${secretEmailB}::gemini-weekly@${Date.now() - 3600_000}`,
          id: 'c2',
          accountEmail: secretEmailB,
          window: 'weekly',
          active: false,
          fresh: false,
          remainingPct: 45,
          usedPct: 55,
          cycleStartMs: Date.now() - 86400_000,
          resetTimeMs: Date.now() - 3600_000,
          lastAt: Date.now() - 7200_000,
          checkpointCount: 6,
          observedCostUsd: 8.5,
          usdPerPct: 0.15,
          estimateUsd: 15.0,
          remainingUsd: 6.75
        }
      ]
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.11.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'config.json' },
            quota: quotaFixture,
            quotaHistory: quotaHistoryFixture,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.11.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: quotaFixture,
            updateState: { status: 'current', currentVersion: '0.11.1' }
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const quotaBadges = sr.getElementById('quota-badges');
      const acctSelect = sr.getElementById('quota-history-account');
      const historyBody = sr.getElementById('quota-history-tbody');
      const privacySel = sr.getElementById('insights-account-email-privacy');
      const exemptAutoEl = sr.getElementById('cold-exempt-automation');

      // 默认配置应为 auto 且豁免定时自动化开启
      assert.equal(privacySel.value, 'auto');
      assert.equal(exemptAutoEl.checked, true);

      // 1) auto 模式下收到宿主 hostPrivacy.hideAccountEmail=true -> 全链路零明文邮箱（含 textContent / title / option.value）
      const dumpVisibleAndAttrs = (root) => {
        const parts = [];
        const walk = (n) => {
          if (!n) return;
          if (n.textContent) parts.push(String(n.textContent));
          if (typeof n.getAttribute === 'function') {
            for (const attr of ['title', 'value', 'data-cycle-key', 'data-cycle-row', 'aria-label']) {
              const v = n.getAttribute(attr);
              if (v) parts.push(String(v));
            }
          }
          if (n.attributes instanceof Map) {
            for (const v of n.attributes.values()) {
              if (v) parts.push(String(v));
            }
          }
          if (n.title) parts.push(String(n.title));
          if (typeof n.value === 'string' && n.value) parts.push(n.value);
          for (const c of n.children || []) walk(c);
        };
        walk(root);
        return parts.join(' | ');
      };

      const maskedDump = [
        dumpVisibleAndAttrs(quotaBadges),
        dumpVisibleAndAttrs(acctSelect),
        dumpVisibleAndAttrs(historyBody)
      ].join('\n');
      assert.equal(maskedDump.includes(secretEmailA), false, '隐私隐藏态下不得出现当前账号明文邮箱');
      assert.equal(maskedDump.includes(secretEmailB), false, '隐私隐藏态下不得出现历史账号明文邮箱');
      assert.match(quotaBadges.textContent, /已隐藏/);

      // 在隐私隐藏态下仍可按脱敏下拉选项准确筛选单账号周期
      acctSelect.value = '__acct_idx_1';
      acctSelect.dispatch('change');
      assert.equal(
        historyBody.querySelectorAll('tr.qh-row').length,
        1,
        `筛选 __acct_idx_1 后应显示 1 条真实周期行，实际：opts=${JSON.stringify(acctSelect.options.map((o) => [o.value, o.textContent]))} win=${JSON.stringify(sr.getElementById('quota-history-window').value)} html=${dumpVisibleAndAttrs(historyBody)}`
      );

      // 2) 手动切到 show -> 恢复显示真实邮箱，且同步保存设置与豁免开关
      privacySel.value = 'show';
      exemptAutoEl.checked = false;
      privacySel.dispatch('change');
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
      const saved = loadSettings({ dataDir });
      assert.equal(saved.modules.insights.accountEmailPrivacy, 'show');
      assert.equal(saved.modules.quotaGuard.cacheProtection.exemptAutomationColdStart, false);
      assert.ok(quotaBadges.textContent.includes(secretEmailA));
      assert.ok(
        dumpVisibleAndAttrs(historyBody).includes(secretEmailB),
        `切到 show 并保存后历史表格必须立刻恢复显示真实邮箱，实际：${dumpVisibleAndAttrs(historyBody)}`
      );
      assert.ok(
        dumpVisibleAndAttrs(acctSelect).includes(secretEmailA),
        `切到 show 并保存后账号筛选器必须立刻恢复显示真实邮箱，实际：${dumpVisibleAndAttrs(acctSelect)}`
      );

      // 3) 切到 mask -> 即便宿主未隐藏也强制脱敏（顶栏、筛选器与历史表格三处同步清零）
      session.panel.setHostHideEmail(false);
      privacySel.value = 'mask';
      privacySel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.accountEmailPrivacy === 'mask');
      const remaskedDump = [
        dumpVisibleAndAttrs(quotaBadges),
        dumpVisibleAndAttrs(acctSelect),
        dumpVisibleAndAttrs(historyBody)
      ].join('\n');
      assert.equal(remaskedDump.includes(secretEmailA), false, '切到 mask 后不得残留当前账号明文邮箱');
      assert.equal(remaskedDump.includes(secretEmailB), false, '切到 mask 后不得残留历史账号明文邮箱');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图: 驾驶舱浅样本历史基线估算、池/范围/空转筛选、按需轨迹展开与实时广播不弹回', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-ui-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const history30d = {
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: ['user@example.com'],
      storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 5, archiveYears: [2025], queriedArchiveYears: [] },
      cycles: [
        // 当前活跃浅样本（仅用 1.5%，应自动按历史基线估算剩余价值）
        {
          cycleKey: 'k-act-5h',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.985,
          remainingPct: 98.5,
          usedPct: 1.5,
          cycleStartMs: now - 30 * 60_000,
          resetTimeMs: now + 4.5 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 2,
          observedCostUsd: 6,
          observedRequests: 20,
          observedTokens: 12_000_000,
          estimateUsd: 400,
          usdPerPct: 4,
          remainingUsd: 394,
          confidence: 'low'
        },
        // 历史深度样本 1 & 2（~$550 满池基线）
        {
          cycleKey: 'k-hist-1',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 0.8,
          remainingPct: 80,
          usedPct: 20,
          cycleStartMs: now - 24 * 3600_000,
          resetTimeMs: now - 19 * 3600_000,
          lastAt: now - 20 * 3600_000,
          checkpointCount: 8,
          observedCostUsd: 110,
          observedRequests: 150,
          observedTokens: 250_000_000,
          estimateUsd: 550,
          usdPerPct: 5.5,
          remainingUsd: 440,
          confidence: 'high',
          reboundCount: 4
        },
        {
          cycleKey: 'k-hist-2',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 0.82,
          remainingPct: 82,
          usedPct: 18,
          cycleStartMs: now - 48 * 3600_000,
          resetTimeMs: now - 43 * 3600_000,
          lastAt: now - 44 * 3600_000,
          checkpointCount: 6,
          observedCostUsd: 100.8,
          observedRequests: 120,
          observedTokens: 210_000_000,
          estimateUsd: 560,
          usdPerPct: 5.6,
          remainingUsd: 459.2,
          confidence: 'high'
        },
        // 0% 空转记录（默认应被隐藏）
        {
          cycleKey: 'k-idle-0',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 1,
          remainingPct: 100,
          usedPct: 0,
          cycleStartMs: now - 72 * 3600_000,
          resetTimeMs: now - 67 * 3600_000,
          lastAt: now - 67 * 3600_000,
          checkpointCount: 1,
          observedCostUsd: 0,
          observedRequests: 0,
          isIdle: true
        },
        // 3P 池记录（默认 Gemini 池下应隐藏，切到 3P 池可见）
        {
          cycleKey: 'k-3p-1',
          id: 'user@example.com::3p-5h',
          accountEmail: 'user@example.com',
          poolKey: '3p',
          bucketId: '3p-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.9,
          remainingPct: 90,
          usedPct: 10,
          cycleStartMs: now - 3600_000,
          resetTimeMs: now + 4 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 3,
          observedCostUsd: 20,
          observedRequests: 30,
          estimateUsd: 200,
          usdPerPct: 2,
          remainingUsd: 180,
          confidence: 'high'
        }
      ]
    };

    const history365d = {
      ...history30d,
      rangeDays: 365,
      cycles: [
        ...history30d.cycles,
        {
          ...history30d.cycles[1],
          cycleKey: 'k-hist-old',
          lastAt: now - 200 * 24 * 3600_000,
          resetTimeMs: now - 200 * 24 * 3600_000 + 5 * 3600_000
        }
      ]
    };

    let actDetailCalls = 0;
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.12.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: false, detected: false, source: '' },
            quota: { available: true, accountEmail: 'user@example.com', fiveHour: history30d.cycles[0], weekly: null },
            quotaHistory: history30d,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.12.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getQuotaHistory') {
          return params?.rangeDays === 365 ? history365d : history30d;
        }
        if (method === 'panel.getQuotaCycleDetail') {
          if (params?.cycleKey === 'k-act-5h') {
            actDetailCalls += 1;
            const checkpoints = actDetailCalls === 1
              ? [
                { atMs: now - 30 * 60_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 60_000, fraction: 0.985, observedCost: 6, observedRequests: 20, observedTokens: 12_000_000 }
              ]
              : [
                { atMs: now - 30 * 60_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 10 * 60_000, fraction: 0.985, observedCost: 6, observedRequests: 20, observedTokens: 12_000_000 },
                { atMs: now, fraction: 0.96, observedCost: 22, observedRequests: 60, observedTokens: 45_000_000 }
              ];
            return {
              available: true,
              cycleKey: 'k-act-5h',
              cycle: { ...history30d.cycles[0], checkpointCount: checkpoints.length },
              checkpoints
            };
          }
          return {
            available: true,
            cycleKey: params?.cycleKey,
            cycle: history30d.cycles[1],
            checkpoints: [
              { atMs: now - 24 * 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
              { atMs: now - 22 * 3600_000, fraction: 0.9, observedCost: 55, observedRequests: 75, observedTokens: 120_000_000 },
              { atMs: now - 20 * 3600_000, fraction: 0.8, observedCost: 110, observedRequests: 150, observedTokens: 250_000_000 }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const cockpit = sr.getElementById('quota-cockpit-grid');
      const healthKpis = sr.getElementById('quota-health-kpis');
      const trendChart = sr.getElementById('quota-trend-chart');
      const tbody = sr.getElementById('quota-history-tbody');
      const hideIdleEl = sr.getElementById('quota-history-hide-idle');

      // 1) 默认选中 Gemini 池 + 隐藏 0% 空转 -> 展示 3 条非空转 Gemini 周期；趋势图默认选中周限额且排在首位
      assert.equal(tbody.children.length, 3, '默认应仅显示 3 条非空转 Gemini 周期');
      assert.match(cockpit.textContent, /按历史基线估算/, '浅样本（<3%）当前周期应明确提示按历史基线估算剩余价值');
      assert.ok(cockpit.querySelector('.qh-cockpit-diag.is-info'), '浅样本（<3%）即使初估偏低也不得误弹 is-danger 告警');
      assert.equal(cockpit.querySelector('.qh-cockpit-diag.is-danger'), null);

      const trendBtns = sr.getElementById('quota-trend-window-toggle').querySelectorAll('button.qh-pill-btn');
      assert.equal(trendBtns.length, 2);
      assert.match(trendBtns[0].textContent, /周限额趋势/, '周限额趋势按钮须排在首位');
      assert.equal(trendBtns[0].getAttribute('aria-pressed'), 'true', '趋势图默认须选中周限额');
      assert.equal(trendBtns[1].getAttribute('aria-pressed'), 'false');

      // 切换至 5h 趋势查看本夹具中的 5h 历史基线与趋势图
      trendBtns[1].dispatch('click');
      assert.match(healthKpis.textContent, /基本稳定/);
      assert.ok(trendChart.querySelectorAll('svg').length === 1, '应渲染原生 SVG 跨周期价值趋势图');
      const baseLbl = trendChart.querySelector('text.qh-svg-baseline-label');
      assert.ok(baseLbl, '趋势图应渲染加权基线图例文本');
      assert.ok(Number(baseLbl.getAttribute('y')) <= 20, '加权基线图例必须置于绘图区上方留白栏（y <= 20），避免遮挡折线与圆点');

      // 2) 取消勾选隐藏空转 -> 显示 4 条 Gemini 周期
      hideIdleEl.checked = false;
      hideIdleEl.dispatch('change');
      assert.equal(tbody.children.length, 4);

      // 3) 点击 3P 池切换 -> 仅显示 1 条 3P 周期
      const pool3pBtn = sr.getElementById('quota-history-pool-group').querySelectorAll('button[data-pool]').find((b) => b.getAttribute('data-pool') === '3p');
      pool3pBtn.dispatch('click');
      assert.equal(tbody.children.length, 1);

      // 切回 Gemini 池并重新勾选隐藏空转
      const poolGeminiBtn = sr.getElementById('quota-history-pool-group').querySelectorAll('button[data-pool]').find((b) => b.getAttribute('data-pool') === 'gemini');
      poolGeminiBtn.dispatch('click');
      hideIdleEl.checked = true;
      hideIdleEl.dispatch('change');
      assert.equal(tbody.children.length, 3);

      // 4) 点击「轨迹」按需调用 panel.getQuotaCycleDetail 并插入详情行（含双曲线 SVG）
      const expandBtn = tbody.querySelectorAll('button.qh-expand-btn')[1];
      expandBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaCycleDetail'));
      await waitFor(() => tbody.querySelectorAll('tr.qh-detail-row').length === 1 && tbody.querySelectorAll('svg.qh-detail-svg').length === 1);
      assert.equal(tbody.children.length, 4, '展开 1 行后应为 3 数据行 + 1 轨迹详情行');

      // 5) 切换时间范围到「1 年」调用 panel.getQuotaHistory({ rangeDays: 365 }) 并等待 1 年数据落表
      const range1yBtn = sr.getElementById('quota-history-range-group').querySelectorAll('button[data-range]').find((b) => b.getAttribute('data-range') === '365');
      range1yBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365));
      await waitFor(() => sr.getElementById('quota-history-heading').textContent.includes('近 1 年') && tbody.querySelectorAll('tr.qh-row').length === 4);

      // 6) 展开活跃周期（k-act-5h）后，依次收到后台 30 天 quota-updated 广播与手动 panel.refresh()，
      //    视图均须维持 365 天不回退，且活跃展开行自动重新拉取新轨迹点并保留 2 行双曲线 SVG
      const actExpandBtn = tbody.querySelectorAll('button.qh-expand-btn')[0];
      actExpandBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h'));
      await waitFor(() => tbody.querySelectorAll('tr.qh-detail-row').length === 2 && tbody.querySelectorAll('svg.qh-detail-svg').length === 2);
      assert.equal(tbody.children[0].getAttribute('data-cycle-row'), 'row-0');
      assert.equal(tbody.children[1].classList.contains('qh-detail-row'), true, '活跃行紧邻下方应为对应轨迹详情行');
      assert.equal(tbody.children[1].querySelectorAll('svg.qh-detail-svg').length, 1);
      assert.ok(tbody.children[1].textContent.includes('98.50%'));
      assert.equal(tbody.children[1].textContent.includes('96.00%'), false);

      const prev365Calls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      const prevActDetailCalls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h').length;
      session.panel.updateQuota({
        available: true,
        accountEmail: 'user@example.com',
        fiveHour: history30d.cycles[0],
        weekly: null,
        history: history30d
      });
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > prev365Calls);
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h').length > prevActDetailCalls);
      await waitFor(() => tbody.children[1]?.textContent?.includes('96.00%'));
      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'), '后台 30 天广播不得打断 1 年视图');
      assert.equal(tbody.querySelectorAll('tr.qh-detail-row').length, 2, '实时广播后两条已展开详情行均须保留');
      assert.equal(tbody.querySelectorAll('svg.qh-detail-svg').length, 2, '实时广播后两条已展开周期的轨迹 SVG 均不得消失');
      assert.equal(tbody.children[1].querySelectorAll('svg.qh-detail-svg').length, 1);
      assert.ok(tbody.children[1].textContent.includes('$22.00'), '活跃展开行必须刷新出最新采样点消费明细');

      // 7) 点击顶栏刷新（panel.getState 返回 30 天切片）同样维持 1 年跨度不静默覆盖
      const beforeRefresh365 = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      await session.panel.refresh();
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > beforeRefresh365);
      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'), 'refresh 后仍须保持 1 年视图');
      assert.equal(tbody.querySelectorAll('tr.qh-row').length, 4, 'refresh 后 1 年视图数据行数不得被 30 天切片静默覆盖');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图 Major-2 回归: 重拉失败保底多账号脱敏映射 + 明细乱序响应防护 + 活跃转归档刷新', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-m2-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const acctA = 'alice.m2@example.com';
    const acctB = 'bob.m2@example.com';

    const makeActCycle = (overrides = {}) => ({
      cycleKey: 'k-m2-act',
      id: `${acctA}::gemini-5h`,
      accountEmail: acctA,
      poolKey: 'gemini',
      bucketId: 'gemini-5h',
      window: '5h',
      active: true,
      fresh: true,
      fraction: 0.95,
      remainingPct: 95,
      usedPct: 5,
      cycleStartMs: now - 3600_000,
      resetTimeMs: now + 4 * 3600_000,
      lastAt: now - 60_000,
      checkpointCount: 2,
      observedCostUsd: 27.5,
      observedRequests: 30,
      observedTokens: 50_000_000,
      estimateUsd: 550,
      usdPerPct: 5.5,
      remainingUsd: 522.5,
      confidence: 'medium',
      ...overrides
    });

    const histCycleB = {
      cycleKey: 'k-m2-b',
      id: `${acctB}::gemini-5h`,
      accountEmail: acctB,
      poolKey: 'gemini',
      bucketId: 'gemini-5h',
      window: '5h',
      active: false,
      fresh: false,
      fraction: 0.8,
      remainingPct: 80,
      usedPct: 20,
      cycleStartMs: now - 120 * 24 * 3600_000,
      resetTimeMs: now - 120 * 24 * 3600_000 + 5 * 3600_000,
      lastAt: now - 120 * 24 * 3600_000 + 2 * 3600_000,
      checkpointCount: 4,
      observedCostUsd: 110,
      observedRequests: 90,
      observedTokens: 200_000_000,
      estimateUsd: 550,
      usdPerPct: 5.5,
      remainingUsd: 440,
      confidence: 'high'
    };

    const history30dOnlyA = {
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: [acctA],
      storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 1, archiveYears: [], queriedArchiveYears: [] },
      cycles: [makeActCycle()]
    };

    let current365Act = makeActCycle();
    let fail365 = false;
    let detailCallIdx = 0;
    let resolveSlowReq1 = null;

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.12.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'config.json' },
            quota: { available: true, accountEmail: acctA, fiveHour: current365Act, weekly: null },
            quotaHistory: history30dOnlyA,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.12.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getQuotaHistory') {
          if (params?.rangeDays === 365) {
            if (fail365) throw new Error('rpc timeout');
            return {
              available: true,
              engine: 'sqlite',
              rangeDays: 365,
              hotRetentionDays: 400,
              accounts: [acctA, acctB],
              storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 2, archiveYears: [], queriedArchiveYears: [] },
              cycles: [current365Act, histCycleB]
            };
          }
          return history30dOnlyA;
        }
        if (method === 'panel.getQuotaCycleDetail') {
          detailCallIdx += 1;
          const callNo = detailCallIdx;
          if (callNo === 1) {
            // 故意挂起第 1 次慢响应（旧 2 点 98.50%）
            return await new Promise((resolve) => {
              resolveSlowReq1 = () => resolve({
                available: true,
                cycleKey: 'k-m2-act',
                cycle: makeActCycle({ checkpointCount: 2 }),
                checkpoints: [
                  { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                  { atMs: now - 30 * 60_000, fraction: 0.985, observedCost: 8.25, observedRequests: 10, observedTokens: 15_000_000 }
                ]
              });
            });
          }
          if (callNo === 2) {
            // 第 2 次新响应立刻返回 3 点（终值 95.00% / $27.50）
            return {
              available: true,
              cycleKey: 'k-m2-act',
              cycle: makeActCycle({ checkpointCount: 3 }),
              checkpoints: [
                { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 20 * 60_000, fraction: 0.97, observedCost: 16.5, observedRequests: 20, observedTokens: 30_000_000 },
                { atMs: now - 60_000, fraction: 0.95, observedCost: 27.5, observedRequests: 30, observedTokens: 50_000_000 }
              ]
            };
          }
          // 第 3 次：周期归档后的完整 4 点（终值 88.00% / $66.00）
          return {
            available: true,
            cycleKey: 'k-m2-act',
            cycle: makeActCycle({ active: false, fresh: false, fraction: 0.88, remainingPct: 88, usedPct: 12, checkpointCount: 4, lastAt: now + 60_000 }),
            checkpoints: [
              { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
              { atMs: now - 20 * 60_000, fraction: 0.97, observedCost: 16.5, observedRequests: 20, observedTokens: 30_000_000 },
              { atMs: now - 60_000, fraction: 0.95, observedCost: 27.5, observedRequests: 30, observedTokens: 50_000_000 },
              { atMs: now + 60_000, fraction: 0.88, observedCost: 66, observedRequests: 75, observedTokens: 120_000_000 }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const quotaBadges = sr.getElementById('quota-badges');
      const acctSelect = sr.getElementById('quota-history-account');
      const tbody = sr.getElementById('quota-history-tbody');
      const range1yBtn = sr.getElementById('quota-history-range-group').querySelectorAll('button[data-range]').find((b) => b.getAttribute('data-range') === '365');

      // (a) 切到 365 天加载 2 个脱敏账号 -> 令 365 天重拉失败后收到仅 1 账号的 30 天广播
      range1yBtn.dispatch('click');
      await waitFor(() => acctSelect.options.length === 3 && tbody.querySelectorAll('tr.qh-row').length === 2);

      fail365 = true;
      const beforeFailCalls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > beforeFailCalls);
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'));
      assert.equal(acctSelect.options.length, 3, '365 天重拉失败后，不得因 30 天广播覆盖而丢失第二账号脱敏选项');
      assert.equal(tbody.querySelectorAll('tr.qh-row').length, 2, '365 天重拉失败后，视图必须保留原有双账号行');
      assert.equal(acctSelect.textContent.includes(acctA) || acctSelect.textContent.includes(acctB), false, '隐私态下不得泄露明文邮箱');
      assert.ok(
        tbody.textContent.includes('账号 1') && tbody.textContent.includes('账号 2'),
        '365 天重拉失败后，历史表格脱敏别名必须保持 账号 1 / 账号 2，不得因 currentQuotaHistory 被 30 天广播覆写而退化为 已隐藏'
      );
      assert.ok(
        quotaBadges.textContent.includes('账号 1'),
        '365 天重拉失败后，顶栏账号徽章必须保持多账号脱敏编号 账号 1'
      );

      // (b) 明细乱序响应防护：先展开触发慢 req1，再由新广播触发快 req2（3 点 95.00%），最后释放慢 req1（2 点 98.50%）
      fail365 = false;
      tbody.querySelectorAll('button.qh-expand-btn')[0].dispatch('click');
      await waitFor(() => typeof resolveSlowReq1 === 'function');

      current365Act = makeActCycle({ checkpointCount: 3 });
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => tbody.children[1]?.textContent?.includes('95.00%'));

      // 此时迟到的旧 req1 才返回，绝不得回写覆盖较新的 3 点结果
      resolveSlowReq1();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(tbody.children[1].textContent.includes('95.00%'), '较新的 3 点轨迹不得被迟到旧响应覆盖');
      assert.equal(tbody.children[1].textContent.includes('98.50%'), false, '迟到旧响应的 98.50% 不得回写进 DOM');

      // (c) 已展开活跃周期切换为 active=false 且 checkpointCount 增加 -> 必须自动刷新拉取归档终态轨迹
      const beforeArchiveDetailCalls = detailCallIdx;
      current365Act = makeActCycle({
        active: false,
        fresh: false,
        fraction: 0.88,
        remainingPct: 88,
        usedPct: 12,
        checkpointCount: 4,
        lastAt: now + 60_000
      });
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => detailCallIdx > beforeArchiveDetailCalls);
      await waitFor(() => tbody.children[1]?.textContent?.includes('88.00%'));
      assert.ok(tbody.children[1].textContent.includes('$66.00'), '活跃周期转归档后已展开详情行必须刷新出终态采样点');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图: 默认周限额趋势 + 活跃小时消耗速度 + 个人近 14 天作息折算与零明文隐私', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-burn-'));
  try {
    const now = Date.now();
    const secretEmail = 'private.dev@example.com';
    const settings = loadSettings({ dataDir });
    settings.modules.insights.accountEmailPrivacy = 'mask';

    const makeHistory = ({ withRhythm = true, weeklyTight = false, fiveHTight = false } = {}) => ({
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: [secretEmail],
      usageRhythm: withRhythm
        ? {
          [`${secretEmail}::gemini`]: {
            available: true,
            dailyActiveHours: 9.6,
            activeDays: 14,
            observedDays: 14,
            windowDays: 14,
            updatedAt: now
          }
        }
        : {},
      cycles: [
        {
          cycleKey: 'k-5h-act',
          id: `${secretEmail}::gemini-5h`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.96,
          remainingPct: 96,
          usedPct: 4,
          cycleStartMs: now - 2 * 3600_000,
          resetTimeMs: now + 3 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 8,
          observedCostUsd: 8,
          observedRequests: 90,
          observedTokens: 15_000_000,
          estimateUsd: 520,
          usdPerPct: 5.2,
          remainingUsd: 499,
          confidence: 'medium',
          activeMs: Math.round(0.8 * 3600_000),
          burnBasis: 'active',
          burnPctPerHour: fiveHTight ? 48 : 3.2,
          burnUsdPerHour: fiveHTight ? 96 : 10,
          estimatedHoursToDeplete: fiveHTight ? 2.0 : 30.0
        },
        {
          cycleKey: 'k-wk-act',
          id: `${secretEmail}::gemini-weekly`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-weekly',
          window: 'weekly',
          active: true,
          fresh: true,
          fraction: 0.92,
          remainingPct: 92,
          usedPct: 8,
          cycleStartMs: now - 24 * 3600_000,
          resetTimeMs: now + 6 * 24 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 40,
          observedCostUsd: 168,
          observedRequests: 2100,
          observedTokens: 500_000_000,
          estimateUsd: 2100,
          usdPerPct: 21,
          remainingUsd: 1932,
          confidence: 'medium',
          activeMs: Math.round(9.4 * 3600_000),
          burnBasis: 'active',
          burnPctPerHour: weeklyTight ? 2.5 : 0.85,
          burnUsdPerHour: weeklyTight ? 52.5 : 17.87,
          estimatedHoursToDeplete: weeklyTight ? 36.8 : 108.2
        },
        {
          cycleKey: 'k-wk-prev',
          id: `${secretEmail}::gemini-weekly`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-weekly',
          window: 'weekly',
          active: false,
          fresh: false,
          fraction: 0.55,
          remainingPct: 55,
          usedPct: 45,
          cycleStartMs: now - 8 * 24 * 3600_000,
          resetTimeMs: now - 24 * 3600_000,
          lastAt: now - 24 * 3600_000,
          checkpointCount: 100,
          observedCostUsd: 945,
          observedRequests: 12000,
          observedTokens: 3_000_000_000,
          estimateUsd: 2100,
          usdPerPct: 21,
          remainingUsd: 1155,
          confidence: 'high'
        }
      ]
    });

    const histNormal = makeHistory({ withRhythm: true });
    const session = await mountPanelInMockSandbox({
      initialSettings: settings,
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.13.2',
            settings,
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'test' },
            quota: { available: true, accountEmail: secretEmail, fiveHour: histNormal.cycles[0], weekly: histNormal.cycles[1] },
            quotaHistory: histNormal,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.13.2' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const cockpit = sr.getElementById('quota-cockpit-grid');
      const trendChart = sr.getElementById('quota-trend-chart');
      const healthKpis = sr.getElementById('quota-health-kpis');

      // 1) 默认即渲染周限额趋势图与基线，无需手动切换
      assert.match(healthKpis.textContent, /基本稳定/, '存在周限额历史校准样本时，首屏默认周趋势应直接计算健康度');
      assert.equal(trendChart.querySelectorAll('svg').length, 1);

      // 2) 5h 窗超 24h 活跃余量收敛为 ">24h · 本窗充裕"，不出现荒谬天数；周限额显示活跃速度与近 14 天作息折算
      const card5h = cockpit.children[0];
      const cardWeekly = cockpit.children[1];
      assert.match(card5h.textContent, /3\.2% · \$10\.0 \/ 活跃h/);
      assert.match(card5h.textContent, /持续使用 >24h · 本窗充裕/);
      assert.equal(card5h.textContent.includes('1.3d'), false, '5h 窗口不得将活跃小时换算为天数展示');
      assert.match(cardWeekly.textContent, /0\.8% · \$17\.9 \/ 活跃h|0\.9% · \$17\.9 \/ 活跃h/);
      assert.match(cardWeekly.textContent, /可撑约 108 活跃h · 按近14天\(9\.6h\/天\)约 11\.3d · 充裕/);
      assert.equal(cockpit.querySelectorAll('.qh-metric-sub.is-warn').length, 0);

      // 隐私门禁：整张驾驶舱（含悬停 title 与所有属性）不得泄漏明文邮箱
      const walkTextAndAttrs = (node) => {
        if (!node) return '';
        let buf = String(node.textContent || '') + ' ' + String(node.title || '');
        if (node.attributes && typeof node.attributes === 'object') {
          for (const [k, v] of Object.entries(node.attributes)) {
            buf += ` ${k}=${String(v)}`;
          }
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) buf += ' ' + walkTextAndAttrs(ch);
        }
        return buf;
      };
      assert.equal(walkTextAndAttrs(cockpit).includes(secretEmail), false, '脱敏模式下驾驶舱不得泄漏明文邮箱');

      // 3) 缺历史作息样本（<3 天）时：周限额不编造天数，改为展示客观剩余日均可用百分比
      const histNoRhythm = makeHistory({ withRhythm: false });
      session.panel.updateQuota({
        available: true,
        accountEmail: secretEmail,
        fiveHour: histNoRhythm.cycles[0],
        weekly: histNoRhythm.cycles[1],
        history: histNoRhythm
      });
      assert.match(cockpit.textContent, /可撑约 108 活跃h · 剩日均可用 15\.3%\/天/);

      // 4) 紧张场景：5h 持续使用 2.0h < 剩 3h 与周限额按 9.6h/天 约 3.8d < 剩 6d 均须标黄预警「早于重置」
      const histTight = makeHistory({ withRhythm: true, weeklyTight: true, fiveHTight: true });
      session.panel.updateQuota({
        available: true,
        accountEmail: secretEmail,
        fiveHour: histTight.cycles[0],
        weekly: histTight.cycles[1],
        history: histTight
      });
      assert.match(cockpit.textContent, /持续使用约 2\.0h 耗尽（早于重置）/);
      assert.match(cockpit.textContent, /可撑约 37 活跃h · 按近14天\(9\.6h\/天\)约 3\.8d 耗尽（早于重置）/);
      assert.equal(cockpit.querySelectorAll('.qh-metric-sub.is-warn').length, 2);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('面板设置：数字显示格式在国际三位制（en）与中文万进制（zh）间持久化并即时热切换', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-numfmt-'));
  const now = 1_796_600_000_000;
  try {
    const quotaFixture = {
      available: true,
      accountEmail: 'dev@example.com',
      fiveHour: { remainingPct: 80, resetTimeMs: now + 3600_000 * 3, fresh: true, ageMinutes: 1 },
      weekly: { remainingPct: 75, resetTimeMs: now + 3600_000 * 120, fresh: true, ageMinutes: 1 }
    };
    const historyPayload = {
      available: true,
      rangeDays: 30,
      accounts: ['dev@example.com'],
      cycles: [
        {
          id: 'c-numfmt-1',
          window: 'weekly',
          accountEmail: 'dev@example.com',
          active: true,
          fresh: true,
          remainingPct: 75,
          usedPct: 25,
          cycleStartMs: now - 3600_000 * 6,
          resetTimeMs: now + 3600_000 * 120,
          lastAt: now,
          checkpointCount: 3,
          observedCostUsd: 12.5,
          observedTokens: 15_600_000,
          observedRequests: 42,
          activeHours: 3.5,
          usdPerPct: 0.5,
          estimateUsd: 50,
          remainingUsd: 37.5
        }
      ]
    };
    const overviewPayload = {
      schemaVersion: 1,
      updatedAt: now,
      range: 'cycle',
      selectedDate: '',
      selectedWorkspace: '',
      query: '',
      sort: 'recent',
      page: 1,
      pageSize: 12,
      totalSessions: 1,
      kpi: {
        sessionsCount: 12_345,
        totalTokens: 1_250_000,
        totalInputTokens: 1_100_000,
        uncachedInputTokens: 200_000,
        cacheReadTokens: 900_000,
        outputTokens: 150_000,
        thinkingTokens: 100_000,
        answerTokens: 50_000,
        cacheHitRatePct: 81.8,
        estimatedCostUsd: 4.5,
        cacheDropCount: 0,
        unexpectedDropCount: 0,
        unexpectedWasteUsd: 0,
        guardSavedUsd: 0,
        activeDurationMs: 600_000
      },
      dailySeries: [],
      heatmapDays: [],
      topSkills: [],
      topTools: [],
      topCommands: [],
      models: [],
      composition: [],
      workspaces: [],
      sessions: []
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.14.1',
            settings: loadSettings({ dataDir }),
            quota: quotaFixture,
            quotaHistory: historyPayload,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.14.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: quotaFixture,
            updateState: { status: 'current', currentVersion: '0.14.1' }
          };
        }
        if (method === 'insights.overview') {
          return overviewPayload;
        }
        if (method === 'panel.getQuotaHistory') {
          return historyPayload;
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const numFmtSel = sr.getElementById('insights-number-format');
      const overviewMount = sr.getElementById('insights-overview-mount');
      const historyBody = sr.getElementById('quota-history-tbody');
      const filterEvent = sr.getElementById('filter-event');

      // 1. 审计事件筛选器不再包含已废弃的 SessionStart
      assert.equal(filterEvent.options.some((o) => o.value === 'SessionStart'), false);

      // 2. 切入洞察页并验证默认为国际三位制（en）
      session.panel.selectTab('insights');
      assert.equal(numFmtSel.value, 'en');
      await waitFor(() => overviewMount.textContent.includes('1.25M'));
      assert.ok(overviewMount.textContent.includes('1.25M'), `默认总览应展示 1.25M，实际：${overviewMount.textContent}`);
      assert.ok(historyBody.textContent.includes('15.6M tok'), `默认额度历史应展示 15.6M tok，实际：${historyBody.textContent}`);

      // 3. 切换为中文万进制（zh）-> 持久化并无刷新热切换全部数字显示
      numFmtSel.value = 'zh';
      numFmtSel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.numberFormat === 'zh');
      await waitFor(() => overviewMount.textContent.includes('125万'));
      assert.ok(overviewMount.textContent.includes('125万'), `中文万进制下总览应展示 125万，实际：${overviewMount.textContent}`);
      assert.ok(historyBody.textContent.includes('1560.0万 tok'), `中文万进制下额度历史应展示 1560.0万 tok，实际：${historyBody.textContent}`);

      // 4. 切回国际三位制（en）-> 立即还原
      numFmtSel.value = 'en';
      numFmtSel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.numberFormat === 'en');
      await waitFor(() => overviewMount.textContent.includes('1.25M'));
      assert.ok(historyBody.textContent.includes('15.6M tok'));
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('设置中心 uiCraft 开关: 默认/脏值回退、总开关联动视觉禁用、双向持久化、恢复默认与能力摘要', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-uicraft-'));
  try {
    // 1. 缺失或非法 uiCraft 配置安全回退全 true
    const dirtySettings = cloneDefaults();
    dirtySettings.modules.quotaGuard.uiCraft = {
      enabled: 'bad',
      autoInjectEnabled: null,
      staticAuditEnabled: 0
    };
    const sessionDirty = await mountPanelInMockSandbox({ initialSettings: dirtySettings });
    try {
      const sr = sessionDirty.shadowRoot;
      assert.equal(sr.getElementById('ui-craft-enabled').checked, true);
      assert.equal(sr.getElementById('ui-craft-auto-inject').checked, true);
      assert.equal(sr.getElementById('ui-craft-static-audit').checked, true);
      assert.equal(sr.getElementById('ui-craft-fields-area').classList.contains('is-disabled-area'), false);
    } finally {
      sessionDirty.panel.unmount();
    }

    // 2. 真实 settings.mjs 往返 + 联动禁用态 + 恢复默认 + 能力面板摘要
    let currentCapMode = 'default';
    saveSettings({
      modules: {
        quotaGuard: {
          uiCraft: { enabled: true, autoInjectEnabled: false, staticAuditEnabled: true }
        }
      }
    }, { dataDir });

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.17.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.17.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          const uc = next.modules.quotaGuard.uiCraft;
          currentCapMode = !uc.enabled
            ? 'off'
            : (!uc.autoInjectEnabled && uc.staticAuditEnabled
              ? 'audit_only'
              : (uc.autoInjectEnabled && !uc.staticAuditEnabled ? 'inject_only' : (uc.autoInjectEnabled || uc.staticAuditEnabled ? 'default' : 'off')));
          return {
            savedAt: Date.now(),
            settings: next,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.17.0' }
          };
        }
        if (method === 'panel.resetSettings') {
          const reseted = saveSettings(cloneDefaults(), { dataDir, replace: true });
          currentCapMode = 'default';
          return {
            settings: reseted,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.17.0' }
          };
        }
        if (method === 'panel.getCapabilities') {
          const s = loadSettings({ dataDir });
          return {
            generatedAt: Date.now(),
            injectedPromptPreview: 'preview',
            roles: [],
            guardSummary: {
              globalEnabled: s.enabled,
              quotaGuardEnabled: s.modules.quotaGuard.enabled,
              quotaEnabled: true,
              blockThirdPartyPool: true,
              coldStartBreakerEnabled: true,
              coldStartMinCtxK: 150,
              coldStartIdleMinutes: 60,
              autoReviewLoopEnabled: true,
              stopGateRequireReview: true,
              liveVerificationEnabled: true,
              liveVerifyStopGateEnabled: true,
              uiCraft: {
                enabled: s.modules.quotaGuard.uiCraft.enabled,
                autoInjectEnabled: s.modules.quotaGuard.uiCraft.autoInjectEnabled,
                staticAuditEnabled: s.modules.quotaGuard.uiCraft.staticAuditEnabled,
                mode: currentCapMode
              },
              escalationRetryLimit: 2,
              singleSession5hPct: 3,
              swarm5hSoftPct: 5,
              swarm5hHardPct: 3,
              weeklySoftPct: 2,
              weeklyHardPct: 2
            },
            hooks: [],
            mcp: { serverName: 'tiangong', configured: true, active: true, tools: [] },
            rules: { id: 'rules', relativePath: 'rules/AGENTS.md', bytes: 100, content: 'rules' },
            skills: []
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const ucEnabled = sr.getElementById('ui-craft-enabled');
      const ucAutoInject = sr.getElementById('ui-craft-auto-inject');
      const ucStaticAudit = sr.getElementById('ui-craft-static-audit');
      const ucSubArea = sr.getElementById('ui-craft-fields-area');

      // 回填非默认值（autoInjectEnabled=false）
      assert.equal(ucEnabled.checked, true);
      assert.equal(ucAutoInject.checked, false);
      assert.equal(ucStaticAudit.checked, true);
      assert.equal(ucSubArea.classList.contains('is-disabled-area'), false);

      // 关闭 uiCraft 总开关 -> 立即视觉联动禁用子区 + 持久化
      ucEnabled.checked = false;
      ucEnabled.dispatch('change');
      assert.equal(ucSubArea.classList.contains('is-disabled-area'), true);
      await waitFor(() => loadSettings({ dataDir }).modules.quotaGuard.uiCraft.enabled === false);

      // 切到能力面板验证 UI Craft 摘要显示「UI Craft 关闭」
      session.panel.selectTab('guard');
      sr.getElementById('subtab-guard-capabilities').click();
      await waitFor(() => sr.getElementById('cap-guard-flags').textContent.includes('UI Craft 关闭'));

      // 重新开启总开关并开启双子开关 -> 解除禁用态并同步能力摘要
      session.panel.selectTab('settings');
      ucEnabled.checked = true;
      ucAutoInject.checked = true;
      ucStaticAudit.checked = false;
      ucEnabled.dispatch('change');
      assert.equal(ucSubArea.classList.contains('is-disabled-area'), false);
      await waitFor(() => {
        const uc = loadSettings({ dataDir }).modules.quotaGuard.uiCraft;
        return uc.enabled === true && uc.autoInjectEnabled === true && uc.staticAuditEnabled === false;
      });

      session.panel.selectTab('guard');
      await waitFor(() => sr.getElementById('cap-guard-flags').textContent.includes('UI Craft 仅自动唤醒'));

      // 恢复默认配置 -> 全部还原为 true
      session.panel.selectTab('settings');
      sr.getElementById('btn-reset-defaults').click();
      sr.getElementById('confirm-ok').click();
      await waitFor(() => {
        const uc = loadSettings({ dataDir }).modules.quotaGuard.uiCraft;
        return uc.enabled === true && uc.autoInjectEnabled === true && uc.staticAuditEnabled === true;
      });
      assert.equal(ucEnabled.checked, true);
      assert.equal(ucAutoInject.checked, true);
      assert.equal(ucStaticAudit.checked, true);
      assert.equal(ucSubArea.classList.contains('is-disabled-area'), false);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('设置中心 repoHygiene 开关与策略: 默认/脏值回退、总开关联动禁用、保留规则字节阈值、双向持久化与恢复默认', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-repohygiene-'));
  try {
    const defaults = cloneDefaults().modules.quotaGuard.repoHygiene;

    // 1. 缺失或非法 repoHygiene 配置安全回退默认值
    const dirtySettings = cloneDefaults();
    dirtySettings.modules.quotaGuard.repoHygiene = {
      enabled: 'bad',
      commitGateEnabled: null,
      reviewAttachEnabled: 0,
      blockPersonalPaths: 'invalid_policy',
      maxInterceptsPerBatch: 'not-a-num'
    };
    const sessionDirty = await mountPanelInMockSandbox({ initialSettings: dirtySettings });
    try {
      const sr = sessionDirty.shadowRoot;
      assert.equal(sr.getElementById('repo-hygiene-enabled').checked, defaults.enabled);
      assert.equal(sr.getElementById('repo-hygiene-commit-gate').checked, defaults.commitGateEnabled);
      assert.equal(sr.getElementById('repo-hygiene-review-attach').checked, defaults.reviewAttachEnabled);
      assert.equal(sr.getElementById('repo-hygiene-personal-paths').value, defaults.blockPersonalPaths);
      assert.equal(sr.getElementById('repo-hygiene-max-intercepts').value, String(defaults.maxInterceptsPerBatch));
      assert.equal(sr.getElementById('repo-hygiene-fields-area').classList.contains('is-disabled-area'), false);
    } finally {
      sessionDirty.panel.unmount();
    }

    const missingSettings = cloneDefaults();
    delete missingSettings.modules.quotaGuard.repoHygiene;
    const sessionMissing = await mountPanelInMockSandbox({ initialSettings: missingSettings });
    try {
      const sr = sessionMissing.shadowRoot;
      assert.equal(sr.getElementById('repo-hygiene-enabled').checked, true);
      assert.equal(sr.getElementById('repo-hygiene-commit-gate').checked, true);
      assert.equal(sr.getElementById('repo-hygiene-review-attach').checked, true);
      assert.equal(sr.getElementById('repo-hygiene-personal-paths').value, 'remote_only');
      assert.equal(sr.getElementById('repo-hygiene-max-intercepts').value, '1');
    } finally {
      sessionMissing.panel.unmount();
    }

    // 2. 真实 settings.mjs 往返 + 保留既有的 maxRuleWarnBytes / maxRuleBlockBytes + 策略选项与恢复默认
    saveSettings({
      modules: {
        quotaGuard: {
          repoHygiene: {
            enabled: true,
            commitGateEnabled: false,
            reviewAttachEnabled: true,
            blockPersonalPaths: 'always',
            maxRuleWarnBytes: 20480,
            maxRuleBlockBytes: 32768,
            maxInterceptsPerBatch: 3
          }
        }
      }
    }, { dataDir });

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.18.3',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.18.3' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.18.3' }
          };
        }
        if (method === 'panel.resetSettings') {
          const reseted = saveSettings(cloneDefaults(), { dataDir, replace: true });
          return {
            settings: reseted,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.18.3' }
          };
        }
        if (method === 'panel.getCapabilities') {
          const s = loadSettings({ dataDir });
          const rh = s.modules.quotaGuard.repoHygiene;
          return {
            generatedAt: Date.now(),
            injectedPromptPreview: 'preview',
            roles: [],
            guardSummary: {
              globalEnabled: s.enabled,
              quotaGuardEnabled: s.modules.quotaGuard.enabled,
              quotaEnabled: true,
              blockThirdPartyPool: true,
              coldStartBreakerEnabled: true,
              coldStartMinCtxK: 150,
              coldStartIdleMinutes: 60,
              autoReviewLoopEnabled: true,
              stopGateRequireReview: true,
              repoHygiene: {
                enabled: rh.enabled,
                commitGateEnabled: rh.commitGateEnabled,
                reviewAttachEnabled: rh.reviewAttachEnabled,
                blockPersonalPaths: rh.blockPersonalPaths
              },
              escalationRetryLimit: 2,
              singleSession5hPct: 3,
              swarm5hSoftPct: 5,
              swarm5hHardPct: 3,
              weeklySoftPct: 2,
              weeklyHardPct: 2
            },
            hooks: [],
            mcp: { serverName: 'tiangong', configured: true, active: true, tools: [] },
            rules: { id: 'rules', relativePath: 'rules/AGENTS.md', bytes: 100, content: 'rules' },
            skills: []
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const rhEnabled = sr.getElementById('repo-hygiene-enabled');
      const rhCommit = sr.getElementById('repo-hygiene-commit-gate');
      const rhReview = sr.getElementById('repo-hygiene-review-attach');
      const rhPolicy = sr.getElementById('repo-hygiene-personal-paths');
      const rhMaxInt = sr.getElementById('repo-hygiene-max-intercepts');
      const rhSubArea = sr.getElementById('repo-hygiene-fields-area');

      // 回填非默认值
      assert.equal(rhEnabled.checked, true);
      assert.equal(rhCommit.checked, false);
      assert.equal(rhReview.checked, true);
      assert.equal(rhPolicy.value, 'always');
      assert.equal(rhMaxInt.value, '3');
      assert.equal(rhSubArea.classList.contains('is-disabled-area'), false);

      // 关闭总开关 -> 立即视觉联动禁用子区 + 持久化且不丢失 maxRuleWarnBytes / maxRuleBlockBytes
      rhEnabled.checked = false;
      rhEnabled.dispatch('change');
      assert.equal(rhSubArea.classList.contains('is-disabled-area'), true);
      await waitFor(() => loadSettings({ dataDir }).modules.quotaGuard.repoHygiene.enabled === false);
      {
        const rh = loadSettings({ dataDir }).modules.quotaGuard.repoHygiene;
        assert.equal(rh.maxRuleWarnBytes, 20480);
        assert.equal(rh.maxRuleBlockBytes, 32768);
        assert.equal(rh.blockPersonalPaths, 'always');
        assert.equal(rh.maxInterceptsPerBatch, 3);
      }

      session.panel.selectTab('guard');
      sr.getElementById('subtab-guard-capabilities').click();
      await waitFor(() => sr.getElementById('cap-guard-flags').textContent.includes('仓库卫生关闭'));

      // 切回设置，重新开启总开关并修改子控件、下拉策略与数字上限
      session.panel.selectTab('settings');
      rhEnabled.checked = true;
      rhCommit.checked = true;
      rhReview.checked = false;
      rhPolicy.value = 'warn_only';
      rhMaxInt.value = '4';
      rhEnabled.dispatch('change');
      rhMaxInt.dispatch('input');
      assert.equal(rhSubArea.classList.contains('is-disabled-area'), false);
      await waitFor(() => {
        const rh = loadSettings({ dataDir }).modules.quotaGuard.repoHygiene;
        return (
          rh.enabled === true &&
          rh.commitGateEnabled === true &&
          rh.reviewAttachEnabled === false &&
          rh.blockPersonalPaths === 'warn_only' &&
          rh.maxInterceptsPerBatch === 4
        );
      });
      {
        const rh = loadSettings({ dataDir }).modules.quotaGuard.repoHygiene;
        assert.equal(rh.maxRuleWarnBytes, 20480);
        assert.equal(rh.maxRuleBlockBytes, 32768);
      }

      // 切换回 remote_only + 非法数字输入拦截还原
      rhPolicy.value = 'remote_only';
      rhPolicy.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.quotaGuard.repoHygiene.blockPersonalPaths === 'remote_only');
      rhMaxInt.value = '9';
      rhMaxInt.validity.rangeOverflow = true;
      rhMaxInt.dispatch('change');
      assert.equal(rhMaxInt.value, '4', '越界数字失焦/change 后必须还原为已保存合法值');
      rhMaxInt.validity.rangeOverflow = false;
      assert.equal(loadSettings({ dataDir }).modules.quotaGuard.repoHygiene.maxInterceptsPerBatch, 4);

      session.panel.selectTab('guard');
      await waitFor(() => sr.getElementById('cap-guard-flags').textContent.includes('仓库卫生仅提交门禁'));

      // 恢复默认配置 -> 全部还原为默认值
      session.panel.selectTab('settings');
      sr.getElementById('btn-reset-defaults').click();
      sr.getElementById('confirm-ok').click();
      await waitFor(() => {
        const rh = loadSettings({ dataDir }).modules.quotaGuard.repoHygiene;
        return (
          rh.enabled === defaults.enabled &&
          rh.commitGateEnabled === defaults.commitGateEnabled &&
          rh.reviewAttachEnabled === defaults.reviewAttachEnabled &&
          rh.blockPersonalPaths === defaults.blockPersonalPaths &&
          rh.maxInterceptsPerBatch === defaults.maxInterceptsPerBatch &&
          rh.maxRuleWarnBytes === defaults.maxRuleWarnBytes &&
          rh.maxRuleBlockBytes === defaults.maxRuleBlockBytes
        );
      });
      assert.equal(rhEnabled.checked, true);
      assert.equal(rhCommit.checked, true);
      assert.equal(rhReview.checked, true);
      assert.equal(rhPolicy.value, 'remote_only');
      assert.equal(rhMaxInt.value, '1');
      assert.equal(rhSubArea.classList.contains('is-disabled-area'), false);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('服务日志弹窗: nearBottom 滚动锚定、历史浏览不顶回底部与 150ms 防闪烁/定时器竞态清理', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-logs-'));
  try {
    let logsFetchCount = 0;
    let mode = 'fast';
    let slowResolvers = [];

    const makeLines = (count) =>
      Array.from({ length: count }, (_v, idx) => ({
        seq: idx + 1,
        ts: 1_700_000_000_000 + idx * 1000,
        stream: idx % 5 === 0 ? 'stderr' : 'stdout',
        text: `log-entry-${idx + 1}`
      }));

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.17.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.17.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.devServersStatus') {
          return {
            sidecarReady: true,
            sidecarError: '',
            health: {
              id: 'tg',
              version: '0.17.0',
              pid: 123,
              cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
              launcher: { patchedLaunchers: [], blockedUntil: null, autoRelaunchAttempts: 0, lastPromptAt: null, lastRelaunchAt: null, lastReadyAt: null },
              runningCount: 1,
              settingsEnabled: true
            },
            running: [
              {
                instanceKey: 'ws::web',
                workspaceRoot: 'd:/proj/web',
                workspaceName: 'web',
                name: 'dev-web',
                source: 'launch.json',
                status: 'running',
                pid: 456,
                configuredPort: 5173,
                actualPort: 5173,
                url: 'http://127.0.0.1:5173',
                startedAt: Date.now(),
                stoppedAt: null,
                exitCode: null,
                exitSignal: null,
                error: '',
                logSeq: 10,
                stderrCount: 0
              }
            ],
            manualCommand: ''
          };
        }
        if (method === 'panel.devServersAction' && params?.action === 'logs') {
          logsFetchCount += 1;
          const curIdx = logsFetchCount;
          if (mode === 'fast') {
            return {
              status: 'running',
              actualPort: 5173,
              totalBuffered: 20,
              lines: makeLines(20)
            };
          }
          if (mode === 'empty_all') {
            return {
              status: 'running',
              actualPort: 5173,
              totalBuffered: 0,
              lines: []
            };
          }
          if (mode === 'filterable') {
            const noMatch = params?.stream === 'stderr' || params?.grep === '__none__';
            return {
              status: 'running',
              actualPort: 5173,
              totalBuffered: 5,
              lines: noMatch ? [] : makeLines(5)
            };
          }
          if (mode === 'fail') {
            throw new Error('模拟日志拉取失败');
          }
          return new Promise((resolve, reject) => {
            slowResolvers.push({ idx: curIdx, resolve, reject });
          });
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      session.panel.selectTab('dev-servers');
      await waitFor(() => sr.getElementById('dev-servers-tbody').querySelectorAll('button').length >= 4);

      const logsBtn = sr.getElementById('dev-servers-tbody').querySelectorAll('button')[1];
      const logsDialog = sr.getElementById('server-logs-dialog');
      const statusMsg = sr.getElementById('logs-status-msg');
      const scrollNotice = sr.getElementById('logs-scroll-notice');
      const scrollBottomBtn = sr.getElementById('btn-logs-scroll-bottom');
      const viewer = sr.getElementById('logs-viewer');

      // 1) 快速首次加载 (<150ms)：不闪加载态，且首次为空自动贴底、隐藏回底按钮
      logsBtn.focus();
      logsBtn.click();
      assert.equal(logsDialog.open, true);
      assert.equal(statusMsg.textContent.includes('正在读取日志'), false, '150ms 内不得闪现加载态');
      await waitFor(() => viewer.querySelectorAll('.log-line').length === 20);
      assert.equal(viewer.scrollTop, viewer.scrollHeight, '首次加载为空应视为贴底并滚至底部');
      assert.equal(scrollNotice.hasAttribute('hidden'), true);

      // 2) 用户向上翻看历史日志 (scrollHeight=1000, clientHeight=300, scrollTop=180 => gap=520 > 24)
      viewer.scrollHeight = 1000;
      viewer.clientHeight = 300;
      viewer.scrollTop = 180;
      viewer.dispatch('scroll');
      assert.equal(scrollNotice.hasAttribute('hidden'), false, '向上翻阅历史日志时必须显示回底提示与按钮');

      // 刷新后仍保持用户滚动位置，绝不强行顶回底部
      sr.getElementById('btn-logs-refresh').click();
      await waitFor(() => logsFetchCount === 2);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(viewer.scrollTop, 180, '非贴底态刷新后必须保持历史阅读 scrollTop，不得强行滚底');
      assert.equal(scrollNotice.hasAttribute('hidden'), false);

      // 3) 用户主动滚动回贴底 (gap=15 <= 24) -> 自动隐藏提示
      viewer.scrollTop = 685;
      viewer.dispatch('scroll');
      assert.equal(scrollNotice.hasAttribute('hidden'), true, '滚动回贴底区间（<=24px）时应自动隐藏提示');

      // 再次向上翻阅并点击「回到底部」按钮 -> 立即滚底、隐藏提示，并将焦点平静转移至 #logs-viewer
      viewer.scrollTop = 120;
      viewer.dispatch('scroll');
      assert.equal(scrollNotice.hasAttribute('hidden'), false);
      scrollBottomBtn.focus();
      scrollBottomBtn.click();
      assert.equal(viewer.scrollTop, viewer.scrollHeight);
      assert.equal(scrollNotice.hasAttribute('hidden'), true);
      assert.equal(sr.activeElement, viewer, '键盘点击隐藏自身父容器的回底按钮后焦点必须转移至 #logs-viewer');
      assert.equal(viewer.lastFocusOptions?.preventScroll, true);

      // 4) 150ms 防闪烁延迟 + 新请求覆盖防迟到覆写
      mode = 'slow';
      sr.getElementById('btn-logs-refresh').click();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(statusMsg.classList.contains('is-loading'), false, '60ms 时不得提前进入加载态');

      // 超过 150ms 后才显示加载态
      await waitFor(() => statusMsg.classList.contains('is-loading') && statusMsg.textContent.includes('正在读取日志'));

      // 发起新请求 req4 覆盖尚未返回的 req3
      mode = 'fast';
      const fastRefreshPromise = Promise.resolve().then(() => sr.getElementById('btn-logs-refresh').click());
      await fastRefreshPromise;
      await waitFor(() => statusMsg.classList.contains('is-loading') === false && statusMsg.textContent.includes('最近更新'));

      // 迟到的旧 req3 返回完全不同的 1 行内容 -> 绝不得覆写已就绪视图
      const stale = slowResolvers.shift();
      assert.ok(stale, '应存在挂起的旧日志请求');
      stale.resolve({
        status: 'running',
        actualPort: 5173,
        totalBuffered: 1,
        lines: [{ seq: 999, ts: 1_700_000_099_000, stream: 'stderr', text: 'STALE_OVERWRITE' }]
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(viewer.textContent.includes('STALE_OVERWRITE'), false, '迟到响应绝不得覆写已就绪日志视图');
      assert.equal(viewer.querySelectorAll('.log-line').length, 20);

      // 5) 慢请求期间关闭弹窗 -> 必须立即 clearTimeout 且等待 >180ms 后也不得触发加载态或覆写
      mode = 'slow';
      sr.getElementById('btn-logs-refresh').click();
      await new Promise((r) => setTimeout(r, 30));
      sr.getElementById('logs-close-top').click();
      assert.equal(logsDialog.open, false);
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(statusMsg.classList.contains('is-loading'), false, '关闭弹窗后 150ms 定时器必须被彻底清理');
      const lateAfterClose = slowResolvers.pop();
      lateAfterClose?.resolve({
        status: 'running',
        actualPort: 5173,
        totalBuffered: 1,
        lines: [{ seq: 1000, ts: 1_700_000_100_000, stream: 'stdout', text: 'LATE_AFTER_CLOSE' }]
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(viewer.textContent.includes('LATE_AFTER_CLOSE'), false, '弹窗关闭后迟到响应不得写回 DOM');

      // 6) 请求失败也必须清理 150ms 定时器并展示错误态
      mode = 'fail';
      logsBtn.focus();
      logsBtn.click();
      await waitFor(() => statusMsg.classList.contains('is-error'));
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(statusMsg.classList.contains('is-loading'), false, '失败后 150ms 加载态不得覆写错误态');
      assert.equal(statusMsg.classList.contains('is-error'), true);
      sr.getElementById('logs-close-top').click();

      // 7) Major-4: 全量无缓冲日志 (totalBuffered === 0) 展示全量空态且严禁渲染「清除筛选」按钮
      mode = 'empty_all';
      logsBtn.focus();
      logsBtn.click();
      await waitFor(() => viewer.querySelector('.log-empty') !== null && statusMsg.textContent.includes('最近更新'));
      assert.equal(sr.getElementById('btn-reset-logs-filter'), null, '全量无缓冲日志时严禁渲染清除筛选按钮');
      assert.equal(viewer.querySelector('.log-empty').textContent, '暂无日志输出');

      // 8) Major-4: 有缓冲日志但 stream='stderr' / grep='__none__' 筛选零结果时呈现「清除筛选」救援按钮，点击复位全量并归还焦点
      mode = 'filterable';
      sr.getElementById('btn-logs-refresh').click();
      await waitFor(() => viewer.querySelectorAll('.log-line').length === 5);
      const streamFilter = sr.getElementById('logs-stream-filter');
      const grepInput = sr.getElementById('logs-grep-input');

      // 先测试 stream='stderr'
      streamFilter.value = 'stderr';
      streamFilter.dispatch('change');
      await waitFor(() => sr.getElementById('btn-reset-logs-filter') !== null);
      let resetLogsBtn = sr.getElementById('btn-reset-logs-filter');
      assert.equal(resetLogsBtn.type, 'button');
      assert.equal(resetLogsBtn.textContent, '清除筛选');
      assert.equal(resetLogsBtn.getAttribute('data-action'), 'clear-logs-filter');
      assert.match(viewer.textContent, /当前筛选条件下无匹配日志（共缓冲 5 行）/);

      resetLogsBtn.focus();
      resetLogsBtn.click();
      assert.equal(streamFilter.value, 'all');
      assert.equal(grepInput.value, '');
      assert.equal(sr.activeElement, streamFilter, '键盘点击清除筛选后焦点应平静移回筛选控件');
      await waitFor(() => viewer.querySelectorAll('.log-line').length === 5);
      assert.equal(sr.getElementById('btn-reset-logs-filter'), null);

      // 再测试 grep='__none__'
      grepInput.value = '__none__';
      grepInput.dispatch('keydown', { key: 'Enter', preventDefault() {} });
      await waitFor(() => sr.getElementById('btn-reset-logs-filter') !== null);
      resetLogsBtn = sr.getElementById('btn-reset-logs-filter');
      assert.equal(resetLogsBtn.textContent, '清除筛选');
      assert.match(viewer.textContent, /当前筛选条件下无匹配日志（共缓冲 5 行）/);

      resetLogsBtn.focus();
      resetLogsBtn.click();
      assert.equal(streamFilter.value, 'all');
      assert.equal(grepInput.value, '');
      assert.equal(sr.activeElement, streamFilter);
      await waitFor(() => viewer.querySelectorAll('.log-line').length === 5);

      sr.getElementById('logs-close-top').click();
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('弹窗焦点归还与顶层弹窗让权: 4 类 showModal 弹窗、closedby 降级、断连/禁用安全跳过与 whats-new 不变量', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-dialog-focus-'));
  try {
    let devServersList = [
      {
        instanceKey: 'ws::api',
        workspaceRoot: 'd:/proj/api',
        workspaceName: 'api',
        name: 'dev-api',
        source: 'launch.json',
        status: 'running',
        pid: 888,
        configuredPort: 3000,
        actualPort: 3000,
        url: 'http://127.0.0.1:3000',
        startedAt: Date.now(),
        stoppedAt: null,
        exitCode: null,
        exitSignal: null,
        error: '',
        logSeq: 5,
        stderrCount: 0
      }
    ];

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.17.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.17.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getCapabilities') {
          return {
            generatedAt: Date.now(),
            injectedPromptPreview: 'ok',
            roles: [],
            guardSummary: {
              globalEnabled: true,
              quotaGuardEnabled: true,
              quotaEnabled: true,
              blockThirdPartyPool: true,
              coldStartBreakerEnabled: true,
              coldStartMinCtxK: 150,
              coldStartIdleMinutes: 60,
              autoReviewLoopEnabled: true,
              stopGateRequireReview: true,
              escalationRetryLimit: 2,
              singleSession5hPct: 3,
              swarm5hSoftPct: 5,
              swarm5hHardPct: 3,
              weeklySoftPct: 2,
              weeklyHardPct: 2
            },
            hooks: [],
            mcp: { serverName: 'tiangong', configured: true, active: true, tools: [] },
            rules: { id: 'rules', title: 'AGENTS.md', relativePath: 'rules/AGENTS.md', bytes: 32, exists: true, content: '# Rules' },
            skills: []
          };
        }
        if (method === 'panel.devServersStatus') {
          return {
            sidecarReady: true,
            sidecarError: '',
            health: {
              id: 'tg',
              version: '0.17.0',
              pid: 123,
              cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
              launcher: { patchedLaunchers: [], blockedUntil: null, autoRelaunchAttempts: 0, lastPromptAt: null, lastRelaunchAt: null, lastReadyAt: null },
              runningCount: devServersList.length,
              settingsEnabled: true
            },
            running: devServersList,
            manualCommand: ''
          };
        }
        if (method === 'panel.devServersAction') {
          return { status: 'running', actualPort: 3000, totalBuffered: 0, lines: [] };
        }
        if (method === 'panel.getReleaseNotes') {
          return {
            currentVersion: '0.17.0',
            repositoryUrl: 'https://github.com/jlxzl/TianGong',
            releasesUrl: 'https://github.com/jlxzl/TianGong/releases',
            entries: [{ version: '0.17.0', tag: 'v0.17.0', date: '2026-12-10', body: '- 测试说明' }]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const doc = sr.host.ownerDocument;

      // 1) confirmAction (#confirm-dialog): 取消与 Escape 均归还焦点（preventScroll: true）
      session.panel.selectTab('settings');
      sr.getElementById('snav-about').click();
      const resetBtn = sr.getElementById('btn-reset-defaults');
      resetBtn.focus();
      resetBtn.click();
      const confirmDlg = sr.getElementById('confirm-dialog');
      assert.equal(confirmDlg.open, true);
      assert.notEqual(sr.activeElement, resetBtn, '打开确认弹窗时焦点应进入弹窗内');
      sr.getElementById('confirm-cancel').click();
      assert.equal(confirmDlg.open, false);
      assert.equal(sr.activeElement, resetBtn, '取消确认弹窗后必须归还焦点至触发按钮');
      assert.equal(resetBtn.lastFocusOptions?.preventScroll, true);

      // Escape (cancel -> close) 路径
      resetBtn.focus();
      resetBtn.click();
      confirmDlg.dispatch('cancel');
      assert.equal(confirmDlg.open, false);
      assert.equal(sr.activeElement, resetBtn, 'Escape 关闭确认弹窗后必须归还焦点');

      // 2) openDocPreviewDialog (#doc-preview-dialog): 按钮关闭 + closedby="any" 遮罩降级关闭
      session.panel.selectTab('guard');
      sr.getElementById('subtab-guard-capabilities').click();
      await waitFor(() => sr.getElementById('cap-docs-list').querySelectorAll('button').length >= 1);
      const previewBtn = sr.getElementById('cap-docs-list').querySelector('button[data-preview-doc="rules/AGENTS.md"]');
      const docDlg = sr.getElementById('doc-preview-dialog');
      docDlg.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 500, width: 400, height: 400 });

      previewBtn.focus();
      previewBtn.click();
      assert.equal(docDlg.open, true);
      sr.getElementById('btn-doc-close').click();
      assert.equal(docDlg.open, false);
      assert.equal(sr.activeElement, previewBtn, '关闭文档预览弹窗后必须归还焦点至对应卡片按钮');
      assert.equal(previewBtn.lastFocusOptions?.preventScroll, true);

      // closedby="any" 遮罩点击降级路径
      previewBtn.focus();
      previewBtn.click();
      assert.equal(docDlg.open, true);
      docDlg.dispatch('pointerdown', { button: 0, clientX: 20, clientY: 20, target: docDlg });
      docDlg.dispatch('pointerup', { button: 0, clientX: 20, clientY: 20, target: docDlg });
      assert.equal(docDlg.open, false);
      assert.equal(sr.activeElement, previewBtn, '遮罩点击降级关闭后也必须归还焦点');

      // 3) 存在顶层 <dialog open>（如宿主更新说明弹窗）时绝不得从顶层弹窗强抢焦点
      const topRnHost = doc.createElement('div');
      topRnHost.setAttribute('data-tiangong-root', 'release-notes-modal');
      const topRnShadow = topRnHost.attachShadow({ mode: 'open' });
      const topRnDlg = doc.createElement('dialog');
      topRnDlg.className = 'tg-rn-dialog';
      topRnDlg.setAttribute('closedby', 'closerequest');
      const topRnConfirm = doc.createElement('button');
      topRnShadow.appendChild(topRnDlg);
      topRnDlg.appendChild(topRnConfirm);
      doc.body.appendChild(topRnHost);

      previewBtn.focus();
      previewBtn.click();
      assert.equal(docDlg.open, true);
      topRnDlg.showModal();
      topRnDlg.focus();
      sr.getElementById('btn-doc-close').click();
      assert.equal(docDlg.open, false);
      assert.notEqual(sr.activeElement, previewBtn, '存在其他顶层 <dialog open> 时关闭底层弹窗不得强抢焦点');
      topRnDlg.close();
      topRnHost.remove();

      // 4) openServerLogsDialog: 触发按钮在轮询重渲染中被移除（isConnected=false）或被禁用时安全跳过、不抛异常
      session.panel.selectTab('dev-servers');
      await waitFor(() => sr.getElementById('dev-servers-tbody').querySelectorAll('button').length >= 4);
      const staleLogsBtn = sr.getElementById('dev-servers-tbody').querySelectorAll('button')[1];
      const logsDlg = sr.getElementById('server-logs-dialog');
      staleLogsBtn.focus();
      staleLogsBtn.click();
      assert.equal(logsDlg.open, true);

      // 模拟轮询刷新导致原列表行被重建卸载
      devServersList = [];
      sr.getElementById('btn-ds-refresh').click();
      await waitFor(() => sr.getElementById('dev-servers-tbody').textContent.includes('无运行中'));
      assert.equal(staleLogsBtn.isConnected, false);
      sr.getElementById('logs-close-top').click();
      assert.equal(logsDlg.open, false);
      assert.notEqual(sr.activeElement, staleLogsBtn, '已从 DOM 卸载的触发按钮不得被重新聚焦');

      // 触发按钮在弹窗开启期间变为 disabled 时安全跳过焦点归还
      devServersList = [
        {
          instanceKey: 'ws::api',
          workspaceRoot: 'd:/proj/api',
          workspaceName: 'api',
          name: 'dev-api',
          source: 'launch.json',
          status: 'running',
          pid: 888,
          configuredPort: 3000,
          actualPort: 3000,
          url: 'http://127.0.0.1:3000',
          startedAt: Date.now(),
          stoppedAt: null,
          exitCode: null,
          exitSignal: null,
          error: '',
          logSeq: 5,
          stderrCount: 0
        }
      ];
      sr.getElementById('btn-ds-refresh').click();
      await waitFor(() => sr.getElementById('dev-servers-tbody').querySelectorAll('button').length >= 4);
      const logsBtnToDisable = sr.getElementById('dev-servers-tbody').querySelectorAll('button')[1];
      logsBtnToDisable.focus();
      logsBtnToDisable.click();
      assert.equal(logsDlg.open, true);
      logsBtnToDisable.disabled = true;
      sr.getElementById('logs-close-top').click();
      assert.equal(logsDlg.open, false);
      assert.notEqual(sr.activeElement, logsBtnToDisable, '已禁用的触发按钮不得被重新聚焦');

      // 5) openReleaseNotesModal（本地模式）关闭归还焦点
      session.panel.selectTab('settings');
      sr.getElementById('snav-about').click();
      const changelogBtn = sr.getElementById('btn-view-changelog');
      changelogBtn.focus();
      changelogBtn.click();
      await waitFor(() => {
        const rnHost = sr.querySelector('[data-tiangong-root="release-notes-modal"]');
        return Boolean(rnHost?.shadowRoot?.querySelector('dialog')?.open);
      });
      const localRnHost = sr.querySelector('[data-tiangong-root="release-notes-modal"]');
      const localRnDlg = localRnHost.shadowRoot.querySelector('dialog');
      const localCloseBtn = localRnHost.shadowRoot.querySelector('.tg-rn-close-btn');
      localCloseBtn.click();
      assert.equal(localRnDlg.open, false);
      assert.equal(sr.activeElement, changelogBtn, '关闭本地更新说明浮层后必须归还焦点至「更新说明」按钮');
      assert.equal(changelogBtn.lastFocusOptions?.preventScroll, true);
    } finally {
      session.panel.unmount();
    }

    // 6) 宿主模式 onOpenReleaseNotes：真实 createReleaseNotesModalController 同源打包实测（用例 A / B / C 与 Minor-2 回归）
    const rnBuilt = await esbuild.build({
      entryPoints: [join(ROOT_DIR, 'src/ui/release-notes-modal.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName: 'TianGongReleaseNotesMod',
      target: 'es2022',
      write: false,
      minify: false
    });
    assert.equal(rnBuilt.errors.length, 0);
    assert.equal(rnBuilt.warnings.length, 0);

    let resolveDeferredHostOpen = null;
    let useDeferredHostOpen = false;
    let hostRnCtrl = null;

    const hostSession = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.17.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.17.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        return {};
      },
      onOpenReleaseNotes: (opts) => {
        if (useDeferredHostOpen) {
          return new Promise((resolve) => {
            resolveDeferredHostOpen = resolve;
          });
        }
        return hostRnCtrl.open({ mode: 'history', ...(opts || {}) });
      }
    });

    try {
      vm.runInContext(rnBuilt.outputFiles[0].text, hostSession.sandbox);
      const hostDoc = hostSession.dom.documentObj;
      const hostSr = hostSession.shadowRoot;
      hostRnCtrl = hostSession.sandbox.TianGongReleaseNotesMod.createReleaseNotesModalController({
        documentRef: hostDoc,
        rootValue: 'release-notes-modal',
        getTheme: () => 'light',
        fetchReleaseNotes: async () => ({
          currentVersion: '0.17.1',
          repositoryUrl: 'https://github.com/jlxzl/TianGong',
          releasesUrl: 'https://github.com/jlxzl/TianGong/releases',
          entries: [
            { version: '0.17.1', tag: 'v0.17.1', date: '2026-12-10', body: '- 宿主模式测试新版' },
            { version: '0.17.0', tag: 'v0.17.0', date: '2026-12-09', body: '- 宿主模式测试旧版' }
          ]
        }),
        onAcknowledge: async () => {},
        onOpenExternalUrl: async () => {}
      });

      hostSession.panel.selectTab('settings');
      hostSr.getElementById('snav-about').click();
      const hostChangelogBtn = hostSr.getElementById('btn-view-changelog');
      let hostChangelogFocusCount = 0;
      hostChangelogBtn.addEventListener('focus', () => {
        hostChangelogFocusCount += 1;
      });

      // 用例 A（宿主模式 history 正常归还）
      hostChangelogBtn.focus();
      const focusCountAfterUserA = hostChangelogFocusCount;
      hostChangelogBtn.click();
      await waitFor(() => Boolean(
        hostDoc.body.querySelector('[data-tiangong-root="release-notes-modal"]')?.shadowRoot?.querySelector('dialog')?.open
      ));
      const hostRnEl = hostDoc.body.querySelector('[data-tiangong-root="release-notes-modal"]');
      const hostRnShadow = hostRnEl.shadowRoot;
      const hostRnDlg = hostRnShadow.querySelector('dialog');
      assert.equal(hostDoc.activeElement, hostRnEl);

      hostRnShadow.querySelector('.tg-rn-close-btn').click();
      assert.equal(hostRnDlg.open, false);
      assert.equal(hostSr.activeElement, hostChangelogBtn, '用例 A: 宿主模式 history 关闭后必须归还焦点至 changelogBtn');
      assert.equal(hostDoc.activeElement, hostSr.host);
      assert.equal(hostChangelogFocusCount, focusCountAfterUserA + 1);
      assert.equal(hostChangelogBtn.lastFocusOptions?.preventScroll, true);

      // 用例 B（Major-3 过期槽位反证）+ 用例 C（whats-new 既有不变量）
      useDeferredHostOpen = true;
      hostChangelogBtn.focus();
      const focusCountBeforeDeferredB = hostChangelogFocusCount;
      hostChangelogBtn.click();
      await waitFor(() => typeof resolveDeferredHostOpen === 'function');
      assert.equal(hostRnDlg.open, false, '用例 B 前置条件: resolve 前复用 <dialog> 处于关闭态');
      resolveDeferredHostOpen();
      await new Promise((r) => setTimeout(r, 20));

      await hostRnCtrl.open({
        mode: 'whats-new',
        pending: { fromVersion: '0.17.0', toVersion: '0.17.1', source: 'auto' }
      });
      assert.equal(hostRnDlg.open, true);

      // 用例 C：whats-new 不变量
      const confirmBtn = hostRnShadow.querySelector('.tg-rn-btn-primary');
      assert.ok(confirmBtn, 'whats-new 弹窗必须存在确认按钮');
      assert.equal(hostRnDlg.getAttribute('closedby'), 'closerequest', '用例 C: whats-new 必须设置 closedby="closerequest"');
      assert.equal(hostRnShadow.activeElement, hostRnDlg, '用例 C: whats-new 打开时焦点必须落在 <dialog> 本身');
      assert.notEqual(hostRnShadow.activeElement, confirmBtn, '用例 C: whats-new 打开时严禁自动聚焦确认按钮');

      // 关闭同一复用 <dialog>，不得消费过期触发器将焦点劫持回 changelogBtn
      confirmBtn.click();
      assert.equal(hostRnDlg.open, false);
      assert.equal(
        hostChangelogFocusCount,
        focusCountBeforeDeferredB,
        '用例 B: 延迟 openPromise 在关闭态结算后，后续 whats-new 关闭同一 <dialog> 不得重新聚焦 changelogBtn'
      );
      assert.notEqual(hostDoc.activeElement, hostSr.host);

      // Minor-2 回归：穿透 shadowRoot 至宿主 inert/hidden/display:none 与祖先 <fieldset disabled> 安全跳过焦点归还
      const resetBtnHost = hostSr.getElementById('btn-reset-defaults');
      const confirmDlgHost = hostSr.getElementById('confirm-dialog');
      resetBtnHost.focus();
      resetBtnHost.click();
      assert.equal(confirmDlgHost.open, true);
      hostSr.host.setAttribute('inert', '');
      let resetFocusedOnInertHost = false;
      const onResetInertFocus = () => { resetFocusedOnInertHost = true; };
      resetBtnHost.addEventListener('focus', onResetInertFocus);
      hostSr.getElementById('confirm-cancel').click();
      assert.equal(confirmDlgHost.open, false);
      assert.equal(resetFocusedOnInertHost, false, 'shadowRoot 宿主处于 inert 态时关闭弹窗不得重新聚焦内部触发按钮');
      resetBtnHost.removeEventListener('focus', onResetInertFocus);
      hostSr.host.removeAttribute('inert');

      resetBtnHost.focus();
      resetBtnHost.click();
      assert.equal(confirmDlgHost.open, true);
      hostSr.host.style.display = 'none';
      let resetFocusedOnHiddenHost = false;
      const onResetHiddenFocus = () => { resetFocusedOnHiddenHost = true; };
      resetBtnHost.addEventListener('focus', onResetHiddenFocus);
      hostSr.getElementById('confirm-cancel').click();
      assert.equal(confirmDlgHost.open, false);
      assert.equal(resetFocusedOnHiddenHost, false, 'shadowRoot 宿主处于 display:none 时关闭弹窗不得重新聚焦内部触发按钮');
      resetBtnHost.removeEventListener('focus', onResetHiddenFocus);
      hostSr.host.style.display = '';

      const fieldsetWrap = hostDoc.createElement('fieldset');
      fieldsetWrap.setAttribute('disabled', '');
      const origParent = resetBtnHost.parentNode;
      const nextSib = resetBtnHost.nextSibling;
      resetBtnHost.focus();
      resetBtnHost.click();
      assert.equal(confirmDlgHost.open, true);
      fieldsetWrap.appendChild(resetBtnHost);
      origParent.insertBefore(fieldsetWrap, nextSib);
      let resetFocusedInDisabledFieldset = false;
      const onResetFieldsetFocus = () => { resetFocusedInDisabledFieldset = true; };
      resetBtnHost.addEventListener('focus', onResetFieldsetFocus);
      hostSr.getElementById('confirm-cancel').click();
      assert.equal(confirmDlgHost.open, false);
      assert.equal(resetFocusedInDisabledFieldset, false, '触发器位于 <fieldset disabled> 内时不得重新聚焦');
    } finally {
      hostSession.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('守护事件列表: 严格区分全量空态与筛选零结果，并提供一键「清除筛选」救援按钮', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-events-empty-'));
  try {
    let mockEvents = [];
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.17.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: mockEvents,
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.17.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getEvents') {
          return {
            events: mockEvents,
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const filterEvent = sr.getElementById('filter-event');
      const filterAction = sr.getElementById('filter-action');
      const tbody = sr.getElementById('events-tbody');

      // 1) 全量无事件：不显示「清除筛选」按钮
      session.panel.selectTab('guard');
      await waitFor(() => tbody.textContent.includes('暂无拦截或守护记录'));
      assert.equal(sr.getElementById('btn-reset-events-filter'), null, '全量无数据时严禁呈现清除筛选按钮');

      // 2) 有真实事件但筛选命中 0 条：呈现「清除筛选」按钮，点击后重置全部筛选并立即恢复全量行
      mockEvents = [
        {
          id: 'ev-1',
          ts: Date.now() - 5000,
          iso: new Date().toISOString(),
          event: 'PreToolUse',
          rule: 'block_3p_swarm_add',
          action: 'deny',
          conversationId: 'conv-12345678',
          target: 'swarm',
          reason: '禁止切往 3P 池',
          estimatedSavedUsd: 1.5
        }
      ];
      const getEventRows = () => tbody.querySelectorAll('tr').filter((tr) => !tr.classList.contains('empty-row'));

      await session.panel.refresh();
      await waitFor(() => getEventRows().length === 1);

      filterEvent.value = 'Stop';
      filterAction.value = 'terminate';
      filterEvent.dispatch('change');

      assert.equal(getEventRows().length, 0);
      assert.match(tbody.textContent, /当前筛选条件下无匹配记录/);
      const clearBtn = sr.getElementById('btn-reset-events-filter');
      assert.ok(clearBtn, '筛选零结果必须呈现一键「清除筛选」按钮');
      assert.equal(clearBtn.type, 'button');
      assert.equal(clearBtn.textContent, '清除筛选');

      clearBtn.focus();
      clearBtn.click();
      assert.equal(filterEvent.value, '');
      assert.equal(filterAction.value, '');
      assert.equal(getEventRows().length, 1, '点击清除筛选后应立即重新渲染全量列表');
      assert.equal(sr.activeElement, filterEvent, '键盘点击清除筛选后焦点应平静移回首个筛选控件');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 顶栏静默 1h 开关与倒计时联动 silent.enable / silent.clear 及状态广播', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-silent-'));
  try {
    let silentState = { active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            silentMode: silentState,
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'silent.enable') {
          const duration = Number(params?.durationMs) || 3600000;
          silentState = { active: true, setAt: Date.now(), untilMs: Date.now() + duration, remainingMs: duration };
          return silentState;
        }
        if (method === 'silent.clear') {
          silentState = { active: false, setAt: 0, untilMs: 0, remainingMs: 0 };
          return silentState;
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const silentBtn = sr.getElementById('btn-silent-toggle');
      const cdEl = sr.getElementById('silent-countdown');
      assert.ok(silentBtn, '顶栏必须存在 #btn-silent-toggle');
      assert.equal(silentBtn.textContent, '静默 1h');
      assert.equal(silentBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(cdEl.hasAttribute('hidden'), true);

      silentBtn.click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'silent.enable'));
      await waitFor(() => silentBtn.textContent === '取消静默');
      assert.equal(silentBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(cdEl.hasAttribute('hidden'), false);
      assert.match(cdEl.textContent, /^\d+:\d{2}$/);

      // 广播取消静默后顶栏应同步回退
      session.panel.updateSilentMode({ active: false, untilMs: 0, setAt: 0, remainingMs: 0 });
      assert.equal(silentBtn.textContent, '静默 1h');
      assert.equal(cdEl.hasAttribute('hidden'), true);

      // 再次激活后点击取消静默按钮调 silent.clear
      session.panel.updateSilentMode({ active: true, untilMs: Date.now() + 1800000, setAt: Date.now(), remainingMs: 1800000 });
      assert.equal(silentBtn.textContent, '取消静默');
      silentBtn.click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'silent.clear'));
      await waitFor(() => silentBtn.textContent === '静默 1h');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 演进与记忆控制台: 收件箱共享写入原生弹窗确认、记忆库新增/归档与项目画像表格', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-evolution-'));
  try {
    let inboxList = [
      {
        id: 101,
        createdMs: Date.now() - 60000,
        workspaceHash: 'ws-alpha',
        targetKind: 'hygiene_rule',
        title: '禁止提交前残留临时调试日志',
        rationale: '近 3 次提交前均触发调试语句拦截',
        evidence: { signalCount: 3, files: ['src/app.ts'] },
        draftPayload: { relativePath: '.tiangong/hygiene.json', id: 'no-debug-log' },
        dedupeKey: 'k-101',
        estimatedTokenTax: 18,
        status: 'pending',
        decidedMs: null
      }
    ];
    let memoriesList = [
      {
        id: 201,
        scope: 'project_private',
        workspaceHash: 'ws-alpha',
        stackTag: 'typescript',
        sourceType: 'native',
        category: 'pitfall',
        title: '不要在 Mock 测试中直接触发真实网络请求',
        guidance: '使用 callHost 桩注入模拟返回',
        pathGlobs: ['test/*.mjs'],
        errorSignatures: [],
        keywords: ['mock', 'rpc'],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'active',
        hitCount: 2,
        lastHitMs: Date.now(),
        createdMs: Date.now() - 3600000,
        updatedMs: Date.now() - 60000
      }
    ];
    let policySnap = {
      workspaceRoot: 'D:/DemoWorkspace',
      workspaceHash: 'ws-alpha',
      profile: 'heavy_engineering',
      profileSource: 'global',
      stackTags: ['typescript'],
      hasRepoConfig: false,
      hasPrivateOverlay: false,
      repoConfigPath: '.tiangong/policy.json',
      privatePolicyPath: '',
      deniedKeys: [],
      relaxedKeys: [],
      ignoredKeys: [],
      entries: [
        {
          key: 'dailyReview.enabled',
          label: '日常提交审查门禁',
          value: true,
          defaultValue: true,
          source: 'global'
        }
      ],
      lightModeSuggestion: {
        shouldSuggest: true,
        code: 'docs_only',
        reason: '检测到当前工程偏文档与配置脚本，可切换为轻量模式减少阻断'
      }
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            evolutionSummary: {
              dbExists: true,
              signalsTotal: 4,
              signalsUnprocessed: 1,
              memoriesByStatus: { active: 1, stale: 0, archived: 0 },
              inboxByStatus: { pending: inboxList.filter((i) => i.status === 'pending').length, approved: 0, rejected: 0 },
              exclusiveLockActive: false,
              observedWorkspaces: [{ workspaceRoot: 'D:/DemoWorkspace', workspaceHash: 'ws-alpha', name: 'DemoWorkspace' }]
            },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'evolution.getSummary') {
          return {
            dbExists: true,
            signalsTotal: 4,
            signalsUnprocessed: 1,
            memoriesByStatus: { active: memoriesList.filter((m) => m.status === 'active').length, stale: 0, archived: memoriesList.filter((m) => m.status === 'archived').length },
            inboxByStatus: { pending: inboxList.filter((i) => i.status === 'pending').length, approved: inboxList.filter((i) => i.status === 'approved').length, rejected: 0 },
            exclusiveLockActive: false,
            observedWorkspaces: [{ workspaceRoot: 'D:/DemoWorkspace', workspaceHash: 'ws-alpha', name: 'DemoWorkspace' }]
          };
        }
        if (method === 'evolution.listInbox') {
          return { items: inboxList };
        }
        if (method === 'evolution.decideProposal') {
          if (params?.action === 'approve_shared' && params?.confirmSharedWrite !== true) {
            return { ok: false, requiresConfirmation: true, targetPath: '.tiangong/hygiene.json' };
          }
          inboxList = inboxList.map((i) => (i.id === params?.proposalId ? { ...i, status: 'approved', decidedMs: Date.now() } : i));
          return { ok: true };
        }
        if (method === 'evolution.listMemories') {
          return { items: memoriesList };
        }
        if (method === 'evolution.upsertMemory') {
          memoriesList.push({
            id: 202,
            scope: params.scope,
            workspaceHash: params.workspaceHash || '',
            stackTag: params.stackTag || '',
            sourceType: 'native',
            category: params.category || 'pitfall',
            title: params.title,
            guidance: params.guidance,
            pathGlobs: [],
            errorSignatures: [],
            keywords: [],
            codeAnchors: [],
            sourceEvidence: {},
            status: 'active',
            hitCount: 0,
            lastHitMs: null,
            createdMs: Date.now(),
            updatedMs: Date.now()
          });
          return { ok: true, id: 202 };
        }
        if (method === 'evolution.updateMemoryStatus') {
          memoriesList = memoriesList.map((m) => (m.id === params.id ? { ...m, status: params.status } : m));
          return { ok: true };
        }
        if (method === 'policy.getEffective') {
          return policySnap;
        }
        if (method === 'policy.setProfile') {
          policySnap = {
            ...policySnap,
            profile: params.profile,
            profileSource: 'private',
            lightModeSuggestion: { ...policySnap.lightModeSuggestion, shouldSuggest: false }
          };
          return policySnap;
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      assert.equal(sr.getElementById('evolution-inbox-badge').textContent, '1');
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-panel-inbox').textContent.includes('禁止提交前残留临时调试日志'));

      // 筛选零结果后显示一键「清除筛选」救援按钮
      const statusFilter = sr.getElementById('evo-inbox-status');
      statusFilter.value = 'rejected';
      statusFilter.dispatch('change');
      await waitFor(() => sr.getElementById('btn-evo-reset-inbox-filter'));
      sr.getElementById('btn-evo-reset-inbox-filter').click();
      await waitFor(() => sr.getElementById('evo-panel-inbox').textContent.includes('禁止提交前残留临时调试日志'));

      // 点击「写入仓库共享」必须先弹原生 <dialog> 展示相对路径，取消不写，确认才传 confirmSharedWrite:true
      const shareBtn = sr.getElementById('evo-panel-inbox').querySelectorAll('button').find((b) => b.textContent === '写入仓库共享');
      shareBtn.focus();
      shareBtn.click();
      const evoDlg = sr.getElementById('evo-confirm-dialog');
      await waitFor(() => evoDlg.open === true);
      assert.equal(sr.getElementById('evo-confirm-path').textContent, '.tiangong/hygiene.json');
      sr.getElementById('evo-confirm-cancel').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(session.rpcCalls.filter((c) => c.method === 'evolution.decideProposal').length, 0);

      shareBtn.click();
      await waitFor(() => evoDlg.open === true);
      sr.getElementById('evo-confirm-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'evolution.decideProposal' && c.params.confirmSharedWrite === true));

      // 切换记忆库：折叠新增表单不得预禁提交按钮，stack 时必填 stackTag
      sr.getElementById('evo-subtab-memories').click();
      await waitFor(() => sr.getElementById('btn-evo-toggle-add-memory'));
      sr.getElementById('btn-evo-toggle-add-memory').click();
      const submitMemBtn = sr.getElementById('btn-evo-submit-memory');
      assert.equal(submitMemBtn.disabled, false, '新增记忆提交按钮绝不得预禁');
      sr.getElementById('evo-new-mem-scope').value = 'stack';
      sr.getElementById('evo-new-mem-title').value = 'Stack 规则测试';
      sr.getElementById('evo-new-mem-guidance').value = '务必填写技术栈';
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      assert.match(sr.getElementById('evo-new-mem-error').textContent, /stackTag/);
      assert.equal(session.rpcCalls.filter((c) => c.method === 'evolution.upsertMemory').length, 0);

      sr.getElementById('evo-new-mem-stack').value = 'node';
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'evolution.upsertMemory'));

      // 切换画像与策略：L4 横幅与表格 <th scope="row">
      sr.getElementById('evo-subtab-policy').click();
      await waitFor(() => sr.getElementById('evo-light-mode-banner'));
      const policyRowTh = sr.getElementById('policy-effective-tbody').querySelector('th');
      assert.equal(policyRowTh.getAttribute('scope'), 'row');
      sr.getElementById('btn-evo-accept-light').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'policy.setProfile' && c.params.profile === 'light_mode'));
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('演进视图：信号分类胶囊（规则候选 / 待 /evolve）、空态引导与立即挖掘结果摘要反馈', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-evo-breakdown-'));
  try {
    const miningSummaryText =
      '确定性挖掘完成：暂无新增提案（2 组命令修复未达 >=3 次且跨 >=2 会话门槛，最高 2 次；另有 98 条原始摩擦线索需在会话运行 /evolve 语义提炼）';
    const summaryPayload = {
      dbExists: true,
      signalsTotal: 134,
      signalsUnprocessed: 129,
      signalsBreakdown: {
        deterministicPending: 31,
        evolvePending: 98,
        byTypeUnprocessed: {
          cmd_fail: 73,
          cmd_fail_then_fix: 27,
          repeat_file_edit: 16,
          gate_intercept: 9,
          inject: 4,
          inject_outcome: 0,
          escape_hatch: 0,
          other: 0
        }
      },
      memoriesByStatus: { active: 24, stale: 0, archived: 0 },
      inboxByStatus: { pending: 0, approved: 0, rejected: 0 },
      exclusiveLockActive: false,
      observedWorkspaces: [
        { workspaceRoot: 'D:/DemoWorkspace', workspaceHash: 'ws-alpha', name: 'DemoWorkspace' },
        { workspaceRoot: 'D:/CleanWorkspace', workspaceHash: 'ws-beta', name: 'CleanWorkspace' }
      ],
      topEvolveWorkspace: { workspaceRoot: 'D:/DemoWorkspace', workspaceHash: 'ws-alpha', name: 'DemoWorkspace', evolvePending: 98 },
      evolveSuggestThreshold: 20
    };

    let mineMode = 'summary';
    let evolveMode = 'ok';
    let currentSummary = summaryPayload;
    let releaseDelayedSummary = null;

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.22.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.22.0' },
            evolutionSummary: currentSummary,
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'evolution.getSummary') {
          if (params?.workspaceRoot === 'D:/CleanWorkspace') {
            return {
              dbExists: true,
              workspaceHash: 'ws-beta',
              globalInboxPending: 0,
              signalsTotal: 0,
              signalsUnprocessed: 0,
              signalsBreakdown: {
                deterministicPending: 0,
                evolvePending: 0,
                byTypeUnprocessed: {
                  cmd_fail: 0,
                  cmd_fail_then_fix: 0,
                  repeat_file_edit: 0,
                  gate_intercept: 0,
                  inject: 0,
                  inject_outcome: 0,
                  escape_hatch: 0,
                  other: 0
                }
              },
              memoriesByStatus: { active: 0, stale: 0, archived: 0 },
              inboxByStatus: { pending: 0, approved: 0, rejected: 0 },
              exclusiveLockActive: false,
              observedWorkspaces: summaryPayload.observedWorkspaces,
              topEvolveWorkspace: null,
              evolveSuggestThreshold: 20
            };
          }
          if (releaseDelayedSummary === 'hold') {
            return await new Promise((resolveSummary) => {
              releaseDelayedSummary = () => resolveSummary(currentSummary);
            });
          }
          return currentSummary;
        }
        if (method === 'evolution.listInbox') return { items: [] };
        if (method === 'evolution.listMemories') return { items: [] };
        if (method === 'evolution.runSemanticEvolveNow') {
          if (evolveMode === 'unavailable') {
            return {
              ok: false,
              skipped: false,
              code: 'LS_UNAVAILABLE',
              summary: '缺少本地会话凭据。请重启 Antigravity 后重试，在普通会话输入 /evolve 可查看只读检查方法。'
            };
          }
          if (evolveMode === 'create-failed') {
            return { ok: false, code: 'CREATE_FAILED', httpStatus: 403, runId: 8,
              summary: '创建提炼会话失败（HTTP 403）。请先检查「天工演进」项目中是否已经出现本轮会话。' };
          }
          return {
            ok: true,
            skipped: false,
            alreadyRunning: false,
            code: 'LAUNCHED',
            conversationId: 'conv-evolve-ui-001',
            summary: '已为「DemoWorkspace」启动强模型提炼，等待提炼报告。'
          };
        }
        if (method === 'evolution.runMiningNow') {
          if (mineMode === 'skipped') {
            return { ok: true, skipped: true, reason: 'disabled' };
          }
          if (mineMode === 'error') {
            throw new Error('模拟挖掘失败');
          }
          return { ok: true, skipped: false, summary: miningSummaryText };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-stat-signals')?.textContent.includes('规则候选 31'));
      const sigEl = sr.getElementById('evo-stat-signals');
      assert.equal(sigEl.textContent, '摩擦信号 134（规则候选 31 · 待 /evolve 98）');
      assert.match(sigEl.title, /命令失败 73/);
      assert.match(sigEl.title, /\/evolve/);

      const inboxText = sr.getElementById('evo-panel-inbox').textContent;
      assert.match(inboxText, /31 条确定性规则候选/);
      assert.match(inboxText, /98 条原始摩擦线索/);
      assert.match(inboxText, /DemoWorkspace/);
      assert.match(inboxText, /语义提炼/);

      // 达到线索阈值且无待审提案时，顶栏与空态均提示「语义提炼」直达入口
      const semBtn = sr.getElementById('btn-evo-semantic-evolve');
      assert.equal(semBtn.textContent, '语义提炼 (98)');
      assert.equal(semBtn.classList.contains('is-suggested'), true);
      const emptySemBtn = sr.getElementById('btn-evo-empty-semantic-evolve');
      assert.equal(emptySemBtn.hasAttribute('hidden'), false);

      // 点击空态直达按钮拉起语义提炼并展示会话摘要
      emptySemBtn.click();
      await waitFor(() => sr.getElementById('evo-task-feedback').textContent.includes('启动强模型提炼'));
      assert.match(semBtn.title, /强模型.*flash.*机械取证/);
      assert.equal(session.rpcCalls.find(c => c.method === 'evolution.runSemanticEvolveNow').params.kind, 'semantic');
      assert.equal(sr.getElementById('evo-task-feedback').classList.contains('is-error'), false);

      // 长提示在状态栏也应保留失败阶段。创建会话失败后可以直达已登记的回合。
      evolveMode = 'unavailable';
      semBtn.click();
      await waitFor(() => sr.getElementById('evo-task-feedback').classList.contains('is-error'));
      assert.match(sr.getElementById('evo-task-feedback').textContent, /缺少本地会话凭据/);
      assert.match(sr.getElementById('save-status').textContent, /本地会话接口/);
      evolveMode = 'create-failed';
      semBtn.click();
      await waitFor(() => sr.getElementById('btn-evo-launched-report'));
      assert.match(sr.getElementById('save-status').textContent, /创建.*会话.*HTTP 403/);
      assert.match(sr.getElementById('btn-evo-launched-report').textContent, /#8/);

      // 切换记忆库检验作用域 tooltip 与新增表单作用域实时说明
      sr.getElementById('evo-subtab-memories').click();
      await waitFor(() => sr.getElementById('evo-mem-scope'));
      assert.match(sr.getElementById('evo-mem-scope').title, /项目私有/);
      sr.getElementById('btn-evo-toggle-add-memory').click();
      await waitFor(() => sr.getElementById('evo-new-mem-scope-hint'));
      assert.match(sr.getElementById('evo-new-mem-scope-hint').textContent, /项目记忆文件，只在当前仓库/);
      sr.getElementById('evo-new-mem-scope').value = 'stack';
      sr.getElementById('evo-new-mem-scope').dispatch('change');
      assert.match(sr.getElementById('evo-new-mem-scope-hint').textContent, /技术栈标签/);

      // 切回收件箱继续后续回归检验
      sr.getElementById('evo-subtab-inbox').click();
      await waitFor(() => sr.getElementById('evo-inbox-status'));

      // 焦点保持回归：summary 晚到触发 updateSummaryDom() 时，只原地刷新空态提示段落，绝不销毁重建筛选下拉框
      releaseDelayedSummary = 'hold';
      sr.getElementById('btn-evo-refresh').click();
      await waitFor(() => typeof releaseDelayedSummary === 'function');
      const statusSelectBefore = sr.getElementById('evo-inbox-status');
      statusSelectBefore.focus();
      currentSummary = {
        ...summaryPayload,
        signalsTotal: 140,
        signalsUnprocessed: 100,
        signalsBreakdown: {
          deterministicPending: 0,
          evolvePending: 100,
          byTypeUnprocessed: {
            cmd_fail: 80,
            cmd_fail_then_fix: 0,
            repeat_file_edit: 12,
            gate_intercept: 8,
            inject: 0,
            inject_outcome: 0,
            escape_hatch: 0,
            other: 0
          }
        }
      };
      const releaseFn = releaseDelayedSummary;
      releaseDelayedSummary = null;
      // 模拟 summary 到达但 listInbox 尚未重建时，先验证 updateSummaryDom 原地刷新不替换节点
      const origListInbox = session.rpcCalls.filter((c) => c.method === 'evolution.listInbox').length;
      releaseFn();
      await waitFor(() => sr.getElementById('evo-stat-signals')?.textContent === '摩擦信号 140（待 /evolve 100）');
      assert.match(sr.getElementById('evo-inbox-empty-hint').textContent, /100 条原始摩擦线索/);
      // 等紧随其后的 listInbox 结束，保证环境安静
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'evolution.listInbox').length > origListInbox);

      // 仅由外部广播 notifyEvolutionUpdated 触发 summary 同步更新时，updateSummaryDom 原地刷新空态文案且绝不销毁收件箱筛选控件
      const statusAfterLoad = sr.getElementById('evo-inbox-status');
      statusAfterLoad.focus();
      session.panel.notifyEvolutionUpdated({
        summary: {
          ...currentSummary,
          signalsTotal: 141,
          signalsUnprocessed: 101,
          signalsBreakdown: {
            ...currentSummary.signalsBreakdown,
            evolvePending: 101
          }
        }
      });
      assert.equal(sr.getElementById('evo-stat-signals').textContent, '摩擦信号 141（待 /evolve 101）');
      assert.match(sr.getElementById('evo-inbox-empty-hint').textContent, /101 条原始摩擦线索/);
      assert.equal(sr.getElementById('evo-inbox-status'), statusAfterLoad, 'updateSummaryDom 阶段不得销毁收件箱筛选下拉框');

      // 正常挖掘返回超长摘要：卡片内完整展示，顶栏保持短态
      sr.getElementById('btn-evo-mine-now').click();
      await waitFor(() => {
        const fbEl = sr.getElementById('evo-task-feedback');
        return fbEl && !fbEl.hasAttribute('hidden') && fbEl.textContent.includes('2 组命令修复未达');
      });
      assert.equal(sr.getElementById('evo-task-feedback').textContent, miningSummaryText);
      assert.equal(sr.getElementById('save-status').textContent, '已完成演进挖掘');

      // 跳过态（disabled）：翻译为中文且顶栏不误报已完成
      mineMode = 'skipped';
      sr.getElementById('btn-evo-mine-now').click();
      await waitFor(() => sr.getElementById('evo-task-feedback').textContent.includes('演进功能未启用'));
      assert.equal(sr.getElementById('evo-task-feedback').textContent, '演进挖掘已跳过（演进功能未启用）');
      assert.equal(sr.getElementById('save-status').textContent, '演进挖掘已跳过（演进功能未启用）');

      // 失败态：展示错误样式并恢复按钮可点击
      mineMode = 'error';
      sr.getElementById('btn-evo-mine-now').click();
      await waitFor(() => sr.getElementById('evo-task-feedback').classList.contains('is-error'));
      assert.match(sr.getElementById('evo-task-feedback').textContent, /模拟挖掘失败/);
      assert.equal(sr.getElementById('btn-evo-mine-now').disabled, false);

      // Major-1 回归：切换到零线索的单工作区后，getSummary 按工作区隔离，语义提炼按钮不再高亮误导且空态按钮隐藏
      const wsSel = sr.getElementById('evo-workspace-select');
      wsSel.value = 'D:/CleanWorkspace';
      wsSel.dispatch('change');
      await waitFor(() => sr.getElementById('evo-stat-signals')?.textContent === '摩擦信号 0');
      assert.equal(sr.getElementById('btn-evo-semantic-evolve').textContent, '语义提炼');
      assert.equal(sr.getElementById('btn-evo-semantic-evolve').classList.contains('is-suggested'), false);
      assert.equal(sr.getElementById('btn-evo-empty-semantic-evolve').hasAttribute('hidden'), true);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 设置搜索高亮/零结果清除、v5 双向绑定、运维工具条与显式通知权限申请', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-v5-settings-'));
  try {
    let notifRequestCount = 0;
    const mockNotification = function MockNotification() {};
    mockNotification.permission = 'default';
    mockNotification.requestPermission = async () => {
      notifRequestCount += 1;
      mockNotification.permission = 'granted';
      return 'granted';
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      extraGlobals: { Notification: mockNotification },
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            catalog: {
              source: 'cache',
              fetchedAt: Date.now() - 5000,
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return { savedAt: Date.now(), settings: next };
        }
        if (method === 'panel.refreshModelCatalog') {
          return {
            source: 'remote',
            fetchedAt: Date.now(),
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
            effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
            researchSubagentModels: [{ id: 'flash', label: 'flash' }]
          };
        }
        if (method === 'panel.importSettings') {
          const next = saveSettings(params?.settings || {}, { dataDir });
          return { savedAt: Date.now(), settings: next };
        }
        if (method === 'panel.exportDiagnostics') {
          return {
            ok: true,
            fileName: 'tiangong-diagnostics-test.json',
            filePath: 'D:/tmp/tiangong-diagnostics-test.json',
            generatedAt: Date.now(),
            diagnostics: { schemaVersion: 1, version: '0.21.0', settingsSummary: {} }
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      // 挂载期间绝不自动申请通知权限
      assert.equal(notifRequestCount, 0);

      // 1. 跨组搜索框 + <mark> 高亮 + 零结果救援清除
      const searchInput = sr.getElementById('settings-search-input');
      searchInput.value = '安全围栏';
      searchInput.dispatch('input');
      const marks = sr.getElementById('settings-form').querySelectorAll('mark.tg-search-mark');
      assert.ok(marks.length > 0, '搜索匹配词必须用纯 DOM <mark class="tg-search-mark"> 高亮');
      assert.equal(sr.getElementById('sec-settings-agent').hidden, false);

      searchInput.value = 'zzzz-not-found-xyz';
      searchInput.dispatch('input');
      assert.equal(sr.getElementById('settings-search-empty').hasAttribute('hidden'), false);
      sr.getElementById('btn-settings-search-rescue-clear').click();
      assert.equal(searchInput.value, '');
      assert.equal(sr.getElementById('settings-search-empty').hasAttribute('hidden'), true);
      assert.equal(sr.getElementById('settings-form').querySelectorAll('mark.tg-search-mark').length, 0);

      // 2. 仅用户点击「申请通知权限」按钮才调 Notification.requestPermission()
      sr.getElementById('btn-request-notification-perm').click();
      await waitFor(() => notifRequestCount === 1 && sr.getElementById('notif-permission-chip').textContent.includes('已授权'));
      assert.match(sr.getElementById('notif-permission-chip').textContent, /已授权/);

      // 3. v5 设置项双向绑定保存
      const coldSwitchNodes = sr.querySelectorAll('#cold-model-switch-action');
      assert.equal(coldSwitchNodes.length, 1, '全设置页必须仅存在唯一 #cold-model-switch-action');
      let fsCursor = coldSwitchNodes[0].parentNode;
      while (fsCursor && fsCursor.tagName !== 'FIELDSET') fsCursor = fsCursor.parentNode;
      assert.equal(fsCursor?.id, 'fs-cache', '#cold-model-switch-action 必须位于 #fs-cache 内');
      sr.getElementById('cold-model-switch-action').value = 'warn';
      sr.getElementById('cold-model-switch-action').dispatch('change');
      sr.getElementById('safety-fence-max-ask').value = '2';
      sr.getElementById('safety-fence-max-ask').dispatch('change');
      sr.getElementById('evo-mining-hours').value = '12';
      sr.getElementById('evo-mining-hours').dispatch('change');
      sr.getElementById('policy-default-profile').value = 'light_mode';
      sr.getElementById('policy-default-profile').dispatch('change');
      sr.getElementById('rem-idle-lead').value = '15';
      sr.getElementById('rem-idle-lead').dispatch('change');

      await waitFor(() => loadSettings({ dataDir }).modules.quotaGuard.safetyFence.maxForceAskPerTurn === 2);
      const saved = loadSettings({ dataDir });
      assert.equal(saved.modules.quotaGuard.cacheProtection.coldStartModelSwitchAction, 'warn');
      assert.equal(saved.modules.quotaGuard.evolution.miningIntervalHours, 12);
      assert.equal(saved.modules.projectPolicy.defaultProfile, 'light_mode');
      assert.equal(saved.modules.insights.reminders.cacheIdleLeadMinutes, 15);

      // 4. 运维工具条：刷新模型目录、导出脱敏诊断包、导入配置确认弹窗
      sr.getElementById('btn-refresh-model-catalog').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.refreshModelCatalog'));
      await waitFor(() => sr.getElementById('model-catalog-meta').textContent.includes('远端目录'));
      assert.match(sr.getElementById('model-catalog-meta').textContent, /远端目录/);

      sr.getElementById('btn-export-diagnostics').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.exportDiagnostics'));

      const fileInput = sr.getElementById('import-settings-file');
      fileInput.files = [{ name: 'backup.json', text: async () => JSON.stringify({ schemaVersion: 5, modules: { projectPolicy: { defaultProfile: 'heavy_engineering' } } }) }];
      fileInput.dispatch('change');
      const confirmDlg = sr.getElementById('confirm-dialog');
      await waitFor(() => confirmDlg.open === true);
      sr.getElementById('confirm-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.importSettings' && c.params.confirmOverwrite === true));
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 服务组卡片、端口占用清理确认与洞察 CSV 公式注入防护', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-srv-export-'));
  try {
    const capturedBlobs = [];
    class MockBlob {
      constructor(parts, opts) {
        this.content = parts.join('');
        this.type = opts?.type || '';
      }
    }
    const mockUrl = {
      createObjectURL: (blob) => {
        capturedBlobs.push(blob);
        return 'blob:mock-1';
      },
      revokeObjectURL: () => {}
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      extraGlobals: { Blob: MockBlob, URL: mockUrl },
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.devServersStatus') {
          return {
            sidecarReady: true,
            sidecarError: '',
            health: { id: 'tg', version: '0.21.0', pid: 100, cdp: { connected: true, attachedWindows: 1 }, launcher: null, runningCount: 0, settingsEnabled: true },
            running: [
              {
                instanceKey: 'ws::web',
                workspaceRoot: 'D:/App',
                workspaceName: 'App',
                name: 'web',
                source: 'launch',
                status: 'crashed',
                pid: null,
                configuredPort: 5173,
                actualPort: null,
                url: '',
                error: '端口 5173 已被占用',
                autoRestartCount: 1,
                config: { readyCheck: { type: 'http', path: '/health' }, autoRestart: { enabled: true, maxRetries: 3 } },
                logSeq: 1,
                stderrCount: 1
              }
            ]
          };
        }
        if (method === 'servers.list') {
          return {
            servers: [],
            groups: { fullstack: ['api', 'web'], localOnly: ['worker'] },
            groupSources: { fullstack: { source: 'launch.json' }, localOnly: { source: 'private' } }
          };
        }
        if (method === 'servers.startGroup') {
          return { ok: true, group: 'fullstack', order: ['api', 'web'], started: ['api', 'web'], remaining: [], failed: null };
        }
        if (method === 'servers.findPortOwner') {
          return {
            ok: true,
            found: true,
            port: 5173,
            owner: { port: 5173, pid: 4321, processName: 'node.exe', commandLine: 'node vite.js', commandSummary: 'node vite.js' }
          };
        }
        if (method === 'servers.killPortOwner') {
          return { ok: true, killed: true, port: 5173, pid: 4321, retried: true };
        }
        if (method === 'insights.overview') {
          return {
            startDate: '2026-12-01',
            endDate: '2026-12-10',
            sessions: [
              { conversationId: 'conv-1', title: '=CMD|calc', workspaceName: '+App', primaryModel: 'gemini-4', totalTokens: 1200 }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      session.panel.selectTab('dev-servers');
      await waitFor(() => sr.getElementById('ds-groups-grid').textContent.includes('fullstack'));
      await waitFor(() => sr.getElementById('ds-groups-grid').textContent.includes('localOnly'));
      const groupCards = sr.getElementById('ds-groups-grid').querySelectorAll('.ds-group-card');
      const fullstackCard = groupCards.find((c) => c.textContent.includes('fullstack'));
      const localOnlyCard = groupCards.find((c) => c.textContent.includes('localOnly'));
      assert.ok(fullstackCard && localOnlyCard);
      assert.equal(fullstackCard.querySelector('.srv-source-tag').textContent.includes('launch.json'), true, 'launch.json 组卡片必须展示 launch.json');
      assert.equal(localOnlyCard.querySelector('.srv-source-tag').textContent.includes('私密'), true, 'private 组卡片必须展示 私密');
      const beforeStatusCount = session.rpcCalls.filter((c) => c.method === 'panel.devServersStatus').length;
      const startGroupBtn = sr.getElementById('ds-groups-grid').querySelectorAll('button').find((b) => b.textContent === '启动组');
      startGroupBtn.click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'servers.startGroup'));
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.devServersStatus').length > beforeStatusCount);
      await new Promise((r) => setTimeout(r, 10));

      assert.match(sr.getElementById('dev-servers-tbody').textContent, /HTTP \/health/);
      assert.match(sr.getElementById('dev-servers-tbody').textContent, /自动重启 1\/3/);

      const diagBtn = sr.getElementById('dev-servers-tbody').querySelectorAll('button').find((b) => b.textContent === '排查端口');
      diagBtn.focus();
      diagBtn.click();
      const confirmDlg = sr.getElementById('confirm-dialog');
      await waitFor(() => confirmDlg.open === true);
      assert.match(sr.getElementById('confirm-message').textContent, /4321/);
      assert.match(sr.getElementById('confirm-message').textContent, /node\.exe/);
      sr.getElementById('confirm-cancel').click();
      await waitFor(() => confirmDlg.open === false);
      assert.equal(sr.activeElement === diagBtn, true, '取消端口占用确认弹窗后必须恢复焦点至排查按钮');

      diagBtn.click();
      await waitFor(() => confirmDlg.open === true);
      sr.getElementById('confirm-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'servers.killPortOwner' && c.params.confirmPid === 4321));

      // 洞察导出 CSV 公式注入防护
      sr.getElementById('btn-insights-export-csv').click();
      await waitFor(() => capturedBlobs.length >= 1);
      const csvText = capturedBlobs[0].content;
      assert.equal(csvText.includes("'=CMD|calc"), true, 'CSV 公式前置符必须做防注入转义');
      assert.equal(csvText.includes("'+App"), true, 'CSV + 前缀必须做防注入转义');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 P4 演进多工作区归属、回退确认焦点、新增记忆草稿保留与角标竞态回归', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-p4-evo-'));
  try {
    const inboxList = [
      {
        id: 301,
        createdMs: Date.now() - 60000,
        workspaceHash: 'hash-b',
        targetKind: 'checklist_item',
        title: '检查空指针与边界',
        rationale: '仓库 B 多次漏检',
        evidence: { signalCount: 2 },
        draftPayload: {},
        dedupeKey: 'k-301',
        estimatedTokenTax: 10,
        status: 'pending',
        decidedMs: null
      },
      {
        id: 302,
        createdMs: Date.now() - 30000,
        workspaceHash: 'hash-a',
        targetKind: 'memory_private',
        title: '私有记忆升级共享测试',
        rationale: '测试 memory_private 写入共享门禁',
        evidence: { signalCount: 1 },
        draftPayload: {},
        dedupeKey: 'k-302',
        estimatedTokenTax: 8,
        status: 'pending',
        decidedMs: null
      }
    ];
    let memoriesList = [
      {
        id: 401,
        scope: 'project_private',
        workspaceHash: 'hash-a',
        stackTag: 'ts',
        sourceType: 'native',
        category: 'pitfall',
        title: '记忆 Alpha',
        guidance: '指引 Alpha',
        pathGlobs: [],
        errorSignatures: [],
        keywords: ['alpha'],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'active',
        hitCount: 0,
        lastHitMs: null,
        createdMs: Date.now(),
        updatedMs: Date.now()
      },
      {
        id: 402,
        scope: 'global',
        workspaceHash: '',
        stackTag: '',
        sourceType: 'native',
        category: 'pitfall',
        title: '记忆 Beta',
        guidance: '指引 Beta',
        pathGlobs: [],
        errorSignatures: [],
        keywords: ['beta'],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'archived',
        hitCount: 0,
        lastHitMs: null,
        createdMs: Date.now(),
        updatedMs: Date.now()
      }
    ];
    let upsertShouldFail = true;
    let listInboxCount = 0;

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            evolutionSummary: {
              dbExists: true,
              signalsTotal: 2,
              signalsUnprocessed: 0,
              memoriesByStatus: { active: 1, stale: 0, archived: 1 },
              inboxByStatus: { pending: 2, approved: 0, rejected: 0 },
              exclusiveLockActive: false,
              observedWorkspaces: [
                { workspaceRoot: 'D:/WS-A', workspaceHash: 'hash-a', name: 'WS-A' },
                { workspaceRoot: 'D:/WS-B', workspaceHash: 'hash-b', name: 'WS-B' }
              ]
            },
            catalog: {
              source: 'ls',
              fetchedAt: Date.now(),
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'evolution.getSummary') {
          return {
            dbExists: true,
            signalsTotal: 2,
            signalsUnprocessed: 0,
            memoriesByStatus: { active: 1, stale: 0, archived: 1 },
            inboxByStatus: { pending: 2, approved: 0, rejected: 0 },
            exclusiveLockActive: false,
            observedWorkspaces: [
              { workspaceRoot: 'D:/WS-A', workspaceHash: 'hash-a', name: 'WS-A' },
              { workspaceRoot: 'D:/WS-B', workspaceHash: 'hash-b', name: 'WS-B' }
            ]
          };
        }
        if (method === 'evolution.listInbox') {
          listInboxCount += 1;
          return { items: inboxList };
        }
        if (method === 'evolution.decideProposal') {
          if (params?.confirmSharedWrite !== true) {
            return {
              ok: false,
              requiresConfirmation: true,
              targetPath: params?.proposalId === 301 ? 'docs/review-checklist.md' : '.tiangong/memory.json'
            };
          }
          return { ok: true };
        }
        if (method === 'evolution.listMemories') {
          return { items: memoriesList };
        }
        if (method === 'evolution.upsertMemory') {
          if (upsertShouldFail) {
            upsertShouldFail = false;
            throw new Error('EXCLUSIVE_LOCK: 挖掘器正在写入');
          }
          return { ok: true, id: 403 };
        }
        if (method === 'evolution.runMiningNow') {
          return { ok: true };
        }
        if (method === 'policy.getEffective') {
          return {
            workspaceRoot: params?.workspaceRoot || 'D:/WS-A',
            workspaceHash: 'hash-a',
            profile: 'heavy_engineering',
            profileSource: 'repo',
            stackTags: ['ts'],
            hasRepoConfig: true,
            hasPrivateOverlay: false,
            repoConfigPath: '.tiangong/policy.json',
            privatePolicyPath: 'policy.json',
            deniedKeys: [],
            relaxedKeys: [],
            ignoredKeys: [],
            entries: [
              {
                key: 'dailyReview.enabled',
                label: '日常提交审查门禁',
                value: true,
                defaultValue: true,
                source: 'repo'
              }
            ],
            lightModeSuggestion: { shouldSuggest: false, reason: '' }
          };
        }
        if (method === 'policy.setProfile') {
          return {
            workspaceRoot: params?.workspaceRoot || 'D:/WS-A',
            workspaceHash: 'hash-a',
            profile: 'heavy_engineering',
            profileSource: 'repo',
            stackTags: ['ts'],
            hasRepoConfig: true,
            hasPrivateOverlay: true,
            repoConfigPath: '.tiangong/policy.json',
            privatePolicyPath: 'policy.json',
            deniedKeys: [],
            relaxedKeys: [],
            ignoredKeys: [],
            entries: [
              {
                key: 'dailyReview.enabled',
                label: '日常提交审查门禁',
                value: true,
                defaultValue: true,
                source: 'repo'
              }
            ],
            lightModeSuggestion: { shouldSuggest: false, reason: '' }
          };
        }
        if (method === 'insights.overview') {
          return {
            startDate: '2026-12-01',
            endDate: '2026-12-10',
            workspaces: [],
            sessions: [],
            daily: []
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      // 1. Minor-6: model catalog sourceMap 支持 ls / redux
      assert.match(sr.getElementById('model-catalog-meta').textContent, /本地宿主实采/);

      // 2. Major-5: 未切入 evolution 页时收到 nested summary 广播应更新主导航角标
      session.panel.selectTab('insights');
      session.panel.notifyEvolutionUpdated({
        action: 'runMiningNow',
        summary: {
          dbExists: true,
          signalsTotal: 5,
          signalsUnprocessed: 1,
          memoriesByStatus: { active: 1, stale: 0, archived: 1 },
          inboxByStatus: { pending: 3, approved: 0, rejected: 0 },
          exclusiveLockActive: false,
          observedWorkspaces: [
            { workspaceRoot: 'D:/WS-A', workspaceHash: 'hash-a', name: 'WS-A' },
            { workspaceRoot: 'D:/WS-B', workspaceHash: 'hash-b', name: 'WS-B' }
          ]
        }
      });
      assert.equal(sr.getElementById('evolution-inbox-badge').textContent, '3');

      // 3. 切入 evolution 页点顶部 #btn-refresh 应触发刷新演进视图
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-panel-inbox').textContent.includes('检查空指针与边界'));
      const beforeRefreshInboxCalls = listInboxCount;
      sr.getElementById('btn-refresh').click();
      await waitFor(() => listInboxCount > beforeRefreshInboxCalls);

      // 4. Minor-3: 全部观察工作区下点「立即挖掘」不回落到首个工作区
      sr.getElementById('btn-evo-mine-now').click();
      const mineCall = await waitFor(() => session.rpcCalls.find((c) => c.method === 'evolution.runMiningNow'));
      assert.equal(mineCall.params.workspaceRoot, undefined, '全部观察工作区下 runMiningNow 不得误传首个工作区路径');

      // 5. Critical-3: 多工作区「全部观察工作区」审批 hash-b 的 checklist_item -> workspaceRoot 必须为 D:/WS-B 且路径为 .tiangong/review-checklist.md
      const cardB = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="301"]');
      const shareBtnB = cardB.querySelector('[data-evo-action="approve_shared"]');
      shareBtnB.focus();
      shareBtnB.click();
      const evoDlg = sr.getElementById('evo-confirm-dialog');
      await waitFor(() => evoDlg.open === true);
      assert.equal(sr.getElementById('evo-confirm-path').textContent, '.tiangong/review-checklist.md');
      sr.getElementById('evo-confirm-ok').click();
      const decideB = await waitFor(() =>
        session.rpcCalls.find((c) => c.method === 'evolution.decideProposal' && c.params.proposalId === 301 && c.params.confirmSharedWrite === true)
      );
      assert.equal(decideB.params.workspaceRoot, 'D:/WS-B', '不得错写入首个工作区 D:/WS-A');

      // 6. Critical-3: memory_private 切换落地范围为 memory_shared 后点击必须预弹确认；回退确认取消不丢焦点
      const cardA = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="302"]');
      const targetSelA = cardA.querySelector('[data-evo-target-select="302"]');
      assert.equal(targetSelA.value, 'memory_private');
      targetSelA.value = 'memory_shared';
      targetSelA.dispatch('change');
      const shareBtnA = cardA.querySelector('[data-evo-action="approve_shared"]');
      shareBtnA.click();
      await waitFor(() => evoDlg.open === true);
      assert.equal(sr.getElementById('evo-confirm-path').textContent, '.tiangong/memory.json');
      sr.getElementById('evo-confirm-cancel').click();
      await waitFor(() => evoDlg.open === false);

      // 回退分支：将 memory_private 切回默认私有范围点击，后端意外返回 requiresConfirmation: true，取消后归还焦点
      targetSelA.value = 'memory_private';
      targetSelA.dispatch('change');
      const privBtnA = cardA.querySelector('[data-evo-action="approve_private"]');
      privBtnA.focus();
      privBtnA.click();
      await waitFor(() => evoDlg.open === true);
      assert.equal(sr.getElementById('evo-confirm-path').textContent, '.tiangong/memory.json');
      sr.getElementById('evo-confirm-cancel').click();
      await waitFor(() => evoDlg.open === false);
      await waitFor(() => {
        const restored = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="302"]').querySelector('[data-evo-action="approve_private"]');
        return sr.activeElement === restored;
      });

      // 7. Minor-4 & Major-4: 记忆库过滤计数取可见条数，且新增记忆提交失败保留输入草稿
      sr.getElementById('evo-subtab-memories').click();
      await waitFor(() => sr.getElementById('evo-panel-memories').textContent.includes('记忆 Alpha'));
      const statusFilter = sr.getElementById('evo-mem-status');
      statusFilter.value = 'active';
      statusFilter.dispatch('change');
      await waitFor(() => sr.getElementById('evo-panel-memories').textContent.includes('共 1 条记忆'));

      sr.getElementById('btn-evo-toggle-add-memory').click();
      const titleInput = sr.getElementById('evo-new-mem-title');
      const guidanceInput = sr.getElementById('evo-new-mem-guidance');
      titleInput.value = '草稿标题保护测试';
      titleInput.dispatch('input');
      guidanceInput.value = '提交失败时不得丢失该长指引内容';
      guidanceInput.dispatch('input');
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      await waitFor(() => !sr.getElementById('evo-new-mem-error').hasAttribute('hidden'));
      assert.match(sr.getElementById('evo-new-mem-error').textContent, /EXCLUSIVE_LOCK/);
      assert.equal(sr.getElementById('evo-new-mem-title').value, '草稿标题保护测试');
      assert.equal(sr.getElementById('evo-new-mem-guidance').value, '提交失败时不得丢失该长指引内容');

      // 失败后重试提交成功，表单收起且草稿清零
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      await waitFor(() => !sr.getElementById('evo-add-memory-form'));
      sr.getElementById('btn-evo-toggle-add-memory').click();
      assert.equal(sr.getElementById('evo-new-mem-title').value, '');
      assert.equal(sr.getElementById('evo-new-mem-guidance').value, '');

      // 8. Minor-2: 仓库 .tiangong/policy.json 锁定画像时切换偏好，必须明确提示由仓库优先锁定并标红
      sr.getElementById('evo-subtab-policy').click();
      await waitFor(() => sr.getElementById('btn-evo-profile-light'));
      sr.getElementById('btn-evo-profile-light').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'policy.setProfile' && c.params.profile === 'light_mode'));
      await waitFor(() => sr.getElementById('save-status').textContent.includes('仓库 .tiangong/policy.json'));
      const statusEl = sr.getElementById('save-status');
      assert.equal(statusEl.classList.contains('is-error'), true, '仓库锁定画像时状态栏必须标记 is-error');
      assert.equal(
        statusEl.textContent,
        '已保存本机私有偏好，但当前生效画像仍由仓库 .tiangong/policy.json（重工程模式（heavy_engineering））优先锁定'
      );
      assert.equal(sr.getElementById('btn-evo-profile-heavy').classList.contains('is-active'), true);
      assert.equal(sr.getElementById('btn-evo-profile-light').classList.contains('is-active'), false);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v0.21.0 P4 真实契约导出脱敏、导入防抖竞态与主导航 ArrowRight DOM 顺序回归', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-p4-app-'));
  try {
    const initial = loadSettings({ dataDir });
    initial.modules.insights.accountEmailPrivacy = 'mask';
    saveSettings(initial, { dataDir });

    const capturedBlobs = [];
    class MockBlob {
      constructor(parts, opts) {
        this.content = parts.join('');
        this.type = opts?.type || '';
      }
    }
    const mockUrl = {
      createObjectURL: (blob) => {
        capturedBlobs.push(blob);
        return `blob:mock-${capturedBlobs.length}`;
      },
      revokeObjectURL: () => {}
    };

    const callOrder = [];
    const session = await mountPanelInMockSandbox({
      initialSettings: initial,
      extraGlobals: { Blob: MockBlob, URL: mockUrl },
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.21.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.21.0' },
            catalog: {
              source: 'redux',
              fetchedAt: Date.now(),
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          callOrder.push('saveSettings');
          const next = saveSettings(params?.patch || {}, { dataDir });
          return { savedAt: Date.now(), settings: next };
        }
        if (method === 'panel.importSettings') {
          callOrder.push('importSettings');
          const next = saveSettings(params?.settings || {}, { dataDir });
          return { savedAt: Date.now(), settings: next };
        }
        if (method === 'insights.overview') {
          return {
            startDate: '2026-12-01',
            endDate: '2026-12-10',
            sessions: [
              {
                conversationId: 'conv-real-1',
                title: '=CMD|calc',
                workspaceName: '+App',
                model: 'gemini-4-pro',
                totalInputTokens: 1000,
                outputTokens: 250,
                latestCtxTokens: 4096,
                cacheHitRatePct: 85.2,
                unexpectedDrops: 1,
                estimatedCostUsd: 0.42,
                lastActiveMs: 1765000000000
              }
            ]
          };
        }
        if (method === 'panel.getQuotaHistory') {
          return {
            available: true,
            accounts: ['alice@example.com', 'bob@example.com'],
            usageRhythm: {
              'alice@example.com::gemini': {
                available: true,
                dailyActiveHours: 4.5,
                activeDays: 10,
                observedDays: 14,
                windowDays: 14
              },
              'bob@example.com::3p': {
                available: true,
                dailyActiveHours: 2.0,
                activeDays: 5,
                observedDays: 14,
                windowDays: 14
              }
            },
            cycles: [
              {
                cycleKey: 'alice@example.com::gemini_5h@1765000000',
                id: 'alice@example.com::gemini_5h',
                accountEmail: 'alice@example.com',
                poolKey: 'gemini',
                poolLabel: 'Gemini',
                window: '5h',
                active: true,
                remainingPct: 60,
                usedPct: 40,
                cycleStartMs: 1764982000000,
                resetTimeMs: 1765018000000,
                observedCostUsd: 0.1234,
                observedTokens: 8888,
                observedRequests: 12
              }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      assert.match(sr.getElementById('model-catalog-meta').textContent, /宿主界面探测/);

      // 1. Major-7: 主导航键盘 ArrowRight 严格按 index.html DOM 顺序遍历
      const tabInsights = sr.getElementById('tab-insights');
      tabInsights.focus();
      const expectedOrder = ['tab-evolution', 'tab-dev-servers', 'tab-guard', 'tab-services', 'tab-settings'];
      let currentTabEl = tabInsights;
      for (const expectedId of expectedOrder) {
        currentTabEl.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
        currentTabEl = sr.getElementById(expectedId);
        assert.equal(currentTabEl.getAttribute('aria-selected'), 'true', `ArrowRight 后应激活 #${expectedId}`);
        assert.equal(sr.activeElement === currentTabEl, true, `ArrowRight 后焦点应落在 #${expectedId}`);
      }

      // 2. Major-1: 真实 OverviewSessionCard + QuotaCycleItem CSV/JSON 导出及脱敏
      sr.getElementById('btn-insights-export-csv').click();
      await waitFor(() => capturedBlobs.length >= 1);
      const insightCsv = capturedBlobs[0].content;
      assert.equal(insightCsv.includes("'=CMD|calc"), true);
      assert.equal(insightCsv.includes("'+App"), true);
      assert.equal(insightCsv.includes('gemini-4-pro'), true);
      assert.equal(insightCsv.includes('1250'), true);
      assert.equal(insightCsv.includes('4096'), true);
      assert.equal(insightCsv.includes(new Date(1765000000000).toISOString()), true);

      sr.getElementById('btn-quota-export-csv').click();
      await waitFor(() => capturedBlobs.length >= 2);
      const quotaCsv = capturedBlobs[1].content;
      assert.equal(quotaCsv.includes('8888'), true);
      assert.equal(quotaCsv.includes('12'), true);
      assert.equal(quotaCsv.includes('40.0'), true);
      assert.equal(quotaCsv.includes('alice@example.com'), false, 'accountEmailPrivacy=mask 时 CSV 严禁泄露明文邮箱');
      assert.equal(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(quotaCsv), false, 'accountEmailPrivacy=mask 时 CSV 不得含邮箱地址');

      sr.getElementById('btn-quota-export-json').click();
      await waitFor(() => capturedBlobs.length >= 3);
      const quotaJson = capturedBlobs[2].content;
      assert.equal(quotaJson.includes('alice@example.com'), false, 'accountEmailPrivacy=mask 时 JSON 严禁泄露明文邮箱');
      assert.equal(quotaJson.includes('bob@example.com'), false, 'accountEmailPrivacy=mask 时 JSON 严禁泄露 usageRhythm 明文邮箱');
      assert.equal(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(quotaJson), false, 'accountEmailPrivacy=mask 时 JSON 不得含邮箱地址');
      const parsedQuotaJson = JSON.parse(quotaJson);
      assert.equal(Object.keys(parsedQuotaJson.usageRhythm).length, 2, '脱敏后应保留全部 2 个 usageRhythm 键且互不碰撞');

      // 3. Major-6: 250ms 防抖保存尚未落盘时导入配置，必须取消防抖且不被旧脏值写回覆盖
      const coldCtxInput = sr.getElementById('cold-ctx-k');
      coldCtxInput.value = '222';
      coldCtxInput.dispatch('input');
      await new Promise((r) => setTimeout(r, 40));

      const fileInput = sr.getElementById('import-settings-file');
      fileInput.files = [{
        name: 'imported.json',
        text: async () => JSON.stringify({
          schemaVersion: 5,
          modules: {
            quotaGuard: { cacheProtection: { coldStartMinCtxTokens: 99000 } },
            projectPolicy: { defaultProfile: 'light_mode' }
          }
        })
      }];
      fileInput.dispatch('change');
      const confirmDlg = sr.getElementById('confirm-dialog');
      await waitFor(() => confirmDlg.open === true);
      sr.getElementById('confirm-ok').click();
      await waitFor(() => callOrder.includes('importSettings'));
      await new Promise((r) => setTimeout(r, 420));

      assert.equal(callOrder.includes('saveSettings'), false, '被导入抢占的防抖保存必须被取消');
      const finalSaved = loadSettings({ dataDir });
      assert.equal(finalSaved.modules.quotaGuard.cacheProtection.coldStartMinCtxTokens, 99000);
      assert.equal(finalSaved.modules.projectPolicy.defaultProfile, 'light_mode');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('演进与记忆视图：默认隐藏已审批与已归档、提案推荐落地与改选范围、项目级记忆标注对应项目与卡片样式规则', async () => {
  const cssText = readFileSync(join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  assert.match(cssText, /article\.card/, 'styles.css 必须覆盖 article.card 避免提案/记忆卡片失去边框与背景');
  assert.match(cssText, /form\.card/, 'styles.css 必须覆盖 form.card 避免新增记忆表单失去卡片容器');
  assert.match(cssText, /\.evo-recommend-line\s*\{/, 'styles.css 必须定义推荐落地样式');
  assert.match(cssText, /\.evo-project-chip\s*\{/, 'styles.css 必须定义项目标注徽章样式');

  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-evo-ux-'));
  try {
    const inboxFixtures = [
      {
        id: 501,
        createdMs: Date.now() - 20_000,
        workspaceHash: 'hash-tg',
        workspaceName: 'TianGong',
        workspaceRoot: 'D:/Projects/TianGong',
        targetKind: 'memory_global',
        title: 'Temp 目录 ESM 禁 bare import',
        rationale: '跨多个仓库踩坑',
        evidence: { sessions: ['s1', 's2'] },
        draftPayload: {
          category: 'esm',
          guidance: '使用相对路径或项目内脚本',
          scopeReason: '属于 Node ESM 通用规则，跨所有仓库生效'
        },
        dedupeKey: 'k-501',
        estimatedTokenTax: 0,
        status: 'pending',
        decidedMs: null
      },
      {
        id: 502,
        createdMs: Date.now() - 30_000,
        workspaceHash: 'hash-wcs',
        workspaceName: 'WcsCore',
        workspaceRoot: 'D:/Projects/WcsCore',
        targetKind: 'memory_shared',
        title: '时间敏感单测禁止硬编码旧时间戳',
        rationale: '团队协作踩坑',
        evidence: { files: ['test/time.test.mjs'] },
        draftPayload: { category: 'testing', guidance: '使用相对测试基准时间' },
        dedupeKey: 'k-502',
        estimatedTokenTax: 0,
        status: 'pending',
        decidedMs: null
      },
      {
        id: 503,
        createdMs: Date.now() - 40_000,
        workspaceHash: 'hash-tg',
        workspaceName: 'TianGong',
        workspaceRoot: 'D:/Projects/TianGong',
        targetKind: 'memory_global',
        title: '已采纳的历史提案',
        rationale: '历史已处理',
        evidence: {},
        draftPayload: { guidance: '已采纳' },
        dedupeKey: 'k-503',
        estimatedTokenTax: 0,
        status: 'approved',
        decidedMs: Date.now() - 10_000
      },
      {
        id: 504,
        createdMs: Date.now() - 50_000,
        workspaceHash: 'hash-tg',
        workspaceName: 'TianGong',
        workspaceRoot: 'D:/Projects/TianGong',
        targetKind: 'skill_draft',
        title: '固定落点技能草案',
        rationale: '仅生成本机草案',
        evidence: {},
        draftPayload: { name: 'demo-skill', content: '# demo' },
        dedupeKey: 'k-504',
        estimatedTokenTax: 20,
        status: 'pending',
        decidedMs: null
      },
      {
        id: 505,
        createdMs: Date.now() - 60_000,
        workspaceHash: 'orphan99887766',
        targetKind: 'memory_global',
        title: '无本地路径残留哈希提案',
        rationale: '孤儿哈希不应暴露 memory_shared 选项',
        evidence: {},
        draftPayload: { category: 'general', guidance: '仅保留无需本地仓库路径的选项' },
        dedupeKey: 'k-505',
        estimatedTokenTax: 0,
        status: 'pending',
        decidedMs: null
      }
    ];
    const memoryFixtures = [
      {
        id: 601,
        scope: 'project_private',
        workspaceHash: 'hash-wcs',
        workspaceName: 'WcsCore',
        workspaceRoot: 'D:/Projects/WcsCore',
        stackTag: '',
        sourceType: 'native',
        category: 'plc',
        title: 'WCS 私有避坑',
        guidance: '仅 WcsCore 生效',
        pathGlobs: ['src/plc/debounce.cs'],
        errorSignatures: ['ERR_PLC_JITTER_901'],
        keywords: [],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'active',
        hitCount: 2,
        lastHitMs: Date.now(),
        createdMs: Date.now(),
        updatedMs: Date.now()
      },
      {
        id: 602,
        scope: 'global',
        workspaceHash: '',
        workspaceName: '',
        workspaceRoot: '',
        stackTag: '',
        sourceType: 'native',
        category: 'shell',
        title: '全局待复核记忆',
        guidance: '跨项目通用',
        pathGlobs: [],
        errorSignatures: [],
        keywords: [],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'stale',
        hitCount: 0,
        lastHitMs: null,
        createdMs: Date.now(),
        updatedMs: Date.now()
      },
      {
        id: 603,
        scope: 'project_shared',
        workspaceHash: 'hash-tg',
        workspaceName: 'TianGong',
        workspaceRoot: 'D:/Projects/TianGong',
        stackTag: '',
        sourceType: 'native',
        category: 'build',
        title: '已归档历史记忆',
        guidance: '默认应隐藏',
        pathGlobs: [],
        errorSignatures: [],
        keywords: [],
        codeAnchors: [],
        sourceEvidence: {},
        status: 'archived',
        hitCount: 1,
        lastHitMs: null,
        createdMs: Date.now(),
        updatedMs: Date.now()
      }
    ];

    let inboxData = [...inboxFixtures];
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.22.1',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.22.1' },
            evolutionSummary: {
              dbExists: true,
              signalsTotal: 5,
              signalsUnprocessed: 0,
              memoriesByStatus: { active: 1, stale: 1, archived: 1 },
              inboxByStatus: {
                pending: inboxData.filter((i) => i.status === 'pending').length,
                approved: inboxData.filter((i) => i.status === 'approved').length,
                rejected: 0
              },
              exclusiveLockActive: false,
              observedWorkspaces: [
                { workspaceRoot: 'D:/Projects/TianGong', workspaceHash: 'hash-tg', name: 'TianGong' },
                { workspaceRoot: 'D:/Projects/WcsCore', workspaceHash: 'hash-wcs', name: 'WcsCore' }
              ]
            },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'evolution.getSummary') {
          return {
            dbExists: true,
            signalsTotal: 5,
            signalsUnprocessed: 0,
            memoriesByStatus: { active: 1, stale: 1, archived: 1 },
            inboxByStatus: {
              pending: inboxData.filter((i) => i.status === 'pending').length,
              approved: inboxData.filter((i) => i.status === 'approved').length,
              rejected: 0
            },
            exclusiveLockActive: false,
            observedWorkspaces: [
              { workspaceRoot: 'D:/Projects/TianGong', workspaceHash: 'hash-tg', name: 'TianGong' },
              { workspaceRoot: 'D:/Projects/WcsCore', workspaceHash: 'hash-wcs', name: 'WcsCore' }
            ]
          };
        }
        if (method === 'evolution.listInbox') {
          const filtered = inboxData.filter((item) => (!params?.status || item.status === params.status));
          return { items: filtered };
        }
        if (method === 'evolution.decideProposal') {
          inboxData = inboxData.map((i) => (i.id === params.proposalId ? { ...i, status: 'approved', decidedMs: Date.now() } : i));
          return { ok: true, targetKind: params.targetKind || 'memory_global' };
        }
        if (method === 'evolution.listMemories') {
          const q = typeof params?.query === 'string' ? params.query.trim().toLowerCase() : '';
          const filtered = memoryFixtures.filter((m) => {
            if (params?.status && m.status !== params.status) return false;
            if (!params?.status && params?.excludeArchived && m.status === 'archived') return false;
            if (q) {
              const hay = [
                m.title,
                m.guidance,
                m.category,
                m.stackTag,
                m.workspaceName,
                ...(m.keywords || []),
                ...(m.pathGlobs || []),
                ...(m.errorSignatures || [])
              ].join('\n').toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });
          return { items: filtered };
        }
        if (method === 'evolution.upsertMemory') {
          return { ok: true, id: 699 };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="501"]'));

      // 1) 收件箱默认仅展示 pending，隐藏已采纳提案 503
      assert.equal(sr.getElementById('evo-inbox-status').value, 'pending');
      assert.equal(sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="503"]'), null, '默认必须隐藏已采纳提案');
      const inboxRpc = session.rpcCalls.find((c) => c.method === 'evolution.listInbox');
      assert.equal(inboxRpc.params.status, 'pending');

      // 2) 每条提案展示推荐落地范围与理由；记忆类下拉默认预选推荐并支持动态切换按钮文案与落盘目标
      const card501 = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="501"]');
      assert.match(card501.textContent, /推荐落地：全局记忆/);
      assert.match(card501.textContent, /属于 Node ESM 通用规则/);
      assert.equal(card501.querySelector('[data-proposal-project="TianGong"]').textContent, '项目：TianGong');
      const sel501 = card501.querySelector('[data-evo-target-select="501"]');
      assert.equal(sel501.value, 'memory_global');
      assert.equal(card501.querySelector('[data-evo-action="approve_private"]').textContent, '采纳为全局记忆');

      // 切换 501 落地范围为 memory_private，主按钮同步更新且提交时透传 targetKind: 'memory_private'
      sel501.value = 'memory_private';
      sel501.dispatch('change');
      const btn501 = card501.querySelector('[data-evo-action="approve_private"]');
      assert.equal(btn501.textContent, '采纳为项目私有');
      btn501.click();
      const decide501 = await waitFor(() =>
        session.rpcCalls.find((c) => c.method === 'evolution.decideProposal' && c.params.proposalId === 501)
      );
      assert.equal(decide501.params.targetKind, 'memory_private');

      // 3) 仓库共享提案 502 默认推荐并主按钮为「写入仓库共享」；技能草案 504 不出现范围下拉且仅「加入技能库」+「驳回」
      const card502 = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="502"]');
      assert.equal(card502.querySelector('[data-evo-target-select="502"]').value, 'memory_shared');
      assert.equal(card502.querySelector('[data-evo-action="approve_shared"]').textContent, '写入仓库共享');

      const card504 = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="504"]');
      assert.equal(card504.querySelector('[data-evo-target-select="504"]'), null, '固定落点提案不应出现范围选择器');
      const btns504 = card504.querySelectorAll('button').map((b) => b.textContent);
      assert.deepEqual(btns504, ['加入技能库', '驳回']);

      // 3.5) 无本地路径的孤儿哈希提案 505 兜底标注短哈希且不暴露 memory_shared 选项
      const card505 = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="505"]');
      assert.equal(card505.querySelector('[data-proposal-project="项目 #orphan99"]').textContent, '项目：项目 #orphan99');
      const opts505 = card505.querySelector('[data-evo-target-select="505"]').querySelectorAll('option').map((o) => o.value);
      assert.equal(opts505.includes('memory_shared'), false, '无本地路径的残留哈希提案不得暴露 memory_shared');

      // 3.6) 跨范围改选后经历 notifyEvolutionUpdated 重渲染，取消确认弹窗仍保持选中值与焦点归还
      const sel502 = card502.querySelector('[data-evo-target-select="502"]');
      sel502.value = 'memory_private';
      sel502.dispatch('change');
      session.panel.notifyEvolutionUpdated({ action: 'ping' });
      await waitFor(() => sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="502"]'));
      assert.equal(
        sr.getElementById('evo-panel-inbox').querySelector('[data-evo-target-select="502"]').value,
        'memory_private',
        '重渲染后不得丢失已改选的落地范围'
      );
      const sel502After = sr.getElementById('evo-panel-inbox').querySelector('[data-evo-target-select="502"]');
      sel502After.value = 'memory_shared';
      sel502After.dispatch('change');
      const btn502Shared = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="502"]').querySelector('[data-evo-action="approve_shared"]');
      btn502Shared.focus();
      btn502Shared.click();
      const dlg502 = sr.getElementById('evo-confirm-dialog');
      await waitFor(() => dlg502.open === true);
      sr.getElementById('evo-confirm-cancel').click();
      await waitFor(() => dlg502.open === false);
      assert.equal(sr.getElementById('evo-panel-inbox').querySelector('[data-evo-target-select="502"]').value, 'memory_shared');

      // 切到「全部状态」后可看到已采纳记录 503 且 503 无审批按钮
      const inboxStatusSel = sr.getElementById('evo-inbox-status');
      inboxStatusSel.value = '';
      inboxStatusSel.dispatch('change');
      await waitFor(() => sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="503"]'));
      const card503 = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-id="503"]');
      assert.equal(card503.querySelectorAll('button').length, 0, '已采纳提案不得包含审批按钮');

      // 4) 记忆库默认排除已归档（显示 active 601 + stale 602，隐藏 archived 603），且项目私有记忆醒目标注对应项目
      sr.getElementById('evo-subtab-memories').click();
      await waitFor(() => sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="601"]'));
      assert.equal(sr.getElementById('evo-mem-status').value, 'not_archived');
      const memRpc = session.rpcCalls.find((c) => c.method === 'evolution.listMemories');
      assert.equal(memRpc.params.excludeArchived, true);
      assert.ok(sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="602"]'), '默认应保留待复核记忆');
      assert.equal(sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="603"]'), null, '默认必须隐藏已归档记忆');

      const memCard601 = sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="601"]');
      assert.equal(memCard601.querySelector('[data-memory-project="WcsCore"]').textContent, '项目：WcsCore');
      const memCard602 = sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="602"]');
      assert.equal(memCard602.querySelector('[data-memory-project]'), null, '全局记忆不应错误标注单一项目');

      // 4.5) 关键词搜索命中 pathGlobs / errorSignatures 时，客户端二次过滤必须与后端一致保留命中条目
      const memQueryInput = sr.getElementById('evo-mem-query');
      memQueryInput.value = 'ERR_PLC_JITTER_901';
      memQueryInput.dispatch('input');
      memQueryInput.dispatch('change');
      await waitFor(() => sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="602"]') === null);
      assert.ok(sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="601"]'), 'errorSignatures 命中条目不得被客户端二次过滤误丢');
      memQueryInput.value = '';
      memQueryInput.dispatch('input');
      memQueryInput.dispatch('change');
      await waitFor(() => sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="602"]'));

      // 切换状态为「已归档」可查看 603 且同样标注所属项目 TianGong
      const memStatusSel = sr.getElementById('evo-mem-status');
      memStatusSel.value = 'archived';
      memStatusSel.dispatch('change');
      await waitFor(() => sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="603"]'));
      const memCard603 = sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="603"]');
      assert.equal(memCard603.querySelector('[data-memory-project="TianGong"]').textContent, '项目：TianGong');

      // 展开新增记忆表单：验证 global 提交不脏绑工作区，project_private 改选 WcsCore 精确落向 WcsCore
      sr.getElementById('btn-evo-toggle-add-memory').click();
      const wsField = sr.getElementById('evo-new-mem-workspace-field');
      assert.equal(wsField.hasAttribute('hidden'), false, 'project_private 应显示归属项目选择');
      const newScopeSel = sr.getElementById('evo-new-mem-scope');
      newScopeSel.value = 'global';
      newScopeSel.dispatch('change');
      assert.equal(wsField.hasAttribute('hidden'), true, 'global 应隐藏归属项目选择');

      sr.getElementById('evo-new-mem-title').value = '全局记忆不绑项目验证';
      sr.getElementById('evo-new-mem-title').dispatch('input');
      sr.getElementById('evo-new-mem-guidance').value = '跨项目通用指引';
      sr.getElementById('evo-new-mem-guidance').dispatch('input');
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      const upsertGlobal = await waitFor(() =>
        session.rpcCalls.find((c) => c.method === 'evolution.upsertMemory' && c.params.title === '全局记忆不绑项目验证')
      );
      assert.equal(upsertGlobal.params.workspaceRoot, undefined, 'global 记忆不得脏绑 workspaceRoot');
      assert.equal(upsertGlobal.params.workspaceHash, undefined, 'global 记忆不得脏绑 workspaceHash');
      await waitFor(() => !sr.getElementById('evo-add-memory-form'));

      // 再次打开表单并显式改选 WcsCore 提交 project_private
      sr.getElementById('btn-evo-toggle-add-memory').click();
      await waitFor(() => sr.getElementById('evo-new-mem-workspace'));
      sr.getElementById('evo-new-mem-workspace').value = 'D:/Projects/WcsCore';
      sr.getElementById('evo-new-mem-workspace').dispatch('change');
      sr.getElementById('evo-new-mem-title').value = '定向归属 WcsCore 记忆';
      sr.getElementById('evo-new-mem-title').dispatch('input');
      sr.getElementById('evo-new-mem-guidance').value = '精确归属项目测试';
      sr.getElementById('evo-new-mem-guidance').dispatch('input');
      sr.getElementById('evo-add-memory-form').dispatch('submit');
      const upsertWcs = await waitFor(() =>
        session.rpcCalls.find((c) => c.method === 'evolution.upsertMemory' && c.params.title === '定向归属 WcsCore 记忆')
      );
      assert.equal(upsertWcs.params.workspaceRoot, 'D:/Projects/WcsCore');
      assert.equal(upsertWcs.params.workspaceHash, 'hash-wcs');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('演进与记忆改版：记忆台分组与详情操作、收件箱修订 diff 与批量审批、证据跳转会话、技能库、迁移与导入、审查清单', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-w1c-'));
  const navigated = [];
  const now = Date.now();
  let memories = [
    {
      id: 701, scope: 'project_private', workspaceHash: 'hash-tg', stackTag: '', sourceType: 'native', memoryType: 'feedback',
      category: 'feedback', title: '先回答再动手', guidance: '用户提问时先回答。', description: '', why: '多次纠正', howToApply: '用户最后一条是提问时',
      pathGlobs: [], errorSignatures: [], keywords: [], codeAnchors: [], sourceEvidence: { conversationId: 'conv-origin-1', quote: '先回答我的问题' },
      status: 'active', hitCount: 3, lastHitMs: now - 3600000, createdMs: now - 86400000, updatedMs: now - 3600000,
      tier: 'T1', pinned: false, health: 'under_delivered',
      triggers: [{ kind: 'behavior', value: 'answer_before_act', evidence: { from: 'missed', signalIds: [211, 212] } }],
      filePath: 'C:/tg/memory/projects/TianGong-hash/701.md'
    },
    {
      id: 702, scope: 'project_private', workspaceHash: 'hash-tg', stackTag: '', sourceType: 'external', memoryType: 'reference',
      category: 'reference', title: '外部导入的服务器地址', guidance: '测试服务器在内网。', description: '', why: '', howToApply: '',
      pathGlobs: [], errorSignatures: [], keywords: [], codeAnchors: [], sourceEvidence: { importer: 'claude', sourceFile: 'claude/projects/x/memory/a.md' },
      status: 'active', hitCount: 0, lastHitMs: null, createdMs: now - 86400000, updatedMs: now - 86400000,
      tier: 'T1', pinned: false, health: 'observing', triggers: [], externalRef: 'C:/c/projects/x/memory/a.md', externalState: 'deleted'
    },
    {
      id: 703, scope: 'global', workspaceHash: '', stackTag: '', sourceType: 'native', memoryType: 'user',
      category: 'user', title: '全程中文', guidance: '用中文沟通。', description: '', why: '', howToApply: '',
      pathGlobs: [], errorSignatures: [], keywords: [], codeAnchors: [], sourceEvidence: {},
      status: 'active', hitCount: 1, lastHitMs: now - 1000, createdMs: now - 86400000, updatedMs: now - 1000,
      tier: 'T1', pinned: true, health: 'effective', triggers: []
    }
  ];
  let inbox = [
    {
      id: 801, createdMs: now - 1000, workspaceHash: '', targetKind: 'memory_update', title: '修订全局记忆 #703：全程中文', rationale: '补充汇报语言',
      evidence: { conversationId: 'conv-evi-9', quote: '汇报也要中文' }, draftPayload: { memoryId: 703, action: 'update', patch: { body: '全程用中文沟通与汇报。' }, reason: '补充' },
      dedupeKey: 'k801', estimatedTokenTax: null, status: 'pending', decidedMs: null,
      memoryBefore: { id: 703, title: '全程中文', memoryType: 'user', scope: 'global', body: '用中文沟通。', why: '', howToApply: '', hosts: [], triggers: [] }
    },
    {
      id: 802, createdMs: now - 2000, workspaceHash: 'hash-tg', targetKind: 'memory_global', title: '跨项目偏好', rationale: '多次出现',
      evidence: {}, draftPayload: { title: '跨项目偏好', guidance: '默认完整方案' }, dedupeKey: 'k802', estimatedTokenTax: null, status: 'pending', decidedMs: null
    },
    {
      id: 803, createdMs: now - 3000, workspaceHash: 'hash-tg', targetKind: 'stale_cleanup', title: '长期未使用', rationale: '闲置',
      evidence: { source: 'memory_health' }, draftPayload: { memoryIds: [704], reason: 'health_idle', action: 'downgrade' },
      dedupeKey: 'k803', estimatedTokenTax: null, status: 'pending', decidedMs: null
    }
  ];
  try {
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      mountOptions: { onNavigateConversation: (id) => navigated.push(id) },
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.23.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.23.0' },
            catalog: { models: [], effortLabels: {}, researchSubagentModels: [] }
          };
        }
        if (method === 'evolution.getSummary') {
          return {
            dbExists: true, signalsTotal: 0, signalsUnprocessed: 0,
            memoriesByStatus: { active: memories.length, stale: 0, archived: 0 },
            inboxByStatus: { pending: inbox.filter((i) => i.status === 'pending').length, approved: 0, rejected: 0 },
            exclusiveLockActive: false,
            observedWorkspaces: [{ workspaceRoot: 'D:/Projects/TianGong', workspaceHash: 'hash-tg', name: 'TianGong' }]
          };
        }
        if (method === 'evolution.listInbox') return { items: inbox.filter((i) => !params?.status || i.status === params.status) };
        if (method === 'evolution.decideProposal') {
          inbox = inbox.map((i) => (i.id === params.proposalId ? { ...i, status: params.action === 'reject' ? 'rejected' : 'approved' } : i));
          return { ok: true };
        }
        if (method === 'evolution.getConsoleState') {
          return {
            instantMemoryEnabled: true,
            recentSaved: [{ revisionId: 91, memoryId: 701, ts: now - 600000, action: 'create', actor: 'model', reason: '即时记忆写入', rolledBackMs: null, memoryExists: true, title: '先回答再动手', scope: 'project_private', workspaceHash: 'hash-tg', memoryType: 'feedback' }],
            recentAuto: [{ revisionId: 92, memoryId: 703, ts: now - 700000, action: 'migrate', actor: 'migration', reason: '产品迁移：进入情境提醒档', rolledBackMs: null, memoryExists: true, title: '全程中文', scope: 'global', workspaceHash: '', memoryType: 'user' }],
            externalHints: [{ sourceId: 'claude', label: 'Claude', projects: 3 }]
          };
        }
        if (method === 'evolution.listMemories') return { items: memories };
        if (method === 'evolution.getMemoryDetail') {
          const m = memories.find((x) => x.id === params.id);
          return {
            ok: true,
            memory: m,
            file: m.sourceType === 'external' ? null : { exists: true, path: m.filePath || '', body: m.guidance, why: m.why, howToApply: m.howToApply },
            revisions: [{ id: 93, ts: now - 5000, action: 'update', actor: 'panel', reason: '面板编辑', rolledBackMs: null, before: { body: '旧' }, after: { body: m.guidance } }],
            events: [
              { id: 4, ts: now - 1000, eventType: 'related', channel: 'dispatch_brief', detail: {
                correction: { state: 'review', original: 'missed', dependent: true } } },
              { id: 3, ts: now - 2000, eventType: 'delivered', channel: 'memory_get', evolveExcluded: true, detail: {} },
              { id: 2, ts: now - 3000, eventType: 'health_adjusted', channel: 'memory_health', detail: { conditions: ['under_delivered'] } },
              { id: 1, ts: now - 4000, eventType: 'delivered', channel: 'session_start', conversationId: 'conv-deliv-2', isSubsession: false, detail: {} }
            ],
            duplicateTarget: null,
            external: m.sourceType === 'external' ? { importer: 'claude', state: 'deleted', sourceFile: 'claude/projects/x/memory/a.md', path: m.externalRef, projectKey: 'x' } : null
          };
        }
        if (method === 'evolution.setMemoryTier' || method === 'evolution.setMemoryPinned') return { ok: true };
        if (method === 'evolution.rollbackRevision') return { ok: true, memoryId: params.memoryId };
        if (method === 'evolution.convertExternalMemory') {
          memories = memories.map((m) => (m.id === params.id ? { ...m, sourceType: 'native', externalState: '' } : m));
          return { ok: true };
        }
        if (method === 'external.dismissHint') return { ok: true };
        if (method === 'skills.getStatus') {
          const scanned = Array.isArray(params?.scanHosts) && params.scanHosts.includes('claude');
          return {
            ok: true, libraryDir: 'C:/tg/skills', cacheNote: '运行中的会话下一轮会重建一次提示缓存。',
            hosts: [
              { id: 'antigravity', label: 'Antigravity', enabled: true, available: true, probed: true, reason: '', root: 'C:/ag/skills' },
              scanned
                ? { id: 'claude', label: 'Claude', enabled: false, available: false, probed: true, reason: 'no_config_dir', root: 'C:/c/skills' }
                : { id: 'claude', label: 'Claude', enabled: false, available: false, probed: false, reason: 'not_probed', root: 'C:/c/skills' }
            ],
            skills: [{ name: 'plan-run', description: '按计划执行', overlays: ['antigravity'], files: 1, origin: { origin: 'adopt' }, error: '', hostStates: { antigravity: { state: 'conflict_modified', message: '被改过' }, claude: { state: scanned ? 'unavailable' : 'disabled' } } }],
            adoptable: [{ name: 'weekly', hosts: ['antigravity'], description: '周报' }],
            pendingRemovals: [], pending: { antigravity: { since: now, names: ['plan-run'], reason: 'running' } }, lastSync: null
          };
        }
        if (method === 'skills.generateNow') return { ok: true, sync: { written: 1, removed: 0, conflicts: 0 } };
        if (method === 'skills.adopt') return { ok: true, overlays: [] };
        if (method === 'migration.getStatus') {
          return { ok: true, evolutionDb: { status: 'migrated', at: now }, product: { status: 'done', at: now, memories: { convertedToFiles: 3 }, redaction: { redacted: 0 } }, relocation: { status: 'done', evolutionDb: { state: 'moved' } }, repos: [] };
        }
        if (method === 'external.getStatus') {
          return { ok: true, sources: [{ id: 'claude', label: 'Claude', enabled: true, available: true, configDir: 'C:/c', hasProjectMemories: true, lastSyncAt: now, lastSyncOkAt: now, counts: { imported: 5, skipped: 1, unlinked: 1, deleted: 1, converted: 0 }, skipped: [{ file: 'claude/projects/x/memory/bad.md', reason: 'encoding', reasonText: '编码不对（不是 UTF-8 文本）', at: now }], deleted: [], unlinked: [{ projectKey: 'D--unknown-proj', status: 'unlinked', candidates: [], files: 2 }], projects: [], readFailure: null, detection: { projects: 3, memoryFiles: 9 } }] };
        }
        if (method === 'external.linkProject') return { ok: true };
        if (method === 'rules.getStatus') {
          return { ok: true, rulesFilePath: 'C:/ag/AGENTS.md', rulesFileExists: true, globalPath: 'C:/tg/rules/global.md', globalExists: false, referenceLine: '@[天工常驻规则](~/.tiangong/rules/global.md)', connected: false, inlineOnly: false, pending: null, lastAction: null, cacheNote: '运行中的会话下一轮会重建一次提示缓存。' };
        }
        if (method === 'rules.connect') {
          if (params?.confirm !== true) return { ok: false, requiresConfirmation: true, targetPath: 'C:/ag/AGENTS.md', line: '@[天工常驻规则](~/.tiangong/rules/global.md)', note: 'x' };
          return { ok: true, queued: params.mode !== 'now', applied: params.mode === 'now' };
        }
        if (method === 'external.listProjectRuleHints') return { ok: true, items: [] };
        if (method === 'review.getChecklist') {
          return { ok: true, workspaceRoot: 'D:/Projects/TianGong', exists: true, rel: '.tiangong/review-checklist.md', source: 'tiangong', sections: [{ heading: '并发与锁', items: ['写库前检查独占锁'] }], itemCount: 1 };
        }
        return {};
      }
    });
    const sr = session.shadowRoot;
    try {
      session.panel.selectTab('evolution');
      // 收件箱：记忆修订显示 diff，证据可展开并跳转会话
      await waitFor(() => sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-diff="801"]'));
      const diff = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-diff="801"]');
      assert.match(diff.textContent, /用中文沟通。/);
      assert.match(diff.textContent, /全程用中文沟通与汇报。/);
      const evi = sr.getElementById('evo-panel-inbox').querySelector('[data-proposal-evidence="801"]');
      assert.match(evi.textContent, /汇报也要中文/);
      evi.querySelector('[data-conversation-id="conv-evi-9"]').click();
      assert.deepEqual(navigated, ['conv-evi-9']);
      assert.match(sr.getElementById('evo-panel-inbox').textContent, /改为按需检索/);

      // 批量审批：全选后批量驳回（先弹确认）
      const selAll = sr.getElementById('evo-batch-select-all');
      selAll.checked = true;
      selAll.dispatch('change');
      await waitFor(() => sr.getElementById('evo-batch-count').textContent.includes('已选 3 条'));
      sr.getElementById('btn-evo-batch-reject').click();
      await waitFor(() => sr.getElementById('evo-choice-dialog').open === true);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'evolution.decideProposal' && c.params.action === 'reject').length === 3);

      // 记忆台：顶部开关、外部一次性提示、最近记下与最近自动调整
      sr.getElementById('evo-subtab-memories').click();
      await waitFor(() => sr.getElementById('evo-mc-recent-saved')?.querySelector('[data-revision-id="91"]'));
      assert.equal(sr.getElementById('evo-mc-instant').checked, true);
      assert.match(sr.getElementById('evo-mc-external-hint-claude').textContent, /检测到 3 个项目的 Claude 记忆/);
      assert.match(sr.getElementById('evo-mc-recent-auto').textContent, /全程中文/);
      sr.getElementById('evo-mc-recent-auto').querySelector('[data-evo-undo-revision="92"]').click();
      await waitFor(() => sr.getElementById('evo-choice-dialog').open === true);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'evolution.rollbackRevision' && c.params.revisionId === 92));

      // 自动记忆开关写设置
      const sw = sr.getElementById('evo-mc-instant');
      sw.checked = false;
      sw.dispatch('change');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.saveSettings' && c.params.patch?.modules?.quotaGuard?.evolution?.instantMemoryEnabled === false));

      // 分组：全局、项目、外部；每条显示类型、来源、档位、健康状态
      await waitFor(() => sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="701"]'));
      const groups = sr.getElementById('evo-panel-memories').querySelectorAll('[data-memory-group]').map((g) => g.getAttribute('data-memory-group'));
      assert.deepEqual(groups, ['global', 'project:hash-tg', 'ext:hash-tg']);
      const row702 = sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="702"]');
      assert.equal(row702.querySelector('[data-memory-source]').textContent, 'Claude');
      assert.equal(row702.querySelector('[data-memory-source-state]').getAttribute('data-memory-source-state'), 'deleted');
      const row703 = sr.getElementById('evo-panel-memories').querySelector('[data-memory-id="703"]');
      assert.equal(row703.querySelector('[data-memory-health]').textContent, '有效');
      assert.equal(row703.querySelector('[data-memory-tier]').textContent, 'T1');

      // 详情：字段、时间线跳转会话、软档位调整
      sr.getElementById('evo-panel-memories').querySelector('[data-memory-toggle="701"]').click();
      await waitFor(() => sr.getElementById('evo-mc-detail-701')?.querySelector('[data-detail-field="why"]'));
      const det = sr.getElementById('evo-mc-detail-701');
      assert.equal(det.querySelector('[data-detail-field="howToApply"]').textContent, '用户最后一条是提问时');
      assert.match(det.querySelector('[data-detail-field="origin"]').textContent, /先回答我的问题/);
      assert.match(det.textContent, /从漏送记录补充 · 线索 #211、#212/);
      assert.match(det.textContent, /健康状态调整 · 送达策略 · 漏送/);
      assert.match(det.textContent, /提炼会话，不计入健康统计/);
      assert.match(det.textContent, /原漏送待复核，不参与计分，请核对相关调整或提案/);
      det.querySelector('[data-conversation-id="conv-deliv-2"]').click();
      assert.deepEqual(navigated, ['conv-evi-9', 'conv-deliv-2']);
      const tierSel = sr.getElementById('evo-mc-tier-701');
      assert.equal(tierSel.querySelectorAll('option').filter((o) => o.disabled).length, 2, 'T3、T4 不可在面板直接调整');
      tierSel.value = 'T2';
      tierSel.dispatch('change');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'evolution.setMemoryTier' && c.params.tier === 'T2'));

      // 外部记忆：只读，可转为天工记忆
      sr.getElementById('evo-panel-memories').querySelector('[data-memory-toggle="702"]').click();
      await waitFor(() => sr.getElementById('evo-mc-detail-702')?.querySelector('[data-mem-action="convert"]'));
      const det702 = sr.getElementById('evo-mc-detail-702');
      assert.equal(det702.querySelector('[data-mem-action="edit"]'), null, '外部记忆不能直接编辑');
      det702.querySelector('[data-mem-action="convert"]').click();
      await waitFor(() => sr.getElementById('evo-choice-dialog').open === true);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'evolution.convertExternalMemory' && c.params.id === 702));

      // 技能库：冲突提示、待生成、立即生成需确认
      sr.getElementById('evo-subtab-skills').click();
      await waitFor(() => sr.getElementById('evo-panel-skills').querySelector('[data-skill-name="plan-run"]'));
      assert.ok(sr.getElementById('evo-panel-skills').querySelector('[data-skill-host-state="antigravity:conflict_modified"]'));
      assert.match(sr.getElementById('evo-sk-pending').textContent, /plan-run/);
      // Claude 未开启且从未生成过：不探测（开关可尝试开启），收归区给「扫描」入口；扫描后按探测结果置灰
      assert.equal(sr.getElementById('evo-sk-host-claude').disabled, false, '未探测时开关可尝试开启');
      assert.match(sr.getElementById('evo-panel-skills').textContent, /没有检查 Claude 配置目录/);
      sr.getElementById('evo-panel-skills').querySelector('[data-skill-scan="claude"]').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'skills.getStatus' && c.params?.scanHosts?.includes('claude')));
      await waitFor(() => sr.getElementById('evo-sk-host-claude')?.disabled === true);
      assert.equal(sr.getElementById('evo-panel-skills').querySelector('[data-skill-scan="claude"]'), null);
      assert.equal(sr.getElementById('evo-sk-host-claude').disabled, true, '扫描后没有 Claude 目录时开关置灰');
      sr.getElementById('btn-evo-skills-generate').click();
      await waitFor(() => sr.getElementById('evo-choice-dialog').open === true);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'skills.generateNow' && c.params.confirm === true));

      // 迁移与导入：导入统计、已跳过原因、未关联可指定工作区、常驻规则接入排队
      sr.getElementById('evo-subtab-migration').click();
      await waitFor(() => sr.getElementById('evo-mi-external')?.querySelector('[data-mi-field="imported"]'));
      assert.equal(sr.getElementById('evo-mi-external').querySelector('[data-mi-field="imported"]').textContent, '5');
      assert.match(sr.getElementById('evo-mi-external').textContent, /编码不对/);
      const unl = sr.getElementById('evo-mi-external').querySelector('[data-unlinked-project="D--unknown-proj"]');
      const sel = unl.querySelector('select');
      sel.value = 'D:/Projects/TianGong';
      unl.querySelector('[data-link-project="D--unknown-proj"]').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'external.linkProject' && c.params.workspaceRoot === 'D:/Projects/TianGong'));
      await waitFor(() => sr.getElementById('btn-evo-rules-connect'));
      sr.getElementById('btn-evo-rules-connect').click();
      await waitFor(() => sr.getElementById('evo-choice-dialog').open === true);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'rules.connect' && c.params.confirm === true && c.params.mode === 'auto'));

      // 审查清单单独视图
      sr.getElementById('evo-subtab-review').click();
      await waitFor(() => sr.getElementById('evo-rc-meta'));
      assert.match(sr.getElementById('evo-panel-review').textContent, /写库前检查独占锁/);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function withChangePanel(check, overrides = {}, mountOptions = {}) {
  const settings = cloneDefaults();
  const now = Date.now();
  const patterns = ['node -e :escaped_quote', 'python :heredoc'];
  const guard = { mode: 'warn', patterns };
  const calibration = { version: 1, total: 125, warnRisk: 1, denyRisk: 2, warn: true, deny: false };
  const memories = ['T2', 'T3', 'T4'].map((tier, i) => ({
    id: i + 1, tier, scope: 'project_private', workspaceHash: 'demo', sourceType: 'native',
    memoryType: 'lesson', title: '脚本写法 ' + tier, guidance: '保存为脚本后执行', status: 'active',
    health: 'observing', triggers: [], updatedMs: now, createdMs: now
  }));
  const patch = {
    ok: true, proposalId: 11, path: 'D:/demo/.agents/rules/tiangong.md', outputPath: 'D:/demo/.agents/rules/tiangong.md',
    target: 'project', requiresProjectConfirmation: true, diff: '@@ -1 +1,2 @@\n 规范\n+执行前检查', notice: '仅写项目专用片段',
    approvalHash: 'from-preview', memoryId: 1, fromTier: 'T2', toTier: 'T4'
  };
  const change = { memoryId: 1, fromTier: 'T2', toTier: 'T3', reason: '多次复发', guard };
  const settingPath = 'uiCraft.autoInjectEnabled';
  const drafts = [
    ['rule_patch', { target: 'project', memoryId: 1, text: '执行前检查' }],
    ['tier_change', change],
    ['tiangong_calibration', { settingPath, currentValue: true, suggestedValue: false }],
    ['memory_private', {}], ['memory_global', {}]
  ];
  const inbox = drafts.map(([targetKind, draftPayload], i) => ({
    id: i + 11, targetKind, draftPayload, status: 'pending', workspaceHash: 'demo', title: targetKind, createdMs: now
  }));
  const patches = [];
  const calibrations = [];
  const session = await mountPanelInMockSandbox({
    initialSettings: settings,
    mountOptions,
    callHostImpl: async (method, params) => {
      if (overrides[method]) return overrides[method](params);
      if (method === 'panel.getState') return { settings, events: [], catalog: { models: [] } };
      if (method === 'evolution.getSummary') return {
        observedWorkspaces: [{ name: 'demo', workspaceRoot: 'D:/demo', workspaceHash: 'demo' }],
        inboxByStatus: { pending: inbox.filter(i => i.status === 'pending').length }
      };
      if (method === 'evolution.listInbox') return { items: inbox.filter(i => !params.status || params.status === i.status) };
      if (method === 'evolution.listRulePatches') return { items: patches };
      if (method === 'evolution.listCalibrations') return { items: calibrations };
      if (method === 'evolution.previewChange') return params.proposalId === 11 ? patch : {
        ok: true, proposalId: 12, ...change, title: memories[0].title, scope: 'project_private', workspaceHash: 'demo',
        guidance: memories[0].guidance, approvalHash: 'guard-preview', calibration
      };
      if (method === 'evolution.decideProposal') {
        const item = inbox.find(i => i.id === params.proposalId);
        item.status = 'approved';
        if (item.id === 11) {
          patches.push({ ...patch, status: 'queued', reason: 'warm', queued: true });
          return patches[0];
        }
        if (item.id === 13) calibrations.push({ id: 23, settingPath, before: true, after: false, ts: now });
        return { ok: true, proposalId: item.id, tier: 'T3', permitPending: true };
      }
      if (method === 'evolution.applyRulePatchNow' || method === 'evolution.undoRulePatch' || method === 'evolution.cancelRulePatch') {
        const undo = method === 'evolution.undoRulePatch';
        patches[0] = { ...patch, status: undo ? 'undo_queued' : 'applied', queued: undo };
        return patches[0];
      }
      if (method === 'evolution.undoCalibration') {
        calibrations[0].undoneMs = now;
        return { ok: true };
      }
      if (method === 'evolution.listMemories') return { items: memories };
      if (method === 'evolution.getMemoryDetail') return {
        memory: memories.find(m => m.id === params.id),
        revisions: [{ id: 30 + params.id, action: params.id === 3 ? 'rule_patch' : 'tier_change', actor: 'approval', ts: now }],
        events: [{ eventType: 'guard_pass', channel: 'guard', ts: now, detail: { passKind: 'once', patterns, mode: 'warn' } }]
      };
      if (method === 'evolution.getGuardOptions') return {
        patterns, guard: params.memoryId === 2 ? guard : null,
        calibration: params.patterns?.length === 1 ? { ...calibration, denyRisk: 0, warnRisk: 0, deny: true } : calibration
      };
      if (method === 'evolution.proposeChange') return { ok: true, proposalId: 35 };
      return {};
    }
  });
  try {
    const sr = session.shadowRoot;
    session.panel.selectTab('evolution');
    await waitFor(() => sr.querySelector('[data-proposal-id="11"]'));
    await check(sr, method => session.rpcCalls.filter(c => c.method === 'evolution.' + method).map(c => c.params), session);
  } finally {
    session.panel.unmount();
  }
}

test('隔离演进库经实际 RPC 展示报告、证据和实时审批状态，自动提炼只保存单项', async t => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { getEvolveRunsRoot } = await import('../src/core/evolve-workspace.mjs');
  const { createCdpBridge } = await import('../src/sidecar/cdp-bridge.mjs');
  const { createServerSupervisor } = await import('../src/modules/dev-servers/supervisor.mjs');
  const { insertFrictionSignals, listInboxProposals } = await import('../src/core/evolution-store.mjs');
  const { startEvolutionRun, attachEvolutionRun, importEvolutionReport } = await import('../src/core/evolution-reports.mjs');
  const root = mkdtempSync(join(tmpdir(), 'tg-evo-dom-'));
  const ctx = { dataDir: join(root, 'data'), now: Date.now() };
  const supervisor = createServerSupervisor(ctx);
  const bridge = createCdpBridge({
    dataDir: ctx.dataDir, supervisor, appDataDir: join(root, 'app'), pluginRoot: join(root, 'plugin'), portFile: join(root, 'absent')
  });
  let session;
  t.after(async () => {
    session?.panel.unmount();
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  });
  const initialSettings = saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, ctx);
  assert.equal(initialSettings.modules.quotaGuard.evolution.autoEvolveEnabled, true);
  const runDir = join(getEvolveRunsRoot(ctx), 'panel-report');
  mkdirSync(runDir, { recursive: true });
  const topics = ['instruction', 'tests'].map((category, i) => {
    const result = insertFrictionSignals([{
      uid: 'demo-' + i, ts: ctx.now - i, workspaceHash: '', signalType: 'user_feedback',
      conversationId: 'demo-' + i, payload: { category }
    }], ctx);
    assert.equal(result.inserted, 1);
    return { topicKey: 'user_feedback:' + category, workspaceHash: '', signalIds: [i + 1], allowedTargets: ['memory_global'], snapshot: {} };
  });
  const started = startEvolutionRun({ ...ctx, runDir, kind: 'global', topics, automatic: true });
  assert.equal(started.ok, true, started.error);
  const { runId } = started;
  assert.equal(attachEvolutionRun({ ...ctx, runId, conversationId: 'demo-round' }).ok, true);
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({
    runId,
    decisions: [
      { topicKey: topics[0].topicKey, verdict: 'accepted', reason: '有重复证据', proposalIndexes: [0] },
      { topicKey: topics[1].topicKey, verdict: 'discarded', reason: '尚无足够证据' }
    ],
    proposals: [{ title: '核验环境', targetKind: 'memory_global', draftPayload: { guidance: '优先核实环境信息。' } }]
  }));
  const imported = importEvolutionReport({ ...ctx, runId, file });
  assert.equal(imported.ok, true, imported.error);
  const id = listInboxProposals(ctx)[0].id;
  const methods = new Set(['panel.getState', 'panel.saveSettings', 'evolution.listInbox', 'evolution.getSummary',
    'evolution.listReports', 'evolution.getReport', 'evolution.getDashboard', 'evolution.decideProposal']);
  const opened = [];
  session = await mountPanelInMockSandbox({
    initialSettings, mountOptions: { onNavigateConversation: value => opened.push(value) },
    callHostImpl: async (method, params) => methods.has(method) ? bridge.dispatchRpc(method, structuredClone(params || {})) : {}
  });
  const { shadowRoot: sr, panel, rpcCalls } = session;
  const sw = sr.getElementById('evo-auto-enabled');
  assert.equal(sw.checked, true);
  sw.checked = false;
  sw.dispatch('change');
  await waitFor(() => !sw.disabled && !loadSettings(ctx).modules.quotaGuard.evolution.autoEvolveEnabled);
  assert.deepEqual(rpcCalls.find(c => c.method === 'panel.saveSettings').params.patch,
    { modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } });
  const toggle = sr.getElementById('ui-craft-static-audit');
  saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: true } } } }, ctx);
  toggle.checked = !toggle.checked;
  toggle.dispatch('change');
  await waitFor(() => rpcCalls.filter(c => c.method === 'panel.saveSettings').length === 2);
  assert.equal(loadSettings(ctx).modules.quotaGuard.evolution.autoEvolveEnabled, true);
  assert.equal(sw.checked, true);
  assert.equal(rpcCalls.filter(c => c.method === 'panel.saveSettings')[1].params.patch.modules.quotaGuard.evolution.autoEvolveEnabled, undefined);
  panel.selectTab('evolution');
  sr.getElementById('evo-subtab-dashboard').click();
  await waitFor(() => sr.querySelector('[data-evo-schedule="pending"]'));
  sr.getElementById('evo-subtab-reports').click();
  const reports = sr.getElementById('evo-panel-reports');
  await waitFor(() => reports.querySelector('[data-evo-report]'));
  assert.match(reports.textContent, /全局提炼.*自动.*gemini-4-neon-xhigh.*采纳 1.*合并 0.*剔除 1/);
  reports.querySelector('[data-evo-report]').click();
  await waitFor(() => reports.querySelector('[data-evo-reconsider]'));
  assert.match(reports.textContent, /有重复证据.*待审批.*尚无足够证据/);
  reports.querySelector('[data-conversation-id="demo-round"]').click();
  reports.querySelector('[data-conversation-id="demo-0"]').click();
  assert.deepEqual(opened, ['demo-round', 'demo-0']);
  reports.querySelector('[data-evo-proposal]').click();
  await waitFor(() => sr.getElementById('btn-evo-leave-proposal') && sr.querySelector('[data-proposal-id="' + id + '"]'));
  assert.ok(rpcCalls.some(c => c.method === 'evolution.listInbox' && c.params.proposalId === id));
  const card = () => sr.querySelector('[data-proposal-id="' + id + '"]');
  assert.match(card().textContent, /优先核实环境信息/);
  card().querySelector('[data-evo-action="reject"]').click();
  await waitFor(() => card()?.textContent.includes('已驳回'));
  assert.equal(listInboxProposals(ctx)[0].status, 'rejected');
  card().querySelector('[data-evo-report]').click();
  await waitFor(() => reports.textContent.includes('已驳回'));
  assert.match(reports.textContent, /采纳 1.*已驳回/);
});

test('看板按项目显示守不住、漏送与候选，周校准保留全局口径，调度错误可恢复', async () => {
  const policy = { projectSignals: 10, globalSignals: 10, minEvidenceSessions: 2, missedSessions: 2, reminderCount: 5 };
  const feedback = { approved: 1, rejected: 2, undone: 1, discarded: 4, overturned: 1, overturnRate: 0.25 };
  const ts = Date.now();
  const data = {
    ok: true, healthCounts: { effective: 2, not_holding: 1, under_delivered: 1 }, policy,
    notHolding: [{ id: 1, title: '解析异常', tier: 'T2', workspaceHash: 'demo' }],
    underDelivered: [{ id: 2, title: '提醒不足', tier: 'T1', workspaceHash: 'demo' }],
    candidates: [{ memoryId: 1, proposalId: 12, fromTier: 'T2', toTier: 'T3', title: '提高档位', workspaceHash: 'demo' }],
    schedule: { enabled: true, reason: 'low_quota', message: '剩余配额不足，已暂停', ts, nextEligibleMs: ts + 10000 },
    calibrations: [{ ts, sinceMs: ts - 604800000, feedback, healthFeedback: feedback,
      extractionReason: '提高证据门槛', healthReason: '沿用原门槛', before: { ...policy, projectSignals: 9 }, after: policy }]
  };
  let fail = true;
  await withChangePanel(async (sr, calls) => {
    const page = sr.getElementById('evo-panel-dashboard');
    const tab = sr.getElementById('evo-subtab-dashboard');
    tab.click();
    await waitFor(() => page.textContent.includes('看板暂时无法读取'));
    fail = false;
    page.querySelector('button').click();
    await waitFor(() => page.querySelector('[data-evo-memory="1"]'));
    assert.deepEqual(calls('getDashboard')[0], {});
    assert.match(page.textContent, /剩余配额不足.*最早可再次启动.*全部工作区.*守不住.*解析异常.*漏送.*提醒不足.*T2 → T3/);
    assert.match(page.textContent, /全局.*提高证据门槛.*25\.0%.*沿用原门槛.*9 → 10/);
    const picker = sr.getElementById('evo-workspace-select');
    picker.value = 'D:/demo';
    picker.dispatch('change');
    await waitFor(() => calls('getDashboard').some(p => p.workspaceHash === 'demo') && page.textContent.includes('记忆健康 · demo'));
    page.querySelector('[data-evo-memory="1"]').click();
    await waitFor(() => sr.getElementById('evo-mc-detail-1')?.textContent.includes('保存为脚本后执行'));
    assert.match(sr.querySelector('[data-memory-toggle="1"]').textContent, /脚本写法/);
    assert.ok(calls('getMemoryDetail').some(p => p.id === 1));
    sr.getElementById('btn-evo-leave-memory').click();
    tab.click();
    await waitFor(() => page.querySelector('[data-evo-proposal="12"]'));
    page.querySelector('[data-evo-proposal="12"]').click();
    await waitFor(() => sr.querySelector('[data-proposal-id="12"]'));
    assert.equal(sr.querySelectorAll('[data-proposal-id]').length, 1);
    assert.equal(calls('listInbox').at(-1).proposalId, 12);
    tab.click();
    await waitFor(() => sr.getElementById('btn-evo-auto-settings'));
    sr.getElementById('btn-evo-auto-settings').click();
    assert.equal(sr.getElementById('sec-settings-agent').hidden, false);
  }, { 'evolution.getDashboard': () => fail ? { ok: false, reason: 'dashboard_unavailable' } : data });
});

test('定点改判须二次确认，分页、失败重试、维持原判与实际改判均按回合返回值显示', async () => {
  const report = {
    runId: 20, kind: 'semantic', workspaceHash: 'demo', conversationId: 'demo-round', startedMs: Date.now(),
    model: 'gemini-4-neon-xhigh', status: 'completed', summary: { accepted: 0, merged: 20, discarded: 1, topicCount: 21 }
  };
  const decisions = Array.from({ length: 21 }, (_, i) => ({
    id: i + 1, topicKey: '主题-' + i, verdict: i ? 'merged' : 'discarded', reason: '原始依据 <script>', model: report.model,
    proposalIds: [], evidence: { workspaceHash: 'demo', sessions: [], memoryIds: [], signalIds: [], eventIds: [i + 1] },
    canReconsider: !i
  }));
  let fail = true;
  await withChangePanel(async (sr, calls) => {
    const reports = sr.getElementById('evo-panel-reports');
    const byLabel = text => reports.querySelectorAll('button').find(el => el.textContent === text);
    sr.getElementById('evo-subtab-reports').click();
    await waitFor(() => byLabel('下一页'));
    byLabel('下一页').click();
    await waitFor(() => byLabel('上一页'));
    assert.equal(calls('listReports').at(-1).beforeId, 11);
    byLabel('上一页').click();
    await waitFor(() => reports.querySelector('[data-evo-report="20"]'));
    reports.querySelector('[data-evo-report="20"]').click();
    await waitFor(() => byLabel('下一组主题'));
    assert.equal(reports.querySelectorAll('script').length, 0);
    assert.match(reports.textContent, /原始依据 <script>/);
    byLabel('下一组主题').click();
    assert.match(reports.textContent, /主题-20/);
    byLabel('上一组主题').click();
    const retry = () => reports.querySelector('[data-evo-reconsider="1"]');
    retry().click();
    assert.match(sr.getElementById('evo-choice-dialog').textContent, /定点重审.*原结论保持不变.*消耗模型配额/);
    sr.getElementById('evo-choice-cancel').click();
    assert.equal(calls('reconsider').length, 0);
    retry().click();
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => retry() && !retry().disabled && sr.getElementById('evo-task-feedback').textContent.includes('证据不足'));
    assert.equal(sr.getElementById('btn-evo-launched-report'), null);
    fail = false;
    retry().click();
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => sr.getElementById('btn-evo-launched-report') && reports.textContent.includes('重审进行中'));
    assert.deepEqual(calls('reconsider'), [{ decisionId: 1 }, { decisionId: 1 }]);
    assert.equal(Boolean(retry()), false);
    assert.doesNotMatch(reports.textContent, /已改判/);
    decisions[0].reconsiderStatus = 'completed';
    sr.getElementById('btn-evo-refresh').click();
    await waitFor(() => reports.textContent.includes('维持剔除'));
    decisions[0].overturnedMs = Date.now();
    sr.getElementById('btn-evo-refresh').click();
    await waitFor(() => reports.textContent.includes('已改判'));
    reports.querySelector('[data-evo-report="21"]').click();
    await waitFor(() => reports.textContent.includes('等待报告'));
    byLabel('返回报告列表').click();
    await waitFor(() => byLabel('下一页'));
    const picker = sr.getElementById('evo-workspace-select');
    picker.value = 'D:/demo';
    picker.dispatch('change');
    await waitFor(() => reports.textContent.includes('暂无提炼报告'));
    assert.equal(calls('listReports').at(-1).workspaceHash, 'demo');
  }, {
    'evolution.listReports': ({ beforeId, workspaceHash }) => ({
      ok: true, reports: workspaceHash ? [] : Array.from({ length: beforeId ? 1 : 11 }, (_, i) => ({ ...report, runId: (beforeId || 21) - 1 - i }))
    }),
    'evolution.getReport': ({ runId }) => runId === 20 ? { ok: true, report, decisions } :
      { ok: true, report: { ...report, runId, kind: 'reconsider', status: 'running' }, decisions: [] },
    'evolution.reconsider': () => {
      if (fail) return { ok: false, summary: '证据不足，无法发起' };
      Object.assign(decisions[0], { canReconsider: false, reconsiderRunId: 21, reconsiderStatus: 'running' });
      return { ok: true, runId: 21, conversationId: 'demo-retry' };
    }
  });
});

test('全局提炼与复审不带项目，启动广播不丢失正在填写的记忆', async () => {
  await withChangePanel(async (sr, calls, session) => {
    const picker = sr.getElementById('evo-workspace-select');
    picker.value = 'D:/demo';
    picker.dispatch('change');
    await waitFor(() => calls('listInbox').some(p => p.workspaceHash));
    sr.getElementById('evo-subtab-memories').click();
    await waitFor(() => sr.querySelector('[data-memory-toggle="1"]'));
    sr.getElementById('btn-evo-toggle-add-memory').click();
    const title = sr.getElementById('evo-new-mem-title');
    title.value = '未提交草稿';
    title.dispatch('input');
    for (const kind of ['global', 'review']) {
      sr.getElementById('btn-evo-' + kind).click();
      assert.match(sr.getElementById('evo-choice-dialog').textContent, /全部工作区.*强模型.*配额/);
      sr.getElementById('evo-choice-ok').click();
      await waitFor(() => calls('runSemanticEvolveNow').some(p => p.kind === kind));
      assert.deepEqual(calls('runSemanticEvolveNow').at(-1), { kind });
      session.panel.notifyEvolutionUpdated({ action: 'evolveRun' });
      assert.equal(title, sr.getElementById('evo-new-mem-title'));
      assert.equal(title.value, '未提交草稿');
      assert.doesNotMatch(sr.getElementById('evo-task-feedback').textContent, /已完成/);
    }
    assert.match(sr.getElementById('evo-task-feedback').textContent, /没有符合条件/);
  }, { 'evolution.runSemanticEvolveNow': ({ kind }) => kind === 'global' ? { ok: true, runId: 27 } :
    { ok: false, skipped: true, code: 'NO_TOPICS', summary: '没有符合条件的主题，未启动会话。' } });
});

test('快速切换工作区时舍弃迟到的报告，失败可重试，复审硬档审批前提示条件', async () => {
  let complete;
  let unavailable = true;
  await withChangePanel(async (sr, calls) => {
    const button = sr.querySelector('[data-proposal-id="11"]').querySelector('[data-evo-action="approve_private"]');
    button.click();
    await waitFor(() => sr.getElementById('evo-choice-dialog').open);
    assert.match(sr.getElementById('evo-choice-lines').textContent, /批准改写.*两个不同会话失守/);
    sr.getElementById('evo-choice-cancel').click();
    const pane = sr.getElementById('evo-panel-reports');
    sr.getElementById('evo-subtab-reports').click();
    await waitFor(() => complete);
    const picker = sr.getElementById('evo-workspace-select');
    picker.value = 'D:/demo';
    picker.dispatch('change');
    await waitFor(() => pane.textContent.includes('暂时无法读取报告'));
    unavailable = false;
    pane.querySelector('button').click();
    await waitFor(() => pane.textContent.includes('等待报告超时'));
    complete({ ok: true, reports: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(pane.textContent, /demo.*等待报告超时/);
    assert.equal(calls('decideProposal').length, 0);
  }, {
    'evolution.listInbox': () => ({ items: [{
      id: 11, title: '提高记忆档位', targetKind: 'rule_patch', workspaceHash: 'demo', status: 'pending',
      evidence: { source: 'evolve_report', sourceKind: 'review', runId: 1 }, draftPayload: { memoryId: 1, target: 'project' }
    }] }),
    'evolution.listReports': ({ workspaceHash }) => !workspaceHash ? new Promise(resolve => { complete = resolve; }) :
      unavailable ? { ok: false, error: '暂时无法读取报告' } : { ok: true, reports: [{
        runId: 2, kind: 'review', workspaceHash: 'demo', status: 'failed', model: 'gemini-4-neon-xhigh',
        summary: { reason: 'report_timeout', automatic: true, topicCount: 1 }
      }] }
  });
});

function reviewInbox() {
  const evidence = { source: 'evolve_report', sourceKind: 'review', runId: 19, sessions: ['demo-session'] };
  const memoryBefore = { id: 1, title: '原题', scope: 'project_private', body: '初始做法' };
  const changes = [
    ['expand_scope', {}],
    ['merge', { mergeIds: [5, 6] }],
    ['split', { parts: [{ title: '独立适用条件', guidance: '单独核对' }] }],
    ['retire', { action: 'forget', patch: {} }],
    ['verify', { patch: { reviewDueMs: Date.UTC(2030, 1, 3) } }],
    ['merge', { patch: { duplicateOf: { memoryId: 88 } } }],
    ['rewrite', {}], ['supersede', {}]
  ];
  return [
    { id: 11, targetKind: 'memory_global', workspaceHash: '', draftPayload: { guidance: '全局偏好' },
      evidence: { ...evidence, sourceKind: 'global' } },
    { id: 12, targetKind: 'memory_private', workspaceHash: 'demo', draftPayload: {}, evidence: {} },
    ...changes.map(([operation, extra], i) => ({
      id: 13 + i, targetKind: 'memory_update', workspaceHash: 'demo', memoryBefore,
      evidence: { ...evidence, expansionEventIds: [207] },
      draftPayload: { memoryId: 1, reason: '另一个项目也曾失守', action: 'update', operation, patch: { body: '新做法' }, ...extra }
    }))
  ].map(item => ({ ...item, status: 'pending', title: '提案 ' + item.id, createdMs: Date.now() }));
}

test('具名提案锁定落地范围，复审操作逐项确认，批量操作不包含复审', async () => {
  const inbox = reviewInbox();
  await withChangePanel(async (sr, calls) => {
    const card = id => sr.querySelector('[data-proposal-id="' + id + '"]');
    assert.equal(Boolean(card(11).querySelector('[data-evo-target-select]')), false);
    assert.ok(card(12).querySelector('[data-evo-target-select]'));
    for (const { id } of inbox.slice(2)) assert.equal(Boolean(card(id).querySelector('[data-evo-select]')), false);
    for (const [id, text] of [[13, /项目私有.*全局/], [14, /归档.*#5.*#6/], [15, /独立适用条件.*单独核对/],
      [16, /退役.*归档/], [17, /2030/], [18, /标注.*外部.*#88/], [19, /改写/], [20, /取代/]]) {
      assert.match(card(id).textContent, text);
    }
    card(13).querySelector('[data-evo-action="approve_private"]').click();
    await waitFor(() => sr.getElementById('evo-choice-dialog').open);
    assert.match(sr.getElementById('evo-choice-dialog').textContent, /扩大作用域.*另一个项目也曾失守/);
    assert.equal(calls('decideProposal').length, 0);
    sr.getElementById('evo-choice-cancel').click();
    card(15).querySelector('[data-evo-action="approve_private"]').click();
    await waitFor(() => sr.getElementById('evo-choice-dialog').open);
    assert.match(sr.getElementById('evo-choice-dialog').textContent, /整组/);
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => calls('decideProposal').length);
    assert.equal(calls('decideProposal')[0].proposalId, 15);
    await waitFor(() => sr.getElementById('evo-task-feedback').textContent.includes('证据已变化'));
    const picker = sr.getElementById('evo-workspace-select');
    picker.value = 'D:/demo';
    picker.dispatch('change');
    await waitFor(() => calls('listInbox').some(p => p.workspaceHash === 'demo'));
    const all = sr.getElementById('evo-batch-select-all');
    all.checked = true;
    all.dispatch('change');
    sr.getElementById('btn-evo-batch-approve').click();
    await waitFor(() => calls('decideProposal').length >= 3);
    const batch = calls('decideProposal').slice(1);
    assert.deepEqual(batch.map(p => p.proposalId), [11, 12]);
    assert.equal(batch[0].workspaceRoot, undefined);
    assert.equal(batch[0].targetKind, 'memory_global');
  }, {
    'evolution.listInbox': () => ({ items: inbox }),
    'evolution.decideProposal': p => p.proposalId === 15 ? { ok: false, error: '证据已变化' } : { ok: true }
  });
});

test('复审时间线标明组内记忆，撤销会提示整组还原，反向记录不可撤销', async () => {
  await withChangePanel(async (sr, calls) => {
    sr.getElementById('evo-subtab-memories').click();
    await waitFor(() => sr.querySelector('[data-memory-toggle="1"]'));
    sr.querySelector('[data-memory-toggle="1"]').click();
    await waitFor(() => sr.querySelector('[data-evo-undo-revision="41"]'));
    assert.equal(Boolean(sr.querySelector('[data-evo-undo-revision="42"]')), false);
    assert.match(sr.getElementById('evo-mc-detail-1').textContent, /合并.*#5/);
    sr.querySelector('[data-evo-undo-revision="41"]').click();
    assert.match(sr.getElementById('evo-choice-dialog').textContent, /整组.*#5/);
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => calls('rollbackRevision').length);
    assert.equal(calls('rollbackRevision')[0].revisionId, 41);
  }, {
    'evolution.getMemoryDetail': () => ({
      memory: { id: 1, title: '脚本', scope: 'project_private', sourceType: 'native', tier: 'T2', status: 'active' },
      revisions: ['review', 'review_rollback'].map((action, i) => ({
        id: 41 + i, action, actor: 'approval', ts: Date.now(), evidence: { operation: 'merge', group: [1, 5], runId: 19 }
      }))
    })
  });
});

test('旧共享提案不提供单项和批量批准入口，仍可查看差异及驳回', async () => {
  await withChangePanel(async sr => {
    const card = sr.querySelector('[data-proposal-id="11"]');
    assert.ok(!card.querySelector('[data-evo-action="approve_private"]'));
    assert.ok(!card.querySelector('[data-evo-action="approve_shared"]'));
    assert.ok(!sr.querySelector('[data-evo-select="11"]'));
    assert.ok(card.querySelector('[data-evo-action="reject"]'));
    assert.match(card.textContent, /缺少共享原件版本/);
    assert.ok(card.querySelector('[data-diff-field="body"]'));
  }, {
    'evolution.listInbox': () => ({ items: [{
      id: 11, status: 'pending', workspaceHash: 'demo', title: '旧修订', targetKind: 'memory_update',
      memoryBefore: { id: 12, title: '共享条目', scope: 'project_shared', body: '当前内容' },
      draftPayload: { action: 'update', memoryId: 12, reason: '更新', patch: { body: '建议内容' } }
    }] })
  });
});

test('审批面板只批量采纳普通项，逐项核对档位校准、当前值和单项撤销', async () => {
  await withChangePanel(async (sr, calls, session) => {
    const byId = id => sr.getElementById('evo-' + id);
    const approve = id => sr.querySelector('[data-proposal-id="' + id + '"]').querySelector('[data-evo-action="approve_private"]').click();
    for (const id of [11, 12, 13]) assert.ok(!sr.querySelector('[data-evo-select="' + id + '"]'), '不能批量审批 #' + id);
    byId('batch-select-all').checked = true;
    byId('batch-select-all').dispatch('change');
    assert.match(byId('batch-count').textContent, /已选 2 条/);
    sr.getElementById('btn-evo-batch-approve').click();
    await waitFor(() => !sr.querySelector('[data-proposal-id="14"]'));
    assert.deepEqual(calls('decideProposal').map(c => c.proposalId), [14, 15]);
    approve(12);
    await waitFor(() => byId('choice-dialog').open);
    const preview = byId('choice-dialog').textContent;
    for (const text of ['T2', 'T3', 'node -e', '1/125', '2/125', '1%', '零误拦', 'run_command', 'worker', '保存为脚本后执行']) {
      assert.ok(preview.includes(text), text);
    }
    byId('choice-ok').click();
    await waitFor(() => !sr.querySelector('[data-proposal-id="12"]'));
    assert.equal(calls('decideProposal').at(-1).approvalHash, 'guard-preview');
    assert.match(byId('task-feedback').textContent, /许可待同步/);
    approve(13);
    await waitFor(() => byId('choice-dialog').open);
    for (const text of ['本机', 'uiCraft.autoInjectEnabled', 'true', 'false']) assert.ok(byId('choice-dialog').textContent.includes(text));
    byId('choice-ok').click();
    await waitFor(() => sr.querySelector('[data-undo-calibration="23"]'));
    sr.querySelector('[data-undo-calibration="23"]').click();
    await waitFor(() => byId('choice-dialog').open);
    byId('choice-ok').click();
    await waitFor(() => !sr.querySelector('[data-undo-calibration="23"]'));
    assert.deepEqual(calls('undoCalibration'), [{ id: 23 }]);
    assert.ok(!session.rpcCalls.some(c => c.method === 'panel.saveSettings'));
  });
});

test('规则历史按稳定游标显示早期可撤销记录，补偿任务只能回退', async () => {
  const items = Array.from({ length: 27 }, (_, i) => ({
    seq: 27 - i, proposalId: 27 - i, target: 'global', status: i === 26 ? 'rollback_queued' : 'applied',
    path: 'global.md', outputPath: 'global.md', updatedMs: Date.now(), diff: '+规则', approvalHash: 'review'
  }));
  await withChangePanel(async (sr, calls) => {
    const button = label => Array.from(sr.querySelectorAll('button')).find(b => b.textContent === label);
    await waitFor(() => button('更早的记录'));
    button('更早的记录').click();
    await waitFor(() => sr.querySelector('[data-patch-undo="2"]'));
    assert.equal(calls('listRulePatches').at(-1).beforeSeq, 3);
    assert.equal(sr.querySelector('[data-patch-now="1"]').textContent, '立即回退规则');
    assert.ok(!sr.querySelector('[data-patch-cancel="1"]'));
    button('返回最新记录').click();
    await waitFor(() => sr.querySelector('[data-patch-undo="27"]'));
  }, {
    'evolution.listRulePatches': ({ beforeSeq, limit }) =>
      ({ items: items.filter(item => !beforeSeq || item.seq < beforeSeq).slice(0, limit) })
  });
});

test('规则审批先展示真实差异并二次确认项目，热缓存排队、立即生效、撤销和取消按实际结果反馈', async () => {
  await withChangePanel(async (sr, calls) => {
    const byId = id => sr.getElementById('evo-' + id);
    const approve = () => sr.querySelector('[data-proposal-id="11"]').querySelector('[data-evo-action="approve_private"]').click();
    const confirm = async () => {
      await waitFor(() => byId('choice-dialog').open);
      assert.match(byId('choice-dialog').textContent, /缓存/);
      byId('choice-ok').click();
      await waitFor(() => byId('confirm-dialog').open);
      assert.match(byId('confirm-path').textContent, /tiangong\.md/);
    };
    approve();
    await waitFor(() => byId('choice-dialog').open || calls('decideProposal').length);
    assert.equal(calls('decideProposal').length, 0, '必须预览后审批');
    assert.match(byId('choice-dialog').textContent, /@@ -1 \+1,2 @@\n 规范\n\+执行前检查/);
    await confirm();
    byId('confirm-cancel').click();
    await waitFor(() => !sr.querySelector('[data-proposal-id="11"]').querySelector('[data-evo-action="approve_private"]').disabled);
    assert.equal(calls('decideProposal').length, 0);
    approve();
    await confirm();
    byId('confirm-ok').click();
    await waitFor(() => sr.querySelector('[data-patch-now="11"]'));
    assert.equal(calls('decideProposal')[0].approvalHash, 'from-preview');
    assert.equal(calls('decideProposal')[0].workspaceRoot, 'D:/demo');
    assert.equal(calls('decideProposal')[0].confirmProject, true);
    assert.ok(!calls('decideProposal')[0].immediate);
    assert.match(byId('task-feedback').textContent, /排队/);
    sr.querySelector('[data-patch-now="11"]').click();
    await confirm();
    byId('confirm-ok').click();
    await waitFor(() => sr.querySelector('[data-patch-undo="11"]'));
    assert.equal(calls('applyRulePatchNow')[0].expectedStatus, 'queued');
    assert.equal(calls('applyRulePatchNow')[0].confirmProject, true);
    assert.equal(calls('applyRulePatchNow')[0].immediate, true);
    assert.equal(calls('applyRulePatchNow')[0].approvalHash, 'from-preview');
    sr.querySelector('[data-patch-undo="11"]').click();
    await confirm();
    byId('confirm-ok').click();
    await waitFor(() => sr.querySelector('[data-patch-cancel="11"]'));
    assert.equal(calls('undoRulePatch')[0].expectedStatus, 'applied');
    assert.equal(calls('undoRulePatch')[0].confirmProject, true);
    assert.equal(calls('undoRulePatch')[0].immediate, false);
    sr.querySelector('[data-patch-cancel="11"]').click();
    await waitFor(() => byId('choice-dialog').open);
    byId('choice-ok').click();
    await waitFor(() => calls('cancelRulePatch').length);
    assert.equal(calls('cancelRulePatch')[0].expectedStatus, 'undo_queued');
  });
});

test('审批面板拒绝过期预览和未达标的严格模式，写入冲突后不重试批准', async () => {
  let stale = true;
  await withChangePanel(async (sr, calls) => {
    const button = id => sr.querySelector('[data-proposal-id="' + id + '"]').querySelector('[data-evo-action="approve_private"]');
    const feedback = () => sr.getElementById('evo-task-feedback').textContent;
    button(11).click();
    await waitFor(() => feedback().includes('预览已失效') && !button(11).disabled);
    button(12).click();
    await waitFor(() => feedback().includes('零误拦') && !button(12).disabled);
    assert.equal(calls('decideProposal').length, 0);
    assert.equal(sr.getElementById('evo-choice-dialog').open, false);
    stale = false;
    button(11).click();
    await waitFor(() => sr.getElementById('evo-choice-dialog').open);
    const immediate = sr.getElementById('evo-choice-choice-1');
    immediate.checked = true;
    immediate.dispatch('change');
    sr.getElementById('evo-choice-ok').click();
    await waitFor(() => sr.getElementById('evo-confirm-dialog').open);
    assert.match(sr.getElementById('evo-confirm-message').textContent, /缓存/);
    sr.getElementById('evo-confirm-ok').click();
    await waitFor(() => feedback().includes('目标已变化') && !button(11).disabled);
    assert.equal(calls('decideProposal').length, 1);
    assert.equal(calls('decideProposal')[0].approvalHash, 'bound-version');
    assert.equal(calls('decideProposal')[0].immediate, true);
    assert.equal(calls('decideProposal')[0].confirmProject, true);
    assert.ok(calls('listRulePatches').length >= 2, '失败后要更新实际队列');
  }, {
    'evolution.previewChange': ({ proposalId }) => proposalId === 11 ? {
      ok: true, memoryId: 1, proposalId: stale ? 99 : proposalId, target: 'project', path: 'D:/demo/.agents/rules/tiangong.md',
      outputPath: 'D:/demo/.agents/rules/tiangong.md', approvalHash: 'bound-version', diff: '+新条款'
    } : {
      ok: true, memoryId: 1, proposalId, toTier: 'T3', approvalHash: 'invalid-guard',
      guard: { mode: 'deny', patterns: ['node -e :escaped_quote'] },
      calibration: { version: 1, total: 300, deny: false, warn: true, warnRisk: 1, denyRisk: 2 }
    },
    'evolution.decideProposal': () => { throw new Error('目标已变化，请重新预览'); }
  });
});

test('记忆台仅以提案请求 T3、T4 和降档，不能直接套用硬档或通用撤销规则', async () => {
  await withChangePanel(async (sr, calls) => {
    sr.getElementById('evo-subtab-memories').click();
    const detail = async id => {
      await waitFor(() => sr.querySelector('[data-memory-toggle="' + id + '"]'));
      sr.querySelector('[data-memory-toggle="' + id + '"]').click();
      await waitFor(() => sr.getElementById('evo-mc-tier-' + id));
      return sr.getElementById('evo-mc-detail-' + id);
    };
    const t4 = await detail(3);
    assert.ok(!t4.querySelector('[data-evo-undo-revision="33"]'), 'T4 应通过规则队列撤销');
    const t3 = await detail(2);
    assert.match(t3.textContent, /单次放行/);
    const select = (node, value) => { node.value = value; node.dispatch('change'); };
    const propose = async (id, target) => {
      sr.getElementById('evo-constraint-open-' + id).click();
      const field = name => sr.getElementById('evo-constraint-' + name + '-' + id);
      select(field('target'), target);
      if (target === 'T3') {
        await waitFor(() => field('mode') && field('pattern-0'));
        assert.equal(field('pattern-0').checked, false, '新守卫不预选无关模式');
        field('pattern-0').checked = true;
        field('pattern-1').checked = true;
        field('pattern-0').dispatch('change');
        await waitFor(() => field('mode').options.find(o => o.value === 'warn')?.disabled === false);
        select(field('mode'), 'deny');
        assert.equal(field('submit').disabled, true, '回放非零误拦不能提严格模式');
        field('pattern-0').checked = false;
        field('pattern-0').dispatch('change');
        await waitFor(() => field('mode').options.find(o => o.value === 'deny')?.disabled === false);
        select(field('mode'), 'deny');
      }
      field('text').value = '执行前核对';
      field('text').dispatch('input');
      const count = calls('proposeChange').length;
      assert.equal(field('submit').disabled, false);
      field('submit').click();
      await waitFor(() => calls('proposeChange').length > count);
      return calls('proposeChange').at(-1);
    };
    const down = await propose(2, 'T1');
    assert.equal(down.draftPayload.toTier, 'T1');
    assert.equal(down.draftPayload.guard, undefined);
    await detail(1);
    select(sr.getElementById('evo-mc-tier-1'), 'T3');
    assert.equal(calls('setMemoryTier').length, 0);
    const up = await propose(1, 'T3');
    assert.deepEqual(up.draftPayload.guard, { mode: 'deny', patterns: ['python :heredoc'] });
    const rule = await propose(1, 'T4');
    assert.equal(rule.targetKind, 'rule_patch');
    assert.equal(rule.draftPayload.target, 'project');
    assert.equal(rule.draftPayload.text, '执行前核对');
    assert.equal(calls('decideProposal').length, 0);
  });
});

async function withDivergedPanel(divergence, check) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-diverged-'));
  const now = Date.now();
  const legacyPath = 'C:/Users/someone/AppData/plugin_data/tiangong/db/evolution.db';
  try {
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.23.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.23.0' },
            catalog: { models: [], effortLabels: {}, researchSubagentModels: [] }
          };
        }
        if (method === 'migration.getStatus') {
          return {
            ok: true,
            evolutionDb: { status: 'remigrated', at: now, reason: 'home_db_missing' },
            product: null,
            relocation: {
              status: 'pending',
              bridgeStates: { pending: 1 }, reviewTickets: { pending: 2 },
              evolutionDb: { state: 'diverged', legacyPath, ...divergence }
            },
            repos: []
          };
        }
        if (method === 'external.getStatus') return { ok: true, sources: [] };
        if (method === 'external.listProjectRuleHints') return { ok: true, items: [] };
        if (method === 'rules.getStatus') {
          return { ok: true, rulesFilePath: 'C:/ag/AGENTS.md', rulesFileExists: true, globalPath: 'C:/tg/rules/global.md', globalExists: false, referenceLine: '@[天工常驻规则](~/.tiangong/rules/global.md)', connected: false, inlineOnly: false, pending: null, lastAction: null, cacheNote: '' };
        }
        return {};
      }
    });
    const sr = session.shadowRoot;
    try {
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-subtab-migration'));
      sr.getElementById('evo-subtab-migration').click();
      await waitFor(() => sr.getElementById('evo-panel-migration')?.querySelector('[data-mi-field="relocationDiverged"]'));
      const panelEl = sr.getElementById('evo-panel-migration');
      const status = panelEl.querySelector('[data-mi-field="relocation"]').textContent;
      assert.match(panelEl.querySelector('[data-mi-field="relocationRecords"]')?.textContent || '', /共享状态 1 项、审阅票据 2 项.*保留/);
      const note = panelEl.querySelector('[data-mi-field="relocationDiverged"]').textContent;
      assert.ok(note.includes(legacyPath), '提示旧库所在位置');
      assert.match(panelEl.querySelector('[data-mi-field="evolutionDb"]').textContent, /^已从旧库重新迁入天工目录/);
      check(status, note);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('迁移与导入：旧库里有迁移后新增的内容（diverged）时提示新增了什么、旧库在哪、怎么处理；重新迁移的库不显示为迁移失败', async () => {
  await withDivergedPanel({
    reason: 'legacy_recreated', tables: ['evolution_inbox', 'project_memories'], rows: { evolution_inbox: 2, project_memories: 1 }
  }, (status, note) => {
    assert.match(status, /待完成 · 旧库：旧库里有迁移后新增的内容，未归位，需要你处理/);
    assert.match(note, /旧版本进程又在原位置建了一个新库/);
    assert.match(note, /收件箱提案 2 条、记忆 1 条没有并入新库/);
    assert.match(note, /删除或移走这个文件/);
  });
});

test('W1R4-19 面板区分修改删除和新增记录，不将旧线索误报为已并入', async () => {
  await withDivergedPanel({
    reason: 'written_after_migration', changedTables: ['friction_signals', 'project_memories'], rows: { evolution_inbox: 2 }
  }, (status, note) => {
    assert.match(status, /修改或删除/);
    assert.match(note, /线索、记忆/);
    assert.match(note, /收件箱提案 2 条/);
    assert.match(note, /保留.*核对/);
    assert.doesNotMatch(note, /线索已并入|删除或移走/);
  });
});

test('W1R2-12 / W1R2-13 面板：规则文件是链接而目标写不了时写明链接目标与手工处理办法、不给接入与撤销；宿主里的技能目录是链接时标为用户自管、不给「备份后覆盖」', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-links-'));
  const linkTarget = 'C:/Users/someone/dotfiles/nowhere/AGENTS.md';
  try {
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.23.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.23.0' },
            catalog: { models: [], effortLabels: {}, researchSubagentModels: [] }
          };
        }
        if (method === 'migration.getStatus') return { ok: true, evolutionDb: null, product: null, relocation: null, repos: [] };
        if (method === 'external.getStatus') return { ok: true, sources: [] };
        if (method === 'external.listProjectRuleHints') return { ok: true, items: [] };
        if (method === 'rules.getStatus') {
          return {
            ok: true,
            rulesFilePath: 'C:/Users/someone/.gemini/config/AGENTS.md',
            rulesFileExists: false,
            rulesFileLink: { target: linkTarget, dangling: true },
            linkBlocked: { reason: 'dir_missing', message: `宿主用户级规则文件是指向 ${linkTarget} 的符号链接，目标所在的目录不存在；天工不替换这个链接，也不替你创建目录，未接入。请先建好该目录或改正链接后重试，也可以手工在目标文件末尾加入引用行` },
            globalPath: 'C:/tg/rules/global.md',
            globalExists: false,
            referenceLine: '@[天工常驻规则](~/.tiangong/rules/global.md)',
            connected: false,
            inlineOnly: false,
            pending: null,
            lastAction: null,
            cacheNote: ''
          };
        }
        if (method === 'skills.getStatus') {
          return {
            ok: true, libraryDir: 'C:/tg/skills', cacheNote: '',
            hosts: [
              { id: 'antigravity', label: 'Antigravity', enabled: true, available: true, probed: true, reason: '', root: 'C:/ag/skills' },
              { id: 'claude', label: 'Claude', enabled: false, available: false, probed: false, reason: 'not_probed', root: 'C:/c/skills' }
            ],
            skills: [
              { name: 'plan-run', description: '按计划执行', overlays: [], files: 0, origin: null, error: '', hostStates: { antigravity: { state: 'conflict_linked', message: 'Antigravity 里的「plan-run」是指向其他位置的链接（符号链接或目录联接），按用户自管处理：天工不写入、不删除、也不读取其中的文件；需要天工生成时请先把它换成普通目录或移走' }, claude: { state: 'disabled' } } },
              { name: 'weekly', description: '周报', overlays: [], files: 0, origin: null, error: '', hostStates: { antigravity: { state: 'conflict_modified', message: '被改过' }, claude: { state: 'disabled' } } }
            ],
            adoptable: [], pendingRemovals: [], pending: {}, lastSync: null
          };
        }
        return {};
      }
    });
    const sr = session.shadowRoot;
    try {
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-subtab-migration'));
      sr.getElementById('evo-subtab-migration').click();
      await waitFor(() => sr.getElementById('evo-mi-rules-link'));
      const panelEl = sr.getElementById('evo-panel-migration');
      assert.match(sr.getElementById('evo-mi-rules-link').textContent, /目标所在的目录不存在/);
      assert.match(sr.getElementById('evo-mi-rules-link').textContent, /手工/);
      assert.ok(panelEl.querySelector('[data-mi-field="rulesLinkTarget"]').textContent.includes(linkTarget), '写明链接目标');
      assert.equal(sr.getElementById('btn-evo-rules-connect'), null, '目标写不了时不给接入');
      assert.equal(sr.getElementById('btn-evo-rules-disconnect'), null, '也不给撤销');

      sr.getElementById('evo-subtab-skills').click();
      await waitFor(() => sr.getElementById('evo-panel-skills').querySelector('[data-skill-name="plan-run"]'));
      const skillsEl = sr.getElementById('evo-panel-skills');
      assert.ok(skillsEl.querySelector('[data-skill-host-state="antigravity:conflict_linked"]'));
      assert.equal(skillsEl.querySelector('[data-skill-force="antigravity:plan-run"]'), null, '链接按用户自管处理，不给「备份后覆盖」');
      assert.match(skillsEl.querySelector('[data-skill-linked-note="antigravity:plan-run"]').textContent, /按用户自管处理/);
      assert.ok(skillsEl.querySelector('[data-skill-force="antigravity:weekly"]'), '普通冲突仍可备份后覆盖');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('迁移与导入、技能库：config.json 读不出时提示原因与备份位置并禁用开关；仓库迁移的跳过原因与「当前没有被忽略」的文件如实列出', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-cfg-repo-'));
  const now = Date.now();
  const configError = { code: 'CONFIG_UNREADABLE', message: '天工配置文件 config.json 不是合法的 JSON，天工不会改写它', backupPath: 'C:/Users/someone/.tiangong/backups/x/config.json' };
  try {
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.23.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.23.0' },
            catalog: { models: [], effortLabels: {}, researchSubagentModels: [] }
          };
        }
        if (method === 'migration.getStatus') {
          return {
            ok: true,
            evolutionDb: null,
            product: null,
            relocation: null,
            config: { ok: false, code: 'CONFIG_UNREADABLE', reason: 'parse_error', path: 'C:/Users/someone/.tiangong/config.json', message: configError.message, backupPath: configError.backupPath },
            repos: [
              { workspaceHash: 'hash-link', workspaceName: 'repo-link', state: 'skipped', moved: [], conflicts: [], skipped: [{ from: '.claude', to: '.tiangong', reason: 'claude_dir_link' }], excluded: [], needsCommit: false, at: now },
              { workspaceHash: 'hash-ignored', workspaceName: 'repo-ignored', state: 'partial', moved: [], conflicts: [], skipped: [{ from: '.claude/execution-board.md', to: '.tiangong/execution-board.md', reason: 'target_ignored' }], excluded: [], needsCommit: false, at: now },
              { workspaceHash: 'hash-negate', workspaceName: 'repo-negate', state: 'partial', moved: [], conflicts: [], skipped: [{ from: '.claude/execution-board.md', to: '.tiangong/execution-board.md', reason: 'error', code: 'EXCLUDE_INEFFECTIVE' }], excluded: [], excludePending: ['.tiangong/execution-board.md'], excludeError: 'EXCLUDE_INEFFECTIVE', needsCommit: false, at: now },
              { workspaceHash: 'hash-excl', workspaceName: 'repo-excl', state: 'partial', moved: [{ from: '.claude/execution-board.md', to: '.tiangong/execution-board.md', gitTracked: false }], conflicts: [], skipped: [], excluded: [], excludePending: ['.tiangong/execution-board.md'], excludeError: 'EXCLUDE_NOT_UTF8', needsCommit: false, at: now - 1 },
              { workspaceHash: 'hash-done', workspaceName: 'repo-done', state: 'migrated', moved: [{ from: '.claude/design-system.md', to: '.tiangong/design-system.md', gitTracked: true }], conflicts: [], skipped: [], excluded: [], needsCommit: false, at: now - 2 }
            ]
          };
        }
        if (method === 'external.getStatus') {
          return { ok: true, sources: [{ id: 'claude', label: 'Claude', enabled: false, available: true, configDir: 'C:/c', hasProjectMemories: true, lastSyncAt: 0, lastSyncOkAt: 0, counts: { imported: 2, skipped: 0, unlinked: 0, deleted: 0, converted: 0 }, skipped: [], deleted: [], unlinked: [], projects: [], readFailure: null, detection: { projects: 1, memoryFiles: 2 }, configError }] };
        }
        if (method === 'external.listProjectRuleHints') return { ok: true, items: [] };
        if (method === 'rules.getStatus') {
          return { ok: true, rulesFilePath: 'C:/ag/AGENTS.md', rulesFileExists: true, globalPath: 'C:/tg/rules/global.md', globalExists: false, referenceLine: '@[天工常驻规则](~/.tiangong/rules/global.md)', connected: false, inlineOnly: false, pending: null, lastAction: null, cacheNote: '' };
        }
        if (method === 'skills.getStatus') {
          return {
            ok: true, libraryDir: 'C:/tg/skills', cacheNote: '',
            hosts: [
              { id: 'antigravity', label: 'Antigravity', enabled: false, available: false, probed: false, reason: 'config_unreadable', root: 'C:/ag/skills' },
              { id: 'claude', label: 'Claude', enabled: false, available: false, probed: false, reason: 'config_unreadable', root: 'C:/c/skills' }
            ],
            skills: [{ name: 'plan-run', description: '按计划执行', overlays: [], files: 0, origin: null, error: '', hostStates: { antigravity: { state: 'unknown' }, claude: { state: 'unknown' } } }],
            adoptable: [], pendingRemovals: [], pending: {}, lastSync: null, configError
          };
        }
        return {};
      }
    });
    const sr = session.shadowRoot;
    try {
      session.panel.selectTab('evolution');
      await waitFor(() => sr.getElementById('evo-subtab-migration'));
      sr.getElementById('evo-subtab-migration').click();
      await waitFor(() => sr.getElementById('evo-mi-config'));
      const panelEl = sr.getElementById('evo-panel-migration');
      const cfgNote = panelEl.querySelector('[data-mi-field="configError"]').textContent;
      assert.match(cfgNote, /不是合法的 JSON/);
      assert.match(cfgNote, /天工不会改写这个文件/);
      assert.equal(panelEl.querySelector('[data-mi-field="configBackup"]').textContent, configError.backupPath);
      assert.equal(sr.getElementById('evo-mi-source-claude').disabled, true, '配置读不出时导入开关不可切换');
      assert.ok(panelEl.querySelector('[data-mi-field="sourceConfigError"]'));

      // 仓库迁移：.claude 是链接时整体跳过的原因；写不进排除时如实列出当前没有被忽略的文件；都给「知道了」
      const linkList = panelEl.querySelector('[data-mi-repo-skipped="hash-link"]').textContent;
      assert.match(linkList, /\.claude 是指向其他位置的链接/);
      assert.match(linkList, /没有移动其中的文件/);
      const linkRow = panelEl.querySelector('[data-repo-hash="hash-link"]');
      assert.match(linkRow.textContent, /1 项跳过/);
      assert.ok(linkRow.querySelectorAll('button').some((b) => b.textContent === '知道了'));
      const pending = panelEl.querySelector('[data-mi-repo-exclude-pending="hash-negate"]').textContent;
      assert.match(pending, /反向规则/);
      assert.match(pending, /保留原文件/);
      assert.doesNotMatch(pending, /写入 .*失败|移到 .*后/);
      assert.doesNotMatch(panelEl.querySelector('[data-mi-repo-skipped="hash-negate"]').textContent, /没有权限/);
      const hidden = panelEl.querySelector('[data-mi-repo-skipped="hash-ignored"]').textContent;
      assert.match(hidden, /目标.*忽略/);
      assert.match(hidden, /保留原文件/);
      const exclNote = panelEl.querySelector('[data-mi-repo-exclude-pending="hash-excl"]').textContent;
      assert.match(exclNote, /当前没有被忽略/);
      assert.match(exclNote, /排除文件不是 UTF-8/);
      assert.match(exclNote, /手工/);
      assert.match(exclNote, /\.tiangong\/execution-board\.md/);
      assert.ok(panelEl.querySelector('[data-repo-hash="hash-excl"]').querySelectorAll('button').some((b) => b.textContent === '知道了'));
      // 遗留项已解决的仓库：不再提示冲突，也没有「知道了」
      const doneRow = panelEl.querySelector('[data-repo-hash="hash-done"]');
      assert.doesNotMatch(doneRow.textContent, /冲突/);
      assert.equal(doneRow.querySelectorAll('button').length, 0);

      // 技能库：配置读不出时提示并禁用宿主开关与立即生成
      sr.getElementById('evo-subtab-skills').click();
      await waitFor(() => sr.getElementById('evo-sk-config-error'));
      assert.match(sr.getElementById('evo-sk-config-error').textContent, /开关状态未知/);
      assert.equal(sr.getElementById('evo-sk-host-antigravity').disabled, true);
      assert.equal(sr.getElementById('evo-sk-host-claude').disabled, true);
      assert.equal(sr.getElementById('btn-evo-skills-generate').disabled, true);
      assert.ok(sr.getElementById('evo-panel-skills').querySelector('[data-skill-host-state="claude:unknown"]'));
      assert.equal(sr.getElementById('evo-panel-skills').querySelector('[data-skill-scan]'), null, '配置读不出时不给扫描入口');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
