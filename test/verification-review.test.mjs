import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardPermitBatch, guardPermitHash } from '../src/core/command-guard-permit.mjs';
import { reviewCommandGuardResults } from '../src/core/command-guard-review.mjs';
import { guardCommandHash } from '../src/core/command-guard.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import {
  createInboxProposal, getProjectMemoryById, insertMemoryEventInTx, listInboxProposals, listMemoryEvents,
  openEvolutionDb, readMemoryIndex, updateMemoryContent, upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import {
  checkReviewExpansionInTx, checkReviewPromotionInTx, reviewEvidenceDigestInTx, reviewMemories
} from '../src/core/memory-review.mjs';
import { flushMemoryHealthIndexes, rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import { applyGuardCorrections, previewTierChange } from '../src/core/memory-tier-change.mjs';
import { registerVerificationWorkspace } from '../src/core/verification-scope.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const now = Date.parse('2026-12-01T12:00:00Z');

function fixture(t) {
  const base = mkdtempSync(join(process.env.TIANGONG_HOME, 'verification-review-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = name => mkdirSync(join(base, name), { recursive: true });
  const ctx = { dataDir: folder('plugin'), appDataDir: folder('app'), workspaceRoot: folder('repo'), now };
  const root = folder('sample');
  const sample = workspaceHash(root);
  const ordinary = workspaceHash(ctx.workspaceRoot);
  const other = workspaceHash(folder('verification-test'));
  const register = () => assert.equal(registerVerificationWorkspace(root, ctx).workspaceHash, sample);
  const inspect = fn => {
    const db = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
    try { db.exec('BEGIN'); return fn(db); } finally { db.close(); }
  };
  const memory = (hash = '', extra = {}) => {
    const { id } = upsertProjectMemory({
      scope: hash ? 'project_private' : 'global', workspaceHash: hash, title: '核实脚本',
      guidance: '先检查脚本参数', memoryType: 'lesson', hosts: ['antigravity'], ...extra
    }, { ...ctx, now: now - 10000 });
    assert.ok(id);
    return id;
  };
  const event = (memoryId, workspaceHash, conversationId, extra = {}) => {
    const id = withEvolutionWriteTransaction(db => insertMemoryEventInTx(db, {
      memoryId, workspaceHash, conversationId, ts: now - 100, eventType: 'failed',
      detail: { source: 'attribution', category: 'acted_before_answer', deliveredMs: (extra.ts ?? now - 100) - 1 }, ...extra
    }), ctx).value;
    assert.ok(id);
    return id;
  };
  return { ctx, register, sample, ordinary, other, memory, event, inspect };
}

test('复审与升档按登记排除工作区、关联会话和子会话，保留无登记历史与后续业务', t => {
  const { ctx, register, ordinary, other, sample, memory, event, inspect } = fixture(t);
  const id = memory('', { memoryType: 'feedback' });
  assert.ok(updateMemoryContent(id, { body: '改写后的正文' }, { ...ctx, now: now - 5000 }).ok);
  const first = event(id, other, 'regular');
  event(id, sample, 'sample');
  event(id, '', 'sample');
  event(id, '', 'child', { parentConversationId: 'sample', isSubsession: true });
  const promotion = () => inspect(db => checkReviewPromotionInTx(db, id, ctx));
  assert.equal(promotion().eligible, true);
  register();
  assert.equal(promotion().eligible, false);
  assert.deepEqual(promotion().eventIds, [first]);
  event(id, sample, 'after');
  const second = event(id, ordinary, 'business');
  assert.equal(promotion().eligible, true);
  assert.deepEqual(promotion().eventIds, [first, second]);
  const [topic] = reviewMemories(ctx).topics;
  assert.deepEqual(topic.eventIds, [first, second]);
  assert.equal(topic.snapshot.promotion.failedSessions, 2);
  assert.equal(listMemoryEvents(id, ctx).filter(e => e.eventType === 'failed').length, 6);
});

test('验收会话的改写不满足升档前置条件，保留现有正文与业务反例', t => {
  const { ctx, register, sample, ordinary, memory, event, inspect } = fixture(t);
  const id = memory();
  event(id, sample, 'rewrite', { ts: now - 6000 });
  const change = updateMemoryContent(id, { body: '现有正文' }, {
    ...ctx, now: now - 5000, evidence: { conversationId: 'rewrite' }
  });
  assert.ok(change.ok);
  const ids = ['a', 'b'].map(cid => event(id, ordinary, cid));
  const [before] = reviewMemories(ctx).topics;
  assert.equal(before.snapshot.promotion.eligible, true);
  register();
  assert.equal(inspect(db => checkReviewPromotionInTx(db, id, ctx).eligible), false);
  assert.throws(() => inspect(db => reviewEvidenceDigestInTx(db, before)));
  const [after] = reviewMemories(ctx).topics;
  assert.equal(after.snapshot.promotion.eligible, false);
  assert.deepEqual(after.eventIds, ids);
  assert.equal(after.snapshot.memory.body, '现有正文');
});

test('扩域按原件复核页外证据：登记后不能混入旧建议，普通同源项目仍可扩域', t => {
  const { ctx, register, ordinary, other, sample, memory, event, inspect } = fixture(t);
  const id = memory(ordinary);
  const excludedId = memory(sample);
  const proof = event(excludedId, sample, 'verified');
  const peer = memory(other);
  const retained = event(peer, other, 'retained');
  const topic = () => reviewMemories({ ...ctx, workspaceHash: ordinary }).topics[0];
  const before = topic();
  const eligible = ids => inspect(db => checkReviewExpansionInTx(db, id, ids, ctx).eligible);
  assert.equal(eligible([proof, retained]), true);
  assert.deepEqual(before.eventIds, []);
  register();
  assert.equal(reviewMemories({ ...ctx, workspaceHash: sample }).reviewed, 0);
  assert.equal(eligible([proof, retained]), false);
  assert.equal(eligible([retained]), true);
  assert.deepEqual(topic().snapshot.expansion.eventIds, [retained]);
  assert.throws(() => inspect(db => reviewEvidenceDigestInTx(db, before)));
  assert.equal(getProjectMemoryById(excludedId, ctx).status, 'active');
  const independent = topic();
  event(peer, other, 'correction', { eventType: 'corrected', ts: now - 1 });
  assert.equal(eligible([retained]), false);
  assert.notEqual(inspect(db => reviewEvidenceDigestInTx(db, independent)), independent.snapshot.evidenceDigest);
});

test('复审提案入箱后才登记：不能按原快照批准，仍可拒绝，正文不变', t => {
  const { ctx, register, sample, memory, event } = fixture(t);
  const id = memory();
  event(id, sample, 'pending-review', { detail: { source: 'attribution', category: 'acted_before_answer', quote: '先回答问题' } });
  const round = exportEvolveRound({ ...ctx, kind: 'review' });
  assert.ok(round.ok, round.error);
  const [topic] = round.topics;
  assert.ok(topic?.snapshot.candidates.length);
  const started = startEvolutionRun({ ...ctx, ...round });
  assert.ok(started.ok, started.error);
  const { runId } = started;
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'reviewer' }).ok);
  const file = join(round.runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({
    runId, proposals: [topic.snapshot.candidates[0]],
    decisions: [{ topicKey: topic.topicKey, verdict: 'accepted', reason: '复核改写', proposalIndexes: [0], memoryId: id }]
  }));
  const saved = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(saved.ok, saved.error);
  const { id: proposalId } = listInboxProposals(ctx)[0];
  register();
  const decide = decision => applyInboxProposalDecision({ ...ctx, proposalId, decision });
  assert.equal(decide('approved').ok, false);
  assert.equal(listInboxProposals(ctx)[0].status, 'pending');
  assert.equal(decide('rejected').ok, true);
  assert.equal(getProjectMemoryById(id, ctx).guidance, '先检查脚本参数');
});

test('守卫误拦复核不读取验收放行，已有回执只按业务证据收窄，可撤销并保留原审批', t => {
  const { ctx, sample, register, ordinary, event, memory } = fixture(t);
  const memoryId = memory();
  const patterns = ['python :heredoc'];
  const draftPayload = { memoryId, toTier: 'T3', reason: '核实脚本执行', guard: { mode: 'deny', patterns } };
  const { id: proposalId } = createInboxProposal({ workspaceHash: '', targetKind: 'tier_change', title: '脚本守卫', draftPayload }, ctx);
  const { approvalHash } = previewTierChange({ ...ctx, proposalId });
  const approval = applyInboxProposalDecision({ ...ctx, proposalId, approvalHash, decision: 'approved', now: now - 5000 });
  assert.ok(approval.ok, approval.error);
  const current = () => readMemoryIndex('_global', ctx).entries[0].guard;
  const guard = current();
  const permitHash = guardPermitHash(guardPermitBatch(memoryId, guard, ctx));
  const evidence = (hash, cid, confirmed) => {
    const commandHash = guardCommandHash('python - << END', cid, hash);
    const detail = { guardId: guard.guardId, permitHash, patterns, commandHash, callHash: '', mode: 'deny', passKind: 'once' };
    const add = (eventType, ts, proof = detail) => event(memoryId, hash, cid, { channel: 'guard', eventType, ts, detail: proof });
    const blockEventId = add('guard_block', now - 300);
    const passEventId = add('guard_pass', now - 200);
    if (confirmed) add('guard_false_block', now - 100, {
      ...detail, blockEventId, passEventId, exitCode: 0, receiptHash: 'a'.repeat(64)
    });
    return commandHash;
  };
  evidence(sample, 'old', true);
  evidence(sample, 'test-pass', false);
  evidence('', 'test-pass', false);
  evidence(ordinary, 'normal-pass', false);
  assert.equal(reviewCommandGuardResults(ctx).checked, 3);
  register();
  assert.deepEqual(reviewCommandGuardResults(ctx), { ok: true, skipped: false, checked: 1, inserted: 0 });
  assert.deepEqual(applyGuardCorrections(ctx).adjustments, []);
  const good = evidence(ordinary, 'business', true);
  const { adjustments } = applyGuardCorrections(ctx);
  assert.equal(adjustments.length, 1);
  assert.ok(flushMemoryHealthIndexes(ctx));
  assert.deepEqual(current().excluded, [good]);
  assert.ok(rollbackMemoryRevision(adjustments[0].revisionId, ctx).ok);
  assert.deepEqual(current(), guard);
  assert.equal(getProjectMemoryById(memoryId, ctx).tier, 'T3');
});
