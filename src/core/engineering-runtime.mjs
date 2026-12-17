// 实时采样在图求值和计划锁之外完成。面板和 CLI 只读，只有当前根的 PreInvocation 可补确认。
import { readLatestGeneration, readQuotaSamples } from './antigravity-db.mjs';
import { getPluginDataDir, loadSettings } from './settings.mjs';
import { resolveEffectiveSettings } from './project-policy.mjs';
import { computeBlueprintHash, getBlueprintSchedule, matchPathToScopes } from './blueprint.mjs';
import { readIncrementalReview } from './blueprint-evidence.mjs';
import { readEngineeringExperience } from './engineering-experience.mjs';
import { observeEngineeringRecovery, readEngineeringRecovery } from './engineering-recovery.mjs';
import { readingWindow } from './engineering-brief.mjs';
import { dispatchBudget } from './engineering-policy.mjs';

export function dispatchInputs(bp, ctx = {}) {
  if (bp?.kind !== 'engineering' || bp.version !== 3) return undefined;
  try {
    const dataDir = getPluginDataDir(ctx.dataDir);
    const { appDataDir, now = Date.now(), quotaSamplesPath } = ctx;
    const settings = ctx.settings || resolveEffectiveSettings(loadSettings({ dataDir }), bp.workspaceRoot, { dataDir, now });
    const qg = settings.modules.quotaGuard;
    if (!settings.enabled || !qg.enabled) return undefined;
    const experience = readEngineeringExperience(bp, { dataDir, now, settings });
    const tokens = qg.sessionRelay?.enabled && bp.activeConversationId
      ? readLatestGeneration(bp.activeConversationId, { appDataDir })?.ctxTokens : null;
    const quota = Object.hasOwn(ctx,'quotaSnapshot') ? ctx.quotaSnapshot : qg.quota?.enabled ?
      readQuotaSamples({ dataDir, appDataDir, quotaSamplesPath, now, freshnessMinutes: qg.quota.freshnessMinutes, forProtection: true }) : null;
    return { qg, tokens, quota, experience, now };
  } catch { return undefined; }
}

export function liveSchedule(bp, ctx, { observe = false, review = false, inspectRecovery = true } = {}) {
  const inputs = dispatchInputs(bp, ctx);
  let schedule = getBlueprintSchedule(bp, inputs);
  if (!inputs || !schedule.report) return schedule;
  const options = { ...ctx, dataDir: getPluginDataDir(ctx.dataDir), now: inputs.now };
  if (inspectRecovery && !schedule.globalBlockReason) {
    const quotaBlocked = schedule.policy?.quotaCap === 0;
    const recovery = observe && !ctx.dryRun && !quotaBlocked
      ? observeEngineeringRecovery(bp, schedule, options)
      : readEngineeringRecovery(bp, schedule, { ...options, quotaBlocked });
    if (recovery.changed) return { refresh: true };
    if (recovery.items.length) schedule = getBlueprintSchedule(bp, { ...inputs, recovery });
    schedule.recovery = recovery;
  }
  if (review && bp.approvalHash && bp.approvalHash === computeBlueprintHash(bp)) {
    schedule.review = readIncrementalReview(bp, { ...options, match: matchPathToScopes });
  }
  schedule.experience = inputs.experience?.lines || [];
  schedule.reading = readingWindow(bp, schedule, schedule.activePhaseIds[0]);
  return schedule;
}

// 锁内只复算本轮的可用名额。额度硬闸、真实成员身份和写入授权仍由原守卫独立复查。
export function capacityError(bp, schedule, inputs, claims) {
  if (!inputs || !claims.length) return '';
  const count = claims.filter(c => c.mode === 'implement' || c.mode === 'freeze').length;
  if (!count) return '';
  const cap = dispatchBudget(bp, schedule, inputs);
  if (cap.finishId && claims.some(c => c.mode !== 'repair' && c.slice.id !== cap.finishId)) {
    return '本轮最多新增 0 路其他阶段实施；只补在途阶段最后一路 ' + cap.finishId + '。';
  }
  if (cap.limit === 6 || count <= cap.available) return '';
  return `本轮最多新增 ${cap.available} 路实施（${cap.reasons.join('、')}，已有 ${cap.running} 路在途）。未预占，请按 status 的批次补位，收回写权或预算恢复后重算。`;
}
