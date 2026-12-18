/**
 * Workspace baseline snapshotting (independent copyFileSync backups — NEVER hard links),
 * targeted Git scanning (NO global `-uall`), metadata-only monitoring for denied files,
 * and strict two-phase rollback (preflight -> atomic restore).
 * Never calls `git reset --hard` or `git checkout -- .`.
 * Zero external dependencies (Node.js built-ins only).
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveGitBinary } from './codex-discovery.mjs';
import { checkoutGitEnv } from './worktree.mjs';
import {
  EXIT_CODES,
  IGNORED_WALK_DIRS,
  PROTECTED_WRITE_DIRS,
  SNAPSHOT_LIMITS,
  isDeniedReadPath,
  isProtectedWritePath,
} from './constants.mjs';
import { matchWriteScope } from './contract.mjs';
import {
  isPathInside,
  normalizeRelPath,
  realpathWithParent,
  sha256Buffer,
  sha256File,
  staticGlobPrefix,
  toPosix,
} from './path-utils.mjs';

const MAX_UNTRACKED_DIR_EXPAND = 2000;
const ROOT_MONITORED_PROBES = [
  '.gitignore',
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git/config',
  '.git/HEAD',
];

function getGitCmd(gitBin) {
  if (gitBin) return gitBin;
  const res = resolveGitBinary();
  return res.ok ? res.command : null;
}

function runGit(gitCmd, args, cwd, maxBuffer) {
  // Use the same EOL conversion and index as checkout creation on linked trees.
  const pointer = lstatSync(join(cwd, '.git'), { throwIfNoEntry: false })?.isFile();
  return execFileSync(gitCmd, ['-c', 'core.quotepath=false', ...args], {
    cwd,
    ...(pointer ? { env: checkoutGitEnv() } : {}),
    encoding: 'utf8',
    maxBuffer,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Checks whether `workspace` is inside a Git work tree.
 */
export function isGitWorkspace(workspace, opts = {}) {
  const gitCmd = getGitCmd(opts.gitBin);
  if (!gitCmd) return { isGit: false, hasHead: false, topLevel: null, prefix: '', gitCmd: null };

  try {
    const inside = runGit(gitCmd, ['rev-parse', '--is-inside-work-tree'], workspace, 1024 * 1024).trim();
    if (inside !== 'true') {
      return { isGit: false, hasHead: false, topLevel: null, prefix: '', gitCmd };
    }
    const topLevel = runGit(gitCmd, ['rev-parse', '--show-toplevel'], workspace, 1024 * 1024).trim();
    let hasHead = false;
    try {
      runGit(gitCmd, ['rev-parse', '--verify', 'HEAD'], workspace, 1024 * 1024);
      hasHead = true;
    } catch {
      hasHead = false;
    }
    const wsReal = realpathWithParent(workspace);
    const topReal = realpathWithParent(topLevel);
    const rel = toPosix(relative(topReal, wsReal));
    const prefix = rel && !rel.startsWith('..') ? rel.replace(/\/+$/, '') : '';
    return { isGit: true, hasHead, topLevel: topReal, prefix, gitCmd };
  } catch {
    return { isGit: false, hasHead: false, topLevel: null, prefix: '', gitCmd };
  }
}

/**
 * Parses `git status --porcelain=v1 -z` output (handles renames/copies with 2 NUL tokens).
 * Returns a Map<relPath, { xy, isDir, origPath? }>.
 */
function parsePorcelainZ(output, repoPrefix = '') {
  const map = new Map();
  if (!output) return map;
  const tokens = output.split('\0');
  const prefixSlash = repoPrefix ? `${repoPrefix}/` : '';

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    let rawPath = token.slice(3);
    let origPath;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      origPath = tokens[i + 1];
      i += 1;
    }
    const isDir = rawPath.endsWith('/');
    let rel = toPosix(rawPath).replace(/\/+$/, '');
    if (prefixSlash) {
      if (!rel.startsWith(prefixSlash)) continue;
      rel = rel.slice(prefixSlash.length);
    }
    if (!rel) continue;
    map.set(rel, { xy, isDir, ...(origPath ? { origPath } : {}) });
  }
  return map;
}

function parseLsFilesZ(output, repoPrefix = '') {
  const set = new Set();
  if (!output) return set;
  const tokens = output.split('\0');
  const prefixSlash = repoPrefix ? `${repoPrefix}/` : '';
  for (const raw of tokens) {
    if (!raw) continue;
    let rel = toPosix(raw);
    if (prefixSlash) {
      if (!rel.startsWith(prefixSlash)) continue;
      rel = rel.slice(prefixSlash.length);
    }
    if (rel) set.add(rel);
  }
  return set;
}

function statFingerprint(absPath, maxFileBytes, metadataOnly = false) {
  let lst;
  try {
    lst = lstatSync(absPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, kind: 'missing', size: 0, mtimeMs: 0, sha256: null, oversized: false };
    }
    throw err;
  }

  if (metadataOnly) {
    const kind = lst.isSymbolicLink() ? 'symlink' : lst.isFile() ? 'file' : lst.isDirectory() ? 'dir' : 'other';
    return { exists: true, kind, size: lst.size, mtimeMs: lst.mtimeMs,
      ctimeMs: lst.ctimeMs, ino: lst.ino, sha256: null, metadataOnly: true, oversized: false };
  }

  if (lst.isSymbolicLink()) {
    let target = '';
    try {
      target = readlinkSync(absPath);
    } catch {
      target = '';
    }
    return {
      exists: true,
      kind: 'symlink',
      size: lst.size,
      mtimeMs: lst.mtimeMs,
      sha256: sha256Buffer(Buffer.from(`symlink:${target}`, 'utf8')),
      oversized: false,
      symlinkTarget: target,
    };
  }

  if (lst.isDirectory()) {
    return { exists: true, kind: 'dir', size: 0, mtimeMs: lst.mtimeMs, sha256: null, oversized: false };
  }

  if (!lst.isFile()) {
    return { exists: true, kind: 'other', size: lst.size, mtimeMs: lst.mtimeMs, sha256: null, oversized: false };
  }

  if (lst.size > maxFileBytes) {
    return { exists: true, kind: 'file', size: lst.size, mtimeMs: lst.mtimeMs, sha256: null, oversized: true };
  }

  return {
    exists: true,
    kind: 'file',
    size: lst.size,
    mtimeMs: lst.mtimeMs,
    sha256: sha256File(absPath),
    oversized: false,
  };
}

function fingerprintsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (a.kind !== b.kind) return false;
  if (a.metadataOnly || b.metadataOnly) {
    return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
  }
  if (a.oversized || b.oversized) {
    return a.size === b.size && a.mtimeMs === b.mtimeMs;
  }
  return a.sha256 === b.sha256;
}

function walkDirBounded(absDir, wsReal, opts, visitor) {
  const { skipIgnored = true, maxEntries = 50000 } = opts;
  let count = 0;

  function recurse(dir) {
    if (count >= maxEntries) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (count >= maxEntries) return;
      const name = ent.name;
      const full = join(dir, name);
      const rel = toPosix(relative(wsReal, full));
      if (!rel || rel.startsWith('..')) continue;

      if (ent.isDirectory()) {
        if (skipIgnored && IGNORED_WALK_DIRS.has(name)) continue;
        // Skip symlinked directories if detected via isSymbolicLink (Dirent separates them).
        recurse(full);
      } else {
        count += 1;
        visitor(rel, full, ent);
      }
    }
  }

  recurse(absDir);
  return { truncated: count >= maxEntries, count };
}

/**
 * Collects files matching monitored paths:
 * - `.gitignore` (root and nested)
 * - `denyReadGlobs` (including gitignored `.env`, `.env.*`, `credentials*.json`, etc.)
 * - `PROTECTED_WRITE_DIRS` (`.tiangong/**`, `.agents/**`, `.codex/**`, `.gemini/**`)
 * - `.git/config`, `.git/HEAD`, and direct children of `.git/hooks/`
 * Denied files are observed via lstat only. Other monitored files also have a digest.
 */
function scanMonitoredPaths(wsReal, extraDenyReadGlobs, maxFileBytes) {
  const monitored = {};

  const record = (rel) => {
    const norm = normalizeRelPath(rel);
    if (!norm) return;
    monitored[norm] = statFingerprint(join(wsReal, norm), maxFileBytes, isDeniedReadPath(norm, extraDenyReadGlobs));
  };

  const dotGit = lstatSync(join(wsReal, '.git'), { throwIfNoEntry: false });
  if (dotGit && !dotGit.isDirectory()) record('.git');
  for (const probe of ROOT_MONITORED_PROBES) {
    if (probe.startsWith('.git/') && !dotGit?.isDirectory()) continue;
    record(probe);
  }

  // Shallow scan `.git/hooks` if present.
  const hooksDir = dotGit?.isDirectory() && join(wsReal, '.git', 'hooks');
  if (hooksDir && existsSync(hooksDir)) {
    try {
      for (const ent of readdirSync(hooksDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) {
          record(`.git/hooks/${ent.name}`);
        }
      }
    } catch {
      // Ignore unreadable hooks dir.
    }
  }

  // Walk non-`.git` protected directories directly.
  for (const dirName of PROTECTED_WRITE_DIRS) {
    if (dirName === '.git') continue;
    const absDir = join(wsReal, dirName);
    if (!existsSync(absDir)) continue;
    walkDirBounded(absDir, wsReal, { skipIgnored: false, maxEntries: 5000 }, (rel) => {
      record(rel);
    });
  }

  // Walk workspace (skipping heavy build dirs & `.git`) to catch gitignored `.env`, keys, `.gitignore`, etc.
  walkDirBounded(wsReal, wsReal, { skipIgnored: true, maxEntries: 50000 }, (rel) => {
    const base = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel;
    if (
      base.toLowerCase() === '.gitignore'
      || isDeniedReadPath(rel, extraDenyReadGlobs)
      || isProtectedWritePath(rel)
    ) {
      record(rel);
    }
  });

  return monitored;
}

/**
 * Collects existing files inside `writeScopes` (including gitignored files matching writeScopes).
 */
function collectScopedFiles(wsReal, writeScopes, platform) {
  const found = new Set();
  const checkedPrefixes = new Set();

  for (const rawScope of writeScopes) {
    const scope = normalizeRelPath(rawScope);
    if (!scope) continue;
    const prefix = staticGlobPrefix(scope);
    if (checkedPrefixes.has(prefix)) continue;
    checkedPrefixes.add(prefix);

    const startAbs = prefix ? join(wsReal, prefix) : wsReal;
    let lst;
    try {
      lst = lstatSync(startAbs);
    } catch {
      continue;
    }

    if (lst.isSymbolicLink() || lst.isFile()) {
      const rel = toPosix(relative(wsReal, startAbs));
      if (rel && !isProtectedWritePath(rel) && matchWriteScope(rel, writeScopes, platform)) {
        found.add(rel);
      }
      continue;
    }

    if (lst.isDirectory()) {
      // Do not follow symlinks into outside workspace.
      try {
        if (!isPathInside(realpathWithParent(startAbs), wsReal, platform)) continue;
      } catch {
        continue;
      }
      walkDirBounded(startAbs, wsReal, { skipIgnored: true, maxEntries: 20000 }, (rel) => {
        if (!isProtectedWritePath(rel) && matchWriteScope(rel, writeScopes, platform)) {
          found.add(rel);
        }
      });
    }
  }

  return found;
}

function makeBackupRel(relPath) {
  const safe = normalizeRelPath(relPath);
  if (safe && safe.length <= 160 && !/[<>:"|?*]/.test(safe)) {
    return `files/${safe}`;
  }
  return `files/_hashed/${sha256Buffer(Buffer.from(relPath, 'utf8'))}`;
}

function isProtectedOrSensitive(relPath, extraDenyReadGlobs) {
  const base = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return base.toLowerCase() === '.gitignore'
    || isProtectedWritePath(relPath)
    || isDeniedReadPath(relPath, extraDenyReadGlobs);
}

function expandUntrackedDir(wsReal, dirRel) {
  const absDir = join(wsReal, dirRel);
  const files = [];
  const res = walkDirBounded(absDir, wsReal, { skipIgnored: true, maxEntries: MAX_UNTRACKED_DIR_EXPAND }, (rel) => {
    files.push(rel);
  });
  return { files, truncated: res.truncated };
}

function scanCollapsedUntrackedDirs(wsReal, statusMap, writeScopes, extraDenyReadGlobs, platform) {
  const dirs = {};
  for (const [rel, info] of statusMap.entries()) {
    if (!info.isDir) continue;
    // Only skip protected directories; never skip by matchWriteScope(rel) because a directory
    // matching a single-level glob (e.g. `src/*`) may contain out-of-scope nested files.
    if (isProtectedWritePath(rel)) continue;
    const expanded = expandUntrackedDir(wsReal, rel);
    const snapshot = {};
    for (const f of expanded.files) {
      if (isProtectedOrSensitive(f, extraDenyReadGlobs) || matchWriteScope(f, writeScopes, platform)) {
        continue;
      }
      let lst;
      try {
        lst = lstatSync(join(wsReal, f));
      } catch {
        continue;
      }
      snapshot[f] = { size: lst.size, mtimeMs: lst.mtimeMs };
    }
    dirs[rel] = { files: snapshot, truncated: expanded.truncated };
  }
  return dirs;
}

/**
 * Captures the pre-round baseline snapshot.
 * Creates independent `copyFileSync` backups (NEVER hard links) for existing regular files in `writeScopes`.
 */
export function captureBaseline(opts = {}) {
  const {
    workspace,
    baselineDir,
    writeScopes = [],
    extraDenyReadGlobs = [],
    gitBin,
    limits = SNAPSHOT_LIMITS,
    platform = process.platform,
    skipBackup = false,
  } = opts;

  const maxFileBytes = limits.maxFileBytes ?? SNAPSHOT_LIMITS.maxFileBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? SNAPSHOT_LIMITS.maxTotalBytes;
  const gitMaxBuffer = limits.gitMaxBuffer ?? SNAPSHOT_LIMITS.gitMaxBuffer;

  const wsReal = realpathWithParent(workspace);
  const gitInfo = isGitWorkspace(wsReal, { gitBin });
  const monitored = scanMonitoredPaths(wsReal, extraDenyReadGlobs, maxFileBytes);
  const scopedSet = collectScopedFiles(wsReal, writeScopes, platform);

  const scopedFiles = {};
  let totalBackupBytes = 0;

  for (const rel of scopedSet) {
    // Do not copy content of monitored sensitive/protected files (e.g., if writeScopes matched `**`).
    if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) {
      continue;
    }
    const abs = join(wsReal, rel);
    const fp = statFingerprint(abs, maxFileBytes);
    let backedUp = false;
    let backupRel = null;

    if (!skipBackup && baselineDir && fp.exists && fp.kind === 'file' && !fp.oversized) {
      totalBackupBytes += fp.size;
      if (totalBackupBytes > maxTotalBytes) {
        return {
          ok: false,
          exitCode: EXIT_CODES.NEEDS_HUMAN,
          reason: 'snapshot_budget_exceeded',
          totalBackupBytes,
          maxTotalBytes,
          message: `Backup size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MiB limit; narrow writeScopes.`,
        };
      }
      backupRel = makeBackupRel(rel);
      const dest = join(baselineDir, backupRel);
      const filesRoot = join(baselineDir, 'files');
      if (!isPathInside(dest, filesRoot, platform)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          reason: 'invalid_backup_path',
          message: `Refusing to back up outside baseline directory: ${rel}`,
        };
      }
      mkdirSync(dirname(dest), { recursive: true });
      // Remove any pre-existing file at dest to guarantee a fresh independent inode.
      try {
        if (existsSync(dest)) unlinkSync(dest);
      } catch {
        // Ignore.
      }
      copyFileSync(abs, dest);
      backedUp = true;
    }

    scopedFiles[rel] = { ...fp, backedUp, backupRel };
  }

  if (gitInfo.isGit) {
    // Strictly NO global `-uall` to prevent ENOBUFS/stalls on large repositories.
    const statusOut = runGit(gitInfo.gitCmd, ['status', '--porcelain=v1', '-z'], wsReal, gitMaxBuffer);
    const lsOut = runGit(gitInfo.gitCmd, ['ls-files', '-z'], wsReal, gitMaxBuffer);
    const statusMap = parsePorcelainZ(statusOut, gitInfo.prefix);
    const trackedSet = parseLsFilesZ(lsOut, gitInfo.prefix);

    const statusObj = {};
    const dirtyOutside = {};
    for (const [rel, info] of statusMap.entries()) {
      statusObj[rel] = info;
      if (info.isDir) continue;
      if (scopedFiles[rel]) continue;
      if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) continue;
      dirtyOutside[rel] = statFingerprint(join(wsReal, rel), maxFileBytes);
    }

    const collapsedUntrackedDirs = scanCollapsedUntrackedDirs(wsReal, statusMap, writeScopes, extraDenyReadGlobs, platform);

    return {
      ok: true,
      baseline: {
        schemaVersion: 1,
        isGit: true,
        hasHead: gitInfo.hasHead,
        workspace: wsReal,
        capturedAt: new Date().toISOString(),
        writeScopes: [...writeScopes],
        totalBackupBytes,
        tracked: [...trackedSet],
        status: statusObj,
        dirtyOutside,
        collapsedUntrackedDirs,
        scopedFiles,
        monitored,
      },
    };
  }

  // Non-Git workspace: filtered tree walk.
  const files = {};
  walkDirBounded(wsReal, wsReal, { skipIgnored: true, maxEntries: 50000 }, (rel) => {
    if (scopedFiles[rel]) {
      files[rel] = scopedFiles[rel];
      return;
    }
    if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) return;
    files[rel] = { ...statFingerprint(join(wsReal, rel), maxFileBytes), backedUp: false, backupRel: null };
  });

  return {
    ok: true,
    baseline: {
      schemaVersion: 1,
      isGit: false,
      hasHead: false,
      workspace: wsReal,
      capturedAt: new Date().toISOString(),
      writeScopes: [...writeScopes],
      totalBackupBytes,
      files,
      scopedFiles,
      monitored,
    },
  };
}

/**
 * Scans the workspace after a round executes (without creating backups).
 */
export function scanWorkspaceAfter(opts = {}) {
  const {
    workspace,
    baseline,
    writeScopes = baseline?.writeScopes || [],
    extraDenyReadGlobs = [],
    gitBin,
    limits = SNAPSHOT_LIMITS,
    platform = process.platform,
  } = opts;

  const maxFileBytes = limits.maxFileBytes ?? SNAPSHOT_LIMITS.maxFileBytes;
  const gitMaxBuffer = limits.gitMaxBuffer ?? SNAPSHOT_LIMITS.gitMaxBuffer;
  const wsReal = realpathWithParent(workspace);
  const monitored = scanMonitoredPaths(wsReal, extraDenyReadGlobs, maxFileBytes);
  const scopedSet = collectScopedFiles(wsReal, writeScopes, platform);

  const scopedFiles = {};
  for (const rel of scopedSet) {
    if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) continue;
    scopedFiles[rel] = statFingerprint(join(wsReal, rel), maxFileBytes);
  }

  if (baseline?.isGit) {
    const gitInfo = isGitWorkspace(wsReal, { gitBin });
    if (!gitInfo.isGit) {
      throw new Error('Workspace was a Git repository at baseline but .git is no longer valid.');
    }
    const statusOut = runGit(gitInfo.gitCmd, ['status', '--porcelain=v1', '-z'], wsReal, gitMaxBuffer);
    const statusMap = parsePorcelainZ(statusOut, gitInfo.prefix);
    const statusObj = {};
    const dirtyOutside = {};

    for (const [rel, info] of statusMap.entries()) {
      statusObj[rel] = info;
      if (info.isDir) continue;
      if (scopedFiles[rel]) continue;
      if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) continue;
      dirtyOutside[rel] = statFingerprint(join(wsReal, rel), maxFileBytes);
    }

    // Also re-stat paths that were dirtyOutside at baseline (in case they were cleaned/deleted).
    for (const rel of Object.keys(baseline.dirtyOutside || {})) {
      if (!dirtyOutside[rel] && !scopedFiles[rel] && !isProtectedOrSensitive(rel, extraDenyReadGlobs)) {
        dirtyOutside[rel] = statFingerprint(join(wsReal, rel), maxFileBytes);
      }
    }

    const collapsedUntrackedDirs = scanCollapsedUntrackedDirs(wsReal, statusMap, writeScopes, extraDenyReadGlobs, platform);

    return {
      isGit: true,
      workspace: wsReal,
      status: statusObj,
      dirtyOutside,
      collapsedUntrackedDirs,
      scopedFiles,
      monitored,
    };
  }

  const files = {};
  walkDirBounded(wsReal, wsReal, { skipIgnored: true, maxEntries: 50000 }, (rel) => {
    if (scopedFiles[rel]) {
      files[rel] = scopedFiles[rel];
      return;
    }
    if (isProtectedOrSensitive(rel, extraDenyReadGlobs)) return;
    files[rel] = statFingerprint(join(wsReal, rel), maxFileBytes);
  });

  return {
    isGit: false,
    workspace: wsReal,
    files,
    scopedFiles,
    monitored,
  };
}

function estimateLineDelta(beforeText, afterText) {
  const a = beforeText ? beforeText.split(/\r?\n/) : [];
  const b = afterText ? afterText.split(/\r?\n/) : [];
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const deletions = Math.max(0, endA - start + 1);
  const insertions = Math.max(0, endB - start + 1);
  return { insertions, deletions };
}

function countFileLinesSafe(absPath, maxBytes = 2 * 1024 * 1024) {
  try {
    const lst = lstatSync(absPath);
    if (!lst.isFile() || lst.size > maxBytes) return null;
    const text = readFileSync(absPath, 'utf8');
    if (text.includes('\0')) return null; // binary
    if (!text) return 0;
    return text.split(/\r?\n/).length;
  } catch {
    return null;
  }
}

function readTextSafe(absPath, maxBytes = 2 * 1024 * 1024) {
  try {
    const lst = lstatSync(absPath);
    if (!lst.isFile() || lst.size > maxBytes) return null;
    const text = readFileSync(absPath, 'utf8');
    if (text.includes('\0')) return null;
    return text;
  } catch {
    return null;
  }
}

/**
 * Computes file-level changes, diff stats, and scope violations between `baseline` and `after`.
 */
export function diffBaselineAndAfter(opts = {}) {
  const {
    baseline,
    after,
    baselineDir = '',
    workspace = baseline?.workspace || '',
    writeScopes = baseline?.writeScopes || [],
    extraDenyReadGlobs = [],
    maxDiffFiles = 25,
    maxDiffLines = 1500,
    gitBin,
    platform = process.platform,
  } = opts;

  const wsReal = realpathWithParent(workspace);
  const changeMap = new Map();
  const trackedSet = new Set(baseline?.tracked || []);

  const addChange = (rel, changeType, meta) => {
    const norm = normalizeRelPath(rel);
    if (!norm) return;
    if (changeMap.has(norm)) return;
    const protectedOrSensitive = Boolean(meta.protectedOrSensitive) || isProtectedOrSensitive(norm, extraDenyReadGlobs);
    const inScope = !protectedOrSensitive && matchWriteScope(norm, writeScopes, platform);
    changeMap.set(norm, {
      path: norm,
      changeType,
      inScope,
      protectedOrSensitive,
      wasTracked: Boolean(meta.wasTracked),
      wasDirtyBefore: Boolean(meta.wasDirtyBefore),
      backedUp: Boolean(meta.backedUp),
      backupRel: meta.backupRel || null,
      beforeHash: meta.beforeHash ?? null,
      afterHash: meta.afterHash ?? null,
      afterSize: meta.afterSize ?? null,
      afterMtimeMs: meta.afterMtimeMs ?? null,
      oversized: Boolean(meta.oversized),
    });
  };

  // 1. Compare monitored paths (.gitignore, denyReadGlobs, PROTECTED_WRITE_DIRS).
  const allMonitored = new Set([
    ...Object.keys(baseline?.monitored || {}),
    ...Object.keys(after?.monitored || {}),
  ]);
  for (const rel of allMonitored) {
    const b = baseline?.monitored?.[rel];
    const a = after?.monitored?.[rel];
    const bExists = Boolean(b && b.exists);
    const aExists = Boolean(a && a.exists);
    if (!bExists && !aExists) continue;
    if (fingerprintsEqual(b, a)) continue;
    const changeType = !bExists ? 'added' : (!aExists ? 'deleted' : 'modified');
    addChange(rel, changeType, {
      protectedOrSensitive: true,
      wasTracked: trackedSet.has(rel),
      wasDirtyBefore: Boolean(baseline?.status?.[rel]),
      backedUp: false,
      beforeHash: b?.sha256 ?? null,
      afterHash: a?.sha256 ?? null,
      afterSize: a?.size ?? null,
      afterMtimeMs: a?.mtimeMs ?? null,
      oversized: Boolean(a?.oversized || b?.oversized),
    });
  }

  // 2. Compare scopedFiles (covers gitignored and tracked files inside writeScopes).
  const allScoped = new Set([
    ...Object.keys(baseline?.scopedFiles || {}),
    ...Object.keys(after?.scopedFiles || {}),
  ]);
  for (const rel of allScoped) {
    const b = baseline?.scopedFiles?.[rel];
    const a = after?.scopedFiles?.[rel];
    const bExists = Boolean(b && b.exists);
    const aExists = Boolean(a && a.exists);
    if (!bExists && !aExists) continue;
    if (fingerprintsEqual(b, a)) continue;
    const changeType = !bExists ? 'added' : (!aExists ? 'deleted' : 'modified');
    addChange(rel, changeType, {
      wasTracked: trackedSet.has(rel),
      wasDirtyBefore: Boolean(baseline?.status?.[rel]),
      backedUp: Boolean(b?.backedUp),
      backupRel: b?.backupRel || null,
      beforeHash: b?.sha256 ?? null,
      afterHash: a?.sha256 ?? null,
      afterSize: a?.size ?? null,
      afterMtimeMs: a?.mtimeMs ?? null,
      oversized: Boolean(a?.oversized || b?.oversized),
    });
  }

  // 3. Compare workspace outside writeScopes.
  if (baseline?.isGit) {
    // 3a. Single files in git status / dirtyOutside.
    const allOutside = new Set([
      ...Object.keys(baseline.dirtyOutside || {}),
      ...Object.keys(after.dirtyOutside || {}),
      ...Object.keys(after.status || {}).filter((k) => !after.status[k].isDir),
    ]);

    for (const rel of allOutside) {
      if (changeMap.has(rel)) continue;
      if (baseline.scopedFiles?.[rel] || after.scopedFiles?.[rel]) continue;
      const bDirty = baseline.dirtyOutside?.[rel];
      const aFp = after.dirtyOutside?.[rel];
      const aStatus = after.status?.[rel];
      const wasTracked = trackedSet.has(rel);

      if (bDirty) {
        if (fingerprintsEqual(bDirty, aFp)) continue;
        const changeType = !bDirty.exists ? 'added' : (!aFp?.exists ? 'deleted' : 'modified');
        addChange(rel, changeType, {
          wasTracked,
          wasDirtyBefore: true,
          backedUp: false,
          beforeHash: bDirty.sha256,
          afterHash: aFp?.sha256 ?? null,
          afterSize: aFp?.size ?? null,
          afterMtimeMs: aFp?.mtimeMs ?? null,
          oversized: Boolean(bDirty.oversized || aFp?.oversized),
        });
      } else if (aStatus) {
        // Newly appeared in git status (was either clean tracked or did not exist).
        const fp = aFp || statFingerprint(join(wsReal, rel), SNAPSHOT_LIMITS.maxFileBytes, isDeniedReadPath(rel, extraDenyReadGlobs));
        const changeType = !wasTracked
          ? 'added'
          : (!fp.exists ? 'deleted' : 'modified');
        addChange(rel, changeType, {
          wasTracked,
          wasDirtyBefore: false,
          backedUp: false,
          beforeHash: null,
          afterHash: fp.sha256,
          afterSize: fp.size,
          afterMtimeMs: fp.mtimeMs,
          oversized: Boolean(fp.oversized),
        });
      }
    }

    // 3b. Collapsed untracked directories (without using global `-uall`).
    const allCollapsed = new Set([
      ...Object.keys(baseline.collapsedUntrackedDirs || {}),
      ...Object.keys(after.collapsedUntrackedDirs || {}),
    ]);
    for (const dirRel of allCollapsed) {
      const bFiles = baseline.collapsedUntrackedDirs?.[dirRel]?.files || {};
      const aFiles = after.collapsedUntrackedDirs?.[dirRel]?.files || {};
      const union = new Set([...Object.keys(bFiles), ...Object.keys(aFiles)]);
      for (const f of union) {
        if (changeMap.has(f)) continue;
        const bf = bFiles[f];
        const af = aFiles[f];
        if (bf && af && bf.size === af.size && bf.mtimeMs === af.mtimeMs) continue;
        if (!bf && af) {
          const fp = statFingerprint(join(wsReal, f), SNAPSHOT_LIMITS.maxFileBytes);
          addChange(f, 'added', {
            wasTracked: false,
            wasDirtyBefore: false,
            backedUp: false,
            afterHash: fp.sha256,
            afterSize: fp.size,
            afterMtimeMs: fp.mtimeMs,
            oversized: fp.oversized,
          });
        } else if (bf && !af) {
          addChange(f, 'deleted', {
            wasTracked: false,
            wasDirtyBefore: true,
            backedUp: false,
          });
        } else {
          const fp = statFingerprint(join(wsReal, f), SNAPSHOT_LIMITS.maxFileBytes);
          addChange(f, 'modified', {
            wasTracked: false,
            wasDirtyBefore: true,
            backedUp: false,
            afterHash: fp.sha256,
            afterSize: fp.size,
            afterMtimeMs: fp.mtimeMs,
            oversized: fp.oversized,
          });
        }
      }
    }
  } else {
    // Non-Git workspace diff.
    const allFiles = new Set([
      ...Object.keys(baseline?.files || {}),
      ...Object.keys(after?.files || {}),
    ]);
    for (const rel of allFiles) {
      if (changeMap.has(rel)) continue;
      const b = baseline?.files?.[rel];
      const a = after?.files?.[rel];
      if (fingerprintsEqual(b, a)) continue;
      const changeType = !b?.exists ? 'added' : (!a?.exists ? 'deleted' : 'modified');
      addChange(rel, changeType, {
        wasTracked: false,
        wasDirtyBefore: false,
        backedUp: Boolean(b?.backedUp),
        backupRel: b?.backupRel || null,
        beforeHash: b?.sha256 ?? null,
        afterHash: a?.sha256 ?? null,
        afterSize: a?.size ?? null,
        afterMtimeMs: a?.mtimeMs ?? null,
        oversized: Boolean(a?.oversized || b?.oversized),
      });
    }
  }

  // A staged-only edit, mode change or ignored addition can be invisible to
  // the ordinary filesystem diff. Include these before applying scope/budget gates.
  for (const item of opts.checkoutChanges || []) {
    addChange(item.path, item.changeType, {
      wasTracked: trackedSet.has(item.path), beforeHash: item.before?.split(':')[1],
      afterHash: item.after?.split(':')[1],
    });
  }
  // 4. Compute line diff statistics & scope violations.
  const changes = [...changeMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const changedFiles = changes.map((c) => c.path);
  const scopeViolations = [];

  let added = 0;
  let modified = 0;
  let deleted = 0;
  let insertions = 0;
  let deletions = 0;

  const gitCmd = baseline?.isGit ? getGitCmd(gitBin) : null;

  for (const ch of changes) {
    if (ch.changeType === 'added') added += 1;
    else if (ch.changeType === 'modified') modified += 1;
    else if (ch.changeType === 'deleted') deleted += 1;

    if (ch.protectedOrSensitive) {
      scopeViolations.push({
        path: ch.path,
        reason: 'protected_or_sensitive_modified',
        message: `Protected or sensitive path was modified: ${ch.path}`,
      });
    } else if (!ch.inScope) {
      scopeViolations.push({
        path: ch.path,
        reason: 'outside_write_scopes',
        message: `File modified outside writeScopes: ${ch.path}`,
      });
    }

    // Line counts: skip reading sensitive/protected file contents.
    if (ch.protectedOrSensitive || ch.oversized) continue;

    if (ch.changeType === 'added') {
      const n = countFileLinesSafe(join(wsReal, ch.path));
      if (n !== null) insertions += n;
    } else if (ch.changeType === 'deleted') {
      if (ch.backedUp && baselineDir && ch.backupRel) {
        const n = countFileLinesSafe(join(baselineDir, ch.backupRel));
        if (n !== null) deletions += n;
      }
    } else if (ch.changeType === 'modified') {
      if (ch.backedUp && baselineDir && ch.backupRel) {
        const beforeText = readTextSafe(join(baselineDir, ch.backupRel));
        const afterText = readTextSafe(join(wsReal, ch.path));
        if (beforeText !== null && afterText !== null) {
          const delta = estimateLineDelta(beforeText, afterText);
          insertions += delta.insertions;
          deletions += delta.deletions;
        }
      } else if (gitCmd && baseline?.hasHead && ch.wasTracked && !ch.wasDirtyBefore) {
        try {
          const out = runGit(gitCmd, ['diff', '--numstat', 'HEAD', '--', ch.path], wsReal, 1024 * 1024).trim();
          const parts = out.split('\t');
          if (parts.length >= 2 && parts[0] !== '-' && parts[1] !== '-') {
            insertions += Number(parts[0]) || 0;
            deletions += Number(parts[1]) || 0;
          }
        } catch {
          // Best effort.
        }
      }
    }
  }

  const totalLines = insertions + deletions;
  if (Number.isFinite(maxDiffFiles) && changedFiles.length > maxDiffFiles) {
    scopeViolations.push({
      path: '*',
      reason: 'max_diff_files_exceeded',
      message: `Changed file count (${changedFiles.length}) exceeds maxDiffFiles (${maxDiffFiles}).`,
    });
  }
  if (Number.isFinite(maxDiffLines) && totalLines > maxDiffLines) {
    scopeViolations.push({
      path: '*',
      reason: 'max_diff_lines_exceeded',
      message: `Changed line count (${totalLines}) exceeds maxDiffLines (${maxDiffLines}).`,
    });
  }

  return {
    changes,
    changedFiles,
    scopeViolations,
    diffStat: {
      filesChanged: changedFiles.length,
      added,
      modified,
      deleted,
      insertions,
      deletions,
      totalLines,
    },
  };
}

function tryPruneEmptyParents(startDir, stopRoot) {
  let cur = resolve(startDir);
  const root = resolve(stopRoot);
  while (cur !== root && cur.length > root.length) {
    try {
      const items = readdirSync(cur);
      if (items.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * Strict two-phase rollback:
 *   Phase 1 (preflight, ZERO writes): check every restorable file for secondary edits after audit.
 *           If any conflict and `!force`, abort with exitCode 4 and zero workspace modifications.
 *   Phase 2 (atomic restore): remove added files, atomically copy back backed-up files,
 *           or run single-file `git checkout HEAD -- <file>` for tracked clean out-of-scope files.
 *           Pre-existing dirty / unbacked out-of-scope files are preserved and reported in `partialFiles` (exitCode 3).
 *           NEVER calls `git reset --hard` or `git checkout -- .`.
 */
export function rollbackRound(opts = {}) {
  const {
    workspace,
    baselineDir = '',
    changes = [],
    isGit = false,
    hasHead = false,
    gitBin,
    force = false,
    limits = SNAPSHOT_LIMITS,
    platform = process.platform,
  } = opts;

  const maxFileBytes = limits.maxFileBytes ?? SNAPSHOT_LIMITS.maxFileBytes;
  const wsReal = realpathWithParent(workspace);

  const getBackupAbs = (ch) => {
    if (ch.backupPath) return ch.backupPath;
    if (ch.backedUp && baselineDir && ch.backupRel) return join(baselineDir, ch.backupRel);
    return null;
  };

  const preserve = ch => isDeniedReadPath(ch.path) || (ch.protectedOrSensitive && ch.afterHash == null);
  const canAutoRestore = (ch) => {
    if (preserve(ch)) return false;
    if (ch.changeType === 'added') return true;
    const bp = getBackupAbs(ch);
    if (bp && existsSync(bp)) return true;
    if (isGit && hasHead && ch.wasTracked && !ch.wasDirtyBefore && !ch.protectedOrSensitive) return true;
    return false;
  };

  // Phase 1: Full preflight (ZERO workspace writes).
  const conflicts = [];
  if (!force) {
    for (const ch of changes) {
      if (!canAutoRestore(ch)) continue;
      const targetAbs = join(wsReal, ch.path);
      const cur = statFingerprint(targetAbs, maxFileBytes);

      if (ch.changeType === 'deleted') {
        if (cur.exists) {
          conflicts.push({ path: ch.path, reason: 'recreated_after_audit' });
        }
      } else {
        if (!cur.exists) {
          conflicts.push({ path: ch.path, reason: 'deleted_after_audit' });
        } else if (ch.afterHash !== null && cur.sha256 !== ch.afterHash) {
          conflicts.push({ path: ch.path, reason: 'modified_after_audit' });
        } else if (ch.oversized && (cur.size !== ch.afterSize || cur.mtimeMs !== ch.afterMtimeMs)) {
          conflicts.push({ path: ch.path, reason: 'modified_after_audit' });
        }
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        exitCode: EXIT_CODES.NEEDS_HUMAN,
        reason: 'secondary_edit_conflict',
        conflicts,
        restored: [],
        removed: [],
        partialFiles: [],
      };
    }
  }

  // Phase 2: Execute restore.
  const restored = [];
  const removed = [];
  const partialFiles = [];
  const gitCmd = isGit ? getGitCmd(gitBin) : null;

  for (const ch of changes) {
    const targetAbs = join(wsReal, ch.path);
    if (preserve(ch)) {
      partialFiles.push({ path: ch.path, reason: 'protected_or_sensitive_unbacked' });
      continue;
    }
    const parentAbs = dirname(targetAbs);
    let parentReal;
    try {
      parentReal = realpathWithParent(parentAbs);
    } catch {
      partialFiles.push({ path: ch.path, reason: 'parent_unresolvable' });
      continue;
    }
    if (!isPathInside(parentReal, wsReal, platform)) {
      partialFiles.push({ path: ch.path, reason: 'parent_outside_workspace' });
      continue;
    }

    if (ch.changeType === 'added') {
      try {
        lstatSync(targetAbs);
        unlinkSync(targetAbs);
        tryPruneEmptyParents(parentAbs, wsReal);
        removed.push(ch.path);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          removed.push(ch.path);
        } else {
          partialFiles.push({ path: ch.path, reason: `unlink_failed: ${err.message}` });
        }
      }
      continue;
    }

    const backupAbs = getBackupAbs(ch);
    if (backupAbs && existsSync(backupAbs)) {
      try {
        mkdirSync(parentAbs, { recursive: true });
        // Atomic replace via sibling temp file + independent copyFileSync (keeps backup intact).
        const tmp = `${targetAbs}.dragon-restore.${process.pid}.${randomBytes(4).toString('hex')}`;
        copyFileSync(backupAbs, tmp);
        try {
          renameSync(tmp, targetAbs);
        } catch (err) {
          try {
            if (existsSync(tmp)) unlinkSync(tmp);
          } catch {
            // Ignore.
          }
          throw err;
        }
        restored.push(ch.path);
      } catch (err) {
        partialFiles.push({ path: ch.path, reason: `restore_failed: ${err.message}` });
      }
      continue;
    }

    if (gitCmd && isGit && hasHead && ch.wasTracked && !ch.wasDirtyBefore && !ch.protectedOrSensitive) {
      try {
        // Strictly single-file restore with `--` separator; never `-- .`.
        runGit(gitCmd, ['checkout', 'HEAD', '--', ch.path], wsReal, 4 * 1024 * 1024);
        restored.push(ch.path);
      } catch (err) {
        partialFiles.push({ path: ch.path, reason: `git_checkout_failed: ${err.message}` });
      }
      continue;
    }

    // Preserve pre-existing dirty or unbacked out-of-scope / sensitive files for manual review.
    partialFiles.push({
      path: ch.path,
      reason: ch.protectedOrSensitive
        ? 'protected_or_sensitive_unbacked'
        : (ch.wasDirtyBefore ? 'preexisting_dirty_unbacked' : 'unbacked_out_of_scope'),
    });
  }

  if (partialFiles.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_CODES.WARNING,
      reason: 'partial_rollback',
      conflicts: [],
      restored,
      removed,
      partialFiles,
    };
  }

  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    reason: 'rolled_back',
    conflicts: [],
    restored,
    removed,
    partialFiles: [],
  };
}
