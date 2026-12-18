// The host owns approval, scheduling, attempt leases, evidence and recovery.
// Only small synchronous transitions hold the blueprint lock. Never run the
// adapter, write business files or wait for a verifier while holding it.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeBlueprintHash, findBlueprintSlice, getBlueprintBinding, getBlueprintSchedule,
  matchPathToScopes, normalizeScopePath, readBlueprint, syncExecutionBoardFile, updateBlueprint, validateBlueprint,
} from '../../core/blueprint.mjs';
import { checkSliceDelivery, verifyStoredDelivery } from '../../core/blueprint-evidence.mjs';
import { applyDownstreamInvalidation, collectBlueprintGraph } from '../../core/blueprint-graph.mjs';
import { dispatchInputs, capacityError } from '../../core/engineering-runtime.mjs';
import {
  approvedPlan, boundRun, buildDragonProof, checkReservation, dragonInvocation,
  hasBinding, insist, issueRecord, reservation,
} from '../../core/dragon-proof.mjs';
import { readConversationFamilySummaries } from '../../core/antigravity-db.mjs';
import { getRepoTiangongPath } from '../../core/repo-tiangong.mjs';
import { getWorkspaceRelayStatePath, readRelayState } from '../../core/relay.mjs';
import { getPluginDataDir, loadSettings } from '../../core/settings.mjs';
import { resolveEffectiveSettings } from '../../core/project-policy.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { isTrustedEntry, readRunState } from '../../../packages/cat-ride-dragon/src/store.mjs';
import { digest } from '../../../packages/cat-ride-dragon/src/worktree.mjs';

const live = a => ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status);
const same = (a, b) => a && b && !relative(realpathSync(a), realpathSync(b));
const scopes = list => [...new Set(list.map(normalizeScopePath))].sort();
const denied = error => ({ ok: false, code: /^DRAGON_[A-Z_]+$/.test(error?.message)
  ? error.message : 'DRAGON_AUTHORIZATION_UNAVAILABLE', message: '请核对当前工程根、审批、切片授权与外部运行记录。' });

function hostContext(opts, release = false) {
  const { workspaceRoot, conversationId, hostConversationId, appDataDir, now = Date.now() } = opts;
  const dataDir = getPluginDataDir(opts.dataDir);
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  const path = getRepoTiangongPath(workspaceRoot, 'blueprint');
  insist(hostConversationId && hostConversationId === conversationId && binding?.engineeringId
    && same(binding.workspaceRoot, workspaceRoot) && same(binding.blueprintPath, path)
    && !relative(realpathSync(path), path), 'DRAGON_ROOT_MISMATCH');
  const root = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 })
    .find(row => row.conversationId === conversationId);
  insist(root?.projectId && !root.parentConversationId && !root.killed && !root.isForked && root.workspaceUris.length === 1
    && same(fileURLToPath(root.workspaceUris[0]), workspaceRoot), 'DRAGON_HOST_MISMATCH');
  const settings = resolveEffectiveSettings(loadSettings({ dataDir }), workspaceRoot, { dataDir, now, emitEvents: false });
  const policy = settings.modules.catRideDragon;
  if (!release) {
    insist(settings.enabled && policy.enabled && policy.syncBlueprint && policy.defaultSandbox === 'workspace-write'
      && policy.defaultWorkspaceMode !== 'patch-only', 'DRAGON_DISABLED');
    insist(isTrustedEntry(dataDir, workspaceHash(workspaceRoot)), 'DRAGON_UNTRUSTED');
  }
  return { ...opts, dataDir, binding, path, settings, policy, now, match: matchPathToScopes };
}

function currentPlan(bp, ctx, release = false) {
  const { binding, workspaceRoot, conversationId, dataDir } = ctx;
  insist(bp?.version === 3 && bp.kind === 'engineering' && bp.orchestration && bp.id === binding.engineeringId
    && bp.runtime.generation === binding.generation && bp.activeConversationId === conversationId
    && same(bp.workspaceRoot, workspaceRoot) && bp.runtime.coordinatorWriteLocked
    && ['ready','executing'].includes(bp.status) && (release || !bp.paused)
    && bp.approvalHash === computeBlueprintHash(bp) && validateBlueprint(bp).ok && approvedPlan(bp, dataDir),
  'DRAGON_PLAN_CHANGED');
  if (bp.relay.linked) {
    const relay = readRelayState(getWorkspaceRelayStatePath(workspaceRoot));
    insist(relay?.enabled && !relay.pendingHandoff && !relay.hardStopped
      && relay.activeConversationId === conversationId && same(relay.workspaceRoot, workspaceRoot), 'DRAGON_HANDOFF');
  }
}

function resources(bp, slice, att, release = false) {
  for (const key of slice.resources) {
    const holder = bp.runtime.activeResources[key];
    if (release) {
      insist(holder?.attemptId === att.attemptId && holder.holderId === slice.id, 'DRAGON_RESOURCE_CONFLICT');
      delete bp.runtime.activeResources[key];
    } else {
      insist(!holder, 'DRAGON_RESOURCE_CONFLICT');
      bp.runtime.activeResources[key] = { holderType: 'attempt', holderId: slice.id, owner: slice.owner,
        attemptId: att.attemptId, acquiredAt: att.requestedAt, status: 'active' };
    }
  }
}

// Re-evaluate readiness without just our own lease. All other locks, graph
// dependencies, read/write conflicts and stored prerequisite evidence remain.
function ready(bp, slice, ctx, att, inputs) {
  const copy = structuredClone(bp);
  const item = findBlueprintSlice(copy, slice.id);
  if (att) {
    copy.runtime.attempts = copy.runtime.attempts.filter(a => a.attemptId !== att.attemptId);
    if (live(att)) resources(copy, slice, att, true);
    item.slice.status = 'pending';
  }
  const schedule = getBlueprintSchedule(copy);
  insist(!schedule.globalBlockReason && schedule.ready.some(s => s.id === slice.id)
    && !capacityError(copy, schedule, inputs, [{ slice: item.slice, mode: 'implement' }]), 'DRAGON_NOT_READY');
  const graph = collectBlueprintGraph(copy);
  const required = new Set();
  function visit(s) {
    const phase = findBlueprintSlice(copy, s.id).phase;
    const deps = [...s.dependsOn];
    for (const token of [...s.requires, ...(s.kind === 'freeze' ? [] : phase.requires || [])]) {
      const [kind, id] = token.split(':');
      if (kind === 'accepted') deps.push(id);
      if (kind === 'landed') deps.push(...graph.phasesById.get(id).sliceIds);
      if (kind === 'contract') for (const producer of graph.contractProducers.get(id) || []) {
        if (producer.type === 'slice') deps.push(producer.id);
      }
    }
    for (const id of deps) if (!required.has(id)) {
      required.add(id);
      visit(graph.slicesById.get(id).slice);
    }
  }
  visit(slice);
  if (required.size) insist(verifyStoredDelivery(copy, { ...ctx, sliceIds: required }).ok, 'DRAGON_STALE_DEPENDENCY');
}

function inspect(bp, att, ctx, release = false) {
  const { phase, slice } = findBlueprintSlice(bp, att.sliceId);
  insist(att.rootConversationId === ctx.conversationId && att.generation === bp.runtime.generation
    && att.phaseId === phase.id && !att.needsReconciliation && phase.status === 'in_progress'
    && bp.runtime.attempts.filter(a => a.attemptId === att.attemptId).length === 1
    && !bp.runtime.attempts.some(a => a !== att && a.sliceId === slice.id && live(a)), 'DRAGON_STALE_ATTEMPT');
  checkReservation(bp, slice, att, ctx.dataDir);
  if (live(att)) {
    insist(slice.status === 'in_progress', 'DRAGON_STALE_ATTEMPT');
    for (const k of slice.resources) {
      const h = bp.runtime.activeResources[k];
      insist(h?.attemptId === att.attemptId && h.holderId === slice.id && h.status === 'active'
        && h.owner === slice.owner && h.holderType === 'attempt', 'DRAGON_RESOURCE_CONFLICT');
    }
    if (!release) ready(bp, slice, ctx, att);
  }
  return { slice, phase };
}

function transact(ctx, operation) {
  const result = updateBlueprint(ctx.path, bp => {
    const meta = operation(bp);
    if (meta.unchanged) return { meta };
    bp.updatedAt = ctx.now;
    return { blueprint: bp, meta };
  });
  if (!result.meta?.ok) return result.meta || denied();
  if (result.updated) syncExecutionBoardFile(result.blueprint);
  return result.meta;
}

export function reserveDragon(opts) {
  try {
    const ctx = hostContext(opts);
    const inputs = dispatchInputs(readBlueprint(ctx.path), ctx);
    return transact(ctx, bp => {
      currentPlan(bp, ctx);
      const { phase, slice } = findBlueprintSlice(bp, opts.sliceId) || {};
      insist(slice?.executor === 'catdragon' && slice.kind === 'implementation', 'DRAGON_SLICE_REQUIRED');
      const existing = bp.runtime.attempts.find(a => a.sliceId === slice.id && live(a));
      if (existing) {
        inspect(bp, existing, ctx);
        insist(existing.status === 'reserved' && !existing.runId && !hasBinding(ctx.dataDir, existing.attemptId),
          'DRAGON_ALREADY_BOUND');
        return { ok: true, unchanged: true, attemptId: existing.attemptId };
      }
      insist(slice.status === 'pending' && !bp.runtime.attempts.some(a => a.sliceId === slice.id &&
        a.status !== 'aborted'), 'DRAGON_NOT_READY');
      ready(bp, slice, ctx, null, inputs);
      const att = {
        attemptId: 'dragon-' + randomUUID(), executor: 'catdragon', mode: 'implement', status: 'reserved',
        phaseId: phase.id, sliceId: slice.id, plannedOwner: slice.owner, rootConversationId: ctx.conversationId,
        generation: bp.runtime.generation, approvalHash: bp.approvalHash, model: ctx.policy.defaultModel || '',
        writeScopes: slice.writeScopes, inputs: slice.inputs, resources: slice.resources, requestedAt: ctx.now,
      };
      resources(bp, slice, att);
      issueRecord(ctx.dataDir, 'grant', att.attemptId, reservation(bp, slice, att));
      bp.runtime.attempts.push(att);
      slice.status = phase.status = phase.stages.build.status = 'in_progress';
      bp.status = 'executing';
      return { ok: true, attemptId: att.attemptId };
    });
  } catch (error) { return denied(error); }
}

function abort(bp, att, slice, ctx) {
  resources(bp, slice, att, true);
  att.status = 'aborted';
  att.endedAt = ctx.now;
  slice.status = 'pending';
  return { ok: true, attemptId: att.attemptId };
}

export function abortDragonReservation(opts) {
  try {
    const ctx = hostContext(opts, true);
    return transact(ctx, bp => {
      currentPlan(bp, ctx, true);
      const att = bp.runtime.attempts.find(a => a.attemptId === opts.attemptId);
      const { slice } = inspect(bp, att, ctx, true);
      insist(att.status === 'reserved' && !att.runId && !hasBinding(ctx.dataDir, att.attemptId), 'DRAGON_ALREADY_BOUND');
      return abort(bp, att, slice, ctx);
    });
  } catch (error) { return denied(error); }
}

function verifyContract(ctx, att, slice, opts) {
  const { contract, model, state } = opts;
  const { policy } = ctx;
  insist(contract.conversationId === ctx.conversationId && contract.sliceId === slice.id
    && contract.workspaceMode === 'worktree' && contract.sandbox === 'workspace-write'
    && digest(scopes(contract.writeScopes)) === digest(scopes(slice.writeScopes))
    && contract.verifyCommands.includes(slice.verifyCmd)
    && slice.inputs.every(input => [...contract.contextFiles, ...contract.readOnlyScopes].includes(input)),
  'DRAGON_CONTRACT_MISMATCH');
  insist(!att.undoPending || opts.rollback, 'DRAGON_UNDO_PENDING');
  if (opts.changes) for (const file of opts.changes) {
    insist(matchPathToScopes(file.path, slice.writeScopes), 'DRAGON_PATH_DENIED');
  }
  const identity = model || boundRun(ctx.dataDir, att);
  const effort = identity.reasoningEffort ?? identity.effort;
  insist(identity.model && (policy.defaultModel || '') === att.model && (!att.model || att.model === identity.model)
    && (!policy.defaultModel || policy.defaultModel === identity.model)
    && (!policy.defaultReasoningEffort || policy.defaultReasoningEffort === effort), 'DRAGON_MODEL_MISMATCH');
  if (state?.blueprint) {
    const active = boundRun(ctx.dataDir, att);
    insist(state.runId === att.runId && contract.runId === att.runId && active.contractDigest === digest(contract)
      && active.model === identity.model && active.effort === effort
      && digest(state.blueprint) === digest(contract.blueprint), 'DRAGON_RUN_MISMATCH');
  }
}

function handBack(bp, att, phase, slice, ctx) {
  const proof = buildDragonProof(bp, slice, att, ctx);
  const deliveryRef = digest(proof);
  if (att.status === 'handed_back') {
    insist(att.deliveryRef === deliveryRef);
    return { ok: true, deliveryRef, unchanged: true };
  }
  issueRecord(ctx.dataDir, 'proof', att.attemptId, proof);
  const cp = checkSliceDelivery(bp, phase, slice, 'checkpoint', ctx);
  insist(cp.ok && digest([...cp.scopedFiles].sort()) === digest(proof.changes.map(c => c.path).sort()), 'DRAGON_SNAPSHOT_MISMATCH');
  bp.runtime.sliceEvidence[slice.id] = { outputDigest: cp.scopedDigest, verifyCmd: slice.verifyCmd,
    reviewStatus: 'in_review', verifyPassed: false, receiptRef: '', reviewers: [], authors: [],
    repairs: cp.checkpoint.repairs, generation: att.generation, invalidated: false };
  resources(bp, slice, att, true);
  Object.assign(att, { status: 'handed_back', deliveryRef, snapshotAfter: cp.scopedDigest, endedAt: ctx.now });
  slice.status = 'in_review';
  return { ok: true, deliveryRef };
}

function action(bp, ctx, op, opts) {
  const release = op === 'abort';
  currentPlan(bp, ctx, release);
  const att = bp.runtime.attempts.find(a => a.attemptId === opts.attemptId);
  insist(att && att.approvalHash === bp.approvalHash, 'DRAGON_STALE_ATTEMPT');
  const { slice, phase } = inspect(bp, att, ctx, release);
  const { contract, state } = opts;
  if (release) {
    const stopped = readRunState(ctx.dataDir, workspaceHash(bp.workspaceRoot), att.runId);
    insist(stopped?.state === 'ROLLED_BACK' && stopped.blueprint?.attemptId === att.attemptId && !stopped.applied
      && stopped.runId === state.runId && ['confirmed', 'aborted'].includes(att.status)
      && (!stopped.writebackDigest || att.undoPending) && boundRun(ctx.dataDir, att).contractDigest === digest(contract));
    if (att.status === 'aborted') return { ok: true, unchanged: true };
    return abort(bp, att, slice, ctx);
  }
  if (op === 'probe' || op === 'bind') {
    insist(att.status === 'reserved' && !att.runId && !hasBinding(ctx.dataDir, att.attemptId), 'DRAGON_ALREADY_BOUND');
    if (op === 'probe') return { ok: true };
    verifyContract(ctx, att, slice, opts);
    const blueprint = { attemptId: att.attemptId, approvalHash: bp.approvalHash, generation: att.generation,
      id: bp.id, sliceId: slice.id };
    const binding = { attemptId: att.attemptId, runId: contract.runId, model: opts.model.model,
      effort: opts.model.reasoningEffort, contractDigest: digest({ ...contract, blueprint }) };
    issueRecord(ctx.dataDir, 'binding', att.attemptId, binding);
    Object.assign(att, { status: 'confirmed', confirmedAt: ctx.now, runId: contract.runId });
    return { ok: true, blueprint };
  }
  insist(att.status === 'confirmed' || (att.status === 'handed_back' &&
    (opts.rollback || op === 'deliver' || op === 'replay' || op === 'check' && state.applied)), 'DRAGON_STALE_ATTEMPT');
  verifyContract(ctx, att, slice, opts);
  if (op === 'deliver') return handBack(bp, att, phase, slice, ctx);
  if (op === 'replay') {
    insist(att.status === 'handed_back' && att.deliveryRef === state.blueprintDelivery
      && digest(buildDragonProof(bp, slice, att, ctx, true)) === att.deliveryRef);
    return { ok: true, deliveryRef: att.deliveryRef };
  }
  if (op === 'prepareUndo') {
    if (att.status === 'handed_back') {
      insist(slice.status === 'in_review' || slice.status === 'accepted');
      ready(bp, slice, ctx, att);
      resources(bp, slice, att);
      applyDownstreamInvalidation(bp, { changedSliceId: slice.id, now: ctx.now });
      bp.runtime.sliceEvidence[slice.id] = { invalidated: true, reviewStatus: 'revoked', verifyPassed: false };
      phase.stages.build.status = slice.status = 'in_progress';
      phase.stages.review.status = phase.stages.verify.status = 'pending';
      phase.stages.review.cleanZero = false;
      delete phase.checkpoint;
      att.status = 'confirmed';
    }
    issueRecord(ctx.dataDir, 'revoked', att.attemptId, { runId: att.runId });
    att.undoPending = true;
  }
  return { ok: true };
}

export function dragonAction(op, opts) {
  try {
    const ctx = hostContext({ ...opts, workspaceRoot: opts.contract.workspace }, op === 'abort');
    const execute = bp => action(bp, ctx, op, opts);
    return ['bind','deliver','abort','prepareUndo'].includes(op)
      ? transact(ctx, execute) : execute(readBlueprint(ctx.path));
  } catch (error) { return denied(error); }
}

// A positive hook preflight merely lets the CLI perform its own full checks.
export function dragonHookAllowed(bp, command, ctx) {
  try {
    const call = dragonInvocation(command);
    if (!call) return false;
    const { flags, operation } = call;
    if (flags['--conversation-id'] && flags['--conversation-id'] !== ctx.conversationId) return false;
    const att = bp.runtime.attempts.find(a => a.executor === 'catdragon' && (operation === 'dispatch'
      ? a.attemptId === flags['--attempt'] && a.status === 'reserved' && flags['--conversation-id'] === ctx.conversationId
      : a.runId && a.runId === flags['--run'] && a.status === 'confirmed'));
    if (!att || bp.paused || bp.version !== 3 || bp.approvalHash !== computeBlueprintHash(bp)
      || bp.activeConversationId !== ctx.conversationId || att.generation !== bp.runtime.generation
      || att.rootConversationId !== ctx.conversationId || att.needsReconciliation) return false;
    const binding = getBlueprintBinding(ctx.conversationId, ctx);
    if (binding?.engineeringId !== bp.id || binding.generation !== bp.runtime.generation
      || !same(binding.workspaceRoot, bp.workspaceRoot)) return false;
    checkReservation(bp, findBlueprintSlice(bp, att.sliceId).slice, att, ctx.dataDir);
    return operation === 'dispatch' ? !hasBinding(ctx.dataDir, att.attemptId) : Boolean(boundRun(ctx.dataDir, att));
  } catch { return false; }
}
