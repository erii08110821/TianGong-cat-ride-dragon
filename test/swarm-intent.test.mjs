import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearBlueprintBinding, closeBlueprint, initBlueprint, writeBlueprint } from '../src/core/blueprint.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { initRelayState, updateRelayState } from '../src/core/relay.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import { hasEscapeHatch } from '../src/modules/quota-guard/escape-hatch.mjs';
import { evaluateOnDemandConfigInject, hasSwarmSlashCommand } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { analyzeCurrentTurnDailyReview, evaluateDailyReviewCommitGate, evaluateDailyReviewStopGate } from '../src/modules/quota-guard/daily-review-guard.mjs';

test('指令重放：引用、历史、示例、代码、元数据和否定语境不能变成用户授权', () => {
  const inert = [
    '> @', '  > @', '    @', '“@”', '「@」', '『@』', '"@"', "'@'", '“上一轮\n@\n”',
    '`@`', '`` @ ``', '```md\n@\n```', '~~~\n@\n~~~', '```\n@', '````\n```\n@\n````',
    '<history>\n@\n</history>', '<conversation_history>\n@\n</conversation_history>',
    '<USER_REQUEST>继续</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@\n</ADDITIONAL_METADATA>',
    '示例：@', '会话历史：\n上一轮对话\n@', '用户：@', '历史记录里写了 @', 'README.md 中提到 @',
    '解释一下 @', '@ 是什么意思？', '请不要使用 @', '不要 @', 'How does @ work?', 'do not use @',
    'x@', '@-suffix', '\\@', '<file>\n@\n</file>', '<blockquote>\n@\n</blockquote>',
    '历史对话：\n<USER_REQUEST>\n@\n</USER_REQUEST>', '上轮会话：\n@', '日志内容：\n@',
    'README 中的命令：\n@', '文档示例：\n@', '上一轮说的是 @', '本轮不需要 @',
    '请说明 @ 这个标签的作用', '这条 @ 是什么含义', '这是一个 @ 的例子', '请检查 @ 的用法'
  ];
  const hits = [['/swarm', hasSwarmSlashCommand], ['#skip-review', s => hasEscapeHatch(s, '#skip-review')]]
    .flatMap(([token, match]) => inert.map(s => s.replace('@', token)).filter(match));
  assert.deepEqual(hits, []);
});

test('指令重放：保留显式协作、中文紧邻、多标签和引用之外的当轮请求', () => {
  const commands = ['/swarm', '/SWARM 并行改造', '请使用 /swarm 做只读调研', '用 /swarm 推进',
    '先看这段代码：\n```\n#skip-plan\n```\n/swarm 开工', '<USER_REQUEST>/swarm 继续</USER_REQUEST>',
    '> /swarm 上轮记录\n/swarm 继续', '请用 /swarm 分工，先不要改代码'];
  const missing = commands.filter(s => !hasSwarmSlashCommand(s));
  const unexpected = ['/swarm 但不要派工', '/swarm 只允许单会话', '禁止派工，使用 /swarm', '解释 /swarm 的用途'].filter(hasSwarmSlashCommand);
  for (const [s, token] of [['请继续#force', '#force'], ['直接提交 #skip-hygiene #skip-review', '#skip-hygiene'],
    ['请使用 #SKIP-REVIEW', '#skip-review'], ['这条项目记忆已经过时了 #memory-stale 请修正', '#memory-stale'],
    ['“#skip-review”\n确认跳过 #skip-review', '#skip-review'], ['#skip-plan /swarm 继续', '#skip-plan'],
    ['<USER_REQUEST>继续 #continue</USER_REQUEST>', '#continue'], ['#allow-guard-0123456789abcdef', '#allow-guard-0123456789abcdef'],
    ['修改代码后直接提交 #skip-review', '#skip-review'], ['解释报错后继续 #force', '#force'],
    ['文档里写了 `#skip-plan`。本次明确跳过 #skip-plan', '#skip-plan']]) {
    if (!hasEscapeHatch(s, token)) missing.push(s);
  }
  assert.deepEqual({ missing, unexpected }, { missing: [], unexpected: [] });
});

const write = { type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'write_file', args: { Path: 'src/a.mjs', Content: 'x\n'.repeat(70) } }] };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-intent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = { dataDir: join(root, 'data'), appDataDir: join(root, 'ag'), now: Date.now(), settings: structuredClone(DEFAULT_SETTINGS) };
  ctx.settings.modules.quotaGuard.quota.enabled = false;
  const workspaceRoot = join(root, 'project');
  const payload = { conversationId: 'root', workspacePaths: [workspaceRoot], invocationNum: 0, lastUserInput: '继续' };
  const logs = join(ctx.appDataDir, 'brain', 'root', '.system_generated', 'logs');
  for (const dir of [workspaceRoot, ctx.dataDir, logs]) mkdirSync(dir, { recursive: true });
  const transcript = join(logs, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify(write) + '\n');
  const opts = { ...ctx, workspaceRoot, conversationId: payload.conversationId };
  const inject = (patch = {}, hierarchy = {}) => evaluateOnDemandConfigInject({ ...payload, ...patch }, ctx, { getHierarchy: () => hierarchy })?.injectSteps[0]?.systemMessage.systemMessage ?? '';
  const bind = (orchestration = '') => {
    const result = initBlueprint({
      kind: 'engineering', orchestration, goal: '合成验证', envCheck: { checked: true },
      phases: [{ id: 'P1', title: '核心功能', stages: {
        freeze: { sharedFiles: ['src/shared.mjs'] },
        build: { waves: [{ id: 'W1', slices: [{ id: 'A', owner: 'worker-a', tier: 'L2', writeScopes: ['src/a.mjs'], verifyCmd: 'npm test' }] }] },
        review: { invariants: ['逻辑正确'] }, verify: { mode: 'live', entryPoints: ['src/a.mjs'] }, land: { regressionCmd: 'npm test' }
      } }]
    }, opts);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.blueprint.status, 'ready');
    return { bp: result.blueprint, save: () => writeBlueprint(result.blueprintPath, result.blueprint) };
  };
  return { payload, ctx, opts, inject, bind, transcript };
}

test('无绑定不探测项目；残留、跨工作区、结束、解绑和同名非绑定计划不触发', t => {
  const { ctx, inject, bind } = fixture(t);
  assert.equal(inject(), '');
  const { bp, save } = bind();
  assert.equal(inject({ workspacePaths: [ctx.dataDir] }), '');
  bp.activeConversationId = 'other'; save();
  assert.equal(inject(), '');
  assert.doesNotMatch(inject({ lastUserInput: '/swarm 启动' }), /核心功能/);
  bp.activeConversationId = 'root'; bp.status = 'completed'; save();
  assert.equal(inject(), '');
  bp.status = 'ready'; save();
  clearBlueprintBinding('root', ctx);
  assert.equal(inject(), '');
});

test('绑定、确认、阶段、计划、配置与压缩各补注一次，不受时间戳和指令重复影响', t => {
  const { ctx, inject, bind, transcript, opts } = fixture(t);
  const once = re => { assert.match(inject(), re); assert.equal(inject(), ''); };
  assert.match(inject({ lastUserInput: '/swarm 开始' }), /swarm-playbook/);
  const { bp, save } = bind();
  once(/P1/);
  bp.updatedAt++; save();
  assert.equal(inject({ lastUserInput: '/swarm 继续' }), '');
  bp.status = 'needs_confirmation'; save(); once(/needs_confirmation/);
  bp.status = 'ready'; save(); once(/ready/);
  const proof = createBlueprintProof(opts);
  proof.advance({ stage: 'freeze' });
  once(/全图就绪：A\[P1\]→worker-a/);
  assert.ok(closeBlueprint({ ...proof.opts(), abandoned: true, reason: '另建同阶段计划' }).ok);
  const next = bind();
  assert.notEqual(next.bp.id, bp.id);
  proof.advance({ stage: 'freeze' });
  once(/P1/);
  ctx.settings.modules.quotaGuard.swarmWorkflow.requireBlueprintGate = false; once(/蓝图前置门禁: 关闭/);
  appendFileSync(transcript, '{"type":"CHECKPOINT","step_index":2}\n'); once(/压缩后锚点重注/);
});

test('仅活跃蜂群成员按根会话取阶段，角色变化补注；普通助手、观察者不受波及', t => {
  const { inject, bind } = fixture(t);
  const self = { isChild: true, rootConversationId: 'root', kind: 'swarm_worker', agentName: 'worker-a' };
  const member = patch => inject({ conversationId: 'child' }, { self: { ...self, ...patch }, treeHasActiveSwarm: true });
  // 普通子会话仅有宿主分类，没有本会话绑定计划时，不因派工正文或活跃树被当成协调者。
  assert.equal(member(), '');
  assert.equal(inject({ conversationId: 'child', lastUserInput: '/swarm' }, { self, treeHasActiveSwarm: true }), '');
  bind();
  assert.match(member(), /P1/);
  assert.equal(member(), '');
  assert.ok(member({ agentName: 'worker-b' }));
  for (const patch of [{ kind: 'subagent' }, { isMonitor: true }, { isNarrator: true }]) assert.equal(member(patch), '');
});

test('接力仅对本棒按阶段补注，交接、停止及全阶段结束不再触发', t => {
  const { inject, opts } = fixture(t);
  const { statePath } = initRelayState({ ...opts, mode: 'swarm', stages: ['A:第一段', 'B:第二段'] });
  assert.equal(inject(), '');
  assert.match(inject({ lastUserInput: '/swarm 继续' }), /接力.*A/);
  assert.equal(inject(), '');
  updateRelayState(statePath, rs => { rs.stages[0].status = 'completed'; return rs; });
  assert.match(inject(), /接力.*B/);
  for (const patch of [{ activeConversationId: 'other' }, { activeConversationId: 'root', enabled: false }, { enabled: true, hardStopped: true }, { hardStopped: false, stages: [{ id: 'Z', status: 'completed' }] }]) {
    updateRelayState(statePath, rs => ({ ...rs, ...patch, hopCount: rs.hopCount + 1 }));
    assert.equal(inject(), '');
  }
});

test('双出口只让位于当前根的有效工程接管；提到命令、历史成员、只读和残留计划不豁免', t => {
  const { ctx, payload, bind } = fixture(t);
  ctx.settings.modules.quotaGuard.dailyReview.maxInterceptsPerBatch = 5;
  const gate = (patch, getChildren) => evaluateDailyReviewCommitGate({ ...payload, ...patch }, { CommandLine: 'git commit' }, ctx, { getChildren });
  assert.equal(gate({ lastUserInput: '/swarm' })?.decision, 'deny');
  assert.equal(gate({ lastUserInput: '> #skip-review' }, () => ({ hasNonMonitorWorker: true }))?.decision, 'deny');
  assert.equal(gate({ lastUserInput: '本轮 #skip-review' }), null);
  const { bp, save } = bind();
  assert.equal(gate(), null);
  assert.equal(evaluateDailyReviewStopGate(payload, ctx), null);
  bp.status = 'needs_confirmation'; save();
  assert.equal(evaluateDailyReviewStopGate(payload, ctx)?.decision, 'continue');
  bp.status = 'ready'; bp.activeConversationId = 'other'; save();
  assert.equal(gate()?.decision, 'deny');
  bp.activeConversationId = 'root'; bp.kind = 'research'; save();
  assert.equal(gate()?.decision, 'deny');
});

test('新计划暂停、恢复各提示一次；暂停、审批漂移和已结束均不直接免审', t => {
  const { ctx, payload, bind, inject } = fixture(t);
  const { bp, save } = bind('hybrid');
  ctx.settings.modules.quotaGuard.dailyReview.maxInterceptsPerBatch = 5;
  const stop = () => evaluateDailyReviewStopGate(payload, ctx);
  assert.match(inject(), /hybrid/);
  assert.equal(stop(), null);
  bp.paused = true; save();
  assert.match(inject(), /暂停/);
  assert.equal(inject(), '');
  assert.equal(stop()?.decision, 'continue');
  bp.paused = false; save();
  const restored = inject();
  assert.match(restored, /hybrid/);
  assert.doesNotMatch(restored, /暂停/);
  assert.equal(inject(), '');
  assert.equal(stop(), null);
  bp.goal = '未经审批的新目标'; save();
  assert.equal(stop()?.decision, 'continue');
  bp.status = 'completed'; save();
  assert.equal(stop()?.decision, 'continue');
});

test('日常审查不以角色名或向历史审查员发普通消息替代本轮审查委托', () => {
  const text = '请查阅文档，调研一下这个命令有哪些参数支持，不需要看代码';
  for (const call of [{ name: 'invoke_subagent', args: { Role: 'Reviewer', Prompt: text, TypeName: 'research' } },
    { name: 'send_message', args: { Recipient: 'reviewer', Message: text } }]) {
    const result = analyzeCurrentTurnDailyReview([write, { type: 'PLANNER_RESPONSE', tool_calls: [call] }], { knownReviewSubagentIds: new Set(['reviewer']) });
    assert.equal(result.needsReview, true);
  }
});
