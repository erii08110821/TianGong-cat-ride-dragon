/**
 * 档位变化只在收件箱批准后生效。T3 的运行许可独立于可短暂滞后的送达索引。
 * 先使旧许可失效，提交成功后才发布新许可。若中途退出，下次维护以库内的决定为准。
 */
import { verificationSql, VERIFICATION_HASHES_SQL } from './verification-scope.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { calibratedGuardPatterns, guardCalibration, guardGroupCalibration, guardModeAllowed } from './guard-calibration.mjs';
import { normalizeGuardPatterns, narrowCommandGuard } from './command-guard.mjs';
import {
  guardPermitBatch, guardPermitHash, guardPermitIssuedMs, hasGuardPermit, normalizeApprovedGuard, publishGuardPermit, revokeGuardPermit
} from './command-guard-permit.mjs';
import { checkProposalEvidenceInTx } from './evolution-reports.mjs';
import { GLOBAL_MEMORY_INDEX_KEY } from './evolution-contract.mjs';
import {
  insertMemoryEventInTx, insertMemoryRevisionInTx, markRevisionRolledBackInTx, openEvolutionDb,
  readMemoryIndex, readMemorySnapshotInTx, withEvolutionWriteTransaction, writeMemoryHealthInTx
} from './evolution-store.mjs';
import { hostAllows, isBroadCommandPattern } from './memory-delivery-format.mjs';
import { findCredentials, redactCredentialText } from './privacy-redact.mjs';
import { isInsideMemoryDir, readMemoryFile } from './memory-files.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

const GUARD = 'command_guard:';
const SEEN = 'guard_reviewed:';
const soft = new Set(['T0', 'T1', 'T2']);
const failed = (reason, error) => ({ ok: false, reason, error });
const conflict = () => failed('conflict', '记忆、提案或守卫已变化，请核对最新内容');
const overLimit = () => failed('guard_uncertified', '与现有全局或项目守卫合用时，警告误拦风险超过 1%。请合并模式或先撤下重叠的守卫。');
const validId = id => Number.isSafeInteger(id) && id > 0;
const json = text => JSON.parse(text || 'null');
const sha = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');

export function validateTierDraft(draft) {
  if (!validId(draft?.memoryId) || ![...soft, 'T3'].includes(draft.toTier) ||
      Object.keys(draft).some(k => !['memoryId', 'toTier', 'fromTier', 'reason', 'guard'].includes(k)) ||
      (draft.fromTier !== undefined && ![...soft, 'T3'].includes(draft.fromTier)) ||
      typeof draft.reason !== 'string' || !draft.reason.trim() || draft.reason.length > 600 ||
      findCredentials(draft.reason).length) {
    return failed('invalid_tier', '请指定记忆编号、目标档位和原因。常驻规则须单独预览并批准补丁。');
  }
  const value = { memoryId: draft.memoryId, toTier: draft.toTier, reason: draft.reason.trim() };
  if (draft.fromTier) value.fromTier = draft.fromTier;
  if (draft.toTier === 'T3') {
    const patterns = normalizeGuardPatterns(draft.guard?.patterns);
    if (!patterns || Object.keys(draft.guard).some(k => !['mode', 'patterns'].includes(k)) ||
        !guardModeAllowed(patterns, draft.guard.mode)) {
      return failed('guard_uncertified', '守卫未通过本版回放校验。持续拦截要求零误拦。');
    }
    value.guard = { mode: draft.guard.mode, patterns };
  } else if (draft.guard !== undefined) {
    return failed('unexpected_guard', '软档位不能启用命令守卫');
  }
  return { ok: true, value };
}

function readGuard(db, id) {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key=?').get(GUARD + id);
  return row ? normalizeApprovedGuard(json(row.value)) : null;
}

// 即使许可正待发布也计入，不能因索引滞后或一个临时的许可写入失败绕过组合校准。
function guardRows(db) {
  const rows = db.prepare(`
    SELECT g.key,g.value,m.status,m.tier,m.scope,m.workspace_hash,m.source_type
    FROM schema_meta g LEFT JOIN project_memories m ON m.id=CAST(substr(g.key,?) AS INTEGER)
    WHERE g.key GLOB 'command_guard:*'`).all(GUARD.length + 1);
  const result = [];
  for (const row of rows) {
    const id = Number(row.key.slice(GUARD.length));
    if (!validId(id) || row.key !== GUARD + id) continue;
    let guard;
    try { guard = normalizeApprovedGuard(json(row.value)); } catch { /* 失效时停止拦截 */ }
    const active = guard && row.status === 'active' && row.tier === 'T3' && row.source_type === 'native' &&
      row.workspace_hash === guard.workspaceHash && row.scope === (guard.workspaceHash ? 'project_private' : 'global');
    result.push({ id, guard: active ? guard : null });
  }
  return result;
}

// 全局与项目可共存，不同项目互斥。相同模式的警告在冻结回放中首拦时刻相同。
function warnScopes(rows, replacingId) {
  const scopes = new Map([['', new Map()]]);
  for (const { id, guard } of rows) {
    if (id === replacingId || guard?.mode !== 'warn') continue;
    if (!scopes.has(guard.workspaceHash)) scopes.set(guard.workspaceHash, new Map());
    scopes.get(guard.workspaceHash).set(guard.digest, guard);
  }
  return scopes;
}

function proposalCalibration(db, m, patterns) {
  const proof = guardCalibration(patterns);
  if (!proof) return null;
  const scopes = warnScopes(guardRows(db), m.id);
  const global = [...scopes.get('').values(), { mode: 'warn', patterns }];
  // 全局守卫可能出现在任何已有项目，也适用于项目外。面板显示当前可共存组合中最大的风险。
  const targets = m.scope === 'global' ? scopes.keys() : [m.workspaceHash];
  for (const hash of targets) {
    const local = hash && scopes.get(hash);
    const group = guardGroupCalibration(local ? [...global, ...local.values()] : global);
    if (!group) return null;
    proof.warnRisk = Math.max(proof.warnRisk, group.warnRisk);
    proof.warn &&= group.warn;
  }
  // 已有严格守卫各自要求零误拦，新增严格模式仍单独要求零误拦。
  return proof;
}

function unsafeWarnScopes(rows) {
  const scopes = warnScopes(rows);
  const global = [...scopes.get('').values()];
  const unsafe = new Set();
  if (!guardGroupCalibration(global)?.warn) unsafe.add('');
  for (const [hash, local] of scopes) {
    if (hash && !guardGroupCalibration([...global, ...local.values()])?.warn) unsafe.add(hash);
  }
  return unsafe;
}

// 旧版纯数据库记忆没有文件，已经绑定文件的记忆必须仍为同一原件。
function canPublishGuard(db, id, ctx) {
  const m = readMemorySnapshotInTx(db, id);
  if (!m || m.memoryType !== 'lesson' || m.health === 'conflicted' || !m.body.trim() ||
      (m.hosts.length && !m.hosts.includes('antigravity'))) return false;
  if (!m.filePath) return !m.contentHash;
  if (!m.contentHash || !isInsideMemoryDir(m.filePath, resolveTiangongHomeForData(ctx))) return false;
  const file = readMemoryFile(m.filePath);
  return file && !file.encodingBlocked && !file.invalidId && (!file.id || file.id === id) &&
    file.contentHash === m.contentHash && file.title === m.title &&
    file.body === m.body.replace(/\r\n?/g, '\n').trim();
}

/** 退役会撤掉另一条提醒，须同时核对生效修订、当前配置、实际送达索引和许可。只读，不在复审时修复。 */
export function activeGuardIssuedMsInTx(db, memory, revision, ctx) {
  try {
    const { id, workspaceHash } = memory;
    const guard = readGuard(db, id);
    const approved = normalizeApprovedGuard(json(revision.evidence_json)?.afterGuard);
    if (!guard || guard.workspaceHash !== workspaceHash || !isDeepStrictEqual(guard, approved)) return 0;
    const issuedMs = guardPermitIssuedMs(id, guard, ctx);
    if (!issuedMs || issuedMs < revision.ts || !canPublishGuard(db, id, ctx)) return 0;
    const index = readMemoryIndex(workspaceHash || GLOBAL_MEMORY_INDEX_KEY, ctx);
    const entry = index?.entries.find(e => e.id === id);
    if (entry?.tier !== 'T3' || entry.scope !== memory.scope || entry.sourceType !== 'native' ||
        entry.memoryType !== 'lesson' || !hostAllows(entry) || !isDeepStrictEqual(entry.guard, guard)) return 0;
    if (guard.mode === 'warn' && unsafeWarnScopes(guardRows(db)).has(workspaceHash)) return 0;
    return issuedMs;
  } catch { return 0; }
}

function matchesTierScope(db, m, item, proof) {
  if (m.scope === 'project_private') return m.workspaceHash && m.workspaceHash === item.workspace_hash;
  if (m.scope !== 'global' || m.workspaceHash !== '') return false;
  if (item.workspace_hash === '') return true;
  // 具名报告和记忆台均写入目标范围。仅旧式手动提案可能为全局记忆带上来源项目，
  // 此时还须排除提案待审期间从项目扩域的情况。
  if (proof?.source === 'evolve_report' || proof?.source === 'panel') return false;
  return !db.prepare(`SELECT 1 FROM memory_revisions WHERE memory_id=? AND ts>=?
    AND json_extract(nullif(before_json,''),'$.scope')='project_private' LIMIT 1`).get(m.id, item.created_ms);
}

function inspect(db, proposalId) {
  if (!validId(proposalId)) return conflict();
  const item = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND status='pending' AND target_kind='tier_change'").get(proposalId);
  if (!item) return conflict();
  const checked = validateTierDraft(json(item.draft_payload_json));
  if (!checked.ok) return checked;
  const { memoryId, toTier, fromTier, guard } = checked.value;
  const m = readMemorySnapshotInTx(db, memoryId);
  if (!m || m.status !== 'active' || m.sourceType !== 'native' || m.tier === 'T4' ||
      (fromTier && m.tier !== fromTier) || (toTier === m.tier && !guard)) return conflict();
  const proof = json(item.evidence_json);
  if (!matchesTierScope(db, m, item, proof)) {
    return failed('scope_mismatch', '记忆和原提案的作用域不一致，请按当前范围重新申请调档');
  }
  if (guard && (m.memoryType !== 'lesson' || m.health === 'conflicted' || !m.body.trim() ||
      (m.hosts.length && !m.hosts.includes('antigravity')))) {
    return failed('ineligible', '仅在用、适用于本宿主且无冲突的经验可以设为命令守卫');
  }
  const current = readGuard(db, m.id);
  const commands = toTier === 'T2' ? m.triggers.filter(t => t.kind === 'command').map(t => t.value) : [];
  if (commands.some(isBroadCommandPattern)) {
    return failed('ineligible', '原命令提醒过宽，请先收窄条件再启用情境提醒');
  }
  const calibration = guard && proposalCalibration(db, m, guard.patterns);
  if (guard && !calibration?.[guard.mode]) return overLimit();
  const approvalHash = sha([proposalId, checked.value, m.id, m.createdMs, m.tier, m.scope, m.workspaceHash,
    m.title, m.body, m.memoryType, m.howToApply, m.hosts, m.contentHash, m.health, current, calibration, commands]);
  return {
    ok: true, memory: m, draft: checked.value, proof,
    preview: {
      ok: true, proposalId, approvalHash, memoryId: m.id, fromTier: m.tier, toTier,
      title: redactCredentialText(m.title), reason: checked.value.reason,
      scope: m.scope, workspaceHash: m.workspaceHash, guidance: redactCredentialText(m.body),
      ...(commands.length ? { commandReminders: commands } : {}),
      ...(guard ? { guard, calibration } : {}),
      ...(current ? { previousMode: current.mode, previousPatterns: current.patterns } : {})
    }
  };
}

export function previewTierChange({ dataDir, proposalId }) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return conflict();
    const result = inspect(db, proposalId);
    return result.ok ? result.preview : result;
  } catch { return conflict(); }
  finally { db?.close(); }
}

export function getGuardOptions({ dataDir, memoryId, patterns }) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    const m = db && validId(memoryId) && readMemorySnapshotInTx(db, memoryId);
    if (!m || m.sourceType !== 'native') return conflict();
    const guard = m.tier === 'T3' ? readGuard(db, memoryId) : null;
    const options = calibratedGuardPatterns();
    return { ok: true, guard, patterns: options, calibration: proposalCalibration(db, m, patterns ?? guard?.patterns ?? options) };
  } catch { return conflict(); }
  finally { db?.close(); }
}

function record(db, before, tier, next, { action, actor, reason, now, evidence = {} }, io) {
  const id = before.id;
  const previous = readGuard(db, id);
  if (next && (!normalizeApprovedGuard(next) || next.workspaceHash !== before.workspaceHash || tier !== 'T3')) {
    throw new Error('不支持的守卫');
  }
  if (before.tier === 'T3' || previous) io.revoke(db, id, previous);
  if (next) db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(GUARD + id, JSON.stringify(next));
  else db.prepare('DELETE FROM schema_meta WHERE key=?').run(GUARD + id);
  const after = writeMemoryHealthInTx(db, before, { ...before, tier }, { now });
  const revisionId = insertMemoryRevisionInTx(db, {
    memoryId: id, action, actor, reason, before, after, now,
    evidence: { ...evidence, beforeGuard: previous, afterGuard: next }
  });
  const eventId = insertMemoryEventInTx(db, {
    memoryId: id, workspaceHash: before.workspaceHash, eventType: 'updated', channel: 'guard',
    detail: { action, revisionId, actor, reason, previousTier: before.tier, tier, ...evidence }
  }, { now });
  if (!revisionId || !eventId) throw new Error('档位变更未能完整记录');
  return { ok: true, memoryId: id, tier, revisionId };
}

/** 只允许在持有写锁时发布当前配置，较早的发布者不能重建已撤销的守卫。 */
export function syncGuardPermits(ctx) {
  try {
    const result = withEvolutionWriteTransaction(db => {
      let pending = 0;
      const rows = guardRows(db);
      const unsafe = unsafeWarnScopes(rows);
      const active = [];
      for (const { id, guard } of rows) {
        if (guard && (guard.mode === 'deny' || !unsafe.has(guard.workspaceHash))) active.push({ id, guard });
        else if (!revokeGuardPermit(id, ctx)) pending++;
      }
      if (pending) return pending;
      for (const { id, guard } of active) {
        if (hasGuardPermit(id, guard, ctx)) continue;
        if (!canPublishGuard(db, id, ctx)) {
          revokeGuardPermit(id, ctx);
          pending++;
        } else if (!publishGuardPermit(id, guard, { ...ctx, onlyMissing: true })) pending++;
      }
      return pending + unsafe.size;
    }, ctx);
    return !result.skipped && result.value === 0;
  } catch { return false; }
}

function change(ctx, fn) {
  const revoked = new Map();
  let unsafe;
  const io = {
    revoke(db, id, guard) {
      const active = guard && hasGuardPermit(id, guard, ctx);
      if (active && guard.mode === 'warn') unsafe ??= unsafeWarnScopes(guardRows(db));
      if (!revokeGuardPermit(id, ctx)) throw new Error('旧许可无法撤销');
      if (active && (guard.mode === 'deny' || !unsafe.has(guard.workspaceHash))) revoked.set(id, guard);
    }
  };
  try {
    const lock = withEvolutionWriteTransaction(db => fn(db, io), {
      ...ctx, onRollback() {
        for (const [id, guard] of revoked) publishGuardPermit(id, guard, ctx);
        revoked.clear();
        unsafe = undefined;
      }
    });
    if (lock.skipped) return failed(lock.reason, '演进库正被占用，请稍后再试');
    const result = lock.value;
    if (!result.ok) return result;
    return { ...result, permitPending: !syncGuardPermits(ctx) };
  } catch { return failed('guard_write_failed', '守卫或修订写入失败，未批准本次变更'); }
}

// 仅限用户明确撤下 T3。核实受管目录仍在且原路径确实缺失；链接、无权限、改动、编码异常仍须先处理。
// 不在此处推断手删或改名，也不复写正文。后续对账按文件头编号和目录完整性决定是否删除索引行。
function tierSource(db, m, tier, ctx, isCurrent) {
  if (isCurrent(db, m, ctx)) return {};
  if (m.tier !== 'T3' || !soft.has(tier) || m.sourceType !== 'native' || !m.filePath || !m.contentHash ||
      !isInsideMemoryDir(m.filePath, resolveTiangongHomeForData(ctx))) return null;
  try {
    if (lstatSync(dirname(m.filePath)).isDirectory() && !lstatSync(m.filePath, { throwIfNoEntry: false })) {
      return { sourceMissing: true };
    }
  } catch { /* 不能把检查失败视为缺失 */ }
  return null;
}

export function approveTierChange({ dataDir, proposalId, approvalHash, now = Date.now(), skipIfLocked = true, checkReviewPromotionInTx }, isCurrent) {
  const ctx = { dataDir, now, skipIfLocked };
  return change(ctx, (db, io) => {
    const check = inspect(db, proposalId);
    if (!check.ok) return check;
    const { memory: m, draft, preview, proof } = check;
    if (approvalHash !== preview.approvalHash) return conflict();
    const grant = checkProposalEvidenceInTx(db, proposalId, ctx);
    if (!grant.ok) return grant;
    if (draft.guard && proof?.source === 'evolve_report' && proof.sourceKind === 'review') {
      const gate = checkReviewPromotionInTx?.(db, m.id, ctx);
      if (!gate?.eligible) return failed('promotion_not_ready', gate?.reason || '改写后的失守证据不足');
    }
    const source = tierSource(db, m, draft.toTier, ctx, isCurrent);
    if (!source) return conflict();
    const next = draft.guard ? normalizeApprovedGuard({
      ...draft.guard, guardId: randomBytes(16).toString('hex'), workspaceHash: m.workspaceHash,
      version: preview.calibration.version, digest: preview.calibration.digest
    }) : null;
    if (draft.guard && !next) return conflict();
    const result = record(db, m, draft.toTier, next, {
      action: 'tier_change', actor: 'approval', reason: draft.reason, now, evidence: { proposalId, ...source }
    }, io);
    if (db.prepare("UPDATE evolution_inbox SET status='approved',decided_ms=? WHERE id=? AND status='pending'")
      .run(now, proposalId).changes !== 1) throw new Error('提案已变化');
    return result;
  });
}

export function rollbackTierChange(rev, ctx, isCurrent) {
  const now = Number(ctx.now || Date.now());
  return change({ ...ctx, now }, (db, io) => {
    const current = readMemorySnapshotInTx(db, rev.memoryId);
    const expected = rev.after;
    // 旧修订按回执到达顺序记录排除项，读取当前配置时已统一排序。两侧须用同一口径。
    const snapshot = rev.evidence?.afterGuard;
    const expectedGuard = normalizeApprovedGuard(snapshot);
    if ((snapshot != null && !expectedGuard) || !current || !rev.before || !expected || current.status !== 'active' ||
        ['id','sourceType','scope','workspaceHash','title','body','contentHash','tier'].some(k => current[k] !== expected[k]) ||
        !isDeepStrictEqual(readGuard(db, current.id), expectedGuard)) return conflict();
    const source = tierSource(db, current, rev.before.tier, ctx, isCurrent);
    if (!source) return conflict();
    const next = rev.evidence?.beforeGuard ? normalizeApprovedGuard(rev.evidence.beforeGuard) : null;
    if (rev.before.tier === 'T3' && (!next || current.health === 'conflicted')) return conflict();
    if (next && !proposalCalibration(db, current, next.patterns)?.[next.mode]) return overLimit();
    if (!markRevisionRolledBackInTx(db, rev.id, now)) return conflict();
    return record(db, current, rev.before.tier, next, {
      action: 'tier_rollback', actor: 'panel', reason: '还原档位修订 #' + rev.id, now, evidence: { rollbackOf: rev.id, ...source }
    }, io);
  });
}

/** 已核实的误拦只对完全相同的工作区、目录和命令收窄。撤销后不会因同一条证据反复生效。 */
export function applyGuardCorrections({ dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  return change({ dataDir, now, skipIfLocked }, (db, io) => {
    const result = [];
    const ids = db.prepare(`SELECT id FROM project_memories WHERE tier='T3' AND status='active' AND source_type='native'
      AND workspace_hash NOT IN (${VERIFICATION_HASHES_SQL})`).all();
    for (const { id } of ids) {
      const m = readMemorySnapshotInTx(db, id);
      const guard = readGuard(db, id);
      if (!guard) continue;
      const at = Number(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(SEEN + id)?.value || 0);
      const events = db.prepare(`SELECT id, detail_json FROM memory_events
        WHERE memory_id=? AND event_type='guard_false_block' AND channel='guard'
        AND id>? AND ts<=? AND NOT ${verificationSql()} ORDER BY id LIMIT 256`).all(id, at, now);
      if (!events.length) continue;
      // 复核回执后可能刚好撤销、恢复或补签。持写锁时以收窄前的许可核对整批证据。
      const permitHash = guardPermitHash(guardPermitBatch(id, guard, { dataDir }));
      if (!permitHash) continue;
      let next = guard;
      const eventIds = [];
      for (const e of events) {
        const detail = json(e.detail_json);
        if (detail?.permitHash !== permitHash) continue;
        const update = narrowCommandGuard(next, { eventType: 'guard_false_block', detail });
        if (update) { next = update; eventIds.push(e.id); }
      }
      db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(SEEN + id, String(events.at(-1).id));
      if (eventIds.length) result.push(record(db, m, m.tier, next, {
        actor: 'auto', action: 'guard_narrow', now, evidence: { eventIds },
        reason: '按已确认的误拦收窄 ' + eventIds.length + ' 个命令上下文'
      }, io));
    }
    return { ok: true, adjustments: result };
  });
}
