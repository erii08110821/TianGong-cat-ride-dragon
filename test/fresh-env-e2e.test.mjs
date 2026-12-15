/**
 * 天工（TianGong）验收①：全新环境端到端测试（经真实入口）
 * - 子进程内 HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TIANGONG_HOME / PLUGIN_DATA 都指向临时目录，
 *   CLAUDE_CONFIG_DIR 指向不存在的路径；开发服务器的 CDP 自动修补关闭、调试端口文件指向不存在的路径，后台更新、额度采样、
 *   价格同步、缓存监测、上下文账本关闭（不联网、不连本机 AG 的调试端口与 LS、不弹窗）
 * - 全部经构建产物的真实入口：MCP 走 dist/mcp-server.mjs 的 stdio；钩子走 hooks.json 里的启动命令（含 PreToolUse）；
 *   Sidecar 一次在子进程里经 dist/sidecar.mjs 跑一轮定时任务与跨会话检索，一次按生产方式经 sidecars/native-bridge/main.mjs
 *   默认参数启动、经控制接口调用与停机；产品迁移与状态查询走 dist/evolution-cli.mjs
 * - 每个子进程经 NODE_OPTIONS 的 --import 预载拦截（在任何模块加载之前挂上）：同步、回调与 promises 三套文件接口、
 *   node:sqlite 打开库文件、子进程与 Worker 线程创建都记录；断言对 Claude 目录只有存在性检查、零创建零读取，没有访问本机
 *   真实目录，没有临时目录外的写入，没有拉起外部程序，临时目录里的全部文本文件与各进程输出（标准输出与标准错误、
 *   MCP 工具结果）都没有 Claude 相关内容（开关键名与显式状态查询除外）
 * - 存在性检查耗时在函数外部计时：拦截器按每次调用计时，另起不挂拦截的新进程测冷启动首次调用与同进程连续调用；
 *   三种测法的中位、P95 与最大值都不超过 5 ms（验收线是单次检查不超过 5 ms）
 * - 另一组：临时 CLAUDE_CONFIG_DIR 放合成记忆，开启导入后能查看、能经钩子送达；关闭后不再送达、不再读取记忆内容
 * - 依赖 npm run build 产出的 dist/（与钩子、MCP 等产物测试一样）；TG_KEEP_E2E=1 时保留临时目录供排查
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { encodeClaudeProjectPath } from '../src/core/claude-source.mjs';
import { saveSettings } from '../src/core/settings.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRELOAD_URL = pathToFileURL(join(ROOT, 'test', 'helpers', 'fs-spy-preload.mjs')).href;
// 预载拦截的记录文件：<前缀>.<进程号>-<启动时刻>-<随机后缀>.json
const SPY_RECORD_RE = /^spy\.\d+-\d+-[0-9a-f]+\.json$/;
const DIST = {
  mcp: join(ROOT, 'dist', 'mcp-server.mjs'),
  hook: join(ROOT, 'dist', 'hook-dispatch.mjs'),
  sidecar: join(ROOT, 'dist', 'sidecar.mjs'),
  cli: join(ROOT, 'dist', 'evolution-cli.mjs'),
  bridgeEntry: join(ROOT, 'sidecars', 'native-bridge', 'main.mjs')
};
const HOOKS = JSON.parse(readFileSync(join(ROOT, 'hooks.json'), 'utf8')).tiangong;
const HOOK_COMMANDS = {
  PreToolUse: HOOKS.PreToolUse[0].hooks[0].command,
  PreInvocation: HOOKS.PreInvocation[0].command,
  Stop: HOOKS.Stop[0].command
};
const STAT_LIKE = new Set(['statSync', 'lstatSync', 'existsSync', 'accessSync', 'stat', 'lstat', 'exists', 'access', 'promises.stat', 'promises.lstat', 'promises.access']);
const CONTENT_READ_RE = /readFile|^open|promises\.open|createReadStream|readdir|opendir|readlink|realpath|glob|openAsBlob|^sqlite\./i;
// 存在性检查的验收线：单次不超过 5 ms
const PROBE_LIMIT_MS = 5;
const EXTERNAL_PROGRAM_RE = /powershell|pwsh|explorer|cmd(?:\.exe)?$|wscript|cscript|mshta|antigravity|code(?:\.exe)?$/i;
// 允许出现的 Claude 字样只有开关键名：天工目录 config.json 的 imports.claude / hosts.claude，插件设置里跨会话检索的 indexClaudeHistory
const ALLOWED_MENTIONS = [
  [/\/\.tiangong\/config\.json$/, /^"claude":\s*\{$/],
  [/\/plugin_data\/tiangong\/settings\.json$/, /^"indexClaudeHistory":\s*(?:true|false),?$/]
];

const tempDirs = [];
test.after(() => {
  if (process.env.TG_KEEP_E2E === '1') return;
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function requireDist() {
  const missing = Object.values(DIST).filter((p) => !existsSync(p));
  assert.deepEqual(missing, [], `缺少构建产物，请先 npm run build：${missing.join('、')}`);
}

/**
 * 临时环境：所有用户目录都在临时目录里；拦截记录写到 spy/；只允许写临时目录
 */
function setupEnv(mode, { withClaude = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), `tg-fresh-${mode}-`));
  tempDirs.push(base);
  const home = join(base, 'home');
  const tiangongHome = join(home, '.tiangong');
  const appDataDir = join(home, '.gemini', 'antigravity');
  const dataDir = join(appDataDir, 'plugin_data', 'tiangong');
  const claudeDir = withClaude ? join(base, 'claude-config') : join(base, 'no-such-claude-config');
  const ws = join(base, 'workspace');
  const spyDir = join(base, 'spy');
  for (const d of [home, dataDir, ws, spyDir]) mkdirSync(d, { recursive: true });
  // 不让测试里的 Sidecar 尝试修补 CDP 调试端口（那会提示重启 AG）；与 Claude 无关
  saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, { dataDir });
  const realHome = homedir();
  const realAppData = process.env.APPDATA || join(realHome, 'AppData', 'Roaming');
  const realDirs = [join(realHome, '.claude'), join(realHome, '.tiangong'), join(realHome, '.gemini'), join(realAppData, 'Antigravity')];
  const env = { ...process.env };
  for (const k of ['TIANGONG_HOME_PER_DATA_DIR', 'TIANGONG_SIDECAR_NO_AUTOSTART', 'NODE_OPTIONS']) delete env[k];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TIANGONG_HOME: tiangongHome,
    PLUGIN_DATA: dataDir,
    PLUGIN_ROOT: ROOT,
    CLAUDE_CONFIG_DIR: claudeDir,
    ANTIGRAVITY_CDP_PORT_FILE: join(base, 'missing-port'),
    TIANGONG_DISABLE_BG_UPDATER: '1',
    TIANGONG_DISABLE_QUOTA_SAMPLER: '1',
    TIANGONG_DISABLE_PRICING_SYNC: '1',
    TIANGONG_DISABLE_CACHE_MONITOR: '1',
    TIANGONG_DISABLE_CONTEXT_LEDGER: '1',
    NODE_OPTIONS: `--import=${PRELOAD_URL}`,
    TG_SPY_OUT: join(spyDir, 'spy'),
    // 另外监视临时天工目录的 db/：确认 node:sqlite 打开库文件在真实入口进程里同样经过拦截
    TG_SPY_WATCH: JSON.stringify([claudeDir, join(home, '.claude'), ...realDirs, join(tiangongHome, 'db')]),
    TG_SPY_ALLOW_WRITE: JSON.stringify([base])
  });
  return { base, home, tiangongHome, appDataDir, dataDir, claudeDir, ws, spyDir, env, realDirs };
}

const outputs = [];

function runHook(env, event, payload, { rawStdin = null } = {}) {
  const r = spawnSync(HOOK_COMMANDS[event], {
    shell: true,
    cwd: env.ws,
    env: env.env,
    input: rawStdin !== null ? rawStdin : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30000
  });
  outputs.push(String(r.stdout || ''), String(r.stderr || ''));
  let parsed = null;
  try {
    parsed = JSON.parse(String(r.stdout || '').trim());
  } catch {
    parsed = { __invalid: String(r.stdout || '').slice(0, 300), stderr: String(r.stderr || '').slice(0, 300) };
  }
  return { parsed, status: r.status };
}

const injected = (res) => (res.parsed?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
const mentions = (text, id) => new RegExp(`(^|[^0-9])#${id} \\[`).test(text);

function runCli(env, args, { record = true } = {}) {
  const r = spawnSync(process.execPath, [DIST.cli, ...args], { env: env.env, encoding: 'utf8', timeout: 60000 });
  // 显式查询外部来源状态的输出本身就是 Claude 来源的状态，不计入「输出里没有 Claude 相关内容」
  outputs.push(...(record ? [String(r.stdout || '')] : []), String(r.stderr || ''));
  let json = null;
  try {
    json = JSON.parse(String(r.stdout || ''));
  } catch {
    json = null;
  }
  return { status: r.status, json, stderr: String(r.stderr || '') };
}

/**
 * MCP 工具调用的结果（正文与结构化内容）记进各进程输出，一并检查「没有 Claude 相关内容」
 */
async function withMcp(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST.mcp, '--data-dir', env.dataDir, '--plugin-root', ROOT],
    env: env.env,
    cwd: env.ws,
    stderr: 'pipe'
  });
  let stderr = '';
  transport.stderr?.on('data', (c) => { stderr += c; });
  const client = new Client({ name: 'fresh-env-e2e', version: '1.0.0' });
  await client.connect(transport);
  const callTool = client.callTool.bind(client);
  client.callTool = async (...args) => {
    const res = await callTool(...args);
    outputs.push((res?.content || []).map((c) => c.text || '').join('\n'), res?.structuredContent ? JSON.stringify(res.structuredContent) : '');
    return res;
  };
  try {
    return await fn(client);
  } finally {
    await client.close();
    outputs.push(stderr);
  }
}

/**
 * 在子进程里经 dist/sidecar.mjs 启动 Sidecar（维护与检索不自动开跑，CDP 自激活替换为空操作），执行 body 后停机；
 * 子进程的标准输出（结果行除外：那是测试显式查询的状态）与标准错误都记进各进程输出
 */
function runSidecarScript(env, body, { workspaceRoots = [] } = {}) {
  const script = join(env.base, `sidecar-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(script, `
const { startSidecar } = await import(${JSON.stringify(pathToFileURL(DIST.sidecar).href)});
const handle = await startSidecar({
  dataDir: ${JSON.stringify(env.dataDir)},
  appDataDir: ${JSON.stringify(env.appDataDir)},
  pluginRoot: ${JSON.stringify(ROOT)},
  workspaceRoots: ${JSON.stringify(workspaceRoots)},
  port: 0, registerSignals: false, exitProcess: false, settingsPollMs: 5000,
  evolutionInitialDelayMs: 600000, searchInitialDelayMs: 600000,
  disablePricingSync: true, disableQuotaSampler: true, disableCacheMonitor: true, disableContextLedger: true, disableReminderEngine: true,
  cdpBridgeOptions: { portFile: ${JSON.stringify(join(env.base, 'missing-port'))}, pollIntervalMs: 600000, maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }) }
});
const rpc = (m, p = {}) => handle.cdpBridge.dispatchRpc(m, p);
const out = {};
try {
${body}
} catch (err) {
  out.error = String(err?.stack || err);
}
await handle.shutdown('fresh-env-e2e');
process.stdout.write('\\n@@RESULT@@' + JSON.stringify(out) + '\\n');
process.exit(0);
`, 'utf8');
  const r = spawnSync(process.execPath, [script], { env: { ...env.env, TIANGONG_SIDECAR_NO_AUTOSTART: '1' }, encoding: 'utf8', timeout: 180000 });
  const stdoutLines = String(r.stdout || '').split('\n');
  outputs.push(stdoutLines.filter((l) => !l.startsWith('@@RESULT@@')).join('\n'), String(r.stderr || ''));
  const line = stdoutLines.find((l) => l.startsWith('@@RESULT@@'));
  assert.ok(line, `Sidecar 子进程未输出结果：${String(r.stderr || r.stdout || '').slice(-2000)}`);
  const res = JSON.parse(line.slice('@@RESULT@@'.length));
  assert.equal(res.error, undefined, res.error);
  return res;
}

async function waitFor(fn, { timeoutMs = 30000, stepMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * 按生产方式启动 Sidecar（sidecars/native-bridge/main.mjs、默认参数），经控制接口调用后停机
 */
async function runSidecarDirect(env, calls) {
  const child = spawn(process.execPath, [DIST.bridgeEntry], { env: env.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let so = '';
  let se = '';
  child.stdout.on('data', (c) => { so += c; });
  child.stderr.on('data', (c) => { se += c; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const runtimeDir = join(env.dataDir, 'runtime');
  const rec = await waitFor(() => {
    try {
      const f = readdirSync(runtimeDir).find((n) => n.startsWith(`${child.pid}-`) && n.endsWith('.json'));
      return f ? JSON.parse(readFileSync(join(runtimeDir, f), 'utf8')) : null;
    } catch {
      return null;
    }
  });
  if (!rec) child.kill();
  assert.ok(rec, `Sidecar 未写出运行记录：${se.slice(-1500)}`);
  const post = async (path, body) => {
    const resp = await fetch(`http://127.0.0.1:${rec.port}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rec.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    return { status: resp.status, json: await resp.json().catch(() => null) };
  };
  const results = {};
  try {
    for (const [key, method, params] of calls) {
      const r = await post('/rpc', { method, params: params || {} });
      results[key] = r.json?.result ?? r.json;
    }
  } finally {
    const stop = await post('/runtime/stop', {}).catch((e) => ({ status: 0, error: String(e?.message || e) }));
    results.__stop = stop.status;
    // 正常退出后撤销兜底定时器，避免测试进程一直等到超时时刻。
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 20000); });
    const code = await Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
    if (code === 'timeout') child.kill();
    results.__exit = code;
  }
  outputs.push(so, se);
  return results;
}

function collectSpy(env, { files = null } = {}) {
  const names = files || readdirSync(env.spyDir).filter((f) => f.endsWith('.json'));
  const all = names.map((f) => JSON.parse(readFileSync(join(env.spyDir, f), 'utf8')));
  const key = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();
  const under = (p, dirs) => dirs.some((d) => key(p) === key(d) || key(p).startsWith(`${key(d)}/`));
  const claudeDirs = [env.claudeDir, join(env.home, '.claude'), env.realDirs[0]];
  return {
    processes: all.length,
    entries: all.filter((s) => s.argv.length > 0).map((s) => s.argv[0]),
    claudeCalls: all.flatMap((s) => s.calls.filter((c) => under(c.path, claudeDirs)).map((c) => ({ ...c, pid: s.pid }))),
    realDirCalls: all.flatMap((s) => s.calls.filter((c) => under(c.path, env.realDirs.slice(1))).map((c) => ({ ...c, pid: s.pid }))),
    dbOpens: all.flatMap((s) => s.calls.filter((c) => c.fn === 'sqlite.open' && under(c.path, [join(env.tiangongHome, 'db')])).map((c) => ({ ...c, entry: s.argv[0] || '' }))),
    writesOutside: all.flatMap((s) => s.writesOutside.map((w) => ({ ...w, pid: s.pid }))),
    spawns: all.flatMap((s) => s.spawns)
  };
}

/**
 * 临时目录下全部文本文件里出现 claude 字样的位置（拦截记录、数据库与合成的 Claude 目录除外）
 */
function findClaudeMentions(env) {
  const hits = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (p !== env.spyDir && p !== env.claudeDir) walk(p);
        continue;
      }
      if (/\.(db|db-wal|db-shm|sqlite)$/i.test(p)) continue;
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.size > 4 * 1024 * 1024) continue;
      const text = readFileSync(p, 'utf8');
      if (!/claude/i.test(text)) continue;
      hits.push({ file: p.slice(env.base.length).replace(/\\/g, '/'), lines: text.split(/\r?\n/).filter((l) => /claude/i.test(l)).map((l) => l.trim()) });
    }
  };
  walk(env.base);
  return hits.filter((h) => !ALLOWED_MENTIONS.some(([f, l]) => f.test(h.file) && h.lines.every((line) => l.test(line))));
}

function stats(arr) {
  const a = [...arr].sort((x, y) => x - y);
  return { n: a.length, median: a[Math.floor(a.length / 2)], p95: a[Math.min(a.length - 1, Math.floor(a.length * 0.95))], max: a[a.length - 1] };
}

/**
 * 存在性检查耗时（不挂拦截的新进程，函数外部计时）：冷启动首次调用 coldRuns 次，同进程连续调用 warmRuns 次
 */
function measureProbe(env, { coldRuns = 10, warmRuns = 500 } = {}) {
  const script = join(env.base, 'probe-timing.mjs');
  writeFileSync(script, `
import { performance } from 'node:perf_hooks';
const { probeClaudeConfigDir } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'core', 'claude-source.mjs')).href)});
const n = Number(process.argv[2]);
const out = [];
let exists = null;
for (let i = 0; i < n; i += 1) {
  const t0 = performance.now();
  const r = probeClaudeConfigDir();
  out.push(performance.now() - t0);
  exists = r.exists;
}
process.stdout.write(JSON.stringify({ ms: out, exists }));
`, 'utf8');
  const plainEnv = { ...env.env };
  for (const k of ['NODE_OPTIONS', 'TG_SPY_OUT', 'TG_SPY_WATCH', 'TG_SPY_ALLOW_WRITE']) delete plainEnv[k];
  const run = (n) => JSON.parse(spawnSync(process.execPath, [script, String(n)], { env: plainEnv, encoding: 'utf8', timeout: 30000 }).stdout);
  const cold = [];
  let exists = null;
  for (let i = 0; i < coldRuns; i += 1) {
    const r = run(1);
    cold.push(r.ms[0]);
    exists = r.exists;
  }
  const warm = run(warmRuns);
  return { cold: stats(cold), warm: stats(warm.ms), exists: exists || warm.exists };
}

test('验收①：没有 Claude 配置目录的全新环境，经真实入口全部记忆功能可用，对 Claude 目录零创建零读取、无相关日志与提示，存在性检查不超过 5 ms', async () => {
  requireDist();
  outputs.length = 0;
  const env = setupEnv('absent');
  const ws = env.ws;

  // 1. MCP（dist/mcp-server.mjs，stdio）
  const mcp = await withMcp(env, async (client) => {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const saved = await client.callTool({ name: 'memory_save', arguments: { type: 'lesson', title: '编译前先清理缓存', body: '使用 dotnet 和 msbuild 编译失败时先清理 obj 目录；PowerShell 下不要内联 node -e。', why: '缓存残留导致增量编译误报', howToApply: '本项目编译或内联脚本报错时', workspaceRoot: ws, hosts: ['antigravity'], triggers: { keywords: ['dotnet', 'msbuild'], commands: ['node -e *'], errorCategories: ['pwsh_parser_error'] } } });
    const id = saved.structuredContent?.id;
    const other = await client.callTool({ name: 'memory_save', arguments: { type: 'project', title: '数据存储暂不迁移', body: '等新服务器到位再迁移（2026-12-09）。', why: '服务器未到', howToApply: '讨论迁移时', workspaceRoot: ws } });
    const search = await client.callTool({ name: 'memory_search', arguments: { query: '清理缓存', workspaceRoot: ws } });
    const got = await client.callTool({ name: 'memory_get', arguments: { ids: [id] } });
    const upd = await client.callTool({ name: 'memory_update', arguments: { id, reason: '补充适用条件', howToApply: '本项目编译、内联脚本报错时' } });
    const forget = await client.callTool({ name: 'memory_forget', arguments: { id: other.structuredContent?.id, reason: '测试删除' } });
    const secret = await client.callTool({ name: 'memory_save', arguments: { type: 'reference', title: '测试库', body: '连接串 Server=db;User Id=sa;Password=Zx9!qwerty123;', workspaceRoot: ws } });
    const text = (r) => (r?.content || []).map((c) => c.text || '').join('\n');
    return {
      tools,
      id,
      saveText: text(saved),
      searchHit: (search.structuredContent?.items || []).some((i) => i.id === id),
      getOk: (got.structuredContent?.items || []).some((i) => i.id === id),
      updateText: text(upd),
      forgetText: text(forget),
      secretText: text(secret)
    };
  });
  assert.deepEqual(mcp.tools.filter((n) => n.startsWith('memory_')).sort(), ['memory_forget', 'memory_get', 'memory_save', 'memory_search', 'memory_update']);
  assert.match(mcp.saveText, /^记忆已保存/);
  assert.equal(mcp.searchHit, true, 'memory_search 能检索到');
  assert.equal(mcp.getOk, true, 'memory_get 能读全文');
  assert.match(mcp.updateText, /^记忆已修订/);
  assert.match(mcp.forgetText, /^记忆已删除/);
  assert.match(mcp.secretText, /^记忆未保存/, '含凭据的写入被拒收');
  const id = mcp.id;

  // 2. 钩子（hooks.json 的启动命令 -> dist/hook-dispatch.mjs）
  const now = new Date().toISOString();
  const writeTranscript = (cid, entries) => {
    const d = join(env.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(d, { recursive: true });
    const p = join(d, 'transcript.jsonl');
    writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return p;
  };
  let start = null;
  let keywordFired = false;
  for (let attempt = 0; attempt < 3 && !keywordFired; attempt += 1) {
    const cid = `fresh-c1-${attempt}`;
    start = runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: cid, rootConversationId: cid, invocationNum: 0, initialNumSteps: 1, workspacePaths: [ws], lastUserInput: '请用 dotnet 和 msbuild 重新编译' });
    keywordFired = /【天工记忆提醒】/.test(injected(start));
  }
  assert.match(injected(start), /【天工记忆索引】/, '新会话首轮开局补注');
  assert.ok(mentions(injected(start), id));
  assert.ok(keywordFired, '关键词命中时情境提醒');
  const errT = (cid) => writeTranscript(cid, [
    { type: 'USER_INPUT', content: '看下项目结构', created_at: now },
    { type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwsh -c "Get-Item ("' } }], created_at: now },
    { type: 'GENERIC', content: "Command exited with code 1.\n\nCommand output:\nParserError: Missing closing ')' in expression.", created_at: now }
  ]);
  // 情境提醒有 8 ms 计算预算，超出时按设计放弃本次（Fail-Open）；全量测试并行时机器负载高，换新会话最多重试 3 次
  let errFired = false;
  for (let attempt = 0; attempt < 3 && !errFired; attempt += 1) {
    const cid = `fresh-c2-${attempt}`;
    const t = errT(cid);
    runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: cid, rootConversationId: cid, invocationNum: 0, initialNumSteps: 1, workspacePaths: [ws], lastUserInput: '看下项目结构' });
    const errRes = runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: cid, rootConversationId: cid, invocationNum: 1, initialNumSteps: 5, workspacePaths: [ws], lastUserInput: '看下项目结构', transcriptPath: t });
    errFired = mentions(injected(errRes), id);
  }
  assert.ok(errFired, '上一步命令报错类别命中时执行后提醒');
  const cmd = { hookEventName: 'PreToolUse', conversationId: 'fresh-c3', rootConversationId: 'fresh-c3', workspacePaths: [ws], lastUserInput: '跑一下', toolCall: { name: 'run_command', args: { CommandLine: 'node -e "console.log(1)"' } } };
  assert.equal(runHook(env, 'PreToolUse', cmd).parsed.decision, 'deny', '命令提醒：同会话首次拦截');
  assert.equal(runHook(env, 'PreToolUse', cmd).parsed.decision, 'allow', '重发放行');
  const swarm = runHook(env, 'PreToolUse', { hookEventName: 'PreToolUse', conversationId: 'fresh-c4', rootConversationId: 'fresh-c4', workspacePaths: [ws], lastUserInput: '派个 worker #skip-plan', toolCall: { name: 'swarm', args: { action: 'add', name: 'fixer-build', model: 'gemini-4-hydrogen-high', brief: '修复构建脚本，需要运行 node 命令检查 msbuild 输出。' } } });
  assert.equal(swarm.parsed.decision, 'allow');
  assert.ok(mentions(String(swarm.parsed.overwrite?.brief || ''), id), '蜂群派工补注');
  const sub = runHook(env, 'PreToolUse', { hookEventName: 'PreToolUse', conversationId: 'fresh-c5', rootConversationId: 'fresh-c5', workspacePaths: [ws], lastUserInput: '派子代理', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: '[readonly]\n运行 node 脚本检查 msbuild 构建输出' } } });
  assert.equal(sub.parsed.decision, 'allow');
  const child = runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: 'fresh-c5-child', rootConversationId: 'fresh-c5', invocationNum: 0, initialNumSteps: 0, workspacePaths: [ws], lastUserInput: '' });
  assert.ok(mentions(injected(child), id), '子代理首轮精简版');
  assert.deepEqual(runHook(env, 'PreToolUse', null, { rawStdin: '{not json' }).parsed, { decision: 'allow' }, '坏载荷 Fail-Open');
  assert.deepEqual(runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: 'fresh-c6', rootConversationId: 'fresh-c6', invocationNum: 0, initialNumSteps: 1, lastUserInput: '你好' }).parsed, {}, '无工作区会话');

  // 3. 产品迁移与状态（dist/evolution-cli.mjs）
  const mig = runCli(env, ['migrate', '--data-dir', env.dataDir, '--json']);
  assert.equal(mig.status, 0, mig.stderr);
  assert.equal(mig.json?.ok, true);
  const importStatus = runCli(env, ['import-status', '--data-dir', env.dataDir, '--json'], { record: false });
  assert.equal(importStatus.json?.source?.available, false);
  assert.equal(importStatus.json?.source?.hint?.show, false);

  // 4. Sidecar 定时任务一轮、跨会话检索一轮、面板状态（dist/sidecar.mjs）
  const side = runSidecarScript(env, `
  out.run = await handle.runEvolutionMaintenanceOnce();
  const s = await handle.sessionSearchIndexer?.triggerNow?.();
  out.searchOk = s ? s.ok !== false : true;
  out.console = await rpc('evolution.getConsoleState', {});
  out.external = await rpc('external.getStatus', {});
  out.list = (await rpc('evolution.listMemories', {})).items.map((m) => m.title);
  out.skills = await rpc('skills.getStatus', {});
`, { workspaceRoots: [ws] });
  assert.equal(side.run?.ok, true, 'Sidecar 定时任务一轮成功');
  assert.equal(side.searchOk, true, '跨会话检索一轮成功');
  assert.ok(side.list.includes('编译前先清理缓存'), '记忆台能列出');
  assert.deepEqual(side.console.externalHints, [], '没有 Claude 时记忆台不提示');
  assert.equal(side.external.sources[0].available, false);
  assert.equal(side.external.sources[0].hint.show, false);
  assert.equal(side.skills.hosts.find((h) => h.id === 'claude').probed, false, '技能库不探测未开启的 Claude');

  // 5. 按生产方式启动 Sidecar（默认参数，含启动时的低频检测），经控制接口调用后停机
  const direct = await runSidecarDirect(env, [
    ['maintenance', 'panel.runServiceTask', { taskId: 'evolutionMaintainer' }],
    ['console', 'evolution.getConsoleState', {}]
  ]);
  assert.equal(direct.__stop, 200, '经控制接口停机');
  assert.equal(direct.__exit, 0);
  assert.deepEqual(direct.console?.externalHints, []);

  // 6. 拦截记录与日志
  const spy = collectSpy(env);
  const entries = spy.entries.map((p) => p.replace(/\\/g, '/'));
  for (const entry of ['dist/mcp-server.mjs', 'dist/evolution-cli.mjs', 'sidecars/native-bridge/main.mjs']) {
    assert.ok(entries.some((e) => e.endsWith(entry)), `真实入口 ${entry} 挂了拦截`);
  }
  assert.ok(spy.processes >= 15, `每个进程（含钩子启动命令里的 node -e）都挂了拦截：${spy.processes}`);
  assert.ok(spy.dbOpens.some((c) => String(c.entry).replace(/\\/g, '/').endsWith('dist/mcp-server.mjs')), `node:sqlite 打开天工库同样经过拦截（MCP 进程）：${JSON.stringify(spy.dbOpens.slice(0, 3))}`);
  const nonStat = spy.claudeCalls.filter((c) => !STAT_LIKE.has(c.fn));
  assert.deepEqual(nonStat, [], `对 Claude 目录只允许存在性检查：${JSON.stringify(nonStat)}`);
  assert.ok(spy.claudeCalls.length > 0, '确有存在性检查（拦截生效）');
  assert.equal(existsSync(env.claudeDir) || existsSync(join(env.home, '.claude')), false, '不创建 Claude 目录');
  assert.deepEqual(spy.realDirCalls, [], `不得访问本机真实目录：${JSON.stringify(spy.realDirCalls.slice(0, 5))}`);
  assert.deepEqual(spy.writesOutside, [], `不得写临时目录之外：${JSON.stringify(spy.writesOutside.slice(0, 5))}`);
  const external = spy.spawns.filter((s) => EXTERNAL_PROGRAM_RE.test(s.command));
  assert.deepEqual(external, [], `不得拉起外部程序（弹窗、重启 AG 等）：${JSON.stringify(external)}`);
  const mentionsLeft = findClaudeMentions(env);
  assert.deepEqual(mentionsLeft, [], `临时目录里的日志、状态与记忆文件不得出现 Claude 相关内容（开关键名除外）：${JSON.stringify(mentionsLeft)}`);
  const claudeOutputs = outputs.flatMap((o) => o.split(/\r?\n/)).filter((l) => /claude/i.test(l));
  assert.deepEqual(claudeOutputs, [], '各进程的输出不得出现 Claude 相关内容');

  // 7. 存在性检查耗时（函数外部计时）：验收线是单次不超过 5 ms，三种测法的中位、P95 与最大值都要在线内
  const probeMs = stats(spy.claudeCalls.map((c) => c.ms));
  const timing = measureProbe(env);
  assert.equal(timing.exists, false);
  const fmt = (s) => `中位 ${Number(s.median).toFixed(4)}ms、P95 ${Number(s.p95).toFixed(4)}ms、最大 ${Number(s.max).toFixed(4)}ms（${s.n} 次）`;
  for (const [label, s] of [['真实入口里的存在性检查（拦截计时）', probeMs], ['不插桩冷启动首次调用', timing.cold], ['不插桩同进程连续调用', timing.warm]]) {
    assert.ok(s.n > 0 && s.median <= PROBE_LIMIT_MS && s.p95 <= PROBE_LIMIT_MS && s.max <= PROBE_LIMIT_MS, `${label}超过 ${PROBE_LIMIT_MS} ms：${fmt(s)}`);
  }
  const summary = `入口进程 ${spy.processes} 个；对 Claude 目录 ${spy.claudeCalls.length} 次（${[...new Set(spy.claudeCalls.map((c) => c.fn))].join('、')}）；拦截计时${fmt(probeMs)}；不插桩冷启动首次调用${fmt(timing.cold)}；连续调用${fmt(timing.warm)}`;
  test.diagnostic?.(summary);
  console.log(`[fresh-env-e2e] ${summary}`);
});

test('拦截面：预载在模块加载之前生效；回调与 promises 版的追加、复制、改名、删除、realpath，少用的 glob、statfs、openAsBlob，node:sqlite 打开库文件与 VACUUM INTO、backup，Worker 线程里的读取，临时目录外的写入与子进程创建都有记录', () => {
  const base = mkdtempSync(join(tmpdir(), 'tg-fresh-spy-'));
  tempDirs.push(base);
  const watched = join(base, 'watched');
  mkdirSync(watched, { recursive: true });
  // 预载之后才加载的模块在顶层捕获 statSync，调用仍被记录
  const mod = join(base, 'captured.mjs');
  writeFileSync(mod, "import { statSync } from 'node:fs';\nconst captured = statSync;\nexport function probe(p) { try { captured(p); } catch { /* 不存在 */ } }\n", 'utf8');
  const outsideDb = join(base, 'outside.db');
  const outsideBackup = join(base, 'outside-backup.db');
  const workerFile = join(watched, 'worker.txt');
  const script = join(base, 'child.mjs');
  writeFileSync(script, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { DatabaseSync, backup } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
const { probe } = await import(${JSON.stringify(pathToFileURL(mod).href)});
const w = ${JSON.stringify(watched)};
probe(join(w, 'missing'));
fs.writeFileSync(join(w, 'a.txt'), 'a');
await new Promise((r) => fs.appendFile(join(w, 'a.txt'), 'b', r));
await new Promise((r) => fs.copyFile(join(w, 'a.txt'), join(w, 'b.txt'), r));
await new Promise((r) => fs.rename(join(w, 'b.txt'), join(w, 'c.txt'), r));
await new Promise((r) => fs.unlink(join(w, 'c.txt'), r));
await fsp.appendFile(join(w, 'a.txt'), 'c');
await fsp.realpath(join(w, 'a.txt'));
fs.globSync('*.txt', { cwd: w });
fs.statfsSync(w);
await (await fs.openAsBlob(join(w, 'a.txt'))).text();
const db = new DatabaseSync(join(w, 'x.db'));
db.exec('CREATE TABLE t (a)');
db.exec(${JSON.stringify(`VACUUM INTO '${outsideDb.replace(/'/g, "''")}'`)});
await backup(db, ${JSON.stringify(outsideBackup)});
db.close();
// 只读打开临时目录外的库不算写入
new DatabaseSync(${JSON.stringify(outsideDb)}, { readOnly: true }).close();
const later = new DatabaseSync(join(w, 'y.db'), { open: false });
later.open();
later.close();
fs.writeFileSync(${JSON.stringify(workerFile)}, 'w');
await new Promise((resolveWorker, rejectWorker) => {
  const worker = new Worker(${JSON.stringify(`require('node:fs').readFileSync(${JSON.stringify(workerFile)}, 'utf8');`)}, { eval: true });
  worker.on('error', rejectWorker);
  worker.on('exit', resolveWorker);
});
await fsp.unlink(join(w, 'a.txt'));
fs.writeFileSync(${JSON.stringify(join(base, 'outside.txt'))}, 'x');
execFileSync(process.execPath, ['-e', '0']);
`, 'utf8');
  const r = spawnSync(process.execPath, [script], {
    env: { ...process.env, NODE_OPTIONS: `--import=${PRELOAD_URL}`, TG_SPY_OUT: join(base, 'spy'), TG_SPY_WATCH: JSON.stringify([watched]), TG_SPY_ALLOW_WRITE: JSON.stringify([watched]) },
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(r.status, 0, r.stderr);
  const records = readdirSync(base).filter((f) => SPY_RECORD_RE.test(f)).map((f) => JSON.parse(readFileSync(join(base, f), 'utf8')));
  const main = records.find((x) => resolve(String(x.argv[0] || '')) === resolve(script) && !x.threadId);
  assert.ok(main, '主进程写出了记录');
  assert.ok(records.filter((x) => !x.threadId).length >= 2, '经 NODE_OPTIONS 传给孙进程的预载同样生效');
  const fns = new Set(main.calls.map((c) => c.fn));
  for (const fn of ['statSync', 'writeFileSync', 'appendFile', 'copyFile', 'rename', 'unlink', 'promises.appendFile', 'promises.realpath', 'promises.unlink', 'globSync', 'statfsSync', 'openAsBlob', 'sqlite.open']) {
    assert.ok(fns.has(fn), `记录到 ${fn}：${[...fns].join('、')}`);
  }
  const key = (p) => resolve(p).toLowerCase();
  assert.ok(main.calls.some((c) => c.fn === 'globSync' && key(c.path) === key(join(watched, '*.txt'))), 'glob 按 cwd 解析出模式所在位置');
  assert.equal(main.calls.filter((c) => c.fn === 'sqlite.open' && key(c.path) === key(join(watched, 'y.db'))).length, 1, '先建后 open() 的库同样记录');
  assert.ok(main.calls.every((c) => Number.isFinite(c.ms)), '每次调用在外部计时');
  assert.deepEqual(
    main.writesOutside.map((w) => `${w.fn}:${key(w.path)}`).sort(),
    [`sqlite.backup:${key(outsideBackup)}`, `sqlite.vacuumInto:${key(outsideDb)}`, `writeFileSync:${key(join(base, 'outside.txt'))}`].sort(),
    '临时目录外的写入被记录（含 SQLite 的 VACUUM INTO 与 backup；只读打开不算写入，拦截器自身的落盘不算）'
  );
  assert.ok(main.spawns.some((s) => s.fn === 'execFileSync'), '子进程创建被记录');
  assert.ok(main.spawns.some((s) => s.fn === 'Worker'), 'Worker 线程创建被记录');
  const workerRecord = records.find((x) => x.threadId > 0);
  assert.ok(workerRecord, 'Worker 线程里挂上了拦截并写出记录');
  assert.ok(workerRecord.calls.some((c) => c.fn === 'readFileSync' && key(c.path) === key(workerFile)), `Worker 线程里的读取被记录：${JSON.stringify(workerRecord.calls)}`);
});

test('拦截记录：文件名带进程号、启动时刻与随机后缀，预载时先落一次记录；进程号复用时两个进程各自留下记录、互不覆盖', () => {
  const base = mkdtempSync(join(tmpdir(), 'tg-fresh-spyname-'));
  tempDirs.push(base);
  // 子进程启动后（业务代码运行前）就能在记录目录里找到自己的记录
  const script = join(base, 'child.mjs');
  writeFileSync(script, `
import { readdirSync, readFileSync } from 'node:fs';
const dir = process.argv[2];
const id = process.argv[3];
const own = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(dir + '/' + f, 'utf8'))).filter((r) => r.argv[2] === id);
process.stdout.write(JSON.stringify({ ownAtStart: own.length }));
`, 'utf8');
  const run = (id) => spawnSync(process.execPath, [script, base, id], {
    env: { ...process.env, NODE_OPTIONS: `--import=${PRELOAD_URL}`, TG_SPY_OUT: join(base, 'spy'), TG_SPY_WATCH: '[]', TG_SPY_ALLOW_WRITE: JSON.stringify([base]), TG_SPY_FAKE_PID: '4242' },
    encoding: 'utf8',
    timeout: 30000
  });
  const first = run('first');
  const second = run('second');
  for (const r of [first, second]) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).ownAtStart, 1, '预载时已落下本进程的记录');
  }
  const names = readdirSync(base).filter((f) => f.endsWith('.json'));
  assert.equal(names.length, 2, `两个进程号相同的进程各留一份记录：${names.join('、')}`);
  for (const n of names) assert.match(n, /^spy\.4242-\d+-[0-9a-f]{8}\.json$/);
  const ids = names.map((n) => JSON.parse(readFileSync(join(base, n), 'utf8')).argv[2]).sort();
  assert.deepEqual(ids, ['first', 'second']);
});

test('验收①补充：临时 CLAUDE_CONFIG_DIR 放合成记忆，开启导入后能查看、能经钩子送达；关闭后不再送达、不再读取记忆内容', () => {
  requireDist();
  outputs.length = 0;
  const env = setupEnv('present', { withClaude: true });
  const memDir = join(env.claudeDir, 'projects', encodeClaudeProjectPath(env.ws), 'memory');
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, 'feedback_answer_first.md'), '---\nname: 合成外部记忆先回答\nmetadata:\n  type: feedback\n---\n\n用户提问时先回答再动手。\n\n**Why:** 合成样本\n\n**How to apply:** 用户最后一条是提问时\n');
  writeFileSync(join(memDir, 'MEMORY.md'), '# 索引\n');

  const on = runSidecarScript(env, `
  out.on = await rpc('external.setEnabled', { sourceId: 'claude', enabled: true });
  out.list = (await rpc('evolution.listMemories', { sourceType: 'external' })).items.map((m) => m.title);
`, { workspaceRoots: [env.ws] });
  assert.equal(on.on.source.counts.imported, 1);
  assert.ok(on.list.includes('合成外部记忆先回答'), '开启后在记忆台能查看');
  const delivered = runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: 'present-c1', rootConversationId: 'present-c1', invocationNum: 0, initialNumSteps: 1, workspacePaths: [env.ws], lastUserInput: '开始吧' });
  assert.ok(injected(delivered).includes('合成外部记忆先回答'), '开启后新会话开局补注能送达');

  // 关闭：此后的进程（Sidecar 一轮维护与立即同步、新会话的钩子）都不得读取 Claude 目录的内容
  const before = new Set(readdirSync(env.spyDir));
  const off = runSidecarScript(env, `
  out.off = await rpc('external.setEnabled', { sourceId: 'claude', enabled: false });
  out.run = await handle.runEvolutionMaintenanceOnce();
  out.sync = await rpc('external.syncNow', { sourceId: 'claude' });
`, { workspaceRoots: [env.ws] });
  assert.equal(off.off.enabled, false);
  const afterOff = runHook(env, 'PreInvocation', { hookEventName: 'PreInvocation', conversationId: 'present-c2', rootConversationId: 'present-c2', invocationNum: 0, initialNumSteps: 1, workspacePaths: [env.ws], lastUserInput: '开始吧' });
  assert.equal(injected(afterOff).includes('合成外部记忆先回答'), false, '关闭后不再送达');
  const offFiles = readdirSync(env.spyDir).filter((f) => f.endsWith('.json') && !before.has(f));
  assert.ok(offFiles.length >= 2, '关闭后的进程都挂了拦截');
  const offSpy = collectSpy(env, { files: offFiles });
  const contentReads = offSpy.claudeCalls.filter((c) => CONTENT_READ_RE.test(c.fn));
  assert.deepEqual(contentReads, [], `关闭后不再读取：${JSON.stringify(offSpy.claudeCalls.map((c) => c.fn))}`);
  const spy = collectSpy(env);
  assert.deepEqual(spy.writesOutside, [], `不得写临时目录之外：${JSON.stringify(spy.writesOutside.slice(0, 5))}`);
  assert.deepEqual(spy.realDirCalls, []);
  assert.deepEqual(spy.spawns.filter((s) => EXTERNAL_PROGRAM_RE.test(s.command)), []);
});
