/**
 * 天工（TianGong）v0.23 记忆模型、路由、即时记忆写入与治理单元测试
 * - 覆盖记忆文件格式、§2.5 路由表、入参校验、项目记忆当场生效与撤销、收件箱审批落地、检索与文件对账
 * - 全部使用独立临时目录，绝不读写本机真实天工目录与插件数据目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import {
  getEvolutionDbPath,
  listInboxProposals,
  listMemoryEvents,
  listMemoryRevisions,
  listProjectMemories,
  updateMemoryStatus,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  computeMemoryContentHash,
  parseMemoryFile,
  serializeMemoryFile,
  slugifyMemoryTitle
} from '../src/core/memory-files.mjs';
import {
  MEMORY_ROUTE_KINDS,
  inferRouteKind,
  routeMemory,
  routeMemorySaveInput,
  validateMemoryPatch,
  validateMemorySaveInput
} from '../src/core/memory-routing.mjs';
import {
  applyMemoryPatch,
  forgetMemory,
  getMemories,
  reconcileMemoryFiles,
  rollbackMemoryRevision,
  saveMemory,
  searchMemoryEntries,
  updateMemory
} from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];
function makeEnv(prefix = 'tg-mem-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'Demo Repo');
  mkdirSync(ws, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  return { base, dataDir, ws, home: resolveTiangongHomeForData(dataDir), wsHash: workspaceHash(ws) };
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('记忆文件：YAML 头 + 正文 + 为什么 / 适用条件往返解析，标题片段与内容哈希稳定', () => {
  const text = serializeMemoryFile({
    id: 12,
    title: '提问先回答: 再动手',
    description: '用户提问时的做法',
    memoryType: 'feedback',
    scope: 'project_private',
    hosts: ['antigravity'],
    body: '用户提问时先回答问题，再改代码。',
    why: '用户多次纠正',
    howToApply: '最后一条消息是提问时',
    createdMs: Date.parse('2026-12-01T08:00:00'),
    updatedMs: Date.parse('2026-12-02T08:00:00')
  });
  assert.ok(text.startsWith('---\nid: 12\nname: "提问先回答: 再动手"\n'), 'name 含冒号时必须加引号');
  assert.match(text, /\ntype: feedback\nscope: project\nhosts: \["antigravity"\]\ncreated: 2026-12-01\nupdated: 2026-12-02\n/);
  assert.equal(text.endsWith('\n'), true);
  const parsed = parseMemoryFile(text);
  assert.equal(parsed.id, 12);
  assert.equal(parsed.title, '提问先回答: 再动手');
  assert.equal(parsed.memoryType, 'feedback');
  assert.equal(parsed.fileScope, 'project');
  assert.deepEqual(parsed.hosts, ['antigravity']);
  assert.equal(parsed.body, '用户提问时先回答问题，再改代码。');
  assert.equal(parsed.why, '用户多次纠正');
  assert.equal(parsed.howToApply, '最后一条消息是提问时');
  assert.equal(computeMemoryContentHash(text), computeMemoryContentHash(text));

  // 手工写的无 YAML 头文件：取首个标题
  const manual = parseMemoryFile('# 手工标题\n\n正文一行\n\n**Why:** 原因\n**How to apply:** 条件\n');
  assert.equal(manual.title, '手工标题');
  assert.equal(manual.why, '原因');
  assert.equal(manual.howToApply, '条件');
  assert.equal(slugifyMemoryTitle('A/B: 测试?标题'), 'A-B-测试-标题');
});

test('路由表（§2.5）：九类去向完整，memory_save 入参按作用域、类型与宿主推断路由', () => {
  assert.equal(MEMORY_ROUTE_KINDS.length, 9);
  assert.equal(routeMemory('project_decision').governance, 'immediate');
  assert.equal(routeMemory('project_feedback').scope, 'project_private');
  assert.equal(routeMemory('cross_project_preference').inboxKind, 'memory_global');
  assert.equal(routeMemory('host_tool_usage').requiresHosts, true);
  assert.equal(routeMemory('machine_fact').defaultType, 'reference');
  assert.equal(routeMemory('repo_pitfall').inboxKind, 'memory_shared');
  assert.equal(routeMemory('project_rule_change').target, 'project_rule');
  assert.equal(routeMemory('project_material').target, 'project_doc_pointer');
  assert.equal(routeMemory('reusable_workflow').inboxKind, 'skill_draft');
  assert.equal(routeMemory('unknown'), null);

  assert.equal(inferRouteKind({ type: 'feedback', hasWorkspace: true }), 'project_feedback');
  assert.equal(inferRouteKind({ type: 'project', scope: 'project' }), 'project_decision');
  assert.equal(inferRouteKind({ type: 'lesson', scope: 'global', hosts: ['antigravity'] }), 'host_tool_usage');
  assert.equal(inferRouteKind({ type: 'reference', scope: 'global' }), 'machine_fact');
  assert.equal(inferRouteKind({ type: 'feedback', scope: 'global' }), 'cross_project_preference');
  assert.equal(inferRouteKind({ type: 'lesson', scope: 'repo' }), 'repo_pitfall');
  assert.equal(inferRouteKind({ type: 'user' }), 'cross_project_preference', '无工作区时默认全局');
  assert.equal(routeMemorySaveInput({ type: 'project', workspaceRoot: '/x' }).kind, 'project_decision');
});

test('入参校验：类型与长度上限、feedback / project 缺为什么或适用条件即拒绝、检测到密钥即拒绝、相对日期提示', () => {
  const ok = validateMemorySaveInput({ type: 'lesson', title: '经验', body: '正文' });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.scope, 'global');
  assert.equal(validateMemorySaveInput({ type: 'bogus', title: 't', body: 'b' }).code, 'INVALID_TYPE');
  assert.equal(validateMemorySaveInput({ type: 'lesson', title: '', body: 'b' }).code, 'MISSING_FIELD');
  assert.equal(validateMemorySaveInput({ type: 'lesson', title: 'x'.repeat(81), body: 'b' }).code, 'TOO_LONG');
  assert.equal(validateMemorySaveInput({ type: 'lesson', title: 't', body: 'b'.repeat(4001) }).code, 'TOO_LONG');
  assert.equal(validateMemorySaveInput({ type: 'feedback', title: 't', body: 'b', howToApply: '适用' }).code, 'MISSING_WHY');
  assert.equal(validateMemorySaveInput({ type: 'project', title: 't', body: 'b', why: '原因' }).code, 'MISSING_HOW_TO_APPLY');
  const secret = validateMemorySaveInput({ type: 'reference', title: '服务器', body: '连接 postgres://admin:Sup3rPass@db.local:5432/app' });
  assert.equal(secret.ok, false);
  assert.equal(secret.code, 'SECRET_DETECTED');
  assert.equal(secret.message.includes('Sup3rPass'), false, '拒绝信息不得回显凭据原文');
  assert.equal(validateMemorySaveInput({ type: 'lesson', title: 't', body: 'b', hosts: ['Bad Host!'] }).ok, false);
  assert.equal(validateMemorySaveInput({ type: 'lesson', title: 't', body: 'b', triggers: { errorCategories: ['bad category'] } }).ok, false);
  const rel = validateMemorySaveInput({ type: 'project', title: 't', body: '下周迁移数据', why: '服务器未到', howToApply: '涉及存储时', workspaceRoot: '/x' });
  assert.equal(rel.ok, true);
  assert.equal(rel.warnings.length, 1);

  assert.equal(validateMemoryPatch({ id: 1, body: 'x' }).code, 'MISSING_REASON');
  assert.equal(validateMemoryPatch({ reason: '修订' }).code, 'EMPTY_PATCH');
  assert.equal(validateMemoryPatch({ reason: '修订', why: '' }, { currentType: 'feedback' }).code, 'MISSING_WHY');
  assert.equal(validateMemoryPatch({ reason: '修订', body: 'token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' }).code, 'SECRET_DETECTED');
});

test('memory_save 项目记忆：当场写文件、MEMORY.md、workspace.json、修订与账本；同名修订；取代旧条；查重提示', () => {
  const env = makeEnv();
  const ctx = { dataDir: env.dataDir, conversationId: 'conv-1' };
  const r1 = saveMemory({
    type: 'feedback',
    title: '提问先回答再动手',
    body: '用户提问时先回答问题再改代码。',
    why: '用户多次说先回答我的问题',
    howToApply: '用户最后一条消息是提问时',
    workspaceRoot: env.ws,
    triggers: { behaviors: ['answer_before_act'] }
  }, ctx);
  assert.equal(r1.ok, true);
  assert.equal(r1.governance, 'immediate');
  assert.equal(r1.route, 'project_feedback');
  assert.equal(r1.action, 'create');
  assert.equal(existsSync(r1.filePath), true);
  const dir = dirname(r1.filePath);
  assert.equal(basename(dir), `Demo-Repo-${env.wsHash.slice(0, 8)}`);
  assert.equal(dirname(dir), join(env.home, 'memory', 'projects'));
  const ws = JSON.parse(readFileSync(join(dir, 'workspace.json'), 'utf8'));
  assert.equal(ws.workspaceHash, env.wsHash);
  const index = readFileSync(join(dir, 'MEMORY.md'), 'utf8');
  assert.match(index, new RegExp(`#${r1.id} \\[feedback\\] 提问先回答再动手`));
  const file = readFileSync(r1.filePath);
  assert.notDeepEqual([...file.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

  const mem = listProjectMemories({ dataDir: env.dataDir, ids: [r1.id] })[0];
  assert.equal(mem.governance, 'auto');
  assert.equal(mem.tier, 'T2', '带触发器的记忆进入情境提醒档');
  assert.equal(mem.filePath, r1.filePath);
  assert.equal(mem.contentHash, computeMemoryContentHash(file.toString('utf8')));
  assert.deepEqual(listMemoryRevisions(r1.id, { dataDir: env.dataDir }).map((r) => r.action), ['create']);
  assert.equal(listMemoryEvents(r1.id, { dataDir: env.dataDir })[0].eventType, 'created');

  // 同名再次写入：按新内容修订，不新建
  const r2 = saveMemory({
    type: 'feedback',
    title: '提问先回答再动手',
    body: '用户提问时必须先回答问题，再动手改代码。',
    why: '用户多次纠正',
    howToApply: '用户最后一条消息是提问时',
    workspaceRoot: env.ws
  }, ctx);
  assert.equal(r2.ok, true);
  assert.equal(r2.id, r1.id);
  assert.equal(r2.action, 'update');
  assert.ok(readFileSync(r1.filePath, 'utf8').includes('必须先回答问题'));

  // 新决策取代旧决策：旧条归档、文件移出内容层、原文留在修订历史
  const old = saveMemory({ type: 'project', title: '数据存储暂不迁移', body: '等新服务器到位（2026-12-09）', why: '现有服务器性能不够', howToApply: '涉及数据存储时', workspaceRoot: env.ws }, ctx);
  const sup = saveMemory({
    type: 'project',
    title: '开始迁移数据存储',
    body: '新服务器已到位，2026-12-20 起迁移',
    why: '服务器到位',
    howToApply: '涉及数据存储时',
    workspaceRoot: env.ws,
    supersedes: [old.id]
  }, ctx);
  assert.deepEqual(sup.superseded, [old.id]);
  const oldRow = listProjectMemories({ dataDir: env.dataDir, ids: [old.id] })[0];
  assert.equal(oldRow.status, 'archived');
  assert.equal(oldRow.filePath, '');
  assert.equal(existsSync(old.filePath), false);
  assert.equal(listMemoryRevisions(old.id, { dataDir: env.dataDir })[0].action, 'supersede');
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8').includes('数据存储暂不迁移'), false, '归档记忆不进索引');

  // 查重提示
  const dupe = saveMemory({ type: 'feedback', title: '提问时先回答再动手', body: '用户提问时先回答再改代码', why: '原因', howToApply: '条件', workspaceRoot: env.ws }, ctx);
  assert.ok(dupe.similar.some((s) => s.id === r1.id && s.relation === 'duplicate'));

  // 缺少工作区的项目记忆被拒绝
  assert.equal(saveMemory({ type: 'project', title: 't', body: 'b', why: '原因', howToApply: '条件', scope: 'project' }, ctx).code, 'MISSING_WORKSPACE');
});

test('memory_save 全局与仓库共享：进收件箱；审批后全局记忆写文件、仓库共享经验写 .tiangong/memory.json', () => {
  const env = makeEnv('tg-mem-inbox-');
  const ctx = { dataDir: env.dataDir };
  const g = saveMemory({
    type: 'lesson',
    title: 'PowerShell 内联脚本',
    body: 'node -e 在 pwsh 下会被提前解析，改写到临时脚本文件',
    hosts: ['antigravity'],
    scope: 'global',
    triggers: { errorCategories: ['pwsh_parser_error'], commands: ['node -e'] }
  }, ctx);
  assert.equal(g.ok, true);
  assert.equal(g.governance, 'inbox');
  assert.equal(g.route, 'host_tool_usage');
  assert.equal(listProjectMemories({ dataDir: env.dataDir }).length, 0, '未批准前不得写入记忆');

  const approved = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: g.proposalId, decision: 'approved', now: Date.now() });
  assert.equal(approved.ok, true);
  const gm = listProjectMemories({ dataDir: env.dataDir, ids: [approved.memoryId] })[0];
  assert.equal(gm.scope, 'global');
  assert.equal(gm.memoryType, 'lesson');
  assert.deepEqual(gm.hosts, ['antigravity']);
  assert.deepEqual(gm.errorCategories, ['pwsh_parser_error']);
  assert.deepEqual(gm.commands, ['node -e']);
  assert.equal(gm.governance, 'approved');
  assert.equal(dirname(gm.filePath), join(env.home, 'memory', 'global'));
  assert.ok(readFileSync(join(env.home, 'memory', 'global', 'MEMORY.md'), 'utf8').includes('PowerShell 内联脚本'));

  // 全局记忆的修订走提案，批准后改写文件
  const upd = updateMemory({ id: gm.id, body: '扩展：python -c 与带引号的 rg 模式同样受影响', reason: '反例超出原适用范围' }, ctx);
  assert.equal(upd.governance, 'inbox');
  const updRes = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: upd.proposalId, decision: 'approved', now: Date.now() });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.targetKind, 'memory_update');
  assert.ok(readFileSync(gm.filePath, 'utf8').includes('python -c'));

  // 仓库坑：批准后写入仓库共享经验文件（含为什么与适用条件）
  const r = saveMemory({ type: 'lesson', title: '发版前同步 8 处版本号', body: '同时改 package.json 与源码兜底常量', why: '漏改会导致面板版本不一致', howToApply: '准备发版时', scope: 'repo', workspaceRoot: env.ws }, ctx);
  assert.equal(r.governance, 'inbox');
  assert.equal(r.route, 'repo_pitfall');
  const rRes = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: r.proposalId, decision: 'approved', workspaceRoot: env.ws, now: Date.now() });
  assert.equal(rRes.ok, true);
  const repoDoc = JSON.parse(readFileSync(join(env.ws, '.tiangong', 'memory.json'), 'utf8'));
  assert.equal(repoDoc.entries[0].title, '发版前同步 8 处版本号');
  assert.equal(repoDoc.entries[0].why, '漏改会导致面板版本不一致');
  assert.equal(repoDoc.entries[0].howToApply, '准备发版时');
});

test('memory_update / memory_forget 项目记忆当场生效且可撤销：删除按原编号恢复、修订恢复修订前快照、外部记忆只读', () => {
  const env = makeEnv('tg-mem-rev-');
  const ctx = { dataDir: env.dataDir };
  const s = saveMemory({ type: 'project', title: '接口约定', body: '统一返回 { ok, data }', why: '前端统一处理', howToApply: '新增接口时', workspaceRoot: env.ws }, ctx);
  const u = updateMemory({ id: s.id, body: '统一返回 { ok, data, error }', reason: '补充错误字段' }, ctx);
  assert.equal(u.ok, true);
  assert.equal(u.governance, 'immediate');
  assert.ok(readFileSync(s.filePath, 'utf8').includes('error }'));

  const rb = rollbackMemoryRevision(u.revisionId, ctx);
  assert.equal(rb.ok, true);
  assert.ok(readFileSync(s.filePath, 'utf8').includes('统一返回 { ok, data }'));
  assert.equal(rollbackMemoryRevision(u.revisionId, ctx).code, 'ALREADY_ROLLED_BACK');

  const f = forgetMemory({ id: s.id, reason: '接口规范已写进项目规则' }, ctx);
  assert.equal(f.ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] }).length, 0);
  assert.equal(existsSync(s.filePath), false);
  const restored = rollbackMemoryRevision(f.revisionId, ctx);
  assert.equal(restored.ok, true);
  const back = listProjectMemories({ dataDir: env.dataDir, ids: [s.id] })[0];
  assert.equal(back.id, s.id, '撤销删除必须按原编号恢复');
  assert.equal(existsSync(back.filePath), true);
  assert.equal(forgetMemory({ id: s.id, reason: '' }, ctx).code, 'MISSING_REASON');

  // 外部记忆只读
  const ext = upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, sourceType: 'external', title: '外部导入', guidance: '只读' }, ctx);
  assert.equal(updateMemory({ id: ext.id, body: '改', reason: '尝试修改' }, ctx).code, 'READ_ONLY');
  assert.equal(forgetMemory({ id: ext.id, reason: '尝试删除' }, ctx).code, 'READ_ONLY');
});

for (const state of ['paused', 'deleted', 'unreachable', 'unlinked', 'disabled']) {
  test('W1R3-13 memory_get 对不再送达的外部记忆按缺失处理，不记送达 ' + state, () => {
    const env = makeEnv();
    const ctx = { dataDir: env.dataDir };
    mkdirSync(env.home, { recursive: true });
    writeFileSync(join(env.home, 'config.json'), JSON.stringify({ imports: { claude: { enabled: state !== 'disabled' } } }));
    const ext = upsertProjectMemory({
      scope: 'project_private', workspaceHash: state === 'unlinked' ? '' : env.wsHash, sourceType: 'external',
      sourceEvidence: { importer: 'claude' }, externalState: ['unlinked', 'disabled'].includes(state) ? 'active' : state,
      title: '外部部署记录', guidance: '仅供面板查阅'
    }, ctx);
    assert.ok(ext.id > 0);
    const result = getMemories({ ids: [ext.id] }, ctx);
    assert.deepEqual(result.missing, [ext.id]);
    assert.deepEqual(result.items, []);
    assert.equal(listMemoryEvents(ext.id, ctx).filter(e => e.eventType === 'delivered').length, 0);
    assert.equal(listProjectMemories({ ...ctx, ids: [ext.id] })[0].guidance, '仅供面板查阅');
  });
}

for (const query of ['部署', '部署命令']) {
  test('W1R3-13 开关关闭先于库状态，检索在截取结果前排除暂停来源 ' + query, () => {
    const env = makeEnv();
    const ctx = { dataDir: env.dataDir };
    mkdirSync(env.home, { recursive: true });
    const cfg = join(env.home, 'config.json');
    const put = enabled => writeFileSync(cfg, JSON.stringify({ imports: { claude: { enabled } } }));
    const native = upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, title: '本地部署命令', guidance: '天工正文' }, ctx);
    const ext = upsertProjectMemory({
      scope: 'project_private', workspaceHash: env.wsHash, sourceType: 'external', sourceEvidence: { importer: 'claude' },
      externalState: 'active', pinned: true, title: '外部部署命令', guidance: '外部正文'
    }, ctx);
    assert.ok(native.id > 0 && ext.id > 0);
    const search = () => searchMemoryEntries({ query, workspaceRoot: env.ws, limit: 1 }, ctx).items.map(m => m.id);
    put(true);
    assert.deepEqual(search(), [ext.id]);
    put(false);
    assert.deepEqual(search(), [native.id]);
    assert.deepEqual(getMemories({ ids: [ext.id, native.id] }, ctx).items.map(m => m.id), [native.id]);
    writeFileSync(cfg, '{');
    assert.deepEqual(search(), [ext.id]);
    assert.equal(getMemories({ ids: [ext.id] }, ctx).items[0].id, ext.id);
    assert.deepEqual(readdirSync(env.home).filter(f => f === 'backups'), []);
  });
}

test('memory_get / memory_search：文件为准取全文并记送达；FTS5 trigram 中英文子串与短词降级；覆盖外部记忆', () => {
  const env = makeEnv('tg-mem-get-');
  const ctx = { dataDir: env.dataDir };
  const s = saveMemory({ type: 'reference', title: '监控面板地址', body: '性能监控面板在内网 grafana 的 api-latency 看板', workspaceRoot: env.ws }, ctx);
  // 手工改文件后 memory_get 以文件为准
  writeFileSync(s.filePath, readFileSync(s.filePath, 'utf8').replace('api-latency', 'api-latency-v2'), 'utf8');
  const g = getMemories({ ids: [s.id, 9999] }, ctx);
  assert.equal(g.ok, true);
  assert.ok(g.items[0].body.includes('api-latency-v2'));
  assert.deepEqual(g.missing, [9999]);
  const ev = listMemoryEvents(s.id, { dataDir: env.dataDir });
  assert.ok(ev.some((e) => e.eventType === 'delivered' && e.channel === 'memory_get'));
  assert.equal(getMemories({ ids: Array.from({ length: 11 }, (_, i) => i + 1) }, ctx).code, 'TOO_MANY');

  upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, sourceType: 'external', title: '外部导入的部署约定', guidance: '部署前跑 smoke 脚本' }, ctx);
  const hit = searchMemoryEntries({ query: 'grafana', workspaceRoot: env.ws }, ctx);
  assert.equal(hit.ok, true);
  assert.equal(hit.degradedLike, false);
  assert.equal(hit.items[0].id, s.id);
  const ext = searchMemoryEntries({ query: 'smoke', workspaceRoot: env.ws }, ctx);
  assert.equal(ext.items[0].sourceType, 'external');
  const short = searchMemoryEntries({ query: '部署', workspaceRoot: env.ws }, ctx);
  assert.equal(short.degradedLike, true);
  assert.equal(short.items.length, 1);
  // 其他工作区的项目记忆不可见
  const otherWs = join(env.base, 'other');
  mkdirSync(otherWs, { recursive: true });
  assert.equal(searchMemoryEntries({ query: 'grafana', workspaceRoot: otherWs }, ctx).items.length, 0);
  assert.equal(searchMemoryEntries({ query: '' }, ctx).code, 'INVALID_PARAMS');
});

test('记忆文件对账：手工修改回写索引并记修订、手工删除移除索引、手工新增建索引、按文件头编号识别改名', () => {
  const env = makeEnv('tg-mem-rec-');
  const ctx = { dataDir: env.dataDir };
  const a = saveMemory({ type: 'project', title: '甲', body: '甲正文', why: '原因', howToApply: '条件', workspaceRoot: env.ws }, ctx);
  const b = saveMemory({ type: 'project', title: '乙', body: '乙正文', why: '原因', howToApply: '条件', workspaceRoot: env.ws }, ctx);
  const c = saveMemory({ type: 'project', title: '丙', body: '丙正文', why: '原因', howToApply: '条件', workspaceRoot: env.ws }, ctx);
  const dir = dirname(a.filePath);
  writeFileSync(a.filePath, readFileSync(a.filePath, 'utf8').replace('甲正文', '甲正文（手工改）'), 'utf8');
  rmSync(b.filePath);
  const renamed = join(dir, 'renamed.md');
  writeFileSync(renamed, readFileSync(c.filePath, 'utf8'), 'utf8');
  rmSync(c.filePath);
  writeFileSync(join(dir, 'manual.md'), '---\nname: 手工新增\ntype: reference\n---\n\n手工写的记忆\n', 'utf8');

  const res = reconcileMemoryFiles(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.updated, 1);
  assert.equal(res.removed, 1);
  assert.equal(res.relinked, 1);
  assert.equal(res.added, 1);
  const rows = listProjectMemories({ dataDir: env.dataDir, workspaceHash: env.wsHash });
  assert.equal(rows.find((m) => m.id === a.id).guidance, '甲正文（手工改）');
  assert.equal(rows.some((m) => m.id === b.id), false);
  assert.equal(rows.find((m) => m.id === c.id).filePath, renamed);
  assert.equal(rows.find((m) => m.title === '手工新增').memoryType, 'reference');
  assert.deepEqual(listMemoryRevisions(a.id, { dataDir: env.dataDir })[0].actor, 'file');
  const second = reconcileMemoryFiles(ctx);
  assert.equal(second.updated + second.removed + second.added + second.relinked, 0, '对账幂等');

  // 经裁剪或清理提案（直接改库）归档的记忆：对账时文件移出内容层并记修订
  const archivedPath = rows.find((m) => m.id === a.id).filePath;
  updateMemoryStatus(a.id, 'archived', { dataDir: env.dataDir });
  const third = reconcileMemoryFiles(ctx);
  assert.equal(third.archivedDetached, 1);
  assert.equal(existsSync(archivedPath), false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [a.id] })[0].filePath, '');
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8').includes('甲'), false);
  assert.ok(readdirSync(dir).includes('MEMORY.md'));
  assert.ok(existsSync(getEvolutionDbPath(env.dataDir)));
});

test('即时取代按组撤销，旧修订不能覆盖人工决定，同名不同用途不能覆盖', () => {
  const { dataDir, ws } = makeEnv();
  const ctx = { dataDir };
  const base = { workspaceRoot: ws, type: 'lesson', title: '约定', body: '先核对参数', why: '防止转义', howToApply: '运行脚本前' };
  const a = saveMemory(base, ctx);
  const b = saveMemory({ ...base, title: '新约定', supersedes: [a.id] }, ctx);
  const row = id => listProjectMemories({ dataDir, ids: [id] })[0];
  assert.equal(row(a.id).status, 'archived');
  assert.equal(saveMemory(base, ctx).code, 'CONFLICT');
  assert.ok(rollbackMemoryRevision(b.revisionId, ctx).ok);
  assert.equal(row(a.id).status, 'active');
  assert.equal(row(b.id), undefined);
  assert.equal(saveMemory({ ...base, type: 'project', body: '周末轮班', howToApply: '周末交接' }, ctx).code, 'CONFLICT');
  const change = updateMemory({ id: a.id, body: '变更参数', reason: '修订范围' }, ctx);
  assert.ok(applyMemoryPatch(a.id, { body: '人工决定' }, { actor: 'panel' }, ctx).ok);
  assert.equal(rollbackMemoryRevision(change.revisionId, ctx).code, 'CONFLICT');
  assert.equal(row(a.id).guidance, '人工决定');
});

test('即时全局提案驳回后原样重发不入箱，有新会话原件仍只入箱', () => {
  const { dataDir } = makeEnv();
  const ctx = { dataDir, conversationId: 'source' };
  const input = { type: 'user', title: '格式', body: '使用中文', scope: 'global' };
  const first = saveMemory(input, ctx);
  assert.ok(applyInboxProposalDecision({ dataDir, proposalId: first.proposalId, decision: 'rejected' }).ok);
  assert.equal(saveMemory(input, ctx).code, 'CONFLICT');
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 0);
  assert.equal(saveMemory(input, { ...ctx, conversationId: 'another' }).governance, 'inbox');
  assert.equal(listProjectMemories(ctx).length, 0);
});

test('全局提案跨项目取代时整组不写；同域提案仍可审批并整组撤销', () => {
  const { dataDir, ws } = makeEnv();
  const ctx = { dataDir };
  const proposal = { type: 'user', title: '格式', body: '使用中文', scope: 'global' };
  const approve = p => applyInboxProposalDecision({ dataDir, proposalId: p.proposalId, decision: 'approved' });
  const old = saveMemory({ workspaceRoot: ws, type: 'project', title: '本地决定', body: '单独保留', why: '例外', howToApply: '项目内' }, ctx);
  assert.equal(approve(saveMemory({ ...proposal, title: '错误范围', supersedes: [old.id] }, ctx)).ok, false);
  assert.equal(listProjectMemories({ dataDir, ids: [old.id] })[0].status, 'active');
  assert.equal(listProjectMemories(ctx).length, 1);
  const first = approve(saveMemory(proposal, ctx));
  const next = approve(saveMemory({ ...proposal, title: '新格式', supersedes: [first.memoryId] }, ctx));
  assert.ok(next.ok);
  const [retire] = listMemoryRevisions(first.memoryId, ctx);
  assert.ok(rollbackMemoryRevision(retire.id, ctx).ok);
  assert.equal(listProjectMemories({ dataDir, ids: [first.memoryId] })[0].status, 'active');
  assert.equal(listProjectMemories({ dataDir, ids: [next.memoryId] }).length, 0);
});

for (const action of ['update', 'forget', 'sameTitle']) test('全局审批核对人工修订并保留待审原件：' + action, () => {
  const { dataDir } = makeEnv();
  const ctx = { dataDir };
  const proposal = { type: 'user', title: '项目文风', body: '中文回复', scope: 'global' };
  const approve = p => applyInboxProposalDecision({ dataDir, proposalId: p.proposalId, decision: 'approved' });
  const { memoryId: id } = approve(saveMemory(proposal, ctx));
  const input = { id, reason: '修改偏好' };
  const propose = () => action === 'forget' ? forgetMemory(input, ctx) : action === 'update'
    ? updateMemory({ ...input, body: '拟议变更' }, ctx) : saveMemory({ ...proposal, body: '拟议变更' }, ctx);
  const pending = propose();
  assert.ok(pending.ok);
  assert.ok(applyMemoryPatch(id, { body: '人工决定' }, { actor: 'panel' }, ctx).ok);
  assert.equal(propose().code, 'CONFLICT');
  assert.equal(approve(pending).ok, false);
  assert.equal(listProjectMemories({ dataDir, ids: [id] })[0].guidance, '人工决定');
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 1);
  assert.ok(applyInboxProposalDecision({ dataDir, proposalId: pending.proposalId, decision: 'rejected' }).ok);
  assert.ok(approve(propose()).ok);
});

test('提案落地：supersedes 在批准后归档被取代的记忆；inbox 列表可见待批的记忆修订提案', () => {
  const env = makeEnv('tg-mem-sup-');
  const ctx = { dataDir: env.dataDir };
  const base = saveMemory({ type: 'user', title: '用户语言', body: '全程中文', scope: 'global' }, ctx);
  const baseRes = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: base.proposalId, decision: 'approved', now: Date.now() });
  const next = saveMemory({ type: 'user', title: '用户语言与风格', body: '全程中文，结论先行', scope: 'global', supersedes: [baseRes.memoryId] }, ctx);
  const nextRes = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: next.proposalId, decision: 'approved', now: Date.now() });
  assert.deepEqual(nextRes.superseded, [baseRes.memoryId]);
  const old = listProjectMemories({ dataDir: env.dataDir, ids: [baseRes.memoryId] })[0];
  assert.equal(old.status, 'archived');
  assert.equal(old.filePath, '');

  const forgetProposal = forgetMemory({ id: nextRes.memoryId, reason: '偏好已写进常驻规则' }, ctx);
  assert.equal(forgetProposal.governance, 'inbox');
  const pending = listInboxProposals({ dataDir: env.dataDir, status: 'pending' });
  assert.ok(pending.some((p) => p.targetKind === 'memory_update' && p.draftPayload.action === 'forget'));
});
