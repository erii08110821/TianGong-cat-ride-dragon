// Panel and diagnostics share the same read-only snapshot. Never invoke the
// pending gate here: it archives records and applies conversation ownership.
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { PENDING_GATE_STATES, RUN_STATES, SUPPORTED_WORKSPACE_MODES } from '../../packages/cat-ride-dragon/src/constants.mjs';
import { isExpiredPending, MAX_INDEX_ENTRIES } from '../../packages/cat-ride-dragon/src/store.mjs';
import { isSafeRunId } from '../../packages/cat-ride-dragon/src/path-utils.mjs';

const INDEX_BYTES = 4 * 1024 * 1024;
const STATE_BYTES = 256 * 1024;
const SCAN_BYTES = 32 * 1024 * 1024;
const DIRECTORY_LIMIT = 12_000;
const CONCURRENCY = 8;
const CACHE_MS = 1000;
const WORKSPACE_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Read only ordinary files. Check the opened handle too, and bound bytes even
// if a concurrent writer replaces or grows the file during the read.
export async function readBoundedJson(path, limit, budget) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('invalid_metadata');
  if (budget && (budget.bytes -= stat.size) < 0) throw new Error('scan_budget');
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (info.ino !== stat.ino || info.dev !== stat.dev || info.size !== stat.size || !info.isFile() || info.nlink !== 1) {
      throw new Error('metadata_changed');
    }
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('metadata_changed');
    return JSON.parse(data.toString('utf8', 0, offset).replace(/^\uFEFF/, ''));
  } finally {
    await file.close();
  }
}

function put(records, entry, workspace, directory) {
  const runId = entry?.runId;
  const wsHash = entry?.wsHash ?? entry?.workspaceKey ?? workspace;
  const state = entry?.state ?? entry?.status;
  if (!isSafeRunId(runId) || typeof wsHash !== 'string' || !WORKSPACE_KEY.test(wsHash) ||
      (directory && (runId !== directory || wsHash !== workspace)) ||
      typeof state !== 'string' || !Object.hasOwn(RUN_STATES, state) ||
      (entry.archived != null && typeof entry.archived !== 'boolean')) return false;
  const updatedAt = entry.updatedAt || entry.createdAt;
  const time = typeof updatedAt === 'string' && updatedAt.length <= 48 ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(time)) return false;
  const key = wsHash + '/' + runId;
  const prior = records.get(key);
  if (!prior || time > prior.time || (time === prior.time && !prior.archived)) {
    // Retain no raw state, conversation, thread, prompt or blueprint binding.
    records.set(key, {
      wsHash, runId, state, time,
      workspaceName: entry.workspaceName, workspaceMode: entry.workspaceMode,
      currentRound: entry.currentRound ?? entry.round, maxRounds: entry.maxRounds,
      changedFileCount: entry.changedFileCount ?? entry.changedFilesCount, durationMs: entry.durationMs,
      sandbox: entry.sandbox, archived: entry.archived === true, updatedAt,
      reason: entry.reason, cleanupStatus: entry.cleanupStatus, cleanupReason: entry.cleanupReason,
      summary: entry.summary || entry.lastSummary, artifactsDir: entry.artifactsDir,
    });
  }
  return true;
}

async function stamp(root) {
  const dir = await lstat(root, { bigint: true });
  if (!dir.isDirectory()) throw new Error('invalid_root');
  let index;
  try { index = await lstat(join(root, 'index.json'), { bigint: true }); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  return [dir.ino, dir.mtimeNs, index?.ino, index?.size, index?.mtimeNs, index?.ctimeNs].join('/');
}

async function scan(root, { maxRuns, timeoutMs }) {
  const records = new Map();
  const budget = { bytes: SCAN_BYTES, entries: DIRECTORY_LIMIT, runs: maxRuns };
  const deadline = performance.now() + timeoutMs;
  let complete = true;
  let fallback = true;
  try {
    const index = await readBoundedJson(join(root, 'index.json'), INDEX_BYTES);
    if (!Array.isArray(index?.runs) || (index.schemaVersion != null && index.schemaVersion !== 1)) {
      throw new Error('invalid_index');
    }
    // Older or malformed indexes may exceed the current writer's cap.
    const indexLimit = Math.max(MAX_INDEX_ENTRIES, maxRuns);
    if (index.runs.length > indexLimit) complete = false;
    for (const row of index.runs.slice(0, indexLimit)) {
      if (!put(records, row)) complete = false;
    }
    fallback = !complete || index.runs.length >= MAX_INDEX_ENTRIES;
  } catch (err) {
    if (err.code !== 'ENOENT') complete = false;
  }

  if (fallback) {
    const exhausted = () => budget.bytes < 0 || budget.entries < 0 || budget.runs < 0 || performance.now() >= deadline;
    const batch = [];
    async function readState(workspace, runId) {
      try {
        const row = await readBoundedJson(join(root, workspace, runId, 'state.json'), STATE_BYTES, budget);
        if (!put(records, row, workspace, runId)) complete = false;
      } catch { complete = false; }
    }
    try {
      workspaces: for await (const ws of await opendir(root)) {
        if (--budget.entries < 0 || exhausted()) { complete = false; break; }
        if (ws.isSymbolicLink()) complete = false;
        if (!ws.isDirectory()) continue;
        if (!WORKSPACE_KEY.test(ws.name)) { complete = false; continue; }
        try {
          for await (const run of await opendir(join(root, ws.name))) {
            if (--budget.entries < 0 || exhausted()) { complete = false; break workspaces; }
            if (run.isSymbolicLink()) complete = false;
            if (!run.isDirectory()) continue;
            if (!isSafeRunId(run.name)) { complete = false; continue; }
            if (--budget.runs < 0) { complete = false; break workspaces; }
            batch.push(readState(ws.name, run.name));
            if (batch.length === CONCURRENCY) await Promise.all(batch.splice(0));
          }
        } catch { complete = false; }
      }
    } catch { complete = false; }
    await Promise.all(batch);
  }
  if (budget.bytes < 0 || performance.now() >= deadline) complete = false;
  return { complete, entries: [...records.values()].sort((a, b) => b.time - a.time ||
    a.wsHash.localeCompare(b.wsHash) || a.runId.localeCompare(b.runId)) };
}

// Share in-flight scans within one Sidecar. The runner atomically replaces
// index.json. A manual refresh or export also bypasses the TTL for state-only edits.
export function createDragonRunReader(root, { maxRuns = 4096, timeoutMs = 3500 } = {}) {
  let cache;
  let inFlight;
  let queued;
  async function load(refresh) {
    let key;
    try { key = await stamp(root); }
    catch (err) {
      cache = null;
      return { complete: err.code === 'ENOENT', entries: [] };
    }
    if (!refresh && cache?.key === key && performance.now() < cache.until) return cache.result;
    const result = await scan(root, { maxRuns, timeoutMs });
    try {
      if (key !== await stamp(root)) result.complete = false;
    } catch { result.complete = false; }
    cache = result.complete ? { key, result, until: performance.now() + CACHE_MS } : null;
    return result;
  }
  function start(refresh) {
    inFlight = load(refresh).finally(() => { inFlight = null; });
    return inFlight;
  }
  return (refresh = false) => {
    if (queued) return queued;
    if (!inFlight) return start(refresh);
    if (!refresh) return inFlight;
    // A refresh during a scan must observe a newer snapshot. Queue at most
    // one follow-up, without multiplying filesystem concurrency.
    const follow = () => {
      queued = null;
      return start(true);
    };
    queued = inFlight.then(follow, follow);
    return queued;
  };
}

const ERROR_CODES = new Set([
  'timeout', 'cancelled', 'process_failed', 'turn_failed', 'reported_failed', 'snapshot_failed',
  'scope_violation', 'config_error', 'command_receipt_discrepancy', 'verification_missing',
  'verification_failed', 'invalid_patch_output', 'invalid_patch_path', 'apply_scope_violation',
  'patch_only_modified_workspace', 'partial_rollback', 'stale_lock_recovered', 'blocked',
  'blueprint_reconciliation_required', 'worktree_reconciliation_required', 'worktree_write_interrupted',
  'worktree_partial_restore', 'worktree_cleanup_failed', 'worktree_rollback_conflict',
  'worktree_dirty_inputs', 'worktree_source_changed', 'worktree_journal_mismatch', 'manual_disposition_required',
  'worktree_add_failed', 'worktree_remove_failed', 'worktree_cleanup_incomplete', 'worktree_busy',
  'worktree_owner_mismatch', 'worktree_unexpected_changes', 'worktree_source_busy', 'worktree_git_failed',
  'worktree_missing_head', 'worktree_unsafe_file', 'worktree_unsafe_target', 'worktree_incomplete_checkout',
  'worktree_denied_path', 'worktree_target_conflict', 'worktree_unavailable', 'worktree_diff_limit',
]);

export function countsForRuns({ entries, complete }, now = Date.now()) {
  let running = 0, pending = 0, cleanupPending = 0;
  const byMode = {}, byState = {}, errors = {};
  const count = (map, key) => { map[key] = (map[key] || 0) + 1; };
  for (const row of entries) {
    const { state, archived, reason, workspaceMode = 'in-place' } = row;
    count(byState, state);
    count(byMode, SUPPORTED_WORKSPACE_MODES.includes(workspaceMode) ? workspaceMode : 'other');
    if (!archived && state === RUN_STATES.RUNNING) running++;
    if (!archived && PENDING_GATE_STATES.includes(state) && !isExpiredPending(row, now)) pending++;
    const cleanup = row.cleanupStatus === 'pending' ||
      (row.cleanupStatus === 'retained' && state === RUN_STATES.ESCALATED);
    if (cleanup) cleanupPending++;
    const codes = new Set();
    if (ERROR_CODES.has(reason)) codes.add(reason);
    else if (state === RUN_STATES.FAILED || state === RUN_STATES.SCOPE_VIOLATION) codes.add('other');
    if (cleanup && row.cleanupReason) codes.add(ERROR_CODES.has(row.cleanupReason) ? row.cleanupReason : 'other');
    for (const code of codes) count(errors, code);
  }
  // Zero cannot be inferred from an incomplete scan.
  const known = n => complete || n > 0 ? n : null;
  return { complete, total: known(entries.length), running: known(running), pending: known(pending),
    cleanupPending: known(cleanupPending), byMode, byState, errors };
}
