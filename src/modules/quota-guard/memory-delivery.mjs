/**
 * 天工（TianGong）记忆送达引擎（Hook 侧）
 * - 开局补注（§6.1）：主会话新会话首轮注入项目与全局记忆索引；invoke_subagent 子代理在自己首轮注入与派工任务相关的精简版；
 *   蜂群 worker 不触发钩子，由父会话 PreToolUse 改写 swarm(add) 的 brief 附上精简版（每条附记忆文件路径）
 * - 情境提醒（§6.3）：报错类别（执行后，读 transcript 上一步输出）、命令（执行前，同会话同一条首次拦截）、行为条件
 *   （先回答再动手）、路径、任意一轮的关键词；非阻断提醒由 PreToolUse 记下、下一次 PreInvocation 注入；同会话同一条只提醒一次
 * - 送达即记账（§6.6）：每次补注、提醒、拦截都追加 memory_delivery 待归并线索，由 Sidecar 归并写入证据账本
 * - 脱敏：送给模型的记忆文本（补注、提醒、拦截理由，含记忆文件全文）与落进会话状态的任务文本，都先按与 memory_get
 *   同一套规则脱敏再截断
 * - 硬边界：零第三方依赖，不引用演进数据库与 settings 模块；按宿主过滤（hosts）；已常驻规则里的内容不重复送达；
 *   情境提醒每次调用有 8ms 预算，开局补注每个会话只算一次；全链路 Fail-Open，任何异常都不阻断宿主
 */

import { evaluateCommandRetry } from './command-retry.mjs';
import { classifyToolResult, pendingToolBatch, resultHeader, toolCallKey } from '../../core/tool-result.mjs';
import { existsSync, realpathSync } from 'node:fs';
import { assertManagedFile, readImportEnabledForDelivery } from '../../core/tiangong-home.mjs';
import { externalReminderVersion, readExternalDeliveryIds } from '../../core/external-delivery-state.mjs';
import { isAbsolute, join, posix as posixPath, relative, resolve } from 'node:path';
import { readFileSyncWithRetry } from '../../core/atomic-fs.mjs';
import {
  ERROR_SIGNAL_RE,
  classifyErrorCategory,
  computeErrorFingerprint,
  isNoiseErrorCategory
} from '../../core/error-fingerprint.mjs';
import {
  DELIVERY_HOST_ID,
  EVOLUTION_SCHEMA_VERSION,
  GLOBAL_MEMORY_INDEX_KEY,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES,
  MEMORY_TYPES
} from '../../core/evolution-contract.mjs';
import { appendPendingSignal, resolvePluginDataDir, safeSignalIdentifier } from '../../core/friction-log.mjs';
import { readMemoryFile } from '../../core/memory-files.mjs';
import { findContextualTriggerCredentials, redactCredentialText, redactCredentialsDeep, warmUpCredentialRules } from '../../core/privacy-redact.mjs';
import {
  DISPATCH_BRIEF_MARKER,
  REMINDER_HEADER,
  buildBehaviorDenyReason,
  buildCommandDenyReason,
  hostAllows,
  isLikelyMutatingCommand,
  isQuestionMessage,
  matchCommandPattern,
  redactForDelivery,
  renderReminderBlock,
  renderSessionStartIndex,
  renderSubSessionIndex,
  selectSubSessionEntries,
  subagentCanRunCommands
} from '../../core/memory-delivery-format.mjs';
import { matchPathGlob, matchSegmentWildcard, normalizeGlobSegments, normalizeSlashes } from '../../core/path-glob.mjs';
import { getEffectivePolicyMeta } from '../../core/project-policy.mjs';
import { collectResidentCorpus, findResidentMemoryIds } from '../../core/resident-rules.mjs';
import { getStateKey, updateStateKey } from '../../core/state.mjs';
import { normalizeWorkspaceRoot, resolveGitMainWorktreeRoot, workspaceHash } from '../../core/workspace-key.mjs';
import { hasEscapeHatch } from './escape-hatch.mjs';
import { applyCommandGuards, guardDispatchEntries } from './command-guard.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  readInvocationTranscriptTail,
  readTranscriptTailEntries,
  resolveTranscriptPath
} from './live-verification-guard.mjs';
import { extractMatchedPathsFromToolCall } from './on-demand-inject.mjs';

const DEFAULT_REMINDER_BUDGET_MS = 8;
// 路径比对时除逐条记忆看一次预算外，单条记忆里每比对这么多组「glob × 编辑路径」再看一次
// （手工改过的送达索引里单条记忆可能带成百上千个 glob）；预编译后单组比对约 0.05–0.12 µs
const PATH_PAIRS_PER_BUDGET_CHECK = 256;
const DEFAULT_REMINDER_MAX_CHARS = 1200;
const DEFAULT_MAX_REMINDERS = 2;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_INDEX_CACHE_ENTRIES = 256;
const MAX_ERROR_LINES_PER_GENERIC = 64;
const MAX_COLLECTED_TOOL_PATHS = 64;
const MAX_STATE_IDS = 400;
const MAX_PENDING_REMINDERS = 8;
const MAX_SUBAGENT_BRIEFS = 16;
const SUBAGENT_BRIEF_TTL_MS = 30 * 60 * 1000;
const MAX_SUBAGENT_TASK_CHARS = 4000;
const NEW_SESSION_MAX_INITIAL_STEPS = 3;
const MIN_ANSWER_CHARS = 30;
const BLOCKING_TYPES = new Set(['lesson', 'feedback', 'user']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const HEADER_PREFIX_RE = /^(?:Created At|Completed At):\s*[^\r\n]*\r?\n?/gim;
const COMMAND_RESULT_HEAD_RE = /^Command exited with code (-?\d+)/i;
const VALID_TYPES = new Set(MEMORY_TYPES);

// 进程内 memory-index.json 读缓存（键为规范路径，值为 { stamp, value }）
const memoryIndexCache = new Map();

// =============================================================================
// 送达索引读取（插件数据目录 projects/<工作区哈希或 _global>/memory-index.json）
// =============================================================================

function sanitizeWorkspaceSegment(wsHash) {
  const raw = String(wsHash ?? '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || /[\\/:*?"<>|\x00]/.test(raw)) {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'default';
  }
  return raw;
}

function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const clean = String(item ?? '').trim();
    if (clean) out.push(clean);
  }
  return out;
}

function parseEntryId(rawId) {
  if (rawId === null || rawId === undefined) return '';
  if (typeof rawId === 'number') return Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : '';
  const text = String(rawId).trim();
  if (!text) return '';
  const num = Number(text);
  return Number.isInteger(num) && num > 0 && String(num) === text ? num : text;
}

function setMemoryIndexCacheEntry(filePath, entry) {
  if (!memoryIndexCache.has(filePath) && memoryIndexCache.size >= MAX_INDEX_CACHE_ENTRIES) {
    const oldestKey = memoryIndexCache.keys().next().value;
    if (oldestKey !== undefined) memoryIndexCache.delete(oldestKey);
  }
  memoryIndexCache.set(filePath, entry);
}

function normalizeHookEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = parseEntryId(raw.id);
  if (!id || (typeof id === 'string' && safeSignalIdentifier(id) !== id)) return null;
  const pathGlobs = normalizeStringList(raw.pathGlobs);
  const errorHashes = normalizeStringList(raw.errorHashes).map((h) => h.toLowerCase());
  const errorCategories = normalizeStringList(raw.errorCategories).map((c) => c.toLowerCase());
  const commands = normalizeStringList(raw.commands);
  const behaviors = normalizeStringList(raw.behaviors).map((b) => b.toLowerCase());
  const keywords = normalizeStringList(raw.keywords);
  const hasTriggers = [pathGlobs, errorHashes, errorCategories, commands, behaviors, keywords].some((a) => a.length > 0);
  const memoryType = VALID_TYPES.has(String(raw.memoryType || '')) ? String(raw.memoryType) : 'lesson';
  return {
    id,
    scope: String(raw.scope || ''),
    stackTag: String(raw.stackTag || ''),
    memoryType,
    category: String(raw.category || ''),
    // 旧版索引没有档位字段：带触发器的按情境提醒档处理，保持升级前的召回能力
    tier: typeof raw.tier === 'string' && raw.tier ? raw.tier : (hasTriggers ? 'T2' : 'T1'),
    ...(raw.tier === 'T3' && raw.guard && { guard: raw.guard }),
    pinned: Boolean(raw.pinned),
    title: String(raw.title || ''),
    description: String(raw.description || ''),
    guidance: String(raw.guidance || ''),
    bodyFull: String(raw.bodyFull || ''),
    howToApply: String(raw.howToApply || ''),
    hosts: normalizeStringList(raw.hosts),
    filePath: String(raw.filePath || ''),
    sourceRef: String(raw.sourceRef || ''),
    sourceType: String(raw.sourceType || 'native'),
    pathGlobs,
    errorHashes,
    errorCategories,
    commands,
    behaviors,
    keywords,
    health: raw.health === 'outdated' ? 'outdated' : '',
    rankScore: Number.isFinite(raw.rankScore) ? raw.rankScore : 0,
    lastUsedMs: Number.isFinite(raw.lastUsedMs) ? raw.lastUsedMs : undefined,
    lastHitMs: Number.isFinite(Number(raw.lastHitMs)) ? Number(raw.lastHitMs) : 0,
    updatedMs: Number.isFinite(Number(raw.updatedMs)) ? Number(raw.updatedMs) : 0
  };
}

function cloneMemoryIndex(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    schemaVersion: Number(index.schemaVersion || EVOLUTION_SCHEMA_VERSION),
    generatedMs: Number(index.generatedMs || 0),
    workspaceHash: String(index.workspaceHash || ''),
    entries: Array.isArray(index.entries)
      ? index.entries.map((e) => ({
          ...e,
          ...(e.guard && { guard: structuredClone(e.guard) }),
          hosts: [...e.hosts],
          pathGlobs: [...e.pathGlobs],
          errorHashes: [...e.errorHashes],
          errorCategories: [...e.errorCategories],
          commands: [...e.commands],
          behaviors: [...e.behaviors],
          keywords: [...e.keywords]
        }))
      : []
  };
}

/**
 * 送达索引文件路径：${PLUGIN_DATA}/projects/<工作区哈希或 _global>/memory-index.json
 */
export function getMemoryIndexPathForHook(wsHash, opts = {}) {
  const baseDir = resolvePluginDataDir(opts);
  return join(baseDir, 'projects', sanitizeWorkspaceSegment(wsHash), 'memory-index.json');
}

/**
 * 清空 Hook 侧送达索引进程内缓存（供单元测试隔离验证）
 */
export function clearMemoryIndexHookCache() {
  memoryIndexCache.clear();
}

/**
 * Hook 侧只读送达索引加载器：按 mtimeNs:size:ino 缓存；拒绝 UTF-8 BOM、超限、非法 JSON 或版本不符；缺失或损坏返回 null
 */
export function readMemoryIndexForHook(wsHash, opts = {}) {
  return cloneMemoryIndex(readCachedIndex(wsHash, opts));
}

// 内部送达只读条目。对外返回副本，避免调用方修改缓存。
function readCachedIndex(wsHash, opts) {
  try {
    const cleanWs = String(wsHash ?? '').trim();
    if (!cleanWs) return null;
    const indexPath = getMemoryIndexPathForHook(cleanWs, opts);
    let st;
    try {
      // 缓存命中也要检查链接，添加硬链接不会改变缓存使用的文件标记。
      st = assertManagedFile(resolvePluginDataDir(opts), indexPath, { bigint: true });
    } catch {
      memoryIndexCache.delete(indexPath);
      return null;
    }
    if (!st || st.size <= 0n || st.size > BigInt(MAX_MEMORY_INDEX_BYTES * 2)) {
      memoryIndexCache.delete(indexPath);
      return null;
    }
    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const cached = memoryIndexCache.get(indexPath);
    if (cached && cached.stamp === stamp) return cached.value;

    // JSON 直接读 UTF-8 文本，仍在读后核对字节上限并拒绝 BOM，不能只依赖读前大小。
    const text = readFileSyncWithRetry(indexPath);
    if (!text || text.charCodeAt(0) === 0xfeff || Buffer.byteLength(text) > MAX_MEMORY_INDEX_BYTES * 2) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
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
    const entries = [];
    for (const rawEntry of parsed.entries) {
      if (entries.length >= MAX_MEMORY_INDEX_ENTRIES) break;
      const entry = normalizeHookEntry(rawEntry);
      if (entry) entries.push(entry);
    }
    const normalized = {
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      generatedMs: Number(parsed.generatedMs || 0),
      workspaceHash: String(parsed.workspaceHash || ''),
      entries
    };
    setMemoryIndexCacheEntry(indexPath, { stamp, value: normalized });
    return normalized;
  } catch {
    return null;
  }
}

// =============================================================================
// 会话与工作区
// =============================================================================

/**
 * 解析送达范围：载荷带工作区时用该工作区的索引（项目 + 全局 + 技术栈），否则用全局索引（无工作区会话只送全局记忆）
 */
export function resolveDeliveryScope(payload, ctx) {
  const paths = payload?.workspacePaths;
  const wsPaths = Array.isArray(paths)
    ? paths.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const explicit = String(payload?.workspaceRoot || '').trim();
  const primary = wsPaths[0] || explicit;
  const globalScope = { hasWorkspace: false, indexKey: GLOBAL_MEMORY_INDEX_KEY, wsHash: '', roots: [], workspaceRoots: [] };
  if (!primary) return globalScope;
  let wsHash = '';
  try {
    // Hook 已在同次调用中解析了项目策略。策略优先 workspaceRoot，而送达优先
    // workspacePaths[0]，只有两者严格一致时才能复用，不跨请求缓存工作区键。
    const policyHash = ctx?._policyResolved && ctx.workspaceRoot === primary
      ? getEffectivePolicyMeta(ctx.settings)?.workspaceHash : '';
    wsHash = /^[a-f0-9]{16}$/.test(policyHash) ? policyHash : workspaceHash(primary, { requireExists: false });
  } catch {
    wsHash = '';
  }
  if (!wsHash) return globalScope;
  const workspaceRoots = wsPaths.length ? wsPaths : [primary];
  // 只有按编辑路径匹配才需要多种根路径。报错与关键词提醒只用上面已算出的工作区键。
  let pathRoots;
  return {
    hasWorkspace: true, indexKey: wsHash, wsHash, workspaceRoots,
    get roots() { return pathRoots ??= resolvePathRoots(workspaceRoots); }
  };
}

function resolvePathRoots(workspaceRoots) {
  const roots = [];
  const seen = new Set();
  const addRoot = (p) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const key = clean.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(clean);
  };
  for (const raw of workspaceRoots) {
    try { addRoot(resolve(raw)); } catch { /* 忽略无效路径 */ }
    try {
      const canonical = normalizeWorkspaceRoot(raw, { collapseWorktree: false, requireExists: false });
      addRoot(canonical);
      addRoot(resolveGitMainWorktreeRoot(canonical));
    } catch { /* 忽略无效路径 */ }
    if (roots.length >= 12) break;
  }
  return roots;
}

/**
 * 会话身份只看钩子载荷：rootConversationId 不等于自身即子会话（W0 实测子代理首轮会话库里还没有记录）；
 * 载荷缺 rootConversationId 时退回会话层级查询
 */
export function resolveSessionIdentity(payload, getHierarchy = null) {
  const conversationId = String(payload?.conversationId || '').trim();
  const root = String(payload?.rootConversationId || '').trim();
  if (root) return { conversationId, rootConversationId: root, isSubsession: root !== conversationId };
  let isChild = false;
  let parent = '';
  try {
    const self = typeof getHierarchy === 'function' ? getHierarchy()?.self : null;
    isChild = Boolean(self?.isChild);
    if (isChild) parent = String(self.rootConversationId || self.parentConversationId || '');
  } catch {
    isChild = false;
  }
  return { conversationId, rootConversationId: isChild ? parent : conversationId, isSubsession: isChild };
}

function isDeliveryEnabled(ctx) {
  const settings = ctx?.settings;
  const qg = settings?.modules?.quotaGuard;
  const evo = qg?.evolution;
  return Boolean(settings?.enabled && qg?.enabled && evo?.enabled && evo?.memoryRecallEnabled);
}

function nowOf(ctx) {
  const n = Number(ctx?.now);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

// =============================================================================
// 会话内送达状态（state/<会话>.json 的 <会话>::memoryDelivery 键）
// =============================================================================

function deliveryStateKey(conversationId) {
  return `${conversationId}::memoryDelivery`;
}

function normalizeDeliveryState(raw) {
  const ids = (list) => (Array.isArray(list) ? list.map((v) => String(v)).filter(Boolean).slice(-MAX_STATE_IDS) : []);
  return {
    startAt: Number(raw?.startAt || 0),
    startIds: ids(raw?.startIds),
    residentIds: ids(raw?.residentIds),
    reminded: ids(raw?.reminded),
    retryHints: ids(raw?.retryHints).slice(-16),
    reminderVersions: Object.fromEntries(Object.entries(raw?.reminderVersions || {}).slice(-MAX_STATE_IDS)),
    behaviorReminded: ids(raw?.behaviorReminded),
    pending: Array.isArray(raw?.pending) ? raw.pending.filter((p) => p && typeof p.text === 'string').slice(-MAX_PENDING_REMINDERS) : [],
    root: String(raw?.root || '')
  };
}

function readDeliveryState(conversationId, ctx) {
  return normalizeDeliveryState(getStateKey(deliveryStateKey(conversationId), { dataDir: ctx?.dataDir, now: nowOf(ctx) }));
}

/**
 * 在锁内改写会话送达状态：写入成功返回改写后的状态，写不进去（取锁超时、磁盘错误等）返回 null。
 * 「同会话只送一次 / 只拦一次」都靠这份状态：写不进去时调用方一律放弃本次送达或拦截（Fail-Open），
 * 不能拦截后又记不住，否则首次拦截会退化成每次都拦
 */
function patchDeliveryState(conversationId, ctx, mutate, overBudget) {
  let snapshot = null;
  const written = updateStateKey(deliveryStateKey(conversationId), (prev) => {
    const next = normalizeDeliveryState(prev);
    if (mutate(next) === false) return null;
    snapshot = next;
    return next;
  }, { dataDir: ctx?.dataDir, now: nowOf(ctx), overBudget });
  return written ? snapshot : null;
}

function addIds(list, ids) {
  const set = new Set(list);
  for (const id of ids) set.add(String(id));
  return Array.from(set).slice(-MAX_STATE_IDS);
}

function recordDelivery({ channel, ids, conversationId = '', parentConversationId = '', isSubsession = false, workspaceHash: wsHash = '', extra = {} }, ctx) {
  try {
    const cleanIds = (ids || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    if (cleanIds.length === 0) return;
    appendPendingSignal({
      type: 'memory_delivery',
      signalType: 'memory_delivery',
      conversationId,
      workspaceHash: wsHash,
      target: channel,
      fingerprint: `${channel}:${extra.workerName || ''}:${cleanIds.join(',')}`,
      payload: {
        channel,
        ids: cleanIds,
        isSubsession: Boolean(isSubsession),
        ...(parentConversationId ? { parentConversationId } : {}),
        ...extra
      },
      ts: nowOf(ctx)
    }, { dataDir: ctx?.dataDir });
  } catch {
    // 记账失败不影响送达
  }
}

// =============================================================================
// 可送达条目与常驻去重
// =============================================================================

function loadDeliverableEntries(scope, ctx) {
  const index = readCachedIndex(scope.indexKey, { dataDir: ctx?.dataDir });
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  // 仅外部条目需要额外读取。即使命中旧索引缓存或开关未知，排队与即时送达仍须有最新许可。
  const ids = entries.some(e => e.sourceType === 'external') && readImportEnabledForDelivery('claude', ctx) !== false
    ? readExternalDeliveryIds(getMemoryIndexPathForHook(scope.indexKey, ctx), resolvePluginDataDir(ctx)) : null;
  return entries.filter(e => (e.sourceType !== 'external' || ids?.has(e.id)) && e.tier !== 'T0' && hostAllows(e, DELIVERY_HOST_ID));
}

function computeResidency(entries, scope, ctx) {
  if (entries.length === 0) return { resident: new Set(), indexResident: new Set() };
  const corpus = collectResidentCorpus({
    appDataDir: ctx?.appDataDir,
    configRoot: ctx?.agConfigRoot,
    workspaceRoots: scope.workspaceRoots
  });
  return findResidentMemoryIds(entries, corpus);
}

// =============================================================================
// 子代理任务文本队列（父会话 PreToolUse 记下，子代理首轮 PreInvocation 取用）
// =============================================================================

function subagentQueueKey(rootId) {
  return `${rootId}::subagentBriefs`;
}

function pushSubagentBrief(rootId, item, ctx) {
  if (!rootId) return;
  const now = nowOf(ctx);
  updateStateKey(subagentQueueKey(rootId), (prev) => {
    const items = (Array.isArray(prev?.items) ? prev.items : []).filter((i) => now - Number(i?.ts || 0) <= SUBAGENT_BRIEF_TTL_MS);
    items.push(item);
    return { items: items.slice(-MAX_SUBAGENT_BRIEFS) };
  }, { dataDir: ctx?.dataDir, now });
}

function popSubagentBrief(rootId, ctx) {
  if (!rootId) return null;
  const now = nowOf(ctx);
  let popped = null;
  updateStateKey(subagentQueueKey(rootId), (prev) => {
    const items = (Array.isArray(prev?.items) ? prev.items : []).filter((i) => now - Number(i?.ts || 0) <= SUBAGENT_BRIEF_TTL_MS);
    if (items.length === 0) return prev ? { items: [] } : null;
    popped = items.shift();
    return { items };
  }, { dataDir: ctx?.dataDir, now });
  return popped;
}

// =============================================================================
// 开局补注（主会话索引 / 子代理精简版）
// =============================================================================

/**
 * 计算一次开局补注（纯计算 + 只读）：主会话为索引，子会话为与任务相关的精简版。返回 { rendered, residentIds }
 */
export function computeSessionStartDelivery({ entries, isSubsession = false, taskText = '', typeName = '', residency = null }) {
  const res = residency || { resident: new Set(), indexResident: new Set() };
  const visible = entries.filter((e) => !res.resident.has(e.id) && !res.indexResident.has(e.id));
  const rendered = isSubsession
    ? renderSubSessionIndex(selectSubSessionEntries(visible, { taskText, canRunCommands: subagentCanRunCommands(typeName) }))
    : renderSessionStartIndex(visible, { taskText });
  return { rendered, residentIds: Array.from(res.resident).map(String) };
}

function evaluateSessionStart(payload, ctx, identity, scope) {
  const invNum = Number(payload?.invocationNum);
  if (!(invNum === 0)) return null;
  const entries = loadDeliverableEntries(scope, ctx);
  const initialSteps = Number(payload?.initialNumSteps);
  if (!entries.length) {
    // 冷索引只代表本次未取得条目，不证明没有约定。仅在用户明确要求沿用时说明查找边界。
    if (!scope.hasWorkspace || identity.isSubsession || initialSteps > NEW_SESSION_MAX_INITIAL_STEPS ||
        !/(?:按(?:照)?|沿用|遵循)(?:本|这个|该|当前)?(?:项目|工程|仓库)(?:平时|既有|现有|之前|已有|一贯)?的?(?:约定|口径|惯例|习惯|规范)/u.test(payload.lastUserInput)) return null;
    const saved = patchDeliveryState(identity.conversationId, ctx, state => {
      if (state.startAt) return false;
      state.startAt = nowOf(ctx);
      state.root = identity.rootConversationId;
    });
    return saved ? '【天工·约定查找】本次没有可展示的项目索引。只核对本项目说明和项目范围的 memory_search；查不到就按用户给出的缺省要求回应，未指定则说明缺口。不要猜测、枚举短词、翻查历史、插件源码或底层库。' : null;
  }
  // 只在新会话首轮注入：已在运行的会话（插件中途启用、状态过期）不改其上下文
  if (Number.isFinite(initialSteps) && initialSteps > NEW_SESSION_MAX_INITIAL_STEPS) {
    patchDeliveryState(identity.conversationId, ctx, (s) => {
      if (!s.startAt) s.startAt = nowOf(ctx);
      if (!s.root) s.root = identity.rootConversationId;
    });
    return null;
  }
  const residency = computeResidency(entries, scope, ctx);
  let brief = null;
  if (identity.isSubsession) brief = popSubagentBrief(identity.rootConversationId, ctx);
  const { rendered, residentIds } = computeSessionStartDelivery({
    entries,
    isSubsession: identity.isSubsession,
    taskText: String((identity.isSubsession ? brief?.taskText : payload.lastUserInput) || ''),
    typeName: String(brief?.typeName || ''),
    residency
  });
  const saved = patchDeliveryState(identity.conversationId, ctx, (s) => {
    s.startAt = nowOf(ctx);
    s.root = identity.rootConversationId;
    s.residentIds = residentIds;
    s.startIds = rendered ? rendered.ids.map(String) : [];
  });
  // 记不住「已补注」时不补：否则每次调用都会重复注入开局索引
  if (!rendered || !saved) return null;
  recordDelivery({
    channel: 'session_start',
    ids: rendered.ids,
    conversationId: identity.conversationId,
    parentConversationId: identity.isSubsession ? String(brief?.callerId || identity.rootConversationId || '') : '',
    isSubsession: identity.isSubsession,
    workspaceHash: scope.wsHash,
    extra: { tokens: rendered.tokens, ...(rendered.mode ? { mode: rendered.mode } : {}) }
  }, ctx);
  return rendered.text;
}

// =============================================================================
// 情境提醒：报错类别（执行后）、路径、关键词
// =============================================================================

function sliceCurrentTurnEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') return entries.slice(i + 1);
  }
  return entries;
}

/**
 * 上一步工具输出里的命令失败：取最后一次模型响应之后的工具结果，只看以「Command exited with code N（N≠0）」开头、
 * 含错误特征的输出；按 classifyErrorCategory 归类并计算精确指纹
 */
export function collectLastStepCommandErrors(turnEntries, { needHashes = true } = {}) {
  const out = [];
  if (!Array.isArray(turnEntries) || turnEntries.length === 0) return out;
  let lastPlanner = -1;
  for (let i = turnEntries.length - 1; i >= 0; i -= 1) {
    if (String(turnEntries[i]?.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      lastPlanner = i;
      break;
    }
  }
  for (const entry of turnEntries.slice(lastPlanner + 1)) {
    if (String(entry?.type || '').toUpperCase() !== 'GENERIC' || typeof entry.content !== 'string') continue;
    const body = entry.content.replace(HEADER_PREFIX_RE, '').trim();
    const head = COMMAND_RESULT_HEAD_RE.exec(body);
    if (!head || Number(head[1]) === 0) continue;
    if (!ERROR_SIGNAL_RE.test(body)) continue;
    const category = classifyErrorCategory(body);
    const fingerprints = new Set();
    // 只有类别触发器时不必为整段输出和每个错误行计算旧版精确指纹。
    if (!needHashes) {
      out.push({ category, fingerprints });
      continue;
    }
    const whole = computeErrorFingerprint(body);
    if (whole) fingerprints.add(whole);
    let scanned = 0;
    for (const rawLine of body.split(/\r?\n/)) {
      if (scanned >= MAX_ERROR_LINES_PER_GENERIC) break;
      const line = rawLine.trim();
      if (!line) continue;
      scanned += 1;
      if (!ERROR_SIGNAL_RE.test(line)) continue;
      const fp = computeErrorFingerprint(line);
      if (fp) fingerprints.add(fp);
    }
    out.push({ category, fingerprints });
  }
  return out;
}

function toWorkspaceRelativePath(rawPath, scope) {
  const clean = String(rawPath || '').trim();
  if (!clean || clean.includes('\0')) return '';
  const looksAbs = isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith('/');
  if (!looksAbs) {
    if (/^[A-Za-z]:/.test(clean) || clean.startsWith('\\')) return '';
    const slashed = normalizeSlashes(clean);
    if (!slashed) return '';
    const normRel = posixPath.normalize(slashed).replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (!normRel || normRel === '.' || normRel === '..' || normRel.startsWith('../') || normRel.startsWith('/')) return '';
    return normRel;
  }
  if (!scope.hasWorkspace) return '';
  let absPath;
  try {
    absPath = resolve(clean);
  } catch {
    return '';
  }
  const underRoot = (root, targetAbs) => {
    const rel = relative(root, targetAbs).replace(/\\/g, '/');
    if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
      return normalizeSlashes(rel).replace(/\/+$/, '');
    }
    return '';
  };
  const tryRoots = (targetAbs) => {
    for (const root of scope.roots) {
      const rel = underRoot(root, targetAbs);
      if (rel) return rel;
    }
    return '';
  };
  // 首选根目录本来就在候选首位，直接命中时不必再做 realpath 和 worktree 探测。
  const direct = underRoot(scope.workspaceRoots[0], absPath) || tryRoots(absPath);
  if (direct) return direct;
  if (existsSync(absPath)) {
    try {
      return tryRoots(realpathSync(absPath));
    } catch {
      return '';
    }
  }
  return '';
}

function collectTurnToolRelativePaths(turnEntries, scope) {
  const out = [];
  const seen = new Set();
  let pendingTruncatedBatchEdits = 0;
  const pushPath = (rawPath) => {
    if (out.length >= MAX_COLLECTED_TOOL_PATHS) return;
    const rel = toWorkspaceRelativePath(rawPath, scope);
    if (!rel) return;
    const key = rel.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(rel);
  };
  for (const entry of turnEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    if (pendingTruncatedBatchEdits > 0 && typeUpper === 'GENERIC' && typeof entry.content === 'string' && entry.content.includes('Applied edits to ')) {
      pendingTruncatedBatchEdits -= 1;
      for (const p of extractAppliedEditPathsFromGeneric(entry.content)) pushPath(p);
      continue;
    }
    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const res = extractMatchedPathsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input, () => true);
      if (res.hasTruncatedBatchEdit) pendingTruncatedBatchEdits += 1;
      for (const p of res.matched) pushPath(p);
    }
  }
  return out;
}

/**
 * 预先拆好的路径段（小写），与 matchGlob 对路径的处理一致
 */
function splitRelPathForGlob(relPath) {
  const norm = normalizeSlashes(relPath).replace(/\/+$/, '');
  return norm ? norm.split('/').filter(Boolean).map((seg) => seg.toLowerCase()) : [];
}

/**
 * 预先编译 glob（与 matchGlob 同一口径）：含斜杠的按段匹配，单段的只匹配文件名，`**` 匹配任何路径；无效时返回 null
 */
function compileGlobForMatch(globPattern) {
  try {
    const normPat = normalizeSlashes(globPattern).replace(/\/+$/, '');
    if (!normPat) return null;
    if (normPat.includes('/')) {
      const segs = normalizeGlobSegments(normPat);
      return segs.length > 0 ? { segs } : null;
    }
    if (normPat === '**') return { any: true };
    return { single: normPat.replace(/\*{2,}/g, '*').toLowerCase() };
  } catch {
    return null;
  }
}

function matchCompiledGlob(compiled, pathSegs) {
  if (!compiled || pathSegs.length === 0) return false;
  try {
    if (compiled.any) return true;
    if (compiled.single !== undefined) return matchSegmentWildcard(compiled.single, pathSegs[pathSegs.length - 1]);
    return matchPathGlob(compiled.segs, pathSegs);
  } catch {
    return false;
  }
}

function computeGlobSpecificityBonus(globPattern) {
  const normPat = normalizeSlashes(globPattern).replace(/\/+$/, '');
  if (!normPat) return 0;
  let bonus = 0;
  for (const seg of normalizeGlobSegments(normPat)) {
    if (seg === '**') continue;
    bonus += (seg.includes('*') || seg.includes('?')) ? 3 : 4;
    if (bonus >= 20) return 20;
  }
  return bonus;
}

/**
 * 关键词提醒（任意一轮用户消息）：记忆有 2 个以上关键词时至少命中 2 个；只有 1 个关键词时要求它至少 4 个字符且命中。
 * lowered 为 true 表示 userText 已转小写（情境提醒逐条比对时只转一次）
 */
export function scoreKeywordHit(entry, userText, { lowered = false } = {}) {
  const lower = lowered ? String(userText || '') : String(userText || '').toLowerCase();
  if (!lower.trim()) return 0;
  const unique = new Set(entry.keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
  if (unique.size === 0) return 0;
  let hits = 0;
  for (const kw of unique) if (lower.includes(kw)) hits += 1;
  if (unique.size === 1) {
    const only = Array.from(unique)[0];
    return hits === 1 && Array.from(only).length >= 4 ? 15 : 0;
  }
  return hits >= 2 ? 10 + 5 * hits : 0;
}

/**
 * 情境提醒、命令提醒与行为条件要注入的全文：记忆文件为准，读不到时退回索引携带的正文。
 * 只返回渲染结果。由 renderReminderBlock 逐段先脱敏再截断，避免对相同正文在读取、渲染两处重复检查。
 */
function renderFullReminder(entry, trigger, maxChars) {
  const file = entry.filePath && entry.sourceType === 'native' ? readMemoryFile(entry.filePath, { bodyOnly: true }) : null;
  const full = file && !file.encodingBlocked && file.body
    ? { body: file.body, why: file.why, howToApply: file.howToApply || entry.howToApply }
    : { body: entry.bodyFull || entry.guidance, howToApply: entry.howToApply };
  return renderReminderBlock(entry, full, { trigger, maxChars });
}

function reminderSettings(ctx) {
  const evo = ctx?.settings?.modules?.quotaGuard?.evolution;
  const maxCharsRaw = Number(evo?.memoryRecallMaxChars);
  const maxPerTurnRaw = Number(evo?.memoryRecallMaxPerTurn);
  return {
    maxChars: Number.isFinite(maxCharsRaw) && maxCharsRaw > 0 ? Math.floor(maxCharsRaw) : DEFAULT_REMINDER_MAX_CHARS,
    maxPerTurn: Number.isFinite(maxPerTurnRaw) && maxPerTurnRaw > 0 ? Math.floor(maxPerTurnRaw) : DEFAULT_MAX_REMINDERS
  };
}

// 旧索引可能带有早期未清洗的触发器。只检查实际候选，避免逐个扫描未命中的数千个 glob。
function safeTrigger(entry, value) {
  if (!value) return true;
  const context = { title: entry.title, body: entry.bodyFull || entry.guidance };
  return !findContextualTriggerCredentials(context, [value])[0].length;
}

// 2. 路径（60 分 + 按最细匹配 glob 段数加权，上限 20）：逐条记忆看预算，单条记忆里每比对一批再看一次，
//    超预算即放弃本次（病态规模下不先算完再丢弃）；路径段只拆一次，glob 逐个编译后与各路径比对
function scorePathMatches(turnEntries, scope, candidates, overBudget, bump) {
  const relPaths = collectTurnToolRelativePaths(turnEntries, scope);
  const pathSegsList = relPaths.map(splitRelPathForGlob).filter((segs) => segs.length > 0);
  if (pathSegsList.length > 0) {
    for (const entry of candidates) {
      if (entry.pathGlobs.length === 0) continue;
      if (overBudget()) return false;
      let pairs = 0;
      let best = -1;
      let bestGlob = '';
      for (const glob of entry.pathGlobs) {
        const compiled = compileGlobForMatch(glob);
        if (!compiled) continue;
        for (const pathSegs of pathSegsList) {
          if (++pairs % PATH_PAIRS_PER_BUDGET_CHECK === 0 && overBudget()) return false;
          if (matchCompiledGlob(compiled, pathSegs)) {
            const bonus = computeGlobSpecificityBonus(glob);
            if (bonus > best) {
              best = bonus;
              bestGlob = glob;
            }
            // 加分只取决于 glob 本身：同一个 glob 命中一个路径即可，不再比对其余路径
            break;
          }
        }
      }
      if (best >= 0) bump(entry, 60 + best, { kind: 'path', value: bestGlob });
    }
  }
  return true;
}

// 3. 关键词：任意一轮用户消息都可触发（用户消息只转一次小写）
function scoreKeywordMatches(payload, candidates, overBudget, bump) {
  const text = String(payload?.lastUserInput || '');
  if (!text.trim()) return true;
  const lowered = text.toLowerCase();
  for (const entry of candidates) {
    if (overBudget()) return false;
    const score = scoreKeywordHit(entry, lowered, { lowered: true });
    if (score <= 0) continue;
    const context = { title: entry.title, body: entry.bodyFull || entry.guidance };
    const spans = findContextualTriggerCredentials(context, entry.keywords);
    const keywords = entry.keywords.filter((_, i) => !spans[i].length);
    const safeScore = keywords.length === entry.keywords.length ? score : scoreKeywordHit({ keywords }, lowered, { lowered: true });
    if (safeScore > 0) {
      const hit = keywords.find(k => k.trim() && lowered.includes(k.trim().toLowerCase()));
      if (hit) bump(entry, safeScore, { kind: 'keyword', value: hit });
    }
  }
  return true;
}

// 普通提醒只对同一有效内容去重。旧状态无版本时保持原有的重发放行承诺。
function alreadyReminded(state, entry, skip) {
  const key = String(entry.id);
  if (!skip.has(key)) return false;
  const prior = state.reminderVersions[key];
  return !prior || !entry.updatedMs || entry.updatedMs <= prior || state.residentIds.includes(key);
}

function markReminded(state, entries) {
  state.reminded = addIds(state.reminded, entries.map(e => e.id));
  for (const e of entries) state.reminderVersions[e.id] = e.updatedMs;
}

// 只抑制非阻断的重复正文，不把请求、截断或编号引用算成已读，不跳过执行前守卫。
function fullTextSeen(entries, entry, block) {
  const detail = block.slice(block.indexOf('\n') + 1).trim();
  if (!detail || detail === block || detail.includes('…')) return false;
  let batch = pendingToolBatch([]);
  for (const row of entries) {
    if (row.type === 'PLANNER_RESPONSE') {
      batch = pendingToolBatch((row.tool_calls || []).map(tc => ({
        callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId),
        read: /^(?:mcp_tiangong_tiangong_)?memory_get$/i.test(tc?.name) &&
          Array.isArray(tc.args?.ids) && tc.args.ids.includes(entry.id)
      })));
    } else if (row.type === 'GENERIC') {
      const call = batch.take(row);
      if (!call?.read || batch.remaining.has(call) || classifyToolResult(row) !== 'completed' || row.truncated_fields?.includes?.('content')) continue;
      const { body } = resultHeader(row.content);
      if (body.split(/\r?\n\r?\n(?=#\d+ \[)/).some(text => text.startsWith('#' + entry.id + ' [') &&
          ('\n' + text + '\n').includes('\n' + detail + '\n'))) return true;
    } else if (row.type === 'TRANSCRIPT_GAP') batch = pendingToolBatch([]);
  }
  return false;
}

function evaluateContextReminders(payload, ctx, scope, state, overBudget, entries, turn) {
  const skip = new Set([...state.reminded, ...state.residentIds]);
  const candidates = entries.filter((e) => e.tier === 'T2' && !alreadyReminded(state, e, skip));
  if (candidates.length === 0 || overBudget()) return null;

  const invNum = Number(payload?.invocationNum);
  const scores = new Map();
  const bump = (entry, score, trigger) => {
    if (trigger?.kind === 'path' && !safeTrigger(entry, trigger.value)) return;
    const key = String(entry.id);
    const prev = scores.get(key);
    if (!prev) {
      scores.set(key, { entry, score, trigger });
    } else {
      prev.score += score;
      if (!prev.trigger && trigger) prev.trigger = trigger;
    }
  };

  if (Number.isFinite(invNum) && invNum >= 1) {
    const needTranscript = candidates.some((e) => e.errorCategories.length > 0 || e.errorHashes.length > 0 || e.pathGlobs.length > 0);
    if (needTranscript) {
      const turnEntries = turn();
      if (overBudget()) return null;
      if (turnEntries.length > 0) {
        // 1. 报错类别（执行后提醒，100 分；精确指纹加 20 分；只有指纹的旧记忆按指纹命中 100 分）
        const needHashes = candidates.some((e) => e.errorHashes.length > 0);
        const errors = needHashes || candidates.some((e) => e.errorCategories.length > 0)
          ? collectLastStepCommandErrors(turnEntries, { needHashes }) : [];
        if (overBudget()) return null;
        for (const err of errors) {
          const usableCategory = err.category && err.category !== 'other' && !isNoiseErrorCategory(err.category) ? err.category : '';
          for (const entry of candidates) {
            if (overBudget()) return null;
            const categoryHit = usableCategory && entry.errorCategories.includes(usableCategory);
            const fingerprintHit = entry.errorHashes.find((h) => err.fingerprints.has(h));
            if (categoryHit) bump(entry, 100 + (fingerprintHit ? 20 : 0), { kind: 'error_category', value: usableCategory });
            else if (fingerprintHit) bump(entry, 100, { kind: 'fingerprint', value: fingerprintHit });
          }
        }
        if (candidates.some(e => e.pathGlobs.length)) {
          // 问现状、只读解释不是修改机会。仍保留面向查阅的约定，以及同轮已经动手的真实编辑。
          const input = String(payload?.lastUserInput || '');
          const readOnly = isQuestionMessage(input) || /只读|仅解释|不修改|只想了解/.test(input);
          const writes = readOnly && turnEntries.some(row => row.type === 'PLANNER_RESPONSE' &&
            row.tool_calls?.some(tc => extractMatchedPathsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input, () => true).hasWrite));
          const applicable = readOnly && !writes ? candidates.filter(e =>
            !/(?:更新|改造|编辑|修改|重构|编写)/.test(e.howToApply) || /阅读|查阅|分析|检查|查看|只读/.test(e.howToApply)) : candidates;
          if (!scorePathMatches(turnEntries, scope, applicable, overBudget, bump)) return null;
        }
      }
    }
  } else if (invNum === 0 && !scoreKeywordMatches(payload, candidates, overBudget, bump)) {
    return null;
  }

  if (scores.size === 0 || overBudget()) return null;
  const ranked = Array.from(scores.values()).sort((a, b) =>
    (b.score - a.score) || ((b.entry.lastHitMs || 0) - (a.entry.lastHitMs || 0)) || (Number(b.entry.id) - Number(a.entry.id))
  );
  const { maxChars, maxPerTurn } = reminderSettings(ctx);
  const picked = ranked.slice(0, maxPerTurn);
  const blocks = [];
  for (const p of picked) {
    if (overBudget()) return null;
    blocks.push(renderFullReminder(p.entry, p.trigger, maxChars));
  }
  if (overBudget()) return null;
  return {
    text: [REMINDER_HEADER, ...blocks].join('\n\n'),
    entries: picked.map((p) => p.entry),
    ids: picked.map((p) => p.entry.id),
    triggers: picked.map((p) => p.trigger)
  };
}

// 命令执行至提醒之间可能已关闭导入、删除来源或卸载。旧队列可能有重复编号或缺少去重标记。
function preparePendingReminders(s, scope, ctx, overBudget, prepareStep, turn) {
  const entries = loadDeliverableEntries(scope, ctx);
  const available = new Map(entries.filter(e => e.tier === 'T2').map(e => [String(e.id), e]));
  const { maxChars } = reminderSettings(ctx);
  const reserved = new Set();
  const queued = new Set();
  const texts = [];
  const deliveries = [];
  for (const p of s.pending) {
    if (overBudget()) return null;
    const ids = Array.isArray(p.ids) ? p.ids : [];
    if (ids.length !== 1) continue;
    const key = String(ids[0]);
    reserved.add(key);
    const entry = available.get(key);
    if (!entry || queued.has(key) || (p.indexKey && p.indexKey !== scope.indexKey)) continue;
    if (Boolean(p.external) !== (entry.sourceType === 'external')) continue;
    if (p.external && (!p.externalVersion || externalReminderVersion(entry) !== p.externalVersion)) continue;
    if (p.trigger && (p.trigger.kind !== 'command' || !entry.commands.includes(p.trigger.value) ||
        !safeTrigger(entry, p.trigger.value))) continue;
    // 排队时只是占位。投递前按当前索引和正文重新渲染，旧队列也不能绕过暂停送达或删除。
    const block = renderFullReminder(entry, p.trigger, maxChars);
    queued.add(key);
    if (fullTextSeen(turn(), entry, block)) continue;
    texts.push(block);
    deliveries.push({ ids, extra: { mode: 'after_tool', ...(p.trigger ? { trigger: p.trigger } : {}) } });
  }
  let step;
  if (texts.length) {
    step = prepareStep([REMINDER_HEADER, ...texts].join('\n\n'));
    if (!step || overBudget()) return null;
  }
  markReminded(s, [...queued].map(key => available.get(key)));
  s.reminded = s.reminded.filter(id => !reserved.has(id) || queued.has(id));
  s.pending = [];
  return { entries, step, deliveries };
}

/**
 * PreInvocation 送达：新会话首轮开局补注 + PreToolUse 记下的非阻断提醒 + 情境提醒（报错类别、路径、关键词）
 */
export function evaluateMemoryDeliveryPreInvocation(payload, ctx, opts = {}) {
  try {
    const nowPerf = typeof opts.nowPerf === 'function' ? opts.nowPerf : (typeof ctx?.perfNow === 'function' ? ctx.perfNow : () => performance.now());
    return deliverPreInvocation(payload, ctx, opts, nowPerf, nowPerf());
  } catch {
    return {};
  }
}

// 入口先取时，再进入送达逻辑，冷进程首次解析函数体的开销也计入预算。
function deliverPreInvocation(payload, ctx, opts, nowPerf, callStartedAt) {
  if (!isDeliveryEnabled(ctx)) return {};
  const identity = resolveSessionIdentity(payload, opts.getHierarchy);
  if (!identity.conversationId) return {};
  if (hasEscapeHatch(String(payload?.lastUserInput || ''), '#skip-memory')) return {};
  const scope = resolveDeliveryScope(payload, ctx);
  const injectSteps = [];
  const prepareStep = (text) => ctx?.prepareSystemMessage
    ? ctx.prepareSystemMessage(text)
    : { systemMessage: { systemMessage: redactCredentialText(text) } };
  // 状态读取也要脱敏。在第一次读前只排除正则编译，之后的逐条检查、渲染、出口检查和写前复核全计时。
  const beforeWarmup = nowPerf();
  if (warmUpCredentialRules()) callStartedAt += nowPerf() - beforeWarmup;
  const budgetRaw = Number(opts.budgetMs);
  const budgetMs = Number.isFinite(budgetRaw) && budgetRaw >= 0 ? budgetRaw : DEFAULT_REMINDER_BUDGET_MS;
  const overBudget = (limit = budgetMs) => {
    const elapsed = nowPerf() - callStartedAt;
    return !Number.isFinite(elapsed) || elapsed > limit;
  };

  if (Number(payload?.invocationNum) === 0 && !readDeliveryState(identity.conversationId, ctx).startAt) {
    const beforeStart = nowPerf();
    const startText = evaluateSessionStart(payload, ctx, identity, scope);
    if (startText) injectSteps.push(prepareStep(startText));
    callStartedAt += nowPerf() - beforeStart;
  }

  // 同一份会话快照上准备两组提醒。锁内只复核原件和最终预算，提交成功后才注入、记账。
  const steps = [];
  const deliveries = [];
  let currentTurn;
  const turn = () => currentTurn ??= sliceCurrentTurnEntries(readInvocationTranscriptTail(payload, ctx?.appDataDir, MAX_TRANSCRIPT_TAIL_BYTES));
  const saved = patchDeliveryState(identity.conversationId, ctx, (s) => {
    const hadPending = s.pending.length > 0;
    let entries;
    if (hadPending) {
      const pending = preparePendingReminders(s, scope, ctx, overBudget, prepareStep, turn);
      if (!pending) return false;
      entries = pending.entries;
      if (pending.step) steps.push(pending.step);
      deliveries.push(...pending.deliveries);
    }

    // 已有待送内容时留出最后四分之一给状态准备、取锁和复核，避免重载下的新候选一直挤掉队列。
    const stopMatching = steps.length ? () => overBudget(budgetMs * 0.75) : overBudget;
    entries ??= loadDeliverableEntries(scope, ctx);
    const reminder = !stopMatching() && evaluateContextReminders(payload, ctx, scope, s, stopMatching, entries, turn);
    if (!reminder) {
      if (hadPending || !(Number(payload.invocationNum) >= 1) || stopMatching()) return hadPending;
      const retry = evaluateCommandRetry(turn(), new Set(s.retryHints), payload.lastUserInput);
      if (!retry || overBudget()) return false;
      const hint = prepareStep(retry.text);
      if (!hint || overBudget()) return false;
      s.retryHints = [...s.retryHints.slice(-15), retry.key];
      steps.push(hint);
      return true;
    }
    const step = prepareStep(reminder.text);
    if (!step || overBudget()) return false;
    steps.push(step);
    markReminded(s, reminder.entries);
    reminder.ids.forEach((id, i) => {
      deliveries.push({ ids: [id], extra: reminder.triggers[i] ? { trigger: reminder.triggers[i] } : {} });
    });
  }, overBudget);
  if (saved) {
    injectSteps.push(...steps);
    for (const delivery of deliveries) {
      recordDelivery({
        channel: 'context_reminder',
        conversationId: identity.conversationId,
        parentConversationId: identity.isSubsession ? identity.rootConversationId : '',
        isSubsession: identity.isSubsession,
        workspaceHash: scope.wsHash,
        ...delivery
      }, ctx);
    }
  }

  return injectSteps.length ? { injectSteps } : {};
}

// =============================================================================
// PreToolUse：派工补注、命令与行为条件提醒
// =============================================================================

function toolArgsOf(payload) {
  const args = payload?.toolCall?.args;
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function rewriteBriefText(brief, visible, taskText = brief) {
  if (typeof brief !== 'string' || !brief.trim() || brief.includes(DISPATCH_BRIEF_MARKER)) return null;
  const selected = selectSubSessionEntries(visible, { taskText, canRunCommands: true });
  const rendered = renderSubSessionIndex(selected, { forWorker: true });
  if (!rendered) return null;
  return { brief: `${redactCredentialText(brief).trimEnd()}\n\n${rendered.text}`, ids: rendered.ids, tokens: rendered.tokens };
}

/**
 * 共用顶层 brief 的批量派工对应的 worker 名：任务对象带 name 的用它；否则多于一个时按 `<name>-<序号>` 编号
 */
function batchWorkerNames(baseName, tasks, count) {
  const base = String(baseName || '').trim();
  if (count <= 1) {
    const only = tasks[0] && typeof tasks[0] === 'object' ? String(tasks[0].name || '').trim() : '';
    return [only || base];
  }
  return Array.from({ length: Math.min(50, count) }, (_, i) => {
    const own = tasks[i] && typeof tasks[i] === 'object' ? String(tasks[i].name || '').trim() : '';
    return own || (base ? `${base}-${i + 1}` : '');
  });
}

/**
 * 蜂群派工补注（纯计算 + 只读）：返回要合并进 overwrite 的参数与每个 worker 的送达条目
 * - tasks 里的任务对象各带 brief：逐个改写各自的 brief
 * - 其余批量形态（tasks 为分片文本、任务对象不带 brief、n 个分片）共用顶层 brief：改写顶层 brief 一次，
 *   按分片文本一起选条，送达按每个 worker 记账
 */
export function computeDispatchBriefRewrite(args, visible) {
  const deliveries = [];
  const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
  if (tasks.some((task) => task && typeof task === 'object' && typeof task.brief === 'string' && task.brief.trim())) {
    let changed = false;
    const names = batchWorkerNames(args?.name, tasks, tasks.length);
    const rewritten = tasks.map((task, i) => {
      if (!task || typeof task !== 'object') return task;
      const res = rewriteBriefText(task.brief, visible);
      if (!res) return task;
      changed = true;
      deliveries.push({ workerName: names[i] || '', ids: res.ids, tokens: res.tokens });
      return { ...task, brief: res.brief };
    });
    if (!changed) return null;
    // tasks 是整体覆盖。只重写给 worker 看的文本及附加说明，模型、文件名、命令等执行参数需逐值保持原样。
    const checked = redactCredentialsDeep(rewritten);
    if (checked.failed) return null;
    for (let i = 0; i < rewritten.length; i++) {
      const task = rewritten[i];
      if (!task || typeof task !== 'object') continue;
      const { brief, description, prompt, extra, ...args } = task;
      const { brief: _brief, description: _description, prompt: _prompt, extra: _extra, ...actual } = checked.value[i];
      if (JSON.stringify(args) !== JSON.stringify(actual)) return null;
      // 附加说明中允许净化文字、凭据键值。其他嵌套结构（如 extra.command 或参数对象）按执行参数处理。
      if (extra && typeof extra === 'object' && JSON.stringify(extra) !== JSON.stringify(_extra)) {
        for (const [key, value] of Object.entries(extra)) {
          if (JSON.stringify(value) === JSON.stringify(_extra?.[key])) continue;
          if (typeof value !== 'string' || !/(?:^brief$|^description$|^prompt$|^note$|password$|passwd$|token$|secret$|api[_-]?key$)/i.test(key)) return null;
        }
      }
    }
    return { overwrite: { tasks: checked.value }, deliveries };
  }
  const shards = tasks.map((t) => (typeof t === 'string' ? t : '')).filter((t) => t.trim());
  const brief = args?.brief;
  const res = rewriteBriefText(brief, visible, shards.length > 0 ? `${brief}\n${shards.join('\n')}` : brief);
  if (!res) return null;
  const n = Number(args?.n);
  const count = tasks.length > 0 ? tasks.length : (Number.isFinite(n) && n > 1 ? Math.floor(n) : 1);
  for (const workerName of batchWorkerNames(args?.name, tasks, count)) {
    deliveries.push({ workerName, ids: res.ids, tokens: res.tokens });
  }
  return { overwrite: { brief: res.brief }, deliveries };
}

function handleSwarmAddDelivery(payload, ctx, base, identity, scope) {
  // 蜂群 worker（含看门狗等系统角色）都能执行命令，派工补注是它们唯一的送达机会，每次 swarm(add) 都补
  const guards = guardDispatchEntries(guardEntries(scope, ctx), scope, ctx);
  const ids = new Set(guards.map(entry => entry.id));
  const entries = [...guards, ...loadDeliverableEntries(scope, ctx).filter(e => e.tier !== 'T3' && !ids.has(e.id))];
  if (entries.length === 0) return base;
  const residency = computeResidency(entries, scope, ctx);
  const visible = entries.filter((e) => !residency.resident.has(e.id) && !residency.indexResident.has(e.id));
  const rewrite = computeDispatchBriefRewrite(toolArgsOf(payload), visible);
  if (!rewrite) return base;
  if (base?.overwrite && redactCredentialsDeep(base.overwrite).count) return base;
  for (const d of rewrite.deliveries) {
    recordDelivery({
      channel: 'dispatch_brief',
      ids: d.ids,
      conversationId: '',
      parentConversationId: identity.conversationId,
      isSubsession: true,
      workspaceHash: scope.wsHash,
      extra: { workerName: safeSignalIdentifier(d.workerName), tokens: d.tokens }
    }, ctx);
  }
  return {
    ...base,
    decision: 'allow',
    overwrite: { ...(base?.overwrite && typeof base.overwrite === 'object' ? base.overwrite : {}), ...rewrite.overwrite }
  };
}

function handleInvokeSubagentDelivery(payload, ctx, identity, scope) {
  // 没有可送达的记忆时不记任务文本（子代理首轮也不会补注）
  if (loadDeliverableEntries(scope, ctx).length === 0) return;
  const args = toolArgsOf(payload);
  const prompt = String(args.Prompt ?? args.prompt ?? '');
  const typeName = String(args.TypeName ?? args.typeName ?? '').trim();
  const callerState = readDeliveryState(identity.conversationId, ctx);
  const rootId = identity.isSubsession
    ? identity.rootConversationId
    : (String(payload?.rootConversationId || '').trim() || callerState.root || identity.conversationId);
  pushSubagentBrief(rootId, {
    // 任务文本落进会话状态（30 分钟队列）前先脱敏再截断：只用于选条，不需要凭据原文
    taskText: Array.from(redactForDelivery(prompt).slice(0, MAX_SUBAGENT_TASK_CHARS * 2)).slice(0, MAX_SUBAGENT_TASK_CHARS).join(''),
    typeName: safeSignalIdentifier(typeName),
    callerId: safeSignalIdentifier(identity.conversationId),
    ts: nowOf(ctx)
  }, ctx);
}

function transcriptAnsweredSinceLastUser(payload, ctx) {
  const transcriptPath = resolveTranscriptPath(payload, { appDataDir: ctx?.appDataDir });
  if (!transcriptPath) return true;
  const turn = sliceCurrentTurnEntries(readTranscriptTailEntries(transcriptPath, MAX_TRANSCRIPT_TAIL_BYTES));
  for (const entry of turn) {
    if (String(entry?.type || '').toUpperCase() !== 'PLANNER_RESPONSE') continue;
    const text = typeof entry.content === 'string' ? entry.content.replace(/\s+/g, '') : '';
    if (Array.from(text).length >= MIN_ANSWER_CHARS) return true;
  }
  return false;
}

function evaluateBehaviorReminder(payload, ctx, base, identity, scope) {
  if (!isQuestionMessage(String(payload?.lastUserInput || ''))) return base;
  const state = readDeliveryState(identity.conversationId, ctx);
  const skip = new Set([...state.behaviorReminded, ...state.residentIds]);
  const hits = loadDeliverableEntries(scope, ctx)
    .filter((e) => e.tier === 'T2' && e.behaviors.includes('answer_before_act') && !skip.has(String(e.id)));
  if (hits.length === 0) return base;
  if (transcriptAnsweredSinceLastUser(payload, ctx)) return base;
  const { maxChars } = reminderSettings(ctx);
  const picked = hits.slice(0, 2);
  const reason = buildBehaviorDenyReason(picked.map((e) => renderFullReminder(e, { kind: 'behavior', value: 'answer_before_act' }, maxChars)));
  const saved = patchDeliveryState(identity.conversationId, ctx, (s) => {
    s.behaviorReminded = addIds(s.behaviorReminded, picked.map((e) => e.id));
  });
  // 记不住「已拦过」时放行：拦截理由写着「回答后再调用即可」，记不住就会每次都拦
  if (!saved) return base;
  recordDelivery({
    channel: 'context_reminder',
    ids: picked.map((e) => e.id),
    conversationId: identity.conversationId,
    parentConversationId: identity.isSubsession ? identity.rootConversationId : '',
    isSubsession: identity.isSubsession,
    workspaceHash: scope.wsHash,
    extra: { mode: 'block', trigger: { kind: 'behavior', value: 'answer_before_act' } }
  }, ctx);
  return { decision: 'deny', reason };
}

function evaluateCommandReminder(payload, ctx, base, identity, scope, { silent = false } = {}) {
  const args = toolArgsOf(payload);
  const command = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
  if (!command.trim()) return base;
  const state = readDeliveryState(identity.conversationId, ctx);
  const skip = new Set([...state.reminded, ...state.residentIds]);
  const matched = [];
  for (const entry of loadDeliverableEntries(scope, ctx)) {
    if (entry.tier !== 'T2' || entry.commands.length === 0 || alreadyReminded(state, entry, skip)) continue;
    const pattern = entry.commands.find((p) => matchCommandPattern(p, command) && safeTrigger(entry, p));
    if (pattern) matched.push({ entry, pattern });
  }
  if (matched.length > 0) {
    const { maxChars, maxPerTurn } = reminderSettings(ctx);
    const blocking = silent ? [] : matched.filter((m) => BLOCKING_TYPES.has(m.entry.memoryType)).slice(0, maxPerTurn);
    const nonBlocking = matched.filter((m) => !blocking.includes(m)).slice(0, maxPerTurn);
    const render = (m) => renderFullReminder(m.entry, { kind: 'command', value: m.pattern }, maxChars);
    const delivered = [...blocking, ...nonBlocking];
    const saved = patchDeliveryState(identity.conversationId, ctx, (s) => {
      markReminded(s, delivered.map(m => m.entry));
      for (const m of nonBlocking) {
        s.pending.push({
          text: render(m), ids: [m.entry.id], indexKey: scope.indexKey, trigger: { kind: 'command', value: m.pattern },
          ...(m.entry.sourceType === 'external' ? { external: true, externalVersion: externalReminderVersion(m.entry) } : {})
        });
      }
      s.pending = s.pending.slice(-MAX_PENDING_REMINDERS);
    });
    // 会话状态写不进去：首次拦截记不住，降级为直接放行（拦截理由承诺「重发即放行」），也不再查行为条件
    if (!saved) return base;
    if (blocking.length > 0) {
      for (const m of blocking) {
        recordDelivery({
          channel: 'context_reminder',
          ids: [m.entry.id],
          conversationId: identity.conversationId,
          parentConversationId: identity.isSubsession ? identity.rootConversationId : '',
          isSubsession: identity.isSubsession,
          workspaceHash: scope.wsHash,
          extra: { mode: 'block', trigger: { kind: 'command', value: m.pattern } }
        }, ctx);
      }
      return { decision: 'deny', reason: buildCommandDenyReason(blocking.map(render)) };
    }
  }
  if (!silent && isLikelyMutatingCommand(command)) {
    return evaluateBehaviorReminder(payload, ctx, base, identity, scope);
  }
  return base;
}

// 项目尚未建立索引、重建失败或旧索引没有 T3 时，全局守卫仍取自全局索引。
function guardEntries(scope, ctx) {
  const read = key => {
    const index = readCachedIndex(key, ctx);
    return index?.workspaceHash === key ? index.entries.filter(e => e.tier === 'T3') : [];
  };
  const entries = read(scope.indexKey);
  if (!scope.hasWorkspace) return entries;
  return [...read(GLOBAL_MEMORY_INDEX_KEY).filter(e => e.scope === 'global'), ...entries];
}

/**
 * PreToolUse 送达（在额度守卫等门禁之后执行；已被拒绝或要求确认的调用原样返回）：
 * - swarm(add)：改写 brief 附派工补注（合并已有的 overwrite）
 * - invoke_subagent：记下任务文本，供子代理首轮补注精简版
 * - run_command：命令提醒（lesson / feedback / user 首次拦截，其余记为下一次调用前的非阻断提醒），改动类命令再查行为条件
 * - 编辑工具：行为条件「先回答再动手」
 * 静默与 #skip-memory 只作用于普通提醒。T3 在其他门禁放行后执行，只接受专用的单次授权。
 */
export function applyMemoryDeliveryPreToolUse(payload, ctx, base = {}, { silent = false, getHierarchy = null } = {}) {
  try {
    const decision = String(base?.decision || '');
    if (decision === 'deny' || decision === 'ask' || decision === 'force_ask') return base;
    if (!isDeliveryEnabled(ctx)) return base;
    const identity = resolveSessionIdentity(payload, getHierarchy);
    if (!identity.conversationId) return base;
    const tool = String(payload?.toolCall?.name || '').trim().toLowerCase();
    const skip = hasEscapeHatch(String(payload?.lastUserInput || ''), '#skip-memory');
    if (skip && tool !== 'run_command') return base;
    const args = toolArgsOf(payload);
    const scope = resolveDeliveryScope(payload, ctx);
    if (tool === 'swarm' && String(args.action || '').trim().toLowerCase() === 'add') {
      return handleSwarmAddDelivery(payload, ctx, base, identity, scope);
    }
    if (tool === 'invoke_subagent') {
      handleInvokeSubagentDelivery(payload, ctx, identity, scope);
      return base;
    }
    if (tool === 'run_command') {
      // T2 与 T3 同时命中时合在一次拦截中；普通提醒仍在阻断时不能消耗 T3 的单次授权。
      const reminder = skip ? base : evaluateCommandReminder(payload, ctx, base, identity, scope, { silent });
      return applyCommandGuards(payload, ctx, reminder, identity, scope, () => guardEntries(scope, ctx));
    }
    if (EDIT_TOOLS.has(tool) && !silent) {
      return evaluateBehaviorReminder(payload, ctx, base, identity, scope);
    }
    return base;
  } catch {
    return base;
  }
}
