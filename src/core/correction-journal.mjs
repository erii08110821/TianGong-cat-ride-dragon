import { createHash } from 'node:crypto';

const PREFIX = 'delivery_recovery_row:';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const getMark = db => JSON.parse(db.prepare("SELECT value FROM schema_meta WHERE key='delivery_recovery_v1'").get()?.value || 'null');

// 只登记本次升级实际改动的事件。原始内容在已核验副本中，在线只保存编号、修订和写后摘要。
export function recoveryJournal(db) {
  const mark = getMark(db);
  if (!mark?.digest) return () => {};
  const row = db.prepare('SELECT * FROM memory_events WHERE id=?');
  const revision = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?');
  const add = db.prepare('INSERT OR IGNORE INTO schema_meta(key,value) VALUES(?,?)');
  const known = db.prepare('SELECT 1 FROM schema_meta WHERE key=?');
  return (id, proofId = null) => {
    const event = row.get(id);
    if (!event || event.ts > mark.until || event.ts < mark.since) return;
    if (id > mark.end && !proofId) return;
    if (proofId && !known.get(PREFIX + proofId)) return;
    add.run(PREFIX + id, JSON.stringify({ id, revisionId: revision.get(event.memory_id).id,
      batch: mark.digest, hash: digest(event), proofId }));
  };
}

/** 离线恢复只在已核验的独立副本上调用；整批版本冲突则不写。绝不整体替换活动库。 */
export function restoreDerivedBatch(db, snapshot, batch) {
  if (!db.isTransaction || db === snapshot || !snapshot.prepare('PRAGMA query_only').get()?.query_only) {
    throw new Error('须提供独立的只读原件及待恢复副本事务');
  }
  const mark = getMark(db);
  if (!mark?.done || !batch || batch !== mark.digest) throw new Error('纠偏批次尚未完成或编号不匹配');
  const current = db.prepare('SELECT * FROM memory_events WHERE id=?');
  const original = snapshot.prepare('SELECT * FROM memory_events WHERE id=?');
  const version = 'SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?';
  const before = snapshot.prepare(version), after = db.prepare(version);
  const changes = [];
  for (const { key, value } of db.prepare("SELECT key,value FROM schema_meta WHERE key GLOB 'delivery_recovery_row:*'").all()) {
    const entry = JSON.parse(value);
    const { id, revisionId } = entry;
    const active = current.get(id), old = original.get(id);
    if (!active || key !== PREFIX + id || entry.batch !== batch || entry.hash !== digest(active) ||
        after.get(active.memory_id).id !== revisionId || before.get(active.memory_id).id !== revisionId ||
        (old ? old.memory_id !== active.memory_id || id > mark.end
          : id <= mark.end || !entry.proofId || JSON.parse(active.detail_json).source !== 'attribution')) {
      throw new Error('纠偏后事件或记忆修订已变化，不覆盖后续决定');
    }
    changes.push({ id, key, old });
  }
  const put = db.prepare(`UPDATE memory_events SET ts=?,event_type=?,conversation_id=?,parent_conversation_id=?,
    is_subsession=?,channel=?,workspace_hash=?,detail_json=? WHERE id=?`);
  const drop = db.prepare('DELETE FROM memory_events WHERE id=?');
  const remove = db.prepare('DELETE FROM schema_meta WHERE key=?');
  for (const { id, key, old } of changes) {
    const result = old ? put.run(old.ts, old.event_type, old.conversation_id, old.parent_conversation_id, old.is_subsession,
      old.channel, old.workspace_hash, old.detail_json, id) : drop.run(id);
    if (result.changes !== 1 || remove.run(key).changes !== 1) throw new Error('纠偏副本还原不完整');
  }
  return changes.length;
}
