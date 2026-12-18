import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { advanceBlueprintStage, grantSliceRepair, initBlueprint, matchPathToScopes, readBlueprint } from '../src/core/blueprint.mjs';
import { checkSliceDelivery, evaluateSliceEvidence, readIncrementalReview, sliceEvidenceKey } from '../src/core/blueprint-evidence.mjs';
import { describeReview, reviewCandidate, sliceNeedsFinal } from '../src/core/engineering-review.mjs';
import { getStateKey, getStatePath } from '../src/core/state.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';

const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;
const a = 'src/a.js', b = 'src/b.js';
const secret = 'sk-proj-' + 'a'.repeat(64);

// 复用真实仓库、宿主库和生产状态机；仅在隔离宿主中补入多文件、分段读回和返修回执。
function fixture(t, { strategy = 'single' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work'), appDataDir = join(dir, 'ag'), dataDir = join(dir, 'data');
  for (const path of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(path, { recursive: true });
  let now = Date.now() - 5000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());
  const put = (path, text) => writeFileSync(join(workspaceRoot, path), text);
  put('api.txt', 'version 1');
  put('package-lock.json', '{}');
  const init = initBlueprint({ version: 3, kind: 'engineering', goal: '独立审查', orchestration: 'swarm', envCheck: { checked: true },
    phases: [{ id: 'P', title: '交付', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W', slices: [
      { id: 'S', owner: 'eng', tier: 'L2', title: '切片', writeScopes: ['src/'], inputs: ['api.txt'],
        requires: [], dependsOn: [], verifyCmd: 'npm test' }] }] }, review: { strategy, invariants: ['不得跳过验证'] },
    verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: 'npm test' } } }] }, opts());
  assert.ok(init.ok, JSON.stringify(init.validation));
  const current = () => readBlueprint(init.blueprintPath);
  const log = id => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  const receipt = (id, name, args, content, model = roles.codeReviewer) => {
    if (id !== 'root') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      try {
        db.prepare(`INSERT OR IGNORE INTO conversation_summaries
          SELECT ?, ?, 'root', 1, status, last_modified_time, project_id, workspace_uris FROM conversation_summaries WHERE conversation_id='root'`).run(id, id);
      } finally { db.close(); }
    }
    mkdirSync(log(id), { recursive: true });
    const rows = [{ type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model, tool_calls: [{ name, args }] },
      { type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content }];
    appendFileSync(join(log(id), 'transcript_full.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const write = (name, file, text) => {
    put(file, text);
    receipt(name, 'write_file', { Path: join(workspaceRoot, file) }, 'Wrote file.', name === 'fix' ? roles.codeReviewer : roles.l2Worker);
  };
  const step = status => advanceBlueprintStage({ ...opts(), sliceId: 'S', status });
  const advance = status => { const result = step(status); assert.ok(result.ok, result.message); };
  const review = (name, files, range = '1-2 of 2', digest = current().runtime.sliceEvidence.S.outputDigest) => {
    for (const file of files) receipt(name, 'read_file', { Path: join(workspaceRoot, file) }, `Showing lines ${range}\n1: ${secret}\n2: end`);
    receipt(name, 'post_message', { text: `TG-REVIEW ${digest} PASS 0/0/0\n已核实变更与上下游调用，未见缺陷。` }, 'Posted message.');
  };
  const verify = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const files = [a, b];
  for (const file of files) write('eng', file, `${secret}\nend\n`);
  advance('in_review');
  review('reviewer-1', files);
  if (strategy === 'dual') review('reviewer-2', files);
  verify();
  advance('accepted');
  const repair = (file = a, text = 'new\nend\n') => {
    const grant = grantSliceRepair({ ...opts(), sliceId: 'S', memberName: 'fix', reason: '修正边界条件', model: roles.codeReviewer });
    assert.ok(grant.ok, grant.message);
    write('fix', file, text);
    advance('in_review');
  };
  const inspect = (bp = current()) => readIncrementalReview(bp, opts());
  const key = sliceEvidenceKey(current(), { id: 'S' });
  return { opts, current, inspect, put, log, review, verify, step, advance, repair,
    state: () => getStateKey(key, opts()), raw: () => readFileSync(getStatePath(dataDir, key), 'utf8') };
}

test('切片重放读取宿主 Swarm 描述符，绑定会话 ID 和真实写作者', t => {
  const f = fixture(t);
  const bp = f.current(), phase = bp.phases[0], slice = phase.stages.build.waves[0].slices[0];
  const dir = join(f.opts().appDataDir, 'brain', 'root', '.system_generated', 'subagents');
  mkdirSync(dir, { recursive: true });
  const replay = (conversationId, role) => {
    writeFileSync(join(dir, 'eng.json'), JSON.stringify({ conversationId, subagentDescriptor: { typeName: 'worker', role } }));
    return checkSliceDelivery(bp, phase, slice, 'replay', f.opts());
  };
  const proof = replay('eng', 'Swarm Worker (eng)');
  assert.ok(proof.ok, proof.message);
  assert.equal(proof.receiptRef, f.state().receiptRef);
  assert.match(replay('eng', 'Swarm Worker (other)').message, /未获授权成员写入/);
  assert.match(replay('other', 'Swarm Worker (eng)').message, /证据不可读/);
});

test('已验收候选仅一处返修：无关并发不干扰，独立完整读回后还须主规划重新机检，检查点重入幂等', t => {
  const f = fixture(t);
  const reference = f.state().receiptRef;
  assert.ok(f.state().acceptedReview, JSON.stringify(f.state()));
  f.repair();
  assert.ok(f.state().previousReview, JSON.stringify(f.state()));
  f.advance('in_review');
  f.put('other.js', '无关并发');
  const bp = f.current(), before = structuredClone(bp), bytes = f.raw();
  const status = f.inspect(bp);
  assert.deepEqual(bp, before);
  assert.equal(f.raw(), bytes);
  const [item] = status.items;
  assert.equal(item.mode, 'incremental', JSON.stringify(status));
  assert.deepEqual(item.required, [a]);
  assert.deepEqual(item.reusable, [b]);
  assert.deepEqual(item.dependencies, ['api.txt', 'package-lock.json']);
  assert.equal(item.evidence, reference);
  assert.ok(!JSON.stringify(status).includes(secret) && !JSON.stringify(status).includes('tg-review-') && !bytes.includes(secret));
  assert.equal(f.step('accepted').ok, false);
  f.review('reviewer-3', [a], '1-1 of 2');
  assert.equal(f.step('accepted').ok, false);
  f.review('reviewer-3', [a], '2-2 of 2');
  assert.match(f.step('accepted').message, /验证回执/);
  f.verify();
  f.advance('accepted');
  assert.deepEqual(Object.values(f.state().writerTiers), ['L2']);
  assert.deepEqual(f.inspect(), { lines: [], items: [] });
  rmSync(join(f.opts().workspaceRoot, 'other.js'));
  const checkpoint = advanceBlueprintStage({ ...f.opts(), phaseId: 'P', stage: 'review', status: 'in_progress' });
  assert.ok(checkpoint.ok, checkpoint.message);
  f.review('reviewer-4', [a], '1-2 of 2', f.current().phases[0].checkpoint.digest);
  assert.match(advanceBlueprintStage({ ...f.opts(), phaseId: 'P', stage: 'review' }).message, /覆盖/);
});

test('不能拿旧成员、返修者、缺失的历史读回或不足双审人数拼凑新版本', t => {
  const f = fixture(t, { strategy: 'dual' });
  f.repair();
  assert.equal(f.inspect().items[0].mode, 'incremental');
  f.review('reviewer-1', [a]);
  f.review('fix', [a]);
  f.review('reviewer-3', [a]);
  f.verify();
  assert.equal(f.step('accepted').ok, false);
  f.review('reviewer-4', [a]);
  const file = join(f.log('reviewer-2'), 'transcript_full.jsonl');
  const previous = readFileSync(file, 'utf8');
  writeFileSync(file, previous.replaceAll('1-2 of 2', '1-1 of 2'));
  assert.equal(f.step('accepted').ok, false);
  writeFileSync(file, previous);
  f.advance('accepted');
});

test('输入、锁、环境、无法核实的历史证据或终审不能裁剪读回；不暴露敏感文件名', t => {
  const f = fixture(t);
  f.repair();
  const status = describeReview({ id: 'P' }, { id: 'S' }, { scopedFiles: [`src/${secret}.js`, 'C:/private/file', '/private/file'] });
  assert.doesNotMatch(JSON.stringify(status), /sk-proj-|private/);
  const bp = f.current();
  bp.envCheck.available = ['环境改变'];
  assert.equal(f.inspect(bp).items[0].mode, 'full');
  for (const [file, restore] of [['api.txt', 'version 1'], ['package-lock.json', '{}']]) {
    f.put(file, 'v2');
    assert.equal(f.inspect().items[0].mode, 'full');
    f.put(file, restore);
  }
  const phase = bp.phases[0], slice = phase.stages.build.waves[0].slices[0];
  f.review('reviewer-3', [a]);
  f.verify();
  assert.equal(checkSliceDelivery(bp, phase, slice, 'accept', f.opts()).ok, false);
  f.put(a, 'again\nend\n');
  f.advance('in_review');
  assert.match(f.inspect().lines[0], /终审/);
  f.review('reviewer-4', [a]);
  f.verify();
  assert.equal(f.step('accepted').ok, false);
});

test('契约版本独立于文件内容比较；契约失效、不可枚举与大波次均回退完整审查', () => {
  const slice = { id: 'S', requires: ['contract:api'] };
  const phase = { id: 'P', stages: { freeze: { status: 'completed', contracts: ['api'], sharedFiles: ['api.txt'] },
    review: {}, build: { waves: [{ slices: [slice] }] } } };
  const contract = { status: 'frozen', versionDigest: 'a'.repeat(64), files: ['api.txt'] };
  const bp = { version: 3, orchestration: 'swarm', approvalHash: 'abc', phases: [phase], runtime: { contracts: { api: contract } } };
  const snapshot = { ok: true, scopedDigest: 'c'.repeat(64), scopedFiles: [a, b], lineCounts: { [a]: 499, [b]: 1 },
    review: { context: 'd'.repeat(64), complete: true, dependencies: ['api.txt'], versions: { [a]: 'a'.repeat(64), [b]: 'b'.repeat(64) } } };
  const checkpoint = { digest: snapshot.scopedDigest, repairs: 1 };
  const candidate = () => reviewCandidate(bp, phase, slice, snapshot, checkpoint);
  const before = candidate();
  assert.ok(before);
  contract.versionDigest = 'b'.repeat(64);
  assert.notEqual(candidate().context, before.context);
  contract.invalidated = true;
  assert.equal(candidate(), null);
  contract.invalidated = false;
  snapshot.isFullFallback = true;
  assert.equal(candidate(), null);
  snapshot.isFullFallback = false;
  snapshot.lineCounts[a]++;
  assert.equal(candidate(), null);
  snapshot.lineCounts[a] = 1;
  phase.stages.review.requireCleanFinalAudit = true;
  assert.equal(candidate(), null);
  phase.stages.review.requireCleanFinalAudit = false;
  assert.ok(sliceNeedsFinal(phase, { scopedFiles: Array(36).fill(a), lineCounts: snapshot.lineCounts }, checkpoint));
});

test('真实作者档位只绑定摘要，模型重合和未知档位不猜测', () => {
  const id = 'a'.repeat(64);
  const members = [{ id, name: 'eng', parent: 'root', idle: true, models: ['worker'], tools: ['write_file'],
    receipts: [{ name: 'write_file', passed: true, path: a }] },
  { id: 'b'.repeat(64), name: 'reviewer', parent: 'root', idle: true, models: ['review'], tools: ['read_file', 'post_message'],
    receipts: [{ name: 'read_file', path: a, range: [1, 2, 2], passed: true, at: 2 },
      { name: 'post_message', report: 'TG-REVIEW x PASS 0/0/0\n已核实变更与上下游调用，未见缺陷。', passed: true, at: 3 }] }];
  for (const [l1Core, l2Worker, expected] of [['worker', 'worker', null], ['worker', 'low', 'L1'], ['high', 'worker', 'L2'], ['high', 'low', null]]) {
    const result = evaluateSliceEvidence({ slice: { id: 'S', owner: 'eng', tier: expected === 'L1' ? 'L1' : 'L2', transfer: {} },
      members, root: 'root', match: () => true, roles: { l1Core, l2Worker, codeReviewer: 'review', fixer: 'worker' },
      snapshot: { ok: true, files: [a], digest: 'x' }, checkpoint: { digest: 'x', at: 1 } });
    assert.ok(result.ok, result.message);
    assert.deepEqual(result.writerTiers, { [id]: expected });
  }
});
