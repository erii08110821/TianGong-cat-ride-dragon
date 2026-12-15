/**
 * 天工（TianGong）主动演进 SQLite 存储与统一记忆索引（Sidecar / CLI / MCP 共用）
 * - 库路径：<天工目录>/db/evolution.db（Node 内置 node:sqlite DatabaseSync，零第三方依赖；旧插件数据目录的库首次打开时迁入）
 * - 并发协议：Hook 仅追加插件数据目录的 pending-signals.jsonl；Sidecar 为日常写者；MCP 记忆工具按事务写入；
 *   CLI 持 evolution.db.exclusive 时 Sidecar 与 MCP 让步跳过
 * - 库结构 v2：统一记忆索引（project_memories）、触发器（memory_triggers）、证据账本（memory_events）、
 *   修订历史（memory_revisions）、提炼报告（evolve_runs / evolve_decisions）与 FTS5 trigram 检索（memories_fts）
 * - 全链路 Fail-Open、UTF-8 无 BOM、所有函数内连接均在 finally 释放，不泄漏句柄
 */

import { readVerificationScope, verificationSql } from './verification-scope.mjs';
import { recoveryJournal } from './correction-journal.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { sharedMemoryTitle } from './repo-memory-key.mjs';
import { isBroadCommandPattern } from './memory-delivery-format.mjs';
import { hasInboxFileIntent } from './inbox-file-intent.mjs';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  atomicWriteFileSync,
  isPidAlive,
  readFileSyncWithRetry,
  sleepSyncMs,
  withFileLockSync
} from './atomic-fs.mjs';
import { classifyErrorCategory, isNoiseErrorCategory } from './error-fingerprint.mjs';
import { noiseEditSql } from './evolution-noise.mjs';
import { normalizeApprovedGuard } from './command-guard-permit.mjs';
import { normalizeGuardPatterns } from './command-guard.mjs';
import { validateRulePatchDraft } from './rule-patch-files.mjs';
import {
  CLAUDE_TRIGGER_VERSION, hasLegacyClaudeTriggers, invalidateLegacyClaudeTriggers, isClaudeDerivedTrigger
} from './claude-trigger-migration.mjs';
import { appendEvent } from './events.mjs';
import { publishExternalDeliveryIds, revokeExternalDeliveryIds } from './external-delivery-state.mjs';
import { getHomeEvolutionDbPath, getLegacyEvolutionDbPath, resolveEvolutionDbLocation } from './evolution-db-location.mjs';
import {
  compareMemoryDeliveryPriority,
  DEFAULT_MEMORY_TIER,
  EVOLUTION_DB_SCHEMA_VERSION,
  EVOLUTION_SCHEMA_VERSION,
  EVOLVE_SIGNAL_TYPES,
  EXTERNAL_MEMORY_STATES,
  GLOBAL_MEMORY_INDEX_KEY,
  INBOX_STATUSES,
  INBOX_TARGET_KINDS,
  MAX_INDEX_BODY_CHARS,
  MAX_INDEX_GUIDANCE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES,
  MAX_MEMORY_TRIGGER_VALUE_CHARS,
  MAX_PENDING_SIGNALS_FILE_BYTES,
  MAX_PENDING_SIGNALS_READ_BYTES,
  MAX_SIGNAL_LINE_BYTES,
  MAX_SIGNALS_PER_WORKSPACE,
  MEMORY_GOVERNANCE,
  MEMORY_HEALTH_STATES,
  MEMORY_SCOPES,
  MEMORY_SOURCE_TYPES,
  MEMORY_STATUSES,
  MEMORY_TIERS,
  MEMORY_TRIGGER_KINDS,
  MEMORY_TYPES,
  SIGNAL_RETENTION_DAYS
} from './evolution-contract.mjs';
import {
  computeSignalUid,
  getPendingSignalsPath,
  resolvePluginDataDir
} from './friction-log.mjs';
import {
  findContextualTriggerCredentials, findCredentials, findTriggerCredentials, redactCredentials, redactCredentialsDeep
} from './privacy-redact.mjs';
import {
  compactDatabase,
  dropContextualTriggerRows,
  optimizeFtsTable,
  redactDatabaseSecrets,
  checkDatabasePaths,
  requirePlainPath,
  scanDatabaseFamily,
  scanFileBytes
} from './secret-scan.mjs';
import { getRepoTiangongPath } from './repo-tiangong.mjs';
import {
  assertManagedFile,
  findProjectMemoryDir,
  listProjectMemoryDirs,
  resolveProjectMemoryDir,
  resolveTiangongHomeForData,
  unsafeMemoryPath
} from './tiangong-home.mjs';

export const EXCLUSIVE_LOCK_STALE_MS = 10 * 60 * 1000;
const LOCK_EVENT_THROTTLE_MS = 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MAX_BUSY_RETRIES = 6;
const MAX_INDEX_CACHE_ENTRIES = 256;
const PENDING_HEAD_SAMPLE_BYTES = 64;
const VALID_MEMORY_SCOPES = new Set(MEMORY_SCOPES);
const VALID_MEMORY_SOURCES = new Set(MEMORY_SOURCE_TYPES);
const VALID_MEMORY_STATUSES = new Set(MEMORY_STATUSES);
const VALID_MEMORY_TYPES = new Set(MEMORY_TYPES);
const VALID_MEMORY_TIERS = new Set(MEMORY_TIERS);
const VALID_MEMORY_HEALTH = new Set(MEMORY_HEALTH_STATES);
const VALID_MEMORY_GOVERNANCE = new Set(MEMORY_GOVERNANCE);
const VALID_TRIGGER_KINDS = new Set(MEMORY_TRIGGER_KINDS);
const VALID_EXTERNAL_STATES = new Set(EXTERNAL_MEMORY_STATES);
const VALID_INBOX_TARGETS = new Set(INBOX_TARGET_KINDS);
const VALID_INBOX_STATUSES = new Set(INBOX_STATUSES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
const MAX_TRIGGERS_PER_KIND = 24;

// 独占锁让步审计事件节流表（按数据目录每小时最多记 1 条）
const lastExclusiveSkipEventByDir = new Map();
// memory-index.json 进程内读缓存（按文件规范路径 + mtime/size/ino 缓存）
const memoryIndexCache = new Map();
// workspace.json 进程内写去重缓存（键为文件路径，值为 `${workspaceRoot}\0${name}`）
const workspaceMetaWriteCache = new Map();
// 已确认 FTS5 可用性的库路径缓存
const ftsAvailabilityByDb = new Map();
const MAX_WORKSPACE_META_BYTES = 16 * 1024;
const MAX_WORKSPACE_META_CACHE_ENTRIES = 256;

function resolveDataDirArg(dataDirOrOpts) {
  if (typeof dataDirOrOpts === 'string' && dataDirOrOpts.trim()) {
    return dataDirOrOpts.trim();
  }
  return resolvePluginDataDir(dataDirOrOpts);
}

// 与线索入队共用同一摘要口径，旧队列补录时同样保持去重键和关联。
function safeIdentifier(value) {
  const raw = String(value ?? '').trim();
  return raw && findCredentials(raw).length ? createHash('sha256').update(raw).digest('hex').slice(0, 24) : raw;
}

function sanitizeWorkspaceSegment(workspaceHash) {
  const raw = safeIdentifier(workspaceHash);
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || /[\\/:*?"<>|\x00]/.test(raw)) {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'default';
  }
  return raw;
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function safeTruncateChars(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  let end = maxChars;
  if (end > 0 && end < str.length) {
    const prev = str.charCodeAt(end - 1);
    const curr = str.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return str.slice(0, Math.max(0, end)).trimEnd();
}

function safeParseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeParseJsonArray(raw) {
  const parsed = safeParseJson(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

function safeParseJsonObject(raw) {
  const parsed = safeParseJson(raw, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function normalizeStringArrayUnique(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function cleanHosts(raw) {
  return normalizeStringArrayUnique(raw).filter((host) => !unsafeMemoryPath(host)).slice(0, 8);
}

function mergeStringArraysUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const clean = String(item ?? '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function getAnchorDedupeKey(anchor) {
  if (anchor === null || anchor === undefined) return '';
  if (typeof anchor === 'string') {
    const clean = anchor.trim();
    return clean ? `s:${clean}` : '';
  }
  if (typeof anchor === 'object' && !Array.isArray(anchor)) {
    if (typeof anchor.pkg === 'string' && anchor.pkg.trim()) {
      return `pkg:${anchor.pkg.trim()}`;
    }
    if (typeof anchor.file === 'string' && anchor.file.trim()) {
      const line = Number.isFinite(Number(anchor.line)) ? Math.trunc(Number(anchor.line)) : 0;
      const snippet = String(anchor.snippet ?? '').trim();
      return `f:${anchor.file.trim()}:${line}:${snippet}`;
    }
    try {
      return `o:${JSON.stringify(sanitizePlainObject(anchor))}`;
    } catch {
      return '';
    }
  }
  return '';
}

function mergeCodeAnchorsUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      // 锚点会用于实际文件查询，含凭据时不能把占位符作为文件或包名。
      if (unsafeMemoryPath(typeof item === 'string' ? item : item?.file) || unsafeMemoryPath(item?.pkg)) continue;
      const key = getAnchorDedupeKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(typeof item === 'object' && item !== null ? redactCredentialsDeep(sanitizePlainObject(item)).value : String(item).trim());
    }
  }
  return out;
}

function mergeEvidenceObjects(prevRaw, nextRaw) {
  const prev = sanitizePlainObject(prevRaw);
  const next = sanitizePlainObject(nextRaw);
  const merged = { ...prev };

  for (const [k, v] of Object.entries(next)) {
    if (k === 'count') continue;
    if (Array.isArray(v)) {
      // 待审提案反复合并时证据数组只保留最近 50 项，防止无限增长
      merged[k] = mergeStringArraysUnique(Array.isArray(prev[k]) ? prev[k] : [], v).slice(-50);
    } else if (v && typeof v === 'object') {
      const prevSub = prev[k] && typeof prev[k] === 'object' && !Array.isArray(prev[k]) ? prev[k] : {};
      merged[k] = { ...prevSub, ...sanitizePlainObject(v) };
    } else {
      merged[k] = v;
    }
  }

  const hasPrevCount = Number.isFinite(Number(prev.count));
  const hasNextCount = Number.isFinite(Number(next.count));
  if (hasPrevCount || hasNextCount) {
    const pCount = hasPrevCount ? Math.max(0, Math.trunc(Number(prev.count))) : 1;
    const nCount = hasNextCount ? Math.max(0, Math.trunc(Number(next.count))) : 1;
    merged.count = pCount + nCount;
  }
  return merged;
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.errstr || '').toUpperCase();
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || code.includes('SQLITE_BUSY');
}

function runWithBusyRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
        sleepSyncMs(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function setMemoryIndexCacheEntry(filePath, entry) {
  if (!memoryIndexCache.has(filePath) && memoryIndexCache.size >= MAX_INDEX_CACHE_ENTRIES) {
    const oldestKey = memoryIndexCache.keys().next().value;
    if (oldestKey !== undefined) memoryIndexCache.delete(oldestKey);
  }
  memoryIndexCache.set(filePath, entry);
}

function cloneIndexEntry(e) {
  return {
    id: Number(e.id),
    scope: String(e.scope || ''),
    stackTag: String(e.stackTag || ''),
    memoryType: String(e.memoryType || 'lesson'),
    category: String(e.category || ''),
    tier: String(e.tier || DEFAULT_MEMORY_TIER),
    ...(e.tier === 'T3' && e.guard ? { guard: normalizeApprovedGuard(e.guard) } : {}),
    health: pickEnum(e.health, VALID_MEMORY_HEALTH, 'observing'),
    rankScore: Number(e.rankScore || 0),
    lastUsedMs: Number(e.lastUsedMs ?? e.lastHitMs ?? 0),
    pinned: Boolean(e.pinned),
    title: String(e.title || ''),
    description: String(e.description || ''),
    guidance: String(e.guidance || ''),
    bodyFull: String(e.bodyFull || ''),
    howToApply: String(e.howToApply || ''),
    hosts: Array.isArray(e.hosts) ? e.hosts.map((h) => String(h)) : [],
    filePath: String(e.filePath || ''),
    sourceRef: String(e.sourceRef || ''),
    sourceType: String(e.sourceType || 'native'),
    pathGlobs: Array.isArray(e.pathGlobs) ? e.pathGlobs.map((g) => String(g)) : [],
    errorHashes: Array.isArray(e.errorHashes) ? e.errorHashes.map((h) => String(h)) : [],
    errorCategories: Array.isArray(e.errorCategories) ? e.errorCategories.map((c) => String(c)) : [],
    commands: Array.isArray(e.commands) ? e.commands.map((c) => String(c)) : [],
    behaviors: Array.isArray(e.behaviors) ? e.behaviors.map((b) => String(b)) : [],
    keywords: Array.isArray(e.keywords) ? e.keywords.map((k) => String(k)) : [],
    lastHitMs: Number(e.lastHitMs || 0),
    updatedMs: Number(e.updatedMs || 0)
  };
}

function cloneMemoryIndex(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    schemaVersion: Number(index.schemaVersion || EVOLUTION_SCHEMA_VERSION),
    generatedMs: Number(index.generatedMs || 0),
    workspaceHash: String(index.workspaceHash || ''),
    ...(Array.isArray(index.stackTags) ? { stackTags: index.stackTags.slice() } : {}),
    entries: Array.isArray(index.entries) ? index.entries.map(cloneIndexEntry) : []
  };
}

// 最后一条技术栈记忆降到 T0 后索引可为空，不能因此丢掉撤销时所需的适用工作区。
export function memoryIndexStackTags(index) {
  const tags = Array.isArray(index?.stackTags) ? index.stackTags :
    (index?.entries || []).filter(e => e.scope === 'stack' && e.stackTag).map(e => e.stackTag);
  return [...new Set(tags.filter(t => typeof t === 'string' && t && !unsafeMemoryPath(t)))];
}

// =============================================================================
// 1. 路径契约
// =============================================================================

/**
 * 获取主动演进数据库文件路径：<天工目录>/db/evolution.db（旧插件数据目录的库在首次解析时迁入；迁移失败回退旧库）
 */
export function getEvolutionDbPath(dataDir) {
  return resolveEvolutionDbLocation(dataDir).path;
}

/**
 * 获取 CLI 独占写锁文件路径：与 evolution.db 同目录的 evolution.db.exclusive
 */
export function getExclusiveLockPath(dataDir) {
  return `${getEvolutionDbPath(dataDir)}.exclusive`;
}

/**
 * 获取 pending-signals.jsonl 归并游标文件路径：${PLUGIN_DATA}/pending-signals.offset.json（宿主运行状态）
 */
export function getPendingOffsetPath(dataDir) {
  return join(resolveDataDirArg(dataDir), 'pending-signals.offset.json');
}

/**
 * 获取工作区记忆送达索引缓存路径：${PLUGIN_DATA}/projects/<workspaceHash>/memory-index.json（宿主侧送达缓存，Hook 只读）
 */
export function getMemoryIndexPath(workspaceHash, dataDir) {
  const safeWs = sanitizeWorkspaceSegment(workspaceHash);
  return join(resolveDataDirArg(dataDir), 'projects', safeWs, 'memory-index.json');
}

/**
 * 获取工作区元信息文件路径：<天工目录>/memory/projects/<名称>-<哈希8位>/workspace.json（不存在时返回预期路径）
 */
export function getWorkspaceMetaPath(workspaceHash, dataDir, { workspaceRoot = '', name = '' } = {}) {
  const dir = resolveProjectMemoryDir(workspaceHash, {
    workspaceRoot,
    name,
    create: false,
    tiangongHome: resolveTiangongHomeForData(dataDir)
  });
  return dir ? join(dir, 'workspace.json') : '';
}

/**
 * 记录工作区哈希与项目名/根路径的映射（写入项目记忆目录的 workspace.json；幂等原子写、零 BOM、仅接受绝对路径，Fail-Open）
 */
export function recordWorkspaceMeta(
  workspaceHash,
  { workspaceRoot = '', name = '', lastEvolveReviewMs, dataDir, now = Date.now() } = {}
) {
  try {
    const wsHash = safeIdentifier(workspaceHash);
    const rawRoot = String(workspaceRoot ?? '').trim();
    if (!wsHash || !rawRoot || !isAbsolute(rawRoot)) return false;
    const cleanRoot = unsafeMemoryPath(rawRoot) ? '' : rawRoot;
    const rawName = String(name ?? '').trim() || basename(cleanRoot.replace(/[\\/]+$/, '')) || cleanRoot;
    const cleanName = !cleanRoot || unsafeMemoryPath(rawName) ? 'workspace' : rawName;
    const tiangongHome = resolveTiangongHomeForData(dataDir);
    const dir = resolveProjectMemoryDir(wsHash, { workspaceRoot: cleanRoot, name: cleanName, create: true, tiangongHome });
    if (!dir || unsafeMemoryPath(dir)) return false;
    const metaPath = join(dir, 'workspace.json');
    const checkMeta = () => assertManagedFile(tiangongHome, metaPath);
    checkMeta();
    const sigBase = `${cleanRoot}\0${cleanName}`;
    const hasReviewUpdate = lastEvolveReviewMs !== undefined && lastEvolveReviewMs !== null;
    const cached = workspaceMetaWriteCache.get(metaPath);
    if (cached && cached.sigBase === sigBase && !hasReviewUpdate) {
      try {
        const st = statSync(metaPath, { bigint: true });
        if (st.isFile() && st.size > 0n && `${st.mtimeNs}:${st.size}:${st.ino}` === cached.stamp) {
          return true;
        }
      } catch {
        // 文件缺失或不可读取时继续重写自愈
      }
    }

    // 未显式更新审阅时间时保留既有值，避免常规登记覆盖掉上次语义提炼审阅记录
    const reviewMs = hasReviewUpdate
      ? normalizeNowMs(lastEvolveReviewMs)
      : Number(readWorkspaceMeta(wsHash, { dataDir })?.lastEvolveReviewMs || 0);

    const payload = {
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      workspaceHash: wsHash,
      workspaceRoot: cleanRoot,
      name: cleanName,
      updatedMs: normalizeNowMs(now),
      ...(reviewMs > 0 ? { lastEvolveReviewMs: reviewMs } : {})
    };
    atomicWriteFileSync(metaPath, JSON.stringify(payload, null, 2) + '\n', { beforeReplace: checkMeta });
    try {
      const st = statSync(metaPath, { bigint: true });
      const stamp = st.isFile() && st.size > 0n ? `${st.mtimeNs}:${st.size}:${st.ino}` : '';
      if (!workspaceMetaWriteCache.has(metaPath) && workspaceMetaWriteCache.size >= MAX_WORKSPACE_META_CACHE_ENTRIES) {
        const oldestKey = workspaceMetaWriteCache.keys().next().value;
        if (oldestKey !== undefined) workspaceMetaWriteCache.delete(oldestKey);
      }
      workspaceMetaWriteCache.set(metaPath, { sigBase, stamp });
    } catch {
      workspaceMetaWriteCache.delete(metaPath);
    }
    return true;
  } catch {
    return false;
  }
}

function readWorkspaceMetaFile(metaPath, fallbackHash, dataDir) {
  let st;
  try {
    assertManagedFile(resolveTiangongHomeForData(dataDir), metaPath);
    st = statSync(metaPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACE_META_BYTES) {
    return null;
  }
  const buf = readFileSyncWithRetry(metaPath, { encoding: null });
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_WORKSPACE_META_BYTES) {
    return null;
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return null;
  }
  const parsed = JSON.parse(buf.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot.trim() : '';
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  const storedHash = typeof parsed.workspaceHash === 'string' ? parsed.workspaceHash.trim() : '';
  const effectiveHash = storedHash || fallbackHash;
  if (!effectiveHash || (!root && !name)) return null;
  return {
    workspaceHash: effectiveHash,
    workspaceRoot: unsafeMemoryPath(root) ? '' : root,
    name: unsafeMemoryPath(root) || unsafeMemoryPath(name) ? 'workspace' : name || basename(root.replace(/[\\/]+$/, '')) || effectiveHash.slice(0, 8),
    updatedMs: Number(parsed.updatedMs || 0),
    lastEvolveReviewMs: Number.isFinite(Number(parsed.lastEvolveReviewMs)) && Number(parsed.lastEvolveReviewMs) > 0
      ? Math.trunc(Number(parsed.lastEvolveReviewMs))
      : 0,
    memoryDir: dirname(metaPath)
  };
}

/**
 * 只读读取单个工作区的元信息（拒绝 BOM 与超限文件，Fail-Open 返回 null）
 */
export function readWorkspaceMeta(workspaceHash, { dataDir } = {}) {
  try {
    const wsHash = String(workspaceHash ?? '').trim();
    if (!wsHash) return null;
    const dir = findProjectMemoryDir(wsHash, { tiangongHome: resolveTiangongHomeForData(dataDir) });
    if (!dir) return null;
    return readWorkspaceMetaFile(join(dir, 'workspace.json'), wsHash, dataDir);
  } catch {
    return null;
  }
}

/**
 * 只读列出天工目录下已登记的全部工作区元信息（按最近更新时间降序，Fail-Open）
 */
export function listRecordedWorkspaceMetas({ dataDir } = {}) {
  try {
    const out = [];
    for (const dir of listProjectMemoryDirs({ tiangongHome: resolveTiangongHomeForData(dataDir) })) {
      let meta = null;
      try {
        meta = readWorkspaceMetaFile(join(dir, 'workspace.json'), '', dataDir);
      } catch {
        meta = null;
      }
      if (meta) out.push(meta);
    }
    out.sort((a, b) => (b.updatedMs - a.updatedMs) || a.workspaceHash.localeCompare(b.workspaceHash));
    return out;
  } catch {
    return [];
  }
}

// =============================================================================
// 2. CLI 独占锁协议（C3）
// =============================================================================

/**
 * 检测 CLI 独占锁是否处于有效占用状态，自动识别已退出 PID 与超 10 分钟陈旧锁
 */
export function isExclusiveLockActive(opts = {}) {
  const { dataDir } = opts && typeof opts === 'object' ? opts : {};
  const lockPath = getExclusiveLockPath(dataDir);
  const hasExplicitNow = Boolean(
    opts &&
    typeof opts === 'object' &&
    Object.prototype.hasOwnProperty.call(opts, 'now') &&
    opts.now !== undefined &&
    Number.isFinite(Number(opts.now))
  );
  const nowMs = hasExplicitNow ? Math.trunc(Number(opts.now)) : Date.now();

  let st;
  try {
    st = requirePlainPath(lockPath, { optional: true });
    if (!st) return { active: false, stale: false };
  } catch {
    return { active: true, stale: false };
  }

  let raw;
  try {
    raw = readFileSyncWithRetry(lockPath);
  } catch {
    return { active: true, stale: false };
  }
  if (raw === null) {
    return { active: false, stale: false };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const ageMs = Date.now() - Number(st.mtimeMs || 0);
    if (ageMs > 5000 || (hasExplicitNow && nowMs - Number(st.mtimeMs || 0) > 5000)) {
      return { active: false, stale: true };
    }
    return { active: true, stale: false };
  }

  const pid = Number(parsed.pid);
  const ts = Number(parsed.ts);
  const wallTs = Number(parsed.wallTs);
  const mtimeMs = Number(st.mtimeMs || 0);
  const holder = {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    ts: Number.isFinite(ts) ? ts : null
  };

  if (!holder.pid || !isPidAlive(holder.pid)) {
    return { active: false, stale: true, holder };
  }

  let timeStale = false;
  if (!hasExplicitNow) {
    timeStale = Date.now() - mtimeMs > EXCLUSIVE_LOCK_STALE_MS;
  } else if (Number.isFinite(wallTs) && Math.abs(mtimeMs - wallTs) < 5000 && Number.isFinite(ts)) {
    // 由 acquireExclusiveLock 以注入逻辑时间创建的锁，mtimeMs 未做回溯修改，按逻辑时间判定是否超期
    timeStale = nowMs - ts > EXCLUSIVE_LOCK_STALE_MS;
  } else {
    timeStale =
      nowMs - mtimeMs > EXCLUSIVE_LOCK_STALE_MS ||
      (Number.isFinite(ts) && nowMs - ts > EXCLUSIVE_LOCK_STALE_MS);
  }

  if (timeStale) {
    return { active: false, stale: true, holder };
  }
  return { active: true, stale: false, holder };
}

function tryCreateExclusiveLockFile(lockPath, payload) {
  requirePlainPath(lockPath, { optional: true });
  const fd = openSync(lockPath, 'wx');
  try {
    writeFileSync(fd, JSON.stringify(payload), 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * 原子获取 CLI 独占写锁（openSync 'wx'）；遇死 PID 或超时陈旧锁时清理并重试一次
 */
export function acquireExclusiveLock({ dataDir, pid = process.pid, now = Date.now() } = {}) {
  const location = resolveEvolutionDbLocation(dataDir);
  const lockPath = location.path + '.exclusive';
  if (location.state === 'legacy_fallback') {
    return { acquired: false, lockPath, pid: null, ts: null, reason: 'legacy_fallback' };
  }
  const safePid = Number.isInteger(Number(pid)) && Number(pid) > 0 ? Math.trunc(Number(pid)) : process.pid;
  const safeTs = normalizeNowMs(now);
  const nonce = `${safePid}-${safeTs}-${randomBytes(4).toString('hex')}`;
  const payload = { pid: safePid, ts: safeTs, wallTs: Date.now(), nonce };

  try {
    requirePlainPath(lockPath, { optional: true });
    mkdirSync(dirname(lockPath), { recursive: true });
    try {
      tryCreateExclusiveLockFile(lockPath, payload);
      return { acquired: true, lockPath, pid: safePid, ts: safeTs, nonce };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, lockPath, pid: null, ts: null, reason: err?.code || 'error' };
      }

      const state = isExclusiveLockActive({ dataDir, now: safeTs });
      if (state.stale) {
        try {
          requirePlainPath(lockPath);
          unlinkSync(lockPath);
        } catch {
          // 并发清理时忽略 ENOENT
        }
        try {
          tryCreateExclusiveLockFile(lockPath, payload);
          return { acquired: true, lockPath, pid: safePid, ts: safeTs, nonce };
        } catch (retryErr) {
          const retryState = isExclusiveLockActive({ dataDir, now: safeTs });
          return {
            acquired: false,
            lockPath,
            pid: retryState.holder?.pid ?? null,
            ts: retryState.holder?.ts ?? null,
            reason: retryErr?.code === 'EEXIST' ? 'exclusive_lock' : (retryErr?.code || 'error')
          };
        }
      }

      return {
        acquired: false,
        lockPath,
        pid: state.holder?.pid ?? null,
        ts: state.holder?.ts ?? null,
        reason: 'exclusive_lock'
      };
    }
  } catch {
    return { acquired: false, lockPath, pid: null, ts: null, reason: 'error' };
  }
}

/**
 * 幂等释放 CLI 独占写锁（仅删除属于本句柄的锁文件）
 */
export function releaseExclusiveLock(lockHandle) {
  if (!lockHandle || !lockHandle.acquired || !lockHandle.lockPath) return false;
  try {
    if (!requirePlainPath(lockHandle.lockPath, { optional: true })) return true;
    const raw = readFileSyncWithRetry(lockHandle.lockPath);
    if (raw === null) return true;
    let parsed = null;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      parsed = null;
    }
    if (!parsed || !lockHandle.nonce || parsed.nonce === lockHandle.nonce) {
      requirePlainPath(lockHandle.lockPath);
      unlinkSync(lockHandle.lockPath);
    }
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

/**
 * 在 CLI 独占写锁保护下执行回调，被占用时拒绝执行并抛错，结束或异常时在 finally 释放锁
 */
export function withExclusiveLock(fn, { dataDir, pid = process.pid, now = Date.now() } = {}) {
  if (typeof fn !== 'function') {
    throw new Error('withExclusiveLock 必须传入可执行回调');
  }
  const handle = acquireExclusiveLock({ dataDir, pid, now });
  if (!handle.acquired) {
    throw new Error(`无法获取 evolution.db 独占锁（当前占用 PID=${handle.pid ?? 'unknown'}）`);
  }

  let isAsync = false;
  try {
    const result = fn(handle);
    if (result && typeof result.then === 'function') {
      isAsync = true;
      return result.finally(() => {
        releaseExclusiveLock(handle);
      });
    }
    return result;
  } finally {
    if (!isAsync) {
      releaseExclusiveLock(handle);
    }
  }
}

function recordExclusiveLockSkipEvent(dataDir, nowMs) {
  try {
    const baseDir = resolveDataDirArg(dataDir);
    const prevMs = lastExclusiveSkipEventByDir.get(baseDir);
    if (typeof prevMs === 'number' && Math.abs(nowMs - prevMs) < LOCK_EVENT_THROTTLE_MS) {
      return;
    }
    lastExclusiveSkipEventByDir.set(baseDir, nowMs);
    appendEvent(
      {
        ts: nowMs,
        event: 'Sidecar',
        rule: 'evolution_exclusive_lock_skip',
        action: 'skip',
        target: 'evolution.db',
        reason: 'CLI 持有 evolution.db.exclusive 独占锁，Sidecar 本轮跳过写库'
      },
      { dataDir: baseDir }
    );
  } catch {
    // 审计日志 Fail-Open
  }
}

function shouldSkipForExclusiveLock(dataDir, { skipIfLocked = true, now = Date.now() } = {}) {
  if (!skipIfLocked) return false;
  const nowMs = normalizeNowMs(now);
  const lockState = isExclusiveLockActive({ dataDir, now: nowMs });
  if (!lockState.active) return false;
  recordExclusiveLockSkipEvent(dataDir, nowMs);
  return true;
}

/**
 * Sidecar 写操作前统一检查 CLI 独占锁（活跃时返回 true 并节流记录 evolution_exclusive_lock_skip 事件）
 */
export function checkExclusiveLockSkip({ dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  return shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now });
}

// =============================================================================
// 3. 建库与 DDL 初始化（库结构 v2）
// =============================================================================

const MEMORY_V2_COLUMNS = [
  ['memory_type', "TEXT NOT NULL DEFAULT 'lesson'"],
  ['description', "TEXT NOT NULL DEFAULT ''"],
  ['why', "TEXT NOT NULL DEFAULT ''"],
  ['how_to_apply', "TEXT NOT NULL DEFAULT ''"],
  ['hosts_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['file_path', "TEXT NOT NULL DEFAULT ''"],
  ['content_hash', "TEXT NOT NULL DEFAULT ''"],
  ['external_ref', "TEXT NOT NULL DEFAULT ''"],
  ['tier', "TEXT NOT NULL DEFAULT 'T1'"],
  ['rank_score', 'REAL NOT NULL DEFAULT 0'],
  ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
  ['health', "TEXT NOT NULL DEFAULT 'observing'"],
  ['confidence', 'REAL NOT NULL DEFAULT 0.5'],
  ['review_due_ms', 'INTEGER'],
  ['governance', "TEXT NOT NULL DEFAULT 'approved'"],
  ['external_state', "TEXT NOT NULL DEFAULT ''"],
  ['duplicate_of_json', "TEXT NOT NULL DEFAULT ''"]
];

const LEGACY_TRIGGER_COLUMNS = ['path_globs_json', 'error_signatures_json', 'keywords_json'];

/**
 * 记忆唯一键（v3）：同一工作区、作用域内标题唯一；外部记忆按来源文件（external_ref）区分，不与同名天工记忆冲突
 */
const MEMORY_UNIQUE_INDEX_COLUMNS = ['workspace_hash', 'scope', 'title', 'external_ref'];

const EVOLUTION_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friction_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL DEFAULT '',
    signal_type TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    processed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_fs_ws_ts ON friction_signals(workspace_hash, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_fs_fp ON friction_signals(signal_type, fingerprint, processed);
  CREATE INDEX IF NOT EXISTS idx_fs_conv ON friction_signals(conversation_id, ts);

  CREATE TABLE IF NOT EXISTS project_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    stack_tag TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    guidance TEXT NOT NULL,
    code_anchors_json TEXT NOT NULL DEFAULT '[]',
    source_evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_ms INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    ${MEMORY_V2_COLUMNS.map(([name, def]) => `${name} ${def}`).join(',\n    ')}
  );
  CREATE INDEX IF NOT EXISTS idx_mem_ws ON project_memories(workspace_hash, status, updated_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_mem_stack ON project_memories(stack_tag, status);

  CREATE TABLE IF NOT EXISTS evolution_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_ms INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    draft_payload_json TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    estimated_token_tax INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_inbox_pending
    ON evolution_inbox(dedupe_key) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_inbox_ws ON evolution_inbox(workspace_hash, status, created_ms DESC);
`;

const EVOLUTION_V2_TABLES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_mem_file ON project_memories(file_path);

  CREATE TABLE IF NOT EXISTS memory_triggers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    created_ms INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_trigger ON memory_triggers(memory_id, kind, value);
  CREATE INDEX IF NOT EXISTS idx_trigger_kind ON memory_triggers(kind, value);

  CREATE TABLE IF NOT EXISTS memory_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '',
    is_subsession INTEGER NOT NULL DEFAULT 0,
    channel TEXT NOT NULL DEFAULT '',
    workspace_hash TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_mev_mem ON memory_events(memory_id, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_mev_conv ON memory_events(conversation_id, ts);

  CREATE TABLE IF NOT EXISTS memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    before_json TEXT NOT NULL DEFAULT '',
    after_json TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    rolled_back_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_mrev_mem ON memory_revisions(memory_id, ts DESC);

  CREATE TABLE IF NOT EXISTS evolve_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_ms INTEGER NOT NULL,
    finished_ms INTEGER,
    workspace_hash TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'semantic',
    model TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'running',
    summary_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_erun_ws ON evolve_runs(workspace_hash, started_ms DESC);

  CREATE TABLE IF NOT EXISTS evolve_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    topic_key TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    proposal_id INTEGER,
    memory_id INTEGER,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    created_ms INTEGER NOT NULL,
    overturned_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_edec_run ON evolve_decisions(run_id);
`;

const MEMORIES_FTS_DDL = "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title, body, extra, tokenize='trigram')";

function listTableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = ?").get(name));
  } catch {
    return false;
  }
}

function clampTriggerValue(value) {
  return safeTruncateChars(String(value ?? '').replace(/\s+/g, ' ').trim(), MAX_MEMORY_TRIGGER_VALUE_CHARS);
}

/**
 * 把一条报错签名拆成触发器：16 位十六进制为精确指纹；其余视为报错原文，移入关键词并按 classifyErrorCategory 补报错类别
 */
export function splitErrorSignatureTriggers(rawSignature, evidence = {}) {
  const sig = String(rawSignature ?? '').trim();
  if (!sig) return [];
  const lower = sig.toLowerCase();
  if (FINGERPRINT_RE.test(lower)) {
    return [{ kind: 'fingerprint', value: lower, evidence: { ...evidence, from: 'error_signature' } }];
  }
  const out = findTriggerCredentials(sig).length ? [] :
    [{ kind: 'keyword', value: clampTriggerValue(sig), evidence: { ...evidence, from: 'error_signature_text' } }];
  const category = classifyErrorCategory(sig);
  if (category && category !== 'other' && !isNoiseErrorCategory(category)) {
    out.push({ kind: 'error_category', value: category, evidence: { ...evidence, from: 'error_signature_text' } });
  }
  return out;
}

function upgradeMemoriesToV2(db, nowMs) {
  const report = { memories: 0, signaturesToKeywords: 0, fingerprints: 0, categoriesFromText: 0, droppedContextualTriggers: 0 };
  const columns = listTableColumns(db, 'project_memories');
  for (const [name, def] of MEMORY_V2_COLUMNS) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE project_memories ADD COLUMN ${name} ${def};`);
    }
  }
  db.exec(EVOLUTION_V2_TABLES_DDL);

  const hasLegacy = LEGACY_TRIGGER_COLUMNS.every((c) => columns.has(c));
  if (hasLegacy) {
    const rows = db.prepare(
      'SELECT id, source_type, category, path_globs_json, error_signatures_json, keywords_json FROM project_memories'
    ).all();
    const insTrig = db.prepare(
      'INSERT OR IGNORE INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, ?, ?, ?, ?)'
    );
    const setType = db.prepare('UPDATE project_memories SET memory_type = ? WHERE id = ?');
    for (const row of rows) {
      report.memories += 1;
      const memId = Number(row.id);
      // 含凭据的旧触发器（关键词、路径或报错原文）不搬迁：与新写入一样，凭据片段不作为触发器
      for (const glob of safeParseJsonArray(row.path_globs_json)) {
        const v = clampTriggerValue(glob);
        if (v && !findTriggerCredentials(glob).length) insTrig.run(memId, 'path', v, JSON.stringify({ from: 'legacy_path_globs' }), nowMs);
      }
      for (const kw of safeParseJsonArray(row.keywords_json)) {
        const v = clampTriggerValue(kw);
        if (v && !findTriggerCredentials(kw).length) insTrig.run(memId, 'keyword', v, JSON.stringify({ from: 'legacy_keywords' }), nowMs);
      }
      for (const sig of safeParseJsonArray(row.error_signatures_json)) {
        for (const trig of splitErrorSignatureTriggers(sig, {})) {
          if (!trig.value) continue;
          insTrig.run(memId, trig.kind, trig.value, JSON.stringify(trig.evidence), nowMs);
          if (trig.kind === 'fingerprint') report.fingerprints += 1;
          else if (trig.kind === 'keyword') report.signaturesToKeywords += 1;
          else if (trig.kind === 'error_category') report.categoriesFromText += 1;
        }
      }
      const category = String(row.category || '').toLowerCase();
      const memoryType = VALID_MEMORY_TYPES.has(category) ? category : 'lesson';
      setType.run(memoryType, memId);
    }
    // 搬迁后的触发器连同所属记忆的标题、正文再合并识别一次：认得出凭据的同样不搬迁（与新写入同一口径）
    report.droppedContextualTriggers = dropContextualTriggerRows(db);
    for (const col of LEGACY_TRIGGER_COLUMNS) {
      db.exec(`ALTER TABLE project_memories DROP COLUMN ${col};`);
    }
  }
  return report;
}

function ensureMemoriesFts(db) {
  try {
    db.exec(MEMORIES_FTS_DDL);
    return true;
  } catch {
    return false;
  }
}

/**
 * 记忆唯一键升级到 v3（唯一键加入 external_ref）：旧定义存在时重建，缺失时新建；返回是否改动
 */
function ensureMemoryUniqueIndex(db) {
  let current = [];
  try {
    current = db.prepare('PRAGMA index_info(uq_mem)').all()
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
      .map((r) => String(r.name));
  } catch {
    current = [];
  }
  if (current.join(',') === MEMORY_UNIQUE_INDEX_COLUMNS.join(',')) return false;
  db.exec('DROP INDEX IF EXISTS uq_mem;');
  db.exec(`CREATE UNIQUE INDEX uq_mem ON project_memories(${MEMORY_UNIQUE_INDEX_COLUMNS.join(', ')});`);
  return true;
}

function initEvolutionSchema(db) {
  try {
    const existing = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    if (existing && String(existing.value) === String(EVOLUTION_DB_SCHEMA_VERSION)) {
      return;
    }
  } catch {
    // 尚未建表时进入初始化事务
  }

  runWithBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const current = (() => {
        try {
          return String(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value || '');
        } catch {
          return '';
        }
      })();
      if (current === String(EVOLUTION_DB_SCHEMA_VERSION)) {
        db.exec('COMMIT;');
        return;
      }
      const hadMemoriesTable = tableExists(db, 'project_memories');
      db.exec(EVOLUTION_SCHEMA_DDL);
      const nowMs = Date.now();
      const report = hadMemoriesTable
        ? upgradeMemoriesToV2(db, nowMs)
        : (db.exec(EVOLUTION_V2_TABLES_DDL), null);
      ensureMemoryUniqueIndex(db);
      // v3 新增来源状态列：升级前已导入的外部记忆按正常送达处理，由下一轮导入按来源文件重新判定
      db.exec("UPDATE project_memories SET external_state = 'active' WHERE source_type = 'external' AND external_state = ''");
      const ftsReady = ensureMemoriesFts(db);
      if (ftsReady && report && report.memories > 0) {
        rebuildMemoriesFtsInTx(db);
      }
      const upsertMeta = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
      upsertMeta.run('schema_version', String(EVOLUTION_DB_SCHEMA_VERSION));
      upsertMeta.run('memories_fts', ftsReady ? 'ready' : 'unavailable');
      // v1 -> v2 的触发器搬迁报告只在从 v1 升级时写入（v2 -> v3 只重建唯一键与补列，不覆盖已有报告）
      if (report && (current === '' || current === '1')) {
        upsertMeta.run('v2_upgrade_report', JSON.stringify({ ...report, at: nowMs, fromVersion: current || '1' }));
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  });
}

function isMemoriesFtsReady(db, dbPath = '') {
  if (dbPath && ftsAvailabilityByDb.has(dbPath)) return ftsAvailabilityByDb.get(dbPath);
  const ready = tableExists(db, 'memories_fts');
  if (dbPath) ftsAvailabilityByDb.set(dbPath, ready);
  return ready;
}

const schemaReadyByDb = new Set();

function schemaCacheKey(dbPath) {
  try {
    const st = statSync(dbPath, { bigint: true });
    return `${dbPath}|${st.ino}|${st.birthtimeNs}`;
  } catch {
    return dbPath;
  }
}

function readSchemaVersion(db) {
  try {
    return String(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value || '');
  } catch {
    return '';
  }
}

function openReadOnlyConnection(dbPath) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
    return db;
  } catch {
    try { db?.close(); } catch { /* noop */ }
    // Windows WAL 未 checkpoint 时回退常规打开后立即开启只读模式
    try {
      checkDatabasePaths(dbPath);
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
      return db;
    } catch {
      try { db?.close(); } catch { /* noop */ }
      return null;
    }
  }
}

/**
 * 打开 evolution.db（PRAGMA 打开顺序严格对齐 quota-store.mjs；只读模式未建库返回 null，库结构落后时先以写模式升级）
 * 注意：调用方必须在 finally 中执行 db.close()
 */
export function openEvolutionDb({ dataDir, readOnly = false } = {}) {
  const location = resolveEvolutionDbLocation(dataDir);
  if (location.state === 'legacy_fallback') {
    // 旧库还没迁进天工目录（迁移失败、冷却中）：本版本不读写旧库，也不在原地把旧库升级到新库结构
    // （否则仍在运行的旧版进程会读到被改过的库），等新库就位后再读写；待归并线索留在队列里不丢
    if (readOnly) return null;
    const err = new Error('evolution.db 尚未迁入天工目录，暂不写库');
    err.code = 'EVOLUTION_DB_DEFERRED';
    throw err;
  }
  const dbPath = location.path;
  if (readOnly) {
    if (!existsSync(dbPath)) return null;
    let db = openReadOnlyConnection(dbPath);
    if (!db) return null;
    const cacheKey = schemaCacheKey(dbPath);
    if (!schemaReadyByDb.has(cacheKey)) {
      if (readSchemaVersion(db) !== String(EVOLUTION_DB_SCHEMA_VERSION)) {
        try { db.close(); } catch { /* noop */ }
        try {
          const upgradeDb = openEvolutionDb({ dataDir });
          upgradeDb.close();
        } catch {
          return null;
        }
        db = openReadOnlyConnection(dbPath);
        if (!db) return null;
      }
      schemaReadyByDb.add(cacheKey);
    }
    return db;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !checkDatabasePaths(dbPath, { optional: true });
  if (isNew && resolveEvolutionDbLocation(dataDir, { migrate: false }).state === 'legacy_fallback') {
    throw Object.assign(new Error('原库尚待核验，暂不新建空库'), { code: 'EVOLUTION_DB_DEFERRED' });
  }
  const db = new DatabaseSync(dbPath);
  try {
    // 最先设置 busy_timeout，避免多进程首次并发建库立即 SQLITE_BUSY
    db.exec('PRAGMA busy_timeout = 3000;');
    if (isNew) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    runWithBusyRetry(() => {
      db.exec('PRAGMA journal_mode = WAL;');
    });
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -4000;');
    db.exec('PRAGMA wal_autocheckpoint = 200;');
    initEvolutionSchema(db);
    schemaReadyByDb.add(schemaCacheKey(dbPath));
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function runWriteTransaction(dataDir, fn, onRollback) {
  const db = openEvolutionDb({ dataDir });
  try {
    return runWithBusyRetry(() => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn(db);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        // 文件写入后提交失败，仍持有写锁时先撤销文件操作（重试同样需要）。
        try { onRollback?.(); } catch { /* 保留原始错误 */ }
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    });
  } finally {
    db.close();
  }
}

// =============================================================================
// 4. 摩擦信号写入与 pending-signals.jsonl 增量归并（C3）
// =============================================================================

function normalizeSignalRecord(raw, fallbackTs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const signalType = safeIdentifier(raw.signalType ?? raw.signal_type ?? raw.type);
  if (!signalType) return null;

  const rawTs = Number(raw.ts);
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.trunc(rawTs) : fallbackTs;
  const workspaceHash = safeIdentifier(raw.workspaceHash ?? raw.workspace_hash);
  const conversationId = safeIdentifier(raw.conversationId ?? raw.conversation_id);
  const rawTarget = String(raw.target ?? '');
  const fingerprint = safeIdentifier(raw.fingerprint);
  const processed = Number(raw.processed) === 1 ? 1 : 0;

  // 线索入库前统一脱敏（密钥、令牌、口令、连接串）
  let payloadObj = null;
  if (typeof raw.payload_json === 'string' && raw.payload_json.trim()) {
    try {
      payloadObj = JSON.parse(raw.payload_json);
    } catch {
      payloadObj = null;
    }
  } else if (raw.payload !== undefined && raw.payload !== null) {
    payloadObj = typeof raw.payload === 'object' && !Array.isArray(raw.payload)
      ? sanitizePlainObject(raw.payload)
      : { value: raw.payload };
  }
  let payloadJson = '{}';
  if (payloadObj !== null && payloadObj !== undefined) {
    try {
      payloadJson = JSON.stringify(redactCredentialsDeep(payloadObj).value);
    } catch {
      payloadJson = '{}';
    }
  }

  let uid = typeof raw.uid === 'string' ? safeIdentifier(raw.uid) : '';
  if (!uid) {
    uid = computeSignalUid({ ts, conversationId, signalType, target: rawTarget, fingerprint });
  }
  const target = redactCredentials(rawTarget).text;

  return {
    uid,
    ts,
    workspaceHash,
    conversationId,
    signalType,
    target,
    fingerprint,
    payloadJson,
    processed
  };
}

function insertNormalizedSignalsInTx(db, normalizedSignals) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO friction_signals (
      uid, ts, workspace_hash, conversation_id, signal_type,
      target, fingerprint, payload_json, processed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  let promoteRepeat;
  for (const s of normalizedSignals) {
    const res = stmt.run(
      s.uid,
      s.ts,
      s.workspaceHash,
      s.conversationId,
      s.signalType,
      s.target,
      s.fingerprint,
      s.payloadJson,
      s.processed
    );
    inserted += Number(res?.changes || 0);
    // 已计数的文件后续才出现「编辑、失败、再编辑」。只允许从噪声升级一次，
    // 旧页重读不能把已审阅证据重置为未处理，也不重复增加行数。
    if (!res.changes && s.signalType === 'repeat_file_edit' && JSON.parse(s.payloadJson)?.interleavedFailure === true) {
      promoteRepeat ??= db.prepare(`
        UPDATE friction_signals SET payload_json=json_set(payload_json,'$.interleavedFailure',json('true')), processed=0
        WHERE uid=? AND conversation_id=? AND signal_type='repeat_file_edit' AND fingerprint=?
          AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json,'$.interleavedFailure')='false' END
      `);
      promoteRepeat.run(s.uid, s.conversationId, s.fingerprint);
    }
  }
  return inserted;
}

/** 旧库恢复或重建时使用接收库自己的进度。只有整批写入成功，进度才跟随事务一起提交。 */
export function importLegacySignalsInTx(db, { sourceId, baseline, upper, readAfter }) {
  if (!/^[0-9a-f]{24}$/.test(sourceId)) throw new Error('旧库身份异常');
  const key = 'legacy_signal_progress:' + sourceId;
  const record = db.prepare('SELECT value FROM schema_meta WHERE key=?').get(key);
  const afterId = record ? Number(record.value) : baseline;
  if (!Number.isSafeInteger(afterId) || afterId < baseline || afterId > upper) throw new Error('接收库进度异常');
  const rows = readAfter(afterId);
  if (!rows.length) return { inserted: 0, maxId: afterId };
  const signals = rows.map(row => normalizeSignalRecord(row, Date.now()));
  if (signals.some(s => !s)) throw new Error('旧库线索无法安全并入');
  const inserted = insertNormalizedSignalsInTx(db, signals);
  const maxId = Number(rows.at(-1).id);
  if (!Number.isSafeInteger(maxId) || maxId <= afterId || maxId > upper) throw new Error('旧库线索编号异常');
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(key, String(maxId));
  return { inserted, maxId };
}

/**
 * 批量幂等写入摩擦信号（BEGIN IMMEDIATE + INSERT OR IGNORE 按 uid 去重）
 */
export function insertFrictionSignals(signals, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ok: true, skipped: true, reason: 'exclusive_lock', inserted: 0 };
    }
    if (!Array.isArray(signals) || signals.length === 0) {
      return { ok: true, skipped: false, inserted: 0 };
    }
    const fallbackTs = normalizeNowMs(now);
    const normalized = [];
    for (const raw of signals) {
      const item = normalizeSignalRecord(raw, fallbackTs);
      if (item) normalized.push(item);
    }
    if (normalized.length === 0) {
      return { ok: true, skipped: false, inserted: 0 };
    }

    const inserted = runWriteTransaction(dataDir, (db) => insertNormalizedSignalsInTx(db, normalized));
    return { ok: true, skipped: false, inserted };
  } catch (err) {
    return { ok: false, skipped: false, inserted: 0, error: String(err?.message || 'db_error') };
  }
}

function readPendingOffset(offsetPath) {
  try {
    const raw = readFileSyncWithRetry(offsetPath);
    if (raw === null) return { offset: 0, headLen: 0, headDigest: '', existed: false };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const off = Number(parsed?.offset);
    const headLen = Number(parsed?.headLen);
    const headDigest = typeof parsed?.headDigest === 'string' ? parsed.headDigest : '';
    return {
      offset: Number.isFinite(off) && off >= 0 ? Math.trunc(off) : 0,
      headLen: Number.isFinite(headLen) && headLen > 0 ? Math.trunc(headLen) : 0,
      headDigest,
      existed: true
    };
  } catch {
    return { offset: 0, headLen: 0, headDigest: '', existed: false };
  }
}

function readFileHeadDigest(filePath, sampleBytes) {
  if (!sampleBytes || sampleBytes <= 0) return { headLen: 0, headDigest: '' };
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(sampleBytes);
    const readLen = readSync(fd, buf, 0, sampleBytes, 0);
    if (readLen <= 0) return { headLen: 0, headDigest: '' };
    const headDigest = createHash('sha256').update(buf.subarray(0, readLen)).digest('hex').slice(0, 16);
    return { headLen: readLen, headDigest };
  } catch {
    return { headLen: 0, headDigest: '' };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function writePendingOffset(offsetPath, offset, headInfo = { headLen: 0, headDigest: '' }) {
  const safeOffset = Math.max(0, Math.trunc(offset));
  const payload = safeOffset > 0 && headInfo.headLen > 0 && headInfo.headDigest
    ? { offset: safeOffset, headLen: headInfo.headLen, headDigest: headInfo.headDigest }
    : { offset: safeOffset };
  atomicWriteFileSync(offsetPath, JSON.stringify(payload) + '\n');
}

function trySafeTruncatePendingSignals(jsonlPath, offsetPath, expectedOffset, thresholdBytes) {
  let truncated = false;
  try {
    withFileLockSync(`${jsonlPath}.lock`, () => {
      const latestSize = Math.max(0, Number(statSync(jsonlPath).size || 0));
      if (expectedOffset >= latestSize && latestSize > thresholdBytes) {
        truncateSync(jsonlPath, 0);
        writePendingOffset(offsetPath, 0);
        truncated = true;
      }
    }, { timeoutMs: 800, staleMs: 10000 });
  } catch {
    // 锁等待超时或瞬态异常 Fail-Open，下轮重试截断
  }
  return truncated;
}

/**
 * 增量归并 pending-signals.jsonl 到 evolution.db（不消费半行、轮转归零、超阈值且到尾截断为 0）
 */
export function mergePendingSignalsFile({
  dataDir,
  maxBytes = MAX_PENDING_SIGNALS_READ_BYTES,
  truncateThresholdBytes = MAX_PENDING_SIGNALS_FILE_BYTES,
  skipIfLocked = true,
  now = Date.now()
} = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', inserted: 0, truncated: false };
    }

    const jsonlPath = getPendingSignalsPath(dataDir);
    const offsetPath = getPendingOffsetPath(dataDir);
    if (!existsSync(jsonlPath)) {
      return { skipped: false, inserted: 0, truncated: false, offset: 0 };
    }

    const safeMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.trunc(Number(maxBytes))
      : MAX_PENDING_SIGNALS_READ_BYTES;
    const safeTruncateThreshold = Number.isFinite(Number(truncateThresholdBytes)) && Number(truncateThresholdBytes) > 0
      ? Math.trunc(Number(truncateThresholdBytes))
      : MAX_PENDING_SIGNALS_FILE_BYTES;

    let st;
    try {
      st = statSync(jsonlPath);
    } catch {
      return { skipped: false, inserted: 0, truncated: false, offset: 0 };
    }

    const fileSize = Math.max(0, Number(st.size || 0));
    const savedState = readPendingOffset(offsetPath);
    let offset = savedState.offset;
    let rotated = false;
    if (fileSize < offset) {
      offset = 0;
      rotated = true;
    } else if (offset > 0 && savedState.headLen > 0 && savedState.headDigest) {
      const curHead = readFileHeadDigest(jsonlPath, savedState.headLen);
      if (curHead.headLen !== savedState.headLen || curHead.headDigest !== savedState.headDigest) {
        // 文件头部内容变更（覆写/快速轮转后又迅速增长），重置游标避免丢行或切半行
        offset = 0;
        rotated = true;
      }
    }

    if (fileSize === 0 || fileSize <= offset) {
      if (offset >= fileSize && fileSize > safeTruncateThreshold) {
        if (trySafeTruncatePendingSignals(jsonlPath, offsetPath, offset, safeTruncateThreshold)) {
          return { skipped: false, inserted: 0, truncated: true, offset: 0 };
        }
      }
      if (rotated) {
        writePendingOffset(offsetPath, offset);
      }
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const toRead = Math.min(fileSize - offset, safeMaxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    let fd = null;
    try {
      fd = openSync(jsonlPath, 'r');
      bytesRead = readSync(fd, buf, 0, toRead, offset);
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* noop */ }
      }
    }

    if (bytesRead <= 0) {
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);

    if (lastNl < 0) {
      // 未出现完整换行符：若超出了正常单行上限且并非文件末尾半行，跳过异常超长残片避免阻塞
      if (offset + bytesRead < fileSize && bytesRead >= Math.max(safeMaxBytes, MAX_SIGNAL_LINE_BYTES)) {
        const skippedOffset = offset + bytesRead;
        const headInfo = readFileHeadDigest(jsonlPath, Math.min(PENDING_HEAD_SAMPLE_BYTES, skippedOffset));
        writePendingOffset(offsetPath, skippedOffset, headInfo);
        return { skipped: false, inserted: 0, truncated: false, offset: skippedOffset };
      }
      if (rotated) {
        writePendingOffset(offsetPath, offset);
      }
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const consumedBytes = lastNl + 1;
    const newOffset = offset + consumedBytes;
    const textChunk = slice.subarray(0, consumedBytes).toString('utf8');
    const fallbackTs = normalizeNowMs(now);
    const signals = [];

    for (const line of textChunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const norm = normalizeSignalRecord(parsed, fallbackTs);
        if (norm) signals.push(norm);
      } catch {
        // 损坏 JSON 行 Fail-Open 跳过
      }
    }

    let inserted = 0;
    if (signals.length > 0) {
      inserted = runWriteTransaction(dataDir, (db) => insertNormalizedSignalsInTx(db, signals));
    }

    const headInfo = readFileHeadDigest(jsonlPath, Math.min(PENDING_HEAD_SAMPLE_BYTES, newOffset));
    writePendingOffset(offsetPath, newOffset, headInfo);

    let truncated = false;
    let finalOffset = newOffset;
    if (newOffset >= fileSize && fileSize > safeTruncateThreshold) {
      if (trySafeTruncatePendingSignals(jsonlPath, offsetPath, newOffset, safeTruncateThreshold)) {
        finalOffset = 0;
        truncated = true;
      }
    }

    return {
      skipped: false,
      inserted,
      truncated,
      offset: finalOffset
    };
  } catch {
    return { skipped: false, inserted: 0, truncated: false };
  }
}

// =============================================================================
// 5. 项目记忆与演进收件箱（C2 / C4 / D4）
// =============================================================================

/**
 * 「与外部来源重复」标注（§8.3 合并的落点）：指向一条外部记忆（memoryId）或某个文件的某一节（filePath + section）
 */
export function normalizeDuplicateOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const memoryId = Math.trunc(Number(raw.memoryId));
  const filePath = typeof raw.filePath === 'string' && !unsafeMemoryPath(raw.filePath) ? raw.filePath.trim() : '';
  if (!(Number.isInteger(memoryId) && memoryId > 0) && !filePath) return null;
  const out = {};
  if (Number.isInteger(memoryId) && memoryId > 0) out.memoryId = memoryId;
  if (filePath) out.filePath = filePath;
  const section = typeof raw.section === 'string' ? redactCredentials(raw.section.trim()).text.slice(0, 120) : '';
  if (section) out.section = section;
  const note = typeof raw.note === 'string' ? redactCredentials(raw.note.trim()).text.slice(0, 300) : '';
  if (note) out.note = note;
  const markedAt = Math.trunc(Number(raw.markedAt));
  if (Number.isFinite(markedAt) && markedAt > 0) out.markedAt = markedAt;
  if (typeof raw.actor === 'string' && raw.actor.trim()) out.actor = safeIdentifier(raw.actor).slice(0, 32);
  return out;
}

function parseDuplicateOf(rawJson) {
  if (!rawJson) return null;
  return normalizeDuplicateOf(safeParseJsonObject(rawJson));
}

// 每个已确认的提炼会话只引用一条归属稳定的送达原件。派工可能重新认领，不能用作依据。
// 不复制会话编号和正文，不修改原件。后续同会话的送达（包括审批前刚发生的取用）沿用该结论。
const EVOLVE_DELIVERY_PREFIX = 'memory_evolve_delivery:';
const EVOLVE_CONVERSATIONS_SQL = `
  SELECT e.conversation_id FROM schema_meta role
  JOIN memory_events e ON e.id = CAST(substr(role.key, ${EVOLVE_DELIVERY_PREFIX.length + 1}) AS INTEGER)
  WHERE role.key GLOB '${EVOLVE_DELIVERY_PREFIX}*' AND e.event_type = 'delivered'
    AND e.channel <> 'dispatch_brief' AND e.conversation_id <> ''`;
export const EVOLVE_MEMORY_EVENT_SQL = `conversation_id IN (${EVOLVE_CONVERSATIONS_SQL})`;

export function readEvolveDeliveryConversationsInTx(db) {
  return new Set(db.prepare(EVOLVE_CONVERSATIONS_SQL).all().map(row => row.conversation_id));
}

export function excludeEvolveDeliveriesInTx(db, cids) {
  if (!cids.size) return;
  const anchor = db.prepare(`SELECT id FROM memory_events WHERE conversation_id = ?
    AND event_type = 'delivered' AND channel <> 'dispatch_brief' LIMIT 1`);
  const mark = db.prepare("INSERT OR IGNORE INTO schema_meta(key,value) VALUES(?, '1')");
  const affected = db.prepare(`SELECT DISTINCT memory_id FROM memory_events WHERE conversation_id = ?
    AND (event_type = 'used' OR (event_type = 'delivered' AND channel IN ('memory_get','context_reminder','guard')))`);
  const pending = new Set();
  for (const cid of cids) {
    const event = anchor.get(cid);
    if (event) mark.run(EVOLVE_DELIVERY_PREFIX + event.id);
    // 迟到撤回不产生新事件编号，不能只靠日调水位触发索引补偿。
    for (const row of affected.iterate(cid)) pending.add(row.memory_id);
  }
  for (const id of pending) queueMemoryHealthIndexInTx(db, id);
}

// 旧版没有用到事件，保留最后一次历史命中作为排序依据。即使提醒来自提炼会话，
// last_hit_ms 也可能已经被它刷新，仍须按送达原件阻止命中时间冒充使用。
const lastUsedSql = () => `COALESCE(
  (SELECT MAX(ts) FROM memory_events WHERE memory_id = project_memories.id AND
    (event_type = 'used' OR (event_type = 'delivered' AND channel = 'memory_get'))
    AND NOT ((${EVOLVE_MEMORY_EVENT_SQL} OR ${verificationSql()}))),
  CASE WHEN NOT EXISTS (SELECT 1 FROM memory_events WHERE memory_id = project_memories.id
    AND event_type = 'delivered' AND channel IN ('context_reminder', 'guard'))
    THEN last_hit_ms END, 0) AS last_used_ms`;

// 情境提醒同分时按最近命中排序。面板仍展示全部命中，只有索引排除已确认提炼会话的命中。
// 无原件的历史时间保留。最近命中确定来自提炼时，只回退到有账本依据的普通命中。
const indexLastHitSql = () => `CASE WHEN EXISTS (
    SELECT 1 FROM memory_events WHERE memory_id = project_memories.id AND ts = project_memories.last_hit_ms
      AND event_type = 'delivered' AND channel IN ('context_reminder', 'guard') AND (${EVOLVE_MEMORY_EVENT_SQL} OR ${verificationSql()}))
  THEN (SELECT MAX(ts) FROM memory_events WHERE memory_id = project_memories.id
    AND event_type = 'delivered' AND channel IN ('context_reminder', 'guard') AND NOT ((${EVOLVE_MEMORY_EVENT_SQL} OR ${verificationSql()})))
  ELSE last_hit_ms END AS last_hit_ms`;

function mapMemoryRow(row, triggers = []) {
  if (!row) return null;
  const trigList = safeMemoryTriggers(row, triggers);
  const byKind = (kind) => trigList.filter((t) => t.kind === kind).map((t) => t.value);
  return {
    id: Number(row.id),
    scope: String(row.scope || ''),
    workspaceHash: String(row.workspace_hash || ''),
    stackTag: String(row.stack_tag || ''),
    sourceType: String(row.source_type || ''),
    memoryType: String(row.memory_type || 'lesson'),
    category: String(row.category || ''),
    title: String(row.title || ''),
    description: String(row.description || ''),
    guidance: String(row.guidance || ''),
    why: String(row.why || ''),
    howToApply: String(row.how_to_apply || ''),
    hosts: safeParseJsonArray(row.hosts_json).map((h) => String(h)),
    filePath: String(row.file_path || ''),
    contentHash: String(row.content_hash || ''),
    externalRef: String(row.external_ref || ''),
    externalState: String(row.external_state || ''),
    duplicateOf: parseDuplicateOf(row.duplicate_of_json),
    tier: String(row.tier || DEFAULT_MEMORY_TIER),
    rankScore: Number(row.rank_score || 0),
    lastUsedMs: Number(row.last_used_ms || 0),
    pinned: Number(row.pinned || 0) === 1,
    health: String(row.health || 'observing'),
    confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0.5,
    reviewDueMs: row.review_due_ms !== null && row.review_due_ms !== undefined ? Number(row.review_due_ms) : null,
    governance: String(row.governance || 'approved'),
    triggers: trigList.map((t) => ({ kind: t.kind, value: t.value, evidence: t.evidence })),
    pathGlobs: byKind('path'),
    errorSignatures: byKind('fingerprint'),
    errorCategories: byKind('error_category'),
    commands: byKind('command'),
    behaviors: byKind('behavior'),
    keywords: byKind('keyword'),
    codeAnchors: safeParseJsonArray(row.code_anchors_json),
    sourceEvidence: safeParseJsonObject(row.source_evidence_json),
    status: String(row.status || 'active'),
    hitCount: Number(row.hit_count || 0),
    lastHitMs: row.last_hit_ms !== null && row.last_hit_ms !== undefined ? Number(row.last_hit_ms) : null,
    createdMs: Number(row.created_ms || 0),
    updatedMs: Number(row.updated_ms || 0)
  };
}

function mapInboxRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    createdMs: Number(row.created_ms || 0),
    workspaceHash: String(row.workspace_hash || ''),
    targetKind: String(row.target_kind || ''),
    title: String(row.title || ''),
    rationale: String(row.rationale || ''),
    evidence: safeParseJsonObject(row.evidence_json),
    draftPayload: safeParseJson(row.draft_payload_json, {}),
    dedupeKey: String(row.dedupe_key || ''),
    estimatedTokenTax: row.estimated_token_tax !== null && row.estimated_token_tax !== undefined
      ? Number(row.estimated_token_tax)
      : null,
    status: String(row.status || 'pending'),
    decidedMs: row.decided_ms !== null && row.decided_ms !== undefined ? Number(row.decided_ms) : null
  };
}

/**
 * 归一化触发器输入：支持显式 triggers 数组与 pathGlobs / keywords / errorSignatures / errorCategories / commands / behaviors 便捷数组；
 * 报错签名按 splitErrorSignatureTriggers 拆分（原文移入关键词并补报错类别），同类去重并限量
 */
export function normalizeTriggerInputs(input = {}) {
  const out = [];
  const seen = new Set();
  const counts = new Map();
  const push = (kind, rawValue, evidence = {}) => {
    if (!VALID_TRIGGER_KINDS.has(kind)) return;
    if (findTriggerCredentials(rawValue).length || String(rawValue ?? '').includes('[已脱敏:')) return;
    let value = clampTriggerValue(rawValue);
    if (!value) return;
    if (kind === 'fingerprint' || kind === 'error_category') value = value.toLowerCase();
    if (kind === 'path') value = value.replace(/\\/g, '/');
    const key = `${kind}\u0000${kind === 'keyword' || kind === 'command' ? value.toLowerCase() : value}`;
    if (seen.has(key)) return;
    const n = counts.get(kind) || 0;
    if (n >= MAX_TRIGGERS_PER_KIND) return;
    seen.add(key);
    counts.set(kind, n + 1);
    out.push({ kind, value, evidence: sanitizePlainObject(evidence) });
  };
  if (Array.isArray(input.triggers)) {
    for (const t of input.triggers) {
      if (!t || typeof t !== 'object') continue;
      const kind = String(t.kind || '').trim();
      if (kind === 'fingerprint' && !FINGERPRINT_RE.test(String(t.value || '').trim().toLowerCase())) {
        for (const split of splitErrorSignatureTriggers(t.value, t.evidence || {})) push(split.kind, split.value, split.evidence);
        continue;
      }
      push(kind, t.value, t.evidence || {});
    }
  }
  for (const g of normalizeStringArrayUnique(input.pathGlobs ?? input.path_globs)) push('path', g);
  for (const k of normalizeStringArrayUnique(input.keywords)) push('keyword', k);
  for (const c of normalizeStringArrayUnique(input.errorCategories)) push('error_category', c);
  for (const c of normalizeStringArrayUnique(input.commands)) push('command', c);
  for (const b of normalizeStringArrayUnique(input.behaviors)) push('behavior', b);
  for (const sig of normalizeStringArrayUnique(input.errorSignatures ?? input.error_signatures)) {
    for (const split of splitErrorSignatureTriggers(sig, {})) push(split.kind, split.value, split.evidence);
  }
  return out;
}

function loadTriggersForIds(db, ids, { full = false } = {}) {
  const map = new Map();
  const cleanIds = [...new Set((ids || []).map((id) => Math.trunc(Number(id))).filter((id) => Number.isInteger(id) && id > 0))];
  if (cleanIds.length === 0) return map;
  const CHUNK = 400;
  for (let i = 0; i < cleanIds.length; i += CHUNK) {
    const chunk = cleanIds.slice(i, i + CHUNK);
    const rows = db.prepare(
      `SELECT id, memory_id, kind, value, evidence_json, created_ms FROM memory_triggers WHERE memory_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY id ASC`
    ).all(...chunk);
    for (const r of rows) {
      const memId = Number(r.memory_id);
      if (!map.has(memId)) map.set(memId, []);
      const t = { kind: String(r.kind), value: String(r.value), evidence: safeParseJsonObject(r.evidence_json) };
      // 修订快照带上触发器行的全部列（编号、证据来源、创建时间），撤销删除按原样写回
      if (full) Object.assign(t, { rowId: Number(r.id), createdMs: Number(r.created_ms || 0) });
      map.get(memId).push(t);
    }
  }
  return map;
}

function insertTriggersInTx(db, memoryId, triggers, nowMs) {
  if (!Array.isArray(triggers) || triggers.length === 0) return 0;
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, ?, ?, ?, ?)'
  );
  let inserted = 0;
  for (const t of triggers) {
    // 证据来源写入前同样脱敏（来自模型提案或修订快照的证据也不留凭据原文）
    const res = stmt.run(memoryId, t.kind, t.value, JSON.stringify(redactCredentialsDeep(t.evidence || {}).value), nowMs);
    inserted += Number(res?.changes || 0);
  }
  // 逐条识别之外，连同这条记忆的标题、正文合并识别一次（「-P 口令」这类单独看认不出的写法）：认得出的不作为触发器，
  // 与库内扫描清洗同一口径
  inserted -= dropContextualTriggerRows(db, { memoryId });
  return Math.max(0, inserted);
}

/**
 * 以给定触发器整体替换某条记忆的触发器（修订记忆内容时使用）
 */
function replaceTriggersInTx(db, memoryId, triggers, nowMs) {
  db.prepare('DELETE FROM memory_triggers WHERE memory_id = ?').run(memoryId);
  return insertTriggersInTx(db, memoryId, triggers, nowMs);
}

function triggerIdentity(t) {
  const kind = String(t?.kind || '');
  const value = String(t?.value ?? '');
  return `${kind}\u0000${kind === 'keyword' || kind === 'command' ? value.toLowerCase() : value}`;
}

/**
 * 计算修订后的触发器集合（纯函数）：
 * - kinds 为数组时只替换列出的类别，其余类别（含模型看不到的精确指纹）原样保留；空数组表示不改
 * - kinds 缺省时整体替换（回滚到修订前快照等场景）
 * - 新旧都有的取值保留原有证据，只有新增取值使用新证据
 */
export function mergeTriggerUpdate(existing, incoming, kinds = null) {
  const prev = (Array.isArray(existing) ? existing : []).filter((t) => t && VALID_TRIGGER_KINDS.has(String(t.kind || '')));
  const next = normalizeTriggerInputs({ triggers: Array.isArray(incoming) ? incoming : [] });
  const prevByKey = new Map(prev.map((t) => [triggerIdentity(t), t]));
  const keepEvidence = (t) => {
    const old = prevByKey.get(triggerIdentity(t));
    return old ? { kind: t.kind, value: old.value, evidence: old.evidence || {} } : t;
  };
  if (!Array.isArray(kinds)) return next.map(keepEvidence);
  const replaceKinds = new Set(kinds.map((k) => String(k || '')).filter((k) => VALID_TRIGGER_KINDS.has(k)));
  if (replaceKinds.size === 0) return prev.map((t) => ({ kind: t.kind, value: t.value, evidence: t.evidence || {} }));
  const out = prev.filter((t) => !replaceKinds.has(t.kind)).map((t) => ({ kind: t.kind, value: t.value, evidence: t.evidence || {} }));
  for (const t of next) {
    if (replaceKinds.has(t.kind)) out.push(keepEvidence(t));
  }
  return out;
}

const TRIGGER_RANK = new Map([['command', 0], ['keyword', 1], ['path', 2]]);

function safeMemoryTriggers(row, triggers) {
  if (!Array.isArray(triggers) || !triggers.length) return [];
  const stale = row.source_type === 'external' && hasLegacyClaudeTriggers(safeParseJsonObject(row.source_evidence_json));
  const valid = triggers.filter((t) => VALID_TRIGGER_KINDS.has(t.kind) &&
    !(stale && isClaudeDerivedTrigger(t)) && !t.value.includes('[已脱敏:'));
  const ordered = valid.filter((t) => TRIGGER_RANK.has(t.kind))
    .sort((a, b) => TRIGGER_RANK.get(a.kind) - TRIGGER_RANK.get(b.kind));
  const hits = findContextualTriggerCredentials({ title: row.title, body: row.guidance }, ordered.map((t) => t.value));
  const drop = new Set(ordered.filter((_, i) => hits[i].length));
  return valid.filter((t) => TRIGGER_RANK.has(t.kind) ? !drop.has(t) : !findTriggerCredentials(t.value).length);
}

/** 在替换旧条件之前，用合并后的标题、正文和所有类别执行与送达索引相同的安全检查。 */
export function reminderPatchIssue(before, patch) {
  const triggers = Array.isArray(patch.triggers)
    ? mergeTriggerUpdate(before.triggers, patch.triggers, patch.triggerKinds) : before.triggers;
  if (before.tier === 'T1' && Array.isArray(patch.triggers) && (patch.tier ?? 'T2') === 'T2' &&
      triggers.some(t => t.kind === 'command' && isBroadCommandPattern(t.value))) {
    return { code: 'INVALID_PARAMS', message: '原命令提醒过宽，请先收窄条件再启用情境提醒' };
  }
  const row = { title: patch.title ?? before.title, guidance: patch.body ?? before.body ?? before.guidance };
  if (safeMemoryTriggers(row, triggers).length !== triggers.length) {
    return { code: 'SECRET_DETECTED', message: '合并后的提醒条件含疑似凭据，已保留原件' };
  }
  return null;
}

function buildFtsExtra(row, triggers) {
  const parts = [
    row.description,
    row.why,
    row.how_to_apply,
    row.category,
    row.memory_type,
    row.stack_tag,
    ...(Array.isArray(triggers) ? triggers.filter((t) => t.kind !== 'fingerprint').map((t) => t.value) : [])
  ];
  return parts.map((p) => redactCredentials(String(p ?? '')).text.trim()).filter(Boolean).join('\n');
}

/**
 * 同步单条记忆的全文检索行（FTS5 不可用时静默跳过）
 */
function refreshMemoryFtsInTx(db, memoryId) {
  if (!tableExists(db, 'memories_fts')) return;
  const id = Math.trunc(Number(memoryId));
  if (!Number.isInteger(id) || id <= 0) return;
  db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
  const row = db.prepare('SELECT * FROM project_memories WHERE id = ?').get(id);
  if (!row) return;
  const triggers = loadTriggersForIds(db, [id]).get(id) || [];
  db.prepare('INSERT INTO memories_fts (rowid, title, body, extra) VALUES (?, ?, ?, ?)').run(
    id,
    redactCredentials(String(row.title || '')).text,
    redactCredentials(String(row.guidance || '')).text,
    buildFtsExtra(row, safeMemoryTriggers(row, triggers))
  );
}

function rebuildMemoriesFtsInTx(db) {
  if (!tableExists(db, 'memories_fts')) return 0;
  db.exec('DELETE FROM memories_fts;');
  const rows = db.prepare('SELECT id FROM project_memories').all();
  for (const r of rows) refreshMemoryFtsInTx(db, r.id);
  return rows.length;
}

/**
 * 在事务内硬删除一条记忆行（连同触发器与检索行；证据账本与修订历史保留）
 */
export function deleteMemoryRowInTx(db, memoryId) {
  const id = Math.trunc(Number(memoryId));
  if (!Number.isInteger(id) || id <= 0) return 0;
  db.prepare('DELETE FROM memory_triggers WHERE memory_id = ?').run(id);
  if (tableExists(db, 'memories_fts')) {
    db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
  }
  return Number(db.prepare('DELETE FROM project_memories WHERE id = ?').run(id)?.changes || 0);
}

function pickEnum(raw, validSet, fallback) {
  const clean = String(raw ?? '').trim();
  return validSet.has(clean) ? clean : fallback;
}

function readOptionalNumber(memory, camel, snake) {
  const raw = memory[camel] ?? memory[snake];
  if (raw === undefined || raw === null || raw === '') return { has: false, value: null };
  const n = Number(raw);
  return Number.isFinite(n) ? { has: true, value: n } : { has: false, value: null };
}

/**
 * 按 (workspace_hash, scope, title) 幂等写入或合并更新记忆索引行（触发器取并集，正文以新值为准）
 * 新增字段：memoryType、description、why、howToApply、hosts、filePath、contentHash、externalRef、tier、pinned、
 * health、confidence、reviewDueMs、governance；triggers 与便捷数组见 normalizeTriggerInputs
 */
export function upsertProjectMemory(memory, { dataDir, skipIfLocked = true, now = Date.now(), verifySource, backfillHashFor } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock' };
    }
    const nowMs = normalizeNowMs(now);
    const n = normalizeMemoryWrite(memory);
    if (!n) {
      return { skipped: false, id: null, created: false, updated: false };
    }

    const outcome = runWriteTransaction(dataDir, db => {
      if (n.scope === 'project_shared' && hasInboxFileIntent(db, 'memory_shared', n.workspaceHash)) {
        return { ok: false, reason: 'recovery_required', error: '正在核对共享提案，已暂停同步' };
      }
      if (n.scope === 'project_shared' && verifySource && !verifySource()) {
        return { ok: false, reason: 'source_changed', error: '共享文件已经变化，下次同步时重新读取' };
      }
      if (n.scope === 'project_shared' && verifySource && backfillHashFor) {
        // 旧版本已经同步且内容未变时只补来源证明，不制造修订和最近变更。
        const updated = db.prepare(`UPDATE project_memories SET content_hash=?
          WHERE id=? AND workspace_hash=? AND scope='project_shared' AND source_type='native'
            AND title=? AND guidance=? AND category=? AND COALESCE(content_hash, '')=''`)
          .run(n.contentHash, backfillHashFor, n.workspaceHash, n.title, n.guidance, n.category);
        if (updated.changes !== 1) return { ok: false, reason: 'source_changed', error: '共享记录已变化，稍后重新同步' };
        return { ok: true, id: backfillHashFor, hashOnly: true };
      }
      return upsertNormalizedMemoryInTx(db, n, memory.replaceTriggers, nowMs);
    });
    return { skipped: false, ...outcome };
  } catch {
    return { skipped: false, id: null, created: false, updated: false };
  }
}

/** 与记忆文件、修订、提案一起提交时，调用方在同一事务内先按归一化后的唯一键核对文件。 */
export function upsertNormalizedMemoryInTx(db, n, replaceTriggers, nowMs) {
  // 唯一键含 external_ref：天工记忆（external_ref 为空）只与天工记忆合并，外部记忆按来源文件区分
  const existing = db.prepare(
    'SELECT * FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ? AND external_ref = ?'
  ).get(n.workspaceHash, n.scope, n.title, n.externalRef);

  if (!existing) {
    const id = insertNormalizedMemoryInTx(db, n, nowMs);
    return { id, created: true, updated: false };
  }

  const mergedAnchors = mergeCodeAnchorsUnique(safeParseJsonArray(existing.code_anchors_json), n.codeAnchors);
  const prevEvidence = safeParseJsonObject(existing.source_evidence_json);
  const mergedEvidence = redactCredentialsDeep({ ...prevEvidence, ...n.evidence }).value;

  const nextGuidance = n.guidance ? n.guidance : String(existing.guidance || '');
  const nextStackTag = n.stackTag || String(existing.stack_tag || '');
  const nextSourceType = n.has.sourceType ? n.sourceType : String(existing.source_type || 'native');
  const nextCategory = n.has.category ? n.category : String(existing.category || 'general');
  const nextStatus = n.has.status ? n.status : String(existing.status || 'active');
  const nextHitCount = n.hitCount.has
    ? Math.max(Number(existing.hit_count || 0), n.hitCount.value)
    : Number(existing.hit_count || 0);
  const prevLastHit = existing.last_hit_ms !== null && existing.last_hit_ms !== undefined
    ? Number(existing.last_hit_ms)
    : null;
  const nextLastHit = n.lastHitMs.has
    ? (prevLastHit !== null ? Math.max(prevLastHit, n.lastHitMs.value) : n.lastHitMs.value)
    : prevLastHit;
  const pick = (has, next, prev) => (has ? next : prev);

  db.prepare(`
    UPDATE project_memories
    SET stack_tag = ?, source_type = ?, category = ?, guidance = ?,
        code_anchors_json = ?, source_evidence_json = ?, status = ?,
        hit_count = ?, last_hit_ms = ?, updated_ms = ?,
        memory_type = ?, description = ?, why = ?, how_to_apply = ?, hosts_json = ?,
        file_path = ?, content_hash = ?, external_ref = ?, tier = ?, pinned = ?, health = ?,
        confidence = ?, review_due_ms = ?, governance = ?, external_state = ?
    WHERE id = ?
  `).run(
    safeIdentifier(nextStackTag),
    nextSourceType,
    redactCredentials(nextCategory).text,
    redactCredentials(nextGuidance).text,
    JSON.stringify(mergedAnchors),
    JSON.stringify(mergedEvidence),
    nextStatus,
    nextHitCount,
    nextLastHit,
    nowMs,
    pick(n.has.memoryType, n.memoryType, String(existing.memory_type || 'lesson')),
    pick(n.has.description, n.description, redactCredentials(String(existing.description || '')).text),
    pick(n.has.why, n.why, redactCredentials(String(existing.why || '')).text),
    pick(n.has.howToApply, n.howToApply, redactCredentials(String(existing.how_to_apply || '')).text),
    JSON.stringify(n.has.hosts ? n.hosts : cleanHosts(safeParseJsonArray(existing.hosts_json))),
    pick(n.has.filePath, n.filePath, String(existing.file_path || '')),
    pick(n.has.contentHash, n.contentHash, String(existing.content_hash || '')),
    pick(n.has.externalRef, n.externalRef, String(existing.external_ref || '')),
    pick(n.has.tier, n.tier, String(existing.tier || DEFAULT_MEMORY_TIER)),
    pick(n.has.pinned, n.pinned, Number(existing.pinned || 0)),
    pick(n.has.health, n.health, String(existing.health || 'observing')),
    n.confidence.has ? n.confidence.value : Number(existing.confidence ?? 0.5),
    n.reviewDueMs.has ? Math.trunc(n.reviewDueMs.value) : (existing.review_due_ms ?? null),
    pick(n.has.governance, n.governance, String(existing.governance || 'approved')),
    pick(n.has.externalState, n.externalState, String(existing.external_state || '')),
    existing.id
  );
  if (replaceTriggers === true) {
    replaceTriggersInTx(db, Number(existing.id), n.triggers, nowMs);
  } else {
    insertTriggersInTx(db, Number(existing.id), n.triggers, nowMs);
  }
  // 标题或正文改了之后，原有触发器连同新的标题、正文再合并识别一次
  dropContextualTriggerRows(db, { memoryId: Number(existing.id) });
  refreshMemoryFtsInTx(db, Number(existing.id));
  return { id: Number(existing.id), created: false, updated: true };
}

/**
 * 归一化一条记忆写入输入（正文、为什么、适用条件、来源证据入库前统一脱敏）；标题为空返回 null
 */
export function normalizeMemoryWrite(memory) {
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return null;
  if (unsafeMemoryPath(memory.filePath ?? memory.file_path) || unsafeMemoryPath(memory.externalRef ?? memory.external_ref)) return null;
  const title = redactCredentials(String(memory.title ?? '').trim()).text.trim();
  if (!title) return null;
  const has = (camel, snake) => memory[camel] !== undefined || Boolean(snake && memory[snake] !== undefined);
  const rawScope = String(memory.scope ?? 'project_private').trim();
  const rawSourceType = String(memory.sourceType ?? memory.source_type ?? 'native').trim();
  const hasExplicitStatus = typeof memory.status === 'string' && VALID_MEMORY_STATUSES.has(memory.status.trim());
  const hitRaw = memory.hitCount ?? memory.hit_count;
  const lastHitRaw = memory.lastHitMs ?? memory.last_hit_ms;
  const triggers = normalizeTriggerInputs(memory);
  return {
    title,
    scope: VALID_MEMORY_SCOPES.has(rawScope) ? rawScope : 'project_private',
    workspaceHash: safeIdentifier(memory.workspaceHash ?? memory.workspace_hash),
    stackTag: safeIdentifier(memory.stackTag ?? memory.stack_tag),
    sourceType: VALID_MEMORY_SOURCES.has(rawSourceType) ? rawSourceType : 'native',
    category: redactCredentials(String(memory.category ?? 'general')).text.trim() || 'general',
    status: hasExplicitStatus ? memory.status.trim() : 'active',
    guidance: redactCredentials(String(memory.guidance ?? memory.body ?? '')).text,
    memoryType: pickEnum(memory.memoryType ?? memory.memory_type, VALID_MEMORY_TYPES, 'lesson'),
    description: redactCredentials(String(memory.description ?? '')).text.trim(),
    why: redactCredentials(String(memory.why ?? '')).text.trim(),
    howToApply: redactCredentials(String(memory.howToApply ?? memory.how_to_apply ?? '')).text.trim(),
    hosts: cleanHosts(memory.hosts),
    filePath: String(memory.filePath ?? memory.file_path ?? '').trim(),
    contentHash: safeIdentifier(memory.contentHash ?? memory.content_hash),
    externalRef: String(memory.externalRef ?? memory.external_ref ?? '').trim(),
    externalState: VALID_EXTERNAL_STATES.has(String(memory.externalState ?? memory.external_state ?? ''))
      ? String(memory.externalState ?? memory.external_state)
      : '',
    // 未显式指定档位时：带触发器的记忆进情境提醒档（T2），否则为开局索引档（T1）
    tier: pickEnum(memory.tier, VALID_MEMORY_TIERS, triggers.length > 0 ? 'T2' : DEFAULT_MEMORY_TIER),
    health: pickEnum(memory.health, VALID_MEMORY_HEALTH, 'observing'),
    governance: pickEnum(memory.governance, VALID_MEMORY_GOVERNANCE, 'approved'),
    pinned: memory.pinned === true || Number(memory.pinned) === 1 ? 1 : 0,
    confidence: readOptionalNumber(memory, 'confidence', 'confidence'),
    reviewDueMs: readOptionalNumber(memory, 'reviewDueMs', 'review_due_ms'),
    triggers,
    codeAnchors: mergeCodeAnchorsUnique([], memory.codeAnchors ?? memory.code_anchors),
    evidence: redactCredentialsDeep(sanitizePlainObject(memory.sourceEvidence ?? memory.source_evidence)).value,
    hitCount: Number.isFinite(Number(hitRaw))
      ? { has: true, value: Math.max(0, Math.trunc(Number(hitRaw))) }
      : { has: false, value: 0 },
    lastHitMs: lastHitRaw !== undefined && lastHitRaw !== null && Number.isFinite(Number(lastHitRaw))
      ? { has: true, value: Math.trunc(Number(lastHitRaw)) }
      : { has: false, value: null },
    createdMs: Number.isFinite(Number(memory.createdMs)) && Number(memory.createdMs) > 0 ? Math.trunc(Number(memory.createdMs)) : 0,
    explicitId: Number.isInteger(Number(memory.id)) && Number(memory.id) > 0 ? Math.trunc(Number(memory.id)) : 0,
    has: {
      sourceType: has('sourceType', 'source_type'),
      category: Boolean(memory.category),
      status: hasExplicitStatus,
      memoryType: has('memoryType', 'memory_type'),
      description: has('description'),
      why: has('why'),
      howToApply: has('howToApply', 'how_to_apply'),
      hosts: has('hosts'),
      filePath: has('filePath', 'file_path'),
      contentHash: has('contentHash', 'content_hash'),
      externalRef: has('externalRef', 'external_ref'),
      externalState: has('externalState', 'external_state'),
      tier: has('tier'),
      pinned: has('pinned'),
      health: has('health'),
      governance: has('governance')
    }
  };
}

function insertNormalizedMemoryInTx(db, n, nowMs, { useExplicitId = false } = {}) {
  const columns = [
    'scope', 'workspace_hash', 'stack_tag', 'source_type', 'category', 'title', 'guidance',
    'code_anchors_json', 'source_evidence_json', 'status', 'hit_count', 'last_hit_ms', 'created_ms', 'updated_ms',
    'memory_type', 'description', 'why', 'how_to_apply', 'hosts_json', 'file_path', 'content_hash', 'external_ref',
    'tier', 'pinned', 'health', 'confidence', 'review_due_ms', 'governance', 'external_state'
  ];
  const values = [
    n.scope,
    n.workspaceHash,
    n.stackTag,
    n.sourceType,
    n.category,
    n.title,
    n.guidance,
    JSON.stringify(n.codeAnchors),
    JSON.stringify(n.evidence),
    n.status,
    n.hitCount.value,
    n.lastHitMs.value,
    n.createdMs || nowMs,
    nowMs,
    n.memoryType,
    n.description,
    n.why,
    n.howToApply,
    JSON.stringify(n.hosts),
    n.filePath,
    n.contentHash,
    n.externalRef,
    n.tier,
    n.pinned,
    n.health,
    n.confidence.has ? n.confidence.value : 0.5,
    n.reviewDueMs.has ? Math.trunc(n.reviewDueMs.value) : null,
    n.governance,
    n.sourceType === 'external' ? (n.externalState || 'active') : ''
  ];
  if (useExplicitId && n.explicitId > 0) {
    columns.unshift('id');
    values.unshift(n.explicitId);
  }
  const res = db.prepare(
    `INSERT INTO project_memories (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  ).run(...values);
  const id = useExplicitId && n.explicitId > 0 ? n.explicitId : Number(res.lastInsertRowid);
  insertTriggersInTx(db, id, n.triggers, nowMs);
  refreshMemoryFtsInTx(db, id);
  return id;
}

/**
 * 在事务内新建一条记忆行（restoreId 为正整数时按原编号恢复，供回滚「删除」使用）；返回新编号
 */
export function insertMemoryRowInTx(db, memory, { now = Date.now(), restoreId = 0 } = {}) {
  const n = normalizeMemoryWrite(memory);
  if (!n) throw new Error('记忆标题不能为空');
  if (restoreId > 0) n.explicitId = Math.trunc(Number(restoreId));
  return insertNormalizedMemoryInTx(db, n, normalizeNowMs(now), { useExplicitId: restoreId > 0 });
}

/**
 * 查询记忆索引列表（只读 Fail-Open；附带每条记忆的触发器）
 */
export function listProjectMemories({
  dataDir,
  workspaceHash,
  scope,
  status,
  excludeArchived = false,
  stackTag,
  memoryType,
  sourceType,
  ids,
  limit
} = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const clauses = [];
    const params = [];
    if (workspaceHash !== undefined && workspaceHash !== null) {
      clauses.push('workspace_hash = ?');
      params.push(String(workspaceHash).trim());
    }
    if (typeof scope === 'string' && scope.trim()) {
      clauses.push('scope = ?');
      params.push(scope.trim());
    }
    if (typeof status === 'string' && status.trim()) {
      clauses.push('status = ?');
      params.push(status.trim());
    } else if (excludeArchived === true) {
      clauses.push("status <> 'archived'");
    }
    if (typeof stackTag === 'string' && stackTag.trim()) {
      clauses.push('stack_tag = ?');
      params.push(stackTag.trim());
    }
    if (typeof memoryType === 'string' && memoryType.trim()) {
      clauses.push('memory_type = ?');
      params.push(memoryType.trim());
    }
    if (typeof sourceType === 'string' && sourceType.trim()) {
      clauses.push('source_type = ?');
      params.push(sourceType.trim());
    }
    if (Array.isArray(ids)) {
      const cleanIds = ids.map((id) => Math.trunc(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
      if (cleanIds.length === 0) return [];
      clauses.push(`id IN (${cleanIds.map(() => '?').join(', ')})`);
      params.push(...cleanIds);
    }

    let sql = `SELECT *, ${lastUsedSql()} FROM project_memories`;
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY pinned DESC, COALESCE(last_hit_ms, 0) DESC, updated_ms DESC, id DESC';

    const numLimit = Number(limit);
    if (Number.isFinite(numLimit) && numLimit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(numLimit));
    }

    const rows = db.prepare(sql).all(...params);
    const triggerMap = loadTriggersForIds(db, rows.map((r) => r.id));
    return rows.map((r) => mapMemoryRow(r, triggerMap.get(Number(r.id)) || []));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 按编号读取单条记忆（只读 Fail-Open，未找到返回 null）
 */
export function getProjectMemoryById(id, { dataDir } = {}) {
  const numId = Math.trunc(Number(id));
  if (!Number.isInteger(numId) || numId <= 0) return null;
  const list = listProjectMemories({ dataDir, ids: [numId] });
  return list[0] || null;
}

function computeDefaultProposalDedupeKey(workspaceHash, targetKind, title) {
  const normTitle = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(`${workspaceHash}|${targetKind}|${normTitle}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * 创建演进收件箱提案（pending 态按 dedupe_key 去重并累加证据；达到 inboxSoftCap 拒收并记 inbox_full 事件）
 */
export function createInboxProposal(
  proposal,
  { dataDir, inboxSoftCap = 100, skipIfLocked = true, now = Date.now() } = {}
) {
  return writeInboxProposal(proposal, { dataDir, inboxSoftCap, skipIfLocked, now });
}

/** 提炼报告与收件箱共用调用方事务，出错交给调用方回滚，提交前不写外部日志。 */
export function createInboxProposalInTx(db, proposal, { inboxSoftCap = 100, now = Date.now() } = {}) {
  if (!db?.isTransaction) throw new Error('提案必须与提炼报告在同一事务内写入');
  return writeInboxProposal(proposal, { dbInTx: db, inboxSoftCap, now });
}

// 即时提案必须绑定出题时的原件与修订。不能仅按标题或编号，在用户确认旧稿后写到新版本上。
export function memoryProposalBaseInTx(db, targetKind, workspaceHash, title, draft) {
  const scope = { memory_private: 'project_private', memory_global: 'global', memory_stack: 'stack' }[targetKind];
  const owner = scope && findMemoryUniqueKeyOwnerInTx(db, {
    workspaceHash: scope === 'project_private' ? workspaceHash : '', scope, title: draft.title || title
  });
  const target = scope ? owner?.id : draft.memoryId;
  const ids = new Set([target, ...(draft.supersedes || [])].filter(Boolean));
  const revision = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?');
  const basis = [...ids].map(id => {
    const memory = readMemorySnapshotInTx(db, id);
    if (!memory) return [id, null];
    const { hitCount, lastHitMs, ...content } = memory;
    return [id, revision.get(id).id, content];
  });
  return createHash('sha256').update(JSON.stringify([targetKind, workspaceHash, title, draft, target, basis])).digest('hex');
}

function writeInboxProposal(proposal, { dbInTx, dataDir, inboxSoftCap, skipIfLocked, now }) {
  try {
    if (!dbInTx && shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, rejected: false, reason: 'exclusive_lock' };
    }
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      return { skipped: false, rejected: true, reason: 'invalid_proposal' };
    }

    // 提案标题与证据、草案一样入库前脱敏（去重键按脱敏后的标题计算）
    const title = redactCredentials(String(proposal.title ?? '').trim()).text.trim();
    const rawTargetKind = String(proposal.targetKind ?? proposal.target_kind ?? '').trim();
    const targetKind = VALID_INBOX_TARGETS.has(rawTargetKind) ? rawTargetKind : '';
    if (!title || !targetKind) {
      return { skipped: false, rejected: true, reason: 'invalid_proposal' };
    }

    const workspaceHash = safeIdentifier(proposal.workspaceHash ?? proposal.workspace_hash);
    const rationale = redactCredentials(String(proposal.rationale ?? '').trim()).text;
    const dedupeKey = safeIdentifier(proposal.dedupeKey ?? proposal.dedupe_key) ||
      computeDefaultProposalDedupeKey(workspaceHash, targetKind, title);
    // 提案证据与草案入库前统一脱敏（密钥、令牌、口令、连接串）
    const inEvidence = redactCredentialsDeep(sanitizePlainObject(proposal.evidence)).value;
    const fromReport = inEvidence?.source === 'evolve_report';
    if (fromReport && !dbInTx) return { skipped: false, rejected: true, reason: 'invalid_source' };
    const rawDraft = proposal.draftPayload ?? proposal.draft_payload ?? {};
    if (targetKind === 'rule_patch' && !validateRulePatchDraft(rawDraft).ok) {
      return { skipped: false, rejected: true, reason: 'invalid_rule_patch' };
    }
    let draftPayloadJson;
    if (typeof rawDraft === 'string') {
      try {
        draftPayloadJson = JSON.stringify(redactCredentialsDeep(JSON.parse(rawDraft)).value);
      } catch {
        draftPayloadJson = redactCredentials(rawDraft).text;
      }
    } else {
      draftPayloadJson = JSON.stringify(
        redactCredentialsDeep(Array.isArray(rawDraft) ? rawDraft : sanitizePlainObject(rawDraft)).value
      );
    }
    const rawTax = proposal.estimatedTokenTax ?? proposal.estimated_token_tax;
    const estimatedTokenTax = rawTax !== undefined && rawTax !== null && Number.isFinite(Number(rawTax))
      ? Math.max(0, Math.trunc(Number(rawTax)))
      : null;
    const safeCap = Number.isFinite(Number(inboxSoftCap)) && Number(inboxSoftCap) > 0
      ? Math.trunc(Number(inboxSoftCap))
      : 100;
    const nowMs = normalizeNowMs(now);

    const write = (db) => {
      const verification = readVerificationScope(db);
      const sources = [inEvidence.conversationId, ...(Array.isArray(inEvidence.conversationIds) ? inEvidence.conversationIds : [])];
      if (verification.hashes.has(workspaceHash) || sources.some(cid => verification.conversations.has(cid))) {
        return { skipped: false, rejected: true, reason: 'verification_only' };
      }
      if (!fromReport && (targetKind === 'memory_update' && Number.isSafeInteger(safeParseJsonObject(draftPayloadJson).memoryId) ||
          inEvidence.routeKind && ['memory_private', 'memory_global', 'memory_stack'].includes(targetKind))) {
        inEvidence.memoryBase = memoryProposalBaseInTx(db, targetKind, workspaceHash, title, JSON.parse(draftPayloadJson));
        // 即时提案没有提炼报告。原件、草案、来源及会话都相同，不能反复打扰用户。
        const rejected = db.prepare(`SELECT evidence_json FROM evolution_inbox WHERE dedupe_key=? AND status='rejected'
          AND workspace_hash=? AND target_kind=? AND draft_payload_json=?`);
        for (const prior of rejected.iterate(dedupeKey, workspaceHash, targetKind, draftPayloadJson)) {
          const old = safeParseJsonObject(prior.evidence_json);
          if (old.memoryBase === inEvidence.memoryBase && old.source === inEvidence.source &&
              old.conversationId === inEvidence.conversationId) return { rejected: true, reason: 'unchanged_evidence' };
        }
      }
      const existing = db.prepare(
        "SELECT * FROM evolution_inbox WHERE dedupe_key = ? AND status = 'pending'"
      ).get(dedupeKey);

      if (existing) {
        if (db.prepare('SELECT 1 FROM schema_meta WHERE key=?').get('inbox_file_intent:' + existing.id)) {
          return { rejected: true, reason: 'recovery_required' };
        }
        const prior = safeParseJsonObject(existing.evidence_json);
        // 即时记忆的同名待审项只合并相同草案。改写提醒条件时不能沿用旧稿并回报成功。
        if (!fromReport && (inEvidence.routeKind || targetKind === 'memory_update') &&
            (existing.draft_payload_json !== draftPayloadJson || prior.memoryBase !== inEvidence.memoryBase)) {
          return { rejected: true, reason: 'dedupe_conflict' };
        }
        if ((prior.source === 'evolve_report') !== fromReport || (fromReport && prior.sourceKind !== inEvidence.sourceKind) ||
            dbInTx && (existing.workspace_hash !== workspaceHash || existing.target_kind !== targetKind ||
            existing.draft_payload_json !== draftPayloadJson)) {
          return { rejected: true, reason: 'dedupe_conflict' };
        }
        const mergedEvidence = mergeEvidenceObjects(prior, inEvidence);
        if (fromReport) {
          // 保留整数外键。旧式字符串合并仅用于展示，不能用来重建回合许可。
          for (const key of ['memoryIds', 'signalIds', 'eventIds']) {
            mergedEvidence[key] = [...new Set([...(prior[key] || []), ...inEvidence[key]])].slice(-4096);
          }
          if (inEvidence.expansionEventIds) mergedEvidence.expansionEventIds = inEvidence.expansionEventIds;
        }
        db.prepare('UPDATE evolution_inbox SET evidence_json = ? WHERE id = ?').run(
          JSON.stringify(redactCredentialsDeep(mergedEvidence).value),
          existing.id
        );
        return {
          rejected: false,
          deduplicated: true,
          id: Number(existing.id),
          dedupeKey
        };
      }

      const countRow = db.prepare("SELECT COUNT(*) AS c FROM evolution_inbox WHERE status = 'pending'").get();
      const pendingCount = Number(countRow?.c || 0);
      if (pendingCount >= safeCap) {
        return {
          rejected: true,
          deduplicated: false,
          reason: 'inbox_full',
          pendingCount,
          inboxSoftCap: safeCap
        };
      }

      const res = db.prepare(`
        INSERT INTO evolution_inbox (
          created_ms, workspace_hash, target_kind, title, rationale,
          evidence_json, draft_payload_json, dedupe_key, estimated_token_tax, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(
        nowMs,
        workspaceHash,
        targetKind,
        title,
        rationale,
        JSON.stringify(inEvidence),
        draftPayloadJson,
        dedupeKey,
        estimatedTokenTax
      );

      return {
        rejected: false,
        deduplicated: false,
        id: Number(res.lastInsertRowid),
        dedupeKey
      };
    };
    const outcome = dbInTx ? write(dbInTx) : runWriteTransaction(dataDir, write);

    if (!dbInTx && outcome.rejected && outcome.reason === 'inbox_full') {
      try {
        appendEvent(
          {
            ts: nowMs,
            event: 'Evolution',
            rule: 'inbox_full',
            action: 'reject',
            target: title.slice(0, 80),
            reason: `演进收件箱 pending 提案已达软上限（${outcome.pendingCount}/${outcome.inboxSoftCap}），拒收新提案`
          },
          { dataDir: resolveDataDirArg(dataDir) }
        );
      } catch {
        // 审计日志 Fail-Open
      }
    }

    return { skipped: false, ...outcome };
  } catch (err) {
    if (dbInTx) throw err;
    return { skipped: false, rejected: false };
  }
}

/**
 * 查询演进收件箱提案列表（只读 Fail-Open）
 */
export function listInboxProposals({ dataDir, workspaceHash, status, targetKind, limit, proposalId } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const clauses = [];
    const params = [];
    if (proposalId !== undefined) {
      if (!Number.isSafeInteger(proposalId) || proposalId <= 0) return [];
      clauses.push('id = ?');
      params.push(proposalId);
    }
    if (workspaceHash !== undefined && workspaceHash !== null) {
      clauses.push('workspace_hash = ?');
      params.push(String(workspaceHash).trim());
    }
    if (typeof status === 'string' && status.trim()) {
      clauses.push('status = ?');
      params.push(status.trim());
    }
    if (typeof targetKind === 'string' && targetKind.trim()) {
      clauses.push('target_kind = ?');
      params.push(targetKind.trim());
    }

    let sql = 'SELECT * FROM evolution_inbox';
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY created_ms DESC, id DESC';

    const numLimit = Number(limit);
    if (Number.isFinite(numLimit) && numLimit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(numLimit));
    }

    const rows = db.prepare(sql).all(...params);
    return rows.map(mapInboxRow);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 6. 供 W3 / W4 / 摩擦采集器复用的基础状态更新与汇总辅助
// =============================================================================

/**
 * 批量累计项目记忆命中次数与最近命中时间
 */
export function recordMemoryHits(ids, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const cleanIds = [];
    const seen = new Set();
    if (Array.isArray(ids)) {
      for (const rawId of ids) {
        const id = Math.trunc(Number(rawId));
        if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
          seen.add(id);
          cleanIds.push(id);
        }
      }
    }
    if (cleanIds.length === 0) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const updated = runWriteTransaction(dataDir, (db) => {
      const stmt = db.prepare(`
        UPDATE project_memories
        SET hit_count = hit_count + 1,
            last_hit_ms = CASE
              WHEN last_hit_ms IS NULL OR last_hit_ms < ? THEN ?
              ELSE last_hit_ms
            END,
            updated_ms = ?
        WHERE id = ?
      `);
      let count = 0;
      for (const id of cleanIds) {
        const res = stmt.run(nowMs, nowMs, nowMs, id);
        count += Number(res?.changes || 0);
      }
      return count;
    });

    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 更新单条项目记忆状态（active | stale | archived）
 */
export function updateMemoryStatus(id, status, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const numId = Math.trunc(Number(id));
    const cleanStatus = String(status ?? '').trim();
    if (!Number.isInteger(numId) || numId <= 0 || !VALID_MEMORY_STATUSES.has(cleanStatus)) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const updated = runWriteTransaction(dataDir, (db) => {
      const res = db.prepare("UPDATE project_memories SET status = ?, updated_ms = ? WHERE id = ? AND tier NOT IN ('T3','T4')").run(
        cleanStatus,
        nowMs,
        numId
      );
      return Number(res?.changes || 0);
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 待审提案只能结束一次。记忆维护在实际写入的事务内批准，这里只开放驳回。
 */
export function decideInboxProposal(id, status, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const numId = Math.trunc(Number(id));
    const cleanStatus = String(status ?? '').trim();
    if (!Number.isInteger(numId) || numId <= 0 || !['approved', 'rejected'].includes(cleanStatus)) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const updated = runWriteTransaction(dataDir, (db) => {
      const res = db.prepare(`
        UPDATE evolution_inbox SET status = ?, decided_ms = ?
        WHERE id = ? AND status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='inbox_file_intent:' || evolution_inbox.id)
          AND (target_kind NOT IN ('stale_cleanup','tier_change','rule_patch','tiangong_calibration') OR ? = 'rejected')
          AND (target_kind <> 'tiangong_calibration' OR NOT EXISTS (
            SELECT 1 FROM schema_meta WHERE key='setting_calibration_intent'
              AND CASE WHEN json_valid(value) THEN json_extract(value,'$.proposalId')=evolution_inbox.id ELSE 1 END
          ))
      `).run(cleanStatus, nowMs, numId, cleanStatus);
      return Number(res?.changes || 0);
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 消化未处理的 memory_hit 与 user_correction（#memory-stale）反馈信号，同步更新命中计数与过时状态
 */
export function consumeMemoryFeedbackSignals({
  dataDir,
  now = Date.now(),
  skipIfLocked = true,
  resolveStackTags = null
} = {}) {
  const empty = {
    skipped: false,
    processedHits: 0,
    hitUpdates: 0,
    processedDeliveries: 0,
    deliveryEvents: 0,
    processedCorrections: 0,
    staledMemories: 0,
    affectedWorkspaces: [],
    rebuiltWorkspaces: []
  };
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ...empty, skipped: true, reason: 'exclusive_lock' };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) {
      return empty;
    }

    const nowMs = normalizeNowMs(now);
    const res = runWriteTransaction(dataDir, (db) => {
      const rows = db.prepare(`
        SELECT id, ts, workspace_hash, conversation_id, signal_type, target, payload_json
        FROM friction_signals
        WHERE processed = 0 AND signal_type IN ('memory_hit', 'user_correction', 'memory_delivery')
        ORDER BY ts ASC, id ASC
        LIMIT 500
      `).all();

      if (rows.length === 0) {
        return {
          processedHits: 0,
          hitUpdates: 0,
          processedDeliveries: 0,
          deliveryEvents: 0,
          processedCorrections: 0,
          staledMemories: 0,
          affectedWorkspaces: [],
          hasSharedOrGlobalStale: false
        };
      }

      const verification = readVerificationScope(db);
      const stmtHitMem = db.prepare(`
        UPDATE project_memories
        SET hit_count = hit_count + 1,
            last_hit_ms = CASE
              WHEN last_hit_ms IS NULL OR last_hit_ms < ? THEN ?
              ELSE last_hit_ms
            END,
            updated_ms = COALESCE(?, updated_ms)
        WHERE id = ?
      `);
      const stmtMarkProcessed = db.prepare('UPDATE friction_signals SET processed = 1 WHERE id = ?');
      // #memory-stale 只作用于按情境命中送达的记忆（旧版召回 memory_hit、情境提醒与守卫），不含开局索引里的全部条目
      const stmtFindConvHits = db.prepare(`
        SELECT payload_json
        FROM friction_signals
        WHERE (signal_type = 'memory_hit' OR (signal_type = 'memory_delivery' AND target IN ('context_reminder', 'guard')))
          AND conversation_id = ?
          AND ts >= ?
          AND ts <= ?
        ORDER BY ts DESC, id DESC
      `);
      const stmtGetMemMeta = db.prepare('SELECT id, scope, workspace_hash, status FROM project_memories WHERE id = ?');
      const stmtStaleMem = db.prepare(
        "UPDATE project_memories SET status = 'stale', updated_ms = ? WHERE id = ? AND status = 'active' AND tier NOT IN ('T3','T4')"
      );

      let processedHits = 0;
      let hitUpdates = 0;
      let processedDeliveries = 0;
      let deliveryEvents = 0;
      let processedCorrections = 0;
      let staledMemories = 0;
      const affectedWorkspaces = new Set();
      let hasSharedOrGlobalStale = false;

      const extractIds = (payload) => {
        const rawIds = Array.isArray(payload?.ids)
          ? payload.ids
          : (Array.isArray(payload?.memoryIds) ? payload.memoryIds : []);
        const out = [];
        const seen = new Set();
        for (const item of rawIds) {
          const n = Math.trunc(Number(item));
          if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
            seen.add(n);
            out.push(n);
          }
        }
        return out;
      };

      for (const row of rows) {
        const payload = safeParseJsonObject(row.payload_json);
        const signalType = String(row.signal_type || '');
        const sigTs = Number(row.ts) > 0 ? Number(row.ts) : nowMs;
        const testOnly = verification.excludes(row.workspace_hash, row.conversation_id);
        // 验收保留命中线索和送达原件，但不得改写正式排序、停用记忆或成为治理依据。
        if (testOnly && (signalType === 'memory_hit' || signalType === 'user_correction')) {
          stmtMarkProcessed.run(row.id);
          if (signalType === 'memory_hit') processedHits++;
          else processedCorrections++;
          continue;
        }

        if (signalType === 'memory_hit') {
          const ids = extractIds(payload);
          for (const memId of ids) {
            const uRes = stmtHitMem.run(sigTs, sigTs, nowMs, memId);
            hitUpdates += Number(uRes?.changes || 0);
          }
          stmtMarkProcessed.run(row.id);
          processedHits += 1;
          continue;
        }

        if (signalType === 'memory_delivery') {
          // 情境提醒与守卫保留真实命中次数和时间。送达不修改记忆，避免采集时刻参与 §6.1 的更新时间排序。
          const ids = extractIds(payload);
          const channel = String(payload.channel || row.target || '').trim();
          const isHit = channel === 'context_reminder' || channel === 'guard';
          const detail = {};
          if (channel === 'dispatch_brief') detail.dispatchSignalId = row.id;
          if (payload.workerName) detail.workerName = redactCredentials(String(payload.workerName)).text.slice(0, 120);
          if (payload.trigger && typeof payload.trigger === 'object') {
            detail.trigger = {
              kind: safeIdentifier(payload.trigger.kind).slice(0, 40),
              // 先脱敏再截断：触发器取值截断后的残片不会再被识别
              value: findTriggerCredentials(payload.trigger.value).length ? '' : String(payload.trigger.value || '').slice(0, 160)
            };
          }
          if (Number.isFinite(Number(payload.tokens)) && Number(payload.tokens) > 0) detail.tokens = Math.trunc(Number(payload.tokens));
          if (payload.mode) detail.mode = safeIdentifier(payload.mode).slice(0, 40);
          if (channel === 'guard' && /^[a-f0-9]{32}$/.test(payload.guardId) &&
              /^[a-f0-9]{64}$/.test(payload.commandHash)) {
            detail.guardId = payload.guardId;
            if (typeof payload.permitHash === 'string' && /^[a-f0-9]{64}$/.test(payload.permitHash)) detail.permitHash = payload.permitHash;
            detail.commandHash = payload.commandHash;
            detail.callHash = /^[a-f0-9]{64}$/.test(payload.callHash) ? payload.callHash : '';
            detail.patterns = normalizeGuardPatterns(payload.patterns) || [];
            if (['once', 'retry'].includes(payload.passKind)) detail.passKind = payload.passKind;
            if (['guard_block', 'guard_pass'].includes(payload.guardAction)) detail.guardAction = payload.guardAction;
          }
          for (const memId of ids) {
            const inserted = insertMemoryEventInTx(db, {
              memoryId: memId,
              eventType: 'delivered',
              ts: sigTs,
              conversationId: String(row.conversation_id || ''),
              parentConversationId: String(payload.parentConversationId || ''),
              isSubsession: payload.isSubsession === true,
              channel,
              workspaceHash: String(row.workspace_hash || ''),
              detail
            }, { now: nowMs });
            if (inserted > 0) deliveryEvents += 1;
            if (inserted && detail.guardAction) {
              insertMemoryEventInTx(db, {
                memoryId: memId, eventType: detail.guardAction, channel, ts: sigTs,
                conversationId: row.conversation_id, parentConversationId: payload.parentConversationId,
                isSubsession: payload.isSubsession === true, workspaceHash: row.workspace_hash,
                detail: { ...detail, deliveryId: inserted }
              }, { now: nowMs });
            }
            if (isHit && !testOnly) {
              const uRes = stmtHitMem.run(sigTs, sigTs, null, memId);
              hitUpdates += Number(uRes?.changes || 0);
            }
          }
          stmtMarkProcessed.run(row.id);
          processedDeliveries += 1;
          continue;
        }

        if (signalType === 'user_correction') {
          const targetLower = String(row.target || '').toLowerCase();
          const tagLower = String(payload.tag || '').toLowerCase();
          const isStaleCorrection =
            targetLower.includes('#memory-stale') ||
            tagLower.includes('#memory-stale') ||
            payload.stale === true;

          if (isStaleCorrection) {
            let targetIds = extractIds(payload);
            const convId = String(row.conversation_id || '').trim();
            if (targetIds.length === 0 && convId) {
              const hitRows = stmtFindConvHits.all(convId, sigTs - SEVEN_DAYS_MS, sigTs);
              const collected = new Set();
              for (const hr of hitRows) {
                const hp = safeParseJsonObject(hr.payload_json);
                for (const mid of extractIds(hp)) {
                  collected.add(mid);
                }
              }
              targetIds = Array.from(collected);
            }

            for (const memId of targetIds) {
              const meta = stmtGetMemMeta.get(memId);
              if (!meta) continue;
              const sRes = stmtStaleMem.run(nowMs, memId);
              if (Number(sRes?.changes || 0) > 0) {
                staledMemories += 1;
                if (meta.scope === 'global' || meta.scope === 'stack') {
                  hasSharedOrGlobalStale = true;
                } else if (meta.workspace_hash) {
                  affectedWorkspaces.add(String(meta.workspace_hash));
                }
              }
            }
            if (row.workspace_hash && staledMemories > 0) {
              affectedWorkspaces.add(String(row.workspace_hash));
            }
          }
          stmtMarkProcessed.run(row.id);
          processedCorrections += 1;
        }
      }

      return {
        processedHits,
        hitUpdates,
        processedDeliveries,
        deliveryEvents,
        processedCorrections,
        staledMemories,
        affectedWorkspaces: Array.from(affectedWorkspaces),
        hasSharedOrGlobalStale
      };
    });

    // 若有记忆被标为 stale，同步刷新对应工作区已有索引立即停止召回
    const rebuiltWorkspaces = [];
    if (res.staledMemories > 0) {
      const toRebuild = new Set(res.affectedWorkspaces);
      if (res.hasSharedOrGlobalStale) {
        const projectsDir = join(resolveDataDirArg(dataDir), 'projects');
        if (existsSync(projectsDir)) {
          try {
            for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
              if (entry.isDirectory() && existsSync(join(projectsDir, entry.name, 'memory-index.json'))) {
                toRebuild.add(entry.name);
              }
            }
          } catch {
            // 忽略扫描异常
          }
        }
      }
      for (const wsHash of toRebuild) {
        if (!existsSync(getMemoryIndexPath(wsHash, dataDir))) continue;
        let stackTags = null;
        if (typeof resolveStackTags === 'function') {
          const resolved = resolveStackTags(wsHash);
          if (Array.isArray(resolved)) stackTags = resolved;
        }
        if (stackTags === null) {
          const prevIdx = readMemoryIndex(wsHash, { dataDir });
          stackTags = memoryIndexStackTags(prevIdx);
        }
        rebuildMemoryIndex(wsHash, { dataDir, stackTags, now: nowMs });
        rebuiltWorkspaces.push(wsHash);
      }
    }

    return {
      skipped: false,
      processedHits: res.processedHits,
      hitUpdates: res.hitUpdates,
      processedDeliveries: res.processedDeliveries,
      deliveryEvents: res.deliveryEvents,
      processedCorrections: res.processedCorrections,
      staledMemories: res.staledMemories,
      affectedWorkspaces: res.affectedWorkspaces,
      rebuiltWorkspaces
    };
  } catch {
    return empty;
  }
}

const DETERMINISTIC_SIGNAL_TYPES = new Set([
  'cmd_fail_then_fix',
  'inject',
  'inject_outcome',
  'escape_hatch'
]);
const EVOLVE_SIGNAL_TYPE_SET = new Set(EVOLVE_SIGNAL_TYPES);

function createEmptySignalsBreakdown() {
  return {
    deterministicPending: 0,
    evolvePending: 0,
    byTypeUnprocessed: {
      cmd_fail: 0,
      cmd_fail_then_fix: 0,
      repeat_file_edit: 0,
      gate_intercept: 0,
      memory_intent: 0,
      user_feedback: 0,
      degrade_event: 0,
      inject: 0,
      inject_outcome: 0,
      escape_hatch: 0,
      other: 0
    }
  };
}

/**
 * 获取 evolution.db 各表计数汇总（只读 Fail-Open）
 */
export function getEvolutionSummary({ dataDir, workspaceHash = '' } = {}) {
  const empty = {
    dbExists: false,
    signalsTotal: 0,
    signalsUnprocessed: 0,
    signalsBreakdown: createEmptySignalsBreakdown(),
    memoriesByStatus: { active: 0, stale: 0, archived: 0 },
    inboxByStatus: { pending: 0, approved: 0, rejected: 0 }
  };
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return empty;

    const wsFilter = String(workspaceHash ?? '').trim();
    const sigGroups = db.prepare(`
      SELECT signal_type, processed, COUNT(*) AS c,
        SUM(CASE WHEN processed=0 THEN ${noiseEditSql()} ELSE 0 END) AS noise
      FROM friction_signals
      ${wsFilter ? 'WHERE workspace_hash = ?' : ''}
      GROUP BY signal_type, processed
    `).all(...(wsFilter ? [wsFilter] : []));

    let signalsTotal = 0;
    let signalsUnprocessed = 0;
    const signalsBreakdown = createEmptySignalsBreakdown();
    for (const r of sigGroups) {
      const cnt = Number(r.c || 0);
      const sigType = String(r.signal_type || '').trim();
      const processed = Number(r.processed || 0);
      signalsTotal += cnt;
      if (processed === 0) {
        signalsUnprocessed += cnt;
        if (DETERMINISTIC_SIGNAL_TYPES.has(sigType)) {
          signalsBreakdown.deterministicPending += cnt;
        } else if (EVOLVE_SIGNAL_TYPE_SET.has(sigType)) {
          signalsBreakdown.evolvePending += cnt - Number(r.noise);
        }
        if (Object.prototype.hasOwnProperty.call(signalsBreakdown.byTypeUnprocessed, sigType)) {
          signalsBreakdown.byTypeUnprocessed[sigType] += cnt;
        } else {
          signalsBreakdown.byTypeUnprocessed.other += cnt;
        }
      }
    }

    const memGroups = wsFilter
      ? db.prepare('SELECT status, COUNT(*) AS c FROM project_memories WHERE workspace_hash = ? GROUP BY status').all(wsFilter)
      : db.prepare('SELECT status, COUNT(*) AS c FROM project_memories GROUP BY status').all();
    const memoriesByStatus = { active: 0, stale: 0, archived: 0 };
    for (const r of memGroups) {
      const s = String(r.status || '');
      if (Object.prototype.hasOwnProperty.call(memoriesByStatus, s)) {
        memoriesByStatus[s] = Number(r.c || 0);
      }
    }

    const inboxGroups = wsFilter
      ? db.prepare('SELECT status, COUNT(*) AS c FROM evolution_inbox WHERE workspace_hash = ? GROUP BY status').all(wsFilter)
      : db.prepare('SELECT status, COUNT(*) AS c FROM evolution_inbox GROUP BY status').all();
    const inboxByStatus = { pending: 0, approved: 0, rejected: 0 };
    for (const r of inboxGroups) {
      const s = String(r.status || '');
      if (Object.prototype.hasOwnProperty.call(inboxByStatus, s)) {
        inboxByStatus[s] = Number(r.c || 0);
      }
    }

    return {
      dbExists: true,
      signalsTotal,
      signalsUnprocessed,
      signalsBreakdown,
      memoriesByStatus,
      inboxByStatus
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 按未处理 /evolve 原始摩擦线索数量降序统计各工作区（只读 Fail-Open）
 * 供面板在「全部观察工作区」模式下自动选择线索最多的目标工作区执行语义提炼
 */
export function rankWorkspacesByEvolvePending({ dataDir } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const types = [...EVOLVE_SIGNAL_TYPES];
    const placeholders = types.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT workspace_hash, COUNT(*) AS c, MAX(ts) AS last_ts
      FROM friction_signals
      WHERE processed = 0
        AND workspace_hash <> ''
        AND signal_type IN (${placeholders})
        AND NOT ${noiseEditSql()}
      GROUP BY workspace_hash
      ORDER BY c DESC, last_ts DESC
    `).all(...types);

    return rows.map((r) => ({
      workspaceHash: String(r.workspace_hash || '').trim(),
      evolvePending: Number(r.c || 0),
      lastTs: Number(r.last_ts || 0)
    })).filter((item) => item.workspaceHash && item.evolvePending > 0);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 列出仍缺工作区归属（workspace_hash 为空）的会话 ID（按最近信号时间降序，只读 Fail-Open）
 */
export function listConversationsMissingWorkspace({ dataDir, limit = 20 } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];
    const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(200, Math.trunc(Number(limit))) : 20;
    const rows = db.prepare(`
      SELECT conversation_id AS cid, MAX(ts) AS last_ts
      FROM friction_signals
      WHERE workspace_hash = '' AND conversation_id <> ''
      GROUP BY conversation_id
      ORDER BY last_ts DESC
      LIMIT ?
    `).all(safeLimit);
    return rows.map((r) => String(r.cid || '').trim()).filter(Boolean);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 为缺失工作区归属的会话信号批量回填 workspace_hash（仅更新原本为空的行，遇独占锁跳过，Fail-Open）
 * @param {Map<string,string>|Record<string,string>} mapping 会话 ID -> 工作区哈希
 */
export function backfillSignalWorkspaces(mapping, { dataDir, skipIfLocked = true, now = Date.now(), inferredGates = null } = {}) {
  try {
    const entries = mapping instanceof Map ? [...mapping.entries()] : Object.entries(mapping || {});
    const clean = entries
      .map(([cid, ws]) => [safeIdentifier(cid), safeIdentifier(ws)])
      .filter(([cid, ws]) => cid && ws);
    if (clean.length === 0) return { skipped: false, updated: 0 };
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, updated: 0, reason: 'exclusive_lock' };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) return { skipped: false, updated: 0 };
    const updated = runWriteTransaction(dataDir, (db) => {
      const stmt = db.prepare("UPDATE friction_signals SET workspace_hash = ? WHERE workspace_hash = '' AND conversation_id = ?");
      // 旧门禁沿用推断口径。单次工具 cwd 或 Git 根从来不能证明用户原话、收尾或 Stop 的归属。
      const gate = db.prepare(`UPDATE friction_signals SET workspace_hash = ?
        WHERE workspace_hash = '' AND conversation_id = ? AND signal_type = 'gate_intercept'`);
      let changed = 0;
      for (const [cid, ws] of clean) {
        changed += Number((inferredGates?.has(cid) ? gate : stmt).run(ws, cid)?.changes || 0);
      }
      return changed;
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 获取 Sculta 3D 通道注入命中与编辑采纳聚合统计（只读 Fail-Open）
 * 同时兼容通道名 'sculta_3d' 与 'sculta3d'
 */
export function getScultaInjectStats({ dataDir } = {}) {
  const empty = {
    totalInjects: 0,
    editedCount: 0,
    noEditCount: 0,
    pendingCount: 0,
    adoptionRatePct: null,
    lastInjectAt: 0
  };
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return empty;

    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN signal_type = 'inject' THEN 1 ELSE 0 END) AS total_injects,
        SUM(CASE WHEN signal_type = 'inject_outcome' AND fingerprint = 'edited' THEN 1 ELSE 0 END) AS edited_count,
        SUM(CASE WHEN signal_type = 'inject_outcome' AND fingerprint = 'no_edit' THEN 1 ELSE 0 END) AS no_edit_count,
        SUM(CASE WHEN signal_type = 'inject' AND processed = 0 THEN 1 ELSE 0 END) AS pending_count,
        MAX(CASE WHEN signal_type = 'inject' THEN ts ELSE NULL END) AS last_inject_at
      FROM friction_signals
      WHERE target IN ('sculta_3d', 'sculta3d')
    `).get();

    const totalInjects = Number(row?.total_injects || 0);
    const editedCount = Number(row?.edited_count || 0);
    const noEditCount = Number(row?.no_edit_count || 0);
    const pendingCount = Number(row?.pending_count || 0);
    const outcomeTotal = editedCount + noEditCount;
    const adoptionRatePct = outcomeTotal > 0
      ? Math.round((editedCount / outcomeTotal) * 1000) / 10
      : null;
    const rawLastTs = Number(row?.last_inject_at || 0);
    const lastInjectAt = Number.isFinite(rawLastTs) && rawLastTs > 0 ? Math.trunc(rawLastTs) : 0;

    return {
      totalInjects,
      editedCount,
      noEditCount,
      pendingCount,
      adoptionRatePct,
      lastInjectAt
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 7. 容量裁剪（C4）与记忆索引构建/读取（C5）
// =============================================================================

/**
 * 容量与生命周期裁剪：
 * - 仅删除超期/超限的已审阅（1）或已归因但未人工审阅（2）线索，待审（0）永不删除
 * - §8.2 统一管理记忆归档。送达容量只限制索引，兼容旧调用方保留空的归档统计
 */
export function pruneEvolutionStore({
  dataDir,
  now = Date.now(),
  maxSignalDays = SIGNAL_RETENTION_DAYS,
  maxSignalsPerWorkspace = MAX_SIGNALS_PER_WORKSPACE,
  skipIfLocked = true
} = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) {
      return { skipped: false, deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
    }

    const nowMs = normalizeNowMs(now);
    const safeDays = Number.isFinite(Number(maxSignalDays)) && Number(maxSignalDays) > 0
      ? Number(maxSignalDays)
      : SIGNAL_RETENTION_DAYS;
    const safeMaxSignals = Number.isFinite(Number(maxSignalsPerWorkspace)) && Number(maxSignalsPerWorkspace) > 0
      ? Math.trunc(Number(maxSignalsPerWorkspace))
      : MAX_SIGNALS_PER_WORKSPACE;
    const cutoffTs = nowMs - safeDays * DAY_MS;

    const outcome = runWriteTransaction(dataDir, (db) => {
      let deletedSignals = 0;

      // 1) 删除超过保留天数的已处理线索
      const ageDelRes = db.prepare(
        'DELETE FROM friction_signals WHERE processed IN (1, 2) AND ts < ?'
      ).run(cutoffTs);
      deletedSignals += Number(ageDelRes?.changes || 0);

      // 2) 按工作区控制信号总行数，超出部分仅从已处理行中按最旧时间删除
      const overflowWorkspaces = db.prepare(`
        SELECT workspace_hash, COUNT(*) AS c
        FROM friction_signals
        GROUP BY workspace_hash
        HAVING c > ?
      `).all(safeMaxSignals);

      const stmtCapDel = db.prepare(`
        DELETE FROM friction_signals
        WHERE id IN (
          SELECT id FROM friction_signals
          WHERE workspace_hash = ? AND processed IN (1, 2)
          ORDER BY ts ASC, id ASC
          LIMIT ?
        )
      `);
      for (const row of overflowWorkspaces) {
        const excess = Number(row.c || 0) - safeMaxSignals;
        if (excess <= 0) continue;
        const capDelRes = stmtCapDel.run(String(row.workspace_hash ?? ''), excess);
        deletedSignals += Number(capDelRes?.changes || 0);
      }

      return { deletedSignals, archivedMemories: 0, archivedWorkspaces: [] };
    });

    if (outcome.deletedSignals > 0) {
      let vacuumDb = null;
      try {
        vacuumDb = openEvolutionDb({ dataDir });
        vacuumDb.exec('PRAGMA incremental_vacuum(64);');
      } catch {
        // 增量页回收失败不影响裁剪主结果
      } finally {
        try { vacuumDb?.close(); } catch { /* noop */ }
      }
    }

    return {
      skipped: false,
      deletedSignals: outcome.deletedSignals,
      archivedMemories: outcome.archivedMemories,
      archivedWorkspaces: outcome.archivedWorkspaces
    };
  } catch {
    return { skipped: false, deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
  }
}

/**
 * 重建指定工作区的送达索引缓存（${PLUGIN_DATA}/projects/<workspaceHash>/memory-index.json，Hook 只读）
 * - 合并：本工作区 active（private/shared）+ global + 命中 stackTags 的 stack 记忆 + 已导入且关联本工作区的外部记忆
 * - 按需检索档（T0）不进送达索引，裁剪前使用与送达一致的 §6.1 排序
 * - 预算：<= 200 条、guidance <= 120 字、整体序列化 UTF-8 <= 96KB（原子落盘无 BOM）
 */
export function rebuildMemoryIndex(workspaceHash, { dataDir, stackTags = [], now = Date.now(), onPublished } = {}) {
  const wsHash = safeIdentifier(workspaceHash);
  const nowMs = normalizeNowMs(now);
  const tagSet = new Set(
    (Array.isArray(stackTags) ? stackTags : [])
      .filter(t => typeof t === 'string' && !unsafeMemoryPath(t))
      .map((t) => String(t ?? '').trim().toLowerCase())
      .filter(Boolean)
  );

  let rows = [];
  let triggerMap = new Map();
  let db = null;
  let revision;
  let pending = false;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (db) {
      // 在读取候选前记下来源版本，避免较早启动的重建覆盖较新的停送决定。
      revision = deliveryRevision(db);
      pending = Boolean(db.prepare('SELECT 1 FROM schema_meta WHERE key = ?').get(EXTERNAL_PENDING_PREFIX + wsHash));
      rows = db.prepare(`
        SELECT id, scope, workspace_hash, stack_tag, source_type, memory_type, category, tier, pinned, title,
               description, guidance, how_to_apply, hosts_json, file_path, external_ref, source_evidence_json, ${indexLastHitSql()}, updated_ms,
               health, rank_score, ${lastUsedSql()}
        FROM project_memories
        WHERE status = 'active'
          AND tier <> 'T0'
          AND (source_type <> 'external' OR external_state = 'active')
          AND (
            (? <> '' AND workspace_hash = ? AND scope IN ('project_private', 'project_shared'))
            OR scope = 'global'
            OR scope = 'stack'
          )
      `).all(wsHash, wsHash);
      triggerMap = loadTriggersForIds(db, rows.map((r) => r.id));
      const getGuard = db.prepare('SELECT value FROM schema_meta WHERE key=?');
      for (const row of rows) {
        if (row.tier !== 'T3') continue;
        const guard = normalizeApprovedGuard(safeParseJsonObject(getGuard.get('command_guard:' + row.id)?.value));
        if (guard && guard.workspaceHash === (row.scope === 'global' ? '' : row.workspace_hash)) row.guard = guard;
      }
    }
  } catch {
    rows = [];
    revision = undefined;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  const filtered = [];
  const repoMemoryFileByHash = new Map();
  const repoMemoryFileFor = (hash) => {
    if (!hash) return '';
    if (!repoMemoryFileByHash.has(hash)) {
      let filePath = '';
      try {
        const meta = readWorkspaceMeta(hash, { dataDir });
        filePath = meta?.workspaceRoot ? getRepoTiangongPath(meta.workspaceRoot, 'memory').replace(/\\/g, '/') : '';
      } catch {
        filePath = '';
      }
      repoMemoryFileByHash.set(hash, filePath);
    }
    return repoMemoryFileByHash.get(hash);
  };
  for (const row of rows) {
    const scope = String(row.scope || '');
    if (scope === 'stack') {
      const tag = String(row.stack_tag || '').trim().toLowerCase();
      if (!tag || !tagSet.has(tag)) continue;
    }
    const triggers = safeMemoryTriggers(row, triggerMap.get(Number(row.id)));
    const byKind = (kind) => triggers.filter((t) => t.kind === kind).map((t) => t.value);
    const filePath = unsafeMemoryPath(row.file_path) ? '' : String(row.file_path || '');
    const sourceType = pickEnum(row.source_type, VALID_MEMORY_SOURCES, 'native');
    // 没有记忆文件的条目（仓库共享经验、外部记忆）：送达时附内容所在文件，并随索引携带正文供情境提醒注入全文
    const sourceRef = filePath
      ? ''
      : (sourceType === 'external'
          ? String(row.external_ref || '').replace(/\\/g, '/')
          : (scope === 'project_shared' ? repoMemoryFileFor(String(row.workspace_hash || '')) : ''));
    // 送达索引是插件数据目录里的缓存、内容会送给模型：各文本字段先脱敏再截断（兜住旧库行里没清洗到的原文）
    const safeText = (v, max) => safeTruncateChars(redactCredentials(String(v || '')).text, max);
    filtered.push({
      id: Number(row.id),
      scope: pickEnum(scope, VALID_MEMORY_SCOPES, 'project_private'),
      stackTag: safeIdentifier(row.stack_tag),
      memoryType: pickEnum(row.memory_type, VALID_MEMORY_TYPES, 'lesson'),
      category: redactCredentials(String(row.category || '')).text,
      tier: pickEnum(row.tier, VALID_MEMORY_TIERS, DEFAULT_MEMORY_TIER),
      ...(row.guard ? { guard: row.guard } : {}),
      health: pickEnum(row.health, VALID_MEMORY_HEALTH, 'observing'),
      rankScore: Number(row.rank_score || 0),
      lastUsedMs: Number(row.last_used_ms || 0),
      pinned: Number(row.pinned || 0) === 1,
      title: redactCredentials(String(row.title || '')).text,
      description: safeText(row.description, MAX_INDEX_GUIDANCE_CHARS),
      guidance: safeText(row.guidance, MAX_INDEX_GUIDANCE_CHARS),
      bodyFull: filePath ? '' : safeText(row.guidance, MAX_INDEX_BODY_CHARS),
      howToApply: safeText(row.how_to_apply, MAX_INDEX_GUIDANCE_CHARS),
      hosts: cleanHosts(safeParseJsonArray(row.hosts_json)),
      filePath,
      sourceRef: unsafeMemoryPath(sourceRef) ? '' : sourceRef,
      sourceType,
      pathGlobs: byKind('path'),
      errorHashes: byKind('fingerprint'),
      errorCategories: byKind('error_category'),
      commands: byKind('command'),
      behaviors: byKind('behavior'),
      keywords: byKind('keyword'),
      lastHitMs: row.last_hit_ms !== null && row.last_hit_ms !== undefined ? Number(row.last_hit_ms) : 0,
      updatedMs: Number(row.updated_ms || 0)
    });
  }

  // 守卫与开局条目共享索引。先保留已批准的守卫，显示顺序仍由投递端按类型和置顶排序。
  filtered.sort((a, b) => Number(Boolean(b.guard)) - Number(Boolean(a.guard)) || compareMemoryDeliveryPriority(a, b));

  const allEntries = filtered.slice(0, MAX_MEMORY_INDEX_ENTRIES);

  const payload = {
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: nowMs,
    workspaceHash: wsHash,
    entries: allEntries
  };
  if (tagSet.size && Buffer.byteLength(JSON.stringify([...tagSet])) <= 4096) payload.stackTags = [...tagSet];

  let jsonText = JSON.stringify(payload);
  if (Buffer.byteLength(jsonText, 'utf8') > MAX_MEMORY_INDEX_BYTES && allEntries.length > 0) {
    // 按 96KB 字节预算对高优先级前缀执行精确二分查找，避免低优先级大条目连带误裁高优先级小条目
    let lo = 0;
    let hi = allEntries.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const candidateText = JSON.stringify({ ...payload, entries: allEntries.slice(0, mid) });
      if (Buffer.byteLength(candidateText, 'utf8') <= MAX_MEMORY_INDEX_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    payload.entries = allEntries.slice(0, lo);
    jsonText = JSON.stringify(payload);
  }

  const indexPath = getMemoryIndexPath(wsHash, dataDir);
  try {
    const root = resolveDataDirArg(dataDir);
    const checkIndex = () => assertManagedFile(root, indexPath);
    const externalIds = payload.entries.filter(e => e.sourceType === 'external').map(e => e.id);
    if (revision === undefined && onPublished) return payload;
    if (revision !== undefined) {
      // 发布前与导入、健康调整和撤销事务互斥。防止较早的重建覆盖新的停送决定。
      const published = runWriteTransaction(dataDir, (writer) => {
        if (revision !== deliveryRevision(writer)) return false;
        checkIndex();
        atomicWriteFileSync(indexPath, jsonText, { beforeReplace: checkIndex, maxRetries: 0 });
        if (pending || externalIds.length) publishExternalDeliveryIds(indexPath, root, externalIds);
        if (pending) writer.prepare('DELETE FROM schema_meta WHERE key = ?').run(EXTERNAL_PENDING_PREFIX + wsHash);
        return true;
      });
      if (!published) return payload;
    } else {
      checkIndex();
      atomicWriteFileSync(indexPath, jsonText, { beforeReplace: checkIndex });
    }
    onPublished?.();
    try {
      const st = statSync(indexPath, { bigint: true });
      if (st.isFile() && st.size > 0n) {
        const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
        setMemoryIndexCacheEntry(indexPath, { stamp, value: cloneMemoryIndex(payload) });
      }
    } catch {
      // 缓存写入失败忽略
    }
  } catch {
    // 索引落盘 Fail-Open
  }

  return payload;
}

/**
 * 读取指定工作区的记忆索引文件（缺失、带 UTF-8 BOM 或 JSON 非法一律 Fail-Open 返回 null）
 */
export function readMemoryIndex(workspaceHash, { dataDir } = {}) {
  const indexPath = getMemoryIndexPath(workspaceHash, dataDir);
  let st;
  try {
    assertManagedFile(resolveDataDirArg(dataDir), indexPath);
    st = statSync(indexPath, { bigint: true });
  } catch {
    memoryIndexCache.delete(indexPath);
    return null;
  }

  if (!st.isFile() || st.size <= 0n || st.size > BigInt(MAX_MEMORY_INDEX_BYTES * 2)) {
    memoryIndexCache.delete(indexPath);
    return null;
  }

  const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
  const cached = memoryIndexCache.get(indexPath);
  if (cached && cached.stamp === stamp) {
    return cloneMemoryIndex(cached.value);
  }

  let buf;
  try {
    buf = readFileSyncWithRetry(indexPath, { encoding: null });
  } catch {
    return null;
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_MEMORY_INDEX_BYTES * 2) {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  // 严格拒绝带 UTF-8 BOM 的索引文件
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Number(parsed.schemaVersion) !== EVOLUTION_SCHEMA_VERSION ||
    !Array.isArray(parsed.entries)
  ) {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  const normalized = {
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: Number(parsed.generatedMs || 0),
    workspaceHash: String(parsed.workspaceHash || ''),
    ...(Array.isArray(parsed.stackTags) ? { stackTags: parsed.stackTags.filter(t => typeof t === 'string') } : {}),
    entries: parsed.entries
      .filter((e) => e && typeof e === 'object' && !Array.isArray(e))
      .slice(0, MAX_MEMORY_INDEX_ENTRIES)
      .map((e) => cloneIndexEntry({ ...e, id: Number(e.id || 0) }))
  };

  setMemoryIndexCacheEntry(indexPath, { stamp, value: normalized });
  return cloneMemoryIndex(normalized);
}

// =============================================================================
// 8. 证据账本、修订历史、内容修订与全文检索（库结构 v2）
// =============================================================================

const MAX_EVENT_DETAIL_BYTES = 8 * 1024;
const MAX_SEARCH_LIMIT = 50;
const SEARCH_SNIPPET_CHARS = 160;

function snapshotMemoryRow(row, triggers) {
  if (!row) return null;
  return {
    id: Number(row.id),
    scope: String(row.scope || ''),
    workspaceHash: String(row.workspace_hash || ''),
    stackTag: String(row.stack_tag || ''),
    sourceType: String(row.source_type || 'native'),
    memoryType: String(row.memory_type || 'lesson'),
    category: String(row.category || ''),
    title: String(row.title || ''),
    description: String(row.description || ''),
    body: String(row.guidance || ''),
    why: String(row.why || ''),
    howToApply: String(row.how_to_apply || ''),
    hosts: safeParseJsonArray(row.hosts_json).map((h) => String(h)),
    // 触发器带上行的全部列：证据来源（W2 自动补出触发器按它归因）、行编号与创建时间，撤销删除按原样写回
    triggers: safeMemoryTriggers(row, triggers).map((t) => ({
      kind: t.kind,
      value: t.value,
      evidence: redactCredentialsDeep(t.evidence && typeof t.evidence === 'object' ? t.evidence : {}).value,
      ...(Number(t.rowId) > 0 ? { rowId: Number(t.rowId) } : {}),
      ...(Number(t.createdMs) > 0 ? { createdMs: Number(t.createdMs) } : {})
    })),
    status: String(row.status || 'active'),
    tier: String(row.tier || DEFAULT_MEMORY_TIER),
    pinned: Number(row.pinned || 0) === 1,
    filePath: String(row.file_path || ''),
    contentHash: String(row.content_hash || ''),
    reviewDueMs: row.review_due_ms !== null && row.review_due_ms !== undefined ? Number(row.review_due_ms) : null,
    duplicateOf: parseDuplicateOf(row.duplicate_of_json),
    // 撤销删除按原编号恢复时原样写回的字段（经审批入库的记忆恢复后不能变成「当场自动记下」，命中与健康记录也不能清零）
    createdMs: Number(row.created_ms || 0),
    governance: String(row.governance || ''),
    hitCount: Number(row.hit_count || 0),
    lastHitMs: row.last_hit_ms !== null && row.last_hit_ms !== undefined ? Number(row.last_hit_ms) : null,
    health: String(row.health || ''),
    confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : null,
    rankScore: Number(row.rank_score || 0),
    sourceEvidence: safeParseJsonObject(row.source_evidence_json),
    codeAnchors: safeParseJsonArray(row.code_anchors_json)
  };
}

/**
 * 唯一键（工作区、作用域、标题、外部来源）查重：按给定取值写入或改写后，会不会与另一条记忆撞键（含已归档的记忆）。
 * 返回占用者 { id, title, status, scope, sourceType } 或 null。memoryId 给定时以该记忆当前的取值为底叠加给出的字段（改写），
 * 并排除它自己；不给时给出的即完整取值（新建或按原编号恢复）。标题按改写时同一口径脱敏、去首尾空白后比较
 */
export function findMemoryUniqueKeyOwnerInTx(db, { memoryId = 0, workspaceHash, scope, title, externalRef } = {}) {
  const id = Math.trunc(Number(memoryId)) || 0;
  const cur = id > 0 ? db.prepare('SELECT workspace_hash, scope, title, external_ref FROM project_memories WHERE id = ?').get(id) : null;
  if (id > 0 && !cur) return null;
  const nextTitle = title !== undefined ? redactCredentials(String(title ?? '')).text.trim() : String(cur?.title ?? '');
  if (!nextTitle) return null;
  const nextScope = scope !== undefined && VALID_MEMORY_SCOPES.has(String(scope)) ? String(scope) : String(cur?.scope ?? scope ?? '');
  const ws = workspaceHash !== undefined ? String(workspaceHash ?? '') : String(cur?.workspace_hash ?? '');
  const ref = externalRef !== undefined ? String(externalRef ?? '') : String(cur?.external_ref ?? '');
  let row = db.prepare(
    'SELECT id, title, status, scope, source_type FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ? AND external_ref = ? AND id <> ? LIMIT 1'
  ).get(ws, nextScope, nextTitle, ref, id);
  if (!row && nextScope === 'project_shared' && !ref) {
    const canonical = sharedMemoryTitle(nextTitle);
    for (const old of db.prepare(`SELECT id,title,status,scope,source_type FROM project_memories
      WHERE workspace_hash=? AND scope='project_shared' AND external_ref='' AND id<>?`).iterate(ws, id)) {
      if (sharedMemoryTitle(old.title) === canonical) { row = old; break; }
    }
  }
  return row
    ? { id: Number(row.id), title: String(row.title || ''), status: String(row.status || 'active'), scope: String(row.scope || ''), sourceType: String(row.source_type || 'native') }
    : null;
}

/**
 * 在事务内把快照里新建行时没有覆盖的字段写回（撤销删除按原编号恢复时使用）：排序分、与外部来源重复标注，
 * 以及触发器行的编号、证据来源与创建时间（新建时触发器按快照取值写入，这里按取值对上后原样补回；写入时因含凭据被丢弃的
 * 触发器不恢复；原行编号已被占用时保留新编号）
 */
export function restoreSnapshotExtrasInTx(db, snap) {
  const id = Math.trunc(Number(snap?.id));
  if (!Number.isInteger(id) || id <= 0) return;
  const dup = normalizeDuplicateOf(snap?.duplicateOf);
  db.prepare('UPDATE project_memories SET rank_score = ?, duplicate_of_json = ? WHERE id = ?')
    .run(Number(snap?.rankScore || 0), dup ? JSON.stringify(dup) : '', id);
  restoreTriggerRowsInTx(db, id, snap?.triggers);
  refreshMemoryFtsInTx(db, id);
}

function restoreTriggerRowsInTx(db, memoryId, triggers) {
  if (!Array.isArray(triggers) || triggers.length === 0) return;
  const rows = db.prepare('SELECT id, kind, value FROM memory_triggers WHERE memory_id = ?').all(memoryId);
  const byKey = new Map(rows.map((r) => [`${r.kind}\u0000${r.value}`, Number(r.id)]));
  const taken = db.prepare('SELECT 1 AS x FROM memory_triggers WHERE id = ?');
  const setEvidence = db.prepare('UPDATE memory_triggers SET evidence_json = ? WHERE id = ?');
  const setCreated = db.prepare('UPDATE memory_triggers SET created_ms = ? WHERE id = ?');
  const setId = db.prepare('UPDATE memory_triggers SET id = ? WHERE id = ?');
  for (const t of triggers) {
    if (!t || typeof t !== 'object') continue;
    const rowId = byKey.get(`${String(t.kind || '')}\u0000${String(t.value ?? '')}`);
    if (!rowId) continue;
    if (t.evidence && typeof t.evidence === 'object' && !Array.isArray(t.evidence)) {
      setEvidence.run(JSON.stringify(redactCredentialsDeep(sanitizePlainObject(t.evidence)).value), rowId);
    }
    const createdMs = Number(t.createdMs);
    if (Number.isFinite(createdMs) && createdMs > 0) setCreated.run(Math.trunc(createdMs), rowId);
    const origId = Math.trunc(Number(t.rowId));
    if (Number.isInteger(origId) && origId > 0 && origId !== rowId && !taken.get(origId)) setId.run(origId, rowId);
  }
}

/**
 * 在事务内把一条修订标为已撤销（只在还没撤销过时生效）：返回是否标记成功，与恢复写入同事务，避免重复撤销与「恢复了却没标记」
 */
export function markRevisionRolledBackInTx(db, revisionId, now = Date.now()) {
  return Number(
    db.prepare('UPDATE memory_revisions SET rolled_back_ms = ? WHERE id = ? AND rolled_back_ms IS NULL')
      .run(normalizeNowMs(now), Math.trunc(Number(revisionId)))?.changes || 0
  ) > 0;
}

/**
 * 若干记忆编号的文件来历（只读 Fail-Open，供对账识别删除、归档或改路径时没删掉的旧文件）：
 * 返回 Map<编号, { exists, status, filePath, latestAction, latestActor, files: [{ filePath, contentHash }] }>，
 * files 为修订快照里天工写过的文件路径与内容哈希；没有记录的编号不出现在结果里
 */
export function listMemoryFileHistory(ids, { dataDir } = {}) {
  const out = new Map();
  const clean = [...new Set((Array.isArray(ids) ? ids : []).map((v) => Math.trunc(Number(v))).filter((v) => Number.isInteger(v) && v > 0))];
  if (clean.length === 0) return out;
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return out;
    const entry = (id) => {
      if (!out.has(id)) out.set(id, { exists: false, status: '', filePath: '', latestAction: '', latestActor: '', files: [] });
      return out.get(id);
    };
    for (let i = 0; i < clean.length; i += 400) {
      const chunk = clean.slice(i, i + 400);
      const marks = chunk.map(() => '?').join(', ');
      for (const r of db.prepare(`SELECT id, status, file_path FROM project_memories WHERE id IN (${marks})`).all(...chunk)) {
        const e = entry(Number(r.id));
        e.exists = true;
        e.status = String(r.status || '');
        e.filePath = String(r.file_path || '');
      }
      for (const r of db.prepare(
        `SELECT memory_id, action, actor, before_json, after_json FROM memory_revisions WHERE memory_id IN (${marks}) ORDER BY id`
      ).all(...chunk)) {
        const e = entry(Number(r.memory_id));
        e.latestAction = String(r.action || '');
        e.latestActor = String(r.actor || '');
        for (const raw of [r.before_json, r.after_json]) {
          const snap = safeParseJson(raw, null);
          const filePath = String(snap?.filePath || '');
          if (filePath) e.files.push({ filePath, contentHash: String(snap?.contentHash || '') });
        }
      }
    }
  } catch {
    // Fail-Open：读不到按「没有来历」处理（不补删）
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
  return out;
}

function readSnapshotInTx(db, memoryId) {
  const row = db.prepare('SELECT * FROM project_memories WHERE id = ?').get(memoryId);
  if (!row) return null;
  const triggers = loadTriggersForIds(db, [memoryId], { full: true }).get(Number(memoryId)) || [];
  return snapshotMemoryRow(row, triggers);
}

/**
 * 在事务内写入一条修订记录（before / after 为记忆快照，evidence 入库前脱敏）
 */
export function insertMemoryRevisionInTx(db, {
  memoryId,
  action,
  actor = '',
  reason = '',
  before = null,
  after = null,
  evidence = {},
  now = Date.now()
} = {}) {
  const res = db.prepare(`
    INSERT INTO memory_revisions (memory_id, ts, action, actor, reason, before_json, after_json, evidence_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Math.trunc(Number(memoryId)),
    normalizeNowMs(now),
    safeIdentifier(action || 'update'),
    safeIdentifier(actor),
    safeTruncateChars(redactCredentials(String(reason || '')).text, 600),
    before ? serializeRevisionSnapshot(before) : '',
    after ? serializeRevisionSnapshot(after) : '',
    JSON.stringify(redactCredentialsDeep(sanitizePlainObject(evidence)).value)
  );
  return Number(res.lastInsertRowid);
}

function serializeRevisionSnapshot(snapshot) {
  if (unsafeMemoryPath(snapshot.filePath) || unsafeMemoryPath(snapshot.externalRef)) {
    throw new Error('修订路径含疑似凭据，请先手工处理原件');
  }
  return JSON.stringify(redactCredentialsDeep(snapshot).value);
}

function mapRevisionRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    memoryId: Number(row.memory_id),
    ts: Number(row.ts || 0),
    action: String(row.action || ''),
    actor: String(row.actor || ''),
    reason: String(row.reason || ''),
    before: safeParseJson(row.before_json, null),
    after: safeParseJson(row.after_json, null),
    evidence: safeParseJsonObject(row.evidence_json),
    rolledBackMs: row.rolled_back_ms !== null && row.rolled_back_ms !== undefined ? Number(row.rolled_back_ms) : null
  };
}

/**
 * 查询某条记忆的修订历史（新到旧，只读 Fail-Open）
 */
export function listMemoryRevisions(memoryId, { dataDir, limit = 50 } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 50)));
    return db.prepare('SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY ts DESC, id DESC LIMIT ?')
      .all(Math.trunc(Number(memoryId)), safeLimit)
      .map(mapRevisionRow);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 最近的修订（面板顶部）：kind 为 saved（模型当场记下或修订的项目记忆）或 auto（迁移与自动调整，如升档、补触发器）
 * 返回 [{ revisionId, memoryId, ts, action, actor, reason, rolledBackMs, memoryExists, title, scope, workspaceHash, memoryType }]
 */
export function listRecentMemoryRevisions({ dataDir, kind = 'saved', sinceMs = 0, limit = 20, workspaceHash = '' } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];
    const where = kind === 'auto'
      ? "(r.action = 'migrate' OR r.actor = 'auto')"
      : "(r.actor = 'model' AND r.action IN ('create', 'update'))";
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
    const rows = db.prepare(`
      SELECT r.*, m.id AS live_id, m.title AS live_title, m.scope AS live_scope, m.workspace_hash AS live_ws, m.memory_type AS live_type
      FROM memory_revisions r LEFT JOIN project_memories m ON m.id = r.memory_id
      WHERE ${where} AND r.ts >= ?
      ORDER BY r.ts DESC, r.id DESC
      LIMIT ?
    `).all(Math.trunc(Number(sinceMs) || 0), safeLimit * 3);
    const ws = String(workspaceHash || '').trim();
    const out = [];
    for (const r of rows) {
      const snap = safeParseJson(r.after_json, null) || safeParseJson(r.before_json, null) || {};
      const scope = String(r.live_scope || snap.scope || '');
      const rowWs = String(r.live_ws ?? snap.workspaceHash ?? '');
      if (kind === 'saved' && scope !== 'project_private') continue;
      if (ws && (scope === 'project_private' || scope === 'project_shared') && rowWs !== ws) continue;
      out.push({
        revisionId: Number(r.id),
        memoryId: Number(r.memory_id),
        ts: Number(r.ts || 0),
        action: String(r.action || ''),
        actor: String(r.actor || ''),
        reason: String(r.reason || ''),
        rolledBackMs: r.rolled_back_ms !== null && r.rolled_back_ms !== undefined ? Number(r.rolled_back_ms) : null,
        memoryExists: r.live_id !== null && r.live_id !== undefined,
        title: String(r.live_title || snap.title || ''),
        scope,
        workspaceHash: rowWs,
        memoryType: String(r.live_type || snap.memoryType || '')
      });
      if (out.length >= safeLimit) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取单条修订（只读 Fail-Open）
 */
export function getMemoryRevision(revisionId, { dataDir } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return null;
    return mapRevisionRow(db.prepare('SELECT * FROM memory_revisions WHERE id = ?').get(Math.trunc(Number(revisionId))));
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 批量写入证据账本事件（送达、用到、守住、失守、漏送、误送、修订等；detail 入库前脱敏并限长）
 */
export function recordMemoryEvents(events, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', inserted: 0 };
    }
    const list = (Array.isArray(events) ? events : []).filter((e) => e && typeof e === 'object');
    if (list.length === 0) return { skipped: false, inserted: 0 };
    const nowMs = normalizeNowMs(now);
    const inserted = runWriteTransaction(dataDir, (db) => {
      let count = 0;
      for (const e of list) {
        if (insertMemoryEventInTx(db, e, { now: nowMs }) > 0) count += 1;
      }
      return count;
    });
    return { skipped: false, inserted };
  } catch {
    return { skipped: false, inserted: 0 };
  }
}

/**
 * 查询某条记忆的证据账本（新到旧，只读 Fail-Open）
 */
export function listMemoryEvents(memoryId, { dataDir, limit = 100 } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 100)));
    return db.prepare(`SELECT *, ${EVOLVE_MEMORY_EVENT_SQL} AS evolve_excluded, ${verificationSql()} AS verification_only
      FROM memory_events WHERE memory_id = ? ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(Math.trunc(Number(memoryId)), safeLimit)
      .map((r) => ({
        id: Number(r.id),
        memoryId: Number(r.memory_id),
        ts: Number(r.ts || 0),
        eventType: String(r.event_type || ''),
        ...(r.evolve_excluded ? { evolveExcluded: true } : {}),
        ...(r.verification_only ? { verificationOnly: true } : {}),
        conversationId: String(r.conversation_id || ''),
        parentConversationId: String(r.parent_conversation_id || ''),
        isSubsession: Number(r.is_subsession || 0) === 1,
        channel: String(r.channel || ''),
        workspaceHash: String(r.workspace_hash || ''),
        detail: safeParseJsonObject(r.detail_json)
      }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// 先按父会话和名称聚合。不能只看最早的 500 条，无法归属的老派工会一直占着整页。
function pendingDispatchGroups(dataDir, sinceTs) {
  const db = openEvolutionDb({ dataDir, readOnly: true });
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT parent_conversation_id, CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.workerName') END AS name,
             COUNT(*) AS n
      FROM memory_events
      WHERE event_type = 'delivered' AND channel = 'dispatch_brief' AND ts >= ?
        AND (conversation_id = '' OR CASE WHEN json_valid(detail_json)
          THEN json_extract(detail_json,'$.workerStartedMs') IS NULL OR json_type(detail_json,'$.pendingWorkers')='array' END)
      GROUP BY parent_conversation_id, name
    `).all(sinceTs);
  } finally { db.close(); }
}

const workerKey = name => String(name || '').trim().toLowerCase();
export const dispatchCandidateKey = cid => createHash('sha256').update(cid).digest('hex').slice(0, 24);

// 只用时钟排除不可能的边。截秒值代表半开区间，精确零毫秒仍然是一个点。
function possibleDispatchStart(worker, start, next) {
  if (!worker.startedMs) return !worker.modifiedMs || worker.modifiedMs >= start;
  const overlaps = worker.startPrecision === 'second' ? worker.startedMs + 1000 > start : worker.startedMs >= start;
  return overlaps && worker.startedMs < next;
}

function dispatchEvidence(worker, batch) {
  if (worker.pendingReason) return worker.pendingReason;
  if (!worker.startedMs && ('startedMs' in worker || 'modifiedMs' in worker)) return 'time';
  if (batch.hash == null) return 'scope';
  if (batch.ids.size !== batch.rows.length) return 'duplicate';
  if (worker.briefIds) {
    if (batch.signals.size > 1) return 'duplicate';
    if (worker.briefIds.length !== batch.ids.size || !worker.briefIds.every(id => batch.ids.has(id))) return 'items';
  }
  return '';
}

// 所有候选先一起核对，再写回。两个方向都唯一才认领，不能以查询顺序打破平局。
function matchDispatchBatches(groups, assigned) {
  const claims = new Map(), plans = [];
  for (const names of groups.values()) for (const { workers, batches } of names.values()) {
    const timeline = [...batches.values()];
    const byId = new Map(workers.map(w => [w.conversationId, w]));
    const known = new Set([...byId.keys()].map(dispatchCandidateKey));
    // 旧接口允许显式传入有序映射；宿主采集始终携带时间字段，缺首时也不进入这个分支。
    const ordered = workers.every(w => !('startedMs' in w || 'modifiedMs' in w));
    for (const [i, batch] of timeline.entries()) {
      batch.next = timeline[i + 1]?.ts ?? Infinity;
      if (batch.owners.size !== 1) continue;
      const [owner] = batch.owners, prior = byId.get(owner);
      // 只释放旧摘要占位。已核实的归属、证据缺失或冲突均不能由另一候选覆盖。
      if (!batch.confirmed && prior && !prior.pendingReason && !possibleDispatchStart(prior, batch.ts, batch.next)) {
        batch.owners.clear();
        assigned.delete(owner);
      }
    }
    for (const batch of timeline) {
      const [owner] = batch.owners;
      if (batch.owners.size > 1) continue;
      const candidates = [];
      for (const w of byId.values()) {
        if (assigned.has(w.conversationId) && w.conversationId !== owner) continue;
        if (!possibleDispatchStart(w, batch.ts, batch.next)) continue;
        if (batch.hash != null && [w.workspaceHash, w.parentHash].some(hash => hash != null && hash !== batch.hash)) continue;
        const reason = dispatchEvidence(w, batch);
        candidates.push({ worker: w, reason });
        if (ordered && !owner) { assigned.add(w.conversationId); break; }
      }
      // 完整且不同的编号集合可区分同秒同名派工；只有残缺/冲突证据时不作排除。
      const exact = candidates.some(c => !c.reason && c.worker.briefIds);
      const choices = exact ? candidates.filter(c => c.reason !== 'items') : candidates;
      const prior = choices.find(c => c.worker.conversationId === owner);
      const unique = choices.length === 1 || ordered ? (owner ? prior : choices[0]) : null;
      if (!owner) for (const { worker, reason } of choices) {
        if (reason === 'items') continue;
        const cid = worker.conversationId;
        claims.set(cid, (claims.get(cid) || 0) + 1);
      }
      // 上轮候选的摘要暂时缺失，不代表已被时钟或补注排除。
      const absent = new Set();
      for (const { detail } of batch.rows) {
        if (!Array.isArray(detail.pendingWorkers)) continue;
        for (const hash of detail.pendingWorkers) if (!known.has(hash)) absent.add(hash);
      }
      plans.push({ batch, owner, choices, unique, absent });
    }
  }
  for (const plan of plans) {
    const { owner, choices, unique } = plan;
    const worker = unique?.worker;
    if (worker && !unique.reason && !plan.absent.size && (owner || claims.get(worker.conversationId) === 1)) {
      plan.confirmed = worker;
    } else if (choices.length || owner) {
      plan.reason = choices.length > 1 ? 'ambiguous' : unique?.reason || (worker ? 'ambiguous' : 'unverified');
    }
  }
  return plans;
}

export function backfillDispatchBriefConversations({
  dataDir,
  resolveChildren,
  now = Date.now(),
  skipIfLocked = true,
  maxAgeMs = 30 * DAY_MS
} = {}) {
  const out = { skipped: false, checked: 0, updated: 0 };
  try {
    if (typeof resolveChildren !== 'function') return out;
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) return { ...out, skipped: true, reason: 'exclusive_lock' };
    if (!existsSync(getEvolutionDbPath(dataDir))) return out;
    const since = normalizeNowMs(now) - maxAgeMs;
    const groups = new Map();
    for (const row of pendingDispatchGroups(dataDir, since)) {
      out.checked += row.n;
      const parent = row.parent_conversation_id, name = workerKey(row.name);
      if (!parent || !name) continue;
      if (!groups.has(parent)) groups.set(parent, new Map());
      groups.get(parent).set(name, { workers: [], batches: new Map() });
    }
    if (!groups.size) return out;
    for (const [parent, names] of groups) {
      try {
        for (const child of resolveChildren(parent, names) || []) {
          const group = names.get(workerKey(child?.agentName));
          if (!group || !child.conversationId) continue;
          group.workers.push({ ...child, conversationId: safeIdentifier(child.conversationId) });
        }
      } catch { /* 摘要不可用，保留原件和待判线索 */ }
    }
    out.updated = runWriteTransaction(dataDir, db => {
      const recordRecovery = recoveryJournal(db);
      // 摘要与转录在事务外取，锁内重读整批及相邻批次，避免跨轮及并发时重复分配。
      const candidates = [];
      for (const names of groups.values()) for (const group of names.values()) {
        for (const w of group.workers) candidates.push(w.conversationId);
      }
      const assigned = new Set(db.prepare(`SELECT DISTINCT conversation_id FROM memory_events
        WHERE event_type='delivered' AND channel='dispatch_brief' AND conversation_id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(candidates)).map(row => row.conversation_id));
      const rows = db.prepare(`
        SELECT * FROM memory_events
        WHERE event_type = 'delivered' AND channel = 'dispatch_brief' AND ts >= ?
          AND parent_conversation_id IN (SELECT value FROM json_each(?))
        ORDER BY ts, id
      `).iterate(since, JSON.stringify([...groups.keys()]));
      for (const row of rows) {
        const detail = safeParseJsonObject(row.detail_json);
        const group = groups.get(row.parent_conversation_id)?.get(workerKey(detail.workerName));
        if (!group) continue;
        if (!group.batches.has(row.ts)) group.batches.set(row.ts, { ts: row.ts, rows: [], hash: row.workspace_hash,
          ids: new Set(), signals: new Set(), owners: new Set(), confirmed: false });
        const batch = group.batches.get(row.ts);
        if (row.workspace_hash !== batch.hash) batch.hash = null;
        if (row.conversation_id) batch.owners.add(row.conversation_id);
        if (row.conversation_id && detail.workerStartedMs && !detail.pendingWorkers) batch.confirmed = true;
        batch.signals.add(detail.dispatchSignalId);
        batch.ids.add(row.memory_id);
        batch.rows.push({ ...row, detail });
      }
      const stmt = db.prepare(`UPDATE memory_events SET conversation_id = ?,
        detail_json = json_patch(detail_json, ?) WHERE id = ? AND conversation_id = ?`);
      let n = 0;
      for (const { batch, owner, confirmed, choices, reason, absent } of matchDispatchBatches(groups, assigned)) {
        const pending = new Set(choices.map(c => dispatchCandidateKey(c.worker.conversationId)));
        if (owner) pending.add(dispatchCandidateKey(owner));
        for (const hash of absent) pending.add(hash);
        const pendingWorkers = !confirmed && pending.size ? [...pending].sort() : null;
        for (const row of batch.rows) {
          const old = row.detail;
          // 迟到条目也要有实送依据，不能仅因同批已有主就继承。缺证时保留已有原件。
          if (batch.confirmed && row.conversation_id && old.workerStartedMs && !old.pendingWorkers) continue;
          const target = confirmed?.conversationId || (owner && row.conversation_id === owner ? owner : '');
          const changed = target !== row.conversation_id;
          const patch = {
            workerStartedMs: confirmed?.startedMs || (!changed && old.workerStartedMs) || null,
            workerStartSource: confirmed?.startSource || (!changed && old.workerStartSource) || null,
            workerStartPrecision: confirmed?.startPrecision || (!changed && old.workerStartPrecision) || null,
            pendingWorkers,
            dispatchPending: pendingWorkers ? reason || old.dispatchPending || 'unverified' : null
          };
          if (!changed && Object.entries(patch).every(([key, val]) =>
            JSON.stringify(old[key] ?? null) === JSON.stringify(val))) continue;
          if (stmt.run(target, JSON.stringify(patch), row.id, row.conversation_id).changes !== 1) {
            throw new Error('派工补注回填不完整');
          }
          recordRecovery(row.id, null, row);
          if (changed) n++;
        }
      }
      return n;
    });
    return out;
  } catch {
    return { ...out, error: 'dispatch_retry' };
  }
}

// 只核验这一组回执是否能由互不重复的实送覆盖，不把某一种可能的匹配当作事实写回。
// 同一编号的请求可以有交叉但不同的时间窗，单比总数并不能排除两次读取只有同一个候选。
function verifyReceiptGroups(proofs) {
  const requestsByEvent = new Map();
  for (const p of proofs) {
    for (const id of p.candidates) {
      if (!requestsByEvent.has(id)) requestsByEvent.set(id, []);
      requestsByEvent.get(id).push(p);
    }
  }
  const seen = new Set();
  for (const first of proofs) {
    if (seen.has(first) || !first.candidates.length) continue;
    const group = new Set([first]), events = new Set();
    for (const p of group) {
      seen.add(p);
      for (const id of p.candidates) {
        if (events.has(id)) continue;
        events.add(id);
        for (const other of requestsByEvent.get(id)) group.add(other);
      }
    }
    if (group.size > events.size || group.size > 256) continue;
    // 在各自相交的窗口内找增广路。只保留是否覆盖全部请求的结论。
    const matched = new Map();
    function cover(p, tried) {
      for (const id of p.candidates) {
        if (tried.has(id)) continue;
        tried.add(id);
        if (!matched.has(id) || cover(matched.get(id), tried)) {
          matched.set(id, p);
          return true;
        }
      }
      return false;
    }
    if (![...group].every(p => cover(p, new Set()))) continue;
    for (const p of group) {
      p.unique = group.size === 1 && events.size === 1;
      p.confirmed = p.unique || p.call?.numbered === true;
    }
  }
}

/**
 * 记忆正文与实际返回编号按同一次 MCP 写入的时间核对。原件可以唯一对应时回填会话；
 * 有多个候选只记录可复核的回执证据。证据尚不足时保留关联和复查入口，不能判漏送。
 */
export function backfillMemoryGetConversations(calls, {
  dataDir,
  now = Date.now(),
  skipIfLocked = true,
  windowMs = 10 * 60 * 1000
} = {}) {
  const out = { skipped: false, updated: 0, pending: [] };
  try {
    const list = (Array.isArray(calls) ? calls : []).filter(c =>
      c?.conversationId && /^[a-f0-9]{24}$/.test(c.uid) && Number.isSafeInteger(c.ts) && c.ts > 0 &&
      Number.isSafeInteger(c.receiptTs) && c.receiptTs >= c.ts &&
      Array.isArray(c.ids) && c.ids.length && c.ids.length <= 10 && c.ids.every(id => Number.isSafeInteger(id) && id > 0));
    if (!list.length) return out;
    const since = normalizeNowMs(now) - SEVEN_DAYS_MS;
    out.pending = list.filter(c => c.receiptTs >= since).map(c => c.uid);
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) return { ...out, skipped: true, reason: 'exclusive_lock' };
    if (!existsSync(getEvolutionDbPath(dataDir))) return out;
    return runWriteTransaction(dataDir, db => {
      const recordRecovery = recoveryJournal(db);
      // 新账按读取批号，旧账只能按同刻整组核验。先分组再核对集合，避免把多条实返拆出一个子集。
      const find = db.prepare(`
        SELECT json_group_array(json_array(id,memory_id)) AS rows FROM memory_events
        WHERE conversation_id='' AND event_type='delivered' AND channel='memory_get' AND ts BETWEEN ? AND ?
        GROUP BY ts,json_extract(detail_json,'$.readBatch')
        HAVING COUNT(*)=? AND COUNT(DISTINCT memory_id)=? AND MAX(COALESCE(json_extract(detail_json,'$.readCount'),?))=?
          AND MIN(workspace_hash='' OR workspace_hash=?) AND MIN(memory_id IN (SELECT value FROM json_each(?)))
        LIMIT 257
      `);
      const rawDelivery = db.prepare('SELECT * FROM memory_events WHERE id=?');
      const previous = db.prepare(`SELECT * FROM memory_events
        WHERE conversation_id=? AND channel='memory_get' AND event_type IN ('delivered','related')
        AND (json_extract(detail_json,'$.receiptUid') IN (?,?) OR json_extract(detail_json,'$.requestRef')=?)`);
      const conflict = db.prepare(`UPDATE memory_events SET detail_json=json_set(detail_json,'$.receiptConflict',?)
        WHERE id=? AND json_extract(detail_json,'$.receiptConflict') IS NULL`);
      const update = db.prepare(`
        UPDATE memory_events
        SET conversation_id = ?, parent_conversation_id = ?, is_subsession = ?,
            detail_json = json_patch(detail_json, ?),
            workspace_hash = CASE WHEN workspace_hash = '' THEN ? ELSE workspace_hash END
        WHERE id = ? AND conversation_id = ''
      `);
      const prior = db.prepare(`
        SELECT detail_json FROM memory_events WHERE memory_id=? AND event_type='related' AND channel='memory_get'
          AND json_extract(detail_json,'$.source')='memory_get_receipt' AND json_extract(detail_json,'$.confirmed')=1
      `);
      const loaded = new Set();
      const setProof = db.prepare("UPDATE memory_events SET ts=?,detail_json=? WHERE id=? AND detail_json<>?");
      const removeProof = db.prepare("DELETE FROM memory_events WHERE id=?");
      const pending = new Set();
      const proofs = new Map();
      const key = (id, uid) => id + '/' + uid;
      for (const call of list) {
        const existing = previous.all(call.conversationId, call.uid, call.legacyUid || null, call.requestRef || null);
        if (call.rejected) {
          // 撤回不删除送达原件，也不释放给另一个请求。冲突由归因层按待判处理。
          for (const row of existing) conflict.run(call.rejected, row.id);
          continue;
        }
        if (existing.some(r => r.event_type === 'delivered' || safeParseJsonObject(r.detail_json).receiptConflict)) continue;
        if (call.priorReceipts && (existing.length !== call.priorReceipts.length ||
            !call.priorReceipts.every(([id, mid, json]) => existing.some(r => r.id === id &&
              r.memory_id === mid && r.detail_json === json && r.event_type === 'related')))) {
          throw new Error('原始回执已变化');
        }
        // 新扫描也可能先于升级队列找到同一条旧回执，同样要保留原审计。
        const historical = existing.some(r => {
          const d = safeParseJsonObject(r.detail_json);
          return d.recoveredRead || (d.source === 'memory_get_receipt' && !d.receiptSource && d.receiptUid === call.legacyUid);
        });
        const start = Math.max(call.ts, call.toolStartedMs || 0);
        const end = call.receiptSource === 'steps.completed' ? call.receiptTs : Math.min(call.receiptTs, call.ts + windowMs);
        const count = call.ids.length;
        const matches = find.all(start, end, count, count, count, count, call.workspaceHash || '', JSON.stringify(call.ids));
        const rows = matches.length > 256 ? [] : matches.flatMap(m => JSON.parse(m.rows));
        for (const memoryId of call.ids) {
          const candidates = rows.filter(([, id]) => id === memoryId).map(([id]) => id).sort((a, b) => a - b);
          const priorId = existing.find(r => r.memory_id === memoryId)?.id;
          const proof = { memoryId, call, candidates, priorId, historical, priorRow: existing.find(r => r.id === priorId) };
          // 竞争可沿原件跨窗传递。每个编号只取一次已确认的候选图，再由连通组做一对一核验。
          if (!loaded.has(memoryId)) {
            loaded.add(memoryId);
            for (const row of prior.iterate(memoryId)) {
              const detail = safeParseJsonObject(row.detail_json);
              if (detail.receiptConflict || !Array.isArray(detail.candidates)) continue;
              proofs.set(key(memoryId, detail.receiptUid), { candidates: detail.candidates });
            }
          }
          proofs.set(key(memoryId, call.uid), proof);
        }
      }
      verifyReceiptGroups([...proofs.values()]);
      let updated = 0;
      for (const { memoryId, call, candidates, unique, priorId, historical, priorRow } of proofs.values()) {
        if (!call) continue;
        const confirmed = call.ids.every(id => proofs.get(key(id, call.uid))?.confirmed);
        const receipt = { ...(historical ? { recoveredRead: true } : {}), requestedMs: call.ts, receiptMs: call.receiptTs, receiptUid: call.uid,
          toolStartedMs: call.toolStartedMs, receiptSource: call.receiptSource, requestRef: call.requestRef };
        if (unique && call.ids.every(id => proofs.get(key(id, call.uid))?.unique)) {
          const priorDelivery = historical && rawDelivery.get(candidates[0]);
          const changes = update.run(safeIdentifier(call.conversationId), safeIdentifier(call.parentConversationId),
            call.isSubsession ? 1 : 0, JSON.stringify(receipt), safeIdentifier(call.workspaceHash), candidates[0]).changes;
          if (changes !== 1) throw new Error('全文送达回填不完整');
          if (priorId && historical) {
            // 旧账保留原时间和回执编号供审计，不再作为第二份送达或竞争候选。
            db.prepare(`UPDATE memory_events SET detail_json=json_set(detail_json,
              '$.source','receipt_history','$.recoveredDelivery',?) WHERE id=?`).run(candidates[0], priorId);
            recordRecovery(candidates[0], null, priorDelivery);
            recordRecovery(priorId, null, priorRow);
          } else if (priorId) removeProof.run(priorId);
          updated++;
          continue;
        }
        if (!confirmed && call.receiptTs >= since) pending.add(call.uid);
        const detail = { source: 'memory_get_receipt', ...receipt, confirmed, candidates,
          match: confirmed ? 'covered' : candidates.length ? 'ambiguous' : 'unmatched' };
        if (priorId) {
          const json = JSON.stringify(detail);
          if (setProof.run(call.receiptTs, json, priorId, json).changes && historical) recordRecovery(priorId, null, priorRow);
        } else {
          insertMemoryEventInTx(db, {
            memoryId, ts: call.receiptTs, eventType: 'related', channel: 'memory_get', detail,
            conversationId: call.conversationId, parentConversationId: call.parentConversationId,
            isSubsession: call.isSubsession, workspaceHash: call.workspaceHash
          });
        }
      }
      return { skipped: false, updated, pending: [...pending] };
    });
  } catch {
    return { ...out, error: 'receipt_retry' };
  }
}

/**
 * 重建插件数据目录里全部已有的送达索引（含无工作区会话用的全局索引），供产品迁移后与全局记忆变化后刷新
 */
export function rebuildAllMemoryIndexes({
  dataDir, now = Date.now(), resolveStackTags = null, includeGlobal = true, extraTargets = [], onIncomplete
} = {}) {
  const targets = new Set(extraTargets);
  const projectsDir = join(resolveDataDirArg(dataDir), 'projects');
  if (existsSync(projectsDir)) {
    try {
      for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(projectsDir, entry.name, 'memory-index.json'))) targets.add(entry.name);
      }
    } catch {
      onIncomplete?.();
    }
  }
  if (includeGlobal) targets.add(GLOBAL_MEMORY_INDEX_KEY);
  const rebuilt = [];
  for (const wsHash of targets) {
    let stackTags = null;
    if (wsHash !== GLOBAL_MEMORY_INDEX_KEY && typeof resolveStackTags === 'function') {
      const resolved = resolveStackTags(wsHash);
      if (Array.isArray(resolved)) stackTags = resolved;
    }
    if (stackTags === null) {
      const prevIdx = wsHash === GLOBAL_MEMORY_INDEX_KEY ? null : readMemoryIndex(wsHash, { dataDir });
      stackTags = memoryIndexStackTags(prevIdx);
    }
    let published = false;
    rebuildMemoryIndex(wsHash, { dataDir, stackTags, now, onPublished: onIncomplete ? () => { published = true; } : undefined });
    if (!published) onIncomplete?.(wsHash);
    rebuilt.push(wsHash);
  }
  return rebuilt;
}

const CONTENT_PATCH_FIELDS = Object.freeze({
  title: 'title',
  description: 'description',
  body: 'guidance',
  why: 'why',
  howToApply: 'how_to_apply',
  memoryType: 'memory_type',
  category: 'category',
  status: 'status',
  tier: 'tier',
  filePath: 'file_path',
  contentHash: 'content_hash',
  reviewDueMs: 'review_due_ms',
  scope: 'scope',
  workspaceHash: 'workspace_hash',
  stackTag: 'stack_tag',
  sourceType: 'source_type',
  externalRef: 'external_ref',
  externalState: 'external_state',
  governance: 'governance'
});

/**
 * 在事务内把补丁应用到一条记忆并返回 { before, after }（不写修订记录；未找到返回 null）
 * patch 字段：title / description / body / why / howToApply / memoryType / category / status / tier / pinned / hosts /
 * filePath / contentHash / reviewDueMs / scope / workspaceHash / stackTag / triggers（数组）/ triggerKinds（数组）
 * - triggers 配合 triggerKinds 时只替换列出的类别（见 mergeTriggerUpdate），缺省 triggerKinds 时整体替换；保留原有取值的证据
 * - 修订后带触发器、原档位为 T1 且补丁未指定档位时升到 T2（情境提醒档）
 */
export function applyMemoryPatchInTx(db, memoryId, patch = {}, { now = Date.now() } = {}) {
  if (unsafeMemoryPath(patch.filePath) || unsafeMemoryPath(patch.externalRef)) throw new Error('记忆路径含疑似凭据，已拒绝修改');
  const id = Math.trunc(Number(memoryId));
  const nowMs = normalizeNowMs(now);
  const before = readSnapshotInTx(db, id);
  if (!before) return null;
  if (Array.isArray(patch.triggers)) {
    const issue = reminderPatchIssue(before, patch);
    if (issue) throw new Error(issue.message);
  }
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(CONTENT_PATCH_FIELDS)) {
    if (patch[key] === undefined) continue;
    let value = patch[key];
    if (key === 'memoryType' && !VALID_MEMORY_TYPES.has(String(value))) continue;
    if (key === 'status' && !VALID_MEMORY_STATUSES.has(String(value))) continue;
    if (key === 'tier' && !VALID_MEMORY_TIERS.has(String(value))) continue;
    if (key === 'scope' && !VALID_MEMORY_SCOPES.has(String(value))) continue;
    if (key === 'sourceType' && !VALID_MEMORY_SOURCES.has(String(value))) continue;
    if (key === 'externalState' && value !== '' && !VALID_EXTERNAL_STATES.has(String(value))) continue;
    if (key === 'governance' && !VALID_MEMORY_GOVERNANCE.has(String(value))) continue;
    if (key === 'reviewDueMs') {
      value = value === null ? null : (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : null);
    } else if (['stackTag', 'workspaceHash', 'contentHash'].includes(key)) {
      value = safeIdentifier(value);
    } else if (['title', 'description', 'body', 'why', 'howToApply', 'category'].includes(key)) {
      value = redactCredentials(String(value ?? '')).text;
      if (key === 'title') value = value.trim();
      if (key === 'title' && !value) continue;
    } else {
      value = String(value ?? '');
    }
    sets.push(`${column} = ?`);
    params.push(value);
  }
  if (patch.pinned !== undefined) {
    sets.push('pinned = ?');
    params.push(patch.pinned === true || Number(patch.pinned) === 1 ? 1 : 0);
  }
  if (patch.hosts !== undefined) {
    sets.push('hosts_json = ?');
    params.push(JSON.stringify(cleanHosts(patch.hosts)));
  }
  if (patch.duplicateOf !== undefined) {
    const dup = normalizeDuplicateOf(patch.duplicateOf);
    sets.push('duplicate_of_json = ?');
    params.push(dup ? JSON.stringify(dup) : '');
  }
  if (patch.sourceEvidence !== undefined && patch.sourceEvidence && typeof patch.sourceEvidence === 'object') {
    sets.push('source_evidence_json = ?');
    params.push(JSON.stringify(redactCredentialsDeep(sanitizePlainObject(patch.sourceEvidence)).value));
  }
  sets.push('updated_ms = ?');
  params.push(nowMs);
  db.prepare(`UPDATE project_memories SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  if (Array.isArray(patch.triggers)) {
    const current = before.triggers;
    const merged = mergeTriggerUpdate(current, patch.triggers, Array.isArray(patch.triggerKinds) ? patch.triggerKinds : null);
    replaceTriggersInTx(db, id, merged, nowMs);
    // 只改一类触发器时其他类别的生效时间仍取初次启用时间，避免回放把历史触发器误判为刚刚启用。
    restoreTriggerRowsInTx(db, id, current);
    if (patch.tier === undefined && merged.length > 0 && before.tier === 'T1') {
      db.prepare("UPDATE project_memories SET tier = 'T2' WHERE id = ?").run(id);
    }
  }
  // 标题或正文改了之后，原有触发器连同新的标题、正文再合并识别一次
  dropContextualTriggerRows(db, { memoryId: id });
  refreshMemoryFtsInTx(db, id);
  return { before, after: readSnapshotInTx(db, id) };
}

/**
 * 读取一条记忆的完整快照（事务内，供修订前后对比与回滚）
 */
export function readMemorySnapshotInTx(db, memoryId) {
  return readSnapshotInTx(db, Math.trunc(Number(memoryId)));
}

// 送达层变化不刷新正文的更新时间、复核期或使用计数。只增删目标触发器，保留其余行号和证据。
// 归档时由调用方先审核文件状态，提交后按原始哈希清理受管文件。
export function writeMemoryHealthInTx(db, before, {
  tier, health, rankScore, status, addedTriggers = [], removedTriggers = []
}, { now, restore = false } = {}) {
  const id = before.id;
  if (!VALID_MEMORY_TIERS.has(tier) || !VALID_MEMORY_HEALTH.has(health) ||
      !Number.isFinite(rankScore) || !VALID_MEMORY_STATUSES.has(status)) throw new Error('记忆送达状态无效');
  db.prepare('UPDATE project_memories SET tier = ?, health = ?, rank_score = ?, status = ? WHERE id = ?')
    .run(tier, health, rankScore, status, id);
  if (status === 'archived') {
    db.prepare("UPDATE project_memories SET file_path = '', content_hash = '' WHERE id = ?").run(id);
  }
  if (removedTriggers.length || addedTriggers.length) {
    const remove = db.prepare('DELETE FROM memory_triggers WHERE memory_id = ? AND kind = ? AND value = ?');
    for (const t of removedTriggers) remove.run(id, t.kind, t.value);
    const additions = normalizeTriggerInputs({ triggers: addedTriggers });
    if (additions.length !== addedTriggers.length ||
        insertTriggersInTx(db, id, additions, now) !== addedTriggers.length) throw new Error('触发器校验未通过');
    if (restore) restoreTriggerRowsInTx(db, id, addedTriggers);
    refreshMemoryFtsInTx(db, id);
  }
  queueMemoryHealthIndexInTx(db, id);
  return readSnapshotInTx(db, id);
}

export function queueMemoryHealthIndexInTx(db, memoryId) {
  const version = randomBytes(12).toString('hex');
  const mark = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
  mark.run('memory_health_revision', version);
  mark.run('memory_health_pending:' + memoryId, version);
}

/**
 * 在事务内写入一条证据账本事件
 */
export function insertMemoryEventInTx(db, event = {}, { now = Date.now() } = {}) {
  const memId = Math.trunc(Number(event.memoryId));
  const type = String(event.eventType || event.type || '').trim();
  if (!Number.isInteger(memId) || memId <= 0 || !type) return 0;
  let detail = JSON.stringify(redactCredentialsDeep(sanitizePlainObject(event.detail)).value);
  if (Buffer.byteLength(detail, 'utf8') > MAX_EVENT_DETAIL_BYTES) detail = '{"truncated":true}';
  const res = db.prepare(`
    INSERT INTO memory_events (
      memory_id, ts, event_type, conversation_id, parent_conversation_id, is_subsession, channel, workspace_hash, detail_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    memId,
    Number.isFinite(Number(event.ts)) && Number(event.ts) > 0 ? Math.trunc(Number(event.ts)) : normalizeNowMs(now),
    safeIdentifier(type),
    safeIdentifier(event.conversationId),
    safeIdentifier(event.parentConversationId),
    event.isSubsession ? 1 : 0,
    safeIdentifier(event.channel),
    safeIdentifier(event.workspaceHash),
    detail
  );
  return Number(res.lastInsertRowid);
}

/**
 * 修订一条记忆的内容（单事务：应用补丁 -> 写修订记录 -> 刷新检索行）
 * 返回 { ok, before, after, revisionId } 或 { ok: false, reason }
 */
export function updateMemoryContent(memoryId, patch = {}, {
  dataDir,
  action = 'update',
  actor = '',
  reason = '',
  evidence = {},
  skipIfLocked = true,
  now = Date.now()
} = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ok: false, skipped: true, reason: 'exclusive_lock' };
    }
    const id = Math.trunc(Number(memoryId));
    if (!Number.isInteger(id) || id <= 0 || !patch || typeof patch !== 'object') {
      return { ok: false, reason: 'invalid_params' };
    }
    const nowMs = normalizeNowMs(now);
    return runWriteTransaction(dataDir, (db) => {
      const applied = applyMemoryPatchInTx(db, id, patch, { now: nowMs });
      if (!applied) return { ok: false, reason: 'not_found' };
      const revisionId = insertMemoryRevisionInTx(db, {
        memoryId: id,
        action,
        actor,
        reason,
        before: applied.before,
        after: applied.after,
        evidence,
        now: nowMs
      });
      return { ok: true, before: applied.before, after: applied.after, revisionId };
    });
  } catch (err) {
    const msg = String(err?.message || '');
    if (/UNIQUE constraint failed/i.test(msg)) {
      return { ok: false, reason: 'duplicate_title' };
    }
    return { ok: false, reason: 'db_error', error: msg };
  }
}

/**
 * 在一个写事务内执行回调（遇 CLI 独占锁返回 { skipped: true }）；供记忆服务组合多步写入
 */
export function withEvolutionWriteTransaction(fn, { dataDir, skipIfLocked = true, now = Date.now(), onRollback } = {}) {
  if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
    return { skipped: true, reason: 'exclusive_lock' };
  }
  return { skipped: false, value: runWriteTransaction(dataDir, fn, onRollback) };
}

// =============================================================================
// 外部记忆导入（§2.7）：按来源文件（external_ref）幂等写入、来源状态切换、改挂工作区
// =============================================================================

const EXTERNAL_PENDING_PREFIX = 'external_pending:';

function externalRevision(db) {
  return String(db.prepare("SELECT value FROM schema_meta WHERE key = 'external_revision'").get()?.value || '');
}

function deliveryRevision(db) {
  return externalRevision(db) + '/' + (db.prepare("SELECT value FROM schema_meta WHERE key = 'memory_health_revision'").get()?.value || '');
}

function externalRefKey(ref) {
  const norm = String(ref || '').replace(/\\/g, '/');
  return /^[A-Za-z]:\//.test(norm) || process.platform === 'win32' ? norm.toLowerCase() : norm;
}

// 旧版按原路径写入，同一来源可能已有多个编号。优先沿用仍在送达的最早编号，其余行保留历史。
function externalRowsInDb(db, importer) {
  const rows = new Map();
  const allRows = [];
  for (const r of db.prepare(
    "SELECT id, workspace_hash, external_state, content_hash, title, external_ref, source_evidence_json FROM project_memories WHERE source_type = 'external' ORDER BY id"
  ).iterate()) {
    const ev = safeParseJsonObject(r.source_evidence_json);
    if (importer && ev.importer !== importer) continue;
    const row = {
      id: Number(r.id),
      needsTriggerRefresh: hasLegacyClaudeTriggers(ev),
      workspaceHash: String(r.workspace_hash || ''),
      externalState: String(r.external_state || ''),
      contentHash: String(r.content_hash || ''),
      title: String(r.title || ''),
      externalRef: String(r.external_ref || ''),
      projectKey: typeof ev.projectKey === 'string' ? ev.projectKey : ''
    };
    const key = externalRefKey(row.externalRef);
    const current = rows.get(key);
    if (!current || (current.externalState !== 'active' && row.externalState === 'active')) rows.set(key, row);
    allRows.push(row);
  }
  return { rows, allRows };
}

/** rows 按规范路径索引，allRows 包括旧版同源重复记录，converted 为已转为天工记忆的来源。 */
export function listExternalMemoryRows({ dataDir, importer } = {}) {
  const converted = new Set();
  const empty = { rows: new Map(), allRows: [], converted, revision: '', pending: [] };
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) {
      const location = resolveEvolutionDbLocation(dataDir, { migrate: false });
      return { ...empty, ok: location.state !== 'legacy_fallback' && !existsSync(location.path) };
    }
    const revision = externalRevision(db);
    const pending = db.prepare("SELECT key FROM schema_meta WHERE key GLOB 'external_pending:*'")
      .all().map(row => row.key.slice(EXTERNAL_PENDING_PREFIX.length));
    const failures = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(`external_failures:${importer}`)?.value;
    for (const r of db.prepare(
      "SELECT source_evidence_json FROM project_memories WHERE source_type = 'native' AND source_evidence_json LIKE '%convertedFrom%'"
    ).all()) {
      const from = safeParseJsonObject(r.source_evidence_json).convertedFrom;
      if (from && typeof from === 'object' && (!importer || from.importer === importer) && from.externalRef) {
        converted.add(externalRefKey(from.externalRef));
      }
    }
    const cursor = safeParseJsonObject(db.prepare('SELECT value FROM schema_meta WHERE key = ?')
      .get(`external_cursor:${importer}`)?.value);
    return { ...externalRowsInDb(db, importer), ok: true, converted, cursor, revision, pending, failures };
  } catch {
    return { ...empty, ok: false };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

export { externalRefKey as normalizeExternalRefKey };

function upsertExternalMemoryInTx(db, rec, { nowMs, importer, reason, rows }) {
  const ref = String(rec.externalRef || '').trim();
  if (!ref || [ref, rec.fileName, rec.projectKey, rec.displayPath].some(unsafeMemoryPath)) return { ok: false };
  const key = externalRefKey(ref);
  const existing = rows.get(key);
  const triggers = normalizeTriggerInputs({
    keywords: rec.keywords,
    pathGlobs: rec.pathGlobs,
    errorSignatures: rec.errorSignatures
  }).map((t) => ({ ...t, evidence: { ...t.evidence, from: `import:${importer}` } }));
  const evidence = {
    importer,
    triggerVersion: CLAUDE_TRIGGER_VERSION,
    projectKey: String(rec.projectKey || ''),
    fileName: String(rec.fileName || ''),
    sourceFile: String(rec.displayPath || '')
  };
  if (!existing) {
    const id = insertMemoryRowInTx(db, {
      scope: 'project_private',
      workspaceHash: rec.workspaceHash || '',
      sourceType: 'external',
      externalRef: ref,
      externalState: 'active',
      contentHash: rec.contentHash || '',
      category: rec.memoryType,
      memoryType: rec.memoryType,
      title: rec.title,
      guidance: rec.body,
      description: rec.description || '',
      why: rec.why || '',
      howToApply: rec.howToApply || '',
      triggers,
      governance: 'approved',
      sourceEvidence: evidence
    }, { now: nowMs });
    const after = readSnapshotInTx(db, id);
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId: id, action: 'create', actor: 'import', reason: reason || '导入外部记忆', before: null, after,
      evidence: { importer, sourceFile: evidence.sourceFile }, now: nowMs
    });
    insertMemoryEventInTx(db, {
      memoryId: id, eventType: 'created', workspaceHash: rec.workspaceHash || '', channel: `import:${importer}`,
      detail: { revisionId, sourceFile: evidence.sourceFile }
    }, { now: nowMs });
    rows.set(key, { id });
    return { ok: true, id, created: true, workspaceHash: rec.workspaceHash || '' };
  }
  const id = Number(existing.id);
  if (rec.refreshTriggers) invalidateLegacyClaudeTriggers(db, { memoryId: id });
  const before = readSnapshotInTx(db, id);
  const prevRow = db.prepare('SELECT external_state, content_hash, workspace_hash, external_ref FROM project_memories WHERE id = ?').get(id);
  const contentChanged = String(prevRow?.content_hash || '') !== String(rec.contentHash || '');
  const workspaceHash = safeIdentifier(rec.workspaceHash);
  const baseTitle = safeTruncateChars(redactCredentials(String(rec.title || '').trim()).text.trim(), 200) || before.title;
  let title = baseTitle;
  if (title !== before.title || workspaceHash !== before.workspaceHash) {
    // 同源历史行仍占用唯一键。按库内原始路径查重，只给本次更新的编号加后缀，保留旧行和修订。
    const taken = db.prepare(
      'SELECT 1 FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ? AND external_ref = ? AND id <> ?'
    );
    for (let n = 1; taken.get(workspaceHash, before.scope, title, prevRow.external_ref, id); n++) {
      const suffix = n === 1 ? `（#${id}）` : `（#${id}-${n}）`;
      title = safeTruncateChars(baseTitle, 200 - suffix.length) + suffix;
    }
  }
  db.prepare(`
    UPDATE project_memories
    SET title = ?, guidance = ?, description = ?, why = ?, how_to_apply = ?, memory_type = ?, category = ?,
        workspace_hash = ?, external_state = 'active', content_hash = ?, source_evidence_json = ?, updated_ms = ?
    WHERE id = ?
  `).run(
    title,
    redactCredentials(String(rec.body || '')).text,
    redactCredentials(String(rec.description || '')).text.trim(),
    redactCredentials(String(rec.why || '')).text.trim(),
    redactCredentials(String(rec.howToApply || '')).text.trim(),
    VALID_MEMORY_TYPES.has(String(rec.memoryType)) ? rec.memoryType : before.memoryType,
    VALID_MEMORY_TYPES.has(String(rec.memoryType)) ? rec.memoryType : before.category,
    workspaceHash,
    safeIdentifier(rec.contentHash),
    JSON.stringify(redactCredentialsDeep(sanitizePlainObject(evidence)).value),
    nowMs,
    id
  );
  if (contentChanged) replaceTriggersInTx(db, id, triggers, nowMs);
  else if (rec.refreshTriggers) {
    const manual = (loadTriggersForIds(db, [id]).get(id) || []).filter((t) => !isClaudeDerivedTrigger(t));
    replaceTriggersInTx(db, id, [...manual, ...triggers], nowMs);
  }
  refreshMemoryFtsInTx(db, id);
  const after = readSnapshotInTx(db, id);
  if (contentChanged) {
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId: id, action: 'update', actor: 'import', reason: reason || '来源文件已修改', before, after,
      evidence: { importer, sourceFile: evidence.sourceFile }, now: nowMs
    });
    insertMemoryEventInTx(db, {
      memoryId: id, eventType: 'updated', workspaceHash: rec.workspaceHash || '', channel: `import:${importer}`,
      detail: { revisionId, sourceFile: evidence.sourceFile }
    }, { now: nowMs });
  }
  if (String(prevRow?.external_state || '') !== 'active') {
    insertMemoryEventInTx(db, {
      memoryId: id, eventType: 'source_state', workspaceHash: rec.workspaceHash || '', channel: `import:${importer}`,
      detail: { state: 'active', previous: String(prevRow?.external_state || '') }
    }, { now: nowMs });
  }
  return {
    ok: true,
    id,
    created: false,
    updated: contentChanged,
    workspaceHash: String(rec.workspaceHash || ''),
    previousWorkspaceHash: String(prevRow?.workspace_hash || '')
  };
}

/**
 * 在一个写事务内执行一批外部导入操作，返回 { skipped, results, affectedWorkspaces }：
 * - { op: 'upsert', record }：按来源文件写入或更新（内容哈希变化时写修订与账本，触发器按新内容整体替换）
 * - { op: 'state', ids, state, reason }：切换来源状态（deleted / paused / unreachable / active），记 source_state 或 source_deleted 事件
 * - { op: 'relink', ids, workspaceHash }：改挂工作区（手动关联或工作区识别变化）
 */
export function applyExternalImportOps(ops, {
  dataDir, importer, now = Date.now(), skipIfLocked = true, cursor, failures, expectedRevision
} = {}) {
  const list = (Array.isArray(ops) ? ops : []).filter((o) => o && typeof o === 'object');
  if (list.length === 0 && !cursor && !failures) return { skipped: false, results: [], affectedWorkspaces: [] };
  if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
    return { skipped: true, reason: 'exclusive_lock', results: [], affectedWorkspaces: [] };
  }
  const nowMs = normalizeNowMs(now);
  return runWriteTransaction(dataDir, (db) => {
    if (expectedRevision !== undefined && externalRevision(db) !== expectedRevision) {
      return { skipped: true, reason: 'source_changed', results: [], affectedWorkspaces: [] };
    }
    const affected = new Set();
    const changedIds = new Set();
    const out = [];
    // 持有写事务后再取一次映射，覆盖并发同步和本批内重复写入。
    const rows = list.some((op) => op.op === 'upsert') ? externalRowsInDb(db, importer).rows : null;
    for (const op of list) {
      if (op.op === 'upsert') {
        const res = upsertExternalMemoryInTx(db, op.record || {}, { nowMs, importer, reason: op.reason, rows });
        if (res.ok) {
          changedIds.add(res.id);
          if (res.workspaceHash) affected.add(res.workspaceHash);
          if (res.previousWorkspaceHash) affected.add(res.previousWorkspaceHash);
        }
        out.push({ op: 'upsert', key: op.key || '', ...res });
      } else if (op.op === 'state' && VALID_EXTERNAL_STATES.has(String(op.state))) {
        let changed = 0;
        for (const rawId of Array.isArray(op.ids) ? op.ids : []) {
          const id = Math.trunc(Number(rawId));
          if (!Number.isInteger(id) || id <= 0) continue;
          const row = db.prepare("SELECT external_state, workspace_hash FROM project_memories WHERE id = ? AND source_type = 'external'").get(id);
          if (!row || String(row.external_state || '') === op.state) continue;
          db.prepare('UPDATE project_memories SET external_state = ?, updated_ms = ? WHERE id = ?').run(op.state, nowMs, id);
          insertMemoryEventInTx(db, {
            memoryId: id,
            eventType: op.state === 'deleted' ? 'source_deleted' : 'source_state',
            workspaceHash: String(row.workspace_hash || ''),
            channel: `import:${importer}`,
            detail: { state: op.state, previous: String(row.external_state || ''), reason: String(op.reason || '') }
          }, { now: nowMs });
          if (row.workspace_hash) affected.add(String(row.workspace_hash));
          changedIds.add(id);
          changed += 1;
        }
        out.push({ op: 'state', state: op.state, changed });
      } else if (op.op === 'relink') {
        const target = safeIdentifier(op.workspaceHash);
        let changed = 0;
        for (const rawId of Array.isArray(op.ids) ? op.ids : []) {
          const id = Math.trunc(Number(rawId));
          if (!Number.isInteger(id) || id <= 0) continue;
          const row = db.prepare("SELECT workspace_hash FROM project_memories WHERE id = ? AND source_type = 'external'").get(id);
          if (!row || String(row.workspace_hash || '') === target) continue;
          db.prepare('UPDATE project_memories SET workspace_hash = ?, updated_ms = ? WHERE id = ?').run(target, nowMs, id);
          insertMemoryEventInTx(db, {
            memoryId: id,
            eventType: 'source_state',
            workspaceHash: target,
            channel: `import:${importer}`,
            detail: { relinked: true, previousWorkspaceHash: String(row.workspace_hash || ''), workspaceHash: target }
          }, { now: nowMs });
          if (row.workspace_hash) affected.add(String(row.workspace_hash));
          if (target) affected.add(target);
          changedIds.add(id);
          changed += 1;
        }
        out.push({ op: 'relink', changed });
      }
    }
    // 首败时间、错误去重与翻页位置独立于明细缓存。事务提交前先撤销送达；
    // 提交失败最多暂时少送，下轮按库重新授权，不会把过期编号重新送出。
    const meta = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
    if (cursor) meta.run(`external_cursor:${importer}`, JSON.stringify(cursor));
    if (failures) meta.run(`external_failures:${importer}`, JSON.stringify(failures));
    meta.run('external_revision', randomBytes(12).toString('hex'));
    for (const hash of affected) {
      meta.run(EXTERNAL_PENDING_PREFIX + hash, '1');
      revokeExternalDeliveryIds(getMemoryIndexPath(hash, dataDir), resolveDataDirArg(dataDir), changedIds);
    }
    return { skipped: false, results: out, affectedWorkspaces: [...affected] };
  });
}

function escapeLikePattern(text) {
  return String(text).replace(/[\\%_]/g, (m) => `\\${m}`);
}

function buildSearchSnippet(row, query) {
  // 先脱敏再定位、截取片段：旧库行里留下的原文不会以残片形式出现在检索结果里
  const fields = [row.description, row.guidance, row.why, row.how_to_apply].map((f) => redactCredentials(String(f || '')).text);
  const lowerQ = String(query || '').toLowerCase();
  for (const f of fields) {
    const idx = lowerQ ? f.toLowerCase().indexOf(lowerQ) : -1;
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      return `${start > 0 ? '…' : ''}${f.slice(start, start + SEARCH_SNIPPET_CHARS).replace(/\s+/g, ' ')}`;
    }
  }
  const first = fields.find((f) => f.trim()) || '';
  return first.slice(0, SEARCH_SNIPPET_CHARS).replace(/\s+/g, ' ');
}

/**
 * 全文检索记忆（FTS5 trigram 子串检索；关键词不足 3 字或 FTS5 不可用时参数化 LIKE 降级）
 * 可见范围：指定工作区的项目记忆与仓库共享经验 + 全局 + 技术栈 + 已导入的外部记忆；默认排除已归档
 */
export function searchMemories({
  dataDir,
  query = '',
  workspaceHash = '',
  memoryType = '',
  scopes = null,
  includeArchived = false,
  allWorkspaces = false,
  includeInactiveExternal = false,
  excludedImporter = '',
  limit = 10
} = {}) {
  const q = String(query ?? '').trim();
  const empty = { total: 0, items: [], degradedLike: false };
  if (!q) return empty;
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return empty;
    const safeLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(Number(limit) || 10)));
    const ws = String(workspaceHash || '').trim();
    const clauses = [];
    const params = [];
    if (!includeArchived) clauses.push("m.status <> 'archived'");
    // 外部记忆只有来源状态为 active 时可检索（来源已删除、导入关闭、连续读不到的不再送达）；面板记忆台可检索全部
    if (!includeInactiveExternal) {
      clauses.push("(m.source_type <> 'external' OR m.external_state = 'active')");
      // 两种检索都在 LIMIT 前排除已关闭的来源，避免无效命中挤掉天工自己的记忆。
      if (excludedImporter) {
        clauses.push(`(m.source_type <> 'external' OR CASE WHEN json_valid(m.source_evidence_json)
          THEN json_extract(m.source_evidence_json, '$.importer') IS NOT ? ELSE 0 END)`);
        params.push(excludedImporter);
      }
    }
    if (!allWorkspaces) {
      clauses.push(`(
        m.scope IN ('global', 'stack')
        OR (m.scope IN ('project_private', 'project_shared') AND ? <> '' AND m.workspace_hash = ?)
      )`);
      params.push(ws, ws);
    } else if (ws) {
      clauses.push("(m.scope IN ('global', 'stack') OR m.workspace_hash = ?)");
      params.push(ws);
    }
    if (memoryType && VALID_MEMORY_TYPES.has(String(memoryType))) {
      clauses.push('m.memory_type = ?');
      params.push(String(memoryType));
    }
    if (Array.isArray(scopes) && scopes.length > 0) {
      const cleanScopes = scopes.filter((s) => VALID_MEMORY_SCOPES.has(String(s)));
      if (cleanScopes.length > 0) {
        clauses.push(`m.scope IN (${cleanScopes.map(() => '?').join(', ')})`);
        params.push(...cleanScopes);
      }
    }
    const where = clauses.length > 0 ? clauses.join(' AND ') : '1 = 1';
    const useFts = Array.from(q).length >= 3 && isMemoriesFtsReady(db);
    let rows;
    if (useFts) {
      const ftsExpr = `"${q.replace(/"/g, '""')}"`;
      rows = db.prepare(`
        SELECT m.* FROM memories_fts f
        JOIN project_memories m ON m.id = f.rowid
        WHERE memories_fts MATCH ? AND ${where}
        ORDER BY m.pinned DESC, bm25(memories_fts) ASC, m.updated_ms DESC
        LIMIT ?
      `).all(ftsExpr, ...params, safeLimit);
    } else {
      const like = `%${escapeLikePattern(q.toLowerCase())}%`;
      rows = db.prepare(`
        SELECT m.* FROM project_memories m
        WHERE (
          LOWER(m.title) LIKE ? ESCAPE '\\' OR LOWER(m.guidance) LIKE ? ESCAPE '\\'
          OR LOWER(m.description) LIKE ? ESCAPE '\\' OR LOWER(m.why) LIKE ? ESCAPE '\\'
          OR LOWER(m.how_to_apply) LIKE ? ESCAPE '\\'
          OR m.id IN (SELECT memory_id FROM memory_triggers WHERE LOWER(value) LIKE ? ESCAPE '\\')
        ) AND ${where}
        ORDER BY m.pinned DESC, m.updated_ms DESC
        LIMIT ?
      `).all(like, like, like, like, like, like, ...params, safeLimit);
    }
    const triggerMap = loadTriggersForIds(db, rows.map((r) => r.id));
    const items = rows.map((r) => {
      const mapped = mapMemoryRow(r, triggerMap.get(Number(r.id)) || []);
      return { ...mapped, snippet: buildSearchSnippet(r, q) };
    });
    return { total: items.length, items, degradedLike: !useFts };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取库元信息（schema_meta）中的指定键（只读 Fail-Open）
 */
export function readEvolutionMeta(key, { dataDir } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return '';
    return String(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(String(key))?.value || '');
  } catch {
    return '';
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 写入库元信息（schema_meta）键值
 */
export function writeEvolutionMeta(key, value, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) return false;
    runWriteTransaction(dataDir, (db) => {
      db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(String(key), String(value));
    });
    return true;
  } catch {
    return false;
  }
}

// =============================================================================
// 9. 存量脱敏扫描与清洗（§10；扫描只报位置与类别，不回显凭据原文）
// =============================================================================

/**
 * 只读扫描 evolution.db 存量凭据：逐表逐文本列（JSON 文本展开）扫描，只报位置与类别。
 * 严格只读：按当前位置打开（不触发旧库迁移、不升级库结构）；residue 为 true 时另按字节扫描库文件与 -wal，发现空闲页里的残留。
 * 返回 { dbExists, total, byTable: { 表.列: 数量 }, findings: [{ table, column, id, count, labels }], residue? }
 */
export function scanEvolutionSecrets({ dataDir, maxFindings = 200, residue = false } = {}) {
  try {
    const home = getHomeEvolutionDbPath(dataDir);
    const old = getLegacyEvolutionDbPath(dataDir);
    const inspect = (path) => {
      const result = scanDatabaseFamily(path, { maxFindings, residue });
      result.findings = result.findings.map(({ rowid, ...f }) => ({ ...f, id: rowid }));
      return result;
    };
    const current = inspect(home);
    if (old === home) return current;
    const legacy = inspect(old);
    if (!legacy.dbExists && legacy.ok) return current;
    if (!current.dbExists && current.ok) return { ...legacy, location: 'legacy' };
    // 两个库均存在时保持来源分离，旧路径只读。即使旧库未迁入或已分歧，也不会遗漏。
    const activeTotal = current.total;
    current.total += legacy.total;
    current.activeTotal = activeTotal;
    current.legacy = legacy;
    if (!legacy.ok) Object.assign(current, { ok: false, error: '旧库未完整检查' });
    return current;
  } catch {
    return { dbExists: false, total: 0, byTable: {}, findings: [], ok: false, error: '数据库未完整检查' };
  }
}

/**
 * 清洗 evolution.db 存量凭据（§10）：secure_delete 下单事务逐单元格清洗（含凭据的触发器整行删除，标题撞唯一键加编号后缀），
 * 被改动的记忆重建全文检索行；之后整理检索段、VACUUM 并截断 WAL，原文不留在空闲页与日志里。
 * 整理的条件：有单元格被改写、有触发器被删，或清洗前按字节扫描库文件与 -wal 有命中（凭据原文只剩在已删除行的空闲页里，
 * 逻辑上一处都改写不到时同样整理）。
 * 单行失败不影响其余行，ok 为 false 表示仍有行没清洗（调用方据此不写完成标记、下次重试）。
 * 返回 { ok, redacted, byTable, droppedTriggers, renamedTitles, failed, touchedMemories, vacuumed, residueBefore }
 */
export function redactEvolutionSecrets({ dataDir, skipIfLocked = true, now = Date.now(), compact = true } = {}) {
  let db = null;
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ok: false, skipped: true, reason: 'exclusive_lock', redacted: 0, byTable: {} };
    }
    checkDatabasePaths(getHomeEvolutionDbPath(dataDir), { optional: true });
    checkDatabasePaths(getLegacyEvolutionDbPath(dataDir), { optional: true });
    const location = resolveEvolutionDbLocation(dataDir);
    if (location.state === 'legacy_fallback') return { ok: false, redacted: 0, byTable: {}, reason: 'legacy_fallback' };
    const dbPath = location.path;
    if (!checkDatabasePaths(dbPath, { optional: true })) return { ok: true, redacted: 0, byTable: {} };
    let residueBefore = 0;
    for (const suffix of compact ? ['', '-wal', '-journal'] : []) {
      const file = dbPath + suffix;
      if (!existsSync(file)) continue;
      const bytes = scanFileBytes(file);
      if (!bytes.ok) return { ok: false, redacted: 0, byTable: {}, reason: 'incomplete' };
      residueBefore += bytes.count;
    }
    db = openEvolutionDb({ dataDir });
    db.exec('PRAGMA secure_delete = ON;');
    const outcome = runWithBusyRetry(() => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const legacy = invalidateLegacyClaudeTriggers(db);
        const res = redactDatabaseSecrets(db);
        if (legacy.droppedTriggers || legacy.cleanedSnapshots) {
          res.droppedTriggers += legacy.droppedTriggers;
          res.redacted += legacy.droppedTriggers + legacy.cleanedSnapshots;
          res.byTable['claude.legacy_triggers'] = legacy.droppedTriggers + legacy.cleanedSnapshots;
          res.touchedMemoryIds = [...new Set([...res.touchedMemoryIds, ...legacy.touchedMemoryIds])];
        }
        for (const id of res.touchedMemoryIds) refreshMemoryFtsInTx(db, id);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    });
    let compacted = { vacuumed: false, checkpointed: false };
    const needsCompact = compact && (outcome.redacted > 0 || outcome.droppedTriggers > 0 || residueBefore > 0);
    if (needsCompact) {
      if (tableExists(db, 'memories_fts')) optimizeFtsTable(db, 'memories_fts');
      compacted = compactDatabase(db);
    }
    db.close();
    db = null;
    const after = scanDatabaseFamily(dbPath, { residue: compact });
    return {
      ok: outcome.failed.length === 0 && (!needsCompact || (compacted.vacuumed && compacted.checkpointed)) &&
        after.ok && after.dbExists && !after.total && !after.residue?.count,
      redacted: outcome.redacted,
      byTable: outcome.byTable,
      droppedTriggers: outcome.droppedTriggers,
      renamedTitles: outcome.renamedTitles,
      failed: outcome.failed,
      touchedMemories: outcome.touchedMemoryIds,
      vacuumed: compacted.vacuumed,
      residueBefore,
      ...(compacted.error ? { compactError: compacted.error } : {})
    };
  } catch (err) {
    return { ok: false, redacted: 0, byTable: {}, error: '数据库清洗失败' };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 为带精确指纹触发器的记忆，从指纹对应的命令失败线索原文按 classifyErrorCategory 补报错类别触发器（记录证据来源）
 * 返回 { added, byMemory: { 编号: [类别] } }
 */
export function backfillErrorCategoriesFromSignals({ dataDir, ids = null, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ok: false, skipped: true, added: 0, byMemory: {} };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) return { ok: true, added: 0, byMemory: {} };
    const nowMs = normalizeNowMs(now);
    return runWriteTransaction(dataDir, (db) => {
      const idFilter = Array.isArray(ids) && ids.length > 0
        ? ` AND memory_id IN (${ids.map(() => '?').join(', ')})`
        : '';
      const fpRows = db.prepare(
        `SELECT memory_id, value FROM memory_triggers WHERE kind = 'fingerprint'${idFilter}`
      ).all(...(Array.isArray(ids) ? ids : []));
      const sigStmt = db.prepare(
        "SELECT id, payload_json FROM friction_signals WHERE fingerprint = ? AND signal_type IN ('cmd_fail', 'cmd_fail_then_fix') LIMIT 50"
      );
      const insStmt = db.prepare(
        'INSERT OR IGNORE INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, ?, ?, ?, ?)'
      );
      const byMemory = {};
      let added = 0;
      const perMemory = new Map();
      for (const fp of fpRows) {
        const memId = Number(fp.memory_id);
        const fingerprint = String(fp.value);
        for (const sig of sigStmt.all(fingerprint)) {
          const payload = safeParseJsonObject(sig.payload_json);
          const text = String(payload.errorSummary || payload.normalizedError || '');
          const category = classifyErrorCategory(text);
          if (!category || category === 'other' || isNoiseErrorCategory(category)) continue;
          if (!perMemory.has(memId)) perMemory.set(memId, new Map());
          const catMap = perMemory.get(memId);
          if (!catMap.has(category)) catMap.set(category, { fingerprints: new Set(), signalIds: [] });
          const entry = catMap.get(category);
          entry.fingerprints.add(fingerprint);
          if (entry.signalIds.length < 20) entry.signalIds.push(Number(sig.id));
        }
      }
      for (const [memId, catMap] of perMemory.entries()) {
        const before = readSnapshotInTx(db, memId);
        const addedHere = [];
        for (const [category, info] of catMap.entries()) {
          const res = insStmt.run(memId, 'error_category', category, JSON.stringify({
            from: 'fingerprint_signal',
            fingerprints: [...info.fingerprints].slice(0, 20),
            signalIds: info.signalIds
          }), nowMs);
          if (Number(res?.changes || 0) > 0) {
            added += 1;
            addedHere.push(category);
            byMemory[memId] = [...(byMemory[memId] || []), category];
          }
        }
        refreshMemoryFtsInTx(db, memId);
        if (before && addedHere.length > 0) {
          // 自动补出的触发器记一条修订：面板「最近自动调整」可查看与撤销
          insertMemoryRevisionInTx(db, {
            memoryId: memId,
            action: 'migrate',
            actor: 'migration',
            reason: `按指纹对应的命令失败补报错类别触发器：${addedHere.join('、')}`,
            before,
            after: readSnapshotInTx(db, memId),
            evidence: { from: 'fingerprint_signal', categories: addedHere },
            now: nowMs
          });
        }
      }
      return { ok: true, added, byMemory };
    });
  } catch (err) {
    return { ok: false, added: 0, byMemory: {}, error: String(err?.message || err) };
  }
}
