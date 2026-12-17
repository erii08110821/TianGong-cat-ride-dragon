// 工程调度策略只收窄图已经允许的候选，不生成写权。模型仅在批准前解析为既有 L1/L2。
import { hasLandedPhase, recommendBatch } from './blueprint-graph.mjs';

const finite = n => Number.isFinite(n) && n >= 0;
const validRate = n => finite(n) && n <= 1;
const slicesOf = bp => bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
function sampleFor(experience, id) {
  const h = Object.hasOwn(experience?.bySlice || {}, id) ? experience.bySlice[id] : null;
  return h?.projects >= 2 && h.samples >= 5 ? h : null;
}

// 一次工程不能把低样本波动固化为默认策略；结构风险不因历史表现好而降档。
export function chooseEngineeringTier(slice, requirements, history) {
  const reasons = [];
  const relevant = requirements.filter(r => r?.sliceId === slice.id);
  if (relevant.some(r => r.scope === 'production' || r.kind === 'recovery')) reasons.push('生产或恢复验收');
  if (slice.kind === 'integration' && (slice.dependsOn.length + slice.requires.length >= 2)) reasons.push('多前置合流');
  if (slice.producesContracts.length > 1 || (slice.kind === 'freeze' && slice.producesContracts.length)) reasons.push('共享契约冻结');
  if (slice.writeScopes.length >= 3 && (slice.resources.length || slice.inputs.length >= 3)) reasons.push('跨范围共享操作');
  if (history?.projects >= 2 && history.samples >= 5 && history.l2Projects >= 2 && history.l2Samples >= 3 && validRate(history.l2RepairRate) && history.l2RepairRate >= 0.5 &&
      !(history.l1Samples >= 3 && validRate(history.l1RepairRate) && history.l1RepairRate >= history.l2RepairRate)) {
    reasons.push('同类 L2 返修频繁');
  }
  return { tier: reasons.length ? 'L1' : 'L2', reason: reasons.join('、') || '独立实施，未命中升级条件' };
}

export function resolvePlannedTiers(bp, experience, prior) {
  if (bp.kind !== 'engineering' || bp.version !== 3) return;
  const previous = new Map(prior ? slicesOf(prior).map(s => [s.id, s]) : []);
  for (const slice of slicesOf(bp)) {
    if (!slice.autoTier) continue;
    // 重复提交同一开工计划时，历史样本或当下配额不能改变原批准版本。
    const existing = previous.get(slice.id);
    if (existing?.autoTier) {
      slice.tier = existing.tier;
      slice.tierReason = existing.tierReason;
      continue;
    }
    const choice = chooseEngineeringTier(slice, bp.requirements || [], sampleFor(experience, slice.id));
    slice.tier = choice.tier;
    slice.tierReason = choice.reason;
  }
}

export function contextBudget(bp, qg, tokens) {
  const sr = qg?.sessionRelay;
  const last = bp.phases.filter(p => !hasLandedPhase(bp, p)).length === 1;
  const ceiling = last ? sr?.finalItemMaxCtxTokens : sr?.ctxThresholdTokens;
  if (sr?.enabled === false || !(ceiling > 0) || !finite(tokens) || tokens === 0) return null;
  const remaining = Math.max(0, ceiling - tokens);
  const ratio = remaining / ceiling;
  // 是距换棒线的预算，不假设宿主的模型窗口，也不把字符换算成 token。
  const level = ratio === 0 ? 'boundary' : ratio <= 0.1 ? 'tight' : ratio <= 0.25 ? 'limited' : 'normal';
  const maxLines = level === 'normal' ? null : level === 'limited' ? 160 : 80;
  return { ceiling, remaining, level, maxLines };
}

function recentThroughput(bp, now) {
  // 使用已交回的有效快照估计本工程处理速度，不把预占超时、取消或暂停当成完成。
  const samples = (bp.runtime?.attempts || []).filter(a => ['implement','freeze','repair'].includes(a.mode) &&
    a.status === 'handed_back' && /^[a-f0-9]{64}$/.test(a.snapshotAfter) && a.endedAt <= now &&
    a.endedAt > a.requestedAt && a.requestedAt >= Math.max(bp.createdAt, bp.runtime.resumedAt || 0) && a.generation === bp.runtime.generation)
    .sort((a,b) => b.endedAt - a.endedAt).slice(0, 8);
  if (samples.length < 6) return null;
  const median = group => group.map(a => a.endedAt - a.requestedAt).sort((a,b) => a-b)[1];
  const recentMs = median(samples.slice(0,3));
  const priorMs = median(samples.slice(3,6));
  return { recentMs, priorMs, slowing: recentMs >= priorMs * 2 && recentMs - priorMs >= 60000 };
}

function quotaLimit(qg, quota) {
  const cfg = qg?.quota;
  if (!cfg?.enabled || quota?.byok?.active) return 6;
  let limit = 6;
  for (const [bucket, threshold] of [[quota?.fiveHour, Math.max(cfg.swarm5hSoftFreezePct, cfg.swarm5hHardWindDownPct)],
    [quota?.weekly, Math.max(cfg.weeklySoftFreezePct, cfg.weeklyWindDownPct)]]) {
    if (!bucket?.fresh || !finite(bucket.remainingPct) || !finite(threshold)) continue;
    const margin = bucket.remainingPct - threshold;
    limit = Math.min(limit, margin <= 0 ? 0 : margin <= 2 ? 1 : margin <= 5 ? 2 : margin <= 10 ? 4 : 6);
  }
  return limit;
}

export function dispatchBudget(bp, schedule, { qg, quota, tokens, now = Date.now(), experience } = {}) {
  const reasons = [];
  let limit = 6;
  const constrain = (cap, reason) => {
    if (cap < limit) { limit = cap; reasons.push(reason); }
  };
  const budget = contextBudget(bp, qg, tokens);
  const throughput = recentThroughput(bp, now);
  const quotaCap = quotaLimit(qg, quota);
  constrain(quotaCap, quotaCap ? '接近额度保护线' : '额度冻结');
  // 水位触发后是否可交接仍由原有安全点决定；无可移交成果时不制造空棒死锁。
  // 预防水位不能截断已启动阶段的最后一个并行片。只在恰有一路在途时补同阶段最后一路。
  const runningPhase = schedule.inProgress.length === 1 && schedule.inProgress[0].phaseId;
  const finishing = runningPhase && schedule.ready.filter(s => s.phaseId === runningPhase);
  const finishId = budget?.level === 'boundary' && finishing?.length === 1 && quotaCap >= 2 ? finishing[0].id : null;
  if (budget?.maxLines) constrain(budget.level === 'limited' ? 3 : finishId ? 2 : 1,
    finishId ? '只补在途阶段最后一路' : '预留收尾上下文');
  if (throughput?.slowing) constrain(3, '最近交回明显变慢');
  const work = schedule.ready.map(s => sampleFor(experience, s.id)).filter(h => h?.samples >= 3 && validRate(h.repairRate));
  if (work.length && work.filter(h => h.repairRate >= 0.5).length * 2 >= schedule.ready.length) constrain(3, '同类任务返修集中');
  const running = schedule.inProgress.length;
  let available = Math.max(0, limit - running);
  const maxWorkers = qg?.sessionRelay?.maxWorkers;
  if (qg?.sessionRelay?.enabled && maxWorkers > 0 && bp.relay?.linked) {
    const used = (bp.runtime?.attempts || []).filter(a => a.generation === bp.runtime.generation &&
      ['implement','freeze','repair'].includes(a.mode) && !['aborted','unconfirmed_timeout'].includes(a.status)).length;
    // 历史上限仅限制建议，新成员真实计数和硬闸仍由接力引擎负责。
    if (maxWorkers - used < available) { available = Math.max(1, maxWorkers - used); reasons.push('接近本棒成员上限'); }
  }
  return { limit, running, available, reasons, budget, throughput, quotaCap, finishId };
}

export function applyDispatchPolicy(bp, schedule, inputs, checkWriteScopesConflict) {
  if (bp.kind !== 'engineering' || bp.version !== 3 || schedule.globalBlockReason || bp.paused) return;
  const capacity = dispatchBudget(bp, schedule, inputs);
  const { budget, available, limit, running, reasons } = capacity;
  const lines = [];
  const held = new Set(inputs.recovery?.deferredSliceIds || []);
  const priority = new Set(inputs.recovery?.prioritySliceIds || []);
  const eligible = schedule.ready.filter(s => !held.has(s.id) && (!capacity.finishId || s.id === capacity.finishId));
  const deferred = schedule.ready.filter(s => held.has(s.id)).map(s => ({ id: s.id, phaseId:s.phaseId,
    reason:'异常待对账', nextTrigger:'核实成员、写权和现有产物后重算' }));
  if (capacity.finishId) for (const s of schedule.ready) {
    if (!held.has(s.id) && s.id !== capacity.finishId) deferred.push({ id:s.id, phaseId:s.phaseId,
      reason:'水位已达，仅补在途阶段最后一路', nextTrigger:'当前阶段交回后核对安全点' });
  }
  // 相同依赖优先级才利用历史耗时提前启动长线，不越过依赖、占用和等待优先级。
  const duration = s => {
    const h = sampleFor(inputs.experience, s.id);
    return h?.timedSamples >= 3 && finite(h.medianMs) ? h.medianMs : 0;
  };
  eligible.sort((a,b) => Number(priority.has(b.id)) - Number(priority.has(a.id)) ||
    b.unblockCount - a.unblockCount || b.remainingDepth - a.remainingDepth ||
    (a.readySince || Infinity) - (b.readySince || Infinity) || duration(b) - duration(a));
  const next = available ? recommendBatch(eligible, { checkWriteScopesConflict, limit: available }) : {
    batch: [], deferred: eligible.map(s => ({ id: s.id, phaseId: s.phaseId, reason: reasons.join('、') || '本轮无空位',
      nextTrigger: capacity.quotaCap ? '在途交回后重算' : '额度恢复后重算' }))
  };
  schedule.batch = next.batch;
  schedule.deferred = [...deferred, ...next.deferred];
  if (reasons.length || running + eligible.length > limit) {
    lines.push(`本轮可补 ${available} 路（在途 ${running}，并发上限 ${limit}）：${reasons.join('、') || '按在途占用补位'}。`);
  }
  if (budget?.maxLines) lines.push(`接近换棒水位：非必读源码每次先取 ${budget.maxLines} 行，优先核验缺口，不截断指定全文。`);
  const learned = schedule.suggestions.filter(s => {
    const h = inputs.experience?.bySlice?.[s.id];
    return h?.splitProjects >= 2 && h.successfulSplits >= 3;
  });
  if (learned.length) lines.push('同类拆分曾经通过验收，优先核对：' + learned.slice(0, 4).map(s => s.id).join('、') + '，仍须预演批准。');
  schedule.policy = { ...capacity, lines, deferredForRecovery: deferred.map(d => d.id),
    routing: schedule.batch.map(({id, tier, slice}) => ({ id, tier, automatic: !!slice.autoTier,
      reason: slice.autoTier ? slice.tierReason : '按批准档位' })) };
}
