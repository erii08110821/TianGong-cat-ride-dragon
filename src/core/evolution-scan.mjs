/**
 * 天工（TianGong）主动演进语义提炼：主题聚类扫描、审阅水位与定点取证
 * - scan：按类别聚合命令、纠正、降级与记忆意图；附样本、跨工作区计数、关联记忆、复发与实际送达
 * - mark-reviewed：按 scan 返回的 untilId / cutoffTs 确定性重算同一批线索并标记已审阅（含窗口外过期线索）
 * - evidence：按聚类键定点抽取 transcript 上下文（失败输出与随后的处置步骤）
 * - 输出里的样本、取证片段与时间线一律先脱敏再截断，整体再脱敏一次（经命令输出与「天工演进」本轮目录交给提炼会话）
 * - 零第三方依赖、Fail-Open、UTF-8 无 BOM
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, sleepSyncMs } from './atomic-fs.mjs';
import { getAntigravityRoot, readConversationSummaries } from './antigravity-db.mjs';
import {
  SHELL_LEVEL_ERROR_CATEGORIES,
  classifyErrorCategory,
  isNoiseErrorCategory
} from './error-fingerprint.mjs';
import { EVOLVE_SIGNAL_TYPES } from './evolution-contract.mjs';
import { automaticScope } from './evolution-scheduler-scope.mjs';
import { readVerificationScope, verificationSql } from './verification-scope.mjs';
import { verificationEvidenceFilter } from './evolution-policy.mjs';
import { annotateRecurrences, readScanMemories } from './evolution-attribution.mjs';
import { correctionLabel, degradeReasonLabel } from './evolution-feedback.mjs';
import { noiseEditSql } from './evolution-noise.mjs';
import { failedTestFile } from './evolution-test-failure.mjs';
import { evaluateSingleMemoryAnchors } from './evolution-engine.mjs';
import {
  getEvolutionDbPath,
  openEvolutionDb,
  readWorkspaceMeta,
  recordWorkspaceMeta
} from './evolution-store.mjs';
import {
  canonicalEditFileKey,
  extractCommandOutcome,
  extractToolCallsFromEntry,
  pendingToolBatch,
  isAgentScratchPath,
  parseTranscriptLine,
  readConversationWorkspaceScopes,
  readEvolveSignalScope,
  transcriptEntryHash
} from './friction-collector.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { cleanUserInputText } from './memory-intent.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { assertManagedFile, resolveTiangongHomeForData } from './tiangong-home.mjs';
import { extractCommandProgram, isSafeConversationId } from './insights-contract.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

const DAY_MS = 24 * 3600 * 1000;
export const SCAN_MAX_CLUSTERS = 60;
export const SEMANTIC_EVOLVE_ROTATION_COOLDOWN_MS = 2 * 3600 * 1000;
const MAX_SAMPLES_MULTI = 3;
const MAX_SAMPLES_SINGLE = 1;
const MAX_CLUSTER_CONVERSATIONS = 8;
const MAX_CLUSTER_FIXES = 2;
const MAX_CLUSTER_FINGERPRINTS = 10;
const MAX_COVERAGE_INBOX = 60;
const MAX_COVERAGE_MEMORIES = 80;
const SAMPLE_CMD_CHARS = 220;
const SAMPLE_ERR_CHARS = 280;
const SINGLE_CMD_CHARS = 140;
const SINGLE_ERR_CHARS = 180;
const EVIDENCE_DEFAULT_ITEMS = 4;
const EVIDENCE_MAX_ITEMS = 6;
const EVIDENCE_FOCUS_CHARS = 1500;
const EVIDENCE_STEP_CHARS = 360;
const EVIDENCE_BEFORE_STEPS = 2;
const EVIDENCE_AFTER_STEPS = 6;
const EVIDENCE_TIMELINE_MAX = 14;
const MAX_TRANSCRIPT_READ_BYTES = 24 * 1024 * 1024;
const UPDATE_CHUNK_SIZE = 400;
// 审阅票据记录 evolution.db 线索编号，与库同在天工目录：<天工目录>/state/evolve-review/
const REVIEW_TICKET_DIR = 'evolve-review';
export const LEGACY_REVIEW_TICKET_DIR = REVIEW_TICKET_DIR;
const REVIEW_TICKET_TTL_MS = 3 * DAY_MS;
const MAX_REVIEW_TICKET_BYTES = 4 * 1024 * 1024;
const MAX_BUSY_RETRIES = 6;

const SHELL_LEVEL_SET = new Set(SHELL_LEVEL_ERROR_CATEGORIES);
const SEMANTIC_TYPES = new Set(['user_feedback', 'degrade_event', 'memory_intent']);
const SCRIPT_RUNNERS = new Set(['node', 'python', 'python3', 'py', 'pwsh', 'powershell', 'bun', 'deno', 'tsx', 'ts-node']);
const CMD_WRAPPER_RE = /^command exited with code \d+\.?\s*(?:command output:)?\s*/i;
const HEADER_LINE_RE = /^(?:Created At|Completed At):[^\n]*\n?/gim;

const CATEGORY_HINTS = Object.freeze({
  pwsh_parser_error: 'PowerShell 提前解析内联脚本中的引号、正则方括号或花括号导致语法错误',
  module_not_found: '模块或依赖解析失败（常见于临时脚本位置、裸包名或相对路径导入）',
  test_failure: '测试失败：开发迭代中的正常红灯不必沉淀，仅当同一测试跨会话反复失败或暴露共性陷阱时提炼',
  inline_script_syntax: '内联脚本（node -e / python -c 等）语法错误，多与 Shell 转义有关',
  regex_parse_error: '正则表达式在传参或转义后被破坏',
  unknown_cli_option: 'CLI 子命令或参数用法错误',
  path_not_found: '路径或文件不存在（含软链接目录、错误相对路径）',
  permission_denied: '权限不足或文件被占用',
  build_error: '编译或类型检查失败：多为开发迭代，仅反复出现的同类陷阱值得沉淀',
  runtime_error: '运行时类型或引用错误',
  network_error: '网络抖动或外部服务不可达：通常属一次性环境故障，默认剔除',
  timeout: '执行超时',
  git_error: 'Git 操作失败',
  other: '未归类报错（按原始指纹聚合）',
  repeat_file_edit: '反复编辑：跨会话或与失败交替时结合取证判断；旧记录可能缺少交替标记',
  gate_intercept: '天工门禁拦截：反复拦截可能意味着流程习惯需调整或门禁阈值需校准',
  review_defect: '审查发现的缺陷模式'
});

function topicHint({ type, category }) {
  if (type === 'user_feedback') return '用户纠正：' + correctionLabel(category);
  if (type === 'degrade_event') return '降级原因：' + degradeReasonLabel(category);
  if (type === 'memory_intent') return '显式记忆意图：核对成功回执、已有记录与待审提案，避免重复补记';
  return Object.hasOwn(CATEGORY_HINTS, category) ? CATEGORY_HINTS[category] : CATEGORY_HINTS[type] || '';
}

// =============================================================================
// 1. 通用辅助
// =============================================================================

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

/**
 * 样本、取证片段与时间线的统一截断：先按统一凭据规则脱敏，再合并空白、截断（transcript 原文与旧库行里的凭据
 * 不会以原文或残片形式进入 scan / evidence 输出与「天工演进」本轮目录）
 */
function clip(text, max) {
  const s = redactCredentialText(String(text ?? '')).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function stripCommandWrapper(text) {
  return String(text ?? '').replace(HEADER_LINE_RE, '').trim().replace(CMD_WRAPPER_RE, '').trim();
}

function safeParseObject(raw) {
  try {
    const val = JSON.parse(String(raw || '{}'));
    return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
  } catch {
    return {};
  }
}

function toIso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString().replace(/\.\d{3}Z$/, 'Z') : '';
}

function resolveSinceDays(sinceDays) {
  const n = Number(sinceDays);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

function resolveWorkspace(workspaceRoot) {
  const normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
  const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
  return { normRoot, wsHash };
}

export function displayPathForWorkspace(rawPath, normRoot) {
  // Windows 的 URI 摘要不带长路径前缀，编辑工具的绝对路径可能带。此处只为展示和 glob 比对归一。
  const normalize = value => String(value || '').trim().replace(/\\/g, '/')
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, '').replace(/^\/\/\?\/UNC\//i, '//');
  const p = normalize(rawPath);
  if (!p || !normRoot) return p;
  try {
    const rel = relative(resolve(normalize(normRoot)), resolve(p)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel;
  } catch {
    // 无法计算相对路径时保留原路径
  }
  return p;
}

function resolveCommandTool(command, program) {
  const prog = String(program || '').trim().toLowerCase();
  if (!SCRIPT_RUNNERS.has(prog)) return prog || 'unknown';
  const tokens = String(command || '').match(/"[^"]*"|'[^']*'|\S+/g) || [];
  for (let i = 1; i < tokens.length && i < 8; i += 1) {
    const tok = tokens[i].replace(/^["']|["']$/g, '');
    if (!tok || tok.startsWith('-')) continue;
    if (/\.(?:m?js|cjs|ts|py|ps1)$/i.test(tok)) {
      return `${prog}/${basename(tok.replace(/\\/g, '/')).toLowerCase()}`;
    }
    break;
  }
  return prog;
}

// =============================================================================
// 2. 主题聚类与确定性线索选取
// =============================================================================

// 旧库可能含未清洗的原文。先检查再做路径归一、命令拆分和大小写转换。
// 需保持区分度的标识符用稳定摘要，展示字段保留脱敏后的上下文。
function safeIdentifier(raw, clean = redactCredentialText(raw)) {
  if (raw === clean) return raw;
  return 'redacted-' + createHash('sha256').update(String(raw)).digest('hex').slice(0, 24);
}

export function prepareEvolutionSignal(source, payload = null) {
  const input = payload ?? source?.payload;
  const raw = input && typeof input === 'object' ? input : safeParseObject(source?.payload_json);
  const checked = redactCredentialsDeep(raw);
  const data = checked.failed ? {} : checked.value;
  for (const key of ['program', 'filePath', 'testFile', 'rule', 'category', 'trigger']) {
    if (!checked.failed && typeof raw[key] === 'string') data[key] = safeIdentifier(raw[key], data[key]);
  }
  const conv = String(source?.conversation_id ?? source?.conversationId ?? '');
  const row = {
    id: source?.id, ts: source?.ts, noiseEdit: source?.noiseEdit === 1,
    signal_type: safeIdentifier(String(source?.signal_type ?? source?.signalType ?? '')),
    fingerprint: safeIdentifier(String(source?.fingerprint || '')),
    target: redactCredentialText(source?.target),
    conversation_id: safeIdentifier(conv)
  };
  row.skipTranscript = row.conversation_id !== conv;
  return { row, payload: data };
}

/**
 * 计算单条原始线索的聚类描述（噪声线索返回 { noise: true }）
 */
export function deriveSignalCluster(row, payload = null) {
  return describeCluster(prepareEvolutionSignal(row, payload));
}

export function describeCluster({ row, payload: data }) {
  const type = row.signal_type.trim();
  const fp = row.fingerprint.trim();

  if (SEMANTIC_TYPES.has(type)) {
    const category = clip(data.category || (type === 'memory_intent' && data.trigger) || row.target, 80) || 'unknown';
    return { key: type + ':' + category, type, category, tool: '' };
  }

  if (type === 'cmd_fail') {
    const errText = [data.errorSummary, data.normalizedError].filter(Boolean).join('\n') || String(row?.target || '');
    const original = typeof data.category === 'string' && data.category || classifyErrorCategory(errText);
    if (isNoiseErrorCategory(original)) return { noise: true, category: original };
    const command = String(data.command || row?.target || '');
    const testFile = typeof data.testFile === 'string' ? data.testFile : failedTestFile(command, errText, original);
    const category = testFile === null ? original : 'test_failure';
    const program = String(data.program || '').trim().toLowerCase() ||
      String(extractCommandProgram(command.replace(/^[\s"'`]+/, '')) || '').trim().toLowerCase() ||
      'unknown';
    if (category === 'other') {
      return { key: `cmd_fail:${program}:fp:${fp || 'none'}`, type, category, tool: program };
    }
    if (SHELL_LEVEL_SET.has(category)) {
      return { key: `cmd_fail:${category}`, type, category, tool: '' };
    }
    if (category === 'test_failure') {
      // 沿用 test/ 直属文件的既有主题键，其他目录保留相对路径，避免不同子包同名测试合并。
      const target = (testFile || 'unknown').replace(/^test\/(?=[^/]+$)/, '');
      return { key: `cmd_fail:test_failure:${target}`, type, category, tool: target };
    }
    if (category === 'unknown_cli_option') {
      const tool = resolveCommandTool(command, program);
      return { key: `cmd_fail:unknown_cli_option:${tool}`, type, category, tool };
    }
    return { key: `cmd_fail:${category}:${program}`, type, category, tool: program };
  }

  if (type === 'repeat_file_edit') {
    if (row.noiseEdit) return { noise: true, category: 'noise_development_iteration' };
    const filePath = String(data.filePath || row?.target || '');
    if (isAgentScratchPath(filePath)) return { noise: true, category: 'noise_agent_scratch' };
    const fileKey = fp || canonicalEditFileKey(filePath) || 'unknown';
    return { key: `repeat_file_edit:${fileKey}`, type, category: 'repeat_file_edit', tool: '' };
  }

  if (type === 'gate_intercept') {
    const rule = String(data.rule || fp || row?.target || 'unknown').trim() || 'unknown';
    return { key: `gate_intercept:${rule}`, type, category: 'gate_intercept', tool: rule };
  }

  const fallback = fp || clip(row?.target, 60) || 'unknown';
  return { key: `${type || 'signal'}:${fallback}`, type, category: type || 'other', tool: '' };
}

function compareClusters(a, b) {
  return (b.convLast.size - a.convLast.size) ||
    (b.ids.length - a.ids.length) ||
    (b.lastTs - a.lastTs) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

// 蓝图的工作区只证明阶段事件归属。旧记录曾将这个哈希误作对话证明，
// 所以要求采集时独立核实且当前仍能核实。缺摘要或换项目时不关联对话和派工。
export function restrictBlueprintContext(inputs, wsHash, appDataDir) {
  const blueprints = inputs.filter(({ row, payload }) =>
    row.signal_type === 'degrade_event' && payload.source === 'blueprint');
  if (!blueprints.length) return;
  const ids = new Set();
  for (const { row, payload } of blueprints) {
    if (payload.blueprintConversationVerified === true && payload.verifiedWorkspaceHash === wsHash &&
        !row.skipTranscript && isSafeConversationId(row.conversation_id)) ids.add(row.conversation_id);
  }
  let scopes;
  try {
    const root = getAntigravityRoot(appDataDir);
    if (ids.size && assertManagedFile(root, join(root, 'conversation_summaries.db'))) {
      scopes = readConversationWorkspaceScopes([...ids], { appDataDir: root, summaryOnly: true });
    }
  } catch { /* 无法复核时仅保留阶段事实 */ }
  for (const { row, payload } of blueprints) {
    const current = scopes?.get(row.conversation_id);
    if (current && !current.pending && current.workspaceHash === wsHash &&
        payload.blueprintConversationVerified === true && payload.verifiedWorkspaceHash === wsHash) continue;
    row.skipTranscript = true;
    row.conversation_id = '';
    delete payload.contextSummary;
    delete payload.isChild;
    delete payload.parentConversationId;
  }
}

// 同一批只核验一次会话角色。只取编号和已采集的父关系，不打开跨项目转录。
// 用查询内的同名视图同时约束主行和 noiseEditSql 的关联行，不改原件及 processed。
function scanSignalView(db, { dataDir, appDataDir, wsHash, cutoffTs, nowMs, untilId, scope, verification = readVerificationScope(db) }, mode) {
  const types = [...EVOLVE_SIGNAL_TYPES, 'cmd_fail_then_fix'];
  const ids = new Set(), parents = new Map(), unassigned = new Set();
  const local = mode === 'scan' ? '' : 'AND workspace_hash = ?';
  const since = mode === 'evidence' ? 'ts >= ?' : '(ts >= ? OR (workspace_hash = ? AND processed = 0))';
  const disabled = new Set(verification.hashes);
  const rows = db.prepare(`SELECT DISTINCT conversation_id, workspace_hash,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.parentConversationId') END AS parent
    FROM friction_signals WHERE ${scope ? '' : "conversation_id <> '' AND"} id <= ? AND ts <= ? ${local} AND ${since}
      AND signal_type IN (${types.map(() => '?').join(',')})`);
  for (const row of rows.iterate(untilId, nowMs, ...(local ? [wsHash] : []), cutoffTs,
    ...(mode === 'evidence' ? [] : [wsHash]), ...types)) {
    if (verification.excludes(row.workspace_hash, row.conversation_id)) continue;
    if (scope && !scope.allows(row.workspace_hash)) {
      disabled.add(row.workspace_hash);
      continue;
    }
    if (!row.conversation_id) continue;
    ids.add(row.conversation_id);
    if (!row.workspace_hash) unassigned.add(row.conversation_id);
    if (isSafeConversationId(row.parent)) parents.set(row.conversation_id, row.parent);
  }
  const { verdicts, unresolved } = readEvolveSignalScope([...ids], { dataDir, appDataDir, parents, unassigned });
  const excluded = [...verification.conversations, ...[...ids].filter(cid => verdicts.get(cid) !== false)];
  if (!excluded.length && !unresolved.size && !disabled.size) return { sql: '', args: [] };
  return {
    sql: `WITH friction_signals AS NOT MATERIALIZED (
      SELECT * FROM main.friction_signals WHERE conversation_id NOT IN (SELECT value FROM json_each(?))
        AND (workspace_hash <> '' OR conversation_id NOT IN (SELECT value FROM json_each(?)))
        AND workspace_hash NOT IN (SELECT value FROM json_each(?))
    ) `,
    args: [JSON.stringify(excluded), JSON.stringify([...unresolved]), JSON.stringify([...disabled])]
  };
}

function loadEvolveSelection(db, { view, wsHash, appDataDir, cutoffTs, untilId, includeProcessed = false, signalId = null, nowMs, attributed = false }) {
  const types = [...EVOLVE_SIGNAL_TYPES];
  const placeholders = types.map(() => '?').join(', ');
  // 2 表示归因回路已处理，1 保留人工审阅事实。已审行后来也可能被归因。
  const processedClause = attributed ? `AND (processed = 2 OR (processed = 1 AND id IN (
    SELECT CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.signalId') END
      FROM memory_events WHERE workspace_hash = ? AND ts BETWEEN ? AND ? AND NOT ${verificationSql()}
        AND event_type IN ('failed','missed','related') AND json_valid(detail_json)
        AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.source') = 'attribution' END
  )))` : includeProcessed ? '' : 'AND processed = 0';
  const rows = db.prepare(view.sql + `
    SELECT id, ts, conversation_id, signal_type, target, fingerprint, payload_json,
           ${noiseEditSql({ cutoffTs, untilId, untilTs: nowMs })} AS noiseEdit
    FROM friction_signals
    WHERE workspace_hash = ? ${processedClause}
      AND id <= ? AND ts BETWEEN ? AND ? ${signalId ? 'AND id = ?' : ''}
      AND signal_type IN (${placeholders})
    ORDER BY ts ASC, id ASC
  `).all(...view.args, wsHash, ...(attributed ? [wsHash, cutoffTs, nowMs] : []), untilId, cutoffTs, nowMs, ...(signalId ? [signalId] : []), ...types);

  const inputs = rows.map(source => prepareEvolutionSignal(source));
  restrictBlueprintContext(inputs, wsHash, appDataDir);
  return groupEvolveInputs(rows, inputs);
}

function groupEvolveInputs(rows, inputs) {
  const clusterMap = new Map();
  const noiseIds = [];
  const noiseByCategory = {};
  for (const input of inputs) {
    const { row, payload } = input;
    const desc = describeCluster(input);
    if (desc.noise) {
      noiseIds.push(Number(row.id));
      noiseByCategory[desc.category] = (noiseByCategory[desc.category] || 0) + 1;
      continue;
    }
    let cluster = clusterMap.get(desc.key);
    if (!cluster) {
      cluster = {
        key: desc.key,
        type: desc.type,
        category: desc.category,
        tool: desc.tool,
        ids: [],
        rows: [],
        convLast: new Map(),
        fingerprints: new Set(),
        firstTs: Number.POSITIVE_INFINITY,
        lastTs: 0
      };
      clusterMap.set(desc.key, cluster);
    }
    const ts = Number(row.ts) || 0;
    cluster.ids.push(Number(row.id));
    cluster.rows.push({ row, payload });
    const cid = String(row.conversation_id || '').trim();
    if (cid) cluster.convLast.set(cid, Math.max(cluster.convLast.get(cid) || 0, ts));
    if (row.fingerprint) cluster.fingerprints.add(String(row.fingerprint));
    cluster.firstTs = Math.min(cluster.firstTs, ts);
    cluster.lastTs = Math.max(cluster.lastTs, ts);
  }

  const clusters = [...clusterMap.values()].sort(compareClusters);
  return { rows, clusters, noiseIds, noiseByCategory };
}

function loadExpiredIds(db, { view, wsHash, cutoffTs, untilId }) {
  const types = [...EVOLVE_SIGNAL_TYPES];
  const placeholders = types.map(() => '?').join(', ');
  return db.prepare(view.sql + `
    SELECT id FROM friction_signals
    WHERE workspace_hash = ? AND processed = 0 AND id <= ? AND ts < ?
      AND signal_type IN (${placeholders})
  `).all(...view.args, wsHash, untilId, cutoffTs, ...types).map((r) => Number(r.id));
}

function pickSampleRows(rows, limit) {
  const sorted = [...rows].sort((a, b) => (Number(b.row.ts) - Number(a.row.ts)) || (Number(b.row.id) - Number(a.row.id)));
  const picked = [];
  const usedConvs = new Set();
  for (const item of sorted) {
    if (picked.length >= limit) break;
    const cid = String(item.row.conversation_id || '');
    if (usedConvs.has(cid)) continue;
    usedConvs.add(cid);
    picked.push(item);
  }
  for (const item of sorted) {
    if (picked.length >= limit) break;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked;
}

function renderSample({ row, payload }, type, compact, normRoot) {
  const base = { signalId: row.id, conv: String(row.conversation_id || ''), at: toIso(row.ts) };
  if (SEMANTIC_TYPES.has(type)) {
    const sample = {
      ...base, quote: clip(payload.quote, 480), contextSummary: clip(payload.contextSummary, 280)
    };
    if (type === 'degrade_event') {
      sample.source = clip(payload.source || 'transcript', 40);
      if (payload.reasonCode) sample.reasonCode = clip(payload.reasonCode, 100);
    } else {
      sample.saved = typeof payload.saved === 'boolean' ? payload.saved : null;
      if (Array.isArray(payload.writes)) sample.writes = payload.writes.slice(0, 8).map(w => clip(w, 240));
      if (Array.isArray(payload.receipts)) {
        sample.receipts = payload.receipts.filter(r => r?.status === 'ok').map(r => ({
          ...(Number.isSafeInteger(r.id) && r.id > 0 ? { id: r.id } : {}),
          ...(Number.isSafeInteger(r.proposalId) && r.proposalId > 0 ? { proposalId: r.proposalId } : {}),
          ...(r.scope ? { scope: clip(r.scope, 40) } : {}),
          ...(r.governance ? { governance: clip(r.governance, 40) } : {})
        }));
      }
    }
    return sample;
  }
  if (type === 'cmd_fail') {
    return {
      ...base,
      cmd: clip(payload.command || row.target, compact ? SINGLE_CMD_CHARS : SAMPLE_CMD_CHARS),
      err: clip(stripCommandWrapper(payload.errorSummary || payload.normalizedError || ''), compact ? SINGLE_ERR_CHARS : SAMPLE_ERR_CHARS)
    };
  }
  if (type === 'repeat_file_edit') {
    return {
      ...base,
      file: displayPathForWorkspace(payload.filePath || row.target, normRoot),
      edits: Number(payload.editCount || 0)
    };
  }
  if (type === 'gate_intercept') {
    return {
      ...base,
      target: clip(payload.eventTarget || row.target, 120),
      reason: clip(payload.reason || '', compact ? SINGLE_ERR_CHARS : SAMPLE_ERR_CHARS)
    };
  }
  return { ...base, target: clip(row.target, 160) };
}

function buildFixIndex(db, { view, wsHash, cutoffTs, untilId, nowMs }) {
  const index = new Map();
  try {
    const rows = db.prepare(view.sql + `
      SELECT conversation_id, fingerprint, payload_json
      FROM friction_signals
      WHERE workspace_hash = ? AND signal_type = 'cmd_fail_then_fix' AND ts BETWEEN ? AND ? AND id <= ?
      ORDER BY ts DESC, id DESC
      LIMIT 400
    `).all(...view.args, wsHash, cutoffTs, nowMs, untilId);
    for (const source of rows) {
      const { row: r, payload: p } = prepareEvolutionSignal(source);
      const fp = r.fingerprint.trim();
      if (!fp) continue;
      if (!p.failedCommand || !p.successCommand) continue;
      if (!index.has(fp)) index.set(fp, []);
      index.get(fp).push({
        conv: String(r.conversation_id || ''),
        failed: clip(p.failedCommand, 160),
        fixed: clip(p.successCommand, 160)
      });
    }
  } catch {
    // 修复示例仅为辅助信息，读取失败不影响扫描
  }
  return index;
}

function renderCluster(cluster, fixIndex, normRoot) {
  const sessions = cluster.convLast.size;
  const multi = sessions >= 2 || cluster.ids.length >= 2;
  const conversations = [...cluster.convLast.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CLUSTER_CONVERSATIONS)
    .map(([cid]) => cid);
  const samples = pickSampleRows(cluster.rows, multi ? MAX_SAMPLES_MULTI : MAX_SAMPLES_SINGLE)
    .map((item) => renderSample(item, cluster.type, !multi, normRoot));

  const out = {
    key: cluster.key,
    type: cluster.type,
    category: cluster.category,
    count: cluster.ids.length,
    sessions,
    lastAt: toIso(cluster.lastTs)
  };
  if (cluster.firstTs !== cluster.lastTs) out.firstAt = toIso(cluster.firstTs);
  if (cluster.tool) out.tool = cluster.tool;
  if (sessions > 1) out.conversations = conversations;
  out.samples = samples;
  if (cluster.type === 'cmd_fail') {
    out.fingerprints = [...cluster.fingerprints].slice(0, MAX_CLUSTER_FINGERPRINTS);
    const fixes = [];
    for (const fp of cluster.fingerprints) {
      for (const fix of fixIndex.get(fp) || []) {
        if (fixes.length >= MAX_CLUSTER_FIXES) break;
        fixes.push(fix);
      }
      if (fixes.length >= MAX_CLUSTER_FIXES) break;
    }
    if (fixes.length > 0) out.fixes = fixes;
  }
  return out;
}

// 仅同一窗口的类别频数能跨工作区流转。角色核验后，其他工作区不传递对话编号、不暴露样本。
// 本工作区已审阅的行只参与复发统计，不进入样本、排序或审阅票据。
function annotateTopics(db, presented, attributed, memories, opts) {
  const all = [...presented, ...attributed];
  if (!all.length) return;
  const { view, wsHash, cutoffTs, untilId, nowMs, normRoot } = opts;
  const counts = new Map();
  const topics = new Map();
  const categoryKey = d => d.type + ':' + d.category;
  for (const c of all) {
    counts.set(categoryKey(c), { otherWorkspaces: 0, noWorkspace: 0 });
  }
  // 只有待审主题需要补入历史。复发清单已含已归因行，同键时仍须分开计算。
  for (const c of presented) topics.set(c.key, { ...c, rows: [...c.rows] });
  const types = [...new Set(all.map(c => c.type))];
  const history = db.prepare(view.sql + `
    SELECT id, ts, workspace_hash = ? AS local, workspace_hash = '' AS unassigned,
           CASE WHEN workspace_hash = ? THEN conversation_id ELSE '' END AS conversation_id,
           signal_type, target, fingerprint, payload_json, ${noiseEditSql({ cutoffTs, untilId, untilTs: nowMs })} AS noiseEdit
    FROM friction_signals
    WHERE id <= ? AND ts BETWEEN ? AND ?
      AND (workspace_hash <> ? OR processed <> 0)
      AND signal_type IN (${types.map(() => '?').join(',')})
  `);
  const historical = [];
  for (const source of history.iterate(...view.args, wsHash, wsHash, untilId, cutoffTs, nowMs, wsHash, ...types)) {
    if (source.local && !topics.size) continue;
    const input = prepareEvolutionSignal(source);
    const desc = describeCluster(input);
    if (desc.noise) continue;
    if (source.local) {
      const topic = topics.get(desc.key);
      if (topic) {
        topic.rows.push(input);
        if (input.payload.source === 'blueprint') historical.push(input);
      }
    } else {
      const count = counts.get(categoryKey(desc));
      if (count) count[source.unassigned ? 'noWorkspace' : 'otherWorkspaces']++;
    }
  }
  restrictBlueprintContext(historical, wsHash, opts.appDataDir);
  const combined = [...topics.values(), ...attributed];
  for (const topic of combined) {
    topic.rows.sort((a, b) => a.row.ts - b.row.ts || a.row.id - b.row.id);
    if (topic.type === 'repeat_file_edit') {
      for (const input of topic.rows) {
        input.relativePath = displayPathForWorkspace(input.payload.filePath || input.row.target, normRoot);
      }
    }
  }
  annotateRecurrences(db, combined, memories, opts);
  for (const c of all) c.crossWorkspace = counts.get(categoryKey(c));
  for (const c of presented) c.relatedMemories = topics.get(c.key).relatedMemories;
}

function loadCoverage(db, wsHash, memories, scope, verification) {
  const seen = new Set();
  const out = [];
  try {
    const excluded = verificationEvidenceFilter(db, verification);
    const inboxRows = [];
    const localRows = db.prepare(`
      SELECT workspace_hash, evidence_json, title, target_kind, status FROM evolution_inbox
      WHERE workspace_hash = ? AND status IN ('pending', 'approved')
      ORDER BY created_ms DESC
    `).iterate(wsHash);
    for (const row of localRows) {
      if (excluded(row)) continue;
      inboxRows.push(row);
      if (inboxRows.length >= MAX_COVERAGE_INBOX) break;
    }
    // 其他项目仅提供全局待审标题。单独限量，避免被本项目较新的记录挤掉。
    const globalRows = db.prepare(`
      SELECT workspace_hash, evidence_json, title, target_kind, status FROM evolution_inbox
      WHERE workspace_hash <> ? AND status = 'pending' AND (
        target_kind IN ('memory_global', 'skill_draft', 'tiangong_calibration') OR
        (target_kind = 'memory_update' AND CASE WHEN json_valid(draft_payload_json) THEN
          json_extract(draft_payload_json, '$.memoryId') IN (SELECT id FROM project_memories WHERE scope = 'global')
        ELSE 0 END)
      )
      ORDER BY created_ms DESC
    `).iterate(wsHash);
    let added = 0;
    for (const row of globalRows) {
      if (excluded(row) || (scope && !scope.allows(row.workspace_hash))) continue;
      inboxRows.push(row);
      if (++added >= MAX_COVERAGE_INBOX) break;
    }
    for (const r of inboxRows) {
      const title = redactCredentialText(r.title).trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      out.push({ title, kind: `${r.target_kind}/${r.status}` });
    }
  } catch {
    // 覆盖清单为辅助信息，失败时返回已收集部分
  }
  for (const r of [...memories.values()].slice(0, MAX_COVERAGE_MEMORIES)) {
    const title = r.title.trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push({ title, kind: `memory/${r.scope}` });
  }
  return out;
}

function emptyTotals() {
  return {
    attributedSignals: 0,
    pendingSignals: 0,
    windowSignals: 0,
    presentedSignals: 0,
    noiseSignals: 0,
    expiredSignals: 0,
    clusters: 0,
    presentedClusters: 0,
    truncatedClusters: 0,
    noiseByCategory: {}
  };
}

// =============================================================================
// 3. scan：主题扫描（只读数据库，写入本轮审阅票据）
// =============================================================================

/**
 * 审阅票据目录：<天工目录>/state/evolve-review
 */
export function getReviewTicketDir(dataDir) {
  return join(resolveTiangongHomeForData(dataDir), 'state', REVIEW_TICKET_DIR);
}

const BATCH_ID = /^[1-9]\d{0,15}-[a-f0-9]{32}$/;

function reviewTicket(wsHash, untilId, cutoffTs, createdMs, selection, expiredIds) {
  const presented = selection.clusters.slice(0, SCAN_MAX_CLUSTERS);
  return {
    schemaVersion: 1, workspaceHash: wsHash, untilId, cutoffTs, createdMs,
    presentedIds: presented.flatMap(c => c.ids),
    noiseIds: selection.noiseIds, expiredIds,
    truncatedClusters: selection.clusters.length - presented.length
  };
}

// 同一毫秒内工作区回填、编辑升级或上一轮确认都可能改变选取结果。只用扫描水位
// 无法区分这几批，故命令和文件名都带本批摘要。首轮缺票时还可据此核对重算结果。
function reviewBatchId(ticket) {
  const digest = createHash('sha256').update(JSON.stringify(ticket)).digest('hex').slice(0, 32);
  return ticket.createdMs + '-' + digest;
}

function receiptPrefix(wsHash, untilId, cutoffTs) {
  return `evolve_review_acked:${wsHash}:${untilId}:${cutoffTs}:`;
}

function pruneReviewTickets(dataDir, nowMs) {
  try {
    const dir = getReviewTicketDir(dataDir);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const p = join(dir, name);
      try {
        if (nowMs - statSync(p).mtimeMs > REVIEW_TICKET_TTL_MS) unlinkSync(p);
      } catch {
        // 单个票据清理失败不影响扫描
      }
    }
  } catch {
    // Fail-Open
  }
}

/**
 * 记录本轮实际呈现给提炼会话的线索 ID，mark-reviewed 据此精确标记，避免审阅期间后台回填或新线索导致误标
 */
function writeReviewTicket(dataDir, ticket, batchId) {
  try {
    const path = join(getReviewTicketDir(dataDir),
      `${ticket.workspaceHash}-${ticket.untilId}-${ticket.cutoffTs}-${batchId}.json`);
    const check = () => assertManagedFile(resolveTiangongHomeForData(dataDir), path);
    check();
    pruneReviewTickets(dataDir, ticket.createdMs);
    atomicWriteFileSync(path, `${JSON.stringify(ticket)}\n`, { beforeReplace: check });
    return true;
  } catch {
    return false;
  }
}

function readReviewTicket(dataDir, wsHash, untilId, cutoffTs, batchId) {
  const dir = getReviewTicketDir(dataDir);
  const base = `${wsHash}-${untilId}-${cutoffTs}`;
  let path = join(dir, base + '.json');
  const home = resolveTiangongHomeForData(dataDir);
  // 老命令优先读 W1 票据。仅有一张新票据时也可沿用旧参数，多批同水位则无法安全选择。
  if (!batchId && !assertManagedFile(home, path) && existsSync(dir)) {
    const candidates = readdirSync(dir).filter(name => name.startsWith(base + '-') && name.endsWith('.json') &&
      BATCH_ID.test(name.slice(base.length + 1, -5)));
    if (candidates.length > 1) throw new Error('同一水位有多批审阅票据，请按 scan 返回的完整命令确认');
    if (candidates.length) batchId = candidates[0].slice(base.length + 1, -5);
  }
  if (batchId) path = join(dir, base + '-' + batchId + '.json');
  const st = assertManagedFile(home, path);
  if (!st) return null;
  const invalid = new Error('无法核对审阅票据，请重新扫描');
  if (st.size > MAX_REVIEW_TICKET_BYTES) throw invalid;
  const t = safeParseObject(readFileSyncWithRetry(path));
  if (t.schemaVersion !== 1 || t.workspaceHash !== wsHash || t.untilId !== untilId || t.cutoffTs !== cutoffTs ||
    ![t.createdMs, t.truncatedClusters].every(n => Number.isSafeInteger(n) && n >= 0) ||
    ![t.presentedIds, t.noiseIds, t.expiredIds].every(arr =>
      Array.isArray(arr) && arr.every(id => Number.isSafeInteger(id) && id > 0 && id <= untilId)) ||
    (batchId && batchId !== reviewBatchId(t))) throw invalid;
  return { ...t, path, batchId };
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.errstr || '').toUpperCase();
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || code.includes('SQLITE_BUSY');
}

function runBusyRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * 只读扫描工作区近 N 天待审阅摩擦线索，聚类为主题并附样本、修复示例、已覆盖清单与锚点健康度
 * （不创建数据库、不改动线索；审阅票据写入天工目录）
 */
export function scanWorkspaceEvolution({
  dataDir,
  appDataDir,
  workspaceRoot,
  sinceDays = 7,
  evidenceLimit = 0,
  issueTicket = true,
  automatic = false, scope = automatic ? automaticScope(dataDir) : null,
  now = Date.now()
} = {}) {
  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const safeSinceDays = resolveSinceDays(sinceDays);
  const nowMs = normalizeNowMs(now);
  const cutoffTs = Math.trunc(nowMs - safeSinceDays * DAY_MS);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const meta = readWorkspaceMeta(wsHash, { dataDir: resolvedDataDir });

  const result = {
    workspaceHash: wsHash,
    workspaceRoot: normRoot,
    sinceDays: safeSinceDays,
    dbExists: false,
    lastReviewAt: toIso(meta?.lastEvolveReviewMs),
    sessions: 0,
    totals: emptyTotals(),
    hints: {},
    recurrences: [],
    clusters: [],
    coverage: [],
    review: null,
    anchorsChecked: 0,
    staleAnchors: [],
    staleAnchorCount: 0
  };

  let db = null;
  try {
    if (scope && !scope.allows(wsHash)) return result;
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) return redactCredentialsDeep(result).value;
    result.dbExists = true;

    db.exec('BEGIN');
    const untilId = Number(db.prepare('SELECT MAX(id) AS m FROM friction_signals').get()?.m || 0);
    const verification = readVerificationScope(db);
    if (verification.excludes(wsHash)) return redactCredentialsDeep(result).value;
    const opts = { dataDir: resolvedDataDir, appDataDir, wsHash, normRoot, cutoffTs, untilId, nowMs, scope, verification };
    opts.view = scanSignalView(db, opts, 'scan');
    const selection = loadEvolveSelection(db, opts);
    const presented = selection.clusters.slice(0, SCAN_MAX_CLUSTERS);
    const expiredIds = loadExpiredIds(db, opts);
    const fixIndex = buildFixIndex(db, opts);

    const sessions = new Set();
    for (const c of selection.clusters) {
      for (const cid of c.convLast.keys()) sessions.add(cid);
    }

    result.sessions = sessions.size;
    result.totals = {
      pendingSignals: selection.rows.length + expiredIds.length,
      windowSignals: selection.rows.length,
      presentedSignals: presented.reduce((sum, c) => sum + c.ids.length, 0),
      noiseSignals: selection.noiseIds.length,
      expiredSignals: expiredIds.length,
      clusters: selection.clusters.length,
      presentedClusters: presented.length,
      truncatedClusters: Math.max(0, selection.clusters.length - presented.length),
      noiseByCategory: selection.noiseByCategory
    };
    const memories = readScanMemories(db, opts);
    // 复发单列，绝不挤占待提炼主题数或混入审阅票据。仍能按 signalId 定点取证。
    const attributed = memories.size ? loadEvolveSelection(db, { ...opts, attributed: true }) : { rows: [], clusters: [] };
    result.totals.attributedSignals = attributed.rows.length;
    annotateTopics(db, presented, attributed.clusters, memories, opts);
    result.recurrences = attributed.clusters.map(({ key, type, category, relatedMemories, crossWorkspace }) =>
      ({ key, type, category, relatedMemories, crossWorkspace }));
    result.clusters = presented.map(c => ({
      ...renderCluster(c, fixIndex, normRoot), signalIds: c.ids,
      relatedMemories: c.relatedMemories, crossWorkspace: c.crossWorkspace
    }));
    for (const c of presented) {
      const hint = topicHint(c);
      if (hint && !result.hints[c.category]) result.hints[c.category] = hint;
    }
    result.coverage = loadCoverage(db, wsHash, memories, scope, verification);
    db.exec('COMMIT');
    if (issueTicket) {
      const ticket = reviewTicket(wsHash, untilId, cutoffTs, nowMs, selection, expiredIds);
      const batchId = reviewBatchId(ticket);
      result.review = { untilId, cutoffTs, batchId };
      if (!db.prepare('SELECT 1 FROM schema_meta WHERE key = ?').get(receiptPrefix(wsHash, untilId, cutoffTs) + batchId)) {
        writeReviewTicket(resolvedDataDir, ticket, batchId);
      }
    }

    const absRoot = resolve(normRoot);
    const pkgDepsCache = { value: undefined };
    for (const m of memories.values()) {
      const anchors = m.codeAnchors;
      if (anchors.length === 0) continue;
      result.anchorsChecked += anchors.length;
      const evalRes = evaluateSingleMemoryAnchors({ codeAnchors: anchors }, absRoot, pkgDepsCache);
      if (evalRes.stale) {
        result.staleAnchors.push({
          memoryId: m.memoryId,
          title: String(m.title || ''),
          reasons: evalRes.reasons
        });
      }
    }
    result.staleAnchorCount = result.staleAnchors.length;
    // Sidecar 的本轮导出复用本次扫描选中的行。重复查询可能混入稍后到达的线索，
    // 还会对同一批原文做几十遍脱敏和分类。普通 scan 不打开任何会话转录。
    if (Number.isInteger(evidenceLimit) && evidenceLimit > 0) {
      result.evidenceByCluster = {};
      for (const cluster of presented) {
        try {
          const items = evidenceItems(cluster, appDataDir, normRoot, Math.min(evidenceLimit, EVIDENCE_MAX_ITEMS));
          result.evidenceByCluster[cluster.key] = { found: true, items };
        } catch {
          result.evidenceByCluster[cluster.key] = { found: false, items: [], error: '本轮取证失败' };
        }
      }
    }
    // 输出整体再脱敏一次：路径、覆盖清单与锚点标题等不经截断的字段同样不带凭据（经命令输出与本轮目录交给提炼会话）
    return redactCredentialsDeep(result).value;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// 全局提炼独立记账。项目已审不代表已跨项目审阅，已归因的反例则交给记忆复审。
// 复用身份过滤、聚类与定点取证，绝不从项目根推断或读取其他仓库的内容。
export function scanGlobalEvolution({
  dataDir, appDataDir, sinceDays = 7, now = Date.now(), evidenceLimit = 0,
  automatic = false, scope = automatic ? automaticScope(dataDir) : null
} = {}) {
  const nowMs = normalizeNowMs(now);
  const days = resolveSinceDays(sinceDays);
  const cutoffTs = Math.trunc(nowMs - days * DAY_MS);
  const opts = { dataDir: resolvePluginDataDir(dataDir), appDataDir, nowMs, cutoffTs, wsHash: '' };
  const result = {
    workspaceRoot: '', workspaceHash: '', sinceDays: days, dbExists: false, sessions: 0, workspaceCount: 0,
    noWorkspace: 0, totals: emptyTotals(), clusters: [], hints: {}, coverage: [], review: null, evidenceByCluster: {}
  };
  const db = openEvolutionDb({ dataDir: opts.dataDir, readOnly: true });
  if (!db) return result;
  try {
    db.exec('BEGIN');
    result.dbExists = true;
    const untilId = Number(db.prepare('SELECT MAX(id) AS m FROM friction_signals').get()?.m || 0);
    const verification = readVerificationScope(db);
    const view = scanSignalView(db, { ...opts, untilId, scope, verification }, 'scan');
    const excluded = verificationEvidenceFilter(db, verification);
    const reviewed = new Set();
    for (const row of db.prepare(`
      SELECT r.workspace_hash, r.conversation_id, d.evidence_json FROM evolve_decisions d
      JOIN evolve_runs r ON d.run_id = r.id
      WHERE r.kind = 'global' AND r.status = 'completed' AND d.verdict <> 'pending' AND d.created_ms >= ? AND json_valid(d.evidence_json)
    `).iterate(cutoffTs)) {
      if (excluded(row)) continue;
      const ids = JSON.parse(row.evidence_json)?.topic?.signalIds;
      if (Array.isArray(ids)) for (const id of ids) if (Number.isSafeInteger(id)) reviewed.add(id);
    }
    for (const event of db.prepare(`
      SELECT json_extract(detail_json, '$.signalId') AS id FROM memory_events
      WHERE event_type IN ('failed','missed','related') AND ts BETWEEN ? AND ? AND NOT ${verificationSql()}
        AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.source') = 'attribution' END
    `).iterate(cutoffTs, nowMs)) reviewed.add(event.id);
    const rows = db.prepare(view.sql + `
      SELECT id, ts, workspace_hash, conversation_id, signal_type, target, fingerprint, payload_json
      FROM friction_signals
      WHERE id <= ? AND ts BETWEEN ? AND ? AND processed <> 2
        AND signal_type IN ('cmd_fail', 'user_feedback', 'memory_intent')
      ORDER BY ts, id
    `).all(...view.args, untilId, cutoffTs, nowMs);
    const inputs = [];
    const workspaces = new Set();
    const sessions = new Set();
    const tools = new Set([...SHELL_LEVEL_SET, 'inline_script_syntax', 'regex_parse_error',
      'unknown_cli_option', 'module_not_found', 'git_error']);
    for (const source of rows) {
      if (reviewed.has(source.id)) continue;
      const item = prepareEvolutionSignal(source);
      const desc = describeCluster(item);
      if (desc.noise || (desc.type === 'cmd_fail' && !tools.has(desc.category))) continue;
      if (desc.type === 'memory_intent' && (item.payload.saved === true ||
          (Array.isArray(item.payload.receipts) && item.payload.receipts.some(r => String(r?.scope).startsWith('project_'))))) continue;
      if (source.workspace_hash) workspaces.add(source.workspace_hash);
      else result.noWorkspace++;
      if (item.row.conversation_id) sessions.add(item.row.conversation_id);
      item.row.workspaceHash = source.workspace_hash;
      inputs.push(item);
    }
    const { clusters } = groupEvolveInputs(rows, inputs);
    result.sessions = sessions.size;
    result.workspaceCount = workspaces.size;
    result.coverage = loadCoverage(db, '', readScanMemories(db, opts), scope, verification);
    db.exec('COMMIT');
    for (const cluster of clusters.slice(0, SCAN_MAX_CLUSTERS)) {
      const summary = renderCluster(cluster, new Map(), '');
      const scopes = new Set(cluster.rows.map(r => r.row.workspaceHash));
      result.clusters.push({
        ...summary, signalIds: cluster.ids, workspaceCount: scopes.size - Number(scopes.has('')),
        noWorkspace: cluster.rows.filter(r => !r.row.workspaceHash).length
      });
      result.hints[cluster.category] = topicHint(cluster);
      if (Number.isInteger(evidenceLimit) && evidenceLimit > 0) {
        const items = evidenceItems(cluster, appDataDir, '', Math.min(evidenceLimit, EVIDENCE_MAX_ITEMS));
        result.evidenceByCluster[cluster.key] = { found: true, items };
      }
    }
    result.totals = {
      ...result.totals, pendingSignals: inputs.length, windowSignals: inputs.length, clusters: clusters.length,
      presentedClusters: result.clusters.length, truncatedClusters: clusters.length - result.clusters.length,
      presentedSignals: result.clusters.reduce((sum, c) => sum + c.signalIds.length, 0)
    };
    return redactCredentialsDeep(result).value;
  } finally {
    db.close();
  }
}

// =============================================================================
// 4. mark-reviewed：确定性标记本轮已审阅线索
// =============================================================================

/**
 * 标记本轮已审阅线索：优先按 scan 写入的审阅票据精确标记实际呈现的主题、噪声与过期线索；
 * 票据缺失时按 untilId / cutoffTs 确定性重算同一批线索。调用方（CLI）负责持有独占锁
 */
export function markWorkspaceEvolveReviewed({
  dataDir,
  appDataDir,
  workspaceRoot,
  untilId,
  cutoffTs,
  batchId = '',
  now = Date.now()
} = {}) {
  const safeUntilId = Number(untilId);
  const safeCutoffTs = Number(cutoffTs);
  if (!Number.isSafeInteger(safeUntilId) || safeUntilId < 0) {
    throw new Error(`--until-id 必须为非负整数，收到：${String(untilId)}`);
  }
  if (!Number.isSafeInteger(safeCutoffTs) || safeCutoffTs <= 0) {
    throw new Error(`--cutoff-ts 必须为正整数毫秒时间戳，收到：${String(cutoffTs)}`);
  }

  const scannedMs = batchId ? Number(String(batchId).split('-')[0]) : 0;
  if (batchId !== '' && (typeof batchId !== 'string' || !BATCH_ID.test(batchId) || !Number.isSafeInteger(scannedMs))) {
    throw new Error('--batch-id 无效，请原样执行 scan 输出的 review.command');
  }
  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const summary = {
    workspaceHash: wsHash,
    marked: 0,
    presentedSignals: 0,
    noiseSignals: 0,
    expiredSignals: 0,
    truncatedClusters: 0,
    source: 'none'
  };

  if (existsSync(getEvolutionDbPath(resolvedDataDir))) {
    const prefix = receiptPrefix(wsHash, safeUntilId, safeCutoffTs);
    let ticket;
    const db = openEvolutionDb({ dataDir: resolvedDataDir });
    try {
      runBusyRetry(() => {
        db.exec('BEGIN IMMEDIATE;');
        try {
          // 清理票据后也必须识别重发。无批次号的旧命令只能证明水位相同，不能
          // 证明自己指向后续某一批。只要已有确认就保守返回，不重算剩余行。
          const completed = batchId
            ? db.prepare('SELECT 1 FROM schema_meta WHERE key = ?').get(prefix + batchId)
            : db.prepare('SELECT 1 FROM schema_meta WHERE key GLOB ? LIMIT 1').get(prefix + '*');
          if (completed) {
            db.exec('COMMIT;');
            summary.source = 'replay';
            return;
          }
          const verification = readVerificationScope(db);
          if (verification.excludes(wsHash)) {
            db.exec('COMMIT;');
            return;
          }
          ticket = readReviewTicket(resolvedDataDir, wsHash, safeUntilId, safeCutoffTs, batchId);
          const opts = { dataDir: resolvedDataDir, appDataDir, wsHash, cutoffTs: safeCutoffTs, verification,
            untilId: safeUntilId, nowMs: scannedMs || nowMs };
          // 除原水位内的行，也要核对扫描后新增、会改变编辑噪声判定的会话。
          const view = scanSignalView(db, { ...opts, untilId: Number.MAX_SAFE_INTEGER, nowMs: Math.max(opts.nowMs, nowMs) }, 'mark');
          let selected = ticket;
          if (!selected) {
            const selection = loadEvolveSelection(db, { ...opts, view });
            const expired = loadExpiredIds(db, { ...opts, view });
            selected = reviewTicket(wsHash, safeUntilId, safeCutoffTs, scannedMs || nowMs, selection, expired);
            if (batchId && reviewBatchId(selected) !== batchId) {
              throw new Error('审阅票据缺失，当前线索已变化，请重新扫描');
            }
          }
          const { truncatedClusters } = selected;
          let { presentedIds, expiredIds, noiseIds } = selected;
          if (ticket && view.sql) {
            // 票据只证明当时展示过，不能消费已确认提炼或仍待判的原件。
            const visible = db.prepare(view.sql + `SELECT id FROM friction_signals
              WHERE workspace_hash = ? AND processed = 0 AND id <= ?`);
            const ids = new Set(visible.all(...view.args, wsHash, safeUntilId).map(row => row.id));
            presentedIds = presentedIds.filter(id => ids.has(id));
            expiredIds = expiredIds.filter(id => ids.has(id));
            noiseIds = noiseIds.filter(id => ids.has(id));
          }
          // 不能把待判当作剔除。后续同一线索有明确裁决后才可消费，旧票据重放仍按原语义幂等。
          const unresolved = new Set();
          const decisions = db.prepare(`SELECT d.verdict,d.evidence_json FROM evolve_decisions d JOIN evolve_runs r ON r.id=d.run_id
            WHERE r.workspace_hash=? AND r.kind='semantic' AND r.status='completed' AND d.created_ms>=?
            ORDER BY d.id`);
          for (const row of decisions.iterate(wsHash, safeCutoffTs)) {
            for (const id of JSON.parse(row.evidence_json)?.topic?.signalIds || []) {
              if (row.verdict === 'pending') unresolved.add(id);
              else unresolved.delete(id);
            }
          }
          presentedIds = presentedIds.filter(id => !unresolved.has(id));
          // 采集器可在同一行补记后续失败交替，另一会话也可能刚编辑了同一文件。
          // 持有写事务后重验原票据及重算得到的噪声，不消费 scan 当时没展示过的有效证据。
          if (noiseIds.length) {
            const current = db.prepare(view.sql + `SELECT signal_type, fingerprint, target, payload_json
              FROM friction_signals WHERE id = ? AND signal_type = 'repeat_file_edit'
                AND ${noiseEditSql({ cutoffTs: safeCutoffTs, untilTs: nowMs })} = 0`);
            noiseIds = noiseIds.filter(id => {
              const row = current.get(...view.args, id);
              return !row || deriveSignalCluster(row).noise;
            });
          }
          const ids = [...presentedIds, ...noiseIds, ...expiredIds];
          let marked = 0;
          for (let i = 0; i < ids.length; i += UPDATE_CHUNK_SIZE) {
            const chunk = ids.slice(i, i + UPDATE_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(', ');
            const res = db.prepare(
              `UPDATE friction_signals SET processed = 1 WHERE processed = 0 AND workspace_hash = ? AND id IN (${placeholders})`
            ).run(wsHash, ...chunk);
            marked += Number(res?.changes || 0);
          }
          db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(
            prefix + (ticket?.batchId || batchId || 'legacy'), JSON.stringify({ at: nowMs, marked })
          );
          db.exec('COMMIT;');
          summary.marked = marked;
          summary.presentedSignals = presentedIds.length;
          summary.noiseSignals = noiseIds.length;
          summary.expiredSignals = expiredIds.length;
          summary.truncatedClusters = truncatedClusters;
          summary.source = ticket ? 'ticket' : 'recompute';
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* noop */ }
          throw err;
        }
      });
    } finally {
      db.close();
    }
    if (summary.source === 'replay' || summary.source === 'none') return summary;
    if (ticket) {
      try { unlinkSync(ticket.path); } catch { /* 票据清理失败不影响结果，过期后由 scan 清理 */ }
    }
  }

  recordWorkspaceMeta(wsHash, {
    workspaceRoot: normRoot,
    lastEvolveReviewMs: nowMs,
    dataDir: resolvedDataDir,
    now: nowMs
  });
  return summary;
}

// =============================================================================
// 5. evidence：按聚类键定点抽取 transcript 上下文
// =============================================================================

export function readTranscriptEntries(root, transcriptPath, proof = null) {
  let fd = null;
  try {
    const st = assertManagedFile(root, transcriptPath);
    if (!st?.isFile() || st.size <= 0) return [];
    const size = Number(st.size);
    const start = size > MAX_TRANSCRIPT_READ_BYTES ? size - MAX_TRANSCRIPT_READ_BYTES : 0;
    const buf = Buffer.allocUnsafe(size - start);
    fd = openSync(transcriptPath, 'r');
    const actual = fstatSync(fd);
    if (actual.dev !== st.dev || actual.ino !== st.ino || actual.nlink > 1) return [];
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    // 尾窗可能从多字节字符中间开始，截掉首个不完整行后再做严格 UTF-8 解码。
    const bytes = buf.subarray(0, bytesRead);
    const startOfLine = start ? bytes.indexOf(0x0a) + 1 : 0;
    if (start && !startOfLine) return [];
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(startOfLine));
    if (proof) proof.complete = !start && bytesRead === size;
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (proof) {
        // 归因按采集器的行上限及缺口规则配对。缺口后的无编号回执不能被前一项认领。
        const entry = parseTranscriptLine(trimmed);
        if (entry) entries.push(entry);
        continue;
      }
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) entries.push(obj);
      } catch {
        // scan 的定点取证仍可使用前后完整行。
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

export function entryTsMs(entry) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts)) return Math.trunc(entry.ts);
  const parsed = Date.parse(String(entry?.created_at || entry?.timestamp || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function unquoteArg(val) {
  if (typeof val !== 'string') {
    if (val === null || val === undefined) return '';
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // 保留原文本
    }
  }
  return s;
}

function summarizeToolCalls(entry) {
  const calls = Array.isArray(entry?.tool_calls) ? entry.tool_calls : [];
  return calls.slice(0, 4).map((tc) => {
    const name = String(tc?.name || '').trim();
    // 选取第一个参数后会丢掉键名，故须先检查完整键值。
    const checked = redactCredentialsDeep(tc?.args && typeof tc.args === 'object' ? tc.args : {});
    if (checked.failed) return clip(name, EVIDENCE_STEP_CHARS);
    const args = checked.value;
    const pick = args.CommandLine ?? args.Path ?? args.TargetFile ?? args.Query ?? args.Prompt ??
      args.Message ?? args.Content ?? Object.values(args)[0] ?? '';
    return clip(`${name} ${unquoteArg(pick)}`, EVIDENCE_STEP_CHARS);
  });
}

function describeEntry(entry, maxChars = EVIDENCE_STEP_CHARS, { full = false } = {}) {
  const type = redactCredentialText(entry?.type).toUpperCase();
  if (type === 'USER_INPUT') return dialogueText(entry, maxChars);
  if (type === 'PLANNER_RESPONSE') {
    const calls = summarizeToolCalls(entry);
    if (calls.length > 0) return `调用: ${calls.join(' | ')}`;
    return `说明: ${clip(entry?.content, maxChars)}`;
  }
  if (type === 'GENERIC') {
    const content = redactCredentialText(entry?.content);
    const outcome = extractCommandOutcome(content, entry);
    if (outcome.kind === 'fail' || outcome.kind === 'success') {
      const label = outcome.kind === 'fail' ? '失败输出' : '成功输出';
      return `${label}: ${clip(stripCommandWrapper(content), maxChars)}`;
    }
    return `输出: ${clip(stripCommandWrapper(content), full ? maxChars : Math.min(maxChars, 160))}`;
  }
  return `${type || 'STEP'}: ${clip(entry?.content, maxChars)}`;
}

function findCommandAnchor(entries, signalTs, payload) {
  const candidates = [];
  const summary = clip(stripCommandWrapper(payload.errorSummary), Infinity);
  let exact = -1;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (String(entry.type).toUpperCase() !== 'GENERIC') continue;
    if (payload.entryHash) {
      if (transcriptEntryHash(entry) !== payload.entryHash) continue;
      if (exact !== -1) return -1;
      exact = i;
      continue;
    }
    // W1 记录没有转录摘要。同刻批量输出优先核对完整报错，无法消歧时不借用其他步骤。
    if (entryTsMs(entry) !== signalTs) continue;
    const content = redactCredentialText(entry.content);
    const outcome = extractCommandOutcome(content, entry);
    if (summary && clip(stripCommandWrapper(content), Infinity) === summary) {
      if (exact !== -1) return -1;
      exact = i;
    } else if (outcome.exitCode > 0 && (!payload.exitCode || payload.exitCode === outcome.exitCode)) {
      candidates.push(i);
    }
  }
  return exact !== -1 ? exact : candidates.length === 1 ? candidates[0] : -1;
}

function findAnchorIndex(entries, signalTs) {
  let bestIdx = -1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const diff = Math.abs(entryTsMs(e) - signalTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function buildEditTimeline(entries, filePath) {
  const targetKey = canonicalEditFileKey(filePath);
  const timeline = [];
  if (!targetKey) return timeline;
  let batch = pendingToolBatch([]);
  for (const entry of entries) {
    const type = String(entry?.type || '').toUpperCase();
    if (type === 'USER_INPUT' || type === 'TRANSCRIPT_GAP') batch = pendingToolBatch([]);
    if (type === 'PLANNER_RESPONSE') {
      const checked = redactCredentialsDeep(entry);
      if (checked.failed) { batch = pendingToolBatch([]); continue; }
      const calls = extractToolCallsFromEntry(checked.value);
      if (calls.length) batch = pendingToolBatch(calls);
      for (const call of calls) {
        if (call.editPaths.some(p => canonicalEditFileKey(p) === targetKey)) {
          timeline.push(`${toIso(entryTsMs(entry))} 编辑 ${redactCredentialText(call.toolName)}`);
        }
      }
    } else if (type === 'GENERIC') {
      const call = batch.take(entry);
      if (call?.kind !== 'command' || !call.command) continue;
      const outcome = extractCommandOutcome(redactCredentialText(entry.content), entry);
      if (outcome.kind === 'fail' || outcome.kind === 'success') {
        const tail = outcome.kind === 'fail' ? ` -> 失败: ${clip(stripCommandWrapper(outcome.cleanText), 160)}` : ' -> 成功';
        timeline.push(`${toIso(entryTsMs(entry))} 命令 ${clip(redactCredentialText(call.command), 120)}${tail}`);
      }
    }
  }
  if (timeline.length > EVIDENCE_TIMELINE_MAX) {
    return [...timeline.slice(0, 4), `…省略 ${timeline.length - EVIDENCE_TIMELINE_MAX + 4} 项…`, ...timeline.slice(-(EVIDENCE_TIMELINE_MAX - 5))];
  }
  return timeline;
}

// 语义线索只展示显式用户消息与可见回复，不把工具参数、系统消息和宿主附加信息捎进证据。
function dialogueText(entry, maxChars) {
  if (typeof entry.content !== 'string') return '';
  const original = redactCredentialText(entry.content);
  const type = String(entry.type || '').toUpperCase();
  if (type === 'USER_INPUT' && (!entry.source || String(entry.source).toUpperCase() === 'USER_EXPLICIT')) {
    const clean = cleanUserInputText(original);
    if (/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/i.test(clean)) return '';
    return clip(clean, maxChars);
  }
  if (type === 'PLANNER_RESPONSE') return clip(original, maxChars);
  return '';
}

function addDialogue(item, entries, type, payload, signalTs) {
  const structured = type === 'degrade_event' && ['stop', 'blueprint'].includes(payload.source);
  let index = -1;
  if (structured) {
    // 门禁与蓝图不是对话消息。用事件本身作焦点，前后只取同时段的对话，不冒认邻近回复。
    item.focus = item.quote || item.reasonCode;
  } else {
    const role = type === 'degrade_event' ? 'PLANNER_RESPONSE' : 'USER_INPUT';
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (String(e.type || '').toUpperCase() !== role) continue;
      const ts = entryTsMs(e);
      if (ts && ts !== signalTs) continue;
      // 旧线索没有摘要，只接受时间与清洗后完整原话均一致的唯一一条。
      if (payload.entryHash ? transcriptEntryHash(e) !== payload.entryHash
        : !ts || !item.quote || dialogueText(e, Infinity) !== item.quote) continue;
      if (index !== -1) return;
      index = i;
    }
    if (index < 0) return;
    const text = dialogueText(entries[index], EVIDENCE_FOCUS_CHARS);
    if (!text) return;
    item.focus = text;
  }
  item.before = [];
  item.after = [];
  function add(i, output, before) {
    const entry = entries[i];
    if (structured) {
      const delta = entryTsMs(entry) - signalTs;
      if (!delta || Math.abs(delta) > 10 * 60_000 || (delta < 0) !== before) return;
    }
    const text = dialogueText(entry, EVIDENCE_STEP_CHARS);
    if (!text) return;
    const label = String(entry.type).toUpperCase() === 'USER_INPUT' ? '用户：' : '回复：';
    if (before) output.unshift(label + text);
    else output.push(label + text);
  }
  for (let i = structured ? entries.length - 1 : index - 1; i >= 0 && item.before.length < 2; i--) {
    add(i, item.before, true);
  }
  for (let i = index + 1; i < entries.length && item.after.length < 2; i++) {
    add(i, item.after, false);
  }
}

// 旧版门禁可能只由命令 cwd 推定项目。事件自身可展示；相邻对话须另核对归属。
// 当前摘要明确指向其他工作区或项目之外时，不沿用旧的采集时确认。
function gateTranscriptAllowed(root, conv, wsHash, payload) {
  try {
    const file = join(root, 'conversation_summaries.db');
    const summary = assertManagedFile(root, file)
      ? readConversationSummaries({ appDataDir: root, conversationIds: [conv] })[0] : null;
    if (summary?.workspaceUris?.length) {
      return summary.workspaces.some(ws => ws.path && computeWorkspaceHash(ws.path, { requireExists: false }) === wsHash);
    }
    if (summary?.parentConversationId) {
      const scope = readConversationWorkspaceScopes([conv], { appDataDir: root }).get(conv);
      return Boolean(!scope?.pending && scope?.workspaceHash === wsHash);
    }
    if (summary && (!summary.projectId || summary.projectId === 'outside-of-project')) return false;
    return Boolean(wsHash && payload.verifiedWorkspaceHash === wsHash);
  } catch {
    return false;
  }
}

function buildEvidenceItem({ row, payload }, cluster, root, transcriptCache, normRoot, wsHash) {
  const conv = String(row.conversation_id || '').trim();
  const signalTs = Number(row.ts) || 0;
  const item = {
    ...renderSample({ row, payload }, cluster.type, false, normRoot),
    transcriptFound: false
  };
  if (cluster.type === 'degrade_event' && payload.source === 'blueprint') {
    item.focus = item.quote || item.reasonCode;
  }
  if (row.skipTranscript || !conv || !isSafeConversationId(conv)) return item;
  if (cluster.type === 'gate_intercept' && !gateTranscriptAllowed(root, conv, wsHash, payload)) return item;

  if (!transcriptCache.has(conv)) {
    const transcriptPath = join(root, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
    transcriptCache.set(conv, readTranscriptEntries(root, transcriptPath));
  }
  const entries = transcriptCache.get(conv);
  if (!entries || entries.length === 0) return item;
  item.transcriptFound = true;

  if (SEMANTIC_TYPES.has(cluster.type)) {
    addDialogue(item, entries, cluster.type, payload, signalTs);
    return item;
  }

  if (cluster.type === 'repeat_file_edit') {
    item.timeline = buildEditTimeline(entries, payload.filePath || row.target);
    return item;
  }

  const anchorIdx = cluster.type === 'cmd_fail'
    ? findCommandAnchor(entries, signalTs, payload)
    : findAnchorIndex(entries, signalTs);
  if (anchorIdx < 0) return item;
  const before = [];
  for (let i = anchorIdx - 1; i >= 0 && before.length < EVIDENCE_BEFORE_STEPS; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      before.unshift(describeEntry(entries[i]));
    }
  }
  const after = [];
  for (let i = anchorIdx + 1; i < entries.length && after.length < EVIDENCE_AFTER_STEPS; i += 1) {
    const type = String(entries[i]?.type || '').toUpperCase();
    if (type !== 'PLANNER_RESPONSE' && type !== 'GENERIC') continue;
    after.push(describeEntry(entries[i]));
  }
  item.before = before;
  item.focus = describeEntry(entries[anchorIdx], EVIDENCE_FOCUS_CHARS, { full: true });
  item.after = after;
  return item;
}

function evidenceItems(cluster, appDataDir, normRoot, limit) {
  const root = getAntigravityRoot(appDataDir);
  const transcriptCache = new Map();
  const wsHash = cluster.type === 'gate_intercept' ? computeWorkspaceHash(normRoot, { requireExists: false }) : '';
  return pickSampleRows(cluster.rows, limit)
    .map(item => buildEvidenceItem(item, cluster, root, transcriptCache, normRoot, wsHash));
}

/**
 * 按聚类键定点抽取对应会话的 transcript 上下文（失败输出、前序调用与随后的处置步骤）
 */
export function collectClusterEvidence({
  dataDir,
  appDataDir,
  workspaceRoot,
  clusterKey,
  signalId = null,
  sinceDays = 7,
  limit = EVIDENCE_DEFAULT_ITEMS,
  now = Date.now()
} = {}) {
  const key = redactCredentialText(clusterKey).trim();
  if (!key) throw new Error('缺少必需参数：--cluster <聚类键>');
  if (signalId !== null && (!Number.isSafeInteger(signalId) || signalId <= 0)) {
    throw new Error('--signal-id 必须为正整数');
  }
  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const safeSinceDays = resolveSinceDays(sinceDays);
  const nowMs = normalizeNowMs(now);
  const cutoffTs = Math.trunc(nowMs - safeSinceDays * DAY_MS);
  const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(EVIDENCE_MAX_ITEMS, Math.trunc(Number(limit)))
    : EVIDENCE_DEFAULT_ITEMS;
  const resolvedDataDir = resolvePluginDataDir(dataDir);

  let db = null;
  let cluster = null;
  let availableKeys = [];
  try {
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) {
      return { workspaceHash: wsHash, cluster: key, found: false, items: [], availableKeys: [] };
    }
    // 暂存区可以按原编号恢复行，核对角色与取证选行必须使用同一份库快照。
    db.exec('BEGIN');
    const untilId = Number(db.prepare('SELECT MAX(id) AS m FROM friction_signals').get()?.m || 0);
    const opts = { wsHash, dataDir: resolvedDataDir, appDataDir, cutoffTs, untilId, nowMs };
    opts.view = scanSignalView(db, opts, 'evidence');
    const pending = loadEvolveSelection(db, { ...opts, signalId, includeProcessed: signalId !== null });
    cluster = pending.clusters.find((c) => c.key === key) || null;
    if (!cluster && signalId === null) {
      const all = loadEvolveSelection(db, { ...opts, includeProcessed: true });
      cluster = all.clusters.find((c) => c.key === key) || null;
      availableKeys = pending.clusters.slice(0, 15).map((c) => c.key);
    }
    db.exec('COMMIT');
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  if (!cluster) {
    return { workspaceHash: wsHash, cluster: key, found: false, items: [], availableKeys };
  }

  const items = evidenceItems(cluster, appDataDir, normRoot, safeLimit);
  // 取证片段逐段已先脱敏再截断；整体再脱敏一次，经命令输出或导出文件交给提炼会话的内容都不带凭据原文
  return redactCredentialsDeep({
    workspaceHash: wsHash,
    cluster: key,
    found: true,
    type: cluster.type,
    category: cluster.category,
    count: cluster.ids.length,
    sessions: cluster.convLast.size,
    hint: topicHint(cluster),
    items
  }).value;
}

// =============================================================================
// 6. 一键语义提炼目标工作区轮转排序
// =============================================================================

/**
 * 对按待审阅线索数降序的候选工作区做轮转排序：冷却期内刚拉起过提炼的工作区后移，避免长期独占
 * @param {Array<{workspaceHash: string, evolvePending: number}>} ranked
 * @param {{ getLastLaunchMs?: (wsHash: string) => number, now?: number, cooldownMs?: number }} [opts]
 */
export function orderSemanticEvolveCandidates(
  ranked,
  { getLastLaunchMs = null, now = Date.now(), cooldownMs = SEMANTIC_EVOLVE_ROTATION_COOLDOWN_MS } = {}
) {
  const list = Array.isArray(ranked) ? ranked.filter((r) => r && r.workspaceHash) : [];
  const nowMs = normalizeNowMs(now);
  return list
    .map((item, idx) => {
      const launchedAt = typeof getLastLaunchMs === 'function' ? Number(getLastLaunchMs(item.workspaceHash) || 0) : 0;
      const cooling = launchedAt > 0 && nowMs - launchedAt >= 0 && nowMs - launchedAt < cooldownMs;
      return { item, idx, cooling };
    })
    .sort((a, b) => (Number(a.cooling) - Number(b.cooling)) || (a.idx - b.idx))
    .map(({ item, cooling }) => ({ ...item, cooling }));
}
