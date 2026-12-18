import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  antigravityUserDataDir,
  devToolsPortFile,
  isRemoteSshEnvironment,
  isWslEnvironment,
  powertoolsRelaunchStatePath
} from '../src/sidecar/paths.mjs';
import {
  configureLaunchers,
  getLauncherStatus,
  inspectWindowsShortcutBytes,
  manualLaunchCommand,
  maybeActivateCdpOnMissingPort,
  recordDebugPortReady,
  resolveMacOsAppBundle,
  restoreLaunchers,
  scheduleRelaunchWithDebugPort,
  shouldYieldToPowertools,
  verifyRelaunchStarted
} from '../src/sidecar/cdp-launcher.mjs';
import {
  defaultCloseAntigravityPids,
  isWslWindowsTarget,
  runRelaunchJob,
  validateRelaunchJob
} from '../src/sidecar/relaunch-worker.mjs';

function makeFakeLnkBuffer({ asciiParts = [], utf16EvenParts = [], utf16OddParts = [] } = {}) {
  const chunks = [Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])];
  for (const s of asciiParts) {
    chunks.push(Buffer.from(s, 'latin1'));
    chunks.push(Buffer.from([0x00]));
  }
  for (const s of utf16EvenParts) {
    if (Buffer.concat(chunks).length % 2 !== 0) {
      chunks.push(Buffer.from([0x00]));
    }
    chunks.push(Buffer.from(s, 'utf16le'));
    chunks.push(Buffer.from([0x00, 0x00]));
  }
  for (const s of utf16OddParts) {
    if (Buffer.concat(chunks).length % 2 === 0) {
      chunks.push(Buffer.from([0x7f]));
    }
    chunks.push(Buffer.from(s, 'utf16le'));
    chunks.push(Buffer.from([0x00, 0x00]));
  }
  return Buffer.concat(chunks);
}

test('paths: 跨平台用户数据目录、WSL2 宿主探测、SSH 检测与端口文件路径解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-paths-'));
  try {
    assert.equal(isWslEnvironment({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), false);
    assert.equal(isWslEnvironment({ platform: 'linux', env: {} }), false);
    assert.equal(isWslEnvironment({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' } }), true);

    assert.equal(isRemoteSshEnvironment({ platform: 'linux', env: { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 50000' } }), true);
    assert.equal(isRemoteSshEnvironment({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, wsl: true }), false);

    assert.equal(
      antigravityUserDataDir({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }
      }),
      'C:\\Users\\demo\\AppData\\Roaming\\Antigravity'
    );
    assert.equal(
      antigravityUserDataDir({ platform: 'darwin', home: '/Users/demo', env: {} }),
      '/Users/demo/Library/Application Support/Antigravity'
    );
    assert.equal(
      antigravityUserDataDir({ platform: 'linux', home: '/home/demo', env: { XDG_CONFIG_HOME: '/home/demo/.xdg' } }),
      '/home/demo/.xdg/Antigravity'
    );
    assert.equal(
      antigravityUserDataDir({
        platform: 'linux',
        env: { ANTIGRAVITY_USER_DATA_DIR: '/custom/agy/data' }
      }),
      '/custom/agy/data'
    );

    const wslUsers = join(dir, 'mnt-c-Users');
    const hostAgyDir = join(wslUsers, 'alice', 'AppData', 'Roaming', 'Antigravity');
    mkdirSync(hostAgyDir, { recursive: true });
    writeFileSync(join(hostAgyDir, 'DevToolsActivePort'), '9222\n/devtools/browser/abc\n', 'utf8');
    assert.equal(
      antigravityUserDataDir({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        wsl: true,
        wslUsersRoot: wslUsers
      }),
      hostAgyDir
    );

    assert.equal(
      devToolsPortFile({ env: { ANTIGRAVITY_CDP_PORT_FILE: '/tmp/custom-port-file' } }),
      '/tmp/custom-port-file'
    );
    assert.equal(
      devToolsPortFile({ env: { AGY_BROWSER_ACTIVE_PORT_FILE: '/tmp/legacy-port-file' } }),
      '/tmp/legacy-port-file'
    );
    assert.equal(
      powertoolsRelaunchStatePath({ home: dir }),
      join(dir, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'relaunch-state.json')
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectWindowsShortcutBytes: 纯字节扫描识别 ASCII 与奇偶偏移 UTF-16LE 快捷方式', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-lnk-scan-'));
  try {
    const otherLnk = join(dir, 'OtherApp.lnk');
    writeFileSync(otherLnk, makeFakeLnkBuffer({ asciiParts: ['C:\\Tools\\code.exe', '--remote-debugging-port=0'] }));
    assert.deepEqual(inspectWindowsShortcutBytes(otherLnk), {
      isAntigravity: false,
      hasDebugFlag: true,
      hasDefaultDebugFlag: true
    });

    const asciiNoFlag = join(dir, 'AgyAscii.lnk');
    writeFileSync(asciiNoFlag, makeFakeLnkBuffer({ asciiParts: ['C:\\Programs\\Antigravity\\Antigravity.exe'] }));
    assert.deepEqual(inspectWindowsShortcutBytes(asciiNoFlag), {
      isAntigravity: true,
      hasDebugFlag: false,
      hasDefaultDebugFlag: false
    });

    const evenCustomPort = join(dir, 'AgyEvenCustom.lnk');
    writeFileSync(
      evenCustomPort,
      makeFakeLnkBuffer({ utf16EvenParts: ['C:\\Programs\\Antigravity\\Antigravity.exe', '--remote-debugging-port=9222'] })
    );
    assert.deepEqual(inspectWindowsShortcutBytes(evenCustomPort), {
      isAntigravity: true,
      hasDebugFlag: true,
      hasDefaultDebugFlag: false
    });

    const oddDefaultPort = join(dir, 'AgyOddDefault.lnk');
    writeFileSync(
      oddDefaultPort,
      makeFakeLnkBuffer({ utf16OddParts: ['C:\\Programs\\Antigravity\\ANTIGRAVITY.EXE', '--Remote-Debugging-Port=0'] })
    );
    assert.deepEqual(inspectWindowsShortcutBytes(oddDefaultPort), {
      isAntigravity: true,
      hasDebugFlag: true,
      hasDefaultDebugFlag: true
    });

    const zeroPrefixCustomPort = join(dir, 'AgyLeadingZero.lnk');
    writeFileSync(
      zeroPrefixCustomPort,
      makeFakeLnkBuffer({ utf16OddParts: ['Antigravity.exe', '--remote-debugging-port=09222'] })
    );
    assert.deepEqual(inspectWindowsShortcutBytes(zeroPrefixCustomPort), {
      isAntigravity: true,
      hasDebugFlag: true,
      hasDefaultDebugFlag: false
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shouldYieldToPowertools: 文件缺失/损坏不让权、120 秒内或同会话让权、过期放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-pt-yield-'));
  try {
    const now = 1795800000000;
    assert.deepEqual(shouldYieldToPowertools({ home: dir, now }), {
      yield: false,
      reason: 'no-powertools-state'
    });

    const stateFile = powertoolsRelaunchStatePath({ home: dir });
    mkdirSync(join(dir, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'), { recursive: true });

    writeFileSync(stateFile, '{corrupt json', 'utf8');
    assert.deepEqual(shouldYieldToPowertools({ home: dir, now }), {
      yield: false,
      reason: 'no-powertools-state'
    });

    // 30 秒前刚弹窗或自动重启：必须让权
    writeFileSync(stateFile, JSON.stringify({ lastPromptAt: now - 30_000 }), 'utf8');
    assert.equal(shouldYieldToPowertools({ home: dir, now }).yield, true);
    writeFileSync(stateFile, JSON.stringify({ lastAutoRelaunchAt: now - 45_000 }), 'utf8');
    assert.equal(shouldYieldToPowertools({ home: dir, now }).yield, true);

    // 10 分钟前的历史记录且不同会话：不让权
    writeFileSync(
      stateFile,
      JSON.stringify({
        lastPromptAt: now - 10 * 60_000,
        lastRelaunchAt: now - 10 * 60_000,
        lastAutoRelaunchAt: now - 10 * 60_000,
        lastPromptLsAddress: '127.0.0.1:41001'
      }),
      'utf8'
    );
    assert.equal(
      shouldYieldToPowertools({ home: dir, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41002' }, now }).yield,
      false
    );

    // 即使超过 120 秒，同一 ANTIGRAVITY_LS_ADDRESS 仍应让权防同会话重复弹窗
    assert.equal(
      shouldYieldToPowertools({ home: dir, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001' }, now }).yield,
      true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('configureLaunchers & restoreLaunchers: Linux .desktop 修补与无损还原往返、Windows COM 按需调用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-launchers-'));
  try {
    const dataDir = join(dir, 'data');
    const desktopDir = join(dir, 'local-apps');
    const sysDesktopDir = join(dir, 'sys-apps');
    mkdirSync(sysDesktopDir, { recursive: true });

    const sysDesktop = join(sysDesktopDir, 'antigravity.desktop');
    const originalDesktop = [
      '[Desktop Entry]',
      'Name=Antigravity',
      'Exec=/usr/share/antigravity/antigravity --unity-launch %F',
      'Type=Application',
      ''
    ].join('\n');
    writeFileSync(sysDesktop, originalDesktop, 'utf8');

    const cfg1 = configureLaunchers({
      platform: 'linux',
      wsl: false,
      dataDir,
      desktopDir,
      systemDesktopDirs: [sysDesktopDir]
    });
    const localDesktop = join(desktopDir, 'antigravity.desktop');
    assert.equal(cfg1.patchedCount, 1);
    assert.deepEqual(cfg1.updated, [localDesktop]);
    const patchedText = readFileSync(localDesktop, 'utf8');
    assert.match(patchedText, /^Exec=\/usr\/share\/antigravity\/antigravity --unity-launch --remote-debugging-port=0 %F$/m);

    // 重复调用应幂等不重复追加
    const cfg2 = configureLaunchers({
      platform: 'linux',
      wsl: false,
      dataDir,
      desktopDir,
      systemDesktopDirs: [sysDesktopDir]
    });
    assert.equal(cfg2.patchedCount, 0);

    // 还原应删除从系统复制的临时副本；再测试原有本地文件修改后无损还原
    const rst1 = restoreLaunchers({ platform: 'linux', wsl: false, dataDir });
    assert.deepEqual(rst1.restored, [localDesktop]);
    assert.equal(existsSync(localDesktop), false);

    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(localDesktop, originalDesktop, 'utf8');
    const cfg3 = configureLaunchers({
      platform: 'linux',
      wsl: false,
      dataDir,
      desktopDir,
      systemDesktopDirs: [sysDesktopDir]
    });
    assert.equal(cfg3.patchedCount, 1);
    restoreLaunchers({ platform: 'linux', wsl: false, dataDir });
    assert.equal(readFileSync(localDesktop, 'utf8'), originalDesktop);

    // Windows 快捷方式：预扫仅把缺失调试标志的 Antigravity .lnk 交给 mock psRunner
    const winDir = join(dir, 'win-lnk');
    mkdirSync(winDir, { recursive: true });
    const needPatchLnk = join(winDir, 'Antigravity.lnk');
    const alreadyPatchedLnk = join(winDir, 'Antigravity Debug.lnk');
    const unrelatedLnk = join(winDir, 'Other.lnk');
    writeFileSync(needPatchLnk, makeFakeLnkBuffer({ asciiParts: ['C:\\Programs\\Antigravity\\Antigravity.exe'] }));
    writeFileSync(
      alreadyPatchedLnk,
      makeFakeLnkBuffer({ utf16EvenParts: ['C:\\Programs\\Antigravity\\Antigravity.exe', '--remote-debugging-port=0'] })
    );
    writeFileSync(unrelatedLnk, makeFakeLnkBuffer({ asciiParts: ['C:\\Tools\\notepad.exe'] }));

    const psCalls = [];
    const winCfg = configureLaunchers({
      platform: 'win32',
      dataDir,
      shortcutDirs: [winDir],
      psRunner: (_script, envVars) => {
        const targets = JSON.parse(envVars.TG_LNK_TARGETS_JSON);
        psCalls.push(targets);
        return {
          status: 0,
          stdout: JSON.stringify(targets.map((p) => ({ path: p, oldArgs: '', updated: true })))
        };
      }
    });
    assert.equal(psCalls.length, 1);
    assert.deepEqual(psCalls[0], [needPatchLnk]);
    assert.equal(winCfg.patchedCount, 1);
    assert.deepEqual(winCfg.updated, [needPatchLnk]);

    const restoreCalls = [];
    const winRst = restoreLaunchers({
      platform: 'win32',
      dataDir,
      psRunner: (_script, envVars) => {
        const items = JSON.parse(envVars.TG_LNK_RESTORE_JSON);
        restoreCalls.push(items);
        return {
          status: 0,
          stdout: JSON.stringify(items.map((it) => ({ path: it.path, restored: true })))
        };
      }
    });
    assert.equal(restoreCalls.length, 1);
    assert.equal(restoreCalls[0][0].path, needPatchLnk);
    assert.deepEqual(winRst.restored, [needPatchLnk]);

    assert.match(manualLaunchCommand({ platform: 'win32', appPath: 'C:\\Apps\\Antigravity.exe' }), /--remote-debugging-port=0/);
    assert.match(manualLaunchCommand({ platform: 'darwin' }), /--args --remote-debugging-port=0/);
    assert.match(manualLaunchCommand({ platform: 'linux', wsl: false }), /--remote-debugging-port=0/);
    assert.equal(
      resolveMacOsAppBundle('/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper'),
      '/Applications/Antigravity.app'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const nativeLauncherCase = process.platform === 'win32'
  ? 'Windows PowerShell 5.1 多快捷方式真实 COM 修补与无损还原回归'
  : '原生无快捷方式环境保持原状且不调用 Windows COM';
test('configureLaunchers & restoreLaunchers: ' + nativeLauncherCase, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-win-lnk-real-'));
  try {
    const lnkDir = join(dir, 'shortcuts');
    const dataDir = join(dir, 'data');
    if (process.platform !== 'win32') {
      const options = { dataDir, home: dir, desktopDir: lnkDir, systemDesktopDirs: [],
        wsl: false, psRunner: () => assert.fail('Unexpected PowerShell') };
      assert.deepEqual(configureLaunchers(options), { updated: [], patchedCount: 0 });
      assert.deepEqual(restoreLaunchers(options), { restored: [] });
      assert.ok(!existsSync(lnkDir));
      return;
    }
    mkdirSync(lnkDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const fakeExe = join(dir, 'Antigravity.exe');
    writeFileSync(fakeExe, 'placeholder', 'utf8');
    const lnkPlain = join(lnkDir, 'Antigravity.lnk');
    const lnkCustom = join(lnkDir, 'Antigravity Custom.lnk');
    const lnkExisting = join(lnkDir, 'Antigravity Existing.lnk');

    const createCmd = [
      '$ws = New-Object -ComObject WScript.Shell',
      '$items = $env:TG_TEST_LNK_SPEC | ConvertFrom-Json',
      'foreach ($it in $items) { $sc = $ws.CreateShortcut([string]$it.path); $sc.TargetPath = [string]$it.target; $sc.Arguments = [string]$it.args; $sc.Save() }'
    ].join('\n');
    const createRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', createCmd],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          TG_TEST_LNK_SPEC: JSON.stringify([
            { path: lnkPlain, target: fakeExe, args: '' },
            { path: lnkCustom, target: fakeExe, args: '--user-flag=1' },
            { path: lnkExisting, target: fakeExe, args: '--remote-debugging-port=9222' }
          ])
        }
      }
    );
    assert.equal(createRes.status, 0, `创建测试快捷方式失败：${createRes.stderr}`);

    const readShortcutArgs = (filePath) => {
      const r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          '$ws = New-Object -ComObject WScript.Shell; Write-Output ([string]$ws.CreateShortcut($env:TG_TEST_LNK_PATH).Arguments)'
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, TG_TEST_LNK_PATH: filePath }
        }
      );
      assert.equal(r.status, 0);
      return (r.stdout || '').trim();
    };

    // 多快捷方式真实修补：必须同时修补 plain 与 custom，并跳过已有调试参数的 existing
    const patch1 = configureLaunchers({ platform: 'win32', shortcutDirs: [lnkDir], dataDir });
    assert.equal(patch1.patchedCount, 2);
    assert.equal(readShortcutArgs(lnkPlain), '--remote-debugging-port=0');
    assert.equal(readShortcutArgs(lnkCustom), '--user-flag=1 --remote-debugging-port=0');
    assert.equal(readShortcutArgs(lnkExisting), '--remote-debugging-port=9222');

    // 二次调用幂等
    const patch2 = configureLaunchers({ platform: 'win32', shortcutDirs: [lnkDir], dataDir });
    assert.equal(patch2.patchedCount, 0);

    // 真实无损还原：精准恢复原始参数且不触碰 existing
    const rst = restoreLaunchers({ platform: 'win32', dataDir });
    assert.equal(rst.restored.length, 2);
    assert.equal(readShortcutArgs(lnkPlain), '');
    assert.equal(readShortcutArgs(lnkCustom), '--user-flag=1');
    assert.equal(readShortcutArgs(lnkExisting), '--remote-debugging-port=9222');
    assert.deepEqual(getLauncherStatus({ dataDir }).patchedLaunchers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relaunch-worker: validateRelaunchJob 安全拦截与 runRelaunchJob 完整模拟流', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-relaunch-worker-'));
  try {
    const now = 1795800000000;
    const validJob = {
      version: 1,
      nonce: '0123456789abcdef0123456789abcdef',
      createdAt: now - 5000,
      expiresAt: now + 55000,
      target: 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: ['--remote-debugging-port=0']
    };
    assert.equal(validateRelaunchJob(validJob, { now }).ok, true);
    assert.equal(
      validateRelaunchJob({ ...validJob, target: '/Applications/Antigravity.app', args: ['--remote-debugging-port=0', '--wsl-distro=Ubuntu-22.04'] }, { now }).ok,
      true
    );

    // 过期（>60s）
    assert.equal(
      validateRelaunchJob({ ...validJob, createdAt: now - 70_000, expiresAt: now - 10_000 }, { now }).ok,
      false
    );
    // 非白名单可执行文件 & Helper & 路径穿越
    assert.equal(validateRelaunchJob({ ...validJob, target: 'C:\\Windows\\System32\\cmd.exe' }, { now }).ok, false);
    assert.equal(
      validateRelaunchJob({ ...validJob, target: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app' }, { now }).ok,
      false
    );
    assert.equal(validateRelaunchJob({ ...validJob, target: 'C:\\safe\\..\\Antigravity.exe' }, { now }).ok, false);
    // 非法注入参数与空 nonce
    assert.equal(
      validateRelaunchJob({ ...validJob, args: ['--user-data-dir=/tmp/x; calc'] }, { now }).ok,
      false
    );
    assert.equal(
      validateRelaunchJob({ ...validJob, args: ['--wsl-distro=Ubuntu;rm -rf /'] }, { now }).ok,
      false
    );
    assert.equal(validateRelaunchJob({ ...validJob, nonce: '' }, { now }).ok, false);

    // runRelaunchJob mock 执行（不触碰真实进程）
    const jobPath = join(dir, 'relaunch-job.json');
    const ackPath = join(dir, 'relaunch-ack.json');
    writeFileSync(jobPath, JSON.stringify({ ...validJob, ackPath, pids: [54321] }), 'utf8');

    const closedPids = [];
    const spawned = [];
    const res = await runRelaunchJob(jobPath, {
      now,
      platform: 'win32',
      closePidsFn: async (pids) => { closedPids.push(...pids); },
      spawnFn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { unref() {} };
      }
    });
    assert.equal(res.ok, true);
    assert.deepEqual(closedPids, [54321]);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, validJob.target);
    assert.deepEqual(spawned[0].args, ['--remote-debugging-port=0']);
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.shell, false);
    assert.equal(existsSync(jobPath), false, '临时 job 文件执行后应被清理');
    const ack = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(ack.nonce, validJob.nonce);
    assert.equal(ack.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maybeActivateCdpOnMissingPort & verifyRelaunchStarted: 同会话去重、macOS 2 次熔断、就绪清零与 ACK 超时熔断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-activate-'));
  try {
    const baseNow = 1795800000000;

    // 1. Windows 同会话只提示一次；确认后调起 relaunchFn
    const winDataDir = join(dir, 'win-data');
    let promptCalls = 0;
    let relaunchCalls = 0;
    const w1 = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: winDataDir,
      home: dir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50001' },
      now: baseNow,
      configureFn: () => ({ updated: ['fake.lnk'], patchedCount: 1 }),
      promptFn: async () => {
        promptCalls += 1;
        return true;
      },
      relaunchFn: async () => {
        relaunchCalls += 1;
        return { scheduled: true, target: 'Antigravity.exe' };
      }
    });
    assert.equal(w1.action, 'prompted');
    assert.equal(w1.relaunch?.scheduled, true);
    assert.equal(promptCalls, 1);
    assert.equal(relaunchCalls, 1);

    // 同一 ANTIGRAVITY_LS_ADDRESS 再次触发必须去重跳过
    const w2 = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: winDataDir,
      home: dir,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50001' },
      now: baseNow + 10_000,
      configureFn: () => ({ updated: [], patchedCount: 0 }),
      promptFn: async () => {
        promptCalls += 1;
        return true;
      }
    });
    assert.equal(w2.action, 'cooldown');
    assert.equal(promptCalls, 1);

    // 首次全新安装默认无宽限期延迟，立即可用；显式传入正数 installGraceMs 时仍支持按需延迟
    const immediateDir = join(dir, 'immediate-data');
    const g0 = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: immediateDir,
      home: dir,
      env: {},
      now: baseNow,
      installedAt: baseNow - 10_000,
      configureFn: () => ({ updated: ['fake.lnk'], patchedCount: 1 }),
      promptFn: async () => true,
      relaunchFn: async () => ({ scheduled: true, target: 'Antigravity.exe' })
    });
    assert.equal(g0.action, 'prompted', '默认首次安装应立即可用，不应进入宽限期冷却');

    const graceDir = join(dir, 'grace-data');
    const g1 = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: graceDir,
      home: dir,
      env: {},
      now: baseNow,
      installedAt: baseNow - 60_000,
      installGraceMs: 5 * 60 * 1000,
      configureFn: () => ({ updated: [], patchedCount: 0 }),
      promptFn: async () => true
    });
    assert.equal(g1.action, 'cooldown');
    assert.equal(g1.reason, 'install-grace-period');

    // 2. macOS 连续 2 次熔断与 recordDebugPortReady 清零
    const macDataDir = join(dir, 'mac-data');
    let macRelaunches = 0;
    const macLaunchOpts = {
      platform: 'darwin',
      dataDir: macDataDir,
      home: dir,
      configureFn: () => ({ updated: [], patchedCount: 0 }),
      relaunchFn: async () => {
        macRelaunches += 1;
        return { scheduled: true, target: '/Applications/Antigravity.app' };
      }
    };

    const m1 = await maybeActivateCdpOnMissingPort({ ...macLaunchOpts, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' }, now: baseNow });
    assert.equal(m1.action, 'auto-relaunched');
    assert.equal(m1.relaunch?.scheduled, true);
    assert.equal(macRelaunches, 1);

    // 120s 内冷却拦截
    const mCool = await maybeActivateCdpOnMissingPort({ ...macLaunchOpts, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:2' }, now: baseNow + 30_000 });
    assert.equal(mCool.action, 'cooldown');

    // 超过 120s，第 2 次自动重启
    const m2 = await maybeActivateCdpOnMissingPort({ ...macLaunchOpts, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:2' }, now: baseNow + 130_000 });
    assert.equal(m2.action, 'auto-relaunched');
    assert.equal(macRelaunches, 2);

    // 第 3 次触发连续 2 次熔断
    const m3 = await maybeActivateCdpOnMissingPort({ ...macLaunchOpts, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:3' }, now: baseNow + 300_000 });
    assert.equal(m3.action, 'cooldown');
    assert.equal(m3.reason, 'auto-relaunch-circuit-open');
    assert.equal(getLauncherStatus({ dataDir: macDataDir }).autoRelaunchAttempts, 2);

    // 端口就绪后清零计数与熔断标记
    recordDebugPortReady({ dataDir: macDataDir, now: baseNow + 310_000 });
    const statusAfterReady = getLauncherStatus({ dataDir: macDataDir });
    assert.equal(statusAfterReady.autoRelaunchAttempts, 0);
    assert.equal(statusAfterReady.blockedUntil, 0);
    assert.equal(statusAfterReady.lastReadyAt, baseNow + 310_000);

    // 3. scheduleRelaunchWithDebugPort 与 verifyRelaunchStarted (explorer-cmd + detached-node + ACK 成功 + 超时 24h 熔断)
    const expSpawnCalls = [];
    const fakePluginRoot = join(dir, 'fake-plugin');
    const expSched = scheduleRelaunchWithDebugPort({
      platform: 'win32',
      dataDir: join(dir, 'exp-data'),
      pluginRoot: fakePluginRoot,
      preferExplorer: true,
      target: 'C:\\Programs\\Antigravity\\Antigravity.exe',
      existsFn: (p) => p.endsWith('relaunch-antigravity.cmd') || p.endsWith('relaunch-worker.mjs'),
      now: baseNow,
      spawnFn: (cmd, args, opts) => {
        expSpawnCalls.push({ cmd, args, opts });
        return { unref() {} };
      }
    });
    assert.equal(expSched.scheduled, true);
    assert.equal(expSched.launchMethod, 'explorer-cmd');
    assert.equal(expSpawnCalls[0].cmd, 'explorer.exe');
    assert.match(expSpawnCalls[0].args[0], /relaunch-antigravity\.cmd$/);

    const schedDir = join(dir, 'sched-data');
    const spawnCalls = [];
    const sched = scheduleRelaunchWithDebugPort({
      platform: 'win32',
      dataDir: schedDir,
      target: 'C:\\Programs\\Antigravity\\Antigravity.exe',
      now: baseNow,
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return { unref() {} };
      }
    });
    assert.equal(sched.scheduled, true);
    assert.equal(sched.launchMethod, 'detached-node');
    assert.equal(spawnCalls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');

    // 匹配 ACK 成功
    writeFileSync(sched.ackPath, JSON.stringify({ nonce: sched.nonce, ok: true }), 'utf8');
    const verifyOk = await verifyRelaunchStarted(sched, { dataDir: schedDir, timeoutMs: 200, pollMs: 20 });
    assert.equal(verifyOk.ok, true);

    // 不匹配的 ACK 导致超时并写入 24h 熔断
    writeFileSync(sched.ackPath, JSON.stringify({ nonce: 'wrong-nonce', ok: true }), 'utf8');
    const verifyTimeout = await verifyRelaunchStarted(sched, { dataDir: schedDir, timeoutMs: 80, pollMs: 20 });
    assert.equal(verifyTimeout.ok, false);
    assert.equal(verifyTimeout.blocked, true);
    assert.ok(getLauncherStatus({ dataDir: schedDir }).blockedUntil > Date.now());

    // 处于 24h 熔断期内时 maybeActivateCdpOnMissingPort 应直接冷却跳过
    const blockedAct = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: schedDir,
      home: dir,
      env: {},
      now: Date.now()
    });
    assert.equal(blockedAct.action, 'cooldown');
    assert.equal(blockedAct.reason, 'blocked-until-24h');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('静态重启批处理脚本 relaunch-antigravity.cmd 格式与探测链合规', () => {
  const cmdBuf = readFileSync('sidecars/native-bridge/relaunch-antigravity.cmd');
  assert.notDeepEqual([...cmdBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], '批处理文件不能带 UTF-8 BOM');
  const cmdText = cmdBuf.toString('utf8');
  assert.match(cmdText, /node\.exe/i);
  assert.match(cmdText, /%APPDATA%\\Antigravity\\bin\\agy-node\.exe/i);
  assert.match(cmdText, /%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity\.exe/i);
  assert.match(cmdText, /ELECTRON_RUN_AS_NODE=1/);
  assert.match(cmdText, /relaunch-worker\.mjs/);
  assert.match(cmdText, /%\*/);
});

test('回归: relaunch-worker 安全边界(C2)、WSL2 PID 探测闭环(M5)与 maybeActivateCdpOnMissingPort 透传(M6)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-relaunch-r1-'));
  try {
    const now = 1795800000000;
    const baseJob = {
      version: 1,
      nonce: '0123456789abcdef0123456789abcdef',
      createdAt: now - 1000,
      expiresAt: now + 59000,
      target: 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: ['--remote-debugging-port=0']
    };

    // C2: UNC 远程目标、非白名单 ackPath、跨目录 ackPath、非法系统 pid 与入口文件名守卫
    assert.deepEqual(
      validateRelaunchJob({ ...baseJob, target: '\\\\evil\\share\\Antigravity.exe' }, { now }),
      { ok: false, reason: 'unc-target-rejected' }
    );
    assert.deepEqual(
      validateRelaunchJob({ ...baseJob, target: '//evil/share/Antigravity.exe' }, { now }),
      { ok: false, reason: 'unc-target-rejected' }
    );
    assert.deepEqual(
      validateRelaunchJob({ ...baseJob, ackPath: join(dir, 'settings.json') }, { now }),
      { ok: false, reason: 'invalid-ack-path' }
    );
    const jobDirA = join(dir, 'job-a');
    const jobDirB = join(dir, 'job-b');
    mkdirSync(jobDirA, { recursive: true });
    mkdirSync(jobDirB, { recursive: true });
    assert.deepEqual(
      validateRelaunchJob(
        { ...baseJob, ackPath: join(jobDirB, 'relaunch-ack.json') },
        { now, jobPath: join(jobDirA, 'relaunch-job.json') }
      ),
      { ok: false, reason: 'ack-path-outside-job-dir' }
    );
    assert.deepEqual(
      validateRelaunchJob({ ...baseJob, pids: [1] }, { now }),
      { ok: false, reason: 'invalid-pids' }
    );

    // C2: 入口守卫校验包含 relaunch-worker.mjs 文件名限制，且被其他入口导入时不自触发
    const workerSrc = readFileSync('src/sidecar/relaunch-worker.mjs', 'utf8');
    assert.match(workerSrc, /relaunch-worker\.mjs/);
    const callerScript = join(dir, 'fake-sidecar-bundle.mjs');
    const workerUrl = new URL('../src/sidecar/relaunch-worker.mjs', import.meta.url).href;
    writeFileSync(
      callerScript,
      `import { validateRelaunchJob } from ${JSON.stringify(workerUrl)};\nconsole.log(typeof validateRelaunchJob);\n`,
      'utf8'
    );
    const runCaller = spawnSync(process.execPath, [callerScript], { encoding: 'utf8' });
    assert.equal(runCaller.status, 0);
    assert.equal(runCaller.stdout.trim(), 'function');

    // M5: WSL2 目标路径验证与 runRelaunchJob 完整模拟流
    const wslTarget = '/mnt/c/Users/demo/AppData/Local/Programs/antigravity/Antigravity.exe';
    assert.equal(isWslWindowsTarget('linux', wslTarget), true);
    assert.equal(isWslWindowsTarget('win32', 'C:\\Antigravity.exe'), false);
    const wslJob = {
      ...baseJob,
      target: wslTarget,
      args: ['--remote-debugging-port=0', '--wsl-distro=Ubuntu-22.04']
    };
    assert.equal(validateRelaunchJob(wslJob, { now }).ok, true);

    const wslJobPath = join(jobDirA, 'relaunch-job.json');
    const wslAckPath = join(jobDirA, 'relaunch-ack.json');
    writeFileSync(wslJobPath, JSON.stringify({ ...wslJob, ackPath: wslAckPath, pids: [54321] }), 'utf8');
    const wslClosed = [];
    const wslSpawned = [];
    const wslRes = await runRelaunchJob(wslJobPath, {
      now,
      platform: 'linux',
      closePidsFn: async (pids) => { wslClosed.push(...pids); },
      spawnFn: (cmd, args, opts) => {
        wslSpawned.push({ cmd, args, opts });
        return { unref() {} };
      }
    });
    assert.equal(wslRes.ok, true);
    assert.deepEqual(wslClosed, [54321]);
    assert.equal(wslSpawned[0].cmd, wslTarget);

    // M5: defaultCloseAntigravityPids WSL 分支通过 discoverPidsFn 检测存活，不误调 Linux isPidAlive
    const execCallsNoForce = [];
    let discoverCount1 = 0;
    await defaultCloseAntigravityPids([process.ppid], {
      platform: 'linux',
      target: wslTarget,
      waitMs: 80,
      execFileFn: async (cmd, args) => {
        execCallsNoForce.push({ cmd, args });
        return { stdout: '' };
      },
      discoverPidsFn: async () => {
        discoverCount1 += 1;
        return [];
      }
    });
    assert.equal(discoverCount1 >= 1, true);
    assert.equal(execCallsNoForce.every((c) => c.cmd === 'taskkill.exe'), true);
    assert.equal(execCallsNoForce.some((c) => c.args.includes('/F')), false);

    const execCallsWithForce = [];
    let pollStep = 0;
    await defaultCloseAntigravityPids([10101, 20202], {
      platform: 'linux',
      target: wslTarget,
      waitMs: 50,
      execFileFn: async (cmd, args) => {
        execCallsWithForce.push({ cmd, args });
        return { stdout: '' };
      },
      discoverPidsFn: async () => {
        pollStep += 1;
        return pollStep <= 3 ? [10101] : [];
      }
    });
    const forceKilled = execCallsWithForce.filter((c) => c.args.includes('/F'));
    assert.equal(forceKilled.length, 1);
    assert.equal(forceKilled[0].args.includes('10101'), true);

    // M6: Windows 确认但 relaunchFn 失败时返回 patched-only 且不记录 lastRelaunchAt
    const failDataDir = join(dir, 'win-fail-relaunch');
    const wFail = await maybeActivateCdpOnMissingPort({
      platform: 'win32',
      dataDir: failDataDir,
      home: dir,
      env: {},
      now,
      configureFn: () => ({ updated: ['fake.lnk'], patchedCount: 1 }),
      promptFn: async () => true,
      relaunchFn: async () => ({ scheduled: false, reason: 'spawn-failed' })
    });
    assert.equal(wFail.action, 'patched-only');
    assert.equal(wFail.reason, 'spawn-failed');
    assert.equal(wFail.relaunch?.scheduled, false);
    assert.equal(getLauncherStatus({ dataDir: failDataDir }).lastRelaunchAt, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
