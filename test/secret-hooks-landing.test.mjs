// 合成凭据及隔离工作区。检测原文、大小写归一与截断后留下的任意连续 8 字。
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendEvent, getEventsPath, readEvents } from '../src/core/events.mjs';
import { getStateKey, getStatePath, markStateKey, updateStateKey } from '../src/core/state.mjs';
import { getPendingSignalsPath, appendPendingSignal } from '../src/core/friction-log.mjs';
import { extractTranscriptFrictionSignals, sanitizeSessionState } from '../src/core/friction-collector.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { locateIntentWrites } from '../src/core/memory-intent.mjs';
import { runWithSilentProbeDataDir } from '../src/modules/quota-guard/helpers.mjs';
import { computeBlueprintHash, getWorkspaceBlueprintPath, readBlueprint, syncExecutionBoardFile, updateBlueprint, writeBlueprint } from '../src/core/blueprint.mjs';
import { buildRelayPrompt, executeRelayHandoff, initRelayState, markRelayStageCompleted } from '../src/core/relay.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { applyMemoryDeliveryPreToolUse, evaluateMemoryDeliveryPreInvocation, getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { evaluateDailyReviewStopGate } from '../src/modules/quota-guard/daily-review-guard.mjs';
import { evaluateLiveVerificationStopGate } from '../src/modules/quota-guard/live-verification-guard.mjs';
import { evaluateOnDemandConfigInject } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { collectReviewHygieneSummary } from '../src/modules/quota-guard/repo-hygiene-guard.mjs';

const token = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const other = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
const password = 'Pz8!kLm2Qa';

function clean(...values) {
  const text = JSON.stringify(values).toLowerCase();
  for (const sample of [token, other, password]) {
    for (let i = 0; i <= sample.length - 8; i++) {
      assert.equal(text.includes(sample.slice(i, i + 8).toLowerCase()), false, '发现凭据片段');
    }
  }
}

function env(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'ws');
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const agConfigRoot = join(root, 'ag-config');
  for (const dir of [workspaceRoot, dataDir, appDataDir, agConfigRoot]) mkdirSync(dir);
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const isolated = {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, PLUGIN_DATA: dataDir,
    TIANGONG_HOME: join(dataDir, '.tiangong-home'), CLAUDE_CONFIG_DIR: join(root, 'no-claude'),
    ANTIGRAVITY_CDP_PORT_FILE: join(root, 'no-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  };
  for (const name of ['BG_UPDATER', 'QUOTA_SAMPLER', 'PRICING_SYNC', 'CACHE_MONITOR', 'CONTEXT_LEDGER', 'PRODUCT_MIGRATION', 'EVOLUTION', 'REMINDER_ENGINE', 'SESSION_SEARCH']) {
    isolated['TIANGONG_DISABLE_' + name] = '1';
  }
  const before = { ...process.env };
  for (const name of Object.keys(before)) if (/^ANTIGRAVITY_/.test(name)) delete process.env[name];
  Object.assign(process.env, isolated);
  t.after(() => {
    for (const name of Object.keys(isolated)) delete process.env[name];
    Object.assign(process.env, before);
  });
  const ctx = { dataDir, appDataDir, agConfigRoot, workspaceRoot, now: Date.now(), perfNow: () => 1 };
  const payload = { conversationId: 'test', rootConversationId: 'test', workspacePaths: [workspaceRoot], lastUserInput: '开工' };
  function memory(overrides = {}, additional = []) {
    const wh = workspaceHash(workspaceRoot);
    const index = getMemoryIndexPathForHook(wh, ctx);
    mkdirSync(dirname(index), { recursive: true });
    const entry = {
      id: 86, scope: 'global', memoryType: 'lesson', tier: 'T2', title: 'sqlcmd 连接测试库',
      guidance: '数据库备份', howToApply: '用 -E', hosts: ['antigravity'], commands: ['sqlcmd *'], ...overrides
    };
    const entries = [entry, ...additional.map(extra => ({ ...entry, ...extra }))];
    writeFileSync(index, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: ctx.now, workspaceHash: wh, entries }));
  }
  return { ...ctx, payload, memory, settings: loadSettings(ctx) };
}

test('SA-06 采集器只保留规范路径摘要，跨轮延续计数与补记归属，不从程序名回写令牌', () => {
  const path = 'C:/repo/src/' + token + '.mjs';
  const state = sanitizeSessionState({}, 'test');
  const edit = { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_to_file', args: { TargetFile: path } }] };
  const opts = { workspaceHash: 'fixture', conversationId: 'test', repeatThreshold: 2 };
  extractTranscriptFrictionSignals([
    { type: 'USER_INPUT', content: '<USER_REQUEST>\n记一下检查拼写\n</USER_REQUEST>' },
    edit,
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: other + ' --help' } }] }
  ], state, opts);
  assert.equal(state.openIntent.writes.length, 1);
  assert.ok(state.openIntent.writes[0].startsWith('C:/repo/src/'));
  assert.equal(locateIntentWrites(state.openIntent.writes, 'C:/other', {
    knownWorkspaces: [{ workspaceRoot: 'C:/repo', workspaceHash: 'fixture' }]
  }).at, 'other_workspace');
  clean(state);
  const next = sanitizeSessionState(state, 'test');
  const signals = extractTranscriptFrictionSignals([edit, edit], next, opts);
  assert.deepEqual(signals.map(s => [s.signalType, s.workspaceHash, s.payload.editCount]), [['repeat_file_edit', 'fixture', 2]]);
  assert.deepEqual(Object.values(next.editCounts), [3]);
  clean(next, signals);
});

test('SA-06 旧采集状态里计数、已报集合、待补记路径和异常程序名同步清理', () => {
  const path = 'C:/repo/' + other + '.js';
  const state = sanitizeSessionState({
    editCounts: { [path.toLowerCase()]: 3 }, emittedRepeats: [path.toLowerCase()],
    pendingToolCalls: [{ program: token, command: 'npm test' }], lastCommand: { program: token },
    openIntent: { writes: [path], intent: '记一下' }
  }, 'test');
  clean(state);
  assert.deepEqual(state.emittedRepeats, Object.keys(state.editCounts));
  assert.equal(state.pendingToolCalls[0].command, 'npm test');
});

test('SA-07 事件、待归并线索所有标识稳定关联，超长字段仍满足 4096 字节', t => {
  const ctx = env(t);
  const event = appendEvent({ id: token, conversationId: other, event: token, rule: other, action: token }, ctx);
  const signal = { uid: token, conversationId: other, signalType: token, workspaceHash: other, fingerprint: token, target: '好'.repeat(5000) + token };
  const first = appendPendingSignal(signal, ctx);
  const again = appendPendingSignal(signal, ctx);
  assert.equal(first.ok, true);
  assert.equal(first.uid, again.uid);
  assert.ok(first.truncated && first.bytes <= 4096);
  const text = readFileSync(getPendingSignalsPath(ctx.dataDir), 'utf8');
  const row = JSON.parse(text.split('\n')[0]);
  assert.equal(row.conversationId, event.conversationId);
  assert.equal(row.uid, event.id);
  clean(event, readFileSync(getEventsPath(ctx.dataDir), 'utf8'), text);
  assert.equal(appendEvent({ id: 'ordinary', conversationId: 'test' }, ctx).id, 'ordinary');
});

test('SA-07 旧事件在滚动裁剪和读取时也检查标识与嵌套字段', t => {
  const ctx = env(t);
  const legacy = Array.from({ length: 200 }, (_, n) => JSON.stringify({ id: n, target: 'x'.repeat(300), rule: token, extra: { DB_PASSWORD: password } }));
  const file = getEventsPath(ctx.dataDir);
  writeFileSync(file, legacy.join('\n') + '\n');
  appendEvent({ event: 'Stop' }, ctx);
  assert.equal(readEvents(ctx).length, 200);
  clean(readEvents(ctx), readFileSync(file, 'utf8'));
});

test('SA-07 状态文件名和去重键用稳定摘要，旧值再次写入也不泄露，正常键仍可用', t => {
  const ctx = env(t);
  const key = token + '::gate::' + other;
  assert.ok(markStateKey(key, { count: 2, [token]: { DB_PASSWORD: password } }, ctx));
  assert.equal(getStateKey(key, ctx).count, 2);
  const file = getStatePath(ctx.dataDir, key);
  clean(file, readFileSync(file, 'utf8'));
  const old = getStatePath(ctx.dataDir, 'safe');
  writeFileSync(old, JSON.stringify({ keys: { ['safe::' + token]: { ts: ctx.now, count: 3, text: other } } }));
  assert.ok(markStateKey('safe::other', { value: 4 }, ctx));
  assert.equal(getStateKey('safe::' + token, ctx).count, 3);
  clean(readFileSync(old, 'utf8'));
});

test('SA-07 静默门禁探测复用旧状态时只复制净化后的有效数据，原数据不变', t => {
  const ctx = env(t);
  const file = getStatePath(ctx.dataDir, 'test');
  mkdirSync(dirname(file), { recursive: true });
  const legacy = JSON.stringify({ keys: { 'test::gate': { ts: ctx.now, reason: token, count: 3 } } });
  writeFileSync(file, legacy);
  const { result } = runWithSilentProbeDataDir(ctx, 'test', probe => readFileSync(getStatePath(probe.dataDir, 'test'), 'utf8'));
  assert.equal(JSON.parse(result).keys['test::gate'].count, 3);
  clean(result);
  assert.equal(readFileSync(file, 'utf8'), legacy);
});

test('SA-07 限时送达状态在提交前发生并发变化，放弃本轮，不覆盖新值', t => {
  const ctx = env(t);
  const key = 'test::memoryDelivery';
  const file = getStatePath(ctx.dataDir, key);
  assert.ok(markStateKey(key, { startAt: ctx.now, pending: [] }, ctx));
  const changed = JSON.stringify({ keys: { [key]: { ts: ctx.now, pending: [{ text: '新提醒' }] } } });
  const updated = updateStateKey(key, prev => {
    writeFileSync(file, changed);
    return { ...prev, reminded: [2] };
  }, { ...ctx, overBudget: () => false });
  assert.equal(updated, false);
  assert.equal(readFileSync(file, 'utf8'), changed);
});

test('SA-07 invoke_subagent 的类型、提示和调用者同受保护，正常子代理仍可登记', t => {
  const ctx = env(t);
  ctx.memory();
  const call = (id, type) => dispatchHookEvent('PreToolUse', {
    ...ctx.payload, conversationId: id, toolCall: { name: 'invoke_subagent', args: { TypeName: type, Model: 'inherit', Prompt: '口令 ' + password } }
  }, ctx);
  assert.equal(call(token, other).decision, 'deny', '工程中未知可写角色不能无图派工');
  // 另测合法派工后送达层的凭据净化，避免把门禁拒绝误算为安全落盘。
  applyMemoryDeliveryPreToolUse({ ...ctx.payload, conversationId: token,
    toolCall: { name: 'invoke_subagent', args: { TypeName: other, Model: 'inherit', Prompt: '口令 ' + password } }
  }, ctx);
  assert.equal(dispatchHookEvent('PreToolUse', { ...ctx.payload,
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: '[readonly]\n口令 ' + password } }
  }, ctx).decision, 'allow');
  const queue = getStateKey('test::subagentBriefs', ctx);
  assert.equal(queue.items.length, 2);
  assert.equal(queue.items[1].typeName, 'self');
  clean(queue, readFileSync(getStatePath(ctx.dataDir, 'test'), 'utf8'));
});

test('SA-08 单派和批派补注检查原 brief 与任务附加值，含凭据的执行参数不改写、不误记账', t => {
  const ctx = env(t);
  ctx.memory();
  const brief = '核对 sqlcmd 连接测试库的写法 ' + token;
  const run = extra => dispatchHookEvent('PreToolUse', {
    ...ctx.payload, lastUserInput: '开工 #skip-plan', toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-1', model: 'gemini-4-hydrogen-high', ...extra } }
  }, ctx);
  const single = run({ brief });
  assert.match(single.overwrite.brief, /派工补注/);
  const tasks = [{ name: 'demo', brief, extra: { DB_PASSWORD: password } }, { name: 'test', brief: '正常' }];
  const batch = run({ tasks });
  assert.match(batch.overwrite.tasks[0].brief, /派工补注/);
  assert.equal(batch.overwrite.tasks[0].name, 'demo');
  assert.equal(tasks[0].brief, brief);
  clean(single, batch, readFileSync(getPendingSignalsPath(ctx.dataDir), 'utf8'));
  const recorded = readFileSync(getPendingSignalsPath(ctx.dataDir), 'utf8');
  const opaque = run({ tasks: [{ brief, name: 'demo', command: 'sqlcmd -P ' + password }] });
  assert.equal(opaque.decision, 'allow');
  assert.equal(opaque.overwrite?.tasks, undefined);
  const nested = run({ tasks: [{ brief, extra: { command: 'sqlcmd -P ' + password } }] });
  assert.equal(nested.overwrite?.tasks, undefined);
  assert.equal(recorded, readFileSync(getPendingSignalsPath(ctx.dataDir), 'utf8'));
});

test('SA-08 Hook 合并出口保护拒绝、确认、继续与补注，保留正常改写和状态', t => {
  const ctx = env(t);
  const model = 'gemini-4-hydrogen-high';
  const run = (event, result) => dispatchHookEvent(event, ctx.payload, { ...ctx, modules: [{ handlers: { [event]: () => result } }] });
  for (const decision of ['deny', 'force_ask', 'ask']) {
    const result = run('PreToolUse', { decision, reason: '密码 ' + password });
    assert.equal(result.decision, decision);
    clean(result);
  }
  const stop = run('Stop', { decision: 'continue', reason: token });
  const pre = run('PreInvocation', { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: other } }] });
  assert.equal(stop.decision, 'continue');
  assert.equal(pre.terminationBehavior, 'terminate');
  clean(stop, pre);
  assert.deepEqual(run('PreToolUse', { overwrite: { model } }).overwrite, { model });
  assert.equal(run('PreToolUse', { overwrite: { model: token } }).overwrite, undefined);
});

test('SA-08 敏感文件拦截和低额度拒绝先脱敏再截断，执行用原命令保留', t => {
  const ctx = env(t);
  const { dataDir, now } = ctx;
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');
  writeFileSync(quotaSamplesPath, JSON.stringify([{ id: 'test::gemini-5h', active: true, lastAt: now - 30000, resetTimeMs: now + 3600000, checkpoints: [{ atMs: now - 30000, fraction: .01 }] }]));
  const args = { CommandLine: 'cat ' + token + '/.env', Cwd: ctx.workspaceRoot };
  const result = dispatchHookEvent('PreToolUse', { ...ctx.payload, toolCall: { name: 'run_command', args } }, ctx);
  assert.equal(result.decision, 'deny');
  assert.equal(args.CommandLine, 'cat ' + token + '/.env');
  const workflow = dispatchHookEvent('PreToolUse', { ...ctx.payload, toolCall: { name: 'run_workflow', args: { Description: 'x'.repeat(33) + ' ' + other } } }, { ...ctx, quotaSamplesPath });
  assert.equal(workflow.decision, 'deny');
  clean(result, workflow, readFileSync(getEventsPath(dataDir), 'utf8'));
});

test('SA-08 待注入旧提醒的脱敏受预算约束，超时保留队列，下轮送出只记一次', t => {
  const ctx = env(t);
  ctx.memory({ id: 1, title: '检查 ' + token, guidance: '再次检查 ' + other });
  const key = 'test::memoryDelivery';
  const file = getStatePath(ctx.dataDir, key);
  mkdirSync(dirname(file), { recursive: true });
  const legacy = JSON.stringify({ keys: { [key]: { ts: ctx.now, startAt: ctx.now, pending: [{ text: '检查 ' + token, ids: [1] }] } } });
  writeFileSync(file, legacy);
  let n = 0;
  const run = nowPerf => evaluateMemoryDeliveryPreInvocation({ ...ctx.payload, invocationNum: 2 }, ctx, { nowPerf });
  assert.deepEqual(run(() => 10 * n++), {});
  assert.equal(readFileSync(file, 'utf8'), legacy);
  const result = run(() => 0);
  assert.match(JSON.stringify(result), /检查/);
  assert.match(JSON.stringify(result), /再次检查/);
  clean(result, readFileSync(file, 'utf8'));
  assert.deepEqual(run(() => 0), {});
});

test('SA-08 待送提醒取锁竞争立即放弃，锁内核对后超过 8ms 不写状态，恰好 8ms 仍送达一次', t => {
  const ctx = env(t);
  ctx.memory({ id: 1, title: '提醒正文' });
  const key = 'test::memoryDelivery';
  const file = getStatePath(ctx.dataDir, key);
  const lock = file + '.lock';
  assert.ok(markStateKey(key, { startAt: ctx.now, pending: [{ text: '提醒正文', ids: [1] }] }, ctx));
  const before = readFileSync(file, 'utf8');
  const run = elapsed => evaluateMemoryDeliveryPreInvocation({ ...ctx.payload, invocationNum: 1 }, ctx, {
    nowPerf: () => existsSync(lock) ? elapsed : 0
  });
  writeFileSync(lock, JSON.stringify({ at: Date.now(), pid: process.pid, nonce: 'other' }));
  assert.deepEqual(run(0), {});
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).nonce, 'other');
  rmSync(lock);
  assert.deepEqual(run(8.001), {});
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(lock), false);
  assert.match(JSON.stringify(run(8)), /提醒正文/);
  assert.deepEqual(run(8), {});
});

test('SA-08 旧待送触发器与正文合看，过滤异常条目，保留正常提醒与记账', t => {
  const ctx = env(t);
  ctx.memory({ id: 1, commands: ['-P ' + password] },
    [{ id: 2, title: '验证脚本', guidance: '执行单测', howToApply: '发布时', commands: ['npm test'] }]);
  const key = 'test::memoryDelivery';
  const file = getStatePath(ctx.dataDir, key);
  const pending = [
    { text: 'sqlcmd 连接测试库', ids: [1], trigger: { kind: 'command', value: '-P ' + password } },
    { text: '验证脚本', ids: [2], trigger: { kind: 'command', value: 'npm test' } }
  ];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ keys: { [key]: { ts: ctx.now, startAt: ctx.now, pending } } }));
  const result = evaluateMemoryDeliveryPreInvocation({ ...ctx.payload, invocationNum: 1 }, ctx);
  const signals = readFileSync(getPendingSignalsPath(ctx.dataDir), 'utf8');
  clean(result, readFileSync(file, 'utf8'), signals);
  assert.match(JSON.stringify(result), /验证脚本/);
  assert.doesNotMatch(JSON.stringify(result), /sqlcmd/);
  assert.deepEqual(JSON.parse(signals).payload.ids, [2]);
});

test('SA-08 旧索引的触发器与正文合看，不把孤立口令用作命令模式', t => {
  const ctx = env(t);
  ctx.memory({ commands: ['-P ' + password] });
  const result = dispatchHookEvent('PreToolUse', { ...ctx.payload, toolCall: { name: 'run_command', args: { CommandLine: '-P ' + password } } }, ctx);
  clean(result);
  assert.equal(result.decision, 'allow');
});

test('SA-08 日审和实机门禁核对实际改动后保护文件名与跨 42 字的命令样本', t => {
  const ctx = env(t);
  const transcriptPath = join(ctx.appDataDir, 'transcript.jsonl');
  const entries = [
    { type: 'USER_INPUT', step_index: 1 },
    ...[token, 'two', 'three'].map((name, i) => ({
      type: 'PLANNER_RESPONSE', step_index: 2 + i,
      tool_calls: [{ name: 'edit_file', args: { Path: 'src/' + name + '.mjs', Target: 'a', Replacement: 'b' } }]
    })),
    {
      type: 'PLANNER_RESPONSE', step_index: 5,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test -- ' + 'a'.repeat(14) + ' ' + other + ' ' + 'x'.repeat(55) } }]
    },
    { type: 'GENERIC', step_index: 6, content: 'Command exited with code 0' }
  ];
  writeFileSync(transcriptPath, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const payload = { ...ctx.payload, transcriptPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0 };
  const review = evaluateDailyReviewStopGate(payload, ctx);
  const live = evaluateLiveVerificationStopGate(payload, ctx);
  assert.match(review.reason, /日常代码审查/);
  assert.match(live.reason, /npm test/);
  clean(review, live, readFileSync(getStatePath(ctx.dataDir, 'test'), 'utf8'));
});

test('SA-08 按需注入读取旧角色配置时不泄露，保持只注入一次', t => {
  const ctx = env(t);
  ctx.settings.modules.quotaGuard.modelRouting.roles.l1Core = token;
  const payload = { ...ctx.payload, lastUserInput: '/swarm 并行审查' };
  const result = evaluateOnDemandConfigInject(payload, ctx);
  assert.match(JSON.stringify(result), /天工实时配置表/);
  assert.equal(evaluateOnDemandConfigInject(payload, ctx), null);
  clean(result);
});

test('SA-08 仓库卫生审查使用真实文件路径扫描，格式化结果前保护文件名', t => {
  const ctx = env(t);
  const file = token + '.json';
  writeFileSync(join(ctx.workspaceRoot, file), '\uFEFF{}');
  const text = collectReviewHygieneSummary([file], ctx.payload, ctx);
  assert.match(text, /\.json:1/);
  clean(text);
});

test('SA-10 蓝图、执行板与 Stop 共用稳定阶段标识，保留审批指纹与去重', t => {
  const ctx = env(t);
  const path = getWorkspaceBlueprintPath(ctx.workspaceRoot);
  const bp = writeBlueprint(path, {
    kind: 'engineering', status: 'executing', activeConversationId: 'test', workspaceRoot: ctx.workspaceRoot,
    goal: '测试口令 ' + password, projectTitle: token, phases: [{ id: other, title: token, stages: { build: { status: 'in_progress' } } }]
  });
  const board = syncExecutionBoardFile(bp);
  const stop = () => dispatchHookEvent('Stop', { ...ctx.payload, fullyIdle: true, terminationReason: 'NO_TOOL_CALL', executionNum: 0 }, ctx);
  const result = stop();
  assert.equal(result.decision, 'continue');
  assert.deepEqual(stop(), {});
  clean(result, bp, readFileSync(path, 'utf8'), readFileSync(board, 'utf8'), readFileSync(getStatePath(ctx.dataDir, 'test'), 'utf8'));
  const plain = { ...bp, goal: '正常', phases: [{ ...bp.phases[0], id: 'P1', title: '开发' }] };
  plain.approvalHash = computeBlueprintHash(plain);
  assert.equal(computeBlueprintHash(writeBlueprint(path, plain)), plain.approvalHash);
  assert.throws(() => writeBlueprint(path, { ...plain, boardFile: token + '/board.md' }));
  plain.phases[0].stages.land.regressionCmd = 'sqlcmd -P ' + password;
  assert.throws(() => writeBlueprint(path, plain));
  assert.equal(computeBlueprintHash(readBlueprint(path)), plain.approvalHash);
});

test('SA-10 接力推进时旧蓝图与接力状态同步保护，保留普通阶段与验收项', t => {
  const ctx = env(t);
  const path = getWorkspaceBlueprintPath(ctx.workspaceRoot);
  const { statePath } = initRelayState({ ...ctx, projectTitle: token, stages: ['P1:检查 ' + other, 'P2:提交'], acceptanceCriteria: ['正常', '口令 ' + password] });
  writeFileSync(path, JSON.stringify({ projectTitle: token, phases: [{ id: 'P1', stages: { land: {} } }] }));
  const old = readFileSync(path, 'utf8');
  const result = markRelayStageCompleted({ ...ctx, statePath, summary: '密码 ' + password });
  assert.equal(result.state.stages[0].status, 'completed');
  assert.equal(result.state.acceptanceCriteria[0], '正常');
  assert.equal(readFileSync(path,'utf8'),old,'接力不能再改写无关旧蓝图');
  clean(result, readBlueprint(path), readFileSync(statePath, 'utf8'));
});

test('SA-10 接力提示与异常工作树、会话标题和错误均受保护，不发网络请求', async t => {
  const ctx = env(t);
  const { statePath, state } = initRelayState({ ...ctx, projectTitle: '测试', stages: ['P1:检查'] });
  const branch = 'feature/' + token;
  const prompt = buildRelayPrompt({ ...state, acceptanceCriteria: ['密码 ' + password] }, { branch, appDataDir: ctx.appDataDir });
  const dirty = await executeRelayHandoff({ ...ctx, statePath, forceQuota: true, gitInspector: () => ({ isGitRepo: true, dirtyFiles: ['src/' + other + '.js'] }) });
  assert.equal(dirty.code, 'DIRTY_WORKTREE');
  const calls = [];
  const failed = await executeRelayHandoff({
    ...ctx, statePath, forceQuota: true, lsAddress: 'fixture.invalid', csrfToken: 'fixture', titleOverride: '标题 ' + other,
    gitInspector: () => ({ isGitRepo: false, branch }), sleepImpl: async () => {},
    fetchImpl: async (_, req) => {
      calls.push(JSON.parse(req.body));
      return { ok: false, status: 500, text: async () => 'x'.repeat(180) + ' ' + token };
    }
  });
  assert.equal(failed.code, 'CREATE_FAILED');
  assert.equal(calls.length, 1, '失败后不得盲目重发非幂等创建');
  clean(prompt, dirty, calls, failed, readFileSync(statePath, 'utf8'));
});

test('SA-10 蓝图改写保留 BOM 和换行，拒绝非法编码与执行板目录联接', t => {
  const ctx = env(t);
  const path = getWorkspaceBlueprintPath(ctx.workspaceRoot);
  const bp = writeBlueprint(path, { kind:'research', workspaceRoot: ctx.workspaceRoot });
  writeFileSync(path, '\uFEFF' + JSON.stringify(bp, null, 2).replace(/\n/g, '\r\n') + '\r\n');
  updateBlueprint(path, current => ({ blueprint: { ...current, goal: '更新' } }));
  assert.equal(readBlueprint(path).goal, '更新');
  assert.ok(readFileSync(path, 'utf8').startsWith('\uFEFF{\r\n'));
  const raw = Buffer.from([0xff, 0xfe, 0x41]);
  writeFileSync(path, raw);
  assert.throws(() => writeBlueprint(path, bp));
  assert.deepEqual(readFileSync(path), raw);
  symlinkSync(ctx.appDataDir, join(ctx.workspaceRoot, 'link'), 'junction');
  assert.throws(() => syncExecutionBoardFile({ ...bp, boardFile: 'link/board.md' }));
  assert.equal(existsSync(join(ctx.appDataDir, 'board.md')), false);
});

test('SA-10 蓝图和接力 CLI 的 JSON 与紧凑输出都不回显异常标识', t => {
  const ctx = env(t);
  for (const tool of ['blueprint', 'relay']) {
    const file = fileURLToPath(new URL('../src/cli/' + tool + '-cli.mjs', import.meta.url));
    for (const flag of ['--json', '--compact']) {
      const result = spawnSync(process.execPath, [file, token, flag], { cwd: ctx.workspaceRoot, encoding: 'utf8' });
      assert.ok(result.status > 0);
      assert.match(result.stdout, /未知子命令/);
      clean(result.stdout, result.stderr);
    }
  }
});
