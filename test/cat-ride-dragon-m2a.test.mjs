import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareReplay, exportSteps, git, replay } from './helpers/m2-replay.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { findDragonWriteLock } from '../src/modules/cat-ride-dragon/bridge.mjs';
import { acquireLock, readLock, releaseLock } from '../packages/cat-ride-dragon/src/lock.mjs';
import { validateTaskContract } from '../packages/cat-ride-dragon/src/index.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-猫猫 M2-A '));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.ok(!existsSync(root));
  });
  const source = join(root, '源工程 Git');
  const dataDir = join(root, '临时数据');
  mkdirSync(source);
  mkdirSync(dataDir);
  git(source, 'init', '-q', '-b', 'main');
  const wsHash = workspaceHash(source);
  const tree = join(dataDir, 'dragon-worktrees', wsHash, '隔离 run-1');
  return { source, tree, dataDir, wsHash };
}

test('M2-A binary replay includes only committed changes and rejects tampering or reordered commits', t => {
  const { source, dataDir } = fixture(t);
  const commit = message => {
    git(source, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '-qm', message);
    return git(source, 'rev-parse', 'HEAD');
  };
  writeFileSync(join(source, '.gitignore'), 'ignored.fixture\n');
  git(source, 'add', '.gitignore');
  const base = commit('base');
  const binary = '历史 记录.bin';
  writeFileSync(join(source, binary), Buffer.from([0, 1, 255]));
  git(source, 'add', binary);
  const first = commit('add');
  writeFileSync(join(source, binary), Buffer.from([0, 255, 2, 3]));
  git(source, 'add', binary);
  const second = commit('modify');
  writeFileSync(join(source, 'ignored.fixture'), 'local-only');
  writeFileSync(join(source, binary), 'dirty');
  git(source, 'add', binary);
  const index = git(source, 'write-tree');
  assert.throws(() => exportSteps(source, dataDir, base, [second, first]), assert.AssertionError);
  const steps = exportSteps(source, dataDir, base, [first, second]);
  const patch = join(dataDir, steps[0].file);
  assert.match(readFileSync(patch, 'utf8'), /GIT binary patch/);
  const result = replay(source, base, dataDir, steps);
  assert.deepEqual(result.trees, steps.map(s => s.tree));
  writeFileSync(patch, 'corrupt');
  assert.throws(() => replay(source, base, dataDir, steps), assert.AssertionError);
  assert.equal(git(source, 'write-tree'), index);
  assert.equal(readFileSync(join(source, binary), 'utf8'), 'dirty');
  assert.equal(readFileSync(join(source, 'ignored.fixture'), 'utf8'), 'local-only');
});

test('M2-A detached worktree: Chinese path, source lock, Git pointer, independent index and cleanup', t => {
  const { source, tree, dataDir, wsHash } = fixture(t);
  const file = '文件 A.txt';
  writeFileSync(join(source, file), 'base\n');
  writeFileSync(join(source, '.gitignore'), 'ignored.fixture\n.tiangong/\n');
  git(source, 'add', '--', file, '.gitignore');
  git(source, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '-qm', 'base');
  const head = git(source, 'rev-parse', 'HEAD');
  writeFileSync(join(source, file), 'staged\n');
  git(source, 'add', '--', file);
  writeFileSync(join(source, file), 'unstaged\n');
  writeFileSync(join(source, 'ignored.fixture'), 'private fixture');
  writeFileSync(join(source, 'untracked.fixture'), 'keep');
  const snapshot = () => [
    git(source, 'symbolic-ref', 'HEAD'), git(source, 'rev-parse', 'HEAD'), git(source, 'write-tree'),
    git(source, 'status', '--porcelain=v1', '-z'), git(source, 'worktree', 'list', '--porcelain', '-z'),
    ...[file, 'untracked.fixture', 'ignored.fixture'].map(name => readFileSync(join(source, name), 'utf8')),
  ];
  const before = snapshot();
  const lockOpts = { dataDir, wsHash, runId: 'run-1', runnerStartTime: null };
  const lock = acquireLock(lockOpts);
  assert.ok(lock.ok);
  try {
    git(source, 'worktree', 'add', '--detach', tree, head);
    const pointer = join(tree, '.git');
    assert.ok(statSync(pointer).isFile());
    const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
    assert.equal(realpathSync(resolve(tree, readFileSync(pointer, 'utf8').trim().replace(/^gitdir: /, ''))), realpathSync(gitDir));
    assert.equal(realpathSync(git(tree, 'rev-parse', '--git-common-dir')), realpathSync(join(source, '.git')));
    assert.equal(realpathSync(git(tree, 'rev-parse', '--show-toplevel')), realpathSync(tree));
    assert.equal(git(tree, 'rev-parse', 'HEAD'), head);
    assert.equal(git(tree, 'branch', '--show-current'), '');
    assert.equal(workspaceHash(tree), wsHash);
    assert.notEqual(workspaceHash(tree, { collapseWorktree: false }), wsHash);
    if (process.platform === 'win32') {
      assert.equal(workspaceHash(tree.toUpperCase()), wsHash);
      assert.equal(workspaceHash(source.toLowerCase()), wsHash);
    }
    assert.equal(readFileSync(join(tree, file), 'utf8'), 'base\n');
    assert.ok(!existsSync(join(tree, 'ignored.fixture')));
    assert.ok(!existsSync(join(tree, 'untracked.fixture')));
    const second = acquireLock({ ...lockOpts, wsHash: workspaceHash(tree), runId: 'run-2' });
    assert.equal(second.ok, false);
    assert.equal(second.activeLock.runId, 'run-1');
    releaseLock(lock.lockPath, { runId: 'run-2' });
    assert.equal(readLock(lock.lockPath).runId, 'run-1');

    // The source blueprint is not checked into the linked checkout.
    const sub = join(tree, '子目录');
    mkdirSync(sub);
    mkdirSync(join(source, '.tiangong'));
    const bp = join(source, '.tiangong', 'swarm-blueprint.json');
    for (const [status, locked] of [['draft', false], ['executing', true], ['completed', false], ['abandoned', false]]) {
      writeFileSync(bp, JSON.stringify({
        version: 3, id: 'linked-bp', kind: 'engineering', status,
        activeConversationId: 'current', runtime: { coordinatorWriteLocked: true },
      }));
      const found = findDragonWriteLock({ dataDir, workspaces: [sub], conversationIds: ['unrelated'] });
      assert.equal(Boolean(found), locked, status);
    }

    git(source, 'worktree', 'lock', '--reason', 'fixture', tree);
    assert.throws(() => git(source, 'worktree', 'remove', tree), { status: 128 });
    assert.ok(existsSync(pointer));
    git(source, 'worktree', 'unlock', tree);
    writeFileSync(join(tree, file), 'only in detached checkout\n');
    git(tree, 'add', '--', file);
    assert.notEqual(git(tree, 'write-tree'), before[2]);
    assert.throws(() => git(source, 'worktree', 'remove', tree), { status: 128 });
    assert.equal(readFileSync(join(source, file), 'utf8'), 'unstaged\n');
    git(tree, 'restore', '--source=HEAD', '--staged', '--worktree', '--', file);
    git(source, 'worktree', 'remove', tree);
    assert.ok(!existsSync(tree));
    assert.ok(!existsSync(gitDir));
  } finally {
    releaseLock(lock.lockPath, { runId: lockOpts.runId });
  }
  assert.ok(!existsSync(lock.lockPath));
  assert.deepEqual(snapshot(), before);
});

test('M2-A unavailable worktree: unborn HEAD, occupied target and supplied execution root never fall back in-place', t => {
  const { source, tree } = fixture(t);
  const before = git(source, 'worktree', 'list', '--porcelain');
  assert.throws(() => git(source, 'worktree', 'add', '--detach', tree, 'HEAD'), /HEAD/);
  assert.ok(!existsSync(tree));
  assert.equal(git(source, 'worktree', 'list', '--porcelain'), before);
  git(source, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  const registry = git(source, 'worktree', 'list', '--porcelain');
  mkdirSync(tree, { recursive: true });
  const keep = join(tree, 'keep.fixture');
  writeFileSync(keep, 'untouched');
  assert.throws(() => git(source, 'worktree', 'add', '--detach', tree, 'HEAD'), { status: 128 });
  assert.equal(readFileSync(keep, 'utf8'), 'untouched');
  assert.equal(git(source, 'worktree', 'list', '--porcelain'), registry);
  const result = validateTaskContract({
    contractVersion: 1, runId: 'run-m2-a', workspace: source, workspaceMode: 'worktree',
    goal: 'exercise isolation', writeScopes: ['src/**'], executionRoot: source,
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.field === 'executionRoot' && e.message));
  assert.equal(git(source, 'status', '--porcelain'), '');
});

test('M2-A history: pin order, count, target and complete trees including executable bits', t => {
  const { source } = fixture(t);
  writeFileSync(join(source, 'task.sh'), 'exit 0\n');
  git(source, 'add', 'task.sh');
  const plain = git(source, 'write-tree');
  git(source, 'update-index', '--chmod=+x', 'task.sh');
  const executable = git(source, 'write-tree');
  assert.notEqual(plain, executable);
  const steps = [{ commit: 'one', tree: plain }, { commit: 'two', tree: executable }];
  const pinned = steps.map(s => [s.commit, s.tree]);
  const target = steps.map(s => ({ ...s, commit: 'fork-' + s.commit }));
  assert.equal(compareReplay(steps, target, pinned)[1].target, 'fork-two');
  assert.throws(() => compareReplay(steps, target.slice(1), pinned), /missing/);
  assert.throws(() => compareReplay(steps, target.toReversed(), pinned), /mode/);
  assert.throws(() => compareReplay(steps.toReversed(), target.toReversed(), pinned), /order/);
});
