/**
 * Core constants, enums, deny/protected path baselines, and ReDoS-safe glob matching.
 * Zero external dependencies (Node.js built-ins only).
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  INVALID_CONTRACT: 2,
  WARNING: 3,
  NEEDS_HUMAN: 4,
});

export const RUN_STATES = Object.freeze({
  CONTRACT_FROZEN: 'CONTRACT_FROZEN',
  SNAPSHOTTED: 'SNAPSHOTTED',
  RUNNING: 'RUNNING',
  FAILED: 'FAILED',
  AUDITED: 'AUDITED',
  SCOPE_VIOLATION: 'SCOPE_VIOLATION',
  SCOPE_REVERTED: 'SCOPE_REVERTED',
  PATCH_READY: 'PATCH_READY',
  APPLIED: 'APPLIED',
  IN_REVIEW: 'IN_REVIEW',
  REVISION_REQUESTED: 'REVISION_REQUESTED',
  APPROVED: 'APPROVED',
  ROLLED_BACK: 'ROLLED_BACK',
  ESCALATED: 'ESCALATED',
});

export const TERMINAL_STATES = Object.freeze([
  RUN_STATES.APPROVED,
  RUN_STATES.ROLLED_BACK,
  RUN_STATES.ESCALATED,
]);

export const PENDING_GATE_STATES = Object.freeze([
  RUN_STATES.IN_REVIEW,
  RUN_STATES.APPLIED,
  RUN_STATES.PATCH_READY,
  RUN_STATES.SCOPE_VIOLATION,
  RUN_STATES.SCOPE_REVERTED,
  RUN_STATES.FAILED,
]);

/**
 * Immutable 16-entry baseline of sensitive read paths blocked from explicit injection
 * and monitored for unexpected modification during runs.
 */
export const BUILTIN_DENY_READ_GLOBS = Object.freeze([
  '.env',
  '.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*id_rsa*',
  '**/*id_ed25519*',
  '**/*id_ecdsa*',
  '**/credentials*.json',
  '**/*.p12',
  '**/.git/config',
  '**/.codex/**',
  '**/.gemini/**',
  '**/.npmrc',
  '**/.pypirc',
  '**/.aws/**',
  '**/.netrc',
]);

/**
 * Directory-scoped sensitive globs that are NOT exempted by template/example suffixes.
 */
const NON_EXEMPT_DENY_PREFIXES = Object.freeze([
  '.git/',
  '.codex/',
  '.gemini/',
  '.aws/',
]);

export const SEC_EXEMPT_SUFFIX_RE = /\.(?:example|sample|template|dist)$/i;

export const PROTECTED_WRITE_GLOBS = Object.freeze([
  '.git/**',
  '.tiangong/**',
  '.agents/**',
  '.codex/**',
  '.gemini/**',
]);

export const PROTECTED_WRITE_DIRS = Object.freeze([
  '.git',
  '.tiangong',
  '.agents',
  '.codex',
  '.gemini',
]);

/**
 * Strictness order: higher index means stricter policy.
 */
export const SANDBOX_ORDER = Object.freeze(['workspace-write', 'read-only']);

/**
 * Strictness order: higher index means stricter policy.
 */
export const WORKSPACE_MODE_ORDER = Object.freeze(['in-place', 'worktree', 'patch-only']);

// Explicit task modes. Host defaults and settings stay on the two M1 modes until writeback ships.
export const SUPPORTED_WORKSPACE_MODES = WORKSPACE_MODE_ORDER;

export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

export const VALID_DECISIONS = Object.freeze(['approve', 'revise', 'rollback', 'escalate']);

export const VALID_COVERAGE_STATES = Object.freeze(['inspected', 'inapplicable', 'blocked']);

export const VALID_SEVERITIES = Object.freeze([
  'critical',
  'blocker',
  'high',
  'major',
  'medium',
  'minor',
  'low',
  'info',
  'nit',
]);

export const BLOCKING_SEVERITIES = Object.freeze(new Set([
  'critical',
  'blocker',
  'high',
  'major',
]));

export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 1,
  enabled: false,
  autoInjectEnabled: false,
  stopGuardEnabled: true,
  adapter: 'codex-exec',
  codexPath: 'codex',
  defaultModel: '',
  defaultReasoningEffort: '',
  proxyMode: 'inherit_system',
  defaultSandbox: 'workspace-write',
  defaultWorkspaceMode: 'in-place',
  disableCodexMcp: true,
  autoDeleteThreadOnClose: false,
  extraDenyReadGlobs: Object.freeze([]),
  timeoutSec: 900,
  maxRounds: 3,
  maxDiffFiles: 25,
  maxDiffLines: 1500,
  runHygieneAudit: true,
  syncBlueprint: false,
});

export const DEFAULT_DAILY_REVIEW = Object.freeze({
  minSubstantiveFiles: 3,
  minChangedLines: 60,
});

export const SNAPSHOT_LIMITS = Object.freeze({
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  gitMaxBuffer: 16 * 1024 * 1024,
});

export const LOCK_GRACE_SEC = 120;
export const PENDING_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RECENT_RUNS_DEFAULT_LIMIT = 20;
export const RECENT_RUNS_MAX_LIMIT = 50;
export const COMPACT_RECEIPT_MAX_BYTES = 1536;

export const IGNORED_WALK_DIRS = Object.freeze(new Set([
  '.git',
  'node_modules',
  'dist',
  'release',
  '.next',
  '.nuxt',
  'build',
  'out',
  'target',
  '.venv',
  '__pycache__',
  '.cache',
]));

function normalizeGlobInput(raw) {
  let s = String(raw ?? '').replace(/\\/g, '/');
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * Iterative two-pointer matcher for a single path segment supporting `*` and `?`.
 * Guaranteed O(n * m) worst case with zero regex backtracking.
 */
function matchSegment(pattern, value) {
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === value[vi])) {
      pi += 1;
      vi += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = vi;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

/**
 * Zero-dependency, ReDoS-safe POSIX glob matcher supporting `**`, `*`, and `?`.
 * `**` matches zero or more path segments.
 *
 * @param {string} pattern
 * @param {string} targetPath
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchGlob(pattern, targetPath, opts = {}) {
  const normPattern = normalizeGlobInput(pattern);
  const normTarget = normalizeGlobInput(targetPath);
  if (!normPattern || !normTarget) return false;

  const ci = opts.caseInsensitive === true;
  const pStr = ci ? normPattern.toLowerCase() : normPattern;
  const tStr = ci ? normTarget.toLowerCase() : normTarget;

  const pSegs = pStr.split('/');
  const tSegs = tStr.split('/');

  const pLen = pSegs.length;
  const tLen = tSegs.length;

  // DP over segments: dp[j] indicates pSegs[0..i-1] matches tSegs[0..j-1].
  let dp = new Uint8Array(tLen + 1);
  dp[0] = 1;

  for (let i = 1; i <= pLen; i += 1) {
    const next = new Uint8Array(tLen + 1);
    const seg = pSegs[i - 1];
    if (seg === '**') {
      let seen = 0;
      for (let j = 0; j <= tLen; j += 1) {
        if (dp[j]) seen = 1;
        next[j] = seen;
      }
    } else {
      for (let j = 1; j <= tLen; j += 1) {
        if (dp[j - 1] && matchSegment(seg, tSegs[j - 1])) {
          next[j] = 1;
        }
      }
    }
    dp = next;
  }

  return dp[tLen] === 1;
}

function isInsideNonExemptSecretDir(lowerPath) {
  for (const prefix of NON_EXEMPT_DENY_PREFIXES) {
    const bare = prefix.slice(0, -1);
    if (lowerPath === bare || lowerPath.startsWith(prefix) || lowerPath.includes(`/${prefix}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `relPath` hits BUILTIN_DENY_READ_GLOBS or `extraGlobs`
 * (respecting SEC_EXEMPT_SUFFIX_RE for non-secret-directory files).
 *
 * @param {string} relPath
 * @param {readonly string[]} [extraGlobs]
 * @returns {boolean}
 */
export function isDeniedReadPath(relPath, extraGlobs = []) {
  const norm = normalizeGlobInput(relPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const base = norm.includes('/') ? norm.slice(norm.lastIndexOf('/') + 1) : norm;
  const exempt = SEC_EXEMPT_SUFFIX_RE.test(base) && !isInsideNonExemptSecretDir(lower);

  const allGlobs = extraGlobs && extraGlobs.length > 0
    ? [...BUILTIN_DENY_READ_GLOBS, ...extraGlobs]
    : BUILTIN_DENY_READ_GLOBS;

  for (const rawGlob of allGlobs) {
    const glob = normalizeGlobInput(rawGlob);
    if (!glob) continue;
    const isDirGlob = glob.endsWith('/**');
    const dirBare = isDirGlob ? glob.slice(0, -3) : '';
    const matched = matchGlob(glob, norm, { caseInsensitive: true })
      || (isDirGlob && dirBare && matchGlob(dirBare, norm, { caseInsensitive: true }))
      || (!glob.includes('/') && matchGlob(glob, base, { caseInsensitive: true }));
    if (matched) {
      if (exempt) return false;
      return true;
    }
  }

  return false;
}

/**
 * Returns true if `relPath` hits PROTECTED_WRITE_GLOBS (or is the protected dir itself
 * or contains a nested `.git` segment).
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isProtectedWritePath(relPath) {
  const norm = normalizeGlobInput(relPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const segs = lower.split('/');

  for (const dir of PROTECTED_WRITE_DIRS) {
    if (segs[0] === dir) return true;
  }
  if (segs.includes('.git')) return true;

  for (const glob of PROTECTED_WRITE_GLOBS) {
    if (matchGlob(glob, norm, { caseInsensitive: true })) {
      return true;
    }
  }
  return false;
}
