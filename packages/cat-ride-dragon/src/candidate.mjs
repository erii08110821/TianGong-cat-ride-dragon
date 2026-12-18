// Freeze the physical net delta, including ignored additions. Never derive the
// review set from a default git diff (it misses staged and untracked files).
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SNAPSHOT_LIMITS, isProtectedWritePath } from './constants.mjs';
import { matchWriteScope } from './contract.mjs';
import { validatePatchPaths } from './patch.mjs';
import { isPathInside, sha256Buffer } from './path-utils.mjs';
import { getBaselineDir, readRoundBaseline } from './store.mjs';
import { checkStagedFile, checkoutGitEnv, digest, requireCheck, validatePath } from './worktree.mjs';

export const mode = fingerprint => Number(fingerprint?.split(':')[0] || 0);
const gitMode = fingerprint => (mode(fingerprint) & 0o111) ? '100755' : '100644';

export function readRegular(file, limit = SNAPSHOT_LIMITS.maxFileBytes) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { fingerprint: null };
  requireCheck(stat.isFile() && stat.nlink === 1 && relative(realpathSync(file), file) === ''
    && !(stat.mode & 0o7000), 'worktree_unsafe_file');
  requireCheck(stat.size <= Math.min(limit, SNAPSHOT_LIMITS.maxFileBytes), 'worktree_file_too_large');
  const bytes = readFileSync(file);
  requireCheck(bytes.length === stat.size, 'worktree_file_changed');
  return { bytes, fingerprint: stat.mode + ':' + sha256Buffer(bytes) };
}

export function validateTarget(ctx, path) {
  validatePath(path, ctx.globs);
  requireCheck(!isProtectedWritePath(path) && matchWriteScope(path, ctx.contract.writeScopes)
    && !matchWriteScope(path, ctx.contract.readOnlyScopes)
    && !path.split('/').some(p => /[. ]$|[<>"|?*\x7f]/.test(p)
      || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)), 'worktree_unsafe_target');
}

function textFile(ctx, file, expected, backup = false) {
  if (!expected) return null;
  const { bytes, fingerprint } = readRegular(file, ctx.limits.maxFileBytes);
  requireCheck(bytes && (backup ? sha256Buffer(bytes) === expected.split(':')[1] : fingerprint === expected),
    'worktree_file_changed');
  requireCheck(!bytes.includes(0) && Buffer.from(bytes.toString('utf8')).equals(bytes), 'worktree_binary');
  return bytes;
}

// Only take the hunks, never Git's synthetic headers containing private paths.
// Additions and deletions are single hunks, including the final newline marker.
function hunks(ctx, oldFile, newFile, before, after) {
  if (before && after) {
    const result = spawnSync(ctx.gitBin, ['diff', '--no-index', '--no-color', '--no-ext-diff',
      '--no-textconv', '--text', '--', oldFile, newFile], {
      cwd: ctx.runDir, env: checkoutGitEnv(), windowsHide: true, timeout: 30000,
      encoding: 'utf8', maxBuffer: 4 * SNAPSHOT_LIMITS.maxFileBytes,
    });
    const start = result.stdout?.indexOf('\n@@ ') ?? -1;
    requireCheck(result.status === 1 && start >= 0, 'worktree_diff_failed');
    return result.stdout.slice(start + 1);
  }
  const bytes = before || after;
  if (!bytes.length) return '';
  const lines = bytes.toString('utf8').split('\n');
  if (!lines.at(-1)) lines.pop();
  const marker = bytes.at(-1) === 10 ? '' : '\\ No newline at end of file\n';
  const prefix = before ? '-' : '+';
  const range = before ? '-1,' + lines.length + ' +0,0' : '-0,0 +1,' + lines.length;
  return '@@ ' + range + ' @@\n' + prefix + lines.join('\n' + prefix) + '\n' + marker;
}

export function candidateId(ctx, changes) {
  const { runId, state, contract } = ctx;
  return digest({ runId, round: state.currentRound, baseCommit: state.baseCommit,
    contractDigest: digest(contract), fingerprint: state.worktreeFingerprint, changes });
}

export function buildCandidate(ctx, scan) {
  const { contract, state, policy, runDir, wsHash, runId, dataDir } = ctx;
  const { changes } = scan;
  requireCheck(!scan.busy && state.bindingDigest && scan.fingerprint === state.worktreeFingerprint,
    'worktree_reconciliation_required');
  requireCheck(changes.length > 0, 'worktree_no_changes');
  requireCheck(changes.length <= (contract.maxDiffFiles ?? policy.maxDiffFiles), 'worktree_diff_limit');
  const baseline = readRoundBaseline(runDir, 1);
  const dir = getBaselineDir(dataDir, wsHash, runId, 1);
  const stages = new Map(scan.records.map(([path, , stage]) => [path, stage]));
  const baseModes = new Map(scan.base.map(([path, , stage]) => [path, stage.split(':')[0]]));
  const stats = { filesChanged: changes.length, added: 0, deleted: 0, modified: 0, insertions: 0, deletions: 0, totalLines: 0 };
  const seen = new Set();
  let patch = '';
  let bytes = 0;
  for (const change of changes) {
    const { path, before, after } = change;
    validateTarget(ctx, path);
    const key = path.normalize('NFC').toLowerCase();
    requireCheck(!seen.has(key), 'worktree_target_collision');
    seen.add(key);
    checkStagedFile(ctx, scan, change, baseModes.get(path), stages.get(path));
    requireCheck(before !== after && (!before || !after || mode(before) === mode(after)),
      'worktree_unsupported_mode');
    if ((!before || process.platform !== 'win32') && stages.get(path) && after) {
      requireCheck(stages.get(path).startsWith(gitMode(after) + ':'), 'worktree_unsupported_mode');
    }
    const ref = baseline?.scopedFiles?.[path]?.backupRel;
    const oldFile = before && ref ? join(dir, ref) : null;
    if (before) requireCheck(oldFile && isPathInside(oldFile, join(dir, 'files')), 'worktree_baseline_missing');
    const newFile = join(scan.root, path);
    const a = textFile(ctx, oldFile, before, true);
    const b = textFile(ctx, newFile, after);
    bytes += Math.max(a?.length || 0, b?.length || 0);
    requireCheck(bytes <= Math.min(SNAPSHOT_LIMITS.maxTotalBytes, ctx.limits.maxTotalBytes), 'worktree_diff_limit');
    const body = hunks(ctx, oldFile, newFile, a, b);
    stats[change.changeType]++;
    stats.insertions += (body.match(/^\+/gm) || []).length;
    stats.deletions += (body.match(/^-/gm) || []).length;
    stats.totalLines = stats.insertions + stats.deletions;
    requireCheck(stats.totalLines <= (contract.maxDiffLines ?? policy.maxDiffLines), 'worktree_diff_limit');
    patch += 'diff --git a/' + path + ' b/' + path + '\n';
    if (!before) patch += 'new file mode ' + gitMode(after) + '\n';
    if (!after) patch += 'deleted file mode ' + gitMode(before) + '\n';
    if (body) patch += '--- ' + (before ? 'a/' + path : '/dev/null') + '\n+++ '
      + (after ? 'b/' + path : '/dev/null') + '\n' + body;
  }
  const validated = validatePatchPaths(patch, { workspace: scan.root,
    writeScopes: contract.writeScopes, extraDenyReadGlobs: ctx.globs });
  requireCheck(validated.ok && digest(validated.files) === digest(changes.map(c => c.path)), 'worktree_invalid_patch');
  return { changes, patch, candidateDigest: candidateId(ctx, changes), diffStat: stats,
    patchSha256: sha256Buffer(Buffer.from(patch)), patchFile: 'round-' + state.currentRound + '-candidate.patch' };
}

export function checkPatch(ctx, candidate) {
  const { workspace, writeScopes } = ctx.contract;
  const paths = validatePatchPaths(candidate.patch, { workspace, writeScopes, extraDenyReadGlobs: ctx.globs });
  requireCheck(paths.ok && digest(paths.files) === digest(candidate.changes.map(c => c.path)), 'worktree_invalid_patch');
  // No fuzzy fallback, index updates or EOL conversion on writeback.
  const result = spawnSync(ctx.gitBin, ['apply', '-p1', '--check', '--whitespace=nowarn', '-'], {
    cwd: workspace, env: checkoutGitEnv(), input: candidate.patch, windowsHide: true, timeout: 30000,
  });
  requireCheck(result.status === 0, 'worktree_patch_conflict');
}
