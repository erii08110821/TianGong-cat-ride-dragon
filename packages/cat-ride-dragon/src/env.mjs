/**
 * Child-process environment builder with exact proxyMode semantics.
 * Zero external dependencies (Node.js built-ins only).
 */

import { getEnvCaseInsensitive } from './path-utils.mjs';

const PROXY_KEYS_LOWER = new Set(['http_proxy', 'https_proxy', 'all_proxy']);
const PROXY_KEYS_EXPLICIT = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
];

function deleteKeyCaseInsensitive(env, targetLower) {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === targetLower) {
      delete env[key];
    }
  }
}

/**
 * Builds the environment object for spawning Codex CLI.
 *
 * - `inherit_system`: explicitly deletes `NODE_USE_ENV_PROXY` (and appends `codexDir` to PATH tail).
 * - `none`: explicitly deletes upper/lower-case `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`
 *   and sets `NODE_USE_ENV_PROXY = '0'`.
 */
export function buildChildEnv(opts = {}) {
  const {
    baseEnv = process.env,
    proxyMode = 'inherit_system',
    codexDir = '',
    platform = process.platform,
    extraEnv = {},
  } = opts;

  const env = { ...(baseEnv || {}) };

  if (proxyMode === 'none') {
    for (const k of PROXY_KEYS_EXPLICIT) {
      delete env[k];
    }
    for (const key of Object.keys(env)) {
      if (PROXY_KEYS_LOWER.has(key.toLowerCase())) {
        delete env[key];
      }
    }
    deleteKeyCaseInsensitive(env, 'node_use_env_proxy');
    env.NODE_USE_ENV_PROXY = '0';
  } else {
    // inherit_system (default): clear NODE_USE_ENV_PROXY so sidecar's "0" does not suppress proxy env.
    delete env.NODE_USE_ENV_PROXY;
    deleteKeyCaseInsensitive(env, 'node_use_env_proxy');
  }

  const trimmedDir = typeof codexDir === 'string' ? codexDir.trim() : '';
  if (trimmedDir) {
    const sep = platform === 'win32' ? ';' : ':';
    const { key: pathKey, value: currentPath } = getEnvCaseInsensitive(env, 'PATH');
    const existing = String(currentPath || '');
    const entries = existing ? existing.split(sep).filter(Boolean) : [];
    const normTarget = platform === 'win32' ? trimmedDir.toLowerCase().replace(/[\\/]+$/, '') : trimmedDir.replace(/\/+$/, '');
    const alreadyPresent = entries.some((item) => {
      const cleaned = item.trim().replace(/^"+|"+$/g, '');
      const normItem = platform === 'win32' ? cleaned.toLowerCase().replace(/[\\/]+$/, '') : cleaned.replace(/\/+$/, '');
      return normItem === normTarget;
    });
    if (!alreadyPresent) {
      env[pathKey] = existing ? `${existing}${sep}${trimmedDir}` : trimmedDir;
    }
  }

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || v === null) {
        delete env[k];
      } else {
        env[k] = String(v);
      }
    }
  }

  return env;
}
