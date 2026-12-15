/**
 * 天工（TianGong）Native Bridge Sidecar 主入口（零第三方依赖）
 * - 统一托管跨工作区开发服务器进程树、CDP 会话概览面板桥接与本地环回控制面
 * - 写入 ${PLUGIN_DATA}/runtime/<pid>-<uuid>.json（0600 权限）并清理失效 PID 残留记录
 * - 监听 settings.json mtimeMs（2s 轮询）与 /settings/reload 实时同步挂载开关
 * - 优雅处理 SIGINT/SIGTERM，按 stopOnHostExit 策略安全回收托管子进程树
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireFileLockSync, atomicWriteFileSync } from '../core/atomic-fs.mjs';
import { readConversationSummaries, readQuotaHistory } from '../core/antigravity-db.mjs';
import {
  DEFAULT_ANCHOR_THROTTLE_MS,
  auditMemoryAnchors,
  recoverInboxFileApprovals,
  formatDeterministicMiningSummary,
  runDeterministicMining,
  triggerSemanticEvolveSession
} from '../core/evolution-engine.mjs';
import { exportEvolveRound } from '../core/evolve-round-export.mjs';
import { runEvolutionSchedule } from '../core/evolution-scheduler.mjs';
import { reviewMemories } from '../core/memory-review.mjs';
import {
  checkExclusiveLockSkip,
  consumeMemoryFeedbackSignals,
  getEvolutionSummary,
  mergePendingSignalsFile,
  pruneEvolutionStore,
  readMemoryIndex,
  rebuildAllMemoryIndexes,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  upsertProjectMemory
} from '../core/evolution-store.mjs';
import { GLOBAL_MEMORY_INDEX_KEY } from '../core/evolution-contract.mjs';
import { collectFrictionSignalsOnce } from '../core/friction-collector.mjs';
import { runMemoryAttribution } from '../core/memory-attribution.mjs';
import { runMemoryHealthAdjustment } from '../core/memory-health.mjs';
import { reviewCommandGuardResults } from '../core/command-guard-review.mjs';
import { applyGuardCorrections } from '../core/memory-tier-change.mjs';
import { processPendingRulePatches } from '../core/rule-patch.mjs';
import { parseWorkspaceUri } from '../core/insights-contract.mjs';
import { syncRepoSharedMemories } from '../core/repo-memory-sync.mjs';
import { processPendingResidentRuleChange } from '../core/resident-rule-link.mjs';
import { syncSkillLibrary } from '../core/skill-library.mjs';
import {
  EXTERNAL_DETECT_INTERVAL_MS,
  EXTERNAL_SOURCE_IDS,
  detectExternalSource,
  shouldDetectExternalSource,
  syncExternalSource
} from '../core/external-sources.mjs';
import { reconcileMemoryFiles } from '../core/memory-service.mjs';
import { runProductMigration } from '../core/product-migration.mjs';
import { hasLegacyDataToRelocate, relocateTiangongData } from '../core/data-relocation.mjs';
import { ensureRepoTiangongMigrated } from '../core/repo-tiangong.mjs';
import { evaluateLightModeSuggestion, resolveEffectivePolicy } from '../core/project-policy.mjs';
import { migrateLegacyQuotaStoreIfNeeded } from '../core/quota-store.mjs';
import { hydrateRuntimePricing, refreshPricingCache, startPricingSync } from '../core/pricing-store.mjs';
import { createReminderEngine } from '../core/reminder-engine.mjs';
import { getPluginDataDir, getSettingsPath, loadSettings } from '../core/settings.mjs';
import { getUpdateStatePath, readInstalledVersion, reconcileReleaseNotesState } from '../core/updater.mjs';
import { getRuntimeDir, listLiveRuntimeRecords, pruneStaleRuntimeRecords } from '../core/sidecar-client.mjs';
import { startQuotaSampler } from '../core/quota-sampler.mjs';
import { startCacheMonitor } from '../core/cache-monitor.mjs';
import { startContextLedgerMonitor } from '../core/context-ledger.mjs';
import { scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { startSessionSearchIndexer } from '../core/session-search-fts.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';
import { createServerSupervisor } from '../modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { createControlServer } from './control-server.mjs';

const SIDECAR_ID = 'tiangong-bridge';
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.28.0';
const DEFAULT_SETTINGS_POLL_MS = 2000;
const DEFAULT_EVOLUTION_MERGE_INTERVAL_MS = 60 * 1000;
const DEFAULT_EVOLUTION_COLLECT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_EVOLUTION_PRUNE_INTERVAL_MS = 24 * 3600 * 1000;
const DEFAULT_EVOLUTION_BRIDGE_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_EVOLUTION_WORKSPACE_THROTTLE_MS = 30 * 1000;
const DEFAULT_EVOLUTION_INITIAL_DELAY_MS = 25;
const MAX_OBSERVED_WORKSPACES = 32;
const MAX_SCAN_JSON_BYTES = 512 * 1024;
const MAX_LEDGER_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_STATE_FILES_SCAN = 60;
const OBSERVED_WORKSPACE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

// 模块级演进维护防重入锁表（按数据目录隔离串行）
const evolutionMaintenanceLocks = new Map();

function readFileFingerprint(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function isOverviewPanelEnabled(settings) {
  return Boolean(
    settings?.enabled &&
    settings?.modules?.devServers?.enabled &&
    settings?.modules?.devServers?.overviewPanelEnabled
  );
}

function resolvePositiveMs(rawVal, fallbackMs, minMs = 10) {
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.max(minMs, Math.trunc(n));
}

function resolveNonNegativeMs(rawVal, fallbackMs) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallbackMs;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) return fallbackMs;
  return Math.trunc(n);
}

function isRemoteWorkspaceUri(raw) {
  return typeof raw === 'string' && /^(?:vscode-remote|ssh):\/\//i.test(raw.trim());
}

function decodeWorkspaceCandidate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || isRemoteWorkspaceUri(trimmed)) return '';
  if (/^file:\/\//i.test(trimmed)) {
    return parseWorkspaceUri(trimmed).path || '';
  }
  return trimmed;
}

function readBoundedJsonFile(filePath, maxBytes = MAX_SCAN_JSON_BYTES) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isEvolutionEnabledFromSettings(settings) {
  return Boolean(
    settings?.enabled !== false &&
    settings?.modules?.quotaGuard?.enabled !== false &&
    settings?.modules?.quotaGuard?.evolution?.enabled !== false
  );
}

function isFrictionCollectionEnabledFromSettings(settings) {
  return Boolean(settings?.modules?.quotaGuard?.evolution?.frictionCollectionEnabled !== false);
}

/**
 * 创建演进与跨端记忆后台维护器（全链路 Fail-Open、模块级/实例级防重入、可安全启停）
 */
function createEvolutionMaintainer({
  dataDir,
  appDataDir,
  quotaSamplesPath,
  env,
  fetchImpl,
  claudeConfigDir,
  workspaceRoots: initialWorkspaceRoots,
  workspaceRoot: initialWorkspaceRoot,
  getSettings,
  supervisor,
  onUpdated,
  mergeIntervalMs,
  collectIntervalMs,
  pruneIntervalMs,
  bridgeIntervalMs,
  miningIntervalMs,
  anchorThrottleMs,
  workspaceThrottleMs,
  initialDelayMs
} = {}) {
  const safeMergeIntervalMs = resolvePositiveMs(mergeIntervalMs, DEFAULT_EVOLUTION_MERGE_INTERVAL_MS);
  const safeCollectIntervalMs = resolvePositiveMs(collectIntervalMs, DEFAULT_EVOLUTION_COLLECT_INTERVAL_MS);
  const safePruneIntervalMs = resolvePositiveMs(pruneIntervalMs, DEFAULT_EVOLUTION_PRUNE_INTERVAL_MS);
  const safeBridgeIntervalMs = resolvePositiveMs(bridgeIntervalMs, DEFAULT_EVOLUTION_BRIDGE_INTERVAL_MS);
  const safeAnchorThrottleMs = resolvePositiveMs(anchorThrottleMs, DEFAULT_ANCHOR_THROTTLE_MS);
  const safeWorkspaceThrottleMs = resolvePositiveMs(
    workspaceThrottleMs,
    Math.min(DEFAULT_EVOLUTION_WORKSPACE_THROTTLE_MS, safeBridgeIntervalMs)
  );
  const safeInitialDelayMs = resolveNonNegativeMs(initialDelayMs, DEFAULT_EVOLUTION_INITIAL_DELAY_MS);
  const lockKey = resolve(dataDir);

  let started = false;
  let stopped = false;
  let inFlight = null;
  let initialTimer = null;
  let mergeTimer = null;
  let bridgeTimer = null;
  let workspaceTriggerTimer = null;

  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastMergeAt = 0;
  let lastCollectAt = 0;
  let lastScheduleAt = 0;
  let lastAttributionAt = 0;
  let lastHealthAdjustmentAt = 0;
  let lastMemoryCycle = null;
  let lastMiningAt = 0;
  let lastAnchorAuditAt = 0;
  let lastPruneAt = 0;
  let lastBridgeAt = 0;
  let lastError = '';
  let lastSummary = '等待首次演进维护';

  let lastLedgerFingerprint = '0:0';
  let cachedLedgerRoots = [];
  let productMigrationDone = false;
  let globalIndexReady = false;
  let lastProductMigration = null;
  // 数据归位（旧库与旧草案移入天工目录备份）：完成前每 10 分钟最多重试一次（文件被占用等情况）
  let relocationDone = false;
  let lastRelocationAttemptAt = 0;
  let lastRelocation = null;
  let lastReconcile = null;
  // 外部来源：每个来源最近一次同步结果与低频检测时间（进程内，Sidecar 启动时检测一次，之后每天一次）
  const lastExternalSyncById = new Map();
  const lastExternalDetectAtById = new Map();
  // 宿主适配：技能库自动生成与常驻规则排队写入的最近一次结果
  let lastHostAdaptation = null;

  const observedWorkspaces = new Map();
  const observedWorkspaceLastSeen = new Map();
  const bridgedAtStartupSet = new Set();
  const lastStackTagsByHash = new Map();
  const lastBridgeByHash = new Map();
  const lastBridgeWallByHash = new Map();
  const lightModeSuggestions = new Map();
  const pendingWorkspaceTargets = new Set();

  function safeGetSettings() {
    if (typeof getSettings !== 'function') return loadSettings({ dataDir });
    try {
      return getSettings() || loadSettings({ dataDir });
    } catch {
      return loadSettings({ dataDir });
    }
  }

  function emitUpdated(meta) {
    if (typeof onUpdated !== 'function') return;
    try {
      const ret = onUpdated(meta);
      if (ret && typeof ret.catch === 'function') {
        ret.catch(() => {});
      }
    } catch {
      // Fail-Open：演进后台广播异常不影响维护主流程
    }
  }

  function tryRegisterWorkspace(
    rawCandidate,
    targetList = null,
    seenHashes = null,
    { observedAt = 0, preserveExistingTimestamp = false, allowNew = true } = {}
  ) {
    const decoded = decodeWorkspaceCandidate(rawCandidate);
    if (!decoded) return null;
    try {
      const normRoot = normalizeWorkspaceRoot(decoded, { collapseWorktree: true, requireExists: true });
      const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
      if (!allowNew && !observedWorkspaces.has(wsHash)) return null;
      observedWorkspaces.set(wsHash, normRoot);
      const prevTs = observedWorkspaceLastSeen.get(wsHash) || 0;
      const safeObservedAt = Number.isFinite(Number(observedAt)) && Number(observedAt) > 0
        ? Number(observedAt)
        : 0;
      let nextTs = prevTs;
      if (!preserveExistingTimestamp || prevTs <= 0) {
        nextTs = Math.max(prevTs, safeObservedAt);
        if (nextTs > 0) {
          observedWorkspaceLastSeen.set(wsHash, nextTs);
        }
      }
      if (targetList && seenHashes) {
        if (!seenHashes.has(wsHash)) {
          if (!allowNew) return null;
          seenHashes.add(wsHash);
          targetList.push({ wsHash, wsRoot: normRoot, lastObservedMs: nextTs });
        } else {
          const existingItem = targetList.find((item) => item.wsHash === wsHash);
          if (existingItem) {
            existingItem.lastObservedMs = nextTs;
          }
        }
      }
      return { wsHash, wsRoot: normRoot, lastObservedMs: nextTs };
    } catch {
      return null;
    }
  }

  function readLedgerWorkspaceCandidates() {
    const ledgerPath = join(dataDir, 'context-ledger.json');
    const fp = readFileFingerprint(ledgerPath);
    if (fp === '0:0') {
      lastLedgerFingerprint = fp;
      cachedLedgerRoots = [];
      return cachedLedgerRoots;
    }
    if (fp === lastLedgerFingerprint) {
      return cachedLedgerRoots;
    }
    lastLedgerFingerprint = fp;
    let ledgerMtimeMs = 0;
    try {
      ledgerMtimeMs = Number(statSync(ledgerPath).mtimeMs || 0);
    } catch {
      ledgerMtimeMs = 0;
    }
    const parsed = readBoundedJsonFile(ledgerPath, MAX_LEDGER_SCAN_BYTES);
    if (!parsed || !parsed.conversations || typeof parsed.conversations !== 'object') {
      cachedLedgerRoots = [];
      return cachedLedgerRoots;
    }
    const convs = Object.values(parsed.conversations)
      .filter((c) => c && typeof c === 'object')
      .sort((a, b) => Number(b.lastActiveMs || 0) - Number(a.lastActiveMs || 0));
    const roots = [];
    for (const conv of convs) {
      const raw = conv.workspacePath || conv.workspaceUri || '';
      const lastActiveMs = Number(conv.lastActiveMs || 0) || ledgerMtimeMs;
      if (raw) roots.push({ root: raw, lastActiveMs });
      if (roots.length >= MAX_OBSERVED_WORKSPACES * 2) break;
    }
    cachedLedgerRoots = roots;
    return cachedLedgerRoots;
  }

  function collectObservedWorkspaces(extraRoots = null, { onlyExplicit = false, now = Date.now() } = {}) {
    const out = [];
    const seen = new Set();
    const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
    const pushCandidate = (raw, observedAt = 0, preserveExistingTimestamp = false) => {
      tryRegisterWorkspace(raw, out, seen, {
        observedAt,
        preserveExistingTimestamp,
        allowNew: out.length < MAX_OBSERVED_WORKSPACES
      });
    };

    if (Array.isArray(extraRoots)) {
      for (const r of extraRoots) pushCandidate(r, safeNow);
    } else if (typeof extraRoots === 'string') {
      pushCandidate(extraRoots, safeNow);
    }
    if (onlyExplicit) return out;

    if (Array.isArray(initialWorkspaceRoots)) {
      for (const r of initialWorkspaceRoots) pushCandidate(r, safeNow);
    }
    if (typeof initialWorkspaceRoot === 'string' && initialWorkspaceRoot) {
      pushCandidate(initialWorkspaceRoot, safeNow);
    }

    for (const [wsHash, knownRoot] of observedWorkspaces.entries()) {
      pushCandidate(knownRoot, observedWorkspaceLastSeen.get(wsHash) || 0, true);
    }

    try {
      const running = supervisor?.listAllRunning?.() || [];
      for (const srv of running) {
        if (srv?.workspaceRoot) pushCandidate(srv.workspaceRoot, safeNow);
      }
    } catch {
      // Fail-Open：忽略运行列表探测异常
    }

    const serversDir = join(dataDir, 'servers');
    try {
      if (existsSync(serversDir)) {
        const files = readdirSync(serversDir)
          .filter((name) => name.endsWith('.json') && !name.endsWith('.lock'))
          .slice(0, MAX_OBSERVED_WORKSPACES);
        for (const name of files) {
          const fullPath = join(serversDir, name);
          let mtimeMs = 0;
          try {
            mtimeMs = Number(statSync(fullPath).mtimeMs || 0);
          } catch {
            mtimeMs = 0;
          }
          const doc = readBoundedJsonFile(fullPath);
          if (doc?.workspaceRoot) pushCandidate(doc.workspaceRoot, mtimeMs);
        }
      }
    } catch {
      // Fail-Open：忽略 devServers 配置扫描异常
    }

    const stateDir = join(dataDir, 'state');
    try {
      if (existsSync(stateDir)) {
        const stateEntries = readdirSync(stateDir)
          .filter((name) => name.endsWith('.json') && !name.endsWith('.lock'))
          .map((name) => {
            const fullPath = join(stateDir, name);
            try {
              const st = statSync(fullPath);
              return { fullPath, mtimeMs: Number(st.mtimeMs || 0) };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, MAX_STATE_FILES_SCAN);
        for (const item of stateEntries) {
          const doc = readBoundedJsonFile(item.fullPath);
          if (!doc?.keys || typeof doc.keys !== 'object') continue;
          for (const val of Object.values(doc.keys)) {
            if (val && typeof val === 'object' && typeof val.workspaceRoot === 'string' && val.workspaceRoot) {
              pushCandidate(val.workspaceRoot, item.mtimeMs);
            }
          }
        }
      }
    } catch {
      // Fail-Open：忽略 state 扫描异常
    }

    for (const ledgerEntry of readLedgerWorkspaceCandidates()) {
      pushCandidate(ledgerEntry.root, ledgerEntry.lastActiveMs);
    }

    if (out.length < MAX_OBSERVED_WORKSPACES) {
      try {
        const summaries = readConversationSummaries({ appDataDir, limit: 30 });
        for (const sum of summaries) {
          const sumObservedMs = Number(sum?.lastModifiedMs || 0);
          if (Array.isArray(sum?.workspaces)) {
            for (const ws of sum.workspaces) {
              if (ws?.path) pushCandidate(ws.path, sumObservedMs);
            }
          }
          if (Array.isArray(sum?.workspaceUris)) {
            for (const uri of sum.workspaceUris) {
              pushCandidate(uri, sumObservedMs);
            }
          }
        }
      } catch {
        // Fail-Open：忽略宿主摘要库读取异常
      }
    }

    return out;
  }

  function resolveWorkspaceStackTags(wsHash, settings, now) {
    if (lastStackTagsByHash.has(wsHash)) {
      const cached = lastStackTagsByHash.get(wsHash);
      return cached ? cached.split('\u0000').filter(Boolean) : [];
    }
    const wsRoot = observedWorkspaces.get(wsHash);
    if (wsRoot) {
      try {
        const policy = resolveEffectivePolicy(settings, wsRoot, {
          dataDir,
          now,
          emitEvents: false
        });
        return Array.isArray(policy?.stackTags) ? policy.stackTags : [];
      } catch {
        return [];
      }
    }
    return null;
  }

  function resolveMiningIntervalMs(settings) {
    if (Number.isFinite(Number(miningIntervalMs)) && Number(miningIntervalMs) > 0) {
      return Math.max(10, Math.trunc(Number(miningIntervalMs)));
    }
    const rawHours = Number(settings?.modules?.quotaGuard?.evolution?.miningIntervalHours);
    const safeHours = Number.isFinite(rawHours) ? Math.min(24, Math.max(1, Math.round(rawHours))) : 6;
    return safeHours * 3600 * 1000;
  }

  function runAnchorAuditPass({
    now,
    settings,
    forceAnchorAudit = false,
    afterMining = false,
    targetWorkspaces = null,
    onlyExplicit = false
  } = {}) {
    if (stopped) {
      return { skipped: true, reason: 'stopped', anchorAudits: [] };
    }
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
      return { skipped: true, reason: 'exclusive_lock', anchorAudits: [] };
    }

    const targets = collectObservedWorkspaces(targetWorkspaces, { onlyExplicit, now });
    const anchorAudits = [];
    let anyAudited = false;
    for (const { wsHash, wsRoot, lastObservedMs } of targets) {
      if (stopped) break;
      if (
        !forceAnchorAudit &&
        !onlyExplicit &&
        lastObservedMs > 0 &&
        now - lastObservedMs > OBSERVED_WORKSPACE_MAX_AGE_MS
      ) {
        continue;
      }
      if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        return { skipped: true, reason: 'exclusive_lock', anchorAudits };
      }
      const auditRes = auditMemoryAnchors({
        dataDir,
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        now,
        force: Boolean(forceAnchorAudit),
        onlyIfGitHeadChanged: !(forceAnchorAudit || afterMining),
        throttleMs: safeAnchorThrottleMs,
        settings,
        skipIfLocked: true
      });
      if (auditRes?.skipped && auditRes.reason === 'exclusive_lock') {
        return { skipped: true, reason: 'exclusive_lock', anchorAudits };
      }
      if (!auditRes?.skipped) {
        anyAudited = true;
      }
      anchorAudits.push(auditRes);
    }
    if (anyAudited) {
      lastAnchorAuditAt = now;
    }
    return { skipped: false, reason: '', anchorAudits };
  }

  function ensureProductMigration(now) {
    if (!productMigrationDone) {
      // 产品迁移（§2.6）：幂等、跨进程加锁，完成后本进程不再检查
      try {
        lastProductMigration = runProductMigration({ dataDir, now });
        if (lastProductMigration?.ok) productMigrationDone = true;
        if (lastProductMigration?.state === 'migrated') {
          // 迁移会退役与转换记忆：立即重建全部送达索引（含无工作区会话用的全局索引），避免 Hook 读到旧条目
          rebuildAllMemoryIndexes({ dataDir, now, resolveStackTags: (wsHash) => resolveWorkspaceStackTags(wsHash, safeGetSettings(), now) });
          globalIndexReady = true;
        }
      } catch (err) {
        lastProductMigration = { ok: false, error: String(err?.message || err) };
      }
    }
  }

  // 后台与手动触发共用同一条路径。只对确认采集成功的快照归因，归因失败时
  // 不以缺少证据推断闲置，也不把应归给旧记忆的反例继续当成新提案处理。
  function attributeCollected(friction, now, roots) {
    if (!friction) return null;
    if (stopped || !productMigrationDone || friction.skipped || friction.ok === false) {
      return { ok: false, skipped: true, reason: 'collection_incomplete' };
    }
    collectObservedWorkspaces(roots, { now });
    let result;
    try {
      result = runMemoryAttribution({
        dataDir, appDataDir, workspaceRoots: new Map(observedWorkspaces), now, skipIfLocked: true
      });
    } catch { result = { ok: false, reason: 'attribution_failed' }; }
    if (result?.ok && !result.skipped) lastAttributionAt = now;
    lastMemoryCycle = {
      at: now, attributed: Boolean(result?.ok && !result.skipped),
      recorded: Number(result?.inserted || 0), adjusted: 0, proposals: 0
    };
    return result;
  }

  function adjustAfterAudit(attribution, now) {
    if (!attribution?.ok || attribution.skipped || stopped) return null;
    let guardChanges = 0;
    try {
      const evidence = reviewCommandGuardResults({ dataDir, appDataDir, now });
      if (evidence.ok && !evidence.skipped) {
        const changes = applyGuardCorrections({ dataDir, now });
        guardChanges = changes.adjustments?.length || 0;
      }
    } catch { /* 守卫单独降级，不影响日调。 */ }
    // 每天调度一次的水位随调整事务一起保存，进程重启、面板立即挖掘均不越过该水位。
    let result;
    try {
      result = runMemoryHealthAdjustment({
        dataDir, appDataDir, workspaceRoots: new Map(observedWorkspaces), now, skipIfLocked: true
      });
    } catch { result = { ok: false, reason: 'adjustment_failed' }; }
    if (result?.ok && !result.skipped) lastHealthAdjustmentAt = now;
    const adjusted = result?.adjustments?.length || 0;
    const proposals = Array.isArray(result?.proposals) ? result.proposals.length : Number(result?.proposals || 0);
    lastMemoryCycle = { ...lastMemoryCycle, adjusted, proposals, guardChanges, healthOk: Boolean(result?.ok) };
    if (adjusted || proposals || guardChanges || lastMemoryCycle.recorded) {
      emitUpdated({ action: 'memoryHealth', adjusted, proposalsCreated: proposals });
    }
    return result;
  }

  async function executeTask1({
    now,
    forceCollect = false,
    forcePrune = false,
    forceMining = false,
    forceAnchorAudit = false,
    targetWorkspaces = null
  } = {}) {
    const settings = safeGetSettings();
    if (!isEvolutionEnabledFromSettings(settings)) {
      return { ok: true, skipped: true, reason: 'disabled' };
    }
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
      return { ok: true, skipped: true, reason: 'exclusive_lock' };
    }

    ensureProductMigration(now);

    const recovery = recoverInboxFileApprovals({ dataDir, now });
    if (recovery.recovered) emitUpdated({ action: 'fileApprovalRecovered', count: recovery.recovered });

    if (productMigrationDone && (lastRelocationAttemptAt === 0 || Math.abs(now - lastRelocationAttemptAt) >= 10 * 60 * 1000)) {
      lastRelocationAttemptAt = now;
      // 归位完成后仍每 10 分钟查一次旧位置（几次文件存在性检查）：更新时没停的旧版进程在旧位置重建旧库时再归位，
      // 有迁移后新增的内容记 diverged 由面板提示
      if (!relocationDone || hasLegacyDataToRelocate({ dataDir })) {
        try {
          lastRelocation = relocateTiangongData({ dataDir, now });
          relocationDone = Boolean(lastRelocation?.done);
        } catch (err) {
          lastRelocation = { ok: false, done: false, error: String(err?.message || err) };
          relocationDone = false;
        }
      }
    }

    // 无工作区会话用的全局送达索引：本进程首次运行或文件缺失时重建（全局记忆变化时由写入方刷新）
    if (!globalIndexReady || !readMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, { dataDir })) {
      try {
        rebuildMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, { dataDir, stackTags: [], now });
        globalIndexReady = true;
      } catch {
        // 全局索引重建失败不影响后续维护
      }
    }

    const merge = mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
    if (merge?.skipped && merge.reason === 'exclusive_lock') {
      return { ok: true, skipped: true, reason: 'exclusive_lock', merge };
    }

    const resolveTags = (wsHash) => resolveWorkspaceStackTags(wsHash, settings, now);
    let feedback = consumeMemoryFeedbackSignals({
      dataDir,
      now,
      skipIfLocked: true,
      resolveStackTags: resolveTags
    });
    if (feedback?.skipped && feedback.reason === 'exclusive_lock') {
      return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback };
    }

    lastMergeAt = now;

    let friction = null;
    if (isFrictionCollectionEnabledFromSettings(settings)) {
      const collectDue = forceCollect || lastCollectAt === 0 || Math.abs(now - lastCollectAt) >= safeCollectIntervalMs;
      if (collectDue) {
        friction = collectFrictionSignalsOnce({
          dataDir,
          appDataDir,
          now,
          skipIfLocked: true,
          mergePending: false,
          resolveStackTags: resolveTags,
          instantMemoryEnabled: settings?.modules?.quotaGuard?.evolution?.instantMemoryEnabled !== false
        });
        if (friction?.skipped && friction.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction };
        }
        lastCollectAt = now;
        if (friction?.feedback && !feedback?.staledMemories) {
          feedback = friction.feedback;
        }
      }
    }

    const attribution = attributeCollected(friction, now, targetWorkspaces);
    if (attribution?.skipped || attribution?.ok === false) {
      return { ok: attribution?.ok !== false, skipped: true, reason: attribution.reason, merge, feedback, friction, attribution };
    }
    let prune = null;
    const pruneDue = forcePrune || lastPruneAt === 0 || Math.abs(now - lastPruneAt) >= safePruneIntervalMs;
    if (pruneDue) {
      prune = pruneEvolutionStore({ dataDir, now, skipIfLocked: true });
      if (prune?.skipped && prune.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune };
      }
      lastPruneAt = now;
    }

    let mining = null;
    const miningInterval = resolveMiningIntervalMs(settings);
    const miningDue = forceMining || lastMiningAt === 0 || Math.abs(now - lastMiningAt) >= miningInterval;
    if (miningDue && !stopped) {
      mining = runDeterministicMining({
        dataDir,
        appDataDir,
        settings,
        now,
        skipIfLocked: true
      });
      if (mining?.skipped && mining.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune, mining };
      }
      if (!mining?.skipped) {
        lastMiningAt = now;
      }
    }

    let anchorAudits = null;
    if (!stopped) {
      const anchorRes = runAnchorAuditPass({
        now,
        settings,
        forceAnchorAudit,
        afterMining: Boolean(mining && !mining.skipped),
        targetWorkspaces
      });
      if (anchorRes.skipped && anchorRes.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune, mining };
      }
      anchorAudits = anchorRes.anchorAudits;
    }

    const health = adjustAfterAudit(attribution, now);
    // 复用维护串行队列，停机后不再创建会话。收集关闭也须调度每周复审与策略校准。
    if (!stopped && (!lastScheduleAt || now - lastScheduleAt >= DEFAULT_EVOLUTION_COLLECT_INTERVAL_MS)) {
      lastScheduleAt = now;
      try {
        const schedule = await runEvolutionSchedule({
          dataDir, appDataDir, quotaSamplesPath, reviewMemories,
          launch: request => triggerSemanticEvolveSession({
            ...request, dataDir, appDataDir, quotaSamplesPath, env, fetchImpl, exportRound: exportEvolveRound,
            recheck: info => stopped ? { ok: false, reason: 'stopped' } : request.recheck(info)
          })
        });
        if (schedule?.runId) emitUpdated({ action: 'evolveRun', runId: schedule.runId });
      } catch { /* 自动提炼故障不阻断已有的维护、开关和采集。 */ }
    }
    const miningCreated =
      Number(mining?.r1?.proposalsCreated || 0) +
      Number(mining?.r2?.proposalsCreated || 0);
    const feedbackStaled = Number(feedback?.staledMemories || 0);
    const anchorStaled = Array.isArray(anchorAudits)
      ? anchorAudits.reduce((sum, item) => sum + Number(item?.staled || 0), 0)
      : 0;
    if (miningCreated > 0 || feedbackStaled > 0 || anchorStaled > 0) {
      emitUpdated({
        action: 'backgroundTask1',
        proposalsCreated: miningCreated,
        staledCount: feedbackStaled + anchorStaled
      });
    }

    return {
      ok: true,
      skipped: false,
      merge,
      feedback,
      friction,
      attribution,
      health,
      prune,
      mining,
      anchorAudits
    };
  }

  async function executeTask2({
    now,
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = false
  } = {}) {
    const settings = safeGetSettings();
    if (!isEvolutionEnabledFromSettings(settings)) {
      return { ok: true, skipped: true, reason: 'disabled', workspaces: [] };
    }

    const targets = collectObservedWorkspaces(targetWorkspaces, { onlyExplicit, now });
    if (targets.length === 0) {
      lastBridgeAt = now;
      const canAdapt = !onlyExplicit && !stopped && !checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now });
      const externalImports = canAdapt ? runExternalImports({ now, workspaceRoots: [] }) : null;
      const hostAdaptation = canAdapt ? runHostAdaptation({ now, settings }) : null;
      return { ok: true, skipped: false, reason: '', workspaces: [], externalImports, hostAdaptation };
    }

    let skippedLocked = checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now });
    const results = [];

    if (!skippedLocked) {
      // 记忆文件被手工增删改时回写索引
      try {
        lastReconcile = reconcileMemoryFiles({ dataDir, now });
      } catch (err) {
        lastReconcile = { ok: false, error: String(err?.message || err) };
      }
    }

    for (const { wsHash, wsRoot } of targets) {
      if (stopped) break;
      // 天工首次在仓库运行时把 .claude/ 下的天工文件移到 .tiangong/
      ensureRepoTiangongMigrated(wsRoot);

      let stackTags = [];
      try {
        const policy = resolveEffectivePolicy(settings, wsRoot, {
          dataDir,
          now,
          emitEvents: false
        });
        stackTags = Array.isArray(policy?.stackTags) ? policy.stackTags : [];
      } catch {
        stackTags = [];
      }

      // 为观测到的工作区计算轻量模式建议（仅存内存供面板读取，绝不自动改配置）
      let suggestion = { shouldSuggest: false, reason: '' };
      try {
        suggestion = evaluateLightModeSuggestion(wsRoot, { dataDir });
      } catch {
        suggestion = { shouldSuggest: false, reason: '' };
      }
      lightModeSuggestions.set(wsHash, {
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        ...suggestion,
        evaluatedAt: now
      });

      if (skippedLocked || checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        skippedLocked = true;
        results.push({ workspaceRoot: wsRoot, workspaceHash: wsHash, skippedLocked: true });
        continue;
      }

      const bridgeRes = await syncRepoSharedMemories(wsRoot, {
        dataDir,
        upsertMemory: upsertProjectMemory,
        rebuildIndex: rebuildMemoryIndex,
        stackTags,
        now,
        skipIfLocked: true
      });

      if (bridgeRes?.skippedLocked) {
        skippedLocked = true;
        results.push({ workspaceRoot: wsRoot, workspaceHash: wsHash, ...bridgeRes });
        continue;
      }

      const stackTagsKey = stackTags.join('\u0000');
      const indexMissing = !readMemoryIndex(wsHash, { dataDir });
      const needsIndexRebuild =
        forceRebuild ||
        indexMissing ||
        !bridgedAtStartupSet.has(wsHash) ||
        lastStackTagsByHash.get(wsHash) !== stackTagsKey;

      let indexRebuilt = Number(bridgeRes?.upsertedCount || 0) > 0;
      if (!indexRebuilt && needsIndexRebuild) {
        if (!checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
          rebuildMemoryIndex(wsHash, { dataDir, stackTags, now });
          indexRebuilt = true;
        } else {
          skippedLocked = true;
        }
      }

      if (indexRebuilt || Number(bridgeRes?.upsertedCount || 0) > 0) {
        recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
      }

      if (!skippedLocked) {
        bridgedAtStartupSet.add(wsHash);
        lastStackTagsByHash.set(wsHash, stackTagsKey);
        lastBridgeByHash.set(wsHash, now);
        lastBridgeWallByHash.set(wsHash, Date.now());
      }

      results.push({
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        stackTags,
        indexRebuilt,
        ...bridgeRes
      });
    }

    let externalImports = null;
    let hostAdaptation = null;
    if (!skippedLocked && !stopped && !onlyExplicit) {
      externalImports = runExternalImports({
        now,
        workspaceRoots: targets.map((t) => t.wsRoot)
      });
      hostAdaptation = runHostAdaptation({ now, settings });
    }

    if (!skippedLocked) {
      lastBridgeAt = now;
    }

    const totalUpserted = results.reduce((sum, item) => sum + Number(item?.upsertedCount || 0), 0) +
      Number(externalImports?.changed || 0);
    if (totalUpserted > 0) {
      emitUpdated({
        action: 'backgroundTask2',
        upsertedCount: totalUpserted
      });
    }

    return {
      ok: true,
      skipped: skippedLocked,
      reason: skippedLocked ? 'exclusive_lock' : '',
      workspaces: results,
      externalImports,
      hostAdaptation
    };
  }

  /**
   * 宿主适配（§2.4、§11）：技能库按自动时机生成到已启用的宿主（改变技能列表的只在没有热缓存时写），
   * 排队中的常驻规则接入或撤销在没有热缓存时执行；两者写入前一刻都重新判定
   */
  function runHostAdaptation({ now = Date.now(), settings = null } = {}) {
    const opts = {
      dataDir,
      appDataDir,
      ...(claudeConfigDir ? { claudeConfigDir } : {}),
      settings: settings || safeGetSettings(),
      now
    };
    let skills = null;
    let rules = null;
    try {
      skills = syncSkillLibrary({ ...opts, mode: 'auto' });
    } catch (err) {
      skills = { ok: false, error: String(err?.message || err) };
    }
    // 冷却后先应用已批准的差异，避免首次接入创建空模板使同批差异过期。
    try {
      const pending = processPendingRulePatches(opts);
      if (pending.results?.length) emitUpdated({ action: 'rulePatchChanged' });
    } catch { /* 不阻塞宿主适配。 */ }
    try {
      rules = processPendingResidentRuleChange(opts);
    } catch (err) {
      rules = { ok: false, error: String(err?.message || err) };
    }
    lastHostAdaptation = {
      at: now,
      skills: skills ? { ok: skills.ok !== false, written: skills.written || 0, removed: skills.removed || 0, deferred: skills.deferred || 0, conflicts: skills.conflicts || 0 } : null,
      rules: rules ? { processed: Boolean(rules.processed), waiting: Boolean(rules.waiting) } : null
    };
    if (Number(skills?.written || 0) + Number(skills?.removed || 0) > 0 || rules?.processed) {
      emitUpdated({ action: 'hostAdaptation', ...lastHostAdaptation });
    }
    return lastHostAdaptation;
  }

  /**
   * 外部来源（§2.7）：开启导入的来源增量同步；未开启或目录不存在的来源只在启动时与每天一次做低频检测
   * （没有目录时只有一次存在性检查，不创建、不读取、不写日志）
   */
  function runExternalImports({ now = Date.now(), workspaceRoots = [], sourceId = '', forceDetect = false } = {}) {
    const out = { changed: 0, sources: {} };
    const ids = sourceId ? [sourceId] : EXTERNAL_SOURCE_IDS;
    for (const id of ids) {
      let res;
      try {
        res = syncExternalSource(id, {
          dataDir,
          now,
          workspaceRoots,
          adapterOpts: claudeConfigDir ? { claudeConfigDir } : {}
        });
      } catch (err) {
        res = { ok: false, skipped: true, reason: 'error', error: String(err?.message || err) };
      }
      const imported = Number(res?.counts?.imported || 0) + Number(res?.counts?.updated || 0) + Number(res?.counts?.stateChanges || 0);
      out.changed += imported;
      if (res?.skipped && (res.reason === 'disabled' || res.reason === 'missing') && shouldDetectExternalSource(id, { dataDir })) {
        const lastDetect = lastExternalDetectAtById.get(id) || 0;
        if (forceDetect || lastDetect === 0 || Math.abs(now - lastDetect) >= EXTERNAL_DETECT_INTERVAL_MS) {
          lastExternalDetectAtById.set(id, now);
          try {
            res = { ...res, detection: detectExternalSource(id, { dataDir, now, adapterOpts: claudeConfigDir ? { claudeConfigDir } : {} }) };
          } catch {
            // 检测失败不影响维护主流程
          }
        }
      }
      lastExternalSyncById.set(id, { at: now, ok: res?.ok !== false, reason: res?.reason || '', counts: res?.counts || null });
      out.sources[id] = res;
    }
    return out;
  }

  function runExternalSyncNow({ now = Date.now(), sourceId = '' } = {}) {
    return runSerializedStep(async () => {
      const targets = collectObservedWorkspaces(null, { now });
      const res = runExternalImports({ now, sourceId, forceDetect: true, workspaceRoots: targets.map((t) => t.wsRoot) });
      if (res.changed > 0) emitUpdated({ action: 'externalImport', changed: res.changed });
      const failed = Object.values(res.sources).find((s) => s?.ok === false);
      if (failed) {
        return {
          ok: false, skipped: failed.skipped, reason: failed.reason,
          summary: failed.message || '外部来源同步未完成', ...res
        };
      }
      return { ok: true, skipped: false, summary: `外部来源同步完成（变化 ${res.changed} 条）`, ...res };
    }, { skipIfBusy: false });
  }

  async function runSerializedStep(fn, { skipIfBusy = false } = {}) {
    if (stopped) {
      return { ok: false, skipped: true, reason: 'stopped' };
    }
    if (skipIfBusy && (inFlight || evolutionMaintenanceLocks.has(lockKey))) {
      return { ok: true, skipped: true, reason: 'in_flight' };
    }

    while (evolutionMaintenanceLocks.has(lockKey)) {
      try {
        await evolutionMaintenanceLocks.get(lockKey);
      } catch {
        // 忽略前置任务异常
      }
      if (stopped) {
        return { ok: false, skipped: true, reason: 'stopped' };
      }
    }

    const runPromise = (async () => {
      try {
        const res = await fn();
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        if (!res?.skipped) {
          lastOkAt = finishedAt;
          lastError = '';
          lastSummary = res?.summary || '演进与记忆维护已完成';
        } else if (res?.reason === 'disabled') {
          lastSummary = '演进模块已关闭，跳过本轮';
        } else if (res?.reason === 'exclusive_lock') {
          lastSummary = 'CLI 持有独占锁，已跳过本轮写入';
        }
        return res;
      } catch (err) {
        lastRunAt = Date.now();
        lastError = String(err?.message || '演进维护异常');
        lastSummary = `演进维护异常：${lastError}`;
        return { ok: false, skipped: false, reason: lastError };
      }
    })();

    inFlight = runPromise;
    evolutionMaintenanceLocks.set(lockKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (inFlight === runPromise) {
        inFlight = null;
      }
      if (evolutionMaintenanceLocks.get(lockKey) === runPromise) {
        evolutionMaintenanceLocks.delete(lockKey);
      }
    }
  }

  function runTask1Once({ now = Date.now(), forceCollect = false, forcePrune = false, skipIfBusy = true } = {}) {
    return runSerializedStep(
      () => executeTask1({ now, forceCollect, forcePrune }),
      { skipIfBusy }
    );
  }

  function runTask2Once({
    now = Date.now(),
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = false,
    skipIfBusy = true
  } = {}) {
    return runSerializedStep(
      () => executeTask2({ now, targetWorkspaces, onlyExplicit, forceRebuild }),
      { skipIfBusy }
    );
  }

  function runOnce({
    now = Date.now(),
    workspaceRoots: extraRoots = null,
    force,
    forceCollect,
    forceBridge,
    forcePrune = false,
    forceMining = false,
    forceAnchorAudit = false
  } = {}) {
    const effectiveForce = force !== false;
    const doCollect = typeof forceCollect === 'boolean' ? forceCollect : effectiveForce;
    const doBridge = typeof forceBridge === 'boolean' ? forceBridge : effectiveForce;

    return runSerializedStep(async () => {
      const task1 = await executeTask1({
        now,
        forceCollect: doCollect,
        forcePrune: Boolean(forcePrune),
        forceMining: Boolean(forceMining),
        forceAnchorAudit: Boolean(forceAnchorAudit),
        targetWorkspaces: extraRoots
      });
      const task2 = stopped
        ? { ok: false, skipped: true, reason: 'stopped', workspaces: [] }
        : await executeTask2({
            now,
            targetWorkspaces: extraRoots,
            forceRebuild: doBridge
          });

      const skipped = Boolean(task1?.skipped && task2?.skipped);
      const reason = task1?.reason === 'exclusive_lock' || task2?.reason === 'exclusive_lock'
        ? 'exclusive_lock'
        : (task1?.reason || task2?.reason || '');
      const insertedSignals = Number(task1?.merge?.inserted || 0) + Number(task1?.friction?.inserted || 0);
      const bridgedWorkspaces = Array.isArray(task2?.workspaces) ? task2.workspaces.length : 0;

      return {
        ok: true,
        skipped,
        reason,
        summary: `归并/采集 ${insertedSignals} 条信号，同步 ${bridgedWorkspaces} 个工作区的记忆`,
        task1,
        task2,
        lightModeSuggestions: getLightModeSuggestions()
      };
    }, { skipIfBusy: false });
  }

  function runMiningNow({
    now = Date.now(),
    workspaceRoot = '',
    workspaceHash = '',
    force = true,
    forceCollect = true,
    forceAnchorAudit = true
  } = {}) {
    return runSerializedStep(async () => {
      const settings = safeGetSettings();
      if (!isEvolutionEnabledFromSettings(settings)) {
        return { ok: true, skipped: true, reason: 'disabled' };
      }
      if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        return { ok: true, skipped: true, reason: 'exclusive_lock' };
      }

      ensureProductMigration(now);
      const merge = mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
      if (merge?.skipped && merge.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge };
      }

      const resolveTags = (wsHash) => resolveWorkspaceStackTags(wsHash, settings, now);
      const feedback = consumeMemoryFeedbackSignals({
        dataDir,
        now,
        skipIfLocked: true,
        resolveStackTags: resolveTags
      });
      if (feedback?.skipped && feedback.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback };
      }
      lastMergeAt = now;

      let friction = null;
      if (forceCollect && isFrictionCollectionEnabledFromSettings(settings)) {
        friction = collectFrictionSignalsOnce({
          dataDir,
          appDataDir,
          now,
          skipIfLocked: true,
          mergePending: false,
          resolveStackTags: resolveTags,
          instantMemoryEnabled: settings?.modules?.quotaGuard?.evolution?.instantMemoryEnabled !== false
        });
        if (friction?.skipped && friction.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction };
        }
        lastCollectAt = now;
      }

      const miningInterval = resolveMiningIntervalMs(settings);
      const attribution = attributeCollected(friction, now, workspaceRoot);
      if (attribution?.skipped || attribution?.ok === false) {
        return { ok: attribution.ok !== false, skipped: true, reason: attribution.reason, merge, feedback, friction, attribution };
      }
      const miningDue = force !== false || lastMiningAt === 0 || Math.abs(now - lastMiningAt) >= miningInterval;
      let mining = null;
      if (miningDue) {
        mining = runDeterministicMining({
          dataDir,
          appDataDir,
          settings,
          workspaceRoot: typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '',
          workspaceHash: typeof workspaceHash === 'string' ? workspaceHash.trim() : '',
          now,
          skipIfLocked: true
        });
        if (mining?.skipped && mining.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, mining };
        }
        if (!mining?.skipped) {
          lastMiningAt = now;
        }
      }

      const cleanWsRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
      const anchorRes = runAnchorAuditPass({
        now,
        settings,
        forceAnchorAudit: Boolean(forceAnchorAudit),
        afterMining: Boolean(mining && !mining.skipped),
        targetWorkspaces: cleanWsRoot ? [cleanWsRoot] : null,
        onlyExplicit: Boolean(cleanWsRoot)
      });
      if (anchorRes.skipped && anchorRes.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, mining };
      }

      const health = adjustAfterAudit(attribution, now);
      let summaryWsHash = typeof workspaceHash === 'string' ? workspaceHash.trim() : '';
      if (!summaryWsHash && cleanWsRoot) {
        try {
          summaryWsHash = computeWorkspaceHash(cleanWsRoot, { requireExists: false });
        } catch {
          summaryWsHash = '';
        }
      }
      const evoSummary = getEvolutionSummary({ dataDir, workspaceHash: summaryWsHash });
      const miningOk = mining ? mining.ok !== false : true;
      return {
        ok: miningOk,
        skipped: false,
        reason: miningOk ? '' : (mining?.reason || 'mining_error'),
        summary: formatDeterministicMiningSummary({
          mining,
          anchorAudit: anchorRes.anchorAudits,
          summary: evoSummary
        }),
        merge,
        feedback,
        friction,
        attribution,
        health,
        mining,
        anchorAudit: anchorRes.anchorAudits
      };
    }, { skipIfBusy: false });
  }

  function runMemorySyncNow({
    now = Date.now(),
    workspaceRoot = '',
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = true
  } = {}) {
    const cleanWsRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
    const targets = targetWorkspaces || (cleanWsRoot ? [cleanWsRoot] : null);
    return runSerializedStep(async () => {
      const res = await executeTask2({
        now,
        targetWorkspaces: targets,
        onlyExplicit: Boolean(onlyExplicit || cleanWsRoot),
        forceRebuild: forceRebuild !== false
      });
      const bridgedCount = Array.isArray(res?.workspaces) ? res.workspaces.length : 0;
      return {
        ...res,
        summary: res?.skipped
          ? (res.reason === 'exclusive_lock' ? 'CLI 持有独占锁，已跳过记忆同步' : '演进模块已关闭，已跳过记忆同步')
          : `记忆同步完成（${bridgedCount} 个工作区）`
      };
    }, { skipIfBusy: false });
  }

  function observeWorkspace(workspaceRoot) {
    if (stopped || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null;
    const entry = tryRegisterWorkspace(workspaceRoot, null, null, { observedAt: Date.now() });
    if (!entry) return null;
    if (!lastBridgeByHash.has(entry.wsHash)) {
      notifyWorkspaceChanged(entry.wsRoot);
    }
    return entry;
  }

  function notifyWorkspaceChanged(workspaceRoot) {
    if (stopped || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return false;
    const entry = tryRegisterWorkspace(workspaceRoot, null, null, { observedAt: Date.now() });
    if (!entry) return false;

    const prevAt = lastBridgeWallByHash.get(entry.wsHash) || 0;
    const nowWall = Date.now();
    if (prevAt > 0 && nowWall - prevAt < safeWorkspaceThrottleMs) {
      return false;
    }

    pendingWorkspaceTargets.add(entry.wsRoot);
    if (!workspaceTriggerTimer && started && !stopped) {
      workspaceTriggerTimer = setTimeout(() => {
        workspaceTriggerTimer = null;
        if (stopped || pendingWorkspaceTargets.size === 0) return;
        const targets = [...pendingWorkspaceTargets];
        pendingWorkspaceTargets.clear();
        void runTask2Once({
          targetWorkspaces: targets,
          onlyExplicit: true,
          skipIfBusy: false
        });
      }, 0);
      if (typeof workspaceTriggerTimer.unref === 'function') {
        workspaceTriggerTimer.unref();
      }
    }
    return true;
  }

  function start() {
    if (started || stopped) return;
    started = true;

    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      void runSerializedStep(async () => {
        const now = Date.now();
        const task1 = await executeTask1({ now, forceCollect: false, forcePrune: false });
        const task2 = stopped
          ? { ok: false, skipped: true, reason: 'stopped', workspaces: [] }
          : await executeTask2({ now, forceRebuild: false });
        const reason = task1?.reason === 'exclusive_lock' || task2?.reason === 'exclusive_lock'
          ? 'exclusive_lock'
          : (task1?.reason || task2?.reason || '');
        return {
          ok: true,
          skipped: Boolean(task1?.skipped && task2?.skipped),
          reason,
          summary: '启动异步演进与记忆维护完成',
          task1,
          task2
        };
      }, { skipIfBusy: true });
    }, safeInitialDelayMs);
    if (typeof initialTimer.unref === 'function') {
      initialTimer.unref();
    }

    mergeTimer = setInterval(() => {
      if (stopped) return;
      void runTask1Once({ skipIfBusy: true });
    }, safeMergeIntervalMs);
    if (typeof mergeTimer.unref === 'function') {
      mergeTimer.unref();
    }

    bridgeTimer = setInterval(() => {
      if (stopped) return;
      void runTask2Once({ skipIfBusy: true });
    }, safeBridgeIntervalMs);
    if (typeof bridgeTimer.unref === 'function') {
      bridgeTimer.unref();
    }
  }

  async function stop() {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (mergeTimer) {
      clearInterval(mergeTimer);
      mergeTimer = null;
    }
    if (bridgeTimer) {
      clearInterval(bridgeTimer);
      bridgeTimer = null;
    }
    if (workspaceTriggerTimer) {
      clearTimeout(workspaceTriggerTimer);
      workspaceTriggerTimer = null;
    }
    pendingWorkspaceTargets.clear();
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // 停机等待阶段忽略异常
      }
    }
  }

  function getLightModeSuggestion(workspaceRoot) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null;
    try {
      const normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
      const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
      const cached = lightModeSuggestions.get(wsHash);
      return cached ? { ...cached } : null;
    } catch {
      return null;
    }
  }

  function getLightModeSuggestions() {
    const out = {};
    for (const [wsHash, item] of lightModeSuggestions.entries()) {
      out[wsHash] = { ...item };
    }
    return out;
  }

  function getObservedWorkspaces() {
    return Array.from(observedWorkspaces.values());
  }

  function getStatus() {
    const settings = safeGetSettings();
    return {
      id: 'evolutionMaintainer',
      enabled: isEvolutionEnabledFromSettings(settings),
      frictionCollectionEnabled: isFrictionCollectionEnabledFromSettings(settings),
      running: Boolean(inFlight),
      stopped,
      mergeIntervalMs: safeMergeIntervalMs,
      collectIntervalMs: safeCollectIntervalMs,
      pruneIntervalMs: safePruneIntervalMs,
      bridgeIntervalMs: safeBridgeIntervalMs,
      lastRunAt,
      lastOkAt,
      lastMergeAt,
      lastCollectAt,
      lastAttributionAt,
      lastHealthAdjustmentAt,
      lastMemoryCycle: lastMemoryCycle && { ...lastMemoryCycle },
      lastMiningAt,
      lastAnchorAuditAt,
      lastPruneAt,
      lastBridgeAt,
      lastError,
      lastSummary,
      observedWorkspacesCount: observedWorkspaces.size,
      lightModeSuggestionsCount: lightModeSuggestions.size,
      productMigration: lastProductMigration
        ? { ok: lastProductMigration.ok !== false, state: lastProductMigration.state || '' }
        : null,
      relocation: lastRelocation
        ? { done: Boolean(lastRelocation.done), evolutionDb: lastRelocation.report?.evolutionDb?.state || '' }
        : null,
      memoryReconcile: lastReconcile,
      externalImports: Object.fromEntries(lastExternalSyncById.entries()),
      hostAdaptation: lastHostAdaptation
    };
  }

  return {
    start,
    stop,
    runOnce,
    runTask1Once,
    runTask2Once,
    runMiningNow,
    runMemorySyncNow,
    runExternalSyncNow,
    observeWorkspace,
    notifyWorkspaceChanged,
    getLightModeSuggestion,
    getLightModeSuggestions,
    getObservedWorkspaces,
    getStatus
  };
}

function writeRuntimeRecord(runtimeFile, payload) {
  atomicWriteFileSync(runtimeFile, JSON.stringify(payload, null, 2) + '\n');
  try {
    chmodSync(runtimeFile, 0o600);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
}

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

/**
 * 启动天工 Native Bridge Sidecar（可供测试直接导入编程式启停）
 */
export async function startSidecar(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir);
  const runtimeDir = getRuntimeDir(dataDir);
  let release;
  try {
    release = acquireFileLockSync(join(runtimeDir, 'sidecar.lock'), { timeoutMs: 0 });
  } catch (err) {
    if (err.code !== 'ELOCKTIMEOUT') throw err;
  }
  if (release) {
    try {
      pruneStaleRuntimeRecords(runtimeDir, { currentPid: process.pid });
      // 更新前的旧版没有寿命锁。已有存活登记时不抢服务，不依据健康探测超时接管。
      if (!listLiveRuntimeRecords(dataDir).length) return await startOwnedSidecar(options, dataDir, release);
    } catch (err) {
      release();
      throw err;
    }
    release();
  }
  return { standby: true, shutdown: async () => ({ stopped: true, reason: 'standby' }) };
}

async function startOwnedSidecar(options, dataDir, release) {
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const runtimeDir = getRuntimeDir(dataDir);
  const settingsPath = getSettingsPath(dataDir);
  const updateStatePath = getUpdateStatePath(dataDir);
  const settingsPollMs = Number.isFinite(Number(options.settingsPollMs)) && Number(options.settingsPollMs) >= 100
    ? Number(options.settingsPollMs)
    : DEFAULT_SETTINGS_POLL_MS;
  const registerSignals = options.registerSignals !== false;
  const exitProcess = Boolean(options.exitProcess);

  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(runtimeDir, 0o700);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
  let currentSettings = loadSettings({ dataDir });
  let lastSettingsFingerprint = readFileFingerprint(settingsPath);
  reconcileReleaseNotesState({
    dataDir,
    pluginRoot,
    currentVersion: readInstalledVersion(pluginRoot, version)
  });
  let lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
  const startedAt = Date.now();
  let cdpBridge = null;
  let pricingSync = null;
  let quotaSampler = null;
  let cacheMonitor = null;
  let contextLedgerMonitor = null;
  let evolutionMaintainer = null;
  let reminderEngine = null;
  let sessionSearchIndexer = null;

  const supervisor = createServerSupervisor({
    dataDir,
    getSettings: () => currentSettings,
    onEvent: (evt) => {
      if (evt?.server?.workspaceRoot && evolutionMaintainer) {
        evolutionMaintainer.observeWorkspace(evt.server.workspaceRoot);
      }
      if (!cdpBridge || !evt?.type) return;
      if (evt.type === 'server-state' || evt.type === 'server-logs') {
        void cdpBridge.broadcastEvent(evt.type, evt);
      }
    },
    ...(options.supervisorOptions || {})
  });

  const effectiveEvolutionAppDataDir = options.appDataDir || (options.dataDir ? join(dataDir, '.isolated-app') : undefined);
  const effectiveSearchAppDataDir = options.appDataDir || (options.dataDir ? join(dataDir, '.isolated-app') : undefined);
  function getFreshSettingsForEvolution() {
    const fp = readFileFingerprint(settingsPath);
    if (fp !== lastSettingsFingerprint) {
      return loadSettings({ dataDir });
    }
    return currentSettings;
  }

  cdpBridge = createCdpBridge({
    dataDir,
    appDataDir: options.appDataDir,
    searchAppDataDir: effectiveSearchAppDataDir,
    claudeConfigDir: options.claudeConfigDir,
    pluginRoot,
    version,
    startedAt,
    supervisor,
    getSettings: () => currentSettings,
    isOverviewEnabled: () => isOverviewPanelEnabled(currentSettings),
    getSearchIndexerState: () => ({ indexing: Boolean(sessionSearchIndexer?.isIndexing?.()) }),
    getServiceWorkers: () => ({
      quotaSampler,
      cacheMonitor,
      contextLedgerMonitor,
      pricingSync,
      evolutionMaintainer,
      reminderEngine,
      sessionSearchIndexer
    }),
    onSettingsUpdated: () => reloadSettings(),
    onRefreshQuota: (opts) => (quotaSampler ? quotaSampler.sampleNow(opts) : null),
    onRefreshCacheStats: (opts) => (cacheMonitor ? cacheMonitor.scanNow({ force: true, ...(opts || {}) }) : null),
    onRefreshContextLedger: (opts) => (contextLedgerMonitor ? contextLedgerMonitor.triggerNow({ force: true, ...(opts || {}) }) : null),
    onRefreshPricing: (opts) => (
      pricingSync
        ? pricingSync.syncNow({ force: true, ...(opts || {}) })
        : refreshPricingCache({ dataDir, force: true })
    ),
    onUpdateStateWritten: () => {
      lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
    },
    onRequestSelfRestart: () => shutdown('self-update'),
    ...(options.cdpBridgeOptions || {})
  });

  hydrateRuntimePricing({ dataDir });
  if (!options.disablePricingSync && process.env.TIANGONG_DISABLE_PRICING_SYNC !== '1') {
    const enablePricingSync = options.enablePricingSync ?? Boolean(!options.dataDir);
    if (enablePricingSync) {
      pricingSync = startPricingSync({
        dataDir,
        ...(options.pricingSyncOptions || {})
      });
    }
  }

  // 启动时将历史 quota-samples.json 一次性静默迁移至冷热分库 SQLite（剔除空转幽灵并回算无偏校准）
  try {
    migrateLegacyQuotaStoreIfNeeded({ dataDir, appDataDir: options.appDataDir });
  } catch {
    // Fail-Open：忽略迁移异常
  }

  if (!options.disableQuotaSampler && process.env.TIANGONG_DISABLE_QUOTA_SAMPLER !== '1') {
    const enableUsageObservation = options.enableUsageObservation ?? Boolean(options.appDataDir || !options.dataDir);
    const resolveAccountEmail = options.resolveAccountEmail ?? Boolean(options.appDataDir || !options.dataDir);
    quotaSampler = startQuotaSampler({
      dataDir,
      appDataDir: options.appDataDir,
      enableUsageObservation,
      resolveAccountEmail,
      getSettings: () => currentSettings,
      onSampled: (quota) => {
        if (cdpBridge && quota) {
          const freshness = currentSettings?.modules?.quotaGuard?.quota?.freshnessMinutes ?? 10;
          const history = readQuotaHistory({
            dataDir,
            appDataDir: options.appDataDir,
            rangeDays: 30,
            includeCheckpoints: false,
            limit: 500,
            freshnessMinutes: freshness
          });
          void cdpBridge.broadcastEvent('quota-updated', { ...quota, history });
        }
      },
      ...(options.quotaSamplerOptions || {})
    });
  }

  if (!options.disableCacheMonitor && process.env.TIANGONG_DISABLE_CACHE_MONITOR !== '1') {
    cacheMonitor = startCacheMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      onUpdated: (stats) => {
        if (cdpBridge && stats) {
          void cdpBridge.broadcastEvent('cache-stats-updated', stats);
        }
      },
      ...(options.cacheMonitorOptions || {})
    });
  }

  if (!options.disableContextLedger && process.env.TIANGONG_DISABLE_CONTEXT_LEDGER !== '1') {
    contextLedgerMonitor = startContextLedgerMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      beforeScan: ({ now } = {}) => {
        scanPrefixFingerprintsOnce({ dataDir, appDataDir: options.appDataDir, now });
      },
      onUpdate: (info) => {
        if (cdpBridge) {
          void cdpBridge.broadcastEvent('insights-updated', info ?? {});
        }
      },
      ...(options.contextLedgerOptions || {})
    });
  }

  if (!options.disableEvolution && process.env.TIANGONG_DISABLE_EVOLUTION !== '1') {
    evolutionMaintainer = createEvolutionMaintainer({
      dataDir,
      appDataDir: effectiveEvolutionAppDataDir,
      quotaSamplesPath: options.quotaSamplesPath,
      env: options.env || process.env,
      fetchImpl: options.fetchImpl || globalThis.fetch,
      claudeConfigDir: options.claudeConfigDir,
      workspaceRoots: options.workspaceRoots,
      workspaceRoot: options.workspaceRoot,
      getSettings: getFreshSettingsForEvolution,
      supervisor,
      onUpdated: (info) => {
        if (cdpBridge && info) {
          if (typeof cdpBridge.broadcastEvolutionUpdated === 'function') {
            cdpBridge.broadcastEvolutionUpdated(info);
          } else {
            void cdpBridge.broadcastEvent('evolution-updated', info);
          }
        }
      },
      mergeIntervalMs: options.evolutionMergeIntervalMs,
      collectIntervalMs: options.evolutionCollectIntervalMs,
      pruneIntervalMs: options.evolutionPruneIntervalMs,
      bridgeIntervalMs: options.evolutionBridgeIntervalMs,
      miningIntervalMs: options.evolutionMiningIntervalMs,
      anchorThrottleMs: options.evolutionAnchorThrottleMs,
      workspaceThrottleMs: options.evolutionWorkspaceThrottleMs,
      initialDelayMs: options.evolutionInitialDelayMs,
      ...(options.evolutionOptions || {})
    });
  }

  if (!options.disableReminderEngine && process.env.TIANGONG_DISABLE_REMINDER_ENGINE !== '1') {
    reminderEngine = createReminderEngine({
      dataDir,
      getSettings: () => currentSettings,
      onReminder: (payload) => {
        if (cdpBridge && payload) {
          void cdpBridge.broadcastEvent('reminder', payload);
        }
      },
      ...(options.reminderIntervalMs !== undefined ? { intervalMs: options.reminderIntervalMs } : {}),
      ...(options.reminderEngineOptions || {})
    });
  }

  if (!options.disableSessionSearch && process.env.TIANGONG_DISABLE_SESSION_SEARCH !== '1') {
    sessionSearchIndexer = startSessionSearchIndexer({
      dataDir,
      appDataDir: effectiveSearchAppDataDir,
      claudeConfigDir: options.claudeConfigDir,
      getSettings: getFreshSettingsForEvolution,
      initialDelayMs: options.searchInitialDelayMs ?? 60000,
      intervalMs: options.searchIntervalMs ?? 5 * 60 * 1000,
      catchupDelayMs: options.searchCatchupDelayMs ?? 1000,
      onUpdate: (info) => {
        if (cdpBridge && info?.indexedDocs > 0) {
          void cdpBridge.broadcastEvent('session-search-updated', info);
        }
      },
      ...(options.sessionSearchOptions || {})
    });
  }

  let reloadChain = Promise.resolve();
  function reloadSettings() {
    const run = reloadChain.then(async () => {
      const prevSettings = currentSettings;
      currentSettings = loadSettings({ dataDir });
      lastSettingsFingerprint = readFileFingerprint(settingsPath);
      if (sessionSearchIndexer) {
        const prevEnabled = prevSettings?.enabled !== false &&
          prevSettings?.modules?.insights?.enabled !== false &&
          prevSettings?.modules?.insights?.search?.enabled !== false;
        const nextEnabled = currentSettings?.enabled !== false &&
          currentSettings?.modules?.insights?.enabled !== false &&
          currentSettings?.modules?.insights?.search?.enabled !== false;
        const prevClaude = prevSettings?.modules?.insights?.search?.indexClaudeHistory === true;
        const nextClaude = currentSettings?.modules?.insights?.search?.indexClaudeHistory === true;
        if ((!prevEnabled && nextEnabled) || (nextEnabled && !prevClaude && nextClaude)) {
          void sessionSearchIndexer.triggerNow().catch(() => {});
        }
      }
      return cdpBridge.syncSettings();
    });
    reloadChain = run.catch(() => {});
    return run;
  }

  let shutdownPromise = null;
  let settingsTimer = null;
  let runtimeFile = '';
  let signalHandlers = null;

  const token = typeof options.token === 'string' && options.token
    ? options.token
    : randomBytes(24).toString('hex');

  const controlServer = createControlServer({
    token,
    version,
    dataDir,
    supervisor,
    getCdpStatus: () => cdpBridge.getStatus(),
    getSettingsEnabled: () => isOverviewPanelEnabled(currentSettings),
    onReloadSettings: reloadSettings,
    onRpc: (method, params) => cdpBridge.dispatchRpc(method, params),
    onWorkspaceChanged: (workspaceRoot) => {
      if (workspaceRoot && evolutionMaintainer) {
        evolutionMaintainer.notifyWorkspaceChanged(workspaceRoot);
      }
      if (cdpBridge && workspaceRoot) {
        void cdpBridge.broadcastEvent('server-state', { workspaceRoot, refresh: true });
      }
    },
    onRequestStop: () => shutdown('control-api'),
    ...(options.controlServerOptions || {})
  });

  let startedControl;
  try {
    startedControl = await controlServer.start(options.port || 0);
    runtimeFile = join(runtimeDir, `${process.pid}-${randomUUID()}.json`);
    writeRuntimeRecord(runtimeFile, {
      id: SIDECAR_ID,
      pid: process.pid,
      version,
      port: startedControl.port,
      token: startedControl.token,
      startedAt: Date.now()
    });

    cdpBridge.start();
    if (evolutionMaintainer) {
      evolutionMaintainer.start();
    }
    if (reminderEngine) {
      reminderEngine.start();
    }

    settingsTimer = setInterval(() => {
      const nextFingerprint = readFileFingerprint(settingsPath);
      if (nextFingerprint !== lastSettingsFingerprint) {
        lastSettingsFingerprint = nextFingerprint;
        void reloadSettings().catch(() => {
          // 定时重载异常忽略，下一周期重试
        });
      }
      const nextUpdateFingerprint = readFileFingerprint(updateStatePath);
      if (nextUpdateFingerprint !== lastUpdateStateFingerprint) {
        const reconciled = reconcileReleaseNotesState({
          dataDir,
          pluginRoot,
          currentVersion: readInstalledVersion(pluginRoot, version)
        });
        lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
        if (cdpBridge) {
          void cdpBridge.broadcastEvent('update-state-changed', { updateState: reconciled });
        }
      }
    }, settingsPollMs);
    if (typeof settingsTimer.unref === 'function') {
      settingsTimer.unref();
    }
  } catch (error) {
    await shutdown('startup-failed');
    throw error;
  }

  async function shutdown(reason = 'manual') {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (settingsTimer) {
        clearInterval(settingsTimer);
        settingsTimer = null;
      }

      if (pricingSync) {
        try {
          pricingSync.stop();
        } catch {
          // 忽略官方定价同步器停机异常
        }
        pricingSync = null;
      }

      if (quotaSampler) {
        try {
          quotaSampler.stop();
        } catch {
          // 忽略额度采集器停机异常
        }
        quotaSampler = null;
      }

      if (cacheMonitor) {
        try {
          cacheMonitor.stop();
        } catch {
          // 忽略缓存监测器停机异常
        }
        cacheMonitor = null;
      }

      if (contextLedgerMonitor) {
        try {
          contextLedgerMonitor.stop();
        } catch {
          // 忽略上下文账本监测器停机异常
        }
        contextLedgerMonitor = null;
      }

      if (evolutionMaintainer) {
        try {
          await evolutionMaintainer.stop();
        } catch {
          // 忽略演进维护器停机异常
        }
        evolutionMaintainer = null;
      }

      if (reminderEngine) {
        try {
          reminderEngine.stop();
        } catch {
          // 忽略轻提醒引擎停机异常
        }
        reminderEngine = null;
      }

      if (sessionSearchIndexer) {
        try {
          await sessionSearchIndexer.stop();
        } catch {
          // 忽略跨会话全文检索索引器停机异常
        }
        sessionSearchIndexer = null;
      }

      if (signalHandlers) {
        process.off('SIGINT', signalHandlers.onSigInt);
        process.off('SIGTERM', signalHandlers.onSigTerm);
        signalHandlers = null;
      }

      const shouldStopServers = currentSettings?.modules?.devServers?.stopOnHostExit !== false;
      if (shouldStopServers) {
        try {
          await supervisor.stopAll();
        } catch {
          // 忽略停机阶段清理异常
        }
      }

      try {
        await cdpBridge.stop();
      } catch {
        // 忽略 CDP 停机异常
      }

      try {
        await controlServer.close();
      } catch {
        // 忽略 HTTP 服务关闭异常
      }

      if (runtimeFile) {
        try {
          unlinkSync(runtimeFile);
        } catch {
          // 运行记录已被移除时忽略
        }
      }

      release();
      if (exitProcess && reason !== 'startup-failed') {
        process.exit(0);
      }
      return { stopped: true, reason };
    })();
    return shutdownPromise;
  }

  if (registerSignals) {
    const onSigInt = () => {
      void shutdown('SIGINT');
    };
    const onSigTerm = () => {
      void shutdown('SIGTERM');
    };
    signalHandlers = { onSigInt, onSigTerm };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  return {
    id: SIDECAR_ID,
    version,
    pid: process.pid,
    port: startedControl.port,
    token: startedControl.token,
    runtimeFile,
    supervisor,
    cdpBridge,
    controlServer,
    pricingSync,
    quotaSampler,
    cacheMonitor,
    contextLedgerMonitor,
    evolutionMaintainer,
    reminderEngine,
    sessionSearchIndexer,
    runEvolutionMaintenanceOnce: (opts) => (
      evolutionMaintainer
        ? evolutionMaintainer.runOnce(opts)
        : Promise.resolve({ ok: false, skipped: true, reason: 'disabled' })
    ),
    getEvolutionStatus: () => (evolutionMaintainer ? evolutionMaintainer.getStatus() : null),
    getLightModeSuggestions: () => (evolutionMaintainer ? evolutionMaintainer.getLightModeSuggestions() : {}),
    reloadSettings,
    shutdown
  };
}

function isDirectEntry() {
  if (process.env.TIANGONG_SIDECAR_NO_AUTOSTART === '1') return false;
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const resolvedArg = resolve(entryArg);
  const selfPath = resolve(fileURLToPath(import.meta.url));
  if (resolvedArg === selfPath) return true;
  const normalizedArg = resolvedArg.replace(/\\/g, '/').toLowerCase();
  if (normalizedArg.endsWith('/sidecars/native-bridge/main.mjs')) return true;
  if (normalizedArg.endsWith('/dist/sidecar.mjs')) return true;
  if (normalizedArg.endsWith('/src/sidecar/main.mjs')) return true;
  return false;
}

// AG 对 sidecar 配置 restart_policy=always。重复入口留在无业务副作用的待命态，
// 不主动退出现有实例，也不在持有者仍存活时反复启动采集、CDP 和更新器。
async function runSidecarEntry() {
  const entry = fileURLToPath(import.meta.url);
  const original = readFileFingerprint(entry);
  let waiting = false;
  for (;;) {
    if (waiting && readFileFingerprint(entry) !== original) return; // 包已变化，由宿主重拉新版本
    const instance = await startSidecar({ exitProcess: true });
    if (!instance.standby) return;
    if (!waiting) process.stderr.write('[TianGong Sidecar] 同目录已有运行实例，当前进程待命。\n');
    waiting = true;
    await new Promise(resolve => setTimeout(resolve, DEFAULT_SETTINGS_POLL_MS));
  }
}

if (isDirectEntry()) {
  runSidecarEntry().catch((err) => {
    process.stderr.write(`[TianGong Sidecar] 启动失败：${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
