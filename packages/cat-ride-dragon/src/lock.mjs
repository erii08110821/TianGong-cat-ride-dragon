/**
 * Atomic dual-PID workspace lock (`openSync(..., 'wx')`), stale lock recovery,
 * and graceful cancellation (kill childPid tree first, wait for runnerPid to flush & release).
 * Zero external dependencies (Node.js built-ins only).
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { killProcessTree } from './adapters/codex-exec.mjs';
import { EXIT_CODES, LOCK_GRACE_SEC } from './constants.mjs';
import { atomicWriteJsonSync, readJsonSafe } from './path-utils.mjs';

let cachedSelfStartTime;

export function getLockPath(dataDir, wsHash) {
  return join(dataDir, 'dragon-runs', wsHash, 'active.lock');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function getProcessStartTime(pid, opts = {}) {
  const { platform = process.platform, execFileSyncFn = execFileSync } = opts;
  if (!Number.isInteger(pid) || pid <= 0) return null;

  if (pid === process.pid && cachedSelfStartTime !== undefined && execFileSyncFn === execFileSync && platform === process.platform) {
    return cachedSelfStartTime;
  }

  let result = null;
  if (platform === 'win32') {
    try {
      const out = execFileSyncFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`,
        ],
        {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const trimmed = String(out || '').trim();
      result = trimmed || null;
    } catch {
      result = null;
    }
  } else if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        // Field 22 in /proc/[pid]/stat is index 19 after comm (field 2).
        if (fields[19]) result = fields[19];
      }
    } catch {
      result = null;
    }
  }

  if (pid === process.pid && execFileSyncFn === execFileSync && platform === process.platform) {
    cachedSelfStartTime = result;
  }
  return result;
}

export function readLock(lockPath) {
  const res = readJsonSafe(lockPath, null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

function safeUnlinkIfMatches(lockPath, expectedRunId) {
  try {
    const current = readLock(lockPath);
    if (!current || current.runId === expectedRunId) {
      unlinkSync(lockPath);
      return true;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
  }
  return false;
}

/**
 * Inspects an existing lock file and recovers it if expired, runnerPid dead, or PID reused.
 */
export function checkAndRecoverStaleLock(opts = {}) {
  const {
    dataDir,
    wsHash,
    nowMs = Date.now(),
    isAlive = isProcessAlive,
    getStartTime = getProcessStartTime,
    killTree = killProcessTree,
    onRecover,
  } = opts;

  const lockPath = getLockPath(dataDir, wsHash);
  if (!existsSync(lockPath)) {
    return { stale: false, recovered: null, activeLock: null };
  }

  const parsed = readJsonSafe(lockPath, null);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    // Handle corrupted/truncated lock older than 5s (avoid racing an active writer).
    try {
      const st = statSync(lockPath);
      if (nowMs - st.mtimeMs > 5000) {
        unlinkSync(lockPath);
        return { stale: true, recovered: null, corruptRemoved: true, activeLock: null };
      }
    } catch {
      // Ignore concurrent deletion.
    }
    return { stale: false, recovered: null, activeLock: null };
  }

  const lock = parsed.value;
  const isExpired = typeof lock.expiresAt === 'number' && nowMs > lock.expiresAt;
  const alive = isAlive(lock.runnerPid);
  let pidReused = false;
  if (alive && lock.runnerStartTime) {
    const currentStart = getStartTime(lock.runnerPid);
    if (currentStart && currentStart !== lock.runnerStartTime) {
      pidReused = true;
    }
  }

  if (!isExpired && alive && !pidReused) {
    return { stale: false, recovered: null, activeLock: lock };
  }

  // Kill orphaned childPid if still alive.
  if (Number.isInteger(lock.childPid) && lock.childPid > 0 && isAlive(lock.childPid)) {
    try {
      killTree(lock.childPid);
    } catch {
      // Best effort.
    }
  }

  if (typeof onRecover === 'function') {
    try {
      onRecover(lock, {
        reason: 'stale_lock_recovered',
        isExpired,
        runnerAlive: alive,
        pidReused,
      });
    } catch {
      // Still remove stale lock so the workspace does not deadlock.
    }
  }

  safeUnlinkIfMatches(lockPath, lock.runId);
  return { stale: true, recovered: lock, activeLock: null };
}

/**
 * Atomically acquires the workspace dual-PID lock via `openSync(..., 'wx')`.
 */
export function acquireLock(opts = {}) {
  const {
    dataDir,
    wsHash,
    runId,
    conversationId = '',
    timeoutSec = 900,
    nowMs = Date.now(),
    isAlive = isProcessAlive,
    getStartTime = getProcessStartTime,
    killTree = killProcessTree,
    onRecover,
    runnerPid = process.pid,
    runnerStartTime,
  } = opts;

  const lockPath = getLockPath(dataDir, wsHash);
  mkdirSync(dirname(lockPath), { recursive: true });

  const startTime = runnerStartTime !== undefined ? runnerStartTime : getStartTime(runnerPid);
  const record = {
    runId,
    ...(opts.lifecycle ? { lifecycle: true } : {}),
    conversationId: String(conversationId || ''),
    runnerPid,
    runnerStartTime: startTime,
    childPid: null,
    startedAt: nowMs,
    timeoutSec,
    expiresAt: nowMs + (timeoutSec + LOCK_GRACE_SEC) * 1000,
  };

  let recoveredRun = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd = null;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${JSON.stringify(record, null, 2)}\n`, undefined, 'utf8');
      closeSync(fd);
      fd = null;
      return { ok: true, lockPath, lock: record, recoveredRun };
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore.
        }
      }
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
      const check = checkAndRecoverStaleLock({
        dataDir,
        wsHash,
        nowMs,
        isAlive,
        getStartTime,
        killTree,
        onRecover,
      });
      if (check.stale) {
        recoveredRun = check.recovered || recoveredRun;
        continue;
      }
      return {
        ok: false,
        exitCode: EXIT_CODES.NEEDS_HUMAN,
        reason: 'lock_conflict',
        lockPath,
        activeLock: check.activeLock,
      };
    }
  }

  return {
    ok: false,
    exitCode: EXIT_CODES.NEEDS_HUMAN,
    reason: 'lock_conflict',
    lockPath,
    activeLock: readLock(lockPath),
  };
}

/**
 * Records `childPid` into the currently owned lock file.
 */
export function updateLockChildPid(lockPath, { runId, childPid }) {
  const current = readLock(lockPath);
  if (!current || current.runId !== runId) return false;
  const updated = { ...current, childPid: Number.isInteger(childPid) ? childPid : null };
  atomicWriteJsonSync(lockPath, updated);
  return true;
}

/**
 * Releases the lock file only if it is still owned by `runId`.
 */
export function releaseLock(lockPath, { runId }) {
  return safeUnlinkIfMatches(lockPath, runId);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Cancels an active run:
 *   1. Terminates `childPid` process tree first (Windows `taskkill /PID <childPid> /T /F`).
 *   2. Waits up to `graceMs` (default 10s) for `runnerPid` to write its FAILED receipt and release lock.
 *   3. Only cleans up the lock itself if `runnerPid` exits without releasing or exceeds `graceMs`.
 */
export async function cancelActiveRun(opts = {}) {
  const {
    dataDir,
    wsHash,
    runId,
    graceMs = 10000,
    pollMs = 50,
    isAlive = isProcessAlive,
    killTree = killProcessTree,
    onTimeoutFinalize,
  } = opts;

  const lockPath = getLockPath(dataDir, wsHash);
  let lock = readLock(lockPath);
  if (!lock) {
    return { ok: false, reason: 'no_active_lock' };
  }
  if (lock.lifecycle) return { ok: false, reason: 'lifecycle_in_progress' };
  if (runId && lock.runId !== runId) {
    return { ok: false, reason: 'run_mismatch', activeRunId: lock.runId };
  }

  const targetRunId = lock.runId;
  const waitForChildDeadline = Date.now() + Math.min(1000, Math.max(100, Math.floor(graceMs / 3)));

  // Wait briefly if runnerPid just acquired the lock and hasn't recorded childPid yet.
  while (!lock.childPid && Date.now() < waitForChildDeadline) {
    await sleep(pollMs);
    const refreshed = readLock(lockPath);
    if (!refreshed || refreshed.runId !== targetRunId) {
      return { ok: true, graceful: true, runId: targetRunId, childKilled: false, forcedCleanup: false };
    }
    lock = refreshed;
    if (!isAlive(lock.runnerPid)) break;
  }

  let childKilled = false;
  if (Number.isInteger(lock.childPid) && lock.childPid > 0 && isAlive(lock.childPid)) {
    childKilled = Boolean(killTree(lock.childPid));
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const current = readLock(lockPath);
    if (!current || current.runId !== targetRunId) {
      return { ok: true, graceful: true, runId: targetRunId, childKilled, forcedCleanup: false };
    }
    // If runnerPid spawned a childPid after the initial check, kill it too.
    if (!childKilled && Number.isInteger(current.childPid) && current.childPid > 0 && isAlive(current.childPid)) {
      lock = current;
      childKilled = Boolean(killTree(current.childPid));
    }
    if (!isAlive(current.runnerPid)) {
      break;
    }
    await sleep(pollMs);
  }

  // Timeout or dead runnerPid without releasing lock: finalize and remove lock.
  const finalLock = readLock(lockPath);
  if (finalLock && finalLock.runId === targetRunId) {
    if (typeof onTimeoutFinalize === 'function') {
      await onTimeoutFinalize(finalLock);
    }
    safeUnlinkIfMatches(lockPath, targetRunId);
    return { ok: true, graceful: false, runId: targetRunId, childKilled, forcedCleanup: true };
  }

  return { ok: true, graceful: true, runId: targetRunId, childKilled, forcedCleanup: false };
}
