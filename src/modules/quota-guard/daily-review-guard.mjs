/**
 * Quota Guard - 日常非 Swarm 中大型实质改动双出口确定性审查守卫
 *
 * 职责与护栏：
 * 1. 出口 A（PreToolUse -> run_command）：仅当命令实际包含 `git commit` 时激活（非 commit 命令 <0.1ms 快速短路，零文件 IO）；
 *    若本轮非 Swarm 实质代码改动达到阈值（默认 >= 3 个实质文件或 >= 60 行变动）且最后改动后未派独立审查子代理，拦截提交并注入审查指引与项目清单路径。
 * 2. 出口 B（Stop）：覆盖「改完代码直接收尾、不准备 commit」的场景，采用同一套轨迹分析与放行判定。
 * 3. 防伪造与防死循环：
 *    - 严格要求独立审查子代理发生在实质改动之后，且 TypeName/Role/Prompt 明确具备审查意图（排除探索/查文档子代理与 browser/生图子代理）；
 *    - 审查后仅对已审文件做定向小修（未碰新实质文件且审后变动 < 行数阈值）自动放行，绝不陷入「审->修几行->再拦」死循环；
 *    - 同一写入锚点达到上限拦截次数（默认 2 次：第 2 次强化防敷衍提醒，第 3 次 Fail-Open 放行），绝不锁死用户。
 * 4. 精准避让：有归属的有效工程接管、非顶层子会话、定时自动化、低配额保护区（防与禁新派死锁）及用户 #skip-review。
 */

import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getAntigravityRoot, isAutomationHookPayload, readQuotaSamples } from '../../core/antigravity-db.mjs';
import {
  computeBlueprintHash,
  getActiveBlueprintPhases,
  resolveWorkspaceHintFromPayload,
  validateBlueprint
} from '../../core/blueprint.mjs';
import { unverifiedReviewFiles } from '../../core/blueprint-evidence.mjs';
import { recordDailyReviewIntercept, recordDailyReviewOutcome } from '../../core/daily-review-stats.mjs';
import { readInstalledVersion } from '../../core/updater.mjs';
import { REPO_REL, resolveReviewChecklistPath } from '../../core/repo-tiangong.mjs';
import { getStateKey, loadState, updateStateKey } from '../../core/state.mjs';
import { readManagedRecord, resolveTiangongHomeForData } from '../../core/tiangong-home.mjs';
import { EVOLVE_RUNS_DIRNAME } from '../../core/evolution-contract.mjs';
import { parseWorkspaceUri } from '../../core/insights-contract.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../../core/ui-static-audit.mjs';
import { hasEscapeHatch, isConversationInWindDown, isFrontendUiPath } from './helpers.mjs';
import { collectReviewHygieneSummary, inspectGitCommitTargets } from './repo-hygiene-guard.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  extractPathsFromTruncatedEdits,
  hydrateTruncatedTurnEntries,
  isScratchOrTempPath,
  isSubstantiveCodePath,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  unwrapArray,
  unwrapBool,
  unwrapString
} from './live-verification-guard.mjs';
import { resolveBoundActiveBlueprint, resolveUiCraftSkillPath } from './on-demand-inject.mjs';

const DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const EXCLUDED_REVIEW_SUBAGENT_TYPES = new Set(['browser', 'image-generator', 'image_generator']);
const REVIEW_ROLE_RE = /(?:review(?:er)?|audit(?:or)?|bugbot|security[-_\s]?review|code[-_\s]?review|diff[-_\s]?review|审查|盲审|复核|暗病|隐患|体检|核验|自审)/i;
const REVIEW_STRONG_PROMPT_RE = /(?:code[-_\s]?review|diff[-_\s]?review|blind[-_\s]?review|adversarial[-_\s]?review|review[-_\s]?checklist|security[-_\s]?audit|\b(?:re-?review|review|audit)\b.{0,36}\b(?:code|changes?|patch|diff|implementation|fixes)\b|审查(?:本次|代码|改动|变更|隐患|暗病)|独立(?:审查|盲审)|盲审|复审|复核(?:改动|变更|代码)|排查(?:隐患|暗病))/i;

function hasReviewAssignment(text) {
  if (/(?:无需|不是|不必|不要|不做|不需要)\s*(?:代码|独立)?(?:审查|复核|复审|盲审)/.test(text)) return false;
  return REVIEW_STRONG_PROMPT_RE.test(text) ||
    (/(?:审查|复核|核查|审计|检查|review|audit)/i.test(text) && /(?:改动|变更|代码|差异|回归|缺陷|漏洞|git\s+diff)/i.test(text));
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

export function resolveReviewSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/review/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'review', 'SKILL.md').replace(/\\/g, '/');
}

/**
 * 探测工作区中已存在的项目级审查自检清单（.tiangong/policy.json 指定的路径、.tiangong/review-checklist.md 与 docs/review-checklist.md）
 */
export function resolveProjectChecklistPaths(payload) {
  const dirs = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) dirs.push(p.trim());
    }
  }
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  if (wsHint) dirs.push(wsHint);
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) dirs.push(payload.cwd.trim());

  const found = [];
  const seen = new Set();
  for (const dir of dirs) {
    const absDir = resolve(dir);
    const configured = resolveReviewChecklistPath(absDir);
    const candidates = [
      ...(configured.exists ? [configured.path] : []),
      join(absDir, REPO_REL.reviewChecklist),
      join(absDir, 'docs', 'review-checklist.md')
    ];
    for (const candidate of candidates) {
      const norm = candidate.replace(/\\/g, '/');
      if (!seen.has(norm) && existsSync(candidate)) {
        seen.add(norm);
        found.push(norm);
      }
    }
  }
  return found;
}

/**
 * 极速判定命令文本是否包含真实执行的 `git commit`（复用 repo-hygiene-guard 单一解析真源）
 */
export function isGitCommitCommand(commandText) {
  return inspectGitCommitTargets(commandText).length > 0;
}

function countTextLines(text) {
  const s = String(text || '');
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

const MAX_LCS_LINES = 200;

function computeLcsLength(aLines, aStart, aLen, bLines, bStart, bLen) {
  let prev = new Int32Array(bLen + 1);
  let curr = new Int32Array(bLen + 1);
  for (let i = 1; i <= aLen; i += 1) {
    const aLine = aLines[aStart + i - 1];
    curr[0] = 0;
    for (let j = 1; j <= bLen; j += 1) {
      if (aLine === bLines[bStart + j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        const up = prev[j];
        const left = curr[j - 1];
        curr[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen];
}

/**
 * 计算两段文本之间的真实变更行数（防 edit_file 锚点上下文放大行数，同时防大块重排低估）：
 * 1. 先逐行剥离完全相同的公共前缀与公共后缀；
 * 2. 中间差异段 <= 200 行时用 O(N*M) 滚动数组 LCS 精确扣除有序保留行；
 * 3. 超大差异段（> 200 行）退回线性频次差并按实际涉及规模下界兜底，避免大块重排漏检。
 */
export function countChangedLines(target, replacement) {
  const rawA = String(target || '');
  const rawB = String(replacement || '');
  if (!rawA && !rawB) return 1;
  if (!rawA) return countTextLines(rawB);
  if (!rawB) return countTextLines(rawA);
  if (rawA === rawB) return 0;

  const aLines = rawA.split(/\r?\n/);
  const bLines = rawB.split(/\r?\n/);

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMidLen = aLines.length - prefix - suffix;
  const bMidLen = bLines.length - prefix - suffix;
  if (aMidLen === 0 && bMidLen === 0) return 0;
  if (aMidLen === 0) return bMidLen;
  if (bMidLen === 0) return aMidLen;

  if (aMidLen <= MAX_LCS_LINES && bMidLen <= MAX_LCS_LINES) {
    const lcs = computeLcsLength(aLines, prefix, aMidLen, bLines, prefix, bMidLen);
    return Math.max(1, Math.max(aMidLen - lcs, bMidLen - lcs));
  }

  // 超 200 行大差异块：按线性 multiset 差 + 重排位置偏移计数取较大值，既 O(N) 又防重排低估
  const freq = new Map();
  for (let i = prefix; i < aLines.length - suffix; i += 1) {
    const line = aLines[i];
    freq.set(line, (freq.get(line) || 0) + 1);
  }
  let overlap = 0;
  for (let i = prefix; i < bLines.length - suffix; i += 1) {
    const line = bLines[i];
    const left = freq.get(line) || 0;
    if (left > 0) {
      overlap += 1;
      freq.set(line, left - 1);
    }
  }
  let alignedMatches = 0;
  const cmpLen = Math.min(aMidLen, bMidLen);
  for (let i = 0; i < cmpLen; i += 1) {
    if (aLines[prefix + i] === bLines[prefix + i]) alignedMatches += 1;
  }
  const multisetDiff = Math.max(aMidLen - overlap, bMidLen - overlap);
  const positionalDiff = Math.max(aMidLen, bMidLen) - alignedMatches;
  if (multisetDiff >= 60) return multisetDiff;
  return Math.max(1, multisetDiff, Math.min(positionalDiff, Math.max(aMidLen, bMidLen)));
}

function countPatchChangedLines(patchText) {
  let count = 0;
  for (const line of String(patchText || '').split(/\r?\n/)) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      count += 1;
    }
  }
  return Math.max(1, count);
}

function normalizeFileKey(rawPath) {
  const path = normalizeRawFilePath(rawPath);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function normalizeRawFilePath(rawPath) {
  return String(rawPath || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
}

function toDisplayFileLabel(rawPath) {
  const norm = redactCredentialText(rawPath).trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/') || basename(norm);
  return parts.slice(-2).join('/');
}

function loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir) {
  const ids = new Set();
  let brainConvDir = '';
  if (transcriptPath) {
    const logsDir = dirname(transcriptPath);
    const sysGenDir = dirname(logsDir);
    if (basename(logsDir) === 'logs' && basename(sysGenDir) === '.system_generated') {
      brainConvDir = dirname(sysGenDir);
    }
  }
  if (!brainConvDir && conversationId) {
    brainConvDir = join(getAntigravityRoot(appDataDir), 'brain', conversationId);
  }
  if (!brainConvDir) return ids;

  const subDir = join(brainConvDir, '.system_generated', 'subagents');
  if (!existsSync(subDir)) return ids;
  let files = [];
  try {
    files = readdirSync(subDir).filter((f) => f.endsWith('.json'));
  } catch {
    return ids;
  }
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(subDir, file), 'utf8').replace(/^\uFEFF/, ''));
      const cid = String(parsed?.conversationId || parsed?.conversation_id || file.slice(0, -5)).trim();
      if (!cid) continue;
      const desc = parsed?.subagentDescriptor && typeof parsed.subagentDescriptor === 'object'
        ? parsed.subagentDescriptor
        : {};
      const typeName = String(desc.typeName || parsed?.typeName || parsed?.type || '').trim().toLowerCase();
      const role = String(desc.role || parsed?.role || '').trim();
      if (EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName) || typeName === 'worker') continue;
      if (REVIEW_ROLE_RE.test(role) || REVIEW_ROLE_RE.test(typeName)) {
        ids.add(cid);
      }
    } catch {
      // 忽略损坏子代理元数据
    }
  }
  return ids;
}

function isQualifyingReviewSubagentCall(args) {
  const typeName = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
  if (!typeName || EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName)) return false;

  const role = unwrapString(args.Role ?? args.role).trim();
  const prompt = unwrapString(args.Prompt ?? args.prompt).trim();
  if (prompt.length < 20 || !hasReviewAssignment(prompt)) return false;
  return typeName === 'research' || typeName === 'self' || REVIEW_ROLE_RE.test(typeName) || REVIEW_ROLE_RE.test(role);
}

function extractDailyReviewActions(toolName, rawArgs, knownReviewSubagentIds) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const actions = [];

  if (DIRECT_WRITE_TOOLS.has(lower)) {
    const p = unwrapString(
      args.Path ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? args.filePath
    );
    if (!p) return actions;

    let lines = 0;
    if (lower === 'edit_file') {
      const edits = unwrapArray(args.Edits ?? args.edits);
      if (edits.length > 0) {
        for (const item of edits) {
          lines += countChangedLines(
            unwrapString(item?.Target ?? item?.target),
            unwrapString(item?.Replacement ?? item?.replacement)
          );
        }
      } else {
        lines = countChangedLines(
          unwrapString(args.Target ?? args.target),
          unwrapString(args.Replacement ?? args.replacement)
        );
      }
    } else if (lower === 'write_file' || lower === 'write_to_file') {
      lines = Math.max(1, countTextLines(unwrapString(args.Content ?? args.content ?? args.CodeContent)));
    } else if (lower === 'replace_file_content') {
      lines = countChangedLines(
        unwrapString(args.TargetContent ?? args.targetContent),
        unwrapString(args.ReplacementContent ?? args.replacementContent)
      );
    } else if (lower === 'multi_replace_file_content') {
      const chunks = unwrapArray(args.ReplacementChunks ?? args.replacementChunks);
      if (chunks.length > 0) {
        for (const ch of chunks) {
          lines += countChangedLines(
            unwrapString(ch?.TargetContent ?? ch?.targetContent),
            unwrapString(ch?.ReplacementContent ?? ch?.replacementContent)
          );
        }
      } else {
        lines = 10;
      }
    } else if (lower === 'apply_patch' || lower === 'patch_file') {
      lines = countPatchChangedLines(unwrapString(args.Patch ?? args.patch ?? args.Content ?? args.content));
    } else {
      lines = 10;
    }

    const safeLines = Math.max(0, lines);
    if (safeLines > 0) {
      actions.push({ type: 'write', path: p, lines: safeLines });
    }
    return actions;
  }

  if (BATCH_EDIT_TOOLS.has(lower)) {
    if (unwrapBool(args.dryRun)) return actions;
    const cwd = unwrapString(args.cwd);
    const edits = unwrapArray(args.edits);
    let sawPath = false;
    if (edits.length > 0) {
      for (const item of edits) {
        if (!item || typeof item !== 'object') continue;
        const rawP = unwrapString(item.path ?? item.Path ?? item.filePath);
        if (!rawP) continue;
        sawPath = true;
        const fullPath = cwd && !/^[A-Za-z]:[\\/]|^\//.test(rawP) ? `${cwd}/${rawP}` : rawP;
        let lines = 0;
        if (typeof item.create === 'string') {
          lines = Math.max(1, countTextLines(item.create));
        } else if (Array.isArray(item.hunks) && item.hunks.length > 0) {
          for (const h of item.hunks) {
            lines += countChangedLines(unwrapString(h?.target), unwrapString(h?.replacement));
          }
        } else {
          lines = 10;
        }
        if (lines > 0) {
          actions.push({ type: 'write', path: fullPath, lines });
        }
      }
    } else if (typeof args.edits === 'string' && args.edits.trim()) {
      for (const p of extractPathsFromTruncatedEdits(args.edits, cwd)) {
        sawPath = true;
        actions.push({ type: 'write', path: p, lines: 12 });
      }
      if (!sawPath) {
        actions.push({ type: 'truncated_batch_edit' });
      }
    }
    return actions;
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName);
    if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
      const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);
      if (!unwrapBool(innerArgs.dryRun)) {
        const cwd = unwrapString(innerArgs.cwd);
        for (const item of unwrapArray(innerArgs.edits)) {
          const rawP = unwrapString(item?.path ?? item?.Path);
          if (!rawP) continue;
          const fullPath = cwd && !/^[A-Za-z]:[\\/]|^\//.test(rawP) ? `${cwd}/${rawP}` : rawP;
          let lines = 0;
          if (typeof item?.create === 'string') {
            lines = Math.max(1, countTextLines(item.create));
          } else if (Array.isArray(item?.hunks) && item.hunks.length > 0) {
            for (const h of item.hunks) {
              lines += countChangedLines(unwrapString(h?.target), unwrapString(h?.replacement));
            }
          } else {
            lines = 10;
          }
          if (lines > 0) {
            actions.push({ type: 'write', path: fullPath, lines });
          }
        }
      }
    }
    return actions;
  }

  if (lower === 'invoke_subagent') {
    if (isQualifyingReviewSubagentCall(args)) {
      const role = unwrapString(args.Role ?? args.role).trim() || unwrapString(args.TypeName ?? args.typeName).trim();
      actions.push({ type: 'review', label: role || 'review-subagent' });
    }
    return actions;
  }

  if (lower === 'send_message') {
    const recipient = unwrapString(args.Recipient ?? args.recipient).trim();
    const message = unwrapString(args.Message ?? args.message).trim();
    if (
      recipient &&
      knownReviewSubagentIds instanceof Set &&
      knownReviewSubagentIds.has(recipient) &&
      message.length >= 15 && hasReviewAssignment(message)
    ) {
      actions.push({ type: 'review', label: `re-review(${redactCredentialText(recipient).slice(0, 8)})` });
    }
    return actions;
  }

  if (lower === 'run_workflow') {
    const desc = unwrapString(args.Description ?? args.description).trim();
    const script = unwrapString(args.Script ?? args.script).trim();
    if ((REVIEW_ROLE_RE.test(desc) || REVIEW_STRONG_PROMPT_RE.test(desc)) && /\bagent\s*\(/.test(script)) {
      actions.push({ type: 'review', label: `workflow:${redactCredentialText(desc).slice(0, 32)}` });
    }
    return actions;
  }

  return actions;
}

/** 仅在专用项目的绑定会话内认领提交成功且仍未改变的产物。 */
export function confirmedProposalPath(conversationId, projectId, ctx) {
  if (!projectId || !conversationId) return '';
  try {
    const item = getStateKey(conversationId + '::evolveSubmitted', ctx);
    if (!item || item.conversationId !== conversationId || item.projectId !== projectId ||
        !Number.isSafeInteger(item.runId) || item.runId < 1 || !/^[a-z0-9_-]{1,120}$/i.test(item.dir?.name)) return '';
    const home = resolveTiangongHomeForData(ctx);
    const dir = join(home, EVOLVE_RUNS_DIRNAME, item.dir.name);
    const file = join(dir, 'proposals.json');
    const { value, fingerprint } = readManagedRecord(home, file, { maxBytes: 8 * 1024 * 1024, allowBom: false });
    const st = lstatSync(dir);
    const digest = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
    return value?.runId === item.runId && digest([st.dev, st.ino, st.birthtimeMs]) === item.dir.identity &&
      fingerprint() === item.fingerprint ? file : '';
  } catch {
    return '';
  }
}

/** 分析当前轮轨迹，判断是否达到日常代码审查门槛及最后改动后是否已完成有效独立盲审。 */
export function analyzeCurrentTurnDailyReview(entries, {
  proposalPath = '',
  workspaceRoots = [],
  minSubstantiveFiles = 3,
  minChangedLines = 60,
  knownReviewSubagentIds = new Set(),
  onReviewBatch
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;

  let seq = 0;
  const writes = [];
  const isProposal = path => {
    if (!proposalPath) return false;
    const raw = normalizeRawFilePath(path);
    if (raw.split('/').includes('..')) return false;
    // AG 文件工具的相对路径以专用项目根目录为基准，不依赖 Hook 进程的 cwd。
    const root = dirname(dirname(dirname(proposalPath)));
    if (!isAbsolute(raw) && workspaceRoots.some(hint => {
      if (!hint) return false;
      const base = typeof hint === 'string' && /^file:\/\//i.test(hint) ? parseWorkspaceUri(hint).path : hint;
      return typeof base !== 'string' || !isAbsolute(base) || relative(root, base) !== '';
    })) return false;
    return !relative(proposalPath, resolve(root, raw));
  };
  const reviews = [];
  const allWrittenFileMap = new Map();
  let pendingTruncatedBatchEdits = 0;

  const recordWrittenFile = (rawPath) => {
    const fileKey = normalizeFileKey(rawPath);
    const raw = normalizeRawFilePath(rawPath);
    if (!fileKey || !raw) return;
    if (
      isScratchOrTempPath(raw) ||
      /(?:^|\/)(?:\.tiangong\/(?:execution-board\.md|relay-state\.json|swarm-blueprint\.json|pause-checkpoint\.md)|\.claude\/plans\/)/i.test(raw.replace(/\\/g, '/'))
    ) {
      return;
    }
    if (!allWrittenFileMap.has(fileKey)) {
      allWrittenFileMap.set(fileKey, raw);
    }
  };

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const stepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;
    // 相对尾部序号可供当前门禁判断次序，不足以跨调用认定同一批改动。
    const anchored = /^\d+$/.test(String(entry.step_index)) && Number.isSafeInteger(stepIndex);
    // 单步内的写入序号不随尾窗滑动；全局 seq 只用于本次分析中的审查先后判断。
    let writeIndex = 0;

    if (
      pendingTruncatedBatchEdits > 0 &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      entry.content.includes('Applied edits to ')
    ) {
      pendingTruncatedBatchEdits -= 1;
      for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
        if (isProposal(p)) continue;
        recordWrittenFile(p);
        if (isSubstantiveCodePath(p)) {
          seq += 1;
          writes.push({
            turnIndex: i, seq,
            stepIndex,
            writeIndex: ++writeIndex,
            anchored,
            fileKey: normalizeFileKey(p),
            rawPath: normalizeRawFilePath(p),
            displayPath: toDisplayFileLabel(p),
            lines: 12
          });
        }
      }
      continue;
    }

    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const actions = extractDailyReviewActions(tc.name, tc.args ?? tc.arguments ?? tc.input, knownReviewSubagentIds);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') {
          pendingTruncatedBatchEdits += 1;
        } else if (act.type === 'write') {
          if (isProposal(act.path)) continue;
          recordWrittenFile(act.path);
          if (isSubstantiveCodePath(act.path)) {
            writes.push({
              turnIndex: i, seq,
              stepIndex,
              writeIndex: ++writeIndex,
              anchored,
              fileKey: normalizeFileKey(act.path),
              rawPath: normalizeRawFilePath(act.path),
              displayPath: toDisplayFileLabel(act.path),
              lines: act.lines
            });
          }
        } else if (act.type === 'review') {
          const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
          reviews.push({ turnIndex: i, seq, stepIndex, label: act.label, at: Date.parse(entry.created_at),
            role: unwrapString(args.Role ?? args.role).trim(), type: unwrapString(args.TypeName ?? args.typeName).toLowerCase(),
            recipient: tc.name === 'send_message' ? unwrapString(args.Recipient ?? args.recipient) : '' });
        }
      }
    }
  }

  const allWrittenFiles = [...allWrittenFileMap.values()];

  if (writes.length === 0) {
    return {
      hasSubstantiveWrite: false,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'no_substantive_write',
      substantiveFileCount: 0,
      substantiveFiles: [],
      frontendFiles: [],
      allWrittenFiles,
      changedLines: 0,
      writeAnchor: '',
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: reviews.length
    };
  }

  const fileDisplayMap = new Map();
  const fileRawMap = new Map();
  let totalChangedLines = 0;
  for (const w of writes) {
    totalChangedLines += w.lines;
    if (!fileDisplayMap.has(w.fileKey)) {
      fileDisplayMap.set(w.fileKey, w.displayPath);
      fileRawMap.set(w.fileKey, w.rawPath);
    }
  }

  const substantiveFileCount = fileDisplayMap.size;
  const substantiveFiles = [...fileDisplayMap.values()].slice(0, 12);
  const frontendFiles = [...fileRawMap.values()].filter((p) => isFrontendUiPath(p));
  const firstWriteSeq = writes[0].seq;
  const lastWrite = writes[writes.length - 1];
  const writeAnchor = `${lastWrite.stepIndex}_${lastWrite.writeIndex}`;

  const meetsThreshold = substantiveFileCount >= minSubstantiveFiles || totalChangedLines >= minChangedLines;
  if (!meetsThreshold) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'below_threshold',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: reviews.length
    };
  }

  // 仅承认发生在首次实质代码写入之后的独立审查（写入前的探索或历史审查不顶替）
  const postStartReviews = reviews.filter((r) => r.seq > firstWriteSeq);
  if (postStartReviews.length === 0) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: true,
      reasonCode: 'no_review_after_write',
      anchored: lastWrite.anchored,
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: 0
    };
  }

  const latestReview = postStartReviews[postStartReviews.length - 1];
  onReviewBatch?.({ entries: turnEntries, requests: postStartReviews, writes });
  if (latestReview.seq > lastWrite.seq) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'reviewed',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: postStartReviews.length
    };
  }

  // 审查后又有修改：判定属于「针对已审文件的定向小修」还是「触及新实质文件/大改需要补审」
  const reviewedKeys = new Set();
  for (const w of writes) {
    if (w.seq < latestReview.seq) reviewedKeys.add(w.fileKey);
  }
  const postReviewNewFileMap = new Map();
  let postReviewChangedLines = 0;
  for (const w of writes) {
    if (w.seq > latestReview.seq) {
      postReviewChangedLines += w.lines;
      if (!reviewedKeys.has(w.fileKey) && !postReviewNewFileMap.has(w.fileKey)) {
        postReviewNewFileMap.set(w.fileKey, w.displayPath);
      }
    }
  }

  const postReviewNewFiles = [...postReviewNewFileMap.values()];
  if (postReviewNewFiles.length === 0 && postReviewChangedLines < minChangedLines) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'targeted_fix_after_review',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines,
      reviewCount: postStartReviews.length
    };
  }

  return {
    hasSubstantiveWrite: true,
    meetsThreshold: true,
    needsReview: true,
    reasonCode: 'modified_after_review',
    anchored: lastWrite.anchored,
    substantiveFileCount,
    substantiveFiles,
    frontendFiles,
    allWrittenFiles,
    changedLines: totalChangedLines,
    writeAnchor,
    postReviewNewFiles,
    postReviewChangedLines,
    reviewCount: postStartReviews.length
  };
}

// 双出口只交给有效且归属一致的工程计划。显式入口、历史成员、仅调研均不构成接管。
function isSwarmManagedSession(payload, ctx) {
  const bp = resolveBoundActiveBlueprint(payload.conversationId, payload, ctx);
  if (bp?.kind !== 'engineering' || bp.paused || !['ready', 'executing'].includes(bp.status)) return false;
  if (!getActiveBlueprintPhases(bp).some((p) => ['pending', 'in_progress'].includes(p.status))) return false;
  if ((bp.orchestration || bp.approvalHash) && bp.approvalHash !== computeBlueprintHash(bp)) return false;
  return validateBlueprint(bp).ok;
}

function isLowQuotaProtected(conversationId, ctx) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return false;
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (quota?.byok?.active) return false;
  return isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true });
}

function resolveAuditTargetsFromPayload(frontendFiles, payload) {
  if (!Array.isArray(frontendFiles) || frontendFiles.length === 0) return [];

  const rawRoots = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) rawRoots.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) {
    rawRoots.push(payload.workspaceRoot.trim());
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    rawRoots.push(payload.cwd.trim());
  }

  const candidateRoots = [];
  const seenRoots = new Set();
  for (const r of rawRoots) {
    try {
      const absRoot = resolve(r);
      const key = absRoot.replace(/\\/g, '/').toLowerCase();
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      candidateRoots.push(absRoot);
    } catch {
      // 忽略无效工作区路径
    }
  }

  const targets = [];
  const seenAbs = new Set();
  for (const rawPath of frontendFiles) {
    const cleanPath = String(rawPath || '').trim();
    if (!cleanPath || !isFrontendUiPath(cleanPath)) continue;

    const isAbs = /^[A-Za-z]:[\\/]|^\//.test(cleanPath) || isAbsolute(cleanPath);
    if (isAbs) {
      try {
        const absPath = resolve(cleanPath);
        const key = absPath.replace(/\\/g, '/').toLowerCase();
        if (seenAbs.has(key)) continue;
        seenAbs.add(key);

        let displayPath = '';
        for (const root of candidateRoots) {
          const rel = relative(root, absPath).replace(/\\/g, '/');
          if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
            displayPath = rel;
            break;
          }
        }
        if (!displayPath) {
          displayPath = toDisplayFileLabel(cleanPath);
        }
        targets.push({ scanPath: absPath, displayPath, root: candidateRoots[0] || '' });
      } catch {
        // Fail-Open
      }
      continue;
    }

    if (candidateRoots.length === 0) continue;
    for (const root of candidateRoots) {
      try {
        const absPath = resolve(root, cleanPath);
        if (!existsSync(absPath)) continue;
        const key = absPath.replace(/\\/g, '/').toLowerCase();
        if (seenAbs.has(key)) break;
        seenAbs.add(key);
        targets.push({
          scanPath: cleanPath,
          displayPath: cleanPath.replace(/\\/g, '/'),
          root
        });
        break;
      } catch {
        // Fail-Open
      }
    }
  }

  return targets;
}

function buildDailyReviewGateReason({
  exitKind,
  analysis,
  minSubstantiveFiles,
  minChangedLines,
  attemptNumber,
  maxIntercepts,
  reviewSkillPath,
  checklistPaths,
  frontendFiles = [],
  uiCraftSkillPath = '',
  uiAuditText = '',
  hygieneAuditText = ''
}) {
  const isCommit = exitKind === 'commit';
  const header = isCommit
    ? '【天工日常代码审查门禁·提交前拦截】拦截直接 git commit'
    : '【天工日常代码审查门禁·收尾兜底】拦截未经独立盲审直接收尾';

  if (analysis.reasonCode === 'unverified_delegation') {
    const gaps = analysis.missingFiles?.length ? '仅补查以下文件：' + analysis.missingFiles.join('、') + '。' : '未能核实覆盖范围，请先核对本轮业务变更。';
    return header + '：仅有委托不能证明完成。先核对在途成员、实际读取和回报，禁止重复派工。' + gaps +
      '优先请原审查员用 read_file 或 git diff 补证并向主会话回报；无法确认时列出未验证项，不要宣称通过。';
  }
  const fileList = analysis.substantiveFiles.join('、') || '实质源码';
  const deltaSummary = analysis.reasonCode === 'modified_after_review'
    ? (analysis.postReviewNewFiles.length > 0
        ? `上次审查后又新增修改了未审文件（${analysis.postReviewNewFiles.join('、')}，审后约 ${analysis.postReviewChangedLines} 行）`
        : `上次审查后又大幅改动了约 ${analysis.postReviewChangedLines} 行（>= 阈值 ${minChangedLines} 行）`)
    : `本轮已改动 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.changedLines} 行，触发阈值 >= ${minSubstantiveFiles} 文件或 >= ${minChangedLines} 行），尚无实质改动后的独立审查记录`;

  const lines = [
    `${header}：${deltaSummary}。`,
    `- 本轮实质改动文件：${fileList}`,
    `- 审查规范（按需 read_file，不以自审或探索子代理替代独立盲审）：${reviewSkillPath}`
  ];

  if (checklistPaths.length > 0) {
    lines.push(`- 项目自检清单（传给审查专家逐条核对）：${checklistPaths.join('、')}`);
  } else {
    lines.push('- 项目自检清单：当前未发现 .tiangong/review-checklist.md 或 docs/review-checklist.md（如审出新类型架构暗病，修完建议沉淀）。');
  }

  if (uiCraftSkillPath && frontendFiles.length > 0) {
    const uiLabels = frontendFiles.slice(0, 6).map((p) => toDisplayFileLabel(p)).join('、');
    lines.push(
      `- 前端交互工艺规范（涉前端改动 ${uiLabels}，请审查员按需 read_file 核查交互状态完整度与模板味）：${uiCraftSkillPath}`
    );
    if (uiAuditText) {
      lines.push(`- 前端静态扫描线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：\n${uiAuditText}`);
    }
  }

  if (hygieneAuditText) {
    lines.push(`- 仓库卫生静态线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：\n${hygieneAuditText}`);
  }

  lines.push(
    '- 按变动类型派出 1–3 名正交对抗只读审查子代理（invoke_subagent, TypeName: "research", Model: "flash"，Role 含 Reviewer/Auditor/审查，Prompt 给每人对应的变更路径、符号、公共契约和自检清单路径；合计覆盖全部变更，不重复整仓摸底，跨界风险交叉取证），重点交叉核查：状态机/并发/静默失败、与未改既有文件的耦合与宿主边界、规格符合度与测试反证。',
    '- 收到报告后由主会话逐条 read_file 核实并修复确认问题，重跑构建/单测后即可正常提交或收尾（单次跳过请在用户消息中附带 #skip-review）。'
  );

  if (attemptNumber >= 2) {
    lines.push(
      `【第 ${attemptNumber}/${maxIntercepts} 次警告】同一批改动尚未补充独立审查子代理即再次尝试${isCommit ? '提交' : '收尾'}，建议完成盲审后再继续（或由用户加 #skip-review 明确跳过）。`
    );
  }

  return lines.join('\n');
}

function evaluateDailyReviewCore(exitKind, payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  const dr = qg?.dailyReview;
  if (!settings?.enabled || !qg?.enabled || !dr || dr.enabled === false) return null;
  if (exitKind === 'commit' && dr.commitGateEnabled === false) return null;
  if (exitKind === 'stop' && dr.stopGateEnabled === false) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  const skippedByTag = hasEscapeHatch(lastUserInput, '#skip-review');

  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  if (isSwarmManagedSession(payload, ctx)) return null;

  // 低配额保护区放行，避免与低配额禁新派子代理互相死锁
  if (isLowQuotaProtected(conversationId, ctx)) return null;

  const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
  if (!transcriptPath) return null;

  const rawEntries = readTranscriptTailEntries(transcriptPath);
  if (rawEntries.length === 0) return null;

  const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
  const knownReviewSubagentIds = loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir);

  const minSubstantiveFiles = clampInt(dr.minSubstantiveFiles, 1, 50, 3);
  const minChangedLines = clampInt(dr.minChangedLines, 10, 5000, 60);
  const maxIntercepts = clampInt(dr.maxInterceptsPerBatch, 1, 5, 2);

  let batch;
  const analysis = analyzeCurrentTurnDailyReview(entries, {
    onReviewBatch: value => { batch = value; },
    proposalPath: exitKind === 'stop' ? confirmedProposalPath(conversationId, hierarchy?.self?.projectId, { dataDir, now }) : '',
    workspaceRoots: [payload.cwd, payload.workspaceRoot, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])],
    minSubstantiveFiles,
    minChangedLines,
    knownReviewSubagentIds
  });

  if (!skippedByTag && batch) {
    // 仅保留既有的末轮定向小修豁免。出现新的审查委托后，逐文件重新计算所需版本。
    const latest = batch.requests.at(-1);
    const writes = analysis.reasonCode === 'targeted_fix_after_review'
      ? batch.writes.filter(w => w.seq < latest.seq) : batch.writes;
    const missing = unverifiedReviewFiles({ ...batch, writes, conversationId, appDataDir,
      workspaceRoot: resolveWorkspaceHintFromPayload(payload) });
    if (!missing || missing.length) {
      analysis.needsReview = true;
      analysis.reasonCode = 'unverified_delegation';
      analysis.missingFiles = missing;
    }
  }

  const recordOutcomeOnce = (outcome) => {
    const anchor = analysis.writeAnchor || 'none';
    const statKey = `${conversationId}::dailyReviewStat::${outcome}::${anchor}`;
    // 先确认累计落盘再写去重键。状态文件写失败时，累计文件内有限的幂等键兜底。
    updateStateKey(statKey, (existing) => {
      if (existing || !recordDailyReviewOutcome(outcome, { dataDir, now, onceKey: statKey })) return null;
      return { outcome, exitKind };
    }, { dataDir, now });
  };

  if (skippedByTag) {
    if (analysis.needsReview) {
      recordOutcomeOnce('skippedByTag');
    }
    return null;
  }

  if (!analysis.needsReview) {
    if (analysis.reasonCode === 'reviewed') {
      recordOutcomeOnce('passedReviewed');
    } else if (analysis.reasonCode === 'targeted_fix_after_review') {
      recordOutcomeOnce('passedTargetedFix');
    }
    return null;
  }

  const stateKey = `${conversationId}::dailyReviewIntercept::${analysis.writeAnchor}`;
  // 仅稳定的宿主调用号可证明重送。同一批次的另一次真实调用（即使同毫秒）另记一次。
  const call = payload?.toolCall;
  const request = payload?.hookEventId ?? (exitKind === 'commit'
    ? call?.id ?? call?.toolCallId ?? call?.tool_call_id ?? payload?.toolCallId : null);
  const identified = (typeof request === 'string' && request.trim().length > 0) || Number.isSafeInteger(request);
  const attemptId = identified
    ? createHash('sha256').update(JSON.stringify([exitKind, request])).digest('hex').slice(0, 32) : randomUUID();
  let capped = false;
  let nextCount = 0;
  let replay = null;
  const stored = updateStateKey(stateKey, (prev) => {
    const attempts = Array.isArray(prev?.attempts) ? prev.attempts : [];
    replay = attempts.find(a => a.id === attemptId);
    if (replay) {
      nextCount = replay.count;
      return null;
    }
    const prevCount = Number(prev?.count || 0);
    if (prevCount >= maxIntercepts) {
      capped = true;
      return null;
    }
    nextCount = prevCount + 1;
    if (identified) attempts.push({ id: attemptId, count: nextCount, ts: now });
    return {
      count: nextCount,
      attempts,
      lastExit: exitKind,
      writeAnchor: analysis.writeAnchor,
      files: analysis.substantiveFiles,
      changedLines: analysis.changedLines
    };
  }, { dataDir, now });
  if (capped) {
    recordOutcomeOnce('failOpenCapped');
    return null;
  }
  if (nextCount === 0) {
    // 极端锁写失败 Fail-Open：仍按第 1 次尝试生成提示，不产生非法 0/N 文案
    nextCount = 1;
  }

  const reviewSkillPath = resolveReviewSkillPath();
  const checklistPaths = resolveProjectChecklistPaths(payload);
  const uc = qg?.uiCraft;
  const frontendFiles = Array.isArray(analysis.frontendFiles) ? analysis.frontendFiles : [];
  const shouldAttachUiCraft = Boolean(
    frontendFiles.length > 0 &&
    uc?.enabled !== false &&
    uc?.staticAuditEnabled !== false &&
    !hasEscapeHatch(lastUserInput, '#skip-ui-craft')
  );
  let uiCraftSkillPath = '';
  let uiAuditText = '';
  if (shouldAttachUiCraft) {
    uiCraftSkillPath = resolveUiCraftSkillPath();
    try {
      const auditTargets = resolveAuditTargetsFromPayload(frontendFiles, payload);
      if (auditTargets.length > 0) {
        const mergedFindings = [];
        for (const target of auditTargets) {
          const report = auditFrontendFiles([target.scanPath], { cwd: target.root || undefined });
          if (Array.isArray(report?.findings) && report.findings.length > 0) {
            for (const f of report.findings) {
              mergedFindings.push({
                ...f,
                file: target.displayPath || toDisplayFileLabel(f.file)
              });
            }
          }
        }
        const formatted = formatUiAuditFindings({ findings: mergedFindings }, { maxItems: 6 });
        if (typeof formatted === 'string' && formatted.trim()) {
          uiAuditText = formatted.trim();
        }
      }
    } catch {
      // Fail-Open：静态扫描异常绝不阻断日常代码审查流程
    }
  }

  const hygieneFiles = Array.isArray(analysis.allWrittenFiles) && analysis.allWrittenFiles.length > 0
    ? analysis.allWrittenFiles
    : (Array.isArray(analysis.substantiveFiles) ? analysis.substantiveFiles : []);
  let hygieneAuditText = '';
  if (hygieneFiles.length > 0) {
    try {
      const summary = collectReviewHygieneSummary(hygieneFiles, payload, ctx);
      if (typeof summary === 'string' && summary.trim()) {
        hygieneAuditText = summary.trim();
      }
    } catch {
      // Fail-Open：仓库卫生静态扫描异常绝不阻断日常代码审查流程
    }
  }

  const reason = buildDailyReviewGateReason({
    exitKind,
    analysis,
    minSubstantiveFiles,
    minChangedLines,
    attemptNumber: nextCount,
    maxIntercepts,
    reviewSkillPath,
    checklistPaths,
    frontendFiles,
    uiCraftSkillPath,
    uiAuditText,
    hygieneAuditText
  });

  const isCommit = exitKind === 'commit';
  try {
    const { keys } = loadState({ dataDir, key: conversationId, now });
    const binding = keys[`${conversationId}::relayBinding`];
    recordDailyReviewIntercept(isCommit ? 'interceptedCommit' : 'interceptedStop', {
      dataDir, now: replay?.ts ?? now, conversationId, attemptId, retry: !stored,
      batchKey: [normalizeRawFilePath(resolveWorkspaceHintFromPayload(payload)), analysis.writeAnchor],
      anchored: analysis.anchored,
      version: typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : readInstalledVersion(resolvePluginRootDir(), ''),
      relay: binding?.statePath && !binding.cleared,
      evolution: keys[`${conversationId}::evolveSubmitted`]?.conversationId === conversationId,
      target: `${analysis.substantiveFileCount} 文件 / 约 ${analysis.changedLines} 行`,
      reason: isCommit
        ? `非 Swarm 中大型实质改动未经独立审查即尝试 git commit（第 ${nextCount}/${maxIntercepts} 次拦截）`
        : `非 Swarm 中大型实质改动未经独立审查即尝试收尾（第 ${nextCount}/${maxIntercepts} 次兜底）`
    });
  } catch {
    // 观测不可用不改变门禁决策。
  }

  return {
    decision: isCommit ? 'deny' : 'continue',
    reason: redactCredentialText(reason)
  };
}

/**
 * 出口 A：PreToolUse -> run_command(git commit) 日常代码审查拦截门禁
 */
export function evaluateDailyReviewCommitGate(payload, args, ctx, { getHierarchy } = {}) {
  const commandText = unwrapString(args?.CommandLine ?? args?.command ?? args?.cmd);
  if (!isGitCommitCommand(commandText)) return null;
  return evaluateDailyReviewCore('commit', payload, ctx, { getHierarchy });
}

/**
 * 出口 B：Stop 日常代码审查兜底门禁（覆盖改完不 commit 直接收尾）
 */
export function evaluateDailyReviewStopGate(payload, ctx, { getHierarchy } = {}) {
  return evaluateDailyReviewCore('stop', payload, ctx, { getHierarchy });
}
