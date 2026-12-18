import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { git } from './m2-replay.mjs';
import { createDefaultDeps, dispatchRun, getRunStatus, setWorkspaceTrust } from '../../packages/cat-ride-dragon/src/index.mjs';
import { getLockPath } from '../../packages/cat-ride-dragon/src/lock.mjs';
import { getRunDir } from '../../packages/cat-ride-dragon/src/store.mjs';

export const verdict = { decision: 'revise', findings: [{
  severity: 'major', file: 'src/code.txt', line: 1, trigger: 'edit', impact: 'incorrect result', requiredFix: 'revise',
}] };
export const commit = (source, message) => git(source, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '-qm', message);
export const text = path => readFileSync(path, 'utf8');
export const success = () => ({ exitCode: 0, parsedEvents: { threadId: '11111111-2222-4333-8444-555555555555', turnCompleted: true } });

export function fixture(t, { init = true, head = true, gate = 'G1', workspaceKey } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-' + gate + ' 中文 '));
  const workspace = join(root, 'Source 源仓');
  const dataDir = join(root, '私有数据');
  const codexHome = join(root, 'simulated-home');
  const runId = 'run-' + gate.toLowerCase();
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(dataDir);
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
  const calls = [];
  const policy = { enabled: true, codexPath: join(root, 'fake.mjs') };
  const adapter = { exec: async opts => { calls.push(opts.workspace); return success(); } };
  const deps = createDefaultDeps({
    ...(workspaceKey ? { workspaceKey } : {}),
    codexHome, gitBin: 'git', adapter, getProcessStartTime: () => null,
    resolveEffectivePolicy: async ({ workspace: path }) => {
      assert.equal(relative(workspace, path), '');
      return { globalEnabled: true, catRideDragon: policy };
    },
  });
  const wsHash = deps.workspaceKey(workspace);
  const tree = join(dataDir, 'dragon-worktrees', wsHash, runId);
  const runDir = getRunDir(dataDir, wsHash, runId);
  const lock = getLockPath(dataDir, wsHash);
  const owner = join(dataDir, 'dragon-runs', wsHash, 'worktree-owner.json');
  const sourceFile = join(workspace, 'src', 'code.txt');
  const isolatedFile = join(tree, 'src', 'code.txt');
  const run = { dataDir, runId };
  const contract = { workspace, workspaceMode: 'worktree', goal: 'edit', writeScopes: ['src/**'], runId, conversationId: gate.toLowerCase() };
  const dispatch = patch => dispatchRun({ dataDir, contract: { ...contract, ...patch } }, deps);
  const status = () => getRunStatus(run, deps).run;
  const clean = () => {
    assert.equal(existsSync(tree), false);
    assert.equal(existsSync(owner), false);
    assert.equal(existsSync(lock), false);
    assert.equal(git(workspace, 'worktree', 'list', '--porcelain').split('worktree ').length, 2);
  };
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    assert.ok(!existsSync(root));
    t.diagnostic(gate + ' fixture removed');
  });
  if (init) git(workspace, 'init', '-q', '-b', 'main');
  if (init && head) {
    writeFileSync(sourceFile, 'base\n');
    writeFileSync(join(workspace, 'outside.txt'), 'clean\n');
    writeFileSync(join(workspace, '.gitignore'), 'ignored.fixture\n');
    git(workspace, 'add', 'src', 'outside.txt', '.gitignore');
    commit(workspace, 'base');
  }
  setWorkspaceTrust({ dataDir, workspace }, deps);
  return { root, workspace, dataDir, codexHome, tree, sourceFile, isolatedFile, lock, owner, calls, contract,
    wsHash, runDir, run, policy, deps, dispatch, status, clean };
}
