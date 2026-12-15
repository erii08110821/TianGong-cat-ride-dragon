import { basename, dirname, join } from 'node:path';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';
import { ensureCorrectionBackup, verifyCorrectionBackup } from './correction-backup.mjs';
import { openEvolutionDb, withEvolutionWriteTransaction } from './evolution-store.mjs';

const KEY = 'delivery_recovery_v1';
const WINDOW = 30 * 86_400_000;
const PAGE = 12;
const readMark = db => db.prepare('SELECT value FROM schema_meta WHERE key=?').get(KEY)?.value;

// 只为升级前已经存在的无主记录建一次备份。文件发布和验证不占账本写事务。
// 先冻结旧记录上界，再按会话推进；同一进程中断时，下一轮重放尚未提交水位的页。
export function prepareDeliveryRecovery(opts) {
  const reader = openEvolutionDb({ dataDir: opts.dataDir, readOnly: true });
  if (!reader) return { ok: true, done: true };
  try {
    let raw = readMark(reader);
    let verified = false;
    if (!raw) {
      const version = () => reader.prepare('PRAGMA data_version').get().data_version;
      const initial = version();
      const since = opts.now - WINDOW;
      const end = reader.prepare('SELECT COALESCE(MAX(id),0) AS id FROM memory_events').get().id;
      const legacy = reader.prepare(`SELECT 1 FROM memory_events WHERE id<=? AND ts>=? AND ts<=? AND
        ((channel='dispatch_brief' AND event_type='delivered' AND conversation_id=''
          AND json_extract(detail_json,'$.dispatchSignalId') IS NULL) OR
         (channel='memory_get' AND event_type='related' AND json_extract(detail_json,'$.source')='memory_get_receipt'
          AND json_extract(detail_json,'$.receiptSource') IS NULL AND json_extract(detail_json,'$.confirmed')=0)) LIMIT 1`)
        .get(end, since, opts.now);
      const snapshot = legacy && ensureCorrectionBackup(opts);
      if (legacy && !snapshot?.ok) return { ok: false, reason: snapshot?.reason || 'backup_failed' };
      verified = Boolean(snapshot?.ok);
      const mark = legacy ? { since, until: opts.now, end, cursor: 0, backup: basename(dirname(snapshot.path)), digest: snapshot.digest,
        journalVersion: 2 }
        : { done: true, end };
      const result = withEvolutionWriteTransaction(db => {
        if (version() !== initial) return null;
        db.prepare('INSERT OR IGNORE INTO schema_meta(key,value) VALUES(?,?)').run(KEY, JSON.stringify(mark));
        return readMark(db);
      }, opts);
      raw = result.value;
      if (!raw) return { ok: false, reason: 'snapshot_changed' };
    }
    const mark = JSON.parse(raw);
    if (mark.done === true) return { ok: true, done: true };
    if (!mark.backup || basename(mark.backup) !== mark.backup || !verified && !verifyCorrectionBackup({ dataDir: opts.dataDir,
        path: join(getTiangongBackupsDir(resolveTiangongHomeForData(opts)), mark.backup, 'evolution.db'), digest: mark.digest })) {
      return { ok: false, reason: 'backup_unverified' };
    }
    const rows = reader.prepare(`SELECT conversation_id AS cid,MAX(id) AS last FROM memory_events
      WHERE id>? AND id<=? AND ts BETWEEN ? AND ? AND channel='memory_get' AND event_type='related'
        AND json_extract(detail_json,'$.source')='memory_get_receipt' AND json_extract(detail_json,'$.confirmed')=0
        AND json_extract(detail_json,'$.receiptSource') IS NULL GROUP BY conversation_id ORDER BY last LIMIT ?`)
      .all(mark.cursor, mark.end, mark.since, mark.until, PAGE);
    const calls = rows.length ? reader.prepare(`SELECT id,memory_id,conversation_id,workspace_hash,ts,detail_json
      FROM memory_events WHERE conversation_id IN (SELECT value FROM json_each(?)) AND id<=? AND ts BETWEEN ? AND ?
        AND channel='memory_get' AND event_type='related' AND json_extract(detail_json,'$.source')='memory_get_receipt'
        AND json_extract(detail_json,'$.confirmed')=0 AND json_extract(detail_json,'$.receiptSource') IS NULL ORDER BY id`)
      .all(JSON.stringify(rows.map(r => r.cid)), mark.end, mark.since, mark.until) : [];
    // 末页只表示送达回填结束。最后一轮派生归因仍属于本批，提交成功（包括空计划）才封账。
    const done = rows.length < PAGE;
    return { ok: true, raw, calls, next: { ...mark, cursor: rows.at(-1)?.last ?? mark.end, done, attributionPending: done } };
  } finally { reader.close(); }
}

export function finishDeliveryRecovery(page, opts) {
  if (page.done) return;
  const result = withEvolutionWriteTransaction(db => db.prepare('UPDATE schema_meta SET value=? WHERE key=? AND value=?')
    .run(JSON.stringify(page.next), KEY, page.raw).changes, opts);
  if (result.value !== 1) throw new Error('历史回填水位已变化，下一轮复核');
}
