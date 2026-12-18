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
  assert.equal(forbiddenDomApis.test(text), false, `${label} 禁止出现受限 DOM 注入 API`);
  assert.equal(text.includes(forbiddenPlugin), false, `${label} 禁止出现受限外部插件标识`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 禁止包含 emoji 字符`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 禁止包含转义 emoji 字符`);
}

let cachedRichTextModulePromise = null;
async function loadCompiledRichTextModule() {
  if (!cachedRichTextModulePromise) {
    cachedRichTextModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/context-rich-text.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled context-rich-text.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedRichTextModulePromise;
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
      this.scrollCalls = [];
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
    scrollIntoView(arg) {
      this.scrollCalls.push(arg ?? null);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, extra = {}) {
      let defaultPrevented = false;
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {},
        ...extra
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
      return { defaultPrevented };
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

function collectAllCssClasses(root) {
  const classes = new Set();
  const walk = (node) => {
    if (node.nodeType === 1 && node.className) {
      for (const cls of node.className.split(/\s+/).filter(Boolean)) {
        classes.add(cls);
      }
    }
    for (const c of node.children || []) walk(c);
  };
  walk(root);
  return [...classes];
}

test('静态安全与编码门禁：源码无 BOM、零受限 DOM API、零 emoji、类名前缀合规', async () => {
  const rawBuf = readFileSync(join(ROOT_PATH, 'src/ui/context-rich-text.ts'));
  assert.equal(
    rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
    false,
    'src/ui/context-rich-text.ts 严禁包含 UTF-8 BOM'
  );
  const srcText = rawBuf.toString('utf8');
  assertCleanClientText('src/ui/context-rich-text.ts', srcText);
  assertCleanClientText('test/context-rich-text.test.mjs', readFileSync(join(ROOT_PATH, 'test/context-rich-text.test.mjs'), 'utf8'));

  const mod = await loadCompiledRichTextModule();
  const { doc } = createMockDom();
  const viewer = mod.createRichTextViewer(doc, {
    text: '{"args":{"edits":[{"path":"src/a.ts"}]},"flag":true}',
    renderMarkdown: (d, t) => {
      const p = d.createElement('p');
      p.textContent = t;
      return p;
    }
  });

  const classes = collectAllCssClasses(viewer);
  assert.ok(classes.length > 0);
  for (const cls of classes) {
    assert.ok(
      cls.startsWith('tg-ctx-') || cls.startsWith('is-'),
      `发现不符合前缀规范的 CSS 类名: ${cls}`
    );
  }
});

test('tokenizeCodeLine: shell / json / js / plain 严格保真与核心词法识别', async () => {
  const { tokenizeCodeLine } = await loadCompiledRichTextModule();

  const samples = [
    {
      lang: 'shell',
      line: 'if [ -f "$HOME/a" ]; then Set-Location $env:USERPROFILE | Select-Object -First 5 --verbose >> out.log; fi # 中文注释',
      checks: [
        { kind: 'keyword', text: 'if' },
        { kind: 'flag', text: '-f' },
        { kind: 'string', text: '"$HOME/a"' },
        { kind: 'operator', text: ';' },
        { kind: 'keyword', text: 'then' },
        { kind: 'keyword', text: 'Set-Location' },
        { kind: 'var', text: '$env:USERPROFILE' },
        { kind: 'operator', text: '|' },
        { kind: 'keyword', text: 'Select-Object' },
        { kind: 'flag', text: '-First' },
        { kind: 'number', text: '5' },
        { kind: 'flag', text: '--verbose' },
        { kind: 'operator', text: '>>' },
        { kind: 'keyword', text: 'fi' },
        { kind: 'comment', text: '# 中文注释' }
      ]
    },
    {
      lang: 'shell',
      line: "for x in 'a # b' ${VAR_NAME}; do export PATH=$PATH && cd foo/in/bar || return 0; done",
      checks: [
        { kind: 'keyword', text: 'for' },
        { kind: 'keyword', text: 'in' },
        { kind: 'string', text: "'a # b'" },
        { kind: 'var', text: '${VAR_NAME}' },
        { kind: 'keyword', text: 'do' },
        { kind: 'keyword', text: 'export' },
        { kind: 'var', text: '$PATH' },
        { kind: 'operator', text: '&&' },
        { kind: 'keyword', text: 'cd' },
        { kind: 'operator', text: '||' },
        { kind: 'keyword', text: 'return' },
        { kind: 'number', text: '0' },
        { kind: 'keyword', text: 'done' }
      ]
    },
    {
      lang: 'json',
      line: '{"name": "tiangong", "count": -12.5e2, "ok": true, "off": false, "extra": null}',
      checks: [
        { kind: 'operator', text: '{' },
        { kind: 'key', text: '"name"' },
        { kind: 'operator', text: ':' },
        { kind: 'string', text: '"tiangong"' },
        { kind: 'key', text: '"count"' },
        { kind: 'number', text: '-12.5e2' },
        { kind: 'key', text: '"ok"' },
        { kind: 'boolean', text: 'true' },
        { kind: 'key', text: '"off"' },
        { kind: 'boolean', text: 'false' },
        { kind: 'key', text: '"extra"' },
        { kind: 'keyword', text: 'null' },
        { kind: 'operator', text: '}' }
      ]
    },
    {
      lang: 'js',
      line: 'export async function calc(n = 0xff) { const s = `v${n}`; return n > 1 ? true : null; } // 行尾注释',
      checks: [
        { kind: 'keyword', text: 'export' },
        { kind: 'keyword', text: 'async' },
        { kind: 'keyword', text: 'function' },
        { kind: 'number', text: '0xff' },
        { kind: 'keyword', text: 'const' },
        { kind: 'string', text: '`v${n}`' },
        { kind: 'keyword', text: 'return' },
        { kind: 'boolean', text: 'true' },
        { kind: 'keyword', text: 'null' },
        { kind: 'comment', text: '// 行尾注释' }
      ]
    },
    {
      lang: 'plain',
      line: 'plain text with "quotes" & $vars 123',
      checks: [{ kind: 'plain', text: 'plain text with "quotes" & $vars 123' }]
    }
  ];

  for (const sample of samples) {
    const tokens = tokenizeCodeLine(sample.line, sample.lang);
    assert.equal(tokens.map((t) => t.text).join(''), sample.line, `${sample.lang} 拼接必须严格还原原文`);
    for (const expected of sample.checks) {
      assert.ok(
        tokens.some((t) => t.kind === expected.kind && t.text === expected.text),
        `${sample.lang} 缺少预期 token: ${expected.kind} -> ${expected.text}`
      );
    }
  }

  // 验证路径中的 "in" 不被误判为关键字
  const pathTokens = tokenizeCodeLine('cd foo/in/bar', 'shell');
  assert.equal(pathTokens.map((t) => t.text).join(''), 'cd foo/in/bar');
  assert.deepEqual(
    pathTokens.filter((t) => t.kind === 'keyword').map((t) => t.text),
    ['cd']
  );

  // 边界情况：空行与未闭合引号同样必须严格保真
  assert.deepEqual(tokenizeCodeLine('', 'shell'), []);
  const unclosedLines = ['echo "unclosed string', "const s = 'unclosed", '{"k": "unclosed'];
  for (const [idx, lang] of ['shell', 'js', 'json'].entries()) {
    const tokens = tokenizeCodeLine(unclosedLines[idx], lang);
    assert.equal(tokens.map((t) => t.text).join(''), unclosedLines[idx]);
  }
});

test('renderHighlightedCode: 纯 DOM 高亮渲染、跨 token 查找叠加与全局游标定位', async () => {
  const { renderHighlightedCode } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  const code = 'const alpha = 10;\nconst beta = 20;\n// alpha end';
  const offset = { value: 3 };
  const res = renderHighlightedCode(doc, code, 'js', {
    highlightQuery: 'alpha',
    activeMatchOffset: offset,
    targetActiveIdx: 4
  });

  assert.equal(res.matchCount, 2);
  assert.equal(offset.value, 5, 'activeMatchOffset 应当按本块匹配数量递增');
  assert.equal(res.element.classList.contains('tg-ctx-code-highlighted'), true);
  assert.equal(res.element.textContent, code, '叠加高亮后文本必须与源码逐字一致');
  assert.ok(res.element.querySelector('.tg-ctx-tok-keyword'));
  assert.ok(res.element.querySelector('.tg-ctx-tok-number'));
  assert.ok(res.element.querySelector('.tg-ctx-tok-comment'));

  const marks = res.element.querySelectorAll('mark.tg-ctx-find-mark');
  assert.equal(marks.length, 2);
  assert.equal(marks[0].classList.contains('is-current'), false);
  assert.equal(marks[1].classList.contains('is-current'), true, '全局序号 4 应命中第二个匹配');

  // 跨 token 匹配（= 10）不得丢失或重复任何字符
  const crossRes = renderHighlightedCode(doc, code, 'js', {
    highlightQuery: 'alpha = 10',
    targetActiveIdx: 0
  });
  assert.equal(crossRes.matchCount, 1);
  assert.equal(crossRes.element.textContent, code);
  const crossMarks = crossRes.element.querySelectorAll('mark.tg-ctx-find-mark');
  assert.ok(crossMarks.length >= 3, '跨 token 匹配应在各 token 内分段包裹 mark');
  assert.ok(crossMarks.every((m) => m.classList.contains('is-current')));

  // maxLines 截断验证
  const truncRes = renderHighlightedCode(doc, 'l1\nl2\nl3\nl4', 'plain', { maxLines: 2 });
  assert.equal(truncRes.element.querySelectorAll('.tg-ctx-code-line').length, 2);
  assert.ok(truncRes.element.querySelector('.tg-ctx-code-truncated'));
});

test('tryParseStructuredJson: 安全解析、512KB 上限限制与防原型污染', async () => {
  const { tryParseStructuredJson } = await loadCompiledRichTextModule();

  assert.deepEqual(tryParseStructuredJson('  {"a": 1, "b": [true]}  '), {
    ok: true,
    value: { a: 1, b: [true] }
  });
  assert.deepEqual(tryParseStructuredJson('[1, 2, 3]'), { ok: true, value: [1, 2, 3] });

  // 非结构化或非法输入
  for (const bad of ['', '   ', '123', '"str"', 'true', 'null', '{bad json}']) {
    assert.deepEqual(tryParseStructuredJson(bad), { ok: false });
  }

  // 超过 512KB 返回失败
  const overAscii = `{"k":"${'a'.repeat(512 * 1024)}"}`;
  assert.deepEqual(tryParseStructuredJson(overAscii), { ok: false });
  const overUtf8 = `{"k":"${'中'.repeat(200_000)}"}`;
  assert.deepEqual(tryParseStructuredJson(overUtf8), { ok: false });

  // 防原型污染
  const polluted = tryParseStructuredJson(
    '{"__proto__":{"pollutedProp":true},"constructor":{"prototype":{"pollutedProp2":true}},"safe":"ok"}'
  );
  assert.equal(polluted.ok, true);
  assert.equal(({}).pollutedProp, undefined);
  assert.equal(({}).pollutedProp2, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(polluted.value, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(polluted.value, 'constructor'), false);
  assert.deepEqual(polluted.value, { safe: 'ok' });
});

test('renderJsonTree: 键数长度展示、折叠展开、复制 JSONPath/值与 query 自动展开高亮', async () => {
  const { renderJsonTree } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  const data = {
    args: {
      edits: [{ path: 'src/target.ts', line: 42 }],
      'kebab-key': 'alpha'
    },
    sibling: {
      nested: {
        secret: 'unchanged'
      }
    }
  };

  const copied = [];
  const tree = renderJsonTree(doc, data, {
    defaultExpandDepth: 2,
    onCopy: (text, label) => copied.push({ text, label })
  });

  assert.equal(tree.classList.contains('tg-ctx-json-tree'), true);
  assert.ok(tree.textContent.includes('{2 键}'));
  assert.ok(tree.textContent.includes('[1 项]'));

  // depth = 2 的 edits 节点默认应处于折叠态
  const editsNode = tree.querySelector('.tg-ctx-json-node[data-path="$.args.edits"]');
  assert.ok(editsNode);
  assert.equal(editsNode.classList.contains('is-collapsed'), true);
  const editsToggle = editsNode.querySelector('.tg-ctx-json-toggle');
  assert.equal(editsToggle.getAttribute('aria-expanded'), 'false');

  // 点击展开 edits 及 [0] 后，复制 $.args.edits[0].path 路径与值
  editsToggle.click();
  assert.equal(editsToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(editsNode.classList.contains('is-collapsed'), false);

  const item0Node = tree.querySelector('.tg-ctx-json-node[data-path="$.args.edits[0]"]');
  item0Node.querySelector('.tg-ctx-json-toggle').click();

  const pathNode = tree.querySelector('.tg-ctx-json-node[data-path="$.args.edits[0].path"]');
  assert.ok(pathNode);
  pathNode.querySelector('.tg-ctx-json-copy-path').click();
  pathNode.querySelector('.tg-ctx-json-copy-val').click();

  const kebabNode = tree
    .querySelectorAll('.tg-ctx-json-node')
    .find((n) => n.getAttribute('data-path') === '$.args["kebab-key"]');
  assert.ok(kebabNode, '含连字符键名应采用方括号转义 JSONPath');
  kebabNode.querySelector('.tg-ctx-json-copy-path').click();

  assert.deepEqual(copied, [
    { text: '$.args.edits[0].path', label: '路径' },
    { text: 'src/target.ts', label: '值' },
    { text: '$.args["kebab-key"]', label: '路径' }
  ]);

  // query 自动展开命中分支，未命中分支保持折叠
  const queriedTree = renderJsonTree(doc, data, {
    defaultExpandDepth: 1,
    query: 'target.ts'
  });
  const matchedPathNode = queriedTree.querySelector('.tg-ctx-json-node[data-path="$.args.edits[0].path"]');
  assert.ok(matchedPathNode, '命中分支深层节点必须自动展开并渲染');
  assert.ok(matchedPathNode.querySelector('mark.tg-ctx-find-mark'));
  assert.equal(matchedPathNode.querySelector('mark.tg-ctx-find-mark').textContent, 'target.ts');

  const unhitSibling = queriedTree.querySelector('.tg-ctx-json-node[data-path="$.sibling"]');
  assert.equal(unhitSibling.classList.contains('is-collapsed'), true, '未命中兄弟分支不得被展开');

  // 循环引用与 maxDepth 保护
  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  const cyclicTree = renderJsonTree(doc, cyclic, { maxDepth: 3, defaultExpandDepth: 5 });
  assert.ok(cyclicTree.textContent.includes('循环引用'));

  // 根节点为数组与根节点为原始值
  const arrTree = renderJsonTree(doc, [{ x: 'hi' }], { defaultExpandDepth: 3 });
  assert.ok(arrTree.textContent.includes('[1 项]'));
  assert.ok(arrTree.querySelector('.tg-ctx-json-node[data-path="$[0].x"]'));
  const primTree = renderJsonTree(doc, 'leaf-only');
  assert.ok(primTree.textContent.includes('"leaf-only"'));
});

test('createRichTextViewer: 模式切换胶囊、复制原文与内置查找上下跳转', async () => {
  const { createRichTextViewer } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  const jsonPayload = JSON.stringify(
    {
      title: 'alpha report',
      nested: {
        items: ['alpha one', 'beta two', 'alpha three']
      }
    },
    null,
    2
  );

  const copyEvents = [];
  const viewer = createRichTextViewer(doc, {
    text: jsonPayload,
    lang: 'json',
    renderMarkdown: (d, text) => {
      const box = d.createElement('div');
      box.className = 'tg-ctx-md';
      const p = d.createElement('p');
      p.appendChild(d.createTextNode('Prefix '));
      const strong = d.createElement('strong');
      strong.textContent = 'alpha';
      p.appendChild(strong);
      p.appendChild(d.createTextNode(` ${text.length}`));
      box.appendChild(p);
      return box;
    },
    onCopy: (text, label) => copyEvents.push({ text, label })
  });

  // 验证三个模式按钮都可用（Raw / Markdown / JSON）
  const modeBtns = viewer.querySelectorAll('.tg-ctx-seg-btn');
  assert.deepEqual(
    modeBtns.map((b) => b.textContent),
    ['Raw', 'Markdown', 'JSON']
  );
  assert.equal(modeBtns.find((b) => b.textContent === 'JSON').classList.contains('is-active'), true);

  // 一键复制原文
  viewer.querySelector('.tg-ctx-rich-copy').click();
  assert.deepEqual(copyEvents, [{ text: jsonPayload, label: '原文' }]);

  // 内置查找（JSON 模式下搜索 alpha：命中 3 处）
  const findInput = viewer.querySelector('.tg-ctx-find-input');
  const countEl = viewer.querySelector('.tg-ctx-find-count');
  const prevBtn = viewer.querySelector('.tg-ctx-find-prev');
  const nextBtn = viewer.querySelector('.tg-ctx-find-next');

  findInput.value = 'alpha';
  findInput.dispatch('input');
  assert.equal(countEl.textContent, '当前第 1 / 共 3 处');

  const jsonMarks = viewer.querySelectorAll('mark.tg-ctx-find-mark');
  assert.equal(jsonMarks.length, 3);
  assert.equal(jsonMarks[0].classList.contains('is-current'), true);
  assert.ok(jsonMarks[0].scrollCalls.length >= 1);

  // Next 与 Enter / Shift+Enter 循环跳转
  nextBtn.click();
  assert.equal(countEl.textContent, '当前第 2 / 共 3 处');
  assert.equal(jsonMarks[1].classList.contains('is-current'), true);
  assert.ok(jsonMarks[1].scrollCalls.length >= 1);

  const enterRes = findInput.dispatch('keydown', { key: 'Enter', shiftKey: false });
  assert.equal(enterRes.defaultPrevented, true);
  assert.equal(countEl.textContent, '当前第 3 / 共 3 处');
  assert.equal(jsonMarks[2].classList.contains('is-current'), true);

  // 第 3 处继续 Enter 应回绕到第 1 处
  findInput.dispatch('keydown', { key: 'Enter', shiftKey: false });
  assert.equal(countEl.textContent, '当前第 1 / 共 3 处');

  // 第 1 处 Shift+Enter 应回绕到第 3 处
  findInput.dispatch('keydown', { key: 'Enter', shiftKey: true });
  assert.equal(countEl.textContent, '当前第 3 / 共 3 处');

  // Prev 按钮回到第 2 处
  prevBtn.click();
  assert.equal(countEl.textContent, '当前第 2 / 共 3 处');

  // 切换到 Raw 模式应保留查找词并重新高亮统计
  modeBtns.find((b) => b.textContent === 'Raw').click();
  assert.equal(countEl.textContent, '当前第 1 / 共 3 处');
  assert.ok(viewer.querySelector('.tg-ctx-code-highlighted'));

  // 切换到 Markdown 模式（含跨标签连续查找 fix al）
  modeBtns.find((b) => b.textContent === 'Markdown').click();
  assert.equal(countEl.textContent, '当前第 1 / 共 1 处');
  assert.equal(viewer.querySelector('mark.tg-ctx-find-mark.is-current').textContent, 'alpha');

  findInput.value = 'fix al';
  findInput.dispatch('input');
  assert.equal(countEl.textContent, '当前第 1 / 共 1 处');
  const crossInlineMarks = viewer.querySelectorAll('mark.tg-ctx-find-mark.is-current');
  assert.equal(crossInlineMarks.length, 2, '跨 inline 标签匹配应分段高亮并归为同一逻辑匹配');
  assert.equal(crossInlineMarks.map((m) => m.textContent).join(''), 'fix al');

  // 未命中与 Escape 清空
  findInput.value = 'not-found-xyz';
  findInput.dispatch('input');
  assert.equal(countEl.textContent, '当前第 0 / 共 0 处');
  assert.equal(prevBtn.disabled, true);
  assert.equal(nextBtn.disabled, true);

  findInput.dispatch('keydown', { key: 'Escape' });
  assert.equal(findInput.value, '');
  assert.equal(countEl.textContent, '');
  assert.equal(viewer.querySelectorAll('mark.tg-ctx-find-mark').length, 0);

  // 非 JSON 且未传 renderMarkdown 时仅显示 Raw，且 showFindBar: false 隐藏查找栏
  const plainViewer = createRichTextViewer(doc, {
    text: 'echo hello',
    lang: 'shell',
    defaultMode: 'json',
    showFindBar: false
  });
  assert.deepEqual(
    plainViewer.querySelectorAll('.tg-ctx-seg-btn').map((b) => b.textContent),
    ['Raw']
  );
  assert.equal(plainViewer.querySelector('.tg-ctx-find-bar'), null);
});

test('R1 回归 Major-5：超长单行/大文件词法降级防 DOM 爆炸，且边缘引号/转义/空行 100% 原文保真', async () => {
  const { tokenizeCodeLine, renderHighlightedCode } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  // (a) 10,000+ 字符单行 JSON/Shell/JS 返回单个 plain token 且逐字保真
  const longJson = `{"k":"${'a'.repeat(10500)}"}`;
  const longShell = `echo ${'x '.repeat(5500)}--flag`;
  const longJs = `const v = "${'y'.repeat(10500)}";`;
  for (const [lang, line] of [
    ['json', longJson],
    ['shell', longShell],
    ['js', longJs]
  ]) {
    const tokens = tokenizeCodeLine(line, lang);
    assert.equal(tokens.length, 1, `${lang} 超 8192 字符单行必须降级为单个 plain token`);
    assert.equal(tokens[0].kind, 'plain');
    assert.equal(tokens[0].text, line);
  }

  // (b) renderHighlightedCode 渲染超长单行 + 大文件（>200,000 字符）仍保留完整查找 <mark> 与原文保真
  const longLineWithHits = `${'z'.repeat(9000)}hit${'w'.repeat(1000)}hit`;
  const longRender = renderHighlightedCode(doc, longLineWithHits, 'json', { highlightQuery: 'hit' });
  assert.equal(longRender.element.textContent, longLineWithHits);
  assert.equal(longRender.matchCount, 2);
  assert.equal(longRender.element.querySelectorAll('mark.tg-ctx-find-mark').length, 2);

  // 构造超过 200,000 字符的多行代码，验证超过上限后的行跳过细粒度词法分片但保留 <mark> 与原文
  const lineUnit = 'const alpha = "hit_value"; // comment';
  const manyLines = Array.from({ length: 6000 }, () => lineUnit).join('\n');
  const bigRender = renderHighlightedCode(doc, manyLines, 'js', { highlightQuery: 'hit_value' });
  assert.equal(bigRender.element.textContent, manyLines);
  assert.equal(bigRender.matchCount, 2000);
  const lineSpans = bigRender.element.querySelectorAll('.tg-ctx-code-line');
  assert.equal(lineSpans.length, 6000);
  assert.ok(lineSpans[0].querySelector('.tg-ctx-tok-keyword'), '前 200,000 字符内应保留词法 token');
  assert.equal(lineSpans[5999].querySelector('.tg-ctx-tok-keyword'), null, '超出 200,000 字符上限后应降级为 plain');

  // (c) 未闭合引号、转义反斜杠 \" / \\、PowerShell 反引号 `" 与空行均 100% 原文保真
  const trickyCases = [
    ['shell', ''],
    ['shell', 'echo "unclosed quote \\" \\\\ `$HOME'],
    ['shell', 'Write-Host "ps quote `" still inside `" end" -ForegroundColor Green'],
    ['json', '{"esc":"a\\"b\\\\c","unclosed":"xyz'],
    ['js', 'const s = "unclosed \\" \\\\ `tpl ${1}`']
  ];
  for (const [lang, raw] of trickyCases) {
    const toks = tokenizeCodeLine(raw, lang);
    assert.equal(toks.map((t) => t.text).join(''), raw, `${lang} 边缘行必须严格保真`);
  }
});

test('R1 回归 Major-6：renderJsonTree 懒展开保留深层循环引用检测，且 <mark> 全局共享 2000 上限', async () => {
  const { renderJsonTree } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  // (a) 深层循环引用：defaultExpandDepth: 2 时展开 $.a.b 后 $.a.b.back 必判为 [循环引用] 且无展开按钮
  const root = { a: { b: {} } };
  root.a.b.back = root;
  const cyclicTree = renderJsonTree(doc, root, {
    defaultExpandDepth: 2,
    maxDepth: 10
  });
  const nodeB = cyclicTree.querySelector('.tg-ctx-json-node[data-path="$.a.b"]');
  assert.ok(nodeB);
  const toggleB = nodeB.querySelector('.tg-ctx-json-toggle');
  assert.ok(toggleB);
  toggleB.click();

  const backNode = cyclicTree.querySelector('.tg-ctx-json-node[data-path="$.a.b.back"]');
  assert.ok(backNode);
  assert.ok(backNode.textContent.includes('[循环引用]'), '懒展开子节点指向祖先必须标记 [循环引用]');
  assert.equal(backNode.querySelector('.tg-ctx-json-toggle'), null, '循环引用节点禁止出现展开按钮');

  // 非循环 DAG 共享引用不得误报循环引用
  const sharedLeaf = { ok: true };
  const dagTree = renderJsonTree(doc, { p: sharedLeaf, q: sharedLeaf }, { defaultExpandDepth: 4 });
  assert.equal(dagTree.textContent.includes('[循环引用]'), false);

  // (b) 2500 个 hit 元素全局共享 MAX_FIND_MATCHES=2000 上限
  const arr2500 = Array.from({ length: 2500 }, () => 'hit');
  const hugeJsonTree = renderJsonTree(doc, arr2500, {
    defaultExpandDepth: 3,
    query: 'hit'
  });
  const markCount = hugeJsonTree.querySelectorAll('mark.tg-ctx-find-mark').length;
  assert.equal(markCount <= 2000, true, `JSON Tree <mark> 总数不得超过 2000，实际 ${markCount}`);
  assert.equal(markCount, 2000);
});

test('终审回归 Minor-3：JSON Tree 数组 UI 下标 [i] 不得被查找高亮或计入匹配总数，与 Raw 模式完全一致', async () => {
  const { createRichTextViewer } = await loadCompiledRichTextModule();
  const { doc } = createMockDom();

  const payload = JSON.stringify({ rows: [10, 20], tags: ['alpha', 'beta'] });
  const viewer = createRichTextViewer(doc, {
    text: payload,
    lang: 'json'
  });

  const findInput = viewer.querySelector('.tg-ctx-find-input');
  const countEl = viewer.querySelector('.tg-ctx-find-count');
  const modeBtns = viewer.querySelectorAll('.tg-ctx-seg-btn');
  const rawBtn = modeBtns.find((b) => b.textContent === 'Raw');
  const jsonBtn = modeBtns.find((b) => b.textContent === 'JSON');
  assert.ok(findInput && countEl && rawBtn && jsonBtn);

  // 1. 查找 "0"：JSON 与 Raw 均严格命中 2 处（仅 10 与 20，排除 [0]）
  findInput.value = '0';
  findInput.dispatch('input');
  assert.equal(countEl.textContent, '当前第 1 / 共 2 处');
  assert.equal(viewer.querySelectorAll('mark.tg-ctx-find-mark').length, 2);
  const indexKeySpans = viewer
    .querySelectorAll('.tg-ctx-json-key')
    .filter((el) => el.textContent === '[0]' || el.textContent === '[1]');
  assert.equal(indexKeySpans.length, 4);
  for (const idxSpan of indexKeySpans) {
    assert.equal(idxSpan.getAttribute('data-tg-no-find'), '1');
    assert.equal(idxSpan.querySelector('mark.tg-ctx-find-mark'), null, '数组 UI 下标不得包裹查找 mark');
  }

  rawBtn.click();
  assert.equal(countEl.textContent, '当前第 1 / 共 2 处');

  // 2. 查找 "1"：Raw 与 JSON 均严格命中 1 处（仅 10，排除 [1]）
  findInput.value = '1';
  findInput.dispatch('input');
  assert.equal(countEl.textContent, '当前第 1 / 共 1 处');

  jsonBtn.click();
  assert.equal(countEl.textContent, '当前第 1 / 共 1 处');
  assert.equal(viewer.querySelectorAll('mark.tg-ctx-find-mark').length, 1);
  for (const idxSpan of viewer.querySelectorAll('.tg-ctx-json-key').filter((el) => el.textContent === '[1]')) {
    assert.equal(idxSpan.querySelector('mark.tg-ctx-find-mark'), null, '数组下标 [1] 不得匹配查找 "1"');
  }
});
