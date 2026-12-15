import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildStepMetadataBlob, pbBytes } from './helpers/protobuf-fixture.mjs';
import { inspectDeliveredConversation } from '../src/core/memory-attribution-operations.mjs';

const base = Date.parse('2026-06-08T12:00:00Z');
const iso = ms => new Date(base + ms).toISOString().replace('.000Z', 'Z');
const filePath = 'C:/repo/memory/example.md';
const read = { name: 'read_file', args: { AbsolutePath: filePath } };
const raw = (id = 'read', call = read) => Buffer.concat([
  pbBytes(1, id), pbBytes(2, call.name), pbBytes(3, JSON.stringify(call.args))
]);

function fixture(t, dispatch = 528) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'worker-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cid = 'worker', dir = join(root, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'conversations'));
  let tick = 0;
  const transcript = (request = {}, reply = {}) => {
    const rows = [
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(0), tool_calls: [read], ...request },
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: iso(6000),
        content: `Created At: ${iso(6000)}\nCompleted At: ${iso(6000)}\n合成记忆内容`, ...reply }
    ];
    const file = join(dir, 'transcript.jsonl');
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const time = new Date(base + (++tick) * 1000);
    utimesSync(file, time, time);
  };
  transcript();
  function steps({ created = 662, calls = [raw()], result = raw(), start = 6200, end = 6300,
    requestStatus = 3, resultStatus = 3 } = {}) {
    const db = new DatabaseSync(join(root, 'conversations', cid + '.db'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)');
      insert.run(2, 15, requestStatus, buildStepMetadataBlob({ createdMs: base + created, completedMs: base + 6100 }),
        pbBytes(20, Buffer.concat(calls.map(c => pbBytes(7, c)))));
      insert.run(3, 132, resultStatus, Buffer.concat([buildStepMetadataBlob({ createdMs: base + start,
        completedMs: end === null ? null : base + end }), pbBytes(4, result)]), null);
    } finally { db.close(); }
  }
  const inspect = (now = 10000, channel = 'dispatch_brief') => inspectDeliveredConversation({ root, cid, nowMs: base + now,
    scope: { workspaceHash: 'project', workspaceRoot: 'C:/repo' }, summary: { parentConversationId: 'parent' },
    participants: [{ id: 1, first: { channel, ts: base + dispatch },
      memory: { adoptedMs: base - 1000, filePath } }]
  });
  return { steps, transcript, inspect };
}

for (const [dispatch, created] of [[528, 662], [722, 872]]) {
  test(`派工 ${dispatch}ms 后首个请求 ${created}ms，转录整秒、无编号，六秒后读取成功`, t => {
    const f = fixture(t, dispatch);
    f.steps({ created });
    const facts = f.inspect();
    assert.equal(facts.related.has(1), true);
    assert.deepEqual(facts.uses.get(1)?.map(u => u.relation), ['memory_file']);
    assert.equal(facts.uncertain.has(1), false);
  });
}

test('派工早晚只看请求创建时间，不借完成时刻、其他秒或后到的回执', t => {
  const f = fixture(t);
  for (const created of [400, 528, 1662]) {
    f.steps({ created });
    assert.equal(f.inspect().uses.size, 0, `请求创建于 ${created}ms`);
  }
  f.steps();
  assert.equal(f.inspect(6220).uses.size, 0, '工具尚未完成');
  assert.equal(f.inspect().uses.size, 1, '时钟到达后重验');
});

test('只补整秒转录，旧数值和带小数的精确时间保持原判', t => {
  const f = fixture(t);
  f.steps();
  for (const request of [{ ts: base }, { created_at: new Date(base).toISOString() }, { created_at: iso(527) }]) {
    f.transcript(request);
    assert.equal(f.inspect().uses.size, 0);
  }
  f.steps({ created: 400 });
  f.transcript({ created_at: iso(529) });
  assert.equal(f.inspect().uses.size, 1);
});

test('转录不变时，缺库可重试，库内换号、路径冲突、缺失终态及取消不沿用旧命中', t => {
  const f = fixture(t);
  assert.equal(f.inspect().uses.size, 0);
  f.steps();
  assert.equal(f.inspect().uses.size, 1);
  const other = raw('read', { name: 'read_file', args: { AbsolutePath: 'C:/repo/other.md' } });
  for (const [reason, rows] of [
    ['回执错号', { result: raw('other') }], ['请求错号', { calls: [raw('other')] }],
    ['请求路径', { calls: [other] }], ['执行路径', { result: other }], ['缺执行号', { result: raw('') }],
    ['请求未成功', { requestStatus: 4 }], ['工具未成功', { resultStatus: 4 }],
    ['执行时钟错秒', { start: 5200 }], ['缺结束时钟', { end: null }], ['时钟倒序', { end: 6199 }]
  ]) {
    f.steps(rows);
    assert.equal(f.inspect().uses.size, 0, reason);
  }
  f.steps();
  assert.equal(f.inspect().uses.size, 1);
});

test('同批回执乱序只按原件调用号配对，非派工送达不共用补时结果', t => {
  const f = fixture(t);
  const other = { name: 'read_file', args: { AbsolutePath: 'C:/repo/other.md' } };
  f.transcript({ tool_calls: [other, read] });
  f.steps({ calls: [raw('other', other), raw()] });
  assert.equal(f.inspect(10000, 'context_reminder').uses.size, 0);
  assert.equal(f.inspect().uses.get(1)?.[0]?.ts, base + 6300);
  f.steps({ calls: [raw(), raw('other', other)] });
  assert.equal(f.inspect().uses.size, 0, '请求槽位与原件不同');
});

test('转录与原件冲突时，不能按无编号顺序认领同秒调用', t => {
  const f = fixture(t);
  f.steps();
  for (const [reason, request, reply] of [
    ['显式请求号冲突', { tool_calls: [{ ...read, id: 'wrong' }] }],
    ['显式回执号冲突', {}, { tool_call_id: 'wrong' }],
    ['请求取消', { status: 'CANCELLED' }], ['回执取消', {}, { status: 'CANCELLED' }],
    ['回执错秒', {}, { created_at: null, timestamp: iso(7000) }],
    ['回执索引缺失', {}, { step_index: null }], ['回执头错秒', {}, { content: `Completed At: ${iso(7000)}\n合成记忆内容` }]
  ]) {
    f.transcript(request, reply);
    assert.equal(f.inspect().uses.size, 0, reason);
  }
  f.transcript({ tool_calls: [{ ...read, id: 'read' }, { ...read, id: 'read' }] });
  f.steps({ calls: [raw(), raw('other')] });
  assert.equal(f.inspect().uses.size, 0, '转录调用号重复');
  f.transcript({ tool_calls: [read, read] });
  f.steps({ calls: [raw(), raw()] });
  assert.equal(f.inspect().uses.size, 0, '同批调用号重复');
});


test('执行前提醒跨秒：以真实执行区间和重试请求创建时刻核实，错号、抢跑和越界不放宽', t => {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'reminder-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cid = 'guard-check', dir = join(root, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'conversations'));
  const command = { name: 'run_command', args: { CommandLine: 'node acceptance.mjs', Cwd: root } };
  const request = (step_index, ms) => ({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index,
    created_at: iso(ms), tool_calls: [command] });
  const result = (step_index, ms, status, content) => ({ type: 'GENERIC', step_index, status, created_at: iso(ms), content });
  const deny = 'Encountered error in step execution: tool call denied by pre-tool hook: 【天工记忆提醒·执行前】本条命令命中以下记忆，已暂缓执行：\n#1 [lesson] 检查';
  const transcript = [request(5, 1000), result(6, 2000, 'ERROR', `Created At: ${iso(2000)}\nCompleted At: ${iso(3000)}\n${deny}`),
    request(7, 3000), result(8, 7000, 'DONE', 'Command exited with code 0.')];
  writeFileSync(join(dir,'transcript.jsonl'), transcript.map(x => JSON.stringify(x)).join('\n') + '\n');
  const run = ({ retried = 3283, denied = 3077, retryKey = 'second', retryStatus = 3, originalKey = 'first' } = {}) => {
    const db = new DatabaseSync(join(root, 'conversations', cid + '.db'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB,step_payload BLOB,error_details BLOB)');
      const put = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?,?)');
      const plan = (idx, at, key) => put.run(idx, 15, 3, buildStepMetadataBlob(base + at), pbBytes(20,pbBytes(7,raw(key,command))), null);
      const tool = (idx, start, end, key, status) => put.run(idx, 132, status, Buffer.concat([
        buildStepMetadataBlob({createdMs:base+start,completedMs:base+end}),pbBytes(4,raw(key,command))]),null,status===7?Buffer.from('deny'):null);
      plan(5, 1307, 'first'); tool(6, 2303, 3108, originalKey, 7);
      plan(7, retried, 'second'); tool(8, 7270, 7952, retryKey, retryStatus);
    } finally { db.close(); }
    return inspectDeliveredConversation({ root, cid, nowMs: base + 10000, scope: { workspaceRoot: root, workspaceHash: 'project' },
      summary: {}, participants: [{ id: 1, first: {ts:base+100,channel:'session_start'},
        memory:{ adoptedMs:base-1,commands:['node acceptance.mjs'] },
        reminders:[{blocked:true,ts:base+denied,trigger:{kind:'command',value:'node acceptance.mjs'}}] }] });
  };
  assert.equal(run().uncertain.has(1), false);
  for (const sample of [{ retried: 3076 }, { retried: 3099 }, { denied: 3110 }, { denied: 2302 },
    { originalKey: 'mismatch' }, { retryKey:'mismatch' }, { retryStatus:7 }]) {
    assert.equal(run(sample).uncertain.has(1), true, JSON.stringify(sample));
  }
});
