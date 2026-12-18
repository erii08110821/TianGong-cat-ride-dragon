/**
 * Public entrypoint for `cat-ride-dragon-core` (MIT, zero external/reverse dependencies).
 */

export {
  runDoctor,
  setWorkspaceTrust,
  isWorkspaceTrusted,
  dispatchRun,
  resumeRun,
  applyPatchRun,
  getRunStatus,
  listRecentRuns,
  listPendingRuns,
  auditRun,
  approveRun,
  escalateRun,
  rollbackRun,
  cancelRun,
  createDefaultDeps,
} from './runner.mjs';

export {
  EXIT_CODES,
  RUN_STATES,
  TERMINAL_STATES,
  PENDING_GATE_STATES,
  BUILTIN_DENY_READ_GLOBS,
  SEC_EXEMPT_SUFFIX_RE,
  PROTECTED_WRITE_GLOBS,
  DEFAULT_SETTINGS,
  DEFAULT_DAILY_REVIEW,
  SNAPSHOT_LIMITS,
  matchGlob,
  isDeniedReadPath,
  isProtectedWritePath,
} from './constants.mjs';

export {
  resolveCodexBinary,
  resolveGitBinary,
  readCodexUserWhitelist,
  parseCmdShim,
} from './codex-discovery.mjs';

export { buildChildEnv } from './env.mjs';

export {
  validateTaskContract,
  validateReviewVerdict,
  clampContractToPolicy,
  matchWriteScope,
  getContractReceiptSchema,
} from './contract.mjs';

export { DragonAdapter } from './adapters/base.mjs';
export {
  CodexExecAdapter,
  buildCodexExecArgs,
  resolveModelSettings,
  parseCodexJsonl,
  parseLoginStatusOutput,
} from './adapters/codex-exec.mjs';

export {
  extractUnifiedDiff,
  validatePatchPaths,
  applyUnifiedDiff,
} from './patch.mjs';
