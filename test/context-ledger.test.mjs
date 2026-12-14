import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  getContextLedgerPath,
  queryInsightsOverview,
  resolveWeeklyQuotaCycleWindow,
  scanContextLedgerOnce,
  startContextLedgerMonitor
} from '../src/core/context-ledger.mjs';
import { mergeAndSaveQuotaSamples } from '../src/core/quota-sampler.mjs';
import {
  CONTEXT_CATEGORY_META,
  INSIGHTS_SCHEMA_VERSION,
  formatLocalDateKey
} from '../src/core/insights-contract.mjs';
import { setRuntimePricingRates } from '../src/core/models.mjs';
import { scanPrefixFingerprintsOnce } from '../src/core/prefix-fingerprint.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

const DAY_MS = 24 * 3600 * 1000;

function createLedgerEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-ctx-ledger-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  return {
    root,
    dataDir,
    appDataDir,
    writeSummaries(items) {
      const dbPath = join(appDataDir, 'conversation_summaries.db');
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
      const ins = db.prepare(`
        INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of items) {
        ins.run(
          s.conversationId,
          s.title ?? '',
          s.preview ?? '',
          s.stepCount ?? 0,
          s.lastModifiedTime ?? '',
          JSON.stringify(s.workspaceUris ?? []),
          s.status ?? 'CASCADE_RUN_STATUS_IDLE',
          s.source ?? 'hub',
          s.projectId ?? '',
          s.agentName ?? '',
          s.parentConversationId ?? '',
          s.nestingDepth ?? 0,
          s.notFullyIdle ? 1 : 0,
          s.killed ? 1 : 0,
          s.lastUserInputTime ?? '',
          s.lastUserInputStepIndex ?? null,
          s.groupId ?? ''
        );
      }
      db.close();
    },
    writeConvDb(convId, { gens = [], steps = [], mtimeMs = null } = {}) {
      const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
      const db = new DatabaseSync(dbPath);
      try {
        // 仅批量写入临时会话样本，保留全部数据和后续真实扫描。同步设置只作用于造数连接。
        db.exec('PRAGMA synchronous = OFF; BEGIN;');
        db.exec(`
          CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE IF NOT EXISTS steps (
            idx INTEGER PRIMARY KEY,
            step_type TEXT,
            status TEXT,
            has_subtrajectory INTEGER,
            metadata BLOB,
            error_details BLOB,
            step_payload BLOB,
            step_format TEXT
          );
        `);
        for (const g of gens) {
          db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)').run(
            g.idx,
            buildGenMetadataBlob({
              modelName: g.modelName,
              inputTokens: g.inputTokens ?? 0,
              cacheReadTokens: g.cacheReadTokens ?? 0,
              outputTokens: g.outputTokens ?? 0,
              thinkingTokens: g.thinkingTokens,
              answerTokens: g.answerTokens,
              contextUsedTokens: g.contextUsedTokens,
              contextMaxTokens: g.contextMaxTokens,
              contextCategories: g.contextCategories,
              ttftMs: g.ttftMs,
              streamingMs: g.streamingMs,
              stepIndex: g.stepIndex,
              stepIndices: g.stepIndices
            })
          );
          if (g.stepIndex !== undefined && g.ts !== undefined && steps.length === 0) {
            db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
              g.stepIndex,
              'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              'CORTEX_STEP_STATUS_DONE',
              0,
              buildStepMetadataBlob(g.ts),
              null,
              null,
              'proto'
            );
          }
        }
        for (const st of steps) {
          db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            st.idx,
            st.stepType ?? '15',
            st.status ?? 'DONE',
            st.hasSubtrajectory ? 1 : 0,
            buildStepMetadataBlob(st.timings ?? st.ts),
            null,
            null,
            'proto'
          );
        }
        db.exec('COMMIT');
      } finally {
        db.close();
      }
      if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) {
        const sec = mtimeMs / 1000;
        utimesSync(dbPath, sec, sec);
      }
      return dbPath;
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'transcript.jsonl');
      const content = entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      writeFileSync(filePath, content, 'utf8');
      return filePath;
    },
    appendTranscript(convId, entries) {
      const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      const content = entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      appendFileSync(filePath, content, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('context-ledger: 增量水位扫描幂等性、新 generation 增量更新与掉缓存归因', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 1, 14, 0, 0, 0).getTime();
  const min = 60 * 1000;

  try {
    env.writeSummaries([
      {
        conversationId: 'conv-main',
        title: '核心洞察模块开发',
        stepCount: 8,
        lastModifiedTime: new Date(now - min).toISOString(),
        workspaceUris: ['file:///d%3A/demo/project-alpha'],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: true
      },
      {
        conversationId: 'conv-child',
        title: '子任务',
        stepCount: 2,
        lastModifiedTime: new Date(now - 2 * min).toISOString(),
        workspaceUris: ['file:///d%3A/demo/project-alpha'],
        status: 'CASCADE_RUN_STATUS_IDLE',
        agentName: 'worker-1',
        parentConversationId: 'conv-main'
      }
    ]);

    env.writeConvDb('conv-main', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 60000,
          cacheReadTokens: 0,
          outputTokens: 1000,
          thinkingTokens: 600,
          answerTokens: 400,
          contextUsedTokens: 60000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 5000,
          cacheReadTokens: 60000,
          outputTokens: 800,
          thinkingTokens: 500,
          answerTokens: 300,
          contextUsedTokens: 65000,
          contextMaxTokens: 1000000,
          stepIndex: 3
        }
      ],
      steps: [
        { idx: 0, timings: { createdMs: now - 10 * min, completedMs: now - 10 * min + 200 } },
        { idx: 1, timings: { createdMs: now - 9 * min, completedMs: now - 9 * min + 1800 } },
        // 仅有 createdMs 时 durationMs 为 null，必须安全跳过不污染总时长
        { idx: 2, timings: { createdMs: now - 8 * min } },
        { idx: 3, timings: { createdMs: now - 7 * min, completedMs: now - 7 * min + 2200 } }
      ]
    });

    const scan1 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scan1.ok, true);
    assert.equal(scan1.newRecords, 2);
    assert.equal(scan1.changed, true);

    const overview1 = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(overview1.schemaVersion, INSIGHTS_SCHEMA_VERSION);
    assert.equal(overview1.kpi.sessionsCount, 1);
    assert.equal(overview1.kpi.uncachedInputTokens, 65000);
    assert.equal(overview1.kpi.cacheReadTokens, 60000);
    assert.equal(overview1.kpi.totalInputTokens, 125000);
    assert.equal(overview1.kpi.outputTokens, 1800);
    assert.equal(overview1.kpi.thinkingTokens, 1100);
    assert.equal(overview1.kpi.answerTokens, 700);
    assert.equal(overview1.kpi.totalTokens, 126800);
    assert.equal(overview1.kpi.cacheHitRatePct, 48.0);
    assert.equal(overview1.kpi.activeDurationMs, 4200);
    assert.equal(overview1.kpi.unexpectedDrops, 0);

    assert.equal(overview1.sessions.length, 1);
    assert.equal(overview1.sessions[0].title, '核心洞察模块开发');
    assert.equal(overview1.sessions[0].workspaceName, 'project-alpha');
    assert.equal(overview1.sessions[0].workspacePath, 'D:/demo/project-alpha');
    assert.equal(overview1.sessions[0].isRunning, true);
    assert.equal(overview1.sessions[0].childCount, 1);
    assert.equal(overview1.sessions[0].stepsCount, 8);
    assert.equal(overview1.sessions[0].latestCtxTokens, 65000);
    assert.equal(overview1.sessions[0].contextMaxTokens, 1000000);
    assert.equal(overview1.sessions[0].contextFillPct, 6.5);

    // 二次扫描完全幂等，不重复累加
    const scan2 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(scan2.ok, true);
    assert.equal(scan2.newRecords, 0);
    assert.equal(scan2.changed, false);

    // 追加第 3 条 generation（同模型短间隔突发掉 0，ctx=90000），验证仅增量统计新记录与异常掉缓存归因
    env.writeConvDb('conv-main', {
      gens: [
        {
          idx: 2,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 90000,
          cacheReadTokens: 0,
          outputTokens: 400,
          thinkingTokens: 250,
          answerTokens: 150,
          contextUsedTokens: 90000,
          contextMaxTokens: 1000000,
          stepIndex: 5
        }
      ],
      steps: [
        { idx: 5, timings: { createdMs: now - 5 * min, completedMs: now - 5 * min + 1500 } }
      ]
    });

    const scan3 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 2000 });
    assert.equal(scan3.ok, true);
    assert.equal(scan3.newRecords, 1);
    assert.equal(scan3.changed, true);

    const overview2 = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 2000 });
    assert.equal(overview2.kpi.uncachedInputTokens, 155000);
    assert.equal(overview2.kpi.cacheReadTokens, 60000);
    assert.equal(overview2.kpi.outputTokens, 2200);
    assert.equal(overview2.kpi.activeDurationMs, 5700);
    assert.equal(overview2.kpi.unexpectedDrops, 1);
    assert.ok(overview2.kpi.unexpectedWasteUsd > 0.2);
    assert.equal(overview2.sessions[0].lastDropCause, 'upstream_eviction');
  } finally {
    env.cleanup();
  }
});

test('context-ledger: transcript.jsonl 按字节偏移增量提取技能、工具、命令程序与轮次', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 1, 15, 0, 0, 0).getTime();

  try {
    env.writeConvDb('conv-tr', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (High)',
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 500,
          stepIndex: 2,
          ts: now - 60_000
        }
      ]
    });

    env.writeTranscript('conv-tr', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(now - 120_000).toISOString(),
        content: '<USER_REQUEST>\n/brainstorming \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>The user requested you read and use the "brainstorming" skill.</SKILL>\n</ADDITIONAL_METADATA>'
      },
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(now - 90_000).toISOString(),
        content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>'
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 60_000).toISOString(),
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"D:\\\\repo\\\\skills\\\\systematic-debugging\\\\SKILL.md"' }
          },
          {
            name: 'run_command',
            args: { CommandLine: 'PYTHONIOENCODING=utf-8 /usr/bin/python -m unittest' }
          },
          {
            name: 'run_command',
            args: { CommandLine: 'cd D:/demo && C:\\Program Files\\nodejs\\node.exe --check a.mjs' }
          }
        ]
      }
    ]);

    const s1 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(s1.ok, true);

    const ledgerAfter1 = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    const savedOffset1 = ledgerAfter1.conversations['conv-tr'].lastTranscriptOffset;
    assert.ok(savedOffset1 > 0);

    const res1 = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res1.kpi.turnsCount, 2);
    // brainstorming 仅计 1 次（USER_INPUT 中 /skill 与 <SKILL> 去重），compact 不计入技能，read_file 提取 systematic-debugging
    assert.deepEqual(
      res1.topSkills.map((x) => [x.name, x.count]),
      [['brainstorming', 1], ['systematic-debugging', 1]]
    );
    assert.deepEqual(
      res1.topTools.map((x) => [x.name, x.count]),
      [['run_command', 2], ['read_file', 1]]
    );
    assert.deepEqual(
      res1.topCommands.map((x) => [x.name, x.count]),
      [['node', 1], ['python', 1]]
    );

    // 仅追加 transcript.jsonl（不改 DB），验证按字节偏移增量追加与 mcp_*run_checks、PowerShell 前缀剥离
    env.appendTranscript('conv-tr', [
      {
        step_index: 3,
        type: 'USER_INPUT',
        created_at: new Date(now - 30_000).toISOString(),
        content: '/tdd 再补一行测试用例'
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 20_000).toISOString(),
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: "$env:ASPNETCORE_ENVIRONMENT='Test'; & 'C:\\Tools\\dotnet.exe' test" }
          },
          {
            name: 'mcp_agy-fast_fast_run_checks',
            args: {
              commands: JSON.stringify([
                { command: 'git status --short' },
                { command: 'npm run build' }
              ])
            }
          }
        ]
      }
    ]);

    const s2 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(s2.ok, true);
    assert.equal(s2.changed, true);

    const ledgerAfter2 = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    assert.ok(ledgerAfter2.conversations['conv-tr'].lastTranscriptOffset > savedOffset1);

    const res2 = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(res2.kpi.turnsCount, 3);
    assert.equal(res2.topSkills.find((x) => x.name === 'tdd')?.count, 1);
    assert.equal(res2.topSkills.find((x) => x.name === 'brainstorming')?.count, 1);
    assert.equal(res2.topTools.find((x) => x.name === 'run_command')?.count, 3);
    assert.equal(res2.topTools.find((x) => x.name === 'mcp_agy-fast_fast_run_checks')?.count, 1);
    assert.equal(res2.topCommands.find((x) => x.name === 'dotnet')?.count, 1);
    assert.equal(res2.topCommands.find((x) => x.name === 'git')?.count, 1);
    assert.equal(res2.topCommands.find((x) => x.name === 'npm')?.count, 1);
  } finally {
    env.cleanup();
  }
});

test('context-ledger: 400 天日桶裁剪与 300 会话头裁剪及二次扫描不重算', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 1, 12, 0, 0, 0).getTime();

  try {
    // 1. 预置 410 天前与 10 天前的日桶，验证加载与扫描后超出 400 天的旧日桶被裁掉
    const old410Key = formatLocalDateKey(now - 410 * DAY_MS);
    const keep10Key = formatLocalDateKey(now - 10 * DAY_MS);
    writeFileSync(
      getContextLedgerPath(env.dataDir),
      JSON.stringify({
        version: 1,
        updatedAt: now - DAY_MS,
        dailyBuckets: {
          [old410Key]: {
            date: old410Key,
            sessions: ['conv-ancient'],
            calls: 5,
            inputTokens: 1000,
            cacheReadTokens: 0,
            outputTokens: 100
          },
          [keep10Key]: {
            date: keep10Key,
            sessions: ['conv-keep'],
            calls: 3,
            inputTokens: 2000,
            cacheReadTokens: 0,
            outputTokens: 200
          }
        },
        conversations: {}
      }),
      'utf8'
    );

    // 2. 生成 305 条会话 DB，分布在最近几天内
    const todayKey = formatLocalDateKey(now);
    for (let i = 0; i < 305; i++) {
      const id = `conv-${String(i).padStart(3, '0')}`;
      const ts = now - (304 - i) * 60_000;
      env.writeConvDb(id, {
        gens: [
          {
            idx: 0,
            modelName: 'Gemini 4 Hydrogen (Medium)',
            inputTokens: 1000,
            cacheReadTokens: 0,
            outputTokens: 100,
            stepIndex: 1,
            ts
          }
        ],
        mtimeMs: ts
      });
    }

    const scan1 = scanContextLedgerOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      maxScanFiles: 400,
      maxStoredConversations: 300
    });
    assert.equal(scan1.ok, true);
    assert.equal(scan1.newRecords, 305);

    const ledger1 = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    assert.equal(ledger1.dailyBuckets[old410Key], undefined, '超出 400 天的旧日桶必须被裁剪');
    assert.ok(ledger1.dailyBuckets[keep10Key], '400 天内的日桶必须保留');
    assert.equal(Object.keys(ledger1.conversations).length, 300, '会话头摘要必须裁剪至指定上限 300 条');
    assert.equal(ledger1.conversations['conv-000'], undefined, '最旧会话应被裁出 conversations');
    assert.ok(ledger1.conversations['conv-304'], '最新会话必须保留');
    assert.equal(Object.keys(ledger1.watermarks).length, 5, '被裁剪的 5 条历史会话应保留轻量水位防重扫');
    assert.equal(ledger1.dailyBuckets[todayKey].calls, 305);
    assert.equal(ledger1.dailyBuckets[todayKey].sessions.length, 305);

    // 二次扫描即使面对 305 个文件也绝不能把已被裁出 300 列表的 5 条历史会话重新计入日桶
    const scan2 = scanContextLedgerOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: now + 1000,
      maxScanFiles: 400,
      maxStoredConversations: 300
    });
    assert.equal(scan2.ok, true);
    assert.equal(scan2.newRecords, 0);
    const ledger2 = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    assert.equal(ledger2.dailyBuckets[todayKey].calls, 305);

    // 3. 验证默认上限适配 v2.35.0+ 无限历史（>300 条会话不会被提前裁掉）
    const envInfinite = createLedgerEnv();
    try {
      for (let i = 0; i < 320; i++) {
        const id = `inf-${String(i).padStart(3, '0')}`;
        const ts = now - (319 - i) * 60_000;
        envInfinite.writeConvDb(id, {
          gens: [
            {
              idx: 0,
              modelName: 'Gemini 4 Hydrogen (Medium)',
              inputTokens: 500,
              cacheReadTokens: 0,
              outputTokens: 50,
              stepIndex: 1,
              ts
            }
          ],
          mtimeMs: ts
        });
      }
      const scanInf = scanContextLedgerOnce({
        dataDir: envInfinite.dataDir,
        appDataDir: envInfinite.appDataDir,
        now,
        maxScanFiles: 400
      });
      assert.equal(scanInf.ok, true);
      const ledgerInf = JSON.parse(readFileSync(getContextLedgerPath(envInfinite.dataDir), 'utf8'));
      assert.equal(Object.keys(ledgerInf.conversations).length, 320, '默认上限应高于 300 以适配无限历史');
    } finally {
      envInfinite.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('context-ledger: queryInsightsOverview 筛选/排序/分页/构成/56天热力图与坏JSON兜底', async () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 1, 16, 0, 0, 0).getTime();
  const d0 = formatLocalDateKey(now);
  const d2 = formatLocalDateKey(now - 2 * DAY_MS);
  const d15 = formatLocalDateKey(now - 15 * DAY_MS);
  const d25 = formatLocalDateKey(now - 25 * DAY_MS);

  try {
    env.writeSummaries([
      {
        conversationId: 'c-today-a',
        title: 'Alpha 热缓存任务',
        workspaceUris: ['file:///d%3A/ws/alpha'],
        lastModifiedTime: new Date(now - 1000).toISOString()
      },
      {
        conversationId: 'c-2d-b',
        title: 'Beta 昂贵模型任务',
        workspaceUris: ['file:///d%3A/ws/beta'],
        lastModifiedTime: new Date(now - 2 * DAY_MS).toISOString()
      },
      {
        conversationId: 'c-15d-c',
        title: 'Alpha 掉缓存回归',
        workspaceUris: ['file:///d%3A/ws/alpha'],
        lastModifiedTime: new Date(now - 15 * DAY_MS).toISOString()
      },
      {
        conversationId: 'c-25d-d',
        title: 'Gamma 远期任务',
        workspaceUris: ['file:///d%3A/ws/gamma'],
        lastModifiedTime: new Date(now - 25 * DAY_MS).toISOString()
      }
    ]);

    env.writeConvDb('c-today-a', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (High)',
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 500,
          thinkingTokens: 300,
          answerTokens: 200,
          contextMaxTokens: 1000000,
          contextCategories: [
            { label: 'System Prompt', tokens: 6000 },
            { label: 'Rules', tokens: 2000 },
            { label: 'Chat Messages', tokens: 2000, children: [{ label: '0: USER_INPUT', tokens: 2000 }] }
          ],
          stepIndex: 1,
          ts: now - 1000
        }
      ],
      mtimeMs: now - 1000
    });

    env.writeConvDb('c-2d-b', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Carbon (High)',
          inputTokens: 50000,
          cacheReadTokens: 150000,
          outputTokens: 5000,
          thinkingTokens: 3000,
          answerTokens: 2000,
          contextMaxTokens: 1000000,
          stepIndex: 1,
          ts: now - 2 * DAY_MS
        }
      ],
      mtimeMs: now - 2 * DAY_MS
    });

    env.writeConvDb('c-15d-c', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 60000,
          cacheReadTokens: 0,
          outputTokens: 400,
          contextMaxTokens: 1000000,
          stepIndex: 1,
          ts: now - 15 * DAY_MS - 120_000
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 70000,
          cacheReadTokens: 0,
          outputTokens: 400,
          contextMaxTokens: 1000000,
          stepIndex: 2,
          ts: now - 15 * DAY_MS
        }
      ],
      mtimeMs: now - 15 * DAY_MS
    });

    env.writeConvDb('c-25d-d', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Low)',
          inputTokens: 5000,
          cacheReadTokens: 0,
          outputTokens: 200,
          contextMaxTokens: 1000000,
          stepIndex: 1,
          ts: now - 25 * DAY_MS
        }
      ],
      mtimeMs: now - 25 * DAY_MS
    });

    // 1. 首屏账本尚未建立时自动扫描填充
    const res7d = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res7d.range, '7d');
    assert.equal(res7d.dailySeries.length, 7);
    assert.equal(res7d.totalSessions, 2);
    assert.equal(res7d.heatmapDays.length, 56);
    assert.equal(res7d.heatmapDays[55].date, d0);

    // 验证 56 天热力图四分位分级：4 个活跃日（10500 < 5200 < 130800 < 205000）应产出 1..4 级，空日为 0
    const hmByDate = new Map(res7d.heatmapDays.map((h) => [h.date, h]));
    assert.equal(hmByDate.get(d25).level, 1);
    assert.equal(hmByDate.get(d0).level, 2);
    assert.equal(hmByDate.get(d15).level, 3);
    assert.equal(hmByDate.get(d2).level, 4);
    const emptyDay = res7d.heatmapDays.find((h) => ![d0, d2, d15, d25].includes(h.date));
    assert.equal(emptyDay.level, 0);

    // 验证 composition 严格对应 CONTEXT_CATEGORY_META
    const metaByKey = new Map(CONTEXT_CATEGORY_META.map((m) => [m.key, m]));
    assert.ok(res7d.composition.length > 0);
    for (const slice of res7d.composition) {
      const meta = metaByKey.get(slice.key);
      assert.ok(meta);
      assert.equal(slice.label, meta.label);
      assert.equal(slice.tone, meta.tone);
      assert.notEqual(slice.key, 'free');
    }

    // 2. 1d vs 30d vs 单日 date 覆盖 range
    const res1d = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res1d.dailySeries.length, 1);
    assert.equal(res1d.totalSessions, 1);

    const res30d = queryInsightsOverview({ range: '30d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res30d.dailySeries.length, 30);
    assert.equal(res30d.totalSessions, 4);
    assert.equal(res30d.workspaces.length, 3);

    const resSingleDate = queryInsightsOverview(
      { range: '30d', date: d15 },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(resSingleDate.selectedDate, d15);
    assert.equal(resSingleDate.dailySeries.length, 1);
    assert.equal(resSingleDate.totalSessions, 1);
    assert.equal(resSingleDate.sessions[0].conversationId, 'c-15d-c');
    assert.equal(resSingleDate.heatmapDays.length, 56);

    // 3. 工作区筛选与保留可用工作区汇总
    const resWs = queryInsightsOverview(
      { range: '30d', workspace: 'file:///d%3A/ws/alpha' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(resWs.selectedWorkspace, 'D:/ws/alpha');
    assert.equal(resWs.totalSessions, 2);
    assert.equal(resWs.workspaces.length, 3);

    // 4. 模糊搜索（匹配模型 / 标题）
    const resQuery = queryInsightsOverview(
      { range: '30d', query: 'Carbon' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(resQuery.totalSessions, 1);
    assert.equal(resQuery.sessions[0].conversationId, 'c-2d-b');

    // 5. 五种排序 + 分页
    const byRecent = queryInsightsOverview({ range: '30d', sort: 'recent' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(byRecent.sessions[0].conversationId, 'c-today-a');

    const byTokens = queryInsightsOverview({ range: '30d', sort: 'tokens' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(byTokens.sessions[0].conversationId, 'c-2d-b');

    const byContext = queryInsightsOverview({ range: '30d', sort: 'context' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(byContext.sessions[0].conversationId, 'c-2d-b');

    const byDrops = queryInsightsOverview({ range: '30d', sort: 'drops' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(byDrops.sessions[0].conversationId, 'c-15d-c');

    const byCost = queryInsightsOverview({ range: '30d', sort: 'cost' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(byCost.sessions[0].conversationId, 'c-15d-c');

    const paged = queryInsightsOverview(
      { range: '30d', sort: 'recent', page: 2, pageSize: 2 },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(paged.totalSessions, 4);
    assert.equal(paged.page, 2);
    assert.equal(paged.pageSize, 2);
    assert.equal(paged.sessions.length, 2);
    assert.equal(paged.sessions[0].conversationId, 'c-15d-c');

    // 6. 损坏账本 JSON Fail-Open 与 startContextLedgerMonitor 启停
    writeFileSync(getContextLedgerPath(env.dataDir), '{broken-ledger-json', 'utf8');
    const brokenFallback = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(brokenFallback.schemaVersion, INSIGHTS_SCHEMA_VERSION);
    assert.equal(brokenFallback.kpi.totalTokens, 0);
    assert.equal(brokenFallback.kpi.cacheHitRatePct, null);
    assert.equal(brokenFallback.dailySeries.length, 7);
    assert.equal(brokenFallback.heatmapDays.length, 56);

    const disabledMonitor = startContextLedgerMonitor({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      getSettings: () => ({ enabled: true, modules: { insights: { enabled: false } } }),
      initialDelayMs: 60_000,
      intervalMs: 60_000
    });
    const skippedRes = await disabledMonitor.triggerNow({ force: false, now });
    disabledMonitor.stop();
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.reason, 'disabled');

    const updates = [];
    const liveMonitor = startContextLedgerMonitor({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      getSettings: () => ({ enabled: true, modules: { insights: { enabled: true } } }),
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      onUpdate: (info) => updates.push(info)
    });
    const trigRes = await liveMonitor.triggerNow({ force: true, now });
    liveMonitor.stop();
    const afterStopRes = await liveMonitor.triggerNow({ force: true, now });

    assert.equal(trigRes.ok, true);
    assert.equal(updates.length, 1);
    assert.equal(afterStopRes.skipped, true);
    assert.equal(afterStopRes.reason, 'stopped');
  } finally {
    env.cleanup();
  }
});


test('context-ledger: 超 1MB transcript 分块与半行容错、Top12 截断与多类掉缓存归因', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 1, 18, 0, 0, 0).getTime();
  const min = 60 * 1000;

  try {
    // 1. 构造 > 1MB transcript.jsonl + 15 种工具调用，验证分块偏移与半行等待
    env.writeConvDb('conv-chunk', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (High)',
          inputTokens: 12000,
          cacheReadTokens: 0,
          outputTokens: 300,
          stepIndex: 1,
          ts: now - 5 * min
        }
      ]
    });

    const bigFiller = 'x'.repeat(2400);
    const bigLines = [];
    for (let i = 0; i < 500; i++) {
      const toolIdx = i % 15;
      bigLines.push(JSON.stringify({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 4 * min).toISOString(),
        content: bigFiller,
        tool_calls: [{ name: `tool_${String(toolIdx).padStart(2, '0')}`, args: {} }]
      }));
    }
    const trPath = join(env.appDataDir, 'brain', 'conv-chunk', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(env.appDataDir, 'brain', 'conv-chunk', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(trPath, bigLines.join('\n') + '\n', 'utf8');
    // 尾部追加一条未写完的半行 JSON（无换行符），首轮扫描不得丢行也不得提前推进越过它
    const partialHead = '{"step_index":500,"type":"USER_INPUT","created_at":"';
    appendFileSync(trPath, partialHead, 'utf8');

    const scanPart1 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scanPart1.ok, true);
    const ledgerPart1 = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    const offsetPart1 = ledgerPart1.conversations['conv-chunk'].lastTranscriptOffset;
    assert.ok(offsetPart1 > 0 && offsetPart1 <= 1024 * 1024, '单次扫描不得超过 1MB 分块上限');

    // 补全半行结尾后二次扫描，直到读完全部文件
    appendFileSync(trPath, `${new Date(now - min).toISOString()}","content":"tail ok"}\n`, 'utf8');
    const scanPart2 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(scanPart2.ok, true);
    const resChunk = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(resChunk.topTools.length, 12, 'topTools 必须截断为 Top 12');
    assert.equal(resChunk.kpi.turnsCount, 1, '补全后的半行 USER_INPUT 必须被完整统计');

    // 2. 多种掉缓存归因：idle_ttl / compaction / prefix_rule_changed / image_attachment
    // 2.1 长闲置 -> idle_ttl，不计入 unexpectedDrops
    env.writeConvDb('conv-drop-idle', {
      gens: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 60000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 30 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 62000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 2, ts: now - 5 * min }
      ]
    });

    // 2.2 CHECKPOINT 压缩 -> compaction，不计入 unexpectedDrops
    env.writeConvDb('conv-drop-compact', {
      gens: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 70000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 8 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 55000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 3, ts: now - 6 * min }
      ]
    });
    env.writeTranscript('conv-drop-compact', [
      { step_index: 2, type: 'CHECKPOINT', content: 'context compacted' }
    ]);

    // 2.3 图片附件 -> image_attachment，统一口径下不计入 unexpectedDrops
    env.writeConvDb('conv-drop-image', {
      gens: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 70000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 8 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 75000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 3, ts: now - 6 * min }
      ]
    });
    env.writeTranscript('conv-drop-image', [
      { step_index: 2, type: 'USER_INPUT', content: 'see screenshot', media: [{ mimeType: 'image/png' }] }
    ]);

    // 2.4 规则文件变更指纹 -> prefix_rule_changed，统一口径下不计入 unexpectedDrops
    writeFileSync(
      join(env.dataDir, 'prefix-fingerprints.json'),
      JSON.stringify({
        version: 1,
        changes: [
          {
            kind: 'rule',
            displayPath: '~/.gemini/config/AGENTS.md',
            detectedAtMs: now - 2 * min
          }
        ]
      }),
      'utf8'
    );
    env.writeConvDb('conv-drop-rule', {
      gens: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 80000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 3 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 82000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 3, ts: now - min }
      ]
    });

    // 2.5 真实上游驱逐（短间隔、无本地归因）-> upstream_eviction 计入 unexpectedDrops
    env.writeConvDb('conv-drop-upstream', {
      gens: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 80000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 15 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 83000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 3, ts: now - 13 * min }
      ]
    });

    const scanDrops = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scanDrops.ok, true);
    const resDrops = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const byId = new Map(resDrops.sessions.map((s) => [s.conversationId, s]));

    assert.equal(byId.get('conv-drop-idle').lastDropCause, 'idle_ttl');
    assert.equal(byId.get('conv-drop-idle').unexpectedDrops, 0);

    assert.equal(byId.get('conv-drop-compact').lastDropCause, 'compaction');
    assert.equal(byId.get('conv-drop-compact').unexpectedDrops, 0);

    assert.equal(byId.get('conv-drop-image').lastDropCause, 'image_attachment');
    assert.equal(byId.get('conv-drop-image').unexpectedDrops, 0);

    assert.equal(byId.get('conv-drop-rule').lastDropCause, 'prefix_rule_changed');
    assert.equal(byId.get('conv-drop-rule').unexpectedDrops, 0);

    assert.equal(byId.get('conv-drop-upstream').lastDropCause, 'upstream_eviction');
    assert.equal(byId.get('conv-drop-upstream').unexpectedDrops, 1);
    assert.equal(resDrops.kpi.unexpectedDrops, 1);
  } finally {
    env.cleanup();
  }
});

test('context-ledger R1 回归: M1 WAL 增量水位、旧账本免全量重扫与 M4 跨工作区隔离及信号优先级', () => {
  const env = createLedgerEnv();
  const now = Date.now();
  const min = 60 * 1000;
  let liveDb = null;

  try {
    // [M1] WAL 模式 DB：主库回拨到 now - 60_000，首次扫描后去掉 lastDbFingerprint 验证幂等，再仅写 .db-wal
    const walDbPath = join(env.appDataDir, 'conversations', 'conv-wal-ledger.db');
    const initDb = new DatabaseSync(walDbPath);
    initDb.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' +
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); ' +
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, status TEXT, has_subtrajectory INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB, step_format TEXT);'
    );
    initDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 50000,
        cacheReadTokens: 0,
        outputTokens: 200,
        stepIndex: 1
      })
    );
    initDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      1, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', 'CORTEX_STEP_STATUS_DONE', 0,
      buildStepMetadataBlob(now - 90_000), null, null, 'proto'
    );
    initDb.close();

    const oldDbSec = (now - 60_000) / 1000;
    utimesSync(walDbPath, oldDbSec, oldDbSec);
    const dbMtimeBefore = Math.floor(statSync(walDbPath).mtimeMs);

    const s1 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(s1.ok, true);
    assert.equal(s1.newRecords, 1);

    // 模拟旧版无 lastDbFingerprint 字段的 context-ledger.json
    const ledgerPath = getContextLedgerPath(env.dataDir);
    const legacy = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    delete legacy.conversations['conv-wal-ledger'].lastDbFingerprint;
    writeFileSync(ledgerPath, JSON.stringify(legacy, null, 2), 'utf8');
    const sLegacy = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(sLegacy.scannedFiles, 0);
    assert.equal(sLegacy.newRecords, 0);

    // 保持连接打开写入第 2 条记录（仅更新 .db-wal）
    liveDb = new DatabaseSync(walDbPath);
    liveDb.exec('PRAGMA wal_autocheckpoint=0;');
    liveDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 3000,
        cacheReadTokens: 50000,
        outputTokens: 150,
        stepIndex: 2
      })
    );
    liveDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      2, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', 'CORTEX_STEP_STATUS_DONE', 0,
      buildStepMetadataBlob(now - 45_000), null, null, 'proto'
    );
    const walSec = (now - 30_000) / 1000;
    utimesSync(`${walDbPath}-wal`, walSec, walSec);
    assert.equal(Math.floor(statSync(walDbPath).mtimeMs), dbMtimeBefore, '主 .db mtime 不应变化');

    const sWal = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(sWal.ok, true);
    assert.equal(sWal.newRecords, 1, 'WAL 写入后应检测到新 generation');
    liveDb.close();
    liveDb = null;

    // [M4] 跨工作区掉缓存归因隔离 + 信号优先级（server_restart > compaction > settings_change）+ PLANNER_RESPONSE 不误判图片
    const wsA = join(env.root, 'ws-a');
    const wsB = join(env.root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    const ruleA = join(wsA, 'AGENTS.md');
    writeFileSync(ruleA, '# wsA v1', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [wsA, wsB], now: now - 10 * min });
    writeFileSync(ruleA, '# wsA v2 modified', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [wsA, wsB], now: now - 2 * min });

    env.writeSummaries([
      {
        conversationId: 'conv-ledger-wsa',
        workspaceUris: [`file:///${wsA.replace(/\\/g, '/')}`],
        lastModifiedTime: new Date(now - min).toISOString()
      },
      {
        conversationId: 'conv-ledger-wsb',
        workspaceUris: [`file:///${wsB.replace(/\\/g, '/')}`],
        lastModifiedTime: new Date(now - min).toISOString()
      },
      {
        conversationId: 'conv-ledger-remote',
        workspaceUris: ['vscode-remote://ssh-remote+host/srv/app'],
        lastModifiedTime: new Date(now - min).toISOString()
      },
      {
        conversationId: 'conv-ledger-prio',
        workspaceUris: [`file:///${wsB.replace(/\\/g, '/')}`],
        lastModifiedTime: new Date(now - min).toISOString()
      },
      {
        conversationId: 'conv-ledger-planner-media',
        workspaceUris: [`file:///${wsB.replace(/\\/g, '/')}`],
        lastModifiedTime: new Date(now - min).toISOString()
      }
    ]);

    for (const cid of ['conv-ledger-wsa', 'conv-ledger-wsb', 'conv-ledger-remote', 'conv-ledger-prio', 'conv-ledger-planner-media']) {
      env.writeConvDb(cid, {
        gens: [
          { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 80000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 1, ts: now - 3 * min },
          { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 85000, cacheReadTokens: 0, outputTokens: 200, stepIndex: 5, ts: now - min }
        ]
      });
    }

    // settings_change 在前、server_restart 在后：不得提前 break 导致误判 settings_change
    env.writeTranscript('conv-ledger-prio', [
      { step_index: 2, type: 'SYSTEM_MESSAGE', content: '<USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE>' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', content: 'Stopped due to server restart' }
    ]);
    // PLANNER_RESPONSE 带 media 不应触发 image_attachment
    env.writeTranscript('conv-ledger-planner-media', [
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'generated', media: [{ mimeType: 'image/png' }] }
    ]);

    const sDrops = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(sDrops.ok, true);
    const ov = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const byId = new Map(ov.sessions.map((s) => [s.conversationId, s]));

    assert.equal(byId.get('conv-ledger-wsa').lastDropCause, 'prefix_rule_changed');
    assert.equal(byId.get('conv-ledger-wsb').lastDropCause, 'upstream_eviction');
    assert.equal(byId.get('conv-ledger-remote').lastDropCause, 'upstream_eviction');
    assert.equal(byId.get('conv-ledger-prio').lastDropCause, 'server_restart');
    assert.equal(byId.get('conv-ledger-planner-media').lastDropCause, 'upstream_eviction');
  } finally {
    try { liveDb?.close(); } catch { /* noop */ }
    env.cleanup();
  }
});

test('context-ledger 终审回归: Major-1 越界 page 钳位到末页 totalPages 与空集合归 1', () => {
  const env = createLedgerEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    // 0 条会话时返回 page === 1, sessions === []
    const emptyRes = queryInsightsOverview({ range: '30d', page: 99, pageSize: 2 }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(emptyRes.totalSessions, 0);
    assert.equal(emptyRes.page, 1);
    assert.equal(emptyRes.sessions.length, 0);

    // 写入 4 条会话（每页 2 条共 2 页）
    for (let i = 0; i < 4; i++) {
      env.writeConvDb(`conv-page-${i}`, {
        gens: [
          { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 1000 + i * 100, cacheReadTokens: 0, outputTokens: 100, stepIndex: 1, ts: now - (i + 1) * min }
        ]
      });
    }
    const scanRes = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scanRes.ok, true);

    const overflowPage = queryInsightsOverview({ range: '30d', page: 99, pageSize: 2 }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(overflowPage.totalSessions, 4);
    assert.equal(overflowPage.page, 2);
    assert.equal(overflowPage.sessions.length, 2);
  } finally {
    env.cleanup();
  }
});

test('context-ledger R1 回归: Major-5 定向子会话计数不被旧数据清零与 2100 条 400 天内水位防重扫不膨胀', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 2, 10, 0, 0, 0).getTime();

  try {
    // 1) 活跃父会话有 2 个极旧的直属子会话 + 1 个仅登记在 conversation_parents 的旧子会话，并插入 5100 条更新时间的无关摘要行
    const sumDbPath = join(env.appDataDir, 'conversation_summaries.db');
    const sumDb = new DatabaseSync(sumDbPath);
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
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
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
    `);
    const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    sumDb.exec('BEGIN');
    ins.run('parent-active', '活跃父会话', '', 5, new Date(now - 60_000).toISOString(), '[]', 'CASCADE_RUN_STATUS_IDLE', 'hub', '', '', '', 0, 0, 0, '', null, '');
    ins.run('child-old-1', '旧子会话 1', '', 2, '2024-01-01T00:00:00.000Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'hub', '', 'w1', 'parent-active', 1, 0, 1, '', null, '');
    ins.run('child-old-2', '旧子会话 2', '', 2, '2024-01-02T00:00:00.000Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'hub', '', 'w2', 'parent-active', 1, 0, 1, '', null, '');
    ins.run('child-old-rel', '关联表旧子会话', '', 2, '2024-01-03T00:00:00.000Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'hub', '', 'w3', '', 1, 0, 1, '', null, '');
    sumDb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run('child-old-rel', 'parent-active');
    // 写入 5100 条比旧子会话更新的无关记录，反证原 limit=5000 全表拉取会把旧子会话挤掉导致 childCount 归零
    const fillerTs = new Date(now - 120_000).toISOString();
    for (let i = 0; i < 5100; i++) {
      ins.run(`noise-${i}`, `无关记录 ${i}`, '', 1, fillerTs, '[]', 'CASCADE_RUN_STATUS_IDLE', 'hub', '', '', '', 0, 0, 0, '', null, '');
    }
    sumDb.exec('COMMIT');
    sumDb.close();

    env.writeConvDb('parent-active', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (High)',
          inputTokens: 8000,
          cacheReadTokens: 0,
          outputTokens: 200,
          stepIndex: 1,
          ts: now - 60_000
        }
      ],
      mtimeMs: now - 60_000
    });

    const scanChildren = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scanChildren.ok, true);
    const ledgerAfterChild = JSON.parse(readFileSync(getContextLedgerPath(env.dataDir), 'utf8'));
    assert.equal(ledgerAfterChild.conversations['parent-active'].childCount, 3, '活跃父会话的旧子会话（含关联表）计数必须准确不被清零');

    // 2) 预置 2,100 条 400 天内水位 + 10 条 420 天前过期水位：过期被清理，2,100 条全部保留，二次扫描不重算不膨胀
    const envWm = createLedgerEnv();
    try {
      const preWatermarks = {};
      // 对第 0 条 400 天内水位落一个真实 DB，验证其水位不被旧 2000 截断丢弃而触发重扫
      const sampleId = 'wm-keep-0000';
      const sampleTs = now - 350 * DAY_MS;
      envWm.writeConvDb(sampleId, {
        gens: [
          {
            idx: 0,
            modelName: 'Gemini 4 Hydrogen (High)',
            inputTokens: 4000,
            cacheReadTokens: 0,
            outputTokens: 100,
            stepIndex: 1,
            ts: sampleTs
          }
        ],
        mtimeMs: sampleTs
      });
      const sampleDbPath = join(envWm.appDataDir, 'conversations', `${sampleId}.db`);
      const sampleStat = statSync(sampleDbPath);
      const sampleMtime = Math.floor(sampleStat.mtimeMs);
      const sampleSize = Math.floor(sampleStat.size);
      preWatermarks[sampleId] = {
        m: sampleMtime,
        g: 0,
        s: 1,
        t: 0,
        f: `${sampleMtime}:${sampleSize}|0:0`
      };

      for (let i = 1; i < 2100; i++) {
        const id = `wm-keep-${String(i).padStart(4, '0')}`;
        preWatermarks[id] = {
          m: now - (350 - (i % 300)) * DAY_MS,
          g: 1,
          s: 2,
          t: 0,
          f: '1:100|0:0'
        };
      }
      for (let i = 0; i < 10; i++) {
        preWatermarks[`wm-expired-${i}`] = {
          m: now - 420 * DAY_MS,
          g: 1,
          s: 2,
          t: 0,
          f: '1:100|0:0'
        };
      }

      const ledgerPath = getContextLedgerPath(envWm.dataDir);
      writeFileSync(
        ledgerPath,
        JSON.stringify({
          version: 1,
          updatedAt: now - 10_000,
          dailyBuckets: {},
          conversations: {},
          watermarks: preWatermarks
        }),
        'utf8'
      );

      const scan1 = scanContextLedgerOnce({ dataDir: envWm.dataDir, appDataDir: envWm.appDataDir, now });
      assert.equal(scan1.ok, true);
      assert.equal(scan1.scannedFiles, 0, '2,100 条 400 天内水位中的最早记录不得因旧 2000 上限被截断而重扫');
      assert.equal(scan1.newRecords, 0);

      const saved1 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(Object.keys(saved1.watermarks).length, 2100, '应清理 10 条 420 天前过期水位并完整保留全部 2,100 条 400 天内水位');
      assert.equal(saved1.watermarks['wm-expired-0'], undefined);
      assert.ok(saved1.watermarks[sampleId]);

      const scan2 = scanContextLedgerOnce({ dataDir: envWm.dataDir, appDataDir: envWm.appDataDir, now: now + 1000 });
      assert.equal(scan2.ok, true);
      assert.equal(scan2.scannedFiles, 0);
      assert.equal(scan2.newRecords, 0);
      assert.equal(scan2.changed, false, '二次扫描无过期水位亦无脏文件，不应重复写盘或膨胀');
      const saved2 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(Object.keys(saved2.watermarks).length, 2100);
    } finally {
      envWm.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('context-ledger: fast_read_slices 技能识别与 lastUserMessage 160 字符精简摘要', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 2, 12, 0, 0, 0).getTime();

  try {
    env.writeConvDb('conv-slices-msg', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (High)',
          inputTokens: 12000,
          cacheReadTokens: 0,
          outputTokens: 300,
          stepIndex: 3,
          ts: now - 30_000
        }
      ]
    });

    const longPrompt = '请协助重构模块：' + 'X'.repeat(220);
    env.writeTranscript('conv-slices-msg', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(now - 90_000).toISOString(),
        content: '<USER_REQUEST>\n早期问题\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(now - 60_000).toISOString(),
        content: `<USER_REQUEST>\n${longPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>extra metadata</ADDITIONAL_METADATA>`
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        created_at: new Date(now - 45_000).toISOString(),
        content: '<USER_REQUEST>\n   \n</USER_REQUEST>'
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 30_000).toISOString(),
        tool_calls: [
          {
            name: 'fast_read_slices',
            args: {
              lineRanges: [
                'D:\\repo\\skills\\writing-plans\\SKILL.md:1-60',
                'D:\\repo\\skills\\writing-plans\\SKILL.md:61-120'
              ]
            }
          },
          {
            name: 'mcp_agy-fast_fast_read_slices',
            args: {
              lineRanges: JSON.stringify([
                'C:\\Users\\demo\\.agents\\skills\\verification-before-completion\\SKILL.md:1-150'
              ])
            }
          }
        ]
      }
    ]);

    const scan = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scan.ok, true);

    const ov = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(
      ov.topSkills.map((s) => [s.name, s.count]),
      [
        ['verification-before-completion', 1],
        ['writing-plans', 1]
      ]
    );
    assert.equal(ov.sessions.length, 1);
    assert.equal(ov.sessions[0].lastUserMessage.length, 160);
    assert.equal(ov.sessions[0].lastUserMessage, longPrompt.slice(0, 160));
  } finally {
    env.cleanup();
  }
});

test('context-ledger: 未定价模型 strictUnpriced 不误按 Neon 计费并统计 pricingSummary 与按日期调价', () => {
  const env = createLedgerEnv();
  const min = 60 * 1000;
  // 2027-01-19 与 2027-01-20 跨调价日期
  const tsPromo = new Date(2027, 0, 19, 12, 0, 0, 0).getTime();
  const tsStd = new Date(2027, 0, 20, 12, 0, 0, 0).getTime();
  const now = tsStd + 10 * min;

  try {
    setRuntimePricingRates([
      {
        model: 'gemini-4-carbon',
        input: 2.0,
        cache: 0.1,
        output: 10.0,
        until: '2027-01-20',
        next: { input: 6.0, cache: 0.3, output: 30.0 }
      }
    ]);

    env.writeSummaries([
      {
        conversationId: 'conv-unpriced',
        title: '未知新模型会话',
        workspaceUris: ['file:///d%3A/ws/unpriced'],
        lastModifiedTime: new Date(tsStd).toISOString()
      },
      {
        conversationId: 'conv-scheduled',
        title: '跨调价日会话',
        workspaceUris: ['file:///d%3A/ws/priced'],
        lastModifiedTime: new Date(tsStd + min).toISOString()
      }
    ]);

    env.writeConvDb('conv-unpriced', {
      gens: [
        {
          idx: 0,
          modelName: 'Mystery Experimental V9',
          inputTokens: 1_000_000,
          cacheReadTokens: 0,
          outputTokens: 500_000,
          stepIndex: 1,
          ts: tsStd
        },
        {
          idx: 1,
          modelName: 'Mystery Experimental V9',
          inputTokens: 500_000,
          cacheReadTokens: 500_000,
          outputTokens: 200_000,
          stepIndex: 2,
          ts: tsStd + 10_000
        }
      ],
      mtimeMs: tsStd + 10_000
    });

    env.writeConvDb('conv-scheduled', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Carbon (High)',
          inputTokens: 1_000_000,
          cacheReadTokens: 0,
          outputTokens: 0,
          stepIndex: 1,
          ts: tsPromo
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Carbon (High)',
          inputTokens: 1_000_000,
          cacheReadTokens: 0,
          outputTokens: 0,
          stepIndex: 2,
          ts: tsStd + min
        }
      ],
      mtimeMs: tsStd + min
    });

    const scan = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(scan.ok, true);

    const ovAll = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const cardUnpriced = ovAll.sessions.find((s) => s.conversationId === 'conv-unpriced');
    const cardScheduled = ovAll.sessions.find((s) => s.conversationId === 'conv-scheduled');
    assert.ok(cardUnpriced && cardScheduled);

    // 未知模型不回退 Neon 价格（$3/$15），费用必须为 0 且准确计数 unpricedCalls
    assert.equal(cardUnpriced.estimatedCostUsd, 0);
    assert.equal(cardUnpriced.unpricedCalls, 2);

    // 已知调价模型按请求日期分别以 $2 与 $6 计费 -> 合计 $8
    assert.equal(cardScheduled.estimatedCostUsd, 8);
    assert.equal(cardScheduled.unpricedCalls, 0);

    assert.equal(ovAll.kpi.estimatedCostUsd, 8);
    assert.deepEqual(ovAll.pricingSummary, {
      unpricedModels: ['mystery-experimental-v9'],
      unpricedCalls: 2
    });

    // 过滤到 priced 工作区时，pricingSummary 应随窗口筛选集合清零
    const ovPricedOnly = queryInsightsOverview(
      { range: '7d', workspace: 'D:/ws/priced' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.deepEqual(ovPricedOnly.pricingSummary, {
      unpricedModels: [],
      unpricedCalls: 0
    });
  } finally {
    setRuntimePricingRates(null);
    env.cleanup();
  }
});

test('context-ledger: 自定义日期范围、coverage、pick 精确筛选、miniComposition、家族汇总与 backfill 进度', () => {
  const env = createLedgerEnv();
  const now = new Date(2026, 11, 10, 15, 0, 0, 0).getTime();
  const d0 = formatLocalDateKey(now);
  const d3 = formatLocalDateKey(now - 3 * DAY_MS);
  const d6 = formatLocalDateKey(now - 6 * DAY_MS);
  const d20 = formatLocalDateKey(now - 20 * DAY_MS);

  try {
    env.writeSummaries([
      {
        conversationId: 'conv-parent',
        title: '主协调会话',
        workspaceUris: ['file:///d%3A/ws/team'],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: true,
        lastModifiedTime: new Date(now - 1000).toISOString()
      },
      {
        conversationId: 'conv-child-1',
        title: '子代理 Alpha',
        workspaceUris: ['file:///d%3A/ws/team'],
        status: 'CASCADE_RUN_STATUS_IDLE',
        agentName: 'worker-alpha',
        parentConversationId: 'conv-parent',
        lastModifiedTime: new Date(now - 3 * DAY_MS).toISOString()
      },
      {
        conversationId: 'conv-explicit-archived',
        title: '显式归档会话',
        workspaceUris: ['file:///d%3A/ws/solo'],
        status: 'CASCADE_RUN_STATUS_ARCHIVED',
        lastModifiedTime: new Date(now - 6 * DAY_MS).toISOString()
      },
      {
        conversationId: 'conv-old-inactive',
        title: '超过14天未活跃归档',
        workspaceUris: ['file:///d%3A/ws/solo'],
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: new Date(now - 20 * DAY_MS).toISOString()
      },
      {
        conversationId: 'conv-solo-active',
        title: '独立活跃会话',
        workspaceUris: ['file:///d%3A/ws/solo'],
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: new Date(now - 2000).toISOString()
      }
    ]);

    env.writeConvDb('conv-parent', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 10_000,
          contextCategories: [
            { label: 'Rules', tokens: 20_000 },
            { label: 'System Prompt', tokens: 80_000 }
          ],
          stepIndex: 1,
          ts: now - 1000
        }
      ],
      mtimeMs: now - 1000
    });
    env.writeTranscript('conv-parent', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(now - 5000).toISOString(),
        content: '/brainstorming 设计方案'
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 1000).toISOString(),
        tool_calls: [
          { name: 'read_file', args: { Path: 'D:/repo/a.ts' } },
          { name: 'run_command', args: { CommandLine: 'git status' } }
        ]
      }
    ]);

    env.writeConvDb('conv-child-1', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (High)',
          inputTokens: 200_000,
          cacheReadTokens: 0,
          outputTokens: 20_000,
          stepIndex: 1,
          ts: now - 3 * DAY_MS
        }
      ],
      mtimeMs: now - 3 * DAY_MS
    });

    env.writeConvDb('conv-explicit-archived', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Medium)',
          inputTokens: 50_000,
          cacheReadTokens: 0,
          outputTokens: 5_000,
          stepIndex: 1,
          ts: now - 6 * DAY_MS
        }
      ],
      mtimeMs: now - 6 * DAY_MS
    });
    env.writeTranscript('conv-explicit-archived', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 6 * DAY_MS).toISOString(),
        tool_calls: [
          { name: 'read_file_extra', args: {} },
          { name: 'run_command', args: { CommandLine: 'git-lfs pull' } }
        ]
      }
    ]);

    env.writeConvDb('conv-old-inactive', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Carbon (High)',
          inputTokens: 40_000,
          cacheReadTokens: 0,
          outputTokens: 4_000,
          stepIndex: 1,
          ts: now - 20 * DAY_MS
        }
      ],
      mtimeMs: now - 20 * DAY_MS
    });

    env.writeConvDb('conv-solo-active', {
      gens: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (Low)',
          inputTokens: 30_000,
          cacheReadTokens: 0,
          outputTokens: 2_000,
          stepIndex: 1,
          ts: now - 2000
        }
      ],
      mtimeMs: now - 2000
    });

    // 1. 先限量扫描 2 个文件 -> backfill 应准确报告部分就绪（2/5 = 40%）
    const partialScan = scanContextLedgerOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      maxScanFiles: 2
    });
    assert.equal(partialScan.ok, true);
    const ovPartial = queryInsightsOverview({ range: '30d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(ovPartial.backfill, {
      totalFiles: 5,
      scannedFiles: 2,
      ready: false,
      percent: 40
    });

    // 2. 扫完剩余文件 -> backfill ready: true, percent: 100
    const fullScan = scanContextLedgerOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      maxScanFiles: 20
    });
    assert.equal(fullScan.ok, true);

    const ovAll30d = queryInsightsOverview({ range: '30d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(ovAll30d.backfill, {
      totalFiles: 5,
      scannedFiles: 5,
      ready: true,
      percent: 100
    });
    assert.equal(ovAll30d.coverage, 'all');
    assert.equal(ovAll30d.pick, null);
    assert.equal(ovAll30d.startDate, '');
    assert.equal(ovAll30d.endDate, '');
    assert.equal(ovAll30d.totalSessions, 5);

    // 验证卡片扩展字段：miniComposition / archived / teamCostUsd / teamTokens
    const parentCard = ovAll30d.sessions.find((s) => s.conversationId === 'conv-parent');
    const soloCard = ovAll30d.sessions.find((s) => s.conversationId === 'conv-solo-active');
    const expArchCard = ovAll30d.sessions.find((s) => s.conversationId === 'conv-explicit-archived');
    const oldArchCard = ovAll30d.sessions.find((s) => s.conversationId === 'conv-old-inactive');
    assert.ok(parentCard && soloCard && expArchCard && oldArchCard);

    assert.equal(parentCard.archived, false);
    assert.equal(soloCard.archived, false);
    assert.equal(expArchCard.archived, true);
    assert.equal(oldArchCard.archived, true);
    assert.ok(Array.isArray(parentCard.miniComposition) && parentCard.miniComposition.length > 0);
    assert.ok(parentCard.miniComposition.find((x) => x.key === 'prefixLocal')?.tokens > 0);

    // conv-parent (110K tokens, 0.1*3 + 0.01*15 = $0.45) + conv-child-1 (220K tokens, 0.2*1.5 + 0.02*7.5 = $0.45)
    assert.equal(parentCard.teamTokens, 330_000);
    assert.equal(parentCard.teamCostUsd, 0.9);
    assert.equal(soloCard.teamCostUsd, undefined);
    assert.equal(soloCard.teamTokens, undefined);

    // 3. 自定义日期范围 startDate / endDate（含倒序自动交换）覆盖 range，且单日 date 最高优先
    const ovRangeCustom = queryInsightsOverview(
      { range: '1d', startDate: d3, endDate: d6 },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovRangeCustom.startDate, d6);
    assert.equal(ovRangeCustom.endDate, d3);
    assert.equal(ovRangeCustom.dailySeries.length, 4);
    assert.deepEqual(
      ovRangeCustom.sessions.map((s) => s.conversationId).sort(),
      ['conv-child-1', 'conv-explicit-archived']
    );

    const ovSingleWins = queryInsightsOverview(
      { range: '30d', startDate: d6, endDate: d0, date: d20 },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovSingleWins.selectedDate, d20);
    assert.equal(ovSingleWins.dailySeries.length, 1);
    assert.deepEqual(ovSingleWins.sessions.map((s) => s.conversationId), ['conv-old-inactive']);

    // 4. coverage 筛选（active / archived / 非法回退 all）
    const ovActive = queryInsightsOverview(
      { range: '30d', coverage: 'active' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovActive.coverage, 'active');
    assert.deepEqual(
      ovActive.sessions.map((s) => s.conversationId).sort(),
      ['conv-child-1', 'conv-parent', 'conv-solo-active']
    );

    const ovArchived = queryInsightsOverview(
      { range: '30d', coverage: 'archived' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovArchived.coverage, 'archived');
    assert.deepEqual(
      ovArchived.sessions.map((s) => s.conversationId).sort(),
      ['conv-explicit-archived', 'conv-old-inactive']
    );

    const ovBadCov = queryInsightsOverview(
      { range: '30d', coverage: 'bogus' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovBadCov.coverage, 'all');
    assert.equal(ovBadCov.totalSessions, 5);

    // 5. pick 精确反查（5 个维度精确匹配不误命中前缀子串）及与 query 正交叠加
    const pickTool = queryInsightsOverview(
      { range: '30d', pick: { field: 'tool', value: 'read_file' } },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.deepEqual(pickTool.pick, { field: 'tool', value: 'read_file' });
    assert.deepEqual(pickTool.sessions.map((s) => s.conversationId), ['conv-parent'], 'read_file 不得误命中 read_file_extra');

    const pickCommand = queryInsightsOverview(
      { range: '30d', pick: { field: 'command', value: 'git' } },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.deepEqual(pickCommand.sessions.map((s) => s.conversationId), ['conv-parent'], 'git 不得误命中 git-lfs');

    const pickSkill = queryInsightsOverview(
      { range: '30d', pick: { field: 'skill', value: 'brainstorming' } },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.deepEqual(pickSkill.sessions.map((s) => s.conversationId), ['conv-parent']);

    const pickModel = queryInsightsOverview(
      { range: '30d', pick: { field: 'model', value: 'gemini-4-neon-xhigh' } },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.deepEqual(pickModel.sessions.map((s) => s.conversationId), ['conv-parent'], 'neon-xhigh 不得误命中 neon-low');

    const pickCategory = queryInsightsOverview(
      { range: '30d', pick: { field: 'category', value: 'prefixLocal' } },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.ok(pickCategory.sessions.some((s) => s.conversationId === 'conv-parent'));

    // pick 与 query 正交叠加：pick 命中 conv-parent，但 query 不匹配时应返回空集
    const pickPlusQueryMiss = queryInsightsOverview(
      { range: '30d', pick: { field: 'tool', value: 'read_file' }, query: '独立活跃会话' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(pickPlusQueryMiss.totalSessions, 0);

    // 6. [R1 Minor-1] 自定义日期范围超过 400 天裁剪后，startDate / endDate 同步对齐实际 series 首尾日期
    const overSpanStart = formatLocalDateKey(now - 500 * DAY_MS);
    const ovOverSpan = queryInsightsOverview(
      { startDate: overSpanStart, endDate: d0 },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(ovOverSpan.dailySeries.length, 400);
    assert.equal(ovOverSpan.startDate, ovOverSpan.dailySeries[0].date);
    assert.equal(ovOverSpan.endDate, ovOverSpan.dailySeries[ovOverSpan.dailySeries.length - 1].date);

    // 7. [R1 Minor-2] 账本内残留粘性 archived: true 但最近 14 天内重新活跃且状态为 IDLE 时，应归入 active
    const ledgerPath = getContextLedgerPath(env.dataDir);
    const rawLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    rawLedger.conversations['conv-solo-active'].archived = true;
    rawLedger.conversations['conv-solo-active'].status = 'IDLE';
    rawLedger.conversations['conv-solo-active'].isRunning = false;
    rawLedger.conversations['conv-solo-active'].lastActiveMs = now - 2000;
    writeFileSync(ledgerPath, JSON.stringify(rawLedger), 'utf8');

    const ovReactivated = queryInsightsOverview(
      { range: '30d', coverage: 'active' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    const reactivatedCard = ovReactivated.sessions.find((s) => s.conversationId === 'conv-solo-active');
    assert.ok(reactivatedCard, '14 天内重新活跃的会话不得因粘性 archived: true 被 active 筛选过滤');
    assert.equal(reactivatedCard.archived, false);

    const ovArchivedAfterReactivate = queryInsightsOverview(
      { range: '30d', coverage: 'archived' },
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now }
    );
    assert.equal(
      ovArchivedAfterReactivate.sessions.some((s) => s.conversationId === 'conv-solo-active'),
      false,
      '重新活跃会话不得出现在 archived 视图'
    );
  } finally {
    env.cleanup();
  }
});

test('context-ledger: 周限额当前周期与上一周期毫秒级边界精确切片、无归档自动推算与无采样温和回退 7d', () => {
  const env = createLedgerEnv();
  try {
    // 构造本地时间 2026-12-06 11:06 为周限额重置分界点
    const curStartMs = new Date(2026, 11, 6, 11, 6, 0, 0).getTime();
    const curResetMs = curStartMs + 7 * DAY_MS;
    const prevStartMs = curStartMs - 7 * DAY_MS;
    const now = new Date(2026, 11, 6, 16, 0, 0, 0).getTime();

    const morningTs = new Date(2026, 11, 6, 8, 30, 0, 0).getTime();
    const straddlePreTs = new Date(2026, 11, 6, 10, 30, 0, 0).getTime();
    const straddlePostTs = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
    const afternoonTs = new Date(2026, 11, 6, 14, 0, 0, 0).getTime();
    const interiorPrevTs = new Date(2026, 11, 3, 15, 0, 0, 0).getTime();

    // 4 个覆盖全部边界场景的会话：
    // 1) conv-morning: 12-06 08:30（纯重置前，只能进 prev_cycle）
    // 2) conv-straddle: 12-06 10:30（重置前 100k）+ 12-06 12:00（重置后 300k），必须精准劈开零双计
    // 3) conv-interior: 12-03 15:00（上一周期内部整日，只能进 prev_cycle）
    // 4) conv-afternoon: 12-06 14:00（纯重置后 200k，只能进 cycle）
    env.writeSummaries([
      { conversationId: 'conv-morning', title: '早晨会话', stepCount: 2, lastModifiedTime: new Date(morningTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-straddle', title: '跨重置会话', stepCount: 4, lastModifiedTime: new Date(straddlePostTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-interior', title: '上周三会话', stepCount: 2, lastModifiedTime: new Date(interiorPrevTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-afternoon', title: '下午会话', stepCount: 2, lastModifiedTime: new Date(afternoonTs).toISOString(), workspaceUris: ['file:///D:/work/app'] }
    ]);

    env.writeConvDb('conv-morning', {
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 10_000, stepIndex: 1, ts: morningTs }],
      mtimeMs: morningTs
    });
    env.writeTranscript('conv-morning', [
      { type: 'USER_INPUT', timestamp: new Date(morningTs).toISOString(), content: 'morning' },
      { type: 'PLANNER_RESPONSE', timestamp: new Date(morningTs + 1000).toISOString(), tool_calls: [{ name: 'morning_tool', args: {} }] }
    ]);

    env.writeConvDb('conv-straddle', {
      gens: [
        { idx: 0, modelName: 'gemini-4-neon', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000, stepIndex: 1, ts: straddlePreTs },
        { idx: 1, modelName: 'gemini-4-neon', inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 20_000, stepIndex: 2, ts: straddlePostTs }
      ],
      mtimeMs: straddlePostTs
    });
    env.writeTranscript('conv-straddle', [
      { type: 'USER_INPUT', timestamp: new Date(straddlePreTs).toISOString(), content: 'before reset' },
      { type: 'PLANNER_RESPONSE', timestamp: new Date(straddlePreTs + 1000).toISOString(), tool_calls: [{ name: 'pre_reset_tool', args: {} }] },
      { type: 'USER_INPUT', timestamp: new Date(straddlePostTs).toISOString(), content: 'after reset' },
      { type: 'PLANNER_RESPONSE', timestamp: new Date(straddlePostTs + 1000).toISOString(), tool_calls: [{ name: 'post_reset_tool', args: {} }] }
    ]);

    env.writeConvDb('conv-interior', {
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 5_000, stepIndex: 1, ts: interiorPrevTs }],
      mtimeMs: interiorPrevTs
    });

    env.writeConvDb('conv-afternoon', {
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 200_000, cacheReadTokens: 0, outputTokens: 15_000, stepIndex: 1, ts: afternoonTs }],
      mtimeMs: afternoonTs
    });

    scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });

    // 场景 A：尚无任何周限额采样时，默认 range=cycle 自动温和回退 7 天
    const noQuotaOv = queryInsightsOverview({ range: 'cycle' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(noQuotaOv.range, 'cycle');
    assert.equal(noQuotaOv.quotaCycle.available, false);
    assert.equal(noQuotaOv.quotaCycle.fallbackRange, '7d');
    assert.equal(noQuotaOv.dailySeries.length, 7);

    // 场景 B：仅存在 1 条当前周限额活跃周期 -> prev_cycle 自动前移 7 天推算（inferred=true），且精准切片边界日
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.94,
      resetTimeMs: curResetMs,
      atMs: now - 60_000
    }], {
      dataDir: env.dataDir,
      accountEmail: 'alice@example.com',
      now: now - 60_000,
      observeUsage: () => ({ observedCost: 135, observedTokens: 535_000, observedRequests: 2 })
    });

    const curOv = queryInsightsOverview({ range: 'cycle' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(curOv.quotaCycle.available, true);
    assert.equal(curOv.quotaCycle.mode, 'cycle');
    assert.equal(curOv.quotaCycle.startMs, curStartMs);
    assert.equal(curOv.kpi.sessionsCount, 2, '当前周期只能包含 conv-straddle 与 conv-afternoon，绝不混入重置前 conv-morning');
    assert.equal(curOv.kpi.totalTokens, 320_000 + 215_000, '当前周期应仅计入重置后 Token（320k + 215k = 535k）');
    assert.deepEqual(curOv.sessions.map((s) => s.conversationId).sort(), ['conv-afternoon', 'conv-straddle']);
    assert.ok(curOv.topTools.some((t) => t.name === 'post_reset_tool'));
    assert.equal(curOv.topTools.some((t) => t.name === 'pre_reset_tool'), false, '重置前工具绝不得渗入当前周期');
    assert.equal(curOv.topTools.some((t) => t.name === 'morning_tool'), false);

    const prevInferredOv = queryInsightsOverview({ range: 'prev_cycle' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(prevInferredOv.quotaCycle.available, true);
    assert.equal(prevInferredOv.quotaCycle.inferred, true, '无历史周归档时应自动推算上一周限额');
    assert.equal(prevInferredOv.quotaCycle.startMs, prevStartMs);
    assert.equal(prevInferredOv.quotaCycle.endMs, curStartMs);
    assert.equal(prevInferredOv.kpi.sessionsCount, 3, '上一周期应包含 conv-morning、conv-straddle（重置前半段）与 conv-interior');
    assert.equal(prevInferredOv.kpi.totalTokens, 60_000 + 110_000 + 85_000, '上一周期 Token 应精确为 60k + 110k + 85k = 255k');
    assert.ok(prevInferredOv.topTools.some((t) => t.name === 'pre_reset_tool'));
    assert.ok(prevInferredOv.topTools.some((t) => t.name === 'morning_tool'));
    assert.equal(prevInferredOv.topTools.some((t) => t.name === 'post_reset_tool'), false, '重置后工具绝不得渗入上一周期');

    // 场景 C：存在真实已归档上一周限额周期时，prev_cycle 应命中真实归档（inferred=false）并返回其期末余量
    const envWithArchive = createLedgerEnv();
    try {
      // 先采样上一周限额（结束于 curStartMs），再触发新周期重置使其归档
      mergeAndSaveQuotaSamples([{
        id: 'alice@example.com::gemini-weekly',
        bucketId: 'gemini-weekly',
        group: 'Gemini Models',
        window: 'weekly',
        fraction: 0.45,
        resetTimeMs: curStartMs,
        atMs: curStartMs - 3600_000
      }], {
        dataDir: envWithArchive.dataDir,
        accountEmail: 'alice@example.com',
        now: curStartMs - 3600_000,
        observeUsage: () => ({ observedCost: 1100, observedTokens: 200_000_000, observedRequests: 500 })
      });
      mergeAndSaveQuotaSamples([{
        id: 'alice@example.com::gemini-weekly',
        bucketId: 'gemini-weekly',
        group: 'Gemini Models',
        window: 'weekly',
        fraction: 0.94,
        resetTimeMs: curResetMs,
        atMs: now - 60_000
      }], {
        dataDir: envWithArchive.dataDir,
        accountEmail: 'alice@example.com',
        now: now - 60_000,
        observeUsage: () => ({ observedCost: 135, observedTokens: 535_000, observedRequests: 2 })
      });

      const resolvedPrev = resolveWeeklyQuotaCycleWindow('prev_cycle', {
        dataDir: envWithArchive.dataDir,
        appDataDir: envWithArchive.appDataDir,
        now
      });
      assert.equal(resolvedPrev.available, true);
      assert.equal(resolvedPrev.inferred, false, '存在真实已归档上一周限额时不得标记为推算');
      assert.equal(resolvedPrev.remainingPct, 45);
      assert.equal(resolvedPrev.startMs, prevStartMs);
      assert.equal(resolvedPrev.endMs, curStartMs);
    } finally {
      envWithArchive.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('context-ledger L1 审查回归(Major-1/2/3): 边界剔除禁复活与步数防污、过期滚存与邻接上/下界、>4.5MB 流式 transcript 与纯 step 推进', () => {
  // 1) Major-1 & Major-3(B):
  //    - conv-pre: 08:30 有 10 步 + 1 gen，但 summary.lastModifiedTime 被推到 13:00（> 11:06 重置点），绝不得复活成 0-Token 幽灵卡片或灌入 10 步
  //    - conv-multi: 12-05 有 3 步（prev_cycle），12-06 14:00 有 25 步（cycle），查 prev_cycle 卡片 stepsCount 必须严格为 3
  //    - conv-step-after: 10:50 有 1 gen（1 步），11:10 新增 1 个纯 step（无新 gen、无 summary 更新），prev_cycle 仅 1 步、cycle 含 11:10 步骤
  const env1 = createLedgerEnv();
  try {
    const curStartMs = new Date(2026, 11, 6, 11, 6, 0, 0).getTime();
    const curResetMs = curStartMs + 7 * DAY_MS;
    const now = new Date(2026, 11, 6, 16, 0, 0, 0).getTime();

    const preTs = new Date(2026, 11, 6, 8, 30, 0, 0).getTime();
    const touchedAfterResetTs = new Date(2026, 11, 6, 13, 0, 0, 0).getTime();
    const day5Ts = new Date(2026, 11, 5, 15, 0, 0, 0).getTime();
    const day6AfterTs = new Date(2026, 11, 6, 14, 0, 0, 0).getTime();
    const stepBeforeTs = new Date(2026, 11, 6, 10, 50, 0, 0).getTime();
    const stepAfterTs = new Date(2026, 11, 6, 11, 10, 0, 0).getTime();

    env1.writeSummaries([
      { conversationId: 'conv-pre', title: '被触碰的重置前旧会话', stepCount: 10, lastModifiedTime: new Date(touchedAfterResetTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-multi', title: '跨日两周期会话', stepCount: 28, lastModifiedTime: new Date(day6AfterTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-step-after', title: '重置后纯步骤会话', stepCount: 2, lastModifiedTime: new Date(stepBeforeTs).toISOString(), workspaceUris: ['file:///D:/work/app'] }
    ]);

    env1.writeConvDb('conv-pre', {
      steps: Array.from({ length: 10 }, (_, idx) => ({ idx: idx + 1, ts: preTs + idx * 1000 })),
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 40_000, cacheReadTokens: 0, outputTokens: 5_000, stepIndex: 10 }],
      mtimeMs: preTs
    });

    env1.writeConvDb('conv-multi', {
      steps: [
        ...Array.from({ length: 3 }, (_, idx) => ({ idx: idx + 1, ts: day5Ts + idx * 1000 })),
        ...Array.from({ length: 25 }, (_, idx) => ({ idx: idx + 4, ts: day6AfterTs + idx * 1000 }))
      ],
      gens: [
        { idx: 0, modelName: 'gemini-4-neon', inputTokens: 60_000, cacheReadTokens: 0, outputTokens: 5_000, stepIndex: 3 },
        { idx: 1, modelName: 'gemini-4-neon', inputTokens: 120_000, cacheReadTokens: 0, outputTokens: 10_000, stepIndex: 28 }
      ],
      mtimeMs: day6AfterTs
    });

    env1.writeConvDb('conv-step-after', {
      steps: [
        { idx: 1, ts: stepBeforeTs },
        { idx: 2, ts: stepAfterTs }
      ],
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 30_000, cacheReadTokens: 0, outputTokens: 3_000, stepIndex: 1 }],
      mtimeMs: stepBeforeTs
    });

    // Major-3(A): 构造 > 4.5MB 跨边界 transcript.jsonl，目标重置后记录位于文件前部，尾部填充 > 4.2MB 噪声行
    const bigConvId = 'conv-big-transcript';
    const bigPreTs = new Date(2026, 11, 6, 10, 0, 0, 0).getTime();
    const bigPostTs = new Date(2026, 11, 6, 12, 30, 0, 0).getTime();
    env1.writeSummaries([
      { conversationId: 'conv-pre', title: '被触碰的重置前旧会话', stepCount: 10, lastModifiedTime: new Date(touchedAfterResetTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-multi', title: '跨日两周期会话', stepCount: 28, lastModifiedTime: new Date(day6AfterTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: 'conv-step-after', title: '重置后纯步骤会话', stepCount: 2, lastModifiedTime: new Date(stepBeforeTs).toISOString(), workspaceUris: ['file:///D:/work/app'] },
      { conversationId: bigConvId, title: '超大日志跨边界会话', stepCount: 4, lastModifiedTime: new Date(bigPostTs).toISOString(), workspaceUris: ['file:///D:/work/app'] }
    ]);
    env1.writeConvDb(bigConvId, {
      steps: [
        { idx: 1, ts: bigPreTs },
        { idx: 2, ts: bigPostTs }
      ],
      gens: [
        { idx: 0, modelName: 'gemini-4-neon', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 2_000, stepIndex: 1 },
        { idx: 1, modelName: 'gemini-4-neon', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 4_000, stepIndex: 2 }
      ],
      mtimeMs: bigPostTs
    });
    const bigTranscriptDir = join(env1.appDataDir, 'brain', bigConvId, '.system_generated', 'logs');
    mkdirSync(bigTranscriptDir, { recursive: true });
    const bigTranscriptPath = join(bigTranscriptDir, 'transcript.jsonl');
    const padPayload = 'x'.repeat(20_000);
    const bigLines = [
      JSON.stringify({ type: 'USER_INPUT', timestamp: new Date(bigPreTs).toISOString(), content: 'pre big' }),
      JSON.stringify({ type: 'USER_INPUT', timestamp: new Date(bigPostTs).toISOString(), content: 'post big' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: new Date(bigPostTs + 1000).toISOString(), tool_calls: [{ name: 'big_post_tool', args: {} }] })
    ];
    // 尾部追加约 5MB 后续输出行，确保目标记录距离文件尾 > 4.5 MiB
    for (let i = 0; i < 250; i++) {
      bigLines.push(JSON.stringify({ type: 'TOOL_OUTPUT', timestamp: new Date(bigPostTs + 2000 + i * 1000).toISOString(), output: padPayload }));
    }
    writeFileSync(bigTranscriptPath, bigLines.join('\n') + '\n', 'utf8');
    assert.ok(statSync(bigTranscriptPath).size > 4.5 * 1024 * 1024);

    scanContextLedgerOnce({ dataDir: env1.dataDir, appDataDir: env1.appDataDir, now });
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.94,
      resetTimeMs: curResetMs,
      atMs: now - 60_000
    }], {
      dataDir: env1.dataDir,
      accountEmail: 'alice@example.com',
      now: now - 60_000,
      observeUsage: () => ({ observedCost: 100, observedTokens: 100_000, observedRequests: 2 })
    });

    const curOv = queryInsightsOverview({ range: 'cycle' }, { dataDir: env1.dataDir, appDataDir: env1.appDataDir, now });
    assert.equal(curOv.sessions.some((s) => s.conversationId === 'conv-pre'), false, 'Major-1: 边界被剔除的旧会话绝不得被 summary.lastModifiedTime 复活成幽灵卡片');
    const stepAfterInCur = curOv.sessions.find((s) => s.conversationId === 'conv-step-after');
    assert.ok(stepAfterInCur, 'Major-3(B): 重置后纯 step 会话必须出现在当前周期');
    assert.equal(stepAfterInCur.stepsCount, 1);
    const bigInCur = curOv.sessions.find((s) => s.conversationId === bigConvId);
    assert.ok(bigInCur);
    assert.equal(bigInCur.turnsCount, 1, 'Major-3(A): >4.5MB 日志前部目标 USER_INPUT 必须被流式检出');
    assert.ok(curOv.topTools.some((t) => t.name === 'big_post_tool'), 'Major-3(A): >4.5MB 日志前部目标工具必须被流式检出');
    // KPI stepsCount = conv-multi(25) + conv-step-after(1) + conv-big-transcript(1) = 27（严禁混入 conv-pre 的 10 步）
    assert.equal(curOv.kpi.stepsCount, 27);

    const prevOv = queryInsightsOverview({ range: 'prev_cycle' }, { dataDir: env1.dataDir, appDataDir: env1.appDataDir, now });
    const multiInPrev = prevOv.sessions.find((s) => s.conversationId === 'conv-multi');
    assert.ok(multiInPrev);
    assert.equal(multiInPrev.stepsCount, 3, 'Major-1(B): 跨日会话边界被剔除时卡片 stepsCount 必须严格为 3，绝不得 Math.max 成 28');
    const stepAfterInPrev = prevOv.sessions.find((s) => s.conversationId === 'conv-step-after');
    assert.ok(stepAfterInPrev);
    assert.equal(stepAfterInPrev.stepsCount, 1, 'Major-3(B): prev_cycle 仅包含 10:50 的 1 步，绝不得把 11:10 步骤错算进上一周期');
  } finally {
    env1.cleanup();
  }

  // 2) Major-2(A): 过期周限额自动滚存推算（curResetMs <= now）
  const env2 = createLedgerEnv();
  try {
    const expiredResetMs = new Date(2026, 11, 6, 11, 6, 0, 0).getTime();
    const expiredStartMs = expiredResetMs - 7 * DAY_MS;
    const now = new Date(2026, 11, 6, 16, 0, 0, 0).getTime();
    const postResetSessionTs = new Date(2026, 11, 6, 14, 0, 0, 0).getTime();

    env2.writeSummaries([
      { conversationId: 'conv-fresh', title: '重置后新会话', stepCount: 2, lastModifiedTime: new Date(postResetSessionTs).toISOString(), workspaceUris: ['file:///D:/work/app'] }
    ]);
    env2.writeConvDb('conv-fresh', {
      gens: [{ idx: 0, modelName: 'gemini-4-neon', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 10_000, stepIndex: 1, ts: postResetSessionTs }],
      mtimeMs: postResetSessionTs
    });
    scanContextLedgerOnce({ dataDir: env2.dataDir, appDataDir: env2.appDataDir, now });

    // 仅存在已过重置点的旧周限额记录（采样器尚未拉到新一轮）
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.35,
      resetTimeMs: expiredResetMs,
      atMs: expiredResetMs - 1800_000
    }], {
      dataDir: env2.dataDir,
      accountEmail: 'alice@example.com',
      now: expiredResetMs - 1800_000,
      observeUsage: () => ({ observedCost: 1300, observedTokens: 300_000_000, observedRequests: 600 })
    });

    const rolledCur = queryInsightsOverview({ range: 'cycle' }, { dataDir: env2.dataDir, appDataDir: env2.appDataDir, now });
    assert.equal(rolledCur.quotaCycle.available, true);
    assert.equal(rolledCur.quotaCycle.inferred, true, '过期周期应自动滚存为推算当前周期');
    assert.equal(rolledCur.quotaCycle.startMs, expiredResetMs);
    assert.equal(rolledCur.quotaCycle.remainingPct, null, '推算当前周期不得沿用过期旧余量');
    assert.equal(rolledCur.sessions.some((s) => s.conversationId === 'conv-fresh'), true, '重置后新会话必须在滚存后的当前周期中可见');

    const rolledPrev = resolveWeeklyQuotaCycleWindow('prev_cycle', { dataDir: env2.dataDir, appDataDir: env2.appDataDir, now });
    assert.equal(rolledPrev.available, true);
    assert.equal(rolledPrev.inferred, false, '刚好滚过 1 个周期时 prev_cycle 应精确命中刚结束的原周限额记录');
    assert.equal(rolledPrev.startMs, expiredStartMs);
    assert.equal(rolledPrev.endMs, expiredResetMs);
    assert.equal(rolledPrev.remainingPct, 35);
  } finally {
    env2.cleanup();
  }

  // 3) Major-2(B): 仅存 3 周前陈旧归档 + 当前周期 -> prev_cycle 拒绝错抓 3 周前归档，改为前移 7 天推算
  const env3 = createLedgerEnv();
  try {
    const curStartMs = new Date(2026, 11, 6, 11, 6, 0, 0).getTime();
    const curResetMs = curStartMs + 7 * DAY_MS;
    const staleResetMs = curStartMs - 2 * 7 * DAY_MS; // 2 周前结束（距离 curStartMs 隔了整整两周）
    const now = new Date(2026, 11, 6, 16, 0, 0, 0).getTime();

    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.2,
      resetTimeMs: staleResetMs,
      atMs: staleResetMs - 3600_000
    }], {
      dataDir: env3.dataDir,
      accountEmail: 'alice@example.com',
      now: staleResetMs - 3600_000,
      observeUsage: () => ({ observedCost: 1500, observedTokens: 350_000_000, observedRequests: 700 })
    });
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.94,
      resetTimeMs: curResetMs,
      atMs: now - 60_000
    }], {
      dataDir: env3.dataDir,
      accountEmail: 'alice@example.com',
      now: now - 60_000,
      observeUsage: () => ({ observedCost: 100, observedTokens: 20_000_000, observedRequests: 40 })
    });

    const prevWin = resolveWeeklyQuotaCycleWindow('prev_cycle', { dataDir: env3.dataDir, appDataDir: env3.appDataDir, now });
    assert.equal(prevWin.available, true);
    assert.equal(prevWin.inferred, true, '跨越整周以上的陈旧归档不得冒充上一周期，应改为前移 7 天推算');
    assert.equal(prevWin.startMs, curStartMs - 7 * DAY_MS);
    assert.equal(prevWin.endMs, curStartMs);
  } finally {
    env3.cleanup();
  }

  // 4) 兼容官方提前重置场景：上一归档周期原定 resetTimeMs 晚于 curStartMs（如 12-01 14:04 -> 12-08 14:04，但 12-06 11:06 提前换新）
  const env4 = createLedgerEnv();
  try {
    const prevStartMs = new Date(2026, 11, 1, 14, 4, 0, 0).getTime();
    const prevOrigResetMs = prevStartMs + 7 * DAY_MS; // 12-08 14:04（晚于新周期起点！）
    const curStartMs = new Date(2026, 11, 6, 11, 6, 0, 0).getTime();
    const curResetMs = curStartMs + 7 * DAY_MS;
    const now = new Date(2026, 11, 6, 16, 0, 0, 0).getTime();

    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.5676,
      resetTimeMs: prevOrigResetMs,
      atMs: curStartMs - 6 * 60_000
    }], {
      dataDir: env4.dataDir,
      accountEmail: 'alice@example.com',
      now: curStartMs - 6 * 60_000,
      observeUsage: () => ({ observedCost: 980, observedTokens: 200_000_000, observedRequests: 400 })
    });
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.94,
      resetTimeMs: curResetMs,
      atMs: now - 60_000
    }], {
      dataDir: env4.dataDir,
      accountEmail: 'alice@example.com',
      now: now - 60_000,
      observeUsage: () => ({ observedCost: 120, observedTokens: 30_000_000, observedRequests: 60 })
    });

    const earlyPrev = resolveWeeklyQuotaCycleWindow('prev_cycle', { dataDir: env4.dataDir, appDataDir: env4.appDataDir, now });
    assert.equal(earlyPrev.available, true);
    assert.equal(earlyPrev.inferred, false, '提前重置归档的相邻上一周期必须准确命中真实归档而非退回推算');
    assert.equal(earlyPrev.startMs, prevStartMs);
    assert.equal(earlyPrev.endMs, curStartMs);
    assert.equal(earlyPrev.remainingPct, 56.76);
  } finally {
    env4.cleanup();
  }
});
