import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { registerVerificationWorkspace } from '../src/core/verification-scope.mjs';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { createFallbackMemoryProposals } from '../src/core/friction-collector.mjs';
import { evaluateMemoryHealth, readHealthIssuesInTx, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import {
  consumeMemoryFeedbackSignals, getProjectMemoryById, insertFrictionSignals, listMemoryEvents,
  openEvolutionDb, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';

const now = Date.parse('2026-12-15T05:00:00Z');
function setup(t) {
  const base = mkdtempSync(join(process.env.TIANGONG_HOME, 'scope-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = name => mkdirSync(join(base, name), { recursive: true });
  const qa = dir('case'), ws = workspaceHash(qa), other = workspaceHash(dir('test-business'));
  const ctx = { now, dataDir: dir('data'), appDataDir: dir('host') };
  const { id } = upsertProjectMemory({ title: '独立样本', memoryType: 'lesson', guidance: '不跨工作区学习',
    scope: 'global', tier: 'T1' }, { ...ctx, now: now - 60000 });
  assert.ok(id);
  const inspect = () => {
    const db = openEvolutionDb({ ...ctx, readOnly: true });
    try { return readHealthIssuesInTx(db, { now, workspaceHash: '' }).get(id) || []; }
    finally { db.close(); }
  };
  return { ctx, id, qa, ws, other, inspect };
}

test('验收登记只排除指定工程：既有漏送与空作用域子会话不再升档，审计和业务样本都保留', async t => {
  const { ctx, id, qa, ws, other, inspect } = setup(t);
  const emit = (cid, hash, parent = '') => ({ memoryId: id, eventType: 'missed', ts: now - 100,
    workspaceHash: hash, conversationId: cid, parentConversationId: parent, isSubsession: !!parent,
    detail: { source: 'attribution', features: [{ kind: 'error_category', value: 'inline_script_syntax' }] } });
  recordMemoryEvents([emit('test-parent', ws), emit('test-child', '', 'test-parent'), emit('business', other)], ctx);
  assert.ok(inspect().includes('under_delivered'));
  const cli = extra => runEvolutionCli(['isolate-verification', '--workspace', qa, ...extra], { ...ctx, stdout() {}, stderr() {} });
  assert.notEqual(await cli([]), 0);
  assert.ok(inspect().includes('under_delivered'));
  assert.equal(await cli(['--yes']), 0);
  assert.equal(registerVerificationWorkspace(qa, ctx).registered, false);
  assert.ok(!inspect().includes('under_delivered'));
  const evidence = listMemoryEvents(id, ctx).filter(e => e.eventType === 'missed');
  assert.equal(evidence.length, 3);
  assert.deepEqual(evidence.filter(e => e.verificationOnly).map(e => e.conversationId).sort(), ['test-child','test-parent']);
  assert.ok(runMemoryHealthAdjustment(ctx).ok);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  recordMemoryEvents([emit('business-two', other)], ctx);
  assert.ok(inspect().includes('under_delivered'));
});

test('登记后仍保留实际送达，测试命中、纠正和兜底提案不能污染正式记忆', t => {
  const { ctx, id, qa, ws } = setup(t);
  assert.ok(registerVerificationWorkspace(qa, ctx).ok);
  const before = getProjectMemoryById(id, ctx);
  const rows = ['memory_hit', 'memory_delivery', 'user_correction'].map((signalType, i) => ({
    uid: 'local-test-' + i, conversationId: 'probe', signalType, workspaceHash: ws, ts: now - 10 + i,
    payload: { ids: [id], channel: 'context_reminder', stale: true }
  }));
  assert.equal(insertFrictionSignals(rows, ctx).inserted, 3);
  assert.equal(consumeMemoryFeedbackSignals(ctx).deliveryEvents, 1);
  const after = getProjectMemoryById(id, ctx);
  assert.equal(after.status, before.status);
  assert.equal(after.hitCount, before.hitCount);
  assert.equal(after.lastUsedMs, before.lastUsedMs);
  assert.equal(listMemoryEvents(id, ctx).find(e => e.eventType === 'delivered').verificationOnly, true);
  const fallback = createFallbackMemoryProposals([{ signalType: 'user_feedback', ts: now, workspaceHash: ws,
    conversationId: 'probe', payload: { category: 'acted_before_answer', quote: '先回答，不要直接改代码' } }], ctx);
  assert.deepEqual(fallback, { created: 0, merged: 0, rejected: 0 });
});

test('纯取阅不能抬高或拉低守住率，真实操作单独评价', () => {
  const memory = { id: 1, tier: 'T1', status: 'active', createdMs: now - 10000 };
  const event = (cid, type, relation) => ({ conversationId: cid, eventType: type, detail: { relation }, ts: now - 1 });
  const reads = ['memory_get','memory_file','citation','keyword'].map(k => event(k, 'used', k));
  const held = ['a','b','c'].map(k => event(k, 'held', 'session_end'));
  assert.equal(evaluateMemoryHealth(memory, reads, { now }).health, 'observing');
  assert.equal(evaluateMemoryHealth(memory, [...reads, ...held], { now }).health, 'effective');
  assert.equal(evaluateMemoryHealth(memory, [...reads, ...held, event('d','used','command')], { now }).health, 'observing');
});
