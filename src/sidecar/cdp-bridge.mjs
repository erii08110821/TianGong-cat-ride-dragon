/**
 * 天工（TianGong）CDP 桥接器（零第三方依赖）
 * - 仅依赖 Node.js >= 22.13 内置模块与全局 WebSocket / fetch
 * - 轮询 DevToolsActivePort，发现 Antigravity Hub 页面并建立独立命名空间绑定（__tiangongHost / __tiangongReceive）
 * - 零外部插件符号依赖，绝不抓取宿主 /main.js
 * - 双向 RPC 路由至本地 supervisor 与配置引擎，并主动向所有已挂载窗口推送实时状态与日志事件
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpHubOrigin, httpHubProbe, httpPageOrigin, matchesLocalService, verifyDesktopListener } from './hub-origin.mjs';
import { readQuotaCycleDetail, readQuotaHistory, readQuotaSamples } from '../core/antigravity-db.mjs';
import { readCacheStats, scanCacheTelemetryOnce } from '../core/cache-monitor.mjs';
import { queryInsightsOverview, scanContextLedgerOnce } from '../core/context-ledger.mjs';
import { appendEvent, clearEvents, readEvents } from '../core/events.mjs';
import {
  INBOX_STATUSES,
  INBOX_TARGET_KINDS,
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_HOW_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_MEMORY_WHY_CHARS,
  MAX_STACK_TAG_LEN,
  MEMORY_SCOPES,
  MEMORY_TYPES,
  MEMORY_STATUSES,
  PROJECT_PROFILES
} from '../core/evolution-contract.mjs';
import {
  EVOLVE_SUGGEST_THRESHOLD,
  applyInboxProposalDecision,
  validateProposalInput,
  recentlyChangedMemoryIds,
  auditMemoryAnchors,
  formatDeterministicMiningSummary,
  getRecentSemanticEvolveLaunchMs,
  runDeterministicMining,
  triggerSemanticEvolveSession
} from '../core/evolution-engine.mjs';
import { orderSemanticEvolveCandidates } from '../core/evolution-scan.mjs';
import { exportEvolveRound } from '../core/evolve-round-export.mjs';
import { getEvolutionReport, listEvolutionReports, recentRunDiagnostics } from '../core/evolution-reports.mjs';
import { getEvolutionDashboard } from '../core/evolution-scheduler.mjs';
import { readEvolutionPolicy } from '../core/evolution-policy.mjs';
import { reviewMemories } from '../core/memory-review.mjs';
import { getGuardOptions, previewTierChange } from '../core/memory-tier-change.mjs';
import { listSettingCalibrations, undoSettingCalibration } from '../core/evolution-calibration.mjs';
import {
  previewRulePatch, listRulePatches, undoRulePatch, cancelPendingRulePatch, applyPendingRulePatchNow
} from '../core/rule-patch.mjs';
import {
  checkExclusiveLockSkip,
  createInboxProposal,
  getEvolutionSummary,
  getMemoryIndexPath,
  isExclusiveLockActive,
  listInboxProposals,
  listProjectMemories,
  listRecordedWorkspaceMetas,
  mergePendingSignalsFile,
  rankWorkspacesByEvolvePending,
  readMemoryIndex,
  memoryIndexStackTags,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  searchMemories,
  updateMemoryStatus,
  upsertProjectMemory
} from '../core/evolution-store.mjs';
import { readSessionFleetAsync } from '../core/fleet-view.mjs';
import { getByokStateJsonPath, recordByokStateJsonFile } from '../core/host-byok.mjs';
import { detectHostHideAccountEmail } from '../core/host-privacy.mjs';
import { syncRepoSharedMemories } from '../core/repo-memory-sync.mjs';
import { resolveReviewChecklistPath } from '../core/repo-tiangong.mjs';
import { applyMemoryPatch, materializeMemoryFile } from '../core/memory-service.mjs';
import {
  EFFORT_LABELS,
  MODEL_CATALOG,
  RESEARCH_SUBAGENT_MODELS,
  getEffectiveCatalogInfo
} from '../core/models.mjs';
import { buildPluginContextTaxReport, scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { readPricingCache, refreshPricingCache } from '../core/pricing-store.mjs';
import { redactCredentialText, redactSensitiveObject } from '../core/privacy-redact.mjs';
import { assertSafeServerInput, inspectServerPayload } from '../modules/dev-servers/credentials.mjs';
import {
  evaluateLightModeSuggestion,
  getPrivatePolicyPath,
  getRepoPolicyPath,
  resolveEffectivePolicy,
  savePrivatePolicyOverlay
} from '../core/project-policy.mjs';
import { recordByokStateInStore } from '../core/quota-store.mjs';
import { readRoutingStats, resetRoutingStats } from '../core/routing-stats.mjs';
import { buildCapabilitiesSnapshot, buildServicesSnapshot } from '../core/runtime-overview.mjs';
import {
  DELTA_BASE_MODES,
  INSIGHTS_RPC_METHODS,
  SESSION_HISTORY_PARTS,
  SESSION_SEARCH_DEFAULT_LIMIT,
  SESSION_SEARCH_MAX_LIMIT,
  SESSION_SEARCH_QUERY_MAX_CHARS,
  SESSION_SEARCH_QUERY_MIN_CHARS,
  SESSION_SEARCH_SOURCES
} from '../core/insights-contract.mjs';
import {
  previewSessionFile,
  readSessionDelta,
  readSessionDetailAsync,
  readSessionHistory,
  readSessionOverviewCard,
  readSessionStepDetail
} from '../core/session-detail.mjs';
import { getSearchIndexStatus, replayCommandReminders, searchSessions } from '../core/session-search-fts.mjs';
import {
  DEFAULT_SETTINGS,
  getPluginDataDir,
  loadSettings,
  resetSettings,
  sanitizeSettings,
  saveSettings
} from '../core/settings.mjs';
import { parseCheckedJson, requireCredentialFree } from '../core/checked-json.mjs';
import {
  acknowledgeReleaseNotes,
  readInstalledVersion,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  runUpdateCheck,
  runUpdateInstall
} from '../core/updater.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';
import {
  deleteServerConfig,
  saveServerGroups,
  upsertServerConfig
} from '../modules/dev-servers/config.mjs';
import {
  clearSilentMode,
  enableSilentMode,
  getSilentModeState
} from '../modules/quota-guard/helpers.mjs';
import {
  configureLaunchers,
  getLauncherStatus,
  manualLaunchCommand,
  maybeActivateCdpOnMissingPort,
  recordDebugPortReady,
  restoreLaunchers,
  scheduleRelaunchWithDebugPort,
  verifyRelaunchStarted
} from './cdp-launcher.mjs';
import {
  executeKillPortOwner,
  lookupPortOwner,
  openConfigFile,
  openExternalUrlInBrowser,
  openUrlInBrowser
} from './control-server.mjs';
import { FORK_META, FORK_REPOSITORY, UPSTREAM_REPOSITORY_URL, isBlockedUpstreamRepo } from '../core/fork-meta.mjs';
import { createCatRideDragonRpc, summarizeCatRideDragonForDiagnostics } from './cat-ride-dragon-rpc.mjs';
import { createMemoryConsoleRpc } from './memory-console-rpc.mjs';
import { devToolsPortFile, isWslEnvironment } from './paths.mjs';

const BINDING_NAME = '__tiangongHost';
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.2.0';
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const NON_HUB_CACHE_TTL_MS = 30_000;
const PLUGIN_TAX_CACHE_TTL_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 3500;
const DEFAULT_CDP_CMD_TIMEOUT_MS = 5000;
const MAX_RPC_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_SETTINGS_BYTES = 256 * 1024;
const DEFAULT_SILENT_DURATION_MS = 3600_000;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_MEMORY_SCOPES_SET = new Set(MEMORY_SCOPES);
const VALID_MEMORY_STATUSES_SET = new Set(MEMORY_STATUSES);
const VALID_INBOX_STATUSES_SET = new Set(INBOX_STATUSES);
const VALID_INBOX_TARGET_KINDS_SET = new Set(INBOX_TARGET_KINDS);
const VALID_PROJECT_PROFILES_SET = new Set(PROJECT_PROFILES);
const VALID_SESSION_SEARCH_SOURCES_SET = new Set(SESSION_SEARCH_SOURCES);

const REPO_WRITE_PATHS_BY_EFFECTIVE_KIND = Object.freeze({
  hygiene_rule: '.tiangong/hygiene.json',
  checklist_item: '.tiangong/review-checklist.md',
  memory_shared: '.tiangong/memory.json'
});

const MEMORY_TARGET_KINDS_SET = new Set([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global'
]);

const MEMORY_INDEX_TARGET_KINDS = new Set([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global',
  'memory_update',
  'stale_cleanup'
]);

const POLICY_KEY_LABELS = Object.freeze({
  enabled: '启用天工全局守卫与增强',
  'autoUpdate.autoCheckOnStart': '启动时自动检查更新',
  'autoUpdate.autoInstallOnIdle': '空闲时自动热更新',
  'autoUpdate.checkIntervalHours': '更新检查周期（小时）',
  'autoUpdate.repository': '更新源仓库',
  'quotaGuard.enabled': '启用配额与行为守卫总开关',
  'quota.enabled': '启用 Gemini 低配额自动收尾',
  'quota.freshnessMinutes': '额度采样新鲜度上限（分钟）',
  'quota.singleSession5hWindDownPct': '单会话 5h 强收尾阈值（%）',
  'quota.swarm5hSoftFreezePct': '多代理 5h 软冻结阈值（%）',
  'quota.swarm5hHardWindDownPct': '多代理 5h 强收尾阈值（%）',
  'quota.weeklySoftFreezePct': '多代理周限额软冻结阈值（%）',
  'quota.weeklyWindDownPct': '周限额强收尾阈值（%）',
  'quota.blockThirdPartyPool': '禁止 Swarm 切往 3P 池',
  'cacheProtection.coldStartBreakerEnabled': '启用首轮冷启动熔断闸',
  'cacheProtection.coldStartMinCtxTokens': '冷启动上下文阈值（tokens）',
  'cacheProtection.coldStartIdleMinutes': '闲置缓存过期线（分钟）',
  'cacheProtection.coldStartModelSwitchAction': '冷启动切模型触发动作',
  'cacheProtection.coldStartIdleAction': '冷启动超时闲置触发动作',
  'cacheProtection.exemptAutomationColdStart': '豁免定时自动化冷启动',
  'cacheProtection.blockDuplicateSameModelSwitch': '禁止同模型重复切换',
  'cacheProtection.blockLargeCtxModelSwitch': '禁止大上下文原地切换模型',
  'cacheProtection.largeCtxSwitchThresholdTokens': '大上下文原地切换阈值（tokens）',
  'cacheProtection.largeCtxSwitchAction': '大上下文切模型触发动作',
  'modelRouting.requireExplicitSwarmModel': 'swarm add 强制显式声明模型',
  'modelRouting.autoFillModelByRoleName': '漏填模型按角色名自动补填',
  'modelRouting.enforceMonitorModel': '强制锁定 monitor 模型',
  'modelRouting.enforceResearchSubagentFlash': '只读子代理自动降档',
  'modelRouting.researchSubagentModel': 'research 子代理目标模型',
  'modelRouting.readOnlySubagentTypes': '只读子代理类型白名单',
  'modelRouting.roles.l1Core': 'L1 攻坚默认模型',
  'modelRouting.roles.codeReviewer': '代码审查员默认模型',
  'modelRouting.roles.visualReviewer': '视觉审查员默认模型',
  'modelRouting.roles.l2Worker': 'L2 实施默认模型',
  'modelRouting.roles.fixer': '修复员默认模型',
  'modelRouting.roles.monitor': '看门狗默认模型',
  'swarmWorkflow.requireBlueprintGate': 'Swarm 启用 5 段施工蓝图门禁',
  'swarmWorkflow.autoReviewLoopEnabled': 'Swarm 启用独立审改闭环',
  'swarmWorkflow.stopGateRequireReview': 'Stop 未审查兜底门禁',
  'swarmWorkflow.escalationRetryLimit': '同根因升级 L1 轮次上限',
  'swarmWorkflow.planDriftReminderEnabled': '启用 plan.json 漂移提醒',
  'swarmWorkflow.planDriftMinMissingWorkers': 'plan.json 漏录提醒阈值',
  'liveVerification.enabled': '启用实机流程验证护卫',
  'liveVerification.stopGateEnabled': 'Stop 实机验证防偷懒门禁',
  'dailyReview.enabled': '启用日常代码审查护卫',
  'dailyReview.commitGateEnabled': 'git commit 提交前独立审查硬闸',
  'dailyReview.stopGateEnabled': 'Stop 最终收尾独立审查门禁',
  'dailyReview.minSubstantiveFiles': '日常审查实质文件数阈值',
  'dailyReview.minChangedLines': '日常审查改动行数阈值',
  'dailyReview.maxInterceptsPerBatch': '同批次最大拦截次数',
  'uiCraft.enabled': '启用前端交互工艺护卫',
  'uiCraft.autoInjectEnabled': 'UI Craft 双信号自动唤醒',
  'uiCraft.staticAuditEnabled': '审查出口前端静态扫描并轨',
  'sculta3d.enabled': '启用 Sculta 3D 建模自触发',
  'sculta3d.autoInjectEnabled': 'Sculta 3D 双信号自动唤醒',
  'repoHygiene.enabled': '启用通用仓库卫生审计',
  'repoHygiene.commitGateEnabled': '提交前拦截高置信卫生硬伤',
  'repoHygiene.reviewAttachEnabled': '日常审查附带仓库卫生线索',
  'repoHygiene.blockPersonalPaths': '个人绝对路径拦截策略',
  'repoHygiene.maxRuleWarnBytes': '常驻规则警告阈值（字节）',
  'repoHygiene.maxRuleBlockBytes': '常驻规则阻断阈值（字节）',
  'repoHygiene.maxInterceptsPerBatch': '提交卫生拦截防死锁上限',
  'sessionRelay.enabled': '启用长任务阶段自动接力',
  'sessionRelay.ctxThresholdTokens': '预防换棒上下文水位（tokens）',
  'sessionRelay.finalItemMaxCtxTokens': '末项质量保护上限（tokens）',
  'sessionRelay.maxCompactions': '被动压缩换棒阈值',
  'sessionRelay.maxWorkers': '单会话业务 Worker 上限',
  'sessionRelay.maxHops': '最大连续自动接力棒数',
  'sessionRelay.confirmRunningTimeoutSec': '接力确认超时（秒）',
  'evolution.enabled': '启用主动演进与跨端记忆',
  'evolution.autoEvolveEnabled': '空闲且配额充足时自动提炼与复审',
  'evolution.frictionCollectionEnabled': '启用后台摩擦信号采集',
  'evolution.instantMemoryEnabled': '启用即时记忆（memory_* 工具与兜底补记）',
  'evolution.memoryRecallEnabled': '启用记忆送达（开局补注与情境提醒）',
  'evolution.memoryRecallMaxChars': '情境提醒单条最大字符数',
  'evolution.memoryRecallMaxPerTurn': '每次最多提醒记忆条数',
  'evolution.miningIntervalHours': '确定性挖掘周期（小时）',
  'evolution.inboxSoftCap': '演进收件箱待审批软上限',
  'safetyFence.enabled': '启用事中安全围栏',
  'safetyFence.maxForceAskPerTurn': '单轮最多强制确认次数',
  'projectPolicy.enabled': '启用四层项目策略引擎',
  'projectPolicy.defaultProfile': '默认项目画像',
  'projectPolicy.allowRepoOverride': '允许仓库共享配置覆盖白名单',
  'devServers.enabled': '启用开发服务器托管模块',
  'devServers.overviewPanelEnabled': '会话概览挂载服务器区块',
  'devServers.agentToolsEnabled': '允许 Agent 调用 dev_server 工具',
  'devServers.autoEnableCdp': '自动修补 CDP 调试端口',
  'devServers.autoDetectEnabled': '自动探测工作区候选服务',
  'devServers.stopOnHostExit': '宿主退出时清理托管服务',
  'devServers.maxLogLines': '单服务日志缓冲上限（行）',
  'devServers.readyTimeoutSec': '服务就绪等待超时（秒）',
  'devServers.showOtherWorkspaces': '显示其他工作区运行中服务',
  'insights.enabled': '启用跨会话洞察与账本',
  'insights.sessionTabsEnabled': '挂载会话三 Tab 栏',
  'insights.resetTabOnConversationChange': '切换会话重置为对话 Tab',
  'insights.fleetTabVisibility': '会话编队 Tab 可见性',
  'insights.defaultOverviewRange': '总览默认时间范围',
  'insights.defaultTimelineGranularity': '时间线默认粒度',
  'insights.defaultTimelineMode': '时间线默认视图模式',
  'insights.contextPlacement': '上下文视图显示位置',
  'insights.overviewAutoSteps': '自动切换总览步数阈值',
  'insights.defaultDeltaBase': '上下文增量对比基准',
  'insights.defaultToolSort': '工具调用默认排序',
  'insights.defaultFileSort': '文件活动默认排序',
  'insights.contextJumpEnabled': '显示直跳上下文快捷按钮',
  'insights.contextModalShortcut': '居中上下文浮层快捷键',
  'insights.accountEmailPrivacy': '账号邮箱隐私显示',
  'insights.numberFormat': '数字显示格式',
  'reminders.titleBadgeEnabled': '启用标题栏未读提醒角标',
  'reminders.systemNotificationEnabled': '启用热缓存闲置系统通知',
  'reminders.cacheIdleLeadMinutes': '热缓存闲置提前提醒（分钟）',
  'reminders.cooldownSec': '轻提醒防打扰冷却（秒）',
  'insights.search.enabled': '启用跨会话全文检索索引',
  'insights.search.indexClaudeHistory': '跨会话检索包含 Claude 历史记录',
  'catRideDragon.schemaVersion': '猫猫骑龙配置架构版本',
  'catRideDragon.enabled': '启用猫猫骑龙（Codex CLI 协同攻坚）',
  'catRideDragon.autoInjectEnabled': '猫猫骑龙双信号自动唤醒',
  'catRideDragon.stopGuardEnabled': 'Stop 未审结龙娘回合防漏检门禁',
  'catRideDragon.adapter': '猫猫骑龙执行器适配器',
  'catRideDragon.codexPath': 'Codex CLI 可执行文件路径',
  'catRideDragon.defaultModel': '默认 Codex 模型覆盖',
  'catRideDragon.defaultReasoningEffort': '默认推理强度覆盖',
  'catRideDragon.proxyMode': 'Codex 子进程代理环境模式',
  'catRideDragon.defaultSandbox': '默认 Codex 沙箱模式',
  'catRideDragon.defaultWorkspaceMode': '默认工作区隔离模式',
  'catRideDragon.disableCodexMcp': '隔离屏蔽 Codex 外部 MCP 与用户配置',
  'catRideDragon.autoDeleteThreadOnClose': '结案后自动清理 Codex 线程记录',
  'catRideDragon.extraDenyReadGlobs': '额外禁止读入上下文路径规则',
  'catRideDragon.timeoutSec': '单轮执行超时上限（秒）',
  'catRideDragon.maxRounds': '最大打回审改轮次上限',
  'catRideDragon.maxDiffFiles': '单轮最大改动文件数上限',
  'catRideDragon.maxDiffLines': '单轮最大改动行数上限',
  'catRideDragon.runHygieneAudit': '结案审计联动仓库卫生扫描',
  'catRideDragon.syncBlueprint': '同步联动工程蓝图编排'
});

const POLICY_PRIORITY_KEYS = [
  'dailyReview.enabled',
  'dailyReview.commitGateEnabled',
  'dailyReview.stopGateEnabled',
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines',
  'liveVerification.enabled',
  'liveVerification.stopGateEnabled',
  'swarmWorkflow.requireBlueprintGate',
  'swarmWorkflow.autoReviewLoopEnabled',
  'swarmWorkflow.stopGateRequireReview',
  'uiCraft.autoInjectEnabled',
  'sculta3d.autoInjectEnabled',
  'repoHygiene.enabled',
  'repoHygiene.commitGateEnabled',
  'repoHygiene.reviewAttachEnabled',
  'safetyFence.enabled',
  'safetyFence.maxForceAskPerTurn',
  'quota.blockThirdPartyPool',
  'evolution.enabled',
  'evolution.memoryRecallEnabled'
];

const SENSITIVE_DIAG_KEY_RE = /^(?:authorization|cookie|set-cookie|password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|x-api-key|client[_-]?secret|private[_-]?key)$/i;
const DIAG_EXTRA_REDACT_RULES = [
  // 事件读取端已经统一脱敏，导出时沿用诊断包的既有占位符。
  [/(\b(?:Bearer|Basic)\s+)\[已脱敏:令牌\]/gi, '$1<REDACTED>'],
  [/\[已脱敏:(?:密钥|令牌)\]/g, '<REDACTED_SECRET>'],
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1<REDACTED>'],
  [/(\b(?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|cookie)\s*[:=]\s*["']?)[^\s"',;}\]]{8,}/gi, '$1<REDACTED>'],
  [/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1<REDACTED>@'],
  [/(?<![A-Za-z0-9_-])(?:sk-ant-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9_-])/g, '<REDACTED_SECRET>'],
  [/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'`<>)}\]]+/g, '<LOCAL_PATH>'],
  [/(^|[\s"'`(=,:;\[\]{}<>|])\/mnt\/[a-z]\/[^\s"'`<>)}\]]+/gi, '$1<LOCAL_PATH>']
];

const HUB_PROBE_EXPRESSION = `(function(){try{if(typeof location==='undefined'||location.protocol!=='https:')return false;if(typeof globalThis.__tiangongNative!=='undefined')return true;if(typeof document!=='undefined'&&(document.querySelector('[data-testid="overview-panel"]')||document.querySelector('a[href="/customizations"]')||document.querySelector('[data-testid="plugins-button"]')))return true;var ua=typeof navigator!=='undefined'?String(navigator.userAgent||''):'';var title=typeof document!=='undefined'?String(document.title||''):'';return /Antigravity\\//i.test(ua)&&(/Antigravity/i.test(title)||/^\\/(?:c\\/[a-zA-Z0-9]|forked\\/[a-zA-Z0-9]|customizations|plugins|tiangong)/.test(location.pathname||''));}catch(_e){return false;}})()`;

function resolveDefaultPluginRoot() {
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..'),
    resolve(here, '../..')
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

function serializeForJs(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 读取概览面板客户端注入源码（优先构建期内联常量，未定义时回退读取同目录源文件）
 */
export function loadOverviewClientSource() {
  try {
    const inlined = __TIANGONG_OVERVIEW_CLIENT_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取同目录文件
  }
  return readFileSync(new URL('./overview-client.js', import.meta.url), 'utf8');
}

function readFirstExistingSource(relativePaths) {
  for (const rel of relativePaths) {
    try {
      const path = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(path)) {
        return readFileSync(path, 'utf8');
      }
    } catch {
      // 忽略路径解析异常
    }
  }
  return '';
}

/**
 * 读取左侧栏原生入口与主面板客户端注入源码（优先构建期内联常量，未定义时按需回退读取构建产物）
 */
export function loadSidebarPanelSource() {
  try {
    const inlined = __TIANGONG_SIDEBAR_PANEL_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取构建产物
  }
  return readFirstExistingSource(['../../dist/sidebar-panel.js', './sidebar-panel.js']);
}

/**
 * 读取会话顶部三 Tab 客户端注入源码（优先构建期内联常量，未定义时按需回退读取构建产物）
 */
export function loadSessionTabsSource() {
  try {
    const inlined = __TIANGONG_SESSION_TABS_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取构建产物
  }
  return readFirstExistingSource(['../../dist/session-tabs.js', './session-tabs.js']);
}

/**
 * 构造带版本注入的客户端可执行脚本（包含右侧概览卡片、左侧栏原生主面板与会话三 Tab）
 */
export function buildInjectionScript(
  version = FALLBACK_VERSION,
  rawSource,
  rawSidebarSource,
  rawSessionTabsSource
) {
  const overviewSource = typeof rawSource === 'string' && rawSource
    ? rawSource
    : loadOverviewClientSource();
  const sidebarSource = typeof rawSidebarSource === 'string'
    ? rawSidebarSource
    : loadSidebarPanelSource();
  const sessionTabsSource = typeof rawSessionTabsSource === 'string'
    ? rawSessionTabsSource
    : loadSessionTabsSource();
  const chunks = [overviewSource];
  if (sidebarSource) {
    chunks.push(sidebarSource);
  }
  if (sessionTabsSource) {
    chunks.push(sessionTabsSource);
  }
  const combined = chunks.join('\n');
  const safeVersionLiteral = JSON.stringify(String(version || FALLBACK_VERSION));
  return combined.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, () => safeVersionLiteral);
}

/**
 * 解析 DevToolsActivePort 文件中的监听端口号
 */
export function readDebugPortFromFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  if (!text) return null;
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d{1,5}$/.test(firstLine)) return null;
  const port = Number.parseInt(firstLine, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function detectWslHostGatewayIp() {
  try {
    const raw = readFileSync('/proc/net/route', 'utf8');
    const lines = raw.split(/\r?\n/).slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 3 && cols[1] === '00000000' && /^[0-9a-fA-F]{8}$/.test(cols[2])) {
        const hex = cols[2];
        const octets = [
          parseInt(hex.slice(6, 8), 16),
          parseInt(hex.slice(4, 6), 16),
          parseInt(hex.slice(2, 4), 16),
          parseInt(hex.slice(0, 2), 16)
        ];
        return octets.join('.');
      }
    }
  } catch {
    // 非 Linux 或无权限读取时忽略
  }
  return '';
}

function isCandidatePageTarget(target) {
  if (!target || target.type !== 'page') return false;
  if (typeof target.webSocketDebuggerUrl !== 'string' || !/^wss?:\/\//i.test(target.webSocketDebuggerUrl)) {
    return false;
  }
  const urlStr = typeof target.url === 'string' ? target.url.trim() : '';
  if (!urlStr || /^(?:devtools|chrome|chrome-extension|about|edge):/i.test(urlStr)) {
    return false;
  }
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return isLikelyHubTarget(target);
  } catch {
    return false;
  }
}

function isLikelyHubTarget(target) {
  const title = typeof target?.title === 'string' ? target.title : '';
  if (/Antigravity/i.test(title)) return true;
  try {
    const parsed = new URL(String(target?.url || ''));
    if (/^\/(?:c|forked)\/[a-zA-Z0-9]|^\/(?:customizations|plugins|tiangong)(?:\/|$)/.test(parsed.pathname)) return true;
  } catch {
    // 忽略解析异常
  }
  return false;
}

function rewriteWsHostIfNeeded(wsUrl, activeHost) {
  if (!activeHost || activeHost === '127.0.0.1' || activeHost === 'localhost') {
    return wsUrl;
  }
  try {
    const parsed = new URL(wsUrl);
    if (ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      parsed.hostname = activeHost;
      return parsed.toString();
    }
  } catch {
    // 忽略重写失败
  }
  return wsUrl;
}

function decodeWsMessageData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data || '');
}

function createInvalidParamsError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PARAMS';
  err.status = 400;
  return err;
}

function createCodedError(message, code = 'RPC_ERROR', status = 400, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (Number.isInteger(status)) err.status = status;
  Object.assign(err, extra);
  return err;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function stripDangerousKeysDeep(node, depth = 0) {
  if (depth > 24) return undefined;
  if (node === null || node === undefined) return node;
  if (typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    const arr = [];
    for (let i = 0; i < node.length; i += 1) {
      const cleaned = stripDangerousKeysDeep(node[i], depth + 1);
      arr.push(cleaned === undefined ? null : cleaned);
    }
    return arr;
  }
  const out = {};
  for (const key of Object.getOwnPropertyNames(node)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const cleaned = stripDangerousKeysDeep(node[key], depth + 1);
    if (cleaned !== undefined) {
      out[key] = cleaned;
    }
  }
  return out;
}

function scrubDiagnosticsAuthTokens(node, depth = 0, seen = new Set()) {
  if (depth > 14 || node === null || node === undefined) return node;
  if (typeof node === 'string') {
    let out = node;
    for (const [re, repl] of DIAG_EXTRA_REDACT_RULES) {
      out = out.replace(re, repl);
    }
    return out;
  }
  if (typeof node !== 'object') return node;
  if (seen.has(node)) return '[Circular]';
  seen.add(node);
  try {
    if (Array.isArray(node)) {
      return node.map((item) => scrubDiagnosticsAuthTokens(item, depth + 1, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      out[k] = (SENSITIVE_DIAG_KEY_RE.test(k) && typeof v === 'string' && v.trim())
        ? '<REDACTED>'
        : scrubDiagnosticsAuthTokens(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(node);
  }
}

function resolveTaskTone(workerStatus, fallbackEnabled) {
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

function readNestedByPath(obj, pathParts) {
  let cur = obj;
  for (const part of pathParts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function getPolicyShortKeyValue(settingsObj, shortKey) {
  if (!settingsObj || typeof settingsObj !== 'object' || !shortKey) return undefined;
  if (shortKey === 'enabled') return settingsObj.enabled;
  if (shortKey.startsWith('autoUpdate.')) {
    return readNestedByPath(settingsObj.autoUpdate, shortKey.slice('autoUpdate.'.length).split('.'));
  }
  if (shortKey.startsWith('projectPolicy.')) {
    return readNestedByPath(settingsObj.modules?.projectPolicy, shortKey.slice('projectPolicy.'.length).split('.'));
  }
  if (shortKey.startsWith('devServers.')) {
    return readNestedByPath(settingsObj.modules?.devServers, shortKey.slice('devServers.'.length).split('.'));
  }
  if (shortKey.startsWith('insights.')) {
    return readNestedByPath(settingsObj.modules?.insights, shortKey.slice('insights.'.length).split('.'));
  }
  if (shortKey.startsWith('reminders.')) {
    return readNestedByPath(settingsObj.modules?.insights?.reminders, shortKey.slice('reminders.'.length).split('.'));
  }
  if (shortKey.startsWith('catRideDragon.')) {
    return readNestedByPath(settingsObj.modules?.catRideDragon, shortKey.slice('catRideDragon.'.length).split('.'));
  }
  if (shortKey.startsWith('quotaGuard.')) {
    return readNestedByPath(settingsObj.modules?.quotaGuard, shortKey.slice('quotaGuard.'.length).split('.'));
  }
  return readNestedByPath(settingsObj.modules?.quotaGuard, shortKey.split('.'));
}

/**
 * 创建天工 CDP 桥接器实例
 */
export function createCdpBridge(options = {}) {
  const dataDir = options.dataDir;
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const supervisor = options.supervisor;
  if (!supervisor) {
    throw new Error('createCdpBridge 缺少 supervisor 实例。');
  }

  const getSettings = typeof options.getSettings === 'function'
    ? options.getSettings
    : () => loadSettings({ dataDir });

  const isOverviewEnabledFn = typeof options.isOverviewEnabled === 'function'
    ? options.isOverviewEnabled
    : () => {
      const s = getSettings();
      return Boolean(s?.enabled && s?.modules?.devServers?.enabled && s?.modules?.devServers?.overviewPanelEnabled);
    };

  const resolvePortFile = typeof options.portFile === 'string' && options.portFile
    ? () => options.portFile
    : () => devToolsPortFile({
      platform: options.platform,
      env: options.env,
      home: options.home
    });

  const pollIntervalMs = Number.isFinite(Number(options.pollIntervalMs)) && Number(options.pollIntervalMs) >= 50
    ? Number(options.pollIntervalMs)
    : DEFAULT_POLL_INTERVAL_MS;
  const cdpTimeoutMs = Number.isFinite(Number(options.cdpTimeoutMs)) && Number(options.cdpTimeoutMs) >= 200
    ? Number(options.cdpTimeoutMs)
    : DEFAULT_CDP_CMD_TIMEOUT_MS;
  const maxRpcResponseBytes = Number.isFinite(Number(options.maxRpcResponseBytes)) && Number(options.maxRpcResponseBytes) > 0
    ? Math.floor(Number(options.maxRpcResponseBytes))
    : MAX_RPC_RESPONSE_BYTES;
  const activateRetryDelayMs = Number.isFinite(Number(options.activateRetryDelayMs)) && Number(options.activateRetryDelayMs) >= 0
    ? Number(options.activateRetryDelayMs)
    : 60_000;
  const skipHubProbe = Boolean(options.skipHubProbe);

  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : globalThis.fetch;
  const WebSocketCtor = options.WebSocketClass || globalThis.WebSocket;
  const maybeActivateCdpFn = typeof options.maybeActivateCdpFn === 'function'
    ? options.maybeActivateCdpFn
    : maybeActivateCdpOnMissingPort;
  const recordDebugPortReadyFn = typeof options.recordDebugPortReadyFn === 'function'
    ? options.recordDebugPortReadyFn
    : recordDebugPortReady;
  const openUrlFn = options.openUrlFn;
  const openFileFn = options.openFileFn;
  const rawClientSource = options.overviewClientSource;
  const rawSidebarSource = options.sidebarPanelSource;
  const rawSessionTabsSource = options.sessionTabsSource;
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const appDataDir = options.appDataDir;
  const effectiveSearchAppDataDir = options.searchAppDataDir ?? appDataDir;
  const claudeConfigDir = options.claudeConfigDir;
  const getSearchIndexerState = typeof options.getSearchIndexerState === 'function'
    ? options.getSearchIndexerState
    : () => ({ indexing: false });
  const quotaSamplesPath = options.quotaSamplesPath;
  const findPortOwnerFn = typeof options.findPortOwnerFn === 'function' ? options.findPortOwnerFn : null;
  const killPortOwnerFn = typeof options.killPortOwnerFn === 'function' ? options.killPortOwnerFn : null;
  const killProcessTreeFn = typeof options.killProcessTreeFn === 'function' ? options.killProcessTreeFn : null;
  const updaterFetcher = typeof options.updaterFetcher === 'function' ? options.updaterFetcher : globalThis.fetch;
  const updaterRestartFn = options.updaterRestartFn;
  const onSettingsUpdated = typeof options.onSettingsUpdated === 'function'
    ? options.onSettingsUpdated
    : null;
  const onRefreshQuota = typeof options.onRefreshQuota === 'function'
    ? options.onRefreshQuota
    : null;
  const onRefreshCacheStats = typeof options.onRefreshCacheStats === 'function'
    ? options.onRefreshCacheStats
    : null;
  const onRefreshContextLedger = typeof options.onRefreshContextLedger === 'function'
    ? options.onRefreshContextLedger
    : null;
  const onRefreshPricing = typeof options.onRefreshPricing === 'function'
    ? options.onRefreshPricing
    : null;
  const getServiceWorkers = typeof options.getServiceWorkers === 'function'
    ? options.getServiceWorkers
    : () => ({});
  const sidecarStartedAt = Number.isFinite(Number(options.startedAt)) && Number(options.startedAt) > 0
    ? Number(options.startedAt)
    : Date.now();
  const onRequestSelfRestart = typeof options.onRequestSelfRestart === 'function'
    ? options.onRequestSelfRestart
    : null;
  const onUpdateStateWritten = typeof options.onUpdateStateWritten === 'function'
    ? options.onUpdateStateWritten
    : null;
  const cdpActions = {
    configureLaunchers: options.cdpActions?.configureLaunchers || configureLaunchers,
    restoreLaunchers: options.cdpActions?.restoreLaunchers || restoreLaunchers,
    manualLaunchCommand: options.cdpActions?.manualLaunchCommand || manualLaunchCommand,
    scheduleRelaunchWithDebugPort: options.cdpActions?.scheduleRelaunchWithDebugPort || scheduleRelaunchWithDebugPort,
    verifyRelaunchStarted: options.cdpActions?.verifyRelaunchStarted || verifyRelaunchStarted,
    getLauncherStatus: options.cdpActions?.getLauncherStatus || getLauncherStatus
  };

  const sessions = new Map();
  const nonHubTargets = new Map();

  let running = false;
  let pollTimer = null;
  let pollInFlight = false;
  let connected = false;
  let everConnected = false;
  let lastError = '';
  let lastPortFile = resolvePortFile();
  let missingPortPolls = 0;
  let autoActivateAttempted = false;
  let nextAutoActivateAt = 0;
  let autoActivateInFlight = false;
  let recordedReadyOnce = false;

  function getClientPublicSettings() {
    const s = getSettings();
    const ds = s?.modules?.devServers || {};
    const ins = s?.modules?.insights || {};
    return {
      enabled: Boolean(isOverviewEnabledFn()),
      globalEnabled: Boolean(s?.enabled),
      autoDetectEnabled: ds.autoDetectEnabled !== false,
      showOtherWorkspaces: ds.showOtherWorkspaces !== false,
      maxLogLines: Number.isInteger(ds.maxLogLines) ? ds.maxLogLines : 1000,
      readyTimeoutSec: Number.isInteger(ds.readyTimeoutSec) ? ds.readyTimeoutSec : 30,
      insights: {
        enabled: ins.enabled !== false,
        sessionTabsEnabled: ins.sessionTabsEnabled !== false,
        resetTabOnConversationChange: ins.resetTabOnConversationChange !== false,
        fleetTabVisibility: typeof ins.fleetTabVisibility === 'string' && ins.fleetTabVisibility
          ? ins.fleetTabVisibility
          : 'always',
        defaultOverviewRange: typeof ins.defaultOverviewRange === 'string' && ins.defaultOverviewRange
          ? ins.defaultOverviewRange
          : 'cycle',
        defaultTimelineGranularity: typeof ins.defaultTimelineGranularity === 'string' && ins.defaultTimelineGranularity
          ? ins.defaultTimelineGranularity
          : 'turn',
        defaultTimelineMode: typeof ins.defaultTimelineMode === 'string' && ins.defaultTimelineMode
          ? ins.defaultTimelineMode
          : 'total',
        contextPlacement: typeof ins.contextPlacement === 'string' && ins.contextPlacement
          ? ins.contextPlacement
          : 'all',
        overviewAutoSteps: typeof ins.overviewAutoSteps === 'number' && Number.isFinite(ins.overviewAutoSteps) && ins.overviewAutoSteps >= 0
          ? Math.floor(ins.overviewAutoSteps)
          : 200,
        defaultDeltaBase: typeof ins.defaultDeltaBase === 'string' && ins.defaultDeltaBase
          ? ins.defaultDeltaBase
          : 'turn',
        defaultToolSort: typeof ins.defaultToolSort === 'string' && ins.defaultToolSort
          ? ins.defaultToolSort
          : 'size',
        defaultFileSort: typeof ins.defaultFileSort === 'string' && ins.defaultFileSort
          ? ins.defaultFileSort
          : 'count',
        contextJumpEnabled: ins.contextJumpEnabled !== false,
        contextModalShortcut: typeof ins.contextModalShortcut === 'string' && ins.contextModalShortcut.trim()
          ? ins.contextModalShortcut.trim()
          : 'Ctrl+Alt+K',
        accountEmailPrivacy: ins.accountEmailPrivacy === 'mask' || ins.accountEmailPrivacy === 'show'
          ? ins.accountEmailPrivacy
          : 'auto',
        numberFormat: ins.numberFormat === 'zh' ? 'zh' : 'en',
        reminders: (() => {
          const rem = ins.reminders && typeof ins.reminders === 'object' ? ins.reminders : {};
          const lead = Number(rem.cacheIdleLeadMinutes);
          const cooldown = Number(rem.cooldownSec);
          return {
            titleBadgeEnabled: rem.titleBadgeEnabled !== false,
            systemNotificationEnabled: rem.systemNotificationEnabled === true,
            cacheIdleLeadMinutes: Number.isFinite(lead) ? Math.min(30, Math.max(2, Math.round(lead))) : 8,
            cooldownSec: Number.isFinite(cooldown) ? Math.min(600, Math.max(10, Math.round(cooldown))) : 60
          };
        })()
      }
    };
  }

  function safeComputeWorkspaceHash(wsRoot) {
    if (typeof wsRoot !== 'string' || !wsRoot.trim()) return '';
    try {
      return computeWorkspaceHash(wsRoot, { requireExists: false });
    } catch {
      return '';
    }
  }

  function collectKnownWorkspaces({ recordedMetas = null } = {}) {
    const out = [];
    const seen = new Set();
    const pushRoot = (rawRoot) => {
      if (typeof rawRoot !== 'string' || !rawRoot.trim()) return;
      try {
        const normRoot = normalizeWorkspaceRoot(rawRoot, { collapseWorktree: true, requireExists: false });
        const wsHash = safeComputeWorkspaceHash(normRoot);
        if (!wsHash || seen.has(wsHash)) return;
        seen.add(wsHash);
        out.push({
          workspaceRoot: normRoot,
          workspaceHash: wsHash,
          name: basename(normRoot) || normRoot
        });
      } catch {
        // Fail-Open
      }
    };

    const workers = getServiceWorkers() || {};
    if (typeof workers.evolutionMaintainer?.getObservedWorkspaces === 'function') {
      try {
        for (const root of workers.evolutionMaintainer.getObservedWorkspaces()) {
          pushRoot(root);
        }
      } catch {
        // Fail-Open
      }
    }
    if (typeof supervisor?.listAllRunning === 'function') {
      try {
        for (const srv of supervisor.listAllRunning()) {
          if (srv?.workspaceRoot) pushRoot(srv.workspaceRoot);
        }
      } catch {
        // Fail-Open
      }
    }
    const baseDataDir = getPluginDataDir(dataDir);
    const serversDir = join(baseDataDir, 'servers');
    if (existsSync(serversDir)) {
      try {
        for (const name of readdirSync(serversDir)) {
          if (!name.endsWith('.json') || name.endsWith('.lock')) continue;
          try {
            const doc = JSON.parse(readFileSync(join(serversDir, name), 'utf8').replace(/^\uFEFF/, ''));
            if (doc?.workspaceRoot) pushRoot(doc.workspaceRoot);
          } catch {
            // 跳过损坏文件
          }
        }
      } catch {
        // Fail-Open
      }
    }
    const metas = Array.isArray(recordedMetas) ? recordedMetas : listRecordedWorkspaceMetas({ dataDir });
    for (const meta of metas) {
      if (!meta || !meta.workspaceHash || seen.has(meta.workspaceHash)) continue;
      if (meta.workspaceRoot && isAbsolute(meta.workspaceRoot) && existsSync(meta.workspaceRoot)) {
        let normMetaRoot = meta.workspaceRoot;
        try {
          normMetaRoot = normalizeWorkspaceRoot(meta.workspaceRoot, { collapseWorktree: true, requireExists: false });
        } catch {
          // 保留原绝对路径
        }
        seen.add(meta.workspaceHash);
        out.push({
          workspaceRoot: normMetaRoot,
          workspaceHash: meta.workspaceHash,
          name: meta.name || basename(normMetaRoot) || normMetaRoot
        });
      }
    }
    return out;
  }

  function buildWorkspaceMetaContext() {
    const recordedMetas = listRecordedWorkspaceMetas({ dataDir });
    const knownWorkspaces = collectKnownWorkspaces({ recordedMetas });
    const lookup = new Map();
    for (const item of knownWorkspaces) {
      if (item && item.workspaceHash && !lookup.has(item.workspaceHash)) {
        lookup.set(item.workspaceHash, {
          name: item.name || basename(item.workspaceRoot || '') || '',
          workspaceRoot: item.workspaceRoot || ''
        });
      }
    }
    for (const meta of recordedMetas) {
      if (meta && meta.workspaceHash && !lookup.has(meta.workspaceHash)) {
        lookup.set(meta.workspaceHash, {
          name: meta.name || basename(meta.workspaceRoot || '') || '',
          workspaceRoot: meta.workspaceRoot || ''
        });
      }
    }
    return { lookup, knownWorkspaces };
  }

  function enrichEvolutionWorkspaceMeta(item, lookup) {
    if (!item || typeof item !== 'object') return item;
    const wsHash = typeof item.workspaceHash === 'string' ? item.workspaceHash.trim() : '';
    if (!wsHash) {
      return { ...item, workspaceName: '', workspaceRoot: '' };
    }
    const matched = lookup.get(wsHash);
    const fallbackName =
      (typeof item.evidence?.workspaceName === 'string' && item.evidence.workspaceName.trim()) ||
      (typeof item.sourceEvidence?.workspaceName === 'string' && item.sourceEvidence.workspaceName.trim()) ||
      '';
    return {
      ...item,
      workspaceName: matched?.name || fallbackName,
      workspaceRoot: matched?.workspaceRoot || ''
    };
  }

  function proposedCommands(item, original) {
    const draft = item.draftPayload || {};
    const parts = Array.isArray(draft.parts) ? draft.parts : [];
    const groups = item.targetKind === 'memory_update' ? [draft.patch, ...parts] :
      MEMORY_TARGET_KINDS_SET.has(item.targetKind) ? [draft] : [];
    if (original && (draft.operation === 'expand_scope' ||
        (original.tier === 'T1' && Array.isArray(draft.patch?.triggers) &&
          !draft.patch.triggerKinds?.includes('command') && !draft.patch.triggers.some(t => t?.kind === 'command')))) {
      groups.push(original);
    }
    return [...new Set(groups.flatMap(g => Array.isArray(g?.triggers)
      ? g.triggers.filter(t => t?.kind === 'command').map(t => t.value)
      : Array.isArray(g?.triggers?.commands) ? g.triggers.commands : []))];
  }

  function reminderPreview(patterns, scope, workspaceHash) {
    const global = scope === 'memory_global' || scope === 'global';
    if (!readSessionSearchRuntimeState().enabled || (!global && !workspaceHash) || !scope ||
        scope === 'memory_stack' || scope === 'stack') return { available: false, patterns };
    return { ...replayCommandReminders(patterns, { dataDir, workspaceHash: global ? '' : workspaceHash }), patterns, global };
  }

  function readSessionSearchRuntimeState() {
    const settings = dataDir ? loadSettings({ dataDir }) : getSettings();
    const globalEnabled = settings?.enabled !== false;
    const insightsCfg = settings?.modules?.insights ?? settings?.insights ?? {};
    const searchCfg = insightsCfg?.search && typeof insightsCfg.search === 'object' ? insightsCfg.search : {};
    const enabled = Boolean(globalEnabled && insightsCfg?.enabled !== false && searchCfg.enabled !== false);
    const claudeEnabled = Boolean(searchCfg.indexClaudeHistory === true);
    let isIndexing = false;
    try {
      isIndexing = Boolean(getSearchIndexerState()?.indexing);
    } catch {
      isIndexing = false;
    }
    return { enabled, claudeEnabled, isIndexing };
  }

  function resolveObservedWorkspaceRootByHash(wsHash) {
    const target = typeof wsHash === 'string' ? wsHash.trim() : '';
    if (!target) return '';
    const known = collectKnownWorkspaces();
    const matched = known.find((w) => w.workspaceHash === target);
    return matched ? matched.workspaceRoot : '';
  }

  function resolvePolicyWorkspace(rawWorkspaceRoot) {
    if (typeof rawWorkspaceRoot === 'string' && rawWorkspaceRoot.trim()) {
      const trimmed = rawWorkspaceRoot.trim();
      try {
        return normalizeWorkspaceRoot(trimmed, { collapseWorktree: true, requireExists: false });
      } catch {
        return resolve(trimmed);
      }
    }
    const known = collectKnownWorkspaces();
    return known[0]?.workspaceRoot || '';
  }

  function rebuildIndexesForScope({ scope = '', workspaceHash = '', workspaceRoot = '', settings = null, now = Date.now() } = {}) {
    const baseSettings = settings || loadSettings({ dataDir });
    const isGlobalOrStack = scope === 'global' || scope === 'stack';
    const targetHashes = new Set();
    const known = collectKnownWorkspaces();
    const rootByHash = new Map(known.map((w) => [w.workspaceHash, w.workspaceRoot]));

    if (workspaceHash) {
      targetHashes.add(workspaceHash);
      if (workspaceRoot && !rootByHash.has(workspaceHash)) {
        rootByHash.set(workspaceHash, workspaceRoot);
      }
    }
    if (isGlobalOrStack) {
      for (const w of known) {
        targetHashes.add(w.workspaceHash);
      }
      const projectsDir = join(getPluginDataDir(dataDir), 'projects');
      if (existsSync(projectsDir)) {
        try {
          for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
            if (entry.isDirectory() && existsSync(getMemoryIndexPath(entry.name, dataDir))) {
              targetHashes.add(entry.name);
            }
          }
        } catch {
          // Fail-Open
        }
      }
    }

    const rebuilt = [];
    for (const targetHash of targetHashes) {
      let stackTags = [];
      const wsRoot = rootByHash.get(targetHash) || '';
      if (wsRoot) {
        try {
          const policy = resolveEffectivePolicy(baseSettings, wsRoot, { dataDir, now, emitEvents: false });
          if (Array.isArray(policy?.stackTags)) {
            stackTags = policy.stackTags;
          }
        } catch {
          stackTags = [];
        }
      } else {
        const prevIdx = readMemoryIndex(targetHash, { dataDir });
        stackTags = memoryIndexStackTags(prevIdx);
      }
      rebuildMemoryIndex(targetHash, { dataDir, stackTags, now });
      rebuilt.push(targetHash);
    }
    return rebuilt;
  }

  function resolveTopEvolveWorkspace(observedWorkspaces) {
    const list = Array.isArray(observedWorkspaces) ? observedWorkspaces : [];
    if (list.length === 0) return null;
    const byHash = new Map();
    for (const item of list) {
      if (item && typeof item.workspaceHash === 'string' && item.workspaceHash && item.workspaceRoot) {
        byHash.set(item.workspaceHash, item);
      }
    }
    const ranked = orderSemanticEvolveCandidates(
      rankWorkspacesByEvolvePending({ dataDir }).filter((r) => byHash.has(r.workspaceHash)),
      { getLastLaunchMs: getRecentSemanticEvolveLaunchMs }
    );
    for (const r of ranked) {
      const match = byHash.get(r.workspaceHash);
      if (match) {
        return {
          workspaceHash: match.workspaceHash,
          workspaceRoot: match.workspaceRoot,
          name: match.name || basename(match.workspaceRoot) || match.workspaceHash.slice(0, 8),
          evolvePending: r.evolvePending
        };
      }
    }
    return null;
  }

  function buildEvolutionSummaryPayload(
    now = Date.now(),
    { workspaceHash = '', workspaceRoot = '', knownWorkspaces = null } = {}
  ) {
    let filterHash = String(workspaceHash || '').trim();
    if (!filterHash && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
      filterHash = safeComputeWorkspaceHash(workspaceRoot.trim());
    }
    const base = getEvolutionSummary({ dataDir, workspaceHash: filterHash });
    const globalSummary = filterHash ? getEvolutionSummary({ dataDir }) : base;
    const lockInfo = isExclusiveLockActive({ dataDir, now });
    const workers = getServiceWorkers() || {};
    const maintainerStatus = typeof workers.evolutionMaintainer?.getStatus === 'function'
      ? workers.evolutionMaintainer.getStatus()
      : null;
    const observedWorkspaces = Array.isArray(knownWorkspaces) ? knownWorkspaces : collectKnownWorkspaces();
    const topEvolveWorkspace = filterHash ? null : resolveTopEvolveWorkspace(observedWorkspaces);
    return {
      ...base,
      workspaceHash: filterHash,
      globalInboxPending: Number(globalSummary?.inboxByStatus?.pending ?? 0),
      exclusiveLockActive: Boolean(lockInfo?.active),
      maintainerStatus,
      observedWorkspaces,
      topEvolveWorkspace,
      evolveSuggestThreshold: EVOLVE_SUGGEST_THRESHOLD
    };
  }

  function broadcastEvolutionUpdated(meta = {}, now = Date.now()) {
    const summary = buildEvolutionSummaryPayload(now);
    void broadcastEvent('evolution-updated', {
      ...summary,
      ...meta,
      summary
    });
    return summary;
  }

  const memoryConsoleRpc = createMemoryConsoleRpc({
    dataDir,
    appDataDir: effectiveSearchAppDataDir,
    claudeConfigDir,
    getServiceWorkers,
    getSettings,
    collectKnownWorkspaces: () => collectKnownWorkspaces(),
    buildWorkspaceMetaContext: () => buildWorkspaceMetaContext(),
    enrichEvolutionWorkspaceMeta: (item, lookup) => enrichEvolutionWorkspaceMeta(item, lookup),
    rebuildIndexesForScope: (opts) => rebuildIndexesForScope(opts),
    resolveObservedWorkspaceRootByHash: (hash) => resolveObservedWorkspaceRootByHash(hash),
    broadcastEvolutionUpdated: (meta, now) => broadcastEvolutionUpdated(meta, now),
    createInvalidParamsError,
    createCodedError
  });

  const catRideDragonRpc = createCatRideDragonRpc({
    dataDir,
    pluginRoot,
    getSettings: () => loadSettings({ dataDir }),
    runDoctorAsync: options.runCatRideDragonDoctorAsync,
    createInvalidParamsError,
    createCodedError
  });

  function buildWorkspacePolicySnapshot(rawWorkspaceRoot, now = Date.now()) {
    const settings = loadSettings({ dataDir });
    const wsRoot = resolvePolicyWorkspace(rawWorkspaceRoot);
    const policy = resolveEffectivePolicy(settings, wsRoot, { dataDir, now, emitEvents: false });
    const allowRepoOverride = settings?.modules?.projectPolicy?.allowRepoOverride !== false;

    let profileSource = 'global';
    if (allowRepoOverride && policy?.repoConfig?.profile) {
      profileSource = 'repo';
    } else if (policy?.privateOverlay?.profile) {
      profileSource = 'private';
    }

    const allSourceKeys = Object.keys(policy?.sources || {});
    const prioritySet = new Set(POLICY_PRIORITY_KEYS);
    const orderedKeys = [
      ...POLICY_PRIORITY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(policy?.sources || {}, k)),
      ...allSourceKeys.filter((k) => !prioritySet.has(k))
    ];

    const entries = orderedKeys.map((key) => ({
      key,
      label: POLICY_KEY_LABELS[key] || key,
      value: getPolicyShortKeyValue(policy.settings, key),
      defaultValue: getPolicyShortKeyValue(DEFAULT_SETTINGS, key),
      source: policy.sources[key] || 'global'
    }));

    const lightModeSuggestion = wsRoot
      ? evaluateLightModeSuggestion(wsRoot, { dataDir })
      : { shouldSuggest: false, reason: '' };

    return {
      workspaceRoot: wsRoot,
      workspaceHash: policy?.workspaceHash || '',
      profile: policy?.profile || 'heavy_engineering',
      profileSource,
      stackTags: Array.isArray(policy?.stackTags) ? policy.stackTags : [],
      hasRepoConfig: Boolean(policy?.hasRepoConfig),
      hasPrivateOverlay: Boolean(policy?.hasPrivateOverlay),
      repoConfigPath: wsRoot ? getRepoPolicyPath(wsRoot) : '',
      privatePolicyPath: wsRoot ? getPrivatePolicyPath(wsRoot, { dataDir }) : '',
      deniedKeys: Array.isArray(policy?.deniedKeys) ? policy.deniedKeys : [],
      relaxedKeys: Array.isArray(policy?.relaxedKeys) ? policy.relaxedKeys : [],
      ignoredKeys: Array.isArray(policy?.ignoredKeys) ? policy.ignoredKeys : [],
      entries,
      lightModeSuggestion
    };
  }

  function buildCatalogPayload() {
    try {
      const info = getEffectiveCatalogInfo({ dataDir });
      return {
        models: Array.isArray(info?.models) ? info.models : MODEL_CATALOG,
        effortLabels: EFFORT_LABELS,
        researchSubagentModels: RESEARCH_SUBAGENT_MODELS,
        source: info?.source || 'builtin',
        fetchedAt: Number(info?.fetchedAt) || 0
      };
    } catch {
      return {
        models: MODEL_CATALOG,
        effortLabels: EFFORT_LABELS,
        researchSubagentModels: RESEARCH_SUBAGENT_MODELS,
        source: 'builtin',
        fetchedAt: 0
      };
    }
  }

  function buildPanelStatePayload(now = Date.now()) {
    const settings = loadSettings({ dataDir });
    const installedVersion = readInstalledVersion(pluginRoot, version);
    const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes: freshness,
      now
    });
    const quotaHistory = readQuotaHistory({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      rangeDays: 30,
      includeCheckpoints: false,
      limit: 500,
      freshnessMinutes: freshness,
      now
    });
    const pricingCache = readPricingCache({ dataDir });
    const pricingInfo = {
      status: pricingCache.status,
      checkedAt: pricingCache.checkedAt,
      rateCount: pricingCache.rates.length
    };
    const events = readEvents({ dataDir, limit: 200 });
    const routingStats = readRoutingStats({ dataDir });
    const cacheStats = readCacheStats({ dataDir, now });
    const totalSavedUsd = Number(
      events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
    );
    const rawRepoSlug = settings.autoUpdate?.repository;
    const repoSlug = (rawRepoSlug && !isBlockedUpstreamRepo(rawRepoSlug)) ? rawRepoSlug : FORK_REPOSITORY;
    const updateState = reconcileReleaseNotesState({
      dataDir,
      pluginRoot,
      currentVersion: installedVersion,
      repository: repoSlug,
      now
    });
    const hostPrivacyInfo = detectHostHideAccountEmail();
    const workers = getServiceWorkers() || {};
    const silentMode = getSilentModeState({ dataDir, now });
    const evolutionSummary = buildEvolutionSummaryPayload(now);
    const reminders = typeof workers.reminderEngine?.getUnreadState === 'function'
      ? workers.reminderEngine.getUnreadState()
      : { unreadCount: 0, items: [] };

    return {
      version: installedVersion,
      repositoryUrl: `https://github.com/${repoSlug}`,
      upstreamRepositoryUrl: UPSTREAM_REPOSITORY_URL,
      forkMeta: FORK_META,
      dataDir: getPluginDataDir(dataDir),
      settings,
      hostPrivacy: {
        hideAccountEmail: Boolean(hostPrivacyInfo.hidden),
        detected: Boolean(hostPrivacyInfo.detected),
        source: hostPrivacyInfo.source || ''
      },
      quota,
      quotaHistory,
      pricingInfo,
      events,
      totalSavedUsd,
      routingStats,
      cacheStats,
      updateState,
      catalog: buildCatalogPayload(),
      silentMode,
      evolutionSummary,
      reminders
    };
  }

  let cachedPluginTax = null;
  const resolveCapabilitiesPluginTax = ({ workspaceRoot = '', force = false } = {}) => {
    const now = Date.now();
    const normWs = String(workspaceRoot || '').trim();
    if (
      !force &&
      cachedPluginTax &&
      cachedPluginTax.workspaceRoot === normWs &&
      now - cachedPluginTax.at < PLUGIN_TAX_CACHE_TTL_MS
    ) {
      return cachedPluginTax.report;
    }
    const report = buildPluginContextTaxReport({ appDataDir, workspaceRoot: normWs });
    cachedPluginTax = { workspaceRoot: normWs, at: now, report };
    return report;
  };

  function buildRuntimeHealthPayload(now = Date.now()) {
    const settings = loadSettings({ dataDir });
    const installedVersion = readInstalledVersion(pluginRoot, version);
    const updateState = readUpdateState({ dataDir, currentVersion: installedVersion, now });
    const cdp = getStatus();
    const launcher = cdpActions.getLauncherStatus({ dataDir });
    const workers = getServiceWorkers() || {};
    const snapshot = buildServicesSnapshot({
      startedAt: sidecarStartedAt,
      pid: process.pid,
      version: installedVersion,
      dataDir: getPluginDataDir(dataDir),
      appDataDir,
      quotaSamplesPath,
      settings,
      cdpStatus: cdp,
      launcherStatus: launcher,
      runningCount: computeRunningCount(),
      updateState,
      workers,
      now
    });

    const evoSummary = buildEvolutionSummaryPayload(now);
    const evoStatus = evoSummary.maintainerStatus;
    const evoEnabled = Boolean(
      settings.enabled !== false &&
      settings.modules?.quotaGuard?.enabled !== false &&
      settings.modules?.quotaGuard?.evolution?.enabled !== false
    );
    const evoTask = {
      id: 'evolutionMaintainer',
      name: '主动演进与记忆维护',
      description: '异步归并摩擦信号、跨端记忆桥接、双环挖掘与代码锚点防腐',
      status: resolveTaskTone(evoStatus, evoEnabled),
      enabled: evoStatus ? Boolean(evoStatus.enabled) : evoEnabled,
      intervalMs: evoStatus?.mergeIntervalMs || 60_000,
      lastRunAt: evoStatus?.lastRunAt || 0,
      lastOkAt: evoStatus?.lastOkAt || 0,
      summary: (evoStatus?.lastRunAt ? evoStatus.lastSummary : '') ||
        (evoEnabled
          ? `待审批 ${evoSummary.inboxByStatus.pending} 条 / 活跃记忆 ${evoSummary.memoriesByStatus.active} 条`
          : '主动演进已停用'),
      error: evoStatus?.lastError || '',
      canTrigger: true
    };

    const remStatus = typeof workers.reminderEngine?.getStatus === 'function'
      ? workers.reminderEngine.getStatus()
      : null;
    const remUnread = typeof workers.reminderEngine?.getUnreadState === 'function'
      ? workers.reminderEngine.getUnreadState()
      : { unreadCount: 0, items: [] };
    const remCfg = settings.modules?.insights?.reminders || {};
    const remEnabled = Boolean(
      settings.enabled !== false &&
      settings.modules?.insights?.enabled !== false &&
      (remCfg.titleBadgeEnabled !== false || remCfg.systemNotificationEnabled === true)
    );
    const remTask = {
      id: 'reminderEngine',
      name: '热缓存闲置轻提醒',
      description: '每 30 秒巡检高上下文会话热缓存窗口并推送未读角标提醒',
      status: resolveTaskTone(remStatus, remEnabled),
      enabled: remStatus ? Boolean(remStatus.enabled) : remEnabled,
      intervalMs: remStatus?.intervalMs || 30_000,
      lastRunAt: remStatus?.lastRunAt || 0,
      lastOkAt: remStatus?.lastOkAt || 0,
      summary: (remStatus?.lastRunAt ? remStatus.lastSummary : '') ||
        (remEnabled ? '等待首次巡检' : '轻提醒已停用'),
      error: remStatus?.lastError || '',
      canTrigger: true
    };

    const tasks = [...(snapshot.tasks || []), evoTask, remTask];
    const hasExtraError = evoTask.status === 'error' || remTask.status === 'error';
    const overallStatus = hasExtraError ? 'warn' : snapshot.overallStatus;

    return {
      ...snapshot,
      overallStatus,
      tasks,
      evolution: evoSummary,
      reminders: {
        unreadCount: remUnread.unreadCount,
        items: remUnread.items,
        status: remStatus
      },
      manualCommand: cdpActions.manualLaunchCommand()
    };
  }

  function computeRunningCount() {
    const runningList = typeof supervisor.listAllRunning === 'function'
      ? supervisor.listAllRunning()
      : [];
    const active = runningList.filter(
      (item) => item && (
        item.status === 'running' ||
        item.status === 'starting' ||
        item.status === 'stopping' ||
        item.status === 'attached'
      )
    ).length;
    if (active === 0 && typeof supervisor.hasRunningServers === 'function' && supervisor.hasRunningServers()) {
      return 1;
    }
    return active;
  }

  async function notifySettingsChanged() {
    if (onSettingsUpdated) {
      await Promise.resolve(onSettingsUpdated()).catch(() => {});
    } else {
      await broadcastEvent('settings-changed', getClientPublicSettings());
    }
  }

  function getCandidateHosts() {
    if (Array.isArray(options.cdpHosts) && options.cdpHosts.length > 0) {
      return options.cdpHosts;
    }
    const hosts = ['127.0.0.1'];
    const envHost = String(options.env?.ANTIGRAVITY_CDP_HOST || process.env.ANTIGRAVITY_CDP_HOST || '').trim();
    if (envHost && !hosts.includes(envHost)) {
      hosts.push(envHost);
    }
    if (isWslEnvironment({ platform: options.platform, env: options.env })) {
      const gw = detectWslHostGatewayIp();
      if (gw && !hosts.includes(gw)) {
        hosts.push(gw);
      }
    }
    return hosts;
  }

  async function dispatchRpc(method, params = {}) {
    if (!String(method).startsWith('servers.') && !String(method).startsWith('panel.devServers')) {
      return handleRpc(method, params);
    }
    // 桥接器也可由页面直接调用，不一定经过 HTTP 控制面。只返回展示副本，
    // 绝不把脱敏占位传回配置写入或启动流程，也不修改临时启动参数 env。
    try {
      if (method === 'servers.configure' || method === 'servers.saveGroups') {
        assertSafeServerInput(params);
      } else if (method === 'servers.start' || method === 'servers.startGroup' ||
        (method === 'panel.devServersAction' && ['start', 'restart'].includes(params?.action))) {
        assertSafeServerInput([params?.workspaceRoot, params?.name, params?.group]);
      }
      return inspectServerPayload(await handleRpc(method, params)).value;
    } catch (err) {
      const { value } = inspectServerPayload({ ...err, message: err?.message || String(err) });
      throw createCodedError(value?.message || '服务器操作失败', value?.code, value?.status, stripDangerousKeysDeep(value));
    }
  }

  async function handleRpc(method, params) {
    switch (method) {
      case 'servers.ping':
        return {
          ok: true,
          version,
          pid: process.pid,
          settings: getClientPublicSettings()
        };

      case 'servers.list': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        const pubSettings = getClientPublicSettings();
        const includeDetected = typeof params.includeDetected === 'boolean'
          ? params.includeDetected
          : pubSettings.autoDetectEnabled;
        const listed = await supervisor.listWorkspace(params.workspaceRoot, { includeDetected });
        return {
          ...listed,
          settings: pubSettings
        };
      }

      case 'servers.configure': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        const action = params.action || 'upsert';
        if (action === 'delete') {
          const rawName = typeof params.name === 'string' && params.name.trim()
            ? params.name.trim()
            : (typeof params.config?.name === 'string' ? params.config.name.trim() : '');
          if (!rawName) {
            throw new Error('待删除的服务名称不能为空。');
          }
          const delRes = deleteServerConfig(params.workspaceRoot, rawName, {
            target: params.target || 'auto',
            dataDir
          });
          if (delRes.deleted) await supervisor.stopServer(params.workspaceRoot, rawName);
          const listed = await supervisor.listWorkspace(params.workspaceRoot);
          void broadcastEvent('server-state', { workspaceRoot: listed.workspaceRoot, refresh: true });
          return {
            saved: true,
            deleted: delRes.deleted,
            source: delRes.source,
            servers: listed.servers
          };
        }
        if (action === 'upsert') {
          if (!params.config || typeof params.config !== 'object' || Array.isArray(params.config)) {
            throw new Error('缺少合法的服务配置对象 config。');
          }
          const upRes = upsertServerConfig(params.workspaceRoot, params.config, {
            target: params.target || 'launch.json',
            dataDir
          });
          const listed = await supervisor.listWorkspace(params.workspaceRoot);
          void broadcastEvent('server-state', { workspaceRoot: listed.workspaceRoot, refresh: true });
          return {
            saved: true,
            targetPath: upRes.targetPath,
            source: upRes.source,
            config: upRes.config,
            servers: listed.servers
          };
        }
        throw new Error(`不支持的配置操作：${String(action)}`);
      }

      case 'servers.start': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        const trimmedName = typeof params?.name === 'string' ? params.name.trim() : '';
        const trimmedGroup = typeof params?.group === 'string' ? params.group.trim() : '';
        if (!trimmedName && !trimmedGroup) {
          throw new Error('缺少服务名称 name 或服务组名称 group。');
        }
        if (trimmedName && trimmedGroup) {
          throw createInvalidParamsError('参数 name 与 group 互斥，请仅提供其中一项。');
        }
        if (trimmedGroup) {
          return supervisor.startGroup(params.workspaceRoot, trimmedGroup, {
            restart: Boolean(params.restart),
            timeoutSec: params.timeoutSec,
            ...(params.env && typeof params.env === 'object' && !Array.isArray(params.env) ? { env: params.env } : {})
          });
        }
        return supervisor.startServer(params.workspaceRoot, trimmedName, {
          restart: Boolean(params.restart),
          waitForReady: params.waitForReady !== false,
          timeoutSec: params.timeoutSec,
          ...(params.env && typeof params.env === 'object' && !Array.isArray(params.env) ? { env: params.env } : {})
        });
      }

      case 'servers.stop': {
        const isAll = params?.all === true;
        const trimmedName = typeof params?.name === 'string' ? params.name.trim() : '';
        const trimmedGroup = typeof params?.group === 'string' ? params.group.trim() : '';
        const modeCount = Number(isAll) + Number(Boolean(trimmedName)) + Number(Boolean(trimmedGroup));
        if (modeCount === 0) {
          throw new Error('缺少服务名称 name、服务组名称 group 或 all: true。');
        }
        if (modeCount > 1) {
          throw createInvalidParamsError('参数 name、group 与 all 互斥，请仅指定一种停止方式。');
        }
        if (isAll) {
          if (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
            return supervisor.stopWorkspaceAll(params.workspaceRoot);
          }
          const resAll = await supervisor.stopAll();
          return { stopped: resAll.stopped, servers: [] };
        }
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (trimmedGroup) {
          return supervisor.stopGroup(params.workspaceRoot, trimmedGroup);
        }
        const res = await supervisor.stopServer(params.workspaceRoot, trimmedName);
        const listed = await supervisor.listWorkspace(params.workspaceRoot);
        return {
          stopped: res.stopped ? [trimmedName] : [],
          server: res.server,
          servers: listed.servers
        };
      }

      case 'servers.startGroup': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        }
        const trimmedGroup = typeof params?.group === 'string' ? params.group.trim() : '';
        if (!trimmedGroup) {
          throw createInvalidParamsError('缺少服务组名称 group。');
        }
        return supervisor.startGroup(params.workspaceRoot, trimmedGroup, {
          restart: Boolean(params.restart),
          timeoutSec: params.timeoutSec,
          ...(params.env && typeof params.env === 'object' && !Array.isArray(params.env) ? { env: params.env } : {})
        });
      }

      case 'servers.stopGroup': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        }
        const trimmedGroup = typeof params?.group === 'string' ? params.group.trim() : '';
        if (!trimmedGroup) {
          throw createInvalidParamsError('缺少服务组名称 group。');
        }
        return supervisor.stopGroup(params.workspaceRoot, trimmedGroup);
      }

      case 'servers.saveGroups': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        }
        const target = params?.target ?? 'launch.json';
        const saved = saveServerGroups(params.workspaceRoot, target, params?.groups, { dataDir });
        const listed = await supervisor.listWorkspace(params.workspaceRoot);
        void broadcastEvent('server-state', { workspaceRoot: listed.workspaceRoot, refresh: true });
        return {
          ok: true,
          saved: true,
          targetPath: saved.targetPath,
          source: saved.source,
          targetGroups: saved.targetGroups,
          groups: listed.groups,
          groupSources: listed.groupSources,
          configs: saved.configs,
          servers: listed.servers
        };
      }

      case 'servers.findPortOwner': {
        return lookupPortOwner(params?.port, {
          supervisor,
          findPortOwnerFn
        });
      }

      case 'servers.killPortOwner': {
        const result = await executeKillPortOwner(params || {}, {
          supervisor,
          findPortOwnerFn,
          killPortOwnerFn,
          killProcessTreeFn
        });
        if (result.retried && typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
          void broadcastEvent('server-state', { workspaceRoot: params.workspaceRoot.trim(), refresh: true });
        }
        return result;
      }

      case 'servers.stopAll': {
        if (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
          return supervisor.stopWorkspaceAll(params.workspaceRoot);
        }
        const resAll = await supervisor.stopAll();
        return {
          stopped: resAll.stopped,
          servers: []
        };
      }

      case 'servers.logs': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        return supervisor.getLogs(params.workspaceRoot, params.name, {
          sinceSeq: params.sinceSeq,
          tail: params.tail,
          stream: params.stream,
          grep: params.grep
        });
      }

      case 'servers.clearLogs': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        return supervisor.clearLogs(params.workspaceRoot, params.name);
      }

      case 'servers.openUrl':
        return openUrlInBrowser(params?.url, { openUrlFn });

      case 'servers.openConfig':
        return openConfigFile(params?.workspaceRoot, params?.source, {
          dataDir,
          openFileFn
        });

      case 'panel.getState': {
        if (params?.refreshQuota === true) {
          const tasks = [];
          if (onRefreshQuota) {
            tasks.push(Promise.resolve(onRefreshQuota({ force: true })).catch(() => {}));
          }
          if (onRefreshCacheStats) {
            tasks.push(Promise.resolve(onRefreshCacheStats()).catch(() => {}));
          }
          if (tasks.length > 0) {
            await Promise.all(tasks);
          }
          return buildPanelStatePayload();
        }
        if (onRefreshQuota) {
          const initial = buildPanelStatePayload();
          if (!initial.quota?.available) {
            await Promise.resolve(onRefreshQuota({ force: false })).catch(() => {});
            return buildPanelStatePayload();
          }
          return initial;
        }
        return buildPanelStatePayload();
      }

      case 'panel.saveSettings': {
        const patch = params?.patch;
        if (patch !== undefined && (!patch || typeof patch !== 'object' || Array.isArray(patch))) {
          throw new Error('保存配置参数 patch 必须为对象。');
        }
        const saved = saveSettings(patch || {}, { dataDir, expectedCalibration: params?.expectedCalibration });
        await notifySettingsChanged();
        const state = buildPanelStatePayload();
        return {
          savedAt: Date.now(),
          settings: saved,
          quota: state.quota,
          updateState: state.updateState
        };
      }

      case 'panel.resetSettings': {
        const settings = resetSettings({ dataDir, strict: true });
        await notifySettingsChanged();
        const state = buildPanelStatePayload();
        return {
          savedAt: Date.now(),
          settings,
          quota: state.quota,
          updateState: state.updateState
        };
      }

      case 'panel.getQuotaHistory': {
        const settings = loadSettings({ dataDir });
        const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
        const allowedRangeDays = new Set([0, 7, 14, 30, 90, 180, 365]);
        const rawInput = params?.rangeDays;
        const hasRangeInput = rawInput !== null && rawInput !== undefined && typeof rawInput !== 'boolean' && String(rawInput).trim() !== '';
        const rawRange = hasRangeInput ? Number(rawInput) : NaN;
        const rangeDays = Number.isFinite(rawRange) && allowedRangeDays.has(rawRange)
          ? rawRange
          : 30;
        const pool = params?.pool === 'gemini' || params?.pool === '3p' || params?.pool === 'all'
          ? params.pool
          : '';
        const win = params?.window === '5h' || params?.window === 'weekly' ? params.window : '';
        const accountEmail = typeof params?.accountEmail === 'string' ? params.accountEmail.trim() : '';
        const rawLimit = Number(params?.limit);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(3000, Math.round(rawLimit))) : 1500;
        return readQuotaHistory({
          quotaSamplesPath,
          dataDir,
          appDataDir,
          pool,
          window: win,
          accountEmail,
          rangeDays,
          includeCheckpoints: false,
          limit,
          freshnessMinutes: freshness
        });
      }

      case 'panel.getQuotaCycleDetail': {
        const cycleKey = typeof params?.cycleKey === 'string' ? params.cycleKey.trim() : '';
        if (!cycleKey) {
          throw createInvalidParamsError('缺少周期标识 cycleKey。');
        }
        const settings = loadSettings({ dataDir });
        const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
        return readQuotaCycleDetail({
          cycleKey,
          quotaSamplesPath,
          dataDir,
          appDataDir,
          resetTimeMs: Number(params?.resetTimeMs || 0),
          lastAt: Number(params?.lastAt || 0),
          freshnessMinutes: freshness
        });
      }

      case 'panel.getEvents': {
        const rawLimit = Number(params?.limit);
        const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 200;
        const events = readEvents({
          dataDir,
          limit,
          event: typeof params?.event === 'string' ? params.event : '',
          action: typeof params?.action === 'string' ? params.action : '',
          rule: typeof params?.rule === 'string' ? params.rule : ''
        });
        const routingStats = readRoutingStats({ dataDir });
        const cacheStats = readCacheStats({ dataDir });
        const totalSavedUsd = Number(
          events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
        );
        return { events, totalSavedUsd, routingStats, cacheStats };
      }

      case 'panel.clearEvents': {
        const clearedEvents = clearEvents({ dataDir });
        let clearedStats = true;
        let routingStats;
        if (params?.resetRoutingStats === true) {
          const resetRes = resetRoutingStats({ dataDir });
          clearedStats = resetRes !== null;
          routingStats = resetRes || readRoutingStats({ dataDir });
        } else {
          routingStats = readRoutingStats({ dataDir });
        }
        const cacheStats = readCacheStats({ dataDir });
        const cleared = clearedEvents && clearedStats;
        const events = clearedEvents ? [] : readEvents({ dataDir, limit: 200 });
        const totalSavedUsd = clearedEvents
          ? 0
          : Number(events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2));
        return { cleared, events, totalSavedUsd, routingStats, cacheStats };
      }

      case 'panel.checkUpdate': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const { result, state } = await runUpdateCheck({
          dataDir,
          pluginRoot,
          currentVersion,
          fetcher: updaterFetcher
        });
        if (onUpdateStateWritten) onUpdateStateWritten();
        void broadcastEvent('update-state-changed', { updateState: state });
        return { result, updateState: state };
      }

      case 'panel.getReleaseNotes': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const limit = Number.isFinite(Number(params?.limit)) ? Number(params.limit) : 12;
        return readRecentReleaseNotes({
          pluginRoot,
          dataDir,
          currentVersion,
          limit
        });
      }

      case 'panel.ackUpdateNotes': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const targetVersion = typeof params?.version === 'string' ? params.version : '';
        const updateState = acknowledgeReleaseNotes({
          dataDir,
          version: targetVersion,
          currentVersion
        });
        if (onUpdateStateWritten) onUpdateStateWritten();
        void broadcastEvent('update-state-changed', { updateState });
        return { acknowledged: true, updateState };
      }

      case 'panel.applyUpdate': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        let willSelfRestart = false;
        let selfRestartTriggered = false;
        let selfRestartFallbackTimer = null;
        const scheduleSelfRestart = (delayMs = 120) => {
          if (!willSelfRestart || selfRestartTriggered || !onRequestSelfRestart) return;
          selfRestartTriggered = true;
          if (selfRestartFallbackTimer) {
            clearTimeout(selfRestartFallbackTimer);
            selfRestartFallbackTimer = null;
          }
          const t = setTimeout(() => {
            void Promise.resolve(onRequestSelfRestart()).catch(() => {});
          }, delayMs);
          if (typeof t.unref === 'function') t.unref();
        };
        try {
          const outcome = await runUpdateInstall({
            dataDir,
            pluginRoot,
            currentVersion,
            triggerSource: 'manual',
            fetcher: updaterFetcher,
            ...(updaterRestartFn ? { restartFn: updaterRestartFn } : {}),
            stopSidecarFn: async () => {
              const busy = typeof supervisor.hasRunningServers === 'function'
                ? supervisor.hasRunningServers()
                : computeRunningCount() > 0;
              if (busy) {
                return { stopped: 0, skippedBusy: 1 };
              }
              if (onRequestSelfRestart) {
                willSelfRestart = true;
                // 兜底上限 6s（覆盖 deferRestartMs=350ms + restartFn 5s 网络超时）：既不抢跑 patchRestart 落盘，又防止异常卡死无法重载
                selfRestartFallbackTimer = setTimeout(() => {
                  scheduleSelfRestart(0);
                }, 6000);
                if (typeof selfRestartFallbackTimer.unref === 'function') selfRestartFallbackTimer.unref();
              }
              return { stopped: 1, skippedBusy: 0 };
            },
            onAfterRestart: () => {
              if (onUpdateStateWritten) onUpdateStateWritten();
              if (willSelfRestart) {
                scheduleSelfRestart(250);
              } else {
                // 开发服务繁忙保留旧 Sidecar 进程时，若延迟 MCP 重启失败写入了 needsManualRefresh=true，立即补推最新状态给前端
                const latestState = readUpdateState({
                  dataDir,
                  currentVersion: readInstalledVersion(pluginRoot, version)
                });
                void broadcastEvent('update-state-changed', { updateState: latestState });
              }
            },
            deferRestartMs: 350
          });
          if (onUpdateStateWritten) onUpdateStateWritten();
          // 仅在 Sidecar 不自停（如存在活跃开发服务保留旧进程）时立即广播更新弹窗；
          // 即将自停重启的场景交由重启后的新版 Sidecar 稳定弹出一次，彻底消除 450ms 闪烁重弹
          if (outcome?.state && !willSelfRestart) {
            void broadcastEvent('update-state-changed', { updateState: outcome.state });
          }
          return {
            updated: outcome.updated,
            fromVersion: outcome.fromVersion || currentVersion,
            toVersion: outcome.toVersion || currentVersion,
            filesUpdated: outcome.filesUpdated || 0,
            restarted: Boolean(outcome.restart?.restarted),
            restartScheduled: Boolean(outcome.restart?.scheduled),
            needsManualRefresh: Boolean(outcome.restart?.needsManualRefresh),
            updateState: outcome.state
          };
        } catch (err) {
          if (selfRestartFallbackTimer) {
            clearTimeout(selfRestartFallbackTimer);
            selfRestartFallbackTimer = null;
          }
          if (onUpdateStateWritten) onUpdateStateWritten();
          const updateState = readUpdateState({ dataDir, currentVersion });
          return {
            updated: false,
            error: redactCredentialText(err?.message || '更新失败'),
            updateState
          };
        }
      }

      case 'panel.devServersStatus': {
        const cdp = getStatus();
        const runningList = typeof supervisor.listAllRunning === 'function'
          ? supervisor.listAllRunning()
          : [];
        return {
          sidecarReady: true,
          sidecarError: '',
          health: {
            id: 'tiangong-bridge',
            version,
            pid: process.pid,
            cdp,
            launcher: cdpActions.getLauncherStatus({ dataDir }),
            runningCount: computeRunningCount(),
            settingsEnabled: Boolean(isOverviewEnabledFn())
          },
          running: runningList,
          manualCommand: cdpActions.manualLaunchCommand()
        };
      }

      case 'panel.devServersAction': {
        const action = typeof params?.action === 'string' ? params.action.trim() : '';
        if (action === 'stopAll') {
          const res = typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()
            ? await supervisor.stopWorkspaceAll(params.workspaceRoot)
            : await supervisor.stopAll();
          return { ...res, ok: true, action };
        }
        if (action === 'openUrl') {
          if (typeof params?.url !== 'string' || !params.url.trim()) {
            throw new Error('打开预览地址必须提供 url。');
          }
          const opened = await openUrlInBrowser(params.url, { openUrlFn });
          return { ...opened, ok: true, action };
        }
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim() || typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error(`执行 ${action || '未知'} 操作必须提供 workspaceRoot 与 name。`);
        }
        if (action === 'start' || action === 'restart') {
          const started = await supervisor.startServer(params.workspaceRoot, params.name, {
            restart: action === 'restart',
            waitForReady: true
          });
          return { ...started, ok: true, action };
        }
        if (action === 'stop') {
          const stopped = await supervisor.stopServer(params.workspaceRoot, params.name);
          return { ...stopped, ok: true, action };
        }
        if (action === 'logs') {
          const logs = supervisor.getLogs(params.workspaceRoot, params.name, {
            tail: params.tail ?? 200,
            sinceSeq: params.sinceSeq,
            stream: params.stream,
            grep: params.grep
          });
          return { ...logs, ok: true, action };
        }
        throw new Error(`不支持的服务器操作：${action}`);
      }

      case 'panel.devServersCdpAction': {
        const action = typeof params?.action === 'string' ? params.action.trim() : '';
        if (action === 'patchLaunchers') {
          const resPatch = await cdpActions.configureLaunchers({ dataDir });
          return {
            ok: true,
            action,
            ...resPatch,
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'restoreLaunchers') {
          const resRestore = await cdpActions.restoreLaunchers({ dataDir });
          return {
            ok: true,
            action,
            ...resRestore,
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'relaunchWithCdp') {
          const scheduled = await cdpActions.scheduleRelaunchWithDebugPort({ dataDir });
          let verified = null;
          if (scheduled?.scheduled) {
            verified = await cdpActions.verifyRelaunchStarted(scheduled, { dataDir });
          }
          const ok = Boolean(scheduled?.scheduled && (verified ? verified.ok : true));
          const reason = verified?.reason || scheduled?.reason || '';
          const error = ok
            ? ''
            : (verified?.blocked || (verified && verified.ok === false)
              ? '重启器未能在预期时间内响应（可能被安全软件拦截，已暂时熔断），请改用手动启动命令。'
              : `未能调度自动重启（${reason || '未知原因'}），请改用手动启动命令。`);
          return {
            ok,
            action,
            scheduled: Boolean(scheduled?.scheduled),
            target: scheduled?.target || '',
            launchMethod: scheduled?.launchMethod || '',
            reason,
            error,
            verified,
            manualCommand: cdpActions.manualLaunchCommand(),
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'getManualCommand') {
          return {
            ok: true,
            action,
            command: cdpActions.manualLaunchCommand()
          };
        }
        throw new Error(`不支持的 CDP 操作：${action}`);
      }

      case 'panel.getRuntimeHealth': {
        return buildRuntimeHealthPayload();
      }

      case 'panel.getCapabilities': {
        const settings = loadSettings({ dataDir });
        let workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        if (!workspaceRoot) {
          try {
            const running = supervisor?.listAllRunning?.() || [];
            if (running.length > 0 && typeof running[0]?.workspaceRoot === 'string') {
              workspaceRoot = running[0].workspaceRoot.trim();
            }
          } catch {
            workspaceRoot = '';
          }
        }
        const pluginContextTax = resolveCapabilitiesPluginTax({
          workspaceRoot,
          force: Boolean(params?.force)
        });
        return buildCapabilitiesSnapshot({
          pluginRoot,
          settings,
          dataDir,
          appDataDir,
          workspaceRoot,
          pluginContextTaxOverride: pluginContextTax
        });
      }

      case 'panel.runServiceTask': {
        const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
        const allowedTasks = new Set([
          'quotaSampler',
          'cacheMonitor',
          'contextLedger',
          'pricingSync',
          'autoUpdate',
          'evolutionMaintainer',
          'reminderEngine'
        ]);
        if (!allowedTasks.has(taskId)) {
          throw createInvalidParamsError(`不支持的后台任务标识：${taskId || '空'}`);
        }

        const now = Date.now();
        const workers = getServiceWorkers() || {};
        let normalizedDetail = { ok: false, skipped: false, reason: '' };
        if (taskId === 'quotaSampler') {
          const raw = onRefreshQuota ? await Promise.resolve(onRefreshQuota({ force: true })) : null;
          const d = raw && typeof raw === 'object' ? raw : { ok: false, skipped: false, reason: 'sampler_unavailable' };
          normalizedDetail = {
            ok: Boolean(d.ok),
            skipped: Boolean(d.skipped),
            reason: typeof d.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'cacheMonitor') {
          const raw = onRefreshCacheStats ? await Promise.resolve(onRefreshCacheStats({ force: true })) : null;
          const d = raw && typeof raw === 'object' ? raw : scanCacheTelemetryOnce({ dataDir, appDataDir, now });
          normalizedDetail = {
            ok: Boolean(d?.ok),
            skipped: Boolean(d?.skipped),
            reason: typeof d?.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'contextLedger') {
          let raw = onRefreshContextLedger ? await Promise.resolve(onRefreshContextLedger({ force: true })) : null;
          if (!raw || typeof raw !== 'object') {
            try {
              scanPrefixFingerprintsOnce({ dataDir, appDataDir, now });
            } catch {
              // Fail-Open
            }
            raw = scanContextLedgerOnce({ dataDir, appDataDir, now });
          }
          normalizedDetail = {
            ok: Boolean(raw?.ok),
            skipped: Boolean(raw?.skipped),
            reason: typeof raw?.reason === 'string' ? raw.reason : ''
          };
        } else if (taskId === 'pricingSync') {
          const raw = onRefreshPricing ? await Promise.resolve(onRefreshPricing({ force: true })) : null;
          const d = raw && typeof raw === 'object'
            ? raw
            : await refreshPricingCache({ dataDir, fetcher: updaterFetcher, force: true, now });
          normalizedDetail = {
            ok: Boolean(d?.ok),
            skipped: Boolean(d?.skipped),
            reason: typeof d?.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'autoUpdate') {
          const currentVersion = readInstalledVersion(pluginRoot, version);
          const outcome = await runUpdateCheck({
            dataDir,
            pluginRoot,
            currentVersion,
            fetcher: updaterFetcher
          });
          const st = String(outcome?.result?.status || outcome?.state?.status || 'failed');
          const isOk = st === 'available' || st === 'current' || st === 'no-release';
          const reason = isOk ? '' : String(outcome?.result?.error || outcome?.state?.error || st);
          normalizedDetail = { ok: isOk, skipped: false, reason };
        } else if (taskId === 'evolutionMaintainer') {
          let raw = null;
          if (typeof workers.evolutionMaintainer?.runOnce === 'function') {
            raw = await Promise.resolve(workers.evolutionMaintainer.runOnce({ now }));
          } else if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
            raw = { ok: true, skipped: true, reason: 'exclusive_lock' };
          } else {
            mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
            raw = runDeterministicMining({ dataDir, appDataDir, now, skipIfLocked: true });
          }
          normalizedDetail = {
            ok: Boolean(raw?.ok),
            skipped: Boolean(raw?.skipped),
            reason: typeof raw?.reason === 'string' ? raw.reason : ''
          };
        } else if (taskId === 'reminderEngine') {
          const raw = typeof workers.reminderEngine?.evaluateOnce === 'function'
            ? await Promise.resolve(workers.reminderEngine.evaluateOnce({ now }))
            : { ok: false, skipped: false, reason: 'reminder_engine_unavailable' };
          normalizedDetail = {
            ok: Boolean(raw?.ok),
            skipped: Boolean(raw?.skipped),
            reason: typeof raw?.reason === 'string' ? raw.reason : ''
          };
        }

        const ok = normalizedDetail.ok;
        const state = buildPanelStatePayload();
        return {
          ok,
          taskId,
          detail: normalizedDetail,
          runtimeHealth: buildRuntimeHealthPayload(),
          panelStateSlice: {
            quota: state.quota,
            quotaHistory: state.quotaHistory,
            pricingInfo: state.pricingInfo,
            cacheStats: state.cacheStats,
            updateState: state.updateState,
            evolutionSummary: state.evolutionSummary,
            reminders: state.reminders
          }
        };
      }

      case 'panel.openExternalUrl':
        return openExternalUrlInBrowser(params?.url, { openUrlFn });

      case 'panel.reportHostByokState': {
        if (typeof params?.active !== 'boolean') {
          throw createInvalidParamsError('参数 active 必须为布尔值。');
        }
        const source = typeof params?.source === 'string' && params.source.trim()
          ? redactCredentialText(params.source).trim().slice(0, 64)
          : 'host_redux';
        const now = Date.now();
        let res = null;
        if (quotaSamplesPath) {
          const jsonPath = getByokStateJsonPath(quotaSamplesPath);
          res = recordByokStateJsonFile(jsonPath, params.active, { source, now });
        } else {
          try {
            res = recordByokStateInStore(params.active, {
              source,
              dataDir,
              appDataDir,
              now
            });
          } catch {
            res = recordByokStateJsonFile(
              join(getPluginDataDir(dataDir), 'byok-state.json'),
              params.active,
              { source, now }
            );
          }
        }
        if (res?.changed || params?.forceBroadcast === true) {
          const settings = loadSettings({ dataDir });
          const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
          const quota = readQuotaSamples({
            quotaSamplesPath,
            dataDir,
            appDataDir,
            freshnessMinutes: freshness,
            now
          });
          const history = readQuotaHistory({
            quotaSamplesPath,
            dataDir,
            appDataDir,
            rangeDays: 30,
            includeCheckpoints: false,
            limit: 500,
            freshnessMinutes: freshness,
            now
          });
          void broadcastEvent('quota-updated', { ...quota, history });
        }
        return {
          ok: Boolean(res?.state?.detected),
          changed: Boolean(res?.changed),
          byok: res?.state || {
            active: params.active,
            detected: true,
            source,
            updatedAt: now
          }
        };
      }

      case INSIGHTS_RPC_METHODS.overview: {
        if (params?.forceRefresh === true) {
          try {
            scanPrefixFingerprintsOnce({ dataDir, appDataDir });
          } catch {
            // Fail-Open：忽略前缀指纹刷新异常
          }
          try {
            scanContextLedgerOnce({ dataDir, appDataDir });
          } catch {
            // Fail-Open：忽略账本刷新异常
          }
        }
        const overviewParams = {
          ...(params && typeof params === 'object' ? params : {}),
          ...(params?.startDate !== undefined ? { startDate: params.startDate } : {}),
          ...(params?.endDate !== undefined ? { endDate: params.endDate } : {}),
          ...(params?.coverage !== undefined ? { coverage: params.coverage } : {}),
          ...(params?.pick !== undefined ? { pick: params.pick } : {}),
          ...(params?.forceRefresh === true ? { forceRefresh: false } : {})
        };
        return await queryInsightsOverview(overviewParams, { dataDir, appDataDir });
      }

      case INSIGHTS_RPC_METHODS.session: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionDetailAsync(params.conversationId.trim(), {
          dataDir,
          appDataDir,
          granularity: params?.granularity,
          forceRefresh: Boolean(params?.forceRefresh)
        });
      }

      case INSIGHTS_RPC_METHODS.stepDetail: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (!Number.isInteger(params?.stepIndex) || params.stepIndex < 0) {
          throw createInvalidParamsError('步骤索引 stepIndex 必须为非负整数。');
        }
        return await readSessionStepDetail(params.conversationId.trim(), params.stepIndex, {
          appDataDir,
          includeFull: Boolean(params?.includeFull)
        });
      }

      case INSIGHTS_RPC_METHODS.fleet: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionFleetAsync(params.conversationId.trim(), {
          dataDir,
          appDataDir,
          forceRefresh: Boolean(params?.forceRefresh)
        });
      }

      case INSIGHTS_RPC_METHODS.previewFile: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (typeof params?.filePath !== 'string' || !params.filePath.trim()) {
          throw createInvalidParamsError('缺少预览文件路径 filePath。');
        }
        if (params?.workspaceRoot !== undefined && typeof params.workspaceRoot !== 'string') {
          throw createInvalidParamsError('工作区路径 workspaceRoot 必须为字符串。');
        }
        return await previewSessionFile({
          conversationId: params.conversationId.trim(),
          filePath: params.filePath,
          workspaceRoot: params?.workspaceRoot,
          appDataDir,
          allowUnboundWorkspaceRoot: false
        });
      }

      case INSIGHTS_RPC_METHODS.sessionDelta: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (
          params?.seq !== undefined &&
          params.seq !== null &&
          (!Number.isInteger(params.seq) || params.seq < 0)
        ) {
          throw createInvalidParamsError('步骤序号 seq 必须为非负整数或 null。');
        }
        if (
          params?.baseSeq !== undefined &&
          params.baseSeq !== null &&
          (!Number.isInteger(params.baseSeq) || params.baseSeq < 0)
        ) {
          throw createInvalidParamsError('基准步骤序号 baseSeq 必须为非负整数或 null。');
        }
        if (
          params?.baseMode !== undefined &&
          (typeof params.baseMode !== 'string' || !DELTA_BASE_MODES.includes(params.baseMode))
        ) {
          throw createInvalidParamsError('对比基线模式 baseMode 必须为 step 或 turn。');
        }
        return await readSessionDelta(params.conversationId.trim(), {
          seq: params?.seq ?? null,
          baseSeq: params?.baseSeq ?? null,
          baseMode: params?.baseMode ?? 'turn',
          dataDir,
          appDataDir
        });
      }

      case INSIGHTS_RPC_METHODS.sessionHistory: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        const part = params?.part === undefined ? 'steps' : params.part;
        if (typeof part !== 'string' || !SESSION_HISTORY_PARTS.includes(part)) {
          throw createInvalidParamsError('历史分区 part 必须为 steps / events / files / commands 之一。');
        }
        if (
          params?.beforeStepIndex !== undefined &&
          params.beforeStepIndex !== null &&
          (!Number.isInteger(params.beforeStepIndex) || params.beforeStepIndex < 0)
        ) {
          throw createInvalidParamsError('分页游标 beforeStepIndex 必须为非负整数或 null。');
        }
        if (
          params?.limit !== undefined &&
          (!Number.isInteger(params.limit) || params.limit < 1)
        ) {
          throw createInvalidParamsError('分页条数 limit 必须为正整数。');
        }
        return await readSessionHistory(params.conversationId.trim(), {
          part,
          beforeStepIndex: params?.beforeStepIndex ?? null,
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
          dataDir,
          appDataDir
        });
      }

      case INSIGHTS_RPC_METHODS.sessionOverviewCard: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionOverviewCard(params.conversationId.trim(), {
          dataDir,
          appDataDir
        });
      }

      case INSIGHTS_RPC_METHODS.searchSessions: {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          throw createInvalidParamsError('检索参数必须为对象。');
        }
        if (typeof params.query !== 'string') {
          throw createInvalidParamsError('搜索关键词不能为空（需 1..200 个字符）。');
        }
        const trimmedQuery = params.query.trim();
        if (trimmedQuery.length < SESSION_SEARCH_QUERY_MIN_CHARS) {
          throw createInvalidParamsError(`搜索关键词不能为空（至少 ${SESSION_SEARCH_QUERY_MIN_CHARS} 个字符）。`);
        }
        if (trimmedQuery.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
          throw createInvalidParamsError(`搜索关键词长度不能超过 ${SESSION_SEARCH_QUERY_MAX_CHARS} 个字符。`);
        }

        let normalizedSources;
        if (params.sources !== undefined) {
          if (!Array.isArray(params.sources)) {
            throw createInvalidParamsError('来源筛选 sources 必须为数组。');
          }
          normalizedSources = [];
          for (const src of params.sources) {
            if (typeof src !== 'string' || !VALID_SESSION_SEARCH_SOURCES_SET.has(src.trim())) {
              throw createInvalidParamsError('来源筛选 sources 仅允许 antigravity 或 claude。');
            }
            normalizedSources.push(src.trim());
          }
        }

        if (
          params.limit !== undefined &&
          (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > SESSION_SEARCH_MAX_LIMIT)
        ) {
          throw createInvalidParamsError(`分页条数 limit 必须为 1..${SESSION_SEARCH_MAX_LIMIT} 的整数。`);
        }
        if (
          params.offset !== undefined &&
          (!Number.isInteger(params.offset) || params.offset < 0)
        ) {
          throw createInvalidParamsError('分页偏移 offset 必须为非负整数。');
        }
        if (
          params.fromMs !== undefined &&
          params.fromMs !== null &&
          (typeof params.fromMs !== 'number' || !Number.isFinite(params.fromMs) || params.fromMs < 0)
        ) {
          throw createInvalidParamsError('起始时间 fromMs 必须为非负数字或 null。');
        }
        if (
          params.toMs !== undefined &&
          params.toMs !== null &&
          (typeof params.toMs !== 'number' || !Number.isFinite(params.toMs) || params.toMs < 0)
        ) {
          throw createInvalidParamsError('结束时间 toMs 必须为非负数字或 null。');
        }
        if (params.onlyErrors !== undefined && typeof params.onlyErrors !== 'boolean') {
          throw createInvalidParamsError('参数 onlyErrors 必须为布尔值。');
        }
        if (params.onlyCommands !== undefined && typeof params.onlyCommands !== 'boolean') {
          throw createInvalidParamsError('参数 onlyCommands 必须为布尔值。');
        }
        if (
          params.workspaceRoot !== undefined &&
          params.workspaceRoot !== null &&
          typeof params.workspaceRoot !== 'string'
        ) {
          throw createInvalidParamsError('工作区路径 workspaceRoot 必须为字符串。');
        }

        const { enabled, claudeEnabled, isIndexing } = readSessionSearchRuntimeState();
        const searchParams = {
          ...params,
          query: trimmedQuery,
          ...(normalizedSources !== undefined ? { sources: normalizedSources } : {}),
          limit: params.limit ?? SESSION_SEARCH_DEFAULT_LIMIT,
          offset: params.offset ?? 0
        };
        const result = searchSessions(searchParams, {
          dataDir,
          appDataDir: effectiveSearchAppDataDir,
          claudeEnabled,
          enabled,
          isIndexing
        });
        if (result && result.indexStatus && typeof result.indexStatus === 'object') {
          result.indexStatus = {
            ...result.indexStatus,
            enabled
          };
        }
        return result;
      }

      case INSIGHTS_RPC_METHODS.searchStatus: {
        const { enabled, claudeEnabled, isIndexing } = readSessionSearchRuntimeState();
        const status = getSearchIndexStatus({
          dataDir,
          appDataDir: effectiveSearchAppDataDir,
          enabled,
          claudeEnabled,
          indexing: isIndexing
        });
        return {
          ok: true,
          status
        };
      }

      case 'evolution.getSummary': {
        return buildEvolutionSummaryPayload(Date.now(), {
          workspaceHash: typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '',
          workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : ''
        });
      }

      case 'evolution.previewReminders': {
        const { proposalId, targetKind } = params || {};
        if (!Number.isSafeInteger(proposalId) || proposalId < 1) throw createInvalidParamsError('请指定提案编号');
        const [item] = listInboxProposals({ dataDir, proposalId });
        if (!item || item.status !== 'pending') throw createInvalidParamsError('提案已变化，请刷新收件箱');
        const source = item.targetKind === 'memory_update'
          ? listProjectMemories({ dataDir, ids: [item.draftPayload.memoryId] })[0] : null;
        const patterns = proposedCommands(item, source);
        const scope = item.targetKind === 'memory_update' ? source?.scope :
          (MEMORY_TARGET_KINDS_SET.has(targetKind) ? targetKind : item.targetKind);
        return reminderPreview(patterns, item.draftPayload.operation === 'expand_scope' ? 'global' : scope,
          source?.workspaceHash || item.workspaceHash);
      }
      case 'evolution.listInbox': {
        const proposalId = params?.proposalId;
        if (proposalId !== undefined && (!Number.isSafeInteger(proposalId) || proposalId < 1)) {
          throw createInvalidParamsError('提案编号必须为正整数');
        }
        const rawStatus = typeof params?.status === 'string' ? params.status.trim() : '';
        if (rawStatus && !VALID_INBOX_STATUSES_SET.has(rawStatus)) {
          throw createInvalidParamsError(`无效的提案状态筛选：${rawStatus}`);
        }
        const rawKind = typeof params?.targetKind === 'string' ? params.targetKind.trim() : '';
        if (rawKind && !VALID_INBOX_TARGET_KINDS_SET.has(rawKind)) {
          throw createInvalidParamsError(`无效的提案目标类型：${rawKind}`);
        }
        let wsHashFilter;
        if (typeof params?.workspaceHash === 'string' && params.workspaceHash.trim()) {
          wsHashFilter = params.workspaceHash.trim();
        } else if (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
          wsHashFilter = safeComputeWorkspaceHash(params.workspaceRoot.trim());
        }
        const limit = Number.isInteger(params?.limit) && params.limit > 0
          ? Math.min(500, params.limit)
          : 200;
        const { lookup: wsLookup, knownWorkspaces } = buildWorkspaceMetaContext();
        const rawItems = listInboxProposals({
          dataDir, proposalId,
          ...(wsHashFilter ? { workspaceHash: wsHashFilter } : {}),
          ...(rawStatus ? { status: rawStatus } : {}),
          ...(rawKind ? { targetKind: rawKind } : {}),
          limit
        });
        // 记忆修订提案附上目标记忆的当前内容，供收件箱显示 diff
        const updateIds = [...new Set(rawItems
          .filter((p) => p.targetKind === 'memory_update')
          .map((p) => Number(p.draftPayload?.memoryId))
          .filter((n) => Number.isInteger(n) && n > 0))];
        const currentById = new Map(updateIds.length > 0
          ? listProjectMemories({ dataDir, ids: updateIds }).map((m) => [m.id, m])
          : []);
        const items = rawItems.map((item) => {
          const enriched = enrichEvolutionWorkspaceMeta(item, wsLookup);
          const cur = currentById.get(Number(item.draftPayload?.memoryId));
          const commands = proposedCommands(item, cur);
          if (commands.length) enriched.commandReminders = commands;
          if (item.targetKind !== 'memory_update') return enriched;
          return {
            ...enriched,
            memoryBefore: cur
              ? {
                  id: cur.id,
                  title: cur.title,
                  memoryType: cur.memoryType,
                  scope: cur.scope,
                  reviewDueMs: cur.reviewDueMs,
                  duplicateOf: cur.duplicateOf,
                  description: cur.description,
                  body: cur.guidance,
                  why: cur.why,
                  howToApply: cur.howToApply,
                  hosts: cur.hosts,
                  fingerprintCount: cur.triggers.filter(t => t.kind === 'fingerprint').length,
                  triggers: cur.triggers.filter((t) => t.kind !== 'fingerprint').map((t) => ({ kind: t.kind, value: t.value }))
                }
              : null
          };
        });
        const summary = buildEvolutionSummaryPayload(Date.now(), { knownWorkspaces });
        return {
          items,
          total: items.length,
          inboxByStatus: summary.inboxByStatus,
          exclusiveLockActive: summary.exclusiveLockActive
        };
      }

      case 'evolution.listCalibrations':
        return { items: listSettingCalibrations({ dataDir }) };
      case 'evolution.undoCalibration': {
        const res = undoSettingCalibration({ dataDir, id: Number(params?.id), now: Date.now() });
        if (!res.ok) throw createInvalidParamsError(res.error || '设置已经变化，无法撤销');
        await notifySettingsChanged();
        broadcastEvolutionUpdated({ action: 'calibrationUndone' });
        return res;
      }
      case 'evolution.getGuardOptions': {
        const result = getGuardOptions({ dataDir, memoryId: Number(params?.memoryId), patterns: params?.patterns });
        if (!result.ok) throw createInvalidParamsError(result.error);
        return result;
      }
      case 'evolution.proposeChange': {
        const memoryId = Number(params?.memoryId);
        const targetKind = params?.targetKind;
        if (!Number.isSafeInteger(memoryId) || memoryId <= 0 ||
            !['tier_change','rule_patch'].includes(targetKind) || params?.draftPayload?.memoryId !== memoryId) {
          throw createInvalidParamsError('请为原记忆选择档位或规则补丁');
        }
        const mem = listProjectMemories({ dataDir, ids: [memoryId] })[0];
        if (!mem || mem.status !== 'active' || mem.sourceType !== 'native' ||
            !['global','project_private'].includes(mem.scope) || mem.tier === 'T4') {
          throw createInvalidParamsError('仅支持有效的原生全局或项目私有记忆，常驻项请先撤销规则补丁');
        }
        const draft = params.draftPayload;
        const patch = targetKind === 'rule_patch';
        if (patch && (mem.tier === 'T3' || draft.target !== (mem.scope === 'global' ? 'global' : 'project'))) {
          throw createInvalidParamsError('请核对原作用域，并在批准常驻前撤销现有命令守卫');
        }
        const change = patch ? '申请常驻规则' : `申请调整至 ${draft.toTier}`;
        const checked = validateProposalInput({
          workspaceHash: mem.workspaceHash, targetKind, title: `${change} · #${memoryId}`,
          rationale: patch ? '从记忆台提交，按文件实际差异审批' : draft.reason,
          evidence: { source: 'panel', memoryId }, draftPayload: draft
        });
        if (!checked.ok) throw createInvalidParamsError(checked.reason);
        const dedupeKey = createHash('sha256').update(JSON.stringify([
          'panel', targetKind, mem.workspaceHash, memoryId, checked.value.draftPayload
        ])).digest('hex');
        const res = createInboxProposal({ ...checked.value, dedupeKey }, { dataDir });
        if (!res.id || res.rejected || res.skipped) throw createInvalidParamsError('提案未保存，请检查收件箱或写锁');
        broadcastEvolutionUpdated({ action: 'changeProposed', proposalId: res.id });
        return { ok: true, proposalId: res.id, deduplicated: !!res.deduplicated };
      }
      case 'evolution.previewChange': {
        const proposalId = Number(params?.proposalId);
        const [item] = listInboxProposals({ dataDir, status: 'pending', proposalId });
        if (!item) throw createInvalidParamsError('提案已失效，请刷新收件箱');
        const workspaceRoot = typeof params.workspaceRoot === 'string' && params.workspaceRoot.trim()
          ? params.workspaceRoot.trim() : resolveObservedWorkspaceRootByHash(item.workspaceHash);
        const opts = { dataDir, appDataDir, pluginRoot, proposalId, workspaceRoot };
        const result = item.targetKind === 'tier_change' ? previewTierChange(opts)
          : item.targetKind === 'rule_patch' ? previewRulePatch(opts) : null;
        if (!result?.ok) throw createInvalidParamsError(result?.error || result?.reason || '该提案不支持预览');
        if (result.commandReminders?.length) {
          result.reminderPreview = reminderPreview(result.commandReminders, result.scope, result.workspaceHash);
        }
        return result;
      }
      case 'evolution.listRulePatches': {
        const filters = {};
        for (const key of ['proposalId', 'memoryId', 'beforeSeq', 'limit']) {
          if (params?.[key] === undefined) continue;
          if (!Number.isSafeInteger(params[key]) || params[key] <= 0) throw createInvalidParamsError('请核对规则筛选或分页参数');
          filters[key] = params[key];
        }
        return { items: listRulePatches({ dataDir, appDataDir, pluginRoot, ...filters }) };
      }
      case 'evolution.undoRulePatch':
      case 'evolution.cancelRulePatch':
      case 'evolution.applyRulePatchNow': {
        const run = method === 'evolution.undoRulePatch' ? undoRulePatch :
          method === 'evolution.cancelRulePatch' ? cancelPendingRulePatch : applyPendingRulePatchNow;
        const result = run({
          dataDir, appDataDir, pluginRoot, settings: loadSettings({ dataDir }),
          proposalId: Number(params?.proposalId), confirmProject: params?.confirmProject === true,
          immediate: params?.immediate === true,
          expectedStatus: params?.expectedStatus, approvalHash: params?.approvalHash
        });
        if (!result.ok) throw createInvalidParamsError(result.error || result.reason || '规则补丁未能处理');
        broadcastEvolutionUpdated({ action: 'rulePatchChanged', proposalId: result.proposalId });
        return result;
      }
      case 'evolution.decideProposal': {
        const rawId = params?.proposalId ?? params?.id;
        const proposalId = Number(rawId);
        if (!Number.isInteger(proposalId) || proposalId <= 0) {
          throw createInvalidParamsError('提案编号 proposalId 必须为正整数。');
        }
        let action = typeof params?.action === 'string' ? params.action.trim() : '';
        if (!action && typeof params?.decision === 'string') {
          const dec = params.decision.trim();
          if (dec === 'rejected') action = 'reject';
          else if (dec === 'approved') action = params?.targetMode === 'shared' ? 'approve_shared' : 'approve_private';
        }
        if (action !== 'approve_private' && action !== 'approve_shared' && action !== 'reject') {
          throw createInvalidParamsError('参数 action 必须为 approve_private / approve_shared / reject 之一。');
        }

        const [proposal] = listInboxProposals({ dataDir, proposalId });
        if (!proposal) {
          throw createCodedError(`未找到编号为 #${proposalId} 的演进提案。`, 'NOT_FOUND', 404);
        }

        const overrideTargetKind = typeof params?.targetKind === 'string' ? params.targetKind.trim() : '';
        if (overrideTargetKind) {
          if (!VALID_INBOX_TARGET_KINDS_SET.has(overrideTargetKind)) {
            throw createInvalidParamsError(`无效的目标落地范围 targetKind：${overrideTargetKind}`);
          }
          if (
            overrideTargetKind !== proposal.targetKind &&
            (!MEMORY_TARGET_KINDS_SET.has(proposal.targetKind) || !MEMORY_TARGET_KINDS_SET.has(overrideTargetKind))
          ) {
            throw createInvalidParamsError(`提案类型 ${proposal.targetKind} 不支持切换为 ${overrideTargetKind}。`);
          }
        }
        const overrideStackTag = typeof params?.stackTag === 'string' ? params.stackTag.trim() : '';
        if (overrideStackTag.length > MAX_STACK_TAG_LEN) {
          throw createInvalidParamsError(`stackTag 长度不能超过 ${MAX_STACK_TAG_LEN} 字。`);
        }

        const resolvedWsRoot = (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim())
          ? params.workspaceRoot.trim()
          : resolveObservedWorkspaceRootByHash(proposal.workspaceHash);

        const effectiveTargetKind = overrideTargetKind || (
          action === 'approve_shared' && proposal.targetKind === 'memory_private'
            ? 'memory_shared'
            : (action === 'approve_private' && proposal.targetKind === 'memory_shared'
              ? 'memory_private'
              : proposal.targetKind)
        );

        if (
          action !== 'reject' &&
          Object.prototype.hasOwnProperty.call(REPO_WRITE_PATHS_BY_EFFECTIVE_KIND, effectiveTargetKind) &&
          params?.confirmSharedWrite !== true
        ) {
          return {
            ok: false,
            requiresConfirmation: true,
            proposalId: proposal.id,
            targetKind: effectiveTargetKind,
            targetPath: effectiveTargetKind === 'checklist_item' && resolvedWsRoot
              ? (resolveReviewChecklistPath(resolvedWsRoot, { forWrite: true }).rel || REPO_WRITE_PATHS_BY_EFFECTIVE_KIND.checklist_item)
              : REPO_WRITE_PATHS_BY_EFFECTIVE_KIND[effectiveTargetKind]
          };
        }

        // 修订或删除仓库共享经验同样改写仓库文件，需与写入共享经验一样先确认路径
        if (action !== 'reject' && effectiveTargetKind === 'memory_update' && params?.confirmSharedWrite !== true) {
          const targetMemoryId = Number(proposal.draftPayload?.memoryId);
          const targetMemory = Number.isInteger(targetMemoryId) && targetMemoryId > 0
            ? listProjectMemories({ dataDir, ids: [targetMemoryId] })[0]
            : null;
          if (targetMemory?.scope === 'project_shared') {
            return {
              ok: false,
              requiresConfirmation: true,
              proposalId: proposal.id,
              targetKind: effectiveTargetKind,
              targetPath: REPO_WRITE_PATHS_BY_EFFECTIVE_KIND.memory_shared
            };
          }
        }

        if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true })) {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可写入演进库。', 'EXCLUSIVE_LOCK', 409);
        }

        const decision = action === 'reject' ? 'rejected' : 'approved';
        const targetMode = action === 'approve_shared'
          ? 'shared'
          : (action === 'approve_private' ? 'private' : '');

        const res = applyInboxProposalDecision({
          dataDir,
          appDataDir,
          pluginRoot,
          settings: loadSettings({ dataDir }),
          approvalHash: params?.approvalHash,
          confirmProject: params?.confirmProject === true,
          immediate: params?.immediate === true,
          proposalId: proposal.id,
          decision,
          targetMode,
          targetKind: overrideTargetKind,
          stackTag: overrideStackTag,
          workspaceRoot: resolvedWsRoot,
          stackTags: Array.isArray(params?.stackTags) ? params.stackTags : null,
          skipIfLocked: true
        });
        if (res?.skipped && res.reason === 'exclusive_lock') {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可写入演进库。', 'EXCLUSIVE_LOCK', 409);
        }
        if (!res?.ok) {
          throw createCodedError(
            res?.error || '演进提案处理失败。',
            res?.reason === 'proposal_not_found' ? 'NOT_FOUND' : 'INVALID_PARAMS',
            res?.reason === 'proposal_not_found' ? 404 : 400
          );
        }

        if (decision === 'approved' && res.targetKind === 'skill_draft' && res.skillName) {
          res.skillSync = memoryConsoleRpc.afterSkillDraftApproved(res.skillName);
        }
        if (decision === 'approved' && res.targetKind === 'tiangong_calibration') await notifySettingsChanged();

        let rebuiltWorkspaces = Array.isArray(res.rebuiltWorkspaces) ? [...res.rebuiltWorkspaces] : [];
        if (decision === 'approved' && MEMORY_INDEX_TARGET_KINDS.has(res.targetKind)) {
          const targetScope = res.targetKind === 'memory_stack'
            ? 'stack'
            : (res.targetKind === 'memory_global' || res.targetKind === 'stale_cleanup' ||
              (res.targetKind === 'memory_update' && (res.memoryScope === 'global' || res.memoryScope === 'stack'))
              ? 'global'
              : '');
          const resolvedWsHash = resolvedWsRoot ? safeComputeWorkspaceHash(resolvedWsRoot) : '';
          const targetWsHash = resolvedWsHash || proposal.workspaceHash;
          const alignedWsRoot = resolvedWsHash && resolvedWsHash === targetWsHash ? resolvedWsRoot : '';
          if (targetScope || (rebuiltWorkspaces.length === 0 && targetWsHash)) {
            const extraRebuilt = rebuildIndexesForScope({
              scope: targetScope,
              workspaceHash: targetWsHash,
              workspaceRoot: alignedWsRoot
            });
            rebuiltWorkspaces = [...new Set([...rebuiltWorkspaces, ...extraRebuilt])];
          }
        }

        broadcastEvolutionUpdated({
          action,
          proposalId: proposal.id,
          decision,
          targetKind: res.targetKind
        });

        return {
          ...res,
          rebuiltWorkspaces
        };
      }

      case 'evolution.listMemories': {
        const rawScope = typeof params?.scope === 'string' ? params.scope.trim() : '';
        if (rawScope && !VALID_MEMORY_SCOPES_SET.has(rawScope)) {
          throw createInvalidParamsError(`无效的记忆作用域 scope：${rawScope}`);
        }
        const rawStatus = typeof params?.status === 'string' ? params.status.trim() : '';
        if (rawStatus && !VALID_MEMORY_STATUSES_SET.has(rawStatus)) {
          throw createInvalidParamsError(`无效的记忆状态 status：${rawStatus}`);
        }
        if (params?.excludeArchived !== undefined && typeof params.excludeArchived !== 'boolean') {
          throw createInvalidParamsError('参数 excludeArchived 必须为布尔值。');
        }
        const excludeArchived = params?.excludeArchived === true;
        const stackTag = typeof params?.stackTag === 'string' ? params.stackTag.trim() : '';
        const query = typeof params?.query === 'string' ? params.query.trim() : '';
        const memoryTypeFilter = typeof params?.memoryType === 'string' ? params.memoryType.trim() : '';
        const healthFilter = typeof params?.health === 'string' ? params.health.trim() : '';
        const sourceFilter = typeof params?.sourceType === 'string' ? params.sourceType.trim() : '';
        const changedSinceMs = Number.isFinite(Number(params?.changedSinceMs)) && Number(params.changedSinceMs) > 0
          ? Number(params.changedSinceMs)
          : 0;
        let wsHashFilter = '';
        if (typeof params?.workspaceHash === 'string' && params.workspaceHash.trim()) {
          wsHashFilter = params.workspaceHash.trim();
        } else if (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
          wsHashFilter = safeComputeWorkspaceHash(params.workspaceRoot.trim());
        }

        const { lookup: wsLookup, knownWorkspaces } = buildWorkspaceMetaContext();
        // 关键词检索走 FTS5 trigram（短词或不可用时 LIKE 降级），跨全部工作区并包含未送达的外部记忆；
        // 另按项目名匹配（项目名是元信息，不在全文索引里）
        let baseItems;
        if (query) {
          const hits = searchMemories({
            dataDir,
            query,
            workspaceHash: wsHashFilter,
            allWorkspaces: true,
            includeInactiveExternal: true,
            includeArchived: !excludeArchived,
            ...(rawScope ? { scopes: [rawScope] } : {}),
            limit: 50
          }).items;
          const qLower = query.toLowerCase();
          const nameHashes = [...wsLookup.entries()]
            .filter(([, meta]) => String(meta?.name || '').toLowerCase().includes(qLower))
            .map(([hash]) => hash);
          const byName = nameHashes.length > 0
            ? listProjectMemories({ dataDir, ...(rawScope ? { scope: rawScope } : {}), excludeArchived })
                .filter((m) => nameHashes.includes(m.workspaceHash))
            : [];
          const seenIds = new Set();
          baseItems = [...hits, ...byName]
            .filter((m) => (seenIds.has(m.id) ? false : (seenIds.add(m.id), true)))
            .filter((m) => !rawStatus || m.status === rawStatus);
        } else {
          baseItems = listProjectMemories({
            dataDir,
            ...(rawScope ? { scope: rawScope } : {}),
            ...(rawStatus ? { status: rawStatus } : {}),
            excludeArchived
          });
        }
        const changedIds = changedSinceMs ? recentlyChangedMemoryIds(dataDir, changedSinceMs) : null;
        let items = baseItems
          .filter((m) => !memoryTypeFilter || m.memoryType === memoryTypeFilter)
          .filter((m) => !healthFilter || m.health === healthFilter)
          .filter((m) => !sourceFilter || (sourceFilter === 'external' ? m.sourceType === 'external' : m.sourceType !== 'external'))
          .filter((m) => !changedIds || changedIds.has(m.id) ||
            Number(m.updatedMs || 0) >= changedSinceMs || Number(m.lastUsedMs ?? m.lastHitMs ?? 0) >= changedSinceMs)
          .map((m) => enrichEvolutionWorkspaceMeta(m, wsLookup));

        if (stackTag) {
          const stackLower = stackTag.toLowerCase();
          items = items.filter((m) => String(m.stackTag || '').toLowerCase().includes(stackLower));
        }

        if (wsHashFilter) {
          if (params?.onlyWorkspace === true || rawScope === 'project_private' || rawScope === 'project_shared') {
            items = items.filter((m) => m.workspaceHash === wsHashFilter);
          } else if (!rawScope) {
            items = items.filter((m) => m.workspaceHash === wsHashFilter || m.scope === 'global' || m.scope === 'stack');
          }
        }

        const limit = Number.isInteger(params?.limit) && params.limit > 0
          ? Math.min(1000, params.limit)
          : 500;
        const sliced = items.slice(0, limit);
        const summary = buildEvolutionSummaryPayload(Date.now(), { knownWorkspaces });
        return {
          items: sliced,
          total: items.length,
          memoriesByStatus: summary.memoriesByStatus
        };
      }

      case 'evolution.upsertMemory': {
        const rawScope = typeof params?.scope === 'string' ? params.scope.trim() : '';
        if (!VALID_MEMORY_SCOPES_SET.has(rawScope)) {
          throw createInvalidParamsError(`无效的记忆作用域 scope：${rawScope || '空'}`);
        }
        const stackTag = typeof params?.stackTag === 'string' ? params.stackTag.trim() : '';
        if (rawScope === 'stack' && !stackTag) {
          throw createInvalidParamsError('当 scope 为 stack 时必须填写非空 stackTag。');
        }
        if (stackTag.length > MAX_STACK_TAG_LEN) {
          throw createInvalidParamsError(`stackTag 长度不能超过 ${MAX_STACK_TAG_LEN} 字。`);
        }

        const title = typeof params?.title === 'string' ? params.title.trim() : '';
        const guidance = typeof params?.guidance === 'string' ? params.guidance.trim() : '';
        if (!title) {
          throw createInvalidParamsError('记忆标题 title 不能为空。');
        }
        if (title.length > MAX_MEMORY_TITLE_CHARS) {
          throw createInvalidParamsError(`记忆标题 title 不能超过 ${MAX_MEMORY_TITLE_CHARS} 字。`);
        }
        if (!guidance) {
          throw createInvalidParamsError('记忆指导内容 guidance 不能为空。');
        }
        if (guidance.length > MAX_MEMORY_BODY_CHARS) {
          throw createInvalidParamsError(`记忆正文 guidance 不能超过 ${MAX_MEMORY_BODY_CHARS} 字。`);
        }
        const memoryType = typeof params?.memoryType === 'string' && params.memoryType.trim() ? params.memoryType.trim() : '';
        if (memoryType && !MEMORY_TYPES.includes(memoryType)) {
          throw createInvalidParamsError(`无效的记忆类型 memoryType：${memoryType}`);
        }
        const why = typeof params?.why === 'string' ? params.why.trim() : '';
        const howToApply = typeof params?.howToApply === 'string' ? params.howToApply.trim() : '';
        if (why.length > MAX_MEMORY_WHY_CHARS || howToApply.length > MAX_MEMORY_HOW_CHARS) {
          throw createInvalidParamsError('「为什么」与「适用条件」各不能超过 1000 字。');
        }
        if ((memoryType === 'feedback' || memoryType === 'project') && (!why || !howToApply)) {
          throw createInvalidParamsError('feedback 与 project 类型需要填写「为什么」与「适用条件」。');
        }

        const rawStatus = typeof params?.status === 'string' ? params.status.trim() : 'active';
        if (!VALID_MEMORY_STATUSES_SET.has(rawStatus)) {
          throw createInvalidParamsError(`无效的记忆状态 status：${rawStatus}`);
        }

        let wsHash = '';
        let wsRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        let normalizedWsRoot = '';
        if (rawScope === 'project_private' || rawScope === 'project_shared') {
          if (wsRoot) {
            try {
              normalizedWsRoot = normalizeWorkspaceRoot(wsRoot, { collapseWorktree: true, requireExists: false });
            } catch {
              normalizedWsRoot = '';
            }
          }
          const explicitHash = typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '';
          const computedFromRoot = normalizedWsRoot ? safeComputeWorkspaceHash(normalizedWsRoot) : '';
          wsHash = explicitHash || computedFromRoot;
          if (!wsHash) {
            throw createInvalidParamsError(`作用域为 ${rawScope} 时必须提供有效的 workspaceRoot 或 workspaceHash。`);
          }
          if (!wsRoot) wsRoot = resolveObservedWorkspaceRootByHash(wsHash);
          if (normalizedWsRoot && computedFromRoot && computedFromRoot === wsHash) {
            wsRoot = normalizedWsRoot;
          }
        }

        if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true })) {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可写入记忆库。', 'EXCLUSIVE_LOCK', 409);
        }

        const now = Date.now();
        const upsertInput = {
          scope: rawScope,
          workspaceHash: wsHash,
          stackTag: rawScope === 'stack' ? stackTag : '',
          sourceType: 'native',
          category: memoryType || (typeof params?.category === 'string' && params.category.trim() ? params.category.trim() : 'general'),
          ...(memoryType ? { memoryType } : {}),
          ...(why ? { why } : {}),
          ...(howToApply ? { howToApply } : {}),
          title,
          guidance,
          pathGlobs: Array.isArray(params?.pathGlobs) ? params.pathGlobs : [],
          errorSignatures: Array.isArray(params?.errorSignatures) ? params.errorSignatures : [],
          keywords: Array.isArray(params?.keywords) ? params.keywords : [],
          codeAnchors: Array.isArray(params?.codeAnchors) ? params.codeAnchors : [],
          status: rawStatus
        };
        // 仓库共享经验以仓库文件为内容层，其余记忆的同名合并与落盘同事务。
        const upsertRes = rawScope === 'project_shared'
          ? upsertProjectMemory(upsertInput, { dataDir, skipIfLocked: true, now })
          : materializeMemoryFile(null, {
            upsert: upsertInput, actor: 'panel', workspaceRoot: normalizedWsRoot || resolveObservedWorkspaceRootByHash(wsHash)
          }, { dataDir, now });
        if (upsertRes?.skipped && upsertRes.reason === 'exclusive_lock') {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可写入记忆库。', 'EXCLUSIVE_LOCK', 409);
        }
        if (!upsertRes?.id) {
          throw createCodedError(upsertRes?.message || '写入项目记忆失败。', upsertRes?.code || 'INTERNAL_ERROR', upsertRes?.code ? 409 : 500);
        }

        if (
          (rawScope === 'project_private' || rawScope === 'project_shared') &&
          wsHash &&
          normalizedWsRoot &&
          safeComputeWorkspaceHash(normalizedWsRoot) === wsHash
        ) {
          recordWorkspaceMeta(wsHash, { workspaceRoot: normalizedWsRoot, dataDir, now });
        }

        const alignedRebuildRoot =
          normalizedWsRoot && safeComputeWorkspaceHash(normalizedWsRoot) === wsHash
            ? normalizedWsRoot
            : resolveObservedWorkspaceRootByHash(wsHash);
        const rebuiltWorkspaces = rebuildIndexesForScope({
          scope: rawScope,
          workspaceHash: wsHash,
          workspaceRoot: alignedRebuildRoot,
          now
        });

        const { lookup: wsLookup } = buildWorkspaceMetaContext();
        const rawSavedMemory = listProjectMemories({ dataDir }).find((m) => m.id === upsertRes.id) || null;
        const savedMemory = rawSavedMemory ? enrichEvolutionWorkspaceMeta(rawSavedMemory, wsLookup) : null;
        broadcastEvolutionUpdated({
          action: 'upsertMemory',
          memoryId: upsertRes.id
        }, now);

        return {
          ok: true,
          id: upsertRes.id,
          created: Boolean(upsertRes.created),
          updated: Boolean(upsertRes.updated),
          rebuiltWorkspaces,
          memory: savedMemory
        };
      }

      case 'evolution.updateMemoryStatus': {
        const memId = Number(params?.id);
        if (!Number.isInteger(memId) || memId <= 0) {
          throw createInvalidParamsError('记忆 ID id 必须为正整数。');
        }
        const status = typeof params?.status === 'string' ? params.status.trim() : '';
        if (!VALID_MEMORY_STATUSES_SET.has(status)) {
          throw createInvalidParamsError(`无效的记忆状态 status：${status || '空'}`);
        }

        const existing = listProjectMemories({ dataDir }).find((m) => m.id === memId) || null;
        if (!existing) {
          throw createCodedError(`未找到编号为 #${memId} 的项目记忆。`, 'NOT_FOUND', 404);
        }

        if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true })) {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可更新记忆状态。', 'EXCLUSIVE_LOCK', 409);
        }

        const now = Date.now();
        // 归档时记忆文件移出内容层、恢复时重新写出，修订历史保留原文且可撤销
        const updRes = existing.sourceType === 'native'
          ? applyMemoryPatch(memId, { status }, { reason: `面板将状态改为 ${status}`, actor: 'panel', source: 'panel' }, { dataDir, now })
          : (() => {
              const r = updateMemoryStatus(memId, status, { dataDir, now, skipIfLocked: true });
              return r?.skipped ? { ok: false, code: 'LOCKED' } : { ok: Number(r?.updated || 0) > 0 };
            })();
        if (updRes?.code === 'LOCKED') {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可更新记忆状态。', 'EXCLUSIVE_LOCK', 409);
        }
        if (!updRes?.ok) {
          throw createCodedError('更新项目记忆状态失败。', 'INTERNAL_ERROR', 500);
        }

        const rebuiltWorkspaces = rebuildIndexesForScope({
          scope: existing.scope,
          workspaceHash: existing.workspaceHash,
          workspaceRoot: resolveObservedWorkspaceRootByHash(existing.workspaceHash),
          now
        });

        broadcastEvolutionUpdated({
          action: 'updateMemoryStatus',
          memoryId: memId,
          status
        }, now);

        return {
          ok: true,
          id: memId,
          status,
          updated: 1,
          rebuiltWorkspaces
        };
      }

      case 'evolution.runMiningNow': {
        if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true })) {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可触发挖掘。', 'EXCLUSIVE_LOCK', 409);
        }
        const workers = getServiceWorkers() || {};
        const now = Date.now();
        let res;
        if (typeof workers.evolutionMaintainer?.runMiningNow === 'function') {
          res = await workers.evolutionMaintainer.runMiningNow({
            now,
            workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '',
            workspaceHash: typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '',
            force: params?.force !== false
          });
        } else {
          const settings = loadSettings({ dataDir });
          const merge = mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
          const mining = runDeterministicMining({
            dataDir,
            appDataDir,
            settings,
            workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '',
            workspaceHash: typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '',
            now,
            skipIfLocked: true
          });
          const anchorAudit = [];
          const wsRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
          if (wsRoot && !mining?.skipped) {
            anchorAudit.push(auditMemoryAnchors({
              dataDir,
              workspaceRoot: wsRoot,
              now,
              force: true,
              onlyIfGitHeadChanged: false,
              settings,
              skipIfLocked: true
            }));
          }
          const wsHashParam = typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '';
          let summaryWsHash = wsHashParam;
          if (!summaryWsHash && wsRoot) {
            try {
              summaryWsHash = computeWorkspaceHash(wsRoot, { requireExists: false });
            } catch {
              summaryWsHash = '';
            }
          }
          const evoSummary = getEvolutionSummary({ dataDir, workspaceHash: summaryWsHash });
          res = {
            ok: Boolean(mining?.ok ?? true),
            skipped: Boolean(mining?.skipped),
            reason: mining?.reason || '',
            summary: formatDeterministicMiningSummary({
              mining,
              anchorAudit,
              summary: evoSummary
            }),
            merge,
            mining,
            anchorAudit
          };
        }

        if (res?.skipped && res.reason === 'exclusive_lock') {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可触发挖掘。', 'EXCLUSIVE_LOCK', 409);
        }
        broadcastEvolutionUpdated({
          action: 'runMiningNow'
        }, now);
        return res;
      }

      case 'evolution.listReports':
        return listEvolutionReports({
          dataDir, workspaceHash: params?.workspaceHash, beforeId: params?.beforeId, limit: params?.limit
        });
      case 'evolution.getReport':
        return getEvolutionReport({ dataDir, runId: params?.runId });
      case 'evolution.getDashboard':
        return getEvolutionDashboard({ dataDir, workspaceHash: params?.workspaceHash });
      case 'evolution.reviewMemories':
        return reviewMemories({ dataDir, workspaceHash: params?.workspaceHash, policy: readEvolutionPolicy({ dataDir }) });
      case 'evolution.runSemanticEvolveNow':
      case 'evolution.reconsider': {
        const now = Date.now();
        const reconsider = method === 'evolution.reconsider';
        const kind = reconsider ? 'reconsider' : params?.kind ?? 'semantic';
        if (reconsider ? !Number.isSafeInteger(params?.decisionId) || params.decisionId <= 0 :
          !['semantic', 'global', 'review'].includes(kind)) throw createInvalidParamsError('请选择提炼范围，或在报告中选择剔除项');
        const observedWorkspaces = kind === 'semantic' ? collectKnownWorkspaces() : [];
        const explicitWsRoot = kind === 'semantic' && typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        let targetWsRoot = explicitWsRoot;
        let targetWsName = '';
        let autoSelected = false;

        if (explicitWsRoot) {
          const match = observedWorkspaces.find((w) => w.workspaceRoot === explicitWsRoot);
          targetWsName = match?.name || '';
        } else if (kind === 'semantic') {
          const topWs = resolveTopEvolveWorkspace(observedWorkspaces);
          if (topWs) {
            targetWsRoot = topWs.workspaceRoot;
            targetWsName = topWs.name;
            autoSelected = true;
          } else if (observedWorkspaces.length > 0) {
            targetWsRoot = observedWorkspaces[0].workspaceRoot;
            targetWsName = observedWorkspaces[0].name || '';
            autoSelected = true;
          }
        }

        const rawDays = Number(params?.sinceDays);
        const sinceDays = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(30, Math.trunc(rawDays)) : 7;

        const evolveRes = await triggerSemanticEvolveSession({
          kind,
          decisionId: reconsider ? params.decisionId : null,
          policy: readEvolutionPolicy({ dataDir }),
          workspaceRoot: targetWsRoot,
          workspaceName: targetWsName,
          sinceDays,
          dataDir,
          appDataDir,
          quotaSamplesPath,
          settings: loadSettings({ dataDir }),
          env: options.env || process.env,
          fetchImpl: options.fetchImpl || globalThis.fetch,
          exportRound: exportEvolveRound,
          now
        });
        if (!evolveRes.ok) {
          // 仅记录面板操作的固定分类，不记录工作区、提示、宿主响应或请求参数。
          const { code, detailCode, httpStatus, runId, skipped } = evolveRes;
          appendEvent({
            event: 'Sidecar', rule: 'evolution_semantic_evolve_launch', action: skipped ? 'skipped' : 'failed',
            target: kind, reason: [code, detailCode !== code && detailCode, httpStatus && `HTTP ${httpStatus}`,
              runId && `#${runId}`].filter(Boolean).join(' ')
          }, { dataDir });
        }
        if (evolveRes.runId) broadcastEvolutionUpdated({ action: 'evolveRun', runId: evolveRes.runId });
        return {
          ...evolveRes,
          autoSelectedWorkspace: autoSelected
        };
      }

      case 'evolution.syncMemoriesNow': {
        if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true })) {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可同步记忆。', 'EXCLUSIVE_LOCK', 409);
        }
        const workers = getServiceWorkers() || {};
        const now = Date.now();
        let res;
        if (typeof workers.evolutionMaintainer?.runMemorySyncNow === 'function') {
          res = await workers.evolutionMaintainer.runMemorySyncNow({
            now,
            workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '',
            forceRebuild: params?.forceRebuild !== false
          });
        } else {
          const settings = loadSettings({ dataDir });
          const targets = (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim())
            ? [{ workspaceRoot: params.workspaceRoot.trim(), workspaceHash: safeComputeWorkspaceHash(params.workspaceRoot.trim()) }]
            : collectKnownWorkspaces();
          const workspaces = [];
          let skippedLocked = false;
          for (const item of targets) {
            if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
              skippedLocked = true;
              workspaces.push({ workspaceRoot: item.workspaceRoot, workspaceHash: item.workspaceHash, skippedLocked: true });
              break;
            }
            const policy = resolveEffectivePolicy(settings, item.workspaceRoot, { dataDir, now, emitEvents: false });
            const stackTags = Array.isArray(policy?.stackTags) ? policy.stackTags : [];
            const bRes = await syncRepoSharedMemories(item.workspaceRoot, {
              dataDir,
              upsertMemory: upsertProjectMemory,
              rebuildIndex: rebuildMemoryIndex,
              stackTags,
              now,
              skipIfLocked: true
            });
            if (bRes?.skippedLocked) {
              skippedLocked = true;
              workspaces.push({ workspaceRoot: item.workspaceRoot, workspaceHash: item.workspaceHash, ...bRes });
              break;
            }
            let indexRebuilt = Number(bRes?.upsertedCount || 0) > 0;
            if (!indexRebuilt && params?.forceRebuild !== false && item.workspaceHash) {
              if (!checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
                rebuildMemoryIndex(item.workspaceHash, { dataDir, stackTags, now });
                indexRebuilt = true;
              } else {
                skippedLocked = true;
                workspaces.push({
                  workspaceRoot: item.workspaceRoot,
                  workspaceHash: item.workspaceHash,
                  ...bRes,
                  indexRebuilt: false,
                  skippedLocked: true
                });
                break;
              }
            }
            workspaces.push({ workspaceRoot: item.workspaceRoot, workspaceHash: item.workspaceHash, indexRebuilt, ...bRes });
          }
          res = {
            ok: true,
            skipped: skippedLocked,
            reason: skippedLocked ? 'exclusive_lock' : '',
            workspaces
          };
        }

        if (res?.skipped && res.reason === 'exclusive_lock') {
          throw createCodedError('CLI 持有 evolution.db.exclusive 独占锁，暂不可同步记忆。', 'EXCLUSIVE_LOCK', 409);
        }
        broadcastEvolutionUpdated({
          action: 'syncMemoriesNow'
        }, now);
        return res;
      }

      case 'policy.getEffective': {
        return buildWorkspacePolicySnapshot(params?.workspaceRoot);
      }

      case 'policy.setProfile': {
        const wsRoot = resolvePolicyWorkspace(params?.workspaceRoot);
        if (!wsRoot) {
          throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        }
        let nextProfile = '';
        if (params?.profile !== null && params?.profile !== undefined && params?.profile !== '') {
          if (typeof params.profile !== 'string' || !VALID_PROJECT_PROFILES_SET.has(params.profile.trim())) {
            throw createInvalidParamsError('项目画像 profile 必须为 heavy_engineering 或 light_mode。');
          }
          nextProfile = params.profile.trim();
        }
        savePrivatePolicyOverlay(wsRoot, { profile: nextProfile }, { dataDir });
        const snapshot = buildWorkspacePolicySnapshot(wsRoot);
        void broadcastEvent('policy-updated', snapshot);
        return { ok: true, ...snapshot };
      }

      case 'policy.dismissLightModeSuggestion': {
        const wsRoot = resolvePolicyWorkspace(params?.workspaceRoot);
        if (!wsRoot) {
          throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        }
        savePrivatePolicyOverlay(wsRoot, { lightModeSuggestionDismissed: true }, { dataDir });
        const snapshot = buildWorkspacePolicySnapshot(wsRoot);
        void broadcastEvent('policy-updated', snapshot);
        return { ok: true, ...snapshot };
      }

      case 'silent.getState': {
        return getSilentModeState({ dataDir });
      }

      case 'silent.enable': {
        let durationMs = DEFAULT_SILENT_DURATION_MS;
        if (params?.durationMs !== undefined && params?.durationMs !== null) {
          const rawDur = Number(params.durationMs);
          if (!Number.isFinite(rawDur) || rawDur <= 0 || rawDur > 24 * 3600_000) {
            throw createInvalidParamsError('静默时长 durationMs 必须为 1..86400000 毫秒之间的正数。');
          }
          durationMs = Math.trunc(rawDur);
        }
        const state = enableSilentMode({ dataDir, durationMs });
        void broadcastEvent('silent-mode-changed', state);
        return state;
      }

      case 'silent.clear': {
        const res = clearSilentMode({ dataDir });
        const state = { active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
        void broadcastEvent('silent-mode-changed', state);
        return { ...res, ...state };
      }

      case 'panel.refreshModelCatalog': {
        if (onRefreshQuota) {
          await Promise.resolve(onRefreshQuota({ force: true })).catch(() => {});
        }
        const catalog = buildCatalogPayload();
        return {
          ok: true,
          catalog,
          models: catalog.models,
          source: catalog.source,
          fetchedAt: catalog.fetchedAt
        };
      }

      case 'panel.importSettings': {
        if (params?.confirmOverwrite !== true) {
          throw createCodedError(
            '导入配置将覆盖现有全部设置，必须显式确认 confirmOverwrite === true。',
            'CONFIRMATION_REQUIRED',
            400
          );
        }
        let parsedRaw;
        if (params?.settingsJson !== undefined) {
          if (typeof params.settingsJson !== 'string' || !params.settingsJson.trim()) {
            throw createInvalidParamsError('配置内容 settingsJson 必须为非空字符串。');
          }
          const byteLen = Buffer.byteLength(params.settingsJson, 'utf8');
          if (byteLen > MAX_IMPORT_SETTINGS_BYTES) {
            throw createCodedError('导入配置大小超过 256KB 安全上限。', 'PAYLOAD_TOO_LARGE', 413);
          }
          if (params.settingsJson.charCodeAt(0) === 0xfeff) {
            throw createCodedError('拒绝包含 UTF-8 BOM 的配置 JSON，请先移除 BOM 头。', 'BOM_REJECTED', 400);
          }
          try {
            parsedRaw = parseCheckedJson(params.settingsJson);
          } catch {
            throw createCodedError('导入配置 JSON 语法错误、无法无损读取或含疑似凭据。', 'INVALID_JSON', 400);
          }
        } else {
          if (!isPlainObject(params?.settings)) {
            throw createInvalidParamsError('缺少有效的配置对象 settings 或 settingsJson。');
          }
          const jsonLen = Buffer.byteLength(JSON.stringify(params.settings), 'utf8');
          if (jsonLen > MAX_IMPORT_SETTINGS_BYTES) {
            throw createCodedError('导入配置大小超过 256KB 安全上限。', 'PAYLOAD_TOO_LARGE', 413);
          }
          try {
            parsedRaw = requireCredentialFree(params.settings);
          } catch {
            throw createInvalidParamsError('导入配置含疑似凭据或检查失败。');
          }
        }

        if (!isPlainObject(parsedRaw)) {
          throw createInvalidParamsError('导入配置根节点必须为 JSON 对象。');
        }

        const cleaned = stripDangerousKeysDeep(parsedRaw);
        const sanitized = sanitizeSettings(cleaned, { dataDir });
        const saved = saveSettings(sanitized, { dataDir, replace: true });
        await notifySettingsChanged();
        return {
          ok: true,
          importedAt: Date.now(),
          settings: saved
        };
      }

      case 'panel.exportDiagnostics': {
        const now = Date.now();
        const runs = await catRideDragonRpc.diagnostics();
        const settings = loadSettings({ dataDir });
        const dragonSettings = summarizeCatRideDragonForDiagnostics(settings);
        const installedVersion = readInstalledVersion(pluginRoot, version);
        const cdpStatus = getStatus();
        const evoSummary = buildEvolutionSummaryPayload(now);
        const silentMode = getSilentModeState({ dataDir, now });
        const recentEvents = readEvents({ dataDir, limit: 50 }).map((evt) => {
          if (!evt || typeof evt !== 'object') return evt;
          // Guard targets include run IDs, workspace labels and commands. Do
          // not let the audit log reintroduce fields omitted by the aggregate.
          if (/dragon/i.test(evt.rule) || /catdragon|猫猫骑龙/i.test(evt.target + ' ' + evt.reason) ||
              evt.runId || evt.threadId) {
            return {
              ts: Number.isFinite(evt.ts) ? evt.ts : null,
              rule: ['dragon_coordinator_lock', 'dragon_pending_guard'].includes(evt.rule) ? evt.rule : 'redacted',
              action: ['deny', 'continue', 'skip', 'warn'].includes(evt.action) ? evt.action : 'info',
            };
          }
          if (Buffer.byteLength(JSON.stringify(evt)) > 64 * 1024) return { truncated: true };
          const convId = typeof evt.conversationId === 'string' ? redactCredentialText(evt.conversationId).trim() : '';
          if (convId) {
            return { ...evt, conversationId: convId.length > 4 ? `${convId.slice(0, 4)}***` : '***' };
          }
          return evt;
        });
        const runningServers = typeof supervisor?.listAllRunning === 'function'
          ? supervisor.listAllRunning().map((srv) => ({
            name: srv.name,
            status: srv.status,
            configuredPort: srv.configuredPort ?? null,
            actualPort: srv.actualPort ?? null,
            workspaceRoot: srv.workspaceRoot ? '<LOCAL_PATH>' : '',
            error: srv.error || ''
          }))
          : [];

        const rawDiagnostics = {
          schemaVersion: 1,
          generatedAt: now,
          version: installedVersion,
          platform: process.platform,
          nodeVersion: process.version,
          sidecar: {
            id: 'tiangong-bridge',
            version: installedVersion,
            pid: process.pid,
            startedAt: sidecarStartedAt,
            uptimeMs: Math.max(0, now - sidecarStartedAt),
            dataDir: '<LOCAL_PATH>',
            runningServersCount: computeRunningCount(),
            runningServers
          },
          cdp: {
            connected: Boolean(cdpStatus.connected),
            attachedWindows: Number(cdpStatus.attachedWindows || 0),
            everConnected: Boolean(cdpStatus.everConnected),
            lastError: String(cdpStatus.lastError || ''),
            portFile: cdpStatus.portFile ? '<LOCAL_PATH>' : ''
          },
          evolution: {
            dbExists: Boolean(evoSummary.dbExists),
            recentRuns: evoSummary.dbExists ? recentRunDiagnostics({ dataDir }) : [],
            signalsTotal: Number(evoSummary.signalsTotal || 0),
            signalsUnprocessed: Number(evoSummary.signalsUnprocessed || 0),
            ...(evoSummary.signalsBreakdown ? { signalsBreakdown: evoSummary.signalsBreakdown } : {}),
            memoriesByStatus: evoSummary.memoriesByStatus || { active: 0, stale: 0, archived: 0 },
            inboxByStatus: evoSummary.inboxByStatus || { pending: 0, approved: 0, rejected: 0 },
            exclusiveLockActive: Boolean(evoSummary.exclusiveLockActive)
          },
          silentMode,
          modules: {
            catRideDragon: { ...dragonSettings, runs }
          },
          settingsSummary: {
            schemaVersion: settings.schemaVersion,
            enabled: settings.enabled,
            autoUpdate: settings.autoUpdate,
            modules: {
              ...(settings.modules || {}),
              catRideDragon: dragonSettings
            }
          },
          recentEvents
        };

        let currentUserName = '';
        try {
          currentUserName = userInfo().username || '';
        } catch {
          currentUserName = process.env.USERNAME || process.env.USER || '';
        }

        // 凭据必须在路径、用户名和令牌通用遮蔽前整段识别，否则可能丢失命令名或参数边界。
        const safeDiagnostics = inspectServerPayload(rawDiagnostics).value;
        const redactPass = redactSensitiveObject(safeDiagnostics, { currentUserName });
        const diagnostics = scrubDiagnosticsAuthTokens(redactPass);

        const diagDir = join(getPluginDataDir(dataDir), 'diagnostics');
        const fileName = `diagnostics-${now}.json`;
        const filePath = join(diagDir, fileName);
        const result = { ok: true, fileName, filePath, generatedAt: now, diagnostics };
        // Reserve transport framing space. Keep the small, allowlisted dragon
        // summary even when unrelated diagnostic sections exhaust the budget.
        const fits = () => Buffer.byteLength(serializeForJs(result)) + 2048 <= MAX_RPC_RESPONSE_BYTES;
        if (!fits()) {
          result.diagnostics = {
            schemaVersion: 1, generatedAt: now, truncated: true, modules: diagnostics.modules,
            settingsSummary: { enabled: settings.enabled, modules: { catRideDragon: dragonSettings } },
          };
        }
        await mkdir(diagDir, { recursive: true });
        const tmp = filePath + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(tmp, JSON.stringify(result.diagnostics, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          await rename(tmp, filePath);
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
        return result;
      }

      case 'panel.ackReminder': {
        const workers = getServiceWorkers() || {};
        const conversationId = typeof params?.conversationId === 'string' ? params.conversationId.trim() : '';
        const all = Boolean(params?.all);
        const nextState = typeof workers.reminderEngine?.acknowledge === 'function'
          ? workers.reminderEngine.acknowledge({ conversationId, all })
          : { unreadCount: 0, items: [] };
        void broadcastEvent('reminder-cleared', {
          ...nextState,
          conversationId,
          all
        });
        return {
          ok: true,
          ...nextState
        };
      }

      default: {
        if (memoryConsoleRpc.handles(method)) {
          return memoryConsoleRpc.dispatch(method, params);
        }
        if (catRideDragonRpc.handles(method)) {
          return catRideDragonRpc.dispatch(method, params);
        }
        const err = new Error(`不支持的桥接方法：${String(method)}`);
        err.code = 'UNKNOWN_METHOD';
        throw err;
      }
    }
  }

  function createCdpSession(targetId, wsUrl, origin) {
    let nextCmdId = 1;
    const pending = new Map();
    let closed = false;
    const ws = new WebSocketCtor(wsUrl);

    const session = {
      targetId,
      wsUrl,
      origin,
      contextId: null,
      mainContexts: new Map(),
      ws,
      attached: false,
      scriptIdentifier: '',
      send,
      pushToClient,
      close
    };

    function rejectAllPending(reason) {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(reason));
      }
      pending.clear();
    }

    function send(method, params = {}) {
      if (closed || ws.readyState !== 1) {
        return Promise.reject(new Error('CDP WebSocket 连接未打开'));
      }
      // HTTP 页面只操作已核验的主文档上下文，包括事件、异步回执与卸载。
      if (origin && method === 'Runtime.evaluate') {
        if (!session.contextId) return Promise.reject(new Error('尚未确认宿主主窗口'));
        params = { ...params, contextId: session.contextId };
      }
      const id = nextCmdId++;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`CDP 调用超时：${method}`));
        }, cdpTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(err);
        }
      });
    }

    function pushToClient(messageObj, rpcMethod = '') {
      if (closed || ws.readyState !== 1) return Promise.resolve();
      const sendOverflowFallback = (estimatedBytes = 0) => {
        if (closed || ws.readyState !== 1) return Promise.resolve();
        if (messageObj?.type !== 'response' || typeof messageObj?.id !== 'string') {
          return Promise.resolve();
        }
        const methodTag = rpcMethod ? `[${rpcMethod}] ` : '';
        const limitMb = Number((maxRpcResponseBytes / (1024 * 1024)).toFixed(2));
        const sizeDesc = estimatedBytes > 0
          ? `约 ${(estimatedBytes / (1024 * 1024)).toFixed(2)}MB `
          : '';
        const fallbackExpr = `globalThis.__tiangongReceive?.(${serializeForJs({
          type: 'response',
          id: messageObj.id,
          ok: false,
          code: 'RESPONSE_TOO_LARGE',
          error: `${methodTag}响应体积${sizeDesc}超过 ${limitMb}MB 安全上限（红线 8MB），请缩小查询范围或分页查看。`
        })})`;
        return send('Runtime.evaluate', {
          expression: fallbackExpr,
          awaitPromise: false
        }).catch(() => {
          // 推送时页面刷新或断开忽略
        });
      };

      let expr = '';
      try {
        expr = `globalThis.__tiangongReceive?.(${serializeForJs(messageObj)})`;
      } catch {
        return sendOverflowFallback(0);
      }
      const exprBytes = Buffer.byteLength(expr, 'utf8');
      if (messageObj?.type === 'response' && exprBytes > maxRpcResponseBytes) {
        return sendOverflowFallback(exprBytes);
      }
      return send('Runtime.evaluate', {
        expression: expr,
        awaitPromise: false
      }).catch((err) => {
        if (!closed && ws.readyState === 1 && messageObj?.type === 'response' && typeof messageObj?.id === 'string') {
          const errExpr = `globalThis.__tiangongReceive?.(${serializeForJs({
            type: 'response',
            id: messageObj.id,
            ok: false,
            code: 'RPC_ERROR',
            error: String(err?.message || '响应下发失败')
          })})`;
          return send('Runtime.evaluate', {
            expression: errExpr,
            awaitPromise: false
          }).catch(() => {
            // 页面断开或二次发送失败忽略
          });
        }
        return undefined;
      });
    }

    function handleBindingPayload(rawPayload) {
      if (typeof rawPayload !== 'string' || Buffer.byteLength(rawPayload, 'utf8') > 512 * 1024) {
        return;
      }
      let reqMsg;
      try {
        reqMsg = JSON.parse(rawPayload);
      } catch {
        return;
      }
      if (
        !reqMsg ||
        typeof reqMsg !== 'object' ||
        Array.isArray(reqMsg) ||
        typeof reqMsg.id !== 'string' ||
        reqMsg.id.length === 0 ||
        reqMsg.id.length > 128 ||
        typeof reqMsg.method !== 'string'
      ) {
        return;
      }
      if (
        reqMsg.params !== undefined &&
        (!reqMsg.params || typeof reqMsg.params !== 'object' || Array.isArray(reqMsg.params))
      ) {
        void pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: false,
          error: '参数 params 必须为对象',
          code: 'INVALID_PARAMS'
        }, reqMsg.method);
        return;
      }
      dispatchRpc(reqMsg.method, reqMsg.params || {})
        .then((result) => pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: true,
          result
        }, reqMsg.method))
        .catch((err) => pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: false,
          error: err?.message || '桥接调用失败',
          code: typeof err?.code === 'string' && err.code ? err.code : 'RPC_ERROR'
        }, reqMsg.method));
    }

    function close() {
      if (closed) return;
      closed = true;
      session.attached = false;
      rejectAllPending('CDP 会话已关闭');
      if (sessions.get(targetId) === session) {
        sessions.delete(targetId);
      }
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close();
        }
      } catch {
        // 忽略关闭异常
      }
    }

    ws.addEventListener('message', (event) => {
      if (closed) return;
      let msg;
      try {
        msg = JSON.parse(decodeWsMessageData(event.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || 'CDP 命令执行失败'));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (origin) {
        if (msg.method === 'Runtime.executionContextCreated') {
          const ctx = msg.params?.context;
          if (ctx?.origin === origin && ctx.auxData?.isDefault && ctx.auxData.frameId && Number.isInteger(ctx.id)) {
            session.mainContexts.set(ctx.auxData.frameId, ctx.id);
          }
          return;
        }
        if (msg.method === 'Runtime.executionContextsCleared' ||
            (msg.method === 'Runtime.executionContextDestroyed' && msg.params?.executionContextId === session.contextId)) {
          // 新文档须重新验证，不能沿用前一个页面的权限和脚本。
          close();
          return;
        }
        if (!session.contextId || msg.params?.executionContextId !== session.contextId) return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
        handleBindingPayload(msg.params.payload);
      }
    });

    ws.addEventListener('close', () => {
      close();
    });

    ws.addEventListener('error', () => {
      close();
    });

    const openPromise = new Promise((resolvePromise, rejectPromise) => {
      const openTimer = setTimeout(() => {
        close();
        rejectPromise(new Error('CDP WebSocket 连接超时'));
      }, cdpTimeoutMs);
      if (typeof openTimer.unref === 'function') openTimer.unref();

      ws.addEventListener('open', () => {
        clearTimeout(openTimer);
        resolvePromise(session);
      }, { once: true });

      ws.addEventListener('error', () => {
        clearTimeout(openTimer);
        rejectPromise(new Error('CDP WebSocket 连接失败'));
      }, { once: true });
    });

    return openPromise;
  }

  async function attachToTarget(target, activeHost, origin = '', port = 0) {
    const targetId = String(target.id || target.webSocketDebuggerUrl);
    if (sessions.has(targetId)) return;

    const rejected = nonHubTargets.get(targetId);
    if (rejected?.origin === origin && Date.now() - rejected.at < NON_HUB_CACHE_TTL_MS) {
      return;
    }
    if (origin) {
      const env = options.env ?? process.env;
      if (!matchesLocalService(origin, env.ANTIGRAVITY_LS_ADDRESS) && !(await verifyDesktopListener(origin, port, env))) {
        nonHubTargets.set(targetId, { origin, at: Date.now() });
        return;
      }
      if (!running) return;
    }

    const wsUrl = rewriteWsHostIfNeeded(target.webSocketDebuggerUrl, activeHost);
    let session;
    try {
      session = await createCdpSession(targetId, wsUrl, origin);
    } catch {
      return;
    }

    sessions.set(targetId, session);

    try {
      await session.send('Runtime.enable');
      await session.send('Page.enable');

      if (origin) {
        const tree = await session.send('Page.getFrameTree');
        const frame = tree?.frameTree?.frame;
        const contextId = frame && session.mainContexts.get(frame.id);
        if (!contextId || httpPageOrigin(frame.url) !== origin) {
          session.close();
          return;
        }
        session.contextId = contextId;
        const probe = await session.send('Runtime.evaluate', { expression: httpHubProbe(origin), returnByValue: true });
        if (probe?.exceptionDetails || probe?.result?.type !== 'boolean' || probe.result.value !== true) {
          // 启动期间导航尚未渲染，下一次轮询即可复查。
          session.close();
          return;
        }
      } else if (!skipHubProbe) {
        const probeRes = await session.send('Runtime.evaluate', {
          expression: HUB_PROBE_EXPRESSION,
          returnByValue: true
        });
        const isHub = probeRes?.result?.type === 'boolean'
          ? Boolean(probeRes.result.value)
          : isLikelyHubTarget(target);
        if (!isHub) {
          nonHubTargets.set(targetId, { origin, at: Date.now() });
          session.close();
          return;
        }
      }

      if (!running) {
        session.close();
        return;
      }

      await session.send('Runtime.addBinding', {
        name: BINDING_NAME,
        ...(origin ? { executionContextId: session.contextId } : {})
      });
      const injectionScript = buildInjectionScript(
        version,
        rawClientSource,
        rawSidebarSource,
        rawSessionTabsSource
      );
      if (!origin) {
        const added = await session.send('Page.addScriptToEvaluateOnNewDocument', {
          source: injectionScript
        });
        session.scriptIdentifier = typeof added?.identifier === 'string' ? added.identifier : '';
      }
      if (!running) {
        if (session.scriptIdentifier) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: session.scriptIdentifier
          }).catch(() => {});
        }
        session.close();
        return;
      }
      const injected = await session.send('Runtime.evaluate', {
        expression: injectionScript,
        awaitPromise: false
      });
      if (injected?.exceptionDetails) {
        session.close();
        return;
      }
      if (!running) {
        await session.send('Runtime.evaluate', {
          expression: 'globalThis.__tiangongNative?.dispose?.()',
          awaitPromise: false
        }).catch(() => {});
        if (session.scriptIdentifier) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: session.scriptIdentifier
          }).catch(() => {});
        }
        session.close();
        return;
      }

      session.attached = true;
      await session.pushToClient({
        type: 'event',
        event: 'settings-changed',
        payload: getClientPublicSettings()
      });
    } catch {
      session.close();
    }
  }

  async function unmountAllSessions() {
    const activeSessions = [...sessions.values()];
    await Promise.allSettled(
      activeSessions.map(async (session) => {
        try {
          if (session.scriptIdentifier) {
            await session.send('Page.removeScriptToEvaluateOnNewDocument', {
              identifier: session.scriptIdentifier
            });
          }
        } catch {
          // 忽略移除文档脚本异常
        }
        try {
          await session.send('Runtime.evaluate', {
            expression: 'globalThis.__tiangongNative?.dispose?.()',
            awaitPromise: false
          });
        } catch {
          // 忽略页面卸载异常
        }
        session.close();
      })
    );
    sessions.clear();
  }

  async function fetchTargetList(port) {
    const hosts = getCandidateHosts();
    let lastErrMsg = '';
    for (const host of hosts) {
      try {
        const res = await fetchFn(`http://${host}:${port}/json/list`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(3000)
        });
        if (!res?.ok) {
          lastErrMsg = `CDP /json/list 返回 HTTP ${res?.status || 0}`;
          continue;
        }
        const list = await res.json();
        if (Array.isArray(list)) {
          return { targets: list, host };
        }
      } catch (err) {
        lastErrMsg = err?.message || 'CDP 端口不可达';
      }
    }
    throw new Error(lastErrMsg || '无法连接 CDP 调试端口');
  }

  async function maybeHandleMissingPort(reason) {
    connected = false;
    lastError = reason;
    if (everConnected) return;

    missingPortPolls += 1;
    if (missingPortPolls < 2 || autoActivateAttempted || autoActivateInFlight) return;
    if (Date.now() < nextAutoActivateAt) return;
    if (!running) return;

    const settings = getSettings();
    if (settings?.modules?.devServers?.autoEnableCdp === false) return;

    autoActivateInFlight = true;
    try {
      const res = await maybeActivateCdpFn({
        dataDir,
        autoEnableCdp: true
      });
      if (res?.action === 'yielded' || (res?.action === 'cooldown' && res?.reason === 'install-grace-period')) {
        nextAutoActivateAt = Date.now() + activateRetryDelayMs;
      } else {
        autoActivateAttempted = true;
      }
    } catch {
      autoActivateAttempted = true;
    } finally {
      autoActivateInFlight = false;
    }
  }

  async function pollOnce() {
    if (!running || pollInFlight) return;
    pollInFlight = true;
    try {
      lastPortFile = resolvePortFile();
      const port = readDebugPortFromFile(lastPortFile);
      if (!port) {
        await maybeHandleMissingPort('未检测到 DevToolsActivePort 调试端口文件');
        return;
      }

      let fetched;
      try {
        fetched = await fetchTargetList(port);
      } catch (err) {
        await maybeHandleMissingPort(err?.message || '无法连接 CDP 调试端口');
        return;
      }

      connected = true;
      everConnected = true;
      missingPortPolls = 0;
      lastError = '';
      if (!recordedReadyOnce) {
        recordedReadyOnce = true;
        try {
          recordDebugPortReadyFn({ dataDir });
        } catch {
          // 忽略状态记录异常
        }
      }

      const candidates = new Map();
      for (const target of fetched.targets) {
        const origin = httpHubOrigin(target, port);
        if (!origin && !isCandidatePageTarget(target)) continue;
        candidates.set(String(target.id || target.webSocketDebuggerUrl), { target, origin });
      }

      for (const [id, rejected] of nonHubTargets) {
        if (candidates.get(id)?.origin !== rejected.origin) nonHubTargets.delete(id);
      }
      for (const [id, session] of sessions.entries()) {
        if (candidates.get(id)?.origin !== session.origin) {
          session.close();
        }
      }

      for (const { target, origin } of candidates.values()) {
        if (!running) break;
        await attachToTarget(target, fetched.host, origin, port);
      }
    } finally {
      pollInFlight = false;
    }
  }

  function broadcastEvent(eventName, payload) {
    const message = {
      type: 'event',
      event: eventName,
      payload: String(eventName).startsWith('server-') ? inspectServerPayload(payload).value : payload
    };
    const jobs = [];
    for (const session of sessions.values()) {
      if (session.attached) {
        jobs.push(session.pushToClient(message));
      }
    }
    return Promise.allSettled(jobs);
  }

  async function syncSettings() {
    await broadcastEvent('settings-changed', getClientPublicSettings());
    if (running) {
      void pollOnce();
    }
    return Boolean(isOverviewEnabledFn());
  }

  function start() {
    if (running) return;
    running = true;
    void pollOnce();
    pollTimer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  async function stop() {
    running = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await unmountAllSessions();
    connected = false;
  }

  function getStatus() {
    let attachedWindows = 0;
    for (const session of sessions.values()) {
      if (session.attached) attachedWindows += 1;
    }
    return {
      connected,
      attachedWindows,
      everConnected,
      lastError,
      portFile: lastPortFile
    };
  }

  return {
    start,
    stop,
    pollOnce,
    syncSettings,
    broadcastEvent,
    broadcastEvolutionUpdated,
    dispatchRpc,
    getStatus
  };
}
