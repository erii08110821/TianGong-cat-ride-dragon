/**
 * 第三轮验收的采集与回放边界。使用合成会话、真实送达函数、SQLite 和收件箱。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../src/core/events.mjs';
import {
  collectFrictionSignalsOnce, extractTranscriptFrictionSignals, getFrictionCollectorStatePath, sanitizeSessionState
} from '../src/core/friction-collector.mjs';
import { listInboxProposals, openEvolutionDb, rebuildMemoryIndex, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { saveMemory, updateMemory } from '../src/core/memory-service.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { findTurnMemoryWrites, replayMemoryIntents, replayRecurrenceDelivery } from '../scripts/lib/memory-replay.mjs';

const t0 = Date.now();
const stamp = (s) => new Date(t0 + s * 1000).toISOString();
const user = (s, content = '记一下本项目交付时先检查日志') => ({ type: 'USER_INPUT', created_at: stamp(s), content });
const call = (s, name, args) => ({ type: 'PLANNER_RESPONSE', created_at: stamp(s), tool_calls: [{ name, args }] });
const result = (s, content) => ({ type: 'GENERIC', created_at: stamp(s), content });
const command = 'node check.js';
const failure = (s) => [call(s, 'run_command', { CommandLine: command }), result(s + 1, 'Command exited with code 1.\nParserError: Unexpected token')];
const cid = 'aaaaaaaa-1111-4000-8000-000000000001';
const child = 'bbbbbbbb-1111-4000-8000-000000000002';
const projectId = 'cccccccc-1111-4000-8000-000000000003';
const good = { type: 'user', title: '通用习惯', body: '先检查日志', scope: 'global' };
const saved = '记忆已保存为待批提案 #3';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-log-r3-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'ag');
  const ws = join(root, 'workspace');
  const tgHome = resolveTiangongHomeForData(dataDir);
  const agConfigRoot = join(root, 'config');
  for (const dir of [dataDir, appDataDir, ws, tgHome, agConfigRoot]) mkdirSync(dir, { recursive: true });
  const env = process.env;
  Object.assign(env, {
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    TIANGONG_HOME: tgHome, PLUGIN_DATA: dataDir, CLAUDE_CONFIG_DIR: join(root, 'absent-claude'),
    ANTIGRAVITY_CDP_PORT_FILE: join(root, 'absent-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  });
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  for (const k of ['BG_UPDATER', 'QUOTA_SAMPLER', 'PRICING_SYNC', 'CACHE_MONITOR', 'CONTEXT_LEDGER', 'EVOLUTION', 'SESSION_SEARCH', 'REMINDER_ENGINE', 'PRODUCT_MIGRATION']) {
    env['TIANGONG_DISABLE_' + k] = '1';
  }
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ modules: { devServers: { autoEnableCdp: false } } }));
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT DEFAULT '', workspace_uris TEXT DEFAULT '', project_id TEXT DEFAULT '', parent_conversation_id TEXT DEFAULT '', agent_name TEXT DEFAULT '', last_modified_time TEXT DEFAULT '')");
  const ctx = { dataDir, appDataDir, agConfigRoot, settings: loadSettings({ dataDir }), scratchDir: join(root, 'scratch'), now: t0 + 3600000 };
  return {
    root, ws, tgHome, ctx, dataDir, appDataDir,
    summary(id, project = 'other', parent = '', name = '') {
      db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, project_id, workspace_uris, parent_conversation_id, agent_name) VALUES (?, ?, ?, ?, ?)')
        .run(id, project, project ? JSON.stringify([pathToFileURL(ws).href]) : '', parent, name);
    },
    write(id, entries) {
      const dir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
      for (const file of ['transcript.jsonl', 'transcript_full.jsonl']) writeFileSync(join(dir, file), text);
    },
    collect(sec) {
      const r = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + sec * 1000, skipIfLocked: false });
      assert.equal(r.skipped, false);
      assert.equal(r.reason, undefined);
      return r;
    },
    state: () => JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8')),
    count() {
      const conn = openEvolutionDb({ dataDir });
      try { return conn.prepare('SELECT count(*) AS n FROM friction_signals WHERE conversation_id = ?').get(cid).n; }
      finally { conn.close(); }
    },
    gate(n) {
      appendEvent({ id: 'gate-' + n, event: 'PreToolUse', action: 'deny', conversationId: cid, ts: t0 + n, rule: 'test_guard', target: 'file' + n }, { dataDir });
    },
    replay(entries) {
      this.summary(cid);
      this.write(cid, [user(0), ...entries, user(1000, '继续')]);
      return replayMemoryIntents({ sample: { intents: [{ conversationId: cid, at: stamp(0) }] }, appDataDir, dataDir, now: ctx.now }).results[0];
    },
    delivery({ entries, worker = false, at = stamp(31), adoptedMs = t0 + 10000, commands = [] }) {
      const mem = upsertProjectMemory({
        scope: 'global', title: '脚本注意事项', guidance: '执行前检查', memoryType: 'lesson', tier: 'T2',
        keywords: ['脚本转义'], commands, hosts: ['antigravity'], errorCategories: ['pwsh_parser_error']
      }, { dataDir, now: t0 + 10000 });
      const wsHash = workspaceHash(ws);
      rebuildMemoryIndex(wsHash, { dataDir });
      this.summary(cid);
      this.summary(child, 'other', cid, 'helper');
      this.write(cid, entries);
      const ev = { conversationId: worker ? child : cid, childSession: worker, workspaceHash: wsHash, category: 'pwsh_parser_error', command, at, signalId: 1 };
      return replayRecurrenceDelivery({ sample: { events: [ev] }, memoryId: mem.id, ctx, adoptedMs }).sessions[0];
    }
  };
}

test('W1R3-16 摘要分阶段补齐时，项目为空从头等待，提炼会话不入库', (t) => {
  const f = fixture(t);
  updateTiangongConfig({ evolve: { projectId } }, f.tgHome);
  f.write(cid, failure(1));
  f.gate(1);
  f.collect(5);
  f.summary(cid, '');
  f.collect(305);
  assert.equal(f.count(), 0);
  assert.equal(f.state().sessions[cid].evolvePending.checks, 1);
  f.summary(cid, projectId);
  f.collect(605);
  assert.equal(f.state().sessions[cid].evolveExcluded, true);
  assert.equal(f.count(), 0);
});

for (const [project, expected] of [[projectId, 0], ['other', 3]]) {
  test('W1R3-16 超时补采后无新增也复查，确认后正式线索数为 ' + expected, (t) => {
    const f = fixture(t);
    updateTiangongConfig({ evolve: { projectId } }, f.tgHome);
    f.write(cid, [user(0), ...failure(1)]);
    f.gate(1);
    for (let i = 0; i <= 6; i++) f.collect(5 + i * 300);
    assert.equal(f.count(), 0);
    assert.equal(listInboxProposals({ dataDir: f.dataDir }).length, 0);
    f.summary(cid, project);
    f.collect(2105);
    f.collect(2405);
    assert.equal(f.state().sessions[cid].evolveExcluded, expected === 0);
    assert.equal(f.count(), expected);
    assert.equal(listInboxProposals({ dataDir: f.dataDir }).length, expected === 0 ? 0 : 1);
  });
}

for (const n of [110, 201]) {
  test('W1R3-17 滚动重读按 uid 去重，未判事件不提前入库，确认后保留 ' + n + ' 条', (t) => {
    const f = fixture(t);
    updateTiangongConfig({ evolve: { projectId } }, f.tgHome);
    f.summary(cid);
    const cfg = join(f.tgHome, 'config.json');
    const goodConfig = readFileSync(cfg);
    writeFileSync(cfg, '{"evolve":');
    const first = n === 110 ? 110 : 190;
    for (let i = 0; i < 200 - first; i++) appendEvent({ id: 'info-' + i, action: 'info', event: 'PreToolUse', reason: 'control '.repeat(70), ts: t0 + i }, { dataDir: f.dataDir });
    for (let i = 0; i < first; i++) f.gate(i);
    assert.equal(f.collect(5).deferredEvents, first);
    appendEvent({ id: 'roll', action: 'info', event: 'PreToolUse', ts: t0 + 200 }, { dataDir: f.dataDir });
    for (let i = first; i < n; i++) f.gate(i);
    f.collect(305);
    const deferred = f.state().deferredEvents;
    assert.equal(new Set(deferred.map((s) => s.uid)).size, Math.min(n, 200));
    assert.equal(deferred.length, Math.min(n, 200));
    assert.equal(f.count(), 0);
    writeFileSync(cfg, goodConfig);
    f.collect(605);
    f.collect(905);
    assert.equal(f.count(), n);
  });
}

test('W1R3-16 窗口外事件超时补采后，正式入库失败保留待判行，下一轮重试', (t) => {
  const f = fixture(t);
  updateTiangongConfig({ evolve: { projectId } }, f.tgHome);
  f.gate(42);
  for (let i = 0; i <= 6; i++) f.collect(5 + i * 300);
  assert.equal(f.count(), 0);
  f.summary(cid);
  const conn = openEvolutionDb({ dataDir: f.dataDir });
  try {
    conn.exec("CREATE TRIGGER stop_insert BEFORE INSERT ON friction_signals BEGIN SELECT RAISE(ABORT, 'busy'); END");
    const res = collectFrictionSignalsOnce({ dataDir: f.dataDir, appDataDir: f.appDataDir, now: t0 + 2105000 });
    assert.equal(res.ok, false);
    assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM evolve_pending_signals').get().n, 1);
    conn.exec('DROP TRIGGER stop_insert');
  } finally {
    conn.close();
  }
  assert.equal(f.collect(2405).heldSignals, 0);
  assert.equal(f.count(), 1);
});

test('W1R3-16 旧版超时写出的否定缓存不可阻止重新核对所属项目', (t) => {
  const f = fixture(t);
  updateTiangongConfig({ evolve: { projectId } }, f.tgHome);
  const legacy = { sessions: { [cid]: { evolveChecked: true, evolveExcluded: false } } };
  writeFileSync(getFrictionCollectorStatePath(f.dataDir), JSON.stringify(legacy));
  f.summary(cid, projectId);
  f.write(cid, failure(1));
  f.collect(5);
  assert.equal(f.count(), 0);
  assert.equal(f.state().sessions[cid].evolveExcluded, true);
});

test('W1R3-24 早开会话按第二轮用户输入判定复发前提醒', (t) => {
  const s = fixture(t).delivery({ entries: [user(0, '开始'), user(20, '检查脚本转义'), ...failure(30)] });
  assert.equal(s.coveredRecurrences, 1);
  assert.equal(s.reminders[0].fired, false);
  assert.equal(s.pass, true);
});

test('W1R3-24 复发前的命令拦截也算提醒，采纳前的关键词和复发后的提醒不倒算', (t) => {
  const before = fixture(t).delivery({ entries: [user(0, '脚本转义'), ...failure(30)], commands: ['node check.js'] });
  assert.equal(before.pass, true);
  const after = fixture(t).delivery({ entries: [user(0, '脚本转义'), ...failure(30)] });
  assert.equal(after.pass, false);
  assert.equal(after.reminders[0].fired, true);
});

test('W1R3-24 同批多工具结果仅在全部返回后提醒，不倒算到第二个失败', (t) => {
  const f = fixture(t);
  const events = [1, 2].map((n) => ({
    conversationId: cid, childSession: false, workspaceHash: workspaceHash(f.ws),
    category: 'pwsh_parser_error', command, at: stamp(30 + n), signalId: n
  }));
  const mem = upsertProjectMemory({ scope: 'global', title: '脚本检查', guidance: '检查日志', tier: 'T2', memoryType: 'lesson', errorCategories: ['pwsh_parser_error'] }, f.ctx);
  rebuildMemoryIndex(workspaceHash(f.ws), f.ctx);
  f.summary(cid);
  f.write(cid, [user(0), ...failure(30), failure(31)[1]]);
  const [s] = replayRecurrenceDelivery({ sample: { events }, memoryId: mem.id, ctx: f.ctx, adoptedMs: t0 + 10000 }).sessions;
  assert.equal(s.coveredRecurrences, 0);
  assert.equal(s.reminders.filter((r) => r.fired).length, 1);
});

test('W1R3-25 只有采纳、派工和首次复发严格有序才判通过', (t) => {
  const cases = [[20, 31, 10], [31, 31, 10], [20, 0, 10], [20, 31, 0], [0, 31, 0], [10, 31, 10], [30.001, 30.002, 10]];
  const rows = cases.map(([dispatch, event, adoption]) => {
    const c = call(dispatch, 'swarm', { action: 'add', name: 'helper', brief: '检查脚本' });
    c.created_at = dispatch ? stamp(dispatch) : '';
    const s = fixture(t).delivery({ worker: true, entries: [user(0), c], at: event ? stamp(event) : '', adoptedMs: adoption ? t0 + adoption * 1000 : 0 });
    return [s.ownDispatchBeforeRecurrence, s.pass];
  });
  assert.deepEqual(rows, [true, false, false, false, false, false, true].map((v) => [v, v]));
});

test('A3 工具失败不等于记忆确定未写入，超时与取消不得推断写入去向', () => {
  const cases = [
    [result(2, 'Error: tool execution timed out'), 'unknown'],
    [{ ...result(2, saved), status: 'CANCELLED' }, 'unknown'],
    [{ ...result(2, saved), is_error: true }, 'unknown'],
    [result(2, '记忆未保存：参数无效'), 'failed'],
    [result(2, saved), 'ok']
  ];
  for (const [entry, expected] of cases) {
    const writeTrace = new Map();
    extractTranscriptFrictionSignals([user(0), call(1, 'memory_save', good), entry],
      sanitizeSessionState(null, cid), { now: t0 + 4000, writeTrace });
    assert.deepEqual([...writeTrace.values()].flat().map(item => item.status), [expected]);
  }
});

test('W1R3-26 空参、超时或无结果不能靠猜测写入去向通过回放', (t) => {
  const rows = [[], [result(6, 'Error: tool execution timed out')], [result(6, saved)]].map((tail, i) =>
    fixture(t).replay([call(5, 'memory_save', i === 1 ? good : {}), ...tail]));
  assert.deepEqual(rows.map((r) => r.pass), [false, false, false]);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.saved, r.inbox]), [[false, 'created'], [false, 'created']]);
  assert.equal(rows.some((r) => r.destination.includes('cross_project_preference')), false);
  const f = fixture(t);
  const invalid = { type: 'feedback', title: '发版说明', body: 'x', why: 'y', howToApply: 'z', workspaceRoot: f.ws };
  assert.equal(f.replay([call(5, 'memory_save', invalid), result(6, '记忆已保存：项目记忆 #3')]).pass, false);
  const inconsistent = fixture(t).replay([call(5, 'memory_save', good), result(6, '记忆已保存为待批提案 #2（仓库共享经验，批准后生效）')]);
  assert.equal(inconsistent.pass, false);
});

test('W1R3-27 只认本轮天工工具配对成功，未知、失败和其他服务都兜底', (t) => {
  const f = fixture(t);
  const save = call(3, 'memory_save', good);
  const wrapper = (ServerName) => call(3, 'call_mcp_tool', { ServerName, ToolName: 'memory_save', Arguments: good });
  const cases = [
    [save], [save, result(4, 'Error: tool execution timed out')], [save, result(4, '记忆未保存：上次返回“记忆已保存”')],
    [wrapper('elsewhere'), result(4, saved)], [call(3, 'mcp_unrelated_memory_save', good), result(4, saved)],
    [save, result(4, '记忆已修订：项目记忆 #1 已修订')], [save, user(4), result(5, saved)],
    [wrapper('tiangong_tiangong'), result(4, 'Created At: ' + stamp(3) + '\nCompleted At: ' + stamp(4) + '\n' + saved)]
  ];
  const ids = cases.map((entries, index) => {
    const id = cid.slice(0, -1) + index;
    f.summary(id);
    f.write(id, [user(0), ...entries, user(10, '继续')]);
    return id;
  });
  const live = f.collect(60);
  assert.equal(live.signalsByType.memory_intent, 9);
  const proposals = listInboxProposals({ dataDir: f.dataDir, status: 'pending' });
  assert.deepEqual(ids.map((id) => proposals.filter((p) => p.evidence.conversationId === id).length), [1, 1, 1, 1, 1, 1, 2, 0]);
  const state = sanitizeSessionState(null, cid);
  extractTranscriptFrictionSignals([user(0), save], state, { now: t0 + 4000 });
  const next = sanitizeSessionState(JSON.parse(JSON.stringify(state)), cid);
  const [intent] = extractTranscriptFrictionSignals([result(6, saved), user(7, '结束')], next);
  assert.equal(intent.payload.saved, true);
});

test('W1R3-27 并行调用按工具编号配对，不能把别的工具结果当成成功', () => {
  const planner = call(1, 'memory_save', good);
  planner.tool_calls[0].id = 'own';
  planner.tool_calls.push({ id: 'other', name: 'read_file', args: { Path: 'result.txt' } });
  const entries = [user(0), planner, { ...result(2, saved), tool_call_id: 'other' }, { ...result(3, '记忆未保存：已关闭'), tool_call_id: 'own' }, user(4, '继续')];
  const [intent] = extractTranscriptFrictionSignals(entries, sanitizeSessionState(null, cid));
  assert.equal(intent.payload.saved, false);
  assert.deepEqual(findTurnMemoryWrites(entries, t0).map((w) => w.status), ['failed']);
});

test('W1R3-27 直接调用明确来自其他服务、修订回执编号不符时均不吞掉补记', (t) => {
  const other = call(2, 'memory_save', good);
  other.tool_calls[0].server_name = 'elsewhere';
  const update = call(2, 'memory_update', { id: 4, reason: '补充要求', body: '先检查路径' });
  const rows = [fixture(t).replay([other, result(3, saved)]), fixture(t).replay([update, result(3, '记忆已修订：项目记忆 #5 已修订')])];
  assert.deepEqual(rows.map((r) => [r.saved, r.inbox]), [[false, 'created'], [false, 'created']]);
});

test('W1R3-28 整批、增量与回放对十分钟边界和普通工具活动的判断一致', () => {
  const rows = [599, 600, 601].map((gap) => {
    const head = [user(0), call(10, 'read_file', { Path: 'demo.md' }), result(510, 'ok')];
    const tail = [call(510 + gap, 'memory_save', good), result(511 + gap, saved), user(1200, '继续')];
    const state = sanitizeSessionState(null, cid);
    const now = t0 + 1300000;
    const whole = extractTranscriptFrictionSignals([...head, ...tail], sanitizeSessionState(null, cid), { now });
    const part = extractTranscriptFrictionSignals(head, state, { now: t0 + (510 + gap) * 1000 });
    part.push(...extractTranscriptFrictionSignals(tail, sanitizeSessionState(state, cid), { now }));
    const writes = findTurnMemoryWrites([...head, ...tail], t0);
    return [whole[0].payload.saved, part[0].payload.saved, writes.length];
  });
  assert.deepEqual(rows, [[true, true, 1], [false, false, 0], [false, false, 0]]);
});

test('W1R3-29 按真实修订回执中的编号核对当轮去向，编号不符或信息不足留待核验', (t) => {
  const f = fixture(t);
  const original = saveMemory({ type: 'project', title: '上线流程', body: '检查一次', why: '减少失败', howToApply: '发版前', workspaceRoot: f.ws }, f.ctx);
  assert.equal(original.ok, true);
  const patch = { id: original.id, reason: '加一道检查', body: '检查两次' };
  const changed = updateMemory(patch, f.ctx);
  assert.equal(changed.ok, true);
  const tool = call(5, 'memory_update', patch);
  const receipt = result(6, '记忆已修订：' + changed.message);
  const ok = fixture(t).replay([tool, receipt]);
  assert.equal(ok.saved, true);
  assert.equal(ok.pass, true);
  assert.equal(ok.destination, 'memory_update:project_private:immediate');
  assert.equal(fixture(t).replay([call(5, 'memory_update', { ...patch, id: patch.id + 1 }), receipt]).pass, false);
  assert.equal(fixture(t).replay([tool, result(6, '记忆已修订：#' + patch.id)]).pass, false);
});
