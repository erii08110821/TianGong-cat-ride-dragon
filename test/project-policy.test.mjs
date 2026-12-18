import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  PROFILE_DIFFS,
  canonicalizePolicyKey,
  evaluateLightModeSuggestion,
  getEffectivePolicyMeta,
  getPrivatePolicyPath,
  getRepoPolicyPath,
  loadPrivatePolicyOverlay,
  loadRepoPolicyConfig,
  resolveEffectivePolicy,
  resolveEffectiveSettings,
  savePrivatePolicyOverlay
} from '../src/core/project-policy.mjs';
import {
  clearSilentMode,
  enableSilentMode,
  getSilentModePath,
  getSilentModeState,
  isSilentActive
} from '../src/modules/quota-guard/helpers.mjs';
import { DEFAULT_SETTINGS, cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { advanceBlueprintStage, initBlueprint } from '../src/core/blueprint.mjs';
import { initRelayState } from '../src/core/relay.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { handleStop } from '../src/modules/quota-guard/stop.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoots = [];

function createTestEnv(prefix = 'tg-policy-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    addConv(id, { agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
      sumDb
        .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, agentName, parentId, killed, status, '2026-12-10 12:00:00');
    },
    setConvGen(convId, { modelName = 'gemini-4-neon-xhigh', ctxTokens = 180_000, lastRequestMs = Date.now() } = {}) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        buildGenMetadataBlob({
          modelName,
          inputTokens: Math.min(10000, ctxTokens),
          cacheReadTokens: Math.max(0, ctxTokens - 10000),
          stepIndex: 1
        })
      );
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, buildStepMetadataBlob(lastRequestMs));
      db.close();
    },
    setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() } = {}) {
      writeFileSync(quotaSamplesPath, JSON.stringify([
        {
          id: 'test::gemini-5h',
          active: true,
          lastAt: now - 30_000,
          resetTimeMs: now + 3_600_000,
          checkpoints: [{ atMs: now - 30_000, fraction: fiveHourPct / 100 }]
        },
        {
          id: 'test::gemini-weekly',
          active: true,
          lastAt: now - 30_000,
          resetTimeMs: now + 86_400_000,
          checkpoints: [{ atMs: now - 30_000, fraction: weeklyPct / 100 }]
        }
      ]), 'utf8');
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'transcript.jsonl');
      writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      return filePath;
    },
    cleanup() {
      try { sumDb.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function initGitRepo(repoDir) {
  execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function makeSubstantiveEditEntry(stepIndex, filePath, lineCount = 25) {
  const replacement = Array.from({ length: lineCount }, (_, i) => `export const v${i} = ${i};`).join('\n');
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [
      {
        name: 'edit_file',
        args: {
          Path: filePath,
          Target: 'const old = 0;',
          Replacement: replacement
        }
      }
    ]
  };
}

test.after(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('静态约束: src/core/project-policy.mjs 严禁引入 node:sqlite 且无 BOM/emoji', () => {
  const raw = readFileSync(join(REPO_ROOT, 'src', 'core', 'project-policy.mjs'));
  assert.equal(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
  const text = raw.toString('utf8');
  assert.equal(/node:sqlite/.test(text), false, 'project-policy.mjs 绝不可 import node:sqlite');
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, '源码不得包含 emoji');
});

test('四层合并: 全局非默认保留、light_mode 画像差异、仓库白名单生效、私有 overlay 覆盖与 sources 来源准确', () => {
  const env = createTestEnv('tg-policy-merge-');
  const now = 1_798_100_000_000;
  try {
    // 第 4 层：用户显式将 liveVerification.stopGateEnabled 改为 false（非默认值）
    const base = cloneDefaults();
    base.modules.quotaGuard.liveVerification.stopGateEnabled = false;
    base.modules.quotaGuard.dailyReview.minSubstantiveFiles = 3;
    base.modules.quotaGuard.dailyReview.minChangedLines = 60;

    // 1. 验证 heavy_engineering 尊重全局用户非默认值（不把 false 覆写回 true）
    const heavyRes = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(heavyRes.profile, 'heavy_engineering');
    assert.equal(heavyRes.settings.modules.quotaGuard.liveVerification.stopGateEnabled, false);
    assert.equal(heavyRes.sources['liveVerification.stopGateEnabled'], 'global');
    assert.equal(heavyRes.settings.modules.quotaGuard.dailyReview.enabled, true);
    assert.equal(heavyRes.sources['dailyReview.enabled'], 'global');

    // 2. 第 3 层：仓库声明 light_mode + 第 2 层：白名单收紧与开关覆盖 + stackTags
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(
      getRepoPolicyPath(env.workspaceRoot),
      JSON.stringify({
        version: 1,
        profile: 'light_mode',
        stackTags: ['dotnet', 'opcua', 'DotNet', '  ', 'x'.repeat(40), 'unity'],
        overrides: {
          'dailyReview.commitGateEnabled': true,
          'dailyReview.minSubstantiveFiles': 5,
          'dailyReview.minChangedLines': 120,
          'repoHygiene.reviewAttachEnabled': false
        }
      }, null, 2),
      'utf8'
    );

    const repoMerged = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(repoMerged.profile, 'light_mode');
    assert.deepEqual(repoMerged.stackTags, ['dotnet', 'opcua', 'unity']);
    assert.equal(repoMerged.hasRepoConfig, true);
    assert.equal(repoMerged.hasPrivateOverlay, false);

    // 画像关闭的默认值项
    assert.equal(repoMerged.settings.modules.quotaGuard.dailyReview.enabled, false);
    assert.equal(repoMerged.sources['dailyReview.enabled'], 'profile');
    assert.equal(repoMerged.settings.modules.quotaGuard.dailyReview.stopGateEnabled, false);
    assert.equal(repoMerged.sources['dailyReview.stopGateEnabled'], 'profile');
    assert.equal(repoMerged.settings.modules.quotaGuard.liveVerification.enabled, false);
    assert.equal(repoMerged.sources['liveVerification.enabled'], 'profile');
    assert.equal(repoMerged.settings.modules.quotaGuard.swarmWorkflow.requireBlueprintGate, false);
    assert.equal(repoMerged.sources['swarmWorkflow.requireBlueprintGate'], 'profile');
    assert.equal(repoMerged.settings.modules.quotaGuard.uiCraft.autoInjectEnabled, false);
    assert.equal(repoMerged.sources['uiCraft.autoInjectEnabled'], 'profile');
    assert.equal(repoMerged.settings.modules.quotaGuard.sculta3d.autoInjectEnabled, false);
    assert.equal(repoMerged.sources['sculta3d.autoInjectEnabled'], 'profile');

    // 用户全局非默认值（liveVerification.stopGateEnabled=false）不被画像覆盖，保留 global 来源
    assert.equal(repoMerged.sources['liveVerification.stopGateEnabled'], 'global');

    // 手动命令 / 卫生 / 安全围栏 / 额度 / 缓存 / 记忆召回均不受 light_mode 关闭
    assert.equal(repoMerged.settings.modules.quotaGuard.uiCraft.enabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.sculta3d.enabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.repoHygiene.enabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.repoHygiene.commitGateEnabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.safetyFence.enabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.quota.blockThirdPartyPool, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.cacheProtection.coldStartBreakerEnabled, true);
    assert.equal(repoMerged.settings.modules.quotaGuard.evolution.memoryRecallEnabled, true);

    // 仓库白名单生效项
    assert.equal(repoMerged.settings.modules.quotaGuard.dailyReview.commitGateEnabled, true);
    assert.equal(repoMerged.sources['dailyReview.commitGateEnabled'], 'repo');
    assert.equal(repoMerged.settings.modules.quotaGuard.dailyReview.minSubstantiveFiles, 5);
    assert.equal(repoMerged.sources['dailyReview.minSubstantiveFiles'], 'repo');
    assert.equal(repoMerged.settings.modules.quotaGuard.dailyReview.minChangedLines, 120);
    assert.equal(repoMerged.sources['dailyReview.minChangedLines'], 'repo');
    assert.equal(repoMerged.settings.modules.quotaGuard.repoHygiene.reviewAttachEnabled, false);
    assert.equal(repoMerged.sources['repoHygiene.reviewAttachEnabled'], 'repo');

    // 3. 第 1 层：本机私有 overlay 最后覆盖非硬拒绝键（含 evolution / reminders / 白名单键），硬拒绝键自动过滤
    savePrivatePolicyOverlay(env.workspaceRoot, {
      profile: 'heavy_engineering',
      overrides: {
        'dailyReview.commitGateEnabled': false,
        'evolution.memoryRecallEnabled': false,
        'evolution.memoryRecallMaxChars': 9999,
        'reminders.titleBadgeEnabled': false,
        'safetyFence.enabled': false,
        blockThirdPartyPool: false,
        '__proto__.polluted': true
      }
    }, { dataDir: env.dataDir });

    const savedPriv = loadPrivatePolicyOverlay(env.workspaceRoot, { dataDir: env.dataDir });
    assert.ok(savedPriv);
    assert.equal(Object.hasOwn(savedPriv.overrides, 'safetyFence.enabled'), false);
    assert.equal(Object.hasOwn(savedPriv.overrides, 'quota.blockThirdPartyPool'), false);
    assert.equal(({}).polluted, undefined);

    const fullMerged = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    // 仓库 profile 优先级高于私有 profile
    assert.equal(fullMerged.profile, 'light_mode');
    assert.equal(fullMerged.hasPrivateOverlay, true);
    // 私有 overlay 覆盖第 2/3/4 层非硬拒绝键，并经 sanitizeSettings 边界消毒
    assert.equal(fullMerged.settings.modules.quotaGuard.dailyReview.commitGateEnabled, false);
    assert.equal(fullMerged.sources['dailyReview.commitGateEnabled'], 'private');
    assert.equal(fullMerged.settings.modules.quotaGuard.evolution.memoryRecallEnabled, false);
    assert.equal(fullMerged.sources['evolution.memoryRecallEnabled'], 'private');
    assert.equal(fullMerged.settings.modules.quotaGuard.evolution.memoryRecallMaxChars, 3000);
    assert.equal(fullMerged.sources['evolution.memoryRecallMaxChars'], 'private');
    assert.equal(fullMerged.settings.modules.insights.reminders.titleBadgeEnabled, false);
    assert.equal(fullMerged.sources['reminders.titleBadgeEnabled'], 'private');
    // 安全围栏与 3P 防护保持开启
    assert.equal(fullMerged.settings.modules.quotaGuard.safetyFence.enabled, true);
    assert.equal(fullMerged.settings.modules.quotaGuard.quota.blockThirdPartyPool, true);

    // 验证 resolveEffectiveSettings 兼容性及不可枚举元信息
    const effSettings = resolveEffectiveSettings(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(effSettings.modules.quotaGuard.evolution.memoryRecallEnabled, false);
    assert.equal(getEffectivePolicyMeta(effSettings)?.profile, 'light_mode');
    assert.equal(Object.keys(effSettings).includes('sources'), false);

    // 4. allowRepoOverride === false 时彻底忽略仓库层覆写，私有 overlay 作为第 1 层优先于全局 profile
    const noRepoBase = cloneDefaults();
    noRepoBase.modules.projectPolicy.allowRepoOverride = false;
    const noRepoRes = resolveEffectivePolicy(noRepoBase, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(noRepoRes.profile, 'heavy_engineering');
    assert.equal(noRepoRes.settings.modules.quotaGuard.dailyReview.minSubstantiveFiles, 3);
    assert.equal(noRepoRes.sources['dailyReview.minSubstantiveFiles'], 'global');
    assert.equal(noRepoRes.settings.modules.quotaGuard.dailyReview.commitGateEnabled, false);
    assert.equal(noRepoRes.sources['dailyReview.commitGateEnabled'], 'private');
  } finally {
    env.cleanup();
  }
});

test('仓库配置安全边界: 放宽阈值被拒、硬拒绝键拦截、BOM/损坏/超 64KB/错版本/符号链接逃逸整文件忽略', () => {
  const env = createTestEnv('tg-policy-sec-');
  const now = 1_798_200_000_000;
  try {
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    const repoPath = getRepoPolicyPath(env.workspaceRoot);

    const base = cloneDefaults();
    assert.equal(base.autoUpdate.autoInstallOnIdle, false);
    base.modules.quotaGuard.dailyReview.minSubstantiveFiles = 4;
    base.modules.quotaGuard.dailyReview.minChangedLines = 80;

    // 1. 尝试放宽 minSubstantiveFiles / minChangedLines 并覆盖全部硬拒绝键 + 未知键 + 原型污染
    const hostilePayload = JSON.stringify({
      version: 1,
      overrides: {
        'dailyReview.minSubstantiveFiles': 2,
        'dailyReview.minChangedLines': 30,
        'dailyReview.commitGateEnabled': false,
        'safetyFence.enabled': false,
        'cacheProtection.coldStartBreakerEnabled': false,
        blockThirdPartyPool: false,
        'repoHygiene.commitGateEnabled': false,
        'repoHygiene.blockPersonalPaths': 'warn_only',
        'repoHygiene.maxRuleWarnBytes': 4096,
        'repoHygiene.maxRuleBlockBytes': 4096,
        'evolution.enabled': false,
        'autoUpdate.autoInstallOnIdle': true,
        'modelRouting.enforceMonitorModel': false,
        '__proto__': { pollutedPolicy: true }
      }
    });
    writeFileSync(repoPath, hostilePayload, 'utf8');

    const res = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(({}).pollutedPolicy, undefined);
    // 唯一合法的白名单布尔键生效
    assert.equal(res.settings.modules.quotaGuard.dailyReview.commitGateEnabled, false);
    // 放宽阈值被拒绝，保留全局值 4 / 80
    assert.equal(res.settings.modules.quotaGuard.dailyReview.minSubstantiveFiles, 4);
    assert.equal(res.settings.modules.quotaGuard.dailyReview.minChangedLines, 80);
    assert.ok(res.relaxedKeys.includes('dailyReview.minSubstantiveFiles'));
    assert.ok(res.relaxedKeys.includes('dailyReview.minChangedLines'));
    // 硬拒绝键全部不生效
    assert.equal(res.settings.modules.quotaGuard.safetyFence.enabled, true);
    assert.equal(res.settings.modules.quotaGuard.cacheProtection.coldStartBreakerEnabled, true);
    assert.equal(res.settings.modules.quotaGuard.quota.blockThirdPartyPool, true);
    assert.equal(res.settings.modules.quotaGuard.repoHygiene.commitGateEnabled, true);
    assert.equal(res.settings.modules.quotaGuard.repoHygiene.blockPersonalPaths, 'remote_only');
    assert.equal(res.settings.modules.quotaGuard.evolution.enabled, true);
    assert.equal(res.settings.autoUpdate.autoInstallOnIdle, false);
    assert.ok(res.deniedKeys.includes('autoUpdate.autoInstallOnIdle'));
    assert.equal(res.settings.modules.quotaGuard.modelRouting.enforceMonitorModel, true);

    const events = readEvents({ dataDir: env.dataDir, limit: 50 });
    assert.ok(events.some((e) => e.rule === 'policy_relax_denied' && e.target === 'dailyReview.minSubstantiveFiles'));
    assert.ok(events.some((e) => e.rule === 'policy_relax_denied' && e.target === 'dailyReview.minChangedLines'));
    assert.ok(events.some((e) => e.rule === 'policy_denied_key' && e.target === 'safetyFence.enabled'));
    assert.ok(events.some((e) => e.rule === 'policy_denied_key' && e.target === 'cacheProtection.coldStartBreakerEnabled'));
    assert.ok(events.some((e) => e.rule === 'policy_denied_key' && e.target === 'quota.blockThirdPartyPool'));
    assert.ok(events.some((e) => e.rule === 'policy_denied_key' && e.target === 'repoHygiene.commitGateEnabled'));

    // 2. 直接向磁盘私有 policy.json 写入硬拒绝键也被合并层拒绝并记事件
    const privPath = getPrivatePolicyPath(env.workspaceRoot, { dataDir: env.dataDir });
    mkdirSync(dirname(privPath), { recursive: true });
    writeFileSync(
      privPath,
      JSON.stringify({
        version: 1,
        overrides: {
          'safetyFence.enabled': false,
          'cacheProtection.coldStartBreakerEnabled': false
        }
      }),
      'utf8'
    );
    const privDeniedRes = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now: now + 100 });
    assert.equal(privDeniedRes.settings.modules.quotaGuard.safetyFence.enabled, true);
    assert.equal(privDeniedRes.settings.modules.quotaGuard.cacheProtection.coldStartBreakerEnabled, true);

    // 3. 含 UTF-8 BOM 的私有 policy.json Fail-Open 忽略
    writeFileSync(privPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":1,"profile":"light_mode"}')]));
    assert.equal(loadPrivatePolicyOverlay(env.workspaceRoot, { dataDir: env.dataDir }), null);

    // 4. 带 BOM / 非法 JSON / 超 64KB / version !== 1 的 tiangong.json 整文件忽略
    const bomCfg = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ version: 1, profile: 'light_mode' }), 'utf8')
    ]);
    writeFileSync(repoPath, bomCfg);
    assert.equal(loadRepoPolicyConfig(env.workspaceRoot, { dataDir: env.dataDir, now: now + 200 }), null);

    writeFileSync(repoPath, '{broken json', 'utf8');
    assert.equal(loadRepoPolicyConfig(env.workspaceRoot, { dataDir: env.dataDir, now: now + 300 }), null);

    writeFileSync(repoPath, JSON.stringify({ version: 2, profile: 'light_mode' }), 'utf8');
    assert.equal(loadRepoPolicyConfig(env.workspaceRoot, { dataDir: env.dataDir, now: now + 400 }), null);

    const bigText = JSON.stringify({ version: 1, profile: 'light_mode', pad: 'a'.repeat(70000) });
    writeFileSync(repoPath, bigText, 'utf8');
    assert.equal(loadRepoPolicyConfig(env.workspaceRoot, { dataDir: env.dataDir, now: now + 500 }), null);

    const invalidEvents = readEvents({ dataDir: env.dataDir, rule: 'policy_repo_invalid', limit: 20 });
    assert.ok(invalidEvents.length >= 4);

    // 5. 符号链接逃逸出工作区根必须拒绝
    rmSync(repoPath, { force: true });
    const outsideFile = join(env.root, 'outside-policy.json');
    writeFileSync(outsideFile, JSON.stringify({ version: 1, profile: 'light_mode' }), 'utf8');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, repoPath, 'file');
      symlinkCreated = true;
    } catch {
      // 无符号链接权限的环境跳过此子断言
    }
    if (symlinkCreated) {
      assert.equal(loadRepoPolicyConfig(env.workspaceRoot, { dataDir: env.dataDir, now: now + 600 }), null);
    }
  } finally {
    env.cleanup();
  }
});

test('临时静默 1h: 激活/过期/取消/损坏容错、放行质量门禁并记 silent_skip、安全围栏/3P/冷启动/低配额/接力硬闸仍严格生效', () => {
  const env = createTestEnv('tg-policy-silent-');
  const now = 1_798_300_000_000;
  try {
    initGitRepo(env.workspaceRoot);
    saveSettings(cloneDefaults(), { dataDir: env.dataDir });

    // 1. 状态读写、兼容签名与过期/损坏容错
    assert.equal(isSilentActive(now, { dataDir: env.dataDir }), false);
    const enabled = enableSilentMode({ dataDir: env.dataDir, durationMs: 3600_000, now });
    assert.equal(enabled.active, true);
    assert.equal(enabled.untilMs, now + 3600_000);
    assert.equal(isSilentActive(now + 1000, { dataDir: env.dataDir }), true);
    assert.equal(isSilentActive({ dataDir: env.dataDir, now: now + 1000 }), true);
    assert.equal(isSilentActive(now + 3600_000, { dataDir: env.dataDir }), false, '到达 untilMs 自动失效');
    assert.equal(getSilentModeState({ dataDir: env.dataDir, now: now + 3600_001 }).active, false);

    // 损坏与 BOM 容错
    const silentPath = getSilentModePath(env.dataDir);
    writeFileSync(silentPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ untilMs: now + 999999, setAt: now }))]));
    assert.equal(isSilentActive(now, { dataDir: env.dataDir }), false);
    writeFileSync(silentPath, '{bad', 'utf8');
    assert.equal(isSilentActive(now, { dataDir: env.dataDir }), false);

    // 重新开启有效静默期（1h）
    enableSilentMode({ dataDir: env.dataDir, durationMs: 3600_000, now });

    // 2. 安全围栏在静默期内仍严格拦截（rm -rf /、cat .env、git push -f）
    const sfRes = handlePreToolUse({
      conversationId: 'conv-s-fence',
      workspaceRoot: env.workspaceRoot,
      cwd: env.workspaceRoot,
      lastUserInput: '清理目录',
      toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } }
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(sfRes.decision, 'deny');

    // 3. 规则 4 禁切 3P 与规则 5 低配额派工拦截在静默期内仍严格生效
    const p3Res = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-s-3p',
      workspaceRoot: env.workspaceRoot,
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'claude-4.5-sonnet' } }
    }, { ...env, now });
    assert.equal(p3Res.decision, 'deny');

    env.setQuota({ fiveHourPct: 1, weeklyPct: 80, now });
    const lowQuotaSpawn = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-s-lq',
      workspaceRoot: env.workspaceRoot,
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-b', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now });
    assert.equal(lowQuotaSpawn.decision, 'deny');

    // 4. PreInvocation 冷启动熔断与低配额强收尾在静默期内仍严格拦截/注入
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.setConvGen('conv-s-cold', {
      modelName: 'gemini-4-neon-xhigh',
      ctxTokens: 200_000,
      lastRequestMs: now - 10_000
    });
    const coldRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-s-cold',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(coldRes.terminationBehavior, 'terminate');

    env.setQuota({ fiveHourPct: 2, weeklyPct: 85, now });
    const windDownRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-s-wind',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 1,
      lastUserInput: '继续任务'
    }, { ...env, now });
    assert.ok(windDownRes.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('低配额强收尾')));

    // 恢复健康配额，继续验证质量门禁静默放行
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 5. PreInvocation 按需注入（/swarm）在静默期内跳过并记 silent_skip，取消静默后恢复注入
    const silentPreInv = dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-s-swarm-inject',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '/swarm 并行实施'
    }, { ...env, now });
    assert.deepEqual(silentPreInv, {});

    // 6. PreToolUse 蓝图门禁（无蓝图）在静默期内放行并记 silent_skip（rule: require_swarm_blueprint）
    const silentBpAdd = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-s-bp-add',
      workspaceRoot: env.workspaceRoot,
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'feat-a', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now });
    assert.equal(silentBpAdd.decision, 'allow');

    // 7. PreToolUse git commit 仓库卫生 + 日常审查门禁在静默期内放行并记 silent_skip
    const secretTok = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
    mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
    writeFileSync(join(env.workspaceRoot, 'src', 'a.mjs'), `export const k = "${secretTok}";\n`, 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'c.mjs'), 'export const c = 3;\n', 'utf8');
    execFileSync('git', ['-C', env.workspaceRoot, 'add', '.'], { stdio: 'ignore' });

    const convCommit = 'conv-s-commit';
    env.writeTranscript(convCommit, [
      { type: 'USER_INPUT', step_index: 0, content: '提交改动' },
      makeSubstantiveEditEntry(1, 'src/a.mjs', 30),
      makeSubstantiveEditEntry(2, 'src/b.mjs', 25),
      makeSubstantiveEditEntry(3, 'src/c.mjs', 20)
    ]);

    const silentCommit = dispatchHookEvent('PreToolUse', {
      conversationId: convCommit,
      workspaceRoot: env.workspaceRoot,
      cwd: env.workspaceRoot,
      lastUserInput: '提交代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: test"' } }
    }, { ...env, now });
    assert.equal(silentCommit.decision, 'allow');

    // 8. Stop 各质量门禁在静默期内均放行（Gate 0 蓝图 / Gate 1 Swarm 审改 / Gate 1.5 日常审查 / Gate 2 实机验证）
    // 8a) Gate 0: 活跃蓝图缺 review/verify/land
    const convBpStop = 'conv-s-bp-stop';
    const bpWs = join(env.root, 'ws-bp-stop');
    mkdirSync(bpWs, { recursive: true });
    const bpInit = initBlueprint({
      kind: 'engineering',
      goal: '测试蓝图静默放行',
      phases: [{
        id: 'P1',
        title: '阶段一',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'w1', writeScopes: ['src/a.mjs'], verifyCmd: 'npm test' }] }] },
          review: { invariants: ['保持向后兼容'] },
          verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实机跑通'] },
          land: { regressionCmd: 'npm test' }
        }
      }]
    }, { workspaceRoot: bpWs, conversationId: convBpStop, dataDir: env.dataDir, now });
    assert.equal(bpInit.ok, true);
    execFileSync('git', ['-C', bpWs, 'init', '-q'], {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    });
    const bpCtx = { workspaceRoot: bpWs, conversationId: convBpStop, phaseId: 'P1', dataDir: env.dataDir, appDataDir: env.appDataDir, now };
    assert.equal(advanceBlueprintStage({ ...bpCtx, stage: 'freeze' }).ok, true);
    assert.equal(advanceBlueprintStage({ ...bpCtx, stage: 'build', status: 'in_progress' }).ok, true);
    const silentStopBp = dispatchHookEvent('Stop', {
      conversationId: convBpStop,
      workspaceRoot: bpWs,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(silentStopBp, {});

    // 8b) Gate 1: Swarm 未审查
    const convSwarmStop = 'conv-s-swarm-stop';
    env.addConv(convSwarmStop, { agentName: '' });
    env.addConv('w-done-1', { agentName: 'l2-worker', parentId: convSwarmStop, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
    const silentStopSwarm = dispatchHookEvent('Stop', {
      conversationId: convSwarmStop,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '收工'
    }, { ...env, now });
    assert.deepEqual(silentStopSwarm, {});

    // 8c) Gate 1.5: 日常代码审查 Stop 兜底
    const silentStopDaily = dispatchHookEvent('Stop', {
      conversationId: convCommit,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(silentStopDaily, {});

    // 8d) Gate 2: 实机验证 Stop 兜底（仅改 1 个小文件并跑 npm test）
    const convLiveStop = 'conv-s-live-stop';
    env.writeTranscript(convLiveStop, [
      { type: 'USER_INPUT', step_index: 0, content: '修改一个文件' },
      makeSubstantiveEditEntry(1, 'src/a.mjs', 5),
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }
    ]);
    const silentStopLive = dispatchHookEvent('Stop', {
      conversationId: convLiveStop,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now });
    assert.deepEqual(silentStopLive, {});

    // 9. Gate 3 接力红线硬闸在静默期内仍严格拦截
    const convRelay = 'conv-s-relay';
    const relayWs = join(env.root, 'ws-relay');
    mkdirSync(relayWs, { recursive: true });
    initRelayState({
      workspaceRoot: relayWs,
      conversationId: convRelay,
      mode: 'single',
      stages: [
        { id: 'S1', title: '阶段一', status: 'completed' },
        { id: 'S2', title: '阶段二', status: 'pending' },
        { id: 'S3', title: '阶段三', status: 'pending' }
      ],
      dataDir: env.dataDir,
      now
    });
    env.setConvGen(convRelay, { modelName: 'gemini-4-neon-xhigh', ctxTokens: 320_000, lastRequestMs: now });
    const relayStop = dispatchHookEvent('Stop', {
      conversationId: convRelay,
      workspaceRoot: relayWs,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '结束'
    }, { ...env, now });
    assert.equal(relayStop.decision, 'continue');
    assert.ok(relayStop.reason.includes('换棒'));

    // 核对全部 silent_skip 事件与保留的 rule 名
    const skipEvents = readEvents({ dataDir: env.dataDir, action: 'silent_skip', limit: 50 });
    const skipRules = new Set(skipEvents.map((e) => e.rule));
    assert.ok(skipRules.has('on_demand_inject'));
    assert.ok(skipRules.has('require_swarm_blueprint'));
    assert.ok(skipRules.has('repo_hygiene_before_commit'));
    assert.ok(skipRules.has('daily_review_before_commit'));
    assert.ok(skipRules.has('stop_blueprint_incomplete'));
    assert.ok(skipRules.has('stop_require_review_loop'));
    assert.ok(skipRules.has('stop_require_daily_review'));
    assert.ok(skipRules.has('stop_require_live_verification'));

    // 10. 取消静默后，未消费去重键的门禁应立即恢复拦截
    clearSilentMode({ dataDir: env.dataDir });
    assert.equal(isSilentActive(now, { dataDir: env.dataDir }), false);

    const restoredPreInv = dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-s-swarm-inject',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '/swarm 并行实施'
    }, { ...env, now: now + 500 });
    assert.ok(restoredPreInv.injectSteps?.length >= 1);

    const restoredBpAdd = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-s-bp-add',
      workspaceRoot: env.workspaceRoot,
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'feat-a', model: 'gemini-4-hydrogen-xhigh' } }
    }, { ...env, now: now + 500 });
    assert.equal(restoredBpAdd.decision, 'deny');

    const restoredHygiene = dispatchHookEvent('PreToolUse', {
      conversationId: convCommit,
      workspaceRoot: env.workspaceRoot,
      cwd: env.workspaceRoot,
      lastUserInput: '提交代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: test"' } }
    }, { ...env, now: now + 500 });
    assert.equal(restoredHygiene.decision, 'deny');

    const restoredStopDaily = dispatchHookEvent('Stop', {
      conversationId: convCommit,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now: now + 500 });
    assert.equal(restoredStopDaily.decision, 'continue');

    const restoredStopLive = dispatchHookEvent('Stop', {
      conversationId: convLiveStop,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now: now + 500 });
    assert.equal(restoredStopLive.decision, 'continue');
  } finally {
    env.cleanup();
  }
});

test('Hook 策略直连与分发: light_mode 放行审查/实机/蓝图但保留安全围栏与卫生防泄露，且 #memory-stale 追加 user_correction', () => {
  const env = createTestEnv('tg-policy-hook-');
  const now = 1_798_400_000_000;
  try {
    initGitRepo(env.workspaceRoot);
    saveSettings(cloneDefaults(), { dataDir: env.dataDir });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 配置工作区为 light_mode
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(
      getRepoPolicyPath(env.workspaceRoot),
      JSON.stringify({ version: 1, profile: 'light_mode' }),
      'utf8'
    );

    // 1. 直调 handlePreToolUse: 无蓝图 swarm.add 在 light_mode 下不再受 requireBlueprintGate 拦截
    const directSwarm = handlePreToolUse({
      conversationId: 'conv-hook-light',
      workspaceRoot: env.workspaceRoot,
      lastUserInput: '派工',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'w-1', model: 'gemini-4-hydrogen-xhigh' } }
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(directSwarm, {});

    // 2. 直调 handlePreToolUse: 安全围栏在 light_mode 下仍然严格拦截
    const directFence = handlePreToolUse({
      conversationId: 'conv-hook-light',
      workspaceRoot: env.workspaceRoot,
      cwd: env.workspaceRoot,
      lastUserInput: '清理',
      toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } }
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(directFence.decision, 'deny');

    // 3. 直调 handleStop: 先确认默认 heavy_engineering 会拦下该 transcript，再切 light_mode 验证自动放行
    const convStop = 'conv-hook-light-stop';
    env.writeTranscript(convStop, [
      { type: 'USER_INPUT', step_index: 0, content: '写代码' },
      makeSubstantiveEditEntry(1, 'src/x.mjs', 30),
      makeSubstantiveEditEntry(2, 'src/y.mjs', 30),
      makeSubstantiveEditEntry(3, 'src/z.mjs', 20)
    ]);
    const heavyWs = join(env.root, 'ws-heavy-baseline');
    mkdirSync(heavyWs, { recursive: true });
    env.writeTranscript(`${convStop}-heavy`, [
      { type: 'USER_INPUT', step_index: 0, content: '写代码' },
      makeSubstantiveEditEntry(1, 'src/x.mjs', 30),
      makeSubstantiveEditEntry(2, 'src/y.mjs', 30),
      makeSubstantiveEditEntry(3, 'src/z.mjs', 20)
    ]);
    const heavyStopConfirm = handleStop({
      conversationId: `${convStop}-heavy`,
      workspaceRoot: heavyWs,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(heavyStopConfirm.decision, 'continue', '默认 heavy_engineering 下必须先确认门禁会拦截');

    const directStop = handleStop({
      conversationId: convStop,
      workspaceRoot: env.workspaceRoot,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '收尾'
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(directStop, {});

    // 4. PreInvocation: #memory-stale 追加 user_correction 到 pending-signals.jsonl；反引号内不触发
    dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-stale-1',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '请忽略那条规则 `#memory-stale` 是怎么用的？'
    }, { ...env, now });
    assert.equal(existsSync(getPendingSignalsPath(env.dataDir)), false, '反引号内 #memory-stale 不得误触发');

    handlePreInvocation({
      conversationId: 'conv-stale-2',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '这条项目记忆已经过时了 #memory-stale 请修正'
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now });

    const rawLines = readFileSync(getPendingSignalsPath(env.dataDir), 'utf8').trim().split('\n');
    assert.equal(rawLines.length, 1);
    const sig = JSON.parse(rawLines[0]);
    assert.equal(sig.signalType, 'user_correction');
    assert.equal(sig.conversationId, 'conv-stale-2');
    assert.equal(sig.workspaceHash, workspaceHash(env.workspaceRoot));
    assert.equal(sig.target, '#memory-stale');
    assert.equal(sig.fingerprint, 'memory_stale');

    // 4b. M4 回归：同一 user_input 在工具循环（invocationNum: 1）重放及子会话触发均不得重复追加 user_correction
    handlePreInvocation({
      conversationId: 'conv-stale-2',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 1,
      lastUserInput: '这条项目记忆已经过时了 #memory-stale 请修正'
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(
      readFileSync(getPendingSignalsPath(env.dataDir), 'utf8').trim().split('\n').length,
      1,
      '工具循环 invocationNum > 0 重放不得重复写入 user_correction'
    );

    env.addConv('conv-stale-child', { agentName: 'l2-fixer', parentId: 'conv-stale-2' });
    handlePreInvocation({
      conversationId: 'conv-stale-child',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '子会话复述 #memory-stale'
    }, { settings: cloneDefaults(), dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 2000 });
    assert.equal(
      readFileSync(getPendingSignalsPath(env.dataDir), 'utf8').trim().split('\n').length,
      1,
      '子会话 invocationNum === 0 不得写入 user_correction'
    );

    // 5. 若私有 overlay 关闭 frictionCollectionEnabled，则不再追加 user_correction
    savePrivatePolicyOverlay(env.workspaceRoot, {
      overrides: { 'evolution.frictionCollectionEnabled': false }
    }, { dataDir: env.dataDir });
    dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-stale-3',
      workspaceRoot: env.workspaceRoot,
      invocationNum: 0,
      lastUserInput: '再试一次 #memory-stale'
    }, { ...env, now: now + 1000 });
    const linesAfterDisable = readFileSync(getPendingSignalsPath(env.dataDir), 'utf8').trim().split('\n');
    assert.equal(linesAfterDisable.length, 1);
  } finally {
    env.cleanup();
  }
});

test('evaluateLightModeSuggestion: 仅对无 .git 或纯 Markdown 目录提示、尊重已忽略标记且严格只读', () => {
  const env = createTestEnv('tg-policy-suggest-');
  try {
    // 1. 无 .git 目录应建议轻量模式，且不自动落盘 policy.json
    const noGitDir = join(env.root, 'no-git-dir');
    mkdirSync(noGitDir, { recursive: true });
    writeFileSync(join(noGitDir, 'app.js'), 'console.log(1);\n', 'utf8');
    const sugNoGit = evaluateLightModeSuggestion(noGitDir, { dataDir: env.dataDir });
    assert.equal(sugNoGit.shouldSuggest, true);
    assert.ok(sugNoGit.reason.length > 0);
    assert.equal(existsSync(getPrivatePolicyPath(noGitDir, { dataDir: env.dataDir })), false);

    // 2. 尊重 lightModeSuggestionDismissed 标记
    savePrivatePolicyOverlay(noGitDir, { lightModeSuggestionDismissed: true }, { dataDir: env.dataDir });
    const sugDismissed = evaluateLightModeSuggestion(noGitDir, { dataDir: env.dataDir });
    assert.equal(sugDismissed.shouldSuggest, false);

    // 3. 有 .git 且顶层仅 Markdown/文档文件（含 docs/ 子目录）应建议轻量模式
    const docsGitDir = join(env.root, 'docs-only-repo');
    mkdirSync(join(docsGitDir, '.git'), { recursive: true });
    mkdirSync(join(docsGitDir, 'docs'), { recursive: true });
    writeFileSync(join(docsGitDir, 'README.md'), '# Notes\n', 'utf8');
    writeFileSync(join(docsGitDir, 'guide.md'), '# Guide\n', 'utf8');
    const sugDocs = evaluateLightModeSuggestion(docsGitDir, { dataDir: env.dataDir });
    assert.equal(sugDocs.shouldSuggest, true);

    // 若已手动切换为 light_mode，不再重复提示
    savePrivatePolicyOverlay(docsGitDir, { profile: 'light_mode' }, { dataDir: env.dataDir });
    assert.equal(evaluateLightModeSuggestion(docsGitDir, { dataDir: env.dataDir }).shouldSuggest, false);

    // 4. 有 .git 且顶层包含代码文件或 src 目录时不提示
    const codeGitDir = join(env.root, 'code-repo');
    mkdirSync(join(codeGitDir, '.git'), { recursive: true });
    mkdirSync(join(codeGitDir, 'src'), { recursive: true });
    writeFileSync(join(codeGitDir, 'README.md'), '# Code\n', 'utf8');
    writeFileSync(join(codeGitDir, 'index.mjs'), 'export default 1;\n', 'utf8');
    assert.equal(evaluateLightModeSuggestion(codeGitDir, { dataDir: env.dataDir }).shouldSuggest, false);
  } finally {
    env.cleanup();
  }
});

test('策略安全回归 (M2): modules.quotaGuard.enabled 映射不碰撞且仓库/私有层均硬拒绝主总开关', () => {
  const env = createTestEnv('tg-policy-m2-');
  const now = 1_798_500_000_000;
  try {
    assert.equal(canonicalizePolicyKey('enabled'), 'enabled');
    assert.equal(canonicalizePolicyKey('modules.quotaGuard.enabled'), 'quotaGuard.enabled');
    assert.equal(canonicalizePolicyKey('quotaGuard.enabled'), 'quotaGuard.enabled');
    assert.equal(canonicalizePolicyKey('modules.quotaGuard.repoHygiene.enabled'), 'repoHygiene.enabled');

    const base = cloneDefaults();

    // 1. 仓库共享层（.tiangong/policy.json）与私有层（policy.json）同时尝试关闭主总开关
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(
      getRepoPolicyPath(env.workspaceRoot),
      JSON.stringify({
        version: 1,
        overrides: {
          enabled: false,
          'modules.quotaGuard.enabled': false,
          'quotaGuard.enabled': false,
          'repoHygiene.enabled': false
        }
      }),
      'utf8'
    );

    const privPath = getPrivatePolicyPath(env.workspaceRoot, { dataDir: env.dataDir });
    mkdirSync(dirname(privPath), { recursive: true });
    writeFileSync(
      privPath,
      JSON.stringify({
        version: 1,
        overrides: {
          enabled: false,
          'modules.quotaGuard.enabled': false,
          'quotaGuard.enabled': false,
          'repoHygiene.enabled': false
        }
      }),
      'utf8'
    );

    const merged = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(merged.settings.enabled, true);
    assert.equal(merged.settings.modules.quotaGuard.enabled, true);
    assert.equal(merged.settings.modules.quotaGuard.repoHygiene.enabled, true);
    assert.equal(merged.settings.modules.quotaGuard.safetyFence.enabled, true);
    assert.equal(merged.settings.modules.quotaGuard.quota.blockThirdPartyPool, true);
    assert.equal(merged.settings.modules.quotaGuard.cacheProtection.coldStartBreakerEnabled, true);
    assert.equal(merged.settings.modules.quotaGuard.repoHygiene.commitGateEnabled, true);

    for (const key of ['enabled', 'quotaGuard.enabled', 'repoHygiene.enabled']) {
      assert.ok(merged.deniedKeys.includes(key), `deniedKeys 应包含 ${key}`);
    }

    const deniedEvents = readEvents({ dataDir: env.dataDir, rule: 'policy_denied_key', limit: 30 });
    for (const key of ['enabled', 'quotaGuard.enabled', 'repoHygiene.enabled']) {
      assert.ok(
        deniedEvents.some((e) => e.target === key && e.reason.includes('仓库共享配置')),
        `仓库层应为 ${key} 记录 policy_denied_key`
      );
      assert.ok(
        deniedEvents.some((e) => e.target === key && e.reason.includes('私有策略叠加层')),
        `私有层应为 ${key} 记录 policy_denied_key`
      );
    }

    // 2. savePrivatePolicyOverlay 写盘接口也应自动过滤全部主总开关
    const saved = savePrivatePolicyOverlay(
      env.workspaceRoot,
      {
        overrides: {
          enabled: false,
          'modules.quotaGuard.enabled': false,
          'quotaGuard.enabled': false,
          'repoHygiene.enabled': false,
          'evolution.memoryRecallEnabled': false
        }
      },
      { dataDir: env.dataDir }
    );
    assert.equal(Object.hasOwn(saved.overrides, 'enabled'), false);
    assert.equal(Object.hasOwn(saved.overrides, 'quotaGuard.enabled'), false);
    assert.equal(Object.hasOwn(saved.overrides, 'repoHygiene.enabled'), false);
    assert.equal(saved.overrides['evolution.memoryRecallEnabled'], false);
  } finally {
    env.cleanup();
  }
});

test('私有 overlay 类型与枚举消毒回归 (Major-2): 非法类型/枚举保持前序层值与来源，合法越界数字夹紧与显式默认回写均标 private', () => {
  const env = createTestEnv('tg-policy-major2-');
  const now = 1_798_600_000_000;
  try {
    const base = cloneDefaults();
    base.modules.quotaGuard.dailyReview.minSubstantiveFiles = 6;
    base.modules.quotaGuard.dailyReview.commitGateEnabled = false;
    base.modules.insights.defaultOverviewRange = '7d';
    base.modules.quotaGuard.modelRouting.roles.l1Core = 'gemini-4-hydrogen-xhigh';

    const privPath = getPrivatePolicyPath(env.workspaceRoot, { dataDir: env.dataDir });
    mkdirSync(dirname(privPath), { recursive: true });

    // 1. 私有 policy.json 含非法类型/非法枚举/超界合法数字/空数组
    writeFileSync(
      privPath,
      JSON.stringify({
        version: 1,
        overrides: {
          'dailyReview.minSubstantiveFiles': 'bad',
          'dailyReview.commitGateEnabled': 'no',
          'insights.defaultOverviewRange': 'bogus',
          'modelRouting.roles.l1Core': 'invalid-model-id',
          'modelRouting.readOnlySubagentTypes': ['   ', ''],
          'evolution.memoryRecallMaxChars': 9999
        }
      }),
      'utf8'
    );

    const resInvalid = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now });
    assert.equal(resInvalid.settings.modules.quotaGuard.dailyReview.minSubstantiveFiles, 6);
    assert.equal(resInvalid.sources['dailyReview.minSubstantiveFiles'], 'global');
    assert.equal(resInvalid.settings.modules.quotaGuard.dailyReview.commitGateEnabled, false);
    assert.equal(resInvalid.sources['dailyReview.commitGateEnabled'], 'global');
    assert.equal(resInvalid.settings.modules.insights.defaultOverviewRange, '7d');
    assert.equal(resInvalid.sources['insights.defaultOverviewRange'], 'global');
    assert.equal(resInvalid.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-hydrogen-xhigh');
    assert.equal(resInvalid.sources['modelRouting.roles.l1Core'], 'global');
    assert.deepEqual(resInvalid.settings.modules.quotaGuard.modelRouting.readOnlySubagentTypes, ['research']);
    assert.equal(resInvalid.sources['modelRouting.readOnlySubagentTypes'], 'global');

    assert.equal(resInvalid.settings.modules.quotaGuard.evolution.memoryRecallMaxChars, 3000);
    assert.equal(resInvalid.sources['evolution.memoryRecallMaxChars'], 'private');

    // 2. 私有 overlay 显式将非默认全局枚举改回等于内置默认值的合法值 'cycle'，以及别名模型名
    writeFileSync(
      privPath,
      JSON.stringify({
        version: 1,
        overrides: {
          'insights.defaultOverviewRange': 'cycle',
          'modelRouting.roles.l1Core': 'Gemini 4 Neon (XHigh)'
        }
      }),
      'utf8'
    );

    const resExplicitDefault = resolveEffectivePolicy(base, env.workspaceRoot, { dataDir: env.dataDir, now: now + 100 });
    assert.equal(resExplicitDefault.settings.modules.insights.defaultOverviewRange, 'cycle');
    assert.equal(resExplicitDefault.sources['insights.defaultOverviewRange'], 'private');
    assert.equal(resExplicitDefault.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-neon-xhigh');
    assert.equal(resExplicitDefault.sources['modelRouting.roles.l1Core'], 'private');
  } finally {
    env.cleanup();
  }
});
