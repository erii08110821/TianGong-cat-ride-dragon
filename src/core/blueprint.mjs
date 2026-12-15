/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图核心引擎
 *
 * 职责边界：
 * 1. 单一事实源：维护工作区 .tiangong/swarm-blueprint.json（零第三方依赖、原子锁写入）
 * 2. 确定性体检：路径包含/重叠检测、DAG 环与悬空依赖检测、5 段（Freeze/Build/Review/Verify/Land）完整性校验
 * 3. 自动双轨决策：无歧义且实机环境就绪时体检全绿直接置 ready 自动开干；有分叉或环境缺口自动置 needs_confirmation
 * 4. 下游投影联动：自动渲染 .tiangong/execution-board.md；多 Phase 工程蓝图自动联动初始化/推进 .tiangong/relay-state.json
 */

import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanPlanRecord, readPlanJson, requirePlanTarget, withPlanFileLock } from './plan-file.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { captureBlueprintBaseline, checkBlueprintDelivery, confirmRetiredAuthor, transferBlueprintBaseline } from './blueprint-evidence.mjs';
import { blueprintDegradeEvent } from './blueprint-degrade.mjs';
import { appendEvent } from './events.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { readConversationSummaries } from './antigravity-db.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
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

const execFileAsync = promisify(execFile);
const SCOPE_AUDIT_CACHE_TTL_MS = 30000;
const SCOPE_AUDIT_CACHE_MAX = 64;
const scopeAuditCache = new Map();

export const BLUEPRINT_VERSION = 1;
export const BLUEPRINT_REL_PATH = REPO_REL.blueprint;
export const BLUEPRINT_STAGES = Object.freeze(['freeze', 'build', 'review', 'verify', 'land']);

const VALID_KINDS = new Set(['engineering', 'research']);
const VALID_BP_STATUS = new Set(['draft', 'needs_confirmation', 'ready', 'executing', 'completed', 'abandoned']);
const VALID_STAGE_STATUS = new Set(['pending', 'in_progress', 'completed', 'skipped']);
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

function sanitizeSlice(raw, waveIdx, sliceIdx) {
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
  const status = sanitizeStageStatus(raw.status, 'pending');
  return {
    id,
    title,
    owner,
    ...(raw.transfer && /^[a-f0-9]{64}$/.test(raw.transfer.retired) && /^[a-f0-9]{64}$/.test(raw.transfer.before) ? {
      transfer: { from: requirePlanTarget(String(raw.transfer.from)), retired: raw.transfer.retired,
        before: raw.transfer.before, reason: String(raw.transfer.reason || '').slice(0, 160) }
    } : {}),
    tier,
    workspaceMode,
    writeScopes,
    dependsOn,
    verifyCmd,
    status
  };
}

function sanitizeWave(raw, waveIdx) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `W${waveIdx + 1}`).trim();
  const title = String(raw.title || '').trim();
  const rawSlices = Array.isArray(raw.slices) ? raw.slices : [];
  const slices = rawSlices
    .map((s, sIdx) => sanitizeSlice(s, waveIdx, sIdx))
    .filter(Boolean);
  return { id, title, slices };
}

function sanitizePhase(raw, idx, kind) {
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
    note: String(fr.note || '').trim()
  };

  // Build (Waves -> Slices)
  const br = stagesRaw.build && typeof stagesRaw.build === 'object' ? stagesRaw.build : {};
  let waves = [];
  if (Array.isArray(br.waves) && br.waves.length > 0) {
    waves = br.waves.map((w, wIdx) => sanitizeWave(w, wIdx)).filter(Boolean);
  } else if (Array.isArray(raw.slices) && raw.slices.length > 0) {
    waves = [sanitizeWave({ id: 'W1', slices: raw.slices }, 0)];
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

export function sanitizeBlueprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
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
    ? raw.phases.map((p, idx) => sanitizePhase(p, idx, kind)).filter(Boolean)
    : [];

  return cleanPlanRecord({
    version: BLUEPRINT_VERSION,
    id: String(raw.id || '').trim() || `bp-${Date.now().toString(36)}`,
    kind,
    projectTitle: String(raw.projectTitle || '').trim(),
    workspaceRoot: String(raw.workspaceRoot || '').trim(),
    goal: String(raw.goal || '').trim(),
    nonGoals: dedupeStrings(raw.nonGoals),
    acceptanceCriteria: dedupeStrings(raw.acceptanceCriteria),
    charterFiles: dedupeStrings(raw.charterFiles),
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
    activeConversationId: String(raw.activeConversationId || '').trim(),
    createdAt: Number(raw.createdAt || 0) || 0,
    updatedAt: Number(raw.updatedAt || 0) || 0
  });
}

/**
 * 计算蓝图结构指纹（仅针对核心规划内容，不含推进状态，用于判定是否被实质改写）
 */
export function computeBlueprintHash(bp) {
  if (!bp || typeof bp !== 'object') return '';
  const canonical = {
    kind: bp.kind,
    ...(bp.orchestration ? {
      orchestration: bp.orchestration, routingReason: bp.routingReason,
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
      freeze: { sharedFiles: p.stages?.freeze?.sharedFiles || [], contracts: p.stages?.freeze?.contracts || [] },
      waves: (p.stages?.build?.waves || []).map((w) => ({
        id: w.id,
        slices: (w.slices || []).map((s) => ({
          id: s.id,
          owner: s.owner,
          ...(s.transfer ? { transfer: s.transfer } : {}),
          tier: s.tier,
          writeScopes: s.writeScopes,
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
export function validateBlueprint(rawBp) {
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

  if (!bp.goal) {
    errors.push('缺少顶层目标 goal');
  }
  if (bp.phases.length === 0) {
    errors.push('至少需要规划 1 个阶段（phases）');
  }

  if (bp.orchestration && (!['swarm', 'hybrid', 'subagent'].includes(bp.orchestration) || bp.kind !== 'engineering')) {
    errors.push('工程编排方式须为 swarm、hybrid 或 subagent');
  }
  const phaseIdSet = new Set();
  const allSlicesById = new Map();
  const phaseOrder = new Map(bp.phases.map((p, i) => [p.id, i]));

  for (const phase of bp.phases) {
    if (phaseIdSet.has(phase.id)) {
      errors.push(`存在重复的阶段 ID：${phase.id}`);
    }
    phaseIdSet.add(phase.id);

    const waves = phase.stages.build.waves || [];
    const phaseSliceWaveIndex = new Map();
    const scopeUsageBySlice = [];

    for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
      const wave = waves[wIdx];
      const slices = wave.slices || [];
      if (slices.length > MAX_RECOMMENDED_SLICES_PER_WAVE) {
        warnings.push(`阶段 ${phase.id} 波次 ${wave.id} 包含 ${slices.length} 个切片（建议单波 2–4 路、不超过 ${MAX_RECOMMENDED_SLICES_PER_WAVE} 路）`);
      }

      const owners = new Set();
      for (const slice of slices) {
        if (bp.orchestration) {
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
        phaseSliceWaveIndex.set(slice.id, wIdx);

        if (bp.kind === 'engineering') {
          if (slice.writeScopes.length === 0) {
            errors.push(`阶段 ${phase.id} 切片 ${slice.id} 缺少文件所有权 writeScopes`);
          }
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

      // 同波次任意两切片 writeScopes 碰撞检测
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

    // 检查跨切片反复修改同一文件却未在 Wave 0 冻结（给提示性警告）
    if (bp.kind === 'engineering') {
      const frozenScopes = phase.stages.freeze.sharedFiles || [];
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
      if (land.status !== 'skipped' && !land.regressionCmd) {
        errors.push(`阶段 ${phase.id} 的 land 段缺少全量回归验收命令（regressionCmd）`);
      }
    }
  }

  // 全蓝图 DAG 校验：悬空引用、同波次前后依赖、循环依赖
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
  return markStateKey(`${conversationId}::blueprintBinding`, {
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
    blueprintPath: String(rec.blueprintPath || '')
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
export function updateBlueprint(blueprintPath, updater) {
  let out = { updated: false, blueprint: null, meta: null };
  withPlanFileLock(blueprintPath, (write, old) => {
    const current = old ? sanitizeBlueprint(JSON.parse(old)) : null;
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

export function getActiveBlueprintPhase(bp) {
  if (!bp || !Array.isArray(bp.phases) || bp.phases.length === 0) return null;
  const inProgress = bp.phases.find((p) => p.status === 'in_progress');
  if (inProgress) return inProgress;
  const firstPending = bp.phases.find((p) => p.status === 'pending');
  return firstPending || bp.phases[bp.phases.length - 1];
}

// Hook 与 CLI 使用同一个宿主取证入口；普通未接管会话不运行 Git 或遍历成员。
export function inspectBlueprintDelivery(payload, ctx, stage) {
  const id = payload?.conversationId;
  if (!id || (payload.rootConversationId && id !== payload.rootConversationId) ||
      ctx.settings?.modules?.quotaGuard?.swarmWorkflow?.requireBlueprintGate === false) return null;
  const hint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(id, ctx);
  if (!hint && !binding) return null;
  const bp = readBlueprint(resolveBlueprintPath(id, { ...ctx, workspaceRoot: hint }));
  if (!bp?.orchestration || bp.activeConversationId !== id || bp.status === 'abandoned') return null;
  const roots = payload.workspacePaths?.length ? payload.workspacePaths : [hint];
  if (hint && !roots.some(r => !relative(r, bp.workspaceRoot))) return null;
  const phase = getActiveBlueprintPhase(bp);
  if (bp.status === 'completed') {
    const [current] = readConversationSummaries({ conversationIds: [id], appDataDir: ctx.appDataDir });
    if (current?.lastUserInputMs > bp.updatedAt) return null;
  }
  if (bp.paused || !phase || !['executing', 'completed'].includes(bp.status) ||
      phase.stages.verify.status !== 'completed' || phase.stages.review.status !== 'completed' ||
      bp.approvalHash !== computeBlueprintHash(bp)) return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
  return checkBlueprintDelivery(bp, phase, stage, { ...ctx, match: matchPathToScopes });
}

// 波次仅在没有声明依赖时作为保守屏障。显式依赖已满足的独立切片可提前开始，
// 但不能与任何尚未交回的写入范围交叠，不能逆序抢占之前波次的共享文件。
export function getBlueprintDispatchWindow(bp) {
  const phase = getActiveBlueprintPhase(bp);
  if (!bp?.orchestration || bp.paused || !['ready', 'executing'].includes(bp.status) ||
      phase?.stages.freeze.status !== 'completed' || !['pending','in_progress'].includes(phase.stages.build.status)) return [];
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

function formatStageTag(status) {
  if (status === 'completed') return '[DONE]';
  if (status === 'in_progress') return '[RUN]';
  if (status === 'skipped') return '[SKIP]';
  return '[TODO]';
}

/**
 * 将结构化蓝图确定性渲染为可读的 .tiangong/execution-board.md（供人工审阅、抗压缩与 /handoff 复用）
 */
export function renderExecutionBoardMarkdown(bp) {
  bp = cleanPlanRecord(bp);
  const lines = [];
  const title = bp.projectTitle || 'Swarm 工程施工板';
  lines.push(`# ${title} · 执行板`);
  lines.push('');
  lines.push(`- 蓝图 ID：\`${bp.id}\`（类型：\`${bp.kind}\`，状态：\`${bp.status}\`）`);
  lines.push(`- 总目标：${bp.goal}`);
  if (bp.orchestration) lines.push(`- 编排：${bp.orchestration}（${bp.routingReason || '未说明'}）${bp.paused ? '，暂停派工' : ''}`);
  const ready = getBlueprintDispatchWindow(bp);
  if (ready.length) lines.push('- 依赖满足、写范围互斥：' + ready.map(s => s.id + ' → ' + s.owner).join('；'));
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
  const acceptanceCriteria = dedupeStrings(bp?.acceptanceCriteria);
  if (acceptanceCriteria.length > 0) {
    lines.push('## 原始验收锚点（不可漂移）');
    for (const criterion of acceptanceCriteria) {
      lines.push(`- [ ] ${criterion}`);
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
            `| ${w.id} | ${s.id}: ${s.title} | ${s.owner || '-'}${s.transfer ? '（接替 ' + s.transfer.from + '）' : ''} | ${s.tier} | ${s.writeScopes.map((x) => `\`${x}\``).join(', ') || '-'} | ${s.dependsOn.join(', ') || '-'} | ${s.verifyCmd ? `\`${s.verifyCmd}\`` : '-'} | ${s.status} |`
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

  const base = sanitizeBlueprint({
    ...rawInput,
    workspaceRoot: resolvedWorkspace,
    projectTitle,
    activeConversationId: conversationId || rawInput?.activeConversationId || '',
    createdAt: rawInput?.createdAt || now,
    updatedAt: now
  });

  // 在同一把计划锁内检查归属、联动接力并落盘，防止两条并发 init 都读到空计划。
  return withPlanFileLock(targetPath, (write, old) => {
    const prev = old ? sanitizeBlueprint(JSON.parse(old)) : null;
    if (old && !prev) return { ok: false, code: 'BLUEPRINT_CORRUPTED' };
    if (prev && !['completed', 'abandoned'].includes(prev.status)) {
      if (prev.activeConversationId && prev.activeConversationId !== conversationId) return ownerError();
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
          routingReason: base.routingReason ?? prev.routingReason, acceptanceCriteria: prev.acceptanceCriteria };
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
        phase.status = 'pending';
        for (const stage of BLUEPRINT_STAGES) phase.stages[stage].status = 'pending';
        phase.stages.review.cleanZero = false;
        for (const wave of phase.stages.build.waves) for (const slice of wave.slices) {
          delete slice.transfer;
          slice.status = 'pending';
        }
      }
    }
    return initializeOwnedBlueprint(base, prev, write, { resolvedWorkspace, targetPath, conversationId, requireApproval, saveDraftOnError, dataDir, now });
  });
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

/**
 * 确认原作者已退役后，在原计划锁内交接同一范围。
 */
export function reassignBlueprintSlice({ workspaceRoot, blueprintPath, conversationId, sliceId, owner, reason, dataDir, appDataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!path || !existsSync(path) || !/^[a-z][a-z0-9-]{1,47}$/i.test(owner || '') || !reason?.trim()) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || bp.paused || bp.status !== 'executing' || bp.activeConversationId !== conversationId ||
        !conversationId || relative(workspaceRoot, bp.workspaceRoot) || computeBlueprintHash(bp) !== bp.approvalHash) return null;
    const phase = getActiveBlueprintPhase(bp);
    const slices = phase.stages.build.waves.flatMap(w => w.slices);
    const slice = slices.find(s => s.id === sliceId);
    if (!slice || slice.transfer || slice.status === 'pending' || slices.some(s => s !== slice && s.status === 'in_progress')) return null;
    const proof = confirmRetiredAuthor(bp, slice, owner, { dataDir, appDataDir });
    if (!proof) return null;
    const previous = bp.approvalHash;
    slice.transfer = { from: slice.owner, retired: proof.retired, before: proof.before, reason: redactCredentialText(reason).slice(0, 160) };
    slice.owner = owner;
    if ((phase.checkpoint?.repairs || 0) >= proof.limit) slice.tier = 'L1';
    slice.status = 'pending';
    phase.stages.build.status = 'in_progress';
    phase.stages.review.status = phase.stages.verify.status = 'pending';
    phase.stages.review.cleanZero = false;
    if (!validateBlueprint(bp).ok) return null;
    bp.approvalHash = computeBlueprintHash(bp);
    if (!transferBlueprintBaseline(bp, phase, previous, { dataDir, now })) return null;
    delete phase.checkpoint;
    bp.updatedAt = now;
    return { blueprint: bp };
  });
  return result.updated ? { ok: true, boardPath: syncExecutionBoardFile(result.blueprint) }
    : { ok: false, code: 'HANDOVER_UNPROVEN', message: '请核对当前切片、原作者退役、工作树基线与在途成员，未授予替补写权。' };
}

export function setBlueprintPaused({ workspaceRoot, blueprintPath, conversationId, paused, dataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!path || !existsSync(path)) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || !conversationId || bp.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) ||
        !['ready', 'executing'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) return null;
    bp.paused = paused === true;
    bp.updatedAt = now;
    return { blueprint: bp };
  });
  if (!result.updated) return ownerError();
  return { ok: true, paused: result.blueprint.paused, boardPath: syncExecutionBoardFile(result.blueprint) };
}

/** 人工批准蓝图，未接受的降级不能自动解锁。 */
export function approveBlueprint({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  acceptDegradation = true,
  dataDir,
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
    if (acceptDegradation) {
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
    if (conversationId) cur.activeConversationId = conversationId;
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  });

  if (!res.updated) {
    return res.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = res.blueprint;
  if (conversationId) {
    bindBlueprintConversation(conversationId, saved.workspaceRoot, { blueprintPath: targetPath, dataDir, now });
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

  const nextStatus = sanitizeStageStatus(status, 'completed');
  const cleanStage = String(stage || '').trim().toLowerCase();

  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    if (cur.orchestration && (cur.activeConversationId !== conversationId ||
        (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && (cur.paused || cur.status === 'completed' || cur.approvalHash !== computeBlueprintHash(cur))) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '暂停、已结束或审批指纹不符。' } };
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

    const targetPhase = phaseId
      ? cur.phases.find((p) => p.id === safeSignalIdentifier(phaseId))
      : getActiveBlueprintPhase(cur);
    if (!targetPhase) {
      return { blueprint: null, meta: { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safeSignalIdentifier(phaseId)}"` } };
    }

    if (cur.orchestration) {
      const index = BLUEPRINT_STAGES.indexOf(sliceId ? 'build' : cleanStage);
      const unmet = BLUEPRINT_STAGES.slice(0, index).filter(key => targetPhase.stages[key].status !== 'completed');
      if (targetPhase !== getActiveBlueprintPhase(cur) || unmet.length || nextStatus === 'skipped') {
        return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: '不可跳过当前阶段或前置门：' + unmet.join('、') } };
      }
    }
    if (cur.orchestration && sliceId && nextStatus === 'pending') return { blueprint: null, meta: { ok: false, code: 'RECONCILE_REQUIRED', message: '不能直接解除预占，先核实成员并走 reassign 交接。' } };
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
      let foundSlice = null;
      for (const w of targetPhase.stages.build.waves) {
        const hit = w.slices.find((s) => s.id === safeSignalIdentifier(sliceId));
        if (hit) {
          hit.status = nextStatus;
          foundSlice = hit;
          break;
        }
      }
      if (!foundSlice) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `阶段 ${targetPhase.id} 中未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }
      const allSlices = targetPhase.stages.build.waves.flatMap((w) => w.slices);
      if (allSlices.length > 0 && allSlices.every((s) => s.status === 'completed' || s.status === 'skipped')) {
        targetPhase.stages.build.status = 'completed';
      } else {
        targetPhase.stages.build.status = allSlices.some((s) => s.status !== 'pending') ? 'in_progress' : 'pending';
      }
    } else {
      if (!BLUEPRINT_STAGES.includes(cleanStage)) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'INVALID_STAGE',
            message: `无效的阶段名 "${redactCredentialText(stage)}"，仅支持：${BLUEPRINT_STAGES.join(' / ')}`
          }
        };
      }
      const stObj = targetPhase.stages[cleanStage];
      stObj.status = nextStatus;
      if (cleanStage === 'freeze' && summary) stObj.note = summary;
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
          const nextPending = cur.phases.find((p) => p.status === 'pending');
          if (nextPending) {
            nextPending.status = 'in_progress';
          } else if (cur.phases.every((p) => p.status === 'completed' || p.status === 'skipped')) {
            cur.status = 'completed';
          }
        }
      }
    }

    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, targetPhaseId: targetPhase.id } };
  });

  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }

  const saved = rmw.blueprint;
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
  if (!sliceId && cleanStage === 'land' && nextStatus === 'completed' && saved.relay.linked) {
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

function buildScopeAuditOutput(phase, changedFiles) {
  const declaredScopes = dedupeStrings([
    ...(phase.stages.freeze.sharedFiles || []),
    ...phase.stages.build.waves.flatMap((w) => w.slices.flatMap((s) => s.writeScopes || []))
  ]);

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
    phaseId: phase.id,
    declaredScopes,
    totalChanged: filtered.length,
    inScope,
    outOfScope
  };
}

/**
 * 核对当前工作区实际改动文件与蓝图声明的 writeScopes + freeze.sharedFiles 偏差（同步版，供 CLI 调用）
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
  const phase = phaseId ? bp.phases.find((p) => p.id === safePhaseId) : getActiveBlueprintPhase(bp);
  if (!phase) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  let changedFiles = [];
  if (typeof gitChangedFilesFn === 'function') {
    changedFiles = gitChangedFilesFn(bp.workspaceRoot, baseCommit);
  } else {
    changedFiles = readGitChangedFiles(bp.workspaceRoot, baseCommit);
  }

  return buildScopeAuditOutput(phase, changedFiles);
}

/**
 * 异步核对工作区改动范围（30s TTL 缓存，绝不阻塞 Sidecar 主事件循环）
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
  const phase = phaseId ? bp.phases.find((p) => p.id === safePhaseId) : getActiveBlueprintPhase(bp);
  if (!phase) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  const effectiveBase = String(baseCommit || phase.baselineCommit || '').trim();
  const cacheKey = `${targetPath}::${Number(bp.updatedAt || 0)}::${phase.id}::${effectiveBase}`;
  if (!forceRefresh && typeof gitChangedFilesAsyncFn !== 'function') {
    const cached = scopeAuditCache.get(cacheKey);
    if (cached && now - cached.ts <= SCOPE_AUDIT_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const changedFiles = typeof gitChangedFilesAsyncFn === 'function'
    ? await gitChangedFilesAsyncFn(bp.workspaceRoot, effectiveBase)
    : await readGitChangedFilesAsync(bp.workspaceRoot, effectiveBase);

  const output = buildScopeAuditOutput(phase, changedFiles);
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
  dataDir,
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
      const proof = checkBlueprintDelivery(cur, getActiveBlueprintPhase(cur), 'land', { dataDir, now, match: matchPathToScopes });
      if (!proof.ok) return { blueprint: null, meta: proof };
    }
    if (cur.orchestration && !abandoned && cur.status !== 'completed') {
      return { blueprint: null, meta: { ok: false, code: 'PENDING_ACCEPTANCE', message: '请通过 land 验收后关闭，不能以 close 代替验收。' } };
    }
    cur.status = abandoned ? 'abandoned' : 'completed';
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  });
  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = rmw.blueprint;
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
 * 在蓝图中查找与某 worker 命名或 brief 匹配的切片及同波活跃切片（供 PreToolUse 冲突前移拦截使用）
 */
export function findBlueprintSliceConflictsForAdd(bp, workerName = '', brief = '') {
  if (!bp || bp.kind !== 'engineering') return [];
  const phase = getActiveBlueprintPhase(bp);
  if (!phase) return [];
  const cleanWorker = String(workerName || '').trim().toLowerCase();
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
 * 检查当前 Phase 中未闭环的工程门禁（供 Stop Hook 与 Fleet 视图复用）
 */
export function getIncompleteBlueprintGates(bp) {
  if (!bp || bp.kind !== 'engineering') return [];
  if (bp.status === 'completed' || bp.status === 'abandoned') return [];
  const phase = getActiveBlueprintPhase(bp);
  if (!phase || phase.status === 'completed' || phase.status === 'skipped') return [];

  const missing = [];
  const st = phase.stages;
  for (const key of BLUEPRINT_STAGES) {
    const status = st?.[key]?.status;
    if (status && status !== 'completed' && status !== 'skipped') {
      missing.push({ phaseId: phase.id, phaseTitle: phase.title, stage: key, status });
    }
  }
  return missing;
}
