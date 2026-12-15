/**
 * §8.4 每周校准。仅调普通提案证据数、自动启动线索数和软送达门槛。
 * 不从草案或模型读取设置，不改权限、配额、守卫校准、失守判据与两段 30 天。
 * schema_meta 每周一条，只存计数、决策和数值，不存记忆、命令、会话或项目路径。
 */
import { openEvolutionDb, withEvolutionWriteTransaction } from './evolution-store.mjs';
import { readVerificationScope } from './verification-scope.mjs';

// 全局提案和复审判断可能没有工作区。按原件编号核对，不依赖标题、理由或会话样本是否被截断。
export function verificationEvidenceFilter(db, verification = readVerificationScope(db)) {
  if (!verification.hashes.size) return () => false;
  const lookup = (table, columns) => db.prepare(`SELECT ${columns} FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`);
  const signals = lookup('friction_signals', 'workspace_hash, conversation_id');
  const events = lookup('memory_events', 'workspace_hash, conversation_id');
  const memories = lookup('project_memories', 'workspace_hash');
  const excluded = row => verification.excludes(row.workspace_hash, row.conversation_id);
  const matches = (stmt, ids) => Array.isArray(ids) && ids.length > 0 && stmt.all(JSON.stringify(ids)).some(excluded);
  const single = (stmt, id) => Number.isSafeInteger(id) && matches(stmt, [id]);
  const sessions = ids => Array.isArray(ids) && ids.some(cid => verification.conversations.has(cid));
  return row => {
    if (excluded(row)) return true;
    let proof;
    try { proof = JSON.parse(row.evidence_json) || {}; } catch { proof = {}; }
    const topic = proof.topic || proof;
    return verification.excludes(topic.workspaceHash, topic.conversationId) || sessions(proof.sessions) ||
      sessions(proof.conversationIds) || matches(signals, topic.signalIds) || single(signals, topic.signalId) ||
      matches(events, topic.eventIds) || single(events, topic.eventId) || matches(events, proof.expansionEventIds) ||
      matches(events, topic.snapshot?.promotion?.eventIds) || matches(events, topic.snapshot?.expansion?.eventIds) ||
      matches(memories, topic.memoryIds) || single(memories, row.memory_id || topic.memoryId);
  };
}

const WEEK = 7 * 86_400_000;
const PREFIX = 'evolution_policy_v1:';
const LIMITS = {
  projectSignals: [10, 5, 30],
  globalSignals: [10, 5, 30],
  minEvidenceSessions: [2, 1, 4],
  missedSessions: [2, 2, 4],
  reminderCount: [5, 5, 10]
};

export function normalizeEvolutionPolicy(value) {
  const policy = {};
  for (const [key, [initial, min, max]] of Object.entries(LIMITS)) {
    const n = value?.[key];
    policy[key] = Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : initial;
  }
  return policy;
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const reasons = {
  insufficient: '反馈不足，沿用原门槛',
  balanced: '反馈分散，沿用原门槛',
  stricter: '驳回和撤销占比高，提高证据门槛',
  lighter: '批准占比高，适当降低证据门槛',
  overturned: '剔除后改判比例高，适当降低普通提案门槛'
};

function feedback(values) {
  const { approved, rejected, undone, discarded, overturned } = values;
  return {
    approved: count(approved), rejected: count(rejected), undone: count(undone),
    discarded: count(discarded), overturned: count(overturned),
    overturnRate: count(discarded) ? count(overturned) / discarded : 0
  };
}

export function evolutionPolicyHistoryInTx(db, limit = 52) {
  if (!db) return [];
  const records = db.prepare('SELECT key,value FROM schema_meta WHERE key GLOB ? ORDER BY key DESC LIMIT ?')
    .all(PREFIX + '*', limit);
  return records.map(({ key, value }) => {
    const entry = JSON.parse(value);
    const { ts, sinceMs, extraction, health } = entry;
    if (!count(ts) || key !== PREFIX + String(ts).padStart(16, '0') || !count(sinceMs) ||
        !Object.hasOwn(reasons, extraction) || !Object.hasOwn(reasons, health)) {
      throw new Error('周校准记录损坏');
    }
    return {
      ts, sinceMs, feedback: feedback(entry.feedback), healthFeedback: feedback(entry.healthFeedback),
      extraction, health, extractionReason: reasons[extraction], healthReason: reasons[health],
      before: normalizeEvolutionPolicy(entry.before), after: normalizeEvolutionPolicy(entry.after)
    };
  });
}

export function readEvolutionPolicyInTx(db) {
  return evolutionPolicyHistoryInTx(db, 1)[0]?.after || normalizeEvolutionPolicy();
}

export function readEvolutionPolicy({ dataDir } = {}) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    return readEvolutionPolicyInTx(db);
  } catch {
    return normalizeEvolutionPolicy();
  } finally {
    db?.close();
  }
}

function signals(db, since, now) {
  // 只计本窗口内用户实际作出的决定，不能用模型自报采纳代替批准。
  const excluded = verificationEvidenceFilter(db);
  const inbox = db.prepare(`SELECT status,target_kind,workspace_hash,evidence_json FROM evolution_inbox
    WHERE status IN ('approved','rejected') AND decided_ms > ? AND decided_ms <= ?`);
  const all = { approved: 0, rejected: 0, undone: 0 };
  const health = { ...all };
  for (const row of inbox.iterate(since, now)) {
    if (excluded(row)) continue;
    all[row.status]++;
    if (['memory_update', 'tier_change', 'stale_cleanup'].includes(row.target_kind)) health[row.status]++;
  }
  // 撤销可能跨周，回查原审批依据；合并、拆分等一次复审审批只计一次。
  const proposal = db.prepare('SELECT workspace_hash,evidence_json FROM evolution_inbox WHERE id=?');
  const excludedProposal = id => id && excluded(proposal.get(id) || {});
  const reviews = new Set();
  const undos = db.prepare(`SELECT action,memory_id,evidence_json,
    CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json,'$.proposalId') END AS proposal_id
    FROM memory_revisions WHERE rolled_back_ms > ? AND rolled_back_ms <= ?`);
  for (const row of undos.iterate(since, now)) {
    if (excluded(row) || excludedProposal(row.proposal_id)) continue;
    if (row.action === 'review' && row.proposal_id) {
      if (reviews.has(row.proposal_id)) continue;
      reviews.add(row.proposal_id);
    }
    all.undone++;
    if (['health_adjust', 'tier_change', 'review'].includes(row.action)) health.undone++;
  }
  const exists = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (exists('setting_calibrations')) {
    const settings = db.prepare('SELECT proposal_id FROM setting_calibrations WHERE undone_ms > ? AND undone_ms <= ?');
    for (const row of settings.iterate(since, now)) if (!excludedProposal(row.proposal_id)) all.undone++;
  }
  if (exists('rule_patch_events')) {
    // 关联记忆的规则回滚已记入 memory_revisions，此处补无记忆的回滚及取消排队。
    const patches = db.prepare(
      "SELECT DISTINCT e.proposal_id FROM rule_patch_events e JOIN rule_patch_jobs j ON j.proposal_id=e.proposal_id " +
      "WHERE e.ts > ? AND e.ts <= ? AND (e.status='cancelled' OR (e.status='undone' AND COALESCE(j.revision_id,0)=0))"
    );
    for (const row of patches.iterate(since, now)) if (!excludedProposal(row.proposal_id)) all.undone++;
  }
  // 分母是本周剔除及本周才改判的往周剔除的并集。避免漏掉跨周改判或将同一次改判反复计入。
  const discarded = db.prepare(
    'SELECT r.workspace_hash,r.conversation_id,d.evidence_json,d.overturned_ms FROM evolve_decisions d ' +
    "JOIN evolve_runs r ON r.id=d.run_id WHERE r.status='completed' AND r.kind<>'reconsider' " +
    "AND d.verdict='discarded' AND d.created_ms <= ? AND (d.created_ms > ? OR (d.overturned_ms > ? AND d.overturned_ms <= ?))"
  );
  all.discarded = all.overturned = 0;
  for (const row of discarded.iterate(now, since, since, now)) {
    if (excluded(row)) continue;
    all.discarded++;
    if (row.overturned_ms > since && row.overturned_ms <= now) all.overturned++;
  }
  return { feedback: feedback(all), healthFeedback: feedback(health) };
}

function decide({ approved, rejected, undone, overturnRate, discarded }) {
  const total = approved + rejected + undone;
  if (total >= 3 && (rejected + undone) * 2 >= total) return 'stricter';
  if (discarded >= 3 && overturnRate >= 0.25) return 'overturned';
  if (total < 3) return 'insufficient';
  return approved * 5 >= total * 4 ? 'lighter' : 'balanced';
}

function calibrate(db, now) {
  const last = evolutionPolicyHistoryInTx(db, 1)[0];
  const before = last?.after || normalizeEvolutionPolicy();
  if (last && now < last.ts + WEEK) {
    return { ok: true, skipped: true, reason: 'weekly_limit', policy: before };
  }
  const sinceMs = last?.ts || Math.max(1, now - WEEK);
  const counts = signals(db, sinceMs, now);
  const extraction = decide(counts.feedback);
  const health = decide(counts.healthFeedback);
  const step = reason => reason === 'stricter' ? 1 : ['lighter', 'overturned'].includes(reason) ? -1 : 0;
  const after = normalizeEvolutionPolicy({
    projectSignals: before.projectSignals + step(extraction),
    globalSignals: before.globalSignals + step(extraction),
    minEvidenceSessions: before.minEvidenceSessions + step(extraction),
    missedSessions: before.missedSessions + step(health),
    reminderCount: before.reminderCount + step(health)
  });
  const entry = { ts: now, sinceMs, ...counts, extraction, health, before, after };
  db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)')
    .run(PREFIX + String(now).padStart(16, '0'), JSON.stringify(entry));
  return { ok: true, skipped: false, policy: after, entry };
}

export function calibrateEvolutionPolicy({ dataDir, now = Date.now() } = {}) {
  if (!count(now)) return { ok: false, reason: 'invalid_clock' };
  try {
    const tx = withEvolutionWriteTransaction(db => calibrate(db, now), { dataDir, now });
    return tx.skipped ? { ok: false, reason: tx.reason } : tx.value;
  } catch {
    return { ok: false, reason: 'calibration_failed' };
  }
}
