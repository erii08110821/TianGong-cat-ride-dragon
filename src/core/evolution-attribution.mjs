/**
 * scan 的只读归因（§7.2）。触发器决定某一条线索是否相关，不能让同主题的其他线索
 * 借用这条关联。送达另查实际账本，当前触发器能命中不等于当时已经送达。
 */
import { join } from 'node:path';
import { outputContract } from './memory-outcome.mjs';
import { getAntigravityRoot, readConversationSummaries } from './antigravity-db.mjs';
import { dispatchCandidateKey, readMemoryIndex, readMemorySnapshotInTx } from './evolution-store.mjs';
import { hostAllows, matchCommandPattern } from './memory-delivery-format.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { assertManagedFile, readImportEnabledForDelivery } from './tiangong-home.mjs';
import { scoreKeywordHit } from '../modules/quota-guard/memory-delivery.mjs';

const DELIVERY_CHANNELS = new Set(['session_start', 'dispatch_brief', 'context_reminder', 'guard', 'memory_get']);

function parseObject(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function memoryTopics(e) {
  e ||= {};
  const topics = new Set([e.topicKey, e.clusterKey, e.cluster, e.clusters, e.topicKeys].flat()
    .filter(v => typeof v === 'string' && v));
  for (const rule of [e.rule, e.rules].flat()) {
    if (typeof rule === 'string' && rule) topics.add('gate_intercept:' + rule);
  }
  if (e.source === 'correction_fallback' && e.category) topics.add('user_feedback:' + e.category);
  if (e.source === 'degrade_event' && e.category) topics.add('degrade_event:' + e.category);
  return topics;
}

// 仅读取本项目有效记忆与可跨项目使用的记忆。技术栈以已发布到本项目的索引为准。
// 快照沿用送达层的凭据检查，停用的外部记忆连标题也不展示。
export function readScanMemories(db, { dataDir, wsHash, nowMs, snapshots }) {
  const memories = new Map();
  const rows = db.prepare(`
    SELECT id, scope, source_type FROM project_memories
    WHERE status = 'active' AND created_ms <= ?
      AND (source_type <> 'external' OR external_state = 'active')
      AND ((workspace_hash = ? AND workspace_hash <> '' AND scope IN ('project_private', 'project_shared'))
        OR scope IN ('global', 'stack'))
    ORDER BY updated_ms DESC, id DESC
  `).all(nowMs, wsHash);
  const stackIds = rows.some(r => r.scope === 'stack')
    ? new Set(readMemoryIndex(wsHash, { dataDir })?.entries?.filter(e => e.scope === 'stack').map(e => e.id)) : null;
  const approved = db.prepare("SELECT decided_ms FROM evolution_inbox WHERE id = ? AND status = 'approved'");
  const upgrade = parseObject(db.prepare("SELECT value FROM schema_meta WHERE key='v2_upgrade_report'").get()?.value);
  const importEnabled = new Map();
  for (const row of rows) {
    if (row.scope === 'stack' && !stackIds.has(row.id)) continue;
    const m = snapshots?.get(row.id) || readMemorySnapshotInTx(db, row.id);
    if (!m || !hostAllows(m)) continue;
    snapshots?.set(row.id, m);
    const e = m.sourceEvidence;
    if (row.source_type === 'external') {
      if (!e.importer) continue;
      if (!importEnabled.has(e.importer)) {
        importEnabled.set(e.importer, readImportEnabledForDelivery(e.importer, { dataDir }) === true);
      }
      if (!importEnabled.get(e.importer)) continue;
    }
    const proposalId = Number.isSafeInteger(e.proposalId) && e.proposalId > 0 ? e.proposalId : null;
    const decision = proposalId ? approved.get(proposalId) : null;
    const adoptedMs = Math.max(m.createdMs, Number(decision?.decided_ms) || 0);
    if (adoptedMs > nowMs) continue;
    const topics = memoryTopics(m.sourceEvidence);
    memories.set(m.id, {
      memoryId: m.id, title: redactCredentialText(m.title), scope: m.scope, adoptedMs, topics,
      memoryType: m.memoryType, category: m.category, topicTimes: new Map(),
      filePath: m.sourceType === 'native' ? m.filePath : '',
      codeAnchors: m.workspaceHash === wsHash ? m.codeAnchors : [],
      proposalId: decision ? proposalId : null,
      legacyAt: upgrade.memories > 0 ? upgrade.at : null,
      triggers: m.triggers, ...triggerFields(m.triggers)
    });
  }
  // 批量取版本边界。只保留判定所需字段，不把历史正文带进扫描输出。
  const versions = db.prepare(`SELECT memory_id,id,ts,after_json FROM memory_revisions
    WHERE memory_id IN (SELECT value FROM json_each(?)) AND ts<=? ORDER BY ts,id`);
  for (const r of versions.iterate(JSON.stringify([...memories.keys()]), nowMs)) {
    const entry = memories.get(r.memory_id);
    const snap = parseObject(r.after_json);
    const valid = snap.id === r.memory_id && Array.isArray(snap.triggers) && snap.status === 'active' &&
      (snap.scope === 'global' || (snap.scope === 'stack' ? entry.scope === 'stack' : snap.workspaceHash === wsHash));
    (entry.versions ??= []).push({ ts: r.ts, id: r.id, valid, scope: snap.scope, category: snap.category,
      memoryType: snap.memoryType, topics: memoryTopics(snap.sourceEvidence), filePath: snap.filePath,
      output: valid && snap.triggers.some(t => t.kind === 'command') ? outputContract(snap.body) : '',
      triggers: valid ? snap.triggers : [] });
  }
  // 明确的已采纳、已合并主题才建立关联。剔除、被改判的记录不产生关联。
  for (const d of db.prepare(`
    SELECT topic_key, memory_id, created_ms FROM evolve_decisions
    WHERE memory_id IS NOT NULL AND verdict IN ('accepted', 'merged')
      AND overturned_ms IS NULL AND created_ms <= ?
  `).iterate(nowMs)) {
    const m = memories.get(d.memory_id);
    if (!m || m.topics.has(d.topic_key)) continue;
    m.topicTimes.set(d.topic_key, Math.min(m.topicTimes.get(d.topic_key) ?? Infinity, d.created_ms));
  }
  return memories;
}

function triggerFields(triggers) {
  const values = kind => triggers.filter(t => t.kind === kind).map(t => t.value);
  return {
    fingerprints: new Set(values('fingerprint')), categories: new Set(values('error_category')),
    commands: values('command'), paths: values('path'), keywords: values('keyword'),
    // 漏送学来的命令模式可证明发生过相应操作。另一个类别的报错不能据此就判定记忆失守。
    failureCommands: triggers.filter(t => t.kind === 'command' && t.evidence?.from !== 'missed').map(t => t.value),
    behaviors: new Set(values('behavior'))
  };
}

// 迁移时可由旧版指纹、原文直接还原类别。后来学到的模式不能反投给较早的操作或线索。
export function revisionAt(memory, ts) {
  return memory.versions?.findLast(r => r.ts <= ts);
}

export function triggersAt(memory, ts) {
  if (!memory.triggers) return memory;
  const versions = memory.versions;
  const version = revisionAt(memory, ts);
  // 首次迁移前的旧条目保留原有还原规则。其余时点以当时修订的内容与触发器为准。
  const historical = versions && version !== versions.at(-1);
  if (historical && (version || !memory.legacyAt || ts >= memory.legacyAt)) {
    if (!version?.valid) return { ...memory, unavailable: true, triggers: [], topics: new Set(),
      topicTimes: new Map(), filePath: '', ...triggerFields([]) };
    memory = { ...memory, triggers: version.triggers, topics: version.topics, category: version.category,
      memoryType: version.memoryType, filePath: version.filePath || '', ...triggerFields(version.triggers) };
  }
  // 调用约定随修订变化，不能拿最新输出口径回判旧命令。
  if (version?.output) memory = { ...memory, output: version.output };
  const available = t => !t.createdMs || t.createdMs <= ts ||
    ['fingerprint_signal', 'legacy_keywords', 'legacy_path_globs'].includes(t.evidence?.from) ||
    (t.createdMs === memory.legacyAt && ['error_signature', 'error_signature_text'].includes(t.evidence?.from));
  if (memory.triggers.every(available)) return memory;
  const triggers = memory.triggers.filter(available);
  return { ...memory, triggers, ...triggerFields(triggers) };
}

// Shell 传参时丢失引号或转义，同一根因可能由外壳、内联解释器或接收参数的正则引擎报错。
// 需要记忆与现场两方的依据。普通应用代码里的正则错误、仅关键词重叠不建立关系。
function shellParsingRelation(memory, category, command, payload) {
  if (memory.memoryType !== 'lesson' || !/^(?:power)?shell\b|^(?:powershell|pwsh|shell)_/i.test(memory.category)) return false;
  const parser = (kind, keyword) => memory.categories.has(kind) || memory.keywords.some(k => keyword.test(k));
  const shell = parser('pwsh_parser_error', /^parsererror$/i);
  const inline = parser('inline_script_syntax', /^syntaxerror$/i);
  if (category === 'pwsh_parser_error') return shell;
  if (category === 'inline_script_syntax') return inline;
  if (category !== 'regex_parse_error' || !shell || !inline) return false;
  const error = [payload.errorSummary, payload.normalizedError].join('\n');
  return (/\brg(?:\.exe)?\s/i.test(command) && /["']/.test(command)) ||
    (/\brg:\s*regex parse error/i.test(error) && /\b(?:unclosed group|unopened group|unclosed character class|invalid escape)/i.test(error));
}

export function correctedMemoryIds(quote) {
  // 明确否定带编号的这条记忆，不能把“没有按记忆做”当成对记忆本身的否定。
  const pattern = /(?:^|[。！\n])\s*(?:这条)?(?:天工)?记忆\s*[#＃]\s*(\d{1,16})\s*(?:的(?:内容|要求|说法|判断)\s*)?(?:已经|已|现在)?(?:过时|不适用|失效|有误|错误|不对|不成立)(?:了)?(?=\s*(?:[。，、,！!]|$))/gu;
  const ids = new Set();
  for (const m of String(quote ?? '').matchAll(pattern)) {
    const id = Number(m[1]);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    if (ids.size >= 10) break;
  }
  return [...ids];
}

export function signalActionTime({ row, payload }) {
  return row.signal_type === 'cmd_fail' && Number.isSafeInteger(payload.commandTs) &&
    payload.commandTs > 0 && payload.commandTs <= row.ts ? payload.commandTs : row.ts;
}

/** 供归因回路与 scan 共用。入参是逐条完成脱敏和类别判定的线索。 */
export function signalMemoryRelation(memory, topic, { row, payload, relativePath }) {
  if (memory.unavailable) return '';
  if (memory.topics.has(topic.key) || memory.topicTimes?.get(topic.key) <= signalActionTime({ row, payload })) return 'topic';
  if (topic.type === 'user_feedback' && correctedMemoryIds(payload.quote).includes(memory.memoryId)) return 'explicit';
  if (topic.type === 'user_correction' && Array.isArray(payload.ids) && payload.ids.includes(memory.memoryId)) return 'explicit';
  if (topic.type === 'cmd_fail') {
    if (row.fingerprint && memory.fingerprints.has(row.fingerprint.toLowerCase())) return 'fingerprint';
    if (memory.categories.has(topic.category)) return 'error_category';
    const command = payload.command || row.target;
    if (command && (memory.failureCommands ?? memory.commands).some(p => matchCommandPattern(p, command))) return 'command';
    if (shellParsingRelation(memory, topic.category, command, payload)) return 'shell_parsing';
  }
  if (topic.type === 'repeat_file_edit' && relativePath && memory.paths.some(p => matchGlob(p, relativePath))) return 'path';
  if (topic.key === 'user_feedback:acted_before_answer' && memory.behaviors.has('answer_before_act')) return 'behavior';
  if (topic.type === 'memory_intent' || topic.type === 'user_feedback') {
    if (Array.isArray(payload.receipts) && payload.receipts.some(r => r?.status === 'ok' &&
      (r.id === memory.memoryId || (memory.proposalId && r.proposalId === memory.proposalId)))) return 'receipt';
    if (topic.type === 'memory_intent' && memory.keywords.length && scoreKeywordHit(memory, payload.quote)) return 'keyword';
  }
  return '';
}

// 分批按会话编号查，不按扫描窗口截断送达时间。开局补注可能早于近 N 天窗口。
// 同会话取采纳后最早一次实际送达，未回填的派工、无会话的全文读取不推断给父会话。
export function readSignalHistory(db, memories, conversationIds, { untilId, nowMs, wsHash, includeEvidence = true }) {
  const deliveries = new Map();
  const evidence = new Map(), reviews = new Set();
  const children = new Set();
  const timeline = [];
  const pending = new Map();
  function notePending(cid, memoryId, ts) {
    if (!pending.has(cid)) pending.set(cid, new Map());
    const starts = pending.get(cid);
    starts.set(memoryId, Math.min(starts.get(memoryId) ?? Infinity, ts));
  }
  function remember(cid, memoryId, ts, channel, extras) {
    const memory = memories.get(memoryId);
    if (!memory || !(ts > memory.adoptedMs)) return;
    const item = { ts, channel, cid, memoryId, ...extras };
    timeline.push(item);
    if (!deliveries.has(cid)) deliveries.set(cid, new Map());
    const byMemory = deliveries.get(cid);
    if (!byMemory.has(memoryId) || byMemory.get(memoryId).ts > ts) {
      byMemory.set(memoryId, item);
    }
  }
  for (let i = 0; i < conversationIds.length; i += 400) {
    const batch = conversationIds.slice(i, i + 400);
    const where = `conversation_id IN (${batch.map(() => '?').join(',')}) AND ts <= ?
      AND (workspace_hash = ? OR workspace_hash = '')`;
    const types = includeEvidence ? "IN ('delivered', 'failed', 'missed', 'corrected', 'used', 'related')" : "IN ('delivered','related')";
    const events = db.prepare(`SELECT id, conversation_id, memory_id, ts, channel, is_subsession, parent_conversation_id,
        event_type, detail_json FROM memory_events WHERE ${where}
        AND event_type ${types} ORDER BY ts, id`);
    for (const e of events.iterate(...batch, nowMs, wsHash)) {
      const cid = e.conversation_id;
      const detail = parseObject(e.detail_json);
      const receipt = e.channel === 'memory_get' && e.event_type === 'related' && detail.source === 'memory_get_receipt';
      if (e.event_type !== 'delivered' && !receipt) {
        if (!includeEvidence) continue;
        // 账本里的关联只对原线索生效，不能把同会话、同类别的其他失败一并归给这条记忆。
        const { signalId } = detail;
        if (!Number.isSafeInteger(signalId) || signalId < 1 || !memories.has(e.memory_id)) continue;
        if (!evidence.has(signalId)) evidence.set(signalId, new Map());
        evidence.get(signalId).set(e.memory_id, cid);
        if (detail.correction?.state === 'review') reviews.add(`${signalId}/${e.memory_id}`);
        if (e.is_subsession) children.add(cid);
        continue;
      }
      if (!DELIVERY_CHANNELS.has(e.channel)) continue;
      if (e.channel === 'dispatch_brief' && cid === e.parent_conversation_id) continue;
      if (e.channel === 'dispatch_brief' && detail.pendingWorkers?.includes?.(dispatchCandidateKey(cid))) continue;
      if (e.is_subsession || e.channel === 'dispatch_brief' || (e.parent_conversation_id && e.parent_conversation_id !== cid)) {
        children.add(cid);
      }
      // 服务端写账时模型尚未收到正文。已配对按回执时刻计，交叉窗口不凭空选一条原件。
      const ts = e.channel === 'memory_get' && detail.receiptMs >= e.ts ? detail.receiptMs : e.ts;
      if (e.channel === 'memory_get' && detail.requestedMs > 0 && detail.requestedMs <= ts) {
        notePending(cid, e.memory_id, detail.requestedMs);
      }
      if (ts > nowMs || detail.receiptConflict || (receipt && detail.confirmed !== true)) continue;
      remember(cid, e.memory_id, ts, e.channel, {
        ...(receipt ? { receiptId: e.id } : { deliveryId: e.id }),
        ...(detail.recoveredRead ? { recoveredRead: true } : {}),
        ...(e.channel === 'context_reminder' && detail.mode === 'block' ? { blocked: true } : {}), parent: e.parent_conversation_id, trigger: detail.trigger
      });
    }
    // v0.22 的命中只有原线索，没有 delivered 事件。新版尚未归并的送达也有明确的会话编号。
    const signals = db.prepare(`SELECT id, conversation_id, ts, signal_type, target, payload_json
      FROM friction_signals WHERE ${where} AND id <= ?
        AND (signal_type = 'memory_hit' OR (signal_type = 'memory_delivery' AND processed = 0))`);
    for (const s of signals.iterate(...batch, nowMs, wsHash, untilId)) {
      const p = parseObject(s.payload_json);
      const channel = s.signal_type === 'memory_hit' ? 'memory_hit' : p.channel || s.target;
      if (s.signal_type === 'memory_delivery' && (!DELIVERY_CHANNELS.has(channel) || channel === 'dispatch_brief')) continue;
      if (p.isSubsession === true) children.add(s.conversation_id);
      const ids = p.ids ?? p.memoryIds;
      if (Array.isArray(ids)) for (const id of ids) remember(s.conversation_id, id, s.ts, channel, {
        deliverySignalId: s.id, parent: p.parentConversationId, trigger: p.trigger
      });
    }
  }
  // 派工早于转录。沿用回填时核对父会话、名称和首条活动后仍待判的候选。
  let byKey;
  const briefs = db.prepare(`SELECT memory_id, ts, detail_json FROM memory_events
    WHERE channel='dispatch_brief' AND event_type='delivered' AND ts<=? AND instr(detail_json,'"pendingWorkers"')>0
      AND (workspace_hash=? OR workspace_hash='')`);
  for (const row of briefs.iterate(nowMs, wsHash)) {
    if (!(row.ts > memories.get(row.memory_id)?.adoptedMs)) continue;
    const { pendingWorkers } = parseObject(row.detail_json);
    if (!Array.isArray(pendingWorkers)) continue;
    byKey ??= new Map(conversationIds.map(cid => [dispatchCandidateKey(cid), cid]));
    for (const hash of pendingWorkers) {
      if (byKey.has(hash)) notePending(byKey.get(hash), row.memory_id, row.ts);
    }
  }
  return { deliveries, children, evidence, timeline, pending, reviews };
}

function addChildSessions(children, ids, appDataDir) {
  if (!ids.length) return;
  try {
    const root = getAntigravityRoot(appDataDir);
    if (!assertManagedFile(root, join(root, 'conversation_summaries.db'))) return;
    for (const summary of readConversationSummaries({ appDataDir, conversationIds: ids })) {
      if (summary.parentConversationId && summary.parentConversationId !== summary.conversationId) {
        children.add(summary.conversationId);
      }
    }
  } catch { /* 摘要暂不可用时仅采用线索和账本中已知的父子关系 */ }
}

/**
 * 为每个主题独立按记忆聚合。已有审阅标记的复发仍算证据，但不重复加入本次审阅票据。
 * 一个会话可能多次复发，每次都要按当时的时间点判定。
 */
export function annotateRecurrences(db, topics, memories, opts) {
  const conversations = new Set();
  for (const topic of topics) {
    topic.relatedMemories = [];
    for (const { row } of topic.rows) if (row.conversation_id) conversations.add(row.conversation_id);
  }
  if (!memories.size) return;
  const { deliveries, children, evidence, pending, reviews } = readSignalHistory(db, memories, [...conversations], opts);
  for (const topic of topics) {
    for (const { row, payload } of topic.rows) {
      if (payload.isChild === true || (payload.parentConversationId && payload.parentConversationId !== row.conversation_id)) {
        children.add(row.conversation_id);
      }
    }
  }
  addChildSessions(children, [...conversations].filter(cid => !children.has(cid)), opts.appDataDir);
  for (const topic of topics) {
    for (const memory of memories.values()) {
      const { memoryId, title, scope, adoptedMs } = memory;
      const sessions = new Set();
      const recurrences = [];
      let related = false;
      for (const input of topic.rows) {
        const { row } = input;
        const conv = row.conversation_id;
        const actionMs = signalActionTime(input);
        const via = conv && evidence.get(row.id)?.get(memoryId) === conv
          ? 'ledger' : signalMemoryRelation(triggersAt(memory, actionMs), topic, input);
        if (!via) continue;
        related = true;
        if (!(adoptedMs > 0 && actionMs > adoptedMs)) continue;
        if (conv) sessions.add(conv);
        const delivery = deliveries.get(conv)?.get(memoryId);
        const delivered = delivery && delivery.ts < actionMs ? true : pending.get(conv)?.get(memoryId) <= actionMs ? null : false;
        recurrences.push({
          ...(reviews.has(`${row.id}/${memoryId}`) ? { applicability: 'review' } : {}),
          signalId: row.id, ts: row.ts, conv, via, isChild: Boolean(conv && children.has(conv)), delivered,
          ...(delivered ? { deliveredMs: delivery.ts, channel: delivery.channel } : {})
        });
      }
      if (related) topic.relatedMemories.push({
        memoryId, title, scope, adoptedMs, recurrenceCount: recurrences.length, sessionCount: sessions.size,
        childSessionCount: [...sessions].filter(cid => children.has(cid)).length,
        deliveredCount: recurrences.filter(r => r.delivered).length, recurrences
      });
    }
  }
}
