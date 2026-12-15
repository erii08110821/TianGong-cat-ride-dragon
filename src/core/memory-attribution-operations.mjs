/**
 * 送达后的操作证据。只对有送达、且会话库确认仍属于本项目的会话读取转录。
 * 不持久化成功命令、模型正文或工具输出，保留时间和可核对的条目摘要。
 */
import { classifyToolResult, pendingToolBatch, resultHeader, toolCallKey } from './tool-result.mjs';
import { decodeFields, nestedFields, stringField } from './protobuf.mjs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assertManagedFile } from './tiangong-home.mjs';
import {
  extractToolCallsFromEntry, readEvidenceFor, sameClock, transcriptEntryHash
} from './friction-collector.mjs';
import { displayPathForWorkspace, entryTsMs, readTranscriptEntries } from './evolution-scan.mjs';
import { cleanUserInputText } from './memory-intent.mjs';
import { isQuestionMessage, isLikelyMutatingCommand, matchCommandPattern } from './memory-delivery-format.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { scoreKeywordHit } from '../modules/quota-guard/memory-delivery.mjs';
import { revisionAt, triggersAt } from './evolution-attribution.mjs';
import { commandOutcome, matchesOperation } from './memory-outcome.mjs';

const IDLE_MS = 10 * 60_000;
const cache = new Map();

function relevantAction(call, memory, root, behavior) {
  if (matchesOperation(call, memory, root)) return 'command';
  if (behavior && memory.behaviors.has('answer_before_act')) return 'behavior';
  for (const file of call.editPaths) {
    const path = displayPathForWorkspace(file, root);
    if (memory.paths.some(p => matchGlob(p, path))) return 'path';
  }
  return '';
}

function successful(call, entry) {
  const command = call.kind === 'command';
  if (classifyToolResult(entry, { command }) !== 'completed') return false;
  if (command) return true;
  const text = resultHeader(entry.content).body;
  if (call.kind === 'read') return Boolean(text) && !/^(?:error|failed|tool call denied|no such file)/i.test(text);
  return /^(?:applied edits to |success(?:fully)?\b|file (?:written|edited|updated|created)\b|已(?:成功|应用|写入|编辑))/i.test(text);
}

// AG 转录常省略调用号。沿用采集器的工具参数解析和路径归一化，原始参数只在本轮核对。
function rawCalls(messages) {
  const tool_calls = messages.map(bytes => {
    const fields = decodeFields(bytes);
    if (![1, 2, 3].every(k => fields.get(k)?.length === 1)) return null;
    return { id: stringField(fields, 1), name: stringField(fields, 2), args: stringField(fields, 3) };
  });
  return extractToolCallsFromEntry({ type: 'PLANNER_RESPONSE', tool_calls }, { traceReads: true });
}

function sameSecondDispatch(first, ts) {
  return first.channel === 'dispatch_brief' && first.ts >= ts && first.ts < ts + 1000;
}

// 只补派工同秒、整秒展示的请求。请求先后不能用工具启动时间或完成时间替代。
function dispatchReads(entry, ts, calls, participants, evidence, proof) {
  if (Number.isFinite(entry.ts) || !/T\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(entry.created_at) ||
      !calls.some(c => c.readPath) || !participants.some(p => sameSecondDispatch(p.first, ts)) ||
      entry.status !== 'DONE' || entry.cancelled || entry.canceled || entry.error || entry.is_error || entry.isError || entry.ok === false) return [];
  // 库可晚于转录落盘，也可能仅 WAL 发生变化；此类会话不能单凭转录缓存结论。
  proof.stepClock = true;
  try {
    const step = evidence.step(entry.step_index);
    if (step?.stepType !== '15' || step.status !== '3' || step.hasError || !step.timings.createdMs ||
        !sameClock(entry.created_at, step.timings.createdMs)) return [];
    const payload = decodeFields(step.stepPayload);
    if (payload.get(20)?.length !== 1) return [];
    const messages = nestedFields(payload, 20).get(7);
    if (messages?.length !== calls.length) return [];
    const raw = rawCalls(messages);
    const keys = new Set(raw.map(c => c.callKey));
    if (keys.size !== raw.length || keys.has(undefined) || calls.some((c, i) => c.callKey && c.callKey !== raw[i].callKey)) return [];
    return raw.map((call, i) => {
      if (!call.readPath || call.readPath !== calls[i].readPath) return null;
      return { ...call, ts: Math.floor(step.timings.createdMs), requestStep: step.idx, actions: [] };
    });
  } catch { return []; }
}

function dispatchReceipt(entry, evidence, reads, nowMs) {
  try {
    const step = evidence.step(entry.step_index);
    const messages = decodeFields(step?.metadata).get(4);
    if (messages?.length !== 1) return null;
    const [raw] = rawCalls(messages);
    const explicit = toolCallKey(entry.tool_call_id ?? entry.toolCallId);
    const call = reads.take(entry, explicit || raw.callKey);
    if (!call || reads.remaining.has(call)) return null;
    const { createdMs, completedMs } = step.timings;
    const { created, completed } = resultHeader(entry.content);
    const ok = step.idx > call.requestStep && step.stepType === '132' && step.status === '3' && !step.hasError &&
      call.callKey === raw.callKey && call.readPath === raw.readPath && createdMs >= call.ts &&
      completedMs >= createdMs && completedMs <= nowMs && sameClock(entry.created_at || entry.timestamp, createdMs) &&
      (!Number.isFinite(entry.ts) || entry.ts === Math.floor(createdMs)) &&
      sameClock(created, createdMs) && sameClock(completed, completedMs) && entry.status === 'DONE' && successful(call, entry);
    return { call, ts: ok ? Math.floor(completedMs) : 0 };
  } catch { return null; }
}

// 只有命令、工作目录、调用号和两个步骤的终态都核实，才用执行区间核对提醒。
// AG 若在命令开始和 Hook 结束之间跨秒，不能用展示的开始秒代替整个区间。
export function commandClock(call, entry, evidence, proof, nowMs, denied) {
  if (Number.isFinite(entry.ts) && call.numericClock) {
    return { requested: call.ts, start: entry.ts, end: entry.ts };
  }
  proof.stepClock = true;
  try {
    const request = evidence.step(call.requestStep);
    const result = evidence.step(entry.step_index);
    if (!call.requestDone || request?.stepType !== '15' || request.status !== '3' || request.hasError ||
        result?.stepType !== '132' || result.idx <= request.idx ||
        (denied ? result.status !== '7' : result.status !== '3' || result.hasError)) return null;
    const messages = nestedFields(decodeFields(request.stepPayload), 20).get(7);
    const receipt = decodeFields(result.metadata).get(4);
    if (messages?.length !== call.count || receipt?.length !== 1) return null;
    const requests = rawCalls(messages), source = requests[call.slot], [actual] = rawCalls(receipt);
    const key = toolCallKey(entry.tool_call_id ?? entry.toolCallId);
    if (!source?.callKey || requests.filter(c => c.callKey === source.callKey).length !== 1 ||
        source.callKey !== actual?.callKey || (call.callKey && call.callKey !== source.callKey) ||
        (key && key !== source.callKey) || [source, actual].some(c => c.toolName !== call.toolName ||
          c.command !== call.command || c.cwd !== call.cwd)) return null;
    const requested = request.timings.createdMs;
    const { createdMs: start, completedMs: end } = result.timings;
    const { created, completed } = resultHeader(entry.content);
    const label = entry.created_at || entry.timestamp;
    if (!(requested > 0 && requested <= start && start <= end && end <= nowMs) ||
        !call.requestLabel || !sameClock(call.requestLabel, requested) || !label || !sameClock(label, start) ||
        !sameClock(created, start) || !sameClock(completed, end)) return null;
    return { requested, start, end, key: source.callKey };
  } catch { return null; }
}

function commandReminder(call, entry, item, ts, evidence, proof, nowMs) {
  if (call.kind !== 'command' || item.relation !== 'command' || entry.status !== 'ERROR' ||
      entry.cancelled || entry.canceled || ts < call.ts || !item.reminders?.length) return null;
  const { body } = resultHeader(entry.content);
  if (!body.startsWith('Encountered error in step execution: tool call denied by pre-tool hook: 【天工记忆提醒·执行前】') ||
      !body.split(/\r?\n/).some(line => line.startsWith(`#${item.id} [`))) return null;
  const clock = commandClock(call, entry, evidence, proof, nowMs, true);
  if (!clock) return null;
  const hits = item.reminders.filter(r => r.blocked && r.trigger?.kind === 'command' &&
    matchCommandPattern(r.trigger.value, call.command) && r.ts >= Math.floor(clock.start) && r.ts <= clock.end);
  return hits.length === 1 ? clock : null;
}

function inspect(entries, participants, scope, nowMs, proof, evidence) {
  let batch = pendingToolBatch([]);
  // 仅为待补时钟的读取按原始调用号配对，不改变其它无编号工具的转录槽位。
  let reads = null;
  let answered = false;
  let question = false;
  let last = 0;
  let closing = false;
  let future = false;
  const uses = new Map();
  // 误送看整场是否相关。只有送达之后的操作才参与成功、存疑和守住判定。
  const related = new Set();
  const uncertain = new Set();
  const reminders = new Map();
  function endTurn() {
    for (const id of reminders.keys()) uncertain.add(id);
    reminders.clear();
  }
  const incomplete = (pending) => {
    for (const call of pending.remaining) {
      for (const item of call.actions) uncertain.add(item.id);
    }
  };
  function remember(id, ts, relation, entry) {
    if (!uses.has(id)) uses.set(id, []);
    uses.get(id).push({ ts, relation, entryHash: transcriptEntryHash(entry) });
  }
  for (const entry of entries) {
    const ts = entryTsMs(entry);
    const type = String(entry.type || '').toUpperCase();
    if (reads && (type !== 'GENERIC' || !(ts > 0))) {
      incomplete(reads);
      reads = null;
    }
    if (!(ts > 0) || entry.type === 'TRANSCRIPT_GAP') {
      proof.complete = false;
      batch.discardUnnumbered();
      continue;
    }
    if (ts > nowMs) { future = true; continue; }
    last = Math.max(last, ts);
    if (type === 'GENERIC') {
      if (reads?.remaining.size) {
        const receipt = dispatchReceipt(entry, evidence, reads, nowMs);
        if (receipt) {
          last = Math.max(last, receipt.ts);
          for (const item of receipt.call.actions) {
            if (receipt.ts) remember(item.id, receipt.ts, item.relation, entry);
            else uncertain.add(item.id);
          }
        }
      }
      const call = batch.take(entry);
      if (!call?.actions.length || batch.remaining.has(call)) continue;
      const ok = ts >= call.ts && successful(call, entry);
      for (const item of call.actions) {
        if (ok && item.relation !== 'unanswered') {
          const pending = reminders.get(item.id);
          if (pending && pending.command === call.command && pending.cwd === call.cwd &&
              pending.toolName === call.toolName && item.relation === 'command') {
            const clock = commandClock(call, entry, evidence, proof, nowMs, false);
            if (clock && pending.end < clock.requested && (!pending.key || clock.key && pending.key !== clock.key)) {
              reminders.delete(item.id);
            }
          }
          // 成功执行仍记为操作；不满足当时的输出约定不能计守住，也不推断为模型失守。
          if (item.output && commandOutcome(entry, item.output) !== 'verified') uncertain.add(item.id);
          remember(item.id, ts, item.relation, entry);
        } else {
          const reminder = commandReminder(call, entry, item, ts, evidence, proof, nowMs);
          if (!reminder || reminders.has(item.id)) uncertain.add(item.id);
          else reminders.set(item.id, { end: reminder.end, key: reminder.key, command: call.command, cwd: call.cwd, toolName: call.toolName });
        }
      }
      continue;
    }
    if (type === 'USER_INPUT') {
      endTurn();
      incomplete(batch);
      batch = pendingToolBatch([]);
      closing = answered = question = false;
      if (entry.source && entry.source !== 'USER_EXPLICIT') continue;
      const text = cleanUserInputText(entry.content);
      question = isQuestionMessage(text);
      for (const { id, first, memory } of participants) {
        if (memory.adoptedMs >= ts || !scoreKeywordHit(triggersAt(memory, ts), text)) continue;
        related.add(id);
        if (first.ts < ts) remember(id, ts, 'keyword', entry);
      }
      continue;
    }
    if (type !== 'PLANNER_RESPONSE') continue;
    const text = typeof entry.content === 'string' ? redactCredentialText(entry.content).trim() : '';
    const calls = extractToolCallsFromEntry(entry, { traceReads: true });
    closing = Boolean(text) && !calls.length;
    if (text.length >= 30) answered = true;
    const refs = new Set([...text.matchAll(/(?:天工)?记忆\s*[#＃]\s*(\d+)\b/gu)].map(x => Number(x[1])));
    for (const { id, first, memory } of participants) {
      if (memory.adoptedMs >= ts || !refs.has(id)) continue;
      related.add(id);
      if (first.ts < ts) remember(id, ts, 'citation', entry);
    }
    if (!calls.length) continue;
    incomplete(batch);
    const refined = dispatchReads(entry, ts, calls, participants, evidence, proof);
    for (const [i, call] of calls.entries()) {
      call.actions = [];
      call.ts = ts;
      if (call.kind === 'command') {
        call.numericClock = Number.isFinite(entry.ts);
        call.requestDone = entry.status === 'DONE' && !entry.error && !entry.cancelled && !entry.canceled;
        call.requestStep = entry.step_index;
        call.requestLabel = entry.created_at || entry.timestamp;
        call.slot = i;
        call.count = calls.length;
      }
      if (call.kind !== 'command' && call.kind !== 'edit' && !call.readPath) continue;
      const behavior = question && (call.editPaths.length || (call.command && isLikelyMutatingCommand(call.command)));
      for (const { id, first, memory, reminders } of participants) {
        const request = refined[i] && sameSecondDispatch(first, ts) ? refined[i] : call;
        if (memory.adoptedMs >= request.ts) continue;
        const at = triggersAt(memory, request.ts);
        if (at.unavailable) continue;
        let relation = call.readPath
          ? (at.filePath && call.readPath === at.filePath.replace(/\\/g, '/') ? 'memory_file' : '')
          : relevantAction(call, at, scope.workspaceRoot, behavior);
        if (!relation) continue;
        related.add(id);
        if (first.ts >= request.ts) continue;
        if (relation === 'behavior' && !answered) relation = 'unanswered';
        const version = revisionAt(memory, request.ts);
        if (version && (version.id !== revisionAt(memory, first.ts)?.id || !version.valid)) {
          uncertain.add(id);
          continue;
        }
        request.actions.push({ id, relation, reminders, output: relation === 'command' && version?.output });
      }
    }
    if (refined.length) reads = pendingToolBatch(refined.filter(c => c?.actions.length));
    batch = pendingToolBatch(calls);
  }
  endTurn();
  incomplete(batch);
  if (reads) incomplete(reads);
  return { uses, related, uncertain, last, closing, complete: proof.complete && !future, future };
}

export function inspectDeliveredConversation({ root, cid, scope, summary, participants, nowMs }) {
  if (!summary || !scope || scope.pending || !participants.length) return null;
  try {
    const file = join(root, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const st = assertManagedFile(root, file, { bigint: true });
    if (!st || !st.size) return null;
    // 缓存仅存匹配结果，无命令或对话。会话续写、替换、跨项目、触发器变化、补送都需重算。
    const stamp = createHash('sha256').update(JSON.stringify([file, String(st.ino), String(st.mtimeNs),
      String(st.ctimeNs), String(st.size), scope.workspaceHash,
      participants.map(p => [p.id, p.first.ts, p.first.channel, p.memory.adoptedMs, p.memory.legacyAt, p.memory.triggers, p.memory.filePath, p.memory.versions?.map(v => v.id),
        p.reminders?.filter(r => r.blocked).map(r => [r.ts, r.trigger])])])).digest('hex');
    let facts = cache.get(stamp);
    if (!facts || facts.last > nowMs) {
      const proof = {};
      const entries = readTranscriptEntries(root, file, proof);
      if (!entries.length) return null;
      facts = inspect(entries, participants, scope, nowMs, proof, readEvidenceFor(root, cid, file));
      if (!proof.stepClock && !facts.future && facts.complete) {
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(stamp, facts);
      }
    }
    const last = Math.max(facts.last, Number(summary.lastModifiedMs) || 0);
    // IDLE 也可能只是用户回合的边界。要求有真实收尾且等待补记窗口关闭，恢复活动后撤销结论。
    const ended = facts.complete && facts.closing && !summary.isRunning && !summary.killed &&
      summary.status === 'CASCADE_RUN_STATUS_IDLE' && last > 0 && last + IDLE_MS <= nowMs;
    return { ...facts, ended, last };
  } catch { return null; }
}
