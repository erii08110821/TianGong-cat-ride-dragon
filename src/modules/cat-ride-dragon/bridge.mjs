/**
 * TianGong <-> cat-ride-dragon dependency injection bridge.
 * Connects `packages/cat-ride-dragon` (zero reverse dependencies) to TianGong's
 * settings, project-policy, workspace-key, privacy-redact, untrusted-fence,
 * hygiene-audit, and low-quota protection.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { readQuotaSamples } from '../../core/antigravity-db.mjs';
import { getBlueprintBinding, readBlueprint } from '../../core/blueprint.mjs';
import { REPO_FILE_NAMES, getRepoTiangongPath } from '../../core/repo-tiangong.mjs';
import { resolveEffectivePolicy } from '../../core/project-policy.mjs';
import { redactCredentialText, redactSensitiveText } from '../../core/privacy-redact.mjs';
import { auditWorkspaceHygiene, formatHygieneFindings } from '../../core/repo-hygiene-audit.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, loadSettings } from '../../core/settings.mjs';
import { wrapUntrustedContent } from '../../core/untrusted-fence.mjs';
import { normalizeWorkspaceRoot, resolveGitMainWorktreeRoot, workspaceHash } from '../../core/workspace-key.mjs';
import { isConversationInWindDown } from '../quota-guard/helpers.mjs';
import { dragonAction } from './blueprint.mjs';

/**
 * Redacts credentials, Bidi controls, conversation URIs, and personal home paths.
 *
 * @param {unknown} input
 * @returns {string}
 */
export function redactDragonText(input) {
  // Isolated profiles and self-hosted runners may live outside standard home roots.
  let raw = String(input ?? '');
  const home = homedir();
  if (home && home !== parse(home).root) {
    const literal = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = process.platform === 'win32' ? literal.replaceAll('\\\\', '[\\\\/]+') : literal;
    raw = raw.replace(new RegExp(pattern + '(?=$|[\\\\/\\s"\\x27:;,)}\\]>])', process.platform === 'win32' ? 'gi' : 'g'), '<USER_HOME>');
  }
  const step1 = redactSensitiveText(raw);
  return redactCredentialText(step1);
}

// Read only. resolveBlueprintPath can migrate legacy files, and a conversation
// binding alone can point away from the actual target. Neither is authorization.
export function findDragonWriteLock({ workspaces, conversationIds, workspacePaths = [], dataDir, now }) {
  const paths = new Set();
  const roots = new Set(workspaces.filter(dir => typeof dir === 'string' && dir.trim() && !dir.includes('\0')));
  for (const id of new Set(conversationIds)) {
    if (!id) continue;
    const binding = getBlueprintBinding(id, { dataDir, now });
    if (binding?.blueprintPath && existsSync(binding.blueprintPath)) {
      paths.add(binding.blueprintPath);
      if (binding.workspaceRoot) roots.add(binding.workspaceRoot);
    }
  }
  // A window can list unrelated repositories. Prefer an explicit target or
  // current binding there. The runner always supplies actual paths directly.
  if (workspacePaths.length === 1 || roots.size === 0) {
    for (const path of workspacePaths) roots.add(path);
  }
  function addRoot(root) {
    const path = getRepoTiangongPath(root, 'blueprint');
    paths.add(existsSync(path) ? path : join(root, '.claude', REPO_FILE_NAMES.blueprint));
  }
  for (const workspace of roots) {
    if (typeof workspace !== 'string' || !workspace.trim() || workspace.includes('\0')) continue;
    const root = normalizeWorkspaceRoot(workspace, { collapseWorktree: false, requireExists: false });
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      addRoot(dir);
      if (existsSync(join(dir, '.git'))) {
        addRoot(resolveGitMainWorktreeRoot(dir));
        break;
      }
      if (dirname(dir) === dir) break;
    }
  }
  for (const path of paths) {
    const bp = readBlueprint(path);
    if (bp?.kind === 'engineering' && bp.runtime?.coordinatorWriteLocked === true
        && !['draft', 'completed', 'abandoned'].includes(bp.status)) return bp;
  }
  return null;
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
 *   hostConversationId?: string,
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
    hostConversationId = '',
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

    blueprintAction: (op, request) => {
      const root = request.contract?.conversationId;
      if (!hostConversationId || root !== hostConversationId || (conversationId && conversationId !== root)
          || request.dataDir !== dataDir) return { ok: false, code: 'DRAGON_ROOT_MISMATCH' };
      return dragonAction(op, { ...request, conversationId: root, hostConversationId, appDataDir, now: getNowMs() });
    },

    isCoordinatorWriteLocked: ({ workspaces, conversationIds, dataDir: callDataDir }) =>
      Boolean(findDragonWriteLock({
        workspaces,
        conversationIds: [...conversationIds, conversationId, hostConversationId],
        dataDir: callDataDir || dataDir,
        now: getNowMs(),
      })),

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
