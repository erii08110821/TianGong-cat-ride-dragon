import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { panelFixture, withPanelSidecar } from './helpers/m2-panel.mjs';
import { createCatRideDragonRpc } from '../src/sidecar/cat-ride-dragon-rpc.mjs';
import { countsForRuns, createDragonRunReader } from '../src/sidecar/cat-ride-dragon-runs.mjs';
import { saveSettings } from '../src/core/settings.mjs';

const method = 'panel.catRideDragonRuns';
const summary = { summaryOnly: true };
const week = 7 * 24 * 60 * 60 * 1000;
const snapshot = files => files.map(file => readFileSync(file));
const cardFields = ['archived', 'changedFilesCount', 'durationMs', 'maxRounds', 'round', 'status', 'workspaceName'];

test('G4 paging: local 0/1/20/21, disabled history, counts before pagination and unchanged detail fields', async t => {
  const f = panelFixture(t);
  const service = createCatRideDragonRpc(f);
  const get = params => service.dispatch(method, params);
  await assert.rejects(get({ summaryOnly: 'true' }), { code: 'INVALID_PARAMS' });
  for (const n of [0, 1, 20, 21]) {
    const rows = Array.from({ length: n }, (_, i) => f.row(i, {
      wsHash: i % 2 ? 'workspace-b' : 'workspace-a',
      state: i ? 'IN_REVIEW' : 'RUNNING',
      workspaceName: 'D:\\hidden-parent\\示例' + i,
    }));
    f.index(rows.reverse());
    const result = await get({ ...summary, limit: 500 });
    assert.equal(result.runs.length, Math.min(n, 20));
    assert.deepEqual(result.summary, {
      switches: { globalEnabled: true, moduleEnabled: false, stopGuardEnabled: true },
      scope: 'all-local-workspaces', total: n, running: Number(n > 0), pending: Math.max(0, n - 1), complete: true,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 512 * 1024);
    for (const [index, item] of result.runs.entries()) {
      assert.deepEqual(Object.keys(item).sort(), cardFields);
      assert.equal(item.workspaceName, '示例' + index);
    }
  }
  const detail = await get({ status: 'IN_REVIEW', workspaceKey: 'workspace-b', limit: 2 });
  assert.equal(detail.totalAll, 21);
  assert.equal(detail.total, 10);
  assert.equal(detail.runs.length, 2);
  assert.equal(detail.runs[0].runId, 'fixture-run-1');
  assert.match(detail.runs[0].rollbackCommand, /--run fixture-run-1$/);
  assert.ok(detail.runs[0].artifactsDir);
  saveSettings({ enabled: false, modules: { catRideDragon: { enabled: true, stopGuardEnabled: false } } }, f);
  assert.deepEqual((await get(summary)).summary.switches, {
    globalEnabled: false, moduleEnabled: true, stopGuardEnabled: false,
  });
});

test('G4 archive: exact seven-day boundary, explicit archives, duplicate IDs across roots and no writes', async t => {
  const f = panelFixture(t);
  const statuses = ['IN_REVIEW', 'PATCH_READY', 'APPLIED', 'SCOPE_VIOLATION', 'SCOPE_REVERTED', 'FAILED'];
  const rows = statuses.map((state, i) => f.row(i, { state }));
  rows.push(f.row(0, { state: 'APPROVED', updatedAt: new Date(f.now - 1000).toISOString() }));
  rows.push(f.row(0, { state: 'RUNNING', wsHash: 'workspace-b' }));
  rows.push(f.row(7, { updatedAt: new Date(f.now - week).toISOString() }), f.row(8, { archived: true }));
  rows.push(f.row(9, { state: 'REVISION_REQUESTED' }), f.row(10, { state: 'AUDITED' }));
  f.index(rows);
  const files = [f.indexFile, f.state(rows[8])];
  const before = snapshot(files);
  const read = createDragonRunReader(f.runs);
  const [one, two] = await Promise.all([read(), read()]);
  assert.equal(one, two);
  const counts = countsForRuns(one, f.now);
  assert.equal(counts.running, 1);
  assert.equal(counts.pending, 6);
  assert.equal(counts.total, 11);
  assert.equal(countsForRuns(one, f.now - 1).pending, 7);
  const rpc = createCatRideDragonRpc(f);
  const { runs } = await rpc.dispatch(method, summary);
  assert.equal(runs.filter(r => r.archived).length, 2);
  assert.deepEqual(snapshot(files), before);
});

test('G4 saturation: bounded asynchronous fallback joins 237 state files and 200 index records once', async t => {
  const f = panelFixture(t);
  const rows = Array.from({ length: 237 }, (_, i) => f.row(i, {
    state: i < 200 ? 'APPROVED' : i < 230 ? 'APPLIED' : 'RUNNING', wsHash: 'ws-' + i % 4,
  }));
  f.index(rows.slice(0, 200));
  const files = [f.indexFile, ...rows.map(f.state)];
  const before = snapshot(files);
  const rpc = createCatRideDragonRpc(f);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  t.after(() => clearInterval(timer));
  const result = await rpc.dispatch(method, summary);
  assert.equal(result.summary.complete, true);
  assert.equal(result.summary.total, 237);
  assert.equal(result.summary.pending, 30);
  assert.equal(result.summary.running, 7);
  assert.equal(result.runs.length, 20);
  assert.equal(result.runs[19].workspaceName, '示例19');
  assert.ok(ticks > 0);
  assert.deepEqual(snapshot(files), before);
  assert.deepEqual((await rpc.diagnostics()).byState, { APPROVED: 200, APPLIED: 30, RUNNING: 7 });
  assert.deepEqual(snapshot(files), before);
});

test('G4 partial: missing and corrupt index, unreadable state, size, count and time budgets, explicit refresh', async t => {
  const f = panelFixture(t);
  const rpc = createCatRideDragonRpc(f);
  const get = (refresh = false) => rpc.dispatch(method, { ...summary, refresh });
  const first = f.state(f.row(0));
  assert.equal((await get()).summary.pending, 1);
  f.state(f.row(0, { state: 'RUNNING' }));
  assert.equal((await get(true)).summary.running, 1);
  writeFileSync(f.indexFile, '{not json');
  const badIndex = await get();
  assert.equal(badIndex.summary.complete, false);
  assert.equal(badIndex.summary.running, 1);
  assert.equal(badIndex.summary.pending, null);
  const corrupt = f.state(f.row(1));
  writeFileSync(corrupt, '{');
  f.index([f.row(0, { state: 'unknown' })]);
  const malformed = await get(true);
  assert.equal(malformed.summary.complete, false);
  assert.equal(malformed.summary.running, 1);
  const huge = f.state(f.row(2));
  writeFileSync(huge, 'X'.repeat(256 * 1024 + 1));
  rmSync(f.indexFile);
  const mismatch = f.state(f.row(3));
  writeFileSync(mismatch, JSON.stringify(f.row(4)));
  const linked = join(f.runs, 'workspace-a', 'linked');
  mkdirSync(linked);
  const linkedSource = join(f.root, 'unrelated.json');
  writeFileSync(linkedSource, JSON.stringify(f.row(5, { runId: 'linked' })));
  linkSync(linkedSource, join(linked, 'state.json'));
  const paths = [first, corrupt, huge, mismatch];
  const before = snapshot(paths);
  const partial = await get(true);
  assert.equal(partial.summary.complete, false);
  assert.equal(partial.summary.total, 1);
  assert.equal(partial.summary.running, 1);
  for (const scanLimits of [{ maxRuns: 0 }, { timeoutMs: 0 }]) {
    const limited = createCatRideDragonRpc({ ...f, scanLimits });
    const res = await limited.dispatch(method, summary);
    assert.equal(res.summary.complete, false);
    assert.equal(res.summary.total, null);
    assert.equal(res.summary.pending, null);
    assert.equal((await limited.diagnostics()).complete, false);
  }
  writeFileSync(first, 'bad');
  assert.equal((await get(true)).summary.running, null);
  writeFileSync(first, before[0]);
  assert.deepEqual(snapshot(paths), before);
});

test('G4 privacy: isolated Sidecar POST /rpc, safe diagnostics in memory and on disk, settings and policy sources', async t => {
  const f = panelFixture(t);
  const marker = 'PRIVATE_FIXTURE_8192';
  const config = { enabled: true, syncBlueprint: true, defaultWorkspaceMode: 'worktree',
    defaultModel: marker, codexPath: 'D:\\local\\' + marker + '.exe', extraDenyReadGlobs: [marker] };
  const rows = [
    f.row(0, { state: 'FAILED', reason: 'process_failed', cleanupStatus: 'pending', cleanupReason: 'worktree_cleanup_failed' }),
    f.row(1, { state: 'APPROVED', workspaceMode: 'in-place' }),
    f.row(2, { state: 'FAILED', reason: marker, workspaceMode: 'patch-only' }),
    f.row(3, { state: 'RUNNING', workspaceMode: marker }),
    f.row(4, { state: 'ESCALATED', cleanupStatus: 'retained', reason: marker }),
  ].map(r => ({ ...r, runId: r.runId + marker, conversationId: marker, threadId: marker,
    workspaceName: 'D:\\' + marker + '\\短名称', summary: marker, contract: { goal: marker }, command: marker,
    patch: marker, deliveryRef: marker, artifactsDir: marker, blueprint: { attemptId: marker } }));
  f.index(rows);
  const file = f.state(rows[0]);
  writeFileSync(join(dirname(file), 'events.jsonl'), marker);
  writeFileSync(join(dirname(file), 'contract.json'), marker);
  writeFileSync(join(f.dataDir, 'events.jsonl'), JSON.stringify({ ts: Date.now(), rule: 'dragon_pending_guard',
    conversationId: marker, action: 'deny', target: marker, reason: marker, extra: { authorization: marker } }) + '\n');
  const before = snapshot([f.indexFile, file]);
  await withPanelSidecar(f, async (rpc, workspaceRoot) => {
    const saved = await rpc('panel.saveSettings', { patch: { modules: { catRideDragon: config } } });
    assert.equal(saved.settings.modules.catRideDragon.syncBlueprint, true);
    assert.equal(saved.settings.modules.catRideDragon.defaultWorkspaceMode, 'worktree');
    const policy = await rpc('policy.getEffective', { workspaceRoot });
    for (const key of ['defaultWorkspaceMode', 'syncBlueprint']) {
      const item = policy.entries.find(e => e.key === 'catRideDragon.' + key);
      assert.equal(item?.value, config[key], key);
      assert.equal(item.source, 'global');
    }
    const view = await rpc(method, summary);
    assert.equal(view.summary.switches.moduleEnabled, true);
    assert.ok(!JSON.stringify(view).includes(marker));
    const result = await rpc('panel.exportDiagnostics');
    const disk = readFileSync(result.filePath, 'utf8');
    assert.deepEqual(JSON.parse(disk), result.diagnostics);
    for (const value of [marker, 'fixture-run-', 'workspace-a', '短名称', 'catdragon rollback', 'plugin-data']) {
      assert.ok(!disk.includes(value), 'forbidden diagnostic content');
    }
    const diag = result.diagnostics.modules.catRideDragon;
    assert.deepEqual(diag.runs, {
      complete: true, total: 5, pending: 2, running: 1, cleanupPending: 2,
      byState: { FAILED: 2, APPROVED: 1, RUNNING: 1, ESCALATED: 1 },
      byMode: { worktree: 2, 'in-place': 1, 'patch-only': 1, other: 1 },
      errors: { process_failed: 1, worktree_cleanup_failed: 1, other: 1 },
    });
    assert.equal(result.diagnostics.settingsSummary.modules.catRideDragon.extraDenyReadGlobsCount, 1);
    assert.equal(result.diagnostics.sidecar.dataDir, '<LOCAL_PATH>');
    assert.ok(!Object.hasOwn(result.diagnostics.recentEvents.find(e => e.rule === 'dragon_pending_guard'), 'target'));
    const reset = await rpc('panel.resetSettings');
    assert.equal(reset.settings.modules.catRideDragon.syncBlueprint, false);
    const restored = await rpc('panel.importSettings', { confirmOverwrite: true, settings: saved.settings });
    assert.equal(restored.settings.modules.catRideDragon.defaultWorkspaceMode, 'worktree');
    assert.equal(restored.settings.modules.catRideDragon.syncBlueprint, true);
    assert.deepEqual(snapshot([f.indexFile, file]), before);
    writeFileSync(f.indexFile, '{');
    const partial = await rpc('panel.exportDiagnostics');
    assert.equal(partial.diagnostics.modules.catRideDragon.runs.complete, false);
    assert.equal(partial.diagnostics.modules.catRideDragon.runs.total, 1);
    assert.ok(!readFileSync(partial.filePath, 'utf8').includes(marker));
  });
});

test('G4 cache: concurrent readers share a scan, index replacement and state-only edits invalidate results', async t => {
  const f = panelFixture(t);
  f.index([f.row(0)]);
  const read = createDragonRunReader(f.runs);
  const [one, two] = await Promise.all([read(), read()]);
  assert.equal(one, two);
  assert.equal(one.entries[0].state, 'IN_REVIEW');
  const [old, forced, coalesced] = await Promise.all([read(), read(true), read(true)]);
  assert.notEqual(old, forced);
  assert.equal(coalesced, forced);
  f.index([f.row(0, { state: 'FAILED' })]);
  assert.equal((await read()).entries[0].state, 'FAILED');
  rmSync(f.indexFile);
  f.state(f.row(0, { state: 'APPROVED' }));
  const scanned = await read();
  assert.equal(scanned.entries[0].state, 'APPROVED');
  f.state(f.row(0, { state: 'APPLIED' }));
  assert.equal((await read(true)).entries[0].state, 'APPLIED');
  f.state(f.row(0, { state: 'ROLLED_BACK' }));
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.equal((await read()).entries[0].state, 'ROLLED_BACK');
});
