/** 只在旧结论确实被自动调整或提案引用时暂停后续自动治理，不影响独立修订与撤销。 */
export function hasPendingCorrectionInTx(db, memoryId) {
  return Boolean(db.prepare(`SELECT 1 FROM memory_events WHERE memory_id=? AND event_type='related'
    AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.correction.state')='review'
      AND json_extract(detail_json,'$.correction.dependent')=1 END
    AND NOT EXISTS (SELECT 1 FROM memory_revisions r WHERE r.memory_id=memory_events.memory_id
      AND r.id>json_extract(memory_events.detail_json,'$.correction.checkedRevision') AND r.actor IN ('approval','panel','user')
      AND r.rolled_back_ms IS NULL) LIMIT 1`).get(memoryId));
}

// 只处理已存在的派生结论；保留事件编号、线索编号及原判摘要，不存命令和正文副本。
export function correctionFor(db, prior, version, reason) {
  if (prior.detail.correction) return prior.detail.correction;
  const latest = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?').get(prior.memory_id).id || 0;
  const depends = db.prepare(`SELECT id FROM memory_revisions WHERE memory_id=? AND action='health_adjust'
    AND rolled_back_ms IS NULL AND EXISTS (SELECT 1 FROM json_each(evidence_json,'$.eventIds') WHERE value=?)`)
    .all(prior.memory_id, prior.id).map(r => r.id);
  const proposals = db.prepare(`SELECT id FROM evolution_inbox WHERE status IN ('approved','pending')
    AND EXISTS (SELECT 1 FROM json_each(evidence_json,'$.eventIds') WHERE value=?)`).all(prior.id).map(r => r.id);
  return { state: 'review', reason, original: prior.detail.wasMissed ? 'missed' : prior.event_type, originalId: prior.id,
    actionRevision: version?.id || null, checkedRevision: latest, adjustments: depends, proposals,
    dependent: Boolean(depends.length || proposals.length) };
}
