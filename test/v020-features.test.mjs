import './helpers/isolate-tiangong-home.mjs';
import { attachReviewMember } from './helpers/review-member-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { auditWorkspaceHygiene } from '../src/core/repo-hygiene-audit.mjs';
import { buildPluginContextTaxReport } from '../src/core/prefix-fingerprint.mjs';
import {
  createDefaultDailyReviewStats,
  readDailyReviewStats,
  recordDailyReviewOutcome
} from '../src/core/daily-review-stats.mjs';
import { buildCapabilitiesSnapshot } from '../src/core/runtime-overview.mjs';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import {
  findProjectDesignSystemPath,
  hasSculta3dIntent,
  hasSculta3dSlashCommand
} from '../src/modules/quota-guard/on-demand-inject.mjs';
import { readSessionDetail } from '../src/core/session-detail.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createV020Fixture(prefix = 'tg-v020-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_user_input_time TEXT,
      last_user_input_step_index INTEGER,
      group_id TEXT
    );
  `);

  function addConv(id, { title = 'test', stepCount = 2, agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
    sumDb
      .prepare(`
        INSERT OR REPLACE INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, agent_name,
          parent_conversation_id, nesting_depth, not_fully_idle, killed,
          last_user_input_time, last_user_input_step_index, group_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        title,
        '',
        stepCount,
        '2026-12-10 10:00:00',
        JSON.stringify([`file:///${workspaceRoot.replace(/\\/g, '/')}`]),
        status,
        'local',
        '',
        agentName,
        parentId,
        0,
        0,
        killed,
        '2026-12-10 10:00:00',
        0,
        ''
      );
  }

  function writeConvDb(convId, now = Date.now()) {
    const convDb = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
    convDb.exec(`
      CREATE TABLE steps (step_index INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, buildStepMetadataBlob(now));
    convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, buildStepMetadataBlob(now + 20));
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, buildGenMetadataBlob({
      modelName: 'Gemini 4 Neon',
      inputTokens: 800,
      outputTokens: 120,
      stepIndices: [1]
    }));
    convDb.close();
  }

  function writeTranscript(convId, entries) {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  }

  function cleanup() {
    try { sumDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }

  return { root, workspaceRoot, dataDir, appDataDir, addConv, writeConvDb, writeTranscript, cleanup };
}

function makeEditEntry(stepIndex, filePath, lineCount = 10) {
  const replacement = Array.from({ length: lineCount }, (_, i) => `const v${i} = ${i};`).join('\n');
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{ name: 'edit_file', args: { Path: filePath, Target: 'const x = 0;', Replacement: replacement } }]
  };
}

function makeReviewEntry(stepIndex) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Model: 'flash', Role: 'Code Reviewer', Prompt: '请对着 git diff 与项目自检清单做正交对抗盲审，检查竞态与边界缺陷' }
    }]
  };
}

test('v0.20 Unhobbling 规则瘦身、方案盲审与 sculta-3d 技能契约', () => {
  const agentsBuf = readFileSync('rules/AGENTS.md');
  // v0.20 瘦身至 10766B，v0.21 仅允许净增 <=600B；v0.23 新增即时记忆协议（净增约 1KB），整体严守 <=12288B 红线
  assert.ok(agentsBuf.length <= 12288, `rules/AGENTS.md 应保持在瘦身预算内 (<=12288B)，当前 ${agentsBuf.length}B`);

  const reviewMd = readFileSync('skills/review/SKILL.md', 'utf8');
  assert.match(reviewMd, /编码前设计文档 \/ 规格盲审/);
  assert.match(reviewMd, /零自动门禁/);
  assert.match(reviewMd, /Spec Blind Reviewer/);

  const uiCraftMd = readFileSync('skills/ui-craft/SKILL.md', 'utf8');
  assert.match(uiCraftMd, /DESIGN\.md/);

  const scultaBuf = readFileSync('skills/sculta-3d/SKILL.md');
  assert.notDeepEqual([...scultaBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const scultaMd = scultaBuf.toString('utf8');
  assert.match(scultaMd, /^---\r?\nname:\s*sculta-3d\r?\ndescription:/);
  assert.match(scultaMd, /npx -y sculta-3d/);
  assert.match(scultaMd, /sculta-3d spec/);
  assert.match(scultaMd, /--strict --critique --scene/);
});

test('v0.20 repo-hygiene-audit: 规则/技能中已退役模型 ID 告警且不误报迁移说明与普通源码', () => {
  const ws = mkdtempSync(join(tmpdir(), 'tg-v020-hygiene-'));
  try {
    mkdirSync(join(ws, 'rules'), { recursive: true });
    mkdirSync(join(ws, 'src'), { recursive: true });

    writeFileSync(join(ws, 'rules', 'AGENTS.md'), [
      '# 测试规则',
      '默认调用 `claude-3-5-sonnet-20241022`、`claude-3.5-sonnet`、`claude-opus-4-20250514` 与 `gemini-1.5-pro` 处理任务。',
      '注意：claude-3-7-sonnet 已退役，迁移时请替代为新模型。',
      '```text',
      'gpt-4-turbo 代码块示例不告警',
      '```',
      '引用测试路径 `test/nonexistent-spec.mjs` 与越界链接 [逃逸](../../../../etc/passwd) 及 `src/../../outside.txt` 应报死链；有效根链接 [工作区根](..) 应放行。'
    ].join('\n'), 'utf8');

    writeFileSync(join(ws, 'src', 'models.mjs'), 'export const LEGACY = "claude-3-5-sonnet";\n', 'utf8');

    const report = auditWorkspaceHygiene(['rules/AGENTS.md', 'src/models.mjs'], {
      workspaceRoot: ws,
      hasRemote: false
    });
    assert.equal(report.blockCount, 0, '过期模型与死链均应为 warn 而非 block');
    const staleFindings = report.findings.filter((f) => f.code === 'stale_model_id');
    assert.equal(staleFindings.length, 4, '应精准命中 4 个未说明退役的过期模型 ID（含点号与日期后缀写法）');
    assert.ok(staleFindings.every((f) => f.file === 'rules/AGENTS.md' && f.line === 2));
    const linkFindings = report.findings.filter((f) => f.code === 'broken_markdown_link');
    assert.equal(linkFindings.length, 3, '有效工作区根链接 [工作区根](..) 不应误报死链或越界');
    assert.ok(linkFindings.some((f) =>
      /不存在的项目路径.*test\/nonexistent-spec\.mjs/.test(f.message)
      && !/越出工作区边界/.test(f.message)
    ));
    assert.ok(linkFindings.some((f) => /越出工作区边界.*etc\/passwd/.test(f.message)));
    assert.ok(linkFindings.some((f) => /越出工作区边界.*outside\.txt/.test(f.message)));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('v0.20 prefix-fingerprint: 插件级上下文税聚合与 24KB/read_file/SessionStart 冲突体检', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-v020-ptax-'));
  const configRoot = join(root, 'config');
  try {
    mkdirSync(join(configRoot, 'plugins', 'agy-fast', 'rules'), { recursive: true });
    mkdirSync(join(configRoot, 'plugins', 'context-mode', 'skills', 'cm-search'), { recursive: true });
    mkdirSync(join(configRoot, 'plugins', 'heavy-pack', 'rules'), { recursive: true });
    mkdirSync(join(configRoot, 'plugins', 'disabled-pack', 'rules'), { recursive: true });

    writeFileSync(join(configRoot, 'config.json'), JSON.stringify({
      plugins: {
        'disabled-pack': { enabled: false }
      }
    }), 'utf8');
    writeFileSync(join(configRoot, 'AGENTS.md'), '# Global\n全局基础规则\n', 'utf8');

    writeFileSync(join(configRoot, 'plugins', 'agy-fast', 'plugin.json'), JSON.stringify({ name: 'agy-fast', version: '1.2.0' }), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'agy-fast', 'rules', 'AGENTS.md'), 'A'.repeat(2048), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'agy-fast', 'mcp_config.json'), JSON.stringify({ mcpServers: { fast: { command: 'node' } } }), 'utf8');

    writeFileSync(join(configRoot, 'plugins', 'context-mode', 'plugin.json'), JSON.stringify({ name: 'context-mode', version: '0.9.0' }), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'context-mode', 'hooks.json'), JSON.stringify({
      'context-mode': {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
        PreToolUse: [{ matcher: '^(read_file|view_file)$', hooks: [{ type: 'command', command: 'echo check' }] }]
      }
    }), 'utf8');
    writeFileSync(
      join(configRoot, 'plugins', 'context-mode', 'skills', 'cm-search', 'SKILL.md'),
      '---\nname: cm-search\ndescription: Search indexed context.\n---\n\n# Body\n' + 'X'.repeat(5000),
      'utf8'
    );

    writeFileSync(join(configRoot, 'plugins', 'heavy-pack', 'plugin.json'), JSON.stringify({ name: 'heavy-pack', version: '2.0.0' }), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'heavy-pack', 'rules', 'AGENTS.md'), 'B'.repeat(26000), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'heavy-pack', 'hooks.json'), JSON.stringify({
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo boot' }] }]
    }), 'utf8');

    writeFileSync(join(configRoot, 'plugins', 'disabled-pack', 'plugin.json'), JSON.stringify({ name: 'disabled-pack' }), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'disabled-pack', 'rules', 'AGENTS.md'), 'C'.repeat(30000), 'utf8');

    // 5. 省略 matcher 的通配 PreToolUse 钩子也必须识别为 interceptsReadFile=true 并触发冲突
    mkdirSync(join(configRoot, 'plugins', 'wildcard-hook-pack'), { recursive: true });
    writeFileSync(join(configRoot, 'plugins', 'wildcard-hook-pack', 'plugin.json'), JSON.stringify({ name: 'wildcard-hook-pack' }), 'utf8');
    writeFileSync(join(configRoot, 'plugins', 'wildcard-hook-pack', 'hooks.json'), JSON.stringify({
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo all' }] }]
    }), 'utf8');

    const report = buildPluginContextTaxReport({ configRoot });
    assert.equal(report.summary.totalEnabledPlugins, 4, '禁用的插件不应计入');
    assert.equal(report.plugins.some((p) => p.name === 'disabled-pack'), false);

    const heavy = report.plugins.find((p) => p.name === 'heavy-pack');
    assert.equal(heavy.ruleSizeStatus, 'over');
    assert.equal(heavy.hooks.hasSessionStart, true);

    const cm = report.plugins.find((p) => p.name === 'context-mode');
    assert.equal(cm.hooks.interceptsReadFile, true);
    assert.equal(cm.skillsCount, 1);
    assert.ok(cm.skillsTokens < 100, '技能索引仅按 frontmatter 估算，不受 5000 字符正文膨胀影响');

    const wildcard = report.plugins.find((p) => p.name === 'wildcard-hook-pack');
    assert.equal(wildcard.hooks.interceptsReadFile, true, '省略 matcher 的通配 PreToolUse 必须判定为覆盖 read_file');

    const conflictCodes = new Set(report.conflicts.map((c) => c.code));
    assert.ok(conflictCodes.has('rule_file_over_24kb'), '应检出超 24KB 规则');
    assert.ok(conflictCodes.has('read_file_hook_conflict'), '应检出 read_file 钩子与 agy-fast 冲突');
    assert.ok(conflictCodes.has('multi_session_start'), '应检出多插件挂载 SessionStart');

    const capWithConfig = buildCapabilitiesSnapshot({
      pluginRoot: process.cwd(),
      settings: DEFAULT_SETTINGS,
      configRoot
    });
    assert.equal(capWithConfig.pluginContextTax.summary.totalEnabledPlugins, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v0.20 daily-review-stats 端到端记录与去重（拦截/通过/定向小修/跳过/达上限）及能力快照聚合', () => {
  const env = createV020Fixture('tg-v020-drstats-');
  const now = 1_767_100_000_000;
  try {
    assert.deepEqual(readDailyReviewStats({ dataDir: env.dataDir }), {
      ...createDefaultDailyReviewStats(),
      totalIntercepted: 0,
      totalPassed: 0,
      totalEvaluated: 0
    });

    // 1. 拦截 commit -> 拦截 stop -> 第 3 次达上限 failOpenCapped（不重复计）
    const c1 = 'conv-dr-1';
    env.addConv(c1);
    env.writeTranscript(c1, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo/src/a.mjs', 25),
      makeEditEntry(3, '/demo/src/b.mjs', 25),
      makeEditEntry(4, '/demo/src/c.mjs', 25)
    ]);
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: c1,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "a"' } }
    }, { ...env, now }).decision, 'deny');
    assert.equal(dispatchHookEvent('Stop', {
      conversationId: c1,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '提交'
    }, { ...env, now: now + 10 }).decision, 'continue');
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: c1,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "b"' } }
    }, { ...env, now: now + 20 }).decision, 'allow');

    // 2. #skip-review 跳过（同一批次连触发 commit + stop 仅计 1 次）
    const c2 = 'conv-dr-2';
    env.addConv(c2);
    env.writeTranscript(c2, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo/src/d.mjs', 70)
    ]);
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: c2,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交 #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "skip"' } }
    }, { ...env, now: now + 30 }).decision, 'allow');
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: c2,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '提交 #skip-review #skip-verify'
    }, { ...env, now: now + 40 }), {});

    // 2.5 低于审查阈值时携带 #skip-review 不应计入 skippedByTag
    const cSmallSkip = 'conv-dr-small-skip';
    env.addConv(cSmallSkip);
    env.writeTranscript(cSmallSkip, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo/src/tiny.mjs', 5)
    ]);
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: cSmallSkip,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '小改 #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "tiny"' } }
    }, { ...env, now: now + 45 }).decision, 'allow');

    // 3. 审后合规通过 passedReviewed
    const c3 = 'conv-dr-3';
    env.addConv(c3);
    env.writeTranscript(c3, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/e.mjs', 70),
      ...attachReviewMember(env, c3, makeReviewEntry(3))
    ]);
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: c3,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '审完提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "ok"' } }
    }, { ...env, now: now + 50 }).decision, 'allow');

    // 4. 审后定向小修放行 passedTargetedFix
    const c4 = 'conv-dr-4';
    env.addConv(c4);
    env.writeTranscript(c4, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/f.mjs', 70),
      ...attachReviewMember(env, c4, makeReviewEntry(3), { path: 'src/f.mjs' }),
      makeEditEntry(5, 'src/f.mjs', 6)
    ]);
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: c4,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '小修提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "fix"' } }
    }, { ...env, now: now + 60 }).decision, 'allow');

    const snap = buildCapabilitiesSnapshot({
      pluginRoot: process.cwd(),
      settings: DEFAULT_SETTINGS,
      dataDir: env.dataDir
    });
    assert.equal(snap.dailyReviewStats.interceptedCommit, 1);
    assert.equal(snap.dailyReviewStats.interceptedStop, 1);
    assert.equal(snap.dailyReviewStats.failOpenCapped, 1);
    assert.equal(snap.dailyReviewStats.skippedByTag, 1);
    assert.equal(snap.dailyReviewStats.passedReviewed, 1);
    assert.equal(snap.dailyReviewStats.passedTargetedFix, 1);
    assert.equal(snap.dailyReviewStats.totalIntercepted, 2);
    assert.equal(snap.dailyReviewStats.totalPassed, 2);
    assert.equal(snap.dailyReviewStats.totalEvaluated, 6);
    assert.equal(snap.guardSummary.sculta3d.mode, 'default');
    assert.equal(snap.pluginContextTax, null, '未显式传入 configRoot/appDataDir/includeLocalPlugins 时应保持单测隔离返回 null');

    // 校验非合法 outcome 被静默忽略
    assert.equal(recordDailyReviewOutcome('invalid_key', { dataDir: env.dataDir }), null);
  } finally {
    env.cleanup();
  }
});

test('v0.20 UI Craft 设计真相源探测：优先 .tiangong/design-system.md，次选根目录 DESIGN.md', () => {
  const wsOnlyDesign = mkdtempSync(join(tmpdir(), 'tg-v020-design-only-'));
  const wsBoth = mkdtempSync(join(tmpdir(), 'tg-v020-design-both-'));
  const wsNone = mkdtempSync(join(tmpdir(), 'tg-v020-design-none-'));
  try {
    writeFileSync(join(wsOnlyDesign, 'DESIGN.md'), '# Design System\n', 'utf8');
    assert.ok(findProjectDesignSystemPath([wsOnlyDesign]).endsWith('/DESIGN.md'));

    mkdirSync(join(wsBoth, '.tiangong'), { recursive: true });
    writeFileSync(join(wsBoth, '.tiangong', 'design-system.md'), '# Claude DS\n', 'utf8');
    writeFileSync(join(wsBoth, 'DESIGN.md'), '# Root DS\n', 'utf8');
    assert.ok(findProjectDesignSystemPath([wsBoth]).endsWith('/.tiangong/design-system.md'));

    assert.equal(findProjectDesignSystemPath([wsNone]), '');
  } finally {
    rmSync(wsOnlyDesign, { recursive: true, force: true });
    rmSync(wsBoth, { recursive: true, force: true });
    rmSync(wsNone, { recursive: true, force: true });
  }
});

test('v0.20 Sculta 3D 意图识别与误触发防护', () => {
  assert.equal(hasSculta3dSlashCommand('请用 /sculta-3d 建一个支架'), true);
  assert.equal(hasSculta3dSlashCommand('/sculta 生成法兰'), true);
  assert.equal(hasSculta3dSlashCommand('讨论一下 `/sculta-3d` 是怎么工作的'), false);

  assert.equal(hasSculta3dIntent('帮我建一个带 4 个螺栓孔的法兰 3D 模型并导出 flange.glb'), true);
  assert.equal(hasSculta3dIntent('用 sculta 生成机架支架并渲染四视图'), true);
  assert.equal(hasSculta3dIntent('修改 bracket.sculta 导出为 .step 文件'), true);
  assert.equal(hasSculta3dIntent('生成一个齿轮参数化建模文件导出 .stl'), true);

  assert.equal(hasSculta3dIntent('什么是 sculta？'), false);
  assert.equal(hasSculta3dIntent('讨论一下是否需要引入 sculta-3d'), false);
  assert.equal(hasSculta3dIntent('用 Three.js 加载 model.glb 并给相机加 OrbitControls'), false);
  assert.equal(hasSculta3dIntent('用 Three.js 给 sculta 导出的 model.glb 加 OrbitControls'), false);
  assert.equal(hasSculta3dIntent('给 Unity 场景角色做骨骼动画和蒙皮'), false);
  assert.equal(hasSculta3dIntent('优化外壳样式 CSS 弹窗布局'), false);
  assert.equal(hasSculta3dIntent('帮我写一个查询订单表的 SQL'), false);
  assert.equal(hasSculta3dIntent('帮我建一个机架点位表 SQL'), false);
  assert.equal(hasSculta3dIntent('修改 WCS 载具调度状态机'), false);
  assert.equal(hasSculta3dIntent('检查 cmake 编译 build/app.obj 链接报错'), false);
});

test('v0.20 Sculta 3D 通道 E 端到端 PreInvocation 自触发、文件轨迹、#skip-3d、开关与 session-detail 呈现', () => {
  const env = createV020Fixture('tg-v020-sculta-');
  const now = 1_767_200_000_000;
  try {
    // 1. 纯后端会话零注入零写盘
    const backendConv = 'conv-backend-silent';
    env.addConv(backendConv, { title: '纯后端' });
    const silentRes = dispatchHookEvent('PreInvocation', {
      conversationId: backendConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我写一个 SQL 查询统计表'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.deepEqual(silentRes, {});
    assert.equal(existsSync(join(env.dataDir, 'state.json')), false, '纯后端会话不得写盘');

    // 2. 3D 建模意图首轮自动唤醒并去重
    const cadConv = 'conv-sculta-intent';
    env.addConv(cadConv, { title: '法兰建模' });
    env.writeConvDb(cadConv, now);
    env.writeTranscript(cadConv, [
      { step_index: 0, type: 'USER_INPUT', content: '帮我建一个带螺栓孔的法兰 3D 模型并导出 .glb #skip-hygiene' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: '好的' }
    ]);

    const res1 = dispatchHookEvent('PreInvocation', {
      conversationId: cadConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我建一个带螺栓孔的法兰 3D 模型并导出 .glb'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 100 });
    assert.equal(Array.isArray(res1.injectSteps), true);
    assert.match(res1.injectSteps[0].systemMessage.systemMessage, /Sculta 3D 唤醒/);
    assert.match(res1.injectSteps[0].systemMessage.systemMessage, /skills\/sculta-3d\/SKILL\.md/);

    // 下一轮同会话去重不重复注入
    const res2 = dispatchHookEvent('PreInvocation', {
      conversationId: cadConv,
      invocationNum: 1,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我建一个带螺栓孔的法兰 3D 模型并导出 .glb'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 200 });
    assert.deepEqual(res2, {});

    // 上下文压缩后用户仅发续跑指令（无显式关键词）应通过 compaction 分支重注锚点并推进 compactionCount
    env.writeTranscript(cadConv, [
      { step_index: 0, type: 'USER_INPUT', content: '帮我建一个带螺栓孔的法兰 3D 模型并导出 .glb #skip-hygiene' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: '好的' },
      { step_index: 2, type: 'CHECKPOINT', content: 'compacted' },
      { step_index: 3, type: 'USER_INPUT', content: '把高度改到 30mm 继续 #skip-hygiene' }
    ]);
    const resCompact = dispatchHookEvent('PreInvocation', {
      conversationId: cadConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '把高度改到 30mm 继续 #skip-hygiene'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 250 });
    assert.equal(Array.isArray(resCompact.injectSteps), true, '压缩后续做应触发 compaction 重注');
    assert.match(resCompact.injectSteps[0].systemMessage.systemMessage, /压缩后锚点重注·Sculta 3D/);

    // 压缩重注后再发一轮（未再压缩）不应重复重注
    const resCompactAgain = dispatchHookEvent('PreInvocation', {
      conversationId: cadConv,
      invocationNum: 1,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '把高度改到 30mm 继续'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 280 });
    assert.deepEqual(resCompactAgain, {});

    // session-detail 正确呈现 sculta_3d 唤醒与 #skip-hygiene 逃生口
    const detail = readSessionDetail(cadConv, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 300 });
    assert.equal(detail.guardContext.sculta3dMode, 'default');
    assert.ok(detail.guardContext.onDemandInjections.some((i) => i.channel === 'sculta_3d' && i.signal === 'compaction' && i.compactionCount === 1));
    assert.ok(detail.guardContext.escapeHatches.includes('#skip-hygiene'));

    // 3. .sculta 文件轨迹信号（invocationNum >= 1）触发
    const trailConv = 'conv-sculta-trail';
    env.addConv(trailConv, { title: '脚本轨迹' });
    env.writeTranscript(trailConv, [
      { step_index: 0, type: 'USER_INPUT', content: '改一下这个文件' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: '/demo/parts/flange.sculta' } }]
      }
    ]);
    const resTrail = dispatchHookEvent('PreInvocation', {
      conversationId: trailConv,
      invocationNum: 1,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '改一下这个文件'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 400 });
    assert.equal(Array.isArray(resTrail.injectSteps), true);
    assert.match(resTrail.injectSteps[0].systemMessage.systemMessage, /\.sculta 文件轨迹/);

    // 4. #skip-3d 逃生口跳过
    const skipConv = 'conv-sculta-skip';
    env.addConv(skipConv, { title: '跳过 3D' });
    const resSkip = dispatchHookEvent('PreInvocation', {
      conversationId: skipConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '建一个法兰 3D 模型 #skip-3d'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.deepEqual(resSkip, {});

    // 5. 关闭 sculta3d 设置 -> 仅注入一次关闭覆写，不唤醒技能
    saveSettings({
      modules: { quotaGuard: { sculta3d: { enabled: false, autoInjectEnabled: true } } }
    }, { dataDir: env.dataDir });
    const loaded = loadSettings({ dataDir: env.dataDir });
    assert.equal(loaded.modules.quotaGuard.sculta3d.enabled, false);

    const offConv = 'conv-sculta-off';
    env.addConv(offConv, { title: '关闭 3D' });
    const resOff = dispatchHookEvent('PreInvocation', {
      conversationId: offConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我建一个法兰 3D 模型'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 600 });
    assert.equal(resOff.injectSteps.length, 1);
    assert.match(resOff.injectSteps[0].systemMessage.systemMessage, /Sculta 3D 建模自触发: 关闭/);

    // 第 2 次调用同会话去重，不重复注入关闭覆写
    const resOffAgain = dispatchHookEvent('PreInvocation', {
      conversationId: offConv,
      invocationNum: 1,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我建一个法兰 3D 模型'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 620 });
    assert.deepEqual(resOffAgain, {});

    // 切到 manual_only -> 注入仅手动声明；恢复 default -> 注入恢复开启声明
    saveSettings({
      modules: { quotaGuard: { sculta3d: { enabled: true, autoInjectEnabled: false } } }
    }, { dataDir: env.dataDir });
    const resManual = dispatchHookEvent('PreInvocation', {
      conversationId: offConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我建一个法兰 3D 模型'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 640 });
    assert.equal(resManual.injectSteps.length, 1);
    assert.match(resManual.injectSteps[0].systemMessage.systemMessage, /仅手动模式/);

    saveSettings({
      modules: { quotaGuard: { sculta3d: { enabled: true, autoInjectEnabled: true } } }
    }, { dataDir: env.dataDir });
    const resRestored = dispatchHookEvent('PreInvocation', {
      conversationId: offConv,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '普通问答'
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 660 });
    assert.equal(resRestored.injectSteps.length, 1);
    assert.match(resRestored.injectSteps[0].systemMessage.systemMessage, /已恢复开启/);
  } finally {
    env.cleanup();
  }
});
