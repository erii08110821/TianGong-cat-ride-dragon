import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { computeBlueprintHash, getBlueprintSchedule, initBlueprint, readBlueprint, renderExecutionBoardMarkdown,
  reviseBlueprint, validateBlueprint } from '../src/core/blueprint.mjs';
import { buildRelayPrompt, readRelayState } from '../src/core/relay.mjs';
import { openingReadHint } from '../src/modules/quota-guard/engineering-ownership.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import { DatabaseSync } from 'node:sqlite';
import { buildGenMetadataBlob } from './helpers/protobuf-fixture.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { liveSchedule } from '../src/core/engineering-runtime.mjs';

test('同一实际调度入口：水位升高后缩减索引和预占，用户批准的拆片可在恢复后补位', t => {
  const { input, opts, run, file } = fixture(t);
  input(run().signature);
  assert.equal(run(false).ok, true);
  const folder = join(opts.appDataDir, 'conversations');
  mkdirSync(folder, { recursive: true });
  const generation = (stepIndex, inputTokens) => {
    const db = new DatabaseSync(join(folder, 'root.db'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(buildGenMetadataBlob({ stepIndex, inputTokens }));
    } finally { db.close(); }
  };
  generation(1, 302000);
  const now = Date.now();
  const live = () => liveSchedule(readBlueprint(file), { ...opts, now });
  const first = live();
  assert.equal(first.policy.budget.level, 'boundary');
  assert.equal(first.batch.length, 1);
  assert.deepEqual(first.reading.mandatory, ['all.md']);
  const dispatch = (name, id) => dispatchHookEvent('PreToolUse', {
    conversationId: 'root', workspacePaths: [opts.workspaceRoot],
    toolCall: { id, name: 'swarm', args: { name, action: 'add', model: DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles.l2Worker, brief: '实施本片' } }
  }, { ...opts, now });
  const a = dispatch('worker-a', 'one');
  assert.equal(a.decision, 'allow', a.reason);
  assert.match(a.overwrite.brief, /a.md §3/);
  assert.doesNotMatch(a.overwrite.brief, /b\.md/);
  const denied = dispatch('worker-prep', 'two');
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /最多新增 0 路/);
  assert.equal(readBlueprint(file).runtime.attempts.length, 1);
  generation(2, 90000);
  assert.equal(live().policy.budget.level, 'normal');
  const next = dispatch('worker-prep', 'three');
  assert.equal(next.decision, 'allow', next.reason);
  assert.match(next.overwrite.brief, /b\.md/);
  assert.equal(readBlueprint(file).runtime.attempts.length, 2);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-continuity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { workspaceRoot: join(root, 'work'), dataDir: join(root, 'data'), appDataDir: join(root, 'ag'),
    conversationId: 'root', now: Date.now() - 5000 };
  const dir = join(opts.appDataDir, 'brain', 'root', '.system_generated', 'logs');
  for (const d of [dir, opts.workspaceRoot, opts.dataDir]) mkdirSync(d, { recursive: true });
  createBlueprintProof(opts);
  const phase = (id, slices, requires = []) => ({ id, title: id, requires, stages: {
    freeze: { contracts: [] }, build: { waves: [{ id: 'W1', slices }] }, review: { invariants: ['接口可读'] },
    verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: 'npm test' } } });
  const slice = id => ({ id, title: id, owner: 'worker-' + id.toLowerCase(), writeScopes: [`src/${id}.js`, `src/${id}.md`],
    inputs: [`spec/${id}.md`], requires: [], dependsOn: [], verifyCmd: 'npm test' });
  const init = initBlueprint({ version: 3, goal: '分阶段交付', kind: 'engineering', orchestration: 'swarm', envCheck: { checked: true },
    nonGoals: ['不得操作生产'], charterFiles: ['all.md', 'a.md', 'b.md'], readingPlan: [
      { file: 'all.md', required: true }, { file: 'a.md', targets: ['A'], section: '§3' }, { file: 'b.md', targets: ['P2'] }],
    phases: [phase('P1', [slice('A')]), phase('P2', [slice('B'),slice('C')], ['landed:P1'])] }, opts);
  assert.equal(init.ok, true, JSON.stringify(init.validation));
  const bp = init.blueprint;
  const revision = { base: bp.approvalHash, reason: '提前准备不依赖合流的资料', changes: [{ sliceId: 'B', split: {
    id: 'Prep', owner: 'worker-prep', title: '资料准备', writeScopes: ['src/B.md'], inputs: ['spec/B.md'],
    requires: [], dependsOn: [], verifyCmd: 'node check.mjs' } }] };
  const run = (dryRun = true, patch = revision) => reviseBlueprint({ ...opts, revision: patch, dryRun, now: Date.now() });
  const prompt = () => buildRelayPrompt(readRelayState(join(opts.workspaceRoot,'.tiangong','relay-state.json')),
    { targetStage: { id: 'P1', title: '第一阶段' }, appDataDir: opts.appDataDir });
  const input = (signature, type = 'USER_INPUT') => appendFileSync(join(dir,'transcript_full.jsonl'), JSON.stringify({ type, status: 'DONE',
    created_at: new Date().toISOString(), content: `<USER_REQUEST>批准调度修订 ${signature}</USER_REQUEST>` }) + '\n');
  return { bp, opts, prompt, input, revision, run, dir, file: init.blueprintPath };
}

test('接班与执行板复用调度判定，全文不裁，按需索引随审批指纹锁定', t => {
  const { bp, prompt } = fixture(t);
  const text = prompt(), board = renderExecutionBoardMarkdown(bp), schedule = getBlueprintSchedule(bp);
  assert.match(text, /全文必读：all.md/);
  assert.match(text, /a.md §3/);
  assert.doesNotMatch(text, /b\.md|严格按顺序读完|读完上述/);
  assert.match(text, /不得操作生产/);
  assert.match(text, /native_swarm\/SKILL.md/);
  for (const s of schedule.report.lines) { assert.ok(board.includes(s)); assert.ok(text.includes(s)); }
  assert.deepEqual(schedule.batch.map(s => s.id), ['A']);
  assert.deepEqual(schedule.suggestions.map(s => s.id), ['B','C']);
  bp.readingPlan[1].targets = ['missing'];
  assert.notEqual(computeBlueprintHash(bp), bp.approvalHash);
  assert.equal(validateBlueprint(bp).ok, false);
  assert.equal(getBlueprintSchedule(bp).batch.length, 0);
});

test('拆分先预演；拒绝模型代签、过期摘要和旧计划，完整继承其他硬依赖及合流责任', t => {
  const { run, input, revision, file, prompt } = fixture(t);
  const before = readFileSync(file, 'utf8'), preview = run();
  assert.ok(preview.ok, preview.message);
  assert.match(preview.signature, /^[a-f0-9]{64}$/);
  assert.equal(run(false).ok, false);
  input(preview.signature, 'PLANNER_RESPONSE');
  assert.equal(run(false).ok, false);
  input(preview.signature);
  assert.equal(run(false, { ...revision, reason: '另一次修订' }).ok, false);
  assert.equal(readFileSync(file, 'utf8'), before);
  const applied = run(false);
  assert.ok(applied.ok, JSON.stringify(applied));
  const saved = readBlueprint(file), schedule = getBlueprintSchedule(saved);
  assert.equal(saved.approvalHash, computeBlueprintHash(saved));
  assert.deepEqual(schedule.batch.map(s => s.id).sort(), ['A', 'Prep']);
  assert.ok(schedule.blocked.find(s => s.id === 'B').blockedBy.some(b => b.targets.includes('accepted:Prep')));
  for (const id of ['B','C']) assert.ok(schedule.blocked.find(s => s.id === id).blockedBy.some(b => b.targets.includes('landed:P1')));
  assert.match(prompt(), /最近调度修订：B、Prep/);
  assert.equal(run(false).ok, false);
});

test('越界写点、重复变更、注入验收状态或失效基线均不产生可批修订', t => {
  const { run, revision } = fixture(t);
  for (const change of [{ ...revision.changes[0], split: { ...revision.changes[0].split, writeScopes: ['other/'] } },
    { sliceId: 'B', status: 'accepted' }, { sliceId: 'B', requires: ['accepted:B'] }]) {
    assert.equal(run(true, { ...revision, changes: [change] }).ok, false);
  }
  assert.equal(run(true, { ...revision, base: 'wrong' }).ok, false);
  assert.equal(run(true, { ...revision, changes: [...revision.changes, ...revision.changes] }).ok, false);
});

test('开局重复读取仅提醒一次，触水位再提示一次，不把不同分页当重复', t => {
  const { bp, opts, dir } = fixture(t);
  const ctx = { ...opts, settings: DEFAULT_SETTINGS };
  const payload = { conversationId: 'root', invocationNum: 1 };
  const write = n => appendFileSync(join(dir,'transcript.jsonl'), JSON.stringify({ type:'PLANNER_RESPONSE',
    step_index: n, tool_calls: [{ name: 'read_file', args: { Path: 'src/A.js', StartLine: n } }] }) + '\n');
  for (const i of [1,2,3]) write(i);
  assert.equal(openingReadHint(bp, payload, ctx), '');
  write(1); write(2);
  assert.match(openingReadHint(bp, payload, ctx), /重复读取/);
  assert.equal(openingReadHint(bp, payload, ctx), '');
  assert.match(openingReadHint(bp, payload, ctx, 400000), /预防水位/);
  assert.equal(openingReadHint(bp, payload, ctx, 400000), '');
});
