// 只观察本地宿主事实。恢复只补确认，绝不代发请求、转移写权、结束租约或签认交付。
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
import { getAntigravityRoot, isSwarmSystemRoleName, readConversationFamilySummaries } from './antigravity-db.mjs';
import { computeBlueprintHash, confirmBlueprintAttempt, findBlueprintSlice, getWorkspaceBlueprintPath } from './blueprint.mjs';
import { collectBlueprintReceipts } from './blueprint-evidence.mjs';
import { boundRun, checkReservation, hasBinding } from './dragon-proof.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { readRunState } from '../../packages/cat-ride-dragon/src/store.mjs';
import { collectActiveLeases, requiresMigration } from './blueprint-graph.mjs';
import { addedMemberReceipt } from './engineering-metrics.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { getWorkspaceRelayStatePath, readRelayState } from './relay.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { getStateKey, updateStateKey } from './state.mjs';
import { classifyToolResult, pendingToolBatch, resultHeader, toolCallKey } from './tool-result.mjs';
import { readTranscriptIncrementalChunk } from './transcript-chunk.mjs';

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const empty = () => ({ lines: [], items: [], deferredSliceIds: [], prioritySliceIds: [], changed: false });
const LONG_BLOCK = 15 * 60_000;
const PAGE = 32 * 1024;
const MAX_MEMBERS = 6;
const writable = a => ['implement', 'freeze', 'repair'].includes(a.mode);
const active = a => writable(a) && ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status);

function eligible(bp, ctx) {
  if (bp?.kind !== 'engineering' || !bp.runtime || requiresMigration(bp) || bp.paused || !['ready', 'executing'].includes(bp.status) ||
      !isSafeConversationId(bp.activeConversationId) || (ctx.conversationId && ctx.conversationId !== bp.activeConversationId) ||
      ctx.inQuotaWindDown || ctx.quotaBlocked || ctx.safetyBlocked || ctx.pendingHandoff || ctx.retired || ctx.dryRun ||
      ctx.parentConversationId || (ctx.rootConversationId && ctx.rootConversationId !== bp.activeConversationId) ||
      !isAbsolute(bp.workspaceRoot) || (ctx.workspaceRoot && relative(bp.workspaceRoot, ctx.workspaceRoot)) ||
      !bp.approvalHash || bp.approvalHash !== computeBlueprintHash(bp)) return false;
  if (!bp.relay?.linked) return true;
  const relay = readRelayState(getWorkspaceRelayStatePath(bp.workspaceRoot));
  return relay?.enabled && !relay.hardStopped && !relay.pendingHandoff && relay.activeConversationId === bp.activeConversationId &&
    !relative(bp.workspaceRoot, relay.workspaceRoot);
}

// 一次仅取完整尾页。半行、断点和截断均不能充当终态或将旧失败串入下一轮。
function tail(appDataDir, id) {
  if (!isSafeConversationId(id)) return [];
  const dir = join(getAntigravityRoot(appDataDir), 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = join(dir, name);
    if (!requirePlainPath(file, { optional: true })) continue;
    const page = readTranscriptIncrementalChunk(file, 0, PAGE);
    if (page.catchingUp || page.nextOffset !== page.fileSize) return [];
    return page.entries.slice(page.entries.findLastIndex(e => e.type === 'TRANSCRIPT_GAP' || e.type === 'USER_INPUT') + 1);
  }
  return [];
}

function dispatchName(call) {
  if (call.name === 'invoke_subagent') return call.args?.Role;
  if (call.name === 'swarm' && call.args?.action === 'add' && !call.args.tasks && !(call.args.n > 1)) return call.args.name;
  return '';
}

// 复用请求/回执配对；未完成批次、用户取消、不同参数或其间有其它操作，都打断连续失败。
function inspectTail(entries, since, now) {
  const dispatch = new Map(), seen = new Set();
  let failures = 0, signature = '', retryOwner = '', memberError = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], at = Date.parse(e.created_at);
    if (!(at >= since && at <= now)) { failures = 0; continue; }
    if (e.type === 'ERROR_MESSAGE') { memberError = true; failures = 0; continue; }
    if (e.type !== 'PLANNER_RESPONSE') {
      if (e.type !== 'SYSTEM_NOTIFICATION') failures = 0;
      continue;
    }
    memberError = false;
    const calls = (e.tool_calls || []).map(c => ({ ...c, callKey: toolCallKey(c.id ?? c.tool_call_id) }));
    const batch = pendingToolBatch(calls), pairs = [];
    let complete = !e.truncated_fields?.length;
    for (const call of calls) {
      // 日志重放不增加重试次数；同一编号即使后一次没有终态，也不能再凭前一次回执确认。
      const key = call.callKey || hash([e.step_index, at, call.name, call.args]);
      if (seen.has(key)) { complete = false; dispatch.delete(key); }
      seen.add(key);
    }
    while (i + 1 < entries.length && entries[i + 1].type === 'GENERIC') {
      const result = entries[++i], call = batch.take(result);
      const end = Date.parse(resultHeader(result.content).completed || result.created_at);
      if (!call || result.truncated_fields?.length || !(end >= at && end <= now)) { complete = false; continue; }
      const status = classifyToolResult(result, { command: call.name === 'run_command' });
      if (status !== 'request' && status !== 'started') pairs.push({ call, result, status, at, end });
    }
    if (!complete || batch.remaining.size || pairs.length !== calls.length || !pairs.length) { failures = 0; continue; }
    for (const pair of pairs) {
      if (pair.call.callKey && dispatchName(pair.call)) dispatch.set(pair.call.callKey, pair);
    }
    const { call, status, result } = pairs[0];
    if (pairs.length !== 1 || status !== 'failed' || !call.args ||
        !(dispatchName(call) || call.name === 'run_command' || result.is_error || result.isError || result.status === 'FAILED' || result.status === 'ERROR')) {
      failures = 0;
      continue;
    }
    const { toolSummary, ...args } = call.args;
    const key = hash([call.name, args]);
    failures = key === signature ? failures + 1 : 1;
    signature = key;
    retryOwner = dispatchName(call);
  }
  return { dispatch, memberError, retry: failures >= 3, retryOwner };
}

// 名称只用于排歧，不能单独证明身份。尤其不能把旧同名成员或同批别人的回执写入作者表。
function dispatchProof(bp, att, row, pair) {
  if (!pair || dispatchName(pair.call) !== att.memberName || pair.at > att.requestedAt ||
      pair.end < att.requestedAt || att.requestedAt - pair.at > 60_000) return '';
  if (['failed', 'cancelled'].includes(pair.status)) return 'failed';
  if (!row || pair.status !== 'completed' || pair.result.status !== 'DONE') return '';
  if (pair.call.name === 'swarm') return addedMemberReceipt(pair.result, att.memberName, row.conversationId) ? 'created' : '';
  const receipts = collectBlueprintReceipts([{ type: 'PLANNER_RESPONSE', tool_calls: [pair.call], created_at: new Date(pair.at).toISOString() }, pair.result], bp.workspaceRoot);
  return receipts[0]?.created?.id === hash(row.conversationId) ? 'created' : '';
}

function reconcile(bp, att, identity, ctx) {
  // 每轮至多一次写事务。锁内重核整条尝试，防止观察到落盘之间出现暂停、换棒、同名换人或新一轮修复。
  const result = confirmBlueprintAttempt({ blueprintPath: getWorkspaceBlueprintPath(bp.workspaceRoot),
    conversationId: ctx.conversationId, dataDir: ctx.dataDir, now: ctx.now, attemptId: att.attemptId,
    status: 'confirmed', memberIdentity: identity, guard(current, latest) {
      return eligible(current, ctx) && current.id === bp.id && current.createdAt === bp.createdAt &&
        current.workspaceRoot === bp.workspaceRoot && current.approvalHash === bp.approvalHash &&
        current.runtime.generation === att.generation && current.runtime.coordinatorWriteLocked &&
        JSON.stringify(latest) === JSON.stringify(att) && current.runtime.attempts.filter(a => active(a) &&
          (a.sliceId === att.sliceId || a.memberName === att.memberName || a.requestId === att.requestId)).length === 1 &&
        findBlueprintSlice(current, att.sliceId)?.slice.status === 'in_progress';
    } });
  return result.ok === true;
}

function inspectMembers(bp, schedule, ctx, write, out, add) {
  const root = bp.activeConversationId, { appDataDir, now } = ctx;
  const { leases } = collectActiveLeases(bp, { allSlices: schedule.inProgress });
  const attempts = new Map(bp.runtime.attempts.map(a => [a.attemptId, a]));
  const current = leases.filter(writable).map(l => attempts.get(l.attemptId)).filter(a => a && !a.executor &&
    a.rootConversationId === root && a.generation === bp.runtime.generation && a.requestId && a.requestId !== a.attemptId &&
    a.requestedAt >= bp.createdAt && a.requestedAt <= now && a.memberName && !isSwarmSystemRoleName(a.memberName));
  if (!current.length && !schedule.ready.length) return;
  const host = inspectTail(tail(appDataDir, root), bp.createdAt, now);
  if (host.retry && host.retryOwner) {
    const ready = schedule.ready.filter(s => !s.executor && s.owner === host.retryOwner);
    if (ready.length === 1) add(ready[0].id, 'retry_loop', '同一派工连续失败，暂停原样重试；先核对宿主名单、权限和派工参数。');
  }
  if (!current.length || ctx.overBudget?.()) return;
  if (!requirePlainPath(join(getAntigravityRoot(appDataDir), 'conversation_summaries.db'), { optional: true })) return;
  const family = readConversationFamilySummaries(root, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
  const anchor = family.find(r => r.conversationId === root);
  if (!anchor?.projectId || anchor.parentConversationId || anchor.killed ||
      (anchor.workspaces.some(w => w.path) && !anchor.workspaces.some(w => w.path && !relative(bp.workspaceRoot, w.path)))) return;
  const children = new Map();
  for (const row of family) {
    if (row.parentConversationId !== root || row.isForked || row.projectId !== anchor.projectId) continue;
    if (!children.has(row.agentName)) children.set(row.agentName, []);
    children.get(row.agentName).push(row);
  }
  // 成员日志是补充证据，按窗口轮查；家族异常和创建回执每轮全查，遇到坏日志不做任何写入。
  let candidate;
  const offset = current.length > MAX_MEMBERS ? Math.floor(now / 30_000) * MAX_MEMBERS % current.length : 0;
  for (let i = 0; i < current.length; i++) {
    const att = current[(i + offset) % current.length];
    const issue = (kind, action) => add(att.sliceId, kind, action, att.attemptId);
    const matches = children.get(att.memberName) || [];
    const live = matches.filter(r => !r.killed);
    if (att.needsReconciliation) {
      issue('invalidated', '上游已失效；保留租约，核对输入版本和在途差异后重新取证。');
      continue;
    }
    if (live.length > 1) {
      issue('duplicate', '同名成员并存；核对成员标识及各工作树，未厘清前禁止重派或交权。');
      continue;
    }
    const row = matches.find(r => att.memberIdentity === hash(r.conversationId)) || live[0] || (matches.length === 1 && matches[0]);
    const proof = dispatchProof(bp, att, row, host.dispatch.get(toolCallKey(att.requestId)));
    const id = row && hash(row.conversationId);
    if (att.memberIdentity && live.length && hash(live[0].conversationId) !== att.memberIdentity) {
      issue('identity_conflict', '同名成员与租约身份冲突；核查原成员和工作树，禁止按名称交权。');
      continue;
    }
    if (proof === 'failed' && att.status !== 'confirmed') {
      issue('dispatch_failed', '宿主派工失败或取消；核对是否实际创建及工作树差异，保留占用，禁止盲重试。');
      continue;
    }
    if (!row || (att.memberIdentity ? att.memberIdentity !== id : proof !== 'created')) {
      if (att.status === 'unconfirmed_timeout') issue('unconfirmed', '租约待核实；先查宿主成员身份和工作树，再用 confirm 对账，禁止超时重派。');
      continue;
    }
    if (row.killed) {
      issue('retired_before_merge', '成员已退役但仍有占用；先保全差异、核对后台任务和交回证据，再用 confirm 对账。');
      continue;
    }
    if (!isSafeConversationId(row.conversationId)) continue;
    if (i < MAX_MEMBERS) {
      const member = inspectTail(tail(appDataDir, row.conversationId), att.requestedAt, now);
      if (member.memberError || member.retry) {
        if (member.memberError) issue('member_error', '成员末轮宿主报错；核查错误和后台终态，保留原租约恢复断点。');
        else issue('retry_loop', '成员同一操作连续失败；停止原样重试，核对首个错误与输入，换法后定向复验。');
        continue;
      }
    }
    if (write && !candidate && proof === 'created' && ['reserved', 'unconfirmed_timeout'].includes(att.status) &&
        att.mode !== 'repair' && !att.endedAt && !att.confirmedAt && att.plannedOwner === att.memberName &&
        ['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_IDLE'].includes(row.status) &&
        schedule.inProgress.some(s => s.id === att.sliceId && s.owner === att.memberName && s.attemptId === att.attemptId)) {
      candidate = { att, id };
    } else if (att.status === 'unconfirmed_timeout') {
      issue('unconfirmed', '租约仍待核实；对照创建回执和当前写权，再用 confirm 对账。');
    }
  }
  if (candidate && !ctx.overBudget?.()) out.changed = reconcile(bp, candidate.att, candidate.id, ctx);
}

// External runs have their own process lock and journal. Observing a missing
// worker or a stopped process never authorizes a second dispatch or a release.
function inspectDragon(bp, ctx, add) {
  const { dataDir } = ctx;
  if (!dataDir) return;
  for (const att of bp.runtime.attempts) {
    if (att.executor !== 'catdragon' || (!active(att) && att.status !== 'handed_back')) continue;
    const issue = (kind, action) => add(att.sliceId, kind, action, att.attemptId);
    const conflict = () => issue('dragon_reconcile', '保留外部现场，人工核对根、代际、资源和写回日志，禁止重复派工或用 confirm 解锁。');
    try {
      const { slice } = findBlueprintSlice(bp, att.sliceId);
      checkReservation(bp, slice, att, dataDir);
      if (active(att) && (att.generation !== bp.runtime.generation || att.rootConversationId !== bp.activeConversationId ||
          att.needsReconciliation || slice.resources.some(k => {
            const holder = bp.runtime.activeResources[k];
            return holder?.attemptId !== att.attemptId || holder.holderId !== slice.id || holder.status !== 'active';
          }))) {
        conflict();
        continue;
      }
      if (att.status === 'reserved' && !att.runId && !hasBinding(dataDir, att.attemptId)) {
        issue('dragon_reserved', '外部切片已预留，沿用原 attempt 派工，或用 abort-dragon 撤销未绑定预留。');
        continue;
      }
      const { runId } = boundRun(dataDir, att);
      const run = readRunState(dataDir, workspaceHash(bp.workspaceRoot), runId);
      if (run?.blueprint?.attemptId !== att.attemptId || run.runId !== runId) conflict();
      else if (att.undoPending && run.state !== 'ROLLED_BACK') conflict();
      else if (run.state === 'APPLIED' && run.applied && run.sourceVerified) {
        issue('dragon_handoff', '核对源目录和验证结果，通过后沿用原 run 与同一裁决补交 approve。');
      } else if (att.status === 'handed_back') {
        if (run.state !== 'APPROVED' || run.blueprintDelivery !== att.deliveryRef ||
            !['in_review', 'accepted', 'completed'].includes(slice.status)) conflict();
      } else if (run.state === 'ROLLED_BACK' && !run.applied) {
        issue('dragon_stopped', '运行已停止，沿用原 run 重试 rollback 对账后释放。');
      } else if (run.applied || !['RUNNING', 'IN_REVIEW', 'SCOPE_REVERTED'].includes(run.state)) conflict();
    } catch { conflict(); }
  }
}

function project(bp, schedule, ctx, write) {
  const out = empty();
  if (!schedule || schedule.globalBlockReason || schedule.policy?.quotaCap === 0 || ctx.overBudget?.() ||
      (write && (!ctx.conversationId || !ctx.dataDir || !isAbsolute(ctx.dataDir))) || !eligible(bp, ctx)) return out;
  const key = bp.activeConversationId + '::engineeringRecovery::' + hash([bp.id, bp.createdAt, bp.workspaceRoot, bp.runtime.generation, bp.approvalHash]).slice(0, 24);
  const prev = ctx.dataDir ? getStateKey(key, ctx) : null;
  const add = (sliceId, kind, action, attemptId = '') => out.items.push({ sliceId, attemptId, kind, action });
  inspectDragon(bp, ctx, add);
  inspectMembers(bp, schedule, ctx, write, out, add);
  // 只跟踪明确登记的外部障碍。正常依赖排队、持有资源、后台运行和沉默多久都不等于异常。
  const blocked = {};
  for (const s of schedule.blocked) {
    if (s.status !== 'blocked' || !s.slice?.blockedReason || !s.blockedBy.some(b => b.kind === 'external_blocker')) continue;
    const id = hash([s.id, s.slice.blockedReason]).slice(0, 24);
    const since = prev?.blocked?.[id];
    blocked[id] = Number.isSafeInteger(since) && since >= bp.createdAt && since <= ctx.now ? since : ctx.now;
    if (ctx.now - blocked[id] >= LONG_BLOCK) add(s.id, 'long_block', '外部阻塞持续未解除；复查原前置条件，仍受阻则保留阻塞并拆出独立项走修订审批。');
  }
  out.deferredSliceIds = [...new Set(out.items.map(x => x.sliceId))];
  if (out.items.length) {
    const ready = new Set(schedule.ready.map(s => s.id));
    out.prioritySliceIds = schedule.batch.map(s => s.id).filter(id => ready.has(id) && !out.deferredSliceIds.includes(id));
    out.lines = out.items.slice(0, 3).map(x => `恢复 ${x.sliceId}：${x.action}`);
    if (out.prioritySliceIds.length) out.lines.push(`守卫允许时先推进独立项：${out.prioritySliceIds.join('、')}。`);
  }
  if (!write || out.changed) return out;
  const notice = out.items.length ? hash(out.items.map(x => [x.sliceId, x.attemptId, x.kind]).sort()).slice(0, 24) : '';
  const repeated = notice === (prev?.notice || '');
  if (repeated) out.lines = [];
  if (!repeated || JSON.stringify(blocked) !== JSON.stringify(prev?.blocked || {})) {
    // 走限时路径，状态并发变更或锁忙时不争抢，也不重复注入。
    const saved = updateStateKey(key, old => old?.ts === prev?.ts ? { blocked, notice } : null,
      { ...ctx, overBudget: ctx.overBudget || (() => false) });
    if (!saved) out.lines = [];
  }
  return out;
}

export function readEngineeringRecovery(bp, schedule, ctx = {}) {
  try { return project(bp, schedule, { now: Date.now(), ...ctx }, false); } catch { return empty(); }
}

export function observeEngineeringRecovery(bp, schedule, ctx = {}) {
  try { return project(bp, schedule, { now: Date.now(), ...ctx }, true); } catch { return empty(); }
}
