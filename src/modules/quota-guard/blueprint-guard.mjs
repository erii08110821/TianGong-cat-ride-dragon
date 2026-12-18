/**
 * Quota Guard - Swarm 5 段式全链路蓝图门禁（PreToolUse 前置闸 + Stop 闭环闸 + 路径解析）
 *
 * 护栏与防误伤机制：
 * 1. 工程可写委派统一由顶层主会话发起，直接只读预研不进派工闸
 * 2. 无工作区路径且无绑定时 Fail-Open 放行，兼容非工作区环境与轻量单测
 * 3. PreToolUse 覆盖：缺蓝图拦截 -> 未通过校验/待确认拦截 -> Wave 0 未冻结拦截 -> 同波 writeScopes 碰撞前移拦截
 * 4. Stop 覆盖：已绑定活跃工程蓝图时，对照当前 Phase 的 5 段闭环精准提醒未完段（按 Phase+缺口去重 1 次）
 * 5. 逃生口：#skip-plan（单次跳过蓝图门禁）
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName, readLatestGeneration, READ_ONLY_OR_SANDBOX_SUBAGENTS } from '../../core/antigravity-db.mjs';
import { isSameNormalizedModel, normalizeModelId } from '../../core/models.mjs';
import { engineeringReminderKey, currentEngineering } from './engineering-ownership.mjs';
import { capacityError, dispatchInputs } from '../../core/engineering-runtime.mjs';
import { readingBrief } from '../../core/engineering-brief.mjs';
import { verifyStoredDelivery } from '../../core/blueprint-evidence.mjs';
import { checkBatchDispatchConflicts, isV2Blueprint, requiresMigration, collectBlueprintGraph } from '../../core/blueprint-graph.mjs';
import {
  BLUEPRINT_REL_PATH,
  checkWriteScopesConflict,
  computeBlueprintHash,
  findBlueprintSlice,
  findBlueprintSliceConflictsForAdd,
  matchPathToScopes,
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  getBlueprintBinding,
  getBlueprintDispatchWindow,
  getBlueprintSchedule,
  getIncompleteBlueprintGates,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload,
  syncExecutionBoardFile,
  updateBlueprint,
  validateBlueprint
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';

const WAVE0_WORKER_NAME_RE = /^(?:wave[-_]?0|freeze|contract|bootstrap|shared|base(?:line)?)(?:$|[-_\d])/i;

// 与派工补注的命名协议一致。分片文本是说明而非名字；畸形批次不截断、不拆分放行。
function collectDispatchMembers(args, direct) {
  const tasks = args.tasks ?? [];
  const count = Number(args.n ?? (tasks.length || 1));
  if (!Array.isArray(tasks) || !Number.isInteger(count) || count < 1 || count > 50 ||
      (tasks.length && count !== tasks.length) || (direct && (count !== 1 || tasks.length))) return null;
  const members = [];
  for (let i = 0; i < count; i++) {
    const task = tasks[i];
    if (tasks.length && typeof task !== 'string' && (!task || typeof task !== 'object' || Array.isArray(task) ||
        task.tasks != null || task.n != null || task.Model != null || task.Name != null)) return null;
    const base = String(args.name || '').trim();
    const name = task?.name ?? (count === 1 || !base ? base : `${base}-${i + 1}`);
    const model = task?.model ?? args.model ?? '';
    if (typeof name !== 'string' || typeof model !== 'string') return null;
    members.push({ name: name.trim(), model: model.trim(), task });
  }
  return members;
}

function subagentModel(args, conversationId, appDataDir) {
  const model = String(args.model || '').trim().toLowerCase();
  if (model === 'inherit' && args.typeName === 'self') {
    return readLatestGeneration(conversationId, { appDataDir })?.modelName || '';
  }
  // 仅用于检查 AG 请求档位，不代表成员实际使用过该模型；合流仍须核对其生成记录。
  if (model === 'pro') return 'gemini-4-hydrogen-xhigh';
  if (model === 'flash') return 'gemini-4-hydrogen-high';
  return model;
}

const readonlyHeader = text => typeof text === 'string' && /^\[readonly\][ \t]*\r?\n\S/.test(text.trim());
const hasScope = arg => arg && (arg.writeScopes != null || arg.WriteScopes != null || arg.files != null);
const REVIEW_ONLY_NAME_RE = /^(?:reviewer|final|visual|audit|recheck|verify)[-_]?\d+$/i;

function checkDispatchV2(bp, members, args, direct, hierarchy, ctx) {
  const { roles, requireExplicitSwarmModel } = ctx.settings.modules.quotaGuard.modelRouting;
  if (!direct && requireExplicitSwarmModel && !normalizeModelId(args.model)) {
    return { error: '请显式指定顶层模型 model；不能仅在 tasks 内声明模型。' };
  }
  const validation = validateBlueprint(bp);
  if (!validation.ok) return { error: `蓝图体检未通过：${validation.errors[0]}` };
  if (validation.needsConfirmation || bp.approvalHash !== computeBlueprintHash(bp)) {
    return { error: '蓝图有待确认项或审批指纹不符，请先对账，禁止重建覆盖。' };
  }
  const activePhases = getActiveBlueprintPhases(bp);
  if (activePhases.length === 0 || !['ready', 'executing'].includes(bp.status)) {
    return { error: '蓝图全部阶段已结束或不可执行，无可用切片。' };
  }
  const live = new Set([...(hierarchy?.activeSwarmWorkers || []), ...(hierarchy?.activeSubagents || [])]
    .map(worker => worker.agentName.toLowerCase()));
  const slices = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
  const writerNames = new Set(slices.map(s => String(s.owner || '').toLowerCase()).filter(Boolean));
  for (const att of (bp.runtime?.attempts || [])) {
    if (['implement', 'freeze', 'repair'].includes(att.mode) && att.memberName) {
      writerNames.add(String(att.memberName).toLowerCase());
    }
  }
  for (const ev of Object.values(bp.runtime?.sliceEvidence || {})) {
    for (const n of [...(ev?.authors || []), ...(ev?.repairers || []), ...(ev?.repairAuthorized || [])]) {
      if (n) writerNames.add(String(n).toLowerCase());
    }
  }
  const schedule = getBlueprintSchedule(bp);
  const claims = [];
  // 仅允许尚未实际通过派工工具下发（requestId === attemptId）的 repair 授权进入新派工，防止不同 requestId 重复派发同一修复切片
  const repairAttempts = (bp.runtime?.attempts || []).filter(
    att => att.mode === 'repair' && att.status === 'reserved' && (!att.requestId || att.requestId === att.attemptId)
  );

  for (const { name, model, task } of members) {
    if (!name) return { error: '派工须显式指定 swarm.name 或 invoke_subagent.Role，精确匹配当前切片 owner 或已授权修复成员。' };
    if (live.has(name.toLowerCase())) return { error: `成员 ${name} 仍在途，请点名复用，禁止重派。` };
    const observer = isSwarmSystemRoleName(name);
    const matchedRepair = repairAttempts.find(att => att.memberName.toLowerCase() === name.toLowerCase());
    const role = /^\[readonly\]\s*\r?\nTG-TASK (review|final|visual|verify) ([\w.-]+)(?:\s|$)/.exec(args.brief || '');
    if (role && !slices.some(s => s.id === role[2]) && !bp.phases.some(p => p.id === role[2])) return { error:'只读任务未绑定本工程的阶段或切片' };
    if (!direct && !matchedRepair && (role || observer || REVIEW_ONLY_NAME_RE.test(name))) {
      if (members.length !== 1 || task != null || !readonlyHeader(args.brief) || hasScope(args) ||
          writerNames.has(name.toLowerCase())) {
        return { error: '独立审查和系统观察员须只读单派，brief 首行 [readonly]，不得含写范围或与任意作者/修复者重名。' };
      }
      const expected = observer ? roles.monitor : (role?.[1] === 'visual' || /^visual[-_]?\d+$/i.test(name)) ? roles.visualReviewer : roles.codeReviewer;
      if (!isSameNormalizedModel(model, expected)) return { error: `只读角色模型档位须为 ${expected}。` };
      return { claims: [] };
    }
    if (bp.orchestration !== 'hybrid' && bp.orchestration !== (direct ? 'subagent' : 'swarm')) {
      return { error: `当前蓝图编排为 ${bp.orchestration}，不允许通过该工具派发实施切片。` };
    }
    if (isSwarmSystemRoleName(name)) {
      return { error: `系统观察员 ${name} 不可分配可写实施切片。` };
    }
    if (hasScope(args) || hasScope(task)) {
      return { error: `切片写范围由蓝图 writeScopes 唯一指定，禁止在派工参数中另传范围。` };
    }

    // 优先匹配已获受控修复权的 repair 预占
    if (matchedRepair) {
      const found = findBlueprintSlice(bp, matchedRepair.sliceId);
      if (!found || found.slice.status !== 'in_progress') {
        return { error: `修复授权 ${matchedRepair.attemptId} 对应切片状态已变更，请先对账。` };
      }
      if (claims.some(c => c.slice.id === found.slice.id)) {
        return { error: `切片 ${found.slice.id} 在同批中重复派工。` };
      }
      const requested = direct ? subagentModel(args, bp.activeConversationId, ctx.appDataDir) : model;
      if (matchedRepair.model && !isSameNormalizedModel(requested, matchedRepair.model)) {
        return { error: `修复切片 ${found.slice.id} 要求模型档位 ${matchedRepair.model}，请求档位不符。` };
      }
      claims.push({
        slice: found.slice,
        phaseId: found.phase.id,
        sharedFiles: found.phase.stages?.freeze?.sharedFiles || [],
        mode: 'repair',
        memberName: name,
        model: requested,
        repairAttemptId: matchedRepair.attemptId
      });
      continue;
    }

    const readyItem = schedule.ready.find(item => item.owner === name);
    if (!readyItem) {
      const inProg = schedule.inProgress.find(item => item.owner === name);
      if (inProg) return { error: `切片 ${inProg.id} 已在途，禁止重复派工，请回查实际成员。` };
      const blockedItem = schedule.blocked.find(item => item.owner === name);
      if (blockedItem) {
        const reasons = (blockedItem.blockedBy || []).map(b => b.reason).filter(Boolean).slice(0, 2).join('；');
        return { error: `切片 ${blockedItem.id} 尚未就绪：${reasons || '依赖或资源未满足'}。` };
      }
      return { error: `成员 ${name} 不是当前全图就绪切片的 owner，请核对依赖、资源锁及写范围。` };
    }
    const slice = readyItem.slice;
    if (slice.executor) return { error: '外部实施切片须通过 reserve-dragon 预留，不能派给宿主成员。' };
    if (slice.status !== 'pending' || claims.some(c => c.slice.id === slice.id)) {
      return { error: `切片 ${slice.id} 已在途、结束或重复。请先核对实际成员与工作树，未确认撤销前禁止重派。` };
    }
    const expected = slice.tier === 'L1' ? roles.l1Core : slice.transfer ? roles.fixer : roles.l2Worker;
    const requested = direct ? subagentModel(args, bp.activeConversationId, ctx.appDataDir) : model;
    if (!isSameNormalizedModel(requested, expected)) {
      return { error: `切片 ${slice.id} 要求 ${slice.tier} 模型档位 ${expected}，请求档位不符或无法核实；pro 不等于 Neon。` };
    }
    const ownerPhase = bp.phases.find(p => p.id === readyItem.phaseId);
    claims.push({
      slice,
      phaseId: readyItem.phaseId,
      sharedFiles: ownerPhase?.stages?.freeze?.sharedFiles || [],
      mode: slice.kind === 'freeze' ? 'freeze' : 'implement',
      memberName: name,
      model: requested,
      repairAttemptId: ''
    });
  }

  // 同批写写、读写、负责人与资源互斥原子预检（全过才放行）
  if (claims.length > 1) {
    const batchCheck = checkBatchDispatchConflicts(claims.map(c => c.slice), { checkWriteScopesConflict });
    if (!batchCheck.ok) {
      return { error: `同批派工存在范围或资源冲突，整批未派工：${batchCheck.error}` };
    }
  }
  const capacity = capacityError(bp, schedule, ctx.dispatchInputs, claims);
  return capacity ? { error: capacity } : { claims };
}

function checkDispatch(bp, members, args, direct, hierarchy, ctx) {
  if (isV2Blueprint(bp)) return checkDispatchV2(bp, members, args, direct, hierarchy, ctx);
  const phase = getActiveBlueprintPhase(bp);
  const { roles, requireExplicitSwarmModel } = ctx.settings.modules.quotaGuard.modelRouting;
  if (!direct && requireExplicitSwarmModel && !normalizeModelId(args.model)) {
    return { error: '请显式指定顶层模型 model；不能仅在 tasks 内声明模型。' };
  }
  const validation = validateBlueprint(bp);
  if (!validation.ok) return { error: `蓝图体检未通过：${validation.errors[0]}` };
  if (validation.needsConfirmation || bp.approvalHash !== computeBlueprintHash(bp)) {
    return { error: '蓝图有待确认项或审批指纹不符，请先对账，禁止重建覆盖。' };
  }
  if (!phase || !['pending', 'in_progress'].includes(phase.status) || phase.stages.land.status === 'completed') {
    return { error: '蓝图当前阶段已结束，无可执行切片。' };
  }
  if (phase.stages.freeze.status !== 'completed') return { error: 'Wave 0 冻结门禁：请先由主会话冻结共享契约并推进 freeze。' };
  const live = new Set([...(hierarchy?.activeSwarmWorkers || []), ...(hierarchy?.activeSubagents || [])]
    .map(worker => worker.agentName.toLowerCase()));
  const slices = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
  const build = phase.stages.build;
  const ready = getBlueprintDispatchWindow(bp);
  const claims = [];
  for (const { name, model, task } of members) {
    if (!name) return { error: '派工须显式指定 swarm.name 或 invoke_subagent.Role，精确匹配当前切片 owner。' };
    if (live.has(name.toLowerCase())) return { error: `成员 ${name} 仍在途，请点名复用，禁止重派。` };
    const observer = isSwarmSystemRoleName(name);
    if (!direct && (observer || /^(?:reviewer|final|visual)-\d+$/.test(name))) {
      if (members.length !== 1 || task != null || !readonlyHeader(args.brief) || hasScope(args) ||
          slices.some(s => s.owner.toLowerCase() === name.toLowerCase())) {
        return { error: '独立审查和系统观察员须只读单派，brief 首行 [readonly]，不得含写范围或与作者重名。' };
      }
      const expected = observer ? roles.monitor : name.startsWith('visual-') ? roles.visualReviewer : roles.codeReviewer;
      if (!isSameNormalizedModel(model, expected)) return { error: `只读角色模型档位须为 ${expected}。` };
      return { claims: [] };
    }
    if (bp.orchestration !== 'hybrid' && bp.orchestration !== (direct ? 'subagent' : 'swarm')) {
      return { error: `当前蓝图编排为 ${bp.orchestration}，不允许通过该工具派发实施切片。` };
    }
    const slice = ready.find(s => s.owner === name);
    if (!slice && build.waves.some(w => w.slices.some(s => s.owner === name && s.status === 'in_progress'))) {
      return { error: '切片已在途，禁止重复派工，请回查实际成员。' };
    }
    if (!slice || !['pending', 'in_progress'].includes(build.status) || isSwarmSystemRoleName(name)) {
      return { error: `成员 ${name} 不是当前可执行切片的 owner，请核对依赖及写范围。请核对 swarm.name / invoke_subagent.Role，批量按 name-1…name-N 或 tasks[].name 匹配。` };
    }
    if (slice.status !== 'pending' || claims.includes(slice)) {
      return { error: `切片 ${slice.id} 已在途、结束或重复。请先核对实际成员与工作树，未确认撤销前禁止重派。` };
    }
    if (hasScope(args) || hasScope(task)) return { error: `切片 ${slice.id} 写范围由蓝图 writeScopes 唯一指定，禁止另传范围。` };
    const expected = slice.tier === 'L1' ? roles.l1Core : slice.transfer ? roles.fixer : roles.l2Worker;
    const requested = direct ? subagentModel(args, bp.activeConversationId, ctx.appDataDir) : model;
    if (!isSameNormalizedModel(requested, expected)) {
      return { error: `切片 ${slice.id} 要求 ${slice.tier} 模型档位 ${expected}，请求档位不符或无法核实；pro 不等于 Neon。` };
    }
    claims.push(slice);
  }
  return { claims };
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/hook-dispatch.mjs 打包后位于 <plugin>/dist/
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    // 源码运行时位于 src/modules/quota-guard/
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略路径探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

export function resolveBlueprintCliPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/dist/blueprint-cli.mjs`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'blueprint-cli.mjs').replace(/\\/g, '/');
}

export function resolveSwarmPlaybookPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/swarm-playbook/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'swarm-playbook', 'SKILL.md').replace(/\\/g, '/');
}

/**
 * 构建 PreInvocation 通道 A 的 Swarm 次级手册 + 蓝图 CLI 与状态锚点（简洁高密度；子成员只给角色级精简提醒）
 */
export function buildSwarmPlaybookAnchor(payload, ctx, bp, { isChild = false, agentName = '', schedule: currentSchedule } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow || {};
  const playbookPath = resolveSwarmPlaybookPath();
  const cliPath = resolveBlueprintCliPath();
  if (bp === undefined) {
    const bpPath = resolveBlueprintPath(String(payload?.conversationId || ''), {
      workspaceRoot: resolveWorkspaceHintFromPayload(payload),
      workspacePaths: payload?.workspacePaths,
      cwd: payload?.cwd,
      dataDir,
      now
    });
    bp = readBlueprint(bpPath);
  }

  if (isChild) {
    const label = agentName ? `(${agentName})` : '';
    const activeIds = bp
      ? (isV2Blueprint(bp) ? getActiveBlueprintPhases(bp).map(p => p.id) : [getActiveBlueprintPhase(bp)?.id].filter(Boolean))
      : [];
    const phaseTag = activeIds.length > 0 ? ` [${activeIds.join('/')}]` : '';
    const v2Lock = bp && isV2Blueprint(bp) ? '；严禁越出本切片 writeScopes 或跳过独立复核自签放行' : '';
    return [
      `【天工工程成员提醒${label}${phaseTag}】只改本切片授权范围内的文件与测试，完成核验后精简回报改了什么、测了什么、未解风险${v2Lock}。`,
      `- 遇缺环境/缺凭证/契约冲突时必须如实回报 BLOCKED/PARTIAL，禁止静默 Mock 或伪造通过。`
    ].join('\n');
  }

  const lines = [
    `【天工工程编排与蓝图锚点】详细依赖驱动编排细则请按需 read_file：${playbookPath}`,
    `- 蓝图前置门禁: ${sw.requireBlueprintGate !== false ? '开启（只读摸底+环境核查后运行蓝图 CLI 体检落盘；无歧义且环境就绪直接开干，逃生口 #skip-plan）' : '关闭'}`,
    `- 确定性蓝图 CLI: node "${cliPath}" <init|validate|approve|migrate|advance|grant-repair|confirm|resource|status|close>`
  ];

  if (bp) {
    if (isV2Blueprint(bp)) {
      const activePhases = getActiveBlueprintPhases(bp);
      const schedule = currentSchedule || getBlueprintSchedule(bp);
      const phaseList = activePhases.length > 0 ? activePhases.map(p => `${p.id}(${p.status})`).join('、') : '无';
      const frozenCids = Object.entries(bp.runtime?.contracts || {})
        .filter(([, c]) => c?.status === 'frozen' && !c?.invalidated)
        .map(([cid]) => cid);
      lines.push(
        `- 当前蓝图 (${BLUEPRINT_REL_PATH} v${bp.version}): 状态=${bp.status} | 活跃阶段=${phaseList} | 代际=${bp.runtime?.generation || 1} | 主规划写锁=${bp.runtime?.coordinatorWriteLocked ? '已锁(禁直写业务代码)' : '未锁'} | 自动接力=${bp.relay.linked ? '已联动' : '未启用'}`
      );
      if (frozenCids.length > 0) lines.push(`- 已冻结契约：${frozenCids.slice(0, 8).join('、')}`);
      if (bp.orchestration) {
        if (schedule.report) {
          lines.push(...schedule.report.lines);
          if (!bp.paused && ['executing','ready'].includes(bp.status)) {
            lines.push(...readingBrief(bp, schedule, activePhases[0]?.id));
            lines.push('跨阶段按最新批次补位，不等无关慢线。拆分先用 revise --dry-run 预演，未批不改图。');
          }
        }
        lines.push(`- 编排=${bp.orchestration}${bp.paused ? '（已暂停）' : ''}。按 owner 与配置档位派工；主规划者不直接改业务代码，拒绝/超时先对账不重派。`);
      }
    } else {
      const activePhase = getActiveBlueprintPhase(bp);
      const st = activePhase?.stages;
      const stageSummary = st
        ? `freeze=${st.freeze.status}, build=${st.build.status}, review=${st.review.status}, verify=${st.verify.status}, land=${st.land.status}`
        : '无阶段';
      lines.push(
        `- 当前工作区蓝图 (${BLUEPRINT_REL_PATH}): 状态=${bp.status} | 类型=${bp.kind} | 活跃阶段=${activePhase ? `${activePhase.id}(${activePhase.title})` : '-'} [${stageSummary}] | 自动接力=${bp.relay.linked ? '已联动' : '未启用'}`
      );
      if (bp.orchestration) {
        const ready = getBlueprintDispatchWindow(bp);
        if (ready.length) lines.push('- 就绪：' + ready.slice(0, 8).map(s => s.id + '→' + s.owner).join('、') + '。仅本批就绪项可派，不等无关慢线。');
        lines.push(`- 编排=${bp.orchestration}${bp.paused ? '（已暂停）' : ''}。swarm.name / invoke_subagent.Role 精确匹配已就绪 pending 切片 owner，按配置传模型。派工即占用；拒绝或超时先对账，不重派。`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * PreToolUse 派工闸：只读预研在调用方分流；新工程蓝图按批次原子预占，旧图沿用原阶段协议。
 */
export function evaluateBlueprintPreToolSpawnGate(payload, args, ctx, { getHierarchy, prepareReservation } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if ((!sw || sw.requireBlueprintGate === false) && !currentEngineering(payload, ctx)) return null;

  const conversationId = String(payload?.conversationId || '');
  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan') && !getBlueprintBinding(conversationId,ctx)?.engineeringId && !currentEngineering(payload, ctx)) return null;

  const direct = String(payload?.toolCall?.name || '').trim().toLowerCase() === 'invoke_subagent';
  const workerName = String(args?.name || '').trim();
  const target = `${direct ? 'invoke_subagent' : 'swarm.add'}(${workerName || 'unnamed'})`;
  const deny = (detail, rule = 'require_swarm_blueprint') => {
    appendEvent({ ts: now, event: 'PreToolUse', rule, action: 'deny', conversationId, target, reason: detail }, { dataDir });
    return { decision: 'deny', reason: `【天工 Swarm 蓝图前置门禁】${target} 整批未派工：${detail}` };
  };
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = conversationId ? getBlueprintBinding(conversationId, { dataDir, now }) : null;
  if (!wsHint && !binding) return null;
  const members = collectDispatchMembers(args, direct);
  if (!members) return deny('派工参数不明确：直接子代理只接受单派；蜂群 tasks 与 n 数量必须一致，限 1–50 名，禁止嵌套批次。');
  const workerNames = members.map(m => m.name);
  const hierarchy = getHierarchy?.();
  if (hierarchy?.self?.isChild || (payload?.rootConversationId && payload.rootConversationId !== conversationId)) {
    return deny('请由根主会话统一派工；子会话仅可直接派发只读预研。');
  }
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(p => typeof p === 'string' && p.trim()) : [];
  const roots = workspacePaths.length ? workspacePaths : [wsHint];
  if (binding && (!binding.workspaceRoot || !roots.some(root => root && !relative(root, binding.workspaceRoot)))) {
    return deny('当前工作区与已绑定的蓝图工作区不符，先核对项目和在途成员，禁止跨仓复用。');
  }

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const wsDisplay = (binding?.workspaceRoot || wsHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const playbookPath = resolveSwarmPlaybookPath();

  const bp = readBlueprint(bpPath);
  if (!bp && !binding && !existsSync(bpPath) && direct && args.typeName === 'self' && !hasScope(args) &&
      !(hierarchy?.activeSwarmWorkers?.length || hierarchy?.activeSubagents?.some(s => !READ_ONLY_OR_SANDBOX_SUBAGENTS.has(s.agentName.toLowerCase()))) &&
      (readonlyHeader(args.brief) || /^只读(?:代码)?(?:审查|复核|盲审)[：:\s]/.test(args.brief))) return null;
  if (!bp || ['completed', 'abandoned'].includes(bp.status)) {
    const state = bp ? `蓝图状态为 ${bp.status}` : `工作区缺少有效 ${BLUEPRINT_REL_PATH}`;
    return deny([
      `${state}。先核对现有计划归属，只读预研用 invoke_subagent research。`,
      `工程派工先绑定当前会话：node "${cliPath}" init --workspace "${wsDisplay}"${convArg} --file "<蓝图JSON路径>"`,
      `详见 ${playbookPath}；纯调研蜂群用 kind: research。`
    ].join('\n'));
  }
  if (requiresMigration(bp) || (binding?.engineeringId && (bp.kind !== 'engineering' || bp.id !== binding.engineeringId))) {
    return deny('工程未启用强制取证或与本地绑定不一致，请先核对原工程并在安全点 migrate，不能按普通计划放行。');
  }
  if (bp.activeConversationId && bp.activeConversationId !== conversationId) {
    return deny('工作区蓝图归属其他会话，禁止覆盖或代派，请先核对原会话和在途成员。');
  }
  if (!conversationId || !binding || relative(binding.blueprintPath, bpPath) || (bp.orchestration && !bp.activeConversationId)) {
    return deny('当前会话尚未绑定该蓝图，请先核对计划归属和会话编号，不得直接接管。');
  }
  if (!bp.workspaceRoot || relative(binding.workspaceRoot, bp.workspaceRoot)) return deny('蓝图工作区与当前会话绑定不符。');
  if (bp.paused) return deny('蓝图已暂停，先核对在途状态并按用户意愿恢复。');

  // 2) 蓝图处于草稿态或待人工确认态（有需求歧义/架构分叉/真机环境缺口）
  if (bp.status === 'draft' || bp.status === 'needs_confirmation') {
    const validation = validateBlueprint(bp);
    const details = bp.status === 'needs_confirmation'
      ? (bp.confirmationReasons.length > 0 ? bp.confirmationReasons : validation.confirmationReasons)
      : validation.errors;
    const reason = bp.status === 'needs_confirmation'
      ? [
          `【天工 Swarm 蓝图待确认】当前蓝图（${BLUEPRINT_REL_PATH}）存在需用户拍板项，暂拦截 ${target}：`,
          ...(details.length > 0 ? details.map((d) => `- ${d}`) : ['- 蓝图处于 needs_confirmation 态']),
          `请先向用户精准确认上述分叉或降级预期；用户同意后运行以下命令解锁派工：`,
          `  node "${cliPath}" approve --workspace "${wsDisplay}"${convArg}`,
          '（已绑定的工程必须核对授权，跳过提醒不会改变写权）'
        ].join('\n')
      : [
          `【天工 Swarm 蓝图体检未通过】当前蓝图处于 draft 态，请先修复以下校验错误并重新 init：`,
          ...(details.length > 0 ? details.map((d) => `- ${d}`) : ['- 蓝图校验未通过']),
          `  node "${cliPath}" init --workspace "${wsDisplay}"${convArg} --file "<蓝图JSON路径>"`
        ].join('\n');

    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'require_swarm_blueprint',
      action: 'deny',
      conversationId,
      target: `${target} [${bp.status}]`,
      reason: bp.status === 'needs_confirmation'
        ? `蓝图存在待确认项：${details.slice(0, 2).join('；')}`
        : `蓝图体检未通过：${details.slice(0, 2).join('；')}`
    }, { dataDir });

    return { decision: 'deny', reason };
  }

  if (bp.orchestration) {
    // 静默探测只读；真实派工在同一把计划锁内重新检查身份、依赖、资源、代际和整批归属。
    // 派出不等于完成：超时也保留预占，先核实退役状态再通过受控交接重新授予写权。
    const isV2 = isV2Blueprint(bp);
    const requestId = String(payload?.toolCall?.id || payload?.requestId || '').trim();
    const expectedGeneration = isV2 ? (bp.runtime?.generation || 1) : 1;

    // 顺序幂等重发检查：仅对仍处于活跃租约（reserved/confirmed）且切片仍在 in_progress 的同 requestId 放行，防止终态租约重放绕过
    if (isV2 && requestId) {
      const existingByReq = (bp.runtime?.attempts || []).filter(
        a => !a.executor && a.requestId === requestId &&
          (a.generation || 1) === expectedGeneration &&
          a.rootConversationId === conversationId &&
          ['reserved', 'confirmed'].includes(a.status)
      );
      if (existingByReq.length === members.length && existingByReq.every((a, idx) => a.memberName === members[idx].name)) {
        const claimItems = existingByReq.map(a => findBlueprintSlice(bp, a.sliceId)).filter(Boolean);
        if (claimItems.length === existingByReq.length && claimItems.every(x => x.slice.status === 'in_progress')) {
          ctx.onReserved?.(
            claimItems.map(x => x.slice),
            claimItems.map(x => x.phase.stages?.freeze?.sharedFiles || []), bp
          );
          return null;
        }
      }
    }

    const checking = { ...ctx, dispatchInputs: dispatchInputs(bp, ctx) };
    const check = current => checkDispatch(current, members, args, direct, hierarchy, checking);
    const initial = check(bp);
    if (initial.error) return deny(initial.error);
    if (!initial.claims.length || !prepareReservation) return null;
    const isRepairBatch = isV2 && initial.claims.every(c => c.mode === 'repair');
    prepareReservation(() => {
      const result = updateBlueprint(bpPath, current => {
        if (!current || current.id !== bp.id || current.activeConversationId !== conversationId ||
            current.workspaceRoot !== bp.workspaceRoot || current.approvalHash !== bp.approvalHash ||
            current.orchestration !== bp.orchestration || current.paused || !['ready', 'executing'].includes(current.status)) {
          return { meta: { error: '派工时蓝图归属、审批或状态已变化，请重新核对，禁止自动重派。' } };
        }
        if (isV2Blueprint(current)) {
          const curGen = current.runtime?.generation || 1;
          if (curGen !== expectedGeneration) {
            return { meta: { error: `蓝图控制权代际已变更（预期 ${expectedGeneration}，当前 ${curGen}），禁止旧根继续预占。` } };
          }
          // 幂等重复请求识别：仅对活跃态同 requestId + 同代际放行
          if (requestId) {
            const existingByReq = (current.runtime?.attempts || []).filter(
              a => !a.executor && a.requestId === requestId &&
                (a.generation || 1) === curGen &&
                a.rootConversationId === conversationId &&
                ['reserved', 'confirmed'].includes(a.status)
            );
            const initSliceIds = initial.claims.map(c => c.slice.id);
            if (existingByReq.length === initSliceIds.length && existingByReq.every((a, idx) => a.sliceId === initSliceIds[idx])) {
              return { blueprint: null, meta: { idempotent: true, claims: initSliceIds } };
            }
          }
          const { claims, error } = check(current);
          if (error) return { meta: { error } };
          if (claims.length !== initial.claims.length || claims.some((c, i) => c.slice.id !== initial.claims[i].slice.id)) {
            return { meta: { error: '派工时切片就绪集已切换，请重新核对调度队列。' } };
          }
          if (!current.runtime) current.runtime = { generation: 1, coordinatorWriteLocked: false, previousRoots: [], baseline: {}, contracts: {}, attempts: [], activeResources: {}, sliceEvidence: {}, phaseEvidence: {} };
          // 沿实际前置关系核本地检查点，未依赖的并行线不因其它切片过期而停工。
          const graph = collectBlueprintGraph(current);
          const required = new Set();
          const visit = slice => {
            const phase = current.phases.find(p => p.stages.build.waves.some(w => w.slices.includes(slice)));
            const deps = [...slice.dependsOn];
            for (const token of [...slice.requires, ...(slice.kind === 'freeze' ? [] : phase?.requires || [])]) {
              const [kind,id] = token.split(':');
              if (kind === 'accepted') deps.push(id);
              if (kind === 'landed') deps.push(...(graph.phasesById.get(id)?.sliceIds || []));
              if (kind === 'contract') for (const producer of graph.contractProducers.get(id) || []) if (producer.type === 'slice') deps.push(producer.id);
            }
            for (const id of deps) if (!required.has(id)) {
              required.add(id);
              const parent = graph.slicesById.get(id)?.slice;
              if (parent) visit(parent);
            }
          };
          for (const item of claims) visit(item.slice);
          if (required.size) {
            const proof = verifyStoredDelivery(current, { dataDir, now, match: matchPathToScopes, sliceIds: required });
            if (!proof.ok) return {meta:{error:proof.message}};
          }
          // 原子全量资源预检（全过才占，不部分持有）
          const activeResources = current.runtime.activeResources || {};
          for (const item of claims) {
            for (const resKey of (item.slice.resources || [])) {
              const holder = activeResources[resKey];
              if (holder && holder.holderId !== item.slice.id) {
                return { meta: { error: `资源 ${resKey} 已被 ${holder.holderId} 占用，整批未派工。` } };
              }
            }
          }
          for (const item of claims) {
            const targetPhase = current.phases.find(p => p.id === item.phaseId);
            item.slice.status = 'in_progress';
            if (targetPhase) {
              targetPhase.status = 'in_progress';
              targetPhase.stages.build.status = 'in_progress';
            }
            if (item.mode === 'repair' && item.repairAttemptId) {
              const att = (current.runtime.attempts || []).find(a => a.attemptId === item.repairAttemptId);
              if (att) {
                // 无论宿主是否提供 requestId，都改写为非 attemptId 的派工号，彻底阻断空 requestId 二次重派同一修复租约
                att.requestId = requestId || `req-${randomUUID().slice(0, 12)}`;
                if (item.model) att.model = item.model;
                att.requestedAt = now;
              }
            } else {
              current.runtime.attempts.push({
                attemptId: `att-${randomUUID().slice(0, 12)}`,
                sliceId: item.slice.id,
                phaseId: item.phaseId,
                rootConversationId: conversationId,
                generation: curGen,
                plannedOwner: item.slice.owner,
                memberName: item.memberName,
                memberIdentity: '',
                model: item.model || '',
                mode: item.mode,
                writeScopes: [...item.slice.writeScopes],
                inputs: [...(item.slice.inputs || [])],
                resources: [...(item.slice.resources || [])],
                status: 'reserved',
                requestId: requestId || `req-${randomUUID().slice(0, 12)}`,
                requestedAt: now,
                confirmedAt: 0,
                endedAt: 0,
                handoverReason: '',
                snapshotBefore: '',
                snapshotAfter: ''
              });
            }
            for (const resKey of (item.slice.resources || [])) {
              activeResources[resKey] = {
                holderId: item.slice.id,
                owner: item.memberName,
                acquiredAt: now,
                generation: curGen
              };
            }
          }
          current.runtime.activeResources = activeResources;
          current.runtime.coordinatorWriteLocked = true;
          current.status = 'executing';
          current.updatedAt = now;
          return {
            blueprint: current,
            meta: { claims: claims.map(c => ({ id: c.slice.id, phaseId: c.phaseId })) }
          };
        }

        const { claims, error } = check(current);
        if (error) return { meta: { error } };
        if (claims.length !== initial.claims.length || claims.some((slice, i) => slice.id !== initial.claims[i].id)) {
          return { meta: { error: '派工时切片已切换，请核对当前波次。' } };
        }
        for (const slice of claims) slice.status = 'in_progress';
        const phase = getActiveBlueprintPhase(current);
        phase.status = 'in_progress';
        phase.stages.build.status = 'in_progress';
        current.status = 'executing';
        current.updatedAt = now;
        return { blueprint: current, meta: { claims: claims.map(slice => slice.id) } };
      });
      if (result.meta?.ok === false) return deny(result.meta.message || result.meta.code);
      if (result.meta?.error) return deny(result.meta.error);
      if (result.updated) {
        if (isV2Blueprint(result.blueprint)) {
          const claimItems = result.meta.claims.map(({ id }) => findBlueprintSlice(result.blueprint, id)).filter(Boolean);
          ctx.onReserved?.(
            claimItems.map(x => x.slice),
            claimItems.map(x => x.phase.stages?.freeze?.sharedFiles || []), result.blueprint
          );
        } else {
          const phase = getActiveBlueprintPhase(result.blueprint);
          const byId = new Map(phase.stages.build.waves.flatMap(w => w.slices.map(s => [s.id, s])));
          ctx.onReserved?.(result.meta.claims.map(id => byId.get(id)), phase.stages.freeze.sharedFiles);
        }
        syncExecutionBoardFile(result.blueprint);
      } else if (result.meta?.idempotent) {
        const claimItems = result.meta.claims.map(id => findBlueprintSlice(bp, id)).filter(Boolean);
        ctx.onReserved?.(
          claimItems.map(x => x.slice),
          claimItems.map(x => x.phase.stages?.freeze?.sharedFiles || []), bp
        );
      }
      return null;
    }, { mode: isRepairBatch ? 'repair' : 'implementation' });
    return null;
  }

  if (direct && bp.kind === 'research') return deny('纯调研蓝图不允许可写子代理，预研请用 research。');
  // 老工程图保留 Wave 0 专员与同波碰撞校验，不强加新的 owner、模型或派工状态协议。
  if (bp.kind === 'engineering') {
    const activePhase = getActiveBlueprintPhase(bp);
    const freeze = activePhase?.stages?.freeze;
    const hasFreezeItems = Boolean(
      freeze && ((freeze.sharedFiles?.length || 0) > 0 || (freeze.contracts?.length || 0) > 0)
    );
    const isAllWave0 = workerNames.length > 0
      ? workerNames.every((n) => WAVE0_WORKER_NAME_RE.test(n) || isSwarmSystemRoleName(n))
      : WAVE0_WORKER_NAME_RE.test(workerName);
    if (
      hasFreezeItems &&
      freeze.status !== 'completed' &&
      freeze.status !== 'skipped' &&
      !isAllWave0
    ) {
      const sharedHint = (freeze.sharedFiles || []).slice(0, 5).join('、') || (freeze.contracts || []).slice(0, 3).join('、');
      const reason = [
        `【天工 Wave 0 冻结门禁】阶段 ${activePhase.id} 声明了待冻结的共享契约/文件（${sharedHint}），当前 freeze 状态仍为 pending，拦截直接并行派工 "${workerName || 'unnamed'}"。`,
        '请先由主协调者（或命名为 wave0-*/freeze-* 的前置攻坚切片）完成共享契约落盘并推进状态：',
        `  node "${cliPath}" advance --workspace "${wsDisplay}"${convArg} --phase "${activePhase.id}" --stage freeze --status completed`,
        '（如确需跳过请在消息中加入 #skip-plan）'
      ].join('\n');

      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'block_blueprint_wave0_unfrozen',
        action: 'deny',
        conversationId,
        target: `${activePhase.id} -> ${target}`,
        reason: `Wave 0（freeze）尚未完成即尝试并行派工（${sharedHint}）`
      }, { dataDir });

      return { decision: 'deny', reason };
    }

    // 4) 同波 writeScopes 碰撞前移拦截（覆盖单派与 tasks/n 批量派工）
    const briefText = String(args?.brief || '');
    const conflictCandidates = workerNames.length > 0 ? workerNames : [workerName];
    const conflicts = [];
    const seenConflictKeys = new Set();
    for (const candidateName of conflictCandidates) {
      for (const c of findBlueprintSliceConflictsForAdd(bp, candidateName, briefText)) {
        const key = `${c.waveId}::${c.sliceId}::${c.peerSliceId}`;
        if (!seenConflictKeys.has(key)) {
          seenConflictKeys.add(key);
          conflicts.push(c);
        }
      }
    }
    if (conflicts.length > 0) {
      const desc = conflicts
        .slice(0, 3)
        .map((c) => `${c.waveId} 中 ${c.sliceId} 与 ${c.peerSliceId}(${c.peerOwner}) 重叠：${c.overlaps.map((o) => `${o.scopeA} ∩ ${o.scopeB}`).join(', ')}`)
        .join('；');
      const reason = [
        `【天工写范围碰撞拦截】检测到即将派发的 worker "${workerName}" 与蓝图同波其他切片存在 writeScopes 冲突：`,
        `- ${desc}`,
        '请先调整蓝图切片文件所有权或拆到先后波次并通过 blueprint-cli init 重新体检后再派工（逃生口 #skip-plan）。'
      ].join('\n');

      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'block_blueprint_scope_conflict',
        action: 'deny',
        conversationId,
        target,
        reason: `同波 writeScopes 冲突：${desc}`
      }, { dataDir });

      return { decision: 'deny', reason };
    }
  }

  return null;
}

function extractWriteTargetPaths(toolName, args, fallbackRoot) {
  const paths = [];
  const baseCwd = String(args?.cwd || fallbackRoot || '').trim();
  const pushOne = (raw, cwdOverride = baseCwd) => {
    const clean = String(raw || '').trim();
    if (!clean) return false;
    paths.push(isAbsolute(clean) ? resolve(clean) : (cwdOverride ? resolve(cwdOverride, clean) : resolve(clean)));
    return true;
  };
  const pushSentinel = () => {
    if (fallbackRoot) paths.push(resolve(fallbackRoot, '<unparseable-write-target>'));
  };
  const isBatchTool = toolName === 'mcp_agy-fast_fast_apply_edits' ||
    toolName === 'mcp__agy-fast__fast_apply_edits' ||
    toolName === 'fast_apply_edits' ||
    toolName === 'call_mcp_tool';
  if (isBatchTool) {
    let inner = args;
    if (toolName === 'call_mcp_tool') {
      const rawInner = args?.Arguments ?? args?.arguments;
      if (typeof rawInner === 'string') {
        try {
          inner = JSON.parse(rawInner);
        } catch {
          // 截断或非法 JSON 必须无条件附加哨兵路径（Fail-Closed），严禁前半段命中白名单就放行
          for (const m of rawInner.matchAll(/"(?:path|Path|filePath|AbsolutePath)"\s*:\s*"([^"]+)"/g)) {
            pushOne(m[1], baseCwd);
          }
          pushSentinel();
          return paths;
        }
      } else {
        inner = rawInner;
      }
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        pushSentinel();
        return paths;
      }
      const innerToolName = String(args?.ToolName || args?.toolName || '').trim().toLowerCase();
      if (!innerToolName.includes('apply_edits')) {
        return extractWriteTargetPaths(innerToolName, inner, fallbackRoot);
      }
    }
    const innerCwd = String(inner?.cwd || baseCwd || '').trim();
    let edits = inner?.edits;
    if (typeof edits === 'string') {
      try {
        edits = JSON.parse(edits);
      } catch {
        for (const m of edits.matchAll(/"(?:path|Path|filePath|AbsolutePath)"\s*:\s*"([^"]+)"/g)) {
          pushOne(m[1], innerCwd);
        }
        pushSentinel();
        return paths;
      }
    }
    if (!Array.isArray(edits) || edits.length === 0) {
      pushSentinel();
      return paths;
    }
    for (const item of edits) {
      const ok = pushOne(item?.path ?? item?.Path ?? item?.filePath ?? item?.AbsolutePath, innerCwd);
      if (!ok) pushSentinel();
    }
    return paths;
  }
  const pushedDirect = pushOne(args?.Path ?? args?.path ?? args?.TargetFile ?? args?.targetFile ?? args?.AbsolutePath ?? args?.file_path ?? args?.filePath);
  if (!pushedDirect && (toolName === 'apply_patch' || toolName === 'patch_file')) {
    const patchBody = String(args?.input ?? args?.patch ?? args?.diff ?? args?.content ?? '');
    for (const m of patchBody.matchAll(/^(?:\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*|\*\*\*\s+Move to:\s*|\+\+\+\s+b\/|---\s+a\/)([^\r\n]+)/gm)) {
      const candidate = String(m[1] || '').trim();
      if (candidate && candidate !== '/dev/null') pushOne(candidate, baseCwd);
    }
  }
  return paths;
}

function isCoordinatorAllowedPlanPath(absPath, workspaceRoot) {
  if (!workspaceRoot || !absPath) return true;
  const rel = relative(resolve(workspaceRoot), resolve(absPath)).replace(/\\/g, '/');
  // 工作区外部路径（如 scratch/tmp/artifact）不由主规划者写锁拦截
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return true;
  const lower = process.platform === 'win32' ? rel.toLowerCase() : rel;
  if (lower === '.tiangong' || lower.startsWith('.tiangong/')) return true;
  if (lower === '.system_generated/swarm/plan.json' || lower.endsWith('/.system_generated/swarm/plan.json')) return true;
  return false;
}

/**
 * 主规划者零业务代码写锁（PreToolUse）：
 * 进入多人可写工程编排（v2 + orchestration）后，顶层主规划者（含接力交棒后的旧根）禁止直接写入/修改工作区业务代码、测试、脚本或修补补丁；
 * 即使暂停、接力换棒后或仅剩 1 处缺陷也保持生效，直到工程蓝图完结或放弃。
 */
export function evaluateCoordinatorWriteLock(payload, args, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if ((!sw || sw.requireBlueprintGate === false) && !currentEngineering(payload, ctx)) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  if (toolName === 'call_mcp_tool') {
    const innerTool = String(args?.ToolName || args?.toolName || '').trim().toLowerCase();
    if (!/(?:apply_edits|write_file|edit_file|write_to_file|patch_file|apply_patch|replace_file_content|multi_replace_file_content)/.test(innerTool)) {
      return null;
    }
  }

  // 子工程师始终放行，写锁仅约束顶层主规划者
  if (payload?.rootConversationId && payload.rootConversationId !== conversationId) return null;
  const hierarchy = getHierarchy?.();
  if (hierarchy?.self?.isChild) return null;

  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (!wsHint && !binding) return null;

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (binding?.engineeringId && (!bp || bp.kind !== 'engineering' || binding.engineeringId !== bp.id)) {
    return { decision:'deny', reason:'工程蓝图与绑定不一致，不能解除主规划写锁。' };
  }
  if (!bp || bp.kind !== 'engineering') return null;
  if (bp.status === 'completed' && bp.activeConversationId === conversationId && binding?.engineeringId) {
    if (requiresMigration(bp) || !bp.phases.length || bp.phases.some(p => !bp.runtime.phaseEvidence[p.id]?.landed)) {
      return { decision:'deny', reason:'工程完成标记未核实，不解除主规划写锁。' };
    }
    const confirmed = verifyStoredDelivery(bp, {dataDir, now, match:matchPathToScopes});
    if (!confirmed.ok) return {decision:'deny', reason:'工程验收凭据不符：' + confirmed.message};
  }
  if (bp.status === 'completed' || bp.status === 'abandoned' || bp.status === 'draft') return null;
  const isOwnerOrPrevRoot = bp.activeConversationId === conversationId ||
    (Array.isArray(bp.runtime?.previousRoots) && bp.runtime.previousRoots.includes(conversationId));
  if (!isOwnerOrPrevRoot) return null;
  if (requiresMigration(bp)) return {decision:'deny', reason:'旧工程待迁移，先核实原写权和验收记录。'};

  const targets = extractWriteTargetPaths(toolName, args, bp.workspaceRoot || wsHint);
  const blocked = [];
  if (targets.length === 0) {
    // 写锁生效时调用任意写工具但未能解析出任何目标路径，严格 Fail-Closed 拦截
    blocked.push('<unspecified-write-target>');
  } else {
    for (const absPath of targets) {
      if (!isCoordinatorAllowedPlanPath(absPath, bp.workspaceRoot)) {
        blocked.push(relative(resolve(bp.workspaceRoot), resolve(absPath)).replace(/\\/g, '/'));
      }
    }
  }
  if (blocked.length === 0) return null;

  const sample = blocked.slice(0, 4).join('、') + (blocked.length > 4 ? ` 等 ${blocked.length} 处` : '');
  const reason = [
    `【天工主规划者代码写锁】当前会话已进入多人工程编排模式（${bp.id}），主规划者禁止直接编写或修改业务代码、测试、迁移脚本或修补补丁（命中：${sample}）。`,
    '即使仅剩 1 处缺陷或处于暂停/接力后状态，也必须通过工程师切片或 blueprint-cli grant-repair 派发工程师修改并经独立复核（仅允许修改 .tiangong/ 计划文件；单次跳过附 #skip-plan）。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'coordinator_write_lock',
    action: 'deny',
    conversationId,
    target: `${toolName}(${sample})`,
    reason: `拦截主规划者在工程编排期内直接修改工作区代码：${sample}`
  }, { dataDir });

  return { decision: 'deny', reason };
}

/**
 * Stop 蓝图闭环门禁：当顶层主会话绑定了活跃工程蓝图且尚有未闭环门禁时，精准提醒 1 次（v2 覆盖所有活跃阶段）
 */
export function evaluateBlueprintStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if ((!sw || sw.requireBlueprintGate === false) && !currentEngineering(payload, ctx)) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan')) return null;

  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (!wsHint && !binding) return null;

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (!bp || bp.kind !== 'engineering') return null;
  if (bp.status !== 'ready' && bp.status !== 'executing') return null;
  // 严格归属隔离：有 activeConversationId 时须匹配；无 activeConversationId 时仅允许已显式绑定该蓝图的会话触发，避免空 ID 通配误拦同仓普通单会话
  if (bp.activeConversationId) {
    if (bp.activeConversationId !== conversationId) return null;
  } else if (!binding || binding.blueprintPath !== bpPath) {
    return null;
  }

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  if (bp.paused || requiresMigration(bp)) return null;
  const skipReview = hasEscapeHatch(lastUserInput, '#skip-review');
  const skipVerify = hasEscapeHatch(lastUserInput, '#skip-verify');
  const missing = getIncompleteBlueprintGates(bp).filter((item) => {
    if (item.stage === 'review' && skipReview) return false;
    if (item.stage === 'verify' && skipVerify) return false;
    return true;
  });

  // 仅当已实质开始执行（任一活跃阶段 build/freeze 至少有一项已完成或进行中，或 bp.status === 'executing'）才触发收口兜底
  const activePhases = getActiveBlueprintPhases(bp);
  const activePhase = activePhases[0] || getActiveBlueprintPhase(bp);
  const hasStartedWork = bp.status === 'executing' || activePhases.some((p) =>
    p?.stages?.freeze?.status === 'completed' ||
    p?.stages?.build?.status === 'completed' ||
    p?.stages?.build?.status === 'in_progress'
  );
  if (!hasStartedWork || missing.length === 0) return null;

  const stageNames = missing.map((m) => (activePhases.length > 1 ? `${m.phaseId}.${m.stage}` : m.stage));
  const phaseIds = [...new Set(missing.map((m) => m.phaseId).filter(Boolean))];
  const phaseId = phaseIds[0] || activePhase?.id || 'phase';
  const dedupeKey = engineeringReminderKey(bp, [phaseIds, stageNames]);
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, { phaseId, phaseIds, missing: stageNames }, { dataDir, now });

  const wsDisplay = (bp.workspaceRoot || wsHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const stageLabels = {
    freeze: '契约基线冻结（freeze）',
    build: '切片实施与审改（build）',
    review: '独立审改清零（review）',
    verify: '实机流程与视觉验证（verify）',
    land: '阶段收口与基线提交（land）'
  };
  const missingDesc = missing
    .map((m) => (phaseIds.length > 1 ? `${m.phaseId}:${stageLabels[m.stage] || m.stage}` : (stageLabels[m.stage] || m.stage)))
    .join('、');

  const phaseTitleDesc = phaseIds.length > 1
    ? `多活跃阶段（${phaseIds.join('、')}）`
    : `当前活跃阶段 ${phaseId}（${activePhase?.title || ''}）`;

  const outstanding = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices
    .filter(s => ['in_review','blocked'].includes(s.status)).map(s => s.id + (s.status === 'blocked' ? ' 受阻' : ' 待复核'))));
  const reason = [
    ...getBlueprintSchedule(bp).report.lines,
    ...(outstanding.length ? ['未决责任：' + outstanding.join('、')] : []),
    `【天工蓝图闭环门禁】检测到${phaseTitleDesc}尚有未闭环门禁：${missingDesc}。`,
    `请完成剩余环节并运行以下命令更新蓝图状态后再收尾：`,
    `  node "${cliPath}" advance --workspace "${wsDisplay}"${convArg} --phase "${phaseId}" --stage "<stage>" --status completed`,
    '交棒只移交责任，不代表验收通过。缺少证据请按缺口处理，受阻则明确标注 BLOCKED / PARTIAL 及未闭环清单（逃生口 #skip-plan）。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'stop_blueprint_incomplete',
    action: 'continue',
    conversationId,
    target: `${phaseIds.join('+')} 缺 ${stageNames.join('/')}`,
    reason: `活跃工程蓝图仍有未闭环段：${missingDesc}`
  }, { dataDir });

  return { decision: 'continue', reason };
}
