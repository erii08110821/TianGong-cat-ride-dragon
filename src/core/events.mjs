/**
 * 天工（TianGong）拦截与守护事件滚动日志
 * 存储位置：${PLUGIN_DATA}/events.jsonl（最多保留最近 200 条，全路径 Fail-Open）
 * - 采用短文件锁 + 单行追加写 + 超阈值滚动裁剪，杜绝多路 Swarm 并发覆写丢日志
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  appendFileSyncWithRetry,
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';

export const MAX_EVENTS = 200;
const COMPACT_TRIGGER_BYTES = 48 * 1024;

export function getEventsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'events.jsonl');
}

function getEventsLockPath(filePath) {
  return `${filePath}.lock`;
}

function parseJsonlLines(raw) {
  if (!raw) return [];
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        for (const key of ['id', 'conversationId', 'event', 'rule', 'action']) {
          if (typeof parsed[key] === 'string') parsed[key] = safeSignalIdentifier(parsed[key]);
        }
        items.push(redactCredentialsDeep(parsed).value);
      }
    } catch {
      // 跳过损坏行
    }
  }
  return items;
}

function readRawEvents(filePath, { throwOnIoError = false } = {}) {
  try {
    const raw = readFileSyncWithRetry(filePath);
    if (raw === null) return [];
    return parseJsonlLines(raw);
  } catch (err) {
    if (throwOnIoError) throw err;
    return [];
  }
}

function atomicWriteLines(filePath, items) {
  const content = items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  atomicWriteFileSync(filePath, content);
}

/** 裁剪与对账都按物理追加顺序取尾窗。满窗时首行所在毫秒也可能已被裁去一部分。 */
function retainedWindow(items) {
  if (items.length < MAX_EVENTS) return { events: items, droppedThrough: 0 };
  const first = items.length - MAX_EVENTS;
  let droppedThrough = 0;
  // 迟到的重送保留原决策时间，滚到首行时也不能把已淘汰的历史带回窗口。
  for (let i = 0; i <= first; i++) {
    for (const ts of [items[i].ts, items[i].rolledThrough]) {
      if (Number.isSafeInteger(ts) && ts <= 8640000000000000) droppedThrough = Math.max(droppedThrough, ts);
    }
  }
  return { events: items.slice(first), droppedThrough };
}

/** 对账专用：同一份快照提供保留行与下界，不经按事件时间排序的展示查询。 */
export function readEventWindow({ dataDir } = {}) {
  return retainedWindow(readRawEvents(getEventsPath(dataDir)));
}

/**
 * 追加一条事件并在超阈值时滚动裁剪至最近 MAX_EVENTS 条。
 * 目标与原因落盘前先脱敏再截断（拦截事件的目标常是命令原文，可能带口令或令牌）
 */
export function appendEvent(entry, { dataDir, reviewRetry = false } = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    const filePath = join(dir, 'events.jsonl');
    const ts = Number.isFinite(entry?.ts) ? entry.ts : Date.now();
    // 仅实际审查拦截允许携带固定长度摘要；静默探测和其他事件沿用原结构。
    const review = ((entry?.rule === 'daily_review_before_commit' && entry.event === 'PreToolUse' && entry.action === 'deny') ||
      (entry?.rule === 'stop_require_daily_review' && entry.event === 'Stop' && entry.action === 'continue')) &&
      typeof entry.id === 'string' && /^dr-[a-f0-9]{32}$/.test(entry.id) &&
      typeof entry.reviewBatchId === 'string' && /^[a-f0-9]{32}$/.test(entry.reviewBatchId);
    const version = typeof entry?.reviewVersion === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(entry.reviewVersion)
      ? entry.reviewVersion : '';
    const record = {
      id: safeSignalIdentifier(entry?.id || `${ts}-${randomBytes(3).toString('hex')}`),
      ts,
      iso: new Date(ts).toISOString(),
      event: safeSignalIdentifier(entry?.event || 'Unknown'),
      rule: safeSignalIdentifier(entry?.rule || 'unknown'),
      action: safeSignalIdentifier(entry?.action || 'info'),
      conversationId: safeSignalIdentifier(entry?.conversationId || ''),
      ...(review ? { reviewBatchId: entry.reviewBatchId, reviewVersion: version } : {}),
      ...(entry?.event === 'Blueprint' && /^[a-f0-9]{16}$/.test(entry?.workspaceHash)
        ? { workspaceHash: entry.workspaceHash } : {}),
      target: redactCredentialText(String(entry?.target || '')),
      reason: redactCredentialText(String(entry?.reason || '')).slice(0, 600),
      estimatedSavedUsd: Number.isFinite(Number(entry?.estimatedSavedUsd))
        ? Number(Number(entry.estimatedSavedUsd).toFixed(4))
        : 0
    };

    return withFileLockSync(getEventsLockPath(filePath), () => {
      // 统计端曾失败时，重送只补缺的一侧，不能将同一条审计追加两次。
      if (review && reviewRetry) {
        const prior = readRawEvents(filePath, { throwOnIoError: true }).find(item => item.id === record.id);
        if (prior) return prior;
      }
      appendFileSyncWithRetry(filePath, JSON.stringify(record) + '\n');
      let size = 0;
      try {
        size = statSync(filePath).size;
      } catch {
        size = 0;
      }
      if (size > COMPACT_TRIGGER_BYTES) {
        const existing = readRawEvents(filePath, { throwOnIoError: true });
        if (existing.length > MAX_EVENTS) {
          const { events, droppedThrough } = retainedWindow(existing);
          // 仅在首行时间倒退时随裁剪原子保存边界，不增加额外事件或第二个文件。
          if (droppedThrough > (events[0].ts || 0)) events[0].rolledThrough = droppedThrough;
          atomicWriteLines(filePath, events);
        }
      }
      return record;
    });
  } catch {
    return null;
  }
}

/**
 * 查询近期事件（按时间倒序）
 */
export function readEvents({ dataDir, limit = 200, event = '', action = '', rule = '' } = {}) {
  const filePath = getEventsPath(dataDir);
  let items = readRawEvents(filePath);
  if (items.length) delete items[0].rolledThrough;
  if (event) items = items.filter((e) => e.event === event);
  if (action) items = items.filter((e) => e.action === action);
  if (rule) items = items.filter((e) => e.rule === rule);
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const max = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || MAX_EVENTS));
  return items.slice(0, max);
}

/**
 * 清空全部事件日志
 */
export function clearEvents({ dataDir } = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    const filePath = join(dir, 'events.jsonl');
    withFileLockSync(getEventsLockPath(filePath), () => {
      atomicWriteLines(filePath, []);
    });
    return true;
  } catch {
    return false;
  }
}
