import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { cloneDefaults, loadSettings, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import {
  analyzeCurrentTurnVerification,
  classifyShellCommand,
  isScratchOrTempPath,
  isSubstantiveCodePath
} from '../src/modules/quota-guard/live-verification-guard.mjs';

function createStopTestEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-live-verify-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'app_data');
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');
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
  sumDb.close();

  function addChild(childId, agentName, parentId, killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', lastModified = '2026-12-04 12:00:00') {
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
      childId, agentName, parentId, killed, status, lastModified
    );
    db.close();
  }

  function writeTranscript(conversationId, entries) {
    const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    const lines = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(filePath, lines, 'utf8');
    return filePath;
  }

  function setQuota({ fiveHourPct = 80, weeklyPct = 85, now = Date.now() }) {
    const items = [
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 60_000,
        resetTimeMs: now + 3600_000,
        checkpoints: [{ atMs: now - 60_000, fraction: fiveHourPct / 100 }]
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 60_000,
        resetTimeMs: now + 86400_000,
        checkpoints: [{ atMs: now - 60_000, fraction: weeklyPct / 100 }]
      }
    ];
    writeFileSync(quotaSamplesPath, JSON.stringify(items), 'utf8');
  }

  return {
    dataDir,
    appDataDir,
    quotaSamplesPath,
    addChild,
    writeTranscript,
    setQuota,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/** 模拟 Antigravity transcript.jsonl 中双层 JSON 字符串化 args 的真实格式 */
function encodedArgs(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = JSON.stringify(v);
  }
  return out;
}

function commandSuccess(step_index) {
  return { step_index, type: 'GENERIC', content: 'Command exited with code 0' };
}

test('isSubstantiveCodePath: 精准区分业务源码/工程配置与文档/测试/临时产物', () => {
  // 应计入实质性改动
  assert.equal(isSubstantiveCodePath('d:\\proj\\src\\core\\engine.mjs'), true);
  assert.equal(isSubstantiveCodePath('"d:\\\\proj\\\\src\\\\ui\\\\app.ts"'), true);
  assert.equal(isSubstantiveCodePath('src/components/Table.tsx'), true);
  assert.equal(isSubstantiveCodePath('src/ui/index.html'), true);
  assert.equal(isSubstantiveCodePath('src/ui/styles.css'), true);
  assert.equal(isSubstantiveCodePath('backend/Services/OrderService.cs'), true);
  assert.equal(isSubstantiveCodePath('scripts/sync.py'), true);
  assert.equal(isSubstantiveCodePath('hooks.json'), true);
  assert.equal(isSubstantiveCodePath('package.json'), true);
  assert.equal(isSubstantiveCodePath('Dockerfile'), true);

  // 应排除（文档、图片、锁文件、测试文件、Artifact/Temp 目录）
  assert.equal(isSubstantiveCodePath('README.md'), false);
  assert.equal(isSubstantiveCodePath('CHANGELOG.md'), false);
  assert.equal(isSubstantiveCodePath('skills/relay/SKILL.md'), false);
  assert.equal(isSubstantiveCodePath('docs/design.md'), false);
  assert.equal(isSubstantiveCodePath('package-lock.json'), false);
  assert.equal(isSubstantiveCodePath('pnpm-lock.yaml'), false);
  assert.equal(isSubstantiveCodePath('assets/logo.svg'), false);
  assert.equal(isSubstantiveCodePath('test/live-verification-guard.test.mjs'), false);
  assert.equal(isSubstantiveCodePath('src/utils/calc.spec.ts'), false);
  assert.equal(isSubstantiveCodePath('backend/tests/test_order.py'), false);
  assert.equal(isSubstantiveCodePath('C:\\Users\\demo\\.gemini\\antigravity\\brain\\abc\\scratch\\probe.mjs'), false);
  assert.equal(isSubstantiveCodePath('C:\\Users\\demo\\AppData\\Local\\Temp\\verify.mjs'), false);
  assert.equal(isSubstantiveCodePath('.tiangong/execution-board.md'), false);
  assert.equal(isSubstantiveCodePath('.tiangong/relay-state.json'), false);
});

test('classifyShellCommand: 准确区分日常非验证、纯构建/单测与真实入口实机运行', () => {
  // 日常命令 -> ignored（即使文件名含 e2e / integration / live 也绝不误判为实机验证）
  assert.equal(classifyShellCommand('git status --short'), 'ignored');
  assert.equal(classifyShellCommand('git diff test/e2e.test.mjs'), 'ignored');
  assert.equal(classifyShellCommand('rg integration src/'), 'ignored');
  assert.equal(classifyShellCommand('npm ci && node -v'), 'ignored');
  assert.equal(classifyShellCommand('dotnet restore'), 'ignored');

  // 纯构建 / Lint / 类型检查 / 单元测试 -> build_or_unit
  assert.equal(classifyShellCommand('npm run build'), 'build_or_unit');
  assert.equal(classifyShellCommand('npm run build && npm test'), 'build_or_unit');
  assert.equal(classifyShellCommand('node --test test/live-verification-guard.test.mjs'), 'build_or_unit');
  assert.equal(classifyShellCommand('node scripts/build.mjs'), 'build_or_unit');
  assert.equal(classifyShellCommand('npx tsc --noEmit && npx eslint src/'), 'build_or_unit');
  assert.equal(classifyShellCommand('npx vitest run'), 'build_or_unit');
  assert.equal(classifyShellCommand('dotnet build && dotnet test'), 'build_or_unit');
  assert.equal(classifyShellCommand('pytest tests/unit/test_calc.py'), 'build_or_unit');
  assert.equal(classifyShellCommand('cargo clippy && cargo test'), 'build_or_unit');
  assert.equal(classifyShellCommand('cmd /c "npm test"'), 'build_or_unit');
  assert.equal(classifyShellCommand('pwsh -NoProfile -Command "npm run build"'), 'build_or_unit');

  // 真实入口运行 / 接口实测 / E2E / 冒烟 -> live
  assert.equal(classifyShellCommand('node dist/hook-dispatch.mjs Stop'), 'live');
  assert.equal(classifyShellCommand('echo "{}" | node dist/hook-dispatch.mjs Stop'), 'live');
  assert.equal(classifyShellCommand('node -e "import(\'./dist/hook-dispatch.mjs\').then(console.log)"'), 'live');
  assert.equal(classifyShellCommand('curl -s http://127.0.0.1:8080/health'), 'live');
  assert.equal(classifyShellCommand('Invoke-RestMethod http://127.0.0.1:5000/api/ping'), 'live');
  assert.equal(classifyShellCommand('dotnet run --project src/App'), 'live');
  assert.equal(classifyShellCommand('python src/main.py --sample data/real.json'), 'live');
  assert.equal(classifyShellCommand('npx playwright test'), 'live');
  assert.equal(classifyShellCommand('npm run test:e2e'), 'live');
  assert.equal(classifyShellCommand('npm run build && npm test && node dist/cli.mjs --smoke'), 'live');
});

test('analyzeCurrentTurnVerification: 兼容真实双层 JSON 参数、多轮边界、改后重验与 MCP/Browser 工具', () => {
  // 1. 旧轮改过源码，但本轮为纯问答 -> 不触发
  const qaOnly = analyzeCurrentTurnVerification([
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '帮我改引擎代码'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\engine.mjs' }) }]
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      content: '解释下这段逻辑'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: encodedArgs({ Path: 'd:\\proj\\src\\engine.mjs' }) }]
    }
  ]);
  assert.equal(qaOnly.hasSubstantiveWrite, false);

  // 2. 先实机跑通，后又二次改源码且只跑了单测 -> 旧实机记录作废，应判定为仅跑构建/单测
  const staleLive = analyzeCurrentTurnVerification([
    { step_index: 10, type: 'USER_INPUT', content: '重构路由并验证' },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            edits: [{ path: 'src/router.mjs', hunks: [] }]
          })
        }
      ]
    },
    {
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'run_command', args: encodedArgs({ CommandLine: 'node dist/server.mjs --probe' }) }
      ]
    },
    commandSuccess(13),
    {
      step_index: 14,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\router.mjs' }) }
      ]
    },
    {
      step_index: 15,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_run_checks',
          args: encodedArgs({
            commands: [{ command: 'npm run build' }, { command: 'npm test' }]
          })
        }
      ]
    },
    commandSuccess(16)
  ]);
  assert.equal(staleLive.hasSubstantiveWrite, true);
  assert.equal(staleLive.hasBuildOrUnitAfterWrite, true);
  assert.equal(staleLive.hasLiveAfterWrite, false);
  assert.deepEqual(staleLive.substantiveFiles, ['router.mjs']);

  // 3. apply_edits 带 dryRun: true 不算写入；非 dryRun 且自带真实 verify 算实机通过
  const dryRunOnly = analyzeCurrentTurnVerification([
    { step_index: 20, type: 'USER_INPUT', content: '预演修改' },
    {
      step_index: 21,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            dryRun: true,
            edits: [{ path: 'src/app.mjs', hunks: [] }]
          })
        }
      ]
    }
  ]);
  assert.equal(dryRunOnly.hasSubstantiveWrite, false);

  // 4. 即使服务启动、浏览器派工成功，也没有实际观测结果
  const viaDevServer = analyzeCurrentTurnVerification([
    { step_index: 30, type: 'USER_INPUT', content: '改接口并验证' },
    {
      step_index: 31,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'write_file', args: encodedArgs({ Path: 'd:\\proj\\src\\api.mjs' }) }]
    },
    {
      step_index: 32,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: encodedArgs({
            ServerName: 'tiangong_tiangong',
            ToolName: 'dev_server_start',
            Arguments: { id: 'web' }
          })
        }
      ]
    },
    { step_index: 33, type: 'GENERIC', status: 'COMPLETED', content: 'Server ready at http://localhost:8888' }
  ]);
  assert.equal(viaDevServer.hasSubstantiveWrite, true);
  assert.equal(viaDevServer.hasLiveAfterWrite, false);

  const viaBrowser = analyzeCurrentTurnVerification([
    { step_index: 40, type: 'USER_INPUT', content: '改页面样式' },
    {
      step_index: 41,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\ui\\styles.css' }) }]
    },
    {
      step_index: 42,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: encodedArgs({ TypeName: 'browser', Role: 'UI Verifier', Prompt: '检查页面' })
        }
      ]
    },
    { step_index: 43, type: 'GENERIC', status: 'COMPLETED', content: 'Browser subagent created' }
  ]);
  assert.equal(viaBrowser.hasSubstantiveWrite, true);
  assert.equal(viaBrowser.hasLiveAfterWrite, false);

  // 5. 回归：compact 版 transcript.jsonl 截断超长 edits 与 CommandLine 时仍能通过 GENERIC 摘要与前缀解包精准识别
  const truncatedCompact = analyzeCurrentTurnVerification([
    { step_index: 50, type: 'USER_INPUT', content: '批量重构核心模块' },
    {
      step_index: 51,
      type: 'PLANNER_RESPONSE',
      truncated_fields: ['tool_calls'],
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: '"d:\\\\proj"',
            edits: '[{"hunks":[{"replacement":"very long code...\n<truncated 12000 bytes>'
          }
        }
      ]
    },
    {
      step_index: 52,
      type: 'GENERIC',
      content: 'Applied edits to 2 file(s):\n- src/core/engine.mjs: updated (2 matches), lines +10\n- README.md: updated (1 match), lines +2'
    },
    {
      step_index: 53,
      type: 'PLANNER_RESPONSE',
      truncated_fields: ['tool_calls'],
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"npm run build && npm test -- --test-name-pattern=\\"...\\"\n<truncated 1500 bytes>'
          }
        }
      ]
    },
    commandSuccess(54)
  ]);
  assert.equal(truncatedCompact.hasSubstantiveWrite, true);
  assert.deepEqual(truncatedCompact.substantiveFiles, ['engine.mjs']);
  assert.equal(truncatedCompact.hasBuildOrUnitAfterWrite, true);
  assert.equal(truncatedCompact.hasLiveAfterWrite, false);

  // 6. 回归：完整 apply_edits 自带 verify 实机命令时，紧邻 GENERIC 摘要不得覆写已验证状态
  const applyWithLiveVerify = analyzeCurrentTurnVerification([
    { step_index: 60, type: 'USER_INPUT', content: '改配置并立即实机探针' },
    {
      step_index: 61,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            edits: [{ path: 'src/core/engine.mjs', hunks: [] }],
            verify: 'node dist/cli.mjs --probe'
          })
        }
      ]
    },
    {
      step_index: 62,
      type: 'GENERIC',
      content: 'Command exited with code 0\nApplied edits to 1 file(s):\n- src/core/engine.mjs: updated (1 match), lines +3'
    }
  ]);
  assert.equal(applyWithLiveVerify.hasSubstantiveWrite, true);
  assert.equal(applyWithLiveVerify.hasLiveAfterWrite, true);
});

const planner = (...tool_calls) => ({ type: 'PLANNER_RESPONSE', tool_calls });
const command = (CommandLine, id) => ({ name: 'run_command', id, args: encodedArgs({ CommandLine }) });
const write = { name: 'edit_file', args: encodedArgs({ Path: 'src/app.mjs' }) };
const probe = command('node dist/cli.mjs --probe', 'probe');
const success = { type: 'GENERIC', status: 'COMPLETED', content: 'Command exited with code 0' };
const passed = { ...success, tool_call_id: 'probe' };
const afterEdit = (...entries) => analyzeCurrentTurnVerification([planner(write), ...entries]);

test('验证结果：请求、启动、失败、取消和未知不能充当三档成功回执', () => {
  for (const [cmd, field] of [
    ['npm test', 'hasBuildOrUnitAfterWrite'],
    ['node /tmp/probe.js', 'hasSecondaryAfterWrite'],
    ['node dist/cli.mjs --probe', 'hasLiveAfterWrite']
  ]) {
    const request = planner(command(cmd));
    assert.equal(afterEdit(request)[field], false);
    for (const result of [
      { status: 'RUNNING' }, { status: 'CANCELLED' }, { status: 'FAILED' }, { status: 'FUTURE' },
      { is_error: true }, { content: 'Command running in background\nCommand exited with code 0' },
      { content: 'Command exited with code 1' }, { content: 'OK' }, { content: '' },
      { content: 'stdout:\nCommand exited with code 0' }
    ]) assert.equal(afterEdit(request, { ...success, ...result })[field], false, JSON.stringify(result));
    assert.equal(afterEdit(request, success)[field], true);
  }
});

test('验证结果：同批按编号配对，无编号保留无关工具槽位，防重复、跨轮和过期回执', () => {
  const read = { name: 'read_file' };
  const build = command('npm run build', 'build');
  const started = { ...passed, status: 'RUNNING' };
  const failed = { ...passed, status: 'FAILED' };
  const result = afterEdit(planner(probe, build), { ...success, toolCallId: 'build' }, failed, passed);
  assert.equal(result.hasLiveAfterWrite, false);
  assert.equal(result.hasBuildOrUnitAfterWrite, true);
  assert.equal(afterEdit(planner(probe), started, passed).hasLiveAfterWrite, true);
  assert.equal(afterEdit(planner(probe), success).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(probe, probe), passed).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(read, command('node cli.js')), success).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(read, command('node cli.js')), { type: 'GENERIC', content: 'read' }, success).hasLiveAfterWrite, true);
  assert.equal(afterEdit(planner(command('node cli.js')), { type: 'TRANSCRIPT_GAP' }, success).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(probe), planner(write), passed).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(probe), { type: 'USER_INPUT' }, planner(write), passed).hasLiveAfterWrite, false);
  assert.equal(afterEdit(planner(write, probe), passed).hasLiveAfterWrite, false);
  assert.equal(afterEdit({ ...planner(probe), created_at: 20 }, { ...passed, created_at: 10 }).hasLiveAfterWrite, false);
  const swarm = { swarmWriteSummary: { hasSubstantiveWrite: true, lastWriteTsMs: 20 } };
  assert.equal(analyzeCurrentTurnVerification([
    { ...planner(probe), created_at: 10 }, { ...passed, created_at: 30 }
  ], swarm).hasLiveAfterWrite, false);
});

test('验证结果：启动服务、仅编辑成功、批量跨档单回执都不等于实测', () => {
  for (const cmd of ['npm run dev', 'npm start', 'docker compose up -d', 'Start-Process app.exe', 'node server.js', 'npx vite']) {
    assert.equal(afterEdit(planner(command(cmd)), success).hasLiveAfterWrite, false, cmd);
  }
  const http = planner(command('curl -i http://localhost:8000/health'));
  assert.equal(afterEdit(http, { ...success, content: 'Command exited with code 0\nHTTP/1.1 500 Internal Server Error' }).hasLiveAfterWrite, false);
  assert.equal(afterEdit(http, { ...success, content: 'Command exited with code 0\nHTTP/1.1 200 OK' }).hasLiveAfterWrite, true);
  const edit = { name: 'fast_apply_edits', args: { edits: [{ path: 'src/a.js' }], verify: 'node cli.js --probe' } };
  assert.equal(afterEdit(planner(edit), { type: 'GENERIC', content: 'Applied edits to 1 file(s)' }).hasLiveAfterWrite, false);
  const checks = { name: 'fast_run_checks', args: { commands: ['npm test', 'node cli.js --probe'] } };
  assert.equal(afterEdit(planner(checks), success).hasLiveAfterWrite, false);
});

test('脱敏重放：验收与 git status 同批，必须有逐项成功证据', () => {
  const commands = [{ name: 'preview', command: 'python scripts/verify_preview.py' }, { name: 'status', command: 'git status --short' }];
  const batch = { name: 'mcp_agy-fast_fast_run_checks', args: encodedArgs({ commands }) };
  const text = `Checks: 2/2 passed (wall: 1453ms)\n\n## [PASS] preview (1398ms)\n$ ${commands[0].command}\n[OK] 11/11 HTTP 200\n\n## [PASS] status (75ms)\n$ git status --short`;
  const ok = { type: 'GENERIC', status: 'DONE', content: text };
  const run = result => afterEdit(planner(batch), result).hasLiveAfterWrite;
  for (const result of [{ ...ok, status: 'FAILED' }, { ...ok, truncated_fields: ['content'] }, ...[
    text.replace('[PASS] preview', '[FAIL] preview'), text.replace('[PASS] preview', '[SKIP] preview'),
    text.replace('2/2', '1/2'), text.replace('preview (', 'status ('), text.replace('python', 'echo'),
    text.replace('[OK]', 'HTTP/1.1 500'), 'Command exited with code 0', '## [PASS] preview (1398ms)'
  ].map(content => ({ ...ok, content }))]) assert.equal(run(result), false, result.content);
  assert.equal(run(ok), true);
  const wrapped = { name: 'call_mcp_tool', args: encodedArgs({ ServerName: 'agy-fast', ToolName: 'run_checks', Arguments: { commands } }) };
  assert.equal(afterEdit(planner(wrapped), ok).hasLiveAfterWrite, true);
  const results = commands.map(({ name }) => ({ name, ok: true, exitCode: 0 }));
  const structured = rows => run({ ...ok, content: 'OK', structuredContent: { results: rows } });
  assert.equal(structured(results), true);
  for (const error of [{ timedOut: true }, { skipped: true }, { exitCode: 1 }, { ok: false }, { command: 'echo other' }]) {
    assert.equal(structured([{ ...results[0], ...error }, results[1]]), false);
  }
});

test('脱敏重放：复用浏览器须有同一目标、同一成员、改后观测、宿主事实与完成回报', t => {
  const env = createStopTestEnv();
  t.after(env.cleanup);
  const origin = 'http://127.0.0.1:9020';
  const time = s => `2026-12-10T01:00:0${s}Z`;
  for (const mode of ['无回报', '非宿主', '无截图', '旧观测', '错误站点', '访问被拒', '运行失败', '非浏览器', '不同成员', '再次改动', '通过']) {
    const id = 'parent-' + mode;
    const child = 'browser-1';
    const dir = join(env.appDataDir, 'brain', id);
    const sub = join(dir, '.system_generated', 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, child + '.json'), JSON.stringify({ conversationId: child,
      subagentDescriptor: { typeName: mode === '非浏览器' ? 'research' : 'browser' } }));
    const shot = join(dir, 'browser_evidence', child, 'final_step_59.png');
    mkdirSync(join(dir, 'browser_evidence', child), { recursive: true });
    if (mode !== '无截图') writeFileSync(shot, Buffer.from('89504e470d0a1a0a', 'hex'));
    const record = { ok: mode !== '运行失败', has_screenshot: true, value: { url: origin + '/orders' } };
    const logs = join(env.appDataDir, 'brain', child, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript_full.jsonl'), [
      { ...planner({ name: 'webview_browser' }), created_at: time(mode === '旧观测' ? 0 : 4) },
      { type: 'GENERIC', status: 'DONE', step_index: 59, created_at: time(5), content: `[Browser Step 59]\n${JSON.stringify(record)}\n\n[WEBVIEW_BROWSER_HUD]` }
    ].map(x => JSON.stringify(x)).join('\n'));
    const message = (sender, content) => ({ type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: time(6),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${time(6)} sender=${sender} priority=MESSAGE_PRIORITY_LOW content=${content}\n</SYSTEM_MESSAGE>` });
    const facts = `[BROWSER_HOST_FACTS subagent=${child}] Host-observed facts.\nvisited_origins: ${mode === '错误站点' ? 'https://example.org' : origin}\nblocked_origins: ${mode === '访问被拒' ? origin : 'none'}\nlatest_screenshot: ${shot}`;
    env.writeTranscript(id, [
      { ...planner(write), step_index: 1, created_at: time(1) },
      { ...planner({ name: 'send_message', args: encodedArgs({ Recipient: child, Message: `复测 ${origin}/orders` }) }), created_at: time(2) },
      { type: 'GENERIC', status: 'DONE', content: `Message sent to "${child}".`, created_at: time(3) },
      message(mode === '非宿主' ? child : 'system', facts),
      ...(mode === '无回报' ? [] : [message(mode === '不同成员' ? 'other' : child, 'COMPLETED / TASK_COMPLETED\n已复测')]),
      ...(mode === '再次改动' ? [{ ...planner(write), step_index: 7, created_at: time(7) }] : [])
    ]);
    const result = dispatchHookEvent('Stop', { conversationId: id, terminationReason: 'NO_TOOL_CALL', lastUserInput: '#skip-review' }, env);
    assert.equal(result.decision, mode === '通过' ? undefined : 'continue', mode);
  }
});

test('验证结果：真实页面操作须有观测内容，不能只看服务名或成功标记', () => {
  const snapshot = { type: 'GENERIC', status: 'COMPLETED', content: '### Page\n- Page URL: http://localhost:5173\n### Snapshot\n- button "登录" [ref=e1]' };
  const mcp = ToolName => ({ name: 'call_mcp_tool', args: encodedArgs({ ServerName: 'playwright', ToolName }) });
  for (const tool of [mcp('browser_snapshot'), { name: 'mcp__playwright__browser_snapshot' }, { name: 'webview_browser' }]) {
    assert.equal(afterEdit(planner(tool), snapshot).hasLiveAfterWrite, true);
    assert.equal(afterEdit(planner(tool), { ...snapshot, content: 'OK' }).hasLiveAfterWrite, false);
    assert.equal(afterEdit(planner(tool), { ...snapshot, status: 'FAILED' }).hasLiveAfterWrite, false);
    assert.equal(afterEdit(planner(tool), { ...snapshot, status: 'CANCELLED' }).hasLiveAfterWrite, false);
  }
  for (const tool of [mcp('browser_install'), mcp('read_file'), { name: 'browser_subagent' },
    { name: 'dev_server_start' }, { name: 'dev_server_logs' }, { name: 'send_message' }]) {
    assert.equal(afterEdit(planner(tool), snapshot).hasLiveAfterWrite, false);
  }
});

test('Stop 实机验证门禁回归：自动联动同目录 transcript_full.jsonl 补全截断的 tool_calls', () => {
  const env = createStopTestEnv();
  const now = 1_796_210_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 85, now });
    const convId = 'c-live-hydrate-full';
    const compactPath = env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '大改并测试' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        truncated_fields: ['tool_calls'],
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: '"d:\\\\proj"',
              edits: '[{"hunks":[{"replacement":"truncated...\n<truncated 9999 bytes>'
            }
          }
        ]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'npm test' }) }]
      },
      commandSuccess(3)
    ]);
    // 同目录写入原生结构化 transcript_full.jsonl（args.edits 直接为对象数组）
    const fullPath = join(compactPath, '..', 'transcript_full.jsonl');
    writeFileSync(fullPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '大改并测试' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: 'd:\\proj',
              edits: [{ path: 'src/core/dispatcher.mjs', hunks: [] }]
            }
          }
        ]
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      })
    ].join('\n') + '\n', 'utf8');

    const res = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: compactPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '大改并测试'
    }, { ...env, now });

    assert.equal(res.decision, 'continue');
    assert.match(res.reason, /dispatcher\.mjs/);
    assert.match(res.reason, /仅见构建\/静态检查\/单元测试成功回执/);
  } finally {
    env.cleanup();
  }
});

test('PreInvocation 非默认覆写与 Stop 实机验证门禁集成：默认静默、覆写状态机、拦截去重与豁免', () => {
  const env = createStopTestEnv();
  const now = 1_796_200_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 85, now });

    // 1. 默认开启态（含 Stop 门禁）下，普通单会话 PreInvocation 完全静默（零开局注入）
    const startDefault = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-start-1',
      invocationNum: 0,
      lastUserInput: '帮我看下这个函数'
    }, { ...env, now });
    assert.deepEqual(startDefault, {});

    // 2. 面板关闭实机流程验证后，首轮 PreInvocation 注入 1 行覆写声明覆盖常驻规则第 7 节，后续同态去重静默
    const disabledSettings = cloneDefaults();
    disabledSettings.modules.quotaGuard.liveVerification.enabled = false;
    const startOff = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-start-2',
      invocationNum: 0,
      lastUserInput: '继续改代码'
    }, {
      ...env,
      settings: disabledSettings,
      now
    });
    assert.equal(startOff.injectSteps.length, 1);
    assert.match(startOff.injectSteps[0].systemMessage.systemMessage, /实机流程验证: 关闭/);
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-start-2',
        invocationNum: 0,
        lastUserInput: '下一轮'
      }, { ...env, settings: disabledSettings, now: now + 1000 }),
      {}
    );

    // 3. 仅关闭 Stop 兜底门禁时，注入仅规范引导覆写声明；若随后恢复默认开启态，补推 1 行恢复声明
    const guidanceOnlySettings = cloneDefaults();
    guidanceOnlySettings.modules.quotaGuard.liveVerification.stopGateEnabled = false;
    const startGuidance = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-start-2',
      invocationNum: 0,
      lastUserInput: '仅保留规范引导'
    }, { ...env, settings: guidanceOnlySettings, now: now + 2000 });
    assert.match(startGuidance.injectSteps[0].systemMessage.systemMessage, /仅规范引导/);

    const restored = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-start-2',
      invocationNum: 0,
      lastUserInput: '恢复默认开启'
    }, { ...env, settings: cloneDefaults(), now: now + 3000 });
    assert.match(restored.injectSteps[0].systemMessage.systemMessage, /已恢复开启/);
    assert.deepEqual(
      dispatchHookEvent('PreInvocation', {
        conversationId: 'c-start-2',
        invocationNum: 0,
        lastUserInput: '恢复后应静默'
      }, { ...env, settings: cloneDefaults(), now: now + 4000 }),
      {}
    );

    // 2. 改了核心逻辑后仅跑 npm run build && npm test -> Stop 拦截 1 次并记审计事件
    const convId = 'c-live-unit-only';
    const transcriptPath = env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '实现订单拆单算法' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'npm run build && npm test' }) }]
      },
      commandSuccess(3)
    ]);

    const firstStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '实现订单拆单算法'
    }, { ...env, now });

    assert.equal(firstStop.decision, 'continue');
    assert.match(firstStop.reason, /天工实机验证门禁/);
    assert.match(firstStop.reason, /splitter\.mjs/);
    assert.match(firstStop.reason, /仅见构建\/静态检查\/单元测试成功回执/);

    const events = readEvents({ dataDir: env.dataDir });
    assert.ok(events.some((e) => e.rule === 'stop_require_live_verification' && e.action === 'continue'));

    // 3. 三重防死循环：同一批改动再次 Stop 或 continuationActive=true 时直接放行
    const dupStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '实现订单拆单算法'
    }, { ...env, now });
    assert.deepEqual(dupStop, {}, '同一批代码改动不应重复拦截第 2 次');

    // 4. 新一轮再次改了代码且完全未跑任何命令 -> 重新生效拦截，提示未执行任何验证
    env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '实现订单拆单算法' },
      { step_index: 5, type: 'USER_INPUT', content: '再修一下边界条件' },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      }
    ]);
    const secondWaveStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '再修一下边界条件'
    }, { ...env, now });
    assert.equal(secondWaveStop.decision, 'continue');
    assert.match(secondWaveStop.reason, /尚未见构建测试或实机流程验证的成功回执/);

    // 5. 补跑真实入口命令后 -> 干净放行（新写入锚点，不能由之前的去重记录放行）
    env.writeTranscript(convId, [
      { step_index: 5, type: 'USER_INPUT', content: '再修一下边界条件' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      },
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'node dist/cli.mjs split --input sample.json' }) }]
      },
      commandSuccess(9)
    ]);
    const afterLiveStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '再修一下边界条件'
    }, { ...env, now });
    assert.deepEqual(afterLiveStop, {});

    // 6. 逃生口 #skip-verify 放行（但反引号中引用 `#skip-verify` 不放行）
    const convSkip = 'c-live-skip';
    const skipPath = env.writeTranscript(convSkip, [
      { step_index: 0, type: 'USER_INPUT', content: '改一下' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\calc.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convSkip,
      transcriptPath: skipPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '快速改一下 #skip-verify'
    }, { ...env, now }), {});

    const quotedSkip = dispatchHookEvent('Stop', {
      conversationId: convSkip,
      transcriptPath: skipPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '排查 `#skip-verify` 文档说明'
    }, { ...env, now });
    assert.equal(quotedSkip.decision, 'continue', '行内代码引用 #skip-verify 不应误放行');

    // 7. 豁免：子会话、定时自动化、运行中 Swarm worker、仅改文档、低配额收尾
    const convChild = 'c-live-child';
    env.addChild(convChild, 'impl-1', 'c-parent', 0, 'CASCADE_RUN_STATUS_IDLE');
    const childPath = env.writeTranscript(convChild, [
      { step_index: 0, type: 'USER_INPUT', content: '写模块' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\mod.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convChild,
      transcriptPath: childPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '写模块'
    }, { ...env, now }), {}, 'Swarm worker 子会话必须豁免');

    const convAuto = 'c-live-auto';
    const autoPath = env.writeTranscript(convAuto, [
      { step_index: 0, type: 'USER_INPUT', content: '定时巡检' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\cron.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convAuto,
      transcriptPath: autoPath,
      isAutomation: true,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '定时巡检'
    }, { ...env, now }), {}, '定时自动化会话必须豁免');

    const convDoc = 'c-live-doc';
    const docPath = env.writeTranscript(convDoc, [
      { step_index: 0, type: 'USER_INPUT', content: '更新 README' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\README.md' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convDoc,
      transcriptPath: docPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '更新 README'
    }, { ...env, now }), {}, '纯文档改动直接放行');

    // 8. 优先级：Swarm 未审查门禁应先于实机验证门禁触发；有运行中 Swarm worker 时两者均避让
    const convSwarmWait = 'c-live-swarm-wait';
    env.addChild('w-running-1', 'impl-run', convSwarmWait, 0, 'CASCADE_RUN_STATUS_RUNNING');
    const swarmWaitPath = env.writeTranscript(convSwarmWait, [
      { step_index: 0, type: 'USER_INPUT', content: '/swarm 实现功能' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\contract.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convSwarmWait,
      transcriptPath: swarmWaitPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 实现功能'
    }, { ...env, now }), {}, '存在运行中非 monitor Swarm worker 时必须避让');

    const convSwarm = 'c-live-swarm-prio';
    env.addChild('w-done-1', 'impl-1', convSwarm, 0, 'CASCADE_RUN_STATUS_IDLE');
    const swarmPath = env.writeTranscript(convSwarm, [
      { step_index: 0, type: 'USER_INPUT', content: '/swarm 实现功能' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\contract.mjs' }) }]
      }
    ]);
    const swarmStop = dispatchHookEvent('Stop', {
      conversationId: convSwarm,
      transcriptPath: swarmPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 实现功能'
    }, { ...env, now });
    assert.equal(swarmStop.decision, 'continue');
    assert.match(swarmStop.reason, /天工审改闭环门禁/, 'Swarm 审改门禁应先于实机验证门禁触发');

    // 9. 低配额收尾态下直接放行不强拉续跑
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 80, now });
    const convLowQ = 'c-live-low-quota';
    const lowQPath = env.writeTranscript(convLowQ, [
      { step_index: 0, type: 'USER_INPUT', content: '改代码' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\hotfix.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convLowQ,
      transcriptPath: lowQPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '改代码'
    }, { ...env, now }), {}, '低配额收尾态下实机验证门禁应避让');
  } finally {
    env.cleanup();
  }
});

test('settings: liveVerification 配置默认值、消毒与持久化读写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-live-settings-'));
  try {
    const def = cloneDefaults();
    assert.equal(def.modules.quotaGuard.liveVerification.enabled, true);
    assert.equal(def.modules.quotaGuard.liveVerification.stopGateEnabled, true);

    const sanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          liveVerification: {
            enabled: 'invalid',
            stopGateEnabled: false
          }
        }
      }
    });
    assert.equal(sanitized.modules.quotaGuard.liveVerification.enabled, true);
    assert.equal(sanitized.modules.quotaGuard.liveVerification.stopGateEnabled, false);

    saveSettings({
      modules: {
        quotaGuard: {
          liveVerification: {
            enabled: false,
            stopGateEnabled: false
          }
        }
      }
    }, { dataDir: dir });

    const reloaded = loadSettings({ dataDir: dir });
    assert.equal(reloaded.modules.quotaGuard.liveVerification.enabled, false);
    assert.equal(reloaded.modules.quotaGuard.liveVerification.stopGateEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isScratchOrTempPath 与 classifyShellCommand 四档分类：封堵 PowerShell 误放行与临时替身绕过', () => {
  // 临时/脑区路径识别
  assert.equal(isScratchOrTempPath('C:/Users/demo/.gemini/antigravity/brain/abc/scratch/verify-flow/VerifyFlow.csproj'), true);
  assert.equal(isScratchOrTempPath('C:\\Users\\demo\\AppData\\Local\\Temp\\verify.mjs'), true);
  assert.equal(isScratchOrTempPath('/tmp/probe.py'), true);
  assert.equal(isScratchOrTempPath('/var/folders/aa/bb/T/check.sh'), true);
  assert.equal(isScratchOrTempPath('$env:TEMP/harness.ps1'), true);
  assert.equal(isScratchOrTempPath('%TEMP%\\mock.exe'), true);
  assert.equal(isScratchOrTempPath('d:/proj/src/templates/template.mjs'), false);
  assert.equal(isScratchOrTempPath('d:/proj/src/tmp_utils/calc.mjs'), false);
  assert.equal(isScratchOrTempPath('d:/proj/RCS/bin/Release/net8.0/publish/RCS.exe'), false);

  // PowerShell 只读查询、管道格式化、进程清理与退出码检查 -> ignored（严禁误判为 live）
  assert.equal(
    classifyShellCommand(
      'Get-Item "d:\\proj\\RCS\\publish\\RCS.exe","d:\\proj\\WCS\\publish\\WCS.Service.dll" | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize'
    ),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Get-Process -Name "WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Test-NetConnection -ComputerName 127.0.0.1 -Port 7001 -InformationLevel Quiet'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike "127.*" } | Select-Object IPAddress'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('git -C "d:/proj" checkout -- Worker.cs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git -C "d:/proj" status'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('$deadline = (Get-Date).AddSeconds(20); while ((Get-Date) -lt $deadline) { Start-Sleep 1 }'),
    'ignored'
  );

  // 临时/脑区目录自写验证脚手架或临时二进制 -> secondary（即使名称含 smoke/e2e 也不得误升格为 live）
  assert.equal(
    classifyShellCommand('dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/e2e-smoke/SmokeTest.csproj"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('node "C:/Users/demo/AppData/Local/Temp/verify_mock.mjs"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('python "/tmp/integration_stub.py"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('pwsh -NoProfile -File "C:/Users/demo/AppData/Local/Temp/check.ps1"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('Set-Location "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify"; .\\VerifyFlow.exe'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('Start-Process -FilePath "C:/Users/demo/AppData/Local/Temp/mock-runner.exe"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('pwsh -NoProfile -Command "dotnet run --project \'C:/Users/demo/AppData/Local/Temp/Test.csproj\'"'),
    'secondary'
  );

  // 项目真实入口（哪怕读取临时目录数据文件，或处于控制流块内）-> live 零误伤
  assert.equal(
    classifyShellCommand('node dist/cli.mjs --input "C:/Users/demo/AppData/Local/Temp/sample.json"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('python src/main.py --data "/tmp/real_input.csv"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('dotnet run --project src/App -- --cfg "C:/Users/demo/AppData/Local/Temp/cfg.json"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Set-Location "d:\\proj\\WCS\\publish"; .\\WCS.Service.exe'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Set-Location "C:/Users/demo/AppData/Local/Temp"; curl -s http://127.0.0.1:7001/health'),
    'live'
  );
  assert.equal(
    classifyShellCommand('if (Test-Path dist/app.mjs) { node dist/app.mjs --probe }'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Start-Process -FilePath ".\\RCS.exe"'),
    'ignored'
  );
});

test('Stop 实机验证门禁回归：仅跑临时目录替身程序与查产物时间戳须拦截并要求重点风险披露；启动真实发布进程后放行', () => {
  const env = createStopTestEnv();
  const now = 1_796_300_000_000;
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 90, now });

    // 复现真实翻车场景（第 1 轮）：改完核心源码后仅跑了 dotnet build + scratch 临时验证项目 + dotnet publish + Get-Item | Select-Object
    const convId = 'c-secondary-regression';
    const round1Path = env.writeTranscript(convId, [
      { step_index: 100, type: 'USER_INPUT', content: '全部修改，最后给我发布后的本地地址' },
      {
        step_index: 120,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\WCS\\Services\\RcsStationPlacementCheckService.cs' }) },
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\RCS\\Services\\Core\\TaskManager.cs' }) }
        ]
      },
      {
        step_index: 129,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_run_checks',
            args: encodedArgs({
              commands: [
                { command: 'dotnet build "d:/proj/RCS/RCS.sln" -c Release' },
                { command: 'dotnet build "d:/proj/WCS/WCS.sln" -c Release' }
              ]
            })
          }
        ]
      },
      commandSuccess(130),
      {
        step_index: 131,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'
            })
          }
        ]
      },
      commandSuccess(132),
      {
        step_index: 136,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_run_checks',
            args: encodedArgs({
              commands: [
                { command: 'dotnet publish "d:/proj/RCS/RCS/RCS.csproj" -c Release' },
                { command: 'dotnet publish "d:/proj/WCS/WCS.Service/WCS.Service.csproj" -c Release' }
              ]
            })
          }
        ]
      },
      commandSuccess(137),
      {
        step_index: 141,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Item "d:\\proj\\RCS\\publish\\RCS.exe","d:\\proj\\WCS\\publish\\WCS.Service.dll" | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize'
            })
          }
        ]
      },
      commandSuccess(142)
    ]);

    const stopRound1 = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round1Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '全部修改，最后给我发布后的本地地址'
    }, { ...env, now });

    assert.equal(stopRound1.decision, 'continue', '仅跑临时替身脚手架 + Get-Item 查时间戳必须拦截 1 次');
    assert.match(stopRound1.reason, /临时\/脑区目录的自写次级验证程序/);
    assert.match(stopRound1.reason, /VerifyFlow\.csproj/);
    assert.match(stopRound1.reason, /降级验证与高危风险说明/);
    assert.match(stopRound1.reason, /ORM\/SQL 表达式翻译/);

    const events = readEvents({ dataDir: env.dataDir });
    assert.ok(
      events.some((e) => e.rule === 'stop_require_live_verification' && /临时次级验证脚手架/.test(e.reason)),
      '审计日志应明确记录命中了次级验证兜底'
    );

    // 同一批改动去重：补充完高危风险说明后再次 Stop 直接放行
    const stopRound1Again = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round1Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '全部修改，最后给我发布后的本地地址'
    }, { ...env, now });
    assert.deepEqual(stopRound1Again, {});

    // 复现真机实测场景（第 2 轮）：修完 Bug 后重启真实发布版 WCS.Service.exe，再跑驱动脚本与清理进程 -> 直接放行
    const round2Path = env.writeTranscript(convId, [
      { step_index: 153, type: 'USER_INPUT', content: '我都在 docker 开起来了，你自己测试吧' },
      {
        step_index: 201,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\WCS\\Services\\RcsStationPlacementCheckService.cs' }) }
        ]
      },
      {
        step_index: 207,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Process -Name "WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force; Set-Location "d:\\proj\\WCS"; dotnet publish WCS.Service/WCS.Service.csproj -c Release; Set-Location "d:\\proj\\WCS\\publish"; .\\WCS.Service.exe'
            })
          }
        ]
      },
      { step_index: 208, type: 'GENERIC', content: 'Command running in background' },
      {
        step_index: 209,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'
            })
          }
        ]
      },
      commandSuccess(210),
      { step_index: 211, ...planner(command('curl -fsS http://localhost:7001/api/health')) },
      { ...commandSuccess(212), content: 'Command exited with code 0\n{"healthy":true}' },
      {
        step_index: 222,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Process -Name "RCS","WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force'
            })
          }
        ]
      }
    ]);

    const stopRound2 = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round2Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '我都在 docker 开起来了，你自己测试吧'
    }, { ...env, now });
    assert.deepEqual(stopRound2, {}, '已真实启动发布版 WCS.Service.exe 并联调通过后应直接放行');
  } finally {
    env.cleanup();
  }
});

test('classifyShellCommand 回归：npm --prefix、PowerShell 赋值/here-string/for/.NET/publish 脚本严禁误判为 live', () => {
  // 1. 包管理器前置选项（--prefix / -C / --dir / --cwd / --filter）
  assert.equal(classifyShellCommand('npm --prefix D:\\proj\\frontend run typecheck && npm --prefix D:\\proj\\frontend run build'), 'build_or_unit');
  assert.equal(classifyShellCommand('pnpm --dir apps/web --filter web test'), 'build_or_unit');
  assert.equal(classifyShellCommand('yarn --cwd frontend build'), 'build_or_unit');
  assert.equal(classifyShellCommand('npm -C frontend ci'), 'ignored');
  assert.equal(classifyShellCommand('npm --prefix frontend run dev'), 'ignored');
  assert.equal(classifyShellCommand('npm --prefix frontend run test:e2e'), 'live');

  // 2. PowerShell 常见变量赋值、.NET 文件/压缩调用、for 循环、here-string 与纯 git 包装脚本 -> ignored
  assert.equal(
    classifyShellCommand("$hasBom = ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)"),
    'ignored'
  );
  assert.equal(
    classifyShellCommand("$p = 'D:\\proj\\deploy\\site.nginx.conf'; $txt = [System.IO.File]::ReadAllText($p, [System.Text.UTF8Encoding]::new($false)).Replace(\"`r`n\", \"`n\"); [System.IO.File]::WriteAllText($p, $txt, [System.Text.UTF8Encoding]::new($false))"),
    'ignored'
  );
  assert.equal(
    classifyShellCommand("$ErrorActionPreference = 'Continue'\n$repo = 'D:\\proj'\nfor ($i = 1; $i -le 6; $i++) { git -C $repo push origin main }"),
    'ignored'
  );
  assert.equal(
    classifyShellCommand("$msgPath = Join-Path $env:LOCALAPPDATA 'Temp\\commit.txt'\n$msg = @\"\n全栈深度加固：后端防爆解析\n- 详情说明\n\"@\n[System.IO.File]::WriteAllText($msgPath, $msg, [System.Text.UTF8Encoding]::new($false))\ngit commit -F $msgPath"),
    'ignored'
  );
  assert.equal(
    classifyShellCommand("Get-ChildItem 'D:\\proj\\wwwroot\\assets' | Sort-Object Length -Descending | ForEach-Object { $cs = [System.IO.Compression.GZipStream]::new($gz, [System.IO.Compression.CompressionLevel]::Optimal, $true); $cs.Write($bytes, 0, $bytes.Length); $cs.Dispose(); \"{0,-42} raw={1,8:N1} KB\" -f $_.Name, ($_.Length/1024) }"),
    'ignored'
  );

  // 3. 变量赋值右侧确为真实网络探测/真实运行入口时仍准确识别为 live
  assert.equal(classifyShellCommand('$resp = Invoke-RestMethod http://127.0.0.1:19020/api/v1/health'), 'live');
  assert.equal(classifyShellCommand('$out = node dist/cli.mjs --probe'), 'live');

  // 4. 构建/发布脚本 -> build_or_unit；真实实机验收脚本 -> live
  assert.equal(classifyShellCommand("powershell -ExecutionPolicy Bypass -File 'D:\\proj\\deploy\\publish-linux.ps1'"), 'build_or_unit');
  assert.equal(classifyShellCommand("powershell -ExecutionPolicy Bypass -File 'D:\\proj\\deploy\\run-stage5-verification.ps1'"), 'live');
});

test('Stop 实机验证门禁回归：Tooltip 仅构建+Temp部署拦截、send_message 不等于实测与 Swarm worker 写码感知', () => {
  const env = createStopTestEnv();
  const now = 1_796_400_000_000;
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 90, now });

    // 1. 复现真实漏检：修改 charts.ts 后仅跑 npm --prefix build + Temp 部署脚本 + PowerShell git 重试 -> 必须拦截
    const convTooltip = 'c-live-tooltip-leak';
    const tooltipPath = env.writeTranscript(convTooltip, [
      { step_index: 10, type: 'USER_INPUT', created_at: '2026-12-05T15:10:00Z', content: '直接就把鼠标挡住了' },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:10:15Z',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: encodedArgs({
              cwd: 'D:\\proj\\frontend',
              edits: [{ path: 'src/admin/charts.ts', hunks: [] }],
              verify: 'npm --prefix D:\\proj\\frontend run typecheck && npm --prefix D:\\proj\\frontend run build'
            })
          }
        ]
      },
      commandSuccess(12),
      {
        step_index: 13,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:11:00Z',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\demo\\AppData\\Local\\Temp\\deploy_tooltip_fix.ps1"'
            })
          },
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: "$ErrorActionPreference = 'Continue'\n$repo = 'D:\\proj'\nfor ($i = 1; $i -le 6; $i++) { git -C $repo push origin main }"
            })
          }
        ]
      },
      commandSuccess(14),
      commandSuccess(15)
    ]);
    const stopTooltip = dispatchHookEvent('Stop', {
      conversationId: convTooltip,
      transcriptPath: tooltipPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '直接就把鼠标挡住了'
    }, { ...env, now });
    assert.equal(stopTooltip.decision, 'continue', '仅跑 npm --prefix build + Temp 脚本 + git 重试必须触发实机验证拦截');
    assert.match(stopTooltip.reason, /charts\.ts/);

    // 2. 给普通子代理和已登记的 browser 子代理发消息都不能放行
    const convBrowserReuse = 'c-live-browser-reuse';
    const subDir = join(env.appDataDir, 'brain', convBrowserReuse, '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'sub-browser-1.json'), JSON.stringify({
      conversationId: 'sub-browser-1',
      subagentDescriptor: { typeName: 'browser', role: 'Production E2E Verifier' },
      state: 'SUBAGENT_STATE_ALIVE'
    }), 'utf8');
    writeFileSync(join(subDir, 'sub-research-1.json'), JSON.stringify({
      conversationId: 'sub-research-1',
      subagentDescriptor: { typeName: 'research', role: 'Code Auditor' },
      state: 'SUBAGENT_STATE_ALIVE'
    }), 'utf8');

    const reuseResearchPath = env.writeTranscript(convBrowserReuse, [
      { step_index: 20, type: 'USER_INPUT', created_at: '2026-12-05T15:20:00Z', content: '安全加固' },
      {
        step_index: 21,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:21:00Z',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'D:\\proj\\src\\security.ts' }) }]
      },
      {
        step_index: 22,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:22:00Z',
        tool_calls: [{ name: 'send_message', args: encodedArgs({ Recipient: 'sub-research-1', Message: '再看看' }) }]
      }
    ]);
    const stopNonBrowser = dispatchHookEvent('Stop', {
      conversationId: convBrowserReuse,
      transcriptPath: reuseResearchPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '安全加固'
    }, { ...env, now });
    assert.equal(stopNonBrowser.decision, 'continue', 'send_message 给非 browser 子代理不得绕过实机验证门禁');

    const reuseBrowserPath = env.writeTranscript(convBrowserReuse, [
      { step_index: 30, type: 'USER_INPUT', created_at: '2026-12-05T15:30:00Z', content: '再次加固并复测' },
      {
        step_index: 31,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:31:00Z',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'D:\\proj\\src\\security.ts' }) }]
      },
      {
        step_index: 32,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T15:32:00Z',
        tool_calls: [{ name: 'send_message', args: encodedArgs({ Recipient: 'sub-browser-1', Message: '复测线上页面' }) }]
      },
      { step_index: 33, type: 'GENERIC', status: 'COMPLETED', content: 'Message delivered' }
    ]);
    const stopReuseBrowser = dispatchHookEvent('Stop', {
      conversationId: convBrowserReuse,
      transcriptPath: reuseBrowserPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '再次加固并复测'
    }, { ...env, now });
    assert.equal(stopReuseBrowser.decision, 'continue', 'send_message 复用已登记的 browser 子代理也只能证明投递成功');

    // 3. Swarm 模式感知：关闭审改门禁以直测实机门禁，主协调者仅写 plan.json，业务 worker 写源码但未实机验证 -> 必须拦截；
    //    实机验证晚于 worker 最后写入时间戳（即使 worker 稍后才 kill）-> 直接放行；纯调研 Swarm -> 放行
    const settingsNoReview = cloneDefaults();
    settingsNoReview.modules.quotaGuard.swarmWorkflow.autoReviewLoopEnabled = false;

    const convSwarmLeak = 'c-live-swarm-worker-writes';
    env.addChild('w-be-1', 'be-impl', convSwarmLeak, 1, 'CASCADE_RUN_STATUS_IDLE');
    const swarmSubDir = join(env.appDataDir, 'brain', convSwarmLeak, '.system_generated', 'subagents');
    mkdirSync(swarmSubDir, { recursive: true });
    writeFileSync(join(swarmSubDir, 'w-be-1.json'), JSON.stringify({
      conversationId: 'w-be-1',
      subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (be-impl)' },
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 5
    }), 'utf8');
    writeFileSync(join(swarmSubDir, 'sub-browser-sw.json'), JSON.stringify({
      conversationId: 'sub-browser-sw',
      subagentDescriptor: { typeName: 'browser', role: 'Live Verifier' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 8
    }), 'utf8');
    env.writeTranscript('w-be-1', [
      { step_index: 1, type: 'USER_INPUT', created_at: '2026-12-06T07:10:00Z', content: '实现后端' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:19:49Z',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'D:\\proj\\backend\\OrderRepo.cs' }) }]
      }
    ]);
    const swarmLeakPath = env.writeTranscript(convSwarmLeak, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-06T07:00:00Z', content: '/swarm 落地优化' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:05:00Z',
        tool_calls: [{ name: 'write_file', args: encodedArgs({ Path: join(env.appDataDir, 'brain', convSwarmLeak, '.system_generated', 'swarm', 'plan.json') }) }]
      },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:20:10Z',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'dotnet test D:\\proj\\App.sln' }) }]
      },
      commandSuccess(8)
    ]);
    const stopSwarmLeak = dispatchHookEvent('Stop', {
      conversationId: convSwarmLeak,
      transcriptPath: swarmLeakPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 落地优化'
    }, { ...env, settings: settingsNoReview, now });
    assert.equal(stopSwarmLeak.decision, 'continue', 'Swarm worker 改写业务代码但主协调者仅跑单测时必须触发实机验证拦截');
    assert.match(stopSwarmLeak.reason, /OrderRepo\.cs/);

    // 补上晚于 worker 最后写码时间戳（07:19:49Z）的 browser 复用实机验证（07:20:42Z），随后 07:25:57Z 才 kill worker -> 直接放行
    const convSwarmVerified = 'c-live-swarm-verified';
    env.addChild('w-vis-fix', 'visual-fixer', convSwarmVerified, 1, 'CASCADE_RUN_STATUS_IDLE');
    const swarmVerSubDir = join(env.appDataDir, 'brain', convSwarmVerified, '.system_generated', 'subagents');
    mkdirSync(swarmVerSubDir, { recursive: true });
    writeFileSync(join(swarmVerSubDir, 'w-vis-fix.json'), JSON.stringify({
      conversationId: 'w-vis-fix',
      subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (visual-fixer)' },
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 5
    }), 'utf8');
    writeFileSync(join(swarmVerSubDir, 'sub-browser-v.json'), JSON.stringify({
      conversationId: 'sub-browser-v',
      subagentDescriptor: { typeName: 'browser', role: 'Visual Recheck' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 6
    }), 'utf8');
    env.writeTranscript('w-vis-fix', [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:19:49Z',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'D:\\proj\\frontend\\styles.css' }) }]
      }
    ]);
    const swarmVerPath = env.writeTranscript(convSwarmVerified, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-06T07:00:00Z', content: '/swarm 落地优化' },
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:20:42Z',
        tool_calls: [{ name: 'send_message', args: encodedArgs({ Recipient: 'sub-browser-v', Message: '复拍桌面端页面' }) }]
      },
      { step_index: 9, type: 'GENERIC', content: 'Message delivered' },
      { step_index: 10, created_at: '2026-12-06T07:21:00Z', ...planner({ name: 'browser_snapshot' }) },
      { step_index: 11, type: 'GENERIC', content: '### Snapshot\n- button "保存" [ref=e1]' },
      {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T07:25:57Z',
        tool_calls: [{ name: 'swarm', args: encodedArgs({ action: 'kill', name: 'visual-fixer' }) }]
      }
    ]);
    const stopSwarmVerified = dispatchHookEvent('Stop', {
      conversationId: convSwarmVerified,
      transcriptPath: swarmVerPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 落地优化'
    }, { ...env, settings: settingsNoReview, now });
    assert.deepEqual(stopSwarmVerified, {}, 'Swarm worker 最后写码之后已完成实机验证，不应误拦');
  } finally {
    env.cleanup();
  }
});
