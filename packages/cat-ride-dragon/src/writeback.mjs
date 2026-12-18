// Source mutations are serialized by the runner's lifecycle lock. The journal
// is persisted before the first write and before each potentially destructive
// operation. No path supplied by a verdict is ever used for filesystem access.
import { randomUUID } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { candidateId, checkPatch, mode, readRegular, validateTarget } from './candidate.mjs';
import { atomicWriteJsonSync, readJsonSafe, sha256Buffer } from './path-utils.mjs';
import { digest, directoryId, inspectSource, requireCheck } from './worktree.mjs';

const journalFile = ctx => join(ctx.runDir, 'writeback.json');
const backupDir = (ctx, tx) => join(ctx.runDir, 'writeback-' + tx.id);
const persist = (ctx, tx) => atomicWriteJsonSync(journalFile(ctx), tx);
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const target = (ctx, change) => join(ctx.contract.workspace, change.path);
const fingerprint = (ctx, change) => readRegular(target(ctx, change), ctx.limits.maxFileBytes).fingerprint;

export function transactionPending(ctx) {
  return Boolean(ctx.state.writebackDigest || ctx.state.applied || stat(journalFile(ctx)));
}

export function readTransaction(ctx) {
  const tx = readJsonSafe(journalFile(ctx)).value;
  requireCheck(tx?.candidateDigest && /^[a-f0-9-]{36}$/.test(tx.id)
    && tx.candidateDigest === ctx.state.writebackDigest
    && tx.candidateDigest === candidateId(ctx, tx.changes), 'worktree_journal_mismatch');
  for (const change of tx.changes) validateTarget(ctx, change.path);
  return tx;
}

function parents(path) {
  const parts = path.split('/');
  parts.pop();
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

function inspectParents(ctx, tx, change, create = false) {
  const workspace = ctx.contract.workspace;
  requireCheck(digest(directoryId(workspace)) === digest(tx.source), 'worktree_source_changed');
  for (const rel of parents(change.path)) {
    const dir = join(workspace, rel);
    const current = stat(dir) ? directoryId(dir) : null;
    if (!Object.hasOwn(tx.parents, rel)) tx.parents[rel] = current;
    requireCheck(digest(current) === digest(tx.parents[rel]), 'worktree_parent_changed');
    if (!current && create) {
      mkdirSync(dir);
      tx.parents[rel] = directoryId(dir);
      tx.created.push(rel);
      persist(ctx, tx);
    }
  }
}

function inspectInputs(ctx, tx, applied) {
  const paths = new Set(tx.changes.map(c => c.path));
  const inputs = inspectSource(ctx, applied ? paths : new Set());
  for (const [path, expected] of inputs) {
    if (paths.has(path)) continue;
    const file = join(ctx.contract.workspace, path);
    requireCheck(readRegular(file).fingerprint === expected, 'worktree_dirty_inputs');
  }
  for (const change of tx.changes) {
    requireCheck((inputs.get(change.path) ?? null) === change.before, 'worktree_source_changed');
    inspectParents(ctx, tx, change);
  }
}

function checkBatch(ctx, tx, side) {
  inspectInputs(ctx, tx, side === 'after');
  for (const change of tx.changes) {
    requireCheck(fingerprint(ctx, change) === change[side], 'worktree_target_conflict');
  }
}

export function checkApplied(ctx, candidate) {
  const tx = readTransaction(ctx);
  requireCheck(tx.phase === 'applied' && tx.candidateDigest === candidate.candidateDigest
    && ctx.state.applied, 'worktree_journal_mismatch');
  checkBatch(ctx, tx, 'after');
}

function backup(ctx, tx, i) {
  const dir = backupDir(ctx, tx);
  directoryId(dir);
  const bytes = readRegular(join(dir, String(i)), ctx.limits.maxFileBytes).bytes;
  requireCheck(bytes && sha256Buffer(bytes) === tx.changes[i].before.split(':')[1], 'worktree_backup_mismatch');
  return bytes;
}

function replace(ctx, tx, change, reverse, bytes, written = () => {}) {
  const [expected, result] = reverse ? [change.after, change.before] : [change.before, change.after];
  const file = target(ctx, change);
  const recheck = () => {
    inspectParents(ctx, tx, change);
    requireCheck(fingerprint(ctx, change) === expected, 'worktree_target_conflict');
  };
  recheck();
  if (!result) {
    unlinkSync(file);
    written();
  } else {
    requireCheck(bytes && sha256Buffer(bytes) === result.split(':')[1], 'worktree_file_changed');
    inspectParents(ctx, tx, change, true);
    const temp = expected ? join(dirname(file), '.catdragon-' + randomUUID()) : file;
    const permissions = mode(result) & 0o777;
    writeFileSync(temp, bytes, { flag: 'wx', mode: permissions });
    if (!expected) written();
    try {
      chmodSync(temp, permissions);
      if (expected) {
        recheck();
        renameSync(temp, file);
        written();
      }
    } catch (error) {
      if (expected && readRegular(temp).fingerprint === result) unlinkSync(temp);
      throw error;
    }
  }
  requireCheck(fingerprint(ctx, change) === result, 'worktree_write_mismatch');
}

function finishRestore(ctx, tx, partialFiles) {
  // Remove only empty directories created by this transaction. Never follow a
  // journal path outside the exact set of candidate ancestors.
  const allowed = new Set(tx.changes.flatMap(c => parents(c.path)));
  for (const rel of [...tx.created].reverse()) {
    if (!allowed.has(rel)) continue;
    const dir = join(ctx.contract.workspace, rel);
    try {
      if (stat(dir) && digest(directoryId(dir)) === digest(tx.parents[rel])) {
        rmdirSync(dir);
        tx.parents[rel] = null;
      }
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) partialFiles.push(rel);
    }
  }
  tx.phase = partialFiles.length ? 'partial' : 'restored';
  tx.partialFiles = partialFiles;
  persist(ctx, tx);
}

// Only an interrupted write is eligible for per-file compensation. Explicit
// rollback of a completed write must preflight the entire batch first.
function restore(ctx, tx, compensate, authorize, beforeRestore) {
  const partialFiles = [];
  const restored = [];
  const removed = [];
  const plan = [];
  if (!compensate) inspectInputs(ctx, tx, true);
  for (let i = tx.changes.length - 1; i >= 0; i--) {
    const change = tx.changes[i];
    try {
      inspectParents(ctx, tx, change);
      const current = fingerprint(ctx, change);
      if (tx.phase !== 'applied' && current === change.before) continue;
      requireCheck(i < (compensate ? tx.written : tx.attempted) && current === change.after, 'worktree_rollback_conflict');
      if (change.before) backup(ctx, tx, i);
      plan.push(i);
    } catch (error) {
      if (!compensate) throw error;
      partialFiles.push(change.path);
    }
  }
  authorize?.();
  beforeRestore?.();
  tx.phase = 'restoring';
  persist(ctx, tx);
  for (const i of plan) {
    const change = tx.changes[i];
    try {
      authorize?.();
      replace(ctx, tx, change, true, change.before ? backup(ctx, tx, i) : null);
      (change.before ? restored : removed).push(change.path);
      tx.restored.push(i);
      persist(ctx, tx);
    } catch {
      partialFiles.push(change.path);
    }
  }
  finishRestore(ctx, tx, partialFiles);
  return { restored, removed, partialFiles };
}

export function rollbackWriteback(ctx, authorize, beforeRestore) {
  const tx = readTransaction(ctx);
  authorize();
  return restore(ctx, tx, false, authorize, beforeRestore);
}

export function applyWriteback(ctx, scan, candidate, authorize, save) {
  const { changes, candidateDigest } = candidate;
  const tx = { id: randomUUID(), candidateDigest, changes, source: directoryId(ctx.contract.workspace),
    parents: Object.create(null), created: [], attempted: 0, written: 0, restored: [], phase: 'applying' };
  checkBatch(ctx, tx, 'before');
  checkPatch(ctx, candidate);
  const dir = backupDir(ctx, tx);
  mkdirSync(dir);
  directoryId(dir);
  for (const [i, change] of changes.entries()) {
    if (!change.before) continue;
    const { fingerprint: original, bytes } = readRegular(target(ctx, change), ctx.limits.maxFileBytes);
    requireCheck(original === change.before, 'worktree_target_conflict');
    writeFileSync(join(dir, String(i)), bytes, { flag: 'wx', mode: 0o600 });
    backup(ctx, tx, i);
  }
  checkBatch(ctx, tx, 'before');
  authorize();
  ctx.state.writebackDigest = candidateDigest;
  persist(ctx, tx);
  save();
  try {
    for (const [i, change] of changes.entries()) {
      const bytes = change.after ? readRegular(join(scan.root, change.path), ctx.limits.maxFileBytes).bytes : null;
      authorize();
      tx.attempted = i + 1;
      persist(ctx, tx);
      replace(ctx, tx, change, false, bytes, () => { tx.written = i + 1; });
      persist(ctx, tx);
    }
    checkBatch(ctx, tx, 'after');
    tx.phase = 'applied';
    persist(ctx, tx);
    return null;
  } catch {
    return restore(ctx, tx, true);
  }
}
