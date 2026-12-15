/**
 * §8.3 复审只组织证据与待裁决草案。不调用模型，不标记已审，不改正文、档位或收件箱。
 * 账本沿用日调的采纳、正文版本与撤销边界。升档、扩域和外部重复项另提供审批事务内复核。
 */
import { learnGuardPatterns, normalizeGuardPatterns } from './command-guard.mjs';
import { MAX_MEMORY_BODY_CHARS, MAX_MEMORY_TITLE_CHARS } from './evolution-contract.mjs';
import { readEvolutionPolicyInTx } from './evolution-policy.mjs';
import { automaticScope } from './evolution-scheduler-scope.mjs';
import { openEvolutionDb, readEvolveDeliveryConversationsInTx, readMemorySnapshotInTx } from './evolution-store.mjs';
import { guardCalibration } from './guard-calibration.mjs';
import { evaluateMemoryHealth, memoryEvidenceDigestInTx, readMemoryHealthWindow } from './memory-health.mjs';
import { activeGuardIssuedMsInTx } from './memory-tier-change.mjs';
import { redactCredentialsDeep, redactCredentialText, redactSensitiveText } from './privacy-redact.mjs';
import { validateRulePatchDraft } from './rule-patch-files.mjs';
import { readImportEnabledForDelivery } from './tiangong-home.mjs';
import { readVerificationScope } from './verification-scope.mjs';

const MONTH = 30 * 86_400_000;
const validId = id => Number.isSafeInteger(id) && id > 0;
const project = hash => typeof hash === 'string' && /^[a-f0-9]{16}$/.test(hash);
const soft = m => ['T0', 'T1', 'T2'].includes(m.tier);
const active = (m, now, verification) => m?.status === 'active' && m.createdMs > 0 && m.createdMs <= now &&
  !verification.excludes(m.workspaceHash, m.sourceEvidence?.conversationId) &&
  (m.scope === 'global' && !m.workspaceHash || m.scope === 'project_private' && project(m.workspaceHash));
const native = (m, now, verification) => active(m, now, verification) && m.sourceType === 'native';
const normalized = s => String(s || '').replace(/\r\n?/g, '\n').trim();
const clean = (value, max) => redactSensitiveText(redactCredentialText(String(value || ''))).slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const json = text => JSON.parse(text || 'null') || {};
const counter = e => e.eventType === 'missed' || e.eventType === 'failed';
// 同次派工的多个成员不是独立机会。父链缺失的子会话不能为升硬凑数。
const distinct = events => new Set(events.map(e => e.parentConversationId || (!e.child && e.conversationId)).filter(Boolean)).size;

// 早期失守事件只有送达时点；有原件编号时必须回查，不能降级成只看时点。
function deliveryMatches(db, memoryId, e) {
  const d = e.detail;
  if (!validId(d.deliveredMs) || d.deliveredMs >= appliedAt(e)) return false;
  const refs = ['deliveryId', 'receiptId', 'deliverySignalId'].filter(k => d[k] !== undefined);
  if (!refs.length) return true;
  if (refs.length !== 1 || !validId(d[refs[0]])) return false;
  if (d.deliverySignalId) {
    const row = db.prepare(`SELECT payload_json FROM friction_signals WHERE id=? AND ts=? AND conversation_id=?
      AND (workspace_hash=? OR workspace_hash='') AND signal_type IN ('memory_hit','memory_delivery')`)
      .get(d.deliverySignalId, d.deliveredMs, e.conversationId, e.workspaceHash);
    const payload = json(row?.payload_json);
    const ids = payload.ids ?? payload.memoryIds;
    return Array.isArray(ids) && ids.includes(memoryId);
  }
  const row = db.prepare(`SELECT ts,channel,event_type,detail_json FROM memory_events WHERE id=? AND memory_id=?
    AND conversation_id=? AND (workspace_hash=? OR workspace_hash='')`).get(d.deliveryId || d.receiptId,
    memoryId, e.conversationId, e.workspaceHash);
  if (!row || e.channel && row.channel !== e.channel) return false;
  const detail = json(row.detail_json);
  if (detail.receiptConflict || (d.receiptId ? row.channel !== 'memory_get' || row.event_type !== 'related' ||
      detail.source !== 'memory_get_receipt' || detail.confirmed !== true : row.event_type !== 'delivered')) return false;
  return d.deliveredMs === (row.channel === 'memory_get' && detail.receiptMs >= row.ts ? detail.receiptMs : row.ts);
}
const appliedAt = e => validId(e.detail.actionMs) ? Math.min(e.ts, e.detail.actionMs) : e.ts;
const sameScope = (a, b) => a.scope === b.scope && a.workspaceHash === b.workspaceHash;
const applicable = (e, memory) => memory.scope === 'global' || e.workspaceHash === memory.workspaceHash;

function projections(db, now, verification, policy, scope) {
  const excluded = readEvolveDeliveryConversationsInTx(db);
  const source = db.prepare(`SELECT payload_json FROM friction_signals
    WHERE id=? AND ts=? AND workspace_hash=? AND conversation_id=? AND signal_type='cmd_fail'`);
  const eventRows = db.prepare(`
    SELECT id, ts, event_type AS eventType, conversation_id AS conversationId, channel,
           parent_conversation_id AS parentConversationId, is_subsession AS child, workspace_hash AS workspaceHash, detail_json
    FROM memory_events WHERE memory_id = ? AND ts BETWEEN ? AND ? AND event_type IN
      ('failed','missed','misdelivered','corrected','anchor_broken','anchor_verified',
       'held','used','delivered','guard_block','guard_pass','guard_false_block')
    ORDER BY ts, id`);
  const seen = new Map();
  return memory => {
    if (seen.has(memory.id)) return seen.get(memory.id);
    const window = readMemoryHealthWindow(db, memory, now);
    const events = [];
    for (const { detail_json, ...row } of eventRows.iterate(memory.id, window.contentMs, now)) {
      if (excluded.has(row.conversationId) || scope && !scope.allows(row.workspaceHash) ||
          verification.excludes(row.workspaceHash, row.conversationId) || verification.conversations.has(row.parentConversationId)) continue;
      const e = { ...row, detail: json(detail_json) };
      if (window.isDismissed(e) || e.eventType === 'corrected' && window.undone.has(e.detail.revisionId)) continue;
      if (counter(e)) {
        // 不能把晚到回执或已知成功的命令当作当前正文失守，亦不把同会话多次失败当作多个会话。
        if (!e.conversationId || appliedAt(e) <= window.contentMs || e.detail.deliveryPending ||
            e.detail.reportedExitCode === 0 || e.detail.exitCode === 0) continue;
        // 账本只保留 420 字摘要。仅在来源、归属、事件时间与原前缀全部相符时，
        // 才在本地用原线索补取封闭模式。完整命令不进入复审快照。
        const d = e.detail;
        if (d.source === 'attribution' && d.signalType === 'cmd_fail' && validId(d.signalId) &&
            d.key === 'signal/' + d.signalId && d.command?.length === 420) {
          const row = source.get(d.signalId, e.ts, e.workspaceHash, e.conversationId);
          if (row) {
            const full = redactCredentialsDeep(json(row.payload_json));
            const command = full.value?.command;
            if (!full.failed && typeof command === 'string' && command.startsWith(d.command)) {
              e.commandPatterns = learnGuardPatterns(command);
            }
          }
        }
      }
      events.push(e);
    }
    const local = events.filter(e => applicable(e, memory));
    const decision = evaluateMemoryHealth(memory, local, { now, policy, contentMs: window.contentMs });
    const context = { ...window, events, local, decision, verification, db };
    seen.set(memory.id, context);
    return context;
  };
}

function promotionFor(m, { revisions, undone, contentMs, local, decision, verification, db }) {
  const revision = revisions.findLast(r => {
    if (undone.has(r.id) || r.ts !== contentMs || !['update', 'review'].includes(r.action)) return false;
    const proof = json(r.evidence_json);
    if (verification.excludes(proof.workspaceHash, proof.conversationId) || r.action === 'review' && proof.operation !== 'rewrite') return false;
    const before = json(r.before_json), after = json(r.after_json);
    return before.id === m.id && after.id === m.id && normalized(before.body) && normalized(after.body) &&
      ['body', 'howToApply'].some(k => normalized(before[k]) !== normalized(after[k])) &&
      ['body', 'howToApply'].every(k => normalized(after[k]) === normalized(m[k]));
  });
  // 在旧版本已送达、改写后才失败的操作，不能证明新内容已经送达且未能守住。
  const failed = revision ? local.filter(e => e.eventType === 'failed' && e.detail.source === 'attribution' &&
    e.detail.deliveredMs > revision.ts && deliveryMatches(db, m.id, e)) : [];
  const failedSessions = distinct(failed);
  let reason = '';
  if (!soft(m) || [m.health, ...decision.conditions].some(x => ['conflicted', 'outdated'].includes(x))) {
    reason = '记忆已进入硬档、存在冲突或需要核实。';
  } else if (!revision) reason = '须先改写正文或适用条件，再核对改写后的失守记录。';
  else if (failedSessions < 2) reason = '改写后须有至少两个不同会话在送达后仍失守。';
  return {
    eligible: !reason, reason, revisionId: revision?.id || 0, rewrittenMs: revision?.ts || 0,
    failedSessions, eventIds: failed.map(e => e.id)
  };
}

export function checkReviewPromotionInTx(db, memoryId, { now = Date.now() } = {}) {
  try {
    const m = validId(memoryId) && readMemorySnapshotInTx(db, memoryId);
    const verification = readVerificationScope(db);
    if (native(m, now, verification)) return promotionFor(m, projections(db, now, verification)(m));
  } catch { /* 无法证明时不升档 */ }
  return { eligible: false, reason: '复审记忆或证据不可核对。', revisionId: 0, rewrittenMs: 0, failedSessions: 0, eventIds: [] };
}

function externalEnabled(db, id, dataDir, now) {
  const row = db.prepare("SELECT source_evidence_json FROM project_memories WHERE id=? AND source_type='external' " +
    "AND status='active' AND external_state='active' AND created_ms<=?").get(id, now);
  const key = row && json(row.source_evidence_json).importer;
  return Boolean(key && readImportEnabledForDelivery(key, { dataDir }) === true);
}

export function checkReviewDuplicateInTx(db, memoryId, externalId, { dataDir, now = Date.now() } = {}) {
  try {
    if (!validId(memoryId) || !validId(externalId) || !externalEnabled(db, externalId, dataDir, now)) return false;
    const m = readMemorySnapshotInTx(db, memoryId);
    const other = readMemorySnapshotInTx(db, externalId);
    const verification = readVerificationScope(db);
    return Boolean(native(m, now, verification) && soft(m) && active(other, now, verification) && sameScope(m, other) &&
      equivalent(m, other));
  } catch { return false; }
}

// 扩域只接受同一记忆在其他项目的反例，或另一项目中具有完全相同正文和约束的同源反例。
// 相同技术栈、相似标题、无项目或仅仅出现同类报错都不是扩域依据。
function cause(m) {
  return JSON.stringify([m.memoryType, m.category, normalized(m.body), normalized(m.why),
    normalized(m.howToApply), [...m.hosts].sort()]);
}

// 同文不一定同用途。导入类别不是用户约束，不用它替代适用条件。
function equivalent(m, other) {
  return m.memoryType === other.memoryType && normalized(m.body) &&
    ['body', 'howToApply', 'why'].every(k => normalized(m[k]) === normalized(other[k])) &&
    JSON.stringify([...m.hosts].sort()) === JSON.stringify([...other.hosts].sort());
}

function expansionFor(m, peers, context) {
  const conflicted = item => ['conflicted', 'outdated'].includes(item.health) ||
    context(item).decision.conditions.some(c => ['conflicted', 'outdated'].includes(c));
  if (m.scope !== 'project_private' || !soft(m) || !normalized(m.body) || conflicted(m)) return [];
  const found = [];
  for (const peer of peers) {
    if (peer.scope !== 'project_private' || cause(m) !== cause(peer) ||
        peer.id !== m.id && sameScope(m, peer) || conflicted(peer)) continue;
    for (const e of context(peer).events) {
      if (!counter(e) || e.detail.source !== 'attribution' || !project(e.workspaceHash) ||
          e.workspaceHash === m.workspaceHash || peer.id !== m.id && e.workspaceHash !== peer.workspaceHash ||
          appliedAt(e) <= context(m).contentMs) continue;
      found.push(e);
    }
  }
  return found;
}

function expansionMeta(events) {
  return { eventIds: events.map(e => e.id), workspaceCount: new Set(events.map(e => e.workspaceHash)).size };
}

export function checkReviewExpansionInTx(db, memoryId, eventIds, { now = Date.now() } = {}) {
  const denied = {
    ok: false, eligible: false, reason: 'insufficient_evidence', error: '缺少同一内容在其他工作区的有效漏送或失守证据。',
    eventIds: [], workspaceCount: 0
  };
  try {
    if (!validId(memoryId) || !Array.isArray(eventIds) || !eventIds.length || eventIds.length > 4096 ||
        new Set(eventIds).size !== eventIds.length || !eventIds.every(validId)) return denied;
    const m = readMemorySnapshotInTx(db, memoryId);
    const verification = readVerificationScope(db);
    if (!native(m, now, verification)) return denied;
    const peers = db.prepare('SELECT DISTINCT memory_id AS id FROM memory_events WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(eventIds)).map(({ id }) => readMemorySnapshotInTx(db, id)).filter(p => native(p, now, verification));
    const context = projections(db, now, verification);
    const wanted = new Set(eventIds);
    const proof = expansionFor(m, peers, context).filter(e => wanted.has(e.id));
    if (proof.length !== wanted.size) return denied;
    return { ok: true, eligible: true, reason: '', error: '', ...expansionMeta(proof) };
  } catch { return denied; }
}

// 这些写法按守卫公开语法解释。只有当前记忆真实反例里观察到的模式才进入建议，
// 不复制命令、脚本、凭据或面向其他工作区的原话，更不能由模板声明回放通过。
function correctiveSteps(events) {
  const patterns = new Set();
  const steps = new Set();
  for (const { detail: d, commandPatterns } of events) {
    const features = Array.isArray(d.features) ? d.features : [];
    if (d.category === 'acted_before_answer' ||
        features.some(f => f?.kind === 'behavior' && f.value === 'answer_before_act')) {
      steps.add('用户在提问时先直接回答问题，确认需要操作后再编辑或执行命令。');
    }
    // 归因器在截取命令摘要前已从完整命令提取结构。当摘要过短时仍可使用该证据，
    // 但不能把未经守卫语法认可的特征转换成宽泛的命令名。
    const learned = [...(commandPatterns ?? learnGuardPatterns(d.command)),
      ...features.filter(f => f?.kind === 'command').map(f => f.value)];
    for (const p of learned) if (normalizeGuardPatterns([p])) patterns.add(p);
  }
  for (const p of patterns) {
    const [name, issue] = p.split(' :');
    if (issue === 'escaped_quote') {
      steps.add(name === 'rg' ? 'rg 搜索普通文本时使用 -F，正则表达式用单引号包裹，避免外壳先解释引号。'
        : name + ' 的参数含嵌套引号或多行代码时，先将代码写入独立脚本文件，再交给对应解释器执行。');
    } else if (issue === 'heredoc') steps.add(name + ' 在 PowerShell 中使用脚本文件，无需 Bash 的重定向语法。');
    else if (issue === 'assign') steps.add('把 Git 操作和变量赋值分成两步，前一步成功后再执行赋值。');
    else if (issue === 'unchecked_read') steps.add(name + ' 读取文件前核对目录和文件名，并处理文件不存在的情况。');
    else if (issue === 'variable_redirect') steps.add(name + ' 重定向输出前核对目标变量已赋值、父目录存在。');
    else if (issue === 'chained_dir') steps.add(name + ' 对各目录分开执行，每次核对退出状态。');
  }
  return { patterns: [...patterns].sort(), steps: [...steps] };
}

function proposals(m, examples, decision, promotion) {
  const { patterns, steps } = correctiveSteps(examples);
  const candidates = [];
  const calibration = patterns.length ? guardCalibration(patterns) : null;
  if (!steps.length || !soft(m) || decision.conditions.some(c => ['conflicted', 'outdated'].includes(c))) {
    return { candidates, calibration };
  }
  const { failed, missed } = decision.counts;
  const why = '当前版本送达后仍失守 ' + failed + ' 个会话，近 30 天漏送 ' + missed + ' 个会话。';
  const body = normalized(m.body);
  const add = steps.filter(step => !body.includes(step));
  const text = [body, ...add].join('\n');
  const title = prefix => clean(prefix + m.title, MAX_MEMORY_TITLE_CHARS);
  if (add.length && text.length <= MAX_MEMORY_BODY_CHARS && clean(text, MAX_MEMORY_BODY_CHARS) === text) {
    const reason = why + '依据反例补齐适用条件和可直接采用的做法。';
    candidates.push({
      targetKind: 'memory_update', title: title('改写：'), rationale: reason,
      draftPayload: { memoryId: m.id, action: 'update', operation: 'rewrite', patch: { body: text }, reason }
    });
  }
  if (new Set(examples.map(e => e.conversationId)).size < 2 || !['lesson', 'feedback', 'user'].includes(m.memoryType)) return { candidates, calibration };
  const reason = why + (promotion.eligible
    ? '改写后仍有两个以上不同会话失守，请复核是否需要升档。'
    : '仅作后续升档建议。必须先改写，改写后仍有至少两个不同会话失守才可批准。');
  if (m.memoryType === 'lesson' && calibration?.warn) {
    candidates.push({
      targetKind: 'tier_change', title: title('建议升至 T3：'), rationale: reason,
      draftPayload: { memoryId: m.id, fromTier: m.tier, toTier: 'T3', guard: { mode: 'warn', patterns }, reason }
    });
  } else if (m.memoryType !== 'lesson' || !patterns.length || m.scope === 'global' &&
      (m.hosts.length || new Set(examples.map(e => e.workspaceHash).filter(project)).size >= 2)) {
    const rule = validateRulePatchDraft({
      memoryId: m.id, target: m.scope === 'global' ? 'global' : 'project', text: steps.join('\n')
    });
    if (rule.ok) candidates.push({
      targetKind: 'rule_patch', title: title('建议升至 T4：'),
      rationale: (patterns.length ? '本组命令模式未通过警告档校准，仅建议常驻文字提醒。' : '') + reason,
      draftPayload: rule.value
    });
  }
  return { candidates, calibration };
}

function eventSummary(e) {
  const { id, ts, eventType, child, channel, workspaceHash, detail: d } = e;
  const features = Array.isArray(d.features) ? d.features.slice(0, 8).filter(f => f && typeof f.value === 'string')
    .map(f => ({ kind: clean(f.kind, 24), value: clean(f.value, 160) })) : [];
  return {
    id, ts, eventType, workspaceHash, isSubsession: Boolean(child), channel,
    ...(validId(d.signalId) ? { signalId: d.signalId } : {}),
    ...(validId(d.deliveredMs) ? { deliveredMs: d.deliveredMs } : {}),
    ...(validId(d.deliveryId) ? { deliveryId: d.deliveryId } : {}),
    ...(Number.isInteger(d.reportedExitCode) ? { reportedExitCode: d.reportedExitCode } : {}),
    ...(e.commandPatterns?.length ? { commandPatterns: e.commandPatterns } : {}),
    ...(features.length ? { features } : {}),
    ...Object.fromEntries(['command', 'category', 'quote', 'reason', 'file', 'configKey', 'anchorKey']
      .filter(k => typeof d[k] === 'string' && d[k]).map(k => [k, clean(d[k], 320)]))
  };
}

function memorySummary(m) {
  const { id, memoryType, scope, tier, health, reviewDueMs, createdMs } = m;
  return {
    id, memoryType, scope, tier, health, reviewDueMs, createdMs, hosts: m.hosts,
    title: clean(m.title, MAX_MEMORY_TITLE_CHARS), body: clean(m.body, MAX_MEMORY_BODY_CHARS),
    why: clean(m.why, 1000), howToApply: clean(m.howToApply, 1000),
    triggers: m.triggers.slice(0, 24).map(t => ({ kind: t.kind, value: clean(t.value, 160) }))
  };
}

function establishedGuard(db, m, reminder, context, { dataDir, now }) {
  // T2 和 T3 对命令分句、参数引号的处理不同，同名模式也无法证明完整替代。
  // 出题、导入和批准均检查当前完整触发器，旧回合的摘要可能缺项或已过期。
  if (m.tier !== 'T3' || reminder.triggers.some(t => t.kind === 'command')) return 0;
  const { revisions, undone, local, contentMs } = context(m);
  // 撤销降档确实恢复了守卫，但不能抹去停用期。重批和收窄也须用当前执行版本的证据。
  const latest = revisions.findLast(r => ['tier_change', 'tier_rollback', 'guard_narrow'].includes(r.action));
  if (!latest || undone.has(latest.id) || json(latest.after_json).tier !== 'T3' ||
      contentMs > now - MONTH || latest.ts > now - MONTH ||
      local.some(e => e.ts >= now - MONTH && e.eventType === 'failed')) return 0;
  const issuedMs = activeGuardIssuedMsInTx(db, m, latest, { dataDir });
  if (!issuedMs || issuedMs > now - MONTH) return 0;
  return latest.id;
}

/** 审批时重读原提案依赖的守卫，后到的反例和撤销不能被提案生成时的快照掩盖。 */
export function canRetireInTx(db, memoryId, snapshot, { dataDir, now }) {
  const { guardingIds, guardingRevisionIds } = snapshot;
  if (!validId(now) || !Array.isArray(guardingIds) || !guardingIds.length || !guardingIds.every(validId) ||
      !Array.isArray(guardingRevisionIds) || guardingIds.length !== guardingRevisionIds.length ||
      !guardingRevisionIds.every(validId)) return false;
  const current = readMemorySnapshotInTx(db, memoryId);
  const verification = readVerificationScope(db);
  if (!native(current, now, verification) || !soft(current)) return false;
  const context = projections(db, now, verification);
  if (context(current).local.some(e => counter(e) && e.ts >= now - MONTH)) return false;
  return guardingIds.some((id, i) => {
    const guard = readMemorySnapshotInTx(db, id);
    return native(guard, now, verification) && sameScope(guard, current) && cause(guard) === cause(current) &&
      establishedGuard(db, guard, current, context, { dataDir, now }) === guardingRevisionIds[i];
  });
}

function reviewTopic(m, peers, duplicates, context, now, guardRevision) {
  const ctx = context(m);
  const { contentMs, local, decision } = ctx;
  const { conditions, counts } = decision;
  const operations = [];
  const examples = local.filter(e => e.eventType === 'failed' || e.eventType === 'missed' && e.ts >= now - MONTH);
  const coverageGap = examples.some(e => e.detail.command || e.detail.quote || e.detail.features?.length);
  if (conditions.includes('not_holding') || conditions.includes('under_delivered') || coverageGap) operations.push('rewrite');
  if (conditions.includes('conflicted')) operations.push('supersede');
  if (conditions.includes('outdated')) operations.push('verify');
  if (conditions.includes('over_delivered')) operations.push('split');
  // 同根因候选由最早一条主持，避免两个回合互相提议归档对方。高相似不自动等同于可合并。
  const localPeers = peers.filter(p => sameScope(m, p) && m.id !== p.id);
  const merge = localPeers.filter(p => soft(p) && m.id < p.id).slice(0, 10);
  if (merge.length || duplicates.length) operations.push('merge');
  const expansion = expansionFor(m, peers, context).slice(-64);
  if (expansion.length) operations.push('expand_scope');
  // 退役针对同一根因的软提醒。不能连同仍在执行的守卫一起删除。
  const guards = localPeers.map(p => ({ id: p.id, revision: guardRevision(p, m) })).filter(g => g.revision);
  if (guards.length && !examples.some(e => e.ts >= now - MONTH)) operations.push('retire');
  if (!operations.length) return null;
  const promotion = promotionFor(m, ctx);
  const { candidates, calibration } = proposals(m, examples, decision, promotion);
  const targets = [...new Set(['memory_update', ...candidates.map(c => c.targetKind)])];
  // 展示正反两面的原件，取用不等于守住。各留独立窗口，防止高频提醒淹没低频反证。
  const related = local.filter(e => e.eventType !== 'delivered' || e.channel === 'context_reminder');
  const evidence = related.slice(-4096);
  const opposing = e => ['held', 'used', 'corrected', 'anchor_verified', 'guard_false_block'].includes(e.eventType);
  const examplesBySide = [...evidence.filter(opposing).slice(-16), ...evidence.filter(e => !opposing(e)).slice(-32)]
    .sort((a, b) => a.ts - b.ts || a.id - b.id);
  const snapshot = {
    memory: memorySummary(m), contentMs, operations, conditions, counts, promotion,
    events: examplesBySide.map(eventSummary), eventCount: related.length,
    merge: merge.map(memorySummary), externalDuplicateIds: duplicates,
    expansion: expansionMeta(expansion), guardingIds: guards.map(g => g.id),
    ...(guards.length && { guardingRevisionIds: guards.map(g => g.revision) }), calibration, candidates
  };
  return {
    topicKey: 'memory:' + m.id, workspaceHash: m.workspaceHash, signalIds: [],
    memoryIds: [m.id, ...merge.map(p => p.id), ...duplicates], eventIds: evidence.map(e => e.id),
    allowedTargets: targets, snapshot
  };
}

// 出题即固定原件，避免登记回合时把迟到的改判误认作当时依据。升档和扩域另有不在本地事件页内的反例。
export function reviewEvidenceDigestInTx(db, { eventIds, snapshot, workspaceHash }, verification = readVerificationScope(db)) {
  const { revisionIds = [], promotion, expansion } = snapshot;
  const events = new Set([...eventIds, ...(promotion?.eventIds || []), ...(expansion?.eventIds || [])]);
  const revisions = new Set([...revisionIds, promotion?.revisionId].filter(validId));
  // 出题后才登记的验收证据，原件摘要仍完全相同。导入和审批时须同时复核页外证据。
  if (verification.hashes.size) {
    if (verification.hashes.has(workspaceHash)) throw new Error('验收工作区不参与复审');
    if (validId(promotion?.revisionId)) {
      const revision = db.prepare('SELECT evidence_json FROM memory_revisions WHERE id=?').get(promotion.revisionId);
      const proof = json(revision?.evidence_json);
      if (verification.excludes(proof.workspaceHash, proof.conversationId)) throw new Error('验收改写不作为升档依据');
    }
    const rows = db.prepare(`SELECT workspace_hash, conversation_id, parent_conversation_id FROM memory_events
      WHERE id IN (SELECT value FROM json_each(?))`).iterate(JSON.stringify([...events]));
    for (const row of rows) {
      if (verification.excludes(row.workspace_hash, row.conversation_id) || verification.conversations.has(row.parent_conversation_id)) {
        throw new Error('验收记录不作为复审依据');
      }
    }
  }
  // 原清单只能发现旧行被改写，无法发现出题后才补入的纠正、核实和相反结果。
  // 仅登记本次裁决涉及的记忆，不把其他项目的原话或写权限带入主题。
  if (snapshot.checkCounterEvidence) {
    const sources = db.prepare('SELECT DISTINCT memory_id FROM memory_events WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(expansion?.eventIds || []));
    const ids = new Set([snapshot.memory.id, ...snapshot.merge.map(m => m.id), ...sources.map(r => r.memory_id)]);
    const excluded = readEvolveDeliveryConversationsInTx(db);
    const rows = db.prepare(`SELECT id,workspace_hash,conversation_id,parent_conversation_id FROM memory_events
      WHERE memory_id IN (SELECT value FROM json_each(?)) AND ts>=? AND event_type IN
      ('corrected','held','anchor_broken','anchor_verified','guard_false_block','failed','missed','misdelivered')`);
    for (const e of rows.iterate(JSON.stringify([...ids]), snapshot.contentMs)) {
      if (!excluded.has(e.conversation_id) && !verification.excludes(e.workspace_hash, e.conversation_id) &&
          !verification.conversations.has(e.parent_conversation_id)) events.add(e.id);
    }
    for (const { memory_id } of sources) {
      const latest = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?').get(memory_id);
      if (latest.id) revisions.add(latest.id);
    }
  }
  return memoryEvidenceDigestInTx(db, [...events], [...revisions]);
}

export function reviewMemories({
  dataDir, now = Date.now(), workspaceHash = '', policy,
  automatic = false, scope = automatic ? automaticScope(dataDir) : null
} = {}) {
  let db;
  try {
    if (workspaceHash && !project(workspaceHash) || !validId(now)) throw new Error();
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return { ok: true, topics: [], candidates: [], reviewed: 0 };
    db.exec('BEGIN');
    const activeIds = db.prepare(`SELECT id,source_type,workspace_hash FROM project_memories
      WHERE status='active' AND created_ms <= ? AND scope IN ('global','project_private') ORDER BY id`).all(now);
    const verification = readVerificationScope(db);
    const contexts = projections(db, now, verification, policy ?? readEvolutionPolicyInTx(db), scope);
    const groups = new Map();
    const visible = [];
    const external = [];
    for (const row of activeIds) {
      // 先滤项目再分同源组，避免停用项目凭合并、扩域、外部重复或全局反例进入导出。
      if (verification.hashes.has(row.workspace_hash) || scope && !scope.allows(row.workspace_hash)) continue;
      if (row.source_type === 'external') {
        if (externalEnabled(db, row.id, dataDir, now)) {
          const other = readMemorySnapshotInTx(db, row.id);
          if (active(other, now, verification)) external.push(other);
        }
        continue;
      }
      const m = readMemorySnapshotInTx(db, row.id);
      if (!native(m, now, verification)) continue;
      const key = cause(m);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
      if (soft(m) && (!workspaceHash || m.workspaceHash === workspaceHash) && normalized(m.body)) visible.push(m);
    }
    const topics = [];
    const version = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=?');
    const guardRevision = (guard, reminder) => establishedGuard(db, guard, reminder, contexts, { dataDir, now });
    for (const m of visible) {
      const duplicates = external.filter(o => sameScope(m, o) && equivalent(m, o) &&
        m.duplicateOf?.memoryId !== o.id).slice(0, 10).map(o => o.id);
      const topic = reviewTopic(m, groups.get(cause(m)), duplicates, contexts, now, guardRevision);
      if (topic) {
        topic.snapshot.checkCounterEvidence = true;
        topic.snapshot.revisionIds = topic.memoryIds.map(id => version.get(id).id);
        topic.snapshot.evidenceDigest = reviewEvidenceDigestInTx(db, topic, verification);
        topics.push(topic);
      }
    }
    const safe = redactCredentialsDeep(topics);
    if (safe.failed) throw new Error();
    return {
      ok: true, reviewed: visible.length, topics: safe.value, candidates: safe.value.flatMap(t => t.snapshot.candidates)
    };
  } catch {
    return { ok: false, reason: 'review_unavailable', error: '记忆复审证据暂不可核对。', topics: [], candidates: [] };
  } finally { db?.close(); }
}
