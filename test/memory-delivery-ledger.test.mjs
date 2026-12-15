/**
 * 天工（TianGong）送达即记账（§6.6）与 W1a 遗留缺口修复的单元测试
 * - 送达线索归并为证据账本、派工补注与 memory_get 的会话编号回填、全局送达索引
 * - 触发器按类别替换（保留精确指纹与证据）、复核日期、自动记忆开关管住兜底补记、rule_patch 不可达、迁移进入 T2
 * - 全部使用独立临时目录，不读写本机真实天工目录与插件数据目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dispatchBatches, readGroups } from './helpers/memory-delivery-fixture.mjs';
import { buildStepMetadataBlob, pbBytes } from './helpers/protobuf-fixture.mjs';
import { DISPATCH_BRIEF_HEADER } from '../src/core/memory-delivery-format.mjs';
import { prepareDeliveryRecovery } from '../src/core/delivery-recovery.mjs';
import { computeSignalUid } from '../src/core/friction-log.mjs';
import { getSwarmChildren } from '../src/core/antigravity-db.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { GLOBAL_MEMORY_INDEX_KEY, MEMORY_REVIEW_DAYS } from '../src/core/evolution-contract.mjs';
import {
  dispatchCandidateKey,
  backfillDispatchBriefConversations,
  consumeMemoryFeedbackSignals,
  createInboxProposal,
  insertFrictionSignals,
  listInboxProposals,
  listMemoryEvents,
  listProjectMemories,
  mergeTriggerUpdate,
  openEvolutionDb,
  recordMemoryEvents,
  readMemoryIndex,
  rebuildAllMemoryIndexes,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { MEMORY_ROUTE_KINDS, inferRouteKind, routeMemory } from '../src/core/memory-routing.mjs';
import { getMemories, saveMemory, updateMemory } from '../src/core/memory-service.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const DAY_MS = 24 * 3600 * 1000;
const tempDirs = [];

function makeEnv(prefix = 'tg-ledger-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'agy');
  const ws = join(base, 'Demo Repo');
  for (const d of [dataDir, appDataDir, ws]) mkdirSync(d, { recursive: true });
  return { base, dataDir, appDataDir, ws, wsHash: workspaceHash(ws) };
}

function writeTranscript(appDataDir, convId, entries, { full = false, mtime } = {}) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', full ? 'transcript_full.jsonl' : 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  if (mtime) utimesSync(filePath, new Date(mtime), new Date(mtime));
  return filePath;
}

// A1 的旧判独立冻结。原始步骤有微秒，AG 普通与完整转录仍各自截到秒。
const epoch = Date.parse('2026-06-01T00:00:00Z');
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const session = n => `a1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function replayEnv() {
  const env = makeEnv('tg-delivery-replay-');
  const ctx = { dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceByConversation: {},
    now: epoch + 25 * 3600_000, windowMs: 26 * 3600_000, maxSessions: 100 };
  const memories = new Map();
  function memory(number, hash = env.wsHash) {
    if (!memories.has(number)) {
      const m = upsertProjectMemory({ scope: 'project_private', workspaceHash: hash, memoryType: 'lesson',
        title: '回放条目' + number, guidance: '回放内容' + number, tier: 'T2' }, { dataDir: ctx.dataDir, now: epoch - 1 });
      assert.ok(m.id > 0);
      memories.set(number, m.id);
    }
    return memories.get(number);
  }
  const events = () => [...memories.values()].flatMap(id => listMemoryEvents(id, ctx))
    .filter(e => e.channel === 'dispatch_brief' || e.channel === 'memory_get').sort((a, b) => a.id - b.id);
  function collect() {
    const result = collectFrictionSignalsOnce(ctx);
    assert.equal(result.skipped, false);
    assert.ok(result.deliveryBackfill);
    return result.deliveryBackfill;
  }
  function repeat(previous) {
    assert.deepEqual(collect(), { memoryGet: 0, dispatchBrief: 0 });
    assert.deepEqual(events(), previous, '重复采集不得改变原件、归属或回执');
  }
  return { ...env, ctx, memory, events, collect, repeat };
}

function seedOpening(f, b, child) {
  const base = epoch + b.second * 1000;
  const start = base + (b.startMs ?? b.transcriptSec * 1000);
  const ids = (b.openingIds ?? b.ids).map(id => f.memory(id));
  const task = `核对任务 #${f.memory(b.ids[0])}\n\n${DISPATCH_BRIEF_HEADER}\n` +
    ids.map(id => `- #${id} [lesson] 回放条目`).join('\n');
  for (const full of [false, true]) {
    const truncated = b.truncated || (!full && !b.plainVisible);
    const text = b.bodyOnly ? `正文引用 #${ids[0]}` : task;
    const rows = [b.sender ? `sender=${b.sender}` : '系统消息', truncated ? '截断' : text + '\n</SYSTEM_MESSAGE>']
      .map((content, step_index) => ({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', step_index,
        created_at: b.explicitMs ? new Date(start).toISOString() : iso(start), content }));
    if (truncated) rows[1].truncated_fields = ['content'];
    if (b.bodyOnly) rows.push({ ...rows[1], step_index: 2, content: task + '\n</SYSTEM_MESSAGE>' });
    writeTranscript(f.appDataDir, child, rows, { full, mtime: f.ctx.now });
  }
  if (!b.raw) return;
  const dir = join(f.appDataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, child + '.db'));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
    const insert = db.prepare('INSERT INTO steps VALUES (?,101,3,?,?)');
    const copy = b.rawConflict ? task.replace(/- #\d+ /, '- #99999 ') : task;
    const payload = pbBytes(114, Buffer.concat([
      pbBytes(1, task), pbBytes(2, pbBytes(10, pbBytes(1, task))), pbBytes(4, pbBytes(4, copy))
    ]));
    insert.run(0, buildStepMetadataBlob({ createdMs: base + b.firstUs / 1000, completedMs: base + 2000 }), null);
    insert.run(1, buildStepMetadataBlob(base + b.openingUs / 1000), payload);
  } finally { db.close(); }
}

function seedDispatch(f, batches) {
  const db = new DatabaseSync(join(f.appDataDir, 'conversation_summaries.db'));
  const signals = [];
  try {
    db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT,
      agent_name TEXT, last_modified_time TEXT, workspace_uris TEXT, project_id TEXT)`);
    const insert = db.prepare('INSERT OR IGNORE INTO conversation_summaries VALUES (?,?,?,?,?,?)');
    for (const b of batches) {
      const base = epoch + b.second * 1000, ts = base + b.dispatchMs;
      const parent = session(10000 + b.parent), name = 'worker-' + b.name;
      const ids = b.ids.map(id => f.memory(id));
      const hash = b.hasWorkspace ? f.wsHash : '', uri = hash ? pathToFileURL(f.ws).href : '';
      const project = hash ? 'project' : 'outside-of-project';
      insert.run(parent, '', '', iso(f.ctx.now), uri, project);
      for (const child of b.children) {
        insert.run(child, parent, name, iso(ts + 5000), b.cross ? pathToFileURL(f.base).href : uri, project);
        seedOpening(f, b, child);
      }
      signals.push({ uid: 'dispatch-' + b.batch, ts, conversationId: '', workspaceHash: hash,
        signalType: 'memory_delivery', target: 'dispatch_brief', fingerprint: 'batch-' + b.batch,
        payload: { channel: 'dispatch_brief', ids, isSubsession: true, parentConversationId: parent, workerName: name } });
    }
  } finally { db.close(); }
  for (const b of batches) {
    const workers = getSwarmChildren(session(10000 + b.parent), f.ctx).allWorkers.filter(w => w.agentName === 'worker-' + b.name);
    const children = batches.filter(x => x.parent === b.parent && x.name === b.name).flatMap(x => x.children);
    assert.deepEqual(workers.map(w => w.conversationId).sort(), children.sort(), `派工 ${b.batch} 候选`);
  }
  assert.equal(insertFrictionSignals(signals, f.ctx).inserted, signals.length);
  const result = consumeMemoryFeedbackSignals(f.ctx);
  assert.equal(result.processedDeliveries, batches.length);
  assert.equal(result.deliveryEvents, batches.reduce((sum, b) => sum + b.ids.length, 0));
  assert.ok(f.events().every(e => e.eventType === 'delivered' && !e.conversationId));
}

function checkBatch(f, rows, b, owner) {
  const label = `派工 ${b.batch}：${b.reason}`;
  const batch = rows.filter(e => e.ts === epoch + b.second * 1000 + b.dispatchMs && e.parentConversationId === session(10000 + b.parent));
  assert.deepEqual(batch.map(e => e.memoryId), b.ids.map(id => f.memory(id)), label);
  for (const e of batch) {
    assert.equal(e.conversationId, owner, label);
    assert.equal(e.detail.workerName, 'worker-' + b.name, label);
    const pending = (b.waiting ?? (b.expected === '待判' ? b.children : [])).map(dispatchCandidateKey).sort();
    assert.deepEqual(e.detail.pendingWorkers || [], pending, label);
    if (pending.length) assert.ok(e.detail.dispatchPending, label);
    const start = b.raw ? b.firstUs / 1000 : b.startMs ?? b.transcriptSec * 1000;
    assert.equal(e.detail.workerStartedMs ?? null, owner ? epoch + b.second * 1000 + start : null, label);
    if (owner) {
      assert.equal(e.detail.workerStartPrecision, b.raw || b.explicitMs || start % 1000 ? 'exact' : 'second');
      assert.equal(e.detail.workerStartSource, b.raw ? 'steps.created' : 'transcript');
    }
  }
}

test('A2 派工差异：31 批逐条核验，恢复 141 条漏认，不改变 63 条正确归属', () => {
  const f = replayEnv();
  const batches = dispatchBatches.map(b => ({ ...b, raw: true, children: [session(b.batch)] }));
  seedDispatch(f, batches);
  assert.equal(f.collect().dispatchBrief, 204);
  const rows = f.events();
  assert.equal(rows.length, 204);
  const gaps = [], disproved = [];
  for (const b of batches) {
    assert.ok(b.firstUs > b.dispatchMs * 1000 && b.openingUs >= b.firstUs, b.reason);
    assert.equal(Math.floor(b.firstUs / 1e6), b.transcriptSec);
    assert.equal(b.expected, '唯一确认');
    checkBatch(f, rows, b, b.children[0]);
    if (!b.oldAssigned && b.expected === '唯一确认') gaps.push(b.batch);
    for (const id of b.missed) if (b.ids.includes(id)) disproved.push([b.batch, id]);
  }
  assert.equal(batches.filter(b => gaps.includes(b.batch)).reduce((n, b) => n + b.ids.length, 0), 141);
  assert.deepEqual(gaps, [1,2,5,7,8,9,10,11,15,16,17,19,20,21,22,23,24,25,26,27,30,31]);
  assert.deepEqual(disproved, [[5,5], [5,5], [11,11], [25,1]]);
  f.repeat(rows);
});

test('A2 派工对照：同秒多解须待判，旧版在整秒边界随候选顺序认领', () => {
  const f = replayEnv(), template = dispatchBatches.find(b => b.batch === 5);
  const cases = [
    { reason: '只将转录首时替换为原始创建毫秒', startMs: Math.floor(template.firstUs / 1000), old: '甲', expected: '甲' },
    { reason: '同秒双候选无法排除任何一个', pair: true, old: '', expected: '待判' },
    { reason: '整秒边界双候选不应选甲', pair: true, dispatchMs: 0, old: '甲', expected: '待判' },
    { reason: '逆序不应改选乙', pair: true, dispatchMs: 0, reverse: true, old: '乙', expected: '待判' },
    { reason: '相邻前一秒不与本批重叠', startMs: -1000, old: '', expected: '' },
    { reason: '精确首时早 1 毫秒也不能按截秒放宽', startMs: template.dispatchMs - 1, old: '', expected: '' }
  ].map((sample, i) => {
    const a = session(i * 2 + 1), b = session(i * 2 + 2);
    return { ...template, ...sample, batch: i + 1, parent: i + 1, second: 10 + i * 10,
      children: sample.pair ? (sample.reverse ? [b, a] : [a, b]) : [a] };
  });
  seedDispatch(f, cases);
  assert.equal(f.collect().dispatchBrief, 7);
  const rows = f.events();
  assert.equal(rows.length, 42);
  for (const sample of cases) checkBatch(f, rows, sample, sample.expected === '甲' ? sample.children[0] : '');
  assert.deepEqual(cases.filter(c => c.old !== c.expected).map(c => c.batch), [2, 3, 4]);
  f.repeat(rows);
});

test('A2 派工取证：精度、作用域、父链、重复编号、错位正文和残缺证据', () => {
  const f = replayEnv(), template = dispatchBatches[4];
  const cases = [
    { reason: '只有截秒转录，但完整段和候选唯一', expected: '确认' },
    { reason: '显式 .000 不放宽', explicitMs: true, expected: '' },
    { reason: '原始时间早 1 毫秒', raw: true, firstUs: 327000, expected: '' },
    { reason: '原始三份编号不一致', raw: true, rawConflict: true },
    { reason: '两份转录都截断', truncated: true },
    { reason: '编号只在正文和后续消息出现', bodyOnly: true },
    { reason: '只看到首条编号', openingIds: [1] },
    { reason: '编号重复', openingIds: [1, 1] },
    { reason: '编号相同但子工作区不同', cross: true, expected: '' },
    { reason: '发送者与摘要父链冲突', sender: session(9999) },
    { reason: '转录截断但原始三份完整', truncated: true, raw: true, expected: '确认' },
    { reason: '同一集合顺序不同', openingIds: [...template.ids].reverse(), expected: '确认' }
  ].map((c, i) => ({ ...template, expected: '待判', ...c, parent: i + 1, batch: i + 1, children: [session(i + 1)] }));
  seedDispatch(f, cases);
  assert.equal(f.collect().dispatchBrief, 21);
  const rows = f.events();
  for (const c of cases) checkBatch(f, rows, c, c.expected === '确认' ? c.children[0] : '');
  f.repeat(rows);
  const late = { ...cases[4], truncated: false, expected: '确认' };
  seedOpening(f, late, late.children[0]);
  assert.equal(f.collect().dispatchBrief, 7);
  checkBatch(f, f.events(), late, late.children[0]);
  f.repeat(f.events());
});

test('A2 同秒同名跨批：同一成员不占两批，编号不同可分辨，同毫秒重复派工不合并认领', () => {
  const f = replayEnv(), b = dispatchBatches[4];
  const batches = [
    { parent: 1, dispatchMs: 100, ids: [1], children: [session(1)] },
    { parent: 1, dispatchMs: 200, ids: [1], children: [] },
    { parent: 2, dispatchMs: 100, ids: [1], children: [session(2)] },
    { parent: 2, dispatchMs: 200, ids: [2], children: [session(3)] },
    { parent: 3, dispatchMs: 100, ids: [1], children: [session(4)] },
    { parent: 3, dispatchMs: 100, ids: [1], children: [] }
  ].map((c, i) => ({ ...b, ...c, batch: i + 1 }));
  seedDispatch(f, batches);
  assert.equal(f.collect().dispatchBrief, 2);
  const rows = f.events();
  for (const row of rows) {
    if (row.parentConversationId === session(10002)) {
      assert.equal(row.conversationId, row.memoryId === f.memory(1) ? session(2) : session(3));
    } else {
      assert.equal(row.conversationId, '');
      assert.deepEqual(row.detail.pendingWorkers, [dispatchCandidateKey(session(row.parentConversationId === session(10001) ? 1 : 4))]);
    }
  }
  f.repeat(rows);
});

test('A2 待判候选暂时消失不等于被排除，精确证据补齐后只认领一次', () => {
  const f = replayEnv(), [a, b] = [session(1), session(2)];
  const batch = { ...dispatchBatches[4], children: [a, b], expected: '待判' };
  seedDispatch(f, [batch]);
  assert.equal(f.collect().dispatchBrief, 0);
  const rows = f.events();
  checkBatch(f, rows, batch, '');
  const db = new DatabaseSync(join(f.appDataDir, 'conversation_summaries.db'));
  try {
    db.prepare("UPDATE conversation_summaries SET agent_name='' WHERE conversation_id=?").run(a);
    assert.equal(f.collect().dispatchBrief, 0);
    checkBatch(f, f.events(), batch, '');
    db.prepare('UPDATE conversation_summaries SET agent_name=? WHERE conversation_id=?').run('worker-' + batch.name, a);
  } finally { db.close(); }
  seedOpening(f, { ...batch, startMs: batch.dispatchMs - 1 }, a);
  assert.equal(f.collect().dispatchBrief, batch.ids.length);
  checkBatch(f, f.events(), { ...batch, expected: '确认' }, b);
  f.repeat(f.events());
});

test('A2 迟到条目无实送证明，不继承已核实的同批归属，也不撤销原件', () => {
  const f = replayEnv(), child = session(1);
  const b = { ...dispatchBatches[4], ids: [1], children: [child], raw: true };
  seedDispatch(f, [b]);
  assert.equal(f.collect().dispatchBrief, 1);
  const [original] = f.events();
  assert.equal(insertFrictionSignals([{
    uid: 'late-entry', ts: original.ts, conversationId: '', workspaceHash: f.wsHash,
    signalType: 'memory_delivery', target: 'dispatch_brief', fingerprint: 'late',
    payload: { channel: 'dispatch_brief', ids: [f.memory(2)], isSubsession: true,
      parentConversationId: original.parentConversationId, workerName: original.detail.workerName }
  }], f.ctx).inserted, 1);
  assert.equal(consumeMemoryFeedbackSignals(f.ctx).deliveryEvents, 1);
  assert.equal(f.collect().dispatchBrief, 0);
  const [first, late] = f.events();
  assert.deepEqual(first, original);
  assert.equal(late.conversationId, '');
  assert.deepEqual(late.detail.pendingWorkers, [dispatchCandidateKey(child)]);
  f.repeat(f.events());
});

test('A2 派工写回中断整批回滚，无新增转录时可重试且只记一次', () => {
  const f = replayEnv(), child = session(1);
  const b = { ...dispatchBatches[4], raw: true, children: [child] };
  seedDispatch(f, [b]);
  const before = f.events();
  const db = openEvolutionDb(f.ctx);
  try {
    db.exec(`CREATE TRIGGER interrupt_dispatch BEFORE UPDATE OF conversation_id ON memory_events
      WHEN OLD.id = ${before[1].id} BEGIN SELECT RAISE(ABORT, '隔离测试中断'); END`);
    assert.equal(f.collect().dispatchBrief, 0);
    assert.deepEqual(f.events(), before);
    db.exec('DROP TRIGGER interrupt_dispatch');
  } finally { db.close(); }
  assert.equal(f.collect().dispatchBrief, b.ids.length);
  checkBatch(f, f.events(), b, child);
  f.repeat(f.events());
});

function readEntries(ids, requestMs, receiptMs, content, fields = {}) {
  return [
    { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(requestMs),
      tool_calls: [{ name: 'mcp_tiangong_tiangong_memory_get', args: { ids } }] },
    { type: 'GENERIC', status: 'DONE', created_at: iso(receiptMs), content, ...fields }
  ];
}

const receiptBody = ids => ids.map(id => `#${id} [lesson] 回放条目\n回放内容`).join('\n\n');

function deliver(f, ids, now) {
  const result = getMemories({ ids }, { dataDir: f.dataDir, now });
  assert.equal(result.ok, true);
  assert.deepEqual(result.items.map(item => item.id), ids);
}

// 原始调用编号仅在两条步骤的 Protobuf 内，转录只提供槽位、参数和整秒时钟。
function seedReadSteps(f, groups, options = {}) {
  const logs = new Map();
  const dir = join(f.appDataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  const batches = groups.map(g => {
    const cid = session(g.conversation), base = epoch + g.second * 1000;
    const root = join(f.base, 'repo-' + g.scope);
    mkdirSync(root, { recursive: true });
    const hash = workspaceHash(root);
    f.ctx.workspaceByConversation[cid] = hash;
    const ids = g.ids.map(id => f.memory(id, hash));
    const requestMs = base + Math.floor(g.request / 1000) * 1000;
    const headerMs = base + Math.floor(g.completed / 1000) * 1000;
    const headerTime = ms => iso(ms).replace('Z', '+00:00');
    const header = `Created At: ${headerTime(base)}
Completed At: ${headerTime(headerMs)}
`;
    const entries = logs.get(cid) || [], idx = entries.length;
    const [request, receipt] = readEntries(ids, requestMs, base, header + receiptBody(ids));
    const calls = Array.from({ length: g.callCount }, (_, slot) => slot === g.slot ? request.tool_calls[0] : { name: 'other', args: {} });
    const rawCall = (slot, bad = false) => Buffer.concat([
      pbBytes(1, `private-call-${g.group}-${bad ? 'wrong' : slot}`), pbBytes(2, calls[slot].name),
      pbBytes(3, JSON.stringify(calls[slot].args))
    ]);
    entries.push({ ...request, tool_calls: calls, step_index: idx });
    const db = new DatabaseSync(join(dir, cid + '.db'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (?,?,?,?,?)');
      insert.run(idx, 15, 3, buildStepMetadataBlob(base + g.request),
        pbBytes(20, Buffer.concat(calls.map((_, slot) => pbBytes(7, rawCall(slot))))));
      const order = calls.map((_, slot) => slot);
      if (options.reverse) order.reverse();
      for (const slot of order) {
        const reading = slot === g.slot, step_index = entries.length;
        const body = reading ? receiptBody(ids) : '其他工具完成';
        entries.push({ ...receipt, step_index, source: 'MODEL', content: header + body,
          ...(reading && g.truncated ? { truncated_fields: ['content'] } : {}) });
        const metadata = Buffer.concat([buildStepMetadataBlob({ createdMs: base + g.toolStart,
          finishedMs: base + g.finished, completedMs: options.noEnd ? null : base + g.completed }),
          pbBytes(4, rawCall(slot, options.mismatch && reading))]);
        const text = body + (reading && g.truncated ? '（完整）' : '') + (options.conflict ? '冲突' : '');
        insert.run(step_index, 132, options.failed ? 4 : 3, metadata, pbBytes(140, pbBytes(2, pbBytes(1, text))));
      }
    } finally { db.close(); }
    logs.set(cid, entries);
    deliver(f, ids, base + g.mcp);
    return { ...g, base, requestMs, cid, ids, hash };
  });
  for (const [cid, entries] of logs) {
    const full = entries.map(({ truncated_fields, ...entry }) => truncated_fields ? { ...entry, content: entry.content + '（完整）' } : entry);
    writeTranscript(f.appDataDir, cid, entries, { mtime: f.ctx.now });
    writeTranscript(f.appDataDir, cid, full, { mtime: f.ctx.now, full: true });
  }
  if (options.legacy) {
    // v0.25.5 的 MCP 账本尚无读取批号，不能借助新字段完成冻结验收。
    const db = openEvolutionDb(f.ctx);
    try { db.exec("UPDATE memory_events SET detail_json='{}' WHERE channel='memory_get' AND event_type='delivered'"); }
    finally { db.close(); }
  }
  return batches;
}

test('A4 升级前旧回执：备份后中断可恢复，无新增转录也能按原始调用认领，旧审计保留', () => {
  const f = replayEnv();
  const groups = seedReadSteps(f, readGroups, { legacy: true });
  const originals = f.events();
  const records = groups.flatMap(g => {
    const receiptUid = computeSignalUid({ ts: g.requestMs, conversationId: g.cid,
      signalType: 'memory_get_call', target: [g.base, g.slot, ...g.ids].join(',') });
    return g.ids.map(id => ({ memoryId: id, eventType: 'related', conversationId: g.cid,
      ts: g.base, channel: 'memory_get', workspaceHash: g.hash, detail: {
        source: 'memory_get_receipt', requestedMs: g.requestMs, receiptMs: g.base, receiptUid,
        confirmed: false, candidates: [] } }));
  });
  assert.equal(recordMemoryEvents(records, f.ctx).inserted, 17);
  const page = prepareDeliveryRecovery(f.ctx);
  assert.equal(page.ok, true, page.reason);
  assert.equal(page.calls.length, 17);
  const before = f.events();
  const db = openEvolutionDb(f.ctx);
  try {
    db.exec(`CREATE TRIGGER interrupt_read BEFORE UPDATE OF conversation_id ON memory_events
      WHEN OLD.id=${originals[1].id} BEGIN SELECT RAISE(ABORT, '中断读取回填'); END`);
    const interrupted = collectFrictionSignalsOnce(f.ctx);
    assert.equal(interrupted.reason, 'receipt_retry');
    assert.deepEqual(f.events(), before);
    db.exec('DROP TRIGGER interrupt_read');
  } finally { db.close(); }
  assert.equal(prepareDeliveryRecovery(f.ctx).raw, page.raw);
  assert.equal(f.collect().memoryGet, 17);
  const after = f.events();
  assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
  assert.equal(after.filter(r => r.detail.recoveredRead && r.conversationId).length, 17);
  assert.equal(after.filter(r => r.detail.source === 'receipt_history' && r.detail.recoveredDelivery).length, 17);
  assert.equal(prepareDeliveryRecovery(f.ctx).done, true);
  f.repeat(after);
});

test('A4 历史有实返但原件多解，重读不能丢掉历史标志或新增守住', () => {
  const f = replayEnv(), [g] = seedReadSteps(f, [readGroups[0]], { legacy: true });
  deliver(f, g.ids, g.base + g.mcp - 1);
  const receiptUid = computeSignalUid({ ts: g.requestMs, conversationId: g.cid,
    signalType: 'memory_get_call', target: [g.base, g.slot, ...g.ids].join(',') });
  assert.equal(recordMemoryEvents([{ memoryId: g.ids[0], eventType: 'related', conversationId: g.cid,
    ts: g.base, channel: 'memory_get', workspaceHash: g.hash, detail: {
      source: 'memory_get_receipt', requestedMs: g.requestMs, receiptMs: g.base, receiptUid,
      confirmed: false, candidates: [] } }], f.ctx).inserted, 1);
  assert.equal(f.collect().memoryGet, 0);
  const after = f.events();
  assert.equal(after.at(-1).detail.recoveredRead, true);
  assert.equal(after.at(-1).detail.confirmed, true);
  rmSync(join(f.dataDir, 'friction-collector-state.json'));
  f.repeat(after);
});

test('A3 全文差异：11 组 17 条由未确认到唯一认领，原始时钟和编号逐条相符', () => {
  const f = replayEnv(), groups = seedReadSteps(f, readGroups, { legacy: true });
  const originals = f.events();
  assert.equal(originals.length, 17);
  assert.equal(f.collect().memoryGet, 17);
  const rows = f.events();
  assert.deepEqual(rows.map(e => e.id), originals.map(e => e.id));
  assert.equal(new Set(rows.map(r => r.detail.receiptUid)).size, 11);
  for (const g of groups) {
    const label = `读取 ${g.group}：${g.reason}`;
    assert.ok(g.request <= g.toolStart && g.toolStart <= g.finished && g.finished < g.mcp && g.mcp <= g.completed, label);
    const candidates = originals.filter(e => e.workspaceHash === g.hash && !e.conversationId &&
      e.ts >= g.base + g.toolStart && e.ts <= g.base + g.completed && g.ids.includes(e.memoryId));
    assert.deepEqual(candidates.map(e => [e.memoryId, e.ts]), g.ids.map(id => [id, g.base + g.mcp]), label);
    const proofs = rows.filter(e => e.ts === g.base + g.mcp && e.conversationId === g.cid);
    assert.deepEqual(proofs.map(e => e.memoryId), g.ids, label);
    assert.equal(new Set(proofs.map(e => e.detail.receiptUid)).size, 1, label);
    for (const e of proofs) {
      assert.equal(e.workspaceHash, g.hash, label);
      assert.equal(e.detail.requestedMs, g.base + g.request, label);
      assert.equal(e.detail.toolStartedMs, g.base + g.toolStart, label);
      assert.equal(e.detail.receiptMs, g.base + g.completed, label);
      assert.equal(e.detail.receiptSource, 'steps.completed', label);
      assert.equal(g.oldConfirmed, false);
      assert.equal(g.expected, '唯一确认', label);
      assert.doesNotMatch(JSON.stringify(e), /private-call-|回放内容/);
    }
  }
  f.repeat(rows);
});

test('A3 原始读取：乱序按调用号配对，不使用错误编号、错误结果或字段 7 代替完成时刻', () => {
  for (const opts of [{ reverse: true }, { mismatch: true }, { failed: true }, { noEnd: true }, { conflict: true }]) {
    const f = replayEnv();
    const [batch] = seedReadSteps(f, [readGroups[6]], opts);
    assert.equal(f.collect().memoryGet, opts.reverse ? 2 : 0, JSON.stringify(opts));
    const rows = f.events();
    assert.ok(rows.every(e => e.conversationId === (opts.reverse ? batch.cid : '') && e.eventType === 'delivered'));
    f.repeat(rows);
  }
});

test('A3 只认工具执行期内整组实送，不放宽一毫秒；无请求和回执的两条原件仍无主', () => {
  const f = replayEnv(), template = readGroups[1];
  const [g] = seedReadSteps(f, [template]);
  deliver(f, g.ids, g.base + g.toolStart - 1);
  deliver(f, g.ids, g.base + g.completed + 1);
  const other = [f.memory(81), f.memory(82)];
  deliver(f, other, g.base + g.mcp);
  assert.equal(f.collect().memoryGet, 2);
  const rows = f.events();
  assert.equal(rows.length, 8);
  for (const e of rows) assert.equal(e.conversationId, e.ts === g.base + g.mcp && g.ids.includes(e.memoryId) ? g.cid : '');
  f.repeat(rows);
});

test('A3 同毫秒不同调用不拼批，也不从一次完整返回拆出子集', () => {
  for (const split of [true, false]) {
    const f = replayEnv(), ids = [f.memory(1), f.memory(2)], cid = session(1);
    f.ctx.workspaceByConversation[cid] = f.wsHash;
    if (split) for (const id of ids) deliver(f, [id], epoch + 1000);
    else deliver(f, ids, epoch + 1000);
    const returned = split ? ids : ids.slice(0, 1);
    writeTranscript(f.appDataDir, cid, readEntries(returned, epoch, epoch + 2000, receiptBody(returned)), { mtime: f.ctx.now });
    assert.equal(f.collect().memoryGet, 0);
    const rows = f.events();
    assert.ok(rows.every(e => e.eventType === 'related' ? !e.detail.confirmed : !e.conversationId));
    f.repeat(rows);
  }
});

test('A3 无原始步骤时验证完成头、执行区间、完整转录和实返编号', () => {
  const f = replayEnv(), id = f.memory(1), cid = session(1);
  f.ctx.workspaceByConversation[cid] = f.wsHash;
  const stamp = ms => new Date(epoch + ms).toISOString().replace('Z', '+00:00');
  const header = `Created At: ${stamp(500)}\nCompleted At: ${stamp(1250)}\n`;
  const entries = readEntries([id], epoch, epoch + 500, header + receiptBody([id]));
  entries.forEach((entry, i) => { entry.step_index = i; });
  writeTranscript(f.appDataDir, cid, [entries[0], { ...entries[1], content: header, truncated_fields: ['content'] }], { mtime: f.ctx.now });
  writeTranscript(f.appDataDir, cid, entries, { full: true, mtime: f.ctx.now });
  for (const ms of [499, 1250, 1251]) deliver(f, [id], epoch + ms);
  assert.equal(f.collect().memoryGet, 1);
  const rows = f.events();
  assert.deepEqual(rows.map(e => e.conversationId), ['', cid, '']);
  assert.equal(rows[1].detail.receiptMs, epoch + 1250);
  assert.equal(rows[1].detail.receiptSource, 'transcript.completed');
  f.repeat(rows);
});

test('A3 读取反例：跨区无候选，取消与错误优先于正文编号', () => {
  const f = replayEnv();
  const samples = [
    { scope: workspaceHash(f.base), fields: {}, old: '待判', expected: '待判', reason: '跨工作区不能认领' },
    { fields: { status: 'CANCELLED', is_error: true }, old: '拒绝', expected: '拒绝', reason: '取消回执带显式错误' },
    { fields: { status: 'CANCELLED' }, old: '已关联', expected: '拒绝', reason: '取消状态优先于正文编号，旧版只检查错误字段' }
  ];
  for (const [i, sample] of samples.entries()) {
    const cid = session(i + 1), id = f.memory(i + 1);
    f.ctx.workspaceByConversation[cid] = sample.scope || f.wsHash;
    deliver(f, [id], epoch + 1000);
    writeTranscript(f.appDataDir, cid, readEntries([id], epoch, epoch + 2000, receiptBody([id]), sample.fields), { mtime: f.ctx.now });
  }
  const result = collectFrictionSignalsOnce(f.ctx);
  assert.equal(result.scannedSessions, samples.length);
  assert.equal(result.deliveryBackfill.memoryGet, 0);
  const rows = f.events();
  const differences = [];
  for (const [i, sample] of samples.entries()) {
    const [original, proof, extra] = rows.filter(r => r.memoryId === f.memory(i + 1));
    assert.equal(original.eventType, 'delivered', sample.reason);
    assert.equal(original.conversationId, sample.expected === '已关联' ? session(i + 1) : '', sample.reason);
    assert.equal(extra, undefined);
    if (sample.expected === '待判') {
      assert.deepEqual([proof.eventType, proof.conversationId, proof.detail.confirmed, proof.detail.candidates],
        ['related', session(i + 1), false, []], sample.reason);
    } else assert.equal(proof, undefined, sample.reason);
    if (sample.old !== sample.expected) differences.push(i + 1);
  }
  assert.deepEqual(differences, [3]);
  f.repeat(rows);
});

test('A3 撤回：成功被取消替代，保留实送原件并标记冲突，不作新成功', () => {
  const f = replayEnv(), id = f.memory(1), cid = session(1);
  f.ctx.workspaceByConversation[cid] = f.wsHash;
  const entries = readEntries([id], epoch, epoch + 2000, receiptBody([id]));
  writeTranscript(f.appDataDir, cid, entries, { mtime: f.ctx.now - 5000 });
  deliver(f, [id], epoch + 1000);
  assert.equal(f.collect().memoryGet, 1);
  const previous = f.events();
  assert.deepEqual(previous.map(e => e.conversationId), [cid]);
  // 构造矛盾证据，独立预期是保留实送原件并复核，不把取消当作再次成功。
  writeTranscript(f.appDataDir, cid, [entries[0], { ...entries[1], status: 'CANCELLED', is_error: true, content: '取消' }], { mtime: f.ctx.now });
  const result = collectFrictionSignalsOnce(f.ctx);
  assert.equal(result.scannedSessions, 1);
  assert.equal(result.deliveryBackfill.memoryGet, 0);
  const [original] = previous;
  assert.deepEqual(f.events(), [{ ...original, detail: { ...original.detail, receiptConflict: 'cancelled' } }]);
  f.repeat(f.events());
});

test('A1 重启：无新转录，仅凭持久化的待判回执认领迟到送达一次', () => {
  const f = replayEnv(), id = f.memory(1), cid = session(1);
  f.ctx.workspaceByConversation[cid] = f.wsHash;
  const rows = readEntries([id], epoch, epoch + 2000, receiptBody([id]));
  const path = writeTranscript(f.appDataDir, cid, rows, { mtime: f.ctx.now });
  assert.equal(f.collect().memoryGet, 0);
  const [held] = f.events();
  assert.equal(held.eventType, 'related');
  assert.equal(held.detail.confirmed, false);
  // 移走唯一的临时转录，确保新进程不能靠从头扫描重新生成回执。
  rmSync(path);
  deliver(f, [id], epoch + 1000);
  const moduleUrl = new URL('../src/core/friction-collector.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--import', new URL('./helpers/isolate-tiangong-home.mjs', import.meta.url).href,
    '--input-type=module', '-e', `const { collectFrictionSignalsOnce } = await import(process.argv[1]);
      const result = collectFrictionSignalsOnce(JSON.parse(process.argv[2]));
      process.stdout.write(JSON.stringify(result.deliveryBackfill));`, moduleUrl.href, JSON.stringify(f.ctx)], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, PLUGIN_DATA: f.dataDir, HOME: f.base, USERPROFILE: f.base }
  });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { memoryGet: 1, dispatchBrief: 0 });
  const after = f.events();
  assert.deepEqual(after.map(e => [e.eventType, e.conversationId, e.detail.receiptUid]), [['delivered', cid, held.detail.receiptUid]]);
  f.repeat(after);
});

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('送达记账: memory_delivery 线索归并为 delivered 事件（渠道、会话、子会话、worker 名称），情境提醒同时计一次命中', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T01:00:00Z');
  const a = saveMemory({ type: 'lesson', title: '甲', body: '甲正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const b = saveMemory({ type: 'lesson', title: '乙', body: '乙正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  insertFrictionSignals([
    { uid: 'd1', ts: now + 1, conversationId: 'conv-main', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'session_start', fingerprint: 'x1', payload: { channel: 'session_start', ids: [a.id, b.id], isSubsession: false, tokens: 300 } },
    { uid: 'd2', ts: now + 2, conversationId: '', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'dispatch_brief', fingerprint: 'x2', payload: { channel: 'dispatch_brief', ids: [a.id], isSubsession: true, parentConversationId: 'conv-main', workerName: 'fixer-1' } },
    { uid: 'd3', ts: now + 3, conversationId: 'conv-child', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'context_reminder', fingerprint: 'x3', payload: { channel: 'context_reminder', ids: [b.id], isSubsession: true, parentConversationId: 'conv-main', trigger: { kind: 'error_category', value: 'pwsh_parser_error' } } }
  ], { dataDir: env.dataDir, now });
  const res = consumeMemoryFeedbackSignals({ dataDir: env.dataDir, now: now + 10 });
  assert.equal(res.processedDeliveries, 3);
  assert.equal(res.deliveryEvents, 4);
  const evA = listMemoryEvents(a.id, { dataDir: env.dataDir }).filter((e) => e.eventType === 'delivered');
  assert.deepEqual(evA.map((e) => e.channel).sort(), ['dispatch_brief', 'session_start']);
  const brief = evA.find((e) => e.channel === 'dispatch_brief');
  assert.equal(brief.conversationId, '');
  assert.equal(brief.parentConversationId, 'conv-main');
  assert.equal(brief.isSubsession, true);
  assert.equal(brief.detail.workerName, 'fixer-1');
  const evB = listMemoryEvents(b.id, { dataDir: env.dataDir }).filter((e) => e.eventType === 'delivered');
  const reminder = evB.find((e) => e.channel === 'context_reminder');
  assert.equal(reminder.conversationId, 'conv-child');
  assert.deepEqual(reminder.detail.trigger, { kind: 'error_category', value: 'pwsh_parser_error' });
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [a.id, b.id] });
  assert.equal(rows.find((m) => m.id === a.id).hitCount, 0, '开局与派工补注只算送达，不算用到');
  assert.equal(rows.find((m) => m.id === b.id).hitCount, 1, '情境提醒按触发器命中计一次');

  // 派工补注回填 worker 会话编号：同一次派工的多条事件归到同一个子会话
  const filled = backfillDispatchBriefConversations({
    dataDir: env.dataDir,
    now: now + 20,
    resolveChildren: (parent) => (parent === 'conv-main' ? [{ conversationId: 'conv-worker-1', agentName: 'fixer-1' }] : [])
  });
  assert.equal(filled.updated, 1);
  assert.equal(listMemoryEvents(a.id, { dataDir: env.dataDir }).find((e) => e.channel === 'dispatch_brief').conversationId, 'conv-worker-1');
});

test('memory_get 送达: MCP 先记事件，采集器按 transcript 里的调用回填会话编号与父会话', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T02:00:00Z');
  const mem = saveMemory({ type: 'lesson', title: '丙', body: '丙正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const got = getMemories({ ids: [mem.id] }, { dataDir: env.dataDir, now: now + 1000 });
  assert.equal(got.ok, true);
  const before = listMemoryEvents(mem.id, { dataDir: env.dataDir }).find((e) => e.channel === 'memory_get');
  assert.equal(before.conversationId, '');
  const convId = 'aaaaaaaa-0000-4000-8000-000000000001';
  writeTranscript(env.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now).toISOString(), content: '看看记忆' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now + 900).toISOString(), tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'tiangong', ToolName: 'memory_get', Arguments: { ids: [mem.id] } } }] },
    { type: 'GENERIC', created_at: new Date(now + 1100).toISOString(), content: `#${mem.id} [lesson] 丙` }
  ]);
  const res = collectFrictionSignalsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 60_000, workspaceByConversation: { [convId]: env.wsHash } });
  assert.equal(res.deliveryBackfill.memoryGet, 1);
  const after = listMemoryEvents(mem.id, { dataDir: env.dataDir }).find((e) => e.channel === 'memory_get');
  assert.equal(after.conversationId, convId);
});

test('全局送达索引: _global 只含全局记忆，供无工作区会话使用', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T03:00:00Z');
  upsertProjectMemory({ scope: 'global', title: '全局一条', guidance: 'g', memoryType: 'lesson', hosts: ['antigravity'] }, { dataDir: env.dataDir, now });
  upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, title: '项目一条', guidance: 'p' }, { dataDir: env.dataDir, now });
  const rebuilt = rebuildAllMemoryIndexes({ dataDir: env.dataDir, now });
  assert.ok(rebuilt.includes(GLOBAL_MEMORY_INDEX_KEY));
  const idx = readMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, { dataDir: env.dataDir });
  assert.deepEqual(idx.entries.map((e) => e.title), ['全局一条']);
  assert.deepEqual(idx.entries[0].hosts, ['antigravity']);
});

test('缺口 1: 修订只替换入参里出现的触发器类别，保留精确指纹与原有证据；{} 视为不改', () => {
  const merged = mergeTriggerUpdate(
    [
      { kind: 'fingerprint', value: '0123456789abcdef', evidence: { from: 'error_signature' } },
      { kind: 'error_category', value: 'pwsh_parser_error', evidence: { from: 'fingerprint_signal' } },
      { kind: 'keyword', value: 'node -e', evidence: { from: 'legacy_keywords' } }
    ],
    [{ kind: 'keyword', value: 'NODE -E', evidence: { from: 'memory_update' } }, { kind: 'keyword', value: 'python -c', evidence: { from: 'memory_update' } }],
    ['keyword']
  );
  assert.deepEqual(merged.map((t) => `${t.kind}:${t.value}:${t.evidence.from}`), [
    'fingerprint:0123456789abcdef:error_signature',
    'error_category:pwsh_parser_error:fingerprint_signal',
    'keyword:node -e:legacy_keywords',
    'keyword:python -c:memory_update'
  ]);
  assert.equal(mergeTriggerUpdate([{ kind: 'path', value: 'a', evidence: {} }], [], []).length, 1, '空类别列表不改');

  const env = makeEnv();
  const now = Date.parse('2026-12-12T04:00:00Z');
  const saved = saveMemory({
    type: 'lesson',
    title: 'PowerShell 内联脚本',
    body: '改用临时脚本',
    workspaceRoot: env.ws,
    triggers: { errorCategories: ['pwsh_parser_error'], keywords: ['node -e'] }
  }, { dataDir: env.dataDir, now });
  upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, title: 'PowerShell 内联脚本', errorSignatures: ['0123456789abcdef'] }, { dataDir: env.dataDir, now });
  const upd = updateMemory({ id: saved.id, reason: '补充写法', triggers: { keywords: ['python -c'] } }, { dataDir: env.dataDir, now: now + 1000 });
  assert.equal(upd.ok, true, upd.message);
  const row = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0];
  assert.deepEqual(row.errorSignatures, ['0123456789abcdef'], '精确指纹保留');
  assert.deepEqual(row.errorCategories, ['pwsh_parser_error'], '未传的类别保留');
  assert.deepEqual(row.keywords, ['python -c'], '传入的类别按新值替换');
  assert.equal(row.triggers.find((t) => t.kind === 'error_category').evidence.from, 'memory_save', '保留原有证据');
  assert.equal(row.triggers.find((t) => t.kind === 'keyword').evidence.from, 'memory_update');

  const empty = updateMemory({ id: saved.id, reason: '无变化', triggers: {} }, { dataDir: env.dataDir, now: now + 2000 });
  assert.equal(empty.code, 'EMPTY_PATCH', '{} 视为不改');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].triggers.length, 3);

  // memory_save 同标题修订同样按类别替换
  const again = saveMemory({ type: 'lesson', title: 'PowerShell 内联脚本', body: '改用临时 .mjs', workspaceRoot: env.ws, triggers: { commands: ['node -e'] } }, { dataDir: env.dataDir, now: now + 3000 });
  assert.equal(again.action, 'update');
  const row2 = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0];
  assert.deepEqual(row2.errorSignatures, ['0123456789abcdef']);
  assert.deepEqual(row2.keywords, ['python -c']);
  assert.deepEqual(row2.commands, ['node -e']);
  assert.equal(updateMemory({ id: saved.id, reason: '行为条件', triggers: { behaviors: ['unknown_behavior'] } }, { dataDir: env.dataDir, now }).code, 'INVALID_PARAMS');
});

test('缺口 1: 全局记忆的修订提案批准后同样只替换列出的类别', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T05:00:00Z');
  const up = upsertProjectMemory({
    scope: 'global',
    title: '全局 PowerShell 经验',
    guidance: '正文',
    memoryType: 'lesson',
    errorSignatures: ['0123456789abcdef'],
    errorCategories: ['inline_script_syntax'],
    keywords: ['pwsh']
  }, { dataDir: env.dataDir, now });
  const proposal = updateMemory({ id: up.id, reason: '补关键词', triggers: { keywords: ['powershell', 'pwsh'] } }, { dataDir: env.dataDir, now });
  assert.equal(proposal.governance, 'inbox');
  const decided = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: proposal.proposalId, decision: 'approved', now: now + 1000 });
  assert.equal(decided.ok, true, decided.error);
  const row = listProjectMemories({ dataDir: env.dataDir, ids: [up.id] })[0];
  assert.deepEqual(row.errorSignatures, ['0123456789abcdef']);
  assert.deepEqual(row.errorCategories, ['inline_script_syntax']);
  assert.deepEqual(row.keywords.sort(), ['powershell', 'pwsh']);
});

test('缺口 3: 新建或修订 project、reference 类记忆写入复核日期（当前时间加 90 天），其余类型不设', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T06:00:00Z');
  const proj = saveMemory({ type: 'project', title: '数据存储暂不迁移', body: '等新服务器（2026-12-09）', why: '性能不够', howToApply: '涉及存储时', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const lesson = saveMemory({ type: 'lesson', title: '普通经验', body: 'x', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [proj.id, lesson.id] });
  assert.equal(rows.find((m) => m.id === proj.id).reviewDueMs, now + MEMORY_REVIEW_DAYS * DAY_MS);
  assert.equal(rows.find((m) => m.id === lesson.id).reviewDueMs, null);
  const later = now + 10 * DAY_MS;
  updateMemory({ id: proj.id, reason: '更新进展', body: '新服务器已下单（2026-12-20 到货）' }, { dataDir: env.dataDir, now: later });
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [proj.id] })[0].reviewDueMs, later + MEMORY_REVIEW_DAYS * DAY_MS, '修订时刷新');

  // 审批入库的 reference 类全局记忆同样写复核日期
  const ref = saveMemory({ type: 'reference', title: '监控面板地址', body: 'http://grafana.local/d/abc', scope: 'global' }, { dataDir: env.dataDir, now });
  const decided = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: ref.proposalId, decision: 'approved', now });
  assert.equal(decided.ok, true, decided.error);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [decided.memoryId] })[0].reviewDueMs, now + MEMORY_REVIEW_DAYS * DAY_MS);
});

test('缺口 2: 自动记忆开关关闭时线索照常入库，但不生成兜底补记提案', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T07:00:00Z');
  const convId = 'bbbbbbbb-0000-4000-8000-000000000002';
  writeTranscript(env.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20 * 60_000).toISOString(), content: '记一下：发版说明直接写进发布信息' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 19 * 60_000).toISOString(), content: '好的' }
  ]);
  saveSettings({ modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } } } }, { dataDir: env.dataDir });
  const off = collectFrictionSignalsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now, workspaceByConversation: { [convId]: env.wsHash } });
  assert.equal(off.signalsByType.memory_intent, 1, '线索照常入库');
  assert.equal(off.fallbackProposals.disabled, true);
  assert.equal(listInboxProposals({ dataDir: env.dataDir }).length, 0);

  const env2 = makeEnv();
  writeTranscript(env2.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20 * 60_000).toISOString(), content: '记一下：发版说明直接写进发布信息' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 19 * 60_000).toISOString(), content: '好的' }
  ]);
  const on = collectFrictionSignalsOnce({ dataDir: env2.dataDir, appDataDir: env2.appDataDir, now, workspaceByConversation: { [convId]: env2.wsHash } });
  assert.equal(on.fallbackProposals.created, 1);
});

test('即时记忆路由不能直接写入规则，收件箱拒收缺少目标和内容的规则补丁', () => {
  for (const type of ['user', 'feedback', 'project', 'reference', 'lesson']) {
    for (const scope of ['project', 'global', 'repo']) {
      for (const hosts of [[], ['antigravity']]) {
        for (const hasWorkspace of [true, false]) {
          const kind = inferRouteKind({ type, scope, hosts, hasWorkspace });
          assert.ok(MEMORY_ROUTE_KINDS.includes(kind));
          const route = routeMemory(kind);
          assert.notEqual(route.inboxKind, 'rule_patch');
          assert.notEqual(kind, 'project_material');
          assert.notEqual(kind, 'reusable_workflow');
        }
      }
    }
  }
  const env = makeEnv();
  const res = createInboxProposal({ targetKind: 'rule_patch', title: 'x', rationale: 'y', draftPayload: {} }, { dataDir: env.dataDir });
  assert.equal(res.rejected, true);
});

test('产品迁移: 带触发条件的旧经验进入情境提醒档（T2）；新写入未指定档位时按触发器定档', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T08:00:00Z');
  const withTrig = upsertProjectMemory({ scope: 'global', title: '旧经验', guidance: 'g', tier: 'T1', keywords: ['a', 'b'] }, { dataDir: env.dataDir, now });
  const noTrig = upsertProjectMemory({ scope: 'global', title: '无触发器', guidance: 'g', tier: 'T1' }, { dataDir: env.dataDir, now });
  const defaulted = upsertProjectMemory({ scope: 'global', title: '默认档位', guidance: 'g', pathGlobs: ['src/**'] }, { dataDir: env.dataDir, now });
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [defaulted.id] })[0].tier, 'T2');
  const res = runProductMigration({ dataDir: env.dataDir, now, force: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.report.memories.tieredForReminders, 1);
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [withTrig.id, noTrig.id] });
  assert.equal(rows.find((m) => m.id === withTrig.id).tier, 'T2');
  assert.equal(rows.find((m) => m.id === noTrig.id).tier, 'T1');
});
