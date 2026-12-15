import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerVerificationWorkspace } from '../src/core/verification-scope.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { applyInboxProposalDecision, auditMemoryAnchors, runDeterministicMining } from '../src/core/evolution-engine.mjs';
import { collectClusterEvidence, markWorkspaceEvolveReviewed, scanGlobalEvolution, scanWorkspaceEvolution } from '../src/core/evolution-scan.mjs';
import { attachEvolutionRun, getEvolutionReport, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { calibrateEvolutionPolicy } from '../src/core/evolution-policy.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import {
  createInboxProposal, decideInboxProposal, insertFrictionSignals, listInboxProposals, openEvolutionDb,
  recordMemoryEvents, upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-verification-mining-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = { dataDir: join(dir, 'data'), appDataDir: join(dir, 'ag'), now: Date.now() };
  const repo = join(dir, 'sample');
  const control = join(dir, 'sample-test');
  for (const path of [repo, control, ctx.dataDir, ctx.appDataDir]) mkdirSync(path);
  const ws = workspaceHash(repo), real = workspaceHash(control);
  const register = () => assert.equal(registerVerificationWorkspace(repo, ctx).workspaceHash, ws);
  let n = 0;
  const insert = (workspaceHash, conversationId, signalType = 'user_feedback', payload = { category: 'instruction' }) => {
    const uid = 'verification-' + ++n;
    return { uid, ts: ctx.now - 3600000 + n, workspaceHash, conversationId, signalType, fingerprint: 'fp', payload };
  };
  const add = (...rows) => assert.equal(insertFrictionSignals(rows, ctx).inserted, rows.length);
  const read = sql => {
    const db = openEvolutionDb({ ...ctx, readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  return { ctx, ws, real, repo, control, register, insert, add, read };
}

test('登记同时隔离新旧样本、同会话无项目行和跨域统计，不能借旧票据或原编号取证', t => {
  const { ctx, ws, real, repo, control, register, insert, add, read } = fixture(t);
  add(insert(ws, 'synthetic'), insert('', 'synthetic'), insert(real, 'real'), insert('', 'outside'));
  const opts = { ...ctx, workspaceRoot: repo };
  const before = scanWorkspaceEvolution(opts);
  assert.equal(before.totals.windowSignals, 1);
  assert.equal(scanGlobalEvolution(ctx).totals.windowSignals, 4);
  register();
  add(insert(ws, 'new'), insert(ws, ''), insert(real, 'new'));
  for (const automatic of [false, true]) {
    const global = scanGlobalEvolution({ ...ctx, automatic, evidenceLimit: 5 });
    assert.deepEqual(global.clusters[0].signalIds, [3, 4]);
    assert.equal(global.workspaceCount, 1);
    assert.equal(global.noWorkspace, 1);
    assert.equal(global.evidenceByCluster[global.clusters[0].key].items.length, 2);
    const clean = scanWorkspaceEvolution({ ...ctx, automatic, workspaceRoot: control, issueTicket: false });
    assert.deepEqual(clean.clusters[0].signalIds, [3]);
    assert.deepEqual(clean.clusters[0].crossWorkspace, { otherWorkspaces: 0, noWorkspace: 1 });
    assert.equal(scanWorkspaceEvolution({ ...opts, automatic }).review, null);
  }
  assert.equal(collectClusterEvidence({ ...opts, clusterKey: before.clusters[0].key, signalId: 1 }).found, false);
  assert.equal(markWorkspaceEvolveReviewed({ ...opts, ...before.review }).marked, 0);
  assert.equal(auditMemoryAnchors(opts).skipped, true);
  assert.equal(read('SELECT COUNT(*) AS n FROM friction_signals WHERE processed=0')[0].n, 7);
});

test('确定性挖掘在批次截断、命令配对及校准前排除验收会话，保留正常对照', t => {
  const { ctx, ws, real, repo, register, insert, add, read } = fixture(t);
  const inject = (hash, id) => insert(hash, id, 'inject', { channel: 'ui_craft' });
  const pair = (hash, id) => insert(hash, id, 'cmd_fail_then_fix', { failedCommand: 'npm run t', successCommand: 'npm test' });
  const skip = (hash, id) => insert(hash, id, 'escape_hatch', { tag: '#skip-review' });
  const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
  add(...many(50, i => inject(ws, 'fake-' + i)), ...many(3, i => pair(ws, 'fake-' + i)),
    ...many(5, i => skip(ws, 'fake-' + i)), insert(ws, 'fake-0', 'review_defect'), inject('', 'fake-0'));
  register();
  add(...many(5, i => inject(real, 'normal-' + i)), ...many(3, i => pair(real, 'normal-' + i)),
    ...many(5, i => skip('', 'outside-' + i)));
  const visits = [];
  const mine = extra => runDeterministicMining({ ...ctx, ...extra, readTranscriptEntries: cid => { visits.push(cid); return []; } });
  assert.equal(mine({ workspaceRoot: repo }).d6.processedInjects, 0);
  const result = mine();
  assert.equal(result.d6.noEdit, 5);
  assert.equal(result.r1.proposalsCreated, 1);
  assert.equal(result.r2.proposalsCreated, 2);
  assert.equal(visits.length, 5);
  assert.ok(visits.every(cid => cid.startsWith('normal-')));
  assert.equal(read("SELECT COUNT(*) AS n FROM friction_signals WHERE conversation_id LIKE 'fake-%' AND processed=0")[0].n, 60);
  assert.equal(listInboxProposals(ctx).length, 3);
});

test('全局回合在登记后禁止补交、定点改判和批准，历史报告可查、原提案可驳回', t => {
  const { ctx, ws, real, register, insert, add } = fixture(t);
  add(insert(ws, 'fake'), insert(real, 'real'), insert(ws, 'fake2', 'user_feedback', { category: 'tests' }));
  const topics = [
    { topicKey: 'user_feedback:instruction', signalIds: [1, 2], allowedTargets: ['memory_global'] },
    { topicKey: 'user_feedback:tests', signalIds: [3], allowedTargets: [] }
  ];
  function begin(name) {
    const runDir = join(getEvolveRunsRoot(ctx), name);
    mkdirSync(runDir, { recursive: true });
    const result = startEvolutionRun({ ...ctx, runDir, kind: 'global', topics });
    if (!result.ok) return result;
    const { runId } = result;
    assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'strong-' + name }).ok);
    const file = join(runDir, 'proposals.json');
    writeFileSync(file, JSON.stringify({ runId, decisions: [
      { topicKey: topics[0].topicKey, verdict: 'accepted', reason: '纠正', proposalIndexes: [0] },
      { topicKey: topics[1].topicKey, verdict: 'discarded', reason: '单次' }
    ], proposals: [{ targetKind: 'memory_global', title: '构建检查', draftPayload: { guidance: '核对构建脚本。' } }] }));
    return { ...ctx, runId, file };
  }
  const first = begin('first');
  assert.ok(importEvolutionReport(first).ok);
  const pending = begin('pending');
  assert.ok(getEvolutionReport(first).decisions[1].canReconsider);
  const [item] = listInboxProposals(ctx);
  register();
  assert.equal(getEvolutionReport(first).decisions[1].canReconsider, false);
  assert.equal(begin('new').reason, 'insufficient_evidence');
  assert.equal(importEvolutionReport(pending).reason, 'insufficient_evidence');
  const global = scanGlobalEvolution(ctx);
  assert.deepEqual(global.clusters[0].signalIds, [2]);
  assert.deepEqual(global.coverage, []);
  const decide = decision => applyInboxProposalDecision({ ...ctx, proposalId: item.id, decision });
  assert.equal(decide('approved').reason, 'insufficient_evidence');
  assert.ok(decide('rejected').ok);
  const { feedback } = calibrateEvolutionPolicy(ctx).entry;
  assert.equal(feedback.discarded, 0);
  assert.equal(feedback.rejected, 0);
});

test('非报告提案按会话、原事件及工作区回查，已审批保留，撤销和复审不混入周校准', t => {
  const { ctx, ws, real, register, insert, add, read } = fixture(t);
  add(insert(ws, 'fake'));
  const { id } = upsertProjectMemory({ scope: 'global', title: '检查', guidance: '运行检查' }, ctx);
  assert.equal(recordMemoryEvents([{ memoryId: id, workspaceHash: ws, conversationId: 'fake', eventType: 'missed' }], ctx).inserted, 1);
  const eventId = read("SELECT id FROM memory_events WHERE event_type='missed'")[0].id;
  const propose = (title, workspaceHash, evidence = {}) => createInboxProposal({
    targetKind: 'memory_global', title, workspaceHash, evidence, draftPayload: { guidance: '先核对脚本' }
  }, ctx).id;
  const old = propose('旧批准', ws);
  assert.equal(decideInboxProposal(old, 'approved', ctx).updated, 1);
  const pending = [
    propose('旧会话', '', { sessions: ['fake'] }), propose('旧事件', '', { eventIds: [eventId] }),
    propose('旧项目', ws), propose('合并会话', '', { conversationIds: ['real', 'fake'] })
  ];
  const control = propose('真实', real);
  register();
  const runDir = join(getEvolveRunsRoot(ctx), 'review');
  mkdirSync(runDir, { recursive: true });
  const review = startEvolutionRun({ ...ctx, runDir, kind: 'review', topics: [{
    topicKey: 'review:old', eventIds: [eventId], memoryIds: [id], allowedTargets: ['memory_update']
  }] });
  assert.equal(review.reason, 'insufficient_evidence');
  for (const proposalId of pending) {
    const decide = decision => applyInboxProposalDecision({ ...ctx, proposalId, decision });
    assert.equal(decide('approved').reason, 'insufficient_evidence');
    assert.ok(decide('rejected').ok);
  }
  assert.equal(decideInboxProposal(control, 'approved', ctx).updated, 1);
  assert.equal(read(`SELECT status FROM evolution_inbox WHERE id=${old}`)[0].status, 'approved');
  withEvolutionWriteTransaction(db => {
    const undo = db.prepare("INSERT INTO memory_revisions(memory_id,ts,action,evidence_json,rolled_back_ms) VALUES(?,?,'review',?,?)");
    for (const proposalId of [old, control]) undo.run(id, ctx.now, JSON.stringify({ proposalId }), ctx.now);
  }, ctx);
  const { feedback } = calibrateEvolutionPolicy(ctx).entry;
  assert.equal(feedback.approved, 1);
  assert.equal(feedback.rejected, 0);
  assert.equal(feedback.undone, 1);
});
