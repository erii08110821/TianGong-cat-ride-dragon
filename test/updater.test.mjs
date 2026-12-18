import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import {
  applyBundleToPluginDir,
  buildZipFromBundle,
  collectReleaseBundle,
  decodeReleaseBundle,
  DEPLOY_FILES,
  encodeReleaseBundle,
  isSafePackagePath,
  releaseBundleFilename,
  REQUIRED_CORE_FILES,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import {
  acknowledgeReleaseNotes,
  checkForRelease,
  compareVersions,
  parseChangelogEntries,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  runBackgroundPollOnce,
  runUpdateCheck,
  runUpdateInstall,
  triggerMcpRestart
} from '../src/core/updater.mjs';
import { hasRunningConversations } from '../src/core/antigravity-db.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { FORK_ORIGIN, FORK_REPOSITORY } from '../src/core/fork-meta.mjs';
import { readEvents } from '../src/core/events.mjs';
import { buildReleaseNotes, extractChangelogSection } from '../scripts/extract-release-notes.mjs';

const SIDECAR_CORE_FILES = [
  'dist/sidecar.mjs',
  'dist/relaunch-worker.mjs',
  'sidecars/native-bridge/sidecar.json',
  'sidecars/native-bridge/main.mjs',
  'sidecars/native-bridge/relaunch-antigravity.cmd'
];

function makeSyntheticBundle(version) {
  const realBundle = collectReleaseBundle(process.cwd());
  const files = realBundle.files.map((item) => {
    if (item.path !== 'plugin.json') return { ...item };
    const meta = JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
    meta.version = version;
    const buf = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
    return {
      path: 'plugin.json',
      sha256: sha256Hex(buf),
      data: buf.toString('base64')
    };
  });
  const present = new Set(files.map((f) => f.path));
  for (const rel of SIDECAR_CORE_FILES) {
    assert.ok(present.has(rel), `合成安装包缺少 Sidecar 核心文件：${rel}`);
  }
  return validateReleaseBundle({ format: 1, id: 'tiangong', forkOrigin: FORK_ORIGIN, version, files });
}

function makeMockResponse({ status = 200, body = '', url = '' }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    body: (async function* () {
      yield buf;
    })(),
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
  };
}

test('updater semver: 版本比较与边界判定', () => {
  assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
  assert.equal(compareVersions('v0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareVersions('0.10.0', '0.2.0'), 1);
  assert.equal(compareVersions('1.0.0', '0.99.9'), 1);
  assert.equal(compareVersions('not-a-ver', '0.1.0'), null);
});

test('release-package: 打包/解包校验、安全路径演进白名单、末写 plugin.json 与失败自动回滚', () => {
  assert.equal(isSafePackagePath('dist/mcp-server.mjs'), true);
  assert.equal(isSafePackagePath('skills/new-skill/SKILL.md'), true, '同大版本未来新增安全 skill 路径应允许热更');
  assert.equal(isSafePackagePath('LICENSE'), true);
  assert.equal(isSafePackagePath('assets/badge.png'), true);
  assert.equal(isSafePackagePath('../evil.mjs'), false);
  assert.equal(isSafePackagePath('C:/Windows/win.ini'), false);
  assert.equal(isSafePackagePath('dist/CON.txt'), false);
  assert.equal(isSafePackagePath('dist/evil.exe'), false);
  assert.equal(isSafePackagePath('unknown/file.txt'), false);
  assert.equal(isSafePackagePath('sidecars/native-bridge/sidecar.json'), true);
  assert.equal(isSafePackagePath('sidecars/native-bridge/main.mjs'), true);
  assert.equal(isSafePackagePath('sidecars/native-bridge/relaunch-antigravity.cmd'), true);
  assert.equal(isSafePackagePath('sidecars/native-bridge/evil.exe'), false);
  assert.equal(isSafePackagePath('sidecars/../evil.cmd'), false);

  const realBundle = collectReleaseBundle(process.cwd());
  const realPaths = new Set(realBundle.files.map((f) => f.path));
  assert.equal(realBundle.files.length, DEPLOY_FILES.length);
  assert.ok(realPaths.has('CHANGELOG.md'), 'collectReleaseBundle 必须包含 CHANGELOG.md 以支持离线查看近期更新说明');
  for (const rel of SIDECAR_CORE_FILES) {
    assert.ok(realPaths.has(rel), `collectReleaseBundle 必须包含 ${rel}`);
  }

  const bundle = makeSyntheticBundle('0.2.1');
  const gz = encodeReleaseBundle(bundle);
  const decoded = decodeReleaseBundle(gz, '0.2.1');
  assert.equal(decoded.version, '0.2.1');
  assert.equal(decoded.files.length, DEPLOY_FILES.length);

  // 验证缺失任一 REQUIRED_CORE_FILES 均会被 validateReleaseBundle 拦截
  for (const reqPath of REQUIRED_CORE_FILES) {
    assert.throws(
      () => validateReleaseBundle({
        ...bundle,
        files: bundle.files.filter((f) => f.path !== reqPath)
      }),
      /缺少必要文件/,
      `缺失必要核心文件 ${reqPath} 时必须被拦截`
    );
  }

  // 验证 sidecar.json 含 UTF-8 BOM 时会被拦截
  const bomSidecarFiles = bundle.files.map((f) => {
    if (f.path !== 'sidecars/native-bridge/sidecar.json') return f;
    const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(f.data, 'base64')]);
    return { path: f.path, sha256: sha256Hex(bomBuf), data: bomBuf.toString('base64') };
  });
  assert.throws(() => validateReleaseBundle({ ...bundle, files: bomSidecarFiles }), /非法 UTF-8 BOM/);

  // 验证含未来新增 skill 文件的合成包能够通过校验并完整安装
  const extraBuf = Buffer.from('# New Skill\n', 'utf8');
  const evolvedBundle = validateReleaseBundle({
    ...bundle,
    files: [
      ...bundle.files,
      { path: 'skills/extra-skill/SKILL.md', sha256: sha256Hex(extraBuf), data: extraBuf.toString('base64') }
    ]
  });
  assert.equal(evolvedBundle.files.length, DEPLOY_FILES.length + 1);

  const zip = buildZipFromBundle(bundle);
  assert.equal(zip.subarray(0, 4).toString('hex'), '504b0304');
  assert.ok(zip.includes(Buffer.from('tiangong-v0.2.1/plugin.json', 'utf8')));
  for (const rel of SIDECAR_CORE_FILES) {
    assert.ok(zip.includes(Buffer.from(`tiangong-v0.2.1/${rel}`, 'utf8')), `ZIP 归档必须包含 ${rel}`);
  }

  // 版本号不匹配拒绝
  assert.throws(() => decodeReleaseBundle(gz, '0.2.2'), /版本不匹配/);

  // 逐文件 SHA256 篡改拒绝
  const tampered = structuredClone(bundle);
  tampered.files[0].sha256 = '0'.repeat(64);
  assert.throws(() => validateReleaseBundle(tampered), /校验失败/);

  // 原子覆盖 + 写入顺序校验（plugin.json 必须最后落盘）+ 中途写入失败自动回滚验证
  const tempPluginDir = mkdtempSync(join(tmpdir(), 'tg-apply-'));
  try {
    const writtenOrder = [];
    applyBundleToPluginDir(evolvedBundle, tempPluginDir, {
      writeFileFn(dest, content) {
        writtenOrder.push(dest.replace(/\\/g, '/'));
        writeFileSync(dest, content);
      }
    });
    assert.ok(writtenOrder[writtenOrder.length - 1].endsWith('/plugin.json'), 'plugin.json 必须作为最后一个文件落盘');
    const idxOf = (rel) => writtenOrder.findIndex((p) => p.endsWith(`/${rel}`));
    const sidecarJsonIdx = idxOf('sidecars/native-bridge/sidecar.json');
    const pluginJsonIdx = idxOf('plugin.json');
    assert.ok(sidecarJsonIdx >= 0, 'sidecars/native-bridge/sidecar.json 必须被写入');
    for (const preRel of [
      'dist/sidecar.mjs',
      'dist/relaunch-worker.mjs',
      'sidecars/native-bridge/main.mjs',
      'sidecars/native-bridge/relaunch-antigravity.cmd'
    ]) {
      const preIdx = idxOf(preRel);
      assert.ok(preIdx >= 0, `${preRel} 必须被写入`);
      assert.ok(
        sidecarJsonIdx > preIdx,
        `sidecars/native-bridge/sidecar.json 写入顺序必须晚于 ${preRel}`
      );
    }
    assert.ok(sidecarJsonIdx < pluginJsonIdx, 'sidecars/native-bridge/sidecar.json 写入顺序必须早于 plugin.json');
    assert.equal(existsSync(join(tempPluginDir, 'skills', 'extra-skill', 'SKILL.md')), true);

    const v1 = makeSyntheticBundle('0.1.0');
    applyBundleToPluginDir(v1, tempPluginDir);
    assert.equal(JSON.parse(readFileSync(join(tempPluginDir, 'plugin.json'), 'utf8')).version, '0.1.0');

    // 模拟第 4 个文件写入失败，验证已写入的文件全部回滚至 0.1.0
    let writes = 0;
    assert.throws(() => {
      applyBundleToPluginDir(bundle, tempPluginDir, {
        writeFileFn(dest, content) {
          writes += 1;
          if (writes === 4) throw new Error('模拟磁盘写满');
          writeFileSync(dest, content);
        }
      });
    }, (err) => err.rolledBack === true);

    assert.equal(JSON.parse(readFileSync(join(tempPluginDir, 'plugin.json'), 'utf8')).version, '0.1.0');

    // 模拟旧版目录布局（无 sidecar 相关产物与目录）升级至 0.2.1 时在 sidecar.json 失败，验证完整回滚与新建文件清理
    rmSync(join(tempPluginDir, 'dist', 'sidecar.mjs'), { force: true });
    rmSync(join(tempPluginDir, 'dist', 'relaunch-worker.mjs'), { force: true });
    rmSync(join(tempPluginDir, 'sidecars'), { recursive: true, force: true });
    writeFileSync(join(tempPluginDir, 'README.md'), Buffer.from('legacy-readme-v0.1.0\n', 'utf8'));
    const oldReadmeBytes = readFileSync(join(tempPluginDir, 'README.md'));

    assert.throws(() => {
      applyBundleToPluginDir(bundle, tempPluginDir, {
        writeFileFn(dest, content) {
          if (dest.replace(/\\/g, '/').endsWith('/sidecars/native-bridge/sidecar.json')) {
            throw new Error('模拟 sidecar.json 写入失败');
          }
          writeFileSync(dest, content);
        }
      });
    }, (err) => err.rolledBack === true);

    assert.equal(JSON.parse(readFileSync(join(tempPluginDir, 'plugin.json'), 'utf8')).version, '0.1.0');
    assert.deepEqual(readFileSync(join(tempPluginDir, 'README.md')), oldReadmeBytes);
    for (const rel of SIDECAR_CORE_FILES) {
      assert.equal(
        existsSync(join(tempPluginDir, ...rel.split('/'))),
        false,
        `回滚后不应残留中途新建的 ${rel}`
      );
    }
  } finally {
    rmSync(tempPluginDir, { recursive: true, force: true });
  }
});

test('hasRunningConversations: 空闲/忙碌/已退役/损坏库判定', () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-idle-'));
  try {
    // 缺失数据库视为空闲
    assert.equal(hasRunningConversations({ appDataDir: appRoot }), false);

    const dbPath = join(appRoot, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        killed numeric NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0
      );
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('c1', 0, 'CASCADE_RUN_STATUS_IDLE', 0);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('c2', 1, 'CASCADE_RUN_STATUS_RUNNING', 1);
    db.close();
    assert.equal(hasRunningConversations({ appDataDir: appRoot }), false);

    // 新增运行中会话 -> 返回 true
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('c3', 0, 'CASCADE_RUN_STATUS_RUNNING', 0);
    db2.close();
    assert.equal(hasRunningConversations({ appDataDir: appRoot }), true);

    // 损坏数据库保守返回 true 暂缓热更
    writeFileSync(dbPath, 'corrupt-db-bytes');
    assert.equal(hasRunningConversations({ appDataDir: appRoot }), true);

    // 超过 24 小时未更新的陈旧僵尸 RUNNING 行应视为空闲（防崩溃残留永久卡死热更）
    rmSync(dbPath, { force: true });
    const db3 = new DatabaseSync(dbPath);
    db3.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        killed numeric NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL DEFAULT ''
      );
    `);
    db3.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      'zombie-1', 0, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-11-20 00:00:00+00:00'
    );
    db3.close();
    const nowMs = Date.parse('2026-11-28T12:00:00Z');
    assert.equal(hasRunningConversations({ appDataDir: appRoot, now: nowMs }), false);

    const db4 = new DatabaseSync(dbPath);
    db4.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      'fresh-1', 0, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-11-28 11:30:00+00:00'
    );
    db4.close();
    assert.equal(hasRunningConversations({ appDataDir: appRoot, now: nowMs }), true);
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('updater E2E: 忙碌避让 -> 空闲静默热更（含跨大版本升级、未读更新说明与已读去重）、篡改拒绝与开关控制', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-upd-e2e-'));
  const pluginRoot = join(root, 'plugin');
  const dataDir = join(root, 'data');
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    // 1. 初始安装 v0.1.0，并写入用户配置确保热更新绝不触碰 ${PLUGIN_DATA}
    applyBundleToPluginDir(makeSyntheticBundle('0.1.0'), pluginRoot);
    saveSettings({
      autoUpdate: { autoInstallOnIdle: true },
      modules: { quotaGuard: { quota: { singleSession5hWindDownPct: 4 } } }
    }, { dataDir });

    const nextBundle = makeSyntheticBundle('0.2.0');
    const nextGz = encodeReleaseBundle(nextBundle);
    const nextSha = sha256Hex(nextGz);
    const assetName = releaseBundleFilename('0.2.0');
    const checksumName = `${assetName}.sha256`;

    let apiHits = 0;
    let restartCalled = false;

    const mockFetcher = async (url) => {
      if (url === `https://api.github.com/repos/${FORK_REPOSITORY}/releases/latest`) {
        apiHits += 1;
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-11-28T01:00:00Z',
            body: 'Release notes for v0.2.0',
            assets: [
              { name: assetName, state: 'uploaded' },
              { name: checksumName, state: 'uploaded' }
            ]
          }
        });
      }
      if (url.endsWith(encodeURIComponent(checksumName))) {
        return makeMockResponse({
          status: 200,
          url: 'https://objects.githubusercontent.com/checksum',
          body: `${nextSha}  ${assetName}\n`
        });
      }
      if (url.endsWith(encodeURIComponent(assetName))) {
        return makeMockResponse({
          status: 200,
          url: 'https://objects.githubusercontent.com/bundle',
          body: nextGz
        });
      }
      return makeMockResponse({ status: 404, url, body: 'not found' });
    };

    const mockRestart = async () => {
      restartCalled = true;
      return { restarted: true, status: 200 };
    };

    const t0 = 1_800_000_000_000;

    // 2. 场景 A：会话忙碌时检查到 v0.2.0，但暂缓热更
    const busyRes = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      fetcher: mockFetcher,
      restartFn: mockRestart,
      isBusyFn: () => true,
      now: t0
    });
    assert.equal(busyRes.reason, 'sessions_busy');
    assert.equal(apiHits, 1);
    assert.equal(restartCalled, false);
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.1.0');

    // 下载安装包期间会话转忙，不能沿用开始时的空闲判断。
    let checks = 0;
    const lateBusy = await runBackgroundPollOnce({
      dataDir, pluginRoot, fetcher: mockFetcher, restartFn: mockRestart,
      isBusyFn: () => ++checks > 1, now: t0 + 60_000
    });
    assert.equal(lateBusy.reason, 'sessions_busy');
    assert.equal(restartCalled, false);
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.1.0');
    const pending = readUpdateState({ dataDir, currentVersion: '0.1.0', now: t0 + 120_000 });
    assert.equal(pending.status, 'available');
    assert.equal(pending.canInstall, true);

    // 3. 场景 B：5 分钟后全部会话空闲 -> 不重复请求 GitHub 检查间隔，直接下载校验热更并重启 MCP
    const idleRes = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      fetcher: mockFetcher,
      restartFn: mockRestart,
      isBusyFn: () => false,
      now: t0 + 5 * 60 * 1000
    });
    assert.equal(idleRes.updated, true);
    assert.equal(idleRes.fromVersion, '0.1.0');
    assert.equal(idleRes.toVersion, '0.2.0');
    assert.equal(restartCalled, true);
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.2.0');
    // 确认用户配置完整保留未丢失
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).modules.quotaGuard.quota.singleSession5hWindDownPct, 4);
    const postIdleState = readUpdateState({ dataDir, currentVersion: '0.2.0', now: t0 + 6 * 60 * 1000 });
    assert.equal(postIdleState.status, 'completed');
    assert.equal(postIdleState.pendingReleaseNotes?.fromVersion, '0.1.0');
    assert.equal(postIdleState.pendingReleaseNotes?.toVersion, '0.2.0');
    assert.equal(postIdleState.pendingReleaseNotes?.source, 'auto');
    assert.equal(postIdleState.pendingReleaseNotes?.notes, 'Release notes for v0.2.0');
    assert.ok(readEvents({ dataDir, event: 'AutoUpdate' }).some((e) => e.action === 'updated'));

    // 4. 场景 C：跨大版本（0.2.0 -> 1.0.0）已取消静默限制：空闲时自动热更新并保留跨版本待读起点 0.1.0 -> 1.0.0
    const v1Bundle = makeSyntheticBundle('1.0.0');
    const v1Gz = encodeReleaseBundle(v1Bundle);
    const v1Sha = sha256Hex(v1Gz);
    const v1Asset = releaseBundleFilename('1.0.0');
    const majorFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v1.0.0',
            body: '### 新增与增强\n- 跨大版本静默升级测试说明',
            assets: [{ name: v1Asset, state: 'uploaded', digest: `sha256:${v1Sha}` }]
          }
        });
      }
      if (url.endsWith(encodeURIComponent(v1Asset))) {
        return makeMockResponse({ status: 200, url: 'https://objects.githubusercontent.com/v1', body: v1Gz });
      }
      return makeMockResponse({ status: 404, url });
    };

    const majorBg = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      fetcher: majorFetcher,
      restartFn: mockRestart,
      isBusyFn: () => false,
      now: t0 + 7 * 3600 * 1000
    });
    assert.equal(majorBg.updated, true);
    assert.equal(majorBg.fromVersion, '0.2.0');
    assert.equal(majorBg.toVersion, '1.0.0');
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.0.0');
    // 此前 0.1.0 -> 0.2.0 尚未点「知道了」，继续升级到 1.0.0 时应保留最早起点 0.1.0 -> 1.0.0
    const afterMajorState = readUpdateState({ dataDir, currentVersion: '1.0.0', now: t0 + 7 * 3600 * 1000 });
    assert.equal(afterMajorState.pendingReleaseNotes?.fromVersion, '0.1.0');
    assert.equal(afterMajorState.pendingReleaseNotes?.toVersion, '1.0.0');
    assert.match(afterMajorState.pendingReleaseNotes?.notes || '', /跨大版本静默升级测试说明/);

    // 确认已读后清空 pendingReleaseNotes 并落盘 lastSeenReleaseNotesVersion
    const ackedState = acknowledgeReleaseNotes({ dataDir, version: '1.0.0', now: t0 + 7 * 3600 * 1000 + 1000 });
    assert.equal(ackedState.pendingReleaseNotes, null);
    assert.equal(ackedState.lastSeenReleaseNotesVersion, '1.0.0');

    // 5. 场景 D：SHA256 被篡改时拒绝安装且插件目录纹丝不动
    const badShaFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v1.1.0',
            assets: [{ name: releaseBundleFilename('1.1.0'), state: 'uploaded', digest: `sha256:${'a'.repeat(64)}` }]
          }
        });
      }
      return makeMockResponse({ status: 200, url: 'https://objects.githubusercontent.com/bad', body: Buffer.from('corrupted-data') });
    };

    await assert.rejects(
      () => runUpdateInstall({ dataDir, pluginRoot, fetcher: badShaFetcher, restartFn: mockRestart, now: t0 + 8 * 3600 * 1000 }),
      /SHA256 校验失败/
    );
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.0.0');

    // 6. 场景 E：非法重定向域名拒绝
    const evilRedirectFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v1.1.0',
            assets: [{ name: releaseBundleFilename('1.1.0'), state: 'uploaded', digest: `sha256:${v1Sha}` }]
          }
        });
      }
      return makeMockResponse({ status: 200, url: 'https://evil.example.com/payload.gz', body: v1Gz });
    };
    await assert.rejects(
      () => runUpdateInstall({ dataDir, pluginRoot, fetcher: evilRedirectFetcher, restartFn: mockRestart, now: t0 + 9 * 3600 * 1000 }),
      /不允许的更新下载域名/
    );

    // 7. 场景 F：两项开关全部关闭时零网络请求
    saveSettings({ autoUpdate: { autoCheckOnStart: false, autoInstallOnIdle: false } }, { dataDir });
    let offHits = 0;
    const offRes = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      fetcher: async () => { offHits += 1; throw new Error('不应发起请求'); },
      isBusyFn: () => false,
      now: t0 + 20 * 3600 * 1000
    });
    assert.equal(offRes.skipped, true);
    assert.equal(offHits, 0);

    // 8. triggerMcpRestart 无 CSRF 时优雅降级；有 CSRF 时准确发送 RefreshMcpServers
    const noCsrf = await triggerMcpRestart({ csrfToken: '' });
    assert.equal(noCsrf.restarted, false);

    let capturedRpc = null;
    const okRpc = await triggerMcpRestart({
      lsAddress: 'localhost:5387',
      csrfToken: 'test-token',
      fetcher: async (url, init) => {
        capturedRpc = { url, body: init.body, token: init.headers['x-codeium-csrf-token'] };
        return makeMockResponse({ status: 200, url });
      }
    });
    assert.equal(okRpc.restarted, true);
    assert.match(capturedRpc.url, /RefreshMcpServers$/);
    assert.equal(capturedRpc.token, 'test-token');
    assert.deepEqual(JSON.parse(capturedRpc.body), { serverName: 'tiangong_tiangong' });

    // 9. 无 Release（404）返回 no-release 不抛错；API 403 限流时自动降级走 github.com/releases/latest 302
    const noRel = await checkForRelease({
      currentVersion: '0.2.0',
      fetcher: async (url) => makeMockResponse({ status: 404, url })
    });
    assert.equal(noRel.status, 'no-release');

    const rateFallback = await checkForRelease({
      currentVersion: '0.1.0',
      fetcher: async (url, init) => {
        if (url.startsWith('https://api.github.com/')) return makeMockResponse({ status: 403, url });
        if (url === `https://github.com/${FORK_REPOSITORY}/releases/latest`) {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: `https://github.com/${FORK_REPOSITORY}/releases/tag/v0.2.0` })
          };
        }
        if (init?.method === 'HEAD' && url.endsWith('.sha256')) {
          return makeMockResponse({ status: 200, url });
        }
        return makeMockResponse({ status: 404, url });
      }
    });
    assert.equal(rateFallback.status, 'available');
    assert.equal(rateFallback.latestVersion, '0.2.0');
    assert.equal(rateFallback.canInstall, true);
    assert.equal(existsSync(join(dataDir, 'update.lock')), false, '更新锁结束后必须释放');

    // 10. M5 + T1：默认 triggerMcpRestart 在无 ANTIGRAVITY_CSRF_TOKEN 时绝不假报 restarted: true，且锁已释放
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    try {
      applyBundleToPluginDir(makeSyntheticBundle('0.1.0'), pluginRoot);
      const noTokenInstall = await runUpdateInstall({
        dataDir,
        pluginRoot,
        fetcher: mockFetcher,
        deferRestartMs: 350,
        now: t0 + 25 * 3600 * 1000
      });
      assert.equal(noTokenInstall.updated, true);
      assert.equal(noTokenInstall.restart.restarted, false);
      assert.equal(noTokenInstall.restart.scheduled, false);
      assert.equal(noTokenInstall.restart.needsManualRefresh, true);
      assert.equal(noTokenInstall.state.restarted, false);
      assert.equal(noTokenInstall.state.needsManualRefresh, true);
      assert.equal(existsSync(join(dataDir, 'update.lock')), false);
    } finally {
      if (prevCsrf !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    }

    // 11. m2：update-state.json 中含非法版本号（compareVersions 返回 null）时不得被 null >= 0 误改为 current
    writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'available',
      currentVersion: '0.2.0',
      latestVersion: 'invalid-ver',
      canInstall: true
    }), 'utf8');
    const badVerState = readUpdateState({ dataDir, currentVersion: '0.2.0', now: t0 + 26 * 3600 * 1000 });
    assert.equal(badVerState.status, 'available');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release-notes: 从 CHANGELOG.md 精准提取对应版本完整更新正文（含预发布边界与 strict 拦截）', () => {
  const notes050 = buildReleaseNotes('0.5.0', { rootDir: process.cwd(), strict: true });
  assert.match(notes050, /本地开发服务器托管引擎/);
  assert.match(notes050, /左侧栏原生挂载与零公网沙箱延迟/);
  assert.match(notes050, /flow-image/);
  assert.match(notes050, /修复主面板无法向下滚动/);
  assert.equal(/Full Changelog/i.test(notes050), false);

  const notes041 = buildReleaseNotes('0.4.1', { rootDir: process.cwd(), strict: true });
  assert.match(notes041, /顶部标题栏展示当前版本号/);
  assert.equal(/Full Changelog/i.test(notes041), false);

  const notes04 = buildReleaseNotes('0.4.0', { rootDir: process.cwd(), strict: true });
  assert.match(notes04, /消除子会话冷启动死锁/);
  assert.match(notes04, /修复高并发持久化覆写丢失/);
  assert.equal(/Full Changelog/i.test(notes04), false);

  const notes03 = buildReleaseNotes('0.3.0', { rootDir: process.cwd() });
  assert.match(notes03, /全链路多代理体系/);
  assert.match(notes03, /主会话唯一汇总/);
  assert.equal(/Full Changelog/i.test(notes03), false);

  const notes = buildReleaseNotes('0.2.0', { rootDir: process.cwd() });
  assert.match(notes, /猫猫骑龙/);
  assert.doesNotMatch(notes, /后台静默自动更新/);
  assert.match(notes, /关于/);
  assert.equal(/Full Changelog/i.test(notes), false);

  const v01 = extractChangelogSection(readFileSync('CHANGELOG.md', 'utf8'), 'v0.1.0');
  assert.match(v01, /猫猫骑龙/);
  assert.equal(v01.includes('工程验收逐项对应原始要求'), false);

  // m7：0.3.0 绝不可误匹配写在前面的 0.3.0-rc.1 章节；strict 模式缺失章节必须报错
  const preMd = '## v0.3.0-rc.1\nRC内容\n\n## v0.3.0（2026-11-28）\n正式版内容\n';
  assert.equal(extractChangelogSection(preMd, '0.3.0'), '正式版内容');
  assert.throws(() => buildReleaseNotes('9.9.9', { rootDir: process.cwd(), strict: true }), /CHANGELOG\.md 中缺少/);
});

test('release-notes-local: CHANGELOG 多版本解析、离线近期列表、旧版升级检测与外部覆盖升级校对', () => {
  const sampleMd = [
    '# 更新日志',
    '',
    '## v1.0.0（2026-12-10）',
    '### 新增与增强',
    '- 支持跨大版本自动静默热更新',
    '```md',
    '## v9.9.9（2099-01-01）',
    '围栏代码块中的伪标题必须被忽略',
    '```',
    '',
    '## v0.16.0 (2026-12-09)',
    '### 新增与增强',
    '- 更新后自动弹出更新说明',
    '',
    '## v0.15.0（2026-12-08）',
    '### 修复与调整',
    '- 移除无条件 SessionStart 广播'
  ].join('\n');

  const parsed = parseChangelogEntries(sampleMd, { maxEntries: 10 });
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map((e) => e.version), ['1.0.0', '0.16.0', '0.15.0']);
  assert.deepEqual(parsed.map((e) => e.date), ['2026-12-10', '2026-12-09', '2026-12-08']);
  assert.match(parsed[0].body, /围栏代码块中的伪标题必须被忽略/);

  const root = mkdtempSync(join(tmpdir(), 'tg-rn-reconcile-'));
  try {
    // 1. 全新首次安装：静默记录基线版本，不误弹 pendingReleaseNotes
    const freshData = join(root, 'fresh-data');
    const pluginRoot = join(root, 'plugin');
    mkdirSync(freshData, { recursive: true });
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.16.0' }), 'utf8');
    writeFileSync(join(pluginRoot, 'CHANGELOG.md'), sampleMd, 'utf8');

    const freshState = reconcileReleaseNotesState({ dataDir: freshData, pluginRoot, currentVersion: '0.16.0', now: 1000 });
    assert.equal(freshState.pendingReleaseNotes, null);
    assert.equal(freshState.lastSeenReleaseNotesVersion, '0.16.0');

    // 2. 外部覆盖升级（0.16.0 -> 1.0.0）：自动生成 pendingReleaseNotes 与多版本高亮区间
    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.0.0' }), 'utf8');
    const externalRecent = readRecentReleaseNotes({ dataDir: freshData, pluginRoot, currentVersion: '1.0.0', limit: 12, now: 2000 });
    assert.equal(externalRecent.pendingReleaseNotes?.fromVersion, '0.16.0');
    assert.equal(externalRecent.pendingReleaseNotes?.toVersion, '1.0.0');
    assert.equal(externalRecent.pendingReleaseNotes?.source, 'external');
    assert.deepEqual(externalRecent.highlightVersions, ['1.0.0']);
    assert.equal(externalRecent.entries.length, 3);

    // 模拟跨两版（0.15.0 -> 1.0.0）
    writeFileSync(join(freshData, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'current',
      currentVersion: '0.15.0',
      lastSeenReleaseNotesVersion: '0.15.0'
    }), 'utf8');
    const jumpRecent = readRecentReleaseNotes({ dataDir: freshData, pluginRoot, currentVersion: '1.0.0', limit: 12, now: 3000 });
    assert.deepEqual(jumpRecent.highlightVersions, ['1.0.0', '0.16.0']);

    // 3. 从旧版（未写入 lastSeenReleaseNotesVersion / pendingReleaseNotes）热更新至新版：首次启动也能自动补弹
    const legacyData = join(root, 'legacy-data');
    mkdirSync(legacyData, { recursive: true });
    writeFileSync(join(legacyData, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'completed',
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      lastUpdatedAt: 2500,
      notes: 'Legacy installer notes'
    }), 'utf8');
    const legacyState = reconcileReleaseNotesState({ dataDir: legacyData, pluginRoot, currentVersion: '1.0.0', now: 3500 });
    assert.equal(legacyState.pendingReleaseNotes?.toVersion, '1.0.0');
    assert.equal(legacyState.pendingReleaseNotes?.source, 'auto');
    assert.equal(legacyState.pendingReleaseNotes?.notes, 'Legacy installer notes');

    // 确认已读后再读不再重复生成
    const acked = acknowledgeReleaseNotes({ dataDir: legacyData, version: '1.0.0', now: 4000 });
    assert.equal(acked.pendingReleaseNotes, null);
    assert.equal(acked.lastSeenReleaseNotesVersion, '1.0.0');
    const again = reconcileReleaseNotesState({ dataDir: legacyData, pluginRoot, currentVersion: '1.0.0', now: 5000 });
    assert.equal(again.pendingReleaseNotes, null);

    // 4. 本地缺少 CHANGELOG.md 时优雅回退 update-state.json.notes
    const noChangelogPlugin = join(root, 'no-changelog');
    mkdirSync(noChangelogPlugin, { recursive: true });
    writeFileSync(join(noChangelogPlugin, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.0.0' }), 'utf8');
    const fallbackRecent = readRecentReleaseNotes({ dataDir: legacyData, pluginRoot: noChangelogPlugin, currentVersion: '1.0.0', now: 5500 });
    assert.equal(fallbackRecent.entries.length, 1);
    assert.equal(fallbackRecent.entries[0].version, '1.0.0');
    assert.equal(fallbackRecent.entries[0].body, 'Legacy installer notes');

    // 5. Major-1 回归：热更新过渡态（installing 且新 plugin.json 已落盘）期间并发校对必须跳过，不得提前写入 lastSeen 或伪造 external
    const inFlightData = join(root, 'inflight-data');
    mkdirSync(inFlightData, { recursive: true });
    writeFileSync(join(inFlightData, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'installing',
      currentVersion: '0.16.0',
      latestVersion: '1.0.0',
      at: 6000
    }), 'utf8');
    const inFlightState = reconcileReleaseNotesState({ dataDir: inFlightData, pluginRoot, currentVersion: '1.0.0', now: 6100 });
    assert.equal(inFlightState.status, 'installing');
    assert.equal(inFlightState.lastSeenReleaseNotesVersion, '');
    assert.equal(inFlightState.pendingReleaseNotes, null);

    // 6. Major-2 回归：旧版热更新后未读前又被 runUpdateCheck 改写为 status: 'current'（保留 lastUpdatedAt > 0）时仍自动补弹
    const legacyCurrentData = join(root, 'legacy-current-data');
    mkdirSync(legacyCurrentData, { recursive: true });
    writeFileSync(join(legacyCurrentData, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'current',
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      lastUpdatedAt: 6200,
      notes: 'Legacy checked notes'
    }), 'utf8');
    const legacyCurrentState = reconcileReleaseNotesState({ dataDir: legacyCurrentData, pluginRoot, currentVersion: '1.0.0', now: 6300 });
    assert.equal(legacyCurrentState.pendingReleaseNotes?.toVersion, '1.0.0');
    assert.equal(legacyCurrentState.pendingReleaseNotes?.notes, 'Legacy checked notes');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updater v0.17 暗病回归: >512KB CHANGELOG 头部读取、obsoleteFiles 清理与回滚、并发检查锁保护、不兼容大版本退避与 onAfterRestart 时序', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-upd-v017-'));
  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(pluginRoot, 'dist'), { recursive: true });
  mkdirSync(join(pluginRoot, 'sidecars', 'native-bridge'), { recursive: true });
  mkdirSync(join(pluginRoot, 'skills', 'old-skill'), { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.16.0' }), 'utf8');
  writeFileSync(join(pluginRoot, 'skills', 'old-skill', 'SKILL.md'), 'legacy skill\n', 'utf8');

  try {
    // 1) CHANGELOG.md 超过 512KB 且含尾标题时仍可正确解析顶部版本（不再返回空）
    const hugeFiller = '\n## v0.1.0（2026-01-01）\n' + '- 旧记录填充\n'.repeat(60_000);
    const hugeChangelog = `## v0.17.0（2026-12-09） - 统一代码审查\n\n### 新增与增强\n- 头部可见条目\n${hugeFiller}`;
    assert.ok(Buffer.byteLength(hugeChangelog, 'utf8') > 600 * 1024);
    writeFileSync(join(pluginRoot, 'CHANGELOG.md'), hugeChangelog, 'utf8');
    const recent = readRecentReleaseNotes({ dataDir, pluginRoot, currentVersion: '0.17.0', now: 1000 });
    assert.ok(recent.entries.length >= 1);
    assert.equal(recent.entries[0].version, '0.17.0');
    assert.match(recent.entries[0].body, /头部可见条目/);

    // 2) obsoleteFiles 正常删除旧文件，且若安装中途触发回滚则完整恢复被删除的旧文件
    const goodBundle = {
      format: 1,
      id: 'tiangong',
      forkOrigin: FORK_ORIGIN,
      version: '0.17.0',
      builtAt: new Date().toISOString(),
      obsoleteFiles: ['skills/old-skill/SKILL.md'],
      files: REQUIRED_CORE_FILES.map((rel) => {
        let content = `// ${rel} v0.17.0\n`;
        if (rel === 'plugin.json') content = JSON.stringify({ name: 'tiangong', version: '0.17.0' });
        else if (rel.endsWith('.json')) content = JSON.stringify({ ok: true });
        const buf = Buffer.from(content, 'utf8');
        return { path: rel, size: buf.length, sha256: sha256Hex(buf), data: buf.toString('base64') };
      })
    };
    const vCheck = validateReleaseBundle(goodBundle, '0.17.0');
    assert.equal(vCheck.version, '0.17.0');
    assert.equal(vCheck.files.length, REQUIRED_CORE_FILES.length);
    const applyRes = applyBundleToPluginDir(goodBundle, pluginRoot);
    assert.equal(applyRes.version, '0.17.0');
    assert.equal(applyRes.filesUpdated, REQUIRED_CORE_FILES.length);
    assert.equal(applyRes.filesRemoved, 1);
    assert.equal(existsSync(join(pluginRoot, 'skills', 'old-skill', 'SKILL.md')), false);

    // 模拟中途写入失败：必须抛错且 rolledBack === true，既有文件保持完好不损坏
    const badPluginRoot = join(root, 'plugin-rollback');
    mkdirSync(join(badPluginRoot, 'skills', 'old-skill'), { recursive: true });
    writeFileSync(join(badPluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.16.0' }), 'utf8');
    writeFileSync(join(badPluginRoot, 'skills', 'old-skill', 'SKILL.md'), 'must-restore\n', 'utf8');
    let writeCount = 0;
    assert.throws(
      () => applyBundleToPluginDir(goodBundle, badPluginRoot, {
        writeFileFn: (p, buf) => {
          writeCount += 1;
          if (writeCount === 3) throw new Error('simulated disk error');
          writeFileSync(p, buf);
        }
      }),
      (err) => err?.rolledBack === true
    );
    assert.equal(readFileSync(join(badPluginRoot, 'skills', 'old-skill', 'SKILL.md'), 'utf8'), 'must-restore\n');
    assert.equal(JSON.parse(readFileSync(join(badPluginRoot, 'plugin.json'), 'utf8')).version, '0.16.0');

    // 3) 活跃更新锁存在时 runUpdateCheck 不得覆盖 installing 状态
    writeFileSync(join(dataDir, 'update.lock'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'installing',
      currentVersion: '0.16.0',
      latestVersion: '0.17.0',
      at: 2000
    }), 'utf8');
    const concurrentCheck = await runUpdateCheck({
      dataDir,
      pluginRoot,
      fetcher: async () => { throw new Error('should not fetch while update lock active'); },
      now: 2100
    });
    assert.equal(concurrentCheck.state.status, 'installing');
    rmSync(join(dataDir, 'update.lock'), { force: true });

    // 3b) TOCTOU 回归：runUpdateCheck 发起网络请求期间，另一进程抢先写入 installing 状态，返回时绝不可覆写
    const toctouData = join(root, 'toctou-data');
    mkdirSync(toctouData, { recursive: true });
    const toctouCheck = await runUpdateCheck({
      dataDir: toctouData,
      pluginRoot,
      fetcher: async (url) => {
        writeFileSync(join(toctouData, 'update-state.json'), JSON.stringify({
          forkOrigin: FORK_ORIGIN,
          status: 'installing',
          currentVersion: '0.16.0',
          latestVersion: '0.17.0',
          at: Date.now()
        }), 'utf8');
        return makeMockResponse({ status: 200, url, body: { tag_name: 'v0.17.0', body: 'ok', assets: [] } });
      },
      now: 2200
    });
    assert.equal(toctouCheck.state.status, 'installing');
    assert.equal(readUpdateState({ dataDir: toctouData, currentVersion: '0.16.0', now: 2300 }).status, 'installing');

    // 4) 不兼容未来主版本格式 bundle -> 记录 incompatibleVersion 且后台轮询跳过不再无限重下
    const incompatData = join(root, 'incompat-data');
    const incompatPlugin = join(root, 'incompat-plugin');
    mkdirSync(incompatData, { recursive: true });
    mkdirSync(incompatPlugin, { recursive: true });
    saveSettings({ autoUpdate: { autoInstallOnIdle: true } }, { dataDir: incompatData });
    writeFileSync(join(incompatPlugin, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.17.0' }), 'utf8');
    const badFormatGz = gzipSync(Buffer.from(JSON.stringify({ format: 99, id: 'tiangong', version: '2.0.0', files: [] }), 'utf8'));
    const badFormatSha = sha256Hex(badFormatGz);
    const badAsset = releaseBundleFilename('2.0.0');
    let dlHits = 0;
    const incompatFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v2.0.0',
            body: 'Future format',
            assets: [{ name: badAsset, state: 'uploaded', digest: `sha256:${badFormatSha}` }]
          }
        });
      }
      dlHits += 1;
      return makeMockResponse({
        status: 200,
        url: 'https://objects.githubusercontent.com/v2',
        body: badFormatGz
      });
    };

    const poll1 = await runBackgroundPollOnce({
      dataDir: incompatData,
      pluginRoot: incompatPlugin,
      fetcher: incompatFetcher,
      isBusyFn: () => false,
      now: 1_800_100_000_000
    });
    assert.equal(poll1.updated, false);
    assert.equal(dlHits, 1);
    assert.equal(readUpdateState({ dataDir: incompatData, currentVersion: '0.17.0', now: 1_800_100_000_000 }).incompatibleVersion, '2.0.0');

    // 7 小时后再次后台轮询发现仍是同一不兼容版本 2.0.0 -> 直接跳过下载
    const poll2 = await runBackgroundPollOnce({
      dataDir: incompatData,
      pluginRoot: incompatPlugin,
      fetcher: incompatFetcher,
      isBusyFn: () => false,
      now: 1_800_100_000_000 + 7 * 3600 * 1000
    });
    assert.equal(poll2.reason, 'incompatible_bundle_manual_only');
    assert.equal(dlHits, 1, '已记录不兼容版本后不得重复下载');

    // 5) onAfterRestart 在 restartFn 完成后触发
    const orderData = join(root, 'order-data');
    const orderPlugin = join(root, 'order-plugin');
    mkdirSync(orderData, { recursive: true });
    mkdirSync(orderPlugin, { recursive: true });
    writeFileSync(join(orderPlugin, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.16.0' }), 'utf8');
    const v17Gz = encodeReleaseBundle({ ...goodBundle, obsoleteFiles: [] });
    const v17Sha = sha256Hex(v17Gz);
    const v17Asset = releaseBundleFilename('0.17.0');
    const seq = [];
    const installRes = await runUpdateInstall({
      dataDir: orderData,
      pluginRoot: orderPlugin,
      fetcher: async (url) => {
        if (url.includes('/releases/latest')) {
          return makeMockResponse({
            status: 200,
            url,
            body: {
              tag_name: 'v0.17.0',
              body: 'v0.17 notes',
              assets: [{ name: v17Asset, state: 'uploaded', digest: `sha256:${v17Sha}` }]
            }
          });
        }
        return makeMockResponse({
          status: 200,
          url: 'https://objects.githubusercontent.com/v17',
          body: v17Gz
        });
      },
      restartFn: async () => {
        seq.push('restart');
        return { restarted: true, status: 200 };
      },
      onAfterRestart: (info) => {
        seq.push(`after:${info.restarted}`);
      },
      now: 1_800_200_000_000
    });
    assert.equal(installRes.updated, true);
    assert.deepEqual(seq, ['restart', 'after:true']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
