import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { applyBundleToPluginDir, collectReleaseBundle, DEPLOY_FILES } from '../src/core/release-package.mjs';
import { files, goal } from './helpers/swarm-ledger-fixture.mjs';

// 只在临时根部署完整产物。这里验证真实 CLI/Hook 进程和跨进程状态共享，不模拟成员通过验收。
test('候选整包：跨进程绑定、并行预占、失败保护与暂停恢复', { timeout: 30000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-pack-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const plugin = join(home, '.gemini/config/plugins/tiangong');
  const app = join(home, '.gemini/antigravity');
  const ws = join(dir, 'settlement');
  const data = join(app, 'plugin_data/tiangong');
  const cid = 'pack-flow';
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:path|pathext|windir|systemroot|comspec|programfiles)$/i.test(key))),
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TEMP: dir, TMP: dir,
    PLUGIN_DATA: data, PLUGIN_ROOT: plugin, TIANGONG_HOME: join(home, '.tiangong'),
    ANTIGRAVITY_APP_DATA_DIR: app, ANTIGRAVITY_CONVERSATION_ID: cid, ANTIGRAVITY_CDP_PORT_FILE: join(dir, 'no-port'),
    TIANGONG_DISABLE_BG_UPDATER: '1', TIANGONG_SIDECAR_NO_AUTOSTART: '1' };
  mkdirSync(data, { recursive: true });
  mkdirSync(ws);
  const bundle = collectReleaseBundle(process.cwd());
  applyBundleToPluginDir(bundle, plugin);
  for (const name of DEPLOY_FILES) assert.ok(readFileSync(join(plugin, name)).equals(readFileSync(name)), name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(ws, path, '..'), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  execFileSync('git', ['init', '-q', ws], { env, windowsHide: true });
  const invoke = (argv, input, expected = 0) => {
    const r = spawnSync(process.execPath, argv, { input, cwd: ws, env, windowsHide: true, encoding: 'utf8', timeout: 6000 });
    if (expected === 0) assert.equal(r.status, 0, r.stderr + r.stdout.slice(0, 300));
    else assert.ok(r.status > 0, '无证据不得放行');
    return JSON.parse(r.stdout);
  };
  const hook = (event, toolCall) => invoke(['--input-type=module', '-e',
    `import {pathToFileURL} from 'node:url'; await (await import(pathToFileURL(process.env.PLUGIN_ROOT + '/dist/hook-dispatch.mjs'))).runCli('${event}')`],
    JSON.stringify({ hookEventName: event, workspacePaths: [ws], conversationId: cid, rootConversationId: cid, lastUserInput: goal, toolCall }));
  const cli = (args, status = 0) => invoke([join(plugin, 'dist/blueprint-cli.mjs'), ...args, '--workspace', ws], undefined, status);
  const task = name => ({ name: 'swarm', args: { action: 'add', name, brief: '按规格实现', model: 'gemini-4-hydrogen-xhigh' } });
  const slice = name => ({ id: name, owner: name, tier: 'L2', verifyCmd: 'node check.mjs', writeScopes: ['src/' + name + '.mjs'] });
  const input = join(dir, 'input.json');
  writeFileSync(input, JSON.stringify({ goal, orchestration: 'swarm', routingReason: '契约独立',
    phases: [{ id: 'monthly', stages: { freeze: { sharedFiles: ['README.md'] },
      build: { waves: [{ id: 'first', slices: [slice('payout'), slice('balance')] }] },
      review: { invariants: ['金额守恒'] }, verify: { entryPoints: ['check.mjs'] }, land: { regressionCmd: 'node check.mjs' }
    } }] }));
  assert.equal(hook('PreToolUse', task('balance')).decision, 'deny');
  assert.equal(cli(['init', '--file', input]).status, 'ready');
  assert.equal(hook('PreToolUse', task('balance')).decision, 'deny');
  assert.ok(cli(['advance', '--stage', 'freeze']).ok);
  const hint = JSON.stringify(hook('PreInvocation'));
  assert.match(hint, /balance/);
  const dispatch = hook('PreToolUse', task('balance'));
  assert.equal(dispatch.decision, 'allow');
  assert.match(dispatch.overwrite.brief, /src\/balance\.mjs/);
  assert.doesNotMatch(dispatch.overwrite.brief, /payout\.mjs/);
  assert.equal(hook('PreToolUse', task('balance')).decision, 'deny');
  assert.ok(cli(['pause']).ok);
  assert.equal(hook('PreToolUse', task('payout')).decision, 'deny');
  assert.ok(cli(['resume']).ok);
  assert.equal(hook('PreToolUse', task('payout')).decision, 'allow');
  assert.equal(cli(['advance', '--stage', 'land'], 1).ok, false);
  assert.equal(cli(['close'], 1).ok, false);
  assert.equal(hook('PreToolUse', { name: 'run_command', args: { CommandLine: 'git commit -m test' } }).decision, 'deny');
});
