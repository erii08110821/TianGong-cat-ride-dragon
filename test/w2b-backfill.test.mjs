import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { insertFrictionSignals, listMemoryEvents, listProjectMemories, recordMemoryEvents, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { scanWorkspaceEvolution } from '../src/core/evolution-scan.mjs';
import { getMemories } from '../src/core/memory-service.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const at = n => Date.parse('2026-06-08T12:00:00Z') + n * 1000;
const user = (n, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', ts: at(n), content });
const response = (n, content, tool_calls = []) => ({ type: 'PLANNER_RESPONSE', ts: at(n), content, tool_calls });
const result = (n, content, fields) => ({ type: 'GENERIC', ts: at(n), content, ...fields });
const read = (ids, id) => ({ name: 'memory_get', args: { ids }, id });
const title = id => '#' + id + ' [lesson] 合成条目';
const failure = n => [
  response(n, '', [{ name: 'run_command', args: { CommandLine: 'node -e "1"' } }]),
  result(n + 1, 'Command exited with code 1\nSyntaxError: invalid input')
];
const done = response(10, '处理完成');

function setup(t) {
  const home = mkdtempSync(join(process.env.TIANGONG_HOME, 'delivery-'));
  const dir = name => mkdirSync(join(home, name), { recursive: true });
  const workspaceRoot = dir('repo');
  const hash = workspaceHash(workspaceRoot);
  const ctx = { now: at(3600), workspaceRoot, workspaceRoots: new Map([[hash, workspaceRoot]]),
    dataDir: dir('plugin'), appDataDir: dir('ag') };
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, last_modified_time TEXT, agent_name TEXT)');
  const summary = (cid, parent = '', last = 20, name = '') =>
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?,?)')
      .run(cid, parent, pathToFileURL(workspaceRoot).href, 'project', 'CASCADE_RUN_STATUS_IDLE', new Date(at(last)).toISOString(), name);
  const transcript = (cid, rows, mtime = 20) => {
    const logs = join(ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const path = join(logs, 'transcript.jsonl');
    writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    utimesSync(path, new Date(at(mtime)), new Date(at(mtime)));
  };
  let next = 0;
  const memory = (tier = 'T2') => {
    const entry = upsertProjectMemory({ scope: 'project_private', workspaceHash: hash, memoryType: 'lesson',
      title: '合成条目' + ++next, guidance: '请核实环境后再操作', commands: ['node -e'], tier }, { ...ctx, now: at(0) });
    assert.ok(entry.id);
    return entry.id;
  };
  const dispatch = (ts, ids, parentConversationId = 'parent') => {
    const res = insertFrictionSignals([{
      uid: 'd-' + ++next, signalType: 'memory_delivery', conversationId: '', workspaceHash: hash, ts: at(ts),
      payload: { channel: 'dispatch_brief', workerName: 'dev-a', ids, parentConversationId, isSubsession: true }
    }], ctx);
    assert.equal(res.inserted, 1);
  };
  const deliver = (n, ids) => assert.deepEqual(getMemories({ ids }, { ...ctx, now: at(n) }).items.map(it => it.id), ids);
  const collect = opts => collectFrictionSignalsOnce({ ...ctx, ...opts }).deliveryBackfill;
  const owners = id => listMemoryEvents(id, ctx).filter(e => e.eventType === 'delivered').reverse().map(e => e.conversationId);
  const decisions = async id => {
    assert.equal((await runMemoryAttribution(ctx)).ok, true);
    return listMemoryEvents(id, ctx).filter(e => e.detail.source === 'attribution').map(e => [e.conversationId, e.eventType]).sort();
  };
  const health = id => {
    assert.equal(runMemoryHealthAdjustment(ctx).ok, true);
    const [m] = listProjectMemories({ ...ctx, ids: [id] });
    return [m.health, m.tier];
  };
  return { ctx, summary, transcript, memory, dispatch, deliver, collect, owners, decisions, health };
}

test('全文调用被拒绝，不能认领稍后其他会话的送达，也不能判为用到或守住', async t => {
  const f = setup(t), id = f.memory();
  f.summary('stale');
  f.transcript('stale', [user(1, '进行操作'), response(2, '', [read([id])]), result(3, 'Tool call denied', { is_error: true }), done]);
  f.deliver(5, [id]);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['']);
  assert.deepEqual(await f.decisions(id), []);
});

test('同编号两个会话只有一次成功，拒绝回执不能抢占成功会话的实际送达', async t => {
  const f = setup(t), id = f.memory();
  f.summary('denied');
  f.summary('ok');
  f.transcript('denied', [user(1, '读取'), response(5, '', [read([id])]), result(6, 'Tool call denied', { is_error: true }), done], 8);
  f.transcript('ok', [user(1, '读取'), response(2, '', [read([id])]), result(4, title(id)), ...failure(7), done], 9);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['ok']);
  assert.deepEqual(await f.decisions(id), [['ok', 'failed'], ['ok', 'used']]);
});

test('采集切在全文调用与送达之间，跨轮成功回执补记一次，后续失败归到实际取到全文的子会话', async t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('late', 'parent');
  const before = [user(1, '查阅'), response(2, '', [read([id])])];
  f.transcript('late', before);
  assert.equal(f.collect({ now: at(3) }).memoryGet, 0);
  f.deliver(4, [id]);
  f.transcript('late', [...before, result(5, '成功'), ...failure(6), done]);
  assert.equal(f.collect().memoryGet, 1);
  assert.equal(f.collect().memoryGet, 0);
  const [event] = listMemoryEvents(id, f.ctx);
  assert.deepEqual([event.conversationId, event.parentConversationId, event.isSubsession], ['late', 'parent', true]);
  assert.deepEqual(await f.decisions(id), [['late', 'failed'], ['late', 'used']]);
});

test('A3 取消替代成功不再记使用和守住，未丢失实送原件或误报漏送', async t => {
  const f = setup(t), id = f.memory('T1');
  f.summary('replaced');
  const request = response(1, '', [read([id], 'read')]);
  const first = result(4, title(id), { tool_call_id: 'read', status: 'DONE' });
  f.transcript('replaced', [request, first, ...failure(7), done]);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(await f.decisions(id), [['replaced', 'failed'], ['replaced', 'used']]);
  f.transcript('replaced', [request, { ...first, status: 'CANCELLED' }, ...failure(7), done], 25);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['replaced']);
  assert.deepEqual(await f.decisions(id), [['replaced', 'related']]);
  assert.deepEqual(await f.decisions(id), [['replaced', 'related']]);
});

test('A3 成功回执待判期间被撤回，迟到送达也不能重新认领', async t => {
  const f = setup(t), id = f.memory();
  f.summary('pending');
  const request = response(1, '', [read([id])]);
  f.transcript('pending', [request, result(4, title(id))]);
  assert.equal(f.collect().memoryGet, 0);
  f.transcript('pending', [request, result(4, title(id), { status: 'CANCELLED' })], 25);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 0);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['']);
  const receipt = listMemoryEvents(id, f.ctx).find(e => e.eventType === 'related');
  assert.equal(receipt.detail.receiptConflict, 'cancelled');
  assert.deepEqual(await f.decisions(id), []);
});

test('同父同名的首批 worker 已结束，后续补注和失守属于新 worker', async t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('old', 'parent', 5, 'dev-a');
  f.summary('new', 'parent', 30, 'dev-a');
  f.transcript('old', [user(1, '第一组'), response(4, '已完成')]);
  f.transcript('new', [user(11, '第二组'), ...failure(13), response(16, '已处理')]);
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(id), ['new']);
  assert.deepEqual(await f.decisions(id), [['new', 'failed']]);
});

test('全文送达已写入仍要等同一调用的成功回执，坏回执、轮次变化与交叉编号不能拿走送达', t => {
  const f = setup(t), id = f.memory();
  const other = f.memory();
  const samples = [
    result(4, title(id), { is_error: true }), result(4, title(id), { isError: true }),
    result(4, title(other)), result(4, '未找到：#' + id), result(4, 'Tool call denied'),
    result(4, title(id), { tool_call_id: 'other' }), result(4, '未知'), result(4, '读取失败\n' + title(id)),
    { ...result(4, title(id)), ts: undefined }
  ];
  for (const [i, receipt] of samples.entries()) {
    const cid = 'invalid-' + i;
    f.summary(cid);
    f.transcript(cid, [response(2, '', [read([id])]), receipt]);
  }
  f.summary('turn');
  f.transcript('turn', [response(2, '', [read([id])]), user(3, '下一轮'), result(4, title(id))]);
  f.summary('waiting');
  f.transcript('waiting', [response(2, '', [read([id])])]);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 0);
  f.transcript('waiting', [response(2, '', [read([id])]), result(4, title(id))]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['waiting']);
});

test('跨轮批量工具调用用编号匹配乱序回执，只认成功返回的编号，不取未找到条目', t => {
  const f = setup(t), id = f.memory(), other = f.memory();
  f.summary('batch');
  const calls = [read([id, other], 'a'), ...Array.from({ length: 35 }, (_, i) => ({ name: 'other', id: String(i) }))];
  const request = response(2, '', calls);
  f.transcript('batch', [request]);
  f.collect({ now: at(2) });
  f.deliver(3, [id]);
  f.deliver(4, [other]);
  f.transcript('batch', [request, result(5, title(other), { tool_call_id: '1' }),
    result(6, 'Created At: test\nCompleted At: test\n' + title(id) + '\n\n未找到：#' + other, { tool_call_id: 'a' })]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['batch']);
  assert.deepEqual(f.owners(other), ['']);
});

test('回执已到但送达记录迟到，无新转录时仍回填，不用前一笔或后一笔代替', t => {
  const f = setup(t), id = f.memory();
  f.summary('later');
  f.transcript('later', [response(2, '', [read([id])]), result(4, title(id))]);
  f.deliver(1, [id]);
  f.deliver(5, [id]);
  assert.equal(f.collect().memoryGet, 0);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['', 'later', '']);
  assert.equal(f.collect().memoryGet, 0);
});

test('并发全文读取只有一条可用送达，时间和编号无法辨别时不按发现顺序抢占', t => {
  const f = setup(t), id = f.memory();
  for (const cid of ['one', 'two']) {
    f.summary(cid);
    f.transcript(cid, [response(2, '', [read([id])]), result(4, title(id))]);
  }
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 0);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['']);
});

test('A4 跨轮间接竞争：两笔实送不能被三份回执重复确证', async t => {
  const f = setup(t), id = f.memory();
  for (const [cid, start, end] of [['wide', 100, 150], ['right', 130, 155], ['left', 100, 120]]) {
    f.summary(cid, '', 200);
    if (cid === 'left') {
      f.deliver(110, [id]);
      f.deliver(140, [id]);
      f.collect();
      assert.equal(listMemoryEvents(id, f.ctx).filter(e => e.detail.confirmed).length, 2);
    }
    f.transcript(cid, [response(start, '', [read([id])]), result(end, title(id))]);
  }
  f.collect();
  const proof = listMemoryEvents(id, f.ctx).filter(e => e.eventType === 'related');
  assert.equal(proof.filter(e => e.detail.confirmed).length, 2);
  assert.equal(proof.find(e => e.conversationId === 'left').detail.confirmed, false);
  assert.deepEqual(f.owners(id), ['', '']);
  assert.equal(f.collect().memoryGet, 0);
});

test('同窗读取部分重叠，按实际返回的一组编号核对同一笔送达', t => {
  const f = setup(t), a = f.memory(), b = f.memory();
  f.summary('one');
  f.summary('two');
  f.transcript('one', [response(1, '', [read([a])]), result(3, title(a))], 9);
  f.transcript('two', [response(1, '', [read([a, b])]), result(5, '', {
    structuredContent: { ok: true, items: [{ id: a }, { id: b }] }
  })], 8);
  f.deliver(2, [a]);
  f.deliver(4, [a, b]);
  assert.equal(f.collect().memoryGet, 3);
  assert.deepEqual(f.owners(a), ['one', 'two']);
  assert.deepEqual(f.owners(b), ['two']);
});

test('迟到的是新批的转录，只有摘要先排除更早已结束的同名 worker，等首条活动可核验时再认领', t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('old', 'parent', 5, 'dev-a');
  f.summary('new', 'parent', 30, 'dev-a');
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 0);
  assert.deepEqual(f.owners(id), ['']);
  f.transcript('new', [user(11, '第二组')]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(id), ['new']);
});

for (const sameMs of [false, true]) {
  test('两份成功回执的窗口都包含两笔实送，按回执判定失守，不伪造原件身份或升档' + (sameMs ? '（同毫秒）' : ''), async t => {
    const f = setup(t), id = f.memory('T1');
    f.summary('one');
    f.summary('two');
    f.transcript('one', [response(1, '', [read([id])]), result(6, title(id)), ...failure(7), done]);
    f.transcript('two', [response(2, '', [read([id])]), result(5, title(id), {
      structuredContent: { ok: true, items: [{ id }] }
    }), ...failure(7), done]);
    f.deliver(3, [id]);
    f.deliver(sameMs ? 3 : 4, [id]);
    f.collect();
    const decisions = [['one', 'failed'], ['one', 'used'], ['two', 'failed'], ['two', 'used']];
    assert.deepEqual(await f.decisions(id), decisions);
    const events = listMemoryEvents(id, f.ctx);
    assert.deepEqual(events.filter(e => e.eventType === 'delivered').map(e => e.ts), [at(sameMs ? 3 : 4), at(3)]);
    assert.deepEqual(events.filter(e => e.eventType === 'used').map(e => [e.conversationId, e.ts]), [['one', at(6)], ['two', at(5)]]);
    assert.equal(scanWorkspaceEvolution(f.ctx).recurrences[0].relatedMemories[0].deliveredCount, 2);
    f.collect();
    assert.deepEqual(await f.decisions(id), decisions);
    assert.equal(listMemoryEvents(id, f.ctx).length, events.length);
    assert.deepEqual(f.health(id), ['not_holding', 'T1']);
  });
}

test('两份回执暂时只有一份送达，保留关联，另一份迟到后无新转录也能确证', async t => {
  const f = setup(t), id = f.memory('T1');
  for (const cid of ['one', 'two']) {
    f.summary(cid);
    f.transcript(cid, [response(1, '', [read([id])]), result(5, title(id)), ...failure(7), done]);
  }
  f.deliver(3, [id]);
  f.collect();
  assert.deepEqual(await f.decisions(id), [['one', 'related'], ['two', 'related']]);
  assert.deepEqual(f.owners(id), ['']);
  f.deliver(4, [id]);
  f.collect();
  assert.deepEqual(await f.decisions(id), [['one', 'failed'], ['one', 'used'], ['two', 'failed'], ['two', 'used']]);
  assert.deepEqual(f.health(id), ['not_holding', 'T1']);
});

test('三份回执与三笔实送总数相同，但其中两份只能匹配同一条，补齐缺口之前不确定归属', async t => {
  const f = setup(t), id = f.memory('T1');
  for (const [cid, end] of [['a', 3], ['b', 3], ['c', 6]]) {
    f.summary(cid);
    f.transcript(cid, [response(1, '', [read([id])]), result(end, title(id)), ...failure(7), done]);
  }
  for (const n of [2, 4, 5]) f.deliver(n, [id]);
  f.collect();
  assert.deepEqual(await f.decisions(id), [['a', 'related'], ['b', 'related'], ['c', 'related']]);
  f.deliver(2.5, [id]);
  f.collect();
  assert.deepEqual(await f.decisions(id), ['a', 'b', 'c'].flatMap(cid => [[cid, 'failed'], [cid, 'used']]));
});

test('两个交叉窗口的成功回执分轮到达，重读转录不能二次计分', async t => {
  const f = setup(t), id = f.memory('T1');
  f.deliver(3, [id]);
  f.deliver(4, [id]);
  for (const cid of ['one', 'two']) {
    f.summary(cid);
    f.transcript(cid, [response(1, '', [read([id])]), result(5, title(id)), ...failure(7), done]);
    f.collect();
    await f.decisions(id);
  }
  const expected = [['one', 'failed'], ['one', 'used'], ['two', 'failed'], ['two', 'used']];
  assert.deepEqual(await f.decisions(id), expected);
  f.transcript('one', [response(1, '', [read([id])]), result(5, title(id))]);
  f.collect();
  assert.deepEqual(await f.decisions(id), expected);
  assert.equal(listMemoryEvents(id, f.ctx).filter(e => e.detail.source === 'memory_get_receipt').length, 2);
});

test('未收到全文回执之前已经发出的命令，不能以服务端记账时刻倒推失守', async t => {
  const f = setup(t), id = f.memory();
  f.summary('same-batch');
  f.transcript('same-batch', [response(2, '', [read([id]), ...failure(2)[0].tool_calls]),
    result(5, title(id)), failure(5)[1], done]);
  f.deliver(3, [id]);
  f.collect();
  await f.decisions(id);
  const events = listMemoryEvents(id, f.ctx);
  assert.equal(events.find(e => e.eventType === 'used').ts, at(5));
  assert.equal(events.find(e => e.eventType === 'failed'), undefined);
});

test('旧 worker 摘要先到且修改时间晚于派工，补齐转录与新摘要后两组都归到新批', async t => {
  const f = setup(t), id = f.memory('T1');
  for (const i of [1, 2]) {
    f.summary('parent' + i);
    f.summary('old' + i, 'parent' + i, 14, 'dev-a');
    f.dispatch(8 + i, [id], 'parent' + i);
  }
  assert.equal(f.collect({ now: at(17) }).dispatchBrief, 0);
  assert.deepEqual(f.owners(id), ['', '']);
  for (const i of [1, 2]) {
    f.summary('new' + i, 'parent' + i, 45, 'dev-a');
    f.transcript('old' + i, [user(1, '旧任务'), response(4, '完成')]);
    f.transcript('new' + i, [user(11, '新任务'), ...failure(27), response(31, '完成')]);
  }
  assert.equal(f.collect().dispatchBrief, 2);
  assert.deepEqual(f.owners(id), ['new1', 'new2']);
  assert.equal(f.collect().dispatchBrief, 0);
  assert.deepEqual(await f.decisions(id), [['new1', 'failed'], ['new2', 'failed']]);
  assert.deepEqual(f.health(id), ['not_holding', 'T1']);
});

test('同名 worker 只有摘要时已收到失败线索，待派工核实后再定失守，避免提前判漏送', async t => {
  const f = setup(t), id = f.memory('T1');
  f.summary('parent');
  f.summary('new', 'parent', 30, 'dev-a');
  f.dispatch(10, [id]);
  assert.equal(insertFrictionSignals([{
    uid: 'early-failure', signalType: 'cmd_fail', conversationId: 'new', ts: at(15),
    workspaceHash: workspaceHash(f.ctx.workspaceRoot), payload: { command: 'node -e "1"', category: 'inline_script_syntax' }
  }], f.ctx).inserted, 1);
  f.collect();
  assert.deepEqual(await f.decisions(id), [['new', 'related']]);
  assert.equal(scanWorkspaceEvolution(f.ctx).recurrences[0].relatedMemories[0].recurrences[0].delivered, null);
  f.transcript('new', [user(12, '新任务')]);
  f.collect();
  assert.deepEqual(await f.decisions(id), [['new', 'failed']]);
});

test('升级后旧摘要认领与有实际时间的新同名任务冲突，证据到齐前不自动升档，第八天仍可更正', async t => {
  const f = setup(t), id = f.memory('T1');
  for (const n of [1, 2]) {
    const parent = 'parent' + n;
    f.summary(parent);
    f.summary('old' + n, parent, 16, 'dev-a');
    f.summary('new' + n, parent, 45, 'dev-a');
    f.transcript('new' + n, [user(13, '新任务'), ...failure(27), response(31, '完成')]);
    assert.equal(recordMemoryEvents([{
      eventType: 'delivered', channel: 'dispatch_brief', memoryId: id, ts: at(9 + n),
      parentConversationId: parent, conversationId: 'old' + n, workspaceHash: workspaceHash(f.ctx.workspaceRoot),
      isSubsession: true, detail: { workerName: 'dev-a' }
    }], f.ctx).inserted, 1);
  }
  f.collect();
  assert.deepEqual(await f.decisions(id), [['new1', 'related'], ['new2', 'related']]);
  assert.deepEqual(f.health(id), ['observing', 'T1']);
  for (const n of [1, 2]) f.transcript('old' + n, [user(1, '早先的任务'), response(4, '完成')]);
  f.ctx.now += 8 * 86_400_000;
  assert.equal(f.collect().dispatchBrief, 2);
  assert.deepEqual(f.owners(id), ['new1', 'new2']);
  assert.deepEqual(await f.decisions(id), [['new1', 'failed'], ['new2', 'failed']]);
  assert.deepEqual(f.health(id), ['not_holding', 'T1']);
  assert.equal(f.collect().dispatchBrief, 0);
});

test('派工原主不变但开头证据截断，撤回仅凭旧摘要认定的使用和守住', async t => {
  const f = setup(t), id = f.memory('T1');
  f.summary('parent');
  f.summary('old', 'parent', 30, 'dev-a');
  f.transcript('old', [{ type: 'SYSTEM_MESSAGE', step_index: 0, ts: at(11) },
    { type: 'SYSTEM_MESSAGE', step_index: 1, ts: at(11), truncated_fields: ['content'] },
    failure(12)[0], result(13, 'Command exited with code 0'), response(25, '完成')]);
  assert.equal(recordMemoryEvents([{
    eventType: 'delivered', channel: 'dispatch_brief', memoryId: id, ts: at(10),
    parentConversationId: 'parent', conversationId: 'old', workspaceHash: workspaceHash(f.ctx.workspaceRoot),
    isSubsession: true, detail: { workerName: 'dev-a' }
  }], f.ctx).inserted, 1);
  assert.deepEqual(await f.decisions(id), [['old', 'held'], ['old', 'used']]);
  assert.equal(f.collect().dispatchBrief, 0);
  assert.deepEqual(f.owners(id), ['old']);
  assert.deepEqual(await f.decisions(id), []);
});

test('旧版已按摘要认领，迟到的转录证伪该批归属后，撤销旧标记并重新归因', async t => {
  const f = setup(t), id = f.memory('T1');
  f.summary('parent');
  f.summary('old', 'parent', 30, 'dev-a');
  f.summary('new', 'parent', 45, 'dev-a');
  f.transcript('old', [user(1, '旧任务'), failure(12)[0], result(13, 'Command exited with code 0'), response(25, '完成')]);
  f.transcript('new', [user(11, '新任务'), ...failure(27), response(31, '完成')]);
  assert.equal(recordMemoryEvents([{
    eventType: 'delivered', channel: 'dispatch_brief', memoryId: id, ts: at(10),
    parentConversationId: 'parent', conversationId: 'old', workspaceHash: workspaceHash(f.ctx.workspaceRoot),
    isSubsession: true, detail: { workerName: 'dev-a' }
  }], f.ctx).inserted, 1);
  assert.deepEqual(await f.decisions(id), [['old', 'held'], ['old', 'used']]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(id), ['new']);
  assert.deepEqual(await f.decisions(id), [['new', 'failed']]);
  assert.equal(f.collect().dispatchBrief, 0);
});

test('新批的 worker 摘要先到，旧批转录晚到且结束更晚，同批的多条记忆不串批', t => {
  const f = setup(t), one = f.memory(), two = f.memory();
  f.summary('parent');
  f.summary('second', 'parent', 20, 'dev-a');
  f.transcript('second', [user(12, '第二批'), response(15, '完成')]);
  f.dispatch(1, [one]);
  f.dispatch(10, [one, two]);
  assert.equal(f.collect().dispatchBrief, 2);
  assert.deepEqual(f.owners(one), ['', 'second']);
  f.summary('first', 'parent', 30, 'dev-a');
  f.transcript('first', [user(2, '第一批'), response(25, '完成')]);
  assert.equal(f.collect().dispatchBrief, 1);
  f.dispatch(1, [two]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(one), ['first', 'second']);
  assert.deepEqual(f.owners(two), ['first', 'second']);
  assert.equal(f.collect().dispatchBrief, 0);
});

test('超过单页的无归属补注不能持续挡住下一批可验证的 worker', t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('late', 'parent', 30, 'dev-a');
  f.transcript('late', [user(11, '后一批')]);
  const rows = Array.from({ length: 500 }, (_, i) => ({
    eventType: 'delivered', channel: 'dispatch_brief', memoryId: id, ts: at(1) + i, parentConversationId: 'parent',
    isSubsession: true, detail: { workerName: 'other' }
  }));
  assert.equal(recordMemoryEvents(rows, f.ctx).inserted, rows.length);
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.equal(f.owners(id).at(-1), 'late');
});
