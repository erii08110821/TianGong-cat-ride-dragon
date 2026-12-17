// 接力身份只由宿主回执和代际决定。控制权检查先于静默、模型选择和一般质量提醒。
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { reconcileRelayOwnership } from '../../core/relay.mjs';
import { appendEvent } from '../../core/events.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { applyDownstreamInvalidation, getBlueprintBinding, matchPathToScopes, readBlueprint, resolveBlueprintPath,
  syncExecutionBoardFile, updateBlueprint, refreshBlueprintExperience } from '../../core/blueprint.mjs';
import { collectBlueprintReceipts } from '../../core/blueprint-evidence.mjs';
import { readInvocationTranscriptTail } from './live-verification-guard.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 24);
const time = e => Date.parse(e.created_at) || 0;

export function engineeringOwnership(payload, ctx, acknowledge = false) {
  const id = payload?.conversationId;
  if (!id || payload.parentConversationId || (payload.rootConversationId && payload.rootConversationId !== id)) return { role: 'unbound' };
  const status = reconcileRelayOwnership(payload, ctx, { acknowledge });
  if (status.role !== 'retired') return status;
  // 后来的普通对话不继承原工程的免审权。当前工程的实际写锁仍由蓝图按根与路径拦截。
  const entries = readInvocationTranscriptTail(payload, ctx.appDataDir);
  if (entries.some(e => e.type === 'USER_INPUT' && time(e) > status.handoffAt)) return { ...status, newTurn: true };
  return status;
}

export function engineeringToolRestriction(payload, ctx, tool, args) {
  const state = engineeringOwnership(payload, ctx);
  if (state.role !== 'pending' && state.role !== 'retired') return null;
  if (tool === 'swarm' && ['list', 'status', 'inspect'].includes(args.action)) return null;
  if (['read_file', 'grep_search', 'list_dir', 'find_by_name', 'read_board'].includes(tool)) return null;
  if (tool === 'run_command') {
    const command = String(args.CommandLine ?? args.command ?? '').trim();
    if (!/[\r\n;|&<>`$]/.test(command)) {
      if (/^git\s+status(?:\s+--(?:short|branch|porcelain(?:=v[12])?))*$/i.test(command)) return null;
      if (/^node\s+"?[^"\r\n]*[\\/](?:relay-cli\.mjs"?\s+(?:status|reconcile)|blueprint-cli\.mjs"?\s+(?:status|validate|pause|resume))(?:\s|$)/i.test(command)) return null;
    }
  }
  if (state.newTurn && tool !== 'swarm' && tool !== 'invoke_subagent' && tool !== 'run_workflow') return null;
  return { decision: 'deny', reason: state.message || '本工程已交由后继会话负责。旧会话不得继续派工、提交或修改交接成果。' };
}

// 迟到的真实写入不在旧根重启审改。将责任交还当前根；无法定位时保守扩大范围。
export function recordLateWrites(payload, ctx, ownership) {
  const { workspaceRoot, handoffAt, activeConversationId } = ownership;
  const entries = readInvocationTranscriptTail(payload, ctx.appDataDir);
  const paths = collectBlueprintReceipts(entries, workspaceRoot).filter(r => r.passed && (r.completedAt || r.at) > handoffAt &&
    /(?:write_file|edit_file|write_to_file|patch_file|apply_patch|apply_edits|replace_file_content)/i.test(r.name))
    .map(r => r.path).filter(p => !p || !p.startsWith('.tiangong/'));
  if (!paths.length) return;
  const key = `${payload.conversationId}::lateWrite::${hash([handoffAt, paths])}`;
  if (getStateKey(key, ctx)) return;
  const path = resolveBlueprintPath(activeConversationId, { ...ctx, workspaceRoot });
  const reason = '交棒后发现旧会话迟到写入，须核实合流和受影响验收';
  const changed = updateBlueprint(path, bp => {
    if (!bp || bp.activeConversationId !== activeConversationId || !bp.runtime.previousRoots.includes(payload.conversationId)) return null;
    const slices = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
    const affected = new Set();
    for (const p of paths) {
      const hit = p && slices.filter(s => matchPathToScopes(p, [...s.writeScopes, ...s.inputs]));
      for (const s of hit?.length ? hit : slices) affected.add(s);
    }
    for (const s of affected) {
      const ev = bp.runtime.sliceEvidence[s.id];
      if (ev) Object.assign(ev, { invalidated: true, invalidatedAt: ctx.now, invalidationReason: reason });
      if (s.status === 'accepted') s.status = 'in_review';
      applyDownstreamInvalidation(bp, { changedSliceId: s.id, now: ctx.now, reason });
    }
    bp.updatedAt = ctx.now;
    return { blueprint: bp };
  });
  if (!changed.updated) return;
  refreshBlueprintExperience(changed.blueprint, ctx);
  syncExecutionBoardFile(changed.blueprint);
  markStateKey(key, { recorded: true }, ctx);
  markStateKey(`${activeConversationId}::lateWriteNotice`, { at: ctx.now, reason }, ctx);
  appendEvent({ ts: ctx.now, event: 'Stop', rule: 'relay_late_write', action: 'inject', conversationId: activeConversationId,
    target: '跨棒写入', reason }, ctx);
}

export function currentEngineering(payload, ctx) {
  const id = payload.conversationId;
  const binding = getBlueprintBinding(id, ctx);
  const root = binding?.workspaceRoot || payload.workspacePaths?.[0] || payload.workspaceRoot || payload.cwd;
  if (!root) return null;
  const bp = readBlueprint(resolveBlueprintPath(id, { ...ctx, workspaceRoot: root }));
  if (!bp || bp.kind !== 'engineering' || bp.activeConversationId !== id || relative(resolve(root), resolve(bp.workspaceRoot))) return null;
  return bp;
}

// 只在开局按已有会话尾部判断重复读取；分页、多段查阅和明确逐份阅读不触发拦截。
export function openingReadHint(bp, payload, ctx, tokens = 0) {
  if (!bp?.runtime || bp.paused || bp.activeConversationId !== payload.conversationId ||
      !['ready','executing'].includes(bp.status) || bp.runtime.attempts.some(a => a.generation === bp.runtime.generation &&
        ['confirmed','handed_back','retired'].includes(a.status))) return '';
  const key = payload.conversationId + '::openingRead::' + hash([bp.id, bp.createdAt, bp.runtime.generation]);
  const threshold = ctx.settings?.modules?.quotaGuard?.sessionRelay?.ctxThresholdTokens;
  const high = threshold > 0 && tokens >= threshold;
  const state = getStateKey(key, ctx);
  if (state?.high || (state && !high)) return '';
  const entries = readInvocationTranscriptTail(payload, ctx.appDataDir);
  const seen = new Set();
  let repeat = 0;
  for (const e of entries) for (const call of e.tool_calls || []) {
    if (call.name !== 'read_file' || !call.args?.Path) continue;
    const { toolSummary, ...args } = call.args;
    const id = hash(args);
    if (seen.has(id)) repeat++;
    seen.add(id);
  }
  if (!high && repeat < 2) return '';
  markStateKey(key, { high }, ctx);
  return (high ? '首次有效派工前上下文已达预防水位。' : '开局存在相同范围的重复读取请求。') +
    '核对必读范围和已有证据，停止无关通扫，按职责分配局部核实。必读无法容纳时明确报告冲突，禁止连续空换棒；不放宽配额、暂停或硬上限。';
}

export function engineeringReminderKey(bp, gaps) {
  return `${bp.activeConversationId}::blueprintStopGate::${hash([bp.id, bp.approvalHash, bp.runtime?.generation,
    bp.phases.map(p => p.checkpoint?.digest), Object.values(bp.runtime?.sliceEvidence || {}).map(e => [e.outputDigest, e.reviewStatus, e.invalidated]), gaps])}`;
}
