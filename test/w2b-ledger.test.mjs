import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  acquireExclusiveLock, backfillDispatchBriefConversations, consumeMemoryFeedbackSignals,
  insertFrictionSignals, listMemoryEvents, openEvolutionDb, recordMemoryEvents, releaseExclusiveLock,
  dispatchCandidateKey, upsertProjectMemory, updateMemoryContent
} from '../src/core/evolution-store.mjs';
import { collectClusterEvidence, markWorkspaceEvolveReviewed, scanWorkspaceEvolution } from '../src/core/evolution-scan.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const start = Date.parse('2026-06-08T12:00:00Z');
const at = n => start + 1000 * n;
const secret = 'Synthetic' + 'Only' + '46809';
const regexError = 'rg: regex parse error: error: unclosed group';
const shell = {
  category: 'powershell_cli', memoryType: 'lesson', keywords: ['pwsh', 'ParserError', 'SyntaxError'],
  errorCategories: ['pwsh_parser_error', 'inline_script_syntax']
};
const response = (n, content, tool_calls = []) => ({ type: 'PLANNER_RESPONSE', ts: at(n), content, tool_calls });
const user = (n, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', ts: at(n), content });
const run = command => ({ name: 'run_command', args: { CommandLine: command } });
const result = (n, content) => ({ type: 'GENERIC', ts: at(n), content });

async function fixture(t) {
  const home = mkdtempSync(join(process.env.TIANGONG_HOME, 'ledger-'));
  const folder = name => mkdirSync(join(home, name), { recursive: true });
  const workspaceRoot = folder('repo');
  const hash = workspaceHash(workspaceRoot);
  const ctx = {
    now: at(3600), dataDir: folder('plugin'), appDataDir: folder('ag'), workspaceRoot,
    workspaceRoots: new Map([[hash, workspaceRoot]])
  };
  const summaries = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    summaries.close();
    rmSync(home, { force: true, recursive: true });
  });
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, last_modified_time TEXT)');
  const summary = (cid, { parent = '', status = 'IDLE', root = workspaceRoot, last = 20 } = {}) =>
    summaries.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?)')
      .run(cid, parent, pathToFileURL(root).href, 'project', 'CASCADE_RUN_STATUS_' + status, new Date(at(last)).toISOString());
  const transcript = (cid, rows) => {
    const logs = join(ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  let next = 0;
  function memory(patch = {}) {
    const r = upsertProjectMemory({
      scope: 'project_private', workspaceHash: hash, title: '合成条目' + ++next, category: 'other',
      guidance: '请核实环境后再操作', ...patch
    }, { ...ctx, now: start });
    assert.ok(r.id);
    return r.id;
  }
  function signal(signalType, n, conversationId, payload, patch = {}) {
    const r = insertFrictionSignals([{
      signalType, conversationId, uid: 'e-' + ++next, ts: at(n), workspaceHash: hash,
      target: payload.command || payload.category || '', payload, ...patch
    }], ctx);
    assert.equal(r.inserted, 1);
  }
  function deliver(memoryId, conversationId, n = 1, channel = 'session_start', detail = {}) {
    recordMemoryEvents([{ eventType: 'delivered', ts: at(n), workspaceHash: hash, memoryId, conversationId, channel, detail }], ctx);
  }
  function query(sql) {
    const db = openEvolutionDb(ctx);
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  const events = id => listMemoryEvents(id, ctx).filter(e => e.detail.source === 'attribution').reverse();
  const attribute = async opts => {
    const { runMemoryAttribution } = await import('../src/core/memory-attribution.mjs');
    return runMemoryAttribution({ ...ctx, ...opts });
  };
  return { home, ctx, hash, summary, transcript, memory, signal, deliver, query, events, attribute };
}

test('按采纳与送达事实逐行归因，旧命中、同刻、已审行和错项目独立，复发留在 scan 而不进入审阅', async t => {
  const f = await fixture(t);
  const id = f.memory(shell);
  const fail = (n, patch = {}) => f.signal('cmd_fail', n, 'a', {
    command: 'python -c "print(\\"synthetic\\")" --password ' + secret, errorSummary: 'ParserError: unexpected token'
  }, patch);
  fail(-1); fail(0); fail(1); fail(2); fail(3, { processed: 1 }); fail(4, { workspaceHash: 'elsewhere' });
  f.signal('memory_hit', 2, 'a', { ids: [id] });
  f.signal('cmd_fail', 4, 'a', { command: 'rg -n "abc("', errorSummary: regexError });
  f.signal('cmd_fail', 5, 'a', { command: 'node script.js', errorSummary: regexError });
  f.signal('cmd_fail', 6, 'b', { command: 'node script.js', errorSummary: 'invalid regular expression' });
  f.signal('cmd_fail_then_fix', 8, 'a', {
    failedTs: at(4), failedCommand: 'rg -n "abc("', successCommand: 'rg -n "abc"'
  });
  const scan0 = scanWorkspaceEvolution(f.ctx);
  assert.equal((await f.attribute()).ok, true);
  const events = f.events(id);
  assert.deepEqual(events.map(e => [e.eventType, e.channel, e.detail.signalId]), [
    ['missed', '', 3], ['missed', '', 4], ['failed', 'memory_hit', 5],
    ['failed', 'memory_hit', 8], ['failed', 'memory_hit', 9]
  ]);
  assert.equal(events.at(-1).detail.deliverySignalId, 7);
  assert.ok(events[0].detail.features.some(x => x.kind === 'command' && x.value === 'python -c :escaped_quote'));
  assert.ok(events[3].detail.features.some(x => x.kind === 'error_category' && x.value === 'regex_parse_error'));
  assert.doesNotMatch(JSON.stringify(events), new RegExp(secret));
  assert.deepEqual(f.query('SELECT processed FROM friction_signals ORDER BY id').map(x => x.processed),
    [0, 0, 2, 2, 1, 0, 0, 2, 2, 0, 2]);
  const scan = scanWorkspaceEvolution(f.ctx);
  assert.equal(scan.totals.attributedSignals, 5);
  assert.equal(scan.clusters.find(x => x.category === 'pwsh_parser_error').count, 2);
  assert.equal(scan.clusters.find(x => x.category === 'pwsh_parser_error').relatedMemories[0].recurrenceCount, 3);
  assert.ok(scan.recurrences.some(x => x.category === 'regex_parse_error' && x.relatedMemories[0].deliveredCount === 1));
  assert.equal(collectClusterEvidence({ ...f.ctx, clusterKey: 'cmd_fail:regex_parse_error:rg', signalId: 8 }).found, true);
  assert.equal(markWorkspaceEvolveReviewed({ ...f.ctx, ...scan0.review }).marked, 3);
  assert.equal(markWorkspaceEvolveReviewed({ ...f.ctx, ...scan0.review }).marked, 0);
  assert.equal((await f.attribute()).inserted, 0);
  assert.deepEqual(f.events(id), events);
});

test('派工未回填不算父会话送达，迟到回填原位修正，重复采集不加账，当前触发器不改写历史', async t => {
  const f = await fixture(t);
  const id = f.memory(shell);
  f.signal('memory_delivery', 1, '', { ids: [id], channel: 'dispatch_brief', workerName: 'child', parentConversationId: 'parent', isSubsession: true });
  consumeMemoryFeedbackSignals(f.ctx);
  for (const cid of ['parent', 'worker']) f.signal('cmd_fail', 2, cid, { command: 'node -e "x"', category: 'inline_script_syntax' });
  assert.equal((await f.attribute()).inserted, 2);
  const before = f.events(id);
  assert.deepEqual(before.map(e => e.eventType), ['missed', 'missed']);
  f.summary('worker', { parent: 'parent' });
  assert.equal(backfillDispatchBriefConversations({ ...f.ctx,
    resolveChildren: () => [{ conversationId: 'worker', agentName: 'child' }]
  }).updated, 1);
  assert.equal((await f.attribute()).updated, 1);
  const after = f.events(id);
  assert.deepEqual(after.map(e => e.id), before.map(e => e.id));
  const worker = after.find(e => e.conversationId === 'worker');
  assert.equal(worker.isSubsession, true);
  assert.equal(worker.parentConversationId, 'parent');
  assert.equal(worker.eventType, 'failed');
  assert.equal(after.find(e => e.conversationId === 'parent').eventType, 'missed');
  assert.ok(worker.detail.deliveryId);
  assert.equal((await f.attribute()).updated, 0);
});

test('会话有真实操作才记用到，未结束不记守住，晚到失败撤销结论，误送只算情境提醒', async t => {
  const f = await fixture(t);
  const id = f.memory({ commands: ['python -c'] });
  for (const cid of ['clean', 'busy', 'ignored', 'empty', 'no-result', 'fail', 'quote', 'get']) {
    f.summary(cid, { status: cid === 'busy' ? 'RUNNING' : 'IDLE' });
    f.deliver(id, cid, 1, cid === 'get' ? 'memory_get' : cid === 'ignored' || cid === 'empty' ? 'context_reminder' : 'session_start',
      { trigger: { kind: 'command', value: 'python -c' } });
  }
  const cmd = response(3, '', [run('python -c "print(2)"')]);
  const done = response(7, '处理完成');
  const success = [user(2, '核对输出'), cmd, result(5, 'Command exited with code 0\n2'), done];
  f.transcript('clean', success);
  f.transcript('busy', success);
  f.transcript('ignored', [user(2, '只需讨论做法'), done]);
  f.transcript('no-result', [cmd, done]);
  f.transcript('fail', [cmd, result(5, 'Command exited with code 1\nTypeError: wrong type'), done]);
  f.signal('cmd_fail', 5, 'fail', { command: 'python -c "print(2)"', category: 'runtime_error' });
  f.transcript('quote', [user(2, '审核'), response(5, '根据天工记忆 #' + id + ' 的建议，已核实。')]);
  f.transcript('get', [user(2, '审核'), done]);
  assert.equal((await f.attribute()).ok, true);
  const states = () => Object.groupBy(f.events(id), e => e.conversationId);
  assert.deepEqual(states().clean.map(e => e.eventType), ['used', 'held']);
  assert.deepEqual(states().busy.map(e => e.eventType), ['used']);
  assert.deepEqual(states().ignored.map(e => e.eventType), ['misdelivered']);
  assert.equal(states().ignored[0].detail.trigger.value, 'python -c');
  assert.deepEqual(states().quote.map(e => e.eventType), ['used']);
  assert.deepEqual(states().get.map(e => e.eventType), ['used']);
  assert.equal(states().empty, undefined);
  assert.equal(states()['no-result'], undefined);
  assert.deepEqual(states().fail.map(e => e.eventType), ['failed']);
  f.summary('busy');
  f.signal('cmd_fail', 6, 'clean', { command: 'python -c "x"', category: 'inline_script_syntax' });
  f.transcript('ignored', success);
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(states().clean.map(e => e.eventType), ['used', 'failed']);
  assert.deepEqual(states().busy.map(e => e.eventType), ['used', 'held']);
  assert.deepEqual(states().ignored.map(e => e.eventType), ['used', 'held']);
});

test('反馈按主题关联并区分明确纠正，蓝图无独立归属时不关联对话，模型说明过时按修订去重', async t => {
  const f = await fixture(t);
  const id = f.memory({ sourceEvidence: { topicKeys: ['user_feedback:still_wrong', 'degrade_event:missing_device'] } });
  const different = f.memory({ keywords: ['仍旧不符合要求'] });
  f.deliver(id, 'feedback');
  f.signal('user_feedback', 2, 'feedback', { quote: '仍旧不符合要求', category: 'still_wrong' });
  f.signal('user_feedback', 3, 'feedback', { quote: '记忆 #' + id + ' 已经过时，先不要沿用', category: 'still_wrong' });
  f.signal('degrade_event', 4, 'feedback', {
    source: 'blueprint', verifiedWorkspaceHash: f.hash, category: 'missing_device', quote: '阶段缺设备'
  });
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).map(e => e.eventType), ['failed', 'failed', 'corrected', 'related']);
  assert.equal(f.events(id).at(-1).conversationId, '');
  assert.deepEqual(f.events(different), []);
  const rev = updateMemoryContent(id, { body: '新内容' }, { ...f.ctx, now: at(6), actor: 'model', reason: '原判断已不适用' });
  assert.equal(rev.ok, true);
  assert.equal((await f.attribute()).inserted, 1);
  assert.equal(f.events(id).at(-1).detail.revisionId, rev.revisionId);
  assert.equal((await f.attribute()).inserted, 0);
});

test('实际采集时先关联再兜底，未关联的纠正仍写入提案', async t => {
  const f = await fixture(t);
  const id = f.memory({ sourceEvidence: { source: 'correction_fallback', category: 'missing_conclusion' } });
  f.summary('turn');
  f.transcript('turn', [user(1, '开始工作'), response(2, '已完成'), user(3, '你又忘了给结论。'), response(4, '已补结论')]);
  const r = collectFrictionSignalsOnce(f.ctx);
  assert.equal(r.signalsByType.user_feedback, 1);
  assert.equal(r.fallbackProposals.created, 0);
  assert.equal((await f.attribute()).ok, true);
  assert.equal(f.events(id)[0].eventType, 'missed');
});

test('已登记项目相对引用和配置事实复核，变化、恢复去重，越界和目录联接不检查', async t => {
  const f = await fixture(t);
  const root = f.ctx.workspaceRoot;
  const outside = join(f.home, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const id = f.memory({ sourceEvidence: { facts: [
    { file: 'settings.json', key: 'app.enabled', value: true },
    { file: 'docs/file.txt' }, { file: '../outside/a' }, { file: 'linked/b' }
  ] } });
  writeFileSync(join(root, 'settings.json'), '{"app":{"enabled":true}}');
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).map(e => e.eventType).sort(), ['anchor_broken', 'anchor_verified']);
  assert.equal((await f.attribute()).inserted, 0);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'file.txt'), 'ok');
  assert.equal((await f.attribute({ now: at(4000) })).inserted, 1);
  assert.equal(f.events(id).at(-1).eventType, 'anchor_verified');
  writeFileSync(join(root, 'settings.json'), '{invalid');
  assert.equal((await f.attribute({ now: at(5000) })).inserted, 0);
  writeFileSync(join(root, 'settings.json'), '{"app":{"enabled":false}}');
  assert.equal((await f.attribute({ now: at(6000) })).inserted, 1);
  assert.equal(f.events(id).at(-1).eventType, 'anchor_broken');
});

test('独占锁和事务异常不吞线索，不重复记账', async t => {
  const f = await fixture(t);
  const id = f.memory(shell);
  f.signal('cmd_fail', 3, 'main', { command: 'pwsh -c bad', category: 'pwsh_parser_error' });
  const lock = acquireExclusiveLock(f.ctx);
  try { assert.equal((await f.attribute()).skipped, true); } finally { releaseExclusiveLock(lock); }
  f.query("CREATE TRIGGER fail_attribution BEFORE UPDATE OF processed ON friction_signals BEGIN SELECT RAISE(ABORT, 'intentional'); END");
  assert.equal((await f.attribute()).ok, false);
  assert.equal(f.query('SELECT processed FROM friction_signals')[0].processed, 0);
  assert.deepEqual(f.events(id), []);
  f.query('DROP TRIGGER fail_attribution');
  assert.equal((await f.attribute()).inserted, 1);
  assert.equal((await f.attribute()).inserted, 0);
});

test('自动命令不能把普通参数或其他类别失败算作失守，送达须早于发起命令而非退出时刻', async t => {
  const f = await fixture(t);
  const id = f.memory({
    ...shell,
    triggers: [{ kind: 'command', value: 'python -c', evidence: { from: 'missed', eventIds: [1] } }]
  });
  f.deliver(id, 'a', 3);
  f.signal('cmd_fail', 4, 'a', { command: 'python -c "1"', category: 'inline_script_syntax', commandTs: at(2) }, { fingerprint: 'a'.repeat(16) });
  f.signal('cmd_fail', 5, 'a', { command: 'python -c "1"', category: 'module_not_found' });
  f.signal('cmd_fail', 6, 'a', { command: 'rg -n "foo\\"bar"', category: 'regex_parse_error' });
  f.signal('cmd_fail', 7, 'a', { command: 'rg -n "foo(bar"', category: 'regex_parse_error' });
  assert.equal((await f.attribute()).ok, true);
  const rows = f.events(id);
  assert.deepEqual(rows.map(e => e.detail.signalId), [1, 3, 4]);
  assert.equal(rows[0].eventType, 'missed');
  assert.ok(rows[0].detail.features.some(x => x.kind === 'fingerprint' && x.value === 'a'.repeat(16)));
  assert.ok(!rows[0].detail.features.some(x => x.kind === 'command'));
  assert.ok(rows[1].detail.features.some(x => x.value === 'rg -n :escaped_quote'));
  assert.ok(!rows[2].detail.features.some(x => x.kind === 'command'));
  const scan = scanWorkspaceEvolution(f.ctx);
  assert.equal(scan.recurrences.find(x => x.category === 'inline_script_syntax').relatedMemories[0].deliveredCount, 0);
});

test('直接否定带编号的记忆可入账，示例、询问、未明确目标的普通反馈不触发冲突', async t => {
  const f = await fixture(t);
  const id = f.memory();
  f.summary('c');
  const quote = '记忆 #' + id + ' 已经过时';
  f.transcript('c', [user(1, '开始工作'), response(2, '已完成'),
    user(3, '如果' + quote + '，怎么办？'), response(4, '暂时不改'),
    user(5, '举例：' + quote + '。'), response(6, '这是示例'),
    user(7, quote + '吗？'), response(8, '正在核查'),
    user(9, quote + '，请停用。'), response(10, '收到')]);
  collectFrictionSignalsOnce(f.ctx);
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).filter(e => e.eventType === 'corrected').map(e => e.ts), [at(9)]);
});

test('命令结果按调用编号配对，跟踪编辑与全文读取，失败工具、跨项目转录及残缺尾行不能生成守住证据', async t => {
  const f = await fixture(t);
  const filePath = join(f.home, 'memory.md');
  const id = f.memory({ filePath, pathGlobs: ['src/*.js'], commands: ['node -e'] });
  for (const cid of ['ok', 'error', 'edit', 'read', 'wait', 'wrong', 'gap']) {
    f.summary(cid, { root: cid === 'wrong' ? f.home : f.ctx.workspaceRoot });
    f.deliver(id, cid);
  }
  const cmd = { ...run('node -e "print()"'), id: 'one' };
  const read = { name: 'read_file', args: { AbsolutePath: filePath }, id: 'two' };
  const finish = response(10, '完成。');
  const results = [response(2, '', [cmd, { ...read, args: { AbsolutePath: join(f.home, 'elsewhere') } }]),
    { ...result(3, 'Command exited with code 0'), tool_call_id: 'two' },
    { ...result(4, 'Command exited with code 1\nSyntaxError'), tool_call_id: 'one' }, finish];
  f.transcript('error', results);
  f.transcript('edit', [response(2, '', [{ name: 'write_file', args: { TargetFile: join(f.ctx.workspaceRoot, 'src', 'app.js') } }]),
    result(3, 'File written successfully'), finish]);
  f.transcript('read', [response(2, '', [read]), { ...result(3, '合成记忆内容'), tool_call_id: 'two' }, finish]);
  const success = [response(4, '', [cmd]), { ...result(6, 'Command exited with code 0'), tool_call_id: 'one' }, finish];
  for (const cid of ['ok', 'wait', 'wrong']) f.transcript(cid, success);
  const tail = join(f.ctx.appDataDir, 'brain', 'wait', '.system_generated', 'logs', 'transcript.jsonl');
  writeFileSync(tail, '{"type":', { flag: 'a' });
  f.transcript('gap', [response(4, '', [run('node -e "print()"'), run('app run')])]);
  const gap = join(f.ctx.appDataDir, 'brain', 'gap', '.system_generated', 'logs', 'transcript.jsonl');
  writeFileSync(gap, '{invalid}\n' + JSON.stringify(result(6, 'Command exited with code 0')) + '\n' +
    JSON.stringify(finish) + '\n', { flag: 'a' });
  assert.equal((await f.attribute()).ok, true);
  const events = f.events(id);
  assert.deepEqual(events.filter(e => e.eventType === 'held').map(e => e.conversationId).sort(), ['edit', 'ok']);
  assert.deepEqual(events.filter(e => e.eventType === 'used').map(e => e.conversationId).sort(), ['edit', 'ok', 'read', 'wait']);
});

test('本会话纠正修订排除守住，撤销修订后重算，否定词和人工修订不算纠正', async t => {
  const f = await fixture(t);
  const id = f.memory({ commands: ['node -e'] });
  assert.ok(updateMemoryContent(id, { body: '独立验证的初始版本' }, { ...f.ctx, now: at(0.5), actor: 'panel', reason: '登记原始条件' }).ok);
  f.summary('update');
  f.deliver(id, 'update', 1, 'session_start');
  f.transcript('update', [user(2, '核对配置'), response(2, '', [run('node -e 1')]), result(3, 'Command exited with code 0'), response(3, '已核对')]);
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).map(e => e.eventType), ['used', 'held']);
  function revision(actor, reason, n) {
    const rev = updateMemoryContent(id, { body: '合成正文 ' + n }, { ...f.ctx, now: at(n), actor, reason, evidence: { conversationId: 'update' } });
    assert.equal(rev.ok, true);
    return rev.revisionId;
  }
  revision('model', '规则未过时，只改描述', 4);
  revision('panel', '该说明过时', 5);
  const other = revision('model', '当前项目已不适用', 6);
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).map(e => e.eventType), ['used', 'corrected']);
  f.query('UPDATE memory_revisions SET rolled_back_ms=' + at(7) + ' WHERE id=' + other);
  assert.equal((await f.attribute()).ok, true);
  assert.deepEqual(f.events(id).map(e => e.eventType), ['used', 'held']);
});

test('蓝图关联的子会话摘要缺失时不能用 sender 冒认，迟到后按原事件回填，转投后撤销', async t => {
  const f = await fixture(t);
  const id = f.memory({ sourceEvidence: { topicKey: 'degrade_event:missing_device' } });
  const parent = '11111111-1111-4111-8111-111111111111';
  const child = 'blueprint-scope-probe';
  f.summary(parent);
  f.transcript(child, [{ type: 'SYSTEM_MESSAGE', ts: at(1), content: 'sender=' + parent }, user(2, '仅供本会话核对')]);
  f.signal('degrade_event', 4, child, {
    source: 'blueprint', category: 'missing_device', quote: '缺少设备',
    verifiedWorkspaceHash: f.hash, blueprintConversationVerified: true
  });
  assert.equal((await f.attribute()).ok, true);
  const first = f.events(id)[0];
  assert.equal(first.eventType, 'related');
  assert.equal(first.conversationId, '');
  assert.doesNotMatch(JSON.stringify(collectClusterEvidence({ ...f.ctx, clusterKey: 'degrade_event:missing_device' })), /仅供本会话核对/);
  f.summary(child, { parent });
  f.deliver(id, child);
  assert.equal((await f.attribute()).updated, 1);
  assert.equal(f.events(id)[0].id, first.id);
  assert.equal(f.events(id)[0].eventType, 'failed');
  f.summary(child, { root: f.home });
  assert.equal((await f.attribute()).updated, 1);
  assert.deepEqual(f.events(id), [first]);
});

test('只有升级时迁入的旧指纹可回溯，普通新增及自动补充触发器不得回投旧事件', async t => {
  const f = await fixture(t);
  const fp = 'a'.repeat(16);
  const old = f.memory({ errorSignatures: [fp] });
  const fresh = f.memory({ errorSignatures: [fp] });
  const learned = f.memory({ triggers: [{ kind: 'error_category', value: 'runtime_error', evidence: { from: 'missed' } }] });
  f.query('UPDATE memory_triggers SET created_ms=' + at(50) + ' WHERE memory_id=' + old);
  f.query('UPDATE memory_triggers SET created_ms=' + at(60) + ' WHERE memory_id IN (' + fresh + ',' + learned + ')');
  f.query("INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('v2_upgrade_report','" + JSON.stringify({ at: at(50), fromVersion: '1', memories: 1 }) + "')");
  f.signal('cmd_fail', 3, 's', { command: 'app run', category: 'runtime_error' }, { fingerprint: fp });
  assert.equal((await f.attribute()).ok, true);
  assert.equal(f.events(old).length, 1);
  assert.deepEqual(f.events(fresh), []);
  assert.deepEqual(f.events(learned), []);
});


test('执行前提醒不是实际命令失败，需本条提醒、同一轮和同一命令的独立成功回执', async t => {
  const f = await fixture(t), id = f.memory({ commands: ['node acceptance.mjs'] });
  const task = run('node acceptance.mjs');
  const denied = { ...result(3, `Encountered error in step execution: tool call denied by pre-tool hook: 【天工记忆提醒·执行前】本条命令命中以下记忆，已暂缓执行：\n#${id} [lesson] 验收`), status: 'ERROR' };
  const ok = result(6, 'Command exited with code 0');
  for (const cid of ['retried', 'no-log', 'cancelled', 'failed', 'other', 'later', 'third-party', 'missing', 'wrong-id']) {
    f.summary(cid);
    f.deliver(id, cid);
    if (cid !== 'no-log') f.deliver(id, cid, 3, 'context_reminder', {
      mode: 'block', trigger: { kind: 'command', value: 'node acceptance.mjs' }
    });
    const first = cid === 'cancelled' ? { ...denied, status: 'CANCELLED' } :
      cid === 'failed' ? result(3, 'Command exited with code 1') :
      cid === 'third-party' ? result(3, 'Tool call denied') :
      cid === 'wrong-id' ? { ...denied, content: denied.content.replace(`#${id}`, `#${id}0`) } : denied;
    const retry = cid === 'other' ? run('node acceptance.mjs extra') : task;
    f.transcript(cid, [response(2, '', [task]), first, ...(cid === 'later' ? [user(4, '继续')] : []),
      ...(cid === 'missing' ? [] : [response(5, '', [retry]), ok]), response(7, '完成')]);
  }
  assert.ok((await f.attribute()).ok);
  assert.deepEqual(f.events(id).filter(e => e.eventType === 'held').map(e => e.conversationId), ['retried']);
  assert.equal(f.events(id).filter(e => e.eventType === 'used' && e.conversationId === 'retried').length, 1);
  assert.equal((await f.attribute()).updated, 0);
});

test('A4 迟到实送只证伪漏送，宽类别不能直接判为失守，后续人工修订原样保留', async t => {
  const f = await fixture(t);
  const id = f.memory({ errorCategories: ['regex_parse_error'] });
  f.summary('worker', { parent: 'main' });
  f.signal('cmd_fail', 3, 'worker', { command: 'rg pattern', category: 'regex_parse_error' });
  assert.equal((await f.attribute()).inserted, 1);
  const [miss] = f.events(id);
  assert.equal(miss.eventType, 'missed');
  f.deliver(id, '', 2, 'dispatch_brief', { workerName: 'worker', pendingWorkers: [dispatchCandidateKey('worker')] });
  assert.equal((await f.attribute()).updated, 1);
  assert.equal(f.events(id)[0].eventType, 'related');
  const changed = updateMemoryContent(id, { body: '人工确认的新内容' }, { ...f.ctx, now: at(5), actor: 'panel', reason: '人工修改' });
  assert.ok(changed.ok);
  const versions = f.query('SELECT * FROM memory_revisions');
  f.deliver(id, 'worker', 2, 'dispatch_brief', { workerStartedMs: at(2), workerName: 'worker' });
  assert.equal((await f.attribute()).updated, 1);
  const [cleared] = f.events(id);
  assert.equal(cleared.id, miss.id);
  assert.equal(cleared.eventType, 'related');
  assert.equal(cleared.detail.correction.original, 'missed');
  assert.equal(cleared.detail.correction.state, 'review');
  assert.ok(cleared.detail.deliveryId);
  assert.equal((await f.attribute()).updated, 0);
  assert.deepEqual(f.query('SELECT * FROM memory_revisions'), versions);
  const [link] = scanWorkspaceEvolution(f.ctx).recurrences[0].relatedMemories[0].recurrences;
  assert.equal(link.delivered, true);
  assert.equal(link.applicability, 'review');
});

test('A4 历史修订：旧触发器后来被替换，前后操作分别按当时条件核对', async t => {
  const f = await fixture(t);
  const id = f.memory({ errorCategories: ['regex_parse_error'] });
  const rev = updateMemoryContent(id, { body: '先前条件' }, { ...f.ctx, now: at(1), actor: 'panel', reason: '首次记录' });
  assert.ok(rev.ok);
  const changed = updateMemoryContent(id, { body: '当前条件', triggers: [{ kind: 'error_category', value: 'inline_script_syntax' }] },
    { ...f.ctx, now: at(5), actor: 'panel', reason: '更新适用条件' });
  assert.ok(changed.ok);
  for (const [n, category] of [[2, 'regex_parse_error'], [3, 'inline_script_syntax'], [6, 'regex_parse_error'], [7, 'inline_script_syntax']]) {
    f.signal('cmd_fail', n, 'run-' + n, { category, command: 'example' });
  }
  assert.ok((await f.attribute()).ok);
  assert.deepEqual(f.events(id).map(e => e.conversationId), ['run-2', 'run-7']);
});


test('全文回读、部分返回和关键词不证明守住，独立成功操作可证明，旧守住可撤回', async t => {
  const f = await fixture(t), id = f.memory({ commands: ['node -e'], keywords: ['核实题目'] });
  const done = response(9, '完成');
  const checked = [response(4, '', [run('node -e 1')]), result(6, 'Command exited with code 0'), done];
  for (const cid of ['read-only', 'keyword', 'correct', 'withdrawn']) {
    f.summary(cid);
    f.deliver(id, cid, 1, 'memory_get');
    f.transcript(cid, cid === 'read-only' ? [user(2, '只核对返回'), done] : cid === 'keyword' ? [user(2, '核实题目'), done] : checked);
  }
  assert.ok((await f.attribute()).ok);
  const held = () => f.events(id).filter(e => e.eventType === 'held').map(e => e.conversationId).sort();
  assert.deepEqual(held(), ['correct', 'withdrawn']);
  f.transcript('withdrawn', [user(2, '只核对返回'), done]);
  assert.ok((await f.attribute()).ok);
  assert.deepEqual(held(), ['correct']);
  assert.equal((await f.attribute()).removed, 0);
});
