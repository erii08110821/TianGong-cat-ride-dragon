/**
 * 天工（TianGong）即时记忆服务：memory_save / update / forget / get / search 的领域实现
 * - 路由按 §2.5（memory-routing.mjs）：项目记忆当场生效、可撤销；全局记忆、仓库共享经验、技术栈记忆进收件箱审批
 * - 内容层是 <天工目录>/memory/ 下的记忆文件（一条一个 .md，各目录维护 MEMORY.md 索引）；evolution.db 是统一索引、
 *   修订历史（可回滚）与证据账本
 * - 记忆文件被手工增删改时由 reconcileMemoryFiles 回写索引
 * - 全链路 Fail-Open：任何异常返回结构化错误，不抛到宿主
 */

import { createHash, randomBytes } from 'node:crypto';
import { rollbackTierChange } from './memory-tier-change.mjs';
import { sharedEditVersion } from './repo-memory-key.mjs';
import { approveReviewInTx, undoReviewInTx } from './memory-review-actions.mjs';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  compareMemoryDeliveryPriority,
  MEMORY_TYPES,
  computeMemoryReviewDueMs
} from './evolution-contract.mjs';
import {
  applyMemoryPatchInTx,
  reminderPatchIssue,
  createInboxProposal,
  deleteMemoryRowInTx,
  findMemoryUniqueKeyOwnerInTx,
  getMemoryRevision,
  insertMemoryEventInTx,
  insertMemoryRevisionInTx,
  insertMemoryRowInTx,
  listMemoryFileHistory,
  listProjectMemories,
  markRevisionRolledBackInTx,
  memoryIndexStackTags,
  memoryProposalBaseInTx,
  normalizeMemoryWrite,
  openEvolutionDb,
  restoreSnapshotExtrasInTx,
  readMemoryIndex,
  readMemorySnapshotInTx,
  readWorkspaceMeta,
  rebuildAllMemoryIndexes,
  rebuildMemoryIndex,
  recordMemoryEvents,
  recordWorkspaceMeta,
  searchMemories,
  upsertNormalizedMemoryInTx,
  writeMemoryHealthInTx,
  withEvolutionWriteTransaction
} from './evolution-store.mjs';
import {
  computeMemoryContentHash,
  deleteMemoryFile,
  hashMemoryFileBytes,
  isInsideMemoryDir,
  MEMORY_INDEX_FILENAME,
  parseMemoryFile,
  readMemoryFile,
  redactMemoryTextFields,
  resolveMemoryFileDir,
  serializeMemoryFile,
  writeMemoryFile,
  writeMemoryIndexFile
} from './memory-files.mjs';
import {
  backupMemoryEdit, clearMemoryFileIssue, fileGuardError, listMemoryFileIssues, noteMemoryFileIssue, requireVerifiedBackup
} from './memory-file-guard.mjs';
import {
  routeMemorySaveInput,
  validateMemoryPatch,
  validateMemorySaveInput
} from './memory-routing.mjs';
import {
  getGlobalMemoryDir,
  getProjectsMemoryRoot,
  getTiangongMemoryDir,
  isManagedHomePath,
  listProjectMemoryDirs,
  readImportEnabledForDelivery,
  resolveTiangongHomeForData,
  unsafeMemoryPath
} from './tiangong-home.mjs';
import {
  detectCredentialLabel,
  redactCredentials,
  redactCredentialsDeep,
  redactTriggerValuesInContext
} from './privacy-redact.mjs';
import { redactTextFile, scanTextFile, walkFiles } from './secret-scan.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

const DUPLICATE_SIMILARITY = 0.6;
const RELATED_SIMILARITY = 0.35;
const MAX_SIMILAR_REPORTED = 5;
const MAX_GET_IDS = 10;
const MAX_SEARCH_RESULTS = 20;
// 记忆行已不存在时，对账可用这些修订识别清理未完的文件（含撤销拆分新建的子项）
const DELETION_ACTIONS = new Set(['forget', 'retire', 'review_rollback']);

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message: redactCredentials(message).text, ...redactCredentialsDeep(extra).value };
}

function homeOf(ctx = {}) {
  return ctx.tiangongHome ? resolve(ctx.tiangongHome) : resolveTiangongHomeForData(ctx.dataDir);
}

function scopeLabel(scope) {
  if (scope === 'global') return '全局记忆';
  if (scope === 'stack') return '技术栈记忆';
  if (scope === 'project_shared') return '仓库共享经验';
  return '项目记忆';
}

/**
 * 同一作用域里标题撞键（唯一键：工作区、作用域、标题）时返回的可读冲突：说明哪条记忆占用了标题、怎么处理，不带 SQLite 原文。
 * restoringId 给定时是撤销删除按原编号恢复
 */
function titleConflictFailure(owner, { restoringId = 0 } = {}) {
  const archived = owner.status === 'archived' ? '已归档的' : '';
  const head = `${scopeLabel(owner.scope)}里已有${archived}同名记忆 #${owner.id}「${owner.title}」，同一作用域里标题不能重复`;
  const message = restoringId
    ? `${head}，无法按原编号恢复 #${restoringId}。请先在天工面板记忆台把 #${owner.id} 改名或删除，再撤销这次删除`
    : `${head}，不能改成这个标题。请换一个标题，或先把 #${owner.id} 改名或删除`;
  return fail('CONFLICT', message, { conflictMemoryId: owner.id, conflictTitle: owner.title });
}

// 写入时撞唯一键的兜底：查不出占用者时也不把 SQLite 原文返回给模型或面板
function isUniqueTitleError(err) {
  return /UNIQUE constraint failed:\s*project_memories\./i.test(String(err?.message || err || ''));
}

const UNIQUE_TITLE_FALLBACK_MESSAGE = '同一作用域里已有同名记忆，标题不能重复；请先在天工面板记忆台处理同名记忆，或换一个标题后再试';

function resolveWorkspace(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return null;
  try {
    const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
    return { normRoot, wsHash: computeWorkspaceHash(normRoot, { requireExists: false }) };
  } catch {
    return null;
  }
}

// =============================================================================
// 相似度（查重与冲突提示）
// =============================================================================

function bigramSet(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const chars = Array.from(s);
  const out = new Set();
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  if (chars.length === 1) out.add(chars[0]);
  return out;
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function normalizeTitleKey(title) {
  return String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 在可见范围（本工作区项目记忆与仓库共享经验 + 全局 + 技术栈）内找相似记忆：
 * 标题相同或综合相似度 >= 0.6 记为疑似重复，>= 0.35 记为相关（可能冲突）
 */
export function findSimilarMemories({ title, body, workspaceHash = '', excludeId = 0 }, ctx = {}) {
  const candidates = listProjectMemories({ dataDir: ctx.dataDir, excludeArchived: true })
    .filter((m) => m.id !== excludeId)
    .filter((m) => m.scope === 'global' || m.scope === 'stack' ||
      (workspaceHash && m.workspaceHash === workspaceHash));
  const titleKey = normalizeTitleKey(title);
  const titleGrams = bigramSet(title);
  const bodyGrams = bigramSet(`${title} ${body}`);
  const scored = [];
  for (const m of candidates) {
    const exactTitle = normalizeTitleKey(m.title) === titleKey;
    const titleSim = jaccard(titleGrams, bigramSet(m.title));
    const bodySim = jaccard(bodyGrams, bigramSet(`${m.title} ${m.guidance}`));
    const score = exactTitle ? 1 : Math.max(titleSim * 0.6 + bodySim * 0.4, bodySim);
    if (score >= RELATED_SIMILARITY) {
      scored.push({
        id: m.id,
        title: redactCredentials(m.title).text,
        memoryType: m.memoryType,
        scope: m.scope,
        score: Math.round(score * 100) / 100,
        relation: exactTitle || score >= DUPLICATE_SIMILARITY ? 'duplicate' : 'related'
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.id - b.id);
  return scored.slice(0, MAX_SIMILAR_REPORTED);
}

// =============================================================================
// 文件与索引维护
// =============================================================================

function snapshotToFileMemory(snap) {
  return {
    id: snap.id,
    title: snap.title,
    description: snap.description,
    memoryType: snap.memoryType,
    scope: snap.scope,
    stackTag: snap.stackTag,
    hosts: snap.hosts,
    body: snap.body,
    why: snap.why,
    howToApply: snap.howToApply,
    filePath: snap.filePath
  };
}

// SQLite 的 BEGIN IMMEDIATE 串行化跨进程写入。文件到提交前才改名，提交失败只撤销本次写入。
function withMemoryTransaction(fn, options) {
  const undo = [];
  try {
    return withEvolutionWriteTransaction((db) => {
      const staged = [];
      const defer = (write, rollback) => staged.push({ write, rollback });
      const result = fn(db, defer);
      for (const step of staged) {
        step.write();
        undo.push(step.rollback);
      }
      return result;
    }, {
      ...options,
      onRollback() {
        // 一份文件在写后被手改时必须保留它，其他文件仍逐一补偿。
        while (undo.length) {
          try { undo.pop()(); } catch { /* 原子写回拒绝覆盖新版本 */ }
        }
      }
    });
  } catch (err) {
    if (err?.memoryFileGuard || ['FILE_LINKED', 'CONFLICT'].includes(err?.code)) {
      return { value: fail(err.code, err.message) };
    }
    if (isUniqueTitleError(err)) return { value: fail('CONFLICT', UNIQUE_TITLE_FALLBACK_MESSAGE) };
    return { value: fail('FILE_BUSY', '记忆写入未完成，请检查文件占用和目录权限后重试') };
  }
}

// 任何会替换、移除旧记忆文件的入口都在写事务内先核对原始字节。失败抛错回滚整个事务
// （同名写、取代多条旧记忆时，前面可能已有待提交的改动）。
function guardMemoryEditInTx(db, id, home, now, { discardHash, mustBeMissing = false } = {}) {
  const snap = readMemorySnapshotInTx(db, id);
  if (!snap?.filePath || snap.sourceType !== 'native' || snap.scope === 'project_shared') return null;
  const path = snap.filePath;
  if (!isInsideMemoryDir(path, home)) {
    noteMemoryFileIssue(home, path, snap, null, now);
    throw fileGuardError('FILE_LINKED', '记忆路径含自管链接或不可用，原文件未改写。请改用普通目录与文件');
  }
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) {
    if (discardHash) throw fileGuardError('CONFLICT', '文件已变化，请重新同步');
    return null;
  }
  if (mustBeMissing) throw fileGuardError('CONFLICT', '文件已重新出现，取消删除');
  const parsed = readMemoryFile(path, { includeBytes: true });
  if (!parsed) throw fileGuardError('FILE_BUSY', '记忆文件无法读取、为空或过大，未改写，请检查后重试');
  if (discardHash) {
    requireVerifiedBackup(home, snap, parsed, discardHash);
    return parsed;
  }
  if (parsed.encodingBlocked) {
    const issue = noteMemoryFileIssue(home, path, snap, parsed, now);
    const note = issue.backupPath ? '原件备份在 ' + issue.backupPath : '未生成安全备份，已保留原件';
    throw fileGuardError('ENCODING_BLOCKED', `文件不是 UTF-8（疑似 ${issue.detected}），请把 ${path} 另存为 UTF-8 后重新同步。${note}`);
  }
  clearMemoryFileIssue(home, path);
  if (parsed.contentHash !== snap.contentHash) {
    backupMemoryEdit(home, parsed, now);
    const status = applyFileEditInTx(db, snap, parsed, now, '记忆文件被手工修改（天工改写前补记）');
    if (status === 'conflict' || status === 'skipped') {
      throw fileGuardError('CONFLICT', '手改记忆的标题重复或缺少标题、正文。已备份，未覆盖原件，请先在文件中修正');
    }
  }
  return parsed;
}

function reservedMemoryPath(db, id, path) {
  return Boolean(db.prepare("SELECT id FROM project_memories WHERE id <> ? AND file_path = ? COLLATE NOCASE LIMIT 1").get(id, path));
}

// 自动维护和闲置提案不得把未对账的手改当作旧版本继续归档，也不读仓库或外部来源的文件。
export function isMemoryHealthFileCurrent(db, snap, ctx, archive = false) {
  if (snap.sourceType !== 'native') return false;
  if (!snap.filePath) return true;
  if (snap.scope === 'project_shared' || !snap.contentHash || !isInsideMemoryDir(snap.filePath, homeOf(ctx)) ||
      reservedMemoryPath(db, snap.id, snap.filePath)) return false;
  const file = readMemoryFile(snap.filePath, { includeBytes: archive });
  if (!file || file.encodingBlocked || file.invalidId || (file.id && file.id !== snap.id) ||
      file.contentHash !== snap.contentHash || file.title !== snap.title ||
      file.body !== String(snap.body).replace(/\r\n?/g, '\n').trim()) return false;
  if (!archive) return true;
  // 手工另存的 BOM、换行、头部扩展等不在标准修订字段里。无法由快照原样重建时，先备份并核实完整原件。
  const updatedMs = db.prepare('SELECT updated_ms AS ts FROM project_memories WHERE id = ?').get(snap.id).ts;
  const rendered = serializeMemoryFile({ ...snapshotToFileMemory(snap), createdMs: snap.createdMs, updatedMs });
  if (file.bytes.equals(Buffer.from(rendered))) return true;
  try {
    const clean = redactCredentials(file.bytes.toString('utf8'));
    return !clean.failed && !clean.count && Boolean(backupMemoryEdit(homeOf(ctx), file, ctx.now || Date.now()));
  } catch {
    return false;
  }
}

// 提交后再清理。另一进程已撤销或复用了同一路径时保留原件，占用或崩溃由待删清单及既有修订对账补偿。
export function finishMemoryHealthArchive(snap, ctx) {
  finishRetiredFile(snap, ctx, true);
}

function finishRetiredFile(snap, ctx, archiveOnly = false) {
  if (!snap.filePath || !snap.contentHash || snap.sourceType !== 'native' || snap.scope === 'project_shared') return;
  try {
    withEvolutionWriteTransaction(db => {
      const current = readMemorySnapshotInTx(db, snap.id);
      if (archiveOnly && (current?.status !== 'archived' || current.filePath)) return;
      if (!archiveOnly && !reviewFileOwned(snap, homeOf(ctx))) return;
      if (current?.filePath && pathKey(current.filePath) === pathKey(snap.filePath) ||
          reservedMemoryPath(db, snap.id, snap.filePath)) return;
      removeMemoryFileOrQueue(snap.filePath, {
        memoryId: snap.id, tiangongHome: homeOf(ctx), now: ctx.now, contentHash: snap.contentHash
      });
    }, ctx);
  } catch { /* 对账核对修订记录及原始哈希后补删 */ }
}

// 写事务中的待重建标记直到发布成功才清除。与下一次调整、撤销并发时只确认自己读到的版本。
export function flushMemoryHealthIndexes(ctx) {
  let db;
  try {
    db = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
    if (!db) return false;
    const pending = db.prepare(`
      SELECT s.key, s.value, m.scope, m.workspace_hash, m.file_path, m.status
      FROM schema_meta s LEFT JOIN project_memories m
        ON m.id = CAST(substr(s.key, length('memory_health_pending:') + 1) AS INTEGER)
      WHERE s.key GLOB 'memory_health_pending:*'
      UNION ALL
      SELECT key, value, json_extract(value, '$.scope'), json_extract(value, '$.workspaceHash'), '', 'archived'
      FROM schema_meta WHERE key GLOB 'memory_review_pending:*'`).all();
    db.close();
    db = null;
    if (!pending.length) return true;
    const dirs = new Map(), targets = new Set();
    for (const row of pending) {
      const scope = row.scope, workspaceHash = row.workspace_hash;
      if (workspaceHash && ['project_private', 'project_shared'].includes(scope)) targets.add(workspaceHash);
      if (scope && scope !== 'project_shared' && (row.file_path || row.status === 'archived')) {
        const dir = resolveMemoryFileDir({ scope, workspaceHash, tiangongHome: homeOf(ctx), create: false });
        if (dir && existsSync(dir)) dirs.set(dir, { scope, workspaceHash });
      }
    }
    let complete = true;
    rebuildAllMemoryIndexes({
      dataDir: ctx.dataDir, now: ctx.now, extraTargets: [...targets],
      onIncomplete() { complete = false; }
    });
    for (const ref of dirs.values()) if (!regenerateMemoryDirIndex(ref, ctx).ok) complete = false;
    if (!complete) return false;
    const result = withEvolutionWriteTransaction(writer => {
      const clear = writer.prepare('DELETE FROM schema_meta WHERE key = ? AND value = ?');
      for (const { key, value } of pending) clear.run(key, value);
      return !writer.prepare("SELECT 1 FROM schema_meta WHERE key GLOB 'memory_health_pending:*' OR key GLOB 'memory_review_pending:*'").get();
    }, ctx);
    return result.value === true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* Fail-Open */ }
  }
}

/**
 * 事务内：把记忆行写成文件并回写 file_path / content_hash；返回写后快照。仓库共享经验与外部记忆不落天工目录
 */
function persistMemoryFileInTx(db, memoryId, { tiangongHome, workspaceRoot = '', createdMs = 0, original, defer } = {}) {
  const snap = readMemorySnapshotInTx(db, memoryId);
  if (!snap) throw new Error(`记忆 #${memoryId} 不存在`);
  if (snap.scope === 'project_shared' || snap.status === 'archived') return snap;
  const row = db.prepare('SELECT source_type, created_ms, updated_ms FROM project_memories WHERE id = ?').get(memoryId);
  if (String(row?.source_type || 'native') !== 'native') return snap;
  const res = writeMemoryFile({
    ...snapshotToFileMemory(snap),
    workspaceHash: snap.workspaceHash,
    createdMs: createdMs || Number(row?.created_ms || 0),
    updatedMs: Number(row?.updated_ms || 0)
  }, { tiangongHome, workspaceRoot, original, defer, isReserved: (path) => reservedMemoryPath(db, memoryId, path) });
  if (!res.ok) throw fileGuardError(res.reason === 'CONFLICT' ? 'CONFLICT' : 'FILE_BUSY', '写入记忆文件失败，请检查目录、链接与文件占用后重试');
  db.prepare('UPDATE project_memories SET file_path = ?, content_hash = ? WHERE id = ?')
    .run(res.filePath, res.contentHash, memoryId);
  return readMemorySnapshotInTx(db, memoryId);
}

/**
 * 重写全局目录或某个项目目录的 MEMORY.md（按 feedback -> user -> lesson -> project -> reference 排序）
 */
export function regenerateMemoryDirIndex({ scope, workspaceHash = '' }, ctx = {}) {
  const tiangongHome = homeOf(ctx);
  if (scope === 'global' || scope === 'stack') {
    const rows = listProjectMemories({ dataDir: ctx.dataDir, status: 'active', sourceType: 'native' })
      .filter((m) => (m.scope === 'global' || m.scope === 'stack') && m.filePath);
    rows.sort(compareMemoryDeliveryPriority);
    return writeMemoryIndexFile(getGlobalMemoryDir({ tiangongHome }), rows, { heading: '全局记忆索引', tiangongHome });
  }
  if (scope === 'project_private' && workspaceHash) {
    const rows = listProjectMemories({ dataDir: ctx.dataDir, workspaceHash, scope: 'project_private', status: 'active', sourceType: 'native' })
      .filter((m) => m.filePath);
    const dir = rows[0]?.filePath ? dirname(rows[0].filePath) : resolveMemoryFileDir({ scope, workspaceHash, tiangongHome, create: false });
    if (!dir) return { ok: false, reason: 'no_memory_dir' };
    rows.sort(compareMemoryDeliveryPriority);
    const meta = readWorkspaceMeta(workspaceHash, { dataDir: ctx.dataDir });
    const heading = meta?.name ? `${meta.name} 项目记忆索引` : '项目记忆索引';
    return writeMemoryIndexFile(dir, rows, { heading, tiangongHome });
  }
  return { ok: false, reason: 'unsupported_scope' };
}

function collectStackTagsFromIndex(wsHash, dataDir) {
  return memoryIndexStackTags(readMemoryIndex(wsHash, { dataDir }));
}

/**
 * 写入后刷新：目录索引 MEMORY.md 与宿主侧送达索引缓存（尽力而为，失败不影响写入结果）
 */
function refreshAfterWrite({ scope, workspaceHash = '' }, ctx = {}) {
  try {
    regenerateMemoryDirIndex({ scope, workspaceHash }, ctx);
  } catch {
    // 目录索引刷新 Fail-Open
  }
  if (!ctx.dataDir) return;
  try {
    if (workspaceHash && (scope === 'project_private' || scope === 'project_shared')) {
      rebuildMemoryIndex(workspaceHash, { dataDir: ctx.dataDir, stackTags: collectStackTagsFromIndex(workspaceHash, ctx.dataDir) });
    } else if (scope === 'global' || scope === 'stack') {
      // 全局与技术栈记忆出现在所有工作区的送达索引里（含无工作区会话用的全局索引）
      rebuildAllMemoryIndexes({ dataDir: ctx.dataDir });
    }
  } catch {
    // 送达索引刷新 Fail-Open
  }
}

// =============================================================================
// memory_save
// =============================================================================

function buildProposalDraft(value, route) {
  return {
    title: value.title,
    guidance: value.body,
    category: value.type,
    memoryType: value.type,
    description: value.description,
    why: value.why,
    howToApply: value.howToApply,
    hosts: value.hosts,
    triggers: value.triggers.map((t) => ({ kind: t.kind, value: t.value })),
    ...(value.supersedes.length > 0 ? { supersedes: value.supersedes } : {}),
    routeKind: route.kind
  };
}

// 归因补齐后可原位改写旧事件。撤销只排除当时促成这次调整的版本，不复制会话或原文。
export function memoryEventStamp(e) {
  return createHash('sha256').update(JSON.stringify([
    e.ts, e.eventType, e.conversationId, e.channel, e.detail
  ])).digest('hex');
}

function revisionJson(text) {
  if (!text) return {};
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new SyntaxError('修订格式无效');
  return value;
}

// 事实复核与健康调整共用内容观察期。命中统计、锚点校正等变更不代表重新采纳正文。
export function readMemoryHealthWindow(db, memory, now) {
  const proposalId = Number(memory.sourceEvidence?.proposalId);
  const adoption = Number.isSafeInteger(proposalId) && proposalId > 0 ?
    db.prepare("SELECT decided_ms FROM evolution_inbox WHERE id = ? AND status = 'approved'").get(proposalId) : null;
  const adoptedMs = Math.max(memory.createdMs, Number(adoption?.decided_ms || 0));
  const revisions = db.prepare(`
    SELECT id, ts, actor, action, evidence_json, before_json, after_json, rolled_back_ms
    FROM memory_revisions WHERE memory_id = ? AND ts <= ? ORDER BY id
  `).all(memory.id, now);
  const undone = new Set(revisions.filter(r => r.rolled_back_ms && r.rolled_back_ms <= now).map(r => r.id));
  const decisions = new Map(), dismissed = new Map(), legacy = new Map();
  let contentMs = 0, idleStartMs = 0, idleSinceMs = 0;
  for (const rev of revisions) {
    // 连续撤销时沿修订链找到原决定。反向撤销恢复原证据，再撤销则重新排除。
    const evidence = revisionJson(rev.evidence_json);
    if (rev.action === 'health_adjust') decisions.set(rev.id, { rev, evidence, reversed: false });
    if (rev.action === 'health_rollback') {
      const target = decisions.get(evidence.rollbackOf);
      if (target) decisions.set(rev.id, { ...target, reversed: !target.reversed });
    }
    if (undone.has(rev.id)) continue;
    const before = revisionJson(rev.before_json), after = revisionJson(rev.after_json);
    // 同文保存重启闲置计时，但不能清除当前正文收到的纠正，也不能记为使用。
    const reactivated = before.status === 'archived' && after.status === 'active' &&
      Number.isSafeInteger(evidence.reactivatedArchiveId);
    if (evidence.resaved) idleSinceMs = rev.ts;
    if (reactivated || after.tier !== 'T0') idleStartMs = 0;
    else if ((before.tier && before.tier !== 'T0') || (!idleStartMs && after.health === 'idle')) idleStartMs = rev.ts;
    if (rev.action === 'health_rollback') {
      const decision = decisions.get(rev.id);
      if (!decision?.reversed) continue;
      if (decision.evidence.conditions?.includes('idle')) idleSinceMs = rev.ts;
      // 旧调整未留摘要，只能核对原清单、当时类型和发生时间，不能据撤销时的最大编号丢弃其他证据。
      if (!decision.evidence.eventStamps) {
        const type = {
          conflicted: 'corrected', effective: 'held', not_holding: 'failed', outdated: 'anchor_broken',
          under_delivered: 'missed', over_delivered: 'misdelivered'
        }[revisionJson(decision.rev.after_json).health];
        if (type) for (const id of decision.evidence.eventIds || []) legacy.set(id + '/' + type, decision.rev.ts);
      }
      for (const [id, stamp] of decision.evidence.eventStamps || []) {
        if (!dismissed.has(id)) dismissed.set(id, new Set());
        dismissed.get(id).add(stamp);
      }
    } else if (rev.action !== 'health_adjust' && rev.action !== 'migrate' &&
        (reactivated || rev.action === 'restore' || ['body', 'title', 'why', 'description', 'howToApply', 'memoryType']
          .some(k => before[k] !== after[k]))) contentMs = rev.ts;
  }
  const isDismissed = e => dismissed.get(e.id)?.has(memoryEventStamp(e)) || e.ts <= legacy.get(e.id + '/' + e.eventType);
  return { revisions, undone, adoptedMs, contentMs: Math.max(contentMs, adoptedMs), idleStartMs, idleSinceMs, isDismissed };
}

// 同名重记只解除本次闲置处置。归档要有归档修订，仍生效的 T0 只恢复确由闲置自动降级的软档。
// 手工设为 T0、冲突暂停、手工归档或被取代的记忆，不能借同名写入绕过原来的送达限制。
function idleDispositionInTx(db, memory, now) {
  const archived = memory.status === 'archived' && memory.health === 'archived';
  if ((!archived && memory.status !== 'active') || memory.tier !== 'T0' || memory.health === 'conflicted') return null;
  const history = db.prepare(`
    SELECT id, action, actor, before_json, after_json, evidence_json
    FROM memory_revisions WHERE memory_id = ? AND rolled_back_ms IS NULL ORDER BY id DESC
  `).iterate(memory.id);
  let disposition = null;
  for (const row of history) {
    const before = JSON.parse(row.before_json || '{}'), after = JSON.parse(row.after_json || '{}');
    const evidence = JSON.parse(row.evidence_json || '{}');
    const idle = row.action === 'health_adjust' && ['auto', 'approval'].includes(row.actor) &&
      evidence.source === 'memory_health' && evidence.conditions?.includes('idle');
    if (archived && !disposition) {
      if (after.status !== 'archived') break;
      if (before.status === 'archived') continue;
      // 撤销重记只恢复了原归档，沿修订链回到作出降级决定的那一轮。
      if (row.action === 'update' && evidence.rollbackOf && evidence.reactivatedArchiveId) continue;
      // 撤销归档再反向撤销时，生效的归档记录是 health_rollback，原修订已标记撤销。
      const redo = row.action === 'health_rollback' && evidence.rollbackOf;
      if ((!idle && !redo) || before.status !== 'active' || before.tier !== 'T0' || after.health !== 'archived') break;
      disposition = { reactivatedArchiveId: row.id, tier: 'T0' };
    } else {
      if (after.status !== 'active' || after.tier !== 'T0') break;
      if (row.action === 'health_rollback' && before.status === 'archived') continue;
      if (row.action === 'update' && evidence.rollbackOf && evidence.reactivatedIdleId) continue;
      if (evidence.manualTier === 'T0' || after.health === 'conflicted') break;
      if (before.status !== 'active') break;
      if (before.tier === 'T0') continue;
      if (!idle || !['T1', 'T2'].includes(before.tier)) break;
      if (!archived && row.actor !== 'auto') break;
      // 新纠正可能已归因但尚未日调，与日调共用正文观察期和撤销判定。
      const window = readMemoryHealthWindow(db, memory, now);
      const corrections = db.prepare(`
        SELECT id, ts, event_type AS eventType, conversation_id AS conversationId, channel, detail_json
        FROM memory_events WHERE memory_id = ? AND event_type = 'corrected' AND ts BETWEEN ? AND ?
      `).all(memory.id, window.contentMs, now);
      if (corrections.some(e => {
        const detail = revisionJson(e.detail_json);
        return !window.undone.has(detail.revisionId) && !window.isDismissed({ ...e, detail });
      })) break;
      if (archived) disposition.tier = before.tier;
      else disposition = { reactivatedIdleId: row.id, tier: before.tier };
      break;
    }
  }
  return disposition;
}

// 即时保存、面板新增、提案批准和「恢复生效」共用同一判定，按合并后的有效触发器恢复。
function reactivateIdleInTx(db, before, after, now, triggersChanged, resaved = false) {
  if (!before || (!resaved && before.status !== 'archived') || after.status !== 'active') return null;
  const disposition = idleDispositionInTx(db, before, now);
  if (!disposition) return null;
  const { tier: previous, ...evidence } = disposition;
  const tier = previous === 'T0' || !triggersChanged ? previous : (after.triggers.length ? 'T2' : 'T1');
  const due = computeMemoryReviewDueMs(after.memoryType, now);
  if (due !== after.reviewDueMs) db.prepare('UPDATE project_memories SET review_due_ms = ? WHERE id = ?').run(due, after.id);
  writeMemoryHealthInTx(db, after, { ...after, tier, health: 'observing' }, { now });
  return evidence;
}

// 即时提案原件与其版本都要一致。普通回合与共享镜像另有独立许可和版本检查。
function checkMemoryBase(db, proposalId, target, ctx) {
  if (!proposalId) return;
  const row = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND status='pending'").get(proposalId);
  if (!row) throw fileGuardError('CONFLICT', '待审批提案已变化');
  const proof = JSON.parse(row.evidence_json);
  if (proof.source === 'evolve_report' || target?.scope === 'project_shared') return;
  const draft = JSON.parse(row.draft_payload_json);
  if (!proof.memoryBase && !proof.routeKind && row.target_kind !== 'memory_update' && !draft.supersedes?.length) return;
  const matches = proof.memoryBase === memoryProposalBaseInTx(db, row.target_kind, row.workspace_hash, row.title, draft);
  if (!matches || target && (target.sourceType !== 'native' || !isMemoryHealthFileCurrent(db, target, ctx, true))) {
    throw fileGuardError('CONFLICT', '提案依据的原件或修订已变化，请重新核对后提案');
  }
}

// 取代必须同域且可逆。与新内容同一事务记录双方修订；提交后仅清理已核对的旧文件。
function supersedeInTx(db, ids, after, revisionId, ctx) {
  const { actor, now, conversationId = '', proposalId } = ctx;
  const superseded = [], filesToDelete = [], revisionIds = [revisionId];
  for (const oldId of ids || []) {
    if (oldId === after.id) continue;
    const old = readMemorySnapshotInTx(db, oldId);
    if (!old || old.sourceType !== 'native' || isHardTier(old.tier) || old.scope !== after.scope ||
        old.workspaceHash !== after.workspaceHash || old.stackTag !== after.stackTag || old.status !== 'active') {
      if (proposalId) throw fileGuardError('CONFLICT', '取代目标与当前提案不在同一范围或原件不可用');
      continue;
    }
    if (proposalId && !isMemoryHealthFileCurrent(db, old, ctx, true)) throw fileGuardError('CONFLICT', '取代原件已变化');
    const prior = guardMemoryEditInTx(db, oldId, homeOf(ctx), now);
    const applied = applyMemoryPatchInTx(db, oldId, { status: 'archived', filePath: '', contentHash: '' }, { now });
    const retiredId = insertMemoryRevisionInTx(db, {
      memoryId: oldId, action: 'supersede', actor, reason: '被 #' + after.id + ' 取代',
      before: applied.before, after: applied.after, evidence: { supersededBy: after.id, replacementRevisionId: revisionId }, now
    });
    insertMemoryEventInTx(db, {
      memoryId: oldId, eventType: 'corrected', conversationId, workspaceHash: old.workspaceHash,
      channel: proposalId ? 'approval' : 'memory_save', detail: { supersededBy: after.id, revisionId: retiredId }
    }, { now });
    if (old.filePath && prior) filesToDelete.push({ memoryId: oldId, path: old.filePath, contentHash: prior.contentHash });
    superseded.push(oldId);
    revisionIds.push(retiredId);
  }
  if (superseded.length) {
    const group = JSON.stringify([after.id, ...superseded]);
    const result = db.prepare(`UPDATE memory_revisions SET evidence_json=json_set(evidence_json,
      '$.replacementRevisionId',?,'$.operation','supersede','$.group',json(?))
      WHERE id IN (SELECT value FROM json_each(?))`)
      .run(revisionId, group, JSON.stringify(revisionIds));
    if (result.changes !== superseded.length + 1) throw fileGuardError('CONFLICT', '取代组修订不完整');
  }
  return { superseded, filesToDelete };
}

// 在写事务结束前核实终态。抛错让记忆、修订和账本一并回滚，延后提交的正文文件也不会落盘。
function approvePendingInTx(db, proposalId, now) {
  const marked = db.prepare(`UPDATE evolution_inbox SET status = 'approved', decided_ms = ? WHERE id = ? AND status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='inbox_file_intent:' || evolution_inbox.id)`)
    .run(now, proposalId);
  if (marked.changes !== 1) throw fileGuardError('CONFLICT', '提案已处理或不存在，本次修改未生效');
}

/**
 * 即时记忆写入（§5.1）：校验 -> 路由 -> 项目记忆当场写入（文件 + 索引 + 修订）或生成收件箱提案
 * ctx：{ dataDir, tiangongHome?, now?, actor?, conversationId?, source? }
 */
export function saveMemory(input = {}, ctx = {}) {
  try {
    const checked = validateMemorySaveInput(input);
    if (!checked.ok) return checked;
    const value = checked.value;
    const warnings = [...checked.warnings];
    const route = routeMemorySaveInput({ ...value, workspaceRoot: value.workspaceRoot });
    const nowMs = nowOf(ctx.now);
    const actor = String(ctx.actor || 'model');
    const tiangongHome = homeOf(ctx);

    let ws = null;
    if (value.workspaceRoot) {
      ws = resolveWorkspace(value.workspaceRoot);
      if (!ws) return fail('INVALID_WORKSPACE', `工作区路径不存在或无法访问：${value.workspaceRoot}`);
    }
    if ((route.scope === 'project_private' || route.scope === 'project_shared') && !ws) {
      return fail('MISSING_WORKSPACE', `${scopeLabel(route.scope)}需要提供 workspaceRoot（当前工作区绝对路径）`);
    }

    const similar = findSimilarMemories({
      title: value.title,
      body: value.body,
      workspaceHash: ws?.wsHash || ''
    }, ctx);

    if (route.governance === 'inbox') {
      const proposal = createInboxProposal({
        targetKind: route.inboxKind,
        workspaceHash: ws?.wsHash || '',
        title: value.title,
        rationale: value.why || value.description || '会话中经 memory_save 提交的即时记忆',
        evidence: {
          source: String(ctx.source || 'memory_save'),
          routeKind: route.kind,
          ...(ctx.conversationId ? { conversationId: String(ctx.conversationId) } : {}),
          ...(ws ? { workspaceRoot: ws.normRoot } : {})
        },
        draftPayload: buildProposalDraft(value, route)
      }, { dataDir: ctx.dataDir, now: nowMs });
      if (proposal.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
      if (proposal.rejected) {
        if (proposal.reason === 'unchanged_evidence') return fail('CONFLICT', '同一提案已驳回，请先核对新的依据。');
        if (proposal.reason === 'dedupe_conflict') return fail('CONFLICT', '同名待审提案的内容不同，请先核对原提案。');
        return fail(proposal.reason === 'inbox_full' ? 'INBOX_FULL' : 'PROPOSAL_REJECTED',
          proposal.reason === 'inbox_full' ? '演进收件箱已满，请先在面板处理待审提案' : `提案被拒：${proposal.reason || ''}`);
      }
      return {
        ok: true,
        governance: 'inbox',
        route: route.kind,
        target: route.target,
        scope: route.scope,
        proposalId: proposal.id || null,
        deduplicated: Boolean(proposal.deduplicated),
        similar,
        warnings,
        message: `已提交${scopeLabel(route.scope)}提案 #${proposal.id}，用户在天工面板收件箱批准后生效`
      };
    }

    // 项目记忆：当场生效
    const wsHash = ws.wsHash;
    recordWorkspaceMeta(wsHash, { workspaceRoot: ws.normRoot, dataDir: ctx.dataDir, now: nowMs });
    const outcome = withMemoryTransaction((db, defer) => {
      const existing = db.prepare(
        "SELECT id, status, tier FROM project_memories WHERE workspace_hash = ? AND scope = 'project_private' AND title = ? AND source_type = 'native'"
      ).get(wsHash, value.title);
      if (isHardTier(existing?.tier)) return hardTierConflict();
      let memoryId;
      let action;
      let before = null;
      let reactivated = null;
      const resaved = existing?.status === 'active' && (ctx.source || 'memory_save') === 'memory_save';
      let original;
      const reviewDueMs = computeMemoryReviewDueMs(value.type, nowMs);
      if (existing) {
        memoryId = Number(existing.id);
        const current = readMemorySnapshotInTx(db, memoryId);
        // 同名不能跨用途或宿主覆盖。明确修订应按原编号提交，而不是把标题当成授权。
        if (actor === 'model' && (existing.status === 'active' && (value.type !== current.memoryType ||
            input.hosts !== undefined && !isDeepStrictEqual([...value.hosts].sort(), [...current.hosts].sort())) ||
            existing.status === 'archived' && db.prepare(`SELECT action FROM memory_revisions WHERE memory_id=?
              AND rolled_back_ms IS NULL ORDER BY id DESC LIMIT 1`).get(memoryId)?.action === 'supersede')) {
          return titleConflictFailure(current);
        }
        action = 'update';
        original = guardMemoryEditInTx(db, memoryId, tiangongHome, nowMs);
        const applied = applyMemoryPatchInTx(db, memoryId, {
          body: value.body,
          why: value.why,
          howToApply: value.howToApply,
          ...(input.description !== undefined ? { description: value.description } : {}),
          memoryType: value.type,
          ...(input.hosts !== undefined ? { hosts: value.hosts } : {}),
          status: 'active',
          ...(reviewDueMs || existing.status === 'archived' ? { reviewDueMs } : {}),
          // 同名修订只替换入参里出现的触发器类别，保留精确指纹与原有证据
          ...(value.triggerKinds.length > 0 ? { triggers: value.triggers, triggerKinds: value.triggerKinds } : {})
        }, { now: nowMs });
        before = applied.before;
        reactivated = reactivateIdleInTx(db, before, applied.after, nowMs, value.triggerKinds.length > 0, resaved);
      } else {
        action = 'create';
        memoryId = insertMemoryRowInTx(db, {
          scope: 'project_private',
          workspaceHash: wsHash,
          sourceType: 'native',
          category: value.type,
          memoryType: value.type,
          title: value.title,
          guidance: value.body,
          description: value.description,
          why: value.why,
          howToApply: value.howToApply,
          hosts: value.hosts,
          triggers: value.triggers,
          tier: value.triggers.length > 0 ? 'T2' : 'T1',
          ...(reviewDueMs ? { reviewDueMs } : {}),
          governance: 'auto',
          sourceEvidence: {
            source: String(ctx.source || 'memory_save'),
            ...(ctx.conversationId ? { conversationId: String(ctx.conversationId) } : {})
          }
        }, { now: nowMs });
      }
      const after = persistMemoryFileInTx(db, memoryId, { tiangongHome, workspaceRoot: ws.normRoot, original, defer });
      const revisionId = insertMemoryRevisionInTx(db, {
        memoryId,
        action,
        actor,
        reason: action === 'create' ? '即时记忆写入' : '同名记忆按新内容修订',
        before,
        after,
        evidence: {
          source: String(ctx.source || 'memory_save'),
          ...(ctx.conversationId ? { conversationId: String(ctx.conversationId) } : {}),
          ...(resaved ? { resaved } : {}), ...reactivated
        },
        now: nowMs
      });
      insertMemoryEventInTx(db, {
        memoryId,
        eventType: action === 'create' ? 'created' : 'updated',
        conversationId: ctx.conversationId || '',
        workspaceHash: wsHash,
        channel: 'memory_save',
        detail: { revisionId }
      }, { now: nowMs });

      const { superseded, filesToDelete } = supersedeInTx(db, value.supersedes, after, revisionId,
        { ...ctx, actor, now: nowMs });
      return { memoryId, action, revisionId, filePath: after.filePath, superseded, filesToDelete, reactivated };
    }, { dataDir: ctx.dataDir, now: nowMs });

    if (outcome.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
    const res = outcome.value;
    if (res.ok === false) return res;
    for (const p of res.filesToDelete) removeMemoryFileOrQueue(p.path, { memoryId: p.memoryId, contentHash: p.contentHash, tiangongHome, now: nowMs });
    if (res.reactivated) flushMemoryHealthIndexes({ ...ctx, now: nowMs });
    else refreshAfterWrite({ scope: 'project_private', workspaceHash: wsHash }, ctx);
    return {
      ok: true,
      governance: 'immediate',
      route: route.kind,
      target: route.target,
      scope: 'project_private',
      id: res.memoryId,
      action: res.action,
      revisionId: res.revisionId,
      filePath: res.filePath,
      superseded: res.superseded,
      similar: similar.filter((s) => s.id !== res.memoryId),
      warnings,
      message: res.action === 'create'
        ? `已记到项目记忆 #${res.memoryId}（当场生效，可在天工面板撤销）`
        : `同名项目记忆 #${res.memoryId} 已按新内容修订（可在天工面板撤销）`
    };
  } catch (err) {
    return fail('INTERNAL_ERROR', `写入记忆失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// memory_update / memory_forget
// =============================================================================

function loadMemoryOrFail(id, ctx) {
  const numId = Math.trunc(Number(id));
  if (!Number.isInteger(numId) || numId <= 0) return { error: fail('INVALID_PARAMS', 'id 必须为正整数') };
  const list = listProjectMemories({ dataDir: ctx.dataDir, ids: [numId] });
  const mem = list[0];
  if (!mem) return { error: fail('NOT_FOUND', `未找到记忆 #${numId}`) };
  if (mem.sourceType === 'external') {
    return { error: fail('READ_ONLY', `#${numId} 是外部导入的只读记忆，需先在天工面板「转为天工记忆」后再修订`) };
  }
  return { mem };
}

function proposeMemoryChange(mem, { action, patch = {}, reason }, ctx) {
  const sharedVersion = sharedEditVersion(mem);
  if (mem.scope === 'project_shared' && !sharedVersion) {
    return fail('CONFLICT', '共享经验尚未核实原件，请先在天工面板同步仓库，核对最新内容后再提议。');
  }
  const proposal = createInboxProposal({
    targetKind: 'memory_update',
    workspaceHash: mem.workspaceHash || '',
    title: `${action === 'forget' ? '删除' : '修订'}${scopeLabel(mem.scope)} #${mem.id}：${redactCredentials(mem.title).text}`.slice(0, 120),
    rationale: reason,
    evidence: {
      source: String(ctx.source || `memory_${action}`),
      memoryId: mem.id,
      ...(sharedVersion ? { sharedVersion } : {}),
      ...(ctx.conversationId ? { conversationId: String(ctx.conversationId) } : {})
    },
    draftPayload: { memoryId: mem.id, action, patch, reason },
    dedupeKey: `memory_update:${mem.id}:${action}:${computeMemoryContentHash(JSON.stringify(patch))}` +
      (sharedVersion ? ':' + sharedVersion : '')
  }, { dataDir: ctx.dataDir, now: nowOf(ctx.now) });
  if (proposal.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
  if (proposal.reason === 'unchanged_evidence') return fail('CONFLICT', '同一修订已驳回，请先核对新的依据。');
  if (proposal.reason === 'dedupe_conflict') return fail('CONFLICT', '已有不同的待审修订，请先核对原提案。');
  if (proposal.rejected) return fail('INBOX_FULL', '演进收件箱已满，请先在面板处理待审提案');
  return {
    ok: true,
    governance: 'inbox',
    id: mem.id,
    proposalId: proposal.id || null,
    message: `${scopeLabel(mem.scope)}的${action === 'forget' ? '删除' : '修订'}已提交为提案 #${proposal.id}，批准后生效`
  };
}

/**
 * 按补丁修订一条记忆并写修订历史（事务内：补丁 -> 重写文件 -> 修订记录 -> 账本），供即时修订与审批落地共用
 */
const REVIEW_CONTENT_KEYS = Object.freeze(['title', 'body', 'why', 'howToApply', 'description', 'memoryType']);

/**
 * 修订 project、reference 类记忆的内容时刷新复核日期（补丁已显式给出复核日期时以补丁为准，如回滚恢复快照）
 */
function withReviewDue(db, memoryId, patch, nowMs) {
  if (!patch || patch.reviewDueMs !== undefined) return patch;
  if (!REVIEW_CONTENT_KEYS.some((k) => patch[k] !== undefined)) return patch;
  const type = patch.memoryType || readMemorySnapshotInTx(db, memoryId)?.memoryType;
  const due = computeMemoryReviewDueMs(type, nowMs);
  return due ? { ...patch, reviewDueMs: due } : patch;
}

const isHardTier = tier => tier === 'T3' || tier === 'T4';
const hardTierConflict = () => fail('CONFLICT', '请先在演进与记忆中撤销或降级硬约束，再修改这条记忆');

// 旧的单条撤销不能越过仍生效的复审，例如通过撤销最初的「创建」删去刚拆分的母本。
function newerReviewInTx(db, id, revisionId) {
  return revisionId && db.prepare(
    "SELECT 1 FROM memory_revisions WHERE memory_id=? AND id>? AND action='review' AND rolled_back_ms IS NULL LIMIT 1"
  ).get(id, revisionId);
}

// 允许先撤销较新的修订再回退，但不可跳过仍生效的后续内容、人工编辑或作用域变化。
function rollbackMatches(db, id, revisionId, ctx) {
  if (!revisionId) return true;
  const snap = readMemorySnapshotInTx(db, id);
  if (!snap) return true; // 调用者按原语义返回 NOT_FOUND
  const row = db.prepare('SELECT before_json,after_json FROM memory_revisions WHERE id=? AND memory_id=?').get(revisionId, id);
  const expected = revisionJson(row?.after_json), before = revisionJson(row?.before_json);
  return expected.id === id && ['title','body','why','howToApply','description','memoryType','status','scope',
    'workspaceHash','tier','pinned','hosts','duplicateOf','reviewDueMs','triggers'].every(k =>
    !Object.hasOwn(expected, k) || isDeepStrictEqual(expected[k], snap[k]) ||
      ['pinned', 'tier', 'duplicateOf'].includes(k) && isDeepStrictEqual(before[k], expected[k])) &&
    isMemoryHealthFileCurrent(db, snap, ctx, true);
}

const reviewConflict = () => fail('CONFLICT', '该记忆已参与后续复审，不能单独撤销旧版本');

export function applyMemoryPatch(memoryId, patch, {
  reason = '', actor = 'model', source = '', conversationId = '', rollbackOf = 0, reactivation = null, approvalId = 0
} = {}, ctx = {}) {
  const nowMs = nowOf(ctx.now);
  const tiangongHome = homeOf(ctx);
  let scope = '';
  let wsHash = '';
  const effectivePatch = patch?.status === 'archived' ? { ...patch, filePath: '', contentHash: '' } : patch;
  const outcome = withMemoryTransaction((db, defer) => {
    if (newerReviewInTx(db, memoryId, rollbackOf)) return reviewConflict();
    if (approvalId) checkMemoryBase(db, approvalId, readMemorySnapshotInTx(db, memoryId), ctx);
    const currentTier = db.prepare('SELECT tier FROM project_memories WHERE id=?').get(memoryId)?.tier;
    if (ctx.sharedVersion && sharedEditVersion(readMemorySnapshotInTx(db, memoryId) || {}) !== ctx.sharedVersion) {
      return fail('CONFLICT', '共享原件已发生变化，请先同步再核对');
    }
    const metadataOnly = Object.keys(patch).every(k => ['pinned', 'duplicateOf'].includes(k));
    if (isHardTier(patch.tier) || (isHardTier(currentTier) && !metadataOnly)) return hardTierConflict();
    // 改了唯一键里的字段（标题等）时先查重：撞上另一条记忆就整体不写（含撤销修订的「已撤销」标记），返回可读的冲突
    if (['title', 'scope', 'workspaceHash', 'externalRef'].some((k) => effectivePatch?.[k] !== undefined)) {
      const owner = findMemoryUniqueKeyOwnerInTx(db, {
        memoryId,
        title: effectivePatch.title,
        scope: effectivePatch.scope,
        workspaceHash: effectivePatch.workspaceHash,
        externalRef: effectivePatch.externalRef
      });
      if (owner) return { ok: false, code: 'CONFLICT', owner };
    }
    if (!rollbackMatches(db, memoryId, rollbackOf, ctx)) return fail('CONFLICT', '较新修订仍生效，请先核对或撤销较新的内容');
    if (reactivation) {
      // 撤销同名重记会恢复原送达状态，不能覆盖其后的修订或尚未对账的手改。
      const current = readMemorySnapshotInTx(db, memoryId);
      if (!current) return { ok: false, code: 'NOT_FOUND' };
      // 命中由 Hook 单独累计，既不属于本次重记的内容，也不能因撤销而丢失。
      const expected = { ...reactivation.after, hitCount: current.hitCount, lastHitMs: current.lastHitMs };
      if (!isDeepStrictEqual(current, expected) || !isMemoryHealthFileCurrent(db, current, ctx, true)) {
        return fail('CONFLICT', '重记后内容或送达状态已变化，请先核对当前版本');
      }
    }
    // 重记撤销仅在空路径恢复文件或按已核实的原哈希清理，不再把途中的手改作为新版本对账后删除。
    const original = reactivation?.evidence.reactivatedArchiveId ? null : guardMemoryEditInTx(db, memoryId, tiangongHome, nowMs);
    // 置顶和重复标记不会恢复手删的正文。撤下硬档至下一次文件对账之间也保留原件缺失的事实。
    if (metadataOnly && !original) {
      const row = readMemorySnapshotInTx(db, memoryId);
      if (row?.sourceType === 'native' && row.scope !== 'project_shared' && row.filePath) {
        return fail('CONFLICT', '原记忆文件已缺失，请先同步或恢复文件');
      }
    }
    if (rollbackOf) {
      // 先确认记忆还在再标记：返回失败时事务照常提交，标记不能先于「找不到」落库
      if (!readMemorySnapshotInTx(db, memoryId)) return { ok: false, code: 'NOT_FOUND' };
      if (!markRevisionRolledBackInTx(db, rollbackOf, nowMs)) return { ok: false, code: 'ALREADY_ROLLED_BACK' };
    }
    const applied = applyMemoryPatchInTx(db, memoryId, withReviewDue(db, memoryId, effectivePatch, nowMs), { now: nowMs });
    if (!applied) return { ok: false, code: 'NOT_FOUND' };
    const reactivated = rollbackOf ? null :
      reactivateIdleInTx(db, applied.before, applied.after, nowMs, Array.isArray(patch.triggers));
    if (reactivation) {
      writeMemoryHealthInTx(db, applied.after, reactivation.before, { now: nowMs });
      restoreSnapshotExtrasInTx(db, reactivation.before);
      // 同名新增和审批还会合并代码锚点。已在锁内核对完整快照，恢复时不能留下提案引入的锚点。
      if (!isDeepStrictEqual(applied.after.codeAnchors, reactivation.before.codeAnchors)) {
        db.prepare('UPDATE project_memories SET code_anchors_json = ? WHERE id = ?')
          .run(JSON.stringify(reactivation.before.codeAnchors), memoryId);
      }
    }
    scope = applied.after.scope;
    wsHash = applied.after.workspaceHash;
    const meta = wsHash ? readWorkspaceMeta(wsHash, { dataDir: ctx.dataDir }) : null;
    const after = isHardTier(currentTier) ? readMemorySnapshotInTx(db, memoryId) :
      persistMemoryFileInTx(db, memoryId, { tiangongHome, workspaceRoot: meta?.workspaceRoot || '', original, defer });
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId,
      action: 'update',
      actor,
      reason,
      before: applied.before,
      after,
      evidence: {
        source: source || 'memory_update', ...(conversationId ? { conversationId } : {}),
        ...(approvalId ? { proposalId: approvalId } : {}),
        ...(!rollbackOf && patch.tier && actor === 'panel' ? { manualTier: patch.tier } : {}),
        ...reactivated,
        ...(reactivation?.evidence.reactivatedArchiveId ? { rollbackOf, reactivatedArchiveId: reactivation.evidence.reactivatedArchiveId } : {}),
        ...(reactivation?.evidence.reactivatedIdleId ? {
          rollbackOf, reactivatedIdleId: reactivation.evidence.reactivatedIdleId, resaved: after.tier !== 'T0'
        } : {})
      },
      now: nowMs
    });
    insertMemoryEventInTx(db, {
      memoryId,
      eventType: 'updated',
      conversationId,
      workspaceHash: wsHash,
      channel: source || 'memory_update',
      detail: { revisionId, reason }
    }, { now: nowMs });
    if (approvalId) approvePendingInTx(db, approvalId, nowMs);
    return { ok: true, revisionId, filePath: after.filePath, before: applied.before, after, contentHash: original?.contentHash, reactivated };
  }, { dataDir: ctx.dataDir, now: nowMs });
  if (outcome.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
  const res = outcome.value;
  if (!res.ok) return res.owner ? titleConflictFailure(res.owner) : fail(res.code || 'UPDATE_FAILED', res.message || '修订失败');
  if (reactivation || res.reactivated) {
    if (res.after.status === 'archived') finishMemoryHealthArchive(res.before, ctx);
    flushMemoryHealthIndexes({ ...ctx, now: nowMs });
    return { ok: true, revisionId: res.revisionId, filePath: res.filePath };
  }
  if (res.contentHash && res.before?.filePath && (!res.after?.filePath || resolve(res.before.filePath) !== resolve(res.after.filePath))) {
    removeMemoryFileOrQueue(res.before.filePath, { memoryId, tiangongHome, now: nowMs, contentHash: res.contentHash });
  }
  refreshAfterWrite({ scope, workspaceHash: wsHash }, ctx);
  return { ok: true, revisionId: res.revisionId, filePath: res.filePath };
}

/**
 * 删除一条记忆（事务内：快照 -> 删行 -> 修订记录；提交后删文件并刷新索引），供即时删除与审批落地共用
 */
export function applyMemoryForget(memoryId, {
  reason = '', actor = 'model', source = '', conversationId = '', action = 'forget', rollbackOf = 0, approvalId = 0
} = {}, ctx = {}) {
  const nowMs = nowOf(ctx.now);
  const tiangongHome = homeOf(ctx);
  const outcome = withMemoryTransaction((db) => {
    if (newerReviewInTx(db, memoryId, rollbackOf)) return reviewConflict();
    if (approvalId) checkMemoryBase(db, approvalId, readMemorySnapshotInTx(db, memoryId), ctx);
    const original = guardMemoryEditInTx(db, memoryId, tiangongHome, nowMs, { mustBeMissing: actor === 'file' && source === 'reconcile' });
    if (!rollbackMatches(db, memoryId, rollbackOf, ctx)) return fail('CONFLICT', '较新修订仍生效，不能撤销创建');
    const before = readMemorySnapshotInTx(db, memoryId);
    if (!before) return { ok: false, code: 'NOT_FOUND' };
    if (isHardTier(before.tier)) return hardTierConflict();
    if (ctx.sharedVersion && sharedEditVersion(before) !== ctx.sharedVersion) {
      return fail('CONFLICT', '共享原件已发生变化，请先同步再核对');
    }
    if (rollbackOf && !markRevisionRolledBackInTx(db, rollbackOf, nowMs)) return { ok: false, code: 'ALREADY_ROLLED_BACK' };
    deleteMemoryRowInTx(db, memoryId);
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId,
      action,
      actor,
      reason,
      before,
      after: null,
      evidence: {
        source: source || 'memory_forget', ...(conversationId ? { conversationId } : {}),
        ...(approvalId ? { proposalId: approvalId } : {})
      },
      now: nowMs
    });
    insertMemoryEventInTx(db, {
      memoryId,
      eventType: 'forgotten',
      conversationId,
      workspaceHash: before.workspaceHash,
      channel: source || 'memory_forget',
      detail: { revisionId, reason }
    }, { now: nowMs });
    if (approvalId) approvePendingInTx(db, approvalId, nowMs);
    return { ok: true, revisionId, before, contentHash: original?.contentHash };
  }, { dataDir: ctx.dataDir, now: nowMs });
  if (outcome.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
  const res = outcome.value;
  if (!res.ok) return fail(res.code || 'FORGET_FAILED', res.message || '删除失败');
  // 文件被占用删不掉时记入待删清单，由对账重试；对账也不会把它当成手工新增的记忆复活
  if (res.before.filePath && res.contentHash) removeMemoryFileOrQueue(res.before.filePath, { memoryId, tiangongHome, now: nowMs, contentHash: res.contentHash });
  refreshAfterWrite({ scope: res.before.scope, workspaceHash: res.before.workspaceHash }, ctx);
  return { ok: true, revisionId: res.revisionId, before: res.before };
}

// =============================================================================
// 删不掉的记忆文件：待删清单（<天工目录>/state/pending-memory-file-deletes.json），对账时重试
// =============================================================================

const PENDING_DELETES_FILE = 'pending-memory-file-deletes.json';
const MAX_PENDING_DELETES = 500;

function pendingDeletesPath(tiangongHome) {
  return join(tiangongHome, 'state', PENDING_DELETES_FILE);
}

function readPendingDeletes(tiangongHome) {
  try {
    const p = pendingDeletesPath(tiangongHome);
    if (!existsSync(p)) return [];
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed?.items) ? parsed.items.filter((x) => x && typeof x.path === 'string') : [];
  } catch {
    return [];
  }
}

function writePendingDeletes(tiangongHome, items) {
  try {
    const p = pendingDeletesPath(tiangongHome);
    if (items.length === 0) {
      if (existsSync(p)) atomicWriteFileSync(p, '{"items":[]}\n');
      return;
    }
    atomicWriteFileSync(p, `${JSON.stringify({ items: items.slice(-MAX_PENDING_DELETES) }, null, 2)}\n`);
  } catch {
    // 待删清单写不进时由对账按修订历史识别并补删
  }
}

/**
 * 删除记忆文件；删不掉（被编辑器或杀毒软件占用等）时记入待删清单（连同当时原始字节的哈希），返回 { ok, queued }。
 * 哈希按原始字节算：文件带 BOM、超出解析上限时同样记得下；读不出时记空串，重试时按「对不上」处理（不删）
 */
export function removeMemoryFileOrQueue(filePath, { memoryId = 0, tiangongHome, now = Date.now(), contentHash = '' } = {}) {
  const res = deleteMemoryFile(filePath, { tiangongHome, expectedHash: contentHash });
  if (res.ok || res.reason !== 'delete_failed') return { ok: res.ok, queued: false };
  try {
    withFileLockSync(`${pendingDeletesPath(tiangongHome)}.lock`, () => {
      const items = readPendingDeletes(tiangongHome).filter((x) => pathKey(x.path) !== pathKey(filePath));
      items.push({ path: filePath, memoryId: Math.trunc(Number(memoryId)) || 0, contentHash, at: nowOf(now) });
      writePendingDeletes(tiangongHome, items);
    }, { timeoutMs: 1000, staleMs: 10000 });
  } catch {
    // 记不进清单时由对账按修订历史识别
  }
  return { ok: false, queued: true };
}

/**
 * 重试待删清单里的记忆文件：删掉的移出清单。只删「原始字节与记入清单时完全一致」的文件；以下情况只移出清单、不删，
 * 交给对账按手工新增处理：路径又被在用的记忆引用（如撤销删除按原编号恢复后写回同一路径）；文件之后被改过（含以带 BOM 的
 * UTF-8 另存、改得超出解析上限）；当前字节读不出或超过上限、记入清单时没记下哈希（算不出就不删）。
 * 返回 { retried, deleted, remaining, released, ran, queuedKeys }：ran 为 false 表示没取到清单锁、本次没有处理；
 * queuedKeys 为本次核对后仍留在清单里的路径（删除时又被占用），对账本轮跳过它们
 */
export function retryPendingMemoryFileDeletes(ctx = {}, { referencedKeys = new Set() } = {}) {
  const tiangongHome = homeOf(ctx);
  const out = { retried: 0, deleted: 0, remaining: 0, released: 0, ran: false, queuedKeys: new Set() };
  try {
    withFileLockSync(`${pendingDeletesPath(tiangongHome)}.lock`, () => {
      out.ran = true;
      const items = readPendingDeletes(tiangongHome);
      if (items.length === 0) return;
      const keep = [];
      for (const item of items) {
        if (referencedKeys.has(pathKey(item.path)) || !isInsideMemoryDir(item.path, tiangongHome)) {
          out.released += 1;
          continue;
        }
        if (existsSync(item.path)) {
          const current = hashMemoryFileBytes(item.path);
          if (!item.contentHash || !current || current !== item.contentHash) {
            out.released += 1;
            continue;
          }
        }
        out.retried += 1;
        const res = deleteMemoryFile(item.path, { tiangongHome, expectedHash: item.contentHash || '' });
        if (res.ok) {
          if (res.deleted) out.deleted += 1;
        } else if (res.reason === 'delete_failed') {
          keep.push(item);
        }
      }
      out.remaining = keep.length;
      out.queuedKeys = new Set(keep.map((x) => pathKey(x.path)));
      writePendingDeletes(tiangongHome, keep);
    }, { timeoutMs: 1000, staleMs: 10000 });
  } catch {
    // 下次对账再试
  }
  return out;
}

function pendingDeleteKeys(tiangongHome) {
  return new Set(readPendingDeletes(tiangongHome).map((x) => pathKey(x.path)));
}

/**
 * 没被引用的记忆文件是不是天工删除、归档或改路径时没删掉的旧文件：路径与内容哈希都和修订快照里天工写过的一致
 * （用户改过内容的不算），且该编号已不再使用这个路径——已删除（不含「文件被手工删除」触发的删除：那时文件已不在，
 * 再出现的是用户放回来的）、已归档，或已改用别的路径
 */
function isLeftoverMemoryFile(file, parsed, history) {
  if (!history || !parsed?.id) return false;
  const key = pathKey(file);
  if (!history.files.some((f) => pathKey(f.filePath) === key && f.contentHash && f.contentHash === parsed.contentHash)) return false;
  if (!history.exists) return DELETION_ACTIONS.has(history.latestAction) && history.latestActor !== 'file';
  if (history.status === 'archived') return true;
  return Boolean(history.filePath) && pathKey(history.filePath) !== key;
}

/**
 * memory_update：项目记忆当场修订（可撤销）；全局记忆、仓库共享经验、技术栈记忆生成修订提案
 */
export function updateMemory(input = {}, ctx = {}) {
  try {
    const loaded = loadMemoryOrFail(input.id, ctx);
    if (loaded.error) return loaded.error;
    const mem = loaded.mem;
    const checked = validateMemoryPatch(input, { currentType: mem.memoryType, currentTitle: mem.title, currentBody: mem.guidance });
    if (!checked.ok) return checked;
    const { patch, reason } = checked.value;
    const issue = reminderPatchIssue(mem, patch);
    if (issue) return fail(issue.code, issue.message);
    if (mem.scope !== 'project_private') {
      return proposeMemoryChange(mem, { action: 'update', patch, reason }, ctx);
    }
    const res = applyMemoryPatch(mem.id, patch, {
      reason,
      actor: String(ctx.actor || 'model'),
      source: String(ctx.source || 'memory_update'),
      conversationId: String(ctx.conversationId || '')
    }, ctx);
    if (!res.ok) return res;
    return {
      ok: true,
      governance: 'immediate',
      id: mem.id,
      revisionId: res.revisionId,
      filePath: res.filePath,
      message: `项目记忆 #${mem.id} 已修订（可在天工面板撤销）`
    };
  } catch (err) {
    if (isUniqueTitleError(err)) return fail('CONFLICT', UNIQUE_TITLE_FALLBACK_MESSAGE);
    return fail('INTERNAL_ERROR', `修订记忆失败：${String(err?.message || err)}`);
  }
}

/**
 * memory_forget：项目记忆当场删除（修订历史保留快照，可撤销）；其余作用域生成删除提案
 */
export function forgetMemory(input = {}, ctx = {}) {
  try {
    const loaded = loadMemoryOrFail(input.id, ctx);
    if (loaded.error) return loaded.error;
    const mem = loaded.mem;
    const reason = String(input.reason ?? '').trim();
    if (Array.from(reason).length < 2) return fail('MISSING_REASON', '删除必须写明原因 reason');
    const secretLabel = detectCredentialLabel(reason);
    if (secretLabel) return fail('SECRET_DETECTED', `检测到疑似${secretLabel}（字段 reason），记忆相关入参不得包含任何密钥与凭据`, { field: 'reason' });
    if (mem.scope !== 'project_private') {
      return proposeMemoryChange(mem, { action: 'forget', reason }, ctx);
    }
    const res = applyMemoryForget(mem.id, {
      reason,
      actor: String(ctx.actor || 'model'),
      source: String(ctx.source || 'memory_forget'),
      conversationId: String(ctx.conversationId || '')
    }, ctx);
    if (!res.ok) return res;
    return {
      ok: true,
      governance: 'immediate',
      id: mem.id,
      revisionId: res.revisionId,
      message: `项目记忆 #${mem.id} 已删除（修订历史保留原文，可在天工面板撤销）`
    };
  } catch (err) {
    return fail('INTERNAL_ERROR', `删除记忆失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// memory_get / memory_search
// =============================================================================

const CONTEXT_TRIGGER_KIND_ORDER = Object.freeze({ command: 0, keyword: 1, path: 2 });

/**
 * 返回给模型的触发器（不含精确指纹）：逐条脱敏，再连同标题、正文合并识别一次（与写入、扫描同一口径）
 */
function redactTriggersForModel(m) {
  const list = (Array.isArray(m?.triggers) ? m.triggers : [])
    .filter((t) => t.kind !== 'fingerprint')
    .map((t) => ({ kind: t.kind, value: redactCredentials(String(t.value ?? '')).text }));
  const order = list.map((t, i) => i).filter((i) => list[i].kind in CONTEXT_TRIGGER_KIND_ORDER)
    .sort((a, b) => (CONTEXT_TRIGGER_KIND_ORDER[list[a].kind] - CONTEXT_TRIGGER_KIND_ORDER[list[b].kind]) || (a - b));
  const redacted = redactTriggerValuesInContext({ title: m?.title, body: m?.guidance }, order.map((i) => list[i].value));
  order.forEach((i, k) => {
    list[i].value = redacted[k];
  });
  return list;
}

/**
 * memory_get：按编号取全文（记忆文件为准，文件不可读时退回索引内容），并记一条 memory_get 送达
 */
export function getMemories(input = {}, ctx = {}) {
  try {
    const rawIds = Array.isArray(input.ids) ? input.ids : (input.id !== undefined ? [input.id] : []);
    const ids = [...new Set(rawIds.map((v) => Math.trunc(Number(v))).filter((v) => Number.isInteger(v) && v > 0))];
    if (ids.length === 0) return fail('INVALID_PARAMS', 'ids 至少包含一个正整数编号');
    if (ids.length > MAX_GET_IDS) return fail('TOO_MANY', `一次最多取 ${MAX_GET_IDS} 条`);
    const rows = listProjectMemories({ dataDir: ctx.dataDir, ids });
    // 开关可能已经关闭而数据库仍在等独占锁。面板保留原文，模型按缺失处理，不记送达。
    const disabled = rows.some(m => m.sourceType === 'external' && m.sourceEvidence?.importer === 'claude') &&
      readImportEnabledForDelivery('claude', ctx) === false;
    const visible = rows.filter(m => m.sourceType !== 'external' ||
      (m.externalState === 'active' && (m.scope !== 'project_private' || m.workspaceHash) &&
        !(disabled && m.sourceEvidence?.importer === 'claude')));
    const byId = new Map(visible.map((m) => [m.id, m]));
    const items = [];
    const missing = [];
    for (const id of ids) {
      const m = byId.get(id);
      if (!m) {
        missing.push(id);
        continue;
      }
      let body = m.guidance;
      let why = m.why;
      let howToApply = m.howToApply;
      const filePath = unsafeMemoryPath(m.filePath) ? '' : m.filePath;
      if (filePath && m.sourceType === 'native' && isInsideMemoryDir(filePath, homeOf(ctx))) {
        const file = readMemoryFile(filePath);
        if (file && file.body) {
          body = file.body;
          why = file.why || why;
          howToApply = file.howToApply || howToApply;
        }
      }
      // 送给模型前统一脱敏（与 Hook 送达同一处理）：记忆文件可能被手工写进凭据，旧库行里也可能留有原文
      const safe = redactMemoryTextFields({ title: m.title, description: m.description, body, why, howToApply });
      items.push({
        id: m.id,
        title: safe.title,
        memoryType: m.memoryType,
        scope: m.scope,
        status: m.status,
        tier: m.tier,
        health: m.health,
        hosts: m.hosts,
        description: safe.description,
        body: safe.body,
        why: safe.why,
        howToApply: safe.howToApply,
        triggers: redactTriggersForModel(m),
        filePath,
        sourceType: m.sourceType,
        ...(m.sourceType === 'external' ? { sourceRef: unsafeMemoryPath(m.externalRef) ? '' : m.externalRef, sourceState: m.externalState || 'active' } : {}),
        updatedMs: m.updatedMs
      });
    }
    if (items.length > 0) {
      // 一次返回一个批号。并发读取可能在同一毫秒写账，不能跨调用拼出一组编号。
      const readBatch = randomBytes(12).toString('hex');
      recordMemoryEvents(items.map((it) => ({
        memoryId: it.id,
        eventType: 'delivered',
        channel: 'memory_get',
        detail: { readBatch, readCount: items.length },
        conversationId: String(ctx.conversationId || ''),
        workspaceHash: byId.get(it.id)?.workspaceHash || ''
      })), { dataDir: ctx.dataDir, now: nowOf(ctx.now) });
    }
    return { ok: true, items: redactCredentialsDeep(items).value, missing };
  } catch (err) {
    return fail('INTERNAL_ERROR', `读取记忆失败：${String(err?.message || err)}`);
  }
}

/**
 * memory_search：FTS5 trigram 子串检索（不足 3 字或不可用时 LIKE 降级），覆盖天工记忆与已导入的外部记忆
 */
export function searchMemoryEntries(input = {}, ctx = {}) {
  try {
    const query = String(input.query ?? '').trim();
    if (!query) return fail('INVALID_PARAMS', 'query 不能为空');
    if (Array.from(query).length > 200) return fail('TOO_LONG', 'query 不能超过 200 字');
    const secretLabel = detectCredentialLabel(query);
    if (secretLabel) return fail('SECRET_DETECTED', `检测到疑似${secretLabel}（字段 query），记忆相关入参不得包含任何密钥与凭据`, { field: 'query' });
    let wsHash = '';
    if (input.workspaceRoot) {
      const ws = resolveWorkspace(input.workspaceRoot);
      if (ws) wsHash = ws.wsHash;
    }
    const type = String(input.type || '').trim();
    if (type && !MEMORY_TYPES.includes(type)) return fail('INVALID_TYPE', `type 必须为 ${MEMORY_TYPES.join(' / ')} 之一`);
    const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.trunc(Number(input.limit) || 8)));
    const res = searchMemories({
      dataDir: ctx.dataDir, query, workspaceHash: wsHash, memoryType: type, limit,
      excludedImporter: readImportEnabledForDelivery('claude', ctx) === false ? 'claude' : ''
    });
    return {
      ok: true,
      degradedLike: res.degradedLike,
      // 送给模型前统一脱敏（片段在取用时已先脱敏再截取）
      items: redactCredentialsDeep(res.items.map((m) => {
        const safe = redactMemoryTextFields({ title: m.title, howToApply: m.howToApply });
        return {
          id: m.id,
          title: safe.title,
          memoryType: m.memoryType,
          health: m.health,
          scope: m.scope,
          sourceType: m.sourceType,
          snippet: m.snippet,
          howToApply: safe.howToApply
        };
      })).value
    };
  } catch (err) {
    return fail('INTERNAL_ERROR', `检索记忆失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// 审批落地与回滚（供收件箱审批、面板撤销调用）
// =============================================================================

/**
 * 把已入库的记忆写成记忆文件并补修订、账本。审批与面板新增还要在同一事务里合并同名记忆，
 * 避免手改或编码冲突时已经改了库、批准了提案，却未能改写内容层。
 */
export function materializeMemoryFile(id, {
  proposalId = 0, workspaceRoot = '', actor = 'approval', reason = '', upsert, createOnly = false, supersedes = []
} = {}, ctx = {}) {
  try {
    const nowMs = nowOf(ctx.now);
    const tiangongHome = homeOf(ctx);
    let scope = '';
    let wsHash = '';
    const outcome = withMemoryTransaction((db, defer) => {
      const input = upsert ? normalizeMemoryWrite(upsert) : null;
      if (upsert && !input) return fail('INVALID_PARAMS', '记忆内容不合法');
      const owner = input && findMemoryUniqueKeyOwnerInTx(db, input);
      // 导入与批准之间可能已经有人手动保存同名记忆。先在写锁内拒绝，连手改对账也不触发。
      if (owner && (createOnly || input.evidence.source === 'evolve_report')) return titleConflictFailure(owner);
      let memoryId = input ? owner?.id : id;
      if (proposalId) checkMemoryBase(db, proposalId, memoryId && readMemorySnapshotInTx(db, memoryId), ctx);
      if (isHardTier(input?.tier) || (memoryId && isHardTier(readMemorySnapshotInTx(db, memoryId)?.tier))) return hardTierConflict();
      const original = memoryId ? guardMemoryEditInTx(db, memoryId, tiangongHome, nowMs) : null;
      const before = memoryId ? readMemorySnapshotInTx(db, memoryId) : null;
      if (input) {
        if (before && before.title !== input.title) {
          throw fileGuardError('CONFLICT', '这条记忆已手工改名，请先同步，再决定是否创建新记忆');
        }
        // 提案带触发器会附带推断的 T2，但不能据此解除手工 T0 或冲突暂停。
        if (before?.tier === 'T0') input.has.tier = false;
        memoryId = upsertNormalizedMemoryInTx(db, input, upsert.replaceTriggers, nowMs).id;
      }
      const snap = readMemorySnapshotInTx(db, memoryId);
      if (!snap) return { ok: false };
      const resaved = input && before?.status === 'active' && snap.status === 'active' && (actor === 'panel' || proposalId > 0);
      const reactivated = input && reactivateIdleInTx(db, before, snap, nowMs, input.triggers.length > 0 || upsert.replaceTriggers, resaved);
      scope = snap.scope;
      wsHash = snap.workspaceHash;
      const prevRevision = db.prepare('SELECT COUNT(*) AS c FROM memory_revisions WHERE memory_id = ?').get(memoryId);
      const after = persistMemoryFileInTx(db, memoryId, { tiangongHome, workspaceRoot, original, defer });
      const isUpdate = input ? Boolean(before) : Number(prevRevision?.c || 0) > 0;
      const revisionId = insertMemoryRevisionInTx(db, {
        memoryId,
        action: isUpdate ? 'update' : 'create',
        actor,
        reason: reason || (actor === 'panel' ? (isUpdate ? '面板编辑记忆' : '面板新增记忆') : proposalId ? `收件箱提案 #${proposalId} 已批准` : '审批通过'),
        before: isUpdate ? before : null,
        after,
        evidence: {
          ...(proposalId ? { proposalId } : {}), ...(resaved ? { resaved } : {}), ...reactivated
        },
        now: nowMs
      });
      insertMemoryEventInTx(db, {
        memoryId,
        eventType: isUpdate ? 'updated' : 'created',
        workspaceHash: wsHash,
        channel: actor,
        detail: { revisionId, ...(proposalId ? { proposalId } : {}) }
      }, { now: nowMs });
      const replaced = supersedeInTx(db, supersedes, after, revisionId, { ...ctx, actor, now: nowMs, proposalId });
      if (proposalId) approvePendingInTx(db, proposalId, nowMs);
      return { ok: true, filePath: after.filePath, id: memoryId, created: !isUpdate, updated: isUpdate, reactivated, ...replaced };
    }, { dataDir: ctx.dataDir, now: nowMs, skipIfLocked: ctx.skipIfLocked !== false });
    if (outcome.skipped) return { ...outcome, ok: false };
    if (!outcome.value?.ok) return outcome.value;
    const { reactivated, filesToDelete, ...result } = outcome.value;
    for (const p of filesToDelete) removeMemoryFileOrQueue(p.path, { memoryId: p.memoryId, contentHash: p.contentHash, tiangongHome, now: nowMs });
    if (reactivated) flushMemoryHealthIndexes({ ...ctx, now: nowMs });
    else refreshAfterWrite({ scope, workspaceHash: wsHash }, ctx);
    return result;
  } catch {
    return { ok: false };
  }
}

// 复审不能顺带吸收手改。原件必须属于该作用域，原始字节与当前索引一致。
function reviewFileOwned(snap, tiangongHome) {
  const path = snap.filePath;
  if (!isInsideMemoryDir(path, tiangongHome) || !/\.md$/i.test(path) ||
      basename(path).toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) return false;
  const dir = resolveMemoryFileDir({ scope: snap.scope, workspaceHash: snap.workspaceHash, tiangongHome });
  if (!dir || pathKey(dirname(path)) !== pathKey(dir)) return false;
  if (snap.scope === 'global') return true;
  const meta = join(dir, 'workspace.json');
  return isManagedHomePath(tiangongHome, meta) &&
    (!lstatSync(meta, { throwIfNoEntry: false }) || readWorkspaceHashInDir(dir) === snap.workspaceHash);
}

function reviewTransaction(ctx, rollback) {
  const tiangongHome = homeOf(ctx);
  const outcome = withMemoryTransaction((db, defer) => {
    const conflict = () => fileGuardError('CONFLICT', '复审涉及的记忆文件已变化、缺失或归属不符，请先同步或恢复原件');
    const io = {
      approvePendingInTx, withReviewDue,
      original(snap) {
        if (!snap.filePath) return null;
        if (!reviewFileOwned(snap, tiangongHome) || !isMemoryHealthFileCurrent(db, snap, ctx, true)) throw conflict();
        const original = readMemoryFile(snap.filePath, { includeBytes: true });
        if (original?.contentHash !== snap.contentHash) throw conflict();
        return original;
      },
      availablePath(snap) {
        return snap.filePath && reviewFileOwned(snap, tiangongHome) &&
          !reservedMemoryPath(db, snap.id, snap.filePath) && !lstatSync(snap.filePath, { throwIfNoEntry: false })
          ? snap.filePath : '';
      },
      persist(snap, original) {
        // 正文若包含格式保留标题，回读时可能被拆到其他段落。先验证可逆性，再安排写盘。
        const file = parseMemoryFile(serializeMemoryFile(redactMemoryTextFields(snapshotToFileMemory(snap))));
        if (!file.body || file.id !== snap.id || file.title !== snap.title ||
            ['body', 'why', 'howToApply'].some(k => file[k] !== snap[k].replace(/\r\n?/g, '\n').trim())) {
          throw fileGuardError('CONFLICT', '复审内容无法按原文回读，请将正文、为什么和适用条件分开填写');
        }
        const after = persistMemoryFileInTx(db, snap.id, { tiangongHome, workspaceRoot: ctx.workspaceRoot, original, defer });
        if (!reviewFileOwned(after, tiangongHome)) throw conflict();
        return after;
      }
    };
    const result = rollback ? undoReviewInTx(db, rollback, ctx, io) : approveReviewInTx(db, ctx, io);
    const check = [];
    for (const { before, after } of result.changes) {
      if (before?.filePath && before.filePath !== after?.filePath) check.push(before);
      if (after?.filePath) check.push(after);
      // 扩域和撤销也须刷新旧目录。仅用编号重查会漏掉迁出前的 MEMORY.md。
      if (before && after && before.scope !== after.scope) {
        db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(
          'memory_review_pending:' + before.scope + ':' + before.workspaceHash,
          JSON.stringify({ scope: before.scope, workspaceHash: before.workspaceHash, revisionId: result.revisionId })
        );
      }
    }
    defer(() => {
      for (const snap of check) {
        if (!reviewFileOwned(snap, tiangongHome) || hashMemoryFileBytes(snap.filePath) !== snap.contentHash) throw conflict();
      }
    }, () => {});
    return result;
  }, ctx);
  if (outcome.skipped) return fail('LOCKED', '演进库正被独占，请稍后再试');
  if (!outcome.value.ok) return outcome.value;
  const { changes, ...result } = outcome.value;
  for (const { before, after } of changes) {
    if (before?.filePath && before.filePath !== after?.filePath) finishRetiredFile(before, ctx);
  }
  return { ...result, indexPending: !flushMemoryHealthIndexes(ctx) };
}

/** 正式复审批准入口。强模型许可与草案在持有写锁时再次核验。 */
export function applyReviewOperation(options = {}) {
  try {
    const result = reviewTransaction({ ...options, now: nowOf(options.now) });
    if (result.ok) return result;
    return { ...result, reason: result.code === 'LOCKED' ? 'exclusive_lock' : 'review_conflict', error: result.message };
  } catch {
    return { ok: false, reason: 'review_unavailable', error: '无法核对复审记录，请稍后重试' };
  }
}

/** 面板明确放弃不可解码的手改。只用库内路径，核对面板显示的版本及原始备份。 */
export function discardMemoryFileEdit(id, hash, ctx = {}) {
  if (!Number.isInteger(id) || id <= 0 || !/^[0-9a-f]{16}$/.test(hash)) return fail('INVALID_PARAMS', '缺少记忆编号或原文件版本');
  const tiangongHome = homeOf(ctx);
  const now = nowOf(ctx.now);
  const outcome = withMemoryTransaction((db, defer) => {
    const original = guardMemoryEditInTx(db, id, tiangongHome, now, { discardHash: hash });
    if (!original) return fail('CONFLICT', '记忆已不存在或不允许改写');
    const snap = readMemorySnapshotInTx(db, id);
    if (snap.status === 'archived') return fail('CONFLICT', '记忆已归档，请在文件中手工恢复');
    const after = persistMemoryFileInTx(db, id, { tiangongHome, original, defer });
    return { ok: true, after };
  }, { dataDir: ctx.dataDir, now });
  if (outcome.skipped) return fail('LOCKED', '记忆库正忙，请稍后重试');
  if (!outcome.value.ok) return outcome.value;
  const { after } = outcome.value;
  clearMemoryFileIssue(tiangongHome, after.filePath, hash);
  refreshAfterWrite(after, ctx);
  return { ok: true, memoryId: id };
}

// 锚点校正只改数据库里的代码位置。撤销和反向撤销均不读取或生成正文文件，也不改内容更新时间。
function rollbackAnchorRevision(rev, ctx) {
  const now = nowOf(ctx.now);
  const outcome = withEvolutionWriteTransaction(db => {
    if (newerReviewInTx(db, rev.memoryId, rev.id)) return reviewConflict();
    const current = readMemorySnapshotInTx(db, rev.memoryId);
    if (!current) return fail('NOT_FOUND', '找不到待恢复的记忆');
    const { before, after } = rev;
    if (current.sourceType !== 'native' ||
        [before, after].some(s => !Array.isArray(s?.codeAnchors) || !s.codeAnchors.length ||
          s.id !== current.id || s.workspaceHash !== current.workspaceHash || s.scope !== current.scope ||
          s.sourceType !== current.sourceType) || !isDeepStrictEqual(current.codeAnchors, after.codeAnchors)) {
      return fail('CONFLICT', '代码锚点已变化，请先撤销较新的校正或核对当前版本');
    }
    if (!markRevisionRolledBackInTx(db, rev.id, now)) return fail('ALREADY_ROLLED_BACK', '该修订已撤销');
    db.prepare('UPDATE project_memories SET code_anchors_json = ? WHERE id = ?')
      .run(JSON.stringify(before.codeAnchors), current.id);
    const reason = '撤销锚点校正 #' + rev.id;
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId: current.id, actor: ctx.actor || 'panel', action: 'anchor_rollback', reason,
      before: current, after: { ...current, codeAnchors: before.codeAnchors }, evidence: { rollbackOf: rev.id }, now
    });
    insertMemoryEventInTx(db, {
      memoryId: current.id, eventType: 'updated', workspaceHash: current.workspaceHash, channel: 'rollback',
      detail: { action: 'anchor_rollback', rollbackOf: rev.id, revisionId, reason }
    }, { now });
    return { ok: true, memoryId: current.id, revisionId };
  }, { dataDir: ctx.dataDir, now });
  return outcome.skipped ? fail('LOCKED', '演进库正被独占，请稍后再试') : outcome.value;
}

// 健康修订只拥有送达层及本次归档。不能用旧正文覆盖后续手工编辑，也不能改写未关联文件的记忆。
function rollbackHealthRevision(rev, ctx) {
  const now = nowOf(ctx.now);
  const home = homeOf(ctx);
  const target = rev.before, expected = rev.after;
  const conflict = () => fail('CONFLICT', '送达状态已变化，请先撤销较新的调整或核对当前版本');
  const outcome = withMemoryTransaction((db, defer) => {
    if (newerReviewInTx(db, rev.memoryId, rev.id)) return reviewConflict();
    const current = readMemorySnapshotInTx(db, rev.memoryId);
    if (!current) return fail('NOT_FOUND', '找不到待恢复的记忆');
    if (!expected || !target || target.id !== current.id || expected.id !== current.id ||
        current.sourceType !== 'native' ||
        ['scope', 'workspaceHash', 'tier', 'health', 'rankScore', 'status'].some(k => current[k] !== expected[k])) return conflict();
    // 同名重记后再次降级或归档时，字段值可能恰好相同，但旧周期的撤销不再适用。
    if (db.prepare(`
      SELECT 1 FROM memory_revisions WHERE memory_id = ? AND id > ? AND rolled_back_ms IS NULL
      AND action = 'update' AND (json_extract(evidence_json, '$.reactivatedArchiveId') IS NOT NULL
        OR json_extract(evidence_json, '$.reactivatedIdleId') IS NOT NULL AND json_extract(evidence_json, '$.resaved') = 1
        OR json_extract(evidence_json, '$.manualTier') IS NOT NULL)
      AND json_extract(after_json, '$.status') = 'active' LIMIT 1
    `).get(current.id, rev.id)) return conflict();
    const changedTriggers = !isDeepStrictEqual(target.triggers, expected.triggers);
    if (changedTriggers && !isDeepStrictEqual(current.triggers, expected.triggers)) return conflict();
    const archiving = target.status === 'archived' && current.status !== 'archived';
    if (archiving && (current.pinned || !isMemoryHealthFileCurrent(db, current, ctx, true))) return conflict();
    if (!markRevisionRolledBackInTx(db, rev.id, now)) return fail('ALREADY_ROLLED_BACK', '该修订已撤销');
    const difference = (a, b) => a.filter(t => !b.some(other => t.kind === other.kind && t.value === other.value));
    let after = writeMemoryHealthInTx(db, current, {
      ...target,
      addedTriggers: difference(target.triggers, expected.triggers),
      removedTriggers: difference(expected.triggers, target.triggers)
    }, { now, restore: true });
    if (current.status === 'archived' && target.status !== 'archived' && target.filePath) {
      // 空闲时复用原路径，被手工占用则由原子写入逻辑分配新路径。
      const path = target.filePath;
      let original;
      if (target.scope !== 'project_shared' && isInsideMemoryDir(path, home) && !reservedMemoryPath(db, current.id, path)) {
        const present = lstatSync(path, { throwIfNoEntry: false });
        if (present) original = readMemoryFile(path, { includeBytes: true });
        if (!present || (original && !original.encodingBlocked && original.contentHash === target.contentHash)) {
          db.prepare('UPDATE project_memories SET file_path = ? WHERE id = ?').run(path, current.id);
        } else original = null;
      }
      const meta = readWorkspaceMeta(current.workspaceHash, { dataDir: ctx.dataDir });
      after = persistMemoryFileInTx(db, current.id, {
        tiangongHome: home, workspaceRoot: meta?.workspaceRoot || '', original, defer
      });
    }
    const reason = '撤销送达调整 #' + rev.id;
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId: current.id, actor: ctx.actor || 'panel', action: 'health_rollback', reason,
      before: current, after, evidence: { rollbackOf: rev.id }, now
    });
    insertMemoryEventInTx(db, {
      memoryId: current.id, eventType: current.status === 'archived' ? 'restored' : 'updated',
      workspaceHash: current.workspaceHash, channel: 'rollback', detail: { rollbackOf: rev.id, revisionId, reason }
    }, { now });
    return { ok: true, memoryId: current.id, revisionId, archiveFile: archiving ? current : null,
      ...(target.filePath && target.filePath !== after.filePath ? { relocatedFrom: target.filePath } : {}) };
  }, { dataDir: ctx.dataDir, now });
  if (outcome.skipped) return fail('LOCKED', '演进库正被独占，请稍后再试');
  const { archiveFile, ...result } = outcome.value;
  if (!result.ok) return result;
  if (archiveFile) finishMemoryHealthArchive(archiveFile, ctx);
  return { ...result, indexPending: !flushMemoryHealthIndexes(ctx) };
}

/**
 * 回滚一条修订（面板撤销）：创建 -> 删除；删除 -> 按原编号恢复；其余 -> 恢复为修订前快照。回滚本身也写修订
 */
export function rollbackMemoryRevision(revisionId, ctx = {}) {
  try {
    const rev = getMemoryRevision(revisionId, { dataDir: ctx.dataDir });
    if (!rev) return fail('NOT_FOUND', `未找到修订 #${revisionId}`);
    if (rev.rolledBackMs) return fail('ALREADY_ROLLED_BACK', `修订 #${revisionId} 已撤销过`);
    if (rev.action === 'review' || rev.evidence?.replacementRevisionId && rev.action !== 'review_rollback') return reviewTransaction({ ...ctx, now: nowOf(ctx.now) }, rev);
    if (rev.action === 'review_rollback') return fail('NOT_REVERSIBLE', '已撤销的复审需要重新提案并核对当前版本');
    if (['tier_change', 'tier_rollback', 'guard_narrow'].includes(rev.action)) {
      const result = rollbackTierChange(rev, ctx, isMemoryHealthFileCurrent);
      if (!result.ok) return fail('CONFLICT', result.error);
      return { ...result, indexPending: !flushMemoryHealthIndexes(ctx) };
    }
    if (['rule_patch', 'rule_patch_undo'].includes(rev.action)) {
      return fail('RULE_PATCH', '请从规则补丁记录撤销，需同时核对文件与缓存状态');
    }
    // 早期校正曾使用通用 update 动作，不能落入下方整条记忆的内容回滚。
    if (rev.action === 'anchor_adjust' || rev.action === 'anchor_rollback' ||
        (rev.action === 'update' && rev.actor === 'auto' &&
          !isDeepStrictEqual(rev.before?.codeAnchors, rev.after?.codeAnchors))) return rollbackAnchorRevision(rev, ctx);
    if (rev.action === 'health_adjust' || rev.action === 'health_rollback') return rollbackHealthRevision(rev, ctx);
    const current = listProjectMemories({ dataDir: ctx.dataDir, ids: [rev.memoryId] })[0] || null;
    if (current?.sourceType === 'external' || rev.actor === 'import') {
      return fail('READ_ONLY', '外部记忆跟随来源文件，不能撤销导入修订；需要修改时先「转为天工记忆」');
    }
    if (rev.action === 'convert') {
      return fail('NOT_REVERSIBLE', '「转为天工记忆」不能撤销；不再需要时可直接删除这条天工记忆');
    }
    const actor = String(ctx.actor || 'panel');
    const reason = `撤销修订 #${rev.id}（${rev.action}）`;
    const nowMs = nowOf(ctx.now);
    const tiangongHome = homeOf(ctx);
    let res;
    if (!rev.before) {
      res = applyMemoryForget(rev.memoryId, { reason, actor, source: 'rollback', rollbackOf: rev.id }, ctx);
    } else if (!rev.after) {
      const snap = rev.before;
      const meta = snap.workspaceHash ? readWorkspaceMeta(snap.workspaceHash, { dataDir: ctx.dataDir }) : null;
      const outcome = withMemoryTransaction((db, defer) => {
        if (newerReviewInTx(db, snap.id, rev.id)) return reviewConflict();
        if (readMemorySnapshotInTx(db, snap.id)) return { ok: false, code: 'CONFLICT' };
        // 按作用域与标题查重：同名记忆已占了唯一键时整体不写（不标记已撤销），返回是哪条记忆占用、怎么处理
        const owner = findMemoryUniqueKeyOwnerInTx(db, { workspaceHash: snap.workspaceHash, scope: snap.scope, title: snap.title, externalRef: '' });
        if (owner) return { ok: false, code: 'CONFLICT', owner };
        if (!markRevisionRolledBackInTx(db, rev.id, nowMs)) return { ok: false, code: 'ALREADY_ROLLED_BACK' };
        // 原路径已被改写、被另一行占用或改成链接时，改用新文件名。待删清单里的原版本可以原地恢复。
        let original = null;
        let filePath = '';
        if (snap.status !== 'archived' && snap.filePath && isInsideMemoryDir(snap.filePath, tiangongHome) &&
            !reservedMemoryPath(db, snap.id, snap.filePath)) {
          if (!lstatSync(snap.filePath, { throwIfNoEntry: false })) filePath = snap.filePath;
          else {
            const file = readMemoryFile(snap.filePath, { includeBytes: true });
            if (file && !file.encodingBlocked && file.contentHash === snap.contentHash) {
              original = file;
              filePath = snap.filePath;
            }
          }
        }
        // 按原编号恢复，快照里的创建时间、治理方式、命中、健康、置信度、来源证据等原样写回
        // （旧版本的快照没有这些字段时：治理方式按经审批入库处理，其余取默认值）
        insertMemoryRowInTx(db, {
          scope: snap.scope,
          filePath,
          workspaceHash: snap.workspaceHash,
          stackTag: snap.stackTag,
          sourceType: 'native',
          category: snap.category || snap.memoryType,
          memoryType: snap.memoryType,
          title: snap.title,
          guidance: snap.body,
          description: snap.description,
          why: snap.why,
          howToApply: snap.howToApply,
          hosts: snap.hosts,
          triggers: snap.triggers,
          status: snap.status,
          tier: snap.tier,
          pinned: snap.pinned,
          reviewDueMs: snap.reviewDueMs,
          governance: snap.governance || 'approved',
          ...(Number(snap.createdMs) > 0 ? { createdMs: snap.createdMs } : {}),
          ...(snap.hitCount !== undefined ? { hitCount: snap.hitCount } : {}),
          ...(snap.lastHitMs !== undefined && snap.lastHitMs !== null ? { lastHitMs: snap.lastHitMs } : {}),
          ...(snap.health ? { health: snap.health } : {}),
          ...(snap.confidence !== undefined ? { confidence: snap.confidence } : {}),
          ...(snap.sourceEvidence ? { sourceEvidence: snap.sourceEvidence } : {}),
          ...(Array.isArray(snap.codeAnchors) ? { codeAnchors: snap.codeAnchors } : {})
        }, { now: nowMs, restoreId: snap.id });
        restoreSnapshotExtrasInTx(db, snap);
        const after = snap.status === 'archived'
          ? readMemorySnapshotInTx(db, snap.id)
          : persistMemoryFileInTx(db, snap.id, { tiangongHome, workspaceRoot: meta?.workspaceRoot || '', original, defer });
        const revisionIdNew = insertMemoryRevisionInTx(db, {
          memoryId: snap.id, action: 'restore', actor, reason, before: null, after, evidence: { rollbackOf: rev.id }, now: nowMs
        });
        insertMemoryEventInTx(db, {
          memoryId: snap.id, eventType: 'restored', workspaceHash: snap.workspaceHash, channel: 'rollback', detail: { rollbackOf: rev.id }
        }, { now: nowMs });
        return { ok: true, revisionId: revisionIdNew, relocatedFrom: snap.filePath && after.filePath !== snap.filePath ? snap.filePath : '' };
      }, { dataDir: ctx.dataDir, now: nowMs });
      if (outcome.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
      res = outcome.value.ok
        ? outcome.value
        : (outcome.value.owner
            ? titleConflictFailure(outcome.value.owner, { restoringId: snap.id })
            : fail(outcome.value.code || 'RESTORE_FAILED', outcome.value.message || (outcome.value.code === 'CONFLICT' ? `编号 #${snap.id} 已被一条在用的记忆占用，无法按原编号恢复` : '恢复失败')));
      if (res.ok) refreshAfterWrite({ scope: snap.scope, workspaceHash: snap.workspaceHash }, ctx);
    } else {
      const b = rev.before;
      const reactivation = rev.evidence.reactivatedArchiveId || rev.evidence.reactivatedIdleId ? rev : null;
      res = applyMemoryPatch(rev.memoryId, {
        title: b.title,
        body: b.body,
        why: b.why,
        howToApply: b.howToApply,
        description: b.description,
        memoryType: b.memoryType,
        status: b.status,
        ...(b.tier !== rev.after.tier || reactivation ? { tier: b.tier } : {}),
        ...(b.pinned !== rev.after.pinned ? { pinned: b.pinned } : {}),
        hosts: b.hosts,
        triggers: b.triggers,
        reviewDueMs: b.reviewDueMs,
        ...(reactivation ? {
          category: b.category, stackTag: b.stackTag, governance: b.governance, sourceEvidence: b.sourceEvidence
        } : {}),
        ...(!isDeepStrictEqual(b.duplicateOf, rev.after.duplicateOf) ? { duplicateOf: b.duplicateOf || null } : {})
      }, {
        reason, actor, source: 'rollback', rollbackOf: rev.id,
        reactivation
      }, ctx);
    }
    // 「已撤销」标记与恢复写入在同一个事务里：中途失败不会留下「已恢复却没标记」的修订，也挡住重复撤销
    if (!res.ok) return res.code === 'ALREADY_ROLLED_BACK' ? fail('ALREADY_ROLLED_BACK', `修订 #${revisionId} 已撤销过`) : res;
    return { ok: true, memoryId: rev.memoryId, revisionId: res.revisionId || null,
      ...(res.relocatedFrom ? { relocatedFrom: res.relocatedFrom } : {}) };
  } catch (err) {
    if (isUniqueTitleError(err)) return fail('CONFLICT', UNIQUE_TITLE_FALLBACK_MESSAGE);
    return fail('INTERNAL_ERROR', `撤销修订失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// 「与外部来源重复」标注（§8.3 合并；本机迁移把天工条目与外部笔记的某一节标为重复）
// =============================================================================

/**
 * 标注或清除一条天工记忆与外部来源重复：target 为 { memoryId }（外部记忆）或 { filePath, section? }（某个文件的某一节），
 * 传 null 清除。只改标注、不改正文与送达；写修订历史，可撤销
 */
export function markMemoryDuplicate(input = {}, ctx = {}) {
  try {
    const id = Math.trunc(Number(input.id));
    if (!Number.isInteger(id) || id <= 0) return fail('INVALID_PARAMS', 'id 必须为正整数');
    const mem = listProjectMemories({ dataDir: ctx.dataDir, ids: [id] })[0];
    if (!mem) return fail('NOT_FOUND', `未找到记忆 #${id}`);
    if (mem.sourceType === 'external') return fail('READ_ONLY', '外部记忆本身不做重复标注；请标注对应的天工记忆');
    let duplicateOf = null;
    if (input.target) {
      const t = input.target;
      const memoryId = Math.trunc(Number(t.memoryId));
      if (Number.isInteger(memoryId) && memoryId > 0) {
        const ext = listProjectMemories({ dataDir: ctx.dataDir, ids: [memoryId] })[0];
        if (!ext) return fail('NOT_FOUND', `未找到外部记忆 #${memoryId}`);
        if (ext.sourceType !== 'external') return fail('NOT_EXTERNAL', `#${memoryId} 不是外部记忆`);
        duplicateOf = { memoryId, ...(t.note ? { note: String(t.note) } : {}) };
      } else {
        const filePath = String(t.filePath || '').trim();
        if (!filePath || !/^(?:[A-Za-z]:[\\/]|\/|~[\\/])/.test(filePath)) {
          return fail('INVALID_PARAMS', 'target 需要 memoryId，或绝对路径 filePath（可带 section）');
        }
        duplicateOf = {
          filePath,
          ...(t.section ? { section: String(t.section) } : {}),
          ...(t.note ? { note: String(t.note) } : {})
        };
      }
      duplicateOf.markedAt = nowOf(ctx.now);
      duplicateOf.actor = String(ctx.actor || 'panel');
    }
    const res = applyMemoryPatch(id, { duplicateOf }, {
      reason: duplicateOf ? '标注与外部来源重复' : '清除外部重复标注',
      actor: String(ctx.actor || 'panel'),
      source: 'annotate'
    }, ctx);
    if (!res.ok) return res;
    return { ok: true, id, duplicateOf, revisionId: res.revisionId };
  } catch (err) {
    return fail('INTERNAL_ERROR', `标注失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// 外部记忆「转为天工记忆」（§2.7）
// =============================================================================

const IMPORTER_LABELS = Object.freeze({ claude: 'Claude' });

/**
 * 把一条外部记忆复制成天工自己的记忆文件：编号不变，来源改为天工，之后不再跟随源文件（导入器按 convertedFrom 跳过该源文件）。
 * input：{ id, scope?: 'project' | 'global', workspaceRoot? }；未关联工作区的外部记忆转为项目记忆时需给 workspaceRoot。
 * 同一作用域已有同名天工记忆时，标题加来源后缀避免覆盖
 */
export function convertExternalMemory(input = {}, ctx = {}) {
  try {
    const id = Math.trunc(Number(input.id));
    if (!Number.isInteger(id) || id <= 0) return fail('INVALID_PARAMS', 'id 必须为正整数');
    const mem = listProjectMemories({ dataDir: ctx.dataDir, ids: [id] })[0];
    if (!mem) return fail('NOT_FOUND', `未找到记忆 #${id}`);
    if (mem.sourceType !== 'external') return fail('NOT_EXTERNAL', `#${id} 已是天工记忆`);
    const toGlobal = String(input.scope || '') === 'global';
    let ws = null;
    if (!toGlobal) {
      if (input.workspaceRoot) {
        ws = resolveWorkspace(input.workspaceRoot);
        if (!ws) return fail('INVALID_WORKSPACE', `工作区路径不存在或无法访问：${input.workspaceRoot}`);
      } else if (mem.workspaceHash) {
        const meta = readWorkspaceMeta(mem.workspaceHash, { dataDir: ctx.dataDir });
        ws = { normRoot: meta?.workspaceRoot || '', wsHash: mem.workspaceHash };
      } else {
        return fail('MISSING_WORKSPACE', '这条外部记忆还没有关联工作区：请先在导入设置里指定工作区，或选择转为全局记忆');
      }
    }
    const nowMs = nowOf(ctx.now);
    const tiangongHome = homeOf(ctx);
    const scope = toGlobal ? 'global' : 'project_private';
    const wsHash = toGlobal ? '' : ws.wsHash;
    if (ws?.normRoot) recordWorkspaceMeta(wsHash, { workspaceRoot: ws.normRoot, dataDir: ctx.dataDir, now: nowMs });
    const importer = String(mem.sourceEvidence?.importer || '');
    const label = IMPORTER_LABELS[importer] || '外部';
    const outcome = withMemoryTransaction((db, defer) => {
      const taken = (title) => Boolean(db.prepare(
        "SELECT id FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ? AND external_ref = '' AND id <> ?"
      ).get(wsHash, scope, title, id));
      let title = mem.title;
      if (taken(title)) {
        const base = `${mem.title}（${label}）`;
        title = base;
        for (let n = 2; taken(title) && n < 100; n += 1) title = `${base} ${n}`;
      }
      const applied = applyMemoryPatchInTx(db, id, {
        sourceType: 'native',
        externalRef: '',
        externalState: '',
        contentHash: '',
        title,
        scope,
        workspaceHash: wsHash,
        governance: 'approved',
        sourceEvidence: {
          ...(mem.sourceEvidence || {}),
          convertedFrom: {
            importer,
            externalRef: mem.externalRef,
            sourceFile: String(mem.sourceEvidence?.sourceFile || ''),
            convertedAt: nowMs
          }
        }
      }, { now: nowMs });
      if (!applied) return { ok: false, code: 'NOT_FOUND' };
      const after = persistMemoryFileInTx(db, id, { tiangongHome, workspaceRoot: ws?.normRoot || '', defer });
      const revisionId = insertMemoryRevisionInTx(db, {
        memoryId: id,
        action: 'convert',
        actor: String(ctx.actor || 'panel'),
        reason: `${label} 记忆转为天工记忆`,
        before: applied.before,
        after,
        evidence: { importer, sourceFile: String(mem.sourceEvidence?.sourceFile || '') },
        now: nowMs
      });
      insertMemoryEventInTx(db, {
        memoryId: id,
        eventType: 'converted',
        workspaceHash: wsHash,
        channel: String(ctx.actor || 'panel'),
        detail: { revisionId, importer }
      }, { now: nowMs });
      return { ok: true, revisionId, filePath: after.filePath, title };
    }, { dataDir: ctx.dataDir, now: nowMs });
    if (outcome.skipped) return fail('LOCKED', 'evolution.db 正被 CLI 独占写入，请稍后重试');
    if (!outcome.value?.ok) return fail(outcome.value?.code || 'CONVERT_FAILED', '转为天工记忆失败');
    refreshAfterWrite({ scope, workspaceHash: wsHash }, ctx);
    if (mem.workspaceHash && mem.workspaceHash !== wsHash) {
      refreshAfterWrite({ scope: 'project_private', workspaceHash: mem.workspaceHash }, ctx);
    }
    return {
      ok: true,
      id,
      scope,
      workspaceHash: wsHash,
      title: outcome.value.title,
      filePath: outcome.value.filePath,
      revisionId: outcome.value.revisionId,
      message: `已把 ${label} 记忆 #${id} 转为天工记忆，之后不再跟随源文件`
    };
  } catch (err) {
    return fail('INTERNAL_ERROR', `转为天工记忆失败：${String(err?.message || err)}`);
  }
}

// =============================================================================
// 文件与索引对账（记忆文件被手工增删改时回写索引）
// =============================================================================

function pathKey(p) {
  const r = resolve(String(p || ''));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function listMemoryMdFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.md') && e.name.toUpperCase() !== MEMORY_INDEX_FILENAME.toUpperCase())
      .map((e) => join(dir, e.name));
  } catch {
    return null;
  }
}

/**
 * 对账记忆文件与索引：手工修改 -> 按文件内容修订；手工删除 -> 删除索引行（修订保留快照）；
 * 手工新增 -> 建索引行；按文件头编号匹配的改名 -> 更新路径。返回统计
 */
export function reconcileMemoryFiles(ctx = {}) {
  const stats = { scanned: 0, updated: 0, removed: 0, added: 0, relinked: 0, archivedDetached: 0, skipped: 0, retriedDeletes: 0, purgedLeftovers: 0, titleConflicts: 0, encodingBlocked: 0 };
  try {
    const tiangongHome = homeOf(ctx);
    const memRoot = dirname(getGlobalMemoryDir({ tiangongHome }));
    if (!existsSync(memRoot)) return { ok: true, ...stats };
    const nowMs = nowOf(ctx.now);
    // 手工写进记忆文件的凭据先清洗：对账按清洗后的内容回写索引
    stats.redactedFiles = redactMemoryFileSecrets(ctx).files;
    const issues = listMemoryFileIssues(tiangongHome);
    const readForSync = (path, memory) => {
      const parsed = readMemoryFile(path, { includeBytes: true });
      if (parsed?.encodingBlocked) {
        stats.encodingBlocked += 1;
        try { noteMemoryFileIssue(tiangongHome, path, memory, parsed, nowMs); } catch { /* 不因此覆盖原文件 */ }
        return null;
      }
      if (parsed && issues.length) clearMemoryFileIssue(tiangongHome, path);
      return parsed;
    };
    const rows = listProjectMemories({ dataDir: ctx.dataDir, sourceType: 'native' })
      .filter((m) => m.filePath && m.scope !== 'project_shared');
    const referenced = new Map(rows.map((m) => [pathKey(m.filePath), m]));
    // 删除时没删掉的文件先重试（路径已被在用的记忆重新引用、或之后被改过的只移出清单）
    const retry = retryPendingMemoryFileDeletes(ctx, { referencedKeys: new Set(referenced.keys()) });
    stats.retriedDeletes = retry.deleted;
    // 仍在清单里的（核对过、删除时又被占用）本轮跳过：不再补删、也不当成手工新增；没取到清单锁时清单里的全部跳过，
    // 不在没核对内容的情况下删除
    const queuedDeletes = retry.ran ? retry.queuedKeys : pendingDeleteKeys(tiangongHome);
    const dirs = [getGlobalMemoryDir({ tiangongHome }), ...listProjectMemoryDirs({ tiangongHome })];
    // 只有列举成功、没有无法辨认的新文件的目录，才足以判定手工删除。
    // 读取失败、超限、写了一半或自管链接都可能是改名的原件，等下一轮再判。
    const deletionReadyDirs = new Set();
    const seenPaths = new Set();
    const unrefById = new Map();
    const parsedUnref = new Map();
    for (const dir of dirs) {
      if (!isManagedHomePath(tiangongHome, dir, { directory: true })) continue;
      const files = listMemoryMdFiles(dir);
      if (!files) continue;
      const dirKey = pathKey(dir);
      deletionReadyDirs.add(dirKey);
      for (const file of files) {
        stats.scanned += 1;
        const key = pathKey(file);
        if (referenced.has(key)) {
          seenPaths.add(key);
          continue;
        }
        const parsed = isInsideMemoryDir(file, tiangongHome) ? readForSync(file, null) : null;
        if (!parsed || parsed.invalidId) {
          deletionReadyDirs.delete(dirKey);
          stats.skipped += 1;
          continue;
        }
        if (!parsed.title || !parsed.body) deletionReadyDirs.delete(dirKey);
        parsedUnref.set(file, parsed);
        if (parsed.id) {
          if (!unrefById.has(parsed.id)) unrefById.set(parsed.id, []);
          unrefById.get(parsed.id).push(file);
        }
      }
    }
    const touched = new Map();
    const touch = (scope, wsHash) => touched.set(`${scope}\u0000${wsHash}`, { scope, workspaceHash: wsHash });

    for (const m of rows) {
      if (!isInsideMemoryDir(m.filePath, tiangongHome)) {
        try { noteMemoryFileIssue(tiangongHome, m.filePath, m, null, nowMs); } catch { /* 仍保留原件 */ }
        stats.skipped += 1;
        continue;
      }
      if (m.status === 'archived') {
        // 经其他路径（裁剪、清理提案）归档的记忆：文件移出内容层，原文留在修订历史
        const res = applyMemoryPatch(m.id, { status: 'archived' }, { reason: '记忆已归档，文件移出记忆目录', actor: 'system', source: 'reconcile' }, ctx);
        if (res.ok) stats.archivedDetached += 1;
        continue;
      }
      if (!lstatSync(m.filePath, { throwIfNoEntry: false })) {
        const dirKey = pathKey(dirname(m.filePath));
        // 枚举时原路径还在、现在才消失，改名发生在本轮扫描中，下一轮才能看到新路径。
        const movedDuringScan = seenPaths.has(pathKey(m.filePath));
        const candidates = unrefById.get(m.id);
        if (candidates) {
          // 同号副本有歧义，跨目录也不能据此更换项目归属。保留原行与所有候选，不按新增或残件处理。
          const [relinkFile] = candidates;
          const parsed = parsedUnref.get(relinkFile);
          for (const file of candidates) parsedUnref.delete(file);
          if (movedDuringScan || candidates.length !== 1 || pathKey(dirname(relinkFile)) !== dirKey ||
              !parsed.title || !parsed.body || queuedDeletes.has(pathKey(relinkFile))) {
            stats.skipped += 1;
            continue;
          }
          const linked = withEvolutionWriteTransaction((db) => {
            if (!isInsideMemoryDir(relinkFile, tiangongHome) || reservedMemoryPath(db, m.id, relinkFile) ||
                hashMemoryFileBytes(relinkFile) !== parsed.contentHash || existsSync(m.filePath)) return false;
            return db.prepare('UPDATE project_memories SET file_path = ? WHERE id = ? AND file_path = ? AND content_hash = ?')
              .run(relinkFile, m.id, m.filePath, m.contentHash).changes > 0;
          }, { dataDir: ctx.dataDir, now: nowMs });
          if (!linked.value) {
            stats.skipped += 1;
            continue;
          }
          stats.relinked += 1;
          if (parsed.contentHash !== m.contentHash) {
            const edit = applyFileEdit(m, parsed, ctx);
            if (edit === 'updated') stats.updated += 1;
            else if (edit === 'conflict') stats.titleConflicts += 1;
          }
          touch(m.scope, m.workspaceHash);
          continue;
        }
        if (movedDuringScan || !deletionReadyDirs.has(dirKey) || !existsSync(dirname(m.filePath))) {
          stats.skipped += 1;
          continue;
        }
        const removed = applyMemoryForget(m.id, { reason: '记忆文件已被手工删除', actor: 'file', source: 'reconcile' }, ctx);
        if (removed.ok) stats.removed += 1;
        else stats.skipped += 1;
        continue;
      }
      const parsed = readForSync(m.filePath, m);
      if (!parsed) {
        stats.skipped += 1;
        continue;
      }
      if (parsed.contentHash === m.contentHash) continue;
      const edit = applyFileEdit(m, parsed, ctx);
      if (edit === 'updated') stats.updated += 1;
      else if (edit === 'conflict') stats.titleConflicts += 1;
    }

    const orphanIds = [...parsedUnref.values()].map((p) => p.id).filter((id) => Number.isInteger(id) && id > 0);
    const fileHistory = orphanIds.length > 0 ? listMemoryFileHistory(orphanIds, { dataDir: ctx.dataDir }) : new Map();
    for (const [file, parsed] of parsedUnref.entries()) {
      // 还在待删清单里的（删除时被占用、内容核对过）：本轮跳过，下轮重试，不当成手工新增的记忆以新编号复活
      if (queuedDeletes.has(pathKey(file))) {
        stats.skipped += 1;
        continue;
      }
      // 按修订历史认出是天工写过、该编号已不再使用的版本（待删清单写不进时）：补删，不当成手工新增的记忆以新编号复活
      if (isLeftoverMemoryFile(file, parsed, fileHistory.get(parsed.id))) {
        const purged = removeMemoryFileOrQueue(file, { memoryId: parsed.id || 0, tiangongHome, now: nowMs, contentHash: parsed.contentHash });
        if (purged.ok) stats.purgedLeftovers += 1;
        else stats.skipped += 1;
        continue;
      }
      if (!parsed.title || !parsed.body) {
        stats.skipped += 1;
        continue;
      }
      const owner = ownerForMemoryDir(dirname(file), tiangongHome);
      if (!owner) {
        stats.skipped += 1;
        continue;
      }
      const memoryType = MEMORY_TYPES.includes(parsed.memoryType) ? parsed.memoryType : 'lesson';
      const outcome = withEvolutionWriteTransaction((db) => {
        if (!isInsideMemoryDir(file, tiangongHome) || reservedMemoryPath(db, 0, file) ||
            hashMemoryFileBytes(file) !== parsed.contentHash) return { ok: false };
        const dup = db.prepare("SELECT id FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ? AND external_ref = ''")
          .get(owner.workspaceHash, owner.scope, parsed.title);
        if (dup) return { ok: false };
        const id = insertMemoryRowInTx(db, {
          scope: owner.scope,
          workspaceHash: owner.workspaceHash,
          sourceType: 'native',
          category: memoryType,
          memoryType,
          title: parsed.title,
          guidance: parsed.body,
          description: parsed.description,
          why: parsed.why,
          howToApply: parsed.howToApply,
          hosts: parsed.hosts.map((name) => redactCredentials(name).text),
          filePath: file,
          contentHash: parsed.contentHash,
          ...(computeMemoryReviewDueMs(memoryType, nowMs) ? { reviewDueMs: computeMemoryReviewDueMs(memoryType, nowMs) } : {}),
          governance: 'approved'
        }, { now: nowMs });
        const after = readMemorySnapshotInTx(db, id);
        insertMemoryRevisionInTx(db, {
          memoryId: id, action: 'create', actor: 'file', reason: '手工新增的记忆文件', before: null, after, evidence: {}, now: nowMs
        });
        return { ok: true };
      }, { dataDir: ctx.dataDir, now: nowMs });
      if (outcome.value?.ok) {
        stats.added += 1;
        touch(owner.scope, owner.workspaceHash);
      } else {
        stats.skipped += 1;
      }
    }
    for (const t of touched.values()) refreshAfterWrite(t, ctx);
    for (const issue of issues) {
      if (isInsideMemoryDir(issue.path, tiangongHome) && !lstatSync(issue.path, { throwIfNoEntry: false })) {
        clearMemoryFileIssue(tiangongHome, issue.path, issue.hash);
      }
    }
    return { ok: true, ...stats };
  } catch (err) {
    return { ok: false, ...stats, error: String(err?.message || err) };
  }
}

function readWorkspaceHashInDir(dir) {
  try {
    const p = join(dir, 'workspace.json');
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024) return '';
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return String(parsed?.workspaceHash || '').trim();
  } catch {
    return '';
  }
}

/**
 * 由记忆文件所在目录推断归属：全局目录 -> global；项目目录 -> 按 workspace.json 的工作区哈希归为项目记忆
 */
function ownerForMemoryDir(dir, tiangongHome) {
  if (pathKey(dir) === pathKey(getGlobalMemoryDir({ tiangongHome }))) return { scope: 'global', workspaceHash: '' };
  if (pathKey(dirname(dir)) !== pathKey(getProjectsMemoryRoot({ tiangongHome }))) return null;
  const wsHash = readWorkspaceHashInDir(dir);
  return wsHash ? { scope: 'project_private', workspaceHash: wsHash } : null;
}

function sameHosts(a, b) {
  const norm = (list) => [...new Set((Array.isArray(list) ? list : []).map((h) => String(h).trim()).filter(Boolean))];
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/**
 * 把手工改过的记忆文件回写索引并记修订。返回 updated | hash_only | conflict | skipped：
 * - 文件内容与索引一致（只是以带 BOM、CRLF 等另存）：只同步内容哈希，不记修订、不刷新复核日期（hash_only）
 * - 手工改的标题与同一作用域里另一条记忆重名：这一条本轮不回写（conflict），不抛错打断整轮对账；文件保留，改名后下轮再对账
 */
function applyFileEdit(m, parsed, ctx) {
  const nowMs = nowOf(ctx.now);
  const outcome = withEvolutionWriteTransaction((db) => {
    const current = readMemorySnapshotInTx(db, m.id);
    // 文件或库行在枚举之后发生了变化，本轮跳过，不能把旧读数当作新的手改写回。
    if (!current || pathKey(current.filePath) !== pathKey(parsed.filePath) ||
        current.contentHash !== m.contentHash || !isInsideMemoryDir(parsed.filePath, homeOf(ctx)) ||
        hashMemoryFileBytes(parsed.filePath) !== parsed.contentHash) return 'skipped';
    return applyFileEditInTx(db, current, parsed, nowMs, '记忆文件被手工修改');
  }, { dataDir: ctx.dataDir, now: nowMs });
  if (outcome.value === 'updated') refreshAfterWrite({ scope: m.scope, workspaceHash: m.workspaceHash }, ctx);
  return outcome.value || 'skipped';
}

function applyFileEditInTx(db, before, parsed, nowMs, reason) {
  if (!parsed.title || !parsed.body) return 'skipped';
  const patch = {
    title: parsed.title,
    body: parsed.body,
    why: parsed.why,
    howToApply: parsed.howToApply,
    description: parsed.description,
    ...(MEMORY_TYPES.includes(parsed.memoryType) ? { memoryType: parsed.memoryType } : {}),
    hosts: parsed.hosts.map((name) => redactCredentials(name).text),
    contentHash: parsed.contentHash
  };
  if (findMemoryUniqueKeyOwnerInTx(db, { memoryId: before.id, title: patch.title })) return 'conflict';
  const unchanged = ['title', 'body', 'why', 'howToApply', 'description'].every((k) => String(before[k] ?? '') === redactCredentials(String(patch[k] ?? '')).text.trim())
    && (patch.memoryType === undefined || before.memoryType === patch.memoryType)
    && sameHosts(before.hosts, patch.hosts);
  if (unchanged) {
    db.prepare('UPDATE project_memories SET content_hash = ? WHERE id = ?').run(patch.contentHash, before.id);
    return 'hash_only';
  }
  const applied = applyMemoryPatchInTx(db, before.id, withReviewDue(db, before.id, patch, nowMs), { now: nowMs });
  if (!applied) return 'skipped';
  insertMemoryRevisionInTx(db, {
    memoryId: before.id, action: 'update', actor: 'file', reason, before: applied.before, after: applied.after, evidence: {}, now: nowMs
  });
  return 'updated';
}


// 与手工编辑对账的 256 KiB 解析上限无关。扫描和清洗共用文件清单、字节预算和失败口径。
function visitMemoryFiles(ctx, result, visit, { readOnly = false } = {}) {
  const home = homeOf(ctx);
  const root = getTiangongMemoryDir(home);
  const globalDir = getGlobalMemoryDir(home);
  const projects = getProjectsMemoryRoot(home);
  const failFile = (file, reason) => {
    result.ok = false;
    result.failed += 1;
    if (result.failures.length < 200) result.failures.push({ file: redactCredentials(file).text, reason });
  };
  try {
    const files = walkFiles(root, { onFailure: failFile, maxFiles: ctx.maxFiles, maxDepth: ctx.maxDepth });
    for (const file of files) {
      if (!/\.(?:md|json)$/i.test(file)) continue;
      try {
        if (!isInsideMemoryDir(file, home)) {
          failFile(file, unsafeMemoryPath(file) ? 'sensitive_path' : 'linked_or_special');
          continue;
        }
        const st = lstatSync(file);
        if (st.size > (ctx.maxBytes ?? 32 * 1024 * 1024)) {
          failFile(file, 'text_limit');
          continue;
        }
        // 天工记忆只接受严格 UTF-8，不能根据其他编码猜测结果宣称已检查或改写成功。
        const bytes = readFileSync(file);
        if (bytes.length !== st.size) {
          failFile(file, 'changed');
          continue;
        }
        let text;
        try {
          text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
          if (text.includes('\0')) throw new Error('NUL');
        } catch {
          failFile(file, 'encoding');
          continue;
        }
        const dir = dirname(file);
        // 只改写自管的记忆正文与目录索引，工作区元数据含可操作路径，不能用脱敏后的值替代。
        const writable = /\.md$/i.test(file) && (dir === globalDir || dirname(dir) === projects);
        const scan = writable ? redactCredentials(text) : scanTextFile(file, { maxBytes: ctx.maxBytes });
        if (scan.failed || scan.ok === false) {
          failFile(file, scan.reason || 'redaction_error');
          if (!readOnly) continue;
        }
        if (scan.count) visit({ file, text, scan, writable, failFile });
      } catch {
        failFile(file, 'read_failed');
      }
    }
  } catch {
    failFile(root, 'enumeration_failed');
  }
}

/** 清洗记忆文件。只有原始字节和数据库内容哈希一致才更新哈希，手改由后续对账同步。 */
export function redactMemoryFileSecrets(ctx = {}) {
  const out = { ok: true, files: 0, redacted: 0, failed: 0, failures: [], items: [] };
  try {
    const rowsByPath = new Map(
      listProjectMemories({ dataDir: ctx.dataDir, sourceType: 'native' })
        .filter((m) => m.filePath)
        .map((m) => [pathKey(m.filePath), m])
    );
    const hashUpdates = [];
    visitMemoryFiles(ctx, out, ({ file, text, scan, writable, failFile }) => {
      if (!writable) return failFile(file, 'manual_review');
      const res = redactTextFile(file, { maxBytes: ctx.maxBytes });
      if (!res.changed) return failFile(file, res.reason || 'changed');
      out.files += 1;
      out.redacted += res.count;
      out.items.push({ file, count: res.count });
      const row = rowsByPath.get(pathKey(file));
      if (row && row.contentHash === computeMemoryContentHash(text) && readFileSync(file, 'utf8') === scan.text) {
        hashUpdates.push({ id: row.id, before: row.contentHash, hash: computeMemoryContentHash(scan.text) });
      }
    });
    if (hashUpdates.length > 0) {
      const result = withEvolutionWriteTransaction((db) => {
        const stmt = db.prepare('UPDATE project_memories SET content_hash = ? WHERE id = ? AND content_hash = ?');
        for (const u of hashUpdates) stmt.run(u.hash, u.id, u.before);
      }, { dataDir: ctx.dataDir, skipIfLocked: ctx.skipIfLocked !== false, now: nowOf(ctx.now) });
      if (result.skipped) throw new Error('索引哈希未同步');
    }
  } catch {
    out.ok = false;
    out.failed += 1;
    out.failures.push({ file: '', reason: 'hash_update_failed' });
  }
  return out;
}

/** 只读扫描，只报告文件位置与类别。检查不完整时即使没有命中也不报告干净。 */
export function scanMemoryFileSecrets(ctx = {}) {
  const result = { ok: true, total: 0, failed: 0, failures: [], files: [] };
  visitMemoryFiles(ctx, result, ({ file, scan }) => {
    result.total += scan.count;
    result.files.push({ file, count: scan.count, labels: scan.labels });
  }, { readOnly: true });
  return { ...result, clean: result.ok && result.total === 0 };
}
