/** 工程效率只观察已存在的事实。统计文件不持有任务、派工权或验收权。 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeGenerationMetadata, getAntigravityRoot } from './antigravity-db.mjs';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { collectBlueprintReceipts } from './blueprint-evidence.mjs';
import { hasAcceptedSlice } from './blueprint-graph.mjs';
import { readTranscriptIncrementalChunk } from './transcript-chunk.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { cleanUserInputText, detectCorrections } from './memory-intent.mjs';
import { getWorkspaceRelayStatePath, readRelayState } from './relay.mjs';
import { getPluginDataDir } from './settings.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import { classifyToolResult, pendingToolBatch, toolCallKey, resultHeader } from './tool-result.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const MAX_BYTES = 64 * 1024;
const MAX_INTERVAL = 60_000;
const PAGE = 24 * 1024; // 首次只取尾页，已有游标每轮最多四页。

function fileFor(bp, dataDir) {
  if (bp?.kind !== 'engineering' || !bp.id || !count(bp.createdAt) || !bp.runtime ||
      !isSafeConversationId(bp.activeConversationId) || !isAbsolute(bp.workspaceRoot) || !isAbsolute(dataDir)) return null;
  const id = hash([resolve(bp.workspaceRoot), bp.id, bp.createdAt]);
  return join(dataDir, 'engineering-metrics', id + '.json');
}

function load(file, dataDir) {
  const stat = assertManagedFile(dataDir, file);
  if (!stat) return { version: 1, reviews: {}, repeated: null, waitMs: null };
  if (stat.size > MAX_BYTES) return null;
  const state = JSON.parse(readFileSync(file, 'utf8'));
  return state?.version === 1 && state.reviews && typeof state.reviews === 'object' ? state : null;
}

// 只比较已交权的相邻成果包。新建会话、代际数字和当前尚未交棒的半棒都不是交接结果。
function stalledLegs(bp) {
  const previous = bp.runtime.previousRoots;
  if (!previous?.length || !bp.relay?.linked) return null;
  const relay = readRelayState(getWorkspaceRelayStatePath(bp.workspaceRoot));
  if (!relay || relative(bp.workspaceRoot, relay.workspaceRoot) || relay.activeConversationId !== bp.activeConversationId) return null;
  const hops = relay.hops.filter(h => h.blueprintId === bp.id && h.createdAt === bp.createdAt && h.handoffAt);
  if (hops.length !== previous.length) return null;
  let stalled = 0;
  for (const [i, h] of hops.entries()) {
    if (h.fromConversationId !== previous[i] || h.toConversationId !== (previous[i + 1] ?? bp.activeConversationId) ||
        !digest(h.workset) || h.sourceGeneration !== bp.runtime.generation - hops.length + i ||
        h.handoffAt < bp.createdAt || (i && h.handoffAt < hops[i - 1].handoffAt)) return null;
    // 首棒从空成果包起步，已交接的非空包即有成果。
    if (h.workset === hops[i - 1]?.workset) stalled++;
  }
  return stalled;
}

// 同一候选的一组审查人视为一轮；双审、终审、复用原凭据做 verify/land 不按人数或调用次数累加。
function observeReviews(bp, state) {
  if (state.reviewGap) return;
  // 同候选重新读取凭据不累计；只记录审查人集合摘要，超过预算单独放弃此项，不挤掉其它指标。
  let visited = 0;
  function record(scope, id, candidate, ev) {
    if (!digest(candidate) || !digest(ev?.receiptRef) || ev.invalidated || !ev.reviewers?.length || !ev.reviewers.every(digest)) return;
    const key = hash([scope, id, candidate]);
    const team = hash([...new Set(ev.reviewers)].sort());
    const seen = state.reviews[key] ??= [];
    if (seen.includes(team)) return;
    state.repeated = (state.repeated ?? 0) + (seen.length ? 1 : 0);
    seen.push(team);
  }
  for (const phase of bp.phases || []) {
    for (const wave of phase.stages?.build?.waves || []) {
      for (const slice of wave.slices || []) {
        if (++visited > 1024) { state.reviewGap = true; return; }
        if (!hasAcceptedSlice(bp, slice)) continue;
        const ev = bp.runtime.sliceEvidence[slice.id];
        record('slice', slice.id, ev.outputDigest, ev);
      }
    }
    const ev = bp.runtime.phaseEvidence?.[phase.id];
    if (phase.stages?.review?.status === 'completed' && phase.checkpoint?.digest === ev?.digest) {
      record('phase', phase.id, ev?.digest, ev);
    }
  }
  if (JSON.stringify(state.reviews).length > MAX_BYTES - 8192) state.reviewGap = true;
}

// 按墙钟计一次，不乘并行宽度。用调度器筛过冲突的 batch，不把 ready 数当作可并派数。
function waitingGroup(bp, schedule) {
  if (bp.paused || !['ready', 'executing'].includes(bp.status) || !Array.isArray(schedule?.batch)) return null;
  const blocked = new Set(schedule.blocked.map(s => s.id));
  const ready = new Set(schedule.ready.map(s => s.id));
  const ids = [...new Set(schedule.batch.map(s => s.id).filter(id => id && ready.has(id) && !blocked.has(id)))];
  const running = schedule.inProgress.some(s => s.id && !blocked.has(s.id) && !ready.has(s.id));
  if (!ids.length && !running) return null;
  return ids.length >= 2 || (ids.length && running) ? hash(ids.sort()) : '';
}

function dispatchAttempts(bp) {
  return (bp.runtime.attempts || []).filter(a => a.rootConversationId === bp.activeConversationId &&
    a.generation === bp.runtime.generation && ['freeze', 'implement', 'repair'].includes(a.mode) &&
    a.sliceId && a.requestId && a.requestId !== a.attemptId && a.requestedAt >= bp.createdAt);
}

// 通用 readLatestGeneration 遇锁可等待 500ms，且最新轮可能已不是派工轮。这里限 4 行、零等待，复用宿主解码。
function recentContexts(root, id) {
  const byStep = new Map();
  let db;
  try {
    db = new DatabaseSync(join(root, 'conversations', id + '.db'), { readOnly: true });
    db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON;');
    const rows = db.prepare('SELECT CASE WHEN length(data) <= 65536 THEN data END AS data FROM gen_metadata ORDER BY idx DESC LIMIT 4').all();
    for (const { data } of rows) {
      if (!data) continue;
      const gen = decodeGenerationMetadata(data);
      for (const step of new Set(gen.stepIndices)) byStep.set(step, byStep.has(step) ? null : count(gen.ctxTokens) || null);
    }
  } catch { /* 不能从其它步补值。 */ } finally { db?.close(); }
  return byStep;
}

// 只认宿主完整响应；AG 会在替换 brief 后附一行固定说明，不能在自由文本里搜索成功片段。
export function addedMemberReceipt(entry, name, expectedId = '') {
  if (entry?.type !== 'GENERIC' || entry.status !== 'DONE' || classifyToolResult(entry) !== 'completed') return false;
  const data = entry.structuredContent ?? entry.structured_content;
  if (expectedId && (!name || !isSafeConversationId(expectedId))) return false;
  if (data?.ok === true) return expectedId ? data.name === name && data.conversation_id === expectedId : !data.name || data.name === name;
  if (!name) return false;
  try {
    const body = resultHeader(entry.content).body.replace(/^A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [\w, ]+\.\r?\n\r?\n/, '');
    const parsed = JSON.parse(body);
    return parsed?.status === 'added' && parsed.name === name && isSafeConversationId(parsed.conversation_id) &&
      (!expectedId || parsed.conversation_id === expectedId);
  } catch { return false; }
}

// 只在宿主实际派工的那一步核上下文。不能用后来某轮的当前水位、调用次数或字符数代替。
function captureDispatch(bp, entries, leg, root, file, now) {
  if (leg.dispatched || bp.runtime.attempts?.length > 1024) return;
  const attempts = dispatchAttempts(bp).filter(a => a.requestedAt <= now);
  if (!attempts.length) return;
  // 请求和回执若跨采样，仅在收到新回执时重读一页，保留真实的编号和批次顺序，不持久化参数。
  if (leg.pending && entries.some(e => e.type === 'GENERIC') && !leg.catchingUp) {
    const tail = readTranscriptIncrementalChunk(file, 0, PAGE);
    if (tail.fileSize === leg.offset && tail.entries.length > entries.length) entries = tail.entries;
  }
  const pending = leg.pending ??= {};
  let contexts, checked = 0;
  const byRequest = new Map();
  for (const a of attempts) {
    const key = toolCallKey(a.requestId);
    if (!byRequest.has(key)) byRequest.set(key, []);
    byRequest.get(key).push(a);
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type !== 'PLANNER_RESPONSE' || count(entry.step_index) === null || !Array.isArray(entry.tool_calls)) continue;
    if (entry.tool_calls.length > 64) return;
    const calls = entry.tool_calls.map(c => ({ ...c, callKey: toolCallKey(c.id ?? c.tool_call_id) }));
    const relevant = new Map();
    for (const c of calls) {
      if (c.name !== 'invoke_subagent' && !(c.name === 'swarm' && c.args?.action === 'add')) continue;
      if (++checked > 32) return;
      const at = Date.parse(entry.created_at);
      const candidates = c.callKey ? byRequest.get(c.callKey) || [] : attempts;
      const matches = candidates.filter(a => at >= bp.createdAt && at <= a.requestedAt && (c.callKey ||
        (a.requestedAt - at <= MAX_INTERVAL && a.memberName && a.memberName === (c.args?.name || c.args?.Role))));
      if (!matches.length || (!c.callKey && matches.length !== 1)) continue;
      for (const a of matches) {
        const key = hash(a.attemptId);
        if (pending[key]?.tokens || Object.keys(pending).length >= 16) continue;
        contexts ??= recentContexts(root, bp.activeConversationId);
        pending[key] = { tokens: contexts.get(entry.step_index) ?? null };
      }
      relevant.set(c, matches);
    }
    if (!relevant.size) continue;
    const batch = pendingToolBatch(calls);
    const success = [];
    for (let j = i + 1; j < entries.length && batch.remaining.size; j++) {
      const result = entries[j];
      if (['PLANNER_RESPONSE', 'USER_INPUT', 'TRANSCRIPT_GAP'].includes(result.type)) break;
      if (result.type !== 'GENERIC') continue;
      const call = batch.take(result);
      if (!relevant.has(call) || result.status !== 'DONE' || classifyToolResult(result) !== 'completed') continue;
      // 无结构的 Swarm 文本不猜成功；可等待后续成员核实或交回快照。
      const created = call.name === 'invoke_subagent'
        ? collectBlueprintReceipts([{ ...entry, tool_calls: [call] }, result], bp.workspaceRoot)[0]?.created
        : addedMemberReceipt(result, call.args.name);
      if (created) success.push(...relevant.get(call));
    }
    if (!batch.remaining.size) for (const a of success) {
      const sample = pending[hash(a.attemptId)];
      if (sample) sample.created = true;
    }
  }
  const first = attempts.filter(a => pending[hash(a.attemptId)]?.created ||
    (a.confirmedAt >= a.requestedAt && digest(a.memberIdentity)) ||
    (a.status === 'handed_back' && digest(a.snapshotAfter) && a.endedAt >= a.requestedAt))
    .sort((a, b) => a.requestedAt - b.requestedAt)[0];
  if (first) {
    leg.dispatched = true;
    leg.tokens = pending[hash(first.attemptId)]?.tokens ?? null;
    delete leg.pending;
  }
}

function observeHost(bp, leg, appDataDir, now) {
  const root = getAntigravityRoot(appDataDir);
  const file = join(root, 'brain', bp.activeConversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const chunk = readTranscriptIncrementalChunk(file, leg.offset, PAGE, leg.discardLine);
  if (!chunk.fileSize) return;
  if (chunk.fileSize < leg.offset) { leg.gap = true; return; }
  if (!leg.offset && chunk.fileSize > PAGE && !(Date.parse(chunk.entries[0]?.created_at) <= bp.createdAt)) leg.gap = true;
  leg.offset = chunk.nextOffset;
  leg.discardLine = chunk.discardLine;
  leg.catchingUp = chunk.catchingUp;
  let probes = 0;
  for (const entry of chunk.entries) {
    if (leg.gap) break;
    if (entry.type === 'TRANSCRIPT_GAP') leg.gap = true;
    const at = Date.parse(entry.created_at);
    if (!(at >= bp.createdAt && at <= now)) continue;
    if (entry.type === 'PLANNER_RESPONSE') leg.followUp = true;
    if (entry.type !== 'USER_INPUT' || !leg.followUp || typeof entry.content !== 'string') continue;
    if (++probes > 8 || entry.truncated_fields?.includes('content')) { leg.gap = true; break; }
    const text = cleanUserInputText(entry.content.slice(0, 4096));
    if (!text) continue;
    // 一条追问可以命中多类纠偏，仍只计一次。开场、工具消息、系统通知不入账。
    leg.corrections = (leg.corrections ?? 0) + Number(detectCorrections(text).length > 0);
  }
  captureDispatch(bp, chunk.entries, leg, root, file, now);
}

/** 仅由工程当前主会话采样。锁忙不等、写入不重试、同一蓝图的密集工具循环限频。 */
export function observeEngineeringMetrics(bp, schedule, { dataDir, appDataDir, now = Date.now() } = {}) {
  try {
    const file = fileFor(bp, dataDir);
    if (!file || !count(now) || now < bp.createdAt) return;
    const root = hash([bp.activeConversationId, bp.runtime.generation]);
    const group = waitingGroup(bp, schedule);
    const skip = s => !s || s.generation > bp.runtime.generation || s.at >= now ||
      (s.root === root && s.updated === bp.updatedAt && s.group === group && now - s.at < 2_000);
    if (skip(load(file, dataDir))) return;
    withFileLockSync(file + '.lock', () => {
      const state = load(file, dataDir);
      if (skip(state)) return;
      if (state.root !== root) state.leg = {};
      const elapsed = now - state.at;
      if (state.root === root && elapsed <= MAX_INTERVAL && group !== null && state.group !== null) {
        if (group && group === state.group) state.waitMs = (state.waitMs ?? 0) + elapsed;
        else if (!group && !state.group) state.waitMs ??= 0;
      }
      if (state.updated !== bp.updatedAt || !bp.updatedAt) observeReviews(bp, state);
      if (state.reviewGap) { state.reviews = {}; state.repeated = null; }
      try { observeHost(bp, state.leg, appDataDir, now); } catch { /* 宿主缺证不影响其它采样 */ }
      Object.assign(state, { root, generation: count(bp.runtime.generation), at: now, updated: count(bp.updatedAt), group });
      const raw = JSON.stringify(state);
      if (Buffer.byteLength(raw) <= MAX_BYTES) atomicWriteFileSync(file, raw, { maxRetries: 0 });
    }, { timeoutMs: 0 });
  } catch { /* 观察失败不能影响调度。 */ }
}

/** 只读，不补采、不建目录、不以打开面板的次数或时间推进计数。 */
export function readEngineeringMetrics(bp, ctx = {}) {
  const result = { firstDispatchContextTokens: null, userCorrections: null, noProgressLegs: null,
    parallelWaitMs: null, repeatedReviews: null, lines: [] };
  if (bp?.kind !== 'engineering') return result;
  try {
    // CLI 默认不传 --data-dir；与插件使用同一个只读入口，显式隔离目录优先。
    const dataDir = ctx.dataDir ?? (ctx.appDataDir ? join(ctx.appDataDir, 'plugin_data', 'tiangong') : getPluginDataDir());
    const file = fileFor(bp, dataDir);
    if (file) {
      result.noProgressLegs = stalledLegs(bp);
      const state = load(file, dataDir);
      const leg = state?.root === hash([bp.activeConversationId, bp.runtime.generation]) ? state.leg : null;
      if (leg?.dispatched) result.firstDispatchContextTokens = count(leg.tokens);
      if (leg && !leg.gap && !leg.catchingUp) result.userCorrections = count(leg.corrections);
      result.parallelWaitMs = count(state?.waitMs);
      result.repeatedReviews = count(state?.repeated);
    }
  } catch { /* 缺证与真实的零分开显示。 */ }
  const show = (value, unit = '') => value === null ? '暂无数据' : value + unit;
  result.lines = [
    `本棒：首次有效派工前上下文 ${show(result.firstDispatchContextTokens, ' token')}，明确用户纠偏 ${show(result.userCorrections, ' 次')}`,
    `工程：无进展棒数 ${show(result.noProgressLegs)}，可并行等待（采样）${show(result.parallelWaitMs, ' ms')}，同候选重复审查 ${show(result.repeatedReviews, ' 次')}`
  ];
  return result;
}
