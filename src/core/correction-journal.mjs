import { createHash } from 'node:crypto';
import { dbDigest } from './legacy-db-guard.mjs';
import { requirePlainPath } from './secret-scan.mjs';

const PREFIX = 'delivery_recovery_row:';
const ARCHIVE = 'delivery_recovery_restored:';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const getMark = db => JSON.parse(db.prepare("SELECT value FROM schema_meta WHERE key='delivery_recovery_v1'").get()?.value || 'null');
const getEntry = (db, id) => JSON.parse(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(PREFIX + id)?.value || 'null');
const eventSql = 'SELECT * FROM main.memory_events WHERE id=?';
const revisionSql = 'SELECT MAX(id) AS id FROM main.memory_revisions WHERE memory_id=?';
const inWindow = (mark, row) => row && row.ts >= mark.since && row.ts <= mark.until;
const open = mark => !mark.done || mark.attributionPending;

export function needsDerivedRecovery(db) {
  const mark = getMark(db);
  return Boolean(mark?.digest && mark.done && mark.attributionPending);
}

export function finishDerivedRecoveryInTx(db) {
  if (!needsDerivedRecovery(db)) return;
  db.prepare(`UPDATE schema_meta SET value=json_set(value,'$.attributionPending',json('false'))
    WHERE key='delivery_recovery_v1'`).run();
}

function saveEntry(db, entry) {
  db.prepare(`INSERT INTO schema_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(PREFIX + entry.id, JSON.stringify(entry));
}

// 只衔接本批上次写入的版本。摘要或修订不符时保留旧日志，让离线核验拒绝覆盖。
function continues(entry, mark, row, revisionId) {
  return !entry || (!entry.removed && entry.id === row.id && entry.batch === mark.digest &&
    entry.revisionId === revisionId && entry.hash === digest(row));
}

// 原始内容只存在独立快照。归因传入写前行（附带的解析字段 detail 不属于原件）。
export function recoveryJournal(db) {
  const mark = getMark(db);
  if (!mark?.digest) return () => {};
  const row = db.prepare(eventSql);
  const revision = db.prepare(revisionSql);
  return (id, proofId = null, prior = null) => {
    const event = row.get(id);
    if (!event) return;
    const entry = getEntry(db, id);
    const revisionId = revision.get(event.memory_id).id;
    let before;
    if (prior) {
      before = { ...prior };
      delete before.detail;
      if (before.id !== id || before.memory_id !== event.memory_id || !continues(entry, mark, before, revisionId)) return;
    }
    if (entry) {
      // 已封账后不扩展普通归因，只衔接原有且能验证前态的纠偏链。
      if (entry.removed || entry.batch !== mark.digest || entry.revisionId !== revisionId || (!before && !open(mark))) return;
      saveEntry(db, { ...entry, hash: digest(event) });
      return;
    }
    // 旧版 done 只表示回填结束，保留其显式纠偏入口；普通删除不借此扩窗。
    if ((mark.journalVersion && !open(mark)) || !inWindow(mark, before || event)) return;
    if (proofId) {
      const proof = getEntry(db, proofId);
      if (!proof || proof.removed || proof.batch !== mark.digest) return;
    } else if (id > mark.end || (before && prior.detail?.source === 'attribution' && !JSON.parse(event.detail_json).correction)) return;
    saveEntry(db, { id, revisionId, batch: mark.digest, hash: digest(event), proofId,
      ...(before && id <= mark.end ? { beforeHash: digest(before) } : {}) });
  };
}

// 在同一事务、DELETE 之前读行。旧版已完成批次只允许撤回已记账的行，不收编日常删除。
export function recordDerivedRemovalInTx(db, id) {
  const mark = getMark(db);
  if (!mark?.digest) return;
  const entry = getEntry(db, id);
  if (!entry && (!open(mark) || id > mark.end)) return;
  const event = db.prepare(eventSql).get(id);
  if (!event || (!entry && !inWindow(mark, event))) return;
  const detail = JSON.parse(event.detail_json);
  if (detail?.source !== 'attribution' || !detail.key) return;
  const revisionId = db.prepare(revisionSql).get(event.memory_id).id;
  if (!continues(entry, mark, event, revisionId)) return;
  saveEntry(db, { ...(entry || { id, revisionId, batch: mark.digest, beforeHash: digest(event) }),
    removed: true, memoryId: event.memory_id, hash: digest(event) });
}

function check(ok) {
  if (!ok) throw new Error('纠偏后事件或记忆修订已变化，不覆盖后续决定');
}

// 旧批不能凭缺行补录。只接受逐项指定的旧误送和同一记忆、同一会话的可核实反证。
function legacyEntry(db, request, mark, original, current) {
  const { id, revisionId, proofId, replay } = request;
  const old = original.get(id);
  check(!mark.journalVersion && Number.isSafeInteger(id) && id <= mark.end && inWindow(mark, old) &&
    old.event_type === 'misdelivered' && old.channel === 'context_reminder' && old.conversation_id);
  const detail = JSON.parse(old.detail_json);
  const delivery = original.get(detail.deliveryId);
  const same = e => e && e.memory_id === old.memory_id && e.conversation_id === old.conversation_id &&
    e.workspace_hash === old.workspace_hash;
  check(detail.source === 'attribution' && detail.key === 'misdelivery/event/' + detail.deliveryId &&
    same(delivery) && delivery.event_type === 'delivered' && delivery.channel === old.channel &&
    digest(delivery) === digest(current.get(delivery.id) || null));
  const entry = { id, revisionId, batch: mark.digest, removed: true, memoryId: old.memory_id, beforeHash: digest(old) };
  if (replay) {
    // 仅转录能证实的失效，须从同一原件在独立副本重放，核验新日志确实撤回了这一行。
    check(!proofId && replay !== db && replay.prepare('PRAGMA query_only').get()?.query_only);
    const replayMark = getMark(replay), witness = getEntry(replay, id);
    check(replayMark?.journalVersion === 2 && replayMark.done && !replayMark.attributionPending &&
      ['since', 'until', 'end', 'digest'].every(key => replayMark[key] === mark[key]) &&
      witness?.removed && Object.entries(entry).every(([key, value]) => witness[key] === value) &&
      !replay.prepare(eventSql).get(id) && replay.prepare(revisionSql).get(old.memory_id).id === revisionId);
    return { ...entry, legacyReplayHash: digest(witness) };
  }
  check(Number.isSafeInteger(proofId));
  const proof = current.get(proofId);
  check(same(proof) && inWindow(mark, proof));
  const evidence = JSON.parse(proof.detail_json);
  check(evidence.source === 'attribution');
  if (proof.event_type === 'used') {
    const ref = evidence.deliveryId || evidence.receiptId;
    check(evidence.key?.startsWith('use/') && Number.isSafeInteger(ref));
    const source = current.get(ref);
    check(same(source) && (source.event_type === 'delivered' ||
      (source.channel === 'memory_get' && JSON.parse(source.detail_json).confirmed === true)));
  } else {
    check(['related', 'failed', 'missed'].includes(proof.event_type) && Number.isSafeInteger(evidence.signalId) &&
      evidence.key === 'signal/' + evidence.signalId && db.prepare(`SELECT 1 FROM friction_signals
        WHERE id=? AND conversation_id=? AND workspace_hash=? AND ts=?`)
        .get(evidence.signalId, old.conversation_id, old.workspace_hash, proof.ts));
  }
  return { ...entry, legacyProofId: proofId, legacyProofHash: digest(proof) };
}

/** 离线恢复只在已核验的独立副本上调用；整批版本冲突则不写。绝不整体替换活动库。 */
export function restoreDerivedBatch(db, snapshot, batch, { legacyRemovals = [] } = {}) {
  if (!db.isTransaction || db === snapshot || !snapshot.prepare('PRAGMA query_only').get()?.query_only) {
    throw new Error('须提供独立的只读原件及待恢复副本事务');
  }
  const mark = getMark(db);
  if (!mark?.done || mark.attributionPending || !batch || batch !== mark.digest) throw new Error('纠偏批次尚未完成或编号不匹配');
  const path = snapshot.prepare('PRAGMA database_list').get().file;
  if (!path || path === db.prepare('PRAGMA database_list').get().file ||
      ['-wal', '-shm', '-journal'].some(suffix => requirePlainPath(path + suffix, { optional: true })) || dbDigest(path) !== batch) {
    throw new Error('纠偏原件与批次不匹配');
  }
  const current = db.prepare(eventSql), original = snapshot.prepare(eventSql);
  const latest = 'SELECT * FROM main.memory_revisions WHERE memory_id=? ORDER BY id DESC LIMIT 1';
  const before = snapshot.prepare(latest), after = db.prepare(latest);
  const entries = new Map();
  for (const { key, value } of db.prepare("SELECT key,value FROM schema_meta WHERE key GLOB 'delivery_recovery_row:*'").all()) {
    const entry = JSON.parse(value);
    check(key === PREFIX + entry.id && entry.batch === batch && Number.isSafeInteger(entry.id));
    entries.set(entry.id, entry);
  }
  for (const request of legacyRemovals) {
    check(!entries.has(request.id));
    entries.set(request.id, legacyEntry(db, request, mark, original, current));
  }
  const duplicate = db.prepare(`SELECT id FROM memory_events WHERE memory_id=? AND id<>? AND CASE WHEN json_valid(detail_json)
    THEN json_extract(detail_json,'$.source')='attribution' AND json_extract(detail_json,'$.key')=? END`);
  const archived = db.prepare('SELECT 1 FROM schema_meta WHERE key=?');
  // 旧版没有为撤回写删除记录。缺少原派生行时不得把部分恢复报告为完整恢复。
  if (!mark.journalVersion) {
    const previous = snapshot.prepare(`SELECT id FROM memory_events WHERE id<=? AND ts BETWEEN ? AND ?
      AND event_type='misdelivered' AND channel='context_reminder' AND json_extract(detail_json,'$.source')='attribution'`);
    for (const { id } of previous.iterate(mark.end, mark.since, mark.until)) {
      if (!current.get(id) && !entries.has(id) && !archived.get(ARCHIVE + id)) {
        throw new Error('旧批次存在未登记的误送撤回，需同批反证，不覆盖后续决定');
      }
    }
  }
  const changes = [];
  for (const entry of entries.values()) {
    const { id, revisionId, removed } = entry;
    const active = current.get(id), old = original.get(id);
    const memoryId = removed ? entry.memoryId : active?.memory_id;
    check(!archived.get(ARCHIVE + id) && (removed ? !active : active && entry.hash === digest(active)));
    const revision = before.get(memoryId) || null;
    check((revision?.id ?? null) === revisionId && digest(revision) === digest(after.get(memoryId) || null));
    if (old) {
      check(id <= mark.end && old.memory_id === memoryId && (!entry.beforeHash || entry.beforeHash === digest(old)));
      const detail = JSON.parse(old.detail_json);
      if (removed) check(inWindow(mark, old) && detail.source === 'attribution' && detail.key);
      if (detail.source === 'attribution' && detail.key) {
        for (const other of duplicate.all(memoryId, id, detail.key)) {
          check(other.id > mark.end && entries.has(other.id));
        }
      }
    } else {
      check(id > mark.end && entry.proofId && entries.has(entry.proofId) &&
        (removed || JSON.parse(active.detail_json).source === 'attribution'));
    }
    changes.push({ entry, old });
  }
  const put = db.prepare(`UPDATE memory_events SET ts=?,event_type=?,conversation_id=?,parent_conversation_id=?,
    is_subsession=?,channel=?,workspace_hash=?,detail_json=? WHERE id=?`);
  const insert = db.prepare(`INSERT INTO memory_events(memory_id,ts,event_type,conversation_id,parent_conversation_id,
    is_subsession,channel,workspace_hash,detail_json,id) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const drop = db.prepare('DELETE FROM memory_events WHERE id=?');
  const remove = db.prepare('DELETE FROM schema_meta WHERE key=?');
  const archive = db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)');
  let count = 0;
  db.exec('SAVEPOINT restore_derived');
  try {
    for (const { entry, old } of changes) {
      const { id, removed } = entry;
      if (old || !removed) {
        const fields = old && [old.ts, old.event_type, old.conversation_id, old.parent_conversation_id,
          old.is_subsession, old.channel, old.workspace_hash, old.detail_json, id];
        const result = !old ? drop.run(id) : removed ? insert.run(old.memory_id, ...fields) : put.run(...fields);
        check(result.changes === 1);
        count++;
      }
      check(archive.run(ARCHIVE + id, JSON.stringify(entry)).changes === 1);
      if (!entry.legacyProofHash && !entry.legacyReplayHash) check(remove.run(PREFIX + id).changes === 1);
    }
    db.exec('RELEASE restore_derived');
    return count;
  } catch (err) {
    db.exec('ROLLBACK TO restore_derived; RELEASE restore_derived');
    throw err;
  }
}
