import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

import {
  BLUEPRINT_REL_PATH,
  advanceBlueprintStage,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  checkBlueprintWorkspaceScopeAsync,
  checkWriteScopesConflict,
  closeBlueprint,
  computeBlueprintHash,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  reassignBlueprintSlice,
  setBlueprintPaused,
  renderExecutionBoardMarkdown,
  resolveBlueprintPath,
  sanitizeBlueprint,
  scopesOverlap,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { buildRelayPrompt, markRelayStageCompleted, readRelayState, updateRelayState } from '../src/core/relay.mjs';
import { readSessionFleet, readSessionFleetAsync } from '../src/core/fleet-view.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

function createBlueprintFixtureEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-bp-'));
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
      db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time) VALUES (?, ?, ?, ?, ?, ?)').run(
        convId, agentName, parentId, killed, status, '2026-12-09 12:00:00'
      );
      db.close();
    },
    setConvGen(convId, { modelName = 'gemini-4-neon-xhigh', ctxTokens = 100_000, lastRequestMs = Date.now() }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
      db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      const genBlob = buildGenMetadataBlob({
        modelName,
        inputTokens: Math.min(10000, ctxTokens),
        cacheReadTokens: Math.max(0, ctxTokens - 10000),
        stepIndex: 1
      });
      const stepBlob = buildStepMetadataBlob(lastRequestMs);
      db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (1, ?)').run(genBlob);
      db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (1, ?)').run(stepBlob);
      db.close();
    },
    setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() }) {
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify({
        updatedAt: now,
        fiveHour: { remainingPct: fiveHourPct, ts: now, resetTimeMs: now + 3600_000 },
        weekly: { remainingPct: weeklyPct, ts: now, resetTimeMs: now + 86400_000 }
      }), 'utf8');
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeSampleEngineeringBlueprint(overrides = {}) {
  return {
    kind: 'engineering',
    projectTitle: '蓝图闭环测试',
    goal: '完成模块 A/B 改造并通过真机实测',
    nonGoals: ['不重构历史迁移脚本'],
    charterFiles: ['docs/spec.md'],
    workspaceMode: 'inherit',
    envCheck: {
      checked: true,
      available: ['node 22', 'npm test'],
      gaps: []
    },
    phases: [
      {
        id: 'P1',
        title: '核心引擎落地',
        stages: {
          freeze: {
            sharedFiles: ['src/shared/types.mjs'],
            contracts: ['冻结 FooContract 接口']
          },
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  {
                    id: 'S1',
                    title: '实现模块 A',
                    owner: 'worker-a',
                    tier: 'L2',
                    writeScopes: ['src/mod-a/'],
                    verifyCmd: 'node --test test/mod-a.test.mjs'
                  },
                  {
                    id: 'S2',
                    title: '实现模块 B',
                    owner: 'worker-b',
                    tier: 'L2',
                    writeScopes: ['src/mod-b/index.mjs'],
                    verifyCmd: 'node --test test/mod-b.test.mjs'
                  }
                ]
              }
            ]
          },
          review: {
            strategy: 'single',
            invariants: ['不得引入循环依赖', '零静默吞异常']
          },
          verify: {
            mode: 'live',
            entryPoints: ['dist/cli.mjs'],
            scenarios: ['真实运行 CLI 并核对落盘文件']
          },
          land: {
            regressionCmd: 'npm test',
            commitStrategy: 'P1 全绿后单 commit'
          }
        }
      }
    ],
    ...overrides
  };
}

test('自主编排：派工方式进审批与执行板，旧图保持原指纹，禁止借新建覆盖在途计划', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-a' };
  const input = makeSampleEngineeringBlueprint({ orchestration: 'hybrid', routingReason: '契约冻结后可分别验证' });
  const first = initBlueprint(input, ctx);
  assert.equal(first.ok, true);
  const old = sanitizeBlueprint(makeSampleEngineeringBlueprint());
  assert.ok(!old.orchestration);
  assert.notEqual(first.blueprint.approvalHash, computeBlueprintHash(old));
  assert.match(readFileSync(first.boardPath, 'utf8'), /hybrid.*契约冻结/);
  assert.equal(validateBlueprint({ ...input, orchestration: 'unknown' }).ok, false);
  assert.equal(initBlueprint(input, { ...ctx, conversationId: 'root-b' }).ok, false);
  assert.equal(advanceBlueprintStage({ ...ctx, stage: 'freeze', conversationId: 'root-b' }).ok, false);
  assert.equal(approveBlueprint({ ...ctx, conversationId: 'root-b' }).ok, false);
  assert.equal(closeBlueprint({ ...ctx, conversationId: 'root-b', abandoned: true }).ok, false);
  assert.equal(readBlueprint(first.blueprintPath).activeConversationId, 'root-a');
});

test('自主编排：单靠状态和协调者声明不能越过独立审查、验证、终审或接力', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-a' };
  const input = makeSampleEngineeringBlueprint({ orchestration: 'swarm', routingReason: '多线返修' });
  const first = initBlueprint(input, ctx);
  assert.ok(first.ok);
  for (const stage of ['review','verify','land']) {
    assert.equal(advanceBlueprintStage({ ...ctx, stage, cleanZero: true, evidence: '我已验收' }).ok, false, stage);
  }
  assert.equal(closeBlueprint(ctx).ok, false);
  execFileSync('git', ['init', '-q', env.workspaceRoot]);
  assert.ok(advanceBlueprintStage({ ...ctx, stage: 'freeze' }).ok);
  assert.ok(initBlueprint(input, ctx).ok);
  assert.equal(readBlueprint(first.blueprintPath).phases[0].stages.freeze.status, 'completed');
  assert.equal(initBlueprint({ ...input, goal: '换个任务' }, ctx).ok, false);
  assert.equal(initBlueprint({ ...input, orchestration: undefined }, ctx).ok, false);
});

test('自主编排：暂停、重启仍保留预占，未确认退役禁止转权，替补只能接管原范围', t => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-swap' };
  execFileSync('git', ['init', '-q', env.workspaceRoot]);
  const first = initBlueprint(makeSampleEngineeringBlueprint({ orchestration: 'swarm' }), ctx);
  assert.equal(first.ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, stage: 'freeze' }).ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, sliceId: 'S1', status: 'in_progress' }).ok, true);
  assert.equal(setBlueprintPaused({ ...ctx, paused: true }).ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, sliceId: 'S1' }).ok, false);
  assert.equal(setBlueprintPaused({ ...ctx, paused: false, conversationId: 'other' }).ok, false);
  assert.ok(setBlueprintPaused({ ...ctx, paused: false }).ok);
  const swap = () => reassignBlueprintSlice({ ...ctx, sliceId: 'S1', owner: 'fixer-a', reason: '原作者离线且差异已核实' });
  assert.equal(swap().ok, false);
  const db = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
  db.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT 'ledger'; ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER DEFAULT 0;");
  db.exec("INSERT INTO conversation_summaries(conversation_id,agent_name,parent_conversation_id,status) VALUES ('root-swap','','','CASCADE_RUN_STATUS_RUNNING'), ('author-a','worker-a','root-swap','CASCADE_RUN_STATUS_IDLE')");
  assert.equal(swap().ok, false, '仅空闲不转权');
  db.exec("UPDATE conversation_summaries SET killed=1 WHERE conversation_id='author-a'");
  db.close();
  assert.equal(swap().ok, true);
  const bp = readBlueprint(first.blueprintPath);
  const slice = bp.phases[0].stages.build.waves[0].slices[0];
  assert.equal(slice.transfer.from, 'worker-a');
  assert.equal(slice.owner, 'fixer-a');
  assert.deepEqual(slice.writeScopes, first.blueprint.phases[0].stages.build.waves[0].slices[0].writeScopes);
  assert.equal(bp.approvalHash, computeBlueprintHash(bp));
  assert.equal(swap().ok, false);
});

test('blueprint: writeScopes 重叠判定、DAG 检环、五段完整体检与自动确认双轨', () => {
  assert.equal(scopesOverlap('src/core', 'src/core/relay.mjs'), true);
  assert.equal(scopesOverlap('src/core/*', 'src/core/a.mjs'), true);
  assert.equal(scopesOverlap('src/core/*', 'src/core/a/b.mjs'), false);
  assert.equal(scopesOverlap('src/core/**', 'src/core/a/b.mjs'), true);
  assert.equal(scopesOverlap('src/core', 'src/core-v2/relay.mjs'), false);
  assert.equal(checkWriteScopesConflict(['src/a.mjs'], ['src/b.mjs']).length, 0);
  assert.equal(checkWriteScopesConflict(['src/a/'], ['src/a/sub.mjs']).length, 1);

  // 1) 完整无缺口工程蓝图 -> ok=true 且 needsConfirmation=false（自动开干）
  const good = validateBlueprint(makeSampleEngineeringBlueprint());
  assert.equal(good.ok, true);
  assert.equal(good.needsConfirmation, false);

  // 2) 同波 writeScopes 碰撞 + 缺验收命令 + 缺 review/verify/land -> 全部精准拦截
  const bad = validateBlueprint({
    kind: 'engineering',
    goal: '冲突测试',
    phases: [
      {
        id: 'P1',
        title: '冲突阶段',
        stages: {
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  { id: 'S1', owner: 'w1', writeScopes: ['src/core'], verifyCmd: 'npm test' },
                  { id: 'S2', owner: 'w2', writeScopes: ['src/core/relay.mjs'], verifyCmd: '' }
                ]
              }
            ]
          },
          review: { invariants: [] },
          verify: { mode: 'live', entryPoints: [], scenarios: [] },
          land: { regressionCmd: '' }
        }
      }
    ]
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /writeScopes 重叠/.test(e)));
  assert.ok(bad.errors.some((e) => /verifyCmd/.test(e)));
  assert.ok(bad.errors.some((e) => /review 段/.test(e)));
  assert.ok(bad.errors.some((e) => /verify 段/.test(e)));
  assert.ok(bad.errors.some((e) => /land 段/.test(e)));

  // 3) DAG 环检测与同波前后依赖检测
  const cyclic = validateBlueprint(makeSampleEngineeringBlueprint({
    phases: [
      {
        id: 'P1',
        title: '环路检测',
        stages: {
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  { id: 'S1', writeScopes: ['src/a.mjs'], dependsOn: ['S2'], verifyCmd: 'npm test' },
                  { id: 'S2', writeScopes: ['src/b.mjs'], dependsOn: ['S1'], verifyCmd: 'npm test' }
                ]
              }
            ]
          },
          review: { invariants: ['不变量'] },
          verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
          land: { regressionCmd: 'npm test' }
        }
      }
    ]
  }));
  assert.equal(cyclic.ok, false);
  assert.ok(cyclic.errors.some((e) => /环路/.test(e)));

  // 4) 存在真机环境缺口或降级验证且用户尚未同意 -> 触发 needsConfirmation=true
  const envGap = validateBlueprint(makeSampleEngineeringBlueprint({
    envCheck: { checked: true, available: ['node'], gaps: ['本地 SQL Server 未启动'], degradationPlan: '使用内存替身并披露风险' }
  }));
  assert.equal(envGap.ok, true);
  assert.equal(envGap.needsConfirmation, true);
  assert.ok(envGap.confirmationReasons.some((r) => /SQL Server/.test(r)));

  // 5) 纯只读调研蓝图（kind: research）自动豁免工程五段校验
  const research = validateBlueprint({
    kind: 'research',
    goal: '对比三个方案优劣',
    phases: [{ id: 'R1', title: '并行调研', stages: { build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'r-1', title: '查方案A' }] }] } } }]
  });
  assert.equal(research.ok, true);
  assert.equal(research.needsConfirmation, false);
});

test('blueprint + relay + Hook 全链路闭环：前置拦截、确认解锁、Wave 0 门禁、自动联动接力、Stop 闭环与压缩重注', () => {
  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_900_000_000;
    const convId = 'c-bp-e2e-root';
    env.addConv(convId);
    env.setConvGen(convId, { ctxTokens: 90_000, lastRequestMs: now - 30_000 });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 1) 未建蓝图直接 swarm.add -> PreToolUse 拦截 require_swarm_blueprint
    const noBp = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 开始开发',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now });
    assert.equal(noBp.decision, 'deny');
    assert.match(noBp.reason, /蓝图前置门禁/);

    // 逃生口 #skip-plan 单次放行
    const skipBp = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 临时查一下 #skip-plan',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '查 A' } }
    }, { ...env, now: now + 10 });
    assert.equal(skipBp.decision, 'allow');

    // 2) 初始化含 2 个 Phase 且有真机环境缺口的蓝图 -> 进入 needs_confirmation 并自动联动生成 relay-state.json
    const twoPhaseInput = makeSampleEngineeringBlueprint({
      envCheck: { checked: true, available: ['node'], gaps: ['缺少本地 Redis'], degradationPlan: '降级并按 4 项披露' },
      phases: [
        ...makeSampleEngineeringBlueprint().phases,
        {
          id: 'P2',
          title: '面板扩展与收官',
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'ui-worker', writeScopes: ['src/ui/'], verifyCmd: 'npm run build' }] }]
            },
            review: { invariants: ['零 innerHTML'] },
            verify: { mode: 'live', entryPoints: ['Sidecar'], scenarios: ['实机打开面板'] },
            land: { regressionCmd: 'npm test' }
          }
        }
      ]
    });
    const initRes = initBlueprint(twoPhaseInput, {
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      dataDir: env.dataDir,
      now: now + 20
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.status, 'needs_confirmation');
    assert.equal(initRes.relayLinked, true);
    assert.equal(existsSync(join(env.workspaceRoot, BLUEPRINT_REL_PATH)), true);
    assert.equal(existsSync(join(env.workspaceRoot, '.tiangong', 'execution-board.md')), true);
    const relayState = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    assert.ok(relayState, '多 Phase 蓝图必须自动初始化 .tiangong/relay-state.json');
    assert.deepEqual(relayState.stages.map((s) => s.id), ['P1', 'P2']);

    // needs_confirmation 态仍拦截派工
    const waitConfirm = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 30 });
    assert.equal(waitConfirm.decision, 'deny');
    assert.match(waitConfirm.reason, /蓝图待确认/);

    // 3) 批准后进入 ready；不能仅靠 wave0-* 角色名绕过冻结或认领计划外写权。
    const proof = createBlueprintProof({ ...env, conversationId: convId, now: now + 110 });
    const approved = approveBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: convId, dataDir: env.dataDir, now: now + 40 });
    assert.equal(approved.ok, true);
    assert.equal(approved.blueprint.status, 'ready');
    assert.equal(approved.blueprint.version, 3);
    assert.equal(approved.blueprint.acceptanceVersion, 1);
    assert.equal(approved.blueprint.orchestration, 'swarm');
    assert.deepEqual(approved.blueprint.phases[1].stages.build.waves[0].slices[0].requires, ['landed:P1']);

    const blockWave0 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '开始干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 50 });
    assert.equal(blockWave0.decision, 'deny');
    assert.match(blockWave0.reason, /共享基线冻结（freeze）/);

    const unplannedFreeze = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '先做 Wave 0',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'wave0-contracts', model: 'gemini-4-neon-xhigh', brief: '冻结契约' } }
    }, { ...env, now: now + 55 });
    assert.equal(unplannedFreeze.decision, 'deny');
    assert.match(unplannedFreeze.reason, /owner/);

    // 4) 推进 freeze 完成 -> 放行普通并行切片 worker-a
    proof.advance({ phaseId: 'P1', stage: 'freeze', summary: 'types.mjs 已冻结', now: now + 60 });
    const allowBuild = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '开始并行切片',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 70 });
    assert.equal(allowBuild.decision, 'allow');
    assert.match(allowBuild.overwrite.brief, /src\/mod-a/);
    const parallel = dispatchHookEvent('PreToolUse', {
      conversationId: convId, workspacePaths: [env.workspaceRoot], lastUserInput: '并行做 B',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-b', model: 'gemini-4-hydrogen-xhigh', brief: '做 B' } }
    }, { ...env, now: now + 75 });
    assert.equal(parallel.decision, 'allow', parallel.reason);

    // 5) PreInvocation 注入次级手册与蓝图锚点，且压缩发生后自动重注 1 次
    const preFirst = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 80 });
    assert.equal(preFirst.injectSteps?.length, 1);
    assert.match(preFirst.injectSteps[0].systemMessage.systemMessage, /swarm-playbook\/SKILL\.md/);
    assert.match(preFirst.injectSteps[0].systemMessage.systemMessage, /blueprint-cli\.mjs/);

    // 未压缩时重复调用不刷屏
    const preDup = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 85 });
    assert.deepEqual(preDup, {});

    // 写入 1 次 CHECKPOINT 压缩后，自动重注锚点（并同步触发接力换棒提醒，验证规则 10/11 不再丢提醒）
    env.writeTranscript(convId, [
      { type: 'PLANNER_RESPONSE', content: 'x' },
      { type: 'CHECKPOINT', content: '# compacted' }
    ]);
    const preAfterCompaction = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 90 });
    assert.ok((preAfterCompaction.injectSteps?.length || 0) >= 1);
    assert.ok(
      preAfterCompaction.injectSteps.some((s) => /压缩后锚点重注/.test(s.systemMessage?.systemMessage || ''))
    );

    // 6) Stop 蓝图闭环门禁：P1 仅完成 freeze，缺 build/review/verify/land -> 拦截 1 次并精准列出缺失段
    const stopIncomplete = dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '做完了'
    }, { ...env, now: now + 100 });
    assert.equal(stopIncomplete.decision, 'continue');
    assert.match(stopIncomplete.reason, /蓝图闭环门禁/);
    assert.match(stopIncomplete.reason, /review/);
    assert.match(stopIncomplete.reason, /verify/);

    // 7) checkBlueprintWorkspaceScope 精准识别片内与片外越界文件
    const scopeRes = checkBlueprintWorkspaceScope({
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      phaseId: 'P1',
      dataDir: env.dataDir,
      gitChangedFilesFn: () => ['src/shared/types.mjs', 'src/mod-a/core.mjs', 'src/unauthorized/hack.mjs', '.tiangong/swarm-blueprint.json']
    });
    assert.equal(scopeRes.ok, true);
    assert.deepEqual(scopeRes.inScope, ['src/shared/types.mjs', 'src/mod-a/core.mjs']);
    assert.deepEqual(scopeRes.outOfScope, ['src/unauthorized/hack.mjs']);

    // 8) 主规划的完成声明不能落地，独立取证通过后才同步 relay。
    for (const stage of ['build', 'review', 'verify', 'land']) {
      const claimed = advanceBlueprintStage({ ...proof.opts(), phaseId: 'P1', stage, status: 'completed',
        rounds: 2, cleanZero: true, evidence: '实机 CLI 跑通', commitHash: 'abc1234' });
      assert.equal(claimed.ok, false, stage);
    }
    const landRes = proof.land('P1');
    assert.equal(landRes.ok, true);
    assert.equal(landRes.relaySync?.synced, true);
    assert.equal(landRes.relaySync?.shouldRelay, true, '已触发 1 次压缩且尚有 P2，应立即提示换棒');

    // 9) Fleet 视图聚合包含完整 5 段蓝图摘要
    const fleet = readSessionFleet(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      forceRefresh: true,
      now: now + 150
    });
    assert.equal(fleet.found, true);
    assert.ok(fleet.blueprint, 'Fleet 视图应返回已绑定的全链路蓝图');
    assert.equal(fleet.blueprint.activePhaseId, 'P2');
    assert.equal(fleet.blueprint.relayLinked, true);
    assert.equal(fleet.blueprint.phases[0].stages.land, 'completed');

    // 10) 换棒提醒不等于交付；P2 未做时只能明确放弃并停用接力链。
    assert.equal(closeBlueprint(proof.opts()).ok, false);
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, true);
    const closed = closeBlueprint({ ...proof.opts(), abandoned: true, reason: '明确放弃二期' });
    assert.equal(closed.ok, true);
    assert.equal(readBlueprint(join(env.workspaceRoot, BLUEPRINT_REL_PATH)).status, 'abandoned');
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, false);

    // 审计事件已记录关键规则，新图冻结阻塞属于整批派工检查。
    const events = readEvents({ dataDir: env.dataDir, limit: 50 });
    const rules = new Set(events.map(e => e.rule));
    assert.ok(rules.has('require_swarm_blueprint'));
    assert.ok(events.some(e => e.action === 'deny' && /共享基线冻结/.test(e.reason)));
    assert.ok(rules.has('stop_blueprint_incomplete'));
  } finally {
    env.cleanup();
  }
});

test('blueprint-cli: 端到端命令行 init -> status -> advance -> close 闭环', async () => {
  const env = createBlueprintFixtureEnv();
  try {
    const inputPath = join(env.root, 'bp-input.json');
    writeFileSync(inputPath, JSON.stringify(makeSampleEngineeringBlueprint(), null, 2), 'utf8');

    const origWrite = process.stdout.write;
    const capture = async (argv) => {
      let buf = '';
      process.stdout.write = (chunk) => {
        buf += String(chunk);
        return true;
      };
      try {
        const code = await runBlueprintCli(argv);
        return { code, json: JSON.parse(buf) };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const conversationId = 'c-cli-owner';
    const proof = createBlueprintProof({ ...env, conversationId });
    const args = ['--workspace', env.workspaceRoot, '--conversation', conversationId, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir];
    const r1 = await capture(['init', ...args, '--file', inputPath]);
    assert.equal(r1.code, 0);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.status, 'ready');

    const r2 = await capture(['status', ...args]);
    assert.equal(r2.code, 0);
    assert.equal(r2.json.status, 'ready');
    assert.equal(r2.json.activePhase.id, 'P1');

    const r3 = await capture(['advance', ...args, '--phase', 'P1', '--stage', 'freeze', '--status', 'completed']);
    assert.equal(r3.code, 0);
    assert.equal(r3.json.phase.stages.freeze.status, 'completed');

    const refused = await capture(['close', ...args]);
    assert.notEqual(refused.code, 0);
    assert.equal(refused.json.ok, false);
    proof.land('P1');
    const r4 = await capture(['close', ...args]);
    assert.equal(r4.code, 0);
    assert.equal(r4.json.blueprint.status, 'completed');
  } finally {
    env.cleanup();
  }
});

test('blueprint 盲审回归(Major-1..4 & Minor-1..5): 分段 glob、Wave0 in_progress 门禁、终段停接力、boardFile 防穿越与首注误标修复', () => {
  // Major-3: 分段级 glob 精确重叠判定与后缀严格区分
  assert.equal(scopesOverlap('src/mod-*.mjs', 'src/mod-a.mjs'), true, '文件名前缀通配符必须命中重叠');
  assert.equal(scopesOverlap('src/mod-*.mjs', 'src/mod-a.ts'), false, '不同扩展名不得误报重叠');
  assert.equal(matchPathToScopes('src/mod-a.mjs', ['src/mod-*.mjs']), true);
  assert.equal(matchPathToScopes('src/foo/a.ts', ['src/foo/*.mjs']), false, '不同后缀越界改动不得被目录前缀误放行');
  assert.equal(matchPathToScopes('src/foo/sub/a.mjs', ['src/foo/**/*.mjs']), true);

  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_950_000_000;
    const conv1 = 'c-bp-reg-1';
    env.addConv(conv1);
    env.setConvGen(conv1, { ctxTokens: 90_000, lastRequestMs: now - 10_000 });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // Minor-4: 会话在首次 /swarm 注入前已有 CHECKPOINT 时，首注不得误标「压缩后锚点重注」
    const compacted = 'c-bp-reg-compacted';
    env.addConv(compacted);
    env.writeTranscript(compacted, [{ type: 'CHECKPOINT', content: '# old' }]);
    const firstInject = dispatchHookEvent('PreInvocation', {
      conversationId: compacted,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '/swarm 首注检查'
    }, { ...env, now });
    assert.equal(firstInject.injectSteps?.length, 1);
    assert.equal(/压缩后锚点重注/.test(firstInject.injectSteps[0].systemMessage.systemMessage), false);

    // Minor-1 & Minor-3: boardFile 试图路径穿越越出工作区必须安全回退至工作区内默认路径；needs_confirmation 禁止直接 advance
    const bpInit = initBlueprint(makeSampleEngineeringBlueprint({
      boardFile: '../../outside-evil.md',
      envCheck: { checked: true, available: ['node'], gaps: ['缺测试库'], degradationPlan: '降级' },
      phases: [
        ...makeSampleEngineeringBlueprint().phases,
        {
          id: 'P2',
          title: '终段',
          stages: {
            build: { waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'w2', writeScopes: ['src/p2.mjs'], verifyCmd: 'npm test' }] }] },
            review: { invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
            land: { regressionCmd: 'npm test' }
          }
        }
      ]
    }), { workspaceRoot: env.workspaceRoot, conversationId: conv1, dataDir: env.dataDir, now: now + 10 });
    assert.equal(bpInit.ok, true);
    assert.equal(bpInit.boardPath, join(env.workspaceRoot, '.tiangong', 'execution-board.md'));
    assert.equal(existsSync(join(env.workspaceRoot, '../../outside-evil.md')), false);

    const rejectUnapproved = advanceBlueprintStage({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      phaseId: 'P1',
      stage: 'freeze',
      status: 'completed',
      dataDir: env.dataDir,
      now: now + 20
    });
    assert.equal(rejectUnapproved.ok, false);
    assert.equal(rejectUnapproved.code, 'BLUEPRINT_NOT_EXECUTABLE', '待批准属于需要用户决策，不是已批准版本漂移');
    assert.equal(readBlueprint(bpInit.blueprintPath).status, 'needs_confirmation');

    const proof = createBlueprintProof({ ...env, conversationId: conv1, now: now + 60 });
    assert.ok(approveBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: conv1, dataDir: env.dataDir, now: now + 30 }).ok);

    // Major-4: Wave 0 处于 in_progress 时，仍必须拦截普通并行 worker。
    proof.advance({ phaseId: 'P1', stage: 'freeze', status: 'in_progress', now: now + 40 });
    const blockDuringInProgress = dispatchHookEvent('PreToolUse', {
      conversationId: conv1,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '抢跑' } }
    }, { ...env, now: now + 50 });
    assert.equal(blockDuringInProgress.decision, 'deny');
    assert.match(blockDuringInProgress.reason, /共享基线冻结（freeze）/);

    // Minor-3: 全部切片独立验收后不得手填 pending；授予返修权后 build 必须同步回落。
    proof.advance({ phaseId: 'P1', stage: 'freeze' });
    proof.accept('S1');
    proof.accept('S2');
    assert.equal(readBlueprint(bpInit.blueprintPath).phases[0].stages.build.status, 'completed');
    assert.equal(advanceBlueprintStage({ ...proof.opts(), sliceId: 'S2', status: 'pending' }).code, 'RECONCILE_REQUIRED');
    const repair = grantSliceRepair({ ...proof.opts(), sliceId: 'S2', memberName: 'fixer-b',
      model: 'gemini-4-hydrogen-xhigh', reason: '补齐 B 的导出边界' });
    assert.equal(repair.ok, true, repair.message);
    assert.equal(readBlueprint(bpInit.blueprintPath).phases[0].stages.build.status, 'in_progress');

    // Major-1 & Minor-5: 推进全部 Phase 到 land 完成 -> 蓝图 completed、自动停用旧 relay-state.json、Fleet 不再扫描 scopeAudit
    proof.land('P1');
    const finalLand = proof.land('P2');
    assert.equal(finalLand.blueprintStatus, 'completed');
    assert.equal(finalLand.relaySync?.relayClosed, true);
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, false);

    const fleetCompleted = readSessionFleet(conv1, { ...proof.opts(), forceRefresh: true });
    assert.equal(fleetCompleted.blueprint?.status, 'completed');
    assert.equal(fleetCompleted.blueprint?.scopeAudit, null, '已闭环蓝图不得继续触发 git 片外扫描');

    // Major-1 续: 同工作区新会话启动新多 Phase 蓝图时必须自动重建 relay-state.json 并绑定到新会话
    const conv2 = 'c-bp-reg-2';
    env.addConv(conv2);
    const reinit = initBlueprint(makeSampleEngineeringBlueprint({
      projectTitle: '二期新任务',
      phases: [
        { ...makeSampleEngineeringBlueprint().phases[0], id: 'N1', title: '新段一' },
        { ...makeSampleEngineeringBlueprint().phases[0], id: 'N2', title: '新段二', stages: { ...makeSampleEngineeringBlueprint().phases[0].stages, freeze: { sharedFiles: [], contracts: [] }, build: { waves: [{ id: 'W1', slices: [{ id: 'N2-S1', owner: 'wn2', writeScopes: ['src/n2.mjs'], verifyCmd: 'npm test' }] }] } } }
      ]
    }), { ...proof.opts(), conversationId: conv2 });
    assert.equal(reinit.ok, true, reinit.message || JSON.stringify(reinit.validation));
    const newRelay = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    assert.equal(newRelay.enabled, true);
    assert.equal(newRelay.activeConversationId, conv2);
    assert.deepEqual(newRelay.stages.map((s) => s.id), ['N1', 'N2']);
  } finally {
    env.cleanup();
  }
});

test('blueprint & relay v0.17 暗病回归: 空ID隔离、research免接力/免Gate1、P2半途不误杀、多工作区优先绑定、batch tasks校验与异步范围检查', async () => {
  const env = createBlueprintFixtureEnv();
  const now = 1_766_200_000_000;
  try {
    // 1) 空 activeConversationId 的蓝图不得通配误拦同仓库无关普通单会话（Stop Gate 0）
    const convInitEmpty = 'c-bp-unbound';
    env.addConv(convInitEmpty);
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    const bpEmpty = initBlueprint(makeSampleEngineeringBlueprint(), {
      workspaceRoot: env.workspaceRoot,
      conversationId: '', // 模拟 CLI 无环境变量直接 init
      dataDir: env.dataDir,
      now
    });
    assert.equal(bpEmpty.ok, false, '新工程不能使用空会话身份初始化');
    const unboundPath = join(env.workspaceRoot, BLUEPRINT_REL_PATH);
    assert.equal(existsSync(unboundPath), false);
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    const raw = JSON.stringify(makeSampleEngineeringBlueprint({
      version: 1, workspaceRoot: env.workspaceRoot, status: 'ready', activeConversationId: ''
    }));
    writeFileSync(unboundPath, raw);
    assert.equal(readBlueprint(unboundPath).activeConversationId, '');
    const unboundAdvance = advanceBlueprintStage({
      workspaceRoot: env.workspaceRoot,
      conversationId: '',
      phaseId: 'P1',
      stage: 'freeze',
      status: 'completed',
      dataDir: env.dataDir,
      now: now + 5
    });
    assert.equal(unboundAdvance.ok, false);
    assert.equal(readFileSync(unboundPath, 'utf8'), raw);
    const unrelatedStop = dispatchHookEvent('Stop', {
      conversationId: convInitEmpty,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '普通问答'
    }, { ...env, now: now + 10 });
    assert.deepEqual(unrelatedStop, {}, '未绑定空 activeConversationId 蓝图的普通会话不得被 Stop 门禁 0 误拦');

    // 2) research 多 Phase 蓝图绝不自动初始化 relay，且 Stop Gate 1（stop_require_review_loop）自动豁免 research 蓝图
    const convResearch = 'c-bp-research';
    env.addConv(convResearch);
    const wsRes = join(env.root, 'ws-research');
    mkdirSync(wsRes, { recursive: true });
    const resInit = initBlueprint({
      kind: 'research',
      projectTitle: '纯调研蓝图',
      goal: '跨模块代码梳理',
      phases: [
        { id: 'R1', title: '调研一' },
        { id: 'R2', title: '调研二' }
      ]
    }, { workspaceRoot: wsRes, conversationId: convResearch, dataDir: env.dataDir, now: now + 20 });
    assert.equal(resInit.ok, true);
    assert.equal(resInit.relayLinked, false, 'research 蓝图不得自动联动接力');
    assert.equal(existsSync(join(wsRes, '.tiangong', 'relay-state.json')), false);

    // 模拟该 research 会话派出了非 monitor worker 后收尾 -> Stop Gate 1 不误拦要求代码审查
    env.addConv('w-research-1', 'research-worker', convResearch);
    const researchStop = dispatchHookEvent('Stop', {
      conversationId: convResearch,
      workspacePaths: [wsRes],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '汇总调研报告'
    }, { ...env, now: now + 30 });
    assert.deepEqual(researchStop, {}, 'research 蓝图须豁免 Stop Gate 1 未审查拦截');

    // 3) 多工作区场景：绑定路径优先于 workspacePaths[0]
    const wsOther = join(env.root, 'ws-other');
    mkdirSync(wsOther, { recursive: true });
    const resolvedForResearch = resolveBlueprintPath(convResearch, {
      workspacePaths: [env.workspaceRoot, wsRes],
      dataDir: env.dataDir,
      now: now + 35
    });
    assert.equal(resolvedForResearch, resInit.blueprintPath, '多工作区必须优先解析当前会话绑定蓝图而非列表首仓库');

    // 4) 工程蓝图：P1 完成后在热缓存中推进 P2 Wave 2（build=in_progress）即使上下文 310K 也不得被接力硬闸半途误杀；
    // 同会话重 init 保留 hops 历史；接力登记不得反向落地工程。
    const wsEng = join(env.root, 'ws-eng2');
    mkdirSync(wsEng, { recursive: true });
    const convEng = 'c-bp-eng2';
    const proof = createBlueprintProof({ ...env, workspaceRoot: wsEng, conversationId: convEng, now: now + 60 });
    env.setConvGen(convEng, { ctxTokens: 310_000, lastRequestMs: now });
    const threePhaseBp = makeSampleEngineeringBlueprint({
      phases: [
        makeSampleEngineeringBlueprint().phases[0],
        {
          id: 'P2',
          title: '第二阶段扩展',
          status: 'pending',
          stages: {
            freeze: { status: 'skipped', sharedFiles: [], contracts: [] },
            build: { waves: [{ id: 'W1', slices: [
              { id: 'P2-S1', owner: 'worker-c', writeScopes: ['src/mod-c/**'], verifyCmd: 'npm test' },
              { id: 'P2-S2', owner: 'worker-d', writeScopes: ['src/mod-d/**'], verifyCmd: 'npm test' }
            ] }] },
            review: { strategy: 'single', invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['npm test'], scenarios: ['P2主流程'] },
            land: { regressionCmd: 'npm test', commitStrategy: '阶段提交' }
          }
        }
      ]
    });
    // P2 不是最后一项，310K 应走预防水位而不是末项上限；P3 必须在批准前写入。
    const nextPhase = id => ({
      id, title: `${id} 收口`,
      stages: { ...structuredClone(threePhaseBp.phases[1].stages), build: { waves: [{ id: 'W1', slices: [
        { id: `${id}-S1`, owner: `worker-${id}`, writeScopes: [`src/${id}.mjs`], verifyCmd: 'npm test' }
      ] }] } }
    });
    threePhaseBp.phases.push(nextPhase('P3'));
    const engBp = initBlueprint(threePhaseBp, {
      workspaceRoot: wsEng,
      conversationId: convEng,
      dataDir: env.dataDir,
      now: now + 40
    });
    assert.equal(engBp.ok, true);
    assert.equal(engBp.relayLinked, true);

    // 外来会话尝试直接复用 convEng 的蓝图 -> PreToolUse 拦截要求重新 init
    const convForeign = 'c-bp-foreign';
    env.addConv(convForeign);
    const foreignDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convForeign,
      workspacePaths: [wsEng],
      lastUserInput: '/swarm 新任务',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: 'x' } }
    }, { ...env, now: now + 45 });
    assert.equal(foreignDeny.decision, 'deny');
    assert.match(foreignDeny.reason, /归属其他会话/);

    // 模拟接力链已有 1 棒历史，再重新 init 调整阶段 -> 增量合并不得清零 hopCount/hops
    const relayPath = join(wsEng, '.tiangong', 'relay-state.json');
    updateRelayState(relayPath, (cur) => {
      cur.hopCount = 1;
      cur.hops = [{ hopIndex: 1, fromConversationId: 'c-prev', toConversationId: convEng, stageId: 'P1', baselineCommit: 'abc', model: 'm', spawnedAt: now }];
      return cur;
    });
    const reInitMerge = initBlueprint({
      ...threePhaseBp,
      phases: [...threePhaseBp.phases, nextPhase('P4')]
    }, { workspaceRoot: wsEng, conversationId: convEng, dataDir: env.dataDir, now: now + 50 });
    assert.equal(reInitMerge.ok, false, '不能通过 init 擅自增加已批准阶段');
    assert.equal(reInitMerge.code, 'PLAN_IN_PROGRESS');
    const resumed = initBlueprint(threePhaseBp, proof.opts());
    assert.equal(resumed.resumed, true);
    const mergedRelay = readRelayState(relayPath);
    assert.equal(mergedRelay.hopCount, 1, '同活跃链重 init 不得清零 hopCount');
    assert.equal(mergedRelay.hops.length, 1, '同活跃链重 init 不得清零 hops');
    assert.deepEqual(mergedRelay.stages.map((s) => s.id), ['P1', 'P2', 'P3']);

    // 接力状态只接受蓝图验收的正向同步，不得靠 baselineCommit 反向制造通过。
    const beforeMark = readBlueprint(engBp.blueprintPath);
    assert.throws(() => markRelayStageCompleted({
      ...proof.opts(), stageId: 'P1', baselineCommit: 'deadbeef', summary: 'relay 侧收口 P1'
    }), /工程蓝图.*验收/);
    assert.deepEqual(readBlueprint(engBp.blueprintPath), beforeMark);
    assert.deepEqual(readRelayState(relayPath), mergedRelay);
    proof.land('P1');
    const syncedBp = readBlueprint(engBp.blueprintPath);
    assert.equal(syncedBp.phases[0].stages.land.status, 'completed');
    assert.equal(syncedBp.phases[0].status, 'completed');
    assert.equal(readRelayState(relayPath).stages[0].status, 'completed');
    assert.equal(syncedBp.phases[1].stages.build.status, 'pending');
    const boundaryAt = proof.opts().now;

    // 此时处于 P1->P2 边界（P2 尚未开始）且 ctx=310K -> 接力硬闸应拦截新开实施 worker，但放行 verifier/final-audit
    const boundaryDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '继续 P2',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-c', model: 'gemini-4-hydrogen-xhigh', brief: '开 P2' } }
    }, { ...env, now: boundaryAt });
    assert.equal(boundaryDeny.decision, 'deny');
    assert.match(boundaryDeny.reason, /接力换棒硬闸/);
    assert.match(boundaryDeny.reason, /--conversation/);

    const verifierPass = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '收尾验证',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'final-p1', model: 'gemini-4-neon-xhigh', brief: '[readonly]\nTG-TASK final P1\n独立核对 P1 契约' } }
    }, { ...env, now: boundaryAt + 2 });
    assert.deepEqual(verifierPass, { decision: 'allow' });

    // 用户在边界明确要求继续，P2 实际存在在途切片后，后续派工不再需要逃生口。
    proof.advance({ phaseId: 'P2', stage: 'freeze', now: boundaryAt + 4 });
    const startP2 = dispatchHookEvent('PreToolUse', {
      conversationId: convEng, workspacePaths: [wsEng], lastUserInput: '本棒继续 P2 #skip-relay',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-d', model: 'gemini-4-hydrogen-xhigh', brief: '开 P2' } }
    }, { ...env, now: boundaryAt + 5 });
    assert.equal(startP2.decision, 'allow', startP2.reason);
    const midPhasePass = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '派发 P2 Wave 2',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-c', model: 'gemini-4-hydrogen-xhigh', brief: 'P2 W2' } }
    }, { ...env, now: boundaryAt + 10 });
    assert.equal(midPhasePass.decision, 'allow', 'P2 已开始实施且未撞压缩时不得误杀同阶段后续波次');
    assert.match(midPhasePass.overwrite.brief, /src\/mod-c/);

    // 5) 异步范围巡检 checkBlueprintWorkspaceScopeAsync & readSessionFleetAsync 正常回填 scopeAudit
    const asyncScope = await checkBlueprintWorkspaceScopeAsync({
      workspaceRoot: wsEng,
      blueprintPath: engBp.blueprintPath,
      conversationId: convEng,
      phaseId: 'P2',
      dataDir: env.dataDir,
      now: boundaryAt + 20,
      gitChangedFilesAsyncFn: async () => ['src/mod-c/index.mjs', 'src/outside.mjs']
    });
    assert.equal(asyncScope.ok, true);
    assert.deepEqual(asyncScope.inScope, ['src/mod-c/index.mjs']);
    assert.deepEqual(asyncScope.outOfScope, ['src/outside.mjs']);

    const fleetAsync = await readSessionFleetAsync(convEng, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      forceRefresh: true,
      now: boundaryAt + 25
    });
    assert.equal(fleetAsync.found, true);
    assert.ok(fleetAsync.blueprint);

    // 6) 波间全员退役发生压缩后（无活跃子会话且用户未再输 /swarm），PreInvocation 依然重注 Swarm 配表与施工手册
    const preFirst = dispatchHookEvent('PreInvocation', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      invocationNum: 1,
      lastUserInput: '/swarm 启动'
    }, { ...env, now: boundaryAt + 30 });
    assert.ok(preFirst.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('天工实时配置表')));
    env.writeTranscript(convEng, [{ type: 'CHECKPOINT', step_index: 99 }]);
    const preAfterCompact = dispatchHookEvent('PreInvocation', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      invocationNum: 2,
      lastUserInput: '继续 P2'
    }, { ...env, now: boundaryAt + 40 });
    assert.ok(
      preAfterCompact.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('天工压缩后锚点重注')),
      '波间全员退役压缩后须借助绑定蓝图自动重注 Swarm 配表与手册'
    );
  } finally {
    env.cleanup();
  }
});

test('blueprint acceptanceCriteria: 向后兼容、指纹感知、执行板渲染、CLI 透出与多 Phase relay 自动透传', async () => {
  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_980_000_000;

    // 1) 旧蓝图 JSON 缺少 acceptanceCriteria 字段 -> 向后兼容为 []，且执行板不渲染锚点段
    const legacyRaw = makeSampleEngineeringBlueprint();
    delete legacyRaw.acceptanceCriteria;
    const legacyBp = sanitizeBlueprint(legacyRaw);
    assert.deepEqual(legacyBp.acceptanceCriteria, []);
    const legacyBoard = renderExecutionBoardMarkdown(legacyBp);
    assert.equal(legacyBoard.includes('## 原始验收锚点（不可漂移）'), false);

    // 读盘旧格式文件也向后兼容为空数组
    const legacyPath = join(env.workspaceRoot, '.tiangong', 'legacy-bp.json');
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify(legacyRaw, null, 2), 'utf8');
    assert.deepEqual(readBlueprint(legacyPath).acceptanceCriteria, []);

    // 2) 带 acceptanceCriteria -> trim/去重、指纹感知、执行板逐条渲染
    const criteria = [
      '全部 CLI 输出必须保持零第三方依赖与 UTF-8 无 BOM',
      '多 Phase 换棒后禁止漏掉首轮约定的兼容旧档边界'
    ];
    const withCriteriaBp = sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: [`  ${criteria[0]}  `, criteria[1], criteria[0], '   ']
    }));
    assert.deepEqual(withCriteriaBp.acceptanceCriteria, criteria);

    const hashA = computeBlueprintHash(withCriteriaBp);
    const hashB = computeBlueprintHash(sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: [criteria[0], '改为另一条硬性要求']
    })));
    const hashEmpty = computeBlueprintHash(legacyBp);
    assert.notEqual(hashA, hashEmpty, '新增 acceptanceCriteria 必须改变蓝图结构指纹');
    assert.notEqual(hashA, hashB, '改写 acceptanceCriteria 任意条目必须改变蓝图结构指纹');

    const boardMd = renderExecutionBoardMarkdown(withCriteriaBp);
    assert.match(boardMd, /## 原始验收锚点（不可漂移）/);
    assert.ok(boardMd.includes(`- [ ] ${criteria[0]}`));
    assert.ok(boardMd.includes(`- [ ] ${criteria[1]}`));

    // 3) blueprint-cli: init / validate / status 的 JSON 与 --text 输出透出 acceptanceCriteria
    const mapRequirements = anchors => anchors.map((_, criterionIndex) => ({
      id: `R${criterionIndex + 1}`, criterionIndex, source: `§${criterionIndex + 1}`,
      phaseId: 'P1', sliceId: criterionIndex === 1 ? 'S2' : 'S1',
      scope: 'local', kind: 'test', command: 'npm test', environment: 'ci', reportPath: 'artifacts/test.json',
      cases: [{ id: `T${criterionIndex + 1}`, assertions: ['A1'] }], requiresSignoff: false
    }));
    const twoPhaseInput = makeSampleEngineeringBlueprint({
      acceptanceCriteria: criteria,
      requirements: mapRequirements(criteria),
      phases: [
        makeSampleEngineeringBlueprint().phases[0],
        {
          id: 'P2',
          title: '第二阶段收口',
          stages: {
            freeze: { status: 'skipped', sharedFiles: [], contracts: [] },
            build: { waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'worker-c', writeScopes: ['src/mod-c/'], verifyCmd: 'npm test' }] }] },
            review: { strategy: 'single', invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['dist/cli.mjs'], scenarios: ['实机跑通 P2'] },
            land: { regressionCmd: 'npm test', commitStrategy: '阶段提交' }
          }
        }
      ]
    });
    const inputPath = join(env.root, 'bp-criteria.json');
    writeFileSync(inputPath, JSON.stringify(twoPhaseInput, null, 2), 'utf8');

    const captureCli = async (argv) => {
      const origWrite = process.stdout.write;
      let buf = '';
      process.stdout.write = (chunk) => {
        buf += String(chunk);
        return true;
      };
      try {
        const code = await runBlueprintCli(argv);
        return { code, stdout: buf };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const valJsonRes = await captureCli(['validate', '--workspace', env.workspaceRoot, '--file', inputPath, '--data-dir', env.dataDir]);
    assert.equal(valJsonRes.code, 0);
    const valJson = JSON.parse(valJsonRes.stdout);
    assert.deepEqual(valJson.acceptanceCriteria, criteria);
    assert.equal(valJson.acceptanceCriteriaCount, 2);

    const valTextRes = await captureCli(['validate', '--workspace', env.workspaceRoot, '--file', inputPath, '--data-dir', env.dataDir, '--text']);
    assert.equal(valTextRes.code, 0);
    assert.match(valTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(valTextRes.stdout.includes(`- [ ] ${criteria[0]}`));
    assert.match(valTextRes.stdout, /acceptanceCriteriaCount=2/);

    const convId = 'c-bp-criteria-1';
    const ctx = { workspaceRoot: env.workspaceRoot, conversationId: convId, dataDir: env.dataDir, now, saveDraftOnError: false };
    const incomplete = initBlueprint({ ...twoPhaseInput, requirements: twoPhaseInput.requirements.slice(0, 1) }, ctx);
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.validation.errors.join(' '), /锚点\[1\]尚未映射/);
    const initJsonRes = await captureCli(['init', '--workspace', env.workspaceRoot, '--file', inputPath, '--conversation', convId, '--data-dir', env.dataDir]);
    assert.equal(initJsonRes.code, 0);
    const initJson = JSON.parse(initJsonRes.stdout);
    assert.deepEqual(initJson.acceptanceCriteria, criteria);
    assert.equal(initJson.acceptanceCriteriaCount, 2);
    assert.equal(initJson.relayLinked, true);

    const statusJsonRes = await captureCli(['status', '--workspace', env.workspaceRoot, '--conversation', convId, '--data-dir', env.dataDir]);
    assert.equal(statusJsonRes.code, 0);
    const statusJson = JSON.parse(statusJsonRes.stdout);
    assert.deepEqual(statusJson.acceptanceCriteria, criteria);
    assert.equal(statusJson.acceptanceCriteriaCount, 2);

    const statusTextRes = await captureCli(['status', '--workspace', env.workspaceRoot, '--conversation', convId, '--data-dir', env.dataDir, '--text']);
    assert.equal(statusTextRes.code, 0);
    assert.match(statusTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(statusTextRes.stdout.includes(`- [ ] ${criteria[1]}`));
    assert.match(statusTextRes.stdout, /acceptanceCriteriaCount=2/);

    const initTextWs = join(env.root, 'ws-cli-text');
    mkdirSync(initTextWs, { recursive: true });
    const initTextRes = await captureCli(['init', '--workspace', initTextWs, '--file', inputPath, '--conversation', 'c-bp-criteria-text', '--data-dir', env.dataDir, '--text']);
    assert.equal(initTextRes.code, 0);
    assert.match(initTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(initTextRes.stdout.includes(`- [ ] ${criteria[0]}`));
    assert.match(initTextRes.stdout, /acceptanceCriteriaCount=2/);

    // 4) 多 Phase 蓝图联动 relay-state 自动透传 acceptanceCriteria，且接力开场白原样包含全部验收锚点
    const relayStatePath = join(env.workspaceRoot, '.tiangong', 'relay-state.json');
    const relayState = readRelayState(relayStatePath);
    assert.ok(relayState);
    assert.deepEqual(relayState.acceptanceCriteria, criteria);

    const handoffPrompt = buildRelayPrompt(relayState, {
      targetStage: relayState.stages[1],
      branch: 'main',
      baselineCommit: 'abc1234',
      appDataDir: env.appDataDir
    });
    assert.match(handoffPrompt, /【原始硬性验收锚点（严禁漂移或遗漏）】/);
    for (const c of criteria) {
      assert.ok(handoffPrompt.includes(`- [ ] ${c}`), `接力开场白必须原样包含验收锚点：${c}`);
    }

    // 5) 同活跃链重 init 更新 acceptanceCriteria 时，同步更新 relay-state.json 并保留既有 hop 历史
    updateRelayState(relayStatePath, (cur) => {
      cur.hopCount = 1;
      cur.hops = [{ hopIndex: 1, fromConversationId: 'c-0', toConversationId: convId, stageId: 'P1', baselineCommit: 'abc', model: 'm', spawnedAt: now }];
      return cur;
    });
    const updatedCriteria = [...criteria, '新增第三条不可漂移硬约束'];
    const beforeUpdate = readBlueprint(join(env.workspaceRoot, BLUEPRINT_REL_PATH));
    const rewritten = mapRequirements(updatedCriteria);
    rewritten[0].environment = 'another';
    assert.equal(initBlueprint({ ...twoPhaseInput, acceptanceCriteria: updatedCriteria, requirements: rewritten }, ctx).ok, false);
    const reInitRes = initBlueprint({
      ...twoPhaseInput,
      acceptanceCriteria: updatedCriteria, requirements: mapRequirements(updatedCriteria)
    }, { ...ctx, now: now + 10 });
    assert.equal(reInitRes.ok, true, reInitRes.message);
    assert.notEqual(reInitRes.blueprint.approvalHash, beforeUpdate.approvalHash);
    assert.deepEqual(reInitRes.blueprint.requirements, mapRequirements(updatedCriteria));
    const syncedRelay = readRelayState(relayStatePath);
    assert.equal(syncedRelay.hopCount, 1);
    assert.deepEqual(syncedRelay.acceptanceCriteria, updatedCriteria);

    // 6) R1 回归(m1): 非字符串脏元素不得被强转混入 acceptanceCriteria 或其他字符串数组字段
    const dirtyBp = sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: ['valid', { a: 1 }, 123, true, null, undefined, '  '],
      nonGoals: ['valid-goal', { b: 2 }, 456, false, null]
    }));
    assert.deepEqual(dirtyBp.acceptanceCriteria, ['valid']);
    assert.deepEqual(dirtyBp.nonGoals, ['valid-goal']);
  } finally {
    env.cleanup();
  }
});
