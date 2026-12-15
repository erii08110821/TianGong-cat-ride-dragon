/**
 * §8.1 采集后的误拦核实。只有本守卫实际拦截、同一调用随后放行、转录确认执行成功才计一次。
 * 不从“没有失败信号”推断成功，不保存命令或输出。转录迟到或暂不可读时留待下轮核实。
 */
import { join } from 'node:path';
import { getAntigravityRoot } from './antigravity-db.mjs';
import { guardCommandHash, matchGuardPatterns, normalizeGuardPatterns } from './command-guard.mjs';
import { SIGNAL_RETENTION_DAYS } from './evolution-contract.mjs';
import { entryTsMs, readTranscriptEntries } from './evolution-scan.mjs';
import {
  checkExclusiveLockSkip, insertMemoryEventInTx, openEvolutionDb, readEvolveDeliveryConversationsInTx,
  withEvolutionWriteTransaction
} from './evolution-store.mjs';
import {
  extractCommandOutcome, extractToolCallsFromEntry, pendingToolBatch, readEvolveSignalScope,
  readConversationWorkspaceScopes, transcriptEntryHash
} from './friction-collector.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import { readVerificationScope } from './verification-scope.mjs';

const PASS_TTL_MS = 10 * 60_000;
const validId = id => isSafeConversationId(id) && safeSignalIdentifier(id) === id;

function safePass(json) {
  try {
    const { guardId, permitHash, commandHash, callHash, mode, passKind, patterns } = JSON.parse(json);
    const matched = normalizeGuardPatterns(patterns);
    if (![guardId, permitHash, commandHash, callHash].every(s => typeof s === 'string') ||
        !/^[a-f0-9]{64}$/.test(permitHash) ||
        !matched || !['warn', 'deny'].includes(mode) || !['retry', 'once'].includes(passKind) ||
        mode === 'deny' && passKind !== 'once' || !/^[a-f0-9]{32}$/.test(guardId) ||
        !/^[a-f0-9]{64}$/.test(commandHash) || !/^(?:[a-f0-9]{64})?$/.test(callHash)) return null;
    return { guardId, permitHash, commandHash, callHash, mode, passKind, patterns: matched };
  } catch { return null; }
}

// 同一守卫撤销再恢复仍沿用编号。必须能找到本次签发下的拦截，不能借另一批的拦截补账。
function matchingBlock(db) {
  const block = db.prepare(
    "SELECT id FROM memory_events WHERE conversation_id=? AND memory_id=? AND workspace_hash=? " +
    "AND channel='guard' AND event_type='guard_block' AND ts BETWEEN ? AND ? AND id<? AND json_valid(detail_json) " +
    "AND json_extract(detail_json,'$.guardId')=? AND json_extract(detail_json,'$.permitHash')=? " +
    "AND json_extract(detail_json,'$.commandHash')=? AND json_extract(detail_json,'$.mode')=? ORDER BY id DESC LIMIT 1"
  );
  return (row, detail) => block.get(row.conversation_id, row.memory_id, row.workspace_hash,
    row.ts - PASS_TTL_MS, row.ts, row.id, detail.guardId, detail.permitHash, detail.commandHash, detail.mode)?.id;
}

// 获取转录前与写入事务中分别取当前范围，登记可能发生在两次核对之间。
function excludedPass(db) {
  const excluded = readEvolveDeliveryConversationsInTx(db);
  const verification = readVerificationScope(db);
  return row => excluded.has(row.conversation_id) || excluded.has(row.parent_conversation_id) ||
    verification.excludes(row.workspace_hash, row.conversation_id) || verification.conversations.has(row.parent_conversation_id);
}

function pendingPasses(db, now) {
  const excluded = excludedPass(db);
  const rows = db.prepare(
    "SELECT * FROM memory_events WHERE channel='guard' AND event_type='guard_pass' AND ts BETWEEN ? AND ? ORDER BY id"
  ).all(now - SIGNAL_RETENTION_DAYS * 86_400_000, now);
  const pending = new Map();
  if (!rows.length) return pending;
  const done = new Set(db.prepare(
    "SELECT json_extract(detail_json,'$.passEventId') AS id FROM memory_events " +
    "WHERE channel='guard' AND event_type='guard_false_block' AND json_valid(detail_json)"
  ).all().map(row => row.id));
  const findBlock = matchingBlock(db);
  for (const row of rows) {
    const cid = row.conversation_id;
    if (done.has(row.id) || !validId(cid) || excluded(row)) continue;
    const detail = safePass(row.detail_json);
    if (!detail) continue;
    const blockEventId = findBlock(row, detail);
    if (!blockEventId) continue;
    if (!pending.has(cid)) pending.set(cid, []);
    pending.get(cid).push({ row, detail, blockEventId });
  }
  return pending;
}

/** 不引用其它命令的回执。无编号调用只有在该批仅有一项时才可顺序配对。 */
function readResults(entries, workspaceHash, now) {
  const calls = [];
  let batch = pendingToolBatch([]);
  for (const entry of entries) {
    const ts = entryTsMs(entry);
    const type = String(entry.type || '').toUpperCase();
    if (!ts || type === 'USER_INPUT' || type === 'TRANSCRIPT_GAP') {
      batch = pendingToolBatch([]);
      continue;
    }
    if (ts > now) continue;
    if (type === 'PLANNER_RESPONSE') {
      const next = extractToolCallsFromEntry(entry);
      if (!next.length) continue;
      batch = pendingToolBatch(next);
      for (const call of next) {
        if (call.toolName.toLowerCase() !== 'run_command' || !call.command) continue;
        const result = {
          ts, callHash: call.callKey || '', commandHash: guardCommandHash(call.command, call.cwd, workspaceHash),
          command: call.command, onlyCall: next.length === 1
        };
        call.result = result;
        calls.push(result);
      }
    } else if (type === 'GENERIC') {
      const call = batch.take(entry);
      const result = call?.result;
      if (!result) continue;
      result.time = ts;
      if (!result.callHash && !result.onlyCall || batch.remaining.has(call)) continue;
      const outcome = extractCommandOutcome(entry.content, entry);
      if (outcome.kind === 'success' && /^Command exited with code 0(?:\s|$)/i.test(outcome.cleanText)) {
        result.receiptHash = transcriptEntryHash(entry);
      }
    }
  }
  return calls;
}

function transcriptStamp(root, path) {
  const st = assertManagedFile(root, path, { bigint: true });
  if (!st?.size) return '';
  return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
}

function confirmedPasses(pending, ctx) {
  const root = getAntigravityRoot(ctx.appDataDir);
  if (!assertManagedFile(root, join(root, 'conversation_summaries.db'))) return [];
  const ids = [...pending.keys()];
  const parents = new Map();
  for (const group of pending.values()) for (const { row } of group) {
    if (validId(row.parent_conversation_id)) parents.set(row.conversation_id, row.parent_conversation_id);
  }
  // 角色判定只查会话摘要和 Hook 提供的父编号，不能为了排除提炼会话先读它的转录。
  const { verdicts } = readEvolveSignalScope([...new Set([...ids, ...parents.values()])], { ...ctx, parents });
  const scopes = readConversationWorkspaceScopes(ids, { appDataDir: root, summaryOnly: true });
  const confirmed = [];
  for (const [cid, passes] of pending) {
    const scope = scopes.get(cid);
    if (verdicts.get(cid) !== false || !scope || scope.pending) continue;
    const eligible = passes.filter(({ row }) => scope.workspaceHash === row.workspace_hash &&
      (!row.parent_conversation_id || verdicts.get(row.parent_conversation_id) === false));
    if (!eligible.length) continue;
    try {
      const path = join(root, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      const stamp = transcriptStamp(root, path);
      if (!stamp) continue;
      const results = readResults(readTranscriptEntries(root, path, {}), scope.workspaceHash, ctx.now);
      for (const pass of eligible) {
        const { detail, row } = pass;
        // 调用须跨过实际放行时刻。命令号缺失而存在多个可能调用时，不能挑一个成功回执。
        const candidates = results.filter(r => r.commandHash === detail.commandHash &&
          (detail.callHash ? r.callHash === detail.callHash : r.ts <= row.ts && (!r.time || r.time >= row.ts)));
        if (candidates.length !== 1) continue;
        const [match] = candidates;
        if (!match.receiptHash || match.ts > row.ts || match.time < row.ts ||
            matchGuardPatterns(detail.patterns, match.command).length !== detail.patterns.length) continue;
        confirmed.push({ ...pass, root, path, stamp, receiptHash: match.receiptHash, time: match.time });
      }
    } catch { /* 不安全或尚未写完的转录不作推断，不妨碍其它会话 */ }
  }
  return confirmed;
}

function commitConfirmed(db, confirmed) {
  const excluded = excludedPass(db);
  const findBlock = matchingBlock(db);
  const get = db.prepare("SELECT * FROM memory_events WHERE id=? AND event_type='guard_pass' AND channel='guard'");
  const duplicate = db.prepare(
    "SELECT 1 FROM memory_events WHERE conversation_id=? AND memory_id=? AND event_type='guard_false_block' " +
    "AND json_valid(detail_json) AND json_extract(detail_json,'$.passEventId')=?"
  );
  let inserted = 0;
  for (const { row, detail, blockEventId, receiptHash, time, root, path, stamp } of confirmed) {
    const { conversation_id: conversationId, parent_conversation_id: parentConversationId, memory_id: memoryId } = row;
    if (excluded(row) ||
        duplicate.get(conversationId, memoryId, row.id) || JSON.stringify(get.get(row.id)) !== JSON.stringify(row) ||
        findBlock(row, detail) !== blockEventId || transcriptStamp(root, path) !== stamp) continue;
    if (insertMemoryEventInTx(db, {
      memoryId, eventType: 'guard_false_block', channel: 'guard', ts: time, conversationId, parentConversationId,
      workspaceHash: row.workspace_hash, isSubsession: Boolean(row.is_subsession),
      detail: { ...detail, blockEventId, passEventId: row.id, receiptHash, exitCode: 0 }
    })) inserted++;
  }
  return inserted;
}

export function reviewCommandGuardResults({ dataDir, appDataDir, now = Date.now(), skipIfLocked = true } = {}) {
  const ctx = { dataDir, appDataDir, now, skipIfLocked };
  const result = { ok: true, skipped: false, checked: 0, inserted: 0 };
  let db;
  try {
    if (checkExclusiveLockSkip(ctx)) return { ...result, skipped: true, reason: 'exclusive_lock' };
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return result;
    const pending = pendingPasses(db, now);
    db.close();
    db = null;
    if (!pending.size) return result;
    for (const group of pending.values()) result.checked += group.length;
    const confirmed = confirmedPasses(pending, ctx);
    if (!confirmed.length) return result;
    const write = withEvolutionWriteTransaction(writer => commitConfirmed(writer, confirmed), ctx);
    return write.skipped ? { ...result, skipped: true, reason: write.reason } : { ...result, inserted: write.value };
  } catch { return { ...result, ok: false, reason: 'guard_review_failed' }; }
  finally { try { db?.close(); } catch { /* 已关闭 */ } }
}
