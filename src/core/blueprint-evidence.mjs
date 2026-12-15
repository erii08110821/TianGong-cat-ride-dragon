// 只从宿主的根/成员关系和配对回执生成事实，不接收 CLI 提交的成员名单、测试结论或源码。
import { readFileSync, statSync } from 'node:fs';
import { relative, resolve, join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getAntigravityRoot, readConversationFamilySummaries, READ_ONLY_OR_SANDBOX_SUBAGENTS } from './antigravity-db.mjs';
import { classifyToolResult, pendingToolBatch, resultHeader, toolCallKey } from './tool-result.mjs';
import { unwrapJsonString } from './insights-contract.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { getStateKey, markStateKey } from './state.mjs';
import { loadSettings } from './settings.mjs';
import { captureBlueprintSnapshot } from './blueprint-snapshot.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const missing = message => ({ ok: false, code: 'EVIDENCE_INCOMPLETE', message });
const local = (root, file) => {
  if (typeof file !== 'string' || !file) return '';
  const path = file.startsWith('file:') ? fileURLToPath(file) : file;
  const rel = relative(root, resolve(root, path)).replaceAll('\\', '/');
  return isAbsolute(rel) || rel.startsWith('../') || rel === '..' ? '' : rel;
};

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
  const incomplete = () => {
    if (!batch?.remaining.size) return;
    // 不能因缺了某一项回执，把早先的成功视为新一轮验证成功。
    for (const call of requests) {
      if (call.name !== 'run_command') continue;
      const command = String(call.args?.CommandLine || '').trim();
      if (out.some(r => r.command === command)) out.push({ name: call.name, command, at: call.at, passed: false });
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
    if (!batch || entry.type !== 'GENERIC') continue;
    const call = batch.take(entry);
    if (!call) continue;
    const { name, args = {}, model, at } = call;
    const command = name === 'run_command';
    const header = resultHeader(entry.content);
    const range = name === 'read_file' && /^Showing lines (\d+)-(\d+) of (\d+)\b/.exec(header.body);
    const passed = entry.status === 'DONE' && classifyToolResult(entry, { command }) === 'completed' &&
      (!command || ((entry.exit_code ?? entry.exitCode ?? 0) === 0 && !entry.truncated_fields?.includes('content'))) &&
      (name !== 'read_file' || Boolean(range && !entry.truncated_fields?.includes('content')));
    const cmd = command ? String(args.CommandLine || '').trim() : '';
    // 只收命令实际返回的补丁文件头。--stat、空差异、截断或管道中的任意文本都不能替代覆盖。
    const patches = passed && /^git\s+diff(?:\s|$)/.test(cmd) && !/[\r\n;|&<>`$]/.test(cmd) &&
      !/--(?:stat|numstat|name-only|name-status|output|ext-diff|textconv|word-diff|irreversible-delete)\b/.test(cmd) &&
      !/The tool's output was truncated/.test(entry.content)
      ? [...header.body.matchAll(/^--- (?:a\/(.+)|\/dev\/null)\r?\n\+\+\+ (?:b\/(.+)|\/dev\/null)\r?\n@@ /gm)]
        .map(m => local(root, m[2] || m[1])).filter(Boolean) : [];
    pending.push({ name, model, at, passed, patches,
      ...(name === 'invoke_subagent' && passed ? { created: creationReceipt(header.body, args) } : {}),
      ...(name === 'send_message' && passed && typeof args.Message === 'string' && args.Message.trim()
        ? { recipient: digest(String(unwrapJsonString(args.Recipient || ''))) } : {}),
      completedAt: Date.parse(header.completed || entry.created_at),
      ...(range ? { range: range.slice(1).map(Number) } : {}), path: local(root, args.Path ?? args.TargetFile ?? args.path ?? args.filePath),
      command: cmd,
      cwd: args.Cwd || args.WorkingDirectory || '',
      skipped: command && /(?:\b[1-9]\d*\s+(?:skipped|pending)\b|\bskipped\s*[:=]?\s*[1-9]|跳过\s*[1-9])/i.test(entry.content),
      report: name === 'post_message' ? String(args.text || '').trim() : '' });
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
    if (!paths.has(r.path)) paths.set(r.path, []);
    paths.get(r.path).push(r.range);
  }
  const verified = [];
  for (const [path, ranges] of paths) {
    const total = ranges[0][2];
    let through = 0;
    for (const [start, end, size] of ranges.sort((a, b) => a[0] - b[0])) {
      if (size !== total || start < 1 || start > through + 1 || end < start || end > total) { through = 0; break; }
      through = Math.max(through, end);
    }
    if (through > 0 && through === total) verified.push(path);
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
  return { id: digest(row.conversationId), name: row.agentName, parent: row.parentConversationId,
    idle: row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.notFullyIdle, killed: row.killed,
    descriptor: readDescriptor(row, dir),
    models: [...new Set(replies.map(e => e.model))], receipts,
    tools: replies.flatMap(e => (e.tool_calls || []).map(c => c.name)), first: Date.parse(entries[0]?.created_at) };
}

const readOnly = new Set(['read_file', 'list_dir', 'grep_search', 'find_by_name', 'read_board', 'post_message', 'swarm_wait', 'view_file', 'search_files', 'update_focus']);
const writes = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content']);

// 日常代理不是工程终审。核验本轮真实委托已被独立成员执行、取证并回报，不用角色名或启动回执代替交付。
export function confirmReviewDelegations({ entries, requests, conversationId, appDataDir, workspaceRoot, changedFiles }) {
  if (!requests.length || !conversationId || !workspaceRoot || !changedFiles?.length) return false;
  try {
    const receipts = collectBlueprintReceipts(entries, workspaceRoot);
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
    const anchor = family.find(r => r.conversationId === conversationId);
    if (!anchor || anchor.parentConversationId) return false;
    const children = new Map(family.filter(r => r.parentConversationId === conversationId && r.projectId === anchor.projectId)
      .map(r => [digest(r.conversationId), r]));
    const targets = new Set(changedFiles.map(path => local(workspaceRoot, path)));
    if (targets.has('')) return false;
    const covered = new Set();
    const used = new Set();
    for (const request of requests) {
      const candidates = receipts.filter(r => r.at === request.at && r.passed && !used.has(r) && (request.recipient ?
        r.name === 'send_message' && r.recipient === digest(request.recipient) :
        r.created?.role === request.role && r.created.typeName === request.type));
      if (candidates.length !== 1) return false;
      const receipt = candidates[0];
      used.add(receipt);
      const child = children.get(receipt.created?.id || receipt.recipient);
      if (!child || child.isRunning || child.status !== 'CASCADE_RUN_STATUS_IDLE') return false;
      const member = readMember(child, getAntigravityRoot(appDataDir), workspaceRoot);
      if (!member.descriptor || !member.models.length || member.models.some(m => !m) ||
          (receipt.created && (member.descriptor.role !== request.role || member.descriptor.typeName !== request.type)) ||
          member.tools.some(name => writes.has(name) || /(?:apply_edits|apply_patch|patch_file|write_to_file|invoke_subagent|run_workflow|^swarm$)/.test(name))) return false;
      const actions = member.receipts.filter(r => r.passed && r.at >= request.at);
      const report = actions.findLast(r => r.name === 'send_message' && r.recipient === digest(conversationId));
      if (!report) return false;
      const paths = reviewedFiles(actions, report.at);
      for (const r of actions) {
        if (r.patches.length && r.completedAt <= report.at &&
            (!r.cwd || !relative(workspaceRoot, resolve(workspaceRoot, r.cwd)))) paths.push(...r.patches);
      }
      if (!paths.some(path => targets.has(path))) return false;
      for (const path of paths) covered.add(path);
    }
    return [...targets].every(path => covered.has(path));
  } catch { return false; }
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

export function evaluateBlueprintEvidence({ phase, members, root, roles, snapshot, checkpoint, stage, match, workspaceRoot }) {
  const { build, review, verify, land } = phase.stages;
  const slices = build.waves.flatMap(w => w.slices);
  if (!snapshot.ok || !snapshot.files.length) return missing('没有可核实的工作树变更');
  if (new Set(members.map(m => m.id)).size !== members.length || members.some(m => !m.id)) return missing('成员身份重复或缺失');
  if (verify.mode === 'degraded' && !snapshot.accepted) return missing('降级验证未经确认');
  const coordinator = members.find(m => m.id === digest(root));
  const created = coordinator?.receipts.filter(r => r.name === 'invoke_subagent' && r.passed && r.created).map(r => r.created) || [];
  const owns = (member, owner) => {
    if (member.parent !== root) return false;
    if (!member.descriptor) return member.name === owner && !created.some(c => c.id === member.id);
    const matches = created.filter(c => c.id === member.id);
    if (matches.length !== 1 || READ_ONLY_OR_SANDBOX_SUBAGENTS.has(matches[0].typeName)) return false;
    return matches[0].role === owner && member.descriptor.role === owner &&
      member.descriptor.typeName === matches[0].typeName && member.name === matches[0].typeName;
  };
  const authors = new Set();
  for (const slice of slices) {
    const owners = members.filter(m => owns(m, slice.owner));
    const expected = slice.tier === 'L1' ? roles.l1Core : slice.transfer ? roles.fixer : roles.l2Worker;
    if (slice.transfer) {
      const retired = members.find(m => m.id === slice.transfer.retired);
      if (!retired?.idle || !retired.killed || retired.parent !== root || retired.name !== slice.transfer.from ||
          retired.receipts.some(r => writes.has(r.name) && r.passed && (!r.path || !match(r.path, slice.writeScopes)))) return missing('替补交接证据不符');
      authors.add(retired.id);
    }
    if (owners.length !== 1 || !owners[0].idle || !expected || owners[0].models.length !== 1 || owners[0].models[0] !== expected) {
      return missing('实施者身份、档位或收口未确认：' + slice.id);
    }
    const owner = owners[0];
    if (owner.id === digest(root)) return missing('协调者不能冒充独立成员');
    const files = owner.receipts.filter(r => writes.has(r.name) && r.passed);
    if (!files.length || files.some(r => !r.path || !match(r.path, slice.writeScopes))) return missing('写入范围未确认：' + slice.id);
    authors.add(owner.id);
  }
  const changed = new Set(snapshot.files);
  for (const m of members) {
    if (!authors.has(m.id) && m.receipts.some(r => writes.has(r.name) && r.passed && changed.has(r.path) &&
        (!snapshot.frozenAt || !r.at || r.at >= snapshot.frozenAt))) return missing('成员归属异常：非作者写入了交付范围');
  }
  for (const path of snapshot.files) {
    if (!members.some(m => authors.has(m.id) && m.receipts.some(r => r.passed && writes.has(r.name) && r.path === path))) {
      return missing('存在未合流或归属不明的变更');
    }
  }
  const id = snapshot.digest;
  if (!checkpoint || checkpoint.digest !== id) return missing('需要在当前快照重新开始审查');
  const reports = [];
  for (const m of members) {
    if (m.id === digest(root) || !/^(?:reviewer|final)-\d+$/.test(m.name) || m.parent !== root || authors.has(m.id) || !m.idle || m.models.length !== 1 || m.models[0] !== roles.codeReviewer) continue;
    if (m.tools.some(t => !readOnly.has(t))) return missing('审查员使用了未核实的可写能力');
    const current = m.receipts.filter(r => r.at >= checkpoint.at && r.passed);
    const verdicts = current.filter(r => r.name === 'post_message' && r.report.startsWith('TG-REVIEW ' + id + ' '));
    if (verdicts.some(r => !r.report.startsWith('TG-REVIEW ' + id + ' PASS 0/0/0\n') ||
        r.report.split('\n').slice(1).join('').trim().length < 10)) {
      return missing('独立审查尚未清零，请按编号派回原作者并在新快照复审');
    }
    const report = verdicts.at(-1);
    if (!report) continue;
    const paths = reviewedFiles(current, report.at);
    if (!paths.some(path => changed.has(path))) return missing('审查回报前没有完整读取所核对的变更');
    reports.push({ id: m.id, final: /^final-\d+$/.test(m.name), first: m.first, at: report.at, paths });
  }
  const initial = reports.filter(r => !r.final);
  const covers = list => snapshot.files.every(path => list.some(r => r.paths.includes(path)));
  if (initial.length < (review.strategy === 'dual' ? 2 : 1) || !covers(initial)) return missing('独立审查覆盖或实际模型档位不足');
  const finalRequired = review.requireCleanFinalAudit || checkpoint.repairs >= 2 || snapshot.files.length > 35 || snapshot.lineCount > 500;
  const finals = reports.filter(r => r.final && r.first > Math.max(...initial.map(i => i.at)));
  if (finalRequired && !covers(finals)) return missing('需要清零后新建的独立终审，且须覆盖本次变更');
  if (stage !== 'review') {
    if (verify.visualCheck && !hasVisualEvidence(members, authors, reports, roles, checkpoint, root)) {
      return missing('缺少独立视觉验收：需要浏览器拍摄、独立视觉成员读取同图及控制台核对回执');
    }
    for (const cmd of new Set([...slices.map(s => s.verifyCmd), land.regressionCmd])) {
      const last = coordinator?.receipts.filter(r => r.name === 'run_command' && r.command === cmd && r.at >= checkpoint.at).at(-1);
      if (!cmd || !last?.passed || last.skipped || (last.cwd && relative(workspaceRoot, resolve(workspaceRoot, last.cwd)))) {
        return missing('需要当前工作区、当前版本对应的完整验证回执（失败、跳过或仅启动均不通过）');
      }
    }
  }
  if (stage === 'land' && members.some(m => m.id !== digest(root) && (!m.killed || !m.idle))) return missing('仍有在途或未退役成员');
  return { ok: true, authors: [...authors], reviewers: reports.map(r => r.id), finalRequired };
}

function hasVisualEvidence(members, authors, reports, roles, checkpoint, root) {
  const clearedAt = Math.max(...reports.map(r => r.at));
  for (const observer of members) {
    if (observer.parent !== root || !/^visual-\d+$/.test(observer.name) || !observer.idle || authors.has(observer.id) ||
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

function evidenceKey(bp, phase) {
  return `${bp.activeConversationId}::delivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, phase.id]).slice(0, 24)}`;
}

// 只保存原有脏文件的路径摘要和内容摘要，不能把用户先前的改动归给新派出的成员。
export function transferBlueprintBaseline(bp, phase, oldHash, options) {
  const stored = getStateKey(evidenceKey({ ...bp, approvalHash: oldHash }, phase), options);
  return stored?.baseline && markStateKey(evidenceKey(bp, phase), { baseline: stored.baseline, frozenAt: stored.frozenAt, checkpoint: stored.checkpoint }, options);
}

export function captureBlueprintBaseline(bp, phase, options) {
  const key = evidenceKey(bp, phase);
  const previous = getStateKey(key, options);
  if (previous?.baseline) return true;
  if (phase.stages.freeze.status === 'completed') return false;
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok) return false;
  return markStateKey(key, { frozenAt: options.now, baseline: snapshot.files.map(path => [digest(path), snapshot.versions[path]]) }, options);
}

export function checkBlueprintDelivery(bp, phase, stage, { dataDir, appDataDir, match, now }) {
  try {
    const root = bp.activeConversationId;
    const rows = readConversationFamilySummaries(root, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
    const anchor = rows.find(r => r.conversationId === root);
    if (!anchor || anchor.parentConversationId || !anchor.projectId || rows.some(r => r.projectId !== anchor.projectId ||
        r.workspaceUris.length !== 1 || relative(resolve(bp.workspaceRoot), fileURLToPath(r.workspaceUris[0])))) return missing('宿主会话、项目或工作区不一致');
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const commands = phase.stages.build.waves.flatMap(w => w.slices.map(s => s.verifyCmd)).concat(phase.stages.land.regressionCmd);
    const snapshot = captureBlueprintSnapshot(bp.workspaceRoot, { environment: digest([bp.approvalHash, phase.id, roles, process.version, process.platform, process.arch]), commands });
    if (!snapshot.ok) return missing('工作树或环境指纹不可用');
    const key = evidenceKey(bp, phase);
    const stored = getStateKey(key, { dataDir, now });
    if (!Array.isArray(stored?.baseline)) return missing('缺少冻结时的工作树基线');
    const baseline = new Map(stored.baseline);
    const current = new Set(snapshot.files.map(path => digest(path)));
    if ([...baseline.keys()].some(hash => !current.has(hash))) return missing('原有改动消失，请先核对合流状态');
    snapshot.files = snapshot.files.filter(path => baseline.get(digest(path)) !== snapshot.versions[path]);
    snapshot.lineCount = snapshot.files.reduce((n, file) => n + (snapshot.lineCounts[file] ?? 501), 0);
    snapshot.frozenAt = stored.frozenAt;
    snapshot.accepted = bp.envCheck.userAcceptedDegradation;
    const checkpoint = stored.checkpoint;
    if (stage === 'checkpoint') {
      if (checkpoint?.digest !== snapshot.digest) {
        phase.checkpoint = { digest: snapshot.digest, at: now, repairs: checkpoint ? checkpoint.repairs + 1 : 0 };
        if (!markStateKey(key, { baseline: stored.baseline, frozenAt: stored.frozenAt, checkpoint: phase.checkpoint }, { dataDir, now })) return missing('无法保存审查快照');
        phase.stages.review.cleanZero = false;
        phase.stages.verify.status = 'pending';
        phase.stages.verify.evidence = '';
      } else phase.checkpoint = checkpoint;
      return { ok: true };
    }
    if (!checkpoint || checkpoint.digest !== phase.checkpoint?.digest || checkpoint.at !== phase.checkpoint.at) return missing('执行板与本机验收快照不一致');
    const members = rows.map(row => readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot));
    return evaluateBlueprintEvidence({ phase, members, root, roles, snapshot, checkpoint, stage, match, workspaceRoot: bp.workspaceRoot });
  } catch {
    return missing('宿主轨迹或验收证据不可读，保留计划并重新核对');
  }
}
