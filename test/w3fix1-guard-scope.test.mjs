import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { applyMemoryPatch, rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import {
  createInboxProposal, getProjectMemoryById, listInboxProposals, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { previewTierChange } from '../src/core/memory-tier-change.mjs';

function fixture(t) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'guard-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = name => mkdirSync(join(root, name), { recursive: true });
  const now = Date.now();
  const ctx = { dataDir: dir('data'), appDataDir: dir('ag'), workspaceRoot: dir('project'), now };
  const ws = workspaceHash(ctx.workspaceRoot);
  const preview = proposalId => previewTierChange({ ...ctx, proposalId });
  const approve = (proposalId, approvalHash) => applyInboxProposalDecision({
    ...ctx, proposalId, decision: 'approved', approvalHash, now: now + 100
  });
  const manual = (memoryId, hash, title, evidence) => createInboxProposal({
    workspaceHash: hash, title, targetKind: 'tier_change', evidence,
    draftPayload: { memoryId, fromTier: 'T1', toTier: 'T3', reason: '复核参数',
      guard: { mode: 'warn', patterns: ['python -c :escaped_quote'] } }
  }, ctx).id;
  return { ctx, ws, now, dir, preview, approve, manual };
}

test('原项目的具名复审、面板和历史申请均不能在扩域后重新预览为全局守卫', t => {
  const { ctx, ws, now, dir, preview, approve, manual } = fixture(t);
  const other = dir('other');
  const add = (workspaceRoot, title, body) => saveMemory({
    workspaceRoot, type: 'lesson', title, body, why: '核对参数', howToApply: '脚本环境'
  }, { ...ctx, now: now - 40 * 86400000 }).id;
  const id = add(ctx.workspaceRoot, '本地经验', '旧版说明');
  const peer = add(other, '另一项目', '检查脚本引号');
  assert.ok(applyMemoryPatch(id, { body: '检查脚本引号' }, { actor: 'panel' }, { ...ctx, now: now - 15000 }).ok);
  const detail = { source: 'attribution', command: 'python -c "print(\\"x\\")"', signalType: 'cmd_fail',
    category: 'pwsh_parser_error', reportedExitCode: 1, deliveredMs: now - 2000 };
  const failures = [1, 2].map(i => ({ memoryId: id, workspaceHash: ws, conversationId: 'case-' + i,
    ts: now - 500 + i, eventType: 'failed', detail }));
  assert.equal(recordMemoryEvents([...failures, { memoryId: peer, workspaceHash: workspaceHash(other),
    conversationId: 'peer', ts: now - 400, eventType: 'missed', detail: { source: 'attribution', reportedExitCode: 1 }
  }], ctx).inserted, 3);
  const kind = 'review';
  const out = exportEvolveRound({ ...ctx, kind });
  assert.ok(out.ok, out.error);
  const run = startEvolutionRun({ ...ctx, kind, runDir: out.runDir, workspaceHash: out.workspaceHash, topics: out.topics });
  assert.ok(run.ok, run.error);
  assert.ok(attachEvolutionRun({ ...ctx, runId: run.runId, conversationId: 'review-session' }).ok);
  const topic = out.topics.find(item => item.snapshot.memory.id === id);
  const guard = topic.snapshot.candidates.find(c => c.targetKind === 'tier_change');
  assert.ok(guard && topic.snapshot.promotion.eligible && topic.snapshot.operations.includes('expand_scope'));
  const decisions = out.topics.map(({ topicKey }) => topicKey === topic.topicKey
    ? { topicKey, verdict: 'accepted', reason: '再次失守', memoryId: id, proposalIndexes: [0, 1] }
    : { topicKey, verdict: 'discarded', reason: '保留已有内容' });
  const expand = { targetKind: 'memory_update', title: '扩大范围',
    draftPayload: { memoryId: id, operation: 'expand_scope', action: 'update', reason: '同类反例', patch: {} } };
  const file = join(out.runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({ runId: run.runId, decisions, proposals: [guard, expand] }));
  const imported = importEvolutionReport({ ...ctx, runId: run.runId, file });
  assert.ok(imported.ok, imported.error);
  const inbox = listInboxProposals(ctx);
  const original = inbox.find(item => item.targetKind === 'tier_change');
  assert.equal(original.workspaceHash, ws);
  const proposals = [original.id, manual(id, ws, '主动申请', { source: 'panel', memoryId: id }), manual(id, ws, '历史申请')];
  const previews = proposals.map(preview);
  assert.ok(previews.every(p => p.scope === 'project_private'));
  const expanded = approve(inbox.find(item => item.targetKind === 'memory_update').id);
  assert.ok(expanded.ok, expanded.error);
  assert.equal(getProjectMemoryById(id, ctx).scope, 'global');
  for (const [i, proposalId] of proposals.entries()) {
    assert.equal(approve(proposalId, previews[i].approvalHash).ok, false);
    const fresh = preview(proposalId);
    const result = approve(proposalId, fresh.approvalHash);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'scope_mismatch');
    assert.equal(fresh.reason, 'scope_mismatch');
  }
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  assert.ok(rollbackMemoryRevision(expanded.revisionId, { ...ctx, now: now + 200 }).ok);
  const current = preview(original.id);
  assert.equal(current.scope, 'project_private');
  // 恢复原作用域不会复活旧复审的授权。原提案需重新复核生成，面板独立申请仍可批准与撤销。
  const stale = approve(original.id, current.approvalHash);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'insufficient_evidence');
  assert.match(stale.error, /重新核验/);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  const panelId = proposals[1];
  const panel = preview(panelId);
  assert.equal(panel.scope, 'project_private');
  const approved = approve(panelId, panel.approvalHash);
  assert.ok(approved.ok, approved.error);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T3');
  assert.ok(rollbackMemoryRevision(approved.revisionId, { ...ctx, now: now + 300 }).ok);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
});

test('原本全局的经验允许面板直接申请，旧式手动申请可带来源项目哈希', t => {
  const { ctx, ws, preview, approve, manual } = fixture(t);
  const { id } = upsertProjectMemory({ scope: 'global', title: '全局脚本', memoryType: 'lesson', guidance: '检查参数' }, ctx);
  for (const proposalId of [manual(id, ws, '旧式申请'), manual(id, '', '全局申请', { source: 'panel', memoryId: id })]) {
    const view = preview(proposalId);
    assert.equal(view.scope, 'global');
    const result = approve(proposalId, view.approvalHash);
    assert.ok(result.ok, result.error);
    assert.ok(rollbackMemoryRevision(result.revisionId, ctx).ok);
  }
});
