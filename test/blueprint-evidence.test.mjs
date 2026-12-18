import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBlueprintReceipts, evaluateBlueprintEvidence } from '../src/core/blueprint-evidence.mjs';
import { observeBlueprintFleet } from '../src/core/fleet-view.mjs';
import { matchPathToScopes } from '../src/core/blueprint.mjs';

const workspaceRoot = join(tmpdir(), 'ledger');
const root = 'parent';
const rootHash = createHash('sha256').update(JSON.stringify(root)).digest('hex');
const digest = 'a'.repeat(64);
const pass = `TG-REVIEW ${digest} PASS 0/0/0\n已反证跨日、重复冲销及负数半分舍入。`;
const command = 'node check.mjs';
const read = path => ({ name: 'read_file', at: 12, passed: true, path, range: [1, 4, 4] });
const member = (id, name, model, receipts) => ({ id, name, parent: root, models: [model], receipts,
  tools: receipts.map(r => r.name), idle: true, killed: true, first: 11 });
function sample() {
  const files = ['money.mjs', 'daily.mjs'];
  const slices = files.map((path, i) => ({ id: 's' + i, owner: 'author-' + i, writeScopes: [path], tier: 'L2', verifyCmd: command }));
  return { root, workspaceRoot, match: matchPathToScopes, stage: 'land',
    snapshot: { ok: true, digest, files }, checkpoint: { digest, at: 10, repairs: 1 },
    roles: { codeReviewer: 'neon', l2Worker: 'hydrogen' },
    phase: { stages: { build: { waves: [{ slices }] }, review: { strategy: 'single' }, verify: { mode: 'live' }, land: { regressionCmd: command } } },
    members: [member(rootHash, '', 'main', [{ name: 'run_command', command, passed: true, at: 14 }]),
      ...files.map((path, i) => member('id' + i, slices[i].owner, 'hydrogen', [{ name: 'write_file', path, passed: true, at: 6 }])),
      member('audit', 'reviewer-1', 'neon', [...files.map(read), { name: 'post_message', report: pass, at: 13, passed: true }])]
  };
}

test('两路作者独立复审，精确同版的单次成功覆盖三条相同命令', () => {
  const proof = evaluateBlueprintEvidence(sample());
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.authors, ['id0','id1']);
  assert.deepEqual(proof.reviewers, ['audit']);
});

test('Swarm 新版 worker 按成员名绑定作者，角色须为宿主原文或精确的切片负责人', () => {
  const input = sample();
  const [coordinator, first, second] = input.members;
  first.name = 'Author-0';
  first.descriptor = { typeName: 'worker', role: 'Swarm Worker (Author-0)' };
  second.descriptor = { typeName: 'worker', role: 'author-1' };
  coordinator.receipts.push({ name: 'invoke_subagent', passed: true, created: { id: 'other', typeName: 'self', role: 'author-0' } });
  const proof = evaluateBlueprintEvidence(input);
  assert.ok(proof.ok, proof.message);
  assert.deepEqual(proof.authors, ['id0', 'id1']);
  assert.deepEqual(proof.reviewers, ['audit']);
});

test('Swarm 描述符不能凭角色冒名、跨根认领或借用其他类型', () => {
  for (const [name, typeName, role, parent = root] of [
    ['other', 'worker', 'author-0'],
    ['other', 'worker', 'Swarm Worker (other)'],
    ['author-0', 'worker', 'Swarm Worker (author-1)'],
    ['author-0', 'worker', 'Swarm Worker (Author-0)'],
    ['author-0', 'worker', 'AUTHOR-0'],
    ['author-0', 'worker', ''],
    ['author-0', 'worker', 'author-0', 'unrelated'],
    ['author-0', 'self', 'author-0'],
    ['author-0', 'research', 'Swarm Worker (author-0)']
  ]) {
    const input = sample();
    Object.assign(input.members[1], { name, parent, descriptor: { typeName, role } });
    assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/, JSON.stringify({ name, typeName, role, parent }));
  }
});

test('当前或接力前的主规划已创建同 ID 子代理时，不能退回 Swarm 名称匹配', () => {
  const input = sample();
  const [coordinator, author] = input.members;
  author.descriptor = { typeName: 'worker', role: 'Swarm Worker (author-0)' };
  const receipt = { name: 'invoke_subagent', passed: true, created: { id: author.id, typeName: 'self', role: author.name } };
  coordinator.receipts.push(receipt);
  assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/);
  coordinator.receipts.pop();
  const previousId = createHash('sha256').update(JSON.stringify('previous')).digest('hex');
  input.previousRoots = ['previous'];
  input.members.push({ ...member(previousId, '', 'main', [receipt]), parent: '' });
  assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/);
  author.descriptor = null;
  assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/);
});

test('只读及沙箱子代理即使回执完全匹配也不能充当作者', () => {
  for (const typeName of ['research', 'browser', 'image-generator']) {
    const input = sample();
    const [coordinator, author] = input.members;
    const role = author.name;
    author.name = typeName;
    author.descriptor = { typeName, role };
    coordinator.receipts.push({ name: 'invoke_subagent', passed: true, created: { id: author.id, typeName, role } });
    assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/, typeName);
  }
});

test('Swarm 新旧宿主均不得把内置子代理或系统观察员按同名作者放行', () => {
  for (const name of ['research', 'Browser', 'image-generator', 'self', 'monitor', 'narrator']) {
    const input = sample();
    input.phase.stages.build.waves[0].slices[0].owner = name;
    input.members[1].name = name;
    assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/, name);
    input.members[1].descriptor = { typeName: 'worker', role: `Swarm Worker (${name})` };
    assert.match(evaluateBlueprintEvidence(input).message, /实施者身份.*s0/, name);
  }
});

for (const [name, change] of Object.entries({
  '同一身份换名字': s => { s.members[3].id = 'id1'; },
  '冒用协调者身份': s => { s.members[3].id = rootHash; },
  '退役前仍有嵌套成员': s => { s.members.push({ ...s.members[1], id: 'extra', parent: 'child', killed: false }); },
  '复审覆盖不全': s => { s.members[3].receipts.shift(); },
  '写入者越过范围': s => { s.members[1].receipts.push({ name: 'write_file', passed: true, path: 'daily.mjs' }); },
  '审查者兼任修改': s => { s.members[3].tools.push('write_file'); },
  '只提供名字': s => { s.members[3].receipts = []; },
  '只读文件开头不能视作全片覆盖': s => { s.members[3].receipts[0].range = [1, 1, 25]; },
  '先报通过再读完文件': s => { s.members[3].receipts[1].completedAt = 16; },
  '非作者操作覆盖了原作者写入': s => { s.members[0].receipts.push({ name: 'edit_file', path: 'daily.mjs', at: 8, passed: true }); },
  '另一成员报阻断但未给完整覆盖，不能忽略': s => { s.members.push(member('reject', 'reviewer-2', 'neon', [
    { name: 'post_message', passed: true, at: 13, report: `TG-REVIEW ${digest} FAIL\n缺失跨日核对` }
  ])); },
  '同一快照发现缺陷后口头改报清零': s => { s.members[3].receipts.splice(2, 0,
    { name: 'post_message', at: 12, passed: true, report: `TG-REVIEW ${digest} FAIL\n跨日未处理` }); },
  '模型降档': s => { s.members[3].models = ['hydrogen']; },
  '验证后改写': s => { s.snapshot.digest = 'next'; },
  '作者回执丢失': s => { s.members[2].receipts = []; },
  '跳过': s => { s.members[0].receipts[0].skipped = true; },
  '后来失败': s => { s.members[0].receipts.push({ name: 'run_command', command, passed: false, at: 15 }); },
  '首次派工但未放行': s => { s.members[3].receipts[2].report = `TG-REVIEW ${digest} FAIL\n发现负数错误`; },
  '缺第二名独立审查': s => { s.phase.stages.review.strategy = 'dual'; },
  '不同身份实际为同一人': s => { s.phase.stages.review.strategy = 'dual'; s.members.push({ ...s.members[3], name: 'reviewer-2' }); },
  '两次返修须终审': s => { s.checkpoint.repairs = 2; },
  '大波次须终审': s => { s.snapshot.lineCount = 501; },
  '未确认环境降级': s => { s.phase.stages.verify.mode = 'degraded'; },
  '非本次验收命令': s => { s.members[0].receipts[0].command += ' --skip'; },
  '快照前的旧通过': s => { s.members[3].receipts[2].at = 4; }
})) test('独立证据拒绝：' + name, () => {
  const input = sample();
  change(input);
  assert.equal(evaluateBlueprintEvidence(input).ok, false);
});

test('允许按范围取证，发现行号缺口、总长变化或回执未完成不能放行', () => {
  const s = sample();
  const receipts = s.members[3].receipts;
  receipts[0].range = [1, 7, 19];
  receipts.splice(1, 0, { ...read('money.mjs'), range: [8, 19, 19] });
  assert.ok(evaluateBlueprintEvidence(s).ok);
  for (const range of [[9,19,19],[8,20,20],[8,20,19]]) {
    receipts[1].range = range;
    assert.equal(evaluateBlueprintEvidence(s).ok, false);
  }
});

test('已完成请求后又有同命令在途，旧成功不能放行；非零退出码与正文冲突也不通过', () => {
  const req = { type: 'PLANNER_RESPONSE', model: 'main', created_at: '2026-12-15T12:00:00Z',
    tool_calls: [{ name: 'run_command', args: { CommandLine: command } }] };
  const reply = { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nCommand output:\n通过' };
  const parsed = collectBlueprintReceipts([req, reply, req], workspaceRoot);
  const s = sample();
  s.members[0].receipts = parsed;
  assert.equal(evaluateBlueprintEvidence(s).ok, false);
  assert.equal(collectBlueprintReceipts([req, { ...reply, exit_code: 7 }], workspaceRoot)[0].passed, false);
});

test('AG 实测形态：并发子代理共享 spawnStepIndex，身份只按精确创建回执和成员描述交叉核验', () => {
  const create = (id, prefix = '') => ({ type: 'GENERIC', status: 'DONE', content:
    `Created At: 2026-12-15T23:53:16+08:00\nCompleted At: 2026-12-15T23:53:19+08:00\n${prefix}Created the following subagent:\n${JSON.stringify({ conversationId: id }, null, 2)}\nThe subagent will send you a message when it has completed its task.` });
  const request = { type: 'PLANNER_RESPONSE', model: 'main', created_at: '2026-12-15T15:53:12Z',
    tool_calls: ['author-0', 'author-1'].map(Role => ({ name: 'invoke_subagent', args: { TypeName: 'self', Role } })) };
  const input = sample();
  const [coordinator, first, second] = input.members;
  const ids = ['child-A','child-B'];
  for (const [i, author] of [first, second].entries()) {
    author.descriptor = { role: author.name, typeName: 'self' };
    author.name = 'self';
    author.id = createHash('sha256').update(JSON.stringify(ids[i])).digest('hex');
  }
  const run = (...results) => {
    coordinator.receipts = [coordinator.receipts[0], ...collectBlueprintReceipts([request, ...results], workspaceRoot)];
    return evaluateBlueprintEvidence(input).ok;
  };
  assert.equal(run(create(ids[0]), create(ids[1])), true);
  assert.equal(run(create(ids[0])), false);
  assert.equal(run(create(ids[0]), create(ids[0])), false);
  assert.equal(run(create(ids[1]), create(ids[0])), false);
  assert.equal(run(create(ids[0], '正文引用：'), create(ids[1])), false);
  second.descriptor.typeName = 'research';
  assert.equal(run(create(ids[0]), create(ids[1])), false);
});

test('AG 短版会将角色、工具类型与收件人各再编码一层；绑定必须与完整版相同', () => {
  const toReceipts = encode => collectBlueprintReceipts([
    { type: 'PLANNER_RESPONSE', model: 'main', created_at: '2026-12-15T15:59:29Z', tool_calls: [
      { name: 'invoke_subagent', args: { TypeName: encode('research'), Role: encode('对账审查') } },
      { name: 'send_message', args: { Recipient: encode('parent'), Message: encode('核对完成') } }
    ] },
    { type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{\n  "conversationId": "child-A"\n}\nThe subagent will send you a message when it has completed its task.' },
    { type: 'GENERIC', status: 'DONE', content: 'Sent message.' }
  ], workspaceRoot);
  const full = toReceipts(s => s);
  assert.equal(full[0].created.role, '对账审查');
  assert.equal(full[1].recipient, rootHash);
  assert.deepEqual(toReceipts(JSON.stringify), full);
});

test('编队只读对照：静默、长命令、缺席和暂停不等于失联', () => {
  const { phase } = sample();
  phase.stages.build.waves[0].slices[0].status = 'in_progress';
  const bp = { phases: [phase], orchestration: 'swarm' };
  const worker = { depth: 1, agentName: 'author-0', lastActiveMs: 1 };
  const observe = (...members) => observeBlueprintFleet(bp, members).observations[0];
  assert.equal(observe().state, 'unconfirmed');
  assert.equal(observe(worker).state, 'waiting');
  assert.equal(observe({ ...worker, isRunning: true }).needsReconciliation, false);
  assert.equal(observe(worker, worker).state, 'duplicate');
  assert.equal(observe({ ...worker, killed: true }).needsReconciliation, true);
  bp.paused = true;
  assert.equal(observe({ ...worker, killed: true }).needsReconciliation, false);
});

test('视觉核验必须有独立成员、同图读取、控制台证据及当前版本结论', () => {
  const s = sample();
  s.phase.stages.verify.visualCheck = true;
  s.roles.visualReviewer = 'neon';
  const visual = member('visual', 'visual-1', 'neon', [{ ...read('result.png'), at: 20 },
    { name: 'post_message', passed: true, at: 21, report: `TG-VISUAL ${digest} PASS\n截图和控制台无异常` }]);
  s.members.push(visual);
  assert.equal(evaluateBlueprintEvidence(s).ok, false);
  s.members.push(member('browser', 'browser', 'browser', [
    { name: 'screenshot', path: 'result.png', at: 18, passed: true }, { name: 'console', at: 19, passed: true }
  ]));
  assert.equal(evaluateBlueprintEvidence(s).ok, true);
  visual.receipts[0].path = 'other.png';
  assert.equal(evaluateBlueprintEvidence(s).ok, false);
});

test('初审清零以后才可由全新成员终审', () => {
  const input = sample();
  input.checkpoint.repairs = 2;
  const final = structuredClone(input.members[3]);
  Object.assign(final, { name: 'final-1', id: 'fresh' });
  input.members.push(final);
  assert.equal(evaluateBlueprintEvidence(input).ok, false);
  final.first = 15;
  final.receipts.forEach(r => { r.at += 6; });
  assert.equal(evaluateBlueprintEvidence(input).ok, true);
});

test('实测形态：无编号并发读，命令启动、真回执、跳过和截断批次分列', () => {
  const request = (...names) => ({ type: 'PLANNER_RESPONSE', model: 'neon', created_at: '2026-12-15T12:00:00Z',
    tool_calls: names.map(name => ({ name, args: { Path: join(workspaceRoot, 'daily.mjs'), CommandLine: command } })) });
  const reply = content => ({ type: 'GENERIC', status: 'DONE', content });
  const result = collectBlueprintReceipts([
    request('read_file','read_file'), reply('Showing lines 1-4'), reply('Showing lines 5-6'),
    request('run_command'), reply('Command running in background'),
    request('run_command'), reply('Command exited with code 0.\n\nCommand output:\n1 skipped'),
    request('run_command'), reply('Command exited with code 0.\n\nCommand output:\n通过'),
    request('read_file','run_command'), reply('Showing lines 1-2')
  ], workspaceRoot);
  assert.equal(result.length, 6);
  assert.equal(result[5].passed, false, '缺回执的重验撤销相同命令的旧通过');
  assert.equal(result[0].path, 'daily.mjs');
  assert.equal(result[2].passed, false);
  assert.equal(result[3].skipped, true);
  assert.equal(result[4].passed, true);
});
