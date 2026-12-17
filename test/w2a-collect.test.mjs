import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { advanceBlueprintStage, BLUEPRINT_REL_PATH, writeBlueprint } from '../src/core/blueprint.mjs';
import { appendEvent, getEventsPath } from '../src/core/events.mjs';
import { EVOLVE_SIGNAL_TYPES, SIGNAL_TYPES } from '../src/core/evolution-contract.mjs';
import {
  getEvolutionSummary, insertFrictionSignals, openEvolutionDb,
  rankWorkspacesByEvolvePending, recordWorkspaceMeta
} from '../src/core/evolution-store.mjs';
import * as collector from '../src/core/friction-collector.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const secret = 'ghp_' + 'aZ09'.repeat(10);
const now = Date.now();
const cid = 'synthetic-collection-0001';
const user = (ts, content) => ({ ts, type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const reply = (ts, content, tool_calls = []) => ({ ts, type: 'PLANNER_RESPONSE', content, tool_calls });
const result = (ts, content) => ({ ts, type: 'GENERIC', content });
const cmd = (ts, command) => reply(ts, '', [{ name: 'run_command', args: { CommandLine: command } }]);
const edit = (ts) => reply(ts, '', [{ name: 'edit_file', args: { TargetFile: 'lib/input.js' } }]);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-collect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'plugin');
  const appDataDir = join(root, 'app');
  const workspaceRoot = join(root, 'repo');
  const logDir = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  for (const dir of [dataDir, logDir, join(workspaceRoot, '.tiangong')]) mkdirSync(dir, { recursive: true });
  const hash = workspaceHash(workspaceRoot);
  const opts = { dataDir, appDataDir, now, workspaceByConversation: { [cid]: hash } };
  const statePath = collector.getFrictionCollectorStatePath(dataDir);
  return {
    ...opts, workspaceRoot, hash, statePath,
    append(...entries) {
      appendFileSync(join(logDir, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    },
    run(overrides = {}) {
      return collector.collectFrictionSignalsOnce({ ...opts, ...overrides });
    },
    db(fn) {
      const db = openEvolutionDb({ dataDir });
      try { return fn(db); } finally { db.close(); }
    },
    rows() {
      return this.db((db) => db.prepare('SELECT * FROM friction_signals ORDER BY id').all())
        .map((r) => ({ ...r, payload: JSON.parse(r.payload_json) }));
    }
  };
}

test('Stop 三种 continue 全采，静默与无关 continue 不采，轮转和重试不重复', (t) => {
  const f = fixture(t);
  const rules = ['stop_require_live_verification', 'stop_require_daily_review', 'stop_require_review_loop'];
  const base = { event: 'Stop', ts: now, conversationId: cid, action: 'continue', reason: '缺少真实入口 ' + secret };
  for (const rule of rules) {
    appendEvent({ ...base, rule }, f);
    appendEvent({ ...base, rule, action: 'silent_skip' }, f);
  }
  appendEvent({ ...base, rule: 'stop_other' }, f);
  appendEvent({ ...base, rule: rules[0], action: 'deny' }, f);
  assert.equal(f.run().signalsByType.degrade_event, 3);
  const rows = f.rows();
  const events = rows.filter((r) => r.signal_type === 'degrade_event');
  assert.deepEqual(events.map((r) => r.payload.reasonCode), rules);
  assert.equal(rows.filter((r) => r.signal_type === 'gate_intercept').length, 1);
  assert.ok(events.every((r) => r.payload.source === 'stop' && r.workspace_hash === f.hash && r.target === 'missing_entry'));
  assert.equal(JSON.stringify(rows).includes(secret), false);
  const file = getEventsPath(f.dataDir);
  writeFileSync(file, readFileSync(file, 'utf8').trim().split('\n').reverse().join('\n') + '\n');
  assert.equal(f.run().inserted, 0);
  assert.equal(f.rows().length, 4);
});

function blueprint(f, status = 'pending') {
  const path = join(f.workspaceRoot, BLUEPRINT_REL_PATH);
  writeBlueprint(path, {
    // 只读调研的真实降级记录，不借旧工程的 completed 标记绕过核验。
    kind: 'research', id: 'bp-sample', workspaceRoot: f.workspaceRoot, status: 'executing', createdAt: now - 1000, updatedAt: now,
    activeConversationId: cid, envCheck: { degradationPlan: '缺少数据库 ' + secret },
    phases: [
      { id: 'A', stages: { verify: { mode: 'degraded', status, degradedReason: '缺少真机设备 ' + secret } } },
      { id: 'B', stages: { verify: { mode: 'degraded', status } } },
      { id: 'C', stages: { verify: { mode: 'live', status: 'completed' } } }
    ]
  });
  return path;
}

test('蓝图推进真实写入独立于快照，后续阶段和重复推进不重复计数', (t) => {
  const f = fixture(t);
  const path = blueprint(f);
  const advance = (phaseId, ts) => advanceBlueprintStage({
    dataDir: f.dataDir, conversationId: cid, workspaceRoot: f.workspaceRoot,
    stage: 'verify', phaseId, status: 'completed', now: ts
  });
  assert.equal(advance('A', now - 2).ok, true);
  assert.equal(advance('A', now - 1).ok, true);
  assert.equal(advance('B', now).ok, true);
  rmSync(path);
  assert.equal(f.run().inserted, 2);
  const rows = f.rows();
  assert.deepEqual(rows.map((r) => r.target), ['missing_device', 'missing_database']);
  assert.ok(rows.every((r) => r.payload.source === 'blueprint' && r.workspace_hash === f.hash && r.conversation_id === cid));
  assert.equal(JSON.stringify(rows).includes(secret), false);
});

test('已登记工作区的蓝图快照可补采既有阶段，同一份阶段事件和快照只保留一次', (t) => {
  const f = fixture(t);
  assert.ok(recordWorkspaceMeta(f.hash, f));
  blueprint(f, 'completed');
  assert.equal(f.run().inserted, 2);
  assert.equal(f.run().signalsByType.degrade_event, 0);
  assert.equal(advanceBlueprintStage({ ...f, stage: 'verify', phaseId: 'A', conversationId: cid, now: now + 1 }).ok, true);
  assert.equal(f.run().inserted, 0);
  assert.equal(f.rows().length, 2);
});

test('收尾、纠正及意图带脱敏原话、上文和可复核定位，同毫秒不同收尾保留各自证据', (t) => {
  const f = fixture(t);
  const previous = '已复核两个步骤。';
  const a = reply(now - 30, 'BLOCKED：缺少数据库，未能完成验证。' + secret);
  const b = reply(now - 30, 'PARTIAL：缺少真实入口，验证已降级。');
  const correction = user(now - 20, '你又忘了输出结论。');
  const intent = user(now - 10, '请记一下，本项目必须先跑回归。');
  f.append(user(now - 60, '检查变动'), reply(now - 50, previous + secret), a, b, correction, intent);
  f.run();
  f.append(reply(now - 9, 'BLOCKED：缺少数据库', [{ name: 'memory_save', args: {} }]),
    result(now - 8, '记忆已保存：项目记忆 #8（当场生效）'), user(now - 7, '继续'));
  f.run();
  const rows = f.rows();
  const ds = rows.filter((r) => r.signal_type === 'degrade_event');
  assert.deepEqual(ds.map((r) => r.payload.category), ['missing_database', 'missing_entry']);
  assert.ok(ds[0].payload.contextSummary.startsWith(previous));
  assert.ok(ds[1].payload.contextSummary.startsWith('BLOCKED'));
  const feedback = rows.find((r) => r.signal_type === 'user_feedback' && r.target === 'missing_conclusion');
  assert.equal(feedback.payload.contextSummary, b.content);
  const memory = rows.find((r) => r.signal_type === 'memory_intent');
  assert.equal(memory.payload.saved, true);
  assert.equal(memory.payload.receipts[0].id, 8);
  for (const [r, msg] of [[ds[0], a], [ds[1], b], [feedback, correction], [memory, intent]]) {
    assert.equal(r.payload.entryHash, collector.transcriptEntryHash(msg));
    assert.ok(r.payload.quote);
    assert.equal(r.processed, 0);
  }
  assert.equal(JSON.stringify(rows).includes(secret), false);
  assert.equal(readFileSync(f.statePath, 'utf8').includes(secret), false);
  for (const kind of ['degrade_event', 'user_feedback', 'memory_intent']) {
    assert.ok(SIGNAL_TYPES.includes(kind) && EVOLVE_SIGNAL_TYPES.includes(kind));
    assert.ok(getEvolutionSummary(f).signalsBreakdown.byTypeUnprocessed[kind] > 0);
  }
});

test('测试命令非零退出统一分类，文件优先来自失败行，保留原始报错指纹与非测试分类', () => {
  const entries = [
    cmd(1, 'npm test'), result(2, 'Command exited with code 1\n✔ test/pass.test.mjs\nℹ failing tests:\ntest at test/item.test.mjs:23:1\nError: Cannot find module x'),
    cmd(3, 'node --test test/item.test.mjs'), result(4, 'Command exited with code 1\nno matching cases'),
    cmd(5, 'python -m pytest -q'), result(6, 'Command exited with code 1\nFAILED tests/test_calc.py::test_one - TypeError'),
    cmd(7, 'echo "npm test"'), result(8, 'Command exited with code 1\nError: Cannot find module x'),
    cmd(9, 'rg something'), result(10, 'Command exited with code 1')
  ];
  const rows = collector.extractTranscriptFrictionSignals(entries, collector.sanitizeSessionState({}, cid), { conversationId: cid });
  assert.deepEqual(rows.map((r) => r.payload.category), ['test_failure', 'test_failure', 'test_failure', 'module_not_found']);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.payload.testFile), ['test/item.test.mjs', 'test/item.test.mjs', 'tests/test_calc.py']);
  assert.notEqual(rows[0].fingerprint, rows[1].fingerprint);
});

test('反复编辑在失败前后交替才转为待审，跨次采集更新同一行，保留跨会话主题', (t) => {
  const f = fixture(t);
  f.append(edit(now - 90), edit(now - 80), edit(now - 70), edit(now - 60));
  assert.equal(f.run().inserted, 1);
  const row = f.rows()[0];
  assert.equal(row.payload.interleavedFailure, false);
  assert.equal(getEvolutionSummary(f).signalsBreakdown.evolvePending, 0);
  assert.deepEqual(rankWorkspacesByEvolvePending(f), []);
  f.db((db) => db.exec('UPDATE friction_signals SET processed=1'));
  f.append(cmd(now - 50, 'node run.js'), result(now - 40, 'Command exited with code 1\nTypeError: invalid item'), edit(now - 30));
  f.run();
  const rows = f.rows().filter((r) => r.signal_type === 'repeat_file_edit');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].uid, row.uid);
  assert.equal(rows[0].payload.interleavedFailure, true);
  assert.equal(rows[0].processed, 0);
  assert.equal(getEvolutionSummary(f).signalsBreakdown.evolvePending, 2);
  const other = ['s1', 's2'].map((conversationId) => ({
    workspaceHash: f.hash, conversationId, ts: now, signalType: 'repeat_file_edit', fingerprint: 'other-file',
    payload: { interleavedFailure: false }
  }));
  assert.equal(insertFrictionSignals(other, f).inserted, 2);
  assert.equal(rankWorkspacesByEvolvePending(f)[0].evolvePending, 4);
});
