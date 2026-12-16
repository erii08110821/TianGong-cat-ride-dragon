/**
 * Quota Guard - Stop 处理器（Swarm 未审查防偷懒兜底门禁）
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层主会话生效（排除 Swarm worker / helper / 子代理 / 工作流子智能体）
 * 2. 等待态避让：payload.fullyIdle === false 或仍有运行中非 monitor worker 时不打断、不消耗去重键
 * 3. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按实施批次锚定的持久化去重键
 * 4. 多阶段批次感知：新一波实施 worker 晚于历史审查员时重新生效，避免第 2 阶段起失效
 */

import { existsSync } from 'node:fs';
import { getConversationHierarchy, getSwarmChildren, readQuotaSamples } from '../../core/antigravity-db.mjs';
import {
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  inspectBlueprintDelivery,
  getBlueprintBinding,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import {
  getCustomSubagentTypes,
  hasEscapeHatch,
  isConversationInWindDown,
  isSilentActive,
  resolveEffectiveHookCtx,
  runWithSilentProbeDataDir
} from './helpers.mjs';
import { evaluateBlueprintStopGate } from './blueprint-guard.mjs';
import { evaluateDailyReviewStopGate } from './daily-review-guard.mjs';
import { evaluateLiveVerificationStopGate } from './live-verification-guard.mjs';
import { evaluateRelayStopGate } from './relay-guard.mjs';

const STOP_DRAFT_RETENTION_NOTICE =
  '- 收尾回复完整性提醒：被 Stop 门禁拦截的前一条草稿回复可能已被折叠进过程日志；完成门禁要求最终收尾时，请务必将对用户原问题的核心解答与结论完整呈现在最终回复中，勿仅简写「补审/验证已完成」。';

function withStopDraftRetentionNotice(gateResult) {
  if (!gateResult || typeof gateResult !== 'object') return gateResult;
  if (gateResult.decision !== 'continue' || typeof gateResult.reason !== 'string' || !gateResult.reason.trim()) {
    return gateResult;
  }
  if (gateResult.reason.includes('收尾回复完整性提醒')) {
    return gateResult;
  }
  return {
    ...gateResult,
    reason: `${gateResult.reason}\n${STOP_DRAFT_RETENTION_NOTICE}`
  };
}

export function handleStop(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};

  const blueprintGateEnabled = Boolean(qg.swarmWorkflow?.requireBlueprintGate !== false);
  const reviewGateEnabled = Boolean(qg.swarmWorkflow?.autoReviewLoopEnabled && qg.swarmWorkflow?.stopGateRequireReview);
  const dailyReviewGateEnabled = Boolean(qg.dailyReview?.enabled !== false && qg.dailyReview?.stopGateEnabled !== false);
  const liveVerifyGateEnabled = Boolean(qg.liveVerification?.enabled !== false && qg.liveVerification?.stopGateEnabled !== false);
  const relayGateEnabled = Boolean(qg.sessionRelay?.enabled);
  if (!blueprintGateEnabled && !reviewGateEnabled && !dailyReviewGateEnabled && !liveVerifyGateEnabled && !relayGateEnabled) {
    return {};
  }

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) return {};

  // 仅在模型正常无工具结束时介入
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};

  // 后台任务尚未全部空闲（等待派出的 worker / 子任务回报）时直接放行，绝不提前误唤醒并烧毁去重键
  if (payload.fullyIdle === false) return {};

  // 三重防死循环护栏（第 1、2 重：continuationActive 与 executionNum 严格等于 0，NaN 亦直接放行）
  if (payload.continuationActive) return {};
  if (Number(payload.executionNum ?? 0) !== 0) return {};

  const lastUserInput = String(payload.lastUserInput || '');

  // 排除一切非顶层子会话（例如 L2 worker 自行派生 helper 后汇报结束，严禁强迫 worker 自己开审改 LOOP 或接力）
  let cachedHierarchy = null;
  const getHierarchy = () => {
    if (!cachedHierarchy) {
      cachedHierarchy = getConversationHierarchy(conversationId, {
        appDataDir,
        resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
      });
    }
    return cachedHierarchy;
  };
  if (getHierarchy().self.isChild) return {};

  // 低配额收尾或 Swarm 5% 只收不发态下不再强行续跑审改或接力，避免与禁新派工冲突；BYOK 生效时自动豁免低配额跳过，完整保留 Stop 审改与实机验证门禁
  if (qg.quota.enabled) {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    if (!quota?.byok?.active && isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true })) {
      return {};
    }
  }

  // 查询本会话派出的 Swarm worker（已自动排除内置及运行期登记的自定义子代理）
  let cachedSwarmChildren = null;
  const getChildren = () => {
    if (!cachedSwarmChildren) {
      const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
      cachedSwarmChildren = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
    }
    return cachedSwarmChildren;
  };

  const silentActive = isSilentActive(now, { dataDir });
  let silentSkippedGate = false;

  // 门禁 0：活跃 5 段蓝图精准闭环门禁（若已绑定工程蓝图且当前 Phase 缺 review / verify / land 时优先精准提醒 1 次）
  if (blueprintGateEnabled) {
    const children = getChildren();
    if ((children.runningNonMonitorWorkers || []).length === 0) {
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
          evaluateBlueprintStopGate(payload, probeCtx, { getHierarchy })
        );
        if (probe?.result) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: probe.events?.[0]?.rule || 'stop_blueprint_incomplete',
            action: 'silent_skip',
            conversationId,
            target: probe.events?.[0]?.target || '蓝图闭环门禁',
            reason: '临时静默期内已跳过 Stop 蓝图闭环门禁'
          }, { dataDir });
          silentSkippedGate = true;
        }
      } else {
        const bpStop = evaluateBlueprintStopGate(payload, effectiveCtx, { getHierarchy });
        if (bpStop) return withStopDraftRetentionNotice(bpStop);
      }
    }
  }

  const delivery = !silentActive && blueprintGateEnabled &&
    !hasEscapeHatch(lastUserInput, '#skip-plan') &&
    !hasEscapeHatch(lastUserInput, '#skip-review') &&
    !hasEscapeHatch(lastUserInput, '#skip-verify') &&
    (getChildren().runningNonMonitorWorkers || []).length === 0
    ? inspectBlueprintDelivery(payload, effectiveCtx, 'stop') : null;
  if (delivery && !delivery.ok) {
    const key = conversationId + '::blueprintUnverified::' + delivery.message;
    if (!hasStateKey(key, { dataDir, now })) {
      markStateKey(key, {}, { dataDir, now });
      return withStopDraftRetentionNotice({ decision: 'continue', reason: '【天工验收未闭环】' + delivery.message + '。请核实在途状态和证据；确实阻塞则报 PARTIAL，不重复派工。' });
    }
  }

  // 门禁 1：Swarm 未审查防偷懒兜底（自动豁免已登记的纯调研 research 蓝图，或工程蓝图当前阶段 review 已明确 completed/skipped）
  if (!silentSkippedGate && reviewGateEnabled && !hasEscapeHatch(lastUserInput, '#skip-review')) {
    let exemptedByBlueprint = false;
    const wsHint = resolveWorkspaceHintFromPayload(payload);
    const bpBinding = getBlueprintBinding(conversationId, { dataDir, now });
    if (wsHint || bpBinding) {
      const bpPath = resolveBlueprintPath(conversationId, {
        workspaceRoot: wsHint,
        workspacePaths: payload?.workspacePaths,
        cwd: payload?.cwd,
        dataDir,
        now
      });
      const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
      const isTrackedBp = Boolean(
        bp && (bp.status === 'ready' || bp.status === 'executing' || bp.status === 'completed')
      );
      const belongsToSession = Boolean(
        isTrackedBp && (
          (bp.activeConversationId && bp.activeConversationId === conversationId) ||
          (!bp.activeConversationId && bpBinding?.blueprintPath === bpPath)
        )
      );
      if (belongsToSession) {
        if (bp.kind === 'research') {
          exemptedByBlueprint = true;
        } else if (bp.kind === 'engineering') {
          if (bp.status === 'completed') {
            // 仅当全部阶段均已明确完成或跳过 review 时才豁免，防止未审查强行 close 绕过门禁
            const phases = Array.isArray(bp.phases) ? bp.phases : [];
            if (
              phases.length > 0 &&
              phases.every((p) => {
                const st = p?.stages?.review?.status;
                return st === 'completed' || st === 'skipped';
              })
            ) {
              exemptedByBlueprint = true;
            }
          } else {
            const activePhases = getActiveBlueprintPhases(bp);
            const startedPhases = activePhases.filter((p) => {
              const st = p?.stages;
              const anySliceStarted = (st?.build?.waves || []).some((w) =>
                (w?.slices || []).some((s) => s.status !== 'pending')
              );
              return p.status === 'in_progress' || anySliceStarted || st?.build?.status !== 'pending' || st?.freeze?.status === 'completed';
            });
            const phasesToCheck = startedPhases.length > 0 ? startedPhases : (activePhases.length > 0 ? [activePhases[0]] : []);
            if (
              phasesToCheck.length > 0 &&
              phasesToCheck.every((p) => {
                const revStatus = p?.stages?.review?.status;
                return revStatus === 'completed' || revStatus === 'skipped';
              })
            ) {
              exemptedByBlueprint = true;
            }
          }
        }
      }
    }

    // 查询本会话派出的 Swarm worker（已自动排除内置及运行期登记的自定义子代理）
    const children = exemptedByBlueprint ? null : getChildren();
    if (
      children &&
      children.hasNonMonitorWorker &&
      children.runningNonMonitorWorkers.length === 0 &&
      !children.hasReviewForLatestBatch
    ) {
      // 三重防死循环护栏（第 3 重：按最新非审查实施 worker 批次锚定去重键，同一波只提醒 1 次，下阶段新派工可重新介入）
      const batchId = children.latestNonMonitorId || 'default';
      const dedupeKey = `${conversationId}::stopReviewGate::${batchId}`;
      if (!hasStateKey(dedupeKey, { dataDir, now })) {
        if (silentActive) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: 'stop_require_review_loop',
            action: 'silent_skip',
            conversationId,
            target: `Swarm (${children.allWorkers.length} workers, 0 reviewers)`,
            reason: '临时静默期内已跳过 Stop Swarm 审改闭环门禁'
          }, { dataDir });
          silentSkippedGate = true;
        } else {
          markStateKey(dedupeKey, { workers: children.allWorkers.length, batchId }, { dataDir, now });
          const reason = [
            '【天工审改闭环门禁】检测到本 Swarm 会话已派出实施 worker，但尚未派出独立代码审查员（名称含 review 或 audit）。',
            '请补充独立只读审查，按编号交原作者返修并独立复审；若本次确属纯调研或零代码改动，请向用户简要说明原因后即可正常结束（或在消息中附带 #skip-review）。'
          ].join('\n');

          appendEvent({
            ts: now,
            event: 'Stop',
            rule: 'stop_require_review_loop',
            action: 'continue',
            conversationId,
            target: `Swarm (${children.allWorkers.length} workers, 0 reviewers)`,
            reason: '检测到实施 worker 未经独立审查即拟收尾，已触发一次提醒'
          }, { dataDir });

          return withStopDraftRetentionNotice({
            decision: 'continue',
            reason
          });
        }
      }
    }
  }

  // 门禁 1.5：日常非 Swarm 中大型实质改动独立审查兜底（自动避让活跃 Swarm 会话与在途 worker）
  if (!silentSkippedGate && !delivery?.ok && dailyReviewGateEnabled) {
    const children = getChildren();
    if ((children.runningNonMonitorWorkers || []).length === 0) {
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
          evaluateDailyReviewStopGate(payload, probeCtx, { getHierarchy, getChildren })
        );
        if (probe?.result) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: probe.events?.[0]?.rule || 'stop_require_daily_review',
            action: 'silent_skip',
            conversationId,
            target: probe.events?.[0]?.target || '日常代码审查',
            reason: '临时静默期内已跳过 Stop 日常代码审查门禁'
          }, { dataDir });
          silentSkippedGate = true;
        }
      } else {
        const dailyReviewStop = evaluateDailyReviewStopGate(payload, effectiveCtx, { getHierarchy, getChildren });
        if (dailyReviewStop) return withStopDraftRetentionNotice(dailyReviewStop);
      }
    }
  }

  // 门禁 2：实机流程验证防偷懒兜底（修改实质源码后未运行或仅跑构建/单测时提醒 1 次；若有在途业务 worker 正在运行则避让）
  if (!silentSkippedGate && liveVerifyGateEnabled) {
    const children = getChildren();
    if ((children.runningNonMonitorWorkers || []).length === 0) {
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
          evaluateLiveVerificationStopGate(payload, probeCtx, { getHierarchy })
        );
        if (probe?.result) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: probe.events?.[0]?.rule || 'stop_require_live_verification',
            action: 'silent_skip',
            conversationId,
            target: probe.events?.[0]?.target || '实机流程验证',
            reason: '临时静默期内已跳过 Stop 实机流程验证门禁'
          }, { dataDir });
          silentSkippedGate = true;
        }
      } else {
        const liveStop = evaluateLiveVerificationStopGate(payload, effectiveCtx, { getHierarchy });
        if (liveStop) return withStopDraftRetentionNotice(liveStop);
      }
    }
  }

  // 门禁 3：长任务阶段接力防忘拉兜底（仅对显式绑定接力的会话生效；接力红线不受静默影响）
  if (relayGateEnabled) {
    const relayStop = evaluateRelayStopGate(payload, effectiveCtx, { getHierarchy });
    if (relayStop) return withStopDraftRetentionNotice(relayStop);
  }

  return {};
}
