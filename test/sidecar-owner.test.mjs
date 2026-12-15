import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { startSidecar } from '../src/sidecar/main.mjs';
import { listLiveRuntimeRecords, requestSidecar } from '../src/core/sidecar-client.mjs';

function isolate(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-bridge-owner-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, registerSignals: false, disablePricingSync: true, disableSessionSearch: true,
    disableQuotaSampler: true, disableCacheMonitor: true, disableContextLedger: true,
    disableEvolution: true, disableReminderEngine: true,
    cdpBridgeOptions: { portFile: join(dataDir, 'no-port'), maybeActivateCdpFn: async () => ({ action: 'skipped' }) } };
}

test('同目录并发只启动一组服务，其他目录互不影响；正常关闭后可再次取得所有权', async t => {
  const a = isolate(t), b = isolate(t);
  const handles = await Promise.all([startSidecar(a), startSidecar(a), startSidecar(b)]);
  try {
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
    assert.equal(listLiveRuntimeRecords(b.dataDir).length, 1);
    assert.equal(handles.filter(h => h.standby).length, 1);
    const owner = handles.find(h => !h.standby);
    assert.equal((await requestSidecar('/health', a)).ok, true);
    await owner.shutdown();
    const next = await startSidecar(a);
    handles.push(next);
    assert.ok(next.runtimeFile);
    await owner.shutdown();
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
  } finally { await Promise.all(handles.map(h => h.shutdown())); }
});

test('已有正式进程登记时不得另开采集链，损坏记录不当作可接管凭据', async t => {
  const a = isolate(t);
  const dir = join(a.dataDir, 'runtime');
  mkdirSync(dir);
  writeFileSync(join(dir, 'old.json'), JSON.stringify({ id: 'tiangong-bridge', pid: process.pid, port: 5102,
    token: '0'.repeat(48), startedAt: Date.now(), version: '0.27.0' }));
  const second = await startSidecar(a);
  try {
    assert.equal(second.standby, true);
    assert.equal(second.evolutionMaintainer, undefined);
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
  } finally { await second.shutdown(); }
});

test('真实子进程：旧宿主退出后待命进程接管，只有一个健康控制面', { timeout: 30000 }, async t => {
  const { dataDir } = isolate(t);
  const children = [];
  const env = { ...process.env, HOME: dataDir, USERPROFILE: dataDir, LOCALAPPDATA: dataDir, APPDATA: dataDir,
    TIANGONG_HOME: join(dataDir, 'home'), PLUGIN_DATA: dataDir, ANTIGRAVITY_APP_DATA_DIR: join(dataDir, 'app'),
    ANTIGRAVITY_CDP_PORT_FILE: join(dataDir, 'no-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '0' };
  for (const key of ['PRICING_SYNC','SESSION_SEARCH','QUOTA_SAMPLER','CACHE_MONITOR','CONTEXT_LEDGER','EVOLUTION','REMINDER_ENGINE','PRODUCT_MIGRATION','BG_UPDATER']) env['TIANGONG_DISABLE_' + key] = '1';
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const start = () => {
    const child = spawn(process.execPath, ['src/sidecar/main.mjs'], { env, windowsHide: true, stdio: ['ignore','ignore','pipe'] });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (chunk.includes('待命')) child.waiting = true; });
    children.push(child);
    return child;
  };
  const until = async fn => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) { if (await fn()) return; await delay(80); }
    assert.fail('未在期限内观察到控制面切换');
  };
  const ready = async pid => listLiveRuntimeRecords(dataDir).length === 1 &&
    (await requestSidecar('/health', { dataDir, timeoutMs: 500 })).data?.pid === pid;
  const terminate = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  };
  try {
    const owner = start();
    await until(() => ready(owner.pid));
    const standby = start();
    await until(() => listLiveRuntimeRecords(dataDir).length > 1 || standby.exitCode !== null ||
      standby.waiting);
    assert.equal(await ready(owner.pid), true);
    await terminate(owner);
    await until(() => ready(standby.pid));
  } finally { await Promise.all(children.map(terminate)); }
});
