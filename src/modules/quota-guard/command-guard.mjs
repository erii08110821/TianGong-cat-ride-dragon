/** §6.4 命令守卫。只由主会话或 invoke_subagent 的 run_command 钩子调用。 */
import { createHash, randomBytes } from 'node:crypto';
import { withFileLockSync } from '../../core/atomic-fs.mjs';
import { guardCommandHash, learnGuardPatterns } from '../../core/command-guard.mjs';
import { guardPermitBatch, guardPermitHash, hasGuardPermit, normalizeApprovedGuard } from '../../core/command-guard-permit.mjs';
import { guardGroupCalibration } from '../../core/guard-calibration.mjs';
import { DELIVERY_HOST_ID } from '../../core/evolution-contract.mjs';
import { appendPendingSignal, getPendingSignalsPath, safeSignalIdentifier } from '../../core/friction-log.mjs';
import { isSafeConversationId } from '../../core/insights-contract.mjs';
import { hostAllows, renderReminderBlock } from '../../core/memory-delivery-format.mjs';
import { getStatePath, updateStateKey } from '../../core/state.mjs';
import { assertManagedFile } from '../../core/tiangong-home.mjs';

import { guardCorrection } from './command-retry.mjs';

const PASS_TTL_MS = 10 * 60_000;
const MAX_PENDING = 32;
const MAX_WARNED = 400;
const HOOK_BUDGET_MS = 120;
const SIGNAL_LOCK_BUDGET_MS = 60;
const digest = value => createHash('sha256').update(value).digest('hex');
const validId = id => isSafeConversationId(id) && id === safeSignalIdentifier(id);

function blockReason(blocks, ticket, base) {
  const deny = blocks.some(item => item.guard.mode === 'deny');
  const lines = ['【天工命令守卫·' + (deny ? 'deny' : 'warn') + '】本次 run_command 已拦截。'];
  for (const { entry, patterns } of blocks) {
    // 不从来自旧索引的任意文件路径取全文。各段文字在 renderReminderBlock 中先脱敏再截断。
    lines.push(renderReminderBlock(entry, { body: entry.bodyFull || entry.guidance }, { maxChars: 400 }));
    for (const guidance of new Set(patterns.map(guardCorrection))) lines.push(guidance);
  }
  if (base.reason) lines.push(base.reason);
  lines.push(deny ? '请按上面的写法改写，直接重发仍会拦截。' : '请改写后再执行，warn 在本会话只提醒一次。');
  lines.push('确需原样执行时，请用户在本会话单独发送 #allow-guard-' + ticket +
    '，10 分钟内只放行相同工作目录的这条命令一次。');
  return lines.join('\n');
}

function candidate(entry, scope) {
  if (entry.tier !== 'T3' || entry.sourceType !== 'native' || entry.memoryType !== 'lesson' || !hostAllows(entry)) return null;
  const guard = normalizeApprovedGuard(entry.guard);
  if (!guard) return null;
  if (entry.scope === 'global') return guard.workspaceHash ? null : guard;
  return entry.scope === 'project_private' && scope.wsHash && guard.workspaceHash === scope.wsHash ? guard : null;
}

// worker 不触发守卫，只把已批准的经验纳入派工时现有的宿主命令经验名额。
export function guardDispatchEntries(entries, scope, ctx) {
  const available = new Map();
  for (const entry of entries) {
    const guard = candidate(entry, scope);
    if (guard && !available.has(entry.id) && hasGuardPermit(entry.id, guard, ctx)) {
      available.set(entry.id, { ...entry, commands: guard.patterns, hosts: [DELIVERY_HOST_ID] });
    }
  }
  return [...available.values()];
}

function evaluateHits(entries, command, commandHash, scope, expired, ctx) {
  if (!entries.length || expired()) return [];
  const observed = new Set(learnGuardPatterns(command));
  if (!observed.size) return [];
  const hits = [];
  const warnings = [];
  for (const entry of entries) {
    if (expired()) return [];
    const guard = candidate(entry, scope);
    if (!guard) continue;
    if (guard.mode === 'warn') warnings.push({ id: entry.id, guard });
    if (guard.excluded.includes(commandHash)) continue;
    const patterns = guard.patterns.filter(p => observed.has(p));
    if (patterns.length) hits.push({ entry, guard, patterns });
  }
  // 升级后首次维护前也可能读到旧组合。只有索引组合超线时才额外查许可，排除失效的旧版本。
  if (warnings.length > 1 && hits.some(h => h.guard.mode === 'warn') &&
      !guardGroupCalibration(warnings.map(w => w.guard))?.warn) {
    const active = [];
    for (const { id, guard } of warnings) {
      if (expired()) return [];
      if (hasGuardPermit(id, guard, ctx)) active.push(guard);
    }
    if (!guardGroupCalibration(active)?.warn) return hits.filter(h => h.guard.mode === 'deny');
  }
  return hits;
}

function decide(prev, { hits, commandHash, input, now, base }) {
  const warned = new Set(Array.isArray(prev?.warned) ? prev.warned.filter(id => /^[a-f0-9]{32}$/.test(id)) : []);
  const pending = (Array.isArray(prev?.pending) ? prev.pending : []).filter(p =>
    p?.expires > now && p.expires <= now + PASS_TTL_MS && /^[a-f0-9]{64}$/.test(p.key) && /^[a-f0-9]{16}$/.test(p.ticket));
  // 一张票只对应此次命中的整组审批。不能将一条命令的授权用于另一条、另一项目或重批后的守卫。
  const group = hits.map(h => h.batch).sort();
  const key = digest(JSON.stringify([commandHash, group]));
  const permit = pending.find(p => p.key === key);
  const explicit = permit && input === '#allow-guard-' + permit.ticket;
  const blocks = hits.filter(h => h.guard.mode === 'deny' || !warned.has(h.guard.guardId));
  const action = { blocks: [], result: base, passKind: '' };
  if (base.decision !== 'deny' && (explicit || !blocks.length && permit)) {
    action.passKind = explicit ? 'once' : 'retry';
    pending.splice(pending.indexOf(permit), 1);
  } else if (blocks.length) {
    action.blocks = blocks;
    const ticket = permit?.ticket || randomBytes(8).toString('hex');
    if (!permit) pending.push({ key, ticket, expires: now + PASS_TTL_MS });
    for (const h of blocks) if (h.guard.mode === 'warn') warned.add(h.guard.guardId);
    action.result = { decision: 'deny', reason: blockReason(blocks, ticket, base) };
  }
  return { action, state: { warned: [...warned].slice(-MAX_WARNED), pending: pending.slice(-MAX_PENDING) } };
}

function commitDecision(input, dataDir, expired) {
  const key = input.identity.conversationId + '::commandGuard';
  const path = getStatePath(dataDir, key);
  const lock = path + '.guard.lock';
  assertManagedFile(dataDir, lock);
  // 以会话短锁串行化竞争同一张票的钩子。状态文件本身仍走共享原子更新，并检查普通送达写入的竞争。
  return withFileLockSync(lock, () => {
    // 同一全局编号可能出现在两份索引。先核实许可再按编号去重，避免旧版本遮蔽新版本。
    const permitted = new Map();
    for (const hit of input.hits) {
      if (expired()) return null;
      const id = hit.entry.id;
      if (permitted.has(id)) continue;
      const batch = guardPermitBatch(id, hit.guard, { dataDir });
      if (batch) permitted.set(id, { ...hit, batch });
    }
    const hits = [...permitted.values()];
    if (!hits.length || expired()) return null;
    for (let attempt = 0; attempt < 3 && !expired(); attempt++) {
      let result;
      const written = updateStateKey(key, prev => {
        result = decide(prev, { ...input, hits });
        return result.state;
      }, { dataDir, now: input.now, overBudget: expired });
      if (written) return { ...result.action, hits };
    }
    return null;
  }, { timeoutMs: 80 });
}

function recordHits(decision, input, callId, dataDir) {
  const { identity, scope, now, commandHash } = input;
  const callHash = callId == null || callId === '' ? '' : digest(String(callId));
  const receipt = randomBytes(12).toString('hex');
  const file = getPendingSignalsPath(dataDir);
  const deadline = performance.now() + SIGNAL_LOCK_BUDGET_MS;
  for (const { entry, guard, patterns, batch } of decision.hits) {
    const blocked = decision.blocks.some(b => b.entry.id === entry.id);
    const guardAction = blocked ? 'guard_block' : decision.passKind ? 'guard_pass' : '';
    // 只有放行与真实拦截才是对应动作；warn 提醒后命中其它命令只记送达，不能拿它收窄。
    const payload = {
      channel: 'guard', ids: [entry.id], isSubsession: identity.isSubsession,
      parentConversationId: identity.isSubsession && validId(identity.rootConversationId) ? identity.rootConversationId : '',
      mode: guard.mode, guardId: guard.guardId, permitHash: guardPermitHash(batch), patterns, commandHash, callHash,
      guardAction, passKind: decision.passKind
    };
    assertManagedFile(dataDir, file);
    assertManagedFile(dataDir, file + '.lock');
    // 同一命令的所有命中共用争锁时间。超时后不因命中条数线性增加等待。
    const result = appendPendingSignal({
      ts: now, signalType: 'memory_delivery', conversationId: identity.conversationId,
      workspaceHash: scope.wsHash, target: 'guard', fingerprint: 'guard:' + receipt + ':' + entry.id, payload
    }, { dataDir, timeoutMs: Math.max(0, deadline - performance.now()) });
    if (!result.ok) break;
  }
}

export function applyCommandGuards(payload, ctx, base, identity, scope, getEntries) {
  try {
    if (!validId(identity.conversationId) || payload.toolCall?.name?.trim().toLowerCase() !== 'run_command') return base;
    const args = payload.toolCall.args || {};
    const command = args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? args.cmd ?? args.script;
    const cwd = args.Cwd ?? args.cwd ?? '';
    if (typeof command !== 'string' || command.length > 128 * 1024 || typeof cwd !== 'string' || !command.trim()) return base;
    const clock = ctx.perfNow || (() => performance.now());
    const start = clock();
    const expired = () => clock() - start > HOOK_BUDGET_MS;
    const commandHash = guardCommandHash(command, cwd, scope.wsHash);
    const hits = evaluateHits(getEntries(), command, commandHash, scope, expired, ctx);
    if (!hits.length || expired()) return base;
    const input = { hits, commandHash, scope, identity, base, now: ctx.now || Date.now(),
      input: String(payload.lastUserInput || '').trim() };
    const decision = commitDecision(input, ctx.dataDir, expired);
    if (!decision) return base;
    const callId = payload.toolCall.id ?? payload.toolCall.toolCallId ?? payload.toolCall.tool_call_id ?? payload.toolCallId;
    try { recordHits(decision, input, callId, ctx.dataDir); } catch { /* 独立的记账故障不改变已提交决定 */ }
    return decision.result;
  } catch { return base; }
}
