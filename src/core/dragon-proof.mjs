// Host-owned records live outside both the business workspace and the executor's
// checkout. Blueprint runtime fields are locators, never author credentials.
import { mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { getPluginDataDir } from './settings.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { getRunDir, readRoundReceipt, readRunContract, readRunState, readVerdict } from '../../packages/cat-ride-dragon/src/store.mjs';
import { isSafeRunId, isPathInside, readJsonSafe } from '../../packages/cat-ride-dragon/src/path-utils.mjs';
import { candidateId, readRegular, validateTarget } from '../../packages/cat-ride-dragon/src/candidate.mjs';
import { latestCommandReceipts } from '../../packages/cat-ride-dragon/src/command-receipts.mjs';
import { digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';

export function insist(condition, code = 'DRAGON_PROOF_REQUIRED') {
  if (!condition) throw new Error(code);
}

function recordPath(dataDir, type, key) {
  return join(getPluginDataDir(dataDir), 'dragon-blueprints', type + '-' + digest(key) + '.json');
}

function readRecord(dataDir, type, key) {
  const path = recordPath(dataDir, type, key);
  const info = lstatSync(path);
  insist(info.isFile() && info.nlink === 1 && info.size <= 4 * 1024 * 1024 && !relative(realpathSync(path), path));
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function issueRecord(dataDir, type, key, value) {
  const dir = join(getPluginDataDir(dataDir), 'dragon-blueprints');
  mkdirSync(dir, { recursive: true });
  insist(!relative(realpathSync(dir), dir));
  const file = recordPath(dataDir, type, key);
  try {
    writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  insist(digest(readRecord(dataDir, type, key)) === digest(value), 'DRAGON_RECORD_CONFLICT');
}

const planKey = bp => [bp.workspaceRoot, bp.id, bp.createdAt, bp.approvalHash];

export function recordDragonApproval(bp, { dataDir }) {
  if (!bp.phases.some(p => p.stages.build.waves.some(w => w.slices.some(s => s.executor === 'catdragon')))) return true;
  try {
    insist(!isPathInside(realpathSync(getPluginDataDir(dataDir)), realpathSync(bp.workspaceRoot)), 'DRAGON_DATA_LOCATION');
    issueRecord(dataDir, 'approval', planKey(bp), planKey(bp));
    return true;
  } catch { return false; }
}

export function approvedPlan(bp, dataDir) {
  return digest(readRecord(dataDir, 'approval', planKey(bp))) === digest(planKey(bp));
}

export function reservation(bp, slice, att) {
  return {
    version: 1, plan: planKey({ ...bp, approvalHash: att.approvalHash }), attemptId: att.attemptId,
    root: att.rootConversationId, generation: att.generation,
    requestedAt: att.requestedAt, phaseId: att.phaseId, sliceId: slice.id, owner: slice.owner,
    executor: slice.executor, scopes: slice.writeScopes, inputs: slice.inputs, resources: slice.resources,
    verifyCmd: slice.verifyCmd, model: att.model,
  };
}

export function checkReservation(bp, slice, att, dataDir) {
  // An approved amendment to another, unopened slice preserves completed
  // history. Active write rights must always match the current plan exactly.
  const original = { ...bp, approvalHash: att.approvalHash };
  insist(att?.executor === 'catdragon' && slice.executor === att.executor && att.mode === 'implement'
    && (att.approvalHash === bp.approvalHash || att.status === 'handed_back' && approvedPlan(original, dataDir))
    && att.sliceId === slice.id && att.plannedOwner === slice.owner
    && !att.memberName && !att.memberIdentity && att.requestedAt >= bp.createdAt
    && ['writeScopes', 'resources', 'inputs'].every(k => digest(att[k]) === digest(slice[k]))
    && digest(readRecord(dataDir, 'grant', att.attemptId)) === digest(reservation(bp, slice, att)), 'DRAGON_GRANT_MISMATCH');
}

export function boundRun(dataDir, att) {
  const binding = readRecord(dataDir, 'binding', att.attemptId);
  insist(isSafeRunId(att.runId) && !att.runId.endsWith('.') && binding.runId === att.runId
    && binding.attemptId === att.attemptId, 'DRAGON_RUN_MISMATCH');
  return binding;
}

export function hasBinding(dataDir, attemptId) {
  return existsSync(recordPath(dataDir, 'binding', attemptId));
}

// Independently reconstruct both verification chains and the complete set of
// physical writes. Never accept a ReviewVerdict, a PID or a caller's file list
// in place of the runner's journal.
export function buildDragonProof(bp, slice, att, { dataDir, match }, replay = false) {
  dataDir = getPluginDataDir(dataDir);
  const binding = boundRun(dataDir, att);
  const wsHash = workspaceHash(bp.workspaceRoot);
  const { runId } = att;
  const runDir = getRunDir(dataDir, wsHash, runId);
  const state = readRunState(dataDir, wsHash, runId);
  const contract = readRunContract(runDir);
  const read = name => readJsonSafe(join(runDir, name)).value;
  insist(state?.state === (replay ? 'APPROVED' : 'APPLIED') && state.applied && state.sourceVerified
    && state.runId === runId && state.wsHash === wsHash && state.blueprint?.attemptId === att.attemptId
    && state.blueprint.approvalHash === att.approvalHash && state.blueprint.generation === att.generation
    && state.blueprint.id === bp.id && state.blueprint.sliceId === slice.id
    && state.workspace === contract.workspace && !relative(bp.workspaceRoot, realpathSync(contract.workspace))
    && contract.workspaceMode === 'worktree' && contract.sandbox === 'workspace-write'
    && contract.sliceId === slice.id && contract.conversationId === att.rootConversationId
    && contract.runId === runId && binding.contractDigest === digest(contract)
    && contract.verifyCommands.includes(slice.verifyCmd) && digest(contract.blueprint) === digest(state.blueprint));
  if (replay) insist(state.blueprintDelivery === att.deliveryRef);
  const tx = read('writeback.json');
  const round = state.currentRound;
  const receipt = readRoundReceipt(runDir, round);
  const verification = read('source-verification.json');
  const review = read('writeback-review.json');
  const candidate = state.writebackDigest;
  const ctx = { contract, state, runId, globs: [] };
  insist(tx?.phase === 'applied' && tx.changes.length && tx.written === tx.changes.length
    && candidate === tx.candidateDigest && candidateId(ctx, tx.changes) === candidate
    && receipt?.runId === runId && receipt.round === round && receipt.status === 'completed'
    && receipt.processExitCode === 0 && receipt.scopeViolations.length === 0 && !receipt.commandReceiptDiscrepancy
    && digest(receipt) === state.roundReceiptDigest && receipt.resolvedModel.model === binding.model
    && receipt.resolvedModel.reasoningEffort === binding.effort
    && review?.decision === 'approve' && review.candidateDigest === candidate && review.runId === runId && review.round === round
    && verification?.runId === runId && verification.round === round && verification.candidateDigest === candidate
    && digest(verification) === state.verificationDigest && verification.results.length === contract.verifyCommands.length);
  const latest = latestCommandReceipts(receipt.commandReceipts);
  for (const [i, cmd] of contract.verifyCommands.entries()) {
    const actual = latest.get(cmd.trim());
    const result = verification.results[i];
    insist(actual?.ok && actual.exitCode === 0 && actual.status === 'completed'
      && result.command === cmd && result.ok && result.exitCode === 0);
  }
  for (const change of tx.changes) {
    validateTarget(ctx, change.path);
    insist(match(change.path, slice.writeScopes) && readRegular(join(bp.workspaceRoot, change.path)).fingerprint === change.after);
    insist(review.coverage.some(c => c.file === change.path && ['inspected','inapplicable'].includes(c.state)));
  }
  const verdict = readVerdict(runDir, round);
  insist(verdict?.decision === 'approve' && verdict.runId === runId && verdict.round === round &&
    verdict.candidateDigest === candidate && digest(verdict) === state.blueprintHandoff);
  const grant = digest(reservation(bp, slice, att));
  return {
    version: 1, grant, binding, author: digest(['catdragon', grant, binding]), round, candidate,
    baseCommit: state.baseCommit, model: receipt.resolvedModel, roundReceipt: digest(receipt),
    sourceVerification: digest(verification), review: digest(review), verdict: digest(verdict),
    before: digest(tx.changes.map(c => [c.path, c.before])), after: digest(tx.changes.map(c => [c.path, c.after])),
    changes: tx.changes,
  };
}

// Accept only one direct CLI command. Wrapper scripts, chained commands, user
// text printed with echo and batch checks do not identify the caller.
export function dragonInvocation(command) {
  const raw = String(command || '').trim();
  if (!raw || /[\r\n;&|<>$\x60]/.test(raw)) return null;
  const tokens = raw.match(/"[^"]*"|'[^']*'|[^\s"']+/g)?.map(s => s.replace(/^(['"])(.*)\1$/, '$2')) || [];
  const base = s => s?.split(/[\\/]/).at(-1)?.toLowerCase();
  if (['node','node.exe'].includes(base(tokens[0]))) {
    if (base(tokens[1]) !== 'catdragon-cli.mjs') return null;
    tokens.splice(0, 2);
  } else if (base(tokens.shift()) !== 'catdragon') return null;
  const operation = tokens.shift();
  if (!['dispatch','resume','apply','approve','rollback'].includes(operation)) return null;
  const flags = Object.create(null);
  while (tokens.length) {
    const flag = tokens.shift();
    if (Object.hasOwn(flags, flag)) return null;
    if (['--json','--verify','--fresh'].includes(flag)) flags[flag] = true;
    else if (['--attempt','--run','--contract','--verdict','--conversation-id','--workspace','--round'].includes(flag)
      && tokens[0] && !tokens[0].startsWith('--')) flags[flag] = tokens.shift();
    else return null;
  }
  return { operation, flags };
}

export function dragonCommandReceipt(command, body) {
  const parsed = dragonInvocation(command);
  if (!parsed?.flags['--json']) return {};
  const json = String(body).replace(/^Command exited with code 0\.?\s*(?:Output:\s*)?/i, '');
  try {
    const result = JSON.parse(json);
    if (result.ok !== true || result.exitCode !== 0 || !isSafeRunId(result.runId)) return {};
    return { dragon: { ...parsed, runId: result.runId, state: result.state,
      candidate: result.candidateDigest, ref: result.deliveryRef } };
  } catch { return {}; }
}

function hostCalls(bp, att, proof, members) {
  const root = members.find(m => m.id === digest(att.rootConversationId));
  const calls = root?.receipts.filter(r => r.name === 'run_command' && r.passed && r.dragon && !r.skipped
    && r.at >= att.requestedAt - 999 && r.dragon.runId === att.runId
    && (!r.cwd || !relative(bp.workspaceRoot, resolve(bp.workspaceRoot, r.cwd)))) || [];
  const dispatch = calls.find(r => r.dragon.operation === 'dispatch' && r.dragon.state === 'IN_REVIEW' &&
    r.dragon.flags['--attempt'] === att.attemptId
    && r.dragon.flags['--conversation-id'] === att.rootConversationId && r.dragon.flags['--contract']);
  const apply = calls.find(r => r.at >= dispatch?.at && r.dragon.operation === 'apply' && r.dragon.state === 'APPLIED'
    && r.dragon.candidate === proof.candidate && r.dragon.flags['--run'] === att.runId && r.dragon.flags['--verify']
    && r.dragon.flags['--verdict']);
  return calls.some(r => r.at >= apply?.at && r.dragon.operation === 'approve' && r.dragon.state === 'APPROVED'
    && r.dragon.flags['--run'] === att.runId && r.dragon.flags['--verdict'] && r.dragon.ref === att.deliveryRef);
}

export function dragonAuthors(bp, phase, slices, options, members) {
  const verified = new Map();
  for (const slice of slices.filter(s => s.executor)) {
    const matches = bp.runtime.attempts.filter(a => a.sliceId === slice.id && a.status !== 'aborted');
    const [att] = matches;
    insist(matches.length === 1 && att.phaseId === phase.id && att.status === 'handed_back' && att.deliveryRef
      && !att.undoPending && !att.needsReconciliation && approvedPlan(bp, options.dataDir));
    insist(att.generation === bp.runtime.generation ? att.rootConversationId === bp.activeConversationId
      : att.generation < bp.runtime.generation && bp.runtime.previousRoots.includes(att.rootConversationId));
    checkReservation(bp, slice, att, options.dataDir);
    const proof = buildDragonProof(bp, slice, att, options, true);
    insist(digest(proof) === att.deliveryRef && digest(readRecord(options.dataDir, 'proof', att.attemptId)) === att.deliveryRef
      && !existsSync(recordPath(options.dataDir, 'revoked', att.attemptId)));
    if (members) insist(hostCalls(bp, att, proof, members), 'DRAGON_HOST_RECEIPT_MISSING');
    verified.set(slice.id, { id: proof.author, files: proof.changes.map(c => c.path) });
  }
  return verified;
}
