import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { git } from './helpers/m2-replay.mjs';
import { commit, fixture, success, text, verdict as revise } from './helpers/m2-worktree.mjs';
import {
  applyPatchRun, approveRun, auditRun, resumeRun, rollbackRun, setWorkspaceTrust,
} from '../packages/cat-ride-dragon/src/index.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';

const command = 'node --version';
const execution = (cmd = command, exitCode = 0) => ({ command: cmd, exitCode, status: 'completed' });

function setup(t, edit, commands = [execution()]) {
  const f = fixture(t, { gate: 'G2' });
  const { deps, run } = f;
  f.execute = fn => {
    deps.adapter.resume = deps.adapter.exec = async () => {
      fn(f);
      const result = success();
      result.parsedEvents.commandExecutions = commands;
      return result;
    };
  };
  f.execute(edit || (f => writeFileSync(f.isolatedFile, 'reviewed\n')));
  f.start = (patch = {}) => f.dispatch({ verifyCommands: [command], ...patch });
  f.audit = () => auditRun({ ...run, hygiene: true }, deps);
  f.review = async () => {
    const result = await f.audit();
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.match(result.candidateDigest, /^[a-f0-9]{64}$/);
    f.verdict = { runId: run.runId, round: result.round, candidateDigest: result.candidateDigest,
      decision: 'approve', reviewerRef: 'local-independent-fixture',
      coverage: result.changedFiles.map(file => ({ file, state: 'inspected' })) };
    return result;
  };
  f.apply = (opts = {}) => applyPatchRun({ ...run, verify: true, verdict: f.verdict, ...opts }, deps);
  f.approve = (opts = {}) => approveRun({ ...run, verdict: f.verdict, ...opts }, deps);
  f.rollback = (opts = {}) => rollbackRun({ ...run, ...opts }, deps);
  f.end = async () => {
    const result = await f.rollback();
    assert.ok(result.ok, JSON.stringify(result));
    f.clean();
  };
  return f;
}

const ok = result => assert.equal(result.exitCode, 0, JSON.stringify(result));
const denied = result => assert.equal(result.exitCode, 4, JSON.stringify(result));

test('G2 net: staged edits, CRLF, LF, rename, delete, untracked and multiround approval', async t => {
  const f = setup(t, f => {
    writeFileSync(f.isolatedFile, 'round one\r\n');
    renameSync(join(f.tree, 'src/旧 名.txt'), join(f.tree, 'src/新 名.txt'));
    unlinkSync(join(f.tree, 'src/delete.txt'));
    git(f.tree, 'add', 'src');
  });
  const src = path => join(f.workspace, 'src', path);
  writeFileSync(src('旧 名.txt'), 'rename me\r\n');
  writeFileSync(src('delete.txt'), 'bye');
  git(f.workspace, 'add', 'src');
  commit(f.workspace, 'inputs');
  const outside = join(f.workspace, 'outside.txt');
  writeFileSync(outside, 'staged\n');
  git(f.workspace, 'add', 'outside.txt');
  writeFileSync(outside, 'not staged\n');
  const index = () => readFileSync(join(f.workspace, '.git/index'));
  const original = index();
  ok(await f.start());
  const first = await f.review();
  const stale = f.verdict;
  f.execute(() => {
    mkdirSync(join(f.tree, 'src/sub'));
    writeFileSync(join(f.tree, 'src/sub/new.txt'), 'new\nno newline');
  });
  ok(await resumeRun({ ...f.run, verdict: revise }, f.deps));
  const current = await f.review();
  assert.notEqual(first.candidateDigest, current.candidateDigest);
  assert.equal(current.diffStat.filesChanged, 5);
  assert.equal(current.changes.find(c => c.path === 'src/sub/new.txt').staged, false);
  const patch = text(join(f.runDir, current.patchFile));
  assert.ok(patch.includes('+round one\r\n') && patch.includes('-bye\n') && patch.includes('+new\n'));
  denied(await f.apply({ verdict: stale }));
  denied(await f.approve());
  denied(await f.apply({ verdict: { ...f.verdict, reviewerRef: '' } }));
  assert.equal(text(f.sourceFile), 'base\n');
  const result = await f.apply();
  ok(result);
  assert.equal(result.state, 'APPLIED');
  assert.equal(text(f.sourceFile), 'round one\r\n');
  assert.equal(text(src('新 名.txt')), 'rename me\r\n');
  assert.equal(text(src('sub/new.txt')), 'new\nno newline');
  assert.ok(!existsSync(src('旧 名.txt')) && !existsSync(src('delete.txt')));
  assert.deepEqual(index(), original);
  assert.equal(text(outside), 'not staged\n');
  const approved = await f.approve();
  ok(approved);
  assert.equal(approved.state, 'APPROVED');
  f.clean();
  await f.end();
  assert.equal(text(f.sourceFile), 'base\n');
  assert.equal(text(src('旧 名.txt')), 'rename me\r\n');
  assert.equal(text(src('delete.txt')), 'bye');
  assert.ok(!existsSync(src('新 名.txt')) && !existsSync(src('sub')));
  assert.deepEqual(index(), original);
  assert.equal(text(outside), 'not staged\n');
});

test('G2 review: missing coverage, blocked findings, stale digest, wrong round and tampering never write', async t => {
  const f = setup(t);
  ok(await f.start());
  const result = await f.review();
  const original = f.verdict;
  for (const update of [
    { runId: 'other' }, { round: 2 }, { candidateDigest: '0'.repeat(64) }, { decision: 'revise' },
    { coverage: [] }, { coverage: [{ file: 'src/code.txt', state: 'blocked' }] },
    { coverage: [...original.coverage, ...original.coverage] }, { findings: revise.findings },
  ]) denied(await f.apply({ verdict: { ...original, ...update } }));
  denied(await f.apply({ force: true }));
  denied(await f.apply({ verify: false }));
  denied(await f.apply({ verifyResults: [{ ok: true }] }));
  const receipt = join(f.runDir, 'round-1-receipt.json');
  const saved = text(receipt);
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(saved), commandReceipts: [] }));
  denied(await f.apply({ verdict: { ...original, verified: ['verified'] } }));
  writeFileSync(receipt, saved);
  writeFileSync(join(f.runDir, result.patchFile), 'truncated');
  denied(await f.apply());
  await f.review();
  writeFileSync(f.isolatedFile, 'after review\n');
  denied(await f.apply());
  assert.equal((await f.audit()).candidateDigest, undefined);
  assert.equal(text(f.sourceFile), 'base\n');
  writeFileSync(f.isolatedFile, 'reviewed\n');
  await f.end();
});

test('G2 authorization: tightening, disabling, revoked trust and late blueprint locks fence every source action', async t => {
  const f = setup(t);
  f.policy.defaultSandbox = 'read-only';
  assert.equal((await f.start()).exitCode, 2);
  f.policy.defaultSandbox = 'workspace-write';
  f.policy.defaultWorkspaceMode = 'worktree';
  assert.equal((await f.start({ workspaceMode: 'in-place' })).exitCode, 2);
  ok(await f.start({ workspaceMode: undefined }));
  await f.review();
  f.policy.enabled = false;
  denied(await f.apply());
  f.policy.enabled = true;
  f.policy.defaultWorkspaceMode = 'patch-only';
  denied(await f.apply());
  f.policy.defaultWorkspaceMode = 'worktree';
  f.policy.defaultSandbox = 'read-only';
  denied(await f.apply());
  f.policy.defaultSandbox = 'workspace-write';
  const trust = revoke => setWorkspaceTrust({ dataDir: f.dataDir, workspace: f.workspace, revoke }, f.deps);
  trust(true);
  denied(await f.apply());
  trust(false);
  let locked = false;
  f.deps.isCoordinatorWriteLocked = () => locked;
  const original = f.deps.resolveEffectivePolicy;
  f.deps.resolveEffectivePolicy = async args => {
    locked = true;
    return original(args);
  };
  denied(await f.apply());
  assert.equal(text(f.sourceFile), 'base\n');
  f.deps.resolveEffectivePolicy = original;
  locked = false;
  ok(await f.apply());
  locked = true;
  denied(await f.approve());
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'reviewed\n');
  locked = false;
  await f.end();
});

test('G2 conflicts: changed inputs, occupied destination, linked parent, index and HEAD conflicts abort the batch', async t => {
  const f = setup(t, f => {
    writeFileSync(f.isolatedFile, 'edited\n');
    mkdirSync(join(f.tree, 'src/sub'));
    writeFileSync(join(f.tree, 'src/sub/file.txt'), 'new\n');
  });
  ok(await f.start({ contextFiles: ['outside.txt'] }));
  await f.review();
  const input = join(f.workspace, 'outside.txt');
  writeFileSync(input, 'manual input\n');
  denied(await f.apply());
  writeFileSync(input, 'clean\n');
  const src = join(f.workspace, 'src');
  const saved = join(f.root, 'saved-src');
  renameSync(src, saved);
  mkdirSync(src);
  writeFileSync(f.sourceFile, 'base\n');
  denied(await f.apply());
  assert.equal(text(f.sourceFile), 'base\n');
  renameSync(src, join(f.root, 'replacement'));
  renameSync(saved, src);
  const parent = join(f.workspace, 'src/sub');
  const other = join(f.root, 'other');
  mkdirSync(other);
  symlinkSync(other, parent, 'junction');
  denied(await f.apply());
  assert.ok(!existsSync(join(other, 'file.txt')));
  unlinkSync(parent);
  mkdirSync(parent);
  const target = join(parent, 'file.txt');
  writeFileSync(target, 'mine\n');
  denied(await f.apply());
  assert.equal(text(target), 'mine\n');
  assert.equal(text(f.sourceFile), 'base\n');
  unlinkSync(target);
  writeFileSync(f.sourceFile, 'staged\n');
  git(f.workspace, 'add', 'src/code.txt');
  writeFileSync(f.sourceFile, 'base\n');
  const index = git(f.workspace, 'ls-files', '--stage');
  denied(await f.apply());
  assert.equal(git(f.workspace, 'ls-files', '--stage'), index);
  git(f.workspace, 'add', 'src/code.txt');
  const original = git(f.workspace, 'rev-parse', 'HEAD');
  git(f.workspace, '-c', 'user.name=M2', '-c', 'user.email=m2@example.invalid', 'commit', '--allow-empty', '-qm', 'advance');
  denied(await f.apply());
  git(f.workspace, 'switch', '--detach', original);
  assert.ok(!existsSync(target));
  assert.equal(text(f.sourceFile), 'base\n');
  await f.end();
});

test('G2 verification: failed main checks cannot approve, CLI retry never rewrites, evidence is bound', async t => {
  const f = setup(t);
  let attempts = 0;
  f.deps.runVerifyCommand = async (cmd, { workspace }) => {
    assert.equal(relative(f.workspace, workspace), '');
    attempts++;
    assert.equal(text(f.sourceFile), 'reviewed\n');
    return { command: cmd, ok: true, exitCode: attempts === 1 ? 7 : 0 };
  };
  ok(await f.start());
  await f.review();
  const path = join(f.root, 'verdict.json');
  writeFileSync(path, JSON.stringify(f.verdict));
  const cli = async (cmd, ...extra) => {
    let out = '';
    const code = await runCatDragonCli([cmd, '--run', f.run.runId, '--json', '--verdict', path, ...extra], {
      dataDir: f.dataDir, appDataDir: join(f.root, 'host'), cwd: f.workspace, deps: f.deps,
      stdout: chunk => { out += chunk; },
    });
    const result = JSON.parse(out);
    assert.equal(result.exitCode, code);
    return result;
  };
  denied(await cli('apply'));
  denied(await cli('apply', '--force', '--verify'));
  const result = await cli('apply', '--verify');
  assert.equal(result.state, 'APPLIED');
  assert.equal(result.exitCode, 1);
  denied(await cli('approve'));
  denied(await resumeRun({ ...f.run, verdict: revise, fresh: true }, f.deps));
  const stamp = () => lstatSync(f.sourceFile, { bigint: true }).mtimeNs;
  const first = stamp();
  ok(await cli('apply', '--verify'));
  assert.equal(stamp(), first);
  assert.equal(attempts, 2);
  const verification = join(f.runDir, 'source-verification.json');
  const saved = text(verification);
  writeFileSync(verification, JSON.stringify({ ...JSON.parse(saved), results: [] }));
  denied(await cli('approve'));
  writeFileSync(verification, saved);
  denied(await f.approve({ verdict: { ...f.verdict, coverage: [] } }));
  ok(await cli('approve'));
  f.clean();
});

test('G2 receipts: missing or failed executor commands cannot be replaced by verified text', async t => {
  for (const commands of [[], [execution('node --help')], [execution(), execution(command, 2)],
    [execution(), execution(`pwsh -Command '${command}'`, 2)]]) {
    const f = setup(t, undefined, commands);
    assert.equal((await f.start()).exitCode, 3);
    await f.review();
    denied(await f.apply({ verdict: { ...f.verdict, verified: ['passed'] } }));
    assert.equal(text(f.sourceFile), 'base\n');
    await f.end();
  }
});

test('G2 crash: dead writer leaves a journal, stale lock recovery never repeats the application', async t => {
  const f = setup(t, f => {
    writeFileSync(f.isolatedFile, 'first\n');
    writeFileSync(join(f.tree, 'src/z.txt'), 'second\n');
  });
  ok(await f.start());
  await f.review();
  const module = new URL('../packages/cat-ride-dragon/src/index.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
    cwd: f.root, windowsHide: true, encoding: 'utf8', timeout: 60000,
    input: [
      "import { readFileSync } from 'node:fs';",
      'import { applyPatchRun } from ' + JSON.stringify(module) + ';',
      'const file = ' + JSON.stringify(f.sourceFile) + ';',
      'const opts = ' + JSON.stringify({ ...f.run, verify: true, verdict: f.verdict }) + ';',
      'await applyPatchRun(opts, {',
      "  gitBin: 'git', getProcessStartTime: () => null,",
      '  resolveEffectivePolicy: async () => ({ catRideDragon: { enabled: true } }),',
      "  isCoordinatorWriteLocked: () => { if (readFileSync(file, 'utf8') === 'first\\n') process.exit(72); return false; },",
      '});',
    ].join('\n'),
  });
  assert.equal(child.status, 72, child.stderr);
  assert.ok(existsSync(f.lock));
  assert.equal(text(f.sourceFile), 'first\n');
  assert.equal(f.status().reason, 'stale_lock_recovered');
  denied(await f.apply());
  assert.ok(!existsSync(join(f.workspace, 'src/z.txt')));
  await f.end();
  assert.equal(text(f.sourceFile), 'base\n');
});

test('G2 postcheck: verification edits invalidate approval even with successful exit codes', async t => {
  const f = setup(t);
  ok(await f.start());
  await f.review();
  f.deps.runVerifyCommand = cmd => {
    writeFileSync(f.sourceFile, 'during verification\n');
    return { command: cmd, exitCode: 0, ok: true };
  };
  denied(await f.apply());
  assert.equal(f.status().state, 'APPLIED');
  assert.equal(f.status().sourceVerified, false);
  denied(await f.approve());
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'during verification\n');
  writeFileSync(f.sourceFile, 'reviewed\n');
  await f.end();
});

test('G2 fresh: scope rollback keeps the fixed base and only the fresh net change is applied', async t => {
  const f = setup(t, f => writeFileSync(join(f.tree, 'outside.txt'), 'wrong\n'));
  assert.equal((await f.start()).state, 'SCOPE_VIOLATION');
  ok(await f.rollback({ round: 1 }));
  f.execute(() => writeFileSync(f.isolatedFile, 'fixed\n'));
  const retry = await resumeRun({ ...f.run, verdict: revise, fresh: true }, f.deps);
  ok(retry);
  assert.ok(retry.usedFresh);
  const review = await f.review();
  assert.equal(review.round, 2);
  assert.deepEqual(review.changedFiles, ['src/code.txt']);
  ok(await f.apply());
  assert.equal(text(f.sourceFile), 'fixed\n');
  assert.equal(text(join(f.workspace, 'outside.txt')), 'clean\n');
  await f.end();
});

test('G2 rollback: user edits and corrupted backups stop the entire restore without index changes', async t => {
  const f = setup(t, f => {
    writeFileSync(f.isolatedFile, 'modified\n');
    writeFileSync(join(f.tree, 'src/new.txt'), 'added\n');
  });
  const added = join(f.workspace, 'src/new.txt');
  ok(await f.start());
  await f.review();
  ok(await f.apply());
  denied(await f.rollback({ round: 1 }));
  denied(await f.rollback({ force: true }));
  const journal = JSON.parse(text(join(f.runDir, 'writeback.json')));
  const backup = join(f.runDir, 'writeback-' + journal.id, '0');
  assert.ok(lstatSync(backup).nlink === 1);
  writeFileSync(f.sourceFile, 'user edit\n');
  assert.equal(text(backup), 'base\n');
  denied(await f.approve());
  denied(await f.apply());
  denied(await f.rollback());
  assert.equal(text(added), 'added\n');
  assert.equal(text(f.sourceFile), 'user edit\n');
  writeFileSync(f.sourceFile, 'modified\n');
  git(f.workspace, 'add', 'src/new.txt');
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'modified\n');
  git(f.workspace, 'update-index', '--force-remove', '--', 'src/new.txt');
  writeFileSync(backup, 'corrupt');
  denied(await f.rollback());
  assert.equal(text(added), 'added\n');
  writeFileSync(backup, 'base\n');
  await f.end();
  assert.equal(text(f.sourceFile), 'base\n');
  assert.ok(!existsSync(added));
});

test('G2 interruption: compensate only owned writes and report unknown edits for reconciliation', async t => {
  for (const manual of [false, true]) {
    const f = setup(t, f => {
      writeFileSync(f.isolatedFile, 'applied\n');
      writeFileSync(join(f.tree, 'src/z.txt'), 'last\n');
    });
    ok(await f.start());
    await f.review();
    // Simulate loss of authorization between the two writes, optionally with a concurrent edit.
    f.deps.isCoordinatorWriteLocked = () => {
      if (text(f.sourceFile) !== 'applied\n') return false;
      if (manual) writeFileSync(f.sourceFile, 'manual\n');
      return true;
    };
    const result = await f.apply();
    assert.equal(result.exitCode, 3, JSON.stringify(result));
    assert.deepEqual(result.partialFiles, manual ? ['src/code.txt'] : []);
    assert.equal(text(f.sourceFile), manual ? 'manual\n' : 'base\n');
    assert.ok(!existsSync(join(f.workspace, 'src/z.txt')));
    f.deps.isCoordinatorWriteLocked = () => false;
    denied(await f.apply());
    denied(await f.approve());
    if (manual) {
      denied(await f.rollback());
      writeFileSync(f.sourceFile, 'applied\n');
    }
    await f.end();
    assert.equal(text(f.sourceFile), 'base\n');
  }
});

test('G2 restrictions: binary, divergent staged data, read-only scope and cumulative budget are refused', async t => {
  for (const [edit, patch, reason] of [
    [f => writeFileSync(f.isolatedFile, Buffer.from([0, 255])), {}, 'worktree_binary'],
    [f => {
      writeFileSync(f.isolatedFile, 'index\n');
      git(f.tree, 'add', 'src/code.txt');
      writeFileSync(f.isolatedFile, 'unstaged\n');
    }, {}, 'worktree_ambiguous_stage'],
    [f => writeFileSync(f.isolatedFile, 'edit\n'), { readOnlyScopes: ['src/code.txt'] }, 'worktree_unsafe_target'],
    [f => writeFileSync(f.isolatedFile, 'too large\n'), {}, 'worktree_diff_limit'],
  ]) {
    const f = setup(t, edit);
    ok(await f.start(patch));
    if (reason === 'worktree_diff_limit') f.deps.limits = { maxTotalBytes: 6 };
    const audit = await f.audit();
    assert.equal(audit.reason, reason, JSON.stringify(audit));
    assert.equal(audit.candidateDigest, undefined);
    denied(await f.apply());
    assert.equal(text(f.sourceFile), 'base\n');
    await f.end();
  }
});
