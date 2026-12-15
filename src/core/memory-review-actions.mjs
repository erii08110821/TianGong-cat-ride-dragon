/**
 * 复审批准与整组撤销。由 memory-service 持有写事务及文件补偿栈。
 * 模型只能提交内容，落盘路径、作用域和关联修订一律根据库内记录确定。
 */
import { isDeepStrictEqual } from 'node:util';
import { computeMemoryReviewDueMs } from './evolution-contract.mjs';
import {
  applyMemoryPatchInTx, deleteMemoryRowInTx, findMemoryUniqueKeyOwnerInTx, insertMemoryEventInTx,
  insertMemoryRevisionInTx, insertMemoryRowInTx, markRevisionRolledBackInTx, queueMemoryHealthIndexInTx,
  readMemorySnapshotInTx, restoreSnapshotExtrasInTx, writeMemoryHealthInTx
} from './evolution-store.mjs';
import { fileGuardError } from './memory-file-guard.mjs';
import { isBroadCommandPattern } from './memory-delivery-format.mjs';
import { workspaceHash } from './workspace-key.mjs';

const OPERATIONS = ['rewrite', 'merge', 'split', 'supersede', 'verify', 'retire', 'expand_scope'];
const CONTENT = ['title', 'body', 'why', 'howToApply', 'description', 'memoryType', 'hosts'];
const PATCH_KEYS = [...CONTENT, 'triggers', 'triggerKinds', 'reviewDueMs', 'duplicateOf'];
const validId = n => Number.isSafeInteger(n) && n > 0;
const softNative = m => m?.sourceType === 'native' && ['T0', 'T1', 'T2'].includes(m.tier) &&
  (m.scope === 'global' && !m.workspaceHash || m.scope === 'project_private' && /^[0-9a-f]{16}$/.test(m.workspaceHash));

function requireReview(condition, message = '复审内容或许可已变化，请重新提炼') {
  if (!condition) throw fileGuardError('CONFLICT', message);
}

// 在同一写事务内重新读取草案，复核强模型回合、实际授权、证据版本与目标。禁止把普通收件箱提案当成复审。
function loadReview(db, ctx) {
  const { proposalId, validatedDraft, now, dataDir } = ctx;
  const row = validId(proposalId) && db.prepare(
    "SELECT * FROM evolution_inbox WHERE id=? AND status='pending' AND target_kind='memory_update'"
  ).get(proposalId);
  requireReview(row, '提案不存在或已处理');
  const draft = JSON.parse(row.draft_payload_json);
  const evidence = JSON.parse(row.evidence_json);
  requireReview(evidence.source === 'evolve_report' && evidence.sourceKind === 'review' && validId(evidence.runId) &&
    isDeepStrictEqual(draft, validatedDraft) && OPERATIONS.includes(draft.operation));
  const grant = ctx.checkReviewGrantInTx?.(db, proposalId, { now, dataDir });
  requireReview(grant?.ok === true, grant?.error);
  const { memoryId, operation, action, patch, mergeIds = [], parts = [] } = draft;
  const duplicateId = patch?.duplicateOf?.memoryId;
  requireReview(action === (operation === 'retire' ? 'forget' : 'update') &&
    patch && !Array.isArray(patch) && Object.keys(patch).every(k => PATCH_KEYS.includes(k)) &&
    Array.isArray(parts) && (operation === 'split') === (parts.length > 0) &&
    Array.isArray(mergeIds) && (operation === 'merge' && !duplicateId) === (mergeIds.length > 0));
  const ids = [memoryId, ...mergeIds];
  requireReview(new Set(ids).size === ids.length && Array.isArray(evidence.memoryIds) &&
    ids.every(id => validId(id) && evidence.memoryIds.includes(id)));
  const originals = ids.map(id => readMemorySnapshotInTx(db, id));
  const primary = originals[0];
  requireReview(originals.every(m => softNative(m) && m.status === 'active' &&
    m.scope === primary.scope && m.workspaceHash === row.workspace_hash),
  '复审只允许修改同一范围内仍生效的天工软档记忆');
  if (row.workspace_hash && ctx.workspaceRoot) {
    requireReview(workspaceHash(ctx.workspaceRoot, { requireExists: false }) === row.workspace_hash, '工作区与复审提案不符');
  }
  if (patch.duplicateOf !== undefined) {
    requireReview(operation === 'merge' && Object.keys(patch).length === 1 && validId(duplicateId) &&
      ctx.checkReviewDuplicateInTx?.(db, memoryId, duplicateId, { now, dataDir }) === true,
    '外部导入已停用或同一项目中的重复内容已变化');
  }
  if (operation === 'verify' || patch.reviewDueMs !== undefined) {
    requireReview(validId(patch.reviewDueMs) && patch.reviewDueMs > now && Number.isFinite(new Date(patch.reviewDueMs).getTime()),
      '核实后的复核日期须有效并晚于当前时间');
  }
  if (operation === 'expand_scope') {
    const events = evidence.expansionEventIds;
    requireReview(!primary.triggers.some(t => t.kind === 'command' && isBroadCommandPattern(t.value)),
      '原命令触发器过宽，请先收窄条件再扩大作用域');
    requireReview(primary.scope === 'project_private' && Object.keys(patch).length === 0 && Array.isArray(events) && events.length > 0);
    const expansion = ctx.checkReviewExpansionInTx?.(db, memoryId, events, { now, dataDir });
    requireReview(expansion?.ok === true && expansion.eligible === true, '扩大作用域缺少有效的跨项目失守或漏送证据');
  }
  for (const part of parts) {
    requireReview(part.title?.trim() && part.guidance?.trim() && !findMemoryUniqueKeyOwnerInTx(db, {
      workspaceHash: primary.workspaceHash, scope: primary.scope, title: part.title
    }), '拆分内容不完整或与已有记忆同名，未覆盖原件');
  }
  return { originals, draft, evidence };
}

function splitPart(db, parent, part, proposalId, now) {
  const memoryType = part.memoryType || parent.memoryType;
  const id = insertMemoryRowInTx(db, {
    scope: parent.scope, workspaceHash: parent.workspaceHash, hosts: parent.hosts,
    sourceType: 'native', governance: 'approved', category: parent.category, memoryType,
    title: part.title, guidance: part.guidance, description: part.description ?? parent.description,
    why: part.why ?? parent.why, howToApply: part.howToApply ?? parent.howToApply,
    // 不把宽泛的旧触发器复制给每个分支，原先暂停的记忆也不借拆分恢复自动送达。
    triggers: part.triggers || [], ...(parent.tier === 'T0' ? { tier: 'T0' } : {}),
    reviewDueMs: computeMemoryReviewDueMs(memoryType, now),
    sourceEvidence: { source: 'evolve_report', proposalId, splitFrom: parent.id }
  }, { now });
  return readMemorySnapshotInTx(db, id);
}

// 每条受影响的记忆均保留独立的差异和账本记录，任一条都能定位、撤销本次完整操作。
function recordGroup(db, changes, evidence, reason, now) {
  const group = changes.map(c => (c.before || c.after).id);
  const revisionIds = changes.map(({ before, after, rollbackOf }) => {
    const memory = after || before;
    const revisionId = insertMemoryRevisionInTx(db, {
      memoryId: memory.id, before, after, reason, now, action: rollbackOf ? 'review_rollback' : 'review',
      actor: rollbackOf ? 'panel' : 'approval',
      evidence: { ...evidence, group, ...(rollbackOf ? { rollbackOf } : {}) }
    });
    const eventType = !after ? 'forgotten' : !before ? 'created' : after.status === 'archived' ? 'archived' :
      before.status === 'archived' ? 'restored' : 'updated';
    const eventId = insertMemoryEventInTx(db, {
      memoryId: memory.id, eventType, workspaceHash: memory.workspaceHash, channel: rollbackOf ? 'rollback' : 'approval',
      detail: { proposalId: evidence.proposalId, operation: evidence.operation, revisionId, rollbackOf }
    }, { now });
    requireReview(revisionId && eventId, '复审记录未能写入');
    queueMemoryHealthIndexInTx(db, memory.id);
    return revisionId;
  });
  const primary = changes[0].after || changes[0].before;
  return {
    ok: true, memoryId: primary.id, memoryScope: primary.scope, filePath: primary.filePath,
    operation: evidence.operation, revisionId: revisionIds[0], revisionIds, changes
  };
}

export function approveReviewInTx(db, ctx, io) {
  const { proposalId, now } = ctx;
  const { originals, draft, evidence } = loadReview(db, ctx);
  const { operation, action, reason, parts = [] } = draft;
  const files = originals.map(io.original);
  const changes = originals.map((before, i) => {
    let after;
    if (operation === 'retire' || i > 0) {
      after = writeMemoryHealthInTx(db, before, { ...before, tier: 'T0', health: 'archived', status: 'archived' }, { now });
    } else {
      const patch = { ...draft.patch };
      if (operation === 'expand_scope') {
        Object.assign(patch, { scope: 'global', workspaceHash: '', filePath: '', contentHash: '', governance: 'approved' });
      }
      if (patch.duplicateOf) patch.duplicateOf = { memoryId: patch.duplicateOf.memoryId, markedAt: now, actor: 'approval' };
      after = applyMemoryPatchInTx(db, before.id, io.withReviewDue(db, before.id, patch, now), { now }).after;
      if (CONTENT.some(key => !isDeepStrictEqual(after[key], before[key])) || after.scope !== before.scope) {
        after = io.persist(after, after.filePath ? files[i] : null);
      }
    }
    return { before, after };
  });
  for (const part of parts) {
    const child = splitPart(db, originals[0], part, proposalId, now);
    changes.push({ before: null, after: io.persist(child, null) });
  }
  const result = recordGroup(db, changes, {
    source: evidence.source, proposalId, runId: evidence.runId, operation, topicKeys: evidence.topicKeys,
    eventIds: evidence.eventIds, expansionEventIds: evidence.expansionEventIds, signalIds: evidence.signalIds
  }, reason, now);
  io.approvePendingInTx(db, proposalId, now);
  return { ...result, action };
}

// 命中计数不参与内容版本判定，撤销时也不回填旧计数。即使后来同文重存，也必须先核对较新修订。
function loadRollbackGroup(db, rev, io) {
  const { group, proposalId, operation } = rev.evidence;
  const replacement = rev.evidence.replacementRevisionId;
  requireReview(Array.isArray(group) && group.includes(rev.memoryId) && group.every(validId) &&
    new Set(group).size === group.length && OPERATIONS.includes(operation) &&
    (replacement ? validId(replacement) && operation === 'supersede' && group.length > 1 : validId(proposalId)));
  const latest = db.prepare('SELECT * FROM memory_revisions WHERE memory_id=? ORDER BY id DESC LIMIT 1');
  return group.map((id, i) => {
    const row = latest.get(id);
    const evidence = row && JSON.parse(row.evidence_json);
    requireReview(row && !row.rolled_back_ms && (replacement
      ? evidence.replacementRevisionId === replacement && (i === 0 ? row.id === replacement && ['create', 'update'].includes(row.action)
        : row.action === 'supersede' && evidence.supersededBy === group[0])
      : row.action === 'review' && row.actor === 'approval' && evidence.proposalId === proposalId) &&
      (id !== rev.memoryId || row.id === rev.id) &&
      evidence.operation === operation && isDeepStrictEqual(group, evidence.group),
    '复审涉及的记忆已有新修订，不能单独撤销或覆盖新版本');
    const current = readMemorySnapshotInTx(db, id);
    const expected = JSON.parse(row.after_json);
    const target = row.before_json ? JSON.parse(row.before_json) : null;
    requireReview(softNative(current) && isDeepStrictEqual(current, {
      ...expected, hitCount: current.hitCount, lastHitMs: current.lastHitMs
    }) && (target ? softNative(target) && target.id === id : replacement ? i === 0 : i > 0 && operation === 'split'),
    '复审后的内容或送达状态已变化，请核对当前记录');
    return { before: current, target, original: io.original(current), rollbackOf: row.id };
  });
}

export function undoReviewInTx(db, rev, { now }, io) {
  const records = loadRollbackGroup(db, rev, io);
  const changes = records.map(({ before, target, original, rollbackOf }) => {
    requireReview(markRevisionRolledBackInTx(db, rollbackOf, now), '该修订已撤销');
    if (!target) {
      requireReview(deleteMemoryRowInTx(db, before.id) === 1);
      return { before, after: null, rollbackOf };
    }
    const samePath = target.filePath && target.filePath === before.filePath;
    // 只复原本操作可能改变的字段，绝不拿历史路径直接覆盖另一份文件。
    const patch = {
      ...Object.fromEntries(CONTENT.map(k => [k, target[k]])),
      scope: target.scope, workspaceHash: target.workspaceHash, governance: target.governance,
      status: target.status, tier: target.tier, reviewDueMs: target.reviewDueMs,
      filePath: samePath ? before.filePath : io.availablePath(target),
      contentHash: samePath ? before.contentHash : '',
      ...(!isDeepStrictEqual(before.triggers, target.triggers) ? { triggers: target.triggers } : {})
    };
    const applied = applyMemoryPatchInTx(db, before.id, patch, { now });
    writeMemoryHealthInTx(db, applied.after, target, { now, restore: true });
    restoreSnapshotExtrasInTx(db, target);
    let after = readMemorySnapshotInTx(db, before.id);
    if (target.filePath && (!samePath || CONTENT.some(k => !isDeepStrictEqual(before[k], target[k])))) {
      after = io.persist(after, samePath ? original : null);
    }
    return { before, after, rollbackOf };
  });
  const { proposalId, runId, operation } = rev.evidence;
  const reason = rev.evidence.replacementRevisionId ? '撤销取代修订 #' + rev.evidence.replacementRevisionId : '撤销复审提案 #' + proposalId;
  return recordGroup(db, changes, { proposalId, runId, operation }, reason, now);
}
