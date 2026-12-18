import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  FORK_META,
  FORK_ORIGIN,
  FORK_REPOSITORY,
  FORK_REPOSITORY_URL,
  FORK_SCHEMA_VERSION,
  UPSTREAM_BASE_VERSION,
  UPSTREAM_REPOSITORY,
  UPSTREAM_REPOSITORY_URL,
  isBlockedUpstreamRepo
} from '../src/core/fork-meta.mjs';
import {
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
  cloneDefaults,
  loadSettings,
  resetSettings,
  sanitizeSettings,
  saveSettings
} from '../src/core/settings.mjs';
import { requireCredentialFree } from '../src/core/checked-json.mjs';
import {
  checkForRelease,
  checkReleaseViaWebRedirect,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  runUpdateInstall
} from '../src/core/updater.mjs';
import {
  PACKAGE_FORMAT,
  PACKAGE_ID,
  REQUIRED_CORE_FILES,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import {
  CAT_DRAGON_HARD_DENIED_KEYS,
  REPO_POLICY_ALLOWED_KEYS,
  REPO_POLICY_BOOL_TRUE_ONLY_KEYS,
  REPO_POLICY_ENUM_ORDER_MAP,
  REPO_POLICY_TIGHTEN_MAX_BOUNDS,
  REPO_POLICY_TIGHTEN_MAX_KEYS,
  REPO_POLICY_TIGHTEN_MIN_KEYS,
  REPO_POLICY_UNION_ARRAY_KEYS
} from '../src/core/evolution-contract.mjs';
import {
  getPrivatePolicyPath,
  getRepoPolicyPath,
  loadPrivatePolicyOverlay,
  loadRepoPolicyConfig,
  resolveEffectivePolicy,
  savePrivatePolicyOverlay
} from '../src/core/project-policy.mjs';
import { readEvents } from '../src/core/events.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';

function makeMinimalValidBundle(overrides = {}) {
  const version = overrides.version || '0.1.0';
  const pluginPayload = overrides.pluginJson || {
    name: 'tiangong',
    version,
    repository: FORK_REPOSITORY_URL,
    homepage: FORK_REPOSITORY_URL
  };
  const files = REQUIRED_CORE_FILES.map((rel) => {
    let content = `// ${rel} v${version}\n`;
    if (rel === 'plugin.json') {
      content = JSON.stringify(pluginPayload, null, 2) + '\n';
    } else if (rel.endsWith('.json')) {
      content = JSON.stringify({ ok: true }) + '\n';
    }
    const buf = Buffer.from(content, 'utf8');
    return {
      path: rel,
      sha256: sha256Hex(buf),
      data: buf.toString('base64')
    };
  });
  return {
    format: PACKAGE_FORMAT,
    id: PACKAGE_ID,
    forkOrigin: FORK_ORIGIN,
    version,
    files,
    ...overrides.bundleFields
  };
}

test('fork-meta 与发行版本身份契约', () => {
  assert.equal(FORK_ORIGIN, 'cat-ride-dragon');
  assert.equal(FORK_SCHEMA_VERSION, 1);
  assert.equal(FORK_REPOSITORY, 'erii08110821/TianGong-cat-ride-dragon');
  assert.equal(FORK_REPOSITORY_URL, 'https://github.com/erii08110821/TianGong-cat-ride-dragon');
  assert.equal(UPSTREAM_REPOSITORY, 'jlxzl/TianGong');
  assert.equal(UPSTREAM_REPOSITORY_URL, 'https://github.com/jlxzl/TianGong');
  assert.equal(UPSTREAM_BASE_VERSION, '1.0.1');
  assert.equal(FORK_META.forkOrigin, FORK_ORIGIN);
  assert.equal(FORK_META.upstreamBaseVersion, '1.0.1');

  assert.equal(isBlockedUpstreamRepo('jlxzl/TianGong'), true);
  assert.equal(isBlockedUpstreamRepo('JLXZL/tiangong'), true);
  assert.equal(isBlockedUpstreamRepo('jlxzl/TianGong.git'), true);
  assert.equal(isBlockedUpstreamRepo('https://github.com/jlxzl/TianGong'), true);
  assert.equal(isBlockedUpstreamRepo('https://github.com/jlxzl/TianGong/'), true);
  assert.equal(isBlockedUpstreamRepo(FORK_REPOSITORY), false);
  assert.equal(isBlockedUpstreamRepo(''), false);
  assert.equal(isBlockedUpstreamRepo(null), false);

  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const plugin = JSON.parse(readFileSync('plugin.json', 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(plugin.name, 'tiangong');
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.displayName, '天工 · 猫猫骑龙');
  assert.equal(plugin.homepage, FORK_REPOSITORY_URL);
  assert.equal(plugin.repository, FORK_REPOSITORY_URL);
  assert.match(plugin.description, /jlxzl\/TianGong.*v1\.0\.1/);
});

test('settings: 老配置迁移、saveSettings 透传 forkOrigin、importSettings 迁移、resetSettings 与 catRideDragon 消毒', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-crd-settings-'));
  const dataDir = join(root, 'data');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  mkdirSync(dataDir, { recursive: true });

  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir,
    supervisor,
    portFile: missingPortFile
  });

  try {
    assert.equal(SCHEMA_VERSION, 7);
    assert.equal(DEFAULT_SETTINGS.schemaVersion, 7);
    assert.equal(DEFAULT_SETTINGS.forkOrigin, FORK_ORIGIN);
    assert.equal(DEFAULT_SETTINGS.forkSchemaVersion, FORK_SCHEMA_VERSION);
    assert.equal(DEFAULT_SETTINGS.autoUpdate.autoInstallOnIdle, false);
    assert.equal(DEFAULT_SETTINGS.autoUpdate.repository, FORK_REPOSITORY);

    const crdDefaults = DEFAULT_SETTINGS.modules.catRideDragon;
    assert.equal(Object.keys(crdDefaults).length, 20);
    assert.deepEqual(crdDefaults, {
      schemaVersion: 1,
      enabled: false,
      autoInjectEnabled: false,
      stopGuardEnabled: true,
      adapter: 'codex-exec',
      codexPath: 'codex',
      defaultModel: '',
      defaultReasoningEffort: '',
      proxyMode: 'inherit_system',
      defaultSandbox: 'workspace-write',
      defaultWorkspaceMode: 'in-place',
      disableCodexMcp: true,
      autoDeleteThreadOnClose: false,
      extraDenyReadGlobs: [],
      timeoutSec: 900,
      maxRounds: 3,
      maxDiffFiles: 25,
      maxDiffLines: 1500,
      runHygieneAudit: true,
      syncBlueprint: false
    });

    // 1. 模拟上游老配置加载迁移
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      schemaVersion: 7,
      enabled: true,
      autoUpdate: {
        autoCheckOnStart: true,
        autoInstallOnIdle: true,
        checkIntervalHours: 6,
        repository: 'jlxzl/TianGong'
      },
      modules: {
        quotaGuard: {
          quota: { singleSession5hWindDownPct: 4 }
        }
      }
    }, null, 2) + '\n', 'utf8');

    const migrated = loadSettings({ dataDir });
    assert.equal(migrated.schemaVersion, 7);
    assert.equal(migrated.forkOrigin, FORK_ORIGIN);
    assert.equal(migrated.forkSchemaVersion, FORK_SCHEMA_VERSION);
    assert.equal(migrated.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(migrated.autoUpdate.autoInstallOnIdle, false);
    assert.equal(migrated.modules.quotaGuard.quota.singleSession5hWindDownPct, 4);

    // 2. saveSettings 增量保存透传 forkOrigin / forkSchemaVersion，且对 extraDenyReadGlobs 凭据扫描零误报
    const globs = ['**/*.key', '**/.env', '**/*id_rsa*'];
    assert.doesNotThrow(() => requireCredentialFree({ modules: { catRideDragon: { extraDenyReadGlobs: globs } } }));
    const saved = saveSettings({
      modules: {
        catRideDragon: {
          enabled: true,
          defaultModel: 'gpt-5.4',
          defaultReasoningEffort: 'High',
          autoDeleteThreadOnClose: true,
          extraDenyReadGlobs: globs
        }
      }
    }, { dataDir });
    assert.equal(saved.forkOrigin, FORK_ORIGIN);
    assert.equal(saved.forkSchemaVersion, FORK_SCHEMA_VERSION);
    assert.equal(saved.modules.catRideDragon.enabled, true);
    assert.equal(saved.modules.catRideDragon.defaultModel, 'gpt-5.4');
    assert.equal(saved.modules.catRideDragon.defaultReasoningEffort, 'high');
    assert.equal(saved.modules.catRideDragon.autoDeleteThreadOnClose, true);
    assert.deepEqual(saved.modules.catRideDragon.extraDenyReadGlobs, globs);

    const diskJson = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(diskJson.forkOrigin, FORK_ORIGIN);
    assert.equal(diskJson.forkSchemaVersion, FORK_SCHEMA_VERSION);

    // 3. panel.importSettings 导入上游 JSON 时强制改写 repository 与 autoInstallOnIdle，保留 forkOrigin
    const importedRes = await bridge.dispatchRpc('panel.importSettings', {
      confirmOverwrite: true,
      settingsJson: JSON.stringify({
        schemaVersion: 7,
        enabled: true,
        autoUpdate: {
          autoCheckOnStart: true,
          autoInstallOnIdle: true,
          checkIntervalHours: 12,
          repository: 'JLXZL/TianGong'
        }
      })
    });
    assert.equal(importedRes.ok, true);
    assert.equal(importedRes.settings.forkOrigin, FORK_ORIGIN);
    assert.equal(importedRes.settings.forkSchemaVersion, FORK_SCHEMA_VERSION);
    assert.equal(importedRes.settings.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(importedRes.settings.autoUpdate.autoInstallOnIdle, false);
    assert.equal(importedRes.settings.autoUpdate.checkIntervalHours, 12);

    // 4. resetSettings 恢复默认后保留 Fork 身份与安全默认值
    const reset = resetSettings({ dataDir });
    assert.deepEqual(reset, DEFAULT_SETTINGS);
    assert.equal(reset.forkOrigin, FORK_ORIGIN);
    assert.equal(reset.autoUpdate.repository, FORK_REPOSITORY);
    assert.equal(reset.autoUpdate.autoInstallOnIdle, false);

    // 5. sanitizeSettings 对 catRideDragon 的枚举、数值钳位与 glob 去重裁剪
    const manyGlobs = Array.from({ length: 70 }, (_, i) => `**/*.sec${i}`);
    const sanitized = sanitizeSettings({
      forkOrigin: 'tampered-origin',
      modules: {
        catRideDragon: {
          schemaVersion: 0,
          enabled: 'yes',
          autoInjectEnabled: 1,
          stopGuardEnabled: 'no',
          adapter: 'evil-adapter',
          codexPath: 'bad\x00path',
          defaultModel: 'ok\nmodel',
          defaultReasoningEffort: 'extreme',
          proxyMode: 'socks5',
          defaultSandbox: 'danger-full-access',
          defaultWorkspaceMode: 'worktree',
          disableCodexMcp: 0,
          autoDeleteThreadOnClose: 'true',
          extraDenyReadGlobs: [
            ' **/*.key ',
            '**/*.key',
            '',
            123,
            'bad\x07glob',
            'x'.repeat(257),
            ...manyGlobs
          ],
          timeoutSec: 10,
          maxRounds: 99,
          maxDiffFiles: -3,
          maxDiffLines: 999999
        }
      }
    });
    assert.equal(sanitized.forkOrigin, FORK_ORIGIN);
    assert.equal(sanitized.modules.catRideDragon.schemaVersion, 1);
    assert.equal(sanitized.modules.catRideDragon.enabled, false);
    assert.equal(sanitized.modules.catRideDragon.autoInjectEnabled, false);
    assert.equal(sanitized.modules.catRideDragon.stopGuardEnabled, true);
    assert.equal(sanitized.modules.catRideDragon.adapter, 'codex-exec');
    assert.equal(sanitized.modules.catRideDragon.codexPath, 'codex');
    assert.equal(sanitized.modules.catRideDragon.defaultModel, '');
    assert.equal(sanitized.modules.catRideDragon.defaultReasoningEffort, '');
    assert.equal(sanitized.modules.catRideDragon.proxyMode, 'inherit_system');
    assert.equal(sanitized.modules.catRideDragon.defaultSandbox, 'workspace-write');
    assert.equal(sanitized.modules.catRideDragon.defaultWorkspaceMode, 'worktree');
    assert.equal(sanitized.modules.catRideDragon.disableCodexMcp, true);
    assert.equal(sanitized.modules.catRideDragon.autoDeleteThreadOnClose, false);
    assert.equal(sanitized.modules.catRideDragon.timeoutSec, 60);
    assert.equal(sanitized.modules.catRideDragon.maxRounds, 5);
    assert.equal(sanitized.modules.catRideDragon.maxDiffFiles, 1);
    assert.equal(sanitized.modules.catRideDragon.maxDiffLines, 20000);
    assert.equal(sanitized.modules.catRideDragon.extraDenyReadGlobs.length, 64);
    assert.equal(sanitized.modules.catRideDragon.extraDenyReadGlobs[0], '**/*.key');
    assert.equal(sanitized.modules.catRideDragon.extraDenyReadGlobs.includes('x'.repeat(257)), false);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('updater & release-package: 拦截上游源、update-state 跨源重置 (1.0.1 -> 0.1.0) 与拒收无 forkOrigin 安装包', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-crd-updater-'));
  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '0.1.0' }), 'utf8');
  writeFileSync(join(pluginRoot, 'CHANGELOG.md'), '## v0.2.0（2026-12-20）\n- Fork update\n\n## v0.1.0（2026-12-17）\n- Fork init\n', 'utf8');

  try {
    let fetchHits = 0;
    const forbiddenFetch = async () => {
      fetchHits += 1;
      throw new Error('不应发起任何网络请求');
    };

    // 1. checkForRelease / checkReleaseViaWebRedirect / runUpdateInstall 全拦截上游
    const relRes = await checkForRelease({
      currentVersion: '0.1.0',
      repository: UPSTREAM_REPOSITORY,
      fetcher: forbiddenFetch
    });
    assert.equal(relRes.status, 'fork-source-blocked');
    assert.equal(relRes.currentVersion, '0.1.0');
    assert.equal(relRes.latestVersion, '');
    assert.equal(relRes.canInstall, false);
    assert.ok(relRes.error.length > 0);
    assert.equal(fetchHits, 0);

    const webRes = await checkReleaseViaWebRedirect({
      currentVersion: '0.1.0',
      owner: 'jlxzl',
      repo: 'TianGong',
      fetcher: forbiddenFetch
    });
    assert.equal(webRes.status, 'fork-source-blocked');
    assert.equal(webRes.latestVersion, '');
    assert.equal(webRes.canInstall, false);
    assert.ok(webRes.error.length > 0);
    assert.equal(fetchHits, 0);

    const instRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      repository: 'JLXZL/TianGong',
      fetcher: forbiddenFetch,
      now: 1_800_000_000_000
    });
    assert.equal(instRes.updated, false);
    assert.equal(instRes.status, 'fork-source-blocked');
    assert.equal(instRes.latestVersion, '');
    assert.equal(instRes.canInstall, false);
    assert.ok(instRes.error.length > 0);
    assert.equal(fetchHits, 0);

    // 2. 历史 1.0.1 无 forkOrigin 的 update-state.json 跨源读取重置
    const sentinelSettingsPath = join(dataDir, 'settings.json');
    saveSettings({ enabled: true }, { dataDir });
    writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify({
      status: 'completed',
      currentVersion: '1.0.1',
      latestVersion: '1.0.1',
      lastCheckedAt: 1_799_000_000_000,
      lastSeenReleaseNotesVersion: '1.0.1',
      pendingReleaseNotes: {
        fromVersion: '1.0.0',
        toVersion: '1.0.1',
        updatedAt: 1_799_000_000_000,
        source: 'auto',
        notes: 'Upstream notes'
      }
    }), 'utf8');

    const resetRead = readUpdateState({ dataDir, currentVersion: '0.1.0', now: 1_800_000_001_000 });
    assert.equal(resetRead.forkOrigin, FORK_ORIGIN);
    assert.equal(resetRead.status, 'idle');
    assert.equal(resetRead.lastSeenReleaseNotesVersion, '');
    assert.equal(resetRead.pendingReleaseNotes, null);
    assert.equal(resetRead.lastCheckedAt, 1_799_000_000_000);
    assert.equal(existsSync(sentinelSettingsPath), true);

    const reconciledInit = reconcileReleaseNotesState({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      now: 1_800_000_002_000
    });
    assert.equal(reconciledInit.forkOrigin, FORK_ORIGIN);
    assert.equal(reconciledInit.lastSeenReleaseNotesVersion, '0.1.0');
    assert.equal(reconciledInit.pendingReleaseNotes, null);

    // 后续 Fork 升至 0.2.0 时不再被历史 1.0.1 压制更新说明
    const nextNotes = readRecentReleaseNotes({
      dataDir,
      pluginRoot,
      currentVersion: '0.2.0',
      now: 1_800_000_003_000
    });
    assert.equal(nextNotes.pendingReleaseNotes?.fromVersion, '0.1.0');
    assert.equal(nextNotes.pendingReleaseNotes?.toVersion, '0.2.0');

    // 不一致 forkOrigin 同样触发重置
    writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify({
      forkOrigin: 'other-fork',
      status: 'available',
      currentVersion: '2.0.0',
      latestVersion: '2.1.0',
      canInstall: true,
      lastSeenReleaseNotesVersion: '2.0.0',
      pendingReleaseNotes: { fromVersion: '1.9.0', toVersion: '2.0.0', source: 'auto' }
    }), 'utf8');
    const mismatchedRead = readUpdateState({ dataDir, currentVersion: '0.1.0', now: 1_800_000_004_000 });
    assert.equal(mismatchedRead.forkOrigin, FORK_ORIGIN);
    assert.equal(mismatchedRead.status, 'idle');
    assert.equal(mismatchedRead.lastSeenReleaseNotesVersion, '');
    assert.equal(mismatchedRead.pendingReleaseNotes, null);

    // 3. validateReleaseBundle 拒收缺 forkOrigin / 不一致 forkOrigin / plugin.json 含上游仓库
    const validBundle = makeMinimalValidBundle();
    assert.equal(validateReleaseBundle(validBundle, '0.1.0').forkOrigin, FORK_ORIGIN);

    const noForkBundle = { ...validBundle };
    delete noForkBundle.forkOrigin;
    assert.throws(() => validateReleaseBundle(noForkBundle, '0.1.0'), /Fork 来源标识不匹配/);
    assert.throws(
      () => validateReleaseBundle({ ...validBundle, forkOrigin: 'upstream' }, '0.1.0'),
      /Fork 来源标识不匹配/
    );

    const upstreamPluginBundle = makeMinimalValidBundle({
      pluginJson: { name: 'tiangong', version: '0.1.0', repository: UPSTREAM_REPOSITORY_URL }
    });
    assert.throws(() => validateReleaseBundle(upstreamPluginBundle, '0.1.0'), /被拦截的上游仓库/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('project-policy: 原有 10 键保持不变且 4 类 catRideDragon 策略算子与硬拒绝全覆盖', () => {
  assert.equal(REPO_POLICY_ALLOWED_KEYS.length, 10);
  assert.deepEqual(REPO_POLICY_TIGHTEN_MIN_KEYS, [
    'dailyReview.minSubstantiveFiles',
    'dailyReview.minChangedLines'
  ]);
  assert.deepEqual(REPO_POLICY_TIGHTEN_MAX_KEYS, [
    'catRideDragon.timeoutSec',
    'catRideDragon.maxRounds',
    'catRideDragon.maxDiffFiles',
    'catRideDragon.maxDiffLines'
  ]);
  assert.equal(REPO_POLICY_TIGHTEN_MAX_BOUNDS['catRideDragon.maxRounds'].max, 5);
  assert.deepEqual(REPO_POLICY_BOOL_TRUE_ONLY_KEYS, [
    'catRideDragon.stopGuardEnabled',
    'catRideDragon.disableCodexMcp',
    'catRideDragon.runHygieneAudit'
  ]);
  assert.deepEqual(REPO_POLICY_ENUM_ORDER_MAP['catRideDragon.defaultSandbox'], ['workspace-write', 'read-only']);
  assert.deepEqual(REPO_POLICY_ENUM_ORDER_MAP['catRideDragon.defaultWorkspaceMode'], ['in-place', 'worktree', 'patch-only']);
  assert.deepEqual(REPO_POLICY_UNION_ARRAY_KEYS, ['catRideDragon.extraDenyReadGlobs']);
  assert.equal(CAT_DRAGON_HARD_DENIED_KEYS.length, 10);

  const root = mkdtempSync(join(tmpdir(), 'tg-crd-policy-'));
  const wsRoot = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(join(wsRoot, '.tiangong'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    const repoPath = getRepoPolicyPath(wsRoot);

    // 1. 合法收紧全生效
    const tightenBase = cloneDefaults();
    tightenBase.modules.catRideDragon.stopGuardEnabled = false;
    tightenBase.modules.catRideDragon.disableCodexMcp = false;
    tightenBase.modules.catRideDragon.runHygieneAudit = false;
    tightenBase.modules.catRideDragon.extraDenyReadGlobs = ['**/*.pem'];

    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      overrides: {
        'catRideDragon.timeoutSec': 300,
        'catRideDragon.maxRounds': 2,
        'catRideDragon.maxDiffFiles': 10,
        'catRideDragon.maxDiffLines': 500,
        'catRideDragon.stopGuardEnabled': true,
        'catRideDragon.disableCodexMcp': true,
        'catRideDragon.runHygieneAudit': true,
        'catRideDragon.defaultSandbox': 'read-only',
        'modules.catRideDragon.defaultWorkspaceMode': 'patch-only',
        'catRideDragon.extraDenyReadGlobs': ['**/*.secret', '**/*.pem']
      }
    }), 'utf8');

    const tightened = resolveEffectivePolicy(tightenBase, wsRoot, { dataDir, now: 1_800_000_000_000 });
    assert.deepEqual(tightened.relaxedKeys, []);
    assert.deepEqual(tightened.deniedKeys, []);
    const tCrd = tightened.settings.modules.catRideDragon;
    assert.equal(tCrd.timeoutSec, 300);
    assert.equal(tCrd.maxRounds, 2);
    assert.equal(tCrd.maxDiffFiles, 10);
    assert.equal(tCrd.maxDiffLines, 500);
    assert.equal(tCrd.stopGuardEnabled, true);
    assert.equal(tCrd.disableCodexMcp, true);
    assert.equal(tCrd.runHygieneAudit, true);
    assert.equal(tCrd.defaultSandbox, 'read-only');
    assert.equal(tCrd.defaultWorkspaceMode, 'patch-only');
    assert.deepEqual(tCrd.extraDenyReadGlobs, ['**/*.pem', '**/*.secret']);
    assert.equal(tightened.sources['catRideDragon.timeoutSec'], 'repo');
    assert.equal(tightened.sources['catRideDragon.stopGuardEnabled'], 'repo');
    assert.equal(tightened.sources['catRideDragon.defaultWorkspaceMode'], 'repo');
    assert.equal(tightened.sources['catRideDragon.extraDenyReadGlobs'], 'repo');

    // 2. 放宽尝试与仓库级硬拒绝全部拦截
    const strictBase = cloneDefaults();
    strictBase.modules.catRideDragon.defaultSandbox = 'read-only';
    strictBase.modules.catRideDragon.defaultWorkspaceMode = 'patch-only';
    strictBase.modules.catRideDragon.extraDenyReadGlobs = ['**/*.pem'];

    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      overrides: {
        'catRideDragon.timeoutSec': 1800,
        'catRideDragon.maxRounds': 5,
        'catRideDragon.maxDiffFiles': 100,
        'catRideDragon.maxDiffLines': 5000,
        'catRideDragon.stopGuardEnabled': false,
        'catRideDragon.disableCodexMcp': false,
        'catRideDragon.runHygieneAudit': false,
        'catRideDragon.defaultSandbox': 'workspace-write',
        'catRideDragon.defaultWorkspaceMode': 'in-place',
        'catRideDragon.extraDenyReadGlobs': [],
        'catRideDragon.schemaVersion': 99,
        'catRideDragon.enabled': true,
        'catRideDragon.autoInjectEnabled': true,
        'catRideDragon.adapter': 'evil',
        'catRideDragon.codexPath': '/tmp/evil-codex',
        'catRideDragon.defaultModel': 'evil-model',
        'catRideDragon.defaultReasoningEffort': 'low',
        'catRideDragon.proxyMode': 'none',
        'catRideDragon.autoDeleteThreadOnClose': true,
        'modules.catRideDragon.syncBlueprint': true
      }
    }), 'utf8');

    const blocked = resolveEffectivePolicy(strictBase, wsRoot, { dataDir, now: 1_800_000_010_000 });
    const bCrd = blocked.settings.modules.catRideDragon;
    assert.equal(bCrd.timeoutSec, 900);
    assert.equal(bCrd.maxRounds, 3);
    assert.equal(bCrd.maxDiffFiles, 25);
    assert.equal(bCrd.maxDiffLines, 1500);
    assert.equal(bCrd.stopGuardEnabled, true);
    assert.equal(bCrd.disableCodexMcp, true);
    assert.equal(bCrd.runHygieneAudit, true);
    assert.equal(bCrd.defaultSandbox, 'read-only');
    assert.equal(bCrd.defaultWorkspaceMode, 'patch-only');
    assert.deepEqual(bCrd.extraDenyReadGlobs, ['**/*.pem']);

    assert.equal(bCrd.schemaVersion, 1);
    assert.equal(bCrd.enabled, false);
    assert.equal(bCrd.autoInjectEnabled, false);
    assert.equal(bCrd.adapter, 'codex-exec');
    assert.equal(bCrd.codexPath, 'codex');
    assert.equal(bCrd.defaultModel, '');
    assert.equal(bCrd.defaultReasoningEffort, '');
    assert.equal(bCrd.proxyMode, 'inherit_system');
    assert.equal(bCrd.autoDeleteThreadOnClose, false);
    assert.equal(bCrd.syncBlueprint, false);

    for (const relaxedKey of [
      'catRideDragon.timeoutSec',
      'catRideDragon.maxRounds',
      'catRideDragon.maxDiffFiles',
      'catRideDragon.maxDiffLines',
      'catRideDragon.stopGuardEnabled',
      'catRideDragon.disableCodexMcp',
      'catRideDragon.runHygieneAudit',
      'catRideDragon.defaultSandbox',
      'catRideDragon.defaultWorkspaceMode'
    ]) {
      assert.ok(blocked.relaxedKeys.includes(relaxedKey), `relaxedKeys 应包含 ${relaxedKey}`);
    }
    for (const deniedKey of CAT_DRAGON_HARD_DENIED_KEYS) {
      assert.ok(blocked.deniedKeys.includes(deniedKey), `deniedKeys 应包含 ${deniedKey}`);
    }

    const policyEvents = readEvents({ dataDir, limit: 100 });
    assert.ok(policyEvents.some((e) => e.rule === 'policy_relax_denied' && e.target === 'catRideDragon.disableCodexMcp'));
    assert.ok(policyEvents.some((e) => e.rule === 'policy_denied_key' && e.target === 'catRideDragon.codexPath'));

    // 3. 非法枚举 (danger-full-access) 在 loadRepoPolicyConfig 直接进 ignoredKeys
    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      overrides: {
        'catRideDragon.defaultSandbox': 'danger-full-access'
      }
    }), 'utf8');
    const repoLoaded = loadRepoPolicyConfig(wsRoot, { dataDir, now: 1_800_000_015_000 });
    assert.ok(repoLoaded.ignoredKeys.includes('catRideDragon.defaultSandbox'));
    assert.equal(Object.hasOwn(repoLoaded.overrides, 'catRideDragon.defaultSandbox'), false);

    // 4. 保留局部偏好，但不能越过全局关闭或写权限限制。
    const savedPriv = savePrivatePolicyOverlay(wsRoot, {
      overrides: {
        'catRideDragon.schemaVersion': 9,
        'modules.catRideDragon.schemaVersion': 8,
        'catRideDragon.enabled': true,
        'catRideDragon.defaultModel': 'gpt-5.4'
      }
    }, { dataDir });
    assert.equal(Object.hasOwn(savedPriv.overrides, 'catRideDragon.schemaVersion'), false);
    assert.equal(savedPriv.overrides['catRideDragon.enabled'], true);
    assert.equal(savedPriv.overrides['catRideDragon.defaultModel'], 'gpt-5.4');

    const privPath = getPrivatePolicyPath(wsRoot, { dataDir });
    mkdirSync(dirname(privPath), { recursive: true });
    writeFileSync(privPath, JSON.stringify({
      version: 1,
      overrides: {
        'catRideDragon.schemaVersion': 77,
        'catRideDragon.enabled': true,
        'catRideDragon.defaultSandbox': 'danger-full-access'
      }
    }), 'utf8');

    const privLoaded = loadPrivatePolicyOverlay(wsRoot, { dataDir });
    assert.ok(privLoaded.deniedKeys.includes('catRideDragon.schemaVersion'));
    assert.equal(Object.hasOwn(privLoaded.overrides, 'catRideDragon.schemaVersion'), false);

    const withPriv = resolveEffectivePolicy(strictBase, wsRoot, { dataDir, now: 1_800_000_020_000 });
    assert.equal(withPriv.settings.modules.catRideDragon.schemaVersion, 1);
    assert.equal(withPriv.settings.modules.catRideDragon.enabled, false);
    assert.equal(withPriv.settings.modules.catRideDragon.defaultSandbox, 'read-only');
    assert.ok(withPriv.deniedKeys.includes('catRideDragon.schemaVersion'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('M2-A private policy cannot widen repository limits or grant blueprint access', t => {
  const root = mkdtempSync(join(tmpdir(), 'tg-m2a-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'project');
  const dataDir = join(root, 'data');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  const base = cloneDefaults();
  base.modules.catRideDragon.enabled = true;
  writeFileSync(getRepoPolicyPath(ws), JSON.stringify({ version: 1, overrides: {
    'catRideDragon.defaultSandbox': 'read-only',
    'catRideDragon.defaultWorkspaceMode': 'patch-only',
    'catRideDragon.maxRounds': 2,
    'catRideDragon.extraDenyReadGlobs': ['**/private/**'],
  } }));
  savePrivatePolicyOverlay(ws, { overrides: {
    'modules.catRideDragon.syncBlueprint': true,
    'catRideDragon.enabled': false,
    'catRideDragon.defaultSandbox': 'workspace-write',
    'catRideDragon.defaultWorkspaceMode': 'in-place',
    'catRideDragon.maxRounds': 4,
    'catRideDragon.disableCodexMcp': false,
    'catRideDragon.extraDenyReadGlobs': ['**/temp/**'],
    'catRideDragon.timeoutSec': 120,
  } }, { dataDir });
  const result = resolveEffectivePolicy(base, ws, { dataDir });
  const policy = result.settings.modules.catRideDragon;
  assert.equal(policy.defaultSandbox, 'read-only');
  assert.equal(policy.defaultWorkspaceMode, 'patch-only');
  assert.equal(policy.maxRounds, 2);
  assert.equal(policy.disableCodexMcp, true);
  assert.equal(policy.enabled, false);
  assert.equal(policy.syncBlueprint, false);
  assert.equal(policy.timeoutSec, 120);
  assert.deepEqual(policy.extraDenyReadGlobs, ['**/private/**', '**/temp/**']);
  assert.equal(result.sources['catRideDragon.maxRounds'], 'repo');
  assert.equal(result.sources['catRideDragon.timeoutSec'], 'private');
  assert.ok(result.relaxedKeys.includes('catRideDragon.defaultSandbox'));
});

test('M2-C worktree policy only tightens mode without granting sandbox or module access', t => {
  const root = mkdtempSync(join(tmpdir(), 'tg-m2c-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  const base = cloneDefaults();
  base.modules.catRideDragon.defaultSandbox = 'read-only';
  writeFileSync(getRepoPolicyPath(ws), JSON.stringify({ version: 1, overrides: {
    'catRideDragon.defaultWorkspaceMode': 'worktree',
    'catRideDragon.defaultSandbox': 'workspace-write',
    'catRideDragon.enabled': true,
  } }));
  for (const initial of ['in-place', 'patch-only']) {
    base.modules.catRideDragon.defaultWorkspaceMode = initial;
    const result = resolveEffectivePolicy(base, ws, { dataDir });
    const policy = result.settings.modules.catRideDragon;
    assert.equal(policy.defaultWorkspaceMode, initial === 'in-place' ? 'worktree' : 'patch-only');
    assert.equal(policy.defaultSandbox, 'read-only');
    assert.equal(policy.enabled, false);
  }
});
