/**
 * §8.2 每日确定性调整。只读已经归因的账本，绝不从送达次数猜测使用或从记忆文本猜测冲突。
 * 状态、触发器、修订、账本、提案与节流标记共用一个 BEGIN IMMEDIATE 事务。
 */
import { verificationSql, VERIFICATION_HASHES_SQL } from './verification-scope.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isNoiseErrorCategory } from './error-fingerprint.mjs';
import { hasPendingCorrectionInTx } from './memory-correction.mjs';
import { isBroadCommandPattern } from './memory-delivery-format.mjs';
import { MAX_MEMORY_TRIGGER_VALUE_CHARS } from './evolution-contract.mjs';
import { normalizeEvolutionPolicy, readEvolutionPolicyInTx } from './evolution-policy.mjs';
import {
  insertMemoryEventInTx, insertMemoryRevisionInTx, normalizeTriggerInputs, queueMemoryHealthIndexInTx,
  readEvolveDeliveryConversationsInTx, readMemorySnapshotInTx, withEvolutionWriteTransaction, writeMemoryHealthInTx
} from './evolution-store.mjs';
import {
  flushMemoryHealthIndexes, isMemoryHealthFileCurrent, finishMemoryHealthArchive,
  memoryEventStamp, readMemoryHealthWindow
} from './memory-service.mjs';
export { readMemoryHealthWindow };
import { findContextualTriggerCredentials, redactCredentials, redactCredentialsDeep } from './privacy-redact.mjs';

const DAY = 86_400_000;
const WINDOW = 30 * DAY;
const LAST_RUN = 'memory_health_last_run';
const LAST_EVENT = 'memory_health_index_event';
const SOFT_TIERS = new Set(['T0', 'T1', 'T2']);
const LABELS = {
  observing: '观察中', effective: '有效', under_delivered: '漏送', over_delivered: '误送',
  not_holding: '守不住', conflicted: '有冲突', outdated: '过时', idle: '闲置', archived: '归档'
};

function json(text) {
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new SyntaxError('证据格式无效');
  return parsed;
}

function triggerKey(t) {
  return t.kind + '\0' + (['command', 'keyword'].includes(t.kind) ? t.value.toLowerCase() : t.value);
}

// 仅接收归因器给出的结构化模式。禁止把整条命令、单个可执行文件或裸通配符变成拦截条件。
function usableFeature(feature) {
  if (typeof feature?.value !== 'string' || feature.value.length > MAX_MEMORY_TRIGGER_VALUE_CHARS) return false;
  switch (feature.kind) {
    case 'command': {
      const words = feature.value.trim().split(/\s+/);
      return words.length >= 2 && words.length <= 10 && /^[\w.-]+$/.test(words[0]) &&
        words.at(-1) === ':escaped_quote' && words.slice(1, -1).every(s => /^[-\w.=]+$/.test(s));
    }
    case 'fingerprint': return /^[a-f0-9]{16}$/.test(feature.value);
    case 'error_category': return /^[a-z][a-z0-9_]{1,63}$/.test(feature.value) &&
      !['unknown', 'other'].includes(feature.value) && !isNoiseErrorCategory(feature.value);
    case 'behavior': return feature.value === 'answer_before_act';
    default: return false;
  }
}

function missingTriggers(memory, missed) {
  const known = memory.triggers || [];
  const existing = new Set(known.map(triggerKey));
  const learned = new Map();
  for (const e of missed) {
    if (!Array.isArray(e.detail?.features) || !Number.isSafeInteger(e.id) || e.id <= 0) continue;
    for (const f of e.detail.features) {
      if (!usableFeature(f)) continue;
      const [t] = normalizeTriggerInputs({ triggers: [{ kind: f.kind, value: f.value }] });
      if (!t) continue;
      const key = triggerKey(t);
      if (existing.has(key)) continue;
      if (!learned.has(key)) learned.set(key, { ...t, evidence: { from: 'missed', eventIds: new Set(), signalIds: new Set() } });
      const evidence = learned.get(key).evidence;
      const signal = e.detail.signalId;
      evidence.eventIds.add(e.id);
      if (Number.isSafeInteger(signal) && signal > 0) evidence.signalIds.add(signal);
    }
  }
  for (const { evidence } of learned.values()) {
    evidence.eventIds = [...evidence.eventIds];
    evidence.signalIds = [...evidence.signalIds];
  }
  const all = normalizeTriggerInputs({ triggers: [...known, ...learned.values()] });
  const ordered = ['command', 'keyword', 'path'].flatMap(kind => all.filter(t => t.kind === kind));
  const hits = findContextualTriggerCredentials({ title: memory.title, body: memory.body || memory.guidance },
    ordered.map(t => t.value));
  // 不允许新模式导致既有值在合并检查中失效。
  const unsafe = ordered.filter((_, i) => hits[i].length);
  if (unsafe.some(t => existing.has(triggerKey(t)))) return [];
  return all.filter(t => !existing.has(triggerKey(t)) && !unsafe.includes(t));
}

function broadTriggers(memory, reminders, wrong) {
  const counts = new Map();
  for (const [id, e] of reminders) {
    const trigger = e.detail?.trigger;
    if (typeof trigger?.value !== 'string') continue;
    const key = triggerKey(trigger);
    const count = counts.get(key) || { total: 0, wrong: 0 };
    count.total++;
    if (wrong.has(id)) count.wrong++;
    counts.set(key, count);
  }
  return (memory.triggers || []).filter(t => {
    const count = counts.get(triggerKey(t));
    return count && count.wrong * 2 > count.total;
  });
}

/**
 * 纯评估入口。evidence 为 listMemoryEvents 的完整事件序列（回放使用产品入口可避免列表分页）。
 * 同时满足多个条件时保留全部，纠正优先暂停，守不住不妨碍修复其他会话的漏送。
 */
export function evaluateMemoryHealth(memory, evidence, {
  now = Date.now(), automatic = false, contentMs = 0, idleStartMs = 0, idleSinceMs = 0, isDismissed, policy
} = {}) {
  const created = Number(memory.createdMs) || now;
  const since = Math.max(created, contentMs);
  const events = evidence.filter(e => e.ts >= created && e.ts <= now && (!e.memoryId || e.memoryId === memory.id))
    .sort((a, b) => a.ts - b.ts || a.id - b.id);
  const used = new Set(), held = new Set(), failed = new Set(), missed = new Set(), wrong = new Set();
  const assessed = new Set();
  const anchors = new Map(), reminders = new Map();
  const missing = [], eventIds = [];
  let corrected = false, lastUsedMs = 0;
  for (const e of events) {
    const cid = e.conversationId;
    const type = e.eventType;
    // 提炼会话的送达原件留在时间线，但不参与使用、闲置和误送样本。独立的修订仍按原规则复核。
    if (e.verificationOnly || e.channel === 'memory_get' && e.detail?.receiptConflict) continue;
    if (e.evolveExcluded && ['delivered', 'used', 'held', 'missed', 'failed', 'misdelivered'].includes(type)) continue;
    if (type === 'used' || type === 'held' || (type === 'delivered' && e.channel === 'memory_get')) lastUsedMs = e.ts;
    if (e.ts < since || isDismissed?.(e)) continue;
    const recent = e.ts >= now - WINDOW;
    if (type === 'anchor_broken' || type === 'anchor_verified') {
      anchors.set(e.detail?.anchorKey || 'default', type);
    } else if (type === 'corrected') {
      corrected = true;
    } else if (!cid) continue;
    else if (type === 'failed') {
      failed.add(cid);
      if (recent) { used.add(cid); assessed.add(cid); }
    } else if (type === 'missed' && recent) {
      missed.add(cid);
      missing.push(e);
    } else if (type === 'held' && recent) {
      held.add(cid);
      assessed.add(cid);
      used.add(cid);
    } else if (type === 'used' && recent) {
      used.add(cid);
      // 仅取阅或提及不参与守住率分母；仍更新实际使用次数与时间。
      if (!['memory_get', 'memory_file', 'keyword', 'citation'].includes(e.detail?.relation)) assessed.add(cid);
    } else if (type === 'delivered' && e.channel === 'context_reminder') {
      reminders.set(e.id, e);
    } else if (type === 'misdelivered') {
      const deliveryId = e.detail?.deliveryId;
      if (reminders.get(deliveryId)?.conversationId !== cid) continue;
      wrong.add(deliveryId);
    } else continue;
    if (e.id) eventIds.push(e.id);
  }
  for (const cid of failed) held.delete(cid);
  const counts = {
    used: used.size, held: held.size, failed: failed.size, missed: missed.size,
    reminders: reminders.size, misdelivered: wrong.size
  };
  const { missedSessions, reminderCount } = normalizeEvolutionPolicy(policy);
  const under = missed.size >= missedSessions;
  const over = reminders.size >= reminderCount && wrong.size * 2 > reminders.size;
  const outdated = (memory.reviewDueMs > 0 && memory.reviewDueMs <= now) ||
    [...anchors.values()].includes('anchor_broken');
  const idle = !memory.pinned && !corrected && now - Math.max(since, idleSinceMs, lastUsedMs) >= WINDOW;
  const archive = idle && memory.tier === 'T0' && idleStartMs > 0 && now - idleStartMs >= WINDOW;
  const conditions = [];
  if (memory.status === 'archived' || (archive && automatic)) conditions.push('archived');
  if (corrected) conditions.push('conflicted');
  if (outdated) conditions.push('outdated');
  if (failed.size >= 2) conditions.push('not_holding');
  if (under) conditions.push('under_delivered');
  if (over) conditions.push('over_delivered');
  if (idle) conditions.push('idle');
  if (assessed.size >= 3 && !missed.size && held.size * 5 >= assessed.size * 4) conditions.push('effective');
  if (!conditions.length) conditions.push('observing');
  const health = conditions[0];
  let tier = memory.tier, status = memory.status, proposal = '';
  let addedTriggers = [], removedTriggers = [];
  if (status === 'active' && SOFT_TIERS.has(tier)) {
    if (corrected) tier = 'T0';
    else if (archive) {
      if (automatic) status = 'archived';
      else proposal = 'archive';
    } else if (idle && tier !== 'T0') {
      if (automatic) tier = 'T0';
      else proposal = 'downgrade';
    } else if (under) {
      addedTriggers = missingTriggers(memory, missing);
      if (tier === 'T1' && !memory.triggers?.some(t => t.kind === 'command' && isBroadCommandPattern(t.value))) tier = 'T2';
    } else if (over) {
      removedTriggers = broadTriggers(memory, reminders, wrong);
      if (tier === 'T2') tier = 'T1';
    }
  }
  return {
    memoryId: memory.id, health, previousHealth: memory.health, conditions, tier, previousTier: memory.tier,
    status, rankScore: Math.max(0, Number(memory.rankScore || 0) - Number(memory.health === 'effective')) +
      Number(health === 'effective'), counts, addedTriggers, removedTriggers, proposal,
    eventIds, lastUsedMs, idleStartMs
  };
}

function adjustmentEvidence(decision, events) {
  const types = new Set();
  if (decision.health === 'conflicted') types.add('corrected');
  if (decision.health === 'effective') types.add('held');
  if (decision.health === 'not_holding') types.add('failed');
  if (decision.health === 'outdated') types.add('anchor_broken');
  if (decision.health === 'under_delivered' || decision.addedTriggers.length || decision.tier === 'T2' && decision.previousTier === 'T1') {
    types.add('missed');
  }
  if (decision.health === 'over_delivered' || decision.removedTriggers.length || decision.tier === 'T1' && decision.previousTier === 'T2') {
    types.add('misdelivered');
  }
  const applied = new Set(decision.eventIds);
  return events.filter(e => types.has(e.eventType) && applied.has(e.id)).map(e => [e.id, memoryEventStamp(e)]);
}

// 自动治理需要同一条 memory_save 的创建修订和创建事件。旧快照、手工导入或仅有 auto 字段均走审批。
function readContext(db, memory, now, excluded = readEvolveDeliveryConversationsInTx(db), policy = readEvolutionPolicyInTx(db)) {
  const { revisions, undone, adoptedMs, contentMs, idleStartMs, idleSinceMs, isDismissed } = readMemoryHealthWindow(db, memory, now);
  const events = db.prepare(`
    SELECT id, ts, event_type AS eventType, conversation_id AS conversationId, channel, detail_json
    FROM memory_events WHERE memory_id = ? AND ts >= ? AND ts <= ? AND NOT ${verificationSql()}
      AND event_type IN ('created','used','held','missed','failed','delivered','misdelivered','corrected','anchor_broken','anchor_verified')
    ORDER BY ts, id
  `).all(memory.id, adoptedMs, now).map(e => ({ ...e, detail: json(e.detail_json), evolveExcluded: excluded.has(e.conversationId) }))
    .filter(e => e.eventType !== 'corrected' || !undone.has(e.detail.revisionId));
  const origin = revisions[0];
  const automatic = memory.governance === 'auto' && memory.sourceType === 'native' &&
    memory.scope === 'project_private' && memory.sourceEvidence?.source === 'memory_save' &&
    origin?.action === 'create' && origin.actor === 'model' && origin.ts === memory.createdMs &&
    !undone.has(origin.id) && json(origin.evidence_json).source === 'memory_save' &&
    json(origin.after_json).governance === 'auto' &&
    events.some(e => e.eventType === 'created' && e.channel === 'memory_save' && e.detail.revisionId === origin.id) &&
    !revisions.some(r => r.actor === 'approval' && r.action !== 'health_adjust');
  const decision = evaluateMemoryHealth(memory, events, { now, automatic, contentMs, idleStartMs, idleSinceMs, isDismissed, policy });
  return { decision, automatic, latestRevisionId: revisions.at(-1)?.id || 0, events };
}

function changed(memory, decision) {
  return ['health', 'tier', 'rankScore', 'status'].some(k => memory[k] !== decision[k]) ||
    decision.addedTriggers.length > 0 || decision.removedTriggers.length > 0;
}

// 主状态仅一项，问题清单可同时命中。先用索引和语义门槛粗筛，再沿用日调对正文版本、
// 证据撤销和提炼会话的排除规则；只读，不补触发器、不写修订。
export function readHealthIssuesInTx(db, { now, policy, workspaceHash }) {
  const { missedSessions } = normalizeEvolutionPolicy(policy);
  const rows = db.prepare(`
    SELECT e.memory_id FROM memory_events e JOIN project_memories m ON m.id=e.memory_id
    WHERE m.status='active' AND m.source_type='native' AND (? IS NULL OR m.workspace_hash=?)
      AND NOT ${verificationSql('e')} AND m.workspace_hash NOT IN (${VERIFICATION_HASHES_SQL})
      AND e.ts <= ? AND (e.event_type='failed' OR (e.event_type='missed' AND e.ts >= ?))
    GROUP BY e.memory_id,e.event_type
    HAVING COUNT(DISTINCT e.conversation_id) >= CASE WHEN e.event_type='failed' THEN 2 ELSE ? END
  `).all(workspaceHash, workspaceHash, now, now - WINDOW, missedSessions);
  const excluded = readEvolveDeliveryConversationsInTx(db);
  const issues = new Map();
  for (const { memory_id: id } of rows) {
    if (issues.has(id)) continue;
    try {
      const memory = readMemorySnapshotInTx(db, id);
      issues.set(id, readContext(db, memory, now, excluded, policy).decision.conditions);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return issues;
}

function adjust(db, before, decision, events, now, proposalId = 0) {
  const after = writeMemoryHealthInTx(db, before, decision, { now });
  const actor = proposalId ? 'approval' : 'auto';
  const { counts, conditions, eventIds, lastUsedMs, idleStartMs, addedTriggers, removedTriggers } = decision;
  const reason = [
    LABELS[after.health], before.tier !== after.tier && before.tier + ' → ' + after.tier,
    addedTriggers.length && '新增触发器 ' + addedTriggers.length + ' 个',
    removedTriggers.length && '移除误送触发器 ' + removedTriggers.length + ' 个',
    proposalId && '已批准提案 #' + proposalId
  ].filter(Boolean).join('，');
  const evidence = {
    source: 'memory_health', counts, conditions, eventIds, eventStamps: adjustmentEvidence(decision, events), lastUsedMs, idleStartMs,
    ...(proposalId ? { proposalId } : {})
  };
  const revisionId = insertMemoryRevisionInTx(db, {
    memoryId: before.id, actor, action: 'health_adjust', before, after, now, reason, evidence
  });
  const eventId = insertMemoryEventInTx(db, {
    memoryId: before.id, eventType: 'health_adjusted', workspaceHash: before.workspaceHash, channel: 'memory_health',
    detail: {
      revisionId, actor, reason, counts, conditions, health: after.health, previousHealth: before.health,
      tier: after.tier, previousTier: before.tier, eventIds: eventIds.slice(0, 100), totalEvents: eventIds.length
    }
  }, { now });
  if (!eventId || !revisionId) throw new Error('调整日志写入失败');
  return { after, revisionId, adjustment: { ...decision, revisionId, eventId, actor } };
}

function draftFor(db, memory, decision, latestRevisionId) {
  const action = decision.proposal;
  return {
    memoryIds: [memory.id], action, reason: action === 'archive' ? 'health_archive' : 'health_idle',
    baseRevisionId: latestRevisionId, baseLastUsedMs: decision.lastUsedMs,
    ...(decision.eventIds.length && { baseEventDigest: memoryEvidenceDigestInTx(db, decision.eventIds) }),
    baseVersion: createHash('sha256').update(JSON.stringify(memory)).digest('hex')
  };
}

// 闲置天数或失守次数相同不代表依据未变。封存原件摘要，不把详情复制进收件箱或复审快照。
export function memoryEvidenceDigestInTx(db, eventIds, revisionIds = []) {
  const digest = createHash('sha256');
  for (const [table, ids] of [['memory_events', eventIds], ['memory_revisions', revisionIds]]) {
    if (!ids.length) continue;
    const rows = db.prepare(`SELECT * FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`)
      .iterate(JSON.stringify(ids));
    let count = 0;
    for (const row of rows) {
      digest.update(JSON.stringify(row));
      count++;
    }
    if (count !== ids.length) throw new Error('记忆原始证据已缺失');
  }
  return digest.digest('hex');
}

function propose(db, memory, decision, latestRevisionId, now) {
  const draft = draftFor(db, memory, decision, latestRevisionId);
  const key = 'memory_health:' + createHash('sha256').update(JSON.stringify(draft)).digest('hex');
  if (db.prepare('SELECT 1 FROM evolution_inbox WHERE dedupe_key = ?').get(key)) return null;
  if (db.prepare("SELECT COUNT(*) AS n FROM evolution_inbox WHERE status = 'pending'").get().n >= 100) {
    return { rejected: true, reason: 'inbox_full', memoryId: memory.id };
  }
  const archive = draft.action === 'archive';
  const title = (archive ? '归档' : '降为按需检索') + ' #' + memory.id + ' ' + redactCredentials(memory.title).text;
  const reason = archive ? '降到 T0 后又有 30 天未使用，建议归档。' : '已满 30 天未使用，建议降到 T0。';
  const evidence = {
    source: 'memory_health', memoryId: memory.id, createdMs: memory.createdMs,
    lastUsedMs: decision.lastUsedMs, idleStartMs: decision.idleStartMs, eventIds: decision.eventIds
  };
  const result = db.prepare(`
    INSERT INTO evolution_inbox(created_ms, workspace_hash, target_kind, title, rationale,
      evidence_json, draft_payload_json, dedupe_key, status)
    VALUES(?, ?, 'stale_cleanup', ?, ?, ?, ?, ?, 'pending')
  `).run(now, redactCredentials(memory.workspaceHash).text, redactCredentials(title).text, reason,
    JSON.stringify(redactCredentialsDeep(evidence).value), JSON.stringify(draft), key);
  return { id: Number(result.lastInsertRowid), memoryId: memory.id, draftPayload: draft };
}

function daily(db, ctx) {
  const { now } = ctx;
  const readMeta = db.prepare('SELECT value FROM schema_meta WHERE key = ?');
  const last = Number(readMeta.get(LAST_RUN)?.value || 0);
  const result = { ok: true, skipped: false, adjustments: [], proposals: [], deferred: [], archives: [] };
  if (last && now - last < DAY) return { ...result, skipped: true, reason: 'daily_limit' };
  const indexedThrough = Number(readMeta.get(LAST_EVENT)?.value || 0);
  const excluded = readEvolveDeliveryConversationsInTx(db);
  const policy = readEvolutionPolicyInTx(db);
  const memories = db.prepare(`
    SELECT id FROM project_memories
    WHERE status = 'active' AND source_type = 'native' AND created_ms <= ?
      AND workspace_hash NOT IN (${VERIFICATION_HASHES_SQL}) ORDER BY id
  `).all(now);
  for (const { id } of memories) {
    if (hasPendingCorrectionInTx(db, id)) {
      result.deferred.push({ memoryId: id, reason: 'correction_pending' });
      continue;
    }
    const memory = readMemorySnapshotInTx(db, id);
    let context;
    try {
      context = readContext(db, memory, now, excluded, policy);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      result.deferred.push({ memoryId: id, reason: 'invalid_evidence' });
      continue;
    }
    const { decision, latestRevisionId, events } = context;
    let state = memory, version = latestRevisionId;
    if ((decision.status === 'archived' || decision.proposal || decision.tier === 'T0' && memory.tier !== 'T0') &&
        !isMemoryHealthFileCurrent(db, memory, ctx, decision.status === 'archived')) {
      result.deferred.push({ memoryId: id, reason: 'file_changed' });
      continue;
    }
    if (changed(memory, decision)) {
      const { after, adjustment, revisionId } = adjust(db, memory, decision, events, now);
      result.adjustments.push(adjustment);
      if (after.status === 'archived' && memory.filePath) result.archives.push(memory);
      state = after;
      version = revisionId;
    } else if (events.some(e => e.id > indexedThrough && (e.eventType === 'used' || (e.channel === 'memory_get' && !e.detail?.receiptConflict)))) {
      queueMemoryHealthIndexInTx(db, id);
    }
    if (decision.proposal) {
      const proposal = propose(db, state, decision, version, now);
      if (proposal?.rejected) result.deferred.push(proposal);
      else if (proposal) result.proposals.push(proposal);
    }
  }
  const meta = db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)');
  meta.run(LAST_EVENT, String(db.prepare('SELECT MAX(id) AS id FROM memory_events WHERE ts <= ?').get(now).id || 0));
  meta.run(LAST_RUN, String(now));
  return result;
}

export function runMemoryHealthAdjustment({ dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  const ctx = { dataDir, now: Number(now), skipIfLocked };
  const empty = { ok: false, skipped: true, adjustments: [], proposals: [], deferred: [] };
  if (!Number.isSafeInteger(ctx.now) || ctx.now <= 0) return { ...empty, reason: 'invalid_clock' };
  try {
    const outcome = withEvolutionWriteTransaction(db => daily(db, ctx), ctx);
    if (outcome.skipped) return { ...empty, reason: outcome.reason };
    const { archives, ...result } = outcome.value;
    for (const memory of archives) finishMemoryHealthArchive(memory, ctx);
    return { ...result, indexPending: !flushMemoryHealthIndexes(ctx) };
  } catch {
    return { ...empty, reason: 'adjustment_failed' };
  }
}

/** 批准闲置提案时重新计算，禁止使用经编辑的编号、动作、已过期版本或未完成对账的文件。 */
export function applyMemoryHealthProposal(draft, { proposalId, dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  const ctx = { dataDir, now: Number(now), skipIfLocked };
  const invalid = { ok: false, reason: '闲置提案或原依据已变化，请重新核验' };
  if (!Number.isSafeInteger(ctx.now) || ctx.now <= 0 || !Number.isSafeInteger(proposalId) || proposalId <= 0) return invalid;
  try {
    const outcome = withEvolutionWriteTransaction(db => {
      const item = db.prepare(`
        SELECT * FROM evolution_inbox WHERE id = ? AND target_kind = 'stale_cleanup' AND status = 'pending'
      `).get(proposalId);
      const evidence = item && json(item.evidence_json);
      if (!item || item.created_ms > ctx.now || !isDeepStrictEqual(json(item.draft_payload_json), draft) ||
          evidence.source !== 'memory_health' || draft?.memoryIds?.length !== 1 || evidence.memoryId !== draft.memoryIds[0]) return invalid;
      const memory = readMemorySnapshotInTx(db, draft.memoryIds[0]);
      if (!memory || memory.sourceType !== 'native' || memory.status !== 'active' || memory.pinned ||
          memory.workspaceHash !== item.workspace_hash || !SOFT_TIERS.has(memory.tier)) return invalid;
      if (db.prepare(`SELECT 1 FROM (${VERIFICATION_HASHES_SQL}) WHERE workspace_hash=?`).get(memory.workspaceHash)) return invalid;
      const { decision, latestRevisionId, automatic, events } = readContext(db, memory, ctx.now);
      if (automatic || !decision.proposal || !isDeepStrictEqual(evidence.eventIds, decision.eventIds) ||
          !isDeepStrictEqual(draftFor(db, memory, decision, latestRevisionId), draft) ||
          !isMemoryHealthFileCurrent(db, memory, ctx, draft.action === 'archive')) return invalid;
      const archive = draft.action === 'archive';
      const approved = { ...decision, tier: 'T0', ...(archive ? { status: 'archived', health: 'archived' } : {}) };
      const { revisionId } = adjust(db, memory, approved, events, ctx.now, proposalId);
      if (db.prepare("UPDATE evolution_inbox SET status = 'approved', decided_ms = ? WHERE id = ? AND status = 'pending'")
        .run(ctx.now, proposalId).changes !== 1) throw new Error('审批状态已过期');
      return { ok: true, memoryId: memory.id, revisionId, archiveFile: archive ? memory : null };
    }, ctx);
    if (outcome.skipped) return { ok: false, reason: outcome.reason };
    const { archiveFile, ...result } = outcome.value;
    if (!result.ok) return result;
    if (archiveFile) finishMemoryHealthArchive(archiveFile, ctx);
    return { ...result, indexPending: !flushMemoryHealthIndexes(ctx) };
  } catch {
    return { ok: false, reason: '未能提交闲置提案，未改变原记忆' };
  }
}
