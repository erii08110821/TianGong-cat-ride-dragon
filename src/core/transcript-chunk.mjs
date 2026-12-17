// Hook 与离线采集共用的只读分段解析，不加载演进存储或采集器。
import { statSync, openSync, readSync, closeSync } from 'node:fs';

export const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
// 首次扫描只取尾页。已有游标时逐页追赶，超过本轮预算的完整行留给下一轮。
const MAX_INCREMENTAL_PAGES = 4;
export const MAX_TRANSCRIPT_LINE_BYTES = MAX_TRANSCRIPT_TAIL_BYTES * MAX_INCREMENTAL_PAGES;

/** 已结束的损坏行或超长行可能恰好是一条回执。保留断点，让采集与回放放弃该批的无编号匹配。 */
export function parseTranscriptLine(line, complete = true) {
  if (Buffer.byteLength(line) >= MAX_TRANSCRIPT_LINE_BYTES) return { type: 'TRANSCRIPT_GAP' };
  const text = line.toString('utf8').trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // 尚未写完的文件尾半行留待下轮。
    if (!complete) return undefined;
  }
  return { type: 'TRANSCRIPT_GAP' };
}

/**
 * 首次读取只扫文件尾。增量从上次游标逐页读，跨页原始字节拼好再解码。
 * 仅单行本身超过上限时才跨轮丢弃至其换行符，既不把半行当成记录，也不阻塞其后的明确回执。
 */
export function readTranscriptIncrementalChunk(filePath, prevOffset = 0, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES, discardLine = false) {
  const empty = { entries: [], nextOffset: prevOffset, fileSize: 0, discardLine, catchingUp: true };
  if (!filePath || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return empty;
  let fd;
  try {
    const fileSize = statSync(filePath).size;
    const resume = Number.isSafeInteger(prevOffset) && prevOffset > 0 && prevOffset <= fileSize;
    const start = resume ? prevOffset : Math.max(0, fileSize - maxBytes);
    let skipping = resume ? discardLine : start > 0;
    const limit = Math.min(fileSize, start + (resume ? MAX_INCREMENTAL_PAGES : 1) * maxBytes);
    let cursor = start;
    let nextOffset = start;
    const entries = [];
    const fragments = [];
    const parse = (complete) => {
      const record = parseTranscriptLine(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments), complete);
      if (record) entries.push(record);
      fragments.length = 0;
      return record !== undefined;
    };
    fd = openSync(filePath, 'r');
    while (cursor < limit) {
      const page = Buffer.allocUnsafe(Math.min(maxBytes, limit - cursor));
      const bytes = readSync(fd, page, 0, page.length, cursor);
      if (!bytes) return empty;
      const buf = page.subarray(0, bytes);
      let pos = 0;
      while (pos < bytes) {
        const nl = buf.indexOf(0x0a, pos);
        if (!skipping) fragments.push(buf.subarray(pos, nl < 0 ? bytes : nl));
        if (nl < 0) break;
        if (!skipping) parse(true);
        skipping = false;
        pos = nl + 1;
        nextOffset = cursor + pos;
      }
      cursor += bytes;
    }
    if (skipping || (cursor === fileSize && fragments.length && parse(false))) {
      nextOffset = cursor;
    } else if (cursor > nextOffset && nextOffset === start && cursor < fileSize) {
      // 整个读取预算都未见换行。清空顺序槽位，下次从断点开始找行尾。
      entries.push({ type: 'TRANSCRIPT_GAP' });
      skipping = true;
      nextOffset = cursor;
    }
    // 文件尾半行不推进水位，但已读至文件末尾，空闲收口不必永久等待。
    return { entries, nextOffset, fileSize, discardLine: skipping, catchingUp: cursor < fileSize };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}
