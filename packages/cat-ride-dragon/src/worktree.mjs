/**
 * Local, detached Git checkouts. The trusted source, the private run directory
 * and the execution directory are three distinct identities. Never take a
 * deletion target from a contract, a receipt or a saved absolute path.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { EXIT_CODES, SNAPSHOT_LIMITS, isDeniedReadPath } from './constants.mjs';
import { matchWriteScope } from './contract.mjs';
import {
  atomicWriteJsonSync, isPathInside, isSafeRunId, readJsonSafe, sha256Buffer, sha256File,
} from './path-utils.mjs';

class WorktreeError extends Error {}
export function requireCheck(condition, reason) {
  if (!condition) throw new WorktreeError(reason);
}

export function worktreeFailure(error) {
  const reason = error instanceof WorktreeError ? error.message : 'worktree_unavailable';
  return { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason,
    message: 'Isolated checkout unavailable (' + reason + '). No in-place fallback.' };
}

export const digest = value => sha256Buffer(Buffer.from(JSON.stringify(value)));
const same = (a, b) => relative(resolve(a), resolve(b)) === '';
const entries = output => output.split('\0').filter(Boolean);
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function checkoutGitEnv() {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: nullDevice,
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GIT_LITERAL_PATHSPECS: '1',
  };
}

// In particular, do not inherit a caller's GIT_DIR, GIT_INDEX_FILE, hooks,
// inherited Git configuration or credential helpers. Never refresh the source index.
function git(ctx, cwd, args, reason = 'worktree_git_failed') {
  try {
    const bytes = execFileSync(ctx.gitBin, [
      '--no-optional-locks',
      '-c', 'core.quotePath=false', '-c', 'submodule.recurse=false', ...args,
    ], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
      maxBuffer: SNAPSHOT_LIMITS.gitMaxBuffer,
      env: checkoutGitEnv(),
    });
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r?\n$/, '');
  } catch {
    throw new WorktreeError(reason);
  }
}

export function directoryId(path) {
  const info = lstatSync(path, { bigint: true });
  requireCheck(info.isDirectory() && same(realpathSync(path), path), 'worktree_path_redirected');
  return [realpathSync(path), String(info.dev), String(info.ino), String(info.birthtimeNs)];
}

function layout(ctx) {
  const { dataDir, wsHash, runId, contract } = ctx;
  requireCheck(isSafeRunId(runId) && !runId.endsWith('.') && /^[a-f0-9]{16}$/.test(wsHash)
    && contract.runId === runId && contract.workspaceMode === 'worktree', 'worktree_binding_mismatch');
  const data = realpathSync(dataDir);
  const parent = join(data, 'dragon-worktrees', wsHash);
  const root = join(parent, runId);
  const source = contract.workspace;
  requireCheck(!isPathInside(data, source) && !isPathInside(source, root)
    && !isPathInside(source, join(data, 'dragon-worktrees')), 'worktree_nested');
  for (const path of [dirname(parent), parent, root]) {
    if (stat(path)) directoryId(path);
  }
  return { source, root, parent, metadata: join(ctx.runDir, 'worktree.json') };
}

function identify(ctx, cwd) {
  const values = git(ctx, cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-common-dir'], 'worktree_not_git').split(/\r?\n/);
  requireCheck(values.length === 3 && same(values[0], cwd), 'worktree_not_repository_root');
  const head = git(ctx, cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], 'worktree_missing_head');
  const gitDir = realpathSync(values[1]);
  const common = realpathSync(values[2]);
  return { head, directory: directoryId(cwd), gitDir: directoryId(gitDir), common: directoryId(common) };
}

function registration(ctx, source, root) {
  const records = git(ctx, source, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
  const matches = records.map(entries).filter(([line]) => line?.startsWith('worktree ') && same(line.slice(9), root));
  requireCheck(matches.length <= 1, 'worktree_ambiguous_registration');
  return matches[0];
}

export function validatePath(path, globs) {
  requireCheck(path && !/[\\:\x00-\x1f]/.test(path)
    && !path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git'),
  'worktree_unsupported_path');
  requireCheck(!isDeniedReadPath(path, globs), 'worktree_denied_path');
  requireCheck(!/(^|\/)node_modules(\/|$)/i.test(path), 'worktree_tracked_dependencies');
}

function checkedIndex(ctx, dir) {
  const index = git(ctx, dir, ['ls-files', '--stage', '-v', '-z']);
  const files = new Map();
  for (const entry of entries(index)) {
    const match = /^H (100644|100755) ([a-f0-9]+) 0\t(.+)$/.exec(entry);
    requireCheck(match, 'worktree_unsafe_index');
    validatePath(match[3], ctx.globs);
    files.set(match[3], match[1] + ':' + match[2]);
  }
  return files;
}

// Only inspect tree names and modes before checkout. In particular, no cat-file,
// content diff, hashing or copying of denied paths or untracked source files.
function checkSource(ctx, source, identity, appliedPaths = new Set()) {
  const { contract, globs } = ctx;
  const gitDir = identity.gitDir[0];
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'index.lock']) {
    requireCheck(!stat(join(gitDir, name)), 'worktree_source_busy');
  }
  const tracked = new Set();
  for (const row of entries(git(ctx, source, ['ls-tree', '-r', '-z', identity.head]))) {
    const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/.exec(row);
    requireCheck(match, 'worktree_unsafe_tree_entry');
    validatePath(match[1], globs);
    tracked.add(match[1]);
  }
  const index = checkedIndex(ctx, source);
  const dirty = entries(git(ctx, source, ['status', '--porcelain=v1', '--no-renames', '-z', '-uno']))
    .map(item => item.slice(3));
  // Includes ignored names, without reading their contents or collapsing directories.
  dirty.push(...entries(git(ctx, source, ['ls-files', '--others', '-z'])));
  const required = [...contract.writeScopes, ...contract.contextFiles, ...contract.readOnlyScopes];
  requireCheck(!dirty.some(path => !appliedPaths.has(path) && matchWriteScope(path, required)), 'worktree_dirty_inputs');
  for (const path of contract.contextFiles) {
    requireCheck(tracked.has(path), 'worktree_input_not_committed');
  }
  return { outsideDirty: dirty.length > 0, index };
}

function pointer(path) {
  const info = stat(path);
  requireCheck(info?.isFile() && info.nlink === 1 && info.size <= 8192, 'worktree_invalid_pointer');
  return readFileSync(path, 'utf8').trimEnd();
}

function verifyRegistration(ctx, paths, sourceIdentity) {
  const { source, root } = paths;
  const record = registration(ctx, source, root);
  requireCheck(record?.includes('detached') && record.includes('HEAD ' + sourceIdentity.head)
    && !record.some(line => /^prunable\b/.test(line)), 'worktree_registration_mismatch');
  const dotGit = join(root, '.git');
  const link = pointer(dotGit);
  requireCheck(link.startsWith('gitdir: '), 'worktree_invalid_pointer');
  const gitDir = resolve(root, link.slice(8));
  requireCheck(same(dirname(gitDir), join(sourceIdentity.common[0], 'worktrees')), 'worktree_invalid_pointer');
  directoryId(gitDir);
  requireCheck(same(resolve(gitDir, pointer(join(gitDir, 'gitdir'))), dotGit), 'worktree_invalid_backlink');
  const linked = identify(ctx, root);
  requireCheck(same(linked.gitDir[0], gitDir) && linked.head === sourceIdentity.head
    && same(linked.common[0], sourceIdentity.common[0]), 'worktree_identity_mismatch');
  return { linked, busy: record.some(line => /^locked\b/.test(line)) || !!stat(join(gitDir, 'index.lock')) };
}

function ownerPath(dataDir, wsHash) {
  return join(dataDir, 'dragon-runs', wsHash, 'worktree-owner.json');
}

export function worktreeOwner(dataDir, wsHash) {
  const path = ownerPath(dataDir, wsHash);
  if (!stat(path)) return null;
  const owner = readJsonSafe(path).value;
  return owner?.token && isSafeRunId(owner.runId) ? owner : { runId: null };
}

function releaseOwner(ctx, token) {
  const owner = worktreeOwner(ctx.dataDir, ctx.wsHash);
  requireCheck(owner?.runId === ctx.runId && owner.token === token, 'worktree_owner_mismatch');
  unlinkSync(ownerPath(ctx.dataDir, ctx.wsHash));
}

// Include the isolated index as well as the physical files, ignored names and
// empty directories. A later audit must never bless a manual edit for deletion.
function inventory(ctx, root) {
  const index = checkedIndex(ctx, root);
  const files = new Map();
  const dirs = [];
  function visit(dir, prefix) {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && name === '.git') continue;
      const path = prefix + name;
      validatePath(path, ctx.globs);
      const absolute = join(dir, name);
      const info = lstatSync(absolute);
      requireCheck(dirs.length + files.size < 100000, 'worktree_inventory_limit');
      if (info.isDirectory()) {
        dirs.push(path);
        visit(absolute, path + '/');
      } else {
        requireCheck(info.isFile() && info.nlink === 1, 'worktree_unsafe_file');
        requireCheck(info.size <= SNAPSHOT_LIMITS.maxFileBytes, 'worktree_file_too_large');
        files.set(path, info.mode + ':' + sha256File(absolute));
      }
    }
  }
  visit(root, '');
  const paths = [...new Set([...files.keys(), ...index.keys()])].sort();
  const records = paths.map(path => [path, files.get(path) || null, index.get(path) || null]);
  return { records, fingerprint: digest([dirs, records]) };
}

function delta(before, after) {
  const previous = new Map(before.map(([path, file, stage]) => [path, { file, stage }]));
  const current = new Map(after.map(([path, file, stage]) => [path, { file, stage }]));
  const changes = [];
  for (const path of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    const a = previous.get(path);
    const b = current.get(path);
    if (a?.file === b?.file && a?.stage === b?.stage) continue;
    changes.push({ path, changeType: !a?.file ? 'added' : !b?.file ? 'deleted' : 'modified',
      staged: (a?.stage ?? null) !== (b?.stage ?? null), before: a?.file ?? null, after: b?.file ?? null });
  }
  return changes;
}

export function createWorktree(ctx) {
  const paths = layout(ctx);
  const { source, root, parent, metadata } = paths;
  const sourceIdentity = identify(ctx, source);
  requireCheck(!stat(root) && !registration(ctx, source, root), 'worktree_target_occupied');
  const { outsideDirty } = checkSource(ctx, source, sourceIdentity);
  mkdirSync(parent, { recursive: true });
  directoryId(parent);
  const token = randomUUID();
  const owner = { runId: ctx.runId, token, sourceIdentity, contractDigest: digest(ctx.contract) };
  writeFileSync(ownerPath(ctx.dataDir, ctx.wsHash), JSON.stringify(owner), { flag: 'wx' });
  try {
    git(ctx, source, ['worktree', 'add', '--detach', root, sourceIdentity.head], 'worktree_add_failed');
    const { linked, busy } = verifyRegistration(ctx, paths, sourceIdentity);
    requireCheck(!busy && digest(identify(ctx, source)) === digest(sourceIdentity), 'worktree_source_changed');
    const base = inventory(ctx, root);
    requireCheck(base.records.every(([, file, stage]) => file && stage), 'worktree_incomplete_checkout');
    // Bind existing parent directories independently of file content. A new
    // directory containing byte-identical copies is still a different target.
    const required = [...ctx.contract.writeScopes, ...ctx.contract.readOnlyScopes, ...ctx.contract.contextFiles];
    const parents = new Map();
    for (const [path] of base.records) {
      if (!matchWriteScope(path, required)) continue;
      for (let dir = dirname(path); dir !== '.' && !parents.has(dir); dir = dirname(dir)) {
        parents.set(dir, directoryId(join(source, dir)));
      }
    }
    const binding = { ...owner, linked, base: base.records, sourceParents: [...parents] };
    atomicWriteJsonSync(metadata, binding);
    return { root, fingerprint: base.fingerprint, baseCommit: sourceIdentity.head, outsideDirty,
      bindingDigest: digest(binding) };
  } catch (error) {
    // A partial checkout is evidence, not permission to remove an arbitrary directory.
    if (!stat(root) && !registration(ctx, source, root)) releaseOwner(ctx, token);
    throw error;
  }
}

export function inspectWorktree(ctx, { afterRun = false, resume = false } = {}) {
  const paths = layout(ctx);
  const { source, root, metadata } = paths;
  const owner = worktreeOwner(ctx.dataDir, ctx.wsHash);
  const saved = readJsonSafe(metadata).value;
  requireCheck(owner?.runId === ctx.runId && owner.token === saved?.token
    && saved.contractDigest === digest(ctx.contract) && owner.contractDigest === saved.contractDigest,
  'worktree_owner_mismatch');
  const identity = identify(ctx, source);
  requireCheck(digest(identity) === digest(owner.sourceIdentity), 'worktree_source_changed');
  requireCheck(ctx.state.baseCommit === identity.head && (!ctx.state.bindingDigest
    || ctx.state.bindingDigest === digest(saved)), 'worktree_binding_mismatch');
  if (resume) checkSource(ctx, source, identity);
  const { linked, busy } = verifyRegistration(ctx, paths, identity);
  requireCheck(digest(linked) === digest(saved.linked), 'worktree_identity_mismatch');
  const scan = inventory(ctx, root);
  const changes = delta(saved.base, scan.records);
  if (!afterRun) {
    requireCheck(scan.fingerprint === ctx.state.worktreeFingerprint, 'worktree_unexpected_changes');
  }
  if (resume) requireCheck(!busy, 'worktree_busy');
  return { root, busy, changes, records: scan.records, fingerprint: scan.fingerprint, token: owner.token, base: saved.base };
}

// The detached tree may already have been retired when undoing an approved run.
// Re-derive source identity and index from the immutable dispatch binding.
export function inspectSource(ctx, appliedPaths) {
  const { source, metadata } = layout(ctx);
  const saved = readJsonSafe(metadata).value;
  const identity = identify(ctx, source);
  requireCheck(ctx.state.bindingDigest && ctx.state.bindingDigest === digest(saved)
    && saved.contractDigest === digest(ctx.contract) && identity.head === ctx.state.baseCommit
    && digest(identity) === digest(saved.sourceIdentity), 'worktree_source_changed');
  const owner = worktreeOwner(ctx.dataDir, ctx.wsHash);
  requireCheck(ctx.state.cleanupStatus === 'cleaned' ? !owner : owner?.token === saved.token, 'worktree_owner_mismatch');
  for (const [rel, id] of saved.sourceParents) {
    requireCheck(digest(directoryId(join(source, rel))) === digest(id), 'worktree_parent_changed');
  }
  const { index } = checkSource(ctx, source, identity, appliedPaths);
  const required = [...ctx.contract.writeScopes, ...ctx.contract.readOnlyScopes, ...ctx.contract.contextFiles];
  const inputs = new Map();
  for (const [path, file, stage] of saved.base) {
    if (!matchWriteScope(path, required)) continue;
    requireCheck(stage === index.get(path), 'worktree_source_index_changed');
    inputs.set(path, file);
  }
  for (const path of index.keys()) {
    requireCheck(inputs.has(path) || !matchWriteScope(path, required), 'worktree_source_index_changed');
  }
  return inputs;
}

export function checkStagedFile(ctx, scan, change, baseMode, stage) {
  if (!change.staged) return;
  if (!change.after) {
    requireCheck(change.before && !stage, 'worktree_ambiguous_stage');
    return;
  }
  requireCheck(stage && (!baseMode || stage.startsWith(baseMode + ':')), 'worktree_ambiguous_stage');
  const oid = git(ctx, scan.root, ['hash-object', '--', change.path]);
  requireCheck(stage.endsWith(':' + oid), 'worktree_ambiguous_stage');
}

export function roundChanges(before, after) {
  return delta(before.records, after.records);
}

export function recordWorktreeRound(ctx, round, scan) {
  atomicWriteJsonSync(join(ctx.runDir, 'round-' + round + '-worktree.json'), {
    baseCommit: ctx.state.baseCommit, fingerprint: scan.fingerprint, changes: scan.changes,
  });
  ctx.state.worktreeFingerprint = scan.fingerprint;
}

export function removeWorktree(ctx) {
  const { state } = ctx;
  requireCheck(['APPROVED', 'ROLLED_BACK'].includes(state.state), 'worktree_not_terminal');
  if (state.cleanupStatus === 'cleaned') return;
  const scan = inspectWorktree(ctx);
  requireCheck(!scan.busy, 'worktree_busy');
  const source = ctx.contract.workspace;
  // Git owns removal. A single force permits ONLY the run's verified dirty
  // output; a Git-locked checkout still cannot be removed.
  git(ctx, source, ['worktree', 'remove', '--force', scan.root], 'worktree_remove_failed');
  requireCheck(!stat(scan.root) && !registration(ctx, source, scan.root), 'worktree_cleanup_incomplete');
  releaseOwner(ctx, scan.token);
}
