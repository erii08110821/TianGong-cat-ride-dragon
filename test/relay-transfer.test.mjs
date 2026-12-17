import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { bindBlueprintConversation, computeBlueprintHash, getBlueprintBinding, sanitizeBlueprint } from '../src/core/blueprint.mjs';
import {
  executeRelayHandoff, getRelayBinding, initRelayState, markRelayStageCompleted, readRelayState, reconcileRelayOwnership, stopRelayChain
} from '../src/core/relay.mjs';
import { getStatePath } from '../src/core/state.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { runRelayCli } from '../src/cli/relay-cli.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-engineering-handoff-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const workspaceRoot = join(root, 'work');
  const ctx = { dataDir: join(root, 'plugin'), appDataDir: join(root, 'host'), now: Date.now() };
  for (const dir of [workspaceRoot, ctx.dataDir, ctx.appDataDir]) mkdirSync(dir);
  execFileSync('git', ['-C', workspaceRoot, 'init', '--quiet', '--initial-branch=fixture']);
  const source = 'relay-source', target = 'relay-target';
  const { statePath } = initRelayState({ ...ctx, workspaceRoot, conversationId: source, stages: ['P3:集成', 'P4:部署'] });
  const blueprintPath = join(workspaceRoot, '.tiangong', 'swarm-blueprint.json');
  const bp = sanitizeBlueprint({
    version: 3, acceptanceVersion: 1, id: 'fixture-blueprint', createdAt: ctx.now - 1000,
    workspaceRoot, kind: 'engineering', status: 'executing', orchestration: 'hybrid',
    relay: { linked: true }, activeConversationId: source,
    phases: [{ id: 'P3', status: 'in_progress', stages: {
      build: { waves: [{ id: 'W1', slices: [
        { id: 'F03', status: 'in_review', owner: 'writer', writeScopes: ['feature.js'], verifyCmd: 'npm test' },
        { id: 'route', status: 'blocked', owner: 'router', blockedReason: '接口接线待修' }
      ] }] },
      review: { requireCleanFinalAudit: true }, verify: { scenarios: ['还原演练'] }, land: { regressionCmd: 'npm test' }
    } }, { id: 'P4', status: 'pending' }],
    runtime: { generation: 1, coordinatorWriteLocked: true, sliceEvidence: {
      F03: { outputDigest: 'a'.repeat(64), reviewStatus: 'in_review', generation: 1 },
      route: { outputDigest: 'b'.repeat(64), invalidated: true, invalidationReason: '接口接线待修' }
    } }
  });
  bp.approvalHash = computeBlueprintHash(bp);
  const save = value => writeFileSync(blueprintPath, JSON.stringify(value));
  save(bp);
  bindBlueprintConversation(source, workspaceRoot, ctx);
  writeFileSync(join(workspaceRoot, 'feature.js'), 'export const feature = 1;');
  const state = () => readRelayState(statePath);
  const plan = () => JSON.parse(readFileSync(blueprintPath, 'utf8'));
  db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT)');
  const host = (id, title, parent = '') => db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)')
    .run(id, title, 'fixture', pathToFileURL(workspaceRoot).href, parent);
  const role = (conversationId, acknowledge = false, payload = {}) => reconcileRelayOwnership({
    conversationId, workspacePaths: [workspaceRoot], projectId: 'fixture', ...payload
  }, { ...ctx, now: ctx.now + 10 }, { acknowledge });
  const creates = [];
  const handoff = (onCreate, options = {}) => executeRelayHandoff({
    workspaceRoot, ...ctx, allowDirty:true, conversationId: source, projectId: 'fixture', lsAddress: 'localhost:1234', csrfToken: 'fixture',
    fetchImpl: async (url, init) => {
      assert.ok(url.endsWith('/CreateConversation'));
      const body = JSON.parse(init.body);
      creates.push(body);
      const id = onCreate ? onCreate(body) : target;
      return { ok: true, text: async () => JSON.stringify({ id, projectId: 'fixture', state: { runState: 'RUN_STATE_RUNNING' } }) };
    }, ...options
  });
  return { workspaceRoot, ctx, source, target, bp, statePath, blueprintPath, state, plan, save, host, role, creates, handoff };
}

test('工程保留未提交工作时须明确允许，拒绝后不产生票据', async t => {
  const f = fixture(t);
  const result = await f.handoff(null, {allowDirty:false});
  assert.equal(result.code,'DIRTY_WORKTREE');
  assert.equal(f.creates.length,0);
  assert.equal(f.state().pendingHandoff,undefined);
});

test('终审跨棒：创建回执丢失只认领原会话，未决责任随票移交且不抬升验收', async t => {
  const f = fixture(t);
  const result = await f.handoff(body => {
    f.host(f.target, body.title);
    throw new Error('模拟创建已生效、返回超时');
  });
  assert.equal(result.code, 'HANDOFF_PENDING', result.message);
  assert.equal(f.creates.length, 1);
  const prompt = f.creates[0].prompt[0].text;
  for (const text of ['F03', '跨片终审', '接口接线待修', '还原演练', '只读', 'reconcile']) assert.ok(prompt.includes(text), text);
  assert.equal(f.role(f.source, true).role, 'pending');
  assert.equal(f.role(f.target).role, 'pending');
  assert.equal(f.plan().activeConversationId, f.source);
  assert.equal((await f.handoff()).code, 'HANDOFF_PENDING');
  dispatchHookEvent('PreInvocation', { conversationId: f.target, workspacePaths: [f.workspaceRoot],
    lastUserInput: prompt, projectId: 'fixture' }, { ...f.ctx, now: f.ctx.now + 10 });
  assert.equal(f.role(f.target).role, 'active');
  assert.equal(f.role(f.target, true).role, 'active');
  assert.equal(f.state().hopCount, 1);
  assert.equal(f.state().pendingHandoff, undefined);
  assert.equal(f.plan().runtime.generation, 2);
  assert.equal(f.plan().runtime.coordinatorWriteLocked, true);
  assert.deepEqual(f.plan().runtime.previousRoots, [f.source]);
  assert.deepEqual(f.plan().phases, f.bp.phases);
  assert.deepEqual(f.plan().runtime.sliceEvidence, f.bp.runtime.sliceEvidence);
  assert.equal(f.role(f.source).role, 'retired');
  assert.equal(f.role(f.source).handoffAt, f.ctx.now + 10);
  assert.equal(f.role(f.source).successorId, f.target);
  assert.equal((await f.handoff()).alreadySpawned, true);
  assert.equal(f.creates.length, 1);
});

test('运行态不能确认，只有匹配的根可接管；只读检查无副作用，旧根和无进展后继均不能再次创建', async t => {
  const f = fixture(t);
  const res = await f.handoff();
  assert.equal(res.code, 'HANDOFF_PENDING');
  assert.equal(res.conversationId, f.target);
  assert.equal(res.runState, 'RUN_STATE_RUNNING');
  assert.equal(f.plan().activeConversationId, f.source);
  const before = f.state();
  assert.equal(f.role(f.target).role, 'pending');
  assert.equal(f.role(f.source, true).role, 'pending');
  assert.equal(f.role('other', true).role, 'unbound');
  assert.equal(f.role(f.target, true, { parentConversationId: f.source }).role, 'unbound');
  assert.equal(f.role(f.target, true, { projectId: 'other' }).role, 'pending');
  assert.equal(f.role(f.target, true, { workspacePaths: [f.ctx.appDataDir] }).role, 'unbound');
  assert.deepEqual(f.state(), before);
  assert.equal(getBlueprintBinding(f.target, f.ctx), null);
  assert.equal(f.role(f.target, true).role, 'active');
  assert.equal(getBlueprintBinding(f.target, f.ctx).generation, 2);
  assert.equal(getRelayBinding(f.target, f.ctx).statePath, f.statePath);
  assert.equal((await f.handoff(null, { forceSpawn: true })).alreadySpawned, true);
  const retired = { ...f.ctx, workspaceRoot: f.workspaceRoot, conversationId: f.source };
  assert.throws(() => stopRelayChain(retired), /当前执棒/);
  assert.throws(() => initRelayState({ ...retired, stages: ['P3'] }), /抢占/);
  assert.equal((await f.handoff(null, { conversationId: f.target, forceSpawn: true })).code, 'BLUEPRINT_IN_PROGRESS');
  assert.throws(() => markRelayStageCompleted({ ...f.ctx, workspaceRoot: f.workspaceRoot, conversationId: f.target }), /蓝图/);
  assert.equal(f.creates.length, 1);
  const second = f.plan();
  second.runtime.sliceEvidence.F03.outputDigest = 'c'.repeat(64);
  f.save(second);
  assert.equal((await f.handoff(() => 'third', { conversationId: f.target })).code, 'HANDOFF_PENDING');
  assert.equal(f.role('third', true).role, 'active');
  assert.equal(f.role(f.source).role, 'retired');
  assert.equal(f.role(f.source).successorId, f.target);
  assert.equal(f.role(f.source).activeConversationId, 'third');
  assert.equal(f.role(f.target).role, 'retired');
});

test('后继 Hook 早于 Create 返回：不凭工作区抢权，待宿主返回同一身份才消费早到回执', async t => {
  const f = fixture(t);
  let before;
  const result = await f.handoff(body => {
    const lastUserInput = body.prompt[0].text;
    before = [f.role('unrelated', true).role, f.role(f.target, true, { lastUserInput }).role, f.plan().activeConversationId];
    return f.target;
  });
  assert.deepEqual(before, ['unbound', 'pending', f.source]);
  assert.equal(result.ok, true, result.message);
  assert.equal(f.plan().activeConversationId, f.target);
  assert.equal(f.state().hopCount, 1);
});

test('蓝图已切换但未写登记：恢复只补原目标，丢失两份绑定后可幂等重建', async t => {
  const f = fixture(t);
  await f.handoff();
  const prepared = f.state();
  assert.equal(f.role(f.target, true).role, 'active');
  const committed = f.plan();
  writeFileSync(f.statePath, JSON.stringify(prepared));
  const removeBindings = () => rmSync(getStatePath(f.ctx.dataDir, `${f.target}::relayBinding`));
  removeBindings();
  assert.equal(f.role(f.source).role, 'pending');
  assert.equal(f.role(f.target).role, 'pending');
  assert.equal(f.role(f.source, true).role, 'retired');
  assert.equal(f.state().hopCount, 1);
  assert.deepEqual(f.plan(), committed);
  assert.equal(getBlueprintBinding(f.target, f.ctx).generation, 2);
  removeBindings();
  assert.equal(f.role(f.target, true).role, 'active');
  assert.equal(getRelayBinding(f.target, f.ctx).statePath, f.statePath);
  assert.equal(getBlueprintBinding(f.target, f.ctx).engineeringId, f.bp.id);
  assert.deepEqual(f.plan(), committed);
});

test('暂停及分支、批准、候选、票据漂移均不得接管，恢复后使用同一票据', async t => {
  const f = fixture(t);
  await f.handoff();
  const prepared = f.state();
  f.save({ ...f.bp, paused: true });
  assert.equal(f.role(f.target, true).role, 'pending');
  f.save({ ...f.bp, goal: '另一个目标' });
  assert.equal(f.role(f.target, true).role, 'pending');
  f.save(f.bp);
  execFileSync('git', ['-C', f.workspaceRoot, 'symbolic-ref', 'HEAD', 'refs/heads/other']);
  assert.equal(f.role(f.target, true).role, 'pending');
  execFileSync('git', ['-C', f.workspaceRoot, 'symbolic-ref', 'HEAD', 'refs/heads/fixture']);
  const file = join(f.workspaceRoot, 'feature.js');
  writeFileSync(file, 'export const feature = 2;');
  assert.equal(f.role(f.target, true).role, 'pending');
  writeFileSync(file, 'export const feature = 1;');
  const forged = structuredClone(prepared);
  forged.pendingHandoff.toConversationId = 'forged';
  writeFileSync(f.statePath, JSON.stringify(forged));
  assert.equal(f.role('forged', true).role, 'pending');
  assert.equal(f.plan().activeConversationId, f.source);
  writeFileSync(f.statePath, JSON.stringify(prepared));
  assert.equal(f.role(f.target, true).role, 'active');
  assert.equal(f.creates.length, 1);
});

test('旧工程缺模式、手填通过、在途委托、资源、暂停、低额均不得请求宿主创建', async t => {
  const f = fixture(t);
  const rejected = async bp => {
    f.save(bp);
    const result = await f.handoff();
    assert.equal(result.code, 'BLUEPRINT_IN_PROGRESS', result.message);
    return result;
  };
  assert.match((await rejected({ ...f.bp, version: 2, acceptanceVersion: undefined, orchestration: undefined })).message, /迁移/);
  await rejected({ ...f.bp, paused: true });
  for (const mode of ['implement', 'review', 'repair', 'verify']) {
    await rejected({ ...f.bp, runtime: { ...f.bp.runtime, attempts: [{ mode, status: 'unconfirmed_timeout' }] } });
  }
  await rejected({ ...f.bp, runtime: { ...f.bp.runtime, activeResources: { db: { holderId: 'F03' } } } });
  const fake = structuredClone(f.bp);
  fake.runtime.sliceEvidence = {};
  fake.phases[0].stages.build.waves[0].slices[0].status = 'accepted';
  await rejected(fake);
  f.save(f.bp);
  const now = f.ctx.now;
  writeFileSync(join(f.ctx.dataDir, 'quota-samples.json'), JSON.stringify([{
    id: 'test::gemini-5h', active: true, lastAt: now - 60000, resetTimeMs: now + 3600000,
    checkpoints: [{ atMs: now - 60000, fraction: 0.01 }]
  }]));
  assert.equal((await f.handoff(null, { forceQuota: true })).code, 'LOW_QUOTA');
  assert.equal(f.creates.length, 0);
});

test('宿主离线或多个同票候选：不采信自报，不进行第二次创建', async t => {
  const f = fixture(t);
  const result = await f.handoff(() => { throw new Error('宿主离线'); });
  assert.equal(result.code, 'HANDOFF_PENDING');
  assert.notEqual(f.role(f.target, true).role, 'active');
  for (const id of [f.target, 'another']) f.host(id, f.creates[0].title);
  assert.notEqual(f.role(f.target, true).role, 'active');
  assert.equal((await f.handoff()).code, 'HANDOFF_PENDING');
  assert.equal(f.creates.length, 1);
  assert.equal(f.plan().activeConversationId, f.source);
});

test('人工 CLI 对账必须来自原后继宿主，显式会话参数不能代领', async t => {
  const f = fixture(t);
  await f.handoff();
  const args = ['reconcile', '--workspace', f.workspaceRoot, '--data-dir', f.ctx.dataDir,
    '--app-data-dir', f.ctx.appDataDir, '--conversation', f.target];
  const output = [];
  const mock = t.mock.method(process.stdout, 'write', line => { output.push(JSON.parse(line)); return true; });
  try {
    process.env.ANTIGRAVITY_CONVERSATION_ID = f.source;
    assert.equal(await runRelayCli(args), 4);
    assert.equal(f.plan().activeConversationId, f.source);
    process.env.ANTIGRAVITY_CONVERSATION_ID = f.target;
    assert.equal(await runRelayCli(args), 0);
    assert.equal(output.at(-1).role, 'active');
  } finally {
    mock.mock.restore();
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  }
  assert.equal(f.plan().activeConversationId, f.target);
  assert.equal(f.creates.length, 1);
});

test('调研沿用普通接力，不确认工程、不改同仓调研归属', async t => {
  const f = fixture(t);
  const id = 'ordinary';
  const research = { kind: 'research', activeConversationId: 'research', workspaceRoot: f.workspaceRoot };
  f.save(research);
  initRelayState({ ...f.ctx, workspaceRoot: f.workspaceRoot, conversationId: id, stages: ['P1:调研'] });
  assert.equal((await f.handoff(null, { conversationId: id })).ok, true);
  assert.deepEqual(f.plan(), research);
  assert.equal(f.role(id, true).role, 'unbound');
  assert.equal(f.role(f.target, true).role, 'unbound');
});
