/**
 * Quota Guard - PreInvocation 处理器
 * 覆盖：规则 8 冷启动熔断闸 + 规则 9 Gemini 双档低配额自动收尾 + 按需配置注入（Swarm 配表 / 非默认开关覆写）+ 规则 10 Swarm plan.json 漂移提醒 + 规则 11 长任务阶段接力换棒提醒
 *
 * Phase 0 实测确认：
 * - 首轮调用的 payload.invocationNum 为 0（0-based），后续工具循环中为 1, 2...
 * - 注入 systemMessage 时严禁携带 metadata 字段，防止客户端异常
 * - 明确不做上下文水位线提醒（遵循决议 D5）
 */

import {
  estimateColdStartCostUsd,
  isDifferentNormalizedModel,
  isThirdPartyModel
} from '../../core/models.mjs';
import {
  getConversationHierarchy,
  isAutomationHookPayload,
  readLatestGeneration,
  readQuotaSamples
} from '../../core/antigravity-db.mjs';
import { resolveWorkspaceHintFromPayload } from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { appendPendingSignal } from '../../core/friction-log.mjs';
import { engineeringOwnership } from './engineering-ownership.mjs';
import { getStateKey, hasStateKey, markStateKey } from '../../core/state.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import {
  buildAutomationWindDownMessage,
  buildChildBrakeMessage,
  buildHardWindDownMessage,
  buildSwarmSoftFreezeMessage,
  formatShortModelDisplay,
  getCustomSubagentTypes,
  hasActiveHardWindDown,
  hasActiveSoftFreeze,
  hasEscapeHatch,
  isSilentActive,
  resolveEffectiveHookCtx,
  resolvePolicyWorkspaceRoot,
  runWithSilentProbeDataDir,
  shouldUseMultiAgentQuotaThresholds
} from './helpers.mjs';
import { evaluateSwarmPlanDriftReminder } from './swarm-plan-drift.mjs';
import { evaluateRelayPreInvocation } from './relay-guard.mjs';
import { evaluateOnDemandConfigInject } from './on-demand-inject.mjs';
import { evaluateMemoryDeliveryPreInvocation } from './memory-delivery.mjs';

export function handlePreInvocation(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  const crd = settings?.modules?.catRideDragon;
  const dragonAutoInject = Boolean(crd?.enabled && crd?.autoInjectEnabled);
  if (!settings?.enabled || (!qg?.enabled && !dragonAutoInject)) return {};

  const conversationId = String(payload.conversationId || '');
  const lastUserInput = String(payload.lastUserInput || '');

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

  if (!qg?.enabled) {
    if (isSilentActive(now, { dataDir })) return {};
    const onDemandResult = evaluateOnDemandConfigInject(payload, effectiveCtx, { getHierarchy, quotaSnapshot: null });
    if (Array.isArray(onDemandResult?.injectSteps) && onDemandResult.injectSteps.length > 0) {
      return { injectSteps: onDemandResult.injectSteps };
    }
    return {};
  }

  // C6 确定性摩擦信号：用户输入 #memory-stale 时记录 user_correction（仅首轮 invocationNum===0 且顶层主会话触发，受 evolution 开关控制，全程 Fail-Open）
  try {
    const evo = qg?.evolution;
    if (
      Number(payload.invocationNum ?? 0) === 0 &&
      evo?.enabled &&
      evo?.frictionCollectionEnabled &&
      hasEscapeHatch(lastUserInput, '#memory-stale') &&
      !getHierarchy().self.isChild
    ) {
      const wsRoot = effectiveCtx.workspaceRoot ||
        resolvePolicyWorkspaceRoot(payload) ||
        resolveWorkspaceHintFromPayload(payload);
      let wsHash = '';
      if (wsRoot) {
        try {
          wsHash = workspaceHash(wsRoot, { requireExists: false });
        } catch {
          wsHash = '';
        }
      }
      appendPendingSignal({
        type: 'user_correction',
        signalType: 'user_correction',
        conversationId,
        workspaceHash: wsHash,
        target: '#memory-stale',
        fingerprint: 'memory_stale',
        payload: { tag: '#memory-stale' },
        ts: now
      }, { dataDir });
    }
  } catch {
    // 摩擦信号追加失败绝不阻断 PreInvocation 主流程
  }

  const earlyInjectSteps = [];
  if (conversationId && qg.sessionRelay?.enabled) {
    const ownership = engineeringOwnership(payload, effectiveCtx, true);
    const late = getStateKey(conversationId + '::lateWriteNotice', effectiveCtx);
    if (ownership.role === 'pending') earlyInjectSteps.push(ctx.prepareSystemMessage(ownership.message));
    if (ownership.role === 'retired' && !ownership.newTurn) earlyInjectSteps.push(ctx.prepareSystemMessage('本工程已交出调度权。仅告知接班结果，不重做审查或重派。'));
    if (late?.reason && !hasStateKey(conversationId + '::lateWriteSeen::' + late.at, effectiveCtx)) {
      earlyInjectSteps.push(ctx.prepareSystemMessage(late.reason));
      markStateKey(conversationId + '::lateWriteSeen::' + late.at, { seen: true }, effectiveCtx);
    }
  }

  // 规则 8：冷启动分治熔断/提醒闸（严格仅在 invocationNum === 0 且顶层主会话触发；子会话豁免防切模型/收口死锁）
  if (
    payload.invocationNum === 0 &&
    qg.cacheProtection.coldStartBreakerEnabled &&
    !hasEscapeHatch(lastUserInput, '#force') &&
    conversationId
  ) {
    const latestGen = readLatestGeneration(conversationId, {
      appDataDir,
      targetModel: payload.modelName
    });
    if (latestGen && latestGen.ctxTokens >= qg.cacheProtection.coldStartMinCtxTokens) {
      const idleMinutes = latestGen.lastRequestMs
        ? (now - latestGen.lastRequestMs) / 60000
        : 0;
      const isGlobalIdleExpired = idleMinutes > qg.cacheProtection.coldStartIdleMinutes;
      const allow3pModelChange = isThirdPartyModel(String(payload.modelName || '')) &&
        hasEscapeHatch(lastUserInput, '#allow-3p');
      const isDiffFromLatest = !allow3pModelChange &&
        isDifferentNormalizedModel(latestGen.modelName, payload.modelName);

      const triggers = [];
      let eventTag = '';

      if (!isDiffFromLatest) {
        if (isGlobalIdleExpired) {
          triggers.push(`距上次请求已闲置 ${Math.round(idleMinutes)} 分钟（超过 ${qg.cacheProtection.coldStartIdleMinutes} 分钟缓存过期线）`);
          eventTag = `闲置 ${Math.round(idleMinutes)}m`;
        }
      } else if (latestGen.targetModelSeen === true) {
        const targetIdleMinutes = latestGen.targetModelLastRequestMs
          ? (now - latestGen.targetModelLastRequestMs) / 60000
          : Infinity;
        if (targetIdleMinutes > qg.cacheProtection.coldStartIdleMinutes) {
          const idleDesc = Number.isFinite(targetIdleMinutes)
            ? `已闲置 ${Math.round(targetIdleMinutes)} 分钟（超过 ${qg.cacheProtection.coldStartIdleMinutes} 分钟缓存过期线）`
            : '上次预热时间未知（保守按缓存过期拦截）';
          triggers.push(`目标模型 ${formatShortModelDisplay(payload.modelName)} 距上次在本会话预热${idleDesc}`);
          eventTag = Number.isFinite(targetIdleMinutes)
            ? `目标模型闲置 ${Math.round(targetIdleMinutes)}m`
            : '目标模型过期';
        }
      } else {
        if (isGlobalIdleExpired) {
          triggers.push(`距上次请求已闲置 ${Math.round(idleMinutes)} 分钟（超过 ${qg.cacheProtection.coldStartIdleMinutes} 分钟缓存过期线）`);
        }
        triggers.push(`模型变更（上次 ${formatShortModelDisplay(latestGen.modelName)} → 首次切入 ${formatShortModelDisplay(payload.modelName)}，将触发全量冷启动）`);
        eventTag = '模型变更';
      }

      if (triggers.length > 0) {
        const hierarchy = getHierarchy();
        const isAutomation = Boolean(hierarchy.self.isAutomation || isAutomationHookPayload(payload));
        const exemptAutomation = qg.cacheProtection.exemptAutomationColdStart !== false && isAutomation;
        // 非顶层子会话（Swarm worker / 子代理 / 工作流子智能体）无法由用户输入 #force；
        // 定时自动化「同会话续跑」同样处于无人值守模式，开启豁免时避免误拦截阻断周期任务
        if (!hierarchy.self.isChild && !exemptAutomation) {
          const cp = qg.cacheProtection || {};
          const modelSwitchAction = cp.coldStartModelSwitchAction === 'warn' ? 'warn' : 'terminate';
          const idleAction = (cp.coldStartIdleAction === 'terminate' || cp.coldStartIdleAction === 'off')
            ? cp.coldStartIdleAction
            : 'warn';
          const hasModelChange = isDiffFromLatest;
          const idleOnly = !hasModelChange && isGlobalIdleExpired;
          const action = hasModelChange ? modelSwitchAction : idleAction;

          const cost = estimateColdStartCostUsd(
            latestGen.ctxTokens,
            payload.modelName || latestGen.modelName
          );
          const ctxK = Math.round(latestGen.ctxTokens / 1000);
          const targetSummary = `${ctxK}K ctx (${eventTag})`;
          const reasonSummary = triggers.join('；');

          if (action === 'terminate') {
            const userMessage = [
              '【天工冷启动熔断】已拦截本次模型 API 调用，防止大上下文缓存失效触发 20 倍未命中输入计费：',
              `- 当前上下文体积：约 ${ctxK}K tokens`,
              `- 触发原因：${reasonSummary}`,
              `- 预计本次冷启动输入费用：约 $${cost.uncachedUsd.toFixed(2)}（较热缓存单次多花约 $${cost.extraWasteUsd.toFixed(2)}）`,
              '建议：开新会话并读取 .tiangong/execution-board.md 续做；如确认必须在当前会话强行继续，请在消息中添加 #force 重发。'
            ].join('\n');

            appendEvent({
              ts: now,
              event: 'PreInvocation',
              rule: hasModelChange ? 'cold_start_model_switch' : 'cold_start_idle_terminate',
              action: 'terminate',
              conversationId,
              target: targetSummary,
              reason: reasonSummary,
              estimatedSavedUsd: cost.extraWasteUsd
            }, { dataDir });

            return {
              terminationBehavior: 'terminate',
              injectSteps: [
                {
                  errorMessage: { userMessage }
                }
              ]
            };
          }

          if (action === 'warn') {
            const requestedModel = String(payload.modelName || '');
            const reqTsKey = latestGen.lastRequestMs ?? 0;
            const warnDedupeKey = hasModelChange
              ? `${conversationId}::coldModelWarn::${reqTsKey}::${requestedModel}`
              : `${conversationId}::coldIdleWarn::${reqTsKey}`;

            if (!hasStateKey(warnDedupeKey, { dataDir, now })) {
              markStateKey(warnDedupeKey, {
                kind: hasModelChange ? 'model_switch' : (idleOnly ? 'idle' : 'cold_start'),
                ctxTokens: latestGen.ctxTokens,
                requestedModel
              }, { dataDir, now });

              const warnMessage = [
                '【天工冷启动提醒】检测到热缓存可能已失效，本次调用将触发 20 倍未命中输入计费（本次不中断，仅提示）：',
                `- 当前上下文体积：约 ${ctxK}K tokens`,
                `- 触发原因：${reasonSummary}`,
                `- 预计本次冷启动输入费用：约 $${cost.uncachedUsd.toFixed(2)}（较热缓存单次多花约 $${cost.extraWasteUsd.toFixed(2)}）`,
                '建议：尽快收口当前步骤，开新会话并读取 .tiangong/execution-board.md 续做。'
              ].join('\n');

              earlyInjectSteps.push({
                systemMessage: { systemMessage: warnMessage }
              });

              appendEvent({
                ts: now,
                event: 'PreInvocation',
                rule: hasModelChange ? 'cold_start_model_switch' : 'cold_start_idle_warn',
                action: 'warn',
                conversationId,
                target: targetSummary,
                reason: reasonSummary,
                estimatedSavedUsd: 0
              }, { dataDir });
            }
          } else if (action === 'off') {
            appendEvent({
              ts: now,
              event: 'PreInvocation',
              rule: 'cold_start_disabled',
              action: 'allow',
              conversationId,
              target: targetSummary,
              reason: reasonSummary,
              estimatedSavedUsd: 0
            }, { dataDir });
          }
        }
      }
    }
  }

  // 规则 9：Gemini 双档低配额自动收尾（严格单周期去重，无 metadata 纯 systemMessage 注入）
  let inQuotaWindDown = false;
  let quotaSnapshot = null;
  if (
    qg.quota.enabled &&
    !hasEscapeHatch(lastUserInput, '#continue') &&
    conversationId
  ) {
    quotaSnapshot = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    const quota = quotaSnapshot;

    // 个人 Gemini API Key（BYOK）生效的本地会话自动豁免订阅低配额收尾，规则 8/10/11 保持启用
    const isByokExempt = Boolean(quota?.byok?.active) && !isThirdPartyModel(String(payload.modelName || ''));
    const hasFresh5h = !isByokExempt && Boolean(quota.fiveHour?.fresh);
    const hasFreshWeekly = !isByokExempt && Boolean(quota.weekly?.fresh);
    if (hasFresh5h || hasFreshWeekly) {
      const hierarchy = getHierarchy();
      const isChild = hierarchy.self.isChild;
      const isMonitor = Boolean(hierarchy.self.isMonitor);
      const isNarrator = Boolean(hierarchy.self.isNarrator);
      if ((isMonitor || isNarrator) && !hierarchy.treeHasActiveSwarm && !hierarchy.hasActiveMultiAgent) {
        return {};
      }
      const isSwarm = (hierarchy.activeNonMonitorSwarmWorkers || []).length > 0;
      const hasActiveSubagents = hierarchy.activeSubagents.length > 0;
      const useMultiAgentThresholds = shouldUseMultiAgentQuotaThresholds(hierarchy);

      const hard5hThreshold = useMultiAgentThresholds
        ? qg.quota.swarm5hHardWindDownPct
        : qg.quota.singleSession5hWindDownPct;

      const hit5hHard = Boolean(hasFresh5h && quota.fiveHour.remainingPct <= hard5hThreshold);
      const hitWeeklyHard = Boolean(hasFreshWeekly && quota.weekly.remainingPct <= qg.quota.weeklyWindDownPct);

      if (hit5hHard || hitWeeklyHard) {
        inQuotaWindDown = true;
        const fiveHourResetTimeMs = hit5hHard ? Number(quota.fiveHour?.resetTimeMs || 0) : 0;
        const weeklyResetTimeMs = hitWeeklyHard ? Number(quota.weekly?.resetTimeMs || 0) : 0;
        const resetTimeMs = Math.max(fiveHourResetTimeMs, weeklyResetTimeMs) || 'unknown';
        const dedupeKey = `${conversationId}::${resetTimeMs}::hard`;

        // 同时检查同周期内是否已由另一配额窗口（5h 或周限额）触发过且尚未恢复的强收尾，避免重复注入
        if (
          !hasStateKey(dedupeKey, { dataDir, now }) &&
          !hasActiveHardWindDown(conversationId, quota, {
            dataDir,
            now,
            fiveHourThreshold: hard5hThreshold,
            weeklyThreshold: qg.quota.weeklyWindDownPct
          })
        ) {
          const reasons = [];
          if (hit5hHard) reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（已触达强收尾线 ≤ ${hard5hThreshold}%）`);
          if (hitWeeklyHard) reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（已触达强收尾线 ≤ ${qg.quota.weeklyWindDownPct}%）`);

          markStateKey(dedupeKey, {
            mode: 'hard',
            isSwarm,
            isChild,
            trigger5h: hit5hHard,
            triggerWeekly: hitWeeklyHard,
            fiveHourResetTimeMs,
            weeklyResetTimeMs,
            resetTimeMs
          }, { dataDir, now });
          markStateKey(`${conversationId}::windDownHard`, {
            mode: 'hard',
            trigger5h: hit5hHard,
            triggerWeekly: hitWeeklyHard,
            fiveHourResetTimeMs,
            weeklyResetTimeMs,
            resetTimeMs
          }, { dataDir, now });

          const isAutomation = Boolean(hierarchy.self.isAutomation || isAutomationHookPayload(payload));
          const text = isChild
            ? buildChildBrakeMessage({
                kind: hierarchy.self.kind,
                isReadOnlyOrSandboxed: hierarchy.self.isReadOnlyOrSandboxed,
                isMonitor,
                isNarrator,
                reasons,
                isSoftFreeze: false
              })
            : (isAutomation
                ? buildAutomationWindDownMessage({ reasons })
                : buildHardWindDownMessage({ isSwarm, hasActiveSubagents, reasons }));

          const ruleName = isChild ? 'quota_child_brake' : 'quota_hard_wind_down';
          const targetLabel = isChild
            ? (isMonitor
                ? 'monitor 静默保护'
                : (isNarrator
                    ? 'narrator 静默保护'
                    : (hierarchy.self.kind === 'swarm_worker' ? 'Swarm worker 紧急刹车' : '子代理紧急刹车')))
            : (isAutomation
                ? '定时自动化强收尾'
                : (isSwarm ? 'Swarm 强收尾' : (hasActiveSubagents ? '多子代理强收尾' : '单会话强收尾')));

          appendEvent({
            ts: now,
            event: 'PreInvocation',
            rule: ruleName,
            action: 'inject',
            conversationId,
            target: targetLabel,
            reason: reasons.join('，')
          }, { dataDir });

          return {
            injectSteps: [
              ...earlyInjectSteps,
              {
                systemMessage: { systemMessage: text }
              }
            ]
          };
        }
        return earlyInjectSteps.length > 0 ? { injectSteps: earlyInjectSteps } : {};
      }

      const hit5hSoft = Boolean(
        useMultiAgentThresholds &&
        hasFresh5h &&
        quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct
      );
      const hitWeeklySoft = Boolean(
        useMultiAgentThresholds &&
        hasFreshWeekly &&
        quota.weekly.remainingPct <= qg.quota.weeklySoftFreezePct
      );
      if (hit5hSoft || hitWeeklySoft) {
        inQuotaWindDown = true;
        const fiveHourResetTimeMs = hit5hSoft ? Number(quota.fiveHour?.resetTimeMs || 0) : 0;
        const weeklyResetTimeMs = hitWeeklySoft ? Number(quota.weekly?.resetTimeMs || 0) : 0;
        const resetTimeMs = Math.max(fiveHourResetTimeMs, weeklyResetTimeMs) || 'unknown';
        const dedupeKey = `${conversationId}::${resetTimeMs}::soft`;

        if (
          !hasStateKey(dedupeKey, { dataDir, now }) &&
          !hasActiveSoftFreeze(conversationId, quota, {
            dataDir,
            now,
            fiveHourThreshold: qg.quota.swarm5hSoftFreezePct,
            weeklyThreshold: qg.quota.weeklySoftFreezePct
          }) &&
          !hasActiveHardWindDown(conversationId, quota, {
            dataDir,
            now,
            fiveHourThreshold: hard5hThreshold,
            weeklyThreshold: qg.quota.weeklyWindDownPct
          })
        ) {
          markStateKey(dedupeKey, {
            mode: 'soft',
            isSwarm,
            isChild,
            trigger5h: hit5hSoft,
            triggerWeekly: hitWeeklySoft,
            fiveHourResetTimeMs,
            weeklyResetTimeMs,
            resetTimeMs
          }, { dataDir, now });
          markStateKey(`${conversationId}::windDownSoft`, {
            mode: 'soft',
            trigger5h: hit5hSoft,
            triggerWeekly: hitWeeklySoft,
            fiveHourResetTimeMs,
            weeklyResetTimeMs,
            resetTimeMs
          }, { dataDir, now });
          const reasons = [];
          if (hit5hSoft) {
            reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（已触达多代理只收不发软冻结线 ≤ ${qg.quota.swarm5hSoftFreezePct}%）`);
          }
          if (hitWeeklySoft) {
            reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（已触达多代理只收不发软冻结线 ≤ ${qg.quota.weeklySoftFreezePct}%）`);
          }
          const text = isChild
            ? buildChildBrakeMessage({
                kind: hierarchy.self.kind,
                isReadOnlyOrSandboxed: hierarchy.self.isReadOnlyOrSandboxed,
                isMonitor,
                isNarrator,
                reasons,
                isSoftFreeze: true
              })
            : buildSwarmSoftFreezeMessage({ reasons, hasActiveSubagents });
          appendEvent({
            ts: now,
            event: 'PreInvocation',
            rule: isChild ? 'quota_child_soft_brake' : 'quota_swarm_soft_freeze',
            action: 'inject',
            conversationId,
            target: isChild
              ? (isMonitor
                  ? 'monitor 预警静默'
                  : (isNarrator
                      ? 'narrator 预警静默'
                      : (hierarchy.self.kind === 'swarm_worker' ? 'Swarm worker 预警刹车' : '子代理预警刹车')))
              : (isSwarm ? 'Swarm 只收不发' : '多子代理只收不发'),
            reason: reasons.join('，')
          }, { dataDir });

          return {
            injectSteps: [
              ...earlyInjectSteps,
              {
                systemMessage: { systemMessage: text }
              }
            ]
          };
        }
      }
    }
  }

  // 非低配额收尾态：按需配置注入（Swarm 配表 / 非默认开关覆写）+ 规则 10（plan 漂移）+ 规则 11（阶段接力）+ 记忆送达（开局补注与情境提醒）
  const injectSteps = [...earlyInjectSteps];
  if (!inQuotaWindDown) {
    if (isSilentActive(now, { dataDir })) {
      const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) => {
        const od = evaluateOnDemandConfigInject(payload, { ...probeCtx, dryRun: true }, { getHierarchy, quotaSnapshot });
        const dr = evaluateSwarmPlanDriftReminder(payload, probeCtx, { getHierarchy });
        return {
          hasOd: Array.isArray(od?.injectSteps) && od.injectSteps.length > 0,
          hasDr: Array.isArray(dr?.injectSteps) && dr.injectSteps.length > 0
        };
      });
      if (probe?.result?.hasOd || probe?.result?.hasDr) {
        appendEvent({
          ts: now,
          event: 'PreInvocation',
          rule: probe.result.hasOd ? 'on_demand_inject' : (probe.events?.[0]?.rule || 'swarm_plan_drift_remind'),
          action: 'silent_skip',
          conversationId,
          target: probe.result.hasOd && probe.result.hasDr
            ? '按需配置注入 + 计划漂移提醒'
            : (probe.result.hasOd ? '按需配置注入' : 'Swarm plan.json 漂移提醒'),
          reason: '临时静默期内已跳过按需注入与计划漂移提示'
        }, { dataDir });
      }
    } else {
      const onDemandResult = evaluateOnDemandConfigInject(payload, effectiveCtx, { getHierarchy, quotaSnapshot });
      if (Array.isArray(onDemandResult?.injectSteps)) {
        injectSteps.push(...onDemandResult.injectSteps);
      }

      const driftResult = evaluateSwarmPlanDriftReminder(payload, effectiveCtx, { getHierarchy });
      if (Array.isArray(driftResult?.injectSteps)) {
        injectSteps.push(...driftResult.injectSteps);
      }
    }

    const relayResult = evaluateRelayPreInvocation(payload, effectiveCtx, { getHierarchy });
    if (Array.isArray(relayResult?.injectSteps)) {
      injectSteps.push(...relayResult.injectSteps);
    }

    const deliveryResult = evaluateMemoryDeliveryPreInvocation(payload, effectiveCtx, { getHierarchy });
    if (Array.isArray(deliveryResult?.injectSteps)) {
      injectSteps.push(...deliveryResult.injectSteps);
    }
  }

  if (injectSteps.length > 0) {
    return { injectSteps };
  }

  return {};
}
