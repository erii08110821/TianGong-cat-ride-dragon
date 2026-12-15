import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  bindRelayConversation,
  buildRelayPrompt,
  countTranscriptCompactions,
  evaluateRelayReadiness,
  executeRelayHandoff,
  initRelayState,
  markRelayStageCompleted,
  readRelayState,
  resolveRelayStatePath,
  sanitizeRelayState,
  stopRelayChain
} from '../src/core/relay.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createRelayFixtureEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-relay-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  sumDb.close();

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addConv(convId, agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
        convId, agentName, parentId, killed, status, '2026-12-02 12:00:00'
      );
      db.close();
    },
    setConvGen(convId, { modelName = 'gemini-4-neon-xhigh', ctxTokens, lastRequestMs }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        buildGenMetadataBlob({
          modelName,
          inputTokens: Math.min(10000, ctxTokens),
          cacheReadTokens: Math.max(0, ctxTokens - 10000),
          stepIndex: 5
        })
      );
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(5, buildStepMetadataBlob(lastRequestMs));
      db.close();
    },
    writeTranscript(convId, lines) {
      const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(join(logsDir, 'transcript.jsonl'), lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    },
    writeSwarmMembers(convId, members) {
      const swarmDir = join(appDataDir, 'brain', convId, '.system_generated', 'swarm');
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({ title: '测试蜂群', members }), 'utf8');
    },
    setQuota({ fiveHourPct = 80, weeklyPct = 80, now }) {
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify([
        {
          id: 'test::gemini-5h',
          active: true,
          lastAt: now - 60_000,
          resetTimeMs: now + 3_600_000,
          checkpoints: [{ atMs: now - 60_000, fraction: fiveHourPct / 100 }]
        },
        {
          id: 'test::gemini-weekly',
          active: true,
          lastAt: now - 60_000,
          resetTimeMs: now + 86_400_000,
          checkpoints: [{ atMs: now - 60_000, fraction: weeklyPct / 100 }]
        }
      ]), 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('relay 客观水位评估：默认质量优先阈值（300K / 末项 380K / 1 压缩 / 35 workers）与增量压缩计数', () => {
  const env = createRelayFixtureEnv();
  try {
    const now = 1_765_000_000_000;
    const convId = 'c-relay-eval-1';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 未初始化接力计划的普通会话（如 Dhs-Con）保持完全不触发
    const unbound = evaluateRelayReadiness(convId, { ...env, now });
    assert.equal(unbound.active, false);
    assert.equal(unbound.shouldRelay, false);

    // 初始化 P0 -> P1 -> P2 三阶段接力计划
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '离线调度',
      charterFiles: ['docs/00-总方案.md', 'docs/20-规程.md'],
      stages: ['P0:底座', 'P1:核心', 'P2:收口'],
      conversationId: convId,
      dataDir: env.dataDir,
      now
    });

    // 1) 260K、0 压缩、热缓存、5 workers -> 均未触红线，应留在当前热缓存继续
    env.setConvGen(convId, { ctxTokens: 260_000, lastRequestMs: now - 60_000 });
    env.writeTranscript(convId, [{ type: 'PLANNER_RESPONSE', content: 'ok' }]);
    const healthy = evaluateRelayReadiness(convId, { ...env, now });
    assert.equal(healthy.active, true);
    assert.equal(healthy.shouldRelay, false);

    // 2) 达 300K 预防换棒水位（剩余 3 项 >= 2）-> 触发换棒红线
    env.setConvGen(convId, { ctxTokens: 305_000, lastRequestMs: now - 60_000 });
    const hitCtx = evaluateRelayReadiness(convId, { ...env, now });
    assert.equal(hitCtx.shouldRelay, true);
    assert.match(hitCtx.reasons.join(' '), /预防换棒水位/);

    // 3) 增量 CHECKPOINT 扫描验证：写入 1 条 CHECKPOINT，即便上下文已降到 60K 也触发质量红线
    env.setConvGen(convId, { ctxTokens: 60_000, lastRequestMs: now - 60_000 });
    env.writeTranscript(convId, [
      { type: 'PLANNER_RESPONSE', content: 'step1' },
      { type: 'CHECKPOINT', content: '# Resuming from a compaction' },
      { type: 'PLANNER_RESPONSE', content: 'step2' }
    ]);
    assert.equal(countTranscriptCompactions(convId, { ...env, now: now + 100 }), 1);
    // 再次读取命中缓存，且追加第 2 条 CHECKPOINT 增量正确递增
    const hitComp = evaluateRelayReadiness(convId, { ...env, now: now + 200 });
    assert.equal(hitComp.shouldRelay, true);
    assert.match(hitComp.reasons.join(' '), /上下文压缩/);

    // 4) 仅剩最后 1 项且 0 压缩时的末项质量保护上限（280K）：
    //    清空压缩记录，完成 P0、P1 仅剩 P2
    markRelayStageCompleted({ workspaceRoot: env.workspaceRoot, stageId: 'P0', baselineCommit: 'aaa1111', conversationId: convId, dataDir: env.dataDir, now: now + 300 });
    markRelayStageCompleted({ workspaceRoot: env.workspaceRoot, stageId: 'P1', baselineCommit: 'bbb2222', conversationId: convId, dataDir: env.dataDir, now: now + 400 });
    const convFinal = 'c-relay-final-check';
    env.addConv(convFinal);
    const st = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    st.activeConversationId = convFinal;
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'relay-state.json'), JSON.stringify(st, null, 2), 'utf8');
    bindRelayConversation(convFinal, env.workspaceRoot, { dataDir: env.dataDir, now: now + 500 });

    // 340K（高于 300K 但低于 380K 末项上限）且 0 压缩 -> 末项冲刺豁免，直接留在热缓存收官
    env.setConvGen(convFinal, { ctxTokens: 340_000, lastRequestMs: now - 60_000 });
    const finalExempt = evaluateRelayReadiness(convFinal, { ...env, now: now + 500 });
    assert.equal(finalExempt.isFinalItem, true);
    assert.equal(finalExempt.shouldRelay, false);

    // 385K（>= 380K 末项质量保护上限）-> 即便只剩最后 1 项也换棒保终审质量
    env.setConvGen(convFinal, { ctxTokens: 385_000, lastRequestMs: now - 60_000 });
    const finalMustRelay = evaluateRelayReadiness(convFinal, { ...env, now: now + 600 });
    assert.equal(finalMustRelay.isFinalItem, true);
    assert.equal(finalMustRelay.shouldRelay, true);
    assert.match(finalMustRelay.reasons.join(' '), /末项质量保护上限/);

    // 5) 蜂群业务 worker >= 35 触发（自动排除 coordinator / monitor / narrator）
    const convWorkers = 'c-relay-workers';
    env.addConv(convWorkers);
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '蜂群规模测试',
      stages: ['S1:一', 'S2:二'],
      conversationId: convWorkers,
      dataDir: env.dataDir,
      now: now + 700
    });
    env.setConvGen(convWorkers, { ctxTokens: 100_000, lastRequestMs: now - 30_000 });
    const members = {
      coordinator: { role: 'coordinator', killed: false },
      monitor: { role: 'worker', killed: false },
      narrator: { role: 'worker', killed: false }
    };
    for (let i = 1; i <= 34; i += 1) members[`w-${i}`] = { role: 'worker', killed: true };
    env.writeSwarmMembers(convWorkers, members);
    assert.equal(evaluateRelayReadiness(convWorkers, { ...env, now: now + 750 }).shouldRelay, false);
    members['w-35'] = { role: 'worker', killed: true };
    env.writeSwarmMembers(convWorkers, members);
    const hitWorkers = evaluateRelayReadiness(convWorkers, { ...env, now: now + 800 });
    assert.equal(hitWorkers.shouldRelay, true);
    assert.match(hitWorkers.reasons.join(' '), /业务 worker 35 个/);
  } finally {
    env.cleanup();
  }
});

for (const mode of ['concurrent', 'timeout', 'unconfirmed', 'wrong-project', 'nested-project', 'wrong-root', 'stopped']) {
  test('接力投递：' + mode + ' 不得二次创建或把未知状态写成已交棒', async t => {
    const env = createRelayFixtureEnv();
    t.after(env.cleanup);
    const conversationId = 'relay-before';
    env.addConv(conversationId);
    const { statePath } = initRelayState({ ...env, conversationId, stages: ['P1:合流', 'P2:验收'] });
    const response = payload => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
    let attempts = 0, confirmed = false;
    const handoff = () => executeRelayHandoff({ ...env, statePath, conversationId, projectId: 'synthetic', forceQuota: true,
      lsAddress: 'localhost:50000', csrfToken: 'fixture', sleepImpl: async () => {},
      gitInspector: () => ({ isGitRepo: true, headShort: 'abcd', dirtyFiles: [] }),
      fetchImpl: async url => {
        if (url.endsWith('/CreateConversation')) {
          attempts++;
          if (mode === 'timeout') throw new Error('timeout');
          if (mode === 'stopped') stopRelayChain({ statePath, dataDir: env.dataDir, hardStop: true });
          if (['nested-project', 'wrong-root'].includes(mode)) return response({ id: 'relay-after',
            metadata: { projectId: mode === 'nested-project' ? 'other' : 'synthetic', rootConversationId: mode === 'wrong-root' ? 'foreign' : 'relay-after' },
            state: { runState: 'RUN_STATE_RUNNING' } });
          return response({ conversation: { id: 'relay-after', projectId: mode === 'wrong-project' ? 'other' : 'synthetic',
            state: { runState: mode === 'unconfirmed' ? 'RUN_STATE_UNSPECIFIED' : 'RUN_STATE_RUNNING' } } });
        }
        return response({ id: 'relay-after', projectId: 'synthetic', state: { runState: confirmed ? 'RUN_STATE_IDLE' : 'RUN_STATE_UNKNOWN' } });
      } });
    const first = await Promise.all([handoff(), handoff()]);
    assert.equal(attempts, 1);
    if (mode === 'concurrent') assert.equal(first.filter(r => r.ok && !r.alreadySpawned).length, 1);
    else {
      assert.equal(first.filter(r => r.ok).length, 0);
      assert.equal(readRelayState(statePath).hopCount, 0);
      assert.equal(readRelayState(statePath).activeConversationId, conversationId);
      if (mode === 'unconfirmed') confirmed = true;
      const retry = await handoff();
      assert.equal(retry.ok, mode === 'unconfirmed');
      if (confirmed) assert.equal(readRelayState(statePath).activeConversationId, 'relay-after');
      assert.equal(attempts, 1);
    }
  });
}

test('接力投递：篡改工程待核编号不能把在途请求指向第三个会话', async t => {
  const env = createRelayFixtureEnv();
  t.after(env.cleanup);
  const { statePath } = initRelayState({ ...env, conversationId: 'before', stages: ['P1:交付'], conversationGroupId: 'group' });
  const calls = [];
  const handoff = () => executeRelayHandoff({ ...env, statePath, conversationId: 'before', projectId: 'fixture',
    lsAddress: 'localhost:50000', csrfToken: 'test', forceQuota: true, sleepImpl: async () => {},
    gitInspector: () => ({ isGitRepo: true, dirtyFiles: [] }),
    fetchImpl: async (url, init) => {
      const { conversationId } = JSON.parse(init.body);
      calls.push(conversationId);
      const id = conversationId || 'after';
      return { ok: true, status: 200, text: async () => JSON.stringify({ id,
        state: { runState: id === 'unexpected' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_UNSPECIFIED' } }) };
    } });
  assert.equal((await handoff()).ok, false);
  const ticket = readRelayState(statePath);
  ticket.pendingHandoff.toConversationId = 'unexpected';
  writeFileSync(statePath, JSON.stringify(ticket));
  assert.equal((await handoff()).ok, false);
  assert.ok(!calls.includes('unexpected'));
  assert.equal(calls.filter(id => id === 'after').length, 15, '确认前不归组');
});

test('executeRelayHandoff 确定性拉起全链路：安全门拦截、CreateConversation+GetConversation 确认、单调幂等锁与绑定迁移', async () => {
  const env = createRelayFixtureEnv();
  try {
    const now = 1_765_001_000_000;
    const conv1 = 'c-relay-hop-1';
    env.addConv(conv1);
    env.setConvGen(conv1, { modelName: 'gemini-4-neon-xhigh', ctxTokens: 250_000, lastRequestMs: now - 30_000 });
    env.setQuota({ fiveHourPct: 70, weeklyPct: 80, now });

    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '离线分析',
      charterFiles: ['docs/00-宪章.md'],
      stages: ['P0:底座', 'P1:核心'],
      tags: ['agv-sim'],
      conversationGroupId: 'grp-123',
      conversationId: conv1,
      dataDir: env.dataDir,
      now
    });
    markRelayStageCompleted({
      workspaceRoot: env.workspaceRoot,
      stageId: 'P0',
      baselineCommit: 'deadbeef',
      conversationId: conv1,
      dataDir: env.dataDir,
      now: now + 50
    });

    const cleanGit = () => ({ isGitRepo: true, branch: 'feat/test', headShort: 'deadbeef', dirtyFiles: [] });
    const dirtyGit = () => ({ isGitRepo: true, branch: 'feat/test', headShort: 'deadbeef', dirtyFiles: ['src/app.ts'] });

    // 1) 存在未退役活跃业务 worker -> 拒绝拉起
    env.writeSwarmMembers(conv1, {
      coordinator: { role: 'coordinator', killed: false },
      monitor: { role: 'worker', killed: false },
      'p0-worker': { role: 'worker', killed: false }
    });
    const blockedWorker = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      lsAddress: 'localhost:59099',
      csrfToken: 'tok',
      gitInspector: cleanGit,
      ...env,
      now: now + 100
    });
    assert.equal(blockedWorker.ok, false);
    assert.equal(blockedWorker.code, 'ACTIVE_WORKERS');

    // 退役业务 worker（保留 monitor 存活不受影响）
    env.writeSwarmMembers(conv1, {
      coordinator: { role: 'coordinator', killed: false },
      monitor: { role: 'worker', killed: false },
      'p0-worker': { role: 'worker', killed: true }
    });

    // 2) 工作区存在未提交代码改动 -> 拒绝拉起
    const blockedDirty = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      lsAddress: 'localhost:59099',
      csrfToken: 'tok',
      gitInspector: dirtyGit,
      ...env,
      now: now + 150
    });
    assert.equal(blockedDirty.ok, false);
    assert.equal(blockedDirty.code, 'DIRTY_WORKTREE');

    // 3) 低配额保护区 -> 拒绝拉起并指示回落 /handoff
    env.setQuota({ fiveHourPct: 4, weeklyPct: 80, now: now + 200 });
    const blockedQuota = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      lsAddress: 'localhost:59099',
      csrfToken: 'tok',
      gitInspector: cleanGit,
      ...env,
      now: now + 200
    });
    assert.equal(blockedQuota.ok, false);
    assert.equal(blockedQuota.code, 'LOW_QUOTA');
    assert.equal(blockedQuota.fallback, 'handoff');
    env.setQuota({ fiveHourPct: 75, weeklyPct: 80, now: now + 250 });

    // 4) 正常拉起：mock CreateConversation（首返 IDLE，随后 GetConversation 确认 RUNNING）+ UpdateConversation 分组
    const apiCalls = [];
    let getPollCount = 0;
    const mockFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      apiCalls.push({ url, body });
      if (url.endsWith('/CreateConversation')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            conversation: { id: 'c-relay-hop-2', state: { runState: 'RUN_STATE_UNSPECIFIED' } }
          })
        };
      }
      if (url.endsWith('/UpdateConversation')) {
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (url.endsWith('/GetConversation')) {
        getPollCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            id: 'c-relay-hop-2',
            state: { runState: 'RUN_STATE_RUNNING' }
          })
        };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const spawned = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      projectId: 'proj-abc',
      lsAddress: 'localhost:59099',
      csrfToken: 'tok-xyz',
      gitInspector: cleanGit,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      ...env,
      now: now + 300
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.alreadySpawned, false);
    assert.equal(spawned.conversationId, 'c-relay-hop-2');
    assert.equal(spawned.runState, 'RUN_STATE_RUNNING');
    assert.equal(spawned.model, 'gemini-4-neon-xhigh');
    assert.equal(getPollCount, 1);

    const createCall = apiCalls.find((c) => c.url.endsWith('/CreateConversation'));
    assert.equal(createCall.body.projectId, 'proj-abc');
    assert.equal(createCall.body.model, 'gemini-4-neon-xhigh');
    assert.ok(createCall.body.prompt[0].text.startsWith('/swarm '));
    assert.match(createCall.body.prompt[0].text, /docs\/00-宪章\.md/);
    assert.match(createCall.body.prompt[0].text, /deadbeef/);
    assert.ok(apiCalls.some((c) => c.url.endsWith('/UpdateConversation') && c.body.annotations.conversationGroupId === 'grp-123'));

    // 5) 单调防重幂等锁：同一源会话再次调用绝不重复调用 CreateConversation
    const callCountBefore = apiCalls.length;
    const secondCall = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      lsAddress: 'localhost:59099',
      csrfToken: 'tok-xyz',
      gitInspector: cleanGit,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      ...env,
      now: now + 400
    });
    assert.equal(secondCall.ok, true);
    assert.equal(secondCall.alreadySpawned, true);
    assert.equal(secondCall.conversationId, 'c-relay-hop-2');
    assert.equal(apiCalls.length, callCountBefore, '幂等锁命中时严禁再次请求 CreateConversation');

    // 验证状态已移交新会话、且审计日志写入 relay_session_spawned
    const updated = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    assert.equal(updated.activeConversationId, 'c-relay-hop-2');
    assert.equal(updated.hopCount, 1);
    assert.equal(updated.stages.find((s) => s.id === 'P1').status, 'in_progress');
    const spawnEvent = readEvents({ dataDir: env.dataDir }).find((e) => e.rule === 'relay_session_spawned');
    assert.ok(spawnEvent);
    assert.equal(spawnEvent.action, 'spawn');

    // 6) maxHops 上限拦截
    saveSettings({ modules: { quotaGuard: { sessionRelay: { maxHops: 1 } } } }, { dataDir: env.dataDir });
    const blockedMaxHops = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: 'c-relay-hop-2',
      lsAddress: 'localhost:59099',
      csrfToken: 'tok-xyz',
      gitInspector: cleanGit,
      fetchImpl: mockFetch,
      ...env,
      now: now + 500
    });
    assert.equal(blockedMaxHops.ok, false);
    assert.equal(blockedMaxHops.code, 'MAX_HOPS_REACHED');

    // 校验 buildRelayPrompt 纯文本不含非法绝对路径占位问题
    const promptPreview = buildRelayPrompt(updated, { targetStage: updated.stages[1], branch: 'main', baselineCommit: 'deadbeef' });
    assert.match(promptPreview, /complete-stage/);
    assert.match(promptPreview, /handoff/);
  } finally {
    env.cleanup();
  }
});

test('Hook 联动：PreInvocation 规则 11 去重换棒提醒 + Stop 防忘拉兜底与安全放行边界', () => {
  const env = createRelayFixtureEnv();
  try {
    const now = 1_765_002_000_000;
    const convId = 'c-relay-hook-root';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 70, weeklyPct: 80, now });
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '钩子联动测试',
      stages: ['P0:首段', 'P1:二段'],
      conversationId: convId,
      dataDir: env.dataDir,
      now
    });

    // 低于 300K -> PreInvocation 与 Stop 均完全静默放行
    env.setConvGen(convId, { ctxTokens: 260_000, lastRequestMs: now - 30_000 });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', { conversationId: convId, invocationNum: 1, lastUserInput: '继续' }, { ...env, now }),
      {}
    );
    assert.deepEqual(
      dispatchHookEvent('Stop', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '继续' }, { ...env, now }),
      {}
    );

    // 到达 310K -> PreInvocation 注入 1 次换棒提醒（严格无 metadata）
    env.setConvGen(convId, { ctxTokens: 310_000, lastRequestMs: now - 30_000 });
    const pre1 = dispatchHookEvent('PreInvocation', { conversationId: convId, invocationNum: 1, lastUserInput: '继续' }, { ...env, now: now + 100 });
    assert.equal(pre1.injectSteps?.length, 1);
    assert.deepEqual(Object.keys(pre1.injectSteps[0].systemMessage), ['systemMessage']);
    assert.match(pre1.injectSteps[0].systemMessage.systemMessage, /阶段接力换棒提醒/);
    assert.match(pre1.injectSteps[0].systemMessage.systemMessage, /relay-cli\.mjs/);

    // 同棒次重复调用 -> 去重静默不刷屏
    const pre2 = dispatchHookEvent('PreInvocation', { conversationId: convId, invocationNum: 2, lastUserInput: '继续' }, { ...env, now: now + 200 });
    assert.deepEqual(pre2, {});

    // 模拟 P0 已完成（还剩 P1/P2 且 >= 300K），且无在途 worker -> PreToolUse 硬闸阻断在老会话继续 swarm.add 开新实施 worker
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '硬闸测试',
      stages: ['P0:首段', 'P1:二段', 'P2:三段'],
      conversationId: convId,
      dataDir: env.dataDir,
      now: now + 220
    });
    markRelayStageCompleted({
      workspaceRoot: env.workspaceRoot,
      stageId: 'P0',
      baselineCommit: 'abc1234',
      conversationId: convId,
      dataDir: env.dataDir,
      now: now + 230
    });
    env.writeSwarmMembers(convId, {
      coordinator: { role: 'coordinator', killed: false },
      'p0-impl': { role: 'worker', killed: true }
    });
    const blockedNextPhase = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续下一阶段 #skip-plan',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'p1-worker', model: 'gemini-4-hydrogen-xhigh', brief: '做 P1' } }
    }, { ...env, now: now + 240 });
    assert.equal(blockedNextPhase.decision, 'deny');
    assert.match(blockedNextPhase.reason, /接力换棒硬闸/);

    // 收尾型角色（reviewer / fixer）与 #skip-relay 逃生口必须放行，不打断审改闭环
    const allowReviewer = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续 #skip-plan',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'p0-reviewer', model: 'gemini-4-neon-xhigh', brief: '审 P0' } }
    }, { ...env, now: now + 245 });
    assert.equal(allowReviewer.decision, 'allow');

    const allowEscape = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续 #skip-plan #skip-relay',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'p1-worker', model: 'gemini-4-hydrogen-xhigh', brief: '强行继续' } }
    }, { ...env, now: now + 250 });
    assert.equal(allowEscape.decision, 'allow');

    // buildRelayPrompt 在 swarm 模式下必须显式包含 native_swarm/SKILL.md 与 swarm_pane/SKILL.md 必读路径
    const promptSwarm = buildRelayPrompt(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')), {
      targetStage: { id: 'P1', title: '二段' },
      appDataDir: env.appDataDir
    });
    assert.match(promptSwarm, /native_swarm\/SKILL\.md/);
    assert.match(promptSwarm, /swarm_pane\/SKILL\.md/);

    // Stop 防忘拉兜底：若仍有活跃业务 worker -> 不拦
    env.writeSwarmMembers(convId, {
      coordinator: { role: 'coordinator', killed: false },
      'p0-impl': { role: 'worker', killed: false }
    });
    assert.deepEqual(
      dispatchHookEvent('Stop', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '继续' }, { ...env, now: now + 300 }),
      {}
    );

    // 全部业务 worker 退役后且有未完成阶段，直接想退出 -> Stop 兜底拦截一次
    env.writeSwarmMembers(convId, {
      coordinator: { role: 'coordinator', killed: false },
      'p0-impl': { role: 'worker', killed: true }
    });
    const stop1 = dispatchHookEvent('Stop', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '继续' }, { ...env, now: now + 400 });
    assert.equal(stop1.decision, 'continue');
    assert.match(stop1.reason, /防忘拉兜底/);

    // 第二次同阶段退出 -> 去重放行（防死循环）
    const stop2 = dispatchHookEvent('Stop', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '继续' }, { ...env, now: now + 500 });
    assert.deepEqual(stop2, {});

    // stopRelayChain 后彻底解除接力，后续不再触发
    stopRelayChain({ workspaceRoot: env.workspaceRoot, conversationId: convId, dataDir: env.dataDir, now: now + 600 });
    assert.equal(existsSync(join(env.workspaceRoot, '.tiangong', 'relay-state.json')), true);
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, false);
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', { conversationId: convId, invocationNum: 0, lastUserInput: '继续' }, { ...env, now: now + 700 }),
      {}
    );
  } finally {
    env.cleanup();
  }
});

test('relay 实机回归：未跟踪 .tiangong/ 目录下的状态文件不得触发 DIRTY_WORKTREE（git status -uall）', async () => {
  const { execFileSync } = await import('node:child_process');
  const env = createRelayFixtureEnv();
  try {
    execFileSync('git', ['-C', env.workspaceRoot, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', env.workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', env.workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    writeFileSync(join(env.workspaceRoot, 'a.txt'), 'ok\n', 'utf8');
    execFileSync('git', ['-C', env.workspaceRoot, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const convId = 'c-relay-uall';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now: 1_765_003_000_000 });
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: 'uall回归',
      stages: ['P1:一', 'P2:二'],
      conversationId: convId,
      dataDir: env.dataDir,
      now: 1_765_003_000_000
    });
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'swarm-blueprint.json'), '{"ok":true}\n', 'utf8');
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'execution-board.md'), '# board\n', 'utf8');

    const res = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      lsAddress: 'localhost:59999',
      csrfToken: 'tok',
      fetchImpl: async (url) => {
        if (url.endsWith('/CreateConversation')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ conversation: { id: 'c-next-uall', state: { runState: 'RUN_STATE_RUNNING' } } })
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
      ...env,
      now: 1_765_003_001_000
    });
    assert.equal(res.ok, true, `未跟踪 .tiangong/ 仅含状态文件时不得误报 DIRTY_WORKTREE，实际：${JSON.stringify(res)}`);
    assert.equal(res.conversationId, 'c-next-uall');

    // 若工作区额外出现真实未提交源码文件，则必须照常拦截 DIRTY_WORKTREE
    writeFileSync(join(env.workspaceRoot, 'dirty.js'), 'console.log(1);\n', 'utf8');
    const dirtyRes = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: 'c-next-uall',
      lsAddress: 'localhost:59999',
      csrfToken: 'tok',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      ...env,
      now: 1_765_003_002_000
    });
    assert.equal(dirtyRes.ok, false);
    assert.equal(dirtyRes.code, 'DIRTY_WORKTREE');
    assert.deepEqual(dirtyRes.dirtyFiles, ['dirty.js']);
  } finally {
    env.cleanup();
  }
});

test('relay v0.17 暗病回归: CLI 空 CONVERSATION_ID 自动回退 activeConversationId、多工作区绑定优先与 ENOBUFS/异常 Fail-Closed', async () => {
  const env = createRelayFixtureEnv();
  const now = 1_765_004_000_000;
  try {
    const convId = 'c-relay-cli-fallback';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.setConvGen(convId, { ctxTokens: 325_000, lastRequestMs: now - 10_000 });

    const initRes = initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: 'CLI空ID回退',
      stages: ['P1:阶段一', 'P2:阶段二'],
      conversationId: convId,
      dataDir: env.dataDir,
      now
    });

    // 1) 未传 conversationId（模拟 CLI 无环境变量）仍能采样 activeConversationId 的真实 ctxTokens 判定换棒
    const readinessEmptyConv = evaluateRelayReadiness('', {
      workspaceRoot: env.workspaceRoot,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      now: now + 100
    });
    assert.equal(readinessEmptyConv.active, true);
    assert.equal(readinessEmptyConv.shouldRelay, true);
    assert.equal(readinessEmptyConv.metrics.ctxTokens, 325_000);

    // 2) executeRelayHandoff 未传 conversationId 时，依然能查出 activeConversationId 下的在途 worker 并拦截 ACTIVE_WORKERS
    env.writeSwarmMembers(convId, { 'worker-a': { conversationId: 'w-active-1', killed: false } });
    const activeBlocked = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: '',
      lsAddress: 'localhost:59999',
      csrfToken: 'tok',
      gitInspector: () => ({ isGitRepo: true, branch: 'main', headShort: 'abc', dirtyFiles: [] }),
      ...env,
      now: now + 200
    });
    assert.equal(activeBlocked.ok, false);
    assert.equal(activeBlocked.code, 'ACTIVE_WORKERS');

    // 退役 worker 后首次 handoff（不传 conversationId）成功并写入 fromConversationId = activeConversationId，二次调用命中幂等锁
    env.writeSwarmMembers(convId, { 'worker-a': { conversationId: 'w-active-1', killed: true } });
    let spawnCount = 0;
    const mockFetch = async (url) => {
      if (url.endsWith('/CreateConversation')) {
        spawnCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ conversation: { id: 'c-relay-next-hop', state: { runState: 'RUN_STATE_RUNNING' } } })
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const hop1 = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: '',
      lsAddress: 'localhost:59999',
      csrfToken: 'tok',
      fetchImpl: mockFetch,
      gitInspector: () => ({ isGitRepo: true, branch: 'main', headShort: 'abc', dirtyFiles: [] }),
      ...env,
      now: now + 300
    });
    assert.equal(hop1.ok, true);
    assert.equal(hop1.alreadySpawned, false);
    assert.equal(spawnCount, 1);
    const savedState = readRelayState(initRes.statePath);
    assert.equal(savedState.hops[0].fromConversationId, convId);

    // 3) 多工作区场景：resolveRelayStatePath 优先当前会话已绑定路径，不误读 workspacePaths[0]
    const otherWs = join(env.root, 'other-ws');
    mkdirSync(join(otherWs, '.tiangong'), { recursive: true });
    writeFileSync(join(otherWs, '.tiangong', 'relay-state.json'), JSON.stringify({ version: 1, enabled: true, stages: [{ id: 'X', title: 'X' }] }), 'utf8');
    const resolvedPath = resolveRelayStatePath('c-relay-next-hop', {
      workspacePaths: [otherWs, env.workspaceRoot],
      dataDir: env.dataDir,
      now: now + 400
    });
    assert.equal(resolvedPath, initRes.statePath, '多工作区必须优先尊重当前会话绑定的接力状态文件');

    // 4) 空 activeConversationId 的 relay-state.json 不得通配误伤同仓库无关未绑定会话
    const wsEmpty = join(env.root, 'ws-empty-active');
    mkdirSync(wsEmpty, { recursive: true });
    initRelayState({
      workspaceRoot: wsEmpty,
      projectTitle: '无会话ID接力',
      stages: ['S1:一', 'S2:二'],
      conversationId: '',
      dataDir: env.dataDir,
      now: now + 450
    });
    const convUnrelated = 'c-unrelated-session';
    env.addConv(convUnrelated);
    env.setConvGen(convUnrelated, { ctxTokens: 350_000, lastRequestMs: now });
    const unrelatedEval = evaluateRelayReadiness(convUnrelated, {
      workspaceRoot: wsEmpty,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      now: now + 460
    });
    assert.equal(unrelatedEval.active, false);
    assert.equal(unrelatedEval.blockedBy, 'not_active_conversation');
  } finally {
    env.cleanup();
  }
});

test('relay acceptanceCriteria: 旧状态向后兼容、initRelayState 透传与接力开场白锚点渲染', async () => {
  const env = createRelayFixtureEnv();
  const now = 1_765_005_000_000;
  try {
    // 1) 旧格式 relay-state.json 缺 acceptanceCriteria -> sanitizeRelayState / readRelayState 向后兼容为 []
    const legacyStatePath = join(env.workspaceRoot, '.tiangong', 'legacy-relay-state.json');
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(legacyStatePath, JSON.stringify({
      version: 1,
      enabled: true,
      projectTitle: '旧接力任务',
      workspaceRoot: env.workspaceRoot,
      stages: [{ id: 'P1', title: '阶段一', status: 'in_progress' }, { id: 'P2', title: '阶段二', status: 'pending' }]
    }, null, 2), 'utf8');
    const legacyState = readRelayState(legacyStatePath);
    assert.ok(legacyState);
    assert.deepEqual(legacyState.acceptanceCriteria, []);
    assert.deepEqual(sanitizeRelayState({ projectTitle: 'x', stages: [] }).acceptanceCriteria, []);

    const legacyPrompt = buildRelayPrompt(legacyState, {
      targetStage: legacyState.stages[1],
      appDataDir: env.appDataDir
    });
    assert.equal(legacyPrompt.includes('【原始硬性验收锚点（严禁漂移或遗漏）】'), false);

    // 2) initRelayState 写入 acceptanceCriteria 并验证去重与接力开场白/真实 CreateConversation 透传
    const convId = 'c-relay-criteria-1';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    const criteria = [
      '保留全部旧版配置项零破坏兼容',
      '实机验证必须覆盖异常分支与幂等锁'
    ];
    const initRes = initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: '验收锚点透传测试',
      acceptanceCriteria: [`  ${criteria[0]}  `, criteria[1], criteria[0], ''],
      stages: ['P1:阶段一', 'P2:阶段二'],
      conversationId: convId,
      dataDir: env.dataDir,
      now
    });
    assert.deepEqual(initRes.state.acceptanceCriteria, criteria);
    assert.deepEqual(readRelayState(initRes.statePath).acceptanceCriteria, criteria);

    const promptWithCriteria = buildRelayPrompt(initRes.state, {
      targetStage: initRes.state.stages[1],
      branch: 'main',
      baselineCommit: 'faceb00c',
      appDataDir: env.appDataDir
    });
    assert.match(promptWithCriteria, /【原始硬性验收锚点（严禁漂移或遗漏）】/);
    for (const c of criteria) {
      assert.ok(promptWithCriteria.includes(`- [ ] ${c}`));
    }

    // executeRelayHandoff 发起 CreateConversation 时发送的 prompt 原样带出全部验收锚点
    let capturedPrompt = '';
    const handoffRes = await executeRelayHandoff({
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      lsAddress: 'localhost:59998',
      csrfToken: 'tok-criteria',
      gitInspector: () => ({ isGitRepo: true, branch: 'main', headShort: 'faceb00c', dirtyFiles: [] }),
      fetchImpl: async (url, opts) => {
        if (url.endsWith('/CreateConversation')) {
          const body = JSON.parse(opts.body);
          capturedPrompt = body.prompt?.[0]?.text || '';
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ conversation: { id: 'c-relay-criteria-2', state: { runState: 'RUN_STATE_RUNNING' } } })
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
      ...env,
      now: now + 100
    });
    assert.equal(handoffRes.ok, true);
    assert.match(capturedPrompt, /【原始硬性验收锚点（严禁漂移或遗漏）】/);
    for (const c of criteria) {
      assert.ok(capturedPrompt.includes(`- [ ] ${c}`));
    }

    // 3) R1 回归(m1): 非字符串脏元素不得被强转混入 acceptanceCriteria
    const dirtySanitized = sanitizeRelayState({
      projectTitle: 'm1',
      stages: [],
      acceptanceCriteria: ['valid', { a: 1 }, 123, true, null, undefined, '  ']
    });
    assert.deepEqual(dirtySanitized.acceptanceCriteria, ['valid']);
  } finally {
    env.cleanup();
  }
});
