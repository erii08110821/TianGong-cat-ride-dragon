import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import {
  advanceBlueprintStage, approveBlueprint, clearBlueprintBinding, closeBlueprint, initBlueprint, readBlueprint, updateBlueprint
} from '../src/core/blueprint.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { buildSwarmPlaybookAnchor, evaluateBlueprintPreToolSpawnGate } from '../src/modules/quota-guard/blueprint-guard.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

const L1 = 'gemini-4-neon-xhigh';
const L2 = 'gemini-4-hydrogen-xhigh';
const swarm = (name, extra = {}) => ({ name: 'swarm', args: { action: 'add', name, model: L2, brief: '实施', ...extra } });
const sub = (Role, extra = {}) => ({ name: 'invoke_subagent', args: { TypeName: 'self', Role, Model: 'pro', Prompt: '实施', ...extra } });
const slice = (id, owner, extra = {}) => ({ id, owner, writeScopes: [`src/${id}.js`], verifyCmd: 'node --test', ...extra });
function plan(extra = {}) {
  return {
    kind: 'engineering', goal: '隔离派工验收', orchestration: 'hybrid',
    phases: [{ id: 'P1', stages: {
      build: { waves: [
        { id: 'W1', slices: [slice('a', 'job-1'), slice('b', 'job-2'), slice('c', 'core', { tier: 'L1' })] },
        { id: 'W2', slices: [slice('d', 'next', { dependsOn: ['a'] })] }
      ] },
      review: { invariants: ['互斥'] }, verify: { entryPoints: ['cli'] }, land: { regressionCmd: 'node --test' }
    } }], ...extra
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'ws');
  const other = join(root, 'other');
  const dataDir = join(root, 'plugin');
  const appDataDir = join(root, 'app');
  for (const dir of [workspaceRoot, other, dataDir, join(appDataDir, 'conversations')]) mkdirSync(dir, { recursive: true });
  const conversationId = 'dispatch-root';
  const now = Date.now();
  const ctx = { now, dataDir, appDataDir, settings: loadSettings({ dataDir }), quotaSamplesPath: join(dataDir, 'quota-samples.json') };
  const opts = { ...ctx, conversationId, workspaceRoot };
  const payload = { conversationId, workspacePaths: [workspaceRoot], lastUserInput: '完成任务' };
  const call = (toolCall, extra) => dispatchHookEvent('PreToolUse', { ...payload, toolCall, ...extra }, ctx);
  const deny = (tool, reason, extra) => {
    const result = call(tool, extra);
    assert.equal(result.decision, 'deny', JSON.stringify(tool));
    assert.match(result.reason, reason);
  };
  const allow = (tool, extra) => {
    const result = call(tool, extra);
    assert.equal(result.decision, 'allow', result.reason);
    return result;
  };
  const init = (input = plan(), args) => {
    // 新图真实执行 freeze 时要从独立工作树读取基线。只在合成临时目录初始化空仓，不写索引。
    execFileSync('git', ['-C', workspaceRoot, 'init', '-q'], {
      windowsHide: true, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    });
    const result = initBlueprint(input, { ...opts, ...args });
    assert.equal(result.ok, true, JSON.stringify(result.validation));
    if (result.blueprint.orchestration && !result.needsConfirmation) {
      assert.ok(advanceBlueprintStage({ ...opts, stage: 'freeze' }).ok);
    }
    return result.blueprintPath;
  };
  return { opts, ctx, payload, other, deny, allow, init };
}

function setStatus(path, mutate) {
  updateBlueprint(path, bp => { mutate(bp); return { blueprint: bp }; });
}

for (const [label, tool] of [['self', sub('job-1')], ['自定义', sub('job-1', { TypeName: 'editor' })], ['蜂群', swarm('job-1')]]) {
  test(`W2 ${label}：无图、引用、人工放行、项目外与子会话`, t => {
    const { deny, allow, ctx } = fixture(t);
    deny(tool, /蓝图前置门禁/);
    for (const lastUserInput of ['只解释 `#skip-plan`', '“#skip-plan”', '> #skip-plan', '```\n#skip-plan\n```']) deny(tool, /蓝图/, { lastUserInput });
    allow(tool, { lastUserInput: '继续 #skip-plan' });
    allow(tool, { workspacePaths: [] });
    deny(tool, /主会话|子会话/, { rootConversationId: 'dispatch-parent' });
    ctx.settings.modules.quotaGuard.swarmWorkflow.requireBlueprintGate = false;
    allow(tool);
  });
  test(`W2 ${label}：待确认、未冻结、已暂停和结束均不派工`, t => {
    const { opts, deny, allow, init } = fixture(t);
    const input = plan();
    input.phases[0].stages.freeze = { sharedFiles: ['src/common.js'] };
    const path = init(input, { requireApproval: true });
    deny(tool, /待确认/);
    assert.ok(approveBlueprint(opts).ok);
    deny(tool, /共享基线冻结（freeze）/);
    assert.ok(advanceBlueprintStage({ ...opts, stage: 'freeze' }).ok);
    setStatus(path, bp => { bp.paused = true; });
    deny(tool, /暂停/);
    setStatus(path, bp => { bp.paused = false; });
    allow(tool);
    for (const status of ['completed', 'abandoned', 'draft']) {
      setStatus(path, bp => { bp.status = status; });
      deny(tool, /蓝图/);
    }
  });
  test(`W2 ${label}：残留绑定、其他会话、工作区漂移`, t => {
    const { opts, deny, other, init } = fixture(t);
    const path = init();
    deny(tool, /工作区/, { workspacePaths: [other] });
    setStatus(path, bp => { bp.activeConversationId = 'foreign-root'; });
    deny(tool, /其他会话|归属/);
    setStatus(path, bp => { bp.activeConversationId = opts.conversationId; bp.workspaceRoot = other; });
    deny(tool, /工作区/);
    setStatus(path, bp => { bp.workspaceRoot = opts.workspaceRoot; });
    clearBlueprintBinding(opts.conversationId, opts);
    deny(tool, /绑定/);
  });
}

test('W2 预研不建图；单个只读助手显式声明而非按角色名推断', t => {
  const { allow, deny, ctx, init } = fixture(t);
  const research = sub('调研', { TypeName: 'research', Model: 'inherit' });
  assert.equal(allow(research).overwrite.Model, 'flash');
  allow(sub('浏览器', { TypeName: 'browser' }));
  allow(sub('核对', { Prompt: '[readonly]\n核对现状' }));
  deny(sub('reviewer-1'), /蓝图/);
  ctx.settings.modules.quotaGuard.modelRouting.readOnlySubagentTypes.push('self');
  deny(sub('self'), /蓝图/);
  init(plan(), { requireApproval: true });
  allow(research);
  deny(sub('核对', { Prompt: '[readonly]\n核对现状' }), /待确认/);
});

test('W2 整批先查 owner、档位和依赖，拒绝无残留，已在途不可跨工具重派', t => {
  const { init, deny, allow } = fixture(t);
  const path = init();
  const before = readFileSync(path, 'utf8');
  const batch = tasks => swarm('job', { tasks });
  for (const call of [swarm('job', { n: 3 }), swarm('job', { n: 51 }), swarm('a'), swarm('next'),
    batch(['实现 a', { name: 'off-plan' }]), batch([{ name: 'job-1' }, { name: 'job-1' }]),
    batch([{ name: 'job-1' }, { name: 'core' }]), batch([{ name: 'job-1' }, { name: 'job-2', model: L1 }]),
    swarm('job', { n: 3, tasks: ['一', '二'] }), swarm('job-1', { model: 'pro' }),
    sub('core', { Model: 'pro' }), sub('core', { Model: 'inherit' }), sub('job-1', { Model: 'flash' }),
    sub('job-1', { tasks: ['一', '二'] }), swarm('job-1', { writeScopes: ['src/b.js'] })]) {
    deny(call, /蓝图|派工|切片/);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  allow(batch(['说明一，不是成员名', '说明二']));
  const states = readBlueprint(path).phases[0].stages.build.waves[0].slices.map(s => s.status);
  assert.deepEqual(states, ['in_progress', 'in_progress', 'pending']);
  deny(sub('job-1'), /在途|重派/);
  deny(swarm('job', { n: 2 }), /在途|重派/);
});

test('W2 n 批量、对象显式名字、跨波依赖和已完成切片', t => {
  const first = fixture(t);
  first.init();
  first.allow(swarm('job', { n: 2 }));
  for (const sliceId of ['a', 'b']) {
    assert.equal(advanceBlueprintStage({ ...first.opts, sliceId, status: 'pending' }).code, 'RECONCILE_REQUIRED');
  }
  first.deny(swarm('job', { n: 2 }), /在途|重派/);
  const { init, deny, allow, opts } = fixture(t);
  const path = init();
  allow(swarm('bundle', { tasks: [{ name: 'job-1' }, { name: 'job-2' }] }));
  const proof = createBlueprintProof(opts);
  for (const sliceId of ['b', 'c']) {
    assert.equal(advanceBlueprintStage({ ...opts, sliceId, status: 'completed' }).ok, false);
    proof.accept(sliceId);
  }
  deny(swarm('job-2'), /切片|完成/);
  const before = readFileSync(path, 'utf8');
  for (const status of ['skipped', 'completed', 'accepted']) {
    const tampered = JSON.parse(before);
    tampered.phases[0].stages.build.waves[0].slices[0].status = status;
    writeFileSync(path, JSON.stringify(tampered));
    deny(swarm('next'), /依赖|未就绪|未验收/);
  }
  writeFileSync(path, before);
  proof.accept('a');
  allow(swarm('next'));
});

test('依赖就绪直接释放：不等无关慢线，先行者未合流或写范围相交仍阻塞', t => {
  const { init, opts, deny, allow } = fixture(t);
  const input = plan({ version: 2 });
  const [first, second] = input.phases[0].stages.build.waves;
  for (const item of first.slices) item.dependsOn = [];
  const wait = slice('e', 'wait', { writeScopes: ['src/b.js'], dependsOn: ['a'] });
  second.slices.push(wait);
  const conflict = initBlueprint(input, { ...opts, saveDraftOnError: false });
  assert.equal(conflict.ok, false);
  assert.match(conflict.validation.errors.join(' '), /重叠写范围/);
  // 无序双写在审批前已被拒绝；读写冲突仍需按真实在途租约检查。
  wait.writeScopes = ['src/e.js'];
  wait.inputs = ['src/b.js'];
  init(input);
  allow(swarm('job', { n: 2 }));
  deny(swarm('next'), /依赖|切片/);
  createBlueprintProof(opts).accept('a');
  deny(swarm('wait'), /src\/b\.js/);
  allow(swarm('next'));
  deny(swarm('next'), /在途|重派/);
});

test('切片派工仅补本人的范围、上游与验收，不转发他人正文，审查协议不被污染', t => {
  const { init, allow } = fixture(t);
  const input = plan();
  input.phases[0].stages.freeze = { sharedFiles: ['src/public.js'] };
  init(input);
  const one = allow(swarm('job-1')).overwrite?.brief;
  assert.match(one, /src\/a\.js/);
  assert.match(one, /src\/public\.js/);
  assert.match(one, /node --test/);
  assert.doesNotMatch(one, /src\/b\.js/);
  const two = allow(sub('job-2')).overwrite?.Prompt;
  assert.match(two, /src\/b\.js/);
  assert.doesNotMatch(two, /src\/a\.js/);
  const reviewer = allow(swarm('reviewer-1', { model: L1, brief: '[readonly]\n独立审查' }));
  assert.doesNotMatch(reviewer.overwrite?.brief || '', /仅写/);
});

test('整批按任务对象独立附加上下文，不改模型、角色和非文本参数', t => {
  const { init, allow } = fixture(t);
  init();
  const response = allow(swarm('team', { tasks: [{ name: 'job-1', brief: '甲' }, { name: 'job-2', brief: '乙' }] }));
  const tasks = response.overwrite?.tasks;
  assert.equal(tasks?.length, 2);
  assert.match(tasks[0].brief, /^甲[\s\S]*src\/a\.js/);
  assert.doesNotMatch(tasks[0].brief, /src\/b\.js/);
  assert.deepEqual(tasks.map(t => t.name), ['job-1', 'job-2']);
});

test('W2 两批同时预检：先占一个切片，另一批整体回退；无模型被规则 7 退回不占用', t => {
  const { init, ctx, payload, deny } = fixture(t);
  const path = init();
  const before = readFileSync(path, 'utf8');
  deny(swarm('job', { model: '', tasks: [{ model: L2 }, { model: L2 }] }), /模型/);
  assert.equal(readFileSync(path, 'utf8'), before);
  const prepare = toolCall => {
    let reserve;
    const result = evaluateBlueprintPreToolSpawnGate({ ...payload, toolCall }, toolCall.args, ctx, {
      prepareReservation: fn => { reserve = fn; }
    });
    assert.equal(result, null);
    return reserve;
  };
  const first = prepare(swarm('job-2'));
  const second = prepare(swarm('job', { n: 2 }));
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(first(), null);
  assert.equal(second().decision, 'deny');
  assert.deepEqual(readBlueprint(path).phases[0].stages.build.waves[0].slices.map(s => s.status), ['pending', 'in_progress', 'pending']);
});

test('W2 审查无名字特权：只允许独立、明示只读、指定审查档位的单派', t => {
  const { init, deny, allow } = fixture(t);
  const path = init();
  const before = readFileSync(path, 'utf8');
  const review = { model: L1, brief: '[readonly]\n独立复核' };
  deny(swarm('reviewer-1', { model: L1 }), /只读|切片/);
  deny(swarm('reviewer-1', { ...review, model: L2 }), /档位|模型/);
  deny(swarm('final-1', { ...review, n: 2 }), /单派|切片/);
  deny(swarm('reviewer-1', { ...review, writeScopes: ['src/a.js'] }), /只读|范围/);
  allow(swarm('reviewer-1', review));
  allow(swarm('final-1', review));
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('W2 空冻结项可按依赖派工；看门狗仅单派、明示只读且按配置锁档', t => {
  const { opts, ctx, init, deny, allow } = fixture(t);
  const path = init(plan(), { requireApproval: true });
  assert.ok(approveBlueprint(opts).ok);
  allow(swarm('job-1'));
  deny(swarm('wave0-contracts'), /owner/);
  allow(sub('job-2'));
  const observer = { model: L1, brief: '[readonly]\n只观察运行状态' };
  allow(swarm('monitor', observer));
  assert.equal(readBlueprint(path).phases[0].stages.freeze.status, 'pending');
  assert.ok(advanceBlueprintStage({ ...opts, stage: 'freeze' }).ok);
  const before = readFileSync(path, 'utf8');
  deny(swarm('monitor'), /只读/);
  deny(swarm('narrator', { ...observer, n: 2 }), /单派/);
  for (const name of ['monitor', 'narrator']) {
    assert.equal(allow(swarm(name, observer)).overwrite.model, ctx.settings.modules.quotaGuard.modelRouting.roles.monitor);
  }
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('W2 直接委派校验继承的父模型和当前工程配置，不修改其他工作区', t => {
  const { init, opts, other, ctx, deny, allow } = fixture(t);
  init(plan({ orchestration: 'subagent' }));
  const db = new DatabaseSync(join(opts.appDataDir, 'conversations', `${opts.conversationId}.db`));
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES(1, ?)').run(buildGenMetadataBlob({ modelName: L1, stepIndex: 1 }));
    db.prepare('INSERT INTO steps VALUES(1, ?)').run(buildStepMetadataBlob(opts.now));
  } finally { db.close(); }
  deny(swarm('job-1'), /subagent/);
  allow(sub('core', { Model: 'inherit' }), { workspacePaths: [other, opts.workspaceRoot] });
  ctx.settings.modules.quotaGuard.modelRouting.roles.l2Worker = 'gemini-4-hydrogen-high';
  deny(sub('job-1'), /档位|模型/);
  allow(sub('job-1', { Model: 'flash' }));
});

test('W2 在途成员、低额度和未通过审批的结构修改均不得预占', t => {
  const { init, opts, ctx, allow, deny } = fixture(t);
  const path = init(plan({ orchestration: 'swarm' }));
  const before = readFileSync(path, 'utf8');
  deny(sub('job-1'), /swarm/);
  const db = new DatabaseSync(join(opts.appDataDir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, agent_name text, parent_conversation_id text, killed numeric, status text)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, 0, ?)').run('member', 'job-1', opts.conversationId, 'CASCADE_RUN_STATUS_IDLE');
  } finally { db.close(); }
  deny(swarm('job-1'), /重派|在途/);
  writeFileSync(ctx.quotaSamplesPath, JSON.stringify([{
    id: 'fixture::gemini-5h', active: true, lastAt: opts.now, resetTimeMs: opts.now + 3600_000,
    checkpoints: [{ atMs: opts.now, fraction: 0.01 }]
  }]));
  deny(swarm('job-2'), /低配额/, { lastUserInput: '#skip-plan' });
  deny(sub('job-2'), /低配额/);
  assert.equal(readFileSync(path, 'utf8'), before);
  allow(swarm('job-2'), { lastUserInput: '#continue' });
  setStatus(path, bp => { bp.phases[0].stages.build.waves[0].slices[2].owner = 'another'; });
  deny(swarm('another', { model: L1 }), /审批|指纹/, { lastUserInput: '#continue' });
});

test('绑定工程的 #skip-plan 不能绕过派工、主规划写锁或验收，也不能靠改类型、删模式、手填完成降格', t => {
  const { init, opts, deny, allow } = fixture(t);
  const path = init();
  const original = readFileSync(path, 'utf8');
  const skip = { lastUserInput: '继续 #skip-plan' };
  const write = { name: 'write_file', args: { Path: join(opts.workspaceRoot, 'src/a.js'), Content: 'export const a = 1;' } };
  deny(swarm('worker-outside'), /owner|切片/, skip);
  deny(write, /写锁/, skip);
  deny(swarm('next'), /未就绪|依赖/, skip);
  assert.equal(readFileSync(path, 'utf8'), original);
  for (const patch of [{ kind: 'research' }, { orchestration: undefined }, { status: 'completed' }]) {
    const tampered = JSON.stringify({ ...JSON.parse(original), ...patch });
    writeFileSync(path, tampered);
    deny(swarm('job-1'), /蓝图|工程|迁移/, skip);
    deny(write, /写锁|迁移|工程|验收/, skip);
    assert.equal(closeBlueprint(opts).ok, false, JSON.stringify(patch));
    assert.equal(readFileSync(path, 'utf8'), tampered);
  }
  writeFileSync(path, original);
  allow(swarm('job-1'), skip);
  assert.equal(readBlueprint(path).phases[0].stages.build.waves[0].slices[0].status, 'in_progress');
});

test('W2 缺模式输入补 swarm；旧图必须迁移，显式 null 不再读取锚点', t => {
  const { init, ctx, payload, deny, opts } = fixture(t);
  const legacy = plan();
  delete legacy.orchestration;
  const path = init(legacy);
  const before = readFileSync(path, 'utf8');
  const bp = readBlueprint(path);
  assert.equal(bp.version, 3);
  assert.equal(bp.acceptanceVersion, 1);
  assert.equal(bp.orchestration, 'swarm');
  deny(swarm('worker-outside'), /owner/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.match(buildSwarmPlaybookAnchor(payload, ctx, bp), /状态=executing/);
  assert.doesNotMatch(buildSwarmPlaybookAnchor(payload, ctx, null), /状态=executing/);

  const old = JSON.stringify({ ...legacy, version: 1, id: bp.id, workspaceRoot: opts.workspaceRoot,
    activeConversationId: opts.conversationId, status: 'executing' });
  writeFileSync(path, old);
  deny(swarm('job-1'), /迁移|migrate/);
  assert.equal(advanceBlueprintStage({ ...opts, sliceId: 'a', status: 'accepted' }).code, 'MIGRATION_REQUIRED');
  assert.equal(initBlueprint(legacy, opts).code, 'MIGRATION_REQUIRED');
  assert.equal(readFileSync(path, 'utf8'), old);
});
