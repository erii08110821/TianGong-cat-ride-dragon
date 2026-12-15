import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { GLOBAL_MEMORY_INDEX_KEY } from '../src/core/evolution-contract.mjs';
import {
  acquireExclusiveLock, consumeMemoryFeedbackSignals, getMemoryIndexPath, getProjectMemoryById, insertFrictionSignals,
  listMemoryEvents, openEvolutionDb, readMemoryIndex, rebuildMemoryIndex, recordMemoryEvents, releaseExclusiveLock,
  updateMemoryContent, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce, readConversationEvolveVerdicts } from '../src/core/friction-collector.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { applyMemoryHealthProposal, evaluateMemoryHealth, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { getMemories, rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const start = Date.UTC(2026, 0, 1);
const time = (day, sec = 0) => start + day * 86_400_000 + sec * 1000;
const project = 'evolve-only';
const closed = ts => ({ type: 'PLANNER_RESPONSE', ts, content: '核对完毕。', tool_calls: [] });

function fixture(t) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'role-'));
  const dir = name => mkdirSync(join(root, name), { recursive: true });
  const dataDir = dir('data'), appDataDir = dir('ag'), workspaceRoot = dir('work');
  const hash = workspaceHash(workspaceRoot);
  const at = (day = 0, sec = 0) => ({ dataDir, appDataDir, workspaceRoot, now: time(day, sec) });
  const home = resolveTiangongHomeForData(dataDir);
  assert.ok(updateTiangongConfig({ evolve: { projectId: project } }, home).ok);
  const summaries = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => summaries.close());
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, last_modified_time TEXT)');
  function put(cid, id = 'ordinary', parent = '', day = 29) {
    summaries.prepare('REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?)')
      .run(cid, parent, pathToFileURL(workspaceRoot).href, id, 'CASCADE_RUN_STATUS_IDLE', new Date(time(day, 25)).toISOString());
  }
  function write(cid, rows, day = 29) {
    const logs = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript.jsonl');
    writeFileSync(file, rows.map(e => JSON.stringify(e)).join('\n') + '\n');
    utimesSync(file, new Date(time(day, 25)), new Date(time(day, 25)));
  }
  const global = (title, extra = {}) => upsertProjectMemory({
    title, guidance: '核实结果', memoryType: 'lesson', tier: 'T2', pathGlobs: ['src/*.js'], scope: 'global', ...extra
  }, at()).id;
  const automatic = title => saveMemory({
    title, workspaceRoot, type: 'project', body: '检查环境', why: '避免遗漏', howToApply: '提交前'
  }, at()).id;
  const events = id => listMemoryEvents(id, at());
  const get = id => getProjectMemoryById(id, at());
  const publish = () => [hash, GLOBAL_MEMORY_INDEX_KEY].forEach(h => rebuildMemoryIndex(h, at()));
  const index = (id, h = hash) => readMemoryIndex(h, at()).entries.find(e => e.id === id);
  function collect(day = 29) {
    const r = collectFrictionSignalsOnce(at(day, 3600));
    assert.equal(r.skipped, false);
    assert.equal(r.inserted, 0);
    return r.deliveryBackfill.memoryGet;
  }
  function attribute(day = 29) {
    const r = runMemoryAttribution(at(day, 3600));
    assert.equal(r.ok, true, r.reason);
    return r;
  }
  function daily(day, sec = 0) {
    const r = runMemoryHealthAdjustment(at(day, sec));
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.indexPending, false);
    assert.deepEqual(r.deferred, []);
    return r;
  }
  function read(id, day = 29, cid = 'reader') {
    const rows = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', ts: time(day, 1), content: '核对一下' },
      { type: 'PLANNER_RESPONSE', ts: time(day, 2), tool_calls: [
        { name: 'read_file', args: { Path: 'note' } }, { name: 'memory_get', args: { ids: [id] } }
      ] },
      { type: 'GENERIC', ts: time(day, 2), content: '示例' }
    ];
    const result = getMemories({ ids: [id] }, at(day, 3));
    assert.deepEqual(result.items.map(i => i.id), [id]);
    write(cid, [...rows, { type: 'GENERIC', ts: time(day, 4), content: '#' + id + ' [lesson] 核对', structuredContent: result },
      closed(time(day, 8))], day);
  }
  return { at, hash, put, write, global, automatic, events, get, publish, index, collect, attribute, daily, read };
}

for (const route of ['普通', '首次确认', '父链迟到']) {
  test('第五次路径提醒来自' + route + '会话，原件全部保留，只有普通会话参与降档和收窄', t => {
    const f = fixture(t), id = f.global('路径提醒');
    f.publish();
    const trigger = { kind: 'path', value: 'src/*.js' };
    f.put('root', 'ordinary', '', 1);
    f.put('parent', '', 'root', 1);
    for (let i = 0; i < 5; i++) {
      const cid = 'test-' + i;
      if (i === 4 && route === '父链迟到') f.put(cid, '', 'parent', 1);
      else f.put(cid, i === 4 && route === '首次确认' ? project : 'ordinary', '', 1);
      const entry = { memoryId: id, eventType: 'delivered', channel: 'context_reminder',
        conversationId: cid, workspaceHash: f.hash, detail: { trigger } };
      assert.equal(recordMemoryEvents([entry], f.at(1, 4)).inserted, 1);
      f.write(cid, [{ type: 'USER_INPUT', ts: time(1, 2), content: '核对一下' }, closed(time(1, 10))], 1);
    }
    f.collect(1);
    f.attribute(1);
    if (route === '父链迟到') {
      assert.equal(f.events(id).filter(e => e.eventType === 'misdelivered').length, 5);
      f.put('root', project, '', 1);
      assert.equal(f.attribute(1).removed, 1);
    }
    const count = route === '普通' ? 5 : 4;
    const events = f.events(id);
    assert.equal(events.filter(e => e.eventType === 'delivered').length, 5);
    assert.equal(events.filter(e => e.eventType === 'misdelivered').length, count);
    const { adjustments } = f.daily(2);
    assert.equal(adjustments.length, Number(count === 5));
    const decision = evaluateMemoryHealth(f.get(id), events, f.at(2));
    assert.deepEqual([decision.counts.reminders, decision.counts.misdelivered], [count, count]);
    for (const m of [f.get(id), f.index(id), f.index(id, GLOBAL_MEMORY_INDEX_KEY)]) {
      assert.deepEqual([m.health, m.tier, m.pathGlobs], count === 5 ? ['over_delivered', 'T1', []] : ['observing', 'T2', [trigger.value]]);
    }
  });
}

for (const route of ['首次确认', '迟到确认', '普通', '手动']) {
  test('第 29 天全文取用，' + route + '来源在审批与两个索引中的使用时间一致', t => {
    const f = fixture(t), id = f.global('全局检查');
    f.publish();
    if (route === '手动') {
      assert.equal(getMemories({ ids: [id] }, f.at(29, 3)).items[0].id, id);
    } else if (route === '首次确认') {
      f.put('reader', project);
      assert.equal(getMemories({ ids: [id] }, { ...f.at(29, 3), conversationId: 'reader' }).ok, true);
      f.attribute();
    } else {
      f.put('reader');
      f.read(id);
      assert.equal(f.collect(), 1);
      f.attribute();
      if (route === '迟到确认') {
        assert.equal(f.get(id).lastUsedMs, time(29, 4));
        f.put('reader', project);
        assert.equal(f.collect(), 0);
        assert.equal(f.attribute().removed, 1, '纯回读仅撤回使用记录，不应产生守住');
      }
    }
    const excluded = route.endsWith('确认');
    const expected = excluded ? 0 : time(29, route === '普通' ? 4 : 3);
    const events = f.events(id);
    const deliveries = events.filter(e => e.eventType === 'delivered');
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].conversationId, route === '手动' ? '' : 'reader');
    assert.equal(events.filter(e => e.eventType === 'used').length, Number(route === '普通'));
    assert.equal(events.filter(e => e.eventType === 'held').length, 0, '只读全文没有独立执行证据');
    const run = f.daily(31);
    assert.equal(run.proposals.length, Number(excluded));
    for (const m of [f.get(id), f.index(id), f.index(id, GLOBAL_MEMORY_INDEX_KEY)]) assert.equal(m.lastUsedMs, expected);
    if (!excluded) return;
    const approve = (item, day) => applyMemoryHealthProposal(item.draftPayload, { ...f.at(day), proposalId: item.id });
    const [first] = run.proposals;
    assert.equal(getMemories({ ids: [id] }, { ...f.at(32), conversationId: 'reader' }).ok, true);
    f.collect(32);
    f.attribute(32);
    assert.equal(approve(first, 33).ok, true);
    assert.equal(f.get(id).tier, 'T0');
    assert.equal(f.daily(62).proposals.length, 0);
    const [archive] = f.daily(63).proposals;
    assert.equal(archive.draftPayload.action, 'archive');
    assert.equal(getMemories({ ids: [id] }, f.at(64)).ok, true);
    assert.equal(approve(archive, 65).ok, false);
    assert.equal(f.get(id).status, 'active');
  });
}

test('初始排除且没有来源编号时不认领任何匿名全文原件', t => {
  const f = fixture(t), id = f.global('未知取用');
  f.put('reader', project);
  f.read(id);
  assert.equal(f.collect(), 0);
  f.attribute();
  assert.equal(f.events(id).find(e => e.eventType === 'delivered').conversationId, '');
  assert.equal(f.daily(31).proposals.length, 0);
  assert.equal(f.get(id).lastUsedMs, time(29, 3));
});

test('迟到确认使已发布使用时间失效，事务失败后可重试，日调限流期也要更新排序', t => {
  const f = fixture(t), id = f.global('全局条目'), other = f.global('另一条目');
  f.publish();
  assert.equal(getMemories({ ids: [id] }, f.at(1)).ok, true);
  assert.equal(getMemories({ ids: [other] }, f.at(2)).ok, true);
  f.put('reader');
  f.read(id);
  f.collect();
  f.attribute();
  f.daily(29, 3600);
  const indexed = () => [f.hash, GLOBAL_MEMORY_INDEX_KEY].map(h => readMemoryIndex(h, f.at()).entries.map(m => m.id));
  assert.deepEqual(indexed(), [[id, other], [id, other]]);
  f.put('reader', project);
  assert.equal(readConversationEvolveVerdicts(['reader'], f.at()).get('reader'), true);
  const db = openEvolutionDb(f.at());
  try {
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON memory_events BEGIN SELECT RAISE(ABORT,'retry'); END");
    assert.equal(runMemoryAttribution(f.at(29, 3601)).ok, false);
    assert.equal(f.get(id).lastUsedMs, time(29, 4));
    db.exec('DROP TRIGGER refuse');
  } finally { db.close(); }
  assert.equal(f.attribute().removed, 1, '纯回读仅撤回使用记录，不应产生守住');
  assert.equal(f.daily(29, 3601).reason, 'daily_limit');
  assert.equal(f.get(id).lastUsedMs, time(1));
  assert.deepEqual(indexed(), [[other, id], [other, id]]);
  assert.equal(f.attribute().removed, 0);
  f.publish();
  assert.equal(f.index(id).lastUsedMs, time(1));
});

test('自动记忆的两段 30 天内已确认提炼的读取均不重启计时，保留原件且可撤销归档', t => {
  const f = fixture(t), id = f.automatic('项目记忆');
  const file = f.get(id).filePath, original = readFileSync(file);
  f.put('reader', project);
  for (const day of [29, 59]) {
    assert.equal(getMemories({ ids: [id] }, { ...f.at(day), conversationId: 'reader' }).ok, true);
    f.attribute(day);
    f.daily(day);
    assert.equal(f.get(id).lastUsedMs, 0);
    if (day === 29) assert.equal(f.index(id).lastUsedMs, 0);
    else assert.equal(f.get(id).status, 'active');
    const [change] = f.daily(day + 1).adjustments;
    assert.equal(change.health, day === 29 ? 'idle' : 'archived');
    assert.equal(change.tier, 'T0');
    if (day === 59) {
      assert.equal(existsSync(file), false);
      assert.equal(rollbackMemoryRevision(change.revisionId, f.at(61)).ok, true);
      assert.deepEqual(readFileSync(f.get(id).filePath), original);
    }
  }
  assert.equal(f.events(id).filter(e => e.eventType === 'delivered').length, 2);
});

test('真实提醒命中仍在统计中，提炼命中不靠更新时间或旧版命中兜底抢占索引顺序', t => {
  const f = fixture(t), id = f.global('先保存'), other = f.global('后保存');
  const legacy = f.global('旧版命中', { lastHitMs: time(0, 9) });
  f.publish();
  const order = h => readMemoryIndex(h, f.at()).entries.map(m => m.id);
  assert.deepEqual(order(f.hash), [legacy, other, id]);
  f.put('review', project);
  assert.equal(insertFrictionSignals([{
    uid: 'hit', signalType: 'memory_delivery', conversationId: 'review', workspaceHash: f.hash,
    ts: time(29, 1), payload: { ids: [id], channel: 'context_reminder' }
  }], f.at(29, 2)).inserted, 1);
  assert.equal(consumeMemoryFeedbackSignals(f.at(29, 3)).hitUpdates, 1);
  f.attribute();
  f.publish();
  assert.equal(f.get(id).hitCount, 1);
  assert.equal(f.get(id).lastHitMs, time(29, 1));
  assert.equal(f.get(id).lastUsedMs, 0);
  for (const h of [f.hash, GLOBAL_MEMORY_INDEX_KEY]) {
    assert.deepEqual(order(h), [legacy, other, id]);
    assert.equal(f.index(id, h).lastHitMs, 0);
  }
});

test('确认位与索引补偿跨越写锁及重启，配置和摘要缺失也不重新认领原件', t => {
  const f = fixture(t), id = f.global('重启');
  const ctx = { ...f.at(29, 10), conversationId: 'review' };
  f.put('review', project);
  assert.equal(getMemories({ ids: [id] }, ctx).ok, true);
  f.publish();
  const lock = acquireExclusiveLock(ctx);
  try {
    assert.equal(lock.acquired, true);
    assert.equal(runMemoryAttribution(ctx).reason, 'exclusive_lock');
  } finally { releaseExclusiveLock(lock); }
  assert.equal(f.get(id).lastUsedMs, ctx.now);
  f.attribute();
  const appDataDir = join(ctx.dataDir, 'empty');
  assert.ok(updateTiangongConfig({ evolve: { projectId: '' } }, resolveTiangongHomeForData(ctx.dataDir)).ok);
  const fresh = { dataDir: ctx.dataDir, appDataDir, now: time(29, 3601) };
  assert.equal(runMemoryAttribution(fresh).inserted, 0);
  assert.equal(f.get(id).lastUsedMs, 0);
  const path = getMemoryIndexPath(f.hash, ctx.dataDir);
  renameSync(path, path + '.old');
  mkdirSync(path);
  assert.equal(runMemoryHealthAdjustment(fresh).indexPending, true);
  rmdirSync(path);
  renameSync(path + '.old', path);
  const retry = runMemoryHealthAdjustment(fresh);
  assert.equal(retry.reason, 'daily_limit');
  assert.equal(retry.indexPending, false);
  assert.equal(f.index(id).lastUsedMs, 0);
  assert.equal(f.events(id).filter(e => e.eventType === 'delivered').length, 1);
});

test('旧提醒迟到确认只回退索引的命中时间，后续人工修订与普通命中均保留', t => {
  const f = fixture(t), id = f.global('普通与提炼混合');
  for (const [day, cid] of [[1, 'ordinary'], [2, 'later']]) {
    f.put(cid, 'ordinary', '', day);
    assert.equal(insertFrictionSignals([{
      signalType: 'memory_delivery', conversationId: cid, workspaceHash: f.hash, ts: time(day),
      payload: { ids: [id], channel: 'context_reminder' }
    }], f.at(day)).inserted, 1);
    assert.equal(consumeMemoryFeedbackSignals(f.at(day, 1)).hitUpdates, 1);
  }
  f.attribute(2);
  f.publish();
  assert.equal(f.index(id).lastHitMs, time(2));
  assert.equal(updateMemoryContent(id, { body: '后续人工修订' }, { ...f.at(3), actor: 'panel' }).ok, true);
  f.put('later', project);
  f.attribute(95);
  f.publish();
  assert.equal(f.get(id).hitCount, 2);
  assert.equal(f.get(id).lastHitMs, time(2));
  assert.equal(f.index(id).lastHitMs, time(1));
  assert.equal(f.index(id).updatedMs, time(3));
  assert.equal(f.get(id).guidance, '后续人工修订');
  const { counts } = evaluateMemoryHealth(f.get(id), f.events(id), f.at(95));
  assert.equal(counts.reminders, 1);
});

test('子摘要缺失时复用 Hook 明确记录的提炼父会话，直接确认的普通项目不被覆盖', t => {
  const f = fixture(t), id = f.global('子会话');
  f.put('root', project);
  f.put('ordinary');
  const deliveries = ['child', 'ordinary'].map(conversationId => ({
    memoryId: id, eventType: 'delivered', channel: 'context_reminder', conversationId,
    isSubsession: true, parentConversationId: 'root', workspaceHash: f.hash
  }));
  assert.equal(recordMemoryEvents(deliveries, f.at(29, 1)).inserted, 2);
  f.attribute();
  const events = f.events(id);
  assert.equal(events.filter(e => e.eventType === 'delivered').length, 2);
  assert.deepEqual(events.filter(e => e.evolveExcluded).map(e => e.conversationId), ['child']);
  assert.equal(evaluateMemoryHealth(f.get(id), events, f.at(29, 5)).counts.reminders, 1);
});
