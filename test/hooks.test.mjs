import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { isGitCommitCommand } from '../src/modules/quota-guard/daily-review-guard.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import { readRoutingStats } from '../src/core/routing-stats.mjs';
import { markStateKey } from '../src/core/state.mjs';
import { initBlueprint } from '../src/core/blueprint.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

function createFixtureEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-hooks-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'plugin_data', 'tiangong'), { recursive: true });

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
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addChild(childId, agentName, parentId, killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', lastModified = '2026-11-27 12:00:00') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
        childId, agentName, parentId, killed, status, lastModified
      );
      db.close();
    },
    setConvGen(convId, { modelName, ctxTokens, lastRequestMs }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        buildGenMetadataBlob({ modelName, inputTokens: 10000, cacheReadTokens: Math.max(0, ctxTokens - 10000), stepIndex: 5 })
      );
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(5, buildStepMetadataBlob(lastRequestMs));
      db.close();
    },
    setConvHistory(convId, items) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      for (const item of items) {
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
          item.idx,
          buildGenMetadataBlob({
            modelName: item.modelName,
            inputTokens: item.inputTokens ?? 10000,
            cacheReadTokens: item.cacheReadTokens ?? Math.max(0, (item.ctxTokens || 0) - 10000),
            stepIndex: item.stepIndex
          })
        );
        if (item.stepIndex !== undefined && item.requestMs !== undefined) {
          db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?)').run(
            item.stepIndex,
            buildStepMetadataBlob(item.requestMs)
          );
        }
      }
      db.close();
    },
    setQuota({ fiveHourPct = null, fiveHourAgeMin = 1, fiveHourReset = 1800000000000, weeklyPct = null, weeklyAgeMin = 1, weeklyReset = 1800500000000, now }) {
      const items = [];
      if (fiveHourPct !== null) {
        items.push({
          id: 'test::gemini-5h',
          active: true,
          lastAt: now - fiveHourAgeMin * 60000,
          resetTimeMs: fiveHourReset,
          checkpoints: [{ atMs: now - fiveHourAgeMin * 60000, fraction: fiveHourPct / 100 }]
        });
      }
      if (weeklyPct !== null) {
        items.push({
          id: 'test::gemini-weekly',
          active: true,
          lastAt: now - weeklyAgeMin * 60000,
          resetTimeMs: weeklyReset,
          checkpoints: [{ atMs: now - weeklyAgeMin * 60000, fraction: weeklyPct / 100 }]
        });
      }
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify(items), 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('PreInvocation 按需配置注入: 取消 SessionStart 全局广播、仅 /swarm 或活跃 Swarm 按指纹注入且严格无 metadata', () => {
  const env = createFixtureEnv();
  const now = 1_795_700_000_000;
  try {
    saveSettings({
      modules: { quotaGuard: { modelRouting: { roles: { l2Worker: 'gemini-4-carbon-high' } } } }
    }, { dataDir: env.dataDir });

    // 1. SessionStart 钩子已移除，直接调用返回空对象
    assert.deepEqual(dispatchHookEvent('SessionStart', { conversationId: 'c-legacy' }, { ...env, now }), {});

    // 2. 普通单会话（默认实机验证开启）完全静默，不注入任何配置表
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-plain',
        invocationNum: 0,
        lastUserInput: '帮我查一下这个报错原因'
      }, { ...env, now }),
      {}
    );

    // 3. 反引号内提及 `/swarm`（讨论规则）不误触发注入
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-plain',
        invocationNum: 0,
        lastUserInput: '文档里写的 `/swarm` 是怎么工作的？'
      }, { ...env, now }),
      {}
    );

    // 4. 显式发起 /swarm 时，在当轮模型推理前精准注入 1 条纯 systemMessage（严格无 metadata）
    const out = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-swarm-1',
      invocationNum: 0,
      lastUserInput: '/swarm 并行重构两个模块'
    }, { ...env, now });
    assert.equal(out.injectSteps.length, 1);
    const step = out.injectSteps[0];
    assert.ok(step.systemMessage?.systemMessage.includes('gemini-4-carbon-high'));
    assert.equal('metadata' in step.systemMessage, false, 'systemMessage 严禁携带 metadata 字段');

    // 5. 同会话后续轮次配置未变化，去重不再重复注入
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-swarm-1',
        invocationNum: 0,
        lastUserInput: '/swarm 继续下一波'
      }, { ...env, now: now + 1000 }),
      {}
    );

    // 6. 会话中途在面板修改角色模型，配表指纹变化后自动补推 1 次最新配表
    saveSettings({
      modules: { quotaGuard: { modelRouting: { roles: { l2Worker: 'gemini-4-hydrogen-xhigh' } } } }
    }, { dataDir: env.dataDir });
    const updatedOut = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-swarm-1',
      invocationNum: 0,
      lastUserInput: '/swarm 用新配置继续'
    }, { ...env, now: now + 2000 });
    assert.equal(updatedOut.injectSteps.length, 1);
    assert.ok(updatedOut.injectSteps[0].systemMessage?.systemMessage.includes('gemini-4-hydrogen-xhigh'));

    // 7. 已有活跃 Swarm 会话（未再次敲 /swarm）首次也会自动注入 1 次
    env.addChild('w-active-1', 'l2-worker', 'c-swarm-tree', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const treeOut = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-swarm-tree',
      invocationNum: 0,
      lastUserInput: '继续推进'
    }, { ...env, now });
    assert.equal(treeOut.injectSteps.length, 1);
    assert.ok(treeOut.injectSteps[0].systemMessage?.systemMessage.includes('天工实时配置表'));

    // 8. 非 Swarm 子代理（research / monitor）绝不注入 Swarm 配表
    env.addChild('c-sub-research', 'research', 'c-swarm-tree', 0, 'CASCADE_RUN_STATUS_RUNNING');
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-sub-research',
        invocationNum: 0,
        lastUserInput: '/swarm 子代理不应收到配表'
      }, { ...env, now }),
      {}
    );
    env.addChild('c-sub-mon', 'monitor', 'c-swarm-tree', 0, 'CASCADE_RUN_STATUS_RUNNING');
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-sub-mon',
        invocationNum: 0,
        lastUserInput: '/swarm monitor 不应收到配表'
      }, { ...env, now }),
      {}
    );

    // 9. 总开关关闭时返回空对象
    saveSettings({ enabled: false }, { dataDir: env.dataDir });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-disabled',
        invocationNum: 0,
        lastUserInput: '/swarm 不会触发'
      }, { ...env, now }),
      {}
    );
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(swarm.model): 规则 1 禁 3P + #allow-3p、规则 2 同模型防二次清缓存、规则 3 大上下文保护', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    // 规则 1：禁 3P
    const deny3p = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-1',
      lastUserInput: '继续跑',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'claude-opus-5-5-high' } }
    }, { ...env, now });
    assert.equal(deny3p.decision, 'deny');
    assert.match(deny3p.reason, /安全自动收尾|execution-board/);

    // #allow-3p 逃生口放行（PreToolUse 放行必须显式返回 decision: "allow"）
    const allow3p = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-1',
      lastUserInput: '本次允许用一下 #allow-3p',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'claude-opus-5-5-high' } }
    }, { ...env, now });
    assert.deepEqual(allow3p, { decision: 'allow' });

    // #allow-3p 在大上下文（>=150K）会话中切换 3P 不应被规则 3 再次拦死；#force 亦可放行规则 3
    env.setConvGen('c-1', { modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 200000, lastRequestMs: now - 60000 });
    const allow3pLarge = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-1',
      lastUserInput: '紧急切 3P #allow-3p',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'claude-opus-5-5-high' } }
    }, { ...env, now });
    assert.deepEqual(allow3pLarge, { decision: 'allow' });

    const forceLarge = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-1',
      lastUserInput: '确认强切 #force',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.deepEqual(forceLarge, { decision: 'allow' });

    // monitor 锁定同样作用于 swarm.model（禁止将 monitor_1 切往高价模型）
    const lockMonSwitch = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-1',
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'monitor_1', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    assert.equal(lockMonSwitch.decision, 'deny');
    assert.match(lockMonSwitch.reason, /monitor 模型锁定/);

    // 规则 2：同模型重复切换（含显示名 vs ID 以及 -tiered-）
    env.setConvGen('c-dup', { modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 250000, lastRequestMs: now - 60000 });
    const denyDup = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-dup',
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    assert.equal(denyDup.decision, 'deny');
    assert.match(denyDup.reason, /二次清缓存/);

    // 规则 3：大上下文 (>=150K) 原地切不同模型 -> deny / force_ask
    env.addChild('w-large', 'worker-a', 'c-dup', 0);
    env.setConvGen('w-large', { modelName: 'Gemini 4 Hydrogen (High)', ctxTokens: 180000, lastRequestMs: now - 60000 });
    const denyLarge = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-dup',
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'worker-a', model: 'gemini-4-neon-high' } }
    }, { ...env, now });
    assert.equal(denyLarge.decision, 'deny');

    saveSettings({
      modules: { quotaGuard: { cacheProtection: { largeCtxSwitchAction: 'force_ask' } } }
    }, { dataDir: env.dataDir });
    const askLarge = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-dup',
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'worker-a', model: 'gemini-4-neon-high' } }
    }, { ...env, now });
    assert.equal(askLarge.decision, 'force_ask');

    // 小上下文 (<150K) 切换不同模型放行
    env.setConvGen('w-large', { modelName: 'Gemini 4 Hydrogen (High)', ctxTokens: 60000, lastRequestMs: now - 60000 });
    const okSmall = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-dup',
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'worker-a', model: 'gemini-4-neon-high' } }
    }, { ...env, now });
    assert.deepEqual(okSmall, { decision: 'allow' });
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(swarm.add & invoke_subagent): 规则 4 禁 3P、规则 5 低配额只收不发、规则 6 monitor 锁定、规则 7 显式模型与 research 降档', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    // 规则 4：禁 3P 建 worker
    const r4 = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-add',
      lastUserInput: '开始',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', model: 'gpt-5-high' } }
    }, { ...env, now });
    assert.equal(r4.decision, 'deny');

    // 规则 5：活跃 Swarm 5h=4.5% 禁止新派工；单会话（仅内置 research 子代理）在 4.5% 不阻断
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 50, now });
    env.addChild('sub-res', 'research', 'c-single', 0);
    const singleAt45 = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-single',
      lastUserInput: '干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.deepEqual(singleAt45, { decision: 'allow' });

    env.addChild('w-alive', 's4-api', 'c-swarm', 0);
    const swarmAt45 = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w2', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.equal(swarmAt45.decision, 'deny');
    assert.match(swarmAt45.reason, /只收不发/);

    // #continue 放行
    const swarmCont = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '硬着头皮跑完 #continue',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w2', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.deepEqual(swarmCont, { decision: 'allow' });

    // 采样过期时 Fail-Open 放行
    env.setQuota({ fiveHourPct: 2.0, fiveHourAgeMin: 30, weeklyPct: 1.0, weeklyAgeMin: 30, now });
    const stalePass = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w2', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.deepEqual(stalePass, { decision: 'allow' });

    // 规则 6：monitor 自动 overwrite 为 gemini-4-hydrogen-low
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    const mon = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '开 monitor',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    assert.equal(mon.decision, 'allow');
    assert.deepEqual(mon.overwrite, { model: 'gemini-4-hydrogen-low' });

    // 规则 7：未传 model 时默认 deny 并附配置表；开启 autoFillModelByRoleName 后按名补填
    const noModel = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '开审查',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'review-core' } }
    }, { ...env, now });
    assert.equal(noModel.decision, 'deny');
    assert.match(noModel.reason, /天工实时配置表/);

    saveSettings({
      modules: { quotaGuard: { modelRouting: { autoFillModelByRoleName: true } } }
    }, { dataDir: env.dataDir });
    const autoFilled = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '开审查',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'review-core' } }
    }, { ...env, now });
    assert.equal(autoFilled.decision, 'allow');
    assert.deepEqual(autoFilled.overwrite, { model: 'gemini-4-neon-xhigh' });

    // 规则 7：传 auto / inherit / default 均视作未显式声明模型，且 fixtures 不会被误判为 fixer
    const inheritBypass = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '开夹具',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'fixtures', model: 'inherit' } }
    }, { ...env, now });
    assert.equal(inheritBypass.decision, 'deny');

    const autoBypass = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      lastUserInput: '开普通切片',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'visualizer', model: 'auto' } }
    }, { ...env, now });
    assert.equal(autoBypass.decision, 'deny');

    // invoke_subagent: research 自动降档 flash（使用大驼峰 Model）
    const subRes = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Search', Prompt: 'find X' } }
    }, { ...env, now });
    assert.equal(subRes.decision, 'allow');
    assert.deepEqual(subRes.overwrite, { Model: 'flash' });

    const subExplicit = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro', Role: 'Deep', Prompt: 'find Y' } }
    }, { ...env, now });
    assert.deepEqual(subExplicit, { decision: 'allow' });

    const subBrowser = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'UI Check', Prompt: 'open' } }
    }, { ...env, now });
    assert.deepEqual(subBrowser, { decision: 'allow' });

    // 总开关关闭时 PreToolUse 必须返回 { decision: "allow" } 防止客户端按空 reason deny
    saveSettings({ enabled: false }, { dataDir: env.dataDir });
    const disabledAllow = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-swarm',
      toolCall: { name: 'swarm', args: { action: 'status' } }
    }, { ...env, now });
    assert.deepEqual(disabledAllow, { decision: 'allow' });
  } finally {
    env.cleanup();
  }
});

test('PreInvocation: 规则 8 首轮冷启动熔断 + #force 与规则 9 双档低配额自动收尾去重 + #continue', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    // 规则 8：invocationNum === 0 + ctx>=150K + 闲置>60m -> 默认 warn，配置 terminate 时硬熔断
    env.setConvGen('c-cold', { modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 200000, lastRequestMs: now - 90 * 60000 });
    const defaultIdleWarn = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(defaultIdleWarn.terminationBehavior, undefined);
    assert.match(defaultIdleWarn.injectSteps[0].systemMessage.systemMessage, /200K/);

    saveSettings({
      modules: { quotaGuard: { cacheProtection: { coldStartIdleAction: 'terminate' } } }
    }, { dataDir: env.dataDir });
    const brokeIdle = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(brokeIdle.terminationBehavior, 'terminate');
    assert.match(brokeIdle.injectSteps[0].errorMessage.userMessage, /200K/);
    assert.match(brokeIdle.injectSteps[0].errorMessage.userMessage, /#force/);

    // 工具循环中途（invocationNum === 1）或缺失 invocationNum 时绝不触发熔断
    const midLoop = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 1,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.deepEqual(midLoop, {});

    const missingInvNum = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.deepEqual(missingInvNum, {});

    // #force 放行
    const forced = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '我就想继续#force'
    }, { ...env, now });
    assert.deepEqual(forced, {});

    // 闲置短但模型变更触发熔断；同模型含 -tiered- 放行
    env.setConvGen('c-cold', { modelName: 'Gemini 4 Hydrogen (High)', ctxTokens: 160000, lastRequestMs: now - 5 * 60000 });
    const sameTiered = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-tiered-high',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.deepEqual(sameTiered, {});

    const diffModel = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-cold',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(diffModel.terminationBehavior, 'terminate');
    assert.match(diffModel.injectSteps[0].errorMessage.userMessage, /首次切入/);

    // Orchestrator ≥150K 双模型正常交替（历史中已有目标模型且未超时）-> 放行
    env.setConvHistory('c-orch-ok', [
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 170000, stepIndex: 10, requestMs: now - 5 * 60000 },
      { idx: 2, modelName: 'Gemini 4 Hydrogen (XHigh)', ctxTokens: 185000, stepIndex: 14, requestMs: now - 1 * 60000 }
    ]);
    const orchBackToNeon = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-orch-ok',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.deepEqual(orchBackToNeon, {}, 'Orchestrator 双模型未超时交替回切应放行');

    // Orchestrator 单边跑超 coldStartIdleMinutes 后回切另一侧 -> 精准熔断
    env.setConvHistory('c-orch-ttl', [
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 165000, stepIndex: 10, requestMs: now - 75 * 60000 },
      { idx: 2, modelName: 'Gemini 4 Hydrogen (XHigh)', ctxTokens: 195000, stepIndex: 20, requestMs: now - 2 * 60000 }
    ]);
    const orchExpired = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-orch-ttl',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(orchExpired.terminationBehavior, 'terminate');
    assert.match(orchExpired.injectSteps[0].errorMessage.userMessage, /目标模型/);
    assert.match(orchExpired.injectSteps[0].errorMessage.userMessage, /75 分钟/);

    // 规则 9：单会话 5h=4% 不触发；5h=3% 一次性强收尾（无 metadata），二次去重
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 40, now });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-single',
      invocationNum: 0,
      lastUserInput: '干活'
    }, { ...env, now }), {});

    env.setQuota({ fiveHourPct: 2.8, weeklyPct: 40, fiveHourReset: 1900000000000, now });
    const singleHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-single',
      invocationNum: 0,
      lastUserInput: '干活'
    }, { ...env, now });
    assert.equal(singleHard.injectSteps.length, 1);
    assert.equal('metadata' in singleHard.injectSteps[0].systemMessage, false);
    assert.match(singleHard.injectSteps[0].systemMessage.systemMessage, /强收尾/);

    // 同重置周期去重
    const singleDup = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-single',
      invocationNum: 1,
      lastUserInput: '干活'
    }, { ...env, now });
    assert.deepEqual(singleDup, {});

    // 活跃 Swarm：5h=4.9% 软冻结 -> 5h=2.5% 强收尾；带 #continue 跳过
    env.addChild('w-s1', 's5-worker', 'c-q-swarm', 0);
    env.setQuota({ fiveHourPct: 4.9, weeklyPct: 40, fiveHourReset: 1900000000000, now });
    const skipCont = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-swarm',
      invocationNum: 0,
      lastUserInput: '跳过 #continue'
    }, { ...env, now });
    // #continue 跳过低配额软冻结；活跃 Swarm 首次 PreInvocation 仅按需补发 1 次 Swarm 配表
    const skipContText = (skipCont.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
    assert.equal(/只收不发|强收尾/.test(skipContText), false);
    assert.match(skipContText, /天工实时配置表/);

    const swarmSoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-swarm',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.match(swarmSoft.injectSteps[0].systemMessage.systemMessage, /只收不发/);
    assert.equal('metadata' in swarmSoft.injectSteps[0].systemMessage, false);

    // 降至 2.5% 升级强收尾
    env.setQuota({ fiveHourPct: 2.5, weeklyPct: 40, fiveHourReset: 1900000000000, now });
    const swarmHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-swarm',
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.match(swarmHard.injectSteps[0].systemMessage.systemMessage, /强收尾/);

    // 跨窗口强收尾去重：先因周限额 <=2% 触发强收尾，几分钟后 5h 也跌破 3%（不同 resetTimeMs）不应重复注入
    env.setQuota({ fiveHourPct: 10, weeklyPct: 1.5, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now });
    const weeklyFirst = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-cross',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(weeklyFirst.injectSteps.length, 1);

    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 1.5, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now: now + 120000 });
    const fiveHourSecond = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-q-cross',
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 120000 });
    assert.deepEqual(fiveHourSecond, {});

    // 确认事件日志已记录
    assert.ok(readEvents({ dataDir: env.dataDir }).length >= 4);
  } finally {
    env.cleanup();
  }
});

test('Stop: 未审查防偷懒兜底、三重防死循环、内置子代理/低配额/#skip-review 豁免', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 仅有内置 research 与 monitor -> 不拦截
    env.addChild('r1', 'research', 'c-stop-clean', 0);
    env.addChild('m1', 'monitor', 'c-stop-clean', 0);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-clean',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now }), {});

    // 派出过实施 worker 且无 review -> 首次提醒 continue
    env.addChild('w1', 's4-impl', 'c-stop-miss', 1);
    const first = dispatchHookEvent('Stop', {
      conversationId: 'c-stop-miss',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /审改闭环门禁/);

    // 模拟 Antigravity 2.31 实测行为：continuationActive 仍为 false 但 executionNum=1 -> 绝不二次拦截
    const secondByExec = dispatchHookEvent('Stop', {
      conversationId: 'c-stop-miss',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 1,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(secondByExec, {});

    // 即使 executionNum=0 再次触发，持久化去重键也绝不二次拦截
    const secondByDedupe = dispatchHookEvent('Stop', {
      conversationId: 'c-stop-miss',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(secondByDedupe, {});

    // continuationActive: true -> 不拦截
    env.addChild('w2', 's4-impl', 'c-stop-cont', 1);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-cont',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now }), {});

    // #skip-review -> 不拦截
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-cont',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '纯调研 #skip-review'
    }, { ...env, now }), {});

    // 已有 review 成员 -> 不拦截
    env.addChild('w3', 's4-impl', 'c-stop-reviewed', 1);
    env.addChild('rv1', 'code-reviewer', 'c-stop-reviewed', 1);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-reviewed',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now }), {});

    // 低配额强收尾态与 Swarm 5% 软冻结（只收不发）态下均应避让 Stop 门禁，避免与规则 5 矛盾
    env.addChild('w4', 's4-impl', 'c-stop-lowq', 0);
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 50, now });
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-lowq',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now }), {});

    // executionNum 为非法 NaN 时 Fail-Open 绝不循环
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-stop-lowq',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 'not-a-number',
      lastUserInput: '完成'
    }, { ...env, now }), {});
  } finally {
    env.cleanup();
  }
});

test('CLI dispatch & hooks.json 启动器 Fail-Open：无关 CWD 正确解析且坏 stdin 永不非零退出', () => {
  const resPreInv = spawnSync(process.execPath, ['dist/hook-dispatch.mjs', 'PreInvocation'], {
    input: '{invalid-json-payload',
    encoding: 'utf8'
  });
  assert.equal(resPreInv.status, 0);
  assert.equal(resPreInv.stdout.trim(), '{}');

  // PreToolUse 坏 stdin 必须显式返回 {"decision":"allow"}，不能输出 {}
  const resPreTool = spawnSync(process.execPath, ['dist/hook-dispatch.mjs', 'PreToolUse'], {
    input: '{invalid-json-payload',
    encoding: 'utf8'
  });
  assert.equal(resPreTool.status, 0);
  assert.deepEqual(JSON.parse(resPreTool.stdout.trim()), { decision: 'allow' });

  // 从与插件完全无关的临时目录执行 hooks.json 里的真实 PreToolUse 命令（带 PLUGIN_ROOT）
  const hooksJson = JSON.parse(readFileSync('hooks.json', 'utf8'));
  const preToolCmd = hooksJson.tiangong.PreToolUse[0].hooks[0].command;
  const foreignCwd = mkdtempSync(join(tmpdir(), 'tg-foreign-cwd-'));
  try {
    const repoRoot = resolve('.');
    // 送达钩子单独选择编译方式，两种失败情况都要用分发的完整命令验证。
    for (const pluginRoot of [repoRoot, join(foreignCwd, 'missing')]) {
      const preInvocation = spawnSync(hooksJson.tiangong.PreInvocation[0].command, {
        cwd: foreignCwd,
        shell: true,
        env: {
          ...process.env,
          AGY_PLUGIN_ROOT: '',
          GEMINI_HOME: '',
          USERPROFILE: foreignCwd,
          HOME: foreignCwd,
          PLUGIN_ROOT: pluginRoot,
          PLUGIN_DATA: foreignCwd
        },
        input: '{invalid-json-payload',
        encoding: 'utf8'
      });
      assert.equal(preInvocation.status, 0);
      assert.deepEqual(JSON.parse(preInvocation.stdout), {});
    }
    const fromForeign = spawnSync(preToolCmd, {
      cwd: foreignCwd,
      shell: true,
      env: { ...process.env, PLUGIN_ROOT: repoRoot, PLUGIN_DATA: foreignCwd },
      input: JSON.stringify({
        conversationId: 'c-foreign',
        toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', model: 'claude-opus-5-5-high' } }
      }),
      encoding: 'utf8'
    });
    assert.equal(fromForeign.status, 0);
    assert.equal(JSON.parse(fromForeign.stdout.trim()).decision, 'deny');

    // 当所有候选目录都不含插件时，PreToolUse 启动器必须 Fail-Open 输出 {"decision":"allow"}
    const noPlugin = spawnSync(preToolCmd, {
      cwd: foreignCwd,
      shell: true,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        USERPROFILE: foreignCwd,
        HOME: foreignCwd,
        PLUGIN_ROOT: join(foreignCwd, 'missing'),
        PLUGIN_DATA: foreignCwd
      },
      input: '{}',
      encoding: 'utf8'
    });
    assert.equal(noPlugin.status, 0);
    assert.deepEqual(JSON.parse(noPlugin.stdout.trim()), { decision: 'allow' });

    // 验证 hooks.json PreToolUse 匹配器精确锚定覆盖 swarm、invoke_subagent、run_workflow、run_command 与编辑工具（行为条件提醒）
    const matcherRe = new RegExp(hooksJson.tiangong.PreToolUse[0].matcher);
    assert.equal(matcherRe.test('swarm'), true);
    assert.equal(matcherRe.test('invoke_subagent'), true);
    assert.equal(matcherRe.test('run_workflow'), true);
    assert.equal(matcherRe.test('run_command'), true);
    assert.equal(matcherRe.test('edit_file'), true);
    assert.equal(matcherRe.test('write_file'), true);
    assert.equal(matcherRe.test('read_file'), false, '读取类工具不挂钩子（调用量最大，且不涉及先回答再动手）');
    assert.equal(matcherRe.test('my_swarm_status'), false);
    assert.equal(matcherRe.test('run_workflow_helper'), false);
    assert.equal(matcherRe.test('run_command_extra'), false);
    assert.equal(matcherRe.test('edit_file_batch'), false);
  } finally {
    rmSync(foreignCwd, { recursive: true, force: true });
  }
});

test('全链路低配额收尾：子代理与工作流禁新派、主会话汇总含新会话提醒、子会话分级刹车与自定义子代理 Stop 解耦', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    // 1. 配额充足时调用自定义子代理 db-migrator -> 放行并完成类型登记，不触发 Swarm 未审查 Stop 门禁
    env.setQuota({ fiveHourPct: 60, weeklyPct: 80, now });
    const allowCustomSub = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-custom',
      lastUserInput: '跑自定义迁移分析',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'db-migrator', Role: 'DB Migrator', Prompt: 'check' } }
    }, { ...env, now });
    assert.deepEqual(allowCustomSub, { decision: 'allow' });

    env.addChild('sub-custom-1', 'db-migrator', 'c-root-custom', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const stopNotSwarm = dispatchHookEvent('Stop', {
      conversationId: 'c-root-custom',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(stopNotSwarm, {}, '已登记的自定义子代理绝不能被误判为未审查 Swarm worker');

    // 2. 活跃运行中子代理存在时，5h=4.6% 触发多代理只收不发：拦截新派 invoke_subagent 与 run_workflow，#continue 可放行
    env.setQuota({ fiveHourPct: 4.6, weeklyPct: 50, fiveHourReset: now + 3600000, now });
    const denySub = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-custom',
      lastUserInput: '再派一个子代理',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Search', Prompt: 'scan' } }
    }, { ...env, now });
    assert.equal(denySub.decision, 'deny');
    assert.match(denySub.reason, /低配额只收不发/);

    const denyWf = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-custom',
      lastUserInput: '跑个批量工作流',
      toolCall: { name: 'run_workflow', args: { Description: '批量扫描文件', Script: 'log(1)' } }
    }, { ...env, now });
    assert.equal(denyWf.decision, 'deny');
    assert.match(denyWf.reason, /run_workflow/);

    const allowWfCont = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-custom',
      lastUserInput: '强制跑完 #continue',
      toolCall: { name: 'run_workflow', args: { Description: '批量扫描文件', Script: 'log(1)' } }
    }, { ...env, now });
    assert.deepEqual(allowWfCont, { decision: 'allow' });

    // 3. 5h=2.5% 强收尾：主会话收到统一分发+交接板+可复制提示词+标准版新会话提醒
    env.setQuota({ fiveHourPct: 2.5, weeklyPct: 50, fiveHourReset: now + 3600000, now });
    const rootHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-root-custom',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    const rootMsg = rootHard.injectSteps[0].systemMessage.systemMessage;
    assert.match(rootMsg, /由顶层主会话统一执行/);
    assert.match(rootMsg, /execution-board\.md/);
    assert.match(rootMsg, /直接新建会话并粘贴上方提示词续做/);
    assert.match(rootMsg, /不要回到当前旧会话执行上下文压缩后再继续/);
    assert.match(rootMsg, /20 倍/);

    // 4. 可写自定义子代理（db-migrator）触线 -> 收到子会话刹车指令，严禁写交接板与不动 Git 暂存区
    const customSubBrake = dispatchHookEvent('PreInvocation', {
      conversationId: 'sub-custom-1',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    const customBrakeMsg = customSubBrake.injectSteps[0].systemMessage.systemMessage;
    assert.match(customBrakeMsg, /低配额紧急刹车/);
    assert.match(customBrakeMsg, /不动 Git 暂存区/);
    assert.match(customBrakeMsg, /严禁子会话自行写入 \.tiangong\/execution-board\.md/);

    // 5. 只读/沙箱子代理（research）触线 -> 收到只读刹车指令（不尝试写项目文件，严禁写交接板）
    env.addChild('sub-res-1', 'research', 'c-root-custom', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const resBrake = dispatchHookEvent('PreInvocation', {
      conversationId: 'sub-res-1',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    const resBrakeMsg = resBrake.injectSteps[0].systemMessage.systemMessage;
    assert.match(resBrakeMsg, /不要尝试写入项目文件/);
    assert.match(resBrakeMsg, /严禁子会话自行写入 \.tiangong\/execution-board\.md/);

    // 6. Swarm 二级 helper worker 在 5h=4.5% 即感知主 Swarm 活跃并触发预警刹车（且禁再派下级）
    env.addChild('sw-w1', 's4-api', 'c-root-swarm', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.addChild('sw-helper', 's4-helper', 'sw-w1', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 50, fiveHourReset: now + 7200000, now });

    const helperSoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'sw-helper',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    const helperSoftMsg = helperSoft.injectSteps[0].systemMessage.systemMessage;
    assert.match(helperSoftMsg, /Swarm worker/);
    assert.match(helperSoftMsg, /向 Coordinator\/父级回报/);
    assert.match(helperSoftMsg, /严禁子会话自行写入 \.tiangong\/execution-board\.md/);

    const helperBlockAdd = dispatchHookEvent('PreToolUse', {
      conversationId: 'sw-helper',
      lastUserInput: '再招一个帮手',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'sub-helper', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.equal(helperBlockAdd.decision, 'deny');
    assert.match(helperBlockAdd.reason, /当前为子会话/);
  } finally {
    env.cleanup();
  }
});

test('全面复审回归：C1 子会话冷启动免死锁、C2 Stop 等待/子会话/多阶段、C4 工作流刹车、M4/M6/M7/m3/m5', () => {
  const env = createFixtureEnv();
  const now = 1_795_800_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // C1：大上下文 worker 经主会话 #force 切模型后，自身 PreInvocation 不被规则 8 永久死锁；低配额时正常收到子会话刹车
    env.addChild('w-switch', 'worker-switch', 'c-c1-root', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setConvGen('w-switch', { modelName: 'Gemini 4 Hydrogen (High)', ctxTokens: 210000, lastRequestMs: now - 90 * 60000 });
    const workerPreInv = dispatchHookEvent('PreInvocation', {
      conversationId: 'w-switch',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '模型已切换，继续收口'
    }, { ...env, now });
    assert.notEqual(workerPreInv.terminationBehavior, 'terminate', '子会话绝不应被规则 8 强熔断死锁');

    // 主会话带 #allow-3p 切换 3P 模型时，PreInvocation 不因 modelChanged 误熔断
    env.setConvGen('c-c1-root', { modelName: 'Gemini 4 Neon (XHigh)', ctxTokens: 200000, lastRequestMs: now - 5 * 60000 });
    const root3pSwitch = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-c1-root',
      invocationNum: 0,
      modelName: 'claude-opus-5-5-high',
      lastUserInput: '临时切一下 #allow-3p'
    }, { ...env, now });
    assert.notEqual(root3pSwitch.terminationBehavior, 'terminate');
    const root3pText = (root3pSwitch.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
    assert.equal(/冷启动熔断/.test(root3pText), false);

    // m3：行内反引号中引用 `#force` / `#allow-3p` 不误触发逃生口
    const quotedForce = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-c1-root',
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-high',
      lastUserInput: '请帮我排查 `#force` 逃生口的逻辑'
    }, { ...env, now });
    assert.equal(quotedForce.terminationBehavior, 'terminate');

    // C2-1：Stop 在 fullyIdle: false 或存在运行中实施 worker 时绝不误拦截且不烧毁去重键
    env.addChild('w-run-1', 's1-impl', 'c-c2-wait', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 12:00:00');
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-c2-wait',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '开始'
    }, { ...env, now }), {});
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-c2-wait',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '开始'
    }, { ...env, now }), {});

    // 当该 worker 结束（IDLE）后仍无审查员 -> 此时真正触发 Stop 门禁 1 次（证明去重键未被提前烧毁）
    env.addChild('w-run-1', 's1-impl', 'c-c2-wait', 1, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 12:05:00');
    const c2Fire1 = dispatchHookEvent('Stop', {
      conversationId: 'c-c2-wait',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '结束'
    }, { ...env, now });
    assert.equal(c2Fire1.decision, 'continue');

    // C2-2：多阶段 Swarm：第 1 阶段补审（12:08）后，第 2 阶段新派实施 worker（12:15）漏审，Stop 门禁重新介入
    env.addChild('rv-p1', 'code-reviewer', 'c-c2-wait', 1, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 12:08:00');
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-c2-wait',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '阶段1完成'
    }, { ...env, now }), {});

    env.addChild('w-phase2', 's2-impl', 'c-c2-wait', 1, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 12:15:00');
    const c2Phase2 = dispatchHookEvent('Stop', {
      conversationId: 'c-c2-wait',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '阶段2完成'
    }, { ...env, now });
    assert.equal(c2Phase2.decision, 'continue', '第 2 阶段新一波实施未审查时门禁应重新触发');

    // C2-3：L2 worker 自己派了 helper 后汇报结束（isChild），绝不触发审改门禁
    env.addChild('w-l2-parent', 's3-api', 'c-c2-root', 0, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 12:00:00');
    env.addChild('w-l2-helper', 's3-helper', 'w-l2-parent', 1, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 12:02:00');
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'w-l2-parent',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成汇报'
    }, { ...env, now }), {});

    // C4：run_workflow 子智能体（parent_conversation_id 为空但 agent_name='self'）在 2.5% 收到子会话刹车而非主会话强收尾
    env.addChild('wf-sub-1', 'self', '', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 12:20:00');
    env.setQuota({ fiveHourPct: 2.5, weeklyPct: 50, fiveHourReset: now + 3600000, now });
    const wfBrake = dispatchHookEvent('PreInvocation', {
      conversationId: 'wf-sub-1',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.match(wfBrake.injectSteps[0].systemMessage.systemMessage, /严禁子会话自行写入 \.tiangong\/execution-board\.md/);

    // M4：worker 传自身名自切、Coordinator 切二级 helper、以及 monitor 省略 name 均受保护
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    env.addChild('m-mon', 'monitor', 'c-m4-root', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const monSelfBypass = dispatchHookEvent('PreToolUse', {
      conversationId: 'm-mon',
      lastUserInput: '切换自己',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    assert.equal(monSelfBypass.decision, 'deny');
    assert.match(monSelfBypass.reason, /monitor 模型锁定/);

    env.addChild('w-m4-p', 's4-parent', 'c-m4-root', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('w-m4-h', 's4-helper-sub', 'w-m4-p', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.setConvGen('w-m4-h', { modelName: 'Gemini 4 Hydrogen (High)', ctxTokens: 190000, lastRequestMs: now - 60000 });
    const coordSwitchHelper = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-m4-root',
      lastUserInput: '切二级 helper',
      toolCall: { name: 'swarm', args: { action: 'model', name: 's4-helper-sub', model: 'gemini-4-neon-high' } }
    }, { ...env, now });
    assert.equal(coordSwitchHelper.decision, 'deny');
    assert.match(coordSwitchHelper.reason, /大上下文切模型保护/);

    const workerSelfSwitch = dispatchHookEvent('PreToolUse', {
      conversationId: 'w-m4-h',
      lastUserInput: '自切模型',
      toolCall: { name: 'swarm', args: { action: 'model', name: 's4-helper-sub', model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.equal(workerSelfSwitch.decision, 'deny');
    assert.match(workerSelfSwitch.reason, /二次清缓存/);

    // M6：非 Swarm 普通活跃子代理在 5h=4.5% 自身 PreInvocation 亦触发 5% 预警刹车；单会话 4.5% 拦截 run_workflow 与批量 swarm.add(n=3)
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 50, fiveHourReset: now + 3600000, now });
    env.addChild('sub-plain-self', 'self', 'c-plain-root', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const plainSubSoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'sub-plain-self',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.match(plainSubSoft.injectSteps[0].systemMessage.systemMessage, /低配额预警·轻量刹车/);

    const singleWfBlock = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-brand-new-single',
      lastUserInput: '批量扫描',
      toolCall: { name: 'run_workflow', args: { Description: 'fan-out', Script: 'log(1)' } }
    }, { ...env, now });
    assert.equal(singleWfBlock.decision, 'deny');

    const singleBatchSwarmBlock = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-brand-new-single',
      lastUserInput: '批量起 3 个 worker',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'slice', n: 3, model: 'gemini-4-hydrogen-high' } }
    }, { ...env, now });
    assert.equal(singleBatchSwarmBlock.decision, 'deny');

    // M7：autoFillModelByRoleName 开启时，fix-visual 与 visual-fixer 均命中 fixer 而非 visualReviewer，visual-reviewer 仍命中 visualReviewer
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    saveSettings({ modules: { quotaGuard: { modelRouting: { autoFillModelByRoleName: true } } } }, { dataDir: env.dataDir });
    const fixVisualFill = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-brand-new-single',
      lastUserInput: '修视觉问题',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'fix-visual' } }
    }, { ...env, now });
    assert.equal(fixVisualFill.decision, 'allow');
    assert.deepEqual(fixVisualFill.overwrite, { model: 'gemini-4-hydrogen-xhigh' });

    const visualFixerFill = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-brand-new-single',
      lastUserInput: '修视觉问题',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'visual-fixer' } }
    }, { ...env, now });
    assert.equal(visualFixerFill.decision, 'allow');
    assert.deepEqual(visualFixerFill.overwrite, { model: 'gemini-4-hydrogen-xhigh' });

    const visualReviewerFill = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-brand-new-single',
      lastUserInput: '视觉审查',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'visual-reviewer' } }
    }, { ...env, now });
    assert.equal(visualReviewerFill.decision, 'allow');
    assert.deepEqual(visualReviewerFill.overwrite, { model: 'gemini-4-neon-xhigh' });

    // m5：曾触发低配额标记但实时新鲜采样恢复到 80% 时，Stop 门禁恢复正常工作
    env.addChild('w-recover', 's9-impl', 'c-recover-stop', 1, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 50, fiveHourReset: now + 3600000, now });
    dispatchHookEvent('PreInvocation', { conversationId: 'c-recover-stop', invocationNum: 0, lastUserInput: '干活' }, { ...env, now });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, fiveHourReset: now + 7200000, now: now + 60000 });
    const stopAfterRecover = dispatchHookEvent('Stop', {
      conversationId: 'c-recover-stop',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now: now + 60000 });
    assert.equal(stopAfterRecover.decision, 'continue', '实时新鲜配额恢复健康后 Stop 门禁不应再被旧周期标记永久跳过');
  } finally {
    env.cleanup();
  }
});

test('monitor 清理与低配额口径: 配置表、孤立 monitor 阈值与 monitor 自身静默保护', () => {
  const env = createFixtureEnv();
  const now = 1_760_000_000_000;
  try {
    // a) PreInvocation 触发 /swarm 时按需注入的配置表不再包含 自动monitor: 且仍包含 monitor: gemini-4-hydrogen-low
    const ss = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-ss-mon',
      invocationNum: 0,
      lastUserInput: '/swarm 检查 monitor 配置'
    }, { ...env, now });
    const ssMsg = ss.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.equal(ssMsg.includes('自动monitor:'), false);
    assert.ok(ssMsg.includes('monitor: gemini-4-hydrogen-low'));

    // b) 根会话仅剩未 kill 的 monitor、5h 剩余 4%（低于 Swarm 5% 线但高于单会话 3% 线）
    env.addChild('w-done-impl', 'l2-worker', 'c-root-only-mon', 1, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('w-alive-mon', 'monitor', 'c-root-only-mon', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 50, fiveHourReset: now + 3600000, now });

    const preInvRoot = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-root-only-mon',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    assert.deepEqual(preInvRoot, {});

    const preToolSwarmAdd = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-only-mon',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w-next', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now });
    assert.equal(preToolSwarmAdd.decision, 'allow');

    const preToolSubagent = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-only-mon',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: '验证' } }
    }, { ...env, now });
    assert.equal(preToolSubagent.decision, 'allow');

    // c1) monitor 自身在低配额（2%）被唤醒且树内无其他活跃业务 worker 时直接返回 {} 且不记误报事件
    const eventsBeforeMonIdle = readEvents({ dataDir: env.dataDir }).length;
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 50, fiveHourReset: now + 3600000, now: now + 1000 });
    const monIdle = dispatchHookEvent('PreInvocation', {
      conversationId: 'w-alive-mon',
      invocationNum: 0,
      lastUserInput: '检查状态'
    }, { ...env, now: now + 1000 });
    assert.deepEqual(monIdle, {});
    assert.equal(readEvents({ dataDir: env.dataDir }).length, eventsBeforeMonIdle);

    // b2) 根会话仅剩孤立 monitor、5h 降至 2.0%（<= 单会话 3% 线）时按单会话强收尾，而非活跃 Swarm
    const rootSingleHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-root-only-mon',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 1500 });
    const rootHardMsg = rootSingleHard.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(rootHardMsg.includes('（单会话）'));
    assert.equal(rootHardMsg.includes('（活跃 Swarm）'), false);
    const eventsAfterRootHard = readEvents({ dataDir: env.dataDir });
    assert.equal(eventsAfterRootHard[0]?.target, '单会话强收尾');

    // c2) 树内仍有活跃业务 worker 时（保持同一周期 fiveHourReset = now + 3600000）
    env.addChild('w-active-impl', 'l2-worker', 'c-root-only-mon', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 50, fiveHourReset: now + 3600000, now: now + 2000 });

    // 反向对照：存在活跃业务 worker 时，4.0% 触发 5% 多代理只收不发拦截
    const preToolSwarmBlocked = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-root-only-mon',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w-next2', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now: now + 2000 });
    assert.equal(preToolSwarmBlocked.decision, 'deny');

    // monitor 软刹车（4.0%）仅提示只读静默，不含分支提交指令
    const monSoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'w-alive-mon',
      invocationNum: 0,
      lastUserInput: '检查状态'
    }, { ...env, now: now + 2100 });
    const monSoftMsg = monSoft.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(monSoftMsg.includes('monitor 看门狗'));
    assert.equal(monSoftMsg.includes('提交/暂存到各自工作分支'), false);
    const eventsAfterMonSoft = readEvents({ dataDir: env.dataDir });
    assert.equal(eventsAfterMonSoft[0]?.rule, 'quota_child_soft_brake');
    assert.equal(eventsAfterMonSoft[0]?.target, 'monitor 预警静默');

    // monitor 硬刹车（2.0%，同周期）：证明 c1 未污染同周期去重键且走 monitor 静默保护
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 50, fiveHourReset: now + 3600000, now: now + 3000 });
    const monHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'w-alive-mon',
      invocationNum: 0,
      lastUserInput: '检查状态'
    }, { ...env, now: now + 3000 });
    const monHardMsg = monHard.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(monHardMsg.includes('monitor 看门狗'));
    assert.equal(monHardMsg.includes('提交/暂存到各自工作分支'), false);
    const eventsAfterMonHard = readEvents({ dataDir: env.dataDir });
    assert.equal(eventsAfterMonHard[0]?.rule, 'quota_child_brake');
    assert.equal(eventsAfterMonHard[0]?.target, 'monitor 静默保护');
  } finally {
    env.cleanup();
  }
});

test('周限额软冻结线 weeklySoftFreezePct 与 5h 窗口/周限额文案明确区分', () => {
  const env = createFixtureEnv();
  const now = 1_796_000_000_000;
  try {
    // 调整周限额软冻结线为 6%，强收尾线维持 2%
    saveSettings({
      modules: { quotaGuard: { quota: { weeklySoftFreezePct: 6, weeklyWindDownPct: 2 } } }
    }, { dataDir: env.dataDir });

    // 1) 单会话在 weekly=5%（>2% 且 <=6%）不触发周限额软冻结
    env.setQuota({ fiveHourPct: 80, weeklyPct: 5.0, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-single',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now }), {});
    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: 'c-wsoft-single',
      lastUserInput: '干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now }), { decision: 'allow' });

    // 2) 活跃 Swarm 在 weekly=5%（5h=80%）触发周限额软冻结，PreToolUse 与 PreInvocation 均明确注明「周限额」而非「5h 窗口」
    env.addChild('w-ws-1', 's1-impl', 'c-wsoft-swarm', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const preToolWeeklySoft = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-wsoft-swarm',
      lastUserInput: '再加一个 worker',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w2', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now });
    assert.equal(preToolWeeklySoft.decision, 'deny');
    assert.match(preToolWeeklySoft.reason, /低配额只收不发/);
    assert.match(preToolWeeklySoft.reason, /周限额仅剩 5%/);
    assert.match(preToolWeeklySoft.reason, /≤ 6%/);
    assert.equal(preToolWeeklySoft.reason.includes('5h 窗口'), false);

    const preInvWeeklySoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-swarm',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now });
    const softMsg = preInvWeeklySoft.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(softMsg, /只收不发/);
    assert.match(softMsg, /周限额仅剩 5%/);
    assert.match(softMsg, /≤ 6%/);
    assert.equal(softMsg.includes('5h 窗口'), false);

    // 同周期内重复调用去重；即使 5h 也触软冻结线也不重复注入第二次软冻结
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 5.0, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now: now + 1000 });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-swarm',
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 1000 }), {});

    // Stop 门禁在周限额软冻结态下（weekly=5% <= 6%）自动避让
    env.addChild('w-ws-1', 's1-impl', 'c-wsoft-swarm', 1, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({ fiveHourPct: 80, weeklyPct: 5.0, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now: now + 2000 });
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-wsoft-swarm',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: now + 2000 }), {});

    // 周限额恢复健康（50%）后，Stop 门禁恢复介入
    env.setQuota({ fiveHourPct: 80, weeklyPct: 50, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now: now + 3000 });
    const stopAfterWeeklyRecover = dispatchHookEvent('Stop', {
      conversationId: 'c-wsoft-swarm',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: now + 3000 });
    assert.equal(stopAfterWeeklyRecover.decision, 'continue');

    // 3) 周限额跌至 1.5%（<=2%）升级强收尾：PreToolUse 标题区分强收尾，PreInvocation 升级为强收尾且明确标注周限额
    env.addChild('w-ws-2', 's2-impl', 'c-wsoft-swarm', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setQuota({ fiveHourPct: 80, weeklyPct: 1.5, fiveHourReset: now + 3600000, weeklyReset: now + 86400000, now: now + 4000 });
    const preToolWeeklyHard = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-wsoft-swarm',
      lastUserInput: '继续派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w3', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now: now + 4000 });
    assert.equal(preToolWeeklyHard.decision, 'deny');
    assert.match(preToolWeeklyHard.reason, /低配额强收尾·禁新派/);
    assert.match(preToolWeeklyHard.reason, /周限额仅剩 1\.5%/);
    assert.match(preToolWeeklyHard.reason, /强收尾线 ≤ 2%/);

    const preInvWeeklyHard = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-swarm',
      invocationNum: 2,
      lastUserInput: '继续'
    }, { ...env, now: now + 4000 });
    const hardMsg = preInvWeeklyHard.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(hardMsg, /低配额强收尾/);
    assert.match(hardMsg, /周限额仅剩 1\.5%/);
    assert.equal(hardMsg.includes('5h 窗口'), false);

    // 4) 5h 窗口与周限额同时触线时并列展示两个窗口，且 5h 周期结束后周限额长周期仍保持有效（不被短周期截断）
    env.addChild('w-both', 's1', 'c-wsoft-both', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const tBoth = now + 5000;
    env.setQuota({ fiveHourPct: 4.2, weeklyPct: 5.5, fiveHourReset: tBoth + 3600000, weeklyReset: tBoth + 86400000, now: tBoth });
    const preInvBoth = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-both',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: tBoth });
    const bothMsg = preInvBoth.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(bothMsg, /5h 窗口仅剩 4\.2%/);
    assert.match(bothMsg, /周限额仅剩 5\.5%/);

    // 5h 窗口重置后（tAfter5h = tBoth + 3660000）：若 5h 已恢复 100% 但周限额采样过期，Stop 门禁仍须避让
    env.addChild('w-both', 's1', 'c-wsoft-both', 1, 'CASCADE_RUN_STATUS_IDLE');
    const tAfter5h = tBoth + 3660000;
    env.setQuota({
      fiveHourPct: 100,
      fiveHourAgeMin: 1,
      weeklyPct: 5.5,
      weeklyAgeMin: 30,
      fiveHourReset: tAfter5h + 18000000,
      weeklyReset: tBoth + 86400000,
      now: tAfter5h
    });
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-wsoft-both',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: tAfter5h }), {}, '5h 过期后周限额长周期未结束且周采样过期时，Stop 仍须避让');

    // 同一周限额周期内若周限额仍新鲜为 5.5%，PreInvocation 不重复刷屏
    env.addChild('w-both-2', 's2', 'c-wsoft-both', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setQuota({
      fiveHourPct: 100,
      fiveHourAgeMin: 1,
      weeklyPct: 5.5,
      weeklyAgeMin: 1,
      fiveHourReset: tAfter5h + 18000000,
      weeklyReset: tBoth + 86400000,
      now: tAfter5h + 1000
    });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-both',
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: tAfter5h + 1000 }), {}, '5h 重置后同一周限额周期内不应重复注入软冻结');

    // 周限额新鲜恢复 50% 后，Stop 门禁恢复正常介入
    env.addChild('w-both-2', 's2', 'c-wsoft-both', 1, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({
      fiveHourPct: 100,
      fiveHourAgeMin: 1,
      weeklyPct: 50,
      weeklyAgeMin: 1,
      fiveHourReset: tAfter5h + 18000000,
      weeklyReset: tBoth + 86400000,
      now: tAfter5h + 2000
    });
    const stopAfterBothWeeklyRecover = dispatchHookEvent('Stop', {
      conversationId: 'c-wsoft-both',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: tAfter5h + 2000 });
    assert.equal(stopAfterBothWeeklyRecover.decision, 'continue');

    // 5) 周限额先软冻结后新鲜恢复，紧接着新 5h 窗口跌破软冻结线时不得被旧周限额记录吞噬
    env.addChild('w-rec', 's1', 'c-wsoft-recover-5h', 0, 'CASCADE_RUN_STATUS_RUNNING');
    const tRec0 = now + 10000;
    env.setQuota({ fiveHourPct: 80, weeklyPct: 5.0, fiveHourReset: tRec0 + 3600000, weeklyReset: tRec0 + 86400000, now: tRec0 });
    const firstWeeklySoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-recover-5h',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: tRec0 });
    assert.match(firstWeeklySoft.injectSteps?.[0]?.systemMessage?.systemMessage || '', /周限额仅剩 5%/);

    const tRec1 = tRec0 + 60000;
    env.setQuota({ fiveHourPct: 4.5, weeklyPct: 50, fiveHourReset: tRec0 + 3600000, weeklyReset: tRec0 + 86400000, now: tRec1 });
    const next5hSoft = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-wsoft-recover-5h',
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: tRec1 });
    const next5hMsg = next5hSoft.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(next5hMsg, /5h 窗口仅剩 4\.5%/, '周限额已恢复健康后，新 5h 软冻结绝不能被旧周限额周期吞掉');
    assert.equal(next5hMsg.includes('周限额'), false);

    // 6) 单会话在 weekly=5%（<=6%）下调用批量 swarm.add(n=3) 与 run_workflow 均触发周限额软冻结拦截
    env.setQuota({ fiveHourPct: 80, weeklyPct: 5.0, fiveHourReset: tRec1 + 3600000, weeklyReset: tRec1 + 86400000, now: tRec1 });
    const singleBatchWeeklyDeny = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-single-weekly-batch',
      lastUserInput: '批量派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'slice', n: 3, model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now: tRec1 });
    assert.equal(singleBatchWeeklyDeny.decision, 'deny');
    assert.match(singleBatchWeeklyDeny.reason, /周限额仅剩 5%/);

    const singleWfWeeklyDeny = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-single-weekly-batch',
      lastUserInput: '启动批量工作流',
      toolCall: { name: 'run_workflow', args: { Description: 'scan', Script: 'log(1)' } }
    }, { ...env, now: tRec1 });
    assert.equal(singleWfWeeklyDeny.decision, 'deny');
    assert.match(singleWfWeeklyDeny.reason, /周限额仅剩 5%/);

    // 7) 组合边界：weeklyWindDownPct (5) > weeklySoftFreezePct (2) 且 weekly=4% 时优先命中强收尾而非软冻结
    saveSettings({
      modules: { quotaGuard: { quota: { weeklyWindDownPct: 5, weeklySoftFreezePct: 2 } } }
    }, { dataDir: env.dataDir });
    env.addChild('w-inv', 's1', 'c-weekly-hard-gt-soft', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.setQuota({ fiveHourPct: 80, weeklyPct: 4.0, fiveHourReset: tRec1 + 3600000, weeklyReset: tRec1 + 86400000, now: tRec1 + 1000 });
    const hardOverSoftTool = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-weekly-hard-gt-soft',
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w2', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now: tRec1 + 1000 });
    assert.equal(hardOverSoftTool.decision, 'deny');
    assert.match(hardOverSoftTool.reason, /低配额强收尾·禁新派/);
    assert.match(hardOverSoftTool.reason, /强收尾线 ≤ 5%/);

    // 8) 向后兼容：旧版磁盘遗留 windDownHard 记录（无 trigger5h/triggerWeekly）在仅单窗口新鲜健康时保持保守避让，双窗口均新鲜健康后正常释放
    const tLegacy = tRec1 + 5000;
    env.addChild('w-legacy', 's1', 'c-legacy-hard', 1, 'CASCADE_RUN_STATUS_IDLE');
    markStateKey('c-legacy-hard::windDownHard', { mode: 'hard', resetTimeMs: tLegacy + 3600000 }, { dataDir: env.dataDir, now: tLegacy });
    env.setQuota({ fiveHourPct: 80, fiveHourAgeMin: 1, weeklyPct: 80, weeklyAgeMin: 30, fiveHourReset: tLegacy + 3600000, weeklyReset: tLegacy + 86400000, now: tLegacy });
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: 'c-legacy-hard',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: tLegacy }), {}, '旧版未知触发源记录仅单窗口新鲜健康时仍须保守避让');

    env.setQuota({ fiveHourPct: 80, fiveHourAgeMin: 1, weeklyPct: 80, weeklyAgeMin: 1, fiveHourReset: tLegacy + 3600000, weeklyReset: tLegacy + 86400000, now: tLegacy + 1000 });
    const stopAfterLegacyBothHealthy = dispatchHookEvent('Stop', {
      conversationId: 'c-legacy-hard',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: tLegacy + 1000 });
    assert.equal(stopAfterLegacyBothHealthy.decision, 'continue', '旧版 windDownHard 记录在双窗口均新鲜恢复健康后应释放 Stop 门禁');
  } finally {
    env.cleanup();
  }
});

test('审改配置表、PreToolUse overwrite 清晰化与合规轻量分流正反馈统计（零污染拦截明细）', () => {
  const env = createFixtureEnv();
  const now = 1_796_100_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 1) PreInvocation 按需注入的配置表体现不限轮数清零退出，不含旧版「最大审改轮次」
    const ss = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-pos',
      invocationNum: 0,
      lastUserInput: '/swarm 执行多路改造'
    }, { ...env, now });
    const ssText = ss.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(ssText, /清零退出·不限轮数/);
    assert.match(ssText, /同根因升级L1上限: 2 轮/);
    assert.equal(ssText.includes('最大审改轮次'), false);

    // 2) 合规显式放行轻量模型（swarm.add Hydrogen/Flash 与 invoke_subagent flash/flash_lite）不污染 events.jsonl，准确累计 routing-stats.json
    const evBefore = readEvents({ dataDir: env.dataDir }).length;
    assert.equal(evBefore, 0);

    const okHydrogen = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w-api', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now });
    assert.deepEqual(okHydrogen, { decision: 'allow' });

    const okBatchFlash = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'slice', n: 3, model: 'gemini-3.8-flash-high' } }
    }, { ...env, now });
    assert.deepEqual(okBatchFlash, { decision: 'allow' });

    // 高价 Neon 与 3P 拦截不计入轻量分流
    dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'rev', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'bad-3p', model: 'claude-opus-5-5-high' } }
    }, { ...env, now });

    // invoke_subagent 显式传 flash / flash_lite 累计分流且不写拦截明细
    const okBrowserFlash = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Model: 'flash', Prompt: 'open' } }
    }, { ...env, now });
    assert.deepEqual(okBrowserFlash, { decision: 'allow' });

    const okSubFlashLite = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash_lite', Prompt: 'scan' } }
    }, { ...env, now });
    assert.deepEqual(okSubFlashLite, { decision: 'allow' });

    // 验证只有那 1 条 3P deny 进入了 events.jsonl，4 次正常轻量放行零污染
    const eventsAfterNormal = readEvents({ dataDir: env.dataDir });
    assert.equal(eventsAfterNormal.length, 1);
    assert.equal(eventsAfterNormal[0].rule, 'block_3p_swarm_add');

    const statsAfterNormal = readRoutingStats({ dataDir: env.dataDir });
    assert.equal(statsAfterNormal.lightweightRoutes, 6); // 1 hydrogen + 3 flash + 1 browser flash + 1 research flash_lite
    assert.equal(statsAfterNormal.byFamily.hydrogen, 1);
    assert.equal(statsAfterNormal.byFamily.flash, 5);
    assert.equal(statsAfterNormal.byTool.swarmAdd, 4);
    assert.equal(statsAfterNormal.byTool.invokeSubagent, 2);
    assert.ok(statsAfterNormal.estimatedSavedUsd > 0.8);

    // 3) 规则 6 / 规则 7 / research 自动降档 overwrite：提示与日志均清晰可读，且同步计入轻量分流（events.estimatedSavedUsd 保持 0 避免重复计算）
    saveSettings({ modules: { quotaGuard: { modelRouting: { autoFillModelByRoleName: true } } } }, { dataDir: env.dataDir });

    const monOverwrite = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now: now + 100 });
    assert.equal(monOverwrite.decision, 'allow');
    assert.deepEqual(monOverwrite.overwrite, { model: 'gemini-4-hydrogen-low' });
    assert.match(monOverwrite.reason, /规则 6/);
    assert.match(monOverwrite.reason, /gemini-4-neon-xhigh/);
    assert.match(monOverwrite.reason, /gemini-4-hydrogen-low/);

    const fixerAutofill = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-1' } }
    }, { ...env, now: now + 200 });
    assert.equal(fixerAutofill.decision, 'allow');
    assert.deepEqual(fixerAutofill.overwrite, { model: 'gemini-4-hydrogen-xhigh' });
    assert.match(fixerAutofill.reason, /规则 7/);
    assert.match(fixerAutofill.reason, /修复员/);

    // 严格边界：nonvisualreview 与 myverifier 不会被误补填
    const nonVisual = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'nonvisualreview' } }
    }, { ...env, now: now + 250 });
    assert.equal(nonVisual.decision, 'deny');
    const myVerifier = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'myverifier' } }
    }, { ...env, now: now + 260 });
    assert.equal(myVerifier.decision, 'deny');

    const resDowngrade = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-pos',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Prompt: 'search' } }
    }, { ...env, now: now + 300 });
    assert.equal(resDowngrade.decision, 'allow');
    assert.deepEqual(resDowngrade.overwrite, { Model: 'flash' });
    assert.match(resDowngrade.reason, /只读子代理降档/);
    assert.match(resDowngrade.reason, /research/);

    const overwriteEvents = readEvents({ dataDir: env.dataDir, action: 'overwrite' });
    assert.equal(overwriteEvents.length, 3);
    assert.ok(overwriteEvents.every((e) => e.estimatedSavedUsd === 0), 'overwrite 事件不重复计入缓存节省，统一计入独立分流统计');

    const statsAfterOverwrites = readRoutingStats({ dataDir: env.dataDir });
    assert.equal(statsAfterOverwrites.lightweightRoutes, 9); // +1 monitor hydrogen +1 fixer hydrogen +1 research flash
    assert.equal(statsAfterOverwrites.byFamily.hydrogen, 3);
    assert.equal(statsAfterOverwrites.byFamily.flash, 6);
  } finally {
    env.cleanup();
  }
});

test('v2.37.0 兼容: narrator 观察角色不触发 Stop 未审查门禁且低配额无业务 worker 时静默放行', () => {
  const env = createFixtureEnv();
  const now = Date.now();
  try {
    env.addChild('c-root-nar', '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-narrator', 'narrator', 'c-root-nar', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-mon', 'monitor', 'c-root-nar', 0, 'CASCADE_RUN_STATUS_IDLE');

    // 仅有 monitor 与 narrator（无业务实施 worker）时，Stop 门禁不得误拦截
    const stopRes = dispatchHookEvent('Stop', {
      conversationId: 'c-root-nar',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 调研方案'
    }, { ...env, now });
    assert.deepEqual(stopRes, {});

    // 低配额 4% 时，树中只有 monitor + narrator 无活跃业务 worker，narrator 自身 PreInvocation 应静默放行
    writeFileSync(
      env.quotaSamplesPath,
      JSON.stringify([
        {
          id: 'tiangong::gemini-5h',
          active: true,
          lastAt: now,
          resetTimeMs: now + 3600_000,
          checkpoints: [{ atMs: now, fraction: 0.04 }]
        }
      ]),
      'utf8'
    );
    const narIdlePre = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-narrator',
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-low',
      lastUserInput: 'update view'
    }, { ...env, now });
    assert.deepEqual(narIdlePre, {});

    // 当树中存在活跃业务 worker 且跌至 2% 强收尾线时，narrator 收到专属只读静默刹车而非实施 worker 落盘提示
    env.addChild('c-impl', 'worker-api', 'c-root-nar', 0, 'CASCADE_RUN_STATUS_RUNNING');
    writeFileSync(
      env.quotaSamplesPath,
      JSON.stringify([
        {
          id: 'tiangong::gemini-5h',
          active: true,
          lastAt: now + 1000,
          resetTimeMs: now + 3600_000,
          checkpoints: [{ atMs: now + 1000, fraction: 0.02 }]
        }
      ]),
      'utf8'
    );
    const narHardPre = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-narrator',
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-low',
      lastUserInput: 'update view'
    }, { ...env, now: now + 1000 });
    assert.equal(narHardPre.injectSteps?.length, 1);
    assert.match(narHardPre.injectSteps[0].systemMessage.systemMessage, /narrator 叙事观察员/);
  } finally {
    env.cleanup();
  }
});

test('R1 回归: narrator 模型锁定（add/model 显式与省略自切）与低配额单会话/预警静默边界', () => {
  const env = createFixtureEnv();
  const now = 1_796_200_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    env.addChild('c-nar-root', '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-nar-child', 'narrator', 'c-nar-root', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-mon-child', 'monitor', 'c-nar-root', 0, 'CASCADE_RUN_STATUS_IDLE');

    // 1) Major-4: swarm.add narrator 指定高价模型 -> 规则 6 改写为 monitor 锁定模型，称呼叙事观察员
    const addNarHigh = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-nar-root',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'narrator', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now });
    assert.equal(addNarHigh.decision, 'allow');
    assert.deepEqual(addNarHigh.overwrite, { model: 'gemini-4-hydrogen-low' });
    assert.match(addNarHigh.reason, /叙事观察员 "narrator"/);

    // 2) Major-4: swarm.add narrator 省略模型 -> 规则 6 直接改写为锁定轻量模型而非拒绝
    const addNarOmit = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-nar-root',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'swarm-narrator-1' } }
    }, { ...env, now: now + 100 });
    assert.equal(addNarOmit.decision, 'allow');
    assert.deepEqual(addNarOmit.overwrite, { model: 'gemini-4-hydrogen-low' });
    assert.match(addNarOmit.reason, /叙事观察员 "swarm-narrator-1"/);

    // 3) Major-4: swarm.model 显式切 narrator 高价模型 -> 拦截并输出系统角色锁定文案
    const switchNarExplicit = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-nar-root',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'narrator', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now: now + 200 });
    assert.equal(switchNarExplicit.decision, 'deny');
    assert.equal(
      switchNarExplicit.reason,
      '【天工系统角色模型锁定】已拦截将叙事观察员 "narrator" 切换为 "gemini-4-neon-xhigh"，当前配置锁定为 gemini-4-hydrogen-low（可在天工设置面板修改）。'
    );

    // 4) Major-4: narrator 省略 name 自切高价模型 -> 拦截
    const switchNarSelf = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-nar-child',
      toolCall: { name: 'swarm', args: { action: 'model', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now: now + 300 });
    assert.equal(switchNarSelf.decision, 'deny');
    assert.match(switchNarSelf.reason, /【天工系统角色模型锁定】已拦截将叙事观察员 "narrator" 切换为 "gemini-4-neon-xhigh"/);

    // 确认 monitor 原文案仍保持不变，且审计事件 rule 统一为 enforce_monitor_model
    const switchMonExplicit = dispatchHookEvent('PreToolUse', {
      conversationId: 'c-nar-root',
      toolCall: { name: 'swarm', args: { action: 'model', name: 'monitor', model: 'gemini-4-neon-xhigh' } }
    }, { ...env, now: now + 350 });
    assert.equal(switchMonExplicit.decision, 'deny');
    assert.match(switchMonExplicit.reason, /【天工 monitor 模型锁定】已拦截将看门狗 "monitor"/);

    const enforceEvents = readEvents({ dataDir: env.dataDir }).filter((e) => e.rule === 'enforce_monitor_model');
    assert.equal(enforceEvents.length, 5);

    // 5) Major-9: 根会话仅存活 narrator 时 4% 放行（不触发 5% 多代理软冻结），2% 触发单会话强收尾
    env.addChild('c-solo-nar-root', '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-solo-nar', 'narrator', 'c-solo-nar-root', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 50, fiveHourReset: now + 3600_000, now: now + 400 });
    const rootAt4 = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-solo-nar-root',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 400 });
    assert.deepEqual(rootAt4, {}, '根会话仅存活 narrator 时 4% 不应按多代理软冻结拦截');

    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 50, fiveHourReset: now + 3600_000, now: now + 500 });
    const rootAt2 = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-solo-nar-root',
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 500 });
    assert.equal(rootAt2.injectSteps?.length, 1);
    assert.match(rootAt2.injectSteps[0].systemMessage.systemMessage, /强收尾/);
    const rootHardEvent = readEvents({ dataDir: env.dataDir }).find(
      (e) => e.conversationId === 'c-solo-nar-root' && e.rule === 'quota_hard_wind_down'
    );
    assert.equal(rootHardEvent?.target, '单会话强收尾');

    // 6) Major-9: 存在活跃业务 worker 且 5h=4% 软冻结区时，narrator 收到预警静默刹车且事件 target === 'narrator 预警静默'
    env.addChild('c-active-root', '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-active-impl', 'worker-core', 'c-active-root', 0, 'CASCADE_RUN_STATUS_RUNNING');
    env.addChild('c-active-nar', 'narrator', 'c-active-root', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 50, fiveHourReset: now + 7200_000, now: now + 600 });

    const narSoftPre = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-active-nar',
      invocationNum: 0,
      lastUserInput: 'observe'
    }, { ...env, now: now + 600 });
    assert.equal(narSoftPre.injectSteps?.length, 1);
    assert.match(narSoftPre.injectSteps[0].systemMessage.systemMessage, /narrator 叙事观察员/);
    const narSoftEvent = readEvents({ dataDir: env.dataDir }).find(
      (e) => e.conversationId === 'c-active-nar' && e.rule === 'quota_child_soft_brake'
    );
    assert.equal(narSoftEvent?.target, 'narrator 预警静默');
  } finally {
    env.cleanup();
  }
});

test('PreInvocation 规则 10: Swarm plan.json 漂移检测、宽限期、去重复位、损坏修复与豁免边界', () => {
  const env = createFixtureEnv();
  try {
    const now = 1_765_000_000_000;
    const convId = 'c-plan-drift-root';
    const swarmDir = join(env.appDataDir, 'brain', convId, '.system_generated', 'swarm');
    const membersPath = join(swarmDir, 'members.json');
    const planPath = join(swarmDir, 'plan.json');
    const expectedDisplayPath = planPath.replace(/\\/g, '/');

    const writeSwarm = ({ members, plan }) => {
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(membersPath, JSON.stringify({ title: '测试蜂群', members }), 'utf8');
      if (plan === null) {
        rmSync(planPath, { force: true });
      } else if (typeof plan === 'string') {
        writeFileSync(planPath, plan, 'utf8');
      } else if (plan !== undefined) {
        writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
      }
    };

    // 1) 非 Swarm 会话（无 members.json）直接返回空对象，且在无 quota-samples.json 时也不报错
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-non-swarm',
        invocationNum: 0,
        lastUserInput: '你好'
      }, { ...env, now }),
      {}
    );

    // 2) 仅含 coordinator + monitor + narrator 时排除系统角色，不触发
    env.addChild(convId, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        monitor: { role: 'worker', killed: false },
        narrator: { role: 'worker', killed: false }
      },
      plan: null
    });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '开始'
      }, { ...env, now: now + 100 }),
      {}
    );

    // 3) 业务 worker 均已登记在 threads[*].tasks 中时静默放行
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        monitor: { role: 'worker', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: { 't01-a': 'A', 't01-b': 'B' },
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b'] }]
      }
    });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '继续'
      }, { ...env, now: now + 200 }),
      {}
    );

    // 4) 工具循环中（invocationNum > 0）首次出现 >=2 个未归类 worker 享受 1 步宽限期
    //    其中 t02-a 仅写了顶层 tasks 而漏入 threads[*].tasks，t02-b 完全漏录
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        monitor: { role: 'worker', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true },
        't02-a': { role: 'worker', killed: false },
        't02-b': { role: 'worker', killed: false }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: { 't01-a': 'A', 't01-b': 'B', 't02-a': '仅顶层' },
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b'] }]
      }
    });
    const graceStep = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 300 });
    assert.deepEqual(graceStep, {}, '工具循环首次检测到漂移应先给 1 步宽限期');

    // 下一步仍未补齐 -> 触发提醒（严格无 metadata、不含 @coordinator、包含准确路径与仅顶层提示）
    const remindStep = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      invocationNum: 2,
      lastUserInput: '继续'
    }, { ...env, now: now + 400 });
    assert.equal(remindStep.injectSteps?.length, 1);
    assert.deepEqual(Object.keys(remindStep.injectSteps[0].systemMessage), ['systemMessage']);
    const msg1 = remindStep.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg1, /2\/4 个业务 worker 未归入任何 thread/);
    assert.ok(msg1.includes(expectedDisplayPath), '提醒文案必须包含精确 plan.json 路径');
    assert.match(msg1, /t02-a/);
    assert.match(msg1, /t02-b/);
    assert.match(msg1, /仅写了顶层 tasks 而漏入 threads\[\*\]\.tasks/);
    assert.match(msg1, /1–6 组/);
    assert.equal(msg1.includes('@coordinator'), false, '提醒文案严禁包含 @coordinator 字面量');

    // 5) 去重保护：未修复且新增不足 3 个漏录成员时不重复刷屏
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true },
        't02-a': { role: 'worker', killed: true },
        't02-b': { role: 'worker', killed: true },
        't02-c': { role: 'worker', killed: false },
        't02-d': { role: 'worker', killed: false }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: { 't01-a': 'A', 't01-b': 'B' },
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b'] }]
      }
    });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '继续'
      }, { ...env, now: now + 500 }),
      {},
      '漏录从 2 增至 4（增量 2 < 3）时应静默去重'
    );

    // 漏录增至 5（2 + 3）且为新唤醒首轮 invocationNum === 0 -> 立即复提
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true },
        't02-a': { role: 'worker', killed: true },
        't02-b': { role: 'worker', killed: true },
        't02-c': { role: 'worker', killed: true },
        't02-d': { role: 'worker', killed: true },
        't03-live': { role: 'worker', killed: false }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: { 't01-a': 'A', 't01-b': 'B' },
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b'] }]
      }
    });
    const reRemind = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 600 });
    assert.equal(reRemind.injectSteps?.length, 1);
    assert.match(reRemind.injectSteps[0].systemMessage.systemMessage, /5\/7 个业务 worker/);
    assert.match(reRemind.injectSteps[0].systemMessage.systemMessage, /未归类成员：t03-live/);

    // 6) 补齐 plan.json 后自动清零去重状态；后续再次漏录 2 个成员可重新触发
    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true },
        't02-a': { role: 'worker', killed: true },
        't02-b': { role: 'worker', killed: true },
        't02-c': { role: 'worker', killed: true },
        't02-d': { role: 'worker', killed: true },
        't03-live': { role: 'worker', killed: true }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: {},
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b', 't02-a', 't02-b', 't02-c', 't02-d', 't03-live'] }]
      }
    });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '继续'
      }, { ...env, now: now + 700 }),
      {}
    );

    writeSwarm({
      members: {
        coordinator: { role: 'coordinator', killed: false },
        't01-a': { role: 'worker', killed: true },
        't01-b': { role: 'worker', killed: true },
        't02-a': { role: 'worker', killed: true },
        't02-b': { role: 'worker', killed: true },
        't02-c': { role: 'worker', killed: true },
        't02-d': { role: 'worker', killed: true },
        't03-live': { role: 'worker', killed: true },
        't04-x': { role: 'worker', killed: false },
        't04-y': { role: 'worker', killed: false }
      },
      plan: {
        goal: { title: '测试', line: '目标' },
        tasks: {},
        threads: [{ id: 'p0', title: 'P0', goal: '底座', tasks: ['t01-a', 't01-b', 't02-a', 't02-b', 't02-c', 't02-d', 't03-live'] }]
      }
    });
    const afterReset = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 800 });
    assert.equal(afterReset.injectSteps?.length, 1);
    assert.match(afterReset.injectSteps[0].systemMessage.systemMessage, /2\/9 个业务 worker/);

    // 7) 损坏 JSON 与缺失 plan.json 场景
    const brokenConvId = 'c-plan-broken';
    env.addChild(brokenConvId, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    const brokenDir = join(env.appDataDir, 'brain', brokenConvId, '.system_generated', 'swarm');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, 'members.json'), JSON.stringify({
      members: { coordinator: { role: 'coordinator' }, 'w-1': { role: 'worker' }, 'w-2': { role: 'worker' } }
    }), 'utf8');
    writeFileSync(join(brokenDir, 'plan.json'), '{bad json', 'utf8');
    const brokenRes = dispatchHookEvent('PreInvocation', {
      conversationId: brokenConvId,
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 900 });
    assert.equal(brokenRes.injectSteps?.length, 1);
    assert.match(brokenRes.injectSteps[0].systemMessage.systemMessage, /内容损坏/);

    const missingPlanConvId = 'c-plan-missing';
    env.addChild(missingPlanConvId, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    const missingDir = join(env.appDataDir, 'brain', missingPlanConvId, '.system_generated', 'swarm');
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(join(missingDir, 'members.json'), JSON.stringify({
      members: { coordinator: { role: 'coordinator' }, 'w-1': { role: 'worker' }, 'w-2': { role: 'worker' } }
    }), 'utf8');
    const missingRes = dispatchHookEvent('PreInvocation', {
      conversationId: missingPlanConvId,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 1000 });
    assert.equal(missingRes.injectSteps?.length, 1);
    assert.match(missingRes.injectSteps[0].systemMessage.systemMessage, /尚未创建 plan\.json/);

    // 8) 豁免边界：子会话、低配额软冻结、#skip-plan-drift、关闭配置开关均不触发
    const childConvId = 'c-plan-child';
    env.addChild(childConvId, 'worker-sub', convId, 0, 'CASCADE_RUN_STATUS_RUNNING');
    const childDir = join(env.appDataDir, 'brain', childConvId, '.system_generated', 'swarm');
    mkdirSync(childDir, { recursive: true });
    writeFileSync(join(childDir, 'members.json'), JSON.stringify({
      members: { coordinator: { role: 'coordinator' }, 'h-1': { role: 'worker' }, 'h-2': { role: 'worker' } }
    }), 'utf8');
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: childConvId,
        invocationNum: 0,
        lastUserInput: '执行'
      }, { ...env, now: now + 1100 }),
      {},
      '子会话绝不应触发 plan.json 漂移提醒'
    );

    const lowQuotaConvId = 'c-plan-low-quota';
    env.addChild(lowQuotaConvId, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    env.addChild('c-plan-low-w1', 'worker-a', lowQuotaConvId, 0, 'CASCADE_RUN_STATUS_RUNNING');
    const lqDir = join(env.appDataDir, 'brain', lowQuotaConvId, '.system_generated', 'swarm');
    mkdirSync(lqDir, { recursive: true });
    writeFileSync(join(lqDir, 'members.json'), JSON.stringify({
      members: { coordinator: { role: 'coordinator' }, 'w-1': { role: 'worker' }, 'w-2': { role: 'worker' } }
    }), 'utf8');
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 50, fiveHourReset: now + 3600_000, now: now + 1200 });
    const lqFirst = dispatchHookEvent('PreInvocation', {
      conversationId: lowQuotaConvId,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 1200 });
    assert.match(lqFirst.injectSteps?.[0]?.systemMessage?.systemMessage || '', /只收不发/);
    // 同低配额周期内再次调用（软冻结已去重）：依然处于低配额态，不应改弹 plan.json 漂移提醒
    const lqSecond = dispatchHookEvent('PreInvocation', {
      conversationId: lowQuotaConvId,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 1250 });
    assert.deepEqual(lqSecond, {}, '低配额软冻结态内不应插入 plan.json 维护提醒');

    const skipConvId = 'c-plan-skip';
    env.addChild(skipConvId, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    const skipDir = join(env.appDataDir, 'brain', skipConvId, '.system_generated', 'swarm');
    mkdirSync(skipDir, { recursive: true });
    writeFileSync(join(skipDir, 'members.json'), JSON.stringify({
      members: { coordinator: { role: 'coordinator' }, 'w-1': { role: 'worker' }, 'w-2': { role: 'worker' } }
    }), 'utf8');
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: skipConvId,
        invocationNum: 0,
        lastUserInput: '继续 #skip-plan-drift'
      }, { ...env, now: now + 1300 }),
      {}
    );

    saveSettings({
      modules: { quotaGuard: { swarmWorkflow: { planDriftReminderEnabled: false } } }
    }, { dataDir: env.dataDir });
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: skipConvId,
        invocationNum: 0,
        lastUserInput: '继续'
      }, { ...env, now: now + 1400 }),
      {}
    );

    const driftEvents = readEvents({ dataDir: env.dataDir }).filter((e) => e.rule === 'swarm_plan_drift_remind');
    assert.equal(driftEvents.length, 5);
  } finally {
    env.cleanup();
  }
});

test('v2.38.0 适配: 定时自动化同会话续跑豁免冷启动熔断闸与低配额简洁刹车', () => {
  const env = createFixtureEnv();
  const now = 1_796_260_000_000;
  try {
    // 扩展 conversation_summaries 添加 source 列（匹配真实 Antigravity DB）
    const db = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
    db.exec("ALTER TABLE conversation_summaries ADD COLUMN source text NOT NULL DEFAULT ''");
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'c-auto-src', '', '', 0, 'CASCADE_RUN_STATUS_IDLE', '2026-12-03 10:00:00', 'CONVERSATION_SOURCE_AUTOMATION'
    );
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'c-auto-tag', '', '', 0, 'CASCADE_RUN_STATUS_IDLE', '2026-12-03 10:00:00', ''
    );
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'c-normal-user', '', '', 0, 'CASCADE_RUN_STATUS_IDLE', '2026-12-03 10:00:00', ''
    );
    db.close();

    // 为 c-auto-tag 写入含 "automation" 字符串标签字段的 annotations/<id>.pb
    mkdirSync(join(env.appDataDir, 'annotations'), { recursive: true });
    const tagBytes = Buffer.from('automation', 'utf8');
    const pbBuf = Buffer.concat([Buffer.from([0x12, tagBytes.length]), tagBytes]);
    writeFileSync(join(env.appDataDir, 'annotations', 'c-auto-tag.pb'), pbBuf);

    // 均设置为 180K ctx 且闲置 90 分钟（超过 150K / 60m 冷启动线）
    const staleAt = now - 90 * 60_000;
    for (const cid of ['c-auto-src', 'c-auto-tag', 'c-auto-payload', 'c-normal-user']) {
      env.setConvGen(cid, { modelName: 'gemini-4-neon-xhigh', ctxTokens: 180000, lastRequestMs: staleAt });
    }
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, fiveHourReset: now + 3600_000, now });

    // 1) 普通用户会话照常触发仅闲置冷启动（默认 warn；配置 terminate 时拦截）
    const normalRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-normal-user',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(normalRes.terminationBehavior, undefined);
    assert.match(normalRes.injectSteps[0].systemMessage.systemMessage, /180K/);

    // 2) SQLite source / annotation tag / Hook payload 识别的定时自动化会话均默认豁免冷启动熔断/提醒
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-src',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '每日巡检'
    }, { ...env, now }), {});

    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-tag',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '每周汇总'
    }, { ...env, now }), {});

    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-payload',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      source: 'automation',
      lastUserInput: '每小时同步'
    }, { ...env, now }), {});

    // 3) 显式关闭 exemptAutomationColdStart 后恢复冷启动拦截（配置 coldStartIdleAction: 'terminate' 验证硬熔断）
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { exemptAutomationColdStart: false, coldStartIdleAction: 'terminate' } } }
    }, { dataDir: env.dataDir });
    const blockedAuto = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-src',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '每日巡检'
    }, { ...env, now });
    assert.equal(blockedAuto.terminationBehavior, 'terminate');

    // 4) 恢复默认豁免，并验证定时自动化会话触达低配额强收尾时使用简洁自动化刹车提示（不要求写交接板）
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { exemptAutomationColdStart: true } } }
    }, { dataDir: env.dataDir });
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 50, fiveHourReset: now + 3600_000, now: now + 1000 });
    const lowQuotaAuto = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-src',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '每日巡检'
    }, { ...env, now: now + 1000 });
    const autoMsg = lowQuotaAuto.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(autoMsg, /定时自动化会话/);
    assert.match(autoMsg, /无需创建 \.tiangong\/execution-board\.md/);
    const latestEvt = readEvents({ dataDir: env.dataDir })[0];
    assert.equal(latestEvt?.target, '定时自动化强收尾');
  } finally {
    env.cleanup();
  }
});

test('PreInvocation 通道 D（UI Craft）: 双信号唤醒、Preset 预判、去重/压缩重注、零误触发、逃生口、覆写恢复与通道 A 提示', () => {
  const env = createFixtureEnv();
  const now = 1_797_000_000_000;
  const writeConvTranscript = (convId, entries) => {
    const dir = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  };
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 1) 纯后端/PLC/SQL 与纯问答/讨论、docs/review.html 与反引号 /ui-craft：全部零注入且零写盘
    const zeroCases = [
      ['c-uc-zero-1', '写一个 PLC OPC UA 数据采集后台服务和 SQL 查询'],
      ['c-uc-zero-2', '优化订单列表查询接口的 SQL 性能'],
      ['c-uc-zero-3', '什么是 CSS Grid 布局'],
      ['c-uc-zero-4', '怎么看这个前端页面的设计'],
      ['c-uc-zero-5', '讨论一下前端弹窗组件要不要重做'],
      ['c-uc-zero-6', '仅评估当前控制台界面的样式问题，不要动手'],
      ['c-uc-zero-7', '文档里 `/ui-craft` 触发条件怎么写的？'],
      ['c-uc-zero-8', '调整 docs/review.html 的排版和样式'],
      ['c-uc-zero-9', 'React 页面样式怎么配？'],
      ['c-uc-zero-10', 'fix stateless auth service in backend'],
      ['c-uc-zero-11', 'build serverless API with dotnet'],
      ['c-uc-zero-12', 'optimize headless PLC worker'],
      ['c-uc-zero-13', 'refactor reactive stream in C# backend'],
      ['c-uc-zero-14', '调整 docs\\review.html 的排版和样式'],
      ['c-uc-zero-15', '调整 ./docs/review.html 的排版和样式'],
      ['c-uc-zero-16', '调整 D:/proj/docs/review.html 的排版和样式']
    ];
    for (const [cid, prompt] of zeroCases) {
      const res = dispatchHookEvent('PreInvocation', {
        conversationId: cid,
        invocationNum: 0,
        lastUserInput: prompt
      }, { ...env, now });
      assert.deepEqual(res, {}, `非前端或讨论场景不应触发注入: ${prompt}`);
      assert.equal(
        existsSync(join(env.dataDir, 'state', `${cid}.json`)),
        false,
        `零注入场景绝不应落盘写入状态文件: ${cid}`
      );
    }

    // 1.1) M1：紧邻中文技术词仍命中，且 community 不再误判为游戏HUD
    const zhCssHit = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-zh-css',
      invocationNum: 0,
      lastUserInput: '修一下CSS样式'
    }, { ...env, now });
    assert.equal(zhCssHit.injectSteps?.length, 1);
    assert.match(zhCssHit.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);

    const communityHit = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-community',
      invocationNum: 0,
      lastUserInput: '优化 community 表格布局'
    }, { ...env, now });
    assert.equal(communityHit.injectSteps?.length, 1);
    assert.match(communityHit.injectSteps[0].systemMessage.systemMessage, /推荐 Preset：B端PC/);

    // 2) 信号 A（invocationNum === 0）命中前端改造意图 + B端PC Preset + .tiangong/design-system.md 探测（严格 3-4 行、无 metadata）
    const wsB = join(env.root, 'ws-b-pc');
    mkdirSync(join(wsB, '.tiangong'), { recursive: true });
    writeFileSync(join(wsB, 'package.json'), JSON.stringify({ dependencies: { antd: '^5.0.0', echarts: '^5.5.0' } }), 'utf8');
    writeFileSync(join(wsB, '.tiangong', 'design-system.md'), '# Design System\n', 'utf8');

    const sigA = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-siga',
      workspacePaths: [wsB],
      invocationNum: 0,
      lastUserInput: '帮我优化弹窗和表格交互，去掉模板味'
    }, { ...env, now });
    assert.equal(sigA.injectSteps?.length, 1);
    assert.deepEqual(Object.keys(sigA.injectSteps[0].systemMessage), ['systemMessage']);
    const sigAMsg = sigA.injectSteps[0].systemMessage.systemMessage;
    assert.match(sigAMsg, /skills\/ui-craft\/SKILL\.md/);
    assert.match(sigAMsg, /推荐 Preset：B端PC/);
    assert.ok(sigAMsg.includes('.tiangong/design-system.md'));
    assert.match(sigAMsg, /modern-web-guidance/);
    assert.match(sigAMsg, /#skip-ui-craft/);
    assert.equal(sigAMsg.split('\n').length, 4);

    // 同会话再次前端提问应去重，不再重复注入
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-siga',
      workspacePaths: [wsB],
      invocationNum: 0,
      lastUserInput: '再调一下筛选表单布局'
    }, { ...env, now: now + 100 }), {});

    // 触发上下文压缩（CHECKPOINT）后自动重注，再调则重新去重
    writeConvTranscript('c-uc-siga', [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted' }
    ]);
    const sigACompact = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-siga',
      workspacePaths: [wsB],
      invocationNum: 0,
      lastUserInput: '继续优化表单样式'
    }, { ...env, now: now + 200 });
    assert.equal(sigACompact.injectSteps?.length, 1);
    assert.match(sigACompact.injectSteps[0].systemMessage.systemMessage, /压缩后锚点重注·UI Craft/);
    assert.match(sigACompact.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-siga',
      workspacePaths: [wsB],
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 300 }), {});

    // 3) 其余 3 套 Preset 预判 + 无 design-system.md 时严格 3 行
    const wsMobile = join(env.root, 'ws-mobile');
    mkdirSync(wsMobile, { recursive: true });
    writeFileSync(join(wsMobile, 'package.json'), JSON.stringify({ dependencies: { vant: '^4.0.0', 'vite-plugin-pwa': '^0.20.0' } }), 'utf8');
    const mobileInject = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-mobile',
      workspacePaths: [wsMobile],
      invocationNum: 0,
      lastUserInput: '优化列表和底部导航交互'
    }, { ...env, now });
    const mobileMsg = mobileInject.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(mobileMsg, /推荐 Preset：企微移动PWA/);
    assert.equal(mobileMsg.split('\n').length, 3);

    const wsAi = join(env.root, 'ws-ai');
    mkdirSync(wsAi, { recursive: true });
    writeFileSync(join(wsAi, 'mcp_config.json'), '{}', 'utf8');
    const aiInject = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-ai',
      workspacePaths: [wsAi],
      invocationNum: 0,
      lastUserInput: '优化侧边栏面板样式'
    }, { ...env, now });
    assert.match(aiInject.injectSteps?.[0]?.systemMessage?.systemMessage || '', /推荐 Preset：AI工具与控制台/);

    const wsHud = join(env.root, 'ws-hud');
    mkdirSync(wsHud, { recursive: true });
    writeFileSync(join(wsHud, 'package.json'), JSON.stringify({ dependencies: { phaser: '^3.80.0' } }), 'utf8');
    const hudInject = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-hud',
      workspacePaths: [wsHud],
      invocationNum: 0,
      lastUserInput: '调整状态组件布局'
    }, { ...env, now });
    assert.match(hudInject.injectSteps?.[0]?.systemMessage?.systemMessage || '', /推荐 Preset：游戏HUD/);

    // 4) 显式 /ui-craft 触发 + 反引号内前端文件名改写意图保留
    const cmdInject = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-cmd',
      invocationNum: 0,
      lastUserInput: '/ui-craft 帮我看下这个抽屉交互'
    }, { ...env, now });
    assert.equal(cmdInject.injectSteps?.length, 1);
    assert.match(cmdInject.injectSteps[0].systemMessage.systemMessage, /显式指令 \/ui-craft/);

    const inlineFileInject = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-inline-file',
      invocationNum: 0,
      lastUserInput: '改一下 `OrderList.vue`'
    }, { ...env, now });
    assert.equal(inlineFileInject.injectSteps?.length, 1);
    assert.match(inlineFileInject.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);

    // 5) 信号 B（invocationNum >= 1 写文件轨迹兜底）：纯只读 .vue / .tsx 零唤醒；出现前端写操作（edit_file/write_file）后自动唤醒；docs/review.html 不误触发
    const convVue = 'c-uc-trail-vue';
    writeConvTranscript(convVue, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/components/OrderTable.vue' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convVue,
      invocationNum: 0,
      lastUserInput: '帮我接上昨天那个模块'
    }, { ...env, now }), {});
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convVue,
      invocationNum: 1,
      lastUserInput: '帮我接上昨天那个模块'
    }, { ...env, now }), {}, '纯只读 .vue 文件不得再唤醒 UI Craft');
    writeConvTranscript(convVue, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/components/OrderTable.vue' } }] },
      { type: 'PLANNER_RESPONSE', step_index: 3, tool_calls: [{ name: 'edit_file', args: { Path: 'src/components/OrderTable.vue' } }] }
    ]);
    const trailVue = dispatchHookEvent('PreInvocation', {
      conversationId: convVue,
      invocationNum: 2,
      lastUserInput: '帮我接上昨天那个模块'
    }, { ...env, now });
    assert.equal(trailVue.injectSteps?.length, 1);
    assert.match(trailVue.injectSteps[0].systemMessage.systemMessage, /前端文件轨迹/);
    assert.match(trailVue.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);

    for (const [cid, toolName, filePath] of [
      ['c-uc-trail-tsx', 'write_file', 'src/views/EditorModal.tsx'],
      ['c-uc-trail-css', 'edit_file', 'src/styles/panel.css']
    ]) {
      writeConvTranscript(cid, [
        { type: 'USER_INPUT', step_index: 1 },
        { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: toolName, args: { Path: filePath } }] }
      ]);
      const hit = dispatchHookEvent('PreInvocation', {
        conversationId: cid,
        invocationNum: 1,
        lastUserInput: '继续处理'
      }, { ...env, now });
      assert.equal(hit.injectSteps?.length, 1, `${filePath} 写操作应触发信号 B`);
    }

    writeConvTranscript('c-uc-trail-tsx-ro', [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'view_file', args: { Path: 'src/views/EditorModal.tsx' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-trail-tsx-ro',
      invocationNum: 1,
      lastUserInput: '继续处理'
    }, { ...env, now }), {}, 'view_file 只读 .tsx 不得唤醒 UI Craft');

    const convDocsHtml = 'c-uc-trail-docs';
    writeConvTranscript(convDocsHtml, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'docs/review.html' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convDocsHtml,
      invocationNum: 1,
      lastUserInput: '继续处理'
    }, { ...env, now }), {});
    assert.equal(existsSync(join(env.dataDir, 'state', `${convDocsHtml}.json`)), false);

    // 5.1) M2：仅评估/纯讨论在 inv >= 1 仅读前端文件不得击穿零注入；后续发生真实前端写入或非讨论态才唤醒；压缩后纯讨论仅读不重注
    const convReadOnlyEval = 'c-uc-readonly-eval';
    writeConvTranscript(convReadOnlyEval, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/ui/styles.css' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convReadOnlyEval,
      invocationNum: 0,
      lastUserInput: '仅评估当前控制台界面的样式问题，不要动手'
    }, { ...env, now }), {});
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convReadOnlyEval,
      invocationNum: 1,
      lastUserInput: '仅评估当前控制台界面的样式问题，不要动手'
    }, { ...env, now }), {});
    assert.equal(existsSync(join(env.dataDir, 'state', `${convReadOnlyEval}.json`)), false);

    // 同会话出现真实前端写入后 inv2 正常唤醒
    writeConvTranscript(convReadOnlyEval, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/ui/styles.css' } }] },
      { type: 'PLANNER_RESPONSE', step_index: 3, tool_calls: [{ name: 'edit_file', args: { Path: 'src/ui/styles.css', Target: 'a', Replacement: 'b' } }] }
    ]);
    const afterWriteHit = dispatchHookEvent('PreInvocation', {
      conversationId: convReadOnlyEval,
      invocationNum: 2,
      lastUserInput: '仅评估当前控制台界面的样式问题，不要动手'
    }, { ...env, now });
    assert.equal(afterWriteHit.injectSteps?.length, 1);
    assert.match(afterWriteHit.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);

    // 压缩后纯讨论仅 read_file 不重注
    writeConvTranscript(convReadOnlyEval, [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted' },
      { type: 'USER_INPUT', step_index: 3 },
      { type: 'PLANNER_RESPONSE', step_index: 4, tool_calls: [{ name: 'read_file', args: { Path: 'src/ui/styles.css' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convReadOnlyEval,
      invocationNum: 1,
      lastUserInput: '仅评估当前控制台界面的样式问题，不要动手'
    }, { ...env, now: now + 50 }), {});

    // 6) #skip-ui-craft 逃生口跳过（反引号引用 `#skip-ui-craft` 不跳过）、子会话豁免、低配额豁免
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-skip',
      invocationNum: 0,
      lastUserInput: '优化前端弹窗样式 #skip-ui-craft'
    }, { ...env, now }), {});
    assert.equal(existsSync(join(env.dataDir, 'state', 'c-uc-skip.json')), false);

    const quotedSkip = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-quoted-skip',
      invocationNum: 0,
      lastUserInput: '帮我优化前端页面并保留 `#skip-ui-craft` 文案'
    }, { ...env, now });
    assert.equal(quotedSkip.injectSteps?.length, 1);

    env.addChild('c-uc-child', 'worker-ui', 'c-uc-siga', 0, 'CASCADE_RUN_STATUS_RUNNING');
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-child',
      invocationNum: 0,
      lastUserInput: '/ui-craft 优化弹窗样式'
    }, { ...env, now }), {});

    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 80, fiveHourReset: now + 3600_000, now });
    const lowQuotaRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-lowq',
      invocationNum: 0,
      lastUserInput: '优化前端页面样式'
    }, { ...env, now });
    const lowQuotaMsg = lowQuotaRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(lowQuotaMsg, /强收尾/);
    assert.equal(/UI Craft 唤醒/.test(lowQuotaMsg), false);

    // 6.1) M3：3%~5% 低配额保护区（fiveHourPct: 4.0）单会话不触发强收尾，仍必须豁免 UI Craft 自动唤醒且零写盘（即使存在真实 transcript.jsonl）；但非默认态关闭覆写声明照常下发
    writeConvTranscript('c-uc-lowq4', [{ type: 'USER_INPUT', step_index: 1 }]);
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 80, fiveHourReset: now + 3600_000, now });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-lowq4',
      invocationNum: 0,
      lastUserInput: '优化前端页面样式'
    }, { ...env, now }), {});
    assert.equal(existsSync(join(env.dataDir, 'state', 'c-uc-lowq4.json')), false);

    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: false } } } }, { dataDir: env.dataDir });
    const lowQ4Override = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-uc-lowq4-override',
      invocationNum: 0,
      lastUserInput: '查一下日志'
    }, { ...env, now });
    assert.equal(lowQ4Override.injectSteps?.length, 1);
    assert.match(lowQ4Override.injectSteps[0].systemMessage.systemMessage, /前端交互工艺护卫（UI Craft）: 关闭/);
    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: true, autoInjectEnabled: true, staticAuditEnabled: true } } } }, { dataDir: env.dataDir });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now: now + 500 });

    // 7) 通道 D 非默认态覆写声明与恢复默认声明
    const convMode = 'c-uc-mode';
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convMode,
      invocationNum: 0,
      lastUserInput: '查一下日志'
    }, { ...env, now: now + 500 }), {});
    assert.equal(existsSync(join(env.dataDir, 'state', `${convMode}.json`)), false);

    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: false } } } }, { dataDir: env.dataDir });
    const ucOff = dispatchHookEvent('PreInvocation', {
      conversationId: convMode,
      invocationNum: 0,
      lastUserInput: '帮我优化前端页面样式'
    }, { ...env, now: now + 600 });
    assert.equal(ucOff.injectSteps?.length, 1);
    assert.match(ucOff.injectSteps[0].systemMessage.systemMessage, /前端交互工艺护卫（UI Craft）: 关闭/);

    // 同态去重且不自动唤醒
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convMode,
      invocationNum: 0,
      lastUserInput: '/ui-craft 再调一下弹窗'
    }, { ...env, now: now + 700 }), {});

    // 切换为仅审查静态扫描（audit_only）：补推覆写声明且仍关闭自动唤醒
    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: true, autoInjectEnabled: false, staticAuditEnabled: true } } } }, { dataDir: env.dataDir });
    const ucAuditOnly = dispatchHookEvent('PreInvocation', {
      conversationId: convMode,
      invocationNum: 0,
      lastUserInput: '帮我优化前端页面样式'
    }, { ...env, now: now + 750 });
    assert.equal(ucAuditOnly.injectSteps?.length, 1);
    assert.match(ucAuditOnly.injectSteps[0].systemMessage.systemMessage, /仅保留审查静态扫描/);

    // 恢复默认开启态补发 1 行恢复声明
    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: true, autoInjectEnabled: true, staticAuditEnabled: true } } } }, { dataDir: env.dataDir });
    const ucRestored = dispatchHookEvent('PreInvocation', {
      conversationId: convMode,
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 800 });
    assert.equal(ucRestored.injectSteps?.length, 1);
    assert.match(ucRestored.injectSteps[0].systemMessage.systemMessage, /前端交互工艺护卫（UI Craft）: 已恢复开启/);

    // 8) 通道 A（Swarm）小增强：活跃且绑定含前端切片 writeScopes 的蓝图时，附加 1 行 ui-craft 路径提示
    const wsSwarmUi = join(env.root, 'ws-swarm-ui');
    mkdirSync(wsSwarmUi, { recursive: true });
    const convSwarmUi = 'c-uc-swarm-bp';
    const uiPlan = {
      kind: 'engineering',
      projectTitle: '前端改造工程',
      goal: '重构列表组件',
      envCheck: { checked: true, available: ['node'] },
      phases: [{
        id: 'P1',
        title: '界面切片',
        stages: {
          build: {
            waves: [{
              id: 'W1',
              slices: [{ id: 'W1-S1', owner: 'ui-worker', writeScopes: ['src/components/Panel.vue'], verifyCmd: 'npm test' }]
            }]
          },
          review: { invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['web'], scenarios: ['打开面板'] },
          land: { regressionCmd: 'npm test' }
        }
      }]
    };
    assert.ok(initBlueprint(uiPlan, { workspaceRoot: wsSwarmUi, conversationId: convSwarmUi, dataDir: env.dataDir, now: now + 900 }).ok);

    const swarmUiOut = dispatchHookEvent('PreInvocation', {
      conversationId: convSwarmUi,
      workspacePaths: [wsSwarmUi],
      invocationNum: 0,
      lastUserInput: '/swarm 优化前端弹窗样式'
    }, { ...env, now: now + 910 });
    assert.equal(swarmUiOut.injectSteps?.length, 1);
    const swarmUiMsg = swarmUiOut.injectSteps[0].systemMessage.systemMessage;
    assert.match(swarmUiMsg, /天工实时配置表/);
    assert.match(swarmUiMsg, /swarm-playbook\/SKILL\.md/);
    assert.match(swarmUiMsg, /skills\/ui-craft\/SKILL\.md/);

    // 8.1) M3：4% 低配额保护区下，通道 A 注入 Swarm 配表但不得附带 ui-craft 路径提示
    const convSwarmUiLowQ = 'c-uc-swarm-bp-lowq4';
    const wsSwarmUiLowQ = join(env.root, 'ws-swarm-ui-lowq');
    mkdirSync(wsSwarmUiLowQ, { recursive: true });
    assert.ok(initBlueprint(uiPlan, { workspaceRoot: wsSwarmUiLowQ, conversationId: convSwarmUiLowQ, dataDir: env.dataDir, now: now + 920 }).ok);
    env.setQuota({ fiveHourPct: 4.0, weeklyPct: 80, fiveHourReset: now + 3600_000, now: now + 930 });
    const swarmUiLowQOut = dispatchHookEvent('PreInvocation', {
      conversationId: convSwarmUiLowQ,
      workspacePaths: [wsSwarmUiLowQ],
      invocationNum: 0,
      lastUserInput: '/swarm 优化前端弹窗样式'
    }, { ...env, now: now + 930 });
    assert.equal(swarmUiLowQOut.injectSteps?.length, 1);
    const swarmUiLowQMsg = swarmUiLowQOut.injectSteps[0].systemMessage.systemMessage;
    assert.match(swarmUiLowQMsg, /天工实时配置表/);
    assert.equal(/skills\/ui-craft\/SKILL\.md/.test(swarmUiLowQMsg), false);
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(run_command): 仓库卫生提交前门禁优先拦截、普通命令零误拦、#skip-hygiene 放行并衔接日常审查门禁', () => {
  const env = createFixtureEnv();
  const now = 1_797_500_000_000;
  const writeConvTranscript = (convId, entries) => {
    const dir = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  };
  const makeSubstantiveEdit = (stepIndex, filePath, lineCount = 10) => ({
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'edit_file',
      args: {
        Path: filePath,
        Target: 'const oldVal = 0;',
        Replacement: Array.from({ length: lineCount }, (_, idx) => `const v${idx} = ${idx};`).join('\n')
      }
    }]
  });

  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    const wsRepo = join(env.root, 'ws-hygiene-repo');
    const wsClean = join(env.root, 'ws-clean-other');
    mkdirSync(join(wsRepo, 'src'), { recursive: true });
    mkdirSync(join(wsRepo, 'config'), { recursive: true });
    mkdirSync(wsClean, { recursive: true });

    execFileSync('git', ['-C', wsRepo, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
    writeFileSync(join(wsRepo, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['-C', wsRepo, 'add', '.gitkeep'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    // 写入 3 个实质模块 + 1 个带 UTF-8 BOM 的 JSON 硬伤并暂存
    writeFileSync(join(wsRepo, 'src', 'mod-a.mjs'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(wsRepo, 'src', 'mod-b.mjs'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(wsRepo, 'src', 'mod-c.mjs'), 'export const c = 3;\n', 'utf8');
    const bomJson = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"ok":false}\n', 'utf8')]);
    writeFileSync(join(wsRepo, 'config', 'bad.json'), bomJson);
    execFileSync('git', ['-C', wsRepo, 'add', 'src/mod-a.mjs', 'src/mod-b.mjs', 'src/mod-c.mjs', 'config/bad.json'], { stdio: 'ignore' });

    // 1) 非 commit 的普通命令即使仓库存在硬伤也绝不误拦
    const convMain = 'c-hook-hygiene-1';
    env.addChild(convMain, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMain, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 10),
      makeSubstantiveEdit(3, 'src/mod-b.mjs', 10),
      makeSubstantiveEdit(4, 'src/mod-c.mjs', 10)
    ]);

    for (const cmd of ['git status --short', 'npm test', 'echo "git commit -m fake"']) {
      const passNormal = dispatchHookEvent('PreToolUse', {
        conversationId: convMain,
        workspacePaths: [wsRepo],
        lastUserInput: '检查仓库状态',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      }, { ...env, now });
      assert.deepEqual(passNormal, { decision: 'allow' }, `普通命令不应被提交前门禁误拦: ${cmd}`);
    }

    // 2) git commit 命中硬伤时优先被 repo-hygiene-guard 拦截（不先走 daily-review-guard）
    const hygieneDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convMain,
      workspacePaths: [wsRepo],
      lastUserInput: '提交全部改动',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: add modules"' } }
    }, { ...env, now: now + 10 });
    assert.equal(hygieneDeny.decision, 'deny');
    assert.match(hygieneDeny.reason, /天工仓库卫生门禁·提交前拦截/);
    assert.match(hygieneDeny.reason, /config\/bad\.json:1/);
    assert.match(hygieneDeny.reason, /json_utf8_bom/);
    assert.match(hygieneDeny.reason, /#skip-hygiene/);

    const eventsAfterFirst = readEvents({ dataDir: env.dataDir, limit: 20 });
    assert.ok(eventsAfterFirst.some((e) => e.rule === 'repo_hygiene_before_commit' && e.action === 'deny'));
    assert.equal(eventsAfterFirst.some((e) => e.rule === 'daily_review_before_commit'), false);

    // 3) 即使主工作区传另一个干净目录，git -C <wsRepo> commit 仍精准扫描目标仓库并拦截
    const convDashC = 'c-hook-hygiene-dash-c';
    env.addChild(convDashC, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convDashC, [{ type: 'USER_INPUT', step_index: 1 }]);
    const dashCDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convDashC,
      workspacePaths: [wsClean],
      lastUserInput: '跨目录提交',
      toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wsRepo}" commit -m "feat: target repo"` } }
    }, { ...env, now: now + 20 });
    assert.equal(dashCDeny.decision, 'deny');
    assert.match(dashCDeny.reason, /天工仓库卫生门禁·提交前拦截/);
    assert.match(dashCDeny.reason, /config\/bad\.json:1/);

    // 4) 带 #skip-hygiene 跳过仓库卫生后，继续走日常代码审查门禁（因 3 个实质文件未盲审而被拦）
    const convSkipHygiene = 'c-hook-hygiene-skip';
    env.addChild(convSkipHygiene, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convSkipHygiene, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 10),
      makeSubstantiveEdit(3, 'src/mod-b.mjs', 10),
      makeSubstantiveEdit(4, 'src/mod-c.mjs', 10)
    ]);

    const fallthroughDailyDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipHygiene,
      workspacePaths: [wsRepo],
      lastUserInput: '确认误报直接提交 #skip-hygiene',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: skip hygiene"' } }
    }, { ...env, now: now + 30 });
    assert.equal(fallthroughDailyDeny.decision, 'deny');
    assert.match(fallthroughDailyDeny.reason, /天工日常代码审查门禁·提交前拦截/);
    assert.match(fallthroughDailyDeny.reason, /skills\/review\/SKILL\.md/);

    // 5) 同时携带 #skip-hygiene 与 #skip-review 时双门禁均放行
    const bothSkipped = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipHygiene,
      workspacePaths: [wsRepo],
      lastUserInput: '跳过双门禁直接提交 #skip-hygiene #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: ship"' } }
    }, { ...env, now: now + 40 });
    assert.deepEqual(bothSkipped, { decision: 'allow' });

    // 6) 未达日常审查阈值的小改动会话带 #skip-hygiene 应直接放行
    const convSmall = 'c-hook-hygiene-small';
    env.addChild(convSmall, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convSmall, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 3)
    ]);
    const smallSkipHygiene = dispatchHookEvent('PreToolUse', {
      conversationId: convSmall,
      workspacePaths: [wsRepo],
      lastUserInput: '小修提交 #skip-hygiene',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "fix: small"' } }
    }, { ...env, now: now + 50 });
    assert.deepEqual(smallSkipHygiene, { decision: 'allow' });
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(run_command): Major-3 回归 — -am "--dry-run"/-am "-h" 防绕过、-ah 零误拦与单行多仓不漏检第二仓', () => {
  const env = createFixtureEnv();
  const now = 1_797_600_000_000;
  const writeConvTranscript = (convId, entries) => {
    const dir = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  };
  const makeSubstantiveEdit = (stepIndex, filePath, lineCount = 10) => ({
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'edit_file',
      args: {
        Path: filePath,
        Target: 'const oldVal = 0;',
        Replacement: Array.from({ length: lineCount }, (_, idx) => `const v${idx} = ${idx};`).join('\n')
      }
    }]
  });
  const initRepo = (dir) => {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
    writeFileSync(join(dir, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.gitkeep'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  };

  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    const cleanRepo = join(env.root, 'clean-repo');
    const dirtyRepo = join(env.root, 'dirty-repo');
    const dirtyMultiRepo = join(env.root, 'dirty-multi-repo');
    initRepo(cleanRepo);
    initRepo(dirtyRepo);
    initRepo(dirtyMultiRepo);

    const realGh = ['ghp', 'Major3HookSecretToken123456'].join('_');
    // dirtyRepo: 已暂存干净 staged.txt，未暂存 tracked 文件 unstaged-leak.txt 含真实凭据
    writeFileSync(join(dirtyRepo, 'staged.txt'), 'v1\n', 'utf8');
    writeFileSync(join(dirtyRepo, 'unstaged-leak.txt'), 'clean\n', 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'staged.txt', 'unstaged-leak.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dirtyRepo, 'commit', '-m', 'base'], { stdio: 'ignore' });

    writeFileSync(join(dirtyRepo, 'staged.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'staged.txt'], { stdio: 'ignore' });
    writeFileSync(join(dirtyRepo, 'unstaged-leak.txt'), `token=${realGh}\n`, 'utf8');

    // dirtyMultiRepo: 已暂存含密文件 multi-leak.txt
    writeFileSync(join(dirtyMultiRepo, 'multi-leak.txt'), `secret=${realGh}\n`, 'utf8');
    execFileSync('git', ['-C', dirtyMultiRepo, 'add', 'multi-leak.txt'], { stdio: 'ignore' });

    // 1) git commit -am "--dry-run" 与 git commit -am "-h" 均必须识别并被拦截记录 repo_hygiene_before_commit
    assert.equal(isGitCommitCommand('git commit -am "--dry-run"'), true);
    assert.equal(isGitCommitCommand('git commit -am "-h"'), true);

    const convDryMsg = 'c-major3-am-dryrun';
    env.addChild(convDryMsg, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convDryMsg, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyDryMsg = dispatchHookEvent('PreToolUse', {
      conversationId: convDryMsg,
      workspacePaths: [dirtyRepo],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -am "--dry-run"' } }
    }, { ...env, now: now + 10 });
    assert.equal(denyDryMsg.decision, 'deny');
    assert.match(denyDryMsg.reason, /unstaged-leak\.txt:1/);
    assert.ok(readEvents({ dataDir: env.dataDir, rule: 'repo_hygiene_before_commit' }).some((e) => e.conversationId === convDryMsg && e.action === 'deny'));

    const convHelpMsg = 'c-major3-am-help';
    env.addChild(convHelpMsg, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convHelpMsg, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyHelpMsg = dispatchHookEvent('PreToolUse', {
      conversationId: convHelpMsg,
      workspacePaths: [dirtyRepo],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -am "-h"' } }
    }, { ...env, now: now + 20 });
    assert.equal(denyHelpMsg.decision, 'deny');
    assert.match(denyHelpMsg.reason, /unstaged-leak\.txt:1/);
    assert.ok(readEvents({ dataDir: env.dataDir, rule: 'repo_hygiene_before_commit' }).some((e) => e.conversationId === convHelpMsg && e.action === 'deny'));

    // 2) 非执行短参/长参（含 git commit -ah、-m"fix" --dry-run、-am"fix" --dry-run）即使在未审查中大型改动会话中也必须放行
    assert.equal(isGitCommitCommand('git commit -ah'), false);
    const convNonExec = 'c-major3-nonexec';
    env.addChild(convNonExec, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convNonExec, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/a.mjs', 25),
      makeSubstantiveEdit(3, 'src/b.mjs', 25),
      makeSubstantiveEdit(4, 'src/c.mjs', 25)
    ]);
    for (const cmd of [
      'git commit -ah',
      'git commit --dry-run',
      'git commit -m"fix" --dry-run',
      'git commit -am"fix" --dry-run',
      'git commit --help',
      'git commit --short',
      'git commit --porcelain'
    ]) {
      const allowRes = dispatchHookEvent('PreToolUse', {
        conversationId: convNonExec,
        workspacePaths: [dirtyRepo],
        lastUserInput: '查看提交帮助或演练',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      }, { ...env, now: now + 30 });
      assert.deepEqual(allowRes, { decision: 'allow' }, `非执行命令不应触发拦截: ${cmd}`);
    }

    // 3) 单行多仓：首仓 cleanRepo 干净，第二仓 dirtyMultiRepo / dirtyRepo 含硬伤 -> 必须拦截并命中第二仓硬伤文件
    const convMulti = 'c-major3-multi';
    env.addChild(convMulti, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMulti, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyMulti = dispatchHookEvent('PreToolUse', {
      conversationId: convMulti,
      workspacePaths: [cleanRepo],
      lastUserInput: '连续提交两个仓库',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `git -C "${cleanRepo}" commit --allow-empty -m ok && git -C "${dirtyMultiRepo}" commit -m leak` }
      }
    }, { ...env, now: now + 40 });
    assert.equal(denyMulti.decision, 'deny');
    assert.match(denyMulti.reason, /multi-leak\.txt:1/);

    const convMultiUnstaged = 'c-major3-multi-unstaged';
    env.addChild(convMultiUnstaged, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMultiUnstaged, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyMultiUnstaged = dispatchHookEvent('PreToolUse', {
      conversationId: convMultiUnstaged,
      workspacePaths: [cleanRepo],
      lastUserInput: '连续提交两个仓库',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `git -C "${cleanRepo}" commit --allow-empty -m ok && git -C "${dirtyRepo}" commit -am leak` }
      }
    }, { ...env, now: now + 50 });
    assert.equal(denyMultiUnstaged.decision, 'deny');
    assert.match(denyMultiUnstaged.reason, /unstaged-leak\.txt:1/);
  } finally {
    env.cleanup();
  }
});

test('Stop 门禁 1 回归: final-auditor 识别、防业务 audit 词误放行与 completed 蓝图全阶段审完才豁免', () => {
  const env = createFixtureEnv();
  const now = 1_760_020_000_000;
  try {
    // 1) 晚于 fixer-final 完成的 final-auditor 必须被识别为本批次独立审查员并放行
    const convAuditPass = 'c-stop-auditor-pass';
    env.addChild('w-impl-1', 'fixer-final', convAuditPass, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:00:00Z');
    env.addChild('w-audit-1', 'final-auditor', convAuditPass, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:05:00Z');
    const resAuditPass = dispatchHookEvent('Stop', {
      conversationId: convAuditPass,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now });
    assert.deepEqual(resAuditPass, {}, 'final-auditor 晚于实施 worker 时应识别为已审查放行');

    // 2) 反向对照：名字含 audit/review 子串或 fixer 组合的业务实施员绝不能误判为审查员
    const convAuditBiz = 'c-stop-audit-biz-impl';
    env.addChild('w-biz-audit', 'audit-log-writer', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:00:00Z');
    env.addChild('w-biz-hyg', 'hygiene-audit-cli', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:01:00Z');
    env.addChild('w-biz-prev', 'preview-panel', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:02:00Z');
    env.addChild('w-biz-ui', 'review-ui-page', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:03:00Z');
    env.addChild('w-biz-fix1', 'review-fixer', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:04:00Z');
    env.addChild('w-biz-fix2', 'auditor-fixer', convAuditBiz, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:05:00Z');
    const resAuditBiz = dispatchHookEvent('Stop', {
      conversationId: convAuditBiz,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: now + 1000 });
    assert.equal(resAuditBiz.decision, 'continue', '含 audit/preview/review-ui/fixer 的业务实施员绝不能被误判为审查员跳过门禁');

    // 3) 旧工程只手填全阶段 completed，不能替代本批末位 fixer 的独立复审。
    const wsClosedOk = join(env.root, 'ws-bp-closed-ok');
    mkdirSync(join(wsClosedOk, '.tiangong'), { recursive: true });
    const convBpClosedOk = 'c-stop-bp-closed-ok';
    writeFileSync(join(wsClosedOk, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
      version: 1,
      id: 'bp-closed-ok',
      kind: 'engineering',
      status: 'completed',
      activeConversationId: convBpClosedOk,
      phases: [{
        id: 'P1',
        title: '阶段一',
        status: 'completed',
        stages: {
          freeze: { status: 'completed' },
          build: { status: 'completed' },
          review: { status: 'completed' },
          verify: { status: 'completed' },
          land: { status: 'completed' }
        }
      }]
    }), 'utf8');
    env.addChild('w-fixer-late', 'fixer-final', convBpClosedOk, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:10:00Z');
    const resBpClosedOk = dispatchHookEvent('Stop', {
      conversationId: convBpClosedOk,
      workspacePaths: [wsClosedOk],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: now + 2000 });
    assert.equal(resBpClosedOk.decision, 'continue', '历史完成标记不能用作审查豁免');

    // 4) 反向对照：蓝图 status=completed 但存在 review=pending（未审强关）严禁豁免，必须拦截提醒
    const wsClosedSkip = join(env.root, 'ws-bp-closed-unreviewed');
    mkdirSync(join(wsClosedSkip, '.tiangong'), { recursive: true });
    const convBpClosedSkip = 'c-stop-bp-closed-unreviewed';
    writeFileSync(join(wsClosedSkip, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
      version: 1,
      id: 'bp-closed-unreviewed',
      kind: 'engineering',
      status: 'completed',
      activeConversationId: convBpClosedSkip,
      phases: [{
        id: 'P1',
        title: '阶段一',
        status: 'completed',
        stages: {
          freeze: { status: 'completed' },
          build: { status: 'completed' },
          review: { status: 'pending' },
          verify: { status: 'completed' },
          land: { status: 'completed' }
        }
      }]
    }), 'utf8');
    env.addChild('w-impl-unrev', 'l2-worker', convBpClosedSkip, 1, 'CASCADE_RUN_STATUS_IDLE', '2026-12-10T10:10:00Z');
    const resBpClosedSkip = dispatchHookEvent('Stop', {
      conversationId: convBpClosedSkip,
      workspacePaths: [wsClosedSkip],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { ...env, now: now + 3000 });
    assert.equal(resBpClosedSkip.decision, 'continue', '未完成 review 即强制 close 的蓝图绝不可绕过 Gate 1');
  } finally {
    env.cleanup();
  }
});

test('Stop 已核验工程：同一候选的末位 fixer 退役较晚也不触发普通成员名门禁', () => {
  const env = createFixtureEnv();
  const now = Date.now();
  try {
    const workspaceRoot = join(env.root, 'ws-bp-verified');
    const conversationId = 'c-stop-bp-verified';
    mkdirSync(workspaceRoot);
    const proof = createBlueprintProof({ ...env, workspaceRoot, conversationId, now: now + 4000 });
    const started = initBlueprint({
      kind: 'engineering', goal: '核实收尾豁免', envCheck: { checked: true },
      phases: [{ id: 'P1', stages: {
        build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'fixer-final', writeScopes: ['src/a.mjs'], verifyCmd: 'npm test' }] }] },
        review: { invariants: ['导出值正确'] }, verify: { entryPoints: ['cli'] }, land: { regressionCmd: 'npm test' }
      } }]
    }, proof.opts());
    assert.equal(started.ok, true, JSON.stringify(started.validation));
    assert.equal(proof.land('P1').blueprintStatus, 'completed');
    const db = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
    try {
      const changed = db.prepare('UPDATE conversation_summaries SET last_modified_time=? WHERE parent_conversation_id=? AND agent_name=?')
        .run(new Date(now + 5000).toISOString(), conversationId, 'fixer-final');
      assert.equal(changed.changes, 1);
    } finally { db.close(); }
    const resVerified = dispatchHookEvent('Stop', {
      conversationId, workspacePaths: [workspaceRoot], terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true, continuationActive: false, executionNum: 0, lastUserInput: '收尾'
    }, { ...env, now: now + 6000 });
    assert.deepEqual(resVerified, {}, '有真实凭据的 completed 工程不应重复唤起补审');
  } finally {
    env.cleanup();
  }
});
