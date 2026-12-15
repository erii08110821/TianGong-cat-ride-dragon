/**
 * 天工（TianGong）大转录本后台折叠工作线程、冷读内存门禁与图片头部嗅探器（零第三方依赖、全链路 Fail-Open）
 * - createColdReadGate：前台优先调度队列 + 基于 v8.getHeapStatistics() 的高水位内存退避保护
 * - foldLargeTranscriptIfNeeded：超阈值转录本在 node:worker_threads 内联脚本中后台流式扫描，异常或禁用时回退主线程
 * - readImageDimensionsFromFile：仅读取本地图片文件前 64KB 字节解析像素尺寸
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync
} from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';
import {
  estimateTextTokens,
  parseImageDimensionsFromBuffer
} from './insights-contract.mjs';

export const DEFAULT_COLD_READ_MAX_WAITING = 64;
export const DEFAULT_HEAP_HIGH_WATER_RATIO = 2 / 3;
export const DEFAULT_FOLD_THRESHOLD_BYTES = 4 * 1024 * 1024;
const DEFAULT_JSONL_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
const IMAGE_HEADER_READ_BYTES = 64 * 1024;
const PREVIEW_TEXT_LIMIT = 180;
const SUMMARY_LINE_LIMIT = 96;
const COMMAND_OUTPUT_PREVIEW_LIMIT = 2048;
const MAX_FOLD_ARG_STRING_CHARS = 256 * 1024;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const CJK_CHAR_REGEX = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;

function delayMs(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function defaultReadHeapStats() {
  const s = getHeapStatistics();
  return {
    used: s.used_heap_size,
    limit: s.heap_size_limit
  };
}

function normalizeHeapReading(raw) {
  if (!raw || typeof raw !== 'object') return { used: 0, limit: 0 };
  const used = Number(raw.used ?? raw.used_heap_size ?? 0);
  const limit = Number(raw.limit ?? raw.heap_size_limit ?? 0);
  return {
    used: Number.isFinite(used) && used >= 0 ? used : 0,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 0
  };
}

/**
 * 创建冷读内存门禁与优先级调度器（前台请求优先于后台请求，堆内存 >= 2/3 时退避防 OOM）
 */
export function createColdReadGate({
  maxWaiting = DEFAULT_COLD_READ_MAX_WAITING,
  heapHighWaterRatio = DEFAULT_HEAP_HIGH_WATER_RATIO,
  concurrency = 1,
  readHeapStats = null,
  backoffMs = 25,
  maxBackoffRetries = 2
} = {}) {
  const safeMaxWaiting = Number.isFinite(Number(maxWaiting)) && Number(maxWaiting) >= 1
    ? Math.floor(Number(maxWaiting))
    : DEFAULT_COLD_READ_MAX_WAITING;
  const safeRatio = Number.isFinite(Number(heapHighWaterRatio)) && Number(heapHighWaterRatio) > 0 && Number(heapHighWaterRatio) <= 1
    ? Number(heapHighWaterRatio)
    : DEFAULT_HEAP_HIGH_WATER_RATIO;
  const safeConcurrency = Number.isFinite(Number(concurrency)) && Number(concurrency) >= 1
    ? Math.floor(Number(concurrency))
    : 1;
  const safeBackoffMs = Number.isFinite(Number(backoffMs)) && Number(backoffMs) >= 0
    ? Math.floor(Number(backoffMs))
    : 25;
  const safeMaxRetries = Number.isFinite(Number(maxBackoffRetries)) && Number(maxBackoffRetries) >= 0
    ? Math.floor(Number(maxBackoffRetries))
    : 2;
  const statsReader = typeof readHeapStats === 'function' ? readHeapStats : defaultReadHeapStats;

  const queue = [];
  let activeCount = 0;
  let droppedCount = 0;
  let backoffCount = 0;
  let executedCount = 0;

  const inspectHeap = () => {
    try {
      const { used, limit } = normalizeHeapReading(statsReader());
      if (!limit) return { high: false, ratio: 0, used, limit };
      const ratio = used / limit;
      return { high: ratio >= safeRatio, ratio, used, limit };
    } catch {
      // Fail-Open：统计读取异常时不阻塞冷读
      return { high: false, ratio: 0, used: 0, limit: 0 };
    }
  };

  const pump = () => {
    while (activeCount < safeConcurrency && queue.length > 0) {
      const fgIdx = queue.findIndex((item) => item.priority === 'foreground');
      const [job] = queue.splice(fgIdx >= 0 ? fgIdx : 0, 1);
      activeCount += 1;

      void (async () => {
        try {
          let pressure = inspectHeap();
          let attempts = 0;
          while (pressure.high && attempts < job.maxRetries) {
            backoffCount += 1;
            attempts += 1;
            if (job.backoffMs > 0) {
              await delayMs(job.backoffMs);
            }
            pressure = inspectHeap();
          }

          if (pressure.high) {
            droppedCount += 1;
            job.resolve(undefined);
            return;
          }

          executedCount += 1;
          const result = await job.readFn();
          job.resolve(result);
        } catch (err) {
          job.reject(err);
        } finally {
          activeCount = Math.max(0, activeCount - 1);
          pump();
        }
      })();
    }
  };

  return {
    admit(readFn, options = {}) {
      if (typeof readFn !== 'function') {
        return Promise.resolve(undefined);
      }
      const priority = options?.priority === 'background' ? 'background' : 'foreground';
      const jobBackoffMs = Number.isFinite(Number(options?.backoffMs)) && Number(options.backoffMs) >= 0
        ? Math.floor(Number(options.backoffMs))
        : safeBackoffMs;
      const jobMaxRetries = Number.isFinite(Number(options?.maxBackoffRetries)) && Number(options.maxBackoffRetries) >= 0
        ? Math.floor(Number(options.maxBackoffRetries))
        : safeMaxRetries;

      return new Promise((resolve, reject) => {
        if (queue.length >= safeMaxWaiting) {
          if (priority === 'foreground') {
            // 前台请求到达排队上限时，优先淘汰队列尾部低优先级后台任务
            let lastBgIdx = -1;
            for (let i = queue.length - 1; i >= 0; i--) {
              if (queue[i].priority === 'background') {
                lastBgIdx = i;
                break;
              }
            }
            if (lastBgIdx >= 0) {
              const [evicted] = queue.splice(lastBgIdx, 1);
              droppedCount += 1;
              evicted.resolve(undefined);
            } else {
              droppedCount += 1;
              resolve(undefined);
              return;
            }
          } else {
            droppedCount += 1;
            resolve(undefined);
            return;
          }
        }

        queue.push({
          readFn,
          priority,
          backoffMs: jobBackoffMs,
          maxRetries: jobMaxRetries,
          resolve,
          reject
        });
        pump();
      });
    },
    getStats() {
      const pressure = inspectHeap();
      let foregroundWaiting = 0;
      let backgroundWaiting = 0;
      for (const item of queue) {
        if (item.priority === 'background') backgroundWaiting += 1;
        else foregroundWaiting += 1;
      }
      return {
        waiting: queue.length,
        active: activeCount,
        foregroundWaiting,
        backgroundWaiting,
        droppedCount,
        backoffCount,
        executedCount,
        heapRatio: Number(pressure.ratio.toFixed(4)),
        isHighWater: pressure.high
      };
    }
  };
}

/**
 * 安全读取本地图片前 64KB 字节并解析像素宽高，不支持格式、符号链接或异常均返回 null
 */
export function readImageDimensionsFromFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_REGEX.test(filePath)) {
    return null;
  }
  const cleanPath = filePath.trim();
  let lst;
  try {
    lst = lstatSync(cleanPath);
  } catch {
    return null;
  }
  if (!lst.isFile()) return null;

  let fd = null;
  try {
    fd = openSync(cleanPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const targetLen = Math.min(st.size, IMAGE_HEADER_READ_BYTES);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset <= 0) return null;
    const slice = offset === targetLen ? buf : buf.subarray(0, offset);
    return parseImageDimensionsFromBuffer(slice);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * 以固定 64KB 分块缓冲流式逐行扫描 JSONL 文件，绝不一次性整读大文件
 * 若 onEntry 返回 false，立即提前终止扫描
 */
export function scanJsonlLines(filePath, onEntry, { maxLineBytes = DEFAULT_MAX_JSONL_LINE_BYTES } = {}) {
  if (!filePath || !existsSync(filePath)) return;
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return;

    const readBuf = Buffer.allocUnsafe(DEFAULT_JSONL_CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let droppingOversizedLine = false;
    let offset = 0;
    let stopRequested = false;

    const flushLineBuffer = (lineBuf) => {
      const text = lineBuf.toString('utf8').trim();
      if (!text) return true;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return true;
      }
      if (!parsed || typeof parsed !== 'object') return true;
      return onEntry(parsed) !== false;
    };

    while (!stopRequested) {
      const bytesRead = readSync(fd, readBuf, 0, DEFAULT_JSONL_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
          if (droppingOversizedLine) {
            droppingOversizedLine = false;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          if (pendingBytes + part.length > maxLineBytes) {
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          let lineBuf;
          if (pendingChunks.length === 0) {
            lineBuf = part;
          } else {
            pendingChunks.push(Buffer.from(part));
            lineBuf = Buffer.concat(pendingChunks);
            pendingChunks = [];
            pendingBytes = 0;
          }
          if (!flushLineBuffer(lineBuf)) {
            stopRequested = true;
            break;
          }
        }
      }

      if (!stopRequested && sliceStart < bytesRead) {
        const tail = readBuf.subarray(sliceStart, bytesRead);
        if (!droppingOversizedLine) {
          if (pendingBytes + tail.length > maxLineBytes) {
            droppingOversizedLine = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
      }
    }

    if (!stopRequested && !droppingOversizedLine && pendingChunks.length > 0) {
      flushLineBuffer(Buffer.concat(pendingChunks));
    }
  } catch {
    // Fail-Open：文件损坏或瞬态锁冲突时保留已扫描部分
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function toSafeNonNegInt(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseIsoTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function truncateInlineText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

function serializeToolArgsForEst(args) {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function hasTruncatedMarker(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0) {
    return true;
  }
  const fields = [entry.content, entry.thinking];
  for (const text of fields) {
    if (typeof text === 'string' && text.includes('<truncated')) return true;
  }
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const tcRawArgs = tc?.args ?? tc?.arguments ?? tc?.input;
      if (typeof tcRawArgs === 'string' && tcRawArgs.includes('<truncated')) {
        return true;
      }
    }
  }
  return false;
}

function extractToolCallId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of ['tool_call_id', 'call_id', 'toolCallId', 'id']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function extractSkillLoadsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();
  const xmlRegex = /<SKILL[^>]*\bname=["']([^"']+)["']/gi;
  let m;
  while ((m = xmlRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  const headingRegex = /(?:^|\n)Loaded skill:\s*([A-Za-z0-9_.\-\u4e00-\u9fff]+)/gi;
  while ((m = headingRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  return [...found];
}

function summarizeGenericOutput(content) {
  if (typeof content !== 'string' || !content) {
    return {
      exitCode: null,
      isRunningCmd: false,
      isBackgroundHint: false,
      isServerRestart: false,
      isCompaction: false,
      isSettingsChange: false,
      genericTsStartMs: null,
      genericTsEndMs: null
    };
  }
  const exitMatch = content.match(/Command exited with code\s+(-?\d+)/i);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : null;
  const isRunningCmd = /command still running|running in background|started in background/i.test(content);
  const isBackgroundHint = isRunningCmd || /running as daemon|background task|detached/i.test(content);
  const isServerRestart = /server restart|stopped due to server restart/i.test(content);
  const isCompaction = /\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(content);
  const isSettingsChange = /<USER_SETTINGS_CHANGE>/i.test(content);

  let genericTsStartMs = null;
  let genericTsEndMs = null;
  const createdMatch = content.match(/Created At:\s*([^\r\n]+)/);
  const completedMatch = content.match(/Completed At:\s*([^\r\n]+)/);
  if (createdMatch) genericTsStartMs = parseIsoTimestampMs(createdMatch[1]);
  if (completedMatch) genericTsEndMs = parseIsoTimestampMs(completedMatch[1]);

  return {
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    isRunningCmd,
    isBackgroundHint,
    isServerRestart,
    isCompaction,
    isSettingsChange,
    genericTsStartMs,
    genericTsEndMs
  };
}

function compactEditItem(item, itemCharThreshold = MAX_FOLD_ARG_STRING_CHARS) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const itemOut = { ...item };
  for (const field of ['create', 'content', 'text', 'Content']) {
    const fv = itemOut[field];
    if (typeof fv === 'string' && fv.length > itemCharThreshold) {
      itemOut[field] = fv.slice(0, 1024);
      itemOut[`__${field}_lineCount`] = fv.split(/\r?\n/).length;
    }
  }
  return itemOut;
}

function compactToolArgValue(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return rawArgs;
  if (typeof rawArgs === 'string') {
    if (rawArgs.length <= MAX_FOLD_ARG_STRING_CHARS) return rawArgs;
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return compactToolArgValue(parsed);
        }
      } catch {
        // JSON 解析失败则回退截断
      }
    }
    return rawArgs.slice(0, MAX_FOLD_ARG_STRING_CHARS);
  }
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (k === 'edits') {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (v.length > MAX_FOLD_ARG_STRING_CHARS && trimmed.startsWith('[')) {
          try {
            const parsedEdits = JSON.parse(trimmed);
            if (Array.isArray(parsedEdits)) {
              out[k] = parsedEdits.map((item) => compactEditItem(item, 1024));
              continue;
            }
          } catch {
            // JSON 数组解析失败则按常规长字符串截断
          }
        }
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) => compactEditItem(item, MAX_FOLD_ARG_STRING_CHARS));
        continue;
      }
    }
    if (typeof v === 'string' && v.length > MAX_FOLD_ARG_STRING_CHARS) {
      // 保留超长代码内容的行数元数据同时截断正文，防止后台折叠传递大字符串
      const lineCount = v.split(/\r?\n/).length;
      out[k] = v.slice(0, 1024);
      out[`__${k}_lineCount`] = lineCount;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractLightweightEntry(raw, seqFallback) {
  const stepIndex = Number.isInteger(raw.step_index) ? raw.step_index : seqFallback;
  const nextSeq = Math.max(seqFallback + 1, stepIndex + 1);

  const type = String(raw.type || 'UNKNOWN').trim().toUpperCase();
  const status = raw.cancelled || raw.canceled ? 'CANCELLED' : String(raw.status || 'UNKNOWN').trim().toUpperCase();
  const tsMs = parseIsoTimestampMs(raw.created_at);
  const model = String(raw.model || '').trim();
  const contentStr = typeof raw.content === 'string' ? raw.content : '';
  const thinkingStr = typeof raw.thinking === 'string' ? raw.thinking : '';

  const contentEstTokens = estimateTextTokens(contentStr);
  const thinkingEstTokens = estimateTextTokens(thinkingStr);

  const rawMediaList = [];
  if (Array.isArray(raw.media)) rawMediaList.push(...raw.media);
  if (Array.isArray(raw.attachments)) rawMediaList.push(...raw.attachments);
  if (Array.isArray(raw.images)) rawMediaList.push(...raw.images);
  const mediaRaw = [];
  for (const item of rawMediaList) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = String(item.uri || item.path || item.filePath || '').trim();
    if (!rawPath) continue;
    mediaRaw.push({
      rawPath,
      mimeType: String(item.mime_type || item.mimeType || ''),
      bytes: toSafeNonNegInt(item.bytes)
    });
  }

  const isPlanner = type === 'PLANNER_RESPONSE';
  const isCheckpoint = type === 'CHECKPOINT' || type === 'COMPACTION' || type === 'SUMMARY';
  const isForkNotice = type === 'SYSTEM_MESSAGE' && /<fork_notice>|Conversation Forked/i.test(contentStr);
  const genericSig = type === 'GENERIC'
    ? summarizeGenericOutput(contentStr)
    : {
        exitCode: null,
        isRunningCmd: false,
        isBackgroundHint: false,
        isServerRestart: !isPlanner && /server restart|stopped due to server restart/i.test(contentStr),
        isCompaction: isCheckpoint || (!isPlanner && /\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(contentStr)),
        isSettingsChange: !isPlanner && /<USER_SETTINGS_CHANGE>/i.test(contentStr),
        genericTsStartMs: null,
        genericTsEndMs: null
      };

  const skillLoadsFromText = (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE')
    ? extractSkillLoadsFromText(contentStr)
    : [];

  const toolCallsRaw = [];
  let toolCallsEstTokens = 0;
  if (Array.isArray(raw.tool_calls)) {
    for (const tc of raw.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const name = String(tc.name || '').trim();
      const rawArgs = tc.args ?? tc.arguments ?? tc.input;
      const argsStr = serializeToolArgsForEst(rawArgs);
      const estTokens = estimateTextTokens(name) + estimateTextTokens(argsStr);
      toolCallsEstTokens += estTokens;
      toolCallsRaw.push({
        id: extractToolCallId(tc),
        name,
        estTokens,
        args: compactToolArgValue(rawArgs)
      });
    }
  }

  const preview = truncateInlineText(contentStr || thinkingStr, PREVIEW_TEXT_LIMIT);
  const summaryLine = truncateInlineText(contentStr || thinkingStr, SUMMARY_LINE_LIMIT);
  const hasOutput = type === 'GENERIC' && contentStr.trim().length > 0;
  const outputPreview = type === 'GENERIC' && contentStr
    ? (contentStr.length > COMMAND_OUTPUT_PREVIEW_LIMIT
        ? contentStr.slice(0, COMMAND_OUTPUT_PREVIEW_LIMIT)
        : contentStr)
    : '';
  const hasError = Boolean(
    raw.error || raw.is_error || raw.isError || raw.ok === false ||
    raw.structuredContent?.ok === false || raw.structured_content?.ok === false ||
    status === 'ERROR' ||
    status === 'FAILED' ||
    type === 'ERROR_MESSAGE'
  );

  const record = {
    stepIndex,
    type,
    status,
    tsMs,
    model,
    inputTokens: toSafeNonNegInt(raw.input_tokens),
    cacheReadTokens: toSafeNonNegInt(raw.cache_read_tokens),
    outputTokens: toSafeNonNegInt(raw.output_tokens),
    contentEstTokens,
    thinkingEstTokens,
    toolCallsEstTokens,
    hasText: contentStr.trim().length > 0,
    hasThinking: thinkingStr.trim().length > 0,
    preview,
    summaryLine,
    outputPreview,
    hasOutput,
    mediaRaw,
    toolCallId: extractToolCallId(raw),
    toolCallsRaw,
    skillLoadsFromText,
    isCompaction: genericSig.isCompaction,
    isServerRestart: genericSig.isServerRestart,
    isSettingsChange: genericSig.isSettingsChange,
    isForkNotice,
    exitCode: genericSig.exitCode,
    isRunningCmd: genericSig.isRunningCmd,
    isBackgroundHint: genericSig.isBackgroundHint,
    genericDurationMs: (genericSig.genericTsStartMs !== null && genericSig.genericTsEndMs !== null)
      ? Math.max(0, genericSig.genericTsEndMs - genericSig.genericTsStartMs)
      : null,
    hasError,
    hasTruncatedContent: hasTruncatedMarker(raw)
  };

  return { record, nextSeq };
}

/**
 * 在主线程以 64KB 分块流式扫描 transcript.jsonl，返回轻量事件摘要列表
 */
export function foldTranscriptSync(transcriptPath, { maxLineBytes = DEFAULT_MAX_JSONL_LINE_BYTES } = {}) {
  const entries = [];
  let seqFallback = 0;
  scanJsonlLines(transcriptPath, (raw) => {
    const { record, nextSeq } = extractLightweightEntry(raw, seqFallback);
    seqFallback = nextSeq;
    entries.push(record);
  }, { maxLineBytes });
  return entries;
}

/**
 * 完全自包含的内联 Worker 源码（零外部文件依赖，经 esbuild 打包进 dist/sidecar.mjs 后仍可直接运行）
 */
export const INLINE_WORKER_CODE = `'use strict';
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');

const CHUNK_BYTES = ${DEFAULT_JSONL_CHUNK_BYTES};
const PREVIEW_LIMIT = ${PREVIEW_TEXT_LIMIT};
const SUMMARY_LIMIT = ${SUMMARY_LINE_LIMIT};
const OUTPUT_PREVIEW_LIMIT = ${COMMAND_OUTPUT_PREVIEW_LIMIT};
const MAX_ARG_STR_CHARS = ${MAX_FOLD_ARG_STRING_CHARS};
const CJK_RE = ${CJK_CHAR_REGEX.toString()};

function estimateTextTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = typeof text === 'string' ? text : String(text);
  if (!s) return 0;
  const m = s.match(CJK_RE);
  const cjk = m ? m.length : 0;
  const other = Math.max(0, s.length - cjk);
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

function toSafeNonNegInt(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseIsoTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function truncateInlineText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return compact.slice(0, Math.max(0, maxLen - 3)) + '...';
}

function serializeToolArgsForEst(args) {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try { return JSON.stringify(args, null, 2); } catch { return String(args); }
}

function hasTruncatedMarker(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0) return true;
  if (typeof entry.content === 'string' && entry.content.includes('<truncated')) return true;
  if (typeof entry.thinking === 'string' && entry.thinking.includes('<truncated')) return true;
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const a = tc && (tc.args !== undefined ? tc.args : (tc.arguments !== undefined ? tc.arguments : tc.input));
      if (typeof a === 'string' && a.includes('<truncated')) return true;
    }
  }
  return false;
}

function extractToolCallId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const keys = ['tool_call_id', 'call_id', 'toolCallId', 'id'];
  for (let i = 0; i < keys.length; i++) {
    const val = obj[keys[i]];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function extractSkillLoadsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();
  const xmlRe = /<SKILL[^>]*\\bname=["']([^"']+)["']/gi;
  let m;
  while ((m = xmlRe.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  const headRe = /(?:^|\\n)Loaded skill:\\s*([A-Za-z0-9_.\\-\\u4e00-\\u9fff]+)/gi;
  while ((m = headRe.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  return Array.from(found);
}

function summarizeGenericOutput(content) {
  if (typeof content !== 'string' || !content) {
    return {
      exitCode: null,
      isRunningCmd: false,
      isBackgroundHint: false,
      isServerRestart: false,
      isCompaction: false,
      isSettingsChange: false,
      genericTsStartMs: null,
      genericTsEndMs: null
    };
  }
  const exitMatch = content.match(/Command exited with code\\s+(-?\\d+)/i);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : null;
  const isRunningCmd = /command still running|running in background|started in background/i.test(content);
  const isBackgroundHint = isRunningCmd || /running as daemon|background task|detached/i.test(content);
  const isServerRestart = /server restart|stopped due to server restart/i.test(content);
  const isCompaction = /\\/compact\\b|resuming from a compaction|context compacted|conversation summary/i.test(content);
  const isSettingsChange = /<USER_SETTINGS_CHANGE>/i.test(content);
  const createdMatch = content.match(/Created At:\\s*([^\\r\\n]+)/);
  const completedMatch = content.match(/Completed At:\\s*([^\\r\\n]+)/);
  return {
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    isRunningCmd,
    isBackgroundHint,
    isServerRestart,
    isCompaction,
    isSettingsChange,
    genericTsStartMs: createdMatch ? parseIsoTimestampMs(createdMatch[1]) : null,
    genericTsEndMs: completedMatch ? parseIsoTimestampMs(completedMatch[1]) : null
  };
}

function compactEditItem(item, itemCharThreshold) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const itemOut = { ...item };
  const fields = ['create', 'content', 'text', 'Content'];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const fv = itemOut[field];
    if (typeof fv === 'string' && fv.length > itemCharThreshold) {
      itemOut[field] = fv.slice(0, 1024);
      itemOut['__' + field + '_lineCount'] = fv.split(/\\r?\\n/).length;
    }
  }
  return itemOut;
}

function compactToolArgValue(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return rawArgs;
  if (typeof rawArgs === 'string') {
    if (rawArgs.length <= MAX_ARG_STR_CHARS) return rawArgs;
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return compactToolArgValue(parsed);
        }
      } catch {
        // fallback truncate
      }
    }
    return rawArgs.slice(0, MAX_ARG_STR_CHARS);
  }
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  const out = {};
  const entries = Object.entries(rawArgs);
  for (let i = 0; i < entries.length; i++) {
    const k = entries[i][0];
    const v = entries[i][1];
    if (k === 'edits') {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (v.length > MAX_ARG_STR_CHARS && trimmed.startsWith('[')) {
          try {
            const parsedEdits = JSON.parse(trimmed);
            if (Array.isArray(parsedEdits)) {
              out[k] = parsedEdits.map((item) => compactEditItem(item, 1024));
              continue;
            }
          } catch {
            // fallback truncate
          }
        }
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) => compactEditItem(item, MAX_ARG_STR_CHARS));
        continue;
      }
    }
    if (typeof v === 'string' && v.length > MAX_ARG_STR_CHARS) {
      out[k] = v.slice(0, 1024);
      out['__' + k + '_lineCount'] = v.split(/\\r?\\n/).length;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function runFold() {
  const transcriptPath = workerData && workerData.transcriptPath;
  const maxLineBytes = (workerData && workerData.maxLineBytes) || ${DEFAULT_MAX_JSONL_LINE_BYTES};
  const entries = [];
  let seqFallback = 0;
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.size) {
      parentPort.postMessage({ ok: true, entries });
      return;
    }
    const readBuf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let dropping = false;
    let offset = 0;

    const handleLine = (lineBuf) => {
      const text = lineBuf.toString('utf8').trim();
      if (!text) return;
      let raw;
      try { raw = JSON.parse(text); } catch { return; }
      if (!raw || typeof raw !== 'object') return;

      const stepIndex = Number.isInteger(raw.step_index) ? raw.step_index : seqFallback;
      seqFallback = Math.max(seqFallback + 1, stepIndex + 1);
      const type = String(raw.type || 'UNKNOWN').trim().toUpperCase();
      const status = raw.cancelled || raw.canceled ? 'CANCELLED' : String(raw.status || 'UNKNOWN').trim().toUpperCase();
      const tsMs = parseIsoTimestampMs(raw.created_at);
      const model = String(raw.model || '').trim();
      const contentStr = typeof raw.content === 'string' ? raw.content : '';
      const thinkingStr = typeof raw.thinking === 'string' ? raw.thinking : '';

      const rawMediaList = [];
      if (Array.isArray(raw.media)) rawMediaList.push(...raw.media);
      if (Array.isArray(raw.attachments)) rawMediaList.push(...raw.attachments);
      if (Array.isArray(raw.images)) rawMediaList.push(...raw.images);
      const mediaRaw = [];
      for (let i = 0; i < rawMediaList.length; i++) {
        const item = rawMediaList[i];
        if (!item || typeof item !== 'object') continue;
        const rawPath = String(item.uri || item.path || item.filePath || '').trim();
        if (!rawPath) continue;
        mediaRaw.push({
          rawPath,
          mimeType: String(item.mime_type || item.mimeType || ''),
          bytes: toSafeNonNegInt(item.bytes)
        });
      }

      const isPlanner = type === 'PLANNER_RESPONSE';
      const isCheckpoint = type === 'CHECKPOINT' || type === 'COMPACTION' || type === 'SUMMARY';
      const isForkNotice = type === 'SYSTEM_MESSAGE' && /<fork_notice>|Conversation Forked/i.test(contentStr);
      const genericSig = type === 'GENERIC'
        ? summarizeGenericOutput(contentStr)
        : {
            exitCode: null,
            isRunningCmd: false,
            isBackgroundHint: false,
            isServerRestart: !isPlanner && /server restart|stopped due to server restart/i.test(contentStr),
            isCompaction: isCheckpoint || (!isPlanner && /\\/compact\\b|resuming from a compaction|context compacted|conversation summary/i.test(contentStr)),
            isSettingsChange: !isPlanner && /<USER_SETTINGS_CHANGE>/i.test(contentStr),
            genericTsStartMs: null,
            genericTsEndMs: null
          };

      const skillLoadsFromText = (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE')
        ? extractSkillLoadsFromText(contentStr)
        : [];

      const toolCallsRaw = [];
      let toolCallsEstTokens = 0;
      if (Array.isArray(raw.tool_calls)) {
        for (let i = 0; i < raw.tool_calls.length; i++) {
          const tc = raw.tool_calls[i];
          if (!tc || typeof tc !== 'object') continue;
          const name = String(tc.name || '').trim();
          const rawArgs = tc.args !== undefined ? tc.args : (tc.arguments !== undefined ? tc.arguments : tc.input);
          const estTokens = estimateTextTokens(name) + estimateTextTokens(serializeToolArgsForEst(rawArgs));
          toolCallsEstTokens += estTokens;
          toolCallsRaw.push({
            id: extractToolCallId(tc),
            name,
            estTokens,
            args: compactToolArgValue(rawArgs)
          });
        }
      }

      entries.push({
        stepIndex,
        type,
        status,
        tsMs,
        model,
        inputTokens: toSafeNonNegInt(raw.input_tokens),
        cacheReadTokens: toSafeNonNegInt(raw.cache_read_tokens),
        outputTokens: toSafeNonNegInt(raw.output_tokens),
        contentEstTokens: estimateTextTokens(contentStr),
        thinkingEstTokens: estimateTextTokens(thinkingStr),
        toolCallsEstTokens,
        hasText: contentStr.trim().length > 0,
        hasThinking: thinkingStr.trim().length > 0,
        preview: truncateInlineText(contentStr || thinkingStr, PREVIEW_LIMIT),
        summaryLine: truncateInlineText(contentStr || thinkingStr, SUMMARY_LIMIT),
        outputPreview: type === 'GENERIC' && contentStr
          ? (contentStr.length > OUTPUT_PREVIEW_LIMIT ? contentStr.slice(0, OUTPUT_PREVIEW_LIMIT) : contentStr)
          : '',
        hasOutput: type === 'GENERIC' && contentStr.trim().length > 0,
        mediaRaw,
        toolCallId: extractToolCallId(raw),
        toolCallsRaw,
        skillLoadsFromText,
        isCompaction: genericSig.isCompaction,
        isServerRestart: genericSig.isServerRestart,
        isSettingsChange: genericSig.isSettingsChange,
        isForkNotice,
        exitCode: genericSig.exitCode,
        isRunningCmd: genericSig.isRunningCmd,
        isBackgroundHint: genericSig.isBackgroundHint,
        genericDurationMs: (genericSig.genericTsStartMs !== null && genericSig.genericTsEndMs !== null)
          ? Math.max(0, genericSig.genericTsEndMs - genericSig.genericTsStartMs)
          : null,
        hasError: Boolean(raw.error || raw.is_error || raw.isError || raw.ok === false ||
          raw.structuredContent?.ok === false || raw.structured_content?.ok === false || status === 'ERROR' || status === 'FAILED' || type === 'ERROR_MESSAGE'),
        hasTruncatedContent: hasTruncatedMarker(raw)
      });
    };

    while (true) {
      const bytesRead = fs.readSync(fd, readBuf, 0, CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
          if (dropping) {
            dropping = false;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          if (pendingBytes + part.length > maxLineBytes) {
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          const lineBuf = pendingChunks.length === 0
            ? part
            : (pendingChunks.push(Buffer.from(part)), Buffer.concat(pendingChunks));
          pendingChunks = [];
          pendingBytes = 0;
          handleLine(lineBuf);
        }
      }
      if (sliceStart < bytesRead) {
        const tail = readBuf.subarray(sliceStart, bytesRead);
        if (!dropping) {
          if (pendingBytes + tail.length > maxLineBytes) {
            dropping = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
      }
    }
    if (!dropping && pendingChunks.length > 0) {
      handleLine(Buffer.concat(pendingChunks));
    }
    parentPort.postMessage({ ok: true, entries });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

runFold();
`;

function runFoldInWorker(transcriptPath, { maxLineBytes, timeoutMs, workerFactory = null }) {
  return new Promise((resolve, reject) => {
    let worker;
    let settled = false;
    let timer = null;

    const finish = (err, entries = null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (err && worker && typeof worker.terminate === 'function') {
        try {
          Promise.resolve(worker.terminate()).catch(() => {});
        } catch {
          /* noop */
        }
      }
      if (err) reject(err);
      else resolve(entries);
    };

    try {
      worker = typeof workerFactory === 'function'
        ? workerFactory(INLINE_WORKER_CODE, { eval: true, workerData: { transcriptPath, maxLineBytes } })
        : new Worker(INLINE_WORKER_CODE, { eval: true, workerData: { transcriptPath, maxLineBytes } });

      worker.on('message', (msg) => {
        if (msg && msg.ok === true && Array.isArray(msg.entries)) {
          finish(null, msg.entries);
        } else {
          finish(new Error(msg?.error || 'worker_failed'));
        }
      });
      worker.on('error', (err) => {
        finish(err || new Error('worker_error'));
      });
      worker.on('exit', (code) => {
        if (!settled) {
          finish(new Error(`worker_exit_${code}`));
        }
      });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error('worker_timeout'));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * 超出体积阈值的大转录本自动投入后台 Worker 线程流式折叠；
 * 低于阈值、禁用 Worker 或发生任何 Worker 异常时自动 Fail-Open 回退主线程流式解析
 */
export async function foldLargeTranscriptIfNeeded(
  transcriptPath,
  {
    thresholdBytes = DEFAULT_FOLD_THRESHOLD_BYTES,
    maxLineBytes = DEFAULT_MAX_JSONL_LINE_BYTES,
    disableWorker = false,
    forceWorker = false,
    timeoutMs = 20_000,
    gate = null,
    priority = 'foreground',
    workerFactory = null
  } = {}
) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || CONTROL_CHAR_REGEX.test(transcriptPath)) {
    return {
      ok: false,
      transcriptPath: '',
      bytes: 0,
      lineCount: 0,
      usedWorker: false,
      fallbackReason: 'invalid_path',
      entries: []
    };
  }

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return {
      ok: false,
      transcriptPath,
      bytes: 0,
      lineCount: 0,
      usedWorker: false,
      fallbackReason: 'not_found',
      entries: []
    };
  }

  if (!st.isFile()) {
    return {
      ok: false,
      transcriptPath,
      bytes: 0,
      lineCount: 0,
      usedWorker: false,
      fallbackReason: 'not_file',
      entries: []
    };
  }

  const fileBytes = st.size;
  const safeThreshold = Number.isFinite(Number(thresholdBytes)) && Number(thresholdBytes) >= 0
    ? Number(thresholdBytes)
    : DEFAULT_FOLD_THRESHOLD_BYTES;

  const executeFold = async () => {
    const shouldUseWorker = !disableWorker && (forceWorker || fileBytes > safeThreshold);
    if (!shouldUseWorker) {
      const entries = foldTranscriptSync(transcriptPath, { maxLineBytes });
      return {
        ok: true,
        transcriptPath,
        bytes: fileBytes,
        lineCount: entries.length,
        usedWorker: false,
        fallbackReason: disableWorker ? 'worker_disabled' : 'below_threshold',
        entries
      };
    }

    try {
      const entries = await runFoldInWorker(transcriptPath, {
        maxLineBytes,
        timeoutMs,
        workerFactory
      });
      return {
        ok: true,
        transcriptPath,
        bytes: fileBytes,
        lineCount: entries.length,
        usedWorker: true,
        fallbackReason: null,
        entries
      };
    } catch (err) {
      // Fail-Open：Worker 执行或 eval 受限时无缝回退主线程流式解析
      const entries = foldTranscriptSync(transcriptPath, { maxLineBytes });
      return {
        ok: true,
        transcriptPath,
        bytes: fileBytes,
        lineCount: entries.length,
        usedWorker: false,
        fallbackReason: err?.message ? String(err.message) : 'worker_fallback',
        entries
      };
    }
  };

  if (gate && typeof gate.admit === 'function') {
    const gated = await gate.admit(executeFold, { priority });
    if (gated === undefined) {
      return {
        ok: false,
        transcriptPath,
        bytes: fileBytes,
        lineCount: 0,
        usedWorker: false,
        fallbackReason: 'cold_read_gated',
        entries: []
      };
    }
    return gated;
  }

  return executeFold();
}
