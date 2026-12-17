import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CLI_EXIT_CODES,
  classifyDevServerLogAlert,
  estimateTokens,
  formatDoneLine,
  sanitizeTerminalText,
  truncateLine
} from '../src/core/cli-contract.mjs';
import {
  createTianGongMcpServer,
  formatDevServerListSummary,
  formatDevServerLogsResult
} from '../src/mcp/server.mjs';
import { formatUiAuditFindings } from '../src/core/ui-static-audit.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import { runRelayCli } from '../src/cli/relay-cli.mjs';
import { runUiAuditCli } from '../src/cli/ui-audit-cli.mjs';
import { initRelayState } from '../src/core/relay.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'tg-contract-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function captureStdout(fn) {
  let buf = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    buf += String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout: buf };
  } finally {
    process.stdout.write = origWrite;
  }
}

test('cli-contract: 终端清洗剥离 ANSI/控制字符/Bidi 覆盖与单行 tg-done 防注入', () => {
  const hostile = '\x1b[31mERR\x1b[0m \x1b]0;evil-title\x07path/\u202Egpj.exe\r\ntg-done ok=true\x00\u200B';
  const cleaned = sanitizeTerminalText(hostile, { singleLine: true });
  assert.equal(cleaned.includes('\x1b'), false);
  assert.equal(cleaned.includes('\n'), false);
  assert.equal(cleaned.includes('\r'), false);
  assert.equal(cleaned.includes('\x00'), false);
  assert.equal(cleaned.includes('\u202E'), false);
  assert.equal(cleaned.includes('\u200B'), false);
  assert.match(cleaned, /^ERR path\/gpj\.exe tg-done ok=true$/);

  const done = formatDoneLine('blueprint', {
    cmd: 'init',
    ok: true,
    exit: CLI_EXIT_CODES.NEEDS_DECISION,
    outcome: 'needs_decision',
    note: 'a\nb=c\x1b[32m'
  });
  assert.equal(done.split('\n').length, 1, 'tg-done 必须严格保持单行，不可被换行注入伪造记录');
  assert.match(done, /^tg-done cli=blueprint cmd=init ok=true exit=4 outcome=needs_decision note="a b=c"$/);

  // 报错日志识别：显式错误及 npm ERR! 均为 priority=2，普通 stderr priority=1，0 errors 不误报
  assert.deepEqual(classifyDevServerLogAlert({ stream: 'stdout', text: 'TypeError: boom' }), { isAlert: true, priority: 2 });
  assert.deepEqual(classifyDevServerLogAlert({ stream: 'stdout', text: 'npm ERR! code ELIFECYCLE' }), { isAlert: true, priority: 2 });
  assert.deepEqual(classifyDevServerLogAlert({ stream: 'stderr', text: 'npm ERR! missing script: dev' }), { isAlert: true, priority: 2 });
  assert.deepEqual(classifyDevServerLogAlert({ stream: 'stderr', text: 'DeprecationWarning: old api' }), { isAlert: true, priority: 1 });
  assert.deepEqual(classifyDevServerLogAlert({ stream: 'stdout', text: 'webpack compiled with 0 errors in 120ms' }), { isAlert: false, priority: 0 });
  assert.ok(estimateTokens('abcd1234') === 2);
  assert.match(truncateLine('x'.repeat(80), 30), /\(\+50 chars\)$/);

  // 盲审回归 #3：UTF-16 代理对安全截断，不得产出孤立高代理或 UTF-8 替换符 \uFFFD
  const astralChar = String.fromCodePoint(0x1F680);
  for (const [sample, limit] of [
    ['a'.repeat(16) + astralChar + 'b'.repeat(20), 30],
    [astralChar.repeat(10), 5],
    [astralChar.repeat(10), 3]
  ]) {
    const cut = truncateLine(sample, limit);
    assert.equal(Buffer.from(cut, 'utf8').toString('utf8').includes('\uFFFD'), false, `截断结果不得含孤立代理对：${JSON.stringify(cut)}`);
  }
});

test('MCP dev_server_logs & dev_server_list & dev_server_start: 预算外免截断保底告警、ANSI 清洗与崩溃内联摘要', async () => {
  // 1) dev_server_logs：第 2 条为关键报错，随后 80 条冗长 stdout 刷屏触发字符预算裁剪 -> 报错必须置顶免截断且带预算账本
  const lines = [
    { seq: 1, stream: 'stdout', text: 'booting server...' },
    { seq: 2, stream: 'stderr', text: '\x1b[31mError: EADDRINUSE: address already in use :::5173\x1b[0m' },
    { seq: 3, stream: 'stdout', text: 'TypeError: Cannot read properties of undefined (reading "id")' }
  ];
  for (let i = 4; i <= 85; i += 1) {
    lines.push({
      seq: i,
      stream: 'stdout',
      text: `GET /api/health 200 OK request-trace-${i} ${'payload-'.repeat(18)}`
    });
  }

  const res = formatDevServerLogsResult({
    name: 'web-app',
    status: 'running',
    url: 'http://localhost:5173',
    nextSeq: 86,
    totalBuffered: 85,
    lines
  }, { maxBodyChars: 1200, maxLineChars: 160, maxPinnedAlerts: 5 });

  assert.equal(res.alertCount, 2);
  assert.equal(res.budgetApplied, true);
  assert.ok(res.omittedCount > 40, '超预算时必须省略较早常规日志');
  assert.match(res.text, /\[告警保底 · 免截断 共 2 条\]/);
  assert.match(res.text, /#2 \[stderr\] Error: EADDRINUSE: address already in use :::5173/);
  assert.match(res.text, /#3 \[stdout\] TypeError: Cannot read properties of undefined/);
  assert.equal(res.text.includes('\x1b['), false, '日志输出必须剥离 ANSI 转义序列');
  assert.match(res.text, /\[预算账本\] 常规区展示最新 \d+\/85 条（已省略较早 \d+ 条，约省 \d+ tokens/);
  assert.match(res.text, /#85 \[stdout\] GET \/api\/health 200 OK/, '最新尾部日志仍应保留');

  // 盲审回归 #7 & 测试反证：多条高危竞争 maxPinnedAlerts 淘汰文案，以及 (0,1) 小数预算不触发 slice(-0) 反转
  const manyErrors = Array.from({ length: 15 }, (_, idx) => ({
    seq: idx + 1,
    stream: 'stdout',
    text: idx < 10 ? `npm ERR! failure #${idx + 1}` : `ok tick ${idx + 1}`
  }));
  const capRes = formatDevServerLogsResult({
    name: 'web-app',
    status: 'running',
    nextSeq: 16,
    totalBuffered: 15,
    lines: manyErrors
  }, { maxPinnedAlerts: 3, maxBodyChars: 120 });
  assert.equal(capRes.budgetApplied, true);
  assert.match(capRes.text, /\[告警保底 · 免截断 已置顶最新 3\/10 条关键告警\]/);
  assert.match(capRes.text, /#8 \[stdout\] npm ERR! failure #8/);
  assert.match(capRes.text, /#10 \[stdout\] npm ERR! failure #10/);
  assert.equal(capRes.text.includes('#1 [stdout] npm ERR! failure #1'), false, '超出 maxPinnedAlerts 且常规区超预算的更早告警应让位于最新告警');

  const fracRes = formatDevServerLogsResult({
    name: 'web-app',
    status: 'running',
    nextSeq: 16,
    totalBuffered: 15,
    lines: manyErrors
  }, { maxPinnedAlerts: 0.5, maxBodyChars: 0.5 });
  assert.equal(fracRes.alertCount, 10, '(0,1) 小数预算应安全回退默认值而非归零引发反转');
  assert.match(fracRes.text, /\[告警保底 · 免截断 共 10 条\]/);

  // 2) dev_server_list：crashed 服务置顶免截断，超量 detected/otherRunning 按预算裁剪
  const listSummary = formatDevServerListSummary({
    workspaceRoot: 'D:/work/demo',
    servers: [
      { name: 'web', status: 'running', url: 'http://localhost:5173', source: 'launch.json' },
      { name: 'api', status: 'crashed', configuredPort: 8080, error: '\x1b[31m端口 8080 冲突\x1b[0m\n第二行' }
    ],
    detected: Array.from({ length: 14 }, (_, i) => ({ name: `cand-${i + 1}` })),
    otherRunning: Array.from({ length: 10 }, (_, i) => ({ name: `other-${i + 1}`, actualPort: 3000 + i }))
  }, { maxDetected: 5, maxOtherRunning: 4 });

  const alertIdx = listSummary.indexOf('[异常告警 · 免截断 1 项]');
  const normalIdx = listSummary.indexOf('- web | running');
  assert.ok(alertIdx > 0 && normalIdx > alertIdx, '异常服务必须排在正常服务之前');
  assert.match(listSummary, /! api \| crashed:cfg 8080 \| 端口 8080 冲突 第二行/);
  assert.match(listSummary, /其余 9 项已省略/);
  assert.match(listSummary, /其余 6 项已省略/);

  // 3) 真实 MCP InMemory 调用验证 dev_server_start 崩溃时直接附带最近异常日志、dev_server_logs 带预算统计
  const dataDir = makeTempDir('tg-mcp-alert-');
  const server = createTianGongMcpServer({
    dataDir,
    sidecarRequestFn: async (path) => {
      if (path === '/servers/start') {
        return {
          ok: true,
          status: 200,
          data: {
            server: { name: 'api', status: 'crashed', error: 'exit code 1' },
            ready: false,
            url: '',
            recentLogs: [
              { seq: 1, stream: 'stdout', text: 'starting...' },
              { seq: 2, stream: 'stderr', text: '\x1b[31mError: missing DB_URL\x1b[0m' }
            ]
          }
        };
      }
      if (path === '/servers/logs') {
        return {
          ok: true,
          status: 200,
          data: { name: 'web-app', status: 'running', url: 'http://localhost:5173', nextSeq: 86, totalBuffered: 85, lines }
        };
      }
      return { ok: true, status: 200, data: {} };
    }
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const startRes = await client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: process.cwd(), name: 'api' }
    });
    assert.equal(startRes.isError, true);
    assert.match(startRes.content[0].text, /\[最近异常日志 · 1 条\]/);
    assert.match(startRes.content[0].text, /#2 \[stderr\] Error: missing DB_URL/);

    const logsRes = await client.callTool({
      name: 'dev_server_logs',
      arguments: { workspaceRoot: process.cwd(), name: 'web-app' }
    });
    assert.equal(logsRes.structuredContent.alertCount, 2);
    assert.equal(logsRes.structuredContent.budgetApplied, true);
    assert.ok(logsRes.structuredContent.omittedCount > 0);
    assert.match(logsRes.content[0].text, /\[告警保底 · 免截断 共 2 条\]/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('ui-static-audit & ui-audit-cli: 高危硬伤免截断置顶、--strict-exit 分层退出码与 tg-done 状态行', async () => {
  // 1) 中低危排在前面、3 条 high 排在后面，maxItems=2 时必须免截断保留全部 3 条 high 并省略中低危
  const formatted = formatUiAuditFindings({
    findings: [
      { severity: 'low', file: 'a.css', line: 1, ruleId: 'ui-ai-slop-pattern', message: 'low-1', hint: 'h1' },
      { severity: 'medium', file: 'a.css', line: 2, ruleId: 'css-transition-all', message: 'med-1', hint: 'h2' },
      { severity: 'high', file: 'b.css\x1b[31m\nfake', line: 3, ruleId: 'css-outline-none-no-focus-visible', message: 'hi-1', hint: 'h3' },
      { severity: 'high', file: 'c.html', line: 4, ruleId: 'html-viewport-disable-zoom', message: 'hi-2', hint: 'h4' },
      { severity: 'high', file: 'd.html', line: 5, ruleId: 'html-icon-button-no-label', message: 'hi-3', hint: 'h5' }
    ]
  }, { maxItems: 2 });

  const outLines = formatted.split('\n');
  assert.equal(outLines.length, 4, '3 条高危免截断保底 + 1 条省略说明');
  assert.ok(outLines[0].includes('[high]') && outLines[1].includes('[high]') && outLines[2].includes('[high]'));
  assert.equal(outLines[0].includes('\x1b'), false, '文件名中的 ANSI 与换行必须被清洗');
  assert.match(outLines[3], /其余 2 条静态扫描线索已省略（共 5 条，已免截断保底全部 3 条高危）/);

  // 盲审回归：全量均为 high 且超出 maxItems 时全量保底不输出多余省略行；(0,1) 小数 maxItems 回退默认 8
  const allHighOut = formatUiAuditFindings({
    findings: [
      { severity: 'high', file: 'a.css', line: 1, ruleId: 'r1', message: 'm1', hint: '' },
      { severity: 'high', file: 'b.css', line: 2, ruleId: 'r2', message: 'm2', hint: '' },
      { severity: 'high', file: 'c.css', line: 3, ruleId: 'r3', message: 'm3', hint: '' }
    ]
  }, { maxItems: 1 });
  assert.equal(allHighOut.split('\n').length, 3);
  assert.equal(allHighOut.includes('已省略'), false);

  const fracUiOut = formatUiAuditFindings({
    findings: [{ severity: 'medium', file: 'm.css', line: 1, ruleId: 'r1', message: 'm1', hint: '' }]
  }, { maxItems: 0.5 });
  assert.match(fracUiOut, /\[medium\] m\.css:1/);

  // 2) ui-audit-cli 默认 Fail-Open 退出 0，加 --strict-exit 返回分层码 0 / 2 / 3，--text 末尾带 tg-done
  const ws = makeTempDir('tg-ui-strict-');
  mkdirSync(join(ws, 'src', 'ui'), { recursive: true });
  writeFileSync(join(ws, 'src', 'ui', 'bad.css'), '.x { outline: none; }\n', 'utf8');
  writeFileSync(join(ws, 'src', 'ui', 'ok.css'), '.x { color: var(--fg); }\n', 'utf8');

  const rWarnDefault = await captureStdout(() => runUiAuditCli(['--workspace', ws, '--files', 'src/ui/bad.css', '--text']));
  assert.equal(rWarnDefault.code, 0, '未开 --strict-exit 时保持默认 Fail-Open 退出 0');
  assert.match(rWarnDefault.stdout, /tg-done cli=ui-audit ok=true exit=3 outcome=warnings files=1 total=1 high=1 medium=0 low=0/);

  const rWarnStrict = await captureStdout(() => runUiAuditCli(['--workspace', ws, '--files', 'src/ui/bad.css', '--strict-exit']));
  assert.equal(rWarnStrict.code, CLI_EXIT_CODES.OK_WITH_WARNINGS);
  const warnJson = JSON.parse(rWarnStrict.stdout);
  assert.equal(warnJson.exitCode, 3);
  assert.equal(warnJson.outcome, 'warnings');

  const rOkStrict = await captureStdout(() => runUiAuditCli(['--workspace', ws, '--files', 'src/ui/ok.css', '--strict-exit', '--text']));
  assert.equal(rOkStrict.code, CLI_EXIT_CODES.OK);
  assert.match(rOkStrict.stdout, /tg-done cli=ui-audit ok=true exit=0 outcome=ok files=1 total=0 high=0 medium=0 low=0/);

  const rUsageStrict = await captureStdout(() => runUiAuditCli(['--bad-flag', '--strict-exit']));
  assert.equal(rUsageStrict.code, CLI_EXIT_CODES.USAGE);

  // 盲审回归 #6：--strict-exit 后接 --strict-exit=false 必须正确覆盖回 Fail-Open 0
  const rOverrideFalse = await captureStdout(() => runUiAuditCli(['--strict-exit', '--strict-exit=false', '--bad-flag']));
  assert.equal(rOverrideFalse.code, CLI_EXIT_CODES.OK);
});

test('blueprint-cli & relay-cli: 分层退出码 0/1/2/3/4、内联 --json+--text 组合与防刷屏 tg-done 契约', async () => {
  const root = makeTempDir('tg-cli-exit-');
  const ws = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(ws, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // 初始化真实临时 Git 仓库，测试 blueprint check-scope 与 relay DIRTY_WORKTREE
  execFileSync('git', ['-C', ws, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
  writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['-C', ws, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'commit', '-m', 'init'], { stdio: 'ignore' });

  // 1) blueprint-cli 未知子命令与缺参 -> exit 2 (USAGE)
  const bpUnknown = await captureStdout(() => runBlueprintCli(['nosuchcmd', '--workspace', ws, '--text']));
  assert.equal(bpUnknown.code, CLI_EXIT_CODES.USAGE);
  assert.match(bpUnknown.stdout, /tg-done cli=blueprint cmd=nosuchcmd ok=false exit=2 outcome=usage/);

  const bpNoInput = await captureStdout(() => runBlueprintCli(['init', '--workspace', ws, '--data-dir', dataDir]));
  assert.equal(bpNoInput.code, CLI_EXIT_CODES.USAGE);
  assert.equal(JSON.parse(bpNoInput.stdout).exitCode, 2);

  // 2) blueprint-cli init 含环境缺口 -> exit 4 (NEEDS_DECISION)，同时验证内联 --json + --text 共存不互吞
  const gapBp = {
    kind: 'engineering',
    projectTitle: '分层退出码验证',
    goal: '验证 0/1/2/3/4 退出码',
    envCheck: { checked: true, available: ['node'], gaps: ['缺少本地 Redis'], degradationPlan: '降级验证' },
    phases: [
      {
        id: 'P1',
        title: '一期',
        stages: {
          build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'w1', writeScopes: ['src/allowed/'], verifyCmd: 'npm test' }] }] },
          review: { invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
          land: { regressionCmd: 'npm test' }
        }
      }
    ]
  };
  const appDataDir = join(root, 'ag');
  mkdirSync(appDataDir);
  const identity = ['--conversation','cli-root','--app-data-dir',appDataDir];
  const bpNeedConfirm = await captureStdout(() => runBlueprintCli([
    'init',
    '--workspace', ws,
    '--data-dir', dataDir,
    ...identity, '--json', JSON.stringify(gapBp),
    '--text'
  ]));
  assert.equal(bpNeedConfirm.code, CLI_EXIT_CODES.NEEDS_DECISION);
  assert.match(bpNeedConfirm.stdout, /\[需人工拍板 · 禁止盲目重试\]/);
  assert.match(bpNeedConfirm.stdout, /tg-done cli=blueprint cmd=init ok=true exit=4 outcome=needs_decision status=needs_confirmation/);

  // 未批准前直接 advance -> exit 4 (NEEDS_DECISION)
  const bpUnapprovedAdv = await captureStdout(() => runBlueprintCli([
    'advance', ...identity, '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'build', '--status', 'completed'
  ]));
  assert.equal(bpUnapprovedAdv.code, CLI_EXIT_CODES.NEEDS_DECISION);
  assert.equal(JSON.parse(bpUnapprovedAdv.stdout).code, 'BLUEPRINT_NOT_EXECUTABLE');

  // 批准后推进非法阶段名 -> exit 2 (USAGE)
  const bpApprove = await captureStdout(() => runBlueprintCli(['approve', ...identity, '--workspace', ws, '--data-dir', dataDir]));
  assert.equal(bpApprove.code, CLI_EXIT_CODES.OK);
  const bpBadStage = await captureStdout(() => runBlueprintCli([
    'advance', ...identity, '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'bogus'
  ]));
  assert.equal(bpBadStage.code, CLI_EXIT_CODES.USAGE);

  // 写入片外文件后运行 check-scope -> exit 3 (OK_WITH_WARNINGS)
  mkdirSync(join(ws, 'src', 'outside'), { recursive: true });
  writeFileSync(join(ws, 'src', 'outside', 'leak.mjs'), 'export const x = 1;\n', 'utf8');
  const bpOutScope = await captureStdout(() => runBlueprintCli([
    'check-scope', '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--text'
  ]));
  assert.equal(bpOutScope.code, CLI_EXIT_CODES.OK_WITH_WARNINGS);
  assert.match(bpOutScope.stdout, /\[越界告警 · 免截断 共 1 个片外文件\]/);
  assert.match(bpOutScope.stdout, /tg-done cli=blueprint cmd=check-scope ok=true exit=3 outcome=out_of_scope inScope=0 outOfScope=1/);

  // 3) relay-cli 未知子命令 -> exit 2；DIRTY_WORKTREE 前置安全门 -> exit 4 (NEEDS_DECISION)
  const relayUnknown = await captureStdout(() => runRelayCli(['badcmd', '--text']));
  assert.equal(relayUnknown.code, CLI_EXIT_CODES.USAGE);
  assert.match(relayUnknown.stdout, /tg-done cli=relay cmd=badcmd ok=false exit=2 outcome=usage/);

  // 普通接力使用独立工作区，不能反向接管绑定的实施工程。
  const ordinary = join(root,'ordinary');
  mkdirSync(ordinary);
  execFileSync('git',['-C',ordinary,'init','-q','-b','main']);
  execFileSync('git',['-C',ordinary,'-c','user.email=test@example.com','-c','user.name=Tester','commit','--allow-empty','-qm','init']);
  writeFileSync(join(ordinary,'dirty.js'),'const dirty = 1;');
  initRelayState({
    workspaceRoot: ordinary,
    projectTitle: '接力退出码验证',
    stages: ['P1:一', 'P2:二'],
    conversationId: 'c-relay-exit',
    dataDir
  });
  const relayDirty = await captureStdout(() => runRelayCli([
    'handoff', '--workspace', ordinary, '--conversation', 'c-relay-exit', '--data-dir', dataDir, '--text'
  ]));
  assert.equal(relayDirty.code, CLI_EXIT_CODES.NEEDS_DECISION);
  assert.match(relayDirty.stdout, /\[安全门拦截 · 禁止盲目重试\] DIRTY_WORKTREE/);
  assert.match(relayDirty.stdout, /tg-done cli=relay cmd=handoff ok=false exit=4 outcome=needs_decision code=DIRTY_WORKTREE/);

  // 4) 盲审回归 #2/#4/#5：--help/-h、--clean-zero=0、--json=true --text、缺值/空值严格报退出码 2
  for (const helpArgs of [['--help'], ['-h'], ['init', '-h']]) {
    const bpHelp = await captureStdout(() => runBlueprintCli(helpArgs));
    assert.equal(bpHelp.code, CLI_EXIT_CODES.OK, `blueprint-cli ${helpArgs.join(' ')} 必须返回 0`);
    assert.match(bpHelp.stdout, /用法：/);
  }
  for (const helpArgs of [['--help'], ['-h'], ['status', '-h']]) {
    const rlHelp = await captureStdout(() => runRelayCli(helpArgs));
    assert.equal(rlHelp.code, CLI_EXIT_CODES.OK, `relay-cli ${helpArgs.join(' ')} 必须返回 0`);
    assert.match(rlHelp.stdout, /用法：/);
  }

  // --json=true --text 必须遵循显式 JSON 开关输出合法 JSON
  const bpJsonForce = await captureStdout(() => runBlueprintCli([
    'status', '--workspace', ws, '--data-dir', dataDir, '--json=true', '--text'
  ]));
  assert.equal(bpJsonForce.code, CLI_EXIT_CODES.OK);
  assert.equal(JSON.parse(bpJsonForce.stdout).command, 'status');

  // --clean-zero=0 必须严格落盘 cleanZero: false（不得反转为 true）
  rmSync(join(ws,'src','outside'),{recursive:true});
  // 沿用 CLI 批准后的实时时钟，不把快速环境中的写入回执倒签到基线冻结前。
  const proof = createBlueprintProof({ workspaceRoot: ws, conversationId: 'cli-root', dataDir, appDataDir });
  proof.accept('S1');
  const bpCleanZeroFalse = await captureStdout(() => runBlueprintCli([
    'advance', ...identity, '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'review', '--status', 'in_progress', '--rounds', '2', '--clean-zero=0'
  ]));
  assert.equal(bpCleanZeroFalse.code, CLI_EXIT_CODES.OK);
  assert.equal(JSON.parse(bpCleanZeroFalse.stdout).phase.stages.review.cleanZero, false);

  // --rounds 缺值 / 空值 / 非法数字 -> 退出码 2 (USAGE)
  for (const badRoundsArgs of [
    ['advance', '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'review', '--rounds', '--text'],
    ['advance', '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'review', '--rounds='],
    ['advance', '--workspace', ws, '--data-dir', dataDir, '--phase', 'P1', '--stage', 'review', '--rounds', '-1']
  ]) {
    const rBad = await captureStdout(() => runBlueprintCli(badRoundsArgs));
    assert.equal(rBad.code, CLI_EXIT_CODES.USAGE, `非法 --rounds 必须退出码 2：${badRoundsArgs.join(' ')}`);
  }

  // relay-cli --state= 空值与 --stage 缺值 -> 退出码 2 (USAGE)
  const relayEmptyState = await captureStdout(() => runRelayCli(['status', '--workspace', ws, '--state=']));
  assert.equal(relayEmptyState.code, CLI_EXIT_CODES.USAGE);
  const relayMissingStage = await captureStdout(() => runRelayCli(['complete-stage', '--workspace', ws, '--stage', '--text']));
  assert.equal(relayMissingStage.code, CLI_EXIT_CODES.USAGE);

  // 5) 真实子进程实跑源码 CLI 验证实际 process.exitCode 透传
  const sub = spawnSync(
    process.execPath,
    [resolve(process.cwd(), 'src/cli/blueprint-cli.mjs'), 'nosuchcmd', '--text'],
    { encoding: 'utf8' }
  );
  assert.equal(sub.status, 2);
  assert.match(sub.stdout, /tg-done cli=blueprint cmd=nosuchcmd ok=false exit=2 outcome=usage/);
});
