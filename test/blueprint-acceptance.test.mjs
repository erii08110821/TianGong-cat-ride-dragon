import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acceptanceReceiptFields, evaluateAcceptanceRequirements, validateAcceptanceRequirements
} from '../src/core/blueprint-acceptance.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const candidateDigest = hash('候选');
const spec = (id = 'T1', assertions = ['readback']) => ({ id, assertions });
const passed = c => ({ id: c.id, status: 'passed', assertions: c.assertions.map(id => ({ id, status: 'passed' })) });
const requirement = (overrides = {}) => ({
  id: 'R1', criterionIndex: 0, source: '规范 §1', phaseId: 'P1', sliceId: 'S1', scope: 'local', kind: 'test',
  command: 'node verify.mjs', environment: 'isolated', reportPath: 'reports/readback.json',
  cases: [spec()], requiresSignoff: false, ...overrides
});
function blueprint(...requirements) {
  return {
    acceptanceVersion: 1, acceptanceCriteria: ['核对读回'], requirements,
    phases: ['P1', 'P2'].map((id, i) => ({ id, stages: { build: { waves: [{ slices: [{ id: `S${i + 1}` }, { id: `B${i + 1}` }] }] } } }))
  };
}

function setup(t, ...requirements) {
  const base = mkdtempSync(join(tmpdir(), 'tg-acceptance-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'repo');
  mkdirSync(join(workspaceRoot, 'reports'), { recursive: true });
  const bp = blueprint(...requirements);
  const ctx = { workspaceRoot, phaseId: 'P1', candidateDigest, receipts: [] };
  const run = (r = requirements[0], { at = 10000, data = {}, raw, receipt = {} } = {}) => {
    const report = { version: 1, kind: r.kind, scope: r.scope, environment: r.environment, target: r.target,
      startedAt: at + 10, completedAt: at + 50, cases: r.cases.map(passed), ...data };
    const bytes = raw ?? JSON.stringify(report);
    const file = join(workspaceRoot, r.reportPath);
    writeFileSync(file, bytes);
    const body = `Command exited with code 0.\r\nCommand output:\r\nTG-ACCEPTANCE-V1 ${hash(bytes)}\r\n`;
    const result = { name: 'run_command', command: r.command, at, completedAt: at + 100, cwd: workspaceRoot,
      passed: true, skipped: false, ...acceptanceReceiptFields(body), ...receipt };
    ctx.receipts.push(result);
    return { file, report, result, bytes };
  };
  const evaluate = overrides => evaluateAcceptanceRequirements(bp, { ...ctx, ...overrides });
  const item = overrides => evaluate(overrides).items[0];
  return { bp, base, ctx, run, evaluate, item };
}

test('历史文字、自报通过与缺映射都不产生验收事实；无锚点无要求只留原有工程门禁', () => {
  const bp = blueprint({ ...requirement(), status: 'passed', evidence: { passed: true } });
  assert.equal(evaluateAcceptanceRequirements(bp).ok, false);
  for (const acceptanceVersion of [undefined, 0, 2, '1']) {
    assert.equal(evaluateAcceptanceRequirements({ ...bp, acceptanceVersion }).ok, false);
  }
  assert.match(validateAcceptanceRequirements({ ...bp, acceptanceCriteria: ['读回', '恢复'] }).join(), /锚点\[1\]/);
  assert.deepEqual(validateAcceptanceRequirements({ ...blueprint(), acceptanceCriteria: [] }), []);
  assert.equal(evaluateAcceptanceRequirements(blueprint()).ok, false);
});

test('计划校验锚点、来源、编号、归属、断言和验证入口；不回显不可信字段', () => {
  for (const override of [
    { id: '' }, { criterionIndex: -1 }, { criterionIndex: '0' }, { source: ' ' }, { phaseId: 'P2' }, { sliceId: 'S9' },
    { requiresSignoff: 'false' }, { kind: 'production' }, { scope: 'production' }, { scope: 'unknown' }, { environment: '' },
    { cases: [] }, { cases: [spec(), spec()] }, { cases: [spec('T1', [])] }, { cases: [spec('T1', ['A', 'A'])] },
    ...['git status', 'git -C project status', 'npm run build', 'echo PASS', 'node verify.mjs --dry-run', 'true; node verify.mjs'].map(command => ({ command })),
    ...['../x.json', '/x.json', 'C:/x.json', 'a\\b.json', 'logs/a:log.json', '.git/a.json', 'con.json', 'a/../b.json', 'a//b.json', 'a./b.json', 'a.txt'].map(reportPath => ({ reportPath }))
  ]) assert.ok(validateAcceptanceRequirements(blueprint(requirement(override))).length, JSON.stringify(override));
  assert.match(validateAcceptanceRequirements(blueprint(requirement(), requirement())).join(), /重复/);
  const secret = 'ghp_' + 'a'.repeat(35);
  const errors = validateAcceptanceRequirements(blueprint(requirement({ id: secret, command: secret })));
  assert.ok(errors.length && !JSON.stringify(errors).includes(secret));
});

test('前置要求不能形成环、越阶段或悬空，同一入口不可装载互斥报告', () => {
  const first = requirement({ dependsOn: ['R2'] });
  for (const extra of [[], [requirement({ id: 'R2', dependsOn: ['R1'] })], [requirement({ id: 'R2', phaseId: 'P2', sliceId: 'S2' })],
    [requirement({ id: 'R2', reportPath: 'a.json' })]]) assert.ok(validateAcceptanceRequirements(blueprint(first, ...extra)).length);
});

test('命令成功、正文引用或多重标记不等于实测报告；只采信最新且匹配工作区和候选窗口的终态', t => {
  const { ctx, run, item, evaluate } = setup(t, requirement());
  assert.equal(item().status, 'not_run');
  const { result } = run();
  const marker = `TG-ACCEPTANCE-V1 ${result.reportDigest}`;
  for (const body of ['PASS', 'text ' + marker, marker + ' text', marker + '\n' + marker, marker + '\nTG-ACCEPTANCE-V1 bad']) {
    assert.deepEqual(acceptanceReceiptFields(body), {});
  }
  assert.equal(evaluate().ok, true);
  assert.equal(evaluate({ candidateDigest: '' }).ok, false);
  assert.equal(evaluate({ phaseId: 'unknown' }).ok, false);
  for (const override of [{ passed: false }, { skipped: true }, { reportDigest: '' }, { cwd: '' }, { cwd: join(ctx.workspaceRoot, 'other') },
    { at: 10030 }, { completedAt: 10042 }, { completedAt: undefined }, { command: 'node wrong.mjs' }, { name: 'post_message' }]) {
    assert.equal(evaluate({ receipts: [{ ...result, ...override }] }).ok, false, JSON.stringify(override));
  }
  const bad = { ...result, at: 12000, passed: false, completedAt: undefined, reportDigest: undefined };
  assert.equal(evaluate({ receipts: [{ ...result, completedAt: 14000 }, bad] }).ok, false);
  assert.equal(evaluate({ receipts: [result, { ...result, passed: false }] }).ok, false);
  assert.equal(evaluate({ receipts: [result, bad, run(undefined, { at: 15000 }).result] }).ok, true);
});

test('后台启动不是终态，重名同秒且有失败回执时不可挑选成功项', t => {
  const { run, evaluate } = setup(t, requirement());
  const { result } = run(undefined, { receipt: { taskId: 'task-1' } });
  const start = { ...result, taskId: undefined, passed: false, reportDigest: undefined, started: true };
  assert.equal(evaluate({ receipts: [start] }).ok, false);
  assert.equal(evaluate({ receipts: [start, result] }).ok, true);
  assert.equal(evaluate({ receipts: [{ ...start, started: false }, result] }).ok, false);
});

test('毫秒精度补偿不放宽生产授权区间或独立签认时间', t => {
  const prod = requirement({ scope: 'production', target: 'cluster', requiresSignoff: true });
  const { run, evaluate } = setup(t, prod);
  const { result } = run(prod, { receipt: { completedAt: 10000 } });
  const auth = { requirementId: prod.id, target: prod.target, candidateDigest, authorizedAt: 9800, startsAt: 9900 };
  const signed = { requirementId: prod.id, candidateDigest, reportDigest: result.reportDigest, signerId: hash('签认') };
  const check = (endsAt, at) => evaluate({ scope: 'production', authorIds: [hash('作者')],
    authorizations: [{ ...auth, endsAt }], signoffs: [{ ...signed, at }] }).items[0].status;
  assert.equal(check(10020, 10070), 'unauthorized');
  assert.equal(check(10080, 10020), 'pending_signoff');
  assert.equal(check(10080, 10070), 'passed');
});

test('同秒宿主终态允许报告毫秒精度，不扩展到下一秒', t => {
  const { item, run } = setup(t, requirement());
  const { result } = run(undefined, { receipt: { completedAt: 10000 } });
  assert.equal(item().status, 'passed');
  result.completedAt = 9000;
  assert.notEqual(item().status, 'passed');
  run(undefined, { at: 12000, receipt: { completedAt: 12000 }, data: { completedAt: 13000 } });
  assert.notEqual(item().status, 'passed');
});

test('同阶段无切片过滤时共用一份报告并保留逐项原始失败、缺样本和处置；别的阶段不借证据', t => {
  const current = requirement({ cases: Array.from({ length: 30 }, (_, i) => spec('new-' + i)) });
  const old = requirement({ id: 'R2', sliceId: 'B1', cases: Array.from({ length: 6 }, (_, i) => spec('old-' + i)) });
  const later = requirement({ id: 'R3', phaseId: 'P2', sliceId: 'S2', command: 'node phase2.mjs' });
  const { run, evaluate } = setup(t, current, old, later);
  const cases = [...current.cases, ...old.cases].map(passed);
  Object.assign(cases.at(-1), { status: 'failed', disposition: 'missing_sample', assertions: [] });
  const { result } = run(current, { data: { cases } });
  const { ok, items, gaps } = evaluate();
  assert.equal(ok, false);
  assert.deepEqual(items.map(i => [i.id, i.status, i.rawStatus, i.disposition]), [['R1', 'passed', 'passed', ''], ['R2', 'failed', 'failed', 'missing_sample']]);
  assert.equal(items[0].evidence.reportDigest, result.reportDigest);
  assert.equal(items[0].evidence.cases.length, 30);
  assert.equal(items[1].evidence.cases.filter(c => c.status === 'passed').length, 5);
  assert.match(gaps.join(), /R2.*失败.*缺样本/);
  assert.equal(evaluate({ sliceId: 'S1' }).ok, true);
  assert.equal(evaluate({ phaseId: 'P2' }).ok, false);
});

test('未跑、失败、阻塞、缺样本、跳过、待核实不得合并成通过，断言缺失与失败也不行', t => {
  const { run, item } = setup(t, requirement());
  let at = 10000;
  const check = (data, expected, receipt = {}) => {
    run(undefined, { at: at += 1000, data, receipt });
    assert.equal(item().status, expected);
  };
  for (const status of ['skipped', 'missing_sample', 'not_run', 'blocked', 'failed']) {
    check({ cases: [{ id: 'T1', status, assertions: [] }] }, status, { passed: false });
  }
  check({ cases: [passed(spec('other'))] }, 'not_run');
  check({ cases: [passed(spec('T1', ['other']))] }, 'not_run');
  check({ cases: [{ ...passed(spec()), assertions: [{ id: 'readback', status: 'failed' }] }] }, 'failed');
  for (const data of [{ cases: [] }, { cases: [passed(spec()), passed(spec())] }, { cases: [{ id: 'T1', status: 'passed' }] },
    { environment: 'preflight' }, { scope: 'production' }, { version: 2 }, { kind: 'recovery' }, { status: 'passed' }]) check(data, 'unverified');
});

test('篡改、重复键、凭据、无效编码、超限、硬链接和目录联接均不采信，且不泄露原文', t => {
  const { base, ctx, run, evaluate, item } = setup(t, requirement());
  const { file, bytes } = run();
  writeFileSync(file, bytes + ' ');
  assert.equal(item().status, 'stale');
  const secret = 'ghp_' + 'a'.repeat(36);
  let at = 11000;
  for (const raw of ['{"version":1,' + bytes.slice(1), bytes.replace('readback', secret), Buffer.from([0xff]), ' '.repeat(1024 * 1024) + bytes]) {
    run(undefined, { raw, at: at += 1000 });
    assert.equal(evaluate().ok, false);
    assert.ok(!JSON.stringify(evaluate()).includes(secret));
  }
  const last = run(undefined, { at: 20000 });
  linkSync(file, join(base, 'link.json'));
  assert.equal(evaluate().ok, false);
  rmSync(join(ctx.workspaceRoot, 'reports'), { recursive: true });
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'readback.json'), last.bytes);
  symlinkSync(outside, join(ctx.workspaceRoot, 'reports'), 'junction');
  assert.equal(evaluate().ok, false);
  assert.equal(readFileSync(join(outside, 'readback.json'), 'utf8'), last.bytes);
});

test('恢复必须核对独立目标、来源水位、恢复、读回、增量对账及双向切换，单表重放不能代替', t => {
  assert.ok(validateAcceptanceRequirements(blueprint(requirement({ kind: 'recovery' }))).length);
  const r = requirement({ kind: 'recovery', cases: [spec('dr', ['restore', 'readback', 'reconcile', 'switch', 'failback'])] });
  const { run, evaluate } = setup(t, r);
  const recovery = { sourceId: 'primary', targetId: 'standby', watermark: 'lsn-9', backupId: 'backup1' };
  let at = 10000;
  for (const data of [{}, { recovery: { ...recovery, targetId: 'PRIMARY' } }, { recovery: { ...recovery, watermark: '' } },
    { recovery, cases: [passed(spec('dr', ['replay']))] }]) {
    run(r, { at: at += 1000, data });
    assert.equal(evaluate().ok, false);
  }
  run(r, { at: at += 1000, data: { recovery } });
  assert.equal(evaluate().ok, true);
});

test('交互不能只凭访问页面或截图；人工签认必须晚于核验且独立于作者、绑定候选和报告', t => {
  const r = requirement({ kind: 'interaction', requiresSignoff: true });
  const { run, evaluate, item } = setup(t, r);
  run();
  assert.equal(item().status, 'unverified');
  const interaction = { role: 'tester', entry: 'home', action: 'submit', request: 'create' };
  const { result } = run(r, { at: 12000, data: { interaction } });
  assert.equal(item().status, 'pending_signoff');
  const authorIds = [hash('作者'), hash('返修人')];
  const signed = { requirementId: 'R1', candidateDigest, reportDigest: result.reportDigest, signerId: hash('独立用户'), at: 13000 };
  for (const override of [{ signerId: authorIds[0] }, { signerId: authorIds[1] }, { at: 12100 }, { candidateDigest: hash('旧版') },
    { reportDigest: hash('他版报告') }, { requirementId: 'R2' }]) assert.equal(evaluate({ authorIds, signoffs: [{ ...signed, ...override }] }).ok, false);
  assert.equal(evaluate({ signoffs: [signed] }).ok, false);
  assert.equal(evaluate({ authorIds, signoffs: [signed] }).ok, true);
});

test('生产要求单独判定，授权须先于操作且匹配窗口、目标及候选；本地通过不等于生产通过', t => {
  const prod = requirement({ id: 'R2', scope: 'production', kind: 'production', target: 'cluster-1', command: 'node prod.mjs', reportPath: 'reports/prod.json' });
  const { run, evaluate, item } = setup(t, requirement(), prod);
  run();
  assert.equal(evaluate().ok, true);
  assert.equal(evaluate({ scope: 'production' }).ok, false);
  run(prod);
  assert.equal(item({ scope: 'production' }).status, 'unauthorized');
  const auth = { requirementId: prod.id, target: prod.target, candidateDigest, authorizedAt: 9800, startsAt: 9900, endsAt: 10100 };
  const check = override => evaluate({ scope: 'production', authorizations: [{ ...auth, ...override }] }).ok;
  for (const override of [{ target: 'other' }, { candidateDigest: hash('旧版') }, { authorizedAt: 10100 }, { startsAt: 10010 }, { endsAt: 10099 }]) assert.equal(check(override), false);
  assert.equal(check({}), true);
});

test('仅评责任切片也要核对前置要求及先后顺序', t => {
  const second = requirement({ id: 'R2', sliceId: 'B1', dependsOn: ['R1'], command: 'node second.mjs', reportPath: 'reports/second.json' });
  const first = requirement();
  const { run, evaluate } = setup(t, second, first);
  run(second);
  const check = () => evaluate({ sliceId: 'B1' });
  assert.equal(check().ok, false);
  run(first, { at: 11000 });
  assert.equal(check().items.at(-1).status, 'blocked');
  run(second, { at: 12000 });
  assert.equal(check().ok, true);
});
