import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import {
  advanceBlueprintStage,
  approveBlueprint,
  checkWriteScopesConflict,
  confirmBlueprintAttempt,
  getActiveBlueprintPhases,
  getBlueprintSchedule,
  grantSliceRepair,
  initBlueprint,
  inspectBlueprintDelivery,
  invalidateBlueprintTarget,
  manageBlueprintResource,
  matchPathToScopes,
  migrateBlueprint,
  readBlueprint,
  setBlueprintPaused,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { captureScopedBlueprintSnapshot } from '../src/core/blueprint-snapshot.mjs';
import { checkSliceDelivery, collectBlueprintReceipts, evaluateBlueprintEvidence } from '../src/core/blueprint-evidence.mjs';
import { buildRelayPrompt, executeRelayHandoff, readRelayState, reconcileRelayOwnership } from '../src/core/relay.mjs';
import { readSessionFleet } from '../src/core/fleet-view.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import {
  BENCHMARK_SUITES,
  EXPERIMENT_GROUPS,
  buildExperimentRunPlan,
  getBenchmarkDigests
} from './helpers/dispatch-benchmark-fixtures.mjs';

function initGitRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init'], { stdio: 'ignore' });
}

function createV2Env({ gitFiles = { 'README.md': '# demo\n', 'package-lock.json': '{"lockfileVersion":3}\n' } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-v2-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  initGitRepo(workspaceRoot, gitFiles);

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT '',
      project_id text NOT NULL DEFAULT 'proj-1',
      workspace_uris text NOT NULL DEFAULT ''
    );
  `);
  sumDb.close();

  const wsUri = JSON.stringify([pathToFileURL(workspaceRoot).href]);

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addConv(convId, { agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', projectId = 'proj-1' } = {}) {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        convId, agentName, parentId, killed, status, '2026-12-16 10:00:00', projectId, wsUri
      );
      db.close();
    },
    setQuota(fiveHourPct = 85, weeklyPct = 85, now = Date.now()) {
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify({
        updatedAt: now,
        fiveHour: { remainingPct: fiveHourPct, ts: now, resetTimeMs: now + 3600_000 },
        weekly: { remainingPct: weeklyPct, ts: now, resetTimeMs: now + 86400_000 }
      }), 'utf8');
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const body = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
      writeFileSync(join(dir, 'transcript.jsonl'), body, 'utf8');
      writeFileSync(join(dir, 'transcript_full.jsonl'), body, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeKABSCDEBlueprint(overrides = {}) {
  return {
    version: 2,
    kind: 'engineering',
    projectTitle: 'K-A-B-C-D-E-S 跨阶段依赖图回归',
    goal: '验证契约冻结、跨阶段独立切片并行、局部失效与独占资源互斥',
    nonGoals: ['不引入额外编排框架'],
    orchestration: 'swarm',
    routingReason: '多模块跨阶段独立并行',
    workspaceMode: 'inherit',
    envCheck: { checked: true, available: ['node 24', 'git'], gaps: [] },
    phases: [
      {
        id: 'P1',
        title: '契约与核心切片',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  {
                    id: 'K',
                    kind: 'freeze',
                    title: '冻结核心契约 K',
                    owner: 'eng-k',
                    tier: 'L1',
                    writeScopes: ['src/contract.js'],
                    inputs: [],
                    producesContracts: ['K'],
                    dependsOn: [],
                    requires: [],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'A',
                    kind: 'implementation',
                    title: '模块 A',
                    owner: 'eng-a',
                    tier: 'L2',
                    writeScopes: ['src/a.js'],
                    inputs: ['src/contract.js'],
                    dependsOn: [],
                    requires: ['contract:K'],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'B',
                    kind: 'implementation',
                    title: '模块 B',
                    owner: 'eng-b',
                    tier: 'L2',
                    writeScopes: ['src/b.js'],
                    inputs: ['src/contract.js'],
                    dependsOn: [],
                    requires: ['contract:K'],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  }
                ]
              }
            ]
          },
          review: { strategy: 'single', invariants: ['无循环依赖'] },
          verify: { mode: 'live', entryPoints: ['src/a.js'], scenarios: ['全链回归'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'P1 合流提交' }
        }
      },
      {
        id: 'P2',
        title: '跨阶段独立与合流切片',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  {
                    id: 'S',
                    kind: 'implementation',
                    title: 'Phase 2 独立切片 S',
                    owner: 'eng-s',
                    tier: 'L2',
                    writeScopes: ['src/s.js'],
                    inputs: [],
                    dependsOn: [],
                    requires: [],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'C',
                    kind: 'implementation',
                    title: '依赖 S 的切片 C',
                    owner: 'eng-c',
                    tier: 'L2',
                    writeScopes: ['src/c.js'],
                    inputs: ['src/s.js'],
                    dependsOn: ['S'],
                    requires: [],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'D',
                    kind: 'implementation',
                    title: '依赖 P1 切片 B 的切片 D',
                    owner: 'eng-d',
                    tier: 'L2',
                    writeScopes: ['src/d.js'],
                    inputs: ['src/b.js'],
                    dependsOn: ['B'],
                    requires: [],
                    resources: [],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'E',
                    kind: 'integration',
                    title: '总合流切片 E（独占测试库）',
                    owner: 'eng-e',
                    tier: 'L1',
                    writeScopes: ['src/e.js'],
                    inputs: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'],
                    dependsOn: ['A', 'B', 'C', 'D'],
                    requires: [],
                    resources: ['test-db:main'],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  }
                ]
              }
            ]
          },
          review: { strategy: 'single', invariants: ['合流回归通过'] },
          verify: { mode: 'live', entryPoints: ['src/e.js'], scenarios: ['端到端合流回归'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'P2 收口提交' }
        }
      }
    ],
    ...overrides
  };
}

test('v2 全图依赖调度（K/A/B/C/D/E/S）：跨阶段并行、契约释放、独占资源与精准失效', (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_200_000_000;
  // 独立测图层，不能再通过 advance 手填 accepted。生产验收链另有完整的宿主轨迹回归。
  const raw = makeKABSCDEBlueprint({ orchestration: undefined });
  const initRes = initBlueprint(raw, { workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', dataDir: env.dataDir, now });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.blueprint.version, 3);

  function graphReceipt(id) {
    const state = readBlueprint(initRes.blueprintPath);
    const phase = state.phases.find(p => p.stages.build.waves.some(w => w.slices.some(s => s.id === id)));
    const slice = phase.stages.build.waves.flatMap(w => w.slices).find(s => s.id === id);
    slice.status = 'accepted';
    state.runtime.sliceEvidence[id] = { outputDigest:'a'.repeat(64), receiptRef:'b'.repeat(64), authors:['c'.repeat(64)], reviewers:['d'.repeat(64)],
      reviewStatus:'passed',verifyPassed:true,verifyCmd:slice.verifyCmd,independenceLevel:'new_member_independent_review' };
    if (id === 'K') {
      state.runtime.contracts.K = {status:'frozen', versionDigest:'a'.repeat(64), producerSliceId:id};
      phase.stages.freeze.status = 'completed';
    }
    writeFileSync(initRes.blueprintPath, JSON.stringify(state));
  }

  // 1) 初始就绪集：P1 的 K 与 P2 的 S 同时就绪，跨阶段并行！
  let bp = readBlueprint(initRes.blueprintPath);
  let sch = getBlueprintSchedule(bp);
  assert.deepEqual(sch.ready.map(s => s.id).sort(), ['K', 'S']);
  const blockedMap = new Map(sch.blocked.map(b => [b.id, b.blockedBy]));
  assert.ok(blockedMap.get('A').some(b => b.kind === 'contract' && b.targets.includes('contract:K')));
  assert.ok(blockedMap.get('C').some(b => b.targets.includes('accepted:S')));
  assert.ok(blockedMap.get('D').some(b => b.targets.includes('accepted:B')));

  // 2) K 与 S 同时在途 -> P1 与 P2 均为活跃阶段
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', sliceId: 'K', status: 'in_progress', dataDir: env.dataDir, now }).ok, true);
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', sliceId: 'S', status: 'in_progress', dataDir: env.dataDir, now }).ok, true);
  bp = readBlueprint(initRes.blueprintPath);
  assert.deepEqual(getActiveBlueprintPhases(bp).map(p => p.id), ['P1', 'P2']);

  // 3) K accepted -> 冻结契约 K 并立刻释放 A 与 B，无需等待 P2 的 S
  graphReceipt('K');
  bp = readBlueprint(initRes.blueprintPath);
  assert.equal(bp.runtime.contracts.K.status, 'frozen');
  assert.equal(bp.phases[0].stages.freeze.status, 'completed');
  sch = getBlueprintSchedule(bp);
  assert.deepEqual(sch.ready.map(s => s.id).sort(), ['A', 'B']);

  // 4) S accepted -> 释放 P2 切片 C，同时 P1 的 A、B 并行执行
  graphReceipt('S');
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', sliceId: 'A', status: 'in_progress', dataDir: env.dataDir, now: now + 21 }).ok, true);
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', sliceId: 'B', status: 'in_review', dataDir: env.dataDir, now: now + 22 }).ok, true);
  bp = readBlueprint(initRes.blueprintPath);
  sch = getBlueprintSchedule(bp);
  // B 仅在 in_review（未 accepted）时，D 仍必须阻塞；C 已就绪
  assert.deepEqual(sch.ready.map(s => s.id), ['C']);
  assert.ok(sch.blocked.some(b => b.id === 'D'));

  // 5) B accepted -> P2 切片 D 立刻就绪，即使 P1 切片 A 仍在途！
  graphReceipt('B');
  bp = readBlueprint(initRes.blueprintPath);
  sch = getBlueprintSchedule(bp);
  assert.deepEqual(sch.ready.map(s => s.id).sort(), ['C', 'D']);

  // 6) A/C/D 全部 accepted，但外部持有独占资源 test-db:main -> E 阻塞；释放资源后 E 立刻就绪
  for (const sid of ['A', 'C', 'D']) {
    graphReceipt(sid);
  }
  assert.equal(manageBlueprintResource({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', action: 'acquire', resource: 'test-db:main', holderId: 'ext-runner', dataDir: env.dataDir, now: now + 41 }).ok, true);
  bp = readBlueprint(initRes.blueprintPath);
  sch = getBlueprintSchedule(bp);
  assert.equal(sch.ready.length, 0);
  const eBlock = sch.blocked.find(b => b.id === 'E');
  assert.ok(eBlock && eBlock.blockedBy.some(x => x.kind === 'resource' && x.targets.includes('test-db:main')));

  assert.equal(manageBlueprintResource({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', action: 'release', resource: 'test-db:main', holderId: 'ext-runner', dataDir: env.dataDir, now: now + 42 }).ok, true);
  bp = readBlueprint(initRes.blueprintPath);
  sch = getBlueprintSchedule(bp);
  assert.deepEqual(sch.ready.map(s => s.id), ['E']);
  graphReceipt('E');

  // 7) 反向精准失效 #1：B 内部修改 -> 仅失效下游 D/E（不改 B 自身，不影响无关切片 S、A、C）
  const invB = invalidateBlueprintTarget({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', sliceId: 'B', reason: 'B 内部缺陷返工', dataDir: env.dataDir, now: now + 50 });
  assert.equal(invB.ok, true);
  assert.deepEqual(invB.impact.affectedSliceIds.slice().sort(), ['D', 'E']);
  bp = readBlueprint(initRes.blueprintPath);
  assert.equal(Boolean(bp.runtime.sliceEvidence.S.invalidated), false);
  assert.equal(Boolean(bp.runtime.sliceEvidence.A.invalidated), false);
  assert.equal(Boolean(bp.runtime.sliceEvidence.C.invalidated), false);
  assert.equal(Boolean(bp.runtime.sliceEvidence.D.invalidated), true);
  assert.equal(Boolean(bp.runtime.sliceEvidence.E.invalidated), true);

  // 8) 反向精准失效 #2：契约 K 产出新版本 -> 失效 A/B/D/E，绝不波及独立链路 S 与 C
  const invK = invalidateBlueprintTarget({ workspaceRoot: env.workspaceRoot, conversationId: 'root-graph', contractId: 'K', reason: '契约 K 字段升级', dataDir: env.dataDir, now: now + 60 });
  assert.equal(invK.ok, true);
  assert.deepEqual(invK.impact.affectedSliceIds.slice().sort(), ['A', 'B', 'D', 'E']);
  bp = readBlueprint(initRes.blueprintPath);
  assert.equal(Boolean(bp.runtime.sliceEvidence.S.invalidated), false);
  assert.equal(Boolean(bp.runtime.sliceEvidence.C.invalidated), false);
  assert.equal(Boolean(bp.runtime.sliceEvidence.A.invalidated), true);
});

test('v2 依赖图静态校验：拦截跨契约环、重复契约生产方与未声明依赖', () => {
  // 环：K -> A (contract:K) -> K (dependsOn: A)
  const cyclic = makeKABSCDEBlueprint();
  cyclic.phases[0].stages.build.waves[0].slices[0].dependsOn = ['A'];
  const rCycle = validateBlueprint(cyclic);
  assert.equal(rCycle.ok, false);
  assert.ok(rCycle.errors.some(e => /环路|循环依赖/.test(e)));

  // 重复契约生产方
  const dupProd = makeKABSCDEBlueprint();
  dupProd.phases[1].stages.build.waves[0].slices[0].producesContracts = ['K'];
  const rDup = validateBlueprint(dupProd);
  assert.equal(rDup.ok, false);
  assert.ok(rDup.errors.some(e => /多个生产方|重复声明|唯一/.test(e)));
});

test('局部快照精准隔离：无关切片并发改动不使本片失效，输入/锁文件改动精准失效，全仓通配回退', (t) => {
  const env = createV2Env({
    gitFiles: {
      'src/contract.js': 'export const V = 1;\n',
      'src/a.js': 'export const a = 1;\n',
      'src/s.js': 'export const s = 1;\n',
      'package-lock.json': '{"lockfileVersion":3}\n'
    }
  });
  t.after(env.cleanup);

  writeFileSync(join(env.workspaceRoot, 'src/a.js'), 'export const a = 2;\n', 'utf8');
  const snap1 = captureScopedBlueprintSnapshot(env.workspaceRoot, {
    scopes: ['src/a.js'],
    inputs: ['src/contract.js'],
    approvalHash: 'h1',
    match: matchPathToScopes
  });
  assert.equal(snap1.ok, true);
  assert.equal(snap1.isFullFallback, false);
  assert.deepEqual(snap1.scopedFiles, ['src/a.js']);

  // 并发修改无关切片 S 的文件 -> 切片 A 局部快照摘要纹丝不动
  writeFileSync(join(env.workspaceRoot, 'src/s.js'), 'export const s = 999;\n', 'utf8');
  const snap2 = captureScopedBlueprintSnapshot(env.workspaceRoot, {
    scopes: ['src/a.js'],
    inputs: ['src/contract.js'],
    approvalHash: 'h1',
    match: matchPathToScopes
  });
  assert.equal(snap2.ok, true);
  assert.equal(snap2.scopedDigest, snap1.scopedDigest);

  // 修改切片 A 的只读输入 src/contract.js -> 切片 A 局部快照立刻失效
  writeFileSync(join(env.workspaceRoot, 'src/contract.js'), 'export const V = 2;\n', 'utf8');
  const snap3 = captureScopedBlueprintSnapshot(env.workspaceRoot, {
    scopes: ['src/a.js'],
    inputs: ['src/contract.js'],
    approvalHash: 'h1',
    match: matchPathToScopes
  });
  assert.equal(snap3.ok, true);
  assert.notEqual(snap3.scopedDigest, snap1.scopedDigest);

  // 还原 contract.js，修改仓库依赖锁 package-lock.json -> 同样失效
  writeFileSync(join(env.workspaceRoot, 'src/contract.js'), 'export const V = 1;\n', 'utf8');
  writeFileSync(join(env.workspaceRoot, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}\n', 'utf8');
  const snap4 = captureScopedBlueprintSnapshot(env.workspaceRoot, {
    scopes: ['src/a.js'],
    inputs: ['src/contract.js'],
    approvalHash: 'h1',
    match: matchPathToScopes
  });
  assert.equal(snap4.ok, true);
  assert.notEqual(snap4.scopedDigest, snap1.scopedDigest);

  // 全仓通配范围保守回退全工作树快照
  const fullSnap = captureScopedBlueprintSnapshot(env.workspaceRoot, {
    scopes: ['**'],
    approvalHash: 'h1',
    match: matchPathToScopes
  });
  assert.equal(fullSnap.ok, true);
  assert.equal(fullSnap.isFullFallback, true);
});

test('主规划者零业务代码写锁、原子资源预占、幂等重发与超时保守占用', (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_210_000_000;
  env.setQuota(85, 85, now);
  env.addConv('root-lock');
  env.addConv('child-eng', { agentName: 'eng-other', parentId: 'root-lock' });

  // 1) 未进入多人编排（单人任务）：主会话直接编辑代码完全放行
  const singleEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'tc-0', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js'), Target: 'a', Replacement: 'b' } }
  }, { ...env, now });
  assert.equal(singleEdit.decision, 'allow');

  // 2) 初始化 v2 编排蓝图并派发跨阶段切片 K（P1）与 S（P2）
  const initRes = initBlueprint(makeKABSCDEBlueprint(), { workspaceRoot: env.workspaceRoot, conversationId: 'root-lock', dataDir: env.dataDir, now });
  assert.equal(initRes.ok, true);

  const dispatchK = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: {
      id: 'req-k-1',
      name: 'swarm',
      args: { action: 'add', name: 'eng-k', model: 'gemini-4-neon-xhigh', brief: '冻结核心契约 K' }
    }
  }, { ...env, now: now + 100 });
  assert.equal(dispatchK.decision, 'allow');
  assert.match(dispatchK.overwrite?.brief || '', /天工切片定位/);

  // 幂等重复请求（相同 toolCall.id）：允许放行且不制造重复 attempt
  const bpAfterK1 = readBlueprint(initRes.blueprintPath);
  assert.equal(bpAfterK1.runtime.coordinatorWriteLocked, true);
  assert.equal(bpAfterK1.runtime.attempts.length, 1);

  const dupDispatchK = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: {
      id: 'req-k-1',
      name: 'swarm',
      args: { action: 'add', name: 'eng-k', model: 'gemini-4-neon-xhigh', brief: '冻结核心契约 K' }
    }
  }, { ...env, now: now + 120 });
  // 顺序幂等重发：同 requestId 必须严格放行且绝不生成第二个 attempt
  assert.equal(dupDispatchK.decision, 'allow', '同 requestId 顺序幂等重试应直接放行');
  assert.equal(readBlueprint(initRes.blueprintPath).runtime.attempts.length, 1);

  // 3) 跨阶段并发派发 P2 独立切片 S（不等 P1 完成）
  const dispatchS = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: {
      id: 'req-s-1',
      name: 'swarm',
      args: { action: 'add', name: 'eng-s', model: 'gemini-4-hydrogen-xhigh', brief: '实现 P2 独立切片 S' }
    }
  }, { ...env, now: now + 150 });
  assert.equal(dispatchS.decision, 'allow');

  // 4) 主规划者写锁硬拦截：全量直写、MCP 批量编辑、call_mcp_tool 封装与畸形 JSON Fail-Closed 均拒绝
  for (const toolCall of [
    { id: 'w1', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } },
    { id: 'w2', name: 'write_file', args: { Path: join(env.workspaceRoot, 'test/fix.test.mjs') } },
    { id: 'w3', name: 'replace_file_content', args: { TargetFile: join(env.workspaceRoot, 'scripts/mig.mjs') } },
    { id: 'w4', name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: env.workspaceRoot, edits: [{ path: 'src/b.js', hunks: [] }] } },
    { id: 'w4b', name: 'write_to_file', args: { AbsolutePath: join(env.workspaceRoot, 'src/c.js') } },
    { id: 'w4c', name: 'patch_file', args: { filePath: join(env.workspaceRoot, 'src/d.js') } },
    { id: 'w4d', name: 'mcp__agy-fast__fast_apply_edits', args: { cwd: env.workspaceRoot, edits: JSON.stringify([{ Path: 'src/e.js' }]) } },
    { id: 'w4e', name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'fast_apply_edits', Arguments: JSON.stringify({ cwd: env.workspaceRoot, edits: [{ path: 'src/a.js' }] }) } },
    { id: 'w4f', name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'fast_apply_edits', Arguments: '{"edits":"[truncated malformed json' } },
    { id: 'w4g', name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'fast_apply_edits', Arguments: '{"edits":null}' } },
    { id: 'w4h', name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'fast_apply_edits', Arguments: '{"edits":[{"path":".tiangong/execution-board.md"},{"path":"src/a.js' } },
    { id: 'w4i', name: 'apply_patch', args: { input: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-1\n+2\n*** End Patch\n' } },
    { id: 'w4j', name: 'apply_patch', args: {} }
  ]) {
    const res = dispatchHookEvent('PreToolUse', {
      conversationId: 'root-lock',
      workspacePaths: [env.workspaceRoot],
      toolCall
    }, { ...env, now: now + 200 });
    assert.equal(res.decision, 'deny', `${toolCall.name} (${toolCall.id}) 必须被主规划写锁拦截`);
    assert.match(res.reason, /主规划者代码写锁/);
  }

  // 暂停状态下主规划者写锁依然生效
  assert.equal(setBlueprintPaused({ workspaceRoot: env.workspaceRoot, conversationId: 'root-lock', paused: true, dataDir: env.dataDir, now: now + 210 }).ok, true);
  const pausedEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'w5', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } }
  }, { ...env, now: now + 220 });
  assert.equal(pausedEdit.decision, 'deny');

  // 主规划者修改 .tiangong/ 计划文件与工作区外临时文件始终放行
  const planEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'w6', name: 'write_file', args: { Path: join(env.workspaceRoot, '.tiangong/execution-board.md') } }
  }, { ...env, now: now + 230 });
  assert.equal(planEdit.decision, 'allow');

  // 子工程师写入工作区代码始终放行
  const childEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'child-eng',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'w7', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }
  }, { ...env, now: now + 240 });
  assert.equal(childEdit.decision, 'allow');

  // #skip-plan 只跳过提醒，不授予主规划写权
  const skipEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-lock',
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '紧急修一行 #skip-plan',
    toolCall: { id: 'w8', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } }
  }, { ...env, now: now + 250 });
  assert.equal(skipEdit.decision, 'deny');

  // 5) unconfirmed_timeout 保守保留占用，绝不自动释放
  assert.equal(setBlueprintPaused({ workspaceRoot: env.workspaceRoot, conversationId: 'root-lock', paused: false, dataDir: env.dataDir, now: now + 260 }).ok, true);
  const kAttemptId = readBlueprint(initRes.blueprintPath).runtime.attempts.find(a => a.sliceId === 'K').attemptId;
  const timeoutRes = confirmBlueprintAttempt({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'root-lock',
    attemptId: kAttemptId,
    status: 'unconfirmed_timeout',
    reason: '派工请求超时待核实',
    dataDir: env.dataDir,
    now: now + 270
  });
  assert.equal(timeoutRes.ok, true);
  const bpTimeout = readBlueprint(initRes.blueprintPath);
  assert.equal(bpTimeout.phases[0].stages.build.waves[0].slices[0].status, 'in_progress');
  const schTimeout = getBlueprintSchedule(bpTimeout);
  assert.equal(schTimeout.ready.some(s => s.id === 'K'), false);
});

test('同批资源与读写冲突全量原子拒绝：绝不部分持有资源或部分预占', (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_220_000_000;
  env.setQuota(85, 85, now);
  env.addConv('root-batch');

  const bpInput = makeKABSCDEBlueprint({
    phases: [
      {
        id: 'P1',
        title: '资源与读写互斥测试',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  {
                    id: 'S1',
                    kind: 'implementation',
                    title: '占用端口 3000',
                    owner: 'worker-1',
                    tier: 'L2',
                    writeScopes: ['src/one.js'],
                    inputs: [],
                    dependsOn: [],
                    requires: [],
                    resources: ['port:3000'],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  },
                  {
                    id: 'S2',
                    kind: 'implementation',
                    title: '同样争用端口 3000',
                    owner: 'worker-2',
                    tier: 'L2',
                    writeScopes: ['src/two.js'],
                    inputs: [],
                    dependsOn: [],
                    requires: [],
                    resources: ['port:3000', 'test-db:aux'],
                    verifyCmd: 'node --test test/contract.test.mjs'
                  }
                ]
              }
            ]
          },
          review: { strategy: 'single', invariants: ['无资源死锁'] },
          verify: { mode: 'live', entryPoints: ['src/one.js'], scenarios: ['基础'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: '合流' }
        }
      }
    ]
  });

  const initRes = initBlueprint(bpInput, { workspaceRoot: env.workspaceRoot, conversationId: 'root-batch', dataDir: env.dataDir, now });
  assert.equal(initRes.ok, true);

  const batchDeny = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-batch',
    workspacePaths: [env.workspaceRoot],
    toolCall: {
      id: 'batch-1',
      name: 'swarm',
      args: {
        action: 'add',
        name: 'worker',
        model: 'gemini-4-hydrogen-xhigh',
        tasks: ['实现 S1', '实现 S2']
      }
    }
  }, { ...env, now: now + 100 });
  assert.equal(batchDeny.decision, 'deny');
  assert.match(batchDeny.reason, /资源|冲突/);

  const bpAfter = readBlueprint(initRes.blueprintPath);
  assert.deepEqual(bpAfter.runtime.activeResources, {});
  assert.equal(bpAfter.runtime.attempts.length, 0);
  assert.equal(bpAfter.phases[0].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(bpAfter.phases[0].stages.build.waves[0].slices[1].status, 'pending');
});

test('受控审改转修权（grant-repair）、改过代码禁自证、公告板可见性诚实标注与系统观察员豁免', (t) => {
  const env = createV2Env({ gitFiles: { 'src/a.js': 'export const a = 0;\n' } });
  t.after(env.cleanup);
  const now = 1_796_230_000_000;
  env.setQuota(85, 85, now);

  // 1) 命令回执回放（7 种非零变体 + 2 种批量假通过 + 后台 taskId 绑定 + 忽略定时器唤醒）
  const sevenNonZero = [
    'Command exited with code 1',
    'Exit code: 2',
    'Command failed with exit code 127',
    'exited with status 1',
    'exit_code: 1',
    'Process returned non-zero exit',
    'Exit status: 3'
  ];
  const transcriptEntries = [];
  for (let idx = 0; idx < sevenNonZero.length; idx++) {
    const tsIso = new Date(now + idx * 1000).toISOString();
    transcriptEntries.push(
      { type: 'PLANNER_RESPONSE', model: 'neon', created_at: tsIso, tool_calls: [{ name: 'run_command', args: { CommandLine: `cmd-${idx}` } }] },
      { type: 'GENERIC', status: 'DONE', content: sevenNonZero[idx] }
    );
  }
  // 2 种批量工具假通过：外层 DONE 但内层子项失败或未运行
  transcriptEntries.push(
    {
      type: 'PLANNER_RESPONSE',
      model: 'neon',
      created_at: new Date(now + 20_000).toISOString(),
      tool_calls: [{ name: 'mcp_agy-fast_fast_run_checks', args: { commands: [{ command: 'npm test' }] } }]
    },
    { type: 'GENERIC', status: 'DONE', content: '[FAIL] npm test (exit 1)\n1 failed' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'neon',
      created_at: new Date(now + 21_000).toISOString(),
      tool_calls: [{ name: 'mcp_agy-fast_fast_run_checks', args: { commands: [{ command: 'npm run lint' }] } }]
    },
    { type: 'GENERIC', status: 'DONE', content: '[SKIP] npm run lint (not run due to timeout budget)' },
    // 后台命令启动 -> 定时器误唤醒（必须忽略）-> 最终真完成回执
    {
      type: 'PLANNER_RESPONSE',
      model: 'neon',
      created_at: new Date(now + 30_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run verify-bg' } }]
    },
    { type: 'GENERIC', status: 'DONE', content: 'Tool is running as a background task with task id: conv-r/task-901' },
    { type: 'SYSTEM_NOTIFICATION', created_at: new Date(now + 31_000).toISOString(), content: 'Timer fired for schedule polling check' },
    { type: 'TASK_COMPLETION', created_at: new Date(now + 32_000).toISOString(), content: 'Task id "conv-r/task-901" finished with result:\nCommand exited with code 0.\nAll passed' },
    // 另一条后台命令启动但未完成（仅有定时器唤醒）-> 不得通过
    {
      type: 'PLANNER_RESPONSE',
      model: 'neon',
      created_at: new Date(now + 33_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run verify-stuck' } }]
    },
    { type: 'GENERIC', status: 'DONE', content: 'Tool is running as a background task with task id: conv-r/task-902' },
    { type: 'SYSTEM_NOTIFICATION', created_at: new Date(now + 34_000).toISOString(), content: 'Timer wakeup: still waiting on conv-r/task-902' },
    // 同批次并发：后台 run_command + 同轮 read_file + edit_file -> 后台启动转入待完成追踪后，同批已完成的读写回执不得被整批丢弃
    {
      type: 'PLANNER_RESPONSE',
      model: 'neon',
      created_at: new Date(now + 35_000).toISOString(),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'npm run bg-parallel' } },
        { name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } },
        { name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } }
      ]
    },
    { type: 'GENERIC', status: 'DONE', content: 'Tool is running as a background task with task id: conv-r/task-903' },
    { type: 'GENERIC', status: 'DONE', content: 'Showing lines 1-1 of 1\n1: export const a = 0;\n' },
    { type: 'GENERIC', status: 'DONE', content: 'Edited src/a.js successfully.' },
    { type: 'TASK_COMPLETION', created_at: new Date(now + 36_000).toISOString(), content: 'Task id "conv-r/task-903" finished with result:\nCommand exited with code 0.\nOK' }
  );
  const receipts = collectBlueprintReceipts(transcriptEntries, env.workspaceRoot);
  for (let i = 0; i < sevenNonZero.length; i++) {
    const r = receipts.find(x => x.command === `cmd-${i}`);
    assert.equal(r?.passed, false, `非零变体 #${i} 不得判通过`);
  }
  assert.equal(receipts.find(x => x.command === 'npm test')?.passed, false, '批量工具内层 FAIL 不得判通过');
  assert.equal(receipts.find(x => x.command === 'npm run lint')?.passed, false, '批量工具内层 not run 不得判通过');
  const bgDone = receipts.filter(x => x.command === 'npm run verify-bg').at(-1);
  assert.equal(bgDone?.passed, true, '后台命令绑定真实完成回执后应通过');
  assert.equal(bgDone?.completedAt, now + 32_000);
  const bgStuck = receipts.filter(x => x.command === 'npm run verify-stuck').at(-1);
  assert.equal(bgStuck?.passed, false, '未收到真正完成回执的后台命令不得因定时器唤醒而通过');
  const siblingRead = receipts.find(x => x.name === 'read_file' && x.path === 'src/a.js');
  const siblingEdit = receipts.find(x => x.name === 'edit_file' && x.path === 'src/a.js');
  const bgParallel = receipts.filter(x => x.command === 'npm run bg-parallel').at(-1);
  assert.equal(siblingRead?.passed, true, '同批含后台命令时，并排完成的 read_file 回执不得丢失');
  assert.equal(siblingEdit?.passed, true, '同批含后台命令时，并排完成的 edit_file 回执不得丢失');
  assert.equal(bgParallel?.passed, true, '同批后台命令完成后也应正确绑定通过回执');

  // 2) 用完整 Core 流验证 grant-repair 登记不可自证与状态流转
  const rootId = 'root-ev';
  const bpInput = makeKABSCDEBlueprint({ orchestration: undefined });
  const init2 = initBlueprint(bpInput, { workspaceRoot: env.workspaceRoot, conversationId: rootId, dataDir: env.dataDir, now });
  assert.equal(init2.ok, true);
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: rootId, sliceId: 'K', status: 'in_review', dataDir: env.dataDir, now: now + 10 }).ok, true);
  const repairGrant = grantSliceRepair({
    workspaceRoot: env.workspaceRoot,
    conversationId: rootId,
    sliceId: 'K',
    memberName: 'reviewer-1',
    model: 'gemini-4-neon-xhigh',
    reason: 'src/contract.js:1 导出签名缺失字段',
    dataDir: env.dataDir,
    now: now + 20
  });
  assert.equal(repairGrant.ok, false, '缺少真实成员退役证据时不能授权');
  const bpRep = readBlueprint(init2.blueprintPath);
  assert.ok(!bpRep.runtime.sliceEvidence.K.repairAuthorized.includes('reviewer-1'));
  assert.equal(bpRep.runtime.attempts.some(a => a.mode === 'repair'), false);
});

test('evaluateBlueprintEvidence：未杀 monitor/narrator/idle browser 允许 land，但未杀业务工程师或主规划写代码必拒', async () => {
  const { createHash } = await import('node:crypto');
  const root = 'root-land-check';
  const rootHash = createHash('sha256').update(JSON.stringify(root)).digest('hex');
  const phase = makeKABSCDEBlueprint().phases[0];
  phase.stages.build.waves[0].slices = [phase.stages.build.waves[0].slices[0]];
  const sliceK = phase.stages.build.waves[0].slices[0];
  const roles = {
    l1Core: 'gemini-4-neon-xhigh',
    codeReviewer: 'gemini-4-neon-xhigh',
    visualReviewer: 'gemini-4-neon-xhigh',
    l2Worker: 'gemini-4-hydrogen-xhigh',
    fixer: 'gemini-4-hydrogen-xhigh',
    monitor: 'gemini-4-hydrogen-low'
  };
  const snapDigest = 'b'.repeat(64);
  const snapshot = { ok: true, digest: snapDigest, files: ['src/contract.js'], lineCounts: { 'src/contract.js': 1 }, lineCount: 1, frozenAt: 5, accepted: true };
  const checkpoint = { digest: snapDigest, at: 50, repairs: 0 };

  const makeMembers = ({ coordWrote = false, workerKilled = true, reviewerOnlyRepairer = false, boardRead = false } = {}) => {
    const list = [
      {
        id: rootHash,
        name: '',
        parent: '',
        idle: true,
        killed: false,
        models: ['gemini-4-neon-xhigh'],
        tools: ['swarm', 'run_command', ...(coordWrote ? ['edit_file'] : [])],
        receipts: [
          { name: 'swarm', passed: true, at: 10, target: 'eng-k' },
          { name: 'swarm', passed: true, at: 45, target: 'recheck-1' },
          ...(coordWrote ? [{ name: 'edit_file', path: 'src/contract.js', passed: true, at: 30 }] : []),
          { name: 'run_command', command: sliceK.verifyCmd, passed: true, skipped: false, at: 60, cwd: '' },
          { name: 'run_command', command: phase.stages.land.regressionCmd, passed: true, skipped: false, at: 65, cwd: '' }
        ]
      },
      {
        id: 'id-eng-k',
        name: 'eng-k',
        parent: root,
        idle: true,
        killed: workerKilled,
        models: ['gemini-4-neon-xhigh'],
        tools: ['edit_file'],
        receipts: [{ name: 'edit_file', path: 'src/contract.js', passed: true, at: 20 }]
      },
      { id: 'id-mon', name: 'monitor', parent: root, idle: true, killed: false, models: ['gemini-4-hydrogen-low'], tools: [], receipts: [] },
      { id: 'id-nar', name: 'narrator', parent: root, idle: true, killed: false, models: ['gemini-4-hydrogen-low'], tools: [], receipts: [] },
      { id: 'id-br', name: 'browser', parent: root, idle: true, killed: false, models: ['flash'], tools: [], receipts: [] }
    ];
    if (!reviewerOnlyRepairer) {
      list.push({
        id: 'id-recheck',
        name: 'recheck-1',
        parent: root,
        idle: true,
        killed: true,
        first: 51,
        models: ['gemini-4-neon-xhigh'],
        tools: ['read_file', 'post_message', ...(boardRead ? ['read_board'] : [])],
        receipts: [
          ...(boardRead ? [{ name: 'read_board', passed: true, at: 51, readBoardSince: 0 }] : []),
          { name: 'read_file', path: 'src/contract.js', passed: true, at: 52, range: [1, 1, 1] },
          { name: 'post_message', passed: true, at: 55, report: `TG-REVIEW ${snapDigest} PASS 0/0/0\n已完整核对契约文件边界与返回值签名` }
        ]
      });
    } else {
      list.push({
        id: 'id-repairer',
        name: 'repairer-1',
        parent: root,
        idle: true,
        killed: true,
        first: 51,
        models: ['gemini-4-neon-xhigh'],
        tools: ['read_file', 'post_message'],
        receipts: [
          { name: 'read_file', path: 'src/contract.js', passed: true, at: 52, range: [1, 1, 1] },
          { name: 'post_message', passed: true, at: 55, report: `TG-REVIEW ${snapDigest} PASS 0/0/0\n已完整核对契约文件边界与返回值签名` }
        ]
      });
    }
    return list;
  };

  // 1) 未杀 monitor/narrator/idle browser -> 允许 land，并如实记录 boardHistoryRead 与 independenceLevel
  const passLand = evaluateBlueprintEvidence({
    phase, members: makeMembers({ boardRead: true }), root, roles, snapshot, checkpoint, stage: 'land',
    match: matchPathToScopes, workspaceRoot: '/tmp/ws'
  });
  assert.equal(passLand.ok, true, passLand.message);
  assert.equal(passLand.boardHistoryRead, true);
  assert.equal(passLand.independenceLevel, 'new_member_independent_review');

  // 2) 主规划直接修改了业务文件 -> 必拒
  const coordFail = evaluateBlueprintEvidence({
    phase, members: makeMembers({ coordWrote: true }), root, roles, snapshot, checkpoint, stage: 'review',
    match: matchPathToScopes, workspaceRoot: '/tmp/ws'
  });
  assert.equal(coordFail.ok, false);
  assert.match(coordFail.message, /主规划/);

  // 3) 获得了 repairAuthorized 的成员不得自证放行
  const repairSelfFail = evaluateBlueprintEvidence({
    phase, members: makeMembers({ reviewerOnlyRepairer: true }), root, roles, snapshot, checkpoint, stage: 'review',
    match: matchPathToScopes, workspaceRoot: '/tmp/ws', repairAuthorized: ['repairer-1']
  });
  assert.equal(repairSelfFail.ok, false);

  // 4) 业务工程师未退役 -> land 仍必拒
  const unkilledBizFail = evaluateBlueprintEvidence({
    phase, members: makeMembers({ workerKilled: false }), root, roles, snapshot, checkpoint, stage: 'land',
    match: matchPathToScopes, workspaceRoot: '/tmp/ws'
  });
  assert.equal(unkilledBizFail.ok, false);
  assert.match(unkilledBizFail.message, /未退役/);
});

test('不能用查询和空成功验收，不能伪造 accepted 或反向登记 land', t => {
  const env=createV2Env(); t.after(env.cleanup);
  const ctx={...env,conversationId:'root-assert'};
  for (const cmd of ['git status --short','git diff --stat','node -e "process.exit(0)"']) {
    const input=makeKABSCDEBlueprint(); input.phases[0].stages.build.waves[0].slices[0].verifyCmd=cmd;
    assert.equal(initBlueprint(input,ctx).ok,false);
  }
  const init=initBlueprint(makeKABSCDEBlueprint(),ctx);
  const bp=init.blueprint;
  const slice=bp.phases[0].stages.build.waves[0].slices[0];
  slice.status='accepted';
  bp.runtime.sliceEvidence.K={verifyPassed:true,reviewStatus:'passed',independenceLevel:'unorchestrated'};
  assert.equal(getBlueprintSchedule(bp).accepted.length,0);
  assert.equal(getBlueprintSchedule(bp).ready.some(s=>s.id==='A'),false);
  writeFileSync(init.blueprintPath, JSON.stringify(bp));
  assert.equal(advanceBlueprintStage({...ctx,phaseId:'P1',stage:'build',status:'completed'}).ok,false);
});

test('v1 -> v3 安全迁移、不安全点拒绝、未知未来版本 Fail-Closed 与可恢复备份', (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_240_000_000;
  const bpDir = join(env.workspaceRoot, '.tiangong');
  mkdirSync(bpDir, { recursive: true });
  const bpPath = join(bpDir, 'swarm-blueprint.json');

  // 1) 未知高版本 v99：只读返回 null，migrate Fail-Closed 且不改磁盘
  const v99Raw = JSON.stringify({ version: 99, id: 'future-bp', kind: 'engineering', phases: [] });
  writeFileSync(bpPath, v99Raw, 'utf8');
  assert.equal(readBlueprint(bpPath), null);
  const m99 = migrateBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: 'root-mig', dataDir: env.dataDir, now });
  assert.equal(m99.ok, false);
  assert.equal(m99.code, 'UNSUPPORTED_VERSION');
  assert.equal(readFileSync(bpPath, 'utf8'), v99Raw);

  // 2) v1 存在 in_progress 切片 -> 非安全点拒绝，不改磁盘
  const v1InProg = {
    version: 1,
    id: 'v1-old',
    kind: 'engineering',
    projectTitle: '旧版迁移样本',
    goal: '测试安全点检查',
    workspaceRoot: env.workspaceRoot,
    workspaceMode: 'inherit',
    status: 'executing',
    activeConversationId: 'root-mig',
    envCheck: { checked: true, available: ['node'], gaps: [] },
    phases: [
      {
        id: 'P1',
        title: '第一阶段',
        status: 'in_progress',
        stages: {
          freeze: { status: 'completed', sharedFiles: ['src/shared.js'], contracts: ['C1'] },
          build: {
            status: 'in_progress',
            waves: [
              { id: 'W1', slices: [{ id: 'S1', title: '一', owner: 'w1', tier: 'L2', writeScopes: ['src/1.js'], status: 'in_progress', verifyCmd: 'npm test' }] },
              { id: 'W2', slices: [{ id: 'S2', title: '二', owner: 'w2', tier: 'L2', writeScopes: ['src/2.js'], status: 'pending', verifyCmd: 'npm test' }] }
            ]
          },
          review: { status: 'pending', strategy: 'single', invariants: ['无越界改动'] },
          verify: { status: 'pending', mode: 'live', entryPoints: ['src/1.js'], scenarios: ['s'] },
          land: { status: 'pending', regressionCmd: 'npm test', commitStrategy: 'commit' }
        }
      }
    ]
  };
  writeFileSync(bpPath, JSON.stringify(v1InProg, null, 2), 'utf8');
  const mBusy = migrateBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: 'root-mig', dataDir: env.dataDir, now });
  assert.equal(mBusy.ok, false);
  assert.equal(mBusy.code, 'UNSAFE_MIGRATION_POINT');
  assert.equal(JSON.parse(readFileSync(bpPath, 'utf8')).version, 1);

  // 3) 安全点迁移：W1 已 completed（无 v2 证据）-> 降为 in_review + needs_confirmation，W2 自动补显式依赖 S1，且生成可恢复备份
  v1InProg.phases[0].stages.build.waves[0].slices[0].status = 'completed';
  writeFileSync(bpPath, JSON.stringify(v1InProg, null, 2), 'utf8');
  env.addConv('root-mig');
  const options = { ...env, conversationId: 'root-mig', now, mapping:{ orchestration:'swarm' } };
  const preview = migrateBlueprint({ ...options, dryRun:true });
  assert.deepEqual(preview.pending,['S1']);
  assert.equal(JSON.parse(readFileSync(bpPath)).version,1);
  const noMode = migrateBlueprint({...options,mapping:{}});
  assert.equal(noMode.ok,false,'未指定且无法推断时不降级');
  const mOk = migrateBlueprint(options);
  assert.equal(mOk.ok, true, mOk.message);
  assert.equal(mOk.migrated, true);
  assert.ok(mOk.backupPath && existsSync(mOk.backupPath));
  assert.equal(mOk.blueprint.version, 3);
  assert.equal(mOk.blueprint.status, 'needs_confirmation');
  assert.equal(mOk.blueprint.runtime.sliceEvidence.S1.verifyPassed,false);
  assert.equal(mOk.blueprint.phases[0].stages.build.waves[0].slices[0].status, 'in_review');
  assert.deepEqual(mOk.blueprint.phases[0].stages.build.waves[1].slices[0].dependsOn, ['S1']);
});

test('跨根接力可恢复工作集移交、代际递增保写锁、子成员按需注入瘦身与多活跃阶段编队视图', async (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_250_000_000;
  env.setQuota(85, 85, now);
  env.addConv('root-r1');
  env.addConv('eng-other-conv', { agentName: 'eng-other', parentId: 'root-r1', status: 'CASCADE_RUN_STATUS_RUNNING' });

  const initRes = initBlueprint(makeKABSCDEBlueprint(), { workspaceRoot: env.workspaceRoot, conversationId: 'root-r1', dataDir: env.dataDir, now });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.relayLinked, true);

  // 1) 子成员 Channel A 按需注入极简边界（不含完整角色配置表与协调者 CLI）
  const childInject = dispatchHookEvent('PreInvocation', {
    conversationId: 'eng-other-conv',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '继续实现切片'
  }, { ...env, now: now + 10 });
  const childText = childInject.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(childText, /天工工程成员提醒/);
  assert.equal(childText.includes('天工实时配置表'), false);
  assert.equal(childText.includes('dist/blueprint-cli.mjs'), false);

  // 2) 多活跃阶段编队视图（Fleet）暴露 activePhaseIds、scheduleSummary 与 coordinatorWriteLocked
  // 先通过 PreToolUse 派发 K 与 S 激活写锁与双阶段活跃
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-r1',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'r-k', name: 'swarm', args: { action: 'add', name: 'eng-k', model: 'gemini-4-neon-xhigh', brief: '冻结 K' } }
  }, { ...env, now: now + 20 }).decision, 'allow');
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-r1',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'r-s', name: 'swarm', args: { action: 'add', name: 'eng-s', model: 'gemini-4-hydrogen-xhigh', brief: '独立 S' } }
  }, { ...env, now: now + 25 }).decision, 'allow');

  const fleet = readSessionFleet('root-r1', { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: true, now: now + 30 });
  assert.equal(fleet.found, true);
  assert.equal(fleet.blueprint.version, 3);
  assert.equal(fleet.blueprint.coordinatorWriteLocked, true);
  assert.deepEqual(fleet.blueprint.activePhaseIds, ['P1', 'P2']);
  assert.equal(fleet.blueprint.scheduleSummary.inProgress.length, 2);

  // 3) 存在在途切片 K/S 时，接力边界关闭（BLUEPRINT_IN_PROGRESS）；结清全部在途并产出一个已冻结契约后，边界打开并完成跨根接力
  const mockFetch = async (url) => {
    if (url.endsWith('/CreateConversation')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'root-r2', state: { runState: 'RUN_STATE_RUNNING' } } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'root-r2', state: { runState: 'RUN_STATE_RUNNING' } } }) };
  };
  const blockedHandoff = await executeRelayHandoff({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'root-r1',
    lsAddress: '127.0.0.1:49999',
    csrfToken: 'tok',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 40,
    fetchImpl: mockFetch,
    sleepImpl: async () => {}
  });
  assert.equal(blockedHandoff.ok, false);
  assert.equal(blockedHandoff.code, 'BLUEPRINT_IN_PROGRESS');

  env.addConv('eng-other-conv', { agentName: 'eng-other', parentId: 'root-r1', killed:1 });
  // K/S 交回待审而未通过：可移交，不能借此解锁任意依赖。
  for (const sliceId of ['K','S']) {
    const back = advanceBlueprintStage({...env, conversationId:'root-r1', sliceId, status:'in_review', now:now+50});
    assert.ok(back.ok, back.message);
  }
  const relayState = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
  const promptText = buildRelayPrompt(relayState, { targetStage: relayState.stages[0], appDataDir: env.appDataDir });
  assert.match(promptText, /可恢复工作集/);
  assert.match(promptText, /待.*复核|待审/);
  assert.doesNotMatch(promptText, /K@deadbeef/);

  const okHandoff = await executeRelayHandoff({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'root-r1',
    lsAddress: '127.0.0.1:49999',
    csrfToken: 'tok',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 60,
    fetchImpl: mockFetch,
    sleepImpl: async () => {}
  });
  assert.equal(okHandoff.code,'HANDOFF_PENDING',okHandoff.message);
  for (const conversationId of ['root-r1','root-r2']) {
    const pending = dispatchHookEvent('PreToolUse', {conversationId,workspacePaths:[env.workspaceRoot],lastUserInput:'#skip-plan',
      toolCall:{name:'run_command',args:{CommandLine:'git commit -m bad'}}}, {...env,now:now+60});
    assert.equal(pending.decision,'deny');
  }
  assert.equal(readBlueprint(initRes.blueprintPath).activeConversationId,'root-r1');
  assert.equal(reconcileRelayOwnership({ conversationId:'root-r2',workspacePaths:[env.workspaceRoot] }, {...env, now:now+61}, {acknowledge:true}).role,'active');
  assert.equal(okHandoff.conversationId, 'root-r2');

  const bpAfterRelay = readBlueprint(initRes.blueprintPath);
  assert.equal(bpAfterRelay.activeConversationId, 'root-r2');
  assert.equal(bpAfterRelay.runtime.generation, 2);
  assert.deepEqual(bpAfterRelay.runtime.previousRoots, ['root-r1']);
  assert.equal(bpAfterRelay.runtime.coordinatorWriteLocked, true);

  // 旧根 root-r1 丧失派工权且仍受主规划写锁限制，新根 root-r2 继承写锁
  const oldRootDispatch = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-r1',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'old-a', name: 'swarm', args: { action: 'add', name: 'eng-a', model: 'gemini-4-hydrogen-xhigh', brief: '旧根尝试派工' } }
  }, { ...env, now: now + 70 });
  assert.equal(oldRootDispatch.decision, 'deny');

  const oldRootEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-r1',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'old-e', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } }
  }, { ...env, now: now + 75 });
  assert.equal(oldRootEdit.decision, 'deny');
  assert.match(oldRootEdit.reason, /旧会话不得|主规划者代码写锁/);
  const stop = () => dispatchHookEvent('Stop', {conversationId:'root-r1',workspacePaths:[env.workspaceRoot],terminationReason:'NO_TOOL_CALL'}, {...env, now:now+3000});
  env.addConv('eng-k-old', {agentName:'eng-k',parentId:'root-r1',killed:1});
  assert.deepEqual(stop(), {}, '旧根交棒后不因缺名称匹配的 reviewer 再次唤醒');
  env.writeTranscript('root-r1', [
    {type:'PLANNER_RESPONSE', created_at:new Date(now+1000).toISOString(), tool_calls:[{name:'edit_file',args:{Path:join(env.workspaceRoot,'src/contract.js')}}]},
    {type:'GENERIC',status:'DONE',created_at:new Date(now+2000).toISOString(),content:'Edited src/contract.js'}
  ]);
  assert.deepEqual(stop(), {});
  assert.equal(readBlueprint(initRes.blueprintPath).runtime.sliceEvidence.K.invalidated,true);
  assert.deepEqual(stop(), {}, '迟到写入重复事件不重派');

  env.addConv('root-r2');
  const newRootEdit = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-r2',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'new-e', name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/a.js') } }
  }, { ...env, now: now + 80 });
  assert.equal(newRootEdit.decision, 'deny');
  assert.match(newRootEdit.reason, /主规划者代码写锁/);
});

test('真实 transcript_full 端到端闭环：freeze 切片基线不死锁、grant-repair 真交接、禁自证、双修终审、跨根接力验收与跨阶段并发 git commit', async (t) => {
  const env = createV2Env({
    gitFiles: {
      'src/contract.js': 'export const V = 0;\n',
      'src/s.js': 'export const S = 0;\n',
      'package-lock.json': '{"lockfileVersion":3}\n'
    }
  });
  t.after(env.cleanup);
  const now = 1_796_260_000_000;
  env.setQuota(85, 85, now);

  // 单切片 P1（freeze 切片 K）+ P2（独立切片 S），真实 orchestration='swarm'
  const raw = makeKABSCDEBlueprint({
    phases: [
      {
        id: 'P1',
        title: '契约冻结阶段',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [{
                id: 'K',
                kind: 'freeze',
                title: '冻结核心契约 K',
                owner: 'eng-k',
                tier: 'L1',
                writeScopes: ['src/contract.js'],
                inputs: [],
                producesContracts: ['K'],
                dependsOn: [],
                requires: [],
                resources: [],
                verifyCmd: 'node --test test/contract.test.mjs'
              }]
            }]
          },
          review: { strategy: 'single', invariants: ['导出字段完整'] },
          verify: { mode: 'live', entryPoints: ['src/contract.js'], scenarios: ['契约验证'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'P1 提交' }
        }
      },
      {
        id: 'P2',
        title: '并行阶段二',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [{
                id: 'S',
                kind: 'implementation',
                title: '独立切片 S',
                owner: 'eng-s',
                tier: 'L2',
                writeScopes: ['src/s.js'],
                inputs: [],
                dependsOn: [],
                requires: [],
                resources: [],
                verifyCmd: 'node --test test/contract.test.mjs'
              }]
            }]
          },
          review: { strategy: 'single', invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['src/s.js'], scenarios: ['S 验证'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'P2 提交' }
        }
      }
    ]
  });

  const {createHash} = await import('node:crypto');
  raw.acceptanceCriteria = ['契约通过独立核验'];
  raw.requirements = [{ id:'R1', criterionIndex:0, phaseId:'P1', sliceId:'K', source:'验收规范', scope:'local',
    kind:'test', command:'node verify.mjs', environment:'isolated', reportPath:'reports/contract.json',
    cases:[{id:'contract',assertions:['readback']}], requiresSignoff:true }];
  writeFileSync(join(env.workspaceRoot,'.git/info/exclude'), 'reports/\n');
  env.addConv('root-e2e');
  const coordEntries = [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 1000).toISOString(), tool_calls: [] }
  ];
  env.writeTranscript('root-e2e', coordEntries);

  const initRes = initBlueprint(raw, { workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', dataDir: env.dataDir, now });
  assert.equal(initRes.ok, true);

  // 未开工的 ready 态不应误拦 Stop（返回 null 表示跳过门禁）
  assert.equal(inspectBlueprintDelivery({ conversationId: 'root-e2e', workspacePaths: [env.workspaceRoot] }, { ...env, now: now + 500 }, 'stop'), null);

  // 1) 派发 K，模拟 eng-k 改写 src/contract.js 并交回 in_review
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'e2e-k1', name: 'swarm', args: { action: 'add', name: 'eng-k', model: 'gemini-4-neon-xhigh', brief: '冻结核心契约 K' } }
  }, { ...env, now: now + 2000 }).decision, 'allow');

  writeFileSync(join(env.workspaceRoot, 'src/contract.js'), 'export const V = 1;\n', 'utf8');
  env.addConv('conv-eng-k', { agentName: 'eng-k', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-eng-k', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 3000).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 3100).toISOString(), content: 'Edited src/contract.js' }
  ]);

  const toReview1 = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'in_review', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 4000 });
  assert.equal(toReview1.ok, true, toReview1.message);

  // 编排态严禁绕过 grant-repair 直接把 in_review 退回 in_progress
  const illegalDowngrade = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'in_progress', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 4500 });
  assert.equal(illegalDowngrade.ok, false);
  assert.equal(illegalDowngrade.code, 'REPAIR_GRANT_REQUIRED');

  // 2) grantSliceRepair 真实走 confirmSliceWriteHandover（含 appDataDir），把修权授给 reviewer-1
  const grant1 = grantSliceRepair({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'root-e2e',
    sliceId: 'K',
    memberName: 'reviewer-1',
    model: 'gemini-4-neon-xhigh',
    reason: 'src/contract.js 缺少版本导出字段',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 5000
  });
  assert.equal(grant1.ok, true, grant1.message);

  // 派发 reviewer-1 修复（故意不传 toolCall.id 验证空 requestId 防重派），二次空 requestId 重派同一修复租约必须被拒绝
  const dispRep1 = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e',
    workspacePaths: [env.workspaceRoot],
    toolCall: { name: 'swarm', args: { action: 'add', name: 'reviewer-1', model: 'gemini-4-neon-xhigh', brief: '修复 K 契约字段' } }
  }, { ...env, now: now + 5200 });
  assert.equal(dispRep1.decision, 'allow', dispRep1.reason);
  const dispRepDupEmptyId = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e',
    workspacePaths: [env.workspaceRoot],
    toolCall: { name: 'swarm', args: { action: 'add', name: 'reviewer-1', model: 'gemini-4-neon-xhigh', brief: '空 requestId 二次重派同一修复租约' } }
  }, { ...env, now: now + 5250 });
  assert.equal(dispRepDupEmptyId.decision, 'deny', '空 requestId 不得反复重派同一修复租约');
  const dispRepDupDifferentId = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'rep-req-2', name: 'swarm', args: { action: 'add', name: 'reviewer-1', model: 'gemini-4-neon-xhigh', brief: '二次重复派发同一修复租约' } }
  }, { ...env, now: now + 5300 });
  assert.equal(dispRepDupDifferentId.decision, 'deny');

  // 验证终态租约（e2e-k1 已 handed_back）不得再凭旧 requestId 幂等绕过重放
  const replayHandedBack = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'e2e-k1', name: 'swarm', args: { action: 'add', name: 'eng-k', model: 'gemini-4-neon-xhigh', brief: '重放已终态的旧 requestId' } }
  }, { ...env, now: now + 5350 });
  assert.equal(replayHandedBack.decision, 'deny', '已终态租约的旧 requestId 重放必须被拦截');

  // reviewer-1 修改 src/contract.js 并交回 in_review，随后企图自证 PASS -> 必须被拒绝！
  writeFileSync(join(env.workspaceRoot, 'src/contract.js'), 'export const V = 2;\nexport const SCHEMA = "v2";\n', 'utf8');
  const toReview2 = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'in_review', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 6000 });
  assert.equal(toReview2.ok, true, toReview2.message);
  const scopedDigest = readBlueprint(initRes.blueprintPath).runtime.sliceEvidence.K.outputDigest;
  assert.ok(scopedDigest);

  env.addConv('conv-rev-1', { agentName: 'reviewer-1', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-rev-1', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 5500).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 5600).toISOString(), content: 'Edited src/contract.js' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 6500).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 6600).toISOString(), content: 'Showing lines 1-2 of 2\n1: export const V = 2;\n2: export const SCHEMA = "v2";\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 6800).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${scopedDigest} PASS 0/0/0\nself check` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 6900).toISOString(), content: 'Posted message.' }
  ]);
  coordEntries.push(
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 7000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/contract.test.mjs' } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 7100).toISOString(), content: 'Command exited with code 0.\n' }
  );
  env.writeTranscript('root-e2e', coordEntries);

  const selfApproveDeny = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'accepted', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 7200 });
  assert.equal(selfApproveDeny.ok, false, '改过代码的修复成员绝不能自证通过');

  // 3) 全新独立成员 recheck-1 读完 src/contract.js 并带 read_board 历史读回执发 PASS -> 切片 K 成功 accepted！
  env.addConv('conv-recheck-1', { agentName: 'recheck-1', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-recheck-1', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 7400).toISOString(), tool_calls: [{ name: 'read_board', args: { since: 0 } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 7450).toISOString(), content: 'Board messages...' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 7500).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 7550).toISOString(), content: 'Showing lines 1-2 of 2\n1: export const V = 2;\n2: export const SCHEMA = "v2";\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 7600).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${scopedDigest} PASS 0/0/0\n独立核对契约字段与导出一致` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 7650).toISOString(), content: 'Posted message.' }
  ]);
  const acceptK = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'accepted', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 7800 });
  assert.equal(acceptK.ok, true, acceptK.message);

  // 核验二次返修（repairs >= 2）触发切片级终审门槛：即使 requireCleanFinalAudit=false，缺 final-1 也必拒
  const grant2 = grantSliceRepair({
    workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K',
    memberName: 'reviewer-2', model: 'gemini-4-neon-xhigh', reason: '补充注释行做二次修权回归',
    dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 7900
  });
  assert.equal(grant2.ok, true, grant2.message);
  writeFileSync(join(env.workspaceRoot, 'src/contract.js'), 'export const V = 3;\nexport const SCHEMA = "v2";\n', 'utf8');
  env.addConv('conv-rev-2', { agentName: 'reviewer-2', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-rev-2', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 7950).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 7980).toISOString(), content: 'Edited src/contract.js' }
  ]);
  const toReview3 = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'in_review', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 8000 });
  assert.equal(toReview3.ok, true, toReview3.message);
  const scopedDigest2 = readBlueprint(initRes.blueprintPath).runtime.sliceEvidence.K.outputDigest;
  env.addConv('conv-recheck-2', { agentName: 'recheck-2', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-recheck-2', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 8100).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 8150).toISOString(), content: 'Showing lines 1-2 of 2\n1: export const V = 3;\n2: export const SCHEMA = "v2";\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 8200).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${scopedDigest2} PASS 0/0/0\n二修初审已完整核对导出字段与边界行为` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 8250).toISOString(), content: 'Posted message.' }
  ]);
  coordEntries.push(
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 8300).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/contract.test.mjs' } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 8350).toISOString(), content: 'Command exited with code 0.\n' }
  );
  env.writeTranscript('root-e2e', coordEntries);
  const needFinalDeny = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'accepted', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 8400 });
  assert.equal(needFinalDeny.ok, false, '二次返修（repairs>=2）必须要求清零后新建独立 final-1 终审');
  assert.match(needFinalDeny.message, /终审/);

  env.addConv('conv-final-1', { agentName: 'final-1', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-final-1', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 8500).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 8550).toISOString(), content: 'Showing lines 1-2 of 2\n1: export const V = 3;\n2: export const SCHEMA = "v2";\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 8600).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${scopedDigest2} PASS 0/0/0\n独立终审已完整核对二修变更与契约一致性` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 8650).toISOString(), content: 'Posted message.' }
  ]);
  const acceptK2 = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', sliceId: 'K', status: 'accepted', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 8700 });
  assert.equal(acceptK2.ok, true, acceptK2.message);

  // 4) 跨根接力到 root-e2e-2，并在新根上完成 P1 的 review -> verify -> land（验证 v2bp:: 证据键跨根延续 + freeze 切片基线不死锁 + monitor/narrator/idle browser 豁免）
  const mockFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'root-e2e-2', state: { runState: 'RUN_STATE_RUNNING' } } }) });
  // 先退役原业务成员，保留 monitor/narrator/idle browser
  for (const [cid, name] of [['conv-eng-k', 'eng-k'], ['conv-rev-1', 'reviewer-1'], ['conv-recheck-1', 'recheck-1'], ['conv-rev-2', 'reviewer-2'], ['conv-recheck-2', 'recheck-2'], ['conv-final-1', 'final-1']]) {
    env.addConv(cid, { agentName: name, parentId: 'root-e2e', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  }
  env.addConv('conv-mon', { agentName: 'monitor', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-mon', [{ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-low', created_at: new Date(now + 1000).toISOString(), tool_calls: [] }]);
  env.addConv('conv-nar', { agentName: 'narrator', parentId: 'root-e2e', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-nar', [{ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-low', created_at: new Date(now + 1000).toISOString(), tool_calls: [] }]);

  const handoff = await executeRelayHandoff({
    workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e', lsAddress: '127.0.0.1:49999', csrfToken: 'tok',
    allowDirty: true, dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 9000, fetchImpl: mockFetch, sleepImpl: async () => {}
  });
  assert.equal(handoff.code,'HANDOFF_PENDING',handoff.message);
  assert.equal(reconcileRelayOwnership({conversationId:'root-e2e-2',workspacePaths:[env.workspaceRoot]}, {...env,now:now+9050}, {acknowledge:true}).role, 'active');
  env.addConv('root-e2e-2');
  const root2Entries = [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 9500).toISOString(), tool_calls: [] }
  ];
  env.writeTranscript('root-e2e-2', root2Entries);

  // 在新根上并行把 P2 的切片 S 置为 in_progress，并真实创建在途 conv-eng-s（RUNNING/未退役）且落盘修改 src/s.js！
  // 验证真实跨阶段并发脏文件 + 在途成员场景下，P1 仍可独立完成 review -> verify -> git commit -> land 不死锁！
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-e2e-2',
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'e2e-s1', name: 'swarm', args: { action: 'add', name: 'eng-s', model: 'gemini-4-hydrogen-xhigh', brief: '独立实现 S' } }
  }, { ...env, now: now + 9600 }).decision, 'allow');
  writeFileSync(join(env.workspaceRoot, 'src/s.js'), 'export const S = 42;\n', 'utf8');
  env.addConv('conv-eng-s', { agentName: 'eng-s', parentId: 'root-e2e-2', killed: 0, status: 'CASCADE_RUN_STATUS_RUNNING' });
  env.writeTranscript('conv-eng-s', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-xhigh', created_at: new Date(now + 9700).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src/s.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 9750).toISOString(), content: 'Edited src/s.js' }
  ]);

  // 推进 P1 review checkpoint -> 阶段独立审查 -> verify -> 检查跨阶段 git commit 放行 -> land
  const p1RevStart = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P1', stage: 'review', status: 'in_progress', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_000 });
  assert.equal(p1RevStart.ok, true, p1RevStart.message);
  const p1Digest = readBlueprint(initRes.blueprintPath).phases[0].checkpoint.digest;
  env.addConv('conv-p1-rev', { agentName: 'reviewer-9', parentId: 'root-e2e-2', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-p1-rev', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_100).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/contract.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_150).toISOString(), content: 'Showing lines 1-2 of 2\n1: export const V = 3;\n2: export const SCHEMA = "v2";\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_200).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${p1Digest} PASS 0/0/0\nP1 阶段跨根复审已完整核对全量文件变更清零` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_250).toISOString(), content: 'Posted message.' }
  ]);
  const p1RevDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P1', stage: 'review', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_300 });
  assert.equal(p1RevDone.ok, true, p1RevDone.message);

  root2Entries.push(
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_400).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/contract.test.mjs' } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_450).toISOString(), content: 'Command exited with code 0.\n' }
  );
  env.writeTranscript('root-e2e-2', root2Entries);
  const verify = () => advanceBlueprintStage({...env,conversationId:'root-e2e-2',phaseId:'P1',stage:'verify',now:now+10499});
  assert.match(verify().message, /R1.*未运行/);
  const report = JSON.stringify({version:1,kind:'test',scope:'local',environment:'isolated',startedAt:now+10452,completedAt:now+10460,
    cases:[{id:'contract',status:'passed',assertions:[{id:'readback',status:'passed'}]}]});
  const reportDigest = createHash('sha256').update(report).digest('hex');
  mkdirSync(join(env.workspaceRoot,'reports'));
  writeFileSync(join(env.workspaceRoot,'reports/contract.json'),report);
  root2Entries.push(
    {type:'PLANNER_RESPONSE',model:'gemini-4-neon-xhigh',created_at:new Date(now+10451).toISOString(),tool_calls:[{name:'run_command',args:{Cwd:env.workspaceRoot,CommandLine:'node verify.mjs'}}]},
    {type:'GENERIC',status:'DONE',created_at:new Date(now+10465).toISOString(),content:'Command exited with code 0.\nTG-ACCEPTANCE-V1 '+reportDigest});
  env.writeTranscript('root-e2e-2',root2Entries);
  assert.match(verify().message,/R1.*签认/);
  root2Entries.push({type:'USER_INPUT',status:'DONE',created_at:new Date(now+10480).toISOString(),
    content:'<USER_REQUEST>验收签认 R1 '+p1Digest+' '+reportDigest+'</USER_REQUEST>'});
  env.writeTranscript('root-e2e-2',root2Entries);
  const p1VerDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P1', stage: 'verify', status: 'completed', evidence: '契约实机验证通过', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_500 });
  assert.equal(p1VerDone.ok, true, p1VerDone.message);

  // 此时 P1 已 verify 完成且 P1 业务成员均已退役（monitor/narrator 未 kill），P2 成员 eng-s 真实 RUNNING 且已改写 src/s.js：P1 收口提交与 land 必须不死锁！
  const commitCheck = inspectBlueprintDelivery({ conversationId: 'root-e2e-2', workspacePaths: [env.workspaceRoot] }, { ...env, now: now + 10_600 }, 'land');
  assert.equal(commitCheck?.ok, true, commitCheck?.message);

  const p1LandDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P1', stage: 'land', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_700 });
  assert.equal(p1LandDone.ok, true, p1LandDone.message);
  assert.equal(p1LandDone.blueprint.runtime.phaseEvidence.P1.checks[0].evidence.reportDigest, reportDigest);
  // 提交当前阶段并换 HEAD 后，完整重核仍须找到原候选，不得把新 HEAD 当作空基线。
  execFileSync('git',['-C',env.workspaceRoot,'add','--','src/contract.js'], {stdio:'ignore'});
  execFileSync('git',['-C',env.workspaceRoot,'commit','-qm','合流已验收契约'], {stdio:'ignore'});

  // 5) 最终阶段 P2 收口：若仓库存在超出全部蓝图阶段范围的游离改动（src/rogue.js）或 eng-s 未退役 -> 最终 land 必拒；清理并退役后通过！
  env.addConv('conv-eng-s', { agentName: 'eng-s', parentId: 'root-e2e-2', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE' });
  const sInRev = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', sliceId: 'S', status: 'in_review', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_800 });
  assert.equal(sInRev.ok, true, sInRev.message);
  const sDigest = readBlueprint(initRes.blueprintPath).runtime.sliceEvidence.S.outputDigest;
  env.addConv('conv-s-rev', { agentName: 'reviewer-s', parentId: 'root-e2e-2', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-s-rev', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_850).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/s.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_860).toISOString(), content: 'Showing lines 1-1 of 1\n1: export const S = 42;\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_880).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${sDigest} PASS 0/0/0\n切片 S 独立审查已完整核对范围变更清零` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_890).toISOString(), content: 'Posted message.' }
  ]);
  root2Entries.push(
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 10_900).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/contract.test.mjs' } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 10_910).toISOString(), content: 'Command exited with code 0.\n' }
  );
  env.writeTranscript('root-e2e-2', root2Entries);
  const sAccept = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', sliceId: 'S', status: 'accepted', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 10_950 });
  assert.equal(sAccept.ok, true, sAccept.message);

  const p2RevStart = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'review', status: 'in_progress', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_000 });
  assert.equal(p2RevStart.ok, true, p2RevStart.message);
  const p2Digest = readBlueprint(initRes.blueprintPath).phases[1].checkpoint.digest;
  env.addConv('conv-p2-rev', { agentName: 'reviewer-10', parentId: 'root-e2e-2', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.writeTranscript('conv-p2-rev', [
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 11_050).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src/s.js') } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 11_060).toISOString(), content: 'Showing lines 1-1 of 1\n1: export const S = 42;\n' },
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 11_080).toISOString(), tool_calls: [{ name: 'post_message', args: { text: `TG-REVIEW ${p2Digest} PASS 0/0/0\nP2 最终阶段复审已完整核对全部范围变更清零` } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 11_090).toISOString(), content: 'Posted message.' }
  ]);
  const p2RevDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'review', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_100 });
  assert.equal(p2RevDone.ok, true, p2RevDone.message);
  root2Entries.push(
    { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date(now + 11_150).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/contract.test.mjs' } }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(now + 11_160).toISOString(), content: 'Command exited with code 0.\n' }
  );
  env.writeTranscript('root-e2e-2', root2Entries);
  const p2VerDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'verify', status: 'completed', evidence: 'P2 实机验证通过', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_200 });
  assert.equal(p2VerDone.ok, true, p2VerDone.message);

  // 未退役 eng-s 时最终阶段 P2 land 必拒
  const p2LandUnretired = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'land', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_250 });
  assert.equal(p2LandUnretired.ok, false, '最终阶段收口时未退役业务工程师必拒');
  assert.match(p2LandUnretired.message, /未退役/);

  // 退役 eng-s 但存在游离未归属文件 src/rogue.js -> 最终阶段 P2 land 必拒
  env.addConv('conv-eng-s', { agentName: 'eng-s', parentId: 'root-e2e-2', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  writeFileSync(join(env.workspaceRoot, 'src/rogue.js'), 'export const rogue = 1;\n', 'utf8');
  const p2LandRogue = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'land', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_300 });
  assert.equal(p2LandRogue.ok, false, '最终阶段收口存在游离越界文件必拒');
  assert.match(p2LandRogue.message, /未归属变更/);

  // 删除游离文件后，P2 最终阶段 land 干净闭环通过！
  rmSync(join(env.workspaceRoot, 'src/rogue.js'));
  const p2LandDone = advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-e2e-2', phaseId: 'P2', stage: 'land', status: 'completed', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 11_350 });
  assert.equal(p2LandDone.ok, true, p2LandDone.message);
  const ctx = {...env,now:now+11400};
  const confirm = () => inspectBlueprintDelivery({conversationId:'root-e2e-2',workspacePaths:[env.workspaceRoot]},ctx,'stop');
  assert.equal(confirm()?.ok,true);
  writeFileSync(join(env.workspaceRoot,'reports/contract.json'),report+' ');
  assert.match(confirm().message,/R1.*变化/);
});

test('phase.requires 成环检测、跨阶段 landed 传递失效与 CLI confirm(--identity)/migrate(--app-data-dir)', async (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const now = 1_796_270_000_000;

  // 1) phase.requires 形成跨阶段环路（P1 依赖 landed:P2，P2 依赖 landed:P1）必须被静态检环拦截
  const cyclicPhase = makeKABSCDEBlueprint({ orchestration: undefined });
  cyclicPhase.phases[0].requires = ['landed:P2'];
  cyclicPhase.phases[1].requires = ['landed:P1'];
  const vCyc = validateBlueprint(cyclicPhase);
  assert.equal(vCyc.ok, false);
  assert.ok(vCyc.errors.some(e => /环路|循环依赖/.test(e)));

  // 2) landed:P1 触发跨阶段传递失效：S1(P1) -> P1 -> P2(phase.requires: ['landed:P1'])/S3 -> S4 全部精准失效
  const chainBp = makeKABSCDEBlueprint({
    orchestration: undefined,
    phases: [
      {
        id: 'P1',
        title: '阶段一',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: { waves: [{ id: 'W1', slices: [{ id: 'S1', kind: 'implementation', title: 'S1', owner: 'w1', tier: 'L2', writeScopes: ['src/1.js'], inputs: [], dependsOn: [], requires: [], resources: [], verifyCmd: 'node --test test/contract.test.mjs' }] }] },
          review: { strategy: 'single', invariants: ['ok'] },
          verify: { mode: 'live', entryPoints: ['src/1.js'], scenarios: ['ok'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'ok' }
        }
      },
      {
        id: 'P2',
        title: '阶段二',
        requires: ['landed:P1'],
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [
                { id: 'S3', kind: 'implementation', title: 'S3', owner: 'w3', tier: 'L2', writeScopes: ['src/3.js'], inputs: [], dependsOn: [], requires: [], resources: [], verifyCmd: 'node --test test/contract.test.mjs' },
                { id: 'S4', kind: 'implementation', title: 'S4', owner: 'w4', tier: 'L2', writeScopes: ['src/4.js'], inputs: [], dependsOn: ['S3'], requires: [], resources: [], verifyCmd: 'node --test test/contract.test.mjs' }
              ]
            }]
          },
          review: { strategy: 'single', invariants: ['ok'] },
          verify: { mode: 'live', entryPoints: ['src/3.js'], scenarios: ['ok'] },
          land: { regressionCmd: 'node --test test/contract.test.mjs', commitStrategy: 'ok' }
        }
      }
    ]
  });
  const initChain = initBlueprint(chainBp, { workspaceRoot: env.workspaceRoot, conversationId: 'root-chain', dataDir: env.dataDir, now });
  assert.equal(initChain.ok, true);
  assert.equal(advanceBlueprintStage({ workspaceRoot: env.workspaceRoot, conversationId: 'root-chain', sliceId: 'S1', status: 'accepted', dataDir: env.dataDir, now: now + 10 }).ok, false, '无快照和审查不得宣布通过');
  const invS1 = invalidateBlueprintTarget({ workspaceRoot: env.workspaceRoot, conversationId: 'root-chain', sliceId: 'S1', reason: 'S1 返工', dataDir: env.dataDir, now: now + 20 });
  assert.equal(invS1.ok, true);
  assert.deepEqual(invS1.impact.affectedSliceIds.slice().sort(), ['S3', 'S4']);
  assert.ok(invS1.impact.affectedPhaseIds.includes('P2'));

  // 3) CLI confirm --identity 写入 memberIdentity，CLI migrate --app-data-dir 校验在途宿主成员拦截迁移
  const origWrite = process.stdout.write;
  const runCli = async (argv) => {
    let out = '';
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    try {
      const code = await runBlueprintCli(argv);
      return { code, json: JSON.parse(out) };
    } finally {
      process.stdout.write = origWrite;
    }
  };
  const bpCur = readBlueprint(initChain.blueprintPath);
  bpCur.runtime.attempts.push({
    attemptId: 'att-cli-1', sliceId: 'S1', phaseId: 'P1', mode: 'implement',
    memberName: 'w1', plannedOwner: 'w1', status: 'reserved', startedAt: now + 30
  });
  writeFileSync(initChain.blueprintPath, JSON.stringify(bpCur, null, 2), 'utf8');
  const rConfirm = await runCli([
    'confirm', '--workspace', env.workspaceRoot, '--conversation', 'root-chain',
    '--attempt', 'att-cli-1', '--status', 'confirmed', '--identity', 'conv-w1-hash',
    '--data-dir', env.dataDir
  ]);
  assert.equal(rConfirm.code, 0);
  const { createHash } = await import('node:crypto');
  const expectedHash = createHash('sha256').update(JSON.stringify('conv-w1-hash')).digest('hex');
  assert.equal(readBlueprint(initChain.blueprintPath).runtime.attempts.find(a => a.attemptId === 'att-cli-1')?.memberIdentity, expectedHash);

  // 写入 v1 蓝图并在 appDataDir 挂一个仍在 RUNNING 的子成员 -> migrate --app-data-dir 必拒
  env.addConv('root-mig-cli');
  env.addConv('child-running', { agentName: 'w1', parentId: 'root-mig-cli', killed: 0, status: 'CASCADE_RUN_STATUS_RUNNING' });
  const v1Clean = {
    version: 1, id: 'v1-cli', kind: 'engineering', projectTitle: 'v1', goal: 'migrate',
    workspaceRoot: env.workspaceRoot, workspaceMode: 'inherit', status: 'executing', activeConversationId: 'root-mig-cli',
    envCheck: { checked: true, available: ['node'], gaps: [] },
    phases: [{
      id: 'P1', title: 'P1', status: 'in_progress',
      stages: {
        freeze: { status: 'completed', sharedFiles: [], contracts: [] },
        build: { status: 'pending', waves: [{ id: 'W1', slices: [{ id: 'S1', title: 'S1', owner: 'w1', tier: 'L2', writeScopes: ['src/1.js'], status: 'pending', verifyCmd: 'npm test' }] }] },
        review: { status: 'pending', strategy: 'single', invariants: ['ok'] },
        verify: { status: 'pending', mode: 'live', entryPoints: ['src/1.js'], scenarios: ['ok'] },
        land: { status: 'pending', regressionCmd: 'npm test', commitStrategy: 'ok' }
      }
    }]
  };
  writeFileSync(initChain.blueprintPath, JSON.stringify(v1Clean, null, 2), 'utf8');
  const rMigDeny = await runCli([
    'migrate', '--workspace', env.workspaceRoot, '--conversation', 'root-mig-cli',
    '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir
  ]);
  assert.equal(rMigDeny.code, 1);
  assert.equal(rMigDeny.json.code, 'UNSAFE_MIGRATION_POINT');
});

test('blueprint-cli v2 新增子命令端到端冒烟（init/status/resource/invalidate/migrate）', async (t) => {
  const env = createV2Env();
  t.after(env.cleanup);
  const inputPath = join(env.root, 'v2.json');
  writeFileSync(inputPath, JSON.stringify(makeKABSCDEBlueprint({ orchestration: undefined }), null, 2), 'utf8');

  const origWrite = process.stdout.write;
  const runCli = async (argv) => {
    let out = '';
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    try {
      const code = await runBlueprintCli(argv);
      return { code, json: JSON.parse(out) };
    } finally {
      process.stdout.write = origWrite;
    }
  };

  const rInit = await runCli(['init', '--workspace', env.workspaceRoot, '--conversation', 'cli-v2', '--file', inputPath, '--data-dir', env.dataDir]);
  assert.equal(rInit.code, 0);
  assert.equal(rInit.json.blueprint.version, 3);

  const rStatus = await runCli(['status', '--workspace', env.workspaceRoot, '--conversation', 'cli-v2', '--data-dir', env.dataDir]);
  assert.equal(rStatus.code, 0);
  assert.deepEqual(rStatus.json.schedule.ready.map(s => s.id).sort(), ['K', 'S']);

  const rResAcq = await runCli(['resource', '--workspace', env.workspaceRoot, '--conversation', 'cli-v2', '--action', 'acquire', '--resource', 'test-db:main', '--holder', 'H1', '--data-dir', env.dataDir]);
  assert.equal(rResAcq.code, 0);
  const rResRel = await runCli(['resource', '--workspace', env.workspaceRoot, '--conversation', 'cli-v2', '--action', 'release', '--resource', 'test-db:main', '--holder', 'H1', '--data-dir', env.dataDir]);
  assert.equal(rResRel.code, 0);
});

test('A/B/C/D 实验脱敏基准样本与配对计划确定性核验', (t) => {
  const digests = getBenchmarkDigests();
  assert.equal(Object.keys(digests).length, 3);
  assert.equal(EXPERIMENT_GROUPS.length, 4);

  const plan = buildExperimentRunPlan({ pairsPerSuite: 3 });
  assert.equal(plan.probeRunsCount, 12);
  assert.equal(plan.fullMatrixRunsCount, 36);
  assert.equal(new Set(plan.runs.map(p => p.runId)).size, 36);

  const tmp = mkdtempSync(join(tmpdir(), 'tg-bench-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const suite of Object.values(BENCHMARK_SUITES)) {
    const dir = join(tmp, suite.id);
    for (const [rel, content] of Object.entries(suite.files)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    assert.ok(Object.keys(suite.files).length >= 2);
    assert.ok(typeof suite.hiddenCheck === 'string' && suite.hiddenCheck.length > 20);
    // 初始样本在隐藏验收脚本上必须全部失败（确认每类基准题都有真实待修复缺陷，不是假阳性空壳）
    const hiddenPath = join(dir, '_hidden_check.mjs');
    writeFileSync(hiddenPath, suite.hiddenCheck, 'utf8');
    let failedAsExpected = false;
    try {
      execFileSync(process.execPath, [hiddenPath], { cwd: dir, stdio: 'ignore', timeout: 10000 });
    } catch {
      failedAsExpected = true;
    }
    assert.equal(failedAsExpected, true, `基准样本 ${suite.id} 初始态隐藏验收必须先失败`);
  }
});
