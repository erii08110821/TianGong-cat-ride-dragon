import { createHash } from 'node:crypto';
import { unwrapJsonString } from './insights-contract.mjs';

const STARTED = /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task|(?:Command|Task) (?:has been )?started (?:in (?:the )?background|with (?:task )?id))\b/i;
const DENIED = /^(?:Encountered error in step execution:|tool call denied\b|permission denied\b|access denied\b|not authorized\b|error(?:\b|:)|failed\b|拒绝访问|权限不足|无权访问|工具调用失败|记忆读取失败)/i;
const CANCELLED = /^(?:(?:tool (?:call|execution)|operation|command|task|request) (?:was )?cancel(?:l)?ed\b|cancel(?:l)?ed\b|已取消|用户取消)/i;
const BG_TASK_ID_RE = /(?:Background command ID|Task\s+id|taskId)\s*(?:[:=#]\s*|\s+)"?([A-Za-z0-9._/-]{4,120})"?/i;
const TASK_COMPLETION_HEADER_RE = /^Task id "[^"\r\n]+" finished with result:\r?\n(?:Duration:[^\r\n]*\r?\n)?/i;
const TIMER_WAKEUP_RE = /^(?:\[(?:monitor|timer|schedule|cron)\]|Timer\s+(?:fired|wakeup)\b)/i;

export function extractBackgroundTaskId(body) {
  if (typeof body !== 'string' || !body) return '';
  const match = BG_TASK_ID_RE.exec(body);
  return match ? match[1].trim() : '';
}

export function isTimerNotificationBody(body) {
  return typeof body === 'string' && TIMER_WAKEUP_RE.test(body.trim());
}

// 只读宿主前缀。正文中引用别的命令、完成时间或退出码不构成回执。
export function resultHeader(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  const match = /^(?:Created At:([^\r\n]*)\r?\n)?(?:Completed At:([^\r\n]*)\r?\n)?/i.exec(text);
  // AG 对长输出另包一层文件提示，并对后台任务终态包一层固定 Task id 头。只跳过完整固定头，不查找正文里的退出码。
  const body = text.slice(match[0].length).trimStart()
    .replace(TASK_COMPLETION_HEADER_RE, '')
    .replace(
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

// 工程交付和日常实测共用一份逐项回执。整批 DONE 或正文里孤立的一行 PASS 不能代替子项。
export function parseBatchCheckReceipts({ args, header, entry, model, at, completedAt }) {
  const commands = unwrapJsonString(args?.commands);
  if (!Array.isArray(commands) || !commands.length) return [];
  const body = header.body;
  const structured = (entry.structuredContent ?? entry.structured_content)?.results;
  const summary = /^Checks: (\d+)\/(\d+) passed\b/i.exec(body);
  const sections = [...body.matchAll(/^(?:##\s*)?\[(PASS|FAIL|SKIP|TIMEOUT)\][ \t]+([^\r\n]+)(?:\r?\n\$ ([^\r\n]+))?/gm)];
  const size = commands.length;
  const outerOk = entry.status === 'DONE' && classifyToolResult(entry) === 'completed' &&
    !entry.truncated_fields?.includes('content') && !/The tool's output was truncated/.test(body) &&
    (!summary || (+summary[1] === size && +summary[2] === size)) &&
    !/^(?:##\s*)?(?:\[(?:FAIL|SKIP|TIMEOUT)\]|FAIL\b|NOT RUN\b|TIMED OUT\b|TIMEOUT\b|ERROR\b|✗|✘|exit(?: code)?\s*[:=]\s*[1-9])/im.test(body);
  const skipped = /(?:\b[1-9]\d*\s+(?:skipped|pending)\b|\bskipped\s*[:=]?\s*[1-9]|跳过\s*[1-9])/i.test(body);
  const specs = commands.map(raw => {
    const item = typeof raw === 'string' ? { command: raw } : raw;
    return { command: String(unwrapJsonString(item?.command ?? item?.CommandLine ?? item?.cmd ?? '')).trim(),
      label: String(unwrapJsonString(item?.name ?? '')).trim(), cwd: String(unwrapJsonString(item?.cwd ?? args.cwd ?? '')).trim() };
  });
  const unique = new Set(specs.map(s => s.label || s.command)).size === size;
  return specs.map(({ command, label, cwd }) => {
    const result = { name: 'run_command', fromBatchTool: true, model, at, completedAt, passed: false,
      skipped, patches: [], path: '', command, cwd, report: '' };
    if (!outerOk || !unique || !command) return result;
    if (Array.isArray(structured)) {
      const matches = structured.filter(r => r && ((label && r.name === label) || r.command === command));
      if (structured.length !== size || matches.length !== 1) return result;
      const row = matches[0];
      result.skipped ||= Boolean(row.skipped);
      result.passed = (!row.command || row.command === command) && (!label || !row.name || row.name === label) &&
        row.ok === true && [0, '0'].includes(row.exitCode ?? row.exit_code) && !row.timedOut && !result.skipped;
    } else if (sections.length === size) {
      const matches = sections.filter(([, status, title, cmd]) => {
        const name = title.replace(/\s+\((?:\d+ms|(?:exit(?: code)?[:= ]+)?0)\)\s*$/i, '');
        return status === 'PASS' && name === (label || command) && (name !== title || !label) &&
          (cmd ? cmd.trim() === command : !summary);
      });
      result.passed = matches.length === 1 && !skipped;
    }
    return result;
  });
}
