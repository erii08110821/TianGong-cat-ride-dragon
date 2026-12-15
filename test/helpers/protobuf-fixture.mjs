/**
 * 单元测试共享辅助：构造符合 Antigravity 2.31 真实字段号的 Protobuf 夹具
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 仅为合成宿主提供真实解码路径，测试不访问本机会话库。
export function writeGenerationFixture(appDataDir, conversationId, models) {
  const folder = join(appDataDir, 'conversations');
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, conversationId + '.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); DELETE FROM gen_metadata');
    const add = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    models.forEach((modelName, i) => add.run(i, buildGenMetadataBlob({ modelName, outputTokens: 32 })));
  } finally { db.close(); }
}

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

export function pbBytes(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

function encodeTimestamp(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const sec = Math.floor(safeMs / 1000);
  const nanos = Math.floor((safeMs - sec * 1000) * 1e6);
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

function encodeDuration(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const sec = Math.floor(safeMs / 1000);
  const nanos = Math.round((safeMs - sec * 1000) * 1e6);
  const parts = [];
  if (sec > 0) parts.push(pbVarint(1, sec));
  if (nanos > 0) parts.push(pbVarint(2, nanos));
  if (parts.length === 0) parts.push(pbVarint(1, 0));
  return Buffer.concat(parts);
}

function encodeContextBreakdown(categories) {
  const groups = [];
  for (const cat of categories) {
    if (!cat || typeof cat !== 'object') continue;
    const groupParts = [];
    if (cat.label) groupParts.push(pbBytes(1, String(cat.label)));
    if (cat.tokens !== undefined && cat.tokens !== null) {
      groupParts.push(pbVarint(4, Math.max(0, Math.trunc(Number(cat.tokens) || 0))));
    }
    if (Array.isArray(cat.children)) {
      for (const child of cat.children) {
        if (!child || typeof child !== 'object') continue;
        const childParts = [];
        if (child.label) childParts.push(pbBytes(1, String(child.label)));
        if (child.tokens !== undefined && child.tokens !== null) {
          childParts.push(pbVarint(3, Math.max(0, Math.trunc(Number(child.tokens) || 0))));
        }
        if (childParts.length > 0) {
          groupParts.push(pbBytes(5, Buffer.concat(childParts)));
        }
      }
    }
    if (groupParts.length > 0) {
      groups.push(pbBytes(1, Buffer.concat(groupParts)));
    }
  }
  return groups.length > 0 ? Buffer.concat(groups) : null;
}

export function buildGenMetadataBlob({
  modelName = '',
  modelEnum = null,
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  thinkingTokens = null,
  answerTokens = null,
  contextUsedTokens = null,
  contextMaxTokens = null,
  contextCategories = null,
  ttftMs = null,
  streamingMs = null,
  retries = null,
  stepIndex = 1,
  stepIndices = null
} = {}) {
  const usageParts = [
    pbVarint(2, inputTokens),
    pbVarint(3, outputTokens),
    pbVarint(5, cacheReadTokens)
  ];
  if (thinkingTokens !== null && thinkingTokens !== undefined) {
    usageParts.push(pbVarint(9, Math.max(0, Math.trunc(Number(thinkingTokens) || 0))));
  }
  if (answerTokens !== null && answerTokens !== undefined) {
    usageParts.push(pbVarint(10, Math.max(0, Math.trunc(Number(answerTokens) || 0))));
  }
  const usage = Buffer.concat(usageParts);

  const chatParts = [];
  if (modelEnum !== null && modelEnum !== undefined) {
    chatParts.push(pbVarint(3, Math.trunc(Number(modelEnum) || 0)));
  }
  chatParts.push(pbBytes(4, usage));

  const hasContext =
    (contextUsedTokens !== null && contextUsedTokens !== undefined) ||
    (contextMaxTokens !== null && contextMaxTokens !== undefined) ||
    (Array.isArray(contextCategories) && contextCategories.length > 0);
  if (hasContext) {
    const ctxParts = [];
    if (contextUsedTokens !== null && contextUsedTokens !== undefined) {
      ctxParts.push(pbVarint(1, Math.max(0, Math.trunc(Number(contextUsedTokens) || 0))));
    }
    if (Array.isArray(contextCategories) && contextCategories.length > 0) {
      const breakdown = encodeContextBreakdown(contextCategories);
      if (breakdown) ctxParts.push(pbBytes(3, breakdown));
    }
    if (contextMaxTokens !== null && contextMaxTokens !== undefined) {
      ctxParts.push(pbVarint(4, Math.max(0, Math.trunc(Number(contextMaxTokens) || 0))));
    }
    const start = pbBytes(10, Buffer.concat(ctxParts));
    chatParts.push(pbBytes(9, start));
  }

  if (ttftMs !== null && ttftMs !== undefined) {
    chatParts.push(pbBytes(11, encodeDuration(ttftMs)));
  }
  if (streamingMs !== null && streamingMs !== undefined) {
    chatParts.push(pbBytes(12, encodeDuration(streamingMs)));
  }
  if (retries !== null && retries !== undefined) {
    chatParts.push(pbVarint(14, Math.max(0, Math.trunc(Number(retries) || 0))));
  }
  chatParts.push(pbBytes(21, modelName));

  const chat = Buffer.concat(chatParts);
  const genParts = [pbBytes(1, chat)];
  if (Array.isArray(stepIndices)) {
    for (const idx of stepIndices) {
      genParts.push(pbVarint(2, idx));
    }
  } else if (stepIndex !== null && stepIndex !== undefined) {
    genParts.push(pbVarint(2, stepIndex));
  }
  return Buffer.concat(genParts);
}

/**
 * 构造 steps.metadata Protobuf 夹具
 * - 兼容旧用法：buildStepMetadataBlob(createdMs)
 * - 扩展用法：buildStepMetadataBlob({ createdMs, viewableMs, finishedMs, completedMs })
 */
export function buildStepMetadataBlob(createdMsOrTimings) {
  if (createdMsOrTimings && typeof createdMsOrTimings === 'object') {
    const parts = [];
    const { createdMs, viewableMs, finishedMs, completedMs } = createdMsOrTimings;
    if (createdMs !== null && createdMs !== undefined) parts.push(pbBytes(1, encodeTimestamp(createdMs)));
    if (viewableMs !== null && viewableMs !== undefined) parts.push(pbBytes(6, encodeTimestamp(viewableMs)));
    if (finishedMs !== null && finishedMs !== undefined) parts.push(pbBytes(7, encodeTimestamp(finishedMs)));
    if (completedMs !== null && completedMs !== undefined) parts.push(pbBytes(8, encodeTimestamp(completedMs)));
    return Buffer.concat(parts);
  }
  return pbBytes(1, encodeTimestamp(createdMsOrTimings));
}
