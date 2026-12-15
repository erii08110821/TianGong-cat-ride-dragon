import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { insertFrictionSignals, listInboxProposals, openEvolutionDb } from '../src/core/evolution-store.mjs';
import {
  applyPendingRulePatchNow, approveRulePatch, previewRulePatch, processPendingRulePatches, undoRulePatch
} from '../src/core/rule-patch.mjs';

const invalidate = "UPDATE friction_signals SET payload_json='{}' WHERE uid='review-source'";
const warm = () => ({ cold: false, reason: 'warm' });
const cold = () => ({ cold: true });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-queue-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = { dataDir: join(root, 'data'), appDataDir: join(root, 'app'), configRoot: join(root, 'config'),
    now: Date.now(), kind: 'global' };
  for (const dir of [ctx.dataDir, ctx.appDataDir, ctx.configRoot]) mkdirSync(dir);
  insertFrictionSignals([{ uid: 'review-source', ts: ctx.now - 100, signalType: 'user_feedback',
    payload: { category: 'instruction', quote: '先回答问题' } }], ctx);
  const out = exportEvolveRound(ctx);
  assert.ok(out.ok, out.error);
  const run = startEvolutionRun({ ...ctx, runDir: out.runDir, workspaceHash: out.workspaceHash, topics: out.topics });
  assert.ok(run.ok, run.error);
  const { runId } = run;
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'global-review' }).ok);
  const file = join(out.runDir, 'proposals.json');
  const decisions = [{ topicKey: out.topics[0].topicKey, verdict: 'accepted', reason: '用户明确要求', proposalIndexes: [0] }];
  const proposals = [{ targetKind: 'rule_patch', title: '回答顺序', draftPayload: { target: 'global', text: '先回答问题。' } }];
  writeFileSync(file, JSON.stringify({ runId, decisions, proposals }));
  const imported = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(imported.ok, imported.error);
  const [{ id: proposalId }] = listInboxProposals(ctx);
  const preview = previewRulePatch({ ...ctx, proposalId });
  assert.ok(preview.ok, preview.error);
  const opts = { ...ctx, proposalId, approvalHash: preview.approvalHash, cacheStateFn: cold };
  const queue = () => assert.equal(approveRulePatch({ ...opts, cacheStateFn: warm }).status, 'queued');
  db = openEvolutionDb(ctx);
  return { db, queue, opts, path: preview.outputPath };
}

test('报告依据已变化时不能直接批准规则补丁', t => {
  const { db, opts, path } = fixture(t);
  db.exec(invalidate);
  const rejected = approveRulePatch(opts);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /重新核验/);
  assert.equal(db.prepare('SELECT status FROM evolution_inbox WHERE id=?').get(opts.proposalId).status, 'pending');
  assert.equal(existsSync(path), false);
});

for (const duringPrepare of [false, true]) {
  test(duringPrepare ? '准备事务提交时依据变化，持锁发布前复核并清除写入意图' : '排队期间依据变化，立即执行也不准备写入', t => {
    const { db, queue, opts, path } = fixture(t);
    queue();
    // 在写入意图时同步变更证据，保证第二个事务开始时已失效，不依赖竞争时序。
    if (duringPrepare) db.exec(`CREATE TRIGGER change_proof AFTER UPDATE OF intent ON rule_patch_jobs
      WHEN NEW.intent>0 BEGIN ${invalidate}; END`);
    else db.exec(invalidate);
    const result = duringPrepare ? processPendingRulePatches(opts).results[0] : applyPendingRulePatchNow(opts);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'conflict');
    assert.match(result.error, /重新核验/);
    assert.equal(result.history.some(e => e.reason === 'prepared'), duringPrepare);
    assert.equal(db.prepare('SELECT intent FROM rule_patch_jobs WHERE proposal_id=?').get(opts.proposalId).intent, 0);
    assert.equal(existsSync(path), false);
    assert.deepEqual(processPendingRulePatches(opts).results, []);
  });
}

test('文件已写而提交中断，证据变化不阻断补记和撤销', t => {
  const { db, queue, opts, path } = fixture(t);
  queue();
  db.exec(`CREATE TABLE commit_probe(id INTEGER REFERENCES rule_patch_jobs(seq) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER UPDATE OF status ON rule_patch_jobs WHEN NEW.status='applied'
    BEGIN INSERT INTO commit_probe VALUES(-1); END`);
  assert.equal(processPendingRulePatches(opts).results[0].ok, false);
  const applied = readFileSync(path, 'utf8');
  assert.match(applied, /先回答问题/);
  db.exec(`DROP TRIGGER fail_commit; ${invalidate}`);
  const [restored] = processPendingRulePatches(opts).results;
  assert.equal(restored.status, 'applied');
  assert.equal(restored.reason, 'recovered');
  assert.equal(readFileSync(path, 'utf8'), applied);
  assert.equal(undoRulePatch(opts).status, 'undone');
  assert.equal(existsSync(path), false);
});
