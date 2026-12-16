/**
 * Quota Guard - Swarm plan.json 漂移检测与路径召回（PreInvocation 规则 10）
 *
 * 设计边界：
 * - 只读比对 .system_generated/swarm/members.json 与 plan.json，绝不代写原生 plan.json（避免与协调者并发覆写）
 * - 仅对顶层协调者生效（无 members.json 时 O(1) 短路，零 SQLite 与状态文件开销）
 * - 自动排除 coordinator 及系统角色（monitor / narrator）
 * - 内置 1 步宽限期（invocationNum > 0 首次观测不打断刚 swarm.add 准备写 plan.json 的协调者；invocationNum === 0 新唤醒直接确认漂移）
 * - 持久化去重与恢复重置：未修复前每新增 >= max(3, minMissing) 个漏录成员才复提；一旦补齐即自动清零状态
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSyncWithRetry } from '../../core/atomic-fs.mjs';
import { getAntigravityRoot, isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import { isSafeConversationId } from '../../core/insights-contract.mjs';
import { appendEvent } from '../../core/events.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';

const MAX_DISPLAY_MISSING_WORKERS = 10;

function extractMembersMap(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.members && typeof parsed.members === 'object' && !Array.isArray(parsed.members)) {
    return Object.entries(parsed.members);
  }
  if (Array.isArray(parsed.members)) {
    return parsed.members
      .filter((item) => item && typeof item === 'object')
      .map((item) => [String(item.name || item.id || '').trim(), item]);
  }
  if (!Array.isArray(parsed)) {
    // 兜底兼容平铺对象结构（排除 title 等非对象元数据字段）
    const entries = Object.entries(parsed).filter(([, val]) => val && typeof val === 'object' && !Array.isArray(val));
    if (entries.length > 0) return entries;
  }
  return null;
}

/**
 * 只读巡检指定会话的 Swarm members.json 与 plan.json 归组差异（全链路 Fail-Open）
 * 非 Swarm 会话（缺少 members.json）或尚无业务 worker 时返回 null。
 */
export function inspectSwarmPlanDrift(conversationId, { appDataDir } = {}) {
  if (!isSafeConversationId(conversationId)) return null;

  const swarmDir = join(getAntigravityRoot(appDataDir), 'brain', conversationId, '.system_generated', 'swarm');
  const membersPath = join(swarmDir, 'members.json');
  if (!existsSync(membersPath)) return null;

  let membersParsed = null;
  try {
    const rawMembers = readFileSyncWithRetry(membersPath);
    if (rawMembers === null) return null;
    membersParsed = JSON.parse(rawMembers.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }

  const entries = extractMembersMap(membersParsed);
  if (!entries || entries.length === 0) return null;

  const businessWorkers = [];
  const seenNames = new Set();
  for (const [rawName, entry] of entries) {
    const name = String(rawName || entry?.name || '').trim();
    if (!name || seenNames.has(name)) continue;
    const role = String(entry?.role || '').trim().toLowerCase();
    if (name.toLowerCase() === 'coordinator' || role === 'coordinator') continue;
    if (isSwarmSystemRoleName(name)) continue;
    seenNames.add(name);
    businessWorkers.push({
      name,
      active: !Boolean(entry?.killed)
    });
  }

  if (businessWorkers.length === 0) return null;

  const planPath = join(swarmDir, 'plan.json');
  const planPathDisplay = planPath.replace(/\\/g, '/');
  const planExists = existsSync(planPath);
  let planCorrupted = false;
  let threadCount = 0;
  const inThreadSet = new Set();
  const inTasksMapSet = new Set();

  if (planExists) {
    let rawPlan = null;
    try {
      rawPlan = readFileSyncWithRetry(planPath);
    } catch {
      // 瞬态读取锁失败 Fail-Open：跳过本次巡检，避免误判损坏
      return null;
    }
    if (rawPlan === null) return null;

    try {
      const parsedPlan = JSON.parse(rawPlan.replace(/^\uFEFF/, ''));
      if (!parsedPlan || typeof parsedPlan !== 'object' || Array.isArray(parsedPlan)) {
        planCorrupted = true;
      } else {
        if (Array.isArray(parsedPlan.threads)) {
          threadCount = parsedPlan.threads.length;
          for (const thread of parsedPlan.threads) {
            if (!thread || !Array.isArray(thread.tasks)) continue;
            for (const taskName of thread.tasks) {
              const trimmed = String(taskName || '').trim();
              if (trimmed) inThreadSet.add(trimmed);
            }
          }
        }
        if (parsedPlan.tasks && typeof parsedPlan.tasks === 'object' && !Array.isArray(parsedPlan.tasks)) {
          for (const key of Object.keys(parsedPlan.tasks)) {
            const trimmed = String(key || '').trim();
            if (trimmed) inTasksMapSet.add(trimmed);
          }
        }
      }
    } catch {
      planCorrupted = true;
    }
  }

  const activeMissing = [];
  const retiredMissing = [];
  let onlyInTasksMapCount = 0;

  for (const worker of businessWorkers) {
    if (!inThreadSet.has(worker.name)) {
      if (worker.active) activeMissing.push(worker.name);
      else retiredMissing.push(worker.name);
      if (inTasksMapSet.has(worker.name)) onlyInTasksMapCount += 1;
    }
  }

  const missingCount = activeMissing.length + retiredMissing.length;
  // 展示顺序：优先展示活跃 worker，再取最近末尾的已退役 worker，避免超长会话只看到最早期旧名
  const missingPreview = [...activeMissing];
  const remainSlots = Math.max(0, MAX_DISPLAY_MISSING_WORKERS - missingPreview.length);
  if (remainSlots > 0 && retiredMissing.length > 0) {
    missingPreview.push(...retiredMissing.slice(-remainSlots));
  }

  return {
    planPath,
    planPathDisplay,
    planExists,
    planCorrupted,
    totalWorkers: businessWorkers.length,
    groupedWorkers: businessWorkers.length - missingCount,
    threadCount,
    missingCount,
    activeMissingCount: activeMissing.length,
    missingPreview,
    onlyInTasksMapCount
  };
}

/**
 * 构造纯中文、低噪且携带真实绝对路径的 Swarm plan.json 漂移提醒文案（严禁包含 @coordinator 字面量与 emoji）
 */
export function buildSwarmPlanDriftMessage(snapshot) {
  const {
    planPathDisplay,
    planExists,
    planCorrupted,
    totalWorkers,
    threadCount,
    missingCount,
    missingPreview,
    onlyInTasksMapCount
  } = snapshot;

  let headline;
  if (planCorrupted) {
    headline = `【天工 Swarm 蜂巢计划修复提醒】检测到 plan.json 内容损坏（JSON 解析失败），当前 ${totalWorkers} 个业务 worker 无法归组，将被原生蜂巢图归入 Other。`;
  } else if (!planExists) {
    headline = `【天工 Swarm 蜂巢计划未创建】检测到当前 Swarm 已派出 ${totalWorkers} 个业务 worker，但尚未创建 plan.json，全部成员将被原生蜂巢图归入 Other。`;
  } else {
    headline = `【天工 Swarm 蜂巢计划漂移提醒】检测到 ${missingCount}/${totalWorkers} 个业务 worker 未归入任何 thread（将被原生蜂巢图归入 Other）。`;
  }

  const lines = [
    headline,
    `- 准确路径（勿猜其他路径）：${planPathDisplay}`
  ];

  if (!planCorrupted && missingPreview.length > 0) {
    const suffix = missingCount > missingPreview.length ? ` 等共 ${missingCount} 个` : '';
    const tasksMapHint = onlyInTasksMapCount > 0
      ? `（其中 ${onlyInTasksMapCount} 个仅写了顶层 tasks 而漏入 threads[*].tasks）`
      : '';
    lines.push(`- 未归类成员：${missingPreview.join('、')}${suffix}${tasksMapHint}`);
  }

  lines.push(
    '- 更新要求：仅在增派、改派或调整目标时增量更新上述 plan.json，累加保留已退役成员的 tasks 与 threads，勿写入 monitor 或 narrator。',
    `- 分组粒度（1–6 组）：当前已有 ${threadCount} 个 thread；按 1–6 条成果主线（outcome threads）归并，将新增或漏录工程师追加至所属主线 thread.tasks，勿按细卡无限新建分组。`
  );

  return lines.join('\n');
}

/**
 * PreInvocation 规则 10：检测 Swarm plan.json 漂移并注入去重提醒
 */
export function evaluateSwarmPlanDriftReminder(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  const sw = qg?.swarmWorkflow;
  if (!sw?.planDriftReminderEnabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan-drift')) return null;

  const snapshot = inspectSwarmPlanDrift(conversationId, { appDataDir });
  if (!snapshot) return null;

  const minMissing = Math.max(1, Math.min(20, Number(sw.planDriftMinMissingWorkers) || 2));
  const reRemindDelta = Math.max(3, minMissing);
  const stateKey = `${conversationId}::swarmPlanDrift`;
  const prev = getStateKey(stateKey, { dataDir, now }) || null;

  const isDrifted = snapshot.planCorrupted || snapshot.missingCount >= minMissing;
  if (!isDrifted) {
    // 已补齐恢复：仅在先前存在漂移/待确认记录时清零，避免无意义写盘
    if (prev && (prev.lastRemindedMissingCount > 0 || prev.lastRemindedCorrupted || prev.pendingDrift)) {
      markStateKey(stateKey, {
        lastRemindedMissingCount: 0,
        lastRemindedCorrupted: false,
        lastRemindedAt: 0,
        pendingDrift: false
      }, { dataDir, now });
    }
    return null;
  }

  // 仅顶层主协调者生效，彻底豁免子会话
  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  // 去重门禁：未补齐前避免每轮刷屏，仅在额外新增 >= reRemindDelta 个未归类成员时复提
  const prevRemindedCount = Number(prev?.lastRemindedMissingCount || 0);
  const prevRemindedCorrupted = Boolean(prev?.lastRemindedCorrupted);
  if (snapshot.planCorrupted) {
    if (prevRemindedCorrupted && snapshot.missingCount < prevRemindedCount + reRemindDelta) {
      return null;
    }
  } else if (prevRemindedCount > 0 && snapshot.missingCount < prevRemindedCount + reRemindDelta) {
    return null;
  }

  // 1 步宽限期：工具循环中（invocationNum > 0）首次见到漂移先记 pendingDrift，
  // 防止协调者刚调完 swarm.add、正准备在下一步写 plan.json 时被误提醒；
  // 若是新唤醒首轮（invocationNum === 0）或已连续两步仍未修复，则立即注入提醒。
  const invocationNum = Number(payload?.invocationNum ?? 0);
  if (!snapshot.planCorrupted && invocationNum > 0 && !prev?.pendingDrift) {
    markStateKey(stateKey, {
      lastRemindedMissingCount: prevRemindedCount,
      lastRemindedCorrupted: prevRemindedCorrupted,
      lastRemindedAt: Number(prev?.lastRemindedAt || 0),
      pendingDrift: true
    }, { dataDir, now });
    return null;
  }

  markStateKey(stateKey, {
    lastRemindedMissingCount: snapshot.missingCount,
    lastRemindedCorrupted: snapshot.planCorrupted,
    lastRemindedAt: now,
    pendingDrift: false
  }, { dataDir, now });

  const message = buildSwarmPlanDriftMessage(snapshot);
  appendEvent({
    ts: now,
    event: 'PreInvocation',
    rule: 'swarm_plan_drift_remind',
    action: 'inject',
    conversationId,
    target: snapshot.planCorrupted
      ? `plan.json 损坏 (${snapshot.totalWorkers} workers)`
      : `${snapshot.missingCount}/${snapshot.totalWorkers} 未归类`,
    reason: snapshot.planCorrupted
      ? 'Swarm plan.json JSON 解析失败，已注入准确路径提醒修复'
      : `检测到 ${snapshot.missingCount} 个 Swarm worker 未归入 plan.json，已注入路径与补录提醒`
  }, { dataDir });

  return {
    injectSteps: [
      {
        systemMessage: { systemMessage: message }
      }
    ]
  };
}
