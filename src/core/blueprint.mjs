/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图核心引擎
 *
 * 职责边界：
 * 1. 单一事实源：维护工作区 .tiangong/swarm-blueprint.json（零第三方依赖、原子锁写入）
 * 2. 确定性体检：路径包含/重叠检测、DAG 环与悬空依赖检测、5 段（Freeze/Build/Review/Verify/Land）完整性校验
 * 3. 自动双轨决策：无歧义且实机环境就绪时体检全绿直接置 ready 自动开干；有分叉或环境缺口自动置 needs_confirmation
 * 4. 下游投影联动：自动渲染 .tiangong/execution-board.md；多 Phase 工程蓝图自动联动初始化/推进 .tiangong/relay-state.json
 */

import { existsSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { recordDragonApproval } from './dragon-proof.mjs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { cleanPlanRecord, readPlanJson, requirePlanTarget, withPlanFileLock } from './plan-file.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import {
  captureBlueprintBaseline,
  verifyStoredDelivery, recoverMigratedSlice,
  checkBlueprintDelivery,
  checkSliceDelivery,
  confirmRetiredAuthor, hasRevisionApproval,
  confirmSliceWriteHandover,
  transferBlueprintBaseline
} from './blueprint-evidence.mjs';
import { captureBlueprintSnapshot, captureScopedBlueprintSnapshot } from './blueprint-snapshot.mjs';
import {
  applyDownstreamInvalidation,
  checkBatchDispatchConflicts,
  collectBlueprintGraph,
  computeDownstreamInvalidation,
  evaluateBlueprintSchedule,
  hasAcceptedSlice, hasLandedPhase, requiresMigration,
  isV2Blueprint,
  parseRequirementToken,
  validateBlueprintGraphV2
} from './blueprint-graph.mjs';
import { applyDispatchPolicy, resolvePlannedTiers } from './engineering-policy.mjs';
import { engineeringReport, validateReadingPlan } from './engineering-brief.mjs';
import { validateAcceptanceRequirements } from './blueprint-acceptance.mjs';
import { blueprintDegradeEvent } from './blueprint-degrade.mjs';
import { appendEvent } from './events.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { readConversationFamilySummaries, readConversationSummaries, isSwarmSystemRoleName } from './antigravity-db.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { getPluginDataDir } from './settings.mjs';
import { observeEngineeringExperience, readEngineeringExperience } from './engineering-experience.mjs';
import {
  REPO_PROCESS_FILE_REL_PATHS,
  REPO_REL,
  REPO_TIANGONG_DIRNAME,
  ensureRepoTiangongMigrated,
  getRepoTiangongPath
} from './repo-tiangong.mjs';
import { getStateKey, markStateKey } from './state.mjs';
import {
  DEFAULT_BOARD_REL_PATH,
  bindRelayConversation,
  evaluateRelayReadiness,
  getWorkspaceRelayStatePath,
  initRelayState,
  markRelayStageCompleted,
  readRelayState,
  stopRelayChain,
  updateRelayState
} from './relay.mjs';

export {
  applyDownstreamInvalidation,
  checkBatchDispatchConflicts,
  collectBlueprintGraph,
  computeDownstreamInvalidation,
  isV2Blueprint,
  parseRequirementToken
};

const execFileAsync = promisify(execFile);
const SCOPE_AUDIT_CACHE_TTL_MS = 30000;
const SCOPE_AUDIT_CACHE_MAX = 64;
const scopeAuditCache = new Map();

export const BLUEPRINT_VERSION = 3;
export const SUPPORTED_BLUEPRINT_VERSIONS = Object.freeze([1, 2, 3]);
export const BLUEPRINT_REL_PATH = REPO_REL.blueprint;
export const BLUEPRINT_STAGES = Object.freeze(['freeze', 'build', 'review', 'verify', 'land']);

const VALID_KINDS = new Set(['engineering', 'research']);
const VALID_BP_STATUS = new Set(['draft', 'needs_confirmation', 'ready', 'executing', 'completed', 'abandoned']);
const VALID_STAGE_STATUS = new Set(['pending', 'in_progress', 'completed', 'skipped']);
const VALID_SLICE_STATUS_V2 = new Set(['pending', 'in_progress', 'in_review', 'accepted', 'completed', 'blocked', 'skipped']);
const VALID_SLICE_KINDS = new Set(['implementation', 'freeze', 'integration', 'verification']);
const VALID_ATTEMPT_MODES = new Set(['implement', 'freeze', 'review', 'repair', 'verify', 'visual']);
const VALID_ATTEMPT_STATUS = new Set(['reserved', 'confirmed', 'unconfirmed_timeout', 'handed_back', 'retired', 'aborted']);
const VALID_TIERS = new Set(['L1', 'L2']);
const VALID_WORKSPACE_MODES = new Set(['inherit', 'share', 'branch']);
const VALID_REVIEW_STRATEGIES = new Set(['single', 'dual']);
const VALID_VERIFY_MODES = new Set(['live', 'degraded', 'not_applicable']);

const IGNORED_SCOPE_PREFIXES = REPO_PROCESS_FILE_REL_PATHS;

const MAX_RECOMMENDED_FILES_PER_SLICE = 8;
const MAX_RECOMMENDED_SLICES_PER_WAVE = 6;

export function normalizeScopePath(rawPath) {
  let p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  p = p.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (p === '.' || p === '') return '.';
  return p;
}

function isGlobPattern(str) {
  return /[*?[{]/.test(str);
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globSegmentToRegex(seg) {
  let out = '^';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexChar(ch);
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

function globSegmentsOverlap(segA, segB) {
  const a = segA.toLowerCase();
  const b = segB.toLowerCase();
  if (a === b) return true;
  if (a === '*' || b === '*') return true;
  const aGlob = isGlobPattern(a);
  const bGlob = isGlobPattern(b);
  if (!aGlob && !bGlob) return false;
  if (aGlob && !bGlob) return globSegmentToRegex(a).test(b);
  if (!aGlob && bGlob) return globSegmentToRegex(b).test(a);
  // 双方均含通配符：比对静态前缀与静态后缀是否存在兼容交集
  const preA = a.slice(0, a.search(/[*?[{]/));
  const preB = b.slice(0, b.search(/[*?[{]/));
  const minPre = Math.min(preA.length, preB.length);
  if (minPre > 0 && preA.slice(0, minPre) !== preB.slice(0, minPre)) return false;
  const sufA = a.slice(Math.max(a.lastIndexOf('*'), a.lastIndexOf('?')) + 1);
  const sufB = b.slice(Math.max(b.lastIndexOf('*'), b.lastIndexOf('?')) + 1);
  const minSuf = Math.min(sufA.length, sufB.length);
  if (minSuf > 0 && sufA.slice(-minSuf) !== sufB.slice(-minSuf)) return false;
  return true;
}

function parseScopeForMatch(rawPath) {
  const raw = String(rawPath || '').trim().replace(/\\/g, '/');
  const trailingSlash = /\/+$/.test(raw);
  const norm = normalizeScopePath(raw);
  if (!norm) return null;
  if (norm === '.' || norm === '*' || norm === '**') {
    return { wildcardAll: true, isDirLike: true, segments: [] };
  }
  const segments = norm.split('/').filter(Boolean);
  const lastSeg = segments[segments.length - 1] || '';
  const hasExt = /\.[a-z0-9_-]+$/i.test(lastSeg) && !lastSeg.startsWith('.');
  const isDirLike = trailingSlash || lastSeg === '**' || (!isGlobPattern(lastSeg) && !hasExt);
  return { wildcardAll: false, isDirLike, segments };
}

function segmentListOverlap(segsA, idxA, dirA, segsB, idxB, dirB, memo) {
  const key = `${idxA}:${idxB}`;
  if (memo.has(key)) return memo.get(key);
  memo.set(key, false);

  const endA = idxA >= segsA.length;
  const endB = idxB >= segsB.length;
  if (endA && endB) {
    memo.set(key, true);
    return true;
  }
  if (endA) {
    const res = dirA || segsB.slice(idxB).every((s) => s === '**');
    memo.set(key, res);
    return res;
  }
  if (endB) {
    const res = dirB || segsA.slice(idxA).every((s) => s === '**');
    memo.set(key, res);
    return res;
  }

  const a = segsA[idxA];
  const b = segsB[idxB];
  let res = false;
  if (a === '**' && b === '**') {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo) ||
      segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo);
  } else if (a === '**') {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo) ||
      segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo);
  } else if (b === '**') {
    res = segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo) ||
      segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo);
  } else if (globSegmentsOverlap(a, b)) {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB + 1, dirB, memo);
  }

  memo.set(key, res);
  return res;
}

/**
 * 判定两条文件/目录/glob 范围是否存在交集或包含碰撞（分段级通配符与后缀精确匹配）
 */
export function scopesOverlap(scopeA, scopeB) {
  const pa = parseScopeForMatch(scopeA);
  const pb = parseScopeForMatch(scopeB);
  if (!pa || !pb) return false;
  if (pa.wildcardAll || pb.wildcardAll) return true;
  return segmentListOverlap(pa.segments, 0, pa.isDirLike, pb.segments, 0, pb.isDirLike, new Map());
}

/**
 * 检查两组 writeScopes 是否存在碰撞，返回命中的冲突对
 */
export function checkWriteScopesConflict(scopesA, scopesB) {
  const listA = Array.isArray(scopesA) ? scopesA.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const listB = Array.isArray(scopesB) ? scopesB.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const conflicts = [];
  for (const a of listA) {
    for (const b of listB) {
      if (scopesOverlap(a, b)) {
        conflicts.push({ scopeA: normalizeScopePath(a), scopeB: normalizeScopePath(b) });
      }
    }
  }
  return conflicts;
}

/**
 * 检查单个相对路径是否命中给定 writeScopes 白名单（严格区分 glob 文件后缀）
 */
export function matchPathToScopes(relPath, scopes) {
  const norm = normalizeScopePath(relPath);
  if (!norm) return false;
  const pathSegs = norm.split('/').filter(Boolean);
  const list = Array.isArray(scopes) ? scopes : [];
  for (const rawScope of list) {
    const sp = parseScopeForMatch(rawScope);
    if (!sp) continue;
    if (sp.wildcardAll) return true;
    // 文件路径本身不是目录（dirB = false），严格按目标 scope 是否目录或 glob 匹配
    if (segmentListOverlap(sp.segments, 0, sp.isDirLike, pathSegs, 0, false, new Map())) {
      return true;
    }
  }
  return false;
}

function dedupeStrings(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function sanitizeStageStatus(val, fallback = 'pending') {
  const clean = String(val || '').trim().toLowerCase();
  return VALID_STAGE_STATUS.has(clean) ? clean : fallback;
}

function sanitizeSliceStatus(val, version, fallback = 'pending') {
  const clean = String(val || '').trim().toLowerCase();
  if (version >= 2) {
    return VALID_SLICE_STATUS_V2.has(clean) ? clean : fallback;
  }
  return VALID_STAGE_STATUS.has(clean) ? clean : fallback;
}

function detectImplicitBlueprintVersion(raw) {
  if (raw.version !== undefined && raw.version !== null) {
    const n = Number(raw.version);
    return Number.isInteger(n) && SUPPORTED_BLUEPRINT_VERSIONS.includes(n) ? n : null;
  }
  if (raw.runtime && typeof raw.runtime === 'object') return 2;
  if (Array.isArray(raw.phases)) {
    for (const p of raw.phases) {
      if (!p || typeof p !== 'object') continue;
      if (Array.isArray(p.requires) && p.requires.length > 0) return 2;
      const waves = Array.isArray(p.stages?.build?.waves) ? p.stages.build.waves : [];
      const slices = [...waves.flatMap(w => Array.isArray(w?.slices) ? w.slices : []), ...(Array.isArray(p.slices) ? p.slices : [])];
      for (const s of slices) {
        if (!s || typeof s !== 'object') continue;
        if (s.kind === 'freeze' ||
            Array.isArray(s.inputs) ||
            Array.isArray(s.resources) ||
            Array.isArray(s.requires) ||
            Array.isArray(s.producesContracts) ||
            ['in_review', 'accepted', 'blocked'].includes(String(s.status || '').toLowerCase())) {
          return 2;
        }
      }
    }
  }
  return 1;
}

function sanitizeSlice(raw, waveIdx, sliceIdx, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `W${waveIdx + 1}-S${sliceIdx + 1}`).trim();
  const title = String(raw.title || id).trim();
  const owner = String(raw.owner || raw.worker || '').trim();
  const tierRaw = String(raw.tier || 'L2').trim().toUpperCase();
  const tier = VALID_TIERS.has(tierRaw) ? tierRaw : 'L2';
  const wsModeRaw = String(raw.workspaceMode || 'inherit').trim().toLowerCase();
  const workspaceMode = VALID_WORKSPACE_MODES.has(wsModeRaw) ? wsModeRaw : 'inherit';
  const writeScopes = dedupeStrings(
    (Array.isArray(raw.writeScopes) ? raw.writeScopes : (Array.isArray(raw.files) ? raw.files : []))
      .map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const dependsOn = dedupeStrings(raw.dependsOn);
  const verifyCmd = String(raw.verifyCmd || raw.verify || '').trim();
  const status = sanitizeSliceStatus(raw.status, version, 'pending');
  const base = {
    id,
    title,
    owner,
    ...(Object.hasOwn(raw, 'executor') ? { executor: raw.executor === 'catdragon'
      && (raw.kind === undefined || raw.kind === 'implementation') ? 'catdragon' : 'invalid' } : {}),
    ...(raw.transfer && /^[a-f0-9]{64}$/.test(raw.transfer.retired) && /^[a-f0-9]{64}$/.test(raw.transfer.before) ? {
      transfer: { from: requirePlanTarget(String(raw.transfer.from)), retired: raw.transfer.retired,
        before: raw.transfer.before, reason: String(raw.transfer.reason || '').slice(0, 160) }
    } : {}),
    tier,
    ...(version === 3 && (raw.tier == null || tierRaw === 'AUTO' || raw.autoTier === true)
      ? { autoTier: true, tierReason: String(raw.tierReason || '').slice(0,120) } : {}),
    workspaceMode,
    writeScopes,
    dependsOn,
    verifyCmd,
    status
  };
  if (version < 2) return base;

  const kindRaw = String(raw.kind || 'implementation').trim().toLowerCase();
  const kind = VALID_SLICE_KINDS.has(kindRaw) ? kindRaw : 'implementation';
  const inputs = dedupeStrings(
    (Array.isArray(raw.inputs) ? raw.inputs : []).map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const producesContracts = dedupeStrings(raw.producesContracts);
  const requires = dedupeStrings(raw.requires);
  const resources = dedupeStrings(raw.resources);
  const dependenciesDeclared = raw.dependenciesDeclared !== undefined
    ? Boolean(raw.dependenciesDeclared)
    : (Array.isArray(raw.dependsOn) || Array.isArray(raw.requires));
  return {
    ...base,
    kind,
    inputs,
    producesContracts,
    requires,
    resources,
    dependenciesDeclared,
    ...(raw.blockedReason ? { blockedReason: String(raw.blockedReason).trim().slice(0, 240) } : {}),
    ...(Number.isSafeInteger(Number(raw.readySince)) && Number(raw.readySince) > 0 ? { readySince: Number(raw.readySince) } : {})
  };
}

function sanitizeWave(raw, waveIdx, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `W${waveIdx + 1}`).trim();
  const title = String(raw.title || '').trim();
  const rawSlices = Array.isArray(raw.slices) ? raw.slices : [];
  const slices = rawSlices
    .map((s, sIdx) => sanitizeSlice(s, waveIdx, sIdx, version))
    .filter(Boolean);
  return { id, title, slices };
}

function sanitizePhase(raw, idx, kind, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `P${idx + 1}`).trim();
  const title = String(raw.title || id).trim();
  const status = sanitizeStageStatus(raw.status, 'pending');
  const stagesRaw = raw.stages && typeof raw.stages === 'object' ? raw.stages : {};

  // Freeze (Wave 0)
  const fr = stagesRaw.freeze && typeof stagesRaw.freeze === 'object' ? stagesRaw.freeze : {};
  const sharedFiles = dedupeStrings(
    (Array.isArray(fr.sharedFiles) ? fr.sharedFiles : []).map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const contracts = dedupeStrings(fr.contracts);
  const hasFreezeWork = sharedFiles.length > 0 || contracts.length > 0;
  const freezeDefaultStatus = kind === 'research' || !hasFreezeWork ? 'skipped' : 'pending';
  const freeze = {
    status: sanitizeStageStatus(fr.status, freezeDefaultStatus),
    sharedFiles,
    contracts,
    note: String(fr.note || '').trim(),
    ...(version >= 2 && fr.versionDigest ? { versionDigest: String(fr.versionDigest).trim() } : {}),
    ...(version >= 2 && Number(fr.checkedAt) > 0 ? { checkedAt: Number(fr.checkedAt) } : {})
  };

  // Build (Waves -> Slices)
  const br = stagesRaw.build && typeof stagesRaw.build === 'object' ? stagesRaw.build : {};
  let waves = [];
  if (Array.isArray(br.waves) && br.waves.length > 0) {
    waves = br.waves.map((w, wIdx) => sanitizeWave(w, wIdx, version)).filter(Boolean);
  } else if (Array.isArray(raw.slices) && raw.slices.length > 0) {
    waves = [sanitizeWave({ id: 'W1', slices: raw.slices }, 0, version)];
  }
  const build = {
    status: sanitizeStageStatus(br.status, 'pending'),
    waves,
    summary: String(br.summary || '').trim()
  };

  // Review (审改 LOOP)
  const rr = stagesRaw.review && typeof stagesRaw.review === 'object' ? stagesRaw.review : {};
  const stratRaw = String(rr.strategy || 'single').trim().toLowerCase();
  const review = {
    status: sanitizeStageStatus(rr.status, kind === 'research' ? 'skipped' : 'pending'),
    strategy: VALID_REVIEW_STRATEGIES.has(stratRaw) ? stratRaw : 'single',
    invariants: dedupeStrings(rr.invariants),
    requireCleanFinalAudit: Boolean(rr.requireCleanFinalAudit),
    rounds: Math.max(0, Math.floor(Number(rr.rounds || 0) || 0)),
    cleanZero: Boolean(rr.cleanZero),
    note: String(rr.note || '').trim()
  };

  // Verify (实机流程与视觉验证)
  const vr = stagesRaw.verify && typeof stagesRaw.verify === 'object' ? stagesRaw.verify : {};
  const modeRaw = String(vr.mode || (kind === 'research' ? 'not_applicable' : 'live')).trim().toLowerCase();
  const verify = {
    status: sanitizeStageStatus(vr.status, kind === 'research' ? 'skipped' : 'pending'),
    mode: VALID_VERIFY_MODES.has(modeRaw) ? modeRaw : 'live',
    entryPoints: dedupeStrings(vr.entryPoints),
    scenarios: dedupeStrings(vr.scenarios),
    visualCheck: Boolean(vr.visualCheck),
    degradedReason: String(vr.degradedReason || '').trim(),
    evidence: String(vr.evidence || '').trim()
  };

  // Land (阶段收口与接力)
  const lr = stagesRaw.land && typeof stagesRaw.land === 'object' ? stagesRaw.land : {};
  const land = {
    status: sanitizeStageStatus(lr.status, 'pending'),
    regressionCmd: String(lr.regressionCmd || '').trim(),
    commitStrategy: String(lr.commitStrategy || '').trim(),
    commitHash: String(lr.commitHash || '').trim(),
    summary: String(lr.summary || '').trim()
  };

  return {
    id,
    title,
    status,
    ...(version >= 2 && Array.isArray(raw.requires) && raw.requires.length > 0 ? { requires: dedupeStrings(raw.requires) } : {}),
    baselineCommit: String(raw.baselineCommit || '').trim(),
    summary: String(raw.summary || '').trim(),
    ...(/^[a-f0-9]{64}$/.test(raw.checkpoint?.digest) && Number.isSafeInteger(raw.checkpoint.at) ? {
      checkpoint: {
        digest: raw.checkpoint.digest, at: raw.checkpoint.at,
        repairs: Math.max(0, Math.floor(Number(raw.checkpoint.repairs) || 0)),
        authors: dedupeStrings(raw.checkpoint.authors).filter(x => /^[a-f0-9]{64}$/.test(x)),
        reviewers: dedupeStrings(raw.checkpoint.reviewers).filter(x => /^[a-f0-9]{64}$/.test(x))
      }
    } : {}),
    stages: { freeze, build, review, verify, land }
  };
}

function sanitizeRuntime(raw) {
  const rt = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const generation = Math.max(1, Math.floor(Number(rt.generation || 1) || 1));
  const previousRoots = dedupeStrings(rt.previousRoots);
  const baseline = rt.baseline && typeof rt.baseline === 'object' && !Array.isArray(rt.baseline)
    ? {
        frozenAt: Number(rt.baseline.frozenAt || 0) || 0,
        digest: String(rt.baseline.digest || '').trim(),
        capturedByRoot: String(rt.baseline.capturedByRoot || '').trim(),
        preExistingDirtyCount: Math.max(0, Math.floor(Number(rt.baseline.preExistingDirtyCount || 0) || 0))
      }
    : null;

  const contracts = {};
  if (rt.contracts && typeof rt.contracts === 'object' && !Array.isArray(rt.contracts)) {
    for (const [cid, rec] of Object.entries(rt.contracts)) {
      if (!cid || !rec || typeof rec !== 'object') continue;
      contracts[cid] = {
        status: ['pending', 'frozen', 'invalidated'].includes(String(rec.status || '')) ? String(rec.status) : 'pending',
        producerSliceId: String(rec.producerSliceId || '').trim(),
        versionDigest: String(rec.versionDigest || '').trim(),
        frozenAt: Number(rec.frozenAt || 0) || 0,
        checkedAt: Number(rec.checkedAt || 0) || 0,
        files: dedupeStrings((Array.isArray(rec.files) ? rec.files : []).map(normalizeScopePath)),
        generation: Math.max(1, Math.floor(Number(rec.generation || 1) || 1)),
        ...(rec.invalidated ? { invalidated: true, invalidatedAt: Number(rec.invalidatedAt || 0) || 0, invalidationReason: String(rec.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  const attempts = [];
  if (Array.isArray(rt.attempts)) {
    for (const att of rt.attempts) {
      if (!att || typeof att !== 'object') continue;
      const attemptId = String(att.attemptId || '').trim();
      if (!attemptId) continue;
      const modeRaw = String(att.mode || 'implement').trim().toLowerCase();
      const statusRaw = String(att.status || 'reserved').trim().toLowerCase();
      attempts.push({
        attemptId,
        ...(att.executor === 'catdragon' ? { executor: 'catdragon',
          approvalHash: String(att.approvalHash || ''), runId: String(att.runId || ''),
          deliveryRef: String(att.deliveryRef || ''), undoPending: att.undoPending === true } : {}),
        sliceId: String(att.sliceId || '').trim(),
        phaseId: String(att.phaseId || '').trim(),
        rootConversationId: String(att.rootConversationId || '').trim(),
        generation: Math.max(1, Math.floor(Number(att.generation || 1) || 1)),
        plannedOwner: String(att.plannedOwner || '').trim(),
        memberName: String(att.memberName || '').trim(),
        memberIdentity: String(att.memberIdentity || '').trim(),
        model: String(att.model || '').trim(),
        mode: VALID_ATTEMPT_MODES.has(modeRaw) ? modeRaw : 'implement',
        writeScopes: dedupeStrings((Array.isArray(att.writeScopes) ? att.writeScopes : []).map(normalizeScopePath)),
        inputs: dedupeStrings((Array.isArray(att.inputs) ? att.inputs : []).map(normalizeScopePath)),
        resources: dedupeStrings(att.resources),
        status: VALID_ATTEMPT_STATUS.has(statusRaw) ? statusRaw : 'reserved',
        requestId: String(att.requestId || '').trim(),
        requestedAt: Number(att.requestedAt || 0) || 0,
        confirmedAt: Number(att.confirmedAt || 0) || 0,
        endedAt: Number(att.endedAt || 0) || 0,
        handoverReason: String(att.handoverReason || '').trim().slice(0, 240),
        snapshotBefore: String(att.snapshotBefore || '').trim(),
        snapshotAfter: String(att.snapshotAfter || '').trim(),
        ...(att.needsReconciliation ? { needsReconciliation: true, reconciliationReason: String(att.reconciliationReason || '').slice(0, 240) } : {})
      });
    }
  }

  const activeResources = {};
  if (rt.activeResources && typeof rt.activeResources === 'object' && !Array.isArray(rt.activeResources)) {
    for (const [rk, info] of Object.entries(rt.activeResources)) {
      if (!rk || !info || typeof info !== 'object') continue;
      activeResources[rk] = {
        holderType: String(info.holderType || 'command').trim(),
        holderId: String(info.holderId || '').trim(),
        owner: String(info.owner || '').trim(),
        attemptId: String(info.attemptId || '').trim(),
        acquiredAt: Number(info.acquiredAt || 0) || 0,
        status: String(info.status || 'active').trim()
      };
    }
  }

  const sliceEvidence = {};
  if (rt.sliceEvidence && typeof rt.sliceEvidence === 'object' && !Array.isArray(rt.sliceEvidence)) {
    for (const [sid, ev] of Object.entries(rt.sliceEvidence)) {
      if (!sid || !ev || typeof ev !== 'object') continue;
      sliceEvidence[sid] = {
        inputDigest: String(ev.inputDigest || '').trim(),
        outputDigest: String(ev.outputDigest || '').trim(),
        verifyCmd: String(ev.verifyCmd || '').trim(),
        verifyPassed: Boolean(ev.verifyPassed),
        verifyAt: Number(ev.verifyAt || 0) || 0,
        reviewStatus: String(ev.reviewStatus || 'pending').trim(),
        reviewRound: Math.max(0, Math.floor(Number(ev.reviewRound || 0) || 0)),
        repairs: Math.max(0, Math.floor(Number(ev.repairs || 0) || 0)),
        authors: dedupeStrings(ev.authors),
        repairers: dedupeStrings(ev.repairers),
        repairAuthorized: dedupeStrings(ev.repairAuthorized),
        reviewers: dedupeStrings(ev.reviewers),
        boardHistoryRead: Boolean(ev.boardHistoryRead),
        independenceLevel: String(ev.independenceLevel || '').trim(),
        receiptRef: String(ev.receiptRef || '').trim(),
        generation: Math.max(1, Math.floor(Number(ev.generation || 1) || 1)),
        ...(ev.legacyVerified ? { legacyVerified: true } : {}),
        ...(ev.invalidated ? { invalidated: true, invalidatedAt: Number(ev.invalidatedAt || 0) || 0, invalidationReason: String(ev.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  const phaseEvidence = {};
  if (rt.phaseEvidence && typeof rt.phaseEvidence === 'object' && !Array.isArray(rt.phaseEvidence)) {
    for (const [pid, ev] of Object.entries(rt.phaseEvidence)) {
      if (!pid || !ev || typeof ev !== 'object') continue;
      phaseEvidence[pid] = {
        digest: String(ev.digest || '').trim(),
        verifiedAt: Number(ev.verifiedAt || 0) || 0,
        authors: dedupeStrings(ev.authors),
        reviewers: dedupeStrings(ev.reviewers),
        finalAudited: Boolean(ev.finalAudited),
        visualVerified: Boolean(ev.visualVerified),
        regressionPassed: Boolean(ev.regressionPassed),
        landed: ev.landed === true,
        receiptRef: String(ev.receiptRef || ''),
        checks: Array.isArray(ev.checks) ? ev.checks : [],
        generation: Math.max(1, Math.floor(Number(ev.generation || 1) || 1)),
        ...(ev.invalidated ? { invalidated: true, invalidatedAt: Number(ev.invalidatedAt || 0) || 0, invalidationReason: String(ev.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  return {
    generation,
    coordinatorWriteLocked: Boolean(rt.coordinatorWriteLocked),
    previousRoots,
    ...(Number.isSafeInteger(rt.resumedAt) && rt.resumedAt > 0 ? { resumedAt: rt.resumedAt } : {}),
    ...(Array.isArray(rt.revisions) && rt.revisions.length ? { revisions: rt.revisions.filter(r =>
      /^[a-f0-9]{64}$/.test(r?.signature) && Array.isArray(r.targets)).map(r => ({ signature:r.signature, before:r.before,
        after:r.after, reason:String(r.reason || '').slice(0,240), at:Number(r.at), generation:Number(r.generation), targets:dedupeStrings(r.targets) })) } : {}),
    baseline,
    contracts,
    attempts,
    activeResources,
    sliceEvidence,
    phaseEvidence
  };
}

export function sanitizeBlueprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = detectImplicitBlueprintVersion(raw);
  if (version === null) return null;

  const kindRaw = String(raw.kind || 'engineering').trim().toLowerCase();
  const kind = VALID_KINDS.has(kindRaw) ? kindRaw : 'engineering';
  const statusRaw = String(raw.status || 'draft').trim().toLowerCase();
  const status = VALID_BP_STATUS.has(statusRaw) ? statusRaw : 'draft';
  const wsModeRaw = String(raw.workspaceMode || 'inherit').trim().toLowerCase();
  const workspaceMode = VALID_WORKSPACE_MODES.has(wsModeRaw) ? wsModeRaw : 'inherit';

  const envRaw = raw.envCheck && typeof raw.envCheck === 'object' ? raw.envCheck : {};
  const envCheck = {
    checked: Boolean(envRaw.checked),
    available: dedupeStrings(envRaw.available),
    gaps: dedupeStrings(envRaw.gaps),
    degradationPlan: String(envRaw.degradationPlan || '').trim(),
    userAcceptedDegradation: Boolean(envRaw.userAcceptedDegradation)
  };

  const relayRaw = raw.relay && typeof raw.relay === 'object' ? raw.relay : {};
  const relay = {
    autoEnabled: relayRaw.autoEnabled !== false,
    linked: Boolean(relayRaw.linked),
    mode: String(relayRaw.mode || 'swarm').trim().toLowerCase() === 'single' ? 'single' : 'swarm'
  };

  const phases = Array.isArray(raw.phases)
    ? raw.phases.map((p, idx) => sanitizePhase(p, idx, kind, version)).filter(Boolean)
    : [];

  return cleanPlanRecord({
    version,
    id: String(raw.id || '').trim() || `bp-${Date.now().toString(36)}`,
    kind,
    projectTitle: String(raw.projectTitle || '').trim(),
    workspaceRoot: String(raw.workspaceRoot || '').trim(),
    goal: String(raw.goal || '').trim(),
    nonGoals: dedupeStrings(raw.nonGoals),
    acceptanceCriteria: dedupeStrings(raw.acceptanceCriteria),
    ...(version === 3 ? { acceptanceVersion: raw.acceptanceVersion,
      requirements: Array.isArray(raw.requirements) ? structuredClone(raw.requirements) : [] } : {}),
    charterFiles: dedupeStrings(raw.charterFiles),
    ...(kind === 'engineering' && raw.readingPlan !== undefined ? { readingPlan: structuredClone(raw.readingPlan) } : {}),
    boardFile: String(raw.boardFile || DEFAULT_BOARD_REL_PATH).trim() || DEFAULT_BOARD_REL_PATH,
    workspaceMode,
    ...(raw.orchestration ? {
      orchestration: String(raw.orchestration).trim() || 'invalid',
      routingReason: String(raw.routingReason || '').trim().slice(0, 240),
      paused: raw.paused === true
    } : {}),
    status,
    confirmationReasons: dedupeStrings(raw.confirmationReasons),
    openQuestions: dedupeStrings(raw.openQuestions),
    approvalHash: String(raw.approvalHash || '').trim(),
    envCheck,
    relay,
    phases,
    ...(version >= 2 ? { runtime: sanitizeRuntime(raw.runtime) } : {}),
    ...(version >= 2 && raw.migratedFromVersion ? { migratedFromVersion: Number(raw.migratedFromVersion), migratedBackupRef: String(raw.migratedBackupRef || '').trim() } : {}),
    activeConversationId: String(raw.activeConversationId || '').trim(),
    createdAt: Number(raw.createdAt || 0) || 0,
    updatedAt: Number(raw.updatedAt || 0) || 0
  });
}

/**
 * 计算蓝图结构指纹（仅针对核心规划内容，不含运行进度、心跳、证据引用，用于判定是否被实质改写）
 */
export function computeBlueprintHash(bp) {
  if (!bp || typeof bp !== 'object') return '';
  const v2 = isV2Blueprint(bp);
  const canonical = {
    ...(v2 ? { version: bp.version } : {}),
    ...(bp.version === 3 ? { acceptanceVersion: bp.acceptanceVersion, requirements: bp.requirements } : {}),
    kind: bp.kind,
    ...(bp.orchestration ? {
      orchestration: bp.orchestration, routingReason: bp.routingReason,
      ...(bp.readingPlan !== undefined ? { readingPlan: bp.readingPlan } : {}),
      charterFiles: bp.charterFiles, boardFile: bp.boardFile, relayMode: bp.relay.mode,
      autoRelay: bp.relay.autoEnabled, available: bp.envCheck.available,
      degradation: bp.envCheck.degradationPlan, accepted: bp.envCheck.userAcceptedDegradation
    } : {}),
    goal: bp.goal,
    nonGoals: bp.nonGoals,
    acceptanceCriteria: dedupeStrings(bp.acceptanceCriteria),
    workspaceMode: bp.workspaceMode,
    envGaps: bp.envCheck?.gaps || [],
    phases: (bp.phases || []).map((p) => ({
      id: p.id,
      title: p.title,
      ...(v2 && Array.isArray(p.requires) && p.requires.length > 0 ? { requires: p.requires } : {}),
      freeze: { sharedFiles: p.stages?.freeze?.sharedFiles || [], contracts: p.stages?.freeze?.contracts || [] },
      waves: (p.stages?.build?.waves || []).map((w) => ({
        id: w.id,
        slices: (w.slices || []).map((s) => ({
          id: s.id,
          ...(v2 && s.kind && s.kind !== 'implementation' ? { kind: s.kind } : {}),
          owner: s.owner,
          ...(s.executor ? { executor: s.executor } : {}),
          ...(s.transfer ? { transfer: s.transfer } : {}),
          tier: s.tier,
          ...(s.autoTier ? { autoTier: true, tierReason: s.tierReason } : {}),
          writeScopes: s.writeScopes,
          ...(v2 ? {
            inputs: s.inputs || [],
            producesContracts: s.producesContracts || [],
            requires: s.requires || [],
            resources: s.resources || []
          } : {}),
          dependsOn: s.dependsOn,
          verifyCmd: s.verifyCmd
        }))
      })),
      review: {
        strategy: p.stages?.review?.strategy,
        invariants: p.stages?.review?.invariants || [],
        requireCleanFinalAudit: Boolean(p.stages?.review?.requireCleanFinalAudit)
      },
      verify: {
        mode: p.stages?.verify?.mode,
        entryPoints: p.stages?.verify?.entryPoints || [],
        scenarios: p.stages?.verify?.scenarios || [],
        visualCheck: Boolean(p.stages?.verify?.visualCheck)
      },
      land: {
        regressionCmd: p.stages?.land?.regressionCmd || ''
      }
    }))
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 确定性蓝图体检器：
 * 1. 基础必填字段与 Phase 唯一性
 * 2. 同波次 writeScopes 精确碰撞与父子目录包含冲突检测
 * 3. DAG 依赖环、悬空引用与同波前后依赖冲突检测
 * 4. 工程模式 5 段（Freeze/Build/Review/Verify/Land）完整性与非空验收检查
 * 5. 自动识别需要人工拍板的条件（需求歧义/未决问题/真机环境缺口）
 */
function onlyInspection(command) {
  return /^(?:git(?:\.exe)?\s+(?:status|diff|log|show|rev-parse)|echo|printf|ls|pwd|true|write-output|get-item)(?:\s|$)/i.test(command) && !/&&/.test(command) ||
    /^(?:node|python|py)\s+(?:-e|-c|--eval)\s+["']?\s*(?:0|(?:process\.)?exit\(0\)|pass|true)[;"' ]*$/i.test(command);
}

export function validateBlueprint(rawBp) {
  if (rawBp && typeof rawBp === 'object' && !Array.isArray(rawBp) && rawBp.version !== undefined && rawBp.version !== null) {
    const vNum = Number(rawBp.version);
    if (!Number.isInteger(vNum) || !SUPPORTED_BLUEPRINT_VERSIONS.includes(vNum)) {
      return {
        ok: false,
        errors: [`不支持的蓝图版本：${String(rawBp.version)}（当前仅支持 v1 / v2 / v3，禁止清洗覆盖）`],
        warnings: [],
        needsConfirmation: false,
        confirmationReasons: []
      };
    }
  }
  const bp = sanitizeBlueprint(rawBp);
  const errors = [];
  const warnings = [];
  const confirmationReasons = [];

  if (!bp) {
    return {
      ok: false,
      errors: ['蓝图对象无效或不是 JSON 对象'],
      warnings: [],
      needsConfirmation: false,
      confirmationReasons: []
    };
  }

  if (bp.version === 3) {
    if (bp.kind !== 'engineering' || requiresMigration(bp)) errors.push('v3 工程必须声明有效派工模式与验收协议版本 1');
    errors.push(...validateReadingPlan(bp));
    if (bp.acceptanceCriteria.length || bp.requirements.length) errors.push(...validateAcceptanceRequirements(bp));
  }
  if (!bp.goal) {
    errors.push('缺少顶层目标 goal');
  }
  if (bp.phases.length === 0) {
    errors.push('至少需要规划 1 个阶段（phases）');
  }

  if (bp.orchestration && (!['swarm', 'hybrid', 'subagent'].includes(bp.orchestration) || bp.kind !== 'engineering')) {
    errors.push('工程编排方式须为 swarm、hybrid 或 subagent');
  }
  const v2 = isV2Blueprint(bp);
  const phaseIdSet = new Set();
  const allSlicesById = new Map();
  const phaseOrder = new Map(bp.phases.map((p, i) => [p.id, i]));

  for (const phase of bp.phases) {
    if (phaseIdSet.has(phase.id)) {
      errors.push(`存在重复的阶段 ID：${phase.id}`);
    }
    phaseIdSet.add(phase.id);

    const waves = phase.stages.build.waves || [];
    const scopeUsageBySlice = [];

    for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
      const wave = waves[wIdx];
      const slices = wave.slices || [];
      if (slices.length > MAX_RECOMMENDED_SLICES_PER_WAVE) {
        warnings.push(`阶段 ${phase.id} 波次 ${wave.id} 包含 ${slices.length} 个切片（建议单波 2–4 路、不超过 ${MAX_RECOMMENDED_SLICES_PER_WAVE} 路）`);
      }

      const owners = new Set();
      for (const slice of slices) {
        if (slice.executor && (bp.version !== 3 || bp.kind !== 'engineering' || !bp.orchestration ||
            slice.executor !== 'catdragon' || slice.kind !== 'implementation' || slice.transfer ||
            !slice.verifyCmd || !slice.owner)) {
          errors.push('只有 v3 工程实施切片可指定 executor 为 catdragon，且须有计划负责人和验证命令：' + slice.id);
        }
        if (bp.orchestration && !v2) {
          const name = slice.owner.toLowerCase();
          if (!name || owners.has(name) || /^(?:reviewer-\d+|final-\d+|visual-\d+|monitor|narrator)$/.test(name)) {
            errors.push('同波实施者须唯一且不得与审查或系统角色重名：' + slice.id);
          }
          owners.add(name);
        }
        if (allSlicesById.has(slice.id)) {
          errors.push(`存在重复的切片 ID：${slice.id}`);
        } else {
          allSlicesById.set(slice.id, { phaseId: phase.id, waveIdx: wIdx, slice });
        }

        if (bp.kind === 'engineering') {
          if (slice.writeScopes.length === 0) {
            errors.push(`阶段 ${phase.id} 切片 ${slice.id} 缺少文件所有权 writeScopes`);
          }
          if (bp.version === 3 && onlyInspection(slice.verifyCmd)) errors.push('切片 ' + slice.id + ' 的验收命令只查询状态或空成功，请指定实际验证入口');
          if (!slice.verifyCmd) {
            errors.push(`阶段 ${phase.id} 切片 ${slice.id} 缺少可机检验收标准 verifyCmd`);
          }
          if (slice.writeScopes.length > MAX_RECOMMENDED_FILES_PER_SLICE) {
            warnings.push(`阶段 ${phase.id} 切片 ${slice.id} 包含 ${slice.writeScopes.length} 条写入路径（建议拆分，避免单 worker 过载）`);
          }
        }
        if (slice.writeScopes.length > 0) {
          scopeUsageBySlice.push({ waveId: wave.id, sliceId: slice.id, writeScopes: slice.writeScopes });
        }
      }

      // 同波次任意两切片 writeScopes 碰撞检测（v1 必查；v2 无序碰撞由全图校验覆盖，同波若无依赖也在此一并提示）
      if (!v2) {
        for (let i = 0; i < slices.length; i += 1) {
          for (let j = i + 1; j < slices.length; j += 1) {
            const conflicts = checkWriteScopesConflict(slices[i].writeScopes, slices[j].writeScopes);
            if (conflicts.length > 0) {
              const detail = conflicts.slice(0, 3).map((c) => `${c.scopeA} ∩ ${c.scopeB}`).join('，');
              errors.push(`阶段 ${phase.id} 同波次 ${wave.id} 切片 ${slices[i].id} 与 ${slices[j].id} 存在 writeScopes 重叠：${detail}`);
            }
          }
        }
      }
    }

    // 检查跨切片反复修改同一文件却未在 Wave 0 冻结（给提示性警告）
    if (bp.kind === 'engineering') {
      const frozenScopes = phase.stages.freeze.sharedFiles || [];
      if (!v2) {
        for (let i = 0; i < scopeUsageBySlice.length; i += 1) {
          for (let j = i + 1; j < scopeUsageBySlice.length; j += 1) {
            if (scopeUsageBySlice[i].waveId === scopeUsageBySlice[j].waveId) continue;
            const overlaps = checkWriteScopesConflict(
              scopeUsageBySlice[i].writeScopes,
              scopeUsageBySlice[j].writeScopes
            );
            for (const ov of overlaps) {
              const alreadyFrozen = matchPathToScopes(ov.scopeA, frozenScopes) || matchPathToScopes(ov.scopeB, frozenScopes);
              if (!alreadyFrozen) {
                warnings.push(`阶段 ${phase.id} 跨波次切片 ${scopeUsageBySlice[i].sliceId} 与 ${scopeUsageBySlice[j].sliceId} 共同涉及 ${ov.scopeA}，建议评估是否前置入 Wave 0（freeze.sharedFiles）`);
                break;
              }
            }
          }
        }
      }

      // 5 段完整性校验（工程模式）
      const totalSlices = waves.reduce((sum, w) => sum + (w.slices?.length || 0), 0);
      if (totalSlices === 0 && phase.stages.freeze.sharedFiles.length === 0) {
        errors.push(`阶段 ${phase.id} 既无 Wave 0 冻结项也无 build 实施切片`);
      }

      const rev = phase.stages.review;
      if (rev.status !== 'skipped' && rev.invariants.length === 0 && !rev.note) {
        errors.push(`阶段 ${phase.id} 的 review 段未声明必查不变量（invariants）或审查要点（note）`);
      }

      const ver = phase.stages.verify;
      if (ver.status !== 'skipped') {
        if (ver.mode === 'live' && ver.entryPoints.length === 0 && ver.scenarios.length === 0) {
          errors.push(`阶段 ${phase.id} 的 verify 段为 live 模式，但缺少真实入口（entryPoints）与验收场景（scenarios）`);
        }
        if (ver.mode === 'degraded' && !ver.degradedReason && !bp.envCheck.degradationPlan) {
          errors.push(`阶段 ${phase.id} 的 verify 段为 degraded 降级模式，但未写明降级原因（degradedReason）或降级预案`);
        }
        if (ver.mode === 'degraded' && !bp.envCheck.userAcceptedDegradation) {
          confirmationReasons.push(`阶段 ${phase.id} 实机验证处于降级模式（${ver.degradedReason || bp.envCheck.degradationPlan || '本机缺少真实依赖'}），开工前须与用户确认是否开启环境或同意降级方案`);
        }
      }

      const land = phase.stages.land;
      if (bp.version === 3 && onlyInspection(land.regressionCmd)) errors.push('阶段 ' + phase.id + ' 的回归命令没有实际验证');
      if (land.status !== 'skipped' && !land.regressionCmd) {
        errors.push(`阶段 ${phase.id} 的 land 段缺少全量回归验收命令（regressionCmd）`);
      }
    }
  }

  if (v2) {
    // v2 全图统一结构校验：跨阶段/跨波显式依赖合法，契约生产者唯一性、隐式阶段回边、同名并发认领与未声明共享写点全图检环
    const graphRes = validateBlueprintGraphV2(bp, { checkWriteScopesConflict });
    errors.push(...graphRes.errors);
    warnings.push(...graphRes.warnings);
  } else {
    // v1 传统 DAG 校验：悬空引用、同波次前后依赖、循环依赖
    for (const [sliceId, meta] of allSlicesById.entries()) {
      for (const depId of meta.slice.dependsOn) {
        const depMeta = allSlicesById.get(depId);
        if (!depMeta) {
          errors.push(`切片 ${sliceId} 依赖了不存在的切片 ID：${depId}`);
          continue;
        }
        if (bp.orchestration && phaseOrder.get(depMeta.phaseId) > phaseOrder.get(meta.phaseId)) {
          errors.push('切片不能依赖尚未开始的后续阶段：' + sliceId);
        }
        if (depMeta.phaseId === meta.phaseId && depMeta.waveIdx >= meta.waveIdx) {
          errors.push(`阶段 ${meta.phaseId} 切片 ${sliceId} 依赖 ${depId}，但两者处于同一或逆序波次（W${meta.waveIdx + 1} vs W${depMeta.waveIdx + 1}）`);
        }
      }
    }

    // 三色 DFS 检环
    const color = new Map(); // 0/undefined=未访问, 1=访问中, 2=已完成
    const stack = [];
    const visit = (id) => {
      color.set(id, 1);
      stack.push(id);
      const meta = allSlicesById.get(id);
      if (meta) {
        for (const depId of meta.slice.dependsOn) {
          if (!allSlicesById.has(depId)) continue;
          const c = color.get(depId) || 0;
          if (c === 1) {
            const cycleStart = stack.indexOf(depId);
            const cyclePath = [...stack.slice(cycleStart), depId].join(' -> ');
            errors.push(`切片依赖存在环路：${cyclePath}`);
          } else if (c === 0) {
            visit(depId);
          }
        }
      }
      stack.pop();
      color.set(id, 2);
    };
    for (const id of allSlicesById.keys()) {
      if (!color.get(id)) visit(id);
    }
  }

  // 触发人工确认的客观条件
  for (const r of bp.confirmationReasons) {
    confirmationReasons.push(r);
  }
  for (const q of bp.openQuestions) {
    confirmationReasons.push(`待澄清决策：${q}`);
  }
  if (bp.kind === 'engineering' && bp.envCheck.gaps.length > 0 && !bp.envCheck.userAcceptedDegradation) {
    confirmationReasons.push(`本机实机验证存在环境缺口：${bp.envCheck.gaps.join('、')}`);
  }

  const dedupedConfirm = dedupeStrings(confirmationReasons);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    needsConfirmation: dedupedConfirm.length > 0,
    confirmationReasons: dedupedConfirm
  };
}

export function getWorkspaceBlueprintPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  ensureRepoTiangongMigrated(root);
  return getRepoTiangongPath(root, 'blueprint');
}

export function bindBlueprintConversation(conversationId, workspaceRoot, { blueprintPath = '', dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  const resolvedPath = blueprintPath
    ? resolve(blueprintPath)
    : getWorkspaceBlueprintPath(workspaceRoot);
  if (!resolvedPath) return false;
  const resolvedWorkspace = workspaceRoot
    ? resolve(workspaceRoot)
    : dirname(dirname(resolvedPath));
  const plan = readBlueprint(resolvedPath);
  return markStateKey(`${conversationId}::blueprintBinding`, {
    ...(plan?.kind === 'engineering' ? { engineeringId: plan.id, generation: plan.runtime?.generation || 1,
      acceptanceVersion: plan.acceptanceVersion || 0 } : {}),
    workspaceRoot: resolvedWorkspace,
    blueprintPath: resolvedPath
  }, { dataDir, now });
}

export function clearBlueprintBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  return markStateKey(`${conversationId}::blueprintBinding`, {
    workspaceRoot: '',
    blueprintPath: '',
    cleared: true
  }, { dataDir, now });
}

export function getBlueprintBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return null;
  const rec = getStateKey(`${conversationId}::blueprintBinding`, { dataDir, now });
  if (!rec || rec.cleared || !rec.blueprintPath) return null;
  return {
    workspaceRoot: String(rec.workspaceRoot || ''),
    blueprintPath: String(rec.blueprintPath || ''),
    ...(rec.engineeringId ? { engineeringId: rec.engineeringId, generation: rec.generation, acceptanceVersion: rec.acceptanceVersion } : {})
  };
}

export function resolveWorkspaceHintFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const clean = String(p || '').trim();
      if (clean) return clean;
    }
  }
  const ws = String(payload.workspaceRoot || '').trim();
  if (ws) return ws;
  return String(payload.cwd || '').trim();
}

export function resolveBlueprintPath(conversationId, {
  workspaceRoot = '',
  workspacePaths = [],
  cwd = '',
  blueprintPath = '',
  dataDir,
  now = Date.now()
} = {}) {
  if (blueprintPath && typeof blueprintPath === 'string') return resolve(blueprintPath);

  // 多工作区场景优先尊重当前会话已绑定的蓝图文件，防止误读 workspacePaths 首目录的无关蓝图
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (binding?.blueprintPath && existsSync(binding.blueprintPath)) {
    return binding.blueprintPath;
  }

  const candidates = [];
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) candidates.push(workspaceRoot.trim());
  if (typeof cwd === 'string' && cwd.trim()) candidates.push(cwd.trim());

  for (const dir of candidates) {
    const candidate = getWorkspaceBlueprintPath(dir);
    if (candidate && existsSync(candidate)) return candidate;
  }

  if (binding?.blueprintPath) return binding.blueprintPath;
  if (candidates.length > 0) return getWorkspaceBlueprintPath(candidates[0]);
  return '';
}

export function readBlueprint(blueprintPath) {
  if (!blueprintPath || !existsSync(blueprintPath)) return null;
  try {
    return sanitizeBlueprint(readPlanJson(blueprintPath));
  } catch {
    return null;
  }
}

export function writeBlueprint(blueprintPath, bp) {
  const sanitized = sanitizeBlueprint(bp);
  if (!sanitized) throw new Error('无效的蓝图对象');
  withPlanFileLock(blueprintPath, (write) => write(sanitized));
  return sanitized;
}

/**
 * 锁内原子 Read-Modify-Write 更新蓝图，消除并发 advance / approve / close / handoff 竞态丢更新
 */
export function updateBlueprint(blueprintPath, updater, { allowPause = false } = {}) {
  let out = { updated: false, blueprint: null, meta: null };
  withPlanFileLock(blueprintPath, (write, old) => {
    const parsedOld = old ? JSON.parse(old) : null;
    if (parsedOld && parsedOld.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(parsedOld.version))) {
      out = {
        updated: false,
        blueprint: null,
        meta: { ok: false, code: 'UNSUPPORTED_VERSION', message: `不支持的蓝图版本：${parsedOld.version}，已保留原件禁止覆写` }
      };
      return;
    }
    const current = parsedOld ? sanitizeBlueprint(parsedOld) : null;
    if (parsedOld && (!current || (current.version === 3 && current.kind !== 'engineering'))) {
      out.meta = migrationRequired();
      return;
    }
    if (current?.kind === 'engineering') {
      if (requiresMigration(current)) {
        out.meta = migrationRequired();
        return;
      }
      if (!allowPause && current.relay.linked && readRelayState(getWorkspaceRelayStatePath(current.workspaceRoot))?.pendingHandoff) {
        out.meta = { ok: false, code: 'HANDOFF_PENDING', message: '交接中，仅允许暂停、恢复和交接对账' };
        return;
      }
    }
    const res = updater(current);
    if (!res || !res.blueprint) {
      out = { updated: false, blueprint: current, meta: res?.meta ?? null };
      return;
    }
    const sanitized = sanitizeBlueprint(res.blueprint);
    if (!sanitized) {
      out = { updated: false, blueprint: current, meta: res?.meta ?? null };
      return;
    }
    write(sanitized);
    out = { updated: true, blueprint: sanitized, meta: res?.meta ?? null };
  });
  return out;
}

/**
 * 仅用于展示焦点的活跃阶段选择，不再承担派工、证据、提交和接力全局判断。
 */
export function getActiveBlueprintPhase(bp) {
  if (!bp || !Array.isArray(bp.phases) || bp.phases.length === 0) return null;
  const inProgress = bp.phases.find((p) => p.status === 'in_progress');
  if (inProgress) return inProgress;
  const firstPending = bp.phases.find((p) => p.status === 'pending');
  return firstPending || bp.phases[bp.phases.length - 1];
}

/**
 * 返回全图所有处于活跃/可推进态的阶段集合（支持跨阶段并行执行）
 */
export function getActiveBlueprintPhases(bp) {
  if (!bp || !Array.isArray(bp.phases) || bp.phases.length === 0) return [];
  if (isV2Blueprint(bp)) {
    const sched = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    const ids = new Set(sched.activePhaseIds);
    const list = bp.phases.filter((p) => ids.has(p.id));
    if (list.length > 0) return list;
  }
  const active = bp.phases.filter((p) => p.status === 'in_progress');
  if (active.length > 0) return active;
  const fallback = getActiveBlueprintPhase(bp);
  return fallback ? [fallback] : [];
}

export function findBlueprintSlice(bp, sliceId) {
  const cleanId = safeSignalIdentifier(sliceId);
  if (!bp || !Array.isArray(bp.phases) || !cleanId) return null;
  for (const phase of bp.phases) {
    for (const wave of (phase?.stages?.build?.waves || [])) {
      const slice = (wave?.slices || []).find((s) => s.id === cleanId);
      if (slice) return { phase, wave, slice };
    }
  }
  return null;
}

/**
 * 统一全图调度计算入口（CLI / Hook / 执行板 / Fleet 视图 / Relay 消费同一份结果）
 */
export function getBlueprintSchedule(bp, inputs) {
  if (!bp || typeof bp !== 'object') {
    return { ready: [], blocked: [], inProgress: [], inReview: [], accepted: [], skipped: [], activePhaseIds: [], activeResources: {}, globalBlockReason: '蓝图无效', isAllSlicesAccepted: false };
  }
  if (isV2Blueprint(bp) || requiresMigration(bp)) {
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    if (bp.kind === 'engineering') {
      if (!schedule.globalBlockReason && bp.approvalHash !== computeBlueprintHash(bp)) {
        schedule.globalBlockReason = '批准指纹不一致，先核对蓝图';
        schedule.batch = [];
      }
      if (inputs) applyDispatchPolicy(bp, schedule, inputs, checkWriteScopesConflict);
      schedule.report = engineeringReport(bp, schedule);
    }
    return schedule;
  }
  // v1 兼容包装：保持旧单阶段波次屏障语义不变，返回与 v2 同构的调度视图
  const readySlices = getLegacyV1DispatchWindow(bp);
  const readyIds = new Set(readySlices.map((s) => s.id));
  const phase = getActiveBlueprintPhase(bp);
  const all = bp.phases.flatMap((p) => (p.stages?.build?.waves || []).flatMap((w) => (w.slices || []).map((s) => ({ slice: s, phase: p, wave: w }))));
  const ready = [];
  const blocked = [];
  const inProgress = [];
  const accepted = [];
  const skipped = [];
  for (const { slice, phase: p, wave } of all) {
    const item = {
      id: slice.id, title: slice.title, kind: 'implementation', phaseId: p.id, phaseTitle: p.title,
      waveId: wave.id, owner: slice.owner, tier: slice.tier, writeScopes: slice.writeScopes || [],
      inputs: [], resources: [], producesContracts: [], verifyCmd: slice.verifyCmd || '', status: slice.status, slice
    };
    if (slice.status === 'completed') accepted.push(item);
    else if (slice.status === 'skipped') skipped.push(item);
    else if (slice.status === 'in_progress') inProgress.push(item);
    else if (readyIds.has(slice.id)) ready.push({ ...item, unblockCount: 0, remainingDepth: 0 });
    else blocked.push({ ...item, blockedBy: [{ kind: 'dependency', targets: slice.dependsOn || [], holders: [], reason: bp.paused ? '已暂停' : '等待前置波次或依赖完成', nextTrigger: '前置完成' }] });
  }
  return {
    ready,
    blocked,
    inProgress,
    inReview: [],
    accepted,
    skipped,
    activePhaseIds: phase ? [phase.id] : [],
    activeResources: {},
    globalBlockReason: bp.paused ? '蓝图已暂停派工' : (!['ready', 'executing'].includes(bp.status) ? `蓝图状态为 ${bp.status}` : ''),
    isAllSlicesAccepted: all.length > 0 && all.every(({ slice }) => slice.status === 'completed' || slice.status === 'skipped')
  };
}

function getLegacyV1DispatchWindow(bp) {
  const phase = getActiveBlueprintPhase(bp);
  if (requiresMigration(bp) || !bp?.orchestration || bp.paused || !['ready', 'executing'].includes(bp.status) ||
      phase?.stages.freeze.status !== 'completed' || !['pending', 'in_progress'].includes(phase.stages.build.status)) return [];
  const waves = phase.stages.build.waves;
  const all = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
  const completed = new Set(all.filter(s => s.status === 'completed').map(s => s.id));
  const active = waves.flatMap(w => w.slices.filter(s => s.status === 'in_progress'));
  const waiting = [];
  const ready = [];
  for (const wave of waves) {
    const pending = wave.slices.filter(s => s.status === 'pending');
    for (const slice of pending) {
      if (slice.dependsOn.some(id => !completed.has(id)) || (!slice.dependsOn.length && waiting.length)) continue;
      const conflicts = other => other.owner === slice.owner || checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length;
      if (!waiting.some(conflicts) && !active.some(conflicts)) ready.push(slice);
    }
    waiting.push(...wave.slices.filter(s => s.status === 'pending' || s.status === 'in_progress'));
  }
  return ready;
}

// Hook 与 CLI 使用同一个宿主取证入口；普通未接管会话不运行 Git 或遍历成员。
// 多阶段并行下核验全部已启动或未完结阶段，不再只查单个 activePhase。
export function inspectBlueprintDelivery(payload, ctx, stage) {
  const id = payload?.conversationId;
  if (!id || (payload.rootConversationId && id !== payload.rootConversationId)) return null;
  const hint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(id, ctx);
  if (!hint && !binding) return null;
  const bp = readBlueprint(resolveBlueprintPath(id, { ...ctx, workspaceRoot: hint }));
  if (binding?.engineeringId && (!bp || bp.kind !== 'engineering' || binding.engineeringId !== bp.id)) return migrationRequired();
  if (!bp || bp.kind !== 'engineering' || bp.activeConversationId !== id || bp.status === 'abandoned') return null;
  const roots = payload.workspacePaths?.length ? payload.workspacePaths : [hint];
  if (hint && !roots.some(r => !relative(r, bp.workspaceRoot))) return null;
  if (bp.status === 'completed') {
    const [current] = readConversationSummaries({ conversationIds: [id], appDataDir: ctx.appDataDir });
    if (current?.lastUserInputMs > bp.updatedAt) return null;
  }
  if (requiresMigration(bp)) return migrationRequired();
  if (bp.status === 'completed' && bp.phases.some(p => !hasLandedPhase(bp, p))) return { ok:false, message:'阶段完成标记缺少对应的验收凭据' };
  if (isV2Blueprint(bp)) {
    // 尚未实质开工（draft / needs_confirmation / 刚 init 未启动任何切片）或用户主动暂停时，不应在 Stop/非相关提交误拦
    if (bp.status === 'draft' || bp.status === 'needs_confirmation') return stage === 'stop' ? null : migrationRequired();
    if (bp.paused && stage === 'stop') return null;
    const anySliceStarted = bp.phases.some(p =>
      p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending'))
    );
    const anyAttemptStarted = Array.isArray(bp.runtime?.attempts) && bp.runtime.attempts.length > 0;
    if (bp.status === 'ready' && !anySliceStarted && !anyAttemptStarted) return null;
    if (bp.paused || !['executing', 'completed'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) {
      return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
    }
    const phasesToCheck = bp.status === 'completed'
      ? bp.phases.filter(p => p.status !== 'skipped')
      : (() => {
          const active = bp.phases.filter(p =>
            p.status !== 'completed' && p.status !== 'skipped' &&
            (p.status === 'in_progress' || p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending')))
          );
          // 跨阶段并行期间执行 git commit 收口先验完阶段时，只核验已过 review+verify 待 land 的阶段，不因并发在途的另一阶段死锁
          if (stage === 'land') {
            const readyToLand = active.filter(p =>
              p.stages.review.status === 'completed' &&
              p.stages.verify.status === 'completed' &&
              p.stages.land.status !== 'completed'
            );
            if (readyToLand.length > 0) return readyToLand;
          }
          return active;
        })();
    if (phasesToCheck.length === 0) return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
    const checkStage = stage === 'stop' ? 'land' : stage;
    for (const phase of phasesToCheck) {
      if (phase.stages.verify.status !== 'completed' || phase.stages.review.status !== 'completed') {
        return { ok: false, message: `阶段 ${phase.id} 尚未完成当前版本的独立审查和验证` };
      }
      if (phase.stages.build.waves.some(w => w.slices.some(s => !hasAcceptedSlice(bp,s)))) return {ok:false,message:'切片待复核：' + phase.id};
      const current = verifyStoredDelivery(bp, { ...ctx, match: matchPathToScopes, phaseId:phase.id });
      if (!current.ok) return current;
      const proof = checkBlueprintDelivery(bp, phase, checkStage, { ...ctx, match: matchPathToScopes });
      if (!proof.ok) return proof;
    }
    return { ok: true };
  }
  if (bp.paused || !['executing', 'completed'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) {
    return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
  }
  const phase = getActiveBlueprintPhase(bp);
  if (!phase || phase.stages.verify.status !== 'completed' || phase.stages.review.status !== 'completed') {
    return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
  }
  return checkBlueprintDelivery(bp, phase, stage === 'stop' ? 'land' : stage, { ...ctx, match: matchPathToScopes });
}

// 波次仅在没有声明依赖时作为保守屏障。v2 全图按显式依赖/契约/资源/互斥计算就绪集合，允许跨阶段并行。
export function getBlueprintDispatchWindow(bp) {
  if (!bp || bp.paused || !['ready', 'executing'].includes(bp.status)) return [];
  if (isV2Blueprint(bp)) {
    return evaluateBlueprintSchedule(bp, { checkWriteScopesConflict }).ready.map((item) => item.slice);
  }
  return getLegacyV1DispatchWindow(bp);
}

function formatStageTag(status) {
  if (status === '待核实') return '[待核实]';
  if (status === 'completed') return '[DONE]';
  if (status === 'in_progress') return '[RUN]';
  if (status === 'skipped') return '[SKIP]';
  return '[TODO]';
}

/**
 * 将结构化蓝图确定性渲染为可读的 .tiangong/execution-board.md（供人工审阅、抗压缩与 /handoff 复用）
 */
export function renderExecutionBoardMarkdown(bp) {
  bp = cleanPlanRecord(structuredClone(bp));
  const lines = [];
  const title = bp.projectTitle || 'Swarm 工程施工板';
  lines.push(`# ${title} · 执行板`);
  lines.push('');
  lines.push(`- 蓝图 ID：\`${bp.id}\`（版本：\`v${bp.version || 1}\`，类型：\`${bp.kind}\`，状态：\`${bp.status}\`）`);
  lines.push(`- 总目标：${bp.goal}`);
  if (requiresMigration(bp)) lines.push('- 旧工程：状态仅作历史记录，迁移核实前不能作为验收依据。');
  if (bp.orchestration) {
    const lockTag = isV2Blueprint(bp) && bp.runtime?.coordinatorWriteLocked ? '，主规划禁写业务代码已锁定' : '';
    lines.push(`- 编排：${bp.orchestration}（${bp.routingReason || '未说明'}）${bp.paused ? '，暂停派工' : ''}${lockTag}`);
  }
  const schedule = getBlueprintSchedule(bp);
  if (schedule.report) {
    lines.push('- 计划快照：批次为依赖图候选，实际并发、异常和复核范围以当前 status 为准。');
    lines.push(...schedule.report.lines.map(s => '- ' + s));
    if (schedule.suggestions.length) {
      lines.push('- 完整拆分建议（须预演并批准）：');
      for (const s of schedule.suggestions) lines.push('  - ' + s.summary);
    }
    // 仅调整板上的展示副本，历史自报或失效记录不得在明细又变成绿色通过。
    const reviewing = new Set(schedule.inReview.map(item => item.id));
    for (const p of bp.phases) {
      const state = schedule.report.phaseStates.find(s => s.id === p.id);
      if (!state.landed && p.status === 'completed') p.status = '待核实';
      for (const [stage, ok] of [['review', state.reviewed], ['verify', state.verified], ['land', state.landed]]) {
        if (!ok && p.stages[stage].status === 'completed') p.stages[stage].status = '待核实';
      }
      if (!state.reviewed) p.stages.review.cleanZero = false;
      if (requiresMigration(bp) && p.stages.freeze.status === 'completed') p.stages.freeze.status = '待核实';
      if (p.stages.build.status === 'completed' && !p.stages.build.waves.every(w => w.slices.every(s => hasAcceptedSlice(bp, s)))) {
        p.stages.build.status = '待核实';
      }
      for (const w of p.stages.build.waves) for (const s of w.slices) {
        if (reviewing.has(s.id) && s.status !== 'in_review') s.status = '待核实';
      }
    }
    for (const s of schedule.deferred) lines.push('- 同批暂缓 ' + s.id + '：' + s.reason + '；' + s.nextTrigger);
  } else if (schedule.ready.length) {
    lines.push('- 依赖满足、写范围互斥：' + schedule.ready.map(s => `${s.id} → ${s.owner}${isV2Blueprint(bp) ? ` [${s.phaseId}]` : ''}`).join('；'));
  }
  if (isV2Blueprint(bp)) {
    if (schedule.inProgress.length) {
      lines.push('- 正在实施/修复：' + schedule.inProgress.map(s => `${s.id} (${s.owner}, ${s.phaseId})`).join('；'));
    }
    if (schedule.inReview.length) {
      lines.push('- 待独立审改/复核：' + schedule.inReview.map(s => `${s.id} (${s.phaseId})`).join('；'));
    }
    const blockedPreview = schedule.blocked.slice(0, 6);
    if (blockedPreview.length) {
      lines.push('- 等待原因：' + blockedPreview.map(s => `${s.id} ← ${s.blockedBy?.[0]?.reason || '等待条件'}`).join('；'));
    }
    const resKeys = Object.keys(schedule.activeResources || {});
    if (resKeys.length) {
      lines.push('- 占用资源锁：' + resKeys.map(k => `${k} (${schedule.activeResources[k].holderId})`).join('、'));
    }
    const frozenContracts = Object.entries(bp.runtime?.contracts || {}).filter(([, c]) => c?.status === 'frozen' && !c.invalidated);
    if (frozenContracts.length) {
      lines.push('- 已冻结契约：' + frozenContracts.map(([cid, c]) => `${cid} (${String(c.versionDigest || '').slice(0, 8)})`).join('、'));
    }
  }
  if (bp.nonGoals.length > 0) {
    lines.push(`- 明确不做：${bp.nonGoals.join('；')}`);
  }
  lines.push(`- 工作区模式：\`${bp.workspaceMode}\`；多阶段自动接力：${bp.relay.linked ? '已联动（.tiangong/relay-state.json）' : '未启用'}`);
  if (bp.charterFiles.length > 0) {
    lines.push(`- 固定宪章：${bp.charterFiles.map((f) => `\`${f}\``).join('、')}`);
  }
  if (bp.confirmationReasons.length > 0 && bp.status === 'needs_confirmation') {
    lines.push(`- 待确认阻塞项：${bp.confirmationReasons.join('；')}`);
  }
  lines.push('');

  for (const phase of bp.phases) {
    if (!phase.checkpoint) continue;
    const { digest, repairs, authors, reviewers } = phase.checkpoint;
    lines.push(`- ${phase.id} 验收快照：${digest}；返修版本 ${repairs}；核实作者 ${authors.length}、独立审查 ${reviewers.length}。`);
  }
  for (const requirement of bp.requirements || []) {
    const ev = bp.runtime?.phaseEvidence?.[requirement.phaseId];
    const item = schedule.report?.requirements.find(c => c.id === requirement.id);
    const status = requirement.scope === 'production' ? '生产单列，须独立授权核验' :
      ev?.invalidated ? '已过期' : item?.status === 'passed' ? '已核实' : '待核实';
    lines.push('- ' + requirement.id + ' · ' + requirement.phaseId + '/' + requirement.sliceId + ' · ' + status + ' · ' + requirement.source);
  }
  const acceptanceCriteria = dedupeStrings(bp?.acceptanceCriteria);
  if (acceptanceCriteria.length > 0) {
    lines.push('## 原始验收锚点（不可漂移）');
    for (const criterion of acceptanceCriteria) {
      const mapped = (bp.requirements || []).filter(r => r.criterionIndex === acceptanceCriteria.indexOf(criterion));
      const done = mapped.length && mapped.every(r => {
        return schedule.report?.requirements.some(c => c.id === r.id && c.status === 'passed');
      });
      lines.push(`- [${done ? 'x' : ' '}] ${criterion}`);
    }
    lines.push('');
  }

  lines.push('## 环境预核查');
  lines.push(`- 已核查：${bp.envCheck.checked ? '是' : '否'}`);
  if (bp.envCheck.available.length > 0) {
    lines.push(`- 可用真机环境：${bp.envCheck.available.join('、')}`);
  }
  if (bp.envCheck.gaps.length > 0) {
    lines.push(`- 环境缺口：${bp.envCheck.gaps.join('、')}`);
    if (bp.envCheck.degradationPlan) {
      lines.push(`- 降级验证预案：${bp.envCheck.degradationPlan}`);
    }
  }
  lines.push('');

  lines.push('## 阶段五段闭环总览');
  lines.push('| Phase | 名称 | 状态 | Freeze | Build | Review | Verify | Land | 基线提交 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const p of bp.phases) {
    const st = p.stages;
    lines.push(
      `| ${p.id} | ${p.title} | ${p.status} | ${formatStageTag(st.freeze.status)} | ${formatStageTag(st.build.status)} | ${formatStageTag(st.review.status)} | ${formatStageTag(st.verify.status)} | ${formatStageTag(st.land.status)} | ${p.baselineCommit || st.land.commitHash || '-'} |`
    );
  }
  lines.push('');

  for (const p of bp.phases) {
    lines.push(`## ${p.id}：${p.title}（${p.status}）`);
    const st = p.stages;
    if (st.freeze.sharedFiles.length > 0 || st.freeze.contracts.length > 0) {
      lines.push(`- **Wave 0 Freeze** ${formatStageTag(st.freeze.status)}：共享文件 ${st.freeze.sharedFiles.map((f) => `\`${f}\``).join('、') || '无'}；契约：${st.freeze.contracts.join('；') || '无'}`);
    }
    if (st.build.waves.length > 0) {
      lines.push('');
      lines.push('| 波次 | 切片 | 负责人 | 档位 | 文件所有权 | 依赖 | 机检验收 | 状态 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const w of st.build.waves) {
        for (const s of w.slices) {
          lines.push(
            `| ${w.id} | ${s.id}: ${s.title} | ${s.owner || '-'}${s.executor ? '（catdragon 外部实施）' : ''}${s.transfer ? '（接替 ' + s.transfer.from + '）' : ''} | ${s.tier}${s.autoTier ? '（自动：' + s.tierReason + '）' : ''} | ${s.writeScopes.map((x) => `\`${x}\``).join(', ') || '-'} | ${[...s.dependsOn, ...(s.requires || []), ...(s.kind === 'freeze' ? [] : p.requires || [])].join(', ') || '-'} | ${s.verifyCmd ? `\`${s.verifyCmd}\`` : '-'} | ${s.status} |`
          );
        }
      }
      lines.push('');
    }
    lines.push(`- **Review** ${formatStageTag(st.review.status)}：策略 \`${st.review.strategy}\`，已审 ${st.review.rounds} 轮，清零=${st.review.cleanZero ? '是' : '否'}${st.review.invariants.length ? `；必查不变量：${st.review.invariants.join('；')}` : ''}`);
    lines.push(`- **Verify** ${formatStageTag(st.verify.status)}：模式 \`${st.verify.mode}\`${st.verify.entryPoints.length ? `，入口：${st.verify.entryPoints.join('、')}` : ''}${st.verify.scenarios.length ? `，场景：${st.verify.scenarios.join('；')}` : ''}${st.verify.degradedReason ? `，降级说明：${st.verify.degradedReason}` : ''}${st.verify.evidence ? `，实证：${st.verify.evidence}` : ''}`);
    lines.push(`- **Land** ${formatStageTag(st.land.status)}：全量回归 \`${st.land.regressionCmd || '-'}\`${st.land.commitHash ? `，基线 \`${st.land.commitHash}\`` : ''}`);
    lines.push('');
  }

  return redactCredentialText(lines.join('\n')).trimEnd() + '\n';
}

export function syncExecutionBoardFile(bp) {
  if (!bp || !bp.workspaceRoot) return '';
  const rootAbs = resolve(requirePlanTarget(bp.workspaceRoot));
  requirePlanTarget(bp.boardFile);
  const candidate = resolve(rootAbs, bp.boardFile || DEFAULT_BOARD_REL_PATH);
  const rel = relative(rootAbs, candidate);
  // 严禁 boardFile 路径穿越越出工作区根目录；越界安全回退默认交接板路径
  const boardPath = (!rel || rel.startsWith('..') || isAbsolute(rel))
    ? resolve(rootAbs, DEFAULT_BOARD_REL_PATH)
    : candidate;
  const content = renderExecutionBoardMarkdown(bp);
  withPlanFileLock(boardPath, (write) => write(content), rootAbs);
  return boardPath;
}

/**
 * 初始化全链路蓝图：体检 -> 决定 ready / needs_confirmation -> 落盘 -> 渲染执行板 -> 多 Phase 自动联动 /relay
 */
// 在计划锁释放后刷新整组证据，避免返修、放弃和迟到写入继续影响下次决策。
export function refreshBlueprintExperience(bp, {dataDir, now = Date.now()} = {}) {
  if (bp?.kind === 'engineering' && bp.version === 3) observeEngineeringExperience(bp, { dataDir, now });
}

export function initBlueprint(rawInput, {
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  requireApproval = false,
  saveDraftOnError = false,
  dataDir,
  now = Date.now()
} = {}) {
  const resolvedWorkspace = resolve(requirePlanTarget(workspaceRoot || rawInput?.workspaceRoot || process.cwd()));
  requirePlanTarget(blueprintPath);
  const targetPath = blueprintPath ? resolve(blueprintPath) : getWorkspaceBlueprintPath(resolvedWorkspace);
  const projectTitle = String(rawInput?.projectTitle || '').trim()
    || resolvedWorkspace.split(/[\\/]/).filter(Boolean).pop()
    || 'Swarm 工程任务';

  if (rawInput && typeof rawInput === 'object' && rawInput.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(rawInput.version))) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      message: `不支持的蓝图版本：${rawInput.version}（仅支持 v1 / v2 / v3）`
    };
  }
  const base = sanitizeBlueprint({
    ...rawInput,
    workspaceRoot: resolvedWorkspace,
    projectTitle,
    activeConversationId: conversationId || rawInput?.activeConversationId || '',
    createdAt: rawInput?.createdAt || now,
    updatedAt: now
  });

  if (!base) return { ok: false, code: 'VALIDATION_FAILED', message: '无效蓝图' };
  if (base.kind === 'engineering') {
    if (!isSafeConversationId(conversationId)) return ownerError();
    if (rawInput?.acceptanceVersion !== undefined && rawInput.acceptanceVersion !== 1) return migrationRequired();
    if (base.version === 1) expandLegacyDependencies(base);
    base.version = BLUEPRINT_VERSION;
    base.acceptanceVersion = 1;
    base.requirements = Array.isArray(rawInput.requirements) ? structuredClone(rawInput.requirements) : [];
    base.orchestration ||= 'swarm';
    base.routingReason ??= '';
    base.paused = false;
  }

  const experience = base.phases.some(p => p.stages.build.waves.some(w => w.slices.some(s => s.autoTier)))
    ? readEngineeringExperience(base, {dataDir, now}) : null;
  // 在同一把计划锁内检查归属、联动接力并落盘，防止两条并发 init 都读到空计划。
  return withPlanFileLock(targetPath, (write, old) => {
    const parsedOld = old ? JSON.parse(old) : null;
    if (parsedOld && parsedOld.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(parsedOld.version))) {
      return { ok: false, code: 'UNSUPPORTED_VERSION', message: `现有蓝图版本不受支持（v${parsedOld.version}），禁止清洗覆盖` };
    }
    const prev = parsedOld ? sanitizeBlueprint(parsedOld) : null;
    if (old && !prev) return { ok: false, code: 'BLUEPRINT_CORRUPTED' };
    if (base.kind === 'engineering') {
      const ongoing = prev && !['completed','abandoned','draft'].includes(prev.status) && prev.activeConversationId === conversationId;
      resolvePlannedTiers(base, experience, ongoing ? prev : null);
    }
    const bound = getBlueprintBinding(conversationId, {dataDir,now});
    if (bound?.engineeringId && (!prev || prev.kind !== 'engineering' || prev.id !== bound.engineeringId ||
        (prev.status === 'completed' && prev.phases.some(p => !hasLandedPhase(prev,p))))) return ownerError();
    if (prev && !['completed', 'abandoned'].includes(prev.status)) {
      if (prev.activeConversationId && prev.activeConversationId !== conversationId) return ownerError();
      if (requiresMigration(prev)) return migrationRequired();
      if (prev.relay.linked && readRelayState(getWorkspaceRelayStatePath(resolvedWorkspace))?.pendingHandoff) return ownerError();
      if (prev.orchestration && prev.status !== 'draft') {
        const previousHash = computeBlueprintHash(prev);
        if (base.openQuestions.join('\0') !== prev.openQuestions.join('\0')) return ownerError();
        if (computeBlueprintHash(base) === previousHash) {
          return { ok: true, status: prev.status, blueprint: prev, blueprintPath: targetPath,
            boardPath: syncExecutionBoardFile(prev), needsConfirmation: prev.status === 'needs_confirmation',
            validation: validateBlueprint(prev), relayLinked: prev.relay.linked, resumed: true };
        }
        // 仅开工前允许同根追加验收锚点，不能借重新初始化降级、撤销审批或覆盖在途人员。
        const amended = { ...base, orchestration: base.orchestration || prev.orchestration,
          routingReason: base.routingReason ?? prev.routingReason, acceptanceCriteria: prev.acceptanceCriteria,
          requirements: base.requirements.filter(r => r?.criterionIndex < prev.acceptanceCriteria.length) };
        if (prev.status !== 'ready' || prev.paused || prev.approvalHash !== previousHash ||
            base.acceptanceCriteria.length <= prev.acceptanceCriteria.length ||
            !prev.acceptanceCriteria.every((value, i) => base.acceptanceCriteria[i] === value) ||
            computeBlueprintHash(amended) !== previousHash || prev.phases.some(p =>
              p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending')))) {
          return { ok: false, code: 'PLAN_IN_PROGRESS', message: '当前计划仍在执行或待确认，先对账，不得重建覆盖。' };
        }
        Object.assign(base, { id: prev.id, createdAt: prev.createdAt, orchestration: amended.orchestration,
          routingReason: amended.routingReason, paused: false });
      }
    }
    if (base.orchestration) {
      if (!isSafeConversationId(conversationId)) return ownerError();
      // 输入蓝图是计划，不是批准或既往验收的凭证。
      base.envCheck.userAcceptedDegradation = false;
      for (const phase of base.phases) {
        delete phase.checkpoint;
        delete phase.stages.freeze.versionDigest;
        delete phase.stages.freeze.checkedAt;
        phase.baselineCommit = '';
        phase.stages.land.commitHash = '';
        phase.stages.verify.evidence = '';
        phase.stages.review.rounds = 0;
        phase.status = 'pending';
        for (const stage of BLUEPRINT_STAGES) phase.stages[stage].status = 'pending';
        phase.stages.review.cleanZero = false;
        for (const wave of phase.stages.build.waves) for (const slice of wave.slices) {
          delete slice.transfer;
          slice.status = 'pending';
        }
      }
      if (isV2Blueprint(base)) {
        base.runtime = sanitizeRuntime({
          generation: 1,
          coordinatorWriteLocked: true,
          previousRoots: [],
          baseline: null,
          contracts: {},
          attempts: [],
          activeResources: {},
          sliceEvidence: {},
          phaseEvidence: {}
        });
      }
    }
    return initializeOwnedBlueprint(base, prev, write, { resolvedWorkspace, targetPath, conversationId, requireApproval, saveDraftOnError, dataDir, now });
  });
}

function migrationRequired() {
  return { ok: false, code: 'MIGRATION_REQUIRED', message: '当前工程缺少有效验收协议，先在安全点预演 migrate 并核实历史证据，禁止自动降级。' };
}

// 旧定义只推导前置条件，不从历史状态推导通过。新建的旧式输入也走相同的依赖转换。
function expandLegacyDependencies(bp) {
  let inferred = 0;
  for (const [index, phase] of bp.phases.entries()) {
    const waves = phase.stages.build.waves;
    for (const [i, wave] of waves.entries()) for (const slice of wave.slices) {
      Object.assign(slice, { kind: 'implementation', inputs: [], producesContracts: [], resources: [], requires: [], dependenciesDeclared: true });
      if (i && !slice.dependsOn.length) {
        slice.dependsOn = waves[i - 1].slices.map(s => s.id);
        inferred++;
      }
      if (!i && index) {
        slice.requires.push('landed:' + bp.phases[index - 1].id);
        inferred++;
      }
    }
  }
  return inferred;
}

function ownerError() {
  return { ok: false, code: 'BLUEPRINT_OWNER_MISMATCH', message: '请核对当前根会话、工程与已有蓝图归属，禁止覆盖或接管。' };
}

function initializeOwnedBlueprint(base, prevBp, write, { resolvedWorkspace, targetPath, conversationId, requireApproval, saveDraftOnError, dataDir, now }) {
  const validation = validateBlueprint(base);
  if (!validation.ok) {
    if (saveDraftOnError && base) {
      base.status = 'draft';
      write(base);
    }
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      blueprintPath: targetPath,
      validation,
      blueprint: base
    };
  }

  // 首个 pending Phase 设为 in_progress
  if (!base.phases.some((p) => p.status === 'in_progress')) {
    const first = base.phases.find((p) => p.status === 'pending');
    if (first) first.status = 'in_progress';
  }

  base.confirmationReasons = validation.confirmationReasons;
  if (base.phases.some(p => p.stages.build.waves.some(w => w.slices.some(s => s.executor)))) {
    requireApproval = true;
    base.confirmationReasons.push('请确认外部实施切片、写入范围和源仓验证命令。');
  }
  if (validation.needsConfirmation || requireApproval) {
    base.status = 'needs_confirmation';
    base.approvalHash = '';
  } else {
    base.status = 'ready';
    base.approvalHash = computeBlueprintHash(base);
  }

  // 仅多 Phase 工程蓝图自动联动初始化当前工作区的 .tiangong/relay-state.json（严禁跨仓库复用其他目录旧绑定；同一活跃接力链内重 init 增量合并 stages 保留历史 hops）

  let relayInitResult = null;
  if (base.kind === 'engineering' && base.phases.length >= 2 && base.relay.autoEnabled !== false) {
    const existingRelayPath = getWorkspaceRelayStatePath(resolvedWorkspace);
    const existingRelay = existingRelayPath && existsSync(existingRelayPath) ? readRelayState(existingRelayPath) : null;
    if (base.orchestration && existingRelay?.enabled && !existingRelay.hardStopped &&
        existingRelay.activeConversationId !== conversationId && existingRelay.stages.some(s => !['completed','skipped'].includes(s.status))) return ownerError();
    const prevStageSig = existingRelay ? existingRelay.stages.map((s) => s.id).join('\0') : '';
    const nextStageSig = base.phases.map((p) => p.id).join('\0');
    const existingAllDone = Boolean(
      existingRelay &&
      existingRelay.stages.length > 0 &&
      existingRelay.stages.every((s) => s.status === 'completed' || s.status === 'skipped')
    );
    const sameActiveChain = Boolean(
      existingRelay &&
      existingRelay.enabled &&
      !existingRelay.hardStopped &&
      !existingAllDone &&
      prevBp?.status !== 'completed' &&
      prevBp?.status !== 'abandoned' &&
      (!conversationId || !existingRelay.activeConversationId || existingRelay.activeConversationId === conversationId)
    );
    const charterList = base.charterFiles.length > 0
      ? [...new Set([...base.charterFiles, BLUEPRINT_REL_PATH])]
      : [BLUEPRINT_REL_PATH];

    if (!sameActiveChain) {
      relayInitResult = initRelayState({
        workspaceRoot: resolvedWorkspace,
        projectTitle: base.projectTitle,
        charterFiles: charterList,
        acceptanceCriteria: base.acceptanceCriteria,
        boardFile: base.boardFile,
        stages: base.phases.map((p) => ({
          id: p.id,
          title: p.title,
          status: p.status === 'completed'
            ? 'completed'
            : (p.status === 'skipped' ? 'skipped' : (p.status === 'in_progress' ? 'in_progress' : 'pending'))
        })),
        mode: base.relay.mode || 'swarm',
        conversationId,
        dataDir,
        now
      });
    } else {
      // 同活跃链重 init：反向同步已在 relay 中 completed/skipped 的阶段至蓝图防指针漂移，并按需合并 stages 或补绑 activeConversationId
      const prevRelayById = new Map((existingRelay.stages || []).map((s) => [s.id, s]));
      let syncedAnyCompleted = false;
      for (const p of base.phases) {
        const oldStage = prevRelayById.get(p.id);
        if (oldStage && (oldStage.status === 'completed' || oldStage.status === 'skipped') && p.status !== oldStage.status) {
          p.status = oldStage.status;
          if (oldStage.baselineCommit && !p.baselineCommit) p.baselineCommit = oldStage.baselineCommit;
          syncedAnyCompleted = true;
        }
      }
      if (syncedAnyCompleted && !base.phases.some((p) => p.status === 'in_progress')) {
        const nextPending = base.phases.find((p) => p.status === 'pending');
        if (nextPending) nextPending.status = 'in_progress';
      }

      const needsConvBind = Boolean(conversationId && !existingRelay.activeConversationId);
      const prevCriteriaSig = (existingRelay.acceptanceCriteria || []).join('\0');
      const nextCriteriaSig = (base.acceptanceCriteria || []).join('\0');
      if (
        prevStageSig !== nextStageSig ||
        existingRelay.projectTitle !== base.projectTitle ||
        prevCriteriaSig !== nextCriteriaSig ||
        needsConvBind
      ) {
        const merged = updateRelayState(existingRelayPath, (cur) => {
          if (!cur) return null;
          const prevById = new Map((cur.stages || []).map((s) => [s.id, s]));
          cur.projectTitle = base.projectTitle;
          cur.charterFiles = charterList;
          cur.acceptanceCriteria = base.acceptanceCriteria;
          cur.boardFile = base.boardFile;
          if (needsConvBind) cur.activeConversationId = conversationId;
          cur.stages = base.phases.map((p) => {
            const old = prevById.get(p.id);
            const mappedStatus = p.status === 'completed'
              ? 'completed'
              : (p.status === 'skipped' ? 'skipped' : (p.status === 'in_progress' ? 'in_progress' : 'pending'));
            return {
              id: p.id,
              title: p.title,
              status: old && (old.status === 'completed' || old.status === 'skipped') ? old.status : mappedStatus,
              baselineCommit: old?.baselineCommit || p.baselineCommit || '',
              summary: old?.summary || p.summary || '',
              conversationId: old?.conversationId || '',
              completedAt: Number(old?.completedAt || 0) || 0
            };
          });
          cur.updatedAt = now;
          return cur;
        });
        relayInitResult = { statePath: existingRelayPath, state: merged };
      }
      if (conversationId) {
        bindRelayConversation(conversationId, resolvedWorkspace, {
          statePath: existingRelayPath,
          dataDir,
          now
        });
      }
    }
    base.relay.linked = true;
  } else if (base.kind !== 'engineering') {
    base.relay.linked = false;
  }

  const saved = sanitizeBlueprint(base);
  write(saved);
  if (conversationId) {
    bindBlueprintConversation(conversationId, resolvedWorkspace, {
      blueprintPath: targetPath,
      dataDir,
      now
    });
  }
  // v2 编排蓝图就绪时预采工作树基线，防止 freeze 切片完成后推进 review/verify/land 缺失基线死锁
  if (isV2Blueprint(saved) && saved.orchestration && saved.status === 'ready' && existsSync(join(resolvedWorkspace, '.git'))) {
    for (const p of saved.phases) {
      captureBlueprintBaseline(saved, p, { dataDir, now });
    }
  }
  const boardPath = syncExecutionBoardFile(saved);

  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    status: saved.status,
    needsConfirmation: saved.status === 'needs_confirmation',
    validation,
    relayLinked: saved.relay.linked,
    relayStatePath: relayInitResult?.statePath || '',
    blueprint: saved
  };
}

const hasDragonLease = bp => bp.runtime?.attempts.some(a => a.executor &&
  ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status));

// 正式依赖只在批准后原子修订。既有任务和验收锚点不可删除，拆出的写点必须来自原切片。
export function reviseBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir,
  revision, dryRun = false, now = Date.now() }) {
  const ctx = { workspaceRoot, blueprintPath, dataDir, appDataDir, now };
  const path = resolveBlueprintPath(conversationId, ctx);
  if (!path || !existsSync(path) || !conversationId) return ownerError();
  const fail = message => ({ meta: { ok: false, code: 'INVALID_REVISION', message } });
  const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
  const strings = xs => Array.isArray(xs) && xs.every(x => typeof x === 'string' && x.trim() && x === x.trim());
  const result = updateBlueprint(path, bp => {
    if (bp?.kind !== 'engineering' || bp.activeConversationId !== conversationId || bp.paused ||
        !['ready','executing'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp) ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot)))) return { meta: ownerError() };
    if (hasDragonLease(bp)) return fail('请先交回或撤销在途外部切片，再修订批准指纹。');
    if (!only(revision, ['base', 'reason', 'changes']) || revision.base !== bp.approvalHash ||
        typeof revision.reason !== 'string' || !revision.reason.trim() || revision.reason.length > 240 ||
        !Array.isArray(revision.changes) || !revision.changes.length) return fail('须提供当前批准指纹 base、修订原因 reason 和 changes');
    const before = bp.approvalHash;
    const changes = [], touched = new Set();
    for (const change of revision.changes) {
      if (!only(change, ['sliceId', 'requires', 'dependsOn', 'split', 'executor']) || touched.has(change.sliceId)) return fail('修订字段错误或重复修订同一切片');
      const found = findBlueprintSlice(bp, change.sliceId);
      if (!found || found.slice.status !== 'pending' || found.slice.transfer || found.phase.checkpoint ||
          bp.runtime.attempts.some(a => a.sliceId === change.sliceId) || bp.runtime.sliceEvidence[change.sliceId] ||
          bp.runtime.phaseEvidence[found.phase.id]) return fail('只能调整尚未开工且没有委托或证据的切片');
      const { phase, slice } = found;
      touched.add(slice.id);
      const original = structuredClone(slice);
      if (Object.hasOwn(change, 'executor')) {
        if (change.executor === null) delete slice.executor;
        else if (change.executor === 'catdragon') slice.executor = change.executor;
        else return fail('外部执行者仅支持 catdragon，撤销请填 null');
      }
      const split = change.split;
      for (const key of ['requires', 'dependsOn']) if (Object.hasOwn(change, key)) {
        if (!strings(change[key])) return fail('依赖必须为字符串数组');
        slice[key] = dedupeStrings(change[key]);
      }
      // 将阶段墙等价下沉到其余未开工切片；不改变冻结任务、其他成员和已开工定义。
      const released = (phase.requires || []).filter(t => t.startsWith('landed:') &&
        ((change.requires && !change.requires.includes(t)) || (strings(split?.requires) && !split.requires.includes(t))));
      const siblings = phase.stages.build.waves.flatMap(w => w.slices);
      if (released.length) {
        if (siblings.some(s => s.status !== 'pending' || s.transfer || bp.runtime.sliceEvidence[s.id] ||
            bp.runtime.attempts.some(a => a.sliceId === s.id))) return fail('该阶段已有施工记录，不能下沉阶段前置');
        phase.requires = phase.requires.filter(t => !released.includes(t));
        for (const s of siblings) if (s.kind !== 'freeze' && (s !== slice || !change.requires)) s.requires = dedupeStrings([...s.requires, ...released]);
      }
      let addition;
      if (split !== undefined) {
        if (!only(split, ['id','title','owner','inputs','writeScopes','requires','dependsOn','verifyCmd']) ||
            !strings([split.id,split.title,split.owner,split.verifyCmd]) || !strings(split.writeScopes) || !split.writeScopes.length ||
            !strings(split.inputs) || !split.inputs.length || !strings(split.requires) || !strings(split.dependsOn) ||
            split.writeScopes.some(s => !slice.writeScopes.includes(s)) || findBlueprintSlice(bp, split.id) || slice.kind !== 'implementation') {
          return fail('拆分必须声明独立输入、原写点子集、唯一编号、标题、负责人、依赖与验证命令');
        }
        slice.writeScopes = slice.writeScopes.filter(s => !split.writeScopes.includes(s));
        if (!slice.writeScopes.length) return fail('原切片须保留写点和合流责任');
        addition = sanitizeSlice({ ...split, resources: slice.resources, tier: slice.tier, workspaceMode: slice.workspaceMode }, 0, 0, 3);
        if (!addition.inputs.length || checkWriteScopesConflict(addition.writeScopes, slice.writeScopes).length) return fail('拆分输入缺失或写范围重叠');
        touched.add(addition.id);
        slice.dependsOn = dedupeStrings([...slice.dependsOn, addition.id]);
        const waves = phase.stages.build.waves;
        waves.splice(waves.findIndex(w => w.slices.includes(slice)), 0, { id: 'split-' + addition.id, slices: [addition] });
      }
      changes.push({ phaseId: phase.id, sliceId: slice.id, released, before: original, after: structuredClone(slice), addition });
    }
    const validation = validateBlueprint(bp);
    if (!validation.ok || validation.needsConfirmation) return fail(validation.errors[0] || '仍有待确认项');
    const after = computeBlueprintHash(bp);
    if (before === after) return fail('没有实际依赖或切片变化');
    const signature = createHash('sha256').update(JSON.stringify([bp.id, bp.createdAt, conversationId,
      bp.runtime.generation, before, after, revision.reason, changes, bp.runtime.revisions?.at(-1)?.signature])).digest('hex');
    const meta = { ok: true, dryRun, before, after, changes, signature, reason: redactCredentialText(revision.reason) };
    if (dryRun) return { meta };
    if (!hasRevisionApproval(bp, signature, ctx)) return fail('当前工程根会话缺少独立用户输入：批准调度修订 ' + signature);
    bp.approvalHash = after;
    for (const phase of bp.phases) {
      if (!transferBlueprintBaseline(bp, phase, before, ctx) && (phase.checkpoint || phase.status === 'completed' || existsSync(join(bp.workspaceRoot,'.git')))) {
        return fail('原阶段基线未能核实或转存，保留原计划：' + phase.id);
      }
    }
    (bp.runtime.revisions ??= []).push({ signature, before, after, reason: meta.reason, at: now,
      generation: bp.runtime.generation, targets: [...touched] });
    bp.updatedAt = now;
    if (!recordDragonApproval(bp, ctx)) return fail('外部授权记录无法保存，保留原计划。');
    return { blueprint: bp, meta };
  });
  if (result.updated) syncExecutionBoardFile(result.blueprint);
  return result.meta || ownerError();
}

/**
 * 确认原作者已退役后，在原计划锁内交接同一范围（支持跨阶段查找，不因无关并行切片而误阻断）。
 */
export function reassignBlueprintSlice({ workspaceRoot, blueprintPath, conversationId, sliceId, owner, reason, dataDir, appDataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!path || !existsSync(path) || !/^[a-z][a-z0-9-]{1,47}$/i.test(owner || '') || !reason?.trim()) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || bp.paused || bp.status !== 'executing' || bp.activeConversationId !== conversationId ||
        !conversationId || (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) ||
        computeBlueprintHash(bp) !== bp.approvalHash) return null;
    const found = isV2Blueprint(bp)
      ? findBlueprintSlice(bp, sliceId)
      : (() => {
          const phase = getActiveBlueprintPhase(bp);
          const slices = phase?.stages?.build?.waves?.flatMap(w => w.slices) || [];
          const hit = slices.find(s => s.id === sliceId);
          return hit ? { phase, slice: hit } : null;
        })();
    if (!found) return null;
    const { phase, slice } = found;
    if (hasDragonLease(bp) || slice.executor || slice.transfer || slice.status === 'pending') return null;
    if (isV2Blueprint(bp)) {
      // v2：仅阻断与本片写范围、输入、资源或负责人冲突的其他在途切片，不因无关并行线阻塞
      const otherActive = collectBlueprintGraph(bp).allSlices
        .map(x => x.slice)
        .filter(s => s.id !== slice.id && s.status === 'in_progress');
      const hasConflict = otherActive.some(other =>
        other.owner === owner ||
        checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.inputs || [], slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.writeScopes, slice.inputs || []).length > 0 ||
        (other.resources || []).some(r => (slice.resources || []).includes(r))
      );
      if (hasConflict) return null;
    } else {
      const slices = phase.stages.build.waves.flatMap(w => w.slices);
      if (slices.some(s => s !== slice && s.status === 'in_progress')) return null;
    }
    const proof = confirmRetiredAuthor(bp, slice, owner, { dataDir, appDataDir });
    if (!proof) return null;
    const previous = bp.approvalHash;
    slice.transfer = { from: slice.owner, retired: proof.retired, before: proof.before, reason: redactCredentialText(reason).slice(0, 160) };
    slice.owner = owner;
    if ((phase.checkpoint?.repairs || 0) >= proof.limit) {
      slice.tier = 'L1';
      if (slice.autoTier) slice.tierReason = '返修达到升级线';
    }
    slice.status = 'pending';
    phase.stages.build.status = 'in_progress';
    phase.stages.review.status = phase.stages.verify.status = 'pending';
    phase.stages.review.cleanZero = false;
    if (!validateBlueprint(bp).ok) return null;
    bp.approvalHash = computeBlueprintHash(bp);
    if (!isV2Blueprint(bp) && !transferBlueprintBaseline(bp, phase, previous, { dataDir, now })) return null;
    if (isV2Blueprint(bp)) {
      for (const item of bp.phases) transferBlueprintBaseline(bp, item, previous, { dataDir, now });
      applyDownstreamInvalidation(bp, { changedSliceId: slice.id, reason: `切片交接至 ${owner}：${reason}`, now });
    }
    delete phase.checkpoint;
    bp.updatedAt = now;
    if (!recordDragonApproval(bp, { dataDir })) return null;
    return { blueprint: bp };
  });
  if (result.updated) {
    refreshBlueprintExperience(result.blueprint, {dataDir, now});
  }
  return result.updated ? { ok: true, boardPath: syncExecutionBoardFile(result.blueprint) }
    : { ok: false, code: 'HANDOVER_UNPROVEN', message: '请核对当前切片、原作者退役、工作树基线与冲突在途成员，未授予替补写权。' };
}

/**
 * 受控审改转修权（v2）：审改成员先只读取证并报出客观缺陷，经主规划确认原写作者空闲/退役、抓局部快照后，
 * 撤回原写权并授予同一切片的有限修复写权；该成员自动记入不可自证清单，改完后必须由全新独立成员复核。
 */
export function grantSliceRepair({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  sliceId = '',
  memberName = '',
  model = '',
  reason = '',
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  const cleanMember = String(memberName || '').trim();
  const cleanReason = String(reason || '').trim();
  if (!targetPath || !existsSync(targetPath) || !cleanMember || !cleanReason) {
    return { ok: false, code: 'INVALID_REPAIR_GRANT', message: '受控转修权须指定有效切片、目标工程师与客观缺陷理由。' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) {
      return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '受控审改转修权仅适用于 v2 工程蓝图。' } };
    }
    if (bp.orchestration && (bp.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (bp.paused || !['ready', 'executing'].includes(bp.status) || (bp.approvalHash && bp.approvalHash !== computeBlueprintHash(bp))) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '暂停、已结束或审批指纹不符。' } };
    }
    const found = findBlueprintSlice(bp, sliceId);
    if (!found) {
      return { blueprint: null, meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `未找到切片 "${safeSignalIdentifier(sliceId)}"` } };
    }
    const { phase, slice } = found;
    if (slice.executor) return { meta: { ok: false, code: 'DRAGON_PROOF_REQUIRED', message: '请先核对外部交回，再整单撤销并重新预留。' } };
    if (!['in_review', 'accepted', 'completed'].includes(slice.status)) {
      return { blueprint: null, meta: { ok: false, code: 'SLICE_NOT_HANDED_BACK', message: `切片 ${slice.id} 当前状态为 ${slice.status}，须先交回写权后才可授予修复权。` } };
    }
    // 检查与冲突在途切片互斥（写写、读写、资源）
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    const conflictInProg = schedule.inProgress.find(other =>
      other.id !== slice.id && (
        checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.inputs || [], slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.writeScopes, slice.inputs || []).length > 0 ||
        (other.resources || []).some(r => (slice.resources || []).includes(r))
      )
    );
    if (conflictInProg) {
      return { blueprint: null, meta: { ok: false, code: 'SCOPE_CONFLICT', message: `切片 ${slice.id} 与在途切片 ${conflictInProg.id} 存在范围或资源冲突。` } };
    }
    let handover = null;
    if (bp.orchestration) {
      handover = confirmSliceWriteHandover(bp, slice, cleanMember, { appDataDir, dataDir, match: matchPathToScopes });
      if (!handover) {
        return { blueprint: null, meta: { ok: false, code: 'HANDOVER_UNPROVEN', message: '无法核实原写作者已空闲交回或局部快照不可用，未授予修复权。' } };
      }
    }
    if (!bp.runtime) bp.runtime = sanitizeRuntime({});
    // 撤回该切片任何残留可写租约
    for (const att of bp.runtime.attempts) {
      if (att.sliceId === slice.id && ['reserved', 'confirmed'].includes(att.status) && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        att.status = 'handed_back';
        att.endedAt = now;
      }
    }
    const attemptId = `att-${randomUUID().slice(0, 12)}`;
    const prevEv = bp.runtime.sliceEvidence[slice.id] || {};
    const repairAuthorized = dedupeStrings([
      ...(prevEv.repairAuthorized || []),
      cleanMember.toLowerCase(),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);
    const repairers = dedupeStrings([
      ...(prevEv.repairers || []),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);
    const authors = dedupeStrings([
      ...(prevEv.authors || []),
      ...(handover?.previousIdentities || []),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);

    bp.runtime.attempts.push({
      attemptId,
      sliceId: slice.id,
      phaseId: phase.id,
      rootConversationId: bp.activeConversationId,
      generation: bp.runtime.generation || 1,
      plannedOwner: slice.owner,
      memberName: cleanMember,
      memberIdentity: handover?.targetIdentity || '',
      model: String(model || '').trim(),
      mode: 'repair',
      writeScopes: [...slice.writeScopes],
      inputs: [...(slice.inputs || [])],
      resources: [...(slice.resources || [])],
      status: 'reserved',
      requestId: attemptId,
      requestedAt: now,
      confirmedAt: handover?.targetIdentity ? now : 0,
      endedAt: 0,
      handoverReason: redactCredentialText(cleanReason).slice(0, 240),
      snapshotBefore: handover?.before || '',
      snapshotAfter: ''
    });

    bp.runtime.sliceEvidence[slice.id] = {
      ...prevEv,
      reviewStatus: 'repairing',
      repairs: (Number(prevEv.repairs) || 0) + 1,
      authors,
      repairers,
      repairAuthorized,
      generation: bp.runtime.generation || 1
    };

    slice.status = 'in_progress';
    phase.status = 'in_progress';
    phase.stages.build.status = 'in_progress';
    bp.status = 'executing';
    const impact = applyDownstreamInvalidation(bp, { changedSliceId: slice.id, reason: `切片 ${slice.id} 触发受控缺陷修复：${cleanReason}`, now });
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, attemptId, sliceId: slice.id, phaseId: phase.id, impact } };
  });

  if (res.updated) refreshBlueprintExperience(res.blueprint, {dataDir, now});
  if (!res.updated) {
    return res.meta || { ok: false, code: 'REPAIR_GRANT_FAILED', message: '授予修复写权失败。' };
  }
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint), blueprint: res.blueprint };
}

/**
 * 确认派工回执、超时标记或安全撤销（超时默认保留占用，仅明确确认未创建/已安全退役后才释放）
 */
export function confirmBlueprintAttempt({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  attemptId = '',
  sliceId = '',
  memberIdentity = '',
  identity = '',
  guard,
  status = 'confirmed',
  reason = '',
  dataDir,
  now = Date.now()
} = {}) {
  const resolvedIdentity = String(memberIdentity || identity || '').trim();
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const targetStatus = String(status || 'confirmed').trim().toLowerCase();
  if (!['confirmed', 'unconfirmed_timeout', 'handed_back', 'retired', 'aborted'].includes(targetStatus)) {
    return { ok: false, code: 'INVALID_STATUS', message: `无效的 attempt 状态：${status}` };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) {
      return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: 'attempt 核实仅适用于 v2 蓝图。' } };
    }
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    const attempts = bp.runtime?.attempts || [];
    const att = attemptId
      ? attempts.find(a => a.attemptId === attemptId)
      : attempts.findLast(a => a.sliceId === safeSignalIdentifier(sliceId) && ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status));
    if (!att) {
      return { blueprint: null, meta: { ok: false, code: 'ATTEMPT_NOT_FOUND', message: '未找到对应的派工尝试记录。' } };
    }
    if (att.executor || findBlueprintSlice(bp, att.sliceId)?.slice.executor) {
      return { meta: { ok: false, code: 'DRAGON_PROOF_REQUIRED', message: '外部切片须经猫猫骑龙交回或撤销。' } };
    }
    if (guard && !guard(bp, att)) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_ATTEMPT', message: '当前代际、审批或派工身份已变化，取消自动对账。' } };
    }
    // 迟到结果不得覆盖新一轮已推进或已结束的尝试
    if (['handed_back', 'retired', 'aborted'].includes(att.status) && targetStatus !== att.status) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_ATTEMPT', message: `尝试 ${att.attemptId} 已终态（${att.status}），忽略迟到状态更新。` } };
    }
    if (att.generation && bp.runtime?.generation && att.generation !== bp.runtime.generation && targetStatus === 'confirmed') {
      return { blueprint: null, meta: { ok: false, code: 'STALE_GENERATION', message: '旧世代派工不能在新根世代确认。' } };
    }
    att.status = targetStatus;
    if (resolvedIdentity) {
      const cleanId = /^[a-f0-9]{64}$/.test(resolvedIdentity)
        ? resolvedIdentity
        : createHash('sha256').update(JSON.stringify(resolvedIdentity)).digest('hex');
      att.memberIdentity = cleanId;
      if (att.sliceId && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        const ev = bp.runtime.sliceEvidence[att.sliceId] || {};
        bp.runtime.sliceEvidence[att.sliceId] = {
          ...ev,
          authors: dedupeStrings([...(ev.authors || []), cleanId]),
          ...(att.mode === 'repair' ? {
            repairers: dedupeStrings([...(ev.repairers || []), cleanId]),
            repairAuthorized: dedupeStrings([...(ev.repairAuthorized || []), cleanId])
          } : {})
        };
      }
    }
    if (targetStatus === 'confirmed' && !att.confirmedAt) att.confirmedAt = now;
    if (reason) att.handoverReason = redactCredentialText(reason).slice(0, 240);
    if (targetStatus === 'aborted' || targetStatus === 'retired' || targetStatus === 'handed_back') {
      att.endedAt = now;
      if (att.sliceId) {
        const found = findBlueprintSlice(bp, att.sliceId);
        if (found && targetStatus === 'aborted' && found.slice.status === 'in_progress') {
          found.slice.status = 'pending';
        }
        // 释放该切片持有的互斥资源锁（仅当没有其他活跃尝试持有同一资源时）
        if (bp.runtime?.activeResources) {
          for (const [resKey, holder] of Object.entries(bp.runtime.activeResources)) {
            if (holder?.holderId === att.sliceId) {
              delete bp.runtime.activeResources[resKey];
            }
          }
        }
      }
    }
    // unconfirmed_timeout 故意保留 slice.status === 'in_progress' 与租约，绝不按超时自动释放！
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, attempt: { ...att } } };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'CONFIRM_FAILED', message: '更新尝试状态失败。' };
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint), blueprint: res.blueprint };
}

/**
 * 显式占用或释放外部互斥资源锁（如后台测试库回归命令在退出前持有资源）
 */
export function manageBlueprintResource({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  action = 'acquire',
  resourceKey = '',
  resource = '',
  holderId = '',
  owner = 'coordinator',
  dataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  const key = String(resourceKey || resource || '').trim();
  if (!targetPath || !existsSync(targetPath) || !key) {
    return { ok: false, code: 'INVALID_RESOURCE', message: '必须指定有效工作区与资源键 resourceKey。' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '资源锁仅适用于 v2 蓝图。' } };
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    if (!bp.runtime) bp.runtime = sanitizeRuntime({});
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    if (bp.runtime.attempts.some(a => a.executor && ['reserved','confirmed','unconfirmed_timeout'].includes(a.status)
      && a.resources.includes(key))) return { meta: { ok: false, code: 'RESOURCE_BUSY', message: '外部切片仍持有该资源。' } };
    if (action === 'acquire') {
      const existing = schedule.activeResources[key];
      if (existing && existing.holderId !== holderId) {
        return { blueprint: null, meta: { ok: false, code: 'RESOURCE_BUSY', message: `资源 ${key} 正被 ${existing.holderId} 占用。` } };
      }
      bp.runtime.activeResources[key] = {
        holderType: 'command',
        holderId: holderId || `cmd-${now}`,
        owner: owner || 'coordinator',
        attemptId: '',
        acquiredAt: now,
        status: 'active'
      };
    } else if (action === 'release') {
      delete bp.runtime.activeResources[key];
    } else {
      return { blueprint: null, meta: { ok: false, code: 'INVALID_ACTION', message: 'action 仅支持 acquire 或 release' } };
    }
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, resourceKey: key, activeResources: { ...bp.runtime.activeResources } } };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'RESOURCE_FAILED', message: '操作资源锁失败。' };
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint) };
}

/**
 * 显式触发切片或契约改版失效传播（仅失效受影响下游，无关切片证据保留）
 */
export function invalidateBlueprintTarget({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  sliceId = '',
  contractId = '',
  reason = '',
  dataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '精确失效传播仅适用于 v2 蓝图。' } };
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    const impact = applyDownstreamInvalidation(bp, { changedSliceId: sliceId, changedContractId: contractId, reason, now });
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, impact } };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'INVALIDATE_FAILED', message: '失效传播执行失败。' };
  refreshBlueprintExperience(res.blueprint, {dataDir, now});
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint), blueprint: res.blueprint };
}

/** 旧工程只读预演与安全点迁移。只重建有原始证据的切片，永不通过手填终态补签。 */
export function migrateBlueprint({ workspaceRoot = '', blueprintPath = '', conversationId = '', dataDir, appDataDir,
  dryRun = false, mapping = {}, now = Date.now() } = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) return { ok: false, code: 'BLUEPRINT_NOT_FOUND' };
  const unsafe = message => ({ ok: false, code: 'UNSAFE_MIGRATION_POINT', message });
  const res = withPlanFileLock(targetPath, (write, old) => {
    let raw;
    try { raw = JSON.parse(old); } catch { return { ok: false, code: 'BLUEPRINT_CORRUPTED' }; }
    const before = sanitizeBlueprint(raw);
    if (!before || (before.version === 3 && before.acceptanceVersion !== 1)) return { ok: false, code: 'UNSUPPORTED_VERSION' };
    if (before.kind !== 'engineering') return { ok: false, code: 'NOT_ENGINEERING' };
    if (before.version === 3) return requiresMigration(before) ? migrationRequired() : { ok: true, alreadyCurrent: true, blueprint: before };
    if (!isSafeConversationId(conversationId) || (before.activeConversationId && conversationId !== before.activeConversationId) ||
        !before.workspaceRoot || (workspaceRoot && relative(resolve(workspaceRoot), resolve(before.workspaceRoot)))) return ownerError();
    if (before.approvalHash && before.approvalHash !== computeBlueprintHash(before)) return { ok: false, code: 'APPROVAL_MISMATCH', message: '旧图批准版本与当前定义不一致' };
    const archived = ['completed', 'abandoned'].includes(before.status);
    if (archived && !dryRun) return unsafe('已结束工程只允许预演，不重写历史；复验时另建工程并关联原始证据。');
    const relay = readRelayState(getWorkspaceRelayStatePath(before.workspaceRoot));
    if (relay?.pendingHandoff || (relay?.enabled && relay.activeConversationId !== conversationId)) return unsafe('接力投递未决或根会话不一致');
    const allSlices = p => p.stages.build.waves.flatMap(w => w.slices);
    if (before.phases.flatMap(allSlices).some(s => s.status === 'in_progress') ||
        before.runtime?.attempts.some(a => ['reserved','confirmed','unconfirmed_timeout'].includes(a.status)) ||
        Object.keys(before.runtime?.activeResources || {}).length) return unsafe('存在在途切片、资源或待核实租约');
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
    const anchor = family.find(r => r.conversationId === conversationId);
    if (!dryRun && (!anchor || anchor.parentConversationId || !anchor.workspaceUris?.some(uri => !relative(fileURLToPath(uri), before.workspaceRoot)))) {
      return unsafe('宿主根身份和工作区不可核实，仅可预演');
    }
    const members = family.filter(r => r.conversationId !== conversationId && !isSwarmSystemRoleName(r.agentName));
    if (members.some(r => !r.killed && (r.isRunning || r.notFullyIdle))) return unsafe('仍有在途成员');
    const bp = structuredClone(before);
    const inferredDepsCount = before.version === 1 ? expandLegacyDependencies(bp) : 0;
    const previous = bp.runtime || sanitizeRuntime({});
    const owners = new Set(before.phases.flatMap(allSlices).map(s => s.owner));
    const channels = new Set();
    for (const member of members) {
      if (member.parentConversationId !== conversationId) continue;
      if (owners.has(member.agentName)) channels.add('swarm');
      if (member.agentName === 'self' && owners.has(member.subagentDescriptor?.role)) channels.add('subagent');
    }
    const mode = before.orchestration || mapping.orchestration || (channels.size > 1 ? 'hybrid' : [...channels][0]);
    const issues = [];
    if (!mode) issues.push('旧工程无法唯一推断派工模式，请提供 orchestration');
    Object.assign(bp, { version: BLUEPRINT_VERSION, acceptanceVersion: 1, activeConversationId: conversationId,
      orchestration: mode, routingReason: before.routingReason || '旧工程安全点接管', paused: Boolean(before.paused),
      requirements: mapping.requirements || [], migratedFromVersion: before.version, status: 'needs_confirmation',
      approvalHash: '', updatedAt: now, runtime: sanitizeRuntime({ ...previous, coordinatorWriteLocked: true,
        contracts: {}, sliceEvidence: {}, phaseEvidence: {} }) });
    const pending = [], recovered = [];
    for (const phase of bp.phases) {
      const source = before.phases.find(p => p.id === phase.id);
      if (Object.hasOwn(mapping.regressionCommands || {}, phase.id)) phase.stages.land.regressionCmd = String(mapping.regressionCommands[phase.id]);
      for (const slice of allSlices(phase)) {
        if (Object.hasOwn(mapping.sliceCommands || {}, slice.id)) slice.verifyCmd = String(mapping.sliceCommands[slice.id]);
        if (['pending', 'blocked'].includes(slice.status)) continue;
        const original = allSlices(source).find(s => s.id === slice.id);
        const proof = original.verifyCmd === slice.verifyCmd && before.version === 2 && before.orchestration && original.status === 'accepted' && before.approvalHash &&
          !previous.sliceEvidence[slice.id]?.invalidated && checkSliceDelivery(before, source, original, 'accept', {dataDir, appDataDir, match: matchPathToScopes, now});
        slice.status = 'in_review';
        const prior = previous.sliceEvidence[slice.id];
        bp.runtime.sliceEvidence[slice.id] = { repairAuthorized: prior?.repairAuthorized || [], repairs: prior?.repairs || 0,
          reviewStatus: 'pending_migration_verification', generation: previous.generation };
        if (proof?.ok && prior?.outputDigest === proof.scopedDigest) {
          recovered.push(slice.id);
          bp.runtime.sliceEvidence[slice.id].reviewStatus = 'migration_replay';
        } else pending.push(slice.id);
      }
      delete phase.checkpoint;
      delete phase.stages.freeze.versionDigest;
      phase.stages.review.cleanZero = false;
      phase.stages.verify.evidence = '';
      phase.status = allSlices(phase).some(s => s.status !== 'pending') ? 'in_progress' : 'pending';
      for (const gate of BLUEPRINT_STAGES) phase.stages[gate].status = 'pending';
    }
    const proposal = sanitizeBlueprint(bp);
    const validation = validateBlueprint(proposal);
    issues.push(...validation.errors);
    const summary = { blueprintPath: targetPath, dryRun, archived, inferredDepsCount, pending, recovered,
      legacyUnverifiedCount: pending.length, issues, validation, blueprint: proposal };
    if (dryRun) return { ...summary, ok: true, migrated: false };
    if (issues.length) return { ...summary, ok: false, code: 'MIGRATION_VALIDATION_FAILED', message: issues[0] };
    const backupDir = join(getPluginDataDir(dataDir), 'blueprint-backups');
    const backupPath = join(backupDir, safeSignalIdentifier(before.id) + '-v' + before.version + '-' + randomUUID() + '.json');
    try {
      mkdirSync(backupDir, { recursive: true });
      atomicWriteFileSync(backupPath, old);
    } catch { return { ok: false, code: 'BACKUP_FAILED', message: '无法备份，未覆盖原图' }; }
    proposal.migratedBackupRef = backupPath.replaceAll('\\','/');
    proposal.confirmationReasons = ['请核对迁移后的依赖、派工模式和验收要求，未核实的历史结论不可放行', ...validation.confirmationReasons];
    write(proposal);
    return { ...summary, ok: true, migrated: true, backupPath };
  });
  if (res.migrated) {
    bindBlueprintConversation(conversationId, res.blueprint.workspaceRoot, {blueprintPath:targetPath,dataDir,now});
    res.boardPath = syncExecutionBoardFile(res.blueprint);
  }
  return res;
}

export function setBlueprintPaused({ workspaceRoot, blueprintPath, conversationId, paused, dataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!path || !existsSync(path)) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || !conversationId || bp.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) ||
        !['ready', 'executing'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) return null;
    if (bp.paused && !paused && bp.runtime) bp.runtime.resumedAt = now;
    bp.paused = paused === true;
    bp.updatedAt = now;
    return { blueprint: bp };
  }, { allowPause: true });
  if (!result.updated) return ownerError();
  return { ok: true, paused: result.blueprint.paused, boardPath: syncExecutionBoardFile(result.blueprint) };
}

/** 人工批准蓝图，未接受的降级不能自动解锁。 */
export function approveBlueprint({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  acceptDegradation = true,
  dataDir, appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }

  const res = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    if (cur.orchestration && (cur.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && cur.status !== 'needs_confirmation') return { blueprint: null, meta: { ok: false, code: 'NOT_WAITING' } };
    cur.confirmationReasons = [];
    cur.openQuestions = [];
    if (acceptDegradation && cur.envCheck.gaps.length) {
      cur.envCheck.userAcceptedDegradation = true;
    }
    const validation = validateBlueprint(cur);
    if (!validation.ok) {
      return { blueprint: null, meta: { ok: false, code: 'VALIDATION_FAILED', validation, blueprintPath: targetPath } };
    }
    if (cur.orchestration && validation.needsConfirmation) {
      return { blueprint: null, meta: { ok: false, code: 'NEEDS_CONFIRMATION', validation } };
    }
    cur.status = 'ready';
    cur.approvalHash = computeBlueprintHash(cur);
    if (cur.migratedFromVersion) {
      const backupDir = resolve(getPluginDataDir(dataDir), 'blueprint-backups');
      if (!cur.migratedBackupRef || relative(backupDir, dirname(resolve(cur.migratedBackupRef)))) return {meta:migrationRequired()};
      const before = readBlueprint(cur.migratedBackupRef);
      if (!before || before.id !== cur.id || before.createdAt !== cur.createdAt || before.version !== cur.migratedFromVersion ||
          relative(cur.workspaceRoot, before.workspaceRoot) || (before.approvalHash && before.approvalHash !== computeBlueprintHash(before))) return {meta:migrationRequired()};
      for (const phase of cur.phases) {
        const opts = { dataDir, appDataDir, now, match:matchPathToScopes };
        if (before.version === 2 && before.approvalHash) transferBlueprintBaseline(cur,phase,before.approvalHash,opts);
        const slices = phase.stages.build.waves.flatMap(w => w.slices);
        for (const slice of slices) {
          const ev = cur.runtime.sliceEvidence[slice.id];
          if (ev?.reviewStatus !== 'migration_replay') continue;
          const proof = recoverMigratedSlice(before,cur,phase,slice,opts);
          if (!proof) { ev.reviewStatus = 'pending_migration_verification'; continue; }
          Object.assign(ev,{ verifyCmd:slice.verifyCmd, outputDigest:proof.scopedDigest, receiptRef:proof.receiptRef,
            verifyAt:before.runtime.sliceEvidence[slice.id].verifyAt, verifyPassed:true, reviewStatus:'passed', authors:proof.authors,
            repairers:proof.repairers, reviewers:proof.reviewers, independenceLevel:proof.independenceLevel });
          slice.status = 'accepted';
          for (const key of slice.producesContracts) cur.runtime.contracts[key] = {status:'frozen', producerSliceId:slice.id,
            versionDigest:proof.scopedDigest, files:slice.writeScopes, generation:cur.runtime.generation, checkedAt:now, frozenAt:now};
        }
        if (slices.length && slices.every(s => hasAcceptedSlice(cur,s))) phase.stages.build.status = 'completed';
      }
    }
    if (conversationId) cur.activeConversationId = conversationId;
    cur.updatedAt = now;
    if (!recordDragonApproval(cur, { dataDir })) {
      return { meta: { ok: false, code: 'DRAGON_APPROVAL_UNAVAILABLE', message: '请核对工作区外的授权记录目录。' } };
    }
    return { blueprint: cur, meta: { ok: true } };
  });

  if (!res.updated) {
    return res.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = res.blueprint;
  if (conversationId) {
    bindBlueprintConversation(conversationId, saved.workspaceRoot, { blueprintPath: targetPath, dataDir, now });
  }
  if (isV2Blueprint(saved) && saved.orchestration && saved.status === 'ready' && existsSync(join(saved.workspaceRoot, '.git'))) {
    for (const p of saved.phases) {
      captureBlueprintBaseline(saved, p, { dataDir, now });
    }
  }
  const boardPath = syncExecutionBoardFile(saved);
  return { ok: true, blueprintPath: targetPath, boardPath, blueprint: saved };
}

/**
 * 推进指定 Phase 的某一段（freeze / build / review / verify / land）或单个切片状态
 * - 若推进 land 为 completed 且已联动 relay，自动调用 markRelayStageCompleted 并返回换棒评估结果
 * - 若全部 Phase 均已闭环，同步调用 stopRelayChain 结束接力链，防止旧接力态污染后续新任务
 */
export function advanceBlueprintStage({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  stage = '',
  sliceId = '',
  status = 'completed',
  summary = '',
  evidence = '',
  commitHash = '',
  rounds,
  cleanZero,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }

  const cleanStage = String(stage || '').trim().toLowerCase();
  if (!sliceId && !BLUEPRINT_STAGES.includes(cleanStage)) {
    return { ok:false, code:'INVALID_STAGE', message:'无效的阶段门：' + redactCredentialText(cleanStage) };
  }

  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    const v2 = isV2Blueprint(cur);
    const nextStatus = sliceId ? sanitizeSliceStatus(status, cur.version || 1, 'completed') : sanitizeStageStatus(status, 'completed');

    if (cur.orchestration && (cur.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.status === 'draft' || cur.status === 'needs_confirmation' || cur.status === 'abandoned') {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'BLUEPRINT_NOT_EXECUTABLE',
          message: `蓝图当前处于 ${cur.status} 状态，请先通过校验/确认（approve）后再推进阶段`
        }
      };
    }

    if (cur.orchestration && (cur.paused || cur.status === 'completed' || cur.approvalHash !== computeBlueprintHash(cur) || !validateBlueprint(cur).ok)) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '暂停、已结束或审批指纹不符。' } };
    }
    // v2 支持跨阶段按 sliceId 全图定位所属阶段，不再局限于单个 activePhase
    let foundSliceMeta = null;
    if (sliceId && v2) {
      foundSliceMeta = findBlueprintSlice(cur, sliceId);
      if (!foundSliceMeta) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `全图未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }
      if (phaseId && foundSliceMeta.phase.id !== safeSignalIdentifier(phaseId)) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `阶段 ${safeSignalIdentifier(phaseId)} 中未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }
    }

    const targetPhase = foundSliceMeta
      ? foundSliceMeta.phase
      : (phaseId
          ? cur.phases.find((p) => p.id === safeSignalIdentifier(phaseId))
          : getActiveBlueprintPhase(cur));
    if (!targetPhase) {
      return { blueprint: null, meta: { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safeSignalIdentifier(phaseId)}"` } };
    }

    if (cur.orchestration) {
      if (sliceId && nextStatus === 'in_review' && foundSliceMeta?.slice.status === 'accepted') {
        applyDownstreamInvalidation(cur, { changedSliceId:sliceId, reason:'已验收切片重新交回', now });
      }
      if (!sliceId && ['build','review','verify','land'].includes(cleanStage) &&
          (nextStatus === 'completed' || cleanStage !== 'build')) {
        const missing = targetPhase.stages.build.waves.flatMap(w => w.slices).filter(s => !hasAcceptedSlice(cur, s));
        if (missing.length) return { blueprint:null, meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'未核实切片：' + missing.map(s=>s.id).join('、')} };
        const current = verifyStoredDelivery(cur, { dataDir, now, match: matchPathToScopes, phaseId: targetPhase.id });
        if (!current.ok) return { blueprint:null, meta:current };
      }
      if (v2) {
        if (nextStatus === 'skipped') {
          return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: '编排蓝图不可跳过必经门禁或切片' } };
        }
        if (!sliceId) {
          const index = BLUEPRINT_STAGES.indexOf(cleanStage);
          const unmet = BLUEPRINT_STAGES.slice(0, index).filter(key => {
            const st = targetPhase.stages[key].status;
            return st !== 'completed';
          });
          if (unmet.length) {
            return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: `阶段 ${targetPhase.id} 不可跳过前置门：${unmet.join('、')}` } };
          }
        }
      } else {
        const index = BLUEPRINT_STAGES.indexOf(sliceId ? 'build' : cleanStage);
        const unmet = BLUEPRINT_STAGES.slice(0, index).filter(key => targetPhase.stages[key].status !== 'completed');
        if (targetPhase !== getActiveBlueprintPhase(cur) || unmet.length || nextStatus === 'skipped') {
          return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: '不可跳过当前阶段或前置门：' + unmet.join('、') } };
        }
      }
    }
    if (cur.orchestration && sliceId && nextStatus === 'pending') {
      return { blueprint: null, meta: { ok: false, code: 'RECONCILE_REQUIRED', message: '不能直接解除预占，先核实成员并走 reassign 或 confirm 交接。' } };
    }
    if (cur.orchestration && !sliceId && cleanStage === 'freeze' && nextStatus === 'completed' &&
        !captureBlueprintBaseline(cur, targetPhase, { dataDir, now })) {
      return { blueprint: null, meta: { ok: false, code: 'BASELINE_UNAVAILABLE', message: '无法冻结工作树基线，禁止把未知变更归给新成员。' } };
    }
    if (cur.orchestration && !sliceId && ['review', 'verify', 'land'].includes(cleanStage)) {
      const startReview = cleanStage === 'review' && nextStatus === 'in_progress';
      if (startReview || nextStatus === 'completed') {
        const proof = checkBlueprintDelivery(cur, targetPhase, startReview ? 'checkpoint' : cleanStage,
          { dataDir, appDataDir, now, match: matchPathToScopes });
        if (!proof.ok) return { blueprint: null, meta: proof };
        if (!startReview) {
          targetPhase.checkpoint.authors = proof.authors;
          targetPhase.checkpoint.reviewers = proof.reviewers;
          if (cleanStage === 'review') {
            rounds = targetPhase.checkpoint.repairs + 1;
            cleanZero = true;
          }
          if (v2) {
            if (!cur.runtime) cur.runtime = sanitizeRuntime({});
            cur.runtime.phaseEvidence[targetPhase.id] = {
              ...(cur.runtime.phaseEvidence[targetPhase.id] || {}),
              digest: targetPhase.checkpoint.digest,
              verifiedAt: now,
              authors: proof.authors,
              reviewers: proof.reviewers,
              finalAudited: Boolean(proof.finalRequired),
              visualVerified: Boolean(targetPhase.stages.verify.visualCheck && cleanStage !== 'review'),
              regressionPassed: cleanStage !== 'review',
              invalidated: false, landed: cleanStage === 'land', receiptRef: proof.receiptRef || '', checks: proof.checks || [],
              generation: cur.runtime.generation || 1
            };
          }
        }
      }
    }
    if (cur.status === 'ready') {
      cur.status = 'executing';
    }
    if (targetPhase.status === 'pending') {
      targetPhase.status = 'in_progress';
    }

    if (sliceId) {
      let foundSlice = foundSliceMeta?.slice || null;
      if (!foundSlice) {
        for (const w of targetPhase.stages.build.waves) {
          const hit = w.slices.find((s) => s.id === safeSignalIdentifier(sliceId));
          if (hit) {
            foundSlice = hit;
            break;
          }
        }
      }
      if (!foundSlice) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `阶段 ${targetPhase.id} 中未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }

      if (v2) {
        if (!cur.runtime) cur.runtime = sanitizeRuntime({});
        if (foundSlice.executor && (!['in_review', 'accepted'].includes(nextStatus) ||
            foundSlice.status !== 'in_review' || !cur.runtime.attempts.some(a =>
              a.executor === 'catdragon' && a.sliceId === foundSlice.id && a.status === 'handed_back' && a.deliveryRef))) {
          return { meta: { ok: false, code: 'DRAGON_PROOF_REQUIRED', message: '外部实施须先经猫猫骑龙批准交回。' } };
        }
        if (cur.orchestration && nextStatus === 'accepted' && foundSlice.status !== 'in_review') {
          return { blueprint:null, meta:{ok:false,code:'SLICE_REVIEW_REQUIRED',message:'请先交回切片并建立当前版本审查快照'} };
        }
        if (cur.orchestration && nextStatus === 'completed') {
          return {
            blueprint: null,
            meta: {
              ok: false,
              code: 'SLICE_REVIEW_REQUIRED',
              message: 'v2 编排切片交回写权请使用 --status in_review，通过独立复核与机检验收后再使用 --status accepted。'
            }
          };
        }
        // in_review（交回写权，进入独立审改）
        if (nextStatus === 'in_review') {
          let snapDigest = '';
          if (cur.orchestration) {
            const cp = checkSliceDelivery(cur, targetPhase, foundSlice, 'checkpoint', { dataDir, appDataDir, match: matchPathToScopes, now });
            if (!cp.ok) return { blueprint: null, meta: cp };
            snapDigest = cp.scopedDigest;
            cur.runtime.sliceEvidence[foundSlice.id] = {
              ...(cur.runtime.sliceEvidence[foundSlice.id] || {}),
              outputDigest: cp.scopedDigest,
              verifyCmd: foundSlice.verifyCmd,
              reviewStatus: 'in_review', verifyPassed: false, receiptRef: '', reviewers: [],
              repairs: cp.checkpoint?.repairs || 0,
              generation: cur.runtime.generation || 1,
              invalidated: false
            };
          }
          // 释放本切片的活跃可写租约与资源锁
          for (const att of cur.runtime.attempts) {
            if (att.sliceId === foundSlice.id && ['reserved', 'confirmed'].includes(att.status) && ['implement', 'freeze', 'repair'].includes(att.mode)) {
              att.status = 'handed_back';
              att.endedAt = now;
              if (snapDigest) att.snapshotAfter = snapDigest;
            }
          }
          if (cur.runtime.activeResources) {
            for (const [resKey, holder] of Object.entries(cur.runtime.activeResources)) {
              if (holder?.holderId === foundSlice.id) {
                delete cur.runtime.activeResources[resKey];
              }
            }
          }
          foundSlice.status = 'in_review';
        } else if (nextStatus === 'accepted') {
          // accepted（切片独立审查与验收通过，释放下游依赖及契约）
          const proof = checkSliceDelivery(cur, targetPhase, foundSlice, 'accept', { dataDir, appDataDir, match: matchPathToScopes, now });
          if (!proof.ok) return { blueprint: null, meta: proof };
          const outDigest = proof.scopedDigest;

          // 释放任何尚未关闭的尝试与本切片持有的资源锁
          for (const att of cur.runtime.attempts) {
            if (att.sliceId === foundSlice.id && ['reserved', 'confirmed'].includes(att.status)) {
              att.status = 'handed_back';
              att.endedAt = now;
              if (!att.snapshotAfter) att.snapshotAfter = outDigest;
            }
          }
          if (cur.runtime.activeResources) {
            for (const [resKey, holder] of Object.entries(cur.runtime.activeResources)) {
              if (holder?.holderId === foundSlice.id) {
                delete cur.runtime.activeResources[resKey];
              }
            }
          }
          const prevEv = cur.runtime.sliceEvidence[foundSlice.id] || {};
          cur.runtime.sliceEvidence[foundSlice.id] = {
            ...prevEv,
            outputDigest: outDigest,
            verifyCmd: foundSlice.verifyCmd,
            verifyPassed: true,
            verifyAt: now,
            reviewStatus: 'passed',
            reviewRound: (Number(prevEv.reviewRound) || 0) + 1,
            // proof 已包含全部在册作者和返修者，审查身份只绑定本次快照。
            authors: proof.authors,
            repairers: proof.repairers,
            reviewers: proof.reviewers,
            boardHistoryRead: Boolean(proof?.boardHistoryRead),
            independenceLevel: proof.independenceLevel, receiptRef: proof.receiptRef,
            generation: cur.runtime.generation || 1,
            invalidated: false
          };
          foundSlice.status = 'accepted';

          // 若该切片生产契约，冻结对应契约并按需完成阶段 freeze 门
          for (const cid of (foundSlice.producesContracts || [])) {
            const prevContract = cur.runtime.contracts[cid];
            const contractChanged = Boolean(prevContract?.versionDigest && prevContract.versionDigest !== outDigest);
            cur.runtime.contracts[cid] = {
              status: 'frozen',
              producerSliceId: foundSlice.id,
              versionDigest: outDigest,
              frozenAt: now,
              checkedAt: now,
              files: [...foundSlice.writeScopes],
              generation: cur.runtime.generation || 1
            };
            if (contractChanged) {
              applyDownstreamInvalidation(cur, { changedContractId: cid, reason: `契约 ${cid} 产出了新版本，需复核受影响下游`, now });
              cur.runtime.contracts[cid].status = 'frozen';
              delete cur.runtime.contracts[cid].invalidated;
            }
          }
          if (foundSlice.kind === 'freeze') {
            const phaseFreezeSlices = targetPhase.stages.build.waves.flatMap(w => w.slices).filter(s => s.kind === 'freeze');
            if (phaseFreezeSlices.length > 0 && phaseFreezeSlices.every(s => s.status === 'accepted')) {
              targetPhase.stages.freeze.status = 'completed';
              targetPhase.stages.freeze.versionDigest = outDigest;
              targetPhase.stages.freeze.checkedAt = now;
              if (cur.orchestration && existsSync(join(cur.workspaceRoot, '.git'))) {
                captureBlueprintBaseline(cur, targetPhase, { dataDir, now });
              }
            }
          }
        } else {
          const wasAccepted = foundSlice.status === 'accepted' || foundSlice.status === 'in_review';
          if (cur.orchestration && wasAccepted && nextStatus === 'in_progress') {
            return {
              blueprint: null,
              meta: {
                ok: false,
                code: 'REPAIR_GRANT_REQUIRED',
                message: `编排切片 ${foundSlice.id} 已处于 ${foundSlice.status}，重新修改必须通过 grant-repair 授予受控修复权并登记不可自证名单。`
              }
            };
          }
          foundSlice.status = nextStatus;
          if (nextStatus === 'blocked' && summary) foundSlice.blockedReason = redactCredentialText(summary).slice(0, 240);
          if (wasAccepted && (nextStatus === 'in_progress' || nextStatus === 'blocked')) {
            applyDownstreamInvalidation(cur, { changedSliceId: foundSlice.id, reason: `切片 ${foundSlice.id} 状态变更为 ${nextStatus}`, now });
          }
        }

        const allSlices = targetPhase.stages.build.waves.flatMap((w) => w.slices);
        if (allSlices.length > 0 && allSlices.every(s => hasAcceptedSlice(cur, s))) {
          targetPhase.stages.build.status = 'completed';
          const hasFreezeItems = (targetPhase.stages.freeze?.sharedFiles?.length || 0) > 0 ||
            (targetPhase.stages.freeze?.contracts?.length || 0) > 0 ||
            allSlices.some(s => s.kind === 'freeze');
          if (targetPhase.stages.freeze.status === 'pending' && !hasFreezeItems) {
            targetPhase.stages.freeze.status = 'completed';
            targetPhase.stages.freeze.checkedAt = now;
          }
        } else {
          targetPhase.stages.build.status = allSlices.some((s) => s.status !== 'pending') ? 'in_progress' : 'pending';
        }
      } else {
        foundSlice.status = nextStatus;
        const allSlices = targetPhase.stages.build.waves.flatMap((w) => w.slices);
        if (allSlices.length > 0 && allSlices.every((s) => s.status === 'completed' || s.status === 'skipped')) {
          targetPhase.stages.build.status = 'completed';
        } else {
          targetPhase.stages.build.status = allSlices.some((s) => s.status !== 'pending') ? 'in_progress' : 'pending';
        }
      }
    } else {
      const stObj = targetPhase.stages[cleanStage];
      stObj.status = nextStatus;
      if (cleanStage === 'freeze') {
        if (summary) stObj.note = summary;
        if (v2 && nextStatus === 'completed') {
          if (!cur.runtime) cur.runtime = sanitizeRuntime({});
          const snap = cur.workspaceRoot && existsSync(join(cur.workspaceRoot, '.git'))
            ? (stObj.sharedFiles.length > 0
                ? captureScopedBlueprintSnapshot(cur.workspaceRoot, { scopes: stObj.sharedFiles, approvalHash: cur.approvalHash || '', match: matchPathToScopes })
                : captureBlueprintSnapshot(cur.workspaceRoot))
            : null;
          if (cur.orchestration && !snap?.ok) return {meta:{ok:false,code:'BASELINE_UNAVAILABLE',message:'无法核实当前契约快照'}};
          const freezeDigest = snap?.ok ? (snap.scopedDigest || snap.digest) : `freeze-${targetPhase.id}-${now}`;
          stObj.versionDigest = freezeDigest;
          stObj.checkedAt = now;
          if (!cur.runtime.baseline && snap?.ok) {
            cur.runtime.baseline = {
              frozenAt: now,
              digest: snap.digest,
              capturedByRoot: cur.activeConversationId,
              preExistingDirtyCount: (snap.files || []).length
            };
          }
          for (const cid of (stObj.contracts || [])) {
            const existing = cur.runtime.contracts[cid];
            if (!existing || !existing.producerSliceId) {
              cur.runtime.contracts[cid] = {
                status: 'frozen',
                producerSliceId: '',
                versionDigest: freezeDigest,
                frozenAt: now,
                checkedAt: now,
                files: [...(stObj.sharedFiles || [])],
                generation: cur.runtime.generation || 1
              };
            }
          }
        }
      }
      if (cleanStage === 'build' && summary) stObj.summary = summary;
      if (cleanStage === 'review') {
        if (summary) stObj.note = summary;
        if (Number.isFinite(Number(rounds))) stObj.rounds = Math.max(0, Math.floor(Number(rounds)));
        if (typeof cleanZero === 'boolean') stObj.cleanZero = cleanZero;
        if (nextStatus === 'completed' && cleanZero === undefined) stObj.cleanZero = true;
      }
      if (cleanStage === 'verify') {
        if (evidence || summary) stObj.evidence = evidence || summary;
      }
      if (cleanStage === 'land') {
        if (summary) stObj.summary = summary;
        if (commitHash) {
          stObj.commitHash = commitHash;
          targetPhase.baselineCommit = commitHash;
        }
        if (nextStatus === 'completed') {
          targetPhase.status = 'completed';
          if (summary) targetPhase.summary = summary;
          if (!v2) {
            const nextPending = cur.phases.find((p) => p.status === 'pending');
            if (nextPending) {
              nextPending.status = 'in_progress';
            }
          }
          if (cur.phases.every((p) => p.status === 'completed' || p.status === 'skipped')) {
            if (cur.kind === 'engineering') {
              for (const prior of cur.phases) {
                if (!hasLandedPhase(cur, prior)) return {blueprint:null,meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'未完成阶段验收：' + prior.id}};
                if (prior === targetPhase) continue;
                const verified = checkBlueprintDelivery(cur, prior, 'land', { dataDir, appDataDir, now, match: matchPathToScopes });
                if (!verified.ok) return { blueprint:null, meta:verified };
              }
            }
            cur.status = 'completed';
            if (v2 && cur.runtime) cur.runtime.coordinatorWriteLocked = false;
          }
        }
      }
    }

    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, targetPhaseId: targetPhase.id, nextStatus } };
  });

  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }

  const saved = rmw.blueprint;
  if (sliceId || cleanStage === 'land' || cleanStage === 'freeze') refreshBlueprintExperience(saved, {dataDir, now});
  const targetPhase = saved.phases.find((p) => p.id === rmw.meta?.targetPhaseId) || getActiveBlueprintPhase(saved);
  if (!sliceId && cleanStage === 'verify' && targetPhase?.stages.verify.mode === 'degraded') {
    try {
      const event = blueprintDegradeEvent(saved, targetPhase, {
        workspaceHash: workspaceHash(saved.workspaceRoot || workspaceRoot, { requireExists: false }),
        conversationId, ts: now
      });
      if (event) appendEvent(event, { dataDir });
    } catch {
      // 阶段已经提交。记录不可用时不阻断收口，采集器还可从工作区蓝图补采。
    }
  }
  const boardPath = syncExecutionBoardFile(saved);

  // 联动推进 .tiangong/relay-state.json（仅当完成某 Phase 的 land 段且已联动时）
  let relaySync = null;
  if (!sliceId && cleanStage === 'land' && rmw.meta?.nextStatus === 'completed' && saved.relay.linked) {
    const effectiveConvId = conversationId || saved.activeConversationId || '';
    try {
      markRelayStageCompleted({
        workspaceRoot: saved.workspaceRoot,
        stageId: targetPhase.id,
        baselineCommit: commitHash || targetPhase.baselineCommit || '',
        summary: summary || targetPhase.summary || '',
        conversationId: effectiveConvId,
        syncBlueprint: false,
        dataDir,
        now
      });
      if (saved.status === 'completed') {
        stopRelayChain({
          workspaceRoot: saved.workspaceRoot,
          conversationId: effectiveConvId,
          hardStop: false,
          reason: 'blueprint_completed',
          dataDir,
          now
        });
        relaySync = {
          synced: true,
          relayClosed: true,
          shouldRelay: false,
          reasons: [],
          blockedBy: 'no_remaining_stages',
          nextStage: null,
          metrics: null
        };
      } else {
        const readiness = evaluateRelayReadiness(effectiveConvId, {
          workspaceRoot: saved.workspaceRoot,
          dataDir,
          appDataDir,
          quotaSamplesPath,
          now
        });
        relaySync = {
          synced: true,
          relayClosed: false,
          shouldRelay: Boolean(readiness.shouldRelay),
          reasons: readiness.reasons || [],
          blockedBy: readiness.blockedBy || '',
          nextStage: readiness.targetStage || null,
          metrics: readiness.metrics || null
        };
      }
    } catch (err) {
      relaySync = { synced: false, error: redactCredentialText(err?.message || String(err)) };
    }
  }

  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    phase: targetPhase,
    blueprintStatus: saved.status,
    relaySync,
    blueprint: saved
  };
}

function buildScopeAuditOutput(phasesOrPhase, changedFiles) {
  const phaseList = Array.isArray(phasesOrPhase) ? phasesOrPhase : [phasesOrPhase];
  const declaredScopes = dedupeStrings(
    phaseList.flatMap((phase) => [
      ...(phase?.stages?.freeze?.sharedFiles || []),
      ...(phase?.stages?.build?.waves || []).flatMap((w) => (w.slices || []).flatMap((s) => s.writeScopes || []))
    ])
  );

  const filtered = changedFiles
    .map(normalizeScopePath)
    .filter((f) => f && !IGNORED_SCOPE_PREFIXES.some((ign) => f === ign || f.startsWith(`${ign}/`)));

  const inScope = [];
  const outOfScope = [];
  for (const file of filtered) {
    if (declaredScopes.length === 0 || matchPathToScopes(file, declaredScopes)) {
      inScope.push(redactCredentialText(file));
    } else {
      outOfScope.push(redactCredentialText(file));
    }
  }

  return {
    ok: true,
    phaseId: phaseList.length === 1 ? phaseList[0].id : phaseList.map((p) => p.id).join('+'),
    phaseIds: phaseList.map((p) => p.id),
    declaredScopes,
    totalChanged: filtered.length,
    inScope,
    outOfScope
  };
}

/**
 * 核对当前工作区实际改动文件与蓝图声明的 writeScopes + freeze.sharedFiles 偏差（同步版，支持跨阶段并行合集）
 */
export function checkBlueprintWorkspaceScope({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  baseCommit = '',
  dataDir,
  now = Date.now(),
  gitChangedFilesFn
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const bp = readBlueprint(targetPath);
  if (!bp) {
    return { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const safePhaseId = safeSignalIdentifier(phaseId);
  const phases = phaseId
    ? bp.phases.filter((p) => p.id === safePhaseId)
    : getActiveBlueprintPhases(bp);
  if (phases.length === 0) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  let changedFiles = [];
  if (typeof gitChangedFilesFn === 'function') {
    changedFiles = gitChangedFilesFn(bp.workspaceRoot, baseCommit);
  } else {
    changedFiles = readGitChangedFiles(bp.workspaceRoot, baseCommit);
  }

  return buildScopeAuditOutput(phases, changedFiles);
}

/**
 * 异步核对工作区改动范围（30s TTL 缓存，绝不阻塞 Sidecar 主事件循环，支持多阶段并行合集）
 */
export async function checkBlueprintWorkspaceScopeAsync({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  baseCommit = '',
  forceRefresh = false,
  dataDir,
  now = Date.now(),
  gitChangedFilesAsyncFn
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const bp = readBlueprint(targetPath);
  if (!bp) {
    return { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const safePhaseId = safeSignalIdentifier(phaseId);
  const phases = phaseId
    ? bp.phases.filter((p) => p.id === safePhaseId)
    : getActiveBlueprintPhases(bp);
  if (phases.length === 0) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  const effectiveBase = String(baseCommit || (phases.length === 1 ? phases[0].baselineCommit : '') || '').trim();
  const phaseKey = phases.map((p) => p.id).join('+');
  const cacheKey = `${targetPath}::${Number(bp.updatedAt || 0)}::${phaseKey}::${effectiveBase}`;
  if (!forceRefresh && typeof gitChangedFilesAsyncFn !== 'function') {
    const cached = scopeAuditCache.get(cacheKey);
    if (cached && now - cached.ts <= SCOPE_AUDIT_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const changedFiles = typeof gitChangedFilesAsyncFn === 'function'
    ? await gitChangedFilesAsyncFn(bp.workspaceRoot, effectiveBase)
    : await readGitChangedFilesAsync(bp.workspaceRoot, effectiveBase);

  const output = buildScopeAuditOutput(phases, changedFiles);
  if (typeof gitChangedFilesAsyncFn !== 'function') {
    if (scopeAuditCache.size >= SCOPE_AUDIT_CACHE_MAX) {
      const oldestKey = scopeAuditCache.keys().next().value;
      if (oldestKey !== undefined) scopeAuditCache.delete(oldestKey);
    }
    scopeAuditCache.set(cacheKey, { ts: now, value: output });
  }
  return output;
}

function isSafeGitRev(rev) {
  const s = String(rev || '').trim();
  return Boolean(s && !s.startsWith('-') && /^[A-Za-z0-9._~^/@{}-]+$/.test(s));
}

function parsePorcelainStatusIntoSet(stOut, filesSet) {
  let needsClaudeExpand = false;
  for (const line of String(stOut || '').split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    let pathPart = trimmed.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      pathPart = pathPart.split(' -> ').pop().trim();
    }
    pathPart = pathPart.replace(/^"(.*)"$/, '$1');
    const normalized = pathPart.replace(/\\/g, '/');
    if (normalized === REPO_TIANGONG_DIRNAME || normalized === `${REPO_TIANGONG_DIRNAME}/`) {
      needsClaudeExpand = true;
    } else if (pathPart) {
      filesSet.add(pathPart);
    }
  }
  return needsClaudeExpand;
}

function readGitChangedFiles(workspaceRoot, baseCommit = '') {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const files = new Set();
  try {
    if (baseCommit && isSafeGitRev(baseCommit)) {
      const diffOut = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'diff', '--name-only', `${baseCommit.trim()}..HEAD`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024
      });
      for (const line of diffOut.split(/\r?\n/)) {
        if (line.trim()) files.add(line.trim());
      }
    }
    const stOut = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024
    });
    const needsClaudeExpand = parsePorcelainStatusIntoSet(stOut, files);
    if (needsClaudeExpand) {
      const claudeOut = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', REPO_TIANGONG_DIRNAME],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          maxBuffer: 4 * 1024 * 1024
        }
      );
      parsePorcelainStatusIntoSet(claudeOut, files);
    }
  } catch {
    return [...files];
  }
  return [...files];
}

async function readGitChangedFilesAsync(workspaceRoot, baseCommit = '') {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const files = new Set();
  try {
    if (baseCommit && isSafeGitRev(baseCommit)) {
      const { stdout: diffOut } = await execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'diff', '--name-only', `${baseCommit.trim()}..HEAD`],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }
      );
      for (const line of String(diffOut || '').split(/\r?\n/)) {
        if (line.trim()) files.add(line.trim());
      }
    }
    const { stdout: stOut } = await execFileAsync(
      'git',
      ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }
    );
    const needsClaudeExpand = parsePorcelainStatusIntoSet(stOut, files);
    if (needsClaudeExpand) {
      const { stdout: claudeOut } = await execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', REPO_TIANGONG_DIRNAME],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 }
      );
      parsePorcelainStatusIntoSet(claudeOut, files);
    }
  } catch {
    return [...files];
  }
  return [...files];
}

/**
 * 闭环或放弃蓝图（同步解绑并按需停止关联接力链）
 */
export function closeBlueprint({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  abandoned = false,
  reason = '',
  stopRelay = true,
  dataDir, appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    if (conversationId) clearBlueprintBinding(conversationId, { dataDir, now });
    return { ok: true, blueprintPath: targetPath, blueprint: null };
  }
  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    if (cur.orchestration && (cur.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && !abandoned && cur.status === 'completed') {
      const current = verifyStoredDelivery(cur, {dataDir,now,match:matchPathToScopes});
      if (!current.ok) return {blueprint:null,meta:current};
      if (cur.approvalHash !== computeBlueprintHash(cur) || cur.phases.some(p => !hasLandedPhase(cur,p))) {
        return { blueprint:null, meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'阶段已过期或未核实验收，不能关闭'} };
      }
      if (isV2Blueprint(cur)) {
        for (const phase of cur.phases) {
          const proof = checkBlueprintDelivery(cur, phase, 'land', { dataDir, appDataDir, now, match: matchPathToScopes });
          if (!proof.ok) return { blueprint: null, meta: proof };
        }
      } else {
        const proof = checkBlueprintDelivery(cur, getActiveBlueprintPhase(cur), 'land', { dataDir, appDataDir, now, match: matchPathToScopes });
        if (!proof.ok) return { blueprint: null, meta: proof };
      }
    }
    if (cur.orchestration && !abandoned && cur.status !== 'completed') {
      return { blueprint: null, meta: { ok: false, code: 'PENDING_ACCEPTANCE', message: '请通过 land 验收后关闭，不能以 close 代替验收。' } };
    }
    cur.status = abandoned ? 'abandoned' : 'completed';
    if (isV2Blueprint(cur) && cur.runtime) {
      cur.runtime.coordinatorWriteLocked = false;
    }
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  });
  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = rmw.blueprint;
  refreshBlueprintExperience(saved, {dataDir, now});
  const boardPath = syncExecutionBoardFile(saved);

  if (conversationId) clearBlueprintBinding(conversationId, { dataDir, now });
  if (stopRelay && saved.relay.linked) {
    try {
      stopRelayChain({
        workspaceRoot: saved.workspaceRoot,
        conversationId,
        hardStop: abandoned,
        reason,
        dataDir,
        now
      });
    } catch {
      // Fail-Open
    }
  }
  return { ok: true, blueprintPath: targetPath, boardPath, blueprint: saved };
}

/**
 * 在全蓝图中查找与某 worker 命名匹配的切片及同波/在途活跃切片写范围碰撞（支持跨阶段并行检查）
 */
export function findBlueprintSliceConflictsForAdd(bp, workerName = '', brief = '') {
  if (!bp || bp.kind !== 'engineering') return [];
  const cleanWorker = String(workerName || '').trim().toLowerCase();
  if (!cleanWorker) return [];

  if (isV2Blueprint(bp)) {
    const graph = collectBlueprintGraph(bp);
    const matchedEntry = graph.allSlices.find(({ slice }) => {
      const owner = String(slice.owner || '').trim().toLowerCase();
      const sid = String(slice.id || '').trim().toLowerCase();
      return owner === cleanWorker || sid === cleanWorker;
    });
    if (!matchedEntry) return [];
    const matched = matchedEntry.slice;
    const conflicts = [];
    for (const { slice: peer, waveId } of graph.allSlices) {
      if (peer.id === matched.id) continue;
      if (['accepted', 'completed', 'skipped'].includes(peer.status)) continue;
      if (peer.status !== 'in_progress' && waveId !== matchedEntry.waveId) continue;
      const hit = checkWriteScopesConflict(matched.writeScopes, peer.writeScopes);
      if (hit.length > 0) {
        conflicts.push({
          waveId,
          sliceId: matched.id,
          peerSliceId: peer.id,
          peerOwner: peer.owner || peer.id,
          overlaps: hit
        });
      }
    }
    return conflicts;
  }

  const phase = getActiveBlueprintPhase(bp);
  if (!phase) return [];
  const waves = phase.stages?.build?.waves || [];

  for (const wave of waves) {
    const slices = wave.slices || [];
    const matched = slices.find((s) => {
      const owner = String(s.owner || '').trim().toLowerCase();
      const sid = String(s.id || '').trim().toLowerCase();
      return Boolean(cleanWorker && (owner === cleanWorker || sid === cleanWorker));
    });
    if (!matched) continue;

    const conflicts = [];
    for (const peer of slices) {
      if (peer.id === matched.id) continue;
      if (peer.status === 'completed' || peer.status === 'skipped') continue;
      const hit = checkWriteScopesConflict(matched.writeScopes, peer.writeScopes);
      if (hit.length > 0) {
        conflicts.push({
          waveId: wave.id,
          sliceId: matched.id,
          peerSliceId: peer.id,
          peerOwner: peer.owner || peer.id,
          overlaps: hit
        });
      }
    }
    return conflicts;
  }

  // 若未按 owner 命中蓝图切片，但在 brief 中显式声明了属于某切片的所有权，不做误伤猜测
  void brief;
  return [];
}

/**
 * 检查未闭环的工程门禁（v2 覆盖全部未完结阶段，v1 兼容当前活跃阶段；供 Stop Hook 与 Fleet 视图复用）
 */
export function getIncompleteBlueprintGates(bp) {
  if (!bp || bp.kind !== 'engineering') return [];
  if (bp.status === 'completed' || bp.status === 'abandoned') return [];

  const targetPhases = isV2Blueprint(bp)
    ? bp.phases.filter((p) => p && p.status !== 'completed' && p.status !== 'skipped')
    : (() => {
        const active = bp.phases.filter((p) => p && p.status === 'in_progress');
        if (active.length > 0) return active;
        const p = getActiveBlueprintPhase(bp);
        return p && p.status !== 'completed' && p.status !== 'skipped' ? [p] : [];
      })();

  const missing = [];
  for (const phase of targetPhases) {
    const st = phase.stages;
    for (const key of BLUEPRINT_STAGES) {
      const status = st?.[key]?.status;
      if (status && status !== 'completed' && status !== 'skipped') {
        missing.push({ phaseId: phase.id, phaseTitle: phase.title, stage: key, status });
      }
    }
  }
  return missing;
}
