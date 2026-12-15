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

import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName, readLatestGeneration, READ_ONLY_OR_SANDBOX_SUBAGENTS } from '../../core/antigravity-db.mjs';
import { isSameNormalizedModel, normalizeModelId } from '../../core/models.mjs';
import {
  BLUEPRINT_REL_PATH,
  computeBlueprintHash,
  findBlueprintSliceConflictsForAdd,
  getActiveBlueprintPhase,
  getBlueprintDispatchWindow,
  getBlueprintBinding,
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

function checkDispatch(bp, members, args, direct, hierarchy, ctx) {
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
 * 构建 PreInvocation 通道 A 的 Swarm 次级手册 + 蓝图 CLI 与状态锚点（简洁高密度）
 */
export function buildSwarmPlaybookAnchor(payload, ctx, bp) {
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

  const lines = [
    `【天工 Swarm 施工手册与蓝图锚点】详细编排细则（5 段蓝图 / Wave 0 / inherit-share / 审改 5 要素规格 / 干净 L1 终审 / 自动接力）请按需 read_file：${playbookPath}`,
    `- 蓝图前置门禁: ${sw.requireBlueprintGate !== false ? '开启（先只读摸底+环境核查，再运行蓝图 CLI 体检落盘；无歧义且环境就绪直接自动开干，逃生口 #skip-plan）' : '关闭'}`,
    `- 确定性蓝图 CLI: node "${cliPath}" <init|validate|approve|advance|check-scope|status|close>`
  ];

  if (bp) {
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
  return lines.join('\n');
}

/**
 * PreToolUse 派工闸：只读预研在调用方分流；新工程蓝图按批次原子预占，旧图沿用原阶段协议。
 */
export function evaluateBlueprintPreToolSpawnGate(payload, args, ctx, { getHierarchy, prepareReservation } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if (!sw || sw.requireBlueprintGate === false) return null;

  const conversationId = String(payload?.conversationId || '');
  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan')) return null;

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
          '（或由用户在消息中附带 #skip-plan 单次放行）'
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
    // 静默探测只读；真实派工在同一把计划锁内重新检查身份、波次、档位和整批归属。
    // 派出不等于完成：超时也保留预占，先核实退役状态再通过受控交接重新授予写权。
    const check = current => checkDispatch(current, members, args, direct, hierarchy, ctx);
    const initial = check(bp);
    if (initial.error) return deny(initial.error);
    if (!initial.claims.length || !prepareReservation) return null;
    prepareReservation(() => {
      const result = updateBlueprint(bpPath, current => {
        if (!current || current.id !== bp.id || current.activeConversationId !== conversationId ||
            current.workspaceRoot !== bp.workspaceRoot || current.approvalHash !== bp.approvalHash ||
            current.orchestration !== bp.orchestration || current.paused || !['ready', 'executing'].includes(current.status)) {
          return { meta: { error: '派工时蓝图归属、审批或状态已变化，请重新核对，禁止自动重派。' } };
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
      if (result.meta?.error) return deny(result.meta.error);
      if (result.updated) {
        const phase = getActiveBlueprintPhase(result.blueprint);
        const byId = new Map(phase.stages.build.waves.flatMap(w => w.slices.map(s => [s.id, s])));
        ctx.onReserved?.(result.meta.claims.map(id => byId.get(id)), phase.stages.freeze.sharedFiles);
        syncExecutionBoardFile(result.blueprint);
      }
      return null;
    });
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

/**
 * Stop 蓝图闭环门禁：当顶层主会话绑定了活跃工程蓝图且当前 Phase 尚有未闭环门禁时，精准提醒 1 次
 */
export function evaluateBlueprintStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if (!sw || sw.requireBlueprintGate === false) return null;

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

  const skipReview = hasEscapeHatch(lastUserInput, '#skip-review');
  const skipVerify = hasEscapeHatch(lastUserInput, '#skip-verify');
  const missing = getIncompleteBlueprintGates(bp).filter((item) => {
    if (item.stage === 'review' && skipReview) return false;
    if (item.stage === 'verify' && skipVerify) return false;
    return true;
  });

  // 仅当已实质开始执行（build/freeze 至少有一项已完成或进行中，或 bp.status === 'executing'）才触发收口兜底，避免规划刚建完等确认时误拦
  const activePhase = getActiveBlueprintPhase(bp);
  const hasStartedWork = bp.status === 'executing' ||
    activePhase?.stages?.freeze?.status === 'completed' ||
    activePhase?.stages?.build?.status === 'completed' ||
    activePhase?.stages?.build?.status === 'in_progress';
  if (!hasStartedWork || missing.length === 0) return null;

  const stageNames = missing.map((m) => m.stage);
  const phaseId = activePhase?.id || 'phase';
  const dedupeKey = `${conversationId}::blueprintStopGate::${phaseId}::${stageNames.join(',')}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, { phaseId, missing: stageNames }, { dataDir, now });

  const wsDisplay = (bp.workspaceRoot || wsHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const stageLabels = {
    freeze: 'Wave 0 冻结（freeze）',
    build: '并行实施（build）',
    review: '物理隔离审改清零（review）',
    verify: '实机流程与视觉验证（verify）',
    land: '阶段收口与基线提交（land）'
  };
  const missingDesc = stageNames.map((s) => stageLabels[s] || s).join('、');

  const reason = [
    `【天工蓝图闭环门禁】检测到当前活跃阶段 ${phaseId}（${activePhase?.title || ''}）尚有未闭环门禁：${missingDesc}。`,
    `请完成剩余环节并运行以下命令更新蓝图状态后再收尾：`,
    `  node "${cliPath}" advance --workspace "${wsDisplay}"${convArg} --phase "${phaseId}" --stage "<stage>" --status completed`,
    '若确实已全部闭环仅忘记登记状态，请补跑上述 advance 或 close 命令；若因外部阻塞无法完成，请在最终回复显式标注 BLOCKED / PARTIAL 及未闭环清单（逃生口 #skip-plan）。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'stop_blueprint_incomplete',
    action: 'continue',
    conversationId,
    target: `${phaseId} 缺 ${stageNames.join('/')}`,
    reason: `活跃工程蓝图仍有未闭环段：${missingDesc}`
  }, { dataDir });

  return { decision: 'continue', reason };
}
