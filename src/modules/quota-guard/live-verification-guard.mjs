/**
 * Quota Guard - 实机流程验证兜底门禁（Stop Hook）
 *
 * 目标：弥补 Antigravity / Gemini 修改代码后常止步于「构建/单测通过」却未从真实入口实机走通流程的短板。
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层非自动化主会话生效（Swarm worker / 子代理 / 工作流子智能体 / 定时自动化均豁免）
 * 2. 零高频 PostToolUse 开销：仅在 Stop 阶段按需读取 transcript.jsonl 尾部（上限 2MB），只扫描本轮最新用户消息之后轨迹
 * 3. 精准过滤非业务源码写入：纯文档（.md/.txt）、图片/产物目录、锁文件与纯测试文件修改不触发拦截
 * 4. 高置信度四档命令分类：区分日常查询/管道格式化（忽略）、纯构建/静态检查/单测（不足以替代实机）、临时/脑区目录次级验证脚手架（secondary，须升级实测或补充重点风险披露）与真实入口/E2E/接口/服务/浏览器实测（live，放行）
 * 5. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按最后一次源码写入锚定的持久化去重键（同一批改动最多提醒 1 次）
 */

import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { getAntigravityRoot, isAutomationHookPayload, isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import { unwrapJsonString } from '../../core/insights-contract.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { requirePlainPath } from '../../core/secret-scan.mjs';
import { classifyToolResult, parseBatchCheckReceipts, pendingToolBatch, resultHeader, toolCallKey } from '../../core/tool-result.mjs';
import { hasEscapeHatch } from './helpers.mjs';

const MAX_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_TAIL_BYTES = 6 * 1024 * 1024;
const MAX_WORKER_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_SWARM_WORKERS_SCAN = 24;

const DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const SHELL_COMMAND_TOOLS = new Set([
  'run_command'
]);

const BATCH_CHECKS_TOOLS = new Set([
  'mcp_agy-fast_fast_run_checks',
  'fast_run_checks',
  'mcp__agy-fast__fast_run_checks'
]);

// 只认实际观察页面/应用的工具。启动服务、查历史日志、派工、投递消息均不是本轮实测。
const OBSERVATION_TOOL_RE = /^(?:webview_browser|(?:browser_|playwright_|puppeteer_|chrome_devtools_)?(?:navigate(?:_page)?|(?:take_)?(?:screenshot|snapshot)|evaluate(?:_script)?|scrape|click|type|wait_for|waitfor|network_requests|list_network_requests))$/i;
const BROWSER_SERVER_RE = /^(?:playwright|chrome[-_]devtools|puppeteer|browser|windows[-_]mcp)$/i;

function isObservationTool(tool, server = '') {
  const name = tool.replace(/^mcp_+(?:playwright|chrome[-_]devtools|puppeteer|browser|windows[-_]mcp)_+/i, '');
  return OBSERVATION_TOOL_RE.test(name) && (name !== tool || BROWSER_SERVER_RE.test(server) ||
    /^(?:webview_browser|browser_|playwright_|puppeteer_|chrome_devtools_)/i.test(name));
}

const OBSERVATION_EVIDENCE = [
  /^[-# ]*(?:(?:Page |DOM )?Snapshot|(?:Page )?Title):[ \t]*\S/im,
  /^[-# ]*(?:Screenshot|Captured screenshot|Saved screenshot|Took a screenshot)\b[^\r\n]*\.(?:png|jpe?g|webp)\b/im,
  /^(?:[ \t]*- [^\r\n]*\[ref=\w+\]|uid=\S+ RootWebArea\b)/im,
  /^\[?(?:GET|POST|PUT|PATCH|DELETE)\]? https?:\/\/\S+\s+=>\s+\[?2\d\d\b/im
];

function hasObservationEvidence(entry) {
  const { body } = resultHeader(entry.content);
  const data = entry.structuredContent ?? entry.structured_content;
  if (/^(?:Command exited with code|[-# ]*(?:Error|Failed|Timeout)\b)/im.test(body)) return false;
  if (typeof data?.snapshot === 'string' && data.snapshot.trim()) return true;
  return OBSERVATION_EVIDENCE.some(re => re.test(body));
}

const IGNORED_DOC_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.log', '.csv', '.tsv',
  '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp',
  '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.lock'
]);

const IGNORED_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'composer.lock',
  'cargo.lock',
  'poetry.lock',
  'gemfile.lock',
  'license',
  'license.txt',
  'license.md',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmignore',
  '.editorconfig',
  '.prettierrc',
  'changelog.md',
  'readme.md'
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.vue', '.svelte', '.astro', '.html', '.htm', '.css', '.scss', '.sass', '.less',
  '.py', '.pyw', '.cs', '.fs', '.vb', '.csproj', '.fsproj', '.sln',
  '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp',
  '.php', '.rb', '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.psd1', '.bat', '.cmd',
  '.sql', '.gd', '.lua', '.glsl', '.wgsl', '.hlsl', '.vert', '.frag',
  '.proto', '.graphql', '.gql', '.razor', '.cshtml', '.xaml', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.json', '.jsonc',
  '.dockerfile', '.tf', '.bicep', '.nix', '.zig', '.dart', '.swift', '.ex', '.exs'
]);

const CODE_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'cmakelists.txt',
  'justfile',
  'procfile',
  'rakefile',
  'gemfile'
]);

const IGNORED_SHELL_PROGRAMS = new Set([
  'git', 'gh', 'ls', 'dir', 'll', 'pwd', 'cd', 'chdir', 'set-location', 'sl', 'pushd', 'popd',
  'cat', 'type', 'head', 'tail', 'less', 'more', 'wc', 'sort', 'uniq', 'cut', 'awk', 'sed',
  'find', 'findstr', 'fd', 'rg', 'ripgrep', 'grep', 'select-string', 'get-content', 'gc',
  'get-childitem', 'gci', 'get-item', 'test-path', 'resolve-path', 'split-path', 'join-path',
  'mkdir', 'md', 'new-item', 'ni', 'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri',
  'mv', 'move', 'move-item', 'mi', 'cp', 'copy', 'copy-item', 'ci', 'xcopy', 'robocopy',
  'touch', 'echo', 'write-output', 'write-host', 'printf', 'which', 'where', 'get-command', 'gcm',
  'set', 'export', 'unset', 'env', 'printenv', 'true', 'false', 'clear', 'cls',
  'sleep', 'start-sleep', 'chmod', 'chown', 'ln', 'tar', 'zip', 'unzip',
  'compress-archive', 'expand-archive', 'stat', 'file', 'tree', 'diff', 'fc', 'comp',
  'certutil', 'shasum', 'sha256sum', 'md5sum', 'get-filehash',
  // PowerShell 常见只读/管道/格式化/进程清理别名与 Unix/Windows 查询清理工具
  'select', 'where', 'ft', 'fl', 'fw', 'gps', 'spps', 'gsv', 'gl', 'gv', 'sv', 'rv',
  'sc', 'ac', 'clc', 'clv', 'oh', 'tee', 'foreach', 'measure', 'group', 'compare',
  'gm', 'gp', 'sp', 'rp', 'rni',
  'ps', 'kill', 'pkill', 'killall', 'pgrep', 'tasklist', 'taskkill', 'wmic',
  'lsof', 'ss', 'netstat', 'ip', 'ifconfig', 'ipconfig', 'ping', 'nslookup', 'dig',
  'arp', 'route', 'tracert', 'traceroute', 'hostname', 'whoami', 'id', 'uname', 'date',
  'uptime', 'df', 'du', 'free', 'jq', 'yq', 'xargs', 'tr', 'column', 'nl', 'rev',
  'paste', 'comm', 'cmp', 'basename', 'dirname', 'realpath', 'readlink', 'seq', 'yes',
  'attrib', 'icacls', 'cacls', 'takeown', 'scp', 'rsync', 'sftp',
  // 纯壳控制流关键字（含块体的 if/while/try 等会在 classifySingleStage 中单独递归检测块体）
  'exit', 'return', 'break', 'continue', 'throw', 'then', 'fi', 'do', 'done',
  'elif', 'esac', 'local', 'readonly', 'declare', 'typeset', 'shift', 'trap', 'wait',
  'param', ':', '[', '[[', 'test'
]);

// PowerShell 标准化 Verb-Noun 只读查询、管道格式化、文件/变量/进程管理 cmdlet（显式不匹配 Invoke-* / Start-* / Restart-*）
const IGNORED_PS_CMDLET_RE = /^(?:get|select|where|format|out|sort|group|measure|foreach|tee|write|read|clear|remove|rename|copy|move|new-item|new-object|add-type|set-item|set-content|add-content|set-location|push-location|pop-location|set-variable|stop|wait|convert(?:from|to)?|export|import|compare|join|split|resolve|show|find|search|trace|debug|limit|skip|take)-[a-z][a-z0-9]*$/i;
const IGNORED_PS_TEST_CMDLET_RE = /^test-(?:path|connection|netconnection|json|modulemanifest|scriptfileinfo)$/i;
const SHELL_BLOCK_CONTROL_RE = /^(?:if|elseif|else|while|until|for|foreach|try|catch|finally|switch)$/i;

const PKG_LEADING_VALUE_FLAGS = new Set([
  '--prefix', '-c', '--cwd', '--dir', '--filter', '-f', '--workspace',
  '--loglevel', '--registry', '--cache', '--userconfig', '--globalconfig'
]);

const BUILD_OR_PUBLISH_SCRIPT_RE = /(?:^|[-_.])(?:build|compile|publish|pack|bundle|lint|format|typecheck)(?:[-_.]|$)/i;

const EXPLICIT_LIVE_PROGRAMS_RE = /^(?:tsx|ts-node|ts-node-esm|deno|flask|fastapi|django-admin|rails|ruby|php|perl|lua|java|kotlin|elixir|mix|iex|pwsh|powershell|bash|sh|zsh|cmd|invoke-expression|invoke-command|icm|ssh|psql|mysql|sqlite3|redis-cli|valkey-cli|mongosh|kubectl|helm|docker|podman)$/;

const E2E_OR_LIVE_RE = /\b(?:playwright|cypress|puppeteer|selenium|webdriver|wdio|k6|locust|artillery|newman|hurl)\b|\b(?:e2e|end[-_]?to[-_]?end|integration|smoke|acceptance)\b/i;

const NETWORK_OR_LIVE_CMD_RE = /^(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest|http|grpcurl|websocat|nc|ncat)\b/i;
const SERVER_SCRIPT_RE = /^(?:start|dev|serve|preview)(?:$|:)/;

export function parseToolArgsObject(raw) {
  const unwrapped = unwrapJsonString(raw);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
    return unwrapped;
  }
  return {};
}

const TRUNCATED_SUFFIX_RE = /\r?\n<truncated \d+ bytes>\s*$/;

function unescapeTruncatedJsonStringPrefix(raw) {
  const cleaned = String(raw || '').replace(TRUNCATED_SUFFIX_RE, '');
  if (!cleaned.startsWith('"')) return cleaned;
  const body = cleaned.slice(1);
  return body
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

export function unwrapString(val) {
  if (val === null || val === undefined) return '';
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'string') {
    if (TRUNCATED_SUFFIX_RE.test(unwrapped)) {
      return unescapeTruncatedJsonStringPrefix(unwrapped);
    }
    return unwrapped;
  }
  if (typeof val === 'string') {
    return TRUNCATED_SUFFIX_RE.test(val) ? unescapeTruncatedJsonStringPrefix(val) : val;
  }
  return '';
}

export function unwrapBool(val) {
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'boolean') return unwrapped;
  if (typeof unwrapped === 'string') return unwrapped.trim().toLowerCase() === 'true';
  return false;
}

export function unwrapArray(val) {
  const unwrapped = unwrapJsonString(val);
  return Array.isArray(unwrapped) ? unwrapped : [];
}

/**
 * 判定写入路径是否属于需要实机流程验证的「实质性业务代码/工程配置」
 * - 排除纯文档、图片、Artifact 脑区、锁文件、规划文件与纯测试文件
 */
export function isSubstantiveCodePath(rawPath) {
  const text = unwrapString(rawPath).trim().replace(/^['"]|['"]$/g, '');
  if (!text) return false;

  const normalized = text.replace(/\\/g, '/').replace(/:\d+(?:-\d+)?$/, '');
  const lower = normalized.toLowerCase();

  // 排除 Antigravity Artifact/Scratch 目录、系统临时目录、天工/Claude 交接与规划元数据
  if (/(?:^|\/)\.gemini\/antigravity\/brain\//.test(lower)) return false;
  if (/(?:^|\/)(?:appdata\/local\/temp|tmp|temp)\//.test(lower)) return false;
  if (/(?:^|\/)(?:\.tiangong\/(?:execution-board\.md|relay-state\.json|swarm-blueprint\.json|pause-checkpoint\.md)|\.claude\/plans\/)/.test(lower)) return false;
  if (/(?:^|\/)release\/release-notes-[^/]+\.md$/.test(lower)) return false;

  const base = basename(lower);
  if (!base) return false;
  if (IGNORED_BASENAMES.has(base)) return false;

  const ext = extname(base);
  if (ext && IGNORED_DOC_EXTS.has(ext)) return false;

  // 排除纯测试/夹具目录及测试文件本身（若仅修改测试，单测运行本身即等价于目标验证）
  if (/(?:^|\/)(?:test|tests|__tests__|__mocks__|spec|specs|fixtures)\//.test(lower)) return false;
  if (/\.(?:test|spec)\.[a-z0-9]+$/.test(base)) return false;
  if (/_test\.(?:go|py|rs|js|mjs|cjs|ts|tsx)$/.test(base)) return false;
  if (/^test_[^/]+\.py$/.test(base)) return false;

  if (CODE_BASENAMES.has(base)) return true;
  if (ext && CODE_EXTS.has(ext)) return true;

  return false;
}

/**
 * 剥离 PowerShell here-string（@"..."@ / @'...'@）正文，防止提交说明或内嵌多行文本被拆分为伪命令
 */
export function stripHereStrings(commandText) {
  return String(commandText || '')
    .replace(/@"[^\r\n]*\r?\n(?:[\s\S]*?\r?\n)?"@/g, '""')
    .replace(/@'[^\r\n]*\r?\n(?:[\s\S]*?\r?\n)?'@/g, "''");
}

/**
 * 按引号外命令分隔符（&& / || / ; / 换行）拆分复合命令行（保留管道 | 作为同段；括号内分号如 for ($i=1; $i -le 6; $i++) 不拆分）
 */
export function splitShellSegments(commandText) {
  const src = stripHereStrings(commandText);
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  let parenDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      parenDepth = 0;
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * 按引号外单管道符 | 拆分同一命令段内的流水线阶段
 */
export function splitPipelineStages(segment) {
  const src = String(segment || '');
  const stages = [];
  let cur = '';
  let quote = '';

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '|' && src[i + 1] !== '|' && src[i - 1] !== '|') {
      if (cur.trim()) stages.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function stripLeadingShellPrefixes(segment) {
  let rest = String(segment || '').trim();
  let invokedWithCallOp = false;
  for (let i = 0; i < 8; i += 1) {
    if (rest.startsWith('&') && !rest.startsWith('&&')) {
      invokedWithCallOp = true;
      rest = rest.slice(1).trimStart();
      continue;
    }
    const unixEnv = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.exec(rest);
    if (unixEnv) {
      rest = rest.slice(unixEnv[0].length).trimStart();
      continue;
    }
    const wrapper = /^(?:env|time|command|nice|nohup|timeout\s+\S+)\s+/i.exec(rest);
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trimStart();
      continue;
    }
    break;
  }
  return { cleaned: rest, invokedWithCallOp };
}

/**
 * 判定路径是否位于会话脑区 scratch 或系统临时目录（用于区分次级临时验证脚手架与真实项目入口）
 */
export function isScratchOrTempPath(rawPath) {
  const text = String(rawPath || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!text) return false;
  const normalized = text.replace(/\\/g, '/').toLowerCase();
  if (/(?:^|\/)\.gemini\/antigravity\/brain\//.test(normalized)) return true;
  if (/(?:^|\/)appdata\/local\/temp(?:\/|$)/.test(normalized)) return true;
  if (/^\/(?:var\/|private\/)?tmp(?:\/|$)/.test(normalized)) return true;
  if (/^\/var\/folders\/[^/]+\/[^/]+\/t(?:\/|$)/.test(normalized)) return true;
  if (/^[a-z]:\/temp(?:\/|$)/.test(normalized)) return true;
  if (/^(?:\$env:(?:temp|tmp)|\$(?:temp|tmp)|%(?:temp|tmp)%)(?:\/|$)/.test(normalized)) return true;
  return false;
}

function isRelativePathToken(rawPath) {
  const text = String(rawPath || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!text) return false;
  if (/^[a-z]:[\\/]|^\/|^\\\\|^(?:\$env:|\$|%)/i.test(text)) return false;
  return true;
}

export function tokenizeShellArgs(text) {
  const src = String(text || '');
  const tokens = [];
  let cur = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      const next = src[i + 1];
      if (next === '"' || next === '\\') {
        cur += next;
        i += 1;
        continue;
      }
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

export function extractFirstProgram(stage) {
  const { cleaned, invokedWithCallOp } = stripLeadingShellPrefixes(stage);
  if (!cleaned) return { program: '', rawToken: '', rest: '', cleaned: '', invokedWithCallOp: false };
  const match = /^("([^"]+)"|'([^']+)'|([^\s]+))(?:\s+([\s\S]*))?$/.exec(cleaned);
  if (!match) return { program: '', rawToken: '', rest: '', cleaned, invokedWithCallOp };
  const rawToken = match[2] || match[3] || match[4] || '';
  const sepIdx = Math.max(rawToken.lastIndexOf('/'), rawToken.lastIndexOf('\\'));
  const base = (sepIdx >= 0 ? rawToken.slice(sepIdx + 1) : rawToken)
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
    .toLowerCase();
  return {
    program: base,
    rawToken,
    rest: String(match[5] || '').trim(),
    cleaned,
    invokedWithCallOp
  };
}

function detectDirectoryChange(segment) {
  if (!segment || splitPipelineStages(segment).length > 1) return null;
  const { program, rest } = extractFirstProgram(segment);
  if (program === 'popd') return { isScratch: false };
  if (!/^(?:cd|chdir|set-location|sl|pushd)$/.test(program)) return null;
  const tokens = tokenizeShellArgs(rest);
  let dirArg = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (/^-(?:path|literalpath)$/i.test(t) && i + 1 < tokens.length) {
      dirArg = tokens[i + 1];
      break;
    }
    if (/^-(?:path|literalpath)[=:]/i.test(t)) {
      dirArg = t.replace(/^-(?:path|literalpath)[=:]/i, '');
      break;
    }
    if (t.startsWith('-') && t !== '-') continue;
    dirArg = t;
    break;
  }
  return { isScratch: Boolean(dirArg && isScratchOrTempPath(dirArg)) };
}

function isTargetPathInScratch(targetPath, inScratchDir) {
  if (!targetPath) return false;
  if (isScratchOrTempPath(targetPath)) return true;
  return Boolean(inScratchDir && isRelativePathToken(targetPath));
}

function pickFirstPositionalArg(tokens, { valueFlags = new Set(), stopFlags = new Set(), startIndex = 0 } = {}) {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '--') return '';
    const lower = t.toLowerCase();
    if (stopFlags.has(lower)) return '';
    if (valueFlags.has(lower)) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) continue;
    return t;
  }
  return '';
}

/**
 * 判定当前执行阶段的目标程序/脚本/工程本身是否位于临时或脑区目录（不误伤真实入口读取临时数据文件的参数）
 */
function isSecondaryScratchExecution(program, rawToken, rest, inScratchDir) {
  // 1. 直接运行的可执行文件或脚本路径本身位于临时目录（或在 cd 切入临时目录后执行 ./xxx）
  if (isScratchOrTempPath(rawToken)) return true;
  if (inScratchDir && /[\\/]/.test(rawToken) && isRelativePathToken(rawToken)) return true;

  const tokens = tokenizeShellArgs(rest);

  if (program === 'dotnet') {
    const sub = (tokens[0] || '').toLowerCase();
    if (sub === 'run') {
      let projectPath = '';
      for (let i = 1; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (t === '--') break;
        if (/^(?:--project|-p)$/i.test(t) && i + 1 < tokens.length) {
          projectPath = tokens[i + 1];
          break;
        }
        if (/^(?:--project|-p)=/i.test(t)) {
          projectPath = t.replace(/^(?:--project|-p)=/i, '');
          break;
        }
      }
      if (projectPath) return isTargetPathInScratch(projectPath, inScratchDir);
      return Boolean(inScratchDir);
    }
    if (sub.endsWith('.dll')) {
      return isTargetPathInScratch(tokens[0], inScratchDir);
    }
    return false;
  }

  if (/^(?:node|bun|deno|tsx|ts-node|ts-node-esm)$/.test(program)) {
    const startIndex = (program === 'deno' || program === 'bun') && (tokens[0] || '').toLowerCase() === 'run' ? 1 : 0;
    const script = pickFirstPositionalArg(tokens, {
      startIndex,
      stopFlags: new Set(['-e', '--eval', '-p', '--print', 'eval']),
      valueFlags: new Set([
        '-r', '--require', '--import', '--loader', '--experimental-loader',
        '--conditions', '-c', '--env-file', '--env-file-if-exists',
        '--input-type', '--title', '--max-old-space-size', '--inspect',
        '--inspect-brk', '--watch-path', '--test-name-pattern', '--config'
      ])
    });
    return isTargetPathInScratch(script, inScratchDir);
  }

  if (/^(?:python|python3|py)$/.test(program)) {
    const script = pickFirstPositionalArg(tokens, {
      stopFlags: new Set(['-c', '-m']),
      valueFlags: new Set(['-w', '-x', '-q', '--check-hash-based-pycs'])
    });
    return isTargetPathInScratch(script, inScratchDir);
  }

  if (program === 'pwsh' || program === 'powershell') {
    let fileArg = '';
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (/^(?:-file|-f)$/i.test(t) && i + 1 < tokens.length) {
        fileArg = tokens[i + 1];
        break;
      }
      if (/^(?:-file|-f)[=:]/i.test(t)) {
        fileArg = t.replace(/^(?:-file|-f)[=:]/i, '');
        break;
      }
    }
    if (!fileArg) {
      fileArg = pickFirstPositionalArg(tokens, {
        stopFlags: new Set(['-command', '-c', '-encodedcommand', '-enc']),
        valueFlags: new Set(['-executionpolicy', '-ep', '-workingdirectory', '-wd'])
      });
    }
    return isTargetPathInScratch(fileArg, inScratchDir);
  }

  if (program === 'sh' || program === 'bash' || program === 'zsh') {
    const script = pickFirstPositionalArg(tokens, {
      stopFlags: new Set(['-c']),
      valueFlags: new Set(['-o', '+o'])
    });
    return isTargetPathInScratch(script, inScratchDir);
  }

  if (program === 'start-process' || program === 'saps' || program === 'start') {
    let filePath = '';
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (/^-filepath$/i.test(t) && i + 1 < tokens.length) {
        filePath = tokens[i + 1];
        break;
      }
      if (/^-filepath[=:]/i.test(t)) {
        filePath = t.replace(/^-filepath[=:]/i, '');
        break;
      }
    }
    if (!filePath) {
      filePath = pickFirstPositionalArg(tokens, {
        valueFlags: new Set(['-argumentlist', '-workingdirectory', '-windowstyle', '-verb', '-redirectstandardoutput', '-redirectstandarderror'])
      });
    }
    return isTargetPathInScratch(filePath, inScratchDir);
  }

  if (program === 'go' && (tokens[0] || '').toLowerCase() === 'run') {
    const target = pickFirstPositionalArg(tokens, { startIndex: 1, valueFlags: new Set(['-tags', '-ldflags', '-gcflags']) });
    return target ? isTargetPathInScratch(target, inScratchDir) : Boolean(inScratchDir);
  }

  if (program === 'cargo' && (tokens[0] || '').toLowerCase() === 'run') {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '--manifest-path' && i + 1 < tokens.length) {
        return isTargetPathInScratch(tokens[i + 1], inScratchDir);
      }
      if (t.startsWith('--manifest-path=')) {
        return isTargetPathInScratch(t.slice('--manifest-path='.length), inScratchDir);
      }
    }
    return Boolean(inScratchDir);
  }

  if (program === 'java') {
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === '-jar' && i + 1 < tokens.length) {
        return isTargetPathInScratch(tokens[i + 1], inScratchDir);
      }
    }
    const target = pickFirstPositionalArg(tokens, { valueFlags: new Set(['-cp', '-classpath', '-p', '--module-path']) });
    return Boolean(target && /\.java$/i.test(target) && isTargetPathInScratch(target, inScratchDir));
  }

  if (/^(?:ruby|php|perl|lua)$/.test(program)) {
    const script = pickFirstPositionalArg(tokens, {
      stopFlags: new Set(['-e', '-r', '-f']),
      valueFlags: new Set(['-i', '-c', '-d'])
    });
    return isTargetPathInScratch(script, inScratchDir);
  }

  return false;
}

function extractBalancedBraceBodies(text) {
  const src = String(text || '');
  const bodies = [];
  let quote = '';
  let depth = 0;
  let start = -1;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const inner = src.slice(start, i).trim();
        if (inner) bodies.push(inner);
        start = -1;
      }
    }
  }
  return bodies;
}

function unwrapWrappedShellCommand(program, rest) {
  if (program === 'cmd') {
    const m = /^\/[ck]\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  if (program === 'sh' || program === 'bash' || program === 'zsh') {
    const m = /^(?:-[a-z]*c|-c)\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  if (program === 'pwsh' || program === 'powershell') {
    const m = /(?:^|\s)(?:-Command|-c)\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  return '';
}

function extractShellScriptArg(program, rest) {
  const tokens = tokenizeShellArgs(rest);
  if (program === 'pwsh' || program === 'powershell') {
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (/^(?:-file|-f)$/i.test(t) && i + 1 < tokens.length) return tokens[i + 1];
      if (/^(?:-file|-f)[=:]/i.test(t)) return t.replace(/^(?:-file|-f)[=:]/i, '');
    }
    return pickFirstPositionalArg(tokens, {
      stopFlags: new Set(['-command', '-c', '-encodedcommand', '-enc']),
      valueFlags: new Set(['-executionpolicy', '-ep', '-workingdirectory', '-wd'])
    });
  }
  if (program === 'sh' || program === 'bash' || program === 'zsh') {
    return pickFirstPositionalArg(tokens, {
      stopFlags: new Set(['-c']),
      valueFlags: new Set(['-o', '+o'])
    });
  }
  return '';
}

function extractPkgManagerSubcommand(rest) {
  const tokens = tokenizeShellArgs(rest);
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    const lower = t.toLowerCase();
    if (t === '--') return { sub: '', subIndex: -1, tokens };
    if (PKG_LEADING_VALUE_FLAGS.has(lower)) {
      idx += 2;
      continue;
    }
    if (lower === '-w') {
      const next = (tokens[idx + 1] || '').toLowerCase();
      if (
        next &&
        !next.startsWith('-') &&
        !/^(?:run|test|t|build|compile|lint|typecheck|type-check|check|install|i|ci|add|remove|rm|exec|dlx|start|dev|preview)$/.test(next)
      ) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (t.startsWith('-')) {
      idx += 1;
      continue;
    }
    return { sub: lower, subIndex: idx, tokens };
  }
  return { sub: '', subIndex: -1, tokens };
}

function classifySingleStage(stage, depth = 0, inScratchDir = false) {
  const { program, rawToken, rest, cleaned, invokedWithCallOp } = extractFirstProgram(stage);
  if (!program || !/[a-z0-9]/i.test(program)) return 'ignored';

  // 0. 剥离单层 shell 壳包装（如 cmd /c "npm test"、pwsh -Command "npm run build"、bash -c "pytest"）
  if (depth < 2) {
    const inner = unwrapWrappedShellCommand(program, rest);
    if (inner) {
      return classifyShellCommand(inner, depth + 1, inScratchDir);
    }
  }

  // 0.5 处理 PowerShell / Shell 控制流块、变量赋值、.NET 静态表达式、格式化字符串与孤立非命令片段
  if (SHELL_BLOCK_CONTROL_RE.test(program)) {
    if (depth < 2) {
      const bodies = extractBalancedBraceBodies(cleaned);
      if (bodies.length > 0) {
        let best = 'ignored';
        for (const body of bodies) {
          const kind = classifyShellCommand(body, depth + 1, inScratchDir);
          if (kind === 'live') return 'live';
          if (kind === 'secondary') best = 'secondary';
          else if (kind === 'build_or_unit' && best === 'ignored') best = 'build_or_unit';
        }
        return best;
      }
    }
    return 'ignored';
  }
  if (cleaned.startsWith('[')) {
    // PowerShell .NET 静态/类型表达式（如 [System.IO.File]::WriteAllText(...)）
    return /\b(?:invoke-restmethod|invoke-webrequest|irm|iwr)\b/i.test(cleaned) ? 'live' : 'ignored';
  }
  if (
    (cleaned.startsWith('"') || cleaned.startsWith("'")) &&
    !/[\\/]/.test(rawToken) &&
    !/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js|py|dll)$/i.test(rawToken)
  ) {
    // 纯字面量或 PowerShell 格式化表达式（如 "{0,-42}..." -f ...）
    return 'ignored';
  }
  if (program.startsWith('$')) {
    const assignMatch = /^(?:\+|-|\*|\/)?=\s*([\s\S]*)$/.exec(rest);
    if (assignMatch) {
      const rhs = assignMatch[1].trim();
      if (!rhs || /^["'@\d{[\[]/.test(rhs)) {
        return /\b(?:invoke-restmethod|invoke-webrequest|irm|iwr)\b/i.test(rhs) ? 'live' : 'ignored';
      }
      if (rhs.startsWith('(') || rhs.startsWith('$')) {
        return /\b(?:invoke-restmethod|invoke-webrequest|irm|iwr|curl|wget)\b/i.test(rhs) ? 'live' : 'ignored';
      }
      if (depth < 2) {
        return classifyShellCommand(rhs, depth + 1, inScratchDir);
      }
      return 'ignored';
    }
    // 非赋值且非 & 显式调用的 $var 表达式（如 $cs.Write(...)、$cs.Dispose()、$i++）
    if (!invokedWithCallOp) {
      return 'ignored';
    }
  }
  if (
    /^[{}()[\];,]+$/.test(program) ||
    /^-[a-z]/i.test(program) ||
    (/[^\x00-\x7F]/.test(program) && !/[\\/]/.test(rawToken))
  ) {
    return 'ignored';
  }

  // 1. 日常版本管理、文件查看、管道格式化与进程清理命令优先忽略（防止 git diff live-e2e / Get-Item | Select-Object 误判为实机验证）
  if (IGNORED_SHELL_PROGRAMS.has(program) || IGNORED_PS_CMDLET_RE.test(program) || IGNORED_PS_TEST_CMDLET_RE.test(program)) {
    return 'ignored';
  }

  // 2. 仅查版本直接忽略
  if (/^(?:-v|-V|--version|--info|version)$/.test(rest)) {
    return 'ignored';
  }

  // 3. 后台派生不算验证；显式请求、接口探测不受临时目录影响。
  if (/\s&$/.test(cleaned)) return 'ignored';
  if (NETWORK_OR_LIVE_CMD_RE.test(cleaned)) return 'live';

  // 3.5 临时/脑区目录自写验证脚手架或临时二进制 -> 次级验证（置于 E2E_OR_LIVE_RE 之前，防止临时脚本名含 smoke/e2e 绕过）
  if (isSecondaryScratchExecution(program, rawToken, rest, inScratchDir)) {
    return 'secondary';
  }

  // 仅启动服务或在后台派生进程，零退出也只说明启动命令返回。后续探测仍按独立阶段识别。
  if (/^(?:start-service|restart-service|start-process|saps|start|uvicorn|gunicorn|nginx|caddy)$/.test(program) ||
      /^(?:docker|podman)(?:\s+compose)?\s+(?:up|start|restart|run\b.*\s(?:-d|--detach))\b/i.test(cleaned) ||
      /^(?:python3?|py)\s+-m\s+(?:http\.server|uvicorn)\b/i.test(cleaned) ||
      /^(?:node|tsx|ts-node)\s+["']?(?:\S*[\\/])?(?:dev[-_]?server|server)\.[cm]?[jt]s["']?(?:\s|$)/i.test(cleaned) && !/\s--(?:probe|smoke|test)\b/i.test(rest)) {
    return 'ignored';
  }

  // 4. 显式 E2E / 集成 / 冒烟 / 浏览器测试框架 -> 优先于单测规则升格为实机流程验证
  if (E2E_OR_LIVE_RE.test(cleaned)) {
    return 'live';
  }

  // 4.5 显式构建/发布脚本（如 deploy/publish-linux.ps1、scripts/build.sh）-> build_or_unit
  if (program === 'pwsh' || program === 'powershell' || program === 'sh' || program === 'bash' || program === 'zsh') {
    const scriptArg = extractShellScriptArg(program, rest);
    if (scriptArg) {
      const scriptBase = basename(scriptArg.replace(/\\/g, '/'));
      if (BUILD_OR_PUBLISH_SCRIPT_RE.test(scriptBase) && !E2E_OR_LIVE_RE.test(scriptBase)) {
        return 'build_or_unit';
      }
    }
  }

  // 5. 包管理器（先跳过 --prefix/-C/--dir/--filter 等前置选项；安装/查询忽略，build/lint/test 归 build_or_unit，其余自定义运行归 live）
  if (/^(?:npm|pnpm|yarn|bun)$/.test(program)) {
    const { sub, subIndex, tokens } = extractPkgManagerSubcommand(rest);
    if (!sub || /^(?:install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|outdated|audit|ls|list|view|info|pack|publish|whoami|config|cache|why|dedupe|prune|-v|--version)$/.test(sub)) {
      return 'ignored';
    }
    if (sub === 'test' || sub === 't') {
      return 'build_or_unit';
    }
    if (sub === 'run') {
      let scriptName = '';
      for (let k = subIndex + 1; k < tokens.length; k += 1) {
        if (tokens[k] === '--') break;
        if (tokens[k].startsWith('-')) continue;
        scriptName = tokens[k].toLowerCase();
        break;
      }
      if (!scriptName || SERVER_SCRIPT_RE.test(scriptName)) return 'ignored';
      if (/^(?:test|test:(?:unit|quick|related)(?:[:_-][a-z0-9:_-]+)?|unit|build|build:[a-z0-9:_-]+|compile|lint|lint:[a-z0-9:_-]+|typecheck|typecheck:[a-z0-9:_-]+|type-check|check|check:types|tsc|format|fmt|verify:types|clean)$/.test(scriptName)) {
        return 'build_or_unit';
      }
      return 'live';
    }
    if (SERVER_SCRIPT_RE.test(sub)) return 'ignored';
    if (/^(?:build|compile|lint|typecheck|type-check|check|format|fmt)$/.test(sub)) {
      return 'build_or_unit';
    }
    if (sub === 'exec' || sub === 'dlx') {
      const forwarded = tokens.slice(subIndex + 1).join(' ').trim();
      return forwarded ? classifySingleStage(forwarded, depth, inScratchDir) : 'ignored';
    }
    return 'live';
  }

  if (/^(?:npx|bunx)$/.test(program)) {
    const forwarded = rest.replace(/^(?:-y|--yes|-p\s+\S+|--package(?:=\S+|\s+\S+))\s+/i, '').trim();
    return classifySingleStage(forwarded, depth, inScratchDir);
  }

  if (/^(?:pip|pip3|uv|poetry)$/.test(program)) {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:install|uninstall|list|show|freeze|sync|add|remove|lock|pip|--version|-v)$/.test(sub)) {
      return 'ignored';
    }
    if (sub === 'run') {
      return classifySingleStage(rest.slice(sub.length).trim(), depth, inScratchDir);
    }
  }

  if (program === 'dotnet') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:restore|add|remove|list|nuget|--version|--info)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|test|format|clean|pack|publish)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  if (program === 'cargo') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:fetch|update|add|remove|tree|metadata|--version)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|check|test|clippy|fmt|doc|clean)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  if (program === 'go') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:mod|get|version|env|list)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|test|vet|fmt|generate)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  // 5. Node 纯单测/语法检查/纯构建脚本 -> build_or_unit；其余（真实入口 CLI / node -e 实测等）-> live
  if (program === 'node') {
    if (/(?:^|\s)(?:--test|--check|-c)(?:\s|$)/.test(rest)) {
      return 'build_or_unit';
    }
    if (/^["']?(?:\.[\\/])?scripts[\\/]build(?:[-_.a-z0-9]*)?\.[cm]?js["']?(?:\s|$)/i.test(rest)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  // 6. Python 纯测试/静态检查模块 -> build_or_unit；其余运行脚本 -> live
  if (/^(?:python|python3|py)$/.test(program)) {
    const modMatch = /(?:^|\s)-m\s+([a-z0-9_.-]+)/i.exec(rest);
    if (modMatch) {
      const modName = modMatch[1].toLowerCase();
      if (/^(?:pytest|unittest|mypy|ruff|flake8|pylint|black|isort|py_compile|compileall|build|pip)$/.test(modName)) {
        return modName === 'pip' ? 'ignored' : 'build_or_unit';
      }
    }
    return 'live';
  }

  // 7. 独立构建/Lint/类型检查/单测工具
  if (/^(?:tsc|vue-tsc|eslint|oxlint|biome|prettier|stylelint|vitest|jest|mocha|ava|tap|uvu|c8|nyc|esbuild|rollup|webpack|tsup|swc|parcel|msbuild|pytest|mypy|ruff|flake8|pylint|black|isort|pyright|basedpyright|bandit|tox|nox|cmake|ninja|gcc|g\+\+|clang|clang\+\+|javac)$/.test(program)) {
    return 'build_or_unit';
  }
  if (/^(?:vite|next|nuxt|astro|turbo|nx)$/.test(program)) {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:build|test|lint|typecheck|check|sync)$/.test(sub)) {
      return 'build_or_unit';
    }
    if (!sub || sub.startsWith('-') || SERVER_SCRIPT_RE.test(sub)) return 'ignored';
    return 'live';
  }
  if (/^(?:mvn|mvnw|gradle|gradlew)$/.test(program)) {
    if (/\b(?:bootrun|run)\b/i.test(rest)) return 'live';
    return 'build_or_unit';
  }

  // 8. 仅对明确运行时入口、服务/脚本解释器、本地可执行路径或 & 显式调用判为 live；未知壳片段保守归 ignored，杜绝误放行
  if (
    EXPLICIT_LIVE_PROGRAMS_RE.test(program) ||
    /[\\/]/.test(rawToken) ||
    /\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js|py|dll)$/i.test(rawToken) ||
    invokedWithCallOp
  ) {
    return 'live';
  }

  return 'ignored';
}

/**
 * 分类整条命令行（优先级：live > secondary > build_or_unit > ignored）：
 * - 'live'：包含真实项目入口运行、接口实测、容器实跑、E2E/集成/冒烟测试
 * - 'secondary'：仅包含临时/脑区目录自写验证脚手架或临时二进制，未触达项目真实入口
 * - 'build_or_unit'：仅包含构建、静态检查、Lint 或单元测试
 * - 'ignored'：仅包含 git / 文件查询 / PowerShell 管道格式化 / 进程清理 / 装依赖等日常非验证命令
 */
export function classifyShellCommand(commandText, depth = 0, initialInScratchDir = false) {
  const segments = splitShellSegments(commandText);
  if (segments.length === 0) return 'ignored';

  let inScratchDir = Boolean(initialInScratchDir);
  let sawBuildOrUnit = false;
  let sawSecondary = false;

  for (const seg of segments) {
    const dirChange = detectDirectoryChange(seg);
    if (dirChange) {
      inScratchDir = dirChange.isScratch;
      continue;
    }

    const stages = splitPipelineStages(seg);
    let segKind = 'ignored';
    for (let i = 0; i < stages.length; i += 1) {
      const kind = classifySingleStage(stages[i], depth, inScratchDir);
      if (kind === 'live') {
        segKind = 'live';
        break;
      }
      if (kind === 'secondary') {
        segKind = 'secondary';
      } else if (kind === 'build_or_unit' && segKind === 'ignored') {
        segKind = 'build_or_unit';
      }
    }
    if (segKind === 'live') return 'live';
    if (segKind === 'secondary') sawSecondary = true;
    else if (segKind === 'build_or_unit') sawBuildOrUnit = true;
  }

  if (sawSecondary) return 'secondary';
  return sawBuildOrUnit ? 'build_or_unit' : 'ignored';
}

export function resolveTranscriptPath(payload, { appDataDir } = {}) {
  const direct = String(payload?.transcriptPath || '').trim();
  if (direct && existsSync(direct)) return direct;
  const fallback = defaultTranscriptPath(payload, appDataDir);
  return fallback && existsSync(fallback) ? fallback : '';
}

function defaultTranscriptPath(payload, appDataDir) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return '';

  return join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
}

// 情境提醒只需条目。一次 stat 同时确认直接路径存在和读取范围，只有路径缺失才回退。
export function readInvocationTranscriptTail(payload, appDataDir, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  const direct = String(payload?.transcriptPath || '').trim();
  if (direct) {
    const entries = readTailIfPresent(direct, maxBytes);
    if (entries) return entries;
  }
  const fallback = defaultTranscriptPath(payload, appDataDir);
  return fallback && fallback !== direct ? readTranscriptTailEntries(fallback, maxBytes) : [];
}

export function readTranscriptTailEntries(filePath, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  return filePath ? readTailIfPresent(filePath, maxBytes) ?? [] : [];
}

function readTailIfPresent(filePath, maxBytes) {
  let size;
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st) return null;
    size = st.size;
  } catch {
    return [];
  }
  if (size <= 0) return [];

  let text = '';
  if (size <= maxBytes) {
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }
  } else {
    let fd = null;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(maxBytes);
      const readLen = readSync(fd, buf, 0, maxBytes, size - maxBytes);
      const raw = buf.subarray(0, readLen).toString('utf8');
      const firstNl = raw.indexOf('\n');
      text = firstNl >= 0 ? raw.slice(firstNl + 1) : '';
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* noop */ }
      }
    }
  }

  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {
      // 跳过残缺或非 JSON 行
    }
  }
  return entries;
}

/**
 * 若当前轮中存在 tool_calls 被 compact 版 transcript.jsonl 截断的 PLANNER_RESPONSE，
 * 按需从同目录 transcript_full.jsonl 尾部按 step_index 精准补全，还原完整参数。
 */
export function hydrateTruncatedTurnEntries(entries, transcriptPath) {
  if (!Array.isArray(entries) || entries.length === 0 || !transcriptPath) return entries;

  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const startIdx = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
  const neededSteps = new Set();
  for (let i = startIdx; i < entries.length; i += 1) {
    const e = entries[i];
    if (
      String(e?.type || '').toUpperCase() === 'PLANNER_RESPONSE' &&
      Array.isArray(e.truncated_fields) &&
      e.truncated_fields.includes('tool_calls') &&
      Number.isFinite(Number(e.step_index))
    ) {
      neededSteps.add(Number(e.step_index));
    }
  }
  if (neededSteps.size === 0) return entries;

  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (fullPath === transcriptPath || !existsSync(fullPath)) return entries;

  const fullEntries = readTranscriptTailEntries(fullPath, MAX_FULL_TRANSCRIPT_TAIL_BYTES);
  if (fullEntries.length === 0) return entries;

  const fullByStep = new Map();
  for (const fe of fullEntries) {
    const stepIdx = Number(fe?.step_index);
    if (Number.isFinite(stepIdx) && neededSteps.has(stepIdx)) {
      fullByStep.set(stepIdx, fe);
    }
  }
  if (fullByStep.size === 0) return entries;

  return entries.map((e, idx) => {
    if (idx < startIdx) return e;
    const stepIdx = Number(e?.step_index);
    return Number.isFinite(stepIdx) && fullByStep.has(stepIdx) ? fullByStep.get(stepIdx) : e;
  });
}

export function extractPathsFromTruncatedEdits(rawEdits, cwd) {
  if (typeof rawEdits !== 'string' || !rawEdits) return [];
  const out = [];
  const re = /"path"\s*:\s*"((?:\\.|[^"\\])+)"/g;
  let m;
  while ((m = re.exec(rawEdits)) !== null) {
    try {
      const p = JSON.parse(`"${m[1]}"`);
      if (p) out.push(cwd && !/^[A-Za-z]:[\\/]|^\//.test(p) ? `${cwd}/${p}` : p);
    } catch {
      // 忽略异常转义片段
    }
  }
  return out;
}

export function extractAppliedEditPathsFromGeneric(content) {
  if (typeof content !== 'string' || !content.includes('Applied edits to ')) return [];
  const out = [];
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const m = /^-\s+([^:\r\n]+?):\s+(?:updated|created|overwritten)\b/i.exec(line.trim());
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

function compactCommandLabel(cmd) {
  const oneLine = redactCredentialText(cmd).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= 88) return oneLine;
  return `${oneLine.slice(0, 42)}...${oneLine.slice(-43)}`;
}

function parseEntryTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function resolveBrainConversationDir(transcriptPath, conversationId, appDataDir) {
  if (transcriptPath) {
    const logsDir = dirname(transcriptPath);
    const sysGenDir = dirname(logsDir);
    if (basename(logsDir) === 'logs' && basename(sysGenDir) === '.system_generated') {
      return dirname(sysGenDir);
    }
  }
  if (conversationId) {
    return join(getAntigravityRoot(appDataDir), 'brain', conversationId);
  }
  return '';
}

function extractWorkerNameFromDescriptor(obj) {
  const desc = obj?.subagentDescriptor && typeof obj.subagentDescriptor === 'object'
    ? obj.subagentDescriptor
    : {};
  const role = String(desc.role || obj?.role || '').trim();
  const parenMatch = /^Swarm Worker\s*\(([^)]+)\)$/i.exec(role);
  if (parenMatch && parenMatch[1]) return parenMatch[1].trim();
  return String(desc.name || obj?.agentName || obj?.name || role).trim();
}

// 只读取 Swarm 业务 worker 元数据；browser 子代理的登记、派工与消息回执均不能证明实测。
function loadConversationWorkers(brainConvDir) {
  const workers = [];
  if (!brainConvDir) return workers;

  const subDir = join(brainConvDir, '.system_generated', 'subagents');
  if (!existsSync(subDir)) return workers;

  let files = [];
  try {
    files = readdirSync(subDir).filter((f) => f.endsWith('.json'));
  } catch {
    return workers;
  }

  for (const file of files) {
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(join(subDir, file), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const cid = String(parsed.conversationId || parsed.conversation_id || file.slice(0, -5)).trim();
    if (!cid) continue;
    const desc = parsed.subagentDescriptor && typeof parsed.subagentDescriptor === 'object'
      ? parsed.subagentDescriptor
      : {};
    const typeName = String(desc.typeName || parsed.typeName || parsed.type || '').trim().toLowerCase();
    const spawnStep = Number.isFinite(Number(parsed.spawnStepIndex)) ? Number(parsed.spawnStepIndex) : null;

    if (typeName === 'worker') {
      const name = extractWorkerNameFromDescriptor(parsed);
      if (!isSwarmSystemRoleName(name)) {
        workers.push({ conversationId: cid, name, spawnStepIndex: spawnStep });
      }
    }
  }
  return workers;
}

/**
 * 扫描本轮 Swarm 业务 worker 转录尾部，汇总是否写入了实质业务源码及最新写入时间戳（仅用于补齐 Swarm 主协调者零直接改文件盲区）
 */
function inspectSwarmWorkerSubstantiveWrites(brainConvDir, workers, { lastUserStepIndex = -1, lastUserTsMs = 0 } = {}) {
  if (!brainConvDir || !Array.isArray(workers) || workers.length === 0) return null;
  const brainRoot = dirname(brainConvDir);

  const candidates = [];
  for (const w of workers) {
    if (!w?.conversationId) continue;
    const workerTranscript = join(brainRoot, w.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(workerTranscript)) continue;

    if (Number.isFinite(w.spawnStepIndex) && lastUserStepIndex >= 0) {
      if (w.spawnStepIndex < lastUserStepIndex) continue;
    } else if (lastUserTsMs > 0) {
      try {
        if (statSync(workerTranscript).mtimeMs < lastUserTsMs) continue;
      } catch {
        continue;
      }
    }
    candidates.push({ ...w, transcriptPath: workerTranscript });
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => (b.spawnStepIndex ?? -1) - (a.spawnStepIndex ?? -1));
  const selected = candidates.slice(0, MAX_SWARM_WORKERS_SCAN);

  const files = [];
  const fileSet = new Set();
  let lastWriteTsMs = 0;
  let lastSpawnStep = -1;
  let hasSubstantiveWrite = false;

  for (const w of selected) {
    const entries = readTranscriptTailEntries(w.transcriptPath, MAX_WORKER_TRANSCRIPT_TAIL_BYTES);
    let pendingTruncated = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const typeUpper = String(entry.type || '').toUpperCase();
      const tsMs = parseEntryTimestampMs(entry.created_at);

      if (
        pendingTruncated > 0 &&
        typeUpper === 'GENERIC' &&
        typeof entry.content === 'string' &&
        entry.content.includes('Applied edits to ')
      ) {
        pendingTruncated -= 1;
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          if (isSubstantiveCodePath(p)) {
            hasSubstantiveWrite = true;
            if (tsMs > lastWriteTsMs) lastWriteTsMs = tsMs;
            if (Number.isFinite(w.spawnStepIndex) && w.spawnStepIndex > lastSpawnStep) {
              lastSpawnStep = w.spawnStepIndex;
            }
            const base = basename(p.replace(/\\/g, '/'));
            if (base && !fileSet.has(base)) {
              fileSet.add(base);
              if (files.length < 5) files.push(base);
            }
          }
        }
        continue;
      }

      if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object' || !tc.name) continue;
        const actions = extractActionsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input);
        for (const act of actions) {
          if (act.type === 'truncated_batch_edit') {
            pendingTruncated += 1;
          } else if (act.type === 'write' && isSubstantiveCodePath(act.path)) {
            hasSubstantiveWrite = true;
            if (tsMs > lastWriteTsMs) lastWriteTsMs = tsMs;
            if (Number.isFinite(w.spawnStepIndex) && w.spawnStepIndex > lastSpawnStep) {
              lastSpawnStep = w.spawnStepIndex;
            }
            const base = basename(act.path.replace(/\\/g, '/'));
            if (base && !fileSet.has(base)) {
              fileSet.add(base);
              if (files.length < 5) files.push(base);
            }
          }
        }
      }
    }
  }

  if (!hasSubstantiveWrite) return null;
  return {
    hasSubstantiveWrite: true,
    files,
    lastWriteTsMs,
    lastSpawnStep
  };
}

function extractActionsFromToolCall(toolName, rawArgs) {
  let lower = String(toolName || '').trim().toLowerCase();
  let args = parseToolArgsObject(rawArgs);
  const actions = [];
  if (lower === 'call_mcp_tool') {
    const server = unwrapString(args.ServerName ?? args.serverName).trim().toLowerCase();
    lower = unwrapString(args.ToolName ?? args.toolName).trim().toLowerCase();
    args = parseToolArgsObject(args.Arguments ?? args.arguments);
    if (lower === 'apply_edits' || lower === 'run_checks') lower = `fast_${lower}`;
    if (isObservationTool(lower, server)) return [{ type: 'live_tool', label: `${server || 'mcp'}:${lower}` }];
    if (!BATCH_EDIT_TOOLS.has(lower) && !BATCH_CHECKS_TOOLS.has(lower)) return [];
  }

  if (DIRECT_WRITE_TOOLS.has(lower)) {
    const p = unwrapString(
      args.Path ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? args.filePath
    );
    if (p) actions.push({ type: 'write', path: p });
    return actions;
  }

  if (BATCH_EDIT_TOOLS.has(lower)) {
    let sawEditPath = false;
    const isDry = unwrapBool(args.dryRun);
    if (!isDry) {
      const cwd = unwrapString(args.cwd);
      const edits = unwrapArray(args.edits);
      if (edits.length > 0) {
        for (const item of edits) {
          if (!item || typeof item !== 'object') continue;
          const p = unwrapString(item.path ?? item.Path ?? item.filePath);
          if (p) {
            sawEditPath = true;
            actions.push({ type: 'write', path: cwd && !/^[A-Za-z]:[\\/]|^\//.test(p) ? `${cwd}/${p}` : p });
          }
        }
      } else if (typeof args.edits === 'string' && args.edits.trim()) {
        for (const p of extractPathsFromTruncatedEdits(args.edits, cwd)) {
          sawEditPath = true;
          actions.push({ type: 'write', path: p });
        }
        if (!sawEditPath) {
          actions.push({ type: 'truncated_batch_edit' });
        }
      }
    }
    const verifyCmd = !isDry && unwrapString(args.verify);
    if (verifyCmd) {
      actions.push({ type: 'command', command: verifyCmd });
    }
    return actions;
  }

  if (SHELL_COMMAND_TOOLS.has(lower)) {
    const cmd = unwrapString(args.CommandLine ?? args.command ?? args.cmd);
    if (cmd) actions.push({ type: 'command', command: cmd });
    return actions;
  }

  if (BATCH_CHECKS_TOOLS.has(lower)) return [{ type: 'checks', args }];

  if (isObservationTool(lower)) actions.push({ type: 'live_tool', label: toolName });

  return actions;
}

// 从逐项回执提取验证档位。跨档不得借用整批退出码，也不接受失败、缺项或跳过的批次。
function batchVerifications(call, entry) {
  const header = resultHeader(entry.content);
  const rows = parseBatchCheckReceipts({ args: call.checks, entry, header });
  if (!rows.length || /^HTTP\/\d(?:\.\d)?[ \t]+[45]\d\d\b/im.test(header.body)) return [];
  const checks = rows.map(row => ({ kind: classifyShellCommand(row.command), label: compactCommandLabel(row.command), seq: call.seq, call }));
  if (rows.every(row => row.passed && !row.skipped)) return checks;
  // 旧式同档构建只有一份退出码，仅作降级提醒的描述，绝不由它判定实机通过。
  if (checks.every(c => c.kind === 'build_or_unit') && classifyToolResult(entry, { command: true }) === 'completed' &&
      !entry.structuredContent && !entry.structured_content && !/\[(?:FAIL|SKIP|TIMEOUT)\]/i.test(header.body)) return checks;
  return [];
}

// 只读宿主包装的消息头，拒绝工具正文、子代理转述和引用的同名标记。
function hostMessage(entry) {
  if (entry.status !== 'DONE' || typeof entry.content !== 'string') return null;
  const m = /^(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\r\n]*\r?\n\s*)?<SYSTEM_MESSAGE>\s*\[Message\] timestamp=(\S+) sender=([\w-]+) priority=\w+ content=([\s\S]*)$/.exec(entry.content);
  return m && { at: parseEntryTimestampMs(m[1]), sender: m[2], body: m[3] };
}

function browserDispatch(tc, call) {
  if (tc.name !== 'invoke_subagent' && tc.name !== 'send_message') return;
  const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
  const spawn = tc.name === 'invoke_subagent';
  if (spawn && unwrapString(args.TypeName ?? args.typeName).toLowerCase() !== 'browser') return;
  const text = unwrapString(spawn ? args.Prompt ?? args.prompt : args.Message ?? args.message);
  if (!text || !call.tsMs) return;
  const origins = new Set();
  for (const url of text.match(/https?:\/\/[a-z0-9.\-\[\]:]+/ig) || []) {
    try { origins.add(new URL(url).origin); } catch { /* 无效地址不作为目标 */ }
  }
  call.browser = { spawn, origins, id: unwrapString(args.Recipient ?? args.recipient) };
}

function dispatchedBrowserId(call, entry) {
  if (classifyToolResult(entry) !== 'completed') return '';
  const { body } = resultHeader(entry.content);
  if (call.browser.spawn) return /^Created the following subagent:\r?\n\{\s*"conversationId":\s*"([\w-]+)"/.exec(body)?.[1] || '';
  const id = /^Message sent to "([\w-]+)"\.?$/.exec(body)?.[1];
  return id === call.browser.id ? id : '';
}

// 宿主截图、实际浏览器步骤和目标站点必须相互印证。回报只证明任务结束，不把自述当作成功回执。
function browserObservation(dir, id, call, facts) {
  try {
    const m = /^\[BROWSER_HOST_FACTS subagent=[\w-]+\] Host-observed facts\.\r?\nvisited_origins: ([^\r\n]+)\r?\nblocked_origins: none\r?\nlatest_screenshot: ([^\r\n]+)/.exec(facts.body);
    if (!m || !dir || facts.at < call.tsMs) return false;
    const number = /[\\/]final_step_(\d+)\.png$/.exec(m[2])?.[1];
    if (!number) return false;
    const shot = join(dir, 'browser_evidence', id, 'final_step_' + number + '.png');
    if (relative(shot, m[2]) || !requirePlainPath(shot).size) return false;
    const file = join(dir, '.system_generated', 'subagents', id + '.json');
    if (requirePlainPath(file).size > 128 * 1024) return false;
    const desc = JSON.parse(readFileSync(file, 'utf8'));
    if (desc.conversationId !== id || desc.subagentDescriptor?.typeName !== 'browser') return false;
    const log = join(dirname(dir), id, '.system_generated', 'logs', 'transcript_full.jsonl');
    requirePlainPath(log);
    let batch;
    for (const e of readTranscriptTailEntries(log, MAX_TRANSCRIPT_TAIL_BYTES)) {
      if (e.type === 'PLANNER_RESPONSE') {
        batch = pendingToolBatch((e.tool_calls || []).map(tc => ({ name: tc.name, at: parseEntryTimestampMs(e.created_at),
          callKey: toolCallKey(tc.id ?? tc.tool_call_id ?? tc.toolCallId) })));
      } else if (e.type === 'GENERIC' && batch) {
        const tool = batch.take(e);
        if (String(e.step_index) !== number) continue;
        const at = parseEntryTimestampMs(e.created_at);
        if (tool?.name !== 'webview_browser' || tool.at < call.tsMs || at < tool.at || at > facts.at ||
            e.status !== 'DONE' || classifyToolResult(e) !== 'completed') return false;
        const step = /^\[Browser Step (\d+)\]\r?\n([^\r\n]+)/.exec(resultHeader(e.content).body);
        if (!step || step[1] !== number) return false;
        const result = JSON.parse(step[2]);
        if (result.ok !== true || result.has_screenshot !== true || result.error) return false;
        const visited = m[1].split(/[,\s]+/).filter(s => /^https?:\/\//i.test(s)).map(s => new URL(s).origin);
        const observed = result.value?.url ? new URL(result.value.url).origin : '';
        return visited.some(origin => (observed ? observed === origin : call.browser.origins.has(origin)) &&
          (!call.browser.origins.size || call.browser.origins.has(origin)));
      }
    }
  } catch { /* 证据缺损或目录不可信，不作为放行依据 */ }
  return false;
}

/**
 * 分析当前轮 transcript 轨迹，判断是否修改了实质性业务源码以及之后是否完成实机流程验证
 */
export function analyzeCurrentTurnVerification(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const typeUpper = String(list[i]?.type || '').toUpperCase();
    if (typeUpper === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }

  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  let seq = 0;
  let lastDirectWrite = null;
  const substantiveFiles = [];
  const substantiveFileSet = new Set();
  const verifications = [];
  const browsers = new Map();
  let batch = pendingToolBatch([]);

  function recordWrite(path, call, actionSeq) {
    if (!isSubstantiveCodePath(path)) return;
    // 写入仍保守地按原请求锚定；截断参数由对应回执补路径，不能因回执晚到改变先后关系。
    if (!lastDirectWrite || actionSeq > lastDirectWrite.seq) {
      lastDirectWrite = { stepIndex: call.stepIndex, tsMs: call.tsMs, seq: actionSeq, call };
    }
    const base = basename(redactCredentialText(path).replace(/\\/g, '/'));
    if (base && !substantiveFileSet.has(base)) {
      substantiveFileSet.add(base);
      if (substantiveFiles.length < 5) substantiveFiles.push(base);
    }
  }

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const stepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;
    const tsMs = parseEntryTimestampMs(entry.created_at);

    if (typeUpper === 'TRANSCRIPT_GAP') {
      batch.discardUnnumbered();
      browsers.clear();
    }
    if (typeUpper === 'SYSTEM_MESSAGE' && browsers.size) {
      const message = hostMessage(entry);
      if (!message) continue;
      if (message.sender === 'system') {
        const id = /^\[BROWSER_HOST_FACTS subagent=([\w-]+)\]/.exec(message.body)?.[1];
        const task = browsers.get(id);
        if (task) {
          task.facts = message;
          task.completed = false;
        }
      } else {
        const task = browsers.get(message.sender);
        if (!task?.facts || message.at < task.facts.at) continue;
        task.completed = /^COMPLETED \/ TASK_COMPLETED(?:\s|$)/.test(message.body);
      }
      continue;
    }
    if (typeUpper === 'GENERIC') {
      const call = batch.take(entry);
      if (!call || (tsMs && tsMs < call.tsMs)) continue;
      if (call.browser) {
        const id = dispatchedBrowserId(call, entry);
        if (id) browsers.set(id, { call });
      }
      if (call.checks) {
        for (const check of batchVerifications(call, entry)) verifications.push({ ...check, stepIndex: call.stepIndex, tsMs: call.tsMs });
        continue;
      }
      if (call.truncatedSeq) {
        for (const path of extractAppliedEditPathsFromGeneric(entry.content)) recordWrite(path, call, call.truncatedSeq);
      }
      if (!call.check || classifyToolResult(entry, { command: call.command }) !== 'completed') continue;
      if (!call.command && !hasObservationEvidence(entry)) continue;
      // curl 等客户端默认也会为 HTTP 错误响应返回零退出码。
      if (call.command && call.check.kind === 'live' && /^HTTP\/\d(?:\.\d)?[ \t]+[45]\d\d\b/im.test(entry.content)) continue;
      verifications.push({ ...call.check, stepIndex: call.stepIndex, tsMs: call.tsMs, call });
      continue;
    }
    if (typeUpper !== 'PLANNER_RESPONSE' || !entry.tool_calls?.length || !Array.isArray(entry.tool_calls)) continue;

    // 每个工具占一个回执槽位，包括无关工具和无法解析的请求，避免无编号结果顺移。
    batch = pendingToolBatch(entry.tool_calls.map(tc => {
      const call = { callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId), turnIndex: i, stepIndex, tsMs };
      if (!tc?.name) return call;
      if (options.brainConvDir && (lastDirectWrite || options.swarmWriteSummary)) {
        browserDispatch(tc, call);
      }
      const actions = extractActionsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') call.truncatedSeq = seq;
        else if (act.type === 'write') recordWrite(act.path, call, seq);
        else if (act.type === 'live_tool') call.check = { kind: 'live', label: act.label, seq };
        else if (act.type === 'checks') {
          call.checks = act.args;
          call.seq = seq;
        } else if (act.type === 'command') {
          const kind = classifyShellCommand(act.command);
          call.command = true;
          if (kind !== 'ignored' && !call.check) call.check = { kind, label: compactCommandLabel(act.command), seq };
        }
      }
      return call;
    }));
  }

  const swarmSummary = options?.swarmWriteSummary?.hasSubstantiveWrite
    ? options.swarmWriteSummary
    : null;
  if (swarmSummary) {
    for (const f of swarmSummary.files || []) {
      if (f && !substantiveFileSet.has(f)) {
        substantiveFileSet.add(f);
        if (substantiveFiles.length < 5) substantiveFiles.push(f);
      }
    }
  }

  // 合并直接写入与 Swarm worker 写入，确定最新的实质写入锚点
  let useSwarmAnchor = false;
  if (swarmSummary) {
    if (!lastDirectWrite) {
      useSwarmAnchor = true;
    } else if (swarmSummary.lastWriteTsMs > 0 && lastDirectWrite.tsMs > 0) {
      useSwarmAnchor = swarmSummary.lastWriteTsMs > lastDirectWrite.tsMs;
    } else if (swarmSummary.lastSpawnStep > lastDirectWrite.stepIndex) {
      useSwarmAnchor = true;
    }
  }

  const hasSubstantiveWrite = Boolean(lastDirectWrite || swarmSummary);
  let writeAnchor = '';
  if (useSwarmAnchor && swarmSummary) {
    const anchorToken = swarmSummary.lastWriteTsMs > 0
      ? Math.floor(swarmSummary.lastWriteTsMs / 1000)
      : Math.max(0, Number(swarmSummary.lastSpawnStep) || 0);
    writeAnchor = `swarm_${anchorToken}`;
  } else if (lastDirectWrite) {
    writeAnchor = `${lastDirectWrite.stepIndex}_${lastDirectWrite.seq}`;
  }

  let hasBuildOrUnitAfterWrite = false;
  let hasSecondaryAfterWrite = false;
  let hasLiveAfterWrite = false;
  const buildOrUnitSamples = [];
  const secondarySamples = [];
  const liveSamples = [];

  if (hasSubstantiveWrite) {
    for (const [id, task] of browsers) {
      const { call, facts, completed } = task;
      if (facts && completed) verifications.push({ kind: 'live', label: '浏览器宿主实测', browserId: id, facts,
        call, stepIndex: call.stepIndex, tsMs: call.tsMs });
    }
    for (const v of verifications) {
      // 以发起验证的时点为准，不用较晚的回执时间跨越写入。并行同批只信写入工具自带的 verify。
      if (lastDirectWrite && (v.call.turnIndex < lastDirectWrite.call.turnIndex ||
          (v.call.turnIndex === lastDirectWrite.call.turnIndex && (v.call !== lastDirectWrite.call || v.seq <= lastDirectWrite.seq)) ||
          (v.tsMs && v.tsMs < lastDirectWrite.tsMs))) continue;
      if (useSwarmAnchor && swarmSummary) {
        const afterWorker = v.tsMs > 0 && swarmSummary.lastWriteTsMs > 0
          ? v.tsMs >= swarmSummary.lastWriteTsMs
          : v.stepIndex > swarmSummary.lastSpawnStep;
        if (!afterWorker) continue;
      }

      if (v.kind === 'live') {
        if (v.browserId && (hasLiveAfterWrite || !browserObservation(options.brainConvDir, v.browserId, v.call, v.facts))) continue;
        hasLiveAfterWrite = true;
        if (liveSamples.length < 3 && !liveSamples.includes(v.label)) liveSamples.push(v.label);
      } else if (v.kind === 'secondary') {
        hasSecondaryAfterWrite = true;
        if (secondarySamples.length < 3 && !secondarySamples.includes(v.label)) secondarySamples.push(v.label);
      } else if (v.kind === 'build_or_unit') {
        hasBuildOrUnitAfterWrite = true;
        if (buildOrUnitSamples.length < 3 && !buildOrUnitSamples.includes(v.label)) buildOrUnitSamples.push(v.label);
      }
    }
  }

  return {
    hasSubstantiveWrite,
    writeAnchor,
    substantiveFiles,
    hasBuildOrUnitAfterWrite,
    hasSecondaryAfterWrite,
    hasLiveAfterWrite,
    buildOrUnitSamples,
    secondarySamples,
    liveSamples
  };
}

const DEGRADED_RISK_DISCLOSURE_REQUIREMENT =
  '若确因环境或外部依赖受限只能保留降级/次级验证，允许保留，但严禁冠以「端到端实测通过 / 可直接上线」，必须向用户补充显眼的「降级验证与高危风险说明」，逐项写清：' +
  '（1）实际验证方式与替身范围（明确未启动真实进程/未连真实依赖，具体用什么模拟替代了什么）；' +
  '（2）仅过编译、压根未实际执行的代码路径清单（具体到改动文件/类/方法/分支）；' +
  '（3）最可能「编译通过但真跑报错」的高危运行时风险点（如 ORM/SQL 表达式翻译、事务锁粒度、序列化与路由绑定、DI/配置装配、并发与外部协议边界等，拒绝泛泛套话）；' +
  '（4）解锁真机实测所需前置条件（如开启本地 Docker 数据库或某服务即可补测）。完成后即可正常结束（或在消息中附带 #skip-verify）。';

function buildStopLiveVerifyReason(analysis) {
  const fileText = analysis.substantiveFiles.length > 0
    ? analysis.substantiveFiles.join('、')
    : '项目源码';

  if (analysis.hasSecondaryAfterWrite) {
    const sampleText = analysis.secondarySamples.length > 0
      ? `（如 ${analysis.secondarySamples.join('；')}）`
      : '';
    return [
      `【天工实机验证门禁】检测到本轮修改了实质源码（${fileText}），但最后一次改动后仅运行了临时/脑区目录的自写次级验证程序${sampleText}，尚未启动或命中项目真实运行入口、真实进程或真实外部依赖。`,
      '临时替身脚本/内存 Mock 往往绕过真实 ORM/SQL 翻译、事务、路由与依赖装配，无法等价于真实入口实机通过。请先核查项目配置与本机环境（连接串、本地端口、Docker 容器、发布产物等），能起真实入口就直接升级补跑实机流程验证。',
      DEGRADED_RISK_DISCLOSURE_REQUIREMENT
    ].join('\n');
  }

  if (analysis.hasBuildOrUnitAfterWrite) {
    const sampleText = analysis.buildOrUnitSamples.length > 0
      ? `（如 ${analysis.buildOrUnitSamples.join('；')}）`
      : '';
    return [
      `【天工实机验证门禁】检测到本轮修改了实质源码（${fileText}），但最后一次改动后仅见构建/静态检查/单元测试成功回执${sampleText}，尚未见真实入口的实机流程验证成功记录。`,
      '单测与构建通过只能验证局部假设，无法保证真实链路已接通且产生预期效果。请先核查项目配置与本地环境，从真实入口用贴近真实的数据或真实运行环境跑通完整流程，核对接口响应、页面快照或实际输出。启动服务、派工或投递消息本身不能证明实测通过。',
      DEGRADED_RISK_DISCLOSURE_REQUIREMENT
    ].join('\n');
  }

  return [
    `【天工实机验证门禁】检测到本轮修改了实质源码（${fileText}），但最后一次改动后尚未见构建测试或实机流程验证的成功回执。`,
    '请先运行必要构建/测试，并先核查本地环境后从真实入口用贴近真实的数据走通完整流程，核对实际输出、状态变化或日志确认生效。',
    DEGRADED_RISK_DISCLOSURE_REQUIREMENT
  ].join('\n');
}

/**
 * Stop 实机流程验证防偷懒兜底门禁评估入口
 */
export function evaluateLiveVerificationStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const lv = settings?.modules?.quotaGuard?.liveVerification;
  if (!lv || lv.enabled === false || lv.stopGateEnabled === false) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-verify')) return null;

  // 定时自动化无人值守会话豁免，避免后台定时任务被强拉续跑
  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
  if (!transcriptPath) return null;

  const rawEntries = readTranscriptTailEntries(transcriptPath);
  if (rawEntries.length === 0) return null;

  const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
  const brainConvDir = resolveBrainConversationDir(transcriptPath, conversationId, appDataDir);
  const workers = loadConversationWorkers(brainConvDir);

  let lastUserStepIndex = -1;
  let lastUserTsMs = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserStepIndex = Number.isFinite(Number(entries[i].step_index)) ? Number(entries[i].step_index) : -1;
      lastUserTsMs = parseEntryTimestampMs(entries[i].created_at);
      break;
    }
  }

  const swarmWriteSummary = inspectSwarmWorkerSubstantiveWrites(brainConvDir, workers, {
    lastUserStepIndex,
    lastUserTsMs
  });

  const analysis = analyzeCurrentTurnVerification(entries, { swarmWriteSummary, brainConvDir });
  if (!analysis.hasSubstantiveWrite || analysis.hasLiveAfterWrite) {
    return null;
  }

  // 三重防死循环护栏（第 3 重）：按最后一次源码写入位置持久化去重，同一批改动最多拦截 1 次
  const dedupeKey = `${conversationId}::stopLiveVerifyGate::${analysis.writeAnchor}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) {
    return null;
  }

  markStateKey(dedupeKey, {
    writeAnchor: analysis.writeAnchor,
    files: analysis.substantiveFiles,
    hasBuildOrUnitAfterWrite: analysis.hasBuildOrUnitAfterWrite,
    hasSecondaryAfterWrite: analysis.hasSecondaryAfterWrite
  }, { dataDir, now });

  const modeSummary = analysis.hasSecondaryAfterWrite
    ? '仅跑临时次级验证脚手架，未走真实入口'
    : (analysis.hasBuildOrUnitAfterWrite
        ? '仅跑构建/单测，缺少真实入口实机验证'
        : '修改源码后未见运行与实机验证');

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'stop_require_live_verification',
    action: 'continue',
    conversationId,
    target: `${analysis.substantiveFiles.join(', ') || '源码变更'}`,
    reason: `${modeSummary}，已触发一次实机验证兜底提醒`
  }, { dataDir });

  return {
    decision: 'continue',
    reason: redactCredentialText(buildStopLiveVerifyReason(analysis))
  };
}
