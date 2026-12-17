/** 工程交接：宿主负责投递，后继只读确认，蓝图是唯一调度权来源。 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName, readConversationFamilySummaries, readConversationSummaries } from './antigravity-db.mjs';
import { bindBlueprintConversation, computeBlueprintHash, getBlueprintBinding } from './blueprint.mjs';
import { collectBlueprintGraph, evaluateCondition, hasAcceptedSlice, hasLandedPhase, requiresMigration } from './blueprint-graph.mjs';
import { captureBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { appendEvent } from './events.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { cleanPlanRecord, readPlanJson, withPlanFileLock } from './plan-file.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';
import { getRepoTiangongPath, REPO_REL } from './repo-tiangong.mjs';
import { loadSettings } from './settings.mjs';
import { getStateDir, getStateKey, markStateKey } from './state.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import {
  bindRelayConversation, checkQuotaBlockedForRelay, getRelayBinding, inspectSwarmBusinessWorkers, readRelayState, sanitizeRelayState
} from './relay.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const same = (a, b) => Boolean(a && b && !relative(a, b));
const validId = id => isSafeConversationId(id) && !detectCredentialLabel(id);
const unbound = { role: 'unbound' };
const waiting = '工程交接尚未确认，双方只读。请在原后继会话执行 relay-cli reconcile 对账，禁止另建会话。';

// 只对可恢复事实取摘要，不把时间戳、派单次数、接力代际或自报的完成数算作进展。
export function transferWorkset(bp, graph = collectBlueprintGraph(bp)) {
  const facts = [], outstanding = [], frozenContracts = [];
  const rt = bp.runtime;
  for (const { slice, phaseId } of graph.allSlices) {
    const ev = rt.sliceEvidence?.[slice.id];
    const key = `${phaseId}/${slice.id}`;
    const snapshot = /^[a-f0-9]{64}$/.test(ev?.outputDigest);
    if (hasAcceptedSlice(bp, slice)) {
      facts.push([key, 'accepted', ev.outputDigest, ev.receiptRef]);
    } else if (slice.status === 'blocked' || ev?.invalidated || ev?.reviewStatus === 'failed') {
      const reason = slice.blockedReason || ev?.invalidationReason || '';
      outstanding.push(`${key} 待修/受阻${reason ? '：' + reason : ''}`);
      if (snapshot && reason) facts.push([key, 'repair', ev.outputDigest, reason]);
    } else if (slice.status === 'in_review' || slice.status === 'accepted' || slice.status === 'completed') {
      outstanding.push(`${key} 待独立复核及验证${slice.verifyCmd ? '：' + slice.verifyCmd : ''}`);
      if (slice.status === 'in_review' && snapshot) facts.push([key, 'review', ev.outputDigest]);
    }
  }
  for (const id of graph.contractProducers.keys()) {
    const contract = evaluateCondition(bp, graph, `contract:${id}`);
    if (contract.satisfied && /^[a-f0-9]{64}$/.test(contract.versionDigest)) {
      facts.push(['contract', id, contract.versionDigest]);
      frozenContracts.push(`${id}@${contract.versionDigest.slice(0, 8)}`);
    }
  }
  for (const phase of bp.phases) {
    const evidence = rt.phaseEvidence?.[phase.id];
    if (hasLandedPhase(bp, phase)) {
      facts.push([phase.id, 'land', evidence.receiptRef]);
      continue;
    }
    if (phase.status === 'pending' && !phase.checkpoint && !evidence) continue;
    if (phase.checkpoint?.digest) facts.push([phase.id, 'checkpoint', phase.checkpoint.digest]);
    if (evidence?.digest && !evidence.invalidated) {
      facts.push([phase.id, evidence.digest, evidence.finalAudited, evidence.visualVerified, evidence.regressionPassed]);
    }
    const gaps = [];
    if (evidence?.invalidated || phase.stages.review.status !== 'completed' ||
        (phase.stages.review.requireCleanFinalAudit && !evidence?.finalAudited)) gaps.push('跨片终审');
    if (evidence?.invalidated || !evidence?.regressionPassed || (phase.stages.verify.visualCheck && !evidence?.visualVerified)) {
      gaps.push(`验证/回归（${[...phase.stages.verify.scenarios, phase.stages.land.regressionCmd].filter(Boolean).join('、') || '按蓝图'}）`);
    }
    outstanding.push(`${phase.id} 待${[...gaps, '落地核验'].join('、')}`);
  }
  for (const att of rt.attempts || []) {
    if (['review', 'verify', 'visual'].includes(att.mode) && ['aborted', 'retired'].includes(att.status) && !att.snapshotAfter) {
      outstanding.push(`${att.sliceId || att.phaseId} ${att.mode} 委托已结束，待接续核对`);
    }
  }
  return { workset: facts.length ? digest(facts) : '', outstanding: [...new Set(outstanding)], frozenContracts };
}

export function isEngineeringRelay(bp, state, ctx) {
  const binding = getBlueprintBinding(state.activeConversationId, ctx);
  if (state.pendingHandoff?.transfer || state.hops?.some(h => h.handoffAt) ||
      (binding?.engineeringId && same(binding.workspaceRoot, state.workspaceRoot))) return true;
  if (bp?.kind === 'research') return false;
  return Boolean(bp?.kind === 'engineering' || bp?.acceptanceVersion || bp?.orchestration || bp?.relay?.linked ||
    state.charterFiles?.includes(REPO_REL.blueprint));
}

function sourceBusy(source, ctx) {
  const workers = inspectSwarmBusinessWorkers(source, ctx);
  if (workers.unknown || workers.activeWorkers.length) return true;
  const family = readConversationFamilySummaries(source, { appDataDir: ctx.appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
  return family.some(row => row.conversationId !== source && !row.killed && !isSwarmSystemRoleName(row.agentName) &&
    (row.isRunning || row.notFullyIdle));
}

export function relayBoundary(state, id, ctx, bp = readPlanJson(getRepoTiangongPath(state.workspaceRoot, 'blueprint'))) {
  if (!isEngineeringRelay(bp, state, ctx)) return { allowed: true, engineering: false };
  const blocked = message => ({ allowed: false, engineering: true, message });
  if (!bp || bp.kind !== 'engineering' || requiresMigration(bp)) return blocked('工程版本、模式或验收语义缺失，请先核对工程身份并安全迁移。');
  if (!validId(id) || id !== state.activeConversationId || id !== bp.activeConversationId ||
      !same(bp.workspaceRoot, state.workspaceRoot) || !bp.relay?.linked || !bp.id || !bp.createdAt ||
      !Number.isSafeInteger(bp.runtime?.generation) || bp.runtime.generation < 1 || !Array.isArray(bp.runtime.previousRoots) ||
      bp.approvalHash !== computeBlueprintHash(bp)) return blocked('蓝图归属、源代际或批准指纹不符，禁止交接。');
  const binding = getBlueprintBinding(id, ctx);
  if (binding && (!same(binding.workspaceRoot, state.workspaceRoot) || (binding.engineeringId &&
      (binding.engineeringId !== bp.id || binding.generation !== bp.runtime.generation || binding.acceptanceVersion !== bp.acceptanceVersion)))) {
    return blocked('本地工程绑定与蓝图不符，先核对工程及调度权。');
  }
  if (bp.status !== 'executing' || bp.paused || !state.enabled || state.hardStopped) return blocked('工程已暂停、停止或不在执行中。');
  const graph = collectBlueprintGraph(bp);
  if (graph.allSlices.some(({ slice }) => slice.status === 'in_progress') || !Array.isArray(bp.runtime.attempts) ||
      bp.runtime.attempts.some(a => a.needsReconciliation || !['retired', 'handed_back', 'aborted'].includes(a.status)) ||
      !bp.runtime.activeResources || Object.keys(bp.runtime.activeResources).length) {
    return blocked('仍有在途或待核实委托、资源锁；请先收回成员并释放占用。');
  }
  const { workset } = transferWorkset(bp, graph);
  const prior = state.hops.find(h => h.toConversationId === id);
  if ((prior?.handoffAt && roleForHop(bp, state, id, ctx, false).role !== 'active') ||
      (!prior && bp.runtime.previousRoots.length && bp.runtime.generation > 1)) return blocked('前次交接登记不完整，请先对账。');
  // 同一工程跨多棒回到既有工作集也不是新成果，避免 A → B → A 来回接力。
  const repeated = state.hops.some(h => h.blueprintId === bp.id && h.createdAt === bp.createdAt && h.workset === workset);
  if (!workset || repeated || prior?.workset === workset || bp.phases.every(p => hasLandedPhase(bp, p))) {
    return blocked('没有新增可恢复成果或未决工作，禁止空换棒。');
  }
  return { allowed: true, engineering: true, bp, workset };
}

// 创建回执丢失时仅认领同一票据在同项目、同仓库的唯一根会话，绝不按最近活跃时间猜测。
export function findIssuedHandoff(ticket, projectId, workspaceRoot, appDataDir) {
  if (!/^[0-9a-f-]{36}$/.test(ticket.nonce) || !ticket.at) return '';
  const candidates = readConversationSummaries({ appDataDir, sinceModifiedMs: ticket.at - 2000 }).filter(row => {
    if (row.parentConversationId || row.isForked || row.killed || (projectId && row.projectId !== projectId) ||
        row.conversationId === ticket.source || !row.title.endsWith('[' + ticket.nonce + ']') || row.workspaceUris?.length !== 1) return false;
    try { return same(workspaceRoot, fileURLToPath(row.workspaceUris[0])); } catch { return false; }
  });
  return candidates.length === 1 && validId(candidates[0].conversationId) ? candidates[0].conversationId : '';
}

// 本地只持久化原票据摘要、宿主返回的目标和接管时间。不能因会话状态七天过期就丢失交接凭据。
function receiptPath(workspaceRoot, source, ctx) {
  const root = getStateDir(ctx.dataDir);
  const path = join(root, 'relay-tickets', digest([resolve(workspaceRoot), source]) + '.json');
  assertManagedFile(root, path);
  return path;
}

function stamp(ticket) {
  return digest([ticket.nonce, ticket.at, ticket.source, ticket.stageId, ticket.fingerprint, ticket.transfer]);
}

function writeReceipt(path, ticket, target = '', handoffAt = 0) {
  return withPlanFileLock(path, (write, prev) => {
    const old = prev && JSON.parse(prev);
    if (old && (old.stamp !== stamp(ticket) || (old.target && old.target !== target) || old.handoffAt)) return false;
    const { blueprintId, createdAt, generation, workset } = ticket.transfer;
    write({ stamp: stamp(ticket), target, handoffAt, blueprintId, createdAt, generation, workset });
    return true;
  });
}

function lockBoth(workspaceRoot, fn) {
  const statePath = getRepoTiangongPath(workspaceRoot, 'relayState');
  const blueprintPath = getRepoTiangongPath(workspaceRoot, 'blueprint');
  return withPlanFileLock(blueprintPath, (writeBp, rawBp) => withPlanFileLock(statePath, (writeState, rawState) => {
    const bp = cleanPlanRecord(JSON.parse(rawBp));
    const state = sanitizeRelayState(JSON.parse(rawState));
    return fn({ bp, state, writeBp, writeState, statePath, blueprintPath });
  }, workspaceRoot), workspaceRoot);
}

function candidate(workspaceRoot) {
  const branch = execFileSync('git', ['-C', workspaceRoot, 'branch', '--show-current'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
  }).trim();
  const snapshot = captureBlueprintSnapshot(workspaceRoot);
  return snapshot.ok ? { branch, digest: snapshot.digest } : null;
}

function packageHash(state, bp) {
  return digest([state.workspaceRoot, state.rootConversationId, state.hopCount, state.hops, state.stages, state.projectTitle,
    state.acceptanceCriteria, state.boardFile, state.charterFiles, state.mode, state.conversationGroupId,
    bp.phases, bp.runtime, bp.approvalHash]);
}

export function reserveTransfer(initial, ticket, boundary, { projectId, model, baselineCommit, branch, ...ctx }) {
  return lockBoth(initial.workspaceRoot, ({ bp, state, writeState }) => {
    if (state.pendingHandoff || digest(initial) !== digest(state) || digest(boundary.bp) !== digest(bp)) return false;
    const check = relayBoundary(state, ticket.source, ctx, bp);
    if (!check.allowed || !check.engineering || sourceBusy(ticket.source, ctx)) return false;
    const snapshot = candidate(state.workspaceRoot);
    if (!snapshot || snapshot.branch !== branch) return false;
    ticket.transfer = { blueprintId: bp.id, createdAt: bp.createdAt, generation: bp.runtime.generation,
      approvalHash: bp.approvalHash, candidate: snapshot.digest, branch, workset: check.workset,
      packageHash: packageHash(state, bp), projectId, model, baselineCommit };
    const path = receiptPath(state.workspaceRoot, ticket.source, ctx);
    if (existsSync(path)) return false;
    state.pendingHandoff = ticket;
    writeState(sanitizeRelayState(state));
    return writeReceipt(path, ticket);
  });
}

function verifiedTicket(state, ticket, ctx) {
  if (!ticket?.transfer || !validId(ticket.source)) return null;
  const path = receiptPath(state.workspaceRoot, ticket.source, ctx);
  const receipt = readPlanJson(path);
  if (receipt?.stamp !== stamp(ticket) || (ticket.toConversationId && receipt.target !== ticket.toConversationId)) return null;
  return { path, ...receipt };
}

function arrivedKey(id, ticket) {
  return `${id}::relayArrival::${ticket.nonce}`;
}

// 源端仅能登记 CreateConversation 的结果；首轮先到时，只消费已由后继 Hook 写下的同票到达回执。
export function recordTransferTarget(workspaceRoot, ticket, id, ctx) {
  const early = lockBoth(workspaceRoot, ({ state, writeState }) => {
    const current = state.pendingHandoff;
    if (current?.nonce !== ticket.nonce || stamp(current) !== stamp(ticket)) return false;
    const receipt = verifiedTicket(state, current, ctx);
    if (!receipt || (receipt.target && receipt.target !== id)) return false;
    if (!receipt.target && !writeReceipt(receipt.path, current, id)) return false;
    if (!current.toConversationId) {
      current.toConversationId = id;
      writeState(state);
    }
    const arrival = getStateKey(arrivedKey(id, current), ctx);
    return arrival?.stamp === receipt.stamp && arrival.ts >= ticket.at ? arrival.ts : 0;
  });
  if (early) reconcileRelayOwnership({ conversationId: id, workspaceRoot }, { ...ctx, now: early }, { acknowledge: true });
}

function bindOwner(id, workspaceRoot, ctx) {
  const statePath = getRepoTiangongPath(workspaceRoot, 'relayState');
  const blueprintPath = getRepoTiangongPath(workspaceRoot, 'blueprint');
  return bindBlueprintConversation(id, workspaceRoot, { ...ctx, blueprintPath }) &&
    bindRelayConversation(id, workspaceRoot, { ...ctx, statePath });
}

function roleForHop(bp, state, id, ctx, acknowledge) {
  const outgoing = state.hops.find(h => h.fromConversationId === id);
  const hop = outgoing || state.hops.find(h => h.toConversationId === id);
  const workspaceRoot = state.workspaceRoot;
  if (!hop?.handoffAt) return id === bp.activeConversationId && id === state.activeConversationId
    ? { role: 'active', workspaceRoot } : unbound;
  const receipt = readPlanJson(receiptPath(workspaceRoot, hop.fromConversationId, ctx));
  if (!receipt || receipt.handoffAt !== hop.handoffAt || receipt.target !== hop.toConversationId ||
      receipt.stamp !== hop.ticketStamp || receipt.blueprintId !== bp.id || receipt.createdAt !== bp.createdAt ||
      receipt.generation !== hop.sourceGeneration || receipt.workset !== hop.workset ||
      bp.runtime.generation <= hop.sourceGeneration || !bp.runtime.previousRoots.includes(hop.fromConversationId) ||
      bp.activeConversationId !== state.activeConversationId ||
      (bp.activeConversationId !== hop.toConversationId && !bp.runtime.previousRoots.includes(hop.toConversationId))) {
    return { role: 'pending', workspaceRoot, message: '接班登记与蓝图或本地回执不一致，请对账。' };
  }
  if (outgoing) return { role: 'retired', workspaceRoot, handoffAt: hop.handoffAt,
    successorId: hop.toConversationId, activeConversationId: bp.activeConversationId };
  if (id !== bp.activeConversationId) return unbound;
  if (acknowledge && (!same(getRelayBinding(id, ctx)?.workspaceRoot, workspaceRoot) ||
      !same(getBlueprintBinding(id, ctx)?.workspaceRoot, workspaceRoot)) && !bindOwner(id, workspaceRoot, ctx)) {
    return { role: 'pending', workspaceRoot, message: '接管已登记，等待修复本地工程绑定。' };
  }
  return { role: 'active', workspaceRoot, handoffAt: hop.handoffAt };
}

function acceptTransfer(initial, id, target, ctx, pending) {
  return lockBoth(initial.workspaceRoot, ({ bp, state, writeBp, writeState }) => {
    const ticket = state.pendingHandoff;
    if (!ticket) return roleForHop(bp, state, id, ctx, false);
    if (ticket.nonce !== initial.pendingHandoff.nonce || !same(state.workspaceRoot, initial.workspaceRoot) ||
        !same(bp.workspaceRoot, state.workspaceRoot) || !validId(target)) return pending;
    const receipt = verifiedTicket(state, ticket, ctx);
    const t = ticket.transfer;
    if (!receipt || (receipt.target && receipt.target !== target) || bp.id !== t.blueprintId || bp.createdAt !== t.createdAt ||
        state.activeConversationId !== ticket.source || bp.kind !== 'engineering' || requiresMigration(bp) ||
        target === ticket.source || bp.runtime.previousRoots.includes(target)) return pending;
    const moved = bp.activeConversationId === target && bp.runtime.generation === t.generation + 1 &&
      bp.runtime.previousRoots.at(-1) === ticket.source && receipt.handoffAt;
    const handoffAt = receipt.handoffAt || ctx.now;
    if (!moved) {
      if (checkQuotaBlockedForRelay(ctx.settings || loadSettings({ dataDir: ctx.dataDir }), ctx).blocked) {
        return { ...pending, message: '低配额保护，保留原交接票据，恢复后在原会话对账。' };
      }
      if (id !== target || bp.runtime.generation !== t.generation || bp.approvalHash !== t.approvalHash ||
          !relayBoundary(state, ticket.source, ctx, bp).allowed || packageHash(state, bp) !== t.packageHash) return pending;
      if (sourceBusy(ticket.source, ctx)) return pending;
      const snapshot = candidate(state.workspaceRoot);
      if (!snapshot || snapshot.digest !== t.candidate || snapshot.branch !== t.branch) {
        return { ...pending, message: '分支或候选快照已变化，原交接包失效。请核对原票据和工作树，不要另建会话。' };
      }
      if (!receipt.handoffAt && !writeReceipt(receipt.path, ticket, target, handoffAt)) return pending;
      bp.runtime.previousRoots.push(ticket.source);
      bp.runtime.generation++;
      bp.activeConversationId = target;
      bp.updatedAt = handoffAt;
      writeBp(bp);
    }
    // 蓝图切换是唯一提交点。此后只向前补齐绑定、投递登记；中断时保留原票，任何一端均可修复。
    if (!bindOwner(target, state.workspaceRoot, ctx)) return pending;
    state.activeConversationId = target;
    state.hopCount++;
    state.hops.push({ hopIndex: state.hopCount, fromConversationId: ticket.source, toConversationId: target,
      stageId: ticket.stageId, baselineCommit: t.baselineCommit, model: t.model, spawnedAt: ticket.at,
      handoffAt, blueprintId: t.blueprintId, createdAt: t.createdAt, sourceGeneration: t.generation,
      workset: t.workset, ticketStamp: receipt.stamp });
    const stage = state.stages.find(s => s.id === ticket.stageId);
    if (stage) stage.conversationId = target;
    state.updatedAt = handoffAt;
    delete state.pendingHandoff;
    writeState(sanitizeRelayState(state));
    appendEvent({ ts: handoffAt, event: 'Relay', rule: 'relay_session_spawned', action: 'spawn',
      conversationId: ticket.source, target: `${ticket.stageId} -> ${target.slice(0, 8)} (${t.model})`,
      reason: `后继已确认接管第 ${state.hopCount} 棒，工程调度代际 ${bp.runtime.generation}` }, ctx);
    return roleForHop(bp, state, id, ctx, false);
  });
}

/** 默认纯读取；仅由宿主会话入口或带宿主身份的 CLI 显式确认。 */
export function reconcileRelayOwnership(payload, ctx = {}, { acknowledge = false } = {}) {
  const id = payload?.conversationId;
  if (!validId(id) || payload.parentConversationId || (payload.rootConversationId && payload.rootConversationId !== id)) return unbound;
  ctx = { ...ctx, now: ctx.now ?? Date.now() };
  let fallback = unbound;
  try {
    const binding = getRelayBinding(id, ctx) || getBlueprintBinding(id, ctx);
    const roots = [...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []), payload.workspaceRoot]
      .filter(p => typeof p === 'string' && p.trim());
    if (!roots.length) roots.push(binding?.workspaceRoot || payload.cwd || ctx.workspaceRoot);
    const root = roots.find(r => same(r, binding?.workspaceRoot)) || roots.find(r => r && existsSync(getRepoTiangongPath(r, 'relayState')));
    if (!root) return unbound;
    const workspaceRoot = resolve(root);
    const state = readRelayState(getRepoTiangongPath(workspaceRoot, 'relayState'));
    if (!state || !same(state.workspaceRoot, workspaceRoot)) return unbound;
    const ticket = state.pendingHandoff;
    const pending = { role: 'pending', workspaceRoot, sourceId: ticket?.source, successorId: ticket?.toConversationId, message: waiting };
    if (ticket?.transfer && [ticket.source, ticket.toConversationId].includes(id)) fallback = pending;
    if (!ticket?.transfer && !state.hops.some(h => h.handoffAt) && id !== state.activeConversationId) return unbound;
    const bp = readPlanJson(getRepoTiangongPath(workspaceRoot, 'blueprint'));
    if (!bp || !same(bp.workspaceRoot, workspaceRoot) || bp.kind !== 'engineering' || requiresMigration(bp) || !bp.relay?.linked) return fallback;
    if (!ticket?.transfer || bp.runtime.previousRoots.includes(id) && id !== ticket.source) {
      return roleForHop(bp, state, id, ctx, acknowledge);
    }
    const receipt = verifiedTicket(state, ticket, ctx);
    if (!receipt) return fallback;
    const t = ticket.transfer;
    const target = receipt.target || findIssuedHandoff(ticket, t.projectId, workspaceRoot, ctx.appDataDir);
    if (target) pending.successorId = target;
    if (id !== ticket.source && id !== target) {
      const arrived = !target && String(payload.lastUserInput || '').includes(ticket.nonce);
      if (arrived && acknowledge && ctx.now >= ticket.at && (!payload.projectId || !t.projectId || payload.projectId === t.projectId)) {
        // 创建仍在等待网络响应；只记录带票据的首轮，不能仅凭同仓会话抢权。
        markStateKey(arrivedKey(id, ticket), { stamp: receipt.stamp }, ctx);
      }
      return arrived ? pending : unbound;
    }
    fallback = pending;
    if (!acknowledge || !target || (id === ticket.source && bp.activeConversationId !== target) ||
        (t.projectId && payload.projectId && payload.projectId !== t.projectId)) return pending;
    const row = readConversationSummaries({ appDataDir: ctx.appDataDir, conversationIds: [target] })[0];
    if (row && (row.parentConversationId || row.isForked || row.killed || (row.projectId && t.projectId && row.projectId !== t.projectId) ||
        (row.workspaceUris.length && (row.workspaceUris.length !== 1 || !same(workspaceRoot, fileURLToPath(row.workspaceUris[0])))))) return pending;
    return acceptTransfer(state, id, target, ctx, pending);
  } catch {
    return fallback;
  }
}
