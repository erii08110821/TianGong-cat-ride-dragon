/** 按需核对单条记忆。以宿主任务为起点，不能用命中记录充当适用分母。无写回、无自动升档。 */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { resolveEvolutionDbLocation } from './evolution-db-location.mjs';
import { checkDatabasePaths } from './secret-scan.mjs';
import { readEvolveDeliveryConversationsInTx } from './evolution-store.mjs';
import { getAntigravityRoot, readConversationGenerations, readConversationSummaries, isSwarmWorkerName } from './antigravity-db.mjs';
import { readScanMemories, readSignalHistory, revisionAt, triggersAt } from './evolution-attribution.mjs';
import { readVerificationScope } from './verification-scope.mjs';
import { entryTsMs, readTranscriptEntries, displayPathForWorkspace } from './evolution-scan.mjs';
import { extractToolCallsFromEntry, readConversationWorkspaceScopes, readEvidenceFor } from './friction-collector.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { normalizeModelId } from './models.mjs';
import { matchGlob } from './path-glob.mjs';
import { commandClock } from './memory-attribution-operations.mjs';
import { classifyToolResult, pendingToolBatch } from './tool-result.mjs';
import { commandOutcome, matchesOperation } from './memory-outcome.mjs';

// 索引与派工只证明可见。回执晚于操作、来源冲突、版本不符时不借给先前动作。
function visible(history, start, at, revision, memory) {
  const current = e => e.ts < at && revisionAt(memory, e.ts)?.id === revision;
  const events = history.filter(current).sort((a, b) => a.ts - b.ts);
  const firstBody = events.find(e => ['memory_get', 'context_reminder', 'memory_file'].includes(e.channel));
  const reminders = events.filter(e => e.channel === 'context_reminder' && e.ts >= start);
  return {
    channels: [...new Set(events.map(e => e.channel))],
    retrieval: !firstBody ? 'none' : firstBody.channel === 'context_reminder' ? 'prompted' :
      firstBody.channel === 'memory_file' ? 'file' : 'requested',
    reminders: reminders.length,
    repeated: reminders.filter(e => e.ts > firstBody.ts).length
  };
}

// 多次尝试只算一次任务机会。未知、已执行、输出已核验严格分开，不根据回复措辞打分。
export function inspectLearningTurns({ entries, memory, history, workspaceRoot, since, now, complete, ended, evidence }) {
  const turns = [];
  let turn, batch;
  for (const row of entries) {
    const ts = entryTsMs(row);
    if (!ts || ts > now || row.type === 'TRANSCRIPT_GAP') { complete = false; batch = null; continue; }
    if (row.type === 'USER_INPUT' || !turn) {
      turn = { start: ts, models: new Set(), attempts: [], closed: false };
      turns.push(turn);
      batch = null;
    }
    if (row.type === 'GENERIC') {
      const call = batch?.take(row);
      if (!call?.attempt || batch.remaining.has(call) || ts < call.at) continue;
      if (call.kind === 'command' && evidence) {
        const clock = commandClock(call, row, evidence, {}, now, false);
        if (!clock || revisionAt(memory, clock.requested)?.id !== call.attempt.revision) {
          call.attempt.unconfirmed = true;
          continue;
        }
        call.attempt.at = clock.requested;
      }
      const state = classifyToolResult(row);
      call.attempt.state = call.kind === 'command' ? commandOutcome(row, call.output) :
        state === 'completed' ? 'executed' : state;
      continue;
    }
    if (row.type !== 'PLANNER_RESPONSE') continue;
    turn.models.add(row.model ? normalizeModelId(row.model) : '');
    const calls = extractToolCallsFromEntry(row);
    turn.closed = !calls.length && !!row.content?.trim() && row.status === 'DONE';
    batch = pendingToolBatch(calls);
    const version = revisionAt(memory, ts);
    if (ts < since || ts <= memory.adoptedMs || !version?.valid) continue;
    const active = triggersAt(memory, ts);
    for (const [slot, call] of calls.entries()) {
      const match = call.kind === 'command' ? matchesOperation(call, active, workspaceRoot) :
        call.kind === 'edit' && call.editPaths.some(path => active.paths.some(p => matchGlob(p, displayPathForWorkspace(path, workspaceRoot))));
      if (!match) continue;
      call.at = ts;
      call.ts = ts;
      call.requestDone = row.status === 'DONE' && !row.error && !row.cancelled && !row.canceled;
      call.requestStep = row.step_index;
      call.requestLabel = row.created_at || row.timestamp;
      call.slot = slot;
      call.count = calls.length;
      call.output = version.output;
      call.attempt = { at: ts, kind: call.kind, revision: version.id, state: 'unknown' };
      turn.attempts.push(call.attempt);
    }
  }
  return turns.flatMap((t, i) => {
    if (!t.attempts.length) return [];
    const end = turns[i + 1]?.start ?? now + 1;
    const first = t.attempts[0], last = t.attempts.at(-1);
    const mixed = t.attempts.some(a => a.revision !== first.revision || a.kind !== first.kind);
    const verified = complete && ended && t.closed && !mixed && !t.attempts.some(a => a.unconfirmed);
    const seen = visible(history, t.start, first.at, first.revision, memory);
    const all = visible(history, t.start, end, first.revision, memory);
    return {
      model: t.models.size === 1 ? [...t.models][0] : 'mixed', kind: first.kind, revision: first.revision,
      ...seen, reminders: all.reminders, repeated: all.repeated,
      ...(first.unconfirmed ? { retrieval: 'uncertain' } : {}),
      attempts: t.attempts.length, first: first.state, last: last.state,
      outcome: !verified ? 'unknown' : last.state === 'verified' ? 'verified' : last.state === 'mismatch' ? 'mismatch' : 'unknown',
      repaired: verified && last.state === 'verified' && ['failed', 'mismatch'].includes(first.state)
    };
  });
}

export function learningEvidence({ dataDir, appDataDir, wsHash, memoryId, sinceDays, now }) {
  const location = resolveEvolutionDbLocation(dataDir, { migrate: false });
  if (location.state !== 'home') return { ok: false, reason: 'database_unavailable' };
  checkDatabasePaths(location.path);
  const db = new DatabaseSync(location.path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const memories = readScanMemories(db, { dataDir, wsHash, nowMs: now });
    const memory = memories.get(memoryId);
    if (!memory) return { ok: false, reason: 'not_in_scope' };
    const since = now - sinceDays * 86400000;
    const root = getAntigravityRoot(appDataDir);
    const all = readConversationSummaries({ appDataDir: root, sinceModifiedMs: since });
    const scopes = readConversationWorkspaceScopes(all.map(s => s.conversationId), { appDataDir: root, summaryOnly: true });
    const exclude = readEvolveDeliveryConversationsInTx(db);
    const isolation = readVerificationScope(db);
    const counts = { sessions: 0, incomplete: 0, excluded: 0, noMatch: 0, unmatchedRoleOrModel: 0, opportunities: 0 };
    const selected = all.filter(s => {
      const cid = s.conversationId;
      if (!isSafeConversationId(cid) || scopes.get(cid)?.workspaceHash !== wsHash) return false;
      if (exclude.has(cid) || (isolation.excludes(wsHash, cid) && memory.scope !== 'project_private')) {
        counts.excluded++;
        return false;
      }
      return true;
    });
    const ids = selected.map(s => s.conversationId);
    const { timeline, pending } = readSignalHistory(db, new Map([[memoryId, memory]]), ids,
      { untilId: Number.MAX_SAFE_INTEGER, nowMs: now, wsHash, includeEvidence: false });
    for (const e of db.prepare(`SELECT conversation_id cid,ts FROM memory_events WHERE workspace_hash=? AND memory_id=?
      AND event_type='used' AND json_valid(detail_json) AND json_extract(detail_json,'$.relation')='memory_file'`).all(wsHash, memoryId)) {
      timeline.push({ ...e, channel: 'memory_file' });
    }
    db.exec('ROLLBACK');
    const tasks = [];
    for (const s of selected) {
      counts.sessions++;
      const cid = s.conversationId, proof = {};
      const file = join(root, 'brain', cid, '.system_generated/logs/transcript.jsonl');
      const entries = readTranscriptEntries(root, file, proof);
      const complete = proof.complete && !entries.some(e => e.type === 'TRANSCRIPT_GAP');
      if (!complete) counts.incomplete++;
      const history = timeline.filter(e => e.cid === cid);
      const rows = inspectLearningTurns({ entries, memory, history, since, now, complete,
        evidence: readEvidenceFor(root, cid, file), workspaceRoot: scopes.get(cid).workspaceRoot,
        ended: !s.isRunning && (s.killed || s.status === 'CASCADE_RUN_STATUS_IDLE') });
      if (!rows.length) { if (complete) counts.noMatch++; continue; }
      const parent = s.parentConversationId;
      const role = !parent ? (s.agentName || s.nestingDepth ? 'unknown' : 'main') :
        !s.agentName ? 'unknown' : isSwarmWorkerName(s.agentName) ? 'worker' : 'subagent';
      const models = new Set(readConversationGenerations(cid, { appDataDir: root }).map(g => g.normalizedModel));
      for (const r of rows) {
        if (!r.model || !/^[a-z0-9._-]{1,96}$/i.test(r.model) || models.size !== 1 || !models.has(r.model)) r.model = 'unknown';
        if (role === 'unknown' || r.model === 'unknown') counts.unmatchedRoleOrModel++;
        if (!r.channels.length && pending.get(cid)?.has(memoryId)) r.retrieval = 'uncertain';
        tasks.push({ role, ...r });
      }
    }
    counts.opportunities = tasks.length;
    return { ok: true, verificationOnly: isolation.hashes.has(wsHash), memoryId, since, now, counts, tasks };
  } finally { db.close(); }
}
