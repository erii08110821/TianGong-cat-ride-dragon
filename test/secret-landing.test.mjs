/**
 * 天工（TianGong）脱敏落点回归测试：送给模型与落盘的每个落点都先脱敏再截断
 * - 送达：手工写进记忆文件、旧索引与旧库行里的凭据，不出现在开局补注、子代理精简版、派工补注、情境提醒、
 *   命令与行为条件提醒、会话状态、memory_get 与 memory_search 里
 * - 「天工演进」本轮导出（evidence.json、scan.json）与 evidence 命令输出不含凭据原文或残片，扫描与清洗覆盖 evolve-runs
 * - 外部导入、门禁事件、仓库共享经验、送达索引、提案校验：跨截断边界的令牌不留残片
 * - 键名承载的凭据与连同标题、正文才认得出的触发器：入库前脱敏或拒收，库扫描与清洗同一口径
 * - 拦截事件日志与 Hook 会话状态写入前脱敏，并纳入 scan-secrets / redact-secrets
 * - 全部凭据样本为合成值（不对应任何真实账号），使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { parseClaudeMemoryFile } from '../src/core/claude-source.mjs';
import { appendEvent, getEventsPath } from '../src/core/events.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { validateProposalInput } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal,
  getEvolutionDbPath,
  getMemoryIndexPath,
  insertFrictionSignals,
  listProjectMemories,
  mergePendingSignalsFile,
  openEvolutionDb,
  rebuildAllMemoryIndexes,
  redactEvolutionSecrets,
  scanEvolutionSecrets,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { classifyEventRecord, extractTranscriptFrictionSignals } from '../src/core/friction-collector.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { serializeMemoryFile } from '../src/core/memory-files.mjs';
import { getMemories, saveMemory, searchMemoryEntries, updateMemory } from '../src/core/memory-service.mjs';
import { redactCredentialsDeep } from '../src/core/privacy-redact.mjs';
import { parseRepoMemoryFile } from '../src/core/repo-memory-sync.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { getStateDir } from '../src/core/state.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// 合成凭据样本（仅测试用，不对应任何真实账号）
const PW = 'Pz8!kLm2Qa';
const PW2 = 'Cu7#pLk2Mn';
const DIGITS = '5566778899';
const GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const GH2 = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
const KV1 = 'St9!ructPw';
const KV2 = 'tok_9Xy8Wv7Ut6Sr5Qp4';
const KV3 = 'Dr4!aftPwX';
const ALL_SECRETS = [PW, PW2, DIGITS, GH, GH2, KV1, KV2, KV3];

/**
 * 文本里出现的凭据原文与令牌残片（只返回前 4 个字符，便于断言信息里定位又不回显原文）
 */
function leaksIn(text) {
  const s = String(text ?? '');
  const out = ALL_SECRETS.filter((x) => s.includes(x)).map((x) => `${x.slice(0, 4)}…`);
  if (/ghp_[A-Za-z0-9]{4,}/i.test(s) && !out.some((x) => x.startsWith('ghp_'))) out.push('ghp_ 残片');
  return out;
}

function readTree(root) {
  const out = [];
  const walk = (dir) => {
    let ents = [];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) out.push({ file: p, text: readFileSync(p, 'utf8') });
    }
  };
  walk(root);
  return out;
}

function injectedText(res) {
  return (res?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n\n');
}

function indexEntry(id, overrides = {}) {
  return {
    id,
    scope: 'project_private',
    stackTag: '',
    memoryType: 'lesson',
    category: '',
    tier: 'T2',
    pinned: false,
    title: `记忆 ${id}`,
    description: '',
    guidance: `第 ${id} 条记忆的要点。`,
    bodyFull: '',
    howToApply: '',
    hosts: [],
    filePath: '',
    sourceRef: '',
    sourceType: 'native',
    pathGlobs: [],
    errorHashes: [],
    errorCategories: [],
    commands: [],
    behaviors: [],
    keywords: [],
    lastHitMs: 0,
    updatedMs: 1000 + id,
    ...overrides
  };
}

function createHookFixture() {
  const root = makeTempDir('tg-landing-hook-');
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const configRoot = join(root, 'config');
  const memDir = join(root, 'manual-memory');
  for (const d of [workspaceRoot, dataDir, appDataDir, configRoot, memDir]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(workspaceRoot);
  return {
    root,
    workspaceRoot,
    wsHash,
    dataDir,
    appDataDir,
    writeIndex(entries) {
      const indexPath = getMemoryIndexPathForHook(wsHash, { dataDir });
      mkdirSync(dirname(indexPath), { recursive: true });
      writeFileSync(indexPath, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: Date.now(), workspaceHash: wsHash, entries }), 'utf8');
    },
    // 模拟用户手工改过的记忆文件（按记忆文件格式写入，不经天工写盘时的脱敏）
    writeManualMemoryFile(entry, { body, why = '', howToApply = '' }) {
      const filePath = join(memDir, `${entry.id}-manual.md`);
      writeFileSync(filePath, serializeMemoryFile({
        id: entry.id,
        title: '手工改过的记忆',
        memoryType: entry.memoryType,
        scope: 'project_private',
        body,
        why,
        howToApply,
        createdMs: Date.parse('2026-12-10T00:00:00Z'),
        updatedMs: Date.parse('2026-12-10T00:00:00Z')
      }), 'utf8');
      return filePath;
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'transcript_full.jsonl');
      writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      return filePath;
    },
    stateText() {
      return readTree(getStateDir(dataDir)).filter((f) => f.file.endsWith('.json')).map((f) => f.text).join('\n');
    },
    opts(now) {
      return { dataDir, appDataDir, now, perfNow: () => 1000, agConfigRoot: configRoot };
    }
  };
}

// =============================================================================
// 送达给模型的记忆文本
// =============================================================================

test('送达给模型的记忆文本先脱敏：手工写进记忆文件与旧索引里的凭据不出现在开局补注、子代理精简版、派工补注、情境提醒、命令与行为条件提醒和会话状态里', () => {
  const env = createHookFixture();
  const now = Date.parse('2026-12-13T02:00:00Z');
  const e81 = indexEntry(81, { title: `发版同步版本号 ${GH}`, howToApply: `发版前用 ${GH} 登录`, keywords: ['发版', '版本号'] });
  e81.filePath = env.writeManualMemoryFile(e81, {
    body: `发布令牌：${GH}\n数据库：sqlcmd -S . -U sa -P "${PW}"`,
    why: `旧口令 ${PW} 已过期`,
    howToApply: `密码是 ${PW} 时`
  });
  const e82 = indexEntry(82, { title: '查库先看连接', commands: ['sqlcmd *'] });
  e82.filePath = env.writeManualMemoryFile(e82, { body: `测试库：sqlcmd -S . -U sa -P "${PW}"`, why: '实例名经常写错' });
  // 没有记忆文件的条目（仓库共享经验、外部记忆）：正文随索引携带
  const e83 = indexEntry(83, { memoryType: 'project', title: '部署后通知运维', commands: ['npm run deploy'], bodyFull: `部署完用 curl -u ops:${PW2} https://deploy.example.invalid/notify 通知` });
  const e84 = indexEntry(84, { memoryType: 'feedback', title: '提问先回答再动手', behaviors: ['answer_before_act'] });
  e84.filePath = env.writeManualMemoryFile(e84, { body: `先回答问题；示例令牌 ${GH2} 不要贴进回答`, howToApply: '用户最后一条消息是提问时' });
  const e86 = indexEntry(86, { scope: 'global', hosts: ['antigravity'], title: `sqlcmd 连接测试库 ${GH2}`, howToApply: `口令 ${PW} 时用 -E`, commands: ['sqlcmd *'] });
  const e87 = indexEntry(87, { scope: 'global', title: 'PowerShell 内联命令', errorCategories: ['pwsh_parser_error'] });
  e87.filePath = env.writeManualMemoryFile(e87, { body: `改用临时 .mjs 文件执行；调用接口时 token ${GH}` });
  env.writeIndex([e81, e82, e83, e84, e86, e87]);

  const base = { conversationId: 'conv-main', rootConversationId: 'conv-main', workspacePaths: [env.workspaceRoot] };
  // 1. 主会话开局补注（索引行：标题与适用条件）
  const start = injectedText(dispatchHookEvent('PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 1, lastUserInput: '你好' }, env.opts(now)));
  assert.match(start, /#81 /);
  assert.deepEqual(leaksIn(start), [], '开局补注');
  // 2. 情境提醒·关键词（读记忆文件全文）
  const kw = injectedText(dispatchHookEvent('PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 30, lastUserInput: '准备发版，记得同步版本号' }, env.opts(now + 1000)));
  assert.match(kw, /#81 \[lesson\]/);
  assert.match(kw, /\[已脱敏/, '凭据处替换为脱敏标记，其余内容照常送达');
  assert.deepEqual(leaksIn(kw), [], '关键词提醒');
  // 3. 情境提醒·报错类别
  const errText = "ParserError: \r\nLine |\r\n   1 |  … $sha = (git -C …\r\n     | Unexpected token '=' in expression or statement.";
  const transcriptPath = env.writeTranscript('conv-main', [
    { type: 'USER_INPUT', step_index: 1, content: '提交一下' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'run_command', args: { CommandLine: 'git add -A && $sha = (git rev-parse HEAD)' } }] },
    { type: 'GENERIC', step_index: 3, content: `Command exited with code 1.\n\nCommand output:\n${errText}` }
  ]);
  const errRem = injectedText(dispatchHookEvent('PreInvocation', { ...base, invocationNum: 1, transcriptPath, lastUserInput: '提交一下' }, env.opts(now + 2000)));
  assert.match(errRem, /#87 /);
  assert.deepEqual(leaksIn(errRem), [], '报错类别提醒');
  // 4. 命令提醒（首次拦截的拦截理由）
  const deny = dispatchHookEvent('PreToolUse', { ...base, lastUserInput: '查一下表', toolCall: { name: 'run_command', args: { CommandLine: 'sqlcmd -S . -E -Q "select 1"' } } }, env.opts(now + 3000));
  assert.equal(deny.decision, 'deny');
  assert.match(deny.reason, /#82 /);
  assert.deepEqual(leaksIn(deny.reason), [], '命令拦截理由');
  // 5. 非阻断命令提醒：先记进会话状态，下一次调用前注入
  const deploy = dispatchHookEvent('PreToolUse', { ...base, lastUserInput: '部署', toolCall: { name: 'run_command', args: { CommandLine: 'npm run deploy -- --prod' } } }, env.opts(now + 4000));
  assert.notEqual(deploy.decision, 'deny');
  assert.match(env.stateText(), /#83 /, '非阻断提醒记进了会话状态');
  assert.deepEqual(leaksIn(env.stateText()), [], '会话状态里的待注入提醒');
  const pending = injectedText(dispatchHookEvent('PreInvocation', { ...base, invocationNum: 3, lastUserInput: '部署' }, env.opts(now + 5000)));
  assert.match(pending, /#83 \[project\]/);
  assert.deepEqual(leaksIn(pending), [], '下一次调用前注入的非阻断提醒');
  // 6. 子代理：任务文本进会话状态前脱敏，首轮精简版不带凭据
  dispatchHookEvent('PreToolUse', {
    ...base,
    lastUserInput: '派个子代理',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: `核对 sqlcmd 连接测试库，口令 ${PW} 只在本机用`, Role: 'x' } }
  }, env.opts(now + 6000));
  assert.deepEqual(leaksIn(env.stateText()), [], '子代理任务文本队列');
  const child = injectedText(dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-child', rootConversationId: 'conv-main', workspacePaths: [env.workspaceRoot], invocationNum: 0, initialNumSteps: 0, lastUserInput: ''
  }, env.opts(now + 7000)));
  assert.match(child, /#86 /);
  assert.deepEqual(leaksIn(child), [], '子代理精简版');
  // 7. 派工补注
  const swarm = dispatchHookEvent('PreToolUse', {
    ...base,
    lastUserInput: '开工 #skip-plan',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-1', model: 'gemini-4-hydrogen-high', brief: '核对 sqlcmd 连接测试库的写法' } }
  }, env.opts(now + 8000));
  assert.match(String(swarm.overwrite?.brief || ''), /#86 /);
  assert.deepEqual(leaksIn(swarm.overwrite?.brief), [], '派工补注');
  // 8. 行为条件（先回答再动手）
  const qPath = env.writeTranscript('conv-q', [
    { type: 'USER_INPUT', step_index: 1, content: '这个按钮为什么不显示？' },
    { type: 'PLANNER_RESPONSE', step_index: 2, content: '', tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }] }
  ]);
  const behavior = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-q', rootConversationId: 'conv-q', workspacePaths: [env.workspaceRoot], transcriptPath: qPath,
    lastUserInput: '这个按钮为什么不显示？', toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } }
  }, env.opts(now + 9000));
  assert.equal(behavior.decision, 'deny');
  assert.match(behavior.reason, /#84 /);
  assert.deepEqual(leaksIn(behavior.reason), [], '行为条件拦截理由');
  assert.deepEqual(leaksIn(env.stateText()), [], '会话状态全部文件');
});

test('memory_get 与 memory_search 返回给模型前统一脱敏：记忆文件手工写入、旧库行与连同标题才认得出的触发器都不返回原文', () => {
  const dataDir = makeTempDir('tg-landing-get-');
  const ws = join(makeTempDir('tg-landing-get-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const saved = saveMemory({ type: 'lesson', title: '发版同步版本号', body: '发版时同步更新版本号。', workspaceRoot: ws, triggers: { keywords: ['发版', '版本号'] } }, { dataDir, actor: 'model' });
  assert.equal(saved.ok, true);
  const other = saveMemory({ type: 'lesson', title: '发版前跑全量测试', body: '发版前先跑 npm test。', workspaceRoot: ws }, { dataDir, actor: 'model' });
  assert.equal(other.ok, true);
  // 手工往记忆文件里写进凭据
  const fileText = readFileSync(saved.filePath, 'utf8').replace('发版时同步更新版本号。', `发版时同步更新版本号。发布令牌 ${GH}`);
  writeFileSync(saved.filePath, `${fileText}\n**为什么：** 旧口令 ${PW} 已过期\n`, 'utf8');
  // 旧版本写下、尚未清洗的库行（没有记忆文件，memory_get 退回库内正文）与一条连同标题才认得出的触发器
  const db = openEvolutionDb({ dataDir });
  db.prepare("UPDATE project_memories SET title = ?, description = ?, guidance = ?, why = ?, how_to_apply = ?, file_path = '' WHERE id = ?")
    .run(`发版前跑全量测试 ${GH2}`, `说明 ${GH2}`, `发版前先用 sqlcmd -S . -U sa -P "${PW2}" 备份再跑测试`, `口令 ${PW2} 只在测试库用`, `密码是 ${PW2} 时`, other.id);
  db.prepare("INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, 'keyword', ?, '{}', 1)").run(other.id, `-P ${PW2}`);
  db.close();

  const got = getMemories({ ids: [saved.id, other.id] }, { dataDir });
  assert.equal(got.ok, true);
  assert.equal(got.items.length, 2);
  assert.deepEqual(leaksIn(JSON.stringify(got)), [], 'memory_get');
  const search = searchMemoryEntries({ query: '发版', workspaceRoot: ws }, { dataDir });
  assert.equal(search.ok, true);
  assert.ok(search.items.length >= 1);
  assert.deepEqual(leaksIn(JSON.stringify(search)), [], 'memory_search');
});

// =============================================================================
// 「天工演进」本轮导出与 evidence
// =============================================================================

test('天工演进本轮导出与 evidence 先脱敏再截断：evidence.json、scan.json 与 evidence 命令输出不含凭据原文或残片，scan-secrets / redact-secrets 覆盖 evolve-runs（含 proposals.json）', async () => {
  const base = makeTempDir('tg-landing-evolve-');
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'agy');
  const ws = join(base, 'workspace');
  for (const d of [dataDir, appDataDir, ws]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(ws);
  const now = Date.parse('2026-12-13T04:00:00Z');
  const iso = (ms) => new Date(ms).toISOString();
  const all = [];
  for (let k = 0; k < 3; k += 1) {
    const conv = `0000aaaa-bbbb-4ccc-8ddd-00000000000${k}`;
    const t = now - (3 - k) * 3600 * 1000;
    const entries = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>查一下库里的表</USER_REQUEST>', created_at: iso(t) },
      // 令牌落在 360 字的取证截断边界附近
      { type: 'PLANNER_RESPONSE', content: `${'先登录看看'.repeat(70)} ${GH}`, tool_calls: [{ name: 'run_command', args: { CommandLine: `sqlcmd -S . -U sa -P "${PW}" -Q "select name from sys.tables"`, Cwd: ws } }], created_at: iso(t + 1000) },
      { type: 'GENERIC', content: `Command exited with code 1.\nCommand output:\nSqlcmd: Error: Login failed for user 'sa'. ${'x'.repeat(1440)} token ${GH2}`, created_at: iso(t + 2000) },
      { type: 'PLANNER_RESPONSE', content: `换成 --password ${PW} 重试。`, tool_calls: [{ name: 'run_command', args: { CommandLine: `sqlcmd -S . -U sa -P "${PW}" -C -Q "select 1"`, Cwd: ws } }], created_at: iso(t + 3000) },
      { type: 'GENERIC', content: 'Command exited with code 0.\nCommand output:\n1', created_at: iso(t + 4000) }
    ];
    const dir = join(appDataDir, 'brain', conv, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const state = { offset: 0, lastMtimeMs: 0, lastSeenMs: 0, workspaceHash: wsHash, pendingToolCalls: [], lastCommand: null, recentFailedCmds: [], editCounts: {}, emittedRepeats: [], evolveChecked: true, evolveExcluded: false, userTurns: 0, lastAssistantSummary: '', openIntent: null };
    all.push(...extractTranscriptFrictionSignals(entries, state, { conversationId: conv, workspaceHash: wsHash, now: t + 5000 }));
  }
  assert.ok(all.some((s) => s.signalType === 'cmd_fail'), '采到命令失败线索');
  insertFrictionSignals(all, { dataDir });

  const tiangongHome = resolveTiangongHomeForData(dataDir);
  const exp = exportEvolveRound({ dataDir, appDataDir, tiangongHome, workspaceRoot: ws, now });
  assert.equal(exp.ok, true, exp.error);
  const evidenceText = readFileSync(exp.evidenceFile, 'utf8');
  const scanText = readFileSync(exp.scanFile, 'utf8');
  assert.ok(JSON.parse(evidenceText).clusters && Object.keys(JSON.parse(evidenceText).clusters).length > 0, '导出了主题证据');
  assert.match(evidenceText, /sqlcmd/, '取证片段照常导出，只替换凭据');
  assert.deepEqual(leaksIn(evidenceText), [], 'evidence.json');
  assert.deepEqual(leaksIn(scanText), [], 'scan.json');

  // 经命令输出交给提炼会话的 evidence
  const outputs = [];
  for (const key of Object.keys(JSON.parse(evidenceText).clusters)) {
    const code = await runEvolutionCli(['evidence', '--workspace', ws, '--cluster', key, '--app-data-dir', appDataDir, '--json'], { dataDir, stdout: (t) => outputs.push(t) });
    assert.equal(code, 0);
  }
  assert.ok(outputs.join('\n').includes('sqlcmd'));
  assert.deepEqual(leaksIn(outputs.join('\n')), [], 'evidence 命令输出');

  // 提炼会话写回的 proposals.json 带凭据：扫描能发现，清洗后为 0
  const proposalsFile = join(exp.runDir, 'proposals.json');
  writeFileSync(proposalsFile, `${JSON.stringify([{ title: `登录失败 ${GH}`, rationale: `sqlcmd -S . -U sa -P "${PW}"`, draftPayload: { config: { password: KV3 } } }], null, 2)}\n`, 'utf8');
  const before = scanAllSecrets({ dataDir });
  assert.ok(Number(before.evolveRuns?.total || 0) >= 3, `扫描覆盖 evolve-runs：${JSON.stringify(before.evolveRuns || null)}`);
  assert.equal(JSON.stringify(before).includes(GH) || JSON.stringify(before).includes(PW), false, '扫描结果不回显原文');
  const cleaned = redactAllSecrets({ dataDir, now: now + 1000 });
  assert.equal(cleaned.ok, true);
  assert.ok(Number(cleaned.evolveRuns?.redacted || 0) >= 3);
  assert.deepEqual(leaksIn(readFileSync(proposalsFile, 'utf8')), [], 'proposals.json 清洗后');
  assert.equal(JSON.parse(readFileSync(proposalsFile, 'utf8'))[0].draftPayload.config.password, '[已脱敏:口令]', '按结构清洗、保持 JSON 可读');
  const after = scanAllSecrets({ dataDir });
  assert.equal(after.total, 0, JSON.stringify({ evolveRuns: after.evolveRuns, hostCaches: after.hostCaches, db: after.database.byTable }));
});

// =============================================================================
// 先脱敏再截断
// =============================================================================

test('先脱敏再截断：外部导入的标题与描述、门禁事件的目标与原因、仓库共享经验、送达索引与提案校验里跨截断边界的令牌不留残片', () => {
  // 外部导入（Claude 记忆）：标题 120 字、描述 200 字边界
  const md = [
    '---',
    `name: ${'发布流程说明'.repeat(18).slice(0, 105)} ${GH}`,
    `description: ${'这条记忆说明发布时的鉴权方式'.repeat(14).slice(0, 190)} ${GH2}`,
    'metadata:',
    '  type: feedback',
    '---',
    '',
    `发布时调用接口要带上令牌，构建用 \`npm run build\`。数据库口令是 ${PW} 时用 -E。`,
    ''
  ].join('\n');
  const parsed = parseClaudeMemoryFile(md, { filePath: 'release-auth.md' });
  assert.equal(parsed.ok, true);
  assert.deepEqual(leaksIn(JSON.stringify(parsed.memory)), [], '外部导入');
  assert.ok(parsed.memory.keywords.includes('npm run build'), '触发器照常从原文抽取');

  // 门禁事件：目标 240 字、原因 300 字、逃生口指纹 64 字边界
  const deny = classifyEventRecord({ id: 'e1', ts: 1, action: 'deny', rule: '', event: 'PreToolUse', target: `${'x'.repeat(225)} ${GH}`, reason: `${'拦截理由'.repeat(74)} ${GH2} 结束` });
  assert.ok(deny);
  assert.deepEqual(leaksIn(JSON.stringify(deny)), [], '门禁拦截事件');
  const escape = classifyEventRecord({ id: 'e2', ts: 1, action: 'escape', rule: '', event: 'PreToolUse', target: `${'y'.repeat(50)} ${GH}` });
  assert.ok(escape);
  assert.deepEqual(leaksIn(JSON.stringify(escape)), [], '逃生口事件');

  // 仓库共享经验（.tiangong/memory.json 可被手工编辑）：标题 120 字、描述 200 字、关键词 64 字边界
  const repo = parseRepoMemoryFile(Buffer.from(JSON.stringify({
    version: 1,
    entries: [{
      title: `${'发布流程'.repeat(28)} ${GH}`,
      guidance: '发布前先跑测试。',
      description: `${'说明'.repeat(95)} ${GH2}`,
      keywords: [`${'k'.repeat(50)} ${GH}`, 'npm publish'],
      triggers: [{ kind: 'keyword', value: `${'v'.repeat(150)} ${GH2}` }]
    }]
  }), 'utf8'));
  assert.equal(repo.ok, true);
  const entry = repo.entries[0];
  assert.deepEqual(leaksIn(`${entry.title}\n${entry.description}`), [], '仓库共享经验的标题与描述');
  for (const v of [...entry.keywords, ...(entry.triggers || []).map((t) => t.value)]) {
    assert.equal(/ghp_[A-Za-z0-9]{1,19}(?![A-Za-z0-9])/.test(v), false, '触发器不留截断后认不出的令牌残片');
  }
  const dataDir = makeTempDir('tg-landing-trunc-');
  const up = upsertProjectMemory({ ...entry, scope: 'global' }, { dataDir });
  assert.ok(up.id > 0);
  const stored = listProjectMemories({ dataDir, ids: [up.id] })[0];
  assert.deepEqual(stored.keywords, ['npm publish'], '含凭据的关键词入库时整条丢弃');
  assert.deepEqual(leaksIn(JSON.stringify(stored)), [], '入库后的仓库共享经验');

  // 送达索引：旧库行原文在 120 字截断边界上
  const legacy = upsertProjectMemory({ scope: 'global', title: '索引截断', guidance: '正文', description: '摘要' }, { dataDir });
  const db = openEvolutionDb({ dataDir });
  db.prepare('UPDATE project_memories SET guidance = ?, description = ?, how_to_apply = ? WHERE id = ?')
    .run(`${'正文'.repeat(55)} ${GH}`, `${'摘要'.repeat(56)} ${GH2}`, `${'条件'.repeat(56)} ${GH}`, legacy.id);
  db.close();
  rebuildAllMemoryIndexes({ dataDir, now: Date.now() });
  const globalIndex = getMemoryIndexPathForHook('_global', { dataDir });
  assert.ok(existsSync(globalIndex));
  assert.deepEqual(leaksIn(readFileSync(globalIndex, 'utf8')), [], '送达索引');

  // 提炼会话写回的修订提案：触发器取值 160 字边界
  const checked = validateProposalInput({
    targetKind: 'memory_update',
    title: '修订触发器',
    rationale: '补关键词',
    draftPayload: { memoryId: 1, action: 'update', reason: `${'原因'.repeat(240)} ${GH}`, patch: { triggers: [{ kind: 'keyword', value: `${'w'.repeat(150)} ${GH2}` }, { kind: 'keyword', value: 'npm test' }] } }
  });
  assert.equal(checked.ok, false, '含凭据或过长的触发器不能只保留同组有效项');
  assert.deepEqual(leaksIn(JSON.stringify(checked)), [], '提案错误不回显原文');
});

// =============================================================================
// 键名承载的凭据与触发器合并校验
// =============================================================================

test('键名承载的凭据：深度脱敏结合键名判断（键名本身含凭据的也处理），线索与提案入库前脱敏，库扫描与清洗同一口径', () => {
  const res = redactCredentialsDeep({
    env: { DB_PASSWORD: KV1, API_TOKEN: KV2 },
    config: { password: KV3, retries: 3 },
    [`sqlcmd -S . -U sa -P "${PW}"`]: 'failed',
    nested: [{ client_secret: `${KV1}9` }],
    maxToken: 128000,
    inputTokens: 1234567,
    cacheKey: 'abc123def456',
    passwordHint: '${DB_PASSWORD}',
    plain: '构建前清缓存'
  });
  assert.deepEqual(leaksIn(JSON.stringify(res.value)), []);
  assert.ok(res.count >= 5, `计数 ${res.count}`);
  assert.equal(res.value.env.DB_PASSWORD, '[已脱敏:口令]');
  assert.equal(res.value.maxToken, 128000, '计数字段不动');
  assert.equal(res.value.inputTokens, 1234567);
  assert.equal(res.value.cacheKey, 'abc123def456', '普通键名不按凭据处理');
  assert.equal(res.value.passwordHint, '${DB_PASSWORD}', '变量引用不算凭据');
  assert.equal(res.value.plain, '构建前清缓存');
  assert.equal(Object.values(res.value).includes('failed'), true, '键名脱敏后取值保留');

  const dataDir = makeTempDir('tg-landing-keyed-');
  appendPendingSignal({ signalType: 'cmd_fail', conversationId: 'conv-kv', target: 'deploy', payload: { env: { DB_PASSWORD: KV1, API_TOKEN: KV2 } }, ts: Date.now() }, { dataDir });
  assert.deepEqual(leaksIn(readFileSync(getPendingSignalsPath(dataDir), 'utf8')), [], '待归并队列');
  mergePendingSignalsFile({ dataDir, skipIfLocked: false });
  const prop = createInboxProposal({
    targetKind: 'memory_global',
    workspaceHash: '',
    title: '结构化草案',
    rationale: 'r',
    evidence: { env: { DB_PASSWORD: KV1 } },
    draftPayload: { title: 'sqlcmd 连接测试库', guidance: '先确认实例名再用 sqlcmd 连接。', keywords: [`-P ${PW}`, 'sqlcmd'], config: { password: KV3 } }
  }, { dataDir, skipIfLocked: false });
  assert.ok(prop.id > 0);
  const dbPath = getEvolutionDbPath(dataDir);
  const dump = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return [
        ...db.prepare('SELECT target, payload_json FROM friction_signals').all().map((r) => `${r.target}\n${r.payload_json}`),
        ...db.prepare('SELECT title, rationale, evidence_json, draft_payload_json FROM evolution_inbox').all().map((r) => Object.values(r).join('\n'))
      ].join('\n');
    } finally {
      db.close();
    }
  };
  assert.deepEqual(leaksIn(dump()), [], '线索载荷、提案证据与草案（含草案里连同标题才认得出的触发器）');

  // 旧版本写下的键值对原文：库扫描能看到，清洗后为 0
  const db = openEvolutionDb({ dataDir });
  db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('legacy-kv', 1, 'cmd_fail', 'deploy', ?)")
    .run(JSON.stringify({ env: { DB_PASSWORD: KV1 }, nested: { apiToken: KV2 } }));
  db.close();
  const scanned = scanEvolutionSecrets({ dataDir });
  assert.equal(scanned.total, 2, JSON.stringify(scanned.byTable));
  const redacted = redactEvolutionSecrets({ dataDir, skipIfLocked: false });
  assert.equal(redacted.ok, true);
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
  assert.deepEqual(leaksIn(dump()), [], '清洗后');
});

test('触发器连同标题、正文合并校验：MCP 写入与修订拒收，内部写入丢弃，库内旧触发器扫描可见、清洗后重建的送达索引不再写回；跨条目拼出的片段不计入', () => {
  const dataDir = makeTempDir('tg-landing-trigger-');
  const ws = join(makeTempDir('tg-landing-trigger-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const reject = saveMemory({ type: 'lesson', title: 'sqlcmd 连接测试库', body: '先确认实例名再连接。', workspaceRoot: ws, triggers: { keywords: [`-P ${PW}`] } }, { dataDir, actor: 'model' });
  assert.equal(reject.code, 'SECRET_DETECTED', JSON.stringify(reject));
  const reject2 = saveMemory({ type: 'lesson', title: '连接缓存', body: '用 redis-cli 连本机缓存。', workspaceRoot: ws, triggers: { commands: ['redis-cli *'], keywords: [`-a ${DIGITS}`] } }, { dataDir, actor: 'model' });
  assert.equal(reject2.code, 'SECRET_DETECTED', JSON.stringify(reject2));
  const ok = saveMemory({ type: 'lesson', title: 'sqlcmd 备份', body: '备份前先确认实例名。', workspaceRoot: ws, triggers: { keywords: ['sqlcmd'] } }, { dataDir, actor: 'model' });
  assert.equal(ok.ok, true);
  const upd = updateMemory({ id: ok.id, reason: '补触发器', triggers: { keywords: ['sqlcmd', `-P ${PW}`] } }, { dataDir, actor: 'model' });
  assert.equal(upd.code, 'SECRET_DETECTED', JSON.stringify(upd));
  // 没有命令语境的同类写法照常保存（单独看不出是口令）
  const plain = saveMemory({ type: 'lesson', title: '端口约定', body: '本机服务统一走 8080。', workspaceRoot: ws, triggers: { keywords: ['-p 8080'] } }, { dataDir, actor: 'model' });
  assert.equal(plain.ok, true, JSON.stringify(plain));

  // 内部写入（审批、导入、迁移）丢弃这类触发器
  const internal = upsertProjectMemory({ scope: 'global', title: 'sqlcmd 登录', guidance: '用 sqlcmd 登录测试库。', keywords: [`-P ${PW}`, 'sqlcmd'] }, { dataDir });
  assert.deepEqual(listProjectMemories({ dataDir, ids: [internal.id] })[0].keywords, ['sqlcmd']);

  // 旧版本写下的触发器行：库扫描看得到，清洗删除，重建的送达索引不再写回
  const legacyDb = openEvolutionDb({ dataDir });
  legacyDb.prepare("INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, 'keyword', ?, '{}', 1)").run(internal.id, `-P ${PW2}`);
  legacyDb.close();
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 1, '库扫描按同一口径看得到');
  rebuildAllMemoryIndexes({ dataDir, now: Date.now() });
  const globalIndex = getMemoryIndexPathForHook('_global', { dataDir });
  const legacyIndex = JSON.parse(readFileSync(globalIndex, 'utf8'));
  assert.equal(JSON.stringify(legacyIndex).includes(PW2), false, '新版本在清洗前重建索引也不得复制旧触发器');
  // 旧版已写入的索引仍须验证清洗。先显式构造旧缓存，再确认清洗和重建不会留下原文。
  legacyIndex.entries.find((entry) => entry.id === internal.id).keywords.push(`-P ${PW2}`);
  writeFileSync(globalIndex, JSON.stringify(legacyIndex));
  assert.ok(readFileSync(globalIndex, 'utf8').includes(PW2), '清洗前送达索引里有这条触发器');
  const cleaned = redactAllSecrets({ dataDir, now: Date.now() });
  assert.equal(cleaned.ok, true);
  rebuildAllMemoryIndexes({ dataDir, now: Date.now() + 1000 });
  assert.equal(readFileSync(globalIndex, 'utf8').includes(PW2), false, '重建后不再写回');
  assert.deepEqual(listProjectMemories({ dataDir, ids: [internal.id] })[0].keywords, ['sqlcmd']);
  assert.equal(scanAllSecrets({ dataDir }).total, 0);

  // 跨条目拼出的片段（前一条的命令名 + 后一条的参数）在库里逐条看不到，送达索引文件也不计入，清洗后不会反复改写
  const crossDir = makeTempDir('tg-landing-cross-');
  upsertProjectMemory({ scope: 'global', title: '其他说明', guidance: '与数据库无关。', keywords: [`-P ${PW}`] }, { dataDir: crossDir });
  upsertProjectMemory({ scope: 'global', title: 'sqlcmd 用法', guidance: 'sqlcmd 默认用 Windows 认证', keywords: ['sqlcmd'] }, { dataDir: crossDir });
  rebuildAllMemoryIndexes({ dataDir: crossDir, now: Date.now() });
  const crossScan = scanAllSecrets({ dataDir: crossDir });
  assert.equal(crossScan.database.total, 0);
  assert.equal(crossScan.hostCaches.total, crossScan.database.total, `宿主缓存与库同一口径：${JSON.stringify(crossScan.hostCaches)}`);
});

// =============================================================================
// 拦截事件日志与 Hook 会话状态
// =============================================================================

test('拦截事件日志与 Hook 会话状态先脱敏再落盘，两类文件纳入 scan-secrets 与 redact-secrets 的范围', () => {
  const env = createHookFixture();
  const now = Date.now();
  env.writeIndex([indexEntry(91, { title: '数据库连接', keywords: ['数据库'] })]);
  const base = { conversationId: 'conv-ev', rootConversationId: 'conv-ev', workspacePaths: [env.workspaceRoot] };
  // 安全围栏对带令牌的强推命令拦截或要求确认：事件目标先脱敏再截断
  dispatchHookEvent('PreToolUse', {
    ...base,
    lastUserInput: '推上去',
    toolCall: { name: 'run_command', args: { CommandLine: `git push --force https://bob:${GH}@github.example.invalid/team/repo.git main`, Cwd: env.workspaceRoot } }
  }, env.opts(now));
  const eventsPath = getEventsPath(env.dataDir);
  assert.ok(existsSync(eventsPath), '写了拦截事件');
  appendEvent({ ts: now, event: 'PreToolUse', rule: 'test_rule', action: 'deny', conversationId: 'conv-ev', target: `${'t'.repeat(70)} ${GH2}`, reason: `${'理由'.repeat(295)} ${GH} 结束` }, { dataDir: env.dataDir });
  assert.deepEqual(leaksIn(readFileSync(eventsPath, 'utf8')), [], 'events.jsonl');
  // 子代理任务文本队列
  dispatchHookEvent('PreToolUse', {
    ...base,
    lastUserInput: '派个子代理',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: `[readonly]\n检查数据库连接，口令 ${PW} 别外传`, Role: 'x' } }
  }, env.opts(now));
  assert.match(env.stateText(), /subagentBriefs/);
  assert.deepEqual(leaksIn(env.stateText()), [], 'Hook 会话状态');

  // 旧版本写下的原文：扫描能发现两类文件，清洗后为 0，文件仍可解析
  appendFileSync(eventsPath, `${JSON.stringify({ id: 'legacy-1', ts: now, event: 'PreToolUse', rule: 'force_push', action: 'force_ask', conversationId: 'conv-old', target: `git push https://bob:${GH2}@x.example.invalid/r.git`, reason: '旧版本写下的事件' })}\n`, 'utf8');
  const stateFile = join(getStateDir(env.dataDir), 'conv-legacy.json');
  writeFileSync(stateFile, JSON.stringify({ keys: { 'conv-legacy::subagentBriefs': { items: [{ taskText: `口令 ${PW2} 只在测试库用`, typeName: 'self', callerId: 'conv-legacy', ts: now }], ts: now } } }, null, 2) + '\n', 'utf8');
  const before = scanAllSecrets({ dataDir: env.dataDir });
  const flagged = (before.hostCaches?.files || []).map((f) => f.file.replace(/\\/g, '/'));
  assert.ok(flagged.some((f) => f.endsWith('/events.jsonl')), `扫描覆盖事件日志：${JSON.stringify(flagged)}`);
  assert.ok(flagged.some((f) => f.endsWith('/state/conv-legacy.json')), `扫描覆盖会话状态：${JSON.stringify(flagged)}`);
  const cleaned = redactAllSecrets({ dataDir: env.dataDir, now });
  assert.equal(cleaned.ok, true);
  assert.deepEqual(leaksIn(readFileSync(eventsPath, 'utf8')), [], '清洗后的事件日志');
  assert.deepEqual(leaksIn(readFileSync(stateFile, 'utf8')), [], '清洗后的会话状态');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.keys['conv-legacy::subagentBriefs'].items[0].typeName, 'self', '会话状态结构保留');
  for (const line of readFileSync(eventsPath, 'utf8').split(/\r?\n/).filter(Boolean)) JSON.parse(line);
  assert.equal(scanAllSecrets({ dataDir: env.dataDir }).total, 0);
});

test('清洗范围的安全边界：会话状态目录是链接时不跟随，非 UTF-8 的文本不整篇重写', () => {
  const root = makeTempDir('tg-landing-edge-');
  const dataDir = join(root, 'plugin-data');
  const outside = join(root, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, 'conv-x.json');
  const outsideText = `${JSON.stringify({ keys: { 'conv-x::subagentBriefs': { items: [{ taskText: `口令 ${PW}` }], ts: Date.now() } } })}\n`;
  writeFileSync(outsideFile, outsideText, 'utf8');
  symlinkSync(outside, join(dataDir, 'state'), 'junction');
  // 「天工演进」本轮目录里一份 GBK 编码的文本：认得出凭据也不能按 UTF-8 整篇重写
  const runDir = join(resolveTiangongHomeForData(dataDir), 'evolve-runs', '20261213-000000-abcdef12');
  mkdirSync(runDir, { recursive: true });
  const gbkFile = join(runDir, 'notes.txt');
  const gbkBytes = Buffer.concat([Buffer.from([0xbf, 0xda, 0xc1, 0xee]), Buffer.from(` token ${GH}\n`, 'latin1')]);
  writeFileSync(gbkFile, gbkBytes);

  const scan = scanAllSecrets({ dataDir });
  assert.equal(JSON.stringify(scan.hostCaches).includes('conv-x.json'), false, '不跟随链接目录');
  assert.ok(Number(scan.evolveRuns?.total || 0) >= 1, '非 UTF-8 文本里的凭据照样能扫到');
  const cleaned = redactAllSecrets({ dataDir, now: Date.now() });
  assert.equal(readFileSync(outsideFile, 'utf8'), outsideText, '链接目标不被改写');
  assert.deepEqual(readFileSync(gbkFile), gbkBytes, '非 UTF-8 文本不被整篇重写');
  assert.equal(cleaned.ok, false, '清不掉的报失败，留给人工处理');
});
