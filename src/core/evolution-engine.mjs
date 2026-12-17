/**
 * 天工（TianGong）主动演进挖掘、锚点防腐与提案落盘引擎（D2 / D3 / D4 / D5 / D6）
 * - 零第三方运行时依赖，严格使用 Node 内置模块与已有存储/契约/路径原语
 * - 全链路 Fail-Open，写库前校验 CLI 独占锁，模块级防重入
 * - UTF-8 无 BOM
 */

import { createHash, randomUUID } from 'node:crypto';
import { parseLosslessJson } from './checked-json.mjs';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  readFileSyncWithRetry,
  sleepSyncMs,
  withFileLockSync
} from './atomic-fs.mjs';
import { getAntigravityRoot, readQuotaSamples } from './antigravity-db.mjs';
import { appendEvent } from './events.mjs';
import { verificationSql, VERIFICATION_HASHES_SQL } from './verification-scope.mjs';
import { applyMemoryHealthProposal } from './memory-health.mjs';
import { draftSkillName, installSkillFromDraft } from './skill-library.mjs';
import {
  ANCHOR_MATCH_PREFIX_CHARS,
  EVOLVE_CONVERSATION_TITLE_PREFIX,
  GLOBAL_MEMORY_INDEX_KEY,
  INBOX_TARGET_KINDS,
  MAX_ANCHOR_SNIPPET_CHARS,
  MAX_FULL_GUIDANCE_CHARS,
  MAX_HYGIENE_RULE_FILES,
  MAX_HYGIENE_RULE_MESSAGE_CHARS,
  MAX_HYGIENE_RULE_PATTERN_CHARS,
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS,
  MAX_MEMORY_KEYWORDS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_PROPOSAL_RATIONALE_CHARS,
  MAX_SKILL_DRAFT_BYTES,
  MAX_STACK_TAG_LEN,
  MEMORY_TYPES,
  computeMemoryReviewDueMs
} from './evolution-contract.mjs';
import {
  EVOLVE_MEMORY_EVENT_SQL,
  checkExclusiveLockSkip,
  createInboxProposal,
  insertMemoryEventInTx,
  insertMemoryRevisionInTx,
  readMemorySnapshotInTx,
  decideInboxProposal,
  getEvolutionDbPath,
  isExclusiveLockActive,
  listProjectMemories,
  memoryIndexStackTags,
  mergeTriggerUpdate,
  openEvolutionDb,
  readMemoryIndex,
  readWorkspaceMeta,
  rebuildMemoryIndex,
  recordWorkspaceMeta
} from './evolution-store.mjs';
import {
  extractToolCallsFromEntry,
  readTranscriptIncrementalChunk
} from './friction-collector.mjs';
import { engineeringDrafts } from './engineering-experience.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { extractCommandProgram, isSafeConversationId } from './insights-contract.mjs';
import { buildEvolveRoundPrompt, ensureEvolveProject, getEvolveRulesPath } from './evolve-workspace.mjs';
import { prepareEvolveAgentApi } from './evolve-agent-api.mjs';
import {
  attachEvolutionRun, checkProposalEvidence, checkReviewGrantInTx, failEvolutionRun, getEvolutionDecision, startEvolutionRun,
  validEvolutionConversationId
} from './evolution-reports.mjs';
import {
  applyMemoryForget, applyMemoryPatch, applyReviewOperation, materializeMemoryFile, isMemoryHealthFileCurrent, flushMemoryHealthIndexes
} from './memory-service.mjs';
import { checkReviewDuplicateInTx, checkReviewExpansionInTx, checkReviewPromotionInTx } from './memory-review.mjs';
import { approveSettingCalibration, validateSettingCalibration } from './evolution-calibration.mjs';
import { approveTierChange, validateTierDraft } from './memory-tier-change.mjs';
import { approveRulePatch, validateRulePatchDraft } from './rule-patch.mjs';
import { checkRepositoryText } from './rule-patch-files.mjs';
import { approveFiles, publishChecked, recoverInboxFileApprovals as recoverFileDecisions } from './inbox-file-approval.mjs';
import { sharedEditVersion, sharedEntryHash, sharedMemoryTitle } from './repo-memory-key.mjs';
import { isRelativeTriggerPath, normalizeProposalTriggers } from './memory-routing.mjs';
import { redactCredentialsDeep, redactCredentialText } from './privacy-redact.mjs';
import { unsafeMemoryPath } from './tiangong-home.mjs';
import { resolveEffectivePolicy } from './project-policy.mjs';
import { REPO_REL, ensureRepoTiangongMigrated, resolveReviewChecklistPath } from './repo-tiangong.mjs';
import { resolveSafeLsOrigin } from './quota-sampler.mjs';
import { loadSettings } from './settings.mjs';
import { decodeTextFile, decodeUtf8Text, describeEncoding, encodeText, splitLinesWithByteRanges, textEol } from './text-file-encoding.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
  workspaceHash as computeWorkspaceHash
} from './workspace-key.mjs';

export const EVOLVE_CONVERSATION_TAG = 'tiangong-evolve';
export const EVOLVE_MODEL = 'gemini-4-neon-xhigh';
export const EVOLVE_SUGGEST_THRESHOLD = 20;
const SEMANTIC_EVOLVE_COOLDOWN_MS = 60 * 1000;
const SEMANTIC_EVOLVE_LIST_TIMEOUT_MS = 4000;
const SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS = 10000;

const semanticEvolveLaunchingWorkspaces = new Set();
const recentSemanticEvolveLaunches = new Map();

export const R1_BLACKLIST_RE =
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|404 Not Found|ERESOLVE|Could not resolve host|network error|timeout of \d+ms exceeded/i;

export const INJECT_OUTCOME_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_ANCHOR_THROTTLE_MS = 10 * 60 * 1000;

const DAY_MS = 24 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const D6_BATCH_LIMIT = 50;
const R1_MIN_OCCURRENCES = 3;
const R1_MIN_UNIQUE_SESSIONS = 2;
const R2_MIN_SIGNALS = 5;
const MAX_TRANSCRIPT_SCAN_BYTES = 512 * 1024;
const MAX_JSON_FILE_BYTES = 1024 * 1024;

const VALID_INBOX_TARGET_SET = new Set(INBOX_TARGET_KINDS);
const MEMORY_TARGET_KIND_SET = new Set([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global'
]);
const MAX_SCOPE_REASON_CHARS = 200;
const VALID_HYGIENE_SEVERITIES = new Set(['warn', 'block']);
const SKILL_DRAFT_NAME_RE = /^[a-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SKIP_REVIEW_RE = /skip-review/i;

const EDIT_SIGNAL_TYPES = new Set([
  'repeat_file_edit',
  'file_edit',
  'write_tool',
  'code_edit',
  'edit'
]);

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
  'apply_patch',
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

// 模块级防重入锁（防止同进程并发挖掘交错写入）
let miningRunning = false;
// 代码锚点防腐工作区节流表：`${resolve(dataDir)}|${workspaceHash}` -> { lastAuditAt, gitHeadMtimeMs }
const anchorAuditThrottleMap = new Map();

const MAX_BUSY_RETRIES = 6;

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
        sleepSyncMs(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function sanitizePlainObject(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function safeParseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? sanitizePlainObject(parsed) : {};
  } catch {
    return {};
  }
}

function safeParseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeTruncateChars(text, maxChars) {
  const str = redactCredentialText(String(text ?? ''));
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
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

function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return true;
  return false;
}

function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 虚拟卷不支持 native realpath 时回退标准实现
    }
  }
  return realpathSync(targetPath);
}

function toComparePath(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return (/^[A-Za-z]:/.test(norm) || process.platform === 'win32') ? norm.toLowerCase() : norm;
}

function isInsideDir(rootDir, targetAbs) {
  const rootCmp = toComparePath(rootDir);
  const targetCmp = toComparePath(targetAbs);
  const rel = relative(rootCmp, targetCmp).replace(/\\/g, '/');
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function isSafeRelativeWorkspacePattern(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('\0') || unsafeMemoryPath(trimmed)) return false;
  return isRelativeTriggerPath(trimmed);
}

function computeProposalDedupeKey(workspaceHash, targetKind, title) {
  const normTitle = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(`${workspaceHash}|${targetKind}|${normTitle}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

function parseEntryTsMs(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.trunc(entry.ts);
  }
  const raw = entry.created_at || entry.timestamp;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}

function resolveSafeWorkspaceTarget(workspaceRoot, relPath, { requireFileExists = false } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return { ok: false, reason: 'missing_workspace_root', absRoot: '', absTarget: '' };
  }
  if (!isSafeRelativeWorkspacePattern(relPath)) {
    return { ok: false, reason: 'unsafe_relative_path', absRoot: '', absTarget: '' };
  }
  try {
    const absRoot = resolve(workspaceRoot.trim());
    const rootStat = statSync(absRoot);
    if (!rootStat.isDirectory()) {
      return { ok: false, reason: 'invalid_workspace_root', absRoot, absTarget: '' };
    }
    const cleanRel = relPath.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    const absTarget = resolve(absRoot, cleanRel);
    if (!isInsideDir(absRoot, absTarget)) {
      return { ok: false, reason: 'path_escape', absRoot, absTarget };
    }

    const realRoot = safeRealpath(absRoot);
    if (requireFileExists) {
      let lst;
      try {
        lst = lstatSync(absTarget);
      } catch {
        return { ok: false, reason: 'missing_file', absRoot, absTarget };
      }
      if (!lst.isFile() && !lst.isSymbolicLink()) {
        return { ok: false, reason: 'not_a_file', absRoot, absTarget };
      }
      const realTarget = safeRealpath(absTarget);
      const st = statSync(realTarget);
      if (!st.isFile() || !isInsideDir(realRoot, realTarget)) {
        return { ok: false, reason: 'path_escape', absRoot, absTarget };
      }
      return { ok: true, reason: '', absRoot, absTarget: realTarget };
    }

    const realTarget = realpathWithNearestAncestor(absTarget);
    if (!isInsideDir(realRoot, realTarget)) {
      return { ok: false, reason: 'path_escape', absRoot, absTarget };
    }
    // 这些仓库内容层文件以原子改名写入，不能切断已有的链接关系。
    const entry = lstatSync(absTarget, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || entry.nlink > 1)) {
      return { ok: false, reason: 'linked_file', absRoot, absTarget };
    }
    return { ok: true, reason: '', absRoot, absTarget };
  } catch (err) {
    return { ok: false, reason: err?.message || 'workspace_path_error', absRoot: '', absTarget: '' };
  }
}

function inferStackTagsForWorkspace(wsHash, workspaceRoot, { dataDir, settings, now } = {}) {
  if (workspaceRoot) {
    try {
      const base = settings || loadSettings({ dataDir });
      const policy = resolveEffectivePolicy(base, workspaceRoot, { dataDir, now, emitEvents: false });
      if (Array.isArray(policy?.stackTags)) {
        return policy.stackTags;
      }
    } catch {
      // 回落从既有索引读取 stackTags
    }
  }
  if (wsHash) {
    const prevIdx = readMemoryIndex(wsHash, { dataDir });
    return memoryIndexStackTags(prevIdx);
  }
  return [];
}

function rebuildAffectedWorkspaceIndexes({
  dataDir,
  workspaceHash: wsHash = '',
  workspaceRoot = '',
  stackTags = null,
  includeAllIndexed = false,
  now = Date.now()
}) {
  const targets = new Set();
  if (wsHash) targets.add(wsHash);
  if (includeAllIndexed) {
    // 全局记忆变化同时刷新无工作区会话用的全局送达索引
    targets.add(GLOBAL_MEMORY_INDEX_KEY);
    const projectsDir = join(resolvePluginDataDir(dataDir), 'projects');
    if (existsSync(projectsDir)) {
      try {
        for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
          if (entry.isDirectory() && existsSync(join(projectsDir, entry.name, 'memory-index.json'))) {
            targets.add(entry.name);
          }
        }
      } catch {
        // Fail-Open
      }
    }
  }
  const rebuilt = [];
  for (const targetWs of targets) {
    const tags = targetWs === GLOBAL_MEMORY_INDEX_KEY
      ? []
      : (Array.isArray(stackTags) && targetWs === wsHash
          ? stackTags
          : inferStackTagsForWorkspace(targetWs, targetWs === wsHash ? workspaceRoot : '', { dataDir, now }));
    rebuildMemoryIndex(targetWs, { dataDir, stackTags: tags, now });
    rebuilt.push(targetWs);
  }
  return rebuilt;
}

// =============================================================================
// 1. D3 提案输入契约校验
// =============================================================================

function validateStringArrayField(raw, fieldName, maxLen, { safeRelative = false, maxItemChars = 256 } = {}) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `${fieldName} 必须为数组` };
  }
  if (raw.length > maxLen) {
    return { ok: false, reason: `${fieldName} 数量不能超过 ${maxLen}` };
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string') {
      return { ok: false, reason: `${fieldName}[${i}] 必须为字符串` };
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return { ok: false, reason: `${fieldName}[${i}] 不能为空` };
    }
    if (trimmed.length > maxItemChars) {
      return { ok: false, reason: `${fieldName}[${i}] 长度超过 ${maxItemChars}` };
    }
    if (safeRelative && !isSafeRelativeWorkspacePattern(trimmed)) {
      return { ok: false, reason: `${fieldName}[${i}] 包含越界或绝对路径：${trimmed}` };
    }
    const norm = safeRelative ? trimmed.replace(/\\/g, '/').replace(/^\.\/+/, '') : trimmed;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return { ok: true, value: out };
}

function validateEvidenceField(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'evidence 必须为对象' };
  }
  const clean = sanitizePlainObject(raw);
  const out = {};
  for (const key of ['sessions', 'commands', 'files']) {
    if (clean[key] !== undefined) {
      if (!Array.isArray(clean[key])) {
        return { ok: false, reason: `evidence.${key} 必须为数组` };
      }
      const list = [];
      for (const item of clean[key]) {
        if (typeof item !== 'string') {
          return { ok: false, reason: `evidence.${key} 成员必须为字符串` };
        }
        const t = item.trim();
        if (t) list.push(t);
      }
      out[key] = list;
    }
  }
  if (clean.count !== undefined) {
    const cnt = Number(clean.count);
    if (!Number.isFinite(cnt) || cnt < 0) {
      return { ok: false, reason: 'evidence.count 必须为非负数字' };
    }
    out.count = Math.trunc(cnt);
  }
  for (const [k, v] of Object.entries(clean)) {
    if (k in out) continue;
    out[k] = v;
  }
  return { ok: true, value: out };
}

function validateCodeAnchorsField(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'codeAnchors 必须为数组' };
  }
  if (raw.length > 10) {
    return { ok: false, reason: 'codeAnchors 数量不能超过 10' };
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      return { ok: false, reason: `codeAnchors[${i}] 必须为对象` };
    }
    if (typeof item.pkg === 'string' && item.pkg.trim()) {
      if (unsafeMemoryPath(item.pkg) || item.pkg.trim().length > 128) {
        return { ok: false, reason: `codeAnchors[${i}].pkg 含疑似凭据或超过 128 字` };
      }
      out.push({ pkg: item.pkg.trim() });
      continue;
    }
    if (typeof item.file === 'string' && item.file.trim()) {
      if (!isSafeRelativeWorkspacePattern(item.file)) {
        return { ok: false, reason: `codeAnchors[${i}].file 越界或非法` };
      }
      const lineNum = item.line === undefined ? 1 : Number(item.line);
      if (!Number.isInteger(lineNum) || lineNum < 1) {
        return { ok: false, reason: `codeAnchors[${i}].line 必须为正整数` };
      }
      const snippet = typeof item.snippet === 'string'
        ? safeTruncateChars(item.snippet.trim(), MAX_ANCHOR_SNIPPET_CHARS)
        : '';
      out.push({
        file: item.file.trim().replace(/\\/g, '/').replace(/^\.\/+/, ''),
        line: lineNum,
        snippet
      });
      continue;
    }
    return { ok: false, reason: `codeAnchors[${i}] 必须包含 file 或 pkg` };
  }
  return { ok: true, value: out };
}

/**
 * 校验演进提案输入（供 CLI import-proposals 与面板 RPC 共用）
 * @returns {{ ok: true, value: object } | { ok: false, reason: string }}
 */
const MEMORY_PATCH_STRING_FIELDS = Object.freeze({
  title: MAX_MEMORY_TITLE_CHARS,
  body: MAX_MEMORY_BODY_CHARS,
  why: MAX_MEMORY_BODY_CHARS,
  howToApply: MAX_MEMORY_BODY_CHARS,
  description: MAX_SCOPE_REASON_CHARS
});
const VALID_MEMORY_TYPE_SET = new Set(MEMORY_TYPES);

function checkProposalTriggers(draft, field, internal = false) {
  const patch = field === 'patch.triggers';
  const result = normalizeProposalTriggers(draft.triggers, {
    patch, internal, triggerKinds: draft.triggerKinds, title: draft.title, body: draft.guidance ?? draft.body
  });
  if (!result.ok) return { ...result, field };
  if (!patch && draft.triggerKinds !== undefined) {
    return { ok: false, field, reason: '请核对触发器及其类别，禁止修改精确指纹或提交内部字段' };
  }
  // 旧版即时修订带来源标识。按规范化后的值关联，不能按位置复制到其他类别。
  if (internal) {
    for (const t of result.value) {
      const original = draft.triggers.find(item => item.kind === t.kind && item.value.trim().toLowerCase() === t.value.toLowerCase());
      if (original?.evidence) t.evidence = { from: safeTruncateChars(original.evidence.from, 40) };
    }
  }
  return result;
}

/**
 * 校验记忆类提案草案里的即时记忆扩展字段（类型、为什么、适用条件、宿主、触发器、取代）
 */
function validateMemoryDraftExtras(draft) {
  const out = {};
  const rawType = draft.memoryType ?? draft.type;
  if (rawType !== undefined && rawType !== null && rawType !== '') {
    if (!VALID_MEMORY_TYPE_SET.has(String(rawType))) {
      return { ok: false, reason: `draftPayload.memoryType 必须为 ${MEMORY_TYPES.join(' / ')} 之一` };
    }
    out.memoryType = String(rawType);
  }
  for (const key of ['description', 'why', 'howToApply']) {
    if (draft[key] === undefined || draft[key] === null) continue;
    if (typeof draft[key] !== 'string') return { ok: false, reason: `draftPayload.${key} 必须为字符串` };
    const value = draft[key].trim();
    const limit = key === 'description' ? MAX_SCOPE_REASON_CHARS : MAX_MEMORY_BODY_CHARS;
    if (value.length > limit) return { ok: false, reason: `draftPayload.${key} 超过 ${limit} 字上限` };
    if (value) out[key] = value;
  }
  if (draft.hosts !== undefined && draft.hosts !== null) {
    const hostsCheck = validateStringArrayField(draft.hosts, 'draftPayload.hosts', 4, { maxItemChars: 32 });
    if (!hostsCheck.ok) return hostsCheck;
    if (hostsCheck.value.length > 0) out.hosts = hostsCheck.value;
  }
  if (draft.triggers !== undefined || draft.triggerKinds !== undefined) {
    const checked = checkProposalTriggers(draft, 'triggers');
    if (!checked.ok) return checked;
    if (checked.value.length) out.triggers = checked.value;
  }
  if (Array.isArray(draft.supersedes)) {
    const ids = [...new Set(draft.supersedes.map((v) => Math.trunc(Number(v))).filter((v) => Number.isInteger(v) && v > 0))].slice(0, 10);
    if (ids.length > 0) out.supersedes = ids;
  }
  if (typeof draft.routeKind === 'string' && draft.routeKind.trim()) {
    if (unsafeMemoryPath(draft.routeKind) || draft.routeKind.trim().length > 40) {
      return { ok: false, reason: 'draftPayload.routeKind 含疑似凭据或超过 40 字' };
    }
    out.routeKind = draft.routeKind.trim();
  }
  return { ok: true, value: out };
}

/**
 * 校验记忆修订提案的补丁（字段白名单 + 长度上限）
 */
function validateMemoryUpdatePatch(rawPatch, operation) {
  if (!isPlainObject(rawPatch)) return { ok: false, reason: 'memory_update.patch 必须为对象' };
  const out = {};
  for (const [key, limit] of Object.entries(MEMORY_PATCH_STRING_FIELDS)) {
    if (rawPatch[key] === undefined) continue;
    if (typeof rawPatch[key] !== 'string') return { ok: false, reason: `memory_update.patch.${key} 必须为字符串` };
    const value = rawPatch[key].trim();
    if (value.length > limit) return { ok: false, reason: `memory_update.patch.${key} 超过 ${limit} 字上限` };
    if (key === 'title' && !value) return { ok: false, reason: 'memory_update.patch.title 不能为空' };
    if (operation && key === 'body' && !value) return { ok: false, reason: '复审不能清空记忆正文' };
    out[key] = value;
  }
  if (rawPatch.memoryType !== undefined) {
    if (!VALID_MEMORY_TYPE_SET.has(String(rawPatch.memoryType))) {
      return { ok: false, reason: 'memory_update.patch.memoryType 非法' };
    }
    out.memoryType = String(rawPatch.memoryType);
  }
  if (rawPatch.hosts !== undefined) {
    const hostsCheck = validateStringArrayField(rawPatch.hosts, 'memory_update.patch.hosts', 4, { maxItemChars: 32 });
    if (!hostsCheck.ok) return hostsCheck;
    out.hosts = hostsCheck.value;
  }
  if (rawPatch.triggers !== undefined || rawPatch.triggerKinds !== undefined) {
    const checked = checkProposalTriggers(rawPatch, 'patch.triggers', !operation);
    if (!checked.ok) return checked;
    out.triggers = checked.value;
    out.triggerKinds = checked.kinds;
  }
  if (operation === 'verify') {
    if (!Number.isSafeInteger(rawPatch.reviewDueMs) || rawPatch.reviewDueMs <= 0) {
      return { ok: false, reason: '核实后请给出下次复核的毫秒时间戳' };
    }
    out.reviewDueMs = rawPatch.reviewDueMs;
  }
  if (operation === 'merge' && rawPatch.duplicateOf !== undefined) {
    const ref = rawPatch.duplicateOf;
    if (!isPlainObject(ref) || !Number.isSafeInteger(ref.memoryId) || ref.memoryId < 1 ||
        Object.keys(rawPatch).length !== 1 || Object.keys(ref).length !== 1) {
      return { ok: false, reason: '外部重复标注只能引用一条已核实的原件' };
    }
    out.duplicateOf = { memoryId: ref.memoryId };
  }
  if (operation && Object.keys(rawPatch).some(k => !Object.hasOwn(out, k))) {
    return { ok: false, reason: '复审补丁含不支持的字段，请核对修订范围' };
  }
  if (!Object.keys(out).length && operation !== 'expand_scope') return { ok: false, reason: 'memory_update.patch 至少包含一项修订' };
  return { ok: true, value: out };
}

function reviewFields(draft, patch) {
  const { operation, action, memoryId, mergeIds, parts } = draft;
  if (operation === undefined && mergeIds === undefined && parts === undefined) return { ok: true, value: {} };
  const invalid = { ok: false, reason: '复审动作、原记忆、合并编号或拆分字段不合法' };
  if (!['rewrite', 'merge', 'split', 'supersede', 'verify', 'retire', 'expand_scope'].includes(operation) ||
      (operation === 'retire') !== (action === 'forget') || !Number.isSafeInteger(memoryId) ||
      Object.keys(draft).some(k => !['memoryId', 'action', 'reason', 'patch', 'operation', 'mergeIds', 'parts'].includes(k)) ||
      (operation !== 'merge' && mergeIds !== undefined) || (operation !== 'split' && parts !== undefined) ||
      (['retire', 'expand_scope'].includes(operation) && Object.keys(draft.patch || {}).length)) return invalid;
  const value = { operation };
  if (operation === 'merge') {
    if (patch.duplicateOf) return mergeIds === undefined ? { ok: true, value } : invalid;
    if (!Array.isArray(mergeIds) || !mergeIds.length || mergeIds.length > 10 ||
        new Set(mergeIds).size !== mergeIds.length ||
        !mergeIds.every(id => Number.isSafeInteger(id) && id > 0 && id !== memoryId)) return invalid;
    value.mergeIds = [...mergeIds];
  }
  if (operation === 'split') {
    if (!Array.isArray(parts) || !parts.length || parts.length > 10 || !patch.body) return invalid;
    value.parts = [];
    for (const part of parts) {
      if (!isPlainObject(part) || Object.keys(part).some(k =>
        !['title', 'guidance', 'why', 'howToApply', 'memoryType', 'description', 'triggers'].includes(k))) return invalid;
      const extra = validateMemoryDraftExtras(part);
      if (!extra.ok && extra.field) return { ...extra, field: `parts[${value.parts.length}].triggers` };
      if (!extra.ok || typeof part.title !== 'string' || !part.title.trim() || part.title.length > MAX_MEMORY_TITLE_CHARS ||
          typeof part.guidance !== 'string' || !part.guidance.trim() || part.guidance.length > MAX_MEMORY_BODY_CHARS) return invalid;
      value.parts.push({ title: part.title.trim(), guidance: part.guidance.trim(), ...extra.value });
    }
  }
  return { ok: true, value };
}
export function validateProposalInput(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: '提案必须为 JSON 对象' };
  }

  const targetKind = String(raw.targetKind ?? raw.target_kind ?? '').trim();
  if (!VALID_INBOX_TARGET_SET.has(targetKind)) {
    return { ok: false, reason: '非法 targetKind' };
  }

  const rawTitle = raw.title;
  if (typeof rawTitle !== 'string') {
    return { ok: false, reason: 'title 必须为字符串' };
  }
  const title = rawTitle.trim();
  if (!title) {
    return { ok: false, reason: 'title 不能为空' };
  }
  if (title.length > MAX_MEMORY_TITLE_CHARS) {
    return { ok: false, reason: `title 长度超过 ${MAX_MEMORY_TITLE_CHARS} 字上限` };
  }

  let rationale = '';
  if (raw.rationale !== undefined && raw.rationale !== null) {
    if (typeof raw.rationale !== 'string') {
      return { ok: false, reason: 'rationale 必须为字符串' };
    }
    rationale = raw.rationale.trim();
    if (rationale.length > MAX_PROPOSAL_RATIONALE_CHARS) {
      return { ok: false, reason: `rationale 长度超过 ${MAX_PROPOSAL_RATIONALE_CHARS} 字上限` };
    }
  }

  const evCheck = validateEvidenceField(raw.evidence);
  if (!evCheck.ok) return evCheck;

  const rawDraft = raw.draftPayload ?? raw.draft_payload;
  if (!isPlainObject(rawDraft)) {
    return { ok: false, reason: 'draftPayload 必须为对象' };
  }
  const draft = sanitizePlainObject(rawDraft);
  const workspaceHash = String(raw.workspaceHash ?? raw.workspace_hash ?? '').trim();

  let validatedDraft;
  let estimatedTokenTax = 0;

  if (
    targetKind === 'memory_private' ||
    targetKind === 'memory_shared' ||
    targetKind === 'memory_stack' ||
    targetKind === 'memory_global'
  ) {
    let memTitle = title;
    if (draft.title !== undefined && draft.title !== null) {
      if (typeof draft.title !== 'string' || !draft.title.trim()) {
        return { ok: false, reason: 'draftPayload.title 不能为空字符串' };
      }
      memTitle = draft.title.trim();
      if (memTitle.length > MAX_MEMORY_TITLE_CHARS) {
        return { ok: false, reason: `draftPayload.title 超过 ${MAX_MEMORY_TITLE_CHARS} 字上限` };
      }
    }

    if (typeof draft.guidance !== 'string' || !draft.guidance.trim()) {
      return { ok: false, reason: `${targetKind} 的 draftPayload.guidance 必须为非空字符串` };
    }
    const guidance = draft.guidance.trim();
    if (guidance.length > MAX_MEMORY_BODY_CHARS) {
      return { ok: false, reason: `draftPayload.guidance 长度超过 ${MAX_MEMORY_BODY_CHARS} 字上限` };
    }

    let category = 'general';
    if (draft.category !== undefined && draft.category !== null) {
      if (typeof draft.category !== 'string' || !draft.category.trim()) {
        return { ok: false, reason: 'draftPayload.category 必须为非空字符串' };
      }
      category = redactCredentialText(draft.category).trim().slice(0, 64);
    }

    const globsCheck = validateStringArrayField(draft.pathGlobs, 'draftPayload.pathGlobs', MAX_MEMORY_GLOBS, {
      safeRelative: true,
      maxItemChars: 160
    });
    if (!globsCheck.ok) return globsCheck;

    const sigsCheck = validateStringArrayField(
      draft.errorSignatures,
      'draftPayload.errorSignatures',
      MAX_MEMORY_ERROR_SIGNATURES,
      { maxItemChars: 128 }
    );
    if (!sigsCheck.ok) return sigsCheck;

    const kwCheck = validateStringArrayField(draft.keywords, 'draftPayload.keywords', MAX_MEMORY_KEYWORDS, {
      maxItemChars: 64
    });
    if (!kwCheck.ok) return kwCheck;

    const anchorsCheck = validateCodeAnchorsField(draft.codeAnchors);
    if (!anchorsCheck.ok) return anchorsCheck;

    const rawStackTag = draft.stackTag ?? draft.stack_tag ?? raw.stackTag ?? '';
    if (rawStackTag !== '' && typeof rawStackTag !== 'string') {
      return { ok: false, reason: 'stackTag 必须为字符串' };
    }
    const stackTag = String(rawStackTag || '').trim();
    if (targetKind === 'memory_stack' && !stackTag) {
      return { ok: false, reason: 'memory_stack 必须提供非空 draftPayload.stackTag' };
    }
    if (stackTag.length > MAX_STACK_TAG_LEN) {
      return { ok: false, reason: `stackTag 长度不能超过 ${MAX_STACK_TAG_LEN}` };
    }

    const rawScopeReason = draft.scopeReason ?? draft.scope_reason ?? '';
    if (rawScopeReason !== '' && typeof rawScopeReason !== 'string') {
      return { ok: false, reason: 'draftPayload.scopeReason 必须为字符串' };
    }
    const scopeReason = safeTruncateChars(String(rawScopeReason || '').trim(), MAX_SCOPE_REASON_CHARS);

    const memFields = validateMemoryDraftExtras({ ...draft, title: memTitle });
    if (!memFields.ok) return memFields;

    validatedDraft = {
      category,
      title: targetKind === 'memory_shared' ? sharedMemoryTitle(memTitle) : memTitle,
      guidance,
      ...memFields.value,
      pathGlobs: globsCheck.value,
      errorSignatures: sigsCheck.value,
      keywords: kwCheck.value,
      ...(anchorsCheck.value.length > 0 ? { codeAnchors: anchorsCheck.value } : {}),
      ...(stackTag ? { stackTag } : {}),
      ...(scopeReason ? { scopeReason } : {})
    };
  } else if (targetKind === 'tier_change' || targetKind === 'rule_patch') {
    const checked = targetKind === 'tier_change' ? validateTierDraft(draft) : validateRulePatchDraft(draft);
    if (!checked.ok) return checked;
    validatedDraft = checked.value;
  } else if (targetKind === 'memory_update') {
    const memoryId = Math.trunc(Number(draft.memoryId));
    if (!Number.isInteger(memoryId) || memoryId <= 0) {
      return { ok: false, reason: 'memory_update.memoryId 必须为正整数' };
    }
    const action = draft.action === 'forget' ? 'forget' : (draft.action === 'update' ? 'update' : '');
    if (!action) {
      return { ok: false, reason: "memory_update.action 仅允许 'update' 或 'forget'" };
    }
    const reasonText = typeof draft.reason === 'string' ? draft.reason.trim() : '';
    if (!reasonText) {
      return { ok: false, reason: 'memory_update.reason 不能为空' };
    }
    const patchCheck = action === 'update' ? validateMemoryUpdatePatch(draft.patch, draft.operation) : { ok: true, value: {} };
    if (!patchCheck.ok) return patchCheck;
    const review = reviewFields(draft, patchCheck.value);
    if (!review.ok) return review;
    validatedDraft = {
      memoryId,
      action,
      ...review.value,
      reason: safeTruncateChars(reasonText, MAX_PROPOSAL_RATIONALE_CHARS),
      patch: patchCheck.value
    };
  } else if (targetKind === 'hygiene_rule') {
    if (typeof draft.pattern !== 'string' || !draft.pattern.trim()) {
      return { ok: false, reason: 'hygiene_rule 的 draftPayload.pattern 不能为空' };
    }
    const pattern = draft.pattern.trim();
    if (pattern.length > MAX_HYGIENE_RULE_PATTERN_CHARS) {
      return { ok: false, reason: `hygiene_rule.pattern 超过 ${MAX_HYGIENE_RULE_PATTERN_CHARS} 字上限` };
    }
    try {
      // 校验正则语法合法
      new RegExp(pattern);
    } catch (err) {
      return { ok: false, reason: `hygiene_rule.pattern 正则编译失败：${err?.message || 'invalid regex'}` };
    }

    let message = '';
    if (draft.message !== undefined && draft.message !== null) {
      if (typeof draft.message !== 'string') {
        return { ok: false, reason: 'hygiene_rule.message 必须为字符串' };
      }
      message = draft.message.trim();
      if (message.length > MAX_HYGIENE_RULE_MESSAGE_CHARS) {
        return { ok: false, reason: `hygiene_rule.message 超过 ${MAX_HYGIENE_RULE_MESSAGE_CHARS} 字上限` };
      }
    }

    const filesCheck = validateStringArrayField(draft.files, 'draftPayload.files', MAX_HYGIENE_RULE_FILES, {
      safeRelative: true,
      maxItemChars: 256
    });
    if (!filesCheck.ok) return filesCheck;

    const severity = typeof draft.severity === 'string' ? draft.severity.trim() : '';
    if (!VALID_HYGIENE_SEVERITIES.has(severity)) {
      return { ok: false, reason: "hygiene_rule.severity 仅允许 'warn' 或 'block'" };
    }

    validatedDraft = {
      pattern,
      message,
      files: filesCheck.value,
      severity
    };
  } else if (targetKind === 'checklist_item') {
    if (typeof draft.heading !== 'string' || !draft.heading.trim()) {
      return { ok: false, reason: 'checklist_item 的 draftPayload.heading 不能为空' };
    }
    if (typeof draft.item !== 'string' || !draft.item.trim()) {
      return { ok: false, reason: 'checklist_item 的 draftPayload.item 不能为空' };
    }
    const heading = draft.heading.trim();
    const item = draft.item.trim();
    if (heading.length > 160) {
      return { ok: false, reason: 'checklist_item.heading 长度不能超过 160 字' };
    }
    if (item.length > 800) {
      return { ok: false, reason: 'checklist_item.item 长度不能超过 800 字' };
    }
    validatedDraft = { heading, item };
  } else if (targetKind === 'skill_draft') {
    if (typeof draft.name !== 'string' || !SKILL_DRAFT_NAME_RE.test(draft.name.trim())) {
      return { ok: false, reason: 'skill_draft.name 仅允许 [a-z0-9_-] 且长度在 1..64 之间' };
    }
    if (typeof draft.content !== 'string' || !draft.content.trim()) {
      return { ok: false, reason: 'skill_draft.content 必须为非空字符串' };
    }
    const contentBytes = Buffer.byteLength(draft.content, 'utf8');
    if (contentBytes > MAX_SKILL_DRAFT_BYTES) {
      return { ok: false, reason: `skill_draft.content 超过 ${MAX_SKILL_DRAFT_BYTES} 字节上限` };
    }
    estimatedTokenTax = Math.ceil(contentBytes / 4);
    validatedDraft = {
      name: draft.name.trim(),
      content: draft.content
    };
  } else if (targetKind === 'tiangong_calibration') {
    const check = validateSettingCalibration(draft);
    if (!check.ok) return check;
    validatedDraft = check.value;
  } else if (targetKind === 'stale_cleanup') {
    // 旧提案缺少版本和两阶段闲置证据，保留历史可驳回，禁止经提炼入口重新生成。
    return { ok: false, reason: '记忆维护提案只能由每日健康调整生成。' };
  }

  return {
    ok: true,
    value: {
      workspaceHash,
      targetKind,
      title,
      rationale,
      evidence: evCheck.value,
      draftPayload: validatedDraft,
      estimatedTokenTax
    }
  };
}

// =============================================================================
// 2. D2 / D6 确定性挖掘
// =============================================================================

function hasWriteOperationInTranscriptEntries(entries, fromTs, toTs, { enforceWindow = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const entryTs = parseEntryTsMs(entry);
    if (enforceWindow && (entryTs === null || entryTs < fromTs || entryTs > toTs)) {
      continue;
    }
    if (entry.hasWrite === true || entry.edited === true || entry.kind === 'edit') {
      return true;
    }
    if (typeof entry.toolName === 'string' && WRITE_TOOL_NAMES.has(entry.toolName.toLowerCase())) {
      return true;
    }
    if (String(entry.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      const calls = extractToolCallsFromEntry(entry);
      if (calls.some((c) => {
        const isBatchEdit = /^(?:mcp__?agy-fast__?)?(?:fast_)?apply_edits$/i.test(String(c.toolName || ''));
        return c.editPaths.length > 0 || c.truncatedBatchEdit || (c.kind === 'edit' && !isBatchEdit);
      })) {
        return true;
      }
    }
  }
  return false;
}

function checkSignalRowRepresentsEdit(sigRow, injectId) {
  if (!sigRow || Number(sigRow.id) === Number(injectId)) return false;
  const sigType = String(sigRow.signal_type || '').trim();
  if (EDIT_SIGNAL_TYPES.has(sigType)) return true;
  const payload = safeParseJsonObject(sigRow.payload_json);
  if (payload.hasWrite === true || payload.edited === true || payload.outcome === 'edited') {
    return true;
  }
  if (Array.isArray(payload.editPaths) && payload.editPaths.length > 0) {
    return true;
  }
  if (Number(payload.writeCount) > 0) {
    return true;
  }
  return false;
}

function runD6InjectOutcomeCollection(db, {
  workspaceHash = '',
  appDataDir,
  readTranscriptEntries,
  nowMs
}) {
  const injects = db.prepare(`SELECT * FROM friction_signals WHERE signal_type = 'inject' AND processed = 0
    ${workspaceHash ? 'AND workspace_hash = ?' : ''} AND NOT ${verificationSql()}
    ORDER BY ts ASC, id ASC LIMIT ${D6_BATCH_LIMIT}`);

  const stmtConvSignals = db.prepare(`
    SELECT id, ts, signal_type, target, payload_json
    FROM friction_signals
    WHERE conversation_id = ?
      AND ts >= ?
      AND ts <= ?
      AND id <> ?
  `);
  const stmtInsertOutcome = db.prepare(`
    INSERT OR IGNORE INTO friction_signals (
      uid, ts, workspace_hash, conversation_id, signal_type,
      target, fingerprint, payload_json, processed
    ) VALUES (?, ?, ?, ?, 'inject_outcome', ?, ?, ?, 0)
  `);
  const stmtMarkInjectProcessed = db.prepare('UPDATE friction_signals SET processed = 1 WHERE id = ?');

  const diskTranscriptCache = new Map();
  const loadDiskTranscriptEntries = (convId) => {
    if (diskTranscriptCache.has(convId)) return diskTranscriptCache.get(convId);
    let entries = [];
    if (isSafeConversationId(convId)) {
      const tPath = join(getAntigravityRoot(appDataDir), 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(tPath)) {
        try {
          entries = readTranscriptIncrementalChunk(tPath, 0, MAX_TRANSCRIPT_SCAN_BYTES).entries || [];
        } catch {
          entries = [];
        }
      }
    }
    diskTranscriptCache.set(convId, entries);
    return entries;
  };

  let editedCount = 0;
  let noEditCount = 0;
  let deferredCount = 0;

  runBusyRetry(() => {
    editedCount = 0;
    noEditCount = 0;
    deferredCount = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      // 登记、取样和回写不能交错；同一会话的所有行共享验收归属。
      const injectRows = workspaceHash ? injects.all(workspaceHash) : injects.all();
      for (const row of injectRows) {
        const injectTs = Number(row.ts || 0);
        const windowEnd = injectTs + INJECT_OUTCOME_WINDOW_MS;
        const convId = String(row.conversation_id || '').trim();
        const injectPayload = safeParseJsonObject(row.payload_json);
        const channel = String(injectPayload.channel || row.target || '').trim() || 'unknown';

        let hasEdit =
          injectPayload.edited === true ||
          injectPayload.hasWrite === true ||
          injectPayload.outcome === 'edited' ||
          Number(injectPayload.writeCount) > 0;

        if (!hasEdit && convId) {
          const windowSignals = stmtConvSignals.all(convId, injectTs, windowEnd, row.id);
          for (const sig of windowSignals) {
            if (checkSignalRowRepresentsEdit(sig, row.id)) {
              hasEdit = true;
              break;
            }
          }
        }

        if (!hasEdit && convId) {
          if (typeof readTranscriptEntries === 'function') {
            try {
              const customEntries = readTranscriptEntries(convId, {
                fromTs: injectTs,
                toTs: windowEnd,
                appDataDir,
                injectRow: row
              });
              if (hasWriteOperationInTranscriptEntries(customEntries, injectTs, windowEnd, { enforceWindow: true })) {
                hasEdit = true;
              }
            } catch {
              // Fail-Open
            }
          } else {
            const diskEntries = loadDiskTranscriptEntries(convId);
            if (hasWriteOperationInTranscriptEntries(diskEntries, injectTs, windowEnd, { enforceWindow: true })) {
              hasEdit = true;
            }
          }
        }

        if (!hasEdit && nowMs < windowEnd) {
          deferredCount += 1;
          continue;
        }

        const outcome = hasEdit ? 'edited' : 'no_edit';
        const outcomeUid = createHash('sha256')
          .update(`inject_outcome|${row.id}|${row.uid}`, 'utf8')
          .digest('hex')
          .slice(0, 24);
        const outcomePayload = {
          channel,
          injectId: Number(row.id),
          injectUid: String(row.uid || ''),
          outcome
        };

        stmtInsertOutcome.run(
          outcomeUid,
          nowMs,
          String(row.workspace_hash || ''),
          convId,
          channel,
          outcome,
          JSON.stringify(outcomePayload),
          // insert 固定 processed = 0 以便 R2 消费
        );
        stmtMarkInjectProcessed.run(row.id);

        if (hasEdit) editedCount += 1;
        else noEditCount += 1;
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  });

  return {
    processedInjects: editedCount + noEditCount,
    edited: editedCount,
    noEdit: noEditCount,
    deferred: deferredCount
  };
}

function markSignalIdsProcessed(dataDir, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const db = openEvolutionDb({ dataDir });
  try {
    return runBusyRetry(() => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const result = db.prepare(`UPDATE friction_signals SET processed = 1
          WHERE id IN (SELECT value FROM json_each(?)) AND processed = 0 AND NOT ${verificationSql()}`)
          .run(JSON.stringify(ids));
        db.exec('COMMIT;');
        return Number(result.changes);
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    });
  } finally {
    db.close();
  }
}

function buildCommandPairProposal({ wsHash, fingerprint, rows }) {
  const sessions = [];
  const sessionSeen = new Set();
  const commands = [];
  const cmdSeen = new Set();
  const keywords = [];
  const kwSeen = new Set();

  let sampleFailedCmd = '';
  let sampleSuccessCmd = '';
  let sampleError = '';
  let sampleProgram = '';

  for (const row of rows) {
    const convId = String(row.conversation_id || '').trim();
    if (convId && !sessionSeen.has(convId)) {
      sessionSeen.add(convId);
      sessions.push(convId);
    }

    const payload = safeParseJsonObject(row.payload_json);
    const targetParts = String(row.target || '').split('|');
    const failedCmd = String(payload.failedCommand || payload.command || targetParts[0] || '').trim();
    const successCmd = String(payload.successCommand || payload.fix || payload.fixCommand || failedCmd).trim();
    const errSummary = String(payload.errorSummary || payload.error || targetParts.slice(1).join('|') || '').trim();
    const prog = String(payload.program || extractCommandProgram(failedCmd || successCmd || '') || '').trim();

    if (!sampleFailedCmd && failedCmd) sampleFailedCmd = failedCmd;
    if (!sampleSuccessCmd && successCmd) sampleSuccessCmd = successCmd;
    if (!sampleError && errSummary) sampleError = errSummary;
    if (!sampleProgram && prog) sampleProgram = prog;

    for (const c of [failedCmd, successCmd]) {
      if (c && !cmdSeen.has(c) && commands.length < 10) {
        cmdSeen.add(c);
        commands.push(c);
      }
    }
    if (prog && !kwSeen.has(prog) && keywords.length < MAX_MEMORY_KEYWORDS) {
      kwSeen.add(prog);
      keywords.push(prog);
    }
  }

  const cmdLabel = sampleProgram || sampleFailedCmd.split(/\s+/)[0] || 'command';
  const fpTag = fingerprint ? safeTruncateChars(fingerprint, 8) : 'pattern';
  const title = safeTruncateChars(`命令避坑：${cmdLabel} (${fpTag})`, MAX_MEMORY_TITLE_CHARS);
  const rationale = safeTruncateChars(
    `在 ${sessions.length} 个会话中累计出现 ${rows.length} 次失败后修复模式（指纹 ${fingerprint || fpTag}），建议沉淀为项目私有避坑记忆。`,
    MAX_PROPOSAL_RATIONALE_CHARS
  );

  const symptomLine = `症状：执行 \`${safeTruncateChars(sampleFailedCmd || cmdLabel, 140)}\` 报错（${safeTruncateChars(sampleError || fingerprint, 200)}）。`;
  const fixLine = `成功做法：按正确前提或参数执行 \`${safeTruncateChars(sampleSuccessCmd || sampleFailedCmd || cmdLabel, 140)}\` 通过验证。`;
  const guidance = safeTruncateChars(`${symptomLine}\n${fixLine}`, MAX_FULL_GUIDANCE_CHARS);

  return {
    workspaceHash: wsHash,
    targetKind: 'memory_private',
    title,
    rationale,
    dedupeKey: computeProposalDedupeKey(wsHash, 'memory_private', title),
    evidence: {
      count: rows.length,
      sessions,
      commands,
      fingerprint
    },
    draftPayload: {
      category: 'cmd_pattern',
      title,
      guidance,
      pathGlobs: [],
      errorSignatures: fingerprint ? [fingerprint] : [],
      keywords
    },
    estimatedTokenTax: 0
  };
}

/**
 * 执行一次确定性双环挖掘（D6 注入效果回采 -> R1 黄金命令对 -> R2 门禁校准）
 */
export function runDeterministicMining({
  dataDir,
  workspaceHash = '',
  workspaceRoot = '',
  appDataDir,
  settings = null,
  readTranscriptEntries = null,
  now = Date.now(),
  skipIfLocked = true
} = {}) {
  const emptyResult = {
    ok: true,
    skipped: false,
    reason: '',
    d6: { processedInjects: 0, edited: 0, noEdit: 0, deferred: 0 },
    r1: {
      groupsEvaluated: 0,
      belowThresholdGroups: 0,
      maxGroupOccurrences: 0,
      proposalsCreated: 0,
      deduplicated: 0,
      blacklisted: 0,
      consumedSignals: 0
    },
    r2: { proposalsCreated: 0, deduplicated: 0, consumedSignals: 0, pendingCalibrationSignals: 0 }
  };

  if (miningRunning) {
    return { ...emptyResult, skipped: true, reason: 'already_running' };
  }

  miningRunning = true;
  try {
    const nowMs = normalizeNowMs(now);
    const resolvedDataDir = resolvePluginDataDir(dataDir);
    const shouldYieldForLock = () =>
      skipIfLocked !== false &&
      checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs });

    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock' };
    }

    if (!existsSync(getEvolutionDbPath(resolvedDataDir))) {
      return emptyResult;
    }

    let wsFilter = String(workspaceHash || '').trim();
    if (!wsFilter && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
      try {
        wsFilter = computeWorkspaceHash(workspaceRoot, { requireExists: false });
      } catch {
        wsFilter = '';
      }
    }

    const effectiveSettings = settings || loadSettings({ dataDir: resolvedDataDir });
    const inboxSoftCap = Number(effectiveSettings?.modules?.quotaGuard?.evolution?.inboxSoftCap) || 100;

    // 1) D6 注入效果回采（先于 R2 执行，单轮最多 50 条）
    let d6Res;
    const dbD6 = openEvolutionDb({ dataDir: resolvedDataDir });
    try {
      d6Res = runD6InjectOutcomeCollection(dbD6, {
        workspaceHash: wsFilter,
        appDataDir,
        readTranscriptEntries,
        nowMs
      });
    } finally {
      dbD6.close();
    }

    // 2) 读取 R1、R2 候选数据（只读快照，随后释放连接再独立调用 createInboxProposal）
    let cmdPairRows = [];
    let injectOutcomeRows = [];
    let escapeRows = [];

    const dbRead = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    try {
      if (dbRead) {
        dbRead.exec('BEGIN');
        const pending = dbRead.prepare(`SELECT * FROM friction_signals WHERE signal_type = ? AND processed = 0
          ${wsFilter ? 'AND workspace_hash = ?' : ''} AND NOT ${verificationSql()} ORDER BY ts ASC, id ASC`);
        const rows = type => wsFilter ? pending.all(type, wsFilter) : pending.all(type);
        cmdPairRows = rows('cmd_fail_then_fix');
        injectOutcomeRows = rows('inject_outcome');
        escapeRows = rows('escape_hatch');
      }
    } finally {
      try { dbRead?.close(); } catch { /* noop */ }
    }

    // 3) R1 黄金命令对聚合与黑名单过滤
    const r1Stats = {
      groupsEvaluated: 0,
      belowThresholdGroups: 0,
      maxGroupOccurrences: 0,
      proposalsCreated: 0,
      deduplicated: 0,
      blacklisted: 0,
      consumedSignals: 0
    };
    const blacklistedIds = [];
    const r1Groups = new Map();

    for (const row of cmdPairRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const inspectText = [
        row.target,
        payload.errorSummary,
        payload.normalizedError,
        payload.failedCommand,
        payload.successCommand
      ].filter(Boolean).join('\n');

      if (R1_BLACKLIST_RE.test(inspectText)) {
        blacklistedIds.push(row.id);
        r1Stats.blacklisted += 1;
        continue;
      }

      const ws = String(row.workspace_hash || '').trim();
      const fp = String(row.fingerprint || '').trim();
      const groupKey = `${ws}\u0000${fp || String(row.target || '')}`;
      let grp = r1Groups.get(groupKey);
      if (!grp) {
        grp = { wsHash: ws, fingerprint: fp, rows: [], sessions: new Set() };
        r1Groups.set(groupKey, grp);
      }
      grp.rows.push(row);
      const convId = String(row.conversation_id || '').trim();
      if (convId) grp.sessions.add(convId);
    }

    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
    }

    if (blacklistedIds.length > 0) {
      markSignalIdsProcessed(resolvedDataDir, blacklistedIds);
    }

    const r1ConsumedIds = [];
    for (const grp of r1Groups.values()) {
      r1Stats.groupsEvaluated += 1;
      if (grp.rows.length < R1_MIN_OCCURRENCES || grp.sessions.size < R1_MIN_UNIQUE_SESSIONS) {
        r1Stats.belowThresholdGroups += 1;
        if (grp.rows.length > r1Stats.maxGroupOccurrences) {
          r1Stats.maxGroupOccurrences = grp.rows.length;
        }
        continue;
      }
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
      }
      const proposal = buildCommandPairProposal({
        wsHash: grp.wsHash,
        fingerprint: grp.fingerprint,
        rows: grp.rows
      });
      const createRes = createInboxProposal(proposal, {
        dataDir: resolvedDataDir,
        inboxSoftCap,
        skipIfLocked: false,
        now: nowMs
      });
      if (!createRes.rejected && !createRes.skipped && createRes.id) {
        if (createRes.deduplicated) r1Stats.deduplicated += 1;
        else r1Stats.proposalsCreated += 1;
        for (const r of grp.rows) {
          r1ConsumedIds.push(r.id);
        }
      }
    }
    if (r1ConsumedIds.length > 0) {
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
      }
      r1Stats.consumedSignals = markSignalIdsProcessed(resolvedDataDir, r1ConsumedIds);
    }

    // 4) R2 门禁校准（仅生成提案，绝不自动改配置）
    const r2Stats = { proposalsCreated: 0, deduplicated: 0, consumedSignals: 0, pendingCalibrationSignals: 0 };
    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
    }
    const r2ConsumedIds = [];
    const uiNoEditByWs = new Map();
    const scultaNoEditByWs = new Map();
    const isScultaChannel = (ch) => ch === 'sculta_3d' || ch === 'sculta3d';

    for (const row of injectOutcomeRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const channel = String(payload.channel || row.target || '').trim();
      const outcome = String(payload.outcome || row.fingerprint || '').trim();
      if (channel === 'ui_craft' && outcome === 'no_edit') {
        const ws = String(row.workspace_hash || '').trim();
        if (!uiNoEditByWs.has(ws)) uiNoEditByWs.set(ws, []);
        uiNoEditByWs.get(ws).push(row);
      } else if (isScultaChannel(channel) && outcome === 'no_edit') {
        const ws = String(row.workspace_hash || '').trim();
        if (!scultaNoEditByWs.has(ws)) scultaNoEditByWs.set(ws, []);
        scultaNoEditByWs.get(ws).push(row);
      } else {
        // 已发生编辑或其他非观测通道的 outcome 标记已消费，避免无限堆积
        r2ConsumedIds.push(row.id);
      }
    }

    const currentUiAuto = effectiveSettings?.modules?.quotaGuard?.uiCraft?.autoInjectEnabled ?? true;
    const currentScultaAuto = effectiveSettings?.modules?.quotaGuard?.sculta3d?.autoInjectEnabled ?? true;
    const calibrationChannelSpecs = [
      {
        rowsByWs: uiNoEditByWs,
        channel: 'ui_craft',
        title: '建议关闭本机 UI Craft 自动注入',
        buildRationale: (count) =>
          `UI Craft 注入后累计 ${count} 次未触发实际编辑（no_edit >= ${R2_MIN_SIGNALS}），可能存在非前端开发误唤醒，建议关闭本机 UI Craft 的自动注入，仍可手动使用。`,
        buildDraftPayload: (count) => ({
          settingPath: 'uiCraft.autoInjectEnabled',
          currentValue: Boolean(currentUiAuto),
          suggestedValue: false,
          reason: `UI Craft 注入后连续/累计 ${count} 次无编辑，建议收紧 UI Craft 触发信号或为当前项目切换轻量模式`
        })
      },
      {
        rowsByWs: scultaNoEditByWs,
        channel: 'sculta_3d',
        title: '建议关闭本机 Sculta 3D 自动注入',
        buildRationale: (count) =>
          `Sculta 3D 注入后 30 分钟窗口内累计 ${count} 次未发生编辑（no_edit >= ${R2_MIN_SIGNALS}），建议关闭本机 Sculta 3D 的自动注入，仍可手动使用。`,
        buildDraftPayload: (count) => ({
          settingPath: 'sculta3d.autoInjectEnabled',
          currentValue: Boolean(currentScultaAuto),
          suggestedValue: false,
          suggestionType: 'narrow_trigger_or_add_exclusions',
          reason: `Sculta 3D 注入后 30 分钟窗口内累计 ${count} 次无编辑（no_edit >= ${R2_MIN_SIGNALS}），建议关闭本机自动注入`
        })
      }
    ];

    for (const spec of calibrationChannelSpecs) {
      for (const [ws, rows] of spec.rowsByWs.entries()) {
        if (rows.length < R2_MIN_SIGNALS) {
          r2Stats.pendingCalibrationSignals += rows.length;
          continue;
        }
        if (shouldYieldForLock()) {
          return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
        }
        const sessions = [...new Set(rows.map((r) => String(r.conversation_id || '').trim()).filter(Boolean))];
        const createRes = createInboxProposal(
          {
            workspaceHash: ws,
            targetKind: 'tiangong_calibration',
            title: spec.title,
            rationale: safeTruncateChars(spec.buildRationale(rows.length), MAX_PROPOSAL_RATIONALE_CHARS),
            dedupeKey: computeProposalDedupeKey(ws, 'tiangong_calibration', spec.title),
            evidence: {
              count: rows.length,
              sessions,
              channel: spec.channel
            },
            draftPayload: spec.buildDraftPayload(rows.length),
            estimatedTokenTax: 0
          },
          { dataDir: resolvedDataDir, inboxSoftCap, skipIfLocked: false, now: nowMs }
        );
        if (!createRes.rejected && !createRes.skipped && createRes.id) {
          if (createRes.deduplicated) r2Stats.deduplicated += 1;
          else r2Stats.proposalsCreated += 1;
          for (const r of rows) r2ConsumedIds.push(r.id);
        }
      }
    }

    const skipReviewByWs = new Map();
    for (const row of escapeRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const tagText = `${row.target}|${row.fingerprint}|${payload.tag || ''}|${payload.rule || ''}|${payload.reason || ''}`;
      if (!SKIP_REVIEW_RE.test(tagText)) continue;
      const ws = String(row.workspace_hash || '').trim();
      if (!skipReviewByWs.has(ws)) skipReviewByWs.set(ws, []);
      skipReviewByWs.get(ws).push(row);
    }

    const currentMinFiles = Number(effectiveSettings?.modules?.quotaGuard?.dailyReview?.minSubstantiveFiles) || 3;
    const sevenDaysAgo = nowMs - SEVEN_DAYS_MS;

    for (const [ws, rows] of skipReviewByWs.entries()) {
      if (rows.length < R2_MIN_SIGNALS) {
        r2Stats.pendingCalibrationSignals += rows.length;
        continue;
      }
      let recentDefectCount = 0;
      const dbDefect = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
      try {
        if (dbDefect) {
          const rowCnt = dbDefect.prepare(`SELECT COUNT(*) AS c FROM friction_signals
            WHERE signal_type = 'review_defect' AND (? = '' OR workspace_hash = ?) AND ts >= ? AND NOT ${verificationSql()}`)
            .get(ws, ws, sevenDaysAgo);
          recentDefectCount = Number(rowCnt?.c || 0);
        }
      } finally {
        try { dbDefect?.close(); } catch { /* noop */ }
      }

      if (recentDefectCount > 0) continue;
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
      }

      const sessions = [...new Set(rows.map((r) => String(r.conversation_id || '').trim()).filter(Boolean))];
      const title = '建议调整日常审查阈值';
      const createRes = createInboxProposal(
        {
          workspaceHash: ws,
          targetKind: 'tiangong_calibration',
          title,
          rationale: safeTruncateChars(
            `累计 ${rows.length} 次通过 #skip-review 跳过审查且近 7 天内零 review_defect 信号，当前审查阈值可能偏高，建议调高日常审查阈值。`,
            MAX_PROPOSAL_RATIONALE_CHARS
          ),
          dedupeKey: computeProposalDedupeKey(ws, 'tiangong_calibration', title),
          evidence: {
            count: rows.length,
            sessions,
            tag: '#skip-review',
            recentReviewDefects: 0
          },
          draftPayload: {
            settingPath: 'dailyReview.minSubstantiveFiles',
            currentValue: currentMinFiles,
            suggestedValue: Math.min(50, currentMinFiles + 2),
            reason: `累计 ${rows.length} 次 #skip-review 且近 7 天零 review_defect，建议调高日常审查阈值（dailyReview.minSubstantiveFiles）`
          },
          estimatedTokenTax: 0
        },
        { dataDir: resolvedDataDir, inboxSoftCap, skipIfLocked: false, now: nowMs }
      );
      if (!createRes.rejected && !createRes.skipped && createRes.id) {
        if (createRes.deduplicated) r2Stats.deduplicated += 1;
        else r2Stats.proposalsCreated += 1;
        for (const r of rows) r2ConsumedIds.push(r.id);
      }
    }

    if (r2ConsumedIds.length > 0) {
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
      }
      r2Stats.consumedSignals = markSignalIdsProcessed(resolvedDataDir, r2ConsumedIds);
    }

    return {
      ok: true,
      skipped: false,
      reason: '',
      d6: d6Res,
      r1: r1Stats,
      r2: r2Stats
    };
  } catch (err) {
    return {
      ...emptyResult,
      ok: false,
      reason: String(err?.message || 'mining_error')
    };
  } finally {
    miningRunning = false;
  }
}

/**
 * 格式化确定性挖掘执行结果摘要（供 Sidecar 主路径与 fallback RPC 共用，避免前端静默无解释）
 */
export function formatDeterministicMiningSummary({ mining = null, anchorAudit = null, summary = null } = {}) {
  if (mining?.ok === false) {
    return `演进挖掘失败（${String(mining.reason || '内部异常').trim() || '内部异常'}）`;
  }
  if (mining?.skipped) {
    if (mining.reason === 'exclusive_lock') {
      return '演进挖掘已跳过（CLI 持有独占锁）';
    }
    if (mining.reason === 'already_running') {
      return '演进挖掘已在运行中，请稍后再试';
    }
    return `演进挖掘已跳过（${mining.reason || '未就绪'}）`;
  }

  const r1 = mining?.r1 || {};
  const r2 = mining?.r2 || {};
  const d6 = mining?.d6 || {};

  const createdCount =
    Number(r1.proposalsCreated || 0) +
    Number(r2.proposalsCreated || 0);
  const deduplicatedCount =
    Number(r1.deduplicated || 0) +
    Number(r2.deduplicated || 0);

  const audits = Array.isArray(anchorAudit) ? anchorAudit : [];
  let anchorStaled = 0;
  let anchorProposals = 0;
  const seenAnchorProposalIds = new Set();
  for (const a of audits) {
    if (!a || typeof a !== 'object') continue;
    anchorStaled += Number(a.staled || 0);
    if (a.proposalId && !seenAnchorProposalIds.has(a.proposalId)) {
      seenAnchorProposalIds.add(a.proposalId);
      anchorProposals += 1;
    }
  }

  const evolvePending = Number(summary?.signalsBreakdown?.evolvePending || 0);

  if (createdCount > 0 || deduplicatedCount > 0 || anchorStaled > 0 || anchorProposals > 0) {
    const hits = [];
    if (createdCount > 0) hits.push(`新增提案 ${createdCount} 条`);
    if (deduplicatedCount > 0) hits.push(`去重累加 ${deduplicatedCount} 条`);
    if (anchorStaled > 0) hits.push(`发现失效代码锚点 ${anchorStaled} 条`);
    else if (anchorProposals > 0) hits.push(`锚点清理提案 ${anchorProposals} 条`);
    const tail = evolvePending > 0
      ? `；另有 ${evolvePending} 条原始摩擦线索可在会话执行 /evolve 提炼`
      : '';
    return `确定性挖掘完成：${hits.join('，')}${tail}`;
  }

  const reasons = [];
  const belowThreshold = Number(r1.belowThresholdGroups || 0);
  if (belowThreshold > 0) {
    const maxOcc = Number(r1.maxGroupOccurrences || 0);
    const maxHint = maxOcc > 0 ? `，最高 ${maxOcc} 次` : '';
    reasons.push(`${belowThreshold} 组命令修复未达 >=${R1_MIN_OCCURRENCES} 次且跨 >=${R1_MIN_UNIQUE_SESSIONS} 会话门槛${maxHint}`);
  }
  const deferredInjects = Number(d6.deferred || 0);
  if (deferredInjects > 0) {
    reasons.push(`${deferredInjects} 条注入观测未满 30 分钟窗口`);
  }
  const pendingCal = Number(r2.pendingCalibrationSignals || 0);
  if (pendingCal > 0) {
    reasons.push(`${pendingCal} 条校准信号未达 >=${R2_MIN_SIGNALS} 次门槛`);
  }
  if (evolvePending > 0) {
    reasons.push(`另有 ${evolvePending} 条原始摩擦线索需在会话运行 /evolve 语义提炼`);
  }

  if (reasons.length > 0) {
    return `确定性挖掘完成：暂无新增提案（${reasons.join('；')}）`;
  }
  return '确定性挖掘完成：暂无新增提案（当前无满足门槛的高摩擦候选）';
}

// =============================================================================
// 3. D5 代码锚点防腐
// =============================================================================

function readPackageJsonDeps(absRoot) {
  const check = resolveSafeWorkspaceTarget(absRoot, 'package.json', { requireFileExists: true });
  if (!check.ok) return null;
  try {
    const st = statSync(check.absTarget);
    if (!st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
    const raw = readFileSyncWithRetry(check.absTarget);
    if (raw === null) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) return null;
    const depSet = new Set();
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies']) {
      if (isPlainObject(parsed[sec])) {
        for (const name of Object.keys(parsed[sec])) {
          depSet.add(name);
        }
      }
    }
    return depSet;
  } catch {
    return null;
  }
}

/**
 * 评估单条记忆代码锚点是否失效（供防腐审计与 /evolve 扫描共用）
 */
export function evaluateSingleMemoryAnchors(mem, absRoot, pkgDepsCache) {
  const anchors = Array.isArray(mem.codeAnchors) ? mem.codeAnchors : [];
  if (anchors.length === 0) {
    return { stale: false, updatedAnchors: null, reasons: [] };
  }

  let anchorsHealed = false;
  const nextAnchors = [];
  const brokenReasons = [];

  for (const anchor of anchors) {
    if (!isPlainObject(anchor)) {
      brokenReasons.push('invalid_anchor');
      continue;
    }

    if (unsafeMemoryPath(anchor.pkg) || unsafeMemoryPath(anchor.file)) {
      brokenReasons.push('invalid_anchor');
      continue;
    }
    if (typeof anchor.pkg === 'string' && anchor.pkg.trim()) {
      const pkgName = anchor.pkg.trim();
      if (pkgDepsCache.value === undefined) {
        pkgDepsCache.value = readPackageJsonDeps(absRoot);
      }
      const depSet = pkgDepsCache.value;
      if (!depSet || !depSet.has(pkgName)) {
        brokenReasons.push(`missing_pkg:${pkgName}`);
      } else {
        nextAnchors.push({ ...anchor, pkg: pkgName });
      }
      continue;
    }

    if (typeof anchor.file === 'string' && anchor.file.trim()) {
      const relFile = anchor.file.trim();
      const targetCheck = resolveSafeWorkspaceTarget(absRoot, relFile, { requireFileExists: true });
      if (!targetCheck.ok) {
        brokenReasons.push(`missing_file:${relFile}`);
        continue;
      }

      let rawText;
      try {
        const st = statSync(targetCheck.absTarget);
        if (st.size > MAX_JSON_FILE_BYTES * 2) {
          brokenReasons.push(`oversize_file:${relFile}`);
          continue;
        }
        rawText = readFileSyncWithRetry(targetCheck.absTarget);
      } catch {
        rawText = null;
      }
      if (rawText === null) {
        brokenReasons.push(`unreadable_file:${relFile}`);
        continue;
      }

      const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
      const targetLine = Number.isInteger(Number(anchor.line)) && Number(anchor.line) >= 1
        ? Math.trunc(Number(anchor.line))
        : 1;
      const prefix = String(anchor.snippet ?? '').trim().slice(0, ANCHOR_MATCH_PREFIX_CHARS);

      if (!prefix) {
        if (targetLine <= lines.length) {
          nextAnchors.push({ ...anchor, file: relFile, line: targetLine });
        } else {
          brokenReasons.push(`line_out_of_range:${relFile}:${targetLine}`);
        }
        continue;
      }

      const minLine = Math.max(1, targetLine - 3);
      const maxLine = Math.min(lines.length, targetLine + 3);
      let matchedLine = -1;

      if (targetLine >= minLine && targetLine <= maxLine) {
        const trimmedTarget = String(lines[targetLine - 1] || '').trim();
        if (trimmedTarget.startsWith(prefix) || trimmedTarget.includes(prefix)) {
          matchedLine = targetLine;
        }
      }

      if (matchedLine === -1) {
        for (let delta = 1; delta <= 3; delta += 1) {
          for (const candidate of [targetLine + delta, targetLine - delta]) {
            if (candidate < minLine || candidate > maxLine) continue;
            const trimmed = String(lines[candidate - 1] || '').trim();
            if (trimmed.startsWith(prefix) || trimmed.includes(prefix)) {
              matchedLine = candidate;
              break;
            }
          }
          if (matchedLine !== -1) break;
        }
      }

      if (matchedLine === -1) {
        brokenReasons.push(`snippet_mismatch:${relFile}:${targetLine}`);
        continue;
      }

      if (matchedLine !== targetLine) {
        anchorsHealed = true;
      }
      nextAnchors.push({
        ...anchor,
        file: relFile,
        line: matchedLine
      });
      continue;
    }

    brokenReasons.push('unknown_anchor_shape');
  }

  return {
    stale: brokenReasons.length > 0,
    updatedAnchors: anchorsHealed && brokenReasons.length === 0 ? nextAnchors : null,
    reasons: brokenReasons
  };
}

function readGitHeadMtimeMs(absRoot) {
  try {
    const headPath = join(absRoot, '.git', 'HEAD');
    if (existsSync(headPath)) {
      const st = statSync(headPath);
      return Number(st.mtimeMs || 0);
    }
    const dotGit = join(absRoot, '.git');
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const content = readFileSyncWithRetry(dotGit) || '';
      const m = /^\s*gitdir\s*:\s*(.+)$/im.exec(content.replace(/^\uFEFF/, ''));
      if (m && m[1]) {
        const gitHead = join(resolve(absRoot, m[1].trim()), 'HEAD');
        if (existsSync(gitHead)) {
          return Number(statSync(gitHead).mtimeMs || 0);
        }
      }
    }
  } catch {
    // 无 .git 时返回 null
  }
  return null;
}

/**
 * 审计代码锚点。行号漂移记录可撤销修订，失效或恢复记入证据账本，由每日健康调整处理。
 */
export function auditMemoryAnchors({
  dataDir,
  workspaceRoot,
  workspaceHash = '',
  now = Date.now(),
  force = false,
  onlyIfGitHeadChanged = false,
  throttleMs = DEFAULT_ANCHOR_THROTTLE_MS,
  settings = null,
  skipIfLocked = true
} = {}) {
  const empty = {
    ok: true,
    skipped: false,
    reason: '',
    workspaceHash: '',
    checked: 0,
    updatedLines: 0,
    staled: 0,
    staledIds: [],
    proposalId: null
  };

  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ...empty, ok: false, reason: 'missing_workspace_root' };
    }
    const nowMs = normalizeNowMs(now);
    const resolvedDataDir = resolvePluginDataDir(dataDir);

    let absRoot;
    let wsHash = String(workspaceHash || '').trim();
    try {
      absRoot = resolve(workspaceRoot.trim());
      if (!statSync(absRoot).isDirectory()) {
        return { ...empty, ok: false, reason: 'invalid_workspace_root' };
      }
      if (!wsHash) {
        wsHash = computeWorkspaceHash(absRoot, { requireExists: true });
      }
    } catch (err) {
      return { ...empty, ok: false, reason: err?.message || 'invalid_workspace_root' };
    }

    const throttleKey = `${resolve(resolvedDataDir)}|${wsHash}`;
    const prevThrottle = anchorAuditThrottleMap.get(throttleKey);
    const safeThrottleMs = Number.isFinite(Number(throttleMs)) && Number(throttleMs) >= 0
      ? Number(throttleMs)
      : DEFAULT_ANCHOR_THROTTLE_MS;
    const currentHeadMtime = readGitHeadMtimeMs(absRoot);

    if (!force && prevThrottle) {
      if (Math.abs(nowMs - prevThrottle.lastAuditAt) < safeThrottleMs) {
        return { ...empty, skipped: true, reason: 'throttled', workspaceHash: wsHash };
      }
      if (
        onlyIfGitHeadChanged &&
        currentHeadMtime !== null &&
        prevThrottle.gitHeadMtimeMs !== null &&
        currentHeadMtime === prevThrottle.gitHeadMtimeMs
      ) {
        return { ...empty, skipped: true, reason: 'git_head_unchanged', workspaceHash: wsHash };
      }
    }

    const shouldYieldForLock = () =>
      skipIfLocked !== false &&
      checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs });

    if (shouldYieldForLock()) {
      return { ...empty, skipped: true, reason: 'exclusive_lock', workspaceHash: wsHash };
    }

    if (!existsSync(getEvolutionDbPath(resolvedDataDir))) {
      anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });
      return { ...empty, workspaceHash: wsHash };
    }

    const check = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    try {
      if (check?.prepare(`SELECT 1 WHERE ? IN (${VERIFICATION_HASHES_SQL})`).get(wsHash)) {
        return { ...empty, skipped: true, reason: 'verification_workspace', workspaceHash: wsHash };
      }
    } finally { check?.close(); }
    const activeMemories = listProjectMemories({
      dataDir: resolvedDataDir,
      workspaceHash: wsHash,
      status: 'active'
    }).filter((m) => Array.isArray(m.codeAnchors) && m.codeAnchors.length > 0);

    if (activeMemories.length === 0) {
      anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });
      return { ...empty, workspaceHash: wsHash };
    }

    const pkgDepsCache = { value: undefined };
    // 文件读取在事务外，入库前按归属、状态和完整锚点复核，防止覆盖刚刚发生的修改。
    const checked = activeMemories.map((mem) => ({
      mem, result: evaluateSingleMemoryAnchors(mem, absRoot, pkgDepsCache)
    }));
    if (shouldYieldForLock()) return { ...empty, skipped: true, reason: 'exclusive_lock', workspaceHash: wsHash };
    let updatedLines = 0;
    const staledIds = [];
    const db = openEvolutionDb({ dataDir: resolvedDataDir });
    try {
      runBusyRetry(() => {
        updatedLines = 0;
        staledIds.length = 0;
        db.exec('BEGIN IMMEDIATE;');
        try {
          const previous = db.prepare(`
            SELECT event_type, ts, detail_json FROM memory_events
            WHERE memory_id=? AND event_type IN ('anchor_verified','anchor_broken')
              AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.anchorKey')='code' END
            ORDER BY ts DESC, id DESC LIMIT 1`);
          const current = db.prepare(`
            SELECT code_anchors_json, updated_ms FROM project_memories
            WHERE id=? AND status='active' AND workspace_hash=? AND source_type <> 'external'
              AND workspace_hash NOT IN (${VERIFICATION_HASHES_SQL})`);
          const shift = db.prepare('UPDATE project_memories SET code_anchors_json=? WHERE id=?');
          for (const { mem, result } of checked) {
            const row = current.get(mem.id, wsHash);
            if (!row || JSON.stringify(JSON.parse(row.code_anchors_json)) !== JSON.stringify(mem.codeAnchors)) continue;
            if (result.updatedAnchors) {
              const before = readMemorySnapshotInTx(db, mem.id);
              shift.run(JSON.stringify(result.updatedAnchors), mem.id);
              insertMemoryRevisionInTx(db, {
                memoryId: mem.id, action: 'anchor_adjust', actor: 'auto', now: nowMs, before,
                after: readMemorySnapshotInTx(db, mem.id), reason: '代码片段未变，按当前位置校正锚点行号'
              });
              updatedLines++;
            }
            if (result.stale) staledIds.push(mem.id);
            const eventType = result.stale ? 'anchor_broken' : 'anchor_verified';
            // 只保存失效类型，不把文件内容或配置值复制到账本。
            const reasons = [...new Set(result.reasons.map(r => r.split(':', 1)[0]))].sort();
            const last = previous.get(mem.id);
            if (!result.updatedAnchors && last?.ts >= row.updated_ms && last.event_type === eventType &&
                JSON.stringify(safeParseJsonObject(last.detail_json).reasons) === JSON.stringify(reasons)) continue;
            insertMemoryEventInTx(db, {
              memoryId: mem.id, workspaceHash: wsHash, eventType,
              detail: { anchorKey: 'code', source: 'auto', reasons }
            }, { now: nowMs });
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* 保留原异常 */ }
          throw err;
        }
      });
    } finally { db.close(); }

    anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });

    return {
      ok: true,
      skipped: false,
      reason: '',
      workspaceHash: wsHash,
      checked: activeMemories.length,
      updatedLines,
      staled: staledIds.length,
      staledIds,
      proposalId: null
    };
  } catch (err) {
    return {
      ...empty,
      ok: false,
      reason: String(err?.message || 'anchor_audit_error')
    };
  }
}

// =============================================================================
// 4. D4 四类幂等落盘动作（供面板 RPC 与审批流程统一调用）
// =============================================================================

// 送达策略和锚点变化不应改写正文更新时间。筛选时只查编号，不读取修订快照。
export function recentlyChangedMemoryIds(dataDir, sinceMs) {
  const ids = new Set();
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return ids;
    for (const row of db.prepare(`
      SELECT DISTINCT memory_id FROM memory_revisions WHERE ts >= ? OR rolled_back_ms >= ?
      UNION SELECT memory_id FROM memory_events WHERE ts >= ?
        AND (event_type='used' OR (event_type='delivered' AND channel='memory_get'))
        AND NOT (${EVOLVE_MEMORY_EVENT_SQL} OR ${verificationSql()})
    `).iterate(sinceMs, sinceMs, sinceMs)) ids.add(row.memory_id);
  } catch { /* 不可读时仍按正文时间和原命中时间筛选 */ }
  finally { db?.close(); }
  return ids;
}

/** 审阅时沿用扫描阶段的宿主目录。含变量替换字符的目录在 PowerShell 或 POSIX shell 中按字面量传递。 */
export function formatEvolveAppDirArgument(appDataDir) {
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) return '';
  const path = resolve(appDataDir.trim()).replace(/\\/g, '/');
  if (unsafeMemoryPath(path) || /[\r\n\0]/.test(path)) throw new Error('会话目录无法安全用于审阅命令');
  if (!/["$`]/.test(path)) return ` --app-data-dir "${path}"`;
  const escaped = path.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''");
  return ` --app-data-dir '${escaped}'`;
}

function getProposalById(dataDir, proposalId) {
  const idNum = Math.trunc(Number(proposalId));
  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return null;
    const row = db.prepare('SELECT * FROM evolution_inbox WHERE id = ?').get(idNum);
    if (!row) return null;
    return {
      id: Number(row.id),
      createdMs: Number(row.created_ms || 0),
      workspaceHash: String(row.workspace_hash || ''),
      targetKind: String(row.target_kind || ''),
      title: String(row.title || ''),
      rationale: String(row.rationale || ''),
      evidence: safeParseJsonObject(row.evidence_json),
      draftPayload: safeParseJsonObject(row.draft_payload_json),
      dedupeKey: String(row.dedupe_key || ''),
      estimatedTokenTax: row.estimated_token_tax !== null && row.estimated_token_tax !== undefined
        ? Number(row.estimated_token_tax)
        : 0,
      status: String(row.status || 'pending'),
      decidedMs: row.decided_ms !== null && row.decided_ms !== undefined ? Number(row.decided_ms) : null
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function rejectUnsafeDocument(doc) {
  const check = redactCredentialsDeep(doc);
  if (check.count || check.failed) {
    return { ok: false, reason: 'secret_detected', error: '文件含疑似凭据或检查失败，已保留原件，请手工检查后重试' };
  }
  return null;
}

function unsafeRepositoryContent(value) {
  try {
    const visit = v => {
      if (typeof v === 'string') checkRepositoryText(v);
      else if (v && typeof v === 'object') {
        for (const [k, part] of Object.entries(v)) {
          checkRepositoryText(k);
          visit(part);
        }
      }
    };
    visit(value);
    return null;
  } catch {
    return { ok: false, reason: 'unsafe_content', error: '共享内容含个人路径、凭据或不安全文本，请先清理。' };
  }
}

function matchesSharedEntry(raw, expected) {
  return Boolean(raw && expected?.contentHash && sharedEntryHash(raw) === expected.contentHash);
}

function writeSharedMemoryMirror({ workspaceRoot, entry, remove = false, approval, expected, patch }) {
  if (!remove) {
    const unsafe = unsafeRepositoryContent(entry);
    if (unsafe) return unsafe;
  }
  ensureRepoTiangongMigrated(workspaceRoot);
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, REPO_REL.memory, {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `共享记忆路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      let doc = { version: 1, entries: [] };
      let existedBefore = false;
      let prevBuf = null;
      if (existsSync(targetPath)) {
        const rawBuf = readFileSyncWithRetry(targetPath, { encoding: null });
        if (!rawBuf || rawBuf.length === 0) {
          return { ok: false, reason: 'invalid_json', error: '.tiangong/memory.json 为空或损坏，拒绝写入' };
        }
        if (hasBomPrefix(rawBuf)) {
          return { ok: false, reason: 'bom_rejected', error: '.tiangong/memory.json 包含 UTF-8 BOM，拒绝写入' };
        }
        const text = decodeUtf8Text(rawBuf);
        if (text === null) return { ok: false, reason: 'invalid_encoding', error: '.tiangong/memory.json 不是有效的 UTF-8，请另存为 UTF-8 无 BOM 后重试' };
        let parsed;
        try {
          parsed = parseLosslessJson(text);
        } catch {
          return { ok: false, reason: 'invalid_json', error: '.tiangong/memory.json 语法损坏或无法无损回写，已保留原件' };
        }
        if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
          return { ok: false, reason: 'invalid_schema', error: '.tiangong/memory.json Schema 非法（需 version:1 与 entries 数组），拒绝写入' };
        }
        const refused = rejectUnsafeDocument(parsed);
        if (refused) return refused;
        existedBefore = true;
        prevBuf = Buffer.from(rawBuf);
        if (!parsed.entries.every(isPlainObject)) {
          return { ok: false, reason: 'invalid_schema', error: '.tiangong/memory.json 含无法识别的条目，已保留原件' };
        }
        doc = { ...parsed, entries: [...parsed.entries] };
      }

      const normTitle = sharedMemoryTitle(entry.title);
      const matchTitle = sharedMemoryTitle(entry.matchTitle || normTitle);
      const idx = doc.entries.findIndex(e => sharedMemoryTitle(e.title) === matchTitle);
      if (doc.entries.some((e, i) => i !== idx && sharedMemoryTitle(e.title) === normTitle)) {
        return { ok: false, reason: 'duplicate_title', error: '共享文件含与同步标题等价的记录，请先核对原件。' };
      }
      // 审批新增从不表示授权覆盖。修改已有共享条目须走带原记忆编号的修订路径。
      if (idx >= 0 && approval) {
        return { ok: false, reason: 'duplicate_title', error: '共享文件已有同名记忆，已保留原件。请在记忆台核对后编辑原条目。' };
      }
      if (!approval && (!matchesSharedEntry(doc.entries[idx], expected) ||
          doc.entries.some((e, i) => i !== idx && sharedMemoryTitle(e.title) === matchTitle))) {
        return { ok: false, reason: 'source_changed', error: '共享记忆已手改、改名、删除或存在同名条目，请先同步仓库再核对。' };
      }
      if (remove) {
        doc.entries.splice(idx, 1);
      } else if (idx >= 0) {
        // 只改操作明确指定的字段，不能用库中较旧的投影重构整条共享经验。
        const changed = { ...doc.entries[idx] };
        for (const k of ['why', 'howToApply', 'description', 'memoryType', 'hosts']) {
          if (patch[k] !== undefined) changed[k] = entry[k];
        }
        if (patch.title !== undefined) changed.title = normTitle;
        if (patch.body !== undefined) changed.guidance = entry.guidance;
        if (entry.replaceTriggers) {
          for (const k of ['triggers', 'pathGlobs', 'keywords', 'errorSignatures']) changed[k] = entry[k];
        }
        doc.entries[idx] = changed;
      } else {
        const { matchTitle: _ignored, replaceTriggers: _ignored2, ...cleanEntry } = entry;
        doc.entries.push(cleanEntry);
      }

      const refused = rejectUnsafeDocument(doc);
      if (refused) return refused;
      const bytes = Buffer.from(JSON.stringify(doc, null, 2) + '\n');
      if (approval) {
        const result = approveFiles(approval, write => write(workspaceRoot, targetPath, prevBuf, bytes));
        return { ...result, filePath: targetPath };
      }
      publishChecked(workspaceRoot, targetPath, prevBuf, bytes);
      return { ok: true, filePath: targetPath, contentHash: remove ? '' : sharedEntryHash(doc.entries[idx]),
        snapshot: { workspaceRoot, existedBefore, prevBuf, bytes } };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入共享记忆镜像失败') };
  }
}

function rollbackSharedMemoryMirror(targetPath, snapshot) {
  if (!targetPath || !snapshot) return;
  try {
    withFileLockSync(`${targetPath}.lock`, () => {
      publishChecked(snapshot.workspaceRoot, targetPath, snapshot.bytes, snapshot.prevBuf);
    });
  } catch {
    // Fail-Open：回滚失败不抛未捕获异常
  }
}

function writeHygieneCustomRule({ workspaceRoot, rule, approval }) {
  const unsafe = unsafeRepositoryContent(rule);
  if (unsafe) return unsafe;
  ensureRepoTiangongMigrated(workspaceRoot);
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, REPO_REL.hygiene, {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `卫生配置路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      let doc = { customRules: [] };
      let original = null;
      if (existsSync(targetPath)) {
        const rawBuf = readFileSyncWithRetry(targetPath, { encoding: null });
        original = rawBuf;
        if (!rawBuf || rawBuf.length === 0) {
          return { ok: false, reason: 'invalid_json', error: '.tiangong/hygiene.json 为空或损坏，拒绝写入' };
        }
        if (hasBomPrefix(rawBuf)) {
          return { ok: false, reason: 'bom_rejected', error: '.tiangong/hygiene.json 包含 UTF-8 BOM，拒绝写入' };
        }
        const text = decodeUtf8Text(rawBuf);
        if (text === null) return { ok: false, reason: 'invalid_encoding', error: '.tiangong/hygiene.json 不是有效的 UTF-8，请另存为 UTF-8 无 BOM 后重试' };
        let parsed;
        try {
          parsed = parseLosslessJson(text);
        } catch {
          return { ok: false, reason: 'invalid_json', error: '.tiangong/hygiene.json 语法损坏或无法无损回写，已保留原件' };
        }
        if (!isPlainObject(parsed)) {
          return { ok: false, reason: 'invalid_json', error: '.tiangong/hygiene.json 根节点必须为对象，拒绝写入' };
        }
        if (parsed.customRules !== undefined && !Array.isArray(parsed.customRules)) {
          return { ok: false, reason: 'invalid_schema', error: '.tiangong/hygiene.json 的 customRules 必须为数组，拒绝写入' };
        }
        const refused = rejectUnsafeDocument(parsed);
        if (refused) return refused;
        doc = {
          ...parsed,
          customRules: Array.isArray(parsed.customRules) ? [...parsed.customRules] : []
        };
      }

      const nextRule = {
        pattern: rule.pattern,
        message: rule.message,
        ...(rule.files.length > 0 ? { files: rule.files } : {}),
        severity: rule.severity
      };
      const existingIdx = doc.customRules.findIndex((r) => isPlainObject(r) && r.pattern === rule.pattern);
      if (existingIdx >= 0) {
        if (approval.proposal.evidence.source === 'evolve_report') {
          return { ok: false, reason: 'duplicate_rule', error: '已有相同匹配规则，已保留原有配置及文件范围。' };
        }
        const { files: _previousScope, ...previous } = doc.customRules[existingIdx];
        doc.customRules[existingIdx] = { ...previous, ...nextRule };
      } else {
        doc.customRules.push(nextRule);
      }

      const refused = rejectUnsafeDocument(doc);
      if (refused) return refused;
      const saved = approveFiles(approval, write => write(workspaceRoot, targetPath, original, JSON.stringify(doc, null, 2) + '\n'));
      return { ...saved, filePath: targetPath };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入 .tiangong/hygiene.json 失败') };
  }
}

function normalizeChecklistBulletText(rawLine) {
  return String(rawLine || '')
    .trim()
    .replace(/^[-*]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function writeChecklistItem({ workspaceRoot, heading, item, approval }) {
  const unsafe = unsafeRepositoryContent([heading, item]);
  if (unsafe) return unsafe;
  ensureRepoTiangongMigrated(workspaceRoot);
  const checklistTarget = resolveReviewChecklistPath(workspaceRoot, { forWrite: true });
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, checklistTarget.rel || REPO_REL.reviewChecklist, {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `自检清单路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  const cleanHeading = heading.trim().replace(/^#{1,6}\s+/, '').trim();
  const cleanBody = item.trim().replace(/^-\s+/, '').trim();
  const bulletLine = `- ${cleanBody}`;
  const normBody = normalizeChecklistBulletText(cleanBody);

  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      const before = readFileSyncWithRetry(targetPath, { encoding: null });
      const existingRaw = before ?? Buffer.alloc(0);
      const decoded = decodeTextFile(existingRaw);
      if (!decoded.ok) {
        return { ok: false, reason: 'invalid_encoding', error: `审查清单使用${describeEncoding(decoded)}，请另存为 UTF-8 或手工添加条目` };
      }
      const refused = rejectUnsafeDocument([decoded.text, cleanHeading, cleanBody]);
      if (refused) return refused;
      const ranges = splitLinesWithByteRanges(existingRaw, decoded);
      const lines = ranges.map((r) => r.text);

      for (const line of lines) {
        if (/^\s*[-*]\s+/.test(line) && normalizeChecklistBulletText(line) === normBody) {
          return { ...approveFiles(approval, () => {}), filePath: targetPath, deduplicated: true };
        }
      }

      const headingLower = cleanHeading.toLowerCase();
      let matchedHeadingIdx = -1;
      for (let i = 0; i < lines.length; i += 1) {
        const hm = /^#{1,6}\s+(.+)$/.exec(lines[i].trim());
        if (hm && hm[1].trim().toLowerCase() === headingLower) {
          matchedHeadingIdx = i;
          break;
        }
      }

      const eol = textEol(decoded.text);
      let offset = existingRaw.length;
      let insert;
      if (matchedHeadingIdx >= 0) {
        let nextSectionIdx = lines.length;
        for (let i = matchedHeadingIdx + 1; i < lines.length; i += 1) {
          if (/^#{1,6}\s+/.test(lines[i].trim())) {
            nextSectionIdx = i;
            break;
          }
        }
        let insertAt = nextSectionIdx;
        while (insertAt > matchedHeadingIdx + 1 && lines[insertAt - 1].trim() === '') {
          insertAt -= 1;
        }
        offset = ranges[insertAt]?.start ?? existingRaw.length;
        const prev = ranges[insertAt - 1];
        const prefix = prev.end === prev.contentEnd ? eol : '';
        const suffix = lines[insertAt]?.trim() ? eol : '';
        insert = `${prefix}${insertAt === matchedHeadingIdx + 1 ? eol : ''}${bulletLine}${eol}${suffix}`;
      } else {
        const prefix = !decoded.text.trim() ? `# 项目代码审查自检清单${eol}${eol}`
          : decoded.text.endsWith(eol + eol) ? '' : decoded.text.endsWith(eol) ? eol : eol + eol;
        insert = `${prefix}## ${cleanHeading}${eol}${eol}${bulletLine}${eol}`;
      }
      const bytes = encodeText(insert.replace(/\r\n?|\n/g, eol), decoded.encoding);
      if (!bytes) {
        return { ok: false, reason: 'invalid_encoding', error: `新增条目含 ${describeEncoding(decoded)} 无法表示的字符，未修改清单，请另存为 UTF-8 后重试` };
      }
      const after = Buffer.concat([existingRaw.subarray(0, offset), bytes, existingRaw.subarray(offset)]);
      const result = approveFiles(approval, write => write(workspaceRoot, targetPath, before, after));
      return { ...result, filePath: targetPath, deduplicated: false };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入审查清单失败') };
  }
}

/**
 * 把提案草案里的即时记忆扩展字段转成 upsertProjectMemory 入参（类型缺省按 category 推断，未知按 lesson）
 */
function buildMemoryExtrasForUpsert(vd, nowMs = Date.now()) {
  const memoryType = vd.memoryType || (MEMORY_TYPES.includes(String(vd.category || '')) ? String(vd.category) : 'lesson');
  const reviewDueMs = computeMemoryReviewDueMs(memoryType, nowMs);
  return {
    memoryType,
    ...(reviewDueMs ? { reviewDueMs } : {}),
    ...(vd.description ? { description: vd.description } : {}),
    ...(vd.why ? { why: vd.why } : {}),
    ...(vd.howToApply ? { howToApply: vd.howToApply } : {}),
    ...(Array.isArray(vd.hosts) && vd.hosts.length > 0 ? { hosts: vd.hosts } : {}),
    ...(Array.isArray(vd.triggers) && vd.triggers.length > 0 ? { triggers: vd.triggers, tier: 'T2' } : {})
  };
}

/**
 * 仓库共享经验条目（.tiangong/memory.json）里的扩展字段
 */
function buildSharedEntryExtras(extras) {
  return {
    memoryType: extras.memoryType,
    ...(extras.description ? { description: extras.description } : {}),
    ...(extras.why ? { why: extras.why } : {}),
    ...(extras.howToApply ? { howToApply: extras.howToApply } : {}),
    ...(extras.hosts ? { hosts: extras.hosts } : {}),
    ...(extras.triggers ? { triggers: extras.triggers } : {})
  };
}

/**
 * 直接修订或删除一条天工记忆（审批落地与面板编辑共用）：仓库共享经验先改写仓库 .tiangong/memory.json（失败回滚），
 * 再写库、记忆文件与修订历史，最后重建受影响的送达索引。外部记忆只读
 * 返回 { ok, memoryId, memoryScope, action, revisionId, filePath?, rebuiltWorkspaces } 或 { ok: false, reason, error }
 */
export function applyMemoryChangeDirect({
  dataDir,
  memoryId,
  approvalId = 0,
  expectedVersion,
  action = 'update',
  patch = {},
  reason = '',
  actor = 'panel',
  workspaceRoot = '',
  stackTags = null,
  now = Date.now()
} = {}) {
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const mem = listProjectMemories({ dataDir: resolvedDataDir, ids: [memoryId] })[0] || null;
  if (!mem) {
    return { ok: false, reason: 'memory_not_found', error: `记忆 #${memoryId} 已不存在` };
  }
  if (mem.sourceType === 'external') {
    return { ok: false, reason: 'read_only_memory', error: '外部导入的记忆只读，需先转为天工记忆' };
  }
  let normalizedWsRoot = '';
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    try {
      normalizedWsRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
    } catch {
      normalizedWsRoot = '';
    }
  }

  let fileRes = null;
  if (mem.scope === 'project_shared') {
    const meta = readWorkspaceMeta(mem.workspaceHash, { dataDir: resolvedDataDir });
    const repoRoot = normalizedWsRoot || (meta?.workspaceRoot || '');
    if (!repoRoot) {
      return { ok: false, reason: 'missing_workspace_root', error: '修订仓库共享经验需要有效的 workspaceRoot' };
    }
    const version = sharedEditVersion(mem);
    if (!version) {
      return { ok: false, reason: 'source_changed', error: '尚未核实共享原件，请先同步仓库，再打开记忆详情。' };
    }
    if (!expectedVersion) {
      return { ok: false, reason: 'source_changed', error: approvalId
        ? '旧提案缺少共享原件版本，已保留原件。请核对现有内容后重新提出修订或删除。'
        : '当前面板未提供共享原件版本，请刷新面板后重新核对。' };
    }
    if (computeWorkspaceHash(repoRoot, { requireExists: false }) !== mem.workspaceHash || expectedVersion !== version) {
      return { ok: false, reason: 'source_changed', error: '共享记忆的项目或版本已经变化，请刷新后核对原件。' };
    }
    if (patch.title !== undefined) patch = { ...patch, title: sharedMemoryTitle(patch.title) };
    const p = patch || {};
    // 与库内修订同一语义：只替换列出的类别，保留精确指纹与原有取值
    const triggers = Array.isArray(p.triggers)
      ? mergeTriggerUpdate(mem.triggers, p.triggers, Array.isArray(p.triggerKinds) ? p.triggerKinds : null)
          .map((t) => ({ kind: t.kind, value: t.value }))
      : null;
    const entry = {
      matchTitle: mem.title,
      category: mem.category,
      title: p.title || mem.title,
      guidance: p.body || mem.guidance,
      memoryType: p.memoryType || mem.memoryType,
      ...(p.description !== undefined ? { description: p.description } : (mem.description ? { description: mem.description } : {})),
      ...(p.why !== undefined ? { why: p.why } : (mem.why ? { why: mem.why } : {})),
      ...(p.howToApply !== undefined ? { howToApply: p.howToApply } : (mem.howToApply ? { howToApply: mem.howToApply } : {})),
      ...(p.hosts !== undefined ? { hosts: p.hosts } : (mem.hosts.length > 0 ? { hosts: mem.hosts } : {})),
      ...(triggers ? {
        replaceTriggers: true,
        triggers,
        pathGlobs: triggers.filter((t) => t.kind === 'path').map((t) => t.value),
        keywords: triggers.filter((t) => t.kind === 'keyword').map((t) => t.value),
        errorSignatures: triggers.filter((t) => t.kind === 'fingerprint').map((t) => t.value)
      } : {})
    };
    fileRes = writeSharedMemoryMirror({ workspaceRoot: repoRoot, entry, expected: mem, patch: p, remove: action === 'forget' });
    if (!fileRes.ok) {
      return { ok: false, reason: fileRes.reason, error: fileRes.error };
    }
  }

  const ctx = { dataDir: resolvedDataDir, now: nowMs };
  if (fileRes?.snapshot) {
    ctx.sharedVersion = sharedEditVersion(mem);
    if (action !== 'forget') patch = { ...patch, contentHash: fileRes.contentHash };
  }
  const res = action === 'forget'
    ? applyMemoryForget(mem.id, { reason, actor, source: actor, approvalId }, ctx)
    : applyMemoryPatch(mem.id, patch, { reason, actor, source: actor, approvalId }, ctx);
  if (!res.ok) {
    if (fileRes?.ok && fileRes.snapshot) rollbackSharedMemoryMirror(fileRes.filePath, fileRes.snapshot);
    return { ok: false, reason: 'memory_update_failed', error: res.message || '记忆修订失败' };
  }
  const rebuilt = rebuildAffectedWorkspaceIndexes({
    dataDir: resolvedDataDir,
    workspaceHash: mem.workspaceHash,
    workspaceRoot: normalizedWsRoot || '',
    stackTags,
    includeAllIndexed: mem.scope === 'global' || mem.scope === 'stack',
    now: nowMs
  });
  return {
    ok: true,
    memoryId: mem.id,
    memoryScope: mem.scope,
    action,
    revisionId: res.revisionId || null,
    ...(fileRes?.filePath ? { filePath: fileRes.filePath } : {}),
    rebuiltWorkspaces: rebuilt
  };
}

function applyMemoryUpdateProposal({ proposal, draft, workspaceRoot, normalizedWsRoot, resolvedDataDir, stackTags, nowMs }) {
  const validation = validateProposalInput({ ...proposal, targetKind: 'memory_update', draftPayload: draft });
  if (!validation.ok) {
    return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
  }
  const vd = validation.value.draftPayload;
  if (vd.operation) {
    const res = applyReviewOperation({
      dataDir: resolvedDataDir, proposalId: proposal.id, workspaceRoot: workspaceRoot || normalizedWsRoot || '',
      now: nowMs, validatedDraft: vd, checkReviewGrantInTx, checkReviewExpansionInTx, checkReviewDuplicateInTx
    });
    if (!res.ok) return { ...res, error: res.error || res.message || '复审内容已变化，请重新核对差异' };
    return { ...res, decision: 'approved', targetKind: 'memory_update', proposalId: proposal.id };
  }
  const res = applyMemoryChangeDirect({
    dataDir: resolvedDataDir,
    memoryId: vd.memoryId,
    approvalId: proposal.id,
    expectedVersion: proposal.evidence?.sharedVersion,
    action: vd.action === 'forget' ? 'forget' : 'update',
    patch: vd.patch || {},
    reason: vd.reason,
    actor: 'approval',
    workspaceRoot: normalizedWsRoot || workspaceRoot || '',
    stackTags,
    now: nowMs
  });
  if (!res.ok) return { ok: false, skipped: false, reason: res.reason, error: res.error };
  return {
    ok: true,
    skipped: false,
    proposalId: proposal.id,
    decision: 'approved',
    targetKind: 'memory_update',
    memoryId: res.memoryId,
    memoryScope: res.memoryScope,
    action: res.action,
    revisionId: res.revisionId,
    ...(res.filePath ? { filePath: res.filePath } : {}),
    rebuiltWorkspaces: res.rebuiltWorkspaces
  };
}

function sharedApprovalData(proposal, vd, workspaceHash, approvedMs) {
  const extras = buildMemoryExtrasForUpsert(vd, approvedMs);
  const entry = {
    category: vd.category, title: vd.title, guidance: vd.guidance, ...buildSharedEntryExtras(extras),
    pathGlobs: vd.pathGlobs, errorSignatures: vd.errorSignatures, keywords: vd.keywords, codeAnchors: vd.codeAnchors || []
  };
  return {
    entry,
    memory: {
      ...entry, ...extras, workspaceHash, scope: 'project_shared', sourceType: 'native',
      contentHash: sharedEntryHash(entry),
      sourceEvidence: { ...proposal.evidence, proposalId: proposal.id, sourceFile: REPO_REL.memory },
      governance: 'approved', status: 'active'
    }
  };
}

export function recoverInboxFileApprovals({ dataDir, proposalId, workspaceRoot, now = Date.now() } = {}) {
  const dir = resolvePluginDataDir(dataDir);
  const recovery = recoverFileDecisions({
    dataDir: dir, proposalId, workspaceRoot, now,
    getProposal: id => getProposalById(dir, id),
    buildMemory(proposal, hash, approvedMs) {
      const validation = validateProposalInput({ ...proposal, targetKind: 'memory_shared' });
      return validation.ok ? sharedApprovalData(proposal, validation.value.draftPayload, hash, approvedMs).memory : null;
    }
  });
  for (const hash of recovery.recoveredWorkspaceHashes || []) {
    rebuildAffectedWorkspaceIndexes({ dataDir: dir, workspaceHash: hash, now });
  }
  return recovery;
}

/** 幂等执行演进收件箱提案审批动作（D4：四类落盘 + 驳回） */
export function applyInboxProposalDecision({
  dataDir,
  appDataDir,
  pluginRoot,
  approvalHash,
  confirmProject = false,
  immediate = false,
  settings,
  proposalId,
  decision,
  targetMode = '',
  targetKind = '',
  stackTag = '',
  workspaceRoot = '',
  stackTags = null,
  now = Date.now(),
  skipIfLocked = true
} = {}) {
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);

  if (skipIfLocked !== false && checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs })) {
    return { ok: false, skipped: true, reason: 'exclusive_lock' };
  }

  const cleanDecision = String(decision ?? '').trim();
  if (cleanDecision !== 'approved' && cleanDecision !== 'rejected') {
    return { ok: false, skipped: false, reason: 'invalid_decision', error: `不支持的决策类型：${cleanDecision}` };
  }

  if (!Number.isSafeInteger(Number(proposalId)) || Number(proposalId) <= 0) {
    return { ok: false, reason: 'proposal_not_found', error: '提案编号无效' };
  }
  const recovered = recoverInboxFileApprovals({ dataDir: resolvedDataDir, proposalId: Number(proposalId), workspaceRoot, now: nowMs });
  if (!recovered.ok) return recovered;
  const proposal = getProposalById(resolvedDataDir, proposalId);
  if (!proposal) {
    return { ok: false, skipped: false, reason: 'proposal_not_found', error: `未找到提案 #${proposalId}` };
  }

  if (proposal.status !== 'pending') {
    // 旧入口的同意重发只确认已经完成，不能再次写入共享文件或改变落地类型。
    if (proposal.targetKind !== 'stale_cleanup' && proposal.status === cleanDecision &&
        !targetMode && (!targetKind || targetKind === proposal.targetKind)) {
      return { ok: true, skipped: true, reason: 'already_decided', decision: cleanDecision,
        proposalId: proposal.id, targetKind: proposal.targetKind };
    }
    return { ok: false, skipped: false, reason: 'proposal_changed', error: '提案已处理，请刷新收件箱。' };
  }

  if (cleanDecision === 'rejected') {
    const decRes = decideInboxProposal(proposal.id, 'rejected', {
      dataDir: resolvedDataDir,
      skipIfLocked: false,
      now: nowMs
    });
    if (!decRes || decRes.updated === 0) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 rejected 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'rejected',
      targetKind: proposal.targetKind
    };
  }

  // decision === 'approved'
  let effectiveKind = proposal.targetKind;
  const cleanTargetKind = String(targetKind ?? '').trim();
  const cleanMode = String(targetMode ?? '').trim().toLowerCase();
  if (cleanTargetKind) {
    if (!VALID_INBOX_TARGET_SET.has(cleanTargetKind)) {
      return {
        ok: false,
        skipped: false,
        reason: 'invalid_target_override',
        error: `无效的落地范围覆盖：${cleanTargetKind}`
      };
    }
    if (cleanTargetKind !== proposal.targetKind) {
      if (!MEMORY_TARGET_KIND_SET.has(proposal.targetKind) || !MEMORY_TARGET_KIND_SET.has(cleanTargetKind)) {
        return {
          ok: false,
          skipped: false,
          reason: 'invalid_target_override',
          error: `提案类型 ${proposal.targetKind} 不支持切换为 ${cleanTargetKind}`
        };
      }
      effectiveKind = cleanTargetKind;
    }
  } else if (cleanMode === 'shared' && proposal.targetKind === 'memory_private') {
    effectiveKind = 'memory_shared';
  } else if (cleanMode === 'private' && proposal.targetKind === 'memory_shared') {
    effectiveKind = 'memory_private';
  }

  let normalizedWsRoot = '';
  let normalizedWsHash = '';
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    try {
      normalizedWsRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
      normalizedWsHash = computeWorkspaceHash(normalizedWsRoot, { requireExists: false });
    } catch {
      normalizedWsRoot = '';
      normalizedWsHash = '';
    }
  }
  const derivedWsHash = proposal.workspaceHash || normalizedWsHash || '';

  const rawDraft = proposal.draftPayload || {};
  const cleanStackTagOverride = typeof stackTag === 'string' ? stackTag.trim() : '';
  const fromReport = proposal.evidence?.source === 'evolve_report';
  const engineering = proposal.evidence?.source === 'engineering_experience';
  if (engineering) {
    // 采样与审批之间可能已返修、过期或关闭学习。只重读原物理工作区，不允许覆盖落地范围。
    try {
      if (workspaceRoot) {
        normalizedWsRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: false });
        normalizedWsHash = computeWorkspaceHash(normalizedWsRoot, { collapseWorktree: false });
      }
      if (!proposal.workspaceHash || effectiveKind !== 'memory_private' || cleanStackTagOverride ||
          (workspaceRoot && normalizedWsHash !== proposal.workspaceHash)) {
        return { ok: false, reason: 'scope_mismatch', error: '工程经验仅能保存为原工作区的私有记忆。' };
      }
      const live = engineeringDrafts(resolvedDataDir, nowMs, new Set(), proposal.workspaceHash);
      if (!live.some(p => p.dedupeKey === proposal.dedupeKey && p.title === proposal.title &&
          p.evidence.sampleDigest === proposal.evidence.sampleDigest && JSON.stringify(p.draftPayload) === JSON.stringify(rawDraft))) throw Error();
    } catch {
      return { ok: false, reason: 'insufficient_evidence', error: '当前工程样本不能复核原提案，请等待下次采集。' };
    }
  }
  if (fromReport && (effectiveKind !== proposal.targetKind || cleanStackTagOverride ||
      (proposal.workspaceHash && workspaceRoot && normalizedWsHash !== proposal.workspaceHash))) {
    return { ok: false, reason: 'scope_mismatch', error: '提炼报告绑定了原项目和写入范围，请按原提案审批。' };
  }
  const draft = cleanStackTagOverride
    ? { ...rawDraft, stackTag: cleanStackTagOverride }
    : rawDraft;

  // 具名复审在各自的审批写事务内核对。其余入口也要防止丢失来源后退回普通手工路径。
  const reviewInTx = effectiveKind === 'tier_change' || effectiveKind === 'rule_patch' ||
    (fromReport && proposal.evidence.sourceKind === 'review' && effectiveKind === 'memory_update' && draft.operation);
  if (!reviewInTx) {
    const grant = checkProposalEvidence({ dataDir: resolvedDataDir, proposalId: proposal.id, now: nowMs });
    if (!grant.ok) return grant;
  }

  if (effectiveKind === 'tier_change' || effectiveKind === 'rule_patch') {
    const context = {
      dataDir: resolvedDataDir, proposalId: proposal.id, approvalHash, now: nowMs, skipIfLocked,
      checkReviewPromotionInTx
    };
    const result = effectiveKind === 'tier_change'
      ? approveTierChange(context, isMemoryHealthFileCurrent)
      : approveRulePatch({
          // 与预览使用同一实际目录。规则服务另核对项目哈希，不能折叠 worktree 或改写目录大小写。
          ...context, appDataDir, pluginRoot, settings, workspaceRoot,
          confirmProject: confirmProject === true, immediate: immediate === true
        });
    if (!result.ok) return { ...result, error: result.error || result.message || '请重新核对提案及其生效条件' };
    const indexPending = effectiveKind === 'tier_change' ? !flushMemoryHealthIndexes(context) : result.indexPending;
    return { ...result, decision: 'approved', proposalId: proposal.id, targetKind: effectiveKind, indexPending: Boolean(indexPending) };
  }

  if (
    effectiveKind === 'memory_private' ||
    effectiveKind === 'memory_stack' ||
    effectiveKind === 'memory_global'
  ) {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: effectiveKind,
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    const vd = validation.value.draftPayload;
    const scope = effectiveKind === 'memory_stack'
      ? 'stack'
      : (effectiveKind === 'memory_global' ? 'global' : 'project_private');
    // 显式指定有效 workspaceRoot 时，project_private 与 memory_shared 保持一致，优先绑定归一化后的目标工作区哈希，避免跨项目覆盖造成哈希/元信息错位
    const memWsHash = scope === 'project_private'
      ? (normalizedWsHash || derivedWsHash)
      : '';
    if (scope === 'project_private' && !memWsHash) {
      return {
        ok: false,
        skipped: false,
        reason: 'missing_workspace_hash',
        error: '写入项目私有记忆需要有效的 workspaceHash 或 workspaceRoot'
      };
    }

    const upsertRes = materializeMemoryFile(null, {
      proposalId: proposal.id,
      createOnly: fromReport || engineering, supersedes: vd.supersedes,
      workspaceRoot: scope === 'project_private' && normalizedWsHash === memWsHash ? normalizedWsRoot : '',
      upsert: {
        workspaceHash: memWsHash,
        scope,
        stackTag: scope === 'stack' ? (vd.stackTag || '') : '',
        sourceType: 'native',
        category: vd.category,
        ...buildMemoryExtrasForUpsert(vd, nowMs),
        title: vd.title,
        guidance: vd.guidance,
        pathGlobs: vd.pathGlobs,
        errorSignatures: vd.errorSignatures,
        keywords: vd.keywords,
        codeAnchors: vd.codeAnchors || [],
        sourceEvidence: { ...proposal.evidence, proposalId: proposal.id },
        governance: 'approved',
        status: 'active'
      }
    }, { dataDir: resolvedDataDir, skipIfLocked: false, now: nowMs });
    if (!upsertRes || !upsertRes.id) {
      return { ok: false, skipped: false, reason: 'upsert_failed', error: upsertRes?.message || '写入项目记忆失败' };
    }

    if (scope === 'project_private' && memWsHash && normalizedWsRoot && normalizedWsHash === memWsHash) {
      recordWorkspaceMeta(memWsHash, { workspaceRoot: normalizedWsRoot, dataDir: resolvedDataDir, now: nowMs });
    }
    const superseded = upsertRes.superseded;

    const rebuildWsHash = scope === 'project_private'
      ? memWsHash
      : (normalizedWsHash || derivedWsHash);
    const rebuildWsRoot = normalizedWsRoot && rebuildWsHash === normalizedWsHash ? normalizedWsRoot : '';
    const rebuilt = rebuildAffectedWorkspaceIndexes({
      dataDir: resolvedDataDir,
      workspaceHash: rebuildWsHash,
      workspaceRoot: rebuildWsRoot,
      stackTags: rebuildWsHash === (normalizedWsHash || derivedWsHash) ? stackTags : null,
      includeAllIndexed: scope === 'global' || scope === 'stack',
      now: nowMs
    });

    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: effectiveKind,
      memoryId: upsertRes.id,
      superseded,
      rebuiltWorkspaces: rebuilt
    };
  }

  if (effectiveKind === 'memory_update') {
    return applyMemoryUpdateProposal({
      proposal,
      draft,
      workspaceRoot,
      normalizedWsRoot,
      resolvedDataDir,
      stackTags,
      nowMs
    });
  }

  const approval = { proposal, dataDir: resolvedDataDir, now: nowMs, targetKind: effectiveKind, workspaceHash: derivedWsHash };
  if (normalizedWsHash && ['memory_shared', 'hygiene_rule', 'checklist_item'].includes(effectiveKind)) {
    // 供重启恢复定位本机项目。授权记录本身仅保存哈希，不接收文件路径。
    if (!recordWorkspaceMeta(normalizedWsHash, { workspaceRoot, dataDir: resolvedDataDir, now: nowMs })) {
      return { ok: false, reason: 'workspace_unavailable', error: '无法登记项目恢复位置，未写入仓库文件' };
    }
  }
  if (effectiveKind === 'memory_shared') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'memory_shared',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入仓库共享记忆需要有效的 workspaceRoot' };
    }

    let wsHashForShared = derivedWsHash;
    let normalizedSharedRoot = normalizedWsRoot;
    try {
      normalizedSharedRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
      wsHashForShared = computeWorkspaceHash(normalizedSharedRoot, { requireExists: false });
    } catch (err) {
      return { ok: false, skipped: false, reason: 'invalid_workspace_root', error: err?.message || '无效的 workspaceRoot' };
    }

    const { memory, entry } = sharedApprovalData(proposal, validation.value.draftPayload, wsHashForShared, nowMs);
    const fileRes = writeSharedMemoryMirror({ workspaceRoot, entry, approval: { ...approval, memory } });
    if (!fileRes.ok) return { ...fileRes, skipped: false };

    const rebuilt = rebuildAffectedWorkspaceIndexes({
      dataDir: resolvedDataDir,
      workspaceHash: wsHashForShared,
      workspaceRoot: normalizedSharedRoot || workspaceRoot,
      stackTags,
      now: nowMs
    });

    if (normalizedSharedRoot) {
      recordWorkspaceMeta(wsHashForShared, { workspaceRoot: normalizedSharedRoot, dataDir: resolvedDataDir, now: nowMs });
    }

    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'memory_shared',
      filePath: fileRes.filePath,
      memoryId: fileRes.memoryId,
      rebuiltWorkspaces: rebuilt
    };
  }

  if (effectiveKind === 'hygiene_rule') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'hygiene_rule',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入卫生规则需要有效的 workspaceRoot' };
    }
    const fileRes = writeHygieneCustomRule({ workspaceRoot, rule: validation.value.draftPayload, approval });
    if (!fileRes.ok) {
      return { ok: false, skipped: false, reason: fileRes.reason, error: fileRes.error };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'hygiene_rule',
      filePath: fileRes.filePath
    };
  }

  if (effectiveKind === 'checklist_item') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'checklist_item',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入自检清单需要有效的 workspaceRoot' };
    }
    const fileRes = writeChecklistItem({
      workspaceRoot, approval,
      heading: validation.value.draftPayload.heading,
      item: validation.value.draftPayload.item
    });
    if (!fileRes.ok) {
      return { ok: false, skipped: false, reason: fileRes.reason, error: fileRes.error };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'checklist_item',
      filePath: fileRes.filePath,
      deduplicated: Boolean(fileRes.deduplicated)
    };
  }

  if (effectiveKind === 'skill_draft') {
    // 技能草案批准后进天工技能库（§7.6）；生成到各宿主由调用方按缓存时机触发（见 skill-library.syncSkillLibrary）
    const rawContent = typeof draft.content === 'string' ? draft.content : '';
    if (!rawContent.trim() || Buffer.byteLength(rawContent, 'utf8') > MAX_SKILL_DRAFT_BYTES) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: 'skill_draft 内容为空或超出 64KB 上限' };
    }
    if (unsafeMemoryPath(draft.name)) {
      return { ok: false, skipped: false, reason: 'secret_detected', error: '技能名含疑似凭据，已取消安装' };
    }
    const sanitizedName = draftSkillName(draft.name);
    if (!sanitizedName) {
      return { ok: false, skipped: false, reason: 'invalid_skill_name', error: 'skill_draft 名称非法' };
    }
    const installed = installSkillFromDraft({
      name: sanitizedName,
      content: rawContent,
      description: String(proposal.title || ''),
      origin: 'draft',
      proposalId: proposal.id,
      workspaceHash: derivedWsHash
    }, { dataDir: resolvedDataDir, now: nowMs, createOnly: fromReport, approve: publish => approveFiles(approval, publish) });
    if (!installed.ok) {
      return { ok: false, skipped: false, reason: installed.reason || 'write_failed', error: installed.error || installed.message || '写入技能库失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'skill_draft',
      skillName: sanitizedName,
      filePath: installed.filePath,
      replaced: Boolean(installed.replaced)
    };
  }

  if (effectiveKind === 'tiangong_calibration') {
    return approveSettingCalibration({ dataDir: resolvedDataDir, proposalId: proposal.id, now: nowMs, skipIfLocked });
  }

  if (effectiveKind === 'stale_cleanup') {
    if (proposal.evidence?.source !== 'memory_health' || !proposal.dedupeKey.startsWith('memory_health:') ||
        !['health_idle', 'health_archive'].includes(draft.reason) ||
        draft.action !== (draft.reason === 'health_idle' ? 'downgrade' : 'archive')) {
      return { ok: false, skipped: false, reason: 'proposal_changed', error: '旧清理提案缺少版本或闲置证据。请驳回，等待重新评估。' };
    }
    const res = applyMemoryHealthProposal(rawDraft, {
      dataDir: resolvedDataDir, now: nowMs, skipIfLocked, proposalId: proposal.id
    });
    if (!res.ok) return { ...res, error: '记忆状态或闲置依据已变化或缺失，暂未执行，请重新核验。' };
    return {
      ok: true, skipped: false, decision: 'approved', proposalId: proposal.id,
      targetKind: effectiveKind, memoryId: res.memoryId, revisionId: res.revisionId
    };
  }

  return { ok: false, skipped: false, reason: 'unsupported_target_kind', error: `未知提案类型：${effectiveKind}` };
}

// =============================================================================
// 6. 手动与自动提炼（经本机 ConversationService 创建强模型会话）
// =============================================================================

/**
 * 探测天工插件根目录（兼容打包 dist/ 运行态、源码 src/core/ 开发态与默认安装目录）
 */
export function resolvePluginRootForEvolve(env = process.env) {
  const envRoot = String(env?.PLUGIN_ROOT || env?.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return resolve(envRoot).replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['..', '../..']) {
      const cand = resolve(here, rel);
      if (existsSync(join(cand, 'plugin.json'))) {
        return cand.replace(/\\/g, '/');
      }
    }
  } catch {
    // 忽略路径探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

function checkQuotaBlockedForSemanticEvolve(settings, { quotaSamplesPath, dataDir, appDataDir, now }) {
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return { blocked: false, reason: '' };
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (quota?.byok?.active) return { blocked: false, reason: '' };
  const reasons = [];
  if (quota.fiveHour?.fresh && quota.fiveHour.fraction <= qg.quota.swarm5hSoftFreezePct / 100) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（<= 软冻结线 ${qg.quota.swarm5hSoftFreezePct}%）`);
  }
  if (quota.weekly?.fresh && quota.weekly.fraction <= qg.quota.weeklySoftFreezePct / 100) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（<= 软冻结线 ${qg.quota.weeklySoftFreezePct}%）`);
  }
  return {
    blocked: reasons.length > 0,
    reason: reasons.join('，')
  };
}

// 只投影固定协议错误，不把宿主返回的任意键名、消息或正文带进诊断包。
const CONVERSATION_ERRORS = {
  unauthenticated: '宿主未通过身份验证', permission_denied: '宿主拒绝访问', invalid_argument: '宿主不接受请求参数',
  failed_precondition: '宿主未满足创建条件', not_found: '宿主未找到请求的资源', unimplemented: '宿主不支持该接口',
  resource_exhausted: '宿主资源已耗尽', unavailable: '宿主服务不可用', internal: '宿主内部错误',
  host_error: '宿主返回错误', http_error: '宿主请求失败', timeout: '请求超时', connection_failed: '连接失败',
  empty_response: '响应为空', html_response: '返回了网页', non_json: '响应不是 JSON',
  agentapi_unconfirmed: '未取得 agentapi 返回的会话编号',
  agentapi_unavailable: '未找到可用的 Windows 版 Antigravity 会话工具',
  agentapi_model_unconfirmed: '无法确认当前可用模型中有 Gemini 4 Neon XHigh',
  agentapi_project_unconfirmed: '无法核实「天工演进」项目',
  missing_or_invalid_id: '未返回有效的会话编号'
};

async function callLocalConversationService(origin, csrfToken, method, body, {
  fetchImpl = globalThis.fetch,
  timeoutMs = SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(500, timeoutMs));
  try {
    const res = await fetchImpl(`${origin}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = (await res.text()).trim();
    let json = null;
    let issue = '';
    try {
      json = JSON.parse(text);
    } catch {
      issue = !text ? 'empty_response' : /^<(?:!doctype html|html)\b/i.test(text) ? 'html_response' : 'non_json';
    }
    const code = json?.error?.code ?? json?.code;
    const name = typeof code === 'string' ? code.toLowerCase() : '';
    const hostError = Boolean(json?.error || json?.errorMessage || json?.ok === false || json?.success === false ||
      (code && ![200, '200', '0', 'ok', 'success'].includes(name || code)));
    if (hostError) issue = Object.hasOwn(CONVERSATION_ERRORS, name) ? name : 'host_error';
    else if (!res.ok) issue = 'http_error';
    return { ok: res.ok && !issue, status: res.status, json, issue, rejected: hostError || !res.ok };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      rejected: false,
      issue: err?.name === 'AbortError' ? 'timeout' : 'connection_failed',
      json: null
    };
  } finally {
    clearTimeout(timer);
  }
}

// 不同宿主可返回会话本身或带 conversation 的响应。编号冲突或格式异常时不猜测。
function conversationIdOf(value, projectId) {
  if (projectId) {
    const sources = [value, value?.conversation, value?.metadata, value?.annotations, value?.conversation?.metadata];
    if (sources.some(source => [source?.projectId, source?.project_id].some(id => id != null && id !== projectId))) return '';
  }
  const ids = [value?.conversation?.id, value?.conversationId, value?.conversation_id, value?.id]
    .filter(id => id != null && id !== '').map(id => typeof id === 'string' ? id.trim() : '');
  return ids.length && ids.every(id => id === ids[0]) && validEvolutionConversationId(ids[0]) ? ids[0] : '';
}

function conversationTags(conv) {
  const groups = [conv?.metadata?.tags, conv?.annotations?.tags, conv?.tags].filter(Array.isArray);
  return groups.length ? new Set(groups.flat()) : null;
}

// 创建只发一次。仅在本轮随机标签被明确回传时认领，不能凭标题、时间或服务端声称已过滤认领旧会话。
async function findCreatedConversation(origin, token, { tags, projectId }, fetchImpl) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(500); // 仅在首查未命中时等待宿主更新索引
    const result = await callLocalConversationService(origin, token, 'ListConversations',
      { pageSize: 10, tags, includeArchived: false }, { fetchImpl, timeoutMs: SEMANTIC_EVOLVE_LIST_TIMEOUT_MS });
    if (!result.ok || !isPlainObject(result.json)) return '';
    const conversations = result.json.conversations ?? [];
    if (!Array.isArray(conversations)) return '';
    const matches = conversations.filter(conv => {
      const actual = conversationTags(conv);
      return actual && tags.every(tag => actual.has(tag));
    });
    if (matches.length) return matches.length === 1 ? conversationIdOf(matches[0], projectId) : '';
  }
  return '';
}

function rememberSemanticLaunch(key, record) {
  recentSemanticEvolveLaunches.set(key, record);
  if (recentSemanticEvolveLaunches.size > 64) {
    recentSemanticEvolveLaunches.delete(recentSemanticEvolveLaunches.keys().next().value);
  }
}

/**
 * 清理语义提炼内存防重状态（仅用于单元测试隔离）
 */
export function resetSemanticEvolveLaunchState() {
  semanticEvolveLaunchingWorkspaces.clear();
  recentSemanticEvolveLaunches.clear();
}

/**
 * 读取本进程内指定工作区最近一次拉起语义提炼的时间（未拉起过返回 0，供目标工作区轮转）
 */
export function getRecentSemanticEvolveLaunchMs(workspaceHash) {
  const rec = recentSemanticEvolveLaunches.get(String(workspaceHash || '').trim());
  // 未确认时仅阻止连点，不能让「全部观察工作区」下次点击转而启动其他项目。
  return rec?.unconfirmed ? 0 : Number(rec?.startedAt || 0);
}

/**
 * 通过本机 Antigravity ConversationService 拉起独立的强模型提炼、复审或定点改判会话
 * - 三重护栏：独占锁检查 + 同工作区运行态防并发 + 非 BYOK 低配额保护
 * - 会话归入「天工演进」专用工作区（§7.5）：首次自动创建 AG 项目并写工作区规则（提炼协议），
 *   本轮证据由 exportRound 预先导出到天工目录下的本轮目录，启动提示只保留本轮参数
 * - 准备失败时说明失败阶段。创建结果不明时只回查，不重发创建请求。
 */
export async function triggerSemanticEvolveSession({
  workspaceRoot = '',
  workspaceName = '',
  kind = 'semantic',
  decisionId = null,
  automatic = false,
  recheck = null,
  policy = null,
  sinceDays = 7,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  settings = null,
  env = process.env,
  lsAddress,
  csrfToken,
  fetchImpl = globalThis.fetch,
  runAgentApi,
  now = Date.now(),
  skipQuotaCheck = false,
  tiangongHome = '',
  exportRound = null
} = {}) {
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const effectiveSettings = settings || loadSettings({ dataDir: resolvedDataDir });

  if (
    effectiveSettings?.enabled === false ||
    effectiveSettings?.modules?.quotaGuard?.enabled === false ||
    effectiveSettings?.modules?.quotaGuard?.evolution?.enabled === false
  ) {
    return {
      ok: false,
      skipped: true,
      code: 'DISABLED',
      summary: '语义提炼已跳过（主动演进功能未启用）'
    };
  }

  if (!['semantic', 'global', 'review', 'reconsider'].includes(kind) ||
      (kind !== 'reconsider' && decisionId !== null) ||
      automatic && (kind === 'reconsider' || typeof recheck !== 'function' ||
        effectiveSettings?.modules?.quotaGuard?.evolution?.autoEvolveEnabled === false)) {
    return { ok: false, skipped: true, code: 'INVALID_REQUEST', summary: '提炼参数或自动触发条件不完整。' };
  }
  const decision = kind === 'reconsider' ? getEvolutionDecision({ dataDir: resolvedDataDir, decisionId }) : null;
  if (decision && !decision.decision?.canReconsider) {
    return { ok: false, skipped: true, code: 'RECONSIDER_UNAVAILABLE',
      summary: decision.error || '该主题已有改判回合，或原证据已变化。请刷新报告。' };
  }
  const rawRoot = kind === 'semantic' ? String(workspaceRoot || '').trim() : '';
  if (kind === 'semantic' && !rawRoot) {
    return {
      ok: false,
      skipped: false,
      code: 'NO_WORKSPACE',
      summary: '语义提炼失败（未探测到有效目标工作区，请先打开项目或在右上角选择工作区）'
    };
  }

  let absRoot = '';
  let wsHash = decision?.topic.workspaceHash || '';
  try {
    if (rawRoot) {
      absRoot = normalizeWorkspaceRoot(rawRoot, { collapseWorktree: true, requireExists: true });
      wsHash = computeWorkspaceHash(absRoot, { requireExists: false });
    }
  } catch {
    return {
      ok: false,
      skipped: false,
      code: 'INVALID_WORKSPACE',
      summary: '语义提炼失败（目标工作区目录不存在或无法访问）'
    };
  }

  const pluginRoot = resolvePluginRootForEvolve(env);
  const rulesPath = getEvolveRulesPath({ dataDir: resolvedDataDir, tiangongHome });
  const unsafeLaunch = { ok: false, skipped: true, code: 'SECRET_DETECTED', summary: '提炼参数含疑似凭据，已取消启动，请检查目录与名称' };
  if ([rawRoot, absRoot, workspaceName, resolvedDataDir, appDataDir, pluginRoot, rulesPath].some(unsafeMemoryPath)) return unsafeLaunch;
  const label = { global: '全局提炼', review: '记忆复审', reconsider: '定点改判 #' + decisionId }[kind];
  const wsLabel = label || String(workspaceName || '').trim() || basename(absRoot) || wsHash.slice(0, 8);
  const key = kind === 'semantic' ? wsHash : kind === 'reconsider' ? 'reconsider-' + decisionId : kind;
  const wsTag = 'ws:' + (kind === 'semantic' ? key.slice(0, 12) : key);

  if (semanticEvolveLaunchingWorkspaces.has(key)) {
    return {
      ok: false,
      skipped: true,
      code: 'ALREADY_LAUNCHING',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: `正在为「${wsLabel}」拉起语义提炼会话，请稍候。`
    };
  }

  const lockState = isExclusiveLockActive({ dataDir: resolvedDataDir, now: nowMs });
  if (lockState.active) {
    return {
      ok: false,
      skipped: true,
      code: 'EXCLUSIVE_LOCK',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: '演进数据库当前由 CLI 持有独占锁（可能正在导入提案），请稍后再试。'
    };
  }

  if (!skipQuotaCheck) {
    const quotaGate = checkQuotaBlockedForSemanticEvolve(effectiveSettings, {
      quotaSamplesPath,
      dataDir: resolvedDataDir,
      appDataDir,
      now: nowMs
    });
    if (quotaGate.blocked) {
      return {
        ok: false,
        skipped: true,
        code: 'LOW_QUOTA',
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: `当前处于低配额保护区（${quotaGate.reason}），已暂缓启动提炼会话。请在配额恢复后重试。`
      };
    }
  }

  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  const rawAddr = String(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const origin = rawAddr ? resolveSafeLsOrigin(rawAddr) : null;
  if (!token || !origin) {
    return {
      ok: false,
      skipped: false,
      code: 'LS_UNAVAILABLE',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      detailCode: !token ? 'missing_credentials' : 'invalid_address',
      summary: (!token ? '缺少本地会话凭据。' : '本地会话接口地址缺失或无效。') +
        '请重启 Antigravity 后重试，在普通会话输入 /evolve 可查看只读检查方法。'
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      skipped: false,
      code: 'FETCH_UNAVAILABLE',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: '当前运行环境不支持 HTTP 请求，请检查 Node.js 版本。'
    };
  }

  semanticEvolveLaunchingWorkspaces.add(key);
  const run = { dataDir: resolvedDataDir, now: nowMs, tiangongHome };
  let pendingRun = null;
  let failure = 'launch_failed';
  try {
    const recent = recentSemanticEvolveLaunches.get(key);
    if (recent?.unconfirmed && Math.abs(nowMs - recent.startedAt) < SEMANTIC_EVOLVE_COOLDOWN_MS) {
      return { ok: false, skipped: true, runId: recent.runId, code: 'RECENTLY_UNCONFIRMED',
        summary: '上一轮会话未确认，60 秒内不会重复创建。请先查看「天工演进」项目。' };
    }
    // 1) 通过本地 ListConversations 检测同工作区是否已有正在运行的语义提炼会话（含客户端 tags 二次核验）
    const listRes = await callLocalConversationService(
      origin,
      token,
      'ListConversations',
      {
        pageSize: 10,
        tags: [EVOLVE_CONVERSATION_TAG, wsTag],
        includeArchived: false
      },
      { fetchImpl, timeoutMs: SEMANTIC_EVOLVE_LIST_TIMEOUT_MS }
    );
    const hasMatchingTags = (conv) => {
      // 仅防重允许服务端按标签过滤后省略 tags。认领新会话必须有本轮标签。
      const all = conversationTags(conv);
      return !all || all.has(EVOLVE_CONVERSATION_TAG) && all.has(wsTag);
    };
    const listedConvs = listRes.ok && Array.isArray(listRes.json?.conversations)
      ? listRes.json.conversations
      : null;

    if (listedConvs) {
      const running = listedConvs.find(
        (c) =>
          String(c?.state?.runState || '').toUpperCase() === 'RUN_STATE_RUNNING' &&
          hasMatchingTags(c)
      );
      const runningId = conversationIdOf(running);
      if (runningId) {
        const shortId = runningId.slice(0, 8);
        return {
          ok: true,
          skipped: false,
          alreadyRunning: true,
          code: 'ALREADY_RUNNING',
          conversationId: runningId,
          workspaceRoot: absRoot,
          workspaceHash: wsHash,
          workspaceName: wsLabel,
          model: EVOLVE_MODEL,
          summary: `「${wsLabel}」已有语义提炼会话正在运行（${shortId}），完成后待审提案将自动同步到收件箱。`
        };
      }
    }

    // 无论 ListConversations 是否返回 200，只要 60s 冷却期内刚拉起过且未确认完成/取消，均防连点重拉（防刚创建尚未进入 RUN_STATE_RUNNING 的索引延迟窗）
    if (recent && Math.abs(nowMs - recent.startedAt) < SEMANTIC_EVOLVE_COOLDOWN_MS) {
      const matchedRecent = listedConvs && recent.conversationId
        ? listedConvs.find((c) => conversationIdOf(c) === recent.conversationId)
        : null;
      const recentRunState = String(matchedRecent?.state?.runState || '').toUpperCase();
      const confirmedEnded =
        Boolean(matchedRecent) &&
        ((recentRunState === 'RUN_STATE_IDLE' && Math.abs(nowMs - recent.startedAt) >= 15_000) ||
          recentRunState === 'RUN_STATE_CANCELLING');
      if (!confirmedEnded) {
        const shortId = String(recent.conversationId || '').slice(0, 8);
        return {
          ok: true,
          skipped: false,
          alreadyRunning: true,
          code: 'RECENTLY_LAUNCHED',
          conversationId: String(recent.conversationId || ''),
          workspaceRoot: absRoot,
          workspaceHash: wsHash,
          workspaceName: wsLabel,
          model: EVOLVE_MODEL,
          summary: `刚刚已为「${wsLabel}」拉起语义提炼会话（${shortId || '进行中'}），请稍候查看收件箱结果。`
        };
      }
    }

    // 2) 确保「天工演进」专用工作区（AG 项目 + 工作区规则里的提炼协议），提炼会话归入该项目
    const cliPath = `${pluginRoot}/dist/evolution-cli.mjs`;
    const project = await ensureEvolveProject({
      dataDir: resolvedDataDir,
      tiangongHome,
      origin,
      csrfToken: token,
      fetchImpl,
      skillPath: `${pluginRoot}/skills/evolve/SKILL.md`,
      now: nowMs
    });
    if (!project.ok) {
      // 项目编号读不到（config.json 读不出或编号格式不对）：本次不拉起，提示先手工修正配置，不生成新编号、不建第二个项目
      const configBroken = project.code === 'CONFIG_UNREADABLE' || project.code === 'EVOLVE_PROJECT_ID_INVALID';
      return {
        ok: false,
        skipped: false,
        code: configBroken ? project.code : 'EVOLVE_PROJECT_UNAVAILABLE',
        detailCode: project.code,
        httpStatus: project.httpStatus,
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: configBroken
          ? `「天工演进」项目编号读不到：${project.message || project.code}。`
          : `未能准备「天工演进」工作区（${project.message || project.code}）。`
      };
    }

    // 只在创建前选一次通道。列表已返回网页时可直接切换，若仅创建返回网页，
    // 则须等用户核对并再次发起。明确的鉴权、配额等错误不能触发切换。
    const useAgentApi = (!listRes.rejected && listRes.issue === 'html_response') ||
      (!automatic && recent?.htmlResponse && listRes.ok && nowMs - recent.startedAt < 15 * 60_000);
    let agentApi;
    if (useAgentApi) {
      agentApi = project.verified === false ? { issue: 'agentapi_project_unconfirmed' } :
        await prepareEvolveAgentApi({ env, origin, token, model: EVOLVE_MODEL, projectId: project.projectId, fetchImpl, runAgentApi });
      if (agentApi.issue) {
        return { ok: false, skipped: false, code: 'CONVERSATION_API_UNAVAILABLE', detailCode: agentApi.issue,
          summary: `会话接口返回了网页，${CONVERSATION_ERRORS[agentApi.issue]}，未发起提炼。请检查代理是否直连 localhost 和 127.0.0.1。` };
      }
    }

    // 3) 预先把本轮证据导出到天工目录下的本轮目录（提炼会话只读这个目录，不依赖读取其他工作区）
    const dataDirArg = resolvedDataDir.replace(/\\/g, '/');
    const round = typeof exportRound === 'function'
      ? exportRound({
          dataDir: resolvedDataDir,
          appDataDir,
          tiangongHome,
          kind, decision, policy, automatic,
          workspaceRoot: absRoot,
          sinceDays,
          now: nowMs,
          reviewCommandFor: (scan) => `node "${cliPath}" mark-reviewed --workspace "${scan.workspaceRoot}" --until-id ${scan.review.untilId} --cutoff-ts ${scan.review.cutoffTs} --batch-id ${scan.review.batchId}${formatEvolveAppDirArgument(appDataDir)} --data-dir "${dataDirArg}" --json`
        })
      : { ok: false, error: '缺少本轮证据导出器' };
    if (!round?.ok) {
      return {
        ok: false,
        skipped: false,
        code: 'EVOLVE_EXPORT_FAILED',
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: `导出本轮提炼证据失败（${round?.error || '未知原因'}）。`
      };
    }

    if (!round.topics?.length) {
      return { ok: false, skipped: true, code: 'NO_TOPICS', summary: '没有符合条件且可核实的主题，未启动会话。' };
    }
    // 只允许回填这次导出的主题。先登记许可，创建成功后绑定会话，导入时再核验一次。
    const registered = startEvolutionRun({
      ...run, kind, decisionId, workspaceHash: wsHash, automatic, runDir: round.runDir,
      model: EVOLVE_MODEL, topics: round.topics, projectId: project.projectId, agentApi: Boolean(agentApi)
    });
    if (!registered.ok) {
      if (registered.reason === 'active_run') {
        return { ok: false, skipped: true, code: 'ACTIVE_RUN', runId: registered.runId,
          summary: '该范围已有提炼回合等待报告，未重复创建会话。' };
      }
      return { ok: false, skipped: true, code: 'RUN_REGISTRATION_FAILED', reason: registered.reason,
        summary: registered.error || '提炼证据登记失败，未启动会话。' };
    }
    const runId = pendingRun = registered.runId;
    const promptText = buildEvolveRoundPrompt({
      kind, runId,
      workspaceRoot: absRoot,
      runDir: round.runDir,
      cliPath,
      dataDir: dataDirArg,
      sinceDays,
      rulesPath
    });
    if (!promptText) return { ...unsafeLaunch, runId };
    const createBody = {
      title: `${EVOLVE_CONVERSATION_TITLE_PREFIX}${wsLabel}`,
      model: EVOLVE_MODEL,
      tags: [EVOLVE_CONVERSATION_TAG, wsTag, 'tg-run:' + randomUUID()],
      prompt: [{ text: promptText }],
      projectId: project.projectId
    };

    if (automatic) {
      const gate = recheck({ runId, checkScope: round.checkScope });
      if (!gate?.ok) {
        failure = gate?.reason || 'auto_paused';
        return { ok: false, skipped: true, runId, code: 'AUTO_PAUSED', reason: failure,
          summary: '启动条件已变化，本次未发起自动提炼。' };
      }
    } else if (!skipQuotaCheck) {
      // 导出证据期间余额可能已经触线，不能沿用启动前读到的余额。
      const gate = checkQuotaBlockedForSemanticEvolve(effectiveSettings, {
        quotaSamplesPath, dataDir: resolvedDataDir, appDataDir, now: nowMs
      });
      if (gate.blocked) {
        failure = 'low_quota';
        return { ok: false, skipped: true, runId, code: 'LOW_QUOTA', reason: failure,
          summary: `创建前已进入低配额保护区（${gate.reason}），本次未发起提炼。` };
      }
    }
    const createRes = agentApi ? await agentApi.create(createBody) : await callLocalConversationService(
      origin,
      token,
      'CreateConversation',
      createBody,
      { fetchImpl, timeoutMs: SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS }
    );

    const { status: httpStatus, issue, rejected } = createRes;
    let newConvId = createRes.ok ? conversationIdOf(createRes.json, project.projectId) : '';
    if (!newConvId && !rejected && !agentApi) {
      newConvId = await findCreatedConversation(origin, token, createBody, fetchImpl);
    }
    if (!newConvId) {
      failure = rejected ? 'create_failed' : 'create_unconfirmed';
      const detailCode = agentApi ? 'agentapi_unconfirmed' : issue || 'missing_or_invalid_id';
      const detail = CONVERSATION_ERRORS[detailCode];
      const htmlResponse = issue === 'html_response';
      if (!rejected) rememberSemanticLaunch(key, { unconfirmed: true, runId, startedAt: nowMs, htmlResponse });
      const status = httpStatus ? `HTTP ${httpStatus}，` : '';
      const retry = htmlResponse && process.platform === 'win32'
        ? '若确认没有新会话，请等待 60 秒，在 15 分钟内手动重试同一工作区，天工将尝试改用官方会话工具。'
        : '60 秒内不会重复创建。';
      return {
        ok: false,
        skipped: false,
        code: rejected ? 'CREATE_FAILED' : 'CREATE_UNCONFIRMED',
        runId, httpStatus, detailCode,
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: rejected
          ? `创建提炼会话失败（${status}${detail}）。请查看提炼报告，或导出脱敏诊断包。`
          : `未能确认提炼会话（${status}${detail}）。请先查看「天工演进」是否已有新会话。${retry}`
      };
    }

    rememberSemanticLaunch(key, { conversationId: newConvId, startedAt: nowMs });

    const attached = attachEvolutionRun({ ...run, runId, conversationId: newConvId });
    if (!attached.ok) {
      failure = 'attach_failed';
      return { ok: false, skipped: false, runId, code: 'ATTACH_FAILED', launched: true,
        summary: '会话已经创建，绑定报告失败。请核对提炼记录，本轮不会自动重试。' };
    }
    pendingRun = null;
    try {
      appendEvent(
        {
          ts: nowMs,
          event: 'Sidecar',
          rule: 'evolution_semantic_evolve_launch',
          action: 'launch',
          conversationId: newConvId,
          target: wsLabel,
          reason: `${automatic ? '自动' : '手动'}启动强模型提炼 #${runId}（${EVOLVE_MODEL}）${agentApi ? ' · agentapi' : ''}`
        },
        { dataDir: resolvedDataDir }
      );
    } catch {
      // 审计日志 Fail-Open
    }

    const shortId = newConvId.slice(0, 8);
    return {
      ok: true,
      skipped: false,
      alreadyRunning: false,
      code: 'LAUNCHED',
      kind, runId,
      conversationId: newConvId,
      projectId: project.projectId,
      runDir: round.runDir,
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      model: EVOLVE_MODEL,
      summary: `已为「${wsLabel}」启动强模型提炼（${EVOLVE_MODEL} · ${shortId}），可在提炼报告查看第 ${runId} 轮进度。`
    };
  } finally {
    if (pendingRun) failEvolutionRun({ ...run, runId: pendingRun, reason: failure });
    semanticEvolveLaunchingWorkspaces.delete(key);
  }
}
