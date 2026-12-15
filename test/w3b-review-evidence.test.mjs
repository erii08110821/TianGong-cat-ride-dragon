import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { previewTierChange } from '../src/core/memory-tier-change.mjs';
import {
  createInboxProposal, getProjectMemoryById, insertFrictionSignals, listInboxProposals, listMemoryEvents, listMemoryRevisions,
  openEvolutionDb, recordMemoryEvents, updateMemoryContent, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  checkReviewDuplicateInTx, checkReviewExpansionInTx, checkReviewPromotionInTx, reviewMemories
} from '../src/core/memory-review.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { markWorkspaceEvolveReviewed } from '../src/core/evolution-scan.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  startEvolutionRun, attachEvolutionRun, getEvolutionDecision, getEvolutionReport, importEvolutionReport
} from '../src/core/evolution-reports.mjs';

const now = Date.parse('2026-05-04T18:00:00Z');
const DAY = 86_400_000;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-review-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sub = d => mkdirSync(join(dir, d), { recursive: true });
  const ctx = { dataDir: sub('data'), workspaceRoot: sub('repo'), appDataDir: sub('app'), now };
  const hash = workspaceHash(ctx.workspaceRoot);
  const other = workspaceHash(sub('other'));
  let seq = 0;
  const memory = (props = {}, at = now - 9000) => {
    const { id } = upsertProjectMemory({
      scope: 'project_private', workspaceHash: hash, title: '主题' + ++seq,
      category: 'lesson', memoryType: 'lesson', guidance: '原有说明' + seq, ...props
    }, { ...ctx, now: at });
    assert.ok(id);
    return id;
  };
  const event = (id, eventType, extra = {}, detail = {}) => {
    const row = { memoryId: id, eventType, ts: now - 100 + seq, conversationId: 'entry-' + ++seq, workspaceHash: hash,
      ...extra, detail: { source: 'attribution', ...detail } };
    assert.equal(recordMemoryEvents([row], ctx).inserted, 1);
    return listMemoryEvents(id, ctx).find(e => e.eventType === eventType && e.ts === row.ts && e.conversationId === row.conversationId).id;
  };
  const inspect = fn => {
    const db = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
    try { db.exec('BEGIN'); return fn(db); }
    finally { db.close(); }
  };
  const topic = (id, opts) => reviewMemories({ ...ctx, ...opts }).topics.find(t => t.snapshot.memory.id === id);
  return { ctx, hash, other, memory, event, topic, inspect };
}

test('复审与日调共用实际提醒分母，误送过半才可拆分；纠正取代、锚点与复核期分开核对', t => {
  const { memory, event, topic } = fixture(t);
  const id = memory();
  for (let i = 0; i < 5; ++i) {
    const conversationId = 'r-' + i;
    const deliveryId = event(id, 'delivered', { channel: 'context_reminder', conversationId });
    if (i < 3) event(id, 'misdelivered', { conversationId }, { deliveryId });
  }
  assert.deepEqual(topic(id).snapshot.operations, ['split']);
  assert.equal(topic(id, { policy: { reminderCount: 6 } }), undefined);
  const feedback = memory({ memoryType: 'feedback' });
  event(feedback, 'corrected');
  assert.deepEqual(topic(feedback).snapshot.operations, ['supersede']);
  const ref = memory({ memoryType: 'reference' });
  event(ref, 'anchor_broken', {}, { anchorKey: 'top' });
  assert.deepEqual(topic(ref).snapshot.operations, ['verify']);
  event(ref, 'anchor_verified', {}, { anchorKey: 'top' });
  assert.equal(topic(ref), undefined);
  assert.deepEqual(topic(memory({ memoryType: 'project', reviewDueMs: now })).snapshot.operations, ['verify']);
});

test('复审只标注已启用的同域外部重复，跨项目反例不取得另一项目的写权限', t => {
  const { ctx, hash, other, memory, event, topic, inspect } = fixture(t);
  const guidance = '在发布前核对原始版本';
  const main = memory({ guidance });
  const local = memory({ guidance });
  const far = memory({ workspaceHash: other, guidance });
  const external = memory({
    guidance, title: '不能送达的外部标题', sourceType: 'external', externalRef: 'read-only.md',
    sourceEvidence: { importer: 'claude' }, externalState: 'active'
  });
  const unrelated = memory({ workspaceHash: other, guidance: '不同内容' });
  const proofId = event(far, 'missed', { workspaceHash: other }, { quote: '其他工作区私有原话' });
  const wrong = event(unrelated, 'failed', { workspaceHash: other });
  const ok = topic(main, { workspaceHash: hash });
  assert.deepEqual(ok.snapshot.operations, ['merge', 'expand_scope']);
  assert.deepEqual(ok.memoryIds, [main, local]);
  assert.deepEqual(ok.eventIds, []);
  assert.deepEqual(ok.snapshot.expansion, { eventIds: [proofId], workspaceCount: 1 });
  assert.doesNotMatch(JSON.stringify(ok), /私有原话|不能送达|read-only\.md/);
  assert.equal(topic(far, { workspaceHash: hash }), undefined);
  const verify = ids => inspect(db => checkReviewExpansionInTx(db, main, ids, ctx).eligible);
  assert.ok(verify([proofId]));
  for (const ids of [[], [wrong], [proofId, wrong], [proofId, proofId]]) assert.equal(verify(ids), false);
  const home = resolveTiangongHomeForData(ctx.dataDir);
  const duplicate = () => inspect(db => checkReviewDuplicateInTx(db, main, external, ctx));
  assert.equal(duplicate(), false);
  assert.ok(updateTiangongConfig({ imports: { claude: { enabled: true } } }, home).ok);
  assert.ok(duplicate());
  const exception = memory({ guidance, howToApply: '仅节假日使用', sourceType: 'external', externalRef: 'holiday.md',
    sourceEvidence: { importer: 'claude' }, externalState: 'active' });
  assert.equal(inspect(db => checkReviewDuplicateInTx(db, main, exception, ctx)), false);
  const enabled = topic(main);
  assert.deepEqual(enabled.snapshot.externalDuplicateIds, [external]);
  assert.ok(enabled.memoryIds.includes(external));
  assert.doesNotMatch(JSON.stringify(enabled), /不能送达|read-only\.md/);
  assert.ok(updateTiangongConfig({ imports: { claude: { enabled: false } } }, home).ok);
  assert.equal(duplicate(), false);
  assert.ok(updateMemoryContent(far, { body: '其他项目已有新决定' }, ctx).ok);
  assert.equal(verify([proofId]), false);
});

test('反例不变更正文与档位，改写后的两次独立失守才满足后续升档条件', t => {
  const { ctx, memory, event, topic, inspect } = fixture(t);
  const id = memory({ scope: 'global', workspaceHash: '', memoryType: 'feedback' });
  const check = () => inspect(db => checkReviewPromotionInTx(db, id, ctx));
  const failed = (conversationId, ts, extra = {}) => event(id, 'failed', { conversationId, ts },
    { category: 'acted_before_answer', deliveredMs: ts - 1, ...extra });
  failed('a', now - 5200);
  failed('b', now - 5100);
  const { candidates } = topic(id).snapshot;
  assert.deepEqual(candidates.map(p => p.targetKind), ['memory_update', 'rule_patch']);
  assert.equal(candidates[1].draftPayload.target, 'global');
  assert.equal(check().eligible, false);
  assert.equal(listInboxProposals(ctx).length, 0);
  assert.equal(listMemoryRevisions(id, ctx).length, 0);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  assert.ok(updateMemoryContent(id, { body: '修订过的适用条件' }, { ...ctx, now: now - 5000 }).ok);
  failed('one', now - 4000);
  failed('one', now - 3000);
  failed('stale', now - 2000, { actionMs: now - 5500 });
  failed('earlier', now - 1500, { deliveredMs: now - 5001 });
  failed('success', now - 1000, { reportedExitCode: 0 });
  assert.deepEqual([check().eligible, check().failedSessions], [false, 1]);
  failed('two', now - 500);
  assert.deepEqual([check().eligible, check().failedSessions], [true, 2]);
  assert.equal(topic(id).snapshot.promotion.revisionId, check().revisionId);
  event(id, 'corrected');
  assert.equal(check().eligible, false);
});

test('结构化特征补充已截断取证，拒绝把任意正则列为守卫模式', t => {
  const { hash, other, memory, event, topic } = fixture(t);
  const id = memory({ scope: 'global', workspaceHash: '' });
  event(id, 'failed', { workspaceHash: hash }, {
    command: 'node -e "部分摘要"', features: [{ kind: 'command', value: 'python -c :escaped_quote' }]
  });
  event(id, 'missed', { workspaceHash: other }, {
    command: '省略后续', features: [{ kind: 'command', value: 'rg :escaped_quote' }, { kind: 'command', value: '.*' }]
  });
  const guard = topic(id).snapshot.candidates.find(c => c.targetKind === 'tier_change');
  assert.deepEqual(guard.draftPayload.guard.patterns, ['python -c :escaped_quote', 'rg :escaped_quote']);
  assert.equal(guard.draftPayload.guard.mode, 'warn');
});

test('普通经验按校准门槛限制许可，明确纠正单独判断，报告登记后原题改判只恢复既有许可', t => {
  const { ctx, hash } = fixture(t);
  const signals = ['cmd_fail', 'cmd_fail', 'user_feedback'].map((signalType, i) => ({
    uid: 'case-' + i, signalType, workspaceHash: hash, conversationId: 'conv-' + i, ts: now - 10 + i,
    payload: i === 2 ? { category: 'missing_conclusion', quote: '结论应放在开头' }
      : { command: 'node build.js', category: 'pwsh_parser_error', errorSummary: '表达式未结束' }
  }));
  assert.equal(insertFrictionSignals(signals, ctx).inserted, signals.length);
  const opts = { ...ctx, policy: { minEvidenceSessions: 3 } };
  const original = exportEvolveRound(opts);
  assert.equal(original.ok, true);
  const cmdTopic = original.topics.find(t => t.topicKey.startsWith('cmd_fail'));
  assert.deepEqual(cmdTopic.allowedTargets, []);
  assert.ok(original.topics.find(t => t.topicKey.startsWith('user_feedback')).allowedTargets.length);
  assert.ok(exportEvolveRound(ctx).topics.find(t => t.topicKey === cmdTopic.topicKey).allowedTargets.length);
  const first = startEvolutionRun({ ...ctx, ...original });
  assert.ok(first.ok, first.error);
  assert.ok(attachEvolutionRun({ ...ctx, runId: first.runId, conversationId: 'isolation' }).ok);
  const file = join(original.runDir, 'proposals.json');
  const result = {
    runId: first.runId, proposals: [],
    decisions: original.topics.map(t => ({ topicKey: t.topicKey, verdict: 'discarded', reason: '测试剔除' }))
  };
  writeFileSync(file, JSON.stringify(result));
  const submitted = importEvolutionReport({ ...ctx, runId: first.runId, file });
  assert.ok(submitted.ok, submitted.error);
  const report = getEvolutionReport({ ...ctx, runId: first.runId });
  const decisionId = report.decisions.find(d => d.topicKey === cmdTopic.topicKey).id;
  const decision = getEvolutionDecision({ ...ctx, decisionId });
  const round = exportEvolveRound({ ...ctx, kind: 'reconsider', decision });
  assert.equal(round.topics.length, 1);
  assert.deepEqual(round.topics[0].allowedTargets, []);
  assert.equal(JSON.parse(readFileSync(round.scanFile)).policy.minEvidenceSessions, 3);
  const second = startEvolutionRun({ ...ctx, ...round, decisionId });
  assert.ok(second.ok, second.error);
  for (let i = 0; i < 21; i++) assert.ok(exportEvolveRound({ ...ctx, now: now + i * 1000 }).ok);
  assert.ok(existsSync(round.runDir), '不删除运行中的回合');
});

test('待判与剔除分账：保留项目原件且局部纠正不授权全局', t => {
  const { ctx, hash } = fixture(t);
  const signals = ['instruction', 'missing_conclusion'].map((category, i) => ({
    uid: 'pending-' + i, signalType: 'user_feedback', workspaceHash: hash, conversationId: 'case-' + i,
    ts: now - 50 + i, payload: { category, quote: '只在当前项目先给结论' }
  }));
  assert.equal(insertFrictionSignals(signals, ctx).inserted, 2);
  const round = exportEvolveRound(ctx);
  assert.equal(round.topics.length, 2);
  assert.ok(round.topics.every(t => !t.allowedTargets.includes('memory_global')));
  assert.ok(exportEvolveRound({ ...ctx, kind: 'global' }).topics.every(t => !t.allowedTargets.includes('memory_global')));
  const { runId } = startEvolutionRun({ ...ctx, ...round });
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'reviewer' }).ok);
  const file = join(round.runDir, 'proposals.json');
  const decisions = round.topics.map(({ topicKey }, i) => ({ topicKey, verdict: i ? 'discarded' : 'pending',
    reason: i ? '一次性调整' : '存在另一个合理解释，缺业务验收' }));
  writeFileSync(file, JSON.stringify({ runId, proposals: [], decisions }));
  assert.equal(importEvolutionReport({ ...ctx, runId, file }).pending, 1);
  assert.equal(getEvolutionReport({ ...ctx, runId }).report.summary.discarded, 1);
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...round.review }).marked, 1);
  assert.deepEqual(exportEvolveRound({ ...ctx, now: now + 1 }).topics.map(t => t.topicKey), [decisions[0].topicKey]);
});

test('升硬要求改写后的可核实送达和独立任务，展示正反两面', t => {
  const { ctx, memory, event, topic } = fixture(t);
  const id = memory();
  assert.ok(updateMemoryContent(id, { body: '新条件' }, { ...ctx, now: now - 5000 }).ok);
  const fail = (conversationId, detail, extra = {}) => event(id, 'failed', { conversationId, ...extra },
    { command: 'python -c "print(\\"x\\")"', reportedExitCode: 1, ...detail });
  fail('missing', {});
  fail('lost', { deliveredMs: now - 500, deliveryId: 999999 });
  const parent = { isSubsession: true, parentConversationId: 'parent' };
  fail('one', { deliveredMs: now - 500 }, parent);
  fail('two', { deliveredMs: now - 500 }, parent);
  event(id, 'held');
  event(id, 'used');
  const snapshot = topic(id).snapshot;
  assert.equal(snapshot.promotion.failedSessions, 1);
  assert.equal(snapshot.promotion.eligible, false);
  assert.ok(snapshot.events.some(e => e.eventType === 'held'));
  assert.ok(snapshot.events.some(e => e.eventType === 'used'));
  const deliveryId = event(id, 'delivered', { ts: now - 500, conversationId: 'independent' });
  fail('independent', { deliveredMs: now - 500, deliveryId });
  assert.ok(topic(id).snapshot.promotion.eligible);
});

test('复审双草案按具名报告一次提交收件箱，不把候选写成审批结果', t => {
  const { ctx, memory, event } = fixture(t);
  const id = memory();
  for (const mode of ['failed', 'missed']) {
    event(id, mode, {}, { command: 'python -c "print(\\\"ok\\\")"', reportedExitCode: 1 });
  }
  const round = exportEvolveRound({ ...ctx, kind: 'review' });
  const [topic] = round.topics;
  const started = startEvolutionRun({ ...ctx, ...round });
  assert.ok(started.ok, started.error);
  const { runId } = started;
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'test-review' }).ok);
  const file = join(round.runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({
    runId, proposals: topic.snapshot.candidates,
    decisions: [{ topicKey: topic.topicKey, verdict: 'accepted', reason: '核对后分开审议', proposalIndexes: [0, 1], memoryId: id }]
  }));
  const saved = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(saved.ok, saved.error);
  assert.deepEqual(listInboxProposals(ctx).map(p => p.status), ['pending', 'pending']);
  assert.equal(listMemoryRevisions(id, ctx).length, 0);
});

test('截断命令只按相同归因来源、工作区、时间、会话和前缀回查，复审不外带完整脚本', t => {
  const { hash, ctx, memory, event, topic, inspect } = fixture(t);
  const id = memory();
  const prefix = 'pwsh -command "' + 'x'.repeat(405);
  assert.equal(prefix.length, 420);
  const ts = now - 500;
  const command = prefix + ' \\\"只在本地用于结构提取\\\""';
  const conversationId = 'same-session';
  assert.equal(insertFrictionSignals([{
    uid: 'long-script', signalType: 'cmd_fail', workspaceHash: hash, ts, conversationId,
    payload: { command, category: 'pwsh_parser_error' }
  }], ctx).inserted, 1);
  const signalId = inspect(db => db.prepare("SELECT id FROM friction_signals WHERE uid='long-script'").get().id);
  const detail = { key: 'signal/' + signalId, signalType: 'cmd_fail', category: 'pwsh_parser_error', signalId, command: prefix };
  event(id, 'missed', { ts, conversationId }, detail);
  event(id, 'missed', { ts, conversationId: 'another' }, detail);
  const { snapshot } = topic(id);
  assert.deepEqual(snapshot.events[0].commandPatterns, ['pwsh -command :escaped_quote']);
  assert.equal(snapshot.events[1].commandPatterns, undefined);
  assert.ok(!JSON.stringify(snapshot).includes('只在本地用于结构提取'));
  assert.deepEqual(snapshot.revisionIds, [null]);
});

function changeTier(memoryId, toTier, ctx) {
  const draftPayload = { memoryId, toTier, reason: '核对工具参数' };
  if (toTier === 'T3') draftPayload.guard = { mode: 'warn', patterns: ['node -e :escaped_quote'] };
  const { id: proposalId } = createInboxProposal({
    targetKind: 'tier_change', workspaceHash: workspaceHash(ctx.workspaceRoot), title: '调整档位', draftPayload
  }, ctx);
  const { approvalHash } = previewTierChange({ ...ctx, proposalId });
  const res = applyInboxProposalDecision({ ...ctx, proposalId, approvalHash, decision: 'approved' });
  assert.ok(res.ok && !res.permitPending && !res.indexPending, res.error);
}

test('复审只在同根因守卫实际升档满三十天且无失守时建议退役旧软提醒', t => {
  const { ctx, memory, event, topic } = fixture(t);
  const guidance = '复核工具参数';
  const reminder = memory({ guidance }, now - 40 * DAY);
  const guard = memory({ guidance }, now - 40 * DAY);
  changeTier(guard, 'T3', { ...ctx, now: now - 30 * DAY });
  assert.equal(topic(reminder, { now: now - 1 }), undefined);
  const current = topic(reminder);
  assert.deepEqual(current.snapshot.operations, ['retire']);
  assert.deepEqual(current.snapshot.guardingIds, [guard]);
  assert.equal(topic(guard), undefined);
  event(guard, 'failed');
  assert.equal(topic(reminder), undefined);
});

for (const mode of ['still_valid', 'guard_removed', 'guard_failed', 'reminder_missed']) {
  test('退役审批在写事务内重查原守卫与反例 ' + mode, t => {
    const { ctx, memory, event } = fixture(t);
    const guidance = '构建前核对参数';
    const id = memory({ guidance }, now - 40 * DAY);
    const guard = memory({ guidance }, now - 40 * DAY);
    changeTier(guard, 'T3', { ...ctx, now: now - 31 * DAY });
    const round = exportEvolveRound({ ...ctx, kind: 'review' });
    assert.equal(round.topics.length, 1);
    const original = round.topics[0];
    assert.deepEqual(original.snapshot.guardingIds, [guard]);
    const { runId } = startEvolutionRun({ ...ctx, ...round });
    assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'review-guard' }).ok);
    const file = join(round.runDir, 'proposals.json');
    writeFileSync(file, JSON.stringify({
      runId, decisions: [{ topicKey: original.topicKey, verdict: 'accepted', reason: '有守卫', proposalIndexes: [0] }],
      proposals: [{ title: '退役旧提醒', targetKind: 'memory_update', draftPayload: {
        memoryId: id, action: 'forget', operation: 'retire', reason: '已有守卫', patch: {}
      } }]
    }));
    assert.ok(importEvolutionReport({ ...ctx, runId, file }).ok);
    const retire = () => listInboxProposals({ ...ctx, targetKind: 'memory_update' })[0];
    if (mode === 'guard_removed') changeTier(guard, 'T1', { ...ctx, now: now + 1 });
    if (mode === 'guard_failed') event(guard, 'failed', { ts: now + 1 }, { reportedExitCode: 1 });
    if (mode === 'reminder_missed') event(id, 'missed', { ts: now + 1 }, { reportedExitCode: 1 });
    const approved = applyInboxProposalDecision({ ...ctx, now: now + 10, proposalId: retire().id, decision: 'approved' });
    assert.equal(approved.ok, mode === 'still_valid', approved.error);
    assert.equal(retire().status, mode === 'still_valid' ? 'approved' : 'pending');
    assert.equal(getProjectMemoryById(id, ctx).status, mode === 'still_valid' ? 'archived' : 'active');
  });
}

test('扩大作用域只变更范围，不能附带改写内容、宿主或触发条件', async () => {
  const { validateProposalInput } = await import('../src/core/evolution-engine.mjs');
  const proposal = patch => validateProposalInput({ targetKind: 'memory_update', title: '扩域',
    draftPayload: { memoryId: 1, action: 'update', operation: 'expand_scope', reason: '跨项目反例', patch } });
  assert.equal(proposal({}).ok, true);
  for (const patch of [{ body: '其它内容' }, { hosts: ['elsewhere'] }, { triggers: [] }]) {
    assert.equal(proposal(patch).ok, false);
  }
});
