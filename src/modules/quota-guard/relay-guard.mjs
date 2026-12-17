/**
 * Quota Guard - 长任务阶段自动接力 Hook 联动守卫（PreInvocation 规则 11 + Stop 防忘拉兜底）
 *
 * 护栏与防误伤机制：
 * 1. 仅对已显式绑定 .tiangong/relay-state.json 的顶层主会话生效（未登记接力的交互会话 O(1) 零开销短路）
 * 2. PreInvocation 亮灯不打断当前工作：去重提示本阶段/本卡提交闭环并退役 worker 后执行 relay-cli.mjs handoff
 * 3. Stop 仅在 NO_TOOL_CALL + fullyIdle + !continuationActive + executionNum === 0 + 无在途业务 worker + 非低配额
 *    + 已越换棒红线 + 仍有剩余阶段 + 尚未拉起下一棒时兜底拦截 1 次（按阶段与棒次持久化去重）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import { currentEngineering, openingReadHint } from './engineering-ownership.mjs';
import { getActiveBlueprintPhase, getBlueprintSchedule, readBlueprint, resolveBlueprintPath } from '../../core/blueprint.mjs';
import { isV2Blueprint } from '../../core/blueprint-graph.mjs';
import { appendEvent } from '../../core/events.mjs';
import { evaluateRelayReadiness, getRelayBinding } from '../../core/relay.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch, inferRoleMatchByName } from './helpers.mjs';

const WIND_DOWN_EXTRA_ROLE_RE = /(?:^|[-_])(?:verif(?:y|ier|ication)|audit(?:or)?|final[-_]?audit|l1[-_]?audit|qa|repair(?:er)?|recheck)(?:$|[-_\d])/i;

function extractPayloadWorkspaceHints(payload) {
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const workspaceRoot = workspacePaths[0] || String(payload?.workspaceRoot || payload?.cwd || '').trim();
  return { workspacePaths, workspaceRoot };
}

function isWindDownOrReviewWorkerName(workerName) {
  const name = String(workerName || '').trim().toLowerCase();
  if (!name) return false;
  if (isSwarmSystemRoleName(name)) return true;
  if (WIND_DOWN_EXTRA_ROLE_RE.test(name)) return true;
  const role = inferRoleMatchByName(name, {
    codeReviewer: 'review',
    visualReviewer: 'visual',
    fixer: 'fixer',
    l2Worker: 'l2'
  });
  return Boolean(role && (role.roleKey === 'codeReviewer' || role.roleKey === 'visualReviewer' || role.roleKey === 'fixer'));
}

function areAllWindDownOrReviewWorkers(args) {
  const baseName = String(args?.name || '').trim();
  const hasTasks = Array.isArray(args?.tasks) && args.tasks.length > 0;
  if (!hasTasks) {
    return Boolean(baseName && isWindDownOrReviewWorkerName(baseName));
  }
  const names = [];
  if (baseName) names.push(baseName);
  for (const t of args.tasks) {
    const clean = String(t || '').trim();
    if (clean) names.push(clean);
  }
  if (names.length === 0) return false;
  return names.every((n) => isWindDownOrReviewWorkerName(n));
}

function resolveRelayCliPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bundled = join(here, 'relay-cli.mjs');
    if (existsSync(bundled)) return bundled.replace(/\\/g, '/');
    const repoDist = resolve(here, '../../../dist/relay-cli.mjs');
    if (existsSync(repoDist)) return repoDist.replace(/\\/g, '/');
  } catch {
    // 忽略路径解析异常，回退默认插件运行路径
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'relay-cli.mjs').replace(/\\/g, '/');
}

function buildPreInvocationRelayMessage(evalRes, conversationId = '') {
  const ws = String(evalRes.state?.workspaceRoot || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveRelayCliPath();
  const nextStage = evalRes.targetStage;
  const stageDesc = nextStage ? `${nextStage.id}（${nextStage.title}）` : '剩余阶段';
  const boardFile = String(evalRes.state?.boardFile || '.tiangong/execution-board.md').replace(/\\/g, '/');

  return [
    `【天工阶段接力换棒提醒】当前主会话已触达质量/成本换棒红线（${evalRes.reasons.join('；')}）。`,
    `- 剩余目标：${stageDesc}（剩余 ${evalRes.metrics.remainingCount} 项，已接力 ${evalRes.metrics.hopCount} 棒）`,
    '- 操作指引（勿半路中断）：请专注把当前任务卡或阶段做到构建测试全绿、提交基线 commit、退役全部业务 worker 并更新交接板 `' + boardFile + '`；',
    `- 完成后切勿在当前会话继续开启下一个大阶段，请直接运行确定性接力命令拉起全新干净会话：`,
    `  node "${cliPath}" handoff --workspace "${ws}"${convArg}`,
    '- 如本次确需留在当前会话收官，可在消息中附带 #skip-relay 跳过提醒；若已全部收官请运行 `stop` 子命令结束接力链。'
  ].join('\n');
}

function buildStopRelayGateReason(evalRes, conversationId = '') {
  const ws = String(evalRes.state?.workspaceRoot || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveRelayCliPath();
  const nextStage = evalRes.targetStage;
  const stageDesc = nextStage ? `${nextStage.id}（${nextStage.title}）` : '后续阶段';
  const boardFile = String(evalRes.state?.boardFile || '.tiangong/execution-board.md').replace(/\\/g, '/');

  return [
    `【天工阶段接力防忘拉兜底】检测到本会话已绑定自动接力计划且触达换棒红线（${evalRes.reasons.join('；')}），尚有未完成阶段（下一步：${stageDesc}），但尚未拉起下一棒新会话。`,
    `请核对工作区已提交基线 commit 且交接板 ${boardFile} 已更新，然后执行以下命令拉起并核验下一棒会话：`,
    `node "${cliPath}" handoff --workspace "${ws}"${convArg}`,
    '若全部阶段均已彻底完成，或本次因硬停止/人工暂停有意终止，请运行 `stop` 结束接力链或在消息中附带 #skip-relay 后即可正常结束。'
  ].join('\n');
}

/**
 * PreInvocation 规则 11：已绑定接力会话触达换棒红线时注入去重提示
 */
export function evaluateRelayPreInvocation(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sr = settings?.modules?.quotaGuard?.sessionRelay;
  if (!sr?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-relay')) return null;

  // O(1) 快速短路：未绑定接力状态的普通会话直接放行，零 SQLite 与文件开销
  const { workspacePaths, workspaceRoot: workspaceHint } = extractPayloadWorkspaceHints(payload);
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (!binding && !workspaceHint) return null;

  const evalRes = evaluateRelayReadiness(conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    workspaceRoot: workspaceHint,
    workspacePaths,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active) return null;
  if (!evalRes.shouldRelay) {
    if (evalRes.blockedBy === 'blueprint_in_progress' && !evalRes.metrics?.activeBusinessWorkers?.length) {
      try {
        const hint = openingReadHint(currentEngineering(payload, ctx), payload, ctx, evalRes.metrics?.ctxTokens);
        if (hint) return { injectSteps: [{ systemMessage: { systemMessage: hint } }] };
      } catch { /* 宿主记录不完整不影响正常执行。 */ }
    }
    return null;
  }

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  // 按「阶段 ID + 棒次 + 是否已压缩」去重：同一棒正常只亮灯 1 次，若后续首次撞上被动压缩再补亮 1 次
  const stageKey = evalRes.targetStage?.id || 'stage';
  const compTag = evalRes.metrics.compactionCount >= sr.maxCompactions ? 'compacted' : 'watermark';
  const dedupeKey = `${conversationId}::relayRemind::${evalRes.metrics.hopCount}::${stageKey}::${compTag}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, {
    stageId: stageKey,
    hopCount: evalRes.metrics.hopCount,
    ctxTokens: evalRes.metrics.ctxTokens,
    compactionCount: evalRes.metrics.compactionCount
  }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'PreInvocation',
    rule: 'relay_should_handoff',
    action: 'inject',
    conversationId,
    target: `${stageKey} (${evalRes.metrics.ctxK}K / cp=${evalRes.metrics.compactionCount})`,
    reason: evalRes.reasons.join('；')
  }, { dataDir });

  return {
    injectSteps: [
      {
        systemMessage: { systemMessage: buildPreInvocationRelayMessage(evalRes, conversationId) }
      }
    ]
  };
}

/**
 * Stop 防忘拉兜底门禁：满足换棒条件却未拉起下一棒即准备退出时，拦截一次促其执行 handoff
 */
export function evaluateRelayStopGate(payload, ctx, { getHierarchy, onBoundary } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sr = settings?.modules?.quotaGuard?.sessionRelay;
  if (!sr?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-relay')) return null;

  const { workspacePaths, workspaceRoot: workspaceHint } = extractPayloadWorkspaceHints(payload);
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (!binding && !workspaceHint) return null;

  const evalRes = evaluateRelayReadiness(conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    workspaceRoot: workspaceHint,
    workspacePaths,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldRelay) return null;

  // 若仍有在途业务 worker 尚未退役，说明还在等 worker 回报，绝不误拦
  if ((evalRes.metrics.activeBusinessWorkers || []).length > 0) return null;

  // 确认当前会话尚未拉起过下一棒（若已拉起则放行退出）
  const alreadySpawned = (evalRes.state?.hops || []).some(
    (h) => h.fromConversationId === conversationId && h.toConversationId
  );
  if (alreadySpawned) return null;

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  onBoundary?.();
  // 三重防死循环第 3 重：按棒次与目标阶段持久化去重，每棒最多兜底拦截 1 次
  const stageKey = evalRes.targetStage?.id || 'stage';
  const dedupeKey = `${conversationId}::relayStopGate::${evalRes.metrics.hopCount}::${stageKey}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, {
    stageId: stageKey,
    hopCount: evalRes.metrics.hopCount
  }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'relay_stop_require_handoff',
    action: 'continue',
    conversationId,
    target: `Relay ${stageKey} (剩余 ${evalRes.metrics.remainingCount} 项)`,
    reason: `触达换棒红线且尚有后续阶段却未拉起下一棒，已触发一次兜底续跑`
  }, { dataDir });

  return {
    decision: 'continue',
    reason: buildStopRelayGateReason(evalRes, conversationId)
  };
}

/**
 * PreToolUse 换棒硬闸：已绑定接力且触达换棒红线时，拦截在老会话里继续 swarm.add 开启下一阶段实施 worker
 * - 放行收尾型角色（review / fix / visual / monitor），绝不打断正在收口的审改闭环
 * - 放行当前仍有在途业务 worker 的同波派工（避免半波中断）
 * - 逃生口：#skip-relay
 */
export function evaluateRelayPreToolSpawnGate(payload, args, ctx, { getHierarchy, dispatchMode = '' } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sr = settings?.modules?.quotaGuard?.sessionRelay;
  if (!sr?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-relay')) return null;

  const workerName = String(args?.name || '').trim();
  // 工程任务必须先通过蓝图范围与角色检查，不能靠名字中含 review/fix 获得实施授权。
  if (dispatchMode === 'repair') return null;
  if (!dispatchMode && areAllWindDownOrReviewWorkers(args)) return null;
  if (!dispatchMode && !args.tasks?.length && Number(args.n ?? 1) === 1 && !args.writeScopes && !args.files &&
      /^\[readonly\]\s*\r?\nTG-TASK (?:review|final|visual|verify) [\w.-]+(?:\s|$)/.test(args.brief || '')) return null;

  const { workspacePaths, workspaceRoot: workspaceHint } = extractPayloadWorkspaceHints(payload);
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (!binding && !workspaceHint) return null;

  const evalRes = evaluateRelayReadiness(conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    workspaceRoot: workspaceHint,
    workspacePaths,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldRelay) return null;

  // 当前仍有在途业务 worker（说明正处于同一波次并行实施中途），不中断本波
  if ((evalRes.metrics?.activeBusinessWorkers || []).length > 0) return null;

  // 仅对顶层主会话生效（子会话不触发）
  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  // 确认已经到达「阶段切换边界」或「已撞被动压缩」：
  // 1) 已至少完成 1 个阶段且当前活跃蓝图 Phase 尚未进入半途实施（避免 P1 完成后热缓存推进 P2 Wave 2 时被误杀）；或
  // 2) 已触发被动压缩（compactionCount >= maxCompactions）且上一波已清场
  const hasCompletedAnyStage = Boolean(evalRes.lastCompletedStage);
  const hitCompaction = Number(evalRes.metrics?.compactionCount || 0) >= Number(sr.maxCompactions || 1);
  if (!hasCompletedAnyStage && !hitCompaction) return null;

  if (!hitCompaction && hasCompletedAnyStage) {
    const bpPath = resolveBlueprintPath(conversationId, {
      workspaceRoot: evalRes.state?.workspaceRoot || workspaceHint,
      workspacePaths,
      dataDir,
      now
    });
    const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
    if (bp && bp.kind === 'engineering' && (bp.status === 'ready' || bp.status === 'executing')) {
      if (isV2Blueprint(bp)) {
        const schedule = getBlueprintSchedule(bp);
        if (schedule.inProgress.length > 0) return null;
      } else {
        const activePhase = getActiveBlueprintPhase(bp);
        const st = activePhase?.stages;
        const midPhaseWorkStarted = Boolean(
          st &&
          st.land?.status !== 'completed' &&
          (
            st.build?.status === 'in_progress' ||
            st.build?.status === 'completed' ||
            st.freeze?.status === 'in_progress' ||
            st.freeze?.status === 'completed'
          )
        );
        if (midPhaseWorkStarted) return null;
      }
    }
  }

  const ws = String(evalRes.state?.workspaceRoot || workspaceHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveRelayCliPath();
  const nextStage = evalRes.targetStage;
  const stageDesc = nextStage ? `${nextStage.id}（${nextStage.title}）` : '下一阶段';

  const reason = [
    `【天工接力换棒硬闸】已拦截在当前老会话中继续 swarm.add("${workerName || 'unnamed'}") 开启新实施波次：`,
    `- 触发红线：${evalRes.reasons.join('；')}`,
    `- 剩余目标：${stageDesc}（剩余 ${evalRes.metrics.remainingCount} 项，已接力 ${evalRes.metrics.hopCount} 棒）`,
    '- 请先确认本阶段已提交基线 commit 且交接板已更新，立即执行换棒命令拉起全新干净会话继续下一阶段：',
    `  node "${cliPath}" handoff --workspace "${ws}"${convArg}`,
    '- 如确需在当前会话强行继续，请在用户消息中加入 #skip-relay 放行。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'relay_block_next_phase_in_old_session',
    action: 'deny',
    conversationId,
    target: `swarm.add(${workerName || 'unnamed'}) -> ${stageDesc}`,
    reason: `已越换棒红线且无在途 worker，拦截老会话硬扛开下阶段（${evalRes.reasons.join('；')}）`
  }, { dataDir });

  return { decision: 'deny', reason };
}
