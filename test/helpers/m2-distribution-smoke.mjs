// Fed on stdin to a fresh Node process rooted in an extracted plugin.
// Imports must resolve from the package itself. No repository or user config.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const pluginRoot = process.cwd();
const home = process.env.HOME;
const dataDir = process.env.PLUGIN_DATA;
// macOS commonly aliases the temporary root through /var -> /private/var.
assert.equal(realpathSync(pluginRoot), realpathSync(process.env.PLUGIN_ROOT));
const require = createRequire(join(pluginRoot, 'dist/sidecar.mjs'));
assert.ok(require.resolve.paths('esbuild').every(path => !existsSync(path)));
assert.ok(!existsSync('src'));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
assert.equal(read('plugin.json').name, 'tiangong');
assert.ok(read('mcp_config.json').mcpServers.tiangong.args[0].endsWith('/dist/mcp-server.mjs'));
assert.match(read('hooks.json').tiangong.PreToolUse[0].hooks[0].command, /hook-dispatch\.mjs/);
const sidecar = read('sidecars/native-bridge/sidecar.json');
assert.equal(sidecar.command, 'node');
assert.deepEqual(sidecar.args, ['main.mjs']);
const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
mkdirSync(appDataDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
  autoUpdate: { enabled: false },
  modules: { devServers: { autoEnableCdp: false }, catRideDragon: { enabled: true } },
}));
await import('./sidecars/native-bridge/main.mjs');
const { startSidecar } = await import('./dist/sidecar.mjs');
const handle = await startSidecar({
  dataDir, appDataDir, pluginRoot, claudeConfigDir: join(home, 'mock-host'), workspaceRoots: [],
  registerSignals: false, exitProcess: false,
  disablePricingSync: true, disableQuotaSampler: true, disableCacheMonitor: true, disableContextLedger: true,
  disableEvolution: true, disableReminderEngine: true, disableSessionSearch: true,
  cdpBridgeOptions: {
    portFile: process.env.ANTIGRAVITY_CDP_PORT_FILE, pollIntervalMs: 60_000, skipHubProbe: true,
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }),
  },
});
const url = 'http://127.0.0.1:' + handle.port + '/rpc';
try {
  assert.ok(handle.port > 0 && handle.token);
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + handle.token, 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ method: 'panel.catRideDragonRuns', params: { summaryOnly: true } }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const { ok, result } = await response.json();
  assert.ok(ok && result.ok && result.summary.complete && result.summary.switches.moduleEnabled);
  assert.equal(result.summary.total, 0);
  assert.deepEqual(result.runs, []);
} finally {
  await handle.shutdown('distribution-test');
}
await assert.rejects(fetch(url, { signal: AbortSignal.timeout(5000) }), err => err.cause?.code === 'ECONNREFUSED');
console.log('sidecar: rpc and shutdown verified');
