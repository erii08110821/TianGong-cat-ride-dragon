/**
 * §7.1、§8.1 采集后的逐条归因。只读快照阶段取证，短写事务提交账本及处理标志。
 * processed=2 表示已有证据，不冒充人工审阅。晚到的旧编号、送达、父关系每轮同样参与核对。
 */
import {
  finishDerivedRecoveryInTx, needsDerivedRecovery, recordDerivedRemovalInTx, recoveryJournal
} from './correction-journal.mjs';
import { readVerificationScope } from './verification-scope.mjs';
import { correctionFor } from './memory-correction.mjs';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getAntigravityRoot, readConversationSummaries } from './antigravity-db.mjs';
import { readConversationEvolveVerdicts, readConversationWorkspaceScopes, readEvolveSignalScope } from './friction-collector.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { assertManagedFile, readManagedRecord, unsafeMemoryPath } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { matchCommandPattern } from './memory-delivery-format.mjs';
import { EVOLVE_SIGNAL_TYPES, SIGNAL_RETENTION_DAYS } from './evolution-contract.mjs';
import { noiseEditSql } from './evolution-noise.mjs';
import {
  checkExclusiveLockSkip, dispatchCandidateKey, excludeEvolveDeliveriesInTx, insertMemoryEventInTx, openEvolutionDb,
  readEvolveDeliveryConversationsInTx, withEvolutionWriteTransaction
} from './evolution-store.mjs';
import {
  correctedMemoryIds, readScanMemories, readSignalHistory, revisionAt, signalActionTime, signalMemoryRelation, triggersAt
} from './evolution-attribution.mjs';
import {
  prepareEvolutionSignal, describeCluster, displayPathForWorkspace, restrictBlueprintContext
} from './evolution-scan.mjs';
import { inspectDeliveredConversation } from './memory-attribution-operations.mjs';
import { readMemoryHealthWindow } from './memory-health.mjs';

const FAILURE_TYPES = new Set(['cmd_fail', 'gate_intercept', 'degrade_event', 'user_feedback', 'user_correction', 'review_defect']);
const DAY = 86_400_000;
const SIGNALS = [...EVOLVE_SIGNAL_TYPES, 'cmd_fail_then_fix', 'user_correction'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeId = cid => isSafeConversationId(cid) && safeSignalIdentifier(cid) === cid;
const clean = (value, max) => redactCredentialText(String(value || '')).slice(0, max);
const keyOf = (id, key) => id + '/' + key;
const deliveryKey = d => d.receiptId ? 'receipt/' + d.receiptId : d.deliveryId ? 'event/' + d.deliveryId : 'signal/' + d.deliverySignalId;
const deliveryRef = d => d ? {
  deliveredMs: d.ts, ...(d.receiptId ? { receiptId: d.receiptId } :
    d.deliveryId ? { deliveryId: d.deliveryId } : { deliverySignalId: d.deliverySignalId })
} : {};

function parse(json) {
  try { return JSON.parse(json) || {}; } catch { return {}; }
}

// 不保存命令中的路径、参数原值或代码正文作为触发器。只接受解释器内联选项与带引号的搜索模式。
function commandPattern(command, category) {
  if (!['pwsh_parser_error', 'inline_script_syntax', 'regex_parse_error'].includes(category) || !/\\["']/.test(command)) return '';
  const head = /(?:^|[;&|(\r\n])\s*(node|python(?:3(?:\.\d+)?)?|py|pwsh|powershell|rg|grep|git\s+grep)(?:\.exe)?\s+/gi;
  for (const match of command.matchAll(head)) {
    const tool = match[1].toLowerCase();
    const tokens = command.slice(match.index + match[0].length, match.index + match[0].length + 240).trim().split(/\s+/, 7);
    const words = [tool];
    for (const token of tokens) {
      if (['rg', 'grep', 'git grep'].includes(tool) && /^["']/.test(token)) {
        words.push(':escaped_quote');
        return words.join(' ');
      }
      if (!/^-(?:[a-zA-Z0-9]{1,6}|-(?:input-type=(?:module|commonjs)|eval|regexp|line-number|ignore-case|no-heading)|command|noprofile|noninteractive)$/i.test(token)) break;
      words.push(token);
      if ((tool === 'node' && /^(-e|--eval)$/.test(token)) ||
          (/^py/.test(tool) && token === '-c') ||
          (/^(pwsh|powershell)$/.test(tool) && /^-(?:c|command)$/i.test(token))) return [...words, ':escaped_quote'].join(' ');
    }
  }
  return '';
}

function features(topic, input) {
  if (topic.key === 'user_feedback:acted_before_answer') return [{ kind: 'behavior', value: 'answer_before_act' }];
  if (topic.type !== 'cmd_fail') return [];
  const out = [];
  const command = String(input.payload.command || input.row.target || '');
  if (/^[a-z][a-z0-9_]{1,63}$/.test(topic.category) && !['other', 'unknown'].includes(topic.category)) {
    out.push({ kind: 'error_category', value: topic.category });
  }
  const value = commandPattern(command, topic.category);
  if (value && matchCommandPattern(value, command)) out.push({ kind: 'command', value });
  else if (/^[a-f0-9]{16}$/.test(input.row.fingerprint)) out.push({ kind: 'fingerprint', value: input.row.fingerprint });
  return out;
}

// 相对文件、JSON 键及可选标量。未登记工作区、链接、权限/编码错误或读取不全不推断失效。
function checkFact(root, fact) {
  const file = fact?.file;
  if (typeof file !== 'string' || !file || unsafeMemoryPath(file) || /[:\\]/.test(file) ||
      file.split('/').some(part => !part || part === '.' || part === '..')) return null;
  if (fact.key !== undefined && (!/\.json$/i.test(file) || typeof fact.key !== 'string' || !fact.key ||
      fact.key.length > 160 || unsafeMemoryPath(fact.key) || fact.key.split('.').some(part => !part) ||
      (fact.value != null && !['string', 'number', 'boolean'].includes(typeof fact.value)))) return null;
  try {
    const path = join(root, file);
    const st = assertManagedFile(root, path);
    if (!st) return false;
    if (fact.key === undefined) return true;
    let actual = readManagedRecord(root, path).value;
    if (!actual) return null;
    for (const key of fact.key.split('.')) {
      if (!actual || typeof actual !== 'object' || !Object.hasOwn(actual, key)) return false;
      actual = actual[key];
    }
    return !Object.hasOwn(fact, 'value') || fact.value === actual;
  } catch { return null; }
}

function verifiedRoot(roots, hash) {
  const root = roots?.get?.(hash);
  if (!root || !hash || !isAbsolute(root) || unsafeMemoryPath(root)) return '';
  try {
    return lstatSync(root).isDirectory() && workspaceHash(root) === hash ? root : '';
  } catch { return ''; }
}

function observeFacts(db, snapshots, roots, nowMs, plan) {
  const latest = db.prepare(`SELECT event_type,detail_json FROM memory_events
    WHERE memory_id=? AND event_type IN ('anchor_verified','anchor_broken')
      AND ts BETWEEN ? AND ? ORDER BY ts DESC,id DESC`);
  for (const m of snapshots.values()) {
    if (m.sourceType !== 'native' || !m.scope.startsWith('project_') || !Array.isArray(m.sourceEvidence.facts)) continue;
    const root = verifiedRoot(roots, m.workspaceHash);
    if (!root) continue;
    // 旧正文的核验不在本次健康观察期内。命中计数变化不能代替正文修订。
    let window;
    try { window = readMemoryHealthWindow(db, m, nowMs); } catch (err) {
      if (err instanceof SyntaxError) continue;
      throw err;
    }
    if (window.contentMs > nowMs) continue;
    const history = new Map();
    for (const e of latest.iterate(m.id, window.contentMs, nowMs)) {
      const key = parse(e.detail_json).anchorKey;
      if (!history.has(key)) history.set(key, e.event_type);
    }
    for (const f of m.sourceEvidence.facts.slice(0, 20)) {
      const ok = checkFact(root, f);
      if (ok === null) continue;
      const anchorKey = 'fact:' + digest(f);
      const type = ok ? 'anchor_verified' : 'anchor_broken';
      if (history.get(anchorKey) === type) continue;
      history.set(anchorKey, type);
      const key = anchorKey + '/' + nowMs;
      plan.set({ memoryId: m.id, workspaceHash: m.workspaceHash }, type, nowMs, key,
        { anchorKey, file: clean(f.file, 180), ...(f.key ? { configKey: clean(f.key, 160) } : {}) });
    }
  }
}

function observeCorrections(db, nowMs, plan) {
  const corrections = new Map();
  const revisions = db.prepare(`SELECT id,memory_id,ts,reason,evidence_json,rolled_back_ms,action,
      CASE WHEN json_valid(before_json) THEN json_extract(before_json,'$.workspaceHash') END AS workspace
    FROM memory_revisions WHERE actor='model' AND action IN ('update','forget') AND ts<=? AND reason<>''`);
  for (const r of revisions.iterate(nowMs)) {
    const reason = clean(r.reason, 300);
    const key = 'revision/' + r.id;
    if (!/(?:过时|不再适用|不适用|已经失效|\boutdated\b|\bno longer applies\b)/i.test(reason) ||
        /(?:未|没|没有|并非|不是|是否|如果|可能|没有证据)[^。！？\n]{0,8}(?:过时|不适用|失效)|\bnot\s+outdated\b/i.test(reason)) continue;
    if (r.rolled_back_ms && r.rolled_back_ms <= nowMs) {
      plan.drop(r.memory_id, key);
      continue;
    }
    const cid = parse(r.evidence_json).conversationId;
    if (plan.verification.excludes(r.workspace, cid)) continue;
    if (safeId(cid)) {
      const pair = keyOf(r.memory_id, cid);
      corrections.set(pair, Math.max(corrections.get(pair) || 0, r.ts));
    }
    plan.set({ memoryId: r.memory_id, workspaceHash: r.workspace || '', channel: 'memory_' + r.action, conversationId: safeId(cid) ? cid : '' },
      'corrected', r.ts, key, { revisionId: r.id, reason, relation: 'revision' });
  }
  return corrections;
}

function planChanges(db, nowMs) {
  const previous = new Map(), pending = new Map(), remove = new Set(), mark = new Set();
  for (const e of db.prepare("SELECT * FROM memory_events WHERE ts<=? AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.source')='attribution' END").iterate(nowMs)) {
    const detail = parse(e.detail_json);
    if (detail.key) previous.set(keyOf(e.memory_id, detail.key), { ...e, detail });
  }
  return {
    previous, mark, pending, remove, exclude: new Set(),
    set(base, eventType, ts, key, detail) {
      const id = keyOf(base.memoryId, key);
      const prior = previous.get(id);
      const event = {
        conversationId: '', parentConversationId: '', isSubsession: false, workspaceHash: '', channel: '',
        ...base, ts, eventType, detail: { source: 'attribution', key, ...detail }
      };
      event.workspaceHash = safeSignalIdentifier(event.workspaceHash);
      // 未变化的既有证据不发生写入，可跳过再次深度检查。新增与更新走同一套完整值检查。
      if (prior && prior.event_type === eventType && prior.ts === ts && prior.channel === event.channel &&
          prior.conversation_id === event.conversationId && prior.parent_conversation_id === event.parentConversationId &&
          Boolean(prior.is_subsession) === event.isSubsession && prior.workspace_hash === event.workspaceHash &&
          prior.detail_json === JSON.stringify(event.detail)) return;
      const safe = redactCredentialsDeep(event.detail);
      if (safe.failed || !safe.value?.key) throw new Error('证据未通过核验');
      event.detail = safe.value;
      const json = JSON.stringify(event.detail);
      if (Buffer.byteLength(json) > 8192) throw new Error('证据超限');
      pending.set(id, { event, json, prior });
    },
    drop(memoryId, key) {
      const prior = previous.get(keyOf(memoryId, key));
      if (prior) remove.add(prior.id);
    }
  };
}

function commitPlan(db, plan) {
  excludeEvolveDeliveriesInTx(db, plan.exclude);
  const recordRecovery = recoveryJournal(db);
  const update = db.prepare('UPDATE memory_events SET event_type=?,ts=?,channel=?,conversation_id=?,parent_conversation_id=?,is_subsession=?,workspace_hash=?,detail_json=? WHERE id=? AND memory_id=? AND event_type=? AND detail_json=?');
  let inserted = 0, updated = 0;
  for (const { prior, event, json } of plan.pending.values()) {
    if (prior) {
      const correction = event.detail.correction;
      if (correction && !prior.detail.correction) {
        const latest = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?').get(event.memoryId).id || 0;
        if (latest !== correction.checkedRevision || prior.id !== correction.originalId) throw new Error('纠偏依据已变化');
      }
      if (update.run(event.eventType, event.ts, event.channel, event.conversationId, event.parentConversationId,
        Number(event.isSubsession), event.workspaceHash, json, prior.id, event.memoryId, prior.event_type,
        prior.detail_json).changes !== 1) throw new Error('归因原件已变化');
      const proofId = event.detail.deliveryId || event.detail.receiptId || prior.detail.deliveryId || prior.detail.receiptId;
      recordRecovery(prior.id, correction ? null : proofId || null, prior);
      updated++;
    } else {
      const id = insertMemoryEventInTx(db, event);
      if (!id) throw new Error('证据未入库');
      const proofId = event.detail.deliveryId || event.detail.receiptId;
      if (proofId) recordRecovery(id, proofId);
      inserted++;
    }
  }
  const drop = db.prepare('DELETE FROM memory_events WHERE id=?');
  for (const id of plan.remove) {
    recordDerivedRemovalInTx(db, id);
    if (drop.run(id).changes !== 1) throw new Error('归因撤回原件已变化');
  }
  const mark = db.prepare('UPDATE friction_signals SET processed=2 WHERE id=? AND processed=0');
  for (const id of plan.mark) mark.run(id);
  finishDerivedRecoveryInTx(db);
  return { ok: true, inserted, updated, removed: plan.remove.size, attributed: plan.mark.size };
}

function metadata(root, ids, collected) {
  const summaries = new Map();
  try {
    if (!ids.length || !assertManagedFile(root, join(root, 'conversation_summaries.db'))) return summaries;
    const missing = ids.filter(cid => !collected.has(cid));
    if (missing.length) {
      for (const cid of missing) collected.set(cid, null);
      for (const s of readConversationSummaries({ appDataDir: root, conversationIds: missing })) {
        collected.set(s.conversationId, s);
      }
    }
    for (const cid of ids) if (collected.get(cid)) summaries.set(cid, collected.get(cid));
  } catch { /* 摘要缺失不能凭空推断子会话或结束 */ }
  return summaries;
}

function disposition({ row, payload }, topic) {
  const command = topic.type === 'cmd_fail' ? clean(payload.command || row.target, 420) : '';
  const quote = clean(payload.quote, 320);
  return {
    signalId: row.id, signalType: row.signal_type, category: clean(topic.category, 80),
    ...(command ? { command } : {}), ...(quote ? { quote } : {}),
    // 旧信号记录的退出码不是独立的转录核验结果。
    ...(topic.type === 'cmd_fail' ? {
      actionMs: signalActionTime({ row, payload }),
      reportedExitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : null
    } : {})
  };
}

function pairKey(cid, ts, fp, command) {
  return digest([cid, ts, fp || '', command || '']);
}

function attributeWorkspace(db, group, opts, plan) {
  const { root, dataDir, nowMs, snapshots, summaries: allSummaries, workspaceRoots, corrections } = opts;
  const { wsHash, rows, ids } = group;
  const memories = readScanMemories(db, { dataDir, wsHash, nowMs, snapshots });
  // 验收工程仍要验证本项目的真实送达和操作。不得用其任务为全局或其他作用域生成新结论。
  if (plan.verification.hashes.has(wsHash)) {
    for (const [id, memory] of memories) if (memory.scope !== 'project_private') memories.delete(id);
  }
  if (!memories.size) return;
  const inputs = rows.map(source => ({ ...prepareEvolutionSignal(source), processed: source.processed }));
  restrictBlueprintContext(inputs, wsHash, root);
  for (const { row } of inputs) if (safeId(row.conversation_id)) ids.add(row.conversation_id);
  const conversations = [...ids];
  const summaries = metadata(root, conversations, allSummaries);
  const { deliveries, children, timeline, pending } = readSignalHistory(db, memories, conversations, {
    wsHash, untilId: Number.MAX_SAFE_INTEGER, nowMs, includeEvidence: false
  });
  const withDelivery = [...deliveries.keys()].filter(cid => summaries.has(cid));
  const scopes = withDelivery.length ? readConversationWorkspaceScopes(withDelivery, { appDataDir: root, summaryOnly: true }) : new Map();
  const participants = new Map();
  for (const d of timeline) {
    const { cid, memoryId } = d;
    if (!participants.has(cid)) participants.set(cid, new Map());
    const all = participants.get(cid);
    if (!all.has(memoryId)) all.set(memoryId, {
      id: memoryId, first: deliveries.get(cid).get(memoryId), memory: memories.get(memoryId), reminders: [], failures: []
    });
    if (d.channel === 'context_reminder') all.get(memoryId).reminders.push(d);
    if (d.channel === 'memory_get') (all.get(memoryId).gets ??= []).push(d);
  }
  function baseFor(id, cid, d, payload = {}) {
    const parent = summaries.get(cid)?.parentConversationId || d?.parent || payload.parentConversationId;
    const parentConversationId = safeId(parent) && parent !== cid ? parent : '';
    return {
      memoryId: id, workspaceHash: wsHash, conversationId: cid, parentConversationId,
      isSubsession: Boolean(cid && (parentConversationId || children.has(cid) || payload.isChild || payload.isSubsession)),
      channel: d?.channel || ''
    };
  }

  const failures = new Set();
  let normRoot;
  for (const input of inputs) {
    const { row, payload, processed } = input;
    const topic = describeCluster(input);
    if (topic.noise) continue;
    const cid = safeId(row.conversation_id) ? row.conversation_id : '';
    if (row.signal_type === 'cmd_fail_then_fix') continue;
    if (topic.type === 'repeat_file_edit') {
      normRoot ??= verifiedRoot(workspaceRoots, wsHash);
      input.relativePath = displayPathForWorkspace(payload.filePath || row.target, normRoot);
    }
    const commandTs = signalActionTime(input);
    for (const m of memories.values()) {
      const id = m.memoryId;
      if (!(m.adoptedMs > 0 && commandTs > m.adoptedMs)) continue;
      const key = 'signal/' + row.id;
      const previous = plan.previous.get(keyOf(id, key));
      const active = triggersAt(m, commandTs);
      const matched = signalMemoryRelation(active, topic, input);
      const relation = matched || previous?.detail.relation;
      if (!relation) continue;
      const participant = participants.get(cid)?.get(id);
      const d = participant?.first.ts < commandTs ? participant.first : null;
      const base = baseFor(id, cid, d, payload);
      // 摘要暂不可用时保留先前已证实的父链。蓝图失去认证时 cid 被清空，必须同步撤回。
      if (cid && previous?.conversation_id === cid && !summaries.has(cid) && previous.is_subsession && !base.isSubsession) {
        base.isSubsession = true;
        if (safeId(previous.parent_conversation_id)) base.parentConversationId = previous.parent_conversation_id;
      }
      const waiting = !d && pending.get(cid)?.get(id) <= commandTs;
      let type = !cid || waiting || !FAILURE_TYPES.has(row.signal_type) ? 'related' : d ? 'failed' : 'missed';
      let correction = previous?.detail.correction;
      // 迟到实送能证伪漏送，不能凭旧主题、命令族或错误大类推断失守。
      // 精确指纹、显式纠正或当时操作与类别同时命中，才有独立的适用依据。
      const wasMissed = previous?.event_type === 'missed' || previous?.detail.wasMissed;
      if (!correction && wasMissed && d) {
        const version = revisionAt(m, commandTs);
        const same = version?.valid && version.id === revisionAt(m, d.ts)?.id;
        // 早期显式映射无历史修订。仅当时已明确生效的内联脚本约束且真实命令也匹配才作正判。
        const inline = matched === 'error_category' && active.category === 'powershell_cli' &&
          topic.category === 'inline_script_syntax' && ['node -e', 'python -c', 'python3 -c']
            .some(pattern => matchCommandPattern(pattern, payload.command || row.target));
        const specific = matched === 'explicit' || matched === 'fingerprint' ||
          (matched === 'error_category' && active.failureCommands?.some(p => matchCommandPattern(p, payload.command || row.target)));
        if (!(same && (specific || inline)) && !(inline && !m.versions)) {
          correction = correctionFor(db, previous, version, same ? 'applicability' : 'revision');
        }
      }
      if (correction) type = 'related';
      const detail = { ...disposition(input, topic), relation, ...deliveryRef(d), features: features(topic, input),
        ...(waiting ? { deliveryPending: true, ...(wasMissed ? { wasMissed: true } : {}) } : {}),
        ...(correction ? { correction } : {}) };
      if (participant) {
        participant.relatedSignal = true;
        if (correction) participant.pendingReview = true;
      }
      if (type === 'failed') participant.failures.push(commandTs);
      if (topic.type === 'cmd_fail') failures.add(pairKey(cid, row.ts, row.fingerprint, payload.command));
      plan.set(base, type, row.ts, key, detail);
      if (topic.type === 'user_correction' || (topic.type === 'user_feedback' && correctedMemoryIds(payload.quote).includes(id))) {
        plan.set(base, 'corrected', row.ts, 'correction/' + row.id, detail);
      }
      if (!processed) plan.mark.add(row.id);
    }
  }
  for (const { row, payload, processed } of inputs) {
    if (processed || row.signal_type !== 'cmd_fail_then_fix') continue;
    const original = failures.has(pairKey(row.conversation_id, payload.failedTs, row.fingerprint, payload.failedCommand));
    if (original) plan.mark.add(row.id);
  }
  for (const [cid, byMemory] of participants) {
    const scope = scopes.get(cid);
    const summary = summaries.get(cid);
    const facts = scope?.workspaceHash === wsHash
      ? inspectDeliveredConversation({ root, cid, scope, summary, participants: [...byMemory.values()], nowMs }) : null;
    for (const part of byMemory.values()) {
      const { id, first, reminders, failures: contrary } = part;
      const corrected = corrections.get(keyOf(id, cid));
      if (corrected > first.ts) contrary.push(corrected);
      const base = baseFor(id, cid, first);
      const uses = facts?.uses.get(id)?.slice() || [];
      for (const d of part.gets || []) uses.push({ ts: d.ts, relation: 'memory_get', delivery: d });
      for (const { ts, relation, delivery, entryHash } of uses) {
        const d = delivery || first;
        const key = 'use/' + (entryHash || deliveryKey(d));
        plan.set(baseFor(id, cid, d), 'used', ts, key + '/' + digest(cid), {
          relation, ...deliveryRef(d), ...(entryHash ? { entryHash } : {})
        });
      }
      const heldKey = 'held/' + digest(cid);
      // 全文回读、关键词、引用只能证明接触了这条记忆。守住还需要独立、成功的相关操作。
      const applied = uses.some(u => ['command', 'path', 'behavior'].includes(u.relation));
      const uncertain = part.pendingReview || facts?.uncertain.has(id) || !applied;
      if (facts?.ended && uses.length && !contrary.length && !uncertain && uses.every(u => u.ts <= facts.last)) {
        plan.set(base, 'held', facts.last, heldKey, { ...deliveryRef(first), relation: 'session_end' });
      } else if (contrary.length || summary?.isRunning || (facts && (!facts.ended || uncertain))) {
        plan.drop(id, heldKey);
      }
      for (const reminder of reminders) {
        if (!reminder.deliveryId) continue;
        const key = 'misdelivery/' + deliveryKey(reminder);
        const previous = plan.previous.get(keyOf(id, key));
        // 沿用全会话相关性保护。读取早于提醒不能证明提醒有效，也不能在补证后仍断言完全无关。
        if (previous?.detail.correction) continue;
        if (previous?.event_type === 'misdelivered' && part.gets?.length) {
          const reason = part.gets.some(d => d.ts > reminder.ts) ? 'late_read' : 'read_before_reminder';
          const correction = correctionFor(db, previous, revisionAt(part.memory, reminder.ts), reason);
          plan.set(baseFor(id, cid, reminder), 'related', previous.ts, key, { ...previous.detail, correction });
        } else if (uses.length || part.relatedSignal || corrected || facts?.related.has(id) ||
            summary?.isRunning || (facts && !facts.ended)) {
          plan.drop(id, key);
        } else if (facts?.ended && facts.last > reminder.ts) {
          const trigger = reminder.trigger;
          plan.set(baseFor(id, cid, reminder), 'misdelivered', facts.last, key, {
            ...deliveryRef(reminder), relation: 'session_end',
            ...(trigger?.kind && trigger.value ? { trigger: { kind: clean(trigger.kind, 40), value: clean(trigger.value, 160) } } : {})
          });
        }
      }
    }
  }
}

function collectPlan(db, opts) {
  const { nowMs, workspaceRoots } = opts;
  const plan = planChanges(db, nowMs);
  plan.verification = readVerificationScope(db);
  const corrections = observeCorrections(db, nowMs, plan);
  const start = db.prepare("SELECT MIN(created_ms) AS t FROM project_memories WHERE status='active' AND created_ms<=?").get(nowMs).t;
  if (start == null) return plan;
  const groups = new Map();
  const group = wsHash => {
    if (!groups.has(wsHash)) groups.set(wsHash, { wsHash, ids: new Set(), rows: [] });
    return groups.get(wsHash);
  };
  const cutoff = Math.max(start, nowMs - SIGNAL_RETENTION_DAYS * DAY);
  const observed = db.prepare('SELECT *,' + noiseEditSql({ untilTs: nowMs }) +
    ' AS noiseEdit FROM friction_signals WHERE ts>=? AND ts<=? AND signal_type IN (' + SIGNALS.map(() => '?').join(',') + ') ORDER BY ts,id');
  for (const row of observed.iterate(start, nowMs, ...SIGNALS)) group(row.workspace_hash).rows.push(row);
  const delivered = db.prepare(`SELECT workspace_hash, conversation_id, ts >= ? AS recent,
      event_type='delivered' AND channel <> 'dispatch_brief' AS stable,
      CASE WHEN is_subsession AND channel='context_reminder' THEN parent_conversation_id END AS root
    FROM memory_events WHERE conversation_id <> '' AND ts BETWEEN ? AND ?
      AND ((event_type='delivered' AND (ts >= ? OR channel IN ('context_reminder','memory_get'))) OR
           (event_type='related' AND channel='memory_get' AND ts >= ?))
    UNION SELECT workspace_hash,conversation_id,1,0,NULL FROM friction_signals
      WHERE signal_type='memory_hit' AND ts BETWEEN ? AND ?`);
  const stable = new Set(), parents = new Map();
  for (const r of delivered.iterate(cutoff, start, nowMs, cutoff, cutoff, cutoff, nowMs)) {
    if (!safeId(r.conversation_id)) continue;
    if (r.recent) group(r.workspace_hash).ids.add(r.conversation_id);
    if (r.stable) stable.add(r.conversation_id);
    if (r.root && r.root !== r.conversation_id && safeId(r.root)) parents.set(r.conversation_id, r.root);
  }
  for (const r of db.prepare("SELECT DISTINCT workspace_hash FROM project_memories WHERE scope IN ('project_private','project_shared') AND status='active' AND source_type='native' AND source_evidence_json LIKE '%\"facts\"%'").iterate()) group(r.workspace_hash);
  // Hook 送达独立于采集窗口。提炼会话及未决父链不能从送达记录绕过采集器重新参与归因。
  const candidates = new Set();
  for (const { ids, rows } of groups.values()) {
    for (const cid of ids) candidates.add(cid);
    for (const row of rows) if (row.conversation_id) candidates.add(row.conversation_id);
  }
  const confirmed = readEvolveDeliveryConversationsInTx(db);
  const scope = { dataDir: opts.dataDir, appDataDir: opts.root };
  const verdicts = readConversationEvolveVerdicts([...candidates].filter(cid => !confirmed.has(cid)), scope);
  // 误送与排序不限于近 90 天。旧送达只需批查角色，禁止扩大转录读取和重新归因的窗口。
  // 子摘要尚未写入时，情境提醒仍有 Hook 载荷中的根会话编号。只补充明确的提炼结论。
  const check = [...stable].filter(cid => !confirmed.has(cid) &&
    (!candidates.has(cid) || (parents.has(cid) && verdicts.get(cid) === null)));
  if (check.length) {
    const history = readEvolveSignalScope(check, { ...scope, parents });
    for (const [cid, verdict] of history.verdicts) if (verdict === true) verdicts.set(cid, true);
  }
  for (const cid of stable) if (verdicts.get(cid) === true) plan.exclude.add(cid);
  for (const cid of confirmed) verdicts.set(cid, true);
  for (const g of groups.values()) {
    const allowed = cid => verdicts.get(cid) === false &&
      (plan.verification.hashes.has(g.wsHash) || !plan.verification.conversations.has(cid));
    for (const cid of g.ids) if (!allowed(cid)) g.ids.delete(cid);
    g.rows = g.rows.filter(row => !row.conversation_id || allowed(row.conversation_id));
  }
  // 摘要晚于送达时可能已有归因。仅在确认提炼后撤回派生结论，保留送达原件及独立修订。
  for (const e of plan.previous.values()) {
    if (verdicts.get(e.conversation_id) === true && !e.detail.revisionId) {
      plan.remove.add(e.id);
      if (e.event_type === 'used') plan.exclude.add(e.conversation_id);
    }
  }
  const snapshots = new Map();
  const summaries = new Map();
  for (const g of groups.values()) attributeWorkspace(db, g, { ...opts, snapshots, summaries, corrections }, plan);
  // 派工原件转到正确会话后，旧会话可能已经完全不在本轮参与者中。撤回仅依赖错误归属
  // 的使用和守住证据。同键已改由另一笔有效送达证明时，沿用正常的原位更新。
  const owner = db.prepare('SELECT conversation_id, detail_json FROM memory_events WHERE id=? AND channel=?');
  for (const [key, e] of plan.previous) {
    const ref = e.detail.deliveryId || e.detail.receiptId;
    if (!['dispatch_brief', 'memory_get'].includes(e.channel) || !ref || plan.pending.has(key) ||
        !['used', 'held'].includes(e.event_type)) continue;
    const actual = owner.get(ref, e.channel);
    if (!actual) continue;
    const detail = parse(actual.detail_json);
    if (actual.conversation_id !== e.conversation_id || detail.receiptConflict ||
        detail.pendingWorkers?.includes?.(dispatchCandidateKey(e.conversation_id))) plan.remove.add(e.id);
  }
  observeFacts(db, snapshots, workspaceRoots, nowMs, plan);
  return plan;
}

export function runMemoryAttribution({ dataDir, appDataDir, now = Date.now(), skipIfLocked = true, workspaceRoots } = {}) {
  let reader;
  const empty = { inserted: 0, updated: 0, removed: 0, attributed: 0 };
  try {
    const nowMs = Math.trunc(Number(now));
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return { ...empty, ok: false, reason: 'invalid_time' };
    const options = { dataDir, now: nowMs, skipIfLocked };
    if (checkExclusiveLockSkip(options)) return { ...empty, ok: false, skipped: true, reason: 'exclusive_lock' };
    reader = openEvolutionDb({ dataDir, readOnly: true });
    if (!reader) return { ...empty, ok: true };
    const version = () => reader.prepare('PRAGMA data_version').get().data_version;
    const initial = version();
    reader.exec('BEGIN');
    const plan = collectPlan(reader, { root: getAntigravityRoot(appDataDir), dataDir, nowMs, workspaceRoots });
    reader.exec('COMMIT');
    if (!plan.pending.size && !plan.remove.size && !plan.mark.size && !plan.exclude.size && !needsDerivedRecovery(reader)) return { ...empty, ok: true };
    const result = withEvolutionWriteTransaction(db => {
      // 读转录时不占写锁。并发提交后原快照可能不再有效，放弃整批，下一次重新归因。
      if (version() !== initial) return { ...empty, ok: false, skipped: true, reason: 'snapshot_changed' };
      return commitPlan(db, plan);
    }, options);
    return result.skipped ? { ...empty, ok: false, ...result } : result.value;
  } catch {
    return { ...empty, ok: false, reason: 'attribution_failed' };
  } finally {
    try { reader?.close(); } catch { /* 放行 */ }
  }
}
