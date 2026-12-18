import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { git } from './helpers/m2-replay.mjs';
import {
  applyPatchRun, approveRun, auditRun, cancelRun, createDefaultDeps, dispatchRun, escalateRun,
  getRunStatus, resumeRun, rollbackRun, setWorkspaceTrust,
} from '../packages/cat-ride-dragon/src/index.mjs';
import { getLockPath } from '../packages/cat-ride-dragon/src/lock.mjs';
import { getRunDir, readRoundBaseline, readRunContract } from '../packages/cat-ride-dragon/src/store.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';

const verdict = { decision: 'revise', findings: [{
  severity: 'major', file: 'src/code.txt', line: 1, trigger: 'edit', impact: 'incorrect result', requiredFix: 'revise',
}] };
const commit = (source, message) => git(source, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '-qm', message);
const text = path => readFileSync(path, 'utf8');
const success = () => ({ exitCode: 0, parsedEvents: { threadId: '11111111-2222-4333-8444-555555555555', turnCompleted: true } });

function fixture(t, { init = true, head = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-G1 中文 '));
  const workspace = join(root, 'Source 源仓');
  const dataDir = join(root, '私有数据');
  const codexHome = join(root, 'simulated-home');
  const runId = 'run-g1';
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(dataDir);
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
  const calls = [];
  const policy = { enabled: true, codexPath: join(root, 'fake.mjs') };
  const adapter = { exec: async opts => { calls.push(opts.workspace); return success(); } };
  const deps = createDefaultDeps({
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
  const contract = { workspace, workspaceMode: 'worktree', goal: 'edit', writeScopes: ['src/**'], runId, conversationId: 'g1' };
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
    t.diagnostic('G1 fixture removed');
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

test('G1 isolation: detached cwd, -C, verification, hygiene, resume and fresh share one checkout', async t => {
  const f = fixture(t);
  const { workspace, dataDir, tree, runDir, run, policy, deps } = f;
  const log = join(f.root, 'calls.jsonl');
  writeFileSync(policy.codexPath, [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "for await (const chunk of process.stdin) {}",
    "appendFileSync(" + JSON.stringify(log) + ", JSON.stringify({args,cwd:process.cwd()})+'\\n');",
    "appendFileSync('src/code.txt','new\\n');",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'11111111-2222-4333-8444-555555555555'}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'node --version',exit_code:0,status:'completed'}}));",
    "console.log(JSON.stringify({type:'turn.completed'}));",
    "writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({status:'completed',summary:'done'}));",
  ].join('\n'));
  deps.adapter = null;
  writeFileSync(join(workspace, 'outside.txt'), 'staged\n');
  git(workspace, 'add', 'outside.txt');
  writeFileSync(join(workspace, 'outside.txt'), 'unstaged\n');
  writeFileSync(join(workspace, 'ignored.fixture'), 'local only');
  writeFileSync(join(workspace, 'notes.txt'), 'untracked');
  const before = () => [git(workspace, 'rev-parse', 'HEAD'), git(workspace, 'symbolic-ref', 'HEAD'),
    readFileSync(join(workspace, '.git', 'index')), text(f.sourceFile), text(join(workspace, 'outside.txt'))];
  const original = before();
  const first = await f.dispatch({ verifyCommands: ['node --version'] });
  assert.equal(first.exitCode, 0, JSON.stringify(first));
  assert.ok(first.warnings[0].includes('Uncommitted'));
  assert.equal(first.state, 'IN_REVIEW');
  assert.equal(f.status().baseCommit, original[0]);
  assert.equal(git(tree, 'branch', '--show-current'), '');
  assert.equal(text(join(tree, 'outside.txt')), 'clean\n');
  for (const name of ['ignored.fixture', 'notes.txt']) assert.ok(!existsSync(join(tree, name)));
  const baseline = readRoundBaseline(runDir, 1);
  assert.equal(relative(tree, baseline.workspace), '');
  assert.equal(baseline.monitored['.git'].kind, 'file');
  assert.ok(!Object.hasOwn(baseline.monitored, '.git/config'));
  assert.ok(!Object.hasOwn(baseline.monitored, '.git/HEAD'));
  assert.equal(relative(workspace, readRunContract(runDir).workspace), '');
  assert.ok(!Object.hasOwn(readRunContract(runDir), 'executionRoot'));
  assert.ok(!text(join(dataDir, 'dragon-runs', 'index.json')).includes('dragon-worktrees'));
  deps.hygieneAudit = async ({ workspace: path, files }) => {
    assert.equal(relative(tree, path), '');
    assert.deepEqual(files, ['src/code.txt']);
    assert.equal((await cancelRun(run, deps)).reason, 'lifecycle_in_progress');
    return { ok: true };
  };
  const audit = await auditRun({ ...run, hygiene: true }, deps);
  assert.equal(audit.hygiene.ok, true);
  assert.equal(audit.commandReceipts[0].exitCode, 0);
  assert.equal((await approveRun({ ...run, verdict: { decision: 'approve' } }, deps)).exitCode, 4);
  assert.equal((await applyPatchRun(run, deps)).exitCode, 4);
  for (const fresh of [false, true]) {
    const next = await resumeRun({ ...run, verdict, fresh }, deps);
    assert.equal(next.exitCode, 0, JSON.stringify(next));
    assert.equal(next.usedFresh, fresh);
  }
  const calls = text(log).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.length, 3);
  for (const [i, call] of calls.entries()) {
    assert.equal(relative(tree, call.cwd), '');
    assert.equal(call.args.includes('resume'), i === 1);
    if (i !== 1) assert.equal(relative(tree, call.args[call.args.indexOf('-C') + 1]), '');
    assert.ok(!call.args.includes('--add-dir'));
  }
  assert.equal(text(f.isolatedFile), 'base\nnew\nnew\nnew\n');
  const rb = await rollbackRun(run, deps);
  assert.equal(rb.exitCode, 0, JSON.stringify(rb));
  assert.deepEqual(before(), original);
  f.clean();
});

test('G1 preflight: no Git, unborn HEAD, missing Git binary and nested targets refuse without fallback', async t => {
  for (const [opts, reason] of [[{ init: false }, 'worktree_not_git'], [{ head: false }, 'worktree_missing_head']]) {
    const f = fixture(t, opts);
    const res = await f.dispatch();
    assert.equal(res.exitCode, 4);
    assert.equal(res.reason, reason);
    assert.deepEqual(f.calls, []);
    assert.ok(!existsSync(f.tree) && !existsSync(f.lock) && !existsSync(f.owner));
  }
  const f = fixture(t);
  const child = join(f.workspace, 'src');
  setWorkspaceTrust({ dataDir: f.dataDir, workspace: child, trusted: true }, f.deps);
  const subDeps = { ...f.deps, resolveEffectivePolicy: async () => ({ catRideDragon: f.policy }) };
  const sub = await dispatchRun({ dataDir: f.dataDir, contract: { ...f.contract, workspace: child } }, subDeps);
  assert.equal(sub.reason, 'worktree_not_repository_root');
  const nested = join(f.workspace, 'data');
  setWorkspaceTrust({ dataDir: nested, workspace: f.workspace, trusted: true }, f.deps);
  assert.equal((await dispatchRun({ dataDir: nested, contract: f.contract }, f.deps)).reason, 'worktree_nested');
  f.deps.gitBin = join(f.root, 'missing-git');
  assert.equal((await f.dispatch()).exitCode, 4);
  assert.equal(f.calls.length, 0);
  f.clean();
});

test('G1 inputs: staged, unstaged, untracked, ignored, missing context and unresolved merge', async t => {
  const f = fixture(t);
  const dirty = async patch => {
    const result = await f.dispatch(patch);
    assert.equal(result.reason, 'worktree_dirty_inputs', JSON.stringify(result));
    assert.equal(result.exitCode, 4);
    assert.ok(!existsSync(f.lock) && !existsSync(f.tree));
  };
  assert.equal((await f.dispatch({ contextFiles: ['missing.txt'] })).reason, 'worktree_input_not_committed');
  writeFileSync(join(f.workspace, 'ignored.fixture'), 'ignored');
  await dirty({ contextFiles: ['ignored.fixture'] });
  const extra = join(f.workspace, 'src', 'new.txt');
  writeFileSync(extra, 'new');
  await dirty();
  unlinkSync(extra);
  writeFileSync(f.sourceFile, 'dirty\n');
  await dirty();
  git(f.workspace, 'add', 'src/code.txt');
  await dirty();
  writeFileSync(f.sourceFile, 'base\n');
  await dirty();
  writeFileSync(join(f.workspace, '.git', 'MERGE_HEAD'), git(f.workspace, 'rev-parse', 'HEAD') + '\n');
  assert.equal((await f.dispatch()).reason, 'worktree_source_busy');
  assert.equal(f.calls.length, 0);
  f.clean();
});

test('G1 checkout screening: synthetic denied names, tracked links, submodules and protected scopes', async t => {
  const f = fixture(t);
  assert.equal((await f.dispatch({ writeScopes: ['.tiangong/**'] })).exitCode, 2);
  assert.equal((await f.dispatch({ executionRoot: f.workspace })).exitCode, 2);
  f.policy.extraDenyReadGlobs = ['src/code.txt'];
  assert.equal((await f.dispatch()).reason, 'worktree_denied_path');
  f.policy.extraDenyReadGlobs = [];
  const blob = git(f.workspace, 'rev-parse', 'HEAD:src/code.txt');
  const head = git(f.workspace, 'rev-parse', 'HEAD');
  for (const [mode, oid, file, reason] of [
    ['100644', blob, 'credentials-fixture.json', 'worktree_denied_path'],
    ['120000', blob, 'link', 'worktree_unsafe_tree_entry'],
    ['160000', head, 'sub', 'worktree_unsafe_tree_entry'],
  ]) {
    git(f.workspace, 'update-index', '--add', '--cacheinfo', [mode, oid, file].join(','));
    commit(f.workspace, 'synthetic object');
    assert.equal((await f.dispatch()).reason, reason);
    git(f.workspace, 'update-index', '--force-remove', '--', file);
    commit(f.workspace, 'remove synthetic object');
  }
  assert.equal(f.calls.length, 0);
  f.clean();
});

test('G1 occupancy: concurrent dispatch, pending review, expired lock reconciliation, no automatic rerun', async t => {
  const f = fixture(t);
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  f.deps.adapter.exec = async () => {
    started();
    await new Promise(resolve => { finish = resolve; });
    return success();
  };
  const first = f.dispatch();
  await Promise.race([ready, first.then(result => assert.fail(JSON.stringify(result)))]);
  try {
    assert.equal((await f.dispatch({ runId: 'concurrent' })).reason, 'lock_conflict');
    assert.equal((await rollbackRun(f.run, f.deps)).reason, 'lock_conflict');
    assert.equal(escalateRun(f.run, f.deps).reason, 'lock_conflict');
  } finally { finish(); }
  assert.equal((await first).exitCode, 0);
  assert.equal((await f.dispatch({ runId: 'pending' })).reason, 'worktree_pending');
  assert.equal((await f.dispatch({ runId: 'other', workspaceMode: 'in-place' })).reason, 'worktree_pending');
  assert.equal((await auditRun({ ...f.run, cleanup: true }, f.deps)).exitCode, 4);
  writeFileSync(f.lock, JSON.stringify({ runId: f.run.runId, runnerPid: process.pid, expiresAt: 1 }));
  assert.equal((await f.dispatch({ runId: 'after-expiry' })).reason, 'worktree_pending');
  assert.equal(f.status().reason, 'stale_lock_recovered');
  assert.equal((await resumeRun({ ...f.run, verdict }, f.deps)).exitCode, 4);
  assert.ok(existsSync(f.tree) && existsSync(f.owner));
  assert.ok((await auditRun(f.run, f.deps)).ok);
  assert.ok((await rollbackRun(f.run, f.deps)).ok);
  assert.equal((await f.dispatch()).reason, 'run_already_exists');
  f.clean();
});

test('G1 checks: resume revalidates trust, policy, authorization, HEAD and physical worktree path', async t => {
  const f = fixture(t);
  f.policy.defaultWorkspaceMode = 'patch-only';
  assert.equal((await f.dispatch()).exitCode, 2);
  f.policy.defaultWorkspaceMode = 'in-place';
  const initial = await f.dispatch();
  assert.equal(initial.exitCode, 0, JSON.stringify(initial));
  const resume = async () => resumeRun({ ...f.run, verdict, fresh: true }, f.deps);
  const trust = trusted => setWorkspaceTrust({ dataDir: f.dataDir, workspace: f.workspace, revoke: !trusted }, f.deps);
  trust(false);
  assert.equal((await resume()).reason, 'workspace_untrusted');
  trust(true);
  f.policy.defaultWorkspaceMode = 'patch-only';
  assert.equal((await resume()).exitCode, 2);
  f.policy.defaultWorkspaceMode = 'in-place';
  f.deps.isCoordinatorWriteLocked = () => true;
  assert.equal((await resume()).reason, 'coordinator_write_locked');
  f.deps.isCoordinatorWriteLocked = () => false;
  const original = git(f.workspace, 'rev-parse', 'HEAD');
  git(f.workspace, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '--allow-empty', '-qm', 'advance');
  assert.equal((await resume()).reason, 'worktree_source_changed');
  git(f.workspace, 'switch', '--detach', original);
  const pointer = join(f.tree, '.git');
  const originalPointer = join(f.root, 'pointer.fixture');
  renameSync(pointer, originalPointer);
  writeFileSync(pointer, 'gitdir: ' + join(f.workspace, '.git') + '\n');
  assert.equal((await resume()).exitCode, 4);
  unlinkSync(pointer);
  renameSync(originalPointer, pointer);
  assert.equal(f.calls.length, 1);
  assert.equal(f.status().currentRound, 1);
  assert.ok((await rollbackRun(f.run, f.deps)).ok);
  f.clean();
});

test('G1 cancellation: child-first cancel preserves the isolated audit until explicit rollback', async t => {
  const f = fixture(t);
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  const killed = [];
  const child = 777001;
  f.deps.isProcessAlive = pid => pid === process.pid || pid === child;
  f.deps.killProcessTree = pid => { killed.push(pid); finish(); return true; };
  f.deps.adapter.exec = async opts => {
    opts.onSpawn(child);
    writeFileSync(f.isolatedFile, 'interrupted\n');
    started();
    await new Promise(resolve => { finish = resolve; });
    return { exitCode: 1 };
  };
  const active = f.dispatch();
  await Promise.race([ready, active.then(result => assert.fail(JSON.stringify(result)))]);
  const cancelled = await cancelRun({ ...f.run, graceMs: 5000 }, f.deps);
  assert.equal((await active).reason, 'cancelled');
  assert.equal(cancelled.graceful, true);
  assert.deepEqual(killed, [child]);
  assert.equal(f.status().state, 'FAILED');
  assert.equal(text(f.sourceFile), 'base\n');
  assert.deepEqual((await auditRun(f.run, f.deps)).changedFiles, ['src/code.txt']);
  assert.ok((await rollbackRun(f.run, f.deps)).ok);
  f.clean();
});

test('G1 failures: timeout, lost executor, missing verification and escalation retain evidence', async t => {
  for (const reason of ['timeout', 'spawn_error', 'verification_missing']) {
    const f = fixture(t);
    f.deps.adapter.exec = async () => {
      writeFileSync(f.isolatedFile, reason);
      if (reason === 'spawn_error') throw new Error('lost executor');
      return { ...success(), timedOut: reason === 'timeout' };
    };
    const result = await f.dispatch({ verifyCommands: ['node --version'] });
    assert.equal(result.reason, reason);
    assert.notEqual(result.exitCode, 0);
    assert.equal(text(f.sourceFile), 'base\n');
    assert.ok(existsSync(f.owner) && !existsSync(f.lock));
    assert.equal(text(f.isolatedFile), reason);
    assert.ok(existsSync(join(f.runDir, 'round-1-receipt.json')));
    if (reason === 'spawn_error') {
      assert.ok(escalateRun(f.run, f.deps).ok);
      assert.equal(f.status().cleanupReason, 'manual_disposition_required');
      assert.equal((await auditRun({ ...f.run, cleanup: true }, f.deps)).exitCode, 4);
      assert.equal((await rollbackRun(f.run, f.deps)).exitCode, 4);
      assert.equal(text(f.isolatedFile), reason);
      // This intentionally retained scene belongs to the enclosing throwaway repository.
      assert.equal(git(f.workspace, 'worktree', 'list', '--porcelain').split('worktree ').length, 3);
    } else {
      assert.ok((await rollbackRun(f.run, f.deps)).ok);
      f.clean();
    }
  }
});

test('G1 scope: single-round rollback only touches checkout and permits fresh revision', async t => {
  const f = fixture(t);
  f.deps.adapter.exec = async () => {
    writeFileSync(join(f.tree, 'outside.txt'), 'wrong\n');
    return success();
  };
  const result = await f.dispatch();
  assert.equal(result.state, 'SCOPE_VIOLATION');
  assert.equal(text(join(f.workspace, 'outside.txt')), 'clean\n');
  const rb = await rollbackRun({ ...f.run, round: 1 }, f.deps);
  assert.equal(rb.state, 'SCOPE_REVERTED', JSON.stringify(rb));
  assert.equal(text(join(f.tree, 'outside.txt')), 'clean\n');
  f.deps.adapter.exec = async () => success();
  const next = await resumeRun({ ...f.run, verdict, fresh: true }, f.deps);
  assert.equal(next.state, 'IN_REVIEW', JSON.stringify(next));
  assert.ok((await rollbackRun(f.run, f.deps)).ok);
  f.clean();
});

test('G1 deltas: staged-only, untracked and deleted paths survive inspection; cleanup refuses unknown files', async t => {
  const f = fixture(t);
  const file = join(f.tree, 'src', 'new.txt');
  f.deps.adapter.exec = async () => {
    writeFileSync(file, 'staged\n');
    git(f.tree, 'add', 'src/new.txt');
    // Index-only addition: the file is absent in both filesystem snapshots.
    unlinkSync(file);
    writeFileSync(join(f.tree, 'src', 'other.txt'), 'untracked\n');
    unlinkSync(f.isolatedFile);
    return success();
  };
  const result = await f.dispatch();
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.receipt.diffStat.filesChanged, 3);
  const net = await auditRun(f.run, f.deps);
  assert.deepEqual(net.changedFiles, ['src/code.txt', 'src/new.txt', 'src/other.txt']);
  assert.equal(net.changes[1].staged, true);
  assert.equal(net.changes[0].changeType, 'deleted');
  assert.equal(text(f.sourceFile), 'base\n');
  const other = join(f.root, 'other checkout');
  git(f.workspace, 'worktree', 'add', '--detach', other, 'HEAD');
  const unknown = join(f.tree, 'ignored.fixture');
  writeFileSync(unknown, 'manual edit\n');
  assert.equal((await auditRun(f.run, f.deps)).reason, 'worktree_unexpected_changes');
  const rb = await rollbackRun({ ...f.run, force: true }, f.deps);
  assert.equal(rb.exitCode, 4);
  assert.equal(f.status().cleanupStatus, 'pending');
  assert.equal(f.status().cleanupReason, 'worktree_unexpected_changes');
  assert.equal(text(unknown), 'manual edit\n');
  unlinkSync(unknown);
  git(f.workspace, 'worktree', 'lock', f.tree);
  const cli = async extra => {
    let out = '';
    const code = await runCatDragonCli(['audit', '--run', f.run.runId, '--cleanup', '--json', ...extra], {
      dataDir: f.dataDir, appDataDir: join(f.root, 'host'), cwd: f.workspace, deps: f.deps,
      stdout: chunk => { out += chunk; },
    });
    return { code, ...JSON.parse(out) };
  };
  assert.equal((await cli(['--force'])).code, 2);
  assert.equal((await cli([])).reason, 'worktree_busy');
  git(f.workspace, 'worktree', 'unlock', f.tree);
  assert.equal((await cli([])).code, 0);
  assert.equal((await cli([])).cleanupStatus, 'cleaned');
  assert.equal(text(join(other, 'src', 'code.txt')), 'base\n');
  git(f.workspace, 'worktree', 'remove', other);
  f.clean();
});

test('G1 ownership: replaced directory, borrowed registration and links cannot be removed', async t => {
  const f = fixture(t);
  assert.equal((await f.dispatch()).exitCode, 0);
  const original = join(f.root, 'checkout-save');
  renameSync(f.tree, original);
  symlinkSync(f.workspace, f.tree, process.platform === 'win32' ? 'junction' : 'dir');
  const denied = await rollbackRun(f.run, f.deps);
  assert.equal(denied.exitCode, 4);
  assert.equal(text(f.sourceFile), 'base\n');
  unlinkSync(f.tree);
  renameSync(original, f.tree);
  const link = join(f.tree, 'redirect');
  symlinkSync(f.workspace, link, process.platform === 'win32' ? 'junction' : 'dir');
  const cleanup = () => auditRun({ ...f.run, cleanup: true }, f.deps);
  assert.equal((await cleanup()).reason, 'worktree_unsafe_file');
  unlinkSync(link);
  assert.equal((await cleanup()).cleanupStatus, 'cleaned');
  f.clean();
});
