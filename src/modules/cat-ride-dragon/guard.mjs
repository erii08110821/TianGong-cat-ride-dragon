/**
 * TianGong cat-ride-dragon hook guards:
 * 1. `evaluateDragonPendingGate`: shared Stop + PreToolUse(git commit) gate for unclosed Codex runs.
 *    - Strictly scoped by exact non-empty `conversationId` (never wildcards empty ID).
 *    - Pending runs from other conversations in the same workspace emit a lightweight non-blocking hint only.
 *    - Supports `#skip-dragon-guard` single-turn bypass (with audit event).
 * 2. `evaluateDragonCoordinatorLockGate`: blocks coordinator `run_command` calling `catdragon dispatch|resume`
 *    when an active engineering blueprint has `coordinatorWriteLocked === true` and `syncBlueprint === false`.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { existsSync } from 'node:fs';
import {
  PENDING_GATE_STATES,
  listPendingRuns,
} from '../../../packages/cat-ride-dragon/src/index.mjs';
import {
  getConversationHierarchy,
  isAutomationHookPayload,
  readQuotaSamples,
} from '../../core/antigravity-db.mjs';
import {
  getBlueprintBinding,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload,
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import {
  getCustomSubagentTypes,
  hasEscapeHatch,
  isConversationInWindDown,
  resolvePolicyWorkspaceRoot,
} from '../quota-guard/helpers.mjs';
import {
  extractFirstProgram,
  splitPipelineStages,
  splitShellSegments,
  tokenizeShellArgs,
} from '../quota-guard/live-verification-guard.mjs';
import { extractWrappedShellInnerCommand } from '../quota-guard/repo-hygiene-guard.mjs';
import { redactDragonText } from './bridge.mjs';

const BLOCKED_COORDINATOR_SUBCOMMANDS = new Set(['dispatch', 'resume']);
const NODE_BINARIES = new Set(['node', 'node.exe', 'bun', 'deno', 'tsx']);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--conditions', '-c', '--env-file', '--env-file-if-exists',
  '--input-type', '--title', '--max-old-space-size', '--inspect',
  '--inspect-brk', '--watch-path', '--test-name-pattern', '--config',
]);
const CATDRAGON_VALUE_FLAGS = new Set([
  '--data-dir', '--conversation-id', '--conversation', '--workspace',
  '--contract', '--verdict', '--run', '--round', '--reason',
]);
const WRAPPED_SHELL_PROGRAMS = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh']);

function isDragonLowQuotaExempt(conversationId, effectiveCtx) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = effectiveCtx || {};
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.enabled || !qg?.quota?.enabled) return false;
  try {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now,
    });
    if (quota?.byok?.active) return false;
    return isConversationInWindDown(conversationId, quota, qg, {
      dataDir,
      now,
      includeSoftFreeze: true,
    });
  } catch {
    return false;
  }
}

function formatRunSummaryList(runs) {
  return runs
    .slice(0, 4)
    .map((r) => `${r.runId} (${r.state}, round ${r.currentRound || 1})`)
    .join(', ');
}

function buildPendingBlockReason(pendingRuns, mode, cliHint = 'node dist/catdragon-cli.mjs') {
  const summary = formatRunSummaryList(pendingRuns);
  const firstRun = pendingRuns[0]?.runId || '<runId>';
  const actionLabel = mode === 'commit' ? 'git commit' : '结束本轮对话';
  return [
    `【天工猫猫骑龙未审结门禁】检测到当前会话仍有未结案 Codex 任务：${summary}。`,
    `在未完成审查放行（approve）、回滚（rollback）或转人工升级（escalate）前，拦截本次 ${actionLabel}：`,
    `- 核查差异与审计：${cliHint} audit --run ${firstRun} --json`,
    `- 审查通过结案：${cliHint} approve --run ${firstRun} --verdict <verdict.json> --json`,
    `- 放弃并两阶段回滚：${cliHint} rollback --run ${firstRun} --json`,
    `- 升级转人工：${cliHint} escalate --run ${firstRun} --reason "<原因>" --json`,
    '（单次跳过请在用户消息中加入 #skip-dragon-guard。）',
  ].join('\n');
}

function buildOtherPendingHint(otherPendingRuns) {
  const summary = formatRunSummaryList(otherPendingRuns);
  const firstRun = otherPendingRuns[0]?.runId || '<runId>';
  return `【猫猫骑龙提示】当前工作区存在其他历史会话的未结案回合（不阻塞本会话）：${summary}。如需处理可运行 catdragon status --run ${firstRun} 或 catdragon rollback --run ${firstRun}。`;
}

/**
 * Evaluates whether the current conversation has unclosed `cat-ride-dragon` runs
 * blocking `Stop` or `PreToolUse(git commit)`.
 *
 * @param {{
 *   payload?: object,
 *   effectiveCtx?: object,
 *   mode?: 'stop' | 'commit',
 *   skipByTag?: boolean,
 *   getHierarchy?: () => object,
 *   dryRun?: boolean
 * }} [params]
 */
export function evaluateDragonPendingGate({
  payload = {},
  effectiveCtx = {},
  mode = 'stop',
  skipByTag = false,
  getHierarchy,
  dryRun = false,
} = {}) {
  const settings = effectiveCtx?.settings;
  const crd = settings?.modules?.catRideDragon;
  if (!settings?.enabled || !crd?.enabled || !crd?.stopGuardEnabled) {
    return null;
  }

  const dataDir = effectiveCtx?.dataDir;
  if (!dataDir) return null;

  const now = effectiveCtx?.now ?? Date.now();
  const appDataDir = effectiveCtx?.appDataDir;
  const conversationId = String(payload?.conversationId || '').trim();

  // Subagent & automation exemptions
  if (conversationId && payload?.rootConversationId && payload.rootConversationId !== conversationId) {
    return null;
  }
  const hierarchy = typeof getHierarchy === 'function'
    ? getHierarchy()
    : (conversationId
        ? getConversationHierarchy(conversationId, {
            appDataDir,
            resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now }),
          })
        : null);
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  // Low-quota exemption to prevent deadlocks during wind-down
  if (conversationId && isDragonLowQuotaExempt(conversationId, effectiveCtx)) {
    return null;
  }

  const listDeps = {
    workspaceKey: (w) => workspaceHash(w, { requireExists: false }),
    now: () => now,
  };

  // Current conversation's own pending runs are queried across ALL workspaces (never scoped to workspacePaths[0]).
  // Strict non-empty exact conversationId match: empty conversationId NEVER wildcard-matches.
  const ownPendingRes = conversationId
    ? listPendingRuns(
        {
          dataDir,
          conversationId,
          includeOtherConversations: false,
        },
        listDeps,
      )
    : { pending: [] };
  const pendingRuns = (ownPendingRes?.pending || []).filter((r) => Boolean(
    conversationId
    && r?.conversationId
    && r.conversationId === conversationId
    && PENDING_GATE_STATES.includes(r.state),
  ));

  // Lightweight non-blocking hints cover all workspace roots in the window, deduplicated by workspace hash & runId.
  const wsCandidates = [
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    payload?.workspaceRoot,
    effectiveCtx?.workspaceRoot,
  ];
  const wsHashes = new Set();
  for (const candidate of wsCandidates) {
    const clean = String(candidate || '').trim();
    if (!clean) continue;
    try {
      const hash = workspaceHash(clean, { requireExists: false });
      if (hash) wsHashes.add(hash);
    } catch {
      // ignore unhashable candidate path
    }
  }
  const seenOtherRunIds = new Set();
  const otherPendingRuns = [];
  for (const wsHash of wsHashes) {
    const hintRes = listPendingRuns(
      {
        dataDir,
        conversationId,
        workspaceKey: wsHash,
        includeOtherConversations: true,
      },
      listDeps,
    );
    for (const r of (Array.isArray(hintRes?.otherPending) ? hintRes.otherPending : [])) {
      if (!r?.runId || seenOtherRunIds.has(r.runId)) continue;
      if (conversationId && r.conversationId === conversationId) continue;
      seenOtherRunIds.add(r.runId);
      otherPendingRuns.push(r);
    }
  }
  const otherHint = otherPendingRuns.length > 0 ? buildOtherPendingHint(otherPendingRuns) : '';

  if (pendingRuns.length === 0) {
    if (!otherHint) return null;
    return {
      blocked: false,
      skipped: false,
      decision: 'allow',
      reason: '',
      hint: redactDragonText(otherHint),
      pendingRuns: [],
      otherPendingRuns,
    };
  }

  const lastUserInput = String(payload?.lastUserInput || '');
  const skipped = Boolean(skipByTag || hasEscapeHatch(lastUserInput, '#skip-dragon-guard'));
  const targetLabel = pendingRuns.map((r) => `${r.runId}:${r.state}`).slice(0, 4).join(', ');
  const eventName = mode === 'commit' ? 'PreToolUse' : 'Stop';

  if (skipped) {
    if (!dryRun) {
      appendEvent({
        ts: now,
        event: eventName,
        rule: 'dragon_pending_guard',
        action: 'skip',
        conversationId,
        target: targetLabel,
        reason: `使用 #skip-dragon-guard 单次跳过猫猫骑龙未审结门禁（${mode}）`,
      }, { dataDir });
    }

    return {
      blocked: false,
      skipped: true,
      decision: 'allow',
      reason: '',
      hint: otherHint ? redactDragonText(otherHint) : '',
      pendingRuns,
      otherPendingRuns,
    };
  }

  const reason = redactDragonText(buildPendingBlockReason(pendingRuns, mode));
  if (!dryRun) {
    appendEvent({
      ts: now,
      event: eventName,
      rule: 'dragon_pending_guard',
      action: mode === 'commit' ? 'deny' : 'continue',
      conversationId,
      target: targetLabel,
      reason: `检测到当前会话存在未审结猫猫骑龙任务（${targetLabel}），已拦截 ${mode}`,
    }, { dataDir });
  }

  return {
    blocked: true,
    skipped: false,
    decision: mode === 'commit' ? 'deny' : 'continue',
    reason,
    hint: otherHint ? redactDragonText(otherHint) : '',
    pendingRuns,
    otherPendingRuns,
  };
}

function findCatDragonSubcommandInTokens(tokens, startIndex = 0) {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (!t || t === '--') continue;
    const lower = t.toLowerCase();
    if (lower.startsWith('--')) {
      if (!lower.includes('=') && CATDRAGON_VALUE_FLAGS.has(lower)) {
        i += 1;
      }
      continue;
    }
    if (lower.startsWith('-')) continue;
    return lower;
  }
  return '';
}

function isCatDragonScriptToken(token) {
  const clean = String(token || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!clean) return false;
  const base = clean.split('/').pop() || '';
  return base === 'catdragon-cli.mjs' || base === 'catdragon.mjs' || base === 'catdragon';
}

function detectBlockedCatDragonSubcommand(commandText, depth = 0) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/catdragon/i.test(raw)) return '';

  for (const seg of splitShellSegments(raw)) {
    for (const stage of splitPipelineStages(seg)) {
      const { program, rest } = extractFirstProgram(stage);
      if (!program) continue;

      if (WRAPPED_SHELL_PROGRAMS.has(program)) {
        const inner = extractWrappedShellInnerCommand(program, rest);
        if (inner) {
          const hit = detectBlockedCatDragonSubcommand(inner, depth + 1);
          if (hit) return hit;
        }
        continue;
      }

      const tokens = tokenizeShellArgs(rest);
      if (program === 'catdragon' || program === 'catdragon-cli') {
        const sub = findCatDragonSubcommandInTokens(tokens, 0);
        if (BLOCKED_COORDINATOR_SUBCOMMANDS.has(sub)) return sub;
        continue;
      }

      if (NODE_BINARIES.has(program)) {
        let idx = (program === 'deno' || program === 'bun') && (tokens[0] || '').toLowerCase() === 'run' ? 1 : 0;
        let scriptIdx = -1;
        for (; idx < tokens.length; idx += 1) {
          const t = String(tokens[idx] || '');
          const lower = t.toLowerCase();
          if (t === '--') break;
          if (lower === '-e' || lower === '--eval' || lower === '-p' || lower === '--print') break;
          if (NODE_VALUE_FLAGS.has(lower)) {
            idx += 1;
            continue;
          }
          if (lower.startsWith('-')) continue;
          scriptIdx = idx;
          break;
        }
        if (scriptIdx >= 0 && isCatDragonScriptToken(tokens[scriptIdx])) {
          const sub = findCatDragonSubcommandInTokens(tokens, scriptIdx + 1);
          if (BLOCKED_COORDINATOR_SUBCOMMANDS.has(sub)) return sub;
        }
      }
    }
  }

  return '';
}

/**
 * Blocks top-level coordinator `run_command` invoking `catdragon dispatch` or `catdragon resume`
 * when an active engineering blueprint has `coordinatorWriteLocked === true` and `syncBlueprint === false`.
 * Allows read/closeout commands (`status`, `audit`, `rollback`, `cancel`, `doctor`, etc.).
 */
export function evaluateDragonCoordinatorLockGate({
  payload = {},
  args,
  effectiveCtx = {},
  getHierarchy,
} = {}) {
  const settings = effectiveCtx?.settings;
  const crd = settings?.modules?.catRideDragon;
  if (!settings?.enabled || !crd?.enabled || crd?.syncBlueprint) {
    return null;
  }

  const effectiveArgs = args && typeof args === 'object' ? args : (payload?.toolCall?.args || {});
  const cmdText = String(effectiveArgs?.CommandLine ?? effectiveArgs?.commandLine ?? effectiveArgs?.command ?? effectiveArgs?.cmd ?? '').trim();
  if (!cmdText) return null;

  const blockedSubcommand = detectBlockedCatDragonSubcommand(cmdText);
  if (!blockedSubcommand) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  if (payload?.rootConversationId && payload.rootConversationId !== conversationId) {
    return null;
  }

  const dataDir = effectiveCtx?.dataDir;
  const appDataDir = effectiveCtx?.appDataDir;
  const now = effectiveCtx?.now ?? Date.now();
  const hierarchy = typeof getHierarchy === 'function'
    ? getHierarchy()
    : getConversationHierarchy(conversationId, {
        appDataDir,
        resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now }),
      });
  if (hierarchy?.self?.isChild) return null;

  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (!wsHint && !binding) return null;

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now,
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (!bp || bp.kind !== 'engineering') return null;
  if (bp.status === 'completed' || bp.status === 'abandoned' || bp.status === 'draft') return null;

  const isOwnerOrPrevRoot = bp.activeConversationId === conversationId
    || (Array.isArray(bp.runtime?.previousRoots) && bp.runtime.previousRoots.includes(conversationId));
  if (!isOwnerOrPrevRoot) return null;
  if (bp.runtime?.coordinatorWriteLocked !== true) return null;

  const reason = [
    `【天工主规划写锁联动】当前会话处于活跃工程蓝图（${bp.id}）主规划写锁生效期且未开启 syncBlueprint，禁止直接通过 run_command 调用 catdragon ${blockedSubcommand} 绕过蓝图切片写锁。`,
    '只读查询与收口命令（status / audit / rollback / cancel / doctor）仍可直接执行；如需派单修改代码，请按工程蓝图切片派工或先结案当前蓝图。',
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'dragon_coordinator_lock',
    action: 'deny',
    conversationId,
    target: `catdragon ${blockedSubcommand} (${bp.id})`,
    reason: `拦截主规划写锁期直接调用 catdragon ${blockedSubcommand}`,
  }, { dataDir });

  return { decision: 'deny', reason };
}
