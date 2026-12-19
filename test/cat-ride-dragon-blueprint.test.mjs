import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, success, text, verdict as revise } from './helpers/m2-worktree.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  advanceBlueprintStage, approveBlueprint, bindBlueprintConversation, computeBlueprintHash, confirmBlueprintAttempt,
  getBlueprintSchedule, initBlueprint, matchPathToScopes, readBlueprint, sanitizeBlueprint, updateBlueprint,
  validateBlueprint, renderExecutionBoardMarkdown, reviseBlueprint, manageBlueprintResource,
} from '../src/core/blueprint.mjs';
import { checkBlueprintDelivery, checkSliceDelivery, evaluateSliceEvidence } from '../src/core/blueprint-evidence.mjs';
import { cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { reserveDragon, abortDragonReservation, dragonAction } from '../src/modules/cat-ride-dragon/blueprint.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { readEngineeringRecovery } from '../src/core/engineering-recovery.mjs';
import { setWorkspaceTrust } from '../packages/cat-ride-dragon/src/index.mjs';
import { evaluateDragonCoordinatorLockGate } from '../src/modules/cat-ride-dragon/guard.mjs';

const cmd = 'node --test';
const owner = 'eng';
const cid = 'g3';
const plan = () => ({ version: 3, kind: 'engineering', goal: '交回', orchestration: 'swarm', envCheck: { checked: true },
  phases: [{ id: 'P', title: '阶段', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W', slices: [
    { id: 'S', owner, executor: 'catdragon', tier: 'L2', title: '交付', writeScopes: ['src/code.txt'], inputs: ['outside.txt'],
      resources: ['build'], requires: [], dependsOn: [], verifyCmd: cmd }] }] },
  review: { strategy: 'single', invariants: ['核对全部写入'] },
  verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: cmd } } }] });
const slice = bp => bp.phases[0].stages.build.waves[0].slices[0];
const ok = r => assert.ok(r.ok, JSON.stringify(r).slice(0, 600));
const denied = r => assert.equal(r.exitCode, 4, JSON.stringify(r).slice(0, 500));

function setup(t, options = {}) {
  const f = fixture(t, { gate: 'G3', workspaceKey: workspaceHash });
  const { workspace, dataDir, root, codexHome } = f;
  const appDataDir = join(root, 'ag');
  mkdirSync(appDataDir);
  const settings = cloneDefaults();
  settings.modules.quotaGuard.quota.enabled = false;
  const policy = settings.modules.catRideDragon;
  Object.assign(policy, { enabled: true, syncBlueprint: true, defaultModel: 'external-test' });
  const save = () => saveSettings(settings, { dataDir });
  save();
  const host = createBlueprintProof({ workspaceRoot: workspace, conversationId: cid, dataDir, appDataDir });
  const ctx = () => ({ ...host.opts(), hostConversationId: cid, sliceId: 'S', match: matchPathToScopes });
  const init = initBlueprint(options.plan || plan(), ctx());
  ok(init);
  assert.equal(init.status, 'needs_confirmation');
  const path = init.blueprintPath;
  const current = () => readBlueprint(path);
  const update = fn => updateBlueprint(path, bp => { fn(bp); return { blueprint: bp }; });
  const reserve = patch => reserveDragon({ ...ctx(), ...patch });
  if (!options.pending) ok(approveBlueprint(ctx()));
  const contract = { ...f.contract, sliceId: 'S', writeScopes: ['src/code.txt'],
    contextFiles: ['outside.txt'], verifyCommands: [cmd] };
  const calls = [];
  const exec = async args => {
    calls.push(args.workspace);
    writeFileSync(join(args.workspace, 'src/code.txt'), 'reviewed\n');
    const result = success();
    result.parsedEvents.commandExecutions = options.commands || [{ command: cmd, status: 'completed', exitCode: 0 }];
    return result;
  };
  const deps = { codexHome, gitBin: 'git', getProcessStartTime: () => null, adapter: { exec, resume: exec },
    runVerifyCommand: async command => ({ command, ok: true, exitCode: 0 }) };
  const cli = async (args, input, rootId = cid, record = true) => {
    let out = '';
    const argv = [...args, '--json'];
    const exit = await runCatDragonCli(argv, {
      cwd: workspace, dataDir, appDataDir, env: { ANTIGRAVITY_CONVERSATION_ID: rootId },
      deps, stdinText: JSON.stringify(input), stdout: chunk => { out += chunk; },
    });
    const result = JSON.parse(out);
    assert.equal(result.exitCode, exit);
    if (record && !exit) {
      host.opts();
      host.receipt(rootId, 'run_command', { CommandLine: 'catdragon ' + argv.join(' '), Cwd: workspace },
        'Command exited with code 0.\n' + out);
    }
    return result;
  };
  const dispatch = (attemptId, patch = {}, rootId = cid) => cli(['dispatch', '--attempt', attemptId, '--conversation-id', cid,
    '--contract', '-'], { ...contract, ...patch }, rootId);
  const run = ['--run', contract.runId];
  const review = async () => {
    const audit = await cli(['audit', ...run]);
    ok(audit);
    return { decision: 'approve', runId: contract.runId, candidateDigest: audit.candidateDigest, round: audit.round,
      coverage: [{ file: 'src/code.txt', state: 'inspected' }] };
  };
  const apply = v => cli(['apply', ...run, '--verify', '--verdict', '-'], v);
  const approve = (v, record) => cli(['approve', ...run, '--verdict', '-'], v, cid, record);
  const rollback = () => cli(['rollback', ...run]);
  const accept = () => advanceBlueprintStage({ ...ctx(), status: 'accepted' });
  return { ...f, ctx, current, update, reserve, host, policy, settings, save, calls, deps, cli, contract, dispatch,
    review, apply, approve, rollback, accept, run };
}

const desktopCheck = String.raw`"<USER_HOME>\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe" -Command '${cmd}'`;

test('G3 delivery: approved v3 lease, CLI writeback, independent host acceptance and land', async t => {
  const f = setup(t, { commands: [{ command: desktopCheck, status: 'completed', exitCode: 0 }] });
  const grant = f.reserve();
  ok(grant);
  assert.deepEqual(f.current().runtime.activeResources.build.attemptId, grant.attemptId);
  assert.equal(f.reserve().attemptId, grant.attemptId);
  ok(await f.dispatch(grant.attemptId));
  assert.equal(f.current().runtime.attempts[0].status, 'confirmed');
  const verdict = await f.review();
  ok(await f.apply(verdict));
  const approval = await f.approve(verdict);
  ok(approval);
  const bp = f.current();
  assert.equal(slice(bp).status, 'in_review');
  const att = bp.runtime.attempts[0];
  assert.equal(att.status, 'handed_back');
  assert.equal(att.memberIdentity, '');
  assert.equal(att.deliveryRef, approval.deliveryRef);
  assert.deepEqual(bp.runtime.activeResources, {});
  assert.equal(bp.runtime.sliceEvidence.S.verifyPassed, false);
  assert.equal(f.accept().ok, false);
  f.host.review(bp.runtime.sliceEvidence.S.outputDigest, [slice(bp)]);
  assert.equal(f.accept().ok, false);
  f.host.verify(cmd);
  ok(f.accept());
  const evidence = f.current().runtime.sliceEvidence.S;
  assert.equal(evidence.authors.length, 1);
  assert.ok(!evidence.reviewers.includes(evidence.authors[0]));
  ok(f.host.land('P'));
  assert.equal(f.current().status, 'completed');
  const landed = f.current();
  const land = () => checkBlueprintDelivery(landed, landed.phases[0], 'land', f.ctx());
  ok(land());
  landed.runtime.attempts[0].deliveryRef = '0'.repeat(64);
  assert.equal(land().ok, false);
  f.clean();
});

function recovery(f, options) {
  const bp = f.current();
  return readEngineeringRecovery(bp, getBlueprintSchedule(bp), { ...f.ctx(), ...options }).items.map(x => x.kind);
}

function blueprintCli(f, args, root = cid) {
  const { appDataDir } = f.ctx();
  const entry = fileURLToPath(new URL('../src/cli/blueprint-cli.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [entry, ...args, '--workspace', f.workspace, '--conversation', cid, '--json'], {
    cwd: f.workspace, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PLUGIN_DATA: f.dataDir, ANTIGRAVITY_CONVERSATION_ID: root, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
  });
  assert.ok(res.stdout, res.stderr);
  const receipt = JSON.parse(res.stdout);
  assert.equal(receipt.ok, res.status === 0);
  return receipt;
}

test('G3 plan: executor opt-in, hash, board, approval and host binding', t => {
  const f = setup(t, { pending: true });
  const bp = f.current();
  const native = structuredClone(bp);
  delete slice(native).executor;
  const legacyHash = computeBlueprintHash(native);
  assert.equal(computeBlueprintHash(sanitizeBlueprint(native)), legacyHash);
  assert.equal(Object.hasOwn(slice(sanitizeBlueprint(native)), 'executor'), false);
  assert.notEqual(legacyHash, computeBlueprintHash(bp));
  assert.match(renderExecutionBoardMarkdown(bp), /catdragon/);
  for (const patch of [{ executor: 'worker' }, { executor: null }, { verifyCmd: '' }, { kind: 'freeze' }]) {
    const invalid = structuredClone(bp);
    Object.assign(slice(invalid), patch);
    assert.equal(validateBlueprint(invalid).ok, false);
  }
  assert.equal(validateBlueprint({ ...bp, version: 2 }).ok, false);
  assert.equal(f.reserve().ok, false);
  ok(approveBlueprint(f.ctx()));
  for (const patch of [{ hostConversationId: '' }, { hostConversationId: 'forged' },
    { sliceId: 'unknown' }, { workspaceRoot: f.root }]) assert.equal(f.reserve(patch).ok, false);
  f.policy.syncBlueprint = false;
  f.save();
  assert.equal(f.reserve().ok, false);
  f.policy.syncBlueprint = true;
  f.save();
  f.update(b => { b.paused = true; });
  assert.equal(f.reserve().ok, false);
  f.update(b => { b.paused = false; slice(b).owner = 'forged'; b.approvalHash = computeBlueprintHash(b); });
  assert.equal(f.reserve().ok, false);
  assert.deepEqual(f.current().runtime.attempts, []);
  f.clean();
});

test('G3 reservation: CLI leases are idempotent, non-transferable and isolated from native confirm', t => {
  const f = setup(t);
  const reserve = ['reserve-dragon', '--slice', 'S'];
  assert.equal(blueprintCli(f, reserve, '').ok, false);
  const grant = blueprintCli(f, reserve);
  ok(grant);
  const { attemptId } = grant;
  assert.equal(f.reserve().attemptId, attemptId);
  assert.deepEqual(recovery(f), ['dragon_reserved']);
  assert.equal(manageBlueprintResource({ ...f.ctx(), resource: 'build', holderId: 'S', action: 'release' }).ok, false);
  assert.equal(f.current().runtime.attempts.length, 1);
  for (const status of ['confirmed', 'handed_back', 'aborted']) {
    assert.equal(confirmBlueprintAttempt({ ...f.ctx(), attemptId, identity: 'fake-worker', status }).ok, false);
  }
  for (const status of ['in_progress', 'in_review', 'accepted', 'pending']) {
    assert.equal(advanceBlueprintStage({ ...f.ctx(), status }).ok, false);
  }
  const gate = CommandLine => evaluateDragonCoordinatorLockGate({
    payload: { conversationId: cid, workspaceRoot: f.workspace }, args: { CommandLine, Cwd: f.workspace },
    effectiveCtx: { settings: f.settings, dataDir: f.dataDir },
  });
  const good = 'catdragon dispatch --conversation-id g3 --contract contract.json --json --attempt ' + attemptId;
  assert.equal(gate(good), null);
  for (const command of [good.replace(attemptId, 'forged'), good + ' && echo ok',
    'catdragon dispatch #skip-dragon-guard', 'catdragon resume --run forged', 'catdragon apply --run forged']) {
    assert.ok(gate(command), command);
  }
  f.update(b => { b.runtime.activeResources.build.holderId = 'busy'; });
  assert.equal(f.reserve().ok, false);
  assert.equal(abortDragonReservation({ ...f.ctx(), attemptId }).ok, false);
  f.update(b => { b.runtime.activeResources.build.holderId = 'S'; });
  f.policy.syncBlueprint = false;
  f.save();
  ok(blueprintCli(f, ['abort-dragon', '--attempt', attemptId]));
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  assert.deepEqual(f.current().runtime.activeResources, {});
  f.clean();
});

test('G3 authorization: forged IDs, contracts, models and duplicate bindings never execute', async t => {
  const f = setup(t);
  const { attemptId } = f.reserve();
  denied(await f.dispatch('fake'));
  denied(await f.dispatch(attemptId, {}, 'another'));
  denied(await f.dispatch(attemptId, {}, ''));
  denied(await f.dispatch(attemptId, { conversationId: 'another' }));
  for (const patch of [{ sliceId: 'other' }, { workspaceMode: 'in-place' }, { writeScopes: ['src/**'] },
    { contextFiles: [] }, { verifyCommands: ['node --version'] }, { model: 'forged' }]) {
    const r = await f.dispatch(attemptId, patch);
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(f.current().runtime.attempts[0].status, 'reserved');
  }
  assert.equal(f.calls.length, 0);
  assert.equal(text(f.sourceFile), 'base\n');
  ok(await f.dispatch(attemptId));
  assert.equal(f.reserve().ok, false);
  denied(await f.dispatch(attemptId, { runId: 'another' }));
  assert.equal(abortDragonReservation({ ...f.ctx(), attemptId }).ok, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.current().runtime.attempts[0].runId, f.contract.runId);
  assert.deepEqual(recovery(f), []);
  ok(await f.rollback());
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  f.clean();
});

async function start(t) {
  const f = setup(t);
  const { attemptId } = f.reserve();
  ok(await f.dispatch(attemptId));
  return { ...f, attemptId, v: await f.review() };
}

test('G3 revocation: pause, switch, policy, resources and trust are live at every transition', async t => {
  const f = await start(t);
  const deny = async () => {
    denied(await f.cli(['resume', ...f.run, '--verdict', '-'], revise));
    denied(await f.apply(f.v));
    assert.equal(f.calls.length, 1);
    assert.equal(text(f.sourceFile), 'base\n');
    assert.equal(f.current().runtime.activeResources.build.attemptId, f.attemptId);
  };
  f.update(bp => { bp.paused = true; });
  await deny();
  f.update(bp => { bp.paused = false; bp.runtime.activeResources.build.holderId = 'other'; });
  await deny();
  f.update(bp => { bp.runtime.activeResources.build.holderId = 'S'; });
  f.policy.defaultModel = 'changed';
  f.save();
  await deny();
  f.policy.defaultModel = 'external-test';
  f.policy.syncBlueprint = false;
  f.save();
  await deny();
  f.policy.syncBlueprint = true;
  f.save();
  ok(setWorkspaceTrust({ workspace: f.workspace, dataDir: f.dataDir, revoke: true }, { workspaceKey: workspaceHash }));
  await deny();
  ok(await f.cli(['status', ...f.run]));
  ok(await f.rollback());
  assert.deepEqual(f.current().runtime.activeResources, {});
  f.clean();
});

test('G3 generation: stale root cannot write or unlock a transferred attempt', async t => {
  const f = await start(t);
  f.update(bp => {
    bp.runtime.previousRoots.push(cid);
    bp.runtime.generation++;
    bp.activeConversationId = 'next';
    bp.runtime.attempts[0].needsReconciliation = true;
  });
  bindBlueprintConversation('next', f.workspace, f.ctx());
  denied(await f.apply(f.v));
  denied(await f.cli(['resume', ...f.run, '--verdict', '-'], revise, 'next'));
  assert.equal(f.reserve().ok, false);
  assert.equal(text(f.sourceFile), 'base\n');
  assert.deepEqual(recovery(f, { conversationId: 'next' }), ['dragon_reconcile']);
  denied(await f.rollback());
  assert.equal(f.current().runtime.activeResources.build.attemptId, f.attemptId);
  assert.equal(f.calls.length, 1);
});

test('G3 interruption: identical handoff heals a lost acknowledgment and cannot release another lease', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  assert.deepEqual(recovery(f), ['dragon_handoff']);
  f.policy.syncBlueprint = false;
  f.save();
  denied(await f.approve(f.v));
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'reviewed\n');
  f.policy.syncBlueprint = true;
  f.save();
  f.deps.blueprintAction = (op, request) => {
    const result = dragonAction(op, { ...f.ctx(), ...request });
    if (op === 'deliver' && result.ok) throw new Error('lost acknowledgment');
    return result;
  };
  denied(await f.approve(f.v));
  delete f.deps.blueprintAction;
  assert.equal(f.status().state, 'APPLIED');
  assert.equal(existsSync(f.tree), true);
  const att = f.current().runtime.attempts[0];
  assert.equal(att.status, 'handed_back');
  assert.deepEqual(recovery(f), ['dragon_handoff']);
  denied(await f.approve({ ...f.v, coverage: [] }));
  ok(await f.approve(f.v));
  assert.deepEqual(recovery(f), []);
  const before = f.current().runtime;
  const replay = await f.approve(f.v);
  ok(replay);
  assert.equal(replay.deliveryRef, att.deliveryRef);
  assert.deepEqual(f.current().runtime, before);
  assert.equal(f.calls.length, 1);
  f.clean();
});

test('G3 evidence: host receipt, current bytes, proof, verification and independent reviewer are mandatory', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  ok(await f.approve(f.v, false));
  const bp = f.current();
  const snapshot = bp.runtime.sliceEvidence.S.outputDigest;
  f.host.opts();
  f.host.review(snapshot, [slice(bp)]);
  f.host.verify(cmd);
  const check = () => checkSliceDelivery(bp, bp.phases[0], slice(bp), 'accept', f.ctx());
  assert.equal(check().ok, false);
  ok(await f.approve(f.v));
  ok(check());
  for (const file of [join(f.dataDir, 'dragon-blueprints', 'proof-' + digest(f.attemptId) + '.json'),
    join(f.runDir, 'source-verification.json'), join(f.runDir, 'writeback.json'), f.sourceFile]) {
    const old = text(file);
    writeFileSync(file, '{}');
    assert.equal(check().ok, false);
    writeFileSync(file, old);
  }
  ok(check());
  f.host.receipt(f.host.member(owner), 'write_file', { TargetFile: f.sourceFile }, 'File created.');
  assert.equal(check().ok, false);
  f.clean();
});

test('G3 rollback: invalidate handoff before restore, reconcile interrupted release and reserve anew', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  ok(await f.approve(f.v));
  const proposed = f.current();
  const author = proposed.runtime.attempts[0].deliveryRef;
  assert.ok(author);
  f.deps.blueprintAction = (op, request) => {
    if (op === 'abort') throw new Error('lost stop notification');
    return dragonAction(op, { ...f.ctx(), ...request });
  };
  denied(await f.rollback());
  delete f.deps.blueprintAction;
  const bp = f.current();
  assert.equal(text(f.sourceFile), 'base\n');
  assert.equal(f.status().state, 'ROLLED_BACK');
  assert.equal(bp.runtime.sliceEvidence.S.invalidated, true);
  assert.deepEqual(recovery(f), ['dragon_stopped']);
  assert.equal(bp.runtime.activeResources.build.attemptId, f.attemptId);
  assert.equal(f.reserve().ok, false);
  ok(await f.rollback());
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  assert.equal(f.accept().ok, false);
  const next = f.reserve();
  ok(next);
  assert.notEqual(next.attemptId, f.attemptId);
  f.clean();
});

test('G3 amendment: signed executor change, replay by next root without restoring write permission', async t => {
  const original = plan();
  original.phases[0].stages.build.waves[0].slices.push({
    ...slice(original), owner: 'later', id: 'T', title: '后继切片', dependsOn: ['S'], writeScopes: ['later.txt'],
  });
  const f = setup(t, { plan: original });
  assert.equal(f.reserve({ sliceId: 'T' }).ok, false);
  const { attemptId } = f.reserve();
  const revision = { base: f.current().approvalHash, reason: '后继交回宿主', changes: [{ sliceId: 'T', executor: null }] };
  const change = dryRun => reviseBlueprint({ ...f.ctx(), revision, dryRun });
  assert.equal(change(true).ok, false);
  ok(await f.dispatch(attemptId));
  const v = await f.review();
  ok(await f.apply(v));
  ok(await f.approve(v));
  const preview = change(true);
  ok(preview);
  assert.equal(change(false).ok, false);
  appendFileSync(join(f.ctx().appDataDir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(),
      content: '<USER_REQUEST>批准调度修订 ' + preview.signature + '</USER_REQUEST>' }) + '\n');
  ok(change(false));
  assert.equal(f.current().approvalHash, preview.after);
  f.update(bp => {
    bp.runtime.previousRoots.push(cid);
    bp.runtime.generation++;
    bp.activeConversationId = 'next';
  });
  const next = createBlueprintProof({ ...f.ctx(), conversationId: 'next' });
  bindBlueprintConversation('next', f.workspace, next.opts());
  const bp = f.current();
  next.review(bp.runtime.sliceEvidence.S.outputDigest, [slice(bp)]);
  next.verify(cmd);
  ok(checkSliceDelivery(bp, bp.phases[0], slice(bp), 'accept', { ...next.opts(), match: matchPathToScopes }));
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'reviewed\n');
  f.clean();
});

test('G3 identity: external proof cannot impersonate a native member or bypass review', t => {
  const f = setup(t);
  const bp = f.current();
  const author = { id: 'a'.repeat(64), files: ['src/code.txt'] };
  const options = { phase: bp.phases[0], slice: slice(bp), root: cid, roles: {}, match: matchPathToScopes,
    checkpoint: { digest: 'd', at: 1 }, snapshot: { ok: true, files: author.files, digest: 'd' },
    members: [{ ...author, name: 'reviewer-1', parent: cid, receipts: [] }], external: new Map([['S', author]]) };
  assert.match(evaluateSliceEvidence(options).message, /外部实施凭据/);
  options.members = [];
  assert.match(evaluateSliceEvidence(options).message, /独立复核/);
  delete options.slice.executor;
  assert.match(evaluateSliceEvidence(options).message, /写入回执/);
  f.clean();
});

test('G3 preflight: failure after binding is retained until verified stop, no second run', async t => {
  const f = setup(t);
  const { attemptId } = f.reserve();
  writeFileSync(f.sourceFile, 'dirty\n');
  assert.equal((await f.dispatch(attemptId)).ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.current().runtime.attempts[0].status, 'confirmed');
  assert.deepEqual(recovery(f), ['dragon_reconcile']);
  denied(await f.dispatch(attemptId, { runId: 'other' }));
  ok(await f.rollback());
  assert.equal(text(f.sourceFile), 'dirty\n');
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  f.clean();
});
