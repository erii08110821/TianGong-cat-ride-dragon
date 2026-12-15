/**
 * 天工（TianGong）单会话按需明细解析与安全文件预览器（零第三方依赖、全链路 Fail-Open）
 * - readSessionDetail：按需解析单会话 SQLite + transcript.jsonl，产出 Meta / Stats / Composition / Timeline / Events / Steps / FileActivity / CommandActivity，内置有界 LRU 缓存、首屏尾部窗口与 4MB 响应体积守卫
 * - readSessionStepDetail：按 stepIndex 定位并在 includeFull 时流式逐行扫描 transcript_full.jsonl 还原截断字段
 * - readSessionDelta / readSessionHistory / readSessionOverviewCard：任意步快照对比、全量游标分页回溯与轻量右侧概览卡
 * - previewSessionFile：严格校验工作区与会话附件边界（realpathSync 防符号链接逃逸与目录穿越）的安全只读文件预览
 */

import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from 'node:path';
import {
  decodeForkNoticeStep,
  getAntigravityRoot,
  isInheritedGeneration,
  isInheritedStepIndex,
  readConversationChildCounts,
  readConversationForkInfo,
  readConversationGenerations,
  readConversationSteps,
  readConversationSummaries,
  statSqliteWatermark
} from './antigravity-db.mjs';
import {
  CACHE_DROP_LABELS,
  CONTEXT_CATEGORY_META,
  DEFAULT_IMAGE_FALLBACK_TOKENS,
  DELTA_BASE_MODES,
  INSIGHTS_EVENT_LABELS,
  INSIGHTS_SCHEMA_VERSION,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  SESSION_HISTORY_PARTS,
  clampInt,
  estimateImageTokensByDimensions,
  estimateTextTokens,
  extractCommandProgram,
  formatLocalDateKey,
  isExpectedCacheDropCause,
  isSafeConversationId,
  parseWorkspaceUri,
  resolveToolSourceLabel
} from './insights-contract.mjs';
import { classifyToolResult, commandExitCode, pendingToolBatch, resultHeader, toolCallKey } from './tool-result.mjs';
import * as modelsMod from './models.mjs';
import * as prefixFingerprintMod from './prefix-fingerprint.mjs';
import { getPluginDataDir, getSettingsPath, loadSettings } from './settings.mjs';
import { getStatePath, loadState } from './state.mjs';
import { formatCompactCount, sanitizeNumberFormat } from './number-format.mjs';
import {
  getDailyReviewMode,
  getLiveVerificationMode,
  getSculta3dMode,
  getUiCraftMode
} from '../modules/quota-guard/helpers.mjs';
import { readTranscriptTailEntries } from '../modules/quota-guard/live-verification-guard.mjs';
import {
  createColdReadGate,
  foldLargeTranscriptIfNeeded,
  foldTranscriptSync,
  readImageDimensionsFromFile,
  scanJsonlLines
} from './session-fold-worker.mjs';

const {
  estimateColdStartCostUsd,
  estimateUsageCostUsd,
  formatModelLabel,
  normalizeModelId
} = modelsMod;

const {
  DEFAULT_MAX_IDLE_MINUTES,
  classifyCacheDrop,
  estimateLocalPrefixBreakdown,
  findPrefixChangeBetween
} = prefixFingerprintMod;

const MAX_SESSION_LRU_ENTRIES = 16;
const MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STEP_DETAIL_CHARS = 256 * 1024;
const PREVIEW_TEXT_LIMIT = 180;
const STEP_WINDOW_PREVIEW_LIMIT = 240;
const SUMMARY_LINE_LIMIT = 96;
const MEDIA_FALLBACK_TOKENS = DEFAULT_IMAGE_FALLBACK_TOKENS;
const DEFAULT_MIN_DROP_CTX_TOKENS = 50000;
const DEFAULT_UNEXPECTED_DROP_IDLE_MIN = DEFAULT_MAX_IDLE_MINUTES;
const IDLE_GAP_MIN_MS = 120_000;
const TPS_PLAUSIBLE_MAX = 1000;
const MAX_TIMING_SPANS = 600;
const MAX_OPERATIONS_PER_FILE_FULL = 200;
const MAX_ATTENTION_COMMANDS = 12;
const SLOW_COMMAND_MIN_MS = 10_000;
const DEFAULT_MAX_STEPS_WINDOW = 400;
const DEFAULT_MAX_EVENTS_WINDOW = 300;
const DEFAULT_MAX_COMMANDS_WINDOW = 300;
const DEFAULT_MAX_OPS_PER_FILE_WINDOW = 30;
const DEFAULT_COMMAND_OUTPUT_WINDOW_CHARS = 512;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MIN_BUDGET_STEPS_FLOOR = 80;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const DEFAULT_COLD_READ_GATE = createColdReadGate();
const WIND_DOWN_FALLBACK_TTL_MS = 6 * 60 * 60 * 1000;
const STATE_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GUARD_STATE_EXPIRES_AT = new WeakMap();
const USER_INPUT_TAIL_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_FALLBACK_SCAN_BYTES = 4 * 1024 * 1024;
import { hasEscapeHatch } from '../modules/quota-guard/escape-hatch.mjs';
const ESCAPE_HATCH_SCAN_RE = /(?<![a-z0-9_-])(#skip-plan-drift|#skip-review|#skip-verify|#skip-ui-craft|#skip-3d|#skip-hygiene|#skip-plan|#skip-relay|#continue|#allow-3p|#force)(?![a-z0-9_-])/gi;

const DB_STEP_TYPE_MAP = new Map([
  [14, 'USER_INPUT'],
  [15, 'PLANNER_RESPONSE'],
  [17, 'ERROR_MESSAGE'],
  [23, 'CHECKPOINT'],
  [101, 'SYSTEM_MESSAGE'],
  [132, 'GENERIC']
]);

const DB_STATUS_MAP = new Map([
  [1, 'PENDING'],
  [2, 'RUNNING'],
  [3, 'DONE'],
  [4, 'ERROR'],
  [5, 'CANCELLED']
]);

const IMAGE_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml']
]);

const KNOWN_BINARY_EXTS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.pdb', '.obj', '.o', '.a', '.lib',
  '.db', '.sqlite', '.sqlite3', '.wal', '.shm',
  '.zip', '.gz', '.tar', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.ico'
]);

const CODE_LANG_BY_EXT = new Map([
  ['.ts', 'ts'],
  ['.tsx', 'tsx'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.js', 'js'],
  ['.jsx', 'jsx'],
  ['.mjs', 'mjs'],
  ['.cjs', 'cjs'],
  ['.json', 'json'],
  ['.jsonc', 'json'],
  ['.jsonl', 'json'],
  ['.css', 'css'],
  ['.scss', 'scss'],
  ['.less', 'less'],
  ['.html', 'html'],
  ['.htm', 'html'],
  ['.xml', 'xml'],
  ['.py', 'py'],
  ['.cs', 'cs'],
  ['.ps1', 'ps1'],
  ['.psm1', 'ps1'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.sh', 'sh'],
  ['.bash', 'sh'],
  ['.zsh', 'sh'],
  ['.sql', 'sql'],
  ['.toml', 'toml'],
  ['.ini', 'ini'],
  ['.rs', 'rs'],
  ['.go', 'go'],
  ['.java', 'java'],
  ['.c', 'c'],
  ['.h', 'c'],
  ['.cpp', 'cpp'],
  ['.hpp', 'cpp']
]);

const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown']);

const FULL_SESSION_LRU_CACHE = new Map();
const SESSION_LRU_CACHE = new Map();

function safeStat(targetPath) {
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
}

function toSafeNonNegInt(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseIsoTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function truncateInlineText(raw, maxLen = PREVIEW_TEXT_LIMIT) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

function truncateBudgetText(raw, maxChars) {
  if (typeof raw !== 'string') return { text: '', wasTruncated: false };
  if (maxChars <= 0) return { text: '', wasTruncated: raw.length > 0 };
  if (raw.length <= maxChars) return { text: raw, wasTruncated: false };
  return { text: raw.slice(0, maxChars), wasTruncated: true };
}

function parseMaybeJsonValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function parseMaybeArray(val) {
  const parsed = parseMaybeJsonValue(val);
  return Array.isArray(parsed) ? parsed : [];
}

function serializeToolArgs(args) {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function hasTruncatedMarker(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0) {
    return true;
  }
  const fields = [entry.content, entry.thinking];
  for (const text of fields) {
    if (typeof text === 'string' && text.includes('<truncated')) return true;
  }
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const tcRawArgs = tc?.args ?? tc?.arguments ?? tc?.input;
      if (tcRawArgs !== undefined) {
        const s = typeof tcRawArgs === 'string' ? tcRawArgs : '';
        if (s.includes('<truncated')) return true;
      }
    }
  }
  return false;
}

function extractToolCallId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of ['tool_call_id', 'call_id', 'toolCallId', 'id']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

// 概览和单步展开按同一批次配对；未编号回执不能占用有编号的调用。
function sessionToolBatch(calls) {
  return pendingToolBatch(calls.map((tc, index) => ({ index, callKey: toolCallKey(extractToolCallId(tc)) })));
}

function foldedToolResult(step) {
  const { tr, dbStep } = step;
  const dbStatus = normalizeDbStatus(dbStep?.status);
  const status = dbStatus === 'CANCELLED' ? dbStatus : normalizeDbStatus(step.status);
  const entry = {
    toolCallId: tr?.toolCallId,
    status: status === 'UNKNOWN' ? '' : status,
    content: tr?.outputPreview || '',
    is_error: Boolean(tr?.hasError || dbStep?.hasError || dbStatus === 'ERROR')
  };
  // 折叠器还认识旧版运行提示；正文引用的退出码不能代替宿主回执。
  if (tr?.isRunningCmd && classifyToolResult(entry, { command: true }) === 'unknown') entry.status = 'RUNNING';
  return entry;
}

function isRemoteWorkspaceUri(rawUri) {
  if (typeof rawUri !== 'string') return false;
  return /^(?:vscode-remote|ssh):\/\//i.test(rawUri.trim());
}

function selectPreferredWorkspace(summary) {
  const uris = Array.isArray(summary?.workspaceUris) ? summary.workspaceUris : [];
  let firstLocal = null;
  let firstAny = null;
  for (const uri of uris) {
    const parsed = parseWorkspaceUri(uri);
    if (!parsed.path && !parsed.name) continue;
    if (!firstAny) firstAny = parsed;
    if (!isRemoteWorkspaceUri(uri)) {
      firstLocal = parsed;
      break;
    }
  }
  const chosen = firstLocal || (summary?.workspaces?.[0] || firstAny) || { name: '', path: '' };
  return {
    name: chosen.name || '',
    path: chosen.path || '',
    localPath: firstLocal ? firstLocal.path : ''
  };
}

function normalizeDbStepType(rawType) {
  if (typeof rawType === 'number' && DB_STEP_TYPE_MAP.has(rawType)) {
    return DB_STEP_TYPE_MAP.get(rawType);
  }
  const text = String(rawType || '').trim();
  if (!text) return 'UNKNOWN';
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (DB_STEP_TYPE_MAP.has(num)) return DB_STEP_TYPE_MAP.get(num);
  }
  return text.replace(/^CORTEX_STEP_TYPE_/i, '').toUpperCase();
}

function normalizeDbStatus(rawStatus) {
  if (typeof rawStatus === 'number' && DB_STATUS_MAP.has(rawStatus)) {
    return DB_STATUS_MAP.get(rawStatus);
  }
  const text = String(rawStatus || '').trim();
  if (!text) return 'UNKNOWN';
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (DB_STATUS_MAP.has(num)) return DB_STATUS_MAP.get(num);
  }
  return text.replace(/^CORTEX_STEP_STATUS_/i, '').toUpperCase();
}

function mapStepRole(stepType) {
  switch (stepType) {
    case 'USER_INPUT':
      return 'user';
    case 'PLANNER_RESPONSE':
      return 'assistant';
    case 'GENERIC':
      return 'tool';
    case 'CHECKPOINT':
    case 'COMPACTION':
    case 'SUMMARY':
      return 'checkpoint';
    default:
      return 'system';
  }
}

function mapStepCategory(stepType, info = {}) {
  switch (stepType) {
    case 'USER_INPUT':
      return info.hasMedia && !info.hasText ? 'media' : 'user';
    case 'SYSTEM_MESSAGE':
      return info.hasSkillLoad ? 'skills' : 'system';
    case 'CHECKPOINT':
    case 'COMPACTION':
    case 'SUMMARY':
      return 'system';
    case 'PLANNER_RESPONSE':
      if (info.thinkingTokens > 0 && !info.answerTokens && !info.hasToolCalls) return 'thinking';
      if (info.hasToolCalls && !info.answerTokens) return 'tools';
      return 'answer';
    case 'GENERIC':
      return 'tools';
    default:
      return 'system';
  }
}

function countLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

/**
 * 估算单段替换操作的新增与删除行数（基于行级 LCS，超长文本回落线性差值防止 O(N*M) 退化）
 */
function estimateLineDiff(targetText, replacementText) {
  const oldStr = typeof targetText === 'string' ? targetText : '';
  const newStr = typeof replacementText === 'string' ? replacementText : '';
  if (!oldStr && !newStr) return { added: 0, removed: 0 };
  if (!oldStr) return { added: countLines(newStr), removed: 0 };
  if (!newStr) return { added: 0, removed: countLines(oldStr) };

  const oldLines = oldStr.split(/\r?\n/);
  const newLines = newStr.split(/\r?\n/);
  const m = oldLines.length;
  const n = newLines.length;

  if (m * n > 250000) {
    const commonApprox = Math.min(m, n);
    return {
      added: Math.max(0, n - commonApprox),
      removed: Math.max(0, m - commonApprox)
    };
  }

  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  const lcs = prev[n];
  return {
    added: Math.max(0, n - lcs),
    removed: Math.max(0, m - lcs)
  };
}

function extractSkillNameFromPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const match = normalized.match(/(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i);
  if (match) return match[1];
  if (/(?:^|\/)SKILL\.md$/i.test(normalized)) {
    const parts = normalized.split('/').filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 2] : 'SKILL.md';
  }
  return '';
}

function extractSkillLoadsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();
  const xmlRegex = /<SKILL[^>]*\bname=["']([^"']+)["']/gi;
  let m;
  while ((m = xmlRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  const headingRegex = /(?:^|\n)Loaded skill:\s*([A-Za-z0-9_.\-\u4e00-\u9fff]+)/gi;
  while ((m = headingRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  return [...found];
}

function resolveToolFilePath(rawPath, cwd, localWorkspacePath) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim();
  if (!cleaned) return '';
  if (isRemoteWorkspaceUri(cleaned)) return cleaned;
  if (/^file:\/\//i.test(cleaned)) {
    return parseWorkspaceUri(cleaned).path || cleaned;
  }
  if (isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return cleaned.replace(/\\/g, '/');
  }
  const base = (cwd && typeof cwd === 'string' && cwd.trim()) || localWorkspacePath || '';
  if (!base) return cleaned.replace(/\\/g, '/');
  return resolve(base, cleaned).replace(/\\/g, '/');
}

function formatDisplayPath(rawPath, localWorkspacePath, appRootDir, conversationId) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!normalized) return '';
  if (localWorkspacePath) {
    const wsNorm = localWorkspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpWs = process.platform === 'win32' ? wsNorm.toLowerCase() : wsNorm;
    if (cmpPath === cmpWs) return '.';
    if (cmpPath.startsWith(`${cmpWs}/`)) {
      return normalized.slice(wsNorm.length + 1);
    }
  }
  if (appRootDir && conversationId) {
    const brainNorm = join(appRootDir, 'brain', conversationId).replace(/\\/g, '/').replace(/\/+$/, '');
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpBrain = process.platform === 'win32' ? brainNorm.toLowerCase() : brainNorm;
    if (cmpPath.startsWith(`${cmpBrain}/`)) {
      return normalized.slice(brainNorm.length + 1);
    }
  }
  const home = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  if (home) {
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpHome = process.platform === 'win32' ? home.toLowerCase() : home;
    if (cmpPath.startsWith(`${cmpHome}/`)) {
      return `~/${normalized.slice(home.length + 1)}`;
    }
  }
  return normalized;
}

function canonicalFileKey(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function stripLineRangeSuffix(rawSpec) {
  if (typeof rawSpec !== 'string') return '';
  const trimmed = rawSpec.trim();
  const match = trimmed.match(/^(.*):(\d+)(?:-(\d+))?$/);
  return match ? match[1] : trimmed;
}

function extractProgramName(commandLine) {
  return extractCommandProgram(commandLine) || 'unknown';
}

function resolveMediaTokenEstimate(resolvedPath) {
  if (!resolvedPath || isRemoteWorkspaceUri(resolvedPath)) {
    return MEDIA_FALLBACK_TOKENS;
  }
  const dims = readImageDimensionsFromFile(resolvedPath);
  if (!dims) return MEDIA_FALLBACK_TOKENS;
  return estimateImageTokensByDimensions(dims.width, dims.height, MEDIA_FALLBACK_TOKENS);
}

function sumMediaTokens(mediaList) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return 0;
  let total = 0;
  for (const m of mediaList) {
    total += toSafeNonNegInt(m?.estimatedTokens) || MEDIA_FALLBACK_TOKENS;
  }
  return total;
}

function parseMediaEntries(entry, localWorkspacePath, appRootDir, conversationId) {
  const rawList = [];
  if (Array.isArray(entry?.media)) rawList.push(...entry.media);
  if (Array.isArray(entry?.attachments)) rawList.push(...entry.attachments);
  if (Array.isArray(entry?.images)) rawList.push(...entry.images);

  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = String(item.uri || item.path || item.filePath || item.rawPath || '').trim();
    if (!rawPath) continue;
    const resolved = /^file:\/\//i.test(rawPath)
      ? (parseWorkspaceUri(rawPath).path || rawPath)
      : rawPath;
    const key = canonicalFileKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);

    const ext = extname(resolved).toLowerCase();
    const mimeType = String(item.mime_type || item.mimeType || IMAGE_MIME_BY_EXT.get(ext) || 'application/octet-stream');
    const st = safeStat(resolved);
    const bytes = st && st.isFile() ? st.size : toSafeNonNegInt(item.bytes);
    const isImage = IMAGE_MIME_BY_EXT.has(ext) || mimeType.startsWith('image/');
    const previewable = isPathPreviewCandidate(resolved, {
      conversationId,
      localWorkspacePath,
      appRootDir,
      bytes,
      isImage
    });
    const estimatedTokens = resolveMediaTokenEstimate(resolved);

    out.push({
      name: basename(resolved) || resolved,
      mimeType,
      path: resolved.replace(/\\/g, '/'),
      bytes,
      previewable,
      estimatedTokens
    });
  }
  return out;
}

function isPathInsideDirectory(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const normRoot = resolve(rootDir);
  const normTarget = resolve(targetPath);
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const rel = relative(cmpRoot, cmpTarget);
  if (!rel) return true;
  return (
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function isPathPreviewCandidate(rawPath, { conversationId, localWorkspacePath, appRootDir, bytes = 0, isImage = false } = {}) {
  if (!rawPath || isRemoteWorkspaceUri(rawPath)) return false;
  const ext = extname(rawPath).toLowerCase();
  if (!isImage && KNOWN_BINARY_EXTS.has(ext) && !IMAGE_MIME_BY_EXT.has(ext)) return false;
  if (isImage && bytes > MAX_PREVIEW_IMAGE_BYTES) return false;
  if (!isImage && bytes > MAX_PREVIEW_FILE_BYTES) return false;

  const candidate = resolve(rawPath);
  const roots = [];
  if (localWorkspacePath && existsSync(localWorkspacePath)) {
    try { roots.push(realpathSync(localWorkspacePath)); } catch { /* noop */ }
  }
  if (appRootDir && conversationId) {
    const brainDir = join(appRootDir, 'brain', conversationId);
    if (existsSync(brainDir)) {
      try { roots.push(realpathSync(brainDir)); } catch { /* noop */ }
    }
  }
  if (roots.length === 0) return false;

  const st = safeStat(candidate);
  if (!st || !st.isFile()) return false;
  try {
    const realTarget = realpathSync(candidate);
    return roots.some((root) => isPathInsideDirectory(root, realTarget));
  } catch {
    return false;
  }
}

function unwrapQuotedJsonString(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const decoded = JSON.parse(t);
      if (typeof decoded === 'string') return decoded;
    } catch {
      return val;
    }
  }
  return val;
}

function unwrapToolArgsObject(raw) {
  const first = unwrapQuotedJsonString(raw);
  const parsed = parseMaybeJsonValue(first);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = unwrapQuotedJsonString(v);
  }
  return out;
}

function extractToolEffects(tc, { localWorkspacePath }) {
  const name = String(tc?.name || '').trim();
  const id = String(tc?.id || extractToolCallId(tc) || '').trim();
  const args = unwrapToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
  const argKeys = Object.keys(args).filter((k) => !k.startsWith('__'));
  const cwd = typeof args.cwd === 'string' && args.cwd.trim()
    ? args.cwd.trim()
    : (typeof args.Cwd === 'string' ? args.Cwd.trim() : localWorkspacePath);

  const fileOps = [];
  const commandOps = [];
  const skillLoads = [];
  let subagentSpawn = null;

  if (name === 'read_file' || name === 'view_file') {
    const rawPath = args.AbsolutePath || args.absolute_path || args.TargetFile || args.Path || args.path || args.filePath || args.file_path;
    const p = resolveToolFilePath(rawPath, cwd, localWorkspacePath);
    if (p) {
      const isImg = IMAGE_MIME_BY_EXT.has(extname(p).toLowerCase());
      const detail = (args.StartLine !== undefined || args.EndLine !== undefined)
        ? `L${args.StartLine ?? 1}-${args.EndLine ?? ''}`
        : '';
      fileOps.push({
        path: p,
        reads: 1,
        images: isImg ? 1 : 0,
        op: isImg ? 'image' : 'read',
        toolName: name,
        detail
      });
      const sk = extractSkillNameFromPath(p);
      if (sk) skillLoads.push({ skillName: sk, path: p });
    }
  } else if (name === 'write_file') {
    const rawPath = args.TargetFile || args.Path || args.path || args.filePath || args.file_path;
    const p = resolveToolFilePath(rawPath, cwd, localWorkspacePath);
    if (p) {
      let linesAdded = 0;
      if (typeof args.__Content_lineCount === 'number') {
        linesAdded = args.__Content_lineCount;
      } else if (typeof args.__content_lineCount === 'number') {
        linesAdded = args.__content_lineCount;
      } else if (typeof args.__CodeContent_lineCount === 'number') {
        linesAdded = args.__CodeContent_lineCount;
      } else {
        const content = typeof args.Content === 'string'
          ? args.Content
          : (typeof args.content === 'string'
            ? args.content
            : (typeof args.CodeContent === 'string' ? args.CodeContent : ''));
        linesAdded = countLines(content);
      }
      fileOps.push({
        path: p,
        writes: 1,
        linesAdded,
        op: 'write',
        toolName: name,
        detail: args.Overwrite === true ? 'overwrite' : ''
      });
    }
  } else if (name === 'edit_file') {
    const rawPath = args.TargetFile || args.Path || args.path || args.filePath || args.file_path;
    const p = resolveToolFilePath(rawPath, cwd, localWorkspacePath);
    if (p) {
      const diff = estimateLineDiff(
        args.Target ?? args.target ?? args.TargetContent,
        args.Replacement ?? args.replacement ?? args.ReplacementContent
      );
      fileOps.push({
        path: p,
        edits: 1,
        linesAdded: diff.added,
        linesRemoved: diff.removed,
        op: 'edit',
        toolName: name,
        detail: ''
      });
    }
  } else if (name === 'mcp_agy-fast_fast_apply_edits' || name === 'fast_apply_edits') {
    const edits = parseMaybeArray(args.edits);
    for (const item of edits) {
      if (!item || typeof item !== 'object') continue;
      const p = resolveToolFilePath(item.path, cwd, localWorkspacePath);
      if (!p) continue;
      const hunks = Array.isArray(item.hunks) ? item.hunks : [];
      const hasCreate = item.create !== undefined && item.create !== false && item.create !== null;
      if (hasCreate) {
        let added = 0;
        const precomputedCount = [
          item.__create_lineCount,
          item.__content_lineCount,
          item.__text_lineCount,
          item.__Content_lineCount
        ].find((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
        if (precomputedCount !== undefined) {
          added = Math.trunc(precomputedCount);
        } else if (typeof item.create === 'string') {
          added = countLines(item.create);
        } else {
          const fallbackText = typeof item.content === 'string'
            ? item.content
            : (typeof item.text === 'string'
              ? item.text
              : (typeof item.Content === 'string' ? item.Content : ''));
          if (fallbackText) {
            added = countLines(fallbackText);
          } else {
            for (const h of hunks) {
              if (h && typeof h.replacement === 'string') added += countLines(h.replacement);
            }
          }
        }
        fileOps.push({
          path: p,
          writes: 1,
          linesAdded: added,
          linesRemoved: 0,
          op: 'write',
          toolName: name,
          detail: 'create'
        });
        continue;
      }

      let added = 0;
      let removed = 0;
      for (const h of hunks) {
        if (!h || typeof h !== 'object') continue;
        const diff = estimateLineDiff(h.target, h.replacement);
        added += diff.added;
        removed += diff.removed;
      }
      fileOps.push({
        path: p,
        edits: 1,
        linesAdded: added,
        linesRemoved: removed,
        op: 'edit',
        toolName: name,
        detail: hunks.length > 0 ? `${hunks.length} hunk(s)` : ''
      });
    }
  } else if (name === 'mcp_agy-fast_fast_read_slices' || name === 'fast_read_slices') {
    const ranges = parseMaybeArray(args.lineRanges);
    for (const r of ranges) {
      const spec = typeof r === 'string' ? r : (typeof r?.path === 'string' ? r.path : '');
      const rawFile = stripLineRangeSuffix(spec);
      const p = resolveToolFilePath(rawFile, cwd, localWorkspacePath);
      if (p) {
        fileOps.push({ path: p, reads: 1, op: 'read', toolName: name, detail: spec.slice(0, 120) });
        const sk = extractSkillNameFromPath(p);
        if (sk) skillLoads.push({ skillName: sk, path: p });
      }
    }
  } else if (name === 'mcp_agy-fast_fast_quick_outline' || name === 'fast_quick_outline') {
    const paths = parseMaybeArray(args.paths);
    for (const rawP of paths) {
      if (typeof rawP !== 'string') continue;
      const p = resolveToolFilePath(rawP, cwd, localWorkspacePath);
      if (p) fileOps.push({ path: p, reads: 1, op: 'read', toolName: name, detail: 'outline' });
    }
  } else if (name === 'mcp_agy-fast_fast_batch_search' || name === 'fast_batch_search') {
    const queries = parseMaybeArray(args.queries);
    for (const q of queries) {
      if (!q || typeof q !== 'object') continue;
      const qPaths = Array.isArray(q.paths)
        ? q.paths
        : (typeof q.paths === 'string' ? [q.paths] : []);
      const qDetail = typeof q.pattern === 'string'
        ? q.pattern.slice(0, 80)
        : (typeof q.query === 'string' ? q.query.slice(0, 80) : '');
      if (qPaths.length > 0) {
        for (const qp of qPaths) {
          const p = resolveToolFilePath(qp, cwd, localWorkspacePath);
          if (p) fileOps.push({ path: p, searches: 1, op: 'search', toolName: name, detail: qDetail });
        }
      } else if (cwd) {
        const p = resolveToolFilePath('.', cwd, localWorkspacePath);
        if (p) fileOps.push({ path: p, searches: 1, op: 'search', toolName: name, detail: qDetail });
      }
    }
  } else if (name === 'grep_search' || name === 'find_by_name' || name === 'list_dir') {
    const target = args.SearchPath || args.SearchDirectory || args.DirectoryPath || cwd;
    const p = resolveToolFilePath(target, cwd, localWorkspacePath);
    const sDetail = String(args.Query || args.Pattern || '').slice(0, 80);
    if (p) fileOps.push({ path: p, searches: 1, op: 'search', toolName: name, detail: sDetail });
  } else if (name === 'run_command' || name === 'execute_command') {
    const cmdLine = String(args.CommandLine || args.command || args.Command || '').trim();
    if (cmdLine) {
      const rawWait = args.WaitMsBeforeAsync ?? args.waitMsBeforeAsync ?? args.wait_ms_before_async;
      const hasWait = (
        rawWait !== undefined &&
        rawWait !== null &&
        typeof rawWait !== 'boolean' &&
        String(rawWait).trim() !== '' &&
        Number.isFinite(Number(rawWait))
      );
      const isBackgroundArg = Boolean(
        args.IsDaemon === true ||
        args.isDaemon === true ||
        args.is_daemon === true ||
        args.background === true ||
        args.Background === true ||
        (hasWait && Number(rawWait) <= 500)
      );
      commandOps.push({
        program: extractProgramName(cmdLine),
        command: cmdLine,
        cwd: String(cwd || ''),
        isBackgroundArg
      });
    }
  } else if (name === 'mcp_agy-fast_fast_run_checks' || name === 'fast_run_checks') {
    const cmds = parseMaybeArray(args.commands);
    for (const c of cmds) {
      const cmdStr = typeof c === 'string'
        ? c.trim()
        : String(c?.command || c?.name || '').trim();
      if (cmdStr) {
        commandOps.push({
          program: extractProgramName(cmdStr),
          command: cmdStr,
          cwd: String(cwd || ''),
          isBackgroundArg: false
        });
      }
    }
  }

  if (name === 'invoke_subagent') {
    subagentSpawn = {
      tool: 'invoke_subagent',
      target: String(args.TypeName || args.Role || 'subagent'),
      model: String(args.Model || '')
    };
  } else if (name === 'swarm' && String(args.action || '').toLowerCase() === 'add') {
    subagentSpawn = {
      tool: 'swarm',
      target: String(args.name || 'worker'),
      model: String(args.model || '')
    };
  } else if (name === 'run_workflow') {
    subagentSpawn = {
      tool: 'run_workflow',
      target: String(args.Description || args.ScriptPath || 'workflow'),
      model: ''
    };
  }

  return {
    id,
    name,
    argKeys,
    callEstTokens: toSafeNonNegInt(tc?.estTokens),
    fileOps,
    commandOps,
    skillLoads,
    subagentSpawn
  };
}

function hydrateFoldedTranscriptEntries(rawEntries, { localWorkspacePath, appRootDir, conversationId }) {
  const entries = [];
  const byStepIndex = new Map();

  for (const raw of rawEntries) {
    const media = parseMediaEntries(
      { media: raw.mediaRaw },
      localWorkspacePath,
      appRootDir,
      conversationId
    );
    const skillLoads = [];
    for (const sName of raw.skillLoadsFromText || []) {
      skillLoads.push({ skillName: sName, path: '' });
    }
    const toolCallsLight = [];
    for (const tc of raw.toolCallsRaw || []) {
      const effects = extractToolEffects(tc, { localWorkspacePath });
      for (const sk of effects.skillLoads) skillLoads.push(sk);
      toolCallsLight.push(effects);
    }

    const record = {
      stepIndex: raw.stepIndex,
      type: raw.type,
      status: raw.status,
      tsMs: raw.tsMs,
      model: raw.model,
      inputTokens: raw.inputTokens,
      cacheReadTokens: raw.cacheReadTokens,
      outputTokens: raw.outputTokens,
      contentEstTokens: raw.contentEstTokens,
      thinkingEstTokens: raw.thinkingEstTokens,
      toolCallsEstTokens: raw.toolCallsEstTokens,
      hasText: raw.hasText,
      hasThinking: raw.hasThinking,
      preview: raw.preview,
      summaryLine: raw.summaryLine,
      outputPreview: raw.outputPreview || '',
      hasOutput: Boolean(raw.hasOutput),
      media,
      toolCallId: raw.toolCallId || '',
      toolCalls: toolCallsLight,
      skillLoads,
      isCompaction: raw.isCompaction,
      isServerRestart: raw.isServerRestart,
      isSettingsChange: raw.isSettingsChange,
      isForkNotice: Boolean(raw.isForkNotice),
      isRunningCmd: raw.isRunningCmd,
      isBackgroundHint: Boolean(raw.isBackgroundHint),
      genericDurationMs: raw.genericDurationMs,
      hasError: raw.hasError,
      hasTruncatedContent: raw.hasTruncatedContent
    };

    entries.push(record);
    byStepIndex.set(record.stepIndex, record);
  }

  return { entries, byStepIndex };
}

/**
 * 流式扫描 transcript.jsonl 提取轻量步骤索引，绝不在内存中滞留大文本正文
 */
function readTranscriptLightweight(transcriptPath, { localWorkspacePath, appRootDir, conversationId }) {
  const folded = foldTranscriptSync(transcriptPath, { maxLineBytes: MAX_JSONL_LINE_BYTES });
  return hydrateFoldedTranscriptEntries(folded, { localWorkspacePath, appRootDir, conversationId });
}

function buildSynthesizedGenerations(transcriptEntries) {
  const gens = [];
  let gIdx = 0;
  for (const tr of transcriptEntries) {
    if (tr.type !== 'PLANNER_RESPONSE') continue;
    const totalIn = tr.inputTokens + tr.cacheReadTokens;
    const thinkingTok = Math.min(tr.outputTokens || tr.thinkingEstTokens, tr.thinkingEstTokens);
    const answerTok = tr.outputTokens > 0
      ? Math.max(0, tr.outputTokens - thinkingTok)
      : tr.contentEstTokens;
    gens.push({
      idx: gIdx++,
      modelName: tr.model,
      normalizedModel: normalizeModelId(tr.model),
      modelEnum: null,
      stepIndices: [tr.stepIndex],
      inputTokens: tr.inputTokens,
      outputTokens: tr.outputTokens,
      cacheReadTokens: tr.cacheReadTokens,
      thinkingTokens: thinkingTok,
      answerTokens: answerTok,
      providerInputTokens: totalIn > 0 ? totalIn : null,
      contextUsedTokens: totalIn,
      contextMaxTokens: 0,
      ctxTokens: totalIn,
      ttftMs: null,
      streamingMs: null,
      retries: 0,
      contextCategories: []
    });
  }
  return gens;
}

function buildStepTitle(stepType, toolNames, hasMedia, skillLoads, { isForkNotice = false } = {}) {
  if (isForkNotice) {
    return '会话分叉起点';
  }
  if (stepType === 'USER_INPUT') {
    return hasMedia ? '用户消息（含图片附件）' : '用户消息';
  }
  if (stepType === 'SYSTEM_MESSAGE') {
    if (skillLoads.length > 0) {
      return `技能注入：${skillLoads.map((s) => s.skillName).join(', ')}`;
    }
    return '系统注入';
  }
  if (stepType === 'PLANNER_RESPONSE') {
    if (toolNames.length > 0) {
      const head = toolNames.slice(0, 3).join(', ');
      return toolNames.length > 3 ? `模型回复与工具调用 (${head} 等 ${toolNames.length} 项)` : `模型回复与工具调用 (${head})`;
    }
    return '模型回复';
  }
  if (stepType === 'GENERIC') {
    return toolNames.length > 0 ? `工具返回：${toolNames[0]}` : '工具输出';
  }
  if (stepType === 'CHECKPOINT' || stepType === 'COMPACTION' || stepType === 'SUMMARY') {
    return '上下文压缩检查点';
  }
  if (stepType === 'ERROR_MESSAGE') {
    return '错误消息';
  }
  return stepType || '步骤';
}

function resolveSessionNumberFormat(dataDir) {
  try {
    return sanitizeNumberFormat(loadSettings({ dataDir }).modules?.insights?.numberFormat);
  } catch {
    return 'en';
  }
}

function safeFindHistoricalLocalPrefix(targetTsMs, { dataDir, appDataDir, localWorkspacePath }) {
  try {
    if (typeof prefixFingerprintMod.findHistoricalPrefixBreakdown === 'function') {
      const res = prefixFingerprintMod.findHistoricalPrefixBreakdown(targetTsMs, {
        dataDir,
        appDataDir,
        workspaceRoot: localWorkspacePath || undefined
      });
      if (res && typeof res === 'object') {
        const bd = res.breakdown && typeof res.breakdown === 'object' ? res.breakdown : res;
        return {
          totalTokens: toSafeNonNegInt(bd.totalTokens),
          totalBytes: toSafeNonNegInt(bd.totalBytes),
          byKind: bd.byKind && typeof bd.byKind === 'object' ? bd.byKind : {},
          files: Array.isArray(bd.files) ? bd.files : [],
          source: res.source === 'historical' ? 'historical' : 'current'
        };
      }
    }
  } catch {
    // Fail-Open：回落当前扫描估算
  }

  try {
    const res = estimateLocalPrefixBreakdown({
      appDataDir,
      workspaceRoot: localWorkspacePath || undefined
    });
    if (res && typeof res === 'object') {
      return {
        totalTokens: toSafeNonNegInt(res.totalTokens),
        totalBytes: toSafeNonNegInt(res.totalBytes),
        byKind: res.byKind && typeof res.byKind === 'object' ? res.byKind : {},
        files: Array.isArray(res.files) ? res.files : [],
        source: 'current'
      };
    }
  } catch {
    // Fail-Open：指纹模块尚未就绪或扫描失败时降级为 0
  }
  return { totalTokens: 0, totalBytes: 0, byKind: {}, files: [], source: 'current' };
}

function safeDiscoverLocalToolSources({ appDataDir, workspaceRoot } = {}) {
  try {
    if (typeof prefixFingerprintMod.discoverLocalToolSources === 'function') {
      const res = prefixFingerprintMod.discoverLocalToolSources({ appDataDir, workspaceRoot });
      if (res && typeof res === 'object') {
        const mcpServers = Array.isArray(res.mcpServers) ? res.mcpServers : [];
        let pluginMcpMap = new Map();
        if (res.pluginMcpMap instanceof Map) {
          pluginMcpMap = res.pluginMcpMap;
        } else if (res.pluginMcpMap && typeof res.pluginMcpMap === 'object') {
          pluginMcpMap = new Map(Object.entries(res.pluginMcpMap));
        }
        return { mcpServers, pluginMcpMap };
      }
    }
  } catch {
    // Fail-Open：回退空工具源映射
  }
  return { mcpServers: [], pluginMcpMap: new Map() };
}

function safeFindPrefixChanges(startMs, endMs, { dataDir, workspaceRoot }) {
  try {
    const items = findPrefixChangeBetween(startMs, endMs, {
      dataDir,
      workspaceRoot: workspaceRoot || undefined
    });
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function safeClassifyCacheDrop(params) {
  try {
    const res = classifyCacheDrop(params);
    if (res && typeof res === 'object' && res.cause) {
      return res;
    }
  } catch {
    // Fail-Open：回落本地兜底归因
  }

  const prevCtx = toSafeNonNegInt(params.prevGen?.ctxTokens || params.prevGen?.providerInputTokens);
  const currCtx = toSafeNonNegInt(params.currGen?.ctxTokens || params.currGen?.providerInputTokens);
  const uncached = Math.max(0, currCtx - toSafeNonNegInt(params.currGen?.cacheReadTokens));
  const dateKey = params.currTsMs ? formatLocalDateKey(params.currTsMs) : '';
  const waste = estimateColdStartCostUsd(
    uncached,
    params.currGen?.modelName || params.currGen?.normalizedModel,
    dateKey ? { date: dateKey } : undefined
  );
  let cause = 'upstream_eviction';
  let confidence = 'low';
  if (!params.prevGen) {
    cause = 'first_switch';
    confidence = 'high';
  } else if (params.transcriptSignals?.serverRestart) {
    cause = 'server_restart';
    confidence = 'high';
  } else if (params.transcriptSignals?.compaction) {
    cause = 'compaction';
    confidence = 'high';
  } else if (params.transcriptSignals?.settingsChange) {
    cause = 'settings_change';
    confidence = 'high';
  } else if (Array.isArray(params.prefixChanges) && params.prefixChanges.length > 0) {
    const kind = params.prefixChanges[0].kind;
    cause = kind === 'rule'
      ? 'prefix_rule_changed'
      : (kind === 'skill' ? 'prefix_skill_changed' : (kind === 'plugin' ? 'prefix_plugin_changed' : 'prefix_mcp_changed'));
    confidence = 'high';
  } else if ((params.idleMinutes ?? 0) >= (params.unexpectedDropMaxIdleMinutes ?? DEFAULT_UNEXPECTED_DROP_IDLE_MIN)) {
    cause = 'idle_ttl';
    confidence = 'high';
  } else if (params.transcriptSignals?.hasNewImage) {
    cause = 'image_attachment';
    confidence = 'medium';
  }
  return {
    cause,
    label: CACHE_DROP_LABELS[cause] || cause,
    confidence,
    detail: CACHE_DROP_LABELS[cause] || '缓存失效重建',
    changedFiles: Array.isArray(params.prefixChanges) ? params.prefixChanges : [],
    prevCtxTokens: prevCtx,
    currCtxTokens: currCtx,
    estimatedWasteUsd: waste.extraWasteUsd
  };
}

function buildEmptySessionResponse(available = { hasDb: false, hasTranscript: false, hasFullTranscript: false }) {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    meta: null,
    stats: null,
    composition: null,
    timeline: [],
    events: [],
    steps: [],
    fileActivity: [],
    commandActivity: {
      totalCommands: 0,
      errorCount: 0,
      slowCount: 0,
      backgroundCount: 0,
      attention: [],
      programs: [],
      executions: []
    },
    available,
    guardContext: null,
    pagination: {
      stepsTotal: 0,
      stepsTruncated: false,
      stepsNextBefore: null,
      eventsTotal: 0,
      eventsTruncated: false,
      commandsTotal: 0,
      commandsTruncated: false,
      filesTotal: 0,
      payloadTrimmed: false,
      responseBytesEstimate: 0
    }
  };
}

function makeCacheStamp(paths) {
  const parts = [];
  for (const p of paths) {
    const st = safeStat(p);
    parts.push(st ? `${st.mtimeMs}:${st.size}` : '0:0');
  }
  return parts.join('|');
}

function toPositiveTimestampOrNull(val) {
  if (typeof val === 'boolean' || val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function isGuardContextCacheValid(guardContext, now) {
  if (!guardContext || typeof guardContext !== 'object') return true;
  const wd = guardContext.windDownState;
  if (wd && wd.active) {
    const resetMs = toPositiveTimestampOrNull(wd.resetTimeMs);
    if (resetMs !== null && now >= resetMs) return false;
    const tsMs = toPositiveTimestampOrNull(wd.tsMs);
    if (resetMs === null && tsMs !== null && now - tsMs > WIND_DOWN_FALLBACK_TTL_MS) {
      return false;
    }
  }
  if (Array.isArray(guardContext.onDemandInjections)) {
    for (const inj of guardContext.onDemandInjections) {
      const injTs = toPositiveTimestampOrNull(inj?.injectedAtMs);
      if (injTs !== null && now - injTs > STATE_RECORD_TTL_MS) {
        return false;
      }
    }
  }
  const expiresAt = GUARD_STATE_EXPIRES_AT.get(guardContext);
  if (typeof expiresAt === 'number' && now > expiresAt) {
    return false;
  }
  return true;
}

function extractEscapeHatches(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return [];
  const stripped = lastUserInput
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
  const out = [];
  const seen = new Set();
  ESCAPE_HATCH_SCAN_RE.lastIndex = 0;
  let match;
  while ((match = ESCAPE_HATCH_SCAN_RE.exec(stripped)) !== null) {
    const tag = String(match[1] || '').toLowerCase();
    if (!tag || seen.has(tag) || !hasEscapeHatch(lastUserInput, tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function readLatestUserInputText({
  transcriptPath,
  fullTranscriptPath,
  transcriptGated = false,
  mergedSteps = []
}) {
  let lastUserStep = null;
  for (let i = mergedSteps.length - 1; i >= 0; i--) {
    if (mergedSteps[i]?.stepType === 'USER_INPUT') {
      lastUserStep = mergedSteps[i];
      break;
    }
  }
  const targetStepIdx = lastUserStep ? lastUserStep.stepIndex : null;
  if (transcriptGated) {
    return typeof lastUserStep?.tr?.preview === 'string' ? lastUserStep.tr.preview : '';
  }

  const findUserInputInTail = (filePath, wantStepIdx) => {
    const entries = readTranscriptTailEntries(filePath, USER_INPUT_TAIL_SCAN_BYTES);
    let fallbackEntry = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e || typeof e !== 'object' || String(e.type || '').toUpperCase() !== 'USER_INPUT') continue;
      if (wantStepIdx === null) return e;
      if (Number.isInteger(e.step_index)) {
        if (e.step_index === wantStepIdx) return e;
        continue;
      }
      if (!fallbackEntry) fallbackEntry = e;
    }
    return fallbackEntry;
  };

  let targetEntry = null;
  if (!transcriptGated && transcriptPath && existsSync(transcriptPath)) {
    targetEntry = findUserInputInTail(transcriptPath, targetStepIdx);
    if (
      !targetEntry &&
      targetStepIdx !== null &&
      !transcriptGated &&
      (safeStat(transcriptPath)?.size ?? Infinity) <= MAX_SYNC_FALLBACK_SCAN_BYTES
    ) {
      const scanned = scanTargetStepsInJsonl(transcriptPath, targetStepIdx);
      if (scanned.targetEntry && String(scanned.targetEntry.type || '').toUpperCase() === 'USER_INPUT') {
        targetEntry = scanned.targetEntry;
      }
    }
  }

  if (
    fullTranscriptPath &&
    existsSync(fullTranscriptPath) &&
    !transcriptGated &&
    ((targetEntry && hasTruncatedMarker(targetEntry)) || (!targetEntry && targetStepIdx !== null))
  ) {
    const restoreIdx = Number.isInteger(targetEntry?.step_index) ? targetEntry.step_index : targetStepIdx;
    if (restoreIdx !== null) {
      let restoredEntry = findUserInputInTail(fullTranscriptPath, restoreIdx);
      if (!restoredEntry && (safeStat(fullTranscriptPath)?.size ?? Infinity) <= MAX_SYNC_FALLBACK_SCAN_BYTES) {
        const fullScanned = scanTargetStepsInJsonl(fullTranscriptPath, restoreIdx);
        if (fullScanned.targetEntry && String(fullScanned.targetEntry.type || '').toUpperCase() === 'USER_INPUT') {
          restoredEntry = fullScanned.targetEntry;
        }
      }
      if (restoredEntry) {
        targetEntry = restoredEntry;
      }
    }
  }

  if (typeof targetEntry?.content === 'string') {
    return targetEntry.content;
  }
  return typeof lastUserStep?.tr?.preview === 'string' ? lastUserStep.tr.preview : '';
}

function isWindowResetActive(windowResetRaw, fallbackRecord, now) {
  const windowReset = toPositiveTimestampOrNull(windowResetRaw);
  if (windowReset !== null) return now < windowReset;
  const storedReset = toPositiveTimestampOrNull(fallbackRecord?.resetTimeMs);
  if (storedReset !== null) return now < storedReset;
  const tsMs = toPositiveTimestampOrNull(fallbackRecord?.ts);
  return tsMs !== null && now - tsMs <= WIND_DOWN_FALLBACK_TTL_MS;
}

function isWindDownRecordCurrentlyActive(record, now) {
  if (!record || typeof record !== 'object') return false;
  const by5h = Boolean(record.trigger5h);
  const byWeekly = Boolean(record.triggerWeekly);
  if (!by5h && !byWeekly) {
    return isWindowResetActive(record.resetTimeMs, record, now);
  }
  const active5h = by5h && isWindowResetActive(record.fiveHourResetTimeMs, record, now);
  const activeWeekly = byWeekly && isWindowResetActive(record.weeklyResetTimeMs, record, now);
  return active5h || activeWeekly;
}

function resolveWindDownResetMs(record) {
  if (!record || typeof record !== 'object') return null;
  const direct = toPositiveTimestampOrNull(record.resetTimeMs);
  if (direct !== null) return direct;
  const h5 = toPositiveTimestampOrNull(record.fiveHourResetTimeMs) || 0;
  const wk = toPositiveTimestampOrNull(record.weeklyResetTimeMs) || 0;
  const maxReset = Math.max(h5, wk);
  return maxReset > 0 ? maxReset : null;
}

/**
 * 纯只读 Fail-Open 聚合当前会话生效守卫状态与按需注入上下文（绝不写盘或因状态损坏阻断明细读取）
 */
function buildSessionGuardContext({
  conversationId,
  dataDir,
  transcriptPath,
  fullTranscriptPath,
  transcriptGated = false,
  mergedSteps = [],
  now = Date.now()
}) {
  let stateKeys = {};
  try {
    const loaded = loadState({ dataDir, key: `${conversationId}::`, now });
    if (loaded && loaded.keys && typeof loaded.keys === 'object' && !Array.isArray(loaded.keys)) {
      stateKeys = loaded.keys;
    }
  } catch {
    stateKeys = {};
  }

  const onDemandInjections = [];
  let minStateTs = null;
  const trackStateTs = (rec) => {
    const ts = toPositiveTimestampOrNull(rec?.ts);
    if (ts !== null && (minStateTs === null || ts < minStateTs)) {
      minStateTs = ts;
    }
  };

  const swarmRec = stateKeys[`${conversationId}::onDemandSwarmRoleTable`];
  if (swarmRec && typeof swarmRec === 'object' && !Array.isArray(swarmRec)) {
    trackStateTs(swarmRec);
    const compactionCount = toSafeNonNegInt(swarmRec.compactionCount);
    const item = {
      channel: 'swarm_table',
      label: 'Swarm 配表',
      detail: compactionCount > 0
        ? `已注入 Swarm 角色模型配表（第 ${compactionCount} 次压缩后重注）`
        : '已按需注入 Swarm 角色模型配表',
      injectedAtMs: toPositiveTimestampOrNull(swarmRec.ts)
    };
    if (compactionCount > 0) item.compactionCount = compactionCount;
    onDemandInjections.push(item);
  }

  const lvRec = stateKeys[`${conversationId}::onDemandLiveVerifyMode`];
  if (lvRec && typeof lvRec === 'object' && !Array.isArray(lvRec)) {
    trackStateTs(lvRec);
    const mode = typeof lvRec.mode === 'string' && lvRec.mode.trim() ? lvRec.mode.trim() : 'default';
    onDemandInjections.push({
      channel: 'live_verify',
      label: '实机验证覆写',
      mode,
      detail: mode === 'off'
        ? '已注入关闭声明（跳过实机流程验证与 Stop 门禁）'
        : (mode === 'guidance_only'
            ? '已注入仅规范引导声明（关闭 Stop 兜底门禁）'
            : '已注入恢复默认开启声明（含 Stop 兜底门禁）'),
      injectedAtMs: toPositiveTimestampOrNull(lvRec.ts)
    });
  }

  const drRec = stateKeys[`${conversationId}::onDemandDailyReviewMode`];
  if (drRec && typeof drRec === 'object' && !Array.isArray(drRec)) {
    trackStateTs(drRec);
    const mode = typeof drRec.mode === 'string' && drRec.mode.trim() ? drRec.mode.trim() : 'default';
    const drDetailMap = {
      off: '已注入关闭声明（跳过提交前与 Stop 日常审查）',
      guidance_only: '已注入仅规范引导声明（关闭 git commit 与 Stop 门禁）',
      commit_only: '已注入仅 git commit 门禁声明（关闭 Stop 兜底门禁）',
      stop_only: '已注入仅 Stop 门禁声明（关闭 git commit 拦截）',
      default: '已注入恢复默认开启声明（双出口审查）'
    };
    onDemandInjections.push({
      channel: 'daily_review',
      label: '日常审查覆写',
      mode,
      detail: drDetailMap[mode] || `已注入覆写声明（${mode}）`,
      injectedAtMs: toPositiveTimestampOrNull(drRec.ts)
    });
  }

  const uiRecRaw = stateKeys[`${conversationId}::onDemandUiCraft`];
  const uiRec = uiRecRaw && typeof uiRecRaw === 'object' && !Array.isArray(uiRecRaw) ? uiRecRaw : null;
  const uiModeRecRaw = stateKeys[`${conversationId}::onDemandUiCraftMode`];
  const uiModeRec = uiModeRecRaw && typeof uiModeRecRaw === 'object' && !Array.isArray(uiModeRecRaw) ? uiModeRecRaw : null;
  const uiModeRecVal = typeof uiModeRec?.mode === 'string' && uiModeRec.mode.trim() ? uiModeRec.mode.trim() : '';
  const activeUiCraftPreset = typeof uiRec?.preset === 'string' && uiRec.preset.trim()
    ? uiRec.preset.trim()
    : undefined;

  if (uiRec) {
    trackStateTs(uiRec);
    if (uiModeRec) trackStateTs(uiModeRec);
    const signal = typeof uiRec.signal === 'string' && uiRec.signal.trim() ? uiRec.signal.trim() : undefined;
    const compactionCount = toSafeNonNegInt(uiRec.compactionCount);
    const signalLabels = {
      command: '/ui-craft 指令',
      intent: '前端意图',
      file_trail: '前端文件轨迹',
      swarm_blueprint: 'Swarm 蓝图切片',
      compaction: '压缩恢复'
    };
    const parts = [];
    if (activeUiCraftPreset) parts.push(`Preset: ${activeUiCraftPreset}`);
    if (signal) parts.push(`信号: ${signalLabels[signal] || signal}`);
    if (uiModeRecVal && uiModeRecVal !== 'default') parts.push(`模式覆写: ${uiModeRecVal}`);
    if (compactionCount > 0) parts.push(`压缩重注 #${compactionCount}`);

    const item = {
      channel: 'ui_craft',
      label: 'UI Craft',
      detail: parts.length > 0 ? parts.join(' · ') : '已唤醒前端交互工艺规范',
      injectedAtMs: toPositiveTimestampOrNull(uiRec.injectedAt ?? uiRec.ts)
    };
    if (activeUiCraftPreset) item.preset = activeUiCraftPreset;
    if (signal) item.signal = signal;
    if (uiModeRecVal && uiModeRecVal !== 'default') item.mode = uiModeRecVal;
    if (compactionCount > 0) item.compactionCount = compactionCount;
    onDemandInjections.push(item);
  } else if (uiModeRecVal) {
    trackStateTs(uiModeRec);
    const uiModeDetailMap = {
      off: '已注入关闭声明（跳过 UI Craft 自动唤醒与静态扫描）',
      audit_only: '已注入仅静态扫描声明（关闭自动唤醒）',
      inject_only: '已注入仅自动唤醒声明（关闭静态扫描）',
      default: '已注入恢复默认开启声明（自动唤醒与静态扫描双轨）'
    };
    onDemandInjections.push({
      channel: 'ui_craft',
      label: 'UI Craft 覆写',
      mode: uiModeRecVal,
      detail: uiModeDetailMap[uiModeRecVal] || `已注入模式覆写声明（${uiModeRecVal}）`,
      injectedAtMs: toPositiveTimestampOrNull(uiModeRec?.ts)
    });
  }

  const s3dRecRaw = stateKeys[`${conversationId}::onDemandSculta3d`];
  const s3dRec = s3dRecRaw && typeof s3dRecRaw === 'object' && !Array.isArray(s3dRecRaw) ? s3dRecRaw : null;
  const s3dModeRecRaw = stateKeys[`${conversationId}::onDemandSculta3dMode`];
  const s3dModeRec = s3dModeRecRaw && typeof s3dModeRecRaw === 'object' && !Array.isArray(s3dModeRecRaw) ? s3dModeRecRaw : null;
  const s3dModeRecVal = typeof s3dModeRec?.mode === 'string' && s3dModeRec.mode.trim() ? s3dModeRec.mode.trim() : '';

  if (s3dRec) {
    trackStateTs(s3dRec);
    if (s3dModeRec) trackStateTs(s3dModeRec);
    const signal = typeof s3dRec.signal === 'string' && s3dRec.signal.trim() ? s3dRec.signal.trim() : undefined;
    const compactionCount = toSafeNonNegInt(s3dRec.compactionCount);
    const signalLabels = {
      command: '/sculta-3d 指令',
      intent: '3D 建模意图',
      file_trail: '.sculta 文件轨迹',
      compaction: '压缩恢复'
    };
    const parts = [];
    if (signal) parts.push(`信号: ${signalLabels[signal] || signal}`);
    if (s3dModeRecVal && s3dModeRecVal !== 'default') parts.push(`模式覆写: ${s3dModeRecVal}`);
    if (compactionCount > 0) parts.push(`压缩重注 #${compactionCount}`);

    const item = {
      channel: 'sculta_3d',
      label: 'Sculta 3D',
      detail: parts.length > 0 ? parts.join(' · ') : '已唤醒 Sculta 3D 建模工作流',
      injectedAtMs: toPositiveTimestampOrNull(s3dRec.injectedAt ?? s3dRec.ts)
    };
    if (signal) item.signal = signal;
    if (s3dModeRecVal && s3dModeRecVal !== 'default') item.mode = s3dModeRecVal;
    if (compactionCount > 0) item.compactionCount = compactionCount;
    onDemandInjections.push(item);
  } else if (s3dModeRecVal) {
    trackStateTs(s3dModeRec);
    const s3dDetailMap = {
      off: '已注入关闭声明（跳过 Sculta 3D 自动唤醒）',
      manual_only: '已注入仅手动模式声明（关闭自动唤醒，可显式 /sculta-3d）',
      default: '已注入恢复默认开启声明（自动唤醒 Sculta 3D）'
    };
    onDemandInjections.push({
      channel: 'sculta_3d',
      label: 'Sculta 3D 覆写',
      mode: s3dModeRecVal,
      detail: s3dDetailMap[s3dModeRecVal] || `已注入模式覆写声明（${s3dModeRecVal}）`,
      injectedAtMs: toPositiveTimestampOrNull(s3dModeRec?.ts)
    });
  }

  let settings = null;
  try {
    settings = loadSettings({ dataDir });
  } catch {
    settings = null;
  }

  const uiCraftMode = settings ? getUiCraftMode(settings) : 'default';
  const sculta3dMode = settings ? getSculta3dMode(settings) : 'default';
  const nonDefaultOverrides = [];
  if (settings) {
    if (settings.enabled === false || settings.modules?.quotaGuard?.enabled === false) {
      nonDefaultOverrides.push({
        key: 'quotaGuard',
        label: '守卫总开关',
        mode: 'off',
        detail: settings.enabled === false
          ? '全局开关已关闭（enabled=false）'
          : '额度与流程守卫已关闭（modules.quotaGuard.enabled=false）'
      });
    }
    const lvMode = getLiveVerificationMode(settings);
    if (lvMode !== 'default') {
      nonDefaultOverrides.push({
        key: 'liveVerification',
        label: '实机流程验证',
        mode: lvMode,
        detail: lvMode === 'off'
          ? '已关闭实机流程验证与 Stop 兜底门禁'
          : '仅规范引导（已关闭 Stop 兜底门禁）'
      });
    }
    const drMode = getDailyReviewMode(settings);
    if (drMode !== 'default') {
      const drDetailMap = {
        off: '已关闭提交前与 Stop 日常审查门禁',
        guidance_only: '仅规范引导（已关闭 git commit 与 Stop 门禁）',
        commit_only: '仅保留 git commit 门禁（已关闭 Stop 兜底门禁）',
        stop_only: '仅保留 Stop 兜底门禁（已关闭 git commit 拦截）'
      };
      nonDefaultOverrides.push({
        key: 'dailyReview',
        label: '日常代码审查',
        mode: drMode,
        detail: drDetailMap[drMode] || `非默认模式（${drMode}）`
      });
    }
    if (uiCraftMode !== 'default') {
      const ucDetailMap = {
        off: '已关闭 UI Craft 自动唤醒与静态扫描',
        audit_only: '仅保留前端静态扫描（已关闭自动唤醒）',
        inject_only: '仅保留 PreInvocation 自动唤醒（已关闭静态扫描）'
      };
      nonDefaultOverrides.push({
        key: 'uiCraft',
        label: 'UI Craft',
        mode: uiCraftMode,
        detail: ucDetailMap[uiCraftMode] || `非默认模式（${uiCraftMode}）`
      });
    }
    if (sculta3dMode !== 'default') {
      const s3dDetailMap = {
        off: '已关闭 Sculta 3D 自动唤醒',
        manual_only: '仅保留手动 /sculta-3d（已关闭自动唤醒）'
      };
      nonDefaultOverrides.push({
        key: 'sculta3d',
        label: 'Sculta 3D',
        mode: sculta3dMode,
        detail: s3dDetailMap[sculta3dMode] || `非默认模式（${sculta3dMode}）`
      });
    }
  }

  const hardRec = stateKeys[`${conversationId}::windDownHard`];
  const softRec = stateKeys[`${conversationId}::windDownSoft`];
  let windDownState = {
    level: 'none',
    label: '正常',
    active: false
  };
  if (isWindDownRecordCurrentlyActive(hardRec, now)) {
    trackStateTs(hardRec);
    windDownState = {
      level: 'hard_wind_down',
      label: '低配额强收尾',
      active: true,
      trigger5h: Boolean(hardRec.trigger5h),
      triggerWeekly: Boolean(hardRec.triggerWeekly),
      tsMs: toPositiveTimestampOrNull(hardRec.ts),
      resetTimeMs: resolveWindDownResetMs(hardRec)
    };
  } else if (isWindDownRecordCurrentlyActive(softRec, now)) {
    trackStateTs(softRec);
    windDownState = {
      level: 'soft_freeze',
      label: '低配额只收不发',
      active: true,
      trigger5h: Boolean(softRec.trigger5h),
      triggerWeekly: Boolean(softRec.triggerWeekly),
      tsMs: toPositiveTimestampOrNull(softRec.ts),
      resetTimeMs: resolveWindDownResetMs(softRec)
    };
  }

  let escapeHatches = [];
  try {
    const latestUserText = readLatestUserInputText({
      transcriptPath,
      fullTranscriptPath,
      transcriptGated,
      mergedSteps
    });
    escapeHatches = extractEscapeHatches(latestUserText);
  } catch {
    escapeHatches = [];
  }

  const hasAnyActiveSignal = Boolean(
    onDemandInjections.length > 0 ||
    nonDefaultOverrides.length > 0 ||
    escapeHatches.length > 0 ||
    windDownState.active
  );

  const snapshot = {
    onDemandInjections,
    nonDefaultOverrides,
    escapeHatches,
    windDownState,
    uiCraftMode,
    sculta3dMode,
    hasAnyActiveSignal
  };
  if (activeUiCraftPreset) {
    snapshot.activeUiCraftPreset = activeUiCraftPreset;
  }
  if (minStateTs !== null) {
    GUARD_STATE_EXPIRES_AT.set(snapshot, minStateTs + STATE_RECORD_TTL_MS);
  }
  return snapshot;
}

function getLruEntryFromMap(cacheMap, cacheKey, stamp) {
  const hit = cacheMap.get(cacheKey);
  if (!hit || hit.stamp !== stamp) return null;
  cacheMap.delete(cacheKey);
  cacheMap.set(cacheKey, hit);
  return hit.value;
}

function setLruEntryInMap(cacheMap, cacheKey, stamp, value) {
  if (cacheMap.has(cacheKey)) {
    cacheMap.delete(cacheKey);
  } else if (cacheMap.size >= MAX_SESSION_LRU_ENTRIES) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey !== undefined) {
      cacheMap.delete(oldestKey);
    }
  }
  cacheMap.set(cacheKey, { stamp, value });
}

function accumulateStepCategories(runningCat, st, deltaCat = null) {
  const tr = st?.tr;
  if (!tr) return;

  if (st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY') {
    // 压缩检查点后，动态历史重置为检查点摘要
    runningCat.user = 0;
    runningCat.system = tr.contentEstTokens;
    runningCat.skills = 0;
    runningCat.thinking = 0;
    runningCat.answer = 0;
    runningCat.tools = 0;
    runningCat.media = 0;
    if (deltaCat) deltaCat.system += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'USER_INPUT') {
    const mTok = sumMediaTokens(tr.media);
    runningCat.user += tr.contentEstTokens;
    runningCat.media += mTok;
    if (deltaCat) {
      deltaCat.user += tr.contentEstTokens;
      deltaCat.media += mTok;
    }
    return;
  }

  if (st.stepType === 'SYSTEM_MESSAGE') {
    const key = tr.skillLoads.length > 0 ? 'skills' : 'system';
    runningCat[key] += tr.contentEstTokens;
    if (deltaCat) deltaCat[key] += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'GENERIC') {
    runningCat.tools += tr.contentEstTokens;
    if (deltaCat) deltaCat.tools += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'PLANNER_RESPONSE') {
    const thTok = tr.thinkingEstTokens;
    const ansTok = tr.contentEstTokens;
    const tcTok = tr.toolCallsEstTokens;
    runningCat.thinking += thTok;
    runningCat.answer += ansTok;
    runningCat.tools += tcTok;
    if (deltaCat) {
      deltaCat.thinking += thTok;
      deltaCat.answer += ansTok;
      deltaCat.tools += tcTok;
    }
    return;
  }

  runningCat.system += tr.contentEstTokens;
  if (deltaCat) deltaCat.system += tr.contentEstTokens;
}

function normalizeCategorySnapshot(catSums, totalCtxTokens, localPrefixTotalTokens) {
  const scaled = { ...catSums };
  const rawSum = Object.values(scaled).reduce((a, b) => a + b, 0);
  if (totalCtxTokens > 0 && rawSum > totalCtxTokens && rawSum > 0) {
    const ratio = totalCtxTokens / rawSum;
    for (const k of Object.keys(scaled)) {
      scaled[k] = Math.floor(scaled[k] * ratio);
    }
  }
  const finalHistorySum = Object.values(scaled).reduce((a, b) => a + b, 0);
  const staticPrefixTotalTokens = totalCtxTokens > 0
    ? Math.max(0, totalCtxTokens - finalHistorySum)
    : 0;
  const localPrefixTokens = Math.min(staticPrefixTotalTokens, toSafeNonNegInt(localPrefixTotalTokens));
  const hostPrefixTokens = Math.max(0, staticPrefixTotalTokens - localPrefixTokens);

  return {
    scaled,
    staticPrefixTotalTokens,
    localPrefixTokens,
    hostPrefixTokens,
    byCategory: {
      prefixLocal: localPrefixTokens,
      prefixHost: hostPrefixTokens,
      user: scaled.user,
      system: scaled.system,
      skills: scaled.skills,
      thinking: scaled.thinking,
      answer: scaled.answer,
      tools: scaled.tools,
      media: scaled.media
    }
  };
}

function collectSignalsBetweenSteps(mergedSteps, afterStepIdx, upToStepIdx) {
  const signals = {
    serverRestart: false,
    compaction: false,
    settingsChange: false,
    hasNewImage: false
  };
  const lo = Number.isInteger(afterStepIdx) ? afterStepIdx : -1;
  const hi = Number.isInteger(upToStepIdx) ? upToStepIdx : Number.MAX_SAFE_INTEGER;
  for (const st of mergedSteps) {
    if (st.stepIndex <= lo || st.stepIndex > hi) continue;
    const tr = st.tr;
    if (!tr) continue;
    if (tr.isServerRestart) signals.serverRestart = true;
    if (tr.isCompaction) signals.compaction = true;
    if (tr.isSettingsChange) signals.settingsChange = true;
    if (st.stepType !== 'PLANNER_RESPONSE' && tr.media.length > 0) signals.hasNewImage = true;
  }
  return signals;
}

function plausibleTpsOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0 || value > TPS_PLAUSIBLE_MAX) return null;
  return Number(value.toFixed(1));
}

function attachTimelineMilestones(timeline, numberFormat = 'en') {
  if (!Array.isArray(timeline) || timeline.length === 0) return timeline;

  let longestIdx = -1;
  let longestDur = 0;
  let growthIdx = -1;
  let maxGrowth = 0;

  for (let i = 0; i < timeline.length; i++) {
    const pt = timeline[i];
    if (typeof pt.durationMs === 'number' && pt.durationMs > longestDur) {
      longestDur = pt.durationMs;
      longestIdx = i;
    }
    if (i > 0) {
      const growth = pt.totalCtxTokens - timeline[i - 1].totalCtxTokens;
      if (growth > maxGrowth) {
        maxGrowth = growth;
        growthIdx = i;
      }
    }
  }

  for (let i = 0; i < timeline.length; i++) {
    const pt = timeline[i];
    const milestones = [];
    const seenKinds = new Set();
    const pushMs = (kind, label, severity = 'info') => {
      if (seenKinds.has(kind)) return;
      seenKinds.add(kind);
      milestones.push({ kind, label, severity });
    };

    for (const ev of pt.events || []) {
      if (ev.type === 'compaction') {
        pushMs('compaction', '上下文压缩', 'warn');
      } else if (ev.type === 'model_switch') {
        pushMs('model_switch', ev.summary || '模型切换', 'info');
      } else if (ev.type === 'cache_drop') {
        pushMs('cache_drop', ev.attribution?.label || '缓存重建', ev.severity || 'warn');
      } else if (ev.type === 'prefix_change') {
        pushMs('prefix_change', '前缀配置变更', 'warn');
      } else if (ev.type === 'skill_load') {
        pushMs('skill_load', ev.summary || '技能加载', 'info');
      } else if (ev.type === 'subagent_spawn') {
        pushMs('subagent_spawn', ev.summary || '子代理派生', 'info');
      } else if (ev.type === 'fork_branch') {
        pushMs('fork_branch', '会话分叉起点', 'info');
      }
    }

    if (i === longestIdx && longestDur > 0) {
      pushMs('longest', `耗时最长 (${Math.round(longestDur)}ms)`, 'warn');
    }
    if (i === growthIdx && maxGrowth > 0) {
      pushMs('largest_growth', `净增长最多 (+${formatCompactCount(maxGrowth, numberFormat)})`, 'info');
    }

    pt.milestones = milestones;
  }

  return timeline;
}

function mergeAndCapTimingSpans(rawSpans, maxSpans = MAX_TIMING_SPANS) {
  if (!Array.isArray(rawSpans) || rawSpans.length === 0) return [];
  const sorted = rawSpans
    .filter((s) => s && typeof s.startMs === 'number' && typeof s.endMs === 'number' && s.endMs >= s.startMs)
    .map((s) => ({
      kind: s.kind,
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs: Math.max(0, Math.round(s.endMs - s.startMs)),
      stepIndex: s.stepIndex ?? null,
      ...(s.label ? { label: s.label } : {})
    }))
    .sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs));

  if (sorted.length === 0) return [];

  const mergeWithGap = (list, gapTolMs) => {
    const out = [];
    for (const span of list) {
      const prev = out[out.length - 1];
      if (prev && prev.kind === span.kind && span.startMs <= prev.endMs + gapTolMs) {
        prev.endMs = Math.max(prev.endMs, span.endMs);
        prev.durationMs = Math.max(0, Math.round(prev.endMs - prev.startMs));
      } else {
        out.push({ ...span });
      }
    }
    return out;
  };

  let merged = mergeWithGap(sorted, 500);
  for (const tol of [2000, 10_000, 60_000]) {
    if (merged.length <= maxSpans) break;
    merged = mergeWithGap(merged, tol);
  }

  if (merged.length > maxSpans) {
    // 优先保留 idle 与最长关键时段，压缩其余相邻非空闲短片段至上限以内
    const idleSpans = merged.filter((s) => s.kind === 'idle');
    const activeSpans = merged.filter((s) => s.kind !== 'idle');
    const activeBudget = Math.max(0, maxSpans - idleSpans.length);
    const trimmedActive = activeSpans.length > activeBudget
      ? activeSpans
          .slice()
          .sort((a, b) => b.durationMs - a.durationMs)
          .slice(0, activeBudget)
      : activeSpans;
    merged = [...idleSpans, ...trimmedActive]
      .sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs))
      .slice(0, maxSpans);
  }

  return merged;
}

function buildTurnTimelinePoints(genTimelinePoints, unattachedEvents, numberFormat = 'en') {
  const turnGroups = new Map();
  for (const pt of genTimelinePoints) {
    if (!turnGroups.has(pt.turnIndex)) turnGroups.set(pt.turnIndex, []);
    turnGroups.get(pt.turnIndex).push(pt);
  }
  const timeline = [];
  let prevTurnCtx = 0;
  let idxCounter = 0;

  for (const [turnIdx, pts] of turnGroups.entries()) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    const sumIn = pts.reduce((acc, p) => acc + p.inputTokens, 0);
    const sumCache = pts.reduce((acc, p) => acc + p.cacheReadTokens, 0);
    const sumOut = pts.reduce((acc, p) => acc + p.outputTokens, 0);
    const sumThink = pts.reduce((acc, p) => acc + p.thinkingTokens, 0);
    const sumAns = pts.reduce((acc, p) => acc + p.answerTokens, 0);
    const sumCost = Number(pts.reduce((acc, p) => acc + p.estimatedCostUsd, 0).toFixed(6));
    const sumRetries = pts.reduce((acc, p) => acc + p.retries, 0);
    const ttftVals = pts.map((p) => p.ttftMs).filter((v) => typeof v === 'number');
    const streamVals = pts.map((p) => p.streamingMs).filter((v) => typeof v === 'number');
    const durVals = pts.map((p) => p.durationMs).filter((v) => typeof v === 'number');
    const sumIdle = pts.reduce((acc, p) => acc + (p.idleWaitMs || 0), 0);

    let turnSpeedTokens = 0;
    let turnSpeedMs = 0;
    for (const p of pts) {
      if (typeof p.tps === 'number' && p.tps > 0 && typeof p.streamingMs === 'number' && p.streamingMs > 0) {
        turnSpeedTokens += p.outputTokens;
        turnSpeedMs += p.streamingMs;
      } else if (typeof p.tps === 'number' && p.tps > 0 && typeof p.durationMs === 'number' && p.durationMs > 0) {
        turnSpeedTokens += p.outputTokens;
        turnSpeedMs += p.durationMs;
      }
    }
    const turnTps = turnSpeedMs > 0
      ? plausibleTpsOf(turnSpeedTokens / (turnSpeedMs / 1000))
      : null;

    const mergedDeltaCat = {};
    for (const p of pts) {
      for (const [ck, cv] of Object.entries(p.deltaByCategory || {})) {
        mergedDeltaCat[ck] = (mergedDeltaCat[ck] || 0) + (cv || 0);
      }
    }
    const mergedStepIndices = [...new Set(pts.flatMap((p) => p.stepIndices))].sort((a, b) => a - b);
    const mergedEvents = pts.flatMap((p) => p.events);
    const turnInTotal = sumIn + sumCache;
    const turnHitPct = turnInTotal > 0
      ? Number(Math.min(100, Math.max(0, (sumCache / turnInTotal) * 100)).toFixed(1))
      : null;
    const turnDeltaCtx = last.totalCtxTokens - prevTurnCtx;
    prevTurnCtx = last.totalCtxTokens;

    timeline.push({
      index: idxCounter++,
      turnIndex: turnIdx,
      generationIdx: last.generationIdx,
      stepIndex: first.stepIndex,
      stepIndices: mergedStepIndices,
      tsMs: last.tsMs,
      model: last.model,
      modelLabel: last.modelLabel,
      totalCtxTokens: last.totalCtxTokens,
      deltaCtxTokens: turnDeltaCtx,
      inputTokens: sumIn,
      cacheReadTokens: sumCache,
      outputTokens: sumOut,
      thinkingTokens: sumThink,
      answerTokens: sumAns,
      cacheHitRatePct: turnHitPct,
      estimatedCostUsd: sumCost,
      ttftMs: ttftVals.length > 0 ? Math.round(ttftVals.reduce((a, b) => a + b, 0) / ttftVals.length) : null,
      streamingMs: streamVals.length > 0 ? Math.round(streamVals.reduce((a, b) => a + b, 0)) : null,
      durationMs: durVals.length > 0 ? Math.round(durVals.reduce((a, b) => a + b, 0)) : null,
      tps: turnTps,
      idleWaitMs: Math.round(sumIdle),
      retries: sumRetries,
      byCategory: last.byCategory,
      deltaByCategory: mergedDeltaCat,
      summaryLines: [
        first.summaryLines[0],
        `In: ${formatCompactCount(last.totalCtxTokens, numberFormat)} (cache ${turnHitPct ?? 0}%, ${turnDeltaCtx >= 0 ? '+' : ''}${formatCompactCount(turnDeltaCtx, numberFormat)})`,
        last.summaryLines[2]
      ],
      events: mergedEvents,
      milestones: [],
      isInherited: pts.length > 0 && pts.every((p) => Boolean(p.isInherited))
    });
  }
  if (unattachedEvents.length > 0 && timeline.length > 0) {
    timeline[0].events = [...unattachedEvents, ...timeline[0].events];
  }
  return attachTimelineMilestones(timeline, numberFormat);
}

function buildSessionDetailFromTranscript({
  conversationId,
  appRootDir,
  dbPath,
  dataDir,
  appDataDir,
  safeGranularity,
  available,
  summary,
  childCount,
  wsInfo,
  dbSteps,
  initialGenerations,
  transcript,
  hasTranscript,
  hasFullTranscript,
  transcriptPath = '',
  fullTranscriptPath = '',
  transcriptGated = false,
  numberFormat = 'en',
  now
}) {
  let generations = initialGenerations;
  if (generations.length === 0 && transcript.entries.length > 0) {
    generations = buildSynthesizedGenerations(transcript.entries);
  }

  // 合并 DB steps 与 transcript steps 为有序时间步清单
  const dbStepMap = new Map(dbSteps.map((s) => [s.idx, s]));
  const stepIndicesSet = new Set([
    ...dbSteps.map((s) => s.idx),
    ...transcript.entries.map((t) => t.stepIndex)
  ]);
  const sortedStepIndices = [...stepIndicesSet].sort((a, b) => a - b);

  const stepToGenIdx = new Map();
  for (const g of generations) {
    for (const sIdx of g.stepIndices || []) {
      stepToGenIdx.set(sIdx, g.idx);
    }
  }

  const forkInfo = available?.hasDb
    ? readConversationForkInfo(conversationId, { appDataDir })
    : {
        isForked: Boolean(summary?.isForked),
        forkParentConversationId: summary?.forkParentConversationId || '',
        inheritedCutoffStepIdx: -1,
        forkNoticeStepIndex: null,
        forkCreatedMs: null,
        references: []
      };

  const toolSources = safeDiscoverLocalToolSources({ appDataDir, workspaceRoot: wsInfo.localPath });
  const toolSummaryMap = new Map();
  const genericLinkedTool = new Map();
  const genericLinkedCmdInfo = new Map();
  const fileActivityMap = new Map();
  const commandExecutions = [];
  const stepEvents = [];

  const recordToolSummary = (tc, matchedGeneric, outcome) => {
    const toolName = String(tc?.name || '').trim();
    if (!toolName) return;
    let entry = toolSummaryMap.get(toolName);
    if (!entry) {
      entry = {
        name: toolName,
        source: resolveToolSourceLabel(toolName, toolSources),
        count: 0,
        errorCount: 0,
        estimatedTokens: 0,
        argKeysSet: new Set()
      };
      toolSummaryMap.set(toolName, entry);
    }
    entry.count += 1;
    const genTr = matchedGeneric?.tr || null;
    if (outcome === 'failed') entry.errorCount += 1;
    entry.estimatedTokens += toSafeNonNegInt(tc.callEstTokens) + toSafeNonNegInt(genTr?.contentEstTokens);
    for (const key of tc.argKeys || []) {
      if (entry.argKeysSet.size >= 10) break;
      entry.argKeysSet.add(key);
    }
  };

  const recordFileActivity = (op, stepIndex, tsMs) => {
    const key = canonicalFileKey(op.path);
    if (!key) return;
    let item = fileActivityMap.get(key);
    if (!item) {
      const displayPath = formatDisplayPath(op.path, wsInfo.localPath, appRootDir, conversationId);
      item = {
        path: op.path.replace(/\\/g, '/'),
        displayPath,
        name: basename(op.path) || op.path,
        reads: 0,
        writes: 0,
        edits: 0,
        searches: 0,
        images: 0,
        totalOps: 0,
        linesAdded: 0,
        linesRemoved: 0,
        lastStepIndex: stepIndex,
        lastTsMs: tsMs,
        previewable: false,
        operations: []
      };
      fileActivityMap.set(key, item);
    }
    item.reads += op.reads || 0;
    item.writes += op.writes || 0;
    item.edits += op.edits || 0;
    item.searches += op.searches || 0;
    item.images += op.images || 0;
    item.linesAdded += op.linesAdded || 0;
    item.linesRemoved += op.linesRemoved || 0;
    item.totalOps = item.reads + item.writes + item.edits + item.searches + item.images;
    if (stepIndex >= item.lastStepIndex) {
      item.lastStepIndex = stepIndex;
      if (tsMs !== null) item.lastTsMs = tsMs;
    }
    if (item.operations.length < MAX_OPERATIONS_PER_FILE_FULL) {
      let inferredOp = op.op;
      if (!inferredOp) {
        if (op.images) inferredOp = 'image';
        else if (op.writes) inferredOp = 'write';
        else if (op.edits) inferredOp = 'edit';
        else if (op.searches) inferredOp = 'search';
        else inferredOp = 'read';
      }
      const opRecord = {
        stepIndex,
        tsMs: tsMs ?? null,
        op: inferredOp,
        toolName: String(op.toolName || ''),
        linesAdded: toSafeNonNegInt(op.linesAdded),
        linesRemoved: toSafeNonNegInt(op.linesRemoved)
      };
      if (op.detail) opRecord.detail = String(op.detail);
      item.operations.push(opRecord);
    }
  };

  // 预构造基础步骤对象以便计算轮次与工具配对
  const mergedSteps = [];
  let currentTurn = 0;
  let sawUserInput = false;
  let sawPlannerAfterUserOrSys = false;

  for (const sIdx of sortedStepIndices) {
    const dbStep = dbStepMap.get(sIdx) || null;
    const tr = transcript.byStepIndex.get(sIdx) || null;
    const stepType = tr?.type || normalizeDbStepType(dbStep?.stepType);
    const status = tr?.status && tr.status !== 'UNKNOWN'
      ? tr.status
      : normalizeDbStatus(dbStep?.status);
    const tsMs = dbStep?.timestampMs ?? tr?.tsMs ?? null;
    const durationMs = typeof dbStep?.timings?.durationMs === 'number'
      ? dbStep.timings.durationMs
      : (typeof tr?.genericDurationMs === 'number' ? tr.genericDurationMs : null);

    if (stepType === 'USER_INPUT') {
      sawUserInput = true;
      currentTurn += 1;
      sawPlannerAfterUserOrSys = false;
    } else if (!sawUserInput && stepType === 'SYSTEM_MESSAGE' && sawPlannerAfterUserOrSys) {
      currentTurn += 1;
      sawPlannerAfterUserOrSys = false;
    }
    if (stepType === 'PLANNER_RESPONSE') {
      sawPlannerAfterUserOrSys = true;
    }
    const turnIndex = currentTurn > 0 ? currentTurn : (stepType === 'PLANNER_RESPONSE' || stepType === 'USER_INPUT' ? 1 : 0);
    if (turnIndex > currentTurn) currentTurn = turnIndex;

    const isInheritedStep = forkInfo.isForked && isInheritedStepIndex(sIdx, forkInfo);
    const isForkNotice = Boolean(
      forkInfo.isForked && forkInfo.forkNoticeStepIndex !== null
        ? sIdx === forkInfo.forkNoticeStepIndex
        : (stepType === 'SYSTEM_MESSAGE' && tr?.isForkNotice)
    );

    mergedSteps.push({
      stepIndex: sIdx,
      turnIndex,
      generationIdx: stepToGenIdx.has(sIdx) ? stepToGenIdx.get(sIdx) : null,
      stepType,
      status,
      tsMs,
      durationMs,
      isInherited: isInheritedStep,
      isForkNotice,
      dbStep,
      tr
    });
  }

  // 将工具调用与后续 GENERIC 步骤配对（优先 tool_call_id / call_id / id，缺失回退顺序），抽取文件活动、命令执行与工具摘要
  let activePlannerGenIdx = null;
  for (let i = 0; i < mergedSteps.length; i++) {
    const st = mergedSteps[i];
    if (st.stepType === 'PLANNER_RESPONSE') {
      activePlannerGenIdx = st.generationIdx;
      const tCalls = st.tr?.toolCalls || [];
      const batch = sessionToolBatch(tCalls);
      const paired = [];
      for (let j = i + 1; j < mergedSteps.length && batch.remaining.size; j++) {
        const nxt = mergedSteps[j];
        if (nxt.stepType === 'PLANNER_RESPONSE' || nxt.stepType === 'USER_INPUT') break;
        if (nxt.stepType !== 'GENERIC') continue;
        if (nxt.generationIdx === null && activePlannerGenIdx !== null) {
          nxt.generationIdx = activePlannerGenIdx;
        }
        const entry = foldedToolResult(nxt);
        const call = batch.take(entry);
        if (!call) continue;
        genericLinkedTool.set(nxt.stepIndex, tCalls[call.index].name);
        // 有编号的启动回执保留槽位，终态覆盖启动，但保留曾在后台运行的事实。
        const background = Boolean(nxt.tr?.isBackgroundHint || paired[call.index]?.background);
        paired[call.index] = { step: nxt, entry, background };
      }

      for (let k = 0; k < tCalls.length; k++) {
        const tc = tCalls[k];
        const matchedGeneric = paired[k]?.step;
        const outcome = classifyToolResult(paired[k]?.entry, { command: tc.commandOps.length > 0 });
        recordToolSummary(tc, matchedGeneric, outcome);

        for (const fop of tc.fileOps) {
          recordFileActivity(fop, st.stepIndex, st.tsMs);
        }

        if (tc.commandOps.length > 0) {
          const genTr = matchedGeneric?.tr || null;
          const rawOutputPreview = genTr?.outputPreview || '';
          const exitCode = commandExitCode(resultHeader(rawOutputPreview).body);
          const cmdStatus = { completed: 'ok', failed: 'error', started: 'running' }[outcome] || 'unknown';
          const cmdDuration = typeof matchedGeneric?.durationMs === 'number'
            ? matchedGeneric.durationMs
            : null;
          const isSlow = typeof cmdDuration === 'number' && cmdDuration >= SLOW_COMMAND_MIN_MS;
          const hasOutput = Boolean(genTr?.hasOutput || rawOutputPreview.trim().length > 0);

          for (const cop of tc.commandOps) {
            const isBackground = Boolean(cop.isBackgroundArg || paired[k]?.background);
            const execItem = {
              stepIndex: matchedGeneric ? matchedGeneric.stepIndex : st.stepIndex,
              tsMs: matchedGeneric?.tsMs ?? st.tsMs ?? null,
              program: cop.program,
              command: cop.command,
              cwd: cop.cwd,
              durationMs: cmdDuration,
              exitCode,
              status: cmdStatus,
              // 旧消费端仅支持四态；取消不记作执行错误，也不能算成功。
              ...(outcome === 'cancelled' ? { statusReason: outcome } : {}),
              outputPreview: rawOutputPreview,
              hasOutput,
              isSlow,
              isBackground
            };
            commandExecutions.push(execItem);
            if (matchedGeneric) {
              genericLinkedCmdInfo.set(matchedGeneric.stepIndex, cop.program);
            }
          }
        }

        if (tc.subagentSpawn) {
          stepEvents.push({
            id: `subagent-${st.stepIndex}-${stepEvents.length}`,
            type: 'subagent_spawn',
            label: INSIGHTS_EVENT_LABELS.subagent_spawn,
            tsMs: st.tsMs || now,
            stepIndex: st.stepIndex,
            generationIdx: st.generationIdx,
            turnIndex: st.turnIndex,
            severity: 'info',
            summary: `派生子代理 ${tc.subagentSpawn.target}${tc.subagentSpawn.model ? ` (${tc.subagentSpawn.model})` : ''}`,
            meta: {
              tool: tc.subagentSpawn.tool,
              target: tc.subagentSpawn.target,
              model: tc.subagentSpawn.model || null
            }
          });
        }
      }
    }

    // 技能加载事件
    if (st.tr?.skillLoads?.length > 0) {
      for (const sk of st.tr.skillLoads) {
        stepEvents.push({
          id: `skill-${st.stepIndex}-${sk.skillName}`,
          type: 'skill_load',
          label: INSIGHTS_EVENT_LABELS.skill_load,
          tsMs: st.tsMs || now,
          stepIndex: st.stepIndex,
          generationIdx: st.generationIdx,
          turnIndex: st.turnIndex,
          severity: 'info',
          summary: `加载技能 ${sk.skillName}`,
          meta: {
            skillName: sk.skillName,
            path: sk.path || null
          }
        });
      }
    }

    // 压缩检查点事件
    if (st.tr?.isCompaction || st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY') {
      stepEvents.push({
        id: `compaction-${st.stepIndex}`,
        type: 'compaction',
        label: INSIGHTS_EVENT_LABELS.compaction,
        tsMs: st.tsMs || now,
        stepIndex: st.stepIndex,
        generationIdx: st.generationIdx,
        turnIndex: st.turnIndex,
        severity: 'warn',
        summary: st.tr?.summaryLine || '触发上下文压缩或检查点恢复'
      });
    }

    // 会话分叉起点事件
    if (st.isForkNotice) {
      const parentShort = forkInfo.forkParentConversationId
        ? forkInfo.forkParentConversationId.slice(0, 8)
        : '';
      const inheritedCnt = forkInfo.inheritedCutoffStepIdx >= 0 ? (forkInfo.inheritedCutoffStepIdx + 1) : 0;
      const forkDesc = parentShort
        ? `自会话 ${parentShort} 分叉至此（继承前 ${inheritedCnt} 步前缀，不重复计费）`
        : '会话分叉起点（继承前缀不重复计费）';
      stepEvents.push({
        id: `fork-branch-${st.stepIndex}`,
        type: 'fork_branch',
        label: INSIGHTS_EVENT_LABELS.fork_branch,
        tsMs: st.tsMs || forkInfo.forkCreatedMs || now,
        stepIndex: st.stepIndex,
        generationIdx: st.generationIdx,
        turnIndex: st.turnIndex,
        severity: 'info',
        summary: forkDesc,
        meta: {
          forkParentConversationId: forkInfo.forkParentConversationId || null,
          forkAtStepIndex: forkInfo.inheritedCutoffStepIdx >= 0 ? forkInfo.inheritedCutoffStepIdx : null
        }
      });
    }

    // 会话设置变更事件
    if (st.tr?.isSettingsChange) {
      stepEvents.push({
        id: `settings-${st.stepIndex}`,
        type: 'settings_change',
        label: INSIGHTS_EVENT_LABELS.settings_change,
        tsMs: st.tsMs || now,
        stepIndex: st.stepIndex,
        generationIdx: st.generationIdx,
        turnIndex: st.turnIndex,
        severity: 'info',
        summary: '会话运行设置或模型挡位发生变更'
      });
    }

    // 用户图片附件同时计入 FileActivity
    if (st.tr?.media?.length > 0) {
      for (const m of st.tr.media) {
        recordFileActivity(
          { path: m.path, images: 1, op: 'image', toolName: 'user_attachment', detail: m.name },
          st.stepIndex,
          st.tsMs
        );
      }
    }
  }

  // 乱序 tool_call_id 配对后统一按 stepIndex 升序对齐，与 readSessionHistory('commands') 游标一致
  commandExecutions.sort((a, b) => (a.stepIndex - b.stepIndex) || ((a.tsMs ?? 0) - (b.tsMs ?? 0)));

  const hasExplicitUserInputs = mergedSteps.some((s) => s.stepType === 'USER_INPUT');
  const stepByIdx = new Map(mergedSteps.map((s) => [s.stepIndex, s]));

  // 构造 toolSummary（按估计 Token 降序 -> 次数降序）
  const toolSummary = [...toolSummaryMap.values()]
    .map((t) => ({
      name: t.name,
      source: t.source,
      count: t.count,
      errorCount: t.errorCount,
      estimatedTokens: t.estimatedTokens,
      sampleArgKeys: [...t.argKeysSet].slice(0, 8)
    }))
    .sort((a, b) => (b.estimatedTokens - a.estimatedTokens) || (b.count - a.count) || a.name.localeCompare(b.name));

  // 补全文件活动 previewable 标记
  const fileActivity = [...fileActivityMap.values()].map((item) => ({
    ...item,
    previewable: isPathPreviewCandidate(item.path, {
      conversationId,
      localWorkspacePath: wsInfo.localPath,
      appRootDir,
      bytes: safeStat(item.path)?.size || 0,
      isImage: IMAGE_MIME_BY_EXT.has(extname(item.path).toLowerCase())
    })
  }));
  fileActivity.sort((a, b) => (b.lastStepIndex - a.lastStepIndex) || (b.totalOps - a.totalOps));

  // 汇总命令活动（含慢命令、后台命令与优先关注列表）
  const programMap = new Map();
  let commandErrorCount = 0;
  let commandSlowCount = 0;
  let commandBackgroundCount = 0;
  for (const exec of commandExecutions) {
    if (exec.status === 'error') commandErrorCount += 1;
    if (exec.isSlow) commandSlowCount += 1;
    if (exec.isBackground) commandBackgroundCount += 1;
    let prog = programMap.get(exec.program);
    if (!prog) {
      prog = {
        program: exec.program,
        count: 0,
        errorCount: 0,
        totalDurationMs: 0
      };
      programMap.set(exec.program, prog);
    }
    prog.count += 1;
    if (exec.status === 'error') prog.errorCount += 1;
    if (typeof exec.durationMs === 'number') {
      prog.totalDurationMs += exec.durationMs;
    }
  }
  const programs = [...programMap.values()]
    .map((p) => ({ ...p, totalDurationMs: Math.round(p.totalDurationMs) }))
    .sort((a, b) => (b.count - a.count) || (b.totalDurationMs - a.totalDurationMs));

  const commandAttention = commandExecutions
    .filter((e) => e.status === 'error' || e.isSlow)
    .slice()
    .sort((a, b) => {
      const rankA = (a.status === 'error' ? 2 : 0) + (a.isSlow ? 1 : 0);
      const rankB = (b.status === 'error' ? 2 : 0) + (b.isSlow ? 1 : 0);
      if (rankB !== rankA) return rankB - rankA;
      const durDiff = (b.durationMs ?? 0) - (a.durationMs ?? 0);
      if (durDiff !== 0) return durDiff;
      return b.stepIndex - a.stepIndex;
    })
    .slice(0, MAX_ATTENTION_COMMANDS);

  // 计算会话时间锚点与 Idle Carve / 执行时间带（剥离 >= 120s 人工等待）
  const firstStepTs = mergedSteps.find((s) => s.tsMs !== null)?.tsMs ?? null;
  const lastStepTs = [...mergedSteps].reverse().find((s) => s.tsMs !== null)?.tsMs ?? null;
  const dbWatermarkTs = statSqliteWatermark(dbPath)?.mtimeMs || null;
  const sessionAnchorTsMs = lastStepTs || summary?.lastModifiedMs || firstStepTs || dbWatermarkTs || now;

  const localPrefix = safeFindHistoricalLocalPrefix(sessionAnchorTsMs, {
    dataDir,
    appDataDir,
    localWorkspacePath: wsInfo.localPath
  });

  // 预先为每个 generation 建立时长映射，用于时间带与每步耗时估算
  const genDurationByPrimaryStep = new Map();
  for (const gen of generations) {
    const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
    const plannerStep = stepIndices.find((sIdx) => stepByIdx.get(sIdx)?.stepType === 'PLANNER_RESPONSE');
    const primaryStepIdx = plannerStep !== undefined
      ? plannerStep
      : (stepIndices.length > 0 ? Math.min(...stepIndices) : null);
    if (primaryStepIdx === null) continue;
    const hasGenTiming = typeof gen.ttftMs === 'number' || typeof gen.streamingMs === 'number';
    const dur = hasGenTiming
      ? (typeof gen.ttftMs === 'number' ? gen.ttftMs : 0) + (typeof gen.streamingMs === 'number' ? gen.streamingMs : 0)
      : (typeof stepByIdx.get(primaryStepIdx)?.durationMs === 'number' ? stepByIdx.get(primaryStepIdx).durationMs : 0);
    if (dur > 0) genDurationByPrimaryStep.set(primaryStepIdx, dur);
  }

  const rawTimingSpans = [];
  const genIdleWaitByStepIdx = new Map();
  let idleWaitMs = 0;
  let pendingIdleBeforeGen = 0;
  let cursorEndMs = null;

  for (const st of mergedSteps) {
    let startMs = null;
    let endMs = null;
    const timings = st.dbStep?.timings;
    if (typeof timings?.startMs === 'number' && typeof timings?.endMs === 'number' && timings.endMs >= timings.startMs) {
      startMs = timings.startMs;
      endMs = timings.endMs;
    } else if (typeof st.tsMs === 'number' && st.tsMs > 0) {
      const fallbackDur = typeof st.durationMs === 'number' && st.durationMs > 0
        ? st.durationMs
        : (genDurationByPrimaryStep.get(st.stepIndex) || 0);
      endMs = st.tsMs;
      startMs = Math.max(0, st.tsMs - fallbackDur);
    }
    if (startMs === null || endMs === null) continue;

    if (cursorEndMs !== null && startMs - cursorEndMs >= IDLE_GAP_MIN_MS) {
      const gap = startMs - cursorEndMs;
      idleWaitMs += gap;
      pendingIdleBeforeGen += gap;
      rawTimingSpans.push({
        kind: 'idle',
        startMs: cursorEndMs,
        endMs: startMs,
        stepIndex: st.stepIndex,
        label: '人工等待'
      });
    }

    const spanDur = endMs - startMs;
    if (st.stepType === 'USER_INPUT' && spanDur >= IDLE_GAP_MIN_MS) {
      idleWaitMs += spanDur;
      pendingIdleBeforeGen += spanDur;
      rawTimingSpans.push({
        kind: 'idle',
        startMs,
        endMs,
        stepIndex: st.stepIndex,
        label: '用户输入等待'
      });
    } else if (st.stepType === 'PLANNER_RESPONSE') {
      rawTimingSpans.push({
        kind: 'model',
        startMs,
        endMs,
        stepIndex: st.stepIndex,
        label: formatModelLabel(st.tr?.model) || '模型生成'
      });
      if (pendingIdleBeforeGen > 0) {
        genIdleWaitByStepIdx.set(st.stepIndex, pendingIdleBeforeGen);
        pendingIdleBeforeGen = 0;
      }
    } else if (st.stepType === 'GENERIC') {
      rawTimingSpans.push({
        kind: 'tool',
        startMs,
        endMs,
        stepIndex: st.stepIndex,
        label: genericLinkedTool.get(st.stepIndex) || '工具执行'
      });
    }

    cursorEndMs = cursorEndMs === null ? endMs : Math.max(cursorEndMs, endMs);
  }

  const timingSpans = mergeAndCapTimingSpans(rawTimingSpans, MAX_TIMING_SPANS);

  // 统计模型切换、掉缓存归因、历史日期定价与生成时间线步点
  const genTimelinePoints = [];
  const genEvents = [];
  const modelsSeen = new Map();
  let prevAnyModelKey = '';
  let prevAnyModelLabel = '';
  let prevAnyTsMs = null;
  let prevStepCursorIdx = 0;
  let prevGenTotalCtx = 0;
  let prevGenTurnIdx = 0;

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalThinking = 0;
  let totalAnswer = 0;
  let costInputUsd = 0;
  let costCacheUsd = 0;
  let costOutputUsd = 0;
  let costTotalUsd = 0;
  let unpricedCalls = 0;
  const unpricedModelsSet = new Set();
  let unexpectedDrops = 0;
  let unexpectedWasteUsd = 0;
  let inheritedCostUsd = 0;
  let inheritedGenerationsCount = 0;
  let postForkGenPos = 0;

  let modelDurationMs = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let streamingSum = 0;
  let streamingCount = 0;
  let tpsTokensSum = 0;
  let tpsMsSum = 0;

  const runningCat = {
    user: 0,
    system: 0,
    skills: 0,
    thinking: 0,
    answer: 0,
    tools: 0,
    media: 0
  };

  for (let gPos = 0; gPos < generations.length; gPos++) {
    const gen = generations[gPos];
    const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
    const endStepIdx = stepIndices.length > 0 ? Math.max(...stepIndices) : null;
    const plannerStepFromGen = stepIndices.find((sIdx) => stepByIdx.get(sIdx)?.stepType === 'PLANNER_RESPONSE');
    const primaryStepIdx = plannerStepFromGen !== undefined
      ? plannerStepFromGen
      : (stepIndices.length > 0 ? Math.min(...stepIndices) : null);

    let genTsMs = null;
    for (const sIdx of stepIndices) {
      const st = stepByIdx.get(sIdx);
      if (st?.tsMs) genTsMs = Math.max(genTsMs || 0, st.tsMs);
    }
    if (!genTsMs && primaryStepIdx !== null) {
      genTsMs = stepByIdx.get(primaryStepIdx)?.tsMs ?? null;
    }
    if (!genTsMs) {
      genTsMs = prevAnyTsMs || dbWatermarkTs || now;
    }

    const modelKey = gen.normalizedModel || normalizeModelId(gen.modelName) || String(gen.modelName || 'unknown').toLowerCase();
    const modelLabel = formatModelLabel(gen.modelName || modelKey) || gen.modelName || modelKey || '未知模型';

    let genTurnIndex = 1;
    if (primaryStepIdx !== null && stepByIdx.has(primaryStepIdx)) {
      const mappedTurn = stepByIdx.get(primaryStepIdx).turnIndex;
      if (mappedTurn > 0) {
        genTurnIndex = mappedTurn;
      } else if (!hasExplicitUserInputs && !hasTranscript) {
        genTurnIndex = gPos + 1;
      } else {
        genTurnIndex = Math.max(1, prevGenTurnIdx || 1);
      }
    } else if (!hasExplicitUserInputs && !hasTranscript) {
      genTurnIndex = gPos + 1;
    } else {
      genTurnIndex = Math.max(1, prevGenTurnIdx || 1);
    }
    prevGenTurnIdx = genTurnIndex;

    const isInheritedGen = forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs: genTsMs });
    const isPostForkFirstGen = Boolean(forkInfo.isForked && !isInheritedGen && postForkGenPos === 0);

    const genDateKey = formatLocalDateKey(genTsMs);
    const genCost = estimateUsageCostUsd({
      inputTokens: gen.inputTokens,
      cacheReadTokens: gen.cacheReadTokens,
      outputTokens: gen.outputTokens,
      model: gen.modelName || modelKey,
      date: genDateKey,
      strictUnpriced: true
    });

    if (isInheritedGen) {
      inheritedCostUsd += genCost.totalUsd;
      inheritedGenerationsCount += 1;
    } else {
      postForkGenPos += 1;
      totalUncachedInput += toSafeNonNegInt(gen.inputTokens);
      totalCacheRead += toSafeNonNegInt(gen.cacheReadTokens);
      totalOutput += toSafeNonNegInt(gen.outputTokens);
      totalThinking += toSafeNonNegInt(gen.thinkingTokens);
      totalAnswer += toSafeNonNegInt(gen.answerTokens);

      let isUnpriced = Boolean(genCost?.unpriced);
      if (!isUnpriced && typeof modelsMod.resolveModelPricingInfo === 'function') {
        const rawModelStr = String(gen.modelName || modelKey || '').trim();
        if (rawModelStr) {
          try {
            isUnpriced = !modelsMod.resolveModelPricingInfo(rawModelStr, { date: genDateKey }).known;
          } catch {
            // Fail-Open
          }
        }
      }
      if (isUnpriced) {
        unpricedCalls += 1;
        const labelOrKey = String(gen.modelName || modelKey || 'unknown').trim();
        if (labelOrKey) unpricedModelsSet.add(labelOrKey);
      }

      costInputUsd += genCost.inputUsd;
      costCacheUsd += genCost.cacheUsd;
      costOutputUsd += genCost.outputUsd;
      costTotalUsd += genCost.totalUsd;

      if (typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs)) {
        ttftSum += gen.ttftMs;
        ttftCount += 1;
      }
      if (typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs)) {
        streamingSum += gen.streamingMs;
        streamingCount += 1;
      }
    }

    let genDurationMs = null;
    if (typeof gen.ttftMs === 'number' || typeof gen.streamingMs === 'number') {
      genDurationMs = Math.round(
        (typeof gen.ttftMs === 'number' ? gen.ttftMs : 0) +
        (typeof gen.streamingMs === 'number' ? gen.streamingMs : 0)
      );
      if (!isInheritedGen) {
        modelDurationMs += genDurationMs;
      }
    } else if (primaryStepIdx !== null) {
      const pStep = stepByIdx.get(primaryStepIdx);
      if (typeof pStep?.durationMs === 'number') {
        genDurationMs = Math.round(pStep.durationMs);
        if (!isInheritedGen) {
          modelDurationMs += pStep.durationMs;
        }
      }
    }

    // 计算单步 TPS（过滤 > 1000 异常峰值）
    const speedMs = (typeof gen.streamingMs === 'number' && gen.streamingMs > 0)
      ? gen.streamingMs
      : (typeof genDurationMs === 'number' && genDurationMs > 0 ? genDurationMs : 0);
    const outTokForTps = toSafeNonNegInt(gen.outputTokens) ||
      (toSafeNonNegInt(gen.thinkingTokens) + toSafeNonNegInt(gen.answerTokens));
    const stepTps = speedMs > 0 && outTokForTps > 0
      ? plausibleTpsOf(outTokForTps / (speedMs / 1000))
      : null;
    if (!isInheritedGen && stepTps !== null) {
      tpsTokensSum += outTokForTps;
      tpsMsSum += speedMs;
    }

    // 检测模型切换事件
    if (prevAnyModelKey && modelKey && modelKey !== prevAnyModelKey) {
      genEvents.push({
        id: `model-switch-${gen.idx}`,
        type: 'model_switch',
        label: INSIGHTS_EVENT_LABELS.model_switch,
        tsMs: genTsMs,
        stepIndex: primaryStepIdx,
        generationIdx: gen.idx,
        turnIndex: genTurnIndex,
        severity: 'info',
        summary: `切换模型：${prevAnyModelLabel} -> ${modelLabel}`,
        meta: {
          fromModel: prevAnyModelKey,
          toModel: modelKey
        }
      });
    }

    // 计算与上一次请求之间新并入上下文的各类别增量（区间 [prevStepCursorIdx, primaryStepIdx)）
    const spanLimitIdx = primaryStepIdx !== null ? primaryStepIdx : Number.MAX_SAFE_INTEGER;
    const deltaCat = {
      user: 0,
      system: 0,
      skills: 0,
      thinking: 0,
      answer: 0,
      tools: 0,
      media: 0
    };
    const spanSignals = {
      serverRestart: false,
      compaction: false,
      settingsChange: false,
      hasNewImage: false
    };
    let spanUserSummary = '';
    let spanPlannerTools = [];
    let spanPlannerPreview = '';

    if (primaryStepIdx !== null && stepByIdx.has(primaryStepIdx)) {
      const plannerTr = stepByIdx.get(primaryStepIdx).tr;
      if (plannerTr) {
        spanPlannerTools = plannerTr.toolCalls.map((tc) => tc.name).filter(Boolean);
        spanPlannerPreview = plannerTr.summaryLine;
      }
    }

    for (const st of mergedSteps) {
      if (st.stepIndex < prevStepCursorIdx || st.stepIndex >= spanLimitIdx) continue;
      const tr = st.tr;
      if (!tr) continue;
      if (tr.isServerRestart) spanSignals.serverRestart = true;
      if (tr.isCompaction) spanSignals.compaction = true;
      if (tr.isSettingsChange) spanSignals.settingsChange = true;
      if (st.stepType !== 'PLANNER_RESPONSE' && tr.media.length > 0) spanSignals.hasNewImage = true;
      if (st.stepType === 'USER_INPUT' && !spanUserSummary && tr.summaryLine) {
        spanUserSummary = tr.summaryLine;
      }
      accumulateStepCategories(runningCat, st, deltaCat);
    }

    if (primaryStepIdx !== null) {
      prevStepCursorIdx = Math.max(prevStepCursorIdx, primaryStepIdx);
    }

    const totalCtxTokens = gen.providerInputTokens !== null
      ? gen.providerInputTokens
      : (gen.contextUsedTokens || (gen.inputTokens + gen.cacheReadTokens));
    const deltaCtxTokens = gPos === 0 ? totalCtxTokens : (totalCtxTokens - prevGenTotalCtx);
    prevGenTotalCtx = totalCtxTokens;

    // 掉缓存检测与统一口径归因（仅非继承增量调用且仅 upstream_eviction 计入异常）
    const isConversationFirstCall = !forkInfo.isForked && gPos === 0 && modelsSeen.size === 0;
    const prevModelState = modelsSeen.get(modelKey) || null;
    const hitRatePct = totalCtxTokens > 0
      ? Number(Math.min(100, Math.max(0, (gen.cacheReadTokens / totalCtxTokens) * 100)).toFixed(1))
      : null;

    if (!isInheritedGen && !isConversationFirstCall && totalCtxTokens >= DEFAULT_MIN_DROP_CTX_TOKENS) {
      const isFullDrop = gen.cacheReadTokens === 0;
      const isSharpDrop = Boolean(
        prevModelState &&
        prevModelState.lastCtxTokens >= DEFAULT_MIN_DROP_CTX_TOKENS &&
        gen.cacheReadTokens < prevModelState.lastCtxTokens * 0.7 &&
        (gen.cacheReadTokens / totalCtxTokens) < 0.25
      );

      if (isFullDrop || isSharpDrop) {
        if (isPostForkFirstGen) {
          const attr = safeClassifyCacheDrop({
            prevGen: prevModelState?.lastGen || null,
            currGen: gen,
            prevTsMs: prevModelState?.lastRequestMs || prevAnyTsMs,
            currTsMs: genTsMs,
            transcriptSignals: { forkColdStart: true },
            minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS
          });
          genEvents.push({
            id: `cache-drop-${gen.idx}`,
            type: 'cache_drop',
            label: INSIGHTS_EVENT_LABELS.cache_drop,
            tsMs: genTsMs,
            stepIndex: primaryStepIdx,
            generationIdx: gen.idx,
            turnIndex: genTurnIndex,
            severity: 'info',
            summary: attr.detail || `${modelLabel} ${attr.label}`,
            cause: attr.cause,
            attribution: attr
          });
        } else if (!prevModelState) {
          const attr = safeClassifyCacheDrop({
            prevGen: null,
            currGen: gen,
            prevTsMs: prevAnyTsMs,
            currTsMs: genTsMs,
            minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS
          });
          genEvents.push({
            id: `cache-drop-${gen.idx}`,
            type: 'cache_drop',
            label: INSIGHTS_EVENT_LABELS.cache_drop,
            tsMs: genTsMs,
            stepIndex: primaryStepIdx,
            generationIdx: gen.idx,
            turnIndex: genTurnIndex,
            severity: 'info',
            summary: attr.detail || `${modelLabel} ${attr.label}`,
            cause: attr.cause,
            attribution: attr
          });
        } else {
          const idleMinutes = prevModelState.lastRequestMs
            ? Math.max(0, (genTsMs - prevModelState.lastRequestMs) / 60000)
            : Infinity;
          const modelSpanSignals = prevModelState.lastStepIdx !== null && prevModelState.lastStepIdx !== prevStepCursorIdx
            ? collectSignalsBetweenSteps(mergedSteps, prevModelState.lastStepIdx, endStepIdx ?? primaryStepIdx)
            : spanSignals;
          const prefixChanges = safeFindPrefixChanges(
            prevModelState.lastRequestMs || genTsMs - 60000,
            genTsMs,
            { dataDir, workspaceRoot: wsInfo.localPath || summary?.workspaceUris?.[0] || '' }
          );
          const attr = safeClassifyCacheDrop({
            prevGen: prevModelState.lastGen,
            currGen: gen,
            prevTsMs: prevModelState.lastRequestMs,
            currTsMs: genTsMs,
            idleMinutes,
            transcriptSignals: modelSpanSignals,
            prefixChanges,
            minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS,
            unexpectedDropMaxIdleMinutes: DEFAULT_UNEXPECTED_DROP_IDLE_MIN
          });
          const isExpected = isExpectedCacheDropCause(attr.cause);
          if (!isExpected) {
            unexpectedDrops += 1;
            unexpectedWasteUsd = Number((unexpectedWasteUsd + (Number(attr.estimatedWasteUsd) || 0)).toFixed(4));
          }
          genEvents.push({
            id: `cache-drop-${gen.idx}`,
            type: 'cache_drop',
            label: INSIGHTS_EVENT_LABELS.cache_drop,
            tsMs: genTsMs,
            stepIndex: primaryStepIdx,
            generationIdx: gen.idx,
            turnIndex: genTurnIndex,
            severity: isExpected ? 'warn' : 'danger',
            summary: attr.detail || `${attr.label}（命中率 ${hitRatePct ?? 0}%）`,
            cause: attr.cause,
            attribution: attr
          });
        }
      }
    }

    const { byCategory } = normalizeCategorySnapshot(runningCat, totalCtxTokens, localPrefix.totalTokens);

    const userSummaryText = spanUserSummary || (gPos === 0 ? '系统初始化或首轮上下文' : '继续工具执行与推理');
    const responseSummaryText = spanPlannerTools.length > 0
      ? `工具 ${spanPlannerTools.slice(0, 3).join(', ')}`
      : (spanPlannerPreview || `输出 ${formatCompactCount(gen.outputTokens, numberFormat)} tok`);
    const summaryLines = [
      `User: ${truncateInlineText(userSummaryText, SUMMARY_LINE_LIMIT)}`,
      `In: ${formatCompactCount(totalCtxTokens, numberFormat)} (cache ${hitRatePct ?? 0}%, ${deltaCtxTokens >= 0 ? '+' : ''}${formatCompactCount(deltaCtxTokens, numberFormat)})`,
      `Response: ${truncateInlineText(responseSummaryText, SUMMARY_LINE_LIMIT)}`
    ];

    const stepIdleWaitMs = primaryStepIdx !== null
      ? Math.round(genIdleWaitByStepIdx.get(primaryStepIdx) || 0)
      : 0;

    genTimelinePoints.push({
      index: gPos,
      turnIndex: genTurnIndex,
      generationIdx: gen.idx,
      stepIndex: primaryStepIdx,
      stepIndices: [...stepIndices],
      tsMs: genTsMs,
      model: modelKey,
      modelLabel,
      totalCtxTokens,
      deltaCtxTokens,
      inputTokens: toSafeNonNegInt(gen.inputTokens),
      cacheReadTokens: toSafeNonNegInt(gen.cacheReadTokens),
      outputTokens: toSafeNonNegInt(gen.outputTokens),
      thinkingTokens: toSafeNonNegInt(gen.thinkingTokens),
      answerTokens: toSafeNonNegInt(gen.answerTokens),
      cacheHitRatePct: hitRatePct,
      estimatedCostUsd: genCost.totalUsd,
      ttftMs: typeof gen.ttftMs === 'number' ? gen.ttftMs : null,
      streamingMs: typeof gen.streamingMs === 'number' ? gen.streamingMs : null,
      durationMs: genDurationMs,
      tps: stepTps,
      idleWaitMs: stepIdleWaitMs,
      retries: toSafeNonNegInt(gen.retries),
      byCategory,
      deltaByCategory: deltaCat,
      summaryLines,
      events: [],
      milestones: [],
      isInherited: isInheritedGen
    });

    prevAnyModelKey = modelKey;
    prevAnyModelLabel = modelLabel;
    prevAnyTsMs = genTsMs;
    if (!isInheritedGen) {
      modelsSeen.set(modelKey, {
        lastGen: gen,
        lastRequestMs: genTsMs,
        lastCtxTokens: totalCtxTokens,
        lastStepIdx: endStepIdx ?? primaryStepIdx
      });
    }
  }

  for (const st of mergedSteps) {
    if (st.stepIndex < prevStepCursorIdx) continue;
    accumulateStepCategories(runningCat, st, null);
  }

  // 生成独立的 prefix_change 事件项，恢复前端 prefix_change 筛选器
  const firstGenTs = genTimelinePoints[0]?.tsMs ?? null;
  const lastGenTs = genTimelinePoints.length > 0 ? genTimelinePoints[genTimelinePoints.length - 1].tsMs : null;
  const sessionStartMs = (firstStepTs !== null && firstGenTs !== null)
    ? Math.min(firstStepTs, firstGenTs)
    : (firstStepTs ?? firstGenTs ?? summary?.lastModifiedMs ?? dbWatermarkTs ?? null);
  const sessionEndMs = Math.max(lastStepTs || 0, lastGenTs || 0, summary?.lastModifiedMs || 0, sessionStartMs || 0) || null;

  const prefixChangeEvents = [];
  if (sessionStartMs && sessionEndMs) {
    const sessionPrefixChanges = safeFindPrefixChanges(sessionStartMs, sessionEndMs, {
      dataDir,
      workspaceRoot: wsInfo.localPath || summary?.workspaceUris?.[0] || ''
    });
    if (sessionPrefixChanges.length > 0) {
      const groupedByTs = new Map();
      for (const ch of sessionPrefixChanges) {
        const key = Number(ch.detectedAtMs) || sessionStartMs;
        if (!groupedByTs.has(key)) groupedByTs.set(key, []);
        groupedByTs.get(key).push(ch);
      }
      let batchIdx = 0;
      for (const [batchTsMs, batchFiles] of groupedByTs.entries()) {
        const totalDeltaTokens = batchFiles.reduce((acc, f) => acc + (Number(f.deltaTokens) || 0), 0);
        const shownNames = [...new Set(batchFiles.map((f) => f.displayPath).filter(Boolean))];
        const kinds = [...new Set(batchFiles.map((f) => f.kind).filter(Boolean))];
        const targetGen = genTimelinePoints.find((pt) => pt.tsMs >= batchTsMs - 5000) ||
          genTimelinePoints[genTimelinePoints.length - 1] || null;
        const targetStep = mergedSteps.find((s) => s.tsMs !== null && s.tsMs >= batchTsMs - 5000) ||
          mergedSteps[mergedSteps.length - 1] || null;
        const deltaStr = totalDeltaTokens >= 0 ? `+${totalDeltaTokens}` : `${totalDeltaTokens}`;
        const extraSuffix = shownNames.length > 3 ? ` 等 ${shownNames.length} 项` : '';
        prefixChangeEvents.push({
          id: `prefix-change-${batchIdx++}-${batchTsMs}`,
          type: 'prefix_change',
          label: INSIGHTS_EVENT_LABELS.prefix_change,
          tsMs: batchTsMs,
          stepIndex: targetGen?.stepIndex ?? targetStep?.stepIndex ?? null,
          generationIdx: targetGen ? targetGen.generationIdx : null,
          turnIndex: targetGen?.turnIndex ?? targetStep?.turnIndex ?? null,
          severity: 'warn',
          summary: `前缀配置变更：${shownNames.slice(0, 3).join('、')}${extraSuffix}（${deltaStr} tok）`,
          changedFiles: batchFiles,
          deltaTokens: totalDeltaTokens,
          meta: {
            deltaTokens: totalDeltaTokens,
            changedCount: batchFiles.length,
            files: shownNames.join(', '),
            kinds: kinds.join(',')
          }
        });
      }
    }
  }

  // 合并所有事件并按 (stepIndex, tsMs) 排序，与 readSessionHistory('events') 保持严格一致
  const allEvents = [...genEvents, ...stepEvents, ...prefixChangeEvents].sort((a, b) => (
    ((typeof a.stepIndex === 'number' ? a.stepIndex : -1) - (typeof b.stepIndex === 'number' ? b.stepIndex : -1)) ||
    ((a.tsMs ?? 0) - (b.tsMs ?? 0))
  ));

  const eventsByGenIdx = new Map();
  const unattachedEvents = [];
  for (const ev of allEvents) {
    let targetGen = ev.generationIdx;
    if (targetGen === null && ev.stepIndex !== null && stepToGenIdx.has(ev.stepIndex)) {
      targetGen = stepToGenIdx.get(ev.stepIndex);
    }
    if (targetGen === null && ev.stepIndex !== null && genTimelinePoints.length > 0) {
      const nextPt = genTimelinePoints.find((pt) => pt.stepIndex !== null && pt.stepIndex >= ev.stepIndex);
      targetGen = nextPt
        ? nextPt.generationIdx
        : genTimelinePoints[genTimelinePoints.length - 1].generationIdx;
    }
    if (targetGen !== null) {
      if (!eventsByGenIdx.has(targetGen)) eventsByGenIdx.set(targetGen, []);
      eventsByGenIdx.get(targetGen).push(ev);
    } else {
      unattachedEvents.push(ev);
    }
  }
  for (const pt of genTimelinePoints) {
    pt.events = eventsByGenIdx.get(pt.generationIdx) || [];
  }

  let timeline;
  if (safeGranularity === 'step') {
    timeline = genTimelinePoints.map((pt) => ({ ...pt }));
    if (unattachedEvents.length > 0 && timeline.length > 0) {
      timeline[0].events = [...unattachedEvents, ...timeline[0].events];
    }
    attachTimelineMilestones(timeline, numberFormat);
  } else {
    timeline = buildTurnTimelinePoints(genTimelinePoints, unattachedEvents, numberFormat);
  }

  // 构造 ContextBrowserStepSummary 列表
  const stepsSummary = mergedSteps.map((st) => {
    const tr = st.tr;
    const toolNames = st.stepType === 'PLANNER_RESPONSE'
      ? (tr?.toolCalls || []).map((tc) => tc.name).filter(Boolean)
      : (genericLinkedTool.has(st.stepIndex) ? [genericLinkedTool.get(st.stepIndex)] : []);
    const mediaCount = tr?.media?.length || 0;
    const hasMedia = mediaCount > 0;
    const skillLoads = tr?.skillLoads || [];
    const gen = st.generationIdx !== null ? generations.find((g) => g.idx === st.generationIdx) : null;

    const thinkingTok = st.stepType === 'PLANNER_RESPONSE'
      ? (gen?.thinkingTokens || tr?.thinkingEstTokens || 0)
      : 0;
    const answerTok = st.stepType === 'PLANNER_RESPONSE'
      ? (gen?.answerTokens || tr?.contentEstTokens || 0)
      : 0;
    const estTokens = tr
      ? (tr.contentEstTokens + tr.thinkingEstTokens + tr.toolCallsEstTokens + sumMediaTokens(tr.media))
      : (st.stepType === 'PLANNER_RESPONSE' && gen ? toSafeNonNegInt(gen.outputTokens) : 0);

    const category = mapStepCategory(st.stepType, {
      hasMedia,
      hasText: Boolean(tr?.hasText),
      hasSkillLoad: skillLoads.length > 0,
      thinkingTokens: thinkingTok,
      answerTokens: answerTok,
      hasToolCalls: toolNames.length > 0
    });

    const title = buildStepTitle(st.stepType, toolNames, hasMedia, skillLoads, {
      isForkNotice: st.isForkNotice
    });
    const forkFallbackPreview = st.isForkNotice
      ? `会话分叉起点（继承自父会话前 ${forkInfo.inheritedCutoffStepIdx >= 0 ? (forkInfo.inheritedCutoffStepIdx + 1) : 0} 步，不重复计费）`
      : title;
    const preview = tr?.preview || (
      genericLinkedCmdInfo.has(st.stepIndex)
        ? `命令：${genericLinkedCmdInfo.get(st.stepIndex)}`
        : forkFallbackPreview
    );
    const isCheckpointStep = st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY';
    const deltaTokens = isCheckpointStep ? -Math.max(0, estTokens) : estTokens;

    const item = {
      stepIndex: st.stepIndex,
      turnIndex: st.turnIndex,
      generationIdx: st.generationIdx,
      stepType: st.stepType,
      category,
      status: st.status,
      tsMs: st.tsMs,
      durationMs: st.durationMs,
      role: mapStepRole(st.stepType),
      title,
      preview,
      estimatedTokens: estTokens,
      deltaTokens,
      thinkingTokens: thinkingTok,
      answerTokens: answerTok,
      hasMedia,
      mediaCount,
      hasError: Boolean(st.dbStep?.hasError || tr?.hasError || st.status === 'ERROR'),
      hasTruncatedContent: Boolean(tr?.hasTruncatedContent),
      hasFullDetail: Boolean(tr && (!tr.hasTruncatedContent || hasFullTranscript)),
      isInherited: Boolean(st.isInherited),
      isForkNotice: Boolean(st.isForkNotice)
    };
    if (toolNames.length > 0) {
      item.toolName = toolNames[0];
      item.toolNames = toolNames;
    }
    return item;
  });

  // 汇总耗时与活跃时长（剥离 >= 120s 人工等待；分叉会话排除继承步骤耗时）
  let toolDurationMs = 0;
  let totalStepDurationMs = 0;
  let activeStepDurationMs = 0;
  let inheritedStepsCount = 0;
  for (const st of mergedSteps) {
    if (st.isInherited) {
      inheritedStepsCount += 1;
      continue;
    }
    if (typeof st.durationMs === 'number' && Number.isFinite(st.durationMs)) {
      const isUserWait = st.stepType === 'USER_INPUT' && st.durationMs >= IDLE_GAP_MIN_MS;
      if (!isUserWait) {
        activeStepDurationMs += st.durationMs;
      }
      totalStepDurationMs += st.durationMs;
      if (st.stepType === 'GENERIC') {
        toolDurationMs += st.durationMs;
      }
    }
  }
  const totalDurationMs = Math.round(Math.max(totalStepDurationMs, modelDurationMs + toolDurationMs));
  const activeSpanMs = rawTimingSpans
    .filter((s) => s && s.kind !== 'idle' && typeof s.startMs === 'number' && typeof s.endMs === 'number' && s.endMs >= s.startMs)
    .reduce((acc, s) => acc + Math.max(0, s.endMs - s.startMs), 0);
  const activeDurationMs = Math.round(Math.max(activeStepDurationMs, modelDurationMs + toolDurationMs, activeSpanMs));

  const firstTs = firstStepTs ?? firstGenTs;
  const lastActiveMs = Math.max(lastStepTs || 0, lastGenTs || 0, summary?.lastModifiedMs || 0) || null;

  const latestGen = [...generations].reverse().find((g) => (g.providerInputTokens ?? 0) > 0 || (g.contextUsedTokens ?? 0) > 0) ||
    generations[generations.length - 1] || null;
  const latestModel = latestGen?.normalizedModel || normalizeModelId(latestGen?.modelName || '') || latestGen?.modelName || '';
  const latestModelLabel = formatModelLabel(latestGen?.modelName || latestModel) || latestGen?.modelName || latestModel || '';

  const meta = {
    conversationId,
    title: summary?.title || mergedSteps.find((s) => s.stepType === 'USER_INPUT')?.tr?.summaryLine || conversationId,
    workspaceName: wsInfo.name,
    workspacePath: wsInfo.path,
    workspaceUris: summary?.workspaceUris || [],
    model: latestModel,
    modelLabel: latestModelLabel,
    status: summary?.status || (mergedSteps[mergedSteps.length - 1]?.status || 'IDLE'),
    isRunning: Boolean(summary?.isRunning),
    isChild: Boolean(summary && (summary.parentConversationId || summary.agentName)),
    agentName: summary?.agentName || '',
    parentConversationId: summary?.parentConversationId || '',
    createdAtMs: firstTs,
    lastActiveMs,
    childCount,
    isForked: Boolean(forkInfo.isForked || summary?.isForked),
    forkParentConversationId: forkInfo.forkParentConversationId || summary?.forkParentConversationId || '',
    forkAtStepIndex: forkInfo.inheritedCutoffStepIdx >= 0 ? forkInfo.inheritedCutoffStepIdx : null,
    forkNoticeStepIndex: forkInfo.forkNoticeStepIndex
  };

  const totalInputTokens = totalUncachedInput + totalCacheRead;
  const turnsFromSteps = mergedSteps.reduce((maxT, s) => Math.max(maxT, s.turnIndex), 0);
  const turnsCount = Math.max(
    turnsFromSteps,
    (!hasExplicitUserInputs && !hasTranscript) ? generations.length : (generations.length > 0 || mergedSteps.length > 0 ? 1 : 0)
  );
  const avgTps = tpsMsSum > 0 ? plausibleTpsOf(tpsTokensSum / (tpsMsSum / 1000)) : null;
  const unpricedModels = [...unpricedModelsSet];
  const pricingNote = unpricedCalls > 0
    ? `存在 ${unpricedCalls} 次调用使用未定价模型（${unpricedModels.join(', ')}），未按默认单价兜底估算`
    : '';

  const stats = {
    turnsCount,
    generationsCount: Math.max(0, generations.length - inheritedGenerationsCount),
    stepsCount: mergedSteps.length || summary?.stepCount || 0,
    estimatedCostUsd: Number(costTotalUsd.toFixed(6)),
    costBreakdown: {
      inputUsd: Number(costInputUsd.toFixed(6)),
      cacheUsd: Number(costCacheUsd.toFixed(6)),
      outputUsd: Number(costOutputUsd.toFixed(6)),
      totalUsd: Number(costTotalUsd.toFixed(6))
    },
    inheritedCostUsd: Number(inheritedCostUsd.toFixed(6)),
    inheritedGenerationsCount,
    inheritedStepsCount,
    totalInputTokens,
    uncachedInputTokens: totalUncachedInput,
    cacheReadTokens: totalCacheRead,
    outputTokens: totalOutput,
    thinkingTokens: totalThinking,
    answerTokens: totalAnswer,
    cacheHitRatePct: totalInputTokens > 0
      ? Number(Math.min(100, Math.max(0, (totalCacheRead / totalInputTokens) * 100)).toFixed(1))
      : null,
    unexpectedDrops,
    unexpectedWasteUsd,
    totalDurationMs,
    modelDurationMs: Math.round(modelDurationMs),
    toolDurationMs: Math.round(toolDurationMs),
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    avgStreamingMs: streamingCount > 0 ? Math.round(streamingSum / streamingCount) : null,
    avgTps,
    idleWaitMs: Math.round(idleWaitMs),
    activeDurationMs,
    unpricedCalls,
    unpricedModels,
    pricingNote,
    timingSpans,
    toolSummary
  };

  let contextMaxTokens = 0;
  for (let i = generations.length - 1; i >= 0; i--) {
    if (generations[i].contextMaxTokens > 0) {
      contextMaxTokens = generations[i].contextMaxTokens;
      break;
    }
  }
  const authoritativeRaw = latestGen
    ? (latestGen.providerInputTokens !== null && latestGen.providerInputTokens > 0
        ? latestGen.providerInputTokens
        : toSafeNonNegInt(latestGen.contextUsedTokens))
    : 0;

  const rawHistorySum = Object.values(runningCat).reduce((a, b) => a + b, 0);
  const authoritativeUsedTokens = authoritativeRaw > 0 ? authoritativeRaw : rawHistorySum;
  const {
    scaled: scaledHistory,
    staticPrefixTotalTokens,
    localPrefixTokens,
    hostPrefixTokens
  } = normalizeCategorySnapshot(runningCat, authoritativeUsedTokens, localPrefix.totalTokens);
  const effectiveStaticPrefixTotal = authoritativeRaw > 0 ? staticPrefixTotalTokens : 0;
  const effectiveLocalPrefix = authoritativeRaw > 0 ? localPrefixTokens : 0;
  const effectiveHostPrefix = authoritativeRaw > 0 ? hostPrefixTokens : 0;
  const freeTokens = contextMaxTokens > 0 ? Math.max(0, contextMaxTokens - authoritativeUsedTokens) : 0;
  const shareDenom = contextMaxTokens > 0
    ? Math.max(contextMaxTokens, authoritativeUsedTokens)
    : Math.max(1, authoritativeUsedTokens);

  const localKindChildren = [];
  const kindLabels = {
    rule: '规则文件',
    skill: '技能目录摘要',
    plugin: '插件配置清单',
    mcp: 'MCP 服务配置'
  };
  const rawTotalLocalPrefix = toSafeNonNegInt(localPrefix.totalTokens);
  if (effectiveLocalPrefix > 0 && rawTotalLocalPrefix > 0) {
    if (effectiveLocalPrefix < rawTotalLocalPrefix) {
      const scaledItems = [];
      let assigned = 0;
      let maxIdx = -1;
      let maxTok = -1;
      for (const [kKind, label] of Object.entries(kindLabels)) {
        const kTok = toSafeNonNegInt(localPrefix.byKind?.[kKind]?.tokens);
        if (kTok <= 0) continue;
        const scaled = Math.floor((kTok / rawTotalLocalPrefix) * effectiveLocalPrefix);
        assigned += scaled;
        scaledItems.push({ label, tokens: scaled, rawTokens: kTok });
        if (kTok > maxTok) {
          maxTok = kTok;
          maxIdx = scaledItems.length - 1;
        }
      }
      const remainder = effectiveLocalPrefix - assigned;
      if (remainder > 0 && maxIdx >= 0) {
        scaledItems[maxIdx].tokens += remainder;
      }
      for (const item of scaledItems) {
        if (item.tokens > 0) {
          localKindChildren.push({ label: item.label, tokens: item.tokens });
        }
      }
    } else {
      for (const [kKind, label] of Object.entries(kindLabels)) {
        const kTok = toSafeNonNegInt(localPrefix.byKind?.[kKind]?.tokens);
        if (kTok > 0) {
          localKindChildren.push({ label, tokens: kTok });
        }
      }
    }
  }

  const tokenBySegmentKey = {
    prefixLocal: effectiveLocalPrefix,
    prefixHost: effectiveHostPrefix,
    user: scaledHistory.user,
    system: scaledHistory.system,
    skills: scaledHistory.skills,
    thinking: scaledHistory.thinking,
    answer: scaledHistory.answer,
    tools: scaledHistory.tools,
    media: scaledHistory.media,
    free: freeTokens
  };

  const segments = CONTEXT_CATEGORY_META.map((catMeta) => {
    const tokens = toSafeNonNegInt(tokenBySegmentKey[catMeta.key]);
    const seg = {
      key: catMeta.key,
      label: catMeta.label,
      tone: catMeta.tone,
      tokens,
      sharePct: shareDenom > 0 ? Number(((tokens / shareDenom) * 100).toFixed(1)) : 0,
      estimated: catMeta.key !== 'free'
    };
    if (catMeta.key === 'prefixLocal') {
      seg.detail = '本机规则、技能目录与插件/MCP 静态前缀（磁盘估算）';
      if (localKindChildren.length > 0) seg.children = localKindChildren;
    } else if (catMeta.key === 'prefixHost') {
      seg.detail = '宿主内置底座（服务端权威总量减去历史与本机前缀后的余量，不估算不可见原文）';
    }
    return seg;
  });

  let nativeBreakdown = [];
  for (let i = generations.length - 1; i >= 0; i--) {
    if (Array.isArray(generations[i].contextCategories) && generations[i].contextCategories.length > 0) {
      nativeBreakdown = generations[i].contextCategories;
      break;
    }
  }

  const compactThresholdTokens = contextMaxTokens > 0 ? Math.round(contextMaxTokens * 0.8) : 0;
  const reservedOutputTokens = contextMaxTokens > 0 ? Math.min(65536, Math.round(contextMaxTokens * 0.1)) : 0;
  const headroomTokens = contextMaxTokens > 0
    ? Math.max(0, compactThresholdTokens - authoritativeUsedTokens)
    : 0;

  const composition = {
    authoritativeUsedTokens,
    contextMaxTokens,
    fillPct: contextMaxTokens > 0
      ? Number(Math.min(100, Math.max(0, (authoritativeUsedTokens / contextMaxTokens) * 100)).toFixed(1))
      : null,
    staticPrefixTotalTokens: effectiveStaticPrefixTotal,
    localPrefixTokens: effectiveLocalPrefix,
    hostPrefixTokens: effectiveHostPrefix,
    compactThresholdTokens,
    reservedOutputTokens,
    headroomTokens,
    prefixSnapshotSource: localPrefix.source,
    segments,
    localPrefixFiles: localPrefix.files,
    nativeBreakdown
  };

  const guardContext = buildSessionGuardContext({
    conversationId,
    dataDir,
    transcriptPath,
    fullTranscriptPath,
    transcriptGated,
    mergedSteps,
    now
  });

  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: true,
    meta,
    stats,
    composition,
    timeline,
    events: allEvents,
    steps: stepsSummary,
    fileActivity,
    commandActivity: {
      totalCommands: commandExecutions.length,
      errorCount: commandErrorCount,
      slowCount: commandSlowCount,
      backgroundCount: commandBackgroundCount,
      attention: commandAttention,
      programs,
      executions: commandExecutions
    },
    available,
    guardContext
  };
}

function readFullSessionDetail(
  conversationId,
  { dataDir, appDataDir, granularity = 'turn', forceRefresh = false, now = Date.now() } = {}
) {
  const safeGranularity = granularity === 'step' ? 'step' : 'turn';
  if (!isSafeConversationId(conversationId)) {
    return buildEmptySessionResponse();
  }

  const appRootDir = getAntigravityRoot(appDataDir);
  const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
  const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const summariesPath = join(appRootDir, 'conversation_summaries.db');
  const prefixFpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
  const statePath = getStatePath(dataDir, conversationId);
  const settingsPath = getSettingsPath(dataDir);

  const hasDb = existsSync(dbPath);
  const hasTranscript = existsSync(transcriptPath);
  const hasFullTranscript = existsSync(fullTranscriptPath);
  const available = { hasDb, hasTranscript, hasFullTranscript };

  if (!hasDb && !hasTranscript) {
    return buildEmptySessionResponse(available);
  }

  const numberFormat = resolveSessionNumberFormat(dataDir);
  const fullCacheKey = `${appRootDir}::${dataDir || ''}::${conversationId}::${safeGranularity}`;
  const cacheStamp = `${makeCacheStamp([dbPath, `${dbPath}-wal`, transcriptPath, fullTranscriptPath, summariesPath, `${summariesPath}-wal`, prefixFpPath, statePath, settingsPath])}|${hasFullTranscript ? 1 : 0}|p${modelsMod.getRuntimePricingVersion()}|nf:${numberFormat}`;
  if (!forceRefresh) {
    const cached = getLruEntryFromMap(FULL_SESSION_LRU_CACHE, fullCacheKey, cacheStamp);
    if (cached && isGuardContextCacheValid(cached.guardContext, now)) {
      return { full: cached, cacheStamp, fullCacheKey, available };
    }
  }

  try {
    const summary = readConversationSummaries({ appDataDir, conversationIds: [conversationId] })[0] || null;
    const childCount = readConversationChildCounts([conversationId], { appDataDir }).get(conversationId) || 0;
    const wsInfo = selectPreferredWorkspace(summary);

    const dbSteps = hasDb ? readConversationSteps(conversationId, { appDataDir, includePayload: false }) : [];
    const initialGenerations = hasDb ? readConversationGenerations(conversationId, { appDataDir }) : [];

    const transcript = hasTranscript
      ? readTranscriptLightweight(transcriptPath, {
          localWorkspacePath: wsInfo.localPath,
          appRootDir,
          conversationId
        })
      : { entries: [], byStepIndex: new Map() };

    const fullDetail = buildSessionDetailFromTranscript({
      conversationId,
      appRootDir,
      dbPath,
      dataDir,
      appDataDir,
      safeGranularity,
      available,
      summary,
      childCount,
      wsInfo,
      dbSteps,
      initialGenerations,
      transcript,
      hasTranscript,
      hasFullTranscript,
      transcriptPath,
      fullTranscriptPath,
      transcriptGated: false,
      numberFormat,
      now
    });

    setLruEntryInMap(FULL_SESSION_LRU_CACHE, fullCacheKey, cacheStamp, fullDetail);
    return { full: fullDetail, cacheStamp, fullCacheKey, available };
  } catch {
    return buildEmptySessionResponse(available);
  }
}

function sliceTailAlignedToGroup(arr, cap, getKey) {
  if (!Array.isArray(arr) || arr.length === 0 || cap <= 0) return [];
  let idx = Math.max(0, arr.length - cap);
  if (idx > 0 && getKey(arr[idx - 1]) === getKey(arr[idx])) {
    const splitKey = getKey(arr[idx]);
    while (idx < arr.length && getKey(arr[idx]) === splitKey) {
      idx += 1;
    }
  }
  return idx < arr.length ? arr.slice(idx) : [];
}

/**
 * 对全量会话明细执行首屏尾部窗口投影与 4MB 强制体积守卫，绝不修改原全量缓存对象
 */
function projectWindowedSessionResponse(
  fullDetail,
  {
    maxSteps = DEFAULT_MAX_STEPS_WINDOW,
    maxEvents = DEFAULT_MAX_EVENTS_WINDOW,
    maxCommands = DEFAULT_MAX_COMMANDS_WINDOW,
    maxOpsPerFile = DEFAULT_MAX_OPS_PER_FILE_WINDOW,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES
  } = {}
) {
  if (!fullDetail || !fullDetail.found) {
    return fullDetail || buildEmptySessionResponse();
  }

  const safeMaxSteps = clampInt(maxSteps, DEFAULT_MAX_STEPS_WINDOW, 1, 50_000);
  const safeMaxEvents = clampInt(maxEvents, DEFAULT_MAX_EVENTS_WINDOW, 1, 50_000);
  const safeMaxCommands = clampInt(maxCommands, DEFAULT_MAX_COMMANDS_WINDOW, 0, 50_000);
  const safeMaxOpsPerFile = clampInt(maxOpsPerFile, DEFAULT_MAX_OPS_PER_FILE_WINDOW, 0, 200);
  const rawMaxBytes = Number(maxResponseBytes);
  const safeMaxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024
    ? Math.floor(rawMaxBytes)
    : DEFAULT_MAX_RESPONSE_BYTES;

  const fullSteps = Array.isArray(fullDetail.steps) ? fullDetail.steps : [];
  const fullEvents = Array.isArray(fullDetail.events) ? fullDetail.events : [];
  const fullCommands = Array.isArray(fullDetail.commandActivity?.executions) ? fullDetail.commandActivity.executions : [];
  const fullFiles = Array.isArray(fullDetail.fileActivity) ? fullDetail.fileActivity : [];

  let steps = fullSteps.slice(-safeMaxSteps).map((s) => (
    typeof s.preview === 'string' && s.preview.length > STEP_WINDOW_PREVIEW_LIMIT
      ? { ...s, preview: truncateInlineText(s.preview, STEP_WINDOW_PREVIEW_LIMIT) }
      : { ...s }
  ));
  const evCursor = (e) => (typeof e?.stepIndex === 'number' ? e.stepIndex : -1);
  const cmdCursor = (c) => c.stepIndex;

  let events = [];
  if (safeMaxEvents > 0 && fullEvents.length > 0) {
    let evStart = Math.max(0, fullEvents.length - safeMaxEvents);
    while (evStart > 0 && evCursor(fullEvents[evStart - 1]) === evCursor(fullEvents[evStart])) {
      evStart -= 1;
    }
    events = fullEvents.slice(evStart).map((ev) => ({ ...ev }));
  }
  let executions = [];
  if (safeMaxCommands > 0 && fullCommands.length > 0) {
    let cmdStart = Math.max(0, fullCommands.length - safeMaxCommands);
    while (cmdStart > 0 && cmdCursor(fullCommands[cmdStart - 1]) === cmdCursor(fullCommands[cmdStart])) {
      cmdStart -= 1;
    }
    executions = fullCommands.slice(cmdStart).map((c) => (
      typeof c.outputPreview === 'string' && c.outputPreview.length > DEFAULT_COMMAND_OUTPUT_WINDOW_CHARS
        ? { ...c, outputPreview: c.outputPreview.slice(0, DEFAULT_COMMAND_OUTPUT_WINDOW_CHARS) }
        : { ...c }
    ));
  }
  let attention = (fullDetail.commandActivity?.attention || []).map((c) => (
    typeof c.outputPreview === 'string' && c.outputPreview.length > DEFAULT_COMMAND_OUTPUT_WINDOW_CHARS
      ? { ...c, outputPreview: c.outputPreview.slice(0, DEFAULT_COMMAND_OUTPUT_WINDOW_CHARS) }
      : { ...c }
  ));
  let fileActivity = fullFiles.map((f) => ({
    ...f,
    operations: safeMaxOpsPerFile > 0 && Array.isArray(f.operations)
      ? f.operations.slice(-safeMaxOpsPerFile)
      : []
  }));
  let timeline = (fullDetail.timeline || []).map((pt) => ({
    ...pt,
    summaryLines: Array.isArray(pt.summaryLines) ? [...pt.summaryLines] : [],
    events: Array.isArray(pt.events) ? [...pt.events] : [],
    milestones: Array.isArray(pt.milestones) ? [...pt.milestones] : [],
    stepIndices: Array.isArray(pt.stepIndices) ? [...pt.stepIndices] : [],
    deltaByCategory: pt.deltaByCategory && typeof pt.deltaByCategory === 'object' ? { ...pt.deltaByCategory } : {}
  }));
  const stats = {
    ...fullDetail.stats,
    toolSummary: Array.isArray(fullDetail.stats?.toolSummary) ? [...fullDetail.stats.toolSummary] : [],
    timingSpans: Array.isArray(fullDetail.stats?.timingSpans) ? [...fullDetail.stats.timingSpans] : []
  };
  const composition = { ...fullDetail.composition };
  let programs = Array.isArray(fullDetail.commandActivity?.programs) ? [...fullDetail.commandActivity.programs] : [];
  const guardContext = fullDetail.guardContext
    ? {
        ...fullDetail.guardContext,
        onDemandInjections: Array.isArray(fullDetail.guardContext.onDemandInjections)
          ? fullDetail.guardContext.onDemandInjections.map((it) => ({ ...it }))
          : [],
        nonDefaultOverrides: Array.isArray(fullDetail.guardContext.nonDefaultOverrides)
          ? fullDetail.guardContext.nonDefaultOverrides.map((it) => ({ ...it }))
          : [],
        escapeHatches: Array.isArray(fullDetail.guardContext.escapeHatches)
          ? [...fullDetail.guardContext.escapeHatches]
          : [],
        windDownState: fullDetail.guardContext.windDownState
          ? { ...fullDetail.guardContext.windDownState }
          : { level: 'none', label: '正常', active: false }
      }
    : null;
  if (guardContext && fullDetail.guardContext && GUARD_STATE_EXPIRES_AT.has(fullDetail.guardContext)) {
    GUARD_STATE_EXPIRES_AT.set(guardContext, GUARD_STATE_EXPIRES_AT.get(fullDetail.guardContext));
  }

  const assemblePayload = (payloadTrimmed, bytesEstimate = 0) => {
    const stepsTruncated = steps.length < fullSteps.length;
    const stepsNextBefore = stepsTruncated && steps.length > 0 ? steps[0].stepIndex : null;
    const eventsTruncated = events.length < fullEvents.length;
    const commandsTruncated = executions.length < fullCommands.length;
    return {
      schemaVersion: fullDetail.schemaVersion,
      found: true,
      meta: fullDetail.meta,
      stats,
      composition,
      timeline,
      events,
      steps,
      fileActivity,
      commandActivity: {
        totalCommands: fullDetail.commandActivity.totalCommands,
        errorCount: fullDetail.commandActivity.errorCount,
        slowCount: fullDetail.commandActivity.slowCount,
        backgroundCount: fullDetail.commandActivity.backgroundCount,
        attention,
        programs,
        executions
      },
      available: fullDetail.available,
      guardContext,
      pagination: {
        stepsTotal: fullSteps.length,
        stepsTruncated,
        stepsNextBefore,
        eventsTotal: fullEvents.length,
        eventsTruncated,
        commandsTotal: fullCommands.length,
        commandsTruncated,
        filesTotal: fullFiles.length,
        payloadTrimmed,
        responseBytesEstimate: bytesEstimate
      }
    };
  };

  const effectiveLimit = Math.max(512, safeMaxBytes - 16);
  const estimatePlaceholder = Math.max(99_999_999, safeMaxBytes);
  let payload = assemblePayload(false, estimatePlaceholder);
  let bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  let budgetTrimmed = false;

  if (bytes > effectiveLimit) {
    budgetTrimmed = true;
    const measure = () => {
      payload = assemblePayload(true, estimatePlaceholder);
      bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      return bytes;
    };

    // 阶段 1：清空命令 outputPreview 并逐步收缩 commandActivity.executions
    for (const c of executions) c.outputPreview = '';
    for (const c of attention) c.outputPreview = '';
    if (measure() > effectiveLimit && executions.length > 0) {
      for (const cap of [Math.floor(executions.length / 2), 60, 20, 0]) {
        if (executions.length > cap) {
          executions = sliceTailAlignedToGroup(executions, cap, cmdCursor);
          if (measure() <= effectiveLimit || executions.length === 0) break;
        }
      }
    }
    if (bytes > effectiveLimit && attention.length > 0) {
      attention = attention.slice(0, 4);
      if (measure() > effectiveLimit) {
        attention = [];
        measure();
      }
    }

    // 阶段 2：裁剪 fileActivity[i].operations
    if (bytes > effectiveLimit) {
      for (const f of fileActivity) {
        if (f.operations.length > 5) f.operations = f.operations.slice(-5);
      }
      if (measure() > effectiveLimit) {
        for (const f of fileActivity) f.operations = [];
        if (measure() > effectiveLimit && fileActivity.length > 100) {
          fileActivity = fileActivity.slice(0, 100);
          measure();
        }
      }
    }

    // 阶段 3：收窄 steps 尾部数量（常规最低保底 80 条；若极小测试预算仍超限再缩减 preview）
    if (bytes > effectiveLimit) {
      const floorCount = Math.min(steps.length, MIN_BUDGET_STEPS_FLOOR);
      while (steps.length > floorCount && bytes > effectiveLimit) {
        const nextLen = Math.max(floorCount, Math.floor(steps.length / 2));
        if (nextLen >= steps.length) break;
        steps = steps.slice(-nextLen);
        measure();
      }
      if (bytes > effectiveLimit) {
        steps = steps.map((s) => ({
          ...s,
          preview: truncateInlineText(s.preview, 64)
        }));
        measure();
      }
    }

    // 阶段 4：精简 timeline[].summaryLines / timeline[].events 与 events 尾部数量
    if (bytes > effectiveLimit) {
      for (const pt of timeline) {
        pt.summaryLines = [];
        pt.events = [];
      }
      events = events.map((ev) => {
        const slim = { ...ev };
        if (slim.attribution && Array.isArray(slim.attribution.changedFiles) && slim.attribution.changedFiles.length > 0) {
          slim.attribution = { ...slim.attribution, changedFiles: [] };
        }
        if (Array.isArray(slim.changedFiles)) {
          delete slim.changedFiles;
        }
        return slim;
      });
      if (measure() > effectiveLimit && events.length > 0) {
        for (const cap of [Math.floor(events.length / 2), 50, 20, 0]) {
          if (events.length > cap) {
            events = sliceTailAlignedToGroup(events, cap, evCursor);
            if (measure() <= effectiveLimit || events.length === 0) break;
          }
        }
      }
    }

    // 阶段 5：精简 stats.timingSpans 与大体积前缀文件明细分片
    if (bytes > effectiveLimit) {
      if (Array.isArray(stats.timingSpans) && stats.timingSpans.length > 80) {
        stats.timingSpans = stats.timingSpans.slice(-80);
        measure();
      }
      if (bytes > effectiveLimit) {
        stats.timingSpans = [];
        composition.localPrefixFiles = [];
        composition.nativeBreakdown = [];
        measure();
      }
      // 极端极小预算兜底：在阶段 5 仍超限时才继续压低 steps 保底线
      while (bytes > effectiveLimit && steps.length > 10) {
        steps = steps.slice(-Math.max(10, Math.floor(steps.length / 2)));
        measure();
      }
    }

    // 阶段 6：高密 timeline / fileActivity / steps / toolSummary / programs 终态收敛（不改 stats 全量统计值与 composition 权威数值）
    if (bytes > effectiveLimit) {
      for (const pt of timeline) {
        pt.milestones = [];
        pt.deltaByCategory = {};
        pt.stepIndices = pt.stepIndex !== null ? [pt.stepIndex] : [];
      }
      measure();

      while (bytes > effectiveLimit && timeline.length > 0) {
        const nextLen = timeline.length <= 1 ? 0 : Math.floor(timeline.length / 2);
        timeline = nextLen > 0 ? timeline.slice(-nextLen) : [];
        measure();
      }
      while (bytes > effectiveLimit && fileActivity.length > 0) {
        const nextLen = fileActivity.length <= 1 ? 0 : Math.floor(fileActivity.length / 2);
        fileActivity = nextLen > 0 ? fileActivity.slice(0, nextLen) : [];
        measure();
      }
      while (bytes > effectiveLimit && steps.length > 0) {
        const nextLen = steps.length <= 1 ? 0 : Math.floor(steps.length / 2);
        steps = nextLen > 0 ? steps.slice(-nextLen) : [];
        measure();
      }
      while (bytes > effectiveLimit && stats.toolSummary.length > 0) {
        const nextLen = stats.toolSummary.length <= 1 ? 0 : Math.floor(stats.toolSummary.length / 2);
        stats.toolSummary = nextLen > 0 ? stats.toolSummary.slice(0, nextLen) : [];
        measure();
      }
      while (bytes > effectiveLimit && programs.length > 0) {
        const nextLen = programs.length <= 1 ? 0 : Math.floor(programs.length / 2);
        programs = nextLen > 0 ? programs.slice(0, nextLen) : [];
        measure();
      }
    }
  }

  payload = assemblePayload(budgetTrimmed, estimatePlaceholder);
  payload.pagination.responseBytesEstimate = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  payload.pagination.responseBytesEstimate = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  return payload;
}

/**
 * 读取并解析单会话完整明细（含 Stats / Composition / Timeline / Events / Steps / FileActivity / CommandActivity）
 * 默认对首屏明细数组执行安全尾部窗口与 4MB 体积守卫，全量统计精准不变
 */
export function readSessionDetail(
  conversationId,
  {
    dataDir,
    appDataDir,
    granularity = 'turn',
    forceRefresh = false,
    now = Date.now(),
    maxSteps = DEFAULT_MAX_STEPS_WINDOW,
    maxEvents = DEFAULT_MAX_EVENTS_WINDOW,
    maxCommands = DEFAULT_MAX_COMMANDS_WINDOW,
    maxOpsPerFile = DEFAULT_MAX_OPS_PER_FILE_WINDOW,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES
  } = {}
) {
  const safeGranularity = granularity === 'step' ? 'step' : 'turn';
  if (!isSafeConversationId(conversationId)) {
    return buildEmptySessionResponse();
  }

  const appRootDir = getAntigravityRoot(appDataDir);
  const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
  const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const summariesPath = join(appRootDir, 'conversation_summaries.db');
  const prefixFpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
  const statePath = getStatePath(dataDir, conversationId);
  const settingsPath = getSettingsPath(dataDir);

  const hasDb = existsSync(dbPath);
  const hasTranscript = existsSync(transcriptPath);
  const hasFullTranscript = existsSync(fullTranscriptPath);
  const available = { hasDb, hasTranscript, hasFullTranscript };

  if (!hasDb && !hasTranscript) {
    return buildEmptySessionResponse(available);
  }

  const numberFormat = resolveSessionNumberFormat(dataDir);
  const windowTag = `${maxSteps}:${maxEvents}:${maxCommands}:${maxOpsPerFile}:${maxResponseBytes}`;
  const cacheKey = `${appRootDir}::${dataDir || ''}::${conversationId}::${safeGranularity}::${windowTag}`;
  const cacheStamp = `${makeCacheStamp([dbPath, `${dbPath}-wal`, transcriptPath, fullTranscriptPath, summariesPath, `${summariesPath}-wal`, prefixFpPath, statePath, settingsPath])}|${hasFullTranscript ? 1 : 0}|p${modelsMod.getRuntimePricingVersion()}|nf:${numberFormat}`;
  if (!forceRefresh) {
    const cached = getLruEntryFromMap(SESSION_LRU_CACHE, cacheKey, cacheStamp);
    if (cached && isGuardContextCacheValid(cached.guardContext, now)) return cached;
  }

  const fullRes = readFullSessionDetail(conversationId, {
    dataDir,
    appDataDir,
    granularity: safeGranularity,
    forceRefresh,
    now
  });
  if (!fullRes || !fullRes.full || !fullRes.full.found) {
    return fullRes && fullRes.found === false ? fullRes : buildEmptySessionResponse(available);
  }

  const response = projectWindowedSessionResponse(fullRes.full, {
    maxSteps,
    maxEvents,
    maxCommands,
    maxOpsPerFile,
    maxResponseBytes
  });

  setLruEntryInMap(SESSION_LRU_CACHE, cacheKey, fullRes.cacheStamp || cacheStamp, response);
  return response;
}

/**
 * 异步读取单会话明细：大转录本（> 4MB）自动经由冷读内存门禁与后台 Worker 线程折叠，异常时 Fail-Open 回退主线程
 */
export async function readSessionDetailAsync(
  conversationId,
  {
    dataDir,
    appDataDir,
    granularity = 'turn',
    forceRefresh = false,
    now = Date.now(),
    maxSteps = DEFAULT_MAX_STEPS_WINDOW,
    maxEvents = DEFAULT_MAX_EVENTS_WINDOW,
    maxCommands = DEFAULT_MAX_COMMANDS_WINDOW,
    maxOpsPerFile = DEFAULT_MAX_OPS_PER_FILE_WINDOW,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    thresholdBytes,
    gate = DEFAULT_COLD_READ_GATE,
    priority = 'foreground'
  } = {}
) {
  const safeGranularity = granularity === 'step' ? 'step' : 'turn';
  if (!isSafeConversationId(conversationId)) {
    return buildEmptySessionResponse();
  }

  const appRootDir = getAntigravityRoot(appDataDir);
  const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
  const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const summariesPath = join(appRootDir, 'conversation_summaries.db');
  const prefixFpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
  const statePath = getStatePath(dataDir, conversationId);
  const settingsPath = getSettingsPath(dataDir);

  const hasDb = existsSync(dbPath);
  const hasTranscript = existsSync(transcriptPath);
  const hasFullTranscript = existsSync(fullTranscriptPath);
  const available = { hasDb, hasTranscript, hasFullTranscript };

  if (!hasDb && !hasTranscript) {
    return buildEmptySessionResponse(available);
  }

  const windowTag = `${maxSteps}:${maxEvents}:${maxCommands}:${maxOpsPerFile}:${maxResponseBytes}`;
  const numberFormat = resolveSessionNumberFormat(dataDir);
  const cacheKey = `${appRootDir}::${dataDir || ''}::${conversationId}::${safeGranularity}::${windowTag}`;
  const fullCacheKey = `${appRootDir}::${dataDir || ''}::${conversationId}::${safeGranularity}`;
  const cacheStamp = `${makeCacheStamp([dbPath, `${dbPath}-wal`, transcriptPath, fullTranscriptPath, summariesPath, `${summariesPath}-wal`, prefixFpPath, statePath, settingsPath])}|${hasFullTranscript ? 1 : 0}|p${modelsMod.getRuntimePricingVersion()}|nf:${numberFormat}`;

  if (!forceRefresh) {
    const cached = getLruEntryFromMap(SESSION_LRU_CACHE, cacheKey, cacheStamp);
    if (cached && isGuardContextCacheValid(cached.guardContext, now)) return cached;
    const fullCached = getLruEntryFromMap(FULL_SESSION_LRU_CACHE, fullCacheKey, cacheStamp);
    if (fullCached && fullCached.found && isGuardContextCacheValid(fullCached.guardContext, now)) {
      const response = projectWindowedSessionResponse(fullCached, {
        maxSteps,
        maxEvents,
        maxCommands,
        maxOpsPerFile,
        maxResponseBytes
      });
      setLruEntryInMap(SESSION_LRU_CACHE, cacheKey, cacheStamp, response);
      return response;
    }
  }

  try {
    const summary = readConversationSummaries({ appDataDir, conversationIds: [conversationId] })[0] || null;
    const childCount = readConversationChildCounts([conversationId], { appDataDir }).get(conversationId) || 0;
    const wsInfo = selectPreferredWorkspace(summary);

    const dbSteps = hasDb ? readConversationSteps(conversationId, { appDataDir, includePayload: false }) : [];
    const initialGenerations = hasDb ? readConversationGenerations(conversationId, { appDataDir }) : [];

    let transcript = { entries: [], byStepIndex: new Map() };
    let transcriptGated = false;
    if (hasTranscript) {
      const foldedRes = await foldLargeTranscriptIfNeeded(transcriptPath, {
        thresholdBytes,
        maxLineBytes: MAX_JSONL_LINE_BYTES,
        gate,
        priority
      });
      if (foldedRes.ok) {
        transcript = hydrateFoldedTranscriptEntries(foldedRes.entries, {
          localWorkspacePath: wsInfo.localPath,
          appRootDir,
          conversationId
        });
      } else if (foldedRes.fallbackReason === 'cold_read_gated') {
        transcriptGated = true;
        if (!hasDb) {
          return buildEmptySessionResponse(available);
        }
      } else {
        transcript = readTranscriptLightweight(transcriptPath, {
          localWorkspacePath: wsInfo.localPath,
          appRootDir,
          conversationId
        });
      }
    }

    const fullDetail = buildSessionDetailFromTranscript({
      conversationId,
      appRootDir,
      dbPath,
      dataDir,
      appDataDir,
      safeGranularity,
      available,
      summary,
      childCount,
      wsInfo,
      dbSteps,
      initialGenerations,
      transcript,
      hasTranscript: hasTranscript && !transcriptGated,
      hasFullTranscript,
      transcriptPath,
      fullTranscriptPath,
      transcriptGated,
      numberFormat,
      now
    });

    if (!transcriptGated) {
      setLruEntryInMap(FULL_SESSION_LRU_CACHE, fullCacheKey, cacheStamp, fullDetail);
    }
    const response = projectWindowedSessionResponse(fullDetail, {
      maxSteps,
      maxEvents,
      maxCommands,
      maxOpsPerFile,
      maxResponseBytes
    });
    if (!transcriptGated) {
      setLruEntryInMap(SESSION_LRU_CACHE, cacheKey, cacheStamp, response);
    }
    return response;
  } catch {
    return buildEmptySessionResponse(available);
  }
}

function buildEmptyStepDetailResponse(conversationId, stepIndex) {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    conversationId: String(conversationId || ''),
    stepIndex: Number.isInteger(stepIndex) ? stepIndex : -1,
    stepType: 'UNKNOWN',
    category: 'system',
    role: 'system',
    status: 'UNKNOWN',
    tsMs: null,
    durationMs: null,
    model: '',
    text: '',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'sqlite_only',
    tokens: {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      answerTokens: 0,
      estimatedTokens: 0
    }
  };
}

/**
 * 扫描单个 JSONL 文件中指定 step_index 集合（找到后立即停止，绝不整读大文件）
 */
function scanTargetStepsInJsonl(filePath, targetStepIndex) {
  let targetEntry = null;
  const relatedGenerics = [];
  let batch = null;
  let seqFallback = 0;

  scanJsonlLines(filePath, (entry) => {
    const idx = Number.isInteger(entry.step_index) ? entry.step_index : seqFallback;
    seqFallback = Math.max(seqFallback + 1, idx + 1);

    if (idx === targetStepIndex) {
      targetEntry = entry;
      if (String(entry.type || '').toUpperCase() !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) return false;
      batch = sessionToolBatch(entry.tool_calls);
      return batch.remaining.size > 0;
    }

    if (batch && idx > targetStepIndex) {
      const typeUpper = String(entry.type || '').toUpperCase();
      if (typeUpper === 'PLANNER_RESPONSE' || typeUpper === 'USER_INPUT') return false;
      if (typeUpper === 'GENERIC') {
        const call = batch.take({ ...entry, tool_call_id: extractToolCallId(entry) });
        if (call) relatedGenerics[call.index] = entry;
        return batch.remaining.size > 0;
      }
    }
    return true;
  });

  return { targetEntry, relatedGenerics };
}

/**
 * 按需展开单步明细，必要时流式扫描 transcript_full.jsonl 还原被截断的字段
 */
export function readSessionStepDetail(
  conversationId,
  stepIndex,
  { appDataDir, includeFull = false } = {}
) {
  if (!isSafeConversationId(conversationId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return buildEmptyStepDetailResponse(conversationId, stepIndex);
  }

  try {
    const appRootDir = getAntigravityRoot(appDataDir);
    const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
    const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');

    const summaries = readConversationSummaries({ appDataDir });
    const summary = summaries.find((s) => s.conversationId === conversationId) || null;
    const wsInfo = selectPreferredWorkspace(summary);

    const dbSteps = existsSync(dbPath)
      ? readConversationSteps(conversationId, { appDataDir, includePayload: false })
      : [];
    const dbStep = dbSteps.find((s) => s.idx === stepIndex) || null;
    const generations = existsSync(dbPath)
      ? readConversationGenerations(conversationId, { appDataDir })
      : [];
    const matchedGen = generations.find((g) => Array.isArray(g.stepIndices) && g.stepIndices.includes(stepIndex)) || null;

    let source = 'sqlite_only';
    let targetEntry = null;
    let relatedGenerics = [];

    if (existsSync(transcriptPath)) {
      const scanned = scanTargetStepsInJsonl(transcriptPath, stepIndex);
      targetEntry = scanned.targetEntry;
      relatedGenerics = scanned.relatedGenerics;
      if (targetEntry) {
        source = 'transcript';
      }
    }

    const needsFullRestore = Boolean(
      includeFull &&
      existsSync(fullTranscriptPath) &&
      (
        !targetEntry ||
        hasTruncatedMarker(targetEntry) ||
        relatedGenerics.some((g) => hasTruncatedMarker(g))
      )
    );

    if (needsFullRestore) {
      const fullScanned = scanTargetStepsInJsonl(fullTranscriptPath, stepIndex);
      if (fullScanned.targetEntry) {
        targetEntry = fullScanned.targetEntry;
        relatedGenerics = fullScanned.relatedGenerics;
        source = 'transcript_full';
      }
    }

    if (!targetEntry && !dbStep) {
      return buildEmptyStepDetailResponse(conversationId, stepIndex);
    }

    const stepType = targetEntry?.type
      ? String(targetEntry.type).toUpperCase()
      : normalizeDbStepType(dbStep?.stepType);
    const status = targetEntry?.status
      ? String(targetEntry.status).toUpperCase()
      : normalizeDbStatus(dbStep?.status);
    const tsMs = dbStep?.timestampMs ?? parseIsoTimestampMs(targetEntry?.created_at);
    const durationMs = typeof dbStep?.timings?.durationMs === 'number' ? dbStep.timings.durationMs : null;
    const model = String(targetEntry?.model || matchedGen?.modelName || '').trim();

    let remainingBudget = MAX_STEP_DETAIL_CHARS;
    let overBudget = false;
    const takeBudget = (raw) => {
      const { text: sliced, wasTruncated } = truncateBudgetText(String(raw || ''), remainingBudget);
      remainingBudget = Math.max(0, remainingBudget - sliced.length);
      if (wasTruncated) overBudget = true;
      return sliced;
    };

    let rawText = targetEntry
      ? (stepType === 'GENERIC' ? '' : String(targetEntry.content || ''))
      : '';
    if (!rawText && stepType === 'SYSTEM_MESSAGE' && existsSync(dbPath)) {
      const payloadStep = readConversationSteps(conversationId, {
        appDataDir,
        includePayload: true,
        afterIdx: stepIndex - 1
      }).find((s) => s.idx === stepIndex);
      const forkNotice = decodeForkNoticeStep(payloadStep?.stepPayload);
      if (forkNotice.isForkNotice) {
        rawText = forkNotice.rawText || [forkNotice.title, forkNotice.summary].filter(Boolean).join('\n');
      }
    }
    const rawThinking = targetEntry ? String(targetEntry.thinking || '') : '';
    const rawToolOutput = targetEntry && stepType === 'GENERIC'
      ? String(targetEntry.content || '')
      : '';

    const text = takeBudget(rawText);
    const thinking = takeBudget(rawThinking);

    const toolCalls = [];
    const rawToolCalls = Array.isArray(targetEntry?.tool_calls) ? targetEntry.tool_calls : [];
    const outputSnippets = [];
    for (const [i, tc] of rawToolCalls.entries()) {
      if (!tc || typeof tc !== 'object') continue;
      const tcId = extractToolCallId(tc);
      const matchedGeneric = relatedGenerics[i];
      const tcRawArgs = tc.args ?? tc.arguments ?? tc.input;
      const argsText = takeBudget(serializeToolArgs(tcRawArgs));
      const rawRes = matchedGeneric ? String(matchedGeneric.content || '') : '';
      const resultText = matchedGeneric ? takeBudget(rawRes) : undefined;
      if (resultText) outputSnippets.push(resultText);
      const isErr = classifyToolResult(matchedGeneric) === 'failed';
      const tcTruncated = (matchedGeneric && hasTruncatedMarker(matchedGeneric)) ||
        (typeof tcRawArgs === 'string' && tcRawArgs.includes('<truncated'));

      const item = {
        name: String(tc.name || 'tool'),
        argsText
      };
      if (tcId) item.id = tcId;
      if (resultText !== undefined) item.resultText = resultText;
      if (isErr) item.isError = true;
      if (tcTruncated) item.truncated = true;
      toolCalls.push(item);
    }

    const toolOutput = rawToolOutput
      ? takeBudget(rawToolOutput)
      : outputSnippets.join('\n---\n');

    const rawMedia = targetEntry
      ? parseMediaEntries(targetEntry, wsInfo.localPath, appRootDir, conversationId)
      : [];
    const mediaEstTokens = sumMediaTokens(rawMedia);
    const media = rawMedia.map(({ estimatedTokens: _est, ...rest }) => rest);

    const hasSkillLoad = Boolean(
      targetEntry && (
        extractSkillLoadsFromText(rawText).length > 0 ||
        rawToolCalls.some((tc) => {
          const tcName = String(tc?.name || '');
          if (tcName === 'read_file' || tcName === 'view_file') {
            const a = unwrapToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
            return Boolean(extractSkillNameFromPath(a.AbsolutePath || a.Path || a.path));
          }
          if (tcName === 'mcp_agy-fast_fast_read_slices' || tcName === 'fast_read_slices') {
            const a = unwrapToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
            const ranges = parseMaybeArray(a.lineRanges);
            return ranges.some((r) => Boolean(extractSkillNameFromPath(stripLineRangeSuffix(typeof r === 'string' ? r : r?.path))));
          }
          return false;
        })
      )
    );

    const thinkingTokens = (matchedGen && matchedGen.thinkingTokens > 0)
      ? matchedGen.thinkingTokens
      : estimateTextTokens(rawThinking);
    const answerTokens = (matchedGen && matchedGen.answerTokens > 0)
      ? matchedGen.answerTokens
      : estimateTextTokens(rawText);
    const category = mapStepCategory(stepType, {
      hasMedia: media.length > 0,
      hasText: rawText.trim().length > 0,
      hasSkillLoad,
      thinkingTokens,
      answerTokens,
      hasToolCalls: toolCalls.length > 0
    });

    const inputTokens = matchedGen?.inputTokens ?? toSafeNonNegInt(targetEntry?.input_tokens);
    const cacheReadTokens = matchedGen?.cacheReadTokens ?? toSafeNonNegInt(targetEntry?.cache_read_tokens);
    const outputTokens = matchedGen?.outputTokens ?? toSafeNonNegInt(targetEntry?.output_tokens);
    const estimatedTokens =
      estimateTextTokens(rawText) +
      estimateTextTokens(rawThinking) +
      estimateTextTokens(toolCalls.map((c) => `${c.name}\n${c.argsText}`).join('\n')) +
      estimateTextTokens(rawToolOutput || outputSnippets.join('\n')) +
      mediaEstTokens;

    const entryStillTruncated = Boolean(
      overBudget ||
      hasTruncatedMarker(targetEntry) ||
      relatedGenerics.some((g) => hasTruncatedMarker(g))
    );

    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      conversationId,
      stepIndex,
      stepType,
      category,
      role: mapStepRole(stepType),
      status,
      tsMs,
      durationMs,
      model,
      text,
      thinking,
      toolCalls,
      toolOutput,
      media,
      truncated: entryStillTruncated,
      source,
      tokens: {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        answerTokens,
        estimatedTokens
      }
    };
  } catch {
    return buildEmptyStepDetailResponse(conversationId, stepIndex);
  }
}

function makePreviewError(code, error, rawPath = '') {
  const cleaned = String(rawPath || '').replace(/\\/g, '/');
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    ok: false,
    error,
    code,
    path: cleaned,
    displayPath: cleaned,
    name: basename(cleaned) || cleaned,
    kind: 'text',
    language: 'text',
    mimeType: 'application/octet-stream',
    bytes: 0,
    truncated: false
  };
}

/**
 * 向上回溯最近存在祖先并执行 realpathSync，用于阻断不存在子路径借由父级符号链接逃逸
 */
function resolveRealPathWithAncestor(candidatePath) {
  const missing = [];
  let current = resolve(candidatePath);
  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) return null;
        missing.unshift(basename(current));
        current = parent;
        continue;
      }
      return null;
    }

    try {
      const realBase = realpathSync(current);
      if (lst.isSymbolicLink() || missing.length === 0) {
        return missing.length > 0 ? join(realBase, ...missing) : realBase;
      }
      return join(realBase, ...missing);
    } catch {
      return null;
    }
  }
}

function resolveExistingRealDir(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return null;
  const trimmed = rawDir.trim();
  if (isRemoteWorkspaceUri(trimmed)) return null;
  const decoded = /^file:\/\//i.test(trimmed) ? parseWorkspaceUri(trimmed).path : trimmed;
  if (!decoded || CONTROL_CHAR_REGEX.test(decoded)) return null;
  const st = safeStat(decoded);
  if (!st || !st.isDirectory()) return null;
  try {
    return {
      dir: realpathSync(decoded),
      rawDir: resolve(decoded)
    };
  } catch {
    return null;
  }
}

function pushUniqueRoot(roots, seen, kind, resolvedObj) {
  if (!resolvedObj || !resolvedObj.dir) return;
  const rawPart = resolvedObj.rawDir || resolvedObj.dir;
  const key = process.platform === 'win32'
    ? `${kind}:${resolvedObj.dir.toLowerCase()}:${rawPart.toLowerCase()}`
    : `${kind}:${resolvedObj.dir}:${rawPart}`;
  if (!seen.has(key)) {
    seen.add(key);
    roots.push({ kind, dir: resolvedObj.dir, rawDir: rawPart });
  }
}

function collectAllowedLocalRoots({
  conversationId,
  workspaceRoot,
  appDataDir,
  allowUnboundWorkspaceRoot = true
}) {
  const roots = [];
  const seen = new Set();

  const summaries = readConversationSummaries({ appDataDir });
  const summaryById = new Map();
  for (const s of summaries) {
    if (s?.conversationId) summaryById.set(s.conversationId, s);
  }
  const summary = summaryById.get(conversationId) || null;
  const summaryFound = Boolean(summary);

  let candidateUris = Array.isArray(summary?.workspaceUris)
    ? summary.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
    : [];
  if (summary && candidateUris.length === 0) {
    const visitedIds = new Set([conversationId]);
    let cursorId = String(summary.parentConversationId || '').trim();
    for (let hop = 0; hop < 8 && cursorId && !visitedIds.has(cursorId); hop++) {
      visitedIds.add(cursorId);
      const ancestor = summaryById.get(cursorId);
      if (!ancestor) break;
      const ancestorUris = Array.isArray(ancestor.workspaceUris)
        ? ancestor.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
        : [];
      if (ancestorUris.length > 0) {
        candidateUris = ancestorUris;
        break;
      }
      cursorId = String(ancestor.parentConversationId || '').trim();
    }
  }

  const summaryLocalRoots = [];
  for (const uri of candidateUris) {
    const resolvedDir = resolveExistingRealDir(uri);
    if (resolvedDir) summaryLocalRoots.push(resolvedDir);
  }

  const hasExplicitWs = typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0;
  if (summaryFound || !allowUnboundWorkspaceRoot) {
    if (hasExplicitWs) {
      if (!isRemoteWorkspaceUri(workspaceRoot)) {
        const explicit = resolveExistingRealDir(workspaceRoot);
        if (explicit && summaryLocalRoots.some((sr) => isPathInsideDirectory(sr.dir, explicit.dir))) {
          pushUniqueRoot(roots, seen, 'workspace', explicit);
        }
      }
      // 未命中 summaryLocalRoots 时不添加任何 workspace root，也不回退其他工作区
    } else {
      for (const sr of summaryLocalRoots) {
        pushUniqueRoot(roots, seen, 'workspace', sr);
      }
    }
  } else if (hasExplicitWs) {
    const explicit = resolveExistingRealDir(workspaceRoot);
    if (explicit) {
      pushUniqueRoot(roots, seen, 'workspace', explicit);
    }
  }

  const explicitWorkspaceRejected = hasExplicitWs && !roots.some((r) => r.kind === 'workspace');

  const appRootDir = getAntigravityRoot(appDataDir);
  const brainRootParent = resolveExistingRealDir(join(appRootDir, 'brain'));
  const brainDir = join(appRootDir, 'brain', conversationId);
  const resolvedBrain = resolveExistingRealDir(brainDir);
  const normEq = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (
    resolvedBrain &&
    brainRootParent &&
    !normEq(resolvedBrain.dir, brainRootParent.dir) &&
    normEq(dirname(resolvedBrain.dir), brainRootParent.dir)
  ) {
    pushUniqueRoot(roots, seen, 'brain', resolvedBrain);
  }

  return { roots, appRootDir, explicitWorkspaceRejected };
}

/**
 * 安全只读预览工作区代码/Markdown 或会话图片附件（严格隔离目录穿越、远端路径与符号链接逃逸）
 */
export function previewSessionFile({
  conversationId,
  filePath,
  workspaceRoot,
  appDataDir,
  allowUnboundWorkspaceRoot = true
} = {}) {
  if (!isSafeConversationId(conversationId)) {
    return makePreviewError('INVALID_PATH', '会话标识无效。', filePath);
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return makePreviewError('INVALID_PATH', '文件路径不能为空。');
  }
  if (CONTROL_CHAR_REGEX.test(filePath)) {
    return makePreviewError('INVALID_PATH', '文件路径包含非法控制字符或空字节。', filePath);
  }

  let normalizedInput = filePath.trim();
  if (/^(?:vscode-remote|ssh|https?|ftp):\/\//i.test(normalizedInput)) {
    return makePreviewError('INVALID_PATH', '仅支持预览本机文件，不支持远端或网络地址。', normalizedInput);
  }
  if (/^file:\/\//i.test(normalizedInput)) {
    normalizedInput = parseWorkspaceUri(normalizedInput).path;
    if (!normalizedInput) {
      return makePreviewError('INVALID_PATH', '无法解析本地 file:// 文件路径。', filePath);
    }
  }
  if (/^[A-Za-z]:(?![\\/])/.test(normalizedInput)) {
    return makePreviewError('INVALID_PATH', '不支持盘符相对路径，请传入完整绝对路径或工作区相对路径。', normalizedInput);
  }

  const { roots, appRootDir, explicitWorkspaceRejected } = collectAllowedLocalRoots({
    conversationId,
    workspaceRoot,
    appDataDir,
    allowUnboundWorkspaceRoot
  });

  if (roots.length === 0) {
    return makePreviewError('OUT_OF_BOUNDS', '当前会话无合法本机工作区或附件目录边界。', normalizedInput);
  }

  const isAbsInput = isAbsolute(normalizedInput) || /^[A-Za-z]:[\\/]/.test(normalizedInput);
  let matchedCandidate = '';
  let matchedRoot = null;

  if (isAbsInput) {
    const absCandidate = resolve(normalizedInput);
    const lexicalRoot = roots.find(
      (r) => isPathInsideDirectory(r.dir, absCandidate) || isPathInsideDirectory(r.rawDir, absCandidate)
    );
    if (!lexicalRoot) {
      return makePreviewError('OUT_OF_BOUNDS', '文件路径超出工作区及会话附件白名单边界。', absCandidate);
    }
    matchedCandidate = absCandidate;
    matchedRoot = lexicalRoot;
  } else {
    if (explicitWorkspaceRejected) {
      return makePreviewError('OUT_OF_BOUNDS', '工作区路径不在当前会话允许的本地边界内。', normalizedInput);
    }
    // 相对路径优先在工作区根内尝试，未命中时再试会话附件目录（若词法阶段即穿越出当前根则立即拒绝）
    const wsRoots = roots.filter((r) => r.kind === 'workspace');
    const brainRoots = roots.filter((r) => r.kind === 'brain');
    const orderedRoots = [...wsRoots, ...brainRoots];

    for (const r of orderedRoots) {
      const relCandidate = resolve(r.dir, normalizedInput);
      if (!isPathInsideDirectory(r.dir, relCandidate)) {
        return makePreviewError('OUT_OF_BOUNDS', '相对路径存在越界目录穿越。', normalizedInput);
      }
      if (!matchedCandidate) {
        matchedCandidate = relCandidate;
        matchedRoot = r;
      }
      if (existsSync(relCandidate)) {
        matchedCandidate = relCandidate;
        matchedRoot = r;
        break;
      }
    }
  }

  if (!matchedCandidate || !matchedRoot) {
    return makePreviewError('OUT_OF_BOUNDS', '文件路径不在允许的根目录范围内。', normalizedInput);
  }

  const realTarget = resolveRealPathWithAncestor(matchedCandidate);
  if (!realTarget || !roots.some((r) => isPathInsideDirectory(r.dir, realTarget))) {
    return makePreviewError('OUT_OF_BOUNDS', '目标真实路径通过符号链接逃逸出安全边界。', matchedCandidate);
  }

  let st;
  try {
    st = statSync(realTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return makePreviewError('NOT_FOUND', '目标文件不存在。', matchedCandidate);
    }
    return makePreviewError('NOT_FOUND', '目标文件无法访问。', matchedCandidate);
  }

  if (!st.isFile()) {
    return makePreviewError('INVALID_PATH', '预览目标必须是普通文件而非目录。', matchedCandidate);
  }

  const wsRootPath = matchedRoot.kind === 'workspace'
    ? matchedRoot.dir
    : (roots.find((r) => r.kind === 'workspace')?.dir || '');
  const displayPath = formatDisplayPath(realTarget, wsRootPath, appRootDir, conversationId);
  const fileName = basename(realTarget) || realTarget;
  const ext = extname(realTarget).toLowerCase();
  const cleanRealPath = realTarget.replace(/\\/g, '/');

  // 图片分支
  if (IMAGE_MIME_BY_EXT.has(ext)) {
    const mimeType = IMAGE_MIME_BY_EXT.get(ext);
    if (st.size > MAX_PREVIEW_IMAGE_BYTES) {
      return {
        schemaVersion: INSIGHTS_SCHEMA_VERSION,
        ok: false,
        error: `图片大小超出 ${Math.round(MAX_PREVIEW_IMAGE_BYTES / (1024 * 1024))}MB 上限。`,
        code: 'TOO_LARGE',
        path: cleanRealPath,
        displayPath,
        name: fileName,
        kind: 'image',
        language: ext.slice(1),
        mimeType,
        bytes: st.size,
        truncated: false
      };
    }

    try {
      const buf = readFileSync(realTarget);
      return {
        schemaVersion: INSIGHTS_SCHEMA_VERSION,
        ok: true,
        path: cleanRealPath,
        displayPath,
        name: fileName,
        kind: 'image',
        language: ext.slice(1),
        mimeType,
        bytes: buf.length,
        truncated: false,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`
      };
    } catch {
      return makePreviewError('NOT_FOUND', '读取图片文件失败。', realTarget);
    }
  }

  // 非图片二进制扩展名阻断
  if (KNOWN_BINARY_EXTS.has(ext)) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: '暂不支持预览二进制文件。',
      code: 'BINARY_UNSUPPORTED',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: 'text',
      language: 'binary',
      mimeType: 'application/octet-stream',
      bytes: st.size,
      truncated: false
    };
  }

  if (st.size > MAX_PREVIEW_FILE_BYTES) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: `文件体积超出 ${Math.round(MAX_PREVIEW_FILE_BYTES / 1024)}KB 预览上限。`,
      code: 'TOO_LARGE',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: MARKDOWN_EXTS.has(ext) ? 'markdown' : (CODE_LANG_BY_EXT.has(ext) ? 'code' : 'text'),
      language: MARKDOWN_EXTS.has(ext) ? 'md' : (CODE_LANG_BY_EXT.get(ext) || 'text'),
      mimeType: 'text/plain; charset=utf-8',
      bytes: st.size,
      truncated: false
    };
  }

  let buf;
  try {
    buf = readFileSync(realTarget);
  } catch {
    return makePreviewError('NOT_FOUND', '读取文件失败。', realTarget);
  }

  if (buf.includes(0)) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: '检测到二进制空字节，不支持文本预览。',
      code: 'BINARY_UNSUPPORTED',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: 'text',
      language: 'binary',
      mimeType: 'application/octet-stream',
      bytes: buf.length,
      truncated: false
    };
  }

  const content = buf.toString('utf8');
  const isMarkdown = MARKDOWN_EXTS.has(ext);
  const codeLang = CODE_LANG_BY_EXT.get(ext);
  const kind = isMarkdown ? 'markdown' : (codeLang ? 'code' : 'text');
  const language = isMarkdown ? 'md' : (codeLang || 'text');
  const mimeType = isMarkdown ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8';
  const lineCount = content ? content.split(/\r?\n/).length : 0;

  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    ok: true,
    path: cleanRealPath,
    displayPath,
    name: fileName,
    kind,
    language,
    mimeType,
    bytes: buf.length,
    truncated: false,
    content,
    lineCount
  };
}

function buildEmptySessionDeltaResponse(conversationId = '') {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    conversationId: String(conversationId || ''),
    seq: null,
    baseSeq: null,
    approximate: false,
    totalTokens: 0,
    baseTotalTokens: 0,
    tokenUp: 0,
    tokenDown: 0,
    netDeltaTokens: 0,
    snapshotSteps: [],
    addedSteps: [],
    removedSteps: [],
    categoryDiffs: []
  };
}

/**
 * 基于步骤序列与压缩边界还原任意 seq 时刻的窗口快照，并与推导或指定的 baseSeq 对比增量与分类差异
 */
export function readSessionDelta(
  conversationId,
  { seq = null, baseSeq = null, baseMode = 'turn', maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, dataDir, appDataDir } = {}
) {
  if (!isSafeConversationId(conversationId)) {
    return buildEmptySessionDeltaResponse(conversationId);
  }

  const rawMaxBytes = Number(maxResponseBytes);
  const safeMaxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024
    ? Math.floor(rawMaxBytes)
    : DEFAULT_MAX_RESPONSE_BYTES;
  const safeBaseMode = DELTA_BASE_MODES.includes(baseMode) ? baseMode : 'turn';
  const fullRes = readFullSessionDetail(conversationId, {
    dataDir,
    appDataDir,
    granularity: 'step'
  });
  if (!fullRes || !fullRes.full || !fullRes.full.found) {
    return buildEmptySessionDeltaResponse(conversationId);
  }

  const full = fullRes.full;
  const allSteps = Array.isArray(full.steps) ? full.steps : [];
  const stepTimeline = Array.isArray(full.timeline) ? full.timeline : [];
  const compactionSteps = new Set();
  for (const s of allSteps) {
    if (s.stepType === 'CHECKPOINT' || s.stepType === 'COMPACTION' || s.stepType === 'SUMMARY') {
      compactionSteps.add(s.stepIndex);
    }
  }
  for (const ev of full.events || []) {
    if (ev.type === 'compaction' && Number.isInteger(ev.stepIndex)) {
      compactionSteps.add(ev.stepIndex);
    }
  }

  let targetSeq = null;
  if (seq !== null && seq !== undefined && typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
    targetSeq = Math.trunc(seq);
  } else if (allSteps.length > 0) {
    targetSeq = allSteps[allSteps.length - 1].stepIndex;
  }

  let resolvedBaseSeq = null;
  if (baseSeq !== null && baseSeq !== undefined && typeof baseSeq === 'number' && Number.isFinite(baseSeq) && baseSeq >= 0) {
    resolvedBaseSeq = Math.trunc(baseSeq);
  } else if (targetSeq !== null && allSteps.length > 0) {
    if (safeBaseMode === 'step') {
      const requestSeqSet = new Set();
      for (const pt of stepTimeline) {
        if (Number.isInteger(pt.stepIndex) && pt.stepIndex < targetSeq) {
          requestSeqSet.add(pt.stepIndex);
        }
      }
      for (const s of allSteps) {
        if (s.stepType === 'PLANNER_RESPONSE' && s.stepIndex < targetSeq) {
          requestSeqSet.add(s.stepIndex);
        }
      }
      if (requestSeqSet.size > 0) {
        const sortedReqs = [...requestSeqSet].sort((a, b) => a - b);
        resolvedBaseSeq = sortedReqs[sortedReqs.length - 1];
      } else {
        const prevSteps = allSteps.filter((s) => s.stepIndex < targetSeq);
        resolvedBaseSeq = prevSteps.length > 0 ? prevSteps[prevSteps.length - 1].stepIndex : null;
      }
    } else {
      let targetStep = null;
      for (const s of allSteps) {
        if (s.stepIndex <= targetSeq) targetStep = s;
        else break;
      }
      const targetTurn = targetStep ? targetStep.turnIndex : 0;
      const prevTurnSteps = allSteps.filter((s) => s.stepIndex < targetSeq && s.turnIndex < targetTurn);
      if (prevTurnSteps.length > 0) {
        resolvedBaseSeq = prevTurnSteps[prevTurnSteps.length - 1].stepIndex;
      } else {
        const curTurnSteps = allSteps.filter((s) => s.turnIndex === targetTurn && s.stepIndex <= targetSeq);
        if (curTurnSteps.length > 1 && targetSeq > curTurnSteps[0].stepIndex) {
          resolvedBaseSeq = curTurnSteps[0].stepIndex;
        }
      }
    }
  }

  const assembleSnapshotAt = (seqBound) => {
    if (seqBound === null || seqBound === undefined) return [];
    const eligible = allSteps.filter((s) => s.stepIndex <= seqBound);
    let lastCompactionPos = -1;
    for (let i = eligible.length - 1; i >= 0; i--) {
      if (compactionSteps.has(eligible[i].stepIndex)) {
        lastCompactionPos = i;
        break;
      }
    }
    return lastCompactionPos >= 0 ? eligible.slice(lastCompactionPos) : eligible;
  };

  const snapshotSteps = assembleSnapshotAt(targetSeq);
  const baseSnapshotSteps = assembleSnapshotAt(resolvedBaseSeq);

  const baseIdxSet = new Set(baseSnapshotSteps.map((s) => s.stepIndex));
  const targetIdxSet = new Set(snapshotSteps.map((s) => s.stepIndex));
  const addedSteps = snapshotSteps.filter((s) => !baseIdxSet.has(s.stepIndex));
  const removedSteps = baseSnapshotSteps.filter((s) => !targetIdxSet.has(s.stepIndex));

  const contentCategories = CONTEXT_CATEGORY_META.filter((m) => m.key !== 'free');
  const validCatKeys = new Set(contentCategories.map((m) => m.key));
  const resolveStepCat = (step) => (validCatKeys.has(step.category) ? step.category : 'system');

  const tokensByCat = {};
  const baseTokensByCat = {};
  const addedCountByCat = {};
  const removedCountByCat = {};

  let totalTokens = 0;
  let baseTotalTokens = 0;
  let tokenUp = 0;
  let tokenDown = 0;

  for (const s of snapshotSteps) {
    const k = resolveStepCat(s);
    const tok = toSafeNonNegInt(s.estimatedTokens);
    tokensByCat[k] = (tokensByCat[k] || 0) + tok;
    totalTokens += tok;
  }
  for (const s of baseSnapshotSteps) {
    const k = resolveStepCat(s);
    const tok = toSafeNonNegInt(s.estimatedTokens);
    baseTokensByCat[k] = (baseTokensByCat[k] || 0) + tok;
    baseTotalTokens += tok;
  }
  for (const s of addedSteps) {
    const k = resolveStepCat(s);
    const tok = toSafeNonNegInt(s.estimatedTokens);
    addedCountByCat[k] = (addedCountByCat[k] || 0) + 1;
    tokenUp += tok;
  }
  for (const s of removedSteps) {
    const k = resolveStepCat(s);
    const tok = toSafeNonNegInt(s.estimatedTokens);
    removedCountByCat[k] = (removedCountByCat[k] || 0) + 1;
    tokenDown += tok;
  }

  const categoryDiffs = contentCategories.map((m) => {
    const tokens = tokensByCat[m.key] || 0;
    const baseTokens = baseTokensByCat[m.key] || 0;
    return {
      key: m.key,
      label: m.label,
      tokens,
      baseTokens,
      deltaTokens: tokens - baseTokens,
      addedCount: addedCountByCat[m.key] || 0,
      removedCount: removedCountByCat[m.key] || 0
    };
  });

  const approximate = Boolean(
    !full.available?.hasTranscript ||
    snapshotSteps.some((s) => s.hasTruncatedContent) ||
    baseSnapshotSteps.some((s) => s.hasTruncatedContent)
  );

  const result = {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: true,
    conversationId,
    seq: targetSeq,
    baseSeq: resolvedBaseSeq,
    approximate,
    totalTokens,
    baseTotalTokens,
    tokenUp,
    tokenDown,
    netDeltaTokens: tokenUp - tokenDown,
    snapshotSteps,
    addedSteps,
    removedSteps,
    categoryDiffs
  };

  const measureDelta = () => Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (measureDelta() > safeMaxBytes) {
    result.approximate = true;
    const slimStepPreview = (s) => (
      typeof s.preview === 'string' && s.preview.length > 64
        ? { ...s, preview: truncateInlineText(s.preview, 64) }
        : { ...s }
    );
    result.snapshotSteps = result.snapshotSteps.map(slimStepPreview);
    result.addedSteps = result.addedSteps.map(slimStepPreview);
    result.removedSteps = result.removedSteps.map(slimStepPreview);

    while (result.snapshotSteps.length > 0 && measureDelta() > safeMaxBytes) {
      const nextLen = result.snapshotSteps.length <= 1 ? 0 : Math.floor(result.snapshotSteps.length / 2);
      result.snapshotSteps = nextLen > 0 ? result.snapshotSteps.slice(-nextLen) : [];
    }
    while ((result.addedSteps.length > 0 || result.removedSteps.length > 0) && measureDelta() > safeMaxBytes) {
      if (result.addedSteps.length >= result.removedSteps.length && result.addedSteps.length > 0) {
        const nextLen = result.addedSteps.length <= 1 ? 0 : Math.floor(result.addedSteps.length / 2);
        result.addedSteps = nextLen > 0 ? result.addedSteps.slice(-nextLen) : [];
      } else if (result.removedSteps.length > 0) {
        const nextLen = result.removedSteps.length <= 1 ? 0 : Math.floor(result.removedSteps.length / 2);
        result.removedSteps = nextLen > 0 ? result.removedSteps.slice(-nextLen) : [];
      }
    }
  }

  return result;
}

/**
 * 基于全量会话缓存按 beforeStepIndex 游标向更早历史分页读取 steps / events / files / commands
 */
export function readSessionHistory(
  conversationId,
  { part = 'steps', beforeStepIndex = null, limit = 200, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, dataDir, appDataDir } = {}
) {
  const safePart = SESSION_HISTORY_PARTS.includes(part) ? part : 'steps';
  const safeLimit = clampInt(limit, 200, 1, 1000);
  const rawMaxBytes = Number(maxResponseBytes);
  const safeMaxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024
    ? Math.floor(rawMaxBytes)
    : DEFAULT_MAX_RESPONSE_BYTES;
  const hasCursor = (
    beforeStepIndex !== null &&
    beforeStepIndex !== undefined &&
    typeof beforeStepIndex !== 'boolean' &&
    String(beforeStepIndex).trim() !== '' &&
    Number.isFinite(Number(beforeStepIndex))
  );
  const cursorBound = hasCursor ? Math.trunc(Number(beforeStepIndex)) : null;

  const empty = {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    conversationId: String(conversationId || ''),
    part: safePart,
    total: 0,
    hasMore: false,
    nextBeforeStepIndex: null,
    items: []
  };

  if (!isSafeConversationId(conversationId)) {
    return empty;
  }

  const fullRes = readFullSessionDetail(conversationId, {
    dataDir,
    appDataDir,
    granularity: 'step'
  });
  if (!fullRes || !fullRes.full || !fullRes.full.found) {
    return empty;
  }

  const full = fullRes.full;
  let rows = [];
  let cursorOf = (item) => item?.stepIndex ?? -1;

  if (safePart === 'steps') {
    rows = Array.isArray(full.steps) ? full.steps : [];
    cursorOf = (item) => item.stepIndex;
  } else if (safePart === 'events') {
    rows = [...(full.events || [])].sort((a, b) => (
      ((typeof a.stepIndex === 'number' ? a.stepIndex : -1) - (typeof b.stepIndex === 'number' ? b.stepIndex : -1)) ||
      ((a.tsMs ?? 0) - (b.tsMs ?? 0))
    ));
    cursorOf = (item) => (typeof item.stepIndex === 'number' ? item.stepIndex : -1);
  } else if (safePart === 'files') {
    rows = [...(full.fileActivity || [])].sort((a, b) => (
      (a.lastStepIndex - b.lastStepIndex) ||
      String(a.displayPath || '').localeCompare(String(b.displayPath || ''))
    ));
    cursorOf = (item) => item.lastStepIndex;
  } else if (safePart === 'commands') {
    rows = [...(full.commandActivity?.executions || [])].sort((a, b) => (
      (a.stepIndex - b.stepIndex) ||
      ((a.tsMs ?? 0) - (b.tsMs ?? 0))
    ));
    cursorOf = (item) => item.stepIndex;
  }

  let end = rows.length;
  if (cursorBound !== null) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cursorOf(rows[mid]) < cursorBound) lo = mid + 1;
      else hi = mid;
    }
    end = lo;
  }

  let start = Math.max(0, end - safeLimit);
  while (start > 0 && cursorOf(rows[start - 1]) === cursorOf(rows[start])) {
    start -= 1;
  }

  const buildHistoryPayload = (curStart, curItems) => {
    const hasMore = curStart > 0;
    const nextBeforeStepIndex = hasMore && curItems.length > 0 ? cursorOf(curItems[0]) : null;
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      conversationId,
      part: safePart,
      total: rows.length,
      hasMore,
      nextBeforeStepIndex,
      items: curItems
    };
  };

  const measureHistoryBytes = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');

  let items = rows.slice(start, end);
  let payload = buildHistoryPayload(start, items);

  if (measureHistoryBytes(payload) > safeMaxBytes && items.length > 0) {
    // 1. 若窗口包含多个游标分组，按 groupStarts 边界前推 start 缩窄当前页（绝不破坏游标边界且不返回空集）
    const groupStarts = [start];
    for (let idx = start + 1; idx < end; idx++) {
      if (cursorOf(rows[idx]) !== cursorOf(rows[idx - 1])) {
        groupStarts.push(idx);
      }
    }
    if (groupStarts.length > 1) {
      let lo = 0;
      let hi = groupStarts.length - 1;
      let chosen = hi;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidateStart = groupStarts[mid];
        const candidatePayload = buildHistoryPayload(candidateStart, rows.slice(candidateStart, end));
        if (measureHistoryBytes(candidatePayload) <= safeMaxBytes) {
          chosen = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      start = groupStarts[chosen];
      items = rows.slice(start, end);
      payload = buildHistoryPayload(start, items);
    }

    // 2. 单组或单条仍超限时，在克隆副本上渐进精简大字段（严禁原地修改缓存对象）
    if (measureHistoryBytes(payload) > safeMaxBytes) {
      items = items.map((item) => ({ ...item }));
      payload = buildHistoryPayload(start, items);

      if (safePart === 'files') {
        for (const f of items) {
          if (Array.isArray(f.operations) && f.operations.length > 5) {
            f.operations = f.operations.slice(-5);
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const f of items) {
            if (Array.isArray(f.operations) && f.operations.length > 0) f.operations = [];
          }
        }
      } else if (safePart === 'commands') {
        for (const c of items) {
          if (typeof c.outputPreview === 'string' && c.outputPreview.length > 128) {
            c.outputPreview = c.outputPreview.slice(0, 128);
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const c of items) c.outputPreview = '';
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const c of items) {
            if (typeof c.command === 'string' && c.command.length > 256) {
              c.command = c.command.slice(0, 256);
            }
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const c of items) {
            if (typeof c.command === 'string' && c.command.length > 64) {
              c.command = c.command.slice(0, 64);
            }
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const c of items) c.command = '';
        }
      } else if (safePart === 'steps') {
        for (const s of items) {
          if (typeof s.preview === 'string' && s.preview.length > 64) {
            s.preview = truncateInlineText(s.preview, 64);
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const s of items) s.preview = '';
        }
      } else if (safePart === 'events') {
        for (const ev of items) {
          if (ev.attribution && Array.isArray(ev.attribution.changedFiles) && ev.attribution.changedFiles.length > 0) {
            ev.attribution = { ...ev.attribution, changedFiles: [] };
          }
          if (Array.isArray(ev.changedFiles)) {
            delete ev.changedFiles;
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const ev of items) {
            if (typeof ev.summary === 'string' && ev.summary.length > 64) {
              ev.summary = truncateInlineText(ev.summary, 64);
            }
          }
        }
        if (measureHistoryBytes(payload) > safeMaxBytes) {
          for (const ev of items) ev.summary = '';
        }
      }
    }
  }

  return payload;
}

/**
 * 返回供右侧 Overview 原生区块使用的轻量单会话上下文构成摘要（按类目分段 + 缓存/费用 + 快捷计数）
 */
export function readSessionOverviewCard(
  conversationId,
  { dataDir, appDataDir } = {}
) {
  const empty = {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    conversationId: String(conversationId || ''),
    usedTokens: 0,
    maxTokens: 0,
    freeTokens: 0,
    fillPct: null,
    cacheHitRatePct: null,
    estimatedCostUsd: 0,
    unexpectedDrops: 0,
    segments: [],
    counts: {
      tools: 0,
      commands: 0,
      skills: 0,
      subagents: 0
    }
  };

  if (!isSafeConversationId(conversationId)) {
    return empty;
  }

  const fullRes = readFullSessionDetail(conversationId, {
    dataDir,
    appDataDir,
    granularity: 'step'
  });
  if (!fullRes || !fullRes.full || !fullRes.full.found) {
    return empty;
  }

  const full = fullRes.full;
  const toolsCount = (full.stats?.toolSummary || []).reduce((acc, item) => acc + toSafeNonNegInt(item.count), 0);
  const commandsCount = toSafeNonNegInt(full.commandActivity?.totalCommands);
  const skillsCount = (full.events || []).filter((e) => e.type === 'skill_load').length;
  const subagentEventCount = (full.events || []).filter((e) => e.type === 'subagent_spawn').length;
  const subagentsCount = Math.max(toSafeNonNegInt(full.meta?.childCount), subagentEventCount);

  const usedTokens = toSafeNonNegInt(full.composition?.authoritativeUsedTokens);
  const maxTokens = toSafeNonNegInt(full.composition?.contextMaxTokens);
  const rawSegments = Array.isArray(full.composition?.segments) ? full.composition.segments : [];
  const freeSeg = rawSegments.find((s) => s && s.key === 'free');
  const freeTokens = freeSeg
    ? toSafeNonNegInt(freeSeg.tokens)
    : (maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : 0);

  const segments = rawSegments
    .filter((s) => s && s.key !== 'free' && toSafeNonNegInt(s.tokens) > 0)
    .map((s) => {
      const item = {
        key: String(s.key || ''),
        label: String(s.label || s.key || ''),
        tone: String(s.tone || 'slate'),
        tokens: toSafeNonNegInt(s.tokens),
        sharePct: Number.isFinite(Number(s.sharePct)) ? Number(Number(s.sharePct).toFixed(1)) : 0
      };
      if (typeof s.detail === 'string' && s.detail) {
        item.detail = s.detail;
      }
      if (Array.isArray(s.children) && s.children.length > 0) {
        item.children = s.children
          .filter((c) => c && toSafeNonNegInt(c.tokens) > 0)
          .map((c) => ({ label: String(c.label || ''), tokens: toSafeNonNegInt(c.tokens) }));
      }
      return item;
    })
    .sort((a, b) => b.tokens - a.tokens);

  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: true,
    conversationId,
    usedTokens,
    maxTokens,
    freeTokens,
    fillPct: full.composition?.fillPct ?? null,
    cacheHitRatePct: full.stats?.cacheHitRatePct ?? null,
    estimatedCostUsd: Number(full.stats?.estimatedCostUsd) || 0,
    unexpectedDrops: toSafeNonNegInt(full.stats?.unexpectedDrops),
    segments,
    counts: {
      tools: toolsCount,
      commands: commandsCount,
      skills: skillsCount,
      subagents: subagentsCount
    }
  };
}
