import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWriteScopesConflict, initBlueprint, reviseBlueprint } from '../src/core/blueprint.mjs';
import { checkBatchDispatchConflicts, evaluateBlueprintSchedule, recommendBatch } from '../src/core/blueprint-graph.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

const scheduleOf = bp => evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });

const ids = items => items.map(item => item.id);
const slice = (id, fields = {}) => ({
  id, title: `工作 ${id}`, kind: 'implementation', owner: `worker-${id}`, status: 'pending',
  dependsOn: [], requires: [], inputs: ['spec/base.md'], writeScopes: [`src/${id}.js`], resources: [],
  verifyCmd: `node --test test/${id}.test.mjs`, ...fields
});
const phase = (id, slices, requires = []) => ({
  id, title: id, status: 'pending', requires,
  stages: { freeze: { status: 'skipped', contracts: [], sharedFiles: [] }, build: { waves: [{ id: 'W1', slices }] } }
});
const plan = (...phases) => ({
  kind: 'engineering', version: 3, acceptanceVersion: 1, orchestration: 'hybrid', status: 'executing',
  phases, runtime: {}, approvalHash: 'a'.repeat(64)
});

function checkBatch(schedule) {
  const { batch, deferred, ready } = schedule;
  assert.equal(checkBatchDispatchConflicts(batch, { checkWriteScopesConflict }).ok, true);
  assert.deepEqual([...ids(batch), ...ids(deferred)].sort(), ids(ready).sort());
  assert.deepEqual(batch, ready.filter(item => batch.includes(item)));
  for (const wait of deferred) assert.ok(wait.reason && wait.nextTrigger);
}

test('保留全图 ready 优先级；一个关键切片阻塞多路时换选跨阶段、跨波次独立批次', () => {
  const bp = plan(
    phase('A', [slice('hub', { resources: ['db', 'port'], inputs: ['src/c.js'] }), slice('a', { resources: ['db'] })]),
    phase('B', [slice('b', { resources: ['port'] }), slice('after', { dependsOn: ['hub'] })]),
    phase('C', [slice('c')])
  );
  bp.phases[1].stages.build.waves.push({ id: 'W2', slices: [slice('d')] });
  const before = structuredClone(bp);
  const schedule = scheduleOf(bp);
  checkBatch(schedule);
  assert.deepEqual(ids(schedule.ready), ['hub', 'a', 'b', 'd', 'c']);
  assert.deepEqual(ids(schedule.batch), ['a', 'b', 'd', 'c']);
  assert.deepEqual(ids(schedule.deferred), ['hub']);
  assert.match(schedule.deferred[0].reason, /独占资源 db/);
  assert.match(schedule.deferred[0].nextTrigger, /a 交回/);
  assert.deepEqual(ids(schedule.blocked), ['after']);
  assert.deepEqual(bp, before);
});

test('同宽保留高优先级；同名负责人、目录写写、双向读写、独占资源均走整批互斥，读读共享', () => {
  const bp = plan(phase('A', [
    slice('main', { readySince: 1, writeScopes: ['src/core/**'], inputs: ['spec/base.md'], resources: ['db'] }),
    slice('owner', { owner: 'WORKER-MAIN' }), slice('ww', { writeScopes: ['SRC/core/a.js'] }),
    slice('rw', { inputs: ['src/core/b.js'] }), slice('wr', { writeScopes: ['spec/base.md'] }),
    slice('db', { resources: ['db'] }), slice('peer')
  ]));
  // 每对分别验证，避免其他候选提高换选收益。
  const [main, ...others] = bp.phases[0].stages.build.waves[0].slices;
  for (const other of others) {
    const schedule = scheduleOf(plan(phase('A', [main, other])));
    checkBatch(schedule);
    assert.deepEqual(ids(schedule.batch), other.id === 'peer' ? ['main', 'peer'] : ['main']);
    if (other.id !== 'peer') assert.match(schedule.deferred[0].nextTrigger, /main/);
  }
});

test('大候选集有界，仍扫描尾部跨阶段可用项；达到上限后标注空位等待', () => {
  const n = 160;
  const crowded = Array.from({ length: n }, (_, i) => slice(`s${i}`, { resources: ['db'] }));
  const bp = plan(phase('A', crowded), phase('B', Array.from({ length: 8 }, (_, i) => slice(`z${i}`))));
  let checks = 0;
  const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict(a, b) {
    checks++;
    return checkWriteScopesConflict(a, b);
  } });
  checkBatch(schedule);
  assert.deepEqual(ids(schedule.batch), ['s0', 'z0', 'z1', 'z2', 'z3', 'z4']);
  assert.match(schedule.deferred.at(-1).nextTrigger, /空位/);
  assert.ok(checks < n * 50, `范围检查次数 ${checks}，不应构造全量两两冲突矩阵`);
});

function wallPlan() {
  return plan(
    phase('P1', [slice('sdk', { resources: ['db'] })]),
    phase('P2', [slice('deploy', { inputs: ['spec/deploy.md'] })], ['landed:P1']),
    phase('P3', [slice('prep', { kind: 'verification' }), slice('final', {
      kind: 'integration', dependsOn: ['deploy'], inputs: ['src/deploy.js']
    })], ['landed:P2'])
  );
}

test('从第一次调度覆盖全部剩余阶段，提议仅拆独立准备；不修改图、审批或实际依赖', () => {
  for (const status of ['draft', 'needs_confirmation', 'ready', 'executing']) {
    const bp = { ...wallPlan(), status };
    const before = structuredClone(bp);
    const schedule = scheduleOf(bp);
    assert.deepEqual(ids(schedule.suggestions), ['deploy', 'prep']);
    for (const suggestion of schedule.suggestions) {
      assert.equal(suggestion.kind, 'phase_wall');
      assert.equal(suggestion.requiresApproval, true);
      for (const detail of [suggestion.id, ...suggestion.barriers, ...suggestion.inputs, ...suggestion.writeScopes,
        suggestion.verifyCmd, suggestion.mergeOwner, '合流', '批准']) assert.ok(suggestion.summary.includes(detail), detail);
    }
    assert.deepEqual(schedule.suggestions[1].barriers, ['landed:P2']);
    if (['ready', 'executing'].includes(status)) {
      assert.deepEqual(ids(schedule.batch), ['sdk']);
      assert.equal(schedule.blocked.find(b => b.id === 'deploy').blockedBy[0].kind, 'milestone');
    } else {
      assert.deepEqual(schedule.batch, []);
      assert.deepEqual(schedule.ready, []);
      assert.equal(schedule.blocked.length, 4);
      assert.ok(schedule.blocked.every(b => b.blockedBy[0].reason === schedule.globalBlockReason));
    }
    assert.deepEqual(bp, before);
  }
});

test('不能用阶段墙绕过显式硬依赖、冻结、占用、外阻，标题不能代替输入或验证依据', () => {
  const bp = wallPlan();
  const cases = [
    { dependsOn: ['sdk'] }, { requires: ['accepted:sdk'] }, { requires: ['landed:P1'] },
    { requires: ['contract:api'] }, { resources: ['db'] }, { resources: ['browser'] }, { status: 'blocked' },
    { inputs: [] }, { inputs: ['src/sdk.js'] }, { inputs: ['src/**'] }, { writeScopes: [] },
    { writeScopes: ['src/sdk.js'] }, { writeScopes: ['src/busy.js'] }, { owner: 'WORKER-SDK' },
    { verifyCmd: '' }, { kind: 'integration' }, { dependenciesDeclared: false }, { inputs: ['spec/frozen.md'] }
  ];
  bp.phases[0].stages.freeze = { status: 'pending', contracts: ['api'], sharedFiles: ['spec/frozen.md'] };
  bp.phases[2].stages.freeze = { status: 'pending', contracts: [], sharedFiles: ['shared/common.js'] };
  bp.runtime.activeResources = { browser: { owner: 'operator' } };
  bp.runtime.attempts = [{ status: 'confirmed', mode: 'implement', sliceId: 'busy', writeScopes: ['src/busy.js'] }];
  for (const status of ['executing', 'draft']) {
    const current = { ...bp, status };
    const slices = current.phases[1].stages.build.waves[0].slices;
    slices[0] = slice('deploy');
    assert.deepEqual(ids(scheduleOf(current).suggestions), ['deploy']);
    for (const fields of cases) {
      slices[0] = slice('deploy', { title: '独立部署模板和后端验收准备', ...fields });
      const schedule = scheduleOf(current);
      assert.deepEqual(schedule.batch, []);
      assert.deepEqual(schedule.suggestions, [], JSON.stringify(fields));
    }
  }
});

test('阶段声明的 accepted 或 contract 不是粗阶段墙；资源释放、解除额外条件后实时重算', () => {
  const bp = wallPlan();
  bp.phases[1].requires.push('accepted:sdk');
  bp.phases[2].requires.push('contract:api');
  bp.phases[0].stages.build.waves[0].slices[0].producesContracts = ['api'];
  assert.deepEqual(scheduleOf(bp).suggestions, []);
  bp.phases[1].requires.pop();
  bp.phases[2].requires.pop();
  bp.runtime.attempts = [{ status: 'unconfirmed_timeout', attemptId: 'x', sliceId: 'deploy' }];
  assert.deepEqual(ids(scheduleOf(bp).suggestions), ['prep']);
  bp.runtime.attempts[0].status = 'retired';
  assert.deepEqual(ids(scheduleOf(bp).suggestions), ['deploy', 'prep']);
});

test('暂停、结束、旧协议、缺失编排模式均不推荐，研究蓝图保持原结构', () => {
  for (const fields of [{ paused: true }, { paused: true, status: 'draft' }, { status: 'completed' },
    { status: 'abandoned' }, { version: 2 }, { version: 1, status: 'draft' }, { orchestration: '' }]) {
    const schedule = scheduleOf({ ...wallPlan(), ...fields });
    for (const key of ['ready', 'batch', 'deferred', 'suggestions']) assert.deepEqual(schedule[key], []);
  }
  const research = scheduleOf({ ...wallPlan(), kind: 'research' });
  assert.deepEqual(ids(research.ready), ['sdk']);
  assert.equal('batch' in research, false);
});

test('推荐上限在零到六路之间收口，零路只暂缓，缩容仍按优先级和互斥重排', () => {
  const ready = [slice('hub', { resources: ['a', 'b'] }), slice('a', { resources: ['a'] }),
    slice('b', { resources: ['b'] }), ...Array.from({ length: 6 }, (_, i) => slice(`z${i}`))];
  const before = structuredClone(ready);
  for (const [limit, count] of [[-1, 0], [0, 0], [1, 1], [2.8, 2], [4, 4], [8, 6], [undefined, 6]]) {
    const result = recommendBatch(ready, { checkWriteScopesConflict, limit });
    assert.equal(result.batch.length, count);
    checkBatch({ ready, ...result });
    if (count) assert.equal(result.batch[0].id, 'hub');
    else assert.ok(result.deferred.every(d => d.reason.includes('0')));
  }
  assert.deepEqual(ids(recommendBatch(ready.slice(0, 3), { checkWriteScopesConflict, limit: 2 }).batch), ['a', 'b']);
  assert.deepEqual(ready, before);
});

const coarse = fields => slice('unit', { title: '交付', inputs: ['spec/deploy.md'],
  writeScopes: ['deploy/template.yml', 'deploy/options.json', 'src/app.js'], verifyCmd: 'npm test', ...fields });

test('无阶段墙也分析业务边界：只读输入对应一组写点，草案不杜撰验证命令、批准指纹或新负责人', () => {
  for (const status of ['draft', 'needs_confirmation', 'ready', 'executing']) {
    const bp = { ...plan(phase('P', [coarse(), slice('unit-prep')])), status };
    const before = structuredClone(bp);
    const { suggestions, ready } = scheduleOf(bp);
    assert.equal(suggestions.length, 1);
    const [s] = suggestions, { split } = s.revision.changes[0];
    assert.equal(s.kind, 'slice_split');
    assert.equal(s.requiresApproval, true);
    assert.equal(s.revision.changes[0].sliceId, 'unit');
    assert.deepEqual(split.writeScopes, ['deploy/template.yml', 'deploy/options.json']);
    assert.deepEqual(s.mergeWriteScopes, ['src/app.js']);
    assert.deepEqual(split.inputs, ['spec/deploy.md']);
    assert.notEqual(split.id, 'unit-prep');
    assert.equal(split.owner, s.mergeOwner);
    assert.equal(split.verifyCmd, '');
    assert.equal(s.mergeVerifyCmd, 'npm test');
    assert.ok(s.needs.includes('split.verifyCmd'));
    for (const text of [...split.writeScopes, ...split.inputs, '需补', 'npm test', 'src/app.js', s.mergeOwner, '批准']) {
      assert.ok(s.summary.includes(text), text);
    }
    const planning = ['draft', 'needs_confirmation'].includes(status);
    assert.equal(s.revision.base, planning ? '' : bp.approvalHash);
    assert.equal(s.needs.includes('base'), planning);
    assert.deepEqual(ids(ready), planning ? [] : ['unit', 'unit-prep']);
    split.inputs.push('not-real');
    assert.deepEqual(bp, before);
  }
});

test('需求映射明确指向写点时复用本地验证，保留未满足的契约、硬依赖、互斥资源与原验收锚点', () => {
  const bp = plan(phase('P', [slice('schema', { kind: 'freeze', producesContracts: ['api'] }), slice('db'),
    coarse({ writeScopes: ['src/one.js', 'src/two.js'], inputs: ['src/schema.js'], resources: ['sandbox'],
      dependsOn: ['db'], requires: ['contract:api'] })]));
  const req = { phaseId: 'P', sliceId: 'unit', scope: 'local', id: 'T', kind: 'test', command: 'node check.mjs src/two.js' };
  bp.requirements = [req];
  const before = structuredClone(bp);
  const { suggestions, blocked } = scheduleOf(bp);
  assert.deepEqual(ids(blocked), ['unit']);
  const [s] = suggestions;
  const { split } = s.revision.changes[0];
  assert.deepEqual(split.writeScopes, ['src/two.js']);
  assert.equal(split.verifyCmd, req.command);
  assert.deepEqual(split.requires, ['contract:api']);
  assert.deepEqual(split.dependsOn, ['db']);
  assert.deepEqual(s.resources, ['sandbox']);
  assert.deepEqual(s.requirementIds, ['T']);
  assert.deepEqual(s.needs, []);
  for (const detail of ['contract:api', 'accepted:db', 'sandbox', 'T', req.command, '合流']) assert.ok(s.summary.includes(detail), detail);
  assert.deepEqual(bp, before);
  for (const change of [{ scope: 'production' }, { dependsOn: ['other'] }, { requiresSignoff: true },
    { phaseId: 'elsewhere' }, { command: 'node check.mjs src/two.jsx' }, { command: 'node check.mjs src/two.js src/one.js' }]) {
    bp.requirements = [{ ...req, ...change }];
    assert.deepEqual(scheduleOf(bp).suggestions, [], JSON.stringify(change));
  }
});

test('契约必须有对应的只读来源；硬前置和阶段墙叠加时不解锁或构造重复依赖边', () => {
  const source = slice('schema', { kind: 'freeze', producesContracts: ['orders'], writeScopes: ['api/model.json'] });
  const work = coarse({ inputs: ['api/model.json'], writeScopes: ['src/orders/api.js', 'src/ui/form.js'],
    requires: ['contract:orders'], dependsOn: ['schema'] });
  const bp = plan(phase('A', [source]), phase('B', [work], ['accepted:schema', 'landed:A']));
  const { suggestions, blocked } = scheduleOf(bp);
  assert.deepEqual(ids(blocked), ['unit']);
  const [s] = suggestions;
  assert.match(s.reason, /contract:orders/);
  assert.deepEqual(s.barriers, []);
  const { split } = s.revision.changes[0];
  assert.deepEqual(split.writeScopes, ['src/orders/api.js']);
  assert.deepEqual(split.dependsOn, ['schema']);
  assert.deepEqual(split.requires, ['contract:orders', 'landed:A']);
  work.inputs = ['spec/common.md'];
  assert.deepEqual(scheduleOf(bp).suggestions, []);
});

test('同目录不同业务有各自输入时可单列核实；同名伴生文件或目录通配不能充当第二组证据', () => {
  const work = coarse({ inputs: ['spec/orders.md', 'spec/inventory.md'], writeScopes: ['src/orders.js', 'src/inventory.js'] });
  const bp = plan(phase('A', [work]));
  const [s] = scheduleOf(bp).suggestions;
  assert.deepEqual(s.writeScopes, ['src/orders.js']);
  assert.deepEqual(s.mergeWriteScopes, ['src/inventory.js']);
  assert.ok(s.needs.includes('split.verifyCmd'));
  work.writeScopes = ['src/orders.js', 'src/orders.md'];
  assert.deepEqual(scheduleOf(bp).suggestions, []);
  work.inputs = ['spec/**'];
  work.writeScopes = ['src/orders.js', 'src/inventory.js'];
  assert.deepEqual(scheduleOf(bp).suggestions, []);
});

test('不能凭标题、同目录造独立任务；存在占用、未知依赖、重叠、历史施工或冻结时不拆', () => {
  const make = fields => plan(phase('P', [coarse({ title: '独立部署模板和后端验收准备', ...fields })]));
  for (const fields of [{ writeScopes: ['src/app.js', 'src/index.js'] }, { inputs: [] }, { inputs: ['deploy/**'] },
    { writeScopes: ['deploy/**', 'deploy/part.js'] }, { resources: ['port'] }, { requires: ['contract:missing'] },
    { dependsOn: ['missing'] }, { kind: 'freeze' }, { kind: 'integration' }, { kind: 'verification' }, { producesContracts: ['api'] },
    { dependenciesDeclared: false }, { status: 'blocked' }, { status: 'in_progress' }, { status: 'accepted' }, { transfer: {} }]) {
    const bp = make(fields);
    bp.runtime.activeResources = { port: { holderId: 'busy' } };
    assert.deepEqual(scheduleOf(bp).suggestions, [], JSON.stringify(fields));
  }
  for (const runtime of [{ attempts: [{ status: 'retired', sliceId: 'unit' }] }, { sliceEvidence: { unit: {} } },
    { phaseEvidence: { P: {} } }, { attempts: [{ status: 'reserved', mode: 'implement', writeScopes: ['spec/**'] }] }]) {
    assert.deepEqual(scheduleOf({ ...make(), runtime }).suggestions, []);
  }
  const bp = make();
  bp.phases[0].stages.freeze = { status: 'pending', sharedFiles: ['spec/deploy.md'] };
  assert.deepEqual(scheduleOf(bp).suggestions, []);
  for (const fields of [{ writeScopes: ['spec/**'] }, { inputs: ['deploy/template.yml'] }, { resources: ['lab'] }]) {
    const conflict = plan(phase('P', [slice('peer', fields), coarse({ resources: ['lab'] })]));
    assert.deepEqual(scheduleOf(conflict).suggestions, []);
  }
});

test('精确拆分替代整片提前建议：真实 revise 预演只移交原写点，阶段墙留给原片合流，不产生授权', t => {
  const root = mkdtempSync(join(tmpdir(), 'tg-decompose-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { workspaceRoot: join(root, 'work'), dataDir: join(root, 'data'), appDataDir: join(root, 'ag'), conversationId: 'root' };
  for (const path of [opts.workspaceRoot, opts.dataDir, opts.appDataDir]) mkdirSync(path);
  createBlueprintProof(opts);
  const phases = [phase('A', [slice('a')]), phase('B', [coarse({ verifyCmd: 'node validate.mjs deploy/template.yml', resources: ['lab'] })], ['landed:A'])];
  for (const p of phases) Object.assign(p.stages, { review: { invariants: ['可读'] },
    verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: 'npm test' } });
  const init = initBlueprint({ version: 3, kind: 'engineering', goal: '验证拆分', orchestration: 'hybrid',
    envCheck: { checked: true }, phases }, opts);
  assert.ok(init.ok, JSON.stringify(init.validation));
  const before = readFileSync(init.blueprintPath, 'utf8');
  const { suggestions, batch } = scheduleOf(init.blueprint);
  assert.deepEqual(ids(batch), ['a']);
  assert.deepEqual(ids(suggestions), ['unit']);
  const [s] = suggestions;
  assert.equal(s.kind, 'slice_split');
  assert.deepEqual(s.barriers, ['landed:A']);
  assert.deepEqual(s.needs, []);
  const preview = reviseBlueprint({ ...opts, revision: s.revision, dryRun: true });
  assert.ok(preview.ok, preview.message);
  const [{ addition, after }] = preview.changes;
  assert.deepEqual(addition.resources, ['lab']);
  assert.deepEqual(addition.requires, []);
  assert.ok(after.dependsOn.includes(addition.id));
  assert.deepEqual(after.requires, ['landed:A']);
  assert.equal(after.owner, s.mergeOwner);
  assert.deepEqual(after.writeScopes, s.mergeWriteScopes);
  assert.equal(reviseBlueprint({ ...opts, revision: s.revision }).ok, false);
  assert.equal(readFileSync(init.blueprintPath, 'utf8'), before);
});
