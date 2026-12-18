// Local-only verification of the M1 ZIP history and an optional, already fetched public fork.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ZIP = '7596e764ab86bdbd0112a8899542698dc6969520';
const FORK = '05cba78bdd0aca128de8af00f100f569b769ed3f';
const BASE_TREE = '84a4694d99e75bc9614341e709b88e492fbd1f54';
const recorded = [
  ['db2c2df52f5670645e0195c867911687848b512a', '8115d0fd5b47a9486618357b598c183f555aea1c'],
  ['d63d70124b93f58ef6671b27ff385b637b35c777', '720c950476cba05dc4e0b50f7025ce74cb165f5a'],
  ['f38e0228390c2ff19fdea19f41a972239c049651', 'c297a66b58f3ff73f657081d0084ca4c680cccf3'],
  ['103cf7cb7f99927d8e69492b148d66ba568c936b', 'f957267e4dc38835b51c59c4ea7333416ec32ec7'],
  ['b769d7414a089f2f2dadca1cf6005829ba2c7ac7', '299c4b1c2955e79d03fd36e83c80b01c4ba5f592'],
  ['a0dd78b95644d93d72d7e851d3840f85a4a4662b', 'e261f2785a7c37759266450f5f57ef91989f8739'],
  ['12837cce427f12e52f3f07cec91549b81b7ee411', '8b991bbc59b5da1b2c937abf28567c8f7f8a852b'],
  ['c740d09f891d4d6472491bf179ae3c987dff0398', 'bedbdde3eb8479bbdcc807869b4ff430bfc8b985'],
  ['436f05da70339db643cf156577ae28dae42fe547', 'dde24a6fbab6ee12420af28fd9c24fec27b677cf'],
  ['1b5ae8eb49de9368e9a99b059c9bb649b811d85a', 'e4e50cab7fa7142b99d0c55f4fdbb6e7065bd8ee'],
];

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

// A real checkout imports the ZIP branch locally as zip-source. Never push it.
// Commit messages alone (including cherry-pick trailers) are not evidence.
export function compareReplay(source, target, pinned = recorded) {
  assert.ok(source.length >= pinned.length && source.length === target.length, 'missing or extra commits');
  return source.map(({ commit, tree }, index) => {
    if (pinned[index]) assert.deepEqual([commit, tree], pinned[index], 'unexpected source order at ' + index);
    const other = target[index];
    assert.equal(other.tree, tree, 'blob or mode difference at ' + commit);
    return { source: commit, target: other.commit, tree };
  });
}

function chain(root, start, end) {
  const lines = git(root, 'log', '--reverse', '--format=%H %T %P', start + '..' + end).split('\n');
  let parent = start;
  return lines.map(line => {
    const [commit, tree, ...parents] = line.split(' ');
    assert.deepEqual(parents, [parent], 'omitted, reordered or merged step ' + commit);
    parent = commit;
    return { commit, tree };
  });
}

export function verifiedHistory(root) {
  const head = git(root, 'rev-parse', 'HEAD');
  const zip = git(root, 'rev-list', '--max-parents=0', head) === ZIP;
  const start = zip ? ZIP : FORK;
  const sourceTip = zip ? head : git(root, 'rev-parse', 'refs/heads/zip-source');
  assert.equal(git(root, 'rev-parse', ZIP + '^{tree}'), BASE_TREE, 'unexpected ZIP tree');
  if (!zip) {
    const diff = git(root, 'diff', '--raw', '--no-abbrev', ZIP, FORK);
    assert.equal(diff, '', 'Review upstream blob and mode differences:\n' + diff);
    const main = git(root, 'rev-parse', 'refs/remotes/origin/main');
    assert.equal(main, FORK, 'Fork main moved:\n' + git(root, 'diff', '--name-status', FORK, main));
  }
  const source = chain(root, ZIP, sourceTip);
  const target = zip ? source : chain(root, FORK, head);
  const steps = compareReplay(source, target);
  return { start, head, sourceTip, baseTree: BASE_TREE, m1: steps[2].target, steps };
}

export function verifyM1Replay(root, output, forkPath) {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(resolve(output, 'm1-'));
  const history = verifiedHistory(root);
  const { baseTree, start, m1 } = history;
  const steps = exportSteps(root, dir, start, history.steps.slice(0, 3).map(s => s.target));
  const summary = join(dir, '7596e76..f38e022.txt');
  git(root, 'diff', '--name-status', '--no-renames', '--output=' + summary, start, m1);
  const changes = readFileSync(summary, 'utf8');
  assert.equal(changes.trimEnd().split('\n').length, 69);
  assert.equal(changes.match(/^A\t/gm)?.length, 27);
  assert.equal(changes.match(/^M\t/gm)?.length, 42);
  const manifest = { baseTree, history, steps, summarySha256: sha256(changes), local: replay(root, start, dir, steps) };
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
