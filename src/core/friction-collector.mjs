/**
 * 天工（TianGong）确定性摩擦采集器（Sidecar 后台周期执行）
 * - 增量扫描近 24h 活跃、最多 20 个 Antigravity 会话的 transcript.jsonl 尾部（不整文件读取超大文件）
 * - 从事件日志、验证蓝图和收尾提取降级记录，门禁拦截、逃生口沿用既有分类
 * - 同步消化 pending-signals.jsonl 归并后的 memory_hit（回写 hit_count / last_hit_ms）与 user_correction（#memory-stale）
 * - 兜底补记（§5.2）：识别用户消息里的显式记忆意图与纠正，本轮未确认成功写入时生成待审提案（附脱敏原话与本轮写入的文件）
 * - 全链路 Fail-Open、零第三方依赖、UTF-8 无 BOM、遇 CLI 独占锁自动跳过
 */

import { readVerificationScope } from './verification-scope.mjs';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry
} from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  getSwarmChildren,
  readConversationSummaries,
  readConversationSteps
} from './antigravity-db.mjs';
import { prepareDeliveryRecovery, finishDeliveryRecovery } from './delivery-recovery.mjs';
import { classifyToolResult, commandExitCode, pendingToolBatch, resultHeader, toolCallKey } from './tool-result.mjs';
export { pendingToolBatch } from './tool-result.mjs';
import { decodeFields, nestedFields, stringField } from './protobuf.mjs';
import { DISPATCH_BRIEF_HEADER, DISPATCH_BRIEF_MARKER } from './memory-delivery-format.mjs';
import { SUBSESSION_MAX_LINES } from './evolution-contract.mjs';
import {
  ERROR_SIGNAL_RE,
  classifyErrorCategory,
  computeErrorFingerprint,
  extractErrorFocusText,
  normalizeErrorText
} from './error-fingerprint.mjs';
import { getEventsPath } from './events.mjs';
import { BLUEPRINT_DEGRADE_RULE, blueprintDegradeEvent } from './blueprint-degrade.mjs';
import { classifyDegradeReason, classifyDegradeText } from './evolution-feedback.mjs';
import { failedTestFile } from './evolution-test-failure.mjs';
import { correctedMemoryIds, readScanMemories, signalMemoryRelation, triggersAt } from './evolution-attribution.mjs';
import { readPlanJson } from './plan-file.mjs';
import { REPO_REL } from './repo-tiangong.mjs';
import {
  backfillDispatchBriefConversations,
  backfillMemoryGetConversations,
  backfillSignalWorkspaces,
  checkExclusiveLockSkip,
  consumeMemoryFeedbackSignals,
  createInboxProposal,
  insertFrictionSignals,
  listConversationsMissingWorkspace,
  listInboxProposals,
  listRecordedWorkspaceMetas,
  mergePendingSignalsFile,
  openEvolutionDb,
  withEvolutionWriteTransaction
} from './evolution-store.mjs';
import { readEvolveProjectId } from './evolve-workspace.mjs';
import {
  computeSignalUid,
  resolvePluginDataDir,
  safeSignalIdentifier
} from './friction-log.mjs';
import {
  extractCommandProgram,
  isSafeConversationId,
  unwrapJsonString
} from './insights-contract.mjs';
import { workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';
import {
  buildCorrectionProposal,
  buildIntentProposal,
  cleanUserInputText,
  detectCorrections,
  detectMemoryIntent,
  intentTurnKey,
  isMemoryWriteToolName,
  isTiangongServer,
  memoryWriteReceipt,
  quoteForEvidence
} from './memory-intent.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { loadSettings } from './settings.mjs';
import { assertManagedFile, isManagedHomePath, resolveTiangongHomeForData } from './tiangong-home.mjs';

export const DEFAULT_MAX_SESSIONS = 20;
export const DEFAULT_WINDOW_MS = 24 * 3600 * 1000;
export const DEFAULT_REPEAT_EDIT_THRESHOLD = 4;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
// 首次扫描只取尾页。已有游标时逐页追赶，超过本轮预算的完整行留给下一轮。
const MAX_INCREMENTAL_PAGES = 4;
const MAX_TRANSCRIPT_LINE_BYTES = MAX_TRANSCRIPT_TAIL_BYTES * MAX_INCREMENTAL_PAGES;
const MAX_EVENTS_CHUNK_BYTES = 512 * 1024;
const MAX_STORED_SESSIONS = 200;
const SESSION_STATE_TTL_MS = 7 * 24 * 3600 * 1000;
const COLLECTOR_STATE_VERSION = 4;
const OUTSIDE_PROJECT_ID = 'outside-of-project';
const STOP_DEGRADE_RULES = new Set(['stop_require_live_verification', 'stop_require_daily_review', 'stop_require_review_loop']);
const MAX_PARENT_HOPS = 8;
// 摘要与 sender 可指向不同的父会话，同时约束深度和单次判定的总访问量。
const MAX_VERDICT_NODES = 16;
const FAILED_CMD_TTL_MS = 2 * 3600 * 1000;
const MAX_PENDING_TOOL_DETAILS = 32;
const MAX_RECENT_FAILED_CMDS = 16;
const MAX_EDIT_TRACKED_FILES = 120;
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
const BACKFILL_SCAN_BYTES = 2 * 1024 * 1024;
const BACKFILL_BATCH = 20;
const BACKFILL_LIST_LIMIT = 200;
const BACKFILL_RETRY_MS = 6 * 3600 * 1000;
const BACKFILL_TRIED_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BACKFILL_TRIED = 200;
const GIT_ROOT_MAX_DEPTH = 12;
const INTENT_FINALIZE_IDLE_MS = 10 * 60 * 1000;
const MAX_INTENT_WRITES = 12;
const MAX_CONTEXT_SUMMARY_CHARS = 300;
// 「是不是提炼会话」判不了时的复查上限：本轮不扫描、不推进游标、不缓存结论，下一轮再查；
// 连续同因判不了达到次数且距第一次达到时长后补采到独立待判区，继续复查，未确认不参与聚类和提案：
// - summary_gap：会话摘要里查不到这个会话或会话库读不到（W0 实测子代理首轮时会话库里还没有它的记录；会话库被 AG 写锁占住）。
//   最多等约半小时（Sidecar 每 5 分钟采集一次，约 6 轮）
// - project_empty：摘要行在、所属项目为空、又看不出工作区（「天工演进」项目里的会话工作区就是天工目录）。
// - workspace_gap：未决会话的普通项目已知，工作区仍缺失；与 project_empty 一样复查一次（至少隔 1 分钟）后转入待判区
// - config_unreadable：「天工演进」项目编号读不到（config.json 读不出），不设上限，修好配置之前一直等
export const EVOLVE_PENDING_LIMITS = Object.freeze({
  summary_gap: Object.freeze({ checks: 6, ms: 30 * 60 * 1000 }),
  project_empty: Object.freeze({ checks: 2, ms: 60 * 1000 }),
  workspace_gap: Object.freeze({ checks: 2, ms: 60 * 1000 })
});
// 暂存队列按 uid 保序去重，超过上限的部分与超时补采一样进入独立待判区。
const MAX_DEFERRED_EVENT_SIGNALS = 200;
const PENDING_REVIEW_BATCH = 500;

const COMMAND_TOOLS = new Set([
  'run_command',
  'execute_command',
  'bash',
  'pwsh',
  'shell'
]);
const BATCH_CHECK_TOOLS = new Set([
  'fast_run_checks',
  'mcp_agy-fast_fast_run_checks',
  'mcp__agy-fast__fast_run_checks'
]);
const DIRECT_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
  'apply_patch'
]);
const BATCH_EDIT_TOOLS = new Set([
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const ESCAPE_TAG_RE = /(?:^|[^a-z0-9_-])(#(?:skip-[a-z0-9-]+|force|allow-danger|allow-3p|continue|memory-stale))(?![a-z0-9_-])/i;

const ANSI_STRIP_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
const COMMAND_SUBRUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx']);

/**
 * 获取摩擦采集器增量水位状态文件路径：${PLUGIN_DATA}/friction-collector-state.json
 */
export function getFrictionCollectorStatePath(dataDir) {
  return join(resolvePluginDataDir(dataDir), 'friction-collector-state.json');
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function parseEntryTimestampMs(entry, fallbackTs) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.trunc(entry.ts);
  }
  const rawDate = entry?.created_at || entry?.timestamp;
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return fallbackTs;
}

/** 精确定位对话。包含未裁剪原文和时间，避免同毫秒、相同前缀的两条记录错位。 */
export function transcriptEntryHash(entry) {
  return createHash('sha256').update(JSON.stringify([
    entry?.type, entry?.ts, entry?.created_at, entry?.timestamp, entry?.step_index, entry?.id, entry?.source, entry?.content
  ])).digest('hex');
}

function degradationSignal({ ts, workspaceHash, conversationId, category, source, quote, contextSummary = '', entryHash, eventId, reasonCode, eventTarget }) {
  const fingerprint = createHash('sha256').update('degrade_event|' + category).digest('hex').slice(0, 16);
  const uid = eventId
    ? createHash('sha256').update(eventId + '|degrade_event').digest('hex').slice(0, 24)
    : computeSignalUid({ ts, conversationId, signalType: 'degrade_event', target: entryHash || reasonCode, fingerprint });
  return {
    uid, ts, workspaceHash, conversationId, signalType: 'degrade_event', target: category, fingerprint,
    payload: {
      source, category, quote: quoteForEvidence(quote), contextSummary,
      ...(entryHash ? { entryHash } : { reasonCode, eventId, eventTarget })
    }
  };
}

function parseToolArgs(raw) {
  const unwrapped = unwrapJsonString(raw);
  if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return {};
  const out = {};
  for (const [k, v] of Object.entries(unwrapped)) {
    out[k] = unwrapJsonString(v);
  }
  return out;
}

function unwrapText(val) {
  const unwrapped = unwrapJsonString(val);
  return typeof unwrapped === 'string' ? unwrapped.trim() : '';
}

function unwrapArray(val) {
  const unwrapped = unwrapJsonString(val);
  return Array.isArray(unwrapped) ? unwrapped : [];
}

function unwrapBool(val) {
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'boolean') return unwrapped;
  if (typeof unwrapped === 'string') return unwrapped.trim().toLowerCase() === 'true';
  return false;
}

function resolveFilePathWithCwd(rawPath, cwd) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/')) {
    return cleaned;
  }
  const base = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!base) return cleaned;
  return `${base}/${cleaned.replace(/^\.\//, '')}`;
}

export function canonicalEditFileKey(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return '';
  return (/^[A-Za-z]:\//.test(norm) || process.platform === 'win32') ? norm.toLowerCase() : norm;
}

// 只在内存中规范化原路径。旧版字典键已转小写，不能靠凭据模式还原识别，统一升级成同一摘要。
function editDigest(path) {
  const key = canonicalEditFileKey(path);
  return key ? 'sha256:' + createHash('sha256').update(key).digest('hex') : '';
}

function storedEditDigest(key) {
  return /^sha256:[a-f0-9]{64}$/.test(key) ? key : editDigest(key);
}

/**
 * 判断路径是否属于代理自身的会话产物或临时目录（不计入项目反复编辑摩擦）
 */
export function isAgentScratchPath(rawPath) {
  const p = String(rawPath || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!p) return false;
  return p.includes('/.gemini/antigravity/brain/') ||
    p.includes('/.system_generated/') ||
    p.includes('/appdata/local/temp/') ||
    p.startsWith('/tmp/');
}

function extractPathsFromTruncatedEdits(rawEdits, cwd) {
  if (typeof rawEdits !== 'string' || !rawEdits) return [];
  const out = [];
  const re = /"path"\s*:\s*"((?:\\.|[^"\\])+)"/g;
  let m;
  while ((m = re.exec(rawEdits)) !== null) {
    try {
      const p = JSON.parse(`"${m[1]}"`);
      if (p) out.push(resolveFilePathWithCwd(p, cwd));
    } catch {
      // 忽略异常转义片段
    }
  }
  return out;
}

function extractAppliedEditPathsFromGeneric(content) {
  if (typeof content !== 'string' || !content.includes('Applied edits to ')) return [];
  const out = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^-\s+([^:\r\n]+?):\s+(?:updated|created|overwritten)\b/i.exec(line.trim());
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

const MEMORY_GET_TOOL_RE = /^(?:(?:mcp[_.-]{1,2})?tiangong(?:[_.-]{1,2}tiangong)?[_.-]{1,2})?memory_get$/i;

function parseMemoryGetIds(args) {
  const raw = unwrapJsonString(args?.ids ?? args?.Ids);
  const list = Array.isArray(raw) ? raw : (args?.id !== undefined ? [args.id] : []);
  if (list.length > 10) return [];
  const out = [];
  for (const item of list) {
    const n = Number(unwrapJsonString(item));
    if (!Number.isSafeInteger(n) || n <= 0) return [];
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

// 核对上次水位末尾，区分正常追加与末条回执被同长或更长的记录替换。
function readCheckpoint(file, offset) {
  if (!(offset > 0)) return '';
  let fd;
  try {
    fd = openSync(file, 'r');
    const bytes = Buffer.alloc(Math.min(offset, 4096));
    if (readSync(fd, bytes, 0, bytes.length, offset - bytes.length) !== bytes.length) return '';
    return createHash('sha256').update(bytes).digest('hex');
  } catch { return ''; } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* 只读 */ }
  }
}

// 仅在增量页含全文调用时按索引点读。原始载荷、调用标识和记忆正文都不写入状态。
export function readEvidenceFor(appDataDir, conversationId, path) {
  const root = getAntigravityRoot(appDataDir);
  let full, lastIndex, lastStep;
  return {
    step(index) {
      if (!Number.isSafeInteger(index) || index < 0) return null;
      if (index === lastIndex) return lastStep;
      if (!isManagedHomePath(root, join(root, 'conversations', `${conversationId}.db`))) return null;
      lastIndex = index;
      [lastStep] = readConversationSteps(conversationId, { appDataDir, afterIdx: index - 1, throughIdx: index,
        includePayload: true, includeMetadata: true, maxPayloadBytes: MAX_TRANSCRIPT_LINE_BYTES });
      return lastStep;
    },
    complete(entry) {
      if (!Number.isSafeInteger(entry.step_index)) return null;
      if (!full) {
        const file = join(dirname(path), 'transcript_full.jsonl');
        if (!isManagedHomePath(root, file)) return null;
        full = new Map();
        for (const item of readTranscriptIncrementalChunk(file, 0, MAX_TRANSCRIPT_LINE_BYTES).entries) {
          full.set(item.step_index, full.has(item.step_index) ? null : item);
        }
      }
      const item = full.get(entry.step_index);
      return item?.type === 'GENERIC' && item.created_at === entry.created_at &&
        item.status === entry.status && !item.truncated_fields?.includes?.('content') &&
        toolCallKey(item.tool_call_id ?? item.toolCallId) === toolCallKey(entry.tool_call_id ?? entry.toolCallId) ? item : null;
    }
  };
}

// 旧回执按请求时刻定位原始槽位。只读本页涉及的会话，不重放其它工具或重新产生摩擦线索。
export function recoverReadReceipts(page, opts) {
  const groups = new Map(), recovered = [];
  for (const row of page.calls || []) {
    const cid = row.conversation_id;
    if (!isSafeConversationId(cid) || safeSignalIdentifier(cid) !== cid) continue;
    if (!groups.has(cid)) groups.set(cid, new Map());
    const detail = JSON.parse(row.detail_json), calls = groups.get(cid);
    if (!calls.has(detail.receiptUid)) calls.set(detail.receiptUid, []);
    calls.get(detail.receiptUid).push(row);
  }
  if (!groups.size) return recovered;
  const cids = [...groups.keys()];
  const scopes = createWorkspaceContext(cids, opts.appDataDir);
  const verdicts = readConversationEvolveVerdicts(cids, opts);
  for (const [cid, expected] of groups) {
    const scope = scopes.scopeFor(cid);
    if (scope.pending || verdicts.get(cid) !== false) continue;
    const file = transcriptPathFor(scopes.brainDir, cid);
    if (!isManagedHomePath(dirname(scopes.brainDir), file)) continue;
    const times = new Set([...expected.values()].map(rows => JSON.parse(rows[0].detail_json).requestedMs));
    const entries = readTranscriptIncrementalChunk(file, 0, MAX_TRANSCRIPT_LINE_BYTES * 2).entries;
    const evidence = readEvidenceFor(opts.appDataDir, cid, file), found = new Map();
    for (const [i, entry] of entries.entries()) {
      if (entry.type !== 'PLANNER_RESPONSE' || !times.has(parseEntryTimestampMs(entry, 0))) continue;
      const calls = extractToolCallsFromEntry(entry);
      if (!calls.some(c => c.memoryGetIds?.length)) continue;
      const batch = pendingToolBatch(calls.map((c, index) => c.memoryGetIds?.length ? readRequest(c, entry, index, evidence) : c));
      for (let k = i + 1; k < entries.length && batch.remaining.size; k++) {
        const reply = entries[k];
        if (reply.type !== 'GENERIC') break;
        const raw = readResultStep(evidence.step(reply.step_index));
        if (!raw) continue;
        const call = batch.take(reply, toolCallKey(reply.tool_call_id ?? reply.toolCallId) || raw.callKey);
        if (call?.kind !== 'memory_get') continue;
        const sig = memoryGetReceipt(call, reply, cid, scope.workspaceHash, raw, evidence);
        if (!sig || sig.rejected || sig.receiptSource !== 'steps.completed' || sig.receiptTs > opts.now) continue;
        const rows = expected.get(sig.legacyUid);
        if (!rows || rows.length !== sig.ids.length || rows.some(r => !sig.ids.includes(r.memory_id) ||
            r.workspace_hash !== scope.workspaceHash || r.ts !== parseEntryTimestampMs(reply, 0))) continue;
        found.set(sig.legacyUid, found.has(sig.legacyUid) ? null : { ...sig,
          priorReceipts: rows.map(r => [r.id, r.memory_id, r.detail_json]) });
      }
    }
    for (const sig of found.values()) if (sig) recovered.push(sig);
  }
  return recovered;
}

function decodeReadCall(bytes) {
  const fields = decodeFields(bytes);
  if (![1, 2, 3].every(k => fields.get(k)?.length === 1)) return null;
  const callKey = toolCallKey(stringField(fields, 1));
  if (!callKey || !MEMORY_GET_TOOL_RE.test(stringField(fields, 2))) return null;
  return { callKey, ids: parseMemoryGetIds(parseToolArgs(stringField(fields, 3))) };
}

export function sameClock(raw, ms) {
  if (!raw) return true;
  const timestamp = Date.parse(raw);
  return /T\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(raw)
    ? Math.floor(ms / 1000) * 1000 === timestamp : Math.floor(ms) === timestamp;
}

function readRequest(call, entry, index, evidence) {
  const step = evidence?.step(entry.step_index);
  const ts = parseEntryTimestampMs(entry, 0);
  const request = { kind: 'memory_get', ts, ids: call.memoryGetIds, index, callKey: call.callKey,
    requestStep: entry.step_index, transcriptTs: ts, explicitKey: call.callKey };
  if (entry.status && !['DONE', 'COMPLETED', 'SUCCESS'].includes(entry.status)) request.invalid = true;
  if (!step) return request;
  try {
    const messages = nestedFields(decodeFields(step.stepPayload), 20).get(7) || [];
    const raw = decodeReadCall(messages[index]);
    const created = step.timings.createdMs;
    if (step.stepType !== '15' || step.status !== '3' || step.hasError || !raw || !created ||
        !sameClock(entry.created_at, created) || (call.callKey && call.callKey !== raw.callKey) ||
        String(raw.ids) !== String(request.ids) || messages.length !== entry.tool_calls.length ||
        messages.filter(m => toolCallKey(stringField(decodeFields(m), 1)) === raw.callKey).length !== 1) {
      return { ...request, invalid: true };
    }
    return { ...request, callKey: raw.callKey, ts: Math.floor(created), raw: true };
  } catch { return { ...request, invalid: true }; }
}

// AG 请求载荷 20/7 与工具步骤 metadata[4] 按调用号配对。字段 7 是工具结束，
// 字段 8 才是宿主完成；MCP 可能在两者之间取时写账。
function readResultStep(step) {
  if (!step) return null;
  try {
    const calls = decodeFields(step.metadata).get(4) || [];
    const call = calls.length === 1 && decodeReadCall(calls[0]);
    if (!call) return null;
    const { createdMs, completedMs } = step.timings;
    const result = nestedFields(decodeFields(step.stepPayload), 140);
    const body = (result.get(2) || []).map(part => stringField(decodeFields(part), 1)).join('').trim();
    return { ...call, body, start: Math.floor(createdMs), end: Math.floor(completedMs),
      valid: step.stepType === '132' && step.status === '3' && !step.hasError && createdMs > 0 && completedMs >= createdMs };
  } catch { return null; }
}

function returnedIds(call, entry, body) {
  const structured = entry.structuredContent ?? entry.structured_content;
  let ids;
  if (structured) {
    if (structured.ok !== true || !Array.isArray(structured.items)) return [];
    ids = structured.items.map(item => item?.id);
    if (ids.some(id => structured.missing?.includes?.(id))) return [];
    if (body && /^(?:未找到|未读取|没有找到|not found|permission denied|access denied)/i.test(body)) return [];
  } else {
    if (!/^#\d+ \[[a-z_]+\] \S/.test(body)) return [];
    ids = [...body.matchAll(/(?:^|\r?\n\r?\n)#(\d+) \[[a-z_]+\] \S/g)].map(m => Number(m[1]));
    const missing = /(?:^|\r?\n\r?\n)未找到：([#\d、]+)$/.exec(body);
    if (missing) {
      const excluded = missing[1].split('、').map(ref => Number(ref.slice(1)));
      ids = ids.filter(id => !excluded.includes(id));
    }
  }
  if (new Set(ids).size !== ids.length || ids.some(id => !call.ids.includes(id))) return [];
  return ids;
}

function memoryGetReceipt(call, entry, conversationId, workspaceHash, raw, evidence) {
  if (!call.ts || !Array.isArray(call.ids)) return null;
  const at = parseEntryTimestampMs(entry, 0);
  const sig = { signalType: 'memory_get_call', ts: call.ts, conversationId, workspaceHash, ids: call.ids };
  // 回执被重写时用请求身份找到原件，不因完成时间或返回编号变化而认领第二次。
  const transcriptTs = call.transcriptTs || call.ts;
  const identity = call.explicitKey || [call.requestStep, call.index, ...call.ids].join(',');
  sig.requestRef = computeSignalUid({ ...sig, ts: transcriptTs, target: identity });
  sig.uid = call.callKey ? computeSignalUid({ ...sig, ts: 0, target: call.callKey }) : sig.requestRef;
  const legacyUid = ids => computeSignalUid({ ...sig, ts: transcriptTs, target: [at, call.explicitKey || call.index, ...ids].join(',') });
  sig.legacyUid = legacyUid(call.ids);
  const reject = reason => ({ ...sig, receiptTs: Math.max(call.ts, at), rejected: reason });
  const state = classifyToolResult(entry);
  if (state === 'started' || state === 'request') return null;
  if (state === 'failed' || state === 'cancelled') return reject(state);
  if (call.invalid || !at || at < (call.transcriptTs || call.ts)) return reject('request');
  const truncated = entry.truncated_fields?.includes?.('content');
  if (truncated && entry.status && !['DONE', 'COMPLETED', 'SUCCESS'].includes(entry.status)) return reject('incomplete');
  const complete = truncated ? evidence?.complete(entry) : entry;
  if (complete && classifyToolResult(complete) !== 'completed') return reject('incomplete');
  const { created, completed, body } = resultHeader((complete || entry).content);
  let text = body;
  if (call.raw || raw) {
    if (!call.raw || !raw?.valid || !raw.body || raw.callKey !== call.callKey || String(raw.ids) !== String(call.ids) ||
        call.requestStep >= entry.step_index || raw.start < call.ts || !sameClock(entry.created_at, raw.start) ||
        !sameClock(created, raw.start) || !sameClock(completed, raw.end) || (complete && raw.body !== body)) return reject('conflict');
    text = raw.body;
    sig.toolStartedMs = raw.start;
    sig.receiptTs = raw.end;
    sig.receiptSource = 'steps.completed';
  } else {
    if (!complete) return reject('incomplete');
    // 旧数值转录的 ts 本身是回执时刻，不依赖可选的展示头。
    const numeric = Number.isFinite(entry.ts);
    const start = created == null || numeric ? call.ts : Date.parse(created);
    const end = completed == null || numeric ? at : Date.parse(completed);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < Math.max(at, start, call.ts)) return reject('clock');
    sig.toolStartedMs = Math.max(start, call.ts);
    sig.receiptTs = end;
    sig.receiptSource = completed == null || numeric ? 'transcript' : 'transcript.completed';
  }
  const numbered = !(call.ids.length === 1 && /^(?:成功|success)$/i.test(text) &&
    !complete?.structuredContent && !complete?.structured_content);
  const ids = numbered ? returnedIds(call, complete || entry, text) : call.ids;
  if (!ids.length) return reject('result');
  return { ...sig, ids, numbered, legacyUid: legacyUid(ids) };
}

/**
 * 从单条 PLANNER_RESPONSE 中提取有序工具调用意图（命令与文件编辑；memory_get 附带记忆编号供送达记账回填会话）
 */
export function extractToolCallsFromEntry(entry, { traceWrites = false, traceReads = false } = {}) {
  if (!entry || typeof entry !== 'object') return [];
  if (String(entry.type || '').toUpperCase() !== 'PLANNER_RESPONSE') return [];
  if (!Array.isArray(entry.tool_calls)) return [];

  const calls = [];
  for (const tc of entry.tool_calls) {
    const rawName = String(tc?.name || '').trim();
    // 有调用编号时按编号配对，只保存不可逆摘要。入参仅在回放的内存中使用。
    const callKey = toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId);
    const addCall = (call) => {
      if (callKey) call.callKey = callKey;
      calls.push(call);
    };
    if (!rawName) {
      // 缺名的调用也要保留原始顺序，不能把它的回执当成后面一次保存的结果。
      addCall({ kind: 'other', toolName: '', command: '', program: '', cwd: '', editPaths: [] });
      continue;
    }
    const memoryWrite = (toolName, params) => {
      const id = Number(params.id);
      addCall({
        kind: 'memory_save', toolName, command: '', program: '', cwd, editPaths: [],
        ...(/memory_update$/i.test(toolName) && Number.isSafeInteger(id) && id > 0 ? { updateId: id } : {}),
        ...(traceWrites ? { args: params } : {})
      });
    };
    const lower = rawName.toLowerCase();
    const args = parseToolArgs(tc.args ?? tc.arguments ?? tc.input);
    const cwd = unwrapText(args.cwd ?? args.Cwd);

    if (COMMAND_TOOLS.has(lower)) {
      const cmd = unwrapText(
        args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? args.cmd ?? args.script
      );
      addCall({
        kind: cmd ? 'command' : 'other',
        toolName: rawName,
        command: cmd,
        program: cmd ? extractCommandProgram(cmd) : '',
        cwd,
        editPaths: []
      });
      continue;
    }

    if (BATCH_CHECK_TOOLS.has(lower)) {
      const cmds = [];
      for (const item of unwrapArray(args.commands)) {
        const c = typeof item === 'string'
          ? item.trim()
          : unwrapText(item?.command ?? item?.CommandLine ?? item?.cmd);
        if (c) cmds.push(c);
      }
      const joined = cmds.join(' && ');
      addCall({
        kind: joined ? 'command' : 'other',
        toolName: rawName,
        command: joined,
        program: cmds[0] ? extractCommandProgram(cmds[0]) : '',
        cwd,
        editPaths: []
      });
      continue;
    }

    if (traceReads && lower === 'read_file') {
      const raw = unwrapText(args.AbsolutePath ?? args.TargetFile ?? args.path ?? args.file_path ?? args.Path);
      const readPath = raw ? resolveFilePathWithCwd(raw, cwd).replace(/\\/g, '/') : '';
      addCall({ kind: 'read', toolName: rawName, command: '', program: '', cwd, editPaths: [], readPath });
      continue;
    }

    if (DIRECT_EDIT_TOOLS.has(lower)) {
      const p = unwrapText(
        args.TargetFile ??
        args.Path ??
        args.path ??
        args.AbsolutePath ??
        args.absolute_path ??
        args.filePath ??
        args.file_path
      );
      const resolved = p ? resolveFilePathWithCwd(p, cwd) : '';
      addCall({
        kind: 'edit',
        toolName: rawName,
        command: '',
        program: '',
        cwd,
        editPaths: resolved ? [resolved] : []
      });
      continue;
    }

    if (BATCH_EDIT_TOOLS.has(lower)) {
      const editPaths = [];
      let truncatedBatchEdit = false;
      if (!unwrapBool(args.dryRun)) {
        const editsArr = unwrapArray(args.edits);
        if (editsArr.length > 0) {
          for (const item of editsArr) {
            if (!item || typeof item !== 'object') continue;
            const p = unwrapText(item.path ?? item.Path ?? item.filePath);
            if (p) editPaths.push(resolveFilePathWithCwd(p, cwd));
          }
        } else if (typeof args.edits === 'string' && args.edits.trim()) {
          const parsedPaths = extractPathsFromTruncatedEdits(args.edits, cwd);
          if (parsedPaths.length > 0) {
            editPaths.push(...parsedPaths);
          } else {
            truncatedBatchEdit = true;
          }
        }
      }
      const verifyCmd = unwrapText(args.verify);
      addCall({
        kind: verifyCmd ? 'command' : 'edit',
        toolName: rawName,
        command: verifyCmd,
        program: verifyCmd ? extractCommandProgram(verifyCmd) : '',
        cwd,
        editPaths,
        truncatedBatchEdit
      });
      continue;
    }

    const server = tc.serverName ?? tc.server_name ?? tc.ServerName ?? tc.server;
    if (isMemoryWriteToolName(rawName) && (!server || isTiangongServer(server))) {
      memoryWrite(rawName, args);
      continue;
    }

    if (MEMORY_GET_TOOL_RE.test(rawName) && (!server || isTiangongServer(server))) {
      addCall({ kind: 'other', toolName: rawName, command: '', program: '', cwd, editPaths: [], memoryGetIds: parseMemoryGetIds(args) });
      continue;
    }

    if (lower === 'call_mcp_tool') {
      const innerTool = unwrapText(args.ToolName ?? args.toolName);
      const innerArgs = parseToolArgs(args.Arguments ?? args.arguments);
      if (isTiangongServer(args.ServerName ?? args.serverName ?? args.server_name) && isMemoryWriteToolName(innerTool)) {
        memoryWrite(innerTool, innerArgs);
        continue;
      }
      if (MEMORY_GET_TOOL_RE.test(innerTool) && isTiangongServer(args.ServerName ?? args.serverName ?? args.server_name)) {
        addCall({ kind: 'other', toolName: innerTool, command: '', program: '', cwd, editPaths: [], memoryGetIds: parseMemoryGetIds(innerArgs) });
        continue;
      }
      const innerCwd = unwrapText(innerArgs.cwd ?? innerArgs.Cwd) || cwd;
      if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
        const editPaths = [];
        if (!unwrapBool(innerArgs.dryRun)) {
          for (const item of unwrapArray(innerArgs.edits)) {
            const p = unwrapText(item?.path ?? item?.Path ?? item?.filePath);
            if (p) editPaths.push(resolveFilePathWithCwd(p, innerCwd));
          }
        }
        const verifyCmd = unwrapText(innerArgs.verify);
        addCall({
          kind: verifyCmd ? 'command' : 'edit',
          toolName: innerTool,
          command: verifyCmd,
          program: verifyCmd ? extractCommandProgram(verifyCmd) : '',
          cwd: innerCwd,
          editPaths
        });
        continue;
      }
      if (/^(?:fast_)?run_checks$/i.test(innerTool)) {
        const cmds = [];
        for (const item of unwrapArray(innerArgs.commands)) {
          const c = typeof item === 'string' ? item.trim() : unwrapText(item?.command ?? item?.CommandLine);
          if (c) cmds.push(c);
        }
        const joined = cmds.join(' && ');
        addCall({
          kind: joined ? 'command' : 'other',
          toolName: innerTool,
          command: joined,
          program: cmds[0] ? extractCommandProgram(cmds[0]) : '',
          cwd: innerCwd,
          editPaths: []
        });
        continue;
      }
    }

    addCall({
      kind: 'other',
      toolName: rawName,
      command: '',
      program: '',
      cwd,
      editPaths: []
    });
  }

  return calls;
}

// 跨扫描只保存最近 32 项的完整详情，更早的调用仍占一个回执位置。记忆读写只含工具名、摘要及编号，
// 必须保留判定所需信息。整批的输入已受 transcript 单次读取字节上限约束。
function compactPendingCalls(calls) {
  const cutoff = calls.length - MAX_PENDING_TOOL_DETAILS;
  return calls.map((item, i) => i < cutoff && item.kind !== 'memory_save' && item.kind !== 'memory_get'
    ? { kind: 'other', callKey: item.callKey }
    : item);
}

function stripLeadingCommandPrefix(rawCmd) {
  let text = String(rawCmd || '').trim();
  const cdPrefix = /^(?:cd\s+(?:\/d\s+)?(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*)+/i;
  text = text.replace(cdPrefix, '').trim();
  return text;
}

function extractTargetTokens(rawCmd) {
  const prog = extractCommandProgram(rawCmd);
  const cleaned = stripLeadingCommandPrefix(unwrapJsonString(rawCmd)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return { prog, tokens: [] };

  const parts = cleaned.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  const rawTokens = parts.map((p) => p.replace(/^['"]|['"]$/g, ''));

  // 跳过前缀环境变量赋值与程序名本身
  let startIdx = 0;
  while (startIdx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[startIdx])) {
    startIdx += 1;
  }
  if (startIdx < rawTokens.length) startIdx += 1;

  const nonFlags = [];
  for (let i = startIdx; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (!tok || tok === '--') {
      if (tok === '--') break;
      continue;
    }
    if (tok.startsWith('-')) {
      // 跳过典型带值选项的参数（如 -File foo.ps1 不跳过目标文件名，-Filter / -k 仅保留有意义的脚本路径）
      if (/^-(?:file|f)$/i.test(tok) && i + 1 < rawTokens.length) {
        nonFlags.push(rawTokens[i + 1].replace(/\\/g, '/').toLowerCase());
        i += 1;
      }
      continue;
    }
    nonFlags.push(tok.replace(/\\/g, '/').toLowerCase());
    if (nonFlags.length >= 2) break;
  }

  return { prog, tokens: nonFlags };
}

/**
 * 判断后续成功命令是否与先前失败命令属同一命令或同一目标（供 cmd_fail_then_fix 配对）
 */
export function isSameCommandTarget(failedCmd, successCmd) {
  const normA = String(failedCmd || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const normB = String(successCmd || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const parsedA = extractTargetTokens(failedCmd);
  const parsedB = extractTargetTokens(successCmd);
  if (!parsedA.prog || parsedA.prog !== parsedB.prog) return false;

  if (parsedA.tokens.length === 0) {
    return true;
  }
  if (parsedB.tokens.length === 0) {
    return false;
  }

  if (COMMAND_SUBRUNNERS.has(parsedA.prog) && (parsedA.tokens[0] === 'run' || parsedA.tokens[0] === 'exec')) {
    if (parsedB.tokens[0] === parsedA.tokens[0]) {
      return parsedA.tokens[1] ? parsedA.tokens[1] === parsedB.tokens[1] : true;
    }
    // 兼容 npm run test 与 npm test
    const scriptA = parsedA.tokens[1] || '';
    return Boolean(scriptA && parsedB.tokens[0] === scriptA);
  }
  if (COMMAND_SUBRUNNERS.has(parsedB.prog) && (parsedB.tokens[0] === 'run' || parsedB.tokens[0] === 'exec')) {
    const scriptB = parsedB.tokens[1] || '';
    return Boolean(scriptB && parsedA.tokens[0] === scriptB);
  }

  return parsedA.tokens[0] === parsedB.tokens[0];
}

/**
 * 解析 GENERIC 命令输出判定成功/失败/中性
 */
export function extractCommandOutcome(content, entry = {}) {
  const raw = typeof content === 'string' ? content : '';
  if (!raw.trim()) return { kind: 'neutral', exitCode: null, cleanText: '', multilineText: '' };

  const { body: withoutHeaders } = resultHeader(raw);
  const multilineText = withoutHeaders.replace(ANSI_STRIP_RE, '').trim();
  const cleanText = multilineText.replace(/\s+/g, ' ').trim();
  if (!cleanText) return { kind: 'neutral', exitCode: null, cleanText: '', multilineText: '' };

  const state = classifyToolResult({ ...entry, content: raw }, { command: true });
  if (state === 'cancelled' || state === 'request' || state === 'started') {
    return { kind: state === 'started' ? 'background' : 'neutral', exitCode: null, cleanText, multilineText };
  }
  const exitCode = commandExitCode(withoutHeaders);
  if (exitCode === null) {
    // 钩子拦截（已由 gate_intercept 记录）与错配到命令的其他工具输出（如 read_file 正文）均不是命令失败
    const category = classifyErrorCategory(multilineText);
    if (category === 'noise_hook_denied' || category === 'noise_misattributed_output') {
      return { kind: 'neutral', exitCode: null, cleanText, multilineText };
    }
  }

  if (state === 'completed') return { kind: 'success', exitCode: 0, cleanText, multilineText };
  if (exitCode === 0) return { kind: 'neutral', exitCode: null, cleanText, multilineText };

  if (ERROR_SIGNAL_RE.test(cleanText)) {
    return { kind: 'fail', exitCode, cleanText, multilineText };
  }

  // 无退出码或非零但无错误关键词（如 rg 无匹配），不推断失败，也不视作修复。
  return { kind: 'neutral', exitCode, cleanText, multilineText };
}

function createEmptySessionState(convId) {
  return {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '',
    pendingToolCalls: [],
    recentFailedCmds: [],
    editCounts: {},
    editHistory: {},
    failureCount: 0,
    emittedRepeats: [],
    evolveChecked: false,
    evolveExcluded: false,
    evolvePending: null,
    userTurns: 0,
    lastAssistantSummary: '',
    lastAssistantTs: 0,
    openIntent: null
  };
}

/**
 * 读入并规整单个会话的采集状态（旧版本写下的命令原文、报错摘要与上下文摘要在这里统一脱敏）
 */
/**
 * 暂存进采集状态的事件线索落盘前再深度脱敏一次（classifyEventRecord 已先脱敏再截断，这里兜住任何漏网字段）；
 * 识别出错时 redactCredentialsDeep 已把出错字段换成占位，不返回原文
 */
function redactCredentialsDeepSafe(sig) {
  try {
    const res = redactCredentialsDeep(sig);
    return res?.value && typeof res.value === 'object' ? res.value : {};
  } catch {
    return {};
  }
}

function sanitizeEvolvePending(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const firstMs = Number(raw.firstMs);
  const checks = Number(raw.checks);
  if (!Number.isFinite(firstMs) || firstMs <= 0) return null;
  return {
    firstMs: Math.trunc(firstMs),
    checks: Number.isFinite(checks) && checks > 0 ? Math.trunc(checks) : 1,
    reason: typeof raw.reason === 'string' ? redactCredentialText(raw.reason).slice(0, 32) : ''
  };
}

/**
 * 读入并规整单个会话的采集状态（旧版本写下的命令原文、报错摘要与上下文摘要在这里统一脱敏）
 */
export function sanitizeSessionState(raw, convId) {
  const base = createEmptySessionState(convId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.offset = Number.isFinite(Number(raw.offset)) && Number(raw.offset) >= 0 ? Math.trunc(Number(raw.offset)) : 0;
  base.discardLine = raw.discardLine === true;
  base.catchingUp = raw.catchingUp === true;
  if (/^[a-f0-9]{64}$/.test(raw.readCheckpoint)) base.readCheckpoint = raw.readCheckpoint;
  base.lastMtimeMs = Number.isFinite(Number(raw.lastMtimeMs)) && Number(raw.lastMtimeMs) >= 0 ? Math.trunc(Number(raw.lastMtimeMs)) : 0;
  base.lastSeenMs = Number.isFinite(Number(raw.lastSeenMs)) && Number(raw.lastSeenMs) >= 0 ? Math.trunc(Number(raw.lastSeenMs)) : 0;
  base.workspaceHash = typeof raw.workspaceHash === 'string' ? safeSignalIdentifier(raw.workspaceHash.trim()) : '';
  // 旧程序名已经过大小写归一，丢弃后由安全命令重新提取。其他异常字段及扩展字段也逐项清洗。
  const scrubCommandItem = (item) => {
    const safe = redactCredentialsDeep(item).value;
    if (safe && typeof safe === 'object' && 'program' in safe) safe.program = extractCommandProgram(safe.command || '');
    return safe;
  };
  base.pendingToolCalls = Array.isArray(raw.pendingToolCalls) ? compactPendingCalls(raw.pendingToolCalls).map(scrubCommandItem) : [];
  base.recentFailedCmds = Array.isArray(raw.recentFailedCmds) ? raw.recentFailedCmds.slice(-MAX_RECENT_FAILED_CMDS).map(scrubCommandItem) : [];
  if (raw.editCounts && typeof raw.editCounts === 'object' && !Array.isArray(raw.editCounts)) {
    for (const [k, v] of Object.entries(raw.editCounts).slice(0, MAX_EDIT_TRACKED_FILES)) {
      const cnt = Number(v);
      if (k && Number.isFinite(cnt) && cnt > 0) {
        base.editCounts[storedEditDigest(k)] = Math.trunc(cnt);
      }
    }
  }
  if (Array.isArray(raw.emittedRepeats)) {
    base.emittedRepeats = raw.emittedRepeats.map(storedEditDigest).filter(Boolean).slice(-MAX_EDIT_TRACKED_FILES);
  }
  base.failureCount = Number.isSafeInteger(raw.failureCount) && raw.failureCount > 0 ? raw.failureCount : 0;
  for (const key of Object.keys(base.editCounts)) {
    const item = raw.editHistory?.[key];
    if (!item || !Number.isSafeInteger(item.before) || item.before < 0 || item.before > base.failureCount) continue;
    base.editHistory[key] = {
      before: item.before,
      uid: typeof item.uid === 'string' && /^[a-f0-9]{24}$/.test(item.uid) ? item.uid : '',
      interleaved: item.interleaved === true
    };
  }
  base.evolveChecked = raw.evolveChecked === true;
  base.evolveExcluded = raw.evolveExcluded === true;
  base.evolvePending = sanitizeEvolvePending(raw.evolvePending);
  base.userTurns = Number.isFinite(Number(raw.userTurns)) && Number(raw.userTurns) > 0 ? Math.trunc(Number(raw.userTurns)) : 0;
  base.latestIntentTs = Number(raw.latestIntentTs || raw.openIntent?.ts) || 0;
  base.latestIntentTurn = Number.isSafeInteger(raw.latestIntentTurn) && raw.latestIntentTurn > 0 ? raw.latestIntentTurn : 1;
  base.lastAssistantSummary = typeof raw.lastAssistantSummary === 'string'
    ? redactCredentialText(raw.lastAssistantSummary).slice(0, MAX_CONTEXT_SUMMARY_CHARS)
    : '';
  base.lastAssistantTs = Number(raw.lastAssistantTs) || 0;
  base.openIntent = raw.openIntent && typeof raw.openIntent === 'object' && !Array.isArray(raw.openIntent)
    ? {
        ts: Number(raw.openIntent.ts) || 0,
        turn: Number.isSafeInteger(raw.openIntent.turn) && raw.openIntent.turn > 0 ? raw.openIntent.turn : 1,
        lastActivityTs: Number(raw.openIntent.lastActivityTs) || 0,
        entryHash: typeof raw.openIntent.entryHash === 'string' && /^[a-f0-9]{64}$/.test(raw.openIntent.entryHash)
          ? raw.openIntent.entryHash : '',
        receipts: Array.isArray(raw.openIntent.receipts)
          ? raw.openIntent.receipts.slice(0, MAX_INTENT_WRITES).map(redactCredentialsDeepSafe) : [],
        quote: redactCredentialText(String(raw.openIntent.quote || '')),
        intent: redactCredentialText(String(raw.openIntent.intent || '')),
        corrections: Array.isArray(raw.openIntent.corrections) ? raw.openIntent.corrections.slice(0, 9).map(redactCredentialText) : [],
        contextSummary: redactCredentialText(String(raw.openIntent.contextSummary || '')).slice(0, MAX_CONTEXT_SUMMARY_CHARS),
        writes: Array.isArray(raw.openIntent.writes) ? raw.openIntent.writes.slice(0, MAX_INTENT_WRITES).map(redactCredentialText) : [],
        memorySaveCalls: Number(raw.openIntent.memorySaveCalls) || 0,
        memorySaveOk: raw.openIntent.memorySaveOk === true,
        memorySaveFailed: raw.openIntent.memorySaveFailed === true
      }
    : null;
  return base;
}

function summarizeAssistantContent(safeText) {
  const compact = safeText.replace(/\s+/g, ' ').trim();
  // 只展开摘要要用的码点，不为超长输出创建等长数组。
  const chars = Array.from(compact.slice(0, 2 * MAX_CONTEXT_SUMMARY_CHARS + 1));
  return chars.length > MAX_CONTEXT_SUMMARY_CHARS ? `${chars.slice(0, MAX_CONTEXT_SUMMARY_CHARS).join('')}…` : compact;
}

/**
 * 收口一轮带记忆意图或纠正的用户消息：saved 仅表示本轮天工写入得到对应成功回执
 */
function finalizeOpenIntent(sessionState, signals, { conversationId, workspaceHash }) {
  const open = sessionState.openIntent;
  sessionState.openIntent = null;
  if (!open) return;
  const saved = open.memorySaveOk === true;
  const common = {
    quote: open.quote,
    saved,
    memorySaveCalls: open.memorySaveCalls,
    writes: open.writes,
    ...(open.receipts?.length ? { receipts: open.receipts } : {}),
    ...(open.entryHash ? { entryHash: open.entryHash } : {}),
    ...(open.contextSummary ? { contextSummary: open.contextSummary } : {})
  };
  if (open.intent) {
    const fp = createHash('sha256').update(`memory_intent|${conversationId}|${intentTurnKey(open.ts, open.turn)}`, 'utf8').digest('hex').slice(0, 16);
    signals.push({
      uid: computeSignalUid({ ts: open.ts, conversationId, signalType: 'memory_intent', target: open.intent, fingerprint: fp }),
      ts: open.ts,
      workspaceHash,
      conversationId,
      signalType: 'memory_intent',
      target: open.intent,
      fingerprint: fp,
      payload: { ...common, category: open.intent, trigger: open.intent, ...(open.turn > 1 ? { turn: open.turn } : {}) }
    });
  }
  for (const category of open.corrections) {
    const fp = createHash('sha256').update(`user_feedback|${category}`, 'utf8').digest('hex').slice(0, 16);
    // 同类纠正仍按类别聚合，只有线索去重键区分同刻的不同轮次，避免暂存时吞掉后续证据。
    const uidTarget = open.turn > 1 ? `${category}:${open.turn}` : category;
    signals.push({
      uid: computeSignalUid({ ts: open.ts, conversationId, signalType: 'user_feedback', target: uidTarget, fingerprint: fp }),
      ts: open.ts,
      workspaceHash,
      conversationId,
      signalType: 'user_feedback',
      target: category,
      fingerprint: fp,
      payload: { ...common, category, ...(open.turn > 1 ? { turn: open.turn } : {}) }
    });
  }
}

/**
 * 从有序 transcript 条目数组中提取命令、编辑、用户反馈、记忆意图与收尾降级信号
 * 纯函数风格更新 sessionState，供增量扫描与单元测试共用
 */
export function extractTranscriptFrictionSignals(
  entries,
  sessionState,
  {
    conversationId = '',
    workspaceHash = '',
    now = Date.now(),
    repeatThreshold = DEFAULT_REPEAT_EDIT_THRESHOLD,
    finalizeIdle = true,
    onAssistantSummary = null,
    readEvidence = null,
    // 回放专用。入参仅留在内存，不进入线索、待审提案和跨轮状态。
    writeTrace = null
  } = {}
) {
  const signals = [];
  if (!Array.isArray(entries) || entries.length === 0) return signals;

  const fallbackTs = normalizeNowMs(now);
  const emittedSet = new Set(sessionState.emittedRepeats || []);
  const pendingEdits = new Map();
  sessionState.editHistory ??= {};
  sessionState.failureCount ??= 0;
  let pendingBatch = pendingToolBatch(sessionState.pendingToolCalls || []);
  const pendingTrace = writeTrace ? new WeakMap() : null;
  const failedList = Array.isArray(sessionState.recentFailedCmds) ? sessionState.recentFailedCmds : [];

  const recordFileEdit = (rawFilePath, entryTs, toolName, entry) => {
    if (isAgentScratchPath(rawFilePath)) return;
    const key = editDigest(rawFilePath);
    if (!key) return;
    if (Object.keys(sessionState.editCounts).length >= MAX_EDIT_TRACKED_FILES && !(key in sessionState.editCounts)) {
      return;
    }
    const nextCount = (Number(sessionState.editCounts[key]) || 0) + 1;
    sessionState.editCounts[key] = nextCount;
    // 用首次编辑时的失败计数判定先后关系，兼容跨页、同毫秒和时钟回退。
    const history = sessionState.editHistory[key] ??= { before: sessionState.failureCount };
    const interleaved = sessionState.failureCount > history.before;
    const current = pendingEdits.get(key);
    if (current) {
      // editCount 记录第一次越过阈值时的次数，完整累计留在会话状态。
      current.payload.interleavedFailure = interleaved;
      history.interleaved = interleaved;
      return;
    }
    if (nextCount >= repeatThreshold && (!emittedSet.has(key) || (history.uid && interleaved && !history.interleaved))) {
      emittedSet.add(key);
      const displayPath = redactCredentialText(String(rawFilePath || '').trim()).replace(/\\/g, '/').slice(0, 240);
      const fp = key.slice('sha256:'.length, 'sha256:'.length + 16); // 与旧路径指纹相同
      history.interleaved = interleaved;
      history.uid ||= computeSignalUid({
        ts: entryTs, conversationId, signalType: 'repeat_file_edit', target: displayPath, fingerprint: fp
      });
      const signal = {
        uid: history.uid,
        ts: entryTs,
        workspaceHash,
        conversationId,
        signalType: 'repeat_file_edit',
        target: displayPath,
        fingerprint: fp,
        payload: {
          filePath: displayPath,
          editCount: nextCount,
          interleavedFailure: interleaved,
          entryHash: transcriptEntryHash(entry),
          toolName: redactCredentialText(String(toolName || ''))
        }
      };
      pendingEdits.set(key, signal);
      signals.push(signal);
    }
  };

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    if (typeUpper === 'TRANSCRIPT_GAP') {
      pendingBatch.discardUnnumbered();
      continue;
    }
    const entryTs = parseEntryTimestampMs(entry, fallbackTs);
    if (sessionState.openIntent && entryTs - sessionState.openIntent.lastActivityTs >= INTENT_FINALIZE_IDLE_MS) {
      finalizeOpenIntent(sessionState, signals, { conversationId, workspaceHash });
    }

    if (typeUpper === 'USER_INPUT') {
      const source = String(entry.source || '').toUpperCase();
      if (source && source !== 'USER_EXPLICIT') continue;
      finalizeOpenIntent(sessionState, signals, { conversationId, workspaceHash });
      pendingBatch = pendingToolBatch([]);
      sessionState.userTurns = (Number(sessionState.userTurns) || 0) + 1;
      const text = cleanUserInputText(entry.content);
      if (!text) continue;
      const intent = detectMemoryIntent(text);
      const corrections = detectCorrections(text, {
        isFollowUp: sessionState.userTurns > 1, contextSummary: sessionState.lastAssistantSummary || ''
      });
      // 带编号的明确否定是现有记忆的直接证据。已命中九类纠正时随原线索走，避免重复计数。
      if (!corrections.length && text.includes('记忆')) {
        const ids = correctedMemoryIds(text);
        if (ids.length) {
          const entryHash = transcriptEntryHash(entry);
          signals.push({
            uid: computeSignalUid({ ts: entryTs, conversationId, signalType: 'user_correction', target: entryHash }),
            ts: entryTs, workspaceHash, conversationId, signalType: 'user_correction', target: 'memory_correction',
            payload: { ids, entryHash, quote: quoteForEvidence(text), category: 'memory_correction' }
          });
        }
      }
      if (intent || corrections.length > 0) {
        // 同刻序号与更早的普通轮数无关。时钟回退时用用户总轮数，必然大于这个时刻之前用过的序号。
        let turn = sessionState.userTurns;
        if (entryTs >= (sessionState.latestIntentTs || 0)) {
          turn = entryTs === sessionState.latestIntentTs ? sessionState.latestIntentTurn + 1 : 1;
          sessionState.latestIntentTs = entryTs;
          sessionState.latestIntentTurn = turn;
        }
        sessionState.openIntent = {
          ts: entryTs,
          turn,
          lastActivityTs: entryTs,
          entryHash: transcriptEntryHash(entry),
          receipts: [],
          quote: quoteForEvidence(text),
          intent,
          corrections,
          contextSummary: sessionState.lastAssistantSummary || '',
          writes: [],
          memorySaveCalls: 0,
          memorySaveOk: false,
          memorySaveFailed: false
        };
      }
      continue;
    }

    if (typeUpper === 'PLANNER_RESPONSE') {
      const safeText = typeof entry.content === 'string' ? redactCredentialText(entry.content) : '';
      const summary = summarizeAssistantContent(safeText);
      const calls = extractToolCallsFromEntry(entry, { traceWrites: Boolean(writeTrace) });
      if (summary) {
        let quote = safeText;
        const category = classifyDegradeText(safeText, {
          isClosing: calls.length === 0, onMatch: section => { quote = section; }
        });
        if (category) {
          signals.push(degradationSignal({
            ts: entryTs, conversationId, workspaceHash, category, source: 'transcript',
            entryHash: transcriptEntryHash(entry), quote,
            contextSummary: sessionState.lastAssistantSummary || ''
          }));
        }
        sessionState.lastAssistantSummary = summary;
        sessionState.lastAssistantTs = entryTs;
        onAssistantSummary?.(entryTs, summary);
      }
      // 新一批调用产生后，上一批没有回执的调用保持未确认，不占用新一批回执的位置。
      const pendingQueue = [];
      const open = sessionState.openIntent;
      if (open) open.lastActivityTs = entryTs;
      for (const call of calls) {
        if (call.memoryGetIds?.length) {
          pendingQueue.push(readRequest(call, entry, pendingQueue.length, readEvidence));
          continue;
        }
        if (open && call.editPaths.length > 0) {
          for (const p of call.editPaths) {
            const display = redactCredentialText(p).replace(/\\/g, '/');
            if (display && !open.writes.includes(display) && open.writes.length < MAX_INTENT_WRITES) {
              open.writes.push(display);
            }
          }
        }
        if (call.kind === 'memory_save') {
          if (open) open.memorySaveCalls += 1;
          const pending = { kind: 'memory_save', toolName: redactCredentialText(call.toolName), command: '', program: '', ts: entryTs, callKey: call.callKey, updateId: call.updateId };
          pendingQueue.push(pending);
          if (open && writeTrace) {
            const item = { tool: /memory_update$/i.test(call.toolName) ? 'memory_update' : 'memory_save', args: call.args, ts: entryTs, status: 'unknown' };
            const key = intentTurnKey(open.ts, open.turn);
            if (!writeTrace.has(key)) writeTrace.set(key, []);
            writeTrace.get(key).push(item);
            pendingTrace.set(pending, item);
          }
          continue;
        }
        if (call.editPaths.length > 0) {
          for (const p of call.editPaths) {
            recordFileEdit(p, entryTs, call.toolName, entry);
          }
        }
        // 命令原文入状态与线索前统一脱敏（密钥、令牌、口令、连接串）
        const safeCommand = call.command ? redactCredentialText(call.command) : '';
        const program = safeCommand ? extractCommandProgram(safeCommand) : '';
        pendingQueue.push({
          kind: call.kind,
          callKey: call.callKey,
          toolName: redactCredentialText(call.toolName),
          command: safeCommand,
          program,
          truncatedBatchEdit: Boolean(call.truncatedBatchEdit),
          ts: entryTs
        });
      }
      if (calls.length) pendingBatch = pendingToolBatch(pendingQueue);
      continue;
    }

    if (typeUpper === 'GENERIC') {
      const raw = pendingBatch.hasRawRead
        ? readResultStep(readEvidence?.step(entry.step_index)) : null;
      const explicit = toolCallKey(entry.tool_call_id ?? entry.toolCallId);
      const matchedCall = pendingBatch.take(entry, explicit || raw?.callKey);
      if (sessionState.openIntent) sessionState.openIntent.lastActivityTs = entryTs;
      if (matchedCall?.kind === 'memory_get') {
        const receipt = memoryGetReceipt(matchedCall, entry, conversationId, workspaceHash, raw, readEvidence);
        if (receipt) signals.push(receipt);
        continue;
      }
      if (typeof entry.content !== 'string') continue;

      if (matchedCall?.kind === 'memory_save') {
        const open = sessionState.openIntent;
        if (open && isMemoryWriteToolName(matchedCall.toolName)) {
          // 传输失败或取消不证明写入未发生；只有业务回执能确认保存或明确拒绝。
          const receipt = classifyToolResult(entry) === 'completed'
            ? memoryWriteReceipt(matchedCall.toolName, entry.content) : { status: 'unknown' };
          if (matchedCall.updateId && receipt.id && matchedCall.updateId !== receipt.id) receipt.status = 'unknown';
          const item = pendingTrace?.get(matchedCall);
          if (item) Object.assign(item, { status: receipt.status, receipt });
          if (receipt.status === 'ok') {
            open.memorySaveOk = true;
            open.receipts ??= [];
            if (open.receipts.length < MAX_INTENT_WRITES) open.receipts.push(receipt);
          } else if (receipt.status === 'failed') open.memorySaveFailed = true;
        }
        continue;
      }

      // 若截断批量编辑在工具参数中未解析出路径，从紧随其后的 GENERIC Applied edits 补齐计数
      if (matchedCall?.truncatedBatchEdit && classifyToolResult(entry) === 'completed' && entry.content.includes('Applied edits to ')) {
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          recordFileEdit(p, entryTs, matchedCall.toolName, entry);
        }
        continue;
      }

      // 未配对的结果不能回退到最近一次命令，否则文件内容或重复回执会污染失败归因。
      if (!matchedCall || matchedCall.kind !== 'command' || !matchedCall.command) {
        continue;
      }

      const outcome = extractCommandOutcome(entry.content, entry);
      if (outcome.kind === 'fail' || (outcome.kind === 'neutral' && outcome.exitCode > 0)) {
        const cmdTarget = matchedCall.command.slice(0, 240);
        const rawForFingerprint = outcome.multilineText || outcome.cleanText;
        // 指纹沿用报错原文（不可逆哈希，与历史指纹保持一致）；入线索与采集状态的报错文本先脱敏，再截断与归一化，
        // 避免截断后的令牌残片、转小写后的前缀类密钥漏检
        const safeErrorText = redactCredentialText(rawForFingerprint);
        const normalizedErr = normalizeErrorText(safeErrorText);
        const focusedSummary = extractErrorFocusText(safeErrorText).replace(/\s+/g, ' ').trim();
        const errorSummary = (focusedSummary || redactCredentialText(outcome.cleanText)).slice(0, 300);
        // 非测试命令沿用 scan 的聚焦口径，避免无关堆栈改变历史主题。
        const errorCategory = classifyErrorCategory([errorSummary, normalizedErr].filter(Boolean).join('\n') || cmdTarget);
        const testFile = failedTestFile(matchedCall.command, safeErrorText, errorCategory);
        if (outcome.kind === 'neutral' && testFile === null) continue;
        const fingerprint = computeErrorFingerprint(rawForFingerprint);
        if (!fingerprint) continue;
        sessionState.failureCount++;
        const classification = testFile === null ? { category: errorCategory } : { category: 'test_failure', testFile };

        signals.push({
          uid: computeSignalUid({
            ts: entryTs,
            conversationId,
            signalType: 'cmd_fail',
            target: cmdTarget,
            fingerprint
          }),
          ts: entryTs,
          workspaceHash,
          conversationId,
          signalType: 'cmd_fail',
          target: cmdTarget,
          fingerprint,
          payload: {
            ...classification,
            commandTs: matchedCall.ts,
            entryHash: transcriptEntryHash(entry),
            command: matchedCall.command,
            program: matchedCall.program,
            exitCode: outcome.exitCode,
            errorSummary,
            normalizedError: normalizedErr
          }
        });

        failedList.push({
          ...classification,
          command: matchedCall.command,
          program: matchedCall.program,
          fingerprint,
          errorSummary,
          ts: entryTs
        });
        while (failedList.length > MAX_RECENT_FAILED_CMDS) {
          failedList.shift();
        }
        continue;
      }

      if (outcome.kind === 'success') {
        // 清理过旧失败记录，仅在合理时间窗口内配对失败与后续同命令修复
        const minTs = entryTs - FAILED_CMD_TTL_MS;
        let matchedIdx = -1;
        for (let i = failedList.length - 1; i >= 0; i -= 1) {
          const item = failedList[i];
          if (!item || item.ts < minTs) continue;
          if (isSameCommandTarget(item.command, matchedCall.command)) {
            matchedIdx = i;
            break;
          }
        }
        if (matchedIdx >= 0) {
          const failedItem = failedList[matchedIdx];
          // 同时移除与该命令/指纹已配对解决的旧失败记录，避免重复产出 pair
          for (let i = failedList.length - 1; i >= 0; i -= 1) {
            if (failedList[i].ts < minTs || isSameCommandTarget(failedList[i].command, matchedCall.command)) {
              failedList.splice(i, 1);
            }
          }
          const pairTarget = `${failedItem.command.slice(0, 100)} | ${failedItem.errorSummary.slice(0, 130)}`;
          signals.push({
            uid: computeSignalUid({
              ts: entryTs,
              conversationId,
              signalType: 'cmd_fail_then_fix',
              target: pairTarget,
              fingerprint: failedItem.fingerprint
            }),
            ts: entryTs,
            workspaceHash,
            conversationId,
            signalType: 'cmd_fail_then_fix',
            target: pairTarget,
            fingerprint: failedItem.fingerprint,
            payload: {
              ...(failedItem.category ? { category: failedItem.category } : {}),
              ...(failedItem.testFile ? { testFile: failedItem.testFile } : {}),
              failedCommand: failedItem.command,
              successCommand: matchedCall.command,
              program: failedItem.program || matchedCall.program,
              errorSummary: failedItem.errorSummary,
              failedTs: failedItem.ts,
              fixedTs: entryTs
            }
          });
        }
      }
    }
  }

  if (finalizeIdle && sessionState.openIntent && fallbackTs - Number(sessionState.openIntent.lastActivityTs || 0) >= INTENT_FINALIZE_IDLE_MS) {
    finalizeOpenIntent(sessionState, signals, { conversationId, workspaceHash });
  }

  sessionState.pendingToolCalls = compactPendingCalls([...pendingBatch.remaining]);
  sessionState.recentFailedCmds = failedList.slice(-MAX_RECENT_FAILED_CMDS);
  sessionState.emittedRepeats = Array.from(emittedSet).slice(-MAX_EDIT_TRACKED_FILES);
  if (workspaceHash && !sessionState.workspaceHash) {
    sessionState.workspaceHash = workspaceHash;
  }

  return signals;
}

/** 已结束的损坏行或超长行可能恰好是一条回执。保留断点，让采集与回放放弃该批的无编号匹配。 */
export function parseTranscriptLine(line, complete = true) {
  if (Buffer.byteLength(line) >= MAX_TRANSCRIPT_LINE_BYTES) return { type: 'TRANSCRIPT_GAP' };
  const text = line.toString('utf8').trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // 尚未写完的文件尾半行留待下轮。
    if (!complete) return undefined;
  }
  return { type: 'TRANSCRIPT_GAP' };
}

/**
 * 首次读取只扫文件尾。增量从上次游标逐页读，跨页原始字节拼好再解码。
 * 仅单行本身超过上限时才跨轮丢弃至其换行符，既不把半行当成记录，也不阻塞其后的明确回执。
 */
export function readTranscriptIncrementalChunk(filePath, prevOffset = 0, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES, discardLine = false) {
  const empty = { entries: [], nextOffset: prevOffset, fileSize: 0, discardLine, catchingUp: true };
  if (!filePath || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return empty;
  let fd;
  try {
    const fileSize = statSync(filePath).size;
    const resume = Number.isSafeInteger(prevOffset) && prevOffset > 0 && prevOffset <= fileSize;
    const start = resume ? prevOffset : Math.max(0, fileSize - maxBytes);
    let skipping = resume ? discardLine : start > 0;
    const limit = Math.min(fileSize, start + (resume ? MAX_INCREMENTAL_PAGES : 1) * maxBytes);
    let cursor = start;
    let nextOffset = start;
    const entries = [];
    const fragments = [];
    const parse = (complete) => {
      const record = parseTranscriptLine(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments), complete);
      if (record) entries.push(record);
      fragments.length = 0;
      return record !== undefined;
    };
    fd = openSync(filePath, 'r');
    while (cursor < limit) {
      const page = Buffer.allocUnsafe(Math.min(maxBytes, limit - cursor));
      const bytes = readSync(fd, page, 0, page.length, cursor);
      if (!bytes) return empty;
      const buf = page.subarray(0, bytes);
      let pos = 0;
      while (pos < bytes) {
        const nl = buf.indexOf(0x0a, pos);
        if (!skipping) fragments.push(buf.subarray(pos, nl < 0 ? bytes : nl));
        if (nl < 0) break;
        if (!skipping) parse(true);
        skipping = false;
        pos = nl + 1;
        nextOffset = cursor + pos;
      }
      cursor += bytes;
    }
    if (skipping || (cursor === fileSize && fragments.length && parse(false))) {
      nextOffset = cursor;
    } else if (cursor > nextOffset && nextOffset === start && cursor < fileSize) {
      // 整个读取预算都未见换行。清空顺序槽位，下次从断点开始找行尾。
      entries.push({ type: 'TRANSCRIPT_GAP' });
      skipping = true;
      nextOffset = cursor;
    }
    // 文件尾半行不推进水位，但已读至文件末尾，空闲收口不必永久等待。
    return { entries, nextOffset, fileSize, discardLine: skipping, catchingUp: cursor < fileSize };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * 将单条 events.jsonl 记录分类为门禁、降级或逃生口摩擦信号
 */
export function classifyEventRecord(ev, { convWorkspaceMap = null, fallbackTs = Date.now() } = {}) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;

  const action = safeSignalIdentifier(String(ev.action ?? '').trim()).toLowerCase();
  // 规则名、事件名、目标与原因先脱敏再截断（旧版本写下的事件目标可能是带口令或令牌的命令原文）
  const rule = redactCredentialText(String(ev.rule ?? '')).trim();
  const eventName = redactCredentialText(String(ev.event ?? '')).trim();
  const reason = redactCredentialText(String(ev.reason ?? ''));
  const target = redactCredentialText(String(ev.target ?? ''));
  const conversationId = safeSignalIdentifier(String(ev.conversationId ?? '').trim());
  const ts = Number.isFinite(Number(ev.ts)) && Number(ev.ts) > 0 ? Math.trunc(Number(ev.ts)) : fallbackTs;
  const workspaceHash = safeSignalIdentifier(String(ev.workspaceHash ?? '').trim()) ||
    (conversationId && convWorkspaceMap ? (convWorkspaceMap.get(conversationId) || '') : '');
  const eventId = safeSignalIdentifier(String(ev.id ?? '').trim());

  const stop = action === 'continue' && (!eventName || eventName === 'Stop') && STOP_DEGRADE_RULES.has(rule);
  const blueprint = eventName === 'Blueprint' && rule === BLUEPRINT_DEGRADE_RULE && action === 'info';
  if (stop || blueprint) {
    return degradationSignal({
      ts, workspaceHash, conversationId, eventId, reasonCode: rule, source: stop ? 'stop' : 'blueprint',
      category: classifyDegradeReason(reason), quote: reason || target || rule, eventTarget: target.slice(0, 240)
    });
  }

  if (action === 'deny' || action === 'terminate') {
    const sigTarget = (rule || target || eventName || action).slice(0, 240);
    const fingerprint = (rule || action).slice(0, 64);
    const uid = eventId
      ? createHash('sha256').update(`${eventId}|gate_intercept`, 'utf8').digest('hex').slice(0, 24)
      : computeSignalUid({ ts, conversationId, signalType: 'gate_intercept', target: sigTarget, fingerprint });
    return {
      uid,
      ts,
      workspaceHash,
      conversationId,
      signalType: 'gate_intercept',
      target: sigTarget,
      fingerprint,
      payload: {
        eventId,
        event: eventName,
        rule,
        action,
        eventTarget: target,
        reason: reason.slice(0, 300)
      }
    };
  }

  const tagMatch = ESCAPE_TAG_RE.exec(reason) || ESCAPE_TAG_RE.exec(target) || ESCAPE_TAG_RE.exec(rule);
  const isEscapeActionOrRule =
    action === 'escape' ||
    action === 'bypass' ||
    /escape/i.test(rule) ||
    /escape/i.test(eventName);

  if (tagMatch || isEscapeActionOrRule) {
    const rawTag = tagMatch ? tagMatch[1].toLowerCase() : (target || rule || 'escape');
    const sigTarget = rawTag.slice(0, 240);
    const fingerprint = rawTag.replace(/^#/, '').slice(0, 64);
    const uid = eventId
      ? createHash('sha256').update(`${eventId}|escape_hatch`, 'utf8').digest('hex').slice(0, 24)
      : computeSignalUid({ ts, conversationId, signalType: 'escape_hatch', target: sigTarget, fingerprint });
    return {
      uid,
      ts,
      workspaceHash,
      conversationId,
      signalType: 'escape_hatch',
      target: sigTarget,
      fingerprint,
      payload: {
        eventId,
        event: eventName,
        rule,
        action,
        eventTarget: target,
        reason: reason.slice(0, 300)
      }
    };
  }

  return null;
}

function readFirstEventLineId(eventsPath) {
  let fd = null;
  try {
    fd = openSync(eventsPath, 'r');
    const buf = Buffer.allocUnsafe(2048);
    const n = readSync(fd, buf, 0, 2048, 0);
    if (n <= 0) return '';
    const slice = buf.subarray(0, n).toString('utf8');
    const firstNl = slice.indexOf('\n');
    const firstLine = (firstNl >= 0 ? slice.slice(0, firstNl) : slice).trim();
    if (!firstLine) return '';
    // 长目标会把 JSON 末尾推到探测范围之外。首段摘要仍能识别等长轮转，
    // 不存储前缀原文，空行以外的坏首行也不会让后续事件丢失轮转保护。
    try {
      const id = safeSignalIdentifier(JSON.parse(firstLine)?.id);
      if (id) return id;
    } catch { /* 未取得完整首行 */ }
    return createHash('sha256').update(firstLine).digest('hex').slice(0, 24);
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * 增量读取 ${PLUGIN_DATA}/events.jsonl（自动感知滚动压缩重置游标）
 */
export function collectEventsSignals({ dataDir, state, convWorkspaceMap = null, now = Date.now() }) {
  const eventsPath = getEventsPath(dataDir);
  if (!existsSync(eventsPath)) return { signals: [], changed: false };

  let st;
  try {
    st = statSync(eventsPath);
  } catch {
    return { signals: [], changed: false };
  }
  const fileSize = Math.max(0, Number(st.size || 0));
  if (fileSize === 0) {
    const changed = state.eventsOffset !== 0 || state.eventsHeadId !== '';
    state.eventsOffset = 0;
    state.eventsHeadId = '';
    return { signals: [], changed };
  }

  const headId = readFirstEventLineId(eventsPath);
  let offset = Number.isFinite(Number(state.eventsOffset)) && Number(state.eventsOffset) >= 0
    ? Math.trunc(Number(state.eventsOffset))
    : 0;
  let reset = false;

  if (fileSize < offset || (offset > 0 && state.eventsHeadId && headId && headId !== state.eventsHeadId)) {
    offset = 0;
    reset = true;
  }

  if (fileSize <= offset) {
    if (reset) {
      state.eventsOffset = 0;
      state.eventsHeadId = headId;
      return { signals: [], changed: true };
    }
    return { signals: [], changed: false };
  }

  const signals = [];
  let cursor = offset;
  let fd = null;
  try {
    fd = openSync(eventsPath, 'r');
    while (cursor < fileSize) {
      const toRead = Math.min(fileSize - cursor, MAX_EVENTS_CHUNK_BYTES);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, cursor);
      if (bytesRead <= 0) break;

      const slice = buf.subarray(0, bytesRead);
      const lastNl = slice.lastIndexOf(0x0a);
      let parseText = '';
      let advance = 0;

      if (lastNl >= 0) {
        parseText = slice.subarray(0, lastNl + 1).toString('utf8');
        advance = lastNl + 1;
        const trailing = slice.subarray(lastNl + 1).toString('utf8').trim();
        if (trailing && cursor + bytesRead === fileSize) {
          try {
            JSON.parse(trailing);
            parseText += `\n${trailing}`;
            advance = bytesRead;
          } catch {
            // 尾部半行留待下次
          }
        }
      } else if (cursor + bytesRead === fileSize) {
        const candidate = slice.toString('utf8').trim();
        if (candidate) {
          try {
            JSON.parse(candidate);
            parseText = candidate;
            advance = bytesRead;
          } catch {
            break;
          }
        } else {
          advance = bytesRead;
        }
      } else {
        advance = bytesRead;
      }

      if (advance <= 0) break;
      cursor += advance;

      for (const line of parseText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed);
          const sig = classifyEventRecord(ev, { convWorkspaceMap, fallbackTs: normalizeNowMs(now) });
          if (sig) signals.push(sig);
        } catch {
          // 坏行 Fail-Open 跳过
        }
      }
    }
  } catch {
    return { signals: [], changed: false };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }

  const changed = cursor !== state.eventsOffset || headId !== state.eventsHeadId;
  state.eventsOffset = cursor;
  state.eventsHeadId = headId;
  return { signals, changed };
}

function readCollectorState(statePath) {
  const empty = {
    version: COLLECTOR_STATE_VERSION,
    updatedAt: 0,
    eventsOffset: 0,
    eventsHeadId: '',
    sessions: {},
    wsBackfillTried: {},
    deferredEvents: [],
    blueprintVersions: {},
    evolvePendingOutside: {}
  };
  try {
    const raw = readFileSyncWithRetry(statePath);
    if (raw === null) return empty;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const sessions = {};
    if (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
      for (const [cid, s] of Object.entries(parsed.sessions)) {
        if (!cid) continue;
        const session = sanitizeSessionState(s, cid);
        // 旧版父链可能误留否定结论。v3 已复核，升级 v4 只回读滚动事件。
        if (!(parsed.version >= 3) && !session.evolveExcluded) session.evolveChecked = false;
        sessions[safeSignalIdentifier(cid)] = session;
      }
    }
    const wsBackfillTried = {};
    if (parsed.wsBackfillTried && typeof parsed.wsBackfillTried === 'object' && !Array.isArray(parsed.wsBackfillTried)) {
      for (const [cid, ts] of Object.entries(parsed.wsBackfillTried)) {
        const n = Number(ts);
        if (cid && Number.isFinite(n) && n > 0) wsBackfillTried[safeSignalIdentifier(cid)] = Math.trunc(n);
      }
    }
    // \u6682\u5B58\u7684\u4E8B\u4EF6\u7EBF\u7D22\u8BFB\u5165\u65F6\u518D\u8131\u654F\u4E00\u6B21\uFF08\u4E0E\u5199\u5165\u65F6\u540C\u4E00\u53E3\u5F84\uFF0C\u515C\u4F4F\u65E7\u7248\u672C\u6216\u624B\u5DE5\u6539\u8FC7\u7684\u72B6\u6001\u6587\u4EF6\uFF09
    const deferredEvents = Array.isArray(parsed.deferredEvents)
      ? parsed.deferredEvents
        .filter((s) => s && typeof s === 'object' && !Array.isArray(s) && typeof s.uid === 'string' && typeof s.signalType === 'string')
        .map((s) => redactCredentialsDeepSafe(s))
      : [];
    const evolvePendingOutside = {};
    if (parsed.evolvePendingOutside && typeof parsed.evolvePendingOutside === 'object' && !Array.isArray(parsed.evolvePendingOutside)) {
      for (const [cid, p] of Object.entries(parsed.evolvePendingOutside)) {
        const clean = sanitizeEvolvePending(p);
        if (cid && isSafeConversationId(cid) && clean) evolvePendingOutside[safeSignalIdentifier(cid)] = clean;
      }
    }
    return {
      version: COLLECTOR_STATE_VERSION,
      updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Math.trunc(Number(parsed.updatedAt)) : 0,
      eventsOffset: parsed.version >= 4 && Number.isFinite(Number(parsed.eventsOffset)) && Number(parsed.eventsOffset) >= 0
        ? Math.trunc(Number(parsed.eventsOffset))
        : 0,
      eventsHeadId: typeof parsed.eventsHeadId === 'string' ? safeSignalIdentifier(parsed.eventsHeadId) : '',
      sessions,
      wsBackfillTried,
      blueprintVersions: Object.fromEntries(Object.entries(parsed.blueprintVersions || {})
        .filter(([k, v]) => /^[a-f0-9]{24}$/.test(k) && typeof v === 'string' && /^[a-f0-9]{24}$/.test(v))),
      deferredEvents,
      evolvePendingOutside
    };
  } catch {
    return empty;
  }
}

/** 补采升级前或事件轮转期间已经写入的验证结果。只读正式路径，不调用会触发迁移的蓝图定位器。 */
function collectBlueprintSignals({ state, workspaces, now }) {
  const signals = [];
  const versions = {};
  const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
  const seen = new Set();
  for (const { workspaceRoot: root, workspaceHash } of workspaces) {
    if (!root || !isAbsolute(root) || !workspaceHash || seen.has(root) || /^[/\\]{2}/.test(root)) continue;
    seen.add(root);
    try {
      if (safeSignalIdentifier(root) !== root || lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      const path = join(root, REPO_REL.blueprint);
      if (!isManagedHomePath(root, path)) continue;
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size > 4 * 1024 * 1024) continue;
      const key = digest(path);
      const stamp = digest([st.size, st.ctimeMs, st.mtimeMs, st.ino].join('|'));
      if (state.blueprintVersions[key] === stamp) {
        versions[key] = stamp;
        continue;
      }
      const bp = readPlanJson(path);
      if (!Array.isArray(bp?.phases)) continue;
      const ts = normalizeNowMs(bp.updatedAt || st.mtimeMs || now);
      for (const phase of bp.phases) {
        const event = blueprintDegradeEvent(bp, phase, { workspaceHash, ts });
        if (!event) continue;
        const sig = classifyEventRecord(event, { fallbackTs: now });
        if (sig) signals.push(sig);
      }
      versions[key] = stamp;
    } catch {
      // 文件不可用、编码不确定或计划被占用时不推进该文件进度，下轮重试。
    }
  }
  const changed = Object.keys(versions).length !== Object.keys(state.blueprintVersions).length ||
    Object.keys(versions).some((k) => state.blueprintVersions[k] !== versions[k]);
  state.blueprintVersions = versions;
  return { changed, signals };
}

function pruneCollectorSessions(sessions, nowMs) {
  const entries = Object.entries(sessions);
  const kept = [];
  for (const [cid, s] of entries) {
    const touch = Math.max(Number(s.lastSeenMs || 0), Number(s.lastMtimeMs || 0));
    if (!s.evolvePending && !s.catchingUp && touch > 0 && nowMs - touch > SESSION_STATE_TTL_MS) continue;
    kept.push([cid, s, touch]);
  }
  if (kept.length > MAX_STORED_SESSIONS) {
    kept.sort((a, b) => Number(Boolean(b[1].evolvePending)) - Number(Boolean(a[1].evolvePending)) || b[2] - a[2]);
    kept.length = MAX_STORED_SESSIONS;
  }
  const out = {};
  for (const [cid, s] of kept) {
    out[cid] = s;
  }
  return out;
}

/**
 * 采集与回放按相同的父摘要和 sender 路径查工作区。无项目会话可以没有工作区，
 * 有明确项目编号却尚未找到目录则需等待，不能只看空哈希就把提案送入全局。
 */
function resolveSummaryWorkspace(conversationId, ctx, expectedHash = '', summaryOnly = false) {
  let cid = String(conversationId || '');
  let project = '';
  let confirmedGlobal = false;
  let outside = true;
  for (let depth = 0; cid && depth <= MAX_PARENT_HOPS; depth += 1) {
    if (!isSafeConversationId(cid)) break;
    const sum = summaryFor(ctx, cid);
    const current = String(sum?.projectId || '').trim();
    // 子会话没有独立项目时可沿父链继承。一旦有项目编号，此后每一跳必须明确同号。
    if (project && current !== project) break;
    project ||= current;
    outside &&= current === OUTSIDE_PROJECT_ID && !sum?.workspaceUris?.length;
    for (const ws of Array.isArray(sum?.workspaces) ? sum.workspaces : []) {
      if (depth && !project) continue;
      const p = String(ws?.path || '').trim();
      if (!p) continue;
      try {
        const hash = computeWorkspaceHash(p, { requireExists: false });
        if (!expectedHash || hash === expectedHash) return { workspaceRoot: p, workspaceHash: hash, pending: false };
      } catch {
        // 忽略无法归一化的路径
      }
    }
    // 归属定论可跨轮缓存，sender 和父摘要只活在本轮。待判后续页必要时重新追溯。
    const parent = sum?.parentConversationId || (!summaryOnly && senderOf(ctx, cid));
    // AG 对明确的「项目之外」写入独立标识。工作区 URI 优先；同号父链完整、
    // 直到根均未给出 URI 才能认定无项目。普通项目缺 URI 仍须等待。
    if (sum && !parent && (outside || (!depth && !project && !sum.workspaceUris?.length))) confirmedGlobal = true;
    cid = parent;
  }
  return { workspaceRoot: '', workspaceHash: expectedHash, pending: !expectedHash && !confirmedGlobal };
}

function createWorkspaceContext(convIds, appDataDir, workspaceByConversation) {
  const ctx = {
    summaryById: new Map(),
    senderById: new Map(),
    brainDir: join(getAntigravityRoot(appDataDir), 'brain'),
    loadSummary: (cid) => readConversationSummaries({ appDataDir, conversationIds: [cid] })[0] || null
  };
  prefetchSummaries(ctx.summaryById, convIds, appDataDir);
  const hashes = new Map();
  if (workspaceByConversation) {
    const entries = workspaceByConversation instanceof Map
      ? workspaceByConversation.entries()
      : Object.entries(workspaceByConversation);
    for (const [cid, ws] of entries) {
      if (cid && typeof ws === 'string' && ws.trim()) {
        hashes.set(cid, safeSignalIdentifier(ws.trim()));
      }
    }
  }
  const scopes = new Map();
  const scopeFor = (cid) => {
    if (!scopes.has(cid)) {
      const scope = resolveSummaryWorkspace(cid, ctx, hashes.get(cid));
      scopes.set(cid, scope);
      if (scope.workspaceHash) hashes.set(cid, scope.workspaceHash);
    }
    return scopes.get(cid);
  };
  return { ...ctx, hashes, scopeFor };
}

/** 供④回放和历史线索回填按同一批会话解析，不重复打开父摘要库。 */
export function readConversationWorkspaceScopes(convIds, { appDataDir, summaryOnly = false } = {}) {
  const ctx = createWorkspaceContext(convIds, appDataDir);
  return new Map(convIds.map((cid) => [cid, summaryOnly ? resolveSummaryWorkspace(cid, ctx, '', true) : ctx.scopeFor(cid)]));
}

function discoverRecentSessionTranscripts({ appDataDir, nowMs, windowMs, maxSessions, sessions }) {
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain');
  if (!existsSync(brainDir)) return [];

  const cutoffMs = nowMs - windowMs;
  const candidates = [];
  const retries = [];
  let dirs = [];
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const convId = dirent.name;
    if (!isSafeConversationId(convId) || safeSignalIdentifier(convId) !== convId) continue;
    const transcriptPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) continue;
    try {
      const st = statSync(transcriptPath);
      if (!st.isFile() || st.size <= 0) continue;
      const mtimeMs = Math.trunc(Number(st.mtimeMs || 0));
      const item = { convId, transcriptPath, mtimeMs, size: Number(st.size || 0) };
      if (mtimeMs >= cutoffMs) candidates.push(item);
      const prev = sessions[convId];
      if (prev?.evolvePending || prev?.catchingUp || prev?.openIntent ||
          (prev?.offset !== item.size && prev?.pendingToolCalls?.some(call => call.kind === 'memory_get'))) retries.push(item);
    } catch {
      // 忽略单会话 stat 异常
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));
  const recent = candidates.slice(0, maxSessions);
  // 已发现的未决会话可能在停机期间跨窗，或被较新的会话挤出。按上次复查时间轮转，保留活跃名额。
  const active = new Set(recent.map((item) => item.convId));
  retries.sort((a, b) => sessions[a.convId].lastSeenMs - sessions[b.convId].lastSeenMs || a.convId.localeCompare(b.convId));
  // 对入选批次逐层检查。跳过联接后继续找下一项，避免不可用的旧记录一直占着复查名额。
  const safe = (item) => isManagedHomePath(dirname(brainDir), item.transcriptPath);
  const extra = [];
  for (const item of retries) {
    if (extra.length >= Math.min(maxSessions, DEFAULT_MAX_SESSIONS)) break;
    if (!active.has(item.convId) && safe(item)) extra.push(item);
  }
  return recent.filter(safe).concat(extra);
}

// sender 允许用首行前缀识别，派工核验只接受完整的 JSON 记录。
function readTranscriptHead(transcriptPath, maxBytes = TRANSCRIPT_HEAD_BYTES) {
  let fd = null;
  try {
    if (!existsSync(transcriptPath)) return null;
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return null;
    const toRead = Math.min(Number(st.size), maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(transcriptPath, 'r');
    const n = readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function readTranscriptFirstEntry(transcriptPath) {
  const firstLine = readTranscriptHead(transcriptPath)?.split('\n', 1)[0].trim();
  if (!firstLine) return null;
  try { return JSON.parse(firstLine); } catch {
    const contentIdx = firstLine.indexOf('"content"');
    return {
      type: /"type"\s*:\s*"([A-Z_]+)"/.exec(firstLine)?.[1] || '',
      content: contentIdx >= 0 ? firstLine.slice(contentIdx) : firstLine
    };
  }
}

function transcriptPathFor(brainDir, convId) {
  return join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

// 只认任务末尾由渲染器追加的完整段。正文里的编号、多个补注、半行均不能作为回执。
function dispatchIds(text, wrapped) {
  const parts = String(text || '').replace(/\r\n/g, '\n').split(DISPATCH_BRIEF_MARKER);
  if (parts.length !== 2 || !parts[0].endsWith('\n\n')) return null;
  const lines = (DISPATCH_BRIEF_MARKER + parts[1]).split('\n');
  if (wrapped && lines.pop() !== '</SYSTEM_MESSAGE>') return null;
  if (lines.shift() !== DISPATCH_BRIEF_HEADER || !lines.length || lines.length > SUBSESSION_MAX_LINES) return null;
  const ids = lines.map(line => Number(/^- #([1-9]\d*) \[[\w-]+\] \S/.exec(line)?.[1]));
  return ids.every(Number.isSafeInteger) && new Set(ids).size === ids.length ? ids.sort((a, b) => a - b) : null;
}

// AG 的原始派工步骤内有三份同源任务文本，不是三次送达。
function rawDispatchIds(payload) {
  try {
    const fields = decodeFields(payload);
    const copies = [[114, 1], [114, 2, 10, 1], [114, 4, 4]].map(path => {
      let message = fields;
      for (const key of path.slice(0, -1)) {
        if (message.get(key)?.length !== 1) return null;
        message = nestedFields(message, key);
      }
      const field = path.at(-1);
      return message.get(field)?.length === 1 ? dispatchIds(stringField(message, field), false) : null;
    });
    return copies.every(ids => ids && String(ids) === String(copies[0])) ? copies[0] : null;
  } catch { return null; }
}

function dispatchOpening(cid, appDataDir, brainDir) {
  const root = dirname(brainDir), plain = transcriptPathFor(brainDir, cid);
  const steps = isManagedHomePath(root, join(root, 'conversations', `${cid}.db`))
    ? readConversationSteps(cid, { appDataDir, afterIdx: -1, throughIdx: 1, includePayload: true,
      maxPayloadBytes: 4 * TRANSCRIPT_HEAD_BYTES }) : [];
  const clocks = [], copies = [], parents = new Set();
  let legacy = false, conflict = false;
  if (steps.length) {
    const [first, opening] = steps;
    if (steps.some((step, i) => step.idx !== i || step.stepType !== '101' || step.status !== '3' || step.hasError)) conflict = true;
    const created = first.timings.createdMs;
    if (created > 0) clocks.push({ startedMs: created, startSource: 'steps.created', startPrecision: 'exact' });
    if (opening?.timings.createdMs && opening.timings.createdMs < created) conflict = true;
    if (opening?.stepPayload) copies.push(rawDispatchIds(opening.stepPayload));
  }
  for (const file of [plain, join(dirname(plain), 'transcript_full.jsonl')]) {
    if (!isManagedHomePath(root, file)) continue;
    const lines = readTranscriptHead(file)?.split('\n', 2);
    if (!lines) continue;
    let first, opening;
    try { first = JSON.parse(lines[0]); } catch { continue; }
    const startedMs = parseEntryTimestampMs(first, 0);
    // 只对宿主的整秒 UTC 字符串使用截秒区间；数值时间和显式 .000 不扩窗。
    const truncated = first?.ts == null && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(first?.created_at);
    if (startedMs) clocks.push({ startedMs, startSource: file === plain ? 'transcript' : 'transcript_full',
      startPrecision: truncated ? 'second' : 'exact' });
    // 历史数值时钟的用户首条记录没有 AG 系统派工段，仍可核验原有派工账。
    if (first?.type === 'USER_INPUT' && first.source === 'USER_EXPLICIT' && first.step_index == null &&
        typeof first.ts === 'number' && !steps.length &&
        !first.truncated_fields?.length && !String(first.content).includes(DISPATCH_BRIEF_MARKER)) {
      legacy = true;
      continue;
    }
    if (first?.type !== 'SYSTEM_MESSAGE' || first.step_index !== 0 || first.status !== 'DONE' ||
        first.source !== 'SYSTEM') { conflict = true; continue; }
    const sender = senderFromEntry(first);
    if (sender) parents.add(sender);
    try { opening = JSON.parse(lines[1]); } catch { continue; }
    if (opening?.type !== 'SYSTEM_MESSAGE' || opening.step_index !== 1 || opening.status !== 'DONE' ||
        opening.source !== 'SYSTEM') { conflict = true; continue; }
    if (Array.isArray(opening.truncated_fields) && opening.truncated_fields.includes('content')) continue;
    copies.push(dispatchIds(opening.content, true));
  }
  const clock = clocks.find(c => c.startPrecision === 'exact') || clocks[0];
  if (clocks.some(c => c.startPrecision === 'second' ? Math.floor(clock.startedMs / 1000) * 1000 !== c.startedMs
    : Math.floor(clock.startedMs) !== Math.floor(c.startedMs))) conflict = true;
  if (copies.some(ids => !ids || String(ids) !== String(copies[0]))) conflict = true;
  return { ...clock, startedMs: clock?.startedMs || 0, parents, briefIds: copies[0],
    pendingReason: conflict ? 'conflict' : !copies.length && !legacy ? 'opening' : '' };
}

function dispatchWorkers(parentId, names, appDataDir, ctx) {
  const workers = getSwarmChildren(parentId, { appDataDir }).allWorkers.filter(w =>
    names.has(w.agentName.trim().toLowerCase()) && isSafeConversationId(w.conversationId) &&
    safeSignalIdentifier(w.conversationId) === w.conversationId);
  prefetchSummaries(ctx.summaryById, [parentId, ...workers.map(w => w.conversationId)], appDataDir);
  const parent = summaryFor(ctx, parentId), parentScope = resolveSummaryWorkspace(parentId, ctx);
  const matches = [];
  for (const { conversationId: cid, agentName, modifiedMs } of workers) {
    const child = summaryFor(ctx, cid);
    const { parents, ...evidence } = dispatchOpening(cid, appDataDir, ctx.brainDir);
    if (child?.parentConversationId) parents.add(child.parentConversationId);
    if ([...parents].some(id => id !== parentId)) evidence.pendingReason = 'parent';
    const scope = resolveSummaryWorkspace(cid, ctx);
    if (!child || !parent || parentScope.pending || scope.pending ||
        (parent.projectId && child.projectId && parent.projectId !== child.projectId)) evidence.pendingReason = 'scope';
    matches.push({ conversationId: cid, agentName, modifiedMs, ...evidence,
      workspaceHash: scope.pending ? null : scope.workspaceHash,
      parentHash: parentScope.pending ? null : parentScope.workspaceHash });
  }
  return matches;
}

function summaryFor(ctx, cid) {
  if (ctx.summaryById.has(cid)) return ctx.summaryById.get(cid);
  let sum = null;
  if (typeof ctx.loadSummary === 'function') {
    try {
      sum = ctx.loadSummary(cid) || null;
    } catch {
      sum = null;
    }
  }
  ctx.summaryById.set(cid, sum);
  return sum;
}

/**
 * 各层父摘要按批读取，缺行也记入本轮缓存。已确认的普通会话仍需用新摘要给待判线索补工作区。
 */
function prefetchSummaries(summaryById, cids, appDataDir) {
  let layer = new Set(cids);
  for (let depth = 0; depth <= MAX_PARENT_HOPS && layer.size; depth += 1) {
    const need = [...layer].filter((c) => isSafeConversationId(c) && !summaryById.has(c));
    if (!need.length) break;
    for (const c of need) summaryById.set(c, null);
    layer = new Set();
    try {
      for (const row of readConversationSummaries({ appDataDir, conversationIds: need })) {
        summaryById.set(row.conversationId, row);
        if (row.parentConversationId && (!row.projectId || !row.workspaces?.length)) layer.add(row.parentConversationId);
      }
    } catch {
      break;
    }
  }
}

/**
 * 子代理首条消息里的 sender（会话库里还没有子代理的记录时，靠它找到父会话）
 */
function transcriptSenderOf(ctx, cid) {
  const plain = transcriptPathFor(ctx.brainDir, cid);
  const full = join(dirname(plain), 'transcript_full.jsonl');
  const read = (file) => isManagedHomePath(dirname(ctx.brainDir), file) ? readTranscriptFirstEntry(file) : null;
  const first = read(plain) || read(full);
  return senderFromEntry(first);
}

function senderFromEntry(first) {
  if (String(first?.type || '').toUpperCase() !== 'SYSTEM_MESSAGE') return '';
  const content = typeof first?.content === 'string' ? first.content : '';
  const m = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(content);
  return m?.[1] || '';
}

function senderOf(ctx, cid) {
  // 扫描只可使用采集时记录的父编号，不能为判定其他工作区的角色打开转录。
  if (ctx.summaryOnly) return ctx.senderById.get(cid) || '';
  if (!ctx.senderById.has(cid)) ctx.senderById.set(cid, transcriptSenderOf(ctx, cid));
  return ctx.senderById.get(cid);
}

/**
 * 没有所属项目可看时按父会话链判断：任一父会话是提炼会话即是；有父会话判不了即判不了；父会话都确定不是即不是。
 * 没有父会话可追（顶层会话）时：摘要行在、工作区明确不在天工目录（「天工演进」项目的工作区）即不是；
 * 摘要行在但看不出工作区为 project_empty，摘要行不在为 summary_gap（都判不了）
 */
function verdictFromParents(cid, sum, ctx, depth, budget) {
  let nullReason = '';
  let sawFalse = false;
  const consider = (parentId) => {
    const v = evolveVerdictOf(parentId, ctx, depth + 1, budget);
    if (v.value === true) return true;
    if (v.value === null) nullReason = nullReason || v.reason;
    else sawFalse = true;
    return false;
  };
  const summaryParent = String(sum?.parentConversationId || '').trim();
  if (summaryParent && consider(summaryParent)) return { value: true, reason: 'parent' };
  const sender = senderOf(ctx, cid);
  if (sender && sender !== summaryParent && consider(sender)) return { value: true, reason: 'parent' };
  if (nullReason) return { value: null, reason: nullReason };
  if (sawFalse) return { value: false, reason: 'parent' };
  if (!sum) return { value: null, reason: 'summary_gap' };
  const paths = (Array.isArray(sum.workspaces) ? sum.workspaces : []).map((w) => String(w?.path || '').trim()).filter(Boolean);
  if (paths.length > 0 && !paths.some((p) => isUnderTiangongHome(p, ctx.tiangongHomeKey))) return { value: false, reason: 'outside_project' };
  return { value: null, reason: 'project_empty' };
}

function canonicalPathKeyOf(p) {
  const s = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(s) || process.platform === 'win32' ? s.toLowerCase() : s;
}

function isUnderTiangongHome(p, homeKey) {
  if (!homeKey) return true;
  // 仅在归属比较时消除本地盘符扩展前缀，不改 UNC、访问路径或工作区推断。
  const drivePrefix = /^\/\/\?\/(?=[A-Za-z]:\/)/;
  const key = canonicalPathKeyOf(p).replace(drivePrefix, '');
  homeKey = homeKey.replace(drivePrefix, '');
  return key === homeKey || key.startsWith(`${homeKey}/`);
}

/**
 * 判断会话是否为「天工演进」项目里的提炼与复审会话或其子会话（提炼过程自身的尝试不应回流为项目摩擦）
 * 识别依据（§7.5）：会话所属 AG 项目等于天工目录 config.json 记录的「天工演进」项目编号；
 * 子会话沿父会话链与子代理首条消息的 sender 追溯。返回 { value, reason }：
 * - value 为 true / false 是定论（reason：project 属于该项目 | other_project 属于别的项目 | no_project 还没建过「天工演进」项目 |
 *   parent 随父会话 | outside_project 不属于任何项目且工作区不在天工目录 | cached 沿用已缓存的结论）
 * - value 为 null 是判不了，本轮不下结论：config_unreadable 会话属于某个项目而「天工演进」项目编号读不到（config.json 读不出）|
 *   summary_gap 摘要缺失、父链编号异常、成环或超限 | project_empty 摘要行在、所属项目为空且看不出工作区
 *   （摘要可能晚于会话写入，空的所属项目不能当成「不属于」）
 */
function evolveVerdictOf(convId, ctx, depth = 0, budget = { remaining: MAX_VERDICT_NODES }) {
  const cid = String(convId || '').trim();
  if (!isSafeConversationId(cid) || depth > MAX_PARENT_HOPS || budget.remaining-- <= 0) return { value: null, reason: 'summary_gap' };
  // 还没创建过「天工演进」项目：编号先写进 config.json 才建项目、才拉起提炼会话，此前出现的会话都不可能属于它
  if (!ctx.evolveProjectId && !ctx.evolveProjectUnknown) return { value: false, reason: 'no_project' };
  const known = ctx.state.sessions[cid];
  if (ctx.memo.has(cid)) return ctx.memo.get(cid);
  // 递归中再遇同号即成环，不能给父链上的其他会话留下否定结论。
  ctx.memo.set(cid, { value: null, reason: 'summary_gap' });
  const sum = summaryFor(ctx, cid);
  const projectId = String(sum?.projectId || '').trim();
  let verdict;
  if (projectId) {
    if (ctx.evolveProjectUnknown) verdict = { value: null, reason: 'config_unreadable' };
    else verdict = projectId === ctx.evolveProjectId ? { value: true, reason: 'project' } : { value: false, reason: 'other_project' };
  } else if (known?.evolveExcluded) {
    verdict = { value: true, reason: 'cached' };
  } else {
    // 子会话之前排除了提炼身份，父项目号仍可能迟到。否定缓存不能盖过本轮父链。
    verdict = verdictFromParents(cid, sum, ctx, depth, budget);
  }
  // 来自长链末端的待判不消耗该会话自身作为起点时的查询机会。
  if (depth && verdict.value === null) ctx.memo.delete(cid);
  else ctx.memo.set(cid, verdict);
  return verdict;
}

function evolveProjectContext(dataDir) {
  const project = readEvolveProjectId({ dataDir });
  let tiangongHomeKey = '';
  try {
    tiangongHomeKey = canonicalPathKeyOf(resolveTiangongHomeForData(dataDir));
  } catch { /* 位置不明时不依赖路径判定普通会话 */ }
  return {
    evolveProjectId: project.ok ? project.projectId : '',
    evolveProjectUnknown: !project.ok,
    tiangongHomeKey, memo: new Map()
  };
}

/** 归因复用采集器的排除结论和父链判定，不推进采集进度。只有明确的 false 可用于归因。 */
export function readConversationEvolveVerdicts(convIds, { dataDir, appDataDir } = {}) {
  return readEvolveSignalScope(convIds, { dataDir, appDataDir }).verdicts;
}

/** 一次批查角色与空工作区的归属。扫描传入已记录的父编号，归因沿用系统首条 sender。 */
export function readEvolveSignalScope(convIds, { dataDir, appDataDir, parents, unassigned } = {}) {
  const results = new Map(convIds.map(cid => [cid, null]));
  const scope = { verdicts: results, unresolved: new Set() };
  if (!results.size) return scope;
  try {
    const statePath = getFrictionCollectorStatePath(dataDir);
    assertManagedFile(dirname(statePath), statePath);
    const state = readCollectorState(statePath);
    const project = evolveProjectContext(dataDir);
    const noProject = !project.evolveProjectId && !project.evolveProjectUnknown;
    const ids = [];
    for (const cid of results.keys()) {
      if (!isSafeConversationId(cid) || safeSignalIdentifier(cid) !== cid) continue;
      if (state.sessions[cid]?.evolveExcluded) results.set(cid, true);
      else if (noProject) {
        results.set(cid, false);
        // 尚无提炼项目只排除了提炼身份。空哈希仍可能是等待普通工作区回填。
        if (unassigned?.has(cid)) ids.push(cid);
      } else ids.push(cid);
    }
    if (!ids.length) return scope;
    const root = getAntigravityRoot(appDataDir);
    if (!assertManagedFile(root, join(root, 'conversation_summaries.db'))) return scope;
    const ctx = { ...createWorkspaceContext(ids, root), ...project, state };
    if (parents) {
      ctx.summaryOnly = true;
      ctx.senderById = parents;
    }
    for (const cid of ids) {
      const verdict = evolveVerdictOf(cid, ctx).value;
      if (verdict === false && unassigned?.has(cid)) {
        const summary = summaryFor(ctx, cid);
        // 未建提炼项目且没有摘要的旧行沿用原归属。其余按采集器的项目外判据。
        if (!summary && noProject) continue;
        const current = resolveSummaryWorkspace(cid, ctx);
        if (current.pending || current.workspaceHash || (!noProject && summary?.projectId !== OUTSIDE_PROJECT_ID)) {
          scope.unresolved.add(cid);
        }
      }
      results.set(cid, verdict);
    }
  } catch { /* 不可信路径、配置或摘要本轮保持未决 */ }
  return scope;
}

/**
 * 判不了时记一次复查（pending 为 { firstMs, checks, reason } 或 null，返回新的复查记录与是否到了上限）：
 * 按原因取 EVOLVE_PENDING_LIMITS，连续判不了达到次数且距第一次达到时长即到上限；config_unreadable 没有上限
 */
function notePendingEvolveCheck(pending, reason, nowMs) {
  const next = pending?.reason === reason
    ? { firstMs: Number(pending.firstMs) || nowMs, checks: (Number(pending.checks) || 0) + 1, reason }
    : { firstMs: nowMs, checks: 1, reason };
  const limit = Object.prototype.hasOwnProperty.call(EVOLVE_PENDING_LIMITS, reason) ? EVOLVE_PENDING_LIMITS[reason] : null;
  const expired = Boolean(limit) && next.checks >= limit.checks && nowMs - next.firstMs >= limit.ms;
  return { pending: next, expired };
}

/**
 * 判断窗口外会话（只出现在事件日志里）的归属，判不了时按复查上限处理：返回 true / false / null（null 表示本轮继续暂存）
 */
function resolveOutsideEvolveVerdict(cid, ctx, nowMs) {
  const verdict = evolveVerdictOf(cid, ctx);
  const book = ctx.state.evolvePendingOutside;
  if (verdict.value !== null) {
    if (book[cid]) {
      delete book[cid];
      ctx.dirty = true;
    }
    return verdict.value;
  }
  if (!ctx.outsideNoted.has(cid)) {
    ctx.outsideNoted.add(cid);
    const noted = notePendingEvolveCheck(book[cid], verdict.reason, nowMs);
    ctx.dirty = true;
    if (noted.expired) ctx.expired.add(cid);
    book[cid] = noted.pending;
  }
  return null;
}

/**
 * 超时或队列溢出不表示会话属于普通项目。按 uid 独立暂存，正式统计、聚类、提案均看不到。
 * 每轮只读一批，尚无结论的轮转到队尾。即使原会话已离开活跃窗口、采集状态文件丢失也继续查。
 */
function readHeldSignals(dataDir) {
  const db = openEvolutionDb({ dataDir, readOnly: true });
  if (!db) return [];
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evolve_pending_signals'").get()) return [];
    return db.prepare(`SELECT uid, conversation_id, signal_json FROM evolve_pending_signals
      ORDER BY checked_ms, rowid LIMIT ?`).all(PENDING_REVIEW_BATCH);
  } finally {
    db.close();
  }
}

function ensureHeldTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS evolve_pending_signals (
    uid TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, signal_json TEXT NOT NULL, checked_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_evolve_pending_check ON evolve_pending_signals(checked_ms)`);
}

// 蓝图归属只证明验证发生在哪个仓库。对话须从独立摘要核实，不能借事件哈希、
// 调用方的工作区映射或旧版 verifiedWorkspaceHash 给对话背书。
function verifyBlueprintConversation(ctx, cid, workspace, payload) {
  const valid = isSafeConversationId(cid) && safeSignalIdentifier(cid) === cid;
  if (valid && !ctx.blueprintScopes.has(cid)) {
    ctx.blueprintScopes.set(cid, resolveSummaryWorkspace(cid, ctx, '', true).workspaceHash);
  }
  const verified = Boolean(valid && workspace && ctx.blueprintScopes.get(cid) === workspace);
  if (!verified) {
    delete payload.contextSummary;
    delete payload.isChild;
    delete payload.parentConversationId;
    delete payload.verifiedWorkspaceHash;
    delete payload.blueprintConversationVerified;
  } else {
    payload.verifiedWorkspaceHash = workspace;
    payload.blueprintConversationVerified = true;
  }
  return verified;
}

/** 只查蓝图降级记录。迟到的摘要可以补认证，换项目、变为项目外或失去依据则撤回上下文。
 * 更新限于派生字段，保留事件、原编号和审阅状态。旧版没有独立认证，不沿用其标记。
 */
function recheckBlueprintContexts(ctx, { dataDir, appDataDir, skipIfLocked, now }) {
  const db = openEvolutionDb({ dataDir, readOnly: true });
  if (!db) return;
  let rows;
  try {
    rows = db.prepare(`SELECT id,conversation_id,workspace_hash,payload_json FROM friction_signals
      WHERE signal_type='degrade_event'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.source')='blueprint' END`).all();
  } finally { db.close(); }
  if (!rows.length) return;
  prefetchSummaries(ctx.summaryById, rows.map(row => row.conversation_id), appDataDir);
  const changes = [];
  for (const row of rows) {
    const old = JSON.parse(row.payload_json);
    const next = { ...old };
    verifyBlueprintConversation(ctx, row.conversation_id, row.workspace_hash, next);
    const patch = {};
    for (const k of Object.keys(old)) {
      if (!Object.hasOwn(next, k)) patch[k] = null;
    }
    for (const k of ['verifiedWorkspaceHash', 'blueprintConversationVerified']) {
      if (Object.hasOwn(next, k) && next[k] !== old[k]) patch[k] = next[k];
    }
    if (Object.keys(patch).length) changes.push([JSON.stringify(patch), row.id, row.conversation_id, row.workspace_hash, row.payload_json]);
  }
  if (!changes.length) return;
  return withEvolutionWriteTransaction(writer => {
    const update = writer.prepare(`UPDATE friction_signals SET payload_json=json_patch(payload_json,?)
      WHERE id=? AND conversation_id=? AND workspace_hash=? AND payload_json=?`);
    for (const args of changes) {
      if (update.run(...args).changes !== 1) throw new Error('蓝图会话归属已变，等待下轮复核');
    }
  }, { dataDir, skipIfLocked, now });
}

/**
 * 早期采集器可能把临时工具目录当成会话工作区。仅复核有自动采集特征的语义证据。
 * 没有原始转录定位的 W1 记录遇摘要不可用时保留原归属，手工来源、蓝图和外部桥接不移动。
 * 投递错误的历史行原编号与已审状态随内容暂存；待判表不按时间淘汰。
 */
function recheckHistoricalRoutes(ctx, { dataDir, appDataDir, skipIfLocked, now }) {
  const key = 'semantic_signal_routing_v1';
  const reader = openEvolutionDb({ dataDir, readOnly: true });
  if (!reader) return;
  let cids;
  const query = `FROM friction_signals WHERE conversation_id <> ''
    AND signal_type IN ('degrade_event','user_feedback','memory_intent')
    AND CASE WHEN json_valid(payload_json) THEN
      json_type(payload_json,'$.verifiedWorkspaceHash') IS NULL AND (
        (signal_type='degrade_event' AND json_extract(payload_json,'$.source') IN ('stop','transcript'))
        OR (signal_type IN ('user_feedback','memory_intent')
          AND COALESCE(json_extract(payload_json,'$.source'),'transcript')='transcript'
          AND json_type(payload_json,'$.quote')='text' AND json_type(payload_json,'$.saved') IN ('true','false'))
      ) END`;
  try {
    if (reader.prepare('SELECT 1 FROM schema_meta WHERE key=?').get(key)) return;
    cids = reader.prepare('SELECT DISTINCT conversation_id ' + query).all().map(r => r.conversation_id);
  } finally { reader.close(); }

  prefetchSummaries(ctx.summaryById, cids, appDataDir);
  const routes = new Map();
  for (const cid of cids) {
    if (!isSafeConversationId(cid) || safeSignalIdentifier(cid) !== cid) continue;
    const scope = ctx.scopeFor(cid);
    const known = !scope.pending && evolveVerdictOf(cid, ctx).value === false;
    routes.set(cid, known ? scope.workspaceHash : null);
  }
  return withEvolutionWriteTransaction((db) => {
    if (db.prepare('SELECT 1 FROM schema_meta WHERE key=?').get(key)) return;
    const move = db.prepare('UPDATE friction_signals SET workspace_hash=? WHERE id=?');
    const remove = db.prepare('DELETE FROM friction_signals WHERE id=?');
    let hold;
    // 在锁内重取行内容和审阅状态，不能把复查期间刚标记的记录恢复成未审。
    for (const row of db.prepare('SELECT * ' + query).all()) {
      const cid = row.conversation_id;
      if (!routes.has(cid)) continue;
      const workspace = routes.get(cid);
      if (workspace !== null) {
        if (workspace !== row.workspace_hash) move.run(workspace, row.id);
        continue;
      }
      const payload = JSON.parse(row.payload_json);
      if (row.signal_type !== 'degrade_event' && !payload.entryHash && row.workspace_hash) continue;
      const archived = redactCredentialsDeep({
        uid: row.uid, ts: row.ts, signalType: row.signal_type, conversationId: cid,
        target: row.target, fingerprint: row.fingerprint, payload,
        original: { id: row.id, processed: row.processed, workspaceHash: row.workspace_hash }
      });
      if (archived.failed || archived.value.uid !== row.uid) throw new Error('历史线索无法安全暂存');
      if (!hold) {
        ensureHeldTable(db);
        hold = db.prepare('INSERT INTO evolve_pending_signals VALUES (?, ?, ?, ?)');
      }
      hold.run(row.uid, cid, JSON.stringify(archived.value), now);
      if (remove.run(row.id).changes !== 1) throw new Error('历史线索归属复核未提交');
    }
    db.prepare('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(key, '1');
  }, { dataDir, skipIfLocked, now });
}

/**
 * 正式写入失败时不执行本事务、不推进水位。落盘中断后重读按 uid 幂等。
 * 待判区只在实际出现待判数据时建立，不给正常采集增加写事务。
 */
function updateHeldSignals({ held, reviewed, restore, nowMs, dataDir, skipIfLocked }) {
  if (!held.length && !reviewed.size) return { skipped: false, value: 0 };
  const safe = held.map((sig) => {
    const uid = sig.uid || computeSignalUid({ ...sig, target: (sig.ids || []).join(',') });
    const clean = redactCredentialsDeepSafe({ ...sig, uid });
    if (!clean.uid || !clean.conversationId || !clean.signalType) throw new Error('待判线索清洗失败');
    return { uid: clean.uid, cid: clean.conversationId, json: JSON.stringify(clean) };
  });
  return withEvolutionWriteTransaction((db) => {
    ensureHeldTable(db);
    if (restore.length) {
      // 不借用普通新增通道，避免历史证据改号、重复补记或触发二次提案。
      const put = db.prepare(`INSERT INTO friction_signals
        (id,uid,ts,workspace_hash,conversation_id,signal_type,target,fingerprint,payload_json,processed)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM evolve_pending_signals WHERE uid=? AND signal_json=?)
        ON CONFLICT DO NOTHING`);
      for (const { sig, json } of restore) {
        const result = put.run(sig.original.id, sig.uid, sig.ts, sig.workspaceHash, sig.conversationId,
          sig.signalType, sig.target, sig.fingerprint, JSON.stringify(sig.payload), sig.original.processed, sig.uid, json);
        // 旧编号或 uid 已被占用时不覆盖、不换号，原始证据继续留待复核。
        if (result.changes !== 1) reviewed.set(sig.uid, false);
      }
    }
    const add = db.prepare(`
      INSERT INTO evolve_pending_signals VALUES (?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET signal_json=json_set(evolve_pending_signals.signal_json,'$.payload.interleavedFailure',json('true'))
      WHERE json_extract(excluded.signal_json,'$.signalType')='repeat_file_edit'
        AND json_extract(excluded.signal_json,'$.payload.interleavedFailure')=1
        AND json_extract(evolve_pending_signals.signal_json,'$.payload.interleavedFailure')=0
    `);
    for (const item of safe) add.run(item.uid, item.cid, item.json, nowMs);
    const remove = db.prepare('DELETE FROM evolve_pending_signals WHERE uid = ?');
    const retry = db.prepare('UPDATE evolve_pending_signals SET checked_ms = ? WHERE uid = ?');
    for (const [uid, settled] of reviewed) {
      if (settled) remove.run(uid);
      else retry.run(nowMs, uid);
    }
    return db.prepare('SELECT COUNT(*) AS n FROM evolve_pending_signals').get().n;
  }, { dataDir, skipIfLocked, now: nowMs });
}

function findGitRoot(startPath) {
  let dir = String(startPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  for (let i = 0; dir && i < GIT_ROOT_MAX_DEPTH; i += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const idx = dir.lastIndexOf('/');
    if (idx <= 0) break;
    const parent = dir.slice(0, idx);
    if (parent === dir || /^[A-Za-z]:$/.test(parent)) break;
    dir = parent;
  }
  return '';
}

/**
 * 仅为旧版单命令门禁保留目录提示。多命令、无目录或路径超出本次读取范围时不推断。
 */
function deriveGateWorkspace(transcriptPath, knownRoots) {
  const chunk = readTranscriptIncrementalChunk(transcriptPath, 0, BACKFILL_SCAN_BYTES);
  if (chunk.fileSize > BACKFILL_SCAN_BYTES || chunk.catchingUp) return '';
  let cwd = null;
  for (const entry of chunk.entries) {
    for (const call of extractToolCallsFromEntry(entry)) {
      if (call.kind !== 'command') continue;
      if (cwd !== null) return '';
      cwd = call.cwd;
    }
  }
  if (!cwd || !isAbsolute(cwd) || /^[/\\]{2}/.test(cwd) || cwd !== safeSignalIdentifier(cwd)) return '';
  const p = canonicalPathKeyOf(cwd);
  let best = null;
  for (const known of knownRoots) {
    if ((p === known.root || p.startsWith(`${known.root}/`)) && (!best || known.root.length > best.root.length)) {
      best = known;
    }
  }
  if (best) return best.workspaceHash;
  if (isAgentScratchPath(cwd)) return '';
  const gitRoot = findGitRoot(cwd);
  try {
    return gitRoot ? computeWorkspaceHash(gitRoot, { requireExists: false }) : '';
  } catch {
    return '';
  }
}

/**
 * 为历史上未解析出工作区归属的信号回填 workspace_hash（每个会话失败后 6 小时内不重试）
 */
function backfillMissingWorkspaces({ dataDir, appDataDir, state, nowMs, skipIfLocked }) {
  const tried = state.wsBackfillTried || {};
  state.wsBackfillTried = tried;
  let changed = false;
  for (const [cid, ts] of Object.entries(tried)) {
    if (nowMs - Number(ts || 0) > BACKFILL_TRIED_TTL_MS) {
      delete tried[cid];
      changed = true;
    }
  }

  const missing = listConversationsMissingWorkspace({ dataDir, limit: BACKFILL_LIST_LIMIT });
  const candidates = missing
    .filter((cid) => isSafeConversationId(cid) && safeSignalIdentifier(cid) === cid && !(tried[cid] && nowMs - tried[cid] < BACKFILL_RETRY_MS))
    .slice(0, BACKFILL_BATCH);
  if (candidates.length === 0) return { updated: 0, changed };

  const mapping = new Map();
  const inferredGates = new Set();
  const scopes = readConversationWorkspaceScopes(candidates, { appDataDir });
  for (const [cid, scope] of scopes) {
    if (scope.workspaceHash) mapping.set(cid, scope.workspaceHash);
  }
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain');
  const knownRoots = listRecordedWorkspaceMetas({ dataDir })
    .filter((m) => m.workspaceRoot && m.workspaceHash)
    .map((m) => ({
      root: canonicalPathKeyOf(m.workspaceRoot),
      workspaceHash: m.workspaceHash
    }));
  for (const cid of candidates) {
    // 摘要已确认无项目时，工具工作目录不能覆盖它。
    if (!mapping.has(cid) && scopes.get(cid).pending) {
      const file = transcriptPathFor(brainDir, cid);
      const ws = isManagedHomePath(dirname(brainDir), file) && deriveGateWorkspace(file, knownRoots);
      if (ws) {
        mapping.set(cid, ws);
        inferredGates.add(cid);
      }
    }
  }
  const res = backfillSignalWorkspaces(mapping, { dataDir, skipIfLocked, now: nowMs, inferredGates });
  if (res.skipped) {
    // 遇独占锁让步未写库：不记入冷却，下一轮立即重试
    return { updated: 0, changed };
  }
  for (const cid of candidates) {
    tried[cid] = nowMs;
  }
  const entries = Object.entries(tried).sort((a, b) => b[1] - a[1]);
  if (entries.length > MAX_BACKFILL_TRIED) {
    state.wsBackfillTried = Object.fromEntries(entries.slice(0, MAX_BACKFILL_TRIED));
  }
  return { updated: Number(res.updated || 0), changed: true };
}

// 本轮完整记账要等送达回填。这里只用同一套关联判据过滤补记，避免已经覆盖的纠正再出一条新记忆。
function relatedFallbacks(signals, dataDir, nowMs) {
  const covered = new Set();
  let db;
  try {
    const scopes = new Map();
    for (const sig of signals) {
      if (!['memory_intent', 'user_feedback'].includes(sig?.signalType) || sig.payload?.saved === true) continue;
      db ||= openEvolutionDb({ dataDir, readOnly: true });
      if (!db) break;
      const wsHash = sig.workspaceHash || '';
      if (!scopes.has(wsHash)) scopes.set(wsHash, readScanMemories(db, { dataDir, wsHash, nowMs }));
      const payload = redactCredentialsDeepSafe(sig.payload);
      const category = payload.category || payload.trigger || sig.target;
      const topic = { type: sig.signalType, category, key: sig.signalType + ':' + category };
      for (const memory of scopes.get(wsHash).values()) {
        if (sig.ts > memory.adoptedMs && signalMemoryRelation(triggersAt(memory, sig.ts), topic, { row: sig, payload })) {
          covered.add(sig);
          break;
        }
      }
    }
  } catch { /* 不能确认关联时保留原来的兜底 */ }
  finally { db?.close(); }
  return covered;
}

/**
 * 兜底补记（§5.2）：本轮未确认成功写入且无既有记忆关联的显式记忆意图逐条生成待审提案，纠正按工作区与类别合并。
 * resolveWorkspaceRoot(信号) 返回会话所在工作区根目录，按本轮写入落在工作区内外决定去向（§2.5）。
 * 登记工作区只读一次，读不到按空列表。写进另一个工作区时去向待定，与本工作区哈希相同则算工作区内。
 */
export function createFallbackMemoryProposals(signals, { dataDir, skipIfLocked = true, now = Date.now(), resolveWorkspaceRoot = null } = {}) {
  const out = { created: 0, merged: 0, rejected: 0 };
  let knownWorkspaces = null;
  if (!Array.isArray(signals) || !signals.some(s => ['memory_intent', 'user_feedback'].includes(s?.signalType))) return out;
  const reader = openEvolutionDb({ dataDir, readOnly: true });
  try {
    if (reader) {
      const scope = readVerificationScope(reader);
      signals = signals.filter(s => !scope.excludes(s?.workspaceHash, s?.conversationId));
    }
  } finally { reader?.close(); }
  const covered = relatedFallbacks(signals, dataDir, now);
  for (const sig of Array.isArray(signals) ? signals : []) {
    const type = String(sig?.signalType || '');
    if (type !== 'memory_intent' && type !== 'user_feedback') continue;
    const payload = sig.payload && typeof sig.payload === 'object' ? sig.payload : {};
    if (payload.saved === true || covered.has(sig)) continue;
    const base = {
      conversationId: String(sig.conversationId || ''),
      workspaceHash: String(sig.workspaceHash || ''),
      ts: Number(sig.ts) || 0,
      quote: String(payload.quote || ''),
      contextSummary: String(payload.contextSummary || '')
    };
    let workspaceRoot = '';
    if (type === 'memory_intent' && typeof resolveWorkspaceRoot === 'function') {
      try {
        workspaceRoot = String(resolveWorkspaceRoot(sig) || '');
      } catch {
        workspaceRoot = '';
      }
    }
    if (type === 'memory_intent' && knownWorkspaces === null) {
      try {
        const metas = listRecordedWorkspaceMetas({ dataDir });
        knownWorkspaces = Array.isArray(metas) ? metas : [];
      } catch {
        knownWorkspaces = [];
      }
    }
    const proposal = type === 'memory_intent'
      ? buildIntentProposal({ ...base, turn: payload.turn, workspaceRoot, writes: Array.isArray(payload.writes) ? payload.writes : [], knownWorkspaces: knownWorkspaces || [] })
      : buildCorrectionProposal({ ...base, category: String(payload.category || sig.target || '') });
    const res = createInboxProposal(proposal, { dataDir, skipIfLocked, now });
    if (res?.deduplicated) out.merged += 1;
    else if (res?.id) out.created += 1;
    else out.rejected += 1;
  }
  return out;
}

/**
 * 旧版可能先将缺摘要的意图投到全局，或借用了后来证实异号的父目录。
 * 只复核这两种来源、单会话且直接摘要已给出唯一工作区的待审项。原线索必须能逐字段
 * 重建旧提案。跨会话合并、路径路由、证据不全、人工改动或新键冲突均保留原样。
 */
function recheckPendingFallbacks(ctx, { dataDir, appDataDir, skipIfLocked, now }) {
  if (ctx.evolveProjectUnknown) return;
  const candidates = [];
  for (const p of listInboxProposals({ dataDir, status: 'pending', limit: 100 })) {
    const e = p.evidence;
    const correction = e.source === 'correction_fallback';
    if (!correction && e.source !== 'memory_intent_fallback') continue;
    const cid = correction ? (e.conversationIds?.length === 1 && e.conversationIds[0]) : e.conversationId;
    const ts = correction ? e.lastAt : e.at;
    if (!isSafeConversationId(cid) || !Number.isSafeInteger(ts) || e.routePending || e.writes?.length) continue;
    if (p.targetKind !== (p.workspaceHash ? 'memory_private' : 'memory_global')) continue;
    candidates.push({ p, cid, ts, correction });
  }
  prefetchSummaries(ctx.summaryById, candidates.map((c) => c.cid), appDataDir);
  const changed = [];
  for (const item of candidates) {
    const { p, cid } = item;
    const sum = summaryFor(ctx, cid);
    if (!sum?.projectId || sum.projectId === ctx.evolveProjectId || sum.workspaces?.length !== 1) continue;
    const { workspaceHash, workspaceRoot } = ctx.scopeFor(cid);
    if (!workspaceHash || !workspaceRoot || workspaceRoot !== sum.workspaces[0].path || workspaceHash === p.workspaceHash) continue;
    if (p.workspaceHash) {
      const parent = sum.parentConversationId || senderOf(ctx, cid);
      if (!isSafeConversationId(parent)) continue;
      const other = summaryFor(ctx, parent);
      if (!other?.projectId || other.projectId === sum.projectId || ctx.scopeFor(parent).workspaceHash !== p.workspaceHash) continue;
    }
    changed.push({ ...item, workspaceHash });
  }
  if (!changed.length) return;
  return withEvolutionWriteTransaction((db) => {
    const find = db.prepare(`SELECT id, workspace_hash, payload_json FROM friction_signals
      WHERE conversation_id=? AND ts=? AND signal_type=? ORDER BY id LIMIT 51`);
    // 锁内逐字段匹配，审批、合并与编辑中的任何一处变化都会使本次更新失效。
    const update = db.prepare(`UPDATE evolution_inbox SET workspace_hash=?, target_kind=?, dedupe_key=?,
      title=?, rationale=?, evidence_json=?, draft_payload_json=?
      WHERE id=? AND status='pending' AND decided_ms IS NULL AND estimated_token_tax IS NULL
        AND NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='inbox_file_intent:' || evolution_inbox.id)
        AND workspace_hash=? AND target_kind=? AND dedupe_key=? AND title=? AND rationale=?
        AND evidence_json=? AND draft_payload_json=?
        AND NOT EXISTS (SELECT 1 FROM evolution_inbox WHERE status='pending' AND dedupe_key=? AND id<>?)`);
    const move = db.prepare('UPDATE friction_signals SET workspace_hash=? WHERE id=? AND workspace_hash=?');
    let updated = 0;
    for (const { p, cid, ts, correction, workspaceHash } of changed) {
      const records = find.all(cid, ts, correction ? 'user_feedback' : 'memory_intent');
      if (!records.length || records.length > 50) continue;
      const rows = records.map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })).filter(({ payload }) =>
        payload.saved === false && (correction ? payload.category === p.evidence.category : payload.turn === p.evidence.turn));
      if (!rows.length || (!correction && rows.length !== 1) ||
          rows.some((r) => r.payload.writes?.length || ![p.workspaceHash, workspaceHash].includes(r.workspace_hash))) continue;
      const first = rows[0].payload;
      const build = (hash) => {
        const base = { conversationId: cid, ts, workspaceHash: hash, quote: first.quote, contextSummary: first.contextSummary };
        if (!correction) return buildIntentProposal({ ...base, turn: first.turn });
        const proposal = buildCorrectionProposal({ ...base, category: first.category });
        proposal.evidence.quotes = [...new Set(rows.map((r) => r.payload.quote))];
        const summaries = [...new Set(rows.map((r) => r.payload.contextSummary).filter(Boolean))];
        if (summaries.length) proposal.evidence.contextSummaries = summaries;
        return redactCredentialsDeepSafe(proposal);
      };
      const fields = (v) => [v.workspaceHash, v.targetKind, v.dedupeKey, v.title, v.rationale,
        JSON.stringify(v.evidence), JSON.stringify(v.draftPayload)];
      const next = build(workspaceHash);
      if (!update.run(...fields(next), p.id, ...fields(build(p.workspaceHash)), next.dedupeKey, p.id).changes) continue;
      for (const row of rows) move.run(workspaceHash, row.id, p.workspaceHash);
      updated++;
    }
    return { updated, unresolved: changed.length - updated };
  }, { dataDir, skipIfLocked, now }).value;
}

/**
 * 执行一次确定性摩擦采集：
 * 1. 若存在 CLI 独占锁（skipIfLocked=true），直接跳过
 * 2. 归并 pending-signals.jsonl
 * 3. 扫描近 24h 活跃、最多 20 个会话的转录，采集失败、反复编辑和语义线索
 * 4. 增量采集事件日志中的门禁、降级与逃生口，并从已登记工作区补采蓝图验证
 * 5. 消化未处理 memory_hit 与 user_correction（#memory-stale）回写 project_memories
 */
export function collectFrictionSignalsOnce({
  dataDir,
  appDataDir,
  now = Date.now(),
  maxSessions = DEFAULT_MAX_SESSIONS,
  windowMs = DEFAULT_WINDOW_MS,
  skipIfLocked = true,
  mergePending = true,
  workspaceByConversation = null,
  resolveStackTags = null,
  instantMemoryEnabled = null
} = {}) {
  const emptyCounts = {
    cmd_fail: 0,
    cmd_fail_then_fix: 0,
    repeat_file_edit: 0,
    gate_intercept: 0,
    escape_hatch: 0,
    degrade_event: 0,
    memory_intent: 0,
    user_feedback: 0
  };
  const baseResult = {
    skipped: false,
    scannedSessions: 0,
    inserted: 0,
    signalsByType: { ...emptyCounts },
    mergedPending: null,
    feedback: null
  };

  try {
    const nowMs = normalizeNowMs(now);
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked, now: nowMs })) {
      return { ...baseResult, skipped: true, reason: 'exclusive_lock' };
    }

    const recoveryOptions = { dataDir, appDataDir, now: nowMs, skipIfLocked };
    let recovery;
    try { recovery = prepareDeliveryRecovery(recoveryOptions); } catch { /* 无法核实备份时保留水位 */ }
    if (!recovery?.ok) return { ...baseResult, ok: false, reason: recovery?.reason || 'recovery_unavailable' };
    let mergedPending = { skipped: false, inserted: 0, truncated: false };
    if (mergePending) {
      mergedPending = mergePendingSignalsFile({ dataDir, now: nowMs, skipIfLocked });
      if (mergedPending.skipped) {
        return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
      }
    }

    const safeMaxSessions = Number.isFinite(Number(maxSessions)) && Number(maxSessions) > 0
      ? Math.trunc(Number(maxSessions))
      : DEFAULT_MAX_SESSIONS;
    const safeWindowMs = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
      ? Number(windowMs)
      : DEFAULT_WINDOW_MS;

    const statePath = getFrictionCollectorStatePath(dataDir);
    const state = readCollectorState(statePath);
    let stateDirty = false;

    const sessions = discoverRecentSessionTranscripts({
      appDataDir,
      nowMs,
      windowMs: safeWindowMs,
      maxSessions: safeMaxSessions,
      sessions: state.sessions
    });

    const convIds = sessions.map((s) => s.convId);
    const workspaceCtx = createWorkspaceContext(convIds, appDataDir, workspaceByConversation);
    const { summaryById, hashes: convWorkspaceMap, scopeFor } = workspaceCtx;
    const evolveCtx = {
      ...workspaceCtx,
      ...evolveProjectContext(dataDir),
      state,
      blueprintScopes: new Map(),
      outsideNoted: new Set(),
      expired: new Set(),
      dirty: false
    };
    // 窗口里批量查过的会话摘要之外（事件日志里的会话、子代理的父会话）按需再查；事件涉及的会话在处理事件前一次查完
    const collectedSignals = [];
    const held = [];
    const active = new Set(convIds);
    // 仅留本轮脱敏后的回复摘要，避免把 Stop 后的补测结果误作提醒发生前的上下文。
    const replies = new Map();
    let scannedSessions = 0;

    for (const item of sessions) {
      const prev = state.sessions[item.convId] || createEmptySessionState(item.convId);
      const summary = summaryById.get(item.convId);
      const directProject = summary?.projectId;
      const { workspaceHash: workspace, pending } = scopeFor(item.convId);
      const outside = directProject === OUTSIDE_PROJECT_ID && !pending && !workspace;
      // 尚未创建提炼项目时，缺少摘要不阻塞转录解析。归属未明的线索分别入待判区。
      const missingSummaryOnly = !summary && !evolveCtx.evolveProjectId && !evolveCtx.evolveProjectUnknown;
      const waitingForWorkspace = !workspace && !outside && ((pending && !missingSummaryOnly) || prev.evolvePending?.reason === 'workspace_gap' ||
        (prev.evolvePending && evolveCtx.evolveProjectId));
      const explicitEvolve = directProject && directProject === evolveCtx.evolveProjectId;
      const checkParents = !directProject && (evolveCtx.evolveProjectId || evolveCtx.evolveProjectUnknown);
      if (!prev.evolveChecked || (!prev.evolveExcluded && (explicitEvolve || waitingForWorkspace || checkParents))) {
        let verdict = evolveVerdictOf(item.convId, evolveCtx);
        if (verdict.value === false && waitingForWorkspace) {
          // 项目与工作区可能分轮到达。未读的记录也要等归属补齐，且下轮仍需复查 sender 链。
          verdict = { value: null, reason: 'workspace_gap' };
        }
        if (verdict.value === null) {
          prev.evolveChecked = false;
          const noted = notePendingEvolveCheck(prev.evolvePending, verdict.reason, nowMs);
          prev.evolvePending = noted.pending;
          prev.lastSeenMs = nowMs;
          state.sessions[item.convId] = prev;
          stateDirty = true;
          if (!noted.expired) continue;
          evolveCtx.expired.add(item.convId);
        } else if (!prev.evolveChecked || prev.evolveExcluded !== verdict.value || prev.evolvePending) {
          prev.evolveExcluded = verdict.value;
          prev.evolveChecked = true;
          prev.evolvePending = null;
          state.sessions[item.convId] = prev;
          stateDirty = true;
        }
      }
      if (prev.evolveExcluded) {
        // 确认提炼后清掉超时补采积累的未完成意图和调用，不能由闲置收口补出提案。
        if (prev.openIntent || prev.offset !== item.size || prev.lastMtimeMs !== item.mtimeMs) {
          state.sessions[item.convId] = {
            ...createEmptySessionState(item.convId), evolveChecked: true, evolveExcluded: true,
            offset: item.size, lastMtimeMs: item.mtimeMs, lastSeenMs: nowMs
          };
          stateDirty = true;
        }
        continue;
      }

      // 旧进度里的工作区可能是一次临时工具目录。不能用它为整轮对话推定归属。
      if (workspace !== prev.workspaceHash) {
        prev.workspaceHash = workspace;
        stateDirty = true;
      }
      const output = prev.evolveChecked && !pending ? collectedSignals : held;
      const finishIdle = () => {
        if (prev.openIntent && nowMs - Number(prev.openIntent.lastActivityTs || 0) >= INTENT_FINALIZE_IDLE_MS) {
          finalizeOpenIntent(prev, output, { conversationId: item.convId, workspaceHash: workspace });
          stateDirty = true;
        }
      };
      if (item.size === prev.offset && item.mtimeMs === prev.lastMtimeMs) {
        finishIdle();
        continue;
      }

      const replaced = prev.readCheckpoint && item.size >= prev.offset &&
        readCheckpoint(item.transcriptPath, prev.offset) !== prev.readCheckpoint;
      const chunk = readTranscriptIncrementalChunk(item.transcriptPath, replaced ? 0 : prev.offset,
        MAX_TRANSCRIPT_TAIL_BYTES, !replaced && prev.discardLine);
      if (replaced || (chunk.fileSize < prev.offset && chunk.nextOffset !== prev.offset)) {
        // 文件截短后从头重读，不让上次结尾的轮次、未收口意图或回执队列接到开头。
        prev.latestIntentTs = 0;
        prev.latestIntentTurn = 0;
        prev.openIntent = null;
        prev.pendingToolCalls = [];
        prev.editCounts = {};
        prev.editHistory = {};
        prev.emittedRepeats = [];
        prev.failureCount = 0;
        prev.lastAssistantSummary = '';
        prev.lastAssistantTs = 0;
        prev.userTurns = 0;
      }
      if (chunk.nextOffset !== prev.offset || item.mtimeMs !== prev.lastMtimeMs) {
        stateDirty = true;
      }

      prev.offset = chunk.nextOffset;
      prev.discardLine = chunk.discardLine;
      prev.catchingUp = chunk.catchingUp;
      prev.lastMtimeMs = item.mtimeMs;
      prev.lastSeenMs = nowMs;

      if (chunk.entries.length > 0) {
        scannedSessions += 1;
        const timeline = [];
        if (prev.lastAssistantTs) timeline.push({ ts: prev.lastAssistantTs, summary: prev.lastAssistantSummary });
        replies.set(item.convId, timeline);
        const extracted = extractTranscriptFrictionSignals(chunk.entries, prev, {
          conversationId: item.convId,
          workspaceHash: workspace,
          readEvidence: readEvidenceFor(appDataDir, item.convId, item.transcriptPath),
          onAssistantSummary: (ts, summary) => timeline.push({ ts, summary }),
          finalizeIdle: false,
          now: nowMs
        });
        for (const sig of extracted) output.push(sig);
        if (prev.readCheckpoint || extracted.some(sig => sig.signalType === 'memory_get_call')) {
          prev.readCheckpoint = readCheckpoint(item.transcriptPath, prev.offset);
        }
      }

      if (!chunk.catchingUp) finishIdle();
      state.sessions[item.convId] = prev;
    }

    const eventsRes = collectEventsSignals({
      dataDir,
      state,
      convWorkspaceMap,
      now: nowMs
    });
    const blueprints = collectBlueprintSignals({
      state, now: nowMs, workspaces: [...convIds.map(scopeFor), ...listRecordedWorkspaceMetas({ dataDir })]
    });
    if (eventsRes.changed || blueprints.changed) stateDirty = true;
    // 先按 uid 合并滚动后重读的事件，保留第一次看到的顺序与内容，再限制状态文件中的队列长度。
    const pendingEvents = new Map();
    for (const sig of [...state.deferredEvents, ...eventsRes.signals, ...blueprints.signals]) {
      if (sig.uid && !pendingEvents.has(sig.uid)) pendingEvents.set(sig.uid, sig);
    }
    const hadDeferred = state.deferredEvents.length > 0;
    try {
      const review = { dataDir, appDataDir, skipIfLocked, now: nowMs };
      if (recheckBlueprintContexts(evolveCtx, review)?.skipped || recheckHistoricalRoutes(evolveCtx, review)?.skipped) {
        return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
      }
    } catch {
      return { ...baseResult, ok: false, reason: 'route_recheck_failed', mergedPending };
    }
    const waiting = readHeldSignals(dataDir);
    const reviewed = new Map();
    const restore = [];
    const archivedUids = new Set();
    const ids = [...pendingEvents.values()].map((sig) => sig.conversationId).concat(waiting.map((row) => row.conversation_id));
    prefetchSummaries(summaryById, ids, appDataDir);
    const verdictFor = (cid) => {
      if (!cid) return false;
      if (active.has(cid)) {
        const session = state.sessions[cid];
        return session?.evolveChecked ? session.evolveExcluded : null;
      }
      return resolveOutsideEvolveVerdict(cid, evolveCtx, nowMs);
    };
    const routeEvent = (sig) => {
      // 蓝图已绑定自己的工作区，Stop 和转录都必须等同一套会话归属。
      if (sig.signalType === 'degrade_event' && sig.payload?.source === 'blueprint' && sig.workspaceHash) return true;
      const cid = sig.conversationId;
      const scope = scopeFor(cid);
      if (sig.signalType === 'gate_intercept' || sig.signalType === 'escape_hatch') {
        sig.workspaceHash ||= scope.workspaceHash;
        if (sig.payload && scope.workspaceHash && scope.workspaceHash === sig.workspaceHash) {
          sig.payload.verifiedWorkspaceHash = sig.workspaceHash;
        }
        return true;
      }
      sig.workspaceHash = scope.workspaceHash;
      return !cid || (!scope.pending && (Boolean(scope.workspaceHash) || !evolveCtx.evolveProjectId ||
        summaryById.get(cid)?.projectId === OUTSIDE_PROJECT_ID));
    };
    for (const row of waiting) {
      const cid = row.conversation_id;
      const excluded = verdictFor(cid);
      pendingEvents.delete(row.uid);
      const sig = redactCredentialsDeepSafe(JSON.parse(row.signal_json));
      if (sig.uid !== row.uid || sig.conversationId !== cid) throw new Error('待判线索标识不一致');
      if (sig.original) archivedUids.add(row.uid);
      const accepted = excluded === false && routeEvent(sig);
      reviewed.set(row.uid, accepted || (excluded === true && !sig.original));
      if (!accepted) continue;
      if (sig.original) restore.push({ sig, json: row.signal_json });
      else collectedSignals.push(sig);
    }
    const stillDeferred = [];
    for (const sig of pendingEvents.values()) {
      const cid = String(sig.conversationId || '').trim();
      const excluded = verdictFor(cid);
      if (excluded === false) {
        (routeEvent(sig) ? collectedSignals : held).push(sig);
      } else if (excluded === null) {
        if (evolveCtx.expired.has(cid) || stillDeferred.length >= MAX_DEFERRED_EVENT_SIGNALS) held.push(sig);
        else stillDeferred.push(sig);
      }
    }
    if (evolveCtx.dirty) stateDirty = true;
    const nextDeferred = stillDeferred.map((sig) => redactCredentialsDeepSafe(sig)).filter((sig) => sig && typeof sig.uid === 'string');
    if (hadDeferred || nextDeferred.length > 0) stateDirty = true;
    // 暂存的会话已不在采集状态里也不再出现时，复查记录随之清理
    const deferredCids = new Set(nextDeferred.map((sig) => String(sig.conversationId || '')));
    for (const cid of Object.keys(state.evolvePendingOutside)) {
      if (!deferredCids.has(cid)) {
        delete state.evolvePendingOutside[cid];
        stateDirty = true;
      }
    }
    // 旧版待判区可能只有调用意图，没有成功回执。不能把这种记录用于归因。
    const memoryGetCalls = new Map();
    for (let i = collectedSignals.length - 1; i >= 0; i -= 1) {
      if (archivedUids.has(collectedSignals[i]?.uid)) {
        collectedSignals.splice(i, 1);
      } else if (collectedSignals[i]?.signalType === 'memory_get_call') {
        const receipt = collectedSignals[i];
        if (receipt.receiptTs && receipt.uid && (!memoryGetCalls.has(receipt.uid) || receipt.rejected)) {
          memoryGetCalls.set(receipt.uid, receipt);
        }
        collectedSignals.splice(i, 1);
      }
    }

    for (const call of recoverReadReceipts(recovery, recoveryOptions)) {
      if (!memoryGetCalls.get(call.uid)?.rejected) memoryGetCalls.set(call.uid, call);
    }
    // 旧版暂存键包含回执秒值，补齐宿主时钟后以新证据覆盖同一请求，不再作为竞争者。
    for (const call of memoryGetCalls.values()) {
      if (call.legacyUid && call.legacyUid !== call.uid) memoryGetCalls.delete(call.legacyUid);
    }
    let fallbackEnabled = instantMemoryEnabled;
    if (fallbackEnabled === null || fallbackEnabled === undefined) {
      try {
        fallbackEnabled = loadSettings({ dataDir })?.modules?.quotaGuard?.evolution?.instantMemoryEnabled !== false;
      } catch {
        fallbackEnabled = true;
      }
    }

    let inserted = 0;
    if (collectedSignals.length > 0) {
      for (const sig of collectedSignals) {
        const cid = sig.conversationId;
        if (sig.signalType === 'degrade_event' && sig.payload?.source === 'blueprint' &&
          !verifyBlueprintConversation(evolveCtx, cid, sig.workspaceHash, sig.payload)) continue;
        if (!sig.payload || !isSafeConversationId(cid)) continue;
        if (sig.signalType === 'memory_intent' || sig.signalType === 'user_feedback' || sig.signalType === 'degrade_event') {
          sig.payload.verifiedWorkspaceHash = sig.workspaceHash;
        }
        const parent = summaryById.get(cid)?.parentConversationId || senderOf(evolveCtx, cid);
        if (isSafeConversationId(parent) && parent !== cid) {
          sig.payload.isChild = true;
          sig.payload.parentConversationId = safeSignalIdentifier(parent);
        }
        if (sig.signalType === 'degrade_event' && sig.payload.source !== 'transcript') {
          const session = state.sessions[cid];
          const before = replies.get(cid)?.findLast((r) => r.ts <= sig.ts);
          if (before) sig.payload.contextSummary = before.summary;
          else if (session?.lastAssistantTs && session.lastAssistantTs <= sig.ts) {
            sig.payload.contextSummary = session.lastAssistantSummary;
          }
        }
      }
      const insertRes = insertFrictionSignals(collectedSignals, {
        dataDir,
        skipIfLocked,
        now: nowMs
      });
      if (insertRes.skipped) {
        return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
      }
      if (insertRes.ok === false) {
        return { ...baseResult, ok: false, reason: insertRes.error || 'insert_failed', mergedPending };
      }
      inserted = Number(insertRes.inserted || 0);
      for (const sig of collectedSignals) {
        if (Object.prototype.hasOwnProperty.call(baseResult.signalsByType, sig.signalType)) {
          baseResult.signalsByType[sig.signalType] += 1;
        }
      }
      // 自动记忆开关关闭时线索照常入库，但不生成兜底补记提案
      baseResult.fallbackProposals = fallbackEnabled
        ? createFallbackMemoryProposals(collectedSignals, {
          dataDir,
          skipIfLocked,
          now: nowMs,
          resolveWorkspaceRoot: (sig) => {
            const scope = scopeFor(sig.conversationId);
            return scope.workspaceHash === sig.workspaceHash ? scope.workspaceRoot : '';
          }
        })
        : { created: 0, merged: 0, rejected: 0, disabled: true };
    }

    const feedback = consumeMemoryFeedbackSignals({
      dataDir,
      now: nowMs,
      skipIfLocked,
      resolveStackTags
    });
    if (feedback.skipped) {
      return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
    }

    // 跨轮待判沿用回执 uid 和复核队列。状态提交失败、写锁冲突后，下一轮可重试且不会二次认领。
    let deliveryBackfill = { memoryGet: 0, dispatchBrief: 0 };
    try {
      const getRes = backfillMemoryGetConversations([...memoryGetCalls.values()].map(c => {
        const parent = summaryById.get(c.conversationId)?.parentConversationId || senderOf(evolveCtx, c.conversationId);
        const parentConversationId = isSafeConversationId(parent) && parent !== c.conversationId ? parent : '';
        return { ...c, parentConversationId, isSubsession: Boolean(parentConversationId) };
      }), { dataDir, now: nowMs, skipIfLocked });
      if (getRes.error || getRes.skipped) return { ...baseResult, ok: false, reason: 'receipt_retry' };
      for (const uid of getRes.pending) {
        // 原件比对清单只用于本轮事务，后续重试不把旧回执正文或已变的行快照带入队列。
        delete memoryGetCalls.get(uid).priorReceipts;
        if (reviewed.has(uid)) reviewed.set(uid, false);
        else held.push(memoryGetCalls.get(uid));
      }
      const briefRes = backfillDispatchBriefConversations({
        dataDir,
        now: nowMs,
        skipIfLocked,
        resolveChildren: (parentId, names) => dispatchWorkers(parentId, names, appDataDir, workspaceCtx)
      });
      if (briefRes.error || briefRes.skipped) return { ...baseResult, deliveryBackfill, ok: false, reason: 'dispatch_retry' };
      finishDeliveryRecovery(recovery, recoveryOptions);
      deliveryBackfill = { memoryGet: Number(getRes.updated || 0), dispatchBrief: Number(briefRes.updated || 0) };
    } catch {
      return { ...baseResult, ok: false, reason: 'delivery_retry' };
    }

    let backfill = { updated: 0, changed: false };
    try {
      backfill = backfillMissingWorkspaces({ dataDir, appDataDir, state, nowMs, skipIfLocked });
    } catch {
      backfill = { updated: 0, changed: false };
    }
    if (backfill.changed) stateDirty = true;

    if (fallbackEnabled) {
      try {
        const review = recheckPendingFallbacks(evolveCtx, { dataDir, appDataDir, skipIfLocked, now: nowMs });
        if (review) baseResult.fallbackReview = review;
      } catch {
        // 旧证据不可核实时不动原提案，不影响本轮新线索的采集。
        baseResult.fallbackReview = { failed: true };
      }
    }

    const heldResult = updateHeldSignals({ held, reviewed, restore, dataDir, nowMs, skipIfLocked });
    if (heldResult.skipped) return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
    if (stateDirty) {
      state.updatedAt = nowMs;
      state.sessions = pruneCollectorSessions(state.sessions, nowMs);
      // 暂存事件与线索入库同一轮落盘：入库失败或被独占锁让步时上面已提前返回、不写状态，下一轮按旧水位重来
      state.deferredEvents = nextDeferred;
      atomicWriteFileSync(statePath, JSON.stringify(state) + '\n');
    }

    return {
      skipped: false,
      scannedSessions,
      inserted,
      signalsByType: baseResult.signalsByType,
      fallbackProposals: baseResult.fallbackProposals || { created: 0, merged: 0 },
      ...(baseResult.fallbackReview ? { fallbackReview: baseResult.fallbackReview } : {}),
      mergedPending,
      feedback,
      deliveryBackfill,
      ...(recovery.done ? {} : { recovery: { done: recovery.next.done, checked: recovery.calls.length } }),
      backfilledWorkspaceSignals: backfill.updated,
      deferredEvents: nextDeferred.length,
      heldSignals: heldResult.value,
      evolvePendingSessions: Object.values(state.sessions).filter((s) => s?.evolvePending).length + Object.keys(state.evolvePendingOutside).length
    };
  } catch {
    return baseResult;
  }
}
