import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  analyzeQuotaCycle,
  buildQuotaBaselinesAndHealth,
  computeActiveDurationMsFromTimestamps,
  computeDailyActiveRhythm,
  isIdleQuotaCycle
} from '../src/core/quota-calibration.mjs';
import {
  getQuotaArchiveDbPath,
  getQuotaHotDbPath,
  listQuotaArchiveFiles,
  migrateLegacyQuotaStoreIfNeeded,
  rolloverColdQuotaCycles
} from '../src/core/quota-store.mjs';
import { mergeAndSaveQuotaSamples } from '../src/core/quota-sampler.mjs';
import {
  readQuotaCycleDetail,
  readQuotaHistory,
  readQuotaSamples
} from '../src/core/antigravity-db.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { validateReleaseBundle, sha256Hex, PACKAGE_ID, PACKAGE_FORMAT } from '../src/core/release-package.mjs';
import { FORK_ORIGIN } from '../src/core/fork-meta.mjs';

test('analyzeQuotaCycle: 官方微回弹不再双计低估，并消除滚动窗口开局抖动误报跨端缺口', () => {
  const t0 = Date.parse('2026-12-06T11:00:00Z');
  const resetMs = t0 + 7 * 24 * 3600 * 1000;

  // 模拟真实周限额轨迹：多次微小回弹（+0.12% ~ +0.18%）夹杂正常消耗，净掉额 5.0%，累计消费 $105
  const weeklyRecord = {
    id: 'alice@example.com::gemini-weekly',
    bucketId: 'gemini-weekly',
    window: 'weekly',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: resetMs,
    lastAt: t0 + 5 * 3600_000,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 3600_000, fraction: 0.988, observedCost: 24, observedTokens: 80_000_000, observedRequests: 120 },
      { atMs: t0 + 2 * 3600_000, fraction: 0.9895, observedCost: 35, observedTokens: 115_000_000, observedRequests: 180 },
      { atMs: t0 + 3 * 3600_000, fraction: 0.975, observedCost: 56, observedTokens: 180_000_000, observedRequests: 310 },
      { atMs: t0 + 4 * 3600_000, fraction: 0.9768, observedCost: 70, observedTokens: 230_000_000, observedRequests: 400 },
      { atMs: t0 + 5 * 3600_000, fraction: 0.95, observedCost: 105, observedTokens: 350_000_000, observedRequests: 600 }
    ]
  };

  const cal = analyzeQuotaCycle(weeklyRecord, { now: t0 + 5 * 3600_000 });
  assert.equal(cal.hasRemoteGap, false);
  assert.equal(cal.reboundCount, 2, '应统计到 2 次官方微回弹');
  assert.equal(cal.estimateUsd, 2100, '净区间 $105 / 5% 应精确还原满池 $2100（无回弹低估）');
  assert.equal(cal.usdPerPct, 21);
  assert.equal(cal.remainingUsd, 1995);
  assert.equal(cal.confidence, 'medium');
  assert.equal(cal.burnPctPerHour, 1);
  assert.equal(cal.burnUsdPerHour, 21);
  assert.equal(cal.estimatedHoursToDeplete, 95);

  // 模拟真实 5h 滚动窗口开局抖动（99.00% -> 98.81% -> 99.89%, 0 req，且旧版遗留 remoteGapLocked=true）
  const initJitterRecord = {
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    hasRemoteGap: true,
    remoteGapLocked: true,
    cycleStartMs: t0,
    resetTimeMs: t0 + 5 * 3600_000,
    lastAt: t0 + 3600_000,
    checkpoints: [
      { atMs: t0, fraction: 0.99, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 10 * 60_000, fraction: 0.988, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 20 * 60_000, fraction: 0.9989, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 60 * 60_000, fraction: 0.8789, observedCost: 66, observedTokens: 160_000_000, observedRequests: 140 }
    ]
  };
  const calJitter = analyzeQuotaCycle(initJitterRecord, { now: t0 + 60 * 60_000 });
  assert.equal(calJitter.hasRemoteGap, false, '前导 0 请求回弹归位至 >=99.5% 不应误报跨端缺口');
  assert.equal(calJitter.remoteGapLocked, false);
  assert.equal(calJitter.estimateUsd, 550, '从 99.89% -> 87.89% (-12%) / $66 应还原满池 $550');
  assert.equal(calJitter.confidence, 'high', '无缺口且 >=10% / >=20 req 应评为 high 置信度');
});

test('buildQuotaBaselinesAndHealth: 识别额度缩水趋势，并为 <3% 浅样本按历史基线估算剩余价值', () => {
  const baseTs = Date.parse('2026-12-01T00:00:00Z');
  const cycles = [
    // 早期 3 个稳态周期：满池 ~$550
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs, fraction: 0.8, remainingPct: 80, usedPct: 20, estimateUsd: 550, usdPerPct: 5.5, remainingUsd: 440, confidence: 'high' },
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs + 1000, fraction: 0.78, remainingPct: 78, usedPct: 22, estimateUsd: 560, usdPerPct: 5.6, remainingUsd: 436.8, confidence: 'high' },
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs + 2000, fraction: 0.82, remainingPct: 82, usedPct: 18, estimateUsd: 540, usdPerPct: 5.4, remainingUsd: 442.8, confidence: 'high' },
    // 近期 3 个周期明显缩水至 ~$310
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs + 3000, fraction: 0.85, remainingPct: 85, usedPct: 15, estimateUsd: 310, usdPerPct: 3.1, remainingUsd: 263.5, confidence: 'high' },
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs + 4000, fraction: 0.85, remainingPct: 85, usedPct: 15, estimateUsd: 300, usdPerPct: 3.0, remainingUsd: 255, confidence: 'high' },
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: false, lastAt: baseTs + 5000, fraction: 0.84, remainingPct: 84, usedPct: 16, estimateUsd: 320, usdPerPct: 3.2, remainingUsd: 268.8, confidence: 'high' },
    // 当前活跃浅样本周期（仅用 1.5%，本周期初估偏低，但剩余估值应按历史基线计算）
    { id: 'u@e.com::gemini-5h', bucketId: 'gemini-5h', window: '5h', active: true, lastAt: baseTs + 6000, fraction: 0.985, remainingPct: 98.5, usedPct: 1.5, estimateUsd: 200, usdPerPct: 2.0, remainingUsd: 197, confidence: 'low' }
  ];

  const { baselines, cycles: enriched } = buildQuotaBaselinesAndHealth(cycles);
  const b5h = baselines['gemini:5h'];
  assert.ok(b5h);
  assert.equal(b5h.healthStatus, 'shrunk', '近期均价相对基线大跌应标记 shrunk（疑似缩水）');
  assert.ok(b5h.recentTrendPct <= -20);

  const activeCycle = enriched.find((c) => c.active);
  assert.equal(activeCycle.effectiveRemainingSource, 'baseline', '<3% 浅样本应采用历史基线估算剩余价值');
  assert.equal(
    activeCycle.effectiveRemainingUsd,
    Number((b5h.baselineEstimateUsd * 0.985).toFixed(2))
  );
});

test('mergeAndSaveQuotaSamples: 100% 空转窗口 resetTime 滑动原地更新，零幽灵归档', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-antighost-'));
  try {
    const t0 = Date.parse('2026-12-06T12:00:00Z');
    // 模拟挂机 2 小时内每 6 分钟滑动一次 resetTime（100% 未使用）
    for (let i = 0; i < 20; i++) {
      const atMs = t0 + i * 6 * 60_000;
      mergeAndSaveQuotaSamples([{
        id: 'alice@example.com::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: 1.0,
        resetTimeMs: atMs + 5 * 3600_000,
        atMs
      }], {
        dataDir,
        accountEmail: 'alice@example.com',
        now: atMs,
        observeUsage: () => ({ observedCost: 0, observedTokens: 0, observedRequests: 0 })
      });
    }

    const histIdle = readQuotaHistory({ dataDir, rangeDays: 30, includeCheckpoints: true, now: t0 + 20 * 6 * 60_000 });
    assert.equal(histIdle.cycles.length, 1, '20 次 100% 滑动采样只能保持 1 条原地活跃记录，绝不产生幽灵归档');
    assert.equal(histIdle.cycles[0].active, true);
    assert.equal(histIdle.cycles[0].checkpoints.length, 1);

    // 紧接着开始真实消费（滑动 6 分钟后余额降至 94%）
    const consumeAt = t0 + 21 * 6 * 60_000;
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.94,
      resetTimeMs: consumeAt + 5 * 3600_000,
      atMs: consumeAt
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now: consumeAt,
      observeUsage: () => ({ observedCost: 33, observedTokens: 90_000_000, observedRequests: 40 })
    });

    const histAfter = readQuotaHistory({ dataDir, rangeDays: 30, includeCheckpoints: true, now: consumeAt + 1000 });
    assert.equal(histAfter.cycles.length, 1);
    assert.equal(histAfter.cycles[0].active, true);
    assert.equal(histAfter.cycles[0].estimateUsd, 550);
    assert.equal(histAfter.cycles[0].checkpoints.length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('quota-store: 旧 JSON 自动迁移去幽灵 + 垂直分表按需加载 + 跨年冷库滚存 + Windows WAL 并发只读', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-sharded-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const dayMs = 24 * 3600_000;

    // 构造跨 3 年历史数据（2024 归档、2025 归档、2026 近 10 天、2026 当前活跃）+ 两种历史空转幽灵
    const t2024 = Date.parse('2024-06-15T10:00:00Z');
    const t2025 = Date.parse('2025-08-20T10:00:00Z');
    const tRecent = now - 10 * dayMs;
    const legacyRecords = [
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: t2024,
        resetTimeMs: t2024 + 5 * 3600_000,
        lastAt: t2024 + 3 * 3600_000,
        checkpoints: [
          { atMs: t2024, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: t2024 + 3 * 3600_000, fraction: 0.8, observedCost: 110, observedTokens: 200_000_000, observedRequests: 80 }
        ]
      },
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: t2025,
        resetTimeMs: t2025 + 5 * 3600_000,
        lastAt: t2025 + 4 * 3600_000,
        checkpoints: [
          { atMs: t2025, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: t2025 + 4 * 3600_000, fraction: 0.85, observedCost: 78, observedTokens: 150_000_000, observedRequests: 60 }
        ]
      },
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: tRecent,
        resetTimeMs: tRecent + 5 * 3600_000,
        lastAt: tRecent + 2 * 3600_000,
        checkpoints: [
          { atMs: tRecent, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: tRecent + 2 * 3600_000, fraction: 0.9, observedCost: 54, observedTokens: 100_000_000, observedRequests: 50 }
        ]
      },
      {
        id: 'alice@example.com::gemini-5h',
        active: true,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: now - 3600_000,
        resetTimeMs: now + 4 * 3600_000,
        lastAt: now - 60_000,
        checkpoints: [
          { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: now - 60_000, fraction: 0.94, observedCost: 33, observedTokens: 60_000_000, observedRequests: 25 }
        ]
      },
      // 幽灵 1：单点 100% $0 已归档
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        resetTimeMs: tRecent + 1000,
        lastAt: tRecent + 1000,
        checkpoints: [{ atMs: tRecent + 1000, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 }]
      },
      // 幽灵 2：旧版 40 平直 100% 遗留记录
      {
        id: 'tiangong::3p-5h',
        active: false,
        bucketId: '3p-5h',
        window: '5h',
        resetTimeMs: tRecent + 2000,
        lastAt: tRecent + 2000,
        checkpoints: Array.from({ length: 10 }, (_, i) => ({ atMs: tRecent + i * 1000, fraction: 1.0 }))
      }
    ];

    writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify(legacyRecords), 'utf8');
    assert.equal(isIdleQuotaCycle(legacyRecords[5]), true, '多点平直 100% 零消费旧记录应识别为空转幽灵');

    const mig = migrateLegacyQuotaStoreIfNeeded({ dataDir, now });
    assert.equal(mig.migrated, true);
    assert.equal(mig.importedCycles, 4, '应导入 4 条真实周期');
    assert.equal(mig.skippedGhosts, 2, '应跳过 2 条历史空转幽灵');
    assert.equal(mig.rolledOut, 2, '2024 与 2025 超 400 天周期应直接按年滚存到冷库');
    assert.equal(existsSync(join(dataDir, 'quota-samples.json')), true, '旧 JSON 备份文件不得被删除');

    // 验证按年物理分库产物
    const archives = listQuotaArchiveFiles({ dataDir });
    assert.deepEqual(archives.map((a) => a.year), [2025, 2024]);
    assert.equal(existsSync(getQuotaArchiveDbPath(2024, { dataDir })), true);
    assert.equal(existsSync(getQuotaArchiveDbPath(2025, { dataDir })), true);

    // 1 年内查询只查热库，完全不触碰冷库，且列表不含 checkpoints 明细（垂直分表生效）
    const hist1y = readQuotaHistory({ dataDir, rangeDays: 365, includeCheckpoints: false, now });
    assert.equal(hist1y.engine, 'sqlite');
    assert.equal(hist1y.cycles.length, 2);
    assert.deepEqual(hist1y.storageStats.queriedArchiveYears, []);
    assert.equal(hist1y.cycles[0].checkpoints, undefined, '摘要查询不得加载 checkpoints 明细');

    // 全部查询自动合并 2024 + 2025 冷库 + 2026 热库
    const histAll = readQuotaHistory({ dataDir, rangeDays: 0, includeCheckpoints: false, now });
    assert.equal(histAll.cycles.length, 4);
    assert.deepEqual(histAll.storageStats.queriedArchiveYears, [2025, 2024]);

    // 按需展开单周期明细可穿透查到 2024 年冷库中的 checkpoints
    const cycle2024 = histAll.cycles.find((c) => new Date(c.resetTimeMs).getUTCFullYear() === 2024);
    assert.ok(cycle2024);
    const detail2024 = readQuotaCycleDetail({
      cycleKey: cycle2024.cycleKey,
      resetTimeMs: cycle2024.resetTimeMs,
      lastAt: cycle2024.lastAt,
      dataDir,
      now
    });
    assert.equal(detail2024.available, true);
    assert.equal(detail2024.checkpoints.length, 2);
    assert.equal(detail2024.cycle.estimateUsd, 550);

    // 验证 Windows WAL 并发只读：持有热库写连接期间，Hook 读热路径仍可无阻塞秒读 active 行
    const writer = new DatabaseSync(getQuotaHotDbPath({ dataDir }));
    try {
      const snap = readQuotaSamples({ dataDir, freshnessMinutes: 10, now });
      assert.equal(snap.available, true);
      assert.equal(snap.engine, 'sqlite');
      assert.equal(snap.fiveHour.remainingPct, 94);
    } finally {
      writer.close();
    }

    // 二次显式滚存幂等无重复移动
    const roll2 = rolloverColdQuotaCycles({ dataDir, now });
    assert.equal(roll2.movedCount, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cdp-bridge: panel.getQuotaHistory 与 panel.getQuotaCycleDetail RPC 路由与参数校验', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-rpc-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.9,
      resetTimeMs: now + 4 * 3600_000,
      atMs: now - 10 * 60_000
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now: now - 10 * 60_000,
      observeUsage: () => ({ observedCost: 55, observedTokens: 120_000_000, observedRequests: 50 })
    });

    const supervisor = createServerSupervisor({ dataDir });
    const bridge = createCdpBridge({
      dataDir,
      supervisor,
      version: '0.12.1',
      portFile: join(dataDir, 'missing-port'),
      pollIntervalMs: 60_000
    });
    try {
      const hist = await bridge.dispatchRpc('panel.getQuotaHistory', { rangeDays: 365, pool: 'gemini' });
      assert.equal(hist.available, true);
      assert.equal(hist.engine, 'sqlite');
      assert.equal(hist.rangeDays, 365);
      assert.equal(hist.cycles.length, 1);
      assert.equal(hist.cycles[0].checkpoints, undefined);

      const detail = await bridge.dispatchRpc('panel.getQuotaCycleDetail', {
        cycleKey: hist.cycles[0].cycleKey,
        resetTimeMs: hist.cycles[0].resetTimeMs,
        lastAt: hist.cycles[0].lastAt
      });
      assert.equal(detail.available, true);
      assert.equal(detail.checkpoints.length, 1);

      await assert.rejects(
        () => bridge.dispatchRpc('panel.getQuotaCycleDetail', {}),
        /cycleKey/
      );
    } finally {
      await bridge.stop();
      await supervisor.stopAll();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('release-package: 大体积 Base64（>500KB）校验不得触发正则栈溢出', () => {
  const bigBuf = Buffer.alloc(600 * 1024, 0x41);
  const bigB64 = bigBuf.toString('base64');
  const bigSha = sha256Hex(bigBuf);
  const stub = Buffer.from('{}');
  const stubB64 = stub.toString('base64');
  const stubSha = sha256Hex(stub);
  const required = [
    'plugin.json', 'hooks.json', 'mcp_config.json',
    'dist/hook-dispatch.mjs', 'dist/mcp-server.mjs',
    'dist/relaunch-worker.mjs', 'dist/relay-cli.mjs', 'dist/blueprint-cli.mjs', 'dist/ui-audit-cli.mjs', 'dist/hygiene-audit-cli.mjs', 'dist/evolution-cli.mjs', 'dist/catdragon-cli.mjs',
    'sidecars/native-bridge/sidecar.json', 'sidecars/native-bridge/main.mjs',
    'sidecars/native-bridge/relaunch-antigravity.cmd'
  ];
  const bundle = {
    id: PACKAGE_ID,
    format: PACKAGE_FORMAT,
    forkOrigin: FORK_ORIGIN,
    version: '0.12.2',
    builtAt: '2026-12-06T00:00:00Z',
    files: [
      ...required.map((p) => {
        const content = p === 'plugin.json'
          ? Buffer.from(JSON.stringify({ name: 'tiangong', version: '0.12.2' }))
          : stub;
        return { path: p, size: content.length, sha256: sha256Hex(content), data: content.toString('base64') };
      }),
      { path: 'dist/sidecar.mjs', size: bigBuf.length, sha256: bigSha, data: bigB64 }
    ]
  };
  const validated = validateReleaseBundle(bundle);
  assert.equal(validated.files.find((f) => f.path === 'dist/sidecar.mjs')?.size, bigBuf.length);

  // 兼容旧版客户端（<=v0.12.1）热更新：实际构建产物 dist/sidecar.mjs 不得重复内联前端脚本，且 Base64 必须安全通过旧版回溯正则
  const sidecarDistPath = join(process.cwd(), 'dist', 'sidecar.mjs');
  if (existsSync(sidecarDistPath)) {
    const sidecarBuf = readFileSync(sidecarDistPath);
    const sidecarText = sidecarBuf.toString('utf8');
    assert.equal(sidecarText.split('session-tabs-bar').length - 1, 1, 'dist/sidecar.mjs 中 session-tabs 只能内联 1 份，严禁宏重复展开');
    assert.equal(sidecarText.split('tiangong-sidebar-trigger').length - 1, 1, 'dist/sidecar.mjs 中 sidebar-panel 只能内联 1 份，严禁宏重复展开');
    const legacyBase64Re = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
    const b64 = sidecarBuf.toString('base64');
    assert.equal(legacyBase64Re.test(b64), true, 'dist/sidecar.mjs Base64 必须兼容 <=v0.12.1 旧版更新器正则栈上限');
  }
});

test('R1 回归 Major-1 & Minor-3: 并发/重复迁移不回写冷库与覆盖新采样，且 rangeDays 空值安全回退 30 天', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-r1-m1-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const tOld = Date.parse('2024-05-01T08:00:00Z');
    const resetAct = now + 4 * 3600_000;

    writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: tOld,
        resetTimeMs: tOld + 5 * 3600_000,
        lastAt: tOld + 2 * 3600_000,
        checkpoints: [
          { atMs: tOld, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: tOld + 2 * 3600_000, fraction: 0.85, observedCost: 82.5, observedTokens: 150_000_000, observedRequests: 40 }
        ]
      },
      {
        id: 'alice@example.com::gemini-5h',
        active: true,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: now - 3600_000,
        resetTimeMs: resetAct,
        lastAt: now - 10 * 60_000,
        checkpoints: [
          { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: now - 10 * 60_000, fraction: 0.95, observedCost: 27.5, observedTokens: 50_000_000, observedRequests: 20 }
        ]
      }
    ]), 'utf8');

    // 首次迁移并滚存 2024 旧记录至冷库
    const m1 = migrateLegacyQuotaStoreIfNeeded({ dataDir, now });
    assert.equal(m1.migrated, true);
    assert.equal(m1.rolledOut, 1);

    // 紧接着新采样追加第 3 个 checkpoint，再重复调用 migrateLegacyQuotaStoreIfNeeded 不得回写 2024 或覆盖新采样点
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.9,
      resetTimeMs: resetAct,
      atMs: now
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now,
      observeUsage: () => ({ observedCost: 55, observedTokens: 100_000_000, observedRequests: 40 })
    });

    const m2 = migrateLegacyQuotaStoreIfNeeded({ dataDir, now: now + 1000 });
    assert.equal(m2.migrated, false, '二次迁移必须幂等跳过');

    const hotOnly = readQuotaHistory({ dataDir, rangeDays: 365, includeCheckpoints: true, now: now + 1000 });
    assert.equal(hotOnly.cycles.length, 1, '热库中绝不得重新出现已滚存到冷库的 2024 记录');
    assert.equal(hotOnly.cycles[0].checkpoints.length, 3, '并发/续采追加的第 3 个 checkpoint 不得被旧迁移覆盖');

    // Minor-3: rangeDays 传 null / '' / false 时不得被 Number(...) 强转为 0 而扫全部冷库
    for (const badRange of [null, '', false]) {
      const h = readQuotaHistory({ dataDir, rangeDays: badRange, includeCheckpoints: false, now: now + 1000 });
      assert.equal(h.rangeDays, 30, `rangeDays=${String(badRange)} 应回退默认 30 天`);
      assert.deepEqual(h.storageStats.queriedArchiveYears, [], '默认 30 天不应触碰冷归档库');
    }

    const supervisor = createServerSupervisor({ dataDir });
    const bridge = createCdpBridge({
      dataDir,
      supervisor,
      version: '0.12.1',
      portFile: join(dataDir, 'missing-port'),
      pollIntervalMs: 60_000
    });
    try {
      const rpcNull = await bridge.dispatchRpc('panel.getQuotaHistory', { rangeDays: null });
      assert.equal(rpcNull.rangeDays, 30);
      assert.deepEqual(rpcNull.storageStats.queriedArchiveYears, []);
      const rpcEmpty = await bridge.dispatchRpc('panel.getQuotaHistory', { rangeDays: '' });
      assert.equal(rpcEmpty.rangeDays, 30);
    } finally {
      await bridge.stop();
      await supervisor.stopAll();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('R1 回归 Major-2: 裁剪后不误清中段 remoteGapLocked，且前导 0 请求掉额不混入本机消费分段', () => {
  const t0 = Date.parse('2026-12-06T10:00:00Z');
  const resetMs = t0 + 5 * 3600_000;

  // 1) 满额首点 + 中段曾触发 remoteGapLocked=true 并因超过 64 点裁剪掉中段缺口点
  //    此时 points[0] = (1.0, 0 req) 且 points[1] 已跳过缺口来到 (0.85, $27.5, 25 req)
  const prunedLockedRecord = {
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    hasRemoteGap: true,
    remoteGapLocked: true,
    cycleStartMs: t0,
    resetTimeMs: resetMs,
    lastAt: t0 + 2 * 3600_000,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 90 * 60_000, fraction: 0.85, observedCost: 27.5, observedTokens: 50_000_000, observedRequests: 25 },
      { atMs: t0 + 120 * 60_000, fraction: 0.8, observedCost: 55, observedTokens: 100_000_000, observedRequests: 50 }
    ]
  };
  const calPruned = analyzeQuotaCycle(prunedLockedRecord, { now: t0 + 120 * 60_000 });
  assert.equal(calPruned.remoteGapLocked, true, '满额首点单点 0 请求绝不得误清中段 remoteGapLocked');
  assert.equal(calPruned.hasRemoteGap, true);

  // 2) 前导 0 请求区从 99.6% 慢掉/快掉至 97.0%（0 req），随后本机消耗 5%（97.0% -> 92.0%）花费 $27.5
  const leadingDropRecord = {
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: resetMs,
    lastAt: t0 + 40 * 60_000,
    checkpoints: [
      { atMs: t0, fraction: 0.996, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 20_000, fraction: 0.985, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 40_000, fraction: 0.97, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 40 * 60_000, fraction: 0.92, observedCost: 27.5, observedTokens: 55_000_000, observedRequests: 30 }
    ]
  };
  const calLeadDrop = analyzeQuotaCycle(leadingDropRecord, { now: t0 + 40 * 60_000 });
  assert.equal(calLeadDrop.hasRemoteGap, true, '前导 0 请求掉额 >= 0.5% 必须标记跨端缺口');
  assert.equal(calLeadDrop.remoteGapLocked, true, '前导 0 请求累计掉额 >= 2% 应锁定缺口');
  assert.equal(calLeadDrop.estimateUsd, 550, '本机分段应从 0 请求尾点 97% 起算（$27.5 / 5% = $550），绝不混入 99.6% -> 97% 掉额');
});

test('L1 终审回归 Major-4 & Minor-2: 零请求半满锚点拒绝虚拟原点与有偏总差兜底，且缺省字段空转周期正确归一', () => {
  const t0 = Date.parse('2026-12-06T10:00:00Z');
  const resetMs = t0 + 5 * 3600_000;

  // Major-4(a): 首个采样点为 (99.5%, $0, 0 req) 后接 (99.0%, $5, 5 req) -> 净跨度仅 0.5% (<1%)
  // 不得虚构 (100%, $0) 凑出 1.0% 进而产生 $500 严重低估（真实满池应为 $1000）
  const shallowZeroAnchor = {
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: resetMs,
    lastAt: t0 + 20 * 60_000,
    checkpoints: [
      { atMs: t0, fraction: 0.995, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 20 * 60_000, fraction: 0.99, observedCost: 5, observedTokens: 1_000_000, observedRequests: 5 }
    ]
  };
  const calShallow = analyzeQuotaCycle(shallowZeroAnchor, { now: t0 + 20 * 60_000 });
  assert.equal(calShallow.estimateUsd, null, '99.5%->99.0% 仅 0.5% 净跨度不得用虚拟原点凑数外推');
  assert.equal(calShallow.confidence, 'unknown');

  // 继续消耗至 (98.5%, $10, 10 req) -> 从 99.5% 到 98.5% 真实净跨度达到 1.0%，还原满池 $1000
  const reachedSpan = {
    ...shallowZeroAnchor,
    lastAt: t0 + 40 * 60_000,
    checkpoints: [
      ...shallowZeroAnchor.checkpoints,
      { atMs: t0 + 40 * 60_000, fraction: 0.985, observedCost: 10, observedTokens: 2_000_000, observedRequests: 10 }
    ]
  };
  const calReached = analyzeQuotaCycle(reachedSpan, { now: t0 + 40 * 60_000 });
  assert.equal(calReached.estimateUsd, 1000, '真实净跨度达到 1.0% 后应精确还原满池 $1000');

  // Major-4(b): 首个采样点已记录本机请求 (100%, $10, 5 req) -> (95%, $25, 12 req)，允许补虚拟原点 (100%, $0)
  // 从而包含首点前已花费但官方尚未掉额的 $10（总计 $25 / 5% = $500）
  const activeStartVirtualOrigin = {
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: resetMs,
    lastAt: t0 + 30 * 60_000,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 10, observedTokens: 1_000_000, observedRequests: 5 },
      { atMs: t0 + 30 * 60_000, fraction: 0.95, observedCost: 25, observedTokens: 2_500_000, observedRequests: 12 }
    ]
  };
  const calVirtual = analyzeQuotaCycle(activeStartVirtualOrigin, { now: t0 + 30 * 60_000 });
  assert.equal(calVirtual.estimateUsd, 500, '首点已含本机请求且满额无缺口时应从虚拟原点计入全部 $25 / 5% = $500');

  // Minor-2: 仅传 fraction=1.0（缺省 usedPct / isIdle）时，基线分组统计不得误计入 nonIdleCycles
  const { baselines, cycles: enriched } = buildQuotaBaselinesAndHealth([
    { bucketId: 'gemini-5h', window: '5h', fraction: 1.0 }
  ]);
  assert.equal(enriched[0].isIdle, true);
  assert.equal(baselines['gemini:5h'].nonIdleCycles, 0, '缺省 usedPct/isIdle 的 100% 空转周期不得计入 nonIdleCycles');
});

test('L1 终审回归 Major-5 & Minor-1: 冷库滚存失败不阻断热采样、不误删热行且下次自动重试 + 负 rangeDays 安全回退', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-l1-m5-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const t2024 = Date.parse('2024-06-15T10:00:00Z');

    // 先通过常规迁移在热库植入 1 条 2024 归档周期（使用超长保留期 2000 天暂留在热库，且不写 last_rollover_at）
    writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'alice@example.com::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        window: '5h',
        cycleStartMs: t2024,
        resetTimeMs: t2024 + 5 * 3600_000,
        lastAt: t2024 + 3 * 3600_000,
        checkpoints: [
          { atMs: t2024, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
          { atMs: t2024 + 3 * 3600_000, fraction: 0.8, observedCost: 110, observedTokens: 200_000_000, observedRequests: 80 }
        ]
      }
    ]), 'utf8');
    const initMig = migrateLegacyQuotaStoreIfNeeded({ dataDir, now, hotRetentionDays: 2000 });
    assert.equal(initMig.migrated, true);
    assert.equal(initMig.rolledOut, 0);

    // 清空 last_rollover_at，并在 2024 冷库目标路径预置同名目录强制触发冷库打开失败
    const hotPath = getQuotaHotDbPath({ dataDir });
    const prepDb = new DatabaseSync(hotPath);
    try {
      prepDb.prepare("DELETE FROM schema_meta WHERE key = 'last_rollover_at'").run();
    } finally {
      prepDb.close();
    }
    const blockingArchivePath = getQuotaArchiveDbPath(2024, { dataDir });
    mkdirSync(blockingArchivePath, { recursive: true });

    // 执行真实热采样（默认 hotRetentionDays=400 触发滚存）：冷库失败但热采样必须成功提交
    const res1 = mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.94,
      resetTimeMs: now + 4 * 3600_000,
      atMs: now
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now,
      observeUsage: () => ({ observedCost: 33, observedTokens: 60_000_000, observedRequests: 25 })
    });
    assert.ok(res1, '冷库滚存失败绝不得导致热采样抛错失败');

    const checkDb1 = new DatabaseSync(hotPath, { readOnly: true });
    try {
      const hotCount = checkDb1.prepare('SELECT COUNT(*) AS cnt FROM quota_cycles').get().cnt;
      assert.equal(hotCount, 2, '2024 归档行滚存失败不得从热库误删，且 2026 热采样必须已提交');
      const lastRoll = checkDb1.prepare("SELECT value FROM schema_meta WHERE key = 'last_rollover_at'").get();
      assert.equal(lastRoll, undefined, '冷库滚存失败后不得写入 last_rollover_at 抑制自动重试');
    } finally {
      checkDb1.close();
    }

    // 移除故障占位目录，1 秒后再次采样（远小于 24h）-> 必须自动重试并成功滚存至 2024 冷库
    rmSync(blockingArchivePath, { recursive: true, force: true });
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.92,
      resetTimeMs: now + 4 * 3600_000,
      atMs: now + 1000
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now: now + 1000,
      observeUsage: () => ({ observedCost: 44, observedTokens: 80_000_000, observedRequests: 35 })
    });

    const checkDb2 = new DatabaseSync(hotPath, { readOnly: true });
    try {
      const hotCount = checkDb2.prepare('SELECT COUNT(*) AS cnt FROM quota_cycles').get().cnt;
      assert.equal(hotCount, 1, '故障解除后自动重试应将 2024 行移出热库');
      const lastRoll = checkDb2.prepare("SELECT value FROM schema_meta WHERE key = 'last_rollover_at'").get();
      assert.ok(lastRoll && Number(lastRoll.value) >= now, '全部冷库滚存零错误完成后应推进 last_rollover_at');
    } finally {
      checkDb2.close();
    }
    assert.equal(existsSync(blockingArchivePath), true);
    const allHist = readQuotaHistory({ dataDir, rangeDays: 0, includeCheckpoints: false, now: now + 2000 });
    assert.equal(allHist.cycles.length, 2);
    assert.deepEqual(allHist.storageStats.queriedArchiveYears, [2024]);

    // Minor-1: 负数 rangeDays 在 SQLite 与损坏 JSON 回退分支均须安全回退 30 天且不扫描冷库
    const negSql = readQuotaHistory({ dataDir, rangeDays: -7, includeCheckpoints: false, now: now + 2000 });
    assert.equal(negSql.rangeDays, 30);
    assert.deepEqual(negSql.storageStats.queriedArchiveYears, []);

    const badJsonPath = join(dataDir, 'corrupt-samples.json');
    writeFileSync(badJsonPath, '{not valid json', 'utf8');
    const badJsonNull = readQuotaHistory({ quotaSamplesPath: badJsonPath, rangeDays: null, now: now + 2000 });
    assert.equal(badJsonNull.rangeDays, 30, 'JSON 异常兜底分支传 rangeDays=null 时须返回安全默认 30 天');
    const badJsonNeg = readQuotaHistory({ quotaSamplesPath: badJsonPath, rangeDays: -5, now: now + 2000 });
    assert.equal(badJsonNeg.rangeDays, 30, 'JSON 异常兜底分支传负 rangeDays 时须返回安全默认 30 天');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('L1 终审回归 Major-6: 长时间休眠后由 100% 空转转入消耗时，满额锚点钳位至 cycleStartMs 不拉低燃尽速度', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-l1-m6-'));
  try {
    const t0 = Date.parse('2026-12-06T02:00:00Z');
    // 休眠前曾记录一次 100% 空转采样
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 1.0,
      resetTimeMs: t0 + 5 * 3600_000,
      atMs: t0
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now: t0,
      observeUsage: () => ({ observedCost: 0, observedTokens: 0, observedRequests: 0 })
    });

    // 8 小时休眠唤醒后，新周期从 t1 开始，仅消费 2 分钟即掉额至 94%
    const t1 = t0 + 8 * 3600_000;
    const sampleAt = t1 + 2 * 60_000;
    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-5h',
      bucketId: 'gemini-5h',
      group: 'Gemini Models',
      window: '5h',
      fraction: 0.94,
      resetTimeMs: t1 + 5 * 3600_000,
      atMs: sampleAt
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      now: sampleAt,
      observeUsage: () => ({ observedCost: 33, observedTokens: 60_000_000, observedRequests: 30 })
    });

    const hist = readQuotaHistory({ dataDir, rangeDays: 30, includeCheckpoints: true, now: sampleAt + 1000 });
    assert.equal(hist.cycles.length, 1);
    const cyc = hist.cycles[0];
    assert.equal(cyc.checkpoints.length, 2);
    assert.equal(cyc.checkpoints[0].atMs, t1, '合成满额锚点时间戳必须钳位到新周期起点 cycleStartMs，不得回溯到 8 小时前休眠点');
    assert.equal(cyc.burnPctPerHour, null, '真实经过仅 2 分钟（<5 分钟门槛），不得输出被 8 小时跨度稀释的虚假燃尽速度');
    assert.equal(cyc.burnUsdPerHour, null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('活跃时长燃尽与个人作息基线: 剔除休眠空档、跨端缺口分子对齐、未裁剪尾段降级与 SQLite v1->v2 热迁移', () => {
  const MIN = 60_000;
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;

  // 1) 心跳合并：两段 20m 工作中间隔 8h 睡眠 -> 仅计两段真实活跃时长（20m+2m + 20m+2m = 44m）
  const base = Date.parse('2026-12-06T01:00:00Z');
  const tsBurst = [
    base,
    base + 5 * MIN,
    base + 12 * MIN,
    base + 20 * MIN,
    // 8 小时过夜休眠
    base + 8 * HOUR + 20 * MIN,
    base + 8 * HOUR + 30 * MIN,
    base + 8 * HOUR + 40 * MIN
  ];
  assert.equal(computeActiveDurationMsFromTimestamps(tsBurst), 44 * MIN);
  assert.equal(computeActiveDurationMsFromTimestamps(tsBurst, { maxDurationMs: 30 * MIN }), 30 * MIN);

  // 2) 个人近 14 天作息基线：排除当天不完整日、纳入 0h 休息日、单日封顶 16h、不足 3 天不编造
  const nowLocal = new Date(2026, 11, 15, 10, 30, 0).getTime(); // 本地 2026-12-15 10:30
  const makeDayTimestamps = (daysAgo, hours, startHour = 9) => {
    const start = new Date(2026, 11, 15 - daysAgo, startHour, 0, 0).getTime();
    const out = [];
    const steps = Math.max(1, Math.round(hours * 6)); // 每 10m 一个请求
    for (let i = 0; i <= steps; i++) {
      const t = start + i * 10 * MIN;
      if (t <= start + hours * HOUR) out.push(t);
    }
    return out;
  };

  // 新号仅 2 天完整历史 -> available=false
  const shortHistory = [...makeDayTimestamps(1, 8), ...makeDayTimestamps(2, 8), ...makeDayTimestamps(0, 1)];
  const shortRhythm = computeDailyActiveRhythm(shortHistory, { now: nowLocal });
  assert.equal(shortRhythm.available, false);
  assert.equal(shortRhythm.dailyActiveHours, null);
  assert.equal(shortRhythm.observedDays, 2);

  // 完整 14 天：10 个工作日各 8h（4 天周末 0h）+ 1 个额外前导历史点 + 当天未完结 1h（必须忽略）
  const weekdayTs = [new Date(2026, 11, 15 - 20, 10, 0, 0).getTime(), ...makeDayTimestamps(0, 1)];
  for (const dAgo of [1, 2, 3, 4, 5, 8, 9, 10, 11, 12]) {
    weekdayTs.push(...makeDayTimestamps(dAgo, 8));
  }
  const weekdayRhythm = computeDailyActiveRhythm(weekdayTs, { now: nowLocal });
  assert.equal(weekdayRhythm.available, true);
  assert.equal(weekdayRhythm.observedDays, 14);
  assert.equal(weekdayRhythm.activeDays, 10);
  // 10 * ~8.03h / 14 ≈ 5.7h/天
  assert.ok(weekdayRhythm.dailyActiveHours >= 5.6 && weekdayRhythm.dailyActiveHours <= 5.9, `应约 5.7h/天，实际 ${weekdayRhythm.dailyActiveHours}`);

  // 单日 22h 自动化通宵必须按 16h 封顶，避免拉爆日常基线（从 01:00 开始确保 22h 完整落于同日内）
  const extremeTs = [
    ...makeDayTimestamps(1, 22, 1),
    ...makeDayTimestamps(2, 22, 1),
    ...makeDayTimestamps(3, 22, 1),
    ...makeDayTimestamps(4, 22, 1)
  ];
  const cappedRhythm = computeDailyActiveRhythm(extremeTs, { now: nowLocal });
  assert.equal(cappedRhythm.available, true);
  assert.equal(cappedRhythm.observedDays, 4, '无更早历史时仅按实际观测 4 天为分母，不得误除 14');
  assert.equal(cappedRhythm.dailyActiveHours, 16);

  // 3) analyzeQuotaCycle：显式 activeMs 拒绝 24h 睡眠稀释，且跨端缺口时分子取本机有效段
  const t0 = Date.parse('2026-12-06T00:00:00Z');
  const activeCal = analyzeQuotaCycle({
    id: 'alice@example.com::gemini-weekly',
    bucketId: 'gemini-weekly',
    window: 'weekly',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: t0 + 7 * DAY,
    lastAt: t0 + 24 * HOUR,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 24 * HOUR, fraction: 0.92, observedCost: 160, observedTokens: 400_000_000, observedRequests: 2000 }
    ]
  }, {
    currentObservation: { observedCost: 160, observedTokens: 400_000_000, observedRequests: 2000, activeMs: 8 * HOUR },
    now: t0 + 24 * HOUR
  });
  assert.equal(activeCal.burnBasis, 'active');
  assert.equal(activeCal.activeMs, 8 * HOUR);
  assert.equal(activeCal.burnPctPerHour, 1, '8% / 8 活跃h = 1%/活跃h（不被 24h 墙钟稀释成 0.33%）');
  assert.equal(activeCal.burnUsdPerHour, 20);
  assert.equal(activeCal.estimatedHoursToDeplete, 92);

  // 含跨端缺口（远端先扣 10%，本机再活跃 2h 扣 4% / $80）：分子必须按本机有效段 4% 算（2%/活跃h），而非总掉额 14%
  const gapCal = analyzeQuotaCycle({
    id: 'alice@example.com::gemini-weekly',
    bucketId: 'gemini-weekly',
    window: 'weekly',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: t0 + 7 * DAY,
    lastAt: t0 + 4 * HOUR,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 2 * HOUR, fraction: 0.9, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 4 * HOUR, fraction: 0.86, observedCost: 80, observedTokens: 200_000_000, observedRequests: 400 }
    ]
  }, {
    currentObservation: { observedCost: 80, observedTokens: 200_000_000, observedRequests: 400, activeMs: 2 * HOUR },
    now: t0 + 4 * HOUR
  });
  assert.equal(gapCal.hasRemoteGap, true);
  assert.equal(gapCal.burnPctPerHour, 2, '跨端缺口周期须按本机有效掉额 4% / 2 活跃h = 2%/活跃h');
  assert.equal(gapCal.burnUsdPerHour, 40);

  // 4) 无 activeMs 降级至 checkpoint 路径：剔除 >60m 过夜睡眠与尾部 0 请求滚动微抖动
  const cpFallbackCal = analyzeQuotaCycle({
    id: 'alice@example.com::gemini-5h',
    bucketId: 'gemini-5h',
    window: '5h',
    active: true,
    cycleStartMs: t0,
    resetTimeMs: t0 + 5 * HOUR,
    lastAt: t0 + 10 * HOUR,
    checkpoints: [
      { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 },
      { atMs: t0 + 30 * MIN, fraction: 0.97, observedCost: 15, observedTokens: 30_000_000, observedRequests: 50 },
      // 过夜 8 小时后醒来再做 30 分钟
      { atMs: t0 + 8 * HOUR + 30 * MIN, fraction: 0.96, observedCost: 20, observedTokens: 40_000_000, observedRequests: 70 },
      { atMs: t0 + 9 * HOUR, fraction: 0.94, observedCost: 30, observedTokens: 60_000_000, observedRequests: 110 },
      // 尾部 0 请求微抖动（持续 1 小时，不得计入活跃时长）
      { atMs: t0 + 9 * HOUR + 30 * MIN, fraction: 0.942, observedCost: 30, observedTokens: 60_000_000, observedRequests: 110 },
      { atMs: t0 + 10 * HOUR, fraction: 0.94, observedCost: 30, observedTokens: 60_000_000, observedRequests: 110 }
    ]
  }, { now: t0 + 10 * HOUR });
  assert.equal(cpFallbackCal.burnBasis, 'checkpoint');
  // 活跃段 = 30m + 6m(唤醒补段) + 30m = 66m = 1.1h -> 6% / 1.1h ≈ 5.45%/活跃h
  assert.equal(cpFallbackCal.activeMs, 66 * MIN);
  assert.ok(cpFallbackCal.burnPctPerHour > 5.0 && cpFallbackCal.burnPctPerHour < 6.0);

  // 4b) 被裁剪的周限额 checkpoint（>=60 点且 pts[0]->pts[1] 存在大裁剪空洞）：仅按未裁剪尾段同口径算分母与分子
  const prunedCps = [
    { atMs: t0, fraction: 1.0, observedCost: 0, observedTokens: 0, observedRequests: 0 }
  ];
  const tailStart = t0 + 48 * HOUR; // 前 48 小时已掉 30% 且中间采样点已被裁剪
  for (let i = 0; i < 60; i++) {
    // 尾段 60 点，每 6m 掉 0.1%（总计 59 * 6m = 5.9h，尾段净掉 5.9%，速率精确为 1.0%/活跃h）
    prunedCps.push({
      atMs: tailStart + i * 6 * MIN,
      fraction: Number((0.7 - i * 0.001).toFixed(4)),
      observedCost: 600 + i * 2,
      observedTokens: 1_000_000_000 + i * 5_000_000,
      observedRequests: 5000 + i * 20
    });
  }
  const prunedCal = analyzeQuotaCycle({
    id: 'alice@example.com::gemini-weekly',
    bucketId: 'gemini-weekly',
    window: 'weekly',
    active: false,
    cycleStartMs: t0,
    resetTimeMs: t0 + 7 * DAY,
    lastAt: prunedCps[prunedCps.length - 1].atMs,
    checkpoints: prunedCps
  }, { now: prunedCps[prunedCps.length - 1].atMs });
  assert.equal(prunedCal.burnBasis, 'checkpoint');
  assert.equal(prunedCal.burnPctPerHour, 1, '被裁剪尾段必须分子分母同区间，精确得 1%/活跃h 而非被前 30% 夸大到 6%/h');

  // 5) SQLite v1 旧库无 active_ms / burn_basis 列时的无损 ALTER TABLE 迁移与 usage_rhythm_json 持久化读取
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-v1-v2-'));
  try {
    const dbPath = getQuotaHotDbPath({ dataDir });
    mkdirSync(join(dataDir, 'db'), { recursive: true });
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE quota_cycles (
        cycle_key TEXT PRIMARY KEY, bucket_record_id TEXT NOT NULL, account_email TEXT NOT NULL DEFAULT '',
        pool_key TEXT NOT NULL DEFAULT 'gemini', bucket_id TEXT NOT NULL, group_name TEXT NOT NULL DEFAULT '',
        window_name TEXT NOT NULL DEFAULT '5h', active INTEGER NOT NULL DEFAULT 0,
        cycle_start_ms INTEGER NOT NULL DEFAULT 0, reset_time_ms INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER NOT NULL DEFAULT 0, fraction REAL NOT NULL DEFAULT 1,
        checkpoint_count INTEGER NOT NULL DEFAULT 0, has_remote_gap INTEGER NOT NULL DEFAULT 0,
        remote_gap_locked INTEGER NOT NULL DEFAULT 0, observed_cost_usd REAL, observed_tokens INTEGER,
        observed_requests INTEGER, unpriced_requests INTEGER NOT NULL DEFAULT 0,
        estimate_usd REAL, usd_per_pct REAL, remaining_usd REAL, estimate_tokens INTEGER, remaining_tokens INTEGER,
        confidence TEXT NOT NULL DEFAULT 'unknown', rebound_count INTEGER NOT NULL DEFAULT 0,
        burn_pct_per_hour REAL, burn_usd_per_hour REAL, estimated_hours_to_deplete REAL,
        cal_version INTEGER NOT NULL DEFAULT 2
      );
      CREATE TABLE quota_cycle_details (cycle_key TEXT PRIMARY KEY, checkpoints_json TEXT NOT NULL, point_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE account_timeline (since_ms INTEGER NOT NULL, email TEXT NOT NULL, PRIMARY KEY (since_ms, email));
    `);
    legacyDb.close();

    const sampleAt = t0 + 24 * HOUR;
    const mockObserver = {
      refresh() {},
      measureRange() {
        return { observedCost: 165, observedTokens: 500_000_000, observedRequests: 2200, unpricedRequests: 0, activeMs: 9 * HOUR };
      },
      measureDailyRhythm(poolKey) {
        return poolKey === 'gemini'
          ? { available: true, dailyActiveHours: 9.6, activeDays: 14, observedDays: 14, windowDays: 14, updatedAt: sampleAt }
          : { available: false, dailyActiveHours: null, activeDays: 0, observedDays: 0, windowDays: 14, updatedAt: sampleAt };
      }
    };

    mergeAndSaveQuotaSamples([{
      id: 'alice@example.com::gemini-weekly',
      bucketId: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      fraction: 0.91,
      resetTimeMs: t0 + 7 * DAY,
      atMs: sampleAt
    }], {
      dataDir,
      accountEmail: 'alice@example.com',
      usageObserver: mockObserver,
      now: sampleAt
    });

    const hist = readQuotaHistory({ dataDir, rangeDays: 30, now: sampleAt + 1000 });
    assert.equal(hist.cycles.length, 1);
    assert.equal(hist.cycles[0].activeMs, 9 * HOUR);
    assert.equal(hist.cycles[0].burnBasis, 'active');
    assert.equal(hist.cycles[0].burnPctPerHour, 1);
    assert.equal(hist.usageRhythm['alice@example.com::gemini'].dailyActiveHours, 9.6);
    assert.equal(hist.usageRhythm['::gemini'].observedDays, 14);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
