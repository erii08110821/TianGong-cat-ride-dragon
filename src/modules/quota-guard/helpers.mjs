/**
 * 额度守卫模块辅助函数：逃生口检测、角色模型表格式化、角色名推断与收尾状态判定
 */

import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { withProbeDirectory } from '../../core/managed-temp.mjs';
import { join } from 'node:path';
import { formatModelLabel } from '../../core/models.mjs';
import { BUILTIN_SUBAGENT_NAMES, isReviewWorkerName } from '../../core/antigravity-db.mjs';
import { atomicWriteFileSync, withFileLockSync } from '../../core/atomic-fs.mjs';
import { readEvents } from '../../core/events.mjs';
import { resolveEffectiveSettings } from '../../core/project-policy.mjs';
import { getPluginDataDir } from '../../core/settings.mjs';
import { getStatePath, getStateKey, loadState, updateStateKey } from '../../core/state.mjs';

/**
 * 收尾回复末尾固定附带的标准提醒：建议复制提示词开新会话而非回旧会话压缩
 */
export const NEW_SESSION_HANDOFF_REMINDER =
  '建议下次开工时直接新建会话并粘贴上方提示词续做，不要回到当前旧会话执行上下文压缩后再继续：隔一段时间后旧会话热缓存已失效，执行压缩前系统仍需以缓存未命中全价（约 20 倍热缓存读价）重读整段历史上下文，既会白白消耗刚恢复的新配额，自动摘要也容易漏掉精确分支与验收细节；开新会话从精炼提示词轻装起步更省额度、上下文也更干净。';

/**
 * 统一判定某会话是否应适用多代理低配额阈值（PreToolUse 与 PreInvocation 共享同一口径）
 */
export function shouldUseMultiAgentQuotaThresholds(hierarchy) {
  if (!hierarchy) return false;
  if (hierarchy.self?.isMonitor || hierarchy.self?.isNarrator) {
    return Boolean(hierarchy.hasActiveMultiAgent || hierarchy.treeHasActiveSwarm);
  }
  return Boolean(
    hierarchy.hasActiveMultiAgent ||
    hierarchy.treeHasActiveSwarm ||
    hierarchy.self?.isChild
  );
}

/**
 * 在锁内原子记录某会话通过 invoke_subagent 调用过的自定义子代理类型名，避免并发丢失及被误判为 Swarm worker
 */
export function recordCustomSubagentType(parentConversationId, typeName, { dataDir, now = Date.now() } = {}) {
  const pid = String(parentConversationId || '').trim();
  const lower = redactCredentialText(typeName).trim().toLowerCase();
  if (!pid || !lower || BUILTIN_SUBAGENT_NAMES.has(lower)) return;
  const key = `${pid}::customSubagents`;
  updateStateKey(key, (existing) => {
    const list = Array.isArray(existing?.types) ? existing.types.slice() : [];
    if (list.includes(lower)) return null;
    list.push(lower);
    if (list.length > 50) list.splice(0, list.length - 50);
    return { types: list };
  }, { dataDir, now });
}

/**
 * 汇总指定会话 ID 列表下登记过的自定义子代理类型集合
 */
export function getCustomSubagentTypes(conversationIds, { dataDir, now = Date.now() } = {}) {
  const out = new Set();
  const ids = Array.isArray(conversationIds) ? conversationIds : [conversationIds];
  for (const id of ids) {
    const clean = String(id || '').trim();
    if (!clean) continue;
    const record = getStateKey(`${clean}::customSubagents`, { dataDir, now });
    if (Array.isArray(record?.types)) {
      for (const t of record.types) {
        const lower = String(t || '').trim().toLowerCase();
        if (lower) out.add(lower);
      }
    }
  }
  return out;
}

export { hasEscapeHatch } from './escape-hatch.mjs';

/**
 * 根据 worker 命名规范推断匹配的角色与推荐模型（带严格分隔边界与前缀优先规则，避免误匹配 fixtures / visualizer / fix-visual）
 */
export function inferRoleMatchByName(workerName, roles) {
  const name = String(workerName || '').trim().toLowerCase();
  if (!name || !roles) return null;
  // 显式 fix/fixer（含前缀 fix-visual 与后缀 visual-fixer / be-fixer）均优先归 Fixer，避免被错配为昂贵审查员
  if (/^fix(?:er)?(?:$|[-_\d])|[-_]fix(?:er)?(?:$|[-_\d])/i.test(name)) {
    return roles.fixer ? { roleKey: 'fixer', roleLabel: '修复员（Fixer）', model: roles.fixer } : null;
  }
  if (/^visual(?:$|[-_\d])|(?:^|[-_])visual[-_]?review(?:er)?(?:$|[-_\d])/i.test(name)) {
    return roles.visualReviewer ? { roleKey: 'visualReviewer', roleLabel: '视觉审查员', model: roles.visualReviewer } : null;
  }
  if (isReviewWorkerName(name)) {
    return roles.codeReviewer ? { roleKey: 'codeReviewer', roleLabel: '代码审查员', model: roles.codeReviewer } : null;
  }
  if (/^gate(?:$|[-_\d])|[-_]gate(?:$|[-_\d])|^verify(?:$|[-_\d])|(?:^|[-_])verifier(?:$|[-_\d])/i.test(name)) {
    return roles.l2Worker ? { roleKey: 'l2Worker', roleLabel: 'L2 实施', model: roles.l2Worker } : null;
  }
  return null;
}

/**
 * 根据 worker 命名规范推断角色模型（兼容返回模型字符串）
 */
export function inferRoleModelByName(workerName, roles) {
  return inferRoleMatchByName(workerName, roles)?.model || '';
}

/**
 * 获取实机流程验证当前生效模式：
 * - 'default'：默认开启且含 Stop 兜底门禁（常驻规则第 7 节默认态，静默生效）
 * - 'guidance_only'：开启第 7 节规范，但已关闭 Stop 兜底门禁
 * - 'off'：已关闭实机流程验证护卫与 Stop 兜底门禁
 */
export function getLiveVerificationMode(settings) {
  const lv = settings?.modules?.quotaGuard?.liveVerification;
  if (lv?.enabled === false) return 'off';
  if (lv?.stopGateEnabled === false) return 'guidance_only';
  return 'default';
}

/**
 * 判定给定文件路径是否属于产品前端 UI / 样式 / 交互源码
 * - 显式排除 docs/ 评审单页 HTML（归属 html-doc 技能）、测试文件、构建产物与第三方依赖目录
 */
const UI_DIRECT_EXT_RE = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|styl)$/i;
const UI_HTML_EXT_RE = /\.(?:html|htm)$/i;
const UI_SCRIPT_EXT_RE = /\.(?:ts|js|mjs|cjs)$/i;
const UI_EXCLUDED_PATH_RE = /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt|coverage|\.git|release|vendor|__tests__|tests?|spec|fixtures|mocks)\//i;
const UI_TEST_OR_DTS_RE = /(?:\.(?:test|spec)\.[^/]+$|\.d\.ts$)/i;
const UI_DOCS_DIR_RE = /(?:^|\/)docs\//i;
const UI_SCRIPT_DIR_RE = /(?:^|\/)(?:src\/)?(?:ui|components?|pages?|views?|layouts?|screens?|widgets?|styles?|frontend|client|web|panels?|renderer|hud)\//i;
const UI_SIDECAR_CLIENT_RE = /(?:^|\/)src\/sidecar\/(?:overview-client|sidebar-panel|session-tabs)\.js$/i;

export function isFrontendUiPath(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!norm) return false;
  if (UI_EXCLUDED_PATH_RE.test(norm) || UI_TEST_OR_DTS_RE.test(norm)) return false;
  if (UI_DIRECT_EXT_RE.test(norm)) return true;
  if (UI_HTML_EXT_RE.test(norm)) {
    return !UI_DOCS_DIR_RE.test(norm);
  }
  if (UI_SCRIPT_EXT_RE.test(norm)) {
    return UI_SCRIPT_DIR_RE.test(norm) || UI_SIDECAR_CLIENT_RE.test(norm);
  }
  return false;
}

/**
 * 判定给定文件路径是否属于 Sculta 3D 建模脚本文件
 */
const SCULTA_SCRIPT_EXT_RE = /\.(?:sculta|forma)$/i;

export function isSculta3dPath(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!norm) return false;
  if (UI_EXCLUDED_PATH_RE.test(norm) || UI_TEST_OR_DTS_RE.test(norm)) return false;
  return SCULTA_SCRIPT_EXT_RE.test(norm);
}

/**
 * 获取 Sculta 3D 建模自动唤醒当前生效模式：
 * - 'default'：默认开启（启用且支持 PreInvocation 自动唤醒）
 * - 'manual_only'：开启但关闭自动唤醒，仅保留手动 /sculta-3d 调用
 * - 'off'：已关闭 Sculta 3D 自动唤醒
 */
export function getSculta3dMode(settings) {
  const s3d = settings?.modules?.quotaGuard?.sculta3d;
  if (s3d?.enabled === false) return 'off';
  if (s3d?.autoInjectEnabled === false) return 'manual_only';
  return 'default';
}

/**
 * 获取前端交互工艺自动唤醒（UI Craft）当前生效模式：
 * - 'default'：默认开启（含 PreInvocation 自动唤醒与静态扫描并轨）
 * - 'audit_only'：开启但关闭 PreInvocation 自动唤醒，仅保留审查静态扫描
 * - 'inject_only'：开启但关闭静态扫描，仅保留 PreInvocation 自动唤醒
 * - 'off'：已关闭前端交互工艺自动唤醒与静态扫描
 */
export function getUiCraftMode(settings) {
  const uc = settings?.modules?.quotaGuard?.uiCraft;
  if (uc?.enabled === false) return 'off';
  const injectOn = uc?.autoInjectEnabled !== false;
  const auditOn = uc?.staticAuditEnabled !== false;
  if (injectOn && auditOn) return 'default';
  if (!injectOn && auditOn) return 'audit_only';
  if (injectOn && !auditOn) return 'inject_only';
  return 'off';
}

/**
 * 格式化日常代码审查护卫当前生效模式：
 * - 'default'：默认开启且双出口（git commit 闸 + Stop 闸）均生效（静默）
 * - 'commit_only'：仅开启 git commit 门禁，关闭 Stop 兜底门禁
 * - 'stop_only'：仅开启 Stop 兜底门禁，关闭 git commit 门禁
 * - 'guidance_only'：仅保留规范引导，双门禁均关闭
 * - 'off'：已关闭日常代码审查护卫
 */
export function getDailyReviewMode(settings) {
  const dr = settings?.modules?.quotaGuard?.dailyReview;
  if (dr?.enabled === false) return 'off';
  const commitOn = dr?.commitGateEnabled !== false;
  const stopOn = dr?.stopGateEnabled !== false;
  if (commitOn && stopOn) return 'default';
  if (commitOn && !stopOn) return 'commit_only';
  if (!commitOn && stopOn) return 'stop_only';
  return 'guidance_only';
}

/**
 * 格式化精简版「天工 Swarm 实时配置表」（用于 PreInvocation 按需注入与 PreToolUse 显式模型门禁兜底）
 */
export function formatSwarmRoleTableText(settings) {
  const qg = settings.modules.quotaGuard;
  const r = qg.modelRouting.roles;
  const sw = qg.swarmWorkflow;
  return [
    '【天工实时配置表】工程编排模型分层（主规划者禁写业务代码，工程师按能力档位承接，勿硬编码）：',
    `- L1攻坚: ${r.l1Core} | 独立代码复核: ${r.codeReviewer} | 独立视觉审查: ${r.visualReviewer}`,
    `- L2实施: ${r.l2Worker} | 替补接管(Fixer): ${r.fixer} | monitor: ${r.monitor}`,
    `- 独立审改清零: ${sw.autoReviewLoopEnabled ? '开启（清零退出·不限轮数·不自证）' : '关闭'} | 同根因升级L1上限: ${sw.escalationRetryLimit} 轮`
  ].join('\n');
}

/**
 * 格式化实机流程验证非默认态覆写声明（默认开启态返回空字符串，保持普通单会话零注入静默）
 */
export function formatLiveVerificationOverrideText(settings) {
  const mode = getLiveVerificationMode(settings);
  if (mode === 'off') {
    return '【天工实时覆写】实机流程验证: 关闭（已跳过常驻规则第 7 节与 Stop 兜底门禁）。';
  }
  if (mode === 'guidance_only') {
    return '【天工实时覆写】实机流程验证: 开启（仅规范引导，已关闭 Stop 兜底门禁；按常驻规则第 7 节执行，单次跳过 #skip-verify）。';
  }
  return '';
}

/**
 * 格式化日常代码审查护卫非默认态覆写声明（默认开启双出口态返回空字符串，保持普通单会话零注入静默）
 */
export function formatDailyReviewOverrideText(settings) {
  const mode = getDailyReviewMode(settings);
  if (mode === 'off') {
    return '【天工实时覆写】日常代码审查护卫: 关闭（已跳过非 Swarm 中大型改动提交前与 Stop 独立审查门禁）。';
  }
  if (mode === 'guidance_only') {
    return '【天工实时覆写】日常代码审查护卫: 仅规范引导（已关闭 git commit 与 Stop 拦截门禁；单次跳过 #skip-review）。';
  }
  if (mode === 'commit_only') {
    return '【天工实时覆写】日常代码审查护卫: 仅保留 git commit 审查门禁（已关闭 Stop 兜底门禁；单次跳过 #skip-review）。';
  }
  if (mode === 'stop_only') {
    return '【天工实时覆写】日常代码审查护卫: 仅保留 Stop 兜底审查门禁（已关闭 git commit 拦截；单次跳过 #skip-review）。';
  }
  return '';
}

/**
 * 格式化前端交互工艺（UI Craft）非默认态覆写声明（默认开启态返回空字符串，保持普通会话零注入静默）
 */
export function formatUiCraftOverrideText(settings) {
  const mode = getUiCraftMode(settings);
  if (mode === 'off') {
    return '【天工实时覆写】前端交互工艺护卫（UI Craft）: 关闭（已跳过 PreInvocation 自动唤醒与前端静态扫描并轨）。';
  }
  if (mode === 'audit_only') {
    return '【天工实时覆写】前端交互工艺护卫（UI Craft）: 仅保留审查静态扫描（已关闭 PreInvocation 自动唤醒）。';
  }
  if (mode === 'inject_only') {
    return '【天工实时覆写】前端交互工艺护卫（UI Craft）: 仅保留 PreInvocation 自动唤醒（已关闭前端静态扫描并轨）。';
  }
  return '';
}

/**
 * 格式化 Sculta 3D 建模自动唤醒非默认态覆写声明（默认开启态返回空字符串，保持普通会话零注入静默）
 */
export function formatSculta3dOverrideText(settings) {
  const mode = getSculta3dMode(settings);
  if (mode === 'off') {
    return '【天工实时覆写】Sculta 3D 建模自触发: 关闭（已跳过 PreInvocation 自动唤醒）。';
  }
  if (mode === 'manual_only') {
    return '【天工实时覆写】Sculta 3D 建模自触发: 仅手动模式（已关闭自动唤醒，可显式使用 /sculta-3d）。';
  }
  return '';
}

/**
 * 格式化面向 PreToolUse 门禁的精简配置表（与 Swarm 实时配置表同源）
 */
export function formatRoleTableText(settings) {
  return formatSwarmRoleTableText(settings);
}

/**
 * 格式化面向侧边栏能力清单的按需注入预览文本
 */
export function formatCapabilitiesInjectPreview(settings) {
  const swarmTable = formatSwarmRoleTableText(settings);
  const overrideText = formatLiveVerificationOverrideText(settings);
  const dailyReviewOverrideText = formatDailyReviewOverrideText(settings);
  const uiCraftOverrideText = formatUiCraftOverrideText(settings);
  const sculta3dOverrideText = formatSculta3dOverrideText(settings);
  const lines = [
    '# 通道 A：触发 /swarm 或活跃 Swarm 会话时由 PreInvocation 按需注入',
    swarmTable,
    '',
    '# 通道 B：实机流程验证开关状态（常驻规则第 7 节默认开启）'
  ];
  if (overrideText) {
    lines.push(overrideText);
  } else {
    lines.push('（当前为默认开启态含 Stop 兜底门禁：普通单会话完全静默、零开局注入；仅关闭时由 PreInvocation 注入 1 行覆写声明）');
  }
  lines.push('', '# 通道 C：日常代码审查护卫开关状态（非 Swarm 中大型改动双出口默认开启）');
  if (dailyReviewOverrideText) {
    lines.push(dailyReviewOverrideText);
  } else {
    const dr = settings?.modules?.quotaGuard?.dailyReview || {};
    const minFiles = Number(dr.minSubstantiveFiles || 3);
    const minLines = Number(dr.minChangedLines || 60);
    lines.push(`（当前为默认开启态：>= ${minFiles} 个实质文件或 >= ${minLines} 行变动时，在 git commit 与 Stop 双出口校验独立审查；普通单会话零开局注入）`);
  }
  lines.push('', '# 通道 D：前端交互工艺自动唤醒与静态扫描（UI Craft，默认开启）');
  if (uiCraftOverrideText) {
    lines.push(uiCraftOverrideText);
  } else {
    lines.push('（当前为默认开启态：非前端会话零注入；检测到前端界面意图或读取前端 UI 文件时静默唤醒 ui-craft，并在审查出口自动并轨静态扫描线索，单次跳过 #skip-ui-craft）');
  }
  lines.push('', '# 通道 E：Sculta 3D 建模按需自触发（默认开启）');
  if (sculta3dOverrideText) {
    lines.push(sculta3dOverrideText);
  } else {
    lines.push('（当前为默认开启态：非 3D 会话零注入；检测到硬表面/CAD 3D 建模意图或 .sculta 脚本轨迹时静默唤醒 sculta-3d，单次跳过 #skip-3d）');
  }
  return lines.join('\n');
}

export function buildThirdPartyWindDownReason(targetModel) {
  return [
    `【天工禁切 3P 防护】已拦截切换至第三方池模型 "${targetModel}"。`,
    '严禁擅自切往 Claude / GPT 池救急；若当前 Gemini 配额见底，请由顶层主会话统一按安全自动收尾硬顺序执行：',
    '1. 停止新派任何任务（禁止 swarm add / invoke_subagent / run_workflow）；',
    '2. 向全部在途 Swarm worker（公告板）与在途子代理（send_message）分发收口通知，促其立刻落盘/整理已有成果并回报，同时核对后台工作流或非必要定时任务（manage_task）；',
    '3. 逐个核对有写权限的工作区 git status，确认无未保存改动后再安全退役/清理（未合并或卡死分支保留并在交接板标注，闲置 browser 保持 idle）；',
    '4. 仅由主会话统一汇总写入 .tiangong/execution-board.md，向用户输出一份可直接复制给新会话的纯文本接力提示词，并在结尾附上提醒：',
    `「${NEW_SESSION_HANDOFF_REMINDER}」随后立即停止。`,
    '（如确需临时放行 3P 模型，请在用户消息中加入 #allow-3p。）'
  ].join('\n');
}

export function buildSwarmSoftFreezeMessage(arg1, arg2, arg3) {
  let reasons = [];
  let hasActiveSubagents = false;
  if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1)) {
    reasons = Array.isArray(arg1.reasons) ? arg1.reasons.filter(Boolean) : [];
    hasActiveSubagents = Boolean(arg1.hasActiveSubagents);
  } else if (arg1 !== undefined && arg2 !== undefined) {
    reasons = [`Gemini 5h 窗口剩余约 ${arg1}%（已触达多代理只收不发软冻结线 ≤ ${arg2}%）`];
    hasActiveSubagents = Boolean(arg3?.hasActiveSubagents);
  }
  const scope = hasActiveSubagents ? 'Swarm worker / 子代理 / 工作流' : 'Swarm worker';
  const summary = reasons.length > 0 ? reasons.join('，') : 'Gemini 配额已触达多代理只收不发软冻结线';
  return [
    `【天工低配额预警·只收不发】${summary}。`,
    `请立即切换为「只收不发」模式：禁止再新增 ${scope}（禁止 swarm add / invoke_subagent / run_workflow）或开启新大阶段；`,
    '请由主会话统一通知在途成员完成当前最小原子步骤后立刻落盘/整理成果并回报，准备由主会话统一汇总交接（如用户希望本周期跳过限制，请在消息中加入 #continue）。'
  ].join('\n');
}

export function buildAutomationWindDownMessage({ reasons = [] } = {}) {
  return [
    `【天工低配额强收尾】（定时自动化会话）${reasons.join('，')}。`,
    '严禁切往 3P 池或派生新的子代理/工作流；请本次定时运行仅汇总已收集的核心结果并简短输出后立即结束，无需创建 .tiangong/execution-board.md 或等待人工交互。'
  ].join('\n');
}

export function buildHardWindDownMessage({ isSwarm = false, hasActiveSubagents = false, reasons = [] }) {
  const isMultiAgent = Boolean(isSwarm || hasActiveSubagents);
  const modeLabel = isSwarm
    ? (hasActiveSubagents ? '活跃 Swarm + 子代理' : '活跃 Swarm')
    : (hasActiveSubagents ? '活跃子代理' : '单会话');
  const steps = isMultiAgent
    ? [
        '1) 立即停止新派任何任务（禁止 swarm add / invoke_subagent / run_workflow）；',
        '2) 由主会话向全部在途 Swarm worker（公告板）与在途子代理（send_message）分发收口通知，要求立即停新活、落盘/整理已有成果并回报，同时核对后台工作流与定时任务（manage_task）；',
        '3) 收回回报后逐个核对各工作区 git status，确认无未保存改动后再安全退役/清理（未合并或卡死的保留分支并在交接板标注，严禁盲杀丢代码；闲置 browser 保持 idle）；',
        '4) 仅由主会话统一汇总，将进展、基线 commit、保留分支、剩余清单与验收命令写入 .tiangong/execution-board.md，向用户输出一份可直接复制给新会话的纯文本提示词；',
        `5) 在回复结尾向用户附上如下提醒后立即停止：「${NEW_SESSION_HANDOFF_REMINDER}」`
      ].join(' ')
    : [
        '1) 立即收口当前最小原子改动并提交或暂存；',
        '2) 核对 git status；',
        '3) 将进展、基线 commit、剩余清单与验收命令写入 .tiangong/execution-board.md，向用户输出一份可直接复制给新会话的纯文本提示词；',
        `4) 在回复结尾向用户附上如下提醒后立即停止：「${NEW_SESSION_HANDOFF_REMINDER}」`
      ].join(' ');
  return [
    `【天工低配额强收尾】（${modeLabel}）${reasons.join('，')}。`,
    `严禁切往 3P 池，请由顶层主会话统一执行安全收尾硬顺序：${steps}`,
    '（如用户确认要在极低余额下继续，请在消息中加入 #continue。）'
  ].join('\n');
}

/**
 * 构建非顶层子会话（Swarm worker / helper / 内置或自定义子代理 / 工作流子智能体）专用轻量刹车指令
 * 严禁子会话抢写交接板或面向用户输出开场白，全部汇总交回顶层主会话完成
 */
export function buildChildBrakeMessage({
  kind = 'subagent',
  isReadOnlyOrSandboxed = false,
  isMonitor = false,
  isNarrator = false,
  reasons = [],
  isSoftFreeze = false
}) {
  const roleLabel = isMonitor
    ? 'monitor 看门狗'
    : (isNarrator
        ? 'narrator 叙事观察员'
        : (kind === 'swarm_worker' ? 'Swarm worker' : '子代理/工作流子智能体'));
  const stageLabel = isSoftFreeze ? '低配额预警·轻量刹车' : '低配额紧急刹车';
  let actionLine;
  if (isMonitor) {
    actionLine = '当前已进入低配额保护区：仅保持只读观察与静默休眠，严禁发起新派工、修改代码或输出业务汇报/分支提交指令；若其余业务成员已收口请保持静默等待主会话结项。';
  } else if (isNarrator) {
    actionLine = '当前已进入低配额保护区：停止继续渲染或更新视图，保持只读静默等待主会话统一收口结项，严禁修改代码或发起新派工。';
  } else if (kind === 'swarm_worker') {
    actionLine = '请立即停止扩张新任务（禁止再调用 swarm add / invoke_subagent / run_workflow），将当前最小原子改动落盘（若处于 share/branch 独立工作区则提交/暂存到各自工作分支；若处于 inherit 共享工作区则仅落盘、严禁触碰 Git 暂存区或提交），在公告板向 Coordinator/父级回报改动文件、验证结果与未完成阻塞点后立即结束本轮。';
  } else if (isReadOnlyOrSandboxed) {
    actionLine = '请立即停止进一步检索或页面交互，直接将目前已获取的关键事实、文件路径或检查结果整理回报给父会话并立即结束本轮（不要尝试写入项目文件）。';
  } else {
    actionLine = '请立即停止扩张新任务（禁止再派生下级子代理或工作流），将当前最小原子改动落盘（不动 Git 暂存区、不擅自提交），把改动文件、验证结果与未完项清晰回报给父会话并立即结束本轮。';
  }
  return [
    `【天工${stageLabel}】（${roleLabel}）${reasons.join('，')}。`,
    actionLine,
    '重要职责边界：严禁子会话自行写入 .tiangong/execution-board.md 或直接面向用户生成新会话提示词，所有全局汇总与交接统一由顶层主会话完成。'
  ].join('\n');
}

function isStoredCycleStillActive(record, now) {
  if (!record) return false;
  const storedReset = Number(record.resetTimeMs || 0);
  if (storedReset > 0) {
    return now < storedReset;
  }
  return now - Number(record.ts || 0) <= 6 * 60 * 60 * 1000;
}

function isCycleWindowStillActive(windowResetMs, fallbackRecord, now) {
  const reset = Number(windowResetMs || 0);
  if (reset > 0) return now < reset;
  return isStoredCycleStillActive(fallbackRecord, now);
}

/**
 * 统一判定已存储的强收尾 / 软冻结记录在当前时刻与实时配额采样下是否仍处于有效活跃期
 * - 分别校验 5h 窗口与周限额各自的周期 resetTimeMs 与实时新鲜恢复态
 * - 兼容磁盘遗留旧版未写 trigger* / *ResetTimeMs 的记录
 */
function isWindDownRecordActive(
  record,
  quotaSnapshot,
  { fiveHourThreshold = null, weeklyThreshold = null, defaultTrigger5h = false, now = Date.now() } = {}
) {
  if (!record) return false;
  const by5h = Boolean(record.trigger5h);
  const byWeekly = Boolean(record.triggerWeekly);
  const effective5h = by5h || (defaultTrigger5h && !by5h && !byWeekly);
  const effectiveWeekly = byWeekly;
  const fiveHour = quotaSnapshot?.fiveHour;
  const weekly = quotaSnapshot?.weekly;
  const fiveHourHealthy = Boolean(
    fiveHourThreshold !== null && fiveHour?.fresh && fiveHour.remainingPct > fiveHourThreshold
  );
  const weeklyHealthy = Boolean(
    weeklyThreshold !== null && weekly?.fresh && weekly.remainingPct > weeklyThreshold
  );
  if (!effective5h && !effectiveWeekly) {
    return isStoredCycleStillActive(record, now) && !(fiveHourHealthy && weeklyHealthy);
  }
  const active5h = effective5h &&
    isCycleWindowStillActive(record.fiveHourResetTimeMs, record, now) &&
    !fiveHourHealthy;
  const activeWeekly = effectiveWeekly &&
    isCycleWindowStillActive(record.weeklyResetTimeMs, record, now) &&
    !weeklyHealthy;
  return active5h || activeWeekly;
}

/**
 * 检查当前会话是否已在未过期的同周期内触发过强收尾（避免 5h 窗口与周限额先后触线重复注入）
 * - 若调用方传入阈值且实时新鲜采样显示原触发窗口已恢复健康，则不再阻断新一轮触线
 */
export function hasActiveHardWindDown(
  conversationId,
  quotaSnapshot,
  { dataDir, now = Date.now(), qg = null, fiveHourThreshold = null, weeklyThreshold = null } = {}
) {
  const record = getStateKey(`${conversationId}::windDownHard`, { dataDir, now });
  const eff5h = fiveHourThreshold !== null
    ? fiveHourThreshold
    : (qg?.quota ? qg.quota.swarm5hHardWindDownPct : null);
  const effWeekly = weeklyThreshold !== null
    ? weeklyThreshold
    : (qg?.quota ? qg.quota.weeklyWindDownPct : null);
  return isWindDownRecordActive(record, quotaSnapshot, {
    fiveHourThreshold: eff5h,
    weeklyThreshold: effWeekly,
    defaultTrigger5h: false,
    now
  });
}

/**
 * 检查当前会话是否已在未过期的同周期内触发过软冻结（避免 5h 窗口与周限额先后触软冻结线重复注入）
 * - 若调用方传入阈值且实时新鲜采样显示原触发窗口已恢复健康，则不再吞噬另一窗口的新软冻结提醒
 */
export function hasActiveSoftFreeze(
  conversationId,
  quotaSnapshot,
  { dataDir, now = Date.now(), qg = null, fiveHourThreshold = null, weeklyThreshold = null } = {}
) {
  const record = getStateKey(`${conversationId}::windDownSoft`, { dataDir, now });
  const eff5h = fiveHourThreshold !== null
    ? fiveHourThreshold
    : (qg?.quota ? qg.quota.swarm5hSoftFreezePct : null);
  const effWeekly = weeklyThreshold !== null
    ? weeklyThreshold
    : (qg?.quota ? qg.quota.weeklySoftFreezePct : null);
  return isWindDownRecordActive(record, quotaSnapshot, {
    fiveHourThreshold: eff5h,
    weeklyThreshold: effWeekly,
    defaultTrigger5h: true,
    now
  });
}

/**
 * 判断 Swarm 会话当前是否处于本周期低配额收尾或只收不发态（供 Stop 门禁避让）
 * - 优先信任实时新鲜采样：若对应窗口已有新鲜采样且明确恢复高于阈值，不被旧周期标记永久豁免
 */
export function isConversationInWindDown(
  conversationId,
  quotaSnapshot,
  qg,
  { dataDir, now = Date.now(), includeSoftFreeze = false } = {}
) {
  const fiveHour = quotaSnapshot?.fiveHour;
  const weekly = quotaSnapshot?.weekly;

  // 1) 实时新鲜采样检查：纳入单会话与 Swarm 5h/周限额收尾线，防止自定义高单会话 5h 阈值时与 PreToolUse 禁新派子代理互相死锁
  const single5h = Number(qg?.quota?.singleSession5hWindDownPct ?? 0) || 0;
  const fiveHourThreshold = includeSoftFreeze
    ? Math.max(single5h, qg.quota.swarm5hSoftFreezePct, qg.quota.swarm5hHardWindDownPct)
    : Math.max(single5h, qg.quota.swarm5hHardWindDownPct);
  const weeklyThreshold = includeSoftFreeze
    ? Math.max(qg.quota.weeklySoftFreezePct, qg.quota.weeklyWindDownPct)
    : qg.quota.weeklyWindDownPct;

  if (fiveHour?.fresh && fiveHour.remainingPct <= fiveHourThreshold) {
    return true;
  }
  if (weekly?.fresh && weekly.remainingPct <= weeklyThreshold) {
    return true;
  }

  // 2) 检查本周期已记录的强收尾 / 软冻结标记（复用统一窗口周期与实时恢复判定）
  const hardRecord = getStateKey(`${conversationId}::windDownHard`, { dataDir, now });
  if (isWindDownRecordActive(hardRecord, quotaSnapshot, {
    fiveHourThreshold,
    weeklyThreshold,
    defaultTrigger5h: false,
    now
  })) {
    return true;
  }

  if (includeSoftFreeze) {
    const softRecord = getStateKey(`${conversationId}::windDownSoft`, { dataDir, now });
    if (isWindDownRecordActive(softRecord, quotaSnapshot, {
      fiveHourThreshold,
      weeklyThreshold,
      defaultTrigger5h: true,
      now
    })) {
      return true;
    }
  }
  return false;
}

export function formatShortModelDisplay(modelId) {
  const clean = redactCredentialText(modelId);
  return formatModelLabel(clean) || clean;
}

const MAX_SILENT_MODE_FILE_BYTES = 16384;
const DEFAULT_SILENT_DURATION_MS = 3600_000;

/**
 * 获取临时静默状态文件路径（${PLUGIN_DATA}/silent-mode.json）
 */
export function getSilentModePath(dataDir) {
  return join(getPluginDataDir(dataDir), 'silent-mode.json');
}

/**
 * 读取临时静默 1h 状态（到期自动失效，含 BOM / 超限 / 损坏 JSON 一律 Fail-Open 返回非激活）
 */
export function getSilentModeState({ dataDir, now = Date.now() } = {}) {
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const inactive = { active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
  try {
    const filePath = getSilentModePath(dataDir);
    if (!existsSync(filePath)) return inactive;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_SILENT_MODE_FILE_BYTES) return inactive;
    const rawBuf = readFileSync(filePath);
    if (!rawBuf || rawBuf.length > MAX_SILENT_MODE_FILE_BYTES) return inactive;
    if (rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) {
      return inactive;
    }
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return inactive;
    const untilMs = Number(parsed.untilMs);
    const setAt = Number(parsed.setAt);
    if (!Number.isFinite(untilMs) || untilMs <= 0) return inactive;
    const safeSetAt = Number.isFinite(setAt) && setAt > 0 ? setAt : 0;
    if (untilMs <= safeNow) {
      return { active: false, untilMs, setAt: safeSetAt, remainingMs: 0 };
    }
    return {
      active: true,
      untilMs,
      setAt: safeSetAt,
      remainingMs: untilMs - safeNow
    };
  } catch {
    return inactive;
  }
}

/**
 * 判断当前时刻是否处于临时静默期（同时兼容 isSilentActive(now)、isSilentActive(now, { dataDir }) 与 isSilentActive({ dataDir, now })）
 */
export function isSilentActive(nowOrOpts = Date.now(), opts = {}) {
  let now;
  let dataDir;
  if (nowOrOpts && typeof nowOrOpts === 'object') {
    now = Number.isFinite(Number(nowOrOpts.now)) ? Number(nowOrOpts.now) : Date.now();
    dataDir = nowOrOpts.dataDir;
  } else {
    now = Number.isFinite(Number(nowOrOpts)) ? Number(nowOrOpts) : Date.now();
    dataDir = opts?.dataDir;
  }
  return getSilentModeState({ dataDir, now }).active;
}

/**
 * 开启临时静默模式（默认 1 小时 = 3600000ms），原子写入 silent-mode.json
 */
export function enableSilentMode({ dataDir, durationMs = DEFAULT_SILENT_DURATION_MS, now = Date.now() } = {}) {
  const safeNow = Number.isFinite(Number(now)) ? Math.trunc(Number(now)) : Date.now();
  const safeDur = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
    ? Math.trunc(Number(durationMs))
    : DEFAULT_SILENT_DURATION_MS;
  const untilMs = safeNow + safeDur;
  const filePath = getSilentModePath(dataDir);
  withFileLockSync(`${filePath}.lock`, () => {
    atomicWriteFileSync(filePath, JSON.stringify({ untilMs, setAt: safeNow }, null, 2) + '\n');
  });
  return {
    active: true,
    untilMs,
    setAt: safeNow,
    remainingMs: safeDur
  };
}

/**
 * 取消临时静默模式（原子删除 silent-mode.json，Fail-Open）
 */
export function clearSilentMode({ dataDir } = {}) {
  const filePath = getSilentModePath(dataDir);
  try {
    withFileLockSync(`${filePath}.lock`, () => {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    });
    return { ok: true, active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
  } catch {
    return { ok: false, active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
  }
}

/**
 * 按 Hook 约定解析工作区路径（workspaceRoot -> workspacePaths[0] -> cwd）
 */
export function resolvePolicyWorkspaceRoot(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = String(payload.workspaceRoot || '').trim();
  if (direct) return direct;
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const clean = String(p || '').trim();
      if (clean) return clean;
    }
  }
  return String(payload.cwd || '').trim();
}

/**
 * 为 Hook 处理链解析工作区有效策略（带 _policyResolved 幂等标记避免同进程重复读盘）
 */
export function resolveEffectiveHookCtx(payload, ctx) {
  if (!ctx || typeof ctx !== 'object') return ctx;
  if (ctx._policyResolved) return ctx;
  const wsRoot = resolvePolicyWorkspaceRoot(payload);
  const now = ctx.now ?? Date.now();
  if (!wsRoot || !ctx.settings?.modules?.projectPolicy?.enabled) {
    return {
      ...ctx,
      now,
      ...(wsRoot && !ctx.workspaceRoot ? { workspaceRoot: wsRoot } : {}),
      _policyResolved: true
    };
  }
  const effectiveSettings = resolveEffectiveSettings(ctx.settings, wsRoot, {
    dataDir: ctx.dataDir,
    now
  });
  return {
    ...ctx,
    now,
    settings: effectiveSettings,
    workspaceRoot: wsRoot,
    _policyResolved: true
  };
}

/**
 * 在只读隔离沙盒数据目录中探测质量门禁是否触发（用于静默期无副作用检测，避免提前消耗去重键或写入真实 deny/continue 事件）
 */
export function runWithSilentProbeDataDir(ctx, conversationId, fn) {
  try {
    return withProbeDirectory((probeDir, verify) => {
      const realDataDir = ctx?.dataDir ? getPluginDataDir(ctx.dataDir) : '';
      if (realDataDir && existsSync(realDataDir)) {
        // 旧状态可能含敏感键值，临时探测目录同样不能复制原文。
        for (const key of new Set([conversationId, 'anon', 'global'].filter(Boolean))) {
          const state = loadState({ dataDir: realDataDir, key, now: ctx?.now });
          if (Object.keys(state.keys).length) atomicWriteFileSync(getStatePath(probeDir, key), JSON.stringify(state));
        }
      }
      const effectiveQuotaSamplesPath = ctx?.quotaSamplesPath ||
        (realDataDir && existsSync(join(realDataDir, 'quota-samples.json'))
          ? join(realDataDir, 'quota-samples.json')
          : undefined);
      const result = fn({
        ...ctx,
        dataDir: probeDir,
        ...(effectiveQuotaSamplesPath ? { quotaSamplesPath: effectiveQuotaSamplesPath } : {})
      });
      verify();
      return { result, events: readEvents({ dataDir: probeDir, limit: 10 }) };
    });
  } catch {
    return { result: null, events: [] };
  }
}
