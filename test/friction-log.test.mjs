/**
 * 天工（TianGong）Hook 摩擦追加日志与确定性摩擦采集器单测
 * 覆盖：friction-log 零 SQLite 静态红线/4KB 截断/代理对安全/uid 幂等；
 *       friction-collector 的 cmd_fail / cmd_fail_then_fix / repeat_file_edit /
 *       gate_intercept / escape_hatch / memory_hit 回写 / #memory-stale /
 *       events.jsonl 增量及压缩恢复 / 超大 transcript 尾部截读 / CLI 独占锁避让。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendPendingSignal,
  computeSignalUid,
  getPendingSignalsPath
} from '../src/core/friction-log.mjs';
import { appendEvent, getEventsPath, readEvents } from '../src/core/events.mjs';
import {
  acquireExclusiveLock,
  getEvolutionDbPath,
  getPendingOffsetPath,
  insertFrictionSignals,
  listInboxProposals,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  collectFrictionSignalsOnce,
  createFallbackMemoryProposals,
  extractCommandOutcome,
  extractTranscriptFrictionSignals,
  getFrictionCollectorStatePath,
  isSameCommandTarget
} from '../src/core/friction-collector.mjs';
import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';
import { DatabaseSync } from 'node:sqlite';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function makeTempDir(prefix = 'tg-friction-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscriptLines(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  const body = entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

/**
 * 写会话摘要库（只含采集器用到的列）并在天工目录 config.json 登记「天工演进」项目编号
 */
function writeEvolveProjectFixture(dataDir, appDataDir, rows, projectId = 'evolve-project-0001') {
  writeSummaryRows(appDataDir, rows);
  updateTiangongConfig({ evolve: { projectId } }, resolveTiangongHomeForData(dataDir));
  return projectId;
}

/**
 * 写（或覆盖）会话摘要库里的行；workspace 给出时写成 AG 的 file:// 工作区地址
 */
function writeSummaryRows(appDataDir, rows) {
  mkdirSync(appDataDir, { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '', agent_name TEXT NOT NULL DEFAULT '', last_modified_time TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT ''
  )`);
  const stmt = db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, project_id, parent_conversation_id, workspace_uris) VALUES (?, ?, ?, ?, ?)');
  for (const r of rows) {
    const uri = r.workspace ? `file:///${String(r.workspace).replace(/\\/g, '/').replace(/^\/+/, '')}` : '';
    stmt.run(r.id, r.title || '', r.projectId || '', r.parent || '', uri);
  }
  db.close();
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 1. friction-log.mjs 静态红线、appendPendingSignal 截断、代理对与 uid 幂等
// =============================================================================

test('friction-log: Hook 侧零 SQLite/settings 静态红线、单行 <=4KB 截断与 uid 幂等', () => {
  for (const rel of ['src/core/friction-log.mjs', 'src/core/error-fingerprint.mjs']) {
    const absPath = join(REPO_ROOT, rel);
    const bytes = readFileSync(absPath);
    assert.equal(
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      false,
      `${rel} 不得带 UTF-8 BOM`
    );
    const text = bytes.toString('utf8');
    assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${rel} 不得含 emoji`);
    assert.equal(/node:sqlite|DatabaseSync|settings\.mjs|evolution-store\.mjs/i.test(text), false, `${rel} 严禁引用数据库或配置模块`);
  }

  const dataDir = makeTempDir('tg-flog-');
  const now = Date.parse('2026-12-10T10:00:00Z');

  // uid 计算幂等与稳定性
  const uidA = computeSignalUid({
    ts: now,
    conversationId: 'conv-1',
    signalType: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234abcd1234'
  });
  const uidB = computeSignalUid({
    ts: now,
    conversationId: 'conv-1',
    type: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234abcd1234'
  });
  assert.equal(uidA, uidB);
  assert.match(uidA, /^[0-9a-f]{24}$/);

  // 正常写入 + 额外键收拢至 payload + __proto__ 消毒 + 循环引用与 BigInt 容错
  const circular = { label: 'loop' };
  circular.self = circular;
  const r1 = appendPendingSignal(
    {
      type: 'memory_hit',
      ts: now,
      workspaceHash: 'ws-f1',
      conversationId: 'conv-1',
      ids: [11, 22],
      big: 99n,
      circular,
      __proto__: { polluted: true }
    },
    { dataDir }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.truncated, false);
  assert.ok(r1.bytes <= 4096);

  // 超大 target + payload（含 UTF-16 代理对字符）必须截断至 <= 4096 字节且保持合法 JSON
  const surrogateToken = String.fromCodePoint(0x1f680);
  const r2 = appendPendingSignal(
    {
      signalType: 'cmd_fail',
      ts: now + 1000,
      workspaceHash: 'ws-f1',
      conversationId: 'conv-1',
      target: `cmd-${surrogateToken.repeat(900)}`,
      fingerprint: '1122334455667788',
      payload: { stack: `详情-${surrogateToken.repeat(2000)}` }
    },
    { dataDir }
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.truncated, true);
  assert.ok(r2.bytes <= 4096, `单行字节 ${r2.bytes} 不得超过 4096`);

  const lines = readFileSync(getPendingSignalsPath(dataDir), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  for (const ln of lines) {
    assert.ok(Buffer.byteLength(`${ln}\n`, 'utf8') <= 4096);
    assert.doesNotThrow(() => JSON.parse(ln), '截断后必须保持合法 JSON');
  }
  const parsedFirst = JSON.parse(lines[0]);
  assert.deepEqual(parsedFirst.payload.ids, [11, 22]);
  assert.equal(parsedFirst.payload.big, '99');
  assert.equal(parsedFirst.payload.circular.self, '[Circular]');
  assert.equal(({}).polluted, undefined);

  // 非法输入 Fail-Open 返回 ok: false
  assert.equal(appendPendingSignal(null, { dataDir }).ok, false);
  assert.equal(appendPendingSignal([], { dataDir }).ok, false);
  assert.equal(appendPendingSignal({ ts: now }, { dataDir }).ok, false);
});

// =============================================================================
// 2. friction-collector: cmd_fail / cmd_fail_then_fix / repeat_file_edit / 误报防护
// =============================================================================

test('friction-collector: cmd_fail、cmd_fail_then_fix（含跨轮增量）、repeat_file_edit 与防误报', () => {
  const dataDir = makeTempDir('tg-fc-data-');
  const appDataDir = makeTempDir('tg-fc-app-');
  const now = Date.parse('2026-12-10T12:00:00Z');

  assert.equal(isSameCommandTarget('npm test', 'npm test -- --grep foo'), true);
  assert.equal(isSameCommandTarget('npm run build', 'npm test'), false);
  assert.equal(isSameCommandTarget('dotnet build', 'git status'), false);

  const convId = 'conv-transcript-1';
  const transcriptPath = writeTranscriptLines(appDataDir, convId, [
    // 1) read_file 返回含 "error" 文本绝不误报为 cmd_fail
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 60_000).toISOString(),
      tool_calls: [{ name: 'read_file', args: { Path: '"src/core/error-fingerprint.mjs"' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 59_000).toISOString(),
      content: 'Error: this file source code mentions ERROR_SIGNAL_RE and failed'
    },
    // 2) run_command exit code 0（stdout 含 error 字样）绝不误报为 cmd_fail
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 55_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"rg -n error src/"' } }]
    },
    {
      step_index: 4,
      type: 'GENERIC',
      created_at: new Date(now - 54_000).toISOString(),
      content: 'Created At: 2026-12-10T12:00:00Z\nCommand exited with code 0.\nsrc/a.mjs:1: error'
    },
    // 3) 真实命令失败：dotnet build -> cmd_fail
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 50_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"dotnet build"' } }]
    },
    {
      step_index: 6,
      type: 'GENERIC',
      created_at: new Date(now - 49_000).toISOString(),
      content: 'Created At: 2026-12-10T12:00:01Z\nCommand exited with code 1.\nerror CS1002: ; expected at C:\\Users\\Alice\\proj\\Program.cs:12:5'
    },
    // 4) 中间夹杂其他成功命令 git status（不同程序，不应配对为 cmd_fail_then_fix）
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 45_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"' } }]
    },
    {
      step_index: 8,
      type: 'GENERIC',
      created_at: new Date(now - 44_000).toISOString(),
      content: 'Command exited with code 0.\nnothing to commit'
    },
    // 5) 对同一文件连续编辑 4 次（混合多种编辑工具及斜杠/大小写；dryRun 不计入）-> 1 条 repeat_file_edit
    {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 40_000).toISOString(),
      tool_calls: [
        { name: 'edit_file', args: { Path: 'D:\\repo\\src\\app.mjs' } },
        { name: 'replace_file_content', args: { TargetFile: 'D:/repo/src/app.mjs' } },
        { name: 'multi_replace_file_content', args: { TargetFile: 'D:/repo/src/app.mjs' } },
        { name: 'apply_edits', args: { dryRun: true, edits: [{ path: 'D:/repo/src/app.mjs' }] } },
        { name: 'write_file', args: { Path: 'D:/repo/src/app.mjs' } },
        { name: 'edit_file', args: { Path: 'D:/repo/src/app.mjs' } }
      ]
    }
  ]);

  // 第一轮采集：应产出 1 cmd_fail + 1 repeat_file_edit，暂无 cmd_fail_then_fix
  const res1 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [convId]: 'ws-t1' }
  });
  assert.equal(res1.skipped, false);
  assert.equal(res1.signalsByType.cmd_fail, 1);
  assert.equal(res1.signalsByType.cmd_fail_then_fix, 0);
  assert.equal(res1.signalsByType.repeat_file_edit, 1);

  // 追加第 2 轮增量轨迹：同目标命令 dotnet build --no-restore 成功执行 -> 跨轮配对生成 cmd_fail_then_fix
  const prevRaw = readFileSync(transcriptPath, 'utf8');
  const nextEntries = [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 10_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"dotnet build --no-restore"' } }]
    },
    {
      step_index: 11,
      type: 'GENERIC',
      created_at: new Date(now - 9_000).toISOString(),
      content: 'Command exited with code 0.\nBuild succeeded.'
    }
  ];
  writeFileSync(
    transcriptPath,
    prevRaw + nextEntries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );

  const res2 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 5000,
    workspaceByConversation: { [convId]: 'ws-t1' }
  });
  assert.equal(res2.skipped, false);
  assert.equal(res2.signalsByType.cmd_fail, 0);
  assert.equal(res2.signalsByType.cmd_fail_then_fix, 1);
  assert.equal(res2.signalsByType.repeat_file_edit, 0, '同一文件超 4 次编辑只应记 1 条');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, workspace_hash, target, fingerprint, payload_json FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].signal_type, 'cmd_fail');
    assert.equal(rows[0].workspace_hash, 'ws-t1');
    assert.equal(rows[0].target, 'dotnet build');
    assert.match(rows[0].fingerprint, /^[0-9a-f]{16}$/);

    assert.equal(rows[1].signal_type, 'repeat_file_edit');
    assert.equal(JSON.parse(rows[1].payload_json).editCount, 4);

    assert.equal(rows[2].signal_type, 'cmd_fail_then_fix');
    assert.equal(rows[2].fingerprint, rows[0].fingerprint, 'cmd_fail_then_fix 必须复用对应 cmd_fail 指纹');
    const fixPayload = JSON.parse(rows[2].payload_json);
    assert.equal(fixPayload.failedCommand, 'dotnet build');
    assert.equal(fixPayload.successCommand, 'dotnet build --no-restore');
  } finally {
    db.close();
  }
});

// =============================================================================
// 3. 超大 transcript 尾部截读、24h 窗口与 maxSessions 上限
// =============================================================================

test('friction-collector: 忽略超 24h 旧会话、遵守 maxSessions 上限且仅扫超大 transcript 尾部', () => {
  const dataDir = makeTempDir('tg-fc-cap-data-');
  const appDataDir = makeTempDir('tg-fc-cap-app-');
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 1) 超 24h 旧会话（25 小时前）不应被扫描
  const stalePath = writeTranscriptLines(appDataDir, 'conv-stale', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 25 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 25 * 3600_000).toISOString(),
      content: 'Error: stale failure'
    }
  ]);
  const staleDate = new Date(now - 25 * 3600_000);
  utimesSync(stalePath, staleDate, staleDate);

  // 2) >700KB 超大 transcript：头部放置旧错误，尾部放置新错误；首次采集仅读尾部 512KB，头部错误不会被扫入
  const padPayload = 'x'.repeat(2048);
  const bigLines = [
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'head-cmd' } }]
    }),
    JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      created_at: new Date(now - 3600_000).toISOString(),
      content: 'Error: ancient head failure should be skipped'
    })
  ];
  for (let i = 0; i < 320; i += 1) {
    bigLines.push(JSON.stringify({ step_index: i + 2, type: 'USER_INPUT', content: padPayload }));
  }
  bigLines.push(
    JSON.stringify({
      step_index: 500,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 5000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'tail-cmd' } }]
    }),
    JSON.stringify({
      step_index: 501,
      type: 'GENERIC',
      created_at: new Date(now - 4000).toISOString(),
      content: 'Error: tail failure captured'
    })
  );
  const bigPath = writeTranscriptLines(appDataDir, 'conv-big', bigLines);
  assert.ok(statSync(bigPath).size > 600 * 1024);

  // 同一份长转录先按缺摘要采集，只能在待判区看到尾部命令。另一个独立数据目录
  // 按已有摘要验证首次直接入库，保留原有窗口、计数与目标断言。
  const pendingData = makeTempDir('tg-fc-cap-pending-');
  const late = (delta) => collectFrictionSignalsOnce({ dataDir: pendingData, appDataDir, now: now + delta, maxSessions: 20 });
  const missing = late(0);
  assert.deepEqual([missing.scannedSessions, missing.inserted, missing.heldSignals], [1, 0, 1]);
  const pendingDb = openEvolutionDb({ dataDir: pendingData, readOnly: true });
  try {
    const staged = pendingDb.prepare('SELECT signal_json FROM evolve_pending_signals').all();
    assert.deepEqual(staged.map(row => JSON.parse(row.signal_json).target), ['tail-cmd']);
    assert.equal(pendingDb.prepare('SELECT count(*) n FROM friction_signals').get().n, 0);
  } finally { pendingDb.close(); }
  writeSummaryRows(appDataDir, [{ id: 'conv-big', projectId: 'outside-of-project' }]);
  const released = late(70_000);
  assert.deepEqual([released.inserted, released.heldSignals, late(140_000).inserted], [1, 0, 0]);
  const releasedDb = openEvolutionDb({ dataDir: pendingData, readOnly: true });
  try {
    const rows = releasedDb.prepare('SELECT conversation_id,workspace_hash,target FROM friction_signals').all();
    assert.deepEqual(rows.map(r => [r.conversation_id, r.workspace_hash, r.target]), [['conv-big', '', 'tail-cmd']]);
  } finally { releasedDb.close(); }

  const res = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    maxSessions: 20
  });
  assert.equal(res.skipped, false);
  assert.equal(res.scannedSessions, 1);
  assert.equal(res.inserted, 1);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db.prepare('SELECT conversation_id, target FROM friction_signals').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].conversation_id, 'conv-big');
    assert.equal(rows[0].target, 'tail-cmd');
  } finally {
    db.close();
  }
});

// =============================================================================
// 4. events.jsonl 增量读取、滚动压缩不重复采集与 gate_intercept / escape_hatch
// =============================================================================

test('friction-collector: events.jsonl 增量采集 gate_intercept / escape_hatch 与滚动压缩去重', () => {
  const dataDir = makeTempDir('tg-fc-ev-data-');
  const appDataDir = makeTempDir('tg-fc-ev-app-');
  const now = Date.parse('2026-12-10T13:00:00Z');

  // 写入 3 条事件：deny、terminate、escape_hatch（allow + #allow-danger）、以及一条普通 info（不采集）
  const ev1 = appendEvent(
    {
      id: 'ev-deny-1',
      ts: now - 30_000,
      event: 'PreToolUse',
      rule: 'safety_fence_fs',
      action: 'deny',
      conversationId: 'conv-ev',
      target: 'rm -rf /',
      reason: '越界强删'
    },
    { dataDir }
  );
  const ev2 = appendEvent(
    {
      id: 'ev-term-1',
      ts: now - 20_000,
      event: 'PreInvocation',
      rule: 'cold_start_model_switch',
      action: 'terminate',
      conversationId: 'conv-ev',
      target: '200K ctx',
      reason: '切换模型（如需强行继续请添加 #force）'
    },
    { dataDir }
  );
  const ev3 = appendEvent(
    {
      id: 'ev-esc-1',
      ts: now - 10_000,
      event: 'PreToolUse',
      rule: 'safety_fence_git',
      action: 'allow',
      conversationId: 'conv-ev',
      target: 'git reset --hard',
      reason: '命中 #allow-danger 逃生口单次放行'
    },
    { dataDir }
  );
  appendEvent(
    {
      id: 'ev-info-1',
      ts: now - 5_000,
      event: 'PreInvocation',
      rule: 'cold_start_disabled',
      action: 'info',
      conversationId: 'conv-ev',
      target: '180K ctx',
      reason: '普通信息日志'
    },
    { dataDir }
  );
  assert.ok(ev1 && ev2 && ev3);

  const run1 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { 'conv-ev': 'ws-ev' }
  });
  assert.equal(run1.signalsByType.gate_intercept, 2, 'deny 与 terminate 均应记为 gate_intercept（不误判提示词里的 #force）');
  assert.equal(run1.signalsByType.escape_hatch, 1);
  assert.equal(run1.inserted, 3);

  // 无新增事件重跑：增量 offset 不重复采集
  const run2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 1000 });
  assert.equal(run2.inserted, 0);

  // 模拟 events.jsonl 触发滚动压缩：裁剪掉第 1 行 ev1，保留 ev2/ev3，并追加新逃生口事件 ev4
  const eventsPath = getEventsPath(dataDir);
  const existingLines = readFileSync(eventsPath, 'utf8').trim().split(/\r?\n/);
  const ev4 = {
    id: 'ev-esc-2',
    ts: now + 2000,
    iso: new Date(now + 2000).toISOString(),
    event: 'Stop',
    rule: 'daily_review_escape',
    action: 'allow',
    conversationId: 'conv-ev',
    target: '3 文件',
    reason: '用户附带 #skip-review 放行'
  };
  writeFileSync(
    eventsPath,
    [existingLines[1], existingLines[2], JSON.stringify(ev4)].join('\n') + '\n',
    'utf8'
  );

  const run3 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 3000,
    workspaceByConversation: { 'conv-ev': 'ws-ev' }
  });
  assert.equal(run3.inserted, 1, '压缩重置后仅新事件入库，已存在事件通过 uid 幂等去重');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, target, fingerprint, workspace_hash FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 4);
    assert.deepEqual(
      rows.map((r) => [r.signal_type, r.target]),
      [
        ['gate_intercept', 'safety_fence_fs'],
        ['gate_intercept', 'cold_start_model_switch'],
        ['escape_hatch', '#allow-danger'],
        ['escape_hatch', '#skip-review']
      ]
    );
    assert.equal(rows[2].fingerprint, 'allow-danger');
    assert.equal(rows[3].fingerprint, 'skip-review');
    assert.equal(rows[0].workspace_hash, 'ws-ev');
  } finally {
    db.close();
  }
});

// =============================================================================
// 5. memory_hit 回写 hit_count、#memory-stale 标过期重建索引与 CLI 独占锁避让
// =============================================================================

test('friction-collector: memory_hit 回写 hit_count、#memory-stale 标过期与 CLI 独占锁避让', () => {
  const dataDir = makeTempDir('tg-fc-fb-data-');
  const appDataDir = makeTempDir('tg-fc-fb-app-');
  const now = Date.parse('2026-12-10T14:00:00Z');

  // 预置记忆并生成索引
  const mem = upsertProjectMemory(
    {
      workspaceHash: 'ws-fb',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '使用 UTF-8 无 BOM 写入 JSON',
      guidance: '配置文件禁止写入 BOM 头'
    },
    { dataDir, now }
  );
  assert.ok(mem.id > 0);
  rebuildMemoryIndex('ws-fb', { dataDir, now });
  assert.equal(readMemoryIndex('ws-fb', { dataDir })?.entries.length, 1);

  // 追加 memory_hit 信号（模拟 Hook 召回命中）
  const hitRes = appendPendingSignal(
    {
      type: 'memory_hit',
      ts: now + 1000,
      workspaceHash: 'ws-fb',
      conversationId: 'conv-fb',
      ids: [mem.id]
    },
    { dataDir }
  );
  assert.equal(hitRes.ok, true);

  // 场景 A：CLI 持独占锁期间，collectFrictionSignalsOnce 必须完全避让，不消费信号也不推进水位
  const lockHandle = acquireExclusiveLock({ dataDir, pid: process.pid, now: now + 2000 });
  assert.equal(lockHandle.acquired, true);

  writeTranscriptLines(appDataDir, 'conv-fb', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now + 2100).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now + 2200).toISOString(),
      content: 'Error: locked test fail'
    }
  ]);

  const skippedRun = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 2500,
    workspaceByConversation: { 'conv-fb': 'ws-fb' }
  });
  assert.equal(skippedRun.skipped, true);
  assert.equal(skippedRun.reason, 'exclusive_lock');
  assert.equal(
    readFileSync(getPendingSignalsPath(dataDir), 'utf8').length > 0,
    true
  );
  assert.equal(
    listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0].hitCount,
    0,
    '持锁期间不得修改 project_memories.hit_count'
  );
  assert.equal(
    readEvents({ dataDir, rule: 'evolution_exclusive_lock_skip' }).length,
    1,
    '遇独占锁跳过应记录节流事件'
  );

  // 检查 state 文件与 offset 文件未被推进
  let stateExists = true;
  try {
    statSync(getFrictionCollectorStatePath(dataDir));
  } catch {
    stateExists = false;
  }
  assert.equal(stateExists, false, '持锁跳过不得推进 friction-collector-state.json');

  let offsetExists = true;
  try {
    statSync(getPendingOffsetPath(dataDir));
  } catch {
    offsetExists = false;
  }
  assert.equal(offsetExists, false, '持锁跳过不得推进 pending-signals.offset.json');

  // 场景 B：释放独占锁后，下一轮采集完整恢复：落库 cmd_fail、回写 hit_count=1 且不重复累加
  releaseExclusiveLock(lockHandle);

  const runAfterUnlock = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 5000,
    workspaceByConversation: { 'conv-fb': 'ws-fb' }
  });
  assert.equal(runAfterUnlock.skipped, false);
  assert.equal(runAfterUnlock.signalsByType.cmd_fail, 1);
  assert.equal(runAfterUnlock.feedback.processedHits, 1);
  assert.equal(runAfterUnlock.feedback.hitUpdates, 1);

  const memAfterHit = listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0];
  assert.equal(memAfterHit.hitCount, 1);
  assert.equal(memAfterHit.lastHitMs, now + 1000);

  // 幂等重跑不得重复累加 hit_count
  const runIdem = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 6000 });
  assert.equal(runIdem.feedback.processedHits, 0);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0].hitCount, 1);

  // 场景 C：同会话追加 user_correction（#memory-stale）-> 记忆标为 stale 且索引立即剔除
  appendPendingSignal(
    {
      type: 'user_correction',
      ts: now + 10_000,
      workspaceHash: 'ws-fb',
      conversationId: 'conv-fb',
      target: '#memory-stale'
    },
    { dataDir }
  );

  const runStale = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 12_000 });
  assert.equal(runStale.feedback.processedCorrections, 1);
  assert.equal(runStale.feedback.staledMemories, 1);

  const memAfterStale = listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0];
  assert.equal(memAfterStale.status, 'stale');
  assert.equal(readMemoryIndex('ws-fb', { dataDir })?.entries.length, 0, '标为 stale 后必须从索引中立即移除');
});

// =============================================================================
// 6. M5 回归：写库异常不得推进 friction-collector-state.json 水位，恢复后完整补采集
// =============================================================================

test('friction-collector (M5): evolution.db 写库失败时不推进水位，恢复后重试完整入库', () => {
  const dataDir = makeTempDir('tg-fc-m5-data-');
  const appDataDir = makeTempDir('tg-fc-m5-app-');
  const now = Date.parse('2026-12-10T15:00:00Z');
  const convId = 'conv-m5-db-fail';

  writeTranscriptLines(appDataDir, convId, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 5000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 4000).toISOString(),
      content: 'Error: simulated test fail before db ready'
    }
  ]);
  appendEvent(
    {
      id: 'ev-m5-deny',
      ts: now - 3000,
      event: 'PreToolUse',
      rule: 'safety_fence_fs',
      action: 'deny',
      conversationId: convId,
      target: 'rm -rf /',
      reason: '安全拦截'
    },
    { dataDir }
  );

  // 在 evolution.db 路径预置同名目录制造真实 SQLite 打开/写库失败
  const dbPath = getEvolutionDbPath(dataDir);
  mkdirSync(dbPath, { recursive: true });

  const failRes = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [convId]: 'ws-m5' }
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.skipped, false);
  assert.equal(
    existsSync(getFrictionCollectorStatePath(dataDir)),
    false,
    'insertFrictionSignals 写库失败时严禁创建或推进 friction-collector-state.json'
  );

  // 移除占位目录后重试，所有 transcript 与 events 信号必须完整入库
  rmSync(dbPath, { recursive: true, force: true });
  const okRes = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 2000,
    workspaceByConversation: { [convId]: 'ws-m5' }
  });
  assert.equal(okRes.skipped, false);
  assert.equal(okRes.inserted, 2);
  assert.equal(okRes.signalsByType.cmd_fail, 1);
  assert.equal(okRes.signalsByType.gate_intercept, 1);
  assert.equal(existsSync(getFrictionCollectorStatePath(dataDir)), true);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, workspace_hash FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => [r.signal_type, r.workspace_hash]),
      [
        ['cmd_fail', 'ws-m5'],
        ['gate_intercept', 'ws-m5']
      ]
    );
  } finally {
    db.close();
  }
});

test('A3 长输出只跳过宿主完整提示头，正文引用和伪造半段不能当退出码', () => {
  const prefix = "The tool's output was truncated due to being too long. You can find the full output in a file at example.txt\n\n" +
    'Here is a preview with the middle of the output truncated:\n';
  const text = 'Command exited with code 0.\nCommand output:\nError: 这是测试输出';
  assert.equal(extractCommandOutcome(prefix + text).kind, 'success');
  assert.equal(extractCommandOutcome('引用：\n' + prefix + text).exitCode, null);
  assert.equal(extractCommandOutcome(prefix.split('\n\n')[0] + '\n' + text).exitCode, null);
});

test('A3 命令状态：取消、后台启动和无码正文不能生成修复，带编号的后续终态只认一次', () => {
  const start = Date.parse('2026-06-01T00:00:00Z');
  const request = (id, delta) => ({ type: 'PLANNER_RESPONSE', ts: start + delta,
    tool_calls: [{ name: 'run_command', id, args: { CommandLine: 'npm test' } }] });
  const result = (id, delta, content, status = 'DONE') => ({
    type: 'GENERIC', ts: start + delta, tool_call_id: id, content, status
  });
  const state = { recentFailedCmds: [] }, ctx = { conversationId: 'isolated', now: start + 100 };
  const zero = 'Command exited with code 0.';
  const first = extractTranscriptFrictionSignals([
    request('a', 1), result('a', 2, 'Command exited with code 1.\nError: failed'),
    request('b', 3), result('b', 4, zero, 'CANCELLED'),
    request('c', 5), result('c', 6, '运行中'),
    request('d', 7), result('d', 8, zero, 'ERROR'),
    request('e', 9), result('e', 10, '说明中引用 ' + zero),
    request('f', 11), result('f', 12, 'Tool is running as a background task with task id: example')
  ], state, ctx);
  assert.deepEqual(first.map(s => s.signalType), ['cmd_fail']);
  const last = result('f', 14, zero);
  const second = extractTranscriptFrictionSignals([result('f', 13, zero, 'RUNNING'), last, last], state, ctx);
  assert.deepEqual(second.map(s => [s.signalType, s.ts]), [['cmd_fail_then_fix', start + 14]]);
});

test('friction-collector: 新版后台任务输出不误报 cmd_fail，多行测试报错聚焦摘要且与 computeErrorFingerprint 对齐', () => {
  const bgContent =
    'Tool is running as a background task with task id: 1a3b4506-0fbc-4e82-971d-702f8c5a74f3/task-562\nTask Description: Remove-Item temp.mjs -Force -ErrorAction SilentlyContinue';
  const bgOutcome = extractCommandOutcome(bgContent);
  assert.equal(bgOutcome.kind, 'background', '新版后台任务提示含 -ErrorAction 绝不得误判为 cmd_fail');

  // 反向边界：命令已带非零退出码且输出正文恰好引用了 "Tool is running as a background task" 字符串，不得被吞成 background
  const failedMentionBg =
    'Command exited with code 1.\nCommand output:\nAssertionError: expected Tool is running as a background task to match';
  const failedMentionOutcome = extractCommandOutcome(failedMentionBg);
  assert.equal(failedMentionOutcome.kind, 'fail', '带明确退出码的失败输出中提及后台字样必须判为 fail');
  assert.equal(failedMentionOutcome.exitCode, 1);

  const multiFailContent = [
    'Command exited with code 1. Command output:',
    'npm notice run tiangong@0.22.0 build',
    '\u2714 ok-case-1 (18.42ms)',
    '\u2714 ok-case-2 (25.10ms)',
    '\u2139 failing tests:',
    'test at test/demo.test.mjs:19:1',
    '\u2716 demo: assert fail (11.23ms)',
    '  AssertionError [ERR_ASSERTION]: expected 1 to equal 2'
  ].join('\n');

  const state = {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: 'ws-bg',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: []
  };
  const now = Date.parse('2026-12-10T15:00:00Z');
  const sigs = extractTranscriptFrictionSignals(
    [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 20_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"Remove-Item temp.mjs -ErrorAction SilentlyContinue"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 19_000).toISOString(),
        content: bgContent
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 10_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run build && node --test test/demo.test.mjs"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 9_000).toISOString(),
        content: multiFailContent
      }
    ],
    state,
    { conversationId: 'conv-bg-multi', workspaceHash: 'ws-bg', now }
  );

  assert.equal(sigs.length, 1, '后台任务不得产生 cmd_fail，仅真实失败命令产生 1 条');
  assert.equal(sigs[0].signalType, 'cmd_fail');
  assert.equal(
    sigs[0].fingerprint,
    computeErrorFingerprint(multiFailContent),
    '采集器指纹必须与原始多行输出经 computeErrorFingerprint 计算的结果完全一致（保障通道 F 召回直击）'
  );
  assert.ok(
    sigs[0].payload.errorSummary.includes('AssertionError') && !sigs[0].payload.errorSummary.includes('npm notice'),
    'errorSummary 应聚焦到真实报错内容而非前导 npm notice'
  );
});

// =============================================================================
// 6. 噪声降噪、提炼会话排除与缺失工作区回填
// =============================================================================

test('friction-collector: 钩子拦截与错配工具输出不计 cmd_fail，会话产物路径不计反复编辑', () => {
  assert.equal(
    extractCommandOutcome('Encountered error in step execution: tool call denied by pre-tool hook: 【天工日常代码审查门禁】').kind,
    'neutral'
  );
  assert.equal(
    extractCommandOutcome('Partial read (lines 1-200 of 400).\n1: Command exited with code 1.\n2: Error: boom').kind,
    'neutral',
    'read_file 正文中恰好含命令结果字样时不得判为失败'
  );
  assert.equal(
    extractCommandOutcome('Showing lines 1-20 of 50\n12: Command exited with code 0.').kind,
    'neutral',
    '错配输出也不得被当成成功修复'
  );
  assert.equal(extractCommandOutcome('Command exited with code 1.\nCommand output:\nError: boom').kind, 'fail');

  const state = {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: []
  };
  const now = Date.parse('2026-12-11T08:00:00Z');
  const planPath = 'C:/Users/u/.gemini/antigravity/brain/conv-x/.system_generated/swarm/plan.json';
  const sigs = extractTranscriptFrictionSignals(
    [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 10_000).toISOString(),
        tool_calls: [1, 2, 3, 4, 5].map(() => ({ name: 'write_file', args: { Path: planPath } }))
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 9_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git commit -m x"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 8_000).toISOString(),
        content: 'Encountered error in step execution: tool call denied by pre-tool hook: 拦截直接 git commit'
      }
    ],
    state,
    { conversationId: 'conv-x', workspaceHash: 'ws-x', now }
  );
  assert.deepEqual(sigs, [], '会话产物反复编辑与钩子拦截均不应产生信号');
});

test('friction-collector: 「天工演进」项目里的提炼会话及其子代理的摩擦与门禁事件不回流为项目线索', () => {
  const dataDir = makeTempDir('tg-fc-evo-data-');
  const appDataDir = makeTempDir('tg-fc-evo-app-');
  const now = Date.parse('2026-12-11T09:00:00Z');
  const mainId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const subId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const normalId = 'cccccccc-1111-2222-3333-444444444444';
  const failSteps = (base) => [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }]
    },
    {
      type: 'GENERIC',
      created_at: new Date(base + 1000).toISOString(),
      content: "Command exited with code 1.\nCommand output:\nParserError: Missing type name after '['."
    }
  ];

  // 按项目识别：提炼主会话属于「天工演进」项目，标题与提示词不再参与判断；普通会话的工作区是用户自己的仓库
  const normalWs = makeTempDir('tg-fc-evo-ws-');
  writeEvolveProjectFixture(dataDir, appDataDir, [
    { id: mainId, title: '天工语义提炼：Demo', projectId: 'evolve-project-0001' },
    { id: normalId, title: '天工语义提炼：普通会话标题巧合', projectId: '', workspace: normalWs }
  ]);
  writeTranscriptLines(appDataDir, mainId, [
    { type: 'USER_INPUT', created_at: new Date(now - 60_000).toISOString(), content: '执行一轮天工语义提炼（/evolve）' },
    ...failSteps(now - 50_000)
  ]);
  writeTranscriptLines(appDataDir, subId, [
    { type: 'SYSTEM_MESSAGE', created_at: new Date(now - 40_000).toISOString(), content: `[Message] timestamp=x sender=${mainId} priority=MESSAGE_PRIORITY_HIGH content=请只读核实` },
    ...failSteps(now - 30_000)
  ]);
  writeTranscriptLines(appDataDir, normalId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20_000).toISOString(), content: '修一下构建' },
    ...failSteps(now - 15_000)
  ]);
  appendEvent(
    { id: 'ev-evo-sub', ts: now - 25_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: subId, target: 'Remove-Item', reason: '拦截' },
    { dataDir }
  );

  const res = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [mainId]: 'ws-e', [subId]: 'ws-e', [normalId]: 'ws-e' }
  });
  assert.equal(res.signalsByType.cmd_fail, 1, '仅普通会话的失败命令计入');
  assert.equal(res.signalsByType.gate_intercept, 0, '提炼子代理的门禁拦截不计入');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const convs = db.prepare('SELECT DISTINCT conversation_id AS c FROM friction_signals').all().map((r) => r.c);
    assert.deepEqual(convs, [normalId]);
  } finally {
    db.close();
  }
  const state = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(state.sessions[mainId].evolveExcluded, true);
  assert.equal(state.sessions[subId].evolveExcluded, true);
  assert.equal(state.sessions[normalId].evolveExcluded, false);
});

test('friction-collector: config.json 读不出时「天工演进」项目编号按读不到处理——属于项目的会话本轮不采、不缓存结论，配置恢复后照常排除', () => {
  const dataDir = makeTempDir('tg-fc-cfg-data-');
  const appDataDir = makeTempDir('tg-fc-cfg-app-');
  const now = Date.parse('2026-12-11T09:00:00Z');
  const mainId = 'aaaaaaaa-5555-2222-3333-444444444444';
  const subId = 'bbbbbbbb-5555-2222-3333-444444444444';
  const normalId = 'cccccccc-5555-2222-3333-444444444444';
  const failSteps = (base) => [
    { type: 'PLANNER_RESPONSE', created_at: new Date(base).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }] },
    { type: 'GENERIC', created_at: new Date(base + 1000).toISOString(), content: "Command exited with code 1.\nCommand output:\nParserError: Missing type name after '['." }
  ];
  writeEvolveProjectFixture(dataDir, appDataDir, [
    { id: mainId, title: '天工语义提炼：Demo', projectId: 'evolve-project-0001' },
    { id: normalId, title: '修构建', projectId: '', workspace: makeTempDir('tg-fc-cfg-ws-') }
  ]);
  writeTranscriptLines(appDataDir, mainId, [
    { type: 'USER_INPUT', created_at: new Date(now - 60_000).toISOString(), content: '执行一轮天工语义提炼（/evolve）' },
    ...failSteps(now - 50_000)
  ]);
  writeTranscriptLines(appDataDir, subId, [
    { type: 'SYSTEM_MESSAGE', created_at: new Date(now - 40_000).toISOString(), content: `[Message] timestamp=x sender=${mainId} priority=MESSAGE_PRIORITY_HIGH content=请只读核实` },
    ...failSteps(now - 30_000)
  ]);
  writeTranscriptLines(appDataDir, normalId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20_000).toISOString(), content: '修一下构建' },
    ...failSteps(now - 15_000)
  ]);
  const cfgPath = join(resolveTiangongHomeForData(dataDir), 'config.json');
  const good = readFileSync(cfgPath);
  writeFileSync(cfgPath, Buffer.from(good.toString('utf8').replace(/\}\s*$/, ',}')));

  const workspaceByConversation = { [mainId]: 'ws-e', [subId]: 'ws-e', [normalId]: 'ws-e' };
  const r1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now, workspaceByConversation });
  assert.equal(r1.signalsByType.cmd_fail, 1, '只有不属于任何项目的普通会话被采集');
  const s1 = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(s1.sessions[mainId]?.evolveChecked === true, false, '判不了的会话不缓存「不是提炼会话」');
  assert.equal(s1.sessions[subId]?.evolveChecked === true, false);

  // 配置恢复：提炼会话及其子代理按项目排除，之前没采的失败命令不会回流
  writeFileSync(cfgPath, good);
  const r2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000, workspaceByConversation });
  assert.equal(r2.signalsByType.cmd_fail, 0);
  const s2 = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(s2.sessions[mainId].evolveExcluded, true);
  assert.equal(s2.sessions[subId].evolveExcluded, true);
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const convs = db.prepare('SELECT DISTINCT conversation_id AS c FROM friction_signals').all().map((r) => r.c);
    assert.deepEqual(convs, [normalId]);
  } finally {
    db.close();
  }
});

test('friction-collector: 缺失工作区归属的历史信号按 transcript 工作目录回填，失败会话限频重试', () => {
  const dataDir = makeTempDir('tg-fc-bf-data-');
  const appDataDir = makeTempDir('tg-fc-bf-app-');
  const wsRoot = makeTempDir('tg-fc-bf-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T10:00:00Z');
  const convKnown = 'dddddddd-1111-2222-3333-444444444444';
  const convUnknown = 'eeeeeeee-1111-2222-3333-444444444444';

  recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
  insertFrictionSignals([
    { uid: 'bf-1', ts: now - 3 * 24 * 3600_000, workspaceHash: '', conversationId: convKnown, signalType: 'gate_intercept', target: 'daily_review_before_commit', fingerprint: 'daily_review_before_commit' },
    { uid: 'bf-2', ts: now - 3 * 24 * 3600_000, workspaceHash: '', conversationId: convUnknown, signalType: 'gate_intercept', target: 'cold_start_breaker', fingerprint: 'cold_start_breaker' }
  ], { dataDir, now });

  const transcriptPath = writeTranscriptLines(appDataDir, convKnown, [
    { type: 'USER_INPUT', created_at: new Date(now - 4 * 24 * 3600_000).toISOString(), content: 'hi' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 4 * 24 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"', Cwd: `"${join(wsRoot, 'src').replace(/\\/g, '/')}"` } }]
    }
  ]);
  const oldTime = new Date(now - 4 * 24 * 3600_000);
  utimesSync(transcriptPath, oldTime, oldTime);

  const res = collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  assert.equal(res.backfilledWorkspaceSignals, 1);
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = new Map(db.prepare('SELECT uid, workspace_hash FROM friction_signals').all().map((r) => [r.uid, r.workspace_hash]));
    assert.equal(rows.get('bf-1'), wsHash, '子目录工作目录应归属到已登记的工作区根');
    assert.equal(rows.get('bf-2'), '', '无法推断的会话保持为空');
  } finally {
    db.close();
  }
  const state = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.ok(state.wsBackfillTried[convUnknown] > 0);

  const res2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000 });
  assert.equal(res2.backfilledWorkspaceSignals, 0, '6 小时内不重复尝试已失败的会话');
});

test('friction-collector: 回填不被最近 20 个不可解析会话饿死；首条消息超长的提炼子代理与窗口外提炼会话的门禁事件仍被排除', () => {
  const dataDir = makeTempDir('tg-fc-bf2-data-');
  const appDataDir = makeTempDir('tg-fc-bf2-app-');
  const wsRoot = makeTempDir('tg-fc-bf2-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T11:00:00Z');
  const uuid = (n) => `${String(n).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`;

  // 1) 20 个较新的无 transcript 会话 + 1 个较旧但可解析的会话
  recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
  const rows = [];
  for (let i = 1; i <= 20; i += 1) {
    rows.push({ uid: `nb-${i}`, ts: now - i * 60_000, workspaceHash: '', conversationId: uuid(i), signalType: 'gate_intercept', target: 'r', fingerprint: 'r' });
  }
  const oldConv = uuid(99);
  rows.push({ uid: 'nb-old', ts: now - 2 * 24 * 3600_000, workspaceHash: '', conversationId: oldConv, signalType: 'gate_intercept', target: 'r', fingerprint: 'r' });
  insertFrictionSignals(rows, { dataDir, now });
  const oldTranscript = writeTranscriptLines(appDataDir, oldConv, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 2 * 24 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"', Cwd: `"${wsRoot.replace(/\\/g, '/')}"` } }]
    }
  ]);
  const old = new Date(now - 2 * 24 * 3600_000);
  utimesSync(oldTranscript, old, old);

  // 2) 首条 SYSTEM_MESSAGE 超过 64KB 的提炼子代理 + mtime 在窗口外的提炼主会话（仅产生门禁事件）
  const mainId = 'ffffffff-1111-2222-3333-444444444444';
  const subId = 'ffffffff-5555-6666-7777-888888888888';
  writeEvolveProjectFixture(dataDir, appDataDir, [{ id: mainId, title: 'x', projectId: 'evolve-project-0001' }]);
  const mainTranscript = writeTranscriptLines(appDataDir, mainId, [
    { type: 'USER_INPUT', created_at: new Date(now - 3 * 24 * 3600_000).toISOString(), content: '执行一轮天工语义提炼（/evolve）' }
  ]);
  utimesSync(mainTranscript, old, old);
  writeTranscriptLines(appDataDir, subId, [
    { type: 'SYSTEM_MESSAGE', created_at: new Date(now - 30_000).toISOString(), content: `[Message] timestamp=x sender=${mainId} priority=HIGH content=${'聚类'.repeat(40_000)}` },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 20_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }]
    },
    { type: 'GENERIC', created_at: new Date(now - 19_000).toISOString(), content: "Command exited with code 1.\nParserError: Missing type name after '['." }
  ]);
  appendEvent(
    { id: 'ev-evo-main', ts: now - 10_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: mainId, target: 'x', reason: 'y' },
    { dataDir }
  );

  const run1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now, workspaceByConversation: { [subId]: wsHash } });
  assert.equal(run1.signalsByType.cmd_fail, 0, '首条消息超长的提炼子代理仍应被识别并排除');
  assert.equal(run1.signalsByType.gate_intercept, 0, '窗口外提炼会话的门禁事件也应被排除');
  assert.equal(run1.backfilledWorkspaceSignals, 0, '首轮只尝试最近 20 个不可解析会话');

  const run2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000 });
  assert.equal(run2.backfilledWorkspaceSignals, 1, '冷却中的会话跳过后，第 21 个可解析会话得以回填');
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    assert.equal(db.prepare("SELECT workspace_hash AS w FROM friction_signals WHERE uid = 'nb-old'").get().w, wsHash);
  } finally {
    db.close();
  }
});

// =============================================================================
// W1R2-15：会话摘要里暂时查不到时不把「不是提炼会话」永久缓存
// =============================================================================

const W1R2_15_EVOLVE_PID = 'evolve-project-0015';
const failStepsAt = (base) => [
  { type: 'PLANNER_RESPONSE', created_at: new Date(base).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }] },
  { type: 'GENERIC', created_at: new Date(base + 1000).toISOString(), content: "Command exited with code 1.\nCommand output:\nParserError: Missing type name after '['." }
];

function appendTranscriptLines(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeFileSync(filePath, readFileSync(filePath, 'utf8') + entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

function signalsByConversation(dataDir) {
  const db = openEvolutionDb({ dataDir, readOnly: true });
  if (!db) return {};
  try {
    const out = {};
    for (const r of db.prepare('SELECT conversation_id AS c, signal_type AS t, COUNT(*) AS n FROM friction_signals GROUP BY conversation_id, signal_type').all()) {
      out[`${r.c}:${r.t}`] = r.n;
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * 提炼会话 evo 与普通会话 normal 各有一次失败命令；first 决定第一轮采集时会话库的样子，之后补上正确的所属项目再采一轮
 */
function runLateSummaryScenario(first) {
  const dataDir = makeTempDir('tg-fc-late-data-');
  const appDataDir = makeTempDir('tg-fc-late-app-');
  const wsRoot = makeTempDir('tg-fc-late-ws-');
  const now = Date.parse('2026-12-12T10:00:00Z');
  const evo = 'aaaaaaaa-1515-2222-3333-444444444444';
  const normal = 'bbbbbbbb-1515-2222-3333-444444444444';
  updateTiangongConfig({ evolve: { projectId: W1R2_15_EVOLVE_PID } }, resolveTiangongHomeForData(dataDir));
  if (first === 'late_row') writeSummaryRows(appDataDir, [{ id: normal, workspace: wsRoot }]);
  if (first === 'empty_project') writeSummaryRows(appDataDir, [{ id: evo, projectId: '' }, { id: normal, workspace: wsRoot }]);
  if (first === 'db_unreadable') {
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(join(appDataDir, 'conversation_summaries.db'), 'not a sqlite database', 'utf8');
  }
  writeTranscriptLines(appDataDir, evo, [{ type: 'USER_INPUT', created_at: new Date(now - 60_000).toISOString(), content: '执行一轮天工语义提炼（/evolve）' }, ...failStepsAt(now - 50_000)]);
  writeTranscriptLines(appDataDir, normal, [{ type: 'USER_INPUT', created_at: new Date(now - 60_000).toISOString(), content: '修一下构建' }, ...failStepsAt(now - 40_000)]);
  appendEvent({ id: 'ev-late-evo', ts: now - 30_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: evo, target: 'Remove-Item', reason: '拦截' }, { dataDir });
  const wsMap = { [evo]: 'ws-late', [normal]: 'ws-late' };

  const r1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now, workspaceByConversation: wsMap });
  const s1 = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  // 摘要补上正确的所属项目（会话库恢复可读），提炼会话又失败一次，再采一轮
  if (first === 'db_unreadable') rmSync(join(appDataDir, 'conversation_summaries.db'), { force: true });
  writeSummaryRows(appDataDir, [{ id: evo, projectId: W1R2_15_EVOLVE_PID }, { id: normal, workspace: wsRoot }]);
  appendTranscriptLines(appDataDir, evo, failStepsAt(now + 60_000));
  const r2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 120_000, workspaceByConversation: wsMap });
  const s2 = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  return { dataDir, evo, normal, r1, r2, s1, s2, signals: signalsByConversation(dataDir) };
}

for (const [first, label] of [
  ['late_row', '摘要行晚到（第一轮会话库里还没有提炼会话这一行）'],
  ['db_unreadable', '会话库暂时读不到（第一轮会话库文件读不出）'],
  ['empty_project', '所属项目为空（第一轮提炼会话那一行的 project_id 还是空的）']
]) {
  test(`W1R2-15 ${label}：本轮不扫描、不推进游标、不缓存「不是提炼会话」，门禁事件暂存；补上所属项目后提炼会话按项目排除，暂存的门禁事件丢弃`, () => {
    const { evo, normal, r1, r2, s1, s2, signals } = runLateSummaryScenario(first);
    // 第一轮：提炼会话判不了，失败命令不采；普通会话照常采（会话库读不到时普通会话同样判不了，等下一轮）
    assert.equal(s1.sessions[evo]?.evolveChecked === true, false, '判不了时不缓存结论');
    assert.ok(s1.sessions[evo]?.evolvePending?.checks >= 1, '记下复查进度');
    assert.equal(s1.sessions[evo]?.offset || 0, 0, '不推进游标');
    assert.equal(r1.signalsByType.gate_intercept, 0, '判不了归属的门禁事件本轮不计入');
    assert.equal((s1.deferredEvents || []).some((sig) => sig.conversationId === evo), true, '门禁事件暂存在采集状态里');
    assert.equal(r1.deferredEvents, 1);
    // 第二轮：所属项目已补上，提炼会话按项目排除
    assert.equal(s2.sessions[evo].evolveChecked, true);
    assert.equal(s2.sessions[evo].evolveExcluded, true, '补上所属项目后判为提炼会话');
    assert.equal(s2.sessions[evo].evolvePending, null);
    assert.equal(signals[`${evo}:cmd_fail`] || 0, 0, '提炼会话的失败命令一条都不进线索库');
    assert.equal(signals[`${evo}:gate_intercept`] || 0, 0, '暂存的提炼会话门禁事件丢弃');
    assert.equal((s2.deferredEvents || []).length, 0, '暂存清空');
    assert.equal(signals[`${normal}:cmd_fail`], 1, '普通会话的失败命令照常采集（只采一次）');
    assert.equal(s2.sessions[normal].evolveExcluded, false);
    assert.equal(r2.deferredEvents, 0);
  });
}

test('W1R2-15 / W1R3-16 复查上限：半小时、6 轮后补采到待判区，不丢命令和门禁；工作区明确不在天工目录的顶层会话不等', () => {
  const dataDir = makeTempDir('tg-fc-limit-data-');
  const appDataDir = makeTempDir('tg-fc-limit-app-');
  const wsRoot = makeTempDir('tg-fc-limit-ws-');
  const t0 = Date.parse('2026-12-12T11:00:00Z');
  const ghost = 'cccccccc-1515-2222-3333-444444444444';
  const normal = 'dddddddd-1515-2222-3333-444444444444';
  updateTiangongConfig({ evolve: { projectId: W1R2_15_EVOLVE_PID } }, resolveTiangongHomeForData(dataDir));
  writeSummaryRows(appDataDir, [{ id: normal, workspace: wsRoot }]);
  writeTranscriptLines(appDataDir, ghost, [{ type: 'USER_INPUT', created_at: new Date(t0 - 60_000).toISOString(), content: '修一下' }, ...failStepsAt(t0 - 50_000)]);
  writeTranscriptLines(appDataDir, normal, [{ type: 'USER_INPUT', created_at: new Date(t0 - 60_000).toISOString(), content: '修一下' }, ...failStepsAt(t0 - 40_000)]);
  appendEvent({ id: 'ev-ghost', ts: t0 - 30_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: ghost, target: 'Remove-Item', reason: '拦截' }, { dataDir });

  const first = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0, windowMs: 7 * 24 * 3600_000 });
  assert.equal(first.signalsByType.cmd_fail, 1, '工作区明确不在天工目录的普通会话第一轮就采');
  // Sidecar 每 5 分钟采集一次：前几轮一直判不了
  let last = first;
  for (let i = 1; i <= 4; i += 1) {
    last = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + i * 5 * 60_000, windowMs: 7 * 24 * 3600_000 });
    assert.equal(last.signalsByType.cmd_fail, 0, `第 ${i + 1} 轮仍在等摘要`);
    assert.equal(last.signalsByType.gate_intercept, 0);
  }
  const mid = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(mid.sessions[ghost].evolveChecked, false);
  assert.equal(mid.sessions[ghost].evolvePending.reason, 'summary_gap');
  // 达到 6 轮且满半小时：失败命令与门禁事件均已补采到待判区，尚不进入正式统计。
  last = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + 31 * 60_000, windowMs: 7 * 24 * 3600_000 });
  assert.equal(last.heldSignals, 2);
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const signals = db.prepare('SELECT signal_json FROM evolve_pending_signals WHERE conversation_id = ?').all(ghost);
    assert.deepEqual(signals.map((s) => JSON.parse(s.signal_json).signalType).sort(), ['cmd_fail', 'gate_intercept']);
  } finally {
    db.close();
  }
  const done = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(done.sessions[ghost].evolveChecked, false);
  assert.equal(done.sessions[ghost].evolveExcluded, false);
  assert.equal((done.deferredEvents || []).length, 0);
  writeSummaryRows(appDataDir, [{ id: normal, workspace: wsRoot }, { id: ghost, workspace: wsRoot }]);
  const confirmed = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + 36 * 60_000, windowMs: 7 * 24 * 3600_000 });
  assert.equal(confirmed.signalsByType.cmd_fail, 1);
  assert.equal(confirmed.signalsByType.gate_intercept, 1);
  assert.equal(confirmed.heldSignals, 0);
});

test('W1R2-15 同类：只在事件日志里出现、会话摘要里还没有的会话，门禁事件暂存到能判定；「天工演进」编号读不到时同样暂存，配置恢复后按项目丢弃', () => {
  const dataDir = makeTempDir('tg-fc-outside-data-');
  const appDataDir = makeTempDir('tg-fc-outside-app-');
  const now = Date.parse('2026-12-12T12:00:00Z');
  const evo = 'eeeeeeee-1515-2222-3333-444444444444';
  updateTiangongConfig({ evolve: { projectId: W1R2_15_EVOLVE_PID } }, resolveTiangongHomeForData(dataDir));
  writeSummaryRows(appDataDir, []);
  appendEvent({ id: 'ev-outside', ts: now - 10_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: evo, target: 'Remove-Item', reason: '拦截' }, { dataDir });
  const r1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  assert.equal(r1.signalsByType.gate_intercept, 0, '窗口外、摘要里还没有的会话：事件先暂存');
  assert.equal(r1.deferredEvents, 1);

  // config.json 损坏：属于某个项目的会话判不了，继续暂存（不设上限）
  writeSummaryRows(appDataDir, [{ id: evo, projectId: W1R2_15_EVOLVE_PID }]);
  const cfgPath = join(resolveTiangongHomeForData(dataDir), 'config.json');
  const good = readFileSync(cfgPath);
  writeFileSync(cfgPath, Buffer.from(good.toString('utf8').replace(/\}\s*$/, ',}')));
  for (let i = 1; i <= 8; i += 1) {
    const r = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + i * 10 * 60_000 });
    assert.equal(r.signalsByType.gate_intercept, 0, `配置读不出的第 ${i} 轮仍暂存`);
    assert.equal(r.deferredEvents, 1);
  }
  writeFileSync(cfgPath, good);
  const r3 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 2 * 3600_000 });
  assert.equal(r3.signalsByType.gate_intercept, 0, '配置恢复后按项目判为提炼会话，事件丢弃');
  assert.equal(r3.deferredEvents, 0);
  const st = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.deepEqual(st.evolvePendingOutside, {}, '复查记录清理');
  assert.equal(signalsByConversation(dataDir)[`${evo}:gate_intercept`] || 0, 0);
});

test('W1R2-15 暂存的门禁事件落盘前脱敏；旧采集状态里暂存的原文读入时再脱敏、下次落盘即清掉', () => {
  const dataDir = makeTempDir('tg-fc-defer-redact-data-');
  const appDataDir = makeTempDir('tg-fc-defer-redact-app-');
  const now = Date.parse('2026-12-12T13:00:00Z');
  const cid = 'ffffffff-1515-2222-3333-444444444444';
  updateTiangongConfig({ evolve: { projectId: W1R2_15_EVOLVE_PID } }, resolveTiangongHomeForData(dataDir));
  writeSummaryRows(appDataDir, []);
  const token = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const eventsPath = getEventsPath(dataDir);
  mkdirSync(dirname(eventsPath), { recursive: true });
  // 旧版本写下的原样事件行（目标与原因带令牌）
  writeFileSync(eventsPath, `${JSON.stringify({ id: 'ev-secret', ts: now - 5000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: cid, target: `curl -H "Authorization: Bearer ${token}"`, reason: `token ${token}` })}\n`, 'utf8');
  const r1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  assert.equal(r1.deferredEvents, 1);
  const statePath = getFrictionCollectorStatePath(dataDir);
  const raw = readFileSync(statePath, 'utf8');
  assert.equal(raw.includes(token), false, '采集状态里没有令牌原文');
  assert.equal(raw.includes(token.slice(0, 12)), false, '也没有令牌残片');

  // 旧采集状态里暂存的事件带原文（手工改过或旧版本写下）：读入即脱敏，下一次落盘清掉
  const st = JSON.parse(raw);
  st.deferredEvents[0].payload.reason = `token ${token}`;
  writeFileSync(statePath, JSON.stringify(st), 'utf8');
  const r2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000 });
  assert.equal(r2.deferredEvents, 1);
  assert.equal(readFileSync(statePath, 'utf8').includes(token.slice(0, 12)), false);
});

// =============================================================================
// W1R2-37（承接第 7 组）：兜底补记把天工登记的工作区作为已知工作区
// =============================================================================

test('W1R2-37 兜底补记按天工登记的工作区判断去向：写进另一个已登记工作区时去向待定并挂在该工作区上；worktree 会话写进主仓库算本工作区', () => {
  const dataDir = makeTempDir('tg-fc-known-ws-');
  // 合成的工作区路径（不在系统临时目录下：那里的写入按会话草稿处理、不算写入），只用于登记与判断，不创建
  const base = process.platform === 'win32' ? 'D:/demo-known' : '/demo-known';
  const wsA = `${base}/repo-a`;
  const wsB = `${base}/repo-b`;
  const hashA = computeWorkspaceHash(wsA, { requireExists: false });
  const hashB = computeWorkspaceHash(wsB, { requireExists: false });
  const now = Date.parse('2026-12-12T14:00:00Z');
  assert.equal(recordWorkspaceMeta(hashA, { workspaceRoot: wsA, dataDir, now }), true);
  assert.equal(recordWorkspaceMeta(hashB, { workspaceRoot: wsB, dataDir, now }), true);

  // 会话在 repo-a，本轮把内容写进了 repo-b 的文档
  const res = createFallbackMemoryProposals([{
    signalType: 'memory_intent', conversationId: 'conv-known-1', workspaceHash: hashA, ts: now,
    payload: { saved: false, quote: '记一下：发布前先跑冒烟测试', writes: [`${wsB}/docs/notes.md`] }
  }], { dataDir, skipIfLocked: false, now, resolveWorkspaceRoot: () => wsA });
  assert.equal(res.created, 1);
  const pending = listInboxProposals({ dataDir }).find((p) => p.dedupeKey === `memory_intent:conv-known-1:${now}`);
  assert.ok(pending, '提案已入库');
  assert.equal(pending.evidence.routePending, true, '写进另一个已登记工作区：去向待定');
  assert.deepEqual(pending.evidence.candidateWorkspaces.map((c) => c.workspaceHash), [hashB], '候选工作区是 repo-b');
  assert.equal(pending.workspaceHash, hashB, '只有一个候选时提案挂在该工作区上');
  assert.equal(pending.evidence.sourceWorkspaceHash, hashA, '记着来源工作区');
  assert.equal(pending.targetKind, 'memory_global');

  // worktree 会话：会话记录的根目录是 worktree，哈希与主仓库相同（已登记），写进主仓库算本工作区
  const worktree = `${base}/repo-a-wt`;
  const res2 = createFallbackMemoryProposals([{
    signalType: 'memory_intent', conversationId: 'conv-known-2', workspaceHash: hashA, ts: now + 1000,
    payload: { saved: false, quote: '记一下：这个仓库的发布脚本在 scripts 下', writes: [`${wsA}/docs/release.md`] }
  }], { dataDir, skipIfLocked: false, now: now + 1000, resolveWorkspaceRoot: () => worktree });
  assert.equal(res2.created, 1);
  const inside = listInboxProposals({ dataDir }).find((p) => p.dedupeKey === `memory_intent:conv-known-2:${now + 1000}`);
  assert.equal(inside.targetKind, 'memory_private', '写进同一哈希的主仓库：本工作区项目记忆');
  assert.equal(inside.workspaceHash, hashA);
  assert.equal(inside.evidence.routePending, undefined);
});
