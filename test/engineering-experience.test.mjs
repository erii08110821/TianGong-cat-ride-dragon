import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { initBlueprint, readBlueprint } from '../src/core/blueprint.mjs';
import { sliceEvidenceKey } from '../src/core/blueprint-evidence.mjs';
import { observeEngineeringExperience as observe, readEngineeringExperience as read } from '../src/core/engineering-experience.mjs';
import { decideInboxProposal, listInboxProposals, listProjectMemories, withEvolutionWriteTransaction } from '../src/core/evolution-store.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { markStateKey } from '../src/core/state.mjs';
import { registerVerificationWorkspace } from '../src/core/verification-scope.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-exp-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const ctx = { dataDir: join(root, 'data'), appDataDir: join(root, 'ag'), workspaceRoot: join(root, 'private-workspace'),
    conversationId: 'private-session', now: Date.now() };
  for (const dir of [ctx.dataDir, ctx.appDataDir, ctx.workspaceRoot]) mkdirSync(dir);
  return ctx;
}
const slice = (id, patch = {}) => ({ id, title: 'private-task', owner: 'private-worker', kind: 'implementation', tier: 'L2',
  status: 'pending', inputs: ['private-spec.md'], writeScopes: [`src/private-file-${id}.js`], dependsOn: [],
  requires: [], resources: [], verifyCmd: 'node private-test.mjs', ...patch });
const plan = (ctx, id, slices = [slice('private-slice')]) => ({
  version: 3, acceptanceVersion: 1, kind: 'engineering', orchestration: 'swarm', status: 'executing', goal: 'private-goal',
  workspaceRoot: ctx.workspaceRoot, id, createdAt: ctx.now - 10000, updatedAt: ctx.now, activeConversationId: ctx.conversationId,
  phases: [{ id: 'P', title: '交付', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W', slices }] },
    review: { invariants: ['可读'] }, verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: 'npm test' } } }],
  runtime: { generation: 1, attempts: [], sliceEvidence: {} }
});
function accept(ctx, bp, s, { repairs = 0, tier = 'L2', ms = 100, proof = true } = {}) {
  const author = hash('private-member'), authors = [author], reviewers = [hash('private-reviewer')], outputDigest = hash([s.id, repairs]);
  const receiptRef = hash([bp.id, s.id, outputDigest, authors, reviewers, s.verifyCmd]);
  s.status = 'accepted';
  bp.runtime.sliceEvidence[s.id] = { receiptRef, outputDigest, authors, reviewers, repairs, reviewStatus: 'passed',
    verifyAt: ctx.now, verifyPassed: true, verifyCmd: s.verifyCmd, independenceLevel: 'new_member_independent_review' };
  bp.runtime.attempts.push({ mode: 'implement', status: 'handed_back', model: 'private-requested-model', memberIdentity: author,
    sliceId: s.id, requestedAt: ctx.now - 5000, confirmedAt: ms ? ctx.now - ms - 1 : 0, endedAt: ctx.now - 1, snapshotAfter: outputDigest });
  if (proof) assert.ok(markStateKey(sliceEvidenceKey(bp, s), { receiptRef, checkpoint: { digest: outputDigest, repairs },
    writerTiers: { [author]: tier } }, ctx));
}
function sample(ctx, i, patch) {
  const s = slice(`private-slice-${i}`), bp = plan(ctx, `private-plan-${i}`, [s]);
  accept(ctx, bp, s, patch);
  observe(bp, ctx);
  return bp;
}
function stats(ctx, patch = {}) {
  const next = plan(ctx, 'future', [slice('next', patch)]);
  delete next.runtime;
  return read(next, ctx).bySlice.next;
}
const records = ctx => join(ctx.dataDir, 'engineering-experience');
const collect = ctx => assert.ok(collectFrictionSignalsOnce(ctx).deliveryBackfill);
const pending = ctx => listInboxProposals({ ...ctx, status: 'pending' });

test('真实派工、交回与独立验收：按宿主实测模型归档，未确认时间不作耗时', t => {
  const ctx = fixture(t), proof = createBlueprintProof(ctx);
  const init = initBlueprint({ ...plan(ctx, 'real'), envCheck: { checked: true } }, ctx);
  assert.ok(init.ok, JSON.stringify(init.validation));
  proof.accept('private-slice');
  const now = proof.opts();
  assert.equal(stats(now).samples, 1);
  assert.equal(stats(now).l2Samples, 1);
  assert.equal(stats(now).medianMs, null);
});

test('新工程按跨工程的同类 L2 返修率固化自动档位，关闭自动演进后不采信', t => {
  for (const enabled of [true, false]) {
    const ctx = fixture(t);
    createBlueprintProof(ctx);
    for (let i = 0; i < 5; i++) sample(ctx, i, { repairs: i < 3 ? 1 : 0 });
    assert.equal(stats(ctx).l2RepairRate, 0.6);
    if (!enabled) saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } }, ctx);
    const init = initBlueprint({ ...plan(ctx, 'next', [slice('new-name', { tier: 'auto' })]), envCheck: { checked: true } }, ctx);
    assert.ok(init.ok, JSON.stringify(init.validation));
    const saved = readBlueprint(init.blueprintPath).phases[0].stages.build.waves[0].slices[0];
    assert.equal(saved.tier, enabled ? 'L1' : 'L2');
    assert.equal(saved.tierReason.includes('返修'), enabled);
  }
});

test('只认本地验收凭据、成员档位及确认后交回；重放幂等、失效撤回、旧代不可复活', t => {
  const ctx = fixture(t);
  assert.equal(stats(ctx).repairRate, null);
  sample(ctx, 1, { proof: false });
  assert.equal(existsSync(records(ctx)), false);
  const bp = sample(ctx, 1, { repairs: 2, tier: 'L1', ms: 500 });
  observe(bp, ctx);
  const result = stats(ctx);
  assert.deepEqual([result.samples, result.repairs, result.repairRate, result.l1Samples, result.l1RepairRate, result.l2RepairRate, result.medianMs],
    [1, 2, 1, 1, 1, null, 500]);
  assert.deepEqual(read(bp, ctx).lines, []);
  const stale = structuredClone(bp);
  bp.runtime.generation++;
  bp.runtime.sliceEvidence['private-slice-1'].invalidated = true;
  observe(bp, ctx);
  observe(stale, ctx);
  assert.equal(stats(ctx).samples, 0);
  const newer = sample(ctx, 2, { tier: null, ms: 0 });
  assert.equal(stats(ctx).l2Samples, 0);
  assert.equal(stats(ctx).medianMs, null);
  newer.runtime.sliceEvidence['private-slice-2'].repairs++;
  observe(newer, ctx);
  assert.equal(stats(ctx).samples, 0);
});

test('同类结构跨编号匹配，按档区分；不跨工作树，磁盘无正文、命令、身份或路径，过期只读不续期', t => {
  const ctx = fixture(t);
  const bp = sample(ctx, 0, { tier: 'L1', ms: 300 });
  for (let i = 1; i <= 4; i++) sample(ctx, i, { repairs: i % 2, ms: i === 4 ? 0 : 100 * i });
  const s = stats(ctx);
  assert.deepEqual([s.samples, s.projects, s.medianMs, s.timedSamples, s.repairRate, s.l2Samples, s.l2RepairRate, s.l1RepairRate],
    [5, 5, 250, 4, 0.4, 4, 0.5, 0]);
  assert.equal(read(bp, ctx).lines.length, 1);
  for (const patch of [{ kind: 'integration' }, { resources: ['db'] }, { writeScopes: ['ui/index.tsx'] }, { dependsOn: ['x'] }]) {
    assert.equal(stats(ctx, { id: 'next', ...patch }).samples, 0);
  }
  const worktree = join(ctx.workspaceRoot, '..', 'worktree');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(ctx.workspaceRoot, '.git', 'worktrees', 'test')}`);
  assert.equal(workspaceHash(worktree), workspaceHash(ctx.workspaceRoot));
  assert.equal(stats({ ...ctx, workspaceRoot: worktree }).samples, 0);
  const files = readdirSync(records(ctx));
  assert.equal(files.length, 1);
  const path = join(records(ctx), files[0]), raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /private-|node |src\/|\.js|workspaceRoot|conversationId/i);
  assert.equal(stats({ ...ctx, now: ctx.now + 90 * 86400_000 }).samples, 0);
  assert.equal(readFileSync(path, 'utf8'), raw);
});

test('受阻不算验收；仅真实修订的两片均验收才归入原写点规模的成功拆分，任一失效撤回', t => {
  const ctx = fixture(t), child = slice('child'), parent = slice('parent', { dependsOn: ['child'], status: 'blocked' });
  const bp = plan(ctx, 'split', [parent]);
  bp.phases[0].stages.build.waves.unshift({ id: 'split-child', slices: [child] });
  const merged = () => stats(ctx, { writeScopes: ['a.js', 'b.js'] });
  const parentStats = () => stats(ctx, { dependsOn: ['other'] });
  observe(bp, ctx);
  assert.equal(parentStats().blocked, 1);
  assert.equal(parentStats().samples, 0);
  parent.status = 'in_progress';
  observe(bp, ctx);
  accept(ctx, bp, child);
  accept(ctx, bp, parent);
  observe(bp, ctx);
  assert.equal(merged().successfulSplits, 0);
  bp.runtime.revisions = [{ signature: hash('approval'), targets: ['parent', 'child'], at: ctx.now - 5000 }];
  observe(bp, ctx);
  assert.equal(merged().successfulSplits, 1);
  assert.equal(parentStats().blocked, 1);
  bp.runtime.sliceEvidence.child.invalidated = true;
  observe(bp, ctx);
  assert.equal(merged().successfulSplits, 0);
});

test('登记即隔离，旧库缺镜像先停采；离线恢复后验收工程仍不留学习证据', t => {
  const ctx = fixture(t);
  assert.equal(registerVerificationWorkspace(ctx.workspaceRoot, ctx).ok, true);
  sample(ctx, 1);
  assert.equal(existsSync(records(ctx)), false);
  assert.equal(stats(ctx), undefined);
  const old = fixture(t);
  withEvolutionWriteTransaction(db => db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)')
    .run('verification_workspace:' + workspaceHash(old.workspaceRoot), '1'), old);
  sample(old, 2);
  assert.equal(existsSync(records(old)), false);
  collect(old);
  sample(old, 3);
  assert.equal(existsSync(records(old)), false);
  assert.deepEqual(pending(old), []);
  const other = join(old.workspaceRoot, '..', 'ordinary');
  mkdirSync(other);
  sample({ ...old, workspaceRoot: other }, 1);
  assert.equal(stats({ ...old, workspaceRoot: other }).samples, 1);
});

test('离线仅把重复可核实的经验送入项目私有待审箱，重复不累加、失效撤回、驳回不重提', t => {
  const ctx = fixture(t);
  collect(ctx);
  for (let i = 0; i < 4; i++) sample(ctx, i, { repairs: 1 });
  collect(ctx);
  assert.deepEqual(pending(ctx), []);
  const last = sample(ctx, 4, { repairs: 2 });
  collect({ ...ctx, instantMemoryEnabled: false });
  assert.deepEqual(pending(ctx), []);
  collect(ctx);
  const [p] = pending(ctx);
  assert.equal(p?.targetKind, 'memory_private');
  assert.equal(p.workspaceHash, workspaceHash(ctx.workspaceRoot));
  assert.equal(p.evidence.repairs, 6);
  assert.equal(p.evidence.samples, 5);
  assert.doesNotMatch(JSON.stringify(p), /private-|\.mjs/);
  assert.deepEqual(listProjectMemories(ctx), []);
  collect(ctx);
  assert.deepEqual(pending(ctx), [p]);
  last.runtime.sliceEvidence['private-slice-4'].invalidated = true;
  observe(last, ctx);
  assert.equal(applyInboxProposalDecision({ ...ctx, proposalId: p.id, decision: 'approved' }).reason, 'insufficient_evidence');
  collect(ctx);
  assert.deepEqual(pending(ctx), []);
  sample(ctx, 5, { repairs: 2 });
  collect(ctx);
  decideInboxProposal(pending(ctx)[0].id, 'rejected', ctx);
  collect(ctx);
  assert.deepEqual(pending(ctx), []);
});

test('正常验收也能送审；限定原物理工作区，不能跨域批准，批准后才生成私有记忆', t => {
  const ctx = fixture(t);
  for (let i = 0; i < 5; i++) sample(ctx, i);
  collect(ctx);
  const [p] = pending(ctx);
  const approve = patch => applyInboxProposalDecision({ ...ctx, proposalId: p.id, decision: 'approved', ...patch });
  assert.equal(approve({ workspaceRoot: ctx.appDataDir }).reason, 'scope_mismatch');
  assert.equal(approve({ targetKind: 'memory_global' }).reason, 'scope_mismatch');
  assert.equal(approve({ now: ctx.now + 90 * 86400_000 }).reason, 'insufficient_evidence');
  const result = approve({});
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(listProjectMemories({ dataDir: ctx.dataDir, workspaceHash: p.workspaceHash })[0]?.scope, 'project_private');
  collect(ctx);
  assert.deepEqual(pending(ctx), []);
});

test('有效设置、私有覆盖与自动演进开关均能暂停学习，不能绕过关闭状态提交旧提案', t => {
  const ctx = fixture(t), settings = cloneDefaults();
  settings.modules.quotaGuard.evolution.frictionCollectionEnabled = false;
  sample({ ...ctx, settings }, 0);
  assert.equal(existsSync(records(ctx)), false);
  savePrivatePolicyOverlay(ctx.workspaceRoot, { overrides: { 'evolution.enabled': false } }, ctx);
  sample(ctx, 1);
  assert.equal(existsSync(records(ctx)), false);
  savePrivatePolicyOverlay(ctx.workspaceRoot, { overrides: { 'evolution.enabled': true } }, ctx);
  for (let i = 0; i < 5; i++) sample(ctx, i);
  collect(ctx);
  const [p] = pending(ctx);
  saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } }, ctx);
  assert.equal(stats(ctx), undefined);
  assert.equal(applyInboxProposalDecision({ ...ctx, proposalId: p.id, decision: 'approved' }).reason, 'insufficient_evidence');
  collect(ctx);
  assert.deepEqual(pending(ctx), []);
});
