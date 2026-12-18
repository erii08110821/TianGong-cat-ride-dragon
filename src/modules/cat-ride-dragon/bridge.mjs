/**
 * TianGong <-> cat-ride-dragon dependency injection bridge.
 * Connects `packages/cat-ride-dragon` (zero reverse dependencies) to TianGong's
 * settings, project-policy, workspace-key, privacy-redact, untrusted-fence,
 * hygiene-audit, and low-quota protection.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { readQuotaSamples } from '../../core/antigravity-db.mjs';
import { resolveEffectivePolicy } from '../../core/project-policy.mjs';
import { redactCredentialText, redactSensitiveText } from '../../core/privacy-redact.mjs';
import { auditWorkspaceHygiene, formatHygieneFindings } from '../../core/repo-hygiene-audit.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, loadSettings } from '../../core/settings.mjs';
import { wrapUntrustedContent } from '../../core/untrusted-fence.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { isConversationInWindDown } from '../quota-guard/helpers.mjs';

/**
 * Redacts credentials, Bidi controls, conversation URIs, and personal home paths.
 *
 * @param {unknown} input
 * @returns {string}
 */
export function redactDragonText(input) {
  const step1 = redactSensitiveText(String(input ?? ''));
  return redactCredentialText(step1);
}

/**
 * Resolves effective `catRideDragon` and `dailyReview` policy for a workspace.
 * Falls back Fail-Open to global sanitized settings when workspace policy cannot be resolved.
 *
 * @param {{ workspace?: string, dataDir?: string, now?: number }} [opts]
 */
export function resolveDragonEffectivePolicy({ workspace = '', dataDir, now = Date.now() } = {}) {
  const resolvedDataDir = getPluginDataDir(dataDir);
  const base = loadSettings({ dataDir: resolvedDataDir });
  let effective = base;

  if (typeof workspace === 'string' && workspace.trim()) {
    try {
      const merged = resolveEffectivePolicy(base, workspace.trim(), {
        dataDir: resolvedDataDir,
        now,
        emitEvents: false
      });
      if (merged?.settings) {
        effective = merged.settings;
      }
    } catch {
      // Fail-Open to global settings when workspace path cannot be hashed.
    }
  }

  return {
    globalEnabled: Boolean(effective?.enabled),
    catRideDragon: effective?.modules?.catRideDragon || { ...DEFAULT_SETTINGS.modules.catRideDragon },
    dailyReview: effective?.modules?.quotaGuard?.dailyReview || { ...DEFAULT_SETTINGS.modules.quotaGuard.dailyReview },
    settings: effective
  };
}

/**
 * Checks TianGong low-quota soft-freeze / hard-stop state for `dispatch` / `resume`.
 * Read/closeout commands (`status` / `audit` / `rollback` / `cancel` / `escalate`) do not call this gate.
 *
 * @param {{ dataDir?: string, appDataDir?: string, quotaSamplesPath?: string, conversationId?: string, now?: number }} [opts]
 * @returns {{ blocked: boolean, mode: string, reason: string }}
 */
export function checkDragonLowQuota({
  dataDir,
  appDataDir,
  quotaSamplesPath,
  conversationId = '',
  now = Date.now()
} = {}) {
  try {
    const resolvedDataDir = getPluginDataDir(dataDir);
    const settings = loadSettings({ dataDir: resolvedDataDir });
    const qg = settings?.modules?.quotaGuard;
    if (!qg?.enabled || !qg?.quota?.enabled) {
      return { blocked: false, mode: 'normal', reason: '' };
    }

    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir: resolvedDataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });

    if (quota?.byok?.active) {
      return { blocked: false, mode: 'byok', reason: '' };
    }

    const convId = String(conversationId || '').trim();
    const inWindDown = isConversationInWindDown(convId, quota, qg, {
      dataDir: resolvedDataDir,
      now,
      includeSoftFreeze: true
    });

    if (!inWindDown) {
      return { blocked: false, mode: 'normal', reason: '' };
    }

    const isHard = isConversationInWindDown(convId, quota, qg, {
      dataDir: resolvedDataDir,
      now,
      includeSoftFreeze: false
    });

    const parts = [];
    if (quota?.fiveHour?.fresh) {
      parts.push(`5h remaining ${quota.fiveHour.remainingPct}%`);
    }
    if (quota?.weekly?.fresh) {
      parts.push(`weekly remaining ${quota.weekly.remainingPct}%`);
    }
    const mode = isHard ? 'hard_stop' : 'soft_freeze';
    const summary = parts.length > 0 ? ` (${parts.join(', ')})` : '';
    return {
      blocked: true,
      mode,
      reason: `Blocked by TianGong low-quota protection (${mode})${summary}. Closeout commands (status/audit/rollback/cancel/escalate) remain allowed.`
    };
  } catch {
    return { blocked: false, mode: 'normal', reason: '' };
  }
}

/**
 * Creates the dependency-injection container for `packages/cat-ride-dragon/src/index.mjs`.
 *
 * @param {{
 *   dataDir?: string,
 *   appDataDir?: string,
 *   quotaSamplesPath?: string,
 *   conversationId?: string,
 *   now?: () => number,
 *   overrides?: Record<string, unknown>
 * }} [opts]
 */
export function createDragonBridgeDeps(opts = {}) {
  const {
    dataDir,
    appDataDir,
    quotaSamplesPath,
    conversationId = '',
    now,
    overrides = {}
  } = opts || {};

  const getNowMs = typeof now === 'function' ? now : () => Date.now();

  return {
    resolveEffectivePolicy: async ({ workspace, dataDir: callDataDir } = {}) => {
      const resolved = resolveDragonEffectivePolicy({
        workspace,
        dataDir: callDataDir || dataDir,
        now: getNowMs()
      });
      if (typeof overrides?.codexPath === 'string' && overrides.codexPath.trim()) {
        resolved.catRideDragon = {
          ...resolved.catRideDragon,
          codexPath: overrides.codexPath.trim()
        };
      }
      return resolved;
    },

    workspaceKey: (workspace) => workspaceHash(workspace, { requireExists: false }),

    redact: (input) => redactDragonText(input),

    wrapUntrusted: (text, wrapOpts = {}) => wrapUntrustedContent(text, wrapOpts),

    hygieneAudit: async ({ workspace, files, dataDir: callDataDir } = {}) => {
      try {
        const resolvedDataDir = getPluginDataDir(callDataDir || dataDir);
        const settings = loadSettings({ dataDir: resolvedDataDir });
        const report = auditWorkspaceHygiene(Array.isArray(files) ? files : [], {
          workspaceRoot: workspace,
          settings
        });
        const formatted = formatHygieneFindings(report);
        return {
          ok: report.blockCount === 0,
          ...report,
          formatted
        };
      } catch (err) {
        return {
          ok: true,
          skipped: true,
          findings: [],
          blockCount: 0,
          warnCount: 0,
          error: redactDragonText(err?.message || 'hygiene_audit_failed')
        };
      }
    },

    checkLowQuota: async ({ dataDir: callDataDir, conversationId: callConvId } = {}) =>
      checkDragonLowQuota({
        dataDir: callDataDir || dataDir,
        appDataDir,
        quotaSamplesPath,
        conversationId: callConvId ?? conversationId,
        now: getNowMs()
      }),

    ...(typeof now === 'function' ? { now } : {}),
    ...(overrides && typeof overrides === 'object' ? overrides : {})
  };
}

export { getPluginDataDir };
