/**
 * 天工（TianGong）上下文洞察、单会话剖析与编队视图共享 TypeScript 类型契约
 * 与 `src/core/insights-contract.mjs` 保持严格一一对应（零运行时依赖、零 emoji）
 */

export type InsightsRpcMethod =
  | 'insights.overview'
  | 'insights.session'
  | 'insights.stepDetail'
  | 'insights.fleet'
  | 'insights.previewFile'
  | 'insights.sessionDelta'
  | 'insights.sessionHistory'
  | 'insights.sessionOverviewCard'
  | 'insights.searchSessions'
  | 'insights.searchStatus';

export type InsightsRange = 'cycle' | 'prev_cycle' | '1d' | '7d' | '30d';

export type InsightsSort = 'recent' | 'tokens' | 'context' | 'drops' | 'cost';

export type InsightsCoverage = 'all' | 'active' | 'archived';

export type OverviewPickField = 'skill' | 'tool' | 'command' | 'model' | 'category';

export interface OverviewPickFilter {
  field: OverviewPickField;
  value: string;
}

export type TimelineOverlayMetric = 'none' | 'duration' | 'tps' | 'cache';

export type DeltaBaseMode = 'step' | 'turn';

export type ToolSortMode = 'size' | 'count' | 'name';

export type FileSortMode = 'count' | 'lines' | 'latest' | 'path' | 'name';

export type ContextPlacementMode = 'all' | 'tab' | 'sidebar' | 'hide';

export type NumberFormatMode = 'en' | 'zh';

export type SessionHistoryPart = 'steps' | 'events' | 'files' | 'commands';

export type SessionTabId = 'chat' | 'context' | 'fleet';

export type TimelineGranularity = 'step' | 'turn';

export type TimelineMode = 'total' | 'delta';

export type FleetTabVisibility = 'always' | 'when-children' | 'hidden';

export type CacheDropCause =
  | 'prefix_rule_changed'
  | 'prefix_skill_changed'
  | 'prefix_plugin_changed'
  | 'prefix_mcp_changed'
  | 'settings_change'
  | 'compaction'
  | 'idle_ttl'
  | 'server_restart'
  | 'image_attachment'
  | 'upstream_eviction'
  | 'first_switch'
  | 'fork_cold_start';

export type ContextCategoryKey =
  | 'prefixLocal'
  | 'prefixHost'
  | 'user'
  | 'system'
  | 'skills'
  | 'thinking'
  | 'answer'
  | 'tools'
  | 'media'
  | 'free';

export type ContextCategoryTone =
  | 'indigo'
  | 'slate'
  | 'blue'
  | 'amber'
  | 'violet'
  | 'purple'
  | 'emerald'
  | 'cyan'
  | 'rose'
  | 'muted';

export interface ContextCategoryMeta {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
}

export type InsightsEventType =
  | 'cache_drop'
  | 'compaction'
  | 'model_switch'
  | 'skill_load'
  | 'subagent_spawn'
  | 'prefix_change'
  | 'settings_change'
  | 'fork_branch';

export interface WorkspaceRef {
  name: string;
  path: string;
}

export interface InsightsSettings {
  enabled: boolean;
  sessionTabsEnabled: boolean;
  resetTabOnConversationChange: boolean;
  fleetTabVisibility: FleetTabVisibility;
  defaultOverviewRange: InsightsRange;
  defaultTimelineGranularity: TimelineGranularity;
  defaultTimelineMode: TimelineMode;
  contextPlacement?: ContextPlacementMode;
  overviewAutoSteps?: number;
  defaultDeltaBase?: DeltaBaseMode;
  defaultToolSort?: ToolSortMode;
  defaultFileSort?: FileSortMode;
  contextJumpEnabled?: boolean;
  contextModalShortcut?: string;
  numberFormat?: NumberFormatMode;
  reminders?: RemindersSettings;
  search?: InsightsSearchSettings;
}

export interface InsightsSearchSettings {
  enabled: boolean;
  indexClaudeHistory: boolean;
}

export interface RemindersSettings {
  titleBadgeEnabled: boolean;
  systemNotificationEnabled: boolean;
  cacheIdleLeadMinutes: number;
  cooldownSec: number;
}

export interface UsageCostBreakdown {
  inputUsd: number;
  cacheUsd: number;
  outputUsd: number;
  totalUsd: number;
}

/* ============================================================================
 * 前缀指纹与缓存重建归因
 * ============================================================================ */

export type PrefixSourceKind = 'rule' | 'skill' | 'plugin' | 'mcp';

export interface PrefixFileRecord {
  path: string;
  displayPath: string;
  kind: PrefixSourceKind;
  bytes: number;
  estimatedTokens: number;
  mtimeMs: number;
  sha256: string;
}

export interface PrefixChangeItem {
  path: string;
  displayPath: string;
  kind: PrefixSourceKind;
  changeType: 'added' | 'modified' | 'removed';
  prevSha256: string;
  nextSha256: string;
  deltaBytes: number;
  deltaTokens: number;
  detectedAtMs: number;
}

export interface LocalPrefixKindSummary {
  tokens: number;
  bytes: number;
  count: number;
}

export interface LocalPrefixBreakdown {
  totalTokens: number;
  totalBytes: number;
  byKind: Record<PrefixSourceKind, LocalPrefixKindSummary>;
  files: PrefixFileRecord[];
}

export interface CacheDropAttribution {
  cause: CacheDropCause;
  label: string;
  confidence: 'high' | 'medium' | 'low';
  detail: string;
  changedFiles: PrefixChangeItem[];
  prevCtxTokens: number;
  currCtxTokens: number;
  estimatedWasteUsd: number;
}

/* ============================================================================
 * RPC 1: insights.overview（跨会话全局上下文洞察总览）
 * ============================================================================ */

export interface InsightsOverviewRequest {
  range?: InsightsRange;
  date?: string;
  startDate?: string;
  endDate?: string;
  coverage?: InsightsCoverage;
  pick?: OverviewPickFilter | null;
  workspace?: string;
  query?: string;
  sort?: InsightsSort;
  page?: number;
  pageSize?: number;
  forceRefresh?: boolean;
}

export interface InsightsOverviewKpi {
  sessionsCount: number;
  turnsCount: number;
  stepsCount: number;
  totalInputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  totalTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
}

export interface DailyLedgerBucket {
  date: string;
  sessionsCount: number;
  calls: number;
  turnsCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  totalTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
}

export interface HeatmapDayCell {
  date: string;
  calls: number;
  totalTokens: number;
  estimatedCostUsd: number;
  sessionsCount: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface RankedUsageItem {
  name: string;
  count: number;
  sharePct: number;
  extra?: string;
}

export interface ModelUsageBreakdown {
  model: string;
  label: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  cacheHitRatePct: number | null;
}

export interface CompositionSlice {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  tokens: number;
  sharePct: number;
}

export interface WorkspaceGroupSummary {
  name: string;
  path: string;
  sessionsCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  lastActiveMs: number;
}

export interface OverviewSessionCard {
  conversationId: string;
  title: string;
  workspaceName: string;
  workspacePath: string;
  model: string;
  modelLabel: string;
  status: string;
  isRunning: boolean;
  isChild: boolean;
  agentName: string;
  parentConversationId: string;
  childCount: number;
  turnsCount: number;
  stepsCount: number;
  latestCtxTokens: number;
  contextMaxTokens: number;
  contextFillPct: number | null;
  totalInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
  lastActiveMs: number;
  lastDropCause: CacheDropCause | null;
  miniComposition?: CompositionSlice[];
  lastUserMessage?: string;
  teamCostUsd?: number;
  teamTokens?: number;
  archived?: boolean;
  unpricedCalls?: number;
}

export interface OverviewBackfillProgress {
  totalFiles: number;
  scannedFiles: number;
  ready: boolean;
  percent: number;
}

export interface OverviewPricingSummary {
  unpricedModels: string[];
  unpricedCalls: number;
}

export interface InsightsQuotaCycleMeta {
  mode: 'cycle' | 'prev_cycle';
  available: boolean;
  fallbackRange?: '7d' | null;
  inferred?: boolean;
  poolKey?: 'gemini' | '3p';
  window: 'weekly';
  startMs: number;
  endMs: number;
  resetTimeMs: number;
  remainingPct?: number | null;
  usedPct?: number | null;
  active?: boolean;
  hasPreviousCycle?: boolean;
}

export interface InsightsOverviewResponse {
  schemaVersion: number;
  updatedAt: number;
  range: InsightsRange;
  quotaCycle?: InsightsQuotaCycleMeta | null;
  selectedDate: string;
  startDate?: string;
  endDate?: string;
  coverage?: InsightsCoverage;
  pick?: OverviewPickFilter | null;
  selectedWorkspace: string;
  query: string;
  sort: InsightsSort;
  kpi: InsightsOverviewKpi;
  dailySeries: DailyLedgerBucket[];
  heatmapDays: HeatmapDayCell[];
  topSkills: RankedUsageItem[];
  topTools: RankedUsageItem[];
  topCommands: RankedUsageItem[];
  models: ModelUsageBreakdown[];
  composition: CompositionSlice[];
  workspaces: WorkspaceGroupSummary[];
  sessions: OverviewSessionCard[];
  totalSessions: number;
  page: number;
  pageSize: number;
  backfill?: OverviewBackfillProgress;
  pricingSummary?: OverviewPricingSummary;
}

/* ============================================================================
 * RPC 2: insights.session（单会话上下文洞察明细）
 * ============================================================================ */

export interface InsightsSessionRequest {
  conversationId: string;
  granularity?: TimelineGranularity;
  forceRefresh?: boolean;
}

export interface SessionHeaderMeta {
  conversationId: string;
  title: string;
  workspaceName: string;
  workspacePath: string;
  workspaceUris: string[];
  model: string;
  modelLabel: string;
  status: string;
  isRunning: boolean;
  isChild: boolean;
  agentName: string;
  parentConversationId: string;
  createdAtMs: number | null;
  lastActiveMs: number | null;
  childCount: number;
  isForked?: boolean;
  forkParentConversationId?: string;
  forkAtStepIndex?: number | null;
  forkNoticeStepIndex?: number | null;
}

export interface SessionTimingSpan {
  kind: 'model' | 'tool' | 'idle';
  startMs: number;
  endMs: number;
  durationMs: number;
  stepIndex: number | null;
  label?: string;
}

export interface SessionToolSummaryItem {
  name: string;
  source: string;
  count: number;
  errorCount: number;
  estimatedTokens: number;
  sampleArgKeys: string[];
}

export interface SessionStats {
  turnsCount: number;
  generationsCount: number;
  stepsCount: number;
  estimatedCostUsd: number;
  costBreakdown: UsageCostBreakdown;
  totalInputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  totalDurationMs: number;
  modelDurationMs: number;
  toolDurationMs: number;
  avgTtftMs: number | null;
  avgStreamingMs: number | null;
  avgTps?: number | null;
  idleWaitMs?: number;
  activeDurationMs?: number;
  unpricedCalls?: number;
  unpricedModels?: string[];
  pricingNote?: string;
  timingSpans?: SessionTimingSpan[];
  toolSummary?: SessionToolSummaryItem[];
  inheritedCostUsd?: number;
  inheritedGenerationsCount?: number;
  inheritedStepsCount?: number;
}

export interface ContextCompositionChild {
  label: string;
  tokens: number;
}

export interface NativeContextCategoryGroup {
  label: string;
  tokens: number;
  children: ContextCompositionChild[];
}

export interface ContextCompositionSegment {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  tokens: number;
  sharePct: number;
  estimated: boolean;
  detail?: string;
  children?: ContextCompositionChild[];
}

export interface SessionComposition {
  authoritativeUsedTokens: number;
  contextMaxTokens: number;
  fillPct: number | null;
  staticPrefixTotalTokens: number;
  localPrefixTokens: number;
  hostPrefixTokens: number;
  segments: ContextCompositionSegment[];
  localPrefixFiles: PrefixFileRecord[];
  nativeBreakdown: NativeContextCategoryGroup[];
  compactThresholdTokens?: number;
  reservedOutputTokens?: number;
  headroomTokens?: number;
  prefixSnapshotSource?: 'historical' | 'current';
}

export interface SessionEventFlag {
  id: string;
  type: InsightsEventType;
  label: string;
  tsMs: number;
  stepIndex: number | null;
  generationIdx: number | null;
  turnIndex: number | null;
  severity: 'info' | 'warn' | 'danger';
  summary: string;
  cause?: CacheDropCause;
  attribution?: CacheDropAttribution | null;
  changedFiles?: PrefixChangeItem[];
  deltaTokens?: number;
  meta?: Record<string, string | number | boolean | null>;
}

export interface SessionTimelinePoint {
  index: number;
  turnIndex: number;
  generationIdx: number;
  stepIndex: number | null;
  stepIndices: number[];
  tsMs: number;
  model: string;
  modelLabel: string;
  totalCtxTokens: number;
  deltaCtxTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  ttftMs: number | null;
  streamingMs: number | null;
  retries: number;
  durationMs?: number | null;
  tps?: number | null;
  idleWaitMs?: number;
  byCategory: Partial<Record<ContextCategoryKey, number>>;
  deltaByCategory: Partial<Record<ContextCategoryKey, number>>;
  summaryLines: string[];
  events: SessionEventFlag[];
  milestones?: Array<{ kind: string; label: string; severity?: 'info' | 'warn' | 'danger' }>;
  isInherited?: boolean;
}

export type ContextStepRole = 'user' | 'system' | 'assistant' | 'tool' | 'checkpoint';

export interface ContextBrowserStepSummary {
  stepIndex: number;
  turnIndex: number;
  generationIdx: number | null;
  stepType: string;
  category: ContextCategoryKey;
  status: string;
  tsMs: number | null;
  durationMs: number | null;
  role: ContextStepRole;
  title: string;
  preview: string;
  estimatedTokens: number;
  deltaTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  toolName?: string;
  toolNames?: string[];
  hasMedia: boolean;
  mediaCount: number;
  hasError: boolean;
  hasTruncatedContent: boolean;
  hasFullDetail: boolean;
  isInherited?: boolean;
  isForkNotice?: boolean;
}

export interface FileActivityOperation {
  stepIndex: number;
  tsMs: number | null;
  op: 'read' | 'write' | 'edit' | 'search' | 'image';
  toolName: string;
  linesAdded: number;
  linesRemoved: number;
  detail?: string;
}

export interface FileActivityItem {
  path: string;
  displayPath: string;
  name: string;
  reads: number;
  writes: number;
  edits: number;
  searches: number;
  images: number;
  totalOps: number;
  linesAdded: number;
  linesRemoved: number;
  lastStepIndex: number;
  lastTsMs: number | null;
  previewable: boolean;
  operations?: FileActivityOperation[];
}

export interface CommandExecutionItem {
  stepIndex: number;
  tsMs: number | null;
  program: string;
  command: string;
  cwd: string;
  durationMs: number | null;
  exitCode: number | null;
  status: 'ok' | 'error' | 'running' | 'unknown';
  outputPreview?: string;
  hasOutput?: boolean;
  isSlow?: boolean;
  isBackground?: boolean;
}

export interface CommandProgramSummary {
  program: string;
  count: number;
  errorCount: number;
  totalDurationMs: number;
}

export interface SessionCommandActivity {
  totalCommands: number;
  errorCount: number;
  slowCount?: number;
  backgroundCount?: number;
  attention?: CommandExecutionItem[];
  programs: CommandProgramSummary[];
  executions: CommandExecutionItem[];
}

export interface InsightsSessionAvailability {
  hasDb: boolean;
  hasTranscript: boolean;
  hasFullTranscript: boolean;
}

export interface InsightsSessionPagination {
  stepsTotal: number;
  stepsTruncated: boolean;
  stepsNextBefore?: number | null;
  eventsTotal: number;
  eventsTruncated: boolean;
  commandsTotal: number;
  commandsTruncated: boolean;
  filesTotal: number;
  payloadTrimmed?: boolean;
  responseBytesEstimate?: number;
}

export type SessionGuardInjectionChannel =
  | 'swarm_table'
  | 'live_verify'
  | 'daily_review'
  | 'ui_craft'
  | 'sculta_3d';

export interface SessionGuardInjectionItem {
  channel: SessionGuardInjectionChannel;
  label: string;
  detail: string;
  preset?: string;
  signal?: string;
  mode?: string;
  compactionCount?: number;
  injectedAtMs?: number | null;
}

export interface SessionGuardOverrideItem {
  key: 'quotaGuard' | 'liveVerification' | 'dailyReview' | 'uiCraft' | 'sculta3d';
  label: string;
  mode: string;
  detail: string;
}

export interface SessionGuardWindDownState {
  level: 'none' | 'soft_freeze' | 'hard_wind_down';
  label: string;
  active: boolean;
  trigger5h?: boolean;
  triggerWeekly?: boolean;
  tsMs?: number | null;
  resetTimeMs?: number | null;
}

export type UiCraftEffectiveMode = 'default' | 'audit_only' | 'inject_only' | 'off';
export type Sculta3dEffectiveMode = 'default' | 'manual_only' | 'off';

export interface SessionGuardContextSnapshot {
  onDemandInjections: SessionGuardInjectionItem[];
  nonDefaultOverrides: SessionGuardOverrideItem[];
  escapeHatches: string[];
  windDownState: SessionGuardWindDownState;
  uiCraftMode: UiCraftEffectiveMode;
  sculta3dMode?: Sculta3dEffectiveMode;
  activeUiCraftPreset?: string;
  hasAnyActiveSignal: boolean;
}

export interface InsightsSessionResponse {
  schemaVersion: number;
  found: boolean;
  meta: SessionHeaderMeta | null;
  stats: SessionStats | null;
  composition: SessionComposition | null;
  timeline: SessionTimelinePoint[];
  events: SessionEventFlag[];
  steps: ContextBrowserStepSummary[];
  fileActivity: FileActivityItem[];
  commandActivity: SessionCommandActivity;
  available: InsightsSessionAvailability;
  pagination?: InsightsSessionPagination;
  guardContext?: SessionGuardContextSnapshot | null;
}

/* ============================================================================
 * RPC 3: insights.stepDetail（上下文浏览器按需展开步骤全文）
 * ============================================================================ */

export interface InsightsStepDetailRequest {
  conversationId: string;
  stepIndex: number;
  includeFull?: boolean;
}

export interface StepToolCallDetail {
  id?: string;
  name: string;
  argsText: string;
  resultText?: string;
  isError?: boolean;
  truncated?: boolean;
}

export interface StepMediaAttachment {
  name: string;
  mimeType: string;
  path: string;
  bytes: number;
  previewable: boolean;
}

export interface StepTokenUsageSummary {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  estimatedTokens: number;
}

export interface InsightsStepDetailResponse {
  schemaVersion: number;
  found: boolean;
  conversationId: string;
  stepIndex: number;
  stepType: string;
  category: ContextCategoryKey;
  role: ContextStepRole;
  status: string;
  tsMs: number | null;
  durationMs: number | null;
  model: string;
  text: string;
  thinking: string;
  toolCalls: StepToolCallDetail[];
  toolOutput: string;
  media: StepMediaAttachment[];
  truncated: boolean;
  source: 'transcript' | 'transcript_full' | 'sqlite_only';
  tokens: StepTokenUsageSummary;
}

/* ============================================================================
 * RPC 4: insights.fleet（多 Agent 编队拓扑、泳道、任务与消息流）
 * ============================================================================ */

export interface InsightsFleetRequest {
  conversationId: string;
  forceRefresh?: boolean;
}

export type FleetMemberKind = 'root' | 'swarm_worker' | 'subagent' | 'monitor' | 'narrator';

export interface FleetMemberNode {
  conversationId: string;
  parentConversationId: string;
  agentName: string;
  displayName: string;
  title: string;
  kind: FleetMemberKind;
  depth: number;
  isSelf: boolean;
  isRoot: boolean;
  status: string;
  isRunning: boolean;
  killed: boolean;
  model: string;
  modelLabel: string;
  stepsCount: number;
  turnsCount: number;
  ctxTokens: number;
  contextMaxTokens: number;
  contextFillPct: number | null;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  startedAtMs: number | null;
  lastActiveMs: number | null;
  activeDurationMs: number;
  lastReplyPreview?: string;
  initialPromptPreview?: string;
  unpricedCalls?: number;
  dataTruncated?: boolean;
}

export interface FleetEdge {
  fromId: string;
  toId: string;
  kind: 'spawn' | 'message';
  label?: string;
  count?: number;
}

export interface FleetTaskItem {
  id: string;
  title: string;
  status: string;
  owner: string;
  group: string;
  dependencies: string[];
  detail?: string;
  writeScopes?: string[];
  source?: 'swarm_plan' | 'delegation';
  stepIndex?: number | null;
}

export interface FleetSwimlaneSpan {
  conversationId: string;
  agentName: string;
  startMs: number;
  endMs: number;
  status: 'running' | 'idle' | 'killed';
  label: string;
}

export interface FleetMessageEvent {
  id: string;
  tsMs: number;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  kind: 'swarm_add' | 'swarm_post' | 'invoke_subagent' | 'send_message' | 'status';
  summary: string;
  stepIndex: number | null;
}

export interface FleetSummaryMetrics {
  totalMembers: number;
  runningCount: number;
  idleCount: number;
  killedCount: number;
  totalTokens: number;
  totalCostUsd: number;
  avgCacheHitRatePct: number | null;
  dataTruncated?: boolean;
}

export interface FleetBlueprintScopeAudit {
  phaseId: string;
  totalChanged: number;
  inScopeCount: number;
  outOfScopeCount: number;
  outOfScope: string[];
}

export interface FleetBlueprintPhaseSummary {
  id: string;
  title: string;
  status: string;
  baselineCommit: string;
  sliceCount: number;
  completedSliceCount: number;
  inReviewSliceCount?: number;
  reviewRounds: number;
  reviewCleanZero: boolean;
  verifyMode: string;
  stages: {
    freeze: string;
    build: string;
    review: string;
    verify: string;
    land: string;
  };
}

export interface FleetBlueprintScheduleSummary {
  lines?: string[];
  ready: Array<{ id: string; phaseId: string; owner: string; kind?: string }>;
  inProgress: Array<{ id: string; phaseId: string; owner: string }>;
  inReview: Array<{ id: string; phaseId: string; owner: string }>;
  blocked: Array<{ id: string; phaseId: string; reason: string }>;
  activeResources: Array<{ resource: string; holderId: string; owner: string }>;
  frozenContracts: string[];
}

export interface FleetBlueprintSummary {
  version?: number;
  id: string;
  kind: 'engineering' | 'research';
  status: string;
  projectTitle: string;
  goal: string;
  workspaceMode: string;
  relayLinked: boolean;
  coordinatorWriteLocked?: boolean;
  generation?: number;
  confirmationReasons: string[];
  envGaps: string[];
  activePhaseId: string;
  activePhaseIds?: string[];
  incompleteGates: string[];
  scheduleSummary?: FleetBlueprintScheduleSummary | null;
  scopeAudit: FleetBlueprintScopeAudit | null;
  phases: FleetBlueprintPhaseSummary[];
}

export interface InsightsFleetResponse {
  schemaVersion: number;
  found: boolean;
  anchorConversationId: string;
  rootConversationId: string;
  hasSwarmPlan: boolean;
  swarmPlanPath: string;
  blueprint?: FleetBlueprintSummary | null;
  dataTruncated?: boolean;
  summary: FleetSummaryMetrics;
  members: FleetMemberNode[];
  edges: FleetEdge[];
  tasks: FleetTaskItem[];
  swimlanes: FleetSwimlaneSpan[];
  messages: FleetMessageEvent[];
}

/* ============================================================================
 * RPC 5: insights.previewFile（工作区代码 / Markdown / 会话图片只读预览）
 * ============================================================================ */

export interface InsightsPreviewFileRequest {
  conversationId: string;
  filePath: string;
  workspaceRoot?: string;
}

export type PreviewFileErrorCode =
  | 'OUT_OF_BOUNDS'
  | 'NOT_FOUND'
  | 'TOO_LARGE'
  | 'BINARY_UNSUPPORTED'
  | 'INVALID_PATH';

export interface InsightsPreviewFileResponse {
  schemaVersion: number;
  ok: boolean;
  error?: string;
  code?: PreviewFileErrorCode;
  path: string;
  displayPath: string;
  name: string;
  kind: 'code' | 'markdown' | 'image' | 'text';
  language: string;
  mimeType: string;
  bytes: number;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
  lineCount?: number;
}

/* ============================================================================
 * CDP 前端 Redux 实时状态与会话三 Tab 控制器契约
 * ============================================================================ */

export interface LiveConversationSummary {
  conversationId: string;
  title: string;
  status: string;
  isRunning: boolean;
  notFullyIdle: boolean;
  killed: boolean;
  stepCount: number;
  agentName: string;
  parentConversationId: string;
  workspaceUris: string[];
  lastModifiedMs: number;
  unread: boolean;
}

export interface SessionTabBadgeState {
  conversationId: string;
  ctxFillPct: number | null;
  cacheHitRatePct: number | null;
  hasUnexpectedDrop: boolean;
  fleetMemberCount: number;
  fleetRunningCount: number;
}

export interface PreviewDrawerRequest {
  kind: 'file' | 'agent';
  title: string;
  conversationId: string;
  filePath?: string;
  workspaceRoot?: string;
  targetConversationId?: string;
}

/* ============================================================================
 * RPC 6-8: 历史快照对比、游标分页与右侧轻量概览卡
 * ============================================================================ */

export interface InsightsSessionDeltaRequest {
  conversationId: string;
  seq: number | null;
  baseSeq?: number | null;
  baseMode?: DeltaBaseMode;
}

export interface SessionDeltaCategoryDiff {
  key: ContextCategoryKey;
  label: string;
  tokens: number;
  baseTokens: number;
  deltaTokens: number;
  addedCount: number;
  removedCount: number;
}

export interface InsightsSessionDeltaResponse {
  schemaVersion: number;
  found: boolean;
  conversationId: string;
  seq: number | null;
  baseSeq: number | null;
  approximate: boolean;
  totalTokens: number;
  baseTotalTokens: number;
  tokenUp: number;
  tokenDown: number;
  netDeltaTokens: number;
  snapshotSteps: ContextBrowserStepSummary[];
  addedSteps: ContextBrowserStepSummary[];
  removedSteps: ContextBrowserStepSummary[];
  categoryDiffs: SessionDeltaCategoryDiff[];
}

export interface InsightsSessionHistoryRequest {
  conversationId: string;
  part: SessionHistoryPart;
  beforeStepIndex?: number | null;
  limit?: number;
}

export interface InsightsSessionHistoryResponse {
  schemaVersion: number;
  found: boolean;
  conversationId: string;
  part: SessionHistoryPart;
  total: number;
  hasMore: boolean;
  nextBeforeStepIndex: number | null;
  items: unknown[];
}

export interface InsightsSessionOverviewCardRequest {
  conversationId: string;
}

export interface InsightsSessionOverviewCardSegment {
  key: string;
  label: string;
  tone: string;
  tokens: number;
  sharePct: number;
  detail?: string;
  children?: Array<{ label: string; tokens: number }>;
}

export interface InsightsSessionOverviewCardResponse {
  schemaVersion: number;
  found: boolean;
  conversationId: string;
  usedTokens: number;
  maxTokens: number;
  freeTokens: number;
  fillPct: number | null;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  segments: InsightsSessionOverviewCardSegment[];
  counts: {
    tools: number;
    commands: number;
    skills: number;
    subagents: number;
  };
}

export interface SessionTabsController {
  version: string;
  active: boolean;
  getActiveTab: () => SessionTabId;
  setActiveTab: (tab: SessionTabId) => void;
  getCurrentConversationId?: () => string;
  openPreviewDrawer?: (req: PreviewDrawerRequest) => void;
  closePreviewDrawer?: () => void;
  focusStepInContext?: (stepIndex: number, section?: 'browser' | 'files' | 'commands' | 'events') => void;
  openContextModal?: () => void;
  closeContextModal?: () => void;
}

export type InsightsHostCaller = (
  method: InsightsRpcMethod | string,
  params?: Record<string, unknown>,
  timeoutMs?: number
) => Promise<any>;

/* ============================================================================
 * v0.21.0 W4 演进收件箱、跨端记忆库、画像策略、静默 1h、服务编排、提醒与诊断契约
 * ============================================================================ */

export type EvolutionRpcMethod =
  | 'evolution.getSummary'
  | 'evolution.listInbox'
  | 'evolution.previewReminders'
  | 'evolution.previewChange'
  | 'evolution.proposeChange'
  | 'evolution.getGuardOptions'
  | 'evolution.listRulePatches'
  | 'evolution.cancelRulePatch'
  | 'evolution.applyRulePatchNow'
  | 'evolution.undoRulePatch'
  | 'evolution.listCalibrations'
  | 'evolution.undoCalibration'
  | 'evolution.decideProposal'
  | 'evolution.listMemories'
  | 'evolution.upsertMemory'
  | 'evolution.updateMemoryStatus'
  | 'evolution.runMiningNow'
  | 'evolution.runSemanticEvolveNow'
  | 'evolution.reconsider'
  | 'evolution.listReports'
  | 'evolution.getReport'
  | 'evolution.getDashboard'
  | 'evolution.syncMemoriesNow'
  | 'evolution.getConsoleState'
  | 'evolution.resyncMemoryFiles'
  | 'evolution.discardMemoryFileEdit'
  | 'evolution.getMemoryDetail'
  | 'evolution.editMemory'
  | 'evolution.deleteMemory'
  | 'evolution.setMemoryPinned'
  | 'evolution.setMemoryTier'
  | 'evolution.rollbackRevision'
  | 'evolution.convertExternalMemory'
  | 'evolution.markExternalDuplicate'
  | 'external.getStatus'
  | 'external.setEnabled'
  | 'external.linkProject'
  | 'external.dismissHint'
  | 'external.syncNow'
  | 'external.listProjectRuleHints'
  | 'external.addProjectRuleReference'
  | 'skills.getStatus'
  | 'skills.setHostEnabled'
  | 'skills.generateNow'
  | 'skills.adopt'
  | 'skills.preview'
  | 'rules.getStatus'
  | 'rules.connect'
  | 'rules.disconnect'
  | 'rules.cancelPending'
  | 'migration.getStatus'
  | 'migration.acknowledgeRepo'
  | 'review.getChecklist';

export type PolicyRpcMethod =
  | 'policy.getEffective'
  | 'policy.setProfile'
  | 'policy.dismissLightModeSuggestion';

export type SilentRpcMethod =
  | 'silent.getState'
  | 'silent.enable'
  | 'silent.clear';

export type DevServersExtendedRpcMethod =
  | 'servers.saveGroups'
  | 'servers.startGroup'
  | 'servers.stopGroup'
  | 'servers.findPortOwner'
  | 'servers.killPortOwner';

export type PanelExtendedRpcMethod =
  | 'panel.importSettings'
  | 'panel.refreshModelCatalog'
  | 'panel.exportDiagnostics'
  | 'panel.ackReminder'
  | 'panel.catRideDragonDoctor'
  | 'panel.catRideDragonRuns';

export type CatRideDragonReasoningEffort = '' | 'low' | 'medium' | 'high' | 'xhigh';
export type CatRideDragonProxyMode = 'inherit_system' | 'none';
export type CatRideDragonSandbox = 'workspace-write' | 'read-only';
export type CatRideDragonWorkspaceMode = 'in-place' | 'worktree' | 'patch-only';
export type CatRideDragonLoginStatus = 'logged_in' | 'not_logged_in' | 'unknown';

export interface CatRideDragonSettings {
  schemaVersion: number;
  enabled: boolean;
  autoInjectEnabled: boolean;
  stopGuardEnabled: boolean;
  adapter: 'codex-exec';
  codexPath: string;
  defaultModel: string;
  defaultReasoningEffort: CatRideDragonReasoningEffort;
  proxyMode: CatRideDragonProxyMode;
  defaultSandbox: CatRideDragonSandbox;
  defaultWorkspaceMode: CatRideDragonWorkspaceMode;
  disableCodexMcp: boolean;
  autoDeleteThreadOnClose: boolean;
  extraDenyReadGlobs: string[];
  timeoutSec: number;
  maxRounds: number;
  maxDiffFiles: number;
  maxDiffLines: number;
  runHygieneAudit: boolean;
  syncBlueprint: boolean;
}

export interface CatRideDragonDoctorResponse {
  ok: boolean;
  busy?: boolean;
  checkedAt: string;
  nodeVersion: string;
  gitVersion: string;
  codexVersion: string;
  codexFound: boolean;
  loginStatus: CatRideDragonLoginStatus;
  windowsSandbox: string;
  proxyMode: string;
  guidance: string[];
  warnings?: string[];
  error?: string;
}

export interface CatRideDragonRunItem {
  runId: string;
  wsHash: string;
  workspaceName: string;
  round: number;
  maxRounds?: number;
  status: string;
  workspaceMode?: string;
  sandbox?: string;
  changedFilesCount: number;
  durationMs: number;
  updatedAt: string;
  rollbackCommand: string;
  artifactsDir: string;
  summary?: string;
  reason?: string;
  archived?: boolean;
}

export interface CatRideDragonRunsResponse {
  ok: boolean;
  runs: CatRideDragonRunItem[];
  complete?: boolean;
  total: number;
  totalAll?: number;
  limit: number;
  truncated?: boolean;
  error?: string;
}

export interface CatRideDragonStatusResponse {
  ok: boolean;
  summary: {
    scope: 'all-local-workspaces' | 'filtered';
    switches: { globalEnabled: boolean; moduleEnabled: boolean; stopGuardEnabled: boolean } | null;
    complete: boolean;
    total: number | null;
    pending: number | null;
    running: number | null;
  };
  runs: Pick<CatRideDragonRunItem, 'workspaceName' | 'status' | 'round' | 'maxRounds' |
    'changedFilesCount' | 'durationMs' | 'archived'>[];
}

export interface ForkMeta {
  forkOrigin: string;
  forkSchemaVersion: number;
  repository: string;
  repositoryUrl: string;
  upstreamRepo: string;
  upstreamRepository: string;
  upstreamRepositoryUrl: string;
  upstreamBaseVersion: string;
}

export interface PanelStatePayload {
  version: string;
  repositoryUrl: string;
  upstreamRepositoryUrl?: string;
  forkMeta?: ForkMeta;
  dataDir: string;
  settings: Record<string, unknown>;
}

export type EvolutionTargetKind =
  | 'memory_private'
  | 'memory_shared'
  | 'memory_stack'
  | 'memory_global'
  | 'memory_update'
  | 'tier_change'
  | 'rule_patch'
  | 'hygiene_rule'
  | 'checklist_item'
  | 'skill_draft'
  | 'tiangong_calibration'
  | 'stale_cleanup';

export type EvolutionMemoryScope =
  | 'project_private'
  | 'project_shared'
  | 'stack'
  | 'global';

export type EvolutionMemoryStatus = 'active' | 'stale' | 'archived';

export type EvolutionInboxStatus = 'pending' | 'approved' | 'rejected';

export type ProjectProfileName = 'heavy_engineering' | 'light_mode';

export type PolicySourceLayer = 'global' | 'profile' | 'repo' | 'private';

export interface EvolutionCodeAnchor {
  file: string;
  line: number;
  snippet: string;
  pkg?: string;
}

export interface EvolutionInboxItem {
  id: number;
  createdMs: number;
  workspaceHash: string;
  workspaceName?: string;
  workspaceRoot?: string;
  targetKind: EvolutionTargetKind;
  title: string;
  rationale: string;
  evidence: Record<string, unknown>;
  draftPayload: Record<string, unknown>;
  commandReminders?: string[];
  dedupeKey: string;
  estimatedTokenTax: number | null;
  status: EvolutionInboxStatus;
  decidedMs: number | null;
  /** 记忆修订提案（memory_update）附带的目标记忆当前内容，用于显示 diff */
  memoryBefore?: EvolutionMemorySnapshot | null;
}

export interface EvolutionMemoryTrigger {
  kind: string;
  value: string;
  evidence?: Record<string, unknown>;
}

export interface EvolutionMemorySnapshot {
  fingerprintCount?: number;
  reviewDueMs?: number | null;
  duplicateOf?: EvolutionDuplicateOf | null;
  id?: number;
  title?: string;
  memoryType?: string;
  scope?: string;
  description?: string;
  body?: string;
  why?: string;
  howToApply?: string;
  hosts?: string[];
  triggers?: EvolutionMemoryTrigger[];
  tier?: string;
  pinned?: boolean;
  status?: string;
}

export interface EvolutionDuplicateOf {
  memoryId?: number;
  filePath?: string;
  section?: string;
  note?: string;
  markedAt?: number;
}

export interface EvolutionMemoryItem {
  sharedVersion?: string;
  id: number;
  scope: EvolutionMemoryScope;
  workspaceHash: string;
  workspaceName?: string;
  workspaceRoot?: string;
  stackTag: string;
  sourceType: 'native' | 'external' | string;
  category: string;
  title: string;
  guidance: string;
  pathGlobs: string[];
  errorSignatures: string[];
  keywords: string[];
  codeAnchors: EvolutionCodeAnchor[];
  sourceEvidence: Record<string, unknown>;
  status: EvolutionMemoryStatus;
  hitCount: number;
  lastHitMs: number | null;
  lastUsedMs?: number;
  rankScore?: number;
  createdMs: number;
  updatedMs: number;
  memoryType?: string;
  description?: string;
  why?: string;
  howToApply?: string;
  hosts?: string[];
  tier?: string;
  pinned?: boolean;
  health?: string;
  governance?: string;
  filePath?: string;
  externalRef?: string;
  externalState?: string;
  duplicateOf?: EvolutionDuplicateOf | null;
  reviewDueMs?: number | null;
  triggers?: EvolutionMemoryTrigger[];
  snippet?: string;
}

export interface EvolutionSignalsBreakdown {
  deterministicPending: number;
  evolvePending: number;
  byTypeUnprocessed: {
    cmd_fail: number;
    cmd_fail_then_fix: number;
    repeat_file_edit: number;
    gate_intercept: number;
    inject: number;
    inject_outcome: number;
    escape_hatch: number;
    other: number;
  };
}

export interface EvolutionTopWorkspaceHint {
  workspaceHash: string;
  workspaceRoot: string;
  name: string;
  evolvePending: number;
}

export interface EvolutionSummaryPayload {
  dbExists: boolean;
  workspaceHash?: string;
  globalInboxPending?: number;
  signalsTotal: number;
  signalsUnprocessed: number;
  signalsBreakdown?: EvolutionSignalsBreakdown;
  topEvolveWorkspace?: EvolutionTopWorkspaceHint | null;
  evolveSuggestThreshold?: number;
  memoriesByStatus: {
    active: number;
    stale: number;
    archived: number;
  };
  inboxByStatus: {
    pending: number;
    approved: number;
    rejected: number;
  };
  exclusiveLockActive: boolean;
  maintainerStatus?: {
    enabled: boolean;
    frictionCollectionEnabled: boolean;
    running: boolean;
    lastRunAt: number;
    lastOkAt: number;
    lastMergeAt: number;
    lastCollectAt: number;
    lastMiningAt: number;
    lastAnchorAuditAt: number;
    lastPruneAt: number;
    lastBridgeAt: number;
    lastError: string;
    lastSummary: string;
    observedWorkspacesCount: number;
  } | null;
  observedWorkspaces?: Array<{
    workspaceRoot: string;
    workspaceHash: string;
    name: string;
  }>;
}

export interface EffectivePolicySourceEntry {
  key: string;
  label: string;
  value: unknown;
  defaultValue: unknown;
  source: PolicySourceLayer;
}

export interface LightModeSuggestion {
  shouldSuggest: boolean;
  code?: 'no_git' | 'docs_only' | string;
  reason: string;
}

export interface WorkspacePolicySnapshot {
  workspaceRoot: string;
  workspaceHash: string;
  profile: ProjectProfileName;
  profileSource: PolicySourceLayer;
  stackTags: string[];
  hasRepoConfig: boolean;
  hasPrivateOverlay: boolean;
  repoConfigPath: string;
  privatePolicyPath: string;
  deniedKeys: string[];
  relaxedKeys: string[];
  ignoredKeys: string[];
  entries: EffectivePolicySourceEntry[];
  lightModeSuggestion: LightModeSuggestion;
}

export interface SilentModeState {
  active: boolean;
  untilMs: number;
  setAt: number;
  remainingMs: number;
}

export interface ReminderPayload {
  id: string;
  kind: 'cache_idle';
  conversationId: string;
  ctxTokens: number;
  idleMinutes: number;
  lastRequestMs: number;
  model: string;
  isActive: boolean;
  titleBadgeEnabled: boolean;
  systemNotificationEnabled: boolean;
  title: string;
  message: string;
  createdAt: number;
  unreadCount?: number;
}

export interface ReminderUnreadState {
  unreadCount: number;
  items: ReminderPayload[];
}

export interface PortOwnerInfo {
  port: number;
  pid: number;
  processName: string;
  commandLine?: string;
  commandSummary?: string;
}

export interface PortOwnerLookupResponse {
  ok: boolean;
  found: boolean;
  port: number;
  owner: PortOwnerInfo | null;
}

export interface DevServerReadyCheckConfig {
  type: 'http' | 'logRegex';
  path?: string;
  expectStatus?: [number, number];
  timeoutSec?: number;
  pattern?: string;
}

export interface DevServerAutoRestartConfig {
  enabled: boolean;
  maxRetries: number;
  backoffMs: number;
  maxBackoffMs: number;
}

export interface DevServerGroupStartResult {
  ok: boolean;
  group: string;
  order: string[];
  started: string[];
  remaining: string[];
  failed: {
    name: string;
    code: string;
    error: string;
  } | null;
}

export interface DiagnosticsBundlePayload {
  schemaVersion: number;
  generatedAt: number;
  version: string;
  platform: string;
  nodeVersion: string;
  sidecar: Record<string, unknown>;
  cdp: Record<string, unknown>;
  evolution: {
    dbExists: boolean;
    recentRuns?: Array<{
      runId: number; startedMs: number; automatic: boolean; bound: boolean; agentApi?: boolean;
      kind: string; status: string; reason: string;
    }>;
    signalsTotal: number;
    signalsUnprocessed: number;
    memoriesByStatus: Record<string, number>;
    inboxByStatus: Record<string, number>;
    exclusiveLockActive: boolean;
  };
  silentMode: SilentModeState;
  settingsSummary: Record<string, unknown>;
  recentEvents: Array<Record<string, unknown>>;
}

export interface DiagnosticsExportResponse {
  ok: boolean;
  fileName: string;
  filePath: string;
  generatedAt: number;
  diagnostics: DiagnosticsBundlePayload;
}

/* ============================================================================
 * 跨会话 / 跨端全文检索（search-fts.db）与 Sculta 注入统计契约（v0.22.0）
 * ============================================================================ */

export type SessionSearchSource = 'antigravity' | 'claude';

export type SessionSearchRole = 'user' | 'assistant' | 'command' | 'error';

export interface SessionSearchRequest {
  query: string;
  sources?: SessionSearchSource[];
  workspaceRoot?: string;
  fromMs?: number;
  toMs?: number;
  onlyErrors?: boolean;
  onlyCommands?: boolean;
  limit?: number;
  offset?: number;
}

export interface SessionSearchItem {
  id: number;
  source: SessionSearchSource;
  conversationId: string;
  turnIndex: number;
  ts: number;
  workspacePath: string;
  role: SessionSearchRole;
  title: string;
  snippet: string;
  highlight: Array<[number, number]>;
  body: string;
  cmdOrErr: string;
  filePaths: string[];
  sourcePath: string;
}

export interface SessionSearchIndexStatus {
  enabled: boolean;
  ftsAvailable: boolean;
  claudeEnabled: boolean;
  indexing: boolean;
  totalDocs: number;
  totalFiles: number;
  agFiles: number;
  claudeFiles: number;
  lastIndexMs: number;
  lastPruneMs: number;
  dbBytes: number;
  workspaces: string[];
}

export interface SessionSearchResponse {
  total: number;
  hasMore: boolean;
  ftsAvailable: boolean;
  degradedLike: boolean;
  indexStatus: SessionSearchIndexStatus;
  items: SessionSearchItem[];
}

export interface SessionSearchStatusResponse {
  ok: boolean;
  status: SessionSearchIndexStatus;
}

export interface ScultaInjectStats {
  totalInjects: number;
  editedCount: number;
  noEditCount: number;
  pendingCount: number;
  adoptionRatePct: number | null;
  lastInjectAt: number;
}

export interface SessionSearchViewOptions {
  callHost: InsightsHostCaller;
  onNavigateConversation?: (conversationId: string) => void;
  onOpenSettings?: () => void;
  onToast?: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export interface SessionSearchViewHandle {
  refreshStatus: () => Promise<boolean>;
  focusInput: () => void;
  unmount: () => void;
}
