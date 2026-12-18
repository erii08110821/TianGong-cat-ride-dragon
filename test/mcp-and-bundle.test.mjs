import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { appendEvent, readEvents } from '../src/core/events.mjs';
import { readRoutingStats, recordLightweightRoute } from '../src/core/routing-stats.mjs';
import {
  collectReleaseBundle,
  DEPLOY_FILES,
  encodeReleaseBundle,
  releaseBundleFilename,
  REQUIRED_CORE_FILES,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import { runUpdateInstall } from '../src/core/updater.mjs';
import { FORK_ORIGIN } from '../src/core/fork-meta.mjs';
import { createTianGongMcpServer } from '../src/mcp/server.mjs';

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
  'disabled'
]);

function runMcpSession(args, requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TIANGONG_DISABLE_BG_UPDATER: '1', ...extraEnv }
    });
    let buf = '';
    let stderr = '';
    const byId = new Map();

    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) byId.set(msg.id, msg);
        } catch {}
      }
    });

    const waitId = async (id) => {
      for (let i = 0; i < 60; i++) {
        if (byId.has(id)) return byId.get(id);
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`MCP timeout for id=${id}; stderr=${stderr}`);
    };

    (async () => {
      try {
        const results = {};
        for (const req of requests) {
          child.stdin.write(JSON.stringify(req) + '\n');
          if (req.id !== undefined) {
            results[req.id] = await waitId(req.id);
          }
        }
        child.kill();
        resolve({ results, stderr });
      } catch (err) {
        child.kill();
        reject(err);
      }
    })();
  });
}

import { saveSettings, resetSettings } from '../src/core/settings.mjs';

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function assertSafeClientBundle(name, bundleText) {
  assert.ok(bundleText.includes('currentColor'), `${name} 内联 SVG 必须使用 currentColor`);
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(bundleText), false, `${name} 禁止 innerHTML`);
  assert.equal(bundleText.includes('agy-powertools'), false, `${name} 严禁包含 agy-powertools 符号`);
  assert.equal(bundleText.includes('/main.js'), false, `${name} 严禁包含 /main.js 抓取逻辑`);
  assert.equal(/\p{Extended_Pictographic}/u.test(bundleText), false, `${name} 严禁包含 emoji`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(bundleText)), false, `${name} 严禁包含转义 emoji`);
}

test('MCP Server bundle & 左侧栏原生面板产物门禁：仅暴露 5 个 dev_server_* 与 5 个 memory_* 工具、无旧 MCP App 残留且前端构建合规', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-'));
  try {
    const { results, stderr } = await runMcpSession(
      ['dist/mcp-server.mjs', '--data-dir', dataDir],
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
      ]
    );

    const nonWarningStderr = stderr
      .split(/\r?\n/)
      .filter((line) => line.trim() && !/ExperimentalWarning:\s*SQLite|--trace-warnings/.test(line))
      .join('\n');
    assert.equal(nonWarningStderr, '');
    assert.equal(results[1].result.serverInfo.name, 'tiangong');

    // 验证仅暴露 5 个 dev_server_* 与 5 个 memory_* 模型协同工具，旧 open_tiangong / tg_* 与 dist/app.html 均已彻底清理
    const tools = results[2].result.tools;
    const expectedModelTools = new Set([
      'dev_server_list',
      'dev_server_configure',
      'dev_server_start',
      'dev_server_stop',
      'dev_server_logs',
      'memory_save',
      'memory_update',
      'memory_forget',
      'memory_get',
      'memory_search'
    ]);
    assert.equal(tools.length, 10);
    assert.deepEqual(new Set(tools.map((t) => t.name)), expectedModelTools);
    assert.equal(existsSync('dist/app.html'), false, '不应再生成已废弃的 dist/app.html');

    // 验证左侧栏原生主面板与会话三 Tab 编译产物及模板门禁（零 innerHTML、零外链、零内联事件、currentColor、版本号同步）
    assert.equal(existsSync('dist/sidebar-panel.js'), true, '构建后应生成 dist/sidebar-panel.js');
    const sidebarBundle = readFileSync('dist/sidebar-panel.js', 'utf8');
    const templateHtml = readFileSync('src/ui/index.html', 'utf8');
    const pkgVer = JSON.parse(readFileSync('package.json', 'utf8')).version;

    assert.ok(sidebarBundle.length > 5000 && Buffer.byteLength(sidebarBundle, 'utf8') < 1024 * 1024);
    assert.ok(sidebarBundle.includes(`v${pkgVer}`), '侧栏主面板产物版本号必须由构建脚本与 package.json 同步注入');
    assertSafeClientBundle('dist/sidebar-panel.js', sidebarBundle);

    assert.equal(existsSync('dist/session-tabs.js'), true, '构建后应生成 dist/session-tabs.js');
    const sessionTabsBundle = readFileSync('dist/session-tabs.js', 'utf8');
    assert.ok(sessionTabsBundle.length > 50 && Buffer.byteLength(sessionTabsBundle, 'utf8') < 1024 * 1024);
    assertSafeClientBundle('dist/session-tabs.js', sessionTabsBundle);
    const stylesCss = readFileSync('src/ui/styles.css', 'utf8');
    assert.match(stylesCss, /\.tg-panel-surface\s*\{[\s\S]*?overflow-y:\s*auto;/, '滚动容器必须位于 ShadowRoot 内的 .tg-panel-surface，避免被宿主层 overflow:hidden 覆盖');
    assert.match(stylesCss, /\.tg-panel-surface\s*\{[\s\S]*?scrollbar-color:/, '标准 scrollbar-color 必须直接作用于可滚动容器 .tg-panel-surface');
    assert.match(templateHtml, /启动时自动检查更新/);
    assert.match(templateHtml, /空闲时自动热更新/);
    assert.equal(/step="10"|step="5"/.test(templateHtml), false, '数字阈值输入框不得使用 step=5/10 导致合法值被 stepMismatch 回滚');
    assert.ok(templateHtml.includes('value="rolled-back"') && templateHtml.includes('value="failed"'), '日志筛选应包含 failed 与 rolled-back');
    assert.ok(templateHtml.includes('id="weekly-soft-pct"'), '设置面板应包含周限额软冻结线输入框');
    assert.equal(templateHtml.includes('id="max-review-rounds"'), false, '设置面板不应再保留带病放行的最大审改轮次输入框');
    assert.ok(templateHtml.includes('events-stats-bar') && templateHtml.includes('id="stat-lightweight-count"') && templateHtml.includes('id="stat-blocked-count"') && templateHtml.includes('id="stat-total-saved"') && templateHtml.includes('id="stat-cache-hit-rate"'), '守护与能力页签顶部应包含正反馈与缓存健康统计条');
    assert.ok(templateHtml.includes('id="tab-guard"') && templateHtml.includes('id="tab-services"') && templateHtml.includes('id="tab-settings"'), '主导航应包含守护与能力、后台服务与独立设置中心页签');
    assert.ok(templateHtml.includes('id="doc-preview-dialog"') && templateHtml.includes('id="services-tasks-table"'), '模板应包含只读原文预览弹窗与后台任务健康表');
    assert.equal(templateHtml.includes('class="module-nav"'), false, '重构后不应残留旧顶部重复胶囊导航 .module-nav');
    assert.match(stylesCss, /dialog:modal\s*\{[\s\S]*?overscroll-behavior:\s*contain;/, '模态弹窗必须阻止滚动穿透');
    assert.match(stylesCss, /\.manual-cmd-wrap\[hidden\]\s*\{[\s\S]*?display:\s*none;/, '手动启动命令框在 hidden 时必须被隐藏，避免被 flex 覆盖');
    assert.ok(templateHtml.includes('value="CacheMonitor"') && templateHtml.includes('value="anomaly"'), '日志筛选应包含 CacheMonitor 与 anomaly');
    assert.equal(/<script\b/i.test(templateHtml), false, '静态模板禁止包含 script 标签');
    assert.equal(/<link[^>]+href=["']https?:/i.test(templateHtml), false, '静态模板禁止外链样式表');
    assert.equal(/\sonclick=/i.test(templateHtml), false, '静态模板禁止内联 onclick 处理器');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('仓库编码与合规门禁：.ps1 UTF-8 带 BOM、JSON 无 BOM、plugin.json 白名单、AGENTS.md 无硬编码模型', () => {
  // .ps1 必须带 UTF-8 BOM
  const ps1 = readFileSync('scripts/install.ps1');
  assert.deepEqual([...ps1.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/install.ps1 必须为 UTF-8 带 BOM');

  // JSON 必须无 BOM（含已落盘的 Sidecar 声明文件）
  const jsonTargets = ['plugin.json', 'hooks.json', 'mcp_config.json', 'package.json'];
  if (existsSync('sidecars/native-bridge/sidecar.json')) {
    jsonTargets.push('sidecars/native-bridge/sidecar.json');
  }
  for (const jsonFile of jsonTargets) {
    const buf = readFileSync(jsonFile);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${jsonFile} 不能带 UTF-8 BOM`);
    JSON.parse(buf.toString('utf8'));
  }

  // plugin.json 顶层键白名单
  const pluginJson = JSON.parse(readFileSync('plugin.json', 'utf8'));
  for (const key of Object.keys(pluginJson)) {
    assert.ok(ALLOWED_PLUGIN_JSON_KEYS.has(key), `plugin.json 存在未知顶层字段：${key}`);
  }
  assert.equal(pluginJson.name, 'tiangong');
  assert.equal(pluginJson.displayName, '天工 · 猫猫骑龙');
  assert.equal(pluginJson.suggestedPrompts.length, 3);

  // plugin.json 与 package.json 版本一致性，且 UI 模板使用 __TIANGONG_VERSION__ 占位符无过时版本号
  const pkgJson = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pluginJson.version, pkgJson.version);
  assert.ok(readFileSync('src/ui/index.html', 'utf8').includes('v__TIANGONG_VERSION__'));
  assert.ok(readFileSync('src/ui/app.ts', 'utf8').includes('export function mountTianGongPanel'));
  assert.equal(readFileSync('src/ui/app.ts', 'utf8').includes('@modelcontextprotocol/ext-apps'), false, '前端主面板不应再依赖 @modelcontextprotocol/ext-apps');
  assert.match(readFileSync('README.md', 'utf8'), /tiangong-v\*\/ 子目录/);

  // assets/logo.svg 极简单色线框与双主题自适应门禁
  const logoBuf = readFileSync('assets/logo.svg');
  assert.notDeepEqual([...logoBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'assets/logo.svg 不能带 UTF-8 BOM');
  const logoSvg = logoBuf.toString('utf8');
  assert.ok(logoSvg.includes('viewBox="0 0 128 128"'), 'assets/logo.svg 必须使用 viewBox="0 0 128 128"');
  assert.ok(logoSvg.includes('fill="none"'), 'assets/logo.svg 必须使用 fill="none" 透明线框');
  assert.ok(logoSvg.includes('prefers-color-scheme: dark'), 'assets/logo.svg 必须内置深浅色主题媒体查询');
  assert.ok(logoSvg.includes('tg-logo-stroke'), 'assets/logo.svg 必须统一使用 tg-logo-stroke 描边类');
  assert.ok(logoSvg.includes('stroke-linecap="round"') && logoSvg.includes('stroke-linejoin="round"'), 'assets/logo.svg 必须使用圆角描边');
  assert.equal(/<linearGradient|<radialGradient/i.test(logoSvg), false, 'assets/logo.svg 禁止包含渐变定义');
  assert.equal(/#2563EB|#0891B2|#0D9488|#FBBF24|#EA580C|#F59E0B/i.test(logoSvg), false, 'assets/logo.svg 禁止残留旧版渐变色值');
  assert.equal(/\p{Extended_Pictographic}/u.test(logoSvg), false, 'assets/logo.svg 禁止包含 emoji');

  // src/sidecar/session-tabs.js 源码编码与安全门禁
  const sessionTabsSrcBuf = readFileSync('src/sidecar/session-tabs.js');
  assert.notDeepEqual([...sessionTabsSrcBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'src/sidecar/session-tabs.js 不能带 UTF-8 BOM');
  const sessionTabsSrc = sessionTabsSrcBuf.toString('utf8');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(sessionTabsSrc), false, 'src/sidecar/session-tabs.js 禁止 innerHTML');
  assert.equal(sessionTabsSrc.includes('agy-powertools'), false, 'src/sidecar/session-tabs.js 严禁包含 agy-powertools 符号');
  assert.equal(sessionTabsSrc.includes('/main.js'), false, 'src/sidecar/session-tabs.js 严禁包含 /main.js');
  assert.equal(/\p{Extended_Pictographic}/u.test(sessionTabsSrc), false, 'src/sidecar/session-tabs.js 禁止包含 emoji');

  // rules/AGENTS.md 薄常驻主干门禁：瘦身远离 24KB 截断线、无 frontmatter、无硬编码模型、零 @coordinator，核心细则由 skills/swarm-playbook/SKILL.md 按需承载
  const agentsMdBuf = readFileSync('rules/AGENTS.md');
  assert.notDeepEqual([...agentsMdBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'rules/AGENTS.md 不能带 UTF-8 BOM');
  assert.ok(agentsMdBuf.length <= 14000, `rules/AGENTS.md 应保持瘦身主干（<=14KB），当前 ${agentsMdBuf.length} 字节`);
  const agentsMd = agentsMdBuf.toString('utf8');
  assert.equal(agentsMd.startsWith('---'), false, '插件内 rules/AGENTS.md 不应包含 YAML frontmatter');
  assert.equal(/gemini-4-(?:neon|hydrogen|carbon|argon)|gemini-3\.8-flash|(?:gemini|claude|gpt)-[a-z0-9]/i.test(agentsMd), false, '静态规则不应写死具体模型 ID');
  assert.equal(agentsMd.includes('@coordinator'), false, 'rules/AGENTS.md 正文不应拼出字面量 @coordinator 导致模板复述误唤醒');
  assert.match(agentsMd, /skills\/swarm-playbook\/SKILL\.md/);
  assert.match(agentsMd, /dist\/blueprint-cli\.mjs/);
  assert.match(agentsMd, /\.tiangong\/swarm-blueprint\.json/);
  assert.match(agentsMd, /0 Critical \/ 0 Major \/ 0 Minor/);
  assert.match(agentsMd, /干净 L1 终审/);
  assert.match(agentsMd, /dev_server_start/);
  assert.match(agentsMd, /可选 `env` 临时环境变量覆盖/);
  assert.match(agentsMd, /Orchestrator/);
  assert.match(agentsMd, /Wave 0/);
  assert.match(agentsMd, /workspace: "inherit"/);
  assert.match(agentsMd, /workspace: "share"/);
  assert.match(agentsMd, /flow-image/);
  assert.match(agentsMd, /image-generator/);
  assert.match(agentsMd, /accounts\.google\.com/);
  assert.match(agentsMd, /send_message/);
  assert.match(agentsMd, /正交对抗只读子代理/);
  assert.match(agentsMd, /blind|盲审 diff/);
  assert.match(agentsMd, /docs\/review-checklist\.md/);
  assert.match(agentsMd, /反假完工红线/);
  assert.match(agentsMd, /BLOCKED.*PARTIAL/);
  assert.match(agentsMd, /\.system_generated\/swarm\/plan\.json/);
  assert.match(agentsMd, /manage_subagents\(kill\)/);
  assert.equal(agentsMd.includes('最大审改轮次'), false, 'rules/AGENTS.md 不应再包含满轮数带病放行条款');

  // skills/swarm-playbook/SKILL.md 次级施工手册门禁：承载完整 5 段蓝图、审改 5 要素规格、测试反证、干净 L1 终审与缓存经济学
  const playbookBuf = readFileSync('skills/swarm-playbook/SKILL.md');
  assert.notDeepEqual([...playbookBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'skills/swarm-playbook/SKILL.md 不能带 UTF-8 BOM');
  const playbook = playbookBuf.toString('utf8');
  assert.match(playbook, /^---\r?\nname:\s*swarm-playbook\r?\ndescription:/);
  assert.equal(playbook.includes('@coordinator'), false, 'swarm-playbook 正文不应拼出字面量 @coordinator');
  assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(playbook), false, 'swarm-playbook 严禁包含本机绝对路径');
  assert.match(playbook, /审查出方案、修复只落地/);
  assert.match(playbook, /唯一拍板的修复规格/);
  assert.match(playbook, /严禁开放式方向表述/);
  assert.match(playbook, /缺决策退回规则/);
  assert.match(playbook, /精确现象、报错原文与期望标准/);
  assert.match(playbook, /同款决策完备修复规格/);
  assert.match(playbook, /不设硬轮次上限/);
  assert.match(playbook, /0 Critical \/ 0 Major \/ 0 Minor/);
  assert.match(playbook, /扩展复审/);
  assert.match(playbook, /反证检查/);
  assert.match(playbook, /干净 L1 终审/);
  assert.match(playbook, />500 行/);
  assert.match(playbook, /3,500/);
  assert.match(playbook, /防误唤醒约束/);
  assert.match(playbook, /多路并行实施波次/);
  assert.match(playbook, /150K/);
  assert.match(playbook, /git diff --stat/);
  assert.ok(DEPLOY_FILES.includes('skills/swarm-playbook/SKILL.md'), 'DEPLOY_FILES 必须包含 skills/swarm-playbook/SKILL.md');

  // skills/review/SKILL.md 统一审查技能与 docs/review-checklist.md 项目自检清单门禁
  const reviewSkillBuf = readFileSync('skills/review/SKILL.md');
  assert.notDeepEqual([...reviewSkillBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'skills/review/SKILL.md 不能带 UTF-8 BOM');
  const reviewSkill = reviewSkillBuf.toString('utf8');
  assert.match(reviewSkill, /^---\r?\nname:\s*review\r?\ndescription:/);
  assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(reviewSkill), false, 'skills/review/SKILL.md 严禁包含本机绝对路径');
  assert.match(reviewSkill, /正交对抗/);
  assert.match(reviewSkill, /docs\/review-checklist\.md/);
  assert.match(reviewSkill, /未证实不上报/);
  assert.match(reviewSkill, /已验证 vs 未验证边界分栏/);
  assert.match(reviewSkill, /性能与量化宣称必附复现证据/);
  assert.ok(DEPLOY_FILES.includes('skills/review/SKILL.md'), 'DEPLOY_FILES 必须包含 skills/review/SKILL.md');

  const checklistBuf = readFileSync('docs/review-checklist.md');
  assert.notDeepEqual([...checklistBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'docs/review-checklist.md 不能带 UTF-8 BOM');
  assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(checklistBuf.toString('utf8')), false, 'docs/review-checklist.md 严禁包含本机绝对路径');
  assert.ok(DEPLOY_FILES.includes('dist/blueprint-cli.mjs'), 'DEPLOY_FILES 必须包含 dist/blueprint-cli.mjs');
  assert.match(ps1.toString('utf8'), /skills\\swarm-playbook\\SKILL\.md/, 'scripts/install.ps1 必须部署 skills\\swarm-playbook\\SKILL.md');
  assert.match(ps1.toString('utf8'), /dist\\blueprint-cli\.mjs/, 'scripts/install.ps1 必须部署 dist\\blueprint-cli.mjs');

  // skills/handoff/SKILL.md 包含 inherit 与 share 双工作区收口与清理指引
  const handoffSkill = readFileSync('skills/handoff/SKILL.md', 'utf8');
  assert.match(handoffSkill, /workspace: "inherit"/);
  assert.match(handoffSkill, /workspace: "share"/);
  assert.match(handoffSkill, /严禁触碰 Git 暂存区/);

  // skills/flow-image/SKILL.md 编码、frontmatter、核心安全/登录/预览约定及打包部署一致性门禁
  const flowSkillBuf = readFileSync('skills/flow-image/SKILL.md');
  assert.notDeepEqual([...flowSkillBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'skills/flow-image/SKILL.md 不能带 UTF-8 BOM');
  const flowSkill = flowSkillBuf.toString('utf8');
  assert.match(flowSkill, /^---\r?\nname:\s*flow-image\r?\ndescription:/);
  assert.match(flowSkill, /Model:\s*"flash"/);
  assert.match(flowSkill, /https:\/\/flow\.google\.com\//);
  assert.match(flowSkill, /browser_sandbox\/uploads\//);
  assert.match(flowSkill, /BROWSER_HOST_FACTS/);
  assert.match(flowSkill, /accounts\.google\.com/);
  assert.match(flowSkill, /send_message/);
  assert.match(flowSkill, /flow-previews\//);
  assert.match(flowSkill, /image-generator/);
  assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(flowSkill), false, '技能文档严禁包含本机绝对路径');
  assert.ok(DEPLOY_FILES.includes('skills/flow-image/SKILL.md'), 'DEPLOY_FILES 必须包含 skills/flow-image/SKILL.md');
  assert.match(ps1.toString('utf8'), /skills\\flow-image\\SKILL\.md/, 'scripts/install.ps1 必须部署 skills\\flow-image\\SKILL.md');

  // pause / resume / relay 三技能及 dist/relay-cli.mjs 编码、脱敏、打包与安装脚本一致性门禁
  for (const skillName of ['pause', 'resume', 'relay']) {
    const relPath = `skills/${skillName}/SKILL.md`;
    const buf = readFileSync(relPath);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${relPath} 不能带 UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.match(text, new RegExp(`^---\\r?\\nname:\\s*${skillName}\\r?\\ndescription:`));
    assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(text), false, `${relPath} 严禁包含本机绝对路径`);
    assert.ok(DEPLOY_FILES.includes(relPath), `DEPLOY_FILES 必须包含 ${relPath}`);
    assert.ok(ps1.toString('utf8').includes(`skills\\${skillName}\\SKILL.md`), `scripts/install.ps1 必须部署 skills\\${skillName}\\SKILL.md`);
  }
  assert.ok(DEPLOY_FILES.includes('dist/relay-cli.mjs'), 'DEPLOY_FILES 必须包含 dist/relay-cli.mjs');
  assert.match(ps1.toString('utf8'), /dist\\relay-cli\.mjs/, 'scripts/install.ps1 必须部署 dist\\relay-cli.mjs');

  // ui-craft 技能、术语表及 dist/ui-audit-cli.mjs 编码、脱敏、打包与安装脚本一致性门禁
  for (const relPath of ['skills/ui-craft/SKILL.md', 'skills/ui-craft/references/lexicon.md']) {
    assert.ok(DEPLOY_FILES.includes(relPath), `DEPLOY_FILES 必须包含 ${relPath}`);
    assert.equal(existsSync(relPath), true, `${relPath} 必须存在`);
    const buf = readFileSync(relPath);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${relPath} 不能带 UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.equal(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//i.test(text), false, `${relPath} 严禁包含本机绝对路径`);
    assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${relPath} 禁止包含 emoji`);
    if (relPath.endsWith('SKILL.md')) {
      assert.match(text, /^---\r?\nname:\s*ui-craft\r?\ndescription:/);
    }
    if (relPath.endsWith('lexicon.md')) {
      const nums = [...text.matchAll(/^\|\s*(\d+)\s*\|/gm)].map((m) => Number(m[1]));
      assert.equal(nums.length, 130, 'lexicon.md 必须精确包含 130 项术语');
      assert.deepEqual(nums, Array.from({ length: 130 }, (_, idx) => idx + 1), 'lexicon.md 必须保持 1..130 连续编号无缺漏重号');
    }
  }
  assert.ok(DEPLOY_FILES.includes('dist/ui-audit-cli.mjs'), 'DEPLOY_FILES 必须包含 dist/ui-audit-cli.mjs');
  assert.ok(REQUIRED_CORE_FILES.includes('dist/ui-audit-cli.mjs'), 'REQUIRED_CORE_FILES 必须包含 dist/ui-audit-cli.mjs');
  assert.match(ps1.toString('utf8'), /skills\\ui-craft\\SKILL\.md/, 'scripts/install.ps1 必须部署 skills\\ui-craft\\SKILL.md');
  assert.match(ps1.toString('utf8'), /skills\\ui-craft\\references\\lexicon\.md/, 'scripts/install.ps1 必须部署 skills\\ui-craft\\references\\lexicon.md');
  assert.match(ps1.toString('utf8'), /dist\\ui-audit-cli\.mjs/, 'scripts/install.ps1 必须部署 dist\\ui-audit-cli.mjs');
  assert.match(ps1.toString('utf8'), /skills\\ui-craft\\references'\)/, 'scripts/install.ps1 必须创建 skills\\ui-craft\\references 目录');

  // hygiene-audit-cli 打包白名单与安装脚本一致性门禁
  assert.ok(DEPLOY_FILES.includes('dist/hygiene-audit-cli.mjs'), 'DEPLOY_FILES 必须包含 dist/hygiene-audit-cli.mjs');
  assert.ok(REQUIRED_CORE_FILES.includes('dist/hygiene-audit-cli.mjs'), 'REQUIRED_CORE_FILES 必须包含 dist/hygiene-audit-cli.mjs');
  assert.match(ps1.toString('utf8'), /dist\\hygiene-audit-cli\.mjs/, 'scripts/install.ps1 必须部署 dist\\hygiene-audit-cli.mjs');
  const buildScript = readFileSync('scripts/build.mjs', 'utf8');
  assert.match(buildScript, /src\/cli\/hygiene-audit-cli\.mjs/, 'scripts/build.mjs 必须打包 src/cli/hygiene-audit-cli.mjs');
  assert.match(buildScript, /dist\/hygiene-audit-cli\.mjs/, 'scripts/build.mjs 必须输出 dist/hygiene-audit-cli.mjs');

  // C1：DEPLOY_FILES 非 dist/ 文件绝不能被 .gitignore 忽略（保留根目录 /references/ 忽略；无 git 时 Fail-Open）
  const gitRepoCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (!gitRepoCheck.error && gitRepoCheck.status === 0 && gitRepoCheck.stdout.trim() === 'true') {
    const nonDistDeployFiles = DEPLOY_FILES.filter((f) => !f.startsWith('dist/'));
    const deployIgnoreCheck = spawnSync('git', ['check-ignore', '-v', '--no-index', ...nonDistDeployFiles], { encoding: 'utf8' });
    assert.equal(
      deployIgnoreCheck.status,
      1,
      `DEPLOY_FILES 非 dist/ 文件禁止被 .gitignore 忽略：\n${deployIgnoreCheck.stdout || deployIgnoreCheck.stderr}`
    );
    const rootRefIgnoreCheck = spawnSync('git', ['check-ignore', '-v', '--no-index', 'references/'], { encoding: 'utf8' });
    assert.equal(rootRefIgnoreCheck.status, 0, '仓库根目录 references/ 必须继续被 .gitignore 忽略');
    assert.match(rootRefIgnoreCheck.stdout, /\/references\//, '根目录 references/ 须命中 /references/ 规则');
  }
});

async function connectInMemoryMcp(options = {}) {
  const server = createTianGongMcpServer(options);
  const client = new Client({ name: 'tiangong-unit-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport)
  ]);
  return {
    client,
    server,
    async close() {
      await Promise.allSettled([client.close(), server.close()]);
    }
  };
}

test('MCP 保存和更新拒绝拼错的提醒分组，不回显未知键，不改动正文', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-conditions-'));
  const { client, close } = await connectInMemoryMcp({ dataDir });
  t.after(async () => { await close(); rmSync(dataDir, { recursive: true, force: true }); });
  const save = triggers => client.callTool({ name: 'memory_save', arguments: {
    title: '构建前检查', type: 'lesson', body: '先核对脚本', workspaceRoot: dataDir, triggers
  } });
  const bad = { 'command-never-echo': ['example build'] };
  const first = await save(bad);
  assert.equal(first.isError, true);
  assert.doesNotMatch(JSON.stringify(first), /never-echo/);
  const saved = await save({ commands: ['example build'] });
  const id = saved.structuredContent.id;
  assert.ok(id);
  const update = await client.callTool({ name: 'memory_update',
    arguments: { id, body: '被拒绝的正文', reason: '更正', triggers: bad } });
  assert.equal(update.isError, true);
  assert.doesNotMatch(JSON.stringify(update), /never-echo/);
  const result = await client.callTool({ name: 'memory_get', arguments: { ids: [id] } });
  assert.match(JSON.stringify(result), /先核对脚本/);
  assert.doesNotMatch(JSON.stringify(result), /被拒绝的正文/);
});

test('MCP Server dev_server 门控、热更新联动与离线兜底行为', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-gate-'));
  const calls = [];
  let forceOffline = false;

  const mockSidecarRequest = async (path, opts = {}) => {
    calls.push({ path, opts });
    if (forceOffline) {
      return {
        ok: false,
        status: 0,
        code: 'SIDECAR_UNAVAILABLE',
        error: '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。'
      };
    }
    if (path === '/settings/reload') {
      return { ok: true, status: 200, data: { ok: true } };
    }
    if (path === '/servers/start') {
      return {
        ok: true,
        status: 200,
        data: {
          server: { name: opts.body?.name, status: 'running', pid: 4321, url: 'http://localhost:5173' },
          ready: true,
          url: 'http://localhost:5173',
          recentLogs: []
        }
      };
    }
    return { ok: true, status: 200, data: {} };
  };

  const session = await connectInMemoryMcp({ dataDir, sidecarRequestFn: mockSidecarRequest });
  try {
    const listed = await session.client.listTools();
    assert.equal(listed.tools.length, 10);
    assert.deepEqual(
      new Set(listed.tools.filter((t) => t.name.startsWith('dev_server_')).map((t) => t.name)),
      new Set(['dev_server_list', 'dev_server_configure', 'dev_server_start', 'dev_server_stop', 'dev_server_logs'])
    );

    // 1. dev_server_start client timeoutMs 须覆盖 (timeoutSec + 10) * 1000
    await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: process.cwd(), name: 'web', timeoutSec: 45 }
    });
    const startCall = calls.find((c) => c.path === '/servers/start');
    assert.ok(startCall);
    assert.equal(startCall.opts.body.waitForReady, true);
    assert.ok(startCall.opts.timeoutMs >= 55000);

    // 2. 关闭 agentToolsEnabled 后门控 5 个模型工具返回 AGENT_TOOLS_DISABLED，且不得继续请求 Sidecar
    calls.length = 0;
    saveSettings({ modules: { devServers: { agentToolsEnabled: false } } }, { dataDir });

    const gatedCalls = [
      ['dev_server_list', { workspaceRoot: process.cwd() }],
      ['dev_server_configure', { workspaceRoot: process.cwd(), action: 'upsert', config: { name: 'web', runtimeExecutable: 'node' } }],
      ['dev_server_start', { workspaceRoot: process.cwd(), name: 'web' }],
      ['dev_server_stop', { workspaceRoot: process.cwd(), name: 'web' }],
      ['dev_server_logs', { workspaceRoot: process.cwd(), name: 'web' }]
    ];
    const callCountBeforeGate = calls.length;
    for (const [toolName, args] of gatedCalls) {
      const res = await session.client.callTool({ name: toolName, arguments: args });
      assert.equal(res.isError, true, `${toolName} 在 agentToolsEnabled=false 时必须返回 isError: true`);
      assert.equal(res.structuredContent?.code, 'AGENT_TOOLS_DISABLED');
    }
    assert.equal(calls.length, callCountBeforeGate, '被门控拦截时不得继续请求 Sidecar');

    // 3. 恢复默认重新开启并验证 Sidecar 离线兜底
    resetSettings({ dataDir });
    forceOffline = true;

    const offlineList = await session.client.callTool({
      name: 'dev_server_list',
      arguments: { workspaceRoot: process.cwd() }
    });
    assert.equal(offlineList.structuredContent.sidecarReady, false);
    assert.deepEqual(offlineList.structuredContent.servers, []);
  } finally {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MCP Server Mock Sidecar 控制面端到端转发：runtime 鉴权与全部新增工具闭环', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-mock-sc-'));
  const rtDir = join(dataDir, 'runtime');
  mkdirSync(rtDir, { recursive: true });

  const expectedToken = 'b'.repeat(48);
  const requestsSeen = [];

  const mockServer = createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'UNAUTHORIZED', error: 'missing or invalid token' }));
      return;
    }

    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : null;
    requestsSeen.push({ method: req.method, url: req.url, body });

    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(200, {
        id: 'tiangong-bridge',
        version: '0.5.0',
        pid: process.pid,
        cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '' },
        runningCount: 1,
        settingsEnabled: true
      });
    }
    if (req.method === 'POST' && req.url === '/servers/all') {
      return sendJson(200, {
        running: [{ name: 'web', status: 'running', actualPort: 5173, url: 'http://localhost:5173' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/list') {
      return sendJson(200, {
        workspaceRoot: body.workspaceRoot,
        servers: [{ name: 'web', status: 'stopped', configuredPort: 5173 }],
        detected: body.includeDetected ? [{ name: 'api', runtimeExecutable: 'node', detected: true }] : [],
        otherRunning: [],
        groups: { fullstack: ['api', 'web'] }
      });
    }
    if (req.method === 'POST' && req.url === '/servers/configure') {
      return sendJson(200, {
        saved: true,
        targetPath: join(body.workspaceRoot, '.tiangong', 'launch.json'),
        source: body.target || 'launch.json',
        config: body.config,
        servers: [body.config]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/start') {
      if (body.name === 'port-conflict') {
        return sendJson(409, { code: 'PORT_IN_USE', error: '端口 5173 已被占用' });
      }
      if (body.group === 'partial-fail') {
        return sendJson(200, {
          ok: false,
          group: 'partial-fail',
          order: ['db', 'api', 'web'],
          started: ['db'],
          failed: { name: 'api', code: 'PORT_IN_USE', error: '端口 3000 已被占用' },
          remaining: ['web'],
          servers: []
        });
      }
      if (body.group) {
        return sendJson(200, {
          ok: true,
          group: body.group,
          order: ['api', 'web'],
          started: ['api', 'web'],
          failed: null,
          remaining: [],
          servers: []
        });
      }
      return sendJson(200, {
        server: { name: body.name, status: 'running', pid: 8888, actualPort: 5173, url: 'http://localhost:5173' },
        ready: true,
        url: 'http://localhost:5173',
        recentLogs: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'Local: http://localhost:5173/' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/logs') {
      return sendJson(200, {
        name: body.name,
        status: 'running',
        actualPort: 5173,
        url: 'http://localhost:5173',
        nextSeq: 2,
        totalBuffered: 1,
        lines: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'ready in 120ms' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/stop') {
      return sendJson(200, {
        stopped: body.group ? ['web', 'api'] : (body.all ? ['web'] : [body.name]),
        servers: [{ name: body.name || 'web', status: 'stopped', pid: null }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/open-url') {
      return sendJson(200, { opened: true, url: body.url });
    }
    if (req.method === 'POST' && req.url === '/cdp/action') {
      if (body?.action === 'relaunchWithCdp') {
        return sendJson(200, {
          ok: false,
          scheduled: true,
          reason: 'ack-timeout-blocked-24h',
          error: '重启器未能在预期时间内响应（可能被安全软件拦截，已暂时熔断），请改用手动启动命令。',
          verified: { ok: false, blocked: true, reason: 'ack-timeout-blocked-24h' },
          manualCommand: '"Antigravity.exe" --remote-debugging-port=0'
        });
      }
      return sendJson(200, { patchedCount: 1, updated: ['mock/Antigravity.lnk'] });
    }
    return sendJson(404, { code: 'NOT_FOUND', error: 'unknown route' });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  writeFileSync(
    join(rtDir, `${process.pid}-mock.json`),
    JSON.stringify({
      id: 'tiangong-bridge',
      pid: process.pid,
      version: '0.5.0',
      port,
      token: expectedToken,
      startedAt: Date.now()
    }),
    'utf8'
  );

  let session = null;
  try {
    session = await connectInMemoryMcp({ dataDir });
    const ws = process.cwd();

    const listRes = await session.client.callTool({
      name: 'dev_server_list',
      arguments: { workspaceRoot: ws, includeDetected: true }
    });
    assert.equal(listRes.structuredContent.sidecarReady, true);
    assert.equal(listRes.structuredContent.servers.length, 1);
    assert.equal(listRes.structuredContent.detected.length, 1);
    assert.deepEqual(listRes.structuredContent.groups, { fullstack: ['api', 'web'] });

    const cfgRes = await session.client.callTool({
      name: 'dev_server_configure',
      arguments: {
        workspaceRoot: ws,
        action: 'upsert',
        target: 'launch.json',
        config: {
          name: 'web',
          runtimeExecutable: 'pnpm',
          runtimeArgs: ['run', 'dev'],
          port: 5173,
          dependsOn: ['api'],
          readyCheck: { type: 'http', path: '/health', expectStatus: [200, 299], timeoutSec: 15 },
          autoRestart: { enabled: true, maxRetries: 3, backoffMs: 1000, maxBackoffMs: 30000 }
        }
      }
    });
    assert.equal(cfgRes.structuredContent.saved, true);
    assert.equal(cfgRes.structuredContent.source, 'launch.json');
    assert.deepEqual(cfgRes.structuredContent.config.dependsOn, ['api']);

    // dev_server_start 缺少 name 与 group 返回 INVALID_PARAMS
    const badStart = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws }
    });
    assert.equal(badStart.isError, true);
    assert.equal(badStart.structuredContent.code, 'INVALID_PARAMS');

    // dev_server_start 支持 group 成功启动与中途失败格式化输出，且 group 分支固定透传 waitForReady: true
    const groupStartOk = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws, group: 'fullstack', waitForReady: false }
    });
    assert.equal(groupStartOk.isError, undefined);
    assert.deepEqual(groupStartOk.structuredContent.started, ['api', 'web']);
    const groupStartReq = requestsSeen.find((r) => r.url === '/servers/start' && r.body?.group === 'fullstack');
    assert.equal(groupStartReq?.body?.waitForReady, true, 'group 启动必须固定透传 waitForReady: true');

    // dev_server_start 同时传入 name 与 group 返回 INVALID_PARAMS，且不请求 Sidecar
    const beforeConflictStartCount = requestsSeen.length;
    const conflictStart = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws, name: 'web', group: 'fullstack' }
    });
    assert.equal(conflictStart.isError, true);
    assert.equal(conflictStart.structuredContent.code, 'INVALID_PARAMS');
    assert.equal(requestsSeen.length, beforeConflictStartCount);

    const groupStartFail = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws, group: 'partial-fail' }
    });
    assert.equal(groupStartFail.isError, true);
    assert.deepEqual(groupStartFail.structuredContent.started, ['db']);
    assert.equal(groupStartFail.structuredContent.failed?.name, 'api');
    assert.deepEqual(groupStartFail.structuredContent.remaining, ['web']);

    const startRes = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws, name: 'web', env: { TEMP_DATA_DIR: 'C:/Temp/test' } }
    });
    assert.equal(startRes.structuredContent.ready, true);
    assert.equal(startRes.structuredContent.url, 'http://localhost:5173');
    const startReq = requestsSeen.find((r) => r.url === '/servers/start' && r.body?.name === 'web');
    assert.deepEqual(startReq.body.env, { TEMP_DATA_DIR: 'C:/Temp/test' });

    const logsRes = await session.client.callTool({
      name: 'dev_server_logs',
      arguments: { workspaceRoot: ws, name: 'web' }
    });
    assert.equal(logsRes.structuredContent.lines.length, 1);
    assert.equal(logsRes.structuredContent.nextSeq, 2);
    const logsReq = requestsSeen.find((r) => r.url === '/servers/logs');
    assert.equal(logsReq.body.tail, 80);

    // dev_server_stop 缺少 name/group/all 或互斥多选返回 INVALID_PARAMS，传入 group 正常转发且空白 name 不透传
    const badStop = await session.client.callTool({
      name: 'dev_server_stop',
      arguments: { workspaceRoot: ws }
    });
    assert.equal(badStop.isError, true);
    assert.equal(badStop.structuredContent.code, 'INVALID_PARAMS');

    const beforeConflictStopCount = requestsSeen.length;
    for (const conflictArgs of [
      { workspaceRoot: ws, name: '   ' },
      { workspaceRoot: ws, name: 'web', group: 'fullstack' },
      { workspaceRoot: ws, name: 'web', all: true },
      { workspaceRoot: ws, group: 'fullstack', all: true },
      { workspaceRoot: ws, name: 'web', group: 'fullstack', all: true }
    ]) {
      const conflictStop = await session.client.callTool({
        name: 'dev_server_stop',
        arguments: conflictArgs
      });
      assert.equal(conflictStop.isError, true);
      assert.equal(conflictStop.structuredContent.code, 'INVALID_PARAMS');
    }
    assert.equal(requestsSeen.length, beforeConflictStopCount);

    const groupStopRes = await session.client.callTool({
      name: 'dev_server_stop',
      arguments: { workspaceRoot: ws, name: '   ', group: 'fullstack' }
    });
    assert.deepEqual(groupStopRes.structuredContent.stopped, ['web', 'api']);
    const groupStopReq = requestsSeen.find((r) => r.url === '/servers/stop' && r.body?.group === 'fullstack');
    assert.ok(groupStopReq);
    assert.equal(Object.prototype.hasOwnProperty.call(groupStopReq.body, 'name'), false, '空白 name 不得透传给 Sidecar');

    const stopRes = await session.client.callTool({
      name: 'dev_server_stop',
      arguments: { workspaceRoot: ws, name: 'web' }
    });
    assert.deepEqual(stopRes.structuredContent.stopped, ['web']);
  } finally {
    if (session) await session.close();
    await new Promise((resolve) => mockServer.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('updater 热更新 Sidecar 联动：空闲停机与活跃服务避让备注', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-upd-sc-'));
  const pluginRoot = join(root, 'plugin');
  const dataDir = join(root, 'data');
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const buildMockBundle = (version) => {
    const base = collectReleaseBundle(process.cwd());
    const files = base.files.map((item) => {
      if (item.path !== 'plugin.json') return { ...item };
      const meta = JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
      meta.version = version;
      const buf = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
      return { path: 'plugin.json', sha256: sha256Hex(buf), data: buf.toString('base64') };
    });
    return validateReleaseBundle({ format: 1, id: 'tiangong', forkOrigin: FORK_ORIGIN, version, files });
  };

  try {
    const bundleV2 = buildMockBundle('0.2.0');
    const gzV2 = encodeReleaseBundle(bundleV2);
    const shaV2 = sha256Hex(gzV2);
    const assetName = releaseBundleFilename('0.2.0');

    const mockFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        const body = JSON.stringify({
          tag_name: 'v0.2.0',
          assets: [{ name: assetName, state: 'uploaded', digest: `sha256:${shaV2}` }]
        });
        const buf = Buffer.from(body, 'utf8');
        return {
          ok: true,
          status: 200,
          url,
          body: (async function* () { yield buf; })(),
          async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
        };
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/bundle',
        body: (async function* () { yield gzV2; })(),
        async arrayBuffer() { return gzV2.buffer.slice(gzV2.byteOffset, gzV2.byteOffset + gzV2.byteLength); }
      };
    };

    const stopCalls = [];
    const idleOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: async (dir, opts) => {
        stopCalls.push({ dir, opts });
        return { stopped: 1, skippedBusy: 0 };
      },
      now: 1_800_000_000_000
    });
    assert.equal(idleOutcome.updated, true);
    assert.equal(stopCalls.length, 1);
    assert.deepEqual(stopCalls[0].opts, { onlyIfIdle: true });
    assert.equal(idleOutcome.state.sidecarNotice, '');

    const busyOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: async () => ({ stopped: 0, skippedBusy: 1 }),
      now: 1_800_000_100_000
    });
    assert.equal(busyOutcome.updated, true);
    assert.match(busyOutcome.state.sidecarNotice, /存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效/);
    const autoEvents = readEvents({ dataDir, event: 'AutoUpdate' });
    assert.ok(autoEvents.some((e) => e.reason.includes('存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效')));

    const syncThrowOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: () => { throw new Error('sync-boom'); },
      now: 1_800_000_200_000
    });
    assert.equal(syncThrowOutcome.updated, true);
    assert.equal(syncThrowOutcome.sidecar.stopped, 0);
    assert.equal(syncThrowOutcome.sidecar.skippedBusy, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
