import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { previewTierChange } from '../src/core/memory-tier-change.mjs';
import {
  createInboxProposal, getMemoryRevision, getProjectMemoryById, listInboxProposals, listMemoryEvents,
  listMemoryRevisions, listProjectMemories, recordMemoryEvents, recordMemoryHits, upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import {
  applyMemoryPatch, materializeMemoryFile, rollbackMemoryRevision, saveMemory
} from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

function fixture(t, { withGuard = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-review-actions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = mkdirSync(join(dir, 'data'), { recursive: true });
  const workspaceRoot = mkdirSync(join(dir, 'repo'), { recursive: true });
  const now = Date.now();
  const ctx = { dataDir, now };
  const hash = workspaceHash(workspaceRoot);
  const home = resolveTiangongHomeForData(dataDir);
  const add = (title, body = '原有内容') => {
    const type = withGuard ? 'lesson' : 'project';
    const result = saveMemory({ title, body, workspaceRoot, type, why: '需要复核', howToApply: '测试时' },
      { ...ctx, now: now - (withGuard ? 40 * 86_400_000 : 500) });
    assert.equal(result.ok, true, result.message);
    return result;
  };
  const memory = add('项目约定');
  const { id, filePath } = memory;
  if (withGuard) {
    const memoryId = add('同根因守卫').id;
    const params = { ...ctx, now: now - 31 * 86_400_000 };
    const { id: proposalId } = createInboxProposal({
      targetKind: 'tier_change', workspaceHash: hash, title: '脚本守卫',
      draftPayload: { memoryId, toTier: 'T3', reason: '约束脚本', guard: { mode: 'warn', patterns: ['node -e :escaped_quote'] } }
    }, params);
    const { approvalHash } = previewTierChange({ ...params, proposalId });
    const res = applyInboxProposalDecision({ ...params, proposalId, approvalHash, decision: 'approved' });
    assert.ok(res.ok && !res.permitPending && !res.indexPending, res.error);
  }
  const row = (key = id) => getProjectMemoryById(key, ctx);
  const revisions = (key = id) => listMemoryRevisions(key, ctx);
  const inbox = key => listInboxProposals(ctx).find(item => item.id === key);
  let n = 0;
  function proposal(operation, patch = {}, extra = {}, snapshot = {}, target = id, grant) {
    if (operation === 'retire') {
      grant = reviewMemories(ctx).topics.find(topic => topic.snapshot.memory.id === target);
      assert.ok(grant?.snapshot.operations.includes('retire'));
    }
    const runDir = join(getEvolveRunsRoot(ctx), 'review-' + ++n);
    mkdirSync(runDir, { recursive: true });
    const topicKey = grant?.topicKey || 'review-' + target;
    const merge = (extra.mergeIds || []).map(id => ({ id }));
    const externalDuplicateIds = patch.duplicateOf ? [patch.duplicateOf.memoryId] : [];
    const topic = grant || {
      workspaceHash: row(target).workspaceHash, topicKey, allowedTargets: ['memory_update'],
      memoryIds: [target, ...(extra.mergeIds || []), ...externalDuplicateIds],
      snapshot: { memory: { id: target }, operations: [operation], merge, externalDuplicateIds, ...snapshot }
    };
    const start = startEvolutionRun({ ...ctx, kind: 'review', runDir, topics: [topic] });
    assert.ok(start.ok, start.error);
    const runId = start.runId;
    assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'review-session-' + runId }).ok);
    const file = join(runDir, 'proposals.json');
    const draftPayload = {
      operation, action: operation === 'retire' ? 'forget' : 'update', reason: '根据反例复核', memoryId: target, patch, ...extra
    };
    writeFileSync(file, JSON.stringify({
      runId, decisions: [{ topicKey, verdict: 'accepted', reason: '需要调整', proposalIndexes: [0], memoryId: target }],
      proposals: [{ targetKind: 'memory_update', title: '测试复审' + n, draftPayload }]
    }));
    const submitted = importEvolutionReport({ ...ctx, runId, file });
    assert.equal(submitted.ok, true, submitted.error);
    return listInboxProposals(ctx).find(p => p.evidence.runId === runId).id;
  }
  const approve = (proposalId, overrides) => applyInboxProposalDecision({
    ...ctx, proposalId, decision: 'approved', workspaceRoot, ...overrides
  });
  const undo = key => rollbackMemoryRevision(key, { ...ctx, now: now + 100 });
  const event = (eventType = 'missed', workspace = workspaceHash(dir)) => {
    assert.equal(recordMemoryEvents([{
      memoryId: id, workspaceHash: workspace, eventType, ts: now - 100, conversationId: 'failure',
      detail: { source: 'attribution', reportedExitCode: 1 }
    }], ctx).inserted, 1);
    return listMemoryEvents(id, ctx).find(e => e.eventType === eventType).id;
  };
  return { ctx, now, home, id, filePath, hash, dir, row, revisions, add, proposal, approve, undo, inbox, event };
}

test('复审原件中关键词在命令之前时保留数组和类别顺序，可正常批准', t => {
  const f = fixture(t);
  const triggers = [{ kind: 'keyword', value: '构建' }, { kind: 'command', value: 'example build' }];
  const id = f.proposal('rewrite', { body: '先检查项目配置', triggers });
  assert.deepEqual(f.inbox(id).draftPayload.patch.triggers, triggers);
  const result = f.approve(id);
  assert.ok(result.ok, result.error);
});

test('复审只修改明确提议的触发类别，保留精确指纹、未列出的触发器及其证据', t => {
  const f = fixture(t);
  assert.equal(applyMemoryPatch(f.id, { triggers: [
    { kind: 'fingerprint', value: '0123456789abcdef', evidence: { from: 'history' } },
    { kind: 'path', value: 'lib/*', evidence: { from: 'user' } }
  ] }, { actor: 'panel' }, f.ctx).ok, true);
  const old = f.row().triggers;
  const id = f.proposal('rewrite', { body: '按反例改写', triggers: [{ kind: 'keyword', value: '演示' }] });
  const applied = f.approve(id);
  assert.ok(applied.ok, applied.error);
  assert.deepEqual(f.row().triggers.filter(t => t.kind !== 'keyword'), old);
  assert.equal(f.row().triggers.find(t => t.kind === 'keyword').value, '演示');
  assert.ok(f.undo(applied.revisionId).ok);
  assert.deepEqual(f.row().triggers.map(t => [t.kind, t.value, t.evidence]), old.map(t => [t.kind, t.value, t.evidence]));
});

for (const operation of ['rewrite', 'supersede', 'verify', 'retire']) {
  test('复审处置、批准、双向审计与撤销 ' + operation, t => {
    const f = fixture(t, { withGuard: operation === 'retire' });
    const original = f.row();
    const patch = operation === 'verify' ? { reviewDueMs: f.now + 5000 } : operation === 'retire' ? {} :
      { body: '更正后的内容', triggers: [{ kind: 'keyword', value: '复核' }] };
    const p = f.proposal(operation, patch);
    assert.equal(f.inbox(p).status, 'pending');
    assert.deepEqual(f.row(), original);
    const result = f.approve(p);
    assert.ok(result.ok, result.error);
    assert.equal(result.indexPending, false);
    assert.equal(f.inbox(p).status, 'approved');
    const [revision] = f.revisions();
    assert.equal(revision.id, result.revisionId);
    assert.equal(revision.action, 'review');
    assert.equal(revision.evidence.operation, operation);
    assert.equal(revision.evidence.proposalId, p);
    assert.equal(revision.before.body, original.guidance);
    assert.equal(listMemoryEvents(f.id, f.ctx)[0].detail.revisionId, revision.id);
    if (operation === 'verify') assert.equal(f.row().reviewDueMs, patch.reviewDueMs);
    else if (operation === 'retire') {
      assert.equal(f.row().status, 'archived');
      assert.equal(existsSync(f.filePath), false);
    } else {
      assert.equal(f.row().guidance, patch.body);
      assert.equal(f.row().tier, 'T2');
      assert.match(readFileSync(f.filePath, 'utf8'), /更正后的内容/);
    }
    recordMemoryHits([f.id], { ...f.ctx, now: f.now + 1 });
    const undo = f.undo(result.revisionId);
    assert.ok(undo.ok, undo.message);
    assert.equal(f.row().hitCount, 1);
    for (const key of ['id', 'scope', 'workspaceHash', 'tier', 'triggers', 'guidance', 'status', 'reviewDueMs', 'health']) {
      assert.deepEqual(f.row()[key], original[key], key);
    }
    assert.match(readFileSync(f.row().filePath, 'utf8'), /原有内容/);
    assert.equal(f.revisions()[0].evidence.rollbackOf, revision.id);
    assert.equal(f.undo(revision.id).code, 'ALREADY_ROLLED_BACK');
    assert.equal(f.undo(undo.revisionId).ok, false);
  });
}

test('复审合并多个原件，点任一修订撤销整组，原路径另有用户文件时保留', t => {
  const f = fixture(t);
  const second = f.add('同题二'), third = f.add('同题三');
  const topic = reviewMemories(f.ctx).topics.find(item => item.memoryIds[0] === f.id);
  assert.ok(topic?.snapshot.operations.includes('merge'));
  const p = f.proposal('merge', { body: '归并后的内容' }, { mergeIds: [second.id, third.id] }, {}, f.id, topic);
  const result = f.approve(p);
  assert.ok(result.ok, result.error);
  assert.equal(result.revisionIds.length, 3);
  assert.equal(f.row().guidance, '归并后的内容');
  for (const item of [second, third]) {
    assert.equal(f.row(item.id).status, 'archived');
    assert.equal(existsSync(item.filePath), false);
  }
  writeFileSync(second.filePath, '用户新文件');
  const undo = f.undo(result.revisionIds[2]);
  assert.ok(undo.ok, undo.message);
  assert.equal(readFileSync(second.filePath, 'utf8'), '用户新文件');
  assert.notEqual(f.row(second.id).filePath, second.filePath);
  for (const id of [f.id, second.id, third.id]) {
    assert.equal(f.row(id).status, 'active');
    assert.match(readFileSync(f.row(id).filePath, 'utf8'), /原有内容/);
  }
  assert.ok(result.revisionIds.every(id => getMemoryRevision(id, f.ctx).rolledBackMs));
});

const parts = [{ title: '分支乙', guidance: '对应第二项' }, { title: '分支丙', guidance: '对应第三项' }];

test('拆分保存独立文件、继承作用域与必要信息，整组撤销保留历史', t => {
  const f = fixture(t);
  const result = f.approve(f.proposal('split', { body: '分支甲' }, { parts }));
  assert.ok(result.ok, result.error);
  const children = listProjectMemories(f.ctx).filter(m => m.id !== f.id);
  assert.equal(children.length, 2);
  for (const child of children) {
    assert.equal(child.workspaceHash, f.hash);
    assert.equal(child.memoryType, 'project');
    assert.equal(child.why, f.row().why);
    assert.equal(child.governance, 'approved');
    assert.equal(child.sourceEvidence.splitFrom, f.id);
    assert.ok(readFileSync(child.filePath, 'utf8').includes(child.guidance));
  }
  const undo = f.undo(result.revisionId);
  assert.ok(undo.ok, undo.message);
  assert.equal(listProjectMemories(f.ctx).length, 1);
  assert.equal(f.row().guidance, '原有内容');
  for (const child of children) {
    assert.equal(existsSync(child.filePath), false);
    assert.equal(f.revisions(child.id)[0].after, null);
  }
});

test('旧项目中的过宽命令不能随空补丁扩域到全局', t => {
  const f = fixture(t);
  assert.ok(applyMemoryPatch(f.id, { tier: 'T1', triggers: [{ kind: 'command', value: 'rg *' }] }, { actor: 'panel' }, f.ctx).ok);
  const id = f.proposal('expand_scope', {}, {}, { expansion: { eventIds: [f.event()] } });
  const result = f.approve(id);
  assert.equal(result.ok, false);
  assert.match(result.error, /过宽/);
  assert.equal(f.inbox(id).status, 'pending');
  assert.equal(f.row().scope, 'project_private');
});

test('扩域时按实际反例迁往全局，撤销恢复项目，双向刷新目录索引', t => {
  const f = fixture(t);
  const p = f.proposal('expand_scope', {}, {}, { expansion: { eventIds: [f.event()] } });
  const result = f.approve(p);
  assert.ok(result.ok, result.error);
  assert.equal(result.memoryScope, 'global');
  assert.equal(f.row().workspaceHash, '');
  assert.equal(f.row().governance, 'approved');
  const globalPath = f.row().filePath;
  const index = path => readFileSync(join(dirname(path), 'MEMORY.md'), 'utf8');
  assert.notEqual(globalPath, f.filePath);
  assert.equal(existsSync(f.filePath), false);
  assert.match(index(globalPath), /项目约定/);
  assert.doesNotMatch(index(f.filePath), /项目约定/);
  const undo = f.undo(result.revisionId);
  assert.ok(undo.ok, undo.message);
  assert.equal(f.row().workspaceHash, f.hash);
  assert.equal(f.row().governance, 'auto');
  assert.equal(existsSync(globalPath), false);
  assert.match(index(f.filePath), /项目约定/);
  assert.doesNotMatch(index(globalPath), /项目约定/);
});

test('外部重复仅标注本项目原生记录，审批时复核开关，原件保持只读', t => {
  const f = fixture(t);
  const externalRef = join(f.dir, 'external.md');
  writeFileSync(externalRef, '外部文件');
  const ext = upsertProjectMemory({
    workspaceHash: f.hash, scope: 'project_private', sourceType: 'external', title: '外部经验', externalRef,
    sourceEvidence: { importer: 'claude' }, guidance: f.row().guidance, memoryType: 'project',
    why: '需要复核', howToApply: '测试时'
  }, f.ctx);
  const enable = enabled => updateTiangongConfig({ imports: { claude: { enabled } } }, { tiangongHome: f.home });
  enable(true);
  const p = f.proposal('merge', { duplicateOf: { memoryId: ext.id } });
  const original = readFileSync(f.filePath);
  enable(false);
  assert.equal(f.approve(p).ok, false);
  enable(true);
  const result = f.approve(p);
  assert.ok(result.ok, result.error);
  assert.equal(f.row().duplicateOf.memoryId, ext.id);
  assert.ok(f.undo(result.revisionId).ok);
  assert.equal(f.row().duplicateOf, null);
  assert.deepEqual(readFileSync(f.filePath), original);
  assert.equal(readFileSync(externalRef, 'utf8'), '外部文件');
  assert.equal(f.revisions(ext.id).length, 0);
});

test('普通收件箱条目伪造复审动作、回合许可丢失、同一毫秒内同文重存均不能批准', t => {
  const f = fixture(t, { withGuard: true });
  const fake = createInboxProposal({
    targetKind: 'memory_update', workspaceHash: f.hash, title: '伪造动作',
    draftPayload: { operation: 'retire', memoryId: f.id, action: 'forget', patch: {}, reason: '无权操作' }
  }, f.ctx);
  assert.equal(f.approve(fake.id).ok, false);
  const p = f.proposal('rewrite', { body: '待审核' });
  withEvolutionWriteTransaction(db => db.exec('DELETE FROM evolve_decisions'), f.ctx);
  assert.equal(f.approve(p).ok, false);
  const next = f.proposal('retire');
  assert.ok(applyMemoryPatch(f.id, { body: f.row().guidance }, { actor: 'panel' }, f.ctx).ok);
  assert.equal(f.approve(next).ok, false);
  assert.equal(f.row().status, 'active');
  assert.equal(f.row().guidance, '原有内容');
  assert.equal(listInboxProposals(f.ctx).filter(item => item.status === 'pending').length, 3);
});

for (const kind of ['同项目', '非反例', '已失效', '全局同名']) {
  test('扩域拒绝' + kind + '，原件与提案保持不变', t => {
    const f = fixture(t);
    const id = f.event(kind === '非反例' ? 'held' : 'failed', kind === '同项目' ? f.hash : undefined);
    const p = f.proposal('expand_scope', {}, {}, { expansion: { eventIds: [id] } });
    if (kind === '已失效') {
      withEvolutionWriteTransaction(db => db.prepare('DELETE FROM memory_events WHERE id=?').run(id), f.ctx);
    }
    if (kind === '全局同名') {
      const other = materializeMemoryFile(null, { upsert: {
        scope: 'global', title: f.row().title, guidance: '不覆盖全局同名记忆'
      } }, f.ctx);
      assert.ok(other.ok);
    }
    const original = readFileSync(f.filePath);
    assert.equal(f.approve(p).ok, false);
    assert.equal(f.inbox(p).status, 'pending');
    assert.equal(f.row().workspaceHash, f.hash);
    assert.deepEqual(readFileSync(f.filePath), original);
  });
}

for (const kind of ['手改', '缺失', '编码异常', '硬档', '跨域']) {
  test('合并关联原件异常即整组拒绝 ' + kind, t => {
    const f = fixture(t);
    const other = f.add('同题乙');
    if (kind === '硬档' || kind === '跨域') {
      withEvolutionWriteTransaction(db => {
        if (kind === '硬档') db.prepare("UPDATE project_memories SET tier='T3' WHERE id=?").run(other.id);
        else db.prepare("UPDATE project_memories SET scope='global', workspace_hash='' WHERE id=?").run(other.id);
      }, f.ctx);
    }
    const own = readFileSync(f.filePath);
    if (kind === '跨域') {
      // 主题登记允许包含全局记忆，关联归档仍须同一范围。
      assert.throws(() => f.proposal('merge', { body: '已合并' }, { mergeIds: [other.id] }), /许可/);
      assert.equal(listInboxProposals(f.ctx).length, 0);
    } else {
      const p = f.proposal('merge', { body: '已合并' }, { mergeIds: [other.id] });
      if (kind === '手改') writeFileSync(other.filePath, '未入库的改动');
      if (kind === '缺失') unlinkSync(other.filePath);
      if (kind === '编码异常') writeFileSync(other.filePath, Buffer.from([255, 254, 0, 12]));
      const bytes = kind === '缺失' ? null : readFileSync(other.filePath);
      assert.equal(f.approve(p).ok, false);
      assert.equal(f.inbox(p).status, 'pending');
      if (bytes) assert.deepEqual(readFileSync(other.filePath), bytes);
      else assert.equal(existsSync(other.filePath), false);
    }
    assert.deepEqual(readFileSync(f.filePath), own);
    assert.equal(f.revisions().length, 1);
    assert.equal(f.row(other.id).status, 'active');
  });
}

for (const kind of ['子项同名', '分支重名', '写入失败', '审批状态写入失败']) {
  test('拆分中断不遗留文件或部分修订 ' + kind, t => {
    const f = fixture(t);
    const p = f.proposal('split', { body: '分支甲' }, { parts: kind === '分支重名' ? [parts[0], parts[0]] : parts });
    if (kind === '子项同名') f.add(parts[1].title);
    if (kind === '审批状态写入失败') {
      withEvolutionWriteTransaction(db => db.exec(`
        CREATE TRIGGER fail_approval BEFORE UPDATE OF status ON evolution_inbox
        BEGIN SELECT RAISE(ABORT, 'test'); END;
      `), f.ctx);
    }
    const dir = dirname(f.filePath);
    const bytes = readFileSync(f.filePath);
    const files = readdirSync(dir);
    const rows = listProjectMemories(f.ctx);
    let written = 0;
    const spy = kind === '写入失败' && spyFsPaths(dir, {
      throwFor(name, path) {
        if (name === 'renameSync' && path.endsWith('.md') && ++written === 3) return new Error('分支写入失败');
      }
    });
    try { assert.equal(f.approve(p).ok, false); }
    finally { if (spy) spy.restore(); }
    if (spy) assert.equal(written, 4, '第三次落盘失败后应恢复母本');
    assert.deepEqual(readdirSync(dir), files);
    assert.deepEqual(readFileSync(f.filePath), bytes);
    assert.deepEqual(listProjectMemories(f.ctx), rows);
    assert.equal(f.inbox(p).status, 'pending');
    assert.equal(f.revisions().length, 1);
    assert.equal(listMemoryEvents(f.id, f.ctx).length, 1);
  });
}

for (const kind of ['手改', '同毫秒同文重存', '元数据变化', '撤销写入失败', '绕过复审撤销早期创建']) {
  test('拆分撤销失败不丢弃任何成员的后续修改 ' + kind, t => {
    const f = fixture(t);
    const first = f.revisions()[0].id;
    const result = f.approve(f.proposal('split', { body: '分支甲' }, { parts }));
    assert.ok(result.ok, result.error);
    const child = listProjectMemories(f.ctx).find(m => m.id !== f.id);
    if (kind === '手改') writeFileSync(child.filePath, '用户新内容');
    if (kind === '同毫秒同文重存') {
      assert.ok(applyMemoryPatch(child.id, { body: child.guidance }, { actor: 'panel' }, f.ctx).ok);
    }
    if (kind === '元数据变化') {
      withEvolutionWriteTransaction(db => db.prepare('UPDATE project_memories SET pinned=1 WHERE id=?').run(child.id), f.ctx);
    }
    const rows = listProjectMemories(f.ctx);
    const childBytes = readFileSync(child.filePath);
    const parentBytes = readFileSync(f.filePath);
    const spy = kind === '撤销写入失败' && spyFsPaths(f.filePath, {
      throwFor(name) { if (name === 'renameSync') return new Error('文件占用'); }
    });
    try {
      assert.equal(f.undo(kind === '绕过复审撤销早期创建' ? first : result.revisionId).ok, false);
    } finally { if (spy) spy.restore(); }
    assert.deepEqual(readFileSync(f.filePath), parentBytes);
    assert.deepEqual(readFileSync(child.filePath), childBytes);
    assert.deepEqual(listProjectMemories(f.ctx), rows);
    assert.ok(result.revisionIds.every(id => !getMemoryRevision(id, f.ctx).rolledBackMs));
  });
}

test('内嵌结构标题会导致正文回读不一致，拒绝不可逆的改写', t => {
  const f = fixture(t);
  const original = readFileSync(f.filePath);
  const p = f.proposal('rewrite', { body: '第一行\n**为什么：**它实际属于正文' });
  assert.equal(f.approve(p).ok, false);
  assert.equal(f.inbox(p).status, 'pending');
  assert.deepEqual(readFileSync(f.filePath), original);
  assert.equal(f.revisions().length, 1);
});

test('全局内容复审保留原作用域，核实时已到期的复核日无效', t => {
  const f = fixture(t);
  const global = materializeMemoryFile(null, { upsert: {
    scope: 'global', title: '通用说明', guidance: '初始内容', memoryType: 'reference'
  } }, f.ctx);
  assert.ok(global.ok);
  const overdue = f.proposal('verify', { reviewDueMs: f.now }, {}, {}, global.id);
  assert.equal(f.approve(overdue).ok, false);
  const p = f.proposal('rewrite', { body: '已核实的说明' }, {}, {}, global.id);
  const result = f.approve(p);
  assert.ok(result.ok, result.error);
  assert.equal(f.row(global.id).scope, 'global');
  assert.equal(f.row(global.id).workspaceHash, '');
  assert.equal(f.row(global.id).guidance, '已核实的说明');
  assert.ok(f.undo(result.revisionId).ok);
  assert.equal(f.row(global.id).guidance, '初始内容');
  assert.equal(f.revisions().length, 1);
});
