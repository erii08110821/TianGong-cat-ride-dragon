// Local-only verification of the M1 ZIP history and an optional, already fetched public fork.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ZIP = '7596e764ab86bdbd0112a8899542698dc6969520';
const FORK = '05cba78bdd0aca128de8af00f100f569b769ed3f';
const M1 = [
  'db2c2df52f5670645e0195c867911687848b512a',
  'd63d70124b93f58ef6671b27ff385b637b35c777',
  'f38e0228390c2ff19fdea19f41a972239c049651',
];

export const M2_BASE = M1.at(-1);

export function git(cwd, ...args) {
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + devNull, ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', GIT_NO_REPLACE_OBJECTS: '1',
    },
  }).trimEnd();
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function replay(source, base, dir, steps) {
  const copy = mkdtempSync(join(tmpdir(), 'tg-m2-replay-'));
  const trees = [];
  try {
    git(copy, 'init', '-q');
    git(copy, 'fetch', '--no-tags', '--no-recurse-submodules', source, base);
    git(copy, 'checkout', '-q', '--detach', base);
    for (const step of steps) {
      const patch = join(dir, step.file);
      assert.equal(sha256(readFileSync(patch)), step.sha256);
      git(copy, 'apply', '--index', '--check', patch);
      git(copy, 'apply', '--index', patch);
      const tree = git(copy, 'write-tree');
      assert.equal(tree, step.tree, 'Tree mismatch replaying ' + step.commit);
      trees.push(tree);
    }
    assert.equal(git(copy, 'diff', '--name-only'), '');
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
    assert.ok(!existsSync(copy));
  }
  return { base, trees, cleaned: true };
}

export function exportSteps(root, dir, base, commits) {
  return commits.map((commit, index) => {
    const parent = commits[index - 1] || base;
    assert.equal(git(root, 'show', '-s', '--format=%P', commit), parent);
    const file = '0' + (index + 1) + '-' + commit.slice(0, 7) + '.patch';
    const patch = join(dir, file);
    git(root, 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--output=' + patch, parent, commit);
    return { commit, parent, tree: git(root, 'rev-parse', commit + '^{tree}'), file, sha256: sha256(readFileSync(patch)) };
  });
}

export function verifyM1Replay(root, output, forkPath) {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(resolve(output, 'm1-'));
  const baseTree = git(root, 'rev-parse', ZIP + '^{tree}');
  const steps = exportSteps(root, dir, ZIP, M1);
  const summary = join(dir, '7596e76..f38e022.txt');
  git(root, 'diff', '--name-status', '--no-renames', '--output=' + summary, ZIP, M1.at(-1));
  const changes = readFileSync(summary, 'utf8');
  assert.equal(changes.trimEnd().split('\n').length, 69);
  assert.equal(changes.match(/^A\t/gm)?.length, 27);
  assert.equal(changes.match(/^M\t/gm)?.length, 42);
  const manifest = { baseTree, steps, summarySha256: sha256(changes), local: replay(root, ZIP, dir, steps) };
  if (forkPath) {
    const fork = resolve(forkPath);
    assert.equal(git(fork, 'rev-parse', '05cba78^{commit}'), FORK);
    // Git trees include file modes. Never silently normalize a differing ZIP snapshot.
    assert.equal(git(fork, 'rev-parse', FORK + '^{tree}'), baseTree, 'Inspect baseline blob/mode differences before replay');
    const real = replay(fork, FORK, dir, steps);
    const tip = git(fork, 'rev-parse', 'refs/heads/main');
    git(fork, 'merge-base', '--is-ancestor', FORK, tip);
    const subsequent = git(fork, 'diff', '--name-status', FORK, tip);
    manifest.fork = { ...real, tip, subsequent };
    writeFileSync(join(dir, 'fork-changes.txt'), subsequent);
    assert.equal(tip, FORK, 'Fork main moved. Review intervening changes separately');
  }
  const json = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(dir, 'manifest.json'), json);
  return { dir, sha256: sha256(json), ...manifest };
}
