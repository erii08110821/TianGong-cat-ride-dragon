/**
 * Internal path, hashing, and atomic file I/O utilities.
 * Zero external dependencies (Node.js built-ins only).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GLOB_META_RE = /[*?[\]{}]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export function toPosix(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  if (s.startsWith('//')) {
    return '//' + s.slice(2).replace(/\/+/g, '/');
  }
  return s.replace(/\/+/g, '/');
}

export function normalizeRelPath(raw) {
  const str = String(raw ?? '');
  if (str.includes('\0')) return null;
  let s = str.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  if (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return s;
}

export function isExplicitAbsolute(raw) {
  const s = String(raw ?? '');
  return isAbsolute(s) || WINDOWS_DRIVE_RE.test(s) || s.startsWith('/') || s.startsWith('\\\\');
}

export function hasParentTraversal(raw) {
  const s = String(raw ?? '').replace(/\\/g, '/');
  return s.split('/').includes('..');
}

export function isGlobPattern(raw) {
  return GLOB_META_RE.test(String(raw ?? ''));
}

export function staticGlobPrefix(normGlob) {
  const segs = String(normGlob ?? '').split('/');
  const kept = [];
  for (const seg of segs) {
    if (!seg || GLOB_META_RE.test(seg)) break;
    kept.push(seg);
  }
  return kept.join('/');
}

export function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // Fallback to standard realpathSync on unsupported filesystems.
    }
  }
  return realpathSync(targetPath);
}

/**
 * Resolves the real path of `targetPath`, including dangling/broken symlinks
 * and paths whose final segments do not yet exist on disk.
 */
export function realpathWithParent(targetPath, maxDepth = 40) {
  if (maxDepth <= 0) {
    throw new Error(`Too many symlink levels while resolving: ${targetPath}`);
  }

  let current = resolve(targetPath);
  const tail = [];

  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) {
          return tail.length > 0 ? join(current, ...tail.reverse()) : current;
        }
        tail.push(basename(current));
        current = parent;
        continue;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(current);
      const resolvedLink = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(dirname(current), linkTarget);
      const nextTarget = tail.length > 0
        ? join(resolvedLink, ...tail.reverse())
        : resolvedLink;
      return realpathWithParent(nextTarget, maxDepth - 1);
    }

    const baseReal = safeRealpath(current);
    return tail.length > 0 ? join(baseReal, ...tail.reverse()) : baseReal;
  }
}

export function isPathInside(candidateAbs, rootAbs, platform = process.platform) {
  const c = platform === 'win32' ? resolve(candidateAbs).toLowerCase() : resolve(candidateAbs);
  const r = platform === 'win32' ? resolve(rootAbs).toLowerCase() : resolve(rootAbs);
  const rel = relative(r, c);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function formatCanonicalWorkspace(rawPath) {
  let formatted = toPosix(rawPath);
  if (WINDOWS_DRIVE_RE.test(formatted)) {
    formatted = formatted[0].toLowerCase() + formatted.slice(1);
  }
  if (/^[a-z]:\/+$/.test(formatted)) {
    return `${formatted[0]}:/`;
  }
  if (formatted.length > 1 && formatted.endsWith('/')) {
    formatted = formatted.replace(/\/+$/, '');
  }
  return formatted;
}

export function defaultWorkspaceKey(workspaceRoot, platform = process.platform) {
  const trimmed = String(workspaceRoot ?? '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('Workspace path must be a non-empty string without null bytes.');
  }
  let resolved = resolve(trimmed);
  try {
    resolved = realpathWithParent(resolved);
  } catch {
    // Keep lexical resolution when path cannot be inspected.
  }
  const canonical = formatCanonicalWorkspace(resolved);
  const hashInput = (platform === 'win32' || /^[a-z]:\//.test(canonical))
    ? canonical.toLowerCase()
    : canonical;
  return createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function atomicWriteFileSync(filePath, content, encoding = 'utf8') {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, content, encoding);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function atomicWriteJsonSync(filePath, value) {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    const text = readFileSync(filePath, 'utf8');
    const clean = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    return { ok: true, value: JSON.parse(clean), missing: false };
  } catch (err) {
    return {
      ok: false,
      value: fallback,
      missing: Boolean(err && err.code === 'ENOENT'),
      error: err,
    };
  }
}

export function isSafeRunId(runId) {
  return typeof runId === 'string' && SAFE_RUN_ID_RE.test(runId);
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function generateRunId(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const stamp = d.toISOString().replace(/[-:.TZ]/g, '').slice(0, 17);
  return `run-${stamp}-${randomBytes(4).toString('hex')}`;
}

export function hasControlChars(str) {
  return /[\x00-\x1f\x7f]/.test(String(str ?? ''));
}

export function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return { key: targetKey, value: undefined };
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) {
    return { key: targetKey, value: env[targetKey] };
  }
  const lower = targetKey.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) {
      return { key: k, value: env[k] };
    }
  }
  return { key: targetKey, value: undefined };
}
