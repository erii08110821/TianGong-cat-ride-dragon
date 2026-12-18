// 只从宿主的根/成员关系和配对回执生成事实，不接收 CLI 提交的成员名单、测试结论或源码。
import { readFileSync, statSync } from 'node:fs';
import { relative, resolve, join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityRoot,
  isSwarmSystemRoleName,
  isSwarmWorkerName,
  readConversationFamilySummaries,
  READ_ONLY_OR_SANDBOX_SUBAGENTS
} from './antigravity-db.mjs';
import {
  classifyToolResult,
  commandExitCode,
  extractBackgroundTaskId,
  isTimerNotificationBody,
  parseBatchCheckReceipts,
  pendingToolBatch,
  resultHeader,
  toolCallKey
} from './tool-result.mjs';
import { acceptanceReceiptFields, evaluateAcceptanceRequirements } from './blueprint-acceptance.mjs';
import { dragonAuthors, dragonCommandReceipt } from './dragon-proof.mjs';
import { hasAcceptedSlice, hasLandedPhase } from './blueprint-graph.mjs';
import { unwrapJsonString } from './insights-contract.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { getStateKey, markStateKey } from './state.mjs';
import { loadSettings } from './settings.mjs';
import { captureBlueprintSnapshot, captureScopedBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { compareReview, describeReview, reviewCandidate, sliceNeedsFinal } from './engineering-review.mjs';
import { REPO_PROCESS_FILE_REL_PATHS } from './repo-tiangong.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const missing = message => ({ ok: false, code: 'EVIDENCE_INCOMPLETE', message });
const PROCESS_FILES = new Set(REPO_PROCESS_FILE_REL_PATHS.flatMap(name => [name, name + '.lock']));
const normPathKey = p => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const local = (root, file) => {
  if (typeof file !== 'string' || !file) return '';
  const path = file.startsWith('file:') ? fileURLToPath(file) : file;
  const rel = relative(root, resolve(root, path)).replaceAll('\\', '/');
  return isAbsolute(rel) || rel.startsWith('../') || rel === '..' ? '' : rel;
};
const isWorkspaceBusinessPath = (rel) => Boolean(rel && !PROCESS_FILES.has(rel) && !rel.startsWith('.tiangong/'));

function unwrapJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const unwrapped = unwrapJsonString(raw);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) return unwrapped;
  try {
    const parsed = JSON.parse(String(unwrapped || raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const BATCH_CHECK_TOOLS = new Set(['mcp_agy-fast_fast_run_checks', 'fast_run_checks', 'mcp__agy-fast__fast_run_checks']);
const BATCH_EDIT_TOOLS = new Set(['mcp_agy-fast_fast_apply_edits', 'fast_apply_edits', 'mcp__agy-fast__fast_apply_edits']);
const ALL_WRITE_TOOLS = new Set([
  'edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content',
  'write_to_file', 'patch_file', 'apply_patch', ...BATCH_EDIT_TOOLS
]);

function extractWritePathsFromArgs(name, rawArgs, root) {
  const lower = String(name || '').trim().toLowerCase();
  const args = unwrapJsonObject(rawArgs);
  const out = [];
  if (BATCH_EDIT_TOOLS.has(lower)) {
    const cwd = String(unwrapJsonString(args?.cwd || '')).trim();
    let edits = args?.edits;
    if (typeof edits === 'string') {
      try {
        edits = JSON.parse(String(unwrapJsonString(edits) || edits));
      } catch {
        edits = [];
      }
    }
    if (!Array.isArray(edits)) edits = [];
    for (const item of edits) {
      const raw = String(unwrapJsonString(item?.path ?? item?.Path ?? item?.filePath ?? item?.AbsolutePath ?? '')).trim();
      if (!raw) continue;
      const full = cwd && !isAbsolute(raw) ? join(cwd, raw) : raw;
      const rel = local(root, full);
      if (rel) out.push(rel);
    }
    return out;
  }
  const raw = unwrapJsonString(args?.Path ?? args?.TargetFile ?? args?.path ?? args?.filePath ?? args?.AbsolutePath ?? '');
  const rel = local(root, raw);
  if (rel) out.push(rel);
  return out;
}

// AG 同批直接派工可能同用最后一个 spawnStepIndex，不能据此把两个角色归给同一个人。
function creationReceipt(body, args) {
  const match = /^Created the following subagent:\r?\n(\{[\s\S]*?\n\})(?:\r?\nThe subagent will send you a message[^\n]*)?$/.exec(body);
  if (!match) return null;
  try {
    const id = JSON.parse(match[1]).conversationId;
    const typeName = String(unwrapJsonString(args.TypeName || args.typeName || '')).toLowerCase();
    const role = String(unwrapJsonString(args.Role || args.role || '')).trim();
    if (!/^[a-z0-9_-]+$/i.test(id) || !role || !typeName) return null;
    return { id: digest(id), typeName, role };
  } catch { return null; }
}

// 多工具无编号时只接受宿主的连续、有序、等长批次。缺项不把下一轮成功借给上一轮。
export function collectBlueprintReceipts(entries, root) {
  const out = [];
  let batch, pending = [], requests = [];
  const bgCommandsByTaskId = new Map(); // taskId -> { command, cwd, model, at }

  const incomplete = () => {
    if (!batch?.remaining.size) return;
    // 不能因缺了某一项回执，把早先的成功视为新一轮验证成功。
    for (const call of requests) {
      if (call.name === 'run_command') {
        const command = String(call.args?.CommandLine || '').trim();
        if (out.some(r => r.command === command)) out.push({ name: call.name, command, cwd: call.args?.Cwd || call.args?.WorkingDirectory || '', at: call.at, passed: false });
      } else if (BATCH_CHECK_TOOLS.has(String(call.name || '').toLowerCase())) {
        for (const spec of (Array.isArray(call.args?.commands) ? call.args.commands : [])) {
          const command = String(spec?.command || '').trim();
          if (command && out.some(r => r.command === command)) {
            out.push({ name: 'run_command', fromBatchTool: true, command, cwd: spec?.cwd || call.args?.cwd || '', at: call.at, passed: false });
          }
        }
      }
    }
  };

  for (const entry of entries) {
    if (entry.type === 'PLANNER_RESPONSE') {
      incomplete();
      pending = [];
      requests = (entry.tool_calls || []).map(call => ({ ...call, model: entry.model,
        at: Date.parse(entry.created_at), callKey: toolCallKey(call.id ?? call.tool_call_id) }));
      batch = pendingToolBatch(requests);
      continue;
    }
    // 后台命令异步终态通知（非定时提醒）回填绑定到对应 taskId，不串单
    if (entry.type === 'SYSTEM_NOTIFICATION' || entry.type === 'TASK_COMPLETION') {
      const rawBody = String(entry.content || '').trim();
      const header = resultHeader(entry.content);
      if (isTimerNotificationBody(rawBody) || isTimerNotificationBody(header.body)) continue;
      const taskId = String(entry.task_id ?? entry.taskId ?? (extractBackgroundTaskId(rawBody) || extractBackgroundTaskId(header.body))).trim();
      const tracked = taskId ? bgCommandsByTaskId.get(taskId) : null;
      if (tracked) {
        const cls = classifyToolResult(entry, { command: true });
        const explicitCode = entry.exit_code ?? entry.exitCode ?? commandExitCode(header.body);
        const isTruncated = Boolean(entry.truncated_fields?.includes('content') || /The tool's output was truncated/.test(entry.content || ''));
        const passed = cls === 'completed' && explicitCode === 0 && !isTruncated;
        const skipped = /(?:\b[1-9]\d*\s+(?:skipped|pending)\b|\bskipped\s*[:=]?\s*[1-9]|跳过\s*[1-9])/i.test(entry.content || '');
        out.push({
          name: 'run_command',
          taskId,
          model: tracked.model,
          at: tracked.at,
          completedAt: Date.parse(header.completed || entry.created_at),
          passed,
          skipped,
          patches: [],
          path: '',
          ...(!isTruncated ? acceptanceReceiptFields(header.body) : {}),
          command: tracked.command,
          cwd: tracked.cwd,
          report: ''
        });
        if (cls !== 'started' && cls !== 'request') bgCommandsByTaskId.delete(taskId);
      }
      continue;
    }
    if (!batch || entry.type !== 'GENERIC') continue;
    const call = batch.take(entry);
    if (!call) continue;
    const { name, args = {}, model, at } = call;
    const lowerName = String(name || '').trim().toLowerCase();
    const header = resultHeader(entry.content);
    const completedAt = Date.parse(header.completed || entry.created_at);

    if (BATCH_CHECK_TOOLS.has(lowerName) || (lowerName === 'call_mcp_tool' && /^(?:fast_)?run_checks$/i.test(String(unwrapJsonString(args.ToolName ?? args.toolName ?? ''))))) {
      const innerArgs = lowerName === 'call_mcp_tool' ? unwrapJsonObject(args.Arguments ?? args.arguments ?? {}) : args;
      pending.push(...parseBatchCheckReceipts({ args: innerArgs, header, entry, model, at, completedAt }));
      if (!batch.remaining.size) {
        out.push(...pending);
        pending = [];
        batch = null;
      }
      continue;
    }

    const command = lowerName === 'run_command';
    const cls = classifyToolResult(entry, { command });
    const range = lowerName === 'read_file' && /^Showing lines (\d+)-(\d+) of (\d+)\b/.exec(header.body);
    const explicitExit = entry.exit_code ?? entry.exitCode ?? (command ? commandExitCode(header.body) : null);
    const contentTruncated = Boolean(entry.truncated_fields?.includes('content') || /The tool's output was truncated/.test(entry.content || ''));
    const passed = entry.status === 'DONE' && cls === 'completed' &&
      (!command || (explicitExit === 0 && !contentTruncated)) &&
      (lowerName !== 'read_file' || Boolean(range && !contentTruncated));
    const cmd = command ? String(args.CommandLine || '').trim() : '';
    const cwd = args.Cwd || args.WorkingDirectory || '';

    if (command && cls === 'started') {
      const taskId = String(entry.task_id ?? entry.taskId ?? extractBackgroundTaskId(header.body)).trim();
      if (taskId) {
        bgCommandsByTaskId.set(taskId, { command: cmd, cwd, model, at });
        batch.remaining.delete(call);
      }
    }

    // 追踪 read_board 的起始 seq 与通配频道（用于判断 Swarm 审查员是否读取了历史公告板）
    const readBoardSince = lowerName === 'read_board'
      ? Number(args.since ?? args.Since ?? NaN)
      : NaN;
    const readBoardChannel = lowerName === 'read_board'
      ? String(unwrapJsonString(args.channel ?? args.Channel ?? '')).trim()
      : '';

    // 只收命令实际返回的补丁文件头。--stat、空差异、截断或管道中的任意文本都不能替代覆盖。
    const patches = passed && /^git\s+diff(?:\s|$)/.test(cmd) && !/[\r\n;|&<>`$]/.test(cmd) &&
      !/--(?:stat|numstat|name-only|name-status|output|ext-diff|textconv|word-diff|irreversible-delete)\b/.test(cmd) &&
      !/The tool's output was truncated/.test(entry.content)
      ? [...header.body.matchAll(/^--- (?:a\/(.+)|\/dev\/null)\r?\n\+\+\+ (?:b\/(.+)|\/dev\/null)\r?\n@@ /gm)]
        .map(m => local(root, m[2] || m[1])).filter(Boolean) : [];

    const writePaths = ALL_WRITE_TOOLS.has(lowerName)
      ? extractWritePathsFromArgs(lowerName, args, root)
      : (lowerName === 'call_mcp_tool' && /^(?:fast_)?apply_edits$/i.test(String(unwrapJsonString(args.ToolName ?? args.toolName ?? '')))
          ? extractWritePathsFromArgs('fast_apply_edits', unwrapJsonObject(args.Arguments ?? args.arguments ?? {}), root)
          : []);

    if (writePaths.length > 1) {
      for (const wp of writePaths) {
        pending.push({
          name: lowerName === 'call_mcp_tool' ? 'fast_apply_edits' : name,
          model, at, completedAt, passed, patches: [], path: wp,
          command: '', cwd: '', skipped: false, report: ''
        });
      }
    } else {
      pending.push({
        name: lowerName === 'call_mcp_tool' && writePaths.length === 1 ? 'fast_apply_edits' : name,
        model, at, passed, patches,
        ...(name === 'invoke_subagent' && passed ? { created: creationReceipt(header.body, args) } : {}),
        ...(name === 'send_message' && passed && typeof args.Message === 'string' && args.Message.trim()
          ? { recipient: digest(String(unwrapJsonString(args.Recipient || ''))) } : {}),
        ...(Number.isFinite(readBoardSince) ? { readBoardSince } : {}),
        ...(readBoardChannel ? { readBoardChannel } : {}),
        completedAt,
        ...(range ? { range: range.slice(1).map(Number) } : {}),
        path: writePaths[0] ?? local(root, args.Path ?? args.TargetFile ?? args.path ?? args.filePath),
        command: cmd,
        ...(command && cls === 'started' ? { started: true } : {}),
        ...(command && !contentTruncated ? acceptanceReceiptFields(header.body) : {}),
        ...(command && passed && !contentTruncated && /catdragon/i.test(cmd) ? dragonCommandReceipt(cmd, header.body) : {}),
        cwd,
        skipped: command && /(?:\b[1-9]\d*\s+(?:skipped|pending)\b|\bskipped\s*[:=]?\s*[1-9]|跳过\s*[1-9])/i.test(entry.content),
        report: name === 'post_message' ? String(args.text || '').trim() : ''
      });
    }

    if (!batch.remaining.size) {
      out.push(...pending);
      pending = [];
      batch = null;
    }
  }
  incomplete();
  return out;
}

// 独立审查可以分段读取。行号来自完成回执，不采信请求的 EndLine 或正文中引用的行号。
function reviewedFiles(receipts, reportAt) {
  const paths = new Map();
  for (const r of receipts) {
    if (r.name !== 'read_file' || !r.path || !(r.at <= reportAt && (r.completedAt ?? r.at) <= reportAt)) continue;
    if (!Array.isArray(r.range)) continue;
    const key = normPathKey(r.path);
    if (!paths.has(key)) paths.set(key, []);
    paths.get(key).push(r.range);
  }
  const verified = [];
  for (const [key, ranges] of paths) {
    const total = ranges[0][2];
    let through = 0;
    for (const [start, end, size] of ranges.sort((a, b) => a[0] - b[0])) {
      if (size !== total || start < 1 || start > through + 1 || end < start || end > total) { through = 0; break; }
      through = Math.max(through, end);
    }
    if (through > 0 && through === total) verified.push(key);
  }
  return verified;
}

function readDescriptor(row, dir) {
  if (!/^[\w-]+$/.test(row.parentConversationId)) return null;
  const file = join(dir, 'brain', row.parentConversationId, '.system_generated', 'subagents', row.conversationId + '.json');
  if (!requirePlainPath(file, { optional: true })) return null;
  if (statSync(file).size > 128 * 1024) throw Error();
  const descriptor = JSON.parse(readFileSync(file, 'utf8'));
  if (descriptor.conversationId !== row.conversationId || !descriptor.subagentDescriptor) throw Error();
  return descriptor.subagentDescriptor;
}

function readMember(row, dir, root) {
  if (!/^[\w-]+$/.test(row.conversationId)) throw Error();
  const file = join(dir, 'brain', row.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  requirePlainPath(file);
  if (statSync(file).size > 32 * 1024 * 1024) throw Error();
  const entries = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const replies = entries.filter(e => e.type === 'PLANNER_RESPONSE');
  const receipts = collectBlueprintReceipts(entries, root);
  // 只有根会话的完整、单独用户输入可以签认；引文、工具输出、子成员消息与重复转述均不算。
  const signoffs = [], authorizations = [], revisions = [];
  if (!row.parentConversationId) for (const e of entries) {
    if (e.type !== 'USER_INPUT' || e.truncated_fields?.length || e.status !== 'DONE') continue;
    const text = /^<USER_REQUEST>\s*([^<>\r\n]+?)\s*<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*<\/ADDITIONAL_METADATA>)?\s*$/.exec(String(e.content || '').trim())?.[1];
    const at = Date.parse(e.created_at);
    if (!text || !Number.isFinite(at)) continue;
    const [action, requirementId, candidateDigest, target, startsAt, endsAt, extra] = text.trim().split(/\s+/);
    if (action === '批准调度修订' && !candidateDigest && /^[a-f0-9]{64}$/.test(requirementId)) revisions.push({ signature: requirementId, at });
    if (action === '验收签认' && target && !startsAt) signoffs.push({ requirementId, candidateDigest, reportDigest: target, signerId: digest(['host-user',row.projectId]), at });
    if (action === '生产验收授权' && endsAt && !extra) authorizations.push({ requirementId, candidateDigest, target, authorizedAt: at,
      startsAt: Date.parse(startsAt), endsAt: Date.parse(endsAt) });
  }
  return { id: digest(row.conversationId), name: row.agentName, parent: row.parentConversationId,
    idle: row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.notFullyIdle, killed: row.killed,
    descriptor: readDescriptor(row, dir), signoffs, authorizations, revisions,
    models: [...new Set(replies.map(e => e.model))], receipts,
    tools: replies.flatMap(e => (e.tool_calls || []).map(c => c.name)), first: Date.parse(entries[0]?.created_at) };
}

const readOnly = new Set(['read_file', 'list_dir', 'grep_search', 'find_by_name', 'read_board', 'post_message', 'swarm_wait', 'view_file', 'search_files', 'update_focus']);
const writes = ALL_WRITE_TOOLS;

function isWriteToolName(name) {
  return writes.has(String(name || '').trim().toLowerCase());
}

function isExemptFromLandRetirement(member) {
  if (!member) return false;
  if (isSwarmSystemRoleName(member.name)) return true;
  if (String(member.name || '').trim().toLowerCase() === 'browser' && member.idle) return true;
  return false;
}

function coordinatorWroteBusinessFile(coordinator, frozenAt) {
  if (!coordinator || !Array.isArray(coordinator.receipts)) return false;
  return coordinator.receipts.some((r) =>
    isWriteToolName(r.name) &&
    r.passed &&
    isWorkspaceBusinessPath(r.path) &&
    (!frozenAt || !r.at || r.at >= frozenAt)
  );
}

// 日常代理不是工程终审。核验本轮真实委托已被独立成员执行、取证并回报，不用角色名或启动回执代替交付。
export function unverifiedReviewFiles({ entries, requests, conversationId, appDataDir, workspaceRoot, writes }) {
  if (!requests.length || !conversationId || !workspaceRoot || !writes.length) return null;
  try {
    // 与 read_file 和 git diff 共用同一个工作区相对键。只在 Windows 折叠大小写。
    const remaining = new Map();
    for (const write of writes) {
      const path = local(workspaceRoot, write.rawPath);
      if (!path) return null;
      remaining.set(normPathKey(path), { path, turnIndex: write.turnIndex });
    }
    const receipts = collectBlueprintReceipts(entries, workspaceRoot);
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
    const anchor = family.find(r => r.conversationId === conversationId);
    if (!anchor || anchor.parentConversationId) return null;
    const children = new Map(family.filter(r => r.parentConversationId === conversationId && r.projectId === anchor.projectId)
      .map(r => [digest(r.conversationId), r]));
    const members = new Map();
    const used = new Set();
    // 先核实最近的委托，缺口再由前一批补齐；无效委托不能提供证据，也不抹掉其他人的有效回报。
    for (const request of requests.slice().reverse()) {
      if (!remaining.size) break;
      const candidates = receipts.filter(r => r.at === request.at && r.passed && !used.has(r) && (request.recipient ?
        r.name === 'send_message' && r.recipient === digest(request.recipient) :
        r.created?.role === request.role && r.created.typeName === request.type));
      if (candidates.length !== 1) continue;
      const receipt = candidates[0];
      used.add(receipt);
      const child = children.get(receipt.created?.id || receipt.recipient);
      if (!child || child.isRunning || child.status !== 'CASCADE_RUN_STATUS_IDLE') continue;
      if (!members.has(child)) {
        try { members.set(child, readMember(child, getAntigravityRoot(appDataDir), workspaceRoot)); }
        catch { members.set(child, null); }
      }
      const member = members.get(child);
      if (!member?.descriptor || !member.models.length || member.models.some(m => !m) ||
          (receipt.created && (member.descriptor.role !== request.role || member.descriptor.typeName !== request.type)) ||
          member.tools.some(name => isWriteToolName(name) || /(?:apply_edits|apply_patch|patch_file|write_to_file|invoke_subagent|run_workflow|^swarm$)/.test(name))) continue;
      const actions = member.receipts.filter(r => r.passed && r.at >= request.at);
      const report = actions.findLast(r => r.name === 'send_message' && r.recipient === digest(conversationId));
      if (!report) continue;
      const paths = reviewedFiles(actions, report.at);
      for (const r of actions) {
        if (r.patches?.length && r.completedAt <= report.at &&
            (!r.cwd || !relative(workspaceRoot, resolve(workspaceRoot, r.cwd)))) paths.push(...r.patches.map(normPathKey));
      }
      for (const path of paths) {
        // 同一条并行工具请求内无法保证先改后审。
        if (remaining.get(path)?.turnIndex < request.turnIndex) remaining.delete(path);
      }
    }
    return [...remaining.values()].map(item => item.path);
  } catch { return null; }
}

// 替补只接管已收回的同一切片。查不到宿主成员并不等于成员已退役。
export function confirmRetiredAuthor(bp, slice, replacement, { appDataDir, dataDir }) {
  const rows = readConversationFamilySummaries(bp.activeConversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
  const anchor = rows.find(row => row.conversationId === bp.activeConversationId);
  const old = rows.filter(row => row.parentConversationId === bp.activeConversationId && row.agentName === slice.owner);
  if (!anchor?.projectId || old.length !== 1 || old[0].projectId !== anchor.projectId || !old[0].killed || old[0].notFullyIdle ||
      old[0].status !== 'CASCADE_RUN_STATUS_IDLE' || rows.some(r => r.agentName.toLowerCase() === replacement.toLowerCase() ||
        (r.parentConversationId === old[0].conversationId && !r.killed))) return null;
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok) return null;
  const limit = loadSettings({ dataDir }).modules.quotaGuard.swarmWorkflow.escalationRetryLimit;
  return { retired: digest(old[0].conversationId), before: snapshot.digest, limit };
}

/**
 * 受控审改转修权核验（v2）：确认原切片写作者已空闲或退役（无在途并发写入），并抓局部快照留痕，
 * 再允许主规划把同一切片的有限写权授予指定修复工程师。
 */
export function confirmSliceWriteHandover(bp, slice, memberName, { appDataDir, dataDir, match } = {}) {
  const family = collectBlueprintFamilyRows(bp, { appDataDir });
  if (!family) return null;
  const rows = family.rows;
  const allowedRoots = new Set([family.root, ...family.previousRoots]);
  const priorNames = new Set([slice.owner]);
  for (const att of (bp.runtime?.attempts || [])) {
    if (att?.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
      if (att.memberName) priorNames.add(att.memberName);
      if (att.plannedOwner) priorNames.add(att.plannedOwner);
    }
  }
  const priorLower = new Set([...priorNames].map(n => String(n || '').toLowerCase()));
  const previousRows = rows.filter(row =>
    allowedRoots.has(row.parentConversationId) &&
    priorLower.has(String(row.agentName || '').toLowerCase())
  );
  if (!previousRows.length) return null;
  // 原写作者及其嵌套助手必须已空闲（无在途写竞争），严禁双写
  for (const prev of previousRows) {
    if (prev.notFullyIdle || prev.status !== 'CASCADE_RUN_STATUS_IDLE') return null;
    if (rows.some(r => r.parentConversationId === prev.conversationId && !r.killed && r.status !== 'CASCADE_RUN_STATUS_IDLE')) return null;
  }
  const targetRows = rows.filter(row =>
    row.parentConversationId === family.root &&
    row.agentName.toLowerCase() === String(memberName || '').trim().toLowerCase()
  );
  // 若目标修复者是既有审改成员，需处于空闲态且无冲突子代理；若将新派，允许尚未创建
  if (targetRows.some(r => r.killed || r.notFullyIdle || r.status !== 'CASCADE_RUN_STATUS_IDLE')) return null;

  const snapshot = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
    scopes: slice.writeScopes,
    inputs: slice.inputs || [],
    approvalHash: bp.approvalHash || '',
    match
  });
  if (!snapshot.ok) return null;
  const limit = loadSettings({ dataDir }).modules.quotaGuard.swarmWorkflow.escalationRetryLimit;
  return {
    previousIdentities: previousRows.map(r => digest(r.conversationId)),
    targetIdentity: targetRows.length === 1 ? digest(targetRows[0].conversationId) : '',
    before: snapshot.scopedDigest,
    limit
  };
}

function resolveMemberIdentityMatcher(members, root, previousRoots = []) {
  const allowedRoots = new Set([root, ...(Array.isArray(previousRoots) ? previousRoots : [])].filter(Boolean));
  const allowedRootHashes = new Set([...allowedRoots].map(r => digest(r)));
  const coordinator = members.find(m => m.id === digest(root));
  const allCoordinators = members.filter(m => allowedRootHashes.has(m.id));
  const created = allCoordinators.flatMap(c =>
    (c?.receipts || []).filter(r => r.name === 'invoke_subagent' && r.passed && r.created).map(r => r.created)
  );
  const owns = (member, owner) => {
    if (!allowedRoots.has(member.parent)) return false;
    const matches = created.filter(c => c.id === member.id);
    const { name, descriptor } = member;
    // 同 ID 有直接派工回执时只认该回执，缺失描述符、重复或冲突均不能回退到 Swarm。
    if (matches.length) {
      const [createdAgent] = matches;
      if (matches.length !== 1 || !descriptor || READ_ONLY_OR_SANDBOX_SUBAGENTS.has(createdAgent.typeName)) return false;
      return createdAgent.role === owner && descriptor.role === owner &&
        descriptor.typeName === createdAgent.typeName && name === createdAgent.typeName;
    }
    if (typeof name !== 'string' || name.toLowerCase() !== String(owner || '').toLowerCase()) return false;
    if (!isSwarmWorkerName(name) || isSwarmSystemRoleName(name)) return false;
    // 旧宿主无描述符。新版 swarm add 同时写入 worker 描述符，角色必须与成员或负责人精确对应。
    return descriptor == null || (descriptor.typeName === 'worker' &&
      (descriptor.role === `Swarm Worker (${name})` || descriptor.role === owner));
  };
  return { coordinator, allCoordinators, allowedRoots, allowedRootHashes, created, owns };
}

function collectVerifiedReviewReports({ members, root, allowedRoots, allowedRootHashes, checkpoint, digestId, changedSet, disallowedIds, disallowedNames, roles }) {
  const rootSet = allowedRoots || new Set([root]);
  const rootHashSet = allowedRootHashes || new Set([digest(root)]);
  const changedKeySet = new Set([...changedSet].map(normPathKey));
  const reports = [];
  for (const m of members) {
    if (rootHashSet.has(m.id) || !rootSet.has(m.parent) || !m.idle) continue;
    if (disallowedIds.has(m.id) || disallowedNames.has(String(m.name || '').toLowerCase())) continue;
    const current = (m.receipts || []).filter(r => r.at >= checkpoint.at && r.passed);
    const verdicts = current.filter(r => r.name === 'post_message' && typeof r.report === 'string' && r.report.startsWith('TG-REVIEW ' + digestId + ' '));
    // 仅对当前快照（digestId）实际发表过审查结论的成员执行只读与模型核验，避免跨切片受控转修过的旧 reviewer-N 污染无关切片
    if (!verdicts.length) continue;
    if (m.models.length !== 1 || m.models[0] !== roles.codeReviewer) continue;
    if ((m.tools || []).some(t => isWriteToolName(t) || !readOnly.has(t))) {
      return { error: '审查成员使用了可写或未核实能力，不能自行放行' };
    }
    if (verdicts.some(r => !r.report.startsWith('TG-REVIEW ' + digestId + ' PASS 0/0/0\n') ||
        r.report.split('\n').slice(1).join('').trim().length < 10)) {
      return { error: '独立审查尚未清零，请修复缺陷并在新快照由全新独立成员复核' };
    }
    const report = verdicts.at(-1);
    if (!report) continue;
    const paths = reviewedFiles(current, report.at);
    for (const r of current) {
      if (r.patches?.length && (r.completedAt ?? r.at) <= report.at) paths.push(...r.patches.map(normPathKey));
    }
    if (!paths.some(path => changedKeySet.has(path))) {
      return { error: '审查回报前没有完整读取所核对的变更' };
    }
    const boardHistoryRead = (m.receipts || []).some(
      r => r.name === 'read_board' && (Number.isFinite(r.readBoardSince) || r.readBoardChannel === '*')
    );
    reports.push({
      id: m.id,
      name: m.name,
      final: /^final-\d+$/.test(m.name) || /^TG-FINAL(?:\r?\n|$)/m.test(report.report),
      first: m.first,
      at: report.at,
      paths: [...new Set(paths)],
      boardHistoryRead,
      independenceLevel: 'new_member_independent_review'
    });
  }
  return { reports };
}

function coversFiles(reports, files) {
  return files.every(path => reports.some(r => r.paths.includes(normPathKey(path))));
}

// 旧的通过记录只负责定位回执。仍按本轮作者、修复授权、模型和根会话关系重放，
// 不把旧审查者计入新版本的人数，也不接纳旧验收以后补写的读回或结论。
function verifiedPreviousReview(plan, context, count) {
  const { previous, priorFiles } = plan;
  const { reports, error } = collectVerifiedReviewReports({
    ...context, checkpoint: previous.checkpoint, digestId: previous.checkpoint.digest,
    changedSet: new Set(priorFiles), disallowedIds: new Set([...context.disallowedIds, ...previous.authors])
  });
  if (error || reports.length !== previous.reviewers.length || reports.some(r =>
    !previous.reviewers.includes(r.id) || r.at > previous.acceptedAt)) return false;
  const initial = reports.filter(r => !r.final);
  return initial.length >= count && coversFiles(initial, priorFiles);
}

/**
 * 切片层独立证据评估（v2）：仅校对本切片局部快照、写权归属历史、审改受控转权、独立复核及本片验收命令；
 * 与本切片无关的其他切片变更不会破坏本切片证据。
 */
export function evaluateSliceEvidence({
  slice,
  phase,
  members,
  root,
  previousRoots = [],
  roles,
  snapshot,
  checkpoint,
  attempts = [],
  repairAuthorized = [],
  match,
  workspaceRoot,
  requireFinal = false,
  external = new Map(),
  reviewPlan = null
}) {
  const targetFiles = Array.isArray(snapshot?.scopedFiles) ? snapshot.scopedFiles : (snapshot?.files || []);
  if (!snapshot?.ok || !targetFiles.length) return missing('本切片没有可核实的范围变更：' + slice.id);
  if (new Set(members.map(m => m.id)).size !== members.length || members.some(m => !m.id)) return missing('成员身份重复或缺失');
  const { allCoordinators, allowedRoots, allowedRootHashes, owns } = resolveMemberIdentityMatcher(members, root, previousRoots);
  if (allCoordinators.some(c => coordinatorWroteBusinessFile(c, snapshot.frozenAt))) {
    return missing('主规划在多人工程期间直接修改了业务文件，违反主规划边界');
  }

  const authors = new Set();
  const author = slice.executor === 'catdragon' ? external.get(slice.id) : null;
  if (slice.executor) {
    if (!author?.id || members.some(m => m.id === author.id) || !author.files.length ||
        !author.files.every(path => targetFiles.includes(path) && match(path, slice.writeScopes))) {
      return missing('外部实施凭据缺失或与当前切片不一致');
    }
    authors.add(author.id);
  }
  const repairers = new Set();
  const disallowedNames = new Set();
  for (const item of (Array.isArray(repairAuthorized) ? repairAuthorized : [])) {
    if (typeof item === 'string' && item.trim()) {
      if (/^[a-f0-9]{64}$/.test(item)) repairers.add(item);
      else disallowedNames.add(item.trim().toLowerCase());
    }
  }

  const sliceAttempts = (Array.isArray(attempts) ? attempts : []).filter(a => a && a.sliceId === slice.id);
  const authorizedNames = new Set(slice.executor ? [] : [slice.owner]);
  for (const att of sliceAttempts) {
    if (slice.executor || att.executor) continue;
    if (['implement', 'freeze', 'repair'].includes(att.mode)) {
      if (att.memberName) authorizedNames.add(att.memberName);
      if (att.plannedOwner) authorizedNames.add(att.plannedOwner);
      if (att.memberIdentity) {
        authors.add(att.memberIdentity);
        if (att.mode === 'repair') repairers.add(att.memberIdentity);
      }
      if (att.mode === 'repair' && att.memberName) disallowedNames.add(att.memberName.toLowerCase());
    }
  }
  if (slice.transfer?.retired) authors.add(slice.transfer.retired);

  // 核实写作者身份、实际模型档位与写入范围
  const matchedWriters = [];
  for (const m of members) {
    if (allowedRootHashes.has(m.id)) continue;
    const isOwner = [...authorizedNames].some(name => owns(m, name));
    const wroteInSlice = m.receipts.some(r => isWriteToolName(r.name) && r.passed && r.path && match(r.path, slice.writeScopes));
    if (!isOwner && !wroteInSlice) continue;
    if (!isOwner && wroteInSlice) return missing(`切片 ${slice.id} 存在未获授权成员写入：${m.name}`);
    if (!m.idle) return missing(`切片 ${slice.id} 写作者 ${m.name} 尚未空闲交回`);

    const isRepairMember = disallowedNames.has(m.name.toLowerCase()) || repairers.has(m.id);
    const expectedModels = new Set();
    const addModel = (val) => { if (typeof val === 'string' && val.trim()) expectedModels.add(val.trim().toLowerCase()); };
    if (isRepairMember) {
      addModel(roles.codeReviewer);
      addModel(roles.l1Core);
      addModel(roles.l2Worker);
      addModel(roles.fixer);
    } else if (slice.tier === 'L1') {
      addModel(roles.l1Core);
    } else if (slice.transfer) {
      addModel(roles.fixer);
      addModel(roles.l2Worker);
    } else {
      addModel(roles.l2Worker);
    }
    if (m.models.length !== 1 || !expectedModels.has(String(m.models[0] || '').toLowerCase())) {
      return missing(`切片 ${slice.id} 实施/修复成员 ${m.name} 实际模型档位不符`);
    }
    const writeReceipts = m.receipts.filter(r => isWriteToolName(r.name) && r.passed && (!snapshot.frozenAt || !r.at || r.at >= snapshot.frozenAt));
    if (writeReceipts.some(r => !r.path || !match(r.path, slice.writeScopes))) {
      return missing(`切片 ${slice.id} 成员 ${m.name} 越界写入了范围外文件`);
    }
    if (writeReceipts.length > 0) {
      authors.add(m.id);
      if (isRepairMember) repairers.add(m.id);
      matchedWriters.push(m);
    }
  }
  if (!author && !matchedWriters.length) return missing(`切片 ${slice.id} 缺少可核实的授权工程师写入回执`);

  for (const path of targetFiles) {
    if (author?.files.includes(path)) continue;
    const key = normPathKey(path);
    if (!matchedWriters.some(m => m.receipts.some(r => r.passed && isWriteToolName(r.name) && normPathKey(r.path) === key))) {
      return missing(`切片 ${slice.id} 存在归属不明的变更文件：${path}`);
    }
  }

  const digestId = snapshot.scopedDigest || snapshot.digest;
  if (!checkpoint || checkpoint.digest !== digestId) return missing(`切片 ${slice.id} 需要在当前局部快照重新开始独立审查`);

  const disallowedIds = new Set([...authors, ...repairers, ...allowedRootHashes]);
  const context = { members, root, allowedRoots, allowedRootHashes, disallowedIds, disallowedNames, roles };
  const { reports, error } = collectVerifiedReviewReports({ ...context, checkpoint, digestId, changedSet: new Set(targetFiles) });
  if (error) return missing(error);

  const initial = reports.filter(r => !r.final);
  const count = phase?.stages?.review?.strategy === 'dual' ? 2 : 1;
  if (initial.length < count || !coversFiles(initial, targetFiles)) {
    const fresh = reviewPlan && !requireFinal && initial.filter(r => r.first >= checkpoint.at &&
      !reviewPlan.previous.reviewers.includes(r.id) && reviewPlan.required.some(path => r.paths.includes(normPathKey(path))));
    if (!fresh || fresh.length < count || !coversFiles(fresh, reviewPlan.required) ||
        !verifiedPreviousReview(reviewPlan, context, count)) {
      return missing(`切片 ${slice.id} 缺少独立复核覆盖或复核成员身份不独立（改过代码或取得修复权者不得自证），缺证时须完整审查`);
    }
  }
  if (requireFinal) {
    const finals = reports.filter(r => r.final && r.first > Math.max(...initial.map(i => i.at)));
    if (!coversFiles(finals, targetFiles)) return missing(`切片 ${slice.id} 需要初审清零后新建的独立终审`);
  }

  // 验证切片机检命令（必须由当前或前代主规划在当前快照后真实执行完成，不采信作者或审改者自测替代）
  if (slice.verifyCmd) {
    const last = allCoordinators
      .flatMap(c => (c?.receipts || []).filter(r => r.name === 'run_command' && r.command === slice.verifyCmd && r.at >= checkpoint.at))
      .sort((a, b) => (a.completedAt || a.at || 0) - (b.completedAt || b.at || 0))
      .at(-1);
    if (!last?.passed || last.skipped || (last.cwd && relative(workspaceRoot, resolve(workspaceRoot, last.cwd)))) {
      return missing(`切片 ${slice.id} 缺少主规划在当前版本上完整通过的验证回执：${slice.verifyCmd}`);
    }
  }

  return {
    ok: true,
    scopedDigest: digestId,
    authors: [...authors],
    writerTiers: Object.fromEntries(matchedWriters.filter(m => !repairers.has(m.id) && /^[a-f0-9]{64}$/.test(m.id)).map(m => {
      const model = m.models[0]?.trim().toLowerCase();
      const l1 = model === roles.l1Core?.trim().toLowerCase();
      const l2 = model === roles.l2Worker?.trim().toLowerCase();
      return [m.id, !model || l1 === l2 ? null : l1 ? 'L1' : 'L2'];
    })),
    repairers: [...repairers],
    reviewers: reports.map(r => r.id),
    boardHistoryRead: reports.some(r => r.boardHistoryRead),
    independenceLevel: 'new_member_independent_review'
  };
}

export function evaluateBlueprintEvidence({
  phase,
  members,
  root,
  previousRoots = [],
  roles,
  snapshot,
  checkpoint,
  stage,
  match,
  workspaceRoot,
  repairAuthorized = [],
  attempts = [],
  external = new Map(),
  otherPhaseMemberNames = null,
  phaseScopes = null
}) {
  const { build, review, verify, land } = phase.stages;
  const slices = build.waves.flatMap(w => w.slices);
  if (!snapshot.ok || !snapshot.files.length) return missing('没有可核实的工作树变更');
  if (new Set(members.map(m => m.id)).size !== members.length || members.some(m => !m.id)) return missing('成员身份重复或缺失');
  if (verify.mode === 'degraded' && !snapshot.accepted) return missing('降级验证未经确认');
  const { allCoordinators, allowedRoots, allowedRootHashes, owns } = resolveMemberIdentityMatcher(members, root, previousRoots);
  if (allCoordinators.some(c => coordinatorWroteBusinessFile(c, snapshot.frozenAt))) {
    return missing('主规划在多人工程期间直接修改了业务文件，违反职责边界');
  }

  const authors = new Set();
  const disallowedNames = new Set();
  for (const item of (Array.isArray(repairAuthorized) ? repairAuthorized : [])) {
    if (typeof item === 'string' && item.trim()) {
      if (/^[a-f0-9]{64}$/.test(item)) authors.add(item);
      else disallowedNames.add(item.trim().toLowerCase());
    }
  }
  const repairMembersBySlice = new Map();
  for (const att of (Array.isArray(attempts) ? attempts : [])) {
    if (!att || att.mode !== 'repair') continue;
    if (att.memberIdentity) authors.add(att.memberIdentity);
    if (att.memberName) disallowedNames.add(att.memberName.toLowerCase());
    if (att.sliceId && att.memberName) {
      if (!repairMembersBySlice.has(att.sliceId)) repairMembersBySlice.set(att.sliceId, new Set());
      repairMembersBySlice.get(att.sliceId).add(att.memberName);
    }
  }

  const allowedRepairModels = new Set([roles.codeReviewer, roles.l1Core, roles.l2Worker, roles.fixer].filter(Boolean));
  const externalFiles = new Set();
  for (const slice of slices) {
    if (slice.executor) {
      const author = slice.executor === 'catdragon' ? external.get(slice.id) : null;
      if (!author?.id || members.some(m => m.id === author.id) || !author.files.length ||
          !author.files.every(path => snapshot.files.includes(path) && match(path, slice.writeScopes))) {
        return missing('外部实施凭据缺失或与当前阶段不一致');
      }
      authors.add(author.id);
      for (const path of author.files) externalFiles.add(normPathKey(path));
      continue;
    }
    const owners = members.filter(m => owns(m, slice.owner));
    const expectedModels = new Set(
      slice.tier === 'L1'
        ? [roles.l1Core].filter(Boolean)
        : (slice.transfer ? [roles.fixer, roles.l2Worker].filter(Boolean) : [roles.l2Worker].filter(Boolean))
    );
    if (slice.transfer) {
      const retired = members.find(m => m.id === slice.transfer.retired);
      if (!retired?.idle || !retired.killed || !allowedRoots.has(retired.parent) || retired.name !== slice.transfer.from ||
          retired.receipts.some(r => isWriteToolName(r.name) && r.passed && (!r.path || !match(r.path, slice.writeScopes)))) return missing('替补交接证据不符');
      authors.add(retired.id);
    }
    if (owners.length !== 1 || !owners[0].idle || !expectedModels.size || owners[0].models.length !== 1 || !expectedModels.has(owners[0].models[0])) {
      return missing('实施者身份、档位或收口未确认：' + slice.id);
    }
    const owner = owners[0];
    if (allowedRootHashes.has(owner.id)) return missing('协调者不能冒充独立成员');
    const files = owner.receipts.filter(r => isWriteToolName(r.name) && r.passed);
    if (!files.length || files.some(r => !r.path || !match(r.path, slice.writeScopes))) return missing('写入范围未确认：' + slice.id);
    authors.add(owner.id);

    // 若存在受控审改修复成员，同样核验模型档位与范围并计入 authors（不得自证）
    for (const repairName of (repairMembersBySlice.get(slice.id) || [])) {
      const matchedRepairMembers = members.filter(
        m => allowedRoots.has(m.parent) && String(m.name || '').toLowerCase() === String(repairName).toLowerCase()
      );
      if (matchedRepairMembers.length === 0) return missing('受控审改修复成员状态未确认：' + slice.id);
      for (const rm of matchedRepairMembers) {
        if (!rm.idle) return missing('受控审改修复成员状态未确认：' + slice.id);
        if (rm.models.length !== 1 || !allowedRepairModels.has(rm.models[0])) {
          return missing('受控审改修复成员模型档位不符：' + slice.id);
        }
        const rFiles = rm.receipts.filter(r => isWriteToolName(r.name) && r.passed);
        if (rFiles.some(r => !r.path || !match(r.path, slice.writeScopes))) return missing('受控审改修复成员越界写入：' + slice.id);
        authors.add(rm.id);
      }
    }
  }
  const changed = new Set(snapshot.files);
  const changedKeys = new Set(snapshot.files.map(normPathKey));
  for (const m of members) {
    if (m.receipts.some(r => isWriteToolName(r.name) && r.passed && changedKeys.has(normPathKey(r.path)) &&
        (!authors.has(m.id) || externalFiles.has(normPathKey(r.path))) &&
        (!snapshot.frozenAt || !r.at || r.at >= snapshot.frozenAt))) return missing('成员归属异常：非作者写入了交付范围');
  }
  for (const path of snapshot.files) {
    if (externalFiles.has(normPathKey(path))) continue;
    const key = normPathKey(path);
    if (!members.some(m => authors.has(m.id) && m.receipts.some(r => r.passed && isWriteToolName(r.name) && normPathKey(r.path) === key))) {
      return missing('存在未合流或归属不明的变更');
    }
  }
  const id = snapshot.digest;
  if (!checkpoint || checkpoint.digest !== id) return missing('需要在当前快照重新开始审查');

  const { reports, error } = collectVerifiedReviewReports({
    members,
    root,
    allowedRoots,
    allowedRootHashes,
    checkpoint,
    digestId: id,
    changedSet: changed,
    disallowedIds: new Set([...authors, ...allowedRootHashes]),
    disallowedNames,
    roles
  });
  if (error) return missing(error);

  const initial = reports.filter(r => !r.final);
  const covers = list => snapshot.files.every(path => list.some(r => r.paths.includes(normPathKey(path))));
  if (initial.length < (review.strategy === 'dual' ? 2 : 1) || !covers(initial)) return missing('独立审查覆盖或实际模型档位不足');
  const finalRequired = review.requireCleanFinalAudit || checkpoint.repairs >= 2 || snapshot.files.length > 35 || snapshot.lineCount > 500;
  const finals = reports.filter(r => r.final && r.first > Math.max(...initial.map(i => i.at)));
  if (finalRequired && !covers(finals)) return missing('需要清零后新建的独立终审，且须覆盖本次变更');
  if (stage !== 'review') {
    if (verify.visualCheck && !hasVisualEvidence(members, authors, reports, roles, checkpoint, root, allowedRoots)) {
      return missing('缺少独立视觉验收：需要浏览器拍摄、独立视觉成员读取同图及控制台核对回执');
    }
    for (const cmd of new Set([...slices.map(s => s.verifyCmd), land.regressionCmd])) {
      const last = allCoordinators
        .flatMap(c => (c?.receipts || []).filter(r => r.name === 'run_command' && r.command === cmd && r.at >= checkpoint.at))
        .sort((a, b) => (a.completedAt || a.at || 0) - (b.completedAt || b.at || 0))
        .at(-1);
      if (!cmd || !last?.passed || last.skipped || (last.cwd && relative(workspaceRoot, resolve(workspaceRoot, last.cwd)))) {
        return missing('需要当前工作区、当前版本对应的完整验证回执（失败、跳过或仅启动均不通过）');
      }
    }
  }
  // 系统观察者（monitor/narrator）与闲置 browser 不占业务写权，宿主要求保留时不得阻断 land 收口；
  // 跨阶段并行期间（存在其他未完成阶段），严格属于其他未完成阶段且未碰本阶段写范围的在途工程师不阻断当前阶段提前 land。
  if (stage === 'land') {
    const phaseOwnNames = new Set(slices.map(s => String(s.owner || '').toLowerCase()));
    for (const att of (Array.isArray(attempts) ? attempts : [])) {
      if (att?.memberName) phaseOwnNames.add(String(att.memberName).toLowerCase());
      if (att?.plannedOwner) phaseOwnNames.add(String(att.plannedOwner).toLowerCase());
    }
    const reviewerIds = new Set(reports.map(r => r.id));
    const otherNames = otherPhaseMemberNames instanceof Set ? otherPhaseMemberNames : new Set();
    const effectivePhaseScopes = Array.isArray(phaseScopes) && phaseScopes.length
      ? phaseScopes
      : [...(phase.stages?.freeze?.sharedFiles || []), ...slices.flatMap(s => s.writeScopes || [])];
    const exemptOtherPhaseIds = new Set();
    if (otherNames.size > 0) {
      for (const m of members) {
        const lower = String(m.name || '').toLowerCase();
        if (allowedRoots.has(m.parent) && otherNames.has(lower) && !phaseOwnNames.has(lower) &&
            !authors.has(m.id) && !reviewerIds.has(m.id) &&
            !m.receipts.some(r => isWriteToolName(r.name) && r.passed && r.path && match(r.path, effectivePhaseScopes))) {
          exemptOtherPhaseIds.add(m.id);
        }
      }
    }
    const unretired = members.some((m) => {
      if (allowedRootHashes.has(m.id) || isExemptFromLandRetirement(m)) return false;
      if (exemptOtherPhaseIds.has(m.id)) return false;
      // 属于其他未完成阶段豁免成员的嵌套子代理（未碰本阶段写范围）同步豁免
      if (exemptOtherPhaseIds.size > 0 && exemptOtherPhaseIds.has(digest(m.parent)) &&
          !authors.has(m.id) && !reviewerIds.has(m.id) &&
          !m.receipts.some(r => isWriteToolName(r.name) && r.passed && r.path && match(r.path, effectivePhaseScopes))) {
        return false;
      }
      return !m.killed || !m.idle;
    });
    if (unretired) {
      return missing('仍有在途或未退役业务成员');
    }
  }
  return {
    ok: true,
    authors: [...authors],
    reviewers: reports.map(r => r.id),
    finalRequired,
    boardHistoryRead: reports.some(r => r.boardHistoryRead),
    independenceLevel: 'new_member_independent_review'
  };
}

function hasVisualEvidence(members, authors, reports, roles, checkpoint, root, allowedRoots = new Set([root])) {
  const clearedAt = Math.max(...reports.map(r => r.at));
  for (const observer of members) {
    if (!allowedRoots.has(observer.parent) || !/^visual-\d+$/.test(observer.name) || !observer.idle || authors.has(observer.id) ||
        reports.some(r => r.id === observer.id) || observer.models.length !== 1 || observer.models[0] !== roles.visualReviewer ||
        observer.tools.some(tool => !readOnly.has(tool))) continue;
    const viewed = observer.receipts.filter(r => r.passed && r.at >= clearedAt && r.name === 'read_file');
    const pass = observer.receipts.filter(r => r.passed && r.name === 'post_message' && r.report.startsWith('TG-VISUAL ' + checkpoint.digest + ' ')).at(-1);
    if (!pass?.report.startsWith('TG-VISUAL ' + checkpoint.digest + ' PASS\n') || !/控制台|console/i.test(pass.report)) continue;
    for (const browser of members) {
      if (browser.id === observer.id || browser.name !== 'browser' || !browser.idle) continue;
      const captures = browser.receipts.filter(r => r.passed && r.at >= clearedAt && r.at < pass.at);
      if (captures.some(r => /console/i.test(r.name)) && captures.some(r => /screenshot/i.test(r.name) && r.path &&
          viewed.some(v => v.path === r.path && v.at >= r.at && v.at <= pass.at))) return true;
    }
  }
  return false;
}

function v2BlueprintStateScope(bp) {
  return `v2bp_${digest([resolve(bp.workspaceRoot || ''), String(bp.id || '')]).slice(0, 12)}`;
}

function evidenceKey(bp, phase) {
  if (Number(bp?.version || 1) >= 2) {
    return `${v2BlueprintStateScope(bp)}::delivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, phase.id]).slice(0, 24)}`;
  }
  return `${bp.activeConversationId}::delivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, phase.id]).slice(0, 24)}`;
}

export function sliceEvidenceKey(bp, slice) {
  if (Number(bp?.version || 1) >= 2) {
    return `${v2BlueprintStateScope(bp)}::sliceDelivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.version === 3 ? 'v3' : bp.approvalHash, slice.id]).slice(0, 24)}`;
  }
  return `${bp.activeConversationId}::sliceDelivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, slice.id]).slice(0, 24)}`;
}

function collectBlueprintFamilyRows(bp, { appDataDir }) {
  const root = bp.activeConversationId;
  const rootIds = Number(bp?.version || 1) >= 2
    ? [...new Set([root, ...(Array.isArray(bp.runtime?.previousRoots) ? bp.runtime.previousRoots : [])].filter(Boolean))]
    : [root];
  const byId = new Map();
  let anchor = null;
  for (const rid of rootIds) {
    const rows = readConversationFamilySummaries(rid, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
    for (const r of rows) {
      if (!byId.has(r.conversationId)) byId.set(r.conversationId, r);
      if (r.conversationId === root) anchor = r;
    }
  }
  const allRows = [...byId.values()];
  if (!anchor || anchor.parentConversationId || !anchor.projectId || allRows.some(r => r.projectId !== anchor.projectId ||
      r.workspaceUris.length !== 1 || relative(resolve(bp.workspaceRoot), fileURLToPath(r.workspaceUris[0])))) {
    return null;
  }
  return { root, previousRoots: rootIds.filter(r => r !== root), rows: allRows };
}

// 只保存原有脏文件的路径摘要和内容摘要，不能把用户先前的改动归给新派出的成员。
export function hasRevisionApproval(bp, signature, { appDataDir, now }) {
  try {
    const row = readConversationFamilySummaries(bp.activeConversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 })
      .find(r => r.conversationId === bp.activeConversationId);
    if (!row || row.parentConversationId || !row.projectId || row.workspaceUris.length !== 1 ||
        relative(resolve(bp.workspaceRoot), fileURLToPath(row.workspaceUris[0]))) return false;
    const actor = readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot);
    return actor.revisions.some(r => r.signature === signature && r.at <= now && r.at >= bp.createdAt - 999);
  } catch { return false; }
}

export function transferBlueprintBaseline(bp, phase, oldHash, options) {
  const stored = getStateKey(evidenceKey({ ...bp, approvalHash: oldHash }, phase), options);
  return stored?.baseline && markStateKey(evidenceKey(bp, phase), { ...stored }, options);
}

export function captureBlueprintBaseline(bp, phase, options) {
  const key = evidenceKey(bp, phase);
  const previous = getStateKey(key, options);
  if (previous?.baseline) return true;
  if (Number(bp?.version || 1) < 2 && phase.stages.freeze.status === 'completed') return false;
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok) return false;
  return markStateKey(key, { frozenAt: options.now, baseHead: snapshot.head, baseline: snapshot.files.map(path => [digest(path), snapshot.versions[path]]) }, options);
}

/**
 * 切片层局部交付与快照检查（v2）：按切片局部快照存检查点与核实独立审改/验证回执
 */
// 切片局部版本只绑定影响该片的批准定义。替换其他作者不应使所有已审文件重读。
function slicePlanVersion(bp, phase, slice) {
  if (bp.version !== 3) return bp.approvalHash;
  return digest([bp.id, bp.createdAt, bp.goal, bp.nonGoals, bp.orchestration, bp.acceptanceCriteria,
    bp.requirements.filter(r => r.sliceId === slice.id), phase.id, phase.requires, phase.stages.review.invariants,
    phase.stages.review.strategy, phase.stages.review.requireCleanFinalAudit, slice.id, slice.owner, slice.tier,
    slice.kind, ...(slice.executor ? [slice.executor] : []), slice.writeScopes, slice.inputs,
    slice.requires, slice.dependsOn, slice.producesContracts, slice.resources, slice.verifyCmd]);
}

function sliceSnapshot(bp, phase, slice, phaseStored, roles, match) {
  const version = slicePlanVersion(bp, phase, slice);
  const commands = slice.verifyCmd ? [slice.verifyCmd] : [];
  const contractFiles = [];
  for (const req of (slice.requires || [])) {
    const m = /^contract:(.+)$/.exec(req);
    if (m && Array.isArray(bp.runtime?.contracts?.[m[1]]?.files)) {
      contractFiles.push(...bp.runtime.contracts[m[1]].files);
    }
  }
  return captureScopedBlueprintSnapshot(bp.workspaceRoot, {
    baseHead: phaseStored?.baseHead, scopes: slice.writeScopes,
    inputs: slice.inputs || [],
    contractFiles,
    environment: digest([version, phase.id, slice.id, roles, process.version, process.platform, process.arch]),
    commands,
    approvalHash: version || '',
    coverageRequirements: slice.writeScopes || [],
    match
  });
}

// 依赖放行不能只看蓝图上的布尔值。本地检查点按工程和批准指纹隔离，复用前核实内容版本。
export function recoverMigratedSlice(before, bp, phase, slice, options) {
  const oldPhase = before.phases.find(p => p.id === phase.id);
  const oldSlice = oldPhase?.stages.build.waves.flatMap(w => w.slices).find(s => s.id === slice.id);
  if (before.version !== 2 || before.orchestration !== bp.orchestration || oldSlice?.status !== 'accepted' ||
      !before.approvalHash || before.runtime.sliceEvidence[slice.id]?.invalidated) return null;
  const roles = loadSettings(options).modules.quotaGuard.modelRouting.roles;
  const base = getStateKey(evidenceKey(before,oldPhase),options);
  const record = getStateKey(sliceEvidenceKey(before,oldSlice), options);
  if (!base?.baseline || !record?.checkpoint) return null;
  const current = sliceSnapshot(bp,phase,slice,base,roles,options.match);
  const old = checkSliceDelivery(before,oldPhase,oldSlice,'replay',options);
  if (!current.ok || !old.ok || old.scopedDigest !== before.runtime.sliceEvidence[slice.id]?.outputDigest) return null;
  if (sliceSnapshot(bp,phase,slice,base,roles,options.match).scopedDigest !== current.scopedDigest) return null;
  const receiptRef = digest([bp.id,slice.id,current.scopedDigest,old.authors,old.reviewers,slice.verifyCmd]);
  const migration = {...old, scopedDigest: current.scopedDigest, receiptRef};
  if (!markStateKey(sliceEvidenceKey(bp,slice), { ...record, receiptRef, migration,
    checkpoint:{...record.checkpoint,digest:current.scopedDigest} },options)) return null;
  return migration;
}

export function verifyStoredDelivery(bp, { dataDir, now, phaseId, match, sliceIds } = {}) {
  if (bp.version !== 3) return missing('旧工程须先安全迁移');
  const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
  for (const phase of bp.phases) {
    if (phaseId && phase.id !== phaseId) continue;
    if (sliceIds && !phase.stages.build.waves.some(w => w.slices.some(s => sliceIds.has(s.id)))) continue;
    const phaseStored = getStateKey(evidenceKey(bp,phase), {dataDir,now});
    if (phase.status === 'completed' && (!hasLandedPhase(bp,phase) || !phaseStored?.receiptRef ||
        phaseStored.receiptRef !== bp.runtime.phaseEvidence[phase.id].receiptRef)) return missing('阶段落地凭据待核实：' + phase.id);
    for (const slice of phase.stages.build.waves.flatMap(w => w.slices)) {
      if (sliceIds && !sliceIds.has(slice.id)) continue;
      if (!['accepted','completed','skipped'].includes(slice.status)) continue;
      if (slice.executor) {
        try { dragonAuthors(bp, phase, [slice], { dataDir, match }); }
        catch { return missing('外部作者凭据待核实：' + slice.id); }
      }
      const record = getStateKey(sliceEvidenceKey(bp, slice), {dataDir,now});
      const ev = bp.runtime.sliceEvidence[slice.id];
      if (!hasAcceptedSlice(bp,slice) || !record?.receiptRef || record.receiptRef !== ev.receiptRef || record.checkpoint?.digest !== ev.outputDigest ||
          record.receiptRef !== digest([bp.id, slice.id, ev.outputDigest, ev.authors, ev.reviewers, slice.verifyCmd])) return missing('切片缺少当前批准版本的验收凭据：' + slice.id);
      const snapshot = sliceSnapshot(bp,phase,slice,phaseStored,roles,match);
      if (!snapshot.ok || snapshot.scopedDigest !== ev.outputDigest) return missing('切片证据过期，重新交回并复核：' + slice.id);
    }
  }
  return {ok:true};
}

function incrementalPlan(bp, phase, slice, snapshot, checkpoint, previous, options) {
  if (!previous || !checkpoint || checkpoint.repairs !== 1 || !snapshot.ok) return null;
  try {
    const candidate = reviewCandidate(bp, phase, slice, snapshot, checkpoint);
    const plan = compareReview(candidate, previous, checkpoint, snapshot, bp, slice);
    if (!plan) return null;
    const excluded = new Set(bp.runtime.sliceEvidence[slice.id]?.repairAuthorized || []);
    if (previous.reviewers.some(id => excluded.has(id))) return null;
    if (candidate.upstream.size && !verifyStoredDelivery(bp, { ...options, sliceIds: candidate.upstream }).ok) return null;
    return plan;
  } catch { return null; }
}

function checkpointReview(bp, phase, slice, snapshot, checkpoint, stored, roles, options) {
  const same = stored.checkpoint?.digest === checkpoint.digest;
  const previous = same ? stored.previousReview : stored.acceptedReview;
  if (!previous || (!same && (stored.receiptRef !== previous.receiptRef || stored.checkpoint.digest !== previous.checkpoint.digest))) return null;
  const plan = incrementalPlan(bp, phase, slice, snapshot, checkpoint, previous, options);
  if (!plan) return null;
  try {
    const family = collectBlueprintFamilyRows(bp, options);
    if (!family) return null;
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(options.appDataDir), bp.workspaceRoot));
    const { allowedRoots, allowedRootHashes } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const blocked = bp.runtime.sliceEvidence[slice.id]?.repairAuthorized || [];
    const context = { members, allowedRoots, allowedRootHashes, roles, disallowedIds: new Set(blocked),
      disallowedNames: new Set(blocked.map(name => name.toLowerCase())) };
    return verifiedPreviousReview(plan, context, phase.stages.review.strategy === 'dual' ? 2 : 1) ? previous : null;
  } catch { return null; }
}

// 只读待审切片，实际核验仍以 accept 重采的工作树和宿主回执为准。每片需同步读取 Git，不用于逐工具热路径。
export function readIncrementalReview(bp, { dataDir, now = Date.now(), match } = {}) {
  const lines = [], items = [];
  if (bp?.version !== 3 || !bp.orchestration) return { lines, items };
  const options = { dataDir, now, match };
  let roles;
  for (const phase of bp.phases || []) {
    for (const slice of phase.stages.build.waves.flatMap(w => w.slices)) {
      if (slice.status !== 'in_review') continue;
      let snapshot = { ok: false }, checkpoint, plan;
      try {
        roles ??= loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
        const stored = getStateKey(sliceEvidenceKey(bp, slice), options);
        const base = getStateKey(evidenceKey(bp, phase), options);
        snapshot = sliceSnapshot(bp, phase, slice, base, roles, match);
        const ev = bp.runtime?.sliceEvidence?.[slice.id];
        if (base?.baseline && !ev?.invalidated && ev?.outputDigest === stored?.checkpoint?.digest) {
          checkpoint = stored?.checkpoint;
          plan = incrementalPlan(bp, phase, slice, snapshot, checkpoint, stored?.previousReview, options);
        }
      } catch { /* 不能核实则不提示任何复用项。 */ }
      const { line, item } = describeReview(phase, slice, snapshot, checkpoint, plan);
      lines.push(line);
      items.push(item);
    }
  }
  return { lines, items };
}

export function checkSliceDelivery(bp, phase, slice, stage, { dataDir, appDataDir, match, now }) {
  try {
    const root = bp.activeConversationId;
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const key = sliceEvidenceKey(bp, slice);
    const stored = getStateKey(key, { dataDir, now }) || {};
    const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
    const snapshot = sliceSnapshot(bp, phase, slice, phaseStored, roles, match);
    if (!snapshot.ok) return missing('切片局部快照不可用：' + slice.id);

    const frozenAt = stored.frozenAt || phaseStored?.frozenAt || bp.runtime?.baseline?.frozenAt || 0;
    snapshot.frozenAt = frozenAt;

    if (stage === 'checkpoint') {
      const prevCp = stored.checkpoint;
      const nextCp = prevCp?.digest === snapshot.scopedDigest
        ? prevCp
        : { digest: snapshot.scopedDigest, at: now, repairs: prevCp ? prevCp.repairs + 1 : 0 };
      const previousReview = phaseStored?.baseline && bp.version === 3
        ? checkpointReview(bp, phase, slice, snapshot, nextCp, stored, roles, { dataDir, appDataDir, now, match }) : null;
      if (!markStateKey(key, { frozenAt, checkpoint: nextCp, previousReview }, { dataDir, now })) {
        return missing('无法保存切片局部审查快照');
      }
      return {
        ok: true,
        scopedDigest: snapshot.scopedDigest,
        checkpoint: nextCp,
        inputVersions: snapshot.inputVersions,
        scopedFiles: snapshot.scopedFiles
      };
    }

    const checkpoint = stored.checkpoint;
    if (!slice.executor && stage === 'accept' && stored.migration && checkpoint?.digest === snapshot.scopedDigest &&
        stored.migration.receiptRef === stored.receiptRef && stored.migration.scopedDigest === snapshot.scopedDigest) return stored.migration;
    if (!checkpoint || checkpoint.digest !== snapshot.scopedDigest) {
      return missing(`切片 ${slice.id} 局部变更已变化，请重新生成切片快照并复核`);
    }

    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return missing('宿主会话、项目或工作区不一致');
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot));
    const sliceEv = bp.runtime?.sliceEvidence?.[slice.id];
    const reviewPlan = phaseStored?.baseline && !sliceEv?.invalidated && sliceEv?.outputDigest === checkpoint.digest
      ? incrementalPlan(bp, phase, slice, snapshot, checkpoint, stored.previousReview, { dataDir, now, match }) : null;
    const proof = evaluateSliceEvidence({
      external: dragonAuthors(bp, phase, [slice], { dataDir, match }, members),
      slice,
      phase,
      members,
      root: family.root,
      previousRoots: family.previousRoots,
      roles,
      snapshot,
      checkpoint,
      attempts: bp.runtime?.attempts || [],
      repairAuthorized: sliceEv?.repairAuthorized || [],
      match,
      workspaceRoot: bp.workspaceRoot,
      reviewPlan,
      requireFinal: sliceNeedsFinal(phase, snapshot, checkpoint)
    });
    if (!proof.ok) return proof;
    proof.receiptRef = digest([bp.id, slice.id, proof.scopedDigest, proof.authors, proof.reviewers, slice.verifyCmd]);
    if (stage === 'accept' && bp.version === 3) {
      const candidate = checkpoint.repairs === 0 && reviewCandidate(bp, phase, slice, snapshot, checkpoint);
      const acceptedReview = candidate ? {
        checkpoint, acceptedAt: now, receiptRef: proof.receiptRef, authors: proof.authors, reviewers: proof.reviewers,
        context: candidate.context, files: candidate.files
      } : null;
      if (!markStateKey(key, { ...stored, receiptRef: proof.receiptRef, writerTiers: proof.writerTiers, acceptedReview }, { dataDir, now })) {
        return missing('切片凭据未写入');
      }
    }
    return proof;
  } catch {
    return missing('切片验收证据不可读，保留状态并重新核对');
  }
}

export function checkBlueprintDelivery(bp, phase, stage, { dataDir, appDataDir, match, now }) {
  try {
    const key = evidenceKey(bp, phase);
    const stored = getStateKey(key, { dataDir, now });
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return missing('宿主会话、项目或工作区不一致');
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const phaseSlices = phase.stages.build.waves.flatMap(w => w.slices);
    const commands = [...new Set(phaseSlices.map(s => s.verifyCmd).concat(phase.stages.land.regressionCmd,
      (bp.requirements || []).filter(r => r.phaseId === phase.id && r.scope === 'local').map(r => r.command)))];
    const isV2 = Number(bp?.version || 1) >= 2;
    const otherPhases = isV2 ? (bp.phases || []).filter(p => p.id !== phase.id) : [];
    const otherUnfinishedPhases = otherPhases.filter(p => p.status !== 'completed' && p.status !== 'skipped');
    const useScopedPhaseSnapshot = isV2 && otherPhases.length > 0;
    const phaseScopes = [
      ...(phase.stages.freeze?.sharedFiles || []),
      ...phaseSlices.flatMap(s => s.writeScopes || [])
    ];
    const envDigest = digest([bp.approvalHash, phase.id, roles, process.version, process.platform, process.arch]);
    let snapshot;
    if (useScopedPhaseSnapshot) {
      const phaseInputs = phaseSlices.flatMap(s => s.inputs || []);
      const phaseContracts = [];
      for (const s of phaseSlices) {
        for (const req of (s.requires || [])) {
          const m = /^contract:(.+)$/.exec(req);
          if (m && Array.isArray(bp.runtime?.contracts?.[m[1]]?.files)) {
            phaseContracts.push(...bp.runtime.contracts[m[1]].files);
          }
        }
      }
      snapshot = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
        baseHead: stored?.baseHead, scopes: phaseScopes,
        inputs: phaseInputs,
        contractFiles: phaseContracts,
        environment: envDigest,
        commands,
        approvalHash: bp.approvalHash || '',
        coverageRequirements: phaseScopes,
        match
      });
    } else {
      snapshot = captureBlueprintSnapshot(bp.workspaceRoot, { environment: envDigest, commands, baseHead: stored?.baseHead });
    }
    if (!snapshot.ok) return missing('工作树或环境指纹不可用');
    if (!Array.isArray(stored?.baseline)) return missing('缺少冻结时的工作树基线');
    const baseline = new Map(stored.baseline);
    if (!useScopedPhaseSnapshot || snapshot.isFullFallback) {
      const current = new Set(snapshot.files.map(path => digest(path)));
      if ([...baseline.keys()].some(hash => !current.has(hash))) return missing('原有改动消失，请先核对合流状态');
      snapshot.files = snapshot.files.filter(path => baseline.get(digest(path)) !== snapshot.versions[path]);
    } else {
      const candidateFiles = Array.isArray(snapshot.scopedFiles) ? snapshot.scopedFiles : snapshot.files;
      snapshot.files = candidateFiles.filter(path => baseline.get(digest(path)) !== snapshot.versions[path]);
      // 最终阶段收口时，核实工作区无超出全部蓝图阶段范围的游离未归属改动
      if (stage === 'land' && otherUnfinishedPhases.length === 0 && Array.isArray(snapshot.unrelatedChangedFiles) && snapshot.unrelatedChangedFiles.length > 0) {
        const allBlueprintScopes = (bp.phases || []).flatMap(p => [
          ...(p.stages?.freeze?.sharedFiles || []),
          ...(p.stages?.build?.waves || []).flatMap(w => (w.slices || []).flatMap(s => s.writeScopes || []))
        ]);
        const rogue = snapshot.unrelatedChangedFiles.filter(f => !baseline.has(digest(f)) && !match(f, allBlueprintScopes));
        if (rogue.length > 0) {
          return missing(`存在超出全部蓝图阶段范围的未归属变更：${rogue.slice(0, 4).join('、')}`);
        }
      }
    }
    snapshot.lineCount = snapshot.files.reduce((n, file) => n + (snapshot.lineCounts[file] ?? 501), 0);
    snapshot.frozenAt = stored.frozenAt;
    snapshot.accepted = bp.envCheck.userAcceptedDegradation;
    const checkpoint = stored.checkpoint;
    if (stage === 'checkpoint') {
      if (checkpoint?.digest !== snapshot.digest) {
        phase.checkpoint = { digest: snapshot.digest, at: now, repairs: checkpoint ? checkpoint.repairs + 1 : 0 };
        if (!markStateKey(key, { ...stored, receiptRef: '', checkpoint: phase.checkpoint }, { dataDir, now })) return missing('无法保存审查快照');
        phase.stages.review.cleanZero = false;
        phase.stages.verify.status = 'pending';
        phase.stages.verify.evidence = '';
      } else phase.checkpoint = checkpoint;
      return { ok: true };
    }
    if (!checkpoint || checkpoint.digest !== phase.checkpoint?.digest || checkpoint.at !== phase.checkpoint.at) return missing('执行板与本机验收快照不一致');
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot));
    const phaseSliceIds = new Set(phaseSlices.map(s => s.id));
    const repairAuthorized = [];
    for (const sid of phaseSliceIds) {
      const list = bp.runtime?.sliceEvidence?.[sid]?.repairAuthorized;
      if (Array.isArray(list)) repairAuthorized.push(...list);
    }
    const phaseAttempts = (bp.runtime?.attempts || []).filter(a => a && phaseSliceIds.has(a.sliceId));
    const otherPhaseMemberNames = new Set();
    if (isV2 && otherUnfinishedPhases.length > 0) {
      const otherPhaseIds = new Set(otherUnfinishedPhases.map(p => p.id));
      for (const op of otherUnfinishedPhases) {
        for (const w of (op.stages?.build?.waves || [])) {
          for (const s of (w.slices || [])) {
            if (s.owner) otherPhaseMemberNames.add(String(s.owner).toLowerCase());
          }
        }
      }
      for (const att of (bp.runtime?.attempts || [])) {
        if (att && otherPhaseIds.has(att.phaseId)) {
          if (att.memberName) otherPhaseMemberNames.add(String(att.memberName).toLowerCase());
          if (att.plannedOwner) otherPhaseMemberNames.add(String(att.plannedOwner).toLowerCase());
        }
      }
    }
    const proof = evaluateBlueprintEvidence({
      external: dragonAuthors(bp, phase, phaseSlices, { dataDir, match }, members),
      phase, members, root: family.root, previousRoots: family.previousRoots, roles, snapshot, checkpoint, stage: stage === 'production' ? 'verify' : stage, match, workspaceRoot: bp.workspaceRoot,
      repairAuthorized, attempts: phaseAttempts, otherPhaseMemberNames, phaseScopes
    });
    if (!proof.ok || stage === 'review' || bp.version !== 3) return proof;
    const allowed = new Set([family.root, ...family.previousRoots].map(digest));
    const roots = members.filter(m => allowed.has(m.id));
    const receipts = roots.flatMap(m => m.receipts).filter(r => r.at >= checkpoint.at);
    const acceptance = evaluateAcceptanceRequirements(bp, { phaseId: phase.id, workspaceRoot: bp.workspaceRoot,
      candidateDigest: snapshot.digest, receipts, authorIds: proof.authors,
      signoffs: roots.flatMap(m => m.signoffs), authorizations: roots.flatMap(m => m.authorizations),
      scope: stage === 'production' ? 'production' : 'local' });
    if (!acceptance.ok) return { ...missing(acceptance.gaps.join('；')), acceptance };
    proof.checks = acceptance.items;
    proof.receiptRef = digest([bp.id, phase.id, snapshot.digest, proof.authors, proof.reviewers, proof.checks]);
    if (stage === 'land') {
      if (phase.status === 'completed') {
        if (!stored.receiptRef || stored.receiptRef !== proof.receiptRef || stored.receiptRef !== bp.runtime.phaseEvidence[phase.id]?.receiptRef) return missing('原阶段交付凭据缺失或已过期，不能重新签发');
      } else if (!markStateKey(key, { ...stored, receiptRef: proof.receiptRef }, {dataDir, now})) return missing('阶段凭据未写入');
    }
    return proof;
  } catch {
    return missing('宿主轨迹或验收证据不可读，保留计划并重新核对');
  }
}
