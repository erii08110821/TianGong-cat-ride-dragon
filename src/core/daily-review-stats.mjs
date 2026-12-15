/** 日常审查累计独立持久化。只在最近的拦截中保留有限的匿名对账凭据，不回填滚动日志。 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { appendEvent, MAX_EVENTS, readEventWindow } from './events.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { getPluginDataDir } from './settings.mjs';

export const DAILY_REVIEW_STATS_VERSION = 2;
const INTERCEPTS = {
  interceptedCommit: { event: 'PreToolUse', rule: 'daily_review_before_commit', action: 'deny' },
  interceptedStop: { event: 'Stop', rule: 'stop_require_daily_review', action: 'continue' }
};
const OUTCOMES = [...Object.keys(INTERCEPTS), 'passedReviewed', 'passedTargetedFix', 'skippedByTag', 'failOpenCapped'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const validHash = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const validVersion = value => typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000 ? value : 0;

export function getDailyReviewStatsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'daily-review-stats.json');
}

export function createDefaultDailyReviewStats() {
  return {
    version: DAILY_REVIEW_STATS_VERSION,
    ...Object.fromEntries(OUTCOMES.map(key => [key, 0])),
    startedAt: 0,
    updatedAt: 0
  };
}

export function sanitizeDailyReviewStats(raw) {
  const stats = createDefaultDailyReviewStats();
  for (const key of OUTCOMES) {
    const n = Math.floor(Number(raw?.[key]));
    if (Number.isSafeInteger(n) && n > 0) stats[key] = n;
  }
  stats.startedAt = timestamp(raw?.startedAt);
  stats.updatedAt = timestamp(Number(raw?.updatedAt));
  return stats;
}

function validReceipt(row) {
  return row && typeof row.id === 'string' && /^dr-[a-f0-9]{32}$/.test(row.id) && validHash(row.batchId) &&
    validHash(row.session) && timestamp(row.ts) && Object.hasOwn(INTERCEPTS, row.outcome) &&
    (row.version === '' || validVersion(row.version)) && typeof row.logged === 'boolean';
}

function loadStats(path) {
  const text = readFileSyncWithRetry(path);
  const raw = text === null ? null : JSON.parse(text.trimStart());
  // 文件缺失与损坏不同：后者禁止按空账覆盖，未知格式也交还原版本处理。
  if (text !== null && (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      ![1, DAILY_REVIEW_STATS_VERSION, undefined].includes(raw.version) ||
      !OUTCOMES.some(k => Object.hasOwn(raw, k)) || OUTCOMES.some(k => Object.hasOwn(raw, k) &&
        (!Number.isSafeInteger(raw[k]) || raw[k] < 0)))) throw new Error('审查累计格式不可用');
  const stats = sanitizeDailyReviewStats(raw);
  const recent = raw?.recent ?? [];
  const once = raw?.once ?? [];
  if (!Array.isArray(recent) || recent.length > MAX_EVENTS || !recent.every(validReceipt) ||
      new Set(recent.map(row => row.id)).size !== recent.length ||
      !Array.isArray(once) || once.length > MAX_EVENTS || !once.every(validHash)) throw new Error('审查凭据不可用');
  return {
    ...stats, recent, once, fresh: text === null,
    droppedThrough: timestamp(raw?.droppedThrough),
    trackedAt: timestamp(raw?.trackedAt),
    // 迁移时冻结旧基数。不能用日志数量改写它，也不能用最后更新时间冒充起算点。
    baseline: sanitizeDailyReviewStats(raw?.baseline ?? raw)
  };
}

function saveStats(path, current, ts) {
  if (current.fresh) current.startedAt = ts;
  else if (current.startedAt) current.startedAt = Math.min(current.startedAt, ts);
  current.updatedAt = Math.max(current.updatedAt, ts);
  const { fresh, ...stored } = current;
  atomicWriteFileSync(path, JSON.stringify(stored) + '\n');
  return sanitizeDailyReviewStats(stored);
}

/** 保持旧调用接口。无事件身份的拦截只进入不可追溯基数；放行的认领与累加在同一把锁下完成。 */
export function recordDailyReviewOutcome(outcome, { dataDir, now = Date.now(), onceKey } = {}) {
  if (!OUTCOMES.includes(outcome)) return null;
  try {
    const path = getDailyReviewStatsPath(dataDir);
    return withFileLockSync(`${path}.lock`, () => {
      const current = loadStats(path);
      if (onceKey) {
        const key = hash([outcome, onceKey]);
        if (current.once.includes(key)) return sanitizeDailyReviewStats(current);
        current.once = [...current.once, key].slice(-MAX_EVENTS);
      }
      current[outcome]++;
      if (Object.hasOwn(INTERCEPTS, outcome)) current.baseline[outcome]++;
      return saveStats(path, current, timestamp(now) || Date.now());
    });
  } catch { return null; }
}

/** 一次真实决策共享事件号、批次号和时钟；每次新尝试独立计数，相同调用重送只补失败侧。 */
export function recordDailyReviewIntercept(outcome, {
  dataDir, now = Date.now(), conversationId, batchKey, attemptId, version, target, reason,
  retry = false, relay = false, evolution = false, anchored = true
} = {}) {
  if (!Object.hasOwn(INTERCEPTS, outcome) || !conversationId || !batchKey || !attemptId) return null;
  let attempted = false;
  const path = getDailyReviewStatsPath(dataDir);
  const batchId = hash([conversationId, batchKey]);
  const row = {
    id: `dr-${hash([batchId, outcome, attemptId])}`, ts: timestamp(now) || Date.now(), outcome,
    session: hash(safeSignalIdentifier(conversationId)), batchId,
    version: validVersion(version) ? version : '', logged: false, anchored: Boolean(anchored),
    relay: Boolean(relay), evolution: Boolean(evolution)
  };
  const log = (receipt, checkExisting) => {
    attempted = true;
    const event = appendEvent({ ...INTERCEPTS[outcome], id: receipt.id, ts: receipt.ts, conversationId,
      reviewBatchId: batchId, reviewVersion: receipt.version, target, reason }, { dataDir, reviewRetry: checkExisting });
    return event && matches(receipt, event, outcome);
  };
  try {
    return withFileLockSync(`${path}.lock`, () => {
      const current = loadStats(path);
      const existing = current.recent.find(item => item.id === row.id);
      if (existing) {
        if (existing.logged || !log(existing, true)) return sanitizeDailyReviewStats(current);
        existing.logged = true;
      } else {
        // 已越过保留边界的旧重送不再有判重依据，不补写已滚走的历史。
        if (retry && row.ts <= current.droppedThrough) return null;
        row.logged = Boolean(log(row, retry));
        current.trackedAt = Math.min(current.trackedAt || row.ts, row.ts);
        current[outcome]++;
        current.recent.push(row);
        if (current.recent.length > MAX_EVENTS) {
          const removed = current.recent.shift();
          current.droppedThrough = Math.max(current.droppedThrough, removed.ts);
          current.baseline[removed.outcome]++;
        }
      }
      return saveStats(path, current, row.ts);
    });
  } catch {
    // 锁冲突或原统计不可读仍保留审计。下一次按同一事件号重试，不认领其他调用。
    if (!attempted) log(row, true);
    return null;
  }
}

function matches(row, event, outcome) {
  return row.id === event.id && row.batchId === event.reviewBatchId && row.outcome === outcome &&
    row.ts === event.ts && row.version === event.reviewVersion && row.session === hash(event.conversationId || '');
}

function firstInstall(events) {
  const installs = events.filter(e => e.event === 'AutoUpdate' && e.rule === 'auto_update' && e.action === 'updated' &&
    /^v0\.(?:\d|1\d)\.\d+ -> v0\.20\.0$/.test(e.target) && timestamp(e.ts));
  return installs.length === 1 ? installs[0].ts : 0;
}

/** 匹配窗口左闭右开。两侧均排除可能已被部分裁剪的边界毫秒。 */
function reconcile(current, { events, droppedThrough }, { startMs, endMs, groupContext }) {
  const start = timestamp(startMs);
  const end = timestamp(endMs) || Date.now() + 1;
  const startedAt = current.startedAt || firstInstall(events);
  const cutoff = Math.max(droppedThrough, current.droppedThrough || 0);
  const floor = Math.max(start, cutoff ? cutoff + 1 : 0);
  const within = ts => ts >= floor && ts < end;
  const reviews = [];
  // 累计起算不等于逐笔追踪起点。首次累计可能因锁失败，保留窗内任一侧的签名都能证明已开始追踪。
  let trackingStart = Math.max(startedAt, current.trackedAt || 0);
  for (const event of events) {
    const outcome = Object.keys(INTERCEPTS).find(key => INTERCEPTS[key].rule === event.rule && INTERCEPTS[key].event === event.event);
    if (!outcome) continue;
    const signed = validHash(event.reviewBatchId) && typeof event.id === 'string' && /^dr-[a-f0-9]{32}$/.test(event.id);
    if (signed && event.action === INTERCEPTS[outcome].action && timestamp(event.ts) && within(event.ts)) {
      trackingStart = Math.min(trackingStart || event.ts, event.ts);
    }
    reviews.push({ event, outcome, signed });
  }
  const result = {
    startedAt, startMs: Math.max(trackingStart, floor), endMs: end, limit: MAX_EVENTS,
    truncated: events.length >= MAX_EVENTS || Boolean(current.droppedThrough), beforeStart: 0, outside: 0, silent: 0,
    unsignedCommit: 0, unsignedStop: 0, missingAnchor: 0, beforeTracking: 0,
    legacy: current.baseline.interceptedCommit + current.baseline.interceptedStop,
    unverified: 0, duplicate: 0, mismatched: 0, statsOnly: 0, eventsOnly: 0,
    matched: 0, attempts: 0, batches: 0, writeFailures: 0, versions: [],
    groups: { main: 0, child: 0, relay: 0, evolution: 0, missing: 0 }
  };
  const expected = new Map();
  const seen = new Set();
  const batches = new Set();
  const verified = [];
  const versions = new Set();
  for (const key of Object.keys(INTERCEPTS)) {
    if (current[key] !== current.baseline[key] + current.recent.filter(r => r.outcome === key).length) result.mismatched++;
  }
  for (const row of current.recent) {
    if (!within(row.ts)) { result.outside++; continue; }
    if (startedAt && row.ts < startedAt) result.mismatched++;
    if (!row.logged) result.writeFailures++;
    if (!row.version || !row.anchored) result.unverified++;
    if (row.version) versions.add(row.version);
    expected.set(row.id, row);
    if (row.anchored) batches.add(row.batchId);
    else result.missingAnchor++;
  }
  result.attempts = expected.size;
  result.batches = batches.size;
  result.versions = [...versions];
  for (const { event, outcome, signed } of reviews) {
    if (!timestamp(event.ts)) { result.unverified++; continue; }
    if (event.action === 'silent_skip') { if (within(event.ts)) result.silent++; continue; }
    if (event.action !== INTERCEPTS[outcome].action) continue;
    if (!within(event.ts)) { result.outside++; continue; }
    if (!event.reviewBatchId && startedAt && event.ts < startedAt) { result.beforeStart++; continue; }
    if (!signed) {
      if (outcome === 'interceptedCommit') result.unsignedCommit++;
      else result.unsignedStop++;
      if (event.ts >= result.startMs) result.unverified++;
      else result.beforeTracking++;
      continue;
    }
    if (seen.has(event.id)) { result.duplicate++; continue; }
    seen.add(event.id);
    const row = expected.get(event.id);
    if (!row) { result.eventsOnly++; continue; }
    expected.delete(event.id);
    if (!matches(row, event, outcome)) { result.mismatched++; continue; }
    if (row.version && row.anchored) {
      result.matched++;
      verified.push({ row, conversationId: event.conversationId });
    }
  }
  result.statsOnly = expected.size;
  if (verified.length && groupContext) result.groups = groupContext(verified, events);
  else result.groups.missing = new Set(verified.map(x => x.row.batchId)).size;
  result.status = result.eventsOnly || result.mismatched || result.duplicate || result.writeFailures ? 'different'
    : result.statsOnly || result.unverified ? 'missing'
      : !result.matched ? 'unavailable' : 'matched';
  return result;
}

/** 面板按需读取滚动明细；默认读取仍只访问累计文件，任何接口都不向外返回会话或批次标识。 */
export function readDailyReviewStats({ dataDir, reconcileEvents = false, ...options } = {}) {
  const path = getDailyReviewStatsPath(dataDir);
  let current;
  let unavailable = false;
  const stamp = () => statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  let before;
  try {
    if (reconcileEvents) before = stamp();
    current = loadStats(path);
  } catch {
    unavailable = true;
    current = { ...createDefaultDailyReviewStats(), baseline: createDefaultDailyReviewStats(), recent: [] };
  }
  const stats = sanitizeDailyReviewStats(current);
  const totalIntercepted = stats.interceptedCommit + stats.interceptedStop;
  const totalPassed = stats.passedReviewed + stats.passedTargetedFix;
  const totalEvaluated = totalIntercepted + totalPassed + stats.skippedByTag + stats.failOpenCapped;
  const result = { ...stats, totalIntercepted, totalPassed, totalEvaluated };
  if (unavailable) result.unavailable = true;
  if (reconcileEvents) {
    const comparison = reconcile(current, readEventWindow({ dataDir }), options);
    if (unavailable || current.fresh) { result.unavailable = true; comparison.status = 'unavailable'; }
    else if (before !== stamp() || existsSync(`${path}.lock`)) comparison.status = 'busy';
    result.reconciliation = comparison;
  }
  return result;
}
