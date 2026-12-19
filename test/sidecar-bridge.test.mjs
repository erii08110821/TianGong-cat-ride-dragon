import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { appendEvent } from '../src/core/events.mjs';
import { FORK_ORIGIN } from '../src/core/fork-meta.mjs';
import {
  acquireExclusiveLock,
  getEvolutionDbPath,
  getEvolutionSummary,
  getMemoryIndexPath,
  getPendingOffsetPath,
  openEvolutionDb,
  listProjectMemories,
  readMemoryIndex,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { getRepoMemorySyncStatePath } from '../src/core/repo-memory-sync.mjs';
import { encodeClaudeProjectPath } from '../src/core/claude-source.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { readRoutingStats, recordLightweightRoute } from '../src/core/routing-stats.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { requestSidecar } from '../src/core/sidecar-client.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { buildInjectionScript, createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { httpHubOrigin, httpHubProbe, matchesLocalService } from '../src/sidecar/hub-origin.mjs';
import { createControlServer } from '../src/sidecar/control-server.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createMockCdpServer({ onCdpCommand, makeTargets } = {}) {
  const receivedCommands = [];
  const commandTargets = [];
  const sockets = new Set();
  let wsPort = 0;

  const httpServer = createServer((req, res) => {
    if (req.url === '/json/list') {
      const payload = JSON.stringify(makeTargets ? makeTargets(wsPort) : [
        {
          id: 'target-devtools',
          type: 'page',
          title: 'DevTools',
          url: 'devtools://devtools/bundled/inspector.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-devtools`
        },
        {
          id: 'target-vite',
          type: 'page',
          title: 'Vite App',
          url: 'http://localhost:5173/',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-vite`
        },
        {
          id: 'target-http-fake',
          type: 'page',
          title: 'Antigravity Preview',
          url: 'http://127.0.0.1:3000/c/fake',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-http-fake`
        },
        {
          id: 'target-hub',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:41234/c/conv-demo',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-hub`
        }
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  function sendJsonToSocket(socket, obj) {
    if (socket.destroyed) return;
    socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  httpServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(String(key) + WS_MAGIC_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);

    let buffer = Buffer.alloc(0);
    const fragments = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = Boolean(b0 & 0x80);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < offset + 2) return;
          payloadLen = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (buffer.length < offset + 8) return;
          payloadLen = Number(buffer.readBigUInt64BE(offset));
          offset += 8;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        let maskKey = null;
        if (masked) {
          maskKey = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        buffer = buffer.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i % 4];
          }
        }

        if (opcode === 0x8) {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          fragments.push(payload);
          if (!fin) continue;
          const text = Buffer.concat(fragments).toString('utf8');
          fragments.length = 0;

          let msg;
          try {
            msg = JSON.parse(text);
          } catch {
            continue;
          }
          receivedCommands.push(msg);
          commandTargets.push({ targetPath: req.url || '', ...msg });
          const customResult = typeof onCdpCommand === 'function' ? onCdpCommand(msg, socket, req.url) : undefined;
          let result = customResult;
          if (result === undefined) {
            if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
              result = { identifier: 'tg-script-1' };
            } else if (msg.method === 'Runtime.evaluate' && msg.params?.returnByValue) {
              result = { result: { type: 'boolean', value: true } };
            } else {
              result = {};
            }
          }
          sendJsonToSocket(socket, { id: msg.id, result });
        }
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
  });

  return {
    receivedCommands,
    commandTargets,
    async start() {
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      wsPort = httpServer.address().port;
      return wsPort;
    },
    emitBindingCall(name, payloadObj) {
      const eventMsg = {
        method: 'Runtime.bindingCalled',
        params: {
          name,
          payload: typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj)
        }
      };
      for (const s of sockets) {
        sendJsonToSocket(s, eventMsg);
      }
    },
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      sockets.clear();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
  };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function createMinimalMockDom({ pathname = '/c/conv-42', title = 'Antigravity', workspaceUri = 'file:///D:/Demo%20Workspace', sshRemote = null } = {}) {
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
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.open = false;
      this.scrollHeight = 100;
      this.scrollTop = 100;
      this.clientHeight = 100;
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
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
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
    }
    close() {
      this.open = false;
      for (const fn of this.listeners.get('close') || []) fn({ target: this });
    }
    focus() {}
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, right: 240, bottom: 32, width: 240, height: 32 };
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
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode || null;
      }
      return null;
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
      return child;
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
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      const s = sel.trim();
      if (s.startsWith('#')) {
        return this.getAttribute('id') === s.slice(1);
      }
      if (/^\.[a-zA-Z0-9_-]+$/.test(s)) {
        return this.classList.contains(s.slice(1));
      }
      const tagMatch = s.match(/^([a-zA-Z0-9_-]*)/);
      const tag = tagMatch ? tagMatch[1] : '';
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      const rest = s.slice(tag.length);
      if (!rest) return Boolean(tag);
      const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
      let matchedAny = false;
      let consumed = '';
      let m;
      while ((m = attrRegex.exec(rest)) !== null) {
        matchedAny = true;
        consumed += m[0];
        const [, attr, val] = m;
        if (val === undefined) {
          if (!this.hasAttribute(attr)) return false;
        } else if (this.getAttribute(attr) !== val) {
          return false;
        }
      }
      return matchedAny && consumed === rest;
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
  const otherNavLink = new MockNode('a');
  otherNavLink.setAttribute('href', '/c/conv-other');
  otherNavLink.textContent = '其他会话';
  sidebarNav.appendChild(customizationsLink);
  sidebarNav.appendChild(otherNavLink);
  rootEl.appendChild(sidebarNav);

  const titlebarActions = new MockNode('div');
  titlebarActions.setAttribute('data-testid', 'titlebar-actions');
  const titlebarMoreActions = new MockNode('button');
  titlebarMoreActions.setAttribute('data-testid', 'titlebar-more-actions');
  titlebarMoreActions.textContent = '更多';
  titlebarActions.appendChild(titlebarMoreActions);
  rootEl.appendChild(titlebarActions);

  const overviewPanel = new MockNode('div');
  overviewPanel.setAttribute('data-testid', 'overview-panel');
  const otherPluginSection = new MockNode('section');
  otherPluginSection.setAttribute('data-existing-sibling', 'keep-me');
  otherPluginSection.textContent = '其他区块';
  overviewPanel.appendChild(otherPluginSection);
  rootEl.appendChild(overviewPanel);
  body.appendChild(rootEl);

  const convId = pathname.replace(/^\/c\//, '');
  const mockStore = {
    getState() {
      return {
        trajectorySummaries: {
          summaries: {
            [convId]: {
              trajectoryMetadata: {
                workspaces: workspaceUri ? [{ workspaceFolderAbsoluteUri: workspaceUri }] : []
              }
            }
          }
        }
      };
    }
  };
  rootEl.__reactFiber$test = {
    memoizedProps: { store: mockStore },
    child: null,
    sibling: null,
    return: null
  };

  const storage = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const origPushState = () => 'orig-push';
  const origReplaceState = () => 'orig-replace';

  const documentObj = {
    title,
    hidden: false,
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
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    }
  };

  const historyObj = {
    pushState: origPushState,
    replaceState: origReplaceState
  };

  const windowObj = {
    innerHeight: 800,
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
    windowObj,
    historyObj,
    origPushState,
    origReplaceState,
    rootEl,
    sidebarNav,
    customizationsLink,
    otherNavLink,
    titlebarActions,
    titlebarMoreActions,
    overviewPanel,
    otherPluginSection,
    head,
    body,
    storage,
    winListeners,
    docListeners,
    locationObj: { pathname },
    localStorageObj: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    MutationObserver: MockMutationObserver,
    observers,
    triggerMutations: (records) => {
      for (const obs of observers) {
        if (!obs.disconnected) obs.cb(records);
      }
    },
    sshRemote
  };
}

test('control-server: Bearer Token 常量时间 fail-closed 鉴权、请求体上限与 URL/配置安全打开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-ctrl-auth-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-ws-'));
  const openedUrls = [];
  const openedFiles = [];
  let stopCalled = false;
  let busy = true;

  const mockSupervisor = {
    listAllRunning: () => (busy ? [{ name: 'web', status: 'running' }] : []),
    hasRunningServers: () => busy,
    listWorkspace: async () => ({ workspaceRoot: wsDir, workspaceKey: 'k1', servers: [], detected: [], otherRunning: [] }),
    stopServer: async () => ({ stopped: false, server: null })
  };

  const token = randomBytes(24).toString('hex');
  const ctrl = createControlServer({
    token,
    version: '0.5.0-test',
    dataDir: dir,
    supervisor: mockSupervisor,
    openUrlFn: async (u) => { openedUrls.push(u); },
    openFileFn: async (p) => { openedFiles.push(p); },
    onRequestStop: async () => { stopCalled = true; },
    onReloadSettings: async () => true
  });

  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;

  try {
    // 1. 鉴权 fail-closed 校验
    for (const badAuth of [undefined, '', 'Bearer', 'Bearer ', 'Bearer wrong', `Bearer ${'0'.repeat(48)}`, `Basic ${token}`]) {
      const headers = badAuth === undefined ? {} : { Authorization: badAuth };
      const res = await fetch(`${baseUrl}/health`, { headers });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.code, 'UNAUTHORIZED');
    }

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    // 2. 合法 /health
    const healthRes = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.id, 'tiangong-bridge');
    assert.equal(health.version, '0.5.0-test');
    assert.equal(health.pid, process.pid);
    assert.equal(health.runningCount, 1);
    assert.equal(health.settingsEnabled, true);
    assert.equal(typeof health.cdp.connected, 'boolean');

    // 3. 请求体 > 512KB 拦截
    const bigPayload = JSON.stringify({ pad: 'a'.repeat(530 * 1024) });
    const bigRes = await fetch(`${baseUrl}/servers/all`, {
      method: 'POST',
      headers: authHeaders,
      body: bigPayload
    });
    assert.equal(bigRes.status, 413);
    const bigBody = await bigRes.json();
    assert.equal(bigBody.code, 'PAYLOAD_TOO_LARGE');

    // 4. /servers/open-url 严防非法协议/外域/凭据/控制字符
    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://example.com:8080',
      'http://user:pass@localhost:3000',
      'http://localhost:3000\ncalc',
      ''
    ]) {
      const r = await fetch(`${baseUrl}/servers/open-url`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: badUrl })
      });
      assert.equal(r.status, 400, `应拦截非法 URL: ${badUrl}`);
      const j = await r.json();
      assert.equal(j.code, 'INVALID_URL');
    }

    for (const goodUrl of ['http://localhost:5173', 'https://127.0.0.1:8443/app', 'http://[::1]:3000']) {
      const r = await fetch(`${baseUrl}/servers/open-url`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: goodUrl })
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.opened, true);
      assert.equal(j.url, goodUrl);
    }
    assert.deepEqual(openedUrls, ['http://localhost:5173', 'https://127.0.0.1:8443/app', 'http://[::1]:3000']);

    // 5. /servers/open-config 自动初始化空 launch.json 并调用安全打开器
    const openCfgRes = await fetch(`${baseUrl}/servers/open-config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceRoot: wsDir, source: 'launch.json' })
    });
    assert.equal(openCfgRes.status, 200);
    const openCfgBody = await openCfgRes.json();
    assert.equal(openCfgBody.opened, true);
    assert.equal(existsSync(openCfgBody.path), true);
    assert.deepEqual(JSON.parse(readFileSync(openCfgBody.path, 'utf8')), {
      version: '0.0.1',
      configurations: []
    });
    assert.equal(openedFiles.length, 1);

    // 6. /runtime/stop?onlyIfIdle=1 忙碌避让与空闲停机
    const busyStopRes = await fetch(`${baseUrl}/runtime/stop?onlyIfIdle=1`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(busyStopRes.status, 200);
    const busyStop = await busyStopRes.json();
    assert.equal(busyStop.ok, true);
    assert.equal(busyStop.skipped, 'busy');
    assert.equal(busyStop.runningCount, 1);
    assert.equal(stopCalled, false);

    busy = false;
    const idleStopRes = await fetch(`${baseUrl}/runtime/stop?onlyIfIdle=1`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(idleStopRes.status, 200);
    const idleStop = await idleStopRes.json();
    assert.equal(idleStop.ok, true);
    assert.equal(idleStop.stopping, true);
    await waitFor(() => stopCalled);
  } finally {
    await ctrl.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('control-server: 联合真实 supervisor 验证配置增删、404/409 状态码、真实进程启停与日志接口', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sup-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sup-ws-'));
  const miniScript = join(wsDir, 'mini-srv.mjs');
  writeFileSync(
    miniScript,
    [
      "import { createServer } from 'node:http';",
      "const port = Number(process.env.PORT || process.argv[2] || 0);",
      "const s = createServer((req, res) => { res.end('ok'); });",
      "s.listen(port, '127.0.0.1', () => {",
      "  const p = s.address().port;",
      "  console.log(`Ready at http://localhost:${p}`);",
      '});'
    ].join('\n'),
    'utf8'
  );

  // 预先占用一个端口测试 409 PORT_IN_USE
  const blocker = createNetServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  const supervisor = createServerSupervisor({ dataDir, graceMs: 1000 });
  const token = randomBytes(24).toString('hex');
  const ctrl = createControlServer({
    token,
    dataDir,
    supervisor,
    cdpActions: {
      configureLaunchers: () => ({ updated: [], patchedCount: 0 }),
      restoreLaunchers: () => ({ restored: [] }),
      manualLaunchCommand: () => '"Antigravity.exe" --remote-debugging-port=0'
    }
  });
  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    // 1. 404 SERVER_NOT_FOUND
    const notFoundRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'missing-srv' })
    });
    assert.equal(notFoundRes.status, 404);
    assert.equal((await notFoundRes.json()).code, 'SERVER_NOT_FOUND');

    // 2. 配置占用端口且 autoPort: false → 409 PORT_IN_USE
    const cfgBlocked = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceRoot: wsDir,
        action: 'upsert',
        target: 'launch.json',
        config: {
          name: 'blocked',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['mini-srv.mjs'],
          port: blockedPort,
          autoPort: false
        }
      })
    });
    assert.equal(cfgBlocked.status, 200);
    const conflictRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'blocked' })
    });
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).code, 'PORT_IN_USE');

    // 3. 配置并启动真实服务 + 查日志 + 清空日志 + 停止 + 删除
    const cfgOk = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceRoot: wsDir,
        action: 'upsert',
        target: 'launch.json',
        config: {
          name: 'web',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['mini-srv.mjs', '0'],
          autoPort: true
        }
      })
    });
    assert.equal(cfgOk.status, 200);

    const startRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web', waitForReady: true, timeoutSec: 10 })
    });
    assert.equal(startRes.status, 200);
    const startedData = await startRes.json();
    assert.equal(startedData.ready, true);
    assert.equal(startedData.server.status, 'running');
    assert.match(startedData.url, /^http:\/\/localhost:\d+$/);

    const allRes = await fetch(`${baseUrl}/servers/all`, { method: 'POST', headers, body: '{}' });
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.equal(allData.running.some((s) => s.name === 'web' && s.status === 'running'), true);

    const logsRes = await fetch(`${baseUrl}/servers/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web', tail: 20 })
    });
    assert.equal(logsRes.status, 200);
    const logsData = await logsRes.json();
    assert.ok(logsData.lines.some((l) => l.text.includes('Ready at http://localhost:')));

    const clrRes = await fetch(`${baseUrl}/servers/clear-logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web' })
    });
    assert.equal(clrRes.status, 200);
    assert.equal((await clrRes.json()).cleared, true);

    const cdpCmdRes = await fetch(`${baseUrl}/cdp/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'getManualCommand' })
    });
    assert.equal(cdpCmdRes.status, 200);
    const cdpCmd = await cdpCmdRes.json();
    assert.equal(cdpCmd.ok, true);
    assert.match(cdpCmd.command, /--remote-debugging-port=0/);

    // 删除运行中的配置时自动先停止再删除
    const delRes = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, action: 'delete', name: 'web' })
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.saved, true);
    assert.equal(delBody.deleted, true);
    assert.equal(supervisor.hasRunningServers(), false);
  } finally {
    await supervisor.stopAll();
    await ctrl.close();
    await new Promise((resolve) => blocker.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('control-server: openConfig 拦截指向工作区外部的符号链接，且 relaunchWithCdp 失败返回中文 error 与 manualCommand', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-ws-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-out-'));
  const openedFiles = [];
  const token = randomBytes(24).toString('hex');

  symlinkSync(outsideDir, join(wsDir, '.tiangong'), process.platform === 'win32' ? 'junction' : 'dir');

  const ctrl = createControlServer({
    token,
    dataDir,
    supervisor: {
      listAllRunning: () => [],
      hasRunningServers: () => false
    },
    openFileFn: async (p) => { openedFiles.push(p); },
    cdpActions: {
      configureLaunchers: () => ({ updated: [], patchedCount: 0 }),
      restoreLaunchers: () => ({ restored: [] }),
      manualLaunchCommand: () => '"Antigravity.exe" --remote-debugging-port=0',
      scheduleRelaunchWithDebugPort: async () => ({
        scheduled: true,
        target: 'Antigravity.exe',
        launchMethod: 'shortcut',
        reason: 'scheduled'
      }),
      verifyRelaunchStarted: async () => ({
        ok: false,
        blocked: true,
        reason: 'ack-timeout-blocked-24h'
      })
    }
  });
  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    const openRes = await fetch(`${baseUrl}/servers/open-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, source: 'launch.json' })
    });
    assert.equal(openRes.status, 400);
    const openBody = await openRes.json();
    assert.equal(openBody.code, 'INVALID_PATH');
    assert.equal(existsSync(join(outsideDir, 'launch.json')), false);
    assert.equal(openedFiles.length, 0);

    const relaunchRes = await fetch(`${baseUrl}/cdp/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'relaunchWithCdp' })
    });
    assert.equal(relaunchRes.status, 200);
    const relaunchBody = await relaunchRes.json();
    assert.equal(relaunchBody.ok, false);
    assert.equal(relaunchBody.scheduled, true);
    assert.equal(relaunchBody.verified?.blocked, true);
    assert.equal(typeof relaunchBody.error, 'string');
    assert.ok(relaunchBody.error.length > 0, 'relaunchWithCdp 失败时应返回非空中文 error');
    assert.match(relaunchBody.manualCommand, /--remote-debugging-port=0/);
  } finally {
    await ctrl.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('v2.40 本机 Hub 来源必须和宿主端口、桌面主窗口、侧栏同时匹配', () => {
  const origin = 'http://127.0.0.1:43210';
  const page = { type: 'page', url: origin + '/c/test', webSocketDebuggerUrl: 'ws://127.0.0.1:43111/devtools/page/demo' };
  for (const pathname of ['/', '/c/demo', '/forked/original/copy', '/customizations', '/view/sample', '/tiangong']) {
    assert.equal(httpHubOrigin({ ...page, url: origin + pathname }, 43111), origin);
  }
  for (const href of ['http://localhost.example.invalid:43210/', 'https://127.0.0.1:43210/', 'http://u@127.0.0.1:43210/', origin + '/preview']) {
    assert.equal(httpHubOrigin({ ...page, url: href }, 43111), '');
  }
  assert.equal(httpHubOrigin(page, 43112), '');
  assert.equal(matchesLocalService(origin, 'localhost:43210'), true);
  assert.equal(matchesLocalService(origin, 'http://127.0.0.1:43210'), true);
  assert.equal(matchesLocalService('http://[::1]:43210', '[::1]:43210'), true);
  for (const addr of ['', 'bad', 'example.invalid:43210', 'localhost:43211', 'https://localhost:43210', 'user@localhost:43210', 'localhost:43210/path', '[::1]:43210']) {
    assert.equal(matchesLocalService(origin, addr), false);
  }
  const env = { electronNative: {}, nativeStorage: {}, agent: {}, location: new URL(page.url), document: { querySelector: () => ({}) } };
  assert.equal(vm.runInNewContext(httpHubProbe(origin), { ...env, top: {} }), false);
  assert.equal(vm.runInNewContext('globalThis.top = globalThis; ' + httpHubProbe('http://localhost:12345'), env), false);
});

test('v2.40 只给宿主声明的 HTTP 主窗口挂载天工，拒绝普通网页、嵌入窗口和跨来源导航', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-http-hub-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const origin = 'http://127.0.0.1:43210';
  const url = origin + '/c/session-demo';
  let currentUrl = url;
  let currentSocket;
  let context = 12;
  let ready = false;
  let seenPreview = false;
  const event = (socket, method, params) => socket.write(encodeWsFrame(1, JSON.stringify({ method, params })));
  const cdp = createMockCdpServer({
    makeTargets(port) {
      if (currentUrl.includes(':5173/')) seenPreview = true;
      const page = (id, href, type = 'page') => ({
        id, type, title: '项目 / 示例', url: href, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`
      });
      return [
        page('hub', currentUrl),
        page('ordinary', 'http://127.0.0.1:5173/c/preview'),
        page('remote', 'http://example.invalid:43210/c/fake'),
        page('credentials', 'http://user@127.0.0.1:43210/c/fake'),
        page('embedded', url, 'iframe'),
        page('unverified', url),
        page('switched', url),
        page('preview', url),
        page('failed', url),
        { ...page('redirect', url), webSocketDebuggerUrl: 'ws://example.invalid/devtools/page/fake' }
      ];
    },
    onCdpCommand(msg, socket, path) {
      const id = path.split('/').pop();
      const where = id === 'switched' ? 'http://localhost:5173/' : id === 'preview' ? origin + '/preview' : url;
      if (id === 'hub') currentSocket = socket;
      if (msg.method === 'Runtime.enable') {
        for (const [frameId, key] of [['child', 7], ['main', context]]) {
          event(socket, 'Runtime.executionContextCreated', { context: {
            id: key, origin, auxData: { frameId, isDefault: true }
          } });
        }
      }
      if (msg.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: where } } };
      if (msg.method === 'Runtime.evaluate' && msg.params.returnByValue) {
        const env = {
          location: new URL(where), document: { title: '项目 / 示例', querySelector: () => ready ? {} : null },
          navigator: { userAgent: 'Antigravity/2.40' }
        };
        if (id !== 'unverified') Object.assign(env, { electronNative: {}, nativeStorage: {}, agent: {}, extensions: {} });
        const value = vm.runInNewContext('globalThis.top = globalThis; ' + msg.params.expression, env);
        return { result: { type: typeof value, value } };
      }
      if (msg.method === 'Runtime.evaluate' && id === 'failed') return { exceptionDetails: { text: '启动失败' } };
    }
  });
  const port = await cdp.start();
  writeFileSync(portFile, String(port) + '\n');
  let bridge;
  t.after(async () => {
    await bridge?.stop();
    await cdp.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  bridge = createCdpBridge({
    dataDir, portFile, supervisor: createServerSupervisor({ dataDir }), env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:43210' },
    pollIntervalMs: 120, cdpTimeoutMs: 1000,
    recordDebugPortReadyFn: () => {}, maybeActivateCdpFn: async () => ({ action: 'skipped' })
  });
  const commandsFor = (id, method) => cdp.commandTargets.filter(m => m.targetPath.endsWith('/' + id) && m.method === method);
  bridge.start();
  await waitFor(() => bridge.getStatus().connected);
  await waitFor(() => commandsFor('hub', 'Runtime.evaluate').length > 0, 2000);
  assert.equal(commandsFor('hub', 'Runtime.addBinding').length, 0, '导航尚未就绪不能挂载');
  ready = true;
  await waitFor(() => bridge.getStatus().attachedWindows === 1);
  await waitFor(() => commandsFor('failed', 'Runtime.addBinding').length > 0);
  assert.equal(bridge.getStatus().attachedWindows, 1);
  for (const id of ['ordinary', 'remote', 'credentials', 'embedded', 'unverified', 'switched', 'preview', 'redirect']) {
    assert.equal(commandsFor(id, 'Runtime.addBinding').length, 0, id);
  }
  assert.equal(commandsFor('ordinary', 'Runtime.enable').length, 0);
  assert.equal(commandsFor('hub', 'Runtime.addBinding')[0].params.executionContextId, context);
  assert.equal(commandsFor('hub', 'Page.addScriptToEvaluateOnNewDocument').length, 0);
  const inject = commandsFor('hub', 'Runtime.evaluate').find(m => m.params.expression.includes('tiangong-sidebar-trigger'));
  assert.equal(inject.params.contextId, context);
  // 把桥接实际下发的脚本交给侧栏 DOM 夹具执行，避免只验证收到 CDP 命令。
  const dom = createMinimalMockDom({ pathname: '/c/session-demo', title: '项目 / 示例' });
  dom.customizationsLink.removeAttribute('href');
  dom.customizationsLink.setAttribute('data-testid', 'plugins-button');
  dom.customizationsLink.textContent = 'Plugins';
  const sandbox = {
    document: dom.documentObj, window: dom.windowObj, location: new URL(url), history: dom.historyObj,
    localStorage: dom.localStorageObj, MutationObserver: dom.MutationObserver, navigator: {},
    electronNative: {}, nativeStorage: {}, agent: {}, setTimeout, clearTimeout, setInterval, clearInterval,
    console, __tiangongHost: () => {}
  };
  vm.createContext(sandbox);
  t.after(() => sandbox.__tiangongNative?.dispose?.());
  vm.runInContext('globalThis.top = globalThis;', sandbox);
  assert.equal(vm.runInContext(httpHubProbe(origin), sandbox), true);
  vm.runInContext(inject.params.expression, sandbox);
  const trigger = dom.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
  assert.ok(trigger);
  assert.equal(dom.sidebarNav.children[1], trigger);
  for (const fn of trigger.listeners.get('click') || []) fn({ button: 0, preventDefault() {} });
  assert.ok(dom.body.querySelector('[data-testid="tiangong-fallback-overlay"]'));
  sandbox.__tiangongNative.dispose();
  const send = key => event(currentSocket, 'Runtime.bindingCalled', { name: '__tiangongHost', executionContextId: key,
    payload: JSON.stringify({ id: 'http-demo-' + key, method: 'servers.ping', params: {} }) });
  send(7);
  send(context);
  await waitFor(() => commandsFor('hub', 'Runtime.evaluate').some(m => m.params.expression.includes('http-demo-12')));
  assert.ok(!commandsFor('hub', 'Runtime.evaluate').some(m => m.params.expression.includes('http-demo-7')));
  currentUrl = 'http://localhost:5173/c/preview';
  event(currentSocket, 'Runtime.executionContextsCleared', {});
  await waitFor(() => seenPreview && bridge.getStatus().attachedWindows === 0);
  currentUrl = origin + '/';
  context = 42;
  await waitFor(() => bridge.getStatus().attachedWindows === 1);
  assert.equal(commandsFor('hub', 'Runtime.addBinding').at(-1).params.executionContextId, 42);
});

test('cdp-bridge: 模拟 CDP 服务发现 Hub 页面、绑定 __tiangongHost、零污染注入、双向 RPC 与主动事件推送', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-cdp-bridge-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-cdp-bridge-ws-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  const openedUrls = [];
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir,
    version: '0.5.0-test',
    supervisor,
    portFile,
    // 模拟宿主不继承本机安装位置，避免为假页面启动 Windows 监听进程核验。
    env: {},
    pollIntervalMs: 120,
    openUrlFn: async (u) => { openedUrls.push(u); },
    recordDebugPortReadyFn: () => {},
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
  });

  try {
    bridge.start();
    await waitFor(() => bridge.getStatus().attachedWindows === 1);

    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.everConnected, true);
    assert.equal(status.attachedWindows, 1);

    // 校验下发的 CDP 命令：仅 target-hub 收到 Runtime.addBinding，普通 http:// 目标绝不挂载
    const addBindingTargets = mockCdp.commandTargets.filter(
      (c) => c.method === 'Runtime.addBinding' && c.params?.name === '__tiangongHost'
    );
    assert.equal(addBindingTargets.length, 1, '仅应向 1 个 Hub 目标下发 Runtime.addBinding');
    assert.equal(addBindingTargets[0].targetPath, '/devtools/page/target-hub');

    const probeCmd = mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && c.params?.returnByValue === true
    );
    assert.ok(probeCmd, '应先下发 HUB_PROBE_EXPRESSION 探测');
    const httpProbeResult = vm.runInNewContext(probeCmd.params.expression, {
      location: { protocol: 'http:', pathname: '/c/conv-demo' },
      navigator: { userAgent: 'Antigravity/2.0' },
      document: { title: 'Antigravity', querySelector: () => null }
    });
    assert.equal(httpProbeResult, false, 'http: 协议即使含 Antigravity UA 也不应通过 Hub 探测');
    const httpsProbeResult = vm.runInNewContext(probeCmd.params.expression, {
      location: { protocol: 'https:', pathname: '/c/conv-demo' },
      navigator: { userAgent: 'Antigravity/2.0' },
      document: { title: 'Antigravity', querySelector: () => null }
    });
    assert.equal(httpsProbeResult, true, 'https: 协议且符合 Hub 特征应通过探测');

    const addBindingCmd = addBindingTargets[0];
    assert.ok(addBindingCmd, '应下发 Runtime.addBinding("__tiangongHost")');

    const newDocCmd = mockCdp.receivedCommands.find(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.ok(newDocCmd, '应下发 Page.addScriptToEvaluateOnNewDocument');
    const injectedSource = String(newDocCmd.params?.source || '');
    assert.ok(injectedSource.includes('data-tiangong-root'), '注入脚本应包含 data-tiangong-root');
    assert.ok(injectedSource.includes('"0.5.0-test"'), '注入脚本应包含注入后的版本号');
    assert.equal(injectedSource.includes('agy-powertools'), false, '注入脚本严禁包含 agy-powertools 符号');
    assert.equal(injectedSource.includes('/main.js'), false, '注入脚本严禁包含 /main.js 抓取逻辑');

    // 模拟前端通过 __tiangongHost 发起 servers.ping 与 servers.configure / servers.list / servers.openUrl RPC
    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-ping-1',
      method: 'servers.ping',
      params: {}
    });

    const pingEval = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-ping-1"')
    ));
    assert.ok(pingEval.params.expression.includes('globalThis.__tiangongReceive?.'));
    assert.ok(pingEval.params.expression.includes('"ok":true'));
    assert.ok(pingEval.params.expression.includes('"version":"0.5.0-test"'));

    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-bad-params',
      method: 'servers.ping',
      params: ['invalid-array']
    });
    const badParamsEval = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-bad-params"')
    ));
    assert.ok(badParamsEval.params.expression.includes('"INVALID_PARAMS"'));

    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-open-1',
      method: 'servers.openUrl',
      params: { url: 'http://localhost:5173' }
    });
    await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-open-1"')
    ));
    assert.deepEqual(openedUrls, ['http://localhost:5173']);

    // 主动推送 server-state 事件
    await bridge.broadcastEvent('server-state', {
      workspaceRoot: wsDir,
      name: 'web',
      server: { name: 'web', status: 'running' }
    });
    const pushedEvent = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' &&
        String(c.params?.expression || '').includes('"event":"server-state"') &&
        String(c.params?.expression || '').includes('"name":"web"')
    ));
    assert.ok(pushedEvent);

    // 关闭 overviewPanelEnabled 并调用 syncSettings() 后：CDP 会话继续常驻（不断开），仅广播 settings-changed
    saveSettings({ modules: { devServers: { overviewPanelEnabled: false } } }, { dataDir });
    const overviewEnabledAfter = await bridge.syncSettings();
    assert.equal(overviewEnabledAfter, false);
    assert.equal(bridge.getStatus().attachedWindows, 1, '关闭概览面板开关不得断开 CDP 常驻连接');
    const settingsChangedEvent = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' &&
        String(c.params?.expression || '').includes('"event":"settings-changed"') &&
        String(c.params?.expression || '').includes('"enabled":false')
    ));
    assert.ok(settingsChangedEvent, '应广播 enabled:false 让前端仅卸载右侧概览区块');

    // 停机 stop() 时才移除新文档脚本并调用 dispose()
    await bridge.stop();
    assert.equal(bridge.getStatus().attachedWindows, 0);
    assert.ok(
      mockCdp.receivedCommands.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'),
      '停机卸载时应移除 addScriptToEvaluateOnNewDocument'
    );
    assert.ok(
      mockCdp.receivedCommands.some(
        (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__tiangongNative?.dispose?.()')
      ),
      '停机卸载时应调用 __tiangongNative.dispose()'
    );
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    await mockCdp.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('cdp-bridge panel.* RPC 全量闭环：配置持久化、清空失败防谎报、服务器状态与安全外部链接校验', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-cdp-panel-rpc-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  appendEvent({
    ts: 1795800001000,
    event: 'PreToolUse',
    rule: 'block_3p_model_switch',
    action: 'deny',
    conversationId: 'c-panel',
    target: 'swarm.model',
    reason: 'test-panel-event',
    estimatedSavedUsd: 1.25
  }, { dataDir });
  recordLightweightRoute({
    family: 'hydrogen',
    tool: 'swarmAdd',
    count: 2,
    estimatedSavedUsd: 0.27,
    now: 1795800002000
  }, { dataDir });

  const openedExternal = [];
  let settingsSyncCalls = 0;
  const quotaRefreshCalls = [];
  const cacheRefreshCalls = [];
  const supervisor = createServerSupervisor({ dataDir });
  let mockUpdaterStatus = 200;
  let mockUpdaterTag = 'v0.6.0-panel';
  let mockNullCallbacks = false;

  const bridge = createCdpBridge({
    dataDir,
    version: '0.6.0-panel',
    supervisor,
    portFile,
    env: {},
    pollIntervalMs: 100,
    openUrlFn: async (u) => { openedExternal.push(u); },
    onSettingsUpdated: () => { settingsSyncCalls += 1; },
    onRefreshCacheStats: async () => {
      if (mockNullCallbacks) return null;
      cacheRefreshCalls.push(true);
      return { ok: true, skipped: false, reason: '' };
    },
    onRefreshContextLedger: async () => {
      if (mockNullCallbacks) return null;
      return { ok: true, skipped: false, reason: '' };
    },
    onRefreshPricing: async () => {
      if (mockNullCallbacks) return null;
      return { ok: true, skipped: false, reason: '' };
    },
    onRefreshQuota: async (opts) => {
      if (mockNullCallbacks) return null;
      quotaRefreshCalls.push(Boolean(opts?.force));
      const now = Date.now();
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify([
        {
          id: 'tiangong::gemini-5h',
          active: true,
          lastAt: now,
          resetTimeMs: now + 3600_000,
          checkpoints: [{ atMs: now, fraction: opts?.force ? 0.41 : 0.62 }]
        }
      ]), 'utf8');
      return { ok: true, skipped: false, reason: '' };
    },
    updaterFetcher: async () => {
      if (mockUpdaterStatus === 429) {
        return new Response('rate limit', {
          status: 429,
          headers: { 'x-ratelimit-remaining': '0' }
        });
      }
      if (mockUpdaterStatus >= 500) {
        return new Response('server error', { status: mockUpdaterStatus });
      }
      return new Response(JSON.stringify({
        tag_name: mockUpdaterTag,
        html_url: 'https://github.com/jlxzl/TianGong/releases/tag/' + mockUpdaterTag,
        body: 'release notes',
        published_at: '2026-12-01T00:00:00Z',
        assets: []
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    cdpActions: {
      configureLaunchers: async () => ({ updated: ['a.lnk'], patchedCount: 1 }),
      restoreLaunchers: async () => ({ restored: ['a.lnk'] }),
      manualLaunchCommand: () => '"Antigravity.exe" --remote-debugging-port=0',
      scheduleRelaunchWithDebugPort: async () => ({ scheduled: true, target: 'Antigravity.exe' }),
      verifyRelaunchStarted: async () => ({ ok: false, blocked: true, reason: 'ack-timeout-blocked-24h' }),
      getLauncherStatus: () => ({ patchedLaunchers: ['a.lnk'], blockedUntil: 0, autoRelaunchAttempts: 0 })
    },
    recordDebugPortReadyFn: () => {},
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
  });

  async function invokeRpc(id, method, params = {}) {
    mockCdp.emitBindingCall('__tiangongHost', { id, method, params });
    const evalCmd = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes(`"id":"${id}"`)
    ));
    const match = evalCmd.params.expression.match(/globalThis\.__tiangongReceive\?\.\((.*)\)$/);
    assert.ok(match, `应返回合法的 __tiangongReceive 调用：${id}`);
    return JSON.parse(match[1]);
  }

  try {
    bridge.start();
    await waitFor(() => bridge.getStatus().attachedWindows === 1);

    const stateMsg = await invokeRpc('p-state-1', 'panel.getState', {});
    assert.equal(stateMsg.ok, true);
    assert.equal(stateMsg.result.settings.autoUpdate.autoCheckOnStart, true);
    assert.equal(stateMsg.result.routingStats.lightweightRoutes, 2);
    assert.equal(stateMsg.result.cacheStats.version, 1);
    assert.equal(stateMsg.result.cacheStats.summary24h.calls, 0);
    assert.equal(stateMsg.result.events.length, 1);
    assert.equal(stateMsg.result.quota.available, true);
    assert.equal(stateMsg.result.quota.fiveHour.remainingPct, 62);
    assert.equal(stateMsg.result.quotaHistory.available, true);
    assert.ok(stateMsg.result.quotaHistory.cycles.length >= 1);
    assert.equal(stateMsg.result.pricingInfo.status, 'snapshot');
    assert.ok(stateMsg.result.pricingInfo.rateCount >= 7);
    assert.deepEqual(quotaRefreshCalls, [false]);
    assert.deepEqual(cacheRefreshCalls, []);

    // 显式 refreshQuota: true 应触发强制采样与缓存监测刷新并立即返回最新百分比
    const refreshedStateMsg = await invokeRpc('p-state-refresh', 'panel.getState', { refreshQuota: true });
    assert.equal(refreshedStateMsg.ok, true);
    assert.equal(refreshedStateMsg.result.quota.fiveHour.remainingPct, 41);
    assert.deepEqual(quotaRefreshCalls, [false, true]);
    assert.deepEqual(cacheRefreshCalls, [true]);

    const saveMsg = await invokeRpc('p-save-1', 'panel.saveSettings', {
      patch: {
        modules: {
          quotaGuard: {
            quota: { singleSession5hWindDownPct: 4 },
            modelRouting: { roles: { monitor: 'gemini-4-hydrogen-medium' } }
          }
        }
      }
    });
    assert.equal(saveMsg.ok, true);
    assert.equal(saveMsg.result.settings.modules.quotaGuard.quota.singleSession5hWindDownPct, 4);
    assert.equal(saveMsg.result.settings.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-4-hydrogen-medium');
    assert.equal(settingsSyncCalls, 1);

    const resetMsg = await invokeRpc('p-reset-1', 'panel.resetSettings', {});
    assert.equal(resetMsg.ok, true);
    assert.equal(resetMsg.result.settings.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-4-hydrogen-low');
    assert.equal(settingsSyncCalls, 2);

    const eventsMsg = await invokeRpc('p-events-1', 'panel.getEvents', { event: 'PreToolUse', action: 'deny' });
    assert.equal(eventsMsg.ok, true);
    assert.equal(eventsMsg.result.events.length, 1);
    assert.equal(eventsMsg.result.totalSavedUsd, 1.25);
    assert.equal(eventsMsg.result.cacheStats.version, 1);

    const clearDefault = await invokeRpc('p-clear-1', 'panel.clearEvents', {});
    assert.equal(clearDefault.ok, true);
    assert.equal(clearDefault.result.cleared, true);
    assert.equal(clearDefault.result.routingStats.lightweightRoutes, 2, '默认清空日志应保留合规轻量分流统计');
    assert.equal(clearDefault.result.cacheStats.version, 1);

    await bridge.broadcastEvent('cache-stats-updated', {
      version: 1,
      updatedAt: Date.now(),
      summary24h: { calls: 4, totalInputTokens: 200000, cacheReadTokens: 184000, hitRatePct: 92.0, unexpectedDrops: 0, unexpectedWasteUsd: 0, idleOrRestartDrops: 0, firstSwitchColdStarts: 0 },
      summary7d: { calls: 4, totalInputTokens: 200000, cacheReadTokens: 184000, hitRatePct: 92.0, unexpectedDrops: 0, unexpectedWasteUsd: 0, idleOrRestartDrops: 0, firstSwitchColdStarts: 0 }
    });
    const pushCacheEvt = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('cache-stats-updated')
    ));
    assert.ok(pushCacheEvt);

    const clearAll = await invokeRpc('p-clear-2', 'panel.clearEvents', { resetRoutingStats: true });
    assert.equal(clearAll.ok, true);
    assert.equal(clearAll.result.cleared, true);
    assert.equal(clearAll.result.routingStats.lightweightRoutes, 0);
    assert.equal(readRoutingStats({ dataDir }).lightweightRoutes, 0);

    // 制造同名目录占用 routing-stats.json，验证 panel.clearEvents 不得谎报成功
    rmSync(join(dataDir, 'routing-stats.json'), { force: true });
    mkdirSync(join(dataDir, 'routing-stats.json'), { recursive: true });
    const clearFail = await invokeRpc('p-clear-fail', 'panel.clearEvents', { resetRoutingStats: true });
    assert.equal(clearFail.ok, true);
    assert.equal(clearFail.result.cleared, false);
    rmSync(join(dataDir, 'routing-stats.json'), { recursive: true, force: true });

    const statusMsg = await invokeRpc('p-ds-status', 'panel.devServersStatus', {});
    assert.equal(statusMsg.ok, true);
    assert.equal(statusMsg.result.sidecarReady, true);
    assert.equal(statusMsg.result.health.cdp.attachedWindows, 1);
    assert.match(statusMsg.result.manualCommand, /--remote-debugging-port=0/);

    const cdpPatch = await invokeRpc('p-cdp-patch', 'panel.devServersCdpAction', { action: 'patchLaunchers' });
    assert.equal(cdpPatch.ok, true);
    assert.equal(cdpPatch.result.patchedCount, 1);

    const cdpBlocked = await invokeRpc('p-cdp-relaunch', 'panel.devServersCdpAction', { action: 'relaunchWithCdp' });
    assert.equal(cdpBlocked.ok, true);
    assert.equal(cdpBlocked.result.ok, false);
    assert.equal(cdpBlocked.result.verified?.blocked, true);

    const openOk = await invokeRpc('p-open-ext-ok', 'panel.openExternalUrl', { url: 'https://github.com/jlxzl/TianGong' });
    assert.equal(openOk.ok, true);
    assert.deepEqual(openedExternal, ['https://github.com/jlxzl/TianGong']);

    const openBad = await invokeRpc('p-open-ext-bad', 'panel.openExternalUrl', { url: 'javascript:alert(1)' });
    assert.equal(openBad.ok, false);
    assert.equal(openBad.code, 'INVALID_URL');

    // 校验新增后台服务健康快照、Agent 能力只读清单与单任务触发 RPC
    const healthMsg = await invokeRpc('p-rt-health', 'panel.getRuntimeHealth', {});
    assert.equal(healthMsg.ok, true);
    assert.equal(healthMsg.result.sidecar.id, 'tiangong-bridge');
    assert.equal(healthMsg.result.tasks.length, 7);
    assert.deepEqual(
      healthMsg.result.tasks.map((t) => t.id),
      ['quotaSampler', 'cacheMonitor', 'contextLedger', 'pricingSync', 'autoUpdate', 'evolutionMaintainer', 'reminderEngine']
    );
    assert.match(healthMsg.result.manualCommand, /--remote-debugging-port=0/);

    const capMsg = await invokeRpc('p-caps', 'panel.getCapabilities', {});
    assert.equal(capMsg.ok, true);
    assert.ok(capMsg.result.injectedPromptPreview.includes('天工实时配置表'));
    assert.equal(capMsg.result.hooks.length, 3);
    assert.deepEqual(capMsg.result.hooks.map((h) => h.event), ['PreToolUse', 'PreInvocation', 'Stop']);
    assert.equal(capMsg.result.mcp.tools.length, 5);

    const runQuotaTask = await invokeRpc('p-run-quota', 'panel.runServiceTask', { taskId: 'quotaSampler' });
    assert.equal(runQuotaTask.ok, true);
    assert.equal(runQuotaTask.result.ok, true);
    assert.equal(runQuotaTask.result.detail.ok, true);
    assert.equal(runQuotaTask.result.taskId, 'quotaSampler');
    assert.equal(runQuotaTask.result.runtimeHealth.tasks.length, 7);
    assert.ok(runQuotaTask.result.panelStateSlice.quota);

    const runCacheTask = await invokeRpc('p-run-cache', 'panel.runServiceTask', { taskId: 'cacheMonitor' });
    assert.equal(runCacheTask.ok, true);
    assert.equal(runCacheTask.result.ok, true);

    const runLedgerTask = await invokeRpc('p-run-ledger', 'panel.runServiceTask', { taskId: 'contextLedger' });
    assert.equal(runLedgerTask.ok, true);
    assert.equal(runLedgerTask.result.ok, true);

    const runPricingTask = await invokeRpc('p-run-pricing', 'panel.runServiceTask', { taskId: 'pricingSync' });
    assert.equal(runPricingTask.ok, true);
    assert.equal(runPricingTask.result.ok, true);

    // autoUpdate：限流(429)与服务端异常(500)必须返回 result.ok === false 且携带非空 reason；正常检测返回 ok === true
    mockUpdaterStatus = 429;
    const runUpdLimit = await invokeRpc('p-run-upd-429', 'panel.runServiceTask', { taskId: 'autoUpdate' });
    assert.equal(runUpdLimit.ok, true);
    assert.equal(runUpdLimit.result.ok, false);
    assert.ok(runUpdLimit.result.detail.reason.length > 0);

    mockUpdaterStatus = 500;
    const runUpdFail = await invokeRpc('p-run-upd-500', 'panel.runServiceTask', { taskId: 'autoUpdate' });
    assert.equal(runUpdFail.ok, true);
    assert.equal(runUpdFail.result.ok, false);
    assert.ok(runUpdFail.result.detail.reason.length > 0);

    mockUpdaterStatus = 200;
    mockUpdaterTag = 'v99.0.0';
    const runUpdOk = await invokeRpc('p-run-upd-ok', 'panel.runServiceTask', { taskId: 'autoUpdate' });
    assert.equal(runUpdOk.ok, true);
    assert.equal(runUpdOk.result.ok, true);
    assert.equal(runUpdOk.result.detail.reason, '');

    // worker 回调返回 null 时应走正确兜底分支（quotaSampler -> sampler_unavailable；cacheMonitor/contextLedger -> 单次扫描）
    mockNullCallbacks = true;
    const runQuotaNull = await invokeRpc('p-run-quota-null', 'panel.runServiceTask', { taskId: 'quotaSampler' });
    assert.equal(runQuotaNull.ok, true);
    assert.equal(runQuotaNull.result.ok, false);
    assert.equal(runQuotaNull.result.detail.reason, 'sampler_unavailable');

    const runCacheNull = await invokeRpc('p-run-cache-null', 'panel.runServiceTask', { taskId: 'cacheMonitor' });
    assert.equal(runCacheNull.ok, true);
    assert.equal(runCacheNull.result.ok, true);

    const runLedgerNull = await invokeRpc('p-run-ledger-null', 'panel.runServiceTask', { taskId: 'contextLedger' });
    assert.equal(runLedgerNull.ok, true);
    assert.equal(runLedgerNull.result.ok, true);
    mockNullCallbacks = false;

    const runBadTask = await invokeRpc('p-run-bad', 'panel.runServiceTask', { taskId: 'unknownTask' });
    assert.equal(runBadTask.ok, false);
    assert.equal(runBadTask.code, 'INVALID_PARAMS');
    assert.equal(openBad.code, 'INVALID_URL');
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    await mockCdp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cdp-bridge: 安装宽限期（install-grace-period）不锁死自动激活，过期后重试一次再停止', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-cdp-grace-data-'));
  const supervisor = createServerSupervisor({ dataDir });
  let activateCalls = 0;

  const bridge = createCdpBridge({
    dataDir,
    supervisor,
    portFile: join(dataDir, 'no-port-file'),
    pollIntervalMs: 50,
    activateRetryDelayMs: 20,
    maybeActivateCdpFn: async () => {
      activateCalls += 1;
      if (activateCalls === 1) {
        return { action: 'cooldown', reason: 'install-grace-period', patched: [] };
      }
      return { action: 'prompted', reason: 'prompt-dismissed', patched: [] };
    }
  });

  try {
    bridge.start();
    await waitFor(() => activateCalls >= 2);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(activateCalls, 2, '宽限期过后应仅再触发一次自动激活，不应第 3 次调用');
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('overview-client.js: 语法、零 innerHTML、全 .tg-srv- 类名隔离门禁与沙箱 DOM 挂载/dispose 清理', async () => {
  const clientPath = new URL('../src/sidecar/overview-client.js', import.meta.url);
  const rawBuf = readFileSync(clientPath);
  // 无 UTF-8 BOM
  assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, 'overview-client.js 不应含 UTF-8 BOM');

  const src = rawBuf.toString('utf8');
  // 1. 合法 JS 语法
  assert.doesNotThrow(() => new vm.Script(src));
  assert.doesNotThrow(() => new vm.Script(buildInjectionScript('0.5.0-gate')));

  // 2. 零 innerHTML / outerHTML / insertAdjacentHTML / 零外部符号 / 零 /main.js 抓取 / 无 emoji
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, '禁止出现 innerHTML/outerHTML/insertAdjacentHTML');
  assert.equal(src.includes('agy-powertools'), false, '禁止包含 agy-powertools 符号');
  assert.equal(src.includes('/main.js'), false, '禁止包含 /main.js 抓取');
  assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '禁止包含 emoji');

  // 3. 全部 CSS 类名均以 .tg-srv- 开头
  const styleMatch = src.match(/const STYLE_CSS = `([\s\S]*?)`;/);
  assert.ok(styleMatch, '应定义 STYLE_CSS 模板字符串');
  const cssText = styleMatch[1];
  const classTokens = cssText.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || [];
  assert.ok(classTokens.length > 10, '应包含样式类名定义');
  for (const cls of classTokens) {
    assert.ok(cls.startsWith('.tg-srv-'), `样式类名必须以 .tg-srv- 开头，发现非法类名：${cls}`);
  }

  // 4. 在轻量 Mock DOM 沙箱中验证挂载、Redux Fiber 工作区提取、不动兄弟节点、以及 dispose() 完整清理
  const dom = createMinimalMockDom({
    pathname: '/c/conv-42',
    title: 'Antigravity',
    workspaceUri: 'file:///D:/Demo%20Workspace'
  });
  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => {
      hostCalls.push(JSON.parse(raw));
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildInjectionScript('0.5.0-sandbox'), sandbox);

  assert.equal(sandbox.__tiangongNative.active, true);
  assert.equal(sandbox.__tiangongNative.version, '0.5.0-sandbox');

  // 挂载到 overview-panel 末尾，且保持 [otherPluginSection, session-ctx-ovcard, dev-servers] 顺序
  assert.equal(dom.overviewPanel.children.length, 3);
  assert.equal(dom.overviewPanel.children[0], dom.otherPluginSection);
  assert.equal(dom.overviewPanel.children[1].getAttribute('data-tiangong-root'), 'session-ctx-ovcard');
  const mountedSec = dom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]');
  assert.ok(mountedSec, '应已挂载 dev-servers 区块');
  assert.equal(dom.overviewPanel.children[2], mountedSec);
  assert.equal(mountedSec.getAttribute('data-testid'), 'tg-dev-servers-panel');
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="dev-servers"]').length, 1);

  // 自动提取工作区路径并触发 servers.list RPC
  const listCall = hostCalls.find((c) => c.method === 'servers.list');
  assert.ok(listCall, '应自动发起 servers.list RPC');
  assert.equal(listCall.params.workspaceRoot, 'D:/Demo Workspace');

  // 模拟返回服务列表、展开日志并连续推送含同 seq 的 \r 覆盖日志，验证不重复且按最终文本更新
  sandbox.__tiangongReceive({
    type: 'response',
    id: listCall.id,
    ok: true,
    result: {
      workspaceRoot: 'D:/Demo Workspace',
      servers: [
        {
          name: 'web',
          source: 'launch.json',
          status: 'running',
          actualPort: 5173,
          url: 'http://localhost:5173',
          config: { name: 'web', runtimeExecutable: 'pnpm', runtimeArgs: ['run', 'dev'] }
        }
      ],
      detected: [],
      otherRunning: []
    }
  });

  const logToggleBtn = await waitFor(() => mountedSec.querySelector('[data-tg-action="toggle-log"]'));
  assert.ok(logToggleBtn, '应渲染服务行日志展开入口');

  // 回归：自身子树与外部无关 DOM 变动触发 MutationObserver 时，不得重建服务行节点（避免悬停阴影闪烁）
  const listCallsBeforeMutation = hostCalls.filter((c) => c.method === 'servers.list').length;
  dom.triggerMutations([{ target: mountedSec }]);
  dom.triggerMutations([{ target: dom.otherPluginSection }]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    mountedSec.querySelector('[data-tg-action="toggle-log"]'),
    logToggleBtn,
    '无关 DOM 变动不得重建服务行节点导致悬停闪烁'
  );
  assert.equal(
    hostCalls.filter((c) => c.method === 'servers.list').length,
    listCallsBeforeMutation,
    '无关 DOM 变动不得重复触发 servers.list'
  );

  // 回归：当宿主意外卸载 rootSection 时，外部 DOM 变动仍应自动重新挂回 overview-panel，且保持在 session-ctx-ovcard 之后
  mountedSec.remove();
  assert.equal(dom.overviewPanel.children.length, 2);
  dom.triggerMutations([{ target: dom.overviewPanel }]);
  await waitFor(() => dom.overviewPanel.children.length === 3);
  assert.equal(dom.overviewPanel.children[1].getAttribute('data-tiangong-root'), 'session-ctx-ovcard');
  assert.equal(dom.overviewPanel.children[2], mountedSec);

  const activeToggleBtn = mountedSec.querySelector('[data-tg-action="toggle-log"]');
  assert.ok(activeToggleBtn, '重挂后应保留服务行日志展开入口');
  for (const fn of activeToggleBtn.listeners.get('click') || []) fn();

  const logsCall = await waitFor(() => hostCalls.find((c) => c.method === 'servers.logs'));
  sandbox.__tiangongReceive({
    type: 'response',
    id: logsCall.id,
    ok: true,
    result: {
      status: 'running',
      actualPort: 5173,
      url: 'http://localhost:5173',
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    }
  });
  await new Promise((r) => setTimeout(r, 10));

  sandbox.__tiangongReceive({
    type: 'event',
    event: 'server-logs',
    payload: {
      workspaceRoot: 'D:/Demo Workspace',
      name: 'web',
      nextSeq: 2,
      lines: [
        { seq: 1, stream: 'stdout', text: '10%' },
        { seq: 1, stream: 'stdout', text: '50%' }
      ]
    }
  });
  sandbox.__tiangongReceive({
    type: 'event',
    event: 'server-logs',
    payload: {
      workspaceRoot: 'D:/Demo Workspace',
      name: 'web',
      nextSeq: 3,
      lines: [
        { seq: 1, stream: 'stdout', text: '100%' },
        { seq: 2, stream: 'stdout', text: 'done' }
      ]
    }
  });
  const inlineBox = mountedSec.querySelector('[data-tg-log-viewport="inline"]');
  assert.ok(inlineBox, '应渲染内联日志视口');
  assert.deepEqual(
    inlineBox.children.map((c) => c.textContent),
    ['100%', 'done']
  );

  // 打开编辑/添加弹窗后切换会话路由触发 syncContextAndRefresh，验证旧弹窗节点被彻底清理移除
  const addBtn = mountedSec.querySelector('[data-tg-action="add"]');
  assert.ok(addBtn, '应渲染标题栏添加服务按钮');
  for (const fn of addBtn.listeners.get('click') || []) fn();
  assert.equal(dom.body.querySelectorAll('[data-tiangong-root="dev-servers-modal"]').length, 1);

  dom.locationObj.pathname = '/c/conv-other';
  sandbox.__tiangongNative.refresh();
  assert.equal(dom.body.querySelectorAll('[data-tiangong-root="dev-servers-modal"]').length, 0);

  // 调用 dispose() 后应彻底移除挂载节点、样式标签、恢复 history 并保留原有兄弟节点
  sandbox.__tiangongNative.dispose();
  assert.equal(sandbox.__tiangongNative.active, false);
  assert.equal(dom.overviewPanel.children.length, 1);
  assert.equal(dom.overviewPanel.children[0], dom.otherPluginSection);
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="dev-servers"]').length, 0);
  assert.equal(dom.historyObj.pushState, dom.origPushState);
  assert.equal(dom.historyObj.replaceState, dom.origReplaceState);
  assert.equal(sandbox.__tiangongReceive, undefined);

  // 5. 验证 SSH 远端窗口只读提示态（不发起本机 servers.list）
  const sshDom = createMinimalMockDom({
    pathname: '/c/conv-ssh',
    title: 'my-repo (SSH: dev-box)',
    workspaceUri: 'vscode-remote://ssh-remote+dev-box/home/dev/repo'
  });
  const sshCalls = [];
  const sshSandbox = {
    document: sshDom.documentObj,
    window: sshDom.windowObj,
    location: sshDom.locationObj,
    history: sshDom.historyObj,
    localStorage: sshDom.localStorageObj,
    MutationObserver: sshDom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => { sshCalls.push(JSON.parse(raw)); }
  };
  sshSandbox.globalThis = sshSandbox;
  vm.createContext(sshSandbox);
  vm.runInContext(buildInjectionScript('0.5.0-ssh'), sshSandbox);

  assert.equal(sshSandbox.__tiangongNative.getState().isSshRemote, true);
  assert.equal(sshCalls.some((c) => c.method === 'servers.list'), false, 'SSH 远端窗口不应触发本机 servers.list');
  const sshMountedSec = sshDom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]');
  assert.ok(sshMountedSec && sshMountedSec.textContent.includes('SSH'));
  sshSandbox.__tiangongNative.dispose();
});

test('overview-client.js: 回归覆盖延迟挂载、跨工作区/同工作区切会话与首拉失败重试，杜绝卡在暂无服务', async () => {
  const dom = createMinimalMockDom({
    pathname: '/c/conv-a1',
    title: 'Antigravity',
    workspaceUri: 'file:///D:/WsA'
  });

  // 扩展 mockStore 支持多会话动态工作区映射
  const summariesMap = {
    'conv-a1': {
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsA' }] }
    },
    'conv-a2': {
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsA' }] }
    },
    'conv-b1': {
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsB' }] }
    }
  };
  dom.rootEl.__reactFiber$test = {
    memoizedProps: {
      store: {
        getState: () => ({ trajectorySummaries: { summaries: summariesMap } })
      }
    },
    child: null,
    sibling: null,
    return: null
  };

  // 场景 1：注入瞬间 overview-panel 尚未挂载（路由与 Redux 已先就绪），随后才渲染到 DOM
  dom.overviewPanel.remove();

  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => {
      hostCalls.push(JSON.parse(raw));
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildInjectionScript('0.7.1-regression'), sandbox);

  try {
    // 面板尚未挂载时不应发起 servers.list，且 state 已记录工作区但尚未加载完成
    assert.equal(hostCalls.filter((c) => c.method === 'servers.list').length, 0);
    assert.equal(sandbox.__tiangongNative.getState().workspaceRoot, 'D:/WsA');
    assert.equal(sandbox.__tiangongNative.getState().loadedWorkspaceKey, '');

    // 模拟宿主延迟挂出 overview-panel 并触发 DOM 变更
    dom.rootEl.appendChild(dom.overviewPanel);
    dom.triggerMutations([{ target: dom.rootEl }]);

    const firstList = await waitFor(() => hostCalls.find((c) => c.method === 'servers.list'));
    assert.equal(firstList.params.workspaceRoot, 'D:/WsA', '延迟挂载后必须补发 servers.list，不能吞掉刷新');

    assert.equal(dom.overviewPanel.children[0], dom.otherPluginSection);
    const mountedSec = dom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]');
    assert.ok(mountedSec, '应已挂载服务器区块');
    assert.equal(mountedSec.textContent.includes('暂无服务'), false, '首次加载中绝不能误显暂无服务');
    assert.equal(mountedSec.textContent.includes('正在加载服务'), true, '首次加载中应展示加载提示');

    // 返回 WsA 服务列表
    sandbox.__tiangongReceive({
      type: 'response',
      id: firstList.id,
      ok: true,
      result: {
        workspaceRoot: 'D:/WsA',
        servers: [
          {
            name: 'agv-demo',
            source: 'launch.json',
            status: 'stopped',
            configuredPort: 5180,
            actualPort: null,
            url: '',
            config: { name: 'agv-demo', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5180 }
          }
        ],
        detected: [],
        otherRunning: []
      }
    });
    await waitFor(() => mountedSec.textContent.includes('agv-demo'));
    assert.equal(sandbox.__tiangongNative.getState().loadedWorkspaceKey, 'd:/wsa');

    // 场景 2：同工作区切换会话（conv-a1 -> conv-a2），列表不得闪空，且后台静默刷新
    dom.locationObj.pathname = '/c/conv-a2';
    dom.historyObj.pushState({}, '', '/c/conv-a2');
    const sameWsList = await waitFor(() => hostCalls.filter((c) => c.method === 'servers.list')[1]);
    assert.equal(sameWsList.params.workspaceRoot, 'D:/WsA');
    assert.equal(mountedSec.textContent.includes('agv-demo'), true, '同工作区切会话请求返回前应保留现有服务列表不闪空');
    assert.equal(mountedSec.textContent.includes('暂无服务'), false);

    // 场景 3：切到新工作区 WsB 时先卸载 overview-panel（路由变更窗口），再重新挂回
    dom.overviewPanel.remove();
    dom.locationObj.pathname = '/c/conv-b1';
    dom.historyObj.pushState({}, '', '/c/conv-b1');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(sandbox.__tiangongNative.getState().workspaceRoot, 'D:/WsB');
    assert.equal(hostCalls.filter((c) => c.method === 'servers.list' && c.params.workspaceRoot === 'D:/WsB').length, 0);

    // 模拟前一个工作区 WsA 迟到的响应到达：绝不能覆盖新工作区 WsB 的状态
    sandbox.__tiangongReceive({
      type: 'response',
      id: sameWsList.id,
      ok: true,
      result: {
        workspaceRoot: 'D:/WsA',
        servers: [{ name: 'stale-ws-a', status: 'running', config: { name: 'stale-ws-a' } }],
        detected: [],
        otherRunning: []
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sandbox.__tiangongNative.getState().serversCount, 0, '迟到的旧工作区响应不得污染新工作区');
    assert.equal(sandbox.__tiangongNative.getState().loadedWorkspaceKey, '');

    // 宿主把 overview-panel 挂回，自动为 WsB 发起 servers.list
    dom.rootEl.appendChild(dom.overviewPanel);
    dom.triggerMutations([{ target: dom.rootEl }]);
    const wsBList1 = await waitFor(() =>
      hostCalls.find((c) => c.method === 'servers.list' && c.params.workspaceRoot === 'D:/WsB')
    );

    // 场景 4：WsB 首次拉取失败时不误显暂无服务，点击重试后正常恢复
    sandbox.__tiangongReceive({
      type: 'response',
      id: wsBList1.id,
      ok: false,
      error: '瞬态桥接断开'
    });
    const retryBtn = await waitFor(() => mountedSec.querySelector('[data-tg-action="retry-load"]'));
    assert.equal(mountedSec.textContent.includes('暂无服务'), false, '首次加载失败不应误显暂无服务');
    assert.equal(mountedSec.textContent.includes('瞬态桥接断开'), true);
    assert.ok(retryBtn, '加载失败应提供重试按钮');

    for (const fn of retryBtn.listeners.get('click') || []) fn();
    const wsBList2 = await waitFor(() =>
      hostCalls.filter((c) => c.method === 'servers.list' && c.params.workspaceRoot === 'D:/WsB')[1]
    );
    sandbox.__tiangongReceive({
      type: 'response',
      id: wsBList2.id,
      ok: true,
      result: {
        workspaceRoot: 'D:/WsB',
        servers: [
          {
            name: 'wsb-api',
            source: 'launch.json',
            status: 'running',
            actualPort: 8080,
            url: 'http://localhost:8080',
            config: { name: 'wsb-api', runtimeExecutable: 'dotnet', runtimeArgs: ['run'] }
          }
        ],
        detected: [],
        otherRunning: []
      }
    });
    await waitFor(() => mountedSec.textContent.includes('wsb-api'));
    assert.equal(sandbox.__tiangongNative.getState().loadedWorkspaceKey, 'd:/wsb');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('sidebar-panel: 左侧栏常驻入口（解耦总开关）、首选原生路由与纯 DOM 覆层自动降级沙箱 E2E', async () => {
  // 场景 1：具备宿主 TanStack Router 与 createFileRoute 时启用 native-route，并验证关闭概览仅卸载右侧卡片而保留左侧栏入口
  const domNative = createMinimalMockDom({
    pathname: '/c/conv-1',
    title: 'Antigravity',
    workspaceUri: 'file:///D:/Demo'
  });
  const navigated = [];
  const parentRoute = {
    children: [],
    addChildren(next) {
      this.children = next;
    }
  };
  const mockRouter = {
    routesById: {
      '/manager-layout/manager-landing-layout': parentRoute
    },
    options: { routeTree: {} },
    routeTree: {},
    buildRouteTree() {},
    update() {},
    load() {},
    navigate(opts) {
      navigated.push(opts);
      domNative.locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };
  domNative.customizationsLink.__reactFiber$router = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };

  const nativeHostCalls = [];
  const nativeSandbox = {
    document: domNative.documentObj,
    window: domNative.windowObj,
    location: domNative.locationObj,
    history: domNative.historyObj,
    localStorage: domNative.localStorageObj,
    MutationObserver: domNative.MutationObserver,
    navigator: {},
    React: {
      createElement: (type, props) => ({ type, props }),
      useRef: (init) => ({ current: init }),
      useEffect: () => {}
    },
    createFileRoute: (path) => (opts) => ({ options: { path, ...opts }, update(p) { Object.assign(this.options, p); } }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => { nativeHostCalls.push(JSON.parse(raw)); }
  };
  nativeSandbox.globalThis = nativeSandbox;
  vm.createContext(nativeSandbox);
  vm.runInContext(buildInjectionScript('0.5.0-route'), nativeSandbox);

  // 验证左侧栏紧跟 a[href="/customizations"] 挂载天工入口，且注册了 /tiangong 原生路由
  const navBtn = domNative.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
  assert.ok(navBtn, '应在左侧栏自定义下方挂载天工入口');
  assert.equal(domNative.sidebarNav.children[0], domNative.customizationsLink);
  assert.equal(domNative.sidebarNav.children[1], navBtn);
  assert.equal(navBtn.getAttribute('href'), '/tiangong');
  assert.ok(navBtn.textContent.includes('天工'));
  assert.equal(nativeSandbox.__tiangongNative.panel.getMode(), 'native-route');
  const tgRoute = parentRoute.children.find((r) => r.options.path === '/tiangong');
  assert.ok(tgRoute, '应注册 /tiangong 原生路由');
  const renderedRouteNode = tgRoute.options.component();
  assert.equal(renderedRouteNode.props.style.display, 'flex', '原生路由宿主容器应为 flex 列容器以支撑内部 .tg-panel-surface 独立滚动');
  assert.equal(renderedRouteNode.props.style.flexDirection, 'column');
  assert.equal(renderedRouteNode.props.style.minHeight, 0);
  assert.equal(renderedRouteNode.props.style.overflow, 'hidden');

  // 点击左侧栏入口应走 router.navigate({ to: '/tiangong' })
  for (const fn of navBtn.listeners.get('click') || []) {
    fn({ button: 0, preventDefault() {} });
  }
  await waitFor(() => navigated.length === 1);
  assert.equal(navigated[0].to, '/tiangong');
  // 切回会话路由 /c/conv-1 后继续验证双卡开关解耦
  domNative.locationObj.pathname = '/c/conv-1';

  // 收到 settings-changed 开关解耦验证：仅关 overviewPanelEnabled(enabled:false, globalEnabled:true) 保留 session-ctx-ovcard；关 globalEnabled 卸载全部天工概览区块；左侧栏天工入口必须常驻
  assert.equal(domNative.overviewPanel.children.length, 3);
  assert.equal(domNative.overviewPanel.children[0], domNative.otherPluginSection);
  assert.equal(domNative.overviewPanel.children[1].getAttribute('data-tiangong-root'), 'session-ctx-ovcard');
  assert.equal(domNative.overviewPanel.children[2].getAttribute('data-tiangong-root'), 'dev-servers');

  nativeSandbox.__tiangongReceive({
    type: 'event',
    event: 'settings-changed',
    payload: { enabled: false, globalEnabled: true }
  });
  assert.equal(domNative.overviewPanel.children.length, 2, '仅关闭服务概览卡应移除 dev-servers 并保留 session-ctx-ovcard');
  assert.equal(domNative.overviewPanel.children[0], domNative.otherPluginSection);
  assert.equal(domNative.overviewPanel.children[1].getAttribute('data-tiangong-root'), 'session-ctx-ovcard');

  nativeSandbox.__tiangongReceive({
    type: 'event',
    event: 'settings-changed',
    payload: { enabled: false, globalEnabled: false }
  });
  assert.equal(domNative.overviewPanel.children.length, 1, '关闭全局开关应卸载全部天工概览区块');
  assert.equal(domNative.overviewPanel.children[0], domNative.otherPluginSection);
  assert.equal(nativeSandbox.__tiangongNative.active, true, 'CDP 客户端必须保持常驻');
  assert.ok(domNative.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]'), '左侧栏天工入口必须继续常驻');

  // 重新开启开关后右侧概览双卡应恢复为 [otherPluginSection, session-ctx-ovcard, dev-servers]
  nativeSandbox.__tiangongReceive({
    type: 'event',
    event: 'settings-changed',
    payload: { enabled: true, globalEnabled: true }
  });
  assert.equal(domNative.overviewPanel.children.length, 3, '重新开启开关后右侧双卡应自动恢复');
  assert.equal(domNative.overviewPanel.children[0], domNative.otherPluginSection);
  assert.equal(domNative.overviewPanel.children[1].getAttribute('data-tiangong-root'), 'session-ctx-ovcard');
  assert.equal(domNative.overviewPanel.children[2].getAttribute('data-tiangong-root'), 'dev-servers');

  nativeSandbox.__tiangongNative.dispose();
  assert.equal(domNative.overviewPanel.children.length, 1, 'dispose 后两卡必须彻底清零且原兄弟节点无损');
  assert.equal(domNative.overviewPanel.children[0], domNative.otherPluginSection);
  assert.equal(domNative.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]'), null);

  // 场景 2：宿主不提供 createFileRoute 时自动降级为纯 DOM 覆层 + ShadowRoot 完整 UI 渲染
  const domFallback = createMinimalMockDom({
    pathname: '/c/conv-2',
    title: 'Antigravity',
    workspaceUri: 'file:///D:/Fallback'
  });
  const fbCalls = [];
  const fbSandbox = {
    document: domFallback.documentObj,
    window: domFallback.windowObj,
    location: domFallback.locationObj,
    history: domFallback.historyObj,
    localStorage: domFallback.localStorageObj,
    MutationObserver: domFallback.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => { fbCalls.push(JSON.parse(raw)); }
  };
  fbSandbox.globalThis = fbSandbox;
  vm.createContext(fbSandbox);
  vm.runInContext(buildInjectionScript('0.5.0-fallback'), fbSandbox);

  try {
    assert.equal(fbSandbox.__tiangongNative.panel.getMode(), 'fallback-overlay');
    const fbNavBtn = domFallback.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
    assert.ok(fbNavBtn);

    for (const fn of fbNavBtn.listeners.get('click') || []) {
      fn({ button: 0, preventDefault() {} });
    }
    const overlay = domFallback.body.querySelector('[data-tiangong-root="panel-overlay"]');
    assert.ok(overlay, '降级模式下点击侧栏应挂载纯 DOM 覆层');
    assert.ok(overlay.shadowRoot, '主面板应封装在 ShadowRoot 内部');
    assert.ok(overlay.shadowRoot.getElementById('global-enabled'), 'ShadowRoot 内应渲染全局总开关');
    assert.ok(overlay.shadowRoot.getElementById('weekly-soft-pct'), 'ShadowRoot 内应渲染周限额软冻结线输入框');
    assert.ok(overlay.shadowRoot.getElementById('stat-cache-hit-rate'), 'ShadowRoot 内应渲染 24h 缓存命中率统计卡');
    assert.ok(overlay.shadowRoot.getElementById('btn-update-action'), 'ShadowRoot 内应渲染更新操作按钮');
    assert.equal(fbNavBtn.getAttribute('aria-current'), 'page');
    await waitFor(() => fbCalls.some((c) => c.method === 'panel.getState'));

    // 推送 cache-stats-updated 事件应实时更新 ShadowRoot 缓存统计卡
    fbSandbox.__tiangongReceive({
      type: 'event',
      event: 'cache-stats-updated',
      payload: {
        version: 1,
        updatedAt: Date.now(),
        summary24h: { calls: 10, totalInputTokens: 500000, cacheReadTokens: 465000, hitRatePct: 93.0, unexpectedDrops: 1, unexpectedWasteUsd: 0.25, idleOrRestartDrops: 0, firstSwitchColdStarts: 0 },
        summary7d: { calls: 20, totalInputTokens: 1000000, cacheReadTokens: 915000, hitRatePct: 91.5, unexpectedDrops: 1, unexpectedWasteUsd: 0.25, idleOrRestartDrops: 0, firstSwitchColdStarts: 0 }
      }
    });
    assert.equal(overlay.shadowRoot.getElementById('stat-cache-hit-rate').textContent, '93.0%');
    assert.match(overlay.shadowRoot.getElementById('stat-cache-breakdown').textContent, /掉0 1次.*7d 91\.5%/);
    assert.equal(overlay.shadowRoot.getElementById('stat-cache-tile').classList.contains('stat-tile-warn'), true);

    // 按 Escape 关闭降级覆层
    for (const fn of domFallback.winListeners.get('keydown') || []) {
      fn({ key: 'Escape' });
    }
    assert.equal(domFallback.body.querySelector('[data-tiangong-root="panel-overlay"]'), null, '按 Escape 应关闭降级覆层');
    assert.equal(fbNavBtn.getAttribute('aria-current'), null);
  } finally {
    fbSandbox.__tiangongNative.dispose();
  }
  assert.equal(domFallback.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]'), null);
  assert.equal(domFallback.head.querySelectorAll('style[data-tiangong-style="sidebar-nav"]').length, 0);
});

test('sidecars/native-bridge 清单合规与 main.mjs 编程式启停、runtime 登记及 settings 重载联动', async () => {
  // 1. 校验 sidecar.json 无 BOM 且符合规范
  const manifestPath = new URL('../sidecars/native-bridge/sidecar.json', import.meta.url);
  const manifestBuf = readFileSync(manifestPath);
  assert.equal(
    manifestBuf[0] === 0xef && manifestBuf[1] === 0xbb && manifestBuf[2] === 0xbf,
    false,
    'sidecar.json 不应包含 UTF-8 BOM'
  );
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['main.mjs']);
  assert.equal(manifest.env.NODE_USE_ENV_PROXY, '0');
  assert.equal(manifest.restart_policy, 'always');
  assert.equal(manifest.has_web_ui, false);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);

  const entryPath = new URL('../sidecars/native-bridge/main.mjs', import.meta.url);
  assert.equal(readFileSync(entryPath, 'utf8').trim(), "import '../../dist/sidecar.mjs';");

  // 2. 启动 startSidecar 并通过真实 sidecar-client.mjs 通信验证闭环
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-sidecar-main-'));
  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      version: '0.5.0-main',
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      cdpBridgeOptions: {
        portFile: join(dataDir, 'no-port-file'),
        pollIntervalMs: 5000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    assert.equal(existsSync(handle.runtimeFile), true);
    const healthRes = await requestSidecar('/health', { dataDir });
    assert.equal(healthRes.ok, true);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.id, 'tiangong-bridge');
    assert.equal(healthRes.data.version, '0.5.0-main');
    assert.equal(healthRes.data.settingsEnabled, true);

    // 修改配置关闭 overviewPanelEnabled 并调用 /settings/reload 立即联动
    saveSettings({ modules: { devServers: { overviewPanelEnabled: false } } }, { dataDir });
    const reloadRes = await requestSidecar('/settings/reload', { method: 'POST', dataDir, body: {} });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.data.settingsEnabled, false);

    const healthAfter = await requestSidecar('/health', { dataDir });
    assert.equal(healthAfter.data.settingsEnabled, false);

    // 并发调用 reloadSettings()（先写 true 立即再写 false）应按串行链收敛到最终状态 false
    saveSettings({ modules: { devServers: { overviewPanelEnabled: true } } }, { dataDir });
    const reloadTruePromise = handle.reloadSettings();
    await Promise.resolve();
    saveSettings({ modules: { devServers: { overviewPanelEnabled: false } } }, { dataDir });
    const reloadFalsePromise = handle.reloadSettings();
    await Promise.all([reloadTruePromise, reloadFalsePromise]);

    const healthConcurrent = await requestSidecar('/health', { dataDir });
    assert.equal(healthConcurrent.data.settingsEnabled, false);

    await handle.shutdown('test-done');
    handle = null;

    assert.equal(existsSync(join(dataDir, 'runtime')), true);
    const afterStop = await requestSidecar('/health', { dataDir });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.code, 'SIDECAR_UNAVAILABLE');
  } finally {
    if (handle) {
      await handle.shutdown('finally');
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('sidebar-panel: 同版本二次注入幂等跳过，切换新版本自动 dispose 旧实例且全局监听与观察器零泄漏', async () => {
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.8.0').trim();
  const built = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('../src/sidecar/sidebar-panel.js', import.meta.url))],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_PANEL_TEMPLATE_AST__: '[]',
      __TIANGONG_PANEL_STYLES_CSS__: '""',
      __TIANGONG_LOGO_AST__: 'null'
    },
    write: false,
    minify: true
  });
  const baseSidebarCode = built.outputFiles[0].text;
  const withVersion = (ver) => baseSidebarCode.replace(
    /(['"])__TIANGONG_CLIENT_VERSION__\1/g,
    () => JSON.stringify(ver)
  );

  const dom = createMinimalMockDom({ pathname: '/c/conv-m4' });
  const unsubRecords = [];
  const makeSpyReg = (name) => () => {
    const rec = { name, called: false };
    unsubRecords.push(rec);
    return () => { rec.called = true; };
  };
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongNative: {
      active: true,
      registerCleanup: makeSpyReg('registerCleanup'),
      registerOwnNode: makeSpyReg('registerOwnNode'),
      registerSync: makeSpyReg('registerSync'),
      onEvent() { return () => {}; },
      callHost: async () => ({})
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  try {
    vm.runInContext(withVersion('0.8.0-m4-a'), sandbox);
    assert.equal(dom.winListeners.get('keydown')?.size, 1);
    assert.equal(dom.winListeners.get('resize')?.size, 1);
    assert.equal(dom.observers.length, 1);
    assert.equal(dom.observers[0].disconnected, false);
    assert.equal(sandbox.__tiangongNative.panel?.active, true);
    assert.equal(unsubRecords.length, 7);
    assert.equal(unsubRecords.every((r) => r.called === false), true);

    // 同版本号二次执行应幂等返回，不得重复注册监听或观察器
    vm.runInContext(withVersion('0.8.0-m4-a'), sandbox);
    assert.equal(dom.winListeners.get('keydown')?.size, 1);
    assert.equal(dom.winListeners.get('resize')?.size, 1);
    assert.equal(dom.observers.length, 1);
    assert.equal(dom.observers[0].disconnected, false);
    assert.equal(unsubRecords.length, 7);

    // 切换新版本号二次注入应先 dispose 旧实例（并反注册全部 7 个宿主回调）再注册新实例
    vm.runInContext(withVersion('0.8.0-m4-b'), sandbox);
    assert.equal(unsubRecords.slice(0, 7).every((r) => r.called === true), true);
    assert.equal(unsubRecords.length, 14);
    assert.equal(dom.observers[0].disconnected, true);
    assert.equal(dom.observers.length, 2);
    assert.equal(dom.observers[1].disconnected, false);
    assert.equal(dom.winListeners.get('keydown')?.size, 1);
    assert.equal(dom.winListeners.get('resize')?.size, 1);
    assert.equal(sandbox.__tiangongNative.panel?.version, '0.8.0-m4-b');
    assert.equal(sandbox.__tiangongNative.panel?.active, true);

    sandbox.__tiangongNative.panel.dispose();
    assert.equal(unsubRecords.slice(7, 14).every((r) => r.called === true), true);
  } finally {
    sandbox.__tiangongNative.panel?.dispose?.();
  }
});

test('sidebar-panel: Plugins 被包在横向行容器（group/plugin-row）内时，天工入口保持竖向独立成行不并排', async () => {
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.11.4').trim();
  const built = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('../src/sidecar/sidebar-panel.js', import.meta.url))],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_PANEL_TEMPLATE_AST__: '[]',
      __TIANGONG_PANEL_STYLES_CSS__: '""',
      __TIANGONG_LOGO_AST__: 'null'
    },
    write: false,
    minify: true
  });
  const sidebarCode = built.outputFiles[0].text.replace(
    /(['"])__TIANGONG_CLIENT_VERSION__\1/g,
    () => JSON.stringify('0.11.4-vertical-nav')
  );

  // 场景 A：存在 [data-testid="sidebar-navigation-items"] 且 a[href="/customizations"] 被包在 div.group/plugin-row 内
  const domWrapped = createMinimalMockDom({ pathname: '/c/conv-wrap' });
  domWrapped.sidebarNav.className = 'flex flex-col gap-1';
  const pluginRow = domWrapped.documentObj.createElement('div');
  pluginRow.className = 'group/plugin-row relative flex w-full items-center';
  domWrapped.sidebarNav.insertBefore(pluginRow, domWrapped.customizationsLink);
  pluginRow.appendChild(domWrapped.customizationsLink);

  const sandboxA = {
    document: domWrapped.documentObj,
    window: domWrapped.windowObj,
    location: domWrapped.locationObj,
    history: domWrapped.historyObj,
    localStorage: domWrapped.localStorageObj,
    MutationObserver: domWrapped.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongNative: {
      active: true,
      registerCleanup() { return () => {}; },
      registerOwnNode() { return () => {}; },
      registerSync() { return () => {}; },
      onEvent() { return () => {}; },
      callHost: async () => ({})
    }
  };
  sandboxA.globalThis = sandboxA;
  vm.createContext(sandboxA);

  try {
    vm.runInContext(sidebarCode, sandboxA);
    const navBtn = domWrapped.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
    assert.ok(navBtn, '应在竖向导航列表容器内挂载天工入口');
    assert.equal(navBtn.parentNode, domWrapped.sidebarNav, '天工入口必须直接挂载于 sidebar-navigation-items，不得挤进横向 pluginRow');
    assert.equal(pluginRow.children.length, 1, '横向 pluginRow 内应仅保留原生 Plugins 链接');
    assert.equal(pluginRow.children[0], domWrapped.customizationsLink);
    assert.equal(domWrapped.sidebarNav.children[0], pluginRow);
    assert.equal(domWrapped.sidebarNav.children[1], navBtn, '天工入口应紧跟 Plugins 行正下方独立成行');
    assert.equal(domWrapped.sidebarNav.children[2], domWrapped.otherNavLink);
    assert.ok(navBtn.classList.contains('w-full') && navBtn.classList.contains('px-2.5') && navBtn.classList.contains('gap-2') && navBtn.classList.contains('text-foreground'));

    // 另一插件插入两者之间后再次同步，不抢占位置
    const otherPluginEntry = domWrapped.documentObj.createElement('a');
    otherPluginEntry.setAttribute('href', '/other-plugin');
    domWrapped.sidebarNav.insertBefore(otherPluginEntry, navBtn);
    sandboxA.__tiangongNative.panel.syncSidebar();
    assert.equal(domWrapped.sidebarNav.children[1], otherPluginEntry);
    assert.equal(domWrapped.sidebarNav.children[2], navBtn);
  } finally {
    sandboxA.__tiangongNative.panel?.dispose?.();
  }

  // 场景 B：兜底路径（缺少 data-testid="sidebar-navigation-items" 时，通过横向 flex 行识别自动跳出外层竖向容器）
  const domNoTestId = createMinimalMockDom({ pathname: '/c/conv-fallback-vertical' });
  domNoTestId.sidebarNav.removeAttribute('data-testid');
  domNoTestId.sidebarNav.className = 'flex flex-col gap-1';
  const pluginRowB = domNoTestId.documentObj.createElement('div');
  pluginRowB.className = 'group/plugin-row relative flex w-full items-center';
  domNoTestId.sidebarNav.insertBefore(pluginRowB, domNoTestId.customizationsLink);
  pluginRowB.appendChild(domNoTestId.customizationsLink);

  const sandboxB = {
    document: domNoTestId.documentObj,
    window: domNoTestId.windowObj,
    location: domNoTestId.locationObj,
    history: domNoTestId.historyObj,
    localStorage: domNoTestId.localStorageObj,
    MutationObserver: domNoTestId.MutationObserver,
    getComputedStyle: (el) => {
      if (el === pluginRowB) return { display: 'flex', flexDirection: 'row' };
      if (el === domNoTestId.sidebarNav) return { display: 'flex', flexDirection: 'column' };
      return { display: 'block', flexDirection: 'row' };
    },
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongNative: {
      active: true,
      registerCleanup() { return () => {}; },
      registerOwnNode() { return () => {}; },
      registerSync() { return () => {}; },
      onEvent() { return () => {}; },
      callHost: async () => ({})
    }
  };
  sandboxB.globalThis = sandboxB;
  vm.createContext(sandboxB);

  try {
    vm.runInContext(sidebarCode, sandboxB);
    const navBtnB = domNoTestId.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
    assert.ok(navBtnB, '无 data-testid 时也应成功挂载天工入口');
    assert.equal(navBtnB.parentNode, domNoTestId.sidebarNav, '应识别横向 flex 行并跳出至外层竖向容器');
    assert.equal(pluginRowB.children.length, 1);
    assert.equal(domNoTestId.sidebarNav.children[0], pluginRowB);
    assert.equal(domNoTestId.sidebarNav.children[1], navBtnB);
  } finally {
    sandboxB.__tiangongNative.panel?.dispose?.();
  }
});

test('release-notes-modal & bridge: 更新后主窗口自动弹出、多版本切换、已读同步关闭与面板随时查看近期版本', async () => {
  const sidebarCode = readFileSync(new URL('../dist/sidebar-panel.js', import.meta.url), 'utf8');
  const root = mkdtempSync(join(tmpdir(), 'tg-rn-bridge-'));
  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });

  const changelogMd = [
    '# 更新日志',
    '',
    '## v1.0.0（2026-12-10）',
    '### 新增与增强',
    '- **取消跨大版本限制**：支持 `1.0.0` 空闲自动热更新',
    '  - 子项说明验证嵌套列表渲染',
    '',
    '## v0.16.0（2026-12-09）',
    '### 新增与增强',
    '- 更新完成后主窗口自动弹出更新说明',
    '',
    '## v0.15.0（2026-12-08）',
    '### 修复与调整',
    '- 移除无条件 SessionStart 广播'
  ].join('\n');
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.0.0' }), 'utf8');
  writeFileSync(join(pluginRoot, 'CHANGELOG.md'), changelogMd, 'utf8');
  writeFileSync(
    join(dataDir, 'update-state.json'),
    JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'completed',
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      lastUpdatedAt: 1_800_000_000_000,
      lastSeenReleaseNotesVersion: '0.15.0',
      pendingReleaseNotes: {
        fromVersion: '0.15.0',
        toVersion: '1.0.0',
        updatedAt: 1_800_000_000_000,
        source: 'auto',
        releaseUrl: 'https://github.com/jlxzl/TianGong/releases/tag/v1.0.0',
        notes: 'fallback',
        sidecarNotice: '存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效',
        needsManualRefresh: false
      }
    }),
    'utf8'
  );

  // 1. 验证 cdp-bridge 的 panel.getReleaseNotes / panel.ackUpdateNotes RPC
  const bridge = createCdpBridge({
    dataDir,
    appDataDir: join(root, 'empty-app-data'),
    pluginRoot,
    version: '1.0.0',
    supervisor: {
      listAllRunning: () => [],
      hasRunningServers: () => false
    },
    getSettings: () => ({ enabled: true, autoUpdate: { repository: 'jlxzl/TianGong' } })
  });

  try {
    const notesPayload = await bridge.dispatchRpc('panel.getReleaseNotes', { limit: 12 });
    assert.equal(notesPayload.currentVersion, '1.0.0');
    assert.equal(notesPayload.entries.length, 3);
    assert.deepEqual(notesPayload.highlightVersions, ['1.0.0', '0.16.0']);
    assert.equal(notesPayload.pendingReleaseNotes?.fromVersion, '0.15.0');
    assert.equal(notesPayload.pendingReleaseNotes?.toVersion, '1.0.0');

    // 2. 在真实打包后的 sidebar-panel.js 中模拟宿主推送 update-state-changed -> 自动弹出主窗口 Shadow DOM 浮层
    const dom = createMinimalMockDom({ pathname: '/c/conv-rn' });
    const eventListeners = new Set();
    const rpcLog = [];
    const sandbox = {
      document: dom.documentObj,
      window: dom.windowObj,
      location: dom.locationObj,
      history: dom.historyObj,
      localStorage: dom.localStorageObj,
      MutationObserver: dom.MutationObserver,
      navigator: {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
      __tiangongNative: {
        active: true,
        registerCleanup() { return () => {}; },
        registerOwnNode() { return () => {}; },
        registerSync() { return () => {}; },
        onEvent(fn) {
          eventListeners.add(fn);
          return () => eventListeners.delete(fn);
        },
        callHost: async (method, params) => {
          rpcLog.push({ method, params });
          return bridge.dispatchRpc(method, params || {});
        }
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    try {
      vm.runInContext(sidebarCode, sandbox);
      const stBefore = await bridge.dispatchRpc('panel.getState', {});
      assert.equal(stBefore.updateState.pendingReleaseNotes?.toVersion, '1.0.0');

      // 推送 update-state-changed 事件，主窗口无需点开天工面板即直接弹出更新说明
      for (const fn of eventListeners) {
        fn('update-state-changed', { updateState: stBefore.updateState });
      }

      await waitFor(() => {
        const host = dom.body.querySelector('[data-tiangong-root="release-notes-modal"]');
        const dlg = host?.shadowRoot?.querySelector('dialog');
        return Boolean(dlg && dlg.open && host.shadowRoot.querySelector('.tg-rn-ver-item'));
      });

      const modalHost = dom.body.querySelector('[data-tiangong-root="release-notes-modal"]');
      const modalShadow = modalHost.shadowRoot;
      assert.equal(modalShadow.getElementById('tg-rn-title').textContent, '天工已更新至 v1.0.0');
      assert.match(modalShadow.querySelector('.tg-rn-notice').textContent, /存在运行中的开发服务/);
      assert.equal(modalShadow.querySelector('.tg-rn-notice').hasAttribute('hidden'), false);

      // 跨 0.15.0 -> 1.0.0 跨越 2 版，左侧应包含「本次升级汇总」+ 3 个近期版本共 4 项
      const verBtns = modalShadow.querySelectorAll('.tg-rn-ver-item');
      assert.equal(verBtns.length, 4);
      assert.match(verBtns[0].textContent, /本次升级汇总/);
      assert.match(modalShadow.querySelector('.tg-rn-content').textContent, /取消跨大版本限制/);
      assert.match(modalShadow.querySelector('.tg-rn-content').textContent, /更新完成后主窗口自动弹出更新说明/);

      // 切换到历史版本 v0.15.0 查看说明
      const v015Btn = verBtns.find((b) => b.getAttribute('data-version-key') === '0.15.0');
      assert.ok(v015Btn);
      for (const fn of v015Btn.listeners.get('click') || []) fn({});
      assert.match(modalShadow.querySelector('.tg-rn-content').textContent, /移除无条件 SessionStart 广播/);

      // 点击「知道了」关闭浮层并触发 panel.ackUpdateNotes 落盘已读
      const primaryBtn = modalShadow.querySelector('.tg-rn-btn-primary');
      assert.equal(primaryBtn.textContent, '知道了');
      for (const fn of primaryBtn.listeners.get('click') || []) fn({});

      await waitFor(() => rpcLog.some((c) => c.method === 'panel.ackUpdateNotes'));
      assert.equal(modalShadow.querySelector('dialog').open, false);

      const stAfterAck = await bridge.dispatchRpc('panel.getState', {});
      assert.equal(stAfterAck.updateState.pendingReleaseNotes, null);
      assert.equal(stAfterAck.updateState.lastSeenReleaseNotesVersion, '1.0.0');

      // 3. 验证打开天工面板并点击「更新说明」按钮可随时查看近期版本（history 模式，关闭不触发 ack）
      const navBtn = dom.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
      for (const fn of navBtn.listeners.get('click') || []) {
        fn({ button: 0, preventDefault() {} });
      }
      const overlay = dom.body.querySelector('[data-tiangong-root="panel-overlay"]');
      const viewChangelogBtn = overlay.shadowRoot.getElementById('btn-view-changelog');
      assert.ok(viewChangelogBtn, '设置 › 系统与关于 必须渲染「更新说明」入口按钮');

      const ackCountBeforeHistory = rpcLog.filter((c) => c.method === 'panel.ackUpdateNotes').length;
      for (const fn of viewChangelogBtn.listeners.get('click') || []) fn({});
      await waitFor(() => modalShadow.querySelector('dialog').open && modalShadow.getElementById('tg-rn-title').textContent === '天工近期版本更新说明');
      assert.equal(modalShadow.querySelector('.tg-rn-btn-primary').textContent, '关闭');
      for (const fn of modalShadow.querySelector('.tg-rn-btn-primary').listeners.get('click') || []) fn({});
      assert.equal(modalShadow.querySelector('dialog').open, false);
      assert.equal(rpcLog.filter((c) => c.method === 'panel.ackUpdateNotes').length, ackCountBeforeHistory);

      // 4. 模拟另一窗口已读广播（pendingReleaseNotes: null）自动关闭本窗口未读弹窗且不重复 ack
      for (const fn of eventListeners) {
        fn('update-state-changed', {
          updateState: {
            status: 'completed',
            currentVersion: '1.0.0',
            pendingReleaseNotes: { fromVersion: '0.16.0', toVersion: '1.0.0', source: 'auto' }
          }
        });
      }
      await waitFor(() => modalShadow.querySelector('dialog').open);
      for (const fn of eventListeners) {
        fn('update-state-changed', {
          updateState: {
            status: 'completed',
            currentVersion: '1.0.0',
            pendingReleaseNotes: null,
            lastSeenReleaseNotesVersion: '1.0.0'
          }
        });
      }
      assert.equal(modalShadow.querySelector('dialog').open, false, '收到其他窗口已读广播应自动关闭 whats-new 弹窗');
      assert.equal(rpcLog.filter((c) => c.method === 'panel.ackUpdateNotes').length, ackCountBeforeHistory, '被动同步关闭不得重复调用 ackUpdateNotes');

      // 5. Major-3 回归：真实 Chromium 异步 close 事件晚于紧随其后的 open() 到达时不得破坏新弹窗状态
      const rnDlg = modalShadow.querySelector('dialog');
      const origClose = rnDlg.close.bind(rnDlg);
      let deferredCloseListeners = null;
      rnDlg.close = () => {
        rnDlg.open = false;
        deferredCloseListeners = [...(rnDlg.listeners.get('close') || [])];
      };
      try {
        await sandbox.__tiangongNative.panel.openReleaseNotes({ mode: 'history' });
        assert.equal(rnDlg.open, true);
        // 关闭并立刻重新打开
        for (const fn of modalShadow.querySelector('.tg-rn-btn-primary').listeners.get('click') || []) fn({});
        assert.equal(rnDlg.open, false);
        await sandbox.__tiangongNative.panel.openReleaseNotes({ mode: 'history' });
        assert.equal(rnDlg.open, true);
        // 触发前一次关闭遗留的迟到异步 close 事件
        for (const fn of deferredCloseListeners || []) fn({ target: rnDlg });
        assert.equal(rnDlg.open, true, '迟到的异步 close 事件不得误伤新打开的浮层');
        // 关闭新打开的浮层仍可正常收口
        for (const fn of modalShadow.querySelector('.tg-rn-btn-primary').listeners.get('click') || []) fn({});
        assert.equal(rnDlg.open, false);
      } finally {
        rnDlg.close = origClose;
      }

      // 6. Minor-3 回归：弹窗打开期间按 Escape 不得误关底层 fallbackOverlay；顶栏 #header-version 点击按有无新版分流
      assert.ok(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), '此时面板覆层应保持打开');
      const headerVerBtn = overlay.shadowRoot.getElementById('header-version');
      assert.ok(headerVerBtn);
      // 6a. 无待装新版时点击顶栏版本号 -> 直接打开更新说明浮层
      for (const fn of headerVerBtn.listeners.get('click') || []) fn({});
      await waitFor(() => modalShadow.querySelector('dialog').open);
      // 按 Escape 不得关闭底层 panel-overlay
      for (const fn of dom.winListeners.get('keydown') || []) fn({ key: 'Escape' });
      assert.ok(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), '更新说明浮层打开时按 Escape 不得误关底层面板覆层');
      for (const fn of modalShadow.querySelector('.tg-rn-btn-primary').listeners.get('click') || []) fn({});
      assert.equal(modalShadow.querySelector('dialog').open, false);

      // 6b. 有待装新版时点击顶栏版本号 -> 跳转设置 › 系统与关于，不打开更新说明浮层
      for (const fn of eventListeners) {
        fn('update-state-changed', {
          updateState: {
            status: 'available',
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            canInstall: true,
            pendingReleaseNotes: null
          }
        });
      }
      for (const fn of headerVerBtn.listeners.get('click') || []) fn({});
      assert.equal(modalShadow.querySelector('dialog').open, false, '有待装新版时点击顶栏版本号应前往系统与关于而非弹历史说明');
      assert.equal(overlay.shadowRoot.getElementById('tab-settings').getAttribute('aria-selected'), 'true');
      assert.equal(overlay.shadowRoot.getElementById('sec-settings-about').hasAttribute('hidden'), false);
    } finally {
      sandbox.__tiangongNative.panel?.dispose?.();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar main.mjs: update-state.json 指纹监听变动即推送 update-state-changed 且无变动不重复广播', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-sidecar-upd-watch-'));
  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.0.0' }), 'utf8');
  writeFileSync(join(pluginRoot, 'CHANGELOG.md'), '## v1.0.0（2026-12-10）\n- 测试更新说明\n', 'utf8');

  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      pluginRoot,
      version: '1.0.0',
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 100,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      disableSessionSearch: true,
      cdpBridgeOptions: {
        portFile,
        env: {},
        pollIntervalMs: 100,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    await waitFor(() =>
      mockCdp.receivedCommands.some(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          String(c.params?.expression || '').includes('"event":"settings-changed"')
      )
    );
    const countUpdateBroadcasts = () =>
      mockCdp.receivedCommands.filter(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          String(c.params?.expression || '').includes('"event":"update-state-changed"')
      ).length;

    const beforeCount = countUpdateBroadcasts();

    // 模拟后台 MCP 进程完成静默热更新并落盘 update-state.json
    writeFileSync(
      join(dataDir, 'update-state.json'),
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'completed',
        currentVersion: '1.0.0',
        latestVersion: '1.0.0',
        lastUpdatedAt: Date.now(),
        lastSeenReleaseNotesVersion: '0.16.0',
        pendingReleaseNotes: {
          fromVersion: '0.16.0',
          toVersion: '1.0.0',
          updatedAt: Date.now(),
          source: 'auto',
          notes: '测试更新说明'
        }
      }),
      'utf8'
    );

    await waitFor(() => countUpdateBroadcasts() > beforeCount);
    const afterFirst = countUpdateBroadcasts();
    assert.equal(afterFirst, beforeCount + 1, 'update-state.json 变动应立即广播 1 次 update-state-changed');

    // 等待超过 3 个轮询周期（>350ms），文件未再变动时绝不可重复广播风暴
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(countUpdateBroadcasts(), afterFirst, 'update-state.json 无新变动时不得重复广播');
  } finally {
    if (handle) await handle.shutdown('test-done');
    await mockCdp.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('release-notes & multi-script v0.17 暗病回归: 输入态延迟弹窗不抢焦点、捕获期 Escape/Ctrl+Alt+K 让权与 applyUpdate 不提前闪弹', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-rn-v017-'));
  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.0.0' }), 'utf8');
  writeFileSync(join(pluginRoot, 'CHANGELOG.md'), [
    '## v1.0.0（2026-12-09）',
    '',
    '### 新增与增强',
    '- 测试多脚本协同让权与防抢焦点',
    ''
  ].join('\n'), 'utf8');

  writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify({
    forkOrigin: FORK_ORIGIN,
    status: 'completed',
    currentVersion: '1.0.0',
    latestVersion: '1.0.0',
    lastUpdatedAt: Date.now(),
    lastSeenReleaseNotesVersion: '0.16.0',
    pendingReleaseNotes: {
      fromVersion: '0.16.0',
      toVersion: '1.0.0',
      updatedAt: Date.now(),
      source: 'auto',
      notes: '### 新增与增强\n- Fallback markdown test'
    }
  }), 'utf8');

  const supervisor = createServerSupervisor({ dataDir });
  let restartRequestedCount = 0;
  let stateWrittenCount = 0;
  const bridge = createCdpBridge({
    dataDir,
    pluginRoot,
    version: '1.0.0',
    supervisor,
    portFile: join(dataDir, 'no-port-file'),
    onRequestSelfRestart: () => { restartRequestedCount += 1; },
    onUpdateStateWritten: () => { stateWrittenCount += 1; }
  });

  try {
    // 1) 确认 ackUpdateNotes 会通知 onUpdateStateWritten 刷新指纹防 2s 轮询重复广播
    const ackRes = await bridge.dispatchRpc('panel.ackUpdateNotes', { version: '1.0.0' });
    assert.equal(ackRes.updateState.lastSeenReleaseNotesVersion, '1.0.0');
    assert.equal(stateWrittenCount, 1);

    // 2) 验证 overview-client.js 与 session-tabs.js 的 Escape / Ctrl+Alt+K 让权函数均在源码中就位且无语法错误
    const stSrc = readFileSync(new URL('../src/sidecar/session-tabs.js', import.meta.url), 'utf8');
    const ovSrc = readFileSync(new URL('../src/sidecar/overview-client.js', import.meta.url), 'utf8');
    const spSrc = readFileSync(new URL('../src/sidecar/sidebar-panel.js', import.meta.url), 'utf8');
    assert.match(stSrc, /hasOpenTopReleaseNotesModal/);
    assert.match(ovSrc, /release-notes-modal/);
    assert.match(spSrc, /getActiveEditableElement/);
    assert.match(spSrc, /scheduleWhatsNewAfterTyping/);

    // 3) 沙箱测试 sidebar-panel：用户聚焦 textarea 时收到 whats-new 必须延后弹出；失焦后弹出且焦点落在 dialog 而非确认按钮
    const dom = createMinimalMockDom({ pathname: '/c/conv-rn-v017', title: 'Antigravity' });
    const textarea = dom.documentObj.createElement('textarea');
    dom.body.appendChild(textarea);
    dom.documentObj.activeElement = textarea;

    const eventListeners = new Set();
    const sandbox = {
      document: dom.documentObj,
      window: dom.windowObj,
      location: dom.locationObj,
      history: dom.historyObj,
      localStorage: dom.localStorageObj,
      MutationObserver: dom.MutationObserver,
      navigator: {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
      __tiangongNative: {
        active: true,
        callHost: async (method, params) => {
          if (method === 'panel.openExternalUrl') {
            throw new Error('模拟外部链接打开失败');
          }
          return bridge.dispatchRpc(method, params || {});
        },
        onEvent: (fn) => {
          eventListeners.add(fn);
          return () => eventListeners.delete(fn);
        }
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const panelBundle = readFileSync(new URL('../dist/sidebar-panel.js', import.meta.url), 'utf8');
    vm.runInContext(panelBundle, sandbox);

    try {
      // 触发 whats-new 事件，此时用户正在 textarea 内打字 -> 必须暂缓不弹出
      for (const fn of eventListeners) {
        fn('update-state-changed', {
          updateState: {
            status: 'completed',
            currentVersion: '1.0.0',
            pendingReleaseNotes: { fromVersion: '0.16.0', toVersion: '1.0.0', source: 'auto' }
          }
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      const modalHostBefore = dom.body.querySelector('[data-tiangong-root="release-notes-modal"]');
      assert.equal(Boolean(modalHostBefore?.shadowRoot?.querySelector('dialog')?.open), false, '用户正在输入框打字时不得立即弹 whats-new 抢焦点');

      // 用户失焦离开输入框 -> 触发 textarea blur 立即弹出 whats-new，且焦点不能落在「知道了」按钮上
      dom.documentObj.activeElement = dom.body;
      for (const fn of textarea.listeners.get('blur') || []) fn({ target: textarea });

      await waitFor(() => {
        const sr = dom.body.querySelector('[data-tiangong-root="release-notes-modal"]')?.shadowRoot;
        return Boolean(sr?.querySelector('dialog')?.open && sr?.querySelector('.tg-rn-foot-meta')?.textContent?.includes('已展示近'));
      });
      const modalShadow = dom.body.querySelector('[data-tiangong-root="release-notes-modal"]').shadowRoot;
      const dlg = modalShadow.querySelector('dialog');
      const primaryBtn = modalShadow.querySelector('.tg-rn-btn-primary');
      assert.equal(dlg.open, true);
      assert.equal(dlg.getAttribute('tabindex'), '-1');
      assert.equal(primaryBtn.hasAttribute('autofocus'), false, '确认按钮不得带 autofocus 防止用户连按 Enter/Space 误关');

      // 点击「查看全部发布」失败时在页脚显示错误反馈而非静默无反应
      const githubBtn = modalShadow.querySelector('.tg-rn-btn-ghost');
      assert.ok(githubBtn);
      for (const fn of githubBtn.listeners.get('click') || []) fn({});
      await waitFor(() => modalShadow.querySelector('.tg-rn-foot-meta')?.textContent?.includes('无法打开外部链接'));
      assert.equal(modalShadow.querySelector('.tg-rn-foot-meta').classList.contains('is-error'), true);
    } finally {
      sandbox.__tiangongNative.panel?.dispose?.();
    }
    assert.equal(restartRequestedCount, 0);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar main.mjs: 演进后台循环自动归并 pending-signals、消费记忆反馈、桥接记忆与索引重建并支持开关热恢复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-sidecar-evo-loop-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const claudeConfigDir = join(root, 'claude-config');
  const claudeProjectsDir = join(claudeConfigDir, 'projects');
  const wsDir = join(root, 'workspace-main');
  const claudeProjectKey = encodeClaudeProjectPath(wsDir);
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain', 'conv-evo-1', '.system_generated', 'logs'), { recursive: true });
  mkdirSync(join(claudeProjectsDir, claudeProjectKey, 'memory'), { recursive: true });
  mkdirSync(join(wsDir, '.tiangong'), { recursive: true });
  mkdirSync(join(wsDir, 'docs'), { recursive: true });

  writeFileSync(
    join(wsDir, '.tiangong', 'policy.json'),
    JSON.stringify({ version: 1, stackTags: ['dotnet'] }, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(wsDir, 'CLAUDE.md'),
    '# 项目规范\n\n修改 `src/core/sample.mjs` 前先运行定向单元测试确保零回归。\n',
    'utf8'
  );
  writeFileSync(
    join(wsDir, 'docs', 'review-checklist.md'),
    '# 审查清单\n\n- 严禁在异步循环中同步阻塞读写大文件。\n',
    'utf8'
  );
  writeFileSync(
    join(wsDir, '.tiangong', 'memory.json'),
    JSON.stringify({
      version: 1,
      entries: [
        { title: '仓库共享经验一', guidance: '修改 sample 前先跑定向单测。', category: 'lesson', keywords: ['sample'] },
        { title: '仓库共享经验二', guidance: '异步循环中不得同步阻塞读写大文件。', category: 'lesson' }
      ]
    }, null, 2) + '\n',
    'utf8'
  );
  // 开启 Claude 项目记忆导入（默认关闭）
  updateTiangongConfig({ imports: { claude: { enabled: true } } }, resolveTiangongHomeForData(dataDir));
  writeFileSync(
    join(claudeProjectsDir, claudeProjectKey, 'session.jsonl'),
    JSON.stringify({ type: 'user', cwd: wsDir, timestamp: new Date().toISOString() }) + '\n',
    'utf8'
  );
  writeFileSync(
    join(claudeProjectsDir, claudeProjectKey, 'memory', 'tip.md'),
    '---\nname: 外部导入经验\ndescription: Sidecar 自动导入外部记忆\ntype: project\n---\n\n确保 `memory-index.json` 在启动后即可读取。\n',
    'utf8'
  );

  const convTs = new Date().toISOString();
  writeFileSync(
    join(appDataDir, 'brain', 'conv-evo-1', '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: convTs,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', cwd: wsDir } }]
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: convTs,
        content: 'Command exited with code 1\nError: assertion failed at sample.test.mjs'
      })
    ].join('\n') + '\n',
    'utf8'
  );

  const wsHash = workspaceHash(wsDir);
  upsertProjectMemory(
    {
      scope: 'stack',
      workspaceHash: '',
      stackTag: 'dotnet',
      sourceType: 'native',
      category: 'stack_rule',
      title: 'Dotnet 共享规范',
      guidance: '保持 UTF-8 无 BOM 编码与异步异常边界。',
      keywords: ['dotnet', 'utf8']
    },
    { dataDir }
  );

  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir,
      workspaceRoots: [wsDir],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      evolutionInitialDelayMs: 10,
      evolutionMergeIntervalMs: 40,
      evolutionCollectIntervalMs: 40,
      evolutionBridgeIntervalMs: 40,
      evolutionPruneIntervalMs: 60_000,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      cdpBridgeOptions: {
        portFile: missingPortFile,
        pollIntervalMs: 60_000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    // 工具的 cwd 不证明会话归属。没有宿主摘要时先看到待判记录，再模拟摘要到达。
    await waitFor(() => {
      if (!existsSync(getEvolutionDbPath(dataDir))) return false;
      const db = openEvolutionDb({ dataDir, readOnly: true });
      try {
        if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE name='evolve_pending_signals'").get()) return false;
        return !!db.prepare("SELECT 1 FROM evolve_pending_signals WHERE conversation_id='conv-evo-1'").get();
      } finally { db?.close(); }
    }, 6000, 25);
    assert.equal(getEvolutionSummary({ dataDir }).signalsTotal, 0);
    const summaries = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT)');
      summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
        .run('conv-evo-1', 'project-evo', pathToFileURL(wsDir).href);
    } finally { summaries.close(); }
    await waitFor(() => {
      const mems = listProjectMemories({ dataDir, workspaceHash: wsHash, status: 'active' });
      const idx = readMemoryIndex(wsHash, { dataDir });
      const sum = getEvolutionSummary({ dataDir });
      return mems.length >= 3 && idx && idx.entries.length >= 4 && sum.signalsTotal >= 1;
    }, 6000, 25);
    assert.equal(getEvolutionSummary({ dataDir, workspaceHash: wsHash }).signalsTotal, 1);

    const bridgedMems = listProjectMemories({ dataDir, workspaceHash: wsHash, status: 'active' });
    assert.ok(bridgedMems.some((m) => m.sourceType === 'external'), '开启导入后 Claude 项目记忆应以外部记忆只读导入');
    assert.equal(bridgedMems.filter((m) => m.scope === 'project_shared' && m.sourceType === 'native').length, 2);
    assert.equal(bridgedMems.some((m) => /审查清单|项目规范|异步循环中同步阻塞/.test(m.title)), false, '审查清单与 CLAUDE.md 不得同步为记忆');

    // 验证每日裁剪节流（evolutionPruneIntervalMs=60s 内不重复裁剪，跨过间隔后触发下一次裁剪）
    const pruneAtFirst = handle.getEvolutionStatus().lastPruneAt;
    assert.ok(pruneAtFirst > 0, '首轮维护应记录上次裁剪时间戳');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(handle.getEvolutionStatus().lastPruneAt, pruneAtFirst, '节流窗口内不得重复执行裁剪');
    await handle.runEvolutionMaintenanceOnce({ now: pruneAtFirst + 65_000 });
    assert.equal(handle.getEvolutionStatus().lastPruneAt, pruneAtFirst + 65_000, '跨过节流窗口后应执行裁剪');

    const initialIndex = readMemoryIndex(wsHash, { dataDir });
    assert.ok(initialIndex.entries.some((e) => e.scope === 'stack' && e.stackTag === 'dotnet'));

    const suggestions = handle.getLightModeSuggestions();
    assert.equal(suggestions[wsHash]?.shouldSuggest, true);
    assert.equal(suggestions[wsHash]?.code, 'no_git');
    // 绝不自动改写配置文件
    const repoCfgRaw = JSON.parse(readFileSync(join(wsDir, '.tiangong', 'policy.json'), 'utf8'));
    assert.equal(repoCfgRaw.profile, undefined);

    // 1) Hook 追加 pending-signals.jsonl（含 cmd_fail + memory_hit + #memory-stale）
    const targetMem = bridgedMems[0];
    const baseTs = Date.now();
    appendPendingSignal({
      type: 'cmd_fail',
      signalType: 'cmd_fail',
      conversationId: 'conv-hook-1',
      workspaceHash: wsHash,
      target: 'node --test',
      fingerprint: 'fp_hook_fail_1',
      ts: baseTs
    }, { dataDir });
    appendPendingSignal({
      type: 'memory_hit',
      signalType: 'memory_hit',
      conversationId: 'conv-hook-1',
      workspaceHash: wsHash,
      target: String(targetMem.id),
      payload: { ids: [targetMem.id] },
      ts: baseTs + 1
    }, { dataDir });
    appendPendingSignal({
      type: 'user_correction',
      signalType: 'user_correction',
      conversationId: 'conv-hook-1',
      workspaceHash: wsHash,
      target: '#memory-stale',
      payload: { tag: '#memory-stale', ids: [targetMem.id] },
      ts: baseTs + 2
    }, { dataDir });

    const expectedSize = readFileSync(getPendingSignalsPath(dataDir)).length;
    await waitFor(() => {
      const offsetPath = getPendingOffsetPath(dataDir);
      if (!existsSync(offsetPath)) return false;
      const offDoc = JSON.parse(readFileSync(offsetPath, 'utf8'));
      const refreshed = listProjectMemories({ dataDir, workspaceHash: wsHash }).find((m) => m.id === targetMem.id);
      return offDoc.offset === expectedSize && refreshed?.status === 'stale';
    }, 6000, 25);

    const updatedTargetMem = listProjectMemories({ dataDir, workspaceHash: wsHash }).find((m) => m.id === targetMem.id);
    assert.equal(updatedTargetMem.hitCount >= 1, true);
    assert.ok(updatedTargetMem.lastHitMs > 0);
    assert.equal(updatedTargetMem.status, 'stale');

    const indexAfterStale = readMemoryIndex(wsHash, { dataDir });
    assert.equal(indexAfterStale.entries.some((e) => e.id === targetMem.id), false);
    assert.equal(indexAfterStale.entries.some((e) => e.scope === 'stack' && e.stackTag === 'dotnet'), true);

    // 2) 关闭 evolution.enabled 时跳过当轮但不拆定时骨架，热恢复开启后自动继续归并
    saveSettings({ modules: { quotaGuard: { evolution: { enabled: false } } } }, { dataDir });
    await handle.reloadSettings();
    assert.equal(handle.getEvolutionStatus().enabled, false);

    appendPendingSignal({
      type: 'cmd_fail',
      signalType: 'cmd_fail',
      conversationId: 'conv-hook-disabled',
      workspaceHash: wsHash,
      target: 'npm run lint',
      fingerprint: 'fp_disabled_wait',
      ts: baseTs + 500
    }, { dataDir });

    await new Promise((r) => setTimeout(r, 140));
    const offsetWhileDisabled = JSON.parse(readFileSync(getPendingOffsetPath(dataDir), 'utf8')).offset;
    assert.equal(offsetWhileDisabled, expectedSize, 'evolution.enabled=false 时应跳过本轮归并');

    saveSettings({ modules: { quotaGuard: { evolution: { enabled: true } } } }, { dataDir });
    await handle.reloadSettings();
    const expectedResumedSize = readFileSync(getPendingSignalsPath(dataDir)).length;
    await waitFor(() => {
      const offDoc = JSON.parse(readFileSync(getPendingOffsetPath(dataDir), 'utf8'));
      return offDoc.offset === expectedResumedSize;
    }, 6000, 25);

    const db = openEvolutionDb({ dataDir, readOnly: true });
    try {
      const row = db.prepare("SELECT fingerprint FROM friction_signals WHERE fingerprint = 'fp_disabled_wait'").get();
      assert.equal(row?.fingerprint, 'fp_disabled_wait');
    } finally {
      db?.close();
    }
  } finally {
    if (handle) {
      await handle.shutdown('test-done');
    }
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar main.mjs: CLI 持独占锁跳过归并与桥接且释放后恢复，并验证工作区切换与 stop() 零残留句柄', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-sidecar-evo-lock-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const claudeConfigDir = join(root, 'claude-config');
  const wsDir1 = join(root, 'ws-one');
  const wsDir2 = join(root, 'ws-two');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  mkdirSync(join(wsDir1, 'docs'), { recursive: true });
  mkdirSync(join(wsDir2, 'docs'), { recursive: true });

  const writeRepoMemory = (dir, entries) => {
    mkdirSync(join(dir, '.tiangong'), { recursive: true });
    writeFileSync(join(dir, '.tiangong', 'memory.json'), JSON.stringify({ version: 1, entries }, null, 2) + '\n', 'utf8');
  };
  writeRepoMemory(wsDir1, [
    { title: '仓库一经验甲', guidance: '独占锁期间不得推进同步状态。', category: 'lesson' },
    { title: '仓库一经验乙', guidance: '检查锁避让路径是否幂等。', category: 'lesson' }
  ]);
  writeFileSync(join(wsDir1, 'docs', 'review-checklist.md'), '- 检查锁避让路径是否幂等。\n', 'utf8');
  writeRepoMemory(wsDir2, [{ title: '仓库二经验', guidance: '工作区切换配置后应自动触发同步。', category: 'lesson' }]);

  const wsHash1 = workspaceHash(wsDir1);
  const wsHash2 = workspaceHash(wsDir2);

  // 先由 CLI 持有独占锁，再写入待归并信号
  const lockHandle = acquireExclusiveLock({ dataDir });
  assert.equal(lockHandle.acquired, true);

  appendPendingSignal({
    type: 'cmd_fail',
    signalType: 'cmd_fail',
    conversationId: 'conv-lock-1',
    workspaceHash: wsHash1,
    target: 'dotnet build',
    fingerprint: 'fp_lock_recover_1',
    ts: Date.now()
  }, { dataDir });

  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir,
      workspaceRoots: [wsDir1],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      evolutionInitialDelayMs: 10,
      evolutionMergeIntervalMs: 40,
      evolutionCollectIntervalMs: 40,
      evolutionBridgeIntervalMs: 40,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      cdpBridgeOptions: {
        portFile: missingPortFile,
        pollIntervalMs: 60_000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    const lockedRun = await handle.runEvolutionMaintenanceOnce();
    assert.equal(lockedRun.ok, true);
    assert.equal(lockedRun.reason, 'exclusive_lock');

    // 等待若干轮短周期，确认持锁期间不崩溃且绝不写库、绝不推进状态
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(existsSync(getPendingOffsetPath(dataDir)), false, '持独占锁期间不得生成 pending-signals.offset.json');
    assert.equal(existsSync(getRepoMemorySyncStatePath(wsHash1, dataDir)), false, '持独占锁期间不得推进仓库共享经验同步状态');
    assert.equal(existsSync(getMemoryIndexPath(wsHash1, dataDir)), false, '持独占锁期间不得落盘 memory-index.json');
    assert.equal(existsSync(getEvolutionDbPath(dataDir)), false, '持独占锁期间不得新建或写入 evolution.db');

    const healthRes = await requestSidecar('/health', { dataDir });
    assert.equal(healthRes.ok, true, '遇 CLI 独占锁跳过时 Sidecar 必须保持健康运行');

    // 释放独占锁后，下一轮自动恢复归并与桥接落库
    assert.equal(releaseExclusiveLock(lockHandle), true);

    await waitFor(() => {
      const offsetReady = existsSync(getPendingOffsetPath(dataDir));
      const bridgeReady = existsSync(getRepoMemorySyncStatePath(wsHash1, dataDir));
      const idx = readMemoryIndex(wsHash1, { dataDir });
      const sum = getEvolutionSummary({ dataDir });
      return offsetReady && bridgeReady && Boolean(idx && idx.entries.length >= 2) && sum.signalsTotal >= 1;
    }, 6000, 25);

    // 验证通过控制面工作区变更通知触发新工作区 wsDir2 桥接
    const cfgRes = await requestSidecar('/servers/configure', {
      method: 'POST',
      dataDir,
      body: {
        workspaceRoot: wsDir2,
        target: 'private',
        config: {
          name: 'demo-web',
          runtimeExecutable: 'node',
          runtimeArgs: ['-e', 'setTimeout(()=>{},1000)'],
          port: 43123
        }
      }
    });
    assert.equal(cfgRes.ok, true);

    await waitFor(() => {
      const mems2 = listProjectMemories({ dataDir, workspaceHash: wsHash2, status: 'active' });
      const idx2 = readMemoryIndex(wsHash2, { dataDir });
      return mems2.length >= 1 && Boolean(idx2 && idx2.entries.length >= 1);
    }, 6000, 25);

    // 验证从 state/*.json 中观测到的真实工作区也会自动纳入桥接与索引重建
    const wsDir3 = join(root, 'ws-three-from-state');
    mkdirSync(wsDir3, { recursive: true });
    writeRepoMemory(wsDir3, [{ title: '仓库三经验', guidance: '通过 state 观测工作区自动生成索引。', category: 'lesson' }]);
    mkdirSync(join(dataDir, 'state'), { recursive: true });
    writeFileSync(
      join(dataDir, 'state', 'conv-state-ws.json'),
      JSON.stringify({
        keys: {
          'conv-state-ws::blueprintBinding': {
            workspaceRoot: wsDir3,
            ts: Date.now()
          }
        }
      }),
      'utf8'
    );
    const wsHash3 = workspaceHash(wsDir3);
    await handle.runEvolutionMaintenanceOnce();
    const mems3 = listProjectMemories({ dataDir, workspaceHash: wsHash3, status: 'active' });
    const idx3 = readMemoryIndex(wsHash3, { dataDir });
    assert.ok(mems3.length >= 1);
    assert.ok(idx3 && idx3.entries.length >= 1);

    // 验证 stop() / shutdown() 后定时器彻底停止，不继续消费新追加的信号
    const offsetBeforeStop = JSON.parse(readFileSync(getPendingOffsetPath(dataDir), 'utf8')).offset;
    const maintainerRef = handle.evolutionMaintainer;
    await handle.shutdown('test-done');
    handle = null;

    assert.equal(maintainerRef.getStatus().stopped, true);
    assert.equal(maintainerRef.getStatus().running, false);

    appendPendingSignal({
      type: 'cmd_fail',
      signalType: 'cmd_fail',
      conversationId: 'conv-after-stop',
      workspaceHash: wsHash1,
      target: 'npm test',
      fingerprint: 'fp_after_stop',
      ts: Date.now()
    }, { dataDir });
    await new Promise((r) => setTimeout(r, 140));
    const offsetAfterStop = JSON.parse(readFileSync(getPendingOffsetPath(dataDir), 'utf8')).offset;
    assert.equal(offsetAfterStop, offsetBeforeStop, 'stop() 后不得继续运行归并定时器');

    // 验证独立子进程在 shutdown() 后可自然退出（零残留非 unref 句柄）
    const mainModuleUrl = pathToFileURL(join(process.cwd(), 'src', 'sidecar', 'main.mjs')).href;
    const childDataDir = join(root, 'child-data');
    const childAppDir = join(root, 'child-app');
    const childClaudeDir = join(root, 'child-claude');
    mkdirSync(childDataDir, { recursive: true });
    mkdirSync(childAppDir, { recursive: true });
    mkdirSync(childClaudeDir, { recursive: true });

    const childScript = [
      `import { startSidecar } from ${JSON.stringify(mainModuleUrl)};`,
      'const h = await startSidecar({',
      `  dataDir: ${JSON.stringify(childDataDir)},`,
      `  appDataDir: ${JSON.stringify(childAppDir)},`,
      `  claudeConfigDir: ${JSON.stringify(childClaudeDir)},`,
      `  workspaceRoots: [${JSON.stringify(wsDir1)}],`,
      '  registerSignals: false,',
      '  exitProcess: false,',
      '  evolutionInitialDelayMs: 5,',
      '  evolutionMergeIntervalMs: 30,',
      '  evolutionCollectIntervalMs: 30,',
      '  evolutionBridgeIntervalMs: 30,',
      '  disablePricingSync: true,',
      '  disableQuotaSampler: true,',
      '  disableCacheMonitor: true,',
      '  disableContextLedger: true,',
      `  cdpBridgeOptions: { portFile: ${JSON.stringify(missingPortFile)}, pollIntervalMs: 50, maybeActivateCdpFn: async () => ({ action: "skipped", patched: [] }) }`,
      '});',
      'await h.runEvolutionMaintenanceOnce();',
      'await h.shutdown("child-clean-exit");',
      'console.log("sidecar-shutdown-complete");'
    ].join('\n');

    const childExitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, ANTIGRAVITY_CDP_PORT_FILE: missingPortFile },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      let stopped = false;
      let timeout;
      const expire = () => {
        timeout = stopped ? 'shutdown() 后未自然退出（存在残留句柄）' : '初始化或停止超时';
        try { child.kill('SIGKILL'); } catch {}
      };
      // Measure the exit budget from shutdown, independent of module load and maintenance.
      let timer = setTimeout(expire, 15000);
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        if (!stopped && !timeout && stdout.includes('sidecar-shutdown-complete')) {
          stopped = true;
          clearTimeout(timer);
          timer = setTimeout(expire, 4500);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectExit(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timeout || !stopped || code !== 0) {
          rejectExit(new Error(`子进程${timeout || '未正常完成关闭'} code=${code}, stderr=${stderr}`));
        } else {
          resolveExit(code);
        }
      });
    });
    assert.equal(childExitCode, 0);
  } finally {
    releaseExclusiveLock(lockHandle);
    if (handle) {
      await handle.shutdown('finally');
    }
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar main.mjs (M3 & m2): 跨仓 #memory-stale 保留他仓 stackTags，索引超额不自动归档用户内容', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-sidecar-m3-m2-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const claudeConfigDir = join(root, 'claude-config');
  const wsDirA = join(root, 'ws-a');
  const wsDirB = join(root, 'ws-b');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  mkdirSync(join(wsDirA, '.tiangong'), { recursive: true });
  mkdirSync(wsDirB, { recursive: true });

  writeFileSync(
    join(wsDirA, '.tiangong', 'policy.json'),
    JSON.stringify({ version: 1, stackTags: ['dotnet'] }),
    'utf8'
  );

  const wsHashA = workspaceHash(wsDirA);
  const wsHashB = workspaceHash(wsDirB);
  const baseTs = Date.parse('2026-12-10T16:00:00Z');

  // 预置 M1（dotnet stack）与 M2（global）
  const memStack = upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'stack',
      stackTag: 'dotnet',
      sourceType: 'native',
      category: 'build_rule',
      title: 'M1-Dotnet 共享记忆',
      guidance: '使用 --no-restore 避开文件锁'
    },
    { dataDir, now: baseTs }
  );
  const memGlobal = upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'global',
      sourceType: 'native',
      category: 'style',
      title: 'M2-待标旧全局记忆',
      guidance: '已过时的全局建议'
    },
    { dataDir, now: baseTs }
  );
  assert.ok(memStack.id > 0 && memGlobal.id > 0);

  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir,
      workspaceRoots: [wsDirA, wsDirB],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      evolutionInitialDelayMs: 60_000,
      evolutionMergeIntervalMs: 60_000,
      evolutionCollectIntervalMs: 60_000,
      evolutionBridgeIntervalMs: 60_000,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      cdpBridgeOptions: {
        portFile: missingPortFile,
        pollIntervalMs: 60_000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    // 启动定时任务前先点立即挖掘，也必须完成产品迁移和归因。随后轮询不得重复调整。
    const first = await handle.evolutionMaintainer.runMiningNow({ now: baseTs + 100, workspaceRoot: wsDirA });
    assert.equal(first.attribution?.ok, true, first.reason);
    assert.equal(first.health?.skipped, false);
    // 首轮运行触发 Task 2 为 wsDirA / wsDirB 生成索引（wsDirA 含 M1 + M2）
    const refresh = await handle.runEvolutionMaintenanceOnce({ now: baseTs + 500 });
    assert.equal(refresh.task1.attribution.ok, true);
    assert.equal(refresh.task1.health.reason, 'daily_limit');
    assert.equal(handle.getEvolutionStatus().lastHealthAdjustmentAt, baseTs + 100);
    const idxInitA = readMemoryIndex(wsHashA, { dataDir });
    assert.ok(idxInitA);
    assert.equal(idxInitA.entries.some((e) => e.id === memStack.id), true);
    assert.equal(idxInitA.entries.some((e) => e.id === memGlobal.id), true);

    // wsB 对全局记忆 M2 触发 memory_hit + #memory-stale
    appendPendingSignal(
      {
        type: 'memory_hit',
        signalType: 'memory_hit',
        conversationId: 'conv-wsb-m3',
        workspaceHash: wsHashB,
        ids: [memGlobal.id],
        ts: baseTs + 1000
      },
      { dataDir }
    );
    appendPendingSignal(
      {
        type: 'user_correction',
        signalType: 'user_correction',
        conversationId: 'conv-wsb-m3',
        workspaceHash: wsHashB,
        target: '#memory-stale',
        payload: { tag: '#memory-stale' },
        ts: baseTs + 2000
      },
      { dataDir }
    );

    await handle.runEvolutionMaintenanceOnce();
    const idxAfterStaleA = readMemoryIndex(wsHashA, { dataDir });
    assert.ok(idxAfterStaleA);
    assert.equal(
      idxAfterStaleA.entries.some((e) => e.id === memGlobal.id),
      false,
      'M2 标旧后必须从 wsA 索引中立即移除'
    );
    assert.equal(
      idxAfterStaleA.entries.some((e) => e.id === memStack.id && e.scope === 'stack' && e.stackTag === 'dotnet'),
      true,
      'wsA 索引重建后必须继续保留原有 dotnet stack 记忆 M1'
    );

    // m2 回归：在 wsA 写入 201 条 active project_private 记忆，其中 created_ms 最旧的条目具有高 updated_ms
    const db = openEvolutionDb({ dataDir });
    let victimId = 0;
    try {
      db.exec('BEGIN IMMEDIATE;');
      const stmt = db.prepare(`
        INSERT INTO project_memories (
          scope, workspace_hash, stack_tag, source_type, category, title, guidance,
          code_anchors_json, source_evidence_json, status, hit_count, last_hit_ms, created_ms, updated_ms
        ) VALUES ('project_private', ?, '', 'native', 'cmd_pattern', ?, ?, '[]', '{}', 'active', 0, NULL, ?, ?)
      `);
      // 最早创建但最近更新的有效记忆不能因超出索引条数而被归档。
      const vRes = stmt.run(wsHashA, 'prune-victim-high-updated', '待归档记忆', baseTs - 100_000, baseTs + 50_000);
      victimId = Number(vRes.lastInsertRowid);
      for (let i = 0; i < 200; i++) {
        stmt.run(wsHashA, `prune-keep-${i}`, `保留记忆-${i}`, baseTs + i, baseTs + 1000 + i);
      }
      db.exec('COMMIT;');
    } finally {
      db.close();
    }

    // 强制重建一次索引（模拟裁剪前 victim 位于索引内），然后运行 forcePrune
    await handle.runEvolutionMaintenanceOnce({ forceBridge: true, forcePrune: false });
    const idxBeforePrune = readMemoryIndex(wsHashA, { dataDir });
    assert.equal(idxBeforePrune.entries.some((e) => e.id === victimId), true, '裁剪前高 updated_ms 条目应在索引内');

    await handle.runEvolutionMaintenanceOnce({ forcePrune: true, forceBridge: false, forceCollect: false });
    const idxAfterPrune = readMemoryIndex(wsHashA, { dataDir });
    assert.ok(idxAfterPrune.entries.some(e => e.id === victimId));
    assert.ok(idxAfterPrune.entries.length <= 200);
    const live = listProjectMemories({ dataDir, workspaceHash: wsHashA, status: 'active' });
    assert.equal(live.filter(m => m.id === victimId || m.title.startsWith('prune-keep-')).length, 201);
  } finally {
    if (handle) {
      await handle.shutdown('finally');
    }
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
