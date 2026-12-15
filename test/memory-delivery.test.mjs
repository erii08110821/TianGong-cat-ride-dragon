import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import {
  EVOLUTION_SCHEMA_VERSION,
  GLOBAL_MEMORY_INDEX_KEY,
  MAX_MEMORY_INDEX_BYTES,
  SESSION_START_TOKEN_BUDGET,
  SUBSESSION_TOKEN_BUDGET
} from '../src/core/evolution-contract.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import {
  DISPATCH_BRIEF_MARKER,
  estimateInjectionTokens,
  isLikelyMutatingCommand,
  isQuestionMessage,
  matchCommandPattern,
  renderSessionStartIndex,
  renderSubSessionIndex,
  selectSubSessionEntries
} from '../src/core/memory-delivery-format.mjs';
import { serializeMemoryFile } from '../src/core/memory-files.mjs';
import { collectResidentCorpus, findResidentMemoryIds } from '../src/core/resident-rules.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { getStateKey } from '../src/core/state.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { enableSilentMode } from '../src/modules/quota-guard/helpers.mjs';
import {
  clearMemoryIndexHookCache,
  evaluateMemoryDeliveryPreInvocation,
  getMemoryIndexPathForHook,
  readMemoryIndexForHook
} from '../src/modules/quota-guard/memory-delivery.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];
const FROZEN_CLOCK = () => 1000;

function memoryEntry(id, overrides = {}) {
  return {
    id,
    scope: 'project_private',
    stackTag: '',
    memoryType: 'lesson',
    category: '',
    tier: 'T1',
    pinned: false,
    title: `记忆 ${id}`,
    description: '',
    guidance: `第 ${id} 条记忆的正文要点。`,
    bodyFull: '',
    howToApply: `适用于场景 ${id}`,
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

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tg-memory-delivery-'));
  tempDirs.push(root);
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const configRoot = join(root, 'config');
  const memDir = join(root, 'tiangong-home', 'memory', 'global');
  for (const d of [workspaceRoot, dataDir, appDataDir, configRoot, memDir]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(workspaceRoot);
  return {
    root,
    workspaceRoot,
    wsHash,
    dataDir,
    appDataDir,
    configRoot,
    perfNow: FROZEN_CLOCK,
    writeIndex(entries, key = wsHash, { rawBuffer = null, schemaVersion = EVOLUTION_SCHEMA_VERSION } = {}) {
      const indexPath = getMemoryIndexPathForHook(key, { dataDir });
      mkdirSync(dirname(indexPath), { recursive: true });
      if (rawBuffer !== null) {
        writeFileSync(indexPath, rawBuffer);
      } else {
        writeFileSync(indexPath, JSON.stringify({ schemaVersion, generatedMs: Date.now(), workspaceHash: key, entries }), 'utf8');
      }
      return indexPath;
    },
    writeMemoryFile(entry, { body, why = '', howToApply = '' }) {
      const filePath = join(memDir, `${entry.id}-mem.md`);
      writeFileSync(filePath, serializeMemoryFile({
        id: entry.id,
        title: entry.title,
        memoryType: entry.memoryType,
        scope: 'global',
        hosts: entry.hosts,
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
    signals() {
      const filePath = getPendingSignalsPath(dataDir);
      if (!existsSync(filePath)) return [];
      return readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    },
    opts(now) {
      return { dataDir, appDataDir, now, perfNow: FROZEN_CLOCK, agConfigRoot: configRoot };
    }
  };
}

function injectedText(res) {
  return (res?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n\n');
}

test.after(() => {
  clearMemoryIndexHookCache();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// =============================================================================
// 静态红线与纯函数
// =============================================================================

test('静态红线: 送达引擎不引用演进数据库与 settings 模块，纯函数层零 I/O，均无 BOM 与 emoji', () => {
  for (const rel of [
    'src/modules/quota-guard/memory-delivery.mjs',
    'src/core/memory-delivery-format.mjs',
    'src/core/resident-rules.mjs',
    'src/modules/quota-guard/pre-invocation.mjs'
  ]) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, `${rel} 不得带 BOM`);
    const text = raw.toString('utf8');
    assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${rel} 不得含 emoji`);
    assert.equal(/node:sqlite|DatabaseSync|evolution-store/i.test(text), false, `${rel} 严禁引用数据库或演进存储模块`);
  }
  const delivery = readFileSync(join(REPO_ROOT, 'src/modules/quota-guard/memory-delivery.mjs'), 'utf8');
  assert.equal(/settings\.mjs/.test(delivery), false, '送达引擎不得直接依赖 settings.mjs');
  const format = readFileSync(join(REPO_ROOT, 'src/core/memory-delivery-format.mjs'), 'utf8');
  assert.equal(/from 'node:/.test(format), false, '纯函数层不做任何 I/O');
});

test('estimateInjectionTokens: 中文与全角标点按 1、其他字符按 0.16，另加 57 的注入包装', () => {
  assert.equal(estimateInjectionTokens(''), 57);
  assert.equal(estimateInjectionTokens('中文测试'), 61);
  assert.equal(estimateInjectionTokens('，。“”—…'), 63, '全角标点、中文引号、破折号与省略号按 1');
  assert.equal(estimateInjectionTokens('a'.repeat(100)), 73);
  assert.equal(estimateInjectionTokens('a'.repeat(100), { wrapper: 0 }), 16);
});

test('renderSessionStartIndex: 全量在预算内整份注入不截断；超出时 30 条 / 1800 token 收紧并写明未列出条数', () => {
  const small = [
    memoryEntry(1, { memoryType: 'reference', title: '一个很长很长很长很长很长很长很长的参考资料标题超过二十字', howToApply: '查阅部署地址时' }),
    memoryEntry(2, { memoryType: 'feedback', title: '提问先回答再动手' }),
    memoryEntry(3, { memoryType: 'user', title: '全程中文' }),
    memoryEntry(4, { memoryType: 'lesson', title: 'PowerShell 引号', pinned: true })
  ];
  const full = renderSessionStartIndex(small);
  assert.equal(full.mode, 'full');
  assert.equal(full.omitted, 0);
  const lines = full.text.split('\n').slice(1);
  assert.match(lines[0], /^#4 \[lesson\] PowerShell 引号/, '置顶条目排最前');
  assert.match(lines[1], /^#2 \[feedback\]/);
  assert.match(lines[2], /^#3 \[user\]/);
  assert.match(lines[3], /^#1 \[reference\] 一个很长很长很长很长很长很长很长的参考资料标题超过二十字 — 查阅部署地址时$/, '预算内不截断');

  const many = [];
  for (let i = 1; i <= 60; i += 1) {
    many.push(memoryEntry(i, {
      memoryType: i % 3 === 0 ? 'feedback' : 'lesson',
      title: `第 ${i} 条很长的经验标题，用来验证单行截断与条数上限`,
      howToApply: `适用条件：在第 ${i} 类场景里做相关操作时需要先读这条记忆再动手，避免重复踩坑`,
      lastHitMs: i
    }));
  }
  const compact = renderSessionStartIndex(many);
  assert.equal(compact.mode, 'compact');
  assert.ok(compact.listed <= 30, `最多 30 条，实际 ${compact.listed}`);
  assert.equal(compact.omitted, 60 - compact.listed);
  assert.match(compact.text, new RegExp(`另有 ${compact.omitted} 条未列出，可用 memory_search 检索`));
  assert.ok(compact.tokens <= 1800, `估算 ${compact.tokens} 不超过 1800`);
  assert.ok(estimateInjectionTokens(compact.text) <= SESSION_START_TOKEN_BUDGET, '主会话补注不超过 2000 token');
  for (const line of compact.text.split('\n').slice(1, 1 + compact.listed)) {
    const m = /^#\d+ \[\w+\] (.+?) — (.+)$/.exec(line);
    assert.ok(m, line);
    assert.ok(Array.from(m[1]).length <= 21 && m[1].endsWith('…'), `标题截到 20 字加省略号：${m[1]}`);
    assert.ok(Array.from(m[2]).length <= 41, `适用条件不超过 40 字：${m[2]}`);
  }
  assert.match(compact.text.split('\n')[1], /^#\d+ \[feedback\]/, '类型排序 feedback 在前');
});

test('子会话精简版: 保留宿主命令写法经验、按任务相关性补齐、合计不超过 8 条与 800 token，派工补注附文件路径', () => {
  const entries = [
    memoryEntry(25, { scope: 'global', title: 'Windows PowerShell 下避免内联含正则/引号/特殊字符的 node -e 命令', hosts: ['antigravity'], errorCategories: ['pwsh_parser_error'], filePath: 'C:/home/.tiangong/memory/global/25-pwsh.md' }),
    memoryEntry(31, { scope: 'global', title: '清理 Temp 禁管道传参给 Remove-Item', hosts: ['antigravity'], category: 'powershell_cleanup' }),
    memoryEntry(40, { scope: 'global', title: 'Claude 专属写法', hosts: ['claude'], errorCategories: ['pwsh_parser_error'] }),
    memoryEntry(41, { title: '前端暗色主题令牌同步', keywords: ['暗色主题', 'tokens'], howToApply: '修改主题令牌时' }),
    memoryEntry(42, { title: '无关的数据库迁移约束', memoryType: 'project', keywords: ['迁移'] })
  ];
  for (let i = 0; i < 10; i += 1) {
    entries.push(memoryEntry(100 + i, { title: `暗色主题相关经验 ${i}`, keywords: ['暗色主题'], howToApply: '暗色主题 tokens 调整时' }));
  }
  const selected = selectSubSessionEntries(entries, { taskText: '把管理端的暗色主题 tokens 与 echarts 配色同步', canRunCommands: true });
  const ids = selected.map((s) => s.entry.id);
  assert.ok(ids.includes(25) && ids.includes(31), '能执行命令的子会话保留宿主命令写法经验');
  assert.equal(ids.includes(40), false, '其他宿主的经验不送达');
  assert.equal(ids.includes(42), false, '与任务无关的不送');
  assert.ok(ids.length <= 8);
  const forWorker = renderSubSessionIndex(selected, { forWorker: true });
  assert.ok(forWorker.text.startsWith(DISPATCH_BRIEF_MARKER));
  assert.match(forWorker.text, /#25 \[lesson\] .+（文件：C:\/home\/\.tiangong\/memory\/global\/25-pwsh\.md）/);
  assert.ok(estimateInjectionTokens(forWorker.text) <= SUBSESSION_TOKEN_BUDGET, `派工补注 ${forWorker.tokens} 不超过 800 token`);
  const noCommands = selectSubSessionEntries(entries, { taskText: '查资料', canRunCommands: false }).map((s) => s.entry.id);
  assert.equal(noCommands.includes(25), false, '不能执行命令的子代理不补命令写法经验');
});

test('命令模式、提问与改动类命令判定', () => {
  assert.equal(matchCommandPattern('node -e', 'cd x && node -e "console.log(1)"'), true);
  assert.equal(matchCommandPattern('node -e', 'node --input-type=module -e "x"'), false);
  assert.equal(matchCommandPattern('node * -e', 'node --input-type=module -e "x"'), true);
  assert.equal(matchCommandPattern('python*', 'python3 -c "print(1)"'), true);
  assert.equal(matchCommandPattern('Remove-Item -Recurse', 'Get-ChildItem x | Remove-Item -Recurse -Force'), true);
  assert.equal(matchCommandPattern('rg', 'git log'), false);
  assert.equal(isQuestionMessage('这个函数为什么会超时？'), true);
  assert.equal(isQuestionMessage('现在的方案可行吗'), true);
  assert.equal(isQuestionMessage('能不能帮我把这个按钮改成蓝色？'), false, '请求不算提问');
  assert.equal(isQuestionMessage('把按钮改成蓝色'), false);
  assert.equal(isLikelyMutatingCommand('git -C d:/x commit -m "x"'), true);
  assert.equal(isLikelyMutatingCommand('npm install esbuild'), true);
  assert.equal(isLikelyMutatingCommand('Remove-Item x -Recurse'), true);
  assert.equal(isLikelyMutatingCommand('echo hi > out.txt'), true);
  assert.equal(isLikelyMutatingCommand('rg -n "foo" src 2>$null'), false);
  assert.equal(isLikelyMutatingCommand('git log --oneline -5'), false);
});

test('常驻去重: 规则正文或其 @[...](路径) 引用里已有的记忆整条不送，只有索引行常驻的不进索引', () => {
  const env = createFixture();
  const refPath = join(env.root, 'notes', 'shared.md');
  mkdirSync(dirname(refPath), { recursive: true });
  writeFileSync(refPath, '# 共享\n- **改 .ps1** 时要存成带 BOM 的 UTF-8，配置 JSON 不能带 BOM。\n', 'utf8');
  writeFileSync(join(env.configRoot, 'AGENTS.md'), `@[共享](${refPath.replace(/\\/g, '/')})\n\n## 适配\n- 其他规则\n`, 'utf8');
  mkdirSync(join(env.workspaceRoot, '.agents', 'rules'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, '.agents', 'rules', 'mem.md'), '- [接口变更同步约定](a.md) — 修改接口前先同步文档与测试\n', 'utf8');
  const entries = [
    memoryEntry(1, { guidance: '改 .ps1 时要存成带 BOM 的 UTF-8，配置 JSON 不能带 BOM。' }),
    memoryEntry(2, { title: '接口变更同步约定', howToApply: '修改接口前先同步文档与测试' }),
    memoryEntry(3, { guidance: '完全不在规则里的正文内容，需要照常送达。' })
  ];
  const corpus = collectResidentCorpus({ appDataDir: env.appDataDir, workspaceRoots: [env.workspaceRoot] });
  assert.ok(corpus.fileCount >= 3, '用户级规则、被引用文件与工作区规则都计入');
  const { resident, indexResident } = findResidentMemoryIds(entries, corpus);
  assert.deepEqual([...resident], [1]);
  assert.deepEqual([...indexResident], [2]);

  env.writeIndex(entries);
  const res = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-resident',
    rootConversationId: 'conv-resident',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: '开始'
  }, env.opts(Date.parse('2026-12-12T01:00:00Z')));
  const text = injectedText(res);
  assert.match(text, /#3 \[lesson\]/);
  assert.equal(/#1 |#2 /.test(text), false, '已常驻的不重复送达');
  const state = getStateKey('conv-resident::memoryDelivery', { dataDir: env.dataDir, now: Date.parse('2026-12-12T01:00:00Z') });
  assert.deepEqual(state.residentIds, ['1']);
});

// =============================================================================
// 索引读取
// =============================================================================

test('readMemoryIndexForHook: 新字段、旧版索引档位兜底、缓存与 BOM/超限/坏 JSON Fail-Open', () => {
  const env = createFixture();
  clearMemoryIndexHookCache();
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
  const indexPath = env.writeIndex([
    memoryEntry(1, { tier: 'T2', hosts: ['antigravity'], commands: ['node -e'], behaviors: ['ANSWER_BEFORE_ACT'], category: 'pwsh_x', sourceRef: 'd:/r/.tiangong/memory.json', bodyFull: '全文' }),
    { id: 2, scope: 'global', title: '旧版条目', guidance: 'g', pathGlobs: ['src/**'], errorHashes: [], keywords: [] },
    { id: 3, scope: 'global', title: '旧版无触发器', guidance: 'g' }
  ]);
  const first = readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir });
  assert.equal(first.entries.length, 3);
  assert.deepEqual(first.entries[0].hosts, ['antigravity']);
  assert.deepEqual(first.entries[0].behaviors, ['answer_before_act']);
  assert.equal(first.entries[0].category, 'pwsh_x');
  assert.equal(first.entries[0].sourceRef, 'd:/r/.tiangong/memory.json');
  assert.equal(first.entries[0].bodyFull, '全文');
  assert.equal(first.entries[1].tier, 'T2', '旧版索引带触发器的按情境提醒档处理');
  assert.equal(first.entries[2].tier, 'T1');
  assert.equal(first.entries[1].memoryType, 'lesson');
  first.entries[0].title = '已篡改';
  first.entries[0].commands.push('x');
  const second = readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir });
  assert.equal(second.entries[0].title, '记忆 1', '缓存副本不得被外部修改污染');
  assert.deepEqual(second.entries[0].commands, ['node -e']);

  const bump = (ms) => utimesSync(indexPath, new Date(Date.now() + ms), new Date(Date.now() + ms));
  env.writeIndex([], env.wsHash, { rawBuffer: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]) });
  bump(5000);
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
  env.writeIndex([], env.wsHash, { rawBuffer: Buffer.from('{bad', 'utf8') });
  bump(10000);
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
  env.writeIndex([memoryEntry(1)], env.wsHash, { schemaVersion: 99 });
  bump(15000);
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
  env.writeIndex([], env.wsHash, { rawBuffer: Buffer.alloc(MAX_MEMORY_INDEX_BYTES * 2 + 64, 0x20) });
  bump(20000);
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
});

// =============================================================================
// 开局补注
// =============================================================================

test('开局补注: 主会话新会话首轮注入一次、按宿主过滤、已运行会话不注入、无工作区只送全局、记送达账', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T02:00:00Z');
  env.writeIndex([
    memoryEntry(1, { memoryType: 'feedback', title: '提问先回答再动手' }),
    memoryEntry(2, { scope: 'global', hosts: ['antigravity'], title: 'AG 写法' }),
    memoryEntry(3, { scope: 'global', hosts: ['claude'], title: '别的宿主' })
  ]);
  env.writeIndex([memoryEntry(9, { scope: 'global', title: '全局记忆' })], GLOBAL_MEMORY_INDEX_KEY);

  const payload = {
    conversationId: 'conv-main',
    rootConversationId: 'conv-main',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: '开始做事'
  };
  const res = dispatchHookEvent('PreInvocation', payload, env.opts(now));
  assert.equal(res.injectSteps?.length, 1);
  assert.equal('metadata' in res.injectSteps[0].systemMessage, false, '严禁携带 metadata');
  const text = injectedText(res);
  assert.match(text, /^【天工记忆索引】/);
  assert.match(text, /#1 \[feedback\] 提问先回答再动手/);
  assert.match(text, /#2 \[lesson\] AG 写法/);
  assert.equal(text.includes('#3 '), false, '只送达给标注的宿主');
  assert.equal(text.includes('#9 '), false, '有工作区时用工作区索引');

  // 每个用户回合开头 invocationNum 都回到 0：按会话去重只注入一次
  const again = dispatchHookEvent('PreInvocation', { ...payload, initialNumSteps: 12, lastUserInput: '继续' }, env.opts(now + 1000));
  assert.equal(injectedText(again).includes('【天工记忆索引】'), false);

  // 已在运行的会话（首轮步骤数大）不补注
  const running = dispatchHookEvent('PreInvocation', { ...payload, conversationId: 'conv-old', rootConversationId: 'conv-old', initialNumSteps: 40 }, env.opts(now));
  assert.equal(injectedText(running).includes('【天工记忆索引】'), false);

  // 无工作区会话只注入全局记忆
  const noWs = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-nows', rootConversationId: 'conv-nows', workspacePaths: [], invocationNum: 0, initialNumSteps: 1, lastUserInput: '你好'
  }, env.opts(now));
  const noWsText = injectedText(noWs);
  assert.match(noWsText, /#9 \[lesson\] 全局记忆/);
  assert.equal(noWsText.includes('#1 '), false);

  const delivered = env.signals().filter((s) => s.signalType === 'memory_delivery' && s.target === 'session_start');
  assert.equal(delivered.length, 2);
  const mainSig = delivered.find((s) => s.conversationId === 'conv-main');
  assert.deepEqual(mainSig.payload.ids, [1, 2]);
  assert.equal(mainSig.payload.isSubsession, false);
  assert.ok(mainSig.payload.tokens > 57);
  assert.equal(mainSig.workspaceHash, env.wsHash);

  // 开关关闭与 #skip-memory 时不送达
  saveSettings({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: false } } } }, { dataDir: env.dataDir });
  assert.deepEqual(dispatchHookEvent('PreInvocation', { ...payload, conversationId: 'conv-off', rootConversationId: 'conv-off' }, env.opts(now)), {});
  saveSettings({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: true } } } }, { dataDir: env.dataDir });
  assert.deepEqual(dispatchHookEvent('PreInvocation', { ...payload, conversationId: 'conv-skip', rootConversationId: 'conv-skip', lastUserInput: '做事 #skip-memory' }, env.opts(now)), {});
});

test('子代理补注: 父会话 PreToolUse 记下任务文本，子代理首轮（载荷 rootConversationId 不等于自身）注入相关精简版', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T03:00:00Z');
  env.writeIndex([
    memoryEntry(25, { scope: 'global', hosts: ['antigravity'], title: 'PowerShell 内联脚本引号', errorCategories: ['inline_script_syntax'] }),
    memoryEntry(41, { title: '暗色主题令牌同步', keywords: ['暗色主题'], howToApply: '修改暗色主题配色时' }),
    memoryEntry(42, { title: '数据库迁移约束', memoryType: 'project', keywords: ['迁移'] })
  ]);
  const parent = { conversationId: 'conv-parent', rootConversationId: 'conv-parent', workspacePaths: [env.workspaceRoot], lastUserInput: '派个子代理' };
  const tu = dispatchHookEvent('PreToolUse', {
    ...parent,
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: '[readonly]\n核对暗色主题配色与令牌是否一致', Role: 'x' } }
  }, env.opts(now));
  assert.equal(tu.decision, 'allow');
  assert.equal(tu.overwrite, undefined, '默认不改写子代理派工参数');

  const child = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-child',
    rootConversationId: 'conv-parent',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    initialNumSteps: 0,
    lastUserInput: ''
  }, env.opts(now + 500));
  const text = injectedText(child);
  assert.match(text, /^【天工记忆·与本任务相关】/);
  assert.match(text, /#25 \[lesson\]/);
  assert.match(text, /#41 \[lesson\] 暗色主题令牌同步/);
  assert.equal(text.includes('#42 '), false);
  assert.ok(estimateInjectionTokens(text) <= SUBSESSION_TOKEN_BUDGET);
  const sig = env.signals().find((s) => s.signalType === 'memory_delivery' && s.conversationId === 'conv-child');
  assert.equal(sig.payload.isSubsession, true);
  assert.equal(sig.payload.parentConversationId, 'conv-parent');
  assert.equal(sig.target, 'session_start');
});

test('派工补注: 改写 swarm(add) 的 brief 附精简版与记忆文件路径、合并已有改写、系统角色与重复补注跳过、记账带 worker 名称', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T04:00:00Z');
  const filePath = join(env.root, 'tiangong-home', 'memory', 'global', '25-pwsh.md').replace(/\\/g, '/');
  env.writeIndex([
    memoryEntry(25, { scope: 'global', hosts: ['antigravity'], title: 'Windows PowerShell 下避免内联含正则/引号/特殊字符的 node -e 命令', errorCategories: ['pwsh_parser_error', 'inline_script_syntax'], filePath }),
    memoryEntry(27, { scope: 'project_shared', title: '时间敏感单测禁止硬编码过时时间戳', keywords: ['单测', '时间戳'], sourceRef: 'd:/repo/.tiangong/memory.json' })
  ]);
  const base = { conversationId: 'conv-coord', rootConversationId: 'conv-coord', workspacePaths: [env.workspaceRoot], lastUserInput: '开工 #skip-plan' };
  const brief = '修复单测里硬编码的时间戳，并跑一遍 npm test';
  const res = dispatchHookEvent('PreToolUse', {
    ...base,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-1', model: 'gemini-4-hydrogen-high', brief } }
  }, env.opts(now));
  assert.equal(res.decision, 'allow');
  const rewritten = res.overwrite?.brief || '';
  assert.ok(rewritten.startsWith(brief), '原任务文本保持在前');
  assert.ok(rewritten.includes(DISPATCH_BRIEF_MARKER));
  assert.match(rewritten, new RegExp(`#25 \\[lesson\\] .+（文件：${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}）`));
  assert.match(rewritten, /#27 \[lesson\] .+（文件：d:\/repo\/\.tiangong\/memory\.json）/);
  assert.ok(estimateInjectionTokens(rewritten.slice(brief.length)) <= SUBSESSION_TOKEN_BUDGET);

  // 规则 7 自动补填模型的改写与 brief 改写合并（默认设置下规则 7 是拒绝，这里显式开启按角色名补填）
  saveSettings({ modules: { quotaGuard: { modelRouting: { requireExplicitSwarmModel: true, autoFillModelByRoleName: true } } } }, { dataDir: env.dataDir });
  const autofill = dispatchHookEvent('PreToolUse', {
    ...base,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-2', brief: '修复 node -e 内联脚本的引号问题' } }
  }, env.opts(now));
  assert.equal(autofill.decision, 'allow');
  assert.ok(autofill.overwrite?.model, '规则 7 按角色名补填了模型');
  assert.ok(String(autofill.overwrite?.brief || '').startsWith('修复 node -e 内联脚本的引号问题'));
  assert.ok(autofill.overwrite.brief.includes(DISPATCH_BRIEF_MARKER), '模型补填与派工补注同时生效');
  assert.match(autofill.overwrite.reason ?? autofill.reason ?? '', /规则 7/);
  // 角色名推断不出模型时规则 7 仍拒绝，派工补注不改写被拒的调用
  const denied = dispatchHookEvent('PreToolUse', {
    ...base,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'researcher-2', brief: '调研一下 node -e 的替代写法' } }
  }, env.opts(now));
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.overwrite, undefined);
  saveSettings({ modules: { quotaGuard: { modelRouting: { autoFillModelByRoleName: false } } } }, { dataDir: env.dataDir });

  // 已带补注的 brief 不重复追加；看门狗等系统角色同样能执行命令，也补宿主命令写法经验
  const dup = dispatchHookEvent('PreToolUse', {
    ...base,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-1', model: 'gemini-4-hydrogen-high', brief: rewritten } }
  }, env.opts(now));
  assert.equal(dup.overwrite?.brief, undefined);
  const monitor = dispatchHookEvent('PreToolUse', {
    ...base,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-hydrogen-low', brief: '看门狗' } }
  }, env.opts(now));
  assert.match(String(monitor.overwrite?.brief || ''), /#25 \[lesson\]/);

  const sig = env.signals().find((s) => s.signalType === 'memory_delivery' && s.target === 'dispatch_brief');
  assert.equal(sig.conversationId, '', 'worker 还没有会话编号');
  assert.equal(sig.payload.parentConversationId, 'conv-coord');
  assert.equal(sig.payload.workerName, 'fixer-1');
  assert.deepEqual(sig.payload.ids.sort(), [25, 27]);
});

test('派工补注: swarm(add) 的 tasks 批量形态逐个改写 brief、各自记账；已带补注或没有 brief 的任务原样保留；分片文本共用顶层 brief 时改写顶层 brief、按编号逐个记账', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T04:30:00Z');
  env.writeIndex([
    memoryEntry(25, { scope: 'global', hosts: ['antigravity'], title: 'Windows PowerShell 下避免内联含引号的 node -e 命令', errorCategories: ['pwsh_parser_error', 'inline_script_syntax'] }),
    memoryEntry(27, { scope: 'project_shared', title: '时间敏感单测禁止硬编码过时时间戳', keywords: ['单测', '时间戳'], sourceRef: 'd:/repo/.tiangong/memory.json' })
  ]);
  const base = { conversationId: 'conv-batch', rootConversationId: 'conv-batch', workspacePaths: [env.workspaceRoot], lastUserInput: '批量开工 #skip-plan' };
  const already = `已改写过的任务\n\n${DISPATCH_BRIEF_MARKER}旧补注`;
  const tasks = [
    { name: 'fixer-a', brief: '修复单测里硬编码的时间戳' },
    { name: 'fixer-b', brief: '把 node -e 内联脚本改成临时文件' },
    { name: 'fixer-c', brief: already },
    { name: 'fixer-d' }
  ];
  const res = dispatchHookEvent('PreToolUse', { ...base, toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer', model: 'gemini-4-hydrogen-high', tasks } } }, env.opts(now));
  assert.equal(res.decision, 'allow');
  const out = res.overwrite?.tasks;
  assert.ok(Array.isArray(out) && out.length === 4, '改写整个 tasks 数组');
  assert.equal(res.overwrite.brief, undefined, '任务各带 brief 时不改写顶层 brief');
  assert.ok(out[0].brief.startsWith('修复单测里硬编码的时间戳') && out[0].brief.includes(DISPATCH_BRIEF_MARKER));
  assert.match(out[0].brief, /#27 /);
  assert.ok(out[1].brief.startsWith('把 node -e 内联脚本改成临时文件') && out[1].brief.includes(DISPATCH_BRIEF_MARKER));
  assert.equal(out[2].brief, already, '已带补注的不重复追加');
  assert.deepEqual(out[3], tasks[3], '没有 brief 的任务原样保留');
  const sigs = env.signals().filter((s) => s.signalType === 'memory_delivery' && s.target === 'dispatch_brief' && s.payload.parentConversationId === 'conv-batch');
  assert.deepEqual(sigs.map((s) => s.payload.workerName).sort(), ['fixer-a', 'fixer-b'], '逐个 worker 记账');

  // 分片文本：各 worker 共用顶层 brief，改写顶层 brief 一次（分片文本参与选条），按 <name>-<序号> 逐个记账
  const shardBase = { ...base, conversationId: 'conv-shard', rootConversationId: 'conv-shard' };
  const shard = dispatchHookEvent('PreToolUse', {
    ...shardBase,
    toolCall: { name: 'swarm', args: { action: 'add', name: 'slice', model: 'gemini-4-hydrogen-high', brief: '按分片修复', tasks: ['修复单测里硬编码的时间戳', '整理文档'] } }
  }, env.opts(now));
  assert.equal(shard.decision, 'allow');
  assert.ok(String(shard.overwrite?.brief || '').startsWith('按分片修复'));
  assert.match(shard.overwrite.brief, /#27 /, '分片文本参与相关性选条');
  assert.equal(shard.overwrite.tasks, undefined, '分片文本不改写');
  const shardSigs = env.signals().filter((s) => s.target === 'dispatch_brief' && s.payload.parentConversationId === 'conv-shard');
  assert.deepEqual(shardSigs.map((s) => s.payload.workerName).sort(), ['slice-1', 'slice-2']);
  // n 个分片同样按编号记账
  const nRes = dispatchHookEvent('PreToolUse', {
    ...base, conversationId: 'conv-n', rootConversationId: 'conv-n',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'probe', model: 'gemini-4-hydrogen-high', brief: '核对 node -e 写法', n: 3 } }
  }, env.opts(now));
  assert.ok(String(nRes.overwrite?.brief || '').includes(DISPATCH_BRIEF_MARKER));
  assert.deepEqual(env.signals().filter((s) => s.target === 'dispatch_brief' && s.payload.parentConversationId === 'conv-n').map((s) => s.payload.workerName).sort(), ['probe-1', 'probe-2', 'probe-3']);
});

test('派工补注: 送达记账写不进（待归并队列被占用）时仍照常改写 brief，钩子不报错', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T04:40:00Z');
  env.writeIndex([memoryEntry(25, { scope: 'global', hosts: ['antigravity'], title: '内联脚本写法', keywords: ['node -e'] })]);
  // 待归并队列的位置被目录占住：追加写必然失败
  mkdirSync(getPendingSignalsPath(env.dataDir), { recursive: true });
  const res = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-q', rootConversationId: 'conv-q', workspacePaths: [env.workspaceRoot], lastUserInput: '开工 #skip-plan',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-q', model: 'gemini-4-hydrogen-high', brief: '处理 node -e 的写法' } }
  }, env.opts(now));
  assert.equal(res.decision, 'allow');
  assert.ok(String(res.overwrite?.brief || '').includes(DISPATCH_BRIEF_MARKER), '记账失败不影响补注');
});

// =============================================================================
// 情境提醒
// =============================================================================

test('情境提醒·报错类别: 上一步命令失败按类别命中注入全文（精确指纹加分），同会话同一条只提醒一次，T1 不提醒', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T05:00:00Z');
  const errText = "ParserError: \r\nLine |\r\n   1 |  … $sha = (git -C …\r\n     | Unexpected token '=' in expression or statement.";
  const entry25 = memoryEntry(25, { scope: 'global', tier: 'T2', hosts: ['antigravity'], title: 'PowerShell 内联命令', errorCategories: ['pwsh_parser_error'] });
  entry25.filePath = env.writeMemoryFile(entry25, { body: '改用临时 .mjs 文件执行，不要内联含引号的脚本。', why: '多次复发', howToApply: 'run_command 里要写脚本时' });
  env.writeIndex([
    entry25,
    memoryEntry(26, { scope: 'global', tier: 'T1', title: 'T1 不提醒', errorCategories: ['pwsh_parser_error'] }),
    memoryEntry(27, { scope: 'global', tier: 'T2', title: '指纹记忆', errorHashes: [computeErrorFingerprint(`Command exited with code 1.\n\nCommand output:\n${errText}`)] })
  ]);
  const transcriptPath = env.writeTranscript('conv-err', [
    { type: 'USER_INPUT', step_index: 1, content: '提交一下' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'run_command', args: { CommandLine: 'git add -A && $sha = (git rev-parse HEAD)' } }] },
    { type: 'GENERIC', step_index: 3, content: `Created At: 2026-12-12T13:00:00+08:00\nCompleted At: 2026-12-12T13:00:01+08:00\nCommand exited with code 1.\n\nCommand output:\n${errText}` }
  ]);
  const payload = { conversationId: 'conv-err', rootConversationId: 'conv-err', workspacePaths: [env.workspaceRoot], invocationNum: 1, transcriptPath, lastUserInput: '提交一下' };
  const res = dispatchHookEvent('PreInvocation', payload, env.opts(now));
  const text = injectedText(res);
  assert.match(text, /^【天工记忆提醒】/);
  assert.match(text, /#25 \[lesson\] PowerShell 内联命令（全局记忆，命中报错类别 pwsh_parser_error）/);
  assert.match(text, /改用临时 \.mjs 文件执行/);
  assert.match(text, /为什么：多次复发/);
  assert.match(text, /#27 /, '只有精确指纹的旧记忆按指纹命中');
  assert.equal(text.includes('#26 '), false, 'T1 只进索引不提醒');

  const again = dispatchHookEvent('PreInvocation', { ...payload, invocationNum: 2 }, env.opts(now + 1000));
  assert.equal(injectedText(again).includes('#25 '), false, '同会话同一条只提醒一次');
  const sig = env.signals().find((s) => s.target === 'context_reminder' && s.payload.ids[0] === 25);
  assert.deepEqual(sig.payload.trigger, { kind: 'error_category', value: 'pwsh_parser_error' });
  const fingerprint = computeErrorFingerprint(`Command exited with code 1.\n\nCommand output:\n${errText}`);
  assert.equal(text.includes(fingerprint), false, '指纹只记账，不进提示');
  const exact = env.signals().find((s) => s.target === 'context_reminder' && s.payload.ids[0] === 27);
  assert.deepEqual(exact.payload.trigger, { kind: 'fingerprint', value: fingerprint });
});

test('情境提醒·关键词与路径: 任意一轮用户消息都可按关键词提醒；当前轮编辑的路径按 glob 提醒；超预算时跳过且不记账', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T06:00:00Z');
  env.writeIndex([
    memoryEntry(51, { tier: 'T2', title: '发版同步版本号', keywords: ['未触发', '发版', '版本号'] }),
    memoryEntry(52, { tier: 'T2', title: '核心模块导出契约', pathGlobs: ['src/core/*.mjs'] }),
    memoryEntry(53, { tier: 'T2', title: '单关键词记忆', keywords: ['extract-release-notes'] })
  ]);
  const base = { conversationId: 'conv-kw', rootConversationId: 'conv-kw', workspacePaths: [env.workspaceRoot] };
  dispatchHookEvent('PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 1, lastUserInput: '先看看代码' }, env.opts(now));
  const later = dispatchHookEvent('PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 30, lastUserInput: '准备发版，记得同步版本号' }, env.opts(now + 60_000));
  assert.match(injectedText(later), /#51 \[lesson\] 发版同步版本号（项目记忆，命中关键词/);
  assert.deepEqual(env.signals().find(s => s.target === 'context_reminder').payload.trigger,
    { kind: 'keyword', value: '发版' }, '只按实际触发的关键词记录误送证据');
  const single = dispatchHookEvent('PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 40, lastUserInput: '跑一下 extract-release-notes' }, env.opts(now + 120_000));
  assert.match(injectedText(single), /#53 /, '单个关键词至少 4 个字符时命中即提醒');

  const transcriptPath = env.writeTranscript('conv-kw', [
    { type: 'USER_INPUT', step_index: 1, content: '改核心' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'edit_file', args: { TargetFile: join(env.workspaceRoot, 'src', 'core', 'a.mjs') } }] },
    { type: 'GENERIC', step_index: 3, content: 'Edited file.' }
  ]);
  let clock = 0;
  const overBudget = evaluateMemoryDeliveryPreInvocation(
    { ...base, invocationNum: 1, transcriptPath, lastUserInput: '改核心' },
    { settings: saveSettings({}, { dataDir: env.dataDir }), dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 180_000, agConfigRoot: env.configRoot },
    { nowPerf: () => { clock += 5; return clock; } }
  );
  assert.deepEqual(overBudget, {}, '超过 8ms 预算直接放弃本次提醒');
  const before = env.signals().length;
  const path = dispatchHookEvent('PreInvocation', { ...base, invocationNum: 1, transcriptPath, lastUserInput: '改核心' }, env.opts(now + 180_000));
  assert.match(injectedText(path), /#52 \[lesson\] 核心模块导出契约（项目记忆，命中路径 src\/core\/\*\.mjs）/);
  assert.ok(env.signals().length > before);
});

test('W1R2-22 情境提醒预算在逐条记忆的比对里检查：病态规模（200 条 × 10 个路径 glob × 64 个编辑路径）下超预算即提前放弃，不先算完；不超预算时照常算完并提醒', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T06:30:00Z');
  const entries = [];
  for (let i = 1; i <= 200; i += 1) {
    entries.push(memoryEntry(i, { tier: 'T2', title: `路径记忆 ${i}`, pathGlobs: Array.from({ length: 10 }, (_, k) => `src/**/m${i}k${k}/**/*.mjs`) }));
  }
  // 最后一条才能命中：要比完前面全部组合才找得到
  entries[199].pathGlobs = ['src/a/d63/*.mjs'];
  // 单条记忆带上千个 glob（手工改过的送达索引，仍在索引读取上限内）：单条里也要分批看预算
  entries[0].pathGlobs = Array.from({ length: 1000 }, (_, k) => `lib/**/x${k}/*.mjs`);
  env.writeIndex(entries);
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir })?.entries.length, 200, '夹具在索引读取上限内');
  const transcriptPath = env.writeTranscript('conv-budget', [
    { type: 'USER_INPUT', step_index: 1, content: '改一批文件' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: Array.from({ length: 64 }, (_, k) => ({ name: 'edit_file', args: { TargetFile: join(env.workspaceRoot, 'src', 'a', `d${k}`, `f${k}.mjs`) } })) }
  ]);
  const payload = { conversationId: 'conv-budget', rootConversationId: 'conv-budget', workspacePaths: [env.workspaceRoot], invocationNum: 1, transcriptPath, lastUserInput: '改一批文件' };
  const ctx = { settings: saveSettings({}, { dataDir: env.dataDir }), dataDir: env.dataDir, appDataDir: env.appDataDir, now, agConfigRoot: env.configRoot };

  // 注入时钟：每读一次前进 0.5 ms。只在几个阶段之间读时钟时，要算完全部组合才发现超预算；逐条看预算时读十几次就退出
  let reads = 0;
  const res = evaluateMemoryDeliveryPreInvocation(payload, ctx, { nowPerf: () => { reads += 1; return reads * 0.5; } });
  assert.deepEqual(res, {}, '超预算放弃本次提醒');
  assert.ok(reads <= 24, `比对到预算用完即退出（读时钟 ${reads} 次，约 8 ms ÷ 0.5 ms）`);

  // 冻结时钟（不超预算）：逐条记忆都看了预算，单条上千个 glob 的那条里分批看，算完后排在最后的那条照常命中
  let frozenReads = 0;
  const frozen = evaluateMemoryDeliveryPreInvocation(
    { ...payload, conversationId: 'conv-budget-2', rootConversationId: 'conv-budget-2' },
    ctx,
    { nowPerf: () => { frozenReads += 1; return 1000; } }
  );
  assert.match(injectedText(frozen), /#200 \[lesson\] 路径记忆 200（项目记忆，命中路径 src\/a\/d63\/\*\.mjs）/);
  assert.ok(frozenReads >= 200 + Math.floor((1000 * 64) / 256), `逐条记忆与单条里的每一批都看了预算（读时钟 ${frozenReads} 次）`);
});

test('W1R2-22 同类：报错类别与关键词的逐条比对同样在循环里看预算；渲染每条提醒前也看', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T06:40:00Z');
  const entries = [];
  for (let i = 1; i <= 200; i += 1) {
    entries.push(memoryEntry(i, { tier: 'T2', title: `报错记忆 ${i}`, errorCategories: ['pwsh_parser_error'], keywords: [`甲乙丙丁${i}`, `戊己庚辛${i}`] }));
  }
  env.writeIndex(entries);
  const transcriptPath = env.writeTranscript('conv-budget-err', [
    { type: 'USER_INPUT', step_index: 1, content: '提交' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'run_command', args: { CommandLine: '$x = (git rev-parse HEAD' } }] },
    { type: 'GENERIC', step_index: 3, content: "Command exited with code 1.\n\nCommand output:\nParserError: Unexpected token '=' in expression or statement." }
  ]);
  const ctx = { settings: saveSettings({}, { dataDir: env.dataDir }), dataDir: env.dataDir, appDataDir: env.appDataDir, now, agConfigRoot: env.configRoot };
  let reads = 0;
  const errRes = evaluateMemoryDeliveryPreInvocation(
    { conversationId: 'conv-be', rootConversationId: 'conv-be', workspacePaths: [env.workspaceRoot], invocationNum: 1, transcriptPath, lastUserInput: '提交' },
    ctx,
    { nowPerf: () => { reads += 1; return reads * 0.5; } }
  );
  assert.deepEqual(errRes, {});
  assert.ok(reads <= 24, `报错类别逐条比对时超预算即退出（读时钟 ${reads} 次）`);

  let kwReads = 0;
  const kwRes = evaluateMemoryDeliveryPreInvocation(
    { conversationId: 'conv-bk', rootConversationId: 'conv-bk', workspacePaths: [env.workspaceRoot], invocationNum: 0, initialNumSteps: 30, lastUserInput: '甲乙丙丁200 戊己庚辛200' },
    ctx,
    { nowPerf: () => { kwReads += 1; return kwReads * 0.5; } }
  );
  assert.equal(injectedText(kwRes).includes('#200 '), false);
  assert.ok(kwReads <= 24, `关键词逐条比对时超预算即退出（读时钟 ${kwReads} 次）`);
});

test('无索引只在要求沿用项目约定的首轮限定查找范围，不虚报送达或断言没有约定', () => {
  const env = createFixture();
  const base = { conversationId: 'cold', rootConversationId: 'cold', workspacePaths: [env.workspaceRoot],
    lastUserInput: '按这个项目平时的口径处理交接记录。', invocationNum: 0, initialNumSteps: 1 };
  const ask = extra => injectedText(dispatchHookEvent('PreInvocation', { ...base, ...extra }, env.opts(Date.now())));
  assert.equal(ask({ lastUserInput: '讨论下仓库的规范' }), '');
  assert.equal(ask({ workspacePaths: [] }), '');
  assert.equal(ask({ initialNumSteps: 40 }), '');
  assert.equal(ask({ lastUserInput: '按本项目约定 #skip-memory' }), '');
  assert.match(ask({}), /没有可展示的项目索引.*项目范围.*查不到.*插件源码/);
  assert.equal(ask({}), '');
  assert.equal(env.signals().length, 0);
});

test('同一路径询问现状只给查阅条件，实际编辑保留更新约定', () => {
  const env = createFixture();
  env.writeIndex(['在更新方案、改造模块时', '查阅方案时'].map((howToApply, i) =>
    memoryEntry(71 + i, { tier: 'T2', pathGlobs: ['docs/*.md'], howToApply })));
  const cid = 'conv-path-scope';
  const path = join(env.workspaceRoot, 'docs', 'plan.md');
  const entries = [{ type: 'USER_INPUT', content: '是否有这个功能？' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: path } }] }];
  const payload = { conversationId: cid, rootConversationId: cid, workspacePaths: [env.workspaceRoot],
    lastUserInput: entries[0].content, invocationNum: 1, transcriptPath: env.writeTranscript(cid, entries) };
  const first = injectedText(dispatchHookEvent('PreInvocation', payload, env.opts(Date.now())));
  assert.match(first, /#72 /);
  assert.doesNotMatch(first, /#71 /);
  env.writeTranscript(cid, [...entries, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { TargetFile: path } }] }]);
  assert.match(injectedText(dispatchHookEvent('PreInvocation', { ...payload, invocationNum: 2 }, env.opts(Date.now()))), /#71 /);
});

test('同轮已核实的相同正文不再排队重复送达，错误或旧正文仍提醒，修订后重新判断', () => {
  const env = createFixture();
  const now = Date.now();
  const entry = memoryEntry(87, { memoryType: 'project', tier: 'T2', commands: ['node verify.mjs'], keywords: ['验收约定'] });
  env.writeIndex([entry]);
  const base = { workspacePaths: [env.workspaceRoot], lastUserInput: '检查数据', invocationNum: 2 };
  const toolCall = { name: 'run_command', args: { CommandLine: 'node verify.mjs' } };
  for (const [i, status, body, expected] of [[1, 'DONE', entry.guidance, false], [2, 'ERROR', entry.guidance, true], [3, 'DONE', '旧正文', true]]) {
    const cid = 'conv-body-' + i;
    const transcriptPath = env.writeTranscript(cid, [
      { type: 'USER_INPUT', content: '检查数据' },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'memory_get', args: { ids: [87] } }] },
      { type: 'GENERIC', status, content: `#87 [project] 标题\n${body}\n适用条件：${entry.howToApply}` },
      { type: 'PLANNER_RESPONSE', tool_calls: [toolCall] },
      { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
    ]);
    const payload = { ...base, transcriptPath, conversationId: cid, rootConversationId: cid };
    dispatchHookEvent('PreToolUse', { ...payload, toolCall }, env.opts(now));
    const result = dispatchHookEvent('PreInvocation', payload, env.opts(now + 10));
    assert.equal(injectedText(result).includes('#87 '), expected);
  }
  env.writeIndex([{ ...entry, guidance: '本轮新内容', updatedMs: entry.updatedMs + 1 }]);
  clearMemoryIndexHookCache();
  const next = dispatchHookEvent('PreInvocation', { ...base, conversationId: 'conv-body-3', rootConversationId: 'conv-body-3',
    invocationNum: 0, initialNumSteps: 12, lastUserInput: '验收约定' }, env.opts(now + 1000));
  assert.match(injectedText(next), /本轮新内容/);
});

test('情境提醒·命令（执行前）: 同会话首次命中拦截并给正确写法、重发放行；project 类改为下一次调用前的非阻断提醒；静默期不拦截', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T07:00:00Z');
  const e25 = memoryEntry(25, { scope: 'global', tier: 'T2', hosts: ['antigravity'], title: 'PowerShell 内联 node -e', commands: ['node -e'] });
  e25.filePath = env.writeMemoryFile(e25, { body: '把脚本写进临时 .mjs 再用 node 执行。', howToApply: '要执行多行脚本时' });
  env.writeIndex([
    e25,
    memoryEntry(60, { tier: 'T2', memoryType: 'project', title: '部署后通知运维', commands: ['npm run deploy'] })
  ]);
  const base = { conversationId: 'conv-cmd', rootConversationId: 'conv-cmd', workspacePaths: [env.workspaceRoot], lastUserInput: '跑脚本' };
  const cmd = { name: 'run_command', args: { CommandLine: 'node -e "console.log(1)"' } };
  const first = dispatchHookEvent('PreToolUse', { ...base, toolCall: cmd }, env.opts(now));
  assert.equal(first.decision, 'deny');
  assert.match(first.reason, /^【天工记忆提醒·执行前】/);
  assert.match(first.reason, /#25 \[lesson\] PowerShell 内联 node -e（全局记忆，命中命令 node -e）/);
  assert.match(first.reason, /把脚本写进临时 \.mjs/);
  const second = dispatchHookEvent('PreToolUse', { ...base, toolCall: cmd }, env.opts(now + 1000));
  assert.deepEqual(second, { decision: 'allow' }, '改写或原样重发后放行');

  const deploy = dispatchHookEvent('PreToolUse', { ...base, toolCall: { name: 'run_command', args: { CommandLine: 'npm run deploy -- --prod' } } }, env.opts(now + 2000));
  assert.deepEqual(deploy, { decision: 'allow' }, 'project 类不拦截');
  const next = dispatchHookEvent('PreInvocation', { ...base, invocationNum: 3 }, env.opts(now + 3000));
  assert.match(injectedText(next), /#60 \[project\] 部署后通知运维（项目记忆，命中命令 npm run deploy）/);
  const pendingSig = env.signals().find((s) => s.target === 'context_reminder' && s.payload.mode === 'after_tool');
  assert.deepEqual(pendingSig.payload.ids, [60]);

  enableSilentMode({ dataDir: env.dataDir, durationMs: 30 * 60 * 1000, now: now + 4000 });
  const silent = dispatchHookEvent('PreToolUse', {
    ...base,
    conversationId: 'conv-cmd-silent',
    rootConversationId: 'conv-cmd-silent',
    toolCall: cmd
  }, env.opts(now + 4000));
  assert.deepEqual(silent, { decision: 'allow' }, '临时静默期不拦截，改为下一次调用前提醒');
});

test('情境提醒·行为条件: 用户提问且还没回答就编辑或改动类命令时首次拦截，回答后或非提问放行，同会话只提醒一次', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T08:00:00Z');
  env.writeIndex([memoryEntry(70, { tier: 'T2', memoryType: 'feedback', title: '提问先回答再动手', behaviors: ['answer_before_act'], howToApply: '用户最后一条消息是提问时' })]);
  const transcriptPath = env.writeTranscript('conv-q', [
    { type: 'USER_INPUT', step_index: 1, content: '这个按钮为什么不显示？' },
    { type: 'PLANNER_RESPONSE', step_index: 2, content: '', tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }] }
  ]);
  const base = { conversationId: 'conv-q', rootConversationId: 'conv-q', workspacePaths: [env.workspaceRoot], transcriptPath, lastUserInput: '这个按钮为什么不显示？' };
  const readOnly = dispatchHookEvent('PreToolUse', { ...base, toolCall: { name: 'run_command', args: { CommandLine: 'rg -n "Button" src' } } }, env.opts(now));
  assert.deepEqual(readOnly, { decision: 'allow' }, '只读排查命令不拦');
  const edit = dispatchHookEvent('PreToolUse', { ...base, toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } } }, env.opts(now));
  assert.equal(edit.decision, 'deny');
  assert.match(edit.reason, /^【天工记忆提醒·先回答再动手】/);
  assert.match(edit.reason, /#70 \[feedback\] 提问先回答再动手/);
  const editAgain = dispatchHookEvent('PreToolUse', { ...base, toolCall: { name: 'write_file', args: { TargetFile: 'b.ts' } } }, env.opts(now + 1000));
  assert.deepEqual(editAgain, { decision: 'allow' }, '同会话只提醒一次');

  const answeredPath = env.writeTranscript('conv-q2', [
    { type: 'USER_INPUT', step_index: 1, content: '这个按钮为什么不显示？' },
    { type: 'PLANNER_RESPONSE', step_index: 2, content: '原因是容器设置了 overflow hidden 且按钮被绝对定位到了可视区域之外，需要调整定位。' }
  ]);
  const answered = dispatchHookEvent('PreToolUse', { ...base, conversationId: 'conv-q2', rootConversationId: 'conv-q2', transcriptPath: answeredPath, toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } } }, env.opts(now));
  assert.deepEqual(answered, { decision: 'allow' }, '已经回答过就放行');
  const request = dispatchHookEvent('PreToolUse', { ...base, conversationId: 'conv-q3', rootConversationId: 'conv-q3', lastUserInput: '把按钮改成蓝色', toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } } }, env.opts(now));
  assert.deepEqual(request, { decision: 'allow' }, '不是提问不拦');
  const commit = dispatchHookEvent('PreToolUse', { ...base, conversationId: 'conv-q4', rootConversationId: 'conv-q4', toolCall: { name: 'run_command', args: { CommandLine: 'git add -A' } } }, env.opts(now));
  assert.equal(commit.decision, 'deny', '改动类命令同样先回答');
});

test('稳定性: 冻结时钟下送达结果与执行耗时无关；状态文件只在有可送达记忆时落盘', () => {
  const env = createFixture();
  const now = Date.parse('2026-12-12T09:00:00Z');
  const payload = { conversationId: 'conv-empty', rootConversationId: 'conv-empty', workspacePaths: [env.workspaceRoot], invocationNum: 0, initialNumSteps: 1, lastUserInput: '你好' };
  assert.deepEqual(dispatchHookEvent('PreInvocation', payload, env.opts(now)), {});
  const stateDir = join(env.dataDir, 'state');
  const files = existsSync(stateDir) ? readdirSync(stateDir).filter((f) => f.startsWith('conv-empty')) : [];
  assert.deepEqual(files, [], '没有记忆时不为会话写状态');
});
