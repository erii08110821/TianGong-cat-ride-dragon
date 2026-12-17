import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readSessionFleet, readSessionFleetAsync } from '../src/core/fleet-view.mjs';
import { computeBlueprintHash, getBlueprintSchedule, getWorkspaceBlueprintPath, sanitizeBlueprint, writeBlueprint } from '../src/core/blueprint.mjs';
import { readEngineeringMetrics } from '../src/core/engineering-metrics.mjs';
import { setRuntimePricingRates } from '../src/core/models.mjs';
import { parseModelsDevCatalog } from '../src/core/pricing-store.mjs';
import { markStateKey } from '../src/core/state.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createSummaryDb(appRoot, rows) {
  mkdirSync(appRoot, { recursive: true });
  const dbPath = join(appRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_user_input_time TEXT,
      last_user_input_step_index INTEGER,
      group_id TEXT
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, agent_name,
      parent_conversation_id, nesting_depth, not_fully_idle, killed,
      last_user_input_time, last_user_input_step_index, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.conversation_id,
      r.title ?? '',
      r.preview ?? '',
      r.step_count ?? 0,
      r.last_modified_time ?? '2026-12-01 12:00:00',
      r.workspace_uris ?? 'file:///D:/Demo',
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.source ?? '',
      r.project_id ?? 'proj-1',
      r.agent_name ?? '',
      r.parent_conversation_id ?? '',
      r.nesting_depth ?? 0,
      r.not_fully_idle ? 1 : 0,
      r.killed ? 1 : 0,
      r.last_user_input_time ?? '',
      r.last_user_input_step_index ?? null,
      r.group_id ?? ''
    );
  }
  db.close();
}

function createMemberDb(appRoot, convId, { generations = [], steps = [] } = {}) {
  const convDir = join(appRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(join(convDir, `${convId}.db`));
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      has_subtrajectory INTEGER,
      metadata BLOB
    );
  `);
  const genStmt = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
  for (const g of generations) {
    genStmt.run(g.idx, buildGenMetadataBlob(g));
  }
  const stepStmt = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
  for (const s of steps) {
    stepStmt.run(
      s.idx,
      s.stepType ?? 15,
      s.status ?? 3,
      s.hasSubtrajectory ? 1 : 0,
      buildStepMetadataBlob(s.timings)
    );
  }
  db.close();
}

function writeTranscript(appRoot, convId, lines) {
  const logDir = join(appRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  const text = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
  writeFileSync(join(logDir, 'transcript.jsonl'), text, 'utf8');
}

test('fleet-view: 工程摘要复用全图调度与效率，已结束、历史缺证和纯调研分开显示', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tg-fleet-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(join(workspaceRoot, '.tiangong'), { recursive: true });
  const opts = { dataDir, appDataDir, forceRefresh: true, now: Date.UTC(2026, 11, 1) };
  const id = 'fleet-report-root';
  createSummaryDb(appDataDir, [{ conversation_id: id, workspace_uris: pathToFileURL(workspaceRoot).href }]);
  const target = getWorkspaceBlueprintPath(workspaceRoot);
  const base = { id: 'fleet-engineering', version: 3, acceptanceVersion: 1, orchestration: 'swarm',
    workspaceRoot, activeConversationId: id, kind: 'engineering', status: 'executing', goal: '查看 D:\\private-dir\\secret.json',
    phases: [{ id: 'P1', status: 'in_progress', stages: { freeze: { status: 'completed' } }, slices: [
      { id: 'A', owner: 'worker-a', writeScopes: ['src/a'], verifyCmd: 'private-check' },
      { id: 'B', owner: 'worker-b', writeScopes: ['src/b'], dependsOn: ['A'] },
      { id: 'C', owner: 'worker-c', status: 'blocked', blockedReason: '外部等待 /home/private-dir/input' }
    ] }] };
  const plan = sanitizeBlueprint(base);
  plan.approvalHash = computeBlueprintHash(plan);
  const bp = writeBlueprint(target, plan);
  const active = readSessionFleet(id, { ...opts, skipSyncGitScope: true }).blueprint;
  const report = getBlueprintSchedule(bp).report;
  assert.deepEqual(active.scheduleSummary.lines, [...report.lines, ...readEngineeringMetrics(bp, opts).lines]);
  for (const text of ['建议同批', 'worker-a', '解锁']) assert.ok(active.scheduleSummary.lines.some(line => line.includes(text)));
  assert.doesNotMatch(JSON.stringify(active), /private-dir|private-check|workspaceRoot|phaseStates|writeScopes|receiptRef/);

  const digest = 'a'.repeat(64);
  const completed = { status: 'completed' };
  const done = { ...base, ...completed, phases: [{ id: 'P1', ...completed, checkpoint: { digest, at: opts.now },
    stages: { freeze: completed, build: completed, review: { ...completed, rounds: 1, cleanZero: true }, verify: completed, land: completed },
    slices: [{ id: 'A', owner: 'worker-a', status: 'accepted', verifyCmd: 'private-check' }] }],
    runtime: { sliceEvidence: { A: { authors: [digest], reviewers: ['b'.repeat(64)], reviewStatus: 'passed',
      verifyCmd: 'private-check', verifyPassed: true, independenceLevel: 'new_member_independent_review', outputDigest: digest, receiptRef: digest } },
      phaseEvidence: { P1: { digest, receiptRef: digest, regressionPassed: true, landed: true } } } };
  writeBlueprint(target, done);
  const finished = (await readSessionFleetAsync(id, opts)).blueprint;
  assert.equal(finished.phases[0].completedSliceCount, 1);
  assert.equal(finished.phases[0].stages.land, 'completed');
  assert.match(finished.scheduleSummary.lines.join(' '), /落地 1\/1.*无进展棒数/);
  assert.doesNotMatch(JSON.stringify(finished), /private-dir|private-check|receiptRef|phaseEvidence|sliceEvidence/);
  for (const version of [1, 2, 3]) {
    writeBlueprint(target, { ...done, version, runtime: version === 3 ? {} : done.runtime });
    const old = readSessionFleet(id, opts).blueprint;
    assert.equal(old.phases[0].completedSliceCount, 0);
    assert.equal(old.phases[0].status, 'unverified');
    assert.equal(old.phases[0].reviewCleanZero, false);
    for (const k of ['build', 'review', 'verify', 'land']) assert.equal(old.phases[0].stages[k], 'unverified');
    assert.match(old.scheduleSummary.lines.join(' '), /已验收 0\/1.*落地 0\/1/);
  }
  writeBlueprint(target, { ...done, version: 1, kind: 'research' });
  const research = readSessionFleet(id, opts).blueprint;
  assert.equal(research.kind, 'research');
  assert.equal(research.scheduleSummary, undefined);
  assert.equal(research.phases[0].stages.land, 'completed');
});

test('fleet-view: 三层家族树从任意节点锚定、plan.json 与跨 Agent 通信及泳道聚合', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-app-'));
  const now = Date.UTC(2026, 11, 1, 14, 30, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'root-conv',
        title: '上下文洞察主控会话',
        step_count: 4,
        last_modified_time: '2026-12-01T14:25:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: '',
        parent_conversation_id: '',
        nesting_depth: 0
      },
      {
        conversation_id: 'worker-conv',
        title: 'Fleet 聚合开发',
        step_count: 3,
        last_modified_time: '2026-12-01T14:28:00Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        agent_name: 'wave1-fleet',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1,
        not_fully_idle: 1
      },
      {
        conversation_id: 'monitor-conv',
        title: '看门狗',
        step_count: 2,
        last_modified_time: '2026-12-01T14:24:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'monitor',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1
      },
      {
        conversation_id: 'research-conv',
        title: '代码结构检索',
        step_count: 2,
        last_modified_time: '2026-12-01T14:22:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'research',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1
      },
      {
        conversation_id: 'helper-conv',
        title: 'Protobuf 辅助解析',
        step_count: 2,
        last_modified_time: '2026-12-01T14:26:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'parser-helper',
        parent_conversation_id: 'worker-conv',
        nesting_depth: 2,
        killed: 1
      },
      {
        conversation_id: 'custom-sub-conv',
        title: '数据库迁移检查',
        step_count: 1,
        last_modified_time: '2026-12-01T14:27:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'db-migrator',
        parent_conversation_id: 'worker-conv',
        nesting_depth: 2
      }
    ]);

    // 登记自定义子代理类型以校验不被误判为 Swarm worker
    markStateKey('worker-conv::customSubagents', { types: ['db-migrator'] }, { dataDir, now });

    const t0 = Date.UTC(2026, 11, 1, 14, 18, 0);
    createMemberDb(appRoot, 'root-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 40000,
          cacheReadTokens: 0,
          outputTokens: 2000,
          contextUsedTokens: 40000,
          contextMaxTokens: 1000000,
          ttftMs: 420,
          streamingMs: 800,
          stepIndex: 1
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 5000,
          cacheReadTokens: 45000,
          outputTokens: 3000,
          contextUsedTokens: 50000,
          contextMaxTokens: 1000000,
          ttftMs: 310,
          streamingMs: 650,
          stepIndex: 3
        }
      ],
      steps: [
        { idx: 0, stepType: 14, timings: { createdMs: t0, completedMs: t0 + 100 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 200, completedMs: t0 + 1420 } },
        { idx: 2, stepType: 14, timings: { createdMs: t0 + 30000, completedMs: t0 + 30100 } },
        { idx: 3, stepType: 15, timings: { createdMs: t0 + 30200, completedMs: t0 + 31200 } }
      ]
    });

    // worker-conv 包含一次同模型 2 分钟短间隔突发掉 0（100K 上下文，cacheRead=0）
    createMemberDb(appRoot, 'worker-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (XHigh)',
          inputTokens: 20000,
          cacheReadTokens: 80000,
          outputTokens: 2000,
          contextUsedTokens: 100000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Hydrogen (XHigh)',
          inputTokens: 110000,
          cacheReadTokens: 0,
          outputTokens: 3000,
          contextUsedTokens: 110000,
          contextMaxTokens: 1000000,
          stepIndex: 2
        }
      ],
      steps: [
        { idx: 0, stepType: 101, timings: { createdMs: t0 + 10000, completedMs: t0 + 10500 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 11000, completedMs: t0 + 16000 } },
        { idx: 2, stepType: 15, timings: { createdMs: t0 + 130000, completedMs: t0 + 138000 } }
      ]
    });

    createMemberDb(appRoot, 'helper-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Medium)',
          inputTokens: 10000,
          cacheReadTokens: 30000,
          outputTokens: 1000,
          contextUsedTokens: 40000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        }
      ],
      steps: [
        { idx: 0, stepType: 101, timings: { createdMs: t0 + 20000, completedMs: t0 + 20200 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 21000, completedMs: t0 + 25000 } }
      ]
    });

    // 写入优先路径 .system_generated/swarm/plan.json
    const primaryPlanDir = join(appRoot, 'brain', 'root-conv', '.system_generated', 'swarm');
    mkdirSync(primaryPlanDir, { recursive: true });
    writeFileSync(
      join(primaryPlanDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'TianGong Insights', line: 'Implement fleet and bridge.' },
        tasks: {
          'wave1-fleet': 'Build fleet aggregator & RPC bridge',
          'parser-helper': 'Parse protobuf steps metadata'
        },
        threads: [
          {
            id: 't-fleet',
            title: 'Wave 1 编队引擎',
            goal: '完成多 Agent 树聚合与任务解析',
            tasks: ['wave1-fleet', 'parser-helper']
          }
        ]
      }),
      'utf8'
    );

    // 写入多成员 transcript.jsonl（含 Antigravity 转义字符串参数与常规对象参数）
    writeTranscript(appRoot, 'root-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:18:10Z',
        tool_calls: [
          {
            name: 'swarm',
            args: {
              action: '"add"',
              name: '"wave1-fleet"',
              model: '"gemini-4-hydrogen-xhigh"',
              brief: '"Implement fleet view"'
            }
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: 'research',
              Role: '检索现有文件结构',
              Model: 'flash',
              Prompt: '查找 antigravity-db 导出接口'
            }
          }
        ]
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:21:00Z',
        tool_calls: [
          {
            name: 'post_message',
            args: { text: '@wave1-fleet 请汇总进度' }
          },
          {
            name: 'swarm',
            args: { action: 'kill', name: 'parser-helper' }
          }
        ]
      }
    ]);

    writeTranscript(appRoot, 'worker-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:19:00Z',
        tool_calls: [
          {
            name: 'swarm',
            args: { action: 'add', name: 'parser-helper', model: 'gemini-4-hydrogen-medium', brief: 'Decode step blob' }
          },
          {
            name: 'invoke_subagent',
            args: { TypeName: 'db-migrator', Role: 'Schema Check', Prompt: 'Check columns' }
          },
          {
            name: 'send_message',
            args: { conversationId: 'custom-sub-conv', message: '请补充 step_type 枚举核对' }
          }
        ]
      }
    ]);

    writeTranscript(appRoot, 'helper-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:20:00Z',
        tool_calls: [
          {
            name: 'post_message',
            args: { text: '@wave1-fleet [done] protobuf 解码确认完成' }
          }
        ]
      }
    ]);

    // 从任意节点（root / worker / helper / monitor / research）锚定应返回同一棵完整家族树
    for (const anchorId of ['root-conv', 'worker-conv', 'helper-conv', 'monitor-conv', 'research-conv']) {
      const fleet = readSessionFleet(anchorId, { dataDir, appDataDir: appRoot, now });
      assert.equal(fleet.found, true, `锚点 ${anchorId} 应找到家族树`);
      assert.equal(fleet.anchorConversationId, anchorId);
      assert.equal(fleet.rootConversationId, 'root-conv');
      assert.equal(fleet.hasSwarmPlan, true);
      assert.ok(fleet.swarmPlanPath.replace(/\\/g, '/').endsWith('.system_generated/swarm/plan.json'));
      assert.equal(fleet.members.length, 6, `锚点 ${anchorId} 应返回全部 6 个家族成员`);

      const selfNodes = fleet.members.filter((m) => m.isSelf);
      assert.equal(selfNodes.length, 1);
      assert.equal(selfNodes[0].conversationId, anchorId);

      const byId = new Map(fleet.members.map((m) => [m.conversationId, m]));
      assert.equal(byId.get('root-conv').kind, 'root');
      assert.equal(byId.get('root-conv').isRoot, true);
      assert.equal(byId.get('root-conv').depth, 0);
      assert.equal(byId.get('worker-conv').kind, 'swarm_worker');
      assert.equal(byId.get('worker-conv').depth, 1);
      assert.equal(byId.get('monitor-conv').kind, 'monitor');
      assert.equal(byId.get('research-conv').kind, 'subagent');
      assert.equal(byId.get('helper-conv').kind, 'swarm_worker');
      assert.equal(byId.get('helper-conv').depth, 2);
      assert.equal(byId.get('helper-conv').killed, true);
      assert.equal(byId.get('custom-sub-conv').kind, 'subagent', '已登记自定义子代理不得误判为 swarm_worker');
    }

    const fleet = readSessionFleet('helper-conv', { dataDir, appDataDir: appRoot, now });
    const byId = new Map(fleet.members.map((m) => [m.conversationId, m]));

    // 校验 DB 实时指标与意外掉缓存统计
    const rootNode = byId.get('root-conv');
    assert.equal(rootNode.model, 'gemini-4-neon-xhigh');
    assert.equal(rootNode.modelLabel, 'Gemini 4 Neon (XHigh)');
    assert.equal(rootNode.stepsCount, 4);
    assert.equal(rootNode.turnsCount, 2);
    assert.equal(rootNode.ctxTokens, 50000);
    assert.equal(rootNode.contextMaxTokens, 1000000);
    assert.equal(rootNode.contextFillPct, 5);
    assert.equal(rootNode.cacheHitRatePct, 50);
    assert.equal(rootNode.unpricedCalls, 0);
    assert.ok(rootNode.estimatedCostUsd > 0);
    assert.ok(rootNode.activeDurationMs > 0);

    const workerNode = byId.get('worker-conv');
    assert.equal(workerNode.unexpectedDrops, 1);
    assert.equal(workerNode.isRunning, true);
    assert.equal(workerNode.turnsCount, 2);
    assert.equal(workerNode.unpricedCalls, 0);

    // 校验汇总 metrics
    assert.equal(fleet.summary.totalMembers, 6);
    assert.equal(fleet.summary.runningCount, 1);
    assert.equal(fleet.summary.killedCount, 1);
    assert.equal(fleet.summary.idleCount, 4);
    assert.ok(fleet.summary.totalTokens > 0);
    assert.ok(fleet.summary.totalCostUsd > 0);
    assert.ok(typeof fleet.summary.avgCacheHitRatePct === 'number');

    // 校验 Swarm 任务板与普通子代理委派任务合并
    const taskById = new Map(fleet.tasks.map((t) => [t.id, t]));
    assert.equal(taskById.get('wave1-fleet').group, 'Wave 1 编队引擎');
    assert.equal(taskById.get('wave1-fleet').status, 'running');
    assert.equal(taskById.get('wave1-fleet').source, 'swarm_plan');
    assert.equal(taskById.get('parser-helper').status, 'done', '发送过 [done] 的退役成员任务状态应收口为 done');
    assert.equal(taskById.get('parser-helper').source, 'swarm_plan');
    assert.equal(taskById.get('subagent-research-conv').title, '检索现有文件结构');
    assert.equal(taskById.get('subagent-research-conv').source, 'delegation');
    assert.equal(taskById.get('subagent-research-conv').status, 'completed');
    assert.equal(taskById.get('subagent-research-conv').stepIndex, 1);
    assert.equal(taskById.get('subagent-custom-sub-conv').title, 'Schema Check');
    assert.equal(taskById.get('subagent-custom-sub-conv').source, 'delegation');
    assert.equal(taskById.get('subagent-custom-sub-conv').status, 'completed');

    // 校验跨 Agent 消息时间线按升序排列，且包含各协作事件类型
    assert.ok(fleet.messages.length >= 7);
    for (let i = 1; i < fleet.messages.length; i++) {
      assert.ok(fleet.messages[i].tsMs >= fleet.messages[i - 1].tsMs);
    }
    const msgKinds = new Set(fleet.messages.map((m) => m.kind));
    assert.ok(msgKinds.has('swarm_add'));
    assert.ok(msgKinds.has('swarm_post'));
    assert.ok(msgKinds.has('invoke_subagent'));
    assert.ok(msgKinds.has('send_message'));
    assert.ok(msgKinds.has('status'));

    // 校验 spawn 边与 message 汇总边
    const spawnEdges = fleet.edges.filter((e) => e.kind === 'spawn');
    assert.equal(spawnEdges.length, 5);
    const msgEdges = fleet.edges.filter((e) => e.kind === 'message');
    assert.ok(msgEdges.some((e) => e.fromId === 'root-conv' && e.toId === 'worker-conv' && e.count >= 1));
    assert.ok(msgEdges.some((e) => e.fromId === 'helper-conv' && e.toId === 'worker-conv' && e.count >= 1));
    assert.ok(msgEdges.some((e) => e.fromId === 'worker-conv' && e.toId === 'custom-sub-conv' && e.count >= 1));

    // 校验泳道时间跨度
    assert.equal(fleet.swimlanes.length, 6);
    for (const lane of fleet.swimlanes) {
      assert.ok(lane.endMs >= lane.startMs);
      assert.ok(['running', 'idle', 'killed'].includes(lane.status));
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view: 兼容备用 brain/<root>/swarm/plan.json 数组格式与工作流委派任务', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-alt-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-alt-app-'));
  const now = Date.UTC(2026, 11, 1, 15, 0, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'root-alt',
        title: '备用计划格式测试',
        step_count: 1,
        last_modified_time: '2026-12-01T15:00:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE'
      },
      {
        conversation_id: 'worker-alt',
        agent_name: 'builder',
        parent_conversation_id: 'root-alt',
        status: 'CASCADE_RUN_STATUS_IDLE'
      }
    ]);

    const fallbackPlanDir = join(appRoot, 'brain', 'root-alt', 'swarm');
    mkdirSync(fallbackPlanDir, { recursive: true });
    writeFileSync(
      join(fallbackPlanDir, 'plan.json'),
      JSON.stringify({
        tasks: [
          {
            id: 't-1',
            title: '编译模块',
            status: 'in_progress',
            owner: 'builder',
            dependencies: ['t-0'],
            detail: '执行增量打包'
          }
        ],
        threads: [
          {
            id: 'g-build',
            title: '构建组',
            tasks: ['t-1']
          }
        ]
      }),
      'utf8'
    );

    writeTranscript(appRoot, 'root-alt', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T15:00:00Z',
        tool_calls: [
          { name: 'run_workflow', args: { Description: '批量静态校验' } }
        ]
      }
    ]);

    const fleet = readSessionFleet('root-alt', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    assert.equal(fleet.hasSwarmPlan, true);
    assert.ok(fleet.swarmPlanPath.replace(/\\/g, '/').endsWith('/brain/root-alt/swarm/plan.json'));

    const t1 = fleet.tasks.find((t) => t.id === 't-1');
    assert.ok(t1);
    assert.equal(t1.status, 'in_progress');
    assert.equal(t1.source, 'swarm_plan');
    assert.equal(t1.group, '构建组');
    assert.deepEqual(t1.dependencies, ['t-0']);
    assert.equal(t1.detail, '执行增量打包');

    const wfTask = fleet.tasks.find((t) => t.group === '工作流编排');
    assert.ok(wfTask);
    assert.equal(wfTask.title, '批量静态校验');
    assert.equal(wfTask.source, 'delegation');
    assert.equal(wfTask.status, 'pending');
    assert.equal(wfTask.stepIndex, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view: 无子代理单会话降级、46 成员突破旧 40 上限、超大日志全量扫描不丢中段消息', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-single-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-single-app-'));
  const now = Date.UTC(2026, 11, 1, 16, 0, 0);

  try {
    // 1. 不存在会话与非法路径 ID
    const missing = readSessionFleet('non-existent-id', { dataDir, appDataDir: appRoot, now });
    assert.equal(missing.found, false);
    assert.equal(missing.members.length, 0);

    const traversal = readSessionFleet('../escape', { dataDir, appDataDir: appRoot, now });
    assert.equal(traversal.found, false);
    assert.equal(traversal.members.length, 0);

    // 2. 单会话无子代理降级
    createSummaryDb(appRoot, [
      {
        conversation_id: 'solo-conv',
        title: '单会话问答',
        step_count: 2,
        last_modified_time: '2026-12-01T16:00:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE'
      }
    ]);
    createMemberDb(appRoot, 'solo-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Low)',
          inputTokens: 1200,
          cacheReadTokens: 4800,
          outputTokens: 300,
          contextUsedTokens: 6000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        }
      ],
      steps: [
        { idx: 0, stepType: 14, timings: { createdMs: now - 5000, completedMs: now - 4900 } },
        { idx: 1, stepType: 15, timings: { createdMs: now - 4800, completedMs: now - 3000 } }
      ]
    });

    const solo = readSessionFleet('solo-conv', { dataDir, appDataDir: appRoot, now });
    assert.equal(solo.found, true);
    assert.equal(solo.hasSwarmPlan, false);
    assert.equal(solo.swarmPlanPath, '');
    assert.equal(solo.members.length, 1);
    assert.equal(solo.members[0].kind, 'root');
    assert.equal(solo.members[0].isSelf, true);
    assert.equal(solo.members[0].isRoot, true);
    assert.equal(solo.edges.length, 0);
    assert.equal(solo.tasks.length, 0);
    assert.equal(solo.messages.length, 0);
    assert.equal(solo.swimlanes.length, 1);
    assert.equal(solo.summary.totalMembers, 1);
    assert.equal(solo.summary.avgCacheHitRatePct, 80);

    // 3. 46 个成员突破旧 40 限制且 >600KB transcript 中段消息完整保留
    const bulkRows = [
      {
        conversation_id: 'bulk-root',
        title: '大规模编队',
        step_count: 1,
        last_modified_time: '2026-12-01T16:10:00Z'
      }
    ];
    for (let i = 1; i <= 45; i++) {
      bulkRows.push({
        conversation_id: `bulk-w-${i}`,
        agent_name: `worker-${i}`,
        parent_conversation_id: 'bulk-root',
        step_count: 1,
        last_modified_time: '2026-12-01T16:10:00Z'
      });
    }
    createSummaryDb(appRoot, bulkRows);

    const headSpawn = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T16:01:00Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'worker-1' } }]
    });
    const fillerLines = Array.from({ length: 340 }, (_, idx) => JSON.stringify({
      step_index: idx + 2,
      type: 'PLANNER_RESPONSE',
      created_at: `2026-12-01T16:02:${String(idx % 60).padStart(2, '0')}Z`,
      thinking: 'x'.repeat(2000),
      tool_calls: [{ name: 'post_message', args: { text: `@worker-1 ping-${idx}` } }]
    }));
    const tailPost = JSON.stringify({
      step_index: 999,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T16:09:00Z',
      tool_calls: [{ name: 'post_message', args: { text: '@worker-45 tail-check' } }]
    });
    writeTranscript(appRoot, 'bulk-root', [headSpawn, ...fillerLines, tailPost]);

    const bulkFleet = readSessionFleet('bulk-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(bulkFleet.found, true);
    assert.equal(bulkFleet.members.length, 46);
    assert.equal(bulkFleet.dataTruncated, false);
    assert.ok(bulkFleet.members.every((m) => m.dataTruncated === false), '46 成员均在 200 IO 上限内不应截断');
    assert.equal(bulkFleet.messages.length, 342, '流式全量扫描应完整捕获 342 条协作消息不丢中段');
    assert.ok(bulkFleet.messages.some((m) => m.kind === 'swarm_add'), '大文件应保留头部 spawn 记录');
    assert.ok(bulkFleet.messages.some((m) => m.summary.includes('ping-150')), '大文件应保留中段消息记录');
    assert.ok(bulkFleet.messages.some((m) => m.summary.includes('tail-check')), '大文件应保留尾部消息记录');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view R1 回归: m1 边过滤与循环父链 root 防反向 spawn 边、m6 兼容 arguments/input 键', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-app-'));
  const now = Date.UTC(2026, 11, 1, 17, 0, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'c-root',
        title: '根会话',
        parent_conversation_id: 'c-child',
        last_modified_time: '2026-12-01T17:00:00Z'
      },
      {
        conversation_id: 'c-child',
        agent_name: 'worker-x',
        parent_conversation_id: 'c-root',
        last_modified_time: '2026-12-01T17:00:00Z'
      },
      {
        conversation_id: 'c-sub',
        agent_name: 'custom-auditor',
        parent_conversation_id: 'c-root',
        last_modified_time: '2026-12-01T17:00:00Z'
      }
    ]);

    writeTranscript(appRoot, 'c-root', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T17:00:01Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            arguments: JSON.stringify({ TypeName: 'custom-auditor', Role: '审计' })
          },
          {
            name: 'swarm',
            input: { action: 'model', name: 'worker-x', model: 'gemini-4-neon-xhigh' }
          },
          {
            name: 'post_message',
            arguments: { text: '@worker-x 请核对接口' }
          }
        ]
      }
    ]);

    const fleet = readSessionFleet('c-child', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    const rootNode = fleet.members.find((m) => m.isRoot);
    assert.ok(rootNode);
    const spawnIntoRoot = fleet.edges.filter((e) => e.kind === 'spawn' && e.toId === rootNode.conversationId);
    assert.equal(spawnIntoRoot.length, 0, 'isRoot 节点不得存在入向 spawn 边');

    const msgEdges = fleet.edges.filter((e) => e.kind === 'message');
    assert.equal(msgEdges.length, 1);
    assert.equal(msgEdges[0].toId, 'c-child');
    assert.equal(msgEdges[0].count, 1);

    const subNode = fleet.members.find((m) => m.conversationId === 'c-sub');
    assert.equal(subNode.kind, 'subagent');

    const dotFleet = readSessionFleet('.', { dataDir, appDataDir: appRoot, now });
    assert.equal(dotFleet.found, false);
    assert.deepEqual(dotFleet.members, []);

    createSummaryDb(appRoot, [
      {
        conversation_id: 'nar-root',
        title: '带叙事员的编队',
        last_modified_time: '2026-12-01T18:00:00Z'
      },
      {
        conversation_id: 'nar-1',
        agent_name: 'narrator-1',
        parent_conversation_id: 'nar-root',
        last_modified_time: '2026-12-01T18:00:01Z'
      }
    ]);
    const narFleet = readSessionFleet('nar-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(narFleet.found, true);
    const narNode = narFleet.members.find((m) => m.conversationId === 'nar-1');
    assert.equal(narNode?.kind, 'narrator');
    assert.equal(
      narFleet.edges.find((e) => e.kind === 'spawn' && e.toId === 'nar-1')?.label,
      'narrator',
      'narrator 派生边 label 必须为 narrator'
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view Phase 1: >600KB 中段捕获、>4MB 单行跳过、首尾预览提取与 400/2000 消息裁剪', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-stream-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-stream-app-'));
  const now = Date.UTC(2026, 11, 2, 10, 0, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'stream-root',
        title: '流式扫描测试',
        step_count: 5,
        last_modified_time: '2026-12-02T10:00:00Z'
      },
      {
        conversation_id: 'stream-w1',
        agent_name: 'worker-mid',
        parent_conversation_id: 'stream-root',
        step_count: 2,
        last_modified_time: '2026-12-02T10:01:00Z'
      }
    ]);

    const hugeFillerBefore = Array.from({ length: 18 }, (_, i) => ({
      step_index: i + 1,
      type: 'GENERIC',
      created_at: `2026-12-02T10:00:${String(i + 1).padStart(2, '0')}Z`,
      content: 'P'.repeat(22_000)
    }));
    const hugeFillerAfter = Array.from({ length: 18 }, (_, i) => ({
      step_index: i + 25,
      type: 'GENERIC',
      created_at: `2026-12-02T10:02:${String(i + 1).padStart(2, '0')}Z`,
      content: 'Q'.repeat(22_000)
    }));
    const oversizedLine = JSON.stringify({
      step_index: 49,
      type: 'GENERIC',
      created_at: '2026-12-02T10:03:00Z',
      content: 'Z'.repeat(4 * 1024 * 1024 + 2048)
    });

    writeTranscript(appRoot, 'stream-root', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-02T10:00:00Z',
        content: `<SYSTEM_MESSAGE>ctx</SYSTEM_MESSAGE><USER_REQUEST>${'首条提示词'.repeat(70)}</USER_REQUEST>`
      },
      ...hugeFillerBefore,
      {
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T10:01:30Z',
        content: '正在调度中段协作',
        tool_calls: [
          { name: 'swarm', args: { action: 'add', name: 'worker-mid', brief: 'Handle mid task' } },
          { name: 'post_message', args: { text: '@worker-mid 中段精确捕获信号-ALPHA' } }
        ]
      },
      ...hugeFillerAfter,
      oversizedLine,
      {
        step_index: 50,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T10:04:00Z',
        content: '末条助手最终总结回复-'.repeat(30)
      }
    ]);

    const fleet = readSessionFleet('stream-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    const rootMember = fleet.members.find((m) => m.conversationId === 'stream-root');
    assert.ok(rootMember.initialPromptPreview.startsWith('首条提示词'));
    assert.ok(rootMember.initialPromptPreview.length <= 240);
    assert.ok(rootMember.lastReplyPreview.startsWith('末条助手最终总结回复-'));
    assert.ok(rootMember.lastReplyPreview.length <= 240);
    assert.equal(rootMember.dataTruncated, true, '跳过超 4MB 单行应标记 dataTruncated=true');
    assert.ok(fleet.messages.some((m) => m.summary.includes('中段精确捕获信号-ALPHA')), '必须捕获 >600KB 中段消息');

    // 验证默认 400 条尾部窗口与 maxMessages=2000 扩展能力
    createSummaryDb(appRoot, [
      {
        conversation_id: 'many-msg-root',
        title: '高频消息会话',
        step_count: 1,
        last_modified_time: '2026-12-02T10:10:00Z'
      },
      {
        conversation_id: 'many-msg-w1',
        agent_name: 'worker-1',
        parent_conversation_id: 'many-msg-root',
        step_count: 1,
        last_modified_time: '2026-12-02T10:10:00Z'
      }
    ]);
    const msgLines = Array.from({ length: 425 }, (_, i) => ({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now + i * 1000).toISOString(),
      tool_calls: [{ name: 'post_message', args: { text: `@worker-1 seq-${i}` } }]
    }));
    writeTranscript(appRoot, 'many-msg-root', msgLines);

    const defaultWindowFleet = readSessionFleet('many-msg-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(defaultWindowFleet.messages.length, 400, '默认首屏返回最新 400 条协作消息');
    assert.equal(defaultWindowFleet.dataTruncated, true);
    assert.equal(defaultWindowFleet.summary.dataTruncated, true);
    assert.equal(defaultWindowFleet.members.find((m) => m.conversationId === 'many-msg-root').dataTruncated, true);
    assert.ok(!defaultWindowFleet.messages.some((m) => m.summary.includes('seq-0\b') || m.summary === '@worker-1 seq-0'));
    assert.ok(defaultWindowFleet.messages.some((m) => m.summary.includes('seq-424')));

    const expandedFleet = readSessionFleet('many-msg-root', {
      dataDir,
      appDataDir: appRoot,
      now,
      maxMessages: 2000,
      forceRefresh: true
    });
    assert.equal(expandedFleet.messages.length, 425);
    assert.equal(expandedFleet.dataTruncated, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view Phase 1: 205 成员 IO 边界标记 dataTruncated、15s TTL 缓存与 forceRefresh 失效', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-cache-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-cache-app-'));
  const now = Date.UTC(2026, 11, 2, 11, 0, 0);

  try {
    // 1. 205 成员超过 200 详细读取上限时给剩余 5 名标 dataTruncated=true
    const rows = [
      {
        conversation_id: 'big-root',
        title: '205 成员测试',
        step_count: 1,
        last_modified_time: '2026-12-02T11:00:00Z'
      }
    ];
    for (let i = 1; i <= 204; i++) {
      rows.push({
        conversation_id: `big-w-${i}`,
        agent_name: `w-${i}`,
        parent_conversation_id: 'big-root',
        step_count: 1,
        last_modified_time: new Date(now - i * 1000).toISOString()
      });
    }
    createSummaryDb(appRoot, rows);

    const bigFleet = readSessionFleet('big-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(bigFleet.members.length, 205);
    const truncatedMembers = bigFleet.members.filter((m) => m.dataTruncated);
    assert.equal(truncatedMembers.length, 5, '超过 200 成员上限的 5 名成员应标记 dataTruncated=true');
    assert.equal(bigFleet.dataTruncated, true);

    // 2. 15s TTL 缓存命中、forceRefresh 绕过缓存、以及 15s 后 TTL 自动失效
    const planDir = join(appRoot, 'brain', 'cache-root', '.system_generated', 'swarm');
    mkdirSync(planDir, { recursive: true });
    createSummaryDb(appRoot, [
      {
        conversation_id: 'cache-root',
        title: '缓存校验根',
        step_count: 1,
        last_modified_time: '2026-12-02T11:00:00Z'
      }
    ]);
    writeFileSync(
      join(planDir, 'plan.json'),
      JSON.stringify({ tasks: { t1: '初始任务 1' } }),
      'utf8'
    );

    const first = readSessionFleet('cache-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(first.tasks.length, 1);

    // 磁盘更新为 2 个任务，但仍在 15s TTL 内且未传 forceRefresh -> 应命中缓存
    writeFileSync(
      join(planDir, 'plan.json'),
      JSON.stringify({ tasks: { t1: '初始任务 1', t2: '新增任务 2' } }),
      'utf8'
    );
    const cachedHit = readSessionFleet('cache-root', { dataDir, appDataDir: appRoot, now: now + 5000 });
    assert.equal(cachedHit.tasks.length, 1, '15s TTL 内不传 forceRefresh 应返回缓存快照');

    // 传入 forceRefresh: true -> 立即绕过缓存并刷新
    const forced = readSessionFleet('cache-root', {
      dataDir,
      appDataDir: appRoot,
      forceRefresh: true,
      now: now + 5000
    });
    assert.equal(forced.tasks.length, 2, 'forceRefresh=true 必须跳过缓存重新扫描');

    // 再次更新磁盘并推进超过 15s TTL -> 自动失效重扫
    writeFileSync(
      join(planDir, 'plan.json'),
      JSON.stringify({ tasks: { t1: '初始任务 1', t2: '新增任务 2', t3: '过期后任务 3' } }),
      'utf8'
    );
    const expired = readSessionFleet('cache-root', { dataDir, appDataDir: appRoot, now: now + 21_000 });
    assert.equal(expired.tasks.length, 3, '超过 15s TTL 后缓存应自动失效');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view Phase 1: 非静态委派状态映射、writeScopes 解析与未定价模型 unpricedCalls', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-tasks-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-tasks-app-'));
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'task-root',
        title: '任务与定价根会话',
        step_count: 3,
        last_modified_time: '2026-12-02T12:00:00Z'
      },
      {
        conversation_id: 'sub-run',
        agent_name: 'runner-agent',
        parent_conversation_id: 'task-root',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
        step_count: 1
      },
      {
        conversation_id: 'sub-kill',
        agent_name: 'killed-agent',
        parent_conversation_id: 'task-root',
        killed: 1,
        step_count: 1
      },
      {
        conversation_id: 'sub-done',
        agent_name: 'done-agent',
        parent_conversation_id: 'task-root',
        step_count: 2
      },
      {
        conversation_id: 'sub-pend',
        agent_name: 'pending-agent',
        parent_conversation_id: 'task-root',
        step_count: 1
      },
      {
        conversation_id: 'w-brief',
        agent_name: 'worker-brief',
        parent_conversation_id: 'task-root',
        step_count: 1
      }
    ]);

    createMemberDb(appRoot, 'sub-done', {
      steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 2000, completedMs: now - 1000 } }]
    });
    createMemberDb(appRoot, 'sub-pend', {
      steps: [{ idx: 0, stepType: 14, status: 1, timings: { createdMs: now - 1000 } }]
    });
    createMemberDb(appRoot, 'task-root', {
      generations: [
        {
          idx: 0,
          modelName: 'acme-mystery-unknown-v9',
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 500,
          contextUsedTokens: 10000,
          contextMaxTokens: 200000,
          stepIndex: 0
        }
      ],
      steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 5000, completedMs: now - 4000 } }]
    });

    const planDir = join(appRoot, 'brain', 'task-root', '.system_generated', 'swarm');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(
      join(planDir, 'plan.json'),
      JSON.stringify({
        tasks: [
          { id: 'plan-explicit', title: '显式字段', writeScopes: ['src/core/fleet-view.mjs'] },
          { id: 'plan-files', title: 'files 字段', files: ['test\\fleet-view.test.mjs'] },
          {
            id: 'plan-brief',
            title: '文本提取',
            brief: '修改 src/sidecar/cdp-bridge.mjs 与 package.json；严禁修改 src/core/session-detail.mjs'
          },
          { id: 'worker-brief', title: '继承 spawn brief' }
        ]
      }),
      'utf8'
    );

    writeTranscript(appRoot, 'task-root', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T12:00:10Z',
        tool_calls: [
          { name: 'swarm', args: { action: 'add', name: 'worker-brief', brief: '仅负责 test/insights-bridge.test.mjs' } },
          { name: 'invoke_subagent', args: { TypeName: 'runner-agent', Role: '运行中子代理' } },
          { name: 'invoke_subagent', args: { TypeName: 'killed-agent', Role: '已终止子代理' } },
          { name: 'invoke_subagent', args: { TypeName: 'done-agent', Role: '已完成子代理' } },
          { name: 'invoke_subagent', args: { TypeName: 'pending-agent', Role: '待处理子代理' } }
        ]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T12:00:20Z',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: 'unmatched-sub', Role: '未落地委派' } },
          { name: 'run_workflow', args: { Description: '未启动工作流' } }
        ]
      }
    ]);

    const fleet = readSessionFleet('task-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);

    const rootNode = fleet.members.find((m) => m.conversationId === 'task-root');
    assert.equal(rootNode.unpricedCalls, 1, '未知模型不得静默按 Neon 计费，应计入 unpricedCalls');
    assert.equal(rootNode.estimatedCostUsd, 0);

    const taskById = new Map(fleet.tasks.map((t) => [t.id, t]));
    assert.equal(taskById.get('subagent-sub-run').status, 'in_progress');
    assert.equal(taskById.get('subagent-sub-run').source, 'delegation');
    assert.equal(taskById.get('subagent-sub-run').stepIndex, 1);

    assert.equal(taskById.get('subagent-sub-kill').status, 'completed');
    assert.equal(taskById.get('subagent-sub-done').status, 'completed');
    assert.equal(taskById.get('subagent-sub-pend').status, 'pending');

    const unmatchedSub = fleet.tasks.find((t) => t.title === '未落地委派');
    assert.equal(unmatchedSub.status, 'pending');
    assert.equal(unmatchedSub.source, 'delegation');
    assert.equal(unmatchedSub.stepIndex, 2);

    const wfTask = fleet.tasks.find((t) => t.title === '未启动工作流');
    assert.equal(wfTask.status, 'pending');
    assert.equal(wfTask.source, 'delegation');
    assert.equal(wfTask.stepIndex, 2);

    assert.equal(taskById.get('plan-explicit').source, 'swarm_plan');
    assert.deepEqual(taskById.get('plan-explicit').writeScopes, ['src/core/fleet-view.mjs']);
    assert.deepEqual(taskById.get('plan-files').writeScopes, ['test/fleet-view.test.mjs']);
    assert.deepEqual(taskById.get('plan-brief').writeScopes, ['src/sidecar/cdp-bridge.mjs', 'package.json']);
    assert.deepEqual(taskById.get('worker-brief').writeScopes, ['test/insights-bridge.test.mjs']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view 线上回归: 185 成员高密度编队文本截断与响应体积预算守卫 <= 4MB', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-budget-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-budget-app-'));
  const now = Date.UTC(2026, 11, 2, 13, 0, 0);

  try {
    const rows = [
      {
        conversation_id: 'mega-root',
        title: '185 成员超大编队',
        step_count: 10,
        last_modified_time: '2026-12-02T13:00:00Z'
      }
    ];
    for (let i = 1; i <= 184; i++) {
      rows.push({
        conversation_id: `mega-w-${i}`,
        agent_name: `mega-worker-${i}`,
        parent_conversation_id: 'mega-root',
        step_count: 2,
        last_modified_time: new Date(now - i * 500).toISOString()
      });
    }
    createSummaryDb(appRoot, rows);

    const planTasks = {};
    for (let i = 1; i <= 184; i++) {
      planTasks[`mega-worker-${i}`] = {
        title: `任务 ${i}`,
        detail: `超长详情-${i}-`.repeat(120)
      };
    }
    const planDir = join(appRoot, 'brain', 'mega-root', '.system_generated', 'swarm');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'plan.json'), JSON.stringify({ tasks: planTasks }), 'utf8');

    const rootTranscript = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-02T12:55:00Z',
        content: 'U'.repeat(500)
      }
    ];
    for (let i = 1; i <= 450; i++) {
      rootTranscript.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now + i * 100).toISOString(),
        content: 'R'.repeat(500),
        tool_calls: [{ name: 'post_message', args: { text: `@mega-worker-${(i % 184) + 1} ${'M'.repeat(400)}` } }]
      });
    }
    writeTranscript(appRoot, 'mega-root', rootTranscript);

    for (let i = 1; i <= 100; i++) {
      writeTranscript(appRoot, `mega-w-${i}`, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T12:56:00Z', content: 'W'.repeat(400) },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T12:57:00Z', content: 'A'.repeat(400) }
      ]);
    }

    const fleet = readSessionFleet('mega-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    assert.equal(fleet.members.length, 185);
    assert.equal(fleet.messages.length, 400);
    assert.equal(fleet.dataTruncated, true);

    for (const m of fleet.members) {
      assert.ok((m.initialPromptPreview || '').length <= 240);
      assert.ok((m.lastReplyPreview || '').length <= 240);
    }
    for (const t of fleet.tasks) {
      assert.ok((t.detail || '').length <= 600);
    }
    for (const msg of fleet.messages) {
      assert.ok((msg.summary || '').length <= 300);
    }
    const defaultBytes = Buffer.byteLength(JSON.stringify(fleet), 'utf8');
    assert.ok(defaultBytes <= 4 * 1024 * 1024, `默认响应体积应 <= 4MB，实际 ${defaultBytes}`);

    // 紧缩预算验证渐进降级收敛（触发消息收窄、任务 detail 截断与非关键成员预览清空）
    const tightBudget = 220 * 1024;
    assert.ok(defaultBytes > tightBudget, `未裁剪基线体积(${defaultBytes})应高于紧缩预算(${tightBudget})`);
    const trimmed = readSessionFleet('mega-root', {
      dataDir,
      appDataDir: appRoot,
      now,
      forceRefresh: true,
      maxResponseBytes: tightBudget
    });
    const trimmedBytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
    assert.ok(trimmedBytes <= tightBudget, `预算裁剪后应 <= ${tightBudget} 字节，实际 ${trimmedBytes}`);
    assert.equal(trimmed.dataTruncated, true);
    assert.ok(trimmed.messages.length < fleet.messages.length);
    const nonCriticalMember = trimmed.members.find((m) => !m.isRoot && !m.isSelf && !m.isRunning && m.conversationId === 'mega-w-5');
    assert.equal(nonCriticalMember.lastReplyPreview, '');
    assert.equal(nonCriticalMember.initialPromptPreview, '');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view R1 回归: Major-2 高密边终态收敛 / Major-3 异常掉缓存口径统一 / Minor-3 中文 UTF-8 跨 64KB 边界', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-fix-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-fix-app-'));
  const now = Date.UTC(2026, 11, 2, 14, 0, 0);
  const min = 60 * 1000;

  try {
    // 1. [Major-2] 60 成员两两互发形成 1500+ 条 message 边 + spawn 边，紧缩预算下 Step 5-8 终态收敛且优先保 spawn
    const edgeRows = [
      {
        conversation_id: 'edge-root',
        title: '高密边测试根',
        step_count: 1,
        last_modified_time: '2026-12-02T14:00:00Z'
      }
    ];
    for (let i = 1; i <= 59; i++) {
      edgeRows.push({
        conversation_id: `edge-w-${i}`,
        agent_name: `ew-${i}`,
        parent_conversation_id: 'edge-root',
        step_count: 1,
        last_modified_time: new Date(now - i * 1000).toISOString()
      });
    }
    createSummaryDb(appRoot, edgeRows);

    const rootSpawns = [];
    for (let i = 1; i <= 59; i++) {
      rootSpawns.push({ name: 'swarm', args: { action: 'add', name: `ew-${i}`, brief: `task ${i}` } });
    }
    writeTranscript(appRoot, 'edge-root', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T13:55:00Z',
        tool_calls: rootSpawns
      }
    ]);
    for (let i = 1; i <= 59; i++) {
      const calls = [];
      for (let k = 1; k <= 28; k++) {
        const targetIdx = ((i + k - 1) % 59) + 1;
        calls.push({ name: 'post_message', args: { text: `@ew-${targetIdx} msg` } });
      }
      writeTranscript(appRoot, `edge-w-${i}`, [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - i * 500).toISOString(),
          tool_calls: calls
        }
      ]);
    }

    const baseEdgeFleet = readSessionFleet('edge-root', { dataDir, appDataDir: appRoot, now });
    const totalSpawnEdges = baseEdgeFleet.edges.filter((e) => e.kind === 'spawn').length;
    const totalMsgEdges = baseEdgeFleet.edges.filter((e) => e.kind === 'message').length;
    assert.ok(totalSpawnEdges >= 59);
    assert.ok(totalMsgEdges >= 1500, `应生成 >=1500 条 message 边，实际 ${totalMsgEdges}`);

    const midTightBudget = 55 * 1024;
    const midTrimmed = readSessionFleet('edge-root', {
      dataDir,
      appDataDir: appRoot,
      now,
      forceRefresh: true,
      maxResponseBytes: midTightBudget
    });
    assert.ok(Buffer.byteLength(JSON.stringify(midTrimmed), 'utf8') <= midTightBudget);
    assert.equal(midTrimmed.dataTruncated, true);
    assert.equal(midTrimmed.summary.totalMembers, 60);
    assert.equal(midTrimmed.edges.filter((e) => e.kind === 'spawn').length, totalSpawnEdges, 'spawn 边应优先于 message 边保留');
    assert.ok(midTrimmed.edges.filter((e) => e.kind === 'message').length < totalMsgEdges);

    const extremeBudget = 12 * 1024;
    const extremeTrimmed = readSessionFleet('edge-root', {
      dataDir,
      appDataDir: appRoot,
      now,
      forceRefresh: true,
      maxResponseBytes: extremeBudget
    });
    assert.ok(Buffer.byteLength(JSON.stringify(extremeTrimmed), 'utf8') <= extremeBudget);
    assert.equal(extremeTrimmed.summary.totalMembers, 60, '极限裁剪后 summary.totalMembers 仍须为全家族精确值');

    // 2. [Major-3] 统一异常掉缓存口径：规则变更 / 用户贴图不计入 unexpectedDrops，无归因短间隔计入 1
    writeFileSync(
      join(dataDir, 'prefix-fingerprints.json'),
      JSON.stringify({
        version: 1,
        changes: [
          {
            kind: 'rule',
            changeType: 'modified',
            path: join(appRoot, '..', 'config', 'AGENTS.md'),
            displayPath: '~/.gemini/config/AGENTS.md',
            detectedAtMs: now - 2 * min
          }
        ]
      }),
      'utf8'
    );
    createSummaryDb(appRoot, [
      { conversation_id: 'drop-root', title: '掉缓存口径验证', step_count: 2, last_modified_time: new Date(now).toISOString() },
      { conversation_id: 'drop-w-rule', agent_name: 'w-rule', parent_conversation_id: 'drop-root', step_count: 2 },
      { conversation_id: 'drop-w-img', agent_name: 'w-img', parent_conversation_id: 'drop-root', step_count: 3 },
      { conversation_id: 'drop-w-evict', agent_name: 'w-evict', parent_conversation_id: 'drop-root', step_count: 2 }
    ]);

    createMemberDb(appRoot, 'drop-w-rule', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 0 },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 82_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1 }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 3 * min, completedMs: now - 3 * min + 500 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 2 * min, completedMs: now - 2 * min + 500 } }
      ]
    });
    createMemberDb(appRoot, 'drop-w-img', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 70_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 0 },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 74_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 2 }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 10 * min, completedMs: now - 10 * min + 500 } },
        { idx: 1, stepType: 14, status: 3, timings: { createdMs: now - 9 * min, completedMs: now - 9 * min + 100 } },
        { idx: 2, stepType: 15, status: 3, timings: { createdMs: now - 8 * min, completedMs: now - 8 * min + 500 } }
      ]
    });
    writeTranscript(appRoot, 'drop-w-img', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: new Date(now - 10 * min).toISOString(), content: 'g0' },
      { step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 9 * min).toISOString(), content: 'see pic', media: [{ uri: 'file:///pic.png', mime_type: 'image/png' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(now - 8 * min).toISOString(), content: 'g1' }
    ]);
    createMemberDb(appRoot, 'drop-w-evict', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 0 },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 83_000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1 }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 25 * min, completedMs: now - 25 * min + 500 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 23 * min, completedMs: now - 23 * min + 500 } }
      ]
    });

    const dropFleet = readSessionFleet('drop-root', { dataDir, appDataDir: appRoot, now, forceRefresh: true });
    assert.equal(dropFleet.members.find((m) => m.conversationId === 'drop-w-rule').unexpectedDrops, 0);
    assert.equal(dropFleet.members.find((m) => m.conversationId === 'drop-w-img').unexpectedDrops, 0);
    assert.equal(dropFleet.members.find((m) => m.conversationId === 'drop-w-evict').unexpectedDrops, 1);

    // 3. [Minor-3] 中文 UTF-8 3 字节字符精确跨越 64KB (65536 字节) chunk 边界无乱码
    createSummaryDb(appRoot, [
      { conversation_id: 'utf8-root', title: 'UTF8跨块测试', step_count: 2 },
      { conversation_id: 'utf8-w1', agent_name: 'worker-utf8', parent_conversation_id: 'utf8-root', step_count: 1 }
    ]);
    const line0Base = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '' });
    const line1Prefix = '{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-02T14:00:00Z","tool_calls":[{"name":"post_message","args":{"text":"@worker-utf8 ';
    const padLen = 65535 - Buffer.byteLength(`${line0Base}\n${line1Prefix}`, 'utf8');
    assert.ok(padLen > 0);
    const line0 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'A'.repeat(padLen) });
    const expectedChinese = '跨块中文边界校验-ALPHA';
    assert.equal(Buffer.byteLength(`${line0}\n${line1Prefix}`, 'utf8'), 65535);
    const logDir = join(appRoot, 'brain', 'utf8-root', '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      `${line0}\n${line1Prefix}${expectedChinese}"}}]}\n`,
      'utf8'
    );

    const utf8Fleet = readSessionFleet('utf8-root', { dataDir, appDataDir: appRoot, now, forceRefresh: true });
    assert.equal(utf8Fleet.messages.length, 1);
    assert.ok(utf8Fleet.messages[0].summary.includes(expectedChinese));
    assert.equal(utf8Fleet.messages[0].summary.includes('\uFFFD'), false);

    // 4. [终审 Major-5] setRuntimePricingRates 更新后，15s TTL 缓存立即失效，无需 forceRefresh
    setRuntimePricingRates(null);
    createSummaryDb(appRoot, [
      { conversation_id: 'price-cache-root', title: '定价缓存失效验证', step_count: 1, last_modified_time: new Date(now).toISOString() }
    ]);
    createMemberDb(appRoot, 'price-cache-root', {
      generations: [
        { idx: 0, modelName: 'r1-fleet-dynamic-model', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, stepIndex: 0 }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 1000, completedMs: now - 500 } }
      ]
    });

    const cachedUnpriced = readSessionFleet('price-cache-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(cachedUnpriced.members[0].unpricedCalls, 1);
    assert.equal(cachedUnpriced.members[0].estimatedCostUsd, 0);
    assert.equal(cachedUnpriced.summary.totalCostUsd, 0);

    setRuntimePricingRates(parseModelsDevCatalog({
      openai: {
        models: {
          'r1-fleet-dynamic-model': { cost: { input: 2.5, cache_read: 0.25, output: 10.0 } }
        }
      }
    }, '2026-12-02'));

    const refreshedWithoutForce = readSessionFleet('price-cache-root', { dataDir, appDataDir: appRoot, now: now + 1000 });
    assert.equal(refreshedWithoutForce.members[0].unpricedCalls, 0);
    assert.equal(refreshedWithoutForce.members[0].estimatedCostUsd, 2.5);
    assert.equal(refreshedWithoutForce.summary.totalCostUsd, 2.5);
  } finally {
    setRuntimePricingRates(null);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});
