/**
 * Out-of-sandbox run storage under `<dataDir>/dragon-runs/<wsHash>/<runId>/`,
 * workspace trust registry (`dragon-trusted-workspaces.json`),
 * compact recent-runs index, and 7-day pending archive helper.
 * Zero external dependencies (Node.js built-ins only).
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PENDING_ARCHIVE_TTL_MS,
  PENDING_GATE_STATES,
  RECENT_RUNS_DEFAULT_LIMIT,
  RECENT_RUNS_MAX_LIMIT,
} from './constants.mjs';
import { atomicWriteJsonSync, isSafeRunId, readJsonSafe } from './path-utils.mjs';

export const MAX_INDEX_ENTRIES = 200;
const TRUST_SCHEMA_VERSION = 1;
const INDEX_SCHEMA_VERSION = 1;

export function getRunsRoot(dataDir) {
  return join(dataDir, 'dragon-runs');
}

export function getWorkspaceRunsDir(dataDir, wsHash) {
  return join(getRunsRoot(dataDir), wsHash);
}

export function getRunDir(dataDir, wsHash, runId) {
  if (!isSafeRunId(runId)) {
    throw new Error(`Invalid runId: ${runId}`);
  }
  return join(getWorkspaceRunsDir(dataDir, wsHash), runId);
}

export function getBaselineDir(dataDir, wsHash, runId, round) {
  return join(getRunDir(dataDir, wsHash, runId), 'baseline', `round-${round}`);
}

export function getTrustFilePath(dataDir) {
  return join(dataDir, 'dragon-trusted-workspaces.json');
}

export function getIndexFilePath(dataDir) {
  return join(getRunsRoot(dataDir), 'index.json');
}

export function readTrustStore(dataDir) {
  const res = readJsonSafe(getTrustFilePath(dataDir), null);
  if (res.ok && res.value && typeof res.value === 'object' && res.value.workspaces && typeof res.value.workspaces === 'object') {
    return res.value;
  }
  return { schemaVersion: TRUST_SCHEMA_VERSION, workspaces: {} };
}

export function setTrustEntry(dataDir, { wsHash, workspaceName, workspacePath, trusted, nowIso, note = '' }) {
  const store = readTrustStore(dataDir);
  if (trusted) {
    store.workspaces[wsHash] = {
      wsHash,
      workspaceName: String(workspaceName || ''),
      workspacePath: String(workspacePath || ''),
      trustedAt: nowIso,
      note: String(note || ''),
    };
  } else {
    delete store.workspaces[wsHash];
  }
  store.schemaVersion = TRUST_SCHEMA_VERSION;
  atomicWriteJsonSync(getTrustFilePath(dataDir), store);
  return Boolean(store.workspaces[wsHash]);
}

export function isTrustedEntry(dataDir, wsHash) {
  const store = readTrustStore(dataDir);
  return Boolean(wsHash && store.workspaces && store.workspaces[wsHash]);
}

export function writeRunState(dataDir, wsHash, runId, state) {
  const runDir = getRunDir(dataDir, wsHash, runId);
  mkdirSync(runDir, { recursive: true });
  atomicWriteJsonSync(join(runDir, 'state.json'), state);
}

export function readRunState(dataDir, wsHash, runId) {
  if (!wsHash || !isSafeRunId(runId)) return null;
  const res = readJsonSafe(join(getRunDir(dataDir, wsHash, runId), 'state.json'), null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

export function writeRunContract(runDir, contract) {
  atomicWriteJsonSync(join(runDir, 'contract.json'), contract);
}

export function readRunContract(runDir) {
  const res = readJsonSafe(join(runDir, 'contract.json'), null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

export function writeRoundBaseline(runDir, round, baseline) {
  atomicWriteJsonSync(join(runDir, `round-${round}-baseline.json`), baseline);
}

export function readRoundBaseline(runDir, round) {
  const res = readJsonSafe(join(runDir, `round-${round}-baseline.json`), null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

export function writeRoundReceipt(runDir, round, receipt) {
  atomicWriteJsonSync(join(runDir, `round-${round}-receipt.json`), receipt);
}

export function readRoundReceipt(runDir, round) {
  const res = readJsonSafe(join(runDir, `round-${round}-receipt.json`), null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

export function writeVerdict(runDir, round, verdict) {
  atomicWriteJsonSync(join(runDir, `round-${round}-verdict.json`), verdict);
  atomicWriteJsonSync(join(runDir, 'verdict.json'), verdict);
}

export function readVerdict(runDir, round) {
  const file = round !== undefined
    ? join(runDir, `round-${round}-verdict.json`)
    : join(runDir, 'verdict.json');
  const res = readJsonSafe(file, null);
  return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
}

export function appendAuditEvent(runDir, event) {
  mkdirSync(runDir, { recursive: true });
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`;
  appendFileSync(join(runDir, 'events-audit.jsonl'), line, 'utf8');
}

export function readRunIndex(dataDir) {
  const res = readJsonSafe(getIndexFilePath(dataDir), null);
  if (res.ok && res.value && Array.isArray(res.value.runs)) {
    return res.value;
  }
  return { schemaVersion: INDEX_SCHEMA_VERSION, runs: [] };
}

export function writeRunIndex(dataDir, indexObj) {
  const normalized = {
    schemaVersion: INDEX_SCHEMA_VERSION,
    runs: Array.isArray(indexObj.runs) ? indexObj.runs.slice(0, MAX_INDEX_ENTRIES) : [],
  };
  atomicWriteJsonSync(getIndexFilePath(dataDir), normalized);
}

export function buildIndexEntry(state, summaryText = '') {
  return {
    runId: state.runId,
    wsHash: state.wsHash,
    workspaceName: state.workspaceName || '',
    conversationId: state.conversationId || '',
    state: state.state,
    reason: state.reason || '',
    workspaceMode: state.workspaceMode || 'in-place',
    sandbox: state.sandbox || 'workspace-write',
    currentRound: state.currentRound || 1,
    maxRounds: state.maxRounds || 3,
    changedFileCount: state.changedFileCount || 0,
    durationMs: state.durationMs || 0,
    threadId: state.threadId || '',
    archived: Boolean(state.archived),
    archivedAt: state.archivedAt || null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    ...(state.workspaceMode === 'worktree'
      ? { cleanupStatus: state.cleanupStatus || '', cleanupReason: state.cleanupReason || '' }
      : { artifactsDir: state.artifactsDir || '' }),
    summary: String(summaryText || state.lastSummary || '').slice(0, 300),
  };
}

export function upsertRunIndex(dataDir, entry) {
  const idx = readRunIndex(dataDir);
  const filtered = idx.runs.filter((r) => !(r.runId === entry.runId && r.wsHash === entry.wsHash));
  filtered.unshift(entry);
  filtered.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  writeRunIndex(dataDir, { schemaVersion: INDEX_SCHEMA_VERSION, runs: filtered.slice(0, MAX_INDEX_ENTRIES) });
}

/**
 * Checks whether a pending entry has exceeded the 7-day archive TTL.
 */
export function isExpiredPending(entry, nowMs) {
  if (!entry || entry.archived) return false;
  if (!PENDING_GATE_STATES.includes(entry.state)) return false;
  const ts = Date.parse(entry.updatedAt || entry.createdAt || '');
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= PENDING_ARCHIVE_TTL_MS;
}

/**
 * Archives any pending run entries older than 7 days in index.json and their state.json.
 * Returns the updated index entries and count of newly archived entries.
 */
export function sweepArchivedPendingRuns(dataDir, nowMs = Date.now()) {
  const idx = readRunIndex(dataDir);
  const nowIso = new Date(nowMs).toISOString();
  let archivedNow = 0;
  let dirty = false;

  for (const entry of idx.runs) {
    if (isExpiredPending(entry, nowMs)) {
      entry.archived = true;
      entry.archivedAt = nowIso;
      archivedNow += 1;
      dirty = true;
      const st = readRunState(dataDir, entry.wsHash, entry.runId);
      if (st && !st.archived) {
        st.archived = true;
        st.archivedAt = nowIso;
        writeRunState(dataDir, entry.wsHash, entry.runId, st);
      }
    }
  }

  if (dirty) {
    writeRunIndex(dataDir, idx);
  }
  return { runs: idx.runs, archivedNow };
}

/**
 * Finds a run by `runId` (using `wsHashHint`, then index.json, then scanning workspace subdirs).
 */
export function findRunById(dataDir, runId, wsHashHint = '') {
  if (!dataDir || !isSafeRunId(runId)) return null;

  if (wsHashHint) {
    const st = readRunState(dataDir, wsHashHint, runId);
    if (st) {
      return { state: st, wsHash: wsHashHint, runDir: getRunDir(dataDir, wsHashHint, runId) };
    }
  }

  const idx = readRunIndex(dataDir);
  const hit = idx.runs.find((r) => r.runId === runId);
  if (hit && hit.wsHash) {
    const st = readRunState(dataDir, hit.wsHash, runId);
    if (st) {
      return { state: st, wsHash: hit.wsHash, runDir: getRunDir(dataDir, hit.wsHash, runId) };
    }
  }

  const root = getRunsRoot(dataDir);
  if (!existsSync(root)) return null;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const st = readRunState(dataDir, ent.name, runId);
    if (st) {
      return { state: st, wsHash: ent.name, runDir: getRunDir(dataDir, ent.name, runId) };
    }
  }
  return null;
}

/**
 * Queries compact recent run entries from index.json (never includes events.jsonl).
 */
export function listRunsFromIndex(dataDir, opts = {}) {
  const {
    wsHash,
    status,
    conversationId,
    includeArchived = true,
    limit = RECENT_RUNS_DEFAULT_LIMIT,
    nowMs = Date.now(),
  } = opts;

  const { runs } = sweepArchivedPendingRuns(dataDir, nowMs);
  const clampedLimit = Math.max(1, Math.min(RECENT_RUNS_MAX_LIMIT, Math.floor(Number(limit) || RECENT_RUNS_DEFAULT_LIMIT)));

  const statusSet = status
    ? new Set(Array.isArray(status) ? status : String(status).split(',').map((s) => s.trim()).filter(Boolean))
    : null;

  const filtered = runs.filter((entry) => {
    if (wsHash && entry.wsHash !== wsHash) return false;
    if (!includeArchived && entry.archived) return false;
    if (statusSet && !statusSet.has(entry.state)) return false;
    if (conversationId !== undefined) {
      const target = String(conversationId || '').trim();
      if (!target || !entry.conversationId || entry.conversationId !== target) return false;
    }
    return true;
  });

  return {
    runs: filtered.slice(0, clampedLimit),
    total: filtered.length,
  };
}
