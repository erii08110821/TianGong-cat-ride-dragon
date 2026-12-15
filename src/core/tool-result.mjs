import { createHash } from 'node:crypto';

const STARTED = /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task|(?:Command|Task) (?:has been )?started (?:in (?:the )?background|with (?:task )?id))\b/i;
const DENIED = /^(?:Encountered error in step execution:|tool call denied\b|permission denied\b|access denied\b|not authorized\b|error(?:\b|:)|failed\b|拒绝访问|权限不足|无权访问|工具调用失败|记忆读取失败)/i;
const CANCELLED = /^(?:(?:tool (?:call|execution)|operation|command|task|request) (?:was )?cancel(?:l)?ed\b|cancel(?:l)?ed\b|已取消|用户取消)/i;

// 只读宿主前缀。正文中引用别的命令、完成时间或退出码不构成回执。
export function resultHeader(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  const match = /^(?:Created At:([^\r\n]*)\r?\n)?(?:Completed At:([^\r\n]*)\r?\n)?/i.exec(text);
  // AG 对长输出另包一层文件提示。只跳过完整固定头，不读提示中的路径，也不查找正文里的退出码。
  const body = text.slice(match[0].length).trimStart().replace(
    /^The tool's output was truncated due to being too long\. You can find the full output in a file at [^\r\n]+\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n(?:\r?\n)?/, '');
  return { created: match[1]?.trim(), completed: match[2]?.trim(), body };
}

export function commandExitCode(body) {
  const match = /^Command exited with code (-?\d+)(?:\.(?=\s|$)|\s|$)/i.exec(body);
  return match ? Number(match[1]) : null;
}

// 工具完成不等于业务验证通过；读取还需核验实返编号，命令还需明确退出码。
export function classifyToolResult(entry, { command = false } = {}) {
  if (!entry || entry.type === 'PLANNER_RESPONSE') return 'request';
  const status = String(entry.status || '').trim().toUpperCase();
  const { body } = resultHeader(entry.content);
  const data = entry.structuredContent ?? entry.structured_content;
  if (/^(?:CANCELED|CANCELLED|ABORTED)$/.test(status) || entry.cancelled || entry.canceled || CANCELLED.test(body)) return 'cancelled';
  if (entry.is_error || entry.isError || entry.error || entry.ok === false || data?.ok === false || data?.isError ||
      /^(?:ERROR|FAILED|FAILURE|DENIED|REJECTED|TIMEOUT|TIMED_OUT)$/.test(status) || DENIED.test(body)) return 'failed';
  if (/^(?:PENDING|REQUESTED|QUEUED)$/.test(status)) return 'request';
  if (/^(?:RUNNING|STARTED|IN_PROGRESS|EXECUTING)$/.test(status) || STARTED.test(body)) return 'started';
  if (status && !/^(?:DONE|COMPLETED|SUCCESS|SUCCEEDED)$/.test(status)) return 'unknown';
  const code = commandExitCode(body);
  if (code !== null) return code === 0 ? 'completed' : 'failed';
  if (command || entry.truncated_fields?.includes?.('content')) return 'unknown';
  return body || data?.ok === true ? 'completed' : 'unknown';
}

export function toolCallKey(id) {
  return id == null || id === '' ? '' : createHash('sha256').update(String(id)).digest('hex');
}

/** 有编号和无编号调用分别配对。无编号回执只消费无编号槽位，不能抢占后到的明确编号。 */
export function pendingToolBatch(calls) {
  const remaining = new Set(calls);
  const ordered = new Set();
  const keyed = new Map();
  let rawReads = 0;
  for (const call of remaining) {
    if (call.raw && call.kind === 'memory_get') rawReads++;
    if (call.callKey) keyed.set(call.callKey, keyed.has(call.callKey) ? null : call);
    else ordered.add(call);
  }
  const sequence = ordered.values();
  return {
    get hasRawRead() { return rawReads > 0; },
    discardUnnumbered() {
      for (const call of ordered) remaining.delete(call);
      ordered.clear();
    },
    take(entry, key = toolCallKey(entry.tool_call_id ?? entry.toolCallId)) {
      const call = key ? keyed.get(key) : sequence.next().value;
      if (!call || !remaining.has(call)) return null;
      // 同一调用可先报启动再报终态。没有编号时不能让启动占住下一个工具的槽位。
      if (key && ['started', 'request'].includes(classifyToolResult(entry))) return call;
      remaining.delete(call);
      if (call.raw && call.kind === 'memory_get') rawReads--;
      return call;
    },
    remaining
  };
}
