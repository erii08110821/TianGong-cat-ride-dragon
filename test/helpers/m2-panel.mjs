import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSettings } from '../../src/core/settings.mjs';

export function panelFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-G4 中文 '));
  const dataDir = join(root, 'plugin-data');
  const runs = join(dataDir, 'dragon-runs');
  const indexFile = join(runs, 'index.json');
  const now = Date.now();
  function row(i, patch = {}) {
    return {
      wsHash: 'workspace-a', runId: 'fixture-run-' + i, workspaceName: '示例' + i,
      state: 'IN_REVIEW', workspaceMode: 'worktree', durationMs: 1250, currentRound: 2, maxRounds: 4,
      changedFileCount: 3, updatedAt: new Date(now - i * 1000).toISOString(), ...patch,
    };
  }
  function index(rows) {
    mkdirSync(runs, { recursive: true });
    writeFileSync(indexFile, JSON.stringify({ schemaVersion: 1, runs: rows }));
  }
  function state(item) {
    const folder = join(runs, item.wsHash, item.runId);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'state.json');
    writeFileSync(path, JSON.stringify(item));
    return path;
  }
  const settings = saveSettings({
    enabled: true, autoUpdate: { enabled: false }, modules: {
      devServers: { autoEnableCdp: false },
      catRideDragon: { enabled: false, syncBlueprint: false, stopGuardEnabled: true },
    },
  }, { dataDir });
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    assert.ok(!existsSync(root));
    t.diagnostic('G4 fixture removed');
  });
  return { root, dataDir, settings, runs, indexFile, row, index, state, now };
}

// Only use the ephemeral loopback endpoint created by this test. No desktop
// connection, real host profile, discovery, external adapter or background jobs.
export async function withPanelSidecar(f, callback) {
  const { startSidecar } = await import('../../src/sidecar/main.mjs');
  const { root, dataDir } = f;
  const appDataDir = join(root, 'app');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  mkdirSync(appDataDir);
  const handle = await startSidecar({
    dataDir, appDataDir, claudeConfigDir: join(root, 'mock-host'), pluginRoot: join(root, 'plugin'),
    workspaceRoots: [workspace], registerSignals: false, exitProcess: false,
    disablePricingSync: true, disableQuotaSampler: true, disableCacheMonitor: true, disableContextLedger: true,
    disableEvolution: true, disableReminderEngine: true, disableSessionSearch: true,
    cdpBridgeOptions: {
      portFile: join(root, 'none.port'), pollIntervalMs: 60_000, skipHubProbe: true,
      maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }),
    },
  });
  async function rpc(method, params = {}) {
    const result = await fetch('http://127.0.0.1:' + handle.port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + handle.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(result.status, 200, method);
    const data = await result.text();
    assert.ok(Buffer.byteLength(data) <= 8 * 1024 * 1024);
    const response = JSON.parse(data);
    assert.equal(response.ok, true, method);
    return response.result;
  }
  try { await callback(rpc, workspace); }
  finally { await handle.shutdown('test-done'); }
}
