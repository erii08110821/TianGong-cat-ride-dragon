/**
 * 天工（TianGong）原生面板前端逻辑
 * - 挂载于 Antigravity 宿主页面 ShadowRoot 内部，彻底脱离公网沙箱、零延迟打开
 * - 经由 __tiangongNative.callHost 与本地 Sidecar 单跳通信，编辑即原子持久化
 * - 严格安全门禁：零动态 HTML 字符串注入、全部 DOM 经由 AST/createElement 与 textContent 构建
 */

import type {
  ContextPlacementMode,
  DeltaBaseMode,
  DevServerAutoRestartConfig,
  DevServerGroupStartResult,
  DevServerReadyCheckConfig,
  DiagnosticsExportResponse,
  EvolutionSummaryPayload,
  FileSortMode,
  InsightsOverviewResponse,
  InsightsRange,
  PortOwnerInfo,
  PortOwnerLookupResponse,
  ReminderPayload,
  ReminderUnreadState,
  ScultaInjectStats,
  SessionSearchViewHandle,
  SilentModeState,
  ToolSortMode
} from './insights-types';
import { mountInsightsOverview, type InsightsOverviewViewHandle } from './insights-overview';
import { mountSessionSearchView } from './session-search-view';
import { mountEvolutionView, type EvolutionViewController } from './evolution-view';
import {
  createQuotaHistoryView,
  type QuotaHistoryViewController,
  type QuotaHistoryViewPayload
} from './quota-history-view';
import {
  formatExactInt,
  formatQuotaCompactTokens,
  formatTokens,
  sanitizeNumberFormat,
  setNumberFormatMode
} from '../core/number-format.mjs';
import { FORK_META, FORK_REPOSITORY_URL, UPSTREAM_REPOSITORY_URL } from '../core/fork-meta.mjs';
import {
  createCatRideDragonController,
  type CatRideDragonController
} from './cat-ride-dragon-settings';
import { createDragonStatusCard } from './cat-ride-dragon-status';
import {
  createReleaseNotesModalController,
  type OpenReleaseNotesOptions,
  type ReleaseNotesModalController
} from './release-notes-modal';

export type AstNode =
  | string
  | [string, Record<string, string> | null, AstNode[]?];

export interface MountTianGongPanelOptions {
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
  templateAst: AstNode[];
  stylesCss: string;
  version?: string;
  initialTab?: string;
  initialTheme?: 'light' | 'dark';
  initialHostHideEmail?: boolean;
  onUpdateStateChange?: (updateState: any) => void;
  onOpenReleaseNotes?: (opts?: OpenReleaseNotesOptions) => Promise<void> | void;
  onNavigateConversation?: (conversationId: string) => void;
}

export interface MountedTianGongPanel {
  unmount: () => void;
  setTheme: (theme: 'light' | 'dark') => void;
  setHostHideEmail?: (hidden: boolean) => void;
  selectTab: (tabId: string) => void;
  refresh: () => Promise<void>;
  updateQuota: (quota: QuotaSnapshot | null) => void;
  updateCacheStats: (stats: CacheStatsSnapshot | null) => void;
  updateUpdateState?: (updateState: any) => void;
  updateSilentMode?: (silentMode: SilentModeState | null) => void;
  handleReminder?: (payload: ReminderPayload | null) => void;
  handleReminderCleared?: (state?: ReminderUnreadState | null) => void;
  notifyEvolutionUpdated?: (payload?: unknown) => void;
  notifyPolicyUpdated?: (payload?: unknown) => void;
  notifyInsightsUpdated: () => void;
  notifySessionSearchUpdated?: () => void;
  hasOpenDialog: () => boolean;
}

interface ModelCatalogItem {
  id: string;
  label: string;
  efforts: string[];
}

interface QuotaBucket {
  cycleKey?: string;
  id?: string;
  accountEmail?: string;
  poolKey?: 'gemini' | '3p';
  poolLabel?: string;
  bucketId?: string;
  group?: string;
  window?: string;
  active?: boolean;
  fraction?: number;
  remainingPct: number;
  usedPct?: number;
  cycleStartMs?: number | null;
  lastAt?: number;
  resetTimeMs: number;
  ageMinutes: number | null;
  fresh: boolean;
  checkpointCount?: number;
  hasRemoteGap?: boolean;
  remoteGapLocked?: boolean;
  hasByokOverlap?: boolean;
  byokExcludedRequests?: number;
  byokExcludedCostUsd?: number | null;
  observedCostUsd?: number | null;
  observedTokens?: number | null;
  observedRequests?: number | null;
  unpricedRequests?: number;
  estimateUsd?: number | null;
  usdPerPct?: number | null;
  remainingUsd?: number | null;
  estimateTokens?: number | null;
  remainingTokens?: number | null;
  confidence?: 'high' | 'medium' | 'low' | 'unknown';
  reboundCount?: number;
  activeMs?: number | null;
  burnBasis?: 'active' | 'checkpoint' | 'none';
  burnPctPerHour?: number | null;
  burnUsdPerHour?: number | null;
  estimatedHoursToDeplete?: number | null;
  isIdle?: boolean;
  baselineEstimateUsd?: number | null;
  baselineUsdPerPct?: number | null;
  deviationPct?: number | null;
  valueVerdict?: 'normal' | 'low' | 'high' | 'calibrating' | 'insufficient';
  effectiveRemainingUsd?: number | null;
  effectiveRemainingSource?: 'cycle' | 'baseline' | 'cycle_low' | 'none';
}

type QuotaHistoryPayload = QuotaHistoryViewPayload;

interface PricingInfo {
  status: 'live' | 'snapshot';
  checkedAt: string;
  rateCount: number;
}

interface QuotaSnapshot {
  available: boolean;
  accountEmail?: string;
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
  byok?: {
    active: boolean;
    detected: boolean;
    source?: string;
    updatedAt?: number;
  };
  history?: QuotaHistoryPayload | null;
}

interface EventRecord {
  id: string;
  ts: number;
  iso: string;
  event: string;
  rule: string;
  action: string;
  conversationId: string;
  target: string;
  reason: string;
  estimatedSavedUsd: number;
}

interface RoutingStats {
  version: number;
  lightweightRoutes: number;
  byFamily: {
    hydrogen: number;
    flash: number;
  };
  byTool: {
    swarmAdd: number;
    invokeSubagent: number;
  };
  estimatedSavedUsd: number;
  updatedAt: number;
}

interface CacheSummary {
  calls: number;
  totalInputTokens: number;
  cacheReadTokens: number;
  hitRatePct: number | null;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  idleOrRestartDrops: number;
  firstSwitchColdStarts: number;
}

interface CacheStatsSnapshot {
  version: number;
  updatedAt: number;
  summary24h: CacheSummary;
  summary7d: CacheSummary;
}

interface ServerRuntimeState {
  instanceKey: string;
  workspaceRoot: string;
  workspaceName: string;
  name: string;
  source: string;
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'attached';
  pid: number | null;
  configuredPort: number | null;
  actualPort: number | null;
  url: string;
  startedAt: number | null;
  stoppedAt: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  error: string;
  portOwner?: PortOwnerInfo | null;
  autoRestartCount?: number;
  config?: {
    readyCheck?: DevServerReadyCheckConfig | null;
    autoRestart?: DevServerAutoRestartConfig | null;
    dependsOn?: string[];
  } | null;
  logSeq: number;
  stderrCount: number;
}

interface DevServersHealth {
  id: string;
  version: string;
  pid: number;
  cdp: {
    connected: boolean;
    attachedWindows: number;
    everConnected: boolean;
    lastError: string;
    portFile: string;
  };
  launcher: {
    patchedLaunchers: unknown;
    blockedUntil: number | null;
    autoRelaunchAttempts: number;
    lastPromptAt: number | null;
    lastRelaunchAt: number | null;
    lastReadyAt: number | null;
  };
  runningCount: number;
  settingsEnabled: boolean;
}

interface DevServersStatusPayload {
  sidecarReady: boolean;
  sidecarError: string;
  health: DevServersHealth | null;
  running: ServerRuntimeState[];
  manualCommand: string;
}

interface ServerLogLine {
  seq: number;
  ts: number;
  stream: string;
  text: string;
}

interface ServiceTaskItem {
  id: 'quotaSampler' | 'cacheMonitor' | 'contextLedger' | 'pricingSync' | 'autoUpdate';
  name: string;
  description: string;
  status: 'ok' | 'running' | 'idle' | 'disabled' | 'error' | 'stopped';
  enabled: boolean;
  intervalMs: number;
  lastRunAt: number;
  lastOkAt: number;
  summary: string;
  error: string;
  canTrigger: boolean;
}

interface RuntimeHealthPayload {
  checkedAt: number;
  overallStatus: 'ok' | 'degraded' | 'warn';
  sidecar: {
    id: string;
    version: string;
    pid: number;
    startedAt: number;
    uptimeMs: number;
    dataDir: string;
    runningServersCount: number;
  };
  cdp: DevServersHealth['cdp'];
  launcher: DevServersHealth['launcher'] | null;
  tasks: ServiceTaskItem[];
  manualCommand?: string;
}

interface CapabilityDocItem {
  id: string;
  title?: string;
  name?: string;
  description?: string;
  relativePath: string;
  exists?: boolean;
  bytes: number;
  updatedAt?: number;
  headings?: string[];
  truncated?: boolean;
  content: string;
}

type PersonalPathPolicy = 'remote_only' | 'always' | 'warn_only';

interface RepoHygieneSettings {
  enabled: boolean;
  commitGateEnabled: boolean;
  reviewAttachEnabled: boolean;
  blockPersonalPaths: PersonalPathPolicy;
  maxRuleWarnBytes: number;
  maxRuleBlockBytes: number;
  maxInterceptsPerBatch: number;
}

interface CapabilitiesSnapshot {
  generatedAt: number;
  injectedPromptPreview: string;
  roles: Array<{ key: string; label: string; modelId: string; modelLabel: string }>;
  guardSummary: {
    globalEnabled: boolean;
    quotaGuardEnabled: boolean;
    quotaEnabled: boolean;
    blockThirdPartyPool: boolean;
    coldStartBreakerEnabled: boolean;
    coldStartMinCtxK: number;
    coldStartIdleMinutes: number;
    autoReviewLoopEnabled: boolean;
    stopGateRequireReview: boolean;
    liveVerificationEnabled?: boolean;
    liveVerifyStopGateEnabled?: boolean;
    dailyReviewEnabled?: boolean;
    dailyReviewCommitGateEnabled?: boolean;
    dailyReviewStopGateEnabled?: boolean;
    uiCraft?: {
      enabled: boolean;
      autoInjectEnabled: boolean;
      staticAuditEnabled: boolean;
      mode: 'default' | 'audit_only' | 'inject_only' | 'off';
    };
    sculta3d?: {
      enabled: boolean;
      autoInjectEnabled: boolean;
      mode: 'default' | 'manual_only' | 'off';
    };
    repoHygiene?: {
      enabled: boolean;
      commitGateEnabled: boolean;
      reviewAttachEnabled: boolean;
      blockPersonalPaths: PersonalPathPolicy;
    };
    dailyReviewMinFiles?: number;
    dailyReviewMinLines?: number;
    escalationRetryLimit: number;
    singleSession5hPct: number;
    swarm5hSoftPct: number;
    swarm5hHardPct: number;
    weeklySoftPct: number;
    weeklyHardPct: number;
  };
  dailyReviewStats?: {
    startedAt?: number;
    unavailable?: boolean;
    reconciliation?: {
      status: 'matched' | 'different' | 'missing' | 'unavailable' | 'busy';
      startedAt: number; startMs: number; truncated: boolean; limit: number; versions: string[];
      attempts: number; batches: number; matched: number; statsOnly: number; eventsOnly: number;
      legacy: number; beforeStart: number; silent: number; unverified: number;
      unsignedCommit: number; unsignedStop: number; missingAnchor: number; beforeTracking: number;
      mismatched: number; duplicate: number; writeFailures: number;
      groups: { main: number; child: number; relay: number; evolution: number; missing: number };
    };
    interceptedCommit: number;
    interceptedStop: number;
    passedReviewed: number;
    passedTargetedFix: number;
    skippedByTag: number;
    failOpenCapped: number;
    totalIntercepted: number;
    totalPassed: number;
    totalEvaluated: number;
    updatedAt: number;
  };
  scultaInjectStats?: ScultaInjectStats;
  pluginContextTax?: {
    generatedAt: number;
    plugins: Array<{
      id: string;
      name: string;
      version: string;
      scope: string;
      rulesCount: number;
      rulesBytes: number;
      maxRuleFileBytes: number;
      rulesTokens: number;
      ruleSizeStatus: 'ok' | 'warn' | 'over';
      skillsCount: number;
      skillsTokens: number;
      mcpServers: string[];
      mcpCount: number;
      hooks: {
        configured: boolean;
        events: string[];
        hookCount: number;
        hasSessionStart: boolean;
        interceptsReadFile: boolean;
      };
      totalStaticTokens: number;
    }>;
    globalPrefix: {
      rulesBytes: number;
      rulesTokens: number;
      skillsCount: number;
      skillsTokens: number;
    };
    summary: {
      totalEnabledPlugins: number;
      totalRulesBytes: number;
      totalRulesTokens: number;
      totalSkillsCount: number;
      totalSkillsTokens: number;
      totalStaticTokens: number;
      ruleBudgetTokens: number;
      ruleBudgetPct: number;
      sessionStartCount: number;
      conflictCount: number;
    };
    conflicts: Array<{
      severity: 'warn' | 'info';
      code: string;
      title: string;
      detail: string;
      plugins: string[];
    }>;
  } | null;
  hooks: Array<{
    event: string;
    configured: boolean;
    active: boolean;
    matcher: string;
    description: string;
  }>;
  mcp: {
    serverName: string;
    configured: boolean;
    active: boolean;
    tools: Array<{ name: string; summary: string; enabled: boolean }>;
  };
  rules: CapabilityDocItem;
  skills: CapabilityDocItem[];
}

interface RoleDef {
  key: 'l1Core' | 'codeReviewer' | 'visualReviewer' | 'l2Worker' | 'fixer' | 'monitor';
  title: string;
  hint: string;
}

const ROLE_DEFS: RoleDef[] = [
  { key: 'l1Core', title: 'L1 攻坚工程师', hint: '复杂架构、核心契约与高难攻坚' },
  { key: 'codeReviewer', title: '独立代码复核', hint: '独立只读审查或受控审改复核' },
  { key: 'visualReviewer', title: '独立视觉审查', hint: '多断点截图与控制台审查' },
  { key: 'l2Worker', title: 'L2 实施工程师', hint: '契约冻结后的独立切片实施' },
  { key: 'fixer', title: '替补接管（Fixer）', hint: '失联或反复不收敛时接替修复（实验验证前保留）' },
  { key: 'monitor', title: '看门狗（monitor）', hint: '按需防死锁巡检（硬锁定轻量模型）' }
];

declare const __TIANGONG_VERSION__: string | undefined;
const APP_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.2.0';

const RULE_LABELS: Record<string, string> = {
  block_3p_model_switch: '禁切 3P 池',
  block_3p_swarm_add: '禁建 3P Worker',
  block_duplicate_same_model_switch: '防同模型二次清缓存',
  block_large_ctx_model_switch: '禁大上下文原地切模型',
  quota_swarm_block_add: 'Swarm 低配额禁新派工',
  quota_subagent_block_invoke: '子代理低配额禁新派',
  quota_workflow_block_run: '工作流低配额禁启动',
  enforce_monitor_model: '锁定 monitor 模型',
  autofill_swarm_model: '按角色名补填模型',
  require_explicit_swarm_model: '强制显式声明模型',
  enforce_research_subagent_model: '只读子代理自动降档',
  cold_start_breaker: '首轮冷启动熔断',
  quota_hard_wind_down: '主会话低配额强收尾',
  quota_swarm_soft_freeze: '多代理低配额只收不发',
  quota_child_brake: '子会话低配额紧急刹车',
  quota_child_soft_brake: '子会话低配额预警刹车',
  stop_require_review_loop: 'Swarm 未审查防偷懒门禁',
  daily_review_before_commit: '提交前独立代码审查门禁',
  repo_hygiene_before_commit: '提交前仓库卫生防泄露门禁',
  stop_require_daily_review: '日常中大型改动审查兜底',
  stop_require_live_verification: '实机验证防偷懒门禁',
  require_swarm_blueprint: '工程蓝图前置与全图依赖门禁',
  coordinator_write_lock: '主规划者代码写锁',
  block_blueprint_wave0_unfrozen: '契约基线未冻结拦截',
  block_blueprint_scope_conflict: '写范围与资源冲突拦截',
  stop_blueprint_incomplete: '蓝图多阶段闭环兜底',
  swarm_plan_drift_remind: 'Swarm 蜂巢计划漂移提醒',
  relay_should_handoff: '阶段接力换棒提醒',
  relay_block_next_phase_in_old_session: '老会话越线开下阶段拦截',
  relay_stop_require_handoff: '阶段接力防忘拉兜底',
  relay_session_spawned: '阶段接力拉起新会话',
  safety_fence_fs: '事中安全围栏 · 越界删除',
  safety_fence_secret: '事中安全围栏 · 凭据保护',
  safety_fence_sql: '事中安全围栏 · SQL 防毁',
  safety_fence_git: '事中安全围栏 · Git 危险操作',
  silent_mode: '全局静默期抑制',
  quiet_hour: '全局静默期抑制',
  cache_unexpected_drop: '同模型缓存突发掉 0',
  auto_update: '后台自动更新'
};

const ACTION_LABELS: Record<string, string> = {
  deny: '拦截',
  force_ask: '确认',
  overwrite: '改写',
  terminate: '熔断',
  inject: '提示',
  continue: '续跑',
  spawn: '拉起',
  anomaly: '异常',
  updated: '已热更新',
  failed: '失败',
  'rolled-back': '已回滚',
  silent_skip: '静默跳过'
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const TOOL_TO_RPC: Record<string, string> = {
  tg_get_state: 'panel.getState',
  tg_save_settings: 'panel.saveSettings',
  tg_reset_settings: 'panel.resetSettings',
  tg_get_events: 'panel.getEvents',
  tg_clear_events: 'panel.clearEvents',
  tg_check_update: 'panel.checkUpdate',
  tg_apply_update: 'panel.applyUpdate',
  tg_get_release_notes: 'panel.getReleaseNotes',
  tg_ack_update_notes: 'panel.ackUpdateNotes',
  tg_dev_servers_status: 'panel.devServersStatus',
  tg_dev_servers_action: 'panel.devServersAction',
  tg_dev_servers_cdp_action: 'panel.devServersCdpAction',
  tg_get_runtime_health: 'panel.getRuntimeHealth',
  tg_run_service_task: 'panel.runServiceTask',
  tg_get_capabilities: 'panel.getCapabilities',
  tg_get_quota_history: 'panel.getQuotaHistory',
  tg_get_quota_cycle_detail: 'panel.getQuotaCycleDetail'
};

function appendAstNode(parent: Node, node: AstNode, doc: Document, inSvg = false): void {
  if (typeof node === 'string') {
    parent.appendChild(doc.createTextNode(node));
    return;
  }
  if (!Array.isArray(node) || typeof node[0] !== 'string') return;
  const tag = node[0];
  const attrs = node[1];
  const children = node[2];
  const nextSvg = inSvg || tag.toLowerCase() === 'svg';
  const el = nextSvg
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
  }
  if (Array.isArray(children)) {
    for (const child of children) {
      appendAstNode(el, child, doc, nextSvg);
    }
  }
  parent.appendChild(el);
}

function isNumericInputValid(el: HTMLInputElement): boolean {
  const raw = el.value.trim();
  if (raw === '') return false;
  if (el.validity.badInput || el.validity.rangeUnderflow || el.validity.rangeOverflow) return false;
  return Number.isFinite(Number(raw));
}

export function mountTianGongPanel(
  hostEl: HTMLElement,
  options: MountTianGongPanelOptions
): MountedTianGongPanel {
  const panelVersion = options.version || APP_VERSION;
  const shadowRoot = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  while (shadowRoot.firstChild) {
    shadowRoot.removeChild(shadowRoot.firstChild);
  }

  const styleEl = document.createElement('style');
  styleEl.textContent = options.stylesCss || '';
  shadowRoot.appendChild(styleEl);

  const surface = document.createElement('div');
  surface.className = 'tg-panel-surface';
  for (const node of options.templateAst || []) {
    appendAstNode(surface, node, document, false);
  }
  shadowRoot.appendChild(surface);

  // 检测原生 HTML <input type="checkbox" switch> 支持情况，不支持时启用无障碍自定义样式与 role="switch"
  const supportsNativeSwitch = typeof HTMLInputElement !== 'undefined' && 'switch' in HTMLInputElement.prototype;
  if (!supportsNativeSwitch) {
    surface.classList.add('no-native-switch');
    shadowRoot.querySelectorAll('input[type="checkbox"][switch]').forEach((el) => {
      el.setAttribute('role', 'switch');
    });
  }

  let disposed = false;

  async function callAppTool(name: string, args: Record<string, unknown> = {}) {
    const method = TOOL_TO_RPC[name];
    if (!method) {
      throw new Error(`未知面板调用：${name}`);
    }
    let timeoutMs: number | undefined;
    if (name === 'tg_check_update' || name === 'tg_apply_update') {
      timeoutMs = 60_000;
    } else if (name === 'tg_run_service_task') {
      timeoutMs = 45_000;
    } else if (name === 'tg_dev_servers_cdp_action') {
      timeoutMs = 20_000;
    } else if (name === 'tg_dev_servers_action' && (args.action === 'start' || args.action === 'restart')) {
      timeoutMs = 60_000;
    }
    const structuredContent = await options.callHost(method, args, timeoutMs);
    return { structuredContent };
  }

let currentSettings: any = null;
let currentCatalog: {
  models: ModelCatalogItem[];
  effortLabels: Record<string, string>;
  researchSubagentModels: Array<{ id: string; label: string }>;
  source?: string;
  fetchedAt?: number | string | null;
} = {
  models: [],
  effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
  researchSubagentModels: [
    { id: 'flash_lite', label: 'flash_lite' },
    { id: 'flash', label: 'flash' },
    { id: 'pro', label: 'pro' },
    { id: 'inherit', label: 'inherit' }
  ],
  source: 'builtin',
  fetchedAt: null
};
let currentEvents: EventRecord[] = [];
let currentRoutingStats: RoutingStats = {
  version: 1,
  lightweightRoutes: 0,
  byFamily: { hydrogen: 0, flash: 0 },
  byTool: { swarmAdd: 0, invokeSubagent: 0 },
  estimatedSavedUsd: 0,
  updatedAt: 0
};
let currentCacheStats: CacheStatsSnapshot | null = null;
let currentQuotaSnapshot: QuotaSnapshot | null = null;
let currentQuotaHistory: QuotaHistoryPayload | null = null;
let currentPricingInfo: PricingInfo | null = null;
let activeQuotaAccountEmail = '';
let hostHideEmailFromClient = Boolean(options.initialHostHideEmail);
let hostHideEmailFromBackend = false;
let quotaHistoryView: QuotaHistoryViewController | null = null;
let eventsRefreshSeq = 0;
let currentUpdateState: any = null;
let currentRepositoryUrl = FORK_REPOSITORY_URL;
let currentUpstreamReleasesUrl = `${UPSTREAM_REPOSITORY_URL}/releases`;
let isUpdatingNow = false;
let catRideDragonCtrl: CatRideDragonController | null = null;
let saveTimer: number | null = null;
let pendingSaveChain: Promise<void> = Promise.resolve();
let stateEpoch = 0;
let isRendering = false;

const VALID_TABS = new Set(['insights', 'dev-servers', 'guard', 'evolution', 'services', 'settings']);
const VALID_SETTINGS_SECTIONS = new Set(['ui', 'services', 'agent', 'about']);
let isAppConnected = false;
let currentActiveTab = 'insights';
let currentInsightsSubtab: 'overview' | 'quota' | 'search' = 'overview';
let currentGuardSubtab: 'audit' | 'capabilities' = 'audit';
let currentSettingsSection: 'ui' | 'services' | 'agent' | 'about' = 'ui';
let insightsView: InsightsOverviewViewHandle | null = null;
let sessionSearchView: SessionSearchViewHandle | null = null;
let evolutionView: EvolutionViewController | null = null;
let lastEvolutionSummary: EvolutionSummaryPayload | null = null;
let pendingEvolutionRefresh = false;
let evolutionHasLoaded = false;
let lastSyncedOverviewRange: InsightsRange | null = null;
let insightsPendingRefresh = false;
let sessionSearchHasLoaded = false;
let sessionSearchPendingRefresh = false;
let sessionSearchRefreshSeq = 0;
let lastInsightsOverviewData: InsightsOverviewResponse | null = null;
let lastInsightsOverviewParams: Record<string, unknown> = {};
let currentSilentMode: SilentModeState = { active: false, untilMs: 0, setAt: 0, remainingMs: 0 };
let silentCountdownTimer: number | null = null;
let silentMutating = false;
interface DevServerGroupCardModel {
  workspaceRoot: string;
  workspaceName: string;
  name: string;
  members: string[];
  source: string;
}
let currentDevServerGroups: DevServerGroupCardModel[] = [];
let devServerGroupsSeq = 0;
const busyGroupKeys = new Set<string>();
let currentSettingsSearch = '';
let devServersPollTimer: number | null = null;
let devServersPollInFlight = false;
let devServersStatusSeq = 0;
let lastDevServersStatus: DevServersStatusPayload | null = null;
let runtimeHealthSeq = 0;
let runtimeHealthInFlightCount = 0;
let lastRuntimeHealth: RuntimeHealthPayload | null = null;
const busyServiceTasks = new Set<string>();
let capabilitiesSeq = 0;
let lastCapabilities: CapabilitiesSnapshot | null = null;
let capabilitiesDirty = true;
let activeDocPreviewContent = '';
let activeLogsTarget: { workspaceRoot: string; name: string } | null = null;
let currentLogLines: ServerLogLine[] = [];
let logsGrepTimer: number | null = null;
let logsLoadingTimer: number | null = null;
let logsRequestSeq = 0;
let logsHasRenderedContent = false;
let logsForceScrollBottom = false;
const LOGS_NEAR_BOTTOM_PX = 24;
const LOGS_LOADING_DELAY_MS = 150;
const busyServerKeys = new Set<string>();
let isStoppingAllServers = false;

const dialogReturnFocusMap = new WeakMap<Element, HTMLElement>();
const boundFocusReturnDialogs = new WeakSet<Element>();
let pendingHostReleaseNotesTrigger: HTMLElement | null = null;
let boundHostRnDialog: HTMLDialogElement | null = null;
let hostRnCloseHandler: (() => void) | null = null;
let hostReleaseNotesReqSeq = 0;

function isElementConnected(el: Element | null | undefined): boolean {
  if (!el || typeof el !== 'object') return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  let cur: any = el;
  let hops = 0;
  while (cur && hops < 64) {
    if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) {
      return true;
    }
    const nextParent = cur.parentNode;
    if (nextParent) {
      if (Array.isArray(nextParent.children) && !nextParent.children.includes(cur)) {
        return false;
      }
      cur = nextParent;
    } else {
      cur = cur.host || null;
    }
    hops += 1;
  }
  return false;
}

function walkShadowActiveElement(start: Element | null | undefined): HTMLElement | null {
  let cur: Element | null = start || null;
  let depth = 0;
  while (cur && (cur as HTMLElement).shadowRoot?.activeElement && depth < 8) {
    cur = (cur as HTMLElement).shadowRoot!.activeElement;
    depth += 1;
  }
  if (!cur || (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement))) {
    return null;
  }
  return cur as HTMLElement;
}

function getDeepActiveElement(): HTMLElement | null {
  if (typeof document !== 'undefined') {
    const fromDoc = walkShadowActiveElement(document.activeElement);
    if (fromDoc) return fromDoc;
  }
  return walkShadowActiveElement((shadowRoot as unknown as { activeElement?: Element | null })?.activeElement);
}

function isDialogCurrentlyOpen(dlg: Element | null | undefined): boolean {
  if (!dlg) return false;
  return Boolean((dlg as HTMLDialogElement).open || dlg.hasAttribute('open'));
}

function hasOtherOpenDialog(excludeDlg?: Element | null): boolean {
  for (const dlg of Array.from(shadowRoot.querySelectorAll('dialog'))) {
    if (dlg !== excludeDlg && isDialogCurrentlyOpen(dlg)) {
      return true;
    }
  }
  const localRnHost = localReleaseNotesModal?.getHostElement();
  const localRnRoot = localRnHost?.shadowRoot || localRnHost;
  if (localRnRoot && typeof localRnRoot.querySelectorAll === 'function') {
    for (const dlg of Array.from(localRnRoot.querySelectorAll('dialog'))) {
      if (dlg !== excludeDlg && isDialogCurrentlyOpen(dlg)) {
        return true;
      }
    }
  }
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const dlg of Array.from(document.querySelectorAll('dialog'))) {
      if (dlg !== excludeDlg && isDialogCurrentlyOpen(dlg)) {
        return true;
      }
    }
    for (const root of Array.from(document.querySelectorAll('[data-tiangong-root]'))) {
      const innerRoot = (root as HTMLElement).shadowRoot || root;
      if (innerRoot && typeof innerRoot.querySelectorAll === 'function') {
        for (const dlg of Array.from(innerRoot.querySelectorAll('dialog'))) {
          if (dlg !== excludeDlg && isDialogCurrentlyOpen(dlg)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function isElementFocusableForRestore(el: Element | null | undefined): el is HTMLElement {
  if (!el || !isElementConnected(el)) return false;
  if ((el as HTMLButtonElement).disabled || el.hasAttribute('disabled')) return false;
  let cur: any = el;
  let hops = 0;
  while (cur && hops < 64) {
    if (cur.nodeType === 1) {
      if (
        cur.hidden ||
        cur.inert === true ||
        (typeof cur.hasAttribute === 'function' && (cur.hasAttribute('hidden') || cur.hasAttribute('inert')))
      ) {
        return false;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) {
        return false;
      }
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
            return false;
          }
        } catch {
          // 忽略模拟节点或脱离树节点的样式读取异常
        }
      }
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (
        cur !== el &&
        tag === 'FIELDSET' &&
        (cur.disabled || (typeof cur.hasAttribute === 'function' && cur.hasAttribute('disabled')))
      ) {
        return false;
      }
    }
    if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) {
      break;
    }
    cur = cur.parentNode || cur.host || null;
    hops += 1;
  }
  return true;
}

function focusElementSafely(el: HTMLElement) {
  if (typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {
      // 忽略模拟环境聚焦异常
    }
  }
}

function captureDialogReturnFocus(dlg: Element, explicitTrigger?: HTMLElement | null) {
  const candidate = explicitTrigger !== undefined ? explicitTrigger : getDeepActiveElement();
  if (candidate && !dlg.contains(candidate) && isElementConnected(candidate)) {
    dialogReturnFocusMap.set(dlg, candidate);
  } else {
    dialogReturnFocusMap.delete(dlg);
  }
}

function restoreDialogReturnFocus(dlg: Element) {
  const trigger = dialogReturnFocusMap.get(dlg) || null;
  dialogReturnFocusMap.delete(dlg);
  if (disposed || !trigger) return;
  if (isDialogCurrentlyOpen(dlg)) return;
  if (hasOtherOpenDialog(dlg)) return;
  if (!isElementFocusableForRestore(trigger)) return;
  focusElementSafely(trigger);
}

function bindDialogFocusReturnClose(dlg: HTMLDialogElement) {
  if (boundFocusReturnDialogs.has(dlg)) return;
  boundFocusReturnDialogs.add(dlg);
  dlg.addEventListener('close', () => {
    if (isDialogCurrentlyOpen(dlg)) return;
    restoreDialogReturnFocus(dlg);
  });
}

function openModalDialogWithFocusReturn(dlg: HTMLDialogElement) {
  bindDialogFocusReturnClose(dlg);
  if (!dlg.open) {
    captureDialogReturnFocus(dlg);
    dlg.showModal();
  }
}

function getExternalReleaseNotesDialog(): HTMLDialogElement | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
  const host = document.querySelector('[data-tiangong-root="release-notes-modal"]') as HTMLElement | null;
  if (!host) return null;
  const innerRoot = host.shadowRoot || host;
  return typeof innerRoot.querySelector === 'function'
    ? (innerRoot.querySelector('dialog') as HTMLDialogElement | null)
    : null;
}

function bindHostReleaseNotesDialogClose(clearPendingIfClosed = false) {
  const dlg = getExternalReleaseNotesDialog();
  if (!dlg) {
    if (clearPendingIfClosed) pendingHostReleaseNotesTrigger = null;
    return;
  }
  if (boundHostRnDialog !== dlg) {
    if (boundHostRnDialog && hostRnCloseHandler) {
      boundHostRnDialog.removeEventListener('close', hostRnCloseHandler);
    }
    const onClose = () => {
      if (isDialogCurrentlyOpen(dlg)) return;
      restoreDialogReturnFocus(dlg);
    };
    dlg.addEventListener('close', onClose);
    boundHostRnDialog = dlg;
    hostRnCloseHandler = onClose;
  }
  if (pendingHostReleaseNotesTrigger) {
    if (isDialogCurrentlyOpen(dlg)) {
      if (!dlg.contains(pendingHostReleaseNotesTrigger) && isElementConnected(pendingHostReleaseNotesTrigger)) {
        dialogReturnFocusMap.set(dlg, pendingHostReleaseNotesTrigger);
      }
      pendingHostReleaseNotesTrigger = null;
    } else if (clearPendingIfClosed) {
      pendingHostReleaseNotesTrigger = null;
    }
  }
}

function isSafeLoopbackUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw || /[\x00-\x1f\x7f\s]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function $(id: string): HTMLElement {
  return shadowRoot.getElementById(id)!;
}

function setStatus(text: string, isError = false) {
  if (disposed) return;
  const el = $('save-status');
  el.textContent = text;
  el.classList.toggle('is-error', isError);
}

function applyTheme(theme: 'light' | 'dark') {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  hostEl.dataset.theme = normalized;
  surface.dataset.theme = normalized;
}

function splitModelId(fullId: string): { baseId: string; effort: string } {
  const m = String(fullId || '').match(/^(.*)-(low|medium|high|xhigh)$/);
  if (m) return { baseId: m[1], effort: m[2] };
  return { baseId: fullId || 'gemini-4-hydrogen', effort: 'high' };
}

function sanitizeAccountEmailPrivacy(raw: unknown): 'auto' | 'mask' | 'show' {
  if (raw === 'mask' || raw === 'show') return raw;
  return 'auto';
}

function isAccountEmailHidden(): boolean {
  const mode = sanitizeAccountEmailPrivacy(currentSettings?.modules?.insights?.accountEmailPrivacy);
  if (mode === 'mask') return true;
  if (mode === 'show') return false;
  return Boolean(hostHideEmailFromClient || hostHideEmailFromBackend);
}

function buildMaskedAccountAliasMap(): Map<string, string> {
  const map = new Map<string, string>();
  const ordered: string[] = [];
  const pushEmail = (raw: string) => {
    const key = String(raw || '').trim().toLowerCase();
    if (!key || map.has(key)) return;
    ordered.push(key);
    map.set(key, `账号 ${ordered.length}`);
  };
  if (Array.isArray(currentQuotaHistory?.accounts)) {
    for (const acct of currentQuotaHistory.accounts) pushEmail(acct);
  }
  if (activeQuotaAccountEmail) pushEmail(activeQuotaAccountEmail);
  if (Array.isArray(currentQuotaHistory?.cycles)) {
    for (const c of currentQuotaHistory.cycles) {
      if (c?.accountEmail) pushEmail(c.accountEmail);
    }
  }
  return map;
}

function formatAccountLabel(email: string, aliasMap?: Map<string, string>): string {
  const clean = String(email || '').trim();
  if (!clean) return '本机默认账号';
  if (isAccountEmailHidden()) {
    const map = aliasMap || buildMaskedAccountAliasMap();
    const key = clean.toLowerCase();
    if (map.size <= 1) return '已隐藏';
    return map.get(key) || '已隐藏';
  }
  if (clean.length <= 28) return clean;
  const at = clean.indexOf('@');
  if (at > 12) {
    return `${clean.slice(0, 10)}...${clean.slice(at)}`;
  }
  return `${clean.slice(0, 25)}...`;
}

function applyHostHideEmail(hidden: boolean) {
  const next = Boolean(hidden);
  if (hostHideEmailFromClient === next) return;
  hostHideEmailFromClient = next;
  if (currentQuotaSnapshot !== null) {
    renderQuota(currentQuotaSnapshot);
  }
  if (currentQuotaHistory !== null) {
    quotaHistoryView?.render();
  }
}

function formatShortDateTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatCompactTokens(tokens: number): string {
  return formatQuotaCompactTokens(tokens);
}

function renderPricingStatus() {
  const pill = shadowRoot.getElementById('quota-pricing-status');
  if (!pill) return;
  const info = currentPricingInfo;
  if (!info) {
    pill.className = 'quota-pricing-pill';
    pill.textContent = '官方定价：内置快照';
    pill.title = '默认使用内置官方快照定价，Sidecar 在线时每 24 小时自动同步最新费率';
    return;
  }
  const isLive = info.status === 'live';
  pill.className = isLive ? 'quota-pricing-pill is-live' : 'quota-pricing-pill';
  const parsedMs = info.checkedAt ? Date.parse(info.checkedAt) : NaN;
  const timeTag = Number.isFinite(parsedMs) ? formatShortDateTime(parsedMs) : (info.checkedAt || '-');
  if (isLive) {
    pill.textContent = `官方定价：实时同步（${timeTag}）`;
    pill.title = `已从 Google 官方文档同步 ${info.rateCount} 项模型费率（24h 本地缓存，校验时间：${info.checkedAt}）`;
  } else {
    pill.textContent = `官方定价：内置快照（${info.checkedAt || '-'}）`;
    pill.title = `当前使用内置 ${info.rateCount} 项官方快照费率，Sidecar 在线时自动尝试 24h 静默同步`;
  }
}

function ensureQuotaHistoryView(): QuotaHistoryViewController {
  if (!quotaHistoryView) {
    quotaHistoryView = createQuotaHistoryView({
      shadowRoot,
      formatShortDateTime,
      formatCompactTokens,
      isAccountEmailHidden,
      buildMaskedAccountAliasMap,
      formatAccountLabel,
      getActiveAccountEmail: () => activeQuotaAccountEmail,
      onPayloadChange: (payload) => {
        currentQuotaHistory = payload;
        if (currentQuotaSnapshot !== null) {
          renderQuota(currentQuotaSnapshot);
        }
      },
      fetchQuotaHistory: async ({ rangeDays }) => {
        const res = await callAppTool('tg_get_quota_history', { rangeDays, limit: 2000 });
        const sc = res?.structuredContent as QuotaHistoryPayload | undefined;
        return sc && typeof sc === 'object' ? sc : null;
      },
      fetchCycleDetail: async ({ cycleKey, resetTimeMs, lastAt }) => {
        const res = await callAppTool('tg_get_quota_cycle_detail', { cycleKey, resetTimeMs, lastAt });
        const sc = res?.structuredContent;
        return sc && typeof sc === 'object' ? sc : null;
      }
    });
  }
  return quotaHistoryView;
}

function renderQuotaHistory(
  payload: QuotaHistoryPayload | null = currentQuotaHistory,
  opts: { fromLiveUpdate?: boolean } = {}
) {
  const view = ensureQuotaHistoryView();
  view.setData(payload, opts);
}

function renderQuota(quota: QuotaSnapshot | null) {
  currentQuotaSnapshot = quota;
  const container = $('quota-badges');
  container.textContent = '';

  activeQuotaAccountEmail = typeof quota?.accountEmail === 'string' ? quota.accountEmail.trim() : '';

  if (quota?.byok?.active) {
    const byokChip = document.createElement('span');
    byokChip.className = 'quota-chip quota-ok';
    byokChip.textContent = '个人 Gemini API Key（BYOK）生效中 · 已豁免订阅低配额并隔离校准';
    byokChip.title = '当前本地会话使用个人 Gemini API Key：已自动豁免规则 9 与 PreToolUse 低配额拦截，并将自付调用从订阅额度校准与作息基线中隔离；冷启动熔断、禁切 3P 池与 Stop 审改/实机验证门禁保持启用。';
    container.appendChild(byokChip);
  }

  if (!quota || !quota.available) {
    const chip = document.createElement('span');
    chip.className = 'quota-chip quota-muted';
    chip.textContent = 'Gemini 额度：暂未采到实时余额（点击刷新重试）';
    container.appendChild(chip);
    return;
  }

  if (activeQuotaAccountEmail) {
    const hideEmail = isAccountEmailHidden();
    const aliasMap = buildMaskedAccountAliasMap();
    const acctChip = document.createElement('span');
    acctChip.className = 'quota-chip quota-account';
    const displayAcct = formatAccountLabel(activeQuotaAccountEmail, aliasMap);
    acctChip.textContent = hideEmail
      ? (aliasMap.size > 1 ? `账号：${displayAcct}（已隐藏）` : '账号：已隐藏')
      : `账号：${displayAcct}`;
    acctChip.title = hideEmail
      ? '已按隐私设置隐藏账号邮箱\n多账号切换时仍自动按时间轴隔离本地消费归属，避免串号'
      : `当前检测账号：${activeQuotaAccountEmail}\n多账号切换时自动按时间轴隔离本地消费归属，避免串号`;
    container.appendChild(acctChip);
  }

  const addBucketChip = (label: string, bucket: QuotaBucket | null, warnAt: number, dangerAt: number) => {
    const chip = document.createElement('span');
    if (!bucket) {
      chip.className = 'quota-chip quota-muted';
      chip.textContent = `${label}：无采样`;
      container.appendChild(chip);
      return;
    }
    let tone = 'quota-ok';
    if (!bucket.fresh) tone = 'quota-muted';
    else if (bucket.remainingPct <= dangerAt) tone = 'quota-danger';
    else if (bucket.remainingPct <= warnAt) tone = 'quota-warn';
    chip.className = `quota-chip ${tone}`;
    const freshText = bucket.fresh
      ? `（${bucket.ageMinutes ?? 0}分钟前）`
      : `（已过期 · ${bucket.ageMinutes ?? '?'}分钟前）`;
    const hasCal = typeof bucket.usdPerPct === 'number' && Number.isFinite(bucket.usdPerPct) && bucket.confidence !== 'unknown';
    const calInline = hasCal ? ` · 约 $${bucket.usdPerPct!.toFixed(2)}/1%` : '';
    chip.textContent = `${label} 剩余 ${bucket.remainingPct.toFixed(1)}%${calInline} ${freshText}`;

    const tipParts: string[] = [];
    if (bucket.resetTimeMs > 0) {
      const resetStr = new Date(bucket.resetTimeMs).toLocaleString('zh-CN', { hour12: false });
      tipParts.push(`重置时间：${resetStr}`);
    }
    if (typeof bucket.observedCostUsd === 'number' && Number.isFinite(bucket.observedCostUsd)) {
      const reqStr = typeof bucket.observedRequests === 'number' ? ` / ${bucket.observedRequests} 次调用` : '';
      tipParts.push(`本周期可见消费：$${bucket.observedCostUsd.toFixed(2)}${reqStr}`);
    }
    if (hasCal) {
      const confLabel = bucket.confidence === 'high' ? '高' : (bucket.confidence === 'medium' ? '中' : '低');
      const estStr = typeof bucket.estimateUsd === 'number' ? ` · 满池估算 $${bucket.estimateUsd.toFixed(0)}` : '';
      const remStr = typeof bucket.remainingUsd === 'number' ? ` · 剩余约 $${bucket.remainingUsd.toFixed(0)}` : '';
      tipParts.push(`分段校准：每 1% 约 $${bucket.usdPerPct!.toFixed(2)}${estStr}${remStr}（置信度：${confLabel}）`);
    }
    if (typeof bucket.checkpointCount === 'number' && bucket.checkpointCount > 0) {
      tipParts.push(`本周期已记录 ${bucket.checkpointCount} 个有效变化点`);
    }
    if (bucket.hasRemoteGap) {
      tipParts.push('检测到跨设备或未归因扣费缺口，已自动按本机有效分段校准');
    }
    if (tipParts.length > 0) {
      chip.title = tipParts.join('\n');
    }
    container.appendChild(chip);
  };

  const q = currentSettings?.modules?.quotaGuard?.quota;
  addBucketChip(
    '5h 窗口',
    quota.fiveHour,
    Math.max(q?.swarm5hSoftFreezePct ?? 5, q?.singleSession5hWindDownPct ?? 3),
    q?.singleSession5hWindDownPct ?? 3
  );
  addBucketChip(
    '周限额',
    quota.weekly,
    Math.max(q?.weeklySoftFreezePct ?? 2, q?.weeklyWindDownPct ?? 2),
    q?.weeklyWindDownPct ?? 2
  );
}

function populateEffortOptions(effortSelect: HTMLSelectElement, baseId: string, selectedEffort: string) {
  const model = currentCatalog.models.find((m) => m.id === baseId) || currentCatalog.models[0];
  const efforts = model?.efforts || ['low', 'medium', 'high'];
  effortSelect.textContent = '';
  for (const eff of efforts) {
    const opt = document.createElement('option');
    opt.value = eff;
    opt.textContent = currentCatalog.effortLabels[eff] || eff;
    effortSelect.appendChild(opt);
  }
  const nextEffort = efforts.includes(selectedEffort)
    ? selectedEffort
    : (efforts.includes('high') ? 'high' : efforts[efforts.length - 1]);
  effortSelect.value = nextEffort;
}

function renderRolesList(roles: Record<string, string>) {
  const list = $('roles-list');
  list.textContent = '';

  for (const def of ROLE_DEFS) {
    const item = document.createElement('div');
    item.className = 'role-item';

    const header = document.createElement('div');
    header.className = 'role-header';
    const title = document.createElement('span');
    title.className = 'role-title';
    title.textContent = def.title;
    const code = document.createElement('span');
    code.className = 'role-code';
    code.textContent = def.hint;
    header.append(title, code);

    const selects = document.createElement('div');
    selects.className = 'role-selects';

    const modelId = `role-model-${def.key}`;
    const effortId = `role-effort-${def.key}`;
    const { baseId, effort } = splitModelId(roles[def.key] || '');

    const modelWrap = document.createElement('div');
    modelWrap.className = 'field-col';
    const modelLabel = document.createElement('label');
    modelLabel.htmlFor = modelId;
    modelLabel.textContent = '模型';
    const modelSelect = document.createElement('select');
    modelSelect.id = modelId;
    modelSelect.name = `roles.${def.key}.model`;
    for (const m of currentCatalog.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      modelSelect.appendChild(opt);
    }
    if (currentCatalog.models.some((m) => m.id === baseId)) {
      modelSelect.value = baseId;
    }
    modelWrap.append(modelLabel, modelSelect);

    const effortWrap = document.createElement('div');
    effortWrap.className = 'field-col';
    const effortLabel = document.createElement('label');
    effortLabel.htmlFor = effortId;
    effortLabel.textContent = '思考强度';
    const effortSelect = document.createElement('select');
    effortSelect.id = effortId;
    effortSelect.name = `roles.${def.key}.effort`;
    populateEffortOptions(effortSelect, modelSelect.value, effort);
    effortWrap.append(effortLabel, effortSelect);

    modelSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      populateEffortOptions(effortSelect, modelSelect.value, effortSelect.value);
      scheduleSave(0);
    });
    effortSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      scheduleSave(0);
    });

    selects.append(modelWrap, effortWrap);
    item.append(header, selects);
    list.appendChild(item);
  }
}

const VALID_CONTEXT_PLACEMENTS = new Set<string>(['all', 'tab', 'sidebar', 'hide']);
const VALID_AUTO_OVERVIEW_STEPS = new Set<number>([0, 100, 200, 300]);
const VALID_DELTA_BASES = new Set<string>(['turn', 'step']);
const VALID_TOOL_SORTS = new Set<string>(['size', 'count', 'name']);
const VALID_FILE_SORTS = new Set<string>(['count', 'lines', 'latest', 'path', 'name']);
const VALID_PERSONAL_PATH_POLICIES = new Set<string>(['remote_only', 'always', 'warn_only']);
const MODAL_SHORTCUT_MOD_MAP: Record<string, string> = {
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  meta: 'Meta'
};
const DEFAULT_MODAL_SHORTCUT = 'Ctrl+Alt+K';
const OFFICIAL_CONFLICT_MODAL_SHORTCUT = 'Ctrl+Shift+K';
const DEFAULT_MODAL_SHORTCUT_HINT = '修饰键+字母/数字，新装默认 Ctrl+Alt+K（已避开官方搜索项目 Ctrl+Shift+K）';
const CONFLICT_MODAL_SHORTCUT_HINT = '提示：当前 Ctrl+Shift+K 与 Antigravity v2.39+ 官方「搜索项目」快捷键冲突，建议改为 Ctrl+Alt+K';

function getModalShortcutHintForValue(shortcut: string): string {
  return shortcut.toLowerCase() === OFFICIAL_CONFLICT_MODAL_SHORTCUT.toLowerCase()
    ? CONFLICT_MODAL_SHORTCUT_HINT
    : DEFAULT_MODAL_SHORTCUT_HINT;
}

function sanitizeOverviewRange(raw: unknown): InsightsRange {
  if (raw === 'cycle' || raw === 'prev_cycle' || raw === '1d' || raw === '7d' || raw === '30d') {
    return raw;
  }
  return 'cycle';
}

function sanitizeContextPlacement(raw: unknown): ContextPlacementMode {
  return typeof raw === 'string' && VALID_CONTEXT_PLACEMENTS.has(raw)
    ? (raw as ContextPlacementMode)
    : 'all';
}

function sanitizeAutoOverviewSteps(raw: unknown): number {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    typeof raw === 'symbol'
  ) {
    return 200;
  }
  if (typeof raw === 'string' && raw.trim() === '') return 200;
  const n = Number(raw);
  return VALID_AUTO_OVERVIEW_STEPS.has(n) ? n : 200;
}

function sanitizeDeltaBase(raw: unknown): DeltaBaseMode {
  return typeof raw === 'string' && VALID_DELTA_BASES.has(raw)
    ? (raw as DeltaBaseMode)
    : 'turn';
}

function sanitizeToolSort(raw: unknown): ToolSortMode {
  return typeof raw === 'string' && VALID_TOOL_SORTS.has(raw)
    ? (raw as ToolSortMode)
    : 'size';
}

function sanitizeFileSort(raw: unknown): FileSortMode {
  return typeof raw === 'string' && VALID_FILE_SORTS.has(raw)
    ? (raw as FileSortMode)
    : 'count';
}

function sanitizePersonalPathPolicy(raw: unknown): PersonalPathPolicy {
  return typeof raw === 'string' && VALID_PERSONAL_PATH_POLICIES.has(raw)
    ? (raw as PersonalPathPolicy)
    : 'remote_only';
}

function sanitizeRepoHygieneMaxIntercepts(raw: unknown): number {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    typeof raw === 'symbol'
  ) {
    return 1;
  }
  if (typeof raw === 'string' && raw.trim() === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(5, Math.max(1, Math.round(n)));
}

function sanitizeRepoHygieneRuleBytes(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function parseCanonicalModalShortcut(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 4) return null;
  const keyToken = parts[parts.length - 1];
  if (!/^[A-Za-z0-9]$/.test(keyToken)) return null;
  const seen = new Set<string>();
  const mods: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const canonical = MODAL_SHORTCUT_MOD_MAP[parts[i].toLowerCase()];
    if (!canonical) return null;
    seen.add(canonical);
    mods.push(canonical);
  }
  if (seen.size !== parts.length - 1) return null;
  return `${mods.join('+')}+${keyToken.toUpperCase()}`;
}

function sanitizeModalShortcut(raw: unknown, fallback = DEFAULT_MODAL_SHORTCUT): string {
  return parseCanonicalModalShortcut(raw) ?? fallback;
}

function getSavedModalShortcut(): string {
  return sanitizeModalShortcut(currentSettings?.modules?.insights?.contextModalShortcut, DEFAULT_MODAL_SHORTCUT);
}

function openSettingsSection(section: 'ui' | 'services' | 'agent' | 'about') {
  selectTab('settings');
  selectSettingsSection(section);
}

function openInsightsSettingsSection() {
  openSettingsSection('ui');
  const fsEl = shadowRoot.getElementById('fs-insights');
  if (fsEl && typeof fsEl.scrollIntoView === 'function') {
    try {
      fsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      fsEl.scrollIntoView();
    }
  }
}

function ensureInsightsMounted() {
  if (disposed || insightsView) return;
  const mountEl = shadowRoot.getElementById('insights-overview-mount');
  if (!mountEl) return;
  const wrappedCallHost = async (method: string, params?: Record<string, unknown>, timeoutMs?: number) => {
    const res = await options.callHost(method, params, timeoutMs);
    if (!disposed && method === 'insights.overview' && res && typeof res === 'object') {
      lastInsightsOverviewParams = params || {};
      lastInsightsOverviewData = res as InsightsOverviewResponse;
    }
    return res;
  };
  insightsView = mountInsightsOverview(mountEl, {
    callHost: wrappedCallHost,
    defaultRange: lastSyncedOverviewRange || 'cycle',
    onNavigateConversation: options.onNavigateConversation,
    onOpenSettings: openInsightsSettingsSection
  });
}

function ensureSessionSearchMounted() {
  if (disposed || sessionSearchView) return;
  const mountEl = shadowRoot.getElementById('insights-search-mount');
  if (!mountEl) return;
  sessionSearchView = mountSessionSearchView(mountEl, {
    callHost: options.callHost,
    onNavigateConversation: options.onNavigateConversation,
    onOpenSettings: openInsightsSettingsSection,
    onToast: (msg, tone) => setStatus(msg, tone === 'error')
  });
}

function markSessionSearchDirty() {
  sessionSearchRefreshSeq += 1;
  sessionSearchPendingRefresh = true;
}

async function refreshSessionSearchStatus(): Promise<boolean> {
  if (disposed || !isAppConnected || !sessionSearchView) return false;
  const reqSeq = ++sessionSearchRefreshSeq;
  sessionSearchPendingRefresh = false;
  try {
    const ok = await sessionSearchView.refreshStatus();
    if (disposed || reqSeq !== sessionSearchRefreshSeq) return false;
    if (ok) {
      sessionSearchHasLoaded = true;
      sessionSearchPendingRefresh = false;
      return true;
    }
    sessionSearchPendingRefresh = true;
    return false;
  } catch {
    if (!disposed && reqSeq === sessionSearchRefreshSeq) {
      sessionSearchPendingRefresh = true;
    }
    return false;
  }
}

function updateEvolutionBadge(pendingCount: number) {
  const badge = shadowRoot.getElementById('evolution-inbox-badge');
  if (!badge) return;
  const n = Math.max(0, Math.round(Number(pendingCount) || 0));
  badge.textContent = String(n);
  badge.classList.toggle('has-items', n > 0);
}

function ensureEvolutionMounted() {
  if (disposed || evolutionView) return;
  const mountEl = shadowRoot.getElementById('evolution-view-mount');
  if (!mountEl) return;
  evolutionView = mountEvolutionView(mountEl, {
    callHost: async (method, params, timeoutMs) => {
      const result = await options.callHost(method, params, timeoutMs);
      if (result?.ok && (method === 'evolution.undoCalibration' ||
          (method === 'evolution.decideProposal' && result.targetKind === 'tiangong_calibration'))) {
        refreshCalibratedSettings();
      }
      return result;
    },
    onPendingCountChange: updateEvolutionBadge,
    onStatus: setStatus,
    onOpenSettingsSection: openSettingsSection,
    onOpenEvolutionSettings: () => {
      openSettingsSection('agent');
      shadowRoot.getElementById('evo-auto-enabled')?.focus();
    },
    onNavigateConversation: options.onNavigateConversation
  });
  if (lastEvolutionSummary) {
    evolutionView.setInitialSummary(lastEvolutionSummary);
  }
}

function formatSilentCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    if (hrs === 1 && mins === 0 && secs === 0) return '60:00';
    return `${hrs}:${mm}:${ss}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function stopSilentCountdownTimer() {
  if (silentCountdownTimer !== null) {
    window.clearInterval(silentCountdownTimer);
    silentCountdownTimer = null;
  }
}

function renderSilentMode(next?: SilentModeState | null) {
  if (next && typeof next === 'object') {
    const untilMs = Number(next.untilMs) || 0;
    const remMs = next.active
      ? Math.max(0, typeof next.remainingMs === 'number' ? next.remainingMs : untilMs - Date.now())
      : 0;
    currentSilentMode = {
      active: Boolean(next.active && (untilMs === 0 || untilMs > Date.now() || remMs > 0)),
      untilMs,
      setAt: Number(next.setAt) || 0,
      remainingMs: remMs
    };
  }
  const btn = shadowRoot.getElementById('btn-silent-toggle') as HTMLButtonElement | null;
  const cdEl = shadowRoot.getElementById('silent-countdown');
  const effectiveRem = currentSilentMode.untilMs > 0
    ? Math.max(0, currentSilentMode.untilMs - Date.now())
    : currentSilentMode.remainingMs;
  const isActive = Boolean(currentSilentMode.active && effectiveRem > 0);
  if (btn) {
    btn.textContent = isActive ? '取消静默' : '静默 1h';
    btn.setAttribute('aria-pressed', String(isActive));
    btn.classList.toggle('is-silent-active', isActive);
    btn.disabled = silentMutating;
    btn.title = isActive
      ? '全局静默生效中（抑制高噪音 Hook 与轻提醒打扰），点击立即恢复'
      : '启用 1 小时全局静默（抑制高噪音 Hook 与轻提醒打扰）';
  }
  if (cdEl) {
    if (isActive) {
      cdEl.textContent = formatSilentCountdown(effectiveRem);
      cdEl.removeAttribute('hidden');
    } else {
      cdEl.setAttribute('hidden', '');
    }
  }
  stopSilentCountdownTimer();
  if (isActive && !disposed) {
    silentCountdownTimer = window.setInterval(() => {
      if (disposed) {
        stopSilentCountdownTimer();
        return;
      }
      const rem = currentSilentMode.untilMs > 0
        ? Math.max(0, currentSilentMode.untilMs - Date.now())
        : Math.max(0, currentSilentMode.remainingMs - 1000);
      currentSilentMode.remainingMs = rem;
      if (rem <= 0) {
        currentSilentMode.active = false;
        renderSilentMode(currentSilentMode);
        return;
      }
      const el = shadowRoot.getElementById('silent-countdown');
      if (el) el.textContent = formatSilentCountdown(rem);
    }, 1000);
  }
}

function sanitizeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let str = typeof raw === 'string'
    ? raw
    : (typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : JSON.stringify(raw));
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str) || str.startsWith("'")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvText(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(sanitizeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(sanitizeCsvCell).join(','));
  }
  return lines.join('\r\n');
}

function triggerClientFileDownload(filename: string, mime: string, content: string): boolean {
  if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // 忽略释放异常
      }
    }, 1000);
    return true;
  } catch {
    return false;
  }
}

async function exportInsightsData(format: 'csv' | 'json') {
  try {
    let data = lastInsightsOverviewData;
    if (!data) {
      const res = await options.callHost('insights.overview', {
        range: lastSyncedOverviewRange || 'cycle',
        ...lastInsightsOverviewParams
      });
      if (disposed) return;
      if (res && typeof res === 'object') {
        data = res as InsightsOverviewResponse;
        lastInsightsOverviewData = data;
      }
    }
    if (!data) {
      setStatus('暂无可导出的用量洞察数据', true);
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      const content = JSON.stringify(data, null, 2);
      const triggered = triggerClientFileDownload(`tiangong-insights-${stamp}.json`, 'application/json;charset=utf-8', content);
      setStatus(triggered ? `已生成会话洞察 JSON（tiangong-insights-${stamp}.json）` : '已准备会话洞察 JSON 导出数据');
      return;
    }
    const headers = ['会话 ID', '标题', '工作区', '主模型', '总消耗 Token', '上下文长度', '缓存命中率(%)', '降幅事件', '估算费用(USD)', '最近活跃'];
    const rows = (Array.isArray(data.sessions) ? data.sessions : []).map((s: any) => {
      const totalTok = typeof s.totalTokens === 'number'
        ? s.totalTokens
        : (typeof s.totalInputTokens === 'number' || typeof s.outputTokens === 'number'
          ? Number(s.totalInputTokens || 0) + Number(s.outputTokens || 0)
          : '');
      const ctxTok = s.latestCtxTokens ?? s.contextTokens ?? s.latestContextTokens ?? '';
      const activeIso = s.lastActiveMs
        ? new Date(s.lastActiveMs).toISOString()
        : (s.lastModifiedIso || (s.lastModifiedMs ? new Date(s.lastModifiedMs).toISOString() : ''));
      return [
        s.conversationId || s.id || '',
        s.title || '',
        s.workspaceName || s.workspace || '',
        s.primaryModel || s.model || '',
        totalTok,
        ctxTok,
        typeof s.cacheHitRatePct === 'number' ? s.cacheHitRatePct.toFixed(1) : '',
        s.unexpectedDrops ?? s.cacheDrops ?? 0,
        typeof s.estimatedCostUsd === 'number' ? s.estimatedCostUsd.toFixed(4) : '',
        activeIso
      ];
    });
    const csv = buildCsvText(headers, rows);
    const triggered = triggerClientFileDownload(`tiangong-insights-${stamp}.csv`, 'text/csv;charset=utf-8', csv);
    setStatus(triggered ? `已导出会话洞察 CSV（${rows.length} 条会话）` : `已生成会话洞察 CSV（${rows.length} 条会话）`);
  } catch (err: any) {
    if (!disposed) {
      setStatus(`导出会话洞察失败：${err?.message || '请重试'}`, true);
    }
  }
}

async function exportQuotaHistoryData(format: 'csv' | 'json') {
  try {
    let payload = currentQuotaHistory;
    if (!payload) {
      const res = await callAppTool('tg_get_quota_history', { rangeDays: 30, limit: 2000 });
      if (disposed) return;
      if (res?.structuredContent && typeof res.structuredContent === 'object') {
        payload = res.structuredContent as QuotaHistoryPayload;
      }
    }
    if (!payload) {
      setStatus('暂无可导出的额度周期数据', true);
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const hideEmail = isAccountEmailHidden();
    const aliasMap = hideEmail ? buildMaskedAccountAliasMap() : undefined;
    const rawRhythm = (payload as any).usageRhythm;
    if (hideEmail && aliasMap) {
      const pushExtra = (raw: unknown) => {
        const key = String(raw || '').trim().toLowerCase();
        if (!key || aliasMap.has(key)) return;
        aliasMap.set(key, `账号 ${aliasMap.size + 1}`);
      };
      if (Array.isArray((payload as any).accounts)) {
        for (const acct of (payload as any).accounts) pushExtra(acct);
      }
      if (Array.isArray((payload as any).cycles)) {
        for (const c of (payload as any).cycles) pushExtra(c?.accountEmail);
      }
      if (rawRhythm && typeof rawRhythm === 'object' && !Array.isArray(rawRhythm)) {
        for (const rk of Object.keys(rawRhythm)) {
          const sep = rk.indexOf('::');
          if (sep > 0 && rk.slice(0, sep).includes('@')) {
            pushExtra(rk.slice(0, sep));
          }
        }
      }
    }
    const maskCycleIdentifier = (rawId: unknown): string => {
      const str = String(rawId || '');
      if (!hideEmail || !str) return str;
      let out = str;
      const sepIdx = out.indexOf('::');
      if (sepIdx > 0 && out.slice(0, sepIdx).includes('@')) {
        const emailPart = out.slice(0, sepIdx);
        out = `${formatAccountLabel(emailPart, aliasMap)}::${out.slice(sepIdx + 2)}`;
      }
      return out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => formatAccountLabel(m, aliasMap));
    };
    if (format === 'json') {
      let exportPayload: any = payload;
      if (hideEmail) {
        const maskedUsageRhythm = rawRhythm && typeof rawRhythm === 'object' && !Array.isArray(rawRhythm)
          ? Object.fromEntries(Object.entries(rawRhythm).map(([rk, rv]) => [maskCycleIdentifier(rk), rv]))
          : rawRhythm;
        exportPayload = {
          ...payload,
          accounts: Array.isArray((payload as any).accounts)
            ? (payload as any).accounts.map((a: string) => formatAccountLabel(a, aliasMap))
            : (payload as any).accounts,
          usageRhythm: maskedUsageRhythm,
          cycles: Array.isArray((payload as any).cycles)
            ? (payload as any).cycles.map((c: any) => {
                if (!c || typeof c !== 'object') return c;
                const copy: Record<string, any> = { ...c };
                if ('accountEmail' in copy) {
                  copy.accountEmail = formatAccountLabel(copy.accountEmail || '', aliasMap);
                }
                if (typeof copy.id === 'string') {
                  copy.id = maskCycleIdentifier(copy.id);
                }
                if (typeof copy.cycleKey === 'string') {
                  copy.cycleKey = maskCycleIdentifier(copy.cycleKey);
                }
                return copy;
              })
            : (payload as any).cycles
        };
      }
      const content = JSON.stringify(exportPayload, null, 2);
      const triggered = triggerClientFileDownload(`tiangong-quota-cycles-${stamp}.json`, 'application/json;charset=utf-8', content);
      setStatus(triggered ? `已生成额度周期 JSON（tiangong-quota-cycles-${stamp}.json）` : '已准备额度周期 JSON 导出数据');
      return;
    }
    const headers = ['周期键', '账号', '模型池', '窗口', '开始时间', '结束/重置时间', '用量进度(%)', '可见消费(USD)', '可见Token', '可见请求数', '状态'];
    const cycles = Array.isArray((payload as any).cycles) ? (payload as any).cycles : [];
    const rows = cycles.map((c: any) => {
      const usedPct = typeof c.usedPct === 'number'
        ? c.usedPct
        : (typeof c.remainingPct === 'number' ? Math.max(0, 100 - c.remainingPct) : null);
      const acctLabel = hideEmail
        ? formatAccountLabel(c.accountEmail || '', aliasMap)
        : (c.accountEmail || '');
      return [
        maskCycleIdentifier(c.cycleKey || c.id || ''),
        acctLabel,
        c.poolLabel || c.poolKey || '',
        c.windowLabel || c.window || '',
        c.cycleStartMs ? new Date(c.cycleStartMs).toISOString() : '',
        c.resetTimeMs ? new Date(c.resetTimeMs).toISOString() : '',
        usedPct !== null ? usedPct.toFixed(1) : '',
        typeof c.observedCostUsd === 'number' ? c.observedCostUsd.toFixed(4) : '',
        c.observedTokens ?? '',
        c.observedRequests ?? '',
        c.active ? '当前周期' : '历史周期'
      ];
    });
    const csv = buildCsvText(headers, rows);
    const triggered = triggerClientFileDownload(`tiangong-quota-cycles-${stamp}.csv`, 'text/csv;charset=utf-8', csv);
    setStatus(triggered ? `已导出额度周期 CSV（${rows.length} 条周期）` : `已生成额度周期 CSV（${rows.length} 条周期）`);
  } catch (err: any) {
    if (!disposed) {
      setStatus(`导出额度周期失败：${err?.message || '请重试'}`, true);
    }
  }
}

function renderModelCatalogMeta() {
  const metaEl = shadowRoot.getElementById('model-catalog-meta');
  if (!metaEl) return;
  const sourceMap: Record<string, string> = {
    builtin: '内置快照',
    cache: '本地缓存',
    cached: '本地缓存',
    remote: '远端目录',
    live: '实时拉取',
    discovered: '宿主实采',
    ls: '本地宿主实采',
    redux: '宿主界面探测'
  };
  const srcKey = String(currentCatalog.source || 'builtin');
  const srcLabel = sourceMap[srcKey] || srcKey;
  const count = Array.isArray(currentCatalog.models) ? currentCatalog.models.length : 0;
  const fetchedMs = typeof currentCatalog.fetchedAt === 'number'
    ? currentCatalog.fetchedAt
    : (typeof currentCatalog.fetchedAt === 'string' ? Date.parse(currentCatalog.fetchedAt) : 0);
  const timeText = fetchedMs > 0 ? ` · 同步 ${formatTime(fetchedMs)}` : '';
  metaEl.textContent = `目录来源：${srcLabel}（${count} 项）${timeText}`;
}

function renderNotificationPermissionChip() {
  const chip = shadowRoot.getElementById('notif-permission-chip');
  if (!chip) return;
  if (typeof Notification === 'undefined') {
    chip.className = 'inline-metric-chip';
    chip.textContent = '环境不支持系统通知';
    return;
  }
  const perm = Notification.permission;
  if (perm === 'granted') {
    chip.className = 'inline-metric-chip is-positive';
    chip.textContent = '系统通知已授权';
  } else if (perm === 'denied') {
    chip.className = 'inline-metric-chip is-warn';
    chip.textContent = '系统通知已拒绝';
  } else {
    chip.className = 'inline-metric-chip';
    chip.textContent = '尚未授权';
  }
}

function unwrapSearchMarks(root: ParentNode) {
  const marks = Array.from(root.querySelectorAll('mark.tg-search-mark'));
  const touchedParents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    touchedParents.add(parent);
    const txt = document.createTextNode(mark.textContent || '');
    parent.insertBefore(txt, mark);
    parent.removeChild(mark);
  }
  for (const parent of touchedParents) {
    const nodes = Array.from((parent as any).childNodes || (parent as any).children || []) as any[];
    for (let i = nodes.length - 1; i > 0; i -= 1) {
      const cur = nodes[i];
      const prev = nodes[i - 1];
      if (cur?.nodeType === 3 && prev?.nodeType === 3) {
        prev.textContent = String(prev.textContent || '') + String(cur.textContent || '');
        parent.removeChild(cur);
      }
    }
  }
}

const SKIP_HIGHLIGHT_TAGS = new Set([
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'OPTION',
  'BUTTON',
  'MARK',
  'SCRIPT',
  'STYLE',
  'SVG'
]);

function highlightTextMatches(rootEl: HTMLElement, queryLower: string) {
  if (!queryLower) return;
  const textNodes: any[] = [];
  const collect = (node: any) => {
    if (!node) return;
    if (node.nodeType === 1 && SKIP_HIGHLIGHT_TAGS.has(String(node.tagName || '').toUpperCase())) {
      return;
    }
    const list = Array.from(node.childNodes || node.children || []);
    for (const child of list as any[]) {
      if (child.nodeType === 3) {
        textNodes.push(child);
      } else if (child.nodeType === 1) {
        collect(child);
      }
    }
  };
  collect(rootEl);

  for (const tn of textNodes) {
    const rawText = String(tn.textContent ?? '');
    const lower = rawText.toLowerCase();
    let idx = lower.indexOf(queryLower);
    if (idx < 0 || !tn.parentNode) continue;
    const parent = tn.parentNode;
    let cursor = 0;
    while (idx >= 0) {
      if (idx > cursor) {
        parent.insertBefore(document.createTextNode(rawText.slice(cursor, idx)), tn);
      }
      const mark = document.createElement('mark');
      mark.className = 'tg-search-mark';
      mark.textContent = rawText.slice(idx, idx + queryLower.length);
      parent.insertBefore(mark, tn);
      cursor = idx + queryLower.length;
      idx = lower.indexOf(queryLower, cursor);
    }
    if (cursor < rawText.length) {
      parent.insertBefore(document.createTextNode(rawText.slice(cursor)), tn);
    }
    parent.removeChild(tn);
  }
}

function getFieldSearchText(el: Element): string {
  const parts: string[] = [el.textContent || ''];
  for (const inp of Array.from(el.querySelectorAll('input, select, textarea'))) {
    const n = inp.getAttribute('name');
    if (n) parts.push(n);
  }
  return parts.join(' ').toLowerCase();
}

function applySettingsSearchFilter(rawQuery: string) {
  currentSettingsSearch = rawQuery;
  const qLower = rawQuery.trim().toLowerCase();
  const formEl = shadowRoot.getElementById('settings-form');
  const clearTopBtn = shadowRoot.getElementById('btn-settings-search-clear');
  const emptyBox = shadowRoot.getElementById('settings-search-empty');
  if (clearTopBtn) {
    clearTopBtn.toggleAttribute('hidden', !qLower);
  }
  if (!formEl) return;

  unwrapSearchMarks(formEl);

  const groups = Array.from(formEl.querySelectorAll('.settings-group')) as HTMLElement[];
  if (!qLower) {
    if (emptyBox) emptyBox.setAttribute('hidden', '');
    for (const g of groups) {
      for (const el of Array.from(g.querySelectorAll('fieldset, .field-row, .field-col, .crd-section, .about-row, .module-banner')) as HTMLElement[]) {
        el.removeAttribute('hidden');
      }
    }
    selectSettingsSection(currentSettingsSection);
    return;
  }

  let matchedGroups = 0;
  for (const g of groups) {
    let groupMatched = false;

    const banners = Array.from(g.querySelectorAll('.module-banner')) as HTMLElement[];
    for (const banner of banners) {
      const hit = getFieldSearchText(banner).includes(qLower);
      banner.toggleAttribute('hidden', !hit);
      if (hit) {
        groupMatched = true;
        highlightTextMatches(banner, qLower);
      }
    }

    const fieldsets = Array.from(g.querySelectorAll('fieldset')) as HTMLElement[];
    for (const fs of fieldsets) {
      const legendEl = fs.querySelector('legend') as HTMLElement | null;
      const legendHit = Boolean(legendEl && (legendEl.textContent || '').toLowerCase().includes(qLower));
      const leafItems = Array.from(fs.querySelectorAll('.field-row, .field-col, .crd-section')) as HTMLElement[];
      let fsMatched = legendHit;
      if (leafItems.length === 0) {
        fsMatched = legendHit || getFieldSearchText(fs).includes(qLower);
      } else {
        for (const item of leafItems) {
          const itemHit = legendHit || getFieldSearchText(item).includes(qLower);
          item.toggleAttribute('hidden', !itemHit);
          if (itemHit) {
            fsMatched = true;
            highlightTextMatches(item, qLower);
          }
        }
      }
      if (legendHit && legendEl) {
        highlightTextMatches(legendEl, qLower);
      }
      fs.toggleAttribute('hidden', !fsMatched);
      if (fsMatched) groupMatched = true;
    }

    const aboutRows = Array.from(g.querySelectorAll('.about-row')) as HTMLElement[];
    for (const row of aboutRows) {
      const hit = getFieldSearchText(row).includes(qLower);
      row.toggleAttribute('hidden', !hit);
      if (hit) {
        groupMatched = true;
        highlightTextMatches(row, qLower);
      }
    }

    g.toggleAttribute('hidden', !groupMatched);
    if (groupMatched) matchedGroups += 1;
  }

  if (emptyBox) {
    emptyBox.toggleAttribute('hidden', matchedGroups > 0);
  }
}

function clearSettingsSearch(opts: { focusInput?: boolean } = {}) {
  const inputEl = shadowRoot.getElementById('settings-search-input') as HTMLInputElement | null;
  if (inputEl) inputEl.value = '';
  applySettingsSearchFilter('');
  if (opts.focusInput && inputEl && isElementFocusableForRestore(inputEl)) {
    focusElementSafely(inputEl);
  }
}

function syncInsightsRangeFromSettings(settings: any) {
  const nextRange = sanitizeOverviewRange(settings?.modules?.insights?.defaultOverviewRange);
  const prevRange = lastSyncedOverviewRange;
  lastSyncedOverviewRange = nextRange;
  if (insightsView && prevRange !== nextRange && !(prevRange === null && nextRange === 'cycle')) {
    insightsView.setDefaultRange(nextRange);
  }
}

function setModalShortcutFeedback(
  message = DEFAULT_MODAL_SHORTCUT_HINT,
  isHintError = false,
  markInputInvalid = false
) {
  const inputEl = shadowRoot.getElementById('insights-modal-shortcut') as HTMLInputElement | null;
  const hintEl = shadowRoot.getElementById('insights-modal-shortcut-hint');
  if (hintEl) {
    hintEl.textContent = message;
    hintEl.classList.toggle('is-error', isHintError);
  }
  if (inputEl) {
    inputEl.classList.toggle('is-invalid', markInputInvalid);
    if (markInputInvalid) {
      inputEl.setAttribute('aria-invalid', 'true');
    } else {
      inputEl.removeAttribute('aria-invalid');
    }
  }
}

function renderSettings(settings: any) {
  if (!settings) return;
  isRendering = true;
  try {
    currentSettings = settings;
    const qg = settings.modules.quotaGuard;

    ($('global-enabled') as HTMLInputElement).checked = Boolean(settings.enabled);
    ($('qg-enabled') as HTMLInputElement).checked = Boolean(qg.enabled);

    // 视觉上反馈各模块启用态（不禁用交互以便随时切换）
    shadowRoot.getElementById('quota-guard-fields-area')?.classList.toggle(
      'is-disabled-area',
      !settings.enabled || !qg.enabled
    );

    ($('quota-enabled') as HTMLInputElement).checked = Boolean(qg.quota.enabled);
    ($('block-3p') as HTMLInputElement).checked = Boolean(qg.quota.blockThirdPartyPool);
    ($('single-5h-pct') as HTMLInputElement).value = String(qg.quota.singleSession5hWindDownPct);
    ($('swarm-5h-soft-pct') as HTMLInputElement).value = String(qg.quota.swarm5hSoftFreezePct);
    ($('swarm-5h-hard-pct') as HTMLInputElement).value = String(qg.quota.swarm5hHardWindDownPct);
    ($('weekly-soft-pct') as HTMLInputElement).value = String(qg.quota.weeklySoftFreezePct ?? 2);
    ($('weekly-pct') as HTMLInputElement).value = String(qg.quota.weeklyWindDownPct);
    ($('freshness-min') as HTMLInputElement).value = String(qg.quota.freshnessMinutes);

    ($('cold-breaker') as HTMLInputElement).checked = Boolean(qg.cacheProtection.coldStartBreakerEnabled);
    const coldModelSwitchEl = shadowRoot.getElementById('cold-model-switch-action') as HTMLSelectElement | null;
    if (coldModelSwitchEl) {
      coldModelSwitchEl.value = qg.cacheProtection.coldStartModelSwitchAction === 'warn' ? 'warn' : 'terminate';
    }
    const coldIdleActionEl = shadowRoot.getElementById('cold-idle-action') as HTMLSelectElement | null;
    if (coldIdleActionEl) {
      const act = qg.cacheProtection.coldStartIdleAction;
      coldIdleActionEl.value = act === 'terminate' || act === 'off' ? act : 'warn';
    }
    const coldExemptEl = shadowRoot.getElementById('cold-exempt-automation') as HTMLInputElement | null;
    if (coldExemptEl) coldExemptEl.checked = qg.cacheProtection.exemptAutomationColdStart !== false;
    ($('cold-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000));
    ($('cold-idle-min') as HTMLInputElement).value = String(qg.cacheProtection.coldStartIdleMinutes);
    ($('block-dup-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockDuplicateSameModelSwitch);
    ($('block-large-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockLargeCtxModelSwitch);
    ($('large-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000));
    ($('large-ctx-action') as HTMLSelectElement).value = qg.cacheProtection.largeCtxSwitchAction;

    renderRolesList(qg.modelRouting.roles);

    ($('req-explicit-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.requireExplicitSwarmModel);
    ($('autofill-role-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.autoFillModelByRoleName);
    ($('enforce-monitor') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceMonitorModel);
    ($('enforce-research') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceResearchSubagentFlash);

    const researchSel = $('research-model') as HTMLSelectElement;
    researchSel.textContent = '';
    for (const optItem of currentCatalog.researchSubagentModels) {
      const opt = document.createElement('option');
      opt.value = optItem.id;
      opt.textContent = optItem.label;
      researchSel.appendChild(opt);
    }
    researchSel.value = qg.modelRouting.researchSubagentModel;

    const lv = qg.liveVerification || {};
    ($('live-verify-enabled') as HTMLInputElement).checked = lv.enabled !== false;
    ($('live-verify-stop-gate') as HTMLInputElement).checked = lv.stopGateEnabled !== false;

    const dr = qg.dailyReview || {};
    const drEnabledEl = shadowRoot.getElementById('daily-review-enabled') as HTMLInputElement | null;
    if (drEnabledEl) drEnabledEl.checked = dr.enabled !== false;
    const drCommitEl = shadowRoot.getElementById('daily-review-commit-gate') as HTMLInputElement | null;
    if (drCommitEl) drCommitEl.checked = dr.commitGateEnabled !== false;
    const drStopEl = shadowRoot.getElementById('daily-review-stop-gate') as HTMLInputElement | null;
    if (drStopEl) drStopEl.checked = dr.stopGateEnabled !== false;
    const drMinFilesEl = shadowRoot.getElementById('daily-review-min-files') as HTMLInputElement | null;
    if (drMinFilesEl) drMinFilesEl.value = String(dr.minSubstantiveFiles ?? 3);
    const drMinLinesEl = shadowRoot.getElementById('daily-review-min-lines') as HTMLInputElement | null;
    if (drMinLinesEl) drMinLinesEl.value = String(dr.minChangedLines ?? 60);
    const drMaxIntEl = shadowRoot.getElementById('daily-review-max-intercepts') as HTMLInputElement | null;
    if (drMaxIntEl) drMaxIntEl.value = String(dr.maxInterceptsPerBatch ?? 2);

    const uc = qg.uiCraft || {};
    const ucEnabled = typeof uc.enabled === 'boolean' ? uc.enabled : true;
    const ucEnabledEl = shadowRoot.getElementById('ui-craft-enabled') as HTMLInputElement | null;
    if (ucEnabledEl) ucEnabledEl.checked = ucEnabled;
    const ucAutoInjectEl = shadowRoot.getElementById('ui-craft-auto-inject') as HTMLInputElement | null;
    if (ucAutoInjectEl) ucAutoInjectEl.checked = typeof uc.autoInjectEnabled === 'boolean' ? uc.autoInjectEnabled : true;
    const ucStaticAuditEl = shadowRoot.getElementById('ui-craft-static-audit') as HTMLInputElement | null;
    if (ucStaticAuditEl) ucStaticAuditEl.checked = typeof uc.staticAuditEnabled === 'boolean' ? uc.staticAuditEnabled : true;
    shadowRoot.getElementById('ui-craft-fields-area')?.classList.toggle(
      'is-disabled-area',
      Boolean(settings.enabled && qg.enabled && !ucEnabled)
    );

    const s3d = qg.sculta3d || {};
    const s3dEnabled = typeof s3d.enabled === 'boolean' ? s3d.enabled : true;
    const s3dEnabledEl = shadowRoot.getElementById('sculta-3d-enabled') as HTMLInputElement | null;
    if (s3dEnabledEl) s3dEnabledEl.checked = s3dEnabled;
    const s3dAutoInjectEl = shadowRoot.getElementById('sculta-3d-auto-inject') as HTMLInputElement | null;
    if (s3dAutoInjectEl) s3dAutoInjectEl.checked = typeof s3d.autoInjectEnabled === 'boolean' ? s3d.autoInjectEnabled : true;
    shadowRoot.getElementById('sculta-3d-fields-area')?.classList.toggle(
      'is-disabled-area',
      Boolean(settings.enabled && qg.enabled && !s3dEnabled)
    );

    catRideDragonCtrl?.populate(settings.modules?.catRideDragon);

    const rhRaw = qg.repoHygiene;
    const rh: Partial<RepoHygieneSettings> = rhRaw && typeof rhRaw === 'object' ? rhRaw : {};
    const rhEnabled = typeof rh.enabled === 'boolean' ? rh.enabled : true;
    const rhEnabledEl = shadowRoot.getElementById('repo-hygiene-enabled') as HTMLInputElement | null;
    if (rhEnabledEl) rhEnabledEl.checked = rhEnabled;
    const rhCommitEl = shadowRoot.getElementById('repo-hygiene-commit-gate') as HTMLInputElement | null;
    if (rhCommitEl) rhCommitEl.checked = typeof rh.commitGateEnabled === 'boolean' ? rh.commitGateEnabled : true;
    const rhReviewEl = shadowRoot.getElementById('repo-hygiene-review-attach') as HTMLInputElement | null;
    if (rhReviewEl) rhReviewEl.checked = typeof rh.reviewAttachEnabled === 'boolean' ? rh.reviewAttachEnabled : true;
    const rhPathsEl = shadowRoot.getElementById('repo-hygiene-personal-paths') as HTMLSelectElement | null;
    if (rhPathsEl) rhPathsEl.value = sanitizePersonalPathPolicy(rh.blockPersonalPaths);
    const rhMaxIntEl = shadowRoot.getElementById('repo-hygiene-max-intercepts') as HTMLInputElement | null;
    if (rhMaxIntEl) rhMaxIntEl.value = String(sanitizeRepoHygieneMaxIntercepts(rh.maxInterceptsPerBatch));
    shadowRoot.getElementById('repo-hygiene-fields-area')?.classList.toggle(
      'is-disabled-area',
      Boolean(settings.enabled && qg.enabled && !rhEnabled)
    );

    const bpGateEl = shadowRoot.getElementById('require-blueprint-gate') as HTMLInputElement | null;
    if (bpGateEl) bpGateEl.checked = qg.swarmWorkflow.requireBlueprintGate !== false;
    ($('auto-review-loop') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.autoReviewLoopEnabled);
    ($('stop-gate') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.stopGateRequireReview);
    ($('plan-drift-remind') as HTMLInputElement).checked = qg.swarmWorkflow.planDriftReminderEnabled !== false;
    ($('escalation-limit') as HTMLInputElement).value = String(qg.swarmWorkflow.escalationRetryLimit);
    ($('plan-drift-min') as HTMLInputElement).value = String(qg.swarmWorkflow.planDriftMinMissingWorkers ?? 2);

    const sr = qg.sessionRelay || {};
    ($('relay-enabled') as HTMLInputElement).checked = sr.enabled !== false;
    ($('relay-ctx-k') as HTMLInputElement).value = String(Math.round((sr.ctxThresholdTokens ?? 300000) / 1000));
    ($('relay-final-ctx-k') as HTMLInputElement).value = String(Math.round((sr.finalItemMaxCtxTokens ?? 380000) / 1000));
    ($('relay-max-compactions') as HTMLInputElement).value = String(sr.maxCompactions ?? 1);
    ($('relay-max-workers') as HTMLInputElement).value = String(sr.maxWorkers ?? 35);
    ($('relay-max-hops') as HTMLInputElement).value = String(sr.maxHops ?? 10);

    const au = settings.autoUpdate || {};
    ($('auto-check-start') as HTMLInputElement).checked = au.autoCheckOnStart !== false;
    ($('auto-install-idle') as HTMLInputElement).checked = au.autoInstallOnIdle !== false;
    const hours = Number(au.checkIntervalHours || 6);
    $('auto-check-hint').textContent = `默认开启。每 ${hours} 小时检查一次 GitHub 新版本。`;

    const ds = settings.modules?.devServers || {};
    const dsEnabled = ds.enabled !== false;
    ($('ds-enabled') as HTMLInputElement).checked = dsEnabled;
    shadowRoot.getElementById('dev-servers-policy-area')?.classList.toggle(
      'is-disabled-area',
      !settings.enabled || !dsEnabled
    );
    ($('ds-overview-enabled') as HTMLInputElement).checked = ds.overviewPanelEnabled !== false;
    ($('ds-auto-cdp') as HTMLInputElement).checked = ds.autoEnableCdp !== false;
    ($('ds-show-other-ws') as HTMLInputElement).checked = ds.showOtherWorkspaces !== false;
    ($('ds-agent-tools') as HTMLInputElement).checked = ds.agentToolsEnabled !== false;
    ($('ds-auto-detect') as HTMLInputElement).checked = ds.autoDetectEnabled !== false;
    ($('ds-stop-on-exit') as HTMLInputElement).checked = ds.stopOnHostExit !== false;
    ($('ds-max-log-lines') as HTMLInputElement).value = String(ds.maxLogLines ?? 1000);
    ($('ds-ready-timeout-sec') as HTMLInputElement).value = String(ds.readyTimeoutSec ?? 30);

    const ins = settings.modules?.insights || {};
    ($('insights-enabled') as HTMLInputElement).checked = ins.enabled !== false;
    ($('insights-session-tabs') as HTMLInputElement).checked = ins.sessionTabsEnabled !== false;
    ($('insights-reset-tab') as HTMLInputElement).checked = ins.resetTabOnConversationChange !== false;
    ($('insights-fleet-visibility') as HTMLSelectElement).value =
      ins.fleetTabVisibility === 'when-children' || ins.fleetTabVisibility === 'hidden'
        ? ins.fleetTabVisibility
        : 'always';
    ($('insights-default-range') as HTMLSelectElement).value = sanitizeOverviewRange(ins.defaultOverviewRange);
    ($('insights-timeline-granularity') as HTMLSelectElement).value =
      ins.defaultTimelineGranularity === 'step' ? 'step' : 'turn';
    ($('insights-timeline-mode') as HTMLSelectElement).value =
      ins.defaultTimelineMode === 'delta' ? 'delta' : 'total';
    ($('insights-context-placement') as HTMLSelectElement).value = sanitizeContextPlacement(ins.contextPlacement);
    ($('insights-auto-overview-steps') as HTMLSelectElement).value = String(sanitizeAutoOverviewSteps(ins.overviewAutoSteps));
    ($('insights-delta-base') as HTMLSelectElement).value = sanitizeDeltaBase(ins.defaultDeltaBase);
    ($('insights-tool-sort') as HTMLSelectElement).value = sanitizeToolSort(ins.defaultToolSort);
    ($('insights-file-sort') as HTMLSelectElement).value = sanitizeFileSort(ins.defaultFileSort);
    ($('insights-context-jump') as HTMLInputElement).checked =
      typeof ins.contextJumpEnabled === 'boolean' ? ins.contextJumpEnabled : true;
    const resolvedShortcut = sanitizeModalShortcut(ins.contextModalShortcut);
    ($('insights-modal-shortcut') as HTMLInputElement).value = resolvedShortcut;
    const privacySel = shadowRoot.getElementById('insights-account-email-privacy') as HTMLSelectElement | null;
    if (privacySel) privacySel.value = sanitizeAccountEmailPrivacy(ins.accountEmailPrivacy);
    const numFmtSel = shadowRoot.getElementById('insights-number-format') as HTMLSelectElement | null;
    if (numFmtSel) numFmtSel.value = sanitizeNumberFormat(ins.numberFormat);
    const searchCfg = ins.search && typeof ins.search === 'object' ? ins.search : {};
    const searchEnabledEl = shadowRoot.getElementById('cfg-insights-search-enabled') as HTMLInputElement | null;
    if (searchEnabledEl) {
      searchEnabledEl.checked = typeof searchCfg.enabled === 'boolean' ? searchCfg.enabled : true;
    }
    const searchClaudeEl = shadowRoot.getElementById('cfg-insights-search-claude') as HTMLInputElement | null;
    if (searchClaudeEl) {
      searchClaudeEl.checked = searchCfg.indexClaudeHistory === true;
    }

    // v0.21.0 新增字段双向回填：事中安全围栏、演进记忆、项目画像、轻提醒
    const sf = qg.safetyFence || {};
    const sfEnabledEl = shadowRoot.getElementById('safety-fence-enabled') as HTMLInputElement | null;
    if (sfEnabledEl) sfEnabledEl.checked = sf.enabled !== false;
    const sfMaxAskEl = shadowRoot.getElementById('safety-fence-max-ask') as HTMLInputElement | null;
    if (sfMaxAskEl) sfMaxAskEl.value = String(sf.maxForceAskPerTurn ?? 1);

    const evo = qg.evolution || {};
    const evoEnabledEl = shadowRoot.getElementById('evo-enabled') as HTMLInputElement | null;
    if (evoEnabledEl) evoEnabledEl.checked = evo.enabled !== false;
    ($('evo-auto-enabled') as HTMLInputElement).checked = evo.autoEvolveEnabled !== false;
    const evoFrictionEl = shadowRoot.getElementById('evo-friction-enabled') as HTMLInputElement | null;
    if (evoFrictionEl) evoFrictionEl.checked = evo.frictionCollectionEnabled !== false;
    const evoRecallEl = shadowRoot.getElementById('evo-recall-enabled') as HTMLInputElement | null;
    if (evoRecallEl) evoRecallEl.checked = evo.memoryRecallEnabled !== false;
    const evoCharsEl = shadowRoot.getElementById('evo-recall-max-chars') as HTMLInputElement | null;
    if (evoCharsEl) evoCharsEl.value = String(evo.memoryRecallMaxChars ?? 1200);
    const evoTurnEl = shadowRoot.getElementById('evo-recall-max-turn') as HTMLInputElement | null;
    if (evoTurnEl) evoTurnEl.value = String(evo.memoryRecallMaxPerTurn ?? 2);
    const evoHoursEl = shadowRoot.getElementById('evo-mining-hours') as HTMLInputElement | null;
    if (evoHoursEl) evoHoursEl.value = String(evo.miningIntervalHours ?? 6);
    const evoSoftCapEl = shadowRoot.getElementById('evo-inbox-soft-cap') as HTMLInputElement | null;
    if (evoSoftCapEl) evoSoftCapEl.value = String(evo.inboxSoftCap ?? 100);

    const pp = settings.modules?.projectPolicy || {};
    const ppEnabledEl = shadowRoot.getElementById('policy-enabled') as HTMLInputElement | null;
    if (ppEnabledEl) ppEnabledEl.checked = pp.enabled !== false;
    const ppProfileEl = shadowRoot.getElementById('policy-default-profile') as HTMLSelectElement | null;
    if (ppProfileEl) {
      ppProfileEl.value = pp.defaultProfile === 'light_mode' ? 'light_mode' : 'heavy_engineering';
    }
    const ppAllowRepoEl = shadowRoot.getElementById('policy-allow-repo') as HTMLInputElement | null;
    if (ppAllowRepoEl) ppAllowRepoEl.checked = pp.allowRepoOverride !== false;

    const rem = ins.reminders || {};
    const remBadgeEl = shadowRoot.getElementById('rem-title-badge') as HTMLInputElement | null;
    if (remBadgeEl) remBadgeEl.checked = rem.titleBadgeEnabled !== false;
    const remSysEl = shadowRoot.getElementById('rem-system-notif') as HTMLInputElement | null;
    if (remSysEl) remSysEl.checked = rem.systemNotificationEnabled === true;
    const remLeadEl = shadowRoot.getElementById('rem-idle-lead') as HTMLInputElement | null;
    if (remLeadEl) remLeadEl.value = String(rem.cacheIdleLeadMinutes ?? 8);
    const remCooldownEl = shadowRoot.getElementById('rem-cooldown-sec') as HTMLInputElement | null;
    if (remCooldownEl) remCooldownEl.value = String(rem.cooldownSec ?? 60);
    renderNotificationPermissionChip();
    renderModelCatalogMeta();
    const numberFormatChanged = setNumberFormatMode(ins.numberFormat);
    setModalShortcutFeedback(getModalShortcutHintForValue(resolvedShortcut), false, false);
    syncInsightsRangeFromSettings(settings);
    if (numberFormatChanged) {
      insightsView?.rerender();
      if (lastCapabilities) renderCapabilities(lastCapabilities, { preserveDirty: true });
    }
    if (currentQuotaSnapshot !== null) {
      renderQuota(currentQuotaSnapshot);
    }
    if (currentQuotaHistory !== null) {
      quotaHistoryView?.render();
    }
  } finally {
    isRendering = false;
  }
}

function renderUpdateState(updateState: any, fallbackVersion = '', notifyHost = true) {
  currentUpdateState = updateState || null;
  if (notifyHost && typeof options.onUpdateStateChange === 'function') {
    try {
      options.onUpdateStateChange(currentUpdateState);
    } catch {
      // 忽略外部状态回调异常
    }
  } else if (
    !options.onOpenReleaseNotes &&
    currentUpdateState?.pendingReleaseNotes?.toVersion
  ) {
    openReleaseNotesModal({
      mode: 'whats-new',
      pending: currentUpdateState.pendingReleaseNotes
    });
  }
  const ver = updateState?.currentVersion || fallbackVersion || panelVersion;
  const verLabel = ver.startsWith('v') ? ver : `v${ver}`;
  $('about-version').textContent = verLabel;
  const headerVer = shadowRoot.getElementById('header-version');
  if (headerVer) {
    const hasUpdate = updateState?.status === 'available' && Boolean(updateState?.latestVersion);
    headerVer.textContent = hasUpdate ? `${verLabel} · 新版本 v${updateState.latestVersion}` : verLabel;
    headerVer.classList.toggle('is-update-available', hasUpdate);
    headerVer.title = hasUpdate
      ? `发现新版本 v${updateState.latestVersion}，点击前往「设置 › 系统与关于」更新`
      : '点击查看近期版本更新说明';
  }

  const btn = $('btn-update-action') as HTMLButtonElement;
  btn.classList.remove('is-current', 'is-available', 'is-error');
  btn.disabled = isUpdatingNow;

  if (isUpdatingNow) {
    btn.textContent = '正在处理…';
    btn.title = '正在与 GitHub Releases 通信或校验安装包';
    return;
  }

  const st = updateState?.status || 'idle';
  if (st === 'checking' || st === 'downloading' || st === 'verifying' || st === 'installing') {
    btn.disabled = true;
    btn.textContent = st === 'checking' ? '正在检查…' : '正在热更新…';
    btn.title = '另一窗口或后台正在执行检查/热更新任务';
  } else if (st === 'available' && updateState?.canInstall) {
    btn.textContent = `↓ 发现 v${updateState.latestVersion} · 立即热更新`;
    btn.classList.add('is-available');
    btn.title = '点击下载并校验 SHA256 后自动热更新';
  } else if (st === 'available') {
    btn.textContent = `发现 v${updateState.latestVersion}（前往查看）`;
    btn.classList.add('is-available');
    btn.title = '该版本未附带自动更新校验包，可前往 GitHub Release 查看';
  } else if (st === 'current' || st === 'completed') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    const checkedLabel = updateState?.lastCheckedAt
      ? `上次检查：${formatTime(updateState.lastCheckedAt)}（点击重新检查）`
      : '点击立即重新检查更新';
    const noticeSuffix = st === 'completed' && updateState?.sidecarNotice
      ? `；${updateState.sidecarNotice}`
      : '';
    btn.title = `${checkedLabel}${noticeSuffix}`;
  } else if (st === 'no-release') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    btn.title = 'GitHub 暂无更高版本 Release（点击重新检查）';
  } else if (st === 'rate-limited') {
    btn.textContent = '检查受限 · 稍后重试';
    btn.classList.add('is-error');
    btn.title = 'GitHub API 暂时限流，稍后点击重试';
  } else if (st === 'failed' || st === 'rolled-back') {
    btn.textContent = '检查/更新失败 · 重试';
    btn.classList.add('is-error');
    btn.title = updateState?.error || '点击重试检查更新';
  } else {
    btn.textContent = '检查更新';
    btn.title = '点击立即检查 GitHub 新版本';
  }
}

function syncNumericFieldsFromSettings(settings: any, forceAll = false) {
  const qg = settings?.modules?.quotaGuard;
  const ds = settings?.modules?.devServers;
  const pairs: Array<[string, number]> = [];
  if (qg) {
    pairs.push(
      ['single-5h-pct', qg.quota.singleSession5hWindDownPct],
      ['swarm-5h-soft-pct', qg.quota.swarm5hSoftFreezePct],
      ['swarm-5h-hard-pct', qg.quota.swarm5hHardWindDownPct],
      ['weekly-soft-pct', qg.quota.weeklySoftFreezePct ?? 2],
      ['weekly-pct', qg.quota.weeklyWindDownPct],
      ['freshness-min', qg.quota.freshnessMinutes],
      ['cold-ctx-k', Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000)],
      ['cold-idle-min', qg.cacheProtection.coldStartIdleMinutes],
      ['large-ctx-k', Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000)],
      ['escalation-limit', qg.swarmWorkflow.escalationRetryLimit],
      ['plan-drift-min', qg.swarmWorkflow.planDriftMinMissingWorkers ?? 2],
      ['daily-review-min-files', qg.dailyReview?.minSubstantiveFiles ?? 3],
      ['daily-review-min-lines', qg.dailyReview?.minChangedLines ?? 60],
      ['daily-review-max-intercepts', qg.dailyReview?.maxInterceptsPerBatch ?? 2],
      ['repo-hygiene-max-intercepts', sanitizeRepoHygieneMaxIntercepts(qg.repoHygiene?.maxInterceptsPerBatch)],
      ['relay-ctx-k', Math.round((qg.sessionRelay?.ctxThresholdTokens ?? 300000) / 1000)],
      ['relay-final-ctx-k', Math.round((qg.sessionRelay?.finalItemMaxCtxTokens ?? 380000) / 1000)],
      ['relay-max-compactions', qg.sessionRelay?.maxCompactions ?? 1],
      ['relay-max-workers', qg.sessionRelay?.maxWorkers ?? 35],
      ['relay-max-hops', qg.sessionRelay?.maxHops ?? 10],
      ['safety-fence-max-ask', qg.safetyFence?.maxForceAskPerTurn ?? 1],
      ['evo-recall-max-chars', qg.evolution?.memoryRecallMaxChars ?? 1200],
      ['evo-recall-max-turn', qg.evolution?.memoryRecallMaxPerTurn ?? 2],
      ['evo-mining-hours', qg.evolution?.miningIntervalHours ?? 6],
      ['evo-inbox-soft-cap', qg.evolution?.inboxSoftCap ?? 100]
    );
  }
  const remSettings = settings?.modules?.insights?.reminders;
  if (remSettings) {
    pairs.push(
      ['rem-idle-lead', remSettings.cacheIdleLeadMinutes ?? 8],
      ['rem-cooldown-sec', remSettings.cooldownSec ?? 60]
    );
  }
  if (ds) {
    pairs.push(
      ['ds-max-log-lines', ds.maxLogLines ?? 1000],
      ['ds-ready-timeout-sec', ds.readyTimeoutSec ?? 30]
    );
  }
  catRideDragonCtrl?.syncNumericFields(settings?.modules?.catRideDragon, forceAll);
  for (const [id, expected] of pairs) {
    const el = shadowRoot.getElementById(id) as HTMLInputElement | null;
    if (!el) continue;
    if (forceAll || shadowRoot.activeElement !== el) {
      const text = String(expected);
      if (el.value !== text) el.value = text;
    }
  }
  const shortcutEl = shadowRoot.getElementById('insights-modal-shortcut') as HTMLInputElement | null;
  if (shortcutEl && (forceAll || shadowRoot.activeElement !== shortcutEl)) {
    const expectedShortcut = sanitizeModalShortcut(settings?.modules?.insights?.contextModalShortcut);
    if (shortcutEl.value !== expectedShortcut) {
      shortcutEl.value = expectedShortcut;
      if (shortcutEl.classList.contains('is-invalid') || shortcutEl.hasAttribute('aria-invalid')) {
        setModalShortcutFeedback(DEFAULT_MODAL_SHORTCUT_HINT, false, false);
      }
    }
  }
}

function collectPatchFromForm() {
  const curQg = currentSettings?.modules?.quotaGuard;
  const curDs = currentSettings?.modules?.devServers;
  const curPp = currentSettings?.modules?.projectPolicy;
  const curIns = currentSettings?.modules?.insights;
  const num = (id: string, fallback: number) => {
    const el = shadowRoot.getElementById(id) as HTMLInputElement | null;
    if (!el) return fallback;
    const raw = el.value.trim();
    if (raw === '') return fallback;
    const val = Number(raw);
    return Number.isFinite(val) ? val : fallback;
  };
  const checked = (id: string) => ($(id) as HTMLInputElement).checked;
  const checkedOr = (id: string, fallback: boolean) => {
    const el = shadowRoot.getElementById(id) as HTMLInputElement | null;
    return el ? el.checked : fallback;
  };
  const val = (id: string) => ($(id) as HTMLSelectElement).value;
  const valOr = (id: string, fallback: string) => {
    const el = shadowRoot.getElementById(id) as HTMLSelectElement | null;
    return el ? el.value : fallback;
  };

  const roles: Record<string, string> = {};
  for (const def of ROLE_DEFS) {
    const m = (shadowRoot.getElementById(`role-model-${def.key}`) as HTMLSelectElement | null)?.value;
    const e = (shadowRoot.getElementById(`role-effort-${def.key}`) as HTMLSelectElement | null)?.value;
    if (m && e) roles[def.key] = `${m}-${e}`;
  }

  return {
    enabled: checked('global-enabled'),
    autoUpdate: {
      autoCheckOnStart: checked('auto-check-start'),
      autoInstallOnIdle: checked('auto-install-idle')
    },
    modules: {
      quotaGuard: {
        enabled: checked('qg-enabled'),
        quota: {
          enabled: checked('quota-enabled'),
          blockThirdPartyPool: checked('block-3p'),
          singleSession5hWindDownPct: num('single-5h-pct', curQg?.quota?.singleSession5hWindDownPct ?? 3),
          swarm5hSoftFreezePct: num('swarm-5h-soft-pct', curQg?.quota?.swarm5hSoftFreezePct ?? 5),
          swarm5hHardWindDownPct: num('swarm-5h-hard-pct', curQg?.quota?.swarm5hHardWindDownPct ?? 3),
          weeklySoftFreezePct: num('weekly-soft-pct', curQg?.quota?.weeklySoftFreezePct ?? 2),
          weeklyWindDownPct: num('weekly-pct', curQg?.quota?.weeklyWindDownPct ?? 2),
          freshnessMinutes: num('freshness-min', curQg?.quota?.freshnessMinutes ?? 10)
        },
        cacheProtection: {
          coldStartBreakerEnabled: checked('cold-breaker'),
          exemptAutomationColdStart: (shadowRoot.getElementById('cold-exempt-automation') as HTMLInputElement | null)?.checked ?? true,
          coldStartMinCtxTokens: Math.round(
            num('cold-ctx-k', Math.round((curQg?.cacheProtection?.coldStartMinCtxTokens ?? 150000) / 1000)) * 1000
          ),
          coldStartIdleMinutes: num('cold-idle-min', curQg?.cacheProtection?.coldStartIdleMinutes ?? 60),
          coldStartModelSwitchAction: valOr(
            'cold-model-switch-action',
            curQg?.cacheProtection?.coldStartModelSwitchAction ?? 'terminate'
          ),
          coldStartIdleAction: valOr(
            'cold-idle-action',
            curQg?.cacheProtection?.coldStartIdleAction ?? 'warn'
          ),
          blockDuplicateSameModelSwitch: checked('block-dup-switch'),
          blockLargeCtxModelSwitch: checked('block-large-switch'),
          largeCtxSwitchThresholdTokens: Math.round(
            num('large-ctx-k', Math.round((curQg?.cacheProtection?.largeCtxSwitchThresholdTokens ?? 150000) / 1000)) * 1000
          ),
          largeCtxSwitchAction: val('large-ctx-action')
        },
        modelRouting: {
          requireExplicitSwarmModel: checked('req-explicit-model'),
          autoFillModelByRoleName: checked('autofill-role-model'),
          enforceMonitorModel: checked('enforce-monitor'),
          enforceResearchSubagentFlash: checked('enforce-research'),
          researchSubagentModel: val('research-model'),
          roles
        },
        swarmWorkflow: {
          requireBlueprintGate: (shadowRoot.getElementById('require-blueprint-gate') as HTMLInputElement | null)?.checked ?? true,
          autoReviewLoopEnabled: checked('auto-review-loop'),
          stopGateRequireReview: checked('stop-gate'),
          escalationRetryLimit: num('escalation-limit', curQg?.swarmWorkflow?.escalationRetryLimit ?? 2),
          planDriftReminderEnabled: checked('plan-drift-remind'),
          planDriftMinMissingWorkers: num('plan-drift-min', curQg?.swarmWorkflow?.planDriftMinMissingWorkers ?? 2)
        },
        liveVerification: {
          enabled: checked('live-verify-enabled'),
          stopGateEnabled: checked('live-verify-stop-gate')
        },
        dailyReview: {
          enabled: (shadowRoot.getElementById('daily-review-enabled') as HTMLInputElement | null)?.checked ?? true,
          commitGateEnabled: (shadowRoot.getElementById('daily-review-commit-gate') as HTMLInputElement | null)?.checked ?? true,
          stopGateEnabled: (shadowRoot.getElementById('daily-review-stop-gate') as HTMLInputElement | null)?.checked ?? true,
          minSubstantiveFiles: num('daily-review-min-files', curQg?.dailyReview?.minSubstantiveFiles ?? 3),
          minChangedLines: num('daily-review-min-lines', curQg?.dailyReview?.minChangedLines ?? 60),
          maxInterceptsPerBatch: num('daily-review-max-intercepts', curQg?.dailyReview?.maxInterceptsPerBatch ?? 2)
        },
        uiCraft: {
          enabled: (shadowRoot.getElementById('ui-craft-enabled') as HTMLInputElement | null)?.checked ?? true,
          autoInjectEnabled: (shadowRoot.getElementById('ui-craft-auto-inject') as HTMLInputElement | null)?.checked ?? true,
          staticAuditEnabled: (shadowRoot.getElementById('ui-craft-static-audit') as HTMLInputElement | null)?.checked ?? true
        },
        sculta3d: {
          enabled: (shadowRoot.getElementById('sculta-3d-enabled') as HTMLInputElement | null)?.checked ?? true,
          autoInjectEnabled: (shadowRoot.getElementById('sculta-3d-auto-inject') as HTMLInputElement | null)?.checked ?? true
        },
        repoHygiene: {
          enabled: (shadowRoot.getElementById('repo-hygiene-enabled') as HTMLInputElement | null)?.checked ?? true,
          commitGateEnabled: (shadowRoot.getElementById('repo-hygiene-commit-gate') as HTMLInputElement | null)?.checked ?? true,
          reviewAttachEnabled: (shadowRoot.getElementById('repo-hygiene-review-attach') as HTMLInputElement | null)?.checked ?? true,
          blockPersonalPaths: sanitizePersonalPathPolicy(
            (shadowRoot.getElementById('repo-hygiene-personal-paths') as HTMLSelectElement | null)?.value
          ),
          maxRuleWarnBytes: sanitizeRepoHygieneRuleBytes(curQg?.repoHygiene?.maxRuleWarnBytes, 16384),
          maxRuleBlockBytes: sanitizeRepoHygieneRuleBytes(curQg?.repoHygiene?.maxRuleBlockBytes, 24576),
          maxInterceptsPerBatch: (() => {
            const inputEl = shadowRoot.getElementById('repo-hygiene-max-intercepts') as HTMLInputElement | null;
            const fallback = sanitizeRepoHygieneMaxIntercepts(curQg?.repoHygiene?.maxInterceptsPerBatch);
            const raw = inputEl?.value?.trim() ?? '';
            return raw === '' ? fallback : sanitizeRepoHygieneMaxIntercepts(raw);
          })()
        },
        sessionRelay: {
          enabled: checked('relay-enabled'),
          ctxThresholdTokens: Math.round(
            num('relay-ctx-k', Math.round((curQg?.sessionRelay?.ctxThresholdTokens ?? 300000) / 1000)) * 1000
          ),
          finalItemMaxCtxTokens: Math.round(
            num('relay-final-ctx-k', Math.round((curQg?.sessionRelay?.finalItemMaxCtxTokens ?? 380000) / 1000)) * 1000
          ),
          maxCompactions: num('relay-max-compactions', curQg?.sessionRelay?.maxCompactions ?? 1),
          maxWorkers: num('relay-max-workers', curQg?.sessionRelay?.maxWorkers ?? 35),
          maxHops: num('relay-max-hops', curQg?.sessionRelay?.maxHops ?? 10),
          confirmRunningTimeoutSec: curQg?.sessionRelay?.confirmRunningTimeoutSec ?? 15
        },
        evolution: {
          enabled: checkedOr('evo-enabled', curQg?.evolution?.enabled !== false),
          frictionCollectionEnabled: checkedOr('evo-friction-enabled', curQg?.evolution?.frictionCollectionEnabled !== false),
          memoryRecallEnabled: checkedOr('evo-recall-enabled', curQg?.evolution?.memoryRecallEnabled !== false),
          memoryRecallMaxChars: num('evo-recall-max-chars', curQg?.evolution?.memoryRecallMaxChars ?? 1200),
          memoryRecallMaxPerTurn: num('evo-recall-max-turn', curQg?.evolution?.memoryRecallMaxPerTurn ?? 2),
          miningIntervalHours: num('evo-mining-hours', curQg?.evolution?.miningIntervalHours ?? 6),
          inboxSoftCap: num('evo-inbox-soft-cap', curQg?.evolution?.inboxSoftCap ?? 100)
        },
        safetyFence: {
          enabled: checkedOr('safety-fence-enabled', curQg?.safetyFence?.enabled !== false),
          maxForceAskPerTurn: num('safety-fence-max-ask', curQg?.safetyFence?.maxForceAskPerTurn ?? 1)
        }
      },
      projectPolicy: {
        enabled: checkedOr('policy-enabled', curPp?.enabled !== false),
        defaultProfile: valOr('policy-default-profile', curPp?.defaultProfile || 'heavy_engineering'),
        allowRepoOverride: checkedOr('policy-allow-repo', curPp?.allowRepoOverride !== false)
      },
      devServers: {
        enabled: checked('ds-enabled'),
        overviewPanelEnabled: checked('ds-overview-enabled'),
        agentToolsEnabled: checked('ds-agent-tools'),
        autoEnableCdp: checked('ds-auto-cdp'),
        autoDetectEnabled: checked('ds-auto-detect'),
        stopOnHostExit: checked('ds-stop-on-exit'),
        maxLogLines: num('ds-max-log-lines', curDs?.maxLogLines ?? 1000),
        readyTimeoutSec: num('ds-ready-timeout-sec', curDs?.readyTimeoutSec ?? 30),
        showOtherWorkspaces: checked('ds-show-other-ws')
      },
      insights: {
        enabled: checked('insights-enabled'),
        sessionTabsEnabled: checked('insights-session-tabs'),
        resetTabOnConversationChange: checked('insights-reset-tab'),
        fleetTabVisibility: val('insights-fleet-visibility'),
        defaultOverviewRange: val('insights-default-range'),
        defaultTimelineGranularity: val('insights-timeline-granularity'),
        defaultTimelineMode: val('insights-timeline-mode'),
        contextPlacement: sanitizeContextPlacement(val('insights-context-placement')),
        overviewAutoSteps: sanitizeAutoOverviewSteps(val('insights-auto-overview-steps')),
        defaultDeltaBase: sanitizeDeltaBase(val('insights-delta-base')),
        defaultToolSort: sanitizeToolSort(val('insights-tool-sort')),
        defaultFileSort: sanitizeFileSort(val('insights-file-sort')),
        contextJumpEnabled: checked('insights-context-jump'),
        contextModalShortcut: sanitizeModalShortcut(
          ($('insights-modal-shortcut') as HTMLInputElement).value,
          getSavedModalShortcut()
        ),
        accountEmailPrivacy: sanitizeAccountEmailPrivacy(
          (shadowRoot.getElementById('insights-account-email-privacy') as HTMLSelectElement | null)?.value
        ),
        numberFormat: sanitizeNumberFormat(
          (shadowRoot.getElementById('insights-number-format') as HTMLSelectElement | null)?.value
        ),
        reminders: {
          titleBadgeEnabled: checkedOr('rem-title-badge', curIns?.reminders?.titleBadgeEnabled !== false),
          systemNotificationEnabled: checkedOr('rem-system-notif', curIns?.reminders?.systemNotificationEnabled === true),
          cacheIdleLeadMinutes: num('rem-idle-lead', curIns?.reminders?.cacheIdleLeadMinutes ?? 8),
          cooldownSec: num('rem-cooldown-sec', curIns?.reminders?.cooldownSec ?? 60)
        },
        search: {
          enabled: checkedOr(
            'cfg-insights-search-enabled',
            typeof curIns?.search?.enabled === 'boolean' ? curIns.search.enabled : true
          ),
          indexClaudeHistory: checkedOr(
            'cfg-insights-search-claude',
            curIns?.search?.indexClaudeHistory === true
          )
        }
      },
      ...(catRideDragonCtrl
        ? { catRideDragon: catRideDragonCtrl.collect(currentSettings?.modules?.catRideDragon) }
        : {})
    }
  };
}

const calibrationFields = [
  ['uiCraft', 'autoInjectEnabled', 'ui-craft-auto-inject'],
  ['sculta3d', 'autoInjectEnabled', 'sculta-3d-auto-inject'],
  ['dailyReview', 'minSubstantiveFiles', 'daily-review-min-files']
];

// 其他窗口的审批也会改这三项。既不能把旧表单的值带回去，也不能整表刷新丢掉未提交输入。
function collectSaveRequest() {
  const patch = collectPatchFromForm();
  const form: any = patch.modules.quotaGuard;
  const expectedCalibration: Record<string, unknown> = {};
  for (const [section, key] of calibrationFields) {
    const original = currentSettings?.modules?.quotaGuard?.[section]?.[key];
    if (original === form[section][key]) delete form[section][key];
    else expectedCalibration[section] = { [key]: original };
  }
  return { patch, expectedCalibration };
}

let refreshSequence = 0;
function refreshCalibratedSettings() {
  const seq = ++refreshSequence;
  const epoch = stateEpoch;
  pendingSaveChain = pendingSaveChain.then(async () => {
    if (disposed || epoch !== stateEpoch || seq !== refreshSequence) return;
    const state = await options.callHost('panel.getState', {});
    if (disposed || epoch !== stateEpoch || seq !== refreshSequence) return;
    const live = state?.settings?.modules?.quotaGuard;
    const snapshot = currentSettings?.modules?.quotaGuard;
    for (const [section, key, id] of calibrationFields) {
      const value = live?.[section]?.[key];
      const input = shadowRoot.getElementById(id) as HTMLInputElement | null;
      if (value === undefined || !snapshot?.[section] || !input) continue;
      if (typeof value === 'boolean') input.checked = value;
      else input.value = String(value);
      snapshot[section][key] = value;
    }
  }).catch(() => {
    if (!disposed && seq === refreshSequence) setStatus('校准结果同步失败，请刷新设置', true);
  });
}

function cancelPendingSaveTimer(): boolean {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    return true;
  }
  return false;
}

function scheduleSave(delayMs = 250, forceSyncAfterSave = false) {
  if (disposed || isRendering || !currentSettings) return;
  cancelPendingSaveTimer();
  const capturedEpoch = stateEpoch;
  setStatus('正在保存…');
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    if (disposed || capturedEpoch !== stateEpoch) return;
    const request = collectSaveRequest();
    pendingSaveChain = pendingSaveChain.then(async () => {
      if (disposed || capturedEpoch !== stateEpoch) return;
      try {
        const res = await callAppTool('tg_save_settings', request);
        if (disposed || capturedEpoch !== stateEpoch) return;
        const sc = res?.structuredContent as any;
        if (!sc?.settings) {
          throw new Error('服务端未返回已保存的配置');
        }
        currentSettings = sc.settings;
        const autoEvolve = $('evo-auto-enabled') as HTMLInputElement;
        if (!autoEvolve.disabled) autoEvolve.checked = sc.settings.modules.quotaGuard.evolution?.autoEvolveEnabled !== false;
        shadowRoot.getElementById('quota-guard-fields-area')?.classList.toggle(
          'is-disabled-area',
          !sc.settings.enabled || !sc.settings.modules.quotaGuard.enabled
        );
        shadowRoot.getElementById('ui-craft-fields-area')?.classList.toggle(
          'is-disabled-area',
          Boolean(
            sc.settings.enabled &&
            sc.settings.modules?.quotaGuard?.enabled &&
            sc.settings.modules?.quotaGuard?.uiCraft?.enabled === false
          )
        );
        shadowRoot.getElementById('sculta-3d-fields-area')?.classList.toggle(
          'is-disabled-area',
          Boolean(
            sc.settings.enabled &&
            sc.settings.modules?.quotaGuard?.enabled &&
            sc.settings.modules?.quotaGuard?.sculta3d?.enabled === false
          )
        );
        shadowRoot.getElementById('repo-hygiene-fields-area')?.classList.toggle(
          'is-disabled-area',
          Boolean(
            sc.settings.enabled &&
            sc.settings.modules?.quotaGuard?.enabled &&
            sc.settings.modules?.quotaGuard?.repoHygiene?.enabled === false
          )
        );
        shadowRoot.getElementById('dev-servers-policy-area')?.classList.toggle(
          'is-disabled-area',
          !sc.settings.enabled || sc.settings.modules?.devServers?.enabled === false
        );
        shadowRoot.getElementById('cat-ride-dragon-fields-area')?.classList.toggle(
          'is-disabled-area',
          sc.settings.modules?.catRideDragon?.enabled !== true
        );
        capabilitiesDirty = true;
        markSessionSearchDirty();
        if (currentActiveTab === 'guard' && currentGuardSubtab === 'capabilities') {
          void refreshCapabilities({ silent: true });
        } else if (currentActiveTab === 'services') {
          void refreshRuntimeHealth({ silent: true });
        }
        syncNumericFieldsFromSettings(sc.settings, forceSyncAfterSave);
        syncInsightsRangeFromSettings(sc.settings);
        if (setNumberFormatMode(sc.settings.modules?.insights?.numberFormat)) {
          insightsView?.rerender();
          if (lastCapabilities) renderCapabilities(lastCapabilities, { preserveDirty: true });
        }
        if (sc.quota !== undefined) {
          renderQuota(sc.quota);
        } else if (currentQuotaSnapshot !== null) {
          renderQuota(currentQuotaSnapshot);
        }
        if (currentQuotaHistory !== null) {
          quotaHistoryView?.render();
        }
        if (sc.updateState) renderUpdateState(sc.updateState);
        const timeText = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        setStatus(`已保存 ${timeText}`);
      } catch (err: any) {
        if (!disposed && capturedEpoch === stateEpoch) {
          setStatus(`保存失败：${err?.message || '请重试'}`, true);
          if (err?.message?.includes('校准设置已变化')) refreshCalibratedSettings();
        }
      }
    });
  }, delayMs);
}

function formatTime(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function renderCacheStatsTile() {
  const tile = shadowRoot.getElementById('stat-cache-tile');
  const valueEl = shadowRoot.getElementById('stat-cache-hit-rate');
  const metaEl = shadowRoot.getElementById('stat-cache-breakdown');
  if (!tile || !valueEl || !metaEl) return;

  const s24 = currentCacheStats?.summary24h;
  const s7d = currentCacheStats?.summary7d;
  const calls24 = Number(s24?.calls) || 0;
  const hit24 = typeof s24?.hitRatePct === 'number' ? s24.hitRatePct : null;
  const hit7d = typeof s7d?.hitRatePct === 'number' ? s7d.hitRatePct : null;
  const drops24 = Number(s24?.unexpectedDrops) || 0;
  const waste24 = Number(s24?.unexpectedWasteUsd) || 0;

  const insightCacheChip = shadowRoot.getElementById('insights-cache-hit-chip');

  if (calls24 === 0 || hit24 === null) {
    valueEl.textContent = '-';
    metaEl.textContent = hit7d !== null ? `24h 暂无调用 · 7d ${hit7d.toFixed(1)}%` : '24h 暂无采样 · 7d -';
    tile.classList.remove('stat-tile-warn');
    if (insightCacheChip) {
      insightCacheChip.textContent = hit7d !== null ? `7d 缓存命中 ${hit7d.toFixed(1)}%` : '24h 缓存命中 -';
      insightCacheChip.classList.remove('is-positive', 'is-warn');
    }
    return;
  }

  valueEl.textContent = `${hit24.toFixed(1)}%`;
  const dropText = drops24 > 0 ? `掉0 ${drops24}次 ($${waste24.toFixed(2)})` : '掉0 0次';
  const sevenDayText = hit7d !== null ? `7d ${hit7d.toFixed(1)}%` : '7d -';
  metaEl.textContent = `${dropText} · ${sevenDayText}`;
  const isWarn = drops24 > 0 || hit24 < 70;
  tile.classList.toggle('stat-tile-warn', isWarn);
  if (insightCacheChip) {
    insightCacheChip.textContent = `24h 缓存命中 ${hit24.toFixed(1)}%`;
    insightCacheChip.classList.toggle('is-warn', isWarn);
    insightCacheChip.classList.toggle('is-positive', !isWarn && hit24 >= 80);
  }
}

function renderEventStats() {
  const routes = Number(currentRoutingStats?.lightweightRoutes) || 0;
  const hydrogenCount = Number(currentRoutingStats?.byFamily?.hydrogen) || 0;
  const flashCount = Number(currentRoutingStats?.byFamily?.flash) || 0;
  const routeSavedUsd = Number(currentRoutingStats?.estimatedSavedUsd) || 0;

  let blockedCount = 0;
  let overwriteCount = 0;
  let noticeCount = 0;
  let guardSavedUsd = 0;
  for (const item of currentEvents) {
    if (item.action === 'deny' || item.action === 'terminate' || item.action === 'force_ask') {
      blockedCount += 1;
    } else if (item.action === 'overwrite') {
      overwriteCount += 1;
    } else if (item.action === 'inject' || item.action === 'continue') {
      noticeCount += 1;
    }
    if (item.action !== 'anomaly') {
      guardSavedUsd += Number(item.estimatedSavedUsd) || 0;
    }
  }

  const totalSavedUsd = routeSavedUsd + guardSavedUsd;
  $('stat-lightweight-count').textContent = `${routes} 次`;
  $('stat-lightweight-breakdown').textContent = `Hydrogen ${hydrogenCount} / Flash ${flashCount}`;
  $('stat-blocked-count').textContent = `${blockedCount} 次`;
  $('stat-blocked-breakdown').textContent = `改写 ${overwriteCount} / 提醒 ${noticeCount}`;
  $('stat-total-saved').textContent = `$${totalSavedUsd.toFixed(2)}`;
  $('stat-saved-breakdown').textContent = `轻量分流 $${routeSavedUsd.toFixed(2)} + 缓存防护 $${guardSavedUsd.toFixed(2)}`;
  const insightSavedChip = shadowRoot.getElementById('insights-guard-saved-chip');
  if (insightSavedChip) {
    insightSavedChip.textContent = `守卫估算节省 $${totalSavedUsd.toFixed(2)}`;
    insightSavedChip.classList.toggle('is-positive', totalSavedUsd > 0);
  }
  const fenceChip = shadowRoot.getElementById('guard-safety-fence-chip');
  if (fenceChip) {
    const globalOn = currentSettings?.enabled !== false;
    const qgOn = currentSettings?.modules?.quotaGuard?.enabled !== false;
    const sf = currentSettings?.modules?.quotaGuard?.safetyFence || {};
    const fenceOn = globalOn && qgOn && sf.enabled !== false;
    const maxAsk = Number.isFinite(Number(sf.maxForceAskPerTurn)) ? Number(sf.maxForceAskPerTurn) : 1;
    fenceChip.textContent = fenceOn
      ? `事中安全围栏：开启（确认上限 ${maxAsk}/轮）`
      : '事中安全围栏：已关闭';
    fenceChip.classList.toggle('is-positive', fenceOn);
    fenceChip.classList.toggle('is-warn', !fenceOn);
  }
  renderCacheStatsTile();
}

async function refreshEventsQuietly() {
  if (disposed || !isAppConnected) return;
  const reqSeq = ++eventsRefreshSeq;
  try {
    const res = await callAppTool('tg_get_events', { limit: 200 });
    if (disposed || reqSeq !== eventsRefreshSeq) return;
    const sc = res?.structuredContent as any;
    if (Array.isArray(sc?.events)) {
      currentEvents = sc.events;
    }
    if (sc?.routingStats && typeof sc.routingStats === 'object') {
      currentRoutingStats = sc.routingStats;
    }
    if (sc?.cacheStats && typeof sc.cacheStats === 'object') {
      currentCacheStats = sc.cacheStats;
    }
    renderEvents();
  } catch {
    // 切换页签静默刷新失败不打断用户浏览
  }
}

function renderEvents() {
  renderEventStats();

  const eventFilter = ($('filter-event') as HTMLSelectElement).value;
  const actionFilter = ($('filter-action') as HTMLSelectElement).value;

  const filtered = currentEvents.filter((item) => {
    if (eventFilter && item.event !== eventFilter) return false;
    if (actionFilter && item.action !== actionFilter) return false;
    return true;
  });

  $('events-count-badge').textContent = String(currentEvents.length);
  const savedSum = filtered.reduce(
    (acc, item) => acc + (item.action !== 'anomaly' ? (Number(item.estimatedSavedUsd) || 0) : 0),
    0
  );
  $('events-summary').textContent = `当前筛选 ${filtered.length} 条 | 缓存防护节省 $${savedSum.toFixed(2)}`;

  const tbody = $('events-tbody');
  tbody.textContent = '';

  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    const isFilteredEmpty = currentEvents.length > 0 && Boolean(eventFilter || actionFilter);
    if (!isFilteredEmpty) {
      td.textContent = '暂无拦截或守护记录';
    } else {
      const box = document.createElement('div');
      box.className = 'events-empty-state';
      const msg = document.createElement('p');
      msg.className = 'events-empty-text';
      msg.textContent = `当前筛选条件下无匹配记录（共 ${currentEvents.length} 条）`;
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.id = 'btn-reset-events-filter';
      resetBtn.className = 'btn btn-sm';
      resetBtn.setAttribute('data-action', 'clear-events-filter');
      resetBtn.textContent = '清除筛选';
      resetBtn.addEventListener('click', () => {
        const fromResetBtn = getDeepActiveElement() === resetBtn;
        ($('filter-event') as HTMLSelectElement).value = '';
        ($('filter-action') as HTMLSelectElement).value = '';
        renderEvents();
        if (fromResetBtn) {
          const filterEventEl = shadowRoot.getElementById('filter-event') as HTMLSelectElement | null;
          if (filterEventEl && isElementFocusableForRestore(filterEventEl)) {
            focusElementSafely(filterEventEl);
          }
        }
      });
      box.append(msg, resetBtn);
      td.appendChild(box);
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');

    const thTime = document.createElement('th');
    thTime.scope = 'row';
    thTime.textContent = formatTime(item.ts);

    const tdEvent = document.createElement('td');
    tdEvent.textContent = item.event;

    const tdRule = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = `action-tag act-${item.action}`;
    tag.textContent = ACTION_LABELS[item.action] || item.action;
    const ruleText = document.createTextNode(RULE_LABELS[item.rule] || item.rule);
    tdRule.append(tag, ruleText);

    const tdTarget = document.createElement('td');
    const shortConv = item.conversationId ? item.conversationId.slice(0, 8) : '';
    tdTarget.textContent = item.target
      ? (shortConv ? `${item.target} (${shortConv})` : item.target)
      : (shortConv || '-');

    const tdReason = document.createElement('td');
    tdReason.textContent = item.reason || '-';

    const tdSaved = document.createElement('td');
    tdSaved.textContent = item.action !== 'anomaly' && item.estimatedSavedUsd > 0
      ? `$${item.estimatedSavedUsd.toFixed(2)}`
      : '-';

    tr.append(thTime, tdEvent, tdRule, tdTarget, tdReason, tdSaved);
    tbody.appendChild(tr);
  }
}

function hydrateState(sc: any, opts: { expectedEventsSeq?: number } = {}) {
  if (!sc) return;
  if (typeof sc.repositoryUrl === 'string' && sc.repositoryUrl) {
    currentRepositoryUrl = sc.repositoryUrl;
  }
  const upstreamBaseUrl = (typeof sc.upstreamRepositoryUrl === 'string' && sc.upstreamRepositoryUrl)
    ? sc.upstreamRepositoryUrl
    : (typeof sc.forkMeta?.upstreamRepositoryUrl === 'string' && sc.forkMeta.upstreamRepositoryUrl)
      ? sc.forkMeta.upstreamRepositoryUrl
      : UPSTREAM_REPOSITORY_URL;
  currentUpstreamReleasesUrl = `${upstreamBaseUrl.replace(/\/+$/, '')}/releases`;
  const forkBaselineEl = shadowRoot.getElementById('about-fork-baseline');
  const forkRepoEl = shadowRoot.getElementById('about-fork-repo');
  const baseVer = String(sc.forkMeta?.upstreamBaseVersion || FORK_META.upstreamBaseVersion || '1.0.1');
  const upstreamSlug = String(sc.forkMeta?.upstreamRepository || FORK_META.upstreamRepository || 'jlxzl/TianGong');
  const activeRepoSlug = String(sc.settings?.autoUpdate?.repository || FORK_META.repository);
  if (forkBaselineEl && forkRepoEl) {
    forkRepoEl.textContent = activeRepoSlug;
    if (forkBaselineEl.firstChild && forkBaselineEl.firstChild.nodeType === 3) {
      forkBaselineEl.firstChild.textContent = `上游基线 v${baseVer}（${upstreamSlug}） · 当前更新源：`;
    }
  }
  if (typeof sc.dataDir === 'string' && sc.dataDir) {
    const dataDirEl = shadowRoot.getElementById('about-data-dir');
    if (dataDirEl) dataDirEl.textContent = sc.dataDir;
  }
  if (sc.hostPrivacy && typeof sc.hostPrivacy === 'object') {
    hostHideEmailFromBackend = Boolean(sc.hostPrivacy.hideAccountEmail);
  }
  if (sc.catalog) {
    currentCatalog = sc.catalog;
    renderModelCatalogMeta();
  }
  if (sc.settings) renderSettings(sc.settings);
  if (sc.silentMode && typeof sc.silentMode === 'object') {
    renderSilentMode(sc.silentMode as SilentModeState);
  }
  if (sc.evolutionSummary && typeof sc.evolutionSummary === 'object') {
    lastEvolutionSummary = sc.evolutionSummary as EvolutionSummaryPayload;
    updateEvolutionBadge(lastEvolutionSummary.inboxByStatus?.pending ?? 0);
    evolutionView?.setInitialSummary(lastEvolutionSummary);
  }
  if (sc.quota !== undefined) renderQuota(sc.quota);
  if (sc.pricingInfo && typeof sc.pricingInfo === 'object') {
    currentPricingInfo = sc.pricingInfo;
    renderPricingStatus();
  }
  if (sc.quotaHistory && typeof sc.quotaHistory === 'object') {
    renderQuotaHistory(sc.quotaHistory, { fromLiveUpdate: true });
  }
  if (sc.updateState || sc.version) {
    renderUpdateState(sc.updateState, sc.version);
  }
  const hasEventsPayload = Array.isArray(sc.events) ||
    Boolean(sc.routingStats && typeof sc.routingStats === 'object') ||
    Boolean(sc.cacheStats && typeof sc.cacheStats === 'object');
  if (hasEventsPayload) {
    const canApplyEvents = opts.expectedEventsSeq !== undefined
      ? opts.expectedEventsSeq === eventsRefreshSeq
      : true;
    if (canApplyEvents) {
      if (opts.expectedEventsSeq === undefined) {
        eventsRefreshSeq += 1;
      }
      if (sc.routingStats && typeof sc.routingStats === 'object') {
        currentRoutingStats = sc.routingStats;
      }
      if (sc.cacheStats && typeof sc.cacheStats === 'object') {
        currentCacheStats = sc.cacheStats;
      }
      if (Array.isArray(sc.events)) {
        currentEvents = sc.events;
      }
      renderEvents();
    }
  }
  if (typeof sc.initialTab === 'string') {
    selectTab(sc.initialTab, { skipEventsRefresh: hasEventsPayload });
  }
}

async function refreshAll({ forceQuota = false, refreshInsights = false } = {}) {
  if (disposed) return;
  cancelPendingSaveTimer();
  setStatus('正在刷新…');
  const next = pendingSaveChain.then(async () => {
    if (disposed) return;
    const capturedEventsSeq = ++eventsRefreshSeq;
    let stateError: any = null;
    try {
      const res = await callAppTool('tg_get_state', forceQuota ? { refreshQuota: true } : {});
      if (disposed) return;
      hydrateState(res?.structuredContent, { expectedEventsSeq: capturedEventsSeq });
    } catch (err: any) {
      stateError = err;
    }
    if (disposed) return;
    try {
      if (!stateError && currentActiveTab === 'dev-servers' && isAppConnected) {
        await refreshDevServersStatus({ silent: true });
      } else if (!stateError && currentActiveTab === 'services' && isAppConnected) {
        await refreshRuntimeHealth({ silent: true });
      } else if (!stateError && currentActiveTab === 'guard' && isAppConnected) {
        if (currentGuardSubtab === 'capabilities') {
          await refreshCapabilities({ silent: true });
        }
      } else if (!stateError && currentActiveTab === 'settings' && currentSettingsSection === 'agent' && isAppConnected) {
        await catRideDragonCtrl?.refreshRuns(true);
      } else if (currentActiveTab === 'insights' && isAppConnected) {
        if (currentInsightsSubtab === 'search') {
          ensureSessionSearchMounted();
          if (sessionSearchView) {
            await refreshSessionSearchStatus();
          }
        } else {
          ensureInsightsMounted();
          if (insightsView && (forceQuota || refreshInsights)) {
            insightsPendingRefresh = false;
            await insightsView.refresh({ forceRefresh: Boolean(forceQuota) });
          }
        }
      } else if (!stateError && currentActiveTab === 'evolution' && isAppConnected) {
        ensureEvolutionMounted();
        if (evolutionView) await evolutionView.refresh({ force: true });
      }
      if (!disposed) {
        if (stateError) {
          setStatus(`刷新失败：${stateError?.message || '连接异常'}`, true);
        } else {
          setStatus('已同步最新状态');
        }
      }
    } catch (err: any) {
      if (!disposed) setStatus(`刷新失败：${err?.message || '连接异常'}`, true);
    }
  });
  pendingSaveChain = next;
  await next;
}

// 主分域页签切换（同步 aria-selected、focusgroupstart、hidden="until-found" 与 beforematch）
const tabButtons = [
  { id: 'insights', btn: $('tab-insights'), panel: $('panel-insights') },
  { id: 'evolution', btn: $('tab-evolution'), panel: $('panel-evolution') },
  { id: 'dev-servers', btn: $('tab-dev-servers'), panel: $('panel-dev-servers') },
  { id: 'guard', btn: $('tab-guard'), panel: $('panel-guard') },
  { id: 'services', btn: $('tab-services'), panel: $('panel-services') },
  { id: 'settings', btn: $('tab-settings'), panel: $('panel-settings') }
];

const insightsSubtabs = [
  { id: 'overview' as const, btn: $('subtab-insights-overview'), panel: $('subpanel-insights-overview') },
  { id: 'quota' as const, btn: $('subtab-insights-quota'), panel: $('subpanel-insights-quota') },
  { id: 'search' as const, btn: $('subtab-insights-search'), panel: $('subpanel-insights-search') }
];

const guardSubtabs = [
  { id: 'audit' as const, btn: $('subtab-guard-audit'), panel: $('subpanel-guard-audit') },
  { id: 'capabilities' as const, btn: $('subtab-guard-capabilities'), panel: $('subpanel-guard-capabilities') }
];

const settingsSections = [
  { id: 'ui' as const, btn: $('snav-ui'), panel: $('sec-settings-ui') },
  { id: 'services' as const, btn: $('snav-services'), panel: $('sec-settings-services') },
  { id: 'agent' as const, btn: $('snav-agent'), panel: $('sec-settings-agent') },
  { id: 'about' as const, btn: $('snav-about'), panel: $('sec-settings-about') }
];

function selectInsightsSubtab(target: 'overview' | 'quota' | 'search') {
  currentInsightsSubtab = target;
  for (const item of insightsSubtabs) {
    const active = item.id === target;
    item.btn.setAttribute('aria-selected', String(active));
    item.btn.setAttribute('tabindex', active ? '0' : '-1');
    if (active) {
      item.panel.removeAttribute('hidden');
    } else {
      item.panel.setAttribute('hidden', 'until-found');
    }
  }
  if (target === 'overview') {
    ensureInsightsMounted();
    if (insightsPendingRefresh && insightsView && isAppConnected) {
      insightsPendingRefresh = false;
      void insightsView.refresh({ forceRefresh: false });
    }
  } else if (target === 'search') {
    ensureSessionSearchMounted();
    if (isAppConnected && sessionSearchView && (!sessionSearchHasLoaded || sessionSearchPendingRefresh)) {
      void refreshSessionSearchStatus();
    }
  }
}

function selectGuardSubtab(target: 'audit' | 'capabilities', opts: { skipRefresh?: boolean } = {}) {
  currentGuardSubtab = target;
  for (const item of guardSubtabs) {
    const active = item.id === target;
    item.btn.setAttribute('aria-selected', String(active));
    item.btn.setAttribute('tabindex', active ? '0' : '-1');
    if (active) {
      item.panel.removeAttribute('hidden');
    } else {
      item.panel.setAttribute('hidden', 'until-found');
    }
  }
  if (target !== 'capabilities') dragonStatus.invalidate();
  else if (currentActiveTab === 'guard' && isAppConnected && !opts.skipRefresh) {
    if (capabilitiesDirty || !lastCapabilities) void refreshCapabilities({ silent: true });
    else void dragonStatus.refresh();
  }
}

function selectSettingsSection(target: 'ui' | 'services' | 'agent' | 'about') {
  if (!VALID_SETTINGS_SECTIONS.has(target)) return;
  if (currentSettingsSearch.trim()) {
    clearSettingsSearch({ focusInput: false });
  }
  currentSettingsSection = target;
  if (target !== 'agent') catRideDragonCtrl?.cancelRuns();
  for (const item of settingsSections) {
    const active = item.id === target;
    item.btn.classList.toggle('is-active', active);
    if (active) {
      item.btn.setAttribute('aria-current', 'true');
      item.panel.removeAttribute('hidden');
    } else {
      item.btn.removeAttribute('aria-current');
      item.panel.setAttribute('hidden', '');
    }
  }
  if (target === 'agent' && isAppConnected) {
    catRideDragonCtrl?.ensureRunsLoaded();
  }
}

function stopDevServersPolling() {
  if (devServersPollTimer !== null) {
    window.clearInterval(devServersPollTimer);
    devServersPollTimer = null;
  }
}

function startActiveRuntimePolling() {
  stopDevServersPolling();
  if ((currentActiveTab !== 'dev-servers' && currentActiveTab !== 'services') || document.hidden || !isAppConnected) return;
  devServersPollTimer = window.setInterval(() => {
    if ((currentActiveTab !== 'dev-servers' && currentActiveTab !== 'services') || document.hidden || !isAppConnected) {
      stopDevServersPolling();
      return;
    }
    if (currentActiveTab === 'dev-servers') {
      void refreshDevServersStatus({ silent: true });
    } else if (currentActiveTab === 'services') {
      void refreshRuntimeHealth({ silent: true });
    }
  }, 4000);
}

function normalizeLegacyTabId(raw: string): { tabId: string; settingsSection?: 'agent'; guardSubtab?: 'audit' } | null {
  if (VALID_TABS.has(raw)) return { tabId: raw };
  if (raw === 'quota-guard') return { tabId: 'settings', settingsSection: 'agent' };
  if (raw === 'events') return { tabId: 'guard', guardSubtab: 'audit' };
  return null;
}

function selectTab(rawTargetId: string, tabOpts: { skipEventsRefresh?: boolean } = {}) {
  const mapped = normalizeLegacyTabId(rawTargetId);
  if (!mapped) return;
  const targetId = mapped.tabId;
  const prevTab = currentActiveTab;
  currentActiveTab = targetId;
  if (prevTab === 'guard' && targetId !== 'guard') dragonStatus.invalidate();
  if (prevTab === 'settings' && targetId !== 'settings') catRideDragonCtrl?.cancelRuns();
  if (targetId === 'settings' && currentSettingsSection === 'agent' && !mapped.settingsSection && isAppConnected) {
    catRideDragonCtrl?.ensureRunsLoaded();
  }

  for (const t of tabButtons) {
    const active = t.id === targetId;
    t.btn.setAttribute('aria-selected', String(active));
    t.btn.setAttribute('tabindex', active ? '0' : '-1');
    t.btn.toggleAttribute('focusgroupstart', active);
    if (active) {
      t.panel.removeAttribute('hidden');
      if (typeof t.btn.scrollIntoView === 'function') {
        t.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    } else {
      t.panel.setAttribute('hidden', 'until-found');
    }
  }

  if (mapped.settingsSection) {
    selectSettingsSection(mapped.settingsSection);
  }
  if (mapped.guardSubtab) {
    selectGuardSubtab(mapped.guardSubtab, { skipRefresh: true });
  }

  if (targetId === 'dev-servers') {
    if (isAppConnected) {
      if (prevTab !== 'dev-servers') {
        void refreshDevServersStatus({ silent: true });
      }
      startActiveRuntimePolling();
    }
  } else if (targetId === 'services') {
    if (isAppConnected) {
      if (prevTab !== 'services') {
        void refreshRuntimeHealth({ silent: true });
      }
      startActiveRuntimePolling();
    }
  } else {
    stopDevServersPolling();
    if (targetId === 'insights') {
      if (currentInsightsSubtab === 'overview') {
        ensureInsightsMounted();
        if (insightsPendingRefresh && insightsView && isAppConnected) {
          insightsPendingRefresh = false;
          void insightsView.refresh({ forceRefresh: false });
        }
      } else if (currentInsightsSubtab === 'search') {
        ensureSessionSearchMounted();
        if (isAppConnected && sessionSearchView && (!sessionSearchHasLoaded || sessionSearchPendingRefresh)) {
          void refreshSessionSearchStatus();
        }
      }
    } else if (targetId === 'guard' && isAppConnected) {
      if (!tabOpts.skipEventsRefresh) {
        void refreshEventsQuietly();
      }
      if (currentGuardSubtab === 'capabilities') {
        if (capabilitiesDirty || !lastCapabilities) void refreshCapabilities({ silent: true });
        else void dragonStatus.refresh();
      }
    } else if (targetId === 'evolution') {
      ensureEvolutionMounted();
      if (isAppConnected && evolutionView && (!evolutionHasLoaded || pendingEvolutionRefresh)) {
        evolutionHasLoaded = true;
        pendingEvolutionRefresh = false;
        void evolutionView.refresh({ force: false });
      }
    }
  }
}

for (let i = 0; i < tabButtons.length; i++) {
  const item = tabButtons[i];
  item.btn.addEventListener('click', () => selectTab(item.id));
  item.btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = i;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      selectTab(tabButtons[nextIdx].id);
      tabButtons[nextIdx].btn.focus();
    }
  });
  item.panel.addEventListener('beforematch', () => selectTab(item.id));
}

for (let i = 0; i < insightsSubtabs.length; i++) {
  const item = insightsSubtabs[i];
  item.btn.addEventListener('click', () => selectInsightsSubtab(item.id));
  item.btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = i;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % insightsSubtabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + insightsSubtabs.length) % insightsSubtabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = insightsSubtabs.length - 1;
      selectInsightsSubtab(insightsSubtabs[nextIdx].id);
      insightsSubtabs[nextIdx].btn.focus();
    }
  });
  item.panel.addEventListener('beforematch', () => {
    selectTab('insights');
    selectInsightsSubtab(item.id);
  });
}

for (let i = 0; i < guardSubtabs.length; i++) {
  const item = guardSubtabs[i];
  item.btn.addEventListener('click', () => selectGuardSubtab(item.id));
  item.btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = i;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % guardSubtabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + guardSubtabs.length) % guardSubtabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = guardSubtabs.length - 1;
      selectGuardSubtab(guardSubtabs[nextIdx].id);
      guardSubtabs[nextIdx].btn.focus();
    }
  });
  item.panel.addEventListener('beforematch', () => {
    selectTab('guard');
    selectGuardSubtab(item.id);
  });
}

for (const item of settingsSections) {
  item.btn.addEventListener('click', () => selectSettingsSection(item.id));
}

const onVisibilityChange = () => {
  if (disposed) return;
  if (document.hidden) {
    stopDevServersPolling();
  } else if (currentActiveTab === 'dev-servers' && isAppConnected) {
    void refreshDevServersStatus({ silent: true });
    startActiveRuntimePolling();
  } else if (currentActiveTab === 'services' && isAppConnected) {
    void refreshRuntimeHealth({ silent: true });
    startActiveRuntimePolling();
  }
};

const onPageHide = () => {
  stopDevServersPolling();
  clearLogsLoadingTimer();
  logsRequestSeq += 1;
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
};

document.addEventListener('visibilitychange', onVisibilityChange);
window.addEventListener('pagehide', onPageHide);

// 原生 <dialog> 确认弹窗（带重入防护、焦点归还与 close 事件兜底）
function confirmAction(title: string, message: string, explicitTrigger?: HTMLElement | null): Promise<boolean> {
  const dlg = $('confirm-dialog') as HTMLDialogElement;
  bindDialogFocusReturnClose(dlg);
  if (dlg.open) {
    const existingTrigger = dialogReturnFocusMap.get(dlg) || null;
    dlg.close();
    if (existingTrigger) {
      dialogReturnFocusMap.set(dlg, existingTrigger);
    }
  } else {
    captureDialogReturnFocus(dlg, explicitTrigger);
  }
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onCancel = () => finish(false);
    const onOk = () => finish(true);
    const onClose = () => finish(false);
    const cleanup = () => {
      $('confirm-cancel').removeEventListener('click', onCancel);
      $('confirm-ok').removeEventListener('click', onOk);
      dlg.removeEventListener('cancel', onClose);
      dlg.removeEventListener('close', onClose);
    };
    $('confirm-cancel').addEventListener('click', onCancel);
    $('confirm-ok').addEventListener('click', onOk);
    dlg.addEventListener('cancel', onClose);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

function commitModalShortcutInput(inputEl: HTMLInputElement) {
  const canonical = parseCanonicalModalShortcut(inputEl.value);
  if (!canonical) {
    if (cancelPendingSaveTimer()) setStatus('');
    const fallback = getSavedModalShortcut();
    inputEl.value = fallback;
    setModalShortcutFeedback(`快捷键格式无效，已还原为 ${fallback}`, true, false);
    return;
  }
  inputEl.value = canonical;
  setModalShortcutFeedback(getModalShortcutHintForValue(canonical), false, false);
  scheduleSave(0, true);
}

// 自动提炼会消耗配额。只在用户直接操作开关时提交单个字段，其他表单保存不带这个值。
function saveAutoEvolve(input: HTMLInputElement) {
  if (disposed || isRendering || !currentSettings || input.disabled) return;
  const enabled = input.checked;
  const epoch = stateEpoch;
  input.disabled = true;
  setStatus('正在保存自动提炼设置…');
  pendingSaveChain = pendingSaveChain.then(async () => {
    try {
      if (epoch !== stateEpoch) return;
      const result = await options.callHost('panel.saveSettings', {
        patch: { modules: { quotaGuard: { evolution: { autoEvolveEnabled: enabled } } } }
      });
      if (disposed || epoch !== stateEpoch) return;
      if (result?.settings?.modules?.quotaGuard?.evolution?.autoEvolveEnabled !== enabled) {
        throw new Error('未确认保存结果，请刷新设置核对');
      }
      const guard = currentSettings.modules.quotaGuard;
      guard.evolution = { ...guard.evolution, autoEvolveEnabled: enabled };
      input.checked = enabled;
      setStatus(enabled ? '已开启自动提炼与记忆复审' : '已关闭自动提炼与记忆复审');
      evolutionView?.notifyEvolutionUpdated({ action: 'autoEvolveSetting' });
    } catch (err: any) {
      if (disposed || epoch !== stateEpoch) return;
      input.checked = currentSettings.modules.quotaGuard.evolution?.autoEvolveEnabled !== false;
      setStatus(`自动提炼设置保存失败：${err?.message || '请重试'}`, true);
    } finally {
      input.disabled = false;
    }
  });
}

function bindSettingsFormEvents(formEl: HTMLElement) {
  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const active = shadowRoot.activeElement as HTMLElement | null;
    if (active && active.id === 'insights-modal-shortcut') {
      commitModalShortcutInput(active as HTMLInputElement);
    }
  });
  formEl.addEventListener('change', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.id === 'crd-runs-status-filter') return;
    if (target.id === 'evo-auto-enabled') {
      saveAutoEvolve(target as HTMLInputElement);
      return;
    }
    if (target.id === 'insights-modal-shortcut') {
      commitModalShortcutInput(target as HTMLInputElement);
      return;
    }
    if (target instanceof HTMLInputElement && target.type === 'number') {
      if (!isNumericInputValid(target)) {
        syncNumericFieldsFromSettings(currentSettings, true);
        return;
      }
      scheduleSave(0, true);
    } else {
      scheduleSave(0);
    }
  });
  formEl.addEventListener('input', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.id === 'insights-modal-shortcut') {
      const inputEl = target as HTMLInputElement;
      const trimmed = String(inputEl.value || '').trim();
      const canonical = parseCanonicalModalShortcut(trimmed);
      if (!canonical) {
        if (cancelPendingSaveTimer()) setStatus('');
        const msg = trimmed === ''
          ? '请输入快捷键（修饰键+字母/数字，如 Ctrl+Alt+K）'
          : '格式需为：1~3 个不重复修饰键+字母/数字（如 Ctrl+Alt+K，支持 Ctrl/Alt/Shift/Meta）';
        setModalShortcutFeedback(msg, true, true);
        return;
      }
      setModalShortcutFeedback(getModalShortcutHintForValue(canonical), false, false);
      scheduleSave(450, false);
      return;
    }
    if (target instanceof HTMLInputElement && target.type === 'number') {
      // 退格清空或越界非法输入态暂不自动落盘（忽略 stepMismatch，允许任意合法自定义整数/小数）
      if (!isNumericInputValid(target)) return;
      scheduleSave(450, false);
    }
  });
  formEl.addEventListener('focusout', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.id === 'insights-modal-shortcut') {
      const inputEl = target as HTMLInputElement;
      const canonical = parseCanonicalModalShortcut(inputEl.value);
      if (!canonical) {
        if (cancelPendingSaveTimer()) setStatus('');
        const fallback = getSavedModalShortcut();
        inputEl.value = fallback;
        setModalShortcutFeedback(`快捷键格式无效，已还原为 ${fallback}`, true, false);
      } else {
        inputEl.value = canonical;
        if (inputEl.classList.contains('is-invalid') || inputEl.hasAttribute('aria-invalid')) {
          setModalShortcutFeedback(DEFAULT_MODAL_SHORTCUT_HINT, false, false);
        }
      }
      return;
    }
    if (target instanceof HTMLInputElement && target.type === 'number') {
      if (!isNumericInputValid(target)) {
        syncNumericFieldsFromSettings(currentSettings, true);
      }
    }
  });
}

function syncDisabledAreasFromForm() {
  const globalOn = Boolean((shadowRoot.getElementById('global-enabled') as HTMLInputElement | null)?.checked ?? true);
  const qgOn = Boolean((shadowRoot.getElementById('qg-enabled') as HTMLInputElement | null)?.checked ?? true);
  const ucOn = Boolean((shadowRoot.getElementById('ui-craft-enabled') as HTMLInputElement | null)?.checked ?? true);
  const s3dOn = Boolean((shadowRoot.getElementById('sculta-3d-enabled') as HTMLInputElement | null)?.checked ?? true);
  const rhOn = Boolean((shadowRoot.getElementById('repo-hygiene-enabled') as HTMLInputElement | null)?.checked ?? true);
  const dsOn = Boolean((shadowRoot.getElementById('ds-enabled') as HTMLInputElement | null)?.checked ?? true);
  const crdOn = Boolean((shadowRoot.getElementById('cat-ride-dragon-enabled') as HTMLInputElement | null)?.checked ?? false);
  shadowRoot.getElementById('quota-guard-fields-area')?.classList.toggle('is-disabled-area', !globalOn || !qgOn);
  shadowRoot.getElementById('ui-craft-fields-area')?.classList.toggle('is-disabled-area', globalOn && qgOn && !ucOn);
  shadowRoot.getElementById('sculta-3d-fields-area')?.classList.toggle('is-disabled-area', globalOn && qgOn && !s3dOn);
  shadowRoot.getElementById('repo-hygiene-fields-area')?.classList.toggle('is-disabled-area', globalOn && qgOn && !rhOn);
  shadowRoot.getElementById('dev-servers-policy-area')?.classList.toggle('is-disabled-area', !globalOn || !dsOn);
  shadowRoot.getElementById('cat-ride-dragon-fields-area')?.classList.toggle('is-disabled-area', !crdOn);
}

// 绑定表单与工具栏事件
const dragonStatus = createDragonStatusCard({ shadowRoot, callHost: options.callHost });
catRideDragonCtrl = createCatRideDragonController({
  shadowRoot,
  callHost: options.callHost,
  copyText: copyTextToClipboard,
  onStatus: setStatus,
  onSyncDisabledArea: syncDisabledAreasFromForm,
  onScheduleSave: scheduleSave
});

$('global-enabled').addEventListener('change', () => {
  syncDisabledAreasFromForm();
  scheduleSave(0);
});
bindSettingsFormEvents($('settings-form'));
$('settings-form').addEventListener('change', (e) => {
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.id === 'qg-enabled' ||
      target.id === 'ui-craft-enabled' ||
      target.id === 'sculta-3d-enabled' ||
      target.id === 'repo-hygiene-enabled' ||
      target.id === 'cat-ride-dragon-enabled' ||
      target.id === 'ds-enabled')
  ) {
    syncDisabledAreasFromForm();
  }
});

const SERVER_STATUS_META: Record<string, { label: string; tone: string }> = {
  running: { label: '运行中', tone: 'is-ok' },
  attached: { label: '外部附着', tone: 'is-ok' },
  starting: { label: '启动中', tone: 'is-warn' },
  stopping: { label: '停止中', tone: 'is-warn' },
  crashed: { label: '已崩溃', tone: 'is-danger' },
  stopped: { label: '已停止', tone: 'is-muted' }
};

const ACTIVE_SERVER_STATUSES = new Set(['running', 'starting', 'stopping', 'attached']);

function formatLogTime(ts: number): string {
  if (!ts) return '--:--:--';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mi}:${ss}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 沙盒 iframe 可能限制 Clipboard API，回退选区复制
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function getPatchedLauncherCount(launcher: DevServersHealth['launcher'] | undefined): number {
  if (!launcher) return 0;
  if (Array.isArray(launcher.patchedLaunchers)) return launcher.patchedLaunchers.length;
  const n = Number(launcher.patchedLaunchers);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function renderDevServersTableRows(list: ServerRuntimeState[], sidecarReady: boolean, errorText = '') {
  const tbody = $('dev-servers-tbody');
  tbody.textContent = '';

  if (errorText) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = errorText;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (!sidecarReady) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = 'Sidecar 尚未就绪，暂无托管中的开发服务器';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (list.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = '当前所有工作区均无运行中或异常退出的开发服务器';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of list) {
    const tr = document.createElement('tr');

    const thWs = document.createElement('th');
    thWs.scope = 'row';
    thWs.textContent = item.workspaceName || item.workspaceRoot || '-';
    if (item.workspaceRoot) thWs.title = item.workspaceRoot;

    const tdName = document.createElement('td');
    const nameWrap = document.createElement('span');
    nameWrap.className = 'srv-name-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'srv-name';
    nameEl.textContent = item.name || '-';
    const sourceEl = document.createElement('span');
    sourceEl.className = 'srv-source-tag';
    sourceEl.textContent = item.source === 'private' ? '私密' : 'launch.json';
    nameWrap.append(nameEl, sourceEl);
    tdName.appendChild(nameWrap);

    const tdStatus = document.createElement('td');
    const meta = SERVER_STATUS_META[item.status] || { label: item.status || '未知', tone: 'is-muted' };
    const badge = document.createElement('span');
    badge.className = `srv-status-badge ${meta.tone}`;
    const dot = document.createElement('span');
    dot.className = 'srv-dot';
    dot.setAttribute('aria-hidden', 'true');
    const statusText = document.createTextNode(meta.label);
    badge.append(dot, statusText);
    tdStatus.appendChild(badge);

    const tdPort = document.createElement('td');
    tdPort.className = 'srv-port-cell';
    if (item.actualPort) {
      tdPort.textContent = `:${item.actualPort}`;
    } else if (item.configuredPort) {
      tdPort.textContent = `:${item.configuredPort} (配置)`;
    } else {
      tdPort.textContent = '-';
    }
    if (item.url) tdPort.title = item.url;

    const tdSummary = document.createElement('td');
    tdSummary.className = 'srv-error-cell';
    if (item.error) {
      tdSummary.classList.add('is-error');
      tdSummary.textContent = item.error;
      tdSummary.title = item.error;
    } else if (item.pid) {
      tdSummary.textContent = `PID ${item.pid}`;
    } else {
      tdSummary.textContent = '-';
    }

    const metaTags = document.createElement('div');
    metaTags.className = 'srv-meta-tags';
    const rc = item.config?.readyCheck;
    if (rc && typeof rc === 'object') {
      const rcChip = document.createElement('span');
      rcChip.className = 'srv-meta-chip';
      rcChip.textContent = rc.type === 'http'
        ? `就绪探测 HTTP ${rc.path || '/'}`
        : `就绪探测 日志${rc.pattern ? `(${rc.pattern})` : ''}`;
      metaTags.appendChild(rcChip);
    }
    const ar = item.config?.autoRestart;
    if (ar && ar.enabled) {
      const arChip = document.createElement('span');
      arChip.className = 'srv-meta-chip';
      const retries = Number(item.autoRestartCount || 0);
      const maxR = Number(ar.maxRetries || 0);
      arChip.textContent = `自动重启 ${retries}/${maxR}`;
      metaTags.appendChild(arChip);
    }
    if (item.portOwner && item.portOwner.pid) {
      const poChip = document.createElement('span');
      poChip.className = 'srv-meta-chip';
      poChip.textContent = `占端口 PID ${item.portOwner.pid} (${item.portOwner.processName || '未知'})`;
      metaTags.appendChild(poChip);
    }
    if (metaTags.children.length > 0) {
      tdSummary.appendChild(metaTags);
    }

    const tdActions = document.createElement('td');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'srv-row-actions';

    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'btn btn-sm';
    btnOpen.textContent = '打开预览';
    btnOpen.disabled = !item.url;
    if (!item.url) btnOpen.title = '暂无可用的本机预览地址';
    btnOpen.addEventListener('click', () => {
      void runDevServerRowAction('openUrl', item, btnOpen);
    });

    const btnLogs = document.createElement('button');
    btnLogs.type = 'button';
    btnLogs.className = 'btn btn-sm';
    btnLogs.textContent = '查看日志';
    btnLogs.addEventListener('click', () => {
      openServerLogsDialog(item);
    });

    const rowBusy = isStoppingAllServers || busyServerKeys.has(item.instanceKey);

    const btnRestart = document.createElement('button');
    btnRestart.type = 'button';
    btnRestart.className = 'btn btn-sm';
    btnRestart.textContent = '重启';
    btnRestart.disabled = rowBusy;
    btnRestart.addEventListener('click', () => {
      void runDevServerRowAction('restart', item, btnRestart);
    });

    const btnStop = document.createElement('button');
    btnStop.type = 'button';
    btnStop.className = 'btn btn-sm btn-danger';
    btnStop.textContent = '停止';
    btnStop.disabled = rowBusy || item.status === 'stopped' || item.status === 'crashed' || item.status === 'stopping';
    btnStop.addEventListener('click', () => {
      void runDevServerRowAction('stop', item, btnStop);
    });

    actionsWrap.append(btnOpen, btnLogs, btnRestart, btnStop);

    const diagPort = item.actualPort || item.configuredPort;
    const hasPortConflictHint = Boolean(
      diagPort &&
      (item.portOwner ||
        item.status === 'crashed' ||
        /端口|EADDRINUSE|占用|port/i.test(item.error || ''))
    );
    if (hasPortConflictHint && diagPort) {
      const btnDiagPort = document.createElement('button');
      btnDiagPort.type = 'button';
      btnDiagPort.className = 'btn btn-sm btn-ghost';
      btnDiagPort.textContent = '排查端口';
      btnDiagPort.setAttribute('data-srv-action', 'diagnose-port');
      btnDiagPort.disabled = rowBusy;
      btnDiagPort.addEventListener('click', () => {
        void diagnoseAndMaybeKillPortOwner(diagPort, item, btnDiagPort);
      });
      actionsWrap.appendChild(btnDiagPort);
    }

    tdActions.appendChild(actionsWrap);

    tr.append(thWs, tdName, tdStatus, tdPort, tdSummary, tdActions);
    tbody.appendChild(tr);
  }
}

async function diagnoseAndMaybeKillPortOwner(
  port: number,
  item: ServerRuntimeState,
  triggerBtn: HTMLButtonElement
) {
  const prevDisabled = triggerBtn.disabled;
  triggerBtn.disabled = true;
  setStatus(`正在诊断端口 :${port} 占用进程…`);
  try {
    const rawRes = (await options.callHost('servers.findPortOwner', { port })) as
      | PortOwnerLookupResponse
      | PortOwnerInfo
      | null;
    if (disposed) return;
    const owner = rawRes && typeof rawRes === 'object' && 'owner' in rawRes
      ? rawRes.owner
      : (rawRes as PortOwnerInfo | null);
    if (!owner || !owner.pid) {
      setStatus(`端口 :${port} 当前未检测到活跃监听进程，可直接尝试重启`);
      return;
    }
    triggerBtn.disabled = prevDisabled;
    const cmdText = owner.commandLine || owner.commandSummary || '';
    const cmdSummary = cmdText ? `\n命令行摘要：${cmdText}` : '';
    const msg =
      `检测到端口 :${port} 正被进程占用：\n` +
      `PID：${owner.pid}\n` +
      `进程名：${owner.processName || '未知进程'}${cmdSummary}\n\n` +
      `确认终止该占用进程并重新启动「${item.name}」吗？`;
    const ok = await confirmAction(`端口 :${port} 占用确认`, msg, triggerBtn);
    if (disposed || !ok) return;

    triggerBtn.disabled = true;
    setStatus(`正在清理端口 :${port} 占用进程 PID ${owner.pid}…`);
    const killRes: any = await options.callHost('servers.killPortOwner', {
      port,
      pid: owner.pid,
      confirmPid: owner.pid,
      workspaceRoot: item.workspaceRoot,
      name: item.name,
      retryStart: true
    });
    if (disposed) return;
    if (killRes && killRes.ok === false) {
      setStatus(`清理或重启失败：${killRes.error || '请重试'}`, true);
    } else {
      setStatus(`已清理占用进程 PID ${owner.pid} 并重试启动 ${item.name}`);
    }
    await refreshDevServersStatus({ silent: true });
  } catch (err: any) {
    if (!disposed) {
      setStatus(`端口诊断失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    if (!disposed) {
      triggerBtn.disabled = prevDisabled;
    }
  }
}

function renderDevServerGroupsSection() {
  const section = shadowRoot.getElementById('ds-groups-section');
  const grid = shadowRoot.getElementById('ds-groups-grid');
  const summaryEl = shadowRoot.getElementById('ds-groups-summary');
  if (!section || !grid || !summaryEl) return;

  grid.textContent = '';
  if (currentDevServerGroups.length === 0) {
    section.setAttribute('hidden', '');
    summaryEl.textContent = '共 0 组';
    return;
  }

  section.removeAttribute('hidden');
  summaryEl.textContent = `共 ${currentDevServerGroups.length} 组`;

  for (const grp of currentDevServerGroups) {
    const groupKey = `${grp.workspaceRoot}::${grp.name}`;
    const card = document.createElement('div');
    card.className = 'ds-group-card';

    const head = document.createElement('div');
    head.className = 'ds-group-head';
    const title = document.createElement('span');
    title.className = 'ds-group-title';
    title.textContent = grp.name;
    const wsBadge = document.createElement('span');
    wsBadge.className = 'srv-source-tag';
    wsBadge.textContent = `${grp.workspaceName || grp.workspaceRoot} · ${grp.source === 'private' ? '私密' : 'launch.json'}`;
    head.append(title, wsBadge);

    const membersWrap = document.createElement('div');
    membersWrap.className = 'ds-group-members';
    for (const memberName of grp.members) {
      const chip = document.createElement('span');
      chip.className = 'srv-meta-chip';
      chip.textContent = memberName;
      membersWrap.appendChild(chip);
    }

    const actions = document.createElement('div');
    actions.className = 'ds-group-actions';
    const busy = busyGroupKeys.has(groupKey);

    const btnStartGrp = document.createElement('button');
    btnStartGrp.type = 'button';
    btnStartGrp.className = 'btn btn-sm btn-accent';
    btnStartGrp.textContent = '启动组';
    btnStartGrp.setAttribute('data-group-action', 'start');
    btnStartGrp.disabled = busy;
    btnStartGrp.addEventListener('click', () => {
      void runDevServerGroupAction('start', grp);
    });

    const btnStopGrp = document.createElement('button');
    btnStopGrp.type = 'button';
    btnStopGrp.className = 'btn btn-sm btn-danger';
    btnStopGrp.textContent = '停止组';
    btnStopGrp.setAttribute('data-group-action', 'stop');
    btnStopGrp.disabled = busy;
    btnStopGrp.addEventListener('click', () => {
      void runDevServerGroupAction('stop', grp);
    });

    actions.append(btnStartGrp, btnStopGrp);
    card.append(head, membersWrap, actions);
    grid.appendChild(card);
  }
}

async function runDevServerGroupAction(action: 'start' | 'stop', grp: DevServerGroupCardModel) {
  const key = `${grp.workspaceRoot}::${grp.name}`;
  busyGroupKeys.add(key);
  renderDevServerGroupsSection();
  const method = action === 'start' ? 'servers.startGroup' : 'servers.stopGroup';
  const verb = action === 'start' ? '启动' : '停止';
  setStatus(`正在${verb}服务组「${grp.name}」…`);
  try {
    const res = (await options.callHost(method, {
      workspaceRoot: grp.workspaceRoot,
      group: grp.name
    })) as DevServerGroupStartResult | any;
    if (disposed) return;
    if (action === 'start' && res && res.ok === false && res.failed) {
      setStatus(`服务组「${grp.name}」在 ${res.failed.name} 失败：${res.failed.error}`, true);
    } else {
      setStatus(`已${verb}服务组「${grp.name}」`);
    }
    await refreshDevServersStatus({ silent: true });
  } catch (err: any) {
    if (!disposed) {
      setStatus(`${verb}服务组失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    busyGroupKeys.delete(key);
    if (!disposed) renderDevServerGroupsSection();
  }
}

function extractGroupSourceName(rawSrc: unknown): string {
  if (typeof rawSrc === 'string') {
    return rawSrc.trim() || 'launch.json';
  }
  if (rawSrc && typeof rawSrc === 'object' && typeof (rawSrc as any).source === 'string') {
    return (rawSrc as any).source.trim() || 'launch.json';
  }
  return 'launch.json';
}

function collectGroupsFromPayload(st: DevServersStatusPayload): DevServerGroupCardModel[] {
  const out: DevServerGroupCardModel[] = [];
  const rawList = Array.isArray((st as any)?.groups) ? (st as any).groups : [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string') continue;
    out.push({
      workspaceRoot: String(item.workspaceRoot || ''),
      workspaceName: String(item.workspaceName || item.workspaceRoot || ''),
      name: item.name,
      members: Array.isArray(item.members) ? item.members.map(String) : [],
      source: extractGroupSourceName(item.source)
    });
  }
  return out;
}

async function syncWorkspaceGroups(runningList: ServerRuntimeState[]) {
  const rootsMap = new Map<string, string>();
  for (const item of runningList) {
    if (item.workspaceRoot && !rootsMap.has(item.workspaceRoot)) {
      rootsMap.set(item.workspaceRoot, item.workspaceName || item.workspaceRoot);
    }
  }
  for (const ws of lastEvolutionSummary?.observedWorkspaces || []) {
    if (ws.workspaceRoot && !rootsMap.has(ws.workspaceRoot)) {
      rootsMap.set(ws.workspaceRoot, ws.name || ws.workspaceRoot);
    }
  }
  if (rootsMap.size === 0) return;

  const seq = ++devServerGroupsSeq;
  const collected: DevServerGroupCardModel[] = [];
  for (const [wsRoot, wsName] of rootsMap.entries()) {
    try {
      const res: any = await options.callHost('servers.list', {
        workspaceRoot: wsRoot,
        includeDetected: false
      });
      if (disposed || seq !== devServerGroupsSeq) return;
      const groupsObj = res?.groups;
      const groupSources = res?.groupSources || {};
      if (groupsObj && typeof groupsObj === 'object') {
        for (const [gName, members] of Object.entries(groupsObj)) {
          if (Array.isArray(members) && members.length > 0) {
            collected.push({
              workspaceRoot: wsRoot,
              workspaceName: wsName,
              name: gName,
              members: members.map(String),
              source: extractGroupSourceName(groupSources[gName])
            });
          }
        }
      }
    } catch {
      // Fail-Open：单工作区服务组查询失败忽略
    }
  }
  if (!disposed && seq === devServerGroupsSeq) {
    currentDevServerGroups = collected;
    renderDevServerGroupsSection();
  }
}

function updateCdpAlertBanner(sidecarReady: boolean, cdp: DevServersHealth['cdp'] | undefined, noteText: string) {
  const alertEl = shadowRoot.getElementById('ds-cdp-alert');
  const descEl = shadowRoot.getElementById('ds-cdp-alert-desc');
  if (!alertEl || !descEl) return;
  if (sidecarReady && cdp?.connected) {
    alertEl.setAttribute('hidden', '');
    return;
  }
  alertEl.removeAttribute('hidden');
  descEl.textContent = noteText || '右侧会话概览面板暂未挂载；仍可在此直接管理跨工作区开发服务。';
}

function renderDevServersStatus(st: DevServersStatusPayload) {
  const sidecarBadge = $('ds-sidecar-badge');
  const cdpBadge = $('ds-cdp-badge');
  const noteEl = $('ds-cdp-note');
  const list = Array.isArray(st.running) ? st.running : [];
  const activeCount = list.filter((item) => ACTIVE_SERVER_STATUSES.has(item.status)).length;
  const badgeCount = typeof st.health?.runningCount === 'number' ? st.health.runningCount : activeCount;

  $('servers-count-badge').textContent = String(badgeCount);
  const devCountBadge = shadowRoot.getElementById('services-dev-count-badge');
  if (devCountBadge) {
    devCountBadge.className = activeCount > 0 ? 'status-pill is-ok' : 'status-pill is-muted';
    devCountBadge.textContent = `${activeCount} 项活跃`;
  }

  if (st.sidecarReady && st.health) {
    sidecarBadge.className = 'status-pill is-ok';
    sidecarBadge.textContent = `运行中 · PID ${st.health.pid} · v${st.health.version}`;
  } else {
    sidecarBadge.className = 'status-pill is-warn';
    sidecarBadge.textContent = '未启动';
  }

  const cdp = st.health?.cdp;
  const launcher = st.health?.launcher;
  const patchedCount = getPatchedLauncherCount(launcher);

  let cdpNote = '';
  if (!st.sidecarReady || !st.health) {
    cdpBadge.className = 'status-pill is-muted';
    cdpBadge.textContent = '未检测到调试端口';
    cdpNote = st.sidecarError || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';
  } else if (cdp?.connected) {
    const winCount = Number(cdp.attachedWindows || 0);
    cdpBadge.className = 'status-pill is-ok';
    cdpBadge.textContent = `已连接 ${winCount} 个窗口`;
    cdpNote = `已挂载至会话概览与三 Tab 视图（已修补启动入口 ${patchedCount} 处）。`;
  } else {
    cdpBadge.className = 'status-pill is-warn';
    cdpBadge.textContent = '未检测到调试端口';
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      cdpNote = `自动重启已被安全策略暂时拦截（至 ${formatTime(launcher.blockedUntil)}），请复制下方手动启动命令执行。`;
    } else if (cdp?.lastError) {
      cdpNote = `未检测到调试端口：${cdp.lastError}`;
    } else if (patchedCount > 0) {
      cdpNote = `已修补 ${patchedCount} 处启动快捷方式，重启 Antigravity 后自动生效。`;
    } else {
      cdpNote = '未检测到调试端口；可在「后台服务」页修补启动入口并重启，或直接在开发服务器页管理服务。';
    }
  }
  noteEl.textContent = cdpNote;
  updateCdpAlertBanner(Boolean(st.sidecarReady), cdp, cdpNote);

  if (st.manualCommand) {
    ($('ds-manual-cmd-input') as HTMLInputElement).value = st.manualCommand;
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      $('ds-manual-cmd-wrap').removeAttribute('hidden');
    }
  }

  $('ds-running-summary').textContent = st.sidecarReady
    ? `共 ${list.length} 项 · ${activeCount} 项活跃`
    : 'Sidecar 未就绪';
  ($('btn-ds-stop-all') as HTMLButtonElement).disabled = isStoppingAllServers || !st.sidecarReady || activeCount === 0;
  renderDevServersTableRows(list, Boolean(st.sidecarReady));

  const inlineGroups = collectGroupsFromPayload(st);
  if (inlineGroups.length > 0) {
    currentDevServerGroups = inlineGroups;
    renderDevServerGroupsSection();
  } else {
    renderDevServerGroupsSection();
    if (st.sidecarReady && isAppConnected) {
      void syncWorkspaceGroups(list);
    }
  }
}

function formatIntervalLabel(intervalMs: number): string {
  const sec = Math.round((Number(intervalMs) || 0) / 1000);
  if (sec <= 0) return '-';
  if (sec < 60) return `每 ${sec} 秒`;
  const min = Math.round(sec / 60);
  if (min < 60) return `每 ${min} 分钟`;
  const hr = Math.round(min / 60);
  return `每 ${hr} 小时`;
}

function formatUptimeLabel(uptimeMs: number): string {
  const sec = Math.floor((Number(uptimeMs) || 0) / 1000);
  if (sec <= 0) return '刚启动';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `已运行 ${days} 天 ${hours} 小时`;
  if (hours > 0) return `已运行 ${hours} 小时 ${mins} 分钟`;
  if (mins > 0) return `已运行 ${mins} 分钟`;
  return `已运行 ${sec} 秒`;
}

function formatBytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const TASK_STATUS_META: Record<string, { label: string; tone: string }> = {
  ok: { label: '正常', tone: 'is-ok' },
  running: { label: '执行中', tone: 'is-warn' },
  idle: { label: '待命', tone: 'is-muted' },
  disabled: { label: '已停用', tone: 'is-muted' },
  stopped: { label: '已停止', tone: 'is-muted' },
  error: { label: '异常', tone: 'is-danger' }
};

function renderRuntimeHealth(health: RuntimeHealthPayload) {
  lastRuntimeHealth = health;
  const dotEl = shadowRoot.getElementById('services-health-dot');
  if (dotEl) {
    dotEl.className = health.overallStatus === 'ok'
      ? 'nav-health-dot is-ok'
      : (health.overallStatus === 'warn' ? 'nav-health-dot is-danger' : 'nav-health-dot is-warn');
  }

  const uptimeEl = shadowRoot.getElementById('services-uptime-meta');
  if (uptimeEl) {
    uptimeEl.textContent = `${formatUptimeLabel(health.sidecar?.uptimeMs || 0)} · 检查于 ${formatTime(health.checkedAt)}`;
  }

  const sidecarBadge = shadowRoot.getElementById('ds-sidecar-badge');
  if (sidecarBadge && health.sidecar) {
    sidecarBadge.className = 'status-pill is-ok';
    sidecarBadge.textContent = `运行中 · PID ${health.sidecar.pid} · v${health.sidecar.version}`;
  }

  const devCountBadge = shadowRoot.getElementById('services-dev-count-badge');
  if (devCountBadge && health.sidecar) {
    const runningN = Number(health.sidecar.runningServersCount || 0);
    devCountBadge.className = runningN > 0 ? 'status-pill is-ok' : 'status-pill is-muted';
    devCountBadge.textContent = `${runningN} 项活跃`;
    $('servers-count-badge').textContent = String(runningN);
  }

  const cdpBadge = shadowRoot.getElementById('ds-cdp-badge');
  const noteEl = shadowRoot.getElementById('ds-cdp-note');
  const cdp = health.cdp;
  const launcher = health.launcher || undefined;
  const patchedCount = getPatchedLauncherCount(launcher);
  let cdpNote = '';
  if (cdp?.connected) {
    if (cdpBadge) {
      cdpBadge.className = 'status-pill is-ok';
      cdpBadge.textContent = `已连接 ${Number(cdp.attachedWindows || 0)} 个窗口`;
    }
    cdpNote = `已挂载至会话概览与三 Tab 视图（已修补启动入口 ${patchedCount} 处）。`;
  } else {
    if (cdpBadge) {
      cdpBadge.className = 'status-pill is-warn';
      cdpBadge.textContent = '未检测到调试端口';
    }
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      cdpNote = `自动重启已被安全策略暂时拦截（至 ${formatTime(launcher.blockedUntil)}），请复制下方手动启动命令执行。`;
    } else if (cdp?.lastError) {
      cdpNote = `未检测到调试端口：${cdp.lastError}`;
    } else if (patchedCount > 0) {
      cdpNote = `已修补 ${patchedCount} 处启动快捷方式，重启 Antigravity 后自动生效。`;
    } else {
      cdpNote = '未检测到调试端口；可点击上方按钮修补并重启，或在开发服务器页直接管理本地服务。';
    }
  }
  if (noteEl) noteEl.textContent = cdpNote;
  updateCdpAlertBanner(true, cdp, cdpNote);

  if (health.manualCommand) {
    ($('ds-manual-cmd-input') as HTMLInputElement).value = health.manualCommand;
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      $('ds-manual-cmd-wrap').removeAttribute('hidden');
    }
  }

  const tasks = Array.isArray(health.tasks) ? health.tasks : [];
  const okCount = tasks.filter((t) => t.status === 'ok' || t.status === 'idle' || t.status === 'running').length;
  const errCount = tasks.filter((t) => t.status === 'error').length;
  const summaryEl = shadowRoot.getElementById('services-tasks-summary');
  if (summaryEl) {
    summaryEl.textContent = errCount > 0
      ? `共 ${tasks.length} 项 · ${errCount} 项异常`
      : `共 ${tasks.length} 项 · ${okCount} 项就绪`;
  }

  const tbody = shadowRoot.getElementById('services-tasks-tbody');
  if (!tbody) return;
  tbody.textContent = '';

  if (tasks.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = '暂无后台自动任务信息';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const task of tasks) {
    const tr = document.createElement('tr');

    const thName = document.createElement('th');
    thName.scope = 'row';
    const nameMain = document.createElement('div');
    nameMain.className = 'qh-cell-main';
    nameMain.textContent = task.name;
    const nameSub = document.createElement('div');
    nameSub.className = 'qh-cell-sub';
    nameSub.textContent = task.description;
    thName.append(nameMain, nameSub);

    const tdStatus = document.createElement('td');
    const meta = TASK_STATUS_META[task.status] || { label: task.status, tone: 'is-muted' };
    const badge = document.createElement('span');
    badge.className = `srv-status-badge ${meta.tone}`;
    const dot = document.createElement('span');
    dot.className = 'srv-dot';
    dot.setAttribute('aria-hidden', 'true');
    badge.append(dot, document.createTextNode(meta.label));
    tdStatus.appendChild(badge);

    const tdInterval = document.createElement('td');
    tdInterval.textContent = formatIntervalLabel(task.intervalMs);

    const tdLast = document.createElement('td');
    tdLast.textContent = task.lastRunAt > 0 ? formatTime(task.lastRunAt) : '尚未执行';

    const tdSummary = document.createElement('td');
    tdSummary.className = task.error ? 'srv-error-cell is-error' : 'srv-error-cell';
    tdSummary.textContent = task.error || task.summary || '-';
    if (task.error || task.summary) {
      tdSummary.title = task.error || task.summary;
    }

    const tdAction = document.createElement('td');
    const isBusy = busyServiceTasks.has(task.id);
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'btn btn-sm';
    runBtn.setAttribute('data-service-task', task.id);
    runBtn.textContent = isBusy ? '执行中…' : '立即执行';
    runBtn.disabled = isBusy || !task.canTrigger;
    runBtn.addEventListener('click', () => {
      void runServiceTask(task.id, task.name);
    });
    tdAction.appendChild(runBtn);

    tr.append(thName, tdStatus, tdInterval, tdLast, tdSummary, tdAction);
    tbody.appendChild(tr);
  }
}

function renderRuntimeHealthErrorFallback(msg: string) {
  const uptimeEl = shadowRoot.getElementById('services-uptime-meta');
  if (uptimeEl) uptimeEl.textContent = '读取失败';
  const sidecarBadge = shadowRoot.getElementById('ds-sidecar-badge');
  if (sidecarBadge) {
    sidecarBadge.className = 'status-pill is-danger';
    sidecarBadge.textContent = '状态异常';
  }
  const cdpBadge = shadowRoot.getElementById('ds-cdp-badge');
  if (cdpBadge) {
    cdpBadge.className = 'status-pill is-muted';
    cdpBadge.textContent = '未知';
  }
  const noteEl = shadowRoot.getElementById('ds-cdp-note');
  if (noteEl) noteEl.textContent = `读取后台服务状态失败：${msg}`;
  const summaryEl = shadowRoot.getElementById('services-tasks-summary');
  if (summaryEl) summaryEl.textContent = '读取失败';
  const tbody = shadowRoot.getElementById('services-tasks-tbody');
  if (tbody) {
    tbody.textContent = '';
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = `读取后台常驻任务状态失败：${msg}（请点击右上角「刷新状态」重试）`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

async function refreshRuntimeHealth(opts: { silent?: boolean } = {}) {
  if (disposed || !isAppConnected) return;
  if (opts.silent && runtimeHealthInFlightCount > 0) return;
  const reqSeq = ++runtimeHealthSeq;
  runtimeHealthInFlightCount += 1;
  if (!opts.silent) setStatus('正在刷新后台服务状态…');
  try {
    const res = await callAppTool('tg_get_runtime_health', {});
    if (disposed || reqSeq !== runtimeHealthSeq) return;
    const sc = res?.structuredContent as RuntimeHealthPayload | undefined;
    if (!sc || !Array.isArray(sc.tasks)) {
      const msg = '未获取到后台任务健康快照';
      const dotEl = shadowRoot.getElementById('services-health-dot');
      if (dotEl) dotEl.className = 'nav-health-dot is-danger';
      if (!lastRuntimeHealth) {
        renderRuntimeHealthErrorFallback(msg);
      }
      if (!opts.silent) setStatus(msg, true);
      return;
    }
    renderRuntimeHealth(sc);
    if (!opts.silent) setStatus('已刷新后台服务状态');
  } catch (err: any) {
    if (disposed || reqSeq !== runtimeHealthSeq) return;
    const msg = err?.message || '连接异常';
    const dotEl = shadowRoot.getElementById('services-health-dot');
    if (dotEl) dotEl.className = 'nav-health-dot is-danger';
    if (!lastRuntimeHealth) {
      renderRuntimeHealthErrorFallback(msg);
    }
    if (!opts.silent) setStatus(`读取后台服务状态失败：${msg}`, true);
  } finally {
    runtimeHealthInFlightCount = Math.max(0, runtimeHealthInFlightCount - 1);
  }
}

async function runServiceTask(taskId: ServiceTaskItem['id'], taskName: string) {
  if (disposed || busyServiceTasks.has(taskId)) return;
  busyServiceTasks.add(taskId);
  if (lastRuntimeHealth) {
    renderRuntimeHealth(lastRuntimeHealth);
  }
  setStatus(`正在执行「${taskName}」…`);
  try {
    const res = await callAppTool('tg_run_service_task', { taskId });
    if (disposed) return;
    const sc = (res?.structuredContent || {}) as any;
    if (sc.runtimeHealth && Array.isArray(sc.runtimeHealth.tasks)) {
      runtimeHealthSeq += 1;
      lastRuntimeHealth = sc.runtimeHealth;
    }
    const slice = sc.panelStateSlice || {};
    if (slice.quota !== undefined) renderQuota(slice.quota);
    if (slice.quotaHistory && typeof slice.quotaHistory === 'object') {
      renderQuotaHistory(slice.quotaHistory, { fromLiveUpdate: true });
    }
    if (slice.pricingInfo && typeof slice.pricingInfo === 'object') {
      currentPricingInfo = slice.pricingInfo;
      renderPricingStatus();
    }
    if (slice.cacheStats && typeof slice.cacheStats === 'object') {
      currentCacheStats = slice.cacheStats;
      renderCacheStatsTile();
    }
    if (slice.updateState) {
      renderUpdateState(slice.updateState);
    }
    if (taskId === 'contextLedger') {
      notifyInsightsUpdated();
    }
    if (sc.ok === false) {
      const reasonText = sc.detail?.reason ? `（${sc.detail.reason}）` : '';
      setStatus(`「${taskName}」未命中或执行受限${reasonText}`, true);
    } else {
      setStatus(`已完成「${taskName}」`);
    }
  } catch (err: any) {
    if (!disposed) {
      setStatus(`执行「${taskName}」失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    busyServiceTasks.delete(taskId);
    if (!disposed && lastRuntimeHealth) {
      renderRuntimeHealth(lastRuntimeHealth);
    }
  }
}

function openDocPreviewDialog(title: string, meta: string, content: string) {
  const dlg = $('doc-preview-dialog') as HTMLDialogElement;
  const bodyEl = $('doc-preview-body');
  activeDocPreviewContent = content || '';
  $('doc-preview-title').textContent = title;
  $('doc-preview-meta').textContent = meta;
  $('doc-preview-status').textContent = '';
  $('doc-preview-status').classList.remove('is-error');
  bodyEl.textContent = content || '（文件为空或暂不可读取）';
  bodyEl.scrollTop = 0;
  openModalDialogWithFocusReturn(dlg);
}

function closeDocPreviewDialog() {
  const dlg = $('doc-preview-dialog') as HTMLDialogElement;
  if (dlg.open) dlg.close();
}

function renderCapabilities(cap: CapabilitiesSnapshot, opts: { preserveDirty?: boolean } = {}) {
  lastCapabilities = cap;
  if (!opts.preserveDirty) {
    capabilitiesDirty = false;
  }

  const flagsEl = shadowRoot.getElementById('cap-guard-flags');
  if (flagsEl && cap.guardSummary) {
    const g = cap.guardSummary;
    if (!g.globalEnabled) {
      flagsEl.textContent = '全局总开关已关闭（所有钩子与配表注入当前放行）';
    } else if (!g.quotaGuardEnabled) {
      flagsEl.textContent = '额度守卫模块已关闭';
    } else {
      const parts = [
        g.quotaEnabled ? `5h 强收尾 ${g.singleSession5hPct}% / 软冻结 ${g.swarm5hSoftPct}%` : '低配额收尾关闭',
        g.blockThirdPartyPool ? '禁切 3P' : '允许 3P',
        g.coldStartBreakerEnabled ? `冷启动闸 ${g.coldStartMinCtxK}K/${g.coldStartIdleMinutes}m` : '冷启动闸关闭',
        g.autoReviewLoopEnabled ? `审改 LOOP 开启（升级线 ${g.escalationRetryLimit} 轮）` : '审改 LOOP 关闭'
      ];
      if (typeof g.liveVerificationEnabled === 'boolean') {
        parts.push(
          g.liveVerificationEnabled
            ? (g.liveVerifyStopGateEnabled !== false ? '实机验证兜底开启' : '实机验证仅引导')
            : '实机验证关闭'
        );
      }
      if (g.uiCraft && typeof g.uiCraft === 'object') {
        const uiCraftLabel = g.uiCraft.mode === 'default'
          ? 'UI Craft 双轨开启'
          : (g.uiCraft.mode === 'audit_only'
            ? 'UI Craft 仅静态扫描'
            : (g.uiCraft.mode === 'inject_only'
              ? 'UI Craft 仅自动唤醒'
              : 'UI Craft 关闭'));
        parts.push(uiCraftLabel);
      }
      if (g.sculta3d && typeof g.sculta3d === 'object') {
        const s3dLabel = g.sculta3d.mode === 'default'
          ? 'Sculta 3D 自触发开启'
          : (g.sculta3d.mode === 'manual_only' ? 'Sculta 3D 仅手动' : 'Sculta 3D 关闭');
        parts.push(s3dLabel);
      }
      if (g.repoHygiene && typeof g.repoHygiene === 'object') {
        const rhLabel = !g.repoHygiene.enabled
          ? '仓库卫生关闭'
          : (g.repoHygiene.commitGateEnabled
            ? (g.repoHygiene.reviewAttachEnabled ? '仓库卫生双轨拦截' : '仓库卫生仅提交门禁')
            : (g.repoHygiene.reviewAttachEnabled ? '仓库卫生仅审查附带' : '仓库卫生待命'));
        parts.push(rhLabel);
      }
      const sfSource = (g as any).safetyFence && typeof (g as any).safetyFence === 'object'
        ? (g as any).safetyFence
        : currentSettings?.modules?.quotaGuard?.safetyFence;
      if (sfSource && typeof sfSource === 'object') {
        const sfEnabled = sfSource.enabled !== false;
        const sfMax = Number.isFinite(Number(sfSource.maxForceAskPerTurn)) ? Number(sfSource.maxForceAskPerTurn) : 1;
        parts.push(sfEnabled ? `事中安全围栏开启（确认上限 ${sfMax}/轮）` : '事中安全围栏关闭');
      }
      flagsEl.textContent = parts.join(' · ');
    }
  }

  const rolesGrid = shadowRoot.getElementById('cap-roles-grid');
  if (rolesGrid) {
    rolesGrid.textContent = '';
    for (const role of cap.roles || []) {
      const chip = document.createElement('div');
      chip.className = 'cap-role-chip';
      const label = document.createElement('span');
      label.className = 'cap-role-label';
      label.textContent = role.label;
      const model = document.createElement('span');
      model.className = 'cap-role-model';
      model.textContent = role.modelLabel || role.modelId || '-';
      if (role.modelId) model.title = role.modelId;
      chip.append(label, model);
      rolesGrid.appendChild(chip);
    }
  }

  const promptPre = shadowRoot.getElementById('cap-prompt-preview');
  if (promptPre) {
    promptPre.textContent = cap.injectedPromptPreview || '暂无注入配置表';
  }

  // 渲染日常代码审查门禁观测
  const drSummaryEl = shadowRoot.getElementById('cap-dr-stats-summary');
  const drGridEl = shadowRoot.getElementById('cap-dr-stats-grid');
  const drStats = cap.dailyReviewStats;
  if (drSummaryEl) {
    const minFiles = cap.guardSummary?.dailyReviewMinFiles ?? 3;
    const minLines = cap.guardSummary?.dailyReviewMinLines ?? 60;
    const r = drStats?.reconciliation;
    const start = drStats?.startedAt || r?.startedAt;
    const text = [`阈值 >= ${minFiles} 文件或 >= ${minLines} 行`];
    if (!drStats || drStats.unavailable) {
      text.push('暂无可读累计，不能从滚动明细推算');
    } else {
      text.push(start ? `统计起点 ${new Date(start).toLocaleString('zh-CN', { hour12: false })}` : '统计起点未知');
      if (drStats.totalEvaluated) {
        const passRate = Math.round((drStats.totalPassed / drStats.totalEvaluated) * 100);
        text.push(`累计 ${drStats.totalEvaluated} 次判定（合规放行占比 ${passRate}%），实际拦截 ${drStats.totalIntercepted} 次`);
      } else text.push('暂无累计判定样本');
    }
    if (!r) text.push('无同窗凭据，改动批次未知');
    else if (r.status === 'busy') text.push('正在记账，暂不对比');
    else {
      if (r.attempts > r.missingAnchor) {
        const from = r.startMs ? `${formatShortDateTime(r.startMs)} 起` : '保留窗内';
        const versions = r.versions?.length ? `（${r.versions.map(v => `v${v}`).join('、')}）` : '';
        text.push(`${from}${versions}有批次凭据的拦截 ${r.attempts - r.missingAnchor} 次，涉及 ${r.batches} 批改动`);
      } else text.push('无同窗批次凭据');
      if (r.status === 'matched') text.push(`同窗逐笔一致 ${r.matched} 次`);
      else if (r.status !== 'unavailable' || r.eventsOnly) {
        text.push(`同窗核实 ${r.matched} 次，仅累计 ${r.statsOnly}、仅明细 ${r.eventsOnly}、不符 ${r.mismatched}、重复 ${r.duplicate}`);
      }
      if (r.writeFailures) text.push(`审计写入未确认 ${r.writeFailures} 次`);
      if (r.truncated) text.push(`明细最多 ${r.limit} 条，跨窗不比`);
      if (r.legacy) text.push(`累计中 ${r.legacy} 次缺逐笔凭据`);
      if (r.unverified) text.push(`缺证 ${r.unverified} 条`);
      if (r.beforeStart) text.push(`起算前 ${r.beforeStart} 条不计`);
      if (r.beforeTracking) text.push(`凭据起点前另有 ${r.beforeTracking} 条明细，无法对账`);
      if (r.unsignedCommit || r.unsignedStop) text.push(`无批次标识的明细：提交 ${r.unsignedCommit}、收尾 ${r.unsignedStop}`);
      if (r.silent) text.push(`静默探测 ${r.silent} 次不计`);
      const g = r.groups;
      if (r.matched && g) text.push(`核实批次：主会话 ${g.main}、子会话 ${g.child}、接力 ${g.relay}、提炼 ${g.evolution}、轨迹不足 ${g.missing}`);
    }
    drSummaryEl.textContent = text.join(' · ');
  }
  if (drGridEl) {
    drGridEl.textContent = '';
    const metrics: Array<{ label: string; value: number; tone?: string; hint: string }> = [
      { label: '提交前拦截', value: drStats?.interceptedCommit ?? 0, tone: (drStats?.interceptedCommit ?? 0) > 0 ? 'warn' : 'muted', hint: 'PreToolUse git commit 拦截次数' },
      { label: '收尾兜底拦截', value: drStats?.interceptedStop ?? 0, tone: (drStats?.interceptedStop ?? 0) > 0 ? 'warn' : 'muted', hint: 'Stop 门禁提醒补审次数' },
      { label: '审后合规通过', value: drStats?.passedReviewed ?? 0, tone: (drStats?.passedReviewed ?? 0) > 0 ? 'ok' : 'muted', hint: '已完成独立盲审并一次放行' },
      { label: '定向小修放行', value: drStats?.passedTargetedFix ?? 0, tone: 'muted', hint: '审后对已审文件小改免循环放行' },
      { label: '#skip-review 跳过', value: drStats?.skippedByTag ?? 0, tone: 'muted', hint: '通过逃生口显式跳过审查次数' },
      { label: '达上限 Fail-Open', value: drStats?.failOpenCapped ?? 0, tone: (drStats?.failOpenCapped ?? 0) > 0 ? 'warn' : 'muted', hint: '同批次超过最大拦截次数自动放行' }
    ];
    for (const m of metrics) {
      const tile = document.createElement('div');
      tile.className = 'cap-metric-tile';
      tile.title = m.hint;
      const lbl = document.createElement('span');
      lbl.className = 'cap-metric-label';
      lbl.textContent = m.label;
      const val = document.createElement('span');
      val.className = `cap-metric-value${m.tone === 'ok' ? ' is-ok' : (m.tone === 'warn' ? ' is-warn' : '')}`;
      val.textContent = !drStats || drStats.unavailable ? '—' : formatExactInt(m.value);
      tile.append(lbl, val);
      drGridEl.appendChild(tile);
    }
  }

  // 渲染 Sculta 3D 引导注入观测
  const scultaSummaryEl = shadowRoot.getElementById('cap-sculta-stats-summary');
  const scultaGridEl = shadowRoot.getElementById('cap-sculta-stats-grid');
  const scultaStats = cap.scultaInjectStats;
  const scultaTotal = scultaStats?.totalInjects ?? 0;
  const scultaEdited = scultaStats?.editedCount ?? 0;
  const scultaNoEdit = scultaStats?.noEditCount ?? 0;
  const scultaPending = scultaStats?.pendingCount ?? 0;
  const scultaRate =
    typeof scultaStats?.adoptionRatePct === 'number' && Number.isFinite(scultaStats.adoptionRatePct)
      ? `${scultaStats.adoptionRatePct.toFixed(1)}%`
      : '-';
  const scultaLastAt =
    scultaStats?.lastInjectAt && Number.isFinite(scultaStats.lastInjectAt) && scultaStats.lastInjectAt > 0
      ? formatShortDateTime(scultaStats.lastInjectAt)
      : '-';
  if (scultaSummaryEl) {
    const modeLabel = cap.guardSummary?.sculta3d
      ? (cap.guardSummary.sculta3d.mode === 'default'
        ? '自触发开启'
        : (cap.guardSummary.sculta3d.mode === 'manual_only' ? '仅手动触发' : '已关闭'))
      : '观测中';
    if (scultaTotal === 0) {
      scultaSummaryEl.textContent = `当前策略：${modeLabel} · 暂无 Sculta 3D 注入样本`;
    } else {
      scultaSummaryEl.textContent = `当前策略：${modeLabel} · 累计 ${formatExactInt(scultaTotal)} 次注入（编辑采纳率 ${scultaRate}）`;
    }
  }
  if (scultaGridEl) {
    scultaGridEl.textContent = '';
    const scultaMetrics: Array<{ label: string; text: string; tone?: 'ok' | 'warn' | 'muted'; hint: string }> = [
      { label: '累计注入', text: formatExactInt(scultaTotal), tone: scultaTotal > 0 ? 'ok' : 'muted', hint: 'Sculta 3D 通道累计注入引导次数' },
      { label: '编辑采纳', text: formatExactInt(scultaEdited), tone: scultaEdited > 0 ? 'ok' : 'muted', hint: '注入后 30 分钟内产生关联编辑的会话数' },
      { label: '30m 未编辑', text: formatExactInt(scultaNoEdit), tone: scultaNoEdit >= 5 ? 'warn' : 'muted', hint: '注入后 30 分钟无编辑（累计 >= 5 次生成校准提案）' },
      { label: '待观察', text: formatExactInt(scultaPending), tone: 'muted', hint: '尚在 30 分钟观察窗口内的注入样本数' },
      {
        label: '编辑采纳率',
        text: scultaRate,
        tone:
          typeof scultaStats?.adoptionRatePct === 'number' && scultaStats.adoptionRatePct >= 50
            ? 'ok'
            : (typeof scultaStats?.adoptionRatePct === 'number' && scultaStats.adoptionRatePct < 20 ? 'warn' : 'muted'),
        hint: '编辑采纳 / (编辑采纳 + 30m 未编辑)'
      },
      { label: '最近注入', text: scultaLastAt, tone: 'muted', hint: '最近一次 Sculta 3D 注入时间戳' }
    ];
    for (const m of scultaMetrics) {
      const tile = document.createElement('div');
      tile.className = 'cap-metric-tile';
      tile.title = m.hint;
      const lbl = document.createElement('span');
      lbl.className = 'cap-metric-label';
      lbl.textContent = m.label;
      const val = document.createElement('span');
      val.className = `cap-metric-value${m.tone === 'ok' ? ' is-ok' : (m.tone === 'warn' ? ' is-warn' : '')}`;
      val.textContent = m.text;
      tile.append(lbl, val);
      scultaGridEl.appendChild(tile);
    }
  }

  // 渲染已启用插件上下文税与冲突体检
  const taxSummaryEl = shadowRoot.getElementById('cap-plugin-tax-summary');
  const taxConflictsEl = shadowRoot.getElementById('cap-plugin-tax-conflicts');
  const taxTbody = shadowRoot.getElementById('cap-plugin-tax-tbody');
  const tax = cap.pluginContextTax;
  if (taxSummaryEl) {
    if (!tax) {
      taxSummaryEl.textContent = '未启用本地插件前缀扫描';
    } else {
      const s = tax.summary;
      const conflictText = s.conflictCount > 0 ? ` · ${s.conflictCount} 项提醒` : ' · 无冲突';
      taxSummaryEl.textContent = `已启用 ${s.totalEnabledPlugins} 个插件 · 常驻规则约 ${formatTokens(s.totalRulesTokens)} / ${formatTokens(s.ruleBudgetTokens || 20000)} (${s.ruleBudgetPct}%) · 静态前缀约 ${formatTokens(s.totalStaticTokens)}${conflictText}`;
    }
  }
  if (taxConflictsEl) {
    taxConflictsEl.textContent = '';
    const conflicts = Array.isArray(tax?.conflicts) ? tax.conflicts : [];
    if (conflicts.length === 0) {
      taxConflictsEl.hidden = true;
    } else {
      taxConflictsEl.hidden = false;
      for (const c of conflicts) {
        const item = document.createElement('div');
        item.className = `cap-conflict-item ${c.severity === 'warn' ? 'is-warn' : 'is-info'}`;
        const badge = document.createElement('span');
        badge.className = c.severity === 'warn' ? 'status-pill is-warn' : 'status-pill is-muted';
        badge.textContent = c.severity === 'warn' ? '冲突预警' : '优化提示';
        const body = document.createElement('div');
        body.className = 'cap-conflict-body';
        const title = document.createElement('strong');
        title.className = 'cap-conflict-title';
        title.textContent = c.title;
        const detail = document.createElement('span');
        detail.className = 'cap-conflict-detail';
        detail.textContent = c.detail;
        body.append(title, detail);
        item.append(badge, body);
        taxConflictsEl.appendChild(item);
      }
    }
  }
  if (taxTbody) {
    taxTbody.textContent = '';
    const pluginList = Array.isArray(tax?.plugins) ? tax.plugins : [];
    if (!tax) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = '当前未挂载本机插件扫描源。';
      tr.appendChild(td);
      taxTbody.appendChild(tr);
    } else if (pluginList.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = '未检测到已启用插件（全局前缀规则约 ' + formatTokens(tax.globalPrefix?.rulesTokens || 0) + ' tokens）。';
      tr.appendChild(td);
      taxTbody.appendChild(tr);
    } else {
      for (const p of pluginList) {
        const tr = document.createElement('tr');

        const tdName = document.createElement('th');
        tdName.scope = 'row';
        const nameWrap = document.createElement('div');
        nameWrap.className = 'cap-item-main';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'cap-item-name';
        nameSpan.textContent = p.version ? `${p.name} v${p.version}` : p.name;
        const scopeSpan = document.createElement('span');
        scopeSpan.className = 'hint';
        scopeSpan.textContent = p.scope === 'workspace' ? '工作区插件' : '全局插件';
        nameWrap.append(nameSpan, scopeSpan);
        tdName.appendChild(nameWrap);

        const tdRules = document.createElement('td');
        tdRules.className = 'num-cell';
        if (p.rulesCount === 0) {
          tdRules.textContent = '无';
        } else {
          const ruleText = `${formatBytesLabel(p.rulesBytes)} (~${formatTokens(p.rulesTokens)})`;
          tdRules.appendChild(document.createTextNode(ruleText));
          if (p.ruleSizeStatus === 'over' || p.ruleSizeStatus === 'warn') {
            const flag = document.createElement('span');
            flag.className = p.ruleSizeStatus === 'over' ? 'status-pill is-warn cap-inline-pill' : 'status-pill is-muted cap-inline-pill';
            flag.textContent = p.ruleSizeStatus === 'over' ? '超24KB' : '近上限';
            tdRules.appendChild(flag);
          }
        }

        const tdSkills = document.createElement('td');
        tdSkills.className = 'num-cell';
        tdSkills.textContent = p.skillsCount > 0 ? `${p.skillsCount} 项 (~${formatTokens(p.skillsTokens)})` : '无';

        const tdMcp = document.createElement('td');
        tdMcp.className = 'num-cell';
        tdMcp.textContent = p.mcpCount > 0 ? `${p.mcpCount} (${p.mcpServers.slice(0, 2).join(', ')})` : '无';

        const tdHooks = document.createElement('td');
        if (!p.hooks?.configured || p.hooks.events.length === 0) {
          tdHooks.textContent = '无';
        } else {
          const hookText = document.createElement('span');
          hookText.className = 'mono-path';
          hookText.textContent = p.hooks.events.join(', ');
          tdHooks.appendChild(hookText);
          if (p.hooks.hasSessionStart) {
            const pill = document.createElement('span');
            pill.className = 'status-pill is-muted cap-inline-pill';
            pill.textContent = '含启动钩子';
            tdHooks.appendChild(pill);
          }
          if (p.hooks.interceptsReadFile) {
            const pill = document.createElement('span');
            pill.className = 'status-pill is-warn cap-inline-pill';
            pill.textContent = '拦read_file';
            tdHooks.appendChild(pill);
          }
        }

        const tdTotal = document.createElement('td');
        tdTotal.className = 'num-cell';
        tdTotal.textContent = `~${formatTokens(p.totalStaticTokens)}`;

        tr.append(tdName, tdRules, tdSkills, tdMcp, tdHooks, tdTotal);
        taxTbody.appendChild(tr);
      }
    }
  }

  const hooksList = shadowRoot.getElementById('cap-hooks-list');
  const hooksSummary = shadowRoot.getElementById('cap-hooks-summary');
  const hooks = Array.isArray(cap.hooks) ? cap.hooks : [];
  const activeHooksCount = hooks.filter((h) => h.active).length;
  if (hooksSummary) hooksSummary.textContent = `${activeHooksCount} / ${hooks.length} 生效`;
  if (hooksList) {
    hooksList.textContent = '';
    for (const h of hooks) {
      const li = document.createElement('li');
      li.className = 'cap-item-row';
      const main = document.createElement('div');
      main.className = 'cap-item-main';
      const name = document.createElement('span');
      name.className = 'cap-item-name';
      name.textContent = h.matcher && h.matcher !== '*' ? `${h.event} (${h.matcher})` : h.event;
      const desc = document.createElement('span');
      desc.className = 'cap-item-desc';
      desc.textContent = h.description || '-';
      main.append(name, desc);

      const badge = document.createElement('span');
      badge.className = h.active ? 'status-pill is-ok' : 'status-pill is-muted';
      badge.textContent = h.active ? '生效中' : (h.configured ? '已暂停' : '未配置');

      li.append(main, badge);
      hooksList.appendChild(li);
    }
  }

  const mcpList = shadowRoot.getElementById('cap-mcp-list');
  const mcpSummary = shadowRoot.getElementById('cap-mcp-summary');
  const mcpTools = Array.isArray(cap.mcp?.tools) ? cap.mcp.tools : [];
  if (mcpSummary) {
    mcpSummary.textContent = cap.mcp?.active ? `${mcpTools.length} 个工具已授权` : '工具调用已禁用';
  }
  if (mcpList) {
    mcpList.textContent = '';
    for (const tool of mcpTools) {
      const li = document.createElement('li');
      li.className = 'cap-item-row';
      const main = document.createElement('div');
      main.className = 'cap-item-main';
      const name = document.createElement('span');
      name.className = 'cap-item-name';
      name.textContent = tool.name;
      const desc = document.createElement('span');
      desc.className = 'cap-item-desc';
      desc.textContent = tool.summary;
      main.append(name, desc);

      const badge = document.createElement('span');
      badge.className = tool.enabled ? 'status-pill is-ok' : 'status-pill is-muted';
      badge.textContent = tool.enabled ? '已授权' : '已禁用';

      li.append(main, badge);
      mcpList.appendChild(li);
    }
  }

  const docsList = shadowRoot.getElementById('cap-docs-list');
  if (docsList) {
    docsList.textContent = '';
    const cards: Array<{ kind: string; title: string; path: string; desc: string; bytes: number; content: string; exists: boolean }> = [];
    if (cap.rules) {
      const headingsText = Array.isArray(cap.rules.headings) && cap.rules.headings.length > 1
        ? `包含章节：${cap.rules.headings.slice(1, 5).join(' · ')}`
        : '天工随插件分发的常驻编排与配额守卫规则文档。';
      cards.push({
        kind: '常驻规则',
        title: cap.rules.title || 'rules/AGENTS.md',
        path: cap.rules.relativePath,
        desc: headingsText,
        bytes: cap.rules.bytes || 0,
        content: cap.rules.content || '',
        exists: cap.rules.exists !== false
      });
    }
    for (const sk of cap.skills || []) {
      cards.push({
        kind: '技能 Skill',
        title: `/${sk.name || sk.id}`,
        path: sk.relativePath,
        desc: sk.description || '天工内置技能',
        bytes: sk.bytes || 0,
        content: sk.content || '',
        exists: true
      });
    }

    if (cards.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = '暂未检测到规则或技能文档。';
      docsList.appendChild(empty);
      return;
    }

    for (const card of cards) {
      const el = document.createElement('article');
      el.className = 'cap-doc-card';

      const head = document.createElement('div');
      head.className = 'cap-doc-head';
      const title = document.createElement('span');
      title.className = 'cap-doc-title';
      title.textContent = card.title;
      const kind = document.createElement('span');
      kind.className = 'cap-doc-kind';
      kind.textContent = card.kind;
      head.append(title, kind);

      const desc = document.createElement('p');
      desc.className = 'cap-doc-desc';
      desc.textContent = card.desc;

      const foot = document.createElement('div');
      foot.className = 'cap-doc-foot';
      const meta = document.createElement('span');
      meta.className = 'hint mono-path';
      meta.textContent = `${card.path} · ${formatBytesLabel(card.bytes)}`;
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'btn btn-sm';
      previewBtn.setAttribute('data-preview-doc', card.path);
      previewBtn.textContent = '查看原文';
      previewBtn.disabled = !card.exists || !card.content;
      previewBtn.addEventListener('click', () => {
        openDocPreviewDialog(
          `${card.kind} · ${card.title}`,
          `${card.path} · ${formatBytesLabel(card.bytes)}（只读预览）`,
          card.content
        );
      });
      foot.append(meta, previewBtn);

      el.append(head, desc, foot);
      docsList.appendChild(el);
    }
  }
}

function renderCapabilitiesErrorFallback(msg: string) {
  const flagsEl = shadowRoot.getElementById('cap-guard-flags');
  if (flagsEl) flagsEl.textContent = '读取失败';
  const promptPre = shadowRoot.getElementById('cap-prompt-preview');
  if (promptPre) promptPre.textContent = `加载生效能力与配表失败：${msg}`;
  const drSummaryEl = shadowRoot.getElementById('cap-dr-stats-summary');
  if (drSummaryEl) drSummaryEl.textContent = '读取失败';
  const scultaSummaryEl = shadowRoot.getElementById('cap-sculta-stats-summary');
  if (scultaSummaryEl) scultaSummaryEl.textContent = '读取失败';
  const taxSummaryEl = shadowRoot.getElementById('cap-plugin-tax-summary');
  if (taxSummaryEl) taxSummaryEl.textContent = '读取失败';
  const taxTbody = shadowRoot.getElementById('cap-plugin-tax-tbody');
  if (taxTbody) {
    taxTbody.textContent = '';
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = `读取插件上下文税失败：${msg}`;
    tr.appendChild(td);
    taxTbody.appendChild(tr);
  }
}

async function refreshCapabilities(opts: { silent?: boolean } = {}) {
  if (disposed || !isAppConnected) return;
  if (currentActiveTab === 'guard' && currentGuardSubtab === 'capabilities') void dragonStatus.refresh(!opts.silent);
  const reqSeq = ++capabilitiesSeq;
  if (!opts.silent) setStatus('正在刷新生效能力清单…');
  try {
    const res = await callAppTool('tg_get_capabilities', { force: !opts.silent });
    if (disposed || reqSeq !== capabilitiesSeq) return;
    const sc = res?.structuredContent as CapabilitiesSnapshot | undefined;
    if (!sc || typeof sc !== 'object' || !Array.isArray(sc.hooks)) {
      capabilitiesDirty = true;
      if (!lastCapabilities) {
        renderCapabilitiesErrorFallback('服务端未返回有效能力清单，请点击「刷新清单」重试');
      }
      if (!opts.silent) setStatus('加载能力清单失败：响应为空', true);
      return;
    }
    renderCapabilities(sc);
    if (!opts.silent) setStatus('已同步生效能力与配表');
  } catch (err: any) {
    if (disposed || reqSeq !== capabilitiesSeq) return;
    capabilitiesDirty = true;
    const msg = err?.message || '请点击「刷新清单」重试';
    if (!lastCapabilities) {
      renderCapabilitiesErrorFallback(msg);
    }
    if (!opts.silent) setStatus(`加载能力清单失败：${msg}`, true);
  }
}

async function refreshDevServersStatus(options: { silent?: boolean } = {}) {
  if (disposed || !isAppConnected) return;
  if (options.silent && devServersPollInFlight) return;

  const reqSeq = ++devServersStatusSeq;
  devServersPollInFlight = true;
  if (!options.silent) setStatus('正在刷新服务器状态…');

  try {
    const res = await callAppTool('tg_dev_servers_status', {});
    if (disposed || reqSeq !== devServersStatusSeq) return;
    const sc = res?.structuredContent as DevServersStatusPayload | undefined;
    if (!sc) throw new Error('服务端未返回服务器状态');
    lastDevServersStatus = sc;
    renderDevServersStatus(sc);
    if (!options.silent) setStatus('已刷新服务器状态');
  } catch (err: any) {
    if (disposed || reqSeq !== devServersStatusSeq) return;
    const msg = err?.message || '状态获取失败';
    $('ds-sidecar-badge').className = 'status-pill is-danger';
    $('ds-sidecar-badge').textContent = '状态异常';
    $('ds-cdp-badge').className = 'status-pill is-muted';
    $('ds-cdp-badge').textContent = '未知';
    $('ds-cdp-note').textContent = `读取 Sidecar 状态失败：${msg}`;
    $('ds-running-summary').textContent = '读取失败';
    ($('btn-ds-stop-all') as HTMLButtonElement).disabled = true;
    renderDevServersTableRows([], false, `读取服务列表失败：${msg}`);
    if (!options.silent) setStatus(`刷新服务器状态失败：${msg}`, true);
  } finally {
    if (reqSeq === devServersStatusSeq) {
      devServersPollInFlight = false;
    }
  }
}

async function runDevServerRowAction(
  action: 'restart' | 'stop' | 'openUrl',
  item: ServerRuntimeState,
  triggerBtn: HTMLButtonElement
) {
  const prevDisabled = triggerBtn.disabled;
  triggerBtn.disabled = true;
  if (action !== 'openUrl') {
    busyServerKeys.add(item.instanceKey);
    if (lastDevServersStatus) {
      renderDevServersStatus(lastDevServersStatus);
    }
  }
  try {
    if (action === 'openUrl') {
      if (!isSafeLoopbackUrl(item.url)) {
        throw new Error('预览地址仅允许本机环回地址');
      }
      await callAppTool('tg_dev_servers_action', { action: 'openUrl', url: item.url });
      if (disposed) return;
      setStatus(`已在浏览器打开 ${item.url}`);
      return;
    }

    const actionLabel = action === 'restart' ? '重启' : '停止';
    setStatus(`正在${actionLabel} ${item.name}…`);
    await callAppTool('tg_dev_servers_action', {
      action,
      workspaceRoot: item.workspaceRoot,
      name: item.name
    });
    if (disposed) return;
    setStatus(`已${actionLabel} ${item.name}`);
    await refreshDevServersStatus({ silent: true });
  } catch (err: any) {
    if (disposed) return;
    setStatus(`操作失败：${err?.message || '请重试'}`, true);
  } finally {
    if (action !== 'openUrl') {
      busyServerKeys.delete(item.instanceKey);
    }
    if (disposed) return;
    if (action !== 'openUrl') {
      if (lastDevServersStatus) {
        renderDevServersStatus(lastDevServersStatus);
      } else {
        triggerBtn.disabled = prevDisabled;
      }
    } else {
      triggerBtn.disabled = prevDisabled;
    }
  }
}

async function runCdpAction(
  action: 'patchLaunchers' | 'restoreLaunchers' | 'relaunchWithCdp' | 'getManualCommand',
  triggerBtn: HTMLButtonElement
) {
  triggerBtn.disabled = true;
  const cachedManualCmd = String(
    lastRuntimeHealth?.manualCommand || lastDevServersStatus?.manualCommand || ''
  ).trim();
  try {
    if (action === 'relaunchWithCdp') {
      const ok = await confirmAction(
        '立即带调试端口重启',
        '将使用调试端口参数重启 Antigravity（当前对话记录会自动保留，托管中的开发服务将在退出前回收）。确定立即重启吗？'
      );
      if (disposed || !ok) return;
      setStatus('正在调度带调试端口重启…');
    } else if (action === 'patchLaunchers') {
      setStatus('正在扫描并修补启动快捷方式…');
    } else if (action === 'restoreLaunchers') {
      setStatus('正在还原启动快捷方式…');
    }

    const res = await callAppTool('tg_dev_servers_cdp_action', { action });
    if (disposed) return;
    const sc = (res?.structuredContent || {}) as any;

    if (action === 'getManualCommand') {
      const cmd = String(sc.command || cachedManualCmd).trim();
      if (!cmd) {
        throw new Error(sc.error || '未能生成手动启动命令');
      }
      const wrap = $('ds-manual-cmd-wrap');
      const input = $('ds-manual-cmd-input') as HTMLInputElement;
      input.value = cmd;
      wrap.removeAttribute('hidden');
      const copied = await copyTextToClipboard(cmd);
      if (disposed) return;
      if (copied) {
        setStatus('已复制手动启动命令到剪贴板');
      } else {
        input.focus();
        input.select();
        setStatus('当前环境限制自动剪贴板写入，请在下方输入框手动复制命令');
      }
      return;
    }

    if (action === 'relaunchWithCdp') {
      const verifiedFailed = sc.verified === false || Boolean(sc.verified && typeof sc.verified === 'object' && sc.verified.ok === false);
      if (!sc.scheduled || verifiedFailed) {
        const manualCmd = String(sc.manualCommand || cachedManualCmd).trim();
        if (manualCmd) {
          ($('ds-manual-cmd-input') as HTMLInputElement).value = manualCmd;
          $('ds-manual-cmd-wrap').removeAttribute('hidden');
        }
        setStatus(
          sc.error || '重启器未能在预期时间内响应（可能被安全软件拦截），请改用手动启动命令',
          true
        );
      } else {
        setStatus('已调度带调试端口重启，Antigravity 即将重新启动…');
      }
    } else {
      if (sc.ok === false) {
        throw new Error(sc.error || 'CDP 操作未成功');
      }

      if (action === 'patchLaunchers') {
        const count = Number.isFinite(Number(sc.patchedCount))
          ? Number(sc.patchedCount)
          : (Array.isArray(sc.updated) ? sc.updated.length : 0);
        setStatus(
          count > 0
            ? `已修补 ${count} 处启动入口，重启 Antigravity 后生效`
            : '未发现需要新增调试参数的启动入口'
        );
      } else if (action === 'restoreLaunchers') {
        const count = Array.isArray(sc.restored) ? sc.restored.length : (Number(sc.restored) || 0);
        setStatus(count > 0 ? `已还原 ${count} 处启动入口` : '没有需要还原的修补记录');
      }
    }

    await refreshDevServersStatus({ silent: true });
    if (currentActiveTab === 'services') {
      await refreshRuntimeHealth({ silent: true });
    }
    if (disposed) return;
  } catch (err: any) {
    if (disposed) return;
    if (action === 'getManualCommand' && cachedManualCmd) {
      $('ds-manual-cmd-wrap').removeAttribute('hidden');
      const input = $('ds-manual-cmd-input') as HTMLInputElement;
      input.value = cachedManualCmd;
      const copied = await copyTextToClipboard(cachedManualCmd);
      if (disposed) return;
      setStatus(copied ? '已复制手动启动命令到剪贴板' : '请在下方输入框手动复制启动命令');
      return;
    }
    setStatus(`操作失败：${err?.message || '请重试'}`, true);
  } finally {
    if (disposed) return;
    triggerBtn.disabled = false;
  }
}

function clearLogsLoadingTimer() {
  if (logsLoadingTimer !== null) {
    window.clearTimeout(logsLoadingTimer);
    logsLoadingTimer = null;
  }
}

function isViewerNearBottom(viewer: HTMLElement): boolean {
  return (viewer.scrollHeight - viewer.scrollTop - viewer.clientHeight) <= LOGS_NEAR_BOTTOM_PX;
}

function updateLogsScrollNotice(show: boolean) {
  const noticeEl = shadowRoot.getElementById('logs-scroll-notice');
  if (!noticeEl) return;
  if (show) {
    noticeEl.removeAttribute('hidden');
    noticeEl.hidden = false;
  } else {
    noticeEl.setAttribute('hidden', '');
    noticeEl.hidden = true;
  }
}

function renderLogsViewer(
  lines: ServerLogLine[],
  filterMeta?: { totalBuffered?: number; stream?: string; grep?: string }
) {
  const viewer = $('logs-viewer');
  const wasEmpty = !logsHasRenderedContent || viewer.children.length === 0 || Boolean(viewer.querySelector('.log-empty'));
  const shouldStickBottom = logsForceScrollBottom || wasEmpty || isViewerNearBottom(viewer);
  const prevScrollTop = viewer.scrollTop;

  viewer.textContent = '';
  if (lines.length === 0) {
    logsHasRenderedContent = false;
    logsForceScrollBottom = false;
    const totalBuffered = Math.max(0, Number(filterMeta?.totalBuffered ?? 0) || 0);
    const isFilteredEmpty =
      totalBuffered > 0 &&
      Boolean((filterMeta?.stream && filterMeta.stream !== 'all') || filterMeta?.grep);
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    if (!isFilteredEmpty) {
      empty.textContent = '暂无日志输出';
    } else {
      const box = document.createElement('div');
      box.className = 'log-empty-state';
      const msg = document.createElement('p');
      msg.className = 'log-empty-text';
      msg.textContent = `当前筛选条件下无匹配日志（共缓冲 ${totalBuffered} 行）`;
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.id = 'btn-reset-logs-filter';
      resetBtn.className = 'btn btn-sm';
      resetBtn.setAttribute('data-action', 'clear-logs-filter');
      resetBtn.textContent = '清除筛选';
      resetBtn.addEventListener('click', () => {
        const fromResetBtn = getDeepActiveElement() === resetBtn;
        if (logsGrepTimer !== null) {
          window.clearTimeout(logsGrepTimer);
          logsGrepTimer = null;
        }
        ($('logs-stream-filter') as HTMLSelectElement).value = 'all';
        ($('logs-grep-input') as HTMLInputElement).value = '';
        logsForceScrollBottom = true;
        void loadServerLogs();
        if (fromResetBtn) {
          const streamFilterEl = shadowRoot.getElementById('logs-stream-filter') as HTMLSelectElement | null;
          if (streamFilterEl && isElementFocusableForRestore(streamFilterEl)) {
            focusElementSafely(streamFilterEl);
          }
        }
      });
      box.append(msg, resetBtn);
      empty.appendChild(box);
    }
    viewer.appendChild(empty);
    viewer.scrollTop = 0;
    updateLogsScrollNotice(false);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const row = document.createElement('div');
    const streamClass = line.stream === 'stderr' ? 'is-stderr' : (line.stream === 'system' ? 'is-system' : '');
    row.className = streamClass ? `log-line ${streamClass}` : 'log-line';

    const tsEl = document.createElement('span');
    tsEl.className = 'log-ts';
    tsEl.textContent = formatLogTime(line.ts);

    const streamEl = document.createElement('span');
    streamEl.className = 'log-stream';
    streamEl.textContent = line.stream === 'stderr' ? 'ERR' : (line.stream === 'system' ? 'SYS' : 'OUT');

    const textEl = document.createElement('span');
    textEl.className = 'log-text';
    textEl.textContent = line.text || '';

    row.append(tsEl, streamEl, textEl);
    frag.appendChild(row);
  }
  viewer.appendChild(frag);
  logsHasRenderedContent = true;
  logsForceScrollBottom = false;

  if (shouldStickBottom) {
    viewer.scrollTop = viewer.scrollHeight;
    updateLogsScrollNotice(false);
  } else {
    const maxScroll = Math.max(0, viewer.scrollHeight - viewer.clientHeight);
    viewer.scrollTop = Math.max(0, Math.min(prevScrollTop, maxScroll));
    updateLogsScrollNotice(!isViewerNearBottom(viewer));
  }
}

async function loadServerLogs() {
  if (disposed || !activeLogsTarget) return;
  clearLogsLoadingTimer();
  const reqId = ++logsRequestSeq;
  const target = activeLogsTarget;
  const stream = ($('logs-stream-filter') as HTMLSelectElement).value || 'all';
  const grep = ($('logs-grep-input') as HTMLInputElement).value.trim();
  const statusEl = $('logs-status-msg');
  const viewerEl = $('logs-viewer');

  const loadingTimerId = window.setTimeout(() => {
    if (logsLoadingTimer === loadingTimerId) {
      logsLoadingTimer = null;
    }
    if (disposed || reqId !== logsRequestSeq || !activeLogsTarget) return;
    const dlg = shadowRoot.getElementById('server-logs-dialog') as HTMLDialogElement | null;
    if (dlg && !dlg.open) return;
    statusEl.classList.remove('is-error');
    statusEl.classList.add('is-loading');
    statusEl.textContent = '正在读取日志…';
    viewerEl.setAttribute('aria-busy', 'true');
  }, LOGS_LOADING_DELAY_MS);
  logsLoadingTimer = loadingTimerId;

  const cancelThisLoadingTimer = () => {
    if (logsLoadingTimer === loadingTimerId) {
      window.clearTimeout(loadingTimerId);
      logsLoadingTimer = null;
    }
    if (reqId === logsRequestSeq) {
      statusEl.classList.remove('is-loading');
      viewerEl.removeAttribute('aria-busy');
    }
  };

  try {
    const res = await callAppTool('tg_dev_servers_action', {
      action: 'logs',
      workspaceRoot: target.workspaceRoot,
      name: target.name,
      tail: 300,
      stream,
      ...(grep ? { grep } : {})
    });
    cancelThisLoadingTimer();
    if (disposed || reqId !== logsRequestSeq || !activeLogsTarget) return;
    const sc = (res?.structuredContent || {}) as any;
    const lines = Array.isArray(sc.lines) ? (sc.lines as ServerLogLine[]) : [];
    currentLogLines = lines;
    const statusLabel = SERVER_STATUS_META[sc.status]?.label || sc.status || '-';
    const portLabel = sc.actualPort ? `:${sc.actualPort}` : '';
    const total = Number(sc.totalBuffered ?? lines.length);
    $('logs-dialog-meta').textContent = `${statusLabel}${portLabel ? ` · ${portLabel}` : ''} · 缓冲 ${total} 行 / 显示 ${lines.length} 行`;
    statusEl.classList.remove('is-error', 'is-loading');
    statusEl.textContent = `最近更新 ${formatLogTime(Date.now())}`;
    renderLogsViewer(lines, { totalBuffered: total, stream, grep });
  } catch (err: any) {
    cancelThisLoadingTimer();
    if (disposed || reqId !== logsRequestSeq || !activeLogsTarget) return;
    statusEl.classList.remove('is-loading');
    statusEl.classList.add('is-error');
    statusEl.textContent = `读取日志失败：${err?.message || '请重试'}`;
  }
}

function openServerLogsDialog(item: ServerRuntimeState) {
  const dlg = $('server-logs-dialog') as HTMLDialogElement;
  clearLogsLoadingTimer();
  activeLogsTarget = { workspaceRoot: item.workspaceRoot, name: item.name };
  currentLogLines = [];
  logsHasRenderedContent = false;
  logsForceScrollBottom = true;
  ($('logs-stream-filter') as HTMLSelectElement).value = 'all';
  ($('logs-grep-input') as HTMLInputElement).value = '';
  $('logs-dialog-title').textContent = `服务日志 · ${item.name}`;
  $('logs-dialog-meta').textContent = item.workspaceName || item.workspaceRoot || '';
  const statusEl = $('logs-status-msg');
  statusEl.classList.remove('is-error', 'is-loading');
  statusEl.textContent = '';
  const viewerEl = $('logs-viewer');
  viewerEl.textContent = '';
  viewerEl.scrollTop = 0;
  viewerEl.removeAttribute('aria-busy');
  updateLogsScrollNotice(false);
  openModalDialogWithFocusReturn(dlg);
  void loadServerLogs();
}

function resetLogsDialogTransientState() {
  clearLogsLoadingTimer();
  logsRequestSeq += 1;
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
  activeLogsTarget = null;
  currentLogLines = [];
  logsHasRenderedContent = false;
  logsForceScrollBottom = false;
  const statusEl = shadowRoot.getElementById('logs-status-msg');
  if (statusEl) {
    statusEl.classList.remove('is-loading', 'is-error');
  }
  shadowRoot.getElementById('logs-viewer')?.removeAttribute('aria-busy');
  updateLogsScrollNotice(false);
}

function closeServerLogsDialog() {
  resetLogsDialogTransientState();
  const dlg = $('server-logs-dialog') as HTMLDialogElement;
  if (dlg.open) dlg.close();
}

let localReleaseNotesModal: ReleaseNotesModalController | null = null;

function openReleaseNotesModal(opts: OpenReleaseNotesOptions = {}) {
  if (typeof options.onOpenReleaseNotes === 'function') {
    const hostOpen = isDialogCurrentlyOpen(getExternalReleaseNotesDialog());
    if (!hostOpen) {
      pendingHostReleaseNotesTrigger = getDeepActiveElement();
    }
    const reqSeq = ++hostReleaseNotesReqSeq;
    const openPromise = Promise.resolve(options.onOpenReleaseNotes(opts));
    bindHostReleaseNotesDialogClose(false);
    void openPromise
      .then(() => {
        if (disposed || reqSeq !== hostReleaseNotesReqSeq) return;
        bindHostReleaseNotesDialogClose(true);
      })
      .catch(() => {
        if (reqSeq === hostReleaseNotesReqSeq) pendingHostReleaseNotesTrigger = null;
      });
    return;
  }
  const wasOpen = Boolean(localReleaseNotesModal?.isOpen());
  const capturedTrigger = wasOpen ? null : getDeepActiveElement();
  if (!localReleaseNotesModal) {
    localReleaseNotesModal = createReleaseNotesModalController({
      mountTarget: shadowRoot as unknown as HTMLElement,
      getTheme: () => (hostEl.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'),
      fetchReleaseNotes: (limit) => options.callHost('panel.getReleaseNotes', { limit: limit || 12 }),
      onAcknowledge: (ver) =>
        options
          .callHost('panel.ackUpdateNotes', { version: ver })
          .then((res) => {
            if (!disposed && res?.updateState) renderUpdateState(res.updateState, '', false);
          })
          .catch(() => {}),
      onOpenExternalUrl: (url) => options.callHost('panel.openExternalUrl', { url }).catch(() => {})
    });
  }
  const openPromise = localReleaseNotesModal.open(opts);
  const rnHost = localReleaseNotesModal.getHostElement();
  const rnRoot = rnHost?.shadowRoot || rnHost;
  const rnDlg = rnRoot?.querySelector('dialog') as HTMLDialogElement | null;
  if (rnDlg) {
    bindDialogFocusReturnClose(rnDlg);
    if (!wasOpen && capturedTrigger && !rnDlg.contains(capturedTrigger)) {
      dialogReturnFocusMap.set(rnDlg, capturedTrigger);
    }
  }
  void openPromise.catch(() => {});
}

$('header-version').addEventListener('click', () => {
  const st = currentUpdateState?.status || 'idle';
  const shouldOpenAbout =
    (st === 'available' && Boolean(currentUpdateState?.latestVersion)) ||
    st === 'failed' ||
    st === 'rolled-back' ||
    st === 'rate-limited' ||
    st === 'checking' ||
    st === 'downloading' ||
    st === 'verifying' ||
    st === 'installing';
  if (shouldOpenAbout) {
    openSettingsSection('about');
    return;
  }
  openReleaseNotesModal({ mode: 'history' });
});
$('btn-view-changelog').addEventListener('click', () => {
  openReleaseNotesModal({ mode: 'history' });
});
$('btn-ds-goto-services').addEventListener('click', () => {
  selectTab('services');
});
$('btn-ds-goto-settings').addEventListener('click', () => {
  openSettingsSection('services');
});
$('btn-guard-goto-settings').addEventListener('click', () => {
  openSettingsSection('agent');
});
$('btn-services-goto-settings').addEventListener('click', () => {
  openSettingsSection('services');
});
$('btn-services-refresh').addEventListener('click', () => {
  void refreshRuntimeHealth({ silent: false });
});
$('btn-cap-refresh').addEventListener('click', () => {
  void refreshCapabilities({ silent: false });
});
$('btn-doc-close').addEventListener('click', closeDocPreviewDialog);
bindDialogFocusReturnClose($('confirm-dialog') as HTMLDialogElement);
bindDialogFocusReturnClose($('doc-preview-dialog') as HTMLDialogElement);
$('doc-preview-dialog').addEventListener('close', () => {
  activeDocPreviewContent = '';
  $('doc-preview-body').textContent = '';
  $('doc-preview-status').textContent = '';
  $('doc-preview-status').classList.remove('is-error');
});
$('btn-doc-copy').addEventListener('click', async () => {
  const statusEl = $('doc-preview-status');
  statusEl.classList.remove('is-error');
  if (!activeDocPreviewContent) {
    statusEl.textContent = '当前没有可复制的内容';
    return;
  }
  const copied = await copyTextToClipboard(activeDocPreviewContent);
  if (copied) {
    statusEl.textContent = '已复制全文到剪贴板';
  } else {
    statusEl.classList.add('is-error');
    statusEl.textContent = '当前环境限制剪贴板写入，请在正文区手动选中复制';
  }
});

// closedby="any" 优雅降级（遵循 Modern Web Guidance dialog 规范：左键且按放均位于 dialog 外部 backdrop）
if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
  const isOutsideDialog = (e: PointerEvent, dialog: HTMLDialogElement) => {
    if (typeof dialog.getBoundingClientRect !== 'function') return false;
    const r = dialog.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of Array.from(shadowRoot.querySelectorAll('dialog[closedby="any"]')) as HTMLDialogElement[]) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      const pe = e as PointerEvent;
      if (pe.button !== 0 || pe.target !== dialog) {
        pressedOutside = false;
        return;
      }
      pressedOutside = isOutsideDialog(pe, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      const pe = e as PointerEvent;
      if (pressedOutside && pe.button === 0 && pe.target === dialog && isOutsideDialog(pe, dialog)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }
}

$('btn-cdp-patch').addEventListener('click', () => {
  void runCdpAction('patchLaunchers', $('btn-cdp-patch') as HTMLButtonElement);
});
$('btn-cdp-relaunch').addEventListener('click', () => {
  void runCdpAction('relaunchWithCdp', $('btn-cdp-relaunch') as HTMLButtonElement);
});
$('btn-cdp-copy-cmd').addEventListener('click', () => {
  void runCdpAction('getManualCommand', $('btn-cdp-copy-cmd') as HTMLButtonElement);
});
$('btn-cdp-restore').addEventListener('click', () => {
  void runCdpAction('restoreLaunchers', $('btn-cdp-restore') as HTMLButtonElement);
});

$('btn-ds-refresh').addEventListener('click', () => {
  void refreshDevServersStatus({ silent: false });
});
$('btn-ds-stop-all').addEventListener('click', async () => {
  const ok = await confirmAction('停止全部托管服务', '确定停止所有工作区中由天工启动或托管的开发服务器吗？');
  if (disposed || !ok) return;
  const btn = $('btn-ds-stop-all') as HTMLButtonElement;
  isStoppingAllServers = true;
  btn.disabled = true;
  if (lastDevServersStatus) {
    renderDevServersStatus(lastDevServersStatus);
  }
  setStatus('正在停止全部开发服务器…');
  try {
    await callAppTool('tg_dev_servers_action', { action: 'stopAll' });
    if (disposed) return;
    setStatus('已停止全部托管开发服务器');
  } catch (err: any) {
    if (disposed) return;
    setStatus(`全部停止失败：${err?.message || '请重试'}`, true);
  } finally {
    isStoppingAllServers = false;
    if (disposed) return;
    if (lastDevServersStatus) {
      renderDevServersStatus(lastDevServersStatus);
    }
    await refreshDevServersStatus({ silent: true });
  }
});

$('logs-stream-filter').addEventListener('change', () => {
  void loadServerLogs();
});
$('logs-grep-input').addEventListener('input', () => {
  if (logsGrepTimer !== null) window.clearTimeout(logsGrepTimer);
  logsGrepTimer = window.setTimeout(() => {
    logsGrepTimer = null;
    void loadServerLogs();
  }, 250);
});
$('logs-grep-input').addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (logsGrepTimer !== null) {
      window.clearTimeout(logsGrepTimer);
      logsGrepTimer = null;
    }
    void loadServerLogs();
  }
});
$('btn-logs-refresh').addEventListener('click', () => {
  void loadServerLogs();
});
$('btn-logs-copy').addEventListener('click', async () => {
  const statusEl = $('logs-status-msg');
  statusEl.classList.remove('is-error');
  if (currentLogLines.length === 0) {
    statusEl.textContent = '当前没有可复制的日志内容';
    return;
  }
  const plain = currentLogLines
    .map((line) => `${formatLogTime(line.ts)} [${line.stream}] ${line.text}`)
    .join('\n');
  const copied = await copyTextToClipboard(plain);
  if (copied) {
    statusEl.textContent = `已复制 ${currentLogLines.length} 行纯文本日志`;
  } else {
    statusEl.classList.add('is-error');
    statusEl.textContent = '当前环境限制剪贴板写入，请在日志区手动选中复制';
  }
});
$('logs-close-top').addEventListener('click', closeServerLogsDialog);
$('btn-logs-scroll-bottom').addEventListener('click', () => {
  const fromScrollBtn = getDeepActiveElement() === $('btn-logs-scroll-bottom');
  const viewer = $('logs-viewer');
  logsForceScrollBottom = true;
  viewer.scrollTop = viewer.scrollHeight;
  updateLogsScrollNotice(false);
  if (fromScrollBtn && isElementFocusableForRestore(viewer)) {
    focusElementSafely(viewer);
  }
});
$('logs-viewer').addEventListener('scroll', () => {
  const viewer = $('logs-viewer');
  if (!logsHasRenderedContent || currentLogLines.length === 0) {
    updateLogsScrollNotice(false);
    return;
  }
  if (isViewerNearBottom(viewer)) {
    updateLogsScrollNotice(false);
  } else {
    logsForceScrollBottom = false;
    updateLogsScrollNotice(true);
  }
});
bindDialogFocusReturnClose($('server-logs-dialog') as HTMLDialogElement);
$('server-logs-dialog').addEventListener('close', () => {
  resetLogsDialogTransientState();
});

$('filter-event').addEventListener('change', renderEvents);
$('filter-action').addEventListener('change', renderEvents);
ensureQuotaHistoryView();
$('btn-refresh').addEventListener('click', () => { void refreshAll({ forceQuota: true }); });

// 顶栏 1 小时静默模式开关
shadowRoot.getElementById('btn-silent-toggle')?.addEventListener('click', async () => {
  if (disposed || silentMutating) return;
  silentMutating = true;
  renderSilentMode();
  try {
    const method = currentSilentMode.active ? 'silent.clear' : 'silent.enable';
    const params = currentSilentMode.active ? {} : { durationMs: 3600000 };
    const next = (await options.callHost(method, params)) as SilentModeState | null;
    if (disposed) return;
    if (next && typeof next === 'object') {
      renderSilentMode(next);
    } else {
      renderSilentMode({
        active: !currentSilentMode.active,
        untilMs: !currentSilentMode.active ? Date.now() + 3600000 : 0,
        setAt: Date.now(),
        remainingMs: !currentSilentMode.active ? 3600000 : 0
      });
    }
    setStatus(currentSilentMode.active ? '已开启 1 小时全局静默' : '已取消全局静默');
  } catch (err: any) {
    if (!disposed) {
      setStatus(`切换静默状态失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    silentMutating = false;
    if (!disposed) renderSilentMode();
  }
});

// 用量洞察与额度周期导出
shadowRoot.getElementById('btn-insights-export-csv')?.addEventListener('click', () => {
  void exportInsightsData('csv');
});
shadowRoot.getElementById('btn-insights-export-json')?.addEventListener('click', () => {
  void exportInsightsData('json');
});
shadowRoot.getElementById('btn-quota-export-csv')?.addEventListener('click', () => {
  void exportQuotaHistoryData('csv');
});
shadowRoot.getElementById('btn-quota-export-json')?.addEventListener('click', () => {
  void exportQuotaHistoryData('json');
});

// 设置中心跨组实时搜索、清除与运维工具条
const settingsSearchInput = shadowRoot.getElementById('settings-search-input') as HTMLInputElement | null;
if (settingsSearchInput) {
  settingsSearchInput.addEventListener('input', () => {
    applySettingsSearchFilter(settingsSearchInput.value);
  });
}
shadowRoot.getElementById('btn-settings-search-clear')?.addEventListener('click', () => {
  clearSettingsSearch({ focusInput: true });
});
shadowRoot.getElementById('btn-settings-search-rescue-clear')?.addEventListener('click', () => {
  clearSettingsSearch({ focusInput: true });
});

shadowRoot.getElementById('btn-request-notification-perm')?.addEventListener('click', async () => {
  if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
    renderNotificationPermissionChip();
    setStatus('当前运行环境不支持系统桌面通知权限申请', true);
    return;
  }
  try {
    const res = await Notification.requestPermission();
    if (disposed) return;
    renderNotificationPermissionChip();
    if (res === 'granted') {
      setStatus('已获取系统桌面通知权限');
    } else if (res === 'denied') {
      setStatus('系统桌面通知权限已被拒绝，请在浏览器或宿主设置中允许', true);
    } else {
      setStatus('尚未完成通知权限授权');
    }
  } catch (err: any) {
    if (!disposed) {
      renderNotificationPermissionChip();
      setStatus(`申请通知权限失败：${err?.message || '未知错误'}`, true);
    }
  }
});

shadowRoot.getElementById('btn-refresh-model-catalog')?.addEventListener('click', async () => {
  const btn = shadowRoot.getElementById('btn-refresh-model-catalog') as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  setStatus('正在刷新模型目录…');
  try {
    const res: any = await options.callHost('panel.refreshModelCatalog', {});
    if (disposed) return;
    const cat = res?.catalog || res;
    if (cat && Array.isArray(cat.models)) {
      currentCatalog = cat;
      renderModelCatalogMeta();
      if (currentSettings) renderSettings(currentSettings);
    }
    setStatus('已刷新模型目录');
  } catch (err: any) {
    if (!disposed) {
      setStatus(`刷新模型目录失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }
});

shadowRoot.getElementById('btn-export-settings')?.addEventListener('click', () => {
  const payload = currentSettings || collectPatchFromForm();
  const stamp = new Date().toISOString().slice(0, 10);
  const content = JSON.stringify(payload, null, 2);
  const triggered = triggerClientFileDownload(`tiangong-settings-${stamp}.json`, 'application/json;charset=utf-8', content);
  setStatus(triggered ? `已导出配置 JSON（tiangong-settings-${stamp}.json）` : '已准备配置 JSON 导出内容');
});

const importFileInput = shadowRoot.getElementById('import-settings-file') as HTMLInputElement | null;
shadowRoot.getElementById('btn-import-settings')?.addEventListener('click', () => {
  if (!importFileInput) return;
  importFileInput.value = '';
  importFileInput.click();
});
importFileInput?.addEventListener('change', async () => {
  const file = importFileInput.files?.[0];
  if (!file) return;
  try {
    const rawText = await file.text();
    if (disposed) return;
    let parsed: any;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      setStatus('导入失败：所选文件不是合法的 JSON 格式', true);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setStatus('导入失败：配置文件顶层必须为 JSON 对象', true);
      return;
    }
    const verLabel = parsed.schemaVersion ? `Schema v${parsed.schemaVersion}` : '兼容配置';
    const ok = await confirmAction(
      '确认导入并覆盖配置',
      `即将导入文件「${file.name || 'settings.json'}」（${verLabel}）并覆盖当前天工全部设置项。确定执行覆盖导入吗？`
    );
    if (disposed || !ok) return;
    cancelPendingSaveTimer();
    stateEpoch += 1;
    const importEpoch = stateEpoch;
    setStatus('正在校验并导入配置…');
    pendingSaveChain = pendingSaveChain.then(async () => {
      if (disposed || importEpoch !== stateEpoch) return;
      try {
        const res: any = await options.callHost('panel.importSettings', {
          settings: parsed,
          settingsJson: rawText,
          confirmOverwrite: true
        });
        if (disposed || importEpoch !== stateEpoch) return;
        if (res?.settings) {
          renderSettings(res.settings);
        }
        capabilitiesDirty = true;
        markSessionSearchDirty();
        setStatus('已导入并应用新配置');
      } catch (err: any) {
        if (!disposed && importEpoch === stateEpoch) {
          setStatus(`导入配置失败：${err?.message || '请检查文件内容'}`, true);
        }
      }
    });
    await pendingSaveChain;
  } catch (err: any) {
    if (!disposed) {
      setStatus(`导入配置失败：${err?.message || '请检查文件内容'}`, true);
    }
  }
});

shadowRoot.getElementById('btn-export-diagnostics')?.addEventListener('click', async () => {
  const btn = shadowRoot.getElementById('btn-export-diagnostics') as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  setStatus('正在生成脱敏诊断包…');
  try {
    const res = (await options.callHost('panel.exportDiagnostics', {})) as DiagnosticsExportResponse | null;
    if (disposed) return;
    const payload = res?.diagnostics || res;
    if (!payload) throw new Error('服务端未返回诊断包数据');
    const stamp = new Date().toISOString().slice(0, 10);
    const fileName = res?.fileName || `tiangong-diagnostics-${stamp}.json`;
    const triggered = triggerClientFileDownload(
      fileName,
      'application/json;charset=utf-8',
      JSON.stringify(payload, null, 2)
    );
    const suffix = res?.filePath ? `（已同时落盘：${res.filePath}）` : '';
    setStatus(triggered ? `已导出脱敏诊断包 ${fileName}${suffix}` : `已生成脱敏诊断包 ${fileName}${suffix}`);
  } catch (err: any) {
    if (!disposed) {
      setStatus(`导出脱敏诊断包失败：${err?.message || '请重试'}`, true);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }
});

$('btn-reset-defaults').addEventListener('click', async () => {
  const ok = await confirmAction('恢复默认配置', '确定将天工全部额度守卫、上下文洞察与服务器管理配置恢复为推荐默认值吗？');
  if (disposed || !ok) return;
  // 取消未触发防抖并递增代次，串联至保存队列末尾彻底消除竞态覆盖
  cancelPendingSaveTimer();
  stateEpoch += 1;
  const resetEpoch = stateEpoch;
  setStatus('正在恢复默认…');
  pendingSaveChain = pendingSaveChain.then(async () => {
    if (disposed || resetEpoch !== stateEpoch) return;
    try {
      const res = await callAppTool('tg_reset_settings', {});
      if (disposed || resetEpoch !== stateEpoch) return;
      const sc = res?.structuredContent as any;
      if (!sc?.settings) throw new Error('服务端未返回重置后的配置');
      renderSettings(sc.settings);
      capabilitiesDirty = true;
      markSessionSearchDirty();
      if (sc.quota) renderQuota(sc.quota);
      if (sc.updateState) renderUpdateState(sc.updateState);
      setStatus('已恢复默认配置');
      if (currentActiveTab === 'dev-servers') {
        void refreshDevServersStatus({ silent: true });
      } else if (currentActiveTab === 'services') {
        void refreshRuntimeHealth({ silent: true });
      }
    } catch (err: any) {
      if (!disposed && resetEpoch === stateEpoch) {
        setStatus(`恢复失败：${err?.message || '请重试'}`, true);
      }
    }
  });
});

$('btn-clear-events').addEventListener('click', async () => {
  const ok = await confirmAction('清空拦截日志', '确定清空全部历史拦截与守护记录吗？此操作仅清除拦截明细，保留轻量分流与缓存命中累计统计，且不可撤销。');
  if (disposed || !ok) return;
  const clearSeq = ++eventsRefreshSeq;
  try {
    const res = await callAppTool('tg_clear_events', {});
    if (disposed || clearSeq !== eventsRefreshSeq) return;
    const sc = res?.structuredContent as any;
    if (sc?.cleared !== true) {
      throw new Error('日志清空未成功');
    }
    currentEvents = Array.isArray(sc.events) ? sc.events : [];
    if (sc?.routingStats && typeof sc.routingStats === 'object') {
      currentRoutingStats = sc.routingStats;
    }
    if (sc?.cacheStats && typeof sc.cacheStats === 'object') {
      currentCacheStats = sc.cacheStats;
    }
    renderEvents();
    setStatus('已清空拦截日志');
  } catch (err: any) {
    if (!disposed && clearSeq === eventsRefreshSeq) {
      setStatus(`清空失败：${err?.message || '请重试'}`, true);
    }
  }
});

$('btn-open-repo').addEventListener('click', async () => {
  try {
    await options.callHost('panel.openExternalUrl', { url: currentRepositoryUrl });
    return;
  } catch {
    // 忽略打开失败并降级提示
  }
  setStatus(`仓库地址：${currentRepositoryUrl}`);
});

shadowRoot.getElementById('btn-open-upstream-releases')?.addEventListener('click', async () => {
  try {
    await options.callHost('panel.openExternalUrl', { url: currentUpstreamReleasesUrl });
    return;
  } catch {
    // 忽略打开失败并降级提示
  }
  setStatus(`上游 Releases 地址：${currentUpstreamReleasesUrl}`);
});

$('btn-update-action').addEventListener('click', async () => {
  if (isUpdatingNow) return;
  if (currentUpdateState?.status === 'available' && !currentUpdateState?.canInstall && currentUpdateState?.releaseUrl) {
    try {
      await options.callHost('panel.openExternalUrl', { url: currentUpdateState.releaseUrl });
      return;
    } catch { /* fallback to recheck */ }
    if (disposed) return;
  }
  const isReadyToInstall = currentUpdateState?.status === 'available' && currentUpdateState?.canInstall;

  if (isReadyToInstall) {
    const targetVer = currentUpdateState.latestVersion;
    const ok = await confirmAction(
      `立即热更新至 v${targetVer}`,
      `将从 GitHub Release 下载 v${targetVer} 安装包，完成 SHA256 完整性校验后覆盖插件目录（已保存的设置与日志不受影响；更新完成后将自动弹出更新说明）。`
    );
    if (disposed || !ok) return;

    isUpdatingNow = true;
    renderUpdateState(currentUpdateState);
    setStatus(`正在校验并热更新至 v${targetVer}…`);
    try {
      const res = await callAppTool('tg_apply_update', {});
      if (disposed) return;
      const sc = res?.structuredContent as any;
      isUpdatingNow = false;
      // 若本次热更即将触发 Sidecar 自重启（无 sidecarNotice），跳过此处瞬时弹窗通知，交由重启后的新版 Sidecar 稳定弹一次
      const notifyModalNow = !sc?.updated || Boolean(sc.updateState?.sidecarNotice);
      if (sc?.updateState) renderUpdateState(sc.updateState, sc.toVersion, notifyModalNow);
      if (sc?.updated) {
        const noticeSuffix = sc.updateState?.sidecarNotice ? `；${sc.updateState.sidecarNotice}` : '';
        if (sc.restarted || sc.restartScheduled) {
          setStatus(`已热更新至 v${sc.toVersion}，服务正在自动刷新${noticeSuffix}`);
        } else {
          setStatus(`已热更新至 v${sc.toVersion}（Hook 与面板已自动重载）${noticeSuffix}`);
        }
      } else {
        setStatus(sc?.error || '当前已是最新版本', Boolean(sc?.error));
      }
    } catch (err: any) {
      if (disposed) return;
      isUpdatingNow = false;
      renderUpdateState(currentUpdateState);
      setStatus(`热更新失败：${err?.message || '请稍后重试'}`, true);
    }
    return;
  }

  isUpdatingNow = true;
  renderUpdateState(currentUpdateState);
  setStatus('正在检查 GitHub 新版本…');
  try {
    const res = await callAppTool('tg_check_update', {});
    if (disposed) return;
    const sc = res?.structuredContent as any;
    isUpdatingNow = false;
    if (sc?.updateState) renderUpdateState(sc.updateState);
    const st = sc?.updateState?.status;
    if (st === 'available') {
      setStatus(`发现新版本 v${sc.updateState.latestVersion}`);
    } else if (st === 'current' || st === 'no-release') {
      setStatus('当前已是最新版本');
    } else if (st === 'rate-limited') {
      setStatus('GitHub API 暂时限流，请稍后再试', true);
    } else if (sc?.updateState?.error) {
      setStatus(`检查失败：${sc.updateState.error}`, true);
    } else {
      setStatus('检查完成');
    }
  } catch (err: any) {
    if (disposed) return;
    isUpdatingNow = false;
    renderUpdateState(currentUpdateState);
    setStatus(`检查失败：${err?.message || '请稍后重试'}`, true);
  }
});

if (options.initialTheme) {
  applyTheme(options.initialTheme);
}
if (typeof options.initialTab === 'string' && normalizeLegacyTabId(options.initialTab)) {
  selectTab(options.initialTab, { skipEventsRefresh: true });
} else {
  selectTab('insights', { skipEventsRefresh: true });
}

async function boot() {
  try {
    isAppConnected = true;
    await refreshAll();
    if (disposed) return;
    // 后台静默同步服务计数与健康灯（若 refreshAll 已拉取过则跳过重复请求）
    if (!lastRuntimeHealth) {
      void refreshRuntimeHealth({ silent: true });
    }
    if (currentActiveTab === 'dev-servers') {
      if (!lastDevServersStatus) {
        void refreshDevServersStatus({ silent: true });
      }
      startActiveRuntimePolling();
    } else if (currentActiveTab === 'services') {
      startActiveRuntimePolling();
    } else if (currentActiveTab === 'guard' && currentGuardSubtab === 'capabilities') {
      void refreshCapabilities({ silent: true });
    } else if (currentActiveTab === 'evolution') {
      ensureEvolutionMounted();
      if (evolutionView && !evolutionHasLoaded) {
        evolutionHasLoaded = true;
        void evolutionView.refresh({ force: false });
      }
    }
  } catch (err: any) {
    if (!disposed) {
      setStatus(`初始化连接失败：${err?.message || '未知错误'}`, true);
    }
  }
}

void boot();

function notifyInsightsUpdated() {
  if (disposed) return;
  if (currentActiveTab === 'insights' && currentInsightsSubtab === 'overview' && isAppConnected) {
    ensureInsightsMounted();
    if (insightsView) {
      void insightsView.refresh({ forceRefresh: false });
    }
  } else {
    insightsPendingRefresh = true;
  }
}

function notifySessionSearchUpdated() {
  if (disposed) return;
  if (currentActiveTab === 'insights' && currentInsightsSubtab === 'search' && isAppConnected && sessionSearchView) {
    void refreshSessionSearchStatus();
  } else {
    markSessionSearchDirty();
  }
}

function unmount() {
  if (disposed) return;
  if (saveTimer !== null && currentSettings) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    try {
      void options.callHost('panel.saveSettings', collectSaveRequest()).catch(() => {});
    } catch {
      // 卸载时兜底 flush 失败忽略
    }
  }
  disposed = true;
  isAppConnected = false;
  stopDevServersPolling();
  stopSilentCountdownTimer();
  if (evolutionView) {
    try {
      evolutionView.unmount();
    } catch {
      // 忽略演进视图卸载异常
    }
    evolutionView = null;
  }
  if (insightsView) {
    try {
      insightsView.unmount();
    } catch {
      // 忽略洞察视图卸载异常
    }
    insightsView = null;
  }
  if (sessionSearchView) {
    try {
      sessionSearchView.unmount();
    } catch {
      // 忽略跨会话全文搜索视图卸载异常
    }
    sessionSearchView = null;
  }
  if (quotaHistoryView) {
    try {
      quotaHistoryView.dispose();
    } catch {
      // 忽略额度周期视图卸载异常
    }
    quotaHistoryView = null;
  }
  dragonStatus.dispose();
  if (catRideDragonCtrl) {
    try {
      catRideDragonCtrl.dispose();
    } catch {
      // 忽略猫猫骑龙控制器卸载异常
    }
    catRideDragonCtrl = null;
  }
  clearLogsLoadingTimer();
  logsRequestSeq += 1;
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
  hostReleaseNotesReqSeq += 1;
  pendingHostReleaseNotesTrigger = null;
  if (boundHostRnDialog && hostRnCloseHandler) {
    boundHostRnDialog.removeEventListener('close', hostRnCloseHandler);
  }
  boundHostRnDialog = null;
  hostRnCloseHandler = null;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('pagehide', onPageHide);
  if (localReleaseNotesModal) {
    try {
      localReleaseNotesModal.dispose();
    } catch {
      // 忽略本地更新说明浮层卸载异常
    }
    localReleaseNotesModal = null;
  }
  const confirmDlg = shadowRoot.getElementById('confirm-dialog') as HTMLDialogElement | null;
  if (confirmDlg?.open) confirmDlg.close();
  const logsDlg = shadowRoot.getElementById('server-logs-dialog') as HTMLDialogElement | null;
  if (logsDlg?.open) logsDlg.close();
  const docDlg = shadowRoot.getElementById('doc-preview-dialog') as HTMLDialogElement | null;
  if (docDlg?.open) docDlg.close();
  while (shadowRoot.firstChild) {
    shadowRoot.removeChild(shadowRoot.firstChild);
  }
}

function hasOpenDialog(): boolean {
  const confirmDlg = shadowRoot.getElementById('confirm-dialog') as HTMLDialogElement | null;
  const logsDlg = shadowRoot.getElementById('server-logs-dialog') as HTMLDialogElement | null;
  const docDlg = shadowRoot.getElementById('doc-preview-dialog') as HTMLDialogElement | null;
  const searchMountEl = shadowRoot.getElementById('insights-search-mount');
  const searchPreviewOpen = searchMountEl
    ? Array.from(searchMountEl.querySelectorAll('dialog')).some((dlg) => isDialogCurrentlyOpen(dlg))
    : false;
  return Boolean(
    confirmDlg?.open ||
    logsDlg?.open ||
    docDlg?.open ||
    searchPreviewOpen ||
    localReleaseNotesModal?.isOpen() ||
    evolutionView?.hasOpenDialog()
  );
}

return {
  unmount,
  setTheme: (theme: 'light' | 'dark') => {
    applyTheme(theme);
    if (localReleaseNotesModal) localReleaseNotesModal.setTheme(theme);
  },
  setHostHideEmail: applyHostHideEmail,
  selectTab: (tabId: string) => selectTab(tabId),
  refresh: () => refreshAll({ refreshInsights: true }),
  updateQuota: (quota: QuotaSnapshot | null) => {
    if (disposed) return;
    renderQuota(quota);
    if (quota?.history && typeof quota.history === 'object') {
      renderQuotaHistory(quota.history, { fromLiveUpdate: true });
    }
  },
  updateCacheStats: (stats: CacheStatsSnapshot | null) => {
    if (!disposed) {
      currentCacheStats = stats;
      renderCacheStatsTile();
    }
  },
  updateUpdateState: (updateState: any) => {
    if (!disposed && updateState) {
      renderUpdateState(updateState, '', false);
    }
  },
  updateSilentMode: (silentMode: SilentModeState | null) => {
    if (!disposed && silentMode) {
      renderSilentMode(silentMode);
    }
  },
  handleReminder: (payload: ReminderPayload | null) => {
    if (!disposed && payload) {
      setStatus(payload.title || payload.message || '收到会话缓存轻提醒');
    }
  },
  handleReminderCleared: () => {
    // 面板仅保留静默状态同步，不主动弹窗打扰
  },
  notifyEvolutionUpdated: (payload?: unknown) => {
    if (disposed) return;
    const event = payload as { action?: string; targetKind?: string } | undefined;
    if (event?.action === 'calibrationUndone' || event?.targetKind === 'tiangong_calibration') {
      refreshCalibratedSettings();
    }
    const candidate = payload && typeof payload === 'object' && 'summary' in (payload as Record<string, unknown>)
      ? (payload as Record<string, unknown>).summary
      : payload;
    if (candidate && typeof candidate === 'object' && 'inboxByStatus' in (candidate as Record<string, unknown>)) {
      lastEvolutionSummary = candidate as EvolutionSummaryPayload;
      updateEvolutionBadge(lastEvolutionSummary.inboxByStatus?.pending ?? 0);
    }
    if (evolutionView) {
      evolutionView.notifyEvolutionUpdated(payload);
    } else {
      pendingEvolutionRefresh = true;
    }
  },
  notifyPolicyUpdated: (payload?: unknown) => {
    if (disposed) return;
    if (evolutionView) {
      evolutionView.notifyPolicyUpdated(payload);
    } else {
      pendingEvolutionRefresh = true;
    }
  },
  notifyInsightsUpdated,
  notifySessionSearchUpdated,
  hasOpenDialog
};
}
