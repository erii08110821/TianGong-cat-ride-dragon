/** 校准的单字段撤销、并发审批、设置锁和进程退出恢复。 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readEvents } from '../src/core/events.mjs';
import {
  approveSettingCalibration, listSettingCalibrations, undoSettingCalibration, validateSettingCalibration
} from '../src/core/evolution-calibration.mjs';
import {
  acquireExclusiveLock, createInboxProposal, decideInboxProposal, listInboxProposals, readEvolutionMeta, releaseExclusiveLock
} from '../src/core/evolution-store.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';

const now = Date.parse('2026-12-14T01:00:00Z');
const review = 'dailyReview.minSubstantiveFiles';
const craft = 'uiCraft.autoInjectEnabled';
const intentKey = 'setting_calibration_intent';

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-calibration-recovery-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, 'settings.json');
  const propose = (path = review, currentValue = 3, suggestedValue = 5) => {
    const entry = createInboxProposal({
      title: '建议校准 ' + path, targetKind: 'tiangong_calibration',
      draftPayload: { settingPath: path, currentValue, suggestedValue, reason: '根据使用记录调整' }
    }, { dataDir, now });
    assert.ok(entry.id);
    return entry.id;
  };
  const approve = proposalId => approveSettingCalibration({ dataDir, now, proposalId });
  const undo = id => undoSettingCalibration({ dataDir, now: now + 100, id });
  const list = () => listSettingCalibrations({ dataDir });
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  return { dataDir, file, propose, approve, undo, list, read };
}

test('三条真实路径校验严格，纯校验不泄露口令原文，额外字段拒收', () => {
  const secret = 'SynthCd6c8234!';
  const offer = { settingPath: craft, currentValue: true, suggestedValue: false, reason: 'a'.repeat(370) + ' --password ' + secret };
  const checked = validateSettingCalibration(offer);
  assert.ok(checked.ok && !checked.value.reason.includes(secret));
  for (const value of [null, [], {}, { ...offer, other: 123 }, { ...offer, settingPath: 'modules.quotaGuard.' + craft },
    { ...offer, suggestedValue: 'false' }, { ...offer, currentValue: 1 }, { ...offer, expiresMs: -1 },
    { ...offer, suggestionType: 'narrow_trigger_or_add_exclusions' }]) {
    assert.equal(validateSettingCalibration(value).ok, false);
  }
  assert.equal(validateSettingCalibration({ ...offer, settingPath: review, currentValue: 1, suggestedValue: 50 }).ok, true);
  assert.equal(validateSettingCalibration({ ...offer, settingPath: 'sculta3d.autoInjectEnabled' }).ok, true);
});

test('历史可见，仅撤销批准值，保留后来修改过的配置和不同路径校准', t => {
  const { dataDir, file, propose, approve, undo, list, read } = setup(t);
  const orig = { modules: { quotaGuard: { uiCraft: { staticAuditEnabled: false } } }, future: { name: '初始' } };
  writeFileSync(file, JSON.stringify(orig));
  const first = approve(propose(craft, true, false));
  const second = approve(propose());
  assert.deepEqual(list(), [
    { id: second.id, settingPath: review, before: 3, after: 5, ts: now, undoneMs: null },
    { id: first.id, settingPath: craft, before: true, after: false, ts: now, undoneMs: null }
  ]);
  const edited = read();
  edited.future.name = '手动调整';
  edited.modules.quotaGuard.uiCraft.enabled = false;
  writeFileSync(file, JSON.stringify(edited));
  assert.equal(undo(first.id).ok, true);
  const cfg = read();
  assert.equal(cfg.future.name, '手动调整');
  assert.deepEqual(cfg.modules.quotaGuard.uiCraft, { enabled: false, staticAuditEnabled: false });
  assert.equal(cfg.modules.quotaGuard.dailyReview.minSubstantiveFiles, 5);
  assert.equal(undo(first.id).ok, false);
  assert.equal(list()[1].undoneMs, now + 100);
  assert.equal(undo(second.id).ok, true);
  assert.equal(read().modules.quotaGuard.dailyReview, undefined);
  assert.equal(loadSettings({ dataDir }).modules.quotaGuard.uiCraft.autoInjectEnabled, true);
  assert.equal(readEvents({ dataDir, rule: 'calibration_applied' }).length, 2);
  assert.equal(readEvents({ dataDir, rule: 'calibration_undone' }).length, 2);
});

test('当前值碰巧相同也只能逆序撤销，手动改动同一字段后不得覆盖', t => {
  const { dataDir, file, propose, approve, undo } = setup(t);
  const first = approve(propose());
  const second = approve(propose(review, 5, 8));
  const third = approve(propose(review, 8, 5));
  assert.equal(undo(first.id).reason, 'newer_revision');
  assert.equal(undo(third.id).ok, true);
  assert.equal(undo(second.id).ok, true);
  saveSettings({ modules: { quotaGuard: { dailyReview: { minSubstantiveFiles: 30 } } } }, { dataDir });
  const newer = readFileSync(file);
  assert.equal(undo(first.id).reason, 'setting_changed');
  assert.deepEqual(readFileSync(file), newer);
});

test('正常配置保存与审批共用设置锁，CLI 独占期间审批和撤销均跳过', t => {
  const { dataDir, file, propose, approve, undo, list } = setup(t);
  const id = propose();
  const first = acquireExclusiveLock({ dataDir, now });
  assert.ok(first.acquired);
  try { assert.equal(approve(id).reason, 'exclusive_lock'); } finally { releaseExclusiveLock(first); }
  assert.equal(existsSync(file), false);
  const applied = approve(id);
  const second = acquireExclusiveLock({ dataDir, now });
  assert.ok(second.acquired);
  try { assert.equal(undo(applied.id).reason, 'exclusive_lock'); } finally { releaseExclusiveLock(second); }
  assert.equal(list()[0].undoneMs, null);
  saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: false } } } }, { dataDir });
  assert.equal(undo(applied.id).ok, true);
  assert.equal(loadSettings({ dataDir }).modules.quotaGuard.uiCraft.enabled, false);
});

// 调用实际模块、文件与数据库。只在目标原子替换前后故障注入，退出不执行 JS finally。
const child = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const [moduleUrl, mode, json] = process.argv.slice(1);
  const opts = JSON.parse(json);
  const rename = fs.renameSync;
  const write = fs.writeFileSync;
  fs.renameSync = function (source, dest) {
    if (dest.endsWith('settings.json')) {
      if (mode === 'before') process.exit(73);
      if (mode === 'after') {
        rename(source, dest);
        process.exit(74);
      }
    }
    return rename(source, dest);
  };
  syncBuiltinESMExports();
  if (mode === 'edit') {
    const { spyFsPaths } = await import(${JSON.stringify(new URL('./helpers/fs-spy.mjs', import.meta.url).href)});
    spyFsPaths([], { afterWriteFileSync(dest) {
      if (dest.startsWith(opts.file + '.') && dest.endsWith('.tmp')) write(opts.file, '{"edited":true}');
    } });
  }
  const api = await import(moduleUrl);
  const result = opts.id ? api.undoSettingCalibration(opts) : api.approveSettingCalibration(opts);
  process.exit(result.ok ? 0 : 1);
`;
function args(mode, opts) {
  return ['--input-type=module', '-e', child, new URL('../src/core/evolution-calibration.mjs', import.meta.url).href,
    mode, JSON.stringify({ now, ...opts })];
}
function interrupt(mode, opts, expected) {
  const res = spawnSync(process.execPath, args(mode, opts), { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(res.status, expected, res.stderr);
}

test('原子替换前用户手改设置，放弃审批并保留新内容', t => {
  const { dataDir, file, propose, read, list } = setup(t);
  interrupt('edit', { dataDir, file, proposalId: propose() }, 1);
  assert.deepEqual(read(), { edited: true });
  assert.equal(listInboxProposals({ dataDir })[0].status, 'pending');
  assert.deepEqual(list(), []);
  assert.ok(!readEvolutionMeta(intentKey, { dataDir }));
});

test('替换前崩溃，恢复不会自动应用，仍可明确驳回', t => {
  const { dataDir, file, propose, list } = setup(t);
  const proposalId = propose();
  interrupt('before', { dataDir, proposalId }, 73);
  assert.ok(readEvolutionMeta(intentKey, { dataDir }));
  assert.deepEqual(list(), []);
  assert.ok(!readEvolutionMeta(intentKey, { dataDir }));
  assert.equal(existsSync(file), false);
  assert.equal(decideInboxProposal(proposalId, 'rejected', { dataDir, now }).updated, 1);
});

test('批准与撤销分别在改名后、事务提交前崩溃，重入只补记一次，不能并发驳回', t => {
  const { dataDir, file, propose, list } = setup(t);
  const proposalId = propose();
  interrupt('after', { dataDir, proposalId }, 74);
  const after = readFileSync(file);
  assert.equal(decideInboxProposal(proposalId, 'rejected', { dataDir, now }).updated, 0);
  const [r] = list();
  assert.equal(r.after, 5);
  assert.equal(list().length, 1);
  assert.equal(listInboxProposals({ dataDir })[0].status, 'approved');
  assert.deepEqual(readFileSync(file), after);
  interrupt('after', { dataDir, id: r.id, now: now + 100 }, 74);
  assert.equal(list()[0].undoneMs, now + 100);
  assert.equal(loadSettings({ dataDir }).modules.quotaGuard.dailyReview.minSubstantiveFiles, 3);
  assert.equal(readEvents({ dataDir, rule: 'calibration_applied' }).length, 1);
  assert.equal(readEvents({ dataDir, rule: 'calibration_undone' }).length, 1);
});

test('中断后直接重试相同审批或撤销，返回已核实的结果，保留原时间', t => {
  const { dataDir, propose, approve, undo, list } = setup(t);
  const proposalId = propose();
  interrupt('after', { dataDir, proposalId }, 74);
  const applied = approve(proposalId);
  assert.ok(applied.ok && applied.skipped && applied.revisionId);
  interrupt('after', { dataDir, id: applied.id, now: now + 50 }, 74);
  const undone = undo(applied.id);
  assert.ok(undone.ok && undone.skipped);
  assert.equal(list()[0].undoneMs, now + 50);
});

test('中断后出现第三种设置内容时保留现场和待核记录，绝不放任重试覆盖', t => {
  const { dataDir, file, propose, approve, list } = setup(t);
  const proposalId = propose();
  interrupt('after', { dataDir, proposalId }, 74);
  const after = readFileSync(file);
  writeFileSync(file, '{"manual":true}');
  assert.equal(approve(proposalId).reason, 'recovery_conflict');
  assert.equal(readFileSync(file, 'utf8'), '{"manual":true}');
  assert.deepEqual(list(), []);
  assert.ok(readEvolutionMeta(intentKey, { dataDir }));
  writeFileSync(file, after);
  assert.equal(list().length, 1);
  assert.equal(readEvolutionMeta(intentKey, { dataDir }), '');
});

test('跨进程同时批准同一提案，只能落地一次', async t => {
  const { dataDir, propose, list } = setup(t);
  const proposalId = propose();
  const codes = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, args('approve', { dataDir, proposalId }), { windowsHide: true, timeout: 20000 });
    proc.on('error', reject);
    proc.on('exit', resolve);
  })));
  assert.deepEqual(codes.sort(), [0, 1]);
  assert.equal(list().length, 1);
  assert.equal(readEvents({ dataDir, rule: 'calibration_applied' }).length, 1);
});
