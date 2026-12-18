/**
 * Complete cat-ride-dragon state machine and command orchestrator.
 * All host-specific capabilities are dependency-injected via `deps` with safe zero-dependency defaults.
 * Zero external dependencies (Node.js built-ins only).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { CodexExecAdapter, killProcessTree, resolveModelSettings } from './adapters/codex-exec.mjs';
import { readCodexUserWhitelist, resolveGitBinary } from './codex-discovery.mjs';
import {
  BLOCKING_SEVERITIES,
  COMPACT_RECEIPT_MAX_BYTES,
  DEFAULT_DAILY_REVIEW,
  DEFAULT_SETTINGS,
  EXIT_CODES,
  PENDING_GATE_STATES,
  RUN_STATES,
  SNAPSHOT_LIMITS,
  TERMINAL_STATES,
} from './constants.mjs';
import {
  clampContractToPolicy,
  getContractReceiptSchema,
  validateReviewVerdict,
  validateTaskContract,
} from './contract.mjs';
import {
  acquireLock,
  cancelActiveRun,
  checkAndRecoverStaleLock,
  getLockPath,
  isProcessAlive,
  readLock,
  releaseLock,
  updateLockChildPid,
} from './lock.mjs';
import { applyUnifiedDiff, extractUnifiedDiff, validatePatchPaths } from './patch.mjs';
import { buildCandidate } from './candidate.mjs';
import { applyWriteback, checkApplied, rollbackWriteback, transactionPending } from './writeback.mjs';
import {
  checkoutGitEnv, digest, requireCheck,
  createWorktree, inspectWorktree, recordWorktreeRound, removeWorktree, roundChanges, worktreeFailure, worktreeOwner,
} from './worktree.mjs';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  defaultWorkspaceKey,
  generateRunId,
  normalizeRelPath,
  readJsonSafe,
  realpathWithParent,
  sha256File,
} from './path-utils.mjs';
import {
  captureBaseline,
  diffBaselineAndAfter,
  isGitWorkspace,
  rollbackRound,
  scanWorkspaceAfter,
} from './snapshot.mjs';
import {
  appendAuditEvent,
  buildIndexEntry,
  findRunById,
  getBaselineDir,
  getRunDir,
  isTrustedEntry,
  listRunsFromIndex,
  readRoundBaseline,
  readRoundReceipt,
  readRunContract,
  readRunState,
  readVerdict,
  setTrustEntry,
  sweepArchivedPendingRuns,
  upsertRunIndex,
  writeRoundBaseline,
  writeRoundReceipt,
  writeRunContract,
  writeRunState,
  writeVerdict,
} from './store.mjs';

const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/i;
const SHELL_META_RE = /(?:&&|\|\||[;|`<>]|\$\()/;
const UNTRUSTED_TAG_RE = /<\s*(\/?)\s*untrusted-source\b/gi;
const ATTR_CTRL_RE = /[\x00-\x1f\x7f-\x9f]/g;

const REDACT_RULES = [
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|$)/g, repl: '[REDACTED_PRIVATE_KEY]' },
  { re: /\b(?:sk-proj-|sk-)[A-Za-z0-9_-]{16,}\b/g, repl: '[REDACTED_API_KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, repl: '[REDACTED_GH_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/g, repl: '[REDACTED_GH_PAT]' },
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, repl: '[REDACTED_GOOGLE_KEY]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, repl: '[REDACTED_AWS_KEY]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, repl: 'Bearer [REDACTED]' },
  { re: /\bconversation:\/\/[0-9a-f-]{8,}/gi, repl: 'conversation://[REDACTED]' },
];

function defaultRedact(input) {
  let text = String(input ?? '');
  for (const rule of REDACT_RULES) {
    text = text.replace(rule.re, rule.repl);
  }
  return text;
}

function defaultWrapUntrusted(text, opts = {}) {
  const source = String(opts.source || 'external')
    .replace(ATTR_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const maxChars = Number.isFinite(Number(opts.maxChars)) && Number(opts.maxChars) > 0
    ? Math.floor(Number(opts.maxChars))
    : 0;
  let body = String(text ?? '');
  if (maxChars > 0 && body.length > maxChars) {
    body = `${body.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  body = body.replace(UNTRUSTED_TAG_RE, '<$1untrusted-source-inner');
  return `<untrusted-source source="${source}">\n${body}\n</untrusted-source>`;
}

function applyRedact(redactFn, value) {
  const res = redactFn(String(value ?? ''));
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object' && typeof res.text === 'string') return res.text;
  return String(res ?? '');
}

/**
 * Creates the default dependency container for `cat-ride-dragon-core`.
 * Every capability can be overridden by the host (e.g., TianGong bridge).
 */
export function createDefaultDeps(overrides = {}) {
  return {
    resolveEffectivePolicy: async () => ({
      globalEnabled: true,
      catRideDragon: { ...DEFAULT_SETTINGS },
      dailyReview: { ...DEFAULT_DAILY_REVIEW },
    }),
    redact: defaultRedact,
    wrapUntrusted: defaultWrapUntrusted,
    hygieneAudit: async () => ({
      ok: true,
      findings: [],
      skipped: true,
      reason: 'no_hygiene_auditor_injected',
    }),
    workspaceKey: (workspace) => defaultWorkspaceKey(workspace),
    isCoordinatorWriteLocked: () => false,
    checkLowQuota: async () => ({
      blocked: false,
      mode: 'normal',
      reason: '',
    }),
    now: () => Date.now(),
    adapter: null,
    platform: process.platform,
    env: process.env,
    codexHome: undefined,
    homeDir: homedir(),
    gitBin: undefined,
    limits: SNAPSHOT_LIMITS,
    runVerifyCommand: null,
    isProcessAlive,
    killProcessTree,
    getProcessStartTime: undefined,
    readCodexUserWhitelist,
    ...overrides,
  };
}

function mergeDeps(deps) {
  if (!deps) return createDefaultDeps();
  return createDefaultDeps(deps);
}

// Synchronous host preflight. Check before policy loading (which can migrate
// repo files), after async calls, and after a potentially slow snapshot.
function blueprintCall(d, op, { dataDir, contract, state, attemptId, rollback, changes, model }) {
  try {
    const ref = attemptId || state?.blueprint?.attemptId;
    if (ref && typeof d.blueprintAction === 'function') {
      const result = d.blueprintAction(op, { dataDir, contract, state, attemptId: ref, rollback, changes, model });
      if (result?.ok === true) return result;
      return needsHuman(result?.code || 'blueprint_reconciliation_required');
    }
  } catch { /* A missing host decision never authorizes an external write. */ }
  return needsHuman('blueprint_authorization_unavailable');
}

function writeDenial(d, dataDir, contract, { state, wsHash, conversationId, attemptId, rollback, changes, model } = {}) {
  if (attemptId || state?.blueprint || contract.blueprint) {
    if (state && (!state.blueprint || !contract.blueprint || state.workspace !== contract.workspace
      || d.workspaceKey(contract.workspace) !== wsHash)) return needsHuman('blueprint_binding_mismatch');
    const decision = blueprintCall(d, state ? 'check' : 'probe',
      { dataDir, contract, state, attemptId, rollback, changes, model });
    return decision.ok ? null : decision;
  }
  if (d.isCoordinatorWriteLocked({
    dataDir,
    workspaces: [contract.workspace, state?.workspace],
    conversationIds: [contract.conversationId, state?.conversationId, conversationId],
  })) {
    return {
      ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'coordinator_write_locked',
      message: 'Engineering blueprint write lock active. External dispatch, resume and apply require authorization.',
    };
  }
  if (state && (state.workspace !== contract.workspace || d.workspaceKey(contract.workspace) !== wsHash)) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'workspace_mismatch' };
  }
  return null;
}

function getAdapter(d) {
  if (d.adapter) return d.adapter;
  return new CodexExecAdapter();
}

function normalizePolicy(raw) {
  const globalEnabled = raw?.globalEnabled
    ?? raw?.effective?.enabled
    ?? raw?.settings?.enabled
    ?? raw?.enabled
    ?? true;

  const crd = raw?.catRideDragon
    || raw?.modules?.catRideDragon
    || raw?.effective?.modules?.catRideDragon
    || raw?.settings?.modules?.catRideDragon
    || {};

  const dr = raw?.dailyReview
    || raw?.modules?.dailyReview
    || raw?.effective?.modules?.dailyReview
    || raw?.settings?.modules?.dailyReview
    || {};

  const policy = {
    ...DEFAULT_SETTINGS,
    ...crd,
    extraDenyReadGlobs: Array.isArray(crd.extraDenyReadGlobs) ? [...crd.extraDenyReadGlobs] : [],
  };
  const dailyReview = {
    minSubstantiveFiles: Number.isFinite(Number(dr.minSubstantiveFiles))
      ? Math.max(1, Math.floor(Number(dr.minSubstantiveFiles)))
      : DEFAULT_DAILY_REVIEW.minSubstantiveFiles,
    minChangedLines: Number.isFinite(Number(dr.minChangedLines))
      ? Math.max(1, Math.floor(Number(dr.minChangedLines)))
      : DEFAULT_DAILY_REVIEW.minChangedLines,
  };

  return { globalEnabled: Boolean(globalEnabled), policy, dailyReview };
}

function persistStateAndIndex(dataDir, state, summaryText = '') {
  writeRunState(dataDir, state.wsHash, state.runId, state);
  upsertRunIndex(dataDir, buildIndexEntry(state, summaryText));
}

function makeStaleRecoverHandler(dataDir, wsHash, nowIso) {
  return (staleLock, info) => {
    if (!staleLock?.runId) return;
    const oldState = readRunState(dataDir, wsHash, staleLock.runId);
    if (!oldState || TERMINAL_STATES.includes(oldState.state)) return;
    if (!oldState.blueprintHandoff || oldState.state !== RUN_STATES.APPLIED) oldState.state = RUN_STATES.FAILED;
    oldState.reason = 'stale_lock_recovered';
    oldState.staleRecovery = { ...info, recoveredAt: nowIso };
    oldState.updatedAt = nowIso;
    persistStateAndIndex(dataDir, oldState, 'Recovered from stale workspace lock.');
    appendAuditEvent(getRunDir(dataDir, wsHash, staleLock.runId), {
      type: 'stale_lock_recovered',
      ...info,
    });
  };
}

function needsHuman(reason) {
  return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason };
}

function checkoutFailed(error, state, dataDir, runDir, d) {
  const result = worktreeFailure(error);
  state.state = RUN_STATES.FAILED;
  state.reason = result.reason;
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state, result.message);
  appendAuditEvent(runDir, { type: 'worktree_failed', reason: state.reason });
  return { ...result, runId: state.runId, state: state.state };
}

function isolated(state, contract) {
  return state.workspaceMode === 'worktree' || contract?.workspaceMode === 'worktree' || Boolean(state.baseCommit);
}

function worktreeContext(dataDir, found, contract, policy, d) {
  const { state, wsHash, runDir } = found;
  return {
    dataDir, state, wsHash, runDir, runId: state.runId, contract,
    gitBin: d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command,
    globs: policy.extraDenyReadGlobs, policy, limits: { ...SNAPSHOT_LIMITS, ...d.limits },
  };
}

function lifecycleLock(dataDir, wsHash, runId, d) {
  const nowMs = d.now();
  return acquireLock({
    dataDir, wsHash, runId, nowMs, lifecycle: true,
    isAlive: d.isProcessAlive, getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree, onRecover: makeStaleRecoverHandler(dataDir, wsHash, new Date(nowMs).toISOString()),
  });
}

// Serialize inspection and disposal with dispatch/resume. A lock holder can
// change during async policy resolution: always reread state under the lock.
async function withWorktree(dataDir, runId, found, d, operation, writing = false) {
  const { wsHash, runDir } = found;
  const lock = lifecycleLock(dataDir, wsHash, runId, d);
  if (!lock.ok) return needsHuman('lock_conflict');
  try {
    const state = readRunState(dataDir, wsHash, runId);
    const contract = readRunContract(runDir);
    if (state?.runId !== runId || state.wsHash !== wsHash || state.workspaceMode !== 'worktree'
        || contract?.workspaceMode !== 'worktree' || contract.runId !== runId
        || state.workspace !== contract.workspace || d.workspaceKey(contract.workspace) !== wsHash) {
      return needsHuman('worktree_binding_mismatch');
    }
    const protectedAction = writing === true || (writing === 'rollback' && transactionPending({ state, runDir }));
    if (protectedAction) {
      const denial = writeDenial(d, dataDir, contract, { state, wsHash, rollback: writing === 'rollback' });
      if (denial) return denial;
    }
    const effective = normalizePolicy(await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }));
    const { policy } = effective;
    requireCheck(digest(readRunState(dataDir, wsHash, runId)) === digest(state)
      && digest(readRunContract(runDir)) === digest(contract), 'worktree_run_changed');
    const ctx = worktreeContext(dataDir, { state, wsHash, runDir }, contract, policy, d);
    ctx.lockPath = lock.lockPath;
    ctx.rollback = writing === 'rollback';
    ctx.dailyReview = effective.dailyReview;
    ctx.authorize = () => {
      const active = readLock(lock.lockPath);
      requireCheck(active?.runId === runId && active.runnerPid === process.pid && active.lifecycle, 'lock_conflict');
      const denial = writeDenial(d, dataDir, contract, ctx);
      requireCheck(!denial, denial?.reason);
      requireCheck(effective.globalEnabled && policy.enabled, 'disabled');
      requireCheck(isTrustedEntry(dataDir, wsHash), 'workspace_untrusted');
      requireCheck(contract.sandbox === 'workspace-write' && clampContractToPolicy(contract, policy).ok, 'policy_violation');
      requireCheck(digest(readRunContract(runDir)) === digest(contract), 'worktree_binding_mismatch');
    };
    if (protectedAction) ctx.authorize();
    return await operation(ctx, policy);
  } catch (error) {
    return worktreeFailure(error);
  } finally {
    releaseLock(lock.lockPath, { runId });
  }
}

function cleanupCheckout(ctx, d) {
  const { state, runId, dataDir, runDir } = ctx;
  if (![RUN_STATES.APPROVED, RUN_STATES.ROLLED_BACK].includes(state.state)) return needsHuman('worktree_not_terminal');
  if (state.cleanupStatus === 'cleaned') {
    return { ok: true, exitCode: EXIT_CODES.OK, runId, state: state.state, cleanupStatus: 'cleaned' };
  }
  try {
    removeWorktree(ctx);
    state.cleanupStatus = 'cleaned';
    state.cleanupReason = '';
  } catch (error) {
    state.cleanupStatus = 'pending';
    state.cleanupReason = worktreeFailure(error).reason;
  }
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: 'worktree_cleanup', status: state.cleanupStatus, reason: state.cleanupReason });
  return {
    ...(state.cleanupReason ? needsHuman(state.cleanupReason) : { ok: true, exitCode: EXIT_CODES.OK }),
    runId, state: state.state, cleanupStatus: state.cleanupStatus,
  };
}

async function discardCheckout(ctx, policy, d, opts) {
  const { state, dataDir, runDir, runId } = ctx;
  if (state.blueprint && state.state === RUN_STATES.ROLLED_BACK && !state.applied && !state.blueprintAborted) {
    const retry = blueprintCall(d, 'abort', ctx);
    if (!retry.ok) return retry;
    state.blueprintAborted = true;
    persistStateAndIndex(dataDir, state);
    return cleanupCheckout(ctx, d);
  }
  if (TERMINAL_STATES.includes(state.state) && state.state !== RUN_STATES.APPROVED) return needsHuman('already_terminal');
  let undo = { restored: [], removed: [], partialFiles: [] };
  if (transactionPending(ctx)) {
    if (opts.round != null || opts.force) return needsHuman('worktree_whole_rollback_required');
    undo = rollbackWriteback(ctx, ctx.authorize, state.blueprint ? () => {
      const revoke = blueprintCall(d, 'prepareUndo', ctx);
      requireCheck(revoke.ok, revoke.reason);
    } : null);
    if (undo.partialFiles.length) return interruptedWrite(ctx, d, undo);
    state.applied = false;
    state.sourceVerified = false;
  } else if (state.state === RUN_STATES.APPLIED || state.state === RUN_STATES.APPROVED) {
    return needsHuman('worktree_journal_mismatch');
  }
  if (opts.round != null) {
    if (opts.round !== state.currentRound || state.state !== RUN_STATES.SCOPE_VIOLATION || opts.terminate) {
      return needsHuman('worktree_whole_rollback_required');
    }
    const scan = inspectWorktree(ctx);
    const receipt = readRoundReceipt(runDir, opts.round);
    if (scan.busy || !receipt?.changes?.length || scan.changes.some(c => c.staged)
        || receipt.changes.some(c => c.protectedOrSensitive)) return needsHuman('worktree_whole_rollback_required');
    const rb = rollbackRound({
      workspace: scan.root, isGit: true, hasHead: true, gitBin: ctx.gitBin, changes: receipt.changes,
      baselineDir: getBaselineDir(dataDir, ctx.wsHash, runId, opts.round), limits: d.limits, platform: d.platform,
    });
    if (!rb.ok) return rb;
    const restored = inspectWorktree(ctx, { afterRun: true });
    if (restored.fingerprint !== receipt.beforeFingerprint) return needsHuman('worktree_restore_mismatch');
    state.worktreeFingerprint = restored.fingerprint;
    const reverted = getRevertedSet(state);
    reverted.add(opts.round);
    state.revertedRounds = [...reverted];
    state.activeBaseRound = computeNextActiveBaseRound(getActiveBaseRound(state), reverted);
    state.state = RUN_STATES.SCOPE_REVERTED;
    state.reason = 'scope_reverted';
    state.updatedAt = new Date(d.now()).toISOString();
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'scope_reverted', round: opts.round });
    return { ...rb, runId, state: state.state };
  }
  // Persist the terminal decision before attempting disposal.
  state.state = RUN_STATES.ROLLED_BACK;
  state.reason = state.writebackDigest ? 'worktree_restored' : 'worktree_discarded';
  if (state.cleanupStatus !== 'cleaned') state.cleanupStatus = 'pending';
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: 'rolled_back', reason: state.reason });
  if (state.blueprint) {
    const aborted = blueprintCall(d, 'abort', ctx);
    if (!aborted.ok) return aborted;
    state.blueprintAborted = true;
    persistStateAndIndex(dataDir, state);
  }
  const result = cleanupCheckout(ctx, d);
  const warnings = [];
  const threadDeleted = result.ok && await maybeDeleteThreadOnClose(state, policy, getAdapter(d), d, runDir, warnings);
  if (threadDeleted) persistStateAndIndex(dataDir, state);
  return { ...result, warnings, threadDeleted, ...undo, conflicts: [] };
}

function reviewCoverage(verdict, changedFiles, totalLines, dailyReview) {
  // Coverage check: every changed file must be recorded as inspected or inapplicable.
  const coverageMap = new Map();
  for (const c of verdict.coverage) {
    coverageMap.set(normalizeRelPath(c.file), c.state);
  }
  const missingFiles = [];
  const blockedFiles = [];
  for (const file of changedFiles) {
    const norm = normalizeRelPath(file);
    const st = coverageMap.get(norm);
    if (!st) missingFiles.push(norm);
    else if (st === 'blocked') blockedFiles.push(norm);
  }
  if (missingFiles.length > 0 || blockedFiles.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      reason: 'incomplete_coverage',
      missingFiles,
      blockedFiles,
      message: 'ReviewVerdict.coverage must mark every changed file as inspected or inapplicable.',
    };
  }

  // Q4 threshold check: independent reviewerRef required once cumulative threshold is met.
  const substantiveFiles = changedFiles.filter((f) => !LOCKFILE_RE.test(f)).length;
  const needsIndependent = substantiveFiles >= dailyReview.minSubstantiveFiles
    || totalLines >= dailyReview.minChangedLines;
  if (needsIndependent && !verdict.reviewerRef) {
    return {
      ok: false,
      exitCode: EXIT_CODES.NEEDS_HUMAN,
      reason: 'independent_reviewer_required',
      threshold: dailyReview,
      actual: { substantiveFiles, totalLines },
      message: `Change meets review threshold (${dailyReview.minSubstantiveFiles} files / ${dailyReview.minChangedLines} lines); independent reviewerRef is required.`,
    };
  }
  return { ok: true, substantiveFiles };
}

function interruptedWrite(ctx, d, undo) {
  const { state, dataDir, runDir, runId } = ctx;
  state.state = RUN_STATES.FAILED;
  state.sourceVerified = false;
  state.reason = undo.partialFiles.length ? 'worktree_partial_restore' : 'worktree_write_interrupted';
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: state.reason, ...undo });
  return { ok: false, exitCode: EXIT_CODES.WARNING, runId, state: state.state, reason: state.reason, ...undo };
}

// CLI JSONL may render the platform shell around a simple verification
// command. Match the whole invocation, never a substring of a script.
export function receiptCommand(command) {
  const raw = String(command || '').trim();
  const posix = raw.match(/^\/(?:usr\/)?bin\/(?:bash|sh|zsh) -l?c (['"])([a-z0-9_.\/-]+(?: [a-z0-9_.\/-]+)*)\1$/i);
  if (posix) return posix[2];
  // Windows exec JSONL doubles path separators. Only canonical shells are eligible,
  // including the redacted PowerShell path shipped with the desktop runtime.
  const ps = raw.match(/^(?:"([^"]+)"|([^"']+?)) (?:-NoProfile )?-Command (['"])([a-z0-9_.\/-]+(?: [a-z0-9_.\/-]+)*)\3$/i);
  if (!ps) return raw;
  const shell = (ps[1] || ps[2]).replaceAll('\\\\', '\\').toLowerCase();
  const known = [
    'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
    'c:\\program files\\powershell\\7\\pwsh.exe',
    'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
    '<user_home>\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe',
  ];
  return known.includes(shell) ? ps[4] : raw;
}

function checkCheckoutReview(ctx, candidate, raw) {
  const { runId, contract, state, runDir, dailyReview } = ctx;
  const round = state.currentRound;
  const validated = validateReviewVerdict(raw);
  const v = validated.verdict;
  requireCheck(validated.ok && v.decision === 'approve' && v.runId === runId && v.round === round
    && v.candidateDigest === candidate.candidateDigest, 'worktree_verdict_mismatch');
  requireCheck(!v.findings.some(f => BLOCKING_SEVERITIES.has(f.severity)), 'blocking_findings_present');
  requireCheck(new Set(v.coverage.map(c => c.file)).size === v.coverage.length, 'incomplete_coverage');
  const coverage = reviewCoverage(v, candidate.changes.map(c => c.path), candidate.diffStat.totalLines, dailyReview);
  requireCheck(coverage.ok, coverage.reason);
  const receipt = readRoundReceipt(runDir, round);
  requireCheck(receipt?.runId === runId && receipt.round === round && digest(receipt) === state.roundReceiptDigest
    && receipt.state === RUN_STATES.IN_REVIEW && receipt.status === 'completed' && receipt.processExitCode === 0
    && !receipt.scopeViolations.length && !receipt.commandReceiptDiscrepancy, 'worktree_incomplete_receipt');
  const latest = new Map(receipt.commandReceipts.map(r => [receiptCommand(r.command), r]));
  requireCheck(contract.verifyCommands.length && contract.verifyCommands.every(cmd => {
    const result = latest.get(cmd.trim());
    return tokenizeSimpleCommand(cmd).ok && result?.ok && result.exitCode === 0 && result.status === 'completed';
  }), 'missing_verification_receipt');
  const path = join(runDir, candidate.patchFile);
  requireCheck(existsSync(path) && sha256File(path) === candidate.patchSha256, 'worktree_review_patch_mismatch');
  return v;
}

function passedSourceVerification(ctx, candidate) {
  const { state, contract, runDir } = ctx;
  const evidence = readJsonSafe(join(runDir, 'source-verification.json')).value;
  return state.sourceVerified && evidence && digest(evidence) === state.verificationDigest
    && evidence.candidateDigest === candidate.candidateDigest && evidence.runId === state.runId
    && evidence.round === state.currentRound && evidence.results.length === contract.verifyCommands.length
    && evidence.results.every((r, i) => r.command === contract.verifyCommands[i] && r.ok === true && r.exitCode === 0);
}

async function verifySource(ctx, d, candidate) {
  const { state, runId, dataDir, runDir, contract } = ctx;
  state.sourceVerified = false;
  state.verificationDigest = null;
  state.reason = 'source_verification_pending';
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);
  const results = [];
  for (const command of contract.verifyCommands) {
    ctx.authorize();
    let result;
    try {
      result = await (d.runVerifyCommand || execVerifyCommandDefault)(command, {
        workspace: contract.workspace, env: { ...checkoutGitEnv(), GIT_OPTIONAL_LOCKS: '0' },
        timeoutMs: Math.min(120000, contract.timeoutSec * 1000),
        onSpawn: childPid => updateLockChildPid(ctx.lockPath, { runId, childPid }),
      });
    } catch {
      result = null;
    } finally {
      updateLockChildPid(ctx.lockPath, { runId, childPid: null });
    }
    results.push({ command, exitCode: result?.exitCode ?? null,
      ok: result?.command === command && result.ok === true && result.exitCode === 0,
      outputExcerpt: applyRedact(d.redact, String(result?.outputExcerpt || '').slice(0, 500)) });
  }
  const evidence = { runId, round: state.currentRound, candidateDigest: candidate.candidateDigest, results };
  atomicWriteJsonSync(join(runDir, 'source-verification.json'), evidence);
  const effective = normalizePolicy(await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }));
  requireCheck(effective.globalEnabled && digest(effective.policy) === digest(ctx.policy)
    && digest(readRunState(dataDir, ctx.wsHash, runId)) === digest(state), 'worktree_run_changed');
  ctx.authorize();
  inspectWorktree(ctx);
  checkApplied(ctx, candidate);
  state.sourceVerified = results.length > 0 && results.every(r => r.ok);
  state.verificationDigest = digest(evidence);
  state.reason = state.sourceVerified ? '' : 'verification_failed';
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: 'source_verification', ok: state.sourceVerified, digest: state.verificationDigest });
  return { ok: state.sourceVerified, exitCode: state.sourceVerified ? EXIT_CODES.OK : EXIT_CODES.ERROR,
    runId, state: state.state, reason: state.reason, candidateDigest: candidate.candidateDigest, verifyReceipts: results };
}

async function integrateCheckout(ctx, opts, d, approving) {
  const { state, runDir, dataDir, runId, policy } = ctx;
  if (opts.force || opts.verifyResults != null || (opts.round != null && opts.round !== state.currentRound)
      || (!approving && opts.verify !== true)) return needsHuman('worktree_verify_required');
  if (state.blueprintHandoff && (!approving || digest(validateReviewVerdict(opts.verdict).verdict || null) !== state.blueprintHandoff)) {
    return needsHuman('blueprint_reconciliation_required');
  }
  if (state.blueprintDelivery && state.state === RUN_STATES.APPROVED && approving) {
    const replay = blueprintCall(d, 'replay', ctx);
    if (!replay.ok) return replay;
    return { ...cleanupCheckout(ctx, d), deliveryRef: replay.deliveryRef };
  }
  const applied = state.state === RUN_STATES.APPLIED && state.applied;
  if (!applied && (approving || state.state !== RUN_STATES.IN_REVIEW || transactionPending(ctx))) {
    return needsHuman('worktree_writeback_required');
  }
  const scan = inspectWorktree(ctx);
  const candidate = buildCandidate(ctx, scan);
  const verdict = checkCheckoutReview(ctx, candidate, opts.verdict);
  ctx.changes = candidate.changes;
  ctx.authorize();
  if (applied) {
    checkApplied(ctx, candidate);
  } else {
    atomicWriteJsonSync(join(runDir, 'writeback-review.json'), verdict);
    const undo = applyWriteback(ctx, scan, candidate, ctx.authorize, () => persistStateAndIndex(dataDir, state));
    if (undo) return interruptedWrite(ctx, d, undo);
    state.state = RUN_STATES.APPLIED;
    state.applied = true;
    state.changedFileCount = candidate.changes.length;
    state.appliedAt = new Date(d.now()).toISOString();
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'worktree_applied', candidateDigest: candidate.candidateDigest });
  }
  if (!approving) return verifySource(ctx, d, candidate);
  if (!passedSourceVerification(ctx, candidate)) return needsHuman('verification_failed');
  ctx.authorize();
  writeVerdict(runDir, state.currentRound, verdict);
  if (state.blueprint) {
    state.blueprintHandoff = digest(verdict);
    state.reason = 'blueprint_reconciliation_required';
    persistStateAndIndex(dataDir, state);
    const handoff = blueprintCall(d, 'deliver', ctx);
    if (!handoff.ok || !handoff.deliveryRef) return needsHuman(handoff.reason || state.reason);
    state.blueprintDelivery = handoff.deliveryRef;
    state.reason = '';
  }
  state.state = RUN_STATES.APPROVED;
  state.reviewerRef = verdict.reviewerRef;
  state.approvedAt = state.updatedAt = new Date(d.now()).toISOString();
  state.cleanupStatus = 'pending';
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: 'approved', candidateDigest: candidate.candidateDigest, reviewerRef: verdict.reviewerRef });
  const result = cleanupCheckout(ctx, d);
  const warnings = [];
  const threadDeleted = result.ok && await maybeDeleteThreadOnClose(state, policy, getAdapter(d), d, runDir, warnings);
  if (threadDeleted) persistStateAndIndex(dataDir, state);
  return { ...result, warnings, threadDeleted, ...(state.blueprintDelivery ? { deliveryRef: state.blueprintDelivery } : {}) };
}

async function auditCheckout(ctx, opts, d) {
  if (opts.cleanup) return cleanupCheckout(ctx, d);
  const { state, runId, runDir } = ctx;
  const round = opts.round ?? state.currentRound;
  const receipt = readRoundReceipt(runDir, round);
  if (round !== state.currentRound || state.cleanupStatus === 'cleaned') {
    if (opts.hygiene || !receipt) return needsHuman('worktree_round_unavailable');
    return { ok: true, exitCode: EXIT_CODES.OK, runId, round, state: state.state, historical: true,
      changedFiles: receipt.changedFiles, scopeViolations: receipt.scopeViolations, diffStat: receipt.diffStat };
  }
  const scan = inspectWorktree(ctx, { afterRun: true });
  const changedFiles = scan.changes.map(c => c.path);
  const violations = [...(receipt?.scopeViolations || [])];
  const unexpected = scan.fingerprint !== state.worktreeFingerprint;
  if (unexpected) violations.push({ path: '*', reason: 'worktree_unexpected_changes' });
  const hygiene = opts.hygiene
    ? await d.hygieneAudit({ workspace: scan.root, files: changedFiles, dataDir: ctx.dataDir }) : null;
  let review = {};
  if (!violations.length && changedFiles.length && [RUN_STATES.IN_REVIEW, RUN_STATES.APPLIED].includes(state.state)) {
    try {
      const current = opts.hygiene ? inspectWorktree(ctx) : scan;
      const { patch, patchFile, patchSha256, candidateDigest, diffStat } = buildCandidate(ctx, current);
      atomicWriteFileSync(join(runDir, patchFile), patch);
      review = { candidateDigest, patchFile, patchSha256, diffStat };
    } catch (error) {
      review = { reason: worktreeFailure(error).reason };
      violations.push({ path: '*', reason: review.reason });
    }
  }
  // Never replace the trusted round receipt or its cleanup fingerprint on audit.
  return {
    ok: !violations.length, exitCode: violations.length ? EXIT_CODES.WARNING : EXIT_CODES.OK,
    runId, round, state: state.state, changedFiles, changes: scan.changes, scopeViolations: violations,
    diffStat: receipt?.diffStat, commandReceipts: receipt?.commandReceipts || [], hygiene, ...review,
    ...(unexpected ? { reason: 'worktree_unexpected_changes' } : {}),
  };
}

function buildRoundPrompt({ contract, verdict, round, redact }) {
  const sections = [
    `# Task Contract (Round ${round}/${contract.maxRounds})`,
    `Mode: ${contract.workspaceMode} | Sandbox: ${contract.workspaceMode === 'patch-only' ? 'read-only' : contract.sandbox}`,
    '',
    '## Goal',
    applyRedact(redact, contract.goal),
    '',
    '## Allowed Write Scopes (STRICT — do NOT modify files outside these paths)',
    ...contract.writeScopes.map((s) => `- ${s}`),
  ];

  if (contract.readOnlyScopes.length > 0) {
    sections.push('', '## Read-Only Scopes', ...contract.readOnlyScopes.map((s) => `- ${s}`));
  }
  if (contract.workspaceMode === 'worktree') {
    sections.push('', 'Work only in this detached checkout. Do not commit or change Git metadata. Report missing dependencies without copying from the source.');
  }
  if (contract.contextFiles.length > 0) {
    sections.push('', '## Context Files', ...contract.contextFiles.map((s) => `- ${s}`));
  }
  if (contract.constraints.length > 0) {
    sections.push('', '## Constraints', ...contract.constraints.map((c) => `- ${applyRedact(redact, c)}`));
  }
  if (contract.acceptanceCriteria.length > 0) {
    sections.push('', '## Acceptance Criteria', ...contract.acceptanceCriteria.map((a) => `- ${applyRedact(redact, a)}`));
  }
  if (contract.verifyCommands.length > 0 && contract.workspaceMode !== 'patch-only') {
    sections.push('', '## Verification Commands', ...contract.verifyCommands.map((v) => `- ${applyRedact(redact, v)}`));
  }

  if (verdict && Array.isArray(verdict.findings) && verdict.findings.length > 0) {
    sections.push('', '## Required Fixes From Previous Review');
    verdict.findings.forEach((f, idx) => {
      sections.push(
        `${idx + 1}. [${f.severity.toUpperCase()}] ${f.file}:${f.line}`,
        `   - Trigger: ${applyRedact(redact, f.trigger)}`,
        `   - Impact: ${applyRedact(redact, f.impact)}`,
        `   - Required Fix: ${applyRedact(redact, f.requiredFix)}`,
      );
    });
  }

  sections.push(
    '',
    '## Hard Rules',
    '- Do NOT run git commit, git push, or git reset.',
    '- Do NOT touch .git/**, .tiangong/**, .agents/**, .codex/**, .gemini/**, or secret/credential files.',
    '- Report real command exit codes accurately; do not silently mock or swallow errors.',
  );

  if (contract.workspaceMode === 'patch-only') {
    sections.push(
      '- You are running in read-only patch-only mode. Output ONLY a single valid unified diff (no extra prose) matching the workspace files inside writeScopes.',
    );
  } else {
    sections.push(
      '- Return a JSON object strictly matching the supplied --output-schema.',
    );
  }

  return `${sections.join('\n')}\n`;
}

function redactContractForDisk(contract, redact) {
  return {
    ...contract,
    goal: applyRedact(redact, contract.goal),
    constraints: contract.constraints.map((c) => applyRedact(redact, c)),
    acceptanceCriteria: contract.acceptanceCriteria.map((a) => applyRedact(redact, a)),
    verifyCommands: contract.verifyCommands.map((v) => applyRedact(redact, v)),
  };
}

function buildCompactReceipt(fullReceipt, { runId, round, redact, wrapUntrusted }) {
  const source = `dragon:${runId}:r${round}`;
  const rawSummary = applyRedact(redact, fullReceipt.summary || '');

  const make = ({ summaryChars, maxFiles, maxCmds, maxViolations, maxUnresolved, truncated }) => {
    const wrappedSummary = rawSummary
      ? wrapUntrusted(rawSummary, { source, maxChars: summaryChars, preamble: '' })
      : '';
    return {
      runId: fullReceipt.runId,
      round: fullReceipt.round,
      threadId: fullReceipt.threadId || '',
      state: fullReceipt.state,
      status: fullReceipt.status,
      ...(fullReceipt.reason ? { reason: fullReceipt.reason } : {}),
      summary: wrappedSummary,
      diffStat: fullReceipt.diffStat,
      changedFiles: (fullReceipt.changedFiles || []).slice(0, maxFiles),
      scopeViolations: (fullReceipt.scopeViolations || []).slice(0, maxViolations).map((v) => ({
        path: v.path,
        reason: v.reason,
      })),
      commandReceipts: (fullReceipt.commandReceipts || []).slice(0, maxCmds).map((c) => ({
        command: String(c.command || '').slice(0, 80),
        exitCode: c.exitCode,
        ok: c.ok,
      })),
      ...(fullReceipt.commandReceiptDiscrepancy ? { commandReceiptDiscrepancy: true } : {}),
      unresolved: (fullReceipt.unresolved || []).slice(0, maxUnresolved).map((u) => applyRedact(redact, u).slice(0, 120)),
      durationMs: fullReceipt.durationMs,
      artifactsDir: fullReceipt.artifactsDir,
      ...(fullReceipt.patchFile ? { patchFile: fullReceipt.patchFile } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  };

  const budgets = [
    { summaryChars: 240, maxFiles: 12, maxCmds: 6, maxViolations: 6, maxUnresolved: 4, truncated: false },
    { summaryChars: 140, maxFiles: 6, maxCmds: 4, maxViolations: 4, maxUnresolved: 2, truncated: true },
    { summaryChars: 80, maxFiles: 3, maxCmds: 2, maxViolations: 2, maxUnresolved: 1, truncated: true },
    { summaryChars: 40, maxFiles: 0, maxCmds: 0, maxViolations: 1, maxUnresolved: 0, truncated: true },
    { summaryChars: 0, maxFiles: 0, maxCmds: 0, maxViolations: 0, maxUnresolved: 0, truncated: true },
  ];

  let chosen = make(budgets[budgets.length - 1]);
  for (const b of budgets) {
    const candidate = make(b);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
      chosen = candidate;
      break;
    }
  }
  return chosen;
}

function hasSameRootCause(prevVerdict, nextVerdict) {
  if (!prevVerdict || !Array.isArray(prevVerdict.findings) || !Array.isArray(nextVerdict?.findings)) {
    return false;
  }
  const prevKeys = new Set(prevVerdict.findings.map((f) => `${f.severity}|${f.file}|${f.line}`));
  return nextVerdict.findings.some((f) => prevKeys.has(`${f.severity}|${f.file}|${f.line}`));
}

function tokenizeSimpleCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return { ok: false, error: 'Empty verify command.' };
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        current += s[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (SHELL_META_RE.test(two) || SHELL_META_RE.test(ch)) {
      return { ok: false, error: `Shell operator is forbidden in automatic verify command (run manually or inject runVerifyCommand): ${cmd}` };
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) return { ok: false, error: 'Unterminated quote in verify command.' };
  if (current) tokens.push(current);
  if (tokens.length === 0) return { ok: false, error: 'Empty verify command.' };
  return { ok: true, argv: tokens };
}

function execVerifyCommandDefault(command, { workspace, env, timeoutMs = 120000, onSpawn }) {
  const parsed = tokenizeSimpleCommand(command);
  if (!parsed.ok) {
    return Promise.resolve({ command, ok: false, exitCode: null, error: parsed.error, outputExcerpt: '' });
  }
  const [rawBin, ...args] = parsed.argv;
  const bin = rawBin === 'node' ? process.execPath : rawBin;
  return new Promise((resolvePromise) => {
    let output = '';
    let settled = false;
    let child;
    try {
      child = spawn(bin, args, {
        cwd: workspace,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolvePromise({ command, ok: false, exitCode: null, error: err.message, outputExcerpt: '' });
      return;
    }
    let timedOut = false;
    if (child.pid && onSpawn) {
      try {
        if (!onSpawn(child.pid)) throw new Error('Lock lost');
      } catch {
        timedOut = true;
        killProcessTree(child.pid);
      }
    }
    const timer = setTimeout(() => {
      if (!settled && child.pid) {
        timedOut = true;
        killProcessTree(child.pid);
      }
    }, timeoutMs);
    const append = (d) => {
      if (output.length < 4096) output += d.toString('utf8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ command, ok: false, exitCode: null, error: err.message, outputExcerpt: output.slice(0, 1000) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ command, ok: !timedOut && code === 0, exitCode: code, outputExcerpt: output.slice(0, 1000) });
    });
  });
}

async function maybeDeleteThreadOnClose(state, policy, adapter, d, runDir, warnings) {
  if (policy.autoDeleteThreadOnClose !== true || !state.threadId) {
    return false;
  }
  try {
    const res = await adapter.deleteThread(state.threadId, {
      codexPath: policy.codexPath,
      proxyMode: policy.proxyMode,
      env: d.env,
      platform: d.platform,
    });
    if (res && res.ok) {
      state.threadDeleted = true;
      appendAuditEvent(runDir, { type: 'thread_deleted', threadId: state.threadId });
      return true;
    }
    const warn = `Failed to delete Codex thread ${state.threadId}: ${res?.error || res?.stderr || `exit ${res?.exitCode}`}`;
    warnings.push(applyRedact(d.redact, warn));
    appendAuditEvent(runDir, { type: 'thread_delete_warning', threadId: state.threadId, detail: warn });
    return false;
  } catch (err) {
    const warn = `Failed to delete Codex thread ${state.threadId}: ${err.message}`;
    warnings.push(applyRedact(d.redact, warn));
    appendAuditEvent(runDir, { type: 'thread_delete_warning', threadId: state.threadId, detail: warn });
    return false;
  }
}

function getRevertedSet(state) {
  return new Set(
    Array.isArray(state?.revertedRounds)
      ? state.revertedRounds.filter((n) => Number.isInteger(n) && n >= 1)
      : [],
  );
}

function getActiveBaseRound(state) {
  return Number.isInteger(state?.activeBaseRound) && state.activeBaseRound >= 1
    ? state.activeBaseRound
    : 1;
}

function computeNextActiveBaseRound(currentActiveBase, revertedSet) {
  let base = Number.isInteger(currentActiveBase) && currentActiveBase >= 1 ? currentActiveBase : 1;
  while (revertedSet.has(base)) {
    base += 1;
  }
  return base;
}

function mergeRoundChanges(
  dataDir,
  wsHash,
  runId,
  runDir,
  fromRound,
  toRound,
  overrideLatestChanges = null,
  revertedRounds = [],
) {
  const revertedSet = new Set(Array.isArray(revertedRounds) ? revertedRounds : []);
  const merged = new Map();
  for (let r = fromRound; r <= toRound; r += 1) {
    if (revertedSet.has(r)) continue;
    const receipt = readRoundReceipt(runDir, r);
    const changes = (r === toRound && Array.isArray(overrideLatestChanges))
      ? overrideLatestChanges
      : (Array.isArray(receipt?.changes) ? receipt.changes : []);
    const bDir = getBaselineDir(dataDir, wsHash, runId, r);

    for (const ch of changes) {
      const backupPath = ch.backedUp && ch.backupRel ? join(bDir, ch.backupRel) : null;
      const existing = merged.get(ch.path);
      if (!existing) {
        merged.set(ch.path, { ...ch, backupPath });
        continue;
      }
      if (existing.changeType === 'added' && ch.changeType === 'deleted') {
        merged.delete(ch.path);
      } else if (existing.changeType === 'added' && ch.changeType === 'modified') {
        existing.afterHash = ch.afterHash;
        existing.afterSize = ch.afterSize;
        existing.afterMtimeMs = ch.afterMtimeMs;
        existing.oversized = ch.oversized;
      } else if (existing.changeType === 'modified' && ch.changeType === 'deleted') {
        existing.changeType = 'deleted';
        existing.afterHash = null;
        existing.afterSize = null;
        existing.afterMtimeMs = null;
      } else if (existing.changeType === 'deleted' && ch.changeType === 'added') {
        existing.changeType = 'modified';
        existing.afterHash = ch.afterHash;
        existing.afterSize = ch.afterSize;
        existing.afterMtimeMs = ch.afterMtimeMs;
        existing.oversized = ch.oversized;
      } else {
        existing.afterHash = ch.afterHash;
        existing.afterSize = ch.afterSize;
        existing.afterMtimeMs = ch.afterMtimeMs;
        existing.oversized = ch.oversized;
      }
    }
  }
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function executeRound({
  dataDir,
  wsHash,
  runDir,
  state,
  contract,
  policy,
  whitelist,
  round,
  mode,
  verdict,
  lockPath,
  checkout,
  d,
}) {
  const gitBin = d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command;
  const executionRoot = checkout?.root ?? contract.workspace;
  if ((contract.workspaceMode === 'worktree') !== Boolean(checkout)) return needsHuman('worktree_binding_mismatch');
  const gitInfo = isGitWorkspace(executionRoot, { gitBin });
  if (checkout && (!gitInfo.isGit || !gitInfo.hasHead || gitInfo.prefix)) return needsHuman('worktree_not_git');
  const baselineDir = getBaselineDir(dataDir, wsHash, state.runId, round);

  // Step 1: Capture baseline snapshot (skip file copy backups during read-only patch-only round).
  const baseRes = captureBaseline({
    workspace: executionRoot,
    baselineDir,
    writeScopes: contract.writeScopes,
    extraDenyReadGlobs: policy.extraDenyReadGlobs,
    gitBin,
    limits: d.limits,
    platform: d.platform,
    skipBackup: contract.workspaceMode === 'patch-only',
  });

  const modelSettings = resolveModelSettings({ contract, settings: policy, whitelist });
  const failure = baseRes.ok ? writeDenial(d, dataDir, contract, { state, wsHash, model: modelSettings }) : baseRes;
  if (failure) {
    const nowIso = new Date(d.now()).toISOString();
    state.state = RUN_STATES.FAILED;
    state.reason = failure.reason || 'snapshot_failed';
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state, failure.message || 'Snapshot failed.');
    return {
      ok: false,
      exitCode: failure.exitCode || EXIT_CODES.ERROR,
      runId: state.runId,
      round,
      state: state.state,
      reason: state.reason,
      message: failure.message,
    };
  }

  const beforeCheckout = checkout && inspectWorktree(checkout.ctx, { resume: true });
  writeRoundBaseline(runDir, round, baseRes.baseline);
  state.currentRound = round;
  state.state = RUN_STATES.SNAPSHOTTED;
  state.updatedAt = new Date(d.now()).toISOString();
  persistStateAndIndex(dataDir, state);

  // Step 2: Prepare redacted prompt, schema, and artifact paths.
  const prompt = buildRoundPrompt({ contract, verdict, round, redact: d.redact });
  atomicWriteFileSync(join(runDir, `round-${round}-prompt.txt`), prompt, 'utf8');

  const eventsPath = join(runDir, `round-${round}-events.jsonl`);
  const stderrPath = join(runDir, `round-${round}-stderr.log`);
  const outputLastMessagePath = contract.workspaceMode === 'patch-only'
    ? join(runDir, `round-${round}-last-message.txt`)
    : join(runDir, `round-${round}-last-message.json`);
  const outputSchemaPath = contract.workspaceMode === 'patch-only'
    ? ''
    : join(runDir, 'receipt.schema.json');

  if (outputSchemaPath) {
    atomicWriteJsonSync(outputSchemaPath, getContractReceiptSchema());
  }

  const { model, reasoningEffort, serviceTier } = modelSettings;

  // Step 3: Transition to RUNNING and invoke adapter.
  const roundStartMs = d.now();
  state.state = RUN_STATES.RUNNING;
  state.reason = '';
  state.updatedAt = new Date(roundStartMs).toISOString();
  persistStateAndIndex(dataDir, state);

  const adapter = getAdapter(d);
  const adapterOpts = {
    codexPath: policy.codexPath,
    proxyMode: policy.proxyMode,
    env: checkout ? Object.fromEntries(Object.entries(d.env).filter(([key]) => !/^GIT_/i.test(key))) : d.env,
    codexHome: d.codexHome,
    homeDir: d.homeDir,
    platform: d.platform,
    workspace: executionRoot,
    isGitRepo: gitInfo.isGit,
    workspaceMode: contract.workspaceMode,
    sandbox: contract.sandbox,
    disableCodexMcp: checkout ? true : policy.disableCodexMcp,
    outputSchemaPath,
    outputLastMessagePath,
    eventsPath,
    stderrPath,
    threadId: state.threadId || '',
    prompt,
    timeoutSec: contract.timeoutSec,
    model,
    reasoningEffort,
    serviceTier,
    windowsSandbox: whitelist.windowsSandbox,
    onSpawn: (childPid) => {
      updateLockChildPid(lockPath, { runId: state.runId, childPid });
    },
  };

  let runRes;
  try {
    runRes = mode === 'resume' ? await adapter.resume(adapterOpts) : await adapter.exec(adapterOpts);
  } catch (error) {
    if (!checkout) throw error;
    runRes = { spawnError: 'Isolated executor disconnected', exitCode: null };
  }

  const cancelFlagPath = join(runDir, 'cancel.flag');
  let cancelFlagged = false;
  if (existsSync(cancelFlagPath)) {
    cancelFlagged = true;
    try {
      unlinkSync(cancelFlagPath);
    } catch {
      // Ignore.
    }
  }

  const durationMs = typeof runRes.durationMs === 'number'
    ? runRes.durationMs
    : Math.max(0, d.now() - roundStartMs);
  state.durationMs = (state.durationMs || 0) + durationMs;

  const parsedEvents = runRes.parsedEvents || {
    threadId: '',
    turnCompleted: false,
    turnFailed: false,
    turnError: '',
    usage: null,
    commandExecutions: [],
    fileChanges: [],
    agentMessages: [],
    errors: [],
    malformedLines: 0,
  };

  if (parsedEvents.threadId) {
    state.threadId = parsedEvents.threadId;
  }

  const maxDiffFiles = Math.min(policy.maxDiffFiles, contract.maxDiffFiles ?? policy.maxDiffFiles);
  const maxDiffLines = Math.min(policy.maxDiffLines, contract.maxDiffLines ?? policy.maxDiffLines);

  // Config error from adapter (e.g. windows_sandbox_missing).
  if (runRes.configError) {
    const nowIso = new Date(d.now()).toISOString();
    state.state = RUN_STATES.FAILED;
    state.reason = runRes.reason || 'config_error';
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state, applyRedact(d.redact, runRes.configError));
    return {
      ok: false,
      exitCode: runRes.configExitCode || EXIT_CODES.NEEDS_HUMAN,
      runId: state.runId,
      round,
      state: state.state,
      reason: state.reason,
      message: applyRedact(d.redact, runRes.configError),
    };
  }

  // Extract real JSONL command receipts (never trust self-reported exit codes).
  const commandReceipts = (parsedEvents.commandExecutions || []).map((c) => {
    const exitCode = c.exitCode === undefined ? null : c.exitCode;
    const status = String(c.status || '');
    const ok = exitCode !== null && exitCode === 0 && status === 'completed';
    return {
      command: applyRedact(d.redact, c.command || ''),
      exitCode,
      status,
      ok,
      outputExcerpt: applyRedact(d.redact, String(c.output || '').slice(0, 500)),
    };
  });

  // Read last message file written via `-o`.
  let lastMessageRaw = '';
  if (outputLastMessagePath && existsSync(outputLastMessagePath)) {
    try {
      lastMessageRaw = readFileSync(outputLastMessagePath, 'utf8');
    } catch {
      lastMessageRaw = '';
    }
  }
  let lastMessageJson = null;
  if (contract.workspaceMode !== 'patch-only' && lastMessageRaw.trim()) {
    try {
      lastMessageJson = JSON.parse(lastMessageRaw);
    } catch {
      lastMessageJson = null;
    }
  }

  // Step 4: Scan workspace after execution (even on cancel/timeout so rollback knows residual changes).
  const beforeFingerprint = state.worktreeFingerprint;
  let diff = {
    changes: [],
    changedFiles: [],
    scopeViolations: [],
    diffStat: { filesChanged: 0, added: 0, modified: 0, deleted: 0, insertions: 0, deletions: 0, totalLines: 0 },
  };
  try {
    const scan = checkout && inspectWorktree(checkout.ctx, { afterRun: true });
    const after = scanWorkspaceAfter({
      workspace: executionRoot,
      baseline: baseRes.baseline,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      gitBin,
      limits: d.limits,
      platform: d.platform,
    });
    diff = diffBaselineAndAfter({
      checkoutChanges: checkout && roundChanges(beforeCheckout, scan),
      baseline: baseRes.baseline,
      after,
      baselineDir,
      workspace: executionRoot,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      maxDiffFiles,
      maxDiffLines,
      gitBin,
      platform: d.platform,
    });
    if (checkout) recordWorktreeRound(checkout.ctx, round, scan);
  } catch (err) {
    diff.scopeViolations.push({
      path: '*',
      reason: checkout ? worktreeFailure(err).reason : 'after_scan_failed',
      message: checkout ? 'Isolated checkout could not be verified.' : `After-run workspace scan failed: ${err.message}`,
    });
  }

  state.changedFileCount = diff.changedFiles.length;

  const isCancelled = Boolean(runRes.cancelled || cancelFlagged);
  const nowIso = new Date(d.now()).toISOString();

  // Cross-check self-reported commands against JSONL real exit codes.
  const latestByCmd = new Map();
  for (const cr of commandReceipts) {
    latestByCmd.set(receiptCommand(cr.command), cr);
  }
  const latestFailed = [...latestByCmd.values()].some((cr) => !cr.ok);
  const missingVerification = checkout && contract.verifyCommands.some(cmd => !latestByCmd.has(applyRedact(d.redact, cmd).trim()));
  const claimedCommands = Array.isArray(lastMessageJson?.commandsRun) ? lastMessageJson.commandsRun : [];
  let commandReceiptDiscrepancy = false;
  if (latestFailed && (lastMessageJson?.status === 'completed' || (claimedCommands.length > 0 && claimedCommands.every((c) => c.exitCode === 0)))) {
    commandReceiptDiscrepancy = true;
  }
  for (const claimed of claimedCommands) {
    if (claimed && claimed.exitCode === 0 && typeof claimed.command === 'string') {
      const redactedCmd = applyRedact(d.redact, claimed.command).trim();
      const matched = latestByCmd.get(receiptCommand(redactedCmd));
      if (matched && !matched.ok) {
        commandReceiptDiscrepancy = true;
      }
    }
  }

  const fallbackSummary = lastMessageJson?.summary
    || (parsedEvents.agentMessages?.length > 0 ? parsedEvents.agentMessages[parsedEvents.agentMessages.length - 1].text : '')
    || (runRes.spawnError ? `Spawn error: ${runRes.spawnError}` : '');

  let nextState;
  let receiptStatus;
  let exitCode;
  let reason = '';
  let patchFile = '';
  let patchFiles = [];

  if (isCancelled) {
    nextState = RUN_STATES.FAILED;
    receiptStatus = 'cancelled';
    reason = 'cancelled';
    exitCode = EXIT_CODES.ERROR;
  } else if (runRes.spawnError) {
    nextState = RUN_STATES.FAILED;
    receiptStatus = 'failed';
    reason = 'spawn_error';
    exitCode = EXIT_CODES.ERROR;
  } else if (runRes.timedOut) {
    if (diff.scopeViolations.length > 0) {
      nextState = RUN_STATES.SCOPE_VIOLATION;
      receiptStatus = 'scope_violation';
      reason = 'timeout_with_scope_violation';
      state.consecutiveScopeViolations = (state.consecutiveScopeViolations || 0) + 1;
    } else {
      nextState = RUN_STATES.FAILED;
      receiptStatus = 'timeout';
      reason = 'timeout';
    }
    exitCode = EXIT_CODES.NEEDS_HUMAN;
  } else if (diff.scopeViolations.length > 0) {
    nextState = RUN_STATES.SCOPE_VIOLATION;
    receiptStatus = 'scope_violation';
    reason = 'scope_violation';
    state.consecutiveScopeViolations = (state.consecutiveScopeViolations || 0) + 1;
    exitCode = state.consecutiveScopeViolations >= 2 ? EXIT_CODES.NEEDS_HUMAN : EXIT_CODES.WARNING;
  } else if (contract.workspaceMode === 'patch-only') {
    if (diff.changedFiles.length > 0) {
      // Read-only patch-only round must not modify workspace files.
      diff.scopeViolations.push({
        path: diff.changedFiles[0],
        reason: 'patch_only_modified_workspace',
        message: 'patch-only round unexpectedly modified workspace files.',
      });
      nextState = RUN_STATES.SCOPE_VIOLATION;
      receiptStatus = 'scope_violation';
      reason = 'patch_only_modified_workspace';
      state.consecutiveScopeViolations = (state.consecutiveScopeViolations || 0) + 1;
      exitCode = EXIT_CODES.WARNING;
    } else if (runRes.exitCode !== 0 && !parsedEvents.turnCompleted) {
      nextState = RUN_STATES.FAILED;
      receiptStatus = 'failed';
      reason = 'process_failed';
      exitCode = EXIT_CODES.ERROR;
    } else {
      const candidatePatchText = lastMessageRaw.trim()
        || (parsedEvents.agentMessages?.length > 0 ? parsedEvents.agentMessages[parsedEvents.agentMessages.length - 1].text : '');
      const extracted = extractUnifiedDiff(candidatePatchText);
      if (!extracted.ok) {
        nextState = RUN_STATES.FAILED;
        receiptStatus = 'failed';
        reason = 'invalid_patch_output';
        exitCode = EXIT_CODES.ERROR;
      } else {
        const validated = validatePatchPaths(extracted.patch, {
          workspace: contract.workspace,
          writeScopes: contract.writeScopes,
          extraDenyReadGlobs: policy.extraDenyReadGlobs,
          platform: d.platform,
        });
        if (!validated.ok) {
          diff.scopeViolations.push(...validated.errors.map((e) => ({
            path: e.path || '*',
            reason: 'invalid_patch_path',
            message: e.message,
          })));
          nextState = RUN_STATES.SCOPE_VIOLATION;
          receiptStatus = 'scope_violation';
          reason = 'invalid_patch_path';
          state.consecutiveScopeViolations = (state.consecutiveScopeViolations || 0) + 1;
          exitCode = state.consecutiveScopeViolations >= 2 ? EXIT_CODES.NEEDS_HUMAN : EXIT_CODES.WARNING;
        } else {
          patchFile = join(runDir, `round-${round}.patch`);
          atomicWriteFileSync(patchFile, extracted.patch, 'utf8');
          patchFiles = validated.files;
          state.consecutiveScopeViolations = 0;
          nextState = RUN_STATES.PATCH_READY;
          receiptStatus = 'patch_ready';
          exitCode = EXIT_CODES.OK;
        }
      }
    }
  } else if (runRes.exitCode !== 0 && !parsedEvents.turnCompleted) {
    nextState = RUN_STATES.FAILED;
    receiptStatus = 'failed';
    reason = 'process_failed';
    exitCode = EXIT_CODES.ERROR;
  } else if (parsedEvents.turnFailed) {
    nextState = RUN_STATES.FAILED;
    receiptStatus = 'failed';
    reason = 'turn_failed';
    exitCode = EXIT_CODES.ERROR;
  } else {
    state.consecutiveScopeViolations = 0;
    const reportedStatus = lastMessageJson?.status || (parsedEvents.turnCompleted ? 'completed' : 'partial');
    if (reportedStatus === 'blocked') {
      nextState = RUN_STATES.IN_REVIEW;
      receiptStatus = 'blocked';
      reason = 'blocked';
      exitCode = EXIT_CODES.NEEDS_HUMAN;
    } else if (reportedStatus === 'failed') {
      nextState = RUN_STATES.FAILED;
      receiptStatus = 'failed';
      reason = 'reported_failed';
      exitCode = EXIT_CODES.ERROR;
    } else if (commandReceiptDiscrepancy || latestFailed || missingVerification || reportedStatus === 'partial') {
      nextState = RUN_STATES.IN_REVIEW;
      receiptStatus = 'partial';
      reason = commandReceiptDiscrepancy ? 'command_receipt_discrepancy' : missingVerification ? 'verification_missing' : '';
      exitCode = EXIT_CODES.WARNING;
    } else {
      nextState = RUN_STATES.IN_REVIEW;
      receiptStatus = 'completed';
      exitCode = EXIT_CODES.OK;
    }
  }

  const redactedSummary = applyRedact(d.redact, fallbackSummary);
  const fullReceipt = {
    runId: state.runId,
    ...(checkout ? { beforeFingerprint, outsideDirty: state.outsideDirty } : {}),
    round,
    mode,
    threadId: state.threadId || '',
    state: nextState,
    status: receiptStatus,
    reason,
    summary: redactedSummary,
    reportedStatus: lastMessageJson?.status || null,
    reportedCommandsRun: claimedCommands.map((c) => ({
      command: applyRedact(d.redact, c?.command || ''),
      exitCode: c?.exitCode ?? null,
    })),
    commandReceipts,
    commandReceiptDiscrepancy,
    diffStat: diff.diffStat,
    changedFiles: diff.changedFiles,
    changes: diff.changes,
    scopeViolations: diff.scopeViolations,
    unresolved: Array.isArray(lastMessageJson?.unresolved)
      ? lastMessageJson.unresolved.map((u) => applyRedact(d.redact, u))
      : [],
    usage: parsedEvents.usage || null,
    processExitCode: runRes.exitCode,
    stderrExcerpt: applyRedact(d.redact, String(runRes.stderrTail || '').slice(0, 2000)),
    durationMs,
    artifactsDir: runDir,
    ...(patchFile ? { patchFile, patchFiles } : {}),
    resolvedModel: { model, reasoningEffort, serviceTier },
    completedAt: nowIso,
  };

  writeRoundReceipt(runDir, round, fullReceipt);
  if (checkout) state.roundReceiptDigest = digest(fullReceipt);

  state.state = nextState;
  state.reason = reason;
  state.lastStatus = receiptStatus;
  state.lastSummary = redactedSummary.slice(0, 300);
  state.updatedAt = nowIso;
  if (patchFile) {
    state.lastPatchFile = patchFile;
    state.lastPatchFiles = patchFiles;
  }
  if (!Array.isArray(state.rounds)) state.rounds = [];
  state.rounds.push({
    round,
    mode,
    state: nextState,
    status: receiptStatus,
    changedFileCount: diff.changedFiles.length,
    durationMs,
    completedAt: nowIso,
  });

  persistStateAndIndex(dataDir, state, redactedSummary);
  appendAuditEvent(runDir, {
    type: 'round_finished',
    round,
    mode,
    state: nextState,
    status: receiptStatus,
    reason,
    exitCode,
  });

  const compactReceipt = buildCompactReceipt(fullReceipt, {
    runId: state.runId,
    round,
    redact: d.redact,
    wrapUntrusted: d.wrapUntrusted,
  });

  return {
    ok: exitCode === EXIT_CODES.OK,
    exitCode,
    runId: state.runId,
    round,
    mode,
    state: nextState,
    status: receiptStatus,
    reason,
    threadId: state.threadId || '',
    receipt: compactReceipt,
    ...(state.outsideDirty ? { warnings: ['Uncommitted source changes outside the task are not present in the detached checkout.'] } : {}),
    fullReceiptPath: join(runDir, `round-${round}-receipt.json`),
    artifactsDir: runDir,
    resolvedModel: { model, reasoningEffort, serviceTier },
  };
}

/**
 * Runs environment & Codex CLI health diagnostics (redacted, never exposes tokens/emails).
 */
export async function runDoctor(opts = {}, deps) {
  const { dataDir, workspace, codexPath, proxyMode } = opts || {};
  const d = mergeDeps(deps);
  let policyInfo = { globalEnabled: false, policy: { ...DEFAULT_SETTINGS } };
  try {
    const raw = await d.resolveEffectivePolicy({ workspace, dataDir });
    policyInfo = normalizePolicy(raw);
  } catch {
    // Keep defaults if policy cannot be resolved.
  }

  const adapter = getAdapter(d);
  const report = await adapter.doctor({
    codexPath: codexPath || policyInfo.policy.codexPath,
    proxyMode: proxyMode || policyInfo.policy.proxyMode,
    env: d.env,
    codexHome: d.codexHome,
    homeDir: d.homeDir,
    platform: d.platform,
    workspace,
  });

  let trusted = null;
  if (workspace && dataDir) {
    try {
      const wsHash = d.workspaceKey(workspace);
      trusted = isTrustedEntry(dataDir, wsHash);
    } catch {
      trusted = false;
    }
  }

  if (report.codex && report.codex.resolvedPath) {
    report.codex = { ...report.codex, resolvedPath: applyRedact(d.redact, report.codex.resolvedPath) };
  }
  report.warnings = (report.warnings || []).map((w) => applyRedact(d.redact, w));
  report.remediation = (report.remediation || []).map((r) => applyRedact(d.redact, r));

  return {
    ...report,
    enabled: Boolean(policyInfo.globalEnabled && policyInfo.policy.enabled),
    trusted,
  };
}

/**
 * Grants or revokes explicit workspace trust for outbound Codex delegation.
 */
export function setWorkspaceTrust(opts = {}, deps) {
  const { dataDir, workspace, revoke = false, note = '' } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir || !workspace) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, message: 'dataDir and workspace are required.' };
  }
  if (!revoke) {
    try {
      if (!statSync(workspace).isDirectory()) {
        return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, message: 'workspace is not a directory.' };
      }
    } catch {
      return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, message: 'workspace does not exist.' };
    }
  }
  const wsHash = d.workspaceKey(workspace);
  const nowIso = new Date(d.now()).toISOString();
  const abs = resolve(workspace);
  const trusted = setTrustEntry(dataDir, {
    wsHash,
    workspaceName: basename(abs),
    workspacePath: applyRedact(d.redact, abs),
    trusted: !revoke,
    nowIso,
    note: applyRedact(d.redact, note),
  });
  return { ok: true, exitCode: EXIT_CODES.OK, wsHash, trusted };
}

/**
 * Returns true if the given workspace has been explicitly trusted.
 */
export function isWorkspaceTrusted(opts = {}, deps) {
  const { dataDir, workspace } = opts || {};
  if (!dataDir || !workspace) return false;
  const d = mergeDeps(deps);
  try {
    const wsHash = d.workspaceKey(workspace);
    return isTrustedEntry(dataDir, wsHash);
  } catch {
    return false;
  }
}

/**
 * Validates policy, trust, and contract, acquires the dual-PID lock, snapshots the workspace,
 * and executes round 1.
 */
export async function dispatchRun(opts = {}, deps) {
  const { dataDir, contract: rawContract, conversationId } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir || !rawContract || typeof rawContract !== 'object') {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_args', message: 'dataDir and contract are required.' };
  }

  const { attemptId } = opts;
  if (rawContract.blueprint || rawContract.attemptId || (attemptId && (!conversationId
      || rawContract.conversationId && rawContract.conversationId !== conversationId))) {
    return needsHuman('blueprint_binding_mismatch');
  }
  const initialDenial = writeDenial(d, dataDir, attemptId ? { ...rawContract, conversationId } : rawContract,
    { conversationId, attemptId });
  if (initialDenial) return initialDenial;
  const { globalEnabled, policy } = normalizePolicy(
    await d.resolveEffectivePolicy({ workspace: rawContract.workspace, dataDir }),
  );

  if (!globalEnabled || !policy.enabled) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'disabled', message: 'catRideDragon is disabled in settings.' };
  }

  const quota = await d.checkLowQuota({ dataDir });
  if (quota?.blocked) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'low_quota', message: quota.reason || 'Blocked by low-quota protection.' };
  }

  if (typeof rawContract.workspace !== 'string' || !rawContract.workspace.trim()) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_contract', errors: [{ field: 'workspace', message: 'workspace is required.' }] };
  }
  try {
    if (!statSync(rawContract.workspace).isDirectory()) {
      return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_contract', errors: [{ field: 'workspace', message: 'workspace is not a directory.' }] };
    }
  } catch {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_contract', errors: [{ field: 'workspace', message: 'workspace does not exist.' }] };
  }

  const wsHash = d.workspaceKey(rawContract.workspace);
  if (!isTrustedEntry(dataDir, wsHash)) {
    return {
      ok: false,
      exitCode: EXIT_CODES.NEEDS_HUMAN,
      reason: 'workspace_untrusted',
      wsHash,
      message: 'Workspace is not trusted. Obtain explicit user approval and run `catdragon trust --workspace <dir>` first.',
    };
  }

  const nowMs = d.now();
  const inferredMode = rawContract.workspaceMode ?? policy.defaultWorkspaceMode;
  const candidate = {
    ...rawContract,
    contractVersion: rawContract.contractVersion ?? 1,
    runId: rawContract.runId || generateRunId(nowMs),
    conversationId: conversationId !== undefined ? String(conversationId) : String(rawContract.conversationId || ''),
    workspaceMode: inferredMode,
    sandbox: rawContract.sandbox ?? (inferredMode === 'patch-only' ? 'read-only' : policy.defaultSandbox),
    timeoutSec: rawContract.timeoutSec ?? policy.timeoutSec,
    maxRounds: rawContract.maxRounds ?? policy.maxRounds,
  };

  const validated = validateTaskContract(candidate, {
    extraDenyReadGlobs: policy.extraDenyReadGlobs,
    platform: d.platform,
  });
  if (!validated.ok) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_contract', errors: validated.errors };
  }

  const clamped = clampContractToPolicy(validated.contract, policy);
  if (!clamped.ok) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'policy_violation', violations: clamped.violations };
  }

  const contract = clamped.contract;
  const denied = writeDenial(d, dataDir, contract, { conversationId: rawContract.conversationId, attemptId });
  if (denied) return denied;
  const whitelist = d.readCodexUserWhitelist({ codexHome: d.codexHome, env: d.env, homeDir: d.homeDir });

  if (d.platform === 'win32' && contract.workspaceMode !== 'patch-only' && contract.sandbox === 'workspace-write' && !whitelist.windowsSandbox) {
    return {
      ok: false,
      exitCode: EXIT_CODES.NEEDS_HUMAN,
      reason: 'windows_sandbox_missing',
      message: 'Windows workspace-write requires [windows].sandbox = "elevated" or "unelevated" in Codex config.toml, or switch to patch-only.',
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const lockRes = acquireLock({
    dataDir,
    wsHash,
    runId: contract.runId,
    conversationId: contract.conversationId,
    timeoutSec: contract.timeoutSec,
    nowMs,
    isAlive: d.isProcessAlive,
    getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree,
    onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
  });

  if (!lockRes.ok) {
    return {
      ok: false,
      exitCode: EXIT_CODES.NEEDS_HUMAN,
      reason: 'lock_conflict',
      activeLock: lockRes.activeLock,
      message: `Another run (${lockRes.activeLock?.runId || 'unknown'}) holds the workspace lock.`,
    };
  }

  const runDir = getRunDir(dataDir, wsHash, contract.runId);

  const state = {
    schemaVersion: 1,
    runId: contract.runId,
    wsHash,
    workspace: contract.workspace,
    workspaceName: basename(contract.workspace),
    conversationId: contract.conversationId,
    state: RUN_STATES.CONTRACT_FROZEN,
    reason: '',
    workspaceMode: contract.workspaceMode,
    sandbox: contract.sandbox,
    currentRound: 0,
    activeBaseRound: 1,
    revertedRounds: [],
    maxRounds: contract.maxRounds,
    consecutiveScopeViolations: 0,
    changedFileCount: 0,
    durationMs: 0,
    threadId: '',
    threadDeleted: false,
    applied: false,
    patchVerified: false,
    verifyReceipts: [],
    archived: false,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    artifactsDir: runDir,
    rounds: [],
  };

  let checkout;
  try {
    if (worktreeOwner(dataDir, wsHash)) return needsHuman('worktree_pending');
    if (existsSync(runDir)) return needsHuman('run_already_exists');
    const stored = redactContractForDisk(contract, d.redact);
    if (attemptId && contract.workspaceMode !== 'worktree') return needsHuman('blueprint_requires_worktree');
    if (contract.workspaceMode === 'worktree') {
      if (digest(stored.verifyCommands) !== digest(contract.verifyCommands)) return needsHuman('unsafe_verify_command');
      if (attemptId) {
        const model = resolveModelSettings({ contract, settings: policy, whitelist });
        const bound = blueprintCall(d, 'bind', { dataDir, contract: stored, attemptId, model });
        if (!bound.ok || !bound.blueprint) return needsHuman(bound.reason || 'blueprint_binding_mismatch');
        state.blueprint = stored.blueprint = bound.blueprint;
        writeRunContract(runDir, stored);
        persistStateAndIndex(dataDir, state);
      }
      const ctx = worktreeContext(dataDir, { state, wsHash, runDir }, stored, policy, d);
      try {
        const created = createWorktree(ctx);
        checkout = { ctx, root: created.root };
        state.baseCommit = created.baseCommit;
        state.bindingDigest = created.bindingDigest;
        state.worktreeFingerprint = created.fingerprint;
        state.outsideDirty = created.outsideDirty;
        state.cleanupStatus = 'retained';
      } catch (error) {
        if (worktreeOwner(dataDir, wsHash)?.runId !== contract.runId) {
          if (!state.blueprint) return worktreeFailure(error);
          state.cleanupStatus = 'cleaned';
        }
        writeRunContract(runDir, stored);
        return checkoutFailed(error, state, dataDir, runDir, d);
      }
    }
    writeRunContract(runDir, stored);
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, {
      type: 'contract_frozen',
      conversationId: contract.conversationId,
      workspaceMode: contract.workspaceMode,
      sandbox: contract.sandbox,
    });

    const result = await executeRound({
      dataDir,
      wsHash,
      runDir,
      state,
      contract: state.blueprint ? stored : contract,
      policy,
      whitelist,
      round: 1,
      mode: 'exec',
      verdict: null,
      checkout,
      lockPath: lockRes.lockPath,
      d,
    });

    if (lockRes.recoveredRun?.runId) {
      result.recoveredRunId = lockRes.recoveredRun.runId;
    }
    return result;
  } catch (error) {
    if (!checkout) throw error;
    return checkoutFailed(error, state, dataDir, runDir, d);
  } finally {
    releaseLock(lockRes.lockPath, { runId: contract.runId });
  }
}

/**
 * Resumes an open run for a revision round (`exec resume` or `--fresh` `exec`).
 */
export async function resumeRun(opts = {}, deps) {
  const { dataDir, runId, verdict: rawVerdict, fresh = false } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }

  const { state, wsHash, runDir } = found;
  const contract = readRunContract(runDir);
  if (!contract) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'contract_missing', message: 'Stored contract.json is missing.' };
  }

  const initialDenial = writeDenial(d, dataDir, contract, found);
  if (initialDenial) return initialDenial;
  const { globalEnabled, policy } = normalizePolicy(
    await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }),
  );
  if (!globalEnabled || !policy.enabled) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'disabled', message: 'catRideDragon is disabled in settings.' };
  }

  const quota = await d.checkLowQuota({ dataDir });
  if (quota?.blocked) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'low_quota', message: quota.reason || 'Blocked by low-quota protection.' };
  }

  const denied = writeDenial(d, dataDir, contract, found);
  if (denied) return denied;
  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();
  checkAndRecoverStaleLock({
    dataDir,
    wsHash,
    nowMs,
    isAlive: d.isProcessAlive,
    getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree,
    onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
  });
  const freshState = readRunState(dataDir, wsHash, runId) || state;
  if (isolated(freshState, contract) && transactionPending({ state: freshState, runDir })) {
    return needsHuman('worktree_whole_rollback_required');
  }
  if (isolated(freshState, contract) && freshState.reason === 'stale_lock_recovered') {
    return needsHuman('worktree_reconciliation_required');
  }

  if (freshState.state === RUN_STATES.SCOPE_VIOLATION) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'must_rollback_first', message: 'Roll back the violating round before resuming.' };
  }
  const resumable = new Set([
    RUN_STATES.IN_REVIEW,
    RUN_STATES.REVISION_REQUESTED,
    RUN_STATES.SCOPE_REVERTED,
    RUN_STATES.APPLIED,
    RUN_STATES.PATCH_READY,
  ]);
  if (!resumable.has(freshState.state)) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_state', state: freshState.state };
  }
  if ((freshState.consecutiveScopeViolations || 0) >= 2) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'consecutive_scope_violations', message: '2 consecutive scope violations; escalate or roll back.' };
  }
  if (freshState.currentRound >= contract.maxRounds) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'max_rounds_reached', message: `Reached maxRounds (${contract.maxRounds}); approve, escalate, or roll back.` };
  }

  const validated = validateReviewVerdict(rawVerdict);
  if (!validated.ok) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_verdict', errors: validated.errors };
  }
  const verdict = validated.verdict;
  if (verdict.decision !== 'revise') {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_decision', message: 'resumeRun requires verdict.decision === "revise".' };
  }
  if (freshState.state !== RUN_STATES.SCOPE_REVERTED && verdict.findings.length === 0) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'findings_required', message: 'At least one objective 4-element finding is required to request revision.' };
  }

  const prevVerdict = freshState.currentRound > 1 ? readVerdict(runDir, freshState.currentRound - 1) : null;
  const sameRoot = hasSameRootCause(prevVerdict, verdict);
  const useFresh = Boolean(
    fresh
    || contract.workspaceMode === 'patch-only'
    || freshState.state === RUN_STATES.SCOPE_REVERTED
    || !freshState.threadId
    || freshState.currentRound >= 2
    || sameRoot,
  );

  // Re-check policy clamp before starting new round.
  const clamped = clampContractToPolicy(contract, policy);
  if (!clamped.ok) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'policy_violation', violations: clamped.violations };
  }

  const whitelist = d.readCodexUserWhitelist({ codexHome: d.codexHome, env: d.env, homeDir: d.homeDir });
  if (d.platform === 'win32' && contract.workspaceMode !== 'patch-only' && contract.sandbox === 'workspace-write' && !whitelist.windowsSandbox) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'windows_sandbox_missing', message: 'Windows [windows].sandbox is not configured.' };
  }

  const lockRes = acquireLock({
    dataDir,
    wsHash,
    runId,
    conversationId: freshState.conversationId,
    timeoutSec: contract.timeoutSec,
    nowMs,
    isAlive: d.isProcessAlive,
    getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree,
    onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
  });
  if (!lockRes.ok) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'lock_conflict', activeLock: lockRes.activeLock };
  }

  let checkout;
  try {
    const owner = worktreeOwner(dataDir, wsHash);
    if (isolated(freshState, contract) || owner?.runId === runId) {
      if (contract.workspaceMode !== 'worktree' || freshState.workspaceMode !== 'worktree'
          || freshState.runId !== runId || freshState.wsHash !== wsHash || owner?.runId !== runId) {
        return needsHuman('worktree_binding_mismatch');
      }
      if (!isTrustedEntry(dataDir, wsHash)) return needsHuman('workspace_untrusted');
      const current = readRunState(dataDir, wsHash, runId);
      if (!current || current.state !== freshState.state || current.currentRound !== freshState.currentRound
          || current.worktreeFingerprint !== freshState.worktreeFingerprint
          || JSON.stringify(readRunContract(runDir)) !== JSON.stringify(contract)) return needsHuman('worktree_run_changed');
      const ctx = worktreeContext(dataDir, { ...found, state: freshState }, contract, policy, d);
      const { root } = inspectWorktree(ctx, { resume: true });
      checkout = { ctx, root };
    } else if (owner) {
      return needsHuman('worktree_pending');
    }
    writeVerdict(runDir, freshState.currentRound, verdict);
    freshState.state = RUN_STATES.REVISION_REQUESTED;
    freshState.updatedAt = nowIso;
    persistStateAndIndex(dataDir, freshState);

    const res = await executeRound({
      dataDir,
      wsHash,
      runDir,
      state: freshState,
      contract,
      policy,
      whitelist,
      round: freshState.currentRound + 1,
      mode: useFresh ? 'exec' : 'resume',
      checkout,
      verdict,
      lockPath: lockRes.lockPath,
      d,
    });
    res.usedFresh = useFresh;
    return res;
  } catch (error) {
    if (checkout) return checkoutFailed(error, freshState, dataDir, runDir, d);
    if (isolated(freshState, contract)) return worktreeFailure(error);
    throw error;
  } finally {
    releaseLock(lockRes.lockPath, { runId });
  }
}

/**
 * Applies a validated `patch-only` unified diff after taking a fresh baseline snapshot.
 * Optionally executes `verifyCommands` when `verify === true`.
 */
export async function applyPatchRun(opts = {}, deps) {
  const { dataDir, runId, round, verify = false, verifyResults = null } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }

  const { state, wsHash, runDir } = found;
  if (isolated(state, readRunContract(runDir))) {
    return withWorktree(dataDir, runId, found, d, ctx => integrateCheckout(ctx, opts, d, false), true);
  }
  if (state.state !== RUN_STATES.PATCH_READY) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_state', state: state.state };
  }

  const contract = readRunContract(runDir);
  if (!contract) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'contract_missing' };
  }
  const initialDenial = writeDenial(d, dataDir, contract, found);
  if (initialDenial) return initialDenial;
  const { policy } = normalizePolicy(await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }));
  const denied = writeDenial(d, dataDir, contract, found);
  if (denied) return denied;

  const targetRound = round ?? state.currentRound;
  const patchPath = join(runDir, `round-${targetRound}.patch`);
  if (!existsSync(patchPath)) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'patch_missing', message: `Patch file missing for round ${targetRound}.` };
  }
  const patchText = readFileSync(patchPath, 'utf8');

  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();
  const lockRes = acquireLock({
    dataDir,
    wsHash,
    runId,
    conversationId: state.conversationId,
    timeoutSec: contract.timeoutSec,
    nowMs,
    isAlive: d.isProcessAlive,
    getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree,
    onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
  });
  if (!lockRes.ok) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'lock_conflict', activeLock: lockRes.activeLock };
  }

  try {
    if (worktreeOwner(dataDir, wsHash)) return needsHuman('worktree_pending');
    const gitBin = d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command;
    const baselineDir = getBaselineDir(dataDir, wsHash, runId, targetRound);
    if (existsSync(baselineDir)) {
      rmSync(baselineDir, { recursive: true, force: true });
    }

    // Capture a fresh baseline right before applying the patch.
    const baseRes = captureBaseline({
      workspace: contract.workspace,
      baselineDir,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      gitBin,
      limits: d.limits,
      platform: d.platform,
    });
    if (!baseRes.ok) {
      return { ok: false, exitCode: baseRes.exitCode || EXIT_CODES.ERROR, reason: baseRes.reason, message: baseRes.message };
    }
    const lateDenial = writeDenial(d, dataDir, contract, found);
    if (lateDenial) return lateDenial;
    writeRoundBaseline(runDir, targetRound, baseRes.baseline);

    const applied = applyUnifiedDiff({
      patchText,
      workspace: contract.workspace,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      gitBin,
      platform: d.platform,
    });
    if (!applied.ok) {
      return {
        ok: false,
        exitCode: applied.exitCode || EXIT_CODES.ERROR,
        reason: 'patch_apply_failed',
        error: applied.error,
        errors: applied.errors,
      };
    }

    const after = scanWorkspaceAfter({
      workspace: contract.workspace,
      baseline: baseRes.baseline,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      gitBin,
      limits: d.limits,
      platform: d.platform,
    });
    const maxDiffFiles = Math.min(policy.maxDiffFiles, contract.maxDiffFiles ?? policy.maxDiffFiles);
    const maxDiffLines = Math.min(policy.maxDiffLines, contract.maxDiffLines ?? policy.maxDiffLines);
    const diff = diffBaselineAndAfter({
      baseline: baseRes.baseline,
      after,
      baselineDir,
      workspace: contract.workspace,
      writeScopes: contract.writeScopes,
      extraDenyReadGlobs: policy.extraDenyReadGlobs,
      maxDiffFiles,
      maxDiffLines,
      gitBin,
      platform: d.platform,
    });

    const prevReceipt = readRoundReceipt(runDir, targetRound) || { runId, round: targetRound };
    prevReceipt.diffStat = diff.diffStat;
    prevReceipt.changedFiles = diff.changedFiles;
    prevReceipt.changes = diff.changes;
    prevReceipt.scopeViolations = diff.scopeViolations;
    prevReceipt.appliedAt = new Date(d.now()).toISOString();
    prevReceipt.applyStrategy = applied.strategy;

    if (diff.scopeViolations.length > 0) {
      state.state = RUN_STATES.SCOPE_VIOLATION;
      state.reason = 'apply_scope_violation';
      state.consecutiveScopeViolations = (state.consecutiveScopeViolations || 0) + 1;
      state.changedFileCount = diff.changedFiles.length;
      state.updatedAt = new Date(d.now()).toISOString();
      writeRoundReceipt(runDir, targetRound, prevReceipt);
      persistStateAndIndex(dataDir, state);
      return {
        ok: false,
        exitCode: EXIT_CODES.WARNING,
        state: state.state,
        scopeViolations: diff.scopeViolations,
        files: applied.files,
      };
    }

    let verifyReceipts = [];
    if (Array.isArray(verifyResults)) {
      verifyReceipts = verifyResults.map((r) => ({
        command: applyRedact(d.redact, r.command || ''),
        ok: Boolean(r.ok),
        exitCode: r.exitCode ?? (r.ok ? 0 : 1),
        outputExcerpt: applyRedact(d.redact, r.outputExcerpt || ''),
      }));
    } else if (verify) {
      for (const cmd of contract.verifyCommands || []) {
        const res = typeof d.runVerifyCommand === 'function'
          ? await d.runVerifyCommand(cmd, { workspace: contract.workspace, env: d.env })
          : await execVerifyCommandDefault(cmd, { workspace: contract.workspace, env: d.env });
        verifyReceipts.push({
          command: applyRedact(d.redact, cmd),
          ok: Boolean(res?.ok),
          exitCode: res?.exitCode ?? null,
          ...(res?.error ? { error: applyRedact(d.redact, res.error) } : {}),
          outputExcerpt: applyRedact(d.redact, res?.outputExcerpt || ''),
        });
      }
    }

    const patchVerified = verifyReceipts.length > 0
      ? verifyReceipts.every((r) => r.ok)
      : (verify && (contract.verifyCommands || []).length === 0);

    prevReceipt.verifyReceipts = verifyReceipts;
    prevReceipt.state = RUN_STATES.APPLIED;
    writeRoundReceipt(runDir, targetRound, prevReceipt);

    state.state = RUN_STATES.APPLIED;
    state.applied = true;
    state.patchVerified = patchVerified;
    state.verifyReceipts = verifyReceipts;
    state.changedFileCount = diff.changedFiles.length;
    state.updatedAt = new Date(d.now()).toISOString();
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, {
      type: 'patch_applied',
      round: targetRound,
      files: applied.files,
      strategy: applied.strategy,
      verified: patchVerified,
    });

    const anyVerifyFailed = verifyReceipts.some((r) => !r.ok);
    return {
      ok: !anyVerifyFailed,
      exitCode: anyVerifyFailed ? EXIT_CODES.ERROR : EXIT_CODES.OK,
      runId,
      round: targetRound,
      state: state.state,
      files: applied.files,
      strategy: applied.strategy,
      diffStat: diff.diffStat,
      verifyReceipts,
      patchVerified,
    };
  } finally {
    releaseLock(lockRes.lockPath, { runId });
  }
}

/**
 * Re-scans workspace against the round baseline and optionally runs the injected hygiene auditor.
 */
export async function auditRun(opts = {}, deps) {
  const { dataDir, runId, round, hygiene = false } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }

  const { wsHash, runDir } = found;
  if (isolated(found.state, readRunContract(runDir))) {
    return withWorktree(dataDir, runId, found, d, ctx => auditCheckout(ctx, opts, d));
  }
  if (opts.cleanup) return needsHuman('not_a_worktree_run');
  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();
  checkAndRecoverStaleLock({
    dataDir,
    wsHash,
    nowMs,
    isAlive: d.isProcessAlive,
    getStartTime: d.getProcessStartTime,
    killTree: d.killProcessTree,
    onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
  });

  const state = readRunState(dataDir, wsHash, runId) || found.state;
  const contract = readRunContract(runDir);
  if (!contract) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'contract_missing' };
  }

  const targetRound = round ?? state.currentRound;
  const baseline = readRoundBaseline(runDir, targetRound);
  if (!baseline) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'baseline_missing', message: `Baseline missing for round ${targetRound}.` };
  }

  const { policy } = normalizePolicy(await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }));
  const gitBin = d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command;
  const baselineDir = getBaselineDir(dataDir, wsHash, runId, targetRound);

  const after = scanWorkspaceAfter({
    workspace: contract.workspace,
    baseline,
    writeScopes: contract.writeScopes,
    extraDenyReadGlobs: policy.extraDenyReadGlobs,
    gitBin,
    limits: d.limits,
    platform: d.platform,
  });
  const maxDiffFiles = Math.min(policy.maxDiffFiles, contract.maxDiffFiles ?? policy.maxDiffFiles);
  const maxDiffLines = Math.min(policy.maxDiffLines, contract.maxDiffLines ?? policy.maxDiffLines);
  const diff = diffBaselineAndAfter({
    baseline,
    after,
    baselineDir,
    workspace: contract.workspace,
    writeScopes: contract.writeScopes,
    extraDenyReadGlobs: policy.extraDenyReadGlobs,
    maxDiffFiles,
    maxDiffLines,
    gitBin,
    platform: d.platform,
  });

  let hygieneResult = null;
  if (hygiene) {
    hygieneResult = await d.hygieneAudit({ workspace: contract.workspace, files: diff.changedFiles, dataDir });
  }

  const prevReceipt = readRoundReceipt(runDir, targetRound) || { runId, round: targetRound, commandReceipts: [] };
  if (state.state !== RUN_STATES.RUNNING && !TERMINAL_STATES.includes(state.state)) {
    prevReceipt.changes = diff.changes;
    prevReceipt.changedFiles = diff.changedFiles;
    prevReceipt.diffStat = diff.diffStat;
    prevReceipt.scopeViolations = diff.scopeViolations;
    prevReceipt.auditedAt = nowIso;
    writeRoundReceipt(runDir, targetRound, prevReceipt);

    if (state.state === RUN_STATES.FAILED && diff.scopeViolations.length > 0) {
      state.state = RUN_STATES.SCOPE_VIOLATION;
    }
    state.changedFileCount = diff.changedFiles.length;
    state.auditedAt = nowIso;
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
  }

  return {
    ok: diff.scopeViolations.length === 0,
    exitCode: diff.scopeViolations.length > 0 ? EXIT_CODES.WARNING : EXIT_CODES.OK,
    runId,
    round: targetRound,
    state: state.state,
    diffStat: diff.diffStat,
    changedFiles: diff.changedFiles,
    changes: diff.changes,
    scopeViolations: diff.scopeViolations,
    commandReceipts: prevReceipt.commandReceipts || [],
    verifyReceipts: prevReceipt.verifyReceipts || state.verifyReceipts || [],
    hygiene: hygieneResult,
  };
}

/**
 * Approves a reviewed run after checking coverage, blocking findings,
 * Q4 independent-review threshold, `patch-only` apply+verification, and optional Q5 thread deletion.
 */
export async function approveRun(opts = {}, deps) {
  const { dataDir, runId, verdict: rawVerdict } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }

  const { state, runDir } = found;
  if (isolated(state, readRunContract(runDir))) {
    return withWorktree(dataDir, runId, found, d, ctx => integrateCheckout(ctx, opts, d, true), true);
  }
  if (state.state === RUN_STATES.PATCH_READY) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'patch_not_applied', message: 'Apply and verify the patch before approving.' };
  }
  if (state.state === RUN_STATES.SCOPE_VIOLATION) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'scope_violation_unresolved', message: 'Resolve or roll back scope violations before approving.' };
  }
  if (state.state !== RUN_STATES.IN_REVIEW && state.state !== RUN_STATES.APPLIED) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_state', state: state.state };
  }

  const validated = validateReviewVerdict(rawVerdict);
  if (!validated.ok) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_verdict', errors: validated.errors };
  }
  const verdict = validated.verdict;
  if (verdict.decision !== 'approve') {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_decision', message: 'approveRun requires verdict.decision === "approve".' };
  }
  if (verdict.runId && verdict.runId !== runId) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'run_id_mismatch' };
  }

  const blocking = verdict.findings.filter((f) => BLOCKING_SEVERITIES.has(f.severity));
  if (blocking.length > 0) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'blocking_findings_present', blocking };
  }

  const contract = readRunContract(runDir);
  if (!contract) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'contract_missing' };
  }
  const { policy, dailyReview } = normalizePolicy(
    await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }),
  );
  const receipt = readRoundReceipt(runDir, state.currentRound) || {};
  const activeBaseRound = getActiveBaseRound(state);
  const revertedSet = getRevertedSet(state);
  const revertedRounds = [...revertedSet];
  const cumulativeChanges = mergeRoundChanges(
    dataDir,
    found.wsHash,
    runId,
    runDir,
    activeBaseRound,
    state.currentRound,
    null,
    revertedRounds,
  );
  const changedFiles = cumulativeChanges.length > 0
    ? cumulativeChanges.map((c) => c.path)
    : (Array.isArray(receipt.changedFiles) ? receipt.changedFiles : []);

  // Compute cumulative net changed lines from the earliest effective baseline to current workspace
  // (falling back to summing non-reverted round diffStat.totalLines if baseline is unavailable).
  let baselineRoundForLines = activeBaseRound;
  if (contract.workspaceMode === 'patch-only') {
    for (let r = activeBaseRound; r <= state.currentRound; r += 1) {
      if (revertedSet.has(r)) continue;
      const rReceipt = readRoundReceipt(runDir, r);
      if (Array.isArray(rReceipt?.changes) && rReceipt.changes.length > 0) {
        baselineRoundForLines = r;
        break;
      }
    }
  }
  let sumEffectiveLines = 0;
  for (let r = activeBaseRound; r <= state.currentRound; r += 1) {
    if (revertedSet.has(r)) continue;
    const rReceipt = readRoundReceipt(runDir, r);
    sumEffectiveLines += Number(rReceipt?.diffStat?.totalLines) || 0;
  }
  let totalLines = sumEffectiveLines;
  const baseBaseline = readRoundBaseline(runDir, baselineRoundForLines);
  if (baseBaseline) {
    try {
      const gitBin = d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command;
      const after = scanWorkspaceAfter({
        workspace: contract.workspace,
        baseline: baseBaseline,
        writeScopes: contract.writeScopes,
        extraDenyReadGlobs: policy.extraDenyReadGlobs,
        gitBin,
        limits: d.limits,
        platform: d.platform,
      });
      const netDiff = diffBaselineAndAfter({
        baseline: baseBaseline,
        after,
        baselineDir: getBaselineDir(dataDir, found.wsHash, runId, baselineRoundForLines),
        workspace: contract.workspace,
        writeScopes: contract.writeScopes,
        extraDenyReadGlobs: policy.extraDenyReadGlobs,
        gitBin,
        platform: d.platform,
      });
      totalLines = Number(netDiff.diffStat?.totalLines) || 0;
    } catch {
      totalLines = sumEffectiveLines;
    }
  }

  // `patch-only` MUST be APPLIED and carry passing verification evidence.
  if (contract.workspaceMode === 'patch-only') {
    if (!state.applied || state.state !== RUN_STATES.APPLIED) {
      return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'patch_not_applied' };
    }
    const vr = Array.isArray(state.verifyReceipts) ? state.verifyReceipts : [];
    if (vr.some((r) => !r.ok)) {
      return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'verification_failed', verifyReceipts: vr };
    }
    const hasReceipt = vr.length > 0 && vr.every((r) => r.ok);
    const hasManualVerified = verdict.verified.length > 0;
    const verifiedEmpty = state.patchVerified && (contract.verifyCommands || []).length === 0;
    if (!hasReceipt && !hasManualVerified && !verifiedEmpty) {
      return {
        ok: false,
        exitCode: EXIT_CODES.NEEDS_HUMAN,
        reason: 'missing_verification_receipt',
        message: 'patch-only run requires passing verification receipt (`apply --verify` or verdict.verified) before approval.',
      };
    }
  } else if (receipt.commandReceiptDiscrepancy && verdict.verified.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_CODES.NEEDS_HUMAN,
      reason: 'unverified_command_failure',
      message: 'Command receipt discrepancy detected; rerun verification and record it in verdict.verified before approval.',
    };
  }

  const checked = reviewCoverage(verdict, changedFiles, totalLines, dailyReview);
  if (!checked.ok) return checked;
  const { substantiveFiles } = checked;

  const nowIso = new Date(d.now()).toISOString();
  writeVerdict(runDir, state.currentRound, verdict);
  state.state = RUN_STATES.APPROVED;
  state.reason = '';
  state.approvedAt = nowIso;
  state.updatedAt = nowIso;
  state.reviewerRef = verdict.reviewerRef || '';
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, {
    type: 'approved',
    round: state.currentRound,
    reviewerRef: verdict.reviewerRef || '',
    substantiveFiles,
    totalLines,
  });

  const warnings = [];
  const adapter = getAdapter(d);
  const threadDeleted = await maybeDeleteThreadOnClose(state, policy, adapter, d, runDir, warnings);
  if (threadDeleted) {
    persistStateAndIndex(dataDir, state);
  }

  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    runId,
    state: state.state,
    threadDeleted,
    warnings,
  };
}

/**
 * Transitions an open run to terminal ESCALATED state for human resolution.
 */
export function escalateRun(opts = {}, deps) {
  const { dataDir, runId, reason = '' } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }
  const lock = lifecycleLock(dataDir, found.wsHash, runId, d);
  if (!lock.ok) return needsHuman('lock_conflict');
  try {
    const state = readRunState(dataDir, found.wsHash, runId);
    if (!state) return needsHuman('run_not_found');
    return recordEscalation(dataDir, found.runDir, state, reason, d);
  } finally {
    releaseLock(lock.lockPath, { runId });
  }
}

function recordEscalation(dataDir, runDir, state, reason, d) {
  const { runId } = state;
  if (TERMINAL_STATES.includes(state.state)) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'already_terminal', state: state.state };
  }
  const nowIso = new Date(d.now()).toISOString();
  state.state = RUN_STATES.ESCALATED;
  if (isolated(state)) {
    state.cleanupStatus = 'retained';
    state.cleanupReason = 'manual_disposition_required';
  }
  state.reason = applyRedact(d.redact, reason || 'escalated_by_user');
  state.escalatedAt = nowIso;
  state.updatedAt = nowIso;
  persistStateAndIndex(dataDir, state);
  appendAuditEvent(runDir, { type: 'escalated', reason: state.reason });
  return { ok: true, exitCode: EXIT_CODES.OK, runId, state: state.state, reason: state.reason };
}

/**
 * Two-phase rollback of one round (or the entire run from round 1).
 * Transitions SCOPE_VIOLATION -> SCOPE_REVERTED when rolling back currentRound with < 2 consecutive violations.
 */
export async function rollbackRun(opts = {}, deps) {
  const { dataDir, runId } = opts || {};
  const d = mergeDeps(deps);
  const found = findRunById(dataDir, runId);
  if (!found) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: `Run not found: ${runId}` };
  }

  const { wsHash, runDir } = found;
  if (isolated(found.state, readRunContract(runDir))) {
    return withWorktree(dataDir, runId, found, d, (ctx, policy) => discardCheckout(ctx, policy, d, opts), 'rollback');
  }
  const lock = lifecycleLock(dataDir, wsHash, runId, d);
  if (!lock.ok) return needsHuman('lock_conflict');
  try {
    if (worktreeOwner(dataDir, wsHash)) return needsHuman('worktree_pending');
    return await rollbackSource(opts, found, d);
  } finally {
    releaseLock(lock.lockPath, { runId });
  }
}

async function rollbackSource(opts, found, d) {
  const { dataDir, runId, round, force = false, terminate = false } = opts;
  const { wsHash, runDir } = found;
  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();

  const state = readRunState(dataDir, wsHash, runId) || found.state;
  if (state.state === RUN_STATES.RUNNING) {
    return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: 'run_is_active', message: 'Cancel the running job before rolling back.' };
  }

  const contract = readRunContract(runDir);
  if (!contract) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'contract_missing' };
  }
  const { policy } = normalizePolicy(await d.resolveEffectivePolicy({ workspace: contract.workspace, dataDir }));

  if (state.state === RUN_STATES.PATCH_READY && !state.applied) {
    state.state = RUN_STATES.ROLLED_BACK;
    state.reason = 'patch_discarded';
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'rolled_back', reason: 'patch_discarded' });
    const warnings = [];
    const threadDeleted = await maybeDeleteThreadOnClose(state, policy, getAdapter(d), d, runDir, warnings);
    if (threadDeleted) persistStateAndIndex(dataDir, state);
    return {
      ok: true,
      exitCode: EXIT_CODES.OK,
      runId,
      state: state.state,
      restored: [],
      removed: [],
      partialFiles: [],
      conflicts: [],
      threadDeleted,
      warnings,
    };
  }

  const activeBaseRound = getActiveBaseRound(state);
  const revertedSet = getRevertedSet(state);
  const toRound = state.currentRound || 1;

  // If every round up to currentRound was already reverted (e.g. R1 SCOPE_REVERTED, abandoning run),
  // a whole-run rollback (no explicit `round`) cleanly closes the run as ROLLED_BACK.
  if (
    (round === undefined || round === null)
    && state.state === RUN_STATES.SCOPE_REVERTED
    && activeBaseRound > toRound
  ) {
    state.state = RUN_STATES.ROLLED_BACK;
    state.reason = 'rolled_back';
    state.applied = false;
    state.patchVerified = false;
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'rolled_back', reason: 'abandoned_after_scope_revert' });
    const warnings = [];
    const threadDeleted = await maybeDeleteThreadOnClose(state, policy, getAdapter(d), d, runDir, warnings);
    if (threadDeleted) persistStateAndIndex(dataDir, state);
    return {
      ok: true,
      exitCode: EXIT_CODES.OK,
      runId,
      state: state.state,
      restored: [],
      removed: [],
      partialFiles: [],
      conflicts: [],
      threadDeleted,
      warnings,
    };
  }

  const fromRound = round !== undefined && round !== null ? Number(round) : activeBaseRound;
  if (
    !Number.isInteger(fromRound)
    || fromRound < activeBaseRound
    || fromRound > toRound
    || revertedSet.has(fromRound)
  ) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, reason: 'invalid_round' };
  }

  const gitBin = d.gitBin || resolveGitBinary({ env: d.env, platform: d.platform }).command;
  const gitInfo = isGitWorkspace(contract.workspace, { gitBin });

  // If latest round was never audited (e.g. stale_lock_recovered crash) and not already reverted, compute diff right now.
  let latestOverride = null;
  if (!revertedSet.has(toRound)) {
    const latestReceipt = readRoundReceipt(runDir, toRound);
    if (!latestReceipt || !Array.isArray(latestReceipt.changes)) {
      const latestBaseline = readRoundBaseline(runDir, toRound);
      if (latestBaseline) {
        const after = scanWorkspaceAfter({
          workspace: contract.workspace,
          baseline: latestBaseline,
          writeScopes: contract.writeScopes,
          extraDenyReadGlobs: policy.extraDenyReadGlobs,
          gitBin,
          limits: d.limits,
          platform: d.platform,
        });
        const diff = diffBaselineAndAfter({
          baseline: latestBaseline,
          after,
          baselineDir: getBaselineDir(dataDir, wsHash, runId, toRound),
          workspace: contract.workspace,
          writeScopes: contract.writeScopes,
          extraDenyReadGlobs: policy.extraDenyReadGlobs,
          gitBin,
          platform: d.platform,
        });
        latestOverride = diff.changes;
      }
    }
  }

  const mergedChanges = mergeRoundChanges(
    dataDir,
    wsHash,
    runId,
    runDir,
    fromRound,
    toRound,
    latestOverride,
    [...revertedSet],
  );
  const rb = rollbackRound({
    workspace: contract.workspace,
    baselineDir: getBaselineDir(dataDir, wsHash, runId, fromRound),
    changes: mergedChanges,
    isGit: gitInfo.isGit,
    hasHead: gitInfo.hasHead,
    gitBin,
    force,
    limits: d.limits,
    platform: d.platform,
  });

  if (rb.reason === 'secondary_edit_conflict') {
    return { ...rb, runId, state: state.state };
  }

  if (rb.reason === 'partial_rollback') {
    state.state = RUN_STATES.ROLLED_BACK;
    state.reason = 'partial_rollback';
    state.partialRollback = true;
    state.partialFiles = rb.partialFiles;
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'partial_rollback', fromRound, toRound, partialFiles: rb.partialFiles });
    return { ...rb, runId, state: state.state, threadDeleted: false, warnings: [] };
  }

  const isSingleRoundScopeRevert = state.state === RUN_STATES.SCOPE_VIOLATION
    && round !== undefined
    && round !== null
    && fromRound === toRound
    && !terminate
    && (state.consecutiveScopeViolations || 0) < 2;

  const warnings = [];
  let threadDeleted = false;

  if (isSingleRoundScopeRevert) {
    revertedSet.add(fromRound);
    state.revertedRounds = [...revertedSet].sort((a, b) => a - b);
    state.activeBaseRound = computeNextActiveBaseRound(activeBaseRound, revertedSet);
    state.state = RUN_STATES.SCOPE_REVERTED;
    state.reason = 'scope_reverted';
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, {
      type: 'scope_reverted',
      round: fromRound,
      revertedRounds: state.revertedRounds,
      activeBaseRound: state.activeBaseRound,
    });
  } else {
    state.state = RUN_STATES.ROLLED_BACK;
    state.reason = 'rolled_back';
    state.applied = false;
    state.patchVerified = false;
    state.updatedAt = nowIso;
    persistStateAndIndex(dataDir, state);
    appendAuditEvent(runDir, { type: 'rolled_back', fromRound, toRound });
    threadDeleted = await maybeDeleteThreadOnClose(state, policy, getAdapter(d), d, runDir, warnings);
    if (threadDeleted) persistStateAndIndex(dataDir, state);
  }

  return {
    ...rb,
    runId,
    state: state.state,
    threadDeleted,
    warnings,
  };
}

/**
 * Cancels an active run: flags `cancel.flag`, kills `childPid` tree first,
 * waits up to `graceMs` for `runnerPid` to flush receipt & release lock.
 */
export async function cancelRun(opts = {}, deps) {
  const { dataDir, runId, workspace, graceMs = 10000 } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, message: 'dataDir is required.' };
  }

  let wsHash = workspace ? d.workspaceKey(workspace) : '';
  let found = runId ? findRunById(dataDir, runId, wsHash) : null;
  if (!wsHash && found) wsHash = found.wsHash;
  if (!wsHash) {
    return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found', message: 'Provide a valid runId or workspace.' };
  }

  const lockPath = getLockPath(dataDir, wsHash);
  const existingLock = readLock(lockPath);
  if (existingLock?.lifecycle) return needsHuman('lifecycle_in_progress');
  const targetRunId = runId || existingLock?.runId || '';
  if (!found && targetRunId) {
    found = findRunById(dataDir, targetRunId, wsHash);
  }

  const nowIso = new Date(d.now()).toISOString();
  let cancelFlagPath = '';
  if (found && existingLock && (!runId || existingLock.runId === runId)) {
    cancelFlagPath = join(found.runDir, 'cancel.flag');
    try {
      mkdirSync(found.runDir, { recursive: true });
      writeFileSync(cancelFlagPath, JSON.stringify({ requestedAt: nowIso }), 'utf8');
    } catch {
      // Best effort.
    }
  }

  const res = await cancelActiveRun({
    dataDir,
    wsHash,
    runId,
    graceMs,
    isAlive: d.isProcessAlive,
    killTree: d.killProcessTree,
    onTimeoutFinalize: async (lock) => {
      const st = readRunState(dataDir, wsHash, lock.runId);
      if (st && !TERMINAL_STATES.includes(st.state)) {
        st.state = RUN_STATES.FAILED;
        st.reason = 'cancelled';
        st.forcedLockCleanup = true;
        st.updatedAt = new Date(d.now()).toISOString();
        persistStateAndIndex(dataDir, st, 'Run cancelled (lock cleaned after grace timeout).');
        appendAuditEvent(getRunDir(dataDir, wsHash, lock.runId), {
          type: 'cancelled_forced_cleanup',
        });
      }
    },
  });

  if (!res.ok) {
    if (cancelFlagPath && existsSync(cancelFlagPath)) {
      try {
        unlinkSync(cancelFlagPath);
      } catch {
        // Ignore.
      }
    }
    // Handle orphan RUNNING state without an active lock.
    if (found && found.state.state === RUN_STATES.RUNNING) {
      found.state.state = RUN_STATES.FAILED;
      found.state.reason = 'cancelled';
      found.state.updatedAt = nowIso;
      persistStateAndIndex(dataDir, found.state);
      return { ok: true, exitCode: EXIT_CODES.OK, runId: found.state.runId, graceful: false, orphanRecovered: true };
    }
    return { ok: false, exitCode: EXIT_CODES.ERROR, ...res };
  }

  const finalState = targetRunId ? readRunState(dataDir, wsHash, targetRunId) : null;
  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    ...res,
    state: finalState?.state || RUN_STATES.FAILED,
    reason: finalState?.reason || 'cancelled',
  };
}

/**
 * Returns status for a specific `runId` or summary for a `workspace`.
 */
export function getRunStatus(opts = {}, deps) {
  const { dataDir, runId, workspace, conversationId } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, message: 'dataDir is required.' };
  }

  const nowMs = d.now();
  const nowIso = new Date(nowMs).toISOString();

  if (runId) {
    const found = findRunById(dataDir, runId, workspace ? d.workspaceKey(workspace) : '');
    if (!found) {
      return { ok: false, exitCode: EXIT_CODES.ERROR, reason: 'run_not_found' };
    }
    const check = checkAndRecoverStaleLock({
      dataDir,
      wsHash: found.wsHash,
      nowMs,
      isAlive: d.isProcessAlive,
      getStartTime: d.getProcessStartTime,
      killTree: d.killProcessTree,
      onRecover: makeStaleRecoverHandler(dataDir, found.wsHash, nowIso),
    });
    sweepArchivedPendingRuns(dataDir, nowMs);
    const state = readRunState(dataDir, found.wsHash, runId) || found.state;
    const latestReceipt = state.currentRound > 0 ? readRoundReceipt(found.runDir, state.currentRound) : null;
    return {
      ok: true,
      exitCode: EXIT_CODES.OK,
      run: state,
      activeLock: check.activeLock?.runId === runId ? check.activeLock : null,
      latestReceipt,
    };
  }

  const wsHash = workspace ? d.workspaceKey(workspace) : undefined;
  let activeLock = null;
  if (wsHash) {
    const check = checkAndRecoverStaleLock({
      dataDir,
      wsHash,
      nowMs,
      isAlive: d.isProcessAlive,
      getStartTime: d.getProcessStartTime,
      killTree: d.killProcessTree,
      onRecover: makeStaleRecoverHandler(dataDir, wsHash, nowIso),
    });
    activeLock = check.activeLock;
  }

  const recent = listRunsFromIndex(dataDir, { wsHash, nowMs });
  const pendingRes = listPendingRuns({ dataDir, conversationId, workspace, includeOtherConversations: Boolean(workspace) }, d);
  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    wsHash: wsHash || null,
    activeLock,
    runs: recent.runs,
    pending: pendingRes.pending,
    otherPending: pendingRes.otherPending,
  };
}

/**
 * Lists compact recent runs (default 20, max 50). Never returns events.jsonl contents.
 */
export function listRecentRuns(opts = {}, deps) {
  const { dataDir, workspace, workspaceKey, status, limit, includeArchived = true } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, runs: [], total: 0 };
  }
  const wsHash = workspaceKey || (workspace ? d.workspaceKey(workspace) : undefined);
  const res = listRunsFromIndex(dataDir, {
    wsHash,
    status,
    includeArchived,
    limit,
    nowMs: d.now(),
  });
  return { ok: true, exitCode: EXIT_CODES.OK, runs: res.runs, total: res.total };
}

/**
 * Lists pending (unclosed gate-state) runs for an exact non-empty `conversationId`.
 * NEVER wildcards when `conversationId` is empty or missing!
 * Automatically archives pending runs older than 7 days.
 */
export function listPendingRuns(opts = {}, deps) {
  const { dataDir, conversationId, workspace, workspaceKey, includeOtherConversations = false } = opts || {};
  const d = mergeDeps(deps);
  if (!dataDir) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, conversationId: '', pending: [], otherPending: [], archivedCount: 0 };
  }

  const convId = String(conversationId ?? '').trim();
  const wsHash = workspaceKey || (workspace ? d.workspaceKey(workspace) : undefined);
  const { runs, archivedNow } = sweepArchivedPendingRuns(dataDir, d.now());

  const activePending = runs.filter((r) => !r.archived && PENDING_GATE_STATES.includes(r.state) && (!wsHash || r.wsHash === wsHash));

  if (!convId) {
    // Strictly forbid empty conversationId wildcard matching!
    return {
      ok: true,
      exitCode: EXIT_CODES.OK,
      conversationId: '',
      pending: [],
      otherPending: includeOtherConversations && wsHash ? activePending : [],
      archivedCount: archivedNow,
    };
  }

  const pending = [];
  const otherPending = [];
  for (const entry of activePending) {
    if (entry.conversationId && entry.conversationId === convId) {
      pending.push(entry);
    } else if (includeOtherConversations && wsHash) {
      otherPending.push(entry);
    }
  }

  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    conversationId: convId,
    pending,
    otherPending,
    archivedCount: archivedNow,
  };
}

export { readJsonSafe, realpathWithParent };
