/**
 * W2 离线回放（开发工具，输入与明细只留在本机）。
 * node scripts/replay-memory-evolution.mjs --snapshot <旧库单文件副本> --samples <复发清单>
 *   --app-data-dir <会话摘要及转录副本> --out <新目录> [--pool <匿名命令投影>] [--phases]
 * --phases 单列 24 个 UTC 整点。--forward 穷举首次部署边界，之后仍每 24 小时调整。
 * --review 在撤销验证之前，用该时点的真实账本导出复审候选，独立列示，不模拟模型判断或用户审批。
 * 两项试验均单列，不改变固定日程的判据与退出码。
 * 只接受独立的 v1 快照。按目标全局记忆核验，不从宿主目录加载个人配置或其他记忆。
 * 退出 0 表示固定日程达到三项指标，1 表示证据不足或指标未达，2 表示无法完整回放。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, lstatSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseLosslessJson } from '../src/core/checked-json.mjs';
import { redactDatabaseSecrets, scanDatabaseSecrets } from '../src/core/secret-scan.mjs';
import { isSafeConversationId, unwrapJsonString } from '../src/core/insights-contract.mjs';
import { assertManagedFile } from '../src/core/tiangong-home.mjs';
import { redactCredentialsDeep } from '../src/core/privacy-redact.mjs';
import { DISPATCH_BRIEF_MARKER, SESSION_START_HEADER, matchCommandPattern } from '../src/core/memory-delivery-format.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { GLOBAL_MEMORY_INDEX_KEY } from '../src/core/evolution-contract.mjs';
import { deriveSignalCluster } from '../src/core/evolution-scan.mjs';
import { extractToolCallsFromEntry, extractTranscriptFrictionSignals, sanitizeSessionState } from '../src/core/friction-collector.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import * as store from '../src/core/evolution-store.mjs';
import { rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import {
  applyMemoryDeliveryPreToolUse, collectLastStepCommandErrors, evaluateMemoryDeliveryPreInvocation
} from '../src/modules/quota-guard/memory-delivery.mjs';

const DAY = 86400000;
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const time = entry => entry.ts ?? Date.parse(entry.created_at || entry.timestamp);
const unique = items => new Set(items).size;
const key = t => t.kind + '\0' + t.value;
const isId = id => Number.isSafeInteger(id) && id > 0;

class ReplayError extends Error {}
function requireFact(condition, message) {
  if (!condition) throw new ReplayError(message);
}

function readBytes(file, root = dirname(file)) {
  const st = assertManagedFile(root, file);
  requireFact(st && st.size > 0 && st.size <= 128 * 1024 * 1024, '输入缺失或大小异常');
  return readFileSync(file);
}

function readSnapshot(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    requireFact(!lstatSync(file + suffix, { throwIfNoEntry: false }), '请提供已离线整理的单文件副本');
  }
  return readBytes(file);
}

function isolate(root) {
  mkdirSync(root, { mode: 0o700 });
  for (const k of Object.keys(process.env)) {
    if (/^(ANTIGRAVITY_|TIANGONG_(?!DISABLE_)|PLUGIN_|CLAUDE)/.test(k)) delete process.env[k];
  }
  const dataDir = join(root, 'plugin');
  const appDataDir = join(root, 'ag');
  Object.assign(process.env, {
    HOME: join(root, 'user'), USERPROFILE: join(root, 'user'),
    APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    CLAUDE_CONFIG_DIR: join(root, 'absent'), TIANGONG_HOME: join(root, 'home'),
    PLUGIN_DATA: dataDir, ANTIGRAVITY_CDP_PORT_FILE: join(root, 'absent-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  });
  mkdirSync(join(dataDir, 'db'), { recursive: true });
  mkdirSync(appDataDir);
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  return { dataDir, appDataDir, agConfigRoot: join(root, 'config'), skipIfLocked: false, hooks: [] };
}

function withDb(path, fn, temporary = false) {
  const db = new DatabaseSync(path);
  let complete = false;
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    const result = fn(db);
    complete = true;
    return result;
  } finally {
    db.close();
    if (temporary || !complete) unlinkSync(path);
  }
}

// 只在独立副本投影采纳时点。迁移从采纳前的原指纹补类别，禁止拿后来的报错回填。
function prepareSource(args) {
  const sampleBytes = readBytes(args.samples);
  const sample = parseLosslessJson(decode(sampleBytes));
  const id = sample.memory?.id;
  requireFact(isId(id) && sample.events?.length > 0 && Array.isArray(sample.events), '清单缺失目标或事件');
  const snapshot = readSnapshot(args.snapshot);
  const seed = join(args.out, 'adoption.db');
  writeFileSync(seed, snapshot, { flag: 'wx', mode: 0o600 });
  const { adopted, rows } = withDb(seed, db => {
    requireFact(db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value === '1', '需要 v1 快照');
    const m = db.prepare("SELECT * FROM project_memories WHERE id=? AND status='active' AND scope='global'").get(id);
    requireFact(m && m.created_ms === sample.memory.createdMs, '目标或写入时间不符');
    const proposal = parseLosslessJson(m.source_evidence_json).proposalId;
    const approved = proposal && db.prepare("SELECT decided_ms FROM evolution_inbox WHERE id=? AND status='approved'").get(proposal);
    requireFact(!proposal || isId(approved?.decided_ms), '无法确认审批时间');
    const adopted = Math.max(m.created_ms, approved?.decided_ms || 0);
    const rows = db.prepare('SELECT * FROM friction_signals WHERE ts>? ORDER BY ts,id').all(adopted);
    db.exec('PRAGMA secure_delete=ON');
    db.prepare('DELETE FROM project_memories WHERE id<>?').run(id);
    db.prepare('DELETE FROM friction_signals WHERE ts>?').run(adopted);
    db.prepare('DELETE FROM evolution_inbox WHERE id<>?').run(proposal || -1);
    db.exec('UPDATE project_memories SET hit_count=0,last_hit_ms=NULL,updated_ms=created_ms');
    requireFact(!redactDatabaseSecrets(db).failed.length, '采纳副本清洗失败');
    db.exec('PRAGMA journal_mode=DELETE; VACUUM');
    const scan = scanDatabaseSecrets(db);
    requireFact(scan.ok && !scan.total, '采纳副本仍有敏感值');
    return { adopted, rows };
  });
  const byId = new Map(rows.map(r => [r.id, r]));
  const seen = new Set();
  const events = sample.events.map((e, index) => {
    const r = byId.get(e.signalId);
    requireFact(r?.signal_type === 'cmd_fail' && !seen.has(r.id) && r.ts === Date.parse(e.at)
      && isSafeConversationId(e.conversationId) && e.conversationId === r.conversation_id
      && e.workspaceHash === r.workspace_hash && deriveSignalCluster(r).category === e.category, '信号、会话、工作区、时间或类别不符');
    // 清单仅保留 200 个字符。这项是导出完整性校验，不参与样本定位和触发器匹配。
    const command = parseLosslessJson(r.payload_json).command;
    requireFact(typeof command === 'string' && (e.command === command || e.command === command.slice(0, 200)), '清单命令与原信号不符');
    seen.add(r.id);
    return { row: r, index: index + 1, category: e.category, child: e.childSession };
  }).sort((a, b) => a.row.ts - b.row.ts || a.row.id - b.row.id);
  const ids = new Set(events.map(e => e.row.conversation_id));
  const childSessions = unique(events.filter(e => e.child).map(e => e.row.conversation_id));
  requireFact((sample.total ?? events.length) === events.length && (sample.sessions ?? ids.size) === ids.size
    && (sample.childSessions ?? childSessions) === childSessions, '清单总数不符');
  const source = args['app-data-dir'];
  const summaries = readSnapshot(join(source, 'conversation_summaries.db'));
  const summaryPath = join(args.out, 'summary.db');
  writeFileSync(summaryPath, summaries, { flag: 'wx', mode: 0o600 });
  const conversations = new Map();
  const transcripts = [];
  withDb(summaryPath, db => {
    const lookup = db.prepare('SELECT conversation_id,agent_name,parent_conversation_id FROM conversation_summaries WHERE conversation_id=?');
    for (const cid of ids) {
      const s = lookup.get(cid);
      requireFact(s && isSafeConversationId(cid), '缺少会话摘要或会话编号无效');
      const parent = s.parent_conversation_id || '';
      if (parent) {
        requireFact(parent !== cid && isSafeConversationId(parent), '父会话编号无效');
        ids.add(parent);
      }
      const file = join(source, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
      const bytes = readBytes(file, source);
      transcripts.push(digest(bytes));
      const entries = decode(bytes).split('\n').filter(line => line.trim()).map(line => {
        const safe = redactCredentialsDeep(parseLosslessJson(line));
        requireFact(!safe.failed, '转录脱敏失败');
        return safe.value;
      });
      requireFact(entries.length && isId(time(entries[0])), '无法确认会话起点');
      const conv = { conversationId: cid, parent, agentName: s.agent_name || '', entries };
      conversations.set(cid, conv);
      const ancestors = new Set();
      for (let c = conv; c?.parent; c = conversations.get(c.parent)) {
        requireFact(!ancestors.has(c.parent), '父会话成环');
        ancestors.add(c.parent);
      }
      const detected = extractTranscriptFrictionSignals(entries, sanitizeSessionState({}, cid), { conversationId: cid });
      const claimed = new Set();
      for (const e of events.filter(e => e.row.conversation_id === cid)) {
        requireFact(e.child === Boolean(parent), '主子关系不符');
        // 旧清单的命令经过截断。按原行号核对，再用同毫秒、同指纹和真实退出码独立复核。
        const original = redactCredentialsDeep(parseLosslessJson(e.row.payload_json)).value;
        // 旧版读取简版转录，长命令与完整转录的文本可能不同。此时要求两份完整报错字段和退出码逐字一致。
        const matches = detected.filter(d => d.signalType === 'cmd_fail' && d.ts === e.row.ts
          && d.fingerprint === e.row.fingerprint && (d.payload.command === original.command ||
            (original.normalizedError && original.errorSummary && original.exitCode > 0 &&
              d.payload.exitCode === original.exitCode && d.payload.normalizedError === original.normalizedError &&
              d.payload.errorSummary === original.errorSummary)));
        e.reproduced = matches.length === 1 && !claimed.has(matches[0]);
        e.confirmed = e.reproduced && matches[0].payload.exitCode > 0;
        e.session = conversations.size;
        if (e.reproduced) {
          claimed.add(matches[0]);
          e.commandMs = matches[0].payload.commandTs;
          e.commandHash = digest(matches[0].payload.command);
          e.hookError = entries.filter(item => time(item) === e.row.ts)
            .flatMap(item => collectLastStepCommandErrors([item]))
            .find(err => err.fingerprints.has(e.row.fingerprint));
        } else {
          // 旧采集器可能把别的工具回执归给先前的命令。只恢复可唯一定位的动作时间，不推断失败。
          const calls = entries.filter(item => item.type === 'PLANNER_RESPONSE' && time(item) <= e.row.ts)
            .flatMap(item => extractToolCallsFromEntry(item)
              .filter(call => call.kind === 'command' && call.command === original.command).map(() => time(item)));
          if (calls.length === 1) e.commandMs = calls[0];
        }
        if (isId(original.commandTs)) {
          requireFact(!e.commandMs || e.commandMs === original.commandTs, '动作时点与原信号不符');
          e.commandMs = original.commandTs;
        }
        requireFact(!e.commandMs || (isId(e.commandMs) && e.commandMs <= e.row.ts), '命令时间越界');
      }
    }
  }, true);
  const end = rows.at(-1).ts;
  requireFact(isId(adopted) && end - adopted <= 366 * DAY, '时间窗口异常');
  // 仅在回放的内存投影中向旧版入库行补生产采集器可确定的时刻，保留信号、回执和原始样本。
  const actionTimes = new Map(events.filter(e => e.commandMs).map(e => [e.row.id, e.commandMs]));
  const projected = rows.map(row => actionTimes.has(row.id) ? {
    ...row, payload_json: JSON.stringify({ ...parseLosslessJson(row.payload_json), commandTs: actionTimes.get(row.id) })
  } : row);
  return { id, seed, adopted, end, rows: projected, events, conversations,
    hashes: { snapshot: digest(snapshot), samples: digest(sampleBytes), summaries: digest(summaries), transcripts } };
}

// 摘要只投影必要的父子关系，不把历史工作区路径交给会读文件的 Hook 和归因程序。
function prepareRun(root, source, adjusted) {
  const ctx = isolate(root);
  const { id, seed, adopted, conversations, rows } = source;
  const workspaces = new Map();
  for (const row of rows) {
    const hash = row.workspace_hash;
    if (!hash || workspaces.has(hash)) continue;
    const path = join(root, 'project-' + workspaces.size);
    mkdirSync(path);
    workspaces.set(hash, { path, hash: workspaceHash(path) });
  }
  ctx.workspaceRoots = new Map(Array.from(workspaces.values(), w => [w.hash, w.path]));
  withDb(join(ctx.appDataDir, 'conversation_summaries.db'), db => {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,agent_name TEXT,parent_conversation_id TEXT)');
    const put = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
    for (const s of conversations.values()) {
      const safe = redactCredentialsDeep([s.conversationId, s.agentName, s.parent]);
      requireFact(!safe.failed && !safe.count, '会话标识需要脱敏');
      put.run(...safe.value);
    }
  });
  writeFileSync(join(ctx.dataDir, 'db', 'evolution.db'), readBytes(seed), { flag: 'wx', mode: 0o600 });
  requireFact(runProductMigration({ ...ctx, now: adopted }).ok, '采纳时点的副本迁移失败');
  if (adjusted) {
    // 只在独立反事实分支让 Hook 读取已训练的索引。账本重新生成，保留学习发生的
    // 原时刻，避免归因器用后来才补的触发器认领旧线索。证据编号只指向训练分支。
    const action = store.withEvolutionWriteTransaction(db => {
      let state = store.readMemorySnapshotInTx(db, id);
      const missing = adjusted.triggers.filter(t => !state.triggers.some(s => key(s) === key(t)));
      const removed = state.triggers.filter(s => !adjusted.triggers.some(t => key(s) === key(t)));
      const times = new Set([adjusted.trainedAt, ...missing.map(t => t.createdMs)]);
      for (const now of Array.from(times).sort((a, b) => a - b)) {
        requireFact(now >= adopted && now <= adjusted.trainedAt, '反事实触发器时间无效');
        const addedTriggers = missing.filter(t => t.createdMs === now).map(t => ({
          kind: t.kind, value: t.value, evidence: { from: t.evidence.from, scheduled: t.evidence }
        }));
        state = store.writeMemoryHealthInTx(db, state, {
          ...adjusted, addedTriggers, removedTriggers: removed.splice(0)
        }, { now });
      }
      return state;
    }, ctx);
    requireFact(action.value && adjusted.triggers.every(t => action.value.triggers.some(
      v => key(v) === key(t) && (t.evidence?.from !== 'missed' || t.createdMs === v.createdMs))), '反事实索引未完整建立');
  }
  const refresh = now => {
    for (const index of [GLOBAL_MEMORY_INDEX_KEY, ...Array.from(workspaces.values(), w => w.hash)]) {
      let published = false;
      store.rebuildMemoryIndex(index, { ...ctx, now, stackTags: [], onPublished: () => { published = true; } });
      requireFact(published, '送达索引发布失败');
    }
  };
  refresh(adjusted?.trainedAt || adopted);
  return { ...ctx, settings: loadSettings(ctx), workspaces, refresh };
}

function toolArgs(value) {
  const args = typeof value === 'string' ? parseLosslessJson(value) : value;
  return Object.fromEntries(Object.entries(args || {}).map(([k, v]) => [k, unwrapJsonString(v)]));
}

// 每个会话只推进一次。父会话可执行派工，不能把派工时的记账当成父会话的开局。
// 未经核验的子会话不假定有 Hook。worker 只能由实际派工和摘要回填得到记账。
function makeHookReplay(source, ctx, start) {
  const marker = new RegExp('^(?:- )?#' + source.id + ' \\[', 'm');
  const included = text => marker.test(String(text || ''));
  const roots = [...source.conversations.values()].filter(c => !c.parent).map((s, index) => {
    const hash = source.rows.find(r => r.conversation_id === s.conversationId)?.workspace_hash;
    const ws = ctx.workspaces.get(hash);
    const base = {
      conversationId: s.conversationId, rootConversationId: s.conversationId,
      workspacePaths: ws ? [ws.path] : [], transcriptPath: join(ctx.appDataDir, 'timeline-' + index + '.jsonl')
    };
    let pos = 0;
    let invocationNum = 0;
    let first = true;
    return until => {
      while (pos < s.entries.length) {
        const entry = s.entries[pos];
        const ts = time(entry);
        if (ts > until) break;
        pos++;
        if (!isId(ts) || ts <= start) {
          first = false;
          continue;
        }
        appendFileSync(base.transcriptPath, JSON.stringify(entry) + '\n');
        const options = { ...ctx, now: ts };
        const user = entry.type === 'USER_INPUT' && (!entry.source || entry.source === 'USER_EXPLICIT');
        if (user || (entry.type === 'GENERIC' && s.entries[pos]?.type !== 'GENERIC')) {
          if (user) base.lastUserInput = entry.content;
          invocationNum = user ? 0 : invocationNum + 1;
          const result = evaluateMemoryDeliveryPreInvocation({
            ...base, invocationNum, initialNumSteps: first && user ? 1 : Math.max(pos, 4)
          }, options, { nowPerf: () => 0 });
          for (const step of result.injectSteps || []) {
            const text = step.systemMessage.systemMessage;
            ctx.hooks.push({ ts, cid: s.conversationId, method: 'PreInvocation', verified: included(text),
              channel: text.startsWith(SESSION_START_HEADER) ? 'session_start' : 'context_reminder' });
          }
          first = false;
        }
        if (entry.type !== 'PLANNER_RESPONSE') continue;
        for (const tc of entry.tool_calls || []) {
          if (!['run_command', 'swarm', 'write_file', 'edit_file'].includes(tc.name)) continue;
          const args = toolArgs(tc.args ?? tc.arguments);
          if (tc.name === 'swarm' && args.action !== 'add') continue;
          const result = applyMemoryDeliveryPreToolUse({ ...base, toolCall: { name: tc.name, args } }, options);
          const hook = { ts, cid: s.conversationId, method: 'PreToolUse' };
          if (tc.name === 'swarm') {
            const changes = result.overwrite?.tasks || [{ brief: result.overwrite?.brief }];
            const updated = changes.filter((task, i) => task?.brief && task.brief !== args.tasks?.[i]?.brief);
            const verified = updated.length > 0 && updated.every(t => {
              const [, appendix] = t.brief.split(DISPATCH_BRIEF_MARKER);
              return included(appendix);
            });
            const tasks = Array.isArray(args.tasks) ? args.tasks : [];
            const count = tasks.length || Math.min(50, Math.max(1, Math.trunc(Number(args.n)) || 1));
            const workerNames = Array.from({ length: count }, (_, i) =>
              String(tasks[i]?.name || (count > 1 ? args.name + '-' + (i + 1) : args.name) || '').trim().toLowerCase());
            ctx.hooks.push({ ...hook, workerNames, verified, channel: 'dispatch_brief' });
          } else if (tc.name === 'run_command') {
            const [call] = extractToolCallsFromEntry({ type: entry.type, tool_calls: [tc] });
            ctx.hooks.push({ ...hook, commandHash: digest(call?.command || ''), channel: 'context_reminder',
              denied: result.decision === 'deny', verified: result.decision === 'deny' && included(result.reason) });
          }
        }
      }
    };
  });
  return until => {
    for (const run of roots) run(until);
    const opts = { ...ctx, now: until };
    const merged = store.mergePendingSignalsFile(opts);
    requireFact(!merged.skipped && !merged.error, '无法完整归并模拟送达');
    const consumed = store.consumeMemoryFeedbackSignals(opts);
    requireFact(!consumed.skipped && consumed.processedDeliveries === merged.inserted, '模拟送达归并数量不符');
    const children = Array.from(source.conversations.values()).sort((a, b) => time(a.entries[0]) - time(b.entries[0]));
    store.backfillDispatchBriefConversations({
      ...opts, resolveChildren: parent => children.filter(c => c.parent === parent && time(c.entries[0]) <= until)
        .map(c => ({ conversationId: c.conversationId, agentName: c.agentName, startedMs: time(c.entries[0]) }))
    });
  };
}

// 模拟送达要求 Hook 实际返回包含本条记忆的内容，且记账与转录时点对应。
function verifyOutput(ctx, source, d) {
  if (d.channel === 'memory_hit') return { via: 'memory_hit', verified: true };
  const worker = d.channel === 'dispatch_brief';
  const cid = worker ? d.parent_conversation_id : d.conversation_id;
  const via = worker || d.detail.mode === 'block' ? 'PreToolUse' : 'PreInvocation';
  const member = source.conversations.get(d.conversation_id);
  const verified = (!worker || (member?.parent === cid && member.agentName &&
    member.agentName.toLowerCase() === d.detail.workerName?.toLowerCase())) &&
    ctx.hooks.some(h => h.ts === d.ts && h.cid === cid && h.method === via && h.channel === d.channel && h.verified &&
      (!worker || h.workerNames.includes(member.agentName.toLowerCase())));
  return { via, verified: Boolean(verified) };
}

function readEvidence(ctx, source, deployAfter) {
  const db = store.openEvolutionDb({ ...ctx, readOnly: true });
  try {
    const all = db.prepare('SELECT * FROM memory_events WHERE memory_id=? ORDER BY ts,id').all(source.id);
    const events = all.map(e => ({ ...e, detail: parseLosslessJson(e.detail_json) }));
    const byUid = new Map(db.prepare("SELECT id,uid FROM friction_signals WHERE signal_type='cmd_fail'").all().map(r => [r.uid, r.id]));
    const hits = db.prepare("SELECT * FROM friction_signals WHERE signal_type='memory_hit' ORDER BY ts").all()
      .filter(r => {
        const p = parseLosslessJson(r.payload_json);
        return r.ts > source.adopted && (p.ids ?? p.memoryIds)?.includes(source.id);
      }).map(r => ({ ...r, channel: 'memory_hit' }));
    const sent = events.filter(e => e.event_type === 'delivered' && e.ts > source.adopted && e.conversation_id &&
      (e.channel !== 'dispatch_brief' || (e.parent_conversation_id !== e.conversation_id &&
        !e.detail.pendingWorkers?.includes(store.dispatchCandidateKey(e.conversation_id)))));
    const deliveries = hits.concat(sent).sort((a, b) => a.ts - b.ts);
    const rows = source.events.map(({ row, category, child, index, session, confirmed, reproduced, commandMs, commandHash }) => {
      const { conversation_id: cid, ts } = row;
      const payload = parseLosslessJson(row.payload_json);
      const frozenExitCode = Number.isSafeInteger(payload.exitCode) ? payload.exitCode : null;
      const actionMs = commandMs || ts;
      const workspace = ctx.workspaces.get(row.workspace_hash)?.hash || '';
      const sentBefore = deliveries.filter(d => d.conversation_id === cid && d.ts < actionMs &&
        (!d.workspace_hash || d.workspace_hash === workspace));
      const delivery = sentBefore[0];
      const history = sentBefore.map(d => ({ ts: d.ts, channel: d.channel, ...verifyOutput(ctx, source, d) }));
      const calls = ctx.hooks.filter(h => h.cid === cid && h.ts === commandMs && h.commandHash === commandHash);
      const reason = child ? 'parent_dispatch_only' : !reproduced ? 'no_matching_failure' :
        (!deployAfter || commandMs <= deployAfter) ? 'before_simulation' :
          (calls.length === 1 ? null : calls.length ? 'ambiguous_call' : 'no_command_hook');
      const commandHook = { ts: commandMs || null, executed: calls.length === 1, reason };
      const noDeliveryReason = delivery ? null : !deployAfter || ts <= deployAfter ? 'no_legacy_hit' :
        child ? 'no_earlier_verified_dispatch' : 'no_earlier_hook_delivery';
      const matches = events.filter(e => ['failed', 'missed'].includes(e.event_type) && e.ts === ts && e.conversation_id === cid &&
        isId(e.detail.signalId) && e.detail.signalId === byUid.get(row.uid));
      const event = matches.length === 1 ? matches[0].event_type : matches.length ? 'duplicate' : 'unattributed';
      // 反事实保留原始失败不变。若该调用本会被拦截，不能推断用户或模型重试后也会失败。
      const wouldBlock = Boolean(commandMs && sent.some(d => d.conversation_id === cid && d.ts === commandMs &&
        d.detail.mode === 'block' && d.detail.trigger?.kind === 'command' &&
        matchCommandPattern(d.detail.trigger.value, payload.command)));
      return { index, session, ts, actionMs, actionVerified: Boolean(commandMs), category, child, frozenExitCode,
        confirmed, reproduced, wouldBlock, commandHook, history, noDeliveryReason, event,
        channel: delivery?.channel || null, deliveryMs: delivery?.ts || null,
        correct: history.every(h => h.verified) && event === (delivery ? 'failed' : 'missed') &&
          matches[0].detail.actionMs === actionMs && Boolean(matches[0].is_subsession) === child &&
          matches[0].parent_conversation_id === source.conversations.get(cid).parent &&
          matches[0].channel === (delivery?.channel || '') && matches[0].detail.deliveredMs === delivery?.ts };
    });
    const countSessions = event => unique(source.events.filter((_, i) => rows[i].event === event).map(e => e.row.conversation_id));
    return { rows, failedSessions: countSessions('failed'), missedSessions: countSessions('missed'),
      wouldBlock: rows.filter(r => r.wouldBlock).length,
      confirmedUnblockedFailedSessions: unique(rows.filter(r => r.event === 'failed' && r.confirmed && !r.wouldBlock).map(r => r.session)),
      deliveryCounts: counts(deliveries.map(d => d.channel)), events };
  } finally { db.close(); }
}

function counts(values) {
  const result = Object.create(null);
  for (const v of values) result[v] = (result[v] || 0) + 1;
  return result;
}

function deliveryFields(m) {
  return { tier: m.tier, status: m.status, health: m.health, rankScore: m.rankScore,
    triggers: m.triggers.map(({ kind, value, evidence }) => ({ kind, value, evidence })).sort((a, b) => key(a).localeCompare(key(b))) };
}

function auditAdjustments(source, ctx, timeline, events) {
  const revisions = store.listMemoryRevisions(source.id, { ...ctx, limit: 500 });
  const recent = store.listRecentMemoryRevisions({ ...ctx, kind: 'auto', limit: 200 });
  return timeline.filter(item => item.revisionId).reverse().map(({ ts, revisionId }, i) => {
    const rev = revisions.find(r => r.id === revisionId);
    const logged = rev?.actor === 'auto' && rev.ts === ts && rev.action === 'health_adjust'
      && events.some(e => e.event_type === 'health_adjusted' && e.ts === ts &&
        e.detail.revisionId === revisionId && e.detail.actor === 'auto');
    const visible = recent.some(r => r.revisionId === revisionId && r.memoryId === source.id);
    const now = timeline.at(-1).ts + i + 1;
    const undo = rollbackMemoryRevision(revisionId, { ...ctx, now });
    const rolledBack = undo.ok === true && !undo.indexPending
      && store.getMemoryRevision(revisionId, ctx)?.rolledBackMs === now;
    const memory = store.getProjectMemoryById(source.id, ctx);
    const restored = Boolean(rev?.before && memory && isDeepStrictEqual(deliveryFields(rev.before), deliveryFields(memory)));
    return { revisionId, logged, visible, rolledBack, restored };
  });
}

async function replay(root, source, { observed = false, fromStart = false, adjusted = null, firstTick = source.adopted + DAY } = {}) {
  const { runMemoryAttribution } = await import('../src/core/memory-attribution.mjs');
  const { runMemoryHealthAdjustment } = await import('../src/core/memory-health.mjs');
  const ctx = prepareRun(root, source, adjusted);
  const before = store.getProjectMemoryById(source.id, ctx);
  let deployAfter = fromStart ? source.adopted : null;
  let simulate = fromStart ? makeHookReplay(source, ctx, deployAfter) : null;
  const timeline = [];
  // 主口径以真实采纳为锚点。末尾不足一天，在下个日界点结算，明示它超出观测窗。
  for (let from = source.adopted, ts = firstTick; from < source.end; from = ts, ts += DAY) {
    const opts = { ...ctx, now: ts };
    const rows = source.rows.filter(r => r.ts > from && r.ts <= ts &&
      (r.signal_type !== 'memory_hit' || !simulate)).map(r => ({
      ...r, workspace_hash: ctx.workspaces.get(r.workspace_hash)?.hash || ''
    }));
    const added = store.insertFrictionSignals(rows, opts);
    requireFact(added.ok && added.inserted === rows.length, '原始线索未完整入库');
    if (simulate) simulate(Math.min(ts, source.end));
    const attributed = runMemoryAttribution(opts);
    requireFact(attributed.ok && !attributed.skipped, '归因未完成');
    const result = runMemoryHealthAdjustment(opts);
    requireFact(result.ok && !result.skipped, '逐日调整未完成');
    const action = result.adjustments.find(a => a.memoryId === source.id);
    const m = store.getProjectMemoryById(source.id, ctx);
    timeline.push({ ts, beyondWindow: ts > source.end, health: m.health, tier: m.tier,
      conditions: action?.conditions || [], counts: action?.counts || null,
      additions: counts((action?.addedTriggers || []).map(t => t.kind)), revisionId: action?.revisionId || null });
    ctx.refresh(ts);
    if (!observed && !simulate && action?.revisionId) {
      // 空跑不是部署，直到第一笔实际调整之后才允许用模型可见的 Hook 结果。
      deployAfter = ts;
      simulate = makeHookReplay(source, ctx, ts);
    }
  }
  const { events, ...report } = readEvidence(ctx, source, deployAfter);
  const after = store.getProjectMemoryById(source.id, ctx);
  const reader = store.openEvolutionDb({ ...ctx, readOnly: true });
  try {
    after.triggers = store.readMemorySnapshotInTx(reader, source.id).triggers;
    after.trainedAt = timeline.at(-1).ts;
  } finally { reader.close(); }
  const published = store.readMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, ctx)?.entries.find(m => m.id === source.id);
  report.indexVerified = Boolean(after.tier === 'T2' && published?.tier === after.tier &&
    ['commands', 'errorCategories'].every(k => isDeepStrictEqual(after[k], published[k])) &&
    isDeepStrictEqual(after.errorSignatures, published.errorHashes));
  if (source.review) {
    const { exportEvolveRound } = await import('../src/core/evolve-round-export.mjs');
    const { validateProposalInput } = await import('../src/core/evolution-engine.mjs');
    const round = exportEvolveRound({ ...ctx, kind: 'review', now: timeline.at(-1).ts });
    requireFact(round.ok, '复审证据预导出失败');
    const topic = round.topics.find(item => item.snapshot.memory.id === source.id);
    const snapshot = topic?.snapshot;
    const candidates = (snapshot?.candidates || []).map(candidate => ({
      kind: candidate.targetKind, operation: candidate.draftPayload.operation,
      validated: topic.allowedTargets.includes(candidate.targetKind) && candidate.draftPayload.memoryId === source.id &&
        validateProposalInput(candidate).ok
    }));
    report.review = {
      evidenceDigest: digest(readBytes(round.evidenceFile)), events: snapshot?.eventCount || 0,
      eligible: snapshot?.promotion?.eligible === true, candidates,
      rewrite: candidates.some(c => c.validated && c.operation === 'rewrite'),
      promotion: candidates.some(c => c.validated && ['tier_change', 'rule_patch'].includes(c.kind))
    };
  }
  const audit = auditAdjustments(source, ctx, timeline, events);
  const history = events.filter(e => e.event_type === 'health_adjusted');
  report.auditComplete = history.length === audit.length && audit.every(a => a.logged && a.visible && a.rolledBack && a.restored);
  const newlyLearned = after.triggers.filter(t => !before.triggers.some(old => key(old) === key(t)));
  report.provenance = newlyLearned.every(t => t.evidence?.from === 'missed' && t.evidence.eventIds?.length &&
    t.evidence.eventIds.every(id => events.some(e => e.id === id && e.event_type === 'missed' &&
      t.evidence.signalIds?.includes(e.detail.signalId) && e.detail.features?.some(f => key(f) === key(t)))));
  return { report: { ...report, deployAfter, trainedAt: adjusted?.trainedAt || null,
    initialHealth: before.health, timeline, audit }, before, after };
}

function matchFailures(triggers, row, category) {
  const { command } = redactCredentialsDeep(parseLosslessJson(row.payload_json)).value;
  return triggers.filter(({ kind, value }) =>
    (kind === 'command' && command && matchCommandPattern(value, command)) ||
    (kind === 'fingerprint' && value === row.fingerprint) ||
    (kind === 'error_category' && value === category));
}

function triggerReport(source, before, after) {
  const initial = new Set(before.triggers.map(key));
  const added = after.triggers.filter(t => !initial.has(key(t)));
  const rows = source.events.map(({ row, category, index, hookError, child }) => {
    const matches = matchFailures(added, row, category);
    const beforeCommand = matches.some(t => t.kind === 'command');
    const afterError = matches.some(t => t.kind === 'error_category' || t.kind === 'fingerprint');
    const confirmedError = Boolean(hookError && added.some(t =>
      (t.kind === 'fingerprint' && hookError.fingerprints.has(t.value)) ||
      (t.kind === 'error_category' && hookError.category === t.value)));
    return {
      index, existing: matchFailures(before.triggers, row, category).map(t => t.kind),
      added: matches.map(t => added.indexOf(t) + 1), combined: matchFailures(after.triggers, row, category).map(t => t.kind),
      beforeCommand, afterError, confirmedError, hostHookEligible: !child
    };
  });
  return {
    added: added.map(({ kind, value, evidence, createdMs }) => ({ kind, value, createdMs,
      eventIds: evidence?.eventIds || [], signalIds: evidence?.signalIds || [] })),
    existingHits: rows.filter(r => r.existing.length).length, addedHits: rows.filter(r => r.added.length).length,
    beforeCommand: rows.filter(r => r.beforeCommand).length, afterError: rows.filter(r => r.afterError).length,
    confirmedError: rows.filter(r => r.confirmedError).length, combinedHits: rows.filter(r => r.combined.length).length,
    mainBeforeCommand: rows.filter(r => r.beforeCommand && r.hostHookEligible).length,
    mainConfirmedError: rows.filter(r => r.confirmedError && r.hostHookEligible).length, rows
  };
}

// 匿名投影只有命令、回执和编辑；不能由它派生真实送达、误送率或 30/60 天闲置结论。
function calibrate(path, source, before, after) {
  const bytes = readBytes(path);
  const { sessions } = parseLosslessJson(decode(bytes));
  requireFact(sessions?.length && unique(sessions.map(s => s.conversationId)) === sessions.length, '命令投影缺失或重复');
  const commands = after.commands.filter(p => !before.commands.includes(p));
  const exposure = commands.map(() => ({ calls: 0, sessions: new Set(), categories: [] }));
  const exposed = new Set();
  const failures = [];
  let first = Infinity;
  let last = 0;
  let calls = 0;
  let edits = 0;
  let matched = 0;
  for (const { entries, conversationId } of sessions) {
    for (const entry of entries) {
      const ts = time(entry);
      requireFact(isId(ts), '投影缺少可信时间');
      first = Math.min(first, ts);
      last = Math.max(last, ts);
      for (const tool of extractToolCallsFromEntry(entry)) {
        edits += tool.editPaths.length;
        if (tool.kind !== 'command') continue;
        calls++;
        let any = false;
        commands.forEach((p, i) => {
          if (!matchCommandPattern(p, tool.command)) return;
          exposure[i].calls++;
          exposure[i].sessions.add(conversationId);
          any = true;
        });
        if (any) { matched++; exposed.add(conversationId); }
      }
    }
    const signals = extractTranscriptFrictionSignals(entries, sanitizeSessionState({}, conversationId), { conversationId });
    for (const s of signals) {
      if (s.signalType !== 'cmd_fail') continue;
      const { category } = deriveSignalCluster(s);
      const row = { fingerprint: s.fingerprint, payload_json: JSON.stringify(s.payload) };
      commands.forEach((p, i) => {
        if (matchCommandPattern(p, s.payload.command)) exposure[i].categories.push(category);
      });
      failures.push({ ts: s.ts, conversationId, category,
        initial: matchFailures(before.triggers, row, category).length > 0,
        adjusted: matchFailures(after.triggers, row, category).length > 0 });
    }
  }
  requireFact(first < source.adopted && last >= source.events.at(-1).row.ts, '投影范围不覆盖采纳与复发');
  const summary = set => ({
    failures: set.length, sessions: unique(set.map(r => r.conversationId)),
    categories: counts(set.map(r => r.category)), initial: set.filter(r => r.initial).length,
    adjusted: set.filter(r => r.adjusted).length, added: set.filter(r => !r.initial && r.adjusted).length,
    addedCategories: counts(set.filter(r => !r.initial && r.adjusted).map(r => r.category))
  });
  return { sha256: digest(bytes), first, last, sessions: sessions.length, calls, edits, matched, matchedSessions: exposed.size,
    // 按整份投影与精确的 14 × 24 小时分别报告。窗口端点由投影末条时间给定。
    all: summary(failures), trailing14Days: summary(failures.filter(r => r.ts > last - DAY * 14)),
    afterAdoption: summary(failures.filter(r => r.ts > source.adopted)),
    commandExposure: exposure.map((e, i) => ({
      pattern: commands[i], calls: e.calls, sessions: e.sessions.size, matchedFailures: counts(e.categories)
    }))
  };
}

function bothStates(report) {
  const states = new Set(report.timeline.map(t => t.health));
  return states.has('under_delivered') && states.has('not_holding');
}

// 不挑选有效时段，也不把不同相位的事件合并统计。每个相位重新迁移，单独结算、撤销。
async function schedulingSensitivity(out, source) {
  const runs = [];
  const midnight = Math.floor(source.adopted / DAY) * DAY;
  for (let hour = 0; hour < 24; hour++) {
    const phase = midnight + hour * 3600000;
    const firstTick = phase > source.adopted ? phase : phase + DAY;
    const { report, before, after } = await replay(join(out, 'utc-' + hour), source, { firstTick });
    const triggers = triggerReport(source, before, after);
    const acceptance = {
      attribution: report.rows.every(r => r.correct), bothHealthStates: bothStates(report),
      newTriggersCoverAll: report.indexVerified && report.provenance && triggers.addedHits === source.events.length,
      reversible: report.audit.length > 0 && report.auditComplete
    };
    runs.push({ hour, firstTick, report, triggers, acceptance });
  }
  return {
    runs, bothHealthStates: runs.filter(r => r.acceptance.bothHealthStates).length,
    bothWithinWindow: runs.filter(r => bothStates({ timeline: r.report.timeline.filter(t => !t.beyondWindow) })).length,
    reversible: runs.filter(r => r.acceptance.reversible).length, attribution: runs.filter(r => r.acceptance.attribution).length,
    newTriggersCoverAll: runs.filter(r => r.acceptance.newTriggersCoverAll).length,
    allCriteria: runs.filter(r => Object.values(r.acceptance).every(Boolean)).length
  };
}

// 只凭旧转录中的父子关系、派工参数和时间确定机会。不能根据新版是否送到再决定是否纳入。
function dispatchTime(source, event) {
  if (!event.confirmed || !event.child || !event.commandMs) return null;
  const member = source.conversations.get(event.row.conversation_id);
  const parent = source.conversations.get(member.parent);
  const name = member.agentName?.trim().toLowerCase();
  if (!parent || parent.parent || !name) return null;
  const times = [];
  for (const entry of parent.entries) {
    const ts = time(entry);
    if (entry.type !== 'PLANNER_RESPONSE' || !(ts > source.adopted && ts < event.commandMs)) continue;
    for (const call of entry.tool_calls || []) {
      if (call.name !== 'swarm') continue;
      const args = toolArgs(call.args ?? call.arguments);
      if (args.action !== 'add') continue;
      const tasks = Array.isArray(args.tasks) ? args.tasks : [];
      const size = tasks.length || Math.max(1, Math.min(50, Math.trunc(Number(args.n)) || 1));
      for (let i = 0; i < size; i++) {
        const worker = tasks[i]?.name || (size === 1 ? args.name : args.name + '-' + (i + 1));
        if (String(worker || '').trim().toLowerCase() === name) times.push(ts);
      }
    }
  }
  return times.length === 1 ? times[0] : null;
}

async function forwardDeployment(out, source) {
  const hits = source.rows.filter(row => {
    if (row.signal_type !== 'memory_hit') return false;
    const p = parseLosslessJson(row.payload_json);
    return (p.ids ?? p.memoryIds)?.includes(source.id);
  });
  const events = source.events.map(e => ({
    ...e, dispatch: dispatchTime(source, e),
    missed: !hits.some(h => h.conversation_id === e.row.conversation_id && h.ts < (e.commandMs || e.row.ts) &&
      (!h.workspace_hash || h.workspace_hash === e.row.workspace_hash))
  }));
  const runs = [];
  for (const firstTick of new Set(events.map(e => e.row.ts))) {
    const priorMissed = unique(events.filter(e => e.confirmed && e.missed && e.row.ts <= firstTick).map(e => e.session));
    const future = events.filter(e => e.dispatch > firstTick);
    const futureWorkers = unique(future.map(e => e.session));
    const eligible = priorMissed >= 2 && futureWorkers >= 2;
    const { report, before, after } = await replay(join(out, 'cut-' + runs.length), source, { firstTick });
    const verifiedWorkers = unique(future.filter(e => {
      const r = report.rows.find(row => row.index === e.index);
      return r?.event === 'failed' && r.correct && !r.wouldBlock &&
        r.history.some(h => h.verified && h.channel === 'dispatch_brief' && h.ts === e.dispatch);
    }).map(e => e.session));
    const ordered = report.timeline[0]?.health === 'under_delivered' &&
      report.timeline.slice(1).some(t => t.health === 'not_holding');
    const valid = report.rows.every(r => r.correct) && report.auditComplete &&
      report.timeline.every((t, i) => t.ts === firstTick + i * DAY);
    runs.push({
      firstTick, priorMissed, futureWorkers, eligible, verifiedWorkers, ordered, valid, report,
      triggers: triggerReport(source, before, after)
    });
  }
  const eligible = runs.filter(r => r.eligible);
  return {
    runs, eligible: eligible.length, ordered: runs.filter(r => r.ordered).length,
    passed: eligible.length > 0 && runs.every(r => r.valid) &&
      eligible.every(r => r.ordered && r.verifiedWorkers === r.futureWorkers && r.report.audit.length >= 2)
  };
}

async function main() {
  const required = ['snapshot', 'samples', 'app-data-dir', 'out'];
  const options = Object.fromEntries([...required, 'pool'].map(k => [k, { type: 'string' }]));
  const { values } = parseArgs({ options: { ...options, phases: { type: 'boolean' }, forward: { type: 'boolean' }, review: { type: 'boolean' } } });
  const { phases = false, forward = false, review = false, ...paths } = values;
  requireFact(required.every(k => paths[k]?.trim()), '请显式指定 --snapshot、--samples、--app-data-dir 和 --out');
  const args = Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, resolve(v)]));
  requireFact(!lstatSync(args.out, { throwIfNoEntry: false }), '输出目录须为新目录');
  mkdirSync(args.out, { mode: 0o700 });
  const source = prepareSource(args);
  source.review = review;
  const { adopted, end, events, hashes } = source;
  const actual = await replay(join(args.out, 'observed'), source, { observed: true });
  const firstTick = adopted + DAY;
  const daily = await replay(join(args.out, 'scheduled'), source);
  const baseline = await replay(join(args.out, 'baseline'), source, { fromStart: true });
  const adjusted = await replay(join(args.out, 'counterfactual'), source, { fromStart: true, adjusted: daily.after });
  const triggers = triggerReport(source, daily.before, daily.after);
  const scheduled = daily.report;
  const states = scheduled.timeline.map(t => t.health);
  const acceptance = {
    attribution: [actual, daily, baseline, adjusted].every(r => r.report.rows.every(row => row.correct)),
    bothHealthStates: bothStates(scheduled),
    newTriggersCoverAll: scheduled.indexVerified && scheduled.provenance && triggers.addedHits === events.length,
    reversible: scheduled.audit.length > 0 && [actual, daily, baseline, adjusted].every(r => r.report.auditComplete)
  };
  const report = {
    hashes, adopted, end, firstTick, total: events.length, confirmed: events.filter(e => e.confirmed).length,
    sessions: unique(events.map(e => e.row.conversation_id)),
    childSessions: unique(events.filter(e => e.child).map(e => e.row.conversation_id)),
    observed: actual.report, scheduled, baseline: baseline.report, counterfactual: adjusted.report,
    triggers, calibration: args.pool ? calibrate(args.pool, source, daily.before, daily.after) : null, acceptance,
    sensitivity: phases ? await schedulingSensitivity(args.out, source) : null,
    forward: forward ? await forwardDeployment(args.out, source) : null
  };
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ total: events.length, confirmed: report.confirmed,
    scheduled: states, addedHits: triggers.addedHits, combinedHits: triggers.combinedHits, acceptance }));
  process.exitCode = Object.values(acceptance).every(Boolean) ? 0 : 1;
}

main().catch(error => {
  console.error(error instanceof ReplayError ? error.message : '回放中断，请核对输入副本与依赖');
  process.exitCode = 2;
});
