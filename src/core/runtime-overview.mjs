/**
 * 天工（TianGong）后台运行时健康度与 Agent 能力只读聚合模块（零第三方依赖）
 * - buildServicesSnapshot：汇总 Sidecar 底座、CDP 桥接与 5 项后台常驻子任务的健康状态
 * - buildCapabilitiesSnapshot：只读聚合当前生效的按需注入配表、Hooks、MCP 工具、常驻规则与技能清单
 * - 全链路 Fail-Open，严格限定仅读取 pluginRoot 目录下的插件内白名单文件
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatModelLabel } from './models.mjs';
import { readPricingCache } from './pricing-store.mjs';
import { readCacheStats } from './cache-monitor.mjs';
import { readQuotaSamples } from './antigravity-db.mjs';
import { buildPluginContextTaxReport } from './prefix-fingerprint.mjs';
import { createDefaultDailyReviewStats, readDailyReviewStats } from './daily-review-stats.mjs';
import { getContextLedgerPath } from './context-ledger.mjs';
import { CONTEXT_LEDGER_VERSION, formatLocalDateKey } from './insights-contract.mjs';
import { getScultaInjectStats } from './evolution-store.mjs';
import { formatCapabilitiesInjectPreview, getSculta3dMode, getUiCraftMode } from '../modules/quota-guard/helpers.mjs';

const MAX_DOC_PREVIEW_CHARS = 48_000;

const HOOK_DESCRIPTIONS = Object.freeze({
  PreToolUse: '拦截 swarm / invoke_subagent / run_workflow 误切 3P、低配额新派、未声明模型、Swarm 蓝图前置/Wave 0/写范围冲突与老会话越线开下阶段，并在 git commit 前优先拦截高置信仓库卫生硬伤与校验非 Swarm 中大型改动独立审查（自动并轨前端与仓库卫生静态线索）',
  PreInvocation: '模型调用前执行首轮冷启动熔断、低配额收尾、按需注入 Swarm 配表与次级施工手册（含压缩重注）、UI Craft 前端工艺与 Sculta 3D 建模双信号自触发、非默认开关覆写、计划漂移与阶段接力提醒',
  Stop: '检查活跃 Swarm 蓝图五段闭环、实施波次或日常非 Swarm 中大型改动是否遗漏独立审查（涉前端改动附带静态扫描线索）、源码改动是否遗漏实机流程验证，以及阶段接力会话是否遗漏拉起下一棒'
});

const MCP_DEV_SERVER_TOOLS = Object.freeze([
  { name: 'dev_server_list', summary: '列出工作区已配置/运行中开发服务器与自动探测候选' },
  { name: 'dev_server_configure', summary: '写入或更新工作区开发服务器启动配置' },
  { name: 'dev_server_start', summary: '按配置启动或重启开发服务器并等待端口就绪' },
  { name: 'dev_server_stop', summary: '安全停止指定开发服务器进程树' },
  { name: 'dev_server_logs', summary: '读取环形缓冲日志并支持流类型与关键词过滤' }
]);

const ROLE_META = Object.freeze([
  { key: 'l1Core', label: 'L1 攻坚' },
  { key: 'codeReviewer', label: '代码审查员' },
  { key: 'visualReviewer', label: '视觉审查员' },
  { key: 'l2Worker', label: 'L2 实施' },
  { key: 'fixer', label: '修复员（Fixer）' },
  { key: 'monitor', label: '看门狗（monitor）' }
]);

// 仅针对对账成功的批次点取已有账本日切片，不触发首屏会话扫描，也不向面板传出身份。
// 账本较大，缓存只保存上次请求的分组数字；文件换代、时间窗或提炼证据变化立即失效。
let lastReviewGroups;
function groupReviewBatches(dataDir, verified, events) {
  const groups = { main: 0, child: 0, relay: 0, evolution: 0, missing: 0 };
  const batches = new Map();
  const launches = events.filter(e => e.event === 'Sidecar' && e.rule === 'evolution_semantic_evolve_launch' &&
    e.action === 'launch' && e.conversationId && e.ts > 0);
  const path = getContextLedgerPath(dataDir);
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 32 * 1024 * 1024) throw new Error('账本超出快照预算');
    const stamp = JSON.stringify([path, st.ino, st.mtimeMs, st.size, verified.map(v => v.row.id), launches.map(e => e.id)]);
    if (lastReviewGroups?.stamp === stamp) return { ...lastReviewGroups.groups };
    const ledger = JSON.parse(readFileSync(path, 'utf8'));
    if (ledger?.version !== CONTEXT_LEDGER_VERSION || !ledger.conversations) throw new Error('账本缺失');
    for (const { row, conversationId } of verified) {
      const conv = ledger.conversations[conversationId];
      const slice = conv?.dailySlices?.[formatLocalDateKey(row.ts)];
      let group = 'missing';
      if (conv?.conversationId === conversationId && conv.lastTranscriptOffset > 0 &&
          (slice?.stepsCount > 0 || slice?.turnsCount > 0 || slice?.calls > 0)) {
        if (row.evolution || launches.some(e => e.conversationId === conversationId && e.ts <= row.ts)) group = 'evolution';
        else if (row.relay) group = 'relay';
        else if (conv.isChild || conv.parentConversationId) group = 'child';
        else if (conv.isChild === false) group = 'main';
      }
      const previous = batches.get(row.batchId);
      batches.set(row.batchId, previous && previous !== group ? 'missing' : group);
    }
    for (const group of batches.values()) groups[group]++;
    lastReviewGroups = { stamp, groups: { ...groups } };
  } catch {
    groups.missing = new Set(verified.map(v => v.row.batchId)).size;
  }
  return groups;
}

/** 按事件时间指定左闭右开的版本或观察窗口；累计值不受窗口筛选影响。 */
export function readDailyReviewObservation({ dataDir, startMs, endMs } = {}) {
  if (!dataDir?.trim()) return { ...createDefaultDailyReviewStats(), unavailable: true, totalIntercepted: 0, totalPassed: 0, totalEvaluated: 0 };
  return readDailyReviewStats({ dataDir, startMs, endMs, reconcileEvents: true,
    groupContext: (verified, events) => groupReviewBatches(dataDir, verified, events) });
}

function createDefaultScultaInjectStats() {
  return {
    totalInjects: 0,
    editedCount: 0,
    noEditCount: 0,
    pendingCount: 0,
    adoptionRatePct: null,
    lastInjectAt: 0
  };
}

function readSafeUtf8(filePath, maxChars = MAX_DOC_PREVIEW_CHARS) {
  try {
    if (!filePath || !existsSync(filePath)) {
      return { exists: false, content: '', bytes: 0, truncated: false, updatedAt: 0 };
    }
    const st = statSync(filePath);
    const raw = readFileSync(filePath, 'utf8');
    const truncated = raw.length > maxChars;
    return {
      exists: true,
      content: truncated ? `${raw.slice(0, maxChars)}\n\n...（内容已截断，仅展示前 ${maxChars} 字符）` : raw,
      bytes: st.size,
      truncated,
      updatedAt: Math.round(st.mtimeMs || 0)
    };
  } catch {
    return { exists: false, content: '', bytes: 0, truncated: false, updatedAt: 0 };
  }
}

function parseMarkdownHeadings(content, limit = 8) {
  const headings = [];
  const lines = String(content || '').split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{1,3}\s+(.+)$/);
    if (m) {
      const title = m[1].trim();
      if (title) headings.push(title);
      if (headings.length >= limit) break;
    }
  }
  return headings;
}

function parseSkillFrontmatter(content) {
  const text = String(content || '').replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) {
    return { name: '', description: '' };
  }
  const endIdx = text.indexOf('\n---', 3);
  if (endIdx === -1) {
    return { name: '', description: '' };
  }
  const block = text.slice(3, endIdx);
  const lines = block.split(/\r?\n/);
  let name = '';
  let description = '';
  let readingDescBlock = false;
  const descLines = [];

  for (const rawLine of lines) {
    if (readingDescBlock) {
      if (/^[ \t]+/.test(rawLine)) {
        descLines.push(rawLine.trim());
        continue;
      }
      readingDescBlock = false;
    }
    const nameMatch = rawLine.match(/^name:\s*(.*)$/i);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }
    const descMatch = rawLine.match(/^description:\s*(.*)$/i);
    if (descMatch) {
      const val = descMatch[1].trim();
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        readingDescBlock = true;
      } else {
        description = val.replace(/^["']|["']$/g, '');
      }
    }
  }

  if (!description && descLines.length > 0) {
    description = descLines.join(' ').trim();
  }
  return { name, description };
}

function resolveStatusTone(workerStatus, fallbackEnabled) {
  if (!workerStatus) {
    return fallbackEnabled ? 'idle' : 'disabled';
  }
  if (workerStatus.stopped) return 'stopped';
  if (workerStatus.running) return 'running';
  if (workerStatus.enabled === false) return 'disabled';
  if (workerStatus.lastError) return 'error';
  if (workerStatus.lastOkAt > 0) return 'ok';
  return 'idle';
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function safeNum(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 汇总 Sidecar 底座、CDP 桥接与 5 个后台常驻子任务的健康状态
 */
export function buildServicesSnapshot({
  startedAt = 0,
  pid = process.pid,
  version = '',
  dataDir = '',
  appDataDir,
  quotaSamplesPath,
  settings,
  cdpStatus = null,
  launcherStatus = null,
  runningCount = 0,
  updateState = null,
  workers = {},
  now = Date.now()
} = {}) {
  const safeSettings = settings || {};
  const globalEnabled = safeSettings.enabled !== false;
  const qgEnabled = globalEnabled && safeSettings.modules?.quotaGuard?.enabled !== false;
  const quotaEnabled = qgEnabled && safeSettings.modules?.quotaGuard?.quota?.enabled !== false;
  const insightsEnabled = globalEnabled && safeSettings.modules?.insights?.enabled !== false;
  const autoUpdateEnabled = safeSettings.autoUpdate?.autoCheckOnStart !== false;
  const updateHours = Number(safeSettings.autoUpdate?.checkIntervalHours || 6);

  const qStatus = typeof workers.quotaSampler?.getStatus === 'function' ? workers.quotaSampler.getStatus() : null;
  const cStatus = typeof workers.cacheMonitor?.getStatus === 'function' ? workers.cacheMonitor.getStatus() : null;
  const lStatus = typeof workers.contextLedgerMonitor?.getStatus === 'function' ? workers.contextLedgerMonitor.getStatus() : null;
  const pStatus = typeof workers.pricingSync?.getStatus === 'function' ? workers.pricingSync.getStatus() : null;

  // 结合持久化快照补全首次状态或未启后台循环时的摘要
  let persistedQuotaAt = 0;
  let persistedQuotaSummary = '';
  try {
    const qSnap = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes: safeSettings.modules?.quotaGuard?.quota?.freshnessMinutes ?? 10,
      now
    });
    if (qSnap?.available) {
      const fiveAt = Number(qSnap.fiveHour?.lastAt) || 0;
      const weekAt = Number(qSnap.weekly?.lastAt) || 0;
      persistedQuotaAt = Math.max(fiveAt, weekAt);
      const parts = [];
      if (typeof qSnap.fiveHour?.remainingPct === 'number') parts.push(`5h ${qSnap.fiveHour.remainingPct.toFixed(1)}%`);
      if (typeof qSnap.weekly?.remainingPct === 'number') parts.push(`周 ${qSnap.weekly.remainingPct.toFixed(1)}%`);
      if (parts.length > 0) persistedQuotaSummary = parts.join(' / ');
    }
  } catch {
    // Fail-Open
  }

  let persistedCacheAt = 0;
  let persistedCacheSummary = '';
  try {
    const cSnap = readCacheStats({ dataDir, now });
    if (cSnap?.updatedAt) {
      persistedCacheAt = cSnap.updatedAt;
      const calls = Number(cSnap.summary24h?.calls) || 0;
      const hit = typeof cSnap.summary24h?.hitRatePct === 'number' ? `${cSnap.summary24h.hitRatePct.toFixed(1)}%` : '-';
      persistedCacheSummary = calls > 0 ? `24h 命中 ${hit}（${calls} 次调用）` : '24h 暂无调用记录';
    }
  } catch {
    // Fail-Open
  }

  let persistedPricingAt = 0;
  let persistedPricingSummary = '内置官方快照';
  try {
    const pSnap = readPricingCache({ dataDir });
    persistedPricingAt = parseIsoMs(pSnap.checkedAt);
    persistedPricingSummary = pSnap.status === 'live'
      ? `实时同步（${pSnap.rates.length} 项费率）`
      : `内置快照（${pSnap.rates.length} 项费率）`;
  } catch {
    // Fail-Open
  }

  const updateCheckedAt = Number(updateState?.lastCheckedAt) || 0;
  const updateStatusCode = String(updateState?.status || 'idle');
  const UPDATE_RUNNING_LABELS = {
    checking: '正在检查新版本',
    downloading: '正在下载更新包',
    verifying: '正在校验 SHA256 完整性',
    installing: '正在原子覆盖安装更新'
  };
  let updateTaskStatus = autoUpdateEnabled ? 'idle' : 'disabled';
  let updateSummary = autoUpdateEnabled ? '等待检查更新' : '已关闭启动自动检查';
  let updateError = '';
  if (Object.hasOwn(UPDATE_RUNNING_LABELS, updateStatusCode)) {
    updateTaskStatus = 'running';
    updateSummary = UPDATE_RUNNING_LABELS[updateStatusCode];
  } else if (updateStatusCode === 'available') {
    updateTaskStatus = 'ok';
    updateSummary = `发现新版本 v${updateState.latestVersion || '?'}${updateState.canInstall ? '（可热更新）' : ''}`;
  } else if (updateStatusCode === 'current' || updateStatusCode === 'completed' || updateStatusCode === 'no-release') {
    updateTaskStatus = 'ok';
    updateSummary = `已是最新 v${updateState.currentVersion || version}`;
  } else if (
    updateStatusCode === 'failed' ||
    updateStatusCode === 'rolled-back' ||
    updateStatusCode === 'rate-limited' ||
    updateStatusCode === 'invalid-config' ||
    updateStatusCode === 'unsupported-release'
  ) {
    updateTaskStatus = 'error';
    const fallbackErr = updateStatusCode === 'rate-limited'
      ? 'GitHub API 限流'
      : (updateStatusCode === 'invalid-config'
        ? '更新仓库配置格式无效'
        : (updateStatusCode === 'unsupported-release' ? '最新 Release 版本格式不受支持' : '检查或更新失败'));
    updateError = String(updateState?.error || fallbackErr);
    updateSummary = updateError;
  }

  const tasks = [
    {
      id: 'quotaSampler',
      name: '额度周期采样器',
      description: '采集 Gemini 5h 与周限额余额及多账号分段校准变化点',
      status: resolveStatusTone(qStatus, quotaEnabled),
      enabled: qStatus ? qStatus.enabled : quotaEnabled,
      intervalMs: qStatus?.intervalMs || 60_000,
      lastRunAt: qStatus?.lastRunAt || persistedQuotaAt,
      lastOkAt: qStatus?.lastOkAt || persistedQuotaAt,
      summary: (qStatus?.lastRunAt ? qStatus.lastSummary : '') || persistedQuotaSummary || (quotaEnabled ? '等待首次采样' : '已随额度守卫停用'),
      error: qStatus?.lastError || '',
      canTrigger: true
    },
    {
      id: 'cacheMonitor',
      name: '缓存命中监测',
      description: '增量扫描本地会话数据库，统计 24h/7d 缓存命中率与突发掉 0 异常',
      status: resolveStatusTone(cStatus, qgEnabled),
      enabled: cStatus ? cStatus.enabled : qgEnabled,
      intervalMs: cStatus?.intervalMs || 45_000,
      lastRunAt: cStatus?.lastRunAt || persistedCacheAt,
      lastOkAt: cStatus?.lastOkAt || persistedCacheAt,
      summary: (cStatus?.lastRunAt ? cStatus.lastSummary : '') || persistedCacheSummary || (qgEnabled ? '等待首次扫描' : '已随模块停用'),
      error: cStatus?.lastError || '',
      canTrigger: true
    },
    {
      id: 'contextLedger',
      name: '上下文账本与指纹扫描',
      description: '维护跨会话 Token/费用账本与前缀缓存变更归因索引',
      status: resolveStatusTone(lStatus, insightsEnabled),
      enabled: lStatus ? lStatus.enabled : insightsEnabled,
      intervalMs: lStatus?.intervalMs || 60_000,
      lastRunAt: lStatus?.lastRunAt || 0,
      lastOkAt: lStatus?.lastOkAt || 0,
      summary: lStatus?.lastSummary || (insightsEnabled ? '等待首次扫描' : '已关闭自动扫描'),
      error: lStatus?.lastError || '',
      canTrigger: true
    },
    {
      id: 'pricingSync',
      name: '官方定价在线同步',
      description: '静默同步 Google 官方文档模型费率并缓存在本地（24h 有效期）',
      status: pStatus ? resolveStatusTone(pStatus, true) : (persistedPricingAt > 0 ? 'ok' : 'idle'),
      enabled: pStatus ? pStatus.enabled : true,
      intervalMs: pStatus?.intervalMs || 24 * 60 * 60 * 1000,
      lastRunAt: pStatus?.lastRunAt || persistedPricingAt,
      lastOkAt: pStatus?.lastOkAt || persistedPricingAt,
      summary: (pStatus?.lastRunAt ? pStatus.lastSummary : '') || persistedPricingSummary,
      error: pStatus?.lastError || '',
      canTrigger: true
    },
    {
      id: 'autoUpdate',
      name: '自动更新检查器',
      description: '定时检查 GitHub Releases 并在全会话空闲时安全热更新',
      status: updateTaskStatus,
      enabled: autoUpdateEnabled,
      intervalMs: Math.max(1, updateHours) * 60 * 60 * 1000,
      lastRunAt: updateCheckedAt,
      lastOkAt: updateTaskStatus === 'ok' ? updateCheckedAt : 0,
      summary: updateSummary,
      error: updateError,
      canTrigger: true
    }
  ];

  const hasError = tasks.some((t) => t.status === 'error') || Boolean(cdpStatus && !cdpStatus.connected && cdpStatus.lastError);

  return {
    checkedAt: now,
    overallStatus: hasError ? 'warn' : (cdpStatus?.connected ? 'ok' : 'degraded'),
    sidecar: {
      id: 'tiangong-bridge',
      version,
      pid,
      startedAt: startedAt || 0,
      uptimeMs: startedAt > 0 ? Math.max(0, now - startedAt) : 0,
      dataDir,
      runningServersCount: Number(runningCount) || 0
    },
    cdp: cdpStatus || {
      connected: false,
      attachedWindows: 0,
      everConnected: false,
      lastError: '',
      portFile: ''
    },
    launcher: launcherStatus || null,
    tasks
  };
}

/**
 * 汇总面向 Agent 的生效约束、钩子、MCP 工具、常驻规则与技能只读清单
 */
export function buildCapabilitiesSnapshot({
  pluginRoot = '',
  settings,
  dataDir = '',
  appDataDir,
  configRoot,
  workspaceRoot = '',
  includeLocalPlugins = false,
  pluginContextTaxOverride = undefined
} = {}) {
  const safeSettings = settings || {};
  const globalEnabled = safeSettings.enabled !== false;
  const qg = safeSettings.modules?.quotaGuard || {};
  const qgEnabled = globalEnabled && qg.enabled !== false;
  const ds = safeSettings.modules?.devServers || {};
  const mcpToolsAllowed = globalEnabled && ds.enabled !== false && ds.agentToolsEnabled !== false;

  // 1. PreInvocation 按需注入配置表与守卫红线
  let injectedPromptPreview = '';
  try {
    if (qgEnabled && qg.modelRouting?.roles) {
      injectedPromptPreview = formatCapabilitiesInjectPreview(safeSettings);
    } else {
      injectedPromptPreview = '（当前全局或额度守卫模块已关闭，PreInvocation 不会向会话按需注入配置表）';
    }
  } catch {
    injectedPromptPreview = '';
  }

  const rolesMap = qg.modelRouting?.roles || {};
  const roles = ROLE_META.map((item) => {
    const modelId = String(rolesMap[item.key] || '');
    return {
      key: item.key,
      label: item.label,
      modelId,
      modelLabel: modelId ? formatModelLabel(modelId) : '-'
    };
  });

  const guardSummary = {
    globalEnabled,
    quotaGuardEnabled: qgEnabled,
    quotaEnabled: Boolean(qgEnabled && qg.quota?.enabled !== false),
    blockThirdPartyPool: Boolean(qgEnabled && qg.quota?.blockThirdPartyPool !== false),
    coldStartBreakerEnabled: Boolean(qgEnabled && qg.cacheProtection?.coldStartBreakerEnabled !== false),
    coldStartMinCtxK: Math.round(safeNum(qg.cacheProtection?.coldStartMinCtxTokens, 150000) / 1000),
    coldStartIdleMinutes: safeNum(qg.cacheProtection?.coldStartIdleMinutes, 60),
    requireBlueprintGate: Boolean(qgEnabled && qg.swarmWorkflow?.requireBlueprintGate !== false),
    autoReviewLoopEnabled: Boolean(qgEnabled && qg.swarmWorkflow?.autoReviewLoopEnabled !== false),
    stopGateRequireReview: Boolean(qgEnabled && qg.swarmWorkflow?.stopGateRequireReview !== false),
    liveVerificationEnabled: Boolean(qgEnabled && qg.liveVerification?.enabled !== false),
    liveVerifyStopGateEnabled: Boolean(
      qgEnabled &&
      qg.liveVerification?.enabled !== false &&
      qg.liveVerification?.stopGateEnabled !== false
    ),
    dailyReviewEnabled: Boolean(qgEnabled && qg.dailyReview?.enabled !== false),
    dailyReviewCommitGateEnabled: Boolean(
      qgEnabled &&
      qg.dailyReview?.enabled !== false &&
      qg.dailyReview?.commitGateEnabled !== false
    ),
    dailyReviewStopGateEnabled: Boolean(
      qgEnabled &&
      qg.dailyReview?.enabled !== false &&
      qg.dailyReview?.stopGateEnabled !== false
    ),
    dailyReviewMinFiles: safeNum(qg.dailyReview?.minSubstantiveFiles, 3),
    dailyReviewMinLines: safeNum(qg.dailyReview?.minChangedLines, 60),
    uiCraft: {
      enabled: Boolean(qgEnabled && qg.uiCraft?.enabled !== false),
      autoInjectEnabled: Boolean(
        qgEnabled &&
        qg.uiCraft?.enabled !== false &&
        qg.uiCraft?.autoInjectEnabled !== false
      ),
      staticAuditEnabled: Boolean(
        qgEnabled &&
        qg.uiCraft?.enabled !== false &&
        qg.uiCraft?.staticAuditEnabled !== false
      ),
      mode: qgEnabled ? getUiCraftMode(safeSettings) : 'off'
    },
    sculta3d: {
      enabled: Boolean(qgEnabled && qg.sculta3d?.enabled !== false),
      autoInjectEnabled: Boolean(
        qgEnabled &&
        qg.sculta3d?.enabled !== false &&
        qg.sculta3d?.autoInjectEnabled !== false
      ),
      mode: qgEnabled ? getSculta3dMode(safeSettings) : 'off'
    },
    repoHygiene: {
      enabled: Boolean(qgEnabled && qg.repoHygiene?.enabled !== false),
      commitGateEnabled: Boolean(
        qgEnabled &&
        qg.repoHygiene?.enabled !== false &&
        qg.repoHygiene?.commitGateEnabled !== false
      ),
      reviewAttachEnabled: Boolean(
        qgEnabled &&
        qg.repoHygiene?.enabled !== false &&
        qg.repoHygiene?.reviewAttachEnabled !== false
      ),
      blockPersonalPaths: String(qg.repoHygiene?.blockPersonalPaths || 'remote_only')
    },
    sessionRelayEnabled: Boolean(qgEnabled && qg.sessionRelay?.enabled !== false),
    escalationRetryLimit: safeNum(qg.swarmWorkflow?.escalationRetryLimit, 2),
    singleSession5hPct: safeNum(qg.quota?.singleSession5hWindDownPct, 3),
    swarm5hSoftPct: safeNum(qg.quota?.swarm5hSoftFreezePct, 5),
    swarm5hHardPct: safeNum(qg.quota?.swarm5hHardWindDownPct, 3),
    weeklySoftPct: safeNum(qg.quota?.weeklySoftFreezePct, 2),
    weeklyHardPct: safeNum(qg.quota?.weeklyWindDownPct, 2)
  };

  // 2. Hooks 清单（读取 hooks.json）
  const hooks = [];
  const rootDir = pluginRoot ? resolve(pluginRoot) : '';
  let hooksConfig = null;
  if (rootDir) {
    try {
      const hooksPath = join(rootDir, 'hooks.json');
      if (existsSync(hooksPath)) {
        hooksConfig = JSON.parse(readFileSync(hooksPath, 'utf8'));
      }
    } catch {
      hooksConfig = null;
    }
  }
  const tgHooks = hooksConfig?.tiangong || {};
  const hooksFileEnabled = tgHooks.enabled !== false;
  for (const eventName of ['PreToolUse', 'PreInvocation', 'Stop']) {
    const entries = Array.isArray(tgHooks[eventName]) ? tgHooks[eventName] : [];
    const matcher = entries.map((e) => e?.matcher).filter(Boolean).join(' | ');
    const hookEffective = eventName === 'Stop'
      ? Boolean(
          qgEnabled && (
            guardSummary.requireBlueprintGate ||
            (guardSummary.autoReviewLoopEnabled && guardSummary.stopGateRequireReview) ||
            guardSummary.dailyReviewStopGateEnabled ||
            guardSummary.liveVerifyStopGateEnabled ||
            guardSummary.sessionRelayEnabled
          )
        )
      : qgEnabled;
    hooks.push({
      event: eventName,
      configured: entries.length > 0,
      active: Boolean(hooksFileEnabled && hookEffective && entries.length > 0),
      matcher: matcher || '*',
      description: HOOK_DESCRIPTIONS[eventName] || ''
    });
  }

  // 3. MCP 工具清单（读取 mcp_config.json）
  let mcpConfigured = false;
  if (rootDir) {
    try {
      const mcpPath = join(rootDir, 'mcp_config.json');
      if (existsSync(mcpPath)) {
        const parsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
        mcpConfigured = Boolean(parsed?.mcpServers?.tiangong);
      }
    } catch {
      mcpConfigured = false;
    }
  }
  const mcp = {
    serverName: 'tiangong',
    configured: mcpConfigured,
    active: Boolean(mcpConfigured && mcpToolsAllowed),
    tools: MCP_DEV_SERVER_TOOLS.map((t) => ({
      ...t,
      enabled: Boolean(mcpConfigured && mcpToolsAllowed)
    }))
  };

  // 4. 常驻规则（rules/AGENTS.md，只读预览）
  const rulesPath = rootDir ? join(rootDir, 'rules', 'AGENTS.md') : '';
  const rulesDoc = readSafeUtf8(rulesPath);
  const rulesHeadings = parseMarkdownHeadings(rulesDoc.content, 8);
  const rules = {
    id: 'rules/AGENTS.md',
    title: rulesHeadings[0] || '天工常驻编排与守卫规则',
    relativePath: 'rules/AGENTS.md',
    exists: rulesDoc.exists,
    bytes: rulesDoc.bytes,
    updatedAt: rulesDoc.updatedAt,
    headings: rulesHeadings,
    truncated: rulesDoc.truncated,
    content: rulesDoc.content
  };

  // 5. 已分发技能清单（skills/*/SKILL.md，只读预览）
  const skills = [];
  const skillsRoot = rootDir ? join(rootDir, 'skills') : '';
  if (skillsRoot && existsSync(skillsRoot)) {
    try {
      const entries = readdirSync(skillsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const dir of entries) {
        const skillFile = join(skillsRoot, dir.name, 'SKILL.md');
        const doc = readSafeUtf8(skillFile);
        if (!doc.exists) continue;
        const fm = parseSkillFrontmatter(doc.content);
        const headings = parseMarkdownHeadings(doc.content, 6);
        skills.push({
          id: dir.name,
          name: fm.name || dir.name,
          description: fm.description || headings[0] || '天工内置技能',
          relativePath: `skills/${dir.name}/SKILL.md`,
          bytes: doc.bytes,
          updatedAt: doc.updatedAt,
          truncated: doc.truncated,
          content: doc.content
        });
      }
    } catch {
      // Fail-Open：技能目录读取失败不影响面板其余内容
    }
  }

  // 6. 日常代码审查门禁命中率观测统计（仅传 dataDir 时读取，避免单测污染或误读本机真实目录）
  const hasDataDir = typeof dataDir === 'string' && dataDir.trim().length > 0;
  let dailyReviewStats;
  try {
    dailyReviewStats = readDailyReviewObservation({ dataDir });
  } catch {
    dailyReviewStats = readDailyReviewObservation();
  }

  // 6b. Sculta 3D 通道注入命中与编辑采纳统计（仅传 dataDir 时读取，避免单测污染或误读本机真实目录）
  let scultaInjectStats;
  try {
    scultaInjectStats = hasDataDir
      ? getScultaInjectStats({ dataDir })
      : createDefaultScultaInjectStats();
  } catch {
    scultaInjectStats = createDefaultScultaInjectStats();
  }

  // 7. 已启用插件上下文税与冲突体检（支持 Sidecar 传入 TTL 缓存结果；单测默认隔离不读本机真实目录）
  let pluginContextTax = null;
  if (pluginContextTaxOverride !== undefined) {
    pluginContextTax = pluginContextTaxOverride;
  } else if (includeLocalPlugins || appDataDir || configRoot) {
    try {
      pluginContextTax = buildPluginContextTaxReport({ appDataDir, configRoot, workspaceRoot });
    } catch {
      pluginContextTax = null;
    }
  }

  return {
    generatedAt: Date.now(),
    injectedPromptPreview,
    roles,
    guardSummary,
    dailyReviewStats,
    scultaInjectStats,
    pluginContextTax,
    hooks,
    mcp,
    rules,
    skills
  };
}
