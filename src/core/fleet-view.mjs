/**
 * 天工（TianGong）多 Agent 家族聚合器（零第三方依赖、全链路 Fail-Open）
 * - 以任意会话 ID 为锚点，沿 conversation_summaries.db 向上回溯至顶层 rootConversationId 并向下收集全部后代
 * - 合并各成员 conversations/<id>.db 实时模型、上下文水位、缓存命中率、估算费用与活跃时长
 * - 解析 Swarm plan.json（.system_generated/swarm/plan.json 与 swarm/plan.json）及普通子代理委派任务
 * - 按限额扫描家族成员 transcript.jsonl 提取跨 Agent 协作消息流、边拓扑与泳道时间跨度
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import {
  BUILTIN_SUBAGENT_NAMES,
  MONITOR_NAME_REGEX,
  NARRATOR_NAME_REGEX,
  getAntigravityRoot,
  isInheritedGeneration,
  isInheritedStepIndex,
  isSwarmWorkerName,
  readConversationFamilySummaries,
  readConversationForkInfo,
  readConversationGenerations,
  readConversationSteps
} from './antigravity-db.mjs';
import {
  INSIGHTS_SCHEMA_VERSION,
  formatLocalDateKey,
  isExpectedCacheDropCause,
  isSafeConversationId,
  parseWorkspaceUri
} from './insights-contract.mjs';
import {
  BLUEPRINT_STAGES,
  checkBlueprintWorkspaceScope,
  checkBlueprintWorkspaceScopeAsync,
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  getBlueprintSchedule,
  getIncompleteBlueprintGates,
  readBlueprint,
  resolveBlueprintPath
} from './blueprint.mjs';
import { hasAcceptedSlice, isV2Blueprint, requiresMigration } from './blueprint-graph.mjs';
import { liveSchedule } from './engineering-runtime.mjs';
import { readEngineeringMetrics } from './engineering-metrics.mjs';
import { redactSensitiveText } from './privacy-redact.mjs';
import {
  estimateUsageCostUsd,
  formatModelLabel,
  getRuntimePricingVersion,
  normalizeModelId
} from './models.mjs';
import {
  DEFAULT_MAX_IDLE_MINUTES,
  classifyCacheDrop,
  findPrefixChangeBetween
} from './prefix-fingerprint.mjs';
import { getStateKey } from './state.mjs';

const MAX_ANCESTOR_HOPS = 8;
const MAX_DESCENDANT_DEPTH = 6;
const MAX_MEMBER_DB_READS = 200;
const JSONL_CHUNK_BYTES = 64 * 1024;
const MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_FLEET_MESSAGES = 400;
const HARD_MAX_FLEET_MESSAGES = 2000;
const DEFAULT_MAX_FLEET_RESPONSE_BYTES = 4 * 1024 * 1024;
const FLEET_CACHE_TTL_MS = 15_000;
const FLEET_CACHE_MAX_ENTRIES = 16;
const MIN_DROP_CTX_TOKENS = 50_000;
const UNEXPECTED_DROP_MAX_IDLE_MINUTES = DEFAULT_MAX_IDLE_MINUTES;

const COLLAB_TOOL_NAMES = new Set([
  'swarm',
  'post_message',
  'invoke_subagent',
  'send_message',
  'run_workflow'
]);

const DONE_STEP_STATUS_SET = new Set([
  '3',
  'DONE',
  'CORTEX_STEP_STATUS_DONE',
  'COMPLETED'
]);

const FLEET_LRU_CACHE = new Map();

function buildFleetCacheKey(anchorId, { dataDir, appDataDir, maxMessages, maxResponseBytes } = {}) {
  const resolvedApp = getAntigravityRoot(appDataDir);
  const resolvedData = typeof dataDir === 'string' && dataDir ? dataDir : '';
  return `${resolvedData}\0${resolvedApp}\0${anchorId}\0${maxMessages}\0${maxResponseBytes}\0p${getRuntimePricingVersion()}`;
}

function getFleetCacheEntry(cacheKey, now) {
  const hit = FLEET_LRU_CACHE.get(cacheKey);
  if (!hit) return null;
  const age = now - hit.cachedAtMs;
  if (!Number.isFinite(age) || age < 0 || age >= FLEET_CACHE_TTL_MS) {
    FLEET_LRU_CACHE.delete(cacheKey);
    return null;
  }
  FLEET_LRU_CACHE.delete(cacheKey);
  FLEET_LRU_CACHE.set(cacheKey, hit);
  return hit.value;
}

function setFleetCacheEntry(cacheKey, value, now) {
  if (FLEET_LRU_CACHE.has(cacheKey)) {
    FLEET_LRU_CACHE.delete(cacheKey);
  } else if (FLEET_LRU_CACHE.size >= FLEET_CACHE_MAX_ENTRIES) {
    const oldestKey = FLEET_LRU_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      FLEET_LRU_CACHE.delete(oldestKey);
    }
  }
  FLEET_LRU_CACHE.set(cacheKey, { cachedAtMs: now, value });
}

function createEmptyFleetResponse(anchorConversationId = '', rootConversationId = '') {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    anchorConversationId,
    rootConversationId,
    hasSwarmPlan: false,
    swarmPlanPath: '',
    blueprint: null,
    dataTruncated: false,
    summary: {
      totalMembers: 0,
      runningCount: 0,
      idleCount: 0,
      killedCount: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      avgCacheHitRatePct: null,
      dataTruncated: false
    },
    members: [],
    edges: [],
    tasks: [],
    swimlanes: [],
    messages: []
  };
}

function truncateText(text, maxLen = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || maxLen <= 0) return '';
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 3)}...`;
}

function unwrapToolArg(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  const looksLikeJson =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed);
  if (!looksLikeJson) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function unwrapArgsObject(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    if (typeof rawArgs === 'string') {
      const parsed = unwrapToolArg(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return unwrapArgsObject(parsed);
      }
    }
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = unwrapToolArg(v);
  }
  return out;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function extractPromptPreview(entry) {
  const candidates = [entry.content, entry.user_input, entry.text, entry.message];
  const raw = candidates.find((v) => typeof v === 'string' && v.trim());
  if (!raw) return '';
  const reqMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const picked = reqMatch && reqMatch[1].trim() ? reqMatch[1] : raw;
  return truncateText(picked, 240);
}

function extractReplyPreview(entry) {
  const candidates = [entry.content, entry.text, entry.message];
  const raw = candidates.find((v) => typeof v === 'string' && v.trim());
  if (!raw) return '';
  return truncateText(raw, 240);
}

function extractResetSignal(entry, stepIndex) {
  const typeUpper = String(entry.type || '').trim().toUpperCase();
  if (typeUpper === 'CHECKPOINT' || typeUpper === 'COMPACTION' || typeUpper === 'SUMMARY') {
    return { stepIndex, reason: 'compaction' };
  }
  if (typeUpper === 'PLANNER_RESPONSE' || typeUpper === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') return null;
  const bodyText = [entry.content, entry.text, entry.user_input, entry.message]
    .filter((v) => typeof v === 'string' && v)
    .join('\n');
  if (!bodyText) return null;
  if (/server restart|stopped due to server restart/i.test(bodyText)) {
    return { stepIndex, reason: 'server_restart' };
  }
  if (/\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(bodyText)) {
    return { stepIndex, reason: 'compaction' };
  }
  if (/<USER_SETTINGS_CHANGE>/i.test(bodyText)) {
    return { stepIndex, reason: 'settings_change' };
  }
  return null;
}

function createEmptyTranscriptSummary() {
  return {
    transcriptMinTs: null,
    transcriptMaxTs: null,
    initialPromptPreview: '',
    lastReplyPreview: '',
    resetSignals: [],
    collabEntries: [],
    customSubagentNames: new Set(),
    hadOversizedLine: false
  };
}

/**
 * 以 64KB 缓冲流式逐行扫描成员 transcript.jsonl（跳过超 4MB 单行，绝不截断中段协作消息）
 */
function scanMemberTranscript(conversationId, appDataDir) {
  const summary = createEmptyTranscriptSummary();
  if (!isSafeConversationId(conversationId)) return summary;
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return summary;

  let fd = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return summary;

    const readBuf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let droppingOversizedLine = false;
    let offset = 0;

    const processLineBuffer = (lineBuf) => {
      const text = lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!text) return;
      let entry;
      try {
        entry = JSON.parse(text);
      } catch {
        // 单行损坏静默跳过
        return;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;

      const ts = parseTimestampMs(
        entry.tsMs ?? entry.ts ?? entry.timestamp ?? entry.created_at ?? entry.createdAt
      );
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        if (summary.transcriptMinTs === null || ts < summary.transcriptMinTs) {
          summary.transcriptMinTs = ts;
        }
        if (summary.transcriptMaxTs === null || ts > summary.transcriptMaxTs) {
          summary.transcriptMaxTs = ts;
        }
      }

      const stepIndex = Number.isInteger(entry.step_index) ? entry.step_index : null;
      const typeUpper = String(entry.type || '').trim().toUpperCase();
      const roleLower = String(entry.role || '').trim().toLowerCase();

      if (!summary.initialPromptPreview && (
        typeUpper === 'USER_INPUT' ||
        typeUpper === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        roleLower === 'user'
      )) {
        const promptPreview = extractPromptPreview(entry);
        if (promptPreview) {
          summary.initialPromptPreview = promptPreview;
        }
      }

      if (
        typeUpper === 'PLANNER_RESPONSE' ||
        typeUpper === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
        roleLower === 'assistant'
      ) {
        const replyPreview = extractReplyPreview(entry);
        if (replyPreview) {
          summary.lastReplyPreview = replyPreview;
        }
      }

      const resetSig = extractResetSignal(entry, stepIndex);
      if (resetSig) {
        summary.resetSignals.push(resetSig);
      }
      const isPlannerStep =
        typeUpper === 'PLANNER_RESPONSE' ||
        typeUpper === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
        roleLower === 'assistant';
      if (!isPlannerStep && (
        (Array.isArray(entry.media) && entry.media.length > 0) ||
        (Array.isArray(entry.attachments) && entry.attachments.length > 0) ||
        (Array.isArray(entry.images) && entry.images.length > 0)
      )) {
        summary.resetSignals.push({ stepIndex, reason: 'image_attachment' });
      }

      const calls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : (Array.isArray(entry.toolCalls) ? entry.toolCalls : []);
      if (calls.length > 0) {
        const collabCalls = [];
        for (const call of calls) {
          if (!call || typeof call !== 'object') continue;
          const toolName = String(call.name || '').trim().toLowerCase();
          if (!COLLAB_TOOL_NAMES.has(toolName)) continue;
          const args = unwrapArgsObject(call.args ?? call.arguments ?? call.input);
          if (toolName === 'invoke_subagent') {
            const typeName = String(args.TypeName ?? args.typeName ?? '').trim().toLowerCase();
            if (typeName && !BUILTIN_SUBAGENT_NAMES.has(typeName)) {
              summary.customSubagentNames.add(typeName);
            }
          }
          collabCalls.push({ toolName, args });
        }
        if (collabCalls.length > 0) {
          summary.collabEntries.push({
            stepIndex,
            tsMs: ts,
            toolCalls: collabCalls
          });
        }
      }
    };

    while (offset < st.size) {
      const bytesRead = readSync(fd, readBuf, 0, JSONL_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
          if (droppingOversizedLine) {
            droppingOversizedLine = false;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          if (pendingBytes + part.length > MAX_JSONL_LINE_BYTES) {
            summary.hadOversizedLine = true;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          let lineBuf;
          if (pendingChunks.length === 0) {
            lineBuf = part;
          } else {
            pendingChunks.push(Buffer.from(part));
            lineBuf = Buffer.concat(pendingChunks);
            pendingChunks = [];
            pendingBytes = 0;
          }
          processLineBuffer(lineBuf);
        }
      }

      if (sliceStart < bytesRead) {
        const tail = readBuf.subarray(sliceStart, bytesRead);
        if (!droppingOversizedLine) {
          if (pendingBytes + tail.length > MAX_JSONL_LINE_BYTES) {
            summary.hadOversizedLine = true;
            droppingOversizedLine = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
      }
    }

    if (!droppingOversizedLine && pendingChunks.length > 0) {
      processLineBuffer(Buffer.concat(pendingChunks));
    }
    return summary;
  } catch {
    return summary;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function loadStateCustomSubagentNames(conversationIds, { dataDir, now }) {
  const out = new Set();
  for (const id of conversationIds) {
    if (!isSafeConversationId(id)) continue;
    try {
      const record = getStateKey(`${id}::customSubagents`, { dataDir, now });
      if (Array.isArray(record?.types)) {
        for (const t of record.types) {
          const lower = String(t || '').trim().toLowerCase();
          if (lower && !BUILTIN_SUBAGENT_NAMES.has(lower)) {
            out.add(lower);
          }
        }
      }
    } catch {
      // Fail-Open：状态文件不可读时忽略
    }
  }
  return out;
}

function readSwarmPlan(rootConversationId, appDataDir) {
  if (!isSafeConversationId(rootConversationId)) {
    return { hasSwarmPlan: false, swarmPlanPath: '', plan: null };
  }
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain', rootConversationId);
  const candidates = [
    join(brainDir, '.system_generated', 'swarm', 'plan.json'),
    join(brainDir, 'swarm', 'plan.json')
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const raw = readFileSyncWithRetry(candidate);
      if (raw === null) continue;
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          hasSwarmPlan: true,
          swarmPlanPath: candidate,
          plan: parsed
        };
      }
    } catch {
      // 单份 plan.json 损坏时继续探测备用路径
    }
  }
  return { hasSwarmPlan: false, swarmPlanPath: '', plan: null };
}

function isUserInputStep(stepType) {
  const s = String(stepType || '').trim();
  return s === '14' || /USER_INPUT/i.test(s);
}

function collectTranscriptSignalsForStepRange(resetSignals, prevStepIdx, curStepIdx) {
  const signals = {
    serverRestart: false,
    compaction: false,
    settingsChange: false,
    hasNewImage: false
  };
  if (!Array.isArray(resetSignals) || resetSignals.length === 0) return signals;
  const minStep = Number.isInteger(prevStepIdx) ? prevStepIdx : -1;
  const maxStep = Number.isInteger(curStepIdx) ? curStepIdx : Infinity;
  for (const sig of resetSignals) {
    if (Number.isInteger(sig.stepIndex) && Number.isInteger(curStepIdx)) {
      if (sig.stepIndex <= minStep || sig.stepIndex > maxStep) continue;
    }
    if (sig.reason === 'server_restart') signals.serverRestart = true;
    else if (sig.reason === 'compaction') signals.compaction = true;
    else if (sig.reason === 'settings_change') signals.settingsChange = true;
    else if (sig.reason === 'image_attachment') signals.hasNewImage = true;
  }
  return signals;
}

function computeMemberDbMetrics(rawNode, { dataDir, appDataDir, transcriptSummary, readDb }) {
  const convId = rawNode.conversationId;
  const summarySteps = Math.max(0, Number(rawNode.stepCount) || 0);
  const summaryLastMs = rawNode.lastModifiedMs > 0 ? rawNode.lastModifiedMs : null;

  let generations = [];
  let steps = [];
  let forkInfo = { isForked: false, inheritedCutoffStepIdx: -1, forkCreatedMs: null };
  if (readDb && isSafeConversationId(convId)) {
    forkInfo = readConversationForkInfo(convId, { appDataDir });
    generations = readConversationGenerations(convId, { appDataDir });
    steps = readConversationSteps(convId, { appDataDir });
  }

  const stepTsMap = new Map();
  let userInputCount = 0;
  let postForkStepsCount = 0;
  let stepDurationSum = 0;
  let hasStepDuration = false;
  let hasCompletedStep = false;
  let minTs = null;
  let maxTs = null;

  const trackTs = (ts) => {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      if (minTs === null || ts < minTs) minTs = ts;
      if (maxTs === null || ts > maxTs) maxTs = ts;
    }
  };

  for (const step of steps) {
    if (Number.isInteger(step.idx) && typeof step.timestampMs === 'number' && step.timestampMs > 0) {
      stepTsMap.set(step.idx, step.timestampMs);
    }
    if (forkInfo.isForked && isInheritedStepIndex(step.idx, forkInfo)) {
      continue;
    }
    postForkStepsCount += 1;
    if (isUserInputStep(step.stepType)) userInputCount += 1;
    const stStr = String(step.status || '').trim().toUpperCase();
    if (DONE_STEP_STATUS_SET.has(stStr)) {
      hasCompletedStep = true;
    }
    const t = step.timings || {};
    trackTs(t.createdMs);
    trackTs(t.viewableMs);
    trackTs(t.finishedMs);
    trackTs(t.completedMs);
    trackTs(step.timestampMs);
    if (typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs >= 0) {
      stepDurationSum += t.durationMs;
      hasStepDuration = true;
    }
  }

  if (steps.length === 0 && !rawNode.isRunning && !rawNode.killed && summarySteps > 0) {
    hasCompletedStep = true;
  }

  trackTs(transcriptSummary?.transcriptMinTs);
  trackTs(transcriptSummary?.transcriptMaxTs);

  let latestModelRaw = '';
  let latestNormalizedModel = '';
  let latestCtxGen = null;
  let sumProviderInput = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let sumCostUsd = 0;
  let unpricedCalls = 0;
  let genDurationSum = 0;
  let unexpectedDrops = 0;
  let postForkGenCount = 0;
  const seenModels = new Map();
  let lastRequestMs = 0;

  for (const gen of generations) {
    if (gen.modelName || gen.normalizedModel) {
      latestModelRaw = gen.modelName || gen.normalizedModel;
      latestNormalizedModel = gen.normalizedModel || normalizeModelId(latestModelRaw);
    }
    if (gen.ctxTokens > 0 || gen.contextMaxTokens > 0 || gen.providerInputTokens !== null) {
      latestCtxGen = gen;
    }

    const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
    const maxStepIdx = stepIndices.length > 0 ? Math.max(...stepIndices) : null;
    const rowTs =
      (maxStepIdx !== null ? stepTsMap.get(maxStepIdx) : null) ||
      lastRequestMs ||
      summaryLastMs ||
      transcriptSummary?.transcriptMaxTs ||
      transcriptSummary?.transcriptMinTs ||
      0;

    // 跳过分叉前从父会话继承的历史调用，防止编队视图重复计费
    if (forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs })) {
      continue;
    }

    const uncached = Math.max(0, Number(gen.inputTokens) || 0);
    const cacheRead = Math.max(0, Number(gen.cacheReadTokens) || 0);
    const output = Math.max(0, Number(gen.outputTokens) || 0);
    const providerIn = gen.providerInputTokens !== null && gen.providerInputTokens !== undefined
      ? Math.max(0, Number(gen.providerInputTokens) || 0)
      : (uncached + cacheRead);

    sumProviderInput += providerIn;
    sumCacheRead += cacheRead;
    sumOutput += output;

    if (uncached > 0 || cacheRead > 0 || output > 0) {
      const dateKey = rowTs > 0 ? formatLocalDateKey(rowTs) : '';
      const cost = estimateUsageCostUsd({
        inputTokens: uncached,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        model: gen.modelName || gen.normalizedModel || '',
        date: dateKey,
        strictUnpriced: true
      });
      sumCostUsd += cost.totalUsd;
      if (cost.unpriced === true) {
        unpricedCalls += 1;
      }
    }

    if (typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs) && gen.ttftMs > 0) {
      genDurationSum += gen.ttftMs;
    }
    if (typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs) && gen.streamingMs > 0) {
      genDurationSum += gen.streamingMs;
    }

    // 与 cache-monitor 同口径识别同模型短间隔突发掉缓存
    if (providerIn > 0) {
      const modelKey = gen.normalizedModel || normalizeModelId(gen.modelName) || String(gen.modelName || 'unknown').toLowerCase();
      const isPostForkFirstCall = Boolean(forkInfo.isForked && postForkGenCount === 0);
      const isFirstCall = !forkInfo.isForked && gen.idx === 0 && seenModels.size === 0;
      const prevModel = seenModels.get(modelKey) || null;
      if (!isFirstCall && !isPostForkFirstCall && prevModel && providerIn >= MIN_DROP_CTX_TOKENS) {
        const isFullDrop = cacheRead === 0;
        const isSharpDrop = prevModel.lastCtxTokens >= MIN_DROP_CTX_TOKENS &&
          cacheRead < prevModel.lastCtxTokens * 0.7 &&
          (cacheRead / providerIn) < 0.25;
        if (isFullDrop || isSharpDrop) {
          const idleMinutes = prevModel.lastRequestMs && rowTs > 0
            ? Math.max(0, (rowTs - prevModel.lastRequestMs) / 60000)
            : Infinity;
          const transcriptSignals = collectTranscriptSignalsForStepRange(
            transcriptSummary?.resetSignals,
            prevModel.lastStepIdx,
            maxStepIdx
          );
          const hasLocalReset = Boolean(
            transcriptSignals.serverRestart ||
            transcriptSignals.compaction ||
            transcriptSignals.settingsChange ||
            transcriptSignals.hasNewImage
          );
          try {
            const prefixChanges = (prevModel.lastRequestMs > 0 || rowTs > 0)
              ? findPrefixChangeBetween(prevModel.lastRequestMs, rowTs, {
                  dataDir,
                  workspaceRoot: rawNode.workspaceUris?.[0] || undefined
                })
              : [];
            const attribution = classifyCacheDrop({
              prevGen: {
                ctxTokens: prevModel.lastCtxTokens,
                modelName: gen.modelName
              },
              currGen: gen,
              prevTsMs: prevModel.lastRequestMs,
              currTsMs: rowTs,
              idleMinutes,
              transcriptSignals,
              prefixChanges,
              minDropCtxTokens: MIN_DROP_CTX_TOKENS,
              unexpectedDropMaxIdleMinutes: UNEXPECTED_DROP_MAX_IDLE_MINUTES
            });
            if (!isExpectedCacheDropCause(attribution.cause)) {
              unexpectedDrops += 1;
            }
          } catch {
            if (!hasLocalReset && idleMinutes < UNEXPECTED_DROP_MAX_IDLE_MINUTES) {
              unexpectedDrops += 1;
            }
          }
        }
      }
      if (rowTs > 0) lastRequestMs = Math.max(lastRequestMs, rowTs);
      seenModels.set(modelKey, {
        lastRequestMs: rowTs,
        lastCtxTokens: providerIn,
        lastStepIdx: maxStepIdx
      });
      postForkGenCount += 1;
    }
  }

  const lastGen = generations.length > 0 ? generations[generations.length - 1] : null;
  const chosenGen = (lastGen && (lastGen.ctxTokens > 0 || lastGen.providerInputTokens !== null))
    ? lastGen
    : latestCtxGen;

  const ctxTokens = Math.max(0, Number(chosenGen?.ctxTokens) || 0);
  const contextMaxTokens = Math.max(0, Number(chosenGen?.contextMaxTokens) || 0);
  const contextFillPct = contextMaxTokens > 0
    ? Number(Math.min(100, Math.max(0, (ctxTokens / contextMaxTokens) * 100)).toFixed(1))
    : null;
  const cacheHitRatePct = sumProviderInput > 0
    ? Number(Math.min(100, Math.max(0, (sumCacheRead / sumProviderInput) * 100)).toFixed(1))
    : null;

  const model = latestNormalizedModel || latestModelRaw || '';
  const modelLabel = latestModelRaw ? (formatModelLabel(latestModelRaw) || latestModelRaw) : '';
  const stepsCount = steps.length > 0
    ? (forkInfo.isForked ? postForkStepsCount : steps.length)
    : summarySteps;
  const turnsCount = userInputCount > 0 ? userInputCount : (forkInfo.isForked ? postForkGenCount : generations.length);
  const startedAtMs = minTs ?? summaryLastMs;
  const lastActiveMs = maxTs ?? summaryLastMs;
  const activeDurationMs = Math.round(hasStepDuration ? stepDurationSum : genDurationSum);

  return {
    model,
    modelLabel,
    stepsCount,
    turnsCount,
    ctxTokens,
    contextMaxTokens,
    contextFillPct,
    cacheHitRatePct,
    estimatedCostUsd: Number(sumCostUsd.toFixed(6)),
    unpricedCalls,
    unexpectedDrops,
    startedAtMs,
    lastActiveMs,
    activeDurationMs,
    hasCompletedStep,
    totalTokens: sumProviderInput + sumOutput,
    sumProviderInput,
    sumCacheRead,
    stepTsMap
  };
}

function classifyMemberKind(node, rootConversationId, customSubagentNames) {
  const agentName = String(node.agentName || '').trim();
  const isRoot = node.conversationId === rootConversationId;
  if (isRoot) {
    if (!node.parentConversationId && agentName && BUILTIN_SUBAGENT_NAMES.has(agentName.toLowerCase())) {
      return 'subagent';
    }
    return 'root';
  }
  if (MONITOR_NAME_REGEX.test(agentName)) {
    return 'monitor';
  }
  if (NARRATOR_NAME_REGEX.test(agentName)) {
    return 'narrator';
  }
  if (isSwarmWorkerName(agentName, customSubagentNames)) {
    return 'swarm_worker';
  }
  return 'subagent';
}

function resolveMemberTarget(rawName, fromId, members, membersByName, rootId) {
  const clean = String(rawName || '').trim();
  if (!clean) return { toId: '', toName: '' };
  const lower = clean.toLowerCase();
  if (lower === 'all') {
    return { toId: '', toName: 'all' };
  }
  if (lower === 'coordinator') {
    const rootMember = members.find((m) => m.conversationId === rootId);
    return {
      toId: rootId,
      toName: rootMember?.displayName || 'coordinator'
    };
  }
  const candidates = membersByName.get(lower) || [];
  if (candidates.length > 0) {
    const childMatch = candidates.find((c) => c.parentConversationId === fromId) || candidates[0];
    return {
      toId: childMatch.conversationId,
      toName: childMatch.displayName || clean
    };
  }
  const idMatch = members.find((m) => m.conversationId === clean);
  if (idMatch) {
    return {
      toId: idMatch.conversationId,
      toName: idMatch.displayName || clean
    };
  }
  return { toId: '', toName: clean };
}

function appendMapList(map, key, val) {
  if (!key || !val) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(val);
}

function extractCollaborationFromTranscripts(members, memberMetaById, rootId, now, maxMessages) {
  const membersByName = new Map();
  for (const m of members) {
    const key = String(m.agentName || '').trim().toLowerCase();
    if (!key) continue;
    if (!membersByName.has(key)) membersByName.set(key, []);
    membersByName.get(key).push(m);
  }

  const messages = [];
  const delegations = [];
  const doneSenders = new Set();
  const swarmAddBriefsByName = new Map();

  for (let mIdx = 0; mIdx < members.length; mIdx++) {
    const member = members[mIdx];
    const meta = memberMetaById.get(member.conversationId);
    const entries = meta?.collabEntries || [];
    const stepTsMap = meta?.stepTsMap || new Map();
    const fromId = member.conversationId;
    const fromName = member.isRoot && !member.agentName ? 'coordinator' : member.displayName;
    const fallbackTs = member.lastActiveMs || member.startedAtMs || now;

    for (let eIdx = 0; eIdx < entries.length; eIdx++) {
      const entry = entries[eIdx];
      const stepIndex = Number.isInteger(entry.stepIndex) ? entry.stepIndex : null;
      const entryTs =
        entry.tsMs ||
        (stepIndex !== null ? stepTsMap.get(stepIndex) : null) ||
        fallbackTs;
      const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];

      for (let cIdx = 0; cIdx < calls.length; cIdx++) {
        const call = calls[cIdx];
        const toolName = call?.toolName || '';
        const args = call?.args || {};
        const msgId = `${fromId.slice(0, 8)}-${stepIndex ?? eIdx}-${cIdx}`;

        if (toolName === 'swarm') {
          const action = String(args.action || '').trim().toLowerCase();
          const rawTargetName = String(args.name || '').trim();
          const model = String(args.model || '').trim();
          const brief = String(args.brief || '').trim();
          if (action === 'add') {
            const tasksArr = Array.isArray(args.tasks) ? args.tasks : null;
            const nVal = Number(args.n);
            const batchCount = tasksArr?.length > 1
              ? tasksArr.length
              : (Number.isFinite(nVal) && nVal > 1 ? Math.floor(nVal) : 1);
            const lookupName = batchCount > 1 && rawTargetName ? `${rawTargetName}-1` : rawTargetName;
            const resolved = resolveMemberTarget(lookupName, fromId, members, membersByName, rootId);
            const toName = batchCount > 1
              ? `${rawTargetName || 'worker'} (x${batchCount})`
              : (resolved.toName || rawTargetName || 'worker');
            const toId = batchCount === 1 ? resolved.toId : '';
            if (brief && rawTargetName) {
              const baseLower = rawTargetName.toLowerCase();
              appendMapList(swarmAddBriefsByName, baseLower, brief);
              if (batchCount > 1) {
                for (let bi = 1; bi <= batchCount; bi++) {
                  const shardText = Array.isArray(tasksArr) && typeof tasksArr[bi - 1] === 'string'
                    ? `${brief}\n${tasksArr[bi - 1]}`
                    : brief;
                  appendMapList(swarmAddBriefsByName, `${baseLower}-${bi}`, shardText);
                }
              }
            }
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId,
              toName,
              kind: 'swarm_add',
              summary: truncateText(
                `派生 ${toName}${model ? ` [${model}]` : ''}${brief ? `：${truncateText(brief, 120)}` : ''}`,
                300
              ),
              stepIndex
            });
          } else if (action === 'kill') {
            const resolved = resolveMemberTarget(rawTargetName, fromId, members, membersByName, rootId);
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId: resolved.toId,
              toName: resolved.toName || rawTargetName || 'worker',
              kind: 'status',
              summary: truncateText(`退役成员 ${resolved.toName || rawTargetName || 'worker'}`, 300),
              stepIndex
            });
          } else if (action === 'model') {
            const resolved = rawTargetName
              ? resolveMemberTarget(rawTargetName, fromId, members, membersByName, rootId)
              : { toId: fromId, toName: fromName };
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId: resolved.toId,
              toName: resolved.toName || rawTargetName || fromName,
              kind: 'status',
              summary: truncateText(`切换 ${resolved.toName || fromName} 模型为 ${model || '默认'}`, 300),
              stepIndex
            });
          }
          continue;
        }

        if (toolName === 'post_message') {
          const text = String(args.text || args.message || '').trim();
          const mentionMatches = [...text.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
          let targetInfo = { toId: '', toName: 'board' };
          for (const mention of mentionMatches) {
            if (mention.toLowerCase() === String(member.agentName || '').toLowerCase()) continue;
            const resolved = resolveMemberTarget(mention, fromId, members, membersByName, rootId);
            if (resolved.toId || resolved.toName === 'all') {
              targetInfo = resolved;
              break;
            }
            if (targetInfo.toName === 'board') {
              targetInfo = resolved;
            }
          }
          if (!member.isRoot && /^@?coordinator\b/i.test(text) && !targetInfo.toId) {
            targetInfo = resolveMemberTarget('coordinator', fromId, members, membersByName, rootId);
          }
          if (/\[done\]/i.test(text) && member.agentName) {
            doneSenders.add(member.agentName.toLowerCase());
          }
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: targetInfo.toId,
            toName: targetInfo.toName || 'board',
            kind: 'swarm_post',
            summary: truncateText(text, 300) || '发送公告板消息',
            stepIndex
          });
          continue;
        }

        if (toolName === 'invoke_subagent') {
          const typeName = String(args.TypeName ?? args.typeName ?? '').trim();
          const role = String(args.Role ?? args.role ?? '').trim();
          const model = String(args.Model ?? args.model ?? '').trim();
          const prompt = String(args.Prompt ?? args.prompt ?? '').trim();
          const resolved = resolveMemberTarget(typeName, fromId, members, membersByName, rootId);
          const toName = resolved.toName || typeName || role || 'subagent';
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: resolved.toId,
            toName,
            kind: 'invoke_subagent',
            summary: truncateText(
              `委派 ${toName}${role && role !== toName ? ` (${role})` : ''}${model ? ` [${model}]` : ''}${prompt ? `：${truncateText(prompt, 120)}` : ''}`,
              300
            ),
            stepIndex
          });
          delegations.push({
            id: `delegation-${msgId}`,
            tool: 'invoke_subagent',
            parentId: fromId,
            parentName: fromName,
            typeName,
            role,
            prompt,
            matchedId: resolved.toId,
            stepIndex,
            used: false
          });
          continue;
        }

        if (toolName === 'send_message') {
          const rawTarget = String(
            args.conversationId ?? args.ConversationId ?? args.target ?? args.Target ?? args.agentId ?? args.id ?? args.to ?? ''
          ).trim();
          const text = String(
            args.message ?? args.Message ?? args.text ?? args.Text ?? args.content ?? args.Content ?? args.prompt ?? args.Prompt ?? ''
          ).trim();
          const resolved = resolveMemberTarget(rawTarget, fromId, members, membersByName, rootId);
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: resolved.toId,
            toName: resolved.toName || rawTarget || 'subagent',
            kind: 'send_message',
            summary: truncateText(text, 300) || truncateText(`向 ${resolved.toName || rawTarget || 'subagent'} 发送消息`, 300),
            stepIndex
          });
          continue;
        }

        if (toolName === 'run_workflow') {
          const desc = String(args.Description ?? args.description ?? '').trim();
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: '',
            toName: desc || 'workflow',
            kind: 'invoke_subagent',
            summary: truncateText(`启动工作流${desc ? `：${truncateText(desc, 120)}` : ''}`, 300),
            stepIndex
          });
          delegations.push({
            id: `workflow-${msgId}`,
            tool: 'run_workflow',
            parentId: fromId,
            parentName: fromName,
            typeName: 'workflow',
            role: desc || '批量工作流',
            prompt: desc,
            matchedId: '',
            stepIndex,
            used: false
          });
        }
      }
    }
  }

  messages.sort((a, b) => {
    if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
    const sa = a.stepIndex ?? 0;
    const sb = b.stepIndex ?? 0;
    if (sa !== sb) return sa - sb;
    return a.id.localeCompare(b.id);
  });

  let messagesTruncated = false;
  let droppedFromIds = new Set();
  const cappedMessages = messages.length > maxMessages
    ? (() => {
        messagesTruncated = true;
        const cut = messages.length - maxMessages;
        droppedFromIds = new Set(messages.slice(0, cut).map((m) => m.fromId).filter(Boolean));
        return messages.slice(cut);
      })()
    : messages;

  return {
    allMessages: messages,
    messages: cappedMessages,
    messagesTruncated,
    droppedFromIds,
    delegations,
    doneSenders,
    swarmAddBriefsByName
  };
}

function buildFleetEdges(members, messages) {
  const memberIds = new Set(members.map((m) => m.conversationId));
  const edges = [];

  for (const m of members) {
    if (m.isRoot) continue;
    if (!m.parentConversationId || m.conversationId === m.parentConversationId) continue;
    if (!memberIds.has(m.parentConversationId)) continue;
    let label = 'subagent';
    if (m.kind === 'monitor') label = 'monitor';
    else if (m.kind === 'narrator') label = 'narrator';
    else if (m.kind === 'swarm_worker') label = 'swarm';
    edges.push({
      fromId: m.parentConversationId,
      toId: m.conversationId,
      kind: 'spawn',
      label,
      count: 1
    });
  }

  const msgCounts = new Map();
  for (const msg of messages) {
    if (msg.kind !== 'swarm_post' && msg.kind !== 'send_message') continue;
    if (!msg.fromId || !msg.toId || msg.fromId === msg.toId) continue;
    if (!memberIds.has(msg.fromId) || !memberIds.has(msg.toId)) continue;
    const pairKey = `${msg.fromId}=>${msg.toId}`;
    const prev = msgCounts.get(pairKey) || { fromId: msg.fromId, toId: msg.toId, count: 0 };
    prev.count += 1;
    msgCounts.set(pairKey, prev);
  }

  for (const entry of msgCounts.values()) {
    edges.push({
      fromId: entry.fromId,
      toId: entry.toId,
      kind: 'message',
      label: `${entry.count} 条消息`,
      count: entry.count
    });
  }

  return edges;
}

function buildThreadGroupMap(plan) {
  const taskToGroup = new Map();
  const taskToGoal = new Map();
  if (!plan || !plan.threads) return { taskToGroup, taskToGoal };

  const threads = Array.isArray(plan.threads)
    ? plan.threads
    : (typeof plan.threads === 'object' ? Object.entries(plan.threads).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) })) : []);

  for (const thread of threads) {
    if (!thread || typeof thread !== 'object') continue;
    const groupTitle = String(thread.title || thread.name || thread.id || '').trim();
    const goal = String(thread.goal || '').trim();
    const taskIds = Array.isArray(thread.tasks) ? thread.tasks : [];
    for (const tid of taskIds) {
      const cleanId = String(tid || '').trim();
      if (!cleanId) continue;
      if (groupTitle) taskToGroup.set(cleanId, groupTitle);
      if (goal) taskToGoal.set(cleanId, goal);
    }
  }
  return { taskToGroup, taskToGoal };
}

function inferSwarmTaskStatus(explicitStatus, owner, id, membersByName, doneSenders) {
  if (typeof explicitStatus === 'string' && explicitStatus.trim()) {
    return explicitStatus.trim();
  }
  const ownerLower = String(owner || '').trim().toLowerCase();
  const idLower = String(id || '').trim().toLowerCase();
  const matchedMember = membersByName.get(ownerLower) || membersByName.get(idLower) || null;
  if (doneSenders.has(ownerLower) || doneSenders.has(idLower)) {
    return matchedMember?.isRunning ? 'running' : 'done';
  }
  if (!matchedMember) return 'pending';
  if (matchedMember.isRunning) return 'running';
  if (matchedMember.killed) return 'killed';
  return 'idle';
}

const URL_REGEX = /(?:https?|file|vscode-remote|ssh):\/\/[^\s"'`<>()[\]]+/gi;
const FORBIDDEN_SECTION_HEADER_REGEX = /^[\s#*\-【[]*(?:严禁事项|禁止修改|不得修改|禁止触碰|forbidden|do\s+not\s+touch)/i;
const SECTION_HEADER_REGEX = /^\s*【[^】]+】/;
const NEGATIVE_PATH_CLAUSE_REGEX = /(?:(?:严禁|禁止|不得|不要|切勿|绝不|勿).{0,8}(?:修改|改动|编辑|触碰|动)|do\s+not\s+(?:modify|edit|touch|change)|must\s+not\s+(?:modify|edit|touch|change)|never\s+(?:modify|edit|touch|change))/i;
const WRITE_SCOPE_PATH_REGEX = /(?<=^|[\s`"'(,:;[（【\-、，；：])((?:\.{1,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.*-]+\.[A-Za-z0-9]{1,10}|(?:\.{1,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])+(?:[A-Za-z0-9_.*-]*\*[A-Za-z0-9_.*-]*)?|[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|md|mdx|css|scss|html|htm|ps1|psm1|sh|py|cs|yml|yaml|toml|sql))(?=$|[\s`"'),;:.\]}）】，、；。])/g;

function normalizeWriteScopeItem(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .replace(/^[`"']+|[`"']+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!cleaned || /^(?:https?|file|vscode-remote|ssh):\/\//i.test(cleaned)) return '';
  return cleaned;
}

function extractWriteScopesFromText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const found = [];
  const seen = new Set();
  const lines = rawText.split(/\r?\n/);
  let inForbiddenSection = false;

  for (const line of lines) {
    if (FORBIDDEN_SECTION_HEADER_REGEX.test(line)) {
      inForbiddenSection = true;
      continue;
    }
    if (SECTION_HEADER_REGEX.test(line)) {
      inForbiddenSection = false;
    }
    if (inForbiddenSection) continue;

    for (const clause of line.split(/[。;；]/)) {
      if (!clause || NEGATIVE_PATH_CLAUSE_REGEX.test(clause)) continue;
      const sanitized = clause.replace(URL_REGEX, ' ');
      WRITE_SCOPE_PATH_REGEX.lastIndex = 0;
      let match;
      while ((match = WRITE_SCOPE_PATH_REGEX.exec(sanitized)) !== null) {
        const norm = normalizeWriteScopeItem(match[1]);
        if (!norm || !/[A-Za-z]/.test(norm) || seen.has(norm)) continue;
        seen.add(norm);
        found.push(norm);
      }
    }
  }
  return found;
}

function collectTaskWriteScopes(rawTask, swarmBriefs = []) {
  const scopeSet = new Set();
  const addScope = (item) => {
    const norm = normalizeWriteScopeItem(item);
    if (norm) scopeSet.add(norm);
  };

  if (rawTask && typeof rawTask === 'object') {
    for (const rawField of [
      rawTask.writeScopes,
      rawTask.write_scopes,
      rawTask.files,
      rawTask.ownedFiles,
      rawTask.paths
    ]) {
      if (Array.isArray(rawField)) {
        for (const item of rawField) addScope(item);
      } else if (typeof rawField === 'string' && rawField.trim()) {
        for (const p of extractWriteScopesFromText(rawField)) addScope(p);
      }
    }
  }

  const textSources = typeof rawTask === 'string'
    ? [rawTask, ...swarmBriefs]
    : [
        rawTask?.brief,
        rawTask?.detail,
        rawTask?.description,
        rawTask?.goal,
        rawTask?.title,
        ...swarmBriefs
      ];
  for (const txt of textSources) {
    if (typeof txt !== 'string' || !txt.trim()) continue;
    for (const p of extractWriteScopesFromText(txt)) {
      addScope(p);
    }
  }
  return Array.from(scopeSet);
}

function resolveDelegationTaskStatus(member, meta) {
  if (!member) return 'pending';
  if (member.isRunning) return 'in_progress';
  if (member.killed) return 'completed';
  if (meta?.hasCompletedStep) return 'completed';
  return 'pending';
}

function findMatchingWorkflowMember(delegation, members, matchedMemberIds) {
  if (!delegation || delegation.tool !== 'run_workflow') return null;
  const roleLower = String(delegation.role || '').trim().toLowerCase();
  const promptLower = String(delegation.prompt || '').trim().toLowerCase();
  for (const m of members) {
    if (matchedMemberIds.has(m.conversationId)) continue;
    if (m.parentConversationId !== delegation.parentId) continue;
    const nameLower = String(m.agentName || '').trim().toLowerCase();
    const titleLower = String(m.title || '').trim().toLowerCase();
    if (
      nameLower === 'workflow' ||
      (roleLower && titleLower && titleLower === roleLower) ||
      (promptLower && titleLower && titleLower === promptLower)
    ) {
      return m;
    }
  }
  return null;
}

function buildFleetTasks(plan, members, memberMetaById, delegations, doneSenders, swarmAddBriefsByName) {
  const tasks = [];
  const membersById = new Map(members.map((m) => [m.conversationId, m]));
  const membersByName = new Map();
  for (const m of members) {
    const k = String(m.agentName || '').trim().toLowerCase();
    if (k && !membersByName.has(k)) membersByName.set(k, m);
  }

  if (plan) {
    const { taskToGroup, taskToGoal } = buildThreadGroupMap(plan);
    const rawTasks = plan.tasks;
    const entries = [];
    if (Array.isArray(rawTasks)) {
      for (let i = 0; i < rawTasks.length; i++) {
        const item = rawTasks[i];
        if (typeof item === 'string') {
          entries.push([`task-${i + 1}`, item]);
        } else if (item && typeof item === 'object') {
          entries.push([String(item.id || `task-${i + 1}`), item]);
        }
      }
    } else if (rawTasks && typeof rawTasks === 'object') {
      for (const [key, val] of Object.entries(rawTasks)) {
        entries.push([String(key), val]);
      }
    }

    for (const [rawId, val] of entries) {
      const id = rawId.trim();
      if (!id) continue;
      if (typeof val === 'string') {
        const owner = id;
        const group = taskToGroup.get(id) || String(plan.goal?.title || 'Swarm 任务');
        const detail = truncateText(taskToGoal.get(id), 600);
        const briefs = [
          ...(swarmAddBriefsByName?.get(owner.toLowerCase()) || []),
          ...(owner.toLowerCase() !== id.toLowerCase() ? (swarmAddBriefsByName?.get(id.toLowerCase()) || []) : [])
        ];
        const writeScopes = collectTaskWriteScopes(val, briefs);
        tasks.push({
          id,
          title: val.trim() || id,
          status: inferSwarmTaskStatus('', owner, id, membersByName, doneSenders),
          owner,
          group,
          dependencies: [],
          source: 'swarm_plan',
          ...(detail ? { detail } : {}),
          ...(writeScopes.length > 0 ? { writeScopes } : {})
        });
      } else if (val && typeof val === 'object') {
        const owner = String(val.owner || val.agent || val.assignee || id).trim();
        const title = String(val.title || val.description || val.summary || val.name || id).trim();
        const group = String(val.group || val.thread || taskToGroup.get(id) || plan.goal?.title || 'Swarm 任务').trim();
        const rawDeps = Array.isArray(val.dependencies)
          ? val.dependencies
          : (Array.isArray(val.dependsOn) ? val.dependsOn : []);
        const dependencies = rawDeps.map((d) => String(d || '').trim()).filter(Boolean);
        const rawDetail = String(
          val.detail || val.goal || (val.title && val.description ? val.description : '') || taskToGoal.get(id) || ''
        ).trim();
        const detail = truncateText(rawDetail, 600);
        const briefs = [
          ...(swarmAddBriefsByName?.get(owner.toLowerCase()) || []),
          ...(owner.toLowerCase() !== id.toLowerCase() ? (swarmAddBriefsByName?.get(id.toLowerCase()) || []) : [])
        ];
        const writeScopes = collectTaskWriteScopes(val, briefs);
        tasks.push({
          id,
          title,
          status: inferSwarmTaskStatus(val.status, owner, id, membersByName, doneSenders),
          owner,
          group,
          dependencies,
          source: 'swarm_plan',
          ...(detail ? { detail } : {}),
          ...(writeScopes.length > 0 ? { writeScopes } : {})
        });
      }
    }
  }

  // 将非 Swarm 子代理成员与工作流委派整理为统一任务项（映射实时状态，不硬编码 done）
  const matchedMemberIds = new Set();
  for (const m of members) {
    if (m.kind !== 'subagent') continue;
    const lowerName = String(m.agentName || '').trim().toLowerCase();
    const matchedDelegation = delegations.find((d) =>
      !d.used &&
      d.tool === 'invoke_subagent' &&
      (d.matchedId === m.conversationId || (lowerName && d.typeName.toLowerCase() === lowerName))
    );
    if (matchedDelegation) matchedDelegation.used = true;
    matchedMemberIds.add(m.conversationId);

    const parent = membersById.get(m.parentConversationId);
    const parentLabel = parent && !parent.isRoot ? parent.displayName : '';
    const group = parentLabel ? `${parentLabel} · 子代理` : '子代理委派';
    const title = matchedDelegation?.role || m.title || matchedDelegation?.typeName || m.displayName;
    const detail = matchedDelegation?.prompt ? truncateText(matchedDelegation.prompt, 600) : '';
    const meta = memberMetaById.get(m.conversationId);
    tasks.push({
      id: `subagent-${m.conversationId}`,
      title,
      status: resolveDelegationTaskStatus(m, meta),
      owner: m.displayName,
      group,
      dependencies: [],
      source: 'delegation',
      stepIndex: matchedDelegation ? matchedDelegation.stepIndex : null,
      ...(detail ? { detail } : {})
    });
  }

  for (const d of delegations) {
    if (d.used) continue;
    let matchedMember = d.matchedId ? (membersById.get(d.matchedId) || null) : null;
    if (!matchedMember && d.tool === 'run_workflow') {
      matchedMember = findMatchingWorkflowMember(d, members, matchedMemberIds);
      if (matchedMember) matchedMemberIds.add(matchedMember.conversationId);
    }
    const meta = matchedMember ? memberMetaById.get(matchedMember.conversationId) : null;
    const title = d.role || d.typeName || '子代理委派';
    const detail = d.prompt ? truncateText(d.prompt, 600) : '';
    tasks.push({
      id: d.id,
      title,
      status: resolveDelegationTaskStatus(matchedMember, meta),
      owner: matchedMember?.displayName || d.typeName || 'subagent',
      group: d.tool === 'run_workflow' ? '工作流编排' : '子代理委派',
      dependencies: [],
      source: 'delegation',
      stepIndex: d.stepIndex ?? null,
      ...(detail ? { detail } : {})
    });
  }

  return tasks;
}

function buildFleetSwimlanes(members, now) {
  return members.map((m) => {
    const startMs = m.startedAtMs ?? m.lastActiveMs ?? now;
    const rawEnd = m.lastActiveMs ?? (m.isRunning ? now : startMs);
    const endMs = Math.max(startMs, rawEnd);
    const status = m.killed ? 'killed' : (m.isRunning ? 'running' : 'idle');
    const label = m.modelLabel
      ? `${m.displayName} · ${m.modelLabel}`
      : `${m.displayName} (${m.stepsCount}步)`;
    return {
      conversationId: m.conversationId,
      agentName: m.displayName,
      startMs,
      endMs,
      status,
      label
    };
  });
}

function buildFleetSummary(members, memberMetaById, dataTruncated = false) {
  let runningCount = 0;
  let idleCount = 0;
  let killedCount = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalProviderInput = 0;
  let totalCacheRead = 0;

  for (const m of members) {
    if (m.killed) killedCount += 1;
    else if (m.isRunning) runningCount += 1;
    else idleCount += 1;

    const meta = memberMetaById.get(m.conversationId);
    totalTokens += meta?.totalTokens || 0;
    totalCostUsd += m.estimatedCostUsd || 0;
    totalProviderInput += meta?.sumProviderInput || 0;
    totalCacheRead += meta?.sumCacheRead || 0;
  }

  const avgCacheHitRatePct = totalProviderInput > 0
    ? Number(Math.min(100, Math.max(0, (totalCacheRead / totalProviderInput) * 100)).toFixed(1))
    : null;

  return {
    totalMembers: members.length,
    runningCount,
    idleCount,
    killedCount,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    avgCacheHitRatePct,
    dataTruncated: Boolean(dataTruncated)
  };
}

function markDroppedMessageMembers(members, droppedMessages) {
  if (!Array.isArray(droppedMessages) || droppedMessages.length === 0) return;
  const droppedIds = new Set(droppedMessages.map((m) => m?.fromId).filter(Boolean));
  if (droppedIds.size === 0) return;
  for (const m of members) {
    if (droppedIds.has(m.conversationId)) {
      m.dataTruncated = true;
    }
  }
}

function measurePayloadBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function enforceFleetResponseBudget(payload, maxResponseBytes) {
  if (!payload || !payload.found) return payload;
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  payload.dataTruncated = true;
  if (payload.summary) {
    payload.summary.dataTruncated = true;
  }

  // 1. 渐进收窄协作消息列表（按时间保留最新尾部）
  while (payload.messages.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
    const prevLen = payload.messages.length;
    const nextLen = prevLen <= 10 ? 0 : Math.floor(prevLen / 2);
    const cut = prevLen - nextLen;
    markDroppedMessageMembers(payload.members, payload.messages.slice(0, cut));
    payload.messages = nextLen > 0 ? payload.messages.slice(cut) : [];
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 2. 渐进截断任务 detail（先收窄至 120 字符，仍超限再清空）
  let touchedTasks = false;
  for (const t of payload.tasks) {
    if (typeof t.detail === 'string' && t.detail.length > 120) {
      t.detail = truncateText(t.detail, 120);
      touchedTasks = true;
    }
  }
  if (touchedTasks && measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }
  for (const t of payload.tasks) {
    if (t.detail !== undefined) {
      delete t.detail;
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 3. 清空非关键成员（非 root、非 self、非运行中）的预览文本
  for (const m of payload.members) {
    if (m.isRoot || m.isSelf || m.isRunning) continue;
    if (m.lastReplyPreview || m.initialPromptPreview) {
      m.lastReplyPreview = '';
      m.initialPromptPreview = '';
      m.dataTruncated = true;
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 4. 极端预算兜底：清空其余成员预览文本与任务受管路径
  for (const m of payload.members) {
    if (m.lastReplyPreview || m.initialPromptPreview) {
      m.lastReplyPreview = '';
      m.initialPromptPreview = '';
      m.dataTruncated = true;
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }
  for (const t of payload.tasks) {
    if (t.writeScopes) delete t.writeScopes;
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 5. 保留全部 spawn 边，按消息次数降序折半裁剪 message 边直至 0
  if (Array.isArray(payload.edges) && payload.edges.some((e) => e?.kind !== 'spawn')) {
    const spawnEdges = payload.edges.filter((e) => e?.kind === 'spawn');
    let msgEdges = payload.edges
      .filter((e) => e?.kind !== 'spawn')
      .sort((a, b) => (Number(b?.count) || 0) - (Number(a?.count) || 0));
    while (msgEdges.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
      const nextLen = msgEdges.length <= 1 ? 0 : Math.floor(msgEdges.length / 2);
      msgEdges = nextLen > 0 ? msgEdges.slice(0, nextLen) : [];
      payload.edges = [...spawnEdges, ...msgEdges];
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 6. 优先保留进行中任务并折半裁剪 tasks 至 0
  if (Array.isArray(payload.tasks) && payload.tasks.length > 0) {
    const activeTasks = payload.tasks.filter((t) => t?.status === 'in_progress' || t?.status === 'running');
    const otherTasks = payload.tasks.filter((t) => t?.status !== 'in_progress' && t?.status !== 'running');
    let orderedTasks = [...activeTasks, ...otherTasks];
    while (orderedTasks.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
      const nextLen = orderedTasks.length <= 1 ? 0 : Math.floor(orderedTasks.length / 2);
      orderedTasks = nextLen > 0 ? orderedTasks.slice(0, nextLen) : [];
      payload.tasks = orderedTasks;
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 7. 清空泳道 label，仍超限时折半裁剪 swimlanes 至 0
  if (Array.isArray(payload.swimlanes) && payload.swimlanes.length > 0) {
    for (const lane of payload.swimlanes) {
      if (lane && lane.label) lane.label = '';
    }
    if (measurePayloadBytes(payload) <= maxResponseBytes) {
      return payload;
    }
    while (payload.swimlanes.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
      const nextLen = payload.swimlanes.length <= 1 ? 0 : Math.floor(payload.swimlanes.length / 2);
      payload.swimlanes = nextLen > 0 ? payload.swimlanes.slice(0, nextLen) : [];
    }
  }
  if (measurePayloadBytes(payload) <= maxResponseBytes) {
    return payload;
  }

  // 8. 保留 root/self/running 成员优先，折半裁剪非活跃尾部成员并同步过滤失效边
  if (Array.isArray(payload.members) && payload.members.length > 0) {
    const protectedIds = new Set(
      payload.members
        .filter((m) => m?.isRoot || m?.isSelf || m?.isRunning)
        .map((m) => m.conversationId)
    );
    let removable = payload.members.filter((m) => !protectedIds.has(m.conversationId));
    while (removable.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
      const nextLen = removable.length <= 1 ? 0 : Math.floor(removable.length / 2);
      removable = nextLen > 0 ? removable.slice(0, nextLen) : [];
      const keptSet = new Set([...protectedIds, ...removable.map((m) => m.conversationId)]);
      payload.members = payload.members.filter((m) => keptSet.has(m.conversationId));
      payload.edges = payload.edges.filter((e) => keptSet.has(e?.fromId) && keptSet.has(e?.toId));
    }
    if (measurePayloadBytes(payload) > maxResponseBytes) {
      const coreIds = new Set(
        payload.members
          .filter((m) => m?.isRoot || m?.isSelf)
          .map((m) => m.conversationId)
      );
      let runningExtra = payload.members.filter((m) => !coreIds.has(m.conversationId));
      while (runningExtra.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
        const nextLen = runningExtra.length <= 1 ? 0 : Math.floor(runningExtra.length / 2);
        runningExtra = nextLen > 0 ? runningExtra.slice(0, nextLen) : [];
        const keptSet = new Set([...coreIds, ...runningExtra.map((m) => m.conversationId)]);
        payload.members = payload.members.filter((m) => keptSet.has(m.conversationId));
        payload.edges = payload.edges.filter((e) => keptSet.has(e?.fromId) && keptSet.has(e?.toId));
      }
      while (payload.members.length > 0 && measurePayloadBytes(payload) > maxResponseBytes) {
        const nextLen = payload.members.length <= 1 ? 0 : Math.floor(payload.members.length / 2);
        payload.members = nextLen > 0 ? payload.members.slice(0, nextLen) : [];
        const keptSet = new Set(payload.members.map((m) => m.conversationId));
        payload.edges = payload.edges.filter((e) => keptSet.has(e?.fromId) && keptSet.has(e?.toId));
      }
    }
  }
  return payload;
}

const blueprintScopeMetaBySnapshot = new WeakMap();

// 复用编队现有成员快照。静默等待、长命令和未确认的缺失均不是卡死证据（v2 覆盖全部活跃阶段）。
export function observeBlueprintFleet(bp, members, schedule, activePhases = getActiveBlueprintPhases(bp)) {
  const phasesToScan = activePhases.length > 0 ? activePhases : (getActiveBlueprintPhase(bp) ? [getActiveBlueprintPhase(bp)] : []);
  const waiting = bp.paused || bp.status === 'needs_confirmation';
  const observations = [];
  for (const phase of phasesToScan) {
    for (const wave of phase?.stages?.build?.waves || []) {
      for (const slice of wave.slices) {
        if (slice.status !== 'in_progress') continue;
        const matches = members.filter(m => !m.isRoot && m.depth === 1 && m.agentName === slice.owner);
        const live = matches.filter(m => !m.killed);
        const state = waiting ? 'paused' : live.length > 1 ? 'duplicate' : !matches.length ? 'unconfirmed'
          : !live.length ? 'retired_before_merge' : live[0].isRunning ? 'running' : 'waiting';
        observations.push({
          slice: blueprintText(slice.id),
          phaseId: blueprintText(phase.id),
          owner: blueprintText(slice.owner),
          state,
          needsReconciliation: ['duplicate', 'retired_before_merge'].includes(state)
        });
      }
    }
  }
  const primary = phasesToScan[0];
  let verifiedAuthors = primary?.checkpoint?.authors?.length || 0;
  let verifiedReviewers = primary?.checkpoint?.reviewers?.length || 0;
  let repairs = primary?.checkpoint?.repairs || 0;
  if (isV2Blueprint(bp) && bp.runtime?.sliceEvidence) {
    const authorSet = new Set();
    const reviewerSet = new Set();
    let totalRepairs = 0;
    for (const ev of Object.values(bp.runtime.sliceEvidence)) {
      for (const a of (ev?.authors || [])) authorSet.add(a);
      for (const r of (ev?.reviewers || [])) reviewerSet.add(r);
      totalRepairs += Number(ev?.repairs || 0);
    }
    if (authorSet.size > verifiedAuthors) verifiedAuthors = authorSet.size;
    if (reviewerSet.size > verifiedReviewers) verifiedReviewers = reviewerSet.size;
    if (totalRepairs > repairs) repairs = totalRepairs;
  }
  const v2Meta = isV2Blueprint(bp)
    ? (() => {
        const sch = schedule ?? getBlueprintSchedule(bp);
        return {
          activePhaseIds: activePhases.map(p => blueprintText(p.id)),
          coordinatorWriteLocked: Boolean(bp.runtime?.coordinatorWriteLocked),
          generation: bp.runtime?.generation || 1,
          readyCount: sch.ready.length,
          inProgressCount: sch.inProgress.length,
          inReviewCount: sch.inReview.length,
          blockedCount: sch.blocked.length
        };
      })()
    : {};
  return {
    mode: bp.orchestration,
    paused: Boolean(bp.paused),
    observations,
    verifiedAuthors,
    verifiedReviewers,
    repairs,
    ...v2Meta
  };
}

// 只展示摘要；阻塞说明、拆分建议等自由文本可能夹带本机路径或凭据。
function blueprintText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/(?:file:\/\/|[a-z]:[\\/]|\\\\|(?<![\p{L}\p{N}._/-])~?\/(?=\S))[^，；。\n|、]*/giu, '[本地路径]');
  return truncateText(redactSensitiveText(text), maxLen);
}

function engineeringLines(bp, report, options) {
  const lines = [...(report?.lines || [])];
  try {
    lines.push(...readEngineeringMetrics(bp, options).lines);
  } catch {
    lines.push('工程效率暂不可用');
  }
  return lines.map(line => blueprintText(line)).filter(Boolean);
}

function buildFleetBlueprintSnapshot(rootId, rootRow, { dataDir, appDataDir, now, members, skipSyncGitScope = false }) {
  try {
    let workspaceRoot = '';
    const uris = Array.isArray(rootRow?.workspaceUris) ? rootRow.workspaceUris : [];
    for (const uri of uris) {
      const parsed = parseWorkspaceUri(uri);
      if (parsed?.path) {
        workspaceRoot = parsed.path;
        break;
      }
    }
    const bpPath = resolveBlueprintPath(rootId, { workspaceRoot, dataDir, now });
    if (!bpPath || !existsSync(bpPath)) return null;
    const bp = readBlueprint(bpPath);
    if (!bp || (bp.orchestration && bp.activeConversationId !== rootId)) return null;

    const isV2 = isV2Blueprint(bp);
    const activePhase = getActiveBlueprintPhase(bp);
    const activePhases = getActiveBlueprintPhases(bp);
    const incompleteGates = getIncompleteBlueprintGates(bp).map((g) => (activePhases.length > 1 ? `${g.phaseId}.${g.stage}` : g.stage));
    const shouldAuditScope = Boolean(
      bp.kind === 'engineering' && activePhase && bp.status !== 'completed' && bp.status !== 'abandoned'
    );
    const scopePhaseId = isV2 ? '' : (activePhase?.id || '');

    let scopeAudit = null;
    if (shouldAuditScope && !skipSyncGitScope) {
      try {
        const res = checkBlueprintWorkspaceScope({
          workspaceRoot: bp.workspaceRoot || workspaceRoot,
          blueprintPath: bpPath,
          conversationId: rootId,
          phaseId: scopePhaseId,
          baseCommit: activePhase.baselineCommit || '',
          dataDir,
          now
        });
        if (res?.ok) {
          scopeAudit = {
            phaseId: res.phaseId,
            totalChanged: res.totalChanged,
            inScopeCount: res.inScope.length,
            outOfScopeCount: res.outOfScope.length,
            outOfScope: res.outOfScope.slice(0, 8)
          };
        }
      } catch {
        // 范围核查失败 Fail-Open
      }
    }

    const engineering = bp.kind === 'engineering';
    const legacy = requiresMigration(bp);
    const sch = engineering ? liveSchedule(bp, { dataDir, appDataDir, now, conversationId: rootId })
      : isV2 ? getBlueprintSchedule(bp) : null;
    const phaseStates = new Map(sch?.report?.phaseStates?.map(s => [s.id, s]));
    const phases = bp.phases.map((p) => {
      const allSlices = (p.stages?.build?.waves || []).flatMap((w) => w.slices || []);
      const completedSlices = allSlices.filter((s) => engineering ? hasAcceptedSlice(bp, s)
        : ['accepted', 'completed', 'skipped'].includes(s.status)).length;
      const inReviewSlices = allSlices.filter((s) => s.status === 'in_review').length;
      const proof = phaseStates.get(p.id);
      const confirmed = { freeze: !legacy, build: !legacy && allSlices.length > 0 && completedSlices === allSlices.length,
        review: proof?.reviewed, verify: proof?.verified, land: proof?.landed };
      const stagesMap = {};
      for (const key of BLUEPRINT_STAGES) {
        const status = p.stages?.[key]?.status || 'pending';
        stagesMap[key] = engineering && status === 'completed' && !confirmed[key] ? 'unverified' : status;
      }
      return {
        id: blueprintText(p.id),
        title: blueprintText(p.title),
        status: engineering && p.status === 'completed' && !proof?.landed ? 'unverified' : p.status,
        baselineCommit: blueprintText(p.baselineCommit || p.stages?.land?.commitHash || ''),
        sliceCount: allSlices.length,
        completedSliceCount: completedSlices,
        inReviewSliceCount: inReviewSlices,
        reviewRounds: Number(p.stages?.review?.rounds || 0),
        reviewCleanZero: Boolean(p.stages?.review?.cleanZero && (!engineering || proof?.reviewed)),
        verifyMode: p.stages?.verify?.mode || 'live',
        stages: stagesMap
      };
    });

    let scheduleSummary = null;
    if (sch) {
      const frozenContracts = Object.entries(bp.runtime?.contracts || {})
        .filter(([, c]) => c?.status === 'frozen' && !c?.invalidated)
        .map(([cid]) => blueprintText(cid));
      const member = s => ({ id: blueprintText(s.id), phaseId: blueprintText(s.phaseId), owner: blueprintText(s.owner) });
      scheduleSummary = {
        ...(engineering ? { lines: engineeringLines(bp, { lines: [...sch.report.lines,
          ...(sch.recovery?.lines || []), ...(sch.experience || [])] }, { dataDir, appDataDir, now }) } : {}),
        ready: sch.ready.slice(0, 8).map(s => ({ ...member(s), kind: s.kind })),
        inProgress: sch.inProgress.slice(0, 8).map(member),
        inReview: sch.inReview.slice(0, 8).map(member),
        blocked: sch.blocked.slice(0, 6).map(b => ({
          id: blueprintText(b.id),
          phaseId: blueprintText(b.phaseId),
          reason: blueprintText(b.blockedBy?.[0]?.reason) || '等待前置依赖或资源'
        })),
        activeResources: Object.entries(sch.activeResources || {}).slice(0, 8).map(([res, h]) => ({
          resource: blueprintText(res),
          holderId: blueprintText(h?.holderId),
          owner: blueprintText(h?.owner)
        })),
        frozenContracts: frozenContracts.slice(0, 8)
      };
    }

    const snapshot = {
      version: bp.version || 1,
      id: blueprintText(bp.id),
      kind: bp.kind,
      status: bp.status,
      projectTitle: blueprintText(bp.projectTitle),
      goal: blueprintText(bp.goal, 220),
      workspaceMode: bp.workspaceMode,
      relayLinked: Boolean(bp.relay?.linked),
      coordinatorWriteLocked: Boolean(bp.runtime?.coordinatorWriteLocked),
      generation: bp.runtime?.generation || 1,
      confirmationReasons: (bp.confirmationReasons || []).slice(0, 5).map(s => blueprintText(s)),
      envGaps: (bp.envCheck?.gaps || []).slice(0, 5).map(s => blueprintText(s)),
      activePhaseId: blueprintText(activePhase?.id),
      activePhaseIds: activePhases.map(p => blueprintText(p.id)),
      incompleteGates: incompleteGates.map(s => blueprintText(s)),
      ...(scheduleSummary ? { scheduleSummary } : {}),
      ...(bp.orchestration ? { coordination: observeBlueprintFleet(bp, members, sch, activePhases) } : {}),
      scopeAudit,
      phases
    };
    if (shouldAuditScope && skipSyncGitScope) {
      blueprintScopeMetaBySnapshot.set(snapshot, {
        workspaceRoot: bp.workspaceRoot || workspaceRoot,
        blueprintPath: bpPath,
        conversationId: rootId,
        phaseId: scopePhaseId,
        baseCommit: activePhase.baselineCommit || ''
      });
    }
    return snapshot;
  } catch {
    return null;
  }
}

export function readSessionFleet(
  conversationId,
  {
    dataDir,
    appDataDir,
    forceRefresh = false,
    now = Date.now(),
    maxMessages,
    maxResponseBytes,
    skipSyncGitScope = false,
    skipCacheWrite = false
  } = {}
) {
  if (!isSafeConversationId(conversationId)) {
    const rawId = typeof conversationId === 'string' ? conversationId.trim() : '';
    return createEmptyFleetResponse(rawId, rawId);
  }
  const anchorId = conversationId;
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
  const effectiveMaxMessages = Number.isInteger(maxMessages) && maxMessages > 0
    ? Math.min(HARD_MAX_FLEET_MESSAGES, maxMessages)
    : DEFAULT_FLEET_MESSAGES;
  const effectiveMaxBytes = Number.isFinite(Number(maxResponseBytes)) && Number(maxResponseBytes) >= 1024
    ? Math.floor(Number(maxResponseBytes))
    : DEFAULT_MAX_FLEET_RESPONSE_BYTES;

  const cacheKey = buildFleetCacheKey(anchorId, {
    dataDir,
    appDataDir,
    maxMessages: effectiveMaxMessages,
    maxResponseBytes: effectiveMaxBytes
  });
  if (!forceRefresh) {
    const cached = getFleetCacheEntry(cacheKey, safeNow);
    if (cached) return cached;
  }

  try {
    const summaries = readConversationFamilySummaries(anchorId, {
      appDataDir,
      maxAncestorHops: MAX_ANCESTOR_HOPS,
      maxDescendantDepth: MAX_DESCENDANT_DEPTH
    });
    const byId = new Map();
    const childrenByParent = new Map();
    for (const row of summaries) {
      if (!row?.conversationId) continue;
      byId.set(row.conversationId, row);
      if (row.parentConversationId) {
        if (!childrenByParent.has(row.parentConversationId)) {
          childrenByParent.set(row.parentConversationId, []);
        }
        childrenByParent.get(row.parentConversationId).push(row);
      }
    }

    const anchorRow = byId.get(anchorId) || null;

    // 1. 向上追溯祖先至顶层 rootConversationId（环保护上限 8 层）
    let rootId = anchorId;
    let cursorParent = anchorRow?.parentConversationId || '';
    const seenUp = new Set([anchorId]);
    let hops = 0;
    while (cursorParent && hops < MAX_ANCESTOR_HOPS && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      rootId = cursorParent;
      const pRow = byId.get(cursorParent);
      cursorParent = pRow?.parentConversationId || '';
      hops += 1;
    }

    // 若摘要库无记录，探测单会话本地 DB 或 brain 目录是否真实存在
    const rootDir = getAntigravityRoot(appDataDir);
    const hasLocalAnchorArtifacts =
      existsSync(join(rootDir, 'conversations', `${anchorId}.db`)) ||
      existsSync(join(rootDir, 'brain', anchorId));
    const hasTreeEvidence =
      Boolean(anchorRow) ||
      byId.has(rootId) ||
      childrenByParent.has(rootId) ||
      childrenByParent.has(anchorId) ||
      hasLocalAnchorArtifacts;

    if (!hasTreeEvidence) {
      return createEmptyFleetResponse(anchorId, anchorId);
    }

    // 2. 从 rootId 向下广度遍历收集全部后代（环保护上限 6 层）
    const treeEntries = [];
    const visitedDown = new Set([rootId]);
    const rootRow = byId.get(rootId) || {
      conversationId: rootId,
      title: '',
      stepCount: 0,
      lastModifiedMs: 0,
      status: '',
      agentName: '',
      parentConversationId: '',
      killed: false,
      isRunning: false
    };
    treeEntries.push({ row: rootRow, depth: 0 });

    let frontier = [rootId];
    for (let depth = 1; depth <= MAX_DESCENDANT_DEPTH && frontier.length > 0; depth++) {
      const nextFrontier = [];
      for (const pid of frontier) {
        const children = childrenByParent.get(pid) || [];
        for (const child of children) {
          const cid = child.conversationId;
          if (!cid || visitedDown.has(cid)) continue;
          visitedDown.add(cid);
          nextFrontier.push(cid);
          treeEntries.push({ row: child, depth });
        }
      }
      frontier = nextFrontier;
    }

    // 若向上回溯超过 6 层导致 anchorId 未被 BFS 触及，保底纳入家族列表
    if (anchorRow && !visitedDown.has(anchorId)) {
      visitedDown.add(anchorId);
      treeEntries.push({ row: anchorRow, depth: hops });
    }

    // 3. 选取最多 200 个成员读取 DB 与 transcript（优先 root、anchor 与运行中成员）
    const prioritizedForIo = [...treeEntries].sort((a, b) => {
      const aPri = (a.row.conversationId === rootId ? 4 : 0) +
        (a.row.conversationId === anchorId ? 3 : 0) +
        (a.row.isRunning ? 2 : 0);
      const bPri = (b.row.conversationId === rootId ? 4 : 0) +
        (b.row.conversationId === anchorId ? 3 : 0) +
        (b.row.isRunning ? 2 : 0);
      if (aPri !== bPri) return bPri - aPri;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return (b.row.lastModifiedMs || 0) - (a.row.lastModifiedMs || 0);
    });
    const allowedIoIds = new Set(
      prioritizedForIo.slice(0, MAX_MEMBER_DB_READS).map((item) => item.row.conversationId)
    );

    const allTreeIds = treeEntries.map((item) => item.row.conversationId);
    const customSubagentNames = loadStateCustomSubagentNames(allTreeIds, { dataDir, now: safeNow });
    const memberMetaById = new Map();

    for (const { row } of treeEntries) {
      const cid = row.conversationId;
      const allowIo = allowedIoIds.has(cid);
      const transcriptSummary = allowIo
        ? scanMemberTranscript(cid, appDataDir)
        : createEmptyTranscriptSummary();

      for (const customName of transcriptSummary.customSubagentNames) {
        customSubagentNames.add(customName);
      }

      const metrics = computeMemberDbMetrics(row, {
        dataDir,
        appDataDir,
        transcriptSummary,
        readDb: allowIo
      });
      memberMetaById.set(cid, {
        ...metrics,
        collabEntries: transcriptSummary.collabEntries,
        initialPromptPreview: truncateText(transcriptSummary.initialPromptPreview, 240),
        lastReplyPreview: truncateText(transcriptSummary.lastReplyPreview, 240),
        dataTruncated: Boolean(!allowIo || transcriptSummary.hadOversizedLine)
      });
    }

    // 4. 组装标准化 FleetMemberNode 列表
    const effectiveCustomSet = customSubagentNames.size > 0 ? customSubagentNames : null;
    const members = treeEntries.map(({ row, depth }) => {
      const cid = row.conversationId;
      const meta = memberMetaById.get(cid);
      const isRoot = cid === rootId;
      const isSelf = cid === anchorId;
      const agentName = String(row.agentName || '').trim();
      const title = String(row.title || '').trim();
      const kind = classifyMemberKind(row, rootId, effectiveCustomSet);
      const displayName = agentName || (isRoot ? (title || '主会话') : cid.slice(0, 8));

      return {
        conversationId: cid,
        parentConversationId: String(row.parentConversationId || '').trim(),
        agentName,
        displayName,
        title,
        kind,
        depth,
        isSelf,
        isRoot,
        status: String(row.status || ''),
        isRunning: Boolean(row.isRunning),
        killed: Boolean(row.killed),
        model: meta.model,
        modelLabel: meta.modelLabel,
        stepsCount: meta.stepsCount,
        turnsCount: meta.turnsCount,
        ctxTokens: meta.ctxTokens,
        contextMaxTokens: meta.contextMaxTokens,
        contextFillPct: meta.contextFillPct,
        cacheHitRatePct: meta.cacheHitRatePct,
        estimatedCostUsd: meta.estimatedCostUsd,
        unpricedCalls: meta.unpricedCalls,
        unexpectedDrops: meta.unexpectedDrops,
        startedAtMs: meta.startedAtMs,
        lastActiveMs: meta.lastActiveMs,
        activeDurationMs: meta.activeDurationMs,
        initialPromptPreview: meta.initialPromptPreview,
        lastReplyPreview: meta.lastReplyPreview,
        dataTruncated: meta.dataTruncated
      };
    });

    members.sort((a, b) => {
      if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1;
      if (a.depth !== b.depth) return a.depth - b.depth;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      const ta = a.startedAtMs ?? a.lastActiveMs ?? 0;
      const tb = b.startedAtMs ?? b.lastActiveMs ?? 0;
      if (ta !== tb) return ta - tb;
      return a.conversationId.localeCompare(b.conversationId);
    });

    // 5. 提取跨 Agent 消息、边、任务板与泳道
    const { hasSwarmPlan, swarmPlanPath, plan } = readSwarmPlan(rootId, appDataDir);
    const {
      allMessages,
      messages,
      messagesTruncated,
      droppedFromIds,
      delegations,
      doneSenders,
      swarmAddBriefsByName
    } = extractCollaborationFromTranscripts(
      members,
      memberMetaById,
      rootId,
      safeNow,
      effectiveMaxMessages
    );

    if (droppedFromIds.size > 0) {
      for (const m of members) {
        if (droppedFromIds.has(m.conversationId)) {
          m.dataTruncated = true;
        }
      }
    }

    const edges = buildFleetEdges(members, allMessages);
    const tasks = buildFleetTasks(
      plan,
      members,
      memberMetaById,
      delegations,
      doneSenders,
      swarmAddBriefsByName
    );
    const swimlanes = buildFleetSwimlanes(members, safeNow);
    const anyDataTruncated = Boolean(messagesTruncated || members.some((m) => m.dataTruncated));
    const summary = buildFleetSummary(members, memberMetaById, anyDataTruncated);
    const blueprint = buildFleetBlueprintSnapshot(rootId, rootRow, {
      dataDir, appDataDir, members,
      now: safeNow,
      skipSyncGitScope
    });

    const payload = {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      anchorConversationId: anchorId,
      rootConversationId: rootId,
      hasSwarmPlan,
      swarmPlanPath,
      blueprint,
      dataTruncated: anyDataTruncated,
      summary,
      members,
      edges,
      tasks,
      swimlanes,
      messages
    };

    enforceFleetResponseBudget(payload, effectiveMaxBytes);
    if (!skipCacheWrite) {
      setFleetCacheEntry(cacheKey, payload, safeNow);
    }
    return payload;
  } catch {
    return createEmptyFleetResponse(anchorId, anchorId);
  }
}

/**
 * 异步版多 Agent 家族视图读取（Sidecar RPC 专用：使用异步 git 范围巡检，绝不阻塞主事件循环）
 */
export async function readSessionFleetAsync(
  conversationId,
  {
    dataDir,
    appDataDir,
    forceRefresh = false,
    now = Date.now(),
    maxMessages,
    maxResponseBytes
  } = {}
) {
  if (!isSafeConversationId(conversationId)) {
    const rawId = typeof conversationId === 'string' ? conversationId.trim() : '';
    return createEmptyFleetResponse(rawId, rawId);
  }
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
  const effectiveMaxMessages = Number.isInteger(maxMessages) && maxMessages > 0
    ? Math.min(HARD_MAX_FLEET_MESSAGES, maxMessages)
    : DEFAULT_FLEET_MESSAGES;
  const effectiveMaxBytes = Number.isFinite(Number(maxResponseBytes)) && Number(maxResponseBytes) >= 1024
    ? Math.floor(Number(maxResponseBytes))
    : DEFAULT_MAX_FLEET_RESPONSE_BYTES;

  const cacheKey = buildFleetCacheKey(conversationId, {
    dataDir,
    appDataDir,
    maxMessages: effectiveMaxMessages,
    maxResponseBytes: effectiveMaxBytes
  });
  if (!forceRefresh) {
    const cached = getFleetCacheEntry(cacheKey, safeNow);
    if (cached) return cached;
  }

  const payload = readSessionFleet(conversationId, {
    dataDir,
    appDataDir,
    forceRefresh: true,
    now: safeNow,
    maxMessages: effectiveMaxMessages,
    maxResponseBytes: effectiveMaxBytes,
    skipSyncGitScope: true,
    skipCacheWrite: true
  });

  if (payload?.found) {
    if (payload.blueprint) {
      const meta = blueprintScopeMetaBySnapshot.get(payload.blueprint);
      if (meta) {
        try {
          const res = await checkBlueprintWorkspaceScopeAsync({
            workspaceRoot: meta.workspaceRoot,
            blueprintPath: meta.blueprintPath,
            conversationId: meta.conversationId,
            phaseId: meta.phaseId,
            baseCommit: meta.baseCommit,
            forceRefresh,
            dataDir,
            now: safeNow
          });
          if (res?.ok) {
            payload.blueprint.scopeAudit = {
              phaseId: res.phaseId,
              totalChanged: res.totalChanged,
              inScopeCount: res.inScope.length,
              outOfScopeCount: res.outOfScope.length,
              outOfScope: res.outOfScope.slice(0, 8)
            };
          }
        } catch {
          // 异步范围巡检 Fail-Open
        }
        blueprintScopeMetaBySnapshot.delete(payload.blueprint);
      }
    }
    enforceFleetResponseBudget(payload, effectiveMaxBytes);
    setFleetCacheEntry(cacheKey, payload, safeNow);
  }

  return payload;
}
