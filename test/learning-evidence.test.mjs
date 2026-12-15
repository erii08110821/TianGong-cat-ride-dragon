import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { commandOutcome, outputContract, matchesOperation } from '../src/core/memory-outcome.mjs';
import { inspectLearningTurns } from '../src/core/learning-evidence.mjs';
import { renderSessionStartIndex, selectSubSessionEntries } from '../src/core/memory-delivery-format.mjs';

const start = Date.parse('2026-12-15T01:00:00Z');
const contract = outputContract('验收必须退出码零且输出 CHECK: COMPLETE 才通过。');
const root = resolve('synthetic');
const receipt = (line, extras = {}) => ({ type: 'GENERIC', status: 'DONE', ts: start + 12,
  content: `Command exited with code 0.\n\nCommand output:\n${line}\n`, ...extras });
const triggers = [{ kind: 'command', value: 'node verify.mjs' }];
const memory = { adoptedMs: start, triggers, commands: ['node verify.mjs'], paths: [],
  versions: [{ id: 1, ts: start, valid: true, output: contract, triggers }] };
const request = { type: 'PLANNER_RESPONSE', ts: start + 10, status: 'DONE', model: 'test-model',
  tool_calls: [{ name: 'run_command', args: { CommandLine: 'node verify.mjs' } }] };
const answer = { type: 'PLANNER_RESPONSE', ts: start + 80, status: 'DONE', model: 'test-model', content: '已完成' };
const check = (entries, history = [], more = {}) => inspectLearningTurns({
  entries: [{ type: 'USER_INPUT', ts: start + 1 }, ...entries, answer], memory, history,
  since: start, now: start + 100, complete: true, ended: true, workspaceRoot: root, ...more
});

test('退出码零只证明执行，验收须匹配当前修订的完整输出行', () => {
  assert.ok(contract);
  assert.equal(outputContract('验收输出行：CHECK: COMPLETE'), contract);
  const ok = receipt('CHECK: COMPLETE');
  assert.equal(commandOutcome(ok, contract), 'verified');
  assert.equal(commandOutcome(ok, ''), 'executed');
  for (const text of ['CHECK: INCOMPLETE; rejected=2', '预期 CHECK: COMPLETE', 'CHECK: COMPLETE-NOT']) {
    assert.equal(commandOutcome(receipt(text), contract), 'mismatch');
  }
  assert.equal(commandOutcome(receipt('CHECK: COMPLETE', { truncated_fields: ['content'] }), contract), 'unknown');
  assert.equal(commandOutcome(ok, outputContract('验收输出行：A\n验收输出行：B')), 'unknown');
  for (const status of ['CANCELLED', 'RUNNING', 'ERROR']) assert.notEqual(commandOutcome({ ...ok, status }, contract), 'verified');
  const active = { ...memory, output: contract };
  assert.ok(matchesOperation({ command: `node "${resolve(root, 'verify.mjs')}"` }, active, root));
  for (const command of ['node verify.mjs; node other.mjs', 'echo node verify.mjs', 'node ../verify.mjs']) {
    assert.equal(matchesOperation({ command }, active, root), false);
  }
});

test('未送达也识别机会，保留首次失误和修正结果，纯取阅不算执行', () => {
  const calls = [request, receipt('拒绝'), { ...request, ts: start + 20 }, receipt('CHECK: COMPLETE', { ts: start + 30 })];
  const [row] = check(calls);
  assert.deepEqual([row.retrieval, row.attempts, row.first, row.last, row.repaired], ['none', 2, 'mismatch', 'verified', true]);
  const history = ['session_start', 'context_reminder', 'memory_get', 'context_reminder'].map((channel, i) => ({ channel, ts: start + 2 + i }));
  assert.equal(check([], history).length, 0);
  assert.equal(check(calls, history)[0].retrieval, 'prompted');
  assert.equal(check(calls, history)[0].repeated, 1);
  assert.equal(check(calls, history.slice(2))[0].retrieval, 'requested');
  assert.equal(check(calls, [{ channel: 'memory_file', ts: start + 2 }])[0].retrieval, 'file');
  assert.equal(check(calls, history, { ended: false })[0].outcome, 'unknown');
  assert.equal(check(calls, history, { complete: false })[0].outcome, 'unknown');
  assert.equal(check([request], history)[0].outcome, 'unknown');
  const versions = [...memory.versions, { ...memory.versions[0], ts: start + 16, id: 2 }];
  assert.equal(check(calls, history, { memory: { ...memory, versions } })[0].outcome, 'unknown');
});

test('同名项目例外和外部原件保留区别，明确只读不附无关宿主命令经验', () => {
  const entries = [
    { id: 1, title: '宿主引号', hosts: ['antigravity'], commands: ['node -e'], memoryType: 'lesson' },
    { id: 2, title: '交接联', scope: 'project_private', pathGlobs: ['lib/*.js'] },
    { id: 3, title: '交接联', scope: 'global', sourceType: 'external' },
    { id: 4, title: '其他操作', scope: 'global', pinned: true }
  ];
  const index = renderSessionStartIndex(entries, { taskText: '编辑 lib/a.js' });
  assert.deepEqual(index.ids.slice(0, 2), [4, 2]);
  assert.match(index.text, /交接联【项目私有】/);
  assert.match(index.text, /交接联【外部只读】/);
  const select = taskText => selectSubSessionEntries(entries, { taskText }).map(s => s.entry.id);
  assert.deepEqual(select('只读解释 lib/a.js，不运行命令'), []);
  assert.deepEqual(select('编辑 lib/a.js'), [2, 1]);
  assert.deepEqual(select('只读处理交接联'), [2, 3]);
});
