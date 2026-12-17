import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { confirmBlueprintAttempt, findBlueprintSlice, getBlueprintSchedule, initBlueprint, readBlueprint, setBlueprintPaused } from '../src/core/blueprint.mjs';
import { observeEngineeringRecovery, readEngineeringRecovery } from '../src/core/engineering-recovery.mjs';
import { getStatePath } from '../src/core/state.mjs';

const digest = text => createHash('sha256').update(JSON.stringify(text)).digest('hex');
const t0 = 1_800_000_000_000;
const at = delta => new Date(t0 + delta).toISOString();
const model = 'gemini-4-neon-xhigh';
function fixture(t, reserve = true) {
  const base = mkdtempSync(join(tmpdir(), 'tg-recovery-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ctx = { dataDir: join(base, 'data'), workspaceRoot: join(base, 'work'), appDataDir: join(base, 'ag'), conversationId: 'root', now: t0 };
  for (const dir of [ctx.dataDir, ctx.workspaceRoot, ctx.appDataDir]) mkdirSync(dir, { recursive: true });
  createBlueprintProof(ctx);
  const slices = ['A','B','C'].map(id => ({ id, title: id, tier: 'L1', owner: 'worker-' + id.toLowerCase(),
    writeScopes: [`src/${id}.js`], verifyCmd: 'npm test', resources: id === 'A' ? ['qa'] : [], dependsOn: id === 'C' ? ['A'] : [] }));
  const init = initBlueprint({ version: 3, goal: '恢复在途工作', kind: 'engineering', orchestration: 'hybrid', envCheck: { checked: true },
    phases: [{ id: 'P1', title: '工程', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W1', slices }] },
      review: { invariants: ['接口可读'] }, verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: 'npm test' } } }] }, ctx);
  assert.ok(init.ok, JSON.stringify(init.validation));
  const call = { id: 'request-A', name: 'swarm', args: { action: 'add', name: 'worker-a', model, brief: '实施 A' } };
  if (reserve) {
    const hook = dispatchHookEvent('PreToolUse', { conversationId: 'root', workspacePaths: [ctx.workspaceRoot], lastUserInput: '继续实施', toolCall: call }, { ...ctx, now: t0 + 10 });
    assert.equal(hook.decision, 'allow', hook.reason);
  }
  ctx.now += 1000;
  const current = () => readBlueprint(init.blueprintPath);
  const observe = (bp = current(), extra = {}) => observeEngineeringRecovery(bp, getBlueprintSchedule(bp), { ...ctx, ...extra });
  const read = (bp = current()) => readEngineeringRecovery(bp, getBlueprintSchedule(bp), ctx);
  function member(id = 'child-a', killed = false, project = 'fixture', parent = 'root') {
    const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id)
        VALUES (?, 'worker-a', ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?, ?)`).run(id, parent, Number(killed), at(30), project);
    } finally { db.close(); }
  }
  function log(id, ...entries) {
    const dir = join(ctx.appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'transcript.jsonl');
    appendFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
  }
  const receipt = (change = {}, request = call) => log('root',
    { type: 'PLANNER_RESPONSE', created_at: at(5), tool_calls: [request] },
    { type: 'GENERIC', status: 'DONE', created_at: at(21), tool_call_id: request.id,
      content: JSON.stringify({ status: 'added', name: 'worker-a', conversation_id: 'child-a' }), ...change });
  return { ctx, read, current, observe, member, log, receipt, call, file: init.blueprintPath };
}

function command(index, command = 'secret-command', content = 'Command exited with code 1.') {
  const id = 'call-' + index;
  return [{ type: 'PLANNER_RESPONSE', created_at: at(50 + index * 2), tool_calls: [{ id, name: 'run_command', args: { CommandLine: command } }] },
    { type: 'GENERIC', created_at: at(51 + index * 2), status: 'DONE', tool_call_id: id, content }];
}

test('精确派工回执与宿主成员一致时只补确认，不改变切片、验收、资源及写锁；查看无副作用', t => {
  const { ctx, current, observe, read, member, receipt, file } = fixture(t);
  member(); receipt();
  const before = current(), raw = readFileSync(file, 'utf8');
  const state = getStatePath(ctx.dataDir, 'root');
  const snapshot = readFileSync(state, 'utf8');
  assert.equal(read().changed, false);
  assert.equal(readFileSync(file, 'utf8'), raw);
  assert.equal(readFileSync(state, 'utf8'), snapshot);
  assert.equal(observe().changed, true);
  const after = current();
  assert.equal(after.runtime.attempts[0].status, 'confirmed');
  assert.equal(after.runtime.attempts[0].memberIdentity, digest('child-a'));
  assert.deepEqual(after.runtime.sliceEvidence.A.authors, [digest('child-a')]);
  assert.deepEqual(after.runtime.activeResources, before.runtime.activeResources);
  assert.deepEqual(after.phases, before.phases);
  assert.ok(after.runtime.coordinatorWriteLocked);
  assert.equal(observe().changed, false);
});

test('同名不能充当身份，错根、错项目、错员、错号、截断、缺回执、不完整批次不自动确认', t => {
  const { current, observe, member, receipt, call } = fixture(t);
  member('child-a', false, 'other');
  const file = receipt();
  assert.equal(observe().changed, false);
  member('child-a', false, 'fixture', 'other');
  assert.equal(observe().changed, false);
  member();
  for (const patch of [{ tool_call_id: 'other' }, { content: JSON.stringify({ status: 'added', name: 'worker-a', conversation_id: 'wrong' }) },
    { truncated_fields: ['content'] }, { status: 'STARTED' }, { created_at: at(6) }]) {
    writeFileSync(file, ''); receipt(patch);
    assert.equal(observe().changed, false);
  }
  writeFileSync(file, ''); receipt(); receipt();
  assert.equal(observe().changed, false);
  writeFileSync(file, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: at(5), tool_calls: [call, { ...call, id: 'other' }] }) + '\n' +
    JSON.stringify({ type: 'GENERIC', tool_call_id: call.id, status: 'DONE', created_at: at(21), structuredContent: { ok: true, name: 'worker-a', conversation_id: 'child-a' } }) + '\n');
  assert.equal(observe().changed, false);
  assert.equal(current().runtime.attempts[0].status, 'reserved');
});

test('直接子代理回执与当前待核实租约一致可确认；退役只给恢复策略，保留占用及待验状态', t => {
  const { ctx, current, observe, member, receipt, call } = fixture(t);
  member();
  receipt({ content: 'Created the following subagent:\n{\n  "conversationId": "child-a"\n}' },
    { id: call.id, name: 'invoke_subagent', args: { Role: 'worker-a', TypeName: 'general' } });
  assert.ok(confirmBlueprintAttempt({ ...ctx, sliceId: 'A', status: 'unconfirmed_timeout' }).ok);
  assert.equal(observe().changed, true);
  member('child-a', true);
  const before = current(), result = observe();
  assert.equal(result.items[0].kind, 'retired_before_merge');
  assert.deepEqual(result.deferredSliceIds, ['A']);
  assert.deepEqual(result.prioritySliceIds, ['B']);
  assert.deepEqual(current(), before);
});

test('静默、成员缺失、后台长任务及监控通知不作异常；重名冲突保留租约并去重，解除后可重新提示', t => {
  const { ctx, current, observe, member, log, receipt, read } = fixture(t);
  ctx.now += 24 * 3600_000;
  assert.deepEqual(observe().items, []);
  member();
  assert.deepEqual(observe().items, []);
  receipt();
  log('child-a', ...command(1, 'npm test', 'Command running in background'),
    { type: 'SYSTEM_NOTIFICATION', content: '[monitor] stalled', created_at: at(70) });
  assert.deepEqual(observe().items, []);
  member('other');
  const result = observe();
  assert.equal(result.items[0].kind, 'duplicate');
  assert.ok(result.lines.length);
  assert.equal(observe().lines.length, 0);
  assert.deepEqual(read().items, result.items);
  member('other', true);
  assert.deepEqual(observe().items, []);
  member('other');
  assert.ok(observe().lines.length);
  assert.ok(current().runtime.activeResources.qa);
});

test('成员重复失败须三轮相同参数和真实终态；成功、变参、断点、取消、半行均中断，结果不含命令正文', t => {
  const { ctx, observe, member, log, receipt } = fixture(t);
  member(); receipt();
  assert.ok(observe().changed);
  const file = log('child-a', ...command(1), ...command(2));
  assert.deepEqual(observe().items, []);
  for (const between of [command(3, 'other'), command(3, undefined, 'Command exited with code 0.'), command(3, undefined, 'Operation cancelled'), [{ type: 'TRANSCRIPT_GAP' }]]) {
    writeFileSync(file, ''); log('child-a', ...command(1), ...command(2), ...between, ...command(4));
    assert.deepEqual(observe().items, []);
  }
  log('child-a', ...command(5), ...command(6));
  const result = observe();
  assert.equal(result.items[0].kind, 'retry_loop');
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(getStatePath(ctx.dataDir, 'root'), 'utf8'), /secret-command/);
  appendFileSync(file, '{');
  assert.deepEqual(observe().items, []);
  writeFileSync(file, ''); log('child-a', { type: 'ERROR_MESSAGE', content: 'hidden', created_at: at(100) });
  assert.equal(observe().items[0].kind, 'member_error');
  log('child-a', ...command(30, 'recheck', 'Command exited with code 0.'));
  assert.deepEqual(observe().items, []);
});

test('派工明确失败也不回收预占，不跳过上游失效的核实请求；重复单次失败不判循环', t => {
  const { current, observe, receipt, member, log } = fixture(t);
  const bp = current();
  const file = receipt({ status: 'FAILED', content: 'error' });
  assert.equal(observe().items[0].kind, 'dispatch_failed');
  assert.deepEqual(current(), bp);
  member(); writeFileSync(file, ''); receipt();
  bp.runtime.attempts[0].needsReconciliation = true;
  assert.equal(observe(bp).items[0].kind, 'invalidated');
  assert.equal(current().runtime.attempts[0].status, 'reserved');
  log('child-a', ...command(1), ...command(1), ...command(1));
  assert.equal(observe().items.length, 0);
});

test('主控派工原样失败绕过该就绪项；换法后恢复，不引入依赖未满足的切片', t => {
  const { observe, receipt, call, log } = fixture(t, false);
  for (let i = 0; i < 3; i++) receipt({ status: 'FAILED', content: 'error' }, { ...call, id: 'req-' + i });
  const result = observe();
  assert.deepEqual(result.deferredSliceIds, ['A']);
  assert.deepEqual(result.prioritySliceIds, ['B']);
  log('root', ...command(7, 'diagnose', 'Command exited with code 0.'));
  assert.deepEqual(observe().deferredSliceIds, []);
});

test('明确登记的外部障碍连续出现才算长期阻塞；换原因重计，普通依赖不计', t => {
  const { ctx, current, read, observe } = fixture(t, false);
  const bp = current(), { slice } = findBlueprintSlice(bp, 'A');
  Object.assign(slice, { status: 'blocked', blockedReason: 'secret-blocker' });
  assert.deepEqual(observe(bp).items, []);
  ctx.now += 15 * 60_000;
  const result = read(bp);
  assert.deepEqual(result.items.map(x => x.kind), ['long_block']);
  assert.deepEqual(result.prioritySliceIds, ['B']);
  assert.ok(observe(bp).lines.length);
  assert.deepEqual(observe(bp).lines, []);
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(getStatePath(ctx.dataDir, 'root'), 'utf8'), /secret-blocker/);
  slice.blockedReason = '新障碍';
  assert.deepEqual(observe(bp).items, []);
});

test('暂停、交接、退役、软硬额度与安全守卫优先；锁外旧快照不能穿透暂停或覆盖已有身份', t => {
  const { ctx, current, observe, member, receipt } = fixture(t);
  member(); receipt();
  const bp = current();
  for (const extra of [{ conversationId: 'wrong' }, { parentConversationId: 'parent' }, { dataDir: undefined }, { inQuotaWindDown: true },
    { quotaBlocked: true }, { safetyBlocked: true }, { pendingHandoff: true }, { retired: true }, { dryRun: true }]) {
    assert.equal(observe(bp, extra).changed, false);
  }
  assert.deepEqual(current(), bp);
  assert.ok(setBlueprintPaused({ ...ctx, paused: true }).ok);
  assert.equal(observe(bp).changed, false);
  assert.ok(setBlueprintPaused({ ...ctx, paused: false }).ok);
  assert.ok(confirmBlueprintAttempt({ ...ctx, sliceId: 'A', memberIdentity: 'other' }).ok);
  assert.equal(observe(bp).changed, false);
  assert.equal(current().runtime.attempts[0].memberIdentity, digest('other'));
  assert.equal(observe().items[0].kind, 'identity_conflict');
  assert.deepEqual(observeEngineeringRecovery(null, null, ctx).items, []);
});
