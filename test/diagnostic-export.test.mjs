/**
 * 天工（TianGong）诊断包脱敏导出与 Sidecar POST /rpc 全链路单元测试
 * - 独立临时 dataDir + 隔离不存在的 ANTIGRAVITY_CDP_PORT_FILE
 * - 覆盖：panel.exportDiagnostics 落盘与全量脱敏、控制面 POST /rpc 鉴权、W4 RPC 全链路闭环
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent } from '../src/core/events.mjs';
import { FORK_REPOSITORY } from '../src/core/fork-meta.mjs';
import {
  acquireExclusiveLock,
  createInboxProposal,
  insertFrictionSignals,
  listInboxProposals,
  listMemoryEvents,
  listProjectMemories,
  readMemoryIndex,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { resetReminderCacheStatsMemory } from '../src/core/reminder-engine.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

async function postRpc(port, token, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ method, params })
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('手动语义提炼从面板到诊断包区分启动失败和跳过，保留失败回合，不带工作区与宿主错误原文', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tg-diag-evolve-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const workspaceRoot = join(root, 'private-repo-marker');
  for (const path of [dataDir, appDataDir, workspaceRoot]) mkdirSync(path);
  const env = {};
  let reject = '';
  const projects = [];
  const methods = [];
  const bridge = createCdpBridge({
    dataDir, appDataDir, env, portFile: join(root, 'missing'), supervisor: {},
    fetchImpl: async (url, init) => {
      const method = url.split('/').at(-1);
      methods.push(method);
      if (method === reject) return { ok: false, status: 403, text: async () => 'private-response-marker' };
      if (method === 'CreateProject') projects.push(JSON.parse(init.body).project);
      const body = { ReadProjects: { projects }, ListConversations: { conversations: [] } }[method] || {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
  });
  t.after(async () => {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const launch = () => bridge.dispatchRpc('evolution.runSemanticEvolveNow', { kind: 'semantic', workspaceRoot });
  const read = async () => {
    const { filePath } = await bridge.dispatchRpc('panel.exportDiagnostics');
    const text = readFileSync(filePath, 'utf8');
    assert.doesNotMatch(text, /private-(repo|response|csrf|command)-marker/);
    return JSON.parse(text);
  };
  assert.equal((await launch()).code, 'LS_UNAVAILABLE');
  assert.deepEqual(methods, []);
  Object.assign(env, { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'private-csrf-marker' });
  reject = 'CreateProject';
  assert.equal((await launch()).code, 'EVOLVE_PROJECT_UNAVAILABLE');
  reject = 'ReadProjects';
  assert.equal((await launch()).code, 'EVOLVE_PROJECT_UNAVAILABLE');
  reject = '';
  assert.equal((await launch()).code, 'NO_TOPICS');
  assert.deepEqual((await read()).evolution.recentRuns, []);
  assert.equal(insertFrictionSignals([{
    uid: 'diag', ts: Date.now() - 100, signalType: 'cmd_fail', workspaceHash: workspaceHash(workspaceRoot),
    payload: { command: 'node private-command-marker', category: 'unknown_cli_option' }
  }], { dataDir }).inserted, 1);
  reject = 'CreateConversation';
  const failed = await launch();
  assert.equal(failed.code, 'CREATE_FAILED');
  assert.ok(failed.runId > 0);
  const diag = await read();
  const events = diag.recentEvents.filter(e => e.rule === 'evolution_semantic_evolve_launch');
  assert.equal(events.length, 5);
  assert.ok(events.every(e => e.target === 'semantic' && !e.conversationId));
  for (const code of ['LS_UNAVAILABLE', 'CREATE_PROJECT_FAILED', 'READ_PROJECTS_FAILED', 'NO_TOPICS', 'CREATE_FAILED']) {
    const event = events.find(e => e.reason.includes(code));
    assert.equal(event?.action, code === 'NO_TOPICS' ? 'skipped' : 'failed', code);
    if (code.endsWith('_FAILED')) assert.match(event.reason, /HTTP 403/);
  }
  const [run] = diag.evolution.recentRuns;
  assert.equal(run.runId, failed.runId);
  assert.equal(run.status, 'failed');
  assert.equal(run.reason, 'create_failed');
  assert.equal(run.automatic, false);
  assert.equal(methods.filter(m => m === 'CreateConversation').length, 1);
  reject = '';
  const unknown = await launch();
  assert.equal(unknown.code, 'CREATE_UNCONFIRMED');
  assert.match(unknown.summary, /HTTP 200，未返回有效的会话编号/);
  const latest = await read();
  assert.equal(latest.evolution.recentRuns[0].reason, 'create_unconfirmed');
  assert.equal(latest.evolution.recentRuns[0].bound, false);
  assert.match(latest.recentEvents[0].reason, /CREATE_UNCONFIRMED missing_or_invalid_id HTTP 200/);
  assert.equal((await launch()).code, 'RECENTLY_UNCONFIRMED');
  assert.equal(methods.filter(m => m === 'CreateConversation').length, 2);
});

test('POST /rpc 鉴权与 W4 全量控制面 RPC、挖掘防腐节流及诊断包全量脱敏落盘', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-diag-export-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const claudeConfigDir = join(root, 'claude-config');
  const wsDir = join(root, 'workspace-repo');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  resetReminderCacheStatsMemory();

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  mkdirSync(join(wsDir, '.git'), { recursive: true });
  mkdirSync(join(wsDir, '.tiangong'), { recursive: true });
  mkdirSync(join(wsDir, 'src'), { recursive: true });

  const gitHeadPath = join(wsDir, '.git', 'HEAD');
  writeFileSync(gitHeadPath, 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(join(wsDir, 'src', 'app.mjs'), 'export const demo = 1;\n', 'utf8');
  writeFileSync(
    join(wsDir, '.tiangong', 'policy.json'),
    JSON.stringify({ version: 1, stackTags: ['node'] }, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(wsDir, 'CLAUDE.md'),
    '# 工程规范\n\n修改 `src/app.mjs` 前先跑单测。\n',
    'utf8'
  );

  // 写入带敏感信息（个人路径、API Key、Bearer Token、conversation:// URI）的审计日志，验证诊断导出全量脱敏
  const secretOpenAi = ['sk-proj-', '9A8B7C6D5E4F3G2H1I0J9K8L7M6N5O4P'].join('');
  const secretGoogle = ['AIza', 'SyD9f8g7h6j5k4l3m2n1p0q9r8s7t6u5v4w'].join('');
  const secretGitHub = ['ghp_', '9A8B7C6D5E4F3G2H1I0J9K8L7M6N5O4P3Q2R'].join('');
  const secretBearer = ['tg_live_secret_token_', '9876543210abcdef'].join('');
  const secretConvUri = 'conversation://' + '9f8e7d6c-5b4a-4321-8765-abcdef012345';
  const winUserPath = 'C:\\Users\\zhangsan\\Projects\\secret-repo\\config.json';
  const posixMacPath = '/Users/zhangsan/workspace/secret.ts';
  const posixLinuxPath = '/home/member_one/repos/app.py';

  for (let i = 0; i < 55; i += 1) {
    const event = {
      ts: Date.now() - (55 - i) * 1000,
      event: 'PreToolUse',
      rule: i === 54 ? 'diag_redact_probe' : `noise_rule_${i}`,
      action: 'warn',
      conversationId: '9f8e7d6c-5b4a-4321-8765-abcdef012345',
      target: i === 54 ? winUserPath : `target_${i}`,
      reason: i === 54
        ? [
            `win=${winUserPath}`,
            `mac=${posixMacPath}`,
            `linux=${posixLinuxPath}`,
            `openai=${secretOpenAi}`,
            `google=${secretGoogle}`,
            `github=${secretGitHub}`,
            `auth=Authorization: Bearer ${secretBearer}`,
            `conv=${secretConvUri}`
          ].join(' | ')
        : `常规审计事件 ${i}`
    };
    if (i === 54) {
      // appendEvent 写入前已先脱敏凭据；探针按旧版本写下的原样行直接追加，检验诊断导出自身的全量脱敏
      appendFileSync(
        join(dataDir, 'events.jsonl'),
        `${JSON.stringify({ id: `${event.ts}-probe`, iso: new Date(event.ts).toISOString(), ...event, estimatedSavedUsd: 0 })}\n`,
        'utf8'
      );
    } else {
      appendEvent(event, { dataDir });
    }
  }

  // 预置动态模型目录缓存，检验 panel.getState.catalog.source 与 fetchedAt
  writeFileSync(
    join(dataDir, 'model-catalog-cache.json'),
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt: 1_750_000_000_000,
      source: 'quota_live',
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }]
    }),
    'utf8'
  );

  // 预置一条待提醒的 cache-stats.json，检验 reminderEngine 与 panel.ackReminder
  const now = Date.now();
  writeFileSync(
    join(dataDir, 'cache-stats.json'),
    JSON.stringify({
      version: 1,
      updatedAt: now,
      conversations: {
        'conv-idle-hot': {
          lastCtxTokens: 210_000,
          lastRequestMs: now - 8.5 * 60_000,
          lastModel: 'gemini-4-neon'
        }
      },
      hourlyBuckets: []
    }),
    'utf8'
  );

  saveSettings({
    modules: {
      quotaGuard: {
        evolution: {
          miningIntervalHours: 1
        }
      }
    }
  }, { dataDir });

  let refreshQuotaForceCalls = [];
  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir,
      workspaceRoots: [wsDir],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      evolutionInitialDelayMs: 15,
      evolutionMergeIntervalMs: 60_000,
      evolutionCollectIntervalMs: 60_000,
      evolutionBridgeIntervalMs: 60_000,
      reminderIntervalMs: 60_000,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      cdpBridgeOptions: {
        portFile: missingPortFile,
        pollIntervalMs: 60_000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }),
        onRefreshQuota: async (opts) => {
          refreshQuotaForceCalls.push(Boolean(opts?.force));
          if (opts?.force) {
            writeFileSync(
              join(dataDir, 'model-catalog-cache.json'),
              JSON.stringify({
                schemaVersion: 1,
                fetchedAt: 1_760_000_000_000,
                source: 'quota_refreshed',
                models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }]
              }),
              'utf8'
            );
          }
          return { ok: true };
        }
      }
    });

    const { port, token } = handle;
    const wsHash = workspaceHash(wsDir);

    // 1. 未携带 Bearer Token 的 /rpc 请求必须 fail-closed 返回 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'panel.getState', params: {} })
    });
    assert.equal(unauthRes.status, 401);
    assert.equal((await unauthRes.json()).code, 'UNAUTHORIZED');

    // 2. 未知方法返回 ok:false 与 UNKNOWN_METHOD
    const unknownRes = await postRpc(port, token, 'unknown.noSuchMethod', {});
    assert.equal(unknownRes.status, 404);
    assert.equal(unknownRes.data.ok, false);
    assert.equal(unknownRes.data.code, 'UNKNOWN_METHOD');

    // 3. panel.getState 验证 catalog(source/fetchedAt)、silentMode、evolutionSummary、reminders
    const stateRes = await postRpc(port, token, 'panel.getState', {});
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.data.ok, true);
    const state = stateRes.data.result;
    assert.equal(state.catalog.source, 'quota_live');
    assert.equal(state.catalog.fetchedAt, 1_750_000_000_000);
    assert.ok(Array.isArray(state.catalog.models) && state.catalog.models.length >= 3);
    assert.equal(state.silentMode.active, false);
    assert.equal(state.evolutionSummary.exclusiveLockActive, false);
    assert.equal(typeof state.reminders.unreadCount, 'number');

    // 4. panel.refreshModelCatalog 强制触发采样刷新并返回最新 catalog
    const refreshCatRes = (await postRpc(port, token, 'panel.refreshModelCatalog', {})).data.result;
    assert.equal(refreshCatRes.ok, true);
    assert.equal(refreshQuotaForceCalls.at(-1), true);
    assert.equal(refreshCatRes.catalog.source, 'quota_refreshed');
    assert.equal(refreshCatRes.catalog.fetchedAt, 1_760_000_000_000);

    // 5. panel.getRuntimeHealth 包含 evolutionMaintainer 与 reminderEngine 两项新任务卡
    const healthRes = await postRpc(port, token, 'panel.getRuntimeHealth', {});
    assert.equal(healthRes.status, 200);
    const taskIds = healthRes.data.result.tasks.map((t) => t.id);
    assert.ok(taskIds.includes('evolutionMaintainer'));
    assert.ok(taskIds.includes('reminderEngine'));
    assert.ok(healthRes.data.result.evolution);
    assert.ok(healthRes.data.result.reminders);

    // 5. panel.runServiceTask 触发 reminderEngine 后未读计数上升，再经 panel.ackReminder 清零
    const remRunRes = await postRpc(port, token, 'panel.runServiceTask', { taskId: 'reminderEngine' });
    assert.equal(remRunRes.status, 200);
    assert.equal(remRunRes.data.result.ok, true);
    const stateWithReminder = (await postRpc(port, token, 'panel.getState', {})).data.result;
    assert.equal(stateWithReminder.reminders.unreadCount, 1);
    assert.equal(stateWithReminder.reminders.items[0].conversationId, 'conv-idle-hot');

    const ackRes = await postRpc(port, token, 'panel.ackReminder', { conversationId: 'conv-idle-hot' });
    assert.equal(ackRes.status, 200);
    assert.equal(ackRes.data.result.unreadCount, 0);

    // 6. silent.* 状态流转（开启默认 3600000ms -> 查询 -> 清除）
    const silentOn = (await postRpc(port, token, 'silent.enable', {})).data.result;
    assert.equal(silentOn.active, true);
    assert.equal(silentOn.remainingMs, 3600_000);
    const silentQuery = (await postRpc(port, token, 'silent.getState', {})).data.result;
    assert.equal(silentQuery.active, true);
    const silentOff = (await postRpc(port, token, 'silent.clear', {})).data.result;
    assert.equal(silentOff.active, false);

    // 7. policy.* 生效快照、切换画像（仅写本机私有，不写仓库）与关闭轻量建议
    const policyBefore = (await postRpc(port, token, 'policy.getEffective', { workspaceRoot: wsDir })).data.result;
    assert.equal(policyBefore.workspaceHash, wsHash);
    assert.equal(policyBefore.profile, 'heavy_engineering');
    assert.equal(policyBefore.profileSource, 'global');
    assert.ok(Array.isArray(policyBefore.entries) && policyBefore.entries.length > 10);
    assert.ok(policyBefore.entries.every((e) => typeof e.label === 'string' && e.label.length > 0));
    const qgEntry = policyBefore.entries.find((e) => e.key === 'quotaGuard.enabled');
    assert.equal(qgEntry?.value, true);
    assert.equal(qgEntry?.defaultValue, true);
    assert.ok(qgEntry?.label && qgEntry.label !== 'quotaGuard.enabled');
    assert.ok(
      policyBefore.entries.every((e) => e.value !== undefined && e.defaultValue !== undefined && e.label !== e.key),
      '全部策略短键均应有明确 value/defaultValue 与中文 label'
    );
    assert.equal(policyBefore.lightModeSuggestion.shouldSuggest, false);

    const setProfRes = (await postRpc(port, token, 'policy.setProfile', {
      workspaceRoot: wsDir,
      profile: 'light_mode'
    })).data.result;
    assert.equal(setProfRes.profile, 'light_mode');
    assert.equal(setProfRes.profileSource, 'private');
    assert.equal(setProfRes.hasPrivateOverlay, true);
    // 严格校验未写入目标仓库 .tiangong/policy.json
    const repoCfgAfterProfile = JSON.parse(readFileSync(join(wsDir, '.tiangong', 'policy.json'), 'utf8'));
    assert.equal(repoCfgAfterProfile.profile, undefined);

    const dismissRes = (await postRpc(port, token, 'policy.dismissLightModeSuggestion', {
      workspaceRoot: wsDir
    })).data.result;
    assert.equal(dismissRes.ok, true);

    // 8. evolution.*（upsertMemory 校验 stack 必填 stackTag、写后重建索引、listMemories、updateMemoryStatus、decideProposal 共享确认门禁）
    const stackMissingTag = await postRpc(port, token, 'evolution.upsertMemory', {
      scope: 'stack',
      title: '缺少 stackTag 应被拦截',
      guidance: '必须提供 stackTag'
    });
    assert.equal(stackMissingTag.status, 400);
    assert.equal(stackMissingTag.data.ok, false);
    assert.equal(stackMissingTag.data.code, 'INVALID_PARAMS');

    const upRes = await postRpc(port, token, 'evolution.upsertMemory', {
      scope: 'stack',
      stackTag: 'node',
      title: 'Node 异步防阻塞规范',
      guidance: '禁止在事件循环中使用阻塞调用',
      keywords: ['node', 'async']
    });
    assert.equal(upRes.status, 200);
    assert.equal(upRes.data.result.ok, true);
    const createdMemId = upRes.data.result.id;
    assert.ok(createdMemId > 0);
    const idxAfterUpsert = readMemoryIndex(wsHash, { dataDir });
    assert.ok(idxAfterUpsert.entries.some((e) => e.id === createdMemId));

    const memList = (await postRpc(port, token, 'evolution.listMemories', {
      workspaceRoot: wsDir,
      query: '防阻塞'
    })).data.result;
    assert.equal(memList.items.some((m) => m.id === createdMemId), true);

    const archRes = (await postRpc(port, token, 'evolution.updateMemoryStatus', {
      id: createdMemId,
      status: 'archived'
    })).data.result;
    assert.equal(archRes.ok, true);
    const idxAfterArchive = readMemoryIndex(wsHash, { dataDir });
    assert.equal(idxAfterArchive.entries.some((e) => e.id === createdMemId), false);

    // 创建共享提案并验证 confirmSharedWrite 门禁与二次确认落盘
    const propRes = createInboxProposal({
      workspaceHash: wsHash,
      targetKind: 'checklist_item',
      title: '新增导出安全检查项',
      rationale: '诊断包必须经过脱敏校验',
      evidence: { count: 3, sessions: ['s1', 's2'] },
      draftPayload: {
        heading: '安全核查',
        item: '确认所有对外导出 JSON 不含明文凭据与本机绝对路径'
      }
    }, { dataDir });
    assert.ok(propRes.id > 0);

    const inboxList = (await postRpc(port, token, 'evolution.listInbox', {
      workspaceHash: wsHash,
      status: 'pending'
    })).data.result;
    assert.equal(inboxList.items.some((p) => p.id === propRes.id), true);

    const needConfirm = await postRpc(port, token, 'evolution.decideProposal', {
      proposalId: propRes.id,
      action: 'approve_shared',
      workspaceRoot: wsDir
    });
    assert.equal(needConfirm.status, 200);
    assert.equal(needConfirm.data.result.requiresConfirmation, true);
    assert.equal(needConfirm.data.result.targetPath, '.tiangong/review-checklist.md');
    assert.equal(existsSync(join(wsDir, '.tiangong', 'review-checklist.md')), false);

    const confirmedWrite = await postRpc(port, token, 'evolution.decideProposal', {
      proposalId: propRes.id,
      action: 'approve_shared',
      workspaceRoot: wsDir,
      confirmSharedWrite: true
    });
    assert.equal(confirmedWrite.status, 200);
    assert.equal(confirmedWrite.data.result.ok, true);
    assert.equal(existsSync(join(wsDir, '.tiangong', 'review-checklist.md')), true);
    assert.equal(listInboxProposals({ dataDir, status: 'approved' }).some((p) => p.id === propRes.id), true);

    // 9. evolution.runMiningNow / evolution.syncMemoriesNow 与 lastMiningAt / lastAnchorAuditAt 验证
    // 审查清单不再同步为记忆；同步的是仓库共享经验 .tiangong/memory.json
    writeFileSync(join(wsDir, '.tiangong', 'memory.json'), JSON.stringify({ version: 1, entries: [{ title: '诊断包仓库共享经验', guidance: '写库前检查独占锁', category: 'lesson' }] }), 'utf8');
    const bridgeNowRes = await postRpc(port, token, 'evolution.syncMemoriesNow', { workspaceRoot: wsDir });
    assert.equal(bridgeNowRes.status, 200);
    assert.equal(bridgeNowRes.data.result.ok, true);
    assert.ok(listProjectMemories({ dataDir, workspaceHash: wsHash }).length >= 1);

    // 修改 .git/HEAD mtimeMs 并触发 runMiningNow，验证 lastMiningAt / lastAnchorAuditAt 暴露且更新
    const futureMs = Date.now() + 15 * 60 * 1000;
    utimesSync(gitHeadPath, new Date(futureMs), new Date(futureMs));
    const mineRes = await postRpc(port, token, 'evolution.runMiningNow', { workspaceRoot: wsDir });
    assert.equal(mineRes.status, 200);
    assert.equal(mineRes.data.result.ok, true);

    const evoSummary = (await postRpc(port, token, 'evolution.getSummary', {})).data.result;
    assert.ok(evoSummary.maintainerStatus.lastMiningAt > 0);
    assert.ok(evoSummary.maintainerStatus.lastAnchorAuditAt > 0);

    // 验证 miningIntervalHours=1 节流窗口内 runOnce 不重复触发挖掘与未变 HEAD 的审计，跨过 1 小时完成挖掘后同步触发锚点审计
    const t0 = evoSummary.maintainerStatus.lastMiningAt;
    await handle.runEvolutionMaintenanceOnce({ now: t0 + 30 * 60 * 1000 });
    assert.equal(handle.getEvolutionStatus().lastMiningAt, t0, '1 小时节流窗口内不得重复挖掘');
    assert.equal(handle.getEvolutionStatus().lastAnchorAuditAt, t0, '未挖掘且 .git/HEAD 未变时不得重复锚点审计');
    await handle.runEvolutionMaintenanceOnce({ now: t0 + 65 * 60 * 1000 });
    assert.equal(handle.getEvolutionStatus().lastMiningAt, t0 + 65 * 60 * 1000, '跨过 miningIntervalHours 后应触发新一轮挖掘');
    assert.equal(handle.getEvolutionStatus().lastAnchorAuditAt, t0 + 65 * 60 * 1000, '完成周期挖掘后即使 .git/HEAD 未变也应触发锚点审计');

    // 验证 TIANGONG_DISABLE_REMINDER_ENGINE=1 可禁用轻提醒引擎
    const disabledDataDir = join(root, 'data-rem-disabled');
    mkdirSync(disabledDataDir, { recursive: true });
    process.env.TIANGONG_DISABLE_REMINDER_ENGINE = '1';
    let disabledHandle = null;
    try {
      disabledHandle = await startSidecar({
        dataDir: disabledDataDir,
        appDataDir,
        claudeConfigDir,
        registerSignals: false,
        exitProcess: false,
        disablePricingSync: true,
        disableQuotaSampler: true,
        disableCacheMonitor: true,
        disableContextLedger: true,
        disableEvolution: true,
        cdpBridgeOptions: {
          portFile: missingPortFile,
          pollIntervalMs: 60_000,
          maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
        }
      });
      assert.equal(disabledHandle.reminderEngine, null);
    } finally {
      delete process.env.TIANGONG_DISABLE_REMINDER_ENGINE;
      if (disabledHandle) await disabledHandle.shutdown('disabled-rem-test');
    }

    // 验证独占锁存在时拒绝写操作（409 EXCLUSIVE_LOCK）
    const lockHandle = acquireExclusiveLock({ dataDir });
    try {
      const lockedUpsert = await postRpc(port, token, 'evolution.upsertMemory', {
        scope: 'global',
        title: '锁期间不可写',
        guidance: '应被独占锁拦截'
      });
      assert.equal(lockedUpsert.status, 409);
      assert.equal(lockedUpsert.data.code, 'EXCLUSIVE_LOCK');
    } finally {
      releaseExclusiveLock(lockHandle);
    }

    // 10. panel.exportDiagnostics 落盘与全量脱敏断言
    const diagRes = await postRpc(port, token, 'panel.exportDiagnostics', {});
    assert.equal(diagRes.status, 200);
    assert.equal(diagRes.data.ok, true);
    const exportPayload = diagRes.data.result;
    assert.equal(exportPayload.ok, true);
    assert.match(exportPayload.fileName, /^diagnostics-\d+\.json$/);
    assert.equal(existsSync(exportPayload.filePath), true);

    const diskBuf = readFileSync(exportPayload.filePath);
    assert.equal(diskBuf[0] === 0xef && diskBuf[1] === 0xbb && diskBuf[2] === 0xbf, false, '诊断文件不得含 UTF-8 BOM');
    const diskText = diskBuf.toString('utf8');
    const parsedDisk = JSON.parse(diskText);

    assert.equal(parsedDisk.schemaVersion, 1);
    assert.ok(parsedDisk.version);
    assert.equal(parsedDisk.sidecar.id, 'tiangong-bridge');
    assert.equal(parsedDisk.sidecar.token, undefined, '诊断包不得包含 Sidecar Token');
    assert.equal(typeof parsedDisk.cdp.connected, 'boolean');
    assert.equal(typeof parsedDisk.evolution.dbExists, 'boolean');
    assert.equal(typeof parsedDisk.silentMode.active, 'boolean');
    assert.ok(parsedDisk.settingsSummary && typeof parsedDisk.settingsSummary === 'object');
    assert.equal(parsedDisk.recentEvents.length, 50, '最近审计记录最多保留 50 条');

    // 全量敏感字符串不得在磁盘诊断包中出现明文
    for (const leakedNeedle of [
      'zhangsan',
      'member_one',
      secretOpenAi,
      secretGoogle,
      secretGitHub,
      secretBearer,
      '9f8e7d6c-5b4a-4321-8765-abcdef012345',
      token
    ]) {
      assert.equal(diskText.includes(leakedNeedle), false, `诊断包泄露了未脱敏信息：${leakedNeedle}`);
    }
    assert.ok(diskText.includes('<USER_HOME>'), '个人绝对路径应脱敏为 <USER_HOME>');
    assert.ok(diskText.includes('conversation://<redacted>'), 'conversation:// URI 应被脱敏');
    assert.ok(diskText.includes('Bearer <REDACTED>'), 'Bearer Token 应被脱敏');
  } finally {
    if (handle) {
      await handle.shutdown('test-done');
    }
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function createMockCdpHarness(capturedEvents) {
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = new Map();
      setTimeout(() => {
        this.emit('open', {});
      }, 0);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, evt) {
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        result = { identifier: 'mock-script-1' };
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const prefix = 'globalThis.__tiangongReceive?.(';
        if (expr.startsWith(prefix) && expr.endsWith(')')) {
          try {
            const parsed = JSON.parse(expr.slice(prefix.length, -1));
            if (parsed?.type === 'event') {
              capturedEvents.push(parsed);
            }
          } catch {
            // 忽略解析异常
          }
        }
        result = { result: { type: 'boolean', value: true } };
      }
      queueMicrotask(() => {
        this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      });
    }
    close() {
      this.readyState = 3;
      this.emit('close', {});
    }
  }

  const fetchFn = async () => ({
    ok: true,
    status: 200,
    json: async () => ([
      {
        id: 'mock-hub-target',
        type: 'page',
        title: 'Antigravity',
        url: 'https://127.0.0.1/c/conv-1',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/mock-hub-target'
      }
    ])
  });

  return { MockWebSocket, fetchFn };
}

test('evolution.decideProposal 确认门禁与多工作区索引、evolution-updated 顶层广播、记忆同步回退与 D5 7天过滤', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-evo-fixes-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const claudeConfigDir = join(root, 'claude-config');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const wsStale = join(root, 'ws-stale');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const mockPortFile = join(root, 'mock-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  mkdirSync(join(wsA, '.git'), { recursive: true });
  mkdirSync(join(wsA, '.tiangong'), { recursive: true });
  mkdirSync(join(wsB, '.tiangong'), { recursive: true });
  mkdirSync(join(wsStale, '.git'), { recursive: true });
  mkdirSync(join(dataDir, 'servers'), { recursive: true });

  writeFileSync(join(wsA, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(join(wsStale, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(
    join(wsB, '.tiangong', 'policy.json'),
    JSON.stringify({ version: 1, stackTags: ['node'] }, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(join(wsA, 'CLAUDE.md'), '# 仓库A\n\n变更需运行测试。\n', 'utf8');

  const hashA = workspaceHash(wsA);
  const hashB = workspaceHash(wsB);
  const hashStale = workspaceHash(wsStale);

  // 为 wsB 预建空索引（旧索引尚无 stack 条目）
  rebuildMemoryIndex(hashB, { dataDir, stackTags: [] });

  // 在 servers/*.json 中登记 wsB（当前活跃）与 wsStale（8 天前陈旧观测）
  const staleServerFile = join(dataDir, 'servers', `${hashStale}.json`);
  writeFileSync(staleServerFile, JSON.stringify({ workspaceRoot: wsStale, configurations: [] }), 'utf8');
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  utimesSync(staleServerFile, eightDaysAgo, eightDaysAgo);

  const activeServerFile = join(dataDir, 'servers', `${hashB}.json`);
  writeFileSync(activeServerFile, JSON.stringify({ workspaceRoot: wsB, configurations: [] }), 'utf8');

  // 为 wsA 与 wsStale 各写入一条带缺失文件锚点的 active 记忆
  upsertProjectMemory(
    {
      workspaceHash: hashA,
      scope: 'project_private',
      category: 'general',
      title: 'wsA 失效锚点',
      guidance: '引用不存在的文件',
      codeAnchors: [{ file: 'src/missing-a.mjs', line: 1, snippet: 'export const a = 1;' }],
      status: 'active'
    },
    { dataDir }
  );
  upsertProjectMemory(
    {
      workspaceHash: hashStale,
      scope: 'project_private',
      category: 'general',
      title: 'wsStale 失效锚点',
      guidance: '超过 7 天未活跃工作区不应被自动审计',
      codeAnchors: [{ file: 'src/missing-stale.mjs', line: 1, snippet: 'export const s = 1;' }],
      status: 'active'
    },
    { dataDir }
  );

  // 1) 直测无 evolutionMaintainer 时记忆同步回退分支的 forceRebuild 与仓库共享经验同步
  const supervisor = createServerSupervisor({ dataDir });
  const fallbackBridge = createCdpBridge({
    dataDir,
    appDataDir,
    claudeConfigDir,
    supervisor,
    portFile: missingPortFile
  });
  try {
    const firstBridge = await fallbackBridge.dispatchRpc('evolution.syncMemoriesNow', { workspaceRoot: wsA });
    assert.equal(firstBridge.ok, true);
    // 删掉索引后再次同步（此时 upsertedCount === 0，依赖 forceRebuild 补建索引）
    rmSync(join(dataDir, 'projects', hashA, 'memory-index.json'), { force: true });
    const rebuildBridge = await fallbackBridge.dispatchRpc('evolution.syncMemoriesNow', {
      workspaceRoot: wsA,
      forceRebuild: true
    });
    assert.equal(rebuildBridge.ok, true);
    assert.equal(rebuildBridge.workspaces[0]?.indexRebuilt, true);
    assert.equal(existsSync(join(dataDir, 'projects', hashA, 'memory-index.json')), true);

    const lockHandle = acquireExclusiveLock({ dataDir });
    try {
      await assert.rejects(
        () => fallbackBridge.dispatchRpc('evolution.syncMemoriesNow', { workspaceRoot: wsA }),
        (err) => err?.code === 'EXCLUSIVE_LOCK'
      );
    } finally {
      releaseExclusiveLock(lockHandle);
    }
  } finally {
    await fallbackBridge.stop();
    await supervisor.stopAll();
  }

  // 2) 启动带模拟 CDP 会话的 Sidecar，捕获 evolution-updated 广播并验证 Critical-1 / Major-3 / Major-4 / Minor-3 / Minor-4
  writeFileSync(mockPortFile, '9222\n/devtools/browser/mock\n', 'utf8');
  const capturedEvents = [];
  const { MockWebSocket, fetchFn } = createMockCdpHarness(capturedEvents);

  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir,
      workspaceRoots: [wsA],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      evolutionInitialDelayMs: 60_000,
      evolutionMergeIntervalMs: 60_000,
      evolutionCollectIntervalMs: 60_000,
      evolutionBridgeIntervalMs: 60_000,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      disableReminderEngine: true,
      cdpBridgeOptions: {
        portFile: mockPortFile,
        pollIntervalMs: 60_000,
        skipHubProbe: true,
        overviewClientSource: '',
        sidebarPanelSource: '',
        sessionTabsSource: '',
        fetchFn,
        WebSocketClass: MockWebSocket,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }),
        recordDebugPortReadyFn: () => {}
      }
    });

    const deadline = Date.now() + 3000;
    while (handle.cdpBridge.getStatus().attachedWindows < 1 && Date.now() < deadline) {
      await handle.cdpBridge.pollOnce();
      if (handle.cdpBridge.getStatus().attachedWindows >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(handle.cdpBridge.getStatus().attachedWindows, 1);

    // 2a. Minor-4 + Minor-3：仅审计活跃工作区，失效锚点在调整后带待核实标记，保留送达及广播。
    capturedEvents.length = 0;
    await handle.runEvolutionMaintenanceOnce({ now: Date.now(), forceCollect: false, forceBridge: false });
    await new Promise((r) => setTimeout(r, 30));
    const wsAMemsAfterAudit = listProjectMemories({ dataDir, workspaceHash: hashA });
    const wsStaleMemsAfterAudit = listProjectMemories({ dataDir, workspaceHash: hashStale });
    const audited = wsAMemsAfterAudit.find((m) => m.title === 'wsA 失效锚点');
    const untouched = wsStaleMemsAfterAudit.find((m) => m.title === 'wsStale 失效锚点');
    assert.equal(audited.status, 'active');
    assert.equal(audited.health, 'outdated');
    assert.equal(readMemoryIndex(hashA, { dataDir }).entries.find(m => m.id === audited.id)?.health, 'outdated');
    const broken = m => listMemoryEvents(m.id, { dataDir }).filter(e => e.eventType === 'anchor_broken');
    assert.equal(broken(audited).length, 1);
    assert.equal(untouched.status, 'active');
    assert.equal(untouched.health, 'observing');
    assert.equal(broken(untouched).length, 0);

    const bgEvoEvent = capturedEvents.find((e) => e.event === 'evolution-updated');
    assert.ok(bgEvoEvent, '后台维护发现失效后应广播 evolution-updated');
    assert.equal(typeof bgEvoEvent.payload.inboxByStatus?.pending, 'number');
    assert.equal(bgEvoEvent.payload.inboxByStatus.pending, bgEvoEvent.payload.summary.inboxByStatus.pending);

    // 2b. Critical-1：checklist_item / hygiene_rule 传 approve_private 或 decision:'approved'（无 confirmSharedWrite）必须被拦截
    const propChecklist = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'checklist_item',
        title: '拦截 approve_private 写仓库清单',
        rationale: '必须经过二次确认',
        draftPayload: { heading: '安全', item: '必须二次确认' }
      },
      { dataDir }
    );
    const propHygiene = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'hygiene_rule',
        title: '拦截 approve_private 写仓库卫生规则',
        rationale: '必须经过二次确认',
        draftPayload: { pattern: 'raw_secret_probe', message: '禁止硬编码', severity: 'warn' }
      },
      { dataDir }
    );
    const propSharedMem = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'memory_shared',
        title: '共享降级私有免确认',
        rationale: '降级写私有库不应写仓库',
        draftPayload: { category: 'general', title: '降级私有记忆', guidance: '仅写本机私有库' }
      },
      { dataDir }
    );
    const propPrivateMem = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'memory_private',
        title: '私有升级共享需确认',
        rationale: '升级写共享文件必须确认',
        draftPayload: { category: 'general', title: '升级共享记忆', guidance: '写入仓库共享文件' }
      },
      { dataDir }
    );

    for (const reqParams of [
      { proposalId: propChecklist.id, action: 'approve_private', workspaceRoot: wsA },
      { proposalId: propChecklist.id, decision: 'approved', workspaceRoot: wsA }
    ]) {
      const res = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', reqParams);
      assert.equal(res.ok, false);
      assert.equal(res.requiresConfirmation, true);
      assert.equal(res.targetKind, 'checklist_item');
      assert.equal(res.targetPath, '.tiangong/review-checklist.md');
    }
    assert.equal(existsSync(join(wsA, 'docs', 'review-checklist.md')), false);

    for (const reqParams of [
      { proposalId: propHygiene.id, action: 'approve_private', workspaceRoot: wsA },
      { proposalId: propHygiene.id, decision: 'approved', workspaceRoot: wsA }
    ]) {
      const res = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', reqParams);
      assert.equal(res.ok, false);
      assert.equal(res.requiresConfirmation, true);
      assert.equal(res.targetKind, 'hygiene_rule');
      assert.equal(res.targetPath, '.tiangong/hygiene.json');
    }
    assert.equal(existsSync(join(wsA, '.tiangong', 'hygiene.json')), false);

    const downgradeRes = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propSharedMem.id,
      action: 'approve_private',
      workspaceRoot: wsA
    });
    assert.equal(downgradeRes.ok, true);
    assert.equal(downgradeRes.targetKind, 'memory_private');
    assert.equal(existsSync(join(wsA, '.tiangong', 'memory.json')), false);

    const upgradeNeedConfirm = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propPrivateMem.id,
      action: 'approve_shared',
      workspaceRoot: wsA
    });
    assert.equal(upgradeNeedConfirm.ok, false);
    assert.equal(upgradeNeedConfirm.requiresConfirmation, true);
    assert.equal(upgradeNeedConfirm.targetKind, 'memory_shared');
    assert.equal(upgradeNeedConfirm.targetPath, '.tiangong/memory.json');

    // 2c. Major-4 + Major-3：在 wsA 审批 memory_stack(node) 提案后 wsB 索引应立即同步纳入；非记忆提案不返回 rebuiltWorkspaces
    const propStack = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'memory_stack',
        title: 'stack mem',
        rationale: '跨同栈工作区生效',
        draftPayload: {
          stackTag: 'node',
          category: 'general',
          title: 'stack mem',
          guidance: '所有 Node 工作区均应召回该栈记忆'
        }
      },
      { dataDir }
    );

    capturedEvents.length = 0;
    const stackApproveRes = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propStack.id,
      action: 'approve_private',
      workspaceRoot: wsA
    });
    assert.equal(stackApproveRes.ok, true);
    const idxBAfterStack = readMemoryIndex(hashB, { dataDir });
    assert.equal(idxBAfterStack.entries.some((e) => e.title === 'stack mem'), true);

    const checklistConfirmed = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propChecklist.id,
      action: 'approve_shared',
      workspaceRoot: wsA,
      confirmSharedWrite: true
    });
    assert.equal(checklistConfirmed.ok, true);
    assert.deepEqual(checklistConfirmed.rebuiltWorkspaces, []);

    await new Promise((r) => setTimeout(r, 30));
    const rpcEvoEvent = capturedEvents.find((e) => e.event === 'evolution-updated' && e.payload?.proposalId === propChecklist.id);
    assert.ok(rpcEvoEvent, 'RPC 审批后应广播顶层带 summary 的 evolution-updated');
    assert.equal(typeof rpcEvoEvent.payload.inboxByStatus?.pending, 'number');
    assert.equal(rpcEvoEvent.payload.inboxByStatus.pending, rpcEvoEvent.payload.summary.inboxByStatus.pending);

    // 验证：memory_global 通过 targetKind 覆盖为 memory_shared 时必触发现存确认门禁；确认后落盘并富化 workspaceName
    const propGlobalOverride = createInboxProposal(
      {
        workspaceHash: hashA,
        targetKind: 'memory_global',
        title: '全局提案改选仓库共享',
        rationale: '测试跨范围确认门禁',
        draftPayload: { category: 'pitfall', guidance: '确认后双写仓库共享' }
      },
      { dataDir }
    );
    const inboxListed = await handle.cdpBridge.dispatchRpc('evolution.listInbox', { status: 'pending' });
    const foundProp = inboxListed.items.find((p) => p.id === propGlobalOverride.id);
    assert.equal(foundProp?.workspaceName, 'ws-a');

    const needConfirmOverride = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propGlobalOverride.id,
      action: 'approve_shared',
      targetKind: 'memory_shared',
      workspaceRoot: wsA
    });
    assert.equal(needConfirmOverride.requiresConfirmation, true);
    assert.equal(needConfirmOverride.targetPath, '.tiangong/memory.json');

    const confirmedOverride = await handle.cdpBridge.dispatchRpc('evolution.decideProposal', {
      proposalId: propGlobalOverride.id,
      action: 'approve_shared',
      targetKind: 'memory_shared',
      workspaceRoot: wsA,
      confirmSharedWrite: true
    });
    assert.equal(confirmedOverride.ok, true);
    assert.equal(confirmedOverride.targetKind, 'memory_shared');

    // 验证：evolution.listMemories 支持 excludeArchived 与项目名富化（含持久化历史项目名回溯与按项目名查询）
    recordWorkspaceMeta('hash-archived-proj', {
      workspaceRoot: join(root, 'gone-legacy-repo'),
      name: 'GoneLegacyRepo',
      dataDir
    });
    upsertProjectMemory(
      { workspaceHash: 'hash-archived-proj', scope: 'project_private', title: '历史项目记忆', guidance: '应能回溯项目名', status: 'active' },
      { dataDir }
    );
    upsertProjectMemory(
      { workspaceHash: hashA, scope: 'project_private', title: '已归档隐藏记忆', guidance: '默认不显示', status: 'archived' },
      { dataDir }
    );
    const memNonArchived = await handle.cdpBridge.dispatchRpc('evolution.listMemories', { excludeArchived: true });
    assert.equal(memNonArchived.items.some((m) => m.title === '已归档隐藏记忆'), false);
    const legacyMem = memNonArchived.items.find((m) => m.title === '历史项目记忆');
    assert.equal(legacyMem?.workspaceName, 'GoneLegacyRepo');

    const byProjectQuery = await handle.cdpBridge.dispatchRpc('evolution.listMemories', {
      excludeArchived: true,
      query: 'GoneLegacyRepo'
    });
    assert.equal(byProjectQuery.items.some((m) => m.title === '历史项目记忆'), true);

    // 验证：stackTag 筛选前后端一致支持大小写不敏感子串匹配
    const byStackSub = await handle.cdpBridge.dispatchRpc('evolution.listMemories', {
      excludeArchived: true,
      stackTag: 'NO'
    });
    assert.equal(byStackSub.items.some((m) => m.title === 'stack mem'), true);
  } finally {
    if (handle) {
      await handle.shutdown('evo-fixes-test-done');
    }
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('panel.exportDiagnostics 扩展脱敏（非 Users 盘符/WSL/敏感对象键/Anthropic/AWS/Slack/Basic/URL凭据/短会话ID）且不误伤合法字段', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-diag-extra-redact-'));
  const dataDir = join(root, 'data');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  mkdirSync(dataDir, { recursive: true });

  const customWinPath = 'E:\\dev_private_owner\\sample-proj\\src\\app.mjs';
  const altDriveWinPath = 'D:\\corp_owner\\sample-repo';
  const wslPath = '/mnt/d/corp_owner/app/server.mjs';
  const antKey = ['sk-ant-', 'api03-9A8B7C6D5E4F3G2H1I0J9K8L'].join('');
  const awsKey = ['AKIA', '9A8B7C6D5E4F3G2H'].join('');
  const slackTok = ['xoxb-', '9876543210-abcdefghij'].join('');
  const basicCred = 'dXNlcjpwYXNzMTIzNA==';
  const urlWithCreds = 'https://secret_user:secret_pass@git.internal.local/repo.git';
  const safeHttpsUrl = 'https://github.com/jlxzl/TianGong';

  // 直接追加含嵌套敏感对象键及各类凭据的事件行
  writeFileSync(
    join(dataDir, 'events.jsonl'),
    [
      JSON.stringify({
        ts: Date.now() - 1000,
        event: 'PreToolUse',
        rule: 'extra_redact_1',
        action: 'warn',
        conversationId: 'conv-123456',
        target: altDriveWinPath,
        reason: `p1=${customWinPath} p2=${wslPath} safe=${safeHttpsUrl}`,
        extraMeta: {
          apiKey: 'raw_secret_1234',
          token: 'raw_tok_5678',
          password: 'raw_pwd_9012',
          authorization: `Basic ${basicCred}`
        }
      }),
      JSON.stringify({
        ts: Date.now(),
        event: 'PreToolUse',
        rule: 'extra_redact_2',
        action: 'warn',
        conversationId: 'c12',
        target: wslPath,
        reason: `ant=${antKey} aws=${awsKey} slack=${slackTok} url=${urlWithCreds}`
      })
    ].join('\n') + '\n',
    'utf8'
  );

  const mockSupervisor = {
    listAllRunning: () => [
      {
        name: 'api',
        status: 'running',
        configuredPort: 3000,
        actualPort: 3000,
        workspaceRoot: altDriveWinPath,
        error: ''
      }
    ],
    hasRunningServers: () => true
  };

  const bridge = createCdpBridge({
    dataDir,
    supervisor: mockSupervisor,
    portFile: missingPortFile
  });

  try {
    const res = await bridge.dispatchRpc('panel.exportDiagnostics', {});
    assert.equal(res.ok, true);
    assert.equal(existsSync(res.filePath), true, 'RPC 外层 filePath 应保持真实可读路径');

    const diskText = readFileSync(res.filePath, 'utf8');
    const parsed = JSON.parse(diskText);

    for (const needle of [
      'dev_private_owner',
      'corp_owner',
      '/mnt/d/',
      antKey,
      awsKey,
      slackTok,
      basicCred,
      'secret_user',
      'secret_pass',
      'raw_secret_1234',
      'raw_tok_5678',
      'raw_pwd_9012',
      'conv-123456'
    ]) {
      assert.equal(diskText.includes(needle), false, `诊断包不得泄露：${needle}`);
    }

    assert.equal(parsed.settingsSummary.autoUpdate.repository, FORK_REPOSITORY);
    assert.ok(diskText.includes(safeHttpsUrl), '无凭据 https URL 不得被误伤');
    assert.ok(diskText.includes('<LOCAL_PATH>'));
    assert.ok(diskText.includes('<REDACTED_SECRET>'));
    assert.ok(diskText.includes('https://<REDACTED>@git.internal.local/repo.git'));
    assert.equal(parsed.recentEvents.find((e) => e.rule === 'extra_redact_1')?.conversationId, 'conv***');
    assert.equal(parsed.recentEvents.find((e) => e.rule === 'extra_redact_2')?.conversationId, '***');
    assert.equal(parsed.recentEvents.find((e) => e.rule === 'extra_redact_1')?.extraMeta?.apiKey, '<REDACTED>');
    assert.equal(parsed.recentEvents.find((e) => e.rule === 'extra_redact_1')?.extraMeta?.token, '<REDACTED>');
  } finally {
    await bridge.stop();
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
