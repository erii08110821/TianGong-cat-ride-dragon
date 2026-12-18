/**
 * TaskContract & ReviewVerdict validation, realpath boundary checks,
 * and monotonic policy clamping (rejects loosening without silent mutation).
 * Zero external dependencies (Node.js built-ins only).
 */

import { statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  DEFAULT_SETTINGS,
  EXIT_CODES,
  REASONING_EFFORTS,
  SANDBOX_ORDER,
  SUPPORTED_WORKSPACE_MODES,
  VALID_COVERAGE_STATES,
  VALID_DECISIONS,
  VALID_SEVERITIES,
  WORKSPACE_MODE_ORDER,
  isDeniedReadPath,
  isProtectedWritePath,
  matchGlob,
} from './constants.mjs';
import {
  hasControlChars,
  hasParentTraversal,
  isExplicitAbsolute,
  isGlobPattern,
  isPathInside,
  isSafeRunId,
  normalizeRelPath,
  realpathWithParent,
  staticGlobPrefix,
  toPosix,
} from './path-utils.mjs';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateStringArray(val, field, errors, { maxItems = 256, maxLen = 4096 } = {}) {
  if (val === undefined) return [];
  if (!Array.isArray(val)) {
    errors.push({ field, message: `${field} must be an array of strings.` });
    return [];
  }
  if (val.length > maxItems) {
    errors.push({ field, message: `${field} exceeds maximum length (${maxItems}).` });
    return [];
  }
  const out = [];
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i];
    if (typeof item !== 'string') {
      errors.push({ field: `${field}[${i}]`, message: 'Item must be a string.' });
      continue;
    }
    if (item.includes('\0')) {
      errors.push({ field: `${field}[${i}]`, message: 'Item must not contain null bytes.' });
      continue;
    }
    if (item.length > maxLen) {
      errors.push({ field: `${field}[${i}]`, message: `Item exceeds maximum length (${maxLen}).` });
      continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * Checks whether a workspace-relative path falls inside at least one writeScope entry.
 *
 * @param {string} relPath
 * @param {readonly string[]} writeScopes
 * @param {string} [platform]
 * @returns {boolean}
 */
export function matchWriteScope(relPath, writeScopes, platform = process.platform) {
  const norm = normalizeRelPath(relPath);
  if (!norm || !Array.isArray(writeScopes) || writeScopes.length === 0) return false;
  const ci = platform === 'win32';
  const target = ci ? norm.toLowerCase() : norm;

  for (const rawScope of writeScopes) {
    const scope = normalizeRelPath(rawScope);
    if (!scope || scope === '.') continue;
    if (isGlobPattern(scope)) {
      if (matchGlob(scope, norm, { caseInsensitive: ci })) {
        return true;
      }
      continue;
    }
    const cmp = ci ? scope.toLowerCase() : scope;
    if (target === cmp || target.startsWith(`${cmp}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes a TaskContract.
 * Does not mutate `raw`.
 */
export function validateTaskContract(raw, opts = {}) {
  const {
    extraDenyReadGlobs = [],
    requireWorkspaceExists = true,
    platform = process.platform,
  } = opts;

  const errors = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      errors: [{ field: 'contract', message: 'TaskContract must be a plain object.' }],
    };
  }

  const contractVersion = raw.contractVersion === undefined ? 1 : raw.contractVersion;
  if (contractVersion !== 1) {
    errors.push({ field: 'contractVersion', message: 'contractVersion must be 1.' });
  }

  if (raw.runId !== undefined && !isSafeRunId(raw.runId)) {
    errors.push({ field: 'runId', message: 'runId contains invalid characters or length.' });
  }

  let conversationId = '';
  if (raw.conversationId !== undefined) {
    if (typeof raw.conversationId !== 'string' || hasControlChars(raw.conversationId)) {
      errors.push({ field: 'conversationId', message: 'conversationId must be a clean string.' });
    } else {
      conversationId = raw.conversationId.trim();
    }
  }

  let sliceId;
  if (raw.sliceId !== undefined && raw.sliceId !== null && raw.sliceId !== '') {
    if (typeof raw.sliceId !== 'string' || hasControlChars(raw.sliceId)) {
      errors.push({ field: 'sliceId', message: 'sliceId must be a clean string.' });
    } else {
      sliceId = raw.sliceId.trim();
    }
  }

  if (typeof raw.goal !== 'string' || !raw.goal.trim()) {
    errors.push({ field: 'goal', message: 'goal must be a non-empty string.' });
  }

  let workspaceReal = '';
  if (typeof raw.workspace !== 'string' || !raw.workspace.trim() || raw.workspace.includes('\0')) {
    errors.push({ field: 'workspace', message: 'workspace must be a non-empty path string.' });
  } else {
    const trimmedWs = raw.workspace.trim();
    if (requireWorkspaceExists) {
      try {
        const st = statSync(trimmedWs);
        if (!st.isDirectory()) {
          errors.push({ field: 'workspace', message: 'workspace must be an existing directory.' });
        } else {
          workspaceReal = realpathWithParent(trimmedWs);
        }
      } catch {
        errors.push({ field: 'workspace', message: 'workspace does not exist or is inaccessible.' });
      }
    } else {
      try {
        workspaceReal = realpathWithParent(trimmedWs);
      } catch (err) {
        errors.push({ field: 'workspace', message: `Unable to resolve workspace: ${err.message}` });
      }
    }
  }

  const rawWriteScopes = validateStringArray(raw.writeScopes, 'writeScopes', errors, { maxItems: 256, maxLen: 512 });
  if (!Array.isArray(raw.writeScopes) || raw.writeScopes.length === 0) {
    errors.push({ field: 'writeScopes', message: 'writeScopes must be a non-empty array of paths or globs.' });
  }

  const writeScopes = [];
  for (let i = 0; i < rawWriteScopes.length; i += 1) {
    const entry = rawWriteScopes[i].trim();
    const field = `writeScopes[${i}]`;
    if (!entry || hasControlChars(entry)) {
      errors.push({ field, message: 'writeScope must be a non-empty path without control characters.' });
      continue;
    }
    if (isExplicitAbsolute(entry)) {
      errors.push({ field, message: `Absolute path is forbidden in writeScopes: ${entry}` });
      continue;
    }
    if (hasParentTraversal(entry)) {
      errors.push({ field, message: `Parent directory traversal (..) is forbidden in writeScopes: ${entry}` });
      continue;
    }
    const norm = normalizeRelPath(entry);
    if (!norm || norm === '.') {
      errors.push({ field, message: 'writeScope cannot be empty or ".".' });
      continue;
    }
    if (isProtectedWritePath(norm)) {
      errors.push({ field, message: `Protected path is forbidden in writeScopes: ${norm}` });
      continue;
    }

    const prefix = staticGlobPrefix(norm);
    if (prefix && isProtectedWritePath(prefix)) {
      errors.push({ field, message: `Protected prefix is forbidden in writeScopes: ${prefix}` });
      continue;
    }
    if (workspaceReal && prefix) {
      try {
        const resolved = realpathWithParent(join(workspaceReal, prefix));
        if (!isPathInside(resolved, workspaceReal, platform)) {
          errors.push({ field, message: `writeScope resolves outside workspace (symlink escape): ${entry}` });
          continue;
        }
        const resolvedRel = toPosix(relative(workspaceReal, resolved));
        if (resolvedRel && isProtectedWritePath(resolvedRel)) {
          errors.push({ field, message: `writeScope symlink targets protected path: ${entry}` });
          continue;
        }
      } catch (err) {
        errors.push({ field, message: `Failed to resolve writeScope ${entry}: ${err.message}` });
        continue;
      }
    }
    writeScopes.push(norm);
  }

  const rawReadOnly = validateStringArray(raw.readOnlyScopes, 'readOnlyScopes', errors, { maxItems: 256, maxLen: 512 });
  const readOnlyScopes = [];
  for (let i = 0; i < rawReadOnly.length; i += 1) {
    const entry = rawReadOnly[i].trim();
    const field = `readOnlyScopes[${i}]`;
    if (!entry || isExplicitAbsolute(entry) || hasParentTraversal(entry)) {
      errors.push({ field, message: `Invalid readOnlyScope: ${entry}` });
      continue;
    }
    const norm = normalizeRelPath(entry);
    if (norm) readOnlyScopes.push(norm);
  }

  const rawContext = validateStringArray(raw.contextFiles, 'contextFiles', errors, { maxItems: 256, maxLen: 512 });
  const contextFiles = [];
  for (let i = 0; i < rawContext.length; i += 1) {
    const entry = rawContext[i].trim();
    const field = `contextFiles[${i}]`;
    if (!entry || hasControlChars(entry)) {
      errors.push({ field, message: 'contextFile must be a non-empty path without control characters.' });
      continue;
    }
    if (isExplicitAbsolute(entry)) {
      errors.push({ field, message: `Absolute path is forbidden in contextFiles: ${entry}` });
      continue;
    }
    if (hasParentTraversal(entry)) {
      errors.push({ field, message: `Parent traversal (..) is forbidden in contextFiles: ${entry}` });
      continue;
    }
    const norm = normalizeRelPath(entry);
    if (!norm) {
      errors.push({ field, message: 'contextFile is empty after normalization.' });
      continue;
    }
    if (isDeniedReadPath(norm, extraDenyReadGlobs)) {
      errors.push({ field, code: 'denied_read_path', message: `contextFile hits denyReadGlobs: ${norm}` });
      continue;
    }
    if (workspaceReal) {
      try {
        const resolved = realpathWithParent(join(workspaceReal, norm));
        if (!isPathInside(resolved, workspaceReal, platform)) {
          errors.push({ field, message: `contextFile resolves outside workspace: ${entry}` });
          continue;
        }
        const resolvedRel = toPosix(relative(workspaceReal, resolved));
        if (resolvedRel && isDeniedReadPath(resolvedRel, extraDenyReadGlobs)) {
          errors.push({ field, code: 'denied_read_path', message: `contextFile symlink targets denied path: ${entry}` });
          continue;
        }
      } catch (err) {
        errors.push({ field, message: `Failed to resolve contextFile ${entry}: ${err.message}` });
        continue;
      }
    }
    contextFiles.push(norm);
  }

  const constraints = validateStringArray(raw.constraints, 'constraints', errors);
  const acceptanceCriteria = validateStringArray(raw.acceptanceCriteria, 'acceptanceCriteria', errors);
  const verifyCommands = validateStringArray(raw.verifyCommands, 'verifyCommands', errors);

  const workspaceMode = raw.workspaceMode ?? DEFAULT_SETTINGS.defaultWorkspaceMode;
  if (Object.hasOwn(raw, 'executionRoot')) {
    errors.push({ field: 'executionRoot', message: 'Only the runner may select an execution directory.' });
  }
  if (workspaceMode === 'worktree' && writeScopes.some(scope => isDeniedReadPath(scope, extraDenyReadGlobs))) {
    errors.push({ field: 'writeScopes', message: 'Denied paths cannot be checked out for writing.' });
  }
  if (!SUPPORTED_WORKSPACE_MODES.includes(workspaceMode)) {
    errors.push({
      field: 'workspaceMode',
      message: `workspaceMode must be one of: ${SUPPORTED_WORKSPACE_MODES.join(', ')}.`,
    });
  }

  const sandbox = raw.sandbox ?? (workspaceMode === 'patch-only' ? 'read-only' : DEFAULT_SETTINGS.defaultSandbox);
  if (workspaceMode === 'worktree' && sandbox !== 'workspace-write') {
    errors.push({ field: 'sandbox', message: 'worktree requires an authorized workspace-write sandbox.' });
  }
  if (!SANDBOX_ORDER.includes(sandbox)) {
    errors.push({
      field: 'sandbox',
      message: `sandbox must be one of: ${SANDBOX_ORDER.join(', ')} (danger-full-access is forbidden).`,
    });
  }

  const timeoutSec = raw.timeoutSec ?? DEFAULT_SETTINGS.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    errors.push({ field: 'timeoutSec', message: 'timeoutSec must be an integer between 1 and 3600.' });
  }

  const maxRounds = raw.maxRounds ?? DEFAULT_SETTINGS.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) {
    errors.push({ field: 'maxRounds', message: 'maxRounds must be an integer between 1 and 5.' });
  }

  let maxDiffFiles;
  if (raw.maxDiffFiles !== undefined) {
    if (!Number.isInteger(raw.maxDiffFiles) || raw.maxDiffFiles < 1 || raw.maxDiffFiles > 200) {
      errors.push({ field: 'maxDiffFiles', message: 'maxDiffFiles must be an integer between 1 and 200.' });
    } else {
      maxDiffFiles = raw.maxDiffFiles;
    }
  }

  let maxDiffLines;
  if (raw.maxDiffLines !== undefined) {
    if (!Number.isInteger(raw.maxDiffLines) || raw.maxDiffLines < 1 || raw.maxDiffLines > 20000) {
      errors.push({ field: 'maxDiffLines', message: 'maxDiffLines must be an integer between 1 and 20000.' });
    } else {
      maxDiffLines = raw.maxDiffLines;
    }
  }

  let model = '';
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== 'string' || hasControlChars(raw.model) || raw.model.length > 128) {
      errors.push({ field: 'model', message: 'model must be a clean string (<= 128 chars).' });
    } else {
      model = raw.model.trim();
    }
  }

  let reasoningEffort = '';
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
    if (typeof raw.reasoningEffort !== 'string' || !REASONING_EFFORTS.includes(raw.reasoningEffort.trim())) {
      errors.push({
        field: 'reasoningEffort',
        message: `reasoningEffort must be one of: ${REASONING_EFFORTS.join(', ')}.`,
      });
    } else {
      reasoningEffort = raw.reasoningEffort.trim();
    }
  }

  if (errors.length > 0) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, errors };
  }

  const contract = {
    contractVersion: 1,
    runId: raw.runId,
    conversationId,
    ...(sliceId ? { sliceId } : {}),
    workspace: workspaceReal,
    goal: raw.goal.trim(),
    contextFiles,
    writeScopes,
    readOnlyScopes,
    constraints,
    acceptanceCriteria,
    verifyCommands,
    workspaceMode,
    sandbox,
    model,
    reasoningEffort,
    timeoutSec,
    maxRounds,
    ...(maxDiffFiles !== undefined ? { maxDiffFiles } : {}),
    ...(maxDiffLines !== undefined ? { maxDiffLines } : {}),
  };

  return { ok: true, contract };
}

/**
 * Checks that `contract` does not loosen any bound in `effectivePolicy`.
 * Returns `{ ok: false, exitCode: 2, violations }` without mutating `contract`.
 */
export function clampContractToPolicy(contract, effectivePolicy = DEFAULT_SETTINGS) {
  const policy = { ...DEFAULT_SETTINGS, ...(effectivePolicy || {}) };
  const violations = [];

  const reqSandboxIdx = SANDBOX_ORDER.indexOf(contract.sandbox);
  const polSandboxIdx = SANDBOX_ORDER.indexOf(policy.defaultSandbox);
  if (reqSandboxIdx === -1 || (polSandboxIdx !== -1 && reqSandboxIdx < polSandboxIdx)) {
    violations.push({
      field: 'sandbox',
      requested: contract.sandbox,
      allowed: policy.defaultSandbox,
      message: `Contract sandbox "${contract.sandbox}" is looser than effectivePolicy "${policy.defaultSandbox}".`,
    });
  }

  const reqModeIdx = WORKSPACE_MODE_ORDER.indexOf(contract.workspaceMode);
  const polModeIdx = WORKSPACE_MODE_ORDER.indexOf(policy.defaultWorkspaceMode);
  if (reqModeIdx === -1 || (polModeIdx !== -1 && reqModeIdx < polModeIdx)) {
    violations.push({
      field: 'workspaceMode',
      requested: contract.workspaceMode,
      allowed: policy.defaultWorkspaceMode,
      message: `Contract workspaceMode "${contract.workspaceMode}" is looser than effectivePolicy "${policy.defaultWorkspaceMode}".`,
    });
  }

  if (Number.isFinite(policy.timeoutSec) && contract.timeoutSec > policy.timeoutSec) {
    violations.push({
      field: 'timeoutSec',
      requested: contract.timeoutSec,
      allowed: policy.timeoutSec,
      message: `Contract timeoutSec (${contract.timeoutSec}) exceeds effectivePolicy (${policy.timeoutSec}).`,
    });
  }

  if (Number.isFinite(policy.maxRounds) && contract.maxRounds > policy.maxRounds) {
    violations.push({
      field: 'maxRounds',
      requested: contract.maxRounds,
      allowed: policy.maxRounds,
      message: `Contract maxRounds (${contract.maxRounds}) exceeds effectivePolicy (${policy.maxRounds}).`,
    });
  }

  if (
    contract.maxDiffFiles !== undefined
    && Number.isFinite(policy.maxDiffFiles)
    && contract.maxDiffFiles > policy.maxDiffFiles
  ) {
    violations.push({
      field: 'maxDiffFiles',
      requested: contract.maxDiffFiles,
      allowed: policy.maxDiffFiles,
      message: `Contract maxDiffFiles (${contract.maxDiffFiles}) exceeds effectivePolicy (${policy.maxDiffFiles}).`,
    });
  }

  if (
    contract.maxDiffLines !== undefined
    && Number.isFinite(policy.maxDiffLines)
    && contract.maxDiffLines > policy.maxDiffLines
  ) {
    violations.push({
      field: 'maxDiffLines',
      requested: contract.maxDiffLines,
      allowed: policy.maxDiffLines,
      message: `Contract maxDiffLines (${contract.maxDiffLines}) exceeds effectivePolicy (${policy.maxDiffLines}).`,
    });
  }

  if (violations.length > 0) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, violations };
  }
  return { ok: true, contract };
}

/**
 * Validates and normalizes a ReviewVerdict.
 */
export function validateReviewVerdict(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      errors: [{ field: 'verdict', message: 'ReviewVerdict must be a plain object.' }],
    };
  }

  if (raw.runId !== undefined && !isSafeRunId(raw.runId)) {
    errors.push({ field: 'runId', message: 'Invalid runId.' });
  }

  if (raw.round !== undefined && (!Number.isInteger(raw.round) || raw.round < 1)) {
    errors.push({ field: 'round', message: 'round must be a positive integer.' });
  }
  if (raw.candidateDigest !== undefined && (typeof raw.candidateDigest !== 'string'
      || !/^[0-9a-f]{64}$/.test(raw.candidateDigest))) {
    errors.push({ field: 'candidateDigest', message: 'Expected a SHA256 candidate digest.' });
  }

  if (!VALID_DECISIONS.includes(raw.decision)) {
    errors.push({
      field: 'decision',
      message: `decision must be one of: ${VALID_DECISIONS.join(', ')}.`,
    });
  }

  const findings = [];
  if (raw.findings !== undefined) {
    if (!Array.isArray(raw.findings)) {
      errors.push({ field: 'findings', message: 'findings must be an array.' });
    } else {
      for (let i = 0; i < raw.findings.length; i += 1) {
        const f = raw.findings[i];
        const prefix = `findings[${i}]`;
        if (!isPlainObject(f)) {
          errors.push({ field: prefix, message: 'Finding must be an object.' });
          continue;
        }
        const severity = typeof f.severity === 'string' ? f.severity.trim().toLowerCase() : '';
        if (!VALID_SEVERITIES.includes(severity)) {
          errors.push({ field: `${prefix}.severity`, message: `Invalid severity: ${f.severity}` });
        }
        if (typeof f.file !== 'string' || !f.file.trim()) {
          errors.push({ field: `${prefix}.file`, message: 'file is required.' });
        }
        if (!Number.isInteger(f.line) || f.line < 1) {
          errors.push({ field: `${prefix}.line`, message: 'line must be an integer >= 1.' });
        }
        if (typeof f.trigger !== 'string' || !f.trigger.trim()) {
          errors.push({ field: `${prefix}.trigger`, message: 'trigger is required.' });
        }
        if (typeof f.impact !== 'string' || !f.impact.trim()) {
          errors.push({ field: `${prefix}.impact`, message: 'impact is required.' });
        }
        const requiredFix = typeof f.requiredFix === 'string' ? f.requiredFix.trim() : '';
        if (raw.decision === 'revise' && !requiredFix) {
          errors.push({ field: `${prefix}.requiredFix`, message: 'requiredFix is required for revise decision.' });
        }
        findings.push({
          severity,
          file: String(f.file || '').trim(),
          line: f.line,
          trigger: String(f.trigger || '').trim(),
          impact: String(f.impact || '').trim(),
          requiredFix,
        });
      }
    }
  }

  const coverage = [];
  if (raw.coverage !== undefined) {
    if (!Array.isArray(raw.coverage)) {
      errors.push({ field: 'coverage', message: 'coverage must be an array.' });
    } else {
      for (let i = 0; i < raw.coverage.length; i += 1) {
        const c = raw.coverage[i];
        const prefix = `coverage[${i}]`;
        if (!isPlainObject(c)) {
          errors.push({ field: prefix, message: 'Coverage entry must be an object.' });
          continue;
        }
        const file = typeof c.file === 'string' ? normalizeRelPath(c.file.trim()) : '';
        if (!file) {
          errors.push({ field: `${prefix}.file`, message: 'file is required.' });
        }
        if (!VALID_COVERAGE_STATES.includes(c.state)) {
          errors.push({
            field: `${prefix}.state`,
            message: `state must be one of: ${VALID_COVERAGE_STATES.join(', ')}.`,
          });
        }
        coverage.push({
          file: file || '',
          state: c.state,
          ...(typeof c.note === 'string' && c.note.trim() ? { note: c.note.trim() } : {}),
        });
      }
    }
  }

  const verified = validateStringArray(raw.verified, 'verified', errors);
  const unverifiedBoundaries = validateStringArray(raw.unverifiedBoundaries, 'unverifiedBoundaries', errors);

  let reviewerRef = '';
  if (raw.reviewerRef !== undefined && raw.reviewerRef !== null) {
    if (typeof raw.reviewerRef !== 'string' || hasControlChars(raw.reviewerRef) || raw.reviewerRef.length > 256) {
      errors.push({ field: 'reviewerRef', message: 'reviewerRef must be a clean string (<= 256 chars).' });
    } else {
      reviewerRef = raw.reviewerRef.trim();
    }
  }

  if (errors.length > 0) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, errors };
  }

  return {
    ok: true,
    verdict: {
      ...(raw.runId ? { runId: raw.runId } : {}),
      ...(raw.round !== undefined ? { round: raw.round } : {}),
      ...(raw.candidateDigest !== undefined ? { candidateDigest: raw.candidateDigest } : {}),
      decision: raw.decision,
      findings,
      coverage,
      verified,
      unverifiedBoundaries,
      reviewerRef,
    },
  };
}

/**
 * JSON Schema passed to Codex CLI `--output-schema` for structured receipts.
 */
export function getContractReceiptSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'summary', 'changedFiles', 'commandsRun', 'unresolved'],
    properties: {
      status: {
        type: 'string',
        enum: ['completed', 'partial', 'blocked', 'failed'],
      },
      summary: {
        type: 'string',
      },
      changedFiles: {
        type: 'array',
        items: { type: 'string' },
      },
      commandsRun: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['command', 'exitCode', 'summary'],
          properties: {
            command: { type: 'string' },
            exitCode: { type: 'integer' },
            summary: { type: 'string' },
          },
        },
      },
      unresolved: {
        type: 'array',
        items: { type: 'string' },
      },
    },
  };
}
