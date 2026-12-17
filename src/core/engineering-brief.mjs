// 只投影已有事实，不发放写权，不从文件名猜测重要性或权限。
import { hasLandedPhase, requiresMigration } from './blueprint-graph.mjs';

export function validateReadingPlan(bp) {
  if (bp.readingPlan === undefined) return [];
  if (!Array.isArray(bp.readingPlan)) return ['readingPlan 须为资料索引数组'];
  const ids = new Set(bp.phases.flatMap(p => [p.id, ...p.stages.build.waves.flatMap(w => w.slices.map(s => s.id))]));
  const errors = [];
  for (const [i, row] of bp.readingPlan.entries()) {
    const bad = typeof row?.file !== 'string' || !bp.charterFiles.includes(row.file) ||
      /[\r\n\0]/.test(row.file) || Object.keys(row).some(k => !['file', 'required', 'targets', 'section'].includes(k)) ||
      (row.required !== undefined && typeof row.required !== 'boolean') ||
      (row.section !== undefined && (typeof row.section !== 'string' || /[\r\n\0]/.test(row.section) || row.section.length > 160)) ||
      (row.required ? row.section !== undefined || row.targets !== undefined :
        !Array.isArray(row.targets) || !row.targets.length || row.targets.some(t => !ids.has(t)));
    if (bad) errors.push(`readingPlan[${i}] 须引用已登记的宪章文件，全文必读不设范围，按需项须指向已有阶段或切片`);
  }
  return errors;
}

function list(items, limit = 5) {
  return items.slice(0, limit).join('、') + (items.length > limit ? `等 ${items.length} 项` : '');
}

export function readingForMember(bp, id) {
  if (!bp.readingPlan?.length || validateReadingPlan(bp).length) return [];
  const phase = bp.phases.find(p => p.stages.build.waves.some(w => w.slices.some(s => s.id === id)));
  if (!phase) return [];
  return bp.readingPlan.filter(r => !r.required && (r.targets.includes(id) || r.targets.includes(phase.id)))
    .map(r => [r.file, r.section].filter(Boolean).join(' '));
}

// 自动裁剪可选资料索引，不改用户要求、原始验收锚点和工具返回内容。
export function readingWindow(bp, schedule, phaseId = '', extraFiles = []) {
  const focus = new Set([phaseId, ...[...schedule.inReview, ...schedule.batch, ...schedule.inProgress].flatMap(s => [s.phaseId, s.id])]);
  for (const phase of bp.phases) if (phase.checkpoint && !hasLandedPhase(bp, phase)) focus.add(phase.id);
  const rows = validateReadingPlan(bp).length ? [] : bp.readingPlan || [];
  const mandatory = new Set(rows.filter(r => r.required).map(r => r.file));
  const indexed = new Set(rows.map(r => r.file));
  const resources = new Set(rows.filter(r => !r.required && !mandatory.has(r.file) && r.targets.some(t => focus.has(t)))
    .map(r => r.file + (r.section ? ` ${r.section}` : '')));
  for (const f of [...(bp.charterFiles || []), ...extraFiles]) {
    if (!indexed.has(f) && !/(^|[\\/])\.tiangong[\\/](?:swarm-blueprint\.json|relay-state\.json|execution-board\.md)$/.test(f)) resources.add(f);
  }
  for (const r of bp.requirements || []) if ((focus.has(r.phaseId) || focus.has(r.sliceId)) && r.source) resources.add(`${r.id}：${r.source}`);
  const level = schedule.policy?.budget?.level;
  const [limit, chars] = level === 'boundary' ? [1, 160] : level === 'tight' ? [2, 240] : level === 'limited' ? [4, 480] : [8, 960];
  const selected = [];
  let used = 0;
  for (const item of resources) {
    if (selected.length >= limit) break;
    if (used + item.length + 1 > chars) continue;
    selected.push(item);
    used += item.length + 1;
  }
  return { mandatory: [...mandatory], selected, deferred: resources.size - selected.length, optionalChars: chars,
    maxLines: schedule.policy?.budget?.maxLines ?? null };
}

export function readingBrief(bp, schedule, phaseId = '', extraFiles = []) {
  const { mandatory, selected, deferred } = readingWindow(bp, schedule, phaseId, extraFiles);
  const lines = formatReadingIndex(mandatory, selected);
  if (deferred) lines.push('其余 ' + deferred + ' 条按需查 readingPlan、charterFiles 和验收来源，未读不算已核实。');
  return lines;
}

export function formatReadingIndex(full, scoped) {
  const lines = ['宿主规范、仓库规则和用户指定全文优先，不以摘要代替。'];
  if (full.length) lines.push(`全文必读：${full.join('、')}`);
  if (scoped.length) lines.push(`按任务查：${list(scoped, 8)}。其余按蓝图 readingPlan、charterFiles 与验收来源定位。`);
  lines.push('主规划先查断点、缺证和接口，沿用未变证据；源码按写范围交成员读取，不在首次派工前通扫。版本变化或索引不全回查原文，必读超限报告冲突，不循环换棒。');
  return lines;
}

// 首屏只给可行动的差异，完整缺口、原始要求和命令仍由蓝图、执行板与 CLI 持有。
export function recoveryBrief(bp, schedule, pack, phaseId, extraFiles) {
  const lines = [`【可恢复工作集】审批 ${bp.approvalHash || '未确认'} · 接班代际 ${(bp.runtime?.generation || 1) + 1} · 主规划不得直写业务代码`];
  if (bp.nonGoals?.length) lines.push(`禁止越界：${bp.nonGoals.join('；')}`);
  return [...lines, ...formatRecovery(pack, schedule.report.lines, schedule.accepted.map(s => s.id)),
    ...readingBrief(bp, schedule, phaseId, extraFiles)];
}

export function formatRecovery(pack, reportLines, accepted) {
  const lines = [];
  if (pack.outstanding.length) lines.push(`待接续责任：${list(pack.outstanding.map(s => s.length > 100 ? s.slice(0, 98) + '…' : s), 6)}。详见 status，缺证不得落地。`);
  lines.push(...reportLines);
  if (pack.frozenContracts.length) lines.push(`已冻结契约：${list(pack.frozenContracts.map(s => s.length > 80 ? s.slice(0, 65) + '…' + s.slice(-9) : s), 4)}`);
  if (accepted.length) lines.push(`可复用候选：${list(accepted, 8)}，核对版本后复用。`);
  return lines;
}

// 与执行门禁分层：这里只计入已有凭据，实际交付还须按当前快照重验。
export function engineeringReport(bp, schedule) {
  const { accepted, inReview, inProgress, ready, blocked, skipped, batch, suggestions } = schedule;
  const phases = bp.phases.length;
  const total = accepted.length + inReview.length + inProgress.length + ready.length + blocked.length + skipped.length;
  const counts = { total, implemented: accepted.length + inReview.filter(x => x.status === 'in_review').length,
    accepted: accepted.length, reviewed: 0, verified: 0, landed: 0, phases };
  const gaps = [], requirements = [], phaseStates = [];
  const legacy = requiresMigration(bp);
  for (const phase of bp.phases) {
    const ev = bp.runtime?.phaseEvidence?.[phase.id];
    const valid = !legacy && !ev?.invalidated && /^[a-f0-9]{64}$/.test(ev?.digest) && ev.digest === phase.checkpoint?.digest;
    const { review, verify } = phase.stages;
    const reviewed = valid && review.status === 'completed' && (!review.requireCleanFinalAudit || ev.finalAudited);
    const verified = valid && verify.status === 'completed' && ev.regressionPassed && (!verify.visualCheck || ev.visualVerified);
    if (reviewed) counts.reviewed++;
    if (verified) counts.verified++;
    const landed = hasLandedPhase(bp, phase);
    phaseStates.push({ id: phase.id, reviewed: Boolean(reviewed), verified: Boolean(verified), landed });
    if (landed) counts.landed++;
    else if (phase.status !== 'pending' || phase.checkpoint || ev) {
      const needs = [!reviewed && '终审', !verified && '验证', '落地'].filter(Boolean);
      gaps.push(`${phase.id} 待${needs.join('、')}`);
    }
    for (const req of (bp.requirements || []).filter(r => r.phaseId === phase.id)) {
      const check = valid && ev.checks?.find(c => c.id === req.id);
      requirements.push({ id: req.id, phaseId: phase.id, scope: req.scope, status: check?.status || '未核实',
        rawStatus: check?.rawStatus || '', disposition: check?.disposition || '', requiresSignoff: req.requiresSignoff === true });
    }
  }
  const lines = [`切片：已交回 ${counts.implemented}/${total}，已验收 ${counts.accepted}/${total}，待复核 ${inReview.length}，在途 ${inProgress.length}。`,
    `阶段：独立终审 ${counts.reviewed}/${phases}，验证 ${counts.verified}/${phases}，落地 ${counts.landed}/${phases}。`];
  if (schedule.policy?.lines) lines.push(...schedule.policy.lines);
  const assignments = batch.filter(s => s.slice.autoTier && s.slice.tierReason).map(s => s.id + '=' + s.tier + '（' + s.slice.tierReason + '）');
  if (assignments.length) lines.push('已定档：' + assignments.join('、'));
  if (inReview.length && !legacy) lines.push('派审前查 status 的 review：逐片核实必读文件及可复用凭据，终审不能省。');
  const revision = bp.runtime?.revisions?.at(-1);
  if (revision) lines.push('最近调度修订：' + list(revision.targets) + ' · ' + revision.reason + '，按当前批准图执行。');
  if (gaps.length) lines.push(list(gaps, 4));
  if (schedule.globalBlockReason) lines.push(schedule.globalBlockReason);
  else if (batch.length) lines.push(`全图就绪：${list(batch.map(s => `${s.id}[${s.phaseId}]→${s.owner}`), 6)}（建议同批，派工前复核写权）。`);
  if (inReview.length) lines.push(`待独立复核：${list(inReview.map(s => s.id))}`);
  const triggers = [...new Set(blocked.flatMap(s => s.blockedBy.map(b => b.nextTrigger)).filter(Boolean))];
  if (triggers.length && !schedule.globalBlockReason) lines.push(`阻塞 ${blocked.length} 项，解锁：${list(triggers, 3)}`);
  if (suggestions.length) lines.push(`拆分建议 ${suggestions.length} 项（未授权）：${list(suggestions.map(s => s.id))}，详见 status。`);
  const local = requirements.filter(r => r.scope === 'local' && r.status !== 'passed');
  const production = requirements.filter(r => r.scope === 'production');
  if (local.length) lines.push(`本地要求待核：${list(local.map(r => `${r.id}${r.requiresSignoff ? '（需签认）' : ''}`), 6)}`);
  if (production.length) lines.push(`生产另行授权核对：${list(production.map(r => r.id))}`);
  return { counts, lines, gaps, requirements, phaseStates, updatedAt: bp.updatedAt, generation: bp.runtime?.generation || 1 };
}
