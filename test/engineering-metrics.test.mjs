import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addedMemberReceipt, observeEngineeringMetrics, readEngineeringMetrics } from '../src/core/engineering-metrics.mjs';

test('历史宿主新增回执：识别固定改参头，拒绝同名引文、错员、截断和错误状态', () => {
  const json = JSON.stringify({ status: 'added', name: 'worker-a', conversation_id: 'member-a' });
  const entry = { type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-17T02:21:54+08:00\nCompleted At: 2026-12-17T02:22:15+08:00\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: brief.\n\n' + json };
  assert.ok(addedMemberReceipt(entry, 'worker-a'));
  assert.equal(addedMemberReceipt(entry, 'worker-b'), false);
  for (const patch of [{ content: '示例：' + json }, { status: 'DENIED' }, { truncated_fields: ['content'] }]) {
    assert.equal(addedMemberReceipt({ ...entry, ...patch }, 'worker-a'), false);
  }
});
import { getWorkspaceRelayStatePath } from '../src/core/relay.mjs';
import { buildGenMetadataBlob } from './helpers/protobuf-fixture.mjs';

const t0 = 1_800_000_000_000;
const digest = char => char.repeat(64);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = { dataDir: join(dir, 'data'), appDataDir: join(dir, 'host'), now: t0 };
  const bp = { id: 'secret-project', createdAt: t0, updatedAt: t0, kind: 'engineering', version: 3, acceptanceVersion: 1,
    orchestration: 'hybrid', workspaceRoot: join(dir, 'ws'), activeConversationId: 'secret-root', status: 'executing',
    runtime: { previousRoots: [], generation: 1, attempts: [], sliceEvidence: {}, phaseEvidence: {} }, phases: [] };
  const ready = [{ id: 'secret-a' }, { id: 'secret-b' }];
  const schedule = { ready, batch: ready.slice(), inProgress: [], inReview: [], accepted: [], blocked: [] };
  const observe = ms => observeEngineeringMetrics(bp, schedule, { ...ctx, now: t0 + ms });
  const read = () => readEngineeringMetrics(bp, ctx);
  const metricsDir = join(ctx.dataDir, 'engineering-metrics');
  const file = () => join(metricsDir, readdirSync(metricsDir).find(f => f.endsWith('.json')));
  const log = (...records) => {
    const path = join(ctx.appDataDir, 'brain', bp.activeConversationId, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    for (const r of records) appendFileSync(path, JSON.stringify({ created_at: new Date(t0 + 1).toISOString(), ...r }) + '\n');
  };
  const generation = stepIndex => {
    const folder = join(ctx.appDataDir, 'conversations');
    mkdirSync(folder, { recursive: true });
    const db = new DatabaseSync(join(folder, bp.activeConversationId + '.db'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(buildGenMetadataBlob({ stepIndex, inputTokens: 123, cacheReadTokens: 456 }));
    } finally { db.close(); }
  };
  return { bp, ctx, schedule, observe, read, log, file, generation };
}

function reserve(bp, id, step) {
  const attempt = { rootConversationId: bp.activeConversationId, generation: 1, mode: 'implement', requestedAt: t0 + 100,
    attemptId: 'att-' + id, requestId: id, sliceId: 'secret-a', memberName: 'secret-worker', status: 'reserved' };
  bp.runtime.attempts.push(attempt);
  const request = { type: 'PLANNER_RESPONSE', step_index: step, tool_calls: [{ name: 'invoke_subagent', id,
    args: { Role: 'secret-worker', TypeName: 'general' } }] };
  const receipt = { type: 'GENERIC', tool_call_id: id, status: 'DONE',
    content: 'Created the following subagent:\n{\n  "conversationId": "secret-child"\n}' };
  return { attempt, request, receipt };
}

test('非工程不写，缺事实返回空值，查看不创建目录；损坏或锁忙不阻断、不覆写', t => {
  const { bp, ctx, observe, read, file } = fixture(t);
  bp.kind = 'research';
  observe(0);
  assert.deepEqual(read().lines, []);
  bp.kind = 'engineering';
  const { lines, ...fields } = read();
  assert.ok(Object.values(fields).every(v => v === null));
  assert.ok(lines.every(line => typeof line === 'string'));
  assert.equal(existsSync(ctx.dataDir), false);
  observe(0);
  const path = file();
  const raw = readFileSync(path, 'utf8');
  writeFileSync(path + '.lock', JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'busy' }));
  observe(5_000);
  assert.equal(readFileSync(path, 'utf8'), raw);
  rmSync(path + '.lock');
  writeFileSync(path, '{broken');
  observe(10_000);
  assert.equal(read().parallelWaitMs, null);
  assert.equal(readFileSync(path, 'utf8'), '{broken');
});

test('CLI 未指定目录只读 PLUGIN_DATA，显式隔离目录不回退', t => {
  const { bp, ctx, observe } = fixture(t);
  const original = process.env.PLUGIN_DATA;
  try {
    process.env.PLUGIN_DATA = ctx.dataDir;
    observe(0);
    observe(5_000);
    assert.equal(readEngineeringMetrics(bp, { dataDir: undefined }).parallelWaitMs, 5_000);
    assert.equal(readEngineeringMetrics(bp, { appDataDir: ctx.appDataDir }).parallelWaitMs, null);
  } finally {
    if (original === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = original;
  }
});

test('首次有效派工按创建回执和同一步宿主用量核对，拒绝、其它工具与后续调用不替换结果', t => {
  const { bp, log, observe, read, generation, file } = fixture(t);
  const failed = reserve(bp, 'secret-failed', 2);
  generation(2);
  log(failed.request, { ...failed.receipt, status: 'FAILED' });
  observe(300);
  assert.equal(read().firstDispatchContextTokens, null);
  const valid = reserve(bp, 'secret-valid', 5);
  log(valid.request, valid.receipt);
  generation(5);
  observe(3_000);
  assert.equal(read().firstDispatchContextTokens, 579);
  generation(6);
  observe(6_000);
  assert.equal(read().firstDispatchContextTokens, 579);
  assert.doesNotMatch(readFileSync(file(), 'utf8'), /secret/);
});

test('派工请求不是生效，后续核实身份仍沿用请求时的水位；错步不给估计', t => {
  const { bp, log, observe, read, generation } = fixture(t);
  const { request, attempt } = reserve(bp, 'r1', 8);
  generation(8);
  log(request);
  observe(1_000);
  assert.equal(read().firstDispatchContextTokens, null);
  generation(9);
  Object.assign(attempt, { status: 'confirmed', confirmedAt: t0 + 2_000, memberIdentity: digest('a') });
  observe(4_000);
  assert.equal(read().firstDispatchContextTokens, 579);
  bp.activeConversationId = 'second';
  bp.runtime.generation++;
  const second = reserve(bp, 'r2', 7);
  second.attempt.generation++;
  generation(9);
  log(second.request, second.receipt);
  observe(8_000);
  assert.equal(read().firstDispatchContextTokens, null);
});

test('宿主回执跨采样仍能对齐原步骤；错号不能替代，初次截尾不报伪零', t => {
  const { bp, log, observe, read, generation } = fixture(t);
  const { request, receipt } = reserve(bp, 'call', 5);
  generation(5);
  log({ type: 'GENERIC', content: 'x'.repeat(256 * 1024) }, request, { type: 'USER_INPUT', content: '继续' });
  observe(500);
  assert.equal(read().firstDispatchContextTokens, null);
  assert.equal(read().userCorrections, null);
  log({ ...receipt, tool_call_id: 'wrong' });
  observe(3_000);
  assert.equal(read().firstDispatchContextTokens, null);
  log(receipt);
  observe(6_000);
  assert.equal(read().firstDispatchContextTokens, null, '已跨用户轮次，不能借下一轮的结果');
  const next = reserve(bp, 'other', 6);
  generation(6);
  log(next.request);
  observe(9_000);
  log(next.receipt);
  observe(12_000);
  assert.equal(read().firstDispatchContextTokens, 579);
});

test('Swarm 普通文本 DONE 不作派工成功，结构回执可核实，不能用最新一步的水位代替', t => {
  const { bp, log, observe, read, generation, ctx } = fixture(t);
  const req = (id, step) => ({ ...reserve(bp, id, step).request, tool_calls: [{ id, name: 'swarm', args: { action: 'add' } }] });
  generation(5);
  log(req('one', 5), { type: 'GENERIC', tool_call_id: 'one', status: 'DONE', content: '请启动成员' });
  observe(500);
  assert.equal(read().firstDispatchContextTokens, null);
  generation(6);
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversations', bp.activeConversationId + '.db'));
  try {
    db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(buildGenMetadataBlob({ stepIndex: 7, inputTokens: 888 }));
  } finally { db.close(); }
  log(req('two', 6), { type: 'GENERIC', tool_call_id: 'two', status: 'DONE', structuredContent: { ok: true } });
  observe(3_000);
  assert.equal(read().firstDispatchContextTokens, 579);
});

test('明确纠偏只计当前主棒真实追问，每条最多一次；重复采样、提醒、引文不计，不存原文', t => {
  const { bp, ctx, log, observe, read, file } = fixture(t);
  const correction = { type: 'USER_INPUT', content: '<USER_REQUEST>你理解错了，还是不对，改回去。secret-text</USER_REQUEST>' };
  log(correction, { type: 'PLANNER_RESPONSE' }, { ...correction, type: 'SYSTEM_NOTIFICATION' },
    { type: 'USER_INPUT', content: '举例「你理解错了」' });
  observe(1_000);
  assert.equal(read().userCorrections, 0);
  log(correction);
  observe(4_000);
  observe(10_000);
  assert.equal(read().userCorrections, 1);
  assert.doesNotMatch(readFileSync(file(), 'utf8'), /secret|理解错|改回去/);
  assert.equal(readEngineeringMetrics(bp, { ...ctx, dataDir: join(ctx.dataDir, 'other') }).userCorrections, null);
  bp.createdAt++;
  assert.equal(read().userCorrections, null);
});

test('只累计真实可并派的连续采样，不跨暂停、外部阻塞、长时间空闲和交棒', t => {
  const { schedule, bp, observe, read } = fixture(t);
  observe(0);
  observe(4_000);
  assert.equal(read().parallelWaitMs, 4_000);
  bp.paused = true;
  observe(5_000);
  bp.paused = false;
  observe(12_000);
  schedule.blocked = [{ id: schedule.ready[1].id, blockedBy: [{ kind: 'external_blocker' }] }];
  observe(15_000);
  observe(19_000);
  schedule.blocked = [];
  schedule.batch = schedule.ready.slice(0, 1);
  observe(23_000);
  assert.equal(read().parallelWaitMs, 4_000);
  schedule.inProgress = [{ id: 'other' }];
  observe(26_000);
  observe(30_000);
  observe(600_000);
  bp.activeConversationId = 'next';
  bp.runtime.generation++;
  observe(605_000);
  assert.equal(read().parallelWaitMs, 8_000);
});

test('同候选新增独立审查轮才计重复，双审、验收复用、不同快照和无凭据不计', t => {
  const { bp, observe, read } = fixture(t);
  const slice = { id: 'secret-a', status: 'accepted', verifyCmd: 'verify' };
  bp.phases.push({ id: 'p', stages: { build: { waves: [{ slices: [slice] }] } } });
  const ev = bp.runtime.sliceEvidence[slice.id] = { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'verify',
    independenceLevel: 'new_member_independent_review', outputDigest: digest('d'), authors: [digest('a')],
    reviewers: [digest('b'), digest('c')], reviewRound: 9 };
  observe(0);
  assert.equal(read().repeatedReviews, null);
  ev.receiptRef = digest('f');
  bp.updatedAt++;
  observe(3_000);
  ev.reviewers.reverse();
  ev.reviewRound++;
  bp.updatedAt++;
  observe(6_000);
  assert.equal(read().repeatedReviews, 0);
  ev.reviewers = [digest('e')];
  ev.receiptRef = digest('1');
  bp.updatedAt++;
  observe(9_000);
  ev.outputDigest = digest('2');
  ev.receiptRef = digest('3');
  bp.updatedAt++;
  observe(12_000);
  assert.equal(read().repeatedReviews, 1);
});

test('工程历史按同一蓝图相邻的已交权成果包核无进展棒，断链与缺摘要未知', t => {
  const { bp, read } = fixture(t);
  const roots = ['one', 'two', 'three', bp.activeConversationId];
  bp.runtime.previousRoots = roots.slice(0, -1);
  bp.runtime.generation = 4;
  bp.relay = { linked: true };
  const path = getWorkspaceRelayStatePath(bp.workspaceRoot);
  mkdirSync(dirname(path), { recursive: true });
  const hops = ['a', 'a', 'b'].map((c, i) => ({ fromConversationId: roots[i], toConversationId: roots[i + 1],
    handoffAt: t0 + i + 1, blueprintId: bp.id, createdAt: bp.createdAt, sourceGeneration: i + 1, workset: digest(c) }));
  const save = () => writeFileSync(path, JSON.stringify({ workspaceRoot: bp.workspaceRoot, activeConversationId: bp.activeConversationId, hops }));
  save();
  assert.equal(read().noProgressLegs, 1);
  hops[1].workset = '';
  save();
  assert.equal(read().noProgressLegs, null);
});
