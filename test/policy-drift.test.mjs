import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPLOY_FILES, REQUIRED_CORE_FILES } from '../src/core/release-package.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_AGENTS_RULES_BYTES = 12288;

const CORE_ESCAPE_HATCHES = Object.freeze([
  '#allow-3p',
  '#force',
  '#continue',
  '#skip-plan',
  '#skip-review',
  '#skip-verify',
  '#skip-ui-craft',
  '#skip-3d',
  '#skip-plan-drift',
  '#skip-relay',
  '#skip-hygiene',
  '#skip-dragon-guard',
  '#allow-danger',
  '#skip-memory',
  '#memory-stale'
]);

const VERSION_FALLBACK_SOURCES = Object.freeze([
  { relPath: 'src/core/updater.mjs', constName: 'DEFAULT_FALLBACK_VERSION' },
  { relPath: 'src/mcp/server.mjs', constName: 'FALLBACK_VERSION' },
  { relPath: 'src/sidecar/main.mjs', constName: 'FALLBACK_VERSION' },
  { relPath: 'src/sidecar/cdp-bridge.mjs', constName: 'FALLBACK_VERSION' },
  { relPath: 'src/sidecar/control-server.mjs', constName: 'FALLBACK_VERSION' },
  { relPath: 'src/ui/app.ts', constName: 'APP_VERSION' }
]);

const JSON_CONFIG_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'sidecars/native-bridge/sidecar.json'
]);

const SKIP_TEXT_HYGIENE_EXTS = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg', '.ico', '.gif']);

const PLACEHOLDER_USERNAMES = new Set([
  '<user>',
  '<username>',
  '<name>',
  'user',
  'username',
  'alice',
  'bob',
  'example',
  'yourname',
  'runner',
  'vscode',
  'admin',
  'test',
  'xxx',
  'dev',
  'foo',
  'bar'
]);

function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function escapeRegExp(raw) {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasEscapeHatchTag(text, tag) {
  return new RegExp(`${escapeRegExp(tag)}(?![A-Za-z0-9-])`).test(text);
}

function parseInstallPs1Files(ps1Text) {
  const blockMatch = ps1Text.match(/\$files\s*=\s*@\(([\s\S]*?)\r?\n\)/);
  assert.ok(blockMatch, 'scripts/install.ps1 缺少 $files = @(...) 映射表');
  const entries = [];
  const pairRegex = /@\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)/g;
  let match;
  while ((match = pairRegex.exec(blockMatch[1])) !== null) {
    entries.push({
      src: match[1].replace(/\\/g, '/'),
      dst: match[2].replace(/\\/g, '/')
    });
  }
  return entries;
}

function parseInstallShFiles(shText) {
  const blockMatch = shText.match(/DEPLOY_FILES=\(([\s\S]*?)\r?\n\)/);
  assert.ok(blockMatch, 'scripts/install.sh 缺少 DEPLOY_FILES=(...) 清单');
  const entries = [];
  const itemRegex = /["']([^"']+)["']/g;
  let match;
  while ((match = itemRegex.exec(blockMatch[1])) !== null) {
    entries.push(match[1]);
  }
  return entries;
}

function parseBuildOutputMjs(buildText) {
  const outputs = new Set();
  const patterns = [
    /outfile\s*:\s*join\(\s*distDir\s*,\s*['"]([^'"]+\.mjs)['"]\s*\)/g,
    /outfile\s*:\s*join\(\s*rootDir\s*,\s*['"]dist['"]\s*,\s*['"]([^'"]+\.mjs)['"]\s*\)/g,
    /outfile\s*:\s*join\(\s*rootDir\s*,\s*['"]dist\/([^'"]+\.mjs)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(buildText)) !== null) {
      outputs.add(`dist/${match[1]}`);
    }
  }
  return outputs;
}

function findPersonalAbsPaths(text) {
  const hits = [];
  const userHomePattern = new RegExp(
    '(?<![A-Za-z0-9_])(?:[A-Za-z]:[/\\\\]Users[/\\\\]|\\/(?:Users|home)\\/)([^/\\\\\\s"\'`<>\\)\\]]+)',
    'gi'
  );
  let match;
  while ((match = userHomePattern.exec(text)) !== null) {
    const userSegment = String(match[1] || '').toLowerCase();
    if (!PLACEHOLDER_USERNAMES.has(userSegment) && !/^[<{[%$]/.test(userSegment)) {
      hits.push(match[0]);
    }
  }

  const drivePattern = new RegExp(
    '(?<![A-Za-z0-9_:])([A-Za-z]:(?:\\\\|\\/(?!\\/))[^\\s"\'`<>\\)\\]]+)',
    'g'
  );
  while ((match = drivePattern.exec(text)) !== null) {
    const full = match[1];
    const userWinMatch = full.match(/^[A-Za-z]:[/\\]Users[/\\]([^/\\]+)/i);
    if (userWinMatch && PLACEHOLDER_USERNAMES.has(userWinMatch[1].toLowerCase())) {
      continue;
    }
    if (!hits.includes(full)) {
      hits.push(full);
    }
  }
  return hits;
}

function findRealConversationUris(text) {
  const uriRegex = new RegExp('conversation:' + '\\/\\/[0-9a-f-]{8,}', 'gi');
  return text.match(uriRegex) || [];
}

function findBidiControlChars(text) {
  const bidiRegex = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
  return text.match(bidiRegex) || [];
}

function findEmojiChars(text) {
  const emojiRegex = /\p{Extended_Pictographic}/gu;
  return text.match(emojiRegex) || [];
}

function parseSkillFrontmatter(content) {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return null;
  const lines = fmMatch[1].split(/\r?\n/);
  const parsed = { name: '', description: '' };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (key !== 'name' && key !== 'description') continue;
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+\S/.test(lines[j]) || lines[j].trim() === '') {
          if (lines[j].trim()) parts.push(lines[j].trim());
          i = j;
        } else {
          break;
        }
      }
      parsed[key] = parts.join(' ').trim();
    } else {
      parsed[key] = val.replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return parsed;
}

function extractRelativeMarkdownLinks(markdownText) {
  const stripped = markdownText
    .replace(/^[ \t]*`{3,}[^\r\n]*\r?\n[\s\S]*?^[ \t]*`{3,}[ \t]*$/gm, '')
    .replace(/^[ \t]*~{3,}[^\r\n]*\r?\n[\s\S]*?^[ \t]*~{3,}[ \t]*$/gm, '')
    .replace(/`[^`\r\n]+`/g, '');
  const targets = [];
  const linkRegex = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let match;
  while ((match = linkRegex.exec(stripped)) !== null) {
    let raw = match[1].trim();
    if (!raw || /[<>{}]/.test(raw)) continue;
    raw = raw.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
    if (!raw) continue;
    if (/^(?:https?:|mailto:|file:|data:|#)/i.test(raw)) continue;
    if (raw.startsWith('/')) continue;
    const cleanTarget = raw.split('#')[0].split('?')[0].trim();
    if (!cleanTarget) continue;
    let decoded = cleanTarget;
    try {
      decoded = decodeURIComponent(cleanTarget);
    } catch {}
    targets.push(decoded);
  }
  return targets;
}

function extractFirstChangelogVersion(markdownText) {
  const lines = String(markdownText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (/^##\s+/.test(line)) {
      const m = line.match(
        /^##\s+v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)(?=$|[\s（(:：\-—])/
      );
      assert.ok(m, `CHANGELOG.md 首个二级标题格式非法（应为 ## vX.Y.Z）：${line}`);
      return m[1];
    }
  }
  assert.fail('CHANGELOG.md 中未找到 ## vX.Y.Z 版本标题');
}

function extractFallbackVersionLiteral(sourceText, constName, relPath) {
  const re = new RegExp(
    `(?:export\\s+)?const\\s+${escapeRegExp(constName)}\\s*=\\s*typeof\\s+__TIANGONG_VERSION__\\s*!==\\s*['"]undefined['"]\\s*\\?\\s*__TIANGONG_VERSION__\\s*:\\s*(['"])([^'"]+)\\1\\s*;`
  );
  const match = String(sourceText || '').match(re);
  assert.ok(match, `${relPath} 中未找到合法的 ${constName} 回退版本声明`);
  return match[2];
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'else', 'do', 'await', 'yield', 'of'
]);

/**
 * 词法级剥离 JS // 与 /*...* / 注释（保留换行），同时记录字面量/正则非代码区间与字符串文本
 */
function analyzeJsSource(sourceText) {
  const src = String(sourceText || '');
  let out = '';
  const nonCodeRanges = [];
  const stringLiterals = [];
  let i = 0;
  const len = src.length;
  const tplStack = [];
  let prevNonWs = '';
  let prevWord = '';
  let afterWsOrComment = false;
  let prevWordWasProp = false;

  function scanTemplateChunk() {
    let chunkText = '';
    while (i < len) {
      const c = src[i];
      if (c === '\\') {
        out += c;
        chunkText += c;
        i += 1;
        if (i < len) {
          out += src[i];
          chunkText += src[i];
          i += 1;
        }
        continue;
      }
      if (c === '$' && src[i + 1] === '{') {
        out += '${';
        i += 2;
        tplStack.push(1);
        prevNonWs = '{';
        prevWord = '';
        afterWsOrComment = false;
        prevWordWasProp = false;
        return { ended: false, chunkText };
      }
      out += c;
      i += 1;
      if (c === '`') {
        prevNonWs = '`';
        prevWord = '';
        afterWsOrComment = false;
        prevWordWasProp = false;
        return { ended: true, chunkText };
      }
      chunkText += c;
    }
    return { ended: true, chunkText };
  }

  while (i < len) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      while (i < len && src[i] !== '\n') i += 1;
      out += ' ';
      afterWsOrComment = true;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      if (i < len) i += 2;
      out += ' ';
      afterWsOrComment = true;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = out.length;
      let lit = '';
      out += ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === '\\') {
          lit += c;
          if (i < len) {
            out += src[i];
            lit += src[i];
            i += 1;
          }
          continue;
        }
        if (c === quote) break;
        lit += c;
      }
      nonCodeRanges.push([start, out.length]);
      stringLiterals.push(lit);
      prevNonWs = quote;
      prevWord = '';
      afterWsOrComment = false;
      prevWordWasProp = false;
      continue;
    }
    if (ch === '`') {
      const start = out.length;
      out += ch;
      i += 1;
      const { ended, chunkText } = scanTemplateChunk();
      nonCodeRanges.push([start, out.length - (ended ? 0 : 2)]);
      if (chunkText) stringLiterals.push(chunkText);
      continue;
    }
    if (ch === '}' && tplStack.length > 0) {
      const top = tplStack[tplStack.length - 1];
      if (top === 1) {
        tplStack.pop();
        const start = out.length;
        out += '}';
        i += 1;
        const { ended, chunkText } = scanTemplateChunk();
        nonCodeRanges.push([start + 1, out.length - (ended ? 0 : 2)]);
        if (chunkText) stringLiterals.push(chunkText);
        continue;
      }
      tplStack[tplStack.length - 1] = top - 1;
    }
    if (ch === '{' && tplStack.length > 0) {
      tplStack[tplStack.length - 1] += 1;
    }
    if (ch === '/') {
      const isRegex =
        !prevNonWs ||
        '(=[,;:!&|?+-*%^~<>{}\n'.includes(prevNonWs) ||
        (!prevWordWasProp && REGEX_PRECEDING_KEYWORDS.has(prevWord));
      if (isRegex) {
        const start = out.length;
        out += ch;
        i += 1;
        let inClass = false;
        while (i < len) {
          const c = src[i];
          out += c;
          i += 1;
          if (c === '\\') {
            if (i < len) {
              out += src[i];
              i += 1;
            }
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          else if (c === '\n') break;
        }
        nonCodeRanges.push([start, out.length]);
        prevNonWs = '/';
        prevWord = '';
        afterWsOrComment = false;
        prevWordWasProp = false;
        continue;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        if (afterWsOrComment || !/[A-Za-z0-9_$]/.test(prevNonWs)) {
          prevWordWasProp = prevNonWs === '.';
          prevWord = ch;
        } else {
          prevWord += ch;
        }
      } else {
        prevWord = '';
        prevWordWasProp = false;
      }
      afterWsOrComment = false;
      prevNonWs = ch;
    } else if (ch === '\n') {
      prevNonWs = '\n';
      prevWord = '';
      prevWordWasProp = false;
      afterWsOrComment = false;
    } else {
      afterWsOrComment = true;
    }
    i += 1;
  }
  return { stripped: out, nonCodeRanges, stringLiterals };
}

function isOffsetInRanges(pos, ranges) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = ranges[mid];
    if (pos < start) hi = mid - 1;
    else if (pos >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

function extractModuleSpecifiers(stripped, nonCodeRanges) {
  const specs = [];
  const patterns = [
    /(?:^|[;\n\r{}])\s*import\s+(?:type\s+)?(?:[\w$,*{}\s]+?)\s+from\s+(['"])([^'"]+)\1/g,
    /(?:^|[;\n\r{}])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[\w$,*{}\s]*\})\s+from\s+(['"])([^'"]+)\1/g,
    /(?:^|[;\n\r{}])\s*import\s*(['"])([^'"]+)\1/g,
    /\b(?:import|require)\s*\(\s*(['"])([^'"]+)\1\s*(?:[,)])/g
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(stripped)) !== null) {
      const kwMatch = match[0].match(/\b(?:import|export|require)\b/);
      const kwPos = kwMatch ? match.index + kwMatch.index : match.index;
      if (isOffsetInRanges(kwPos, nonCodeRanges)) continue;
      specs.push(match[2]);
    }
  }
  return specs;
}

function resolveRelativeModulePath(fromFileAbs, spec) {
  const base = resolve(dirname(fromFileAbs), spec);
  const candidates = [base, `${base}.mjs`, join(base, 'index.mjs')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && candidate.endsWith('.mjs')) {
      return candidate;
    }
  }
  return '';
}

test('常驻规则体积红线：rules/AGENTS.md 无 BOM 且 UTF-8 字节数 <= 12288', () => {
  const raw = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'));
  assert.equal(hasUtf8Bom(raw), false, 'rules/AGENTS.md 不得包含 UTF-8 BOM');
  assert.ok(
    raw.byteLength <= MAX_AGENTS_RULES_BYTES,
    `rules/AGENTS.md UTF-8 字节数（${raw.byteLength}）超过 ${MAX_AGENTS_RULES_BYTES} 上限`
  );
});

test('核心逃生口一致性：全部核心逃生口在 README.md 与 src/modules/quota-guard/*.mjs 中均无遗漏', () => {
  const readmeText = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  const guardDir = join(REPO_ROOT, 'src', 'modules', 'quota-guard');
  const guardFiles = readdirSync(guardDir).filter((name) => name.endsWith('.mjs'));
  assert.ok(guardFiles.length > 0, 'src/modules/quota-guard 目录不能为空');

  const implementedTags = new Set();
  const callPattern = /\bhasEscapeHatch\s*\(\s*(?:[^();]|(?:\([^()]*\)))+?,\s*(['"])(#[^'"]+)\1\s*\)/g;
  for (const name of guardFiles) {
    const raw = readFileSync(join(guardDir, name), 'utf8');
    const { stripped, nonCodeRanges } = analyzeJsSource(raw);
    callPattern.lastIndex = 0;
    let match;
    while ((match = callPattern.exec(stripped)) !== null) {
      if (!isOffsetInRanges(match.index, nonCodeRanges)) {
        implementedTags.add(match[2]);
      }
    }
  }

  assert.deepEqual(
    [...implementedTags].sort(),
    [...CORE_ESCAPE_HATCHES].sort(),
    'src/modules/quota-guard/*.mjs 中实际调用的 hasEscapeHatch 标签集合与 CORE_ESCAPE_HATCHES 不一致'
  );

  for (const tag of CORE_ESCAPE_HATCHES) {
    assert.equal(
      hasEscapeHatchTag(readmeText, tag),
      true,
      `README.md 缺少核心逃生口说明：${tag}`
    );
  }
});

test('分发多端同步：DEPLOY_FILES 与 scripts/install.ps1、scripts/install.sh 双向一致且 dist/*.mjs 均有构建输出', () => {
  const ps1Text = readFileSync(join(REPO_ROOT, 'scripts', 'install.ps1'), 'utf8');
  const shText = readFileSync(join(REPO_ROOT, 'scripts', 'install.sh'), 'utf8');
  const buildText = readFileSync(join(REPO_ROOT, 'scripts', 'build.mjs'), 'utf8');

  const installPairs = parseInstallPs1Files(ps1Text);
  assert.ok(installPairs.length > 0, 'scripts/install.ps1 $files 列表不能为空');

  for (const pair of installPairs) {
    assert.equal(
      pair.src,
      pair.dst,
      `scripts/install.ps1 中源路径与目标路径不一致：${pair.src} -> ${pair.dst}`
    );
  }

  const installSet = new Set(installPairs.map((p) => p.dst));
  assert.equal(
    installSet.size,
    installPairs.length,
    'scripts/install.ps1 $files 存在重复条目'
  );

  const shEntries = parseInstallShFiles(shText);
  assert.ok(shEntries.length > 0, 'scripts/install.sh DEPLOY_FILES 列表不能为空');
  const shSet = new Set(shEntries);
  assert.equal(
    shSet.size,
    shEntries.length,
    'scripts/install.sh DEPLOY_FILES 存在重复条目'
  );

  const deploySet = new Set(DEPLOY_FILES);
  assert.equal(
    deploySet.size,
    DEPLOY_FILES.length,
    'src/core/release-package.mjs DEPLOY_FILES 存在重复条目'
  );

  const missingInInstall = DEPLOY_FILES.filter((f) => !installSet.has(f));
  const extraInInstall = [...installSet].filter((f) => !deploySet.has(f));
  assert.deepEqual(
    missingInInstall,
    [],
    `scripts/install.ps1 缺少 DEPLOY_FILES 中的条目：${missingInInstall.join(', ')}`
  );
  assert.deepEqual(
    extraInInstall,
    [],
    `scripts/install.ps1 包含超出 DEPLOY_FILES 的条目：${extraInInstall.join(', ')}`
  );

  const missingInSh = DEPLOY_FILES.filter((f) => !shSet.has(f));
  const extraInSh = [...shSet].filter((f) => !deploySet.has(f));
  assert.deepEqual(
    missingInSh,
    [],
    `scripts/install.sh 缺少 DEPLOY_FILES 中的条目：${missingInSh.join(', ')}`
  );
  assert.deepEqual(
    extraInSh,
    [],
    `scripts/install.sh 包含超出 DEPLOY_FILES 的条目：${extraInSh.join(', ')}`
  );

  for (const reqFile of REQUIRED_CORE_FILES) {
    assert.ok(
      deploySet.has(reqFile),
      `DEPLOY_FILES 缺少 REQUIRED_CORE_FILES 必需文件：${reqFile}`
    );
  }

  const builtOutputs = parseBuildOutputMjs(buildText);
  const deployDistMjs = DEPLOY_FILES.filter((f) => f.startsWith('dist/') && f.endsWith('.mjs'));
  assert.ok(deployDistMjs.length > 0, 'DEPLOY_FILES 应包含 dist/*.mjs 产物');

  const missingInBuild = deployDistMjs.filter((f) => !builtOutputs.has(f));
  assert.deepEqual(
    missingInBuild,
    [],
    `scripts/build.mjs 缺少 DEPLOY_FILES 中声明的构建输出：${missingInBuild.join(', ')}`
  );

  for (const relPath of DEPLOY_FILES) {
    if (relPath.startsWith('dist/')) continue;
    assert.equal(
      existsSync(join(REPO_ROOT, ...relPath.split('/'))),
      true,
      `DEPLOY_FILES 声明的非构建源文件不存在：${relPath}`
    );
  }
});

test('编码与跨平台脚本规范回归：ps1 保留 UTF-8 BOM、sh 无 BOM 且严格 LF、核心 JSON 配置无 BOM 且合法', () => {
  for (const ps1Rel of ['scripts/install.ps1', 'scripts/uninstall.ps1']) {
    const absPs1 = join(REPO_ROOT, ...ps1Rel.split('/'));
    assert.equal(existsSync(absPs1), true, `${ps1Rel} 必须存在`);
    const ps1Bytes = readFileSync(absPs1);
    assert.equal(
      hasUtf8Bom(ps1Bytes),
      true,
      `${ps1Rel} 必须保留 UTF-8 BOM（兼容 Windows PowerShell 5.1 中文解析）`
    );
  }

  const uninstallPs1Text = readFileSync(join(REPO_ROOT, 'scripts', 'uninstall.ps1'), 'utf8');
  for (const flag of ['-TargetDir', '-DataDir', '-KeepSettings', '-PurgeData', '-Force']) {
    assert.equal(
      uninstallPs1Text.includes(flag),
      true,
      `scripts/uninstall.ps1 缺少必需参数：${flag}`
    );
  }

  for (const shRel of ['scripts/install.sh', 'scripts/uninstall.sh']) {
    const absSh = join(REPO_ROOT, ...shRel.split('/'));
    assert.equal(existsSync(absSh), true, `${shRel} 必须存在`);
    const shBytes = readFileSync(absSh);
    assert.equal(hasUtf8Bom(shBytes), false, `${shRel} 不得包含 UTF-8 BOM`);
    assert.equal(shBytes.includes(0x0d), false, `${shRel} 不得包含 CRLF 或 CR（必须为纯 LF 换行）`);
    const shText = shBytes.toString('utf8');
    assert.equal(shText.startsWith('#!/usr/bin/env bash\n'), true, `${shRel} 必须以 #!/usr/bin/env bash 开头`);
    assert.equal(shText.includes('set -euo pipefail'), true, `${shRel} 必须开启 set -euo pipefail`);
  }

  const installShText = readFileSync(join(REPO_ROOT, 'scripts', 'install.sh'), 'utf8');
  for (const token of ['--target-dir', '--skip-build', '/runtime/stop?onlyIfIdle=1']) {
    assert.equal(
      installShText.includes(token),
      true,
      `scripts/install.sh 缺少必需特性或参数：${token}`
    );
  }

  const uninstallShText = readFileSync(join(REPO_ROOT, 'scripts', 'uninstall.sh'), 'utf8');
  for (const flag of ['--target-dir', '--data-dir', '--keep-settings', '--purge-data', '--force']) {
    assert.equal(
      uninstallShText.includes(flag),
      true,
      `scripts/uninstall.sh 缺少必需参数：${flag}`
    );
  }

  // Minor-2：保留数据模式下 TARGET_DIR 包含或等于 DATA_DIR 必须触发安全拦截
  assert.equal(
    uninstallPs1Text.includes('Test-IsAncestorOrSamePath -CandidateNorm $TargetNorm -ProtectedNorm $DataNorm'),
    true,
    'scripts/uninstall.ps1 缺少保留数据模式下目标目录覆盖数据目录的祖先校验'
  );
  assert.equal(
    uninstallShText.includes('is_ancestor_or_same "${TARGET_NORM}" "${DATA_NORM}"'),
    true,
    'scripts/uninstall.sh 缺少保留数据模式下目标目录覆盖数据目录的祖先校验'
  );

  if (process.platform === 'win32') {
    const tmpBase = mkdtempSync(join(tmpdir(), 'tg-uninst-guard-'));
    try {
      const parentTarget = join(tmpBase, 'tiangong');
      const nestedData = join(parentTarget, 'data');
      mkdirSync(nestedData, { recursive: true });
      const res = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(REPO_ROOT, 'scripts', 'uninstall.ps1'),
          '-TargetDir',
          parentTarget,
          '-DataDir',
          nestedData,
          '-Force'
        ],
        { encoding: 'utf8', timeout: 10000 }
      );
      assert.notEqual(res.status, 0, '保留数据模式下 TargetDir 包含 DataDir 必须退出失败');
      assert.equal(existsSync(nestedData), true, '拦截后严禁删除用户数据目录');
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  }

  // Major-2：/evolve 技能禁止只读子代理写盘，必须由主会话写临时文件后导入
  const evolveSkillText = readFileSync(join(REPO_ROOT, 'skills', 'evolve', 'SKILL.md'), 'utf8');
  assert.equal(evolveSkillText.includes('staleAnchorCount === 0'), true, 'skills/evolve/SKILL.md 应检查 staleAnchorCount === 0');
  assert.equal(evolveSkillText.includes('不执行任何文件写入'), true, 'skills/evolve/SKILL.md 必须明确只读子代理不执行任何文件写入');
  assert.equal(evolveSkillText.includes('由主会话将子代理返回的提案'), true, 'skills/evolve/SKILL.md 必须明确由主会话写临时 JSON 文件');
  assert.equal(evolveSkillText.includes('review.command'), true, 'skills/evolve/SKILL.md 必须要求执行 scan 输出的审阅标记命令');
  assert.equal(evolveSkillText.includes('不要执行第 4 步'), true, 'skills/evolve/SKILL.md 必须明确导入致命失败时不标记已审阅');

  for (const relPath of JSON_CONFIG_FILES) {
    const absPath = join(REPO_ROOT, ...relPath.split('/'));
    const bytes = readFileSync(absPath);
    assert.equal(hasUtf8Bom(bytes), false, `${relPath} 不得包含 UTF-8 BOM`);
    assert.doesNotThrow(
      () => JSON.parse(bytes.toString('utf8')),
      `${relPath} 必须为合法 JSON`
    );
  }
});

test('隐私与文本卫生回归：DEPLOY_FILES 文本文件不含个人绝对路径、真实 conversation URI、Bidi 字符或 emoji', () => {
  const textFiles = DEPLOY_FILES.filter((relPath) => {
    if (relPath.startsWith('dist/')) return false;
    return !SKIP_TEXT_HYGIENE_EXTS.has(extname(relPath).toLowerCase());
  });

  for (const relPath of textFiles) {
    const text = readFileSync(join(REPO_ROOT, ...relPath.split('/')), 'utf8');
    assert.deepEqual(
      findPersonalAbsPaths(text),
      [],
      `${relPath} 不得包含本机个人绝对路径`
    );
    assert.deepEqual(
      findRealConversationUris(text),
      [],
      `${relPath} 不得包含真实会话 UUID 链接`
    );
    assert.deepEqual(
      findBidiControlChars(text),
      [],
      `${relPath} 不得包含 Unicode Bidi 隐藏控制字符`
    );
    assert.deepEqual(
      findEmojiChars(text),
      [],
      `${relPath} 不得包含 emoji 字符`
    );
  }
});

test('技能契约回归：全部 skills/*/SKILL.md 均具有合法 name 与 description frontmatter', () => {
  const skillsDir = join(REPO_ROOT, 'skills');
  const entries = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(entries.length > 0, 'skills 目录不能为空');

  for (const entry of entries) {
    const relPath = `skills/${entry.name}/SKILL.md`;
    const absPath = join(skillsDir, entry.name, 'SKILL.md');
    assert.equal(existsSync(absPath), true, `技能目录缺少 SKILL.md：${relPath}`);
    const content = readFileSync(absPath, 'utf8');
    const fm = parseSkillFrontmatter(content);
    assert.ok(fm, `${relPath} 缺失合法的 YAML frontmatter（--- 到 ---）`);
    assert.ok(fm.name.length > 0, `${relPath} frontmatter 缺少非空 name`);
    assert.equal(fm.name, entry.name, `${relPath} frontmatter name（${fm.name}）与目录名不一致`);
    assert.ok(fm.description.length > 0, `${relPath} frontmatter 缺少非空 description`);
  }
});

test('站内文档链接回归：README.md 与 skills/*/SKILL.md 中的相对 Markdown 链接目标文件均存在', () => {
  const mdFiles = ['README.md'];
  const skillsDir = join(REPO_ROOT, 'skills');
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      mdFiles.push(`skills/${entry.name}/SKILL.md`);
    }
  }

  for (const relPath of mdFiles) {
    const absPath = join(REPO_ROOT, ...relPath.split('/'));
    const text = readFileSync(absPath, 'utf8');
    const links = extractRelativeMarkdownLinks(text);
    for (const target of links) {
      const resolved = resolve(dirname(absPath), target);
      assert.equal(
        existsSync(resolved),
        true,
        `${relPath} 存在死链：(${target}) -> 目标文件不存在`
      );
    }
  }
});

test('版本号全处一致性回归：package.json、plugin.json、CHANGELOG.md 与 6 处源码 fallback 严格一致', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgVersion = String(pkg?.version || '').trim();
  assert.match(
    pkgVersion,
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/,
    `package.json version 格式非法：${pkgVersion}`
  );

  const pluginMeta = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(
    pluginMeta?.version,
    pkgVersion,
    `plugin.json version（${pluginMeta?.version}）与 package.json（${pkgVersion}）不一致`
  );

  const changelogText = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const changelogVersion = extractFirstChangelogVersion(changelogText);
  assert.equal(
    changelogVersion,
    pkgVersion,
    `CHANGELOG.md 首个 ## vX.Y.Z 版本（${changelogVersion}）与 package.json（${pkgVersion}）不一致`
  );

  for (const { relPath, constName } of VERSION_FALLBACK_SOURCES) {
    const text = readFileSync(join(REPO_ROOT, ...relPath.split('/')), 'utf8');
    const fallbackVer = extractFallbackVersionLiteral(text, constName, relPath);
    assert.equal(
      fallbackVer,
      pkgVersion,
      `${relPath} 的 ${constName} 回退版本（${fallbackVer}）与 package.json（${pkgVersion}）不一致`
    );
  }
});

test('Hook 严禁打开 evolution.db 红线：直属文件禁引 node:sqlite，且 hooks 静态导入闭包隔离演进写库模块与 evolution.db', () => {
  const hooksDir = join(REPO_ROOT, 'src', 'hooks');
  const guardDir = join(REPO_ROOT, 'src', 'modules', 'quota-guard');
  const hookFiles = readdirSync(hooksDir).filter((name) => name.endsWith('.mjs')).map((name) => `src/hooks/${name}`);
  const guardFiles = readdirSync(guardDir).filter((name) => name.endsWith('.mjs')).map((name) => `src/modules/quota-guard/${name}`);
  const frictionLogRel = 'src/core/friction-log.mjs';

  assert.ok(hookFiles.length > 0, 'src/hooks/*.mjs 不能为空');
  assert.ok(guardFiles.length > 0, 'src/modules/quota-guard/*.mjs 不能为空');
  assert.equal(existsSync(join(REPO_ROOT, ...frictionLogRel.split('/'))), true, `${frictionLogRel} 必须存在`);

  // 1. 直属文件（剥离注释后）严禁引用 node:sqlite
  const directFiles = [...hookFiles, ...guardFiles, frictionLogRel];
  for (const relPath of directFiles) {
    const raw = readFileSync(join(REPO_ROOT, ...relPath.split('/')), 'utf8');
    const { stripped, stringLiterals } = analyzeJsSource(raw);
    assert.equal(
      stripped.includes('node:sqlite') || stringLiterals.some((lit) => lit.includes('node:sqlite')),
      false,
      `${relPath} 违反 Hook 红线：严禁引用 node:sqlite`
    );
  }

  // 2. 从全部 src/hooks/*.mjs 出发的相对路径静态导入闭包遍历（含间接 src/core/*.mjs 与 src/sidecar/*.mjs）
  const forbiddenModuleRe = /(?:^|\/)(?:evolution-store|evolution-engine|friction-collector|repo-memory-sync|external-sources)(?:\.mjs|\/|$)/i;
  const visited = new Set();
  const queue = hookFiles.map((rel) => join(REPO_ROOT, ...rel.split('/')));

  while (queue.length > 0) {
    const currentAbs = queue.shift();
    if (visited.has(currentAbs)) continue;
    visited.add(currentAbs);

    const relPath = relative(REPO_ROOT, currentAbs).replace(/\\/g, '/');
    assert.equal(
      forbiddenModuleRe.test(relPath),
      false,
      `${relPath} 违反 Hook 红线：禁止出现在 Hook 静态可达闭包中`
    );

    const raw = readFileSync(currentAbs, 'utf8');
    const { stripped, nonCodeRanges, stringLiterals } = analyzeJsSource(raw);

    for (const lit of stringLiterals) {
      assert.equal(
        lit.includes('evolution.db'),
        false,
        `${relPath} 违反 Hook 红线：去注释源码字面量严禁包含 evolution.db`
      );
    }

    const specs = extractModuleSpecifiers(stripped, nonCodeRanges);
    for (const spec of specs) {
      const cleanSpec = spec.split(/[?#]/)[0].replace(/\\/g, '/');
      assert.equal(
        forbiddenModuleRe.test(cleanSpec),
        false,
        `${relPath} 违反 Hook 红线：严禁导入 ${spec}`
      );
      if (cleanSpec.startsWith('.')) {
        const targetAbs = resolveRelativeModulePath(currentAbs, cleanSpec);
        if (targetAbs && !visited.has(targetAbs)) {
          queue.push(targetAbs);
        }
      }
    }
  }

  const visitedRelPaths = new Set([...visited].map((abs) => relative(REPO_ROOT, abs).replace(/\\/g, '/')));
  assert.ok(visitedRelPaths.size > directFiles.length, 'Hook 静态可达闭包应覆盖间接依赖的核心模块');
  assert.equal(visitedRelPaths.has(frictionLogRel), true, 'Hook 静态可达闭包应覆盖 src/core/friction-log.mjs');
});

test('Hook 红线词法分析对抗自检：空白/注释切分关键字与点号属性访问后除法不误判正则', () => {
  const kwAfterIdentCases = [
    "const hit = x in /a'b/;\nimport foo from './evolution-store.mjs';",
    "const hit = x\t/* split */ in /a'b/;\nimport foo from './evolution-engine.mjs';"
  ];
  for (const sample of kwAfterIdentCases) {
    const { stripped, nonCodeRanges } = analyzeJsSource(sample);
    const specs = extractModuleSpecifiers(stripped, nonCodeRanges);
    assert.equal(
      specs.some((s) => s.includes('evolution-')),
      true,
      `空白/注释后的正则前导关键字被误判，导致漏检后续 import：${sample}`
    );
  }

  const propDivSamples = [
    "const v = obj.return / 2; const s = 'evolution.db';",
    "const v = obj?.return / 2; const s = 'evolution.db';",
    "const v = obj . /* comment */ return / 2; const s = 'evolution.db';"
  ];
  for (const sample of propDivSamples) {
    const { stringLiterals } = analyzeJsSource(sample);
    assert.equal(
      stringLiterals.includes('evolution.db'),
      true,
      `点号属性访问后除法被误判为正则，导致漏检同行字符串字面量：${sample}`
    );
  }

  const propDivImportSample = "const v = a.of / b; import foo from './evolution-store.mjs';";
  const propAnalyzed = analyzeJsSource(propDivImportSample);
  assert.deepEqual(
    extractModuleSpecifiers(propAnalyzed.stripped, propAnalyzed.nonCodeRanges),
    ['./evolution-store.mjs'],
    '点号属性名命中 REGEX_PRECEDING_KEYWORDS 时，后续 / 应识别为除法而非吞噬同行 import'
  );

  const positiveRegexSample = "function f() { return /a'b/; }\nconst s = 'evolution.db';";
  const positiveAnalyzed = analyzeJsSource(positiveRegexSample);
  assert.equal(
    positiveAnalyzed.stringLiterals.includes('evolution.db'),
    true,
    '真正的 return /regex/ 仍应正确闭合正则字面量而不吞噬后续字符串'
  );
});
