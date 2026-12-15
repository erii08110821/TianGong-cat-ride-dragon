import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { getDailyReviewStatsPath, readDailyReviewStats, recordDailyReviewIntercept, recordDailyReviewOutcome } from '../src/core/daily-review-stats.mjs';
import { appendEvent, clearEvents, getEventsPath, MAX_EVENTS, readEvents } from '../src/core/events.mjs';
import { readDailyReviewObservation } from '../src/core/runtime-overview.mjs';
import { getContextLedgerPath } from '../src/core/context-ledger.mjs';
import { CONTEXT_LEDGER_VERSION, formatLocalDateKey } from '../src/core/insights-contract.mjs';

const time = Date.parse('2026-12-10T11:59:50.714+08:00');
const commit = { event: 'PreToolUse', action: 'deny', rule: 'daily_review_before_commit' };
const stop = { event: 'Stop', action: 'continue', rule: 'stop_require_daily_review' };
const snapshot = (dataDir, opts) => readDailyReviewObservation({ dataDir, endMs: time + 9999, ...opts });
const intercept = (dataDir, i, options = {}) => recordDailyReviewIntercept('interceptedCommit', {
  dataDir, now: time + i, version: '0.25.5', conversationId: 'private-conv', batchKey: '/private/workspace',
  attemptId: `call-${i}`, ...options
});
function setup(t) {
  const path = mkdtempSync(join(tmpdir(), 'tg-review-reconcile-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// 按计划中已复核的相对先后和条数构造，不假造原事件时间、调用号或改动批次。
test('旧版 6 条中安装前 4、之后 2，另有 15 条收尾：时间边界可说明，不能宣称逐笔一致或重建批次', t => {
  const dataDir = setup(t);
  const file = getDailyReviewStatsPath(dataDir);
  const raw = JSON.stringify({ version: 1, interceptedCommit: 2, interceptedStop: 15, passedReviewed: 3, updatedAt: time + 80 });
  writeFileSync(file, raw);
  for (let i = -4; i < 2; i++) appendEvent({ ...commit, ts: time + i }, { dataDir });
  for (let i = 0; i < 15; i++) appendEvent({ ...stop, ts: time + i }, { dataDir });
  const unknown = snapshot(dataDir).reconciliation;
  assert.equal(unknown.startedAt, 0);
  assert.equal(unknown.unverified, 21);
  appendEvent({ ts: time, event: 'AutoUpdate', rule: 'auto_update', action: 'updated', target: 'v0.19.1 -> v0.20.0' }, { dataDir });
  const result = snapshot(dataDir);
  assert.equal(result.interceptedCommit, 2);
  assert.equal(result.interceptedStop, 15);
  assert.equal(result.reconciliation.startedAt, time);
  assert.equal(result.reconciliation.beforeStart, 4);
  assert.equal(result.reconciliation.unsignedCommit, 2);
  assert.equal(result.reconciliation.unsignedStop, 15);
  assert.equal(result.reconciliation.unverified, 17);
  assert.equal(result.reconciliation.status, 'missing');
  assert.equal(result.reconciliation.matched, 0);
  assert.equal(result.reconciliation.batches, 0);
  assert.equal(readFileSync(file, 'utf8'), raw);
  intercept(dataDir, 100);
  const current = snapshot(dataDir, { startMs: time + 100 });
  assert.equal(current.totalIntercepted, 18);
  assert.equal(current.passedReviewed, 3);
  assert.equal(current.reconciliation.legacy, 17);
  assert.equal(current.reconciliation.status, 'matched');
  assert.equal(current.reconciliation.batches, 1);
});

test('相同次数不能掩盖不同事件、批次、时间、版本、会话、出口或重复审计', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  intercept(dataDir, 2, { batchKey: 'other' });
  const [a, b] = readEvents({ dataDir });
  const replace = rows => writeFileSync(getEventsPath(dataDir), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(snapshot(dataDir).reconciliation.batches, 2);
  for (const changes of [{ reviewBatchId: b.reviewBatchId }, { ts: time + 3 }, { reviewVersion: '0.25.6' },
    { conversationId: 'unrelated' }, stop]) {
    replace([{ ...a, ...changes }, b]);
    const r = snapshot(dataDir).reconciliation;
    assert.equal(r.status, 'different');
    assert.equal(r.mismatched, 1);
    assert.equal(r.matched, 1);
  }
  replace([{ ...a, id: 'dr-' + 'b'.repeat(32) }, b]);
  const r = snapshot(dataDir).reconciliation;
  assert.equal(r.statsOnly, 1);
  assert.equal(r.eventsOnly, 1);
  assert.equal(r.status, 'different');
  replace([a, a]);
  assert.equal(snapshot(dataDir).reconciliation.duplicate, 1);
  assert.equal(snapshot(dataDir).reconciliation.statsOnly, 1);
  replace([a, b]);
  assert.equal(snapshot(dataDir, { startMs: time + 1, endMs: time + 2 }).reconciliation.matched, 1);
  assert.doesNotMatch(readFileSync(getDailyReviewStatsPath(dataDir), 'utf8'), /private|call-/);
  assert.doesNotMatch(JSON.stringify(snapshot(dataDir)), /private|call-|dr-[a-f0-9]{32}/);
});

test('缺写入锚点或版本不能报逐笔一致，静默与其他规则不能附带批次字段', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1, { anchored: false });
  intercept(dataDir, 2, { version: 'bad-version' });
  const r = snapshot(dataDir).reconciliation;
  assert.equal(r.missingAnchor, 1);
  assert.equal(r.unverified, 2);
  assert.equal(r.matched, 0);
  assert.equal(r.status, 'missing');
  const [event] = readEvents({ dataDir });
  for (const change of [{ action: 'silent_skip' }, { rule: 'unrelated' }, { reviewBatchId: 'private-workspace' }]) {
    const item = appendEvent({ ...event, ...change }, { dataDir });
    assert.equal(item.reviewBatchId, undefined);
    assert.equal(item.reviewVersion, undefined);
  }
});

test('累计凭据封顶，淘汰只移动对账边界，已越界重送不重计', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  const path = getDailyReviewStatsPath(dataDir);
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const [first] = state.recent;
  for (let i = 2; i <= MAX_EVENTS; i++) {
    state.recent.push({ ...first, id: 'dr-' + i.toString(16).padStart(32, '0'), ts: time + i });
  }
  state.interceptedCommit = MAX_EVENTS;
  writeFileSync(path, JSON.stringify(state));
  intercept(dataDir, MAX_EVENTS + 1);
  intercept(dataDir, 1, { retry: true });
  const bounded = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(bounded.recent.length, MAX_EVENTS);
  assert.equal(bounded.interceptedCommit, MAX_EVENTS + 1);
  assert.equal(bounded.droppedThrough, first.ts);
  const r = snapshot(dataDir, { startMs: time + MAX_EVENTS + 1 }).reconciliation;
  assert.equal(r.status, 'matched');
  assert.equal(r.truncated, true);
  assert.equal(r.matched, 1);
});

test('首笔累计锁失败后下一笔正常，首笔带签名的审计仍能揭示累计缺失', t => {
  const dataDir = setup(t);
  const lock = `${getDailyReviewStatsPath(dataDir)}.lock`;
  mkdirSync(lock);
  assert.equal(intercept(dataDir, 1), null);
  rmSync(lock, { recursive: true });
  intercept(dataDir, 2);
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 1);
  assert.equal(stats.startedAt, time + 2);
  const r = stats.reconciliation;
  assert.equal(r.eventsOnly, 1);
  assert.equal(r.beforeTracking, 0);
  assert.equal(r.matched, 1);
  assert.equal(r.status, 'different');
  assert.equal(r.startMs, time + 1);
  const later = snapshot(dataDir, { startMs: time + 2 }).reconciliation;
  assert.equal(later.eventsOnly, 0);
  assert.equal(later.status, 'matched');
  const earlier = snapshot(dataDir, { endMs: time + 2 }).reconciliation;
  assert.equal(earlier.eventsOnly, 1);
  assert.equal(earlier.matched, 0);
});

test('旧时间审计迟到不拉低滚动下界，已滚走的累计不误报缺写', t => {
  const dataDir = setup(t);
  const path = getEventsPath(dataDir);
  mkdirSync(`${path}.lock`);
  intercept(dataDir, 1);
  rmSync(`${path}.lock`, { recursive: true });
  intercept(dataDir, 2);
  // 批量追加填充行，最后一次走真实追加和裁剪；第二笔已从文件消失。
  const fill = (count, ts) => {
    const filler = { event: 'Other', ts, reason: 'x'.repeat(400) };
    writeFileSync(path, readFileSync(path, 'utf8') + (JSON.stringify(filler) + '\n').repeat(count - 1));
    assert.ok(appendEvent(filler, { dataDir }));
  };
  fill(MAX_EVENTS, time + 3);
  assert.equal(readEvents({ dataDir, rule: commit.rule }).length, 0);
  intercept(dataDir, 1, { retry: true });
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 2);
  assert.equal(stats.reconciliation.statsOnly, 0);
  assert.equal(stats.reconciliation.truncated, true);
  assert.equal(stats.reconciliation.startMs, time + 4);
  assert.equal(stats.reconciliation.matched, 0);
  assert.equal(stats.reconciliation.status, 'unavailable');
  // 迟到行滚到文件首行时，前次已经裁掉的历史也不能重新算进同窗。
  fill(MAX_EVENTS - 1, time + 4);
  const shifted = snapshot(dataDir).reconciliation;
  assert.ok(shifted.startMs >= time + 4);
  assert.equal(shifted.statsOnly, 0);
  assert.equal(shifted.matched, 0);
  intercept(dataDir, 5);
  const current = snapshot(dataDir).reconciliation;
  assert.equal(current.status, 'matched');
  assert.equal(current.matched, 1);
  assert.equal(current.attempts, 1);
});

test('两侧分别锁失败可识别，重试仅补一侧，损坏或未来版累计不被空账覆盖', t => {
  const dataDir = setup(t);
  const path = getDailyReviewStatsPath(dataDir);
  const eventLock = `${getEventsPath(dataDir)}.lock`;
  mkdirSync(eventLock);
  intercept(dataDir, 1);
  rmSync(eventLock, { recursive: true });
  const failed = snapshot(dataDir).reconciliation;
  assert.equal(failed.writeFailures, 1);
  assert.equal(failed.statsOnly, 1);
  intercept(dataDir, 1, { retry: true });
  mkdirSync(`${path}.lock`);
  assert.equal(intercept(dataDir, 2), null);
  rmSync(`${path}.lock`, { recursive: true });
  assert.equal(snapshot(dataDir).reconciliation.eventsOnly, 1);
  intercept(dataDir, 2, { retry: true });
  intercept(dataDir, 2, { retry: true });
  assert.equal(readEvents({ dataDir }).length, 2);
  assert.equal(snapshot(dataDir).reconciliation.status, 'matched');
  assert.equal(snapshot(dataDir).interceptedCommit, 2);
  for (const raw of ['{', '{"version":100,"interceptedCommit":77}', '{}']) {
    writeFileSync(path, raw);
    assert.equal(recordDailyReviewOutcome('passedReviewed', { dataDir }), null);
    assert.equal(readDailyReviewStats({ dataDir }).unavailable, true);
    assert.equal(readFileSync(path, 'utf8'), raw);
  }
});

test('并发尝试与同事件重送共用文件锁，明细和累计都按唯一调用计数', async t => {
  const dataDir = setup(t);
  const moduleUrl = new URL('../src/core/daily-review-stats.mjs', import.meta.url).href;
  const src = `import { workerData } from 'node:worker_threads';
    import { recordDailyReviewIntercept } from '${moduleUrl}';
    for (let i = 0; i < 6; i++) {
      const attemptId = i === 0 ? 'shared' : workerData.index + '-' + i;
      recordDailyReviewIntercept('interceptedStop', {dataDir: workerData.dataDir, now: ${time},
        version: '0.25.5', conversationId: 'one', batchKey: 'batch', attemptId });
    }`;
  await Promise.all([1, 2, 3, 4].map(async index => {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(src)), { workerData: { dataDir, index } });
    assert.deepEqual(await once(worker, 'exit'), [0]);
  }));
  const stats = snapshot(dataDir);
  assert.equal(stats.interceptedStop, 21);
  assert.equal(stats.reconciliation.batches, 1);
  assert.equal(stats.reconciliation.matched, 21);
  assert.equal(stats.reconciliation.status, 'matched');
  assert.equal(readEvents({ dataDir }).length, 21);
});

test('滚动保留与时间边界取交集，清空日志不重置累计、不让旧调用重送重建历史', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  // 触发事件文件真实滚动；边界毫秒同一时刻可能有缺口，不能混入核实数。
  const filler = { event: 'Other', ts: time + 2, reason: 'x'.repeat(400) };
  writeFileSync(getEventsPath(dataDir), readFileSync(getEventsPath(dataDir), 'utf8') + (JSON.stringify(filler) + '\n').repeat(MAX_EVENTS));
  intercept(dataDir, 2);
  intercept(dataDir, 3);
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 3);
  assert.equal(stats.reconciliation.truncated, true);
  assert.equal(stats.reconciliation.matched, 1);
  assert.equal(stats.reconciliation.statsOnly, 0);
  assert.equal(stats.reconciliation.status, 'matched');
  assert.equal(clearEvents({ dataDir }), true);
  intercept(dataDir, 3, { retry: true });
  assert.equal(snapshot(dataDir).reconciliation.status, 'missing');
  assert.equal(snapshot(dataDir).totalIntercepted, 3);
  assert.equal(readEvents({ dataDir }).length, 0);
});

test('复用上下文日切片，按已核实批次分主子、接力和提炼，错日及缺转录单列', t => {
  const dataDir = setup(t);
  const conversations = {};
  for (let i = 1; i <= 6; i++) {
    const conversationId = `private-${i}`;
    intercept(dataDir, i, { conversationId, relay: i === 3 });
    if (i === 4) appendEvent({ event: 'Sidecar', rule: 'evolution_semantic_evolve_launch', action: 'launch', conversationId, ts: time }, { dataDir });
    const day = formatLocalDateKey(time - (i === 5 ? 86400000 : 0));
    conversations[conversationId] = { conversationId, isChild: i === 2, lastTranscriptOffset: i === 6 ? 0 : 20, dailySlices: { [day]: { stepsCount: 1 } } };
  }
  const file = getContextLedgerPath(dataDir);
  assert.equal(snapshot(dataDir).reconciliation.groups.missing, 6);
  writeFileSync(file, JSON.stringify({ version: CONTEXT_LEDGER_VERSION, conversations }));
  const result = snapshot(dataDir);
  assert.deepEqual(result.reconciliation.groups, { main: 1, child: 1, relay: 1, evolution: 1, missing: 2 });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
