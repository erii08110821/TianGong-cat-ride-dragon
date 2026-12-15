import './helpers/isolate-tiangong-home.mjs';
import { writeGenerationFixture } from './helpers/protobuf-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { resetSemanticEvolveLaunchState, triggerSemanticEvolveSession } from '../src/core/evolution-engine.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { importEvolutionReport } from '../src/core/evolution-reports.mjs';
import { getProjectMemoryById, insertFrictionSignals, openEvolutionDb, recordMemoryEvents, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { checkReviewPromotionInTx } from '../src/core/memory-review.mjs';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';

function fixture(t) {
  resetSemanticEvolveLaunchState();
  const dir = mkdtempSync(join(tmpdir(), 'tg-strong-'));
  const dataDir = join(dir, 'data');
  const requests = [];
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'test-only' };
  const projects = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const reply = payload => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
    if (url.endsWith('/ReadProjects')) return reply({ projects });
    if (url.endsWith('/CreateProject')) {
      projects.push(body.project);
      return reply({});
    }
    if (url.endsWith('/ListConversations')) return reply({ conversations: [] });
    assert.ok(url.endsWith('/CreateConversation'));
    requests.push(body);
    return reply({ conversation: { id: 'strong-' + requests.length } });
  };
  const opts = { dataDir, appDataDir: join(dir, 'app'), pluginRoot: join(dir, 'plugin'), portFile: join(dir, 'none'), env, fetchImpl };
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({ ...opts, supervisor });
  const rpc = (method, params = {}) => bridge.dispatchRpc('evolution.' + method, params);
  t.after(async () => {
    await bridge.stop();
    await supervisor.stopAll();
    resetSemanticEvolveLaunchState();
    rmSync(dir, { recursive: true, force: true });
  });
  function submit({ runDir, runId }, proposals, verdict = 'accepted') {
    const { topics } = JSON.parse(readFileSync(join(runDir, 'scan.json'), 'utf8'));
    assert.equal(topics.length, 1);
    const decisions = [{ topicKey: topics[0].topicKey, verdict, reason: '综合证据', proposalIndexes: proposals.map((_, i) => i) }];
    const file = join(runDir, 'proposals.json');
    writeFileSync(file, JSON.stringify({ runId, decisions, proposals }));
    writeGenerationFixture(opts.appDataDir, 'strong-' + requests.length, ['gemini-4-neon-xhigh']);
    return importEvolutionReport({ dataDir, appDataDir: opts.appDataDir, runId, file });
  }
  return { opts, requests, rpc, submit };
}

test('全局发起、报告、定点改判只回看原主题，创建前暂停不会创建会话或留下运行中报告', async t => {
  const { opts, requests, rpc, submit } = fixture(t);
  insertFrictionSignals([{ uid: 'initial', ts: Date.now() - 100, signalType: 'user_feedback',
    payload: { quote: '先回答问题', category: 'instruction' } }], opts);
  const paused = await triggerSemanticEvolveSession({
    ...opts, kind: 'global', automatic: true, exportRound: exportEvolveRound, recheck: ({ runId }) => {
      assert.ok(runId > 0);
      return { ok: false, reason: 'host_busy' };
    }
  });
  assert.equal(paused.reason, 'host_busy');
  assert.equal(requests.length, 0);
  assert.equal((await rpc('getReport', { runId: paused.runId })).report.status, 'failed');
  const launch = await rpc('runSemanticEvolveNow', { kind: 'global' });
  assert.equal(launch.ok, true, launch.summary);
  assert.ok(submit(launch, [], 'discarded').ok);
  const detail = await rpc('getReport', { runId: launch.runId });
  assert.ok(detail.decisions[0].canReconsider);
  insertFrictionSignals([{ uid: 'later', ts: Date.now() - 10, signalType: 'user_feedback',
    payload: { quote: '另一个问题', category: 'other' } }], opts);
  const decisionId = detail.decisions[0].id;
  const again = await rpc('reconsider', { decisionId });
  assert.equal(again.ok, true, again.summary);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(r => r.projectId === launch.projectId && r.model === 'gemini-4-neon-xhigh'));
  assert.ok(requests[1].prompt[0].text.includes('--run-id ' + again.runId));
  assert.ok(!readFileSync(join(again.runDir, 'scan.json'), 'utf8').includes('另一个问题'));
  const result = submit(again, [{ targetKind: 'memory_global', title: '回答提问', draftPayload: { guidance: '先给结论' } }]);
  assert.equal(result.ok, true, result.error);
  assert.equal((await rpc('listReports')).reports.length, 3);
  const [original] = (await rpc('getReport', { runId: launch.runId })).decisions;
  assert.equal(original.reconsiderRunId, again.runId);
  assert.equal(original.reconsiderStatus, 'completed');
  assert.equal(original.canReconsider, false);
  assert.equal((await rpc('reconsider', { decisionId })).ok, false);
  assert.equal(requests.length, 2);
  assert.ok((await rpc('getDashboard')).ok);
});

test('复审双提案从导出走到报告与审批，改写前后都不能把旧失守用于强制升档', async t => {
  const { opts, requests, rpc, submit } = fixture(t);
  const now = Date.now();
  const { id } = upsertProjectMemory({
    scope: 'global', title: '脚本参数处理', guidance: '请先检查引号', memoryType: 'lesson'
  }, { ...opts, now: now - 5000 });
  function failures(prefix, ts) {
    return recordMemoryEvents([0, 1].map(i => ({
      memoryId: id, eventType: 'failed', conversationId: prefix + i, ts: ts + i,
      detail: { command: 'python -c "print(\\"x\\")"', signalType: 'cmd_fail', reportedExitCode: 1,
        category: 'pwsh_parser_error', source: 'attribution', deliveredMs: ts - 1 }
    })), { ...opts, now: ts + 2 });
  }
  assert.equal(failures('early-', now - 1000).inserted, 2);
  const suggestions = await rpc('reviewMemories');
  assert.equal(suggestions.candidates.length, 2);
  let output = '';
  const code = await runEvolutionCli(['review-memories', '--data-dir', opts.dataDir, '--json'], {
    stdout: text => { output += text; }
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output).candidates, suggestions.candidates);
  assert.equal((await rpc('listReports')).reports.length, 0);
  const launch = await rpc('runSemanticEvolveNow', { kind: 'review' });
  assert.equal(launch.ok, true, launch.summary);
  assert.equal(requests[0].model, 'gemini-4-neon-xhigh');
  const result = submit(launch, suggestions.candidates);
  assert.equal(result.ok, true, result.error);
  const report = await rpc('getReport', { runId: launch.runId });
  const [rewrite, guard] = report.decisions[0].proposalIds;
  const single = await rpc('listInbox', { proposalId: rewrite, limit: 1 });
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0].id, rewrite);
  assert.ok(Object.hasOwn(single.items[0].memoryBefore, 'reviewDueMs'));
  assert.ok(Object.hasOwn(single.items[0].memoryBefore, 'duplicateOf'));
  await assert.rejects(rpc('listInbox', { proposalId: -1 }));
  const approve = async proposalId => {
    const preview = await rpc('previewChange', { proposalId });
    return rpc('decideProposal', { proposalId, action: 'approve_private', approvalHash: preview.approvalHash });
  };
  await assert.rejects(approve(guard), /改写|失守/);
  const changed = await rpc('decideProposal', { proposalId: rewrite, action: 'approve_private' });
  assert.equal(changed.ok, true);
  const [updated] = (await rpc('getReport', { runId: launch.runId })).decisions;
  assert.equal(updated.proposals.find(p => p.id === rewrite).status, 'approved');
  assert.equal(updated.proposals.find(p => p.id === guard).status, 'pending');
  const promotion = () => {
    const db = openEvolutionDb({ dataDir: opts.dataDir, readOnly: true });
    try {
      db.exec('BEGIN');
      return checkReviewPromotionInTx(db, id);
    } finally { db.close(); }
  };
  const beforeFailures = promotion();
  assert.equal(beforeFailures.eligible, false);
  assert.equal(beforeFailures.failedSessions, 0);
  assert.match(beforeFailures.reason, /失守/);
  await assert.rejects(approve(guard), /重新核验/);
  const afterRewrite = Date.now() + 10;
  assert.equal(failures('later-', afterRewrite).inserted, 2);
  // 新失守能满足升档门槛，但不能替换上轮审批依据。推进到下一轮，避开同类会话防连点窗口。
  t.mock.method(Date, 'now', () => afterRewrite + 120000);
  const afterFailures = promotion();
  assert.equal(afterFailures.eligible, true);
  assert.equal(afterFailures.failedSessions, 2);
  await assert.rejects(approve(guard), /重新核验/);
  assert.equal(getProjectMemoryById(id, opts).tier, 'T1');
  assert.ok((await rpc('decideProposal', { proposalId: guard, action: 'reject' })).ok);
  const next = await rpc('runSemanticEvolveNow', { kind: 'review' });
  assert.ok(next.ok, next.summary);
  const candidate = (await rpc('reviewMemories')).candidates.find(c => c.targetKind === 'tier_change');
  assert.ok(candidate);
  const imported = submit(next, [candidate]);
  assert.ok(imported.ok, imported.error);
  const [freshGuard] = (await rpc('getReport', { runId: next.runId })).decisions[0].proposalIds;
  assert.notEqual(freshGuard, guard);
  assert.equal((await approve(freshGuard)).ok, true);
  assert.equal(getProjectMemoryById(id, opts).tier, 'T3');
});
