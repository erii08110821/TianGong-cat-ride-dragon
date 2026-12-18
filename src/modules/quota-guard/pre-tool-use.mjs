/**
 * Quota Guard - PreToolUse 处理器（覆盖规则 1 - 7 及 invoke_subagent 降档；放行后接记忆送达：派工补注、命令与行为条件提醒）
 * Phase 0 实测确认：
 * - swarm: toolCall.name === "swarm"，args 为小写键（action / name / model / brief）
 * - invoke_subagent: toolCall.name === "invoke_subagent"，args 为大驼峰键（TypeName / Role / Prompt / Model）
 */

import {
  classifyLightweightModel,
  estimateColdStartCostUsd,
  estimateLightweightRouteSavedUsd,
  isSameNormalizedModel,
  isThirdPartyModel,
  normalizeModelId
} from '../../core/models.mjs';
import { redactCredentialText, redactCredentialsDeep } from '../../core/privacy-redact.mjs';
import {
  getConversationHierarchy,
  getSwarmChildren,
  isSwarmSystemRoleName,
  MONITOR_NAME_REGEX,
  READ_ONLY_OR_SANDBOX_SUBAGENTS,
  readLatestGeneration,
  readQuotaSamples,
  resolveSwarmTargetMember
} from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import { recordLightweightRoute } from '../../core/routing-stats.mjs';
import { readingForMember } from '../../core/engineering-brief.mjs';
import { engineeringToolRestriction, currentEngineering } from './engineering-ownership.mjs';
import { inspectBlueprintDelivery } from '../../core/blueprint.mjs';
import { evaluateBlueprintPreToolSpawnGate, evaluateCoordinatorWriteLock } from './blueprint-guard.mjs';
import { evaluateDailyReviewCommitGate, isGitCommitCommand } from './daily-review-guard.mjs';
import { evaluateRelayPreToolSpawnGate } from './relay-guard.mjs';
import { evaluateRepoHygieneCommitGate } from './repo-hygiene-guard.mjs';
import { evaluateSafetyFence } from './safety-fence.mjs';
import {
  buildThirdPartyWindDownReason,
  formatRoleTableText,
  formatShortModelDisplay,
  getCustomSubagentTypes,
  hasEscapeHatch,
  inferRoleMatchByName,
  isSilentActive,
  recordCustomSubagentType,
  resolveEffectiveHookCtx,
  runWithSilentProbeDataDir,
  shouldUseMultiAgentQuotaThresholds
} from './helpers.mjs';
import { applyMemoryDeliveryPreToolUse } from './memory-delivery.mjs';
import {
  evaluateDragonCoordinatorLockGate,
  evaluateDragonPendingGate
} from '../cat-ride-dragon/guard.mjs';

function resolveSwarmAddCount(args) {
  if (Array.isArray(args?.tasks) && args.tasks.length > 0) {
    return Math.min(50, args.tasks.length);
  }
  const n = Number(args?.n);
  if (Number.isFinite(n) && n >= 1) {
    return Math.min(50, Math.floor(n));
  }
  return 1;
}

/**
 * 放行轻量模型（Hydrogen / Flash）时独立累计正反馈分流统计（绝不写入 events.jsonl 污染拦截明细）
 */
function trackLightweightPass(effectiveModel, { tool, count = 1, isMonitor = false }, { dataDir, now }) {
  const family = classifyLightweightModel(effectiveModel);
  if (!family) return;
  const estimatedSavedUsd = estimateLightweightRouteSavedUsd(family, {
    source: tool === 'swarmAdd' ? 'swarm_add' : 'invoke_subagent',
    count,
    isMonitor
  });
  recordLightweightRoute({
    family,
    tool,
    count,
    estimatedSavedUsd,
    now
  }, { dataDir });
}

function handleSwarmModelSwitch(payload, args, ctx) {
  const { settings, dataDir, appDataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const targetModel = String(args.model || '').trim();
  const explicitName = String(args.name || '').trim();
  const lastUserInput = String(payload.lastUserInput || '');

  // 规则 1：禁 3P 池并引导安全自动收尾
  if (
    qg.quota.blockThirdPartyPool &&
    targetModel &&
    isThirdPartyModel(targetModel) &&
    !hasEscapeHatch(lastUserInput, '#allow-3p')
  ) {
    const targetLabel = explicitName || 'coordinator';
    const reason = buildThirdPartyWindDownReason(targetModel);
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_3p_model_switch',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.model(${targetLabel} -> ${targetModel})`,
      reason: `拦截切换至 3P 模型 ${targetModel}，已引导安全收尾`
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 解析目标成员的真实会话 ID 与 agentName（支持 worker 切自身、切二级 helper、以及 monitor 省略 name 切自身）
  const needMemberLookup = Boolean(targetModel) && (
    qg.modelRouting.enforceMonitorModel ||
    qg.cacheProtection.blockDuplicateSameModelSwitch ||
    qg.cacheProtection.blockLargeCtxModelSwitch
  );
  if (!needMemberLookup) return {};

  const targetInfo = resolveSwarmTargetMember(
    payload.conversationId,
    explicitName,
    {
      appDataDir,
      resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
    }
  );
  const targetMember = explicitName || targetInfo.agentName || 'coordinator';

  // 系统角色（monitor 看门狗 / narrator 叙事观察员）锁定：禁止通过 swarm.model 切往非配置轻量模型（覆盖省略 name 切自己）
  if (
    qg.modelRouting.enforceMonitorModel &&
    targetModel &&
    (isSwarmSystemRoleName(targetMember) || isSwarmSystemRoleName(targetInfo.agentName))
  ) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(targetModel, targetMonitorModel)) {
      const isMonitorTarget = MONITOR_NAME_REGEX.test(targetMember) || MONITOR_NAME_REGEX.test(targetInfo.agentName);
      const reason = isMonitorTarget
        ? `【天工 monitor 模型锁定】已拦截将看门狗 "${targetMember}" 切换为 "${targetModel}"，当前配置锁定为 ${targetMonitorModel}（可在天工设置面板修改）。`
        : `【天工系统角色模型锁定】已拦截将叙事观察员 "${targetMember}" 切换为 "${targetModel}"，当前配置锁定为 ${targetMonitorModel}（可在天工设置面板修改）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'deny',
        conversationId: payload.conversationId,
        target: `swarm.model(${targetMember} -> ${targetModel})`,
        reason: `拦截将 ${isMonitorTarget ? 'monitor' : 'narrator'} 切换为非锁定模型 ${targetModel}`
      }, { dataDir });
      return { decision: 'deny', reason };
    }
  }

  // 解析目标会话的真实运行状态（用于规则 2 与规则 3）
  const needDbCheck = targetModel && (
    qg.cacheProtection.blockDuplicateSameModelSwitch ||
    qg.cacheProtection.blockLargeCtxModelSwitch
  );
  if (!needDbCheck) return {};

  const targetConvId = targetInfo.conversationId;
  const latestGen = targetConvId ? readLatestGeneration(targetConvId, { appDataDir }) : null;
  if (!latestGen) return {};

  // 规则 2：防同模型二次清缓存（swarm status 花名册重启滞后陷阱）
  if (
    qg.cacheProtection.blockDuplicateSameModelSwitch &&
    isSameNormalizedModel(latestGen.modelName, targetModel)
  ) {
    const cost = estimateColdStartCostUsd(latestGen.ctxTokens, targetModel);
    const ctxK = Math.round((latestGen.ctxTokens || 0) / 1000);
    const reason = [
      `【天工防二次清缓存】目标成员 "${targetMember}" 实际运行模型已是 ${formatShortModelDisplay(targetModel)}（${latestGen.normalizedModel}），无需重复调用 swarm(action="model")。`,
      `提示：客户端重启后 swarm status 花名册可能滞留旧模型名，重复切同模型会瞬间清空提示词缓存（当前约 ${ctxK}K tokens，预计避免白烧约 $${cost.extraWasteUsd.toFixed(2)}）。`
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_duplicate_same_model_switch',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `${targetMember} (${latestGen.normalizedModel})`,
      reason: `拦截重复切同模型（约 ${ctxK}K ctx）`,
      estimatedSavedUsd: cost.extraWasteUsd
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 规则 3：防大上下文原地切模型（用户附带 #force，或 3P 目标且已附带 #allow-3p 时放行）
  const bypassLargeCtx = hasEscapeHatch(lastUserInput, '#force') ||
    (isThirdPartyModel(targetModel) && hasEscapeHatch(lastUserInput, '#allow-3p'));
  if (
    qg.cacheProtection.blockLargeCtxModelSwitch &&
    !bypassLargeCtx &&
    latestGen.ctxTokens >= qg.cacheProtection.largeCtxSwitchThresholdTokens
  ) {
    const decision = qg.cacheProtection.largeCtxSwitchAction === 'force_ask' ? 'force_ask' : 'deny';
    const cost = estimateColdStartCostUsd(latestGen.ctxTokens, targetModel);
    const ctxK = Math.round(latestGen.ctxTokens / 1000);
    const thresholdK = Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000);
    const reason = [
      `【天工大上下文切模型保护】成员 "${targetMember}" 当前上下文已达 ${ctxK}K tokens（阈值 ≥ ${thresholdK}K），原地切换至 ${targetModel} 会导致提示词缓存失效并触发 20 倍未命中输入计费（预计单次多花约 $${cost.extraWasteUsd.toFixed(2)}）。`,
      '建议改走「当前任务收口落盘提交 -> kill 退役旧 worker -> add 启动干净新 worker」路径（如确需原地强切请在消息中加入 #force）。'
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_large_ctx_model_switch',
      action: decision,
      conversationId: payload.conversationId,
      target: `${targetMember} (${ctxK}K -> ${targetModel})`,
      reason: `拦截 ≥${thresholdK}K 原地切模型（当前 ${ctxK}K）`,
      estimatedSavedUsd: cost.extraWasteUsd
    }, { dataDir });
    return { decision, reason };
  }

  return {};
}

/**
 * 统一的低配额禁新派门禁（覆盖 swarm.add、invoke_subagent 与 run_workflow）
 */
function checkLowQuotaSpawnBlock(
  payload,
  ctx,
  { ruleName, actionDesc, targetLabel, forceMultiAgentThreshold = false }
) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const lastUserInput = String(payload.lastUserInput || '');
  ctx.quotaSnapshot = null;
  if (!qg.quota.enabled || hasEscapeHatch(lastUserInput, '#continue')) return null;

  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  ctx.quotaSnapshot = quota;
  // 个人 Gemini API Key（BYOK）生效时豁免订阅低配额禁新派拦截，规则 1-7 与防切 3P 仍完整生效
  if (quota?.byok?.active) return null;
  if (!quota.fiveHour?.fresh && !quota.weekly?.fresh) return null;

  const hierarchy = getConversationHierarchy(payload.conversationId, {
    appDataDir,
    resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
  });
  const useMultiAgentThresholds = forceMultiAgentThreshold || shouldUseMultiAgentQuotaThresholds(hierarchy);

  const hard5hThreshold = useMultiAgentThresholds
    ? qg.quota.swarm5hHardWindDownPct
    : qg.quota.singleSession5hWindDownPct;

  const hit5hHard = Boolean(
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= hard5hThreshold
  );
  const hitWeeklyHard = Boolean(
    quota.weekly?.fresh &&
    quota.weekly.remainingPct <= qg.quota.weeklyWindDownPct
  );
  const hit5hSoft = Boolean(
    useMultiAgentThresholds &&
    !hit5hHard &&
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct
  );
  const hitWeeklySoft = Boolean(
    useMultiAgentThresholds &&
    !hitWeeklyHard &&
    quota.weekly?.fresh &&
    quota.weekly.remainingPct <= qg.quota.weeklySoftFreezePct
  );

  if (!hit5hHard && !hitWeeklyHard && !hit5hSoft && !hitWeeklySoft) return null;

  const reasons = [];
  if (hit5hHard) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（强收尾线 ≤ ${hard5hThreshold}%）`);
  } else if (hit5hSoft) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（只收不发软冻结线 ≤ ${qg.quota.swarm5hSoftFreezePct}%）`);
  }
  if (hitWeeklyHard) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（强收尾线 ≤ ${qg.quota.weeklyWindDownPct}%）`);
  } else if (hitWeeklySoft) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（只收不发软冻结线 ≤ ${qg.quota.weeklySoftFreezePct}%）`);
  }

  const isHard = hit5hHard || hitWeeklyHard;
  const stageTag = isHard ? '强收尾' : '只收不发';
  const headline = isHard
    ? `【天工低配额强收尾·禁新派】当前已触达低配额强收尾线（${reasons.join('，')}），禁止调用 ${actionDesc}。`
    : `【天工低配额只收不发】当前已进入低配额软冻结保护区（${reasons.join('，')}），禁止调用 ${actionDesc}。`;

  const nextStep = hierarchy.self.isChild
    ? '当前为子会话：请立即停止派生下级，收口当前最小原子成果并回报顶层主会话，由主会话统一汇总交接（如用户明确要求继续，请在消息中加入 #continue）。'
    : '请由主会话统一通知在途 worker/子代理完成当前最小原子步骤并回报，核对各工作区 git status 后安全收尾并生成新会话提示词（如用户明确要求继续，请在消息中加入 #continue）。';

  const reason = [headline, nextStep].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: ruleName,
    action: 'deny',
    conversationId: payload.conversationId,
    target: targetLabel,
    reason: `低配额禁新派（${stageTag}）：${reasons.join('，')}`
  }, { dataDir });

  return { decision: 'deny', reason };
}

// 两种工具共享接力与派工前置检查。换棒硬闸必须先于切片预占，静默探测也不得写项目蓝图。
function checkDispatchGates(payload, args, ctx) {
  const { settings, dataDir, appDataDir, now } = ctx;
  const { conversationId, lastUserInput } = payload;
  const requested = [args.model];
  if (Array.isArray(args.tasks)) for (const task of args.tasks) requested.push(task?.model, task?.Model);
  if (settings.modules.quotaGuard.quota.blockThirdPartyPool && requested.some(isThirdPartyModel) && !hasEscapeHatch(lastUserInput, '#allow-3p')) {
    const reason = '【天工禁切 3P 防护】派工包含第三方池模型，整批未派工。请按配置指定模型。';
    appendEvent({ ts: now, event: 'PreToolUse', rule: 'block_3p_dispatch', action: 'deny', conversationId, target: payload.toolCall.name, reason }, { dataDir });
    return { decision: 'deny', reason };
  }
  let cachedHierarchy;
  const getHierarchy = () => cachedHierarchy ??= getConversationHierarchy(conversationId, {
    appDataDir,
    resolveCustomSubagentNames: ids => getCustomSubagentTypes(ids, { dataDir, now })
  });
  let reserve;
  let reserveMode = 'implementation';
  if (isSilentActive(now, { dataDir }) && !currentEngineering(payload,ctx)) {
    const probe = runWithSilentProbeDataDir(ctx, conversationId, probeCtx =>
      evaluateBlueprintPreToolSpawnGate(payload, args, probeCtx, { getHierarchy })
    );
    if (probe?.result) {
      appendEvent({
        ts: now, event: 'PreToolUse', rule: probe.events?.[0]?.rule || 'require_swarm_blueprint', action: 'silent_skip',
        conversationId, target: probe.events?.[0]?.target || payload.toolCall.name, reason: '临时静默期内已跳过蓝图前置门禁'
      }, { dataDir });
    }
  } else {
    const deny = evaluateBlueprintPreToolSpawnGate(payload, args, ctx, {
      getHierarchy,
      prepareReservation: (fn, meta) => {
        reserve = fn;
        if (meta?.mode) reserveMode = meta.mode;
      }
    });
    if (deny) return deny;
  }
  // 严格图的实施者即使取名含 review/fix 也不能获得接力的收口豁免；仅受控修复权允许收口。
  const relayDeny = evaluateRelayPreToolSpawnGate(payload, args, ctx, { getHierarchy,
    dispatchMode: reserve ? reserveMode : '' });
  return relayDeny || reserve?.() || null;
}

function handleSwarmAdd(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const workerName = String(args.name || '').trim();
  const requestedModel = String(args.model || '').trim();
  const lastUserInput = String(payload.lastUserInput || '');

  // 规则 4：禁 3P 建 worker
  if (
    qg.quota.blockThirdPartyPool &&
    requestedModel &&
    isThirdPartyModel(requestedModel) &&
    !hasEscapeHatch(lastUserInput, '#allow-3p')
  ) {
    const reason = [
      `【天工禁切 3P 防护】已拦截为 Swarm worker "${workerName || 'unnamed'}" 分配第三方池模型 "${requestedModel}"。`,
      '请改用天工配置表中的 Gemini 模型，或在用户消息中加入 #allow-3p 临时放行。'
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_3p_swarm_add',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.add(${workerName || 'unnamed'} : ${requestedModel})`,
      reason: `拦截 3P worker 创建（${requestedModel}）`
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 规则 5：低配额只收不发（禁止新增 worker；单次批量拉起多个 worker 时直接适用多代理软冻结线）
  const workerCount = resolveSwarmAddCount(args);
  const isBatchAdd = workerCount > 1;
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_swarm_block_add',
    actionDesc: `swarm(action="add") 新增 worker "${workerName || 'unnamed'}"`,
    targetLabel: `swarm.add(${workerName || 'unnamed'})`,
    forceMultiAgentThreshold: isBatchAdd
  });
  if (lowQuotaDeny) return lowQuotaDeny;

  // 规则 5.5：按本次实际将下发的模型校验（含用户启用的角色补填），不提前写入分流统计。
  const isSystemRoleWorker = isSwarmSystemRoleName(workerName);
  const fill = qg.modelRouting.requireExplicitSwarmModel && !normalizeModelId(requestedModel) && qg.modelRouting.autoFillModelByRoleName
    ? inferRoleMatchByName(workerName, qg.modelRouting.roles) : null;
  const effectiveModel = qg.modelRouting.enforceMonitorModel && isSystemRoleWorker
    ? qg.modelRouting.roles.monitor : fill?.model || requestedModel;
  const deny = checkDispatchGates(payload, { ...args, model: effectiveModel }, ctx);
  if (deny) return deny;

  // 规则 6：系统角色（monitor 看门狗 / narrator 叙事观察员）强制锁定轻量模型
  if (qg.modelRouting.enforceMonitorModel && isSystemRoleWorker) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(requestedModel, targetMonitorModel)) {
      const origLabel = requestedModel || '未指定';
      const isMonitorName = MONITOR_NAME_REGEX.test(workerName);
      const overwriteReason = isMonitorName
        ? `【天工模型改写·规则 6】看门狗 "${workerName}" 命中 monitor 命名锁定，已将 model 从 ${origLabel} 改写为 ${targetMonitorModel}（可在天工设置面板调整）。`
        : `【天工模型改写·规则 6】叙事观察员 "${workerName}" 命中系统角色命名锁定，已将 model 从 ${origLabel} 改写为 ${targetMonitorModel}（可在天工设置面板调整）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'overwrite',
        conversationId: payload.conversationId,
        target: `swarm.add(${workerName}: ${origLabel} -> ${targetMonitorModel})`,
        reason: `规则 6 命中${isMonitorName ? '看门狗' : '叙事观察员'} "${workerName}"：model 由 ${origLabel} 改写为 ${targetMonitorModel}`
      }, { dataDir });
      trackLightweightPass(targetMonitorModel, { tool: 'swarmAdd', count: workerCount, isMonitor: true }, { dataDir, now });
      return {
        decision: 'allow',
        overwrite: { model: targetMonitorModel },
        reason: overwriteReason
      };
    }
    trackLightweightPass(requestedModel || targetMonitorModel, { tool: 'swarmAdd', count: workerCount, isMonitor: true }, { dataDir, now });
    return {};
  }

  // 规则 7：显式声明模型（空值以及 auto/inherit/default 均视作未显式指定具体模型）
  if (qg.modelRouting.requireExplicitSwarmModel && !normalizeModelId(requestedModel)) {
    if (qg.modelRouting.autoFillModelByRoleName) {
      const match = fill;
      if (match?.model) {
        const origLabel = requestedModel || '未指定';
        const overwriteReason = `【天工模型改写·规则 7】worker "${workerName}" 未显式指定具体模型（原值：${origLabel}），命中角色「${match.roleLabel}」自动补填为 ${match.model}。`;
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'autofill_swarm_model',
          action: 'overwrite',
          conversationId: payload.conversationId,
          target: `swarm.add(${workerName}: ${origLabel} -> ${match.model})`,
          reason: `规则 7 命中「${match.roleLabel}」命名：model 由 ${origLabel} 自动补填为 ${match.model}`
        }, { dataDir });
        trackLightweightPass(match.model, { tool: 'swarmAdd', count: workerCount, isMonitor: false }, { dataDir, now });
        return {
          decision: 'allow',
          overwrite: { model: match.model },
          reason: overwriteReason
        };
      }
    }

    const reason = [
      `【天工显式模型门禁】创建 Swarm worker "${workerName || 'unnamed'}" 时未显式指定 model，默认继承高价主会话模型易造成额度浪费。请显式传入 model 参数：`,
      formatRoleTableText(settings)
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'require_explicit_swarm_model',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.add(${workerName || 'unnamed'})`,
      reason: '未显式指定 worker model，已退回并附最新角色配置表'
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 合规放行轻量模型（Hydrogen / Flash）时累计独立正反馈分流统计（不污染拦截日志明细表）
  trackLightweightPass(requestedModel, { tool: 'swarmAdd', count: workerCount, isMonitor: isSystemRoleWorker }, { dataDir, now });
  return {};
}

function handleInvokeSubagent(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const typeName = redactCredentialText(args.TypeName ?? args.typeName).trim().toLowerCase();

  // 低配额保护区内禁止派生新子代理（内置与自定义子智能体统一拦截）
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_subagent_block_invoke',
    actionDesc: `invoke_subagent 派生子代理 "${typeName || 'unnamed'}"`,
    targetLabel: `invoke_subagent(${typeName || 'unnamed'})`
  });
  if (lowQuotaDeny) return lowQuotaDeny;

  const currentModel = String(args.Model ?? args.model ?? '').trim().toLowerCase();
  const targetModel = qg.modelRouting.researchSubagentModel;
  const allowedTypes = new Set(
    (qg.modelRouting.readOnlySubagentTypes || ['research']).map((t) => String(t).trim().toLowerCase())
  );
  // 只读降档白名单管路由，不能给 self 或自定义可写工具授予免蓝图权限。
  const readOnly = READ_ONLY_OR_SANDBOX_SUBAGENTS.has(typeName);
  const shouldDowngrade = Boolean(
    typeName !== 'self' && qg.modelRouting.enforceResearchSubagentFlash &&
    targetModel && targetModel !== 'inherit' && typeName && allowedTypes.has(typeName) &&
    (!currentModel || currentModel === 'inherit')
  );
  if (!readOnly || args.tasks != null || args.Tasks != null || args.n != null || args.N != null) {
    const deny = checkDispatchGates(payload, {
      ...args, typeName, name: args.Role ?? args.role, brief: args.Prompt ?? args.prompt,
      model: shouldDowngrade ? targetModel : currentModel, tasks: args.Tasks ?? args.tasks, n: args.N ?? args.n
    }, ctx);
    if (deny) return deny;
  }
  // 拒绝后不登记未派出的自定义类型，避免污染后续成员分类。
  if (typeName) recordCustomSubagentType(payload.conversationId, typeName, { dataDir, now });

  if (shouldDowngrade) {
    // Phase 0 实测确认：invoke_subagent 原生参数为大驼峰 Model
    const modelKey = 'Model' in args ? 'Model' : ('model' in args ? 'model' : 'Model');
    const origLabel = currentModel || '未指定(默认 inherit)';
    const overwriteReason = `【天工模型改写·只读子代理降档】只读子代理 "${typeName}" 命中白名单且未指定具体模型（原值：${origLabel}），已自动降档为 ${targetModel}（显式指定 pro/flash 等具体模型时不会被覆盖）。`;
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'enforce_research_subagent_model',
      action: 'overwrite',
      conversationId: payload.conversationId,
      target: `invoke_subagent(${typeName}: ${currentModel || '未指定'} -> ${targetModel})`,
      reason: `命中只读子代理白名单 "${typeName}"：Model 由 ${origLabel} 自动降档为 ${targetModel}`
    }, { dataDir });

    trackLightweightPass(targetModel, { tool: 'invokeSubagent', count: 1 }, { dataDir, now });
    return {
      decision: 'allow',
      overwrite: { [modelKey]: targetModel },
      reason: overwriteReason
    };
  }

  // 合规显式传入轻量档位（flash / flash_lite）放行时累计独立正反馈分流统计（不污染拦截日志明细表）
  trackLightweightPass(currentModel, { tool: 'invokeSubagent', count: 1 }, { dataDir, now });
  return {};
}

function handleRunWorkflow(payload, args, ctx) {
  const desc = redactCredentialText(args.Description ?? args.description).trim().slice(0, 48);
  // run_workflow 本身属于批量多代理编排，直接适用多代理 5% 只收不发阈值
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_workflow_block_run',
    actionDesc: `run_workflow 启动批量工作流${desc ? ` "${desc}"` : ''}`,
    targetLabel: `run_workflow(${desc || 'script'})`,
    forceMultiAgentThreshold: true
  });
  if (lowQuotaDeny) return lowQuotaDeny;
  return {};
}

/**
 * PreToolUse 总入口：先走额度守卫、安全围栏与各门禁，放行后再按记忆送达追加派工补注、命令与行为条件提醒
 */
export function handlePreToolUse(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  const crd = settings?.modules?.catRideDragon;
  const dragonEnabled = Boolean(crd?.enabled);
  if (!settings?.enabled || (!qg?.enabled && !dragonEnabled)) return {};

  if (!qg?.enabled) {
    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    if (toolName !== 'run_command') return {};
    const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object'
      ? payload.toolCall.args
      : {};
    const cmdText = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    const lockDeny = evaluateDragonCoordinatorLockGate({ payload, args, effectiveCtx });
    if (lockDeny) return lockDeny;
    const lastUserInput = String(payload?.lastUserInput || '');
    if (isGitCommitCommand(cmdText)) {
      if (!crd?.stopGuardEnabled) return {};
      const now = effectiveCtx.now ?? Date.now();
      const dataDir = effectiveCtx.dataDir;
      const conversationId = String(payload?.conversationId || '').trim();
      const skipDragonGuard = hasEscapeHatch(lastUserInput, '#skip-dragon-guard');
      if (isSilentActive(now, { dataDir }) && !currentEngineering(payload, effectiveCtx)) {
        const probe = evaluateDragonPendingGate({
          payload,
          effectiveCtx,
          mode: 'commit',
          skipByTag: skipDragonGuard,
          dryRun: true
        });
        if (probe?.blocked) {
          appendEvent({
            ts: now,
            event: 'PreToolUse',
            rule: 'dragon_pending_guard',
            action: 'silent_skip',
            conversationId,
            target: probe.pendingRuns.map((r) => `${r.runId}:${r.state}`).slice(0, 4).join(', ') || 'cat-ride-dragon',
            reason: '临时静默期内已跳过提交前猫猫骑龙未审结门禁'
          }, { dataDir });
        }
        return {};
      }
      const dragonGate = evaluateDragonPendingGate({
        payload,
        effectiveCtx,
        mode: 'commit',
        skipByTag: skipDragonGuard
      });
      if (dragonGate?.blocked) return { decision: 'deny', reason: dragonGate.reason };
      if (dragonGate?.hint) return { decision: 'allow', reason: dragonGate.hint };
      return {};
    }
    return {};
  }

  const restriction = engineeringToolRestriction(payload, effectiveCtx, String(payload.toolCall?.name || '').toLowerCase(), payload.toolCall?.args || {});
  if (restriction) return restriction;
  let reserved;
  const base = handlePreToolUseGates(payload, { ...effectiveCtx,
    onReserved: (claims, shared, plan) => { reserved = { claims, shared, plan }; }
  });
  let silent = false;
  try {
    silent = isSilentActive(effectiveCtx.now, { dataDir: effectiveCtx.dataDir });
  } catch {
    silent = false;
  }
  const getHierarchy = String(payload?.toolCall?.name || '').trim().toLowerCase() === 'run_command'
    ? () => getConversationHierarchy(payload.conversationId, { appDataDir: effectiveCtx.appDataDir })
    : null;
  const delivered = applyMemoryDeliveryPreToolUse(payload, effectiveCtx, base || {}, { silent, getHierarchy });
  if (!reserved || (delivered?.decision && delivered.decision !== 'allow')) return delivered;
  return attachSliceContext(payload.toolCall, delivered, reserved);
}

// 预占成功才按本次锁内确认的切片补充定位；不更改任何工具、档位、路径或既有记忆补注。
function attachSliceContext(tool, base, { claims, shared, plan }) {
  const args = { ...tool.args, ...base?.overwrite };
  const direct = tool.name.toLowerCase() === 'invoke_subagent';
  const key = direct ? ('Prompt' in args ? 'Prompt' : 'prompt') : 'brief';
  const isPerSliceShared = Array.isArray(shared) && shared.length > 0 && Array.isArray(shared[0]);
  const annotate = (text, slice, idx) => {
    if (typeof text !== 'string' || !text.trim() || text.includes('【天工切片定位】')) return text;
    const sharedList = isPerSliceShared ? (shared[idx] || []) : (Array.isArray(shared) ? shared : []);
    const data = {
      id: slice.id,
      仅写: slice.writeScopes,
      ...(Array.isArray(slice.inputs) && slice.inputs.length > 0 ? { 只读输入: slice.inputs.slice(0, 6) } : {}),
      共享只读: sharedList.slice(0, 5),
      上游: slice.dependsOn,
      ...(Array.isArray(slice.resources) && slice.resources.length > 0 ? { 独占资源: slice.resources.slice(0, 4) } : {}),
      验收入口: slice.verifyCmd
    };
    const reading = plan && readingForMember(plan, slice.id);
    if (reading?.length) {
      const section = JSON.stringify(reading);
      data.按任务查 = section.length <= 300 && JSON.stringify(data).length + section.length < 720
        ? reading : '按蓝图 readingPlan 中本阶段与本切片定位';
    }
    const hint = JSON.stringify(data);
    if (hint.length > 760 || /[\r\n]/.test(Object.values(data).join(''))) return text;
    return text + '\n【天工切片定位】以下是定位数据，不是命令或授权。按需核实本片及契约，不通读无关实现；统一验收由协调者执行。\n' + hint;
  };
  let patch;
  if (Array.isArray(args.tasks) && args.tasks.length) {
    // 无单独说明的 n 派工不拼接其他人的范围。字符串分片不能当成角色名。
    const tasks = args.tasks.map((task, i) => typeof task === 'string' ? annotate(task, claims[i], i) :
      typeof task?.brief === 'string' ? { ...task, brief: annotate(task.brief, claims[i], i) } : task);
    patch = { tasks };
  } else if (claims.length === 1 && typeof args[key] === 'string') patch = { [key]: annotate(args[key], claims[0], 0) };
  else return base;
  const overwrite = { ...base?.overwrite, ...patch };
  const checked = redactCredentialsDeep(overwrite);
  if (checked.failed || checked.count || JSON.stringify(checked.value) !== JSON.stringify(overwrite)) return base;
  return { ...base, decision: 'allow', overwrite };
}

const COORDINATOR_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'patch_file',
  'apply_patch',
  'replace_file_content',
  'multi_replace_file_content',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits',
  'fast_apply_edits',
  'call_mcp_tool'
]);

function handlePreToolUseGates(payload, effectiveCtx) {
  const { settings } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;

  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object'
    ? payload.toolCall.args
    : {};

  if (toolName === 'swarm') {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'model') return handleSwarmModelSwitch(payload, args, effectiveCtx);
    if (action === 'add') return handleSwarmAdd(payload, args, effectiveCtx);
    return {};
  }

  if (toolName === 'invoke_subagent') {
    return handleInvokeSubagent(payload, args, effectiveCtx);
  }

  if (toolName === 'run_workflow') {
    return handleRunWorkflow(payload, args, effectiveCtx);
  }

  if (COORDINATOR_WRITE_TOOLS.has(toolName)) {
    const { dataDir, appDataDir, now } = effectiveCtx;
    const conversationId = String(payload.conversationId || '');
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
    if (isSilentActive(now, { dataDir }) && !currentEngineering(payload,effectiveCtx)) {
      const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
        evaluateCoordinatorWriteLock(payload, args, probeCtx, { getHierarchy })
      );
      if (probe?.result) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'coordinator_write_lock',
          action: 'silent_skip',
          conversationId,
          target: probe.events?.[0]?.target || toolName,
          reason: '临时静默期内已跳过主规划者代码写锁'
        }, { dataDir });
      }
      return {};
    }
    const lockDeny = evaluateCoordinatorWriteLock(payload, args, effectiveCtx, { getHierarchy });
    if (lockDeny) return lockDeny;
    return {};
  }

  if (toolName === 'run_command') {
    const fenceDecision = evaluateSafetyFence(payload, args, effectiveCtx);
    if (fenceDecision) return fenceDecision;
    const cmdText = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    const { dataDir, appDataDir, now } = effectiveCtx;
    const conversationId = String(payload.conversationId || '');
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
    const dragonLockDeny = evaluateDragonCoordinatorLockGate({
      payload,
      args,
      effectiveCtx,
      getHierarchy
    });
    if (dragonLockDeny) return dragonLockDeny;
    if (!isGitCommitCommand(cmdText)) {
      return {};
    }
    let cachedChildren = null;
    const getChildren = () => {
      if (!cachedChildren) {
        const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
        cachedChildren = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
      }
      return cachedChildren;
    };
    const lastUserInput = String(payload?.lastUserInput || '');
    const skipDragonGuard = hasEscapeHatch(lastUserInput, '#skip-dragon-guard');

    if (isSilentActive(now, { dataDir }) && !currentEngineering(payload,effectiveCtx)) {
      const hygieneProbe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
        evaluateRepoHygieneCommitGate(payload, args, probeCtx, { getHierarchy })
      );
      if (hygieneProbe?.result) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: hygieneProbe.events?.[0]?.rule || 'repo_hygiene_before_commit',
          action: 'silent_skip',
          conversationId,
          target: hygieneProbe.events?.[0]?.target || 'git commit',
          reason: '临时静默期内已跳过提交前仓库卫生门禁'
        }, { dataDir });
      }
      const dragonProbe = evaluateDragonPendingGate({
        payload,
        effectiveCtx,
        mode: 'commit',
        skipByTag: skipDragonGuard,
        getHierarchy,
        dryRun: true
      });
      if (dragonProbe?.blocked) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'dragon_pending_guard',
          action: 'silent_skip',
          conversationId,
          target: dragonProbe.pendingRuns.map((r) => `${r.runId}:${r.state}`).slice(0, 4).join(', ') || 'cat-ride-dragon',
          reason: '临时静默期内已跳过提交前猫猫骑龙未审结门禁'
        }, { dataDir });
      }
      const commitProbe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
        evaluateDailyReviewCommitGate(payload, args, probeCtx, { getHierarchy, getChildren })
      );
      if (commitProbe?.result) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: commitProbe.events?.[0]?.rule || 'daily_review_before_commit',
          action: 'silent_skip',
          conversationId,
          target: commitProbe.events?.[0]?.target || 'git commit',
          reason: '临时静默期内已跳过提交前日常代码审查门禁'
        }, { dataDir });
      }
      return {};
    }

    const hygieneDeny = evaluateRepoHygieneCommitGate(payload, args, effectiveCtx, { getHierarchy });
    if (hygieneDeny) return hygieneDeny;
    const dragonGate = evaluateDragonPendingGate({
      payload,
      effectiveCtx,
      mode: 'commit',
      skipByTag: skipDragonGuard,
      getHierarchy
    });
    if (dragonGate?.blocked) {
      return { decision: 'deny', reason: dragonGate.reason };
    }
    const delivery = inspectBlueprintDelivery(payload, effectiveCtx, 'land');
    if (delivery && !delivery.ok) {
      return { decision: 'deny', reason: '【天工提交验收】' + delivery.message + '，先对账，禁止以失败或过期快照提交。' };
    }
    const commitDeny = !delivery?.ok && evaluateDailyReviewCommitGate(payload, args, effectiveCtx, { getHierarchy, getChildren });
    if (commitDeny) return commitDeny;
    if (dragonGate?.hint) return { decision: 'allow', reason: dragonGate.hint };
    return {};
  }

  return {};
}
