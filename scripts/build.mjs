/**
 * 天工（TianGong）统一构建脚本
 * 产物目录：dist/
 *   - dist/hook-dispatch.mjs（零外部依赖，供 hooks.json 高速调用）
 *   - dist/mcp-server.mjs（打包 MCP SDK，供 mcp_config.json 启动 5 个 dev_server_* 工具与后台热更新）
 *   - dist/sidebar-panel.js（左侧栏原生入口 + Shadow DOM 主面板前端 IIFE，供本地调试与单测验证，同时内联进 dist/sidecar.mjs）
 *   - dist/session-tabs.js（会话顶部三 Tab 注入前端 IIFE，供本地调试与单测验证，同时内联进 dist/sidecar.mjs）
 *   - dist/sidecar.mjs（零外部依赖，内联概览卡片、左侧栏主面板与会话三 Tab 注入脚本，供 sidecars/native-bridge/main.mjs 启动）
 *   - dist/relaunch-worker.mjs（零外部依赖纯 Node 静态重启执行器）
 *   - dist/relay-cli.mjs（零外部依赖多阶段自动接力确定性 CLI）
 *   - dist/blueprint-cli.mjs（零外部依赖 Swarm 5 段全链路施工蓝图确定性 CLI）
 *   - dist/ui-audit-cli.mjs（零外部依赖前端交互静态扫描确定性 CLI）
 *   - dist/hygiene-audit-cli.mjs（零外部依赖通用仓库卫生与防泄露静态扫描确定性 CLI）
 *   - dist/evolution-cli.mjs（零外部依赖主动演进摩擦扫描与提案导入确定性 CLI）
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import * as esbuild from 'esbuild';
import { unpackEmbeddedClients } from '../src/sidecar/embedded-clients.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
mkdirSync(distDir, { recursive: true });

const pkgMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const pkgVersion = String(pkgMeta.version || '0.11.2').trim();
const versionDefine = { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) };

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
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
    const lowerName = name.toLowerCase();
    if (lowerName.startsWith('on')) {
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

/**
 * 将静态 HTML/SVG 片段编译为紧凑 JSON DOM AST（[tag, attrs, children] | string），
 * 运行时仅使用 createElement / createElementNS / createTextNode 构建，彻底消除 innerHTML。
 */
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
      if (endComment === -1) {
        throw new Error('静态模板包含未闭合的 HTML 注释');
      }
      pos = endComment + 3;
      continue;
    }

    // 扫描标签结束位置（跳过引号内的 '>'）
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
    if (gt >= len) {
      throw new Error(`静态模板标签未闭合：${fragment.slice(lt, lt + 60)}`);
    }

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
    if (!tagMatch) {
      throw new Error(`静态模板标签语法无效：<${inner.slice(0, 60)}>`);
    }

    const tagName = tagMatch[1];
    const lowerTag = tagName.toLowerCase();
    if (FORBIDDEN_TAGS.has(lowerTag)) {
      throw new Error(`静态模板严禁包含标签 <${tagName}>`);
    }
    const attrs = parseAttributes(tagMatch[2]);
    const children = [];
    const node = children.length > 0 ? [tagName, attrs, children] : [tagName, attrs];
    stack[stack.length - 1].children.push(node);

    if (!selfClosing && !VOID_HTML_TAGS.has(lowerTag)) {
      node[2] = children;
      stack.push({ tag: tagName, lowerTag, children, node });
    }
  }

  if (stack.length !== 1) {
    throw new Error(`静态模板存在未闭合标签：<${stack[stack.length - 1].tag}>`);
  }

  // 裁剪空 children 数组保持 AST 紧凑
  function compact(nodes) {
    return nodes.map((n) => {
      if (typeof n === 'string') return n;
      const [t, a, c] = n;
      if (Array.isArray(c) && c.length > 0) {
        return [t, a, compact(c)];
      }
      return a ? [t, a] : [t, null];
    });
  }

  return compact(rootChildren);
}

// 清理旧版已废弃的 MCP App HTML 产物
rmSync(join(distDir, 'app.html'), { force: true });

// 1. 打包钩子统一调度入口
await esbuild.build({
  entryPoints: [join(rootDir, 'src/hooks/dispatch.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'hook-dispatch.mjs'),
  minify: false
});

// 2. 打包 MCP 服务端（5 个 dev_server_* 协同工具与后台静默更新轮询器）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/mcp/server.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'mcp-server.mjs'),
  banner: {
    js: 'import { createRequire as __tgCreateRequire } from "node:module"; const require = __tgCreateRequire(import.meta.url);'
  },
  minify: false
});

/**
 * 从双主题外置 assets/logo.svg 派生纯净内联 currentColor SVG（移除 <style>、tg-logo-stroke 与硬编码描边色）
 */
function deriveInlineLogoSvg(rawSvg, strokeWidth) {
  let svg = String(rawSvg || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, (full) => (
      full.includes('tg-logo-stroke') ? '' : full
    ))
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke-width\s*=\s*(?:"[^"]*"|'[^']*')/gi, ` stroke-width="${strokeWidth}"`);

  if (!/\sstroke-width\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke-width="${strokeWidth}">`);
  }
  svg = svg.replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor">`);
  return svg.replace(/\r?\n\s*\r?\n/g, '\n').trim();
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

function assertClientBundleSafe(name, code, rawSource = '') {
  if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code)) {
    throw new Error(`构建门禁失败：${name} 产物包含禁止的 innerHTML/outerHTML/insertAdjacentHTML`);
  }
  if (code.includes('agy-powertools')) {
    throw new Error(`构建门禁失败：${name} 产物包含禁止的 agy-powertools 符号`);
  }
  if (code.includes('/main.js')) {
    throw new Error(`构建门禁失败：${name} 产物包含禁止的 /main.js 抓取逻辑`);
  }
  const decoded = decodeJsUnicodeEscapes(code);
  if (
    /\p{Extended_Pictographic}/u.test(code) ||
    /\p{Extended_Pictographic}/u.test(decoded) ||
    (rawSource && /\p{Extended_Pictographic}/u.test(rawSource))
  ) {
    throw new Error(`构建门禁失败：${name} 产物包含禁止的 emoji 字符`);
  }
}

// 3. 编译静态 UI 模板与纯净 currentColor SVG Logo AST，打包左侧栏原生入口与会话三 Tab 客户端 IIFE
const rawCssText = readFileSync(join(rootDir, 'src/ui/styles.css'), 'utf8');
const cssText = (await esbuild.transform(rawCssText, { loader: 'css', minify: true })).code;
const rawLogoSvg = readFileSync(join(rootDir, 'assets/logo.svg'), 'utf8').trim();
const panelLogoSvg = deriveInlineLogoSvg(rawLogoSvg, 8);
const navLogoSvg = deriveInlineLogoSvg(rawLogoSvg, 12);

const templateHtml = readFileSync(join(rootDir, 'src/ui/index.html'), 'utf8');
const bodyMatch = templateHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
if (!bodyMatch) {
  throw new Error('src/ui/index.html 缺少 <body> 节点');
}
const bodyMarkup = bodyMatch[1]
  .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
  .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => panelLogoSvg);

const panelTemplateAst = parseStaticHtmlToAst(bodyMarkup);
const navLogoAstList = parseStaticHtmlToAst(navLogoSvg);
const navLogoAst = navLogoAstList[0] || null;

const sidebarPanelEntryPath = join(rootDir, 'src/sidecar/sidebar-panel.js');
const sidebarPanelRaw = readFileSync(sidebarPanelEntryPath, 'utf8');
// 前端产物与内联资源均保留原始 UTF-8，避免中文转义膨胀。
const sidecarCharset = 'utf8';
const sidebarPanelBuild = await esbuild.build({
  entryPoints: [sidebarPanelEntryPath],
  charset: sidecarCharset,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define: {
    ...versionDefine,
    __TIANGONG_PANEL_TEMPLATE_AST__: JSON.stringify(panelTemplateAst),
    __TIANGONG_PANEL_STYLES_CSS__: JSON.stringify(cssText),
    __TIANGONG_LOGO_AST__: JSON.stringify(navLogoAst)
  },
  write: false,
  minify: true
});

const sidebarPanelSource = sidebarPanelBuild.outputFiles[0].text;
assertClientBundleSafe('sidebar-panel', sidebarPanelSource, sidebarPanelRaw);
writeFileSync(join(distDir, 'sidebar-panel.js'), sidebarPanelSource, 'utf8');

const rawSessionViewsCssText = readFileSync(join(rootDir, 'src/ui/session-views.css'), 'utf8');
const sessionViewsCssText = (await esbuild.transform(rawSessionViewsCssText, { loader: 'css', minify: true })).code;
const sessionTabsEntryPath = join(rootDir, 'src/sidecar/session-tabs.js');
const sessionTabsRaw = readFileSync(sessionTabsEntryPath, 'utf8');
const sessionTabsBuild = await esbuild.build({
  entryPoints: [sessionTabsEntryPath],
  charset: sidecarCharset,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define: {
    ...versionDefine,
    __TIANGONG_LOGO_AST__: JSON.stringify(navLogoAst),
    __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify(sessionViewsCssText)
  },
  write: false,
  minify: true
});

const sessionTabsSource = sessionTabsBuild.outputFiles[0].text;
assertClientBundleSafe('session-tabs', sessionTabsSource, sessionTabsRaw);
writeFileSync(join(distDir, 'session-tabs.js'), sessionTabsSource, 'utf8');

// 4. 打包 Native Bridge Sidecar 主入口（压缩内联概览客户端、左侧栏主面板与会话三 Tab 客户端源码与版本号）
const overviewClientRaw = readFileSync(join(rootDir, 'src/sidecar/overview-client.js'), 'utf8');
const overviewClientMin = await esbuild.transform(overviewClientRaw, {
  loader: 'js',
  charset: sidecarCharset,
  target: 'es2022',
  minify: true
});
const overviewClientSource = overviewClientMin.code;
assertClientBundleSafe('overview-client', overviewClientSource, overviewClientRaw);

// <= v0.12.1 的更新器对单文件 Base64 做回溯校验，Sidecar 原始文件约 2.8 MB 即可能溢栈。
// 只压缩已通过安全检查的客户端。Brotli 流不含平台和时间戳，解码器随 Sidecar 一并打包。
function packClient(source) {
  const bytes = Buffer.from(source, 'utf8');
  const compressed = brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: 6
    }
  });
  return {
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    data: compressed.toString('base64')
  };
}

// inject 文件里的复合 define 会使 esbuild 0.25 解析失败，传入单个字符串字面量。
const packedClientsJson = JSON.stringify({
  overview: packClient(overviewClientSource),
  sidebar: packClient(sidebarPanelSource),
  tabs: packClient(sessionTabsSource)
});
const restored = unpackEmbeddedClients(packedClientsJson);
if (restored.overview !== overviewClientSource || restored.sidebar !== sidebarPanelSource || restored.tabs !== sessionTabsSource) {
  throw new Error('构建门禁失败：Sidecar 内联客户端解压后与原始脚本不一致');
}

await esbuild.build({
  entryPoints: [join(rootDir, 'src/sidecar/main.mjs')],
  inject: [join(rootDir, 'src/sidecar/embedded-clients.mjs')],
  charset: sidecarCharset,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: {
    ...versionDefine,
    __TIANGONG_CLIENTS_BR_JSON__: JSON.stringify(packedClientsJson)
  },
  outfile: join(distDir, 'sidecar.mjs'),
  minify: true,
  keepNames: true
});

// 5. 打包静态独立 Antigravity 重启执行器
await esbuild.build({
  entryPoints: [join(rootDir, 'src/sidecar/relaunch-worker.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'relaunch-worker.mjs'),
  minify: false
});

// 6. 打包多阶段自动接力确定性 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/relay-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'relay-cli.mjs'),
  minify: false
});

// 6.5 打包 Swarm 5 段全链路施工蓝图确定性 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/blueprint-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'blueprint-cli.mjs'),
  minify: false
});

// 6.6 打包前端交互确定性静态扫描 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/ui-audit-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'ui-audit-cli.mjs'),
  minify: false
});

// 6.7 打包通用仓库卫生与防泄露静态扫描 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/hygiene-audit-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'hygiene-audit-cli.mjs'),
  minify: false
});

// 6.8 打包主动演进与摩擦分析确定性 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/evolution-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'evolution-cli.mjs'),
  minify: false
});

// 6.9 打包猫猫骑龙确定性 CLI（零外部依赖）
await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/catdragon-cli.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'catdragon-cli.mjs'),
  minify: false
});

// 7. 校验关键 JSON 文件无 UTF-8 BOM 且语法合法
for (const rel of ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/native-bridge/sidecar.json']) {
  const full = join(rootDir, rel);
  const buf = readFileSync(full);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`配置文件 ${rel} 不应包含 UTF-8 BOM`);
  }
  JSON.parse(buf.toString('utf8'));
}

console.log(`[TianGong build] 完成 v${pkgVersion}（dist/hook-dispatch.mjs, dist/mcp-server.mjs, dist/sidebar-panel.js, dist/session-tabs.js, dist/sidecar.mjs, dist/relaunch-worker.mjs, dist/relay-cli.mjs, dist/blueprint-cli.mjs, dist/ui-audit-cli.mjs, dist/hygiene-audit-cli.mjs, dist/evolution-cli.mjs, dist/catdragon-cli.mjs）`);
