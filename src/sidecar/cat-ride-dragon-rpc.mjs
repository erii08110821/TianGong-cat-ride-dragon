/**
 * 猫猫骑龙（cat-ride-dragon）Sidecar RPC 处理器
 * - panel.catRideDragonDoctor：全异步派生 catdragon doctor（禁止阻塞 Sidecar 主事件循环，单并发互斥锁，15s 超时，全面脱敏）
 * - panel.catRideDragonRuns：只读异步读取 dragon-runs/index.json（或 state.json 兜底），严禁读取 events.jsonl，响应严格封顶 <= 512 KB
 * - 零第三方运行时依赖（仅 Node.js 内置模块与天工核心脱敏模块）
 */

import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { redactCredentialText, redactSensitiveText } from '../core/privacy-redact.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir } from '../core/settings.mjs';

const execFileAsync = promisify(execFile);

export const CAT_RIDE_DRAGON_RPC_METHODS = Object.freeze([
  'panel.catRideDragonDoctor',
  'panel.catRideDragonRuns'
]);

const METHOD_SET = new Set(CAT_RIDE_DRAGON_RPC_METHODS);

const DOCTOR_TIMEOUT_MS = 15_000;
const DOCTOR_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_RUNS_LIMIT = 20;
const MIN_RUNS_LIMIT = 1;
const MAX_RUNS_LIMIT = 50;
const MAX_RUNS_RESPONSE_BYTES = 512 * 1024;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,16}[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const OPENAI_ENV_RE = /\bOPENAI_API_KEY\s*[:=]\s*[^\s"'`]+/gi;

function resolveCurrentUserName() {
  try {
    return userInfo().username || process.env.USERNAME || process.env.USER || '';
  } catch {
    return process.env.USERNAME || process.env.USER || '';
  }
}

/**
 * 对猫猫骑龙输出文本执行多层脱敏（凭据、Token、邮箱、会话 URI、Bidi 控制符与个人绝对路径）
 */
export function redactDragonText(rawText, { currentUserName = resolveCurrentUserName() } = {}) {
  if (rawText === null || rawText === undefined) return '';
  const step1 = redactCredentialText(String(rawText));
  const step2 = redactSensitiveText(step1, { currentUserName });
  const step3 = step2
    .replace(BEARER_RE, 'Bearer <REDACTED>')
    .replace(JWT_RE, '<REDACTED_TOKEN>')
    .replace(OPENAI_ENV_RE, 'OPENAI_API_KEY=<REDACTED>');
  return step3.includes('@') ? step3.replace(EMAIL_RE, '<REDACTED_EMAIL>') : step3;
}

function redactLocalPathDisplay(rawPath, opts = {}) {
  const clean = redactDragonText(String(rawPath || '').trim(), opts);
  if (!clean) return '';
  if (clean.startsWith('<USER_HOME>') || clean.startsWith('<LOCAL_PATH>')) {
    return clean;
  }
  const hasSep = clean.includes('/') || clean.includes('\\');
  if (!hasSep) return clean;
  const normalized = clean.replace(/\\/g, '/');
  const leaf = basename(normalized) || '';
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/')) {
    return leaf ? `<LOCAL_PATH>/${leaf}` : '<LOCAL_PATH>';
  }
  return clean;
}

/**
 * 供诊断包导出的脱敏摘要（隐藏用户主目录与自定义本地路径前缀、清除任何意外凭据）
 */
export function summarizeCatRideDragonForDiagnostics(settings) {
  const defaults = DEFAULT_SETTINGS.modules.catRideDragon;
  const crd = settings?.modules?.catRideDragon && typeof settings.modules.catRideDragon === 'object'
    ? settings.modules.catRideDragon
    : {};
  const userName = resolveCurrentUserName();
  const globs = Array.isArray(crd.extraDenyReadGlobs) ? crd.extraDenyReadGlobs : [];

  return {
    schemaVersion: Number(crd.schemaVersion ?? defaults.schemaVersion),
    enabled: Boolean(crd.enabled),
    autoInjectEnabled: Boolean(crd.autoInjectEnabled),
    stopGuardEnabled: crd.stopGuardEnabled !== false,
    adapter: redactDragonText(crd.adapter || defaults.adapter, { currentUserName: userName }),
    codexPath: redactLocalPathDisplay(crd.codexPath || defaults.codexPath, { currentUserName: userName }),
    defaultModel: redactDragonText(crd.defaultModel ?? defaults.defaultModel, { currentUserName: userName }),
    defaultReasoningEffort: String(crd.defaultReasoningEffort ?? defaults.defaultReasoningEffort),
    proxyMode: String(crd.proxyMode || defaults.proxyMode),
    defaultSandbox: String(crd.defaultSandbox || defaults.defaultSandbox),
    defaultWorkspaceMode: String(crd.defaultWorkspaceMode || defaults.defaultWorkspaceMode),
    disableCodexMcp: crd.disableCodexMcp !== false,
    autoDeleteThreadOnClose: Boolean(crd.autoDeleteThreadOnClose),
    extraDenyReadGlobsCount: globs.length,
    timeoutSec: Number(crd.timeoutSec ?? defaults.timeoutSec),
    maxRounds: Number(crd.maxRounds ?? defaults.maxRounds),
    maxDiffFiles: Number(crd.maxDiffFiles ?? defaults.maxDiffFiles),
    maxDiffLines: Number(crd.maxDiffLines ?? defaults.maxDiffLines),
    runHygieneAudit: crd.runHygieneAudit !== false,
    syncBlueprint: Boolean(crd.syncBlueprint)
  };
}

function defaultPluginRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../..');
}

async function resolveCliEntryPath(pluginRoot) {
  const root = pluginRoot || defaultPluginRoot();
  const distPath = resolve(root, 'dist', 'catdragon-cli.mjs');
  try {
    await access(distPath);
    return distPath;
  } catch {
    return resolve(root, 'src', 'cli', 'catdragon-cli.mjs');
  }
}

function normalizeLoginStatus(rawStatus, loggedInFlag) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'logged_in' || s === 'logged-in' || s === 'authenticated') return 'logged_in';
  if (s === 'not_logged_in' || s === 'not-logged-in' || s === 'logged_out' || s === 'unauthenticated') {
    return 'not_logged_in';
  }
  if (loggedInFlag === true) return 'logged_in';
  if (loggedInFlag === false && s === 'not_logged_in') return 'not_logged_in';
  return 'unknown';
}

function normalizeGuidanceList(raw, codexFound, loginStatus, userName) {
  const items = [];
  const seen = new Set();
  const pushItem = (text) => {
    const clean = redactDragonText(String(text || '').trim(), { currentUserName: userName });
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    items.push(clean);
  };

  if (Array.isArray(raw?.guidance)) {
    for (const g of raw.guidance) pushItem(g);
  }
  if (Array.isArray(raw?.remediation)) {
    for (const r of raw.remediation) pushItem(r);
  }
  if (!codexFound && items.length === 0) {
    pushItem('npm install -g @openai/codex');
  }
  if (codexFound && loginStatus !== 'logged_in' && items.length === 0) {
    pushItem('codex login');
  }
  return items.slice(0, 12);
}

function parseDoctorJsonFromOutput(stdoutText) {
  const trimmed = String(stdoutText || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeDoctorResponse(raw, settings, userName) {
  const crdSettings = settings?.modules?.catRideDragon || DEFAULT_SETTINGS.modules.catRideDragon;
  const codexFound = typeof raw?.codexFound === 'boolean'
    ? raw.codexFound
    : Boolean(raw?.codex?.ok);
  const loginStatus = normalizeLoginStatus(raw?.loginStatus, raw?.loggedIn);
  const warnings = Array.isArray(raw?.warnings)
    ? raw.warnings.map((w) => redactDragonText(w, { currentUserName: userName })).filter(Boolean).slice(0, 12)
    : [];
  const guidance = normalizeGuidanceList(raw, codexFound, loginStatus, userName);
  const rawError = raw?.error || (!raw?.ok && raw?.message ? raw.message : '');

  return {
    ok: Boolean(raw?.ok),
    busy: false,
    checkedAt: typeof raw?.checkedAt === 'string' && raw.checkedAt ? raw.checkedAt : new Date().toISOString(),
    nodeVersion: redactDragonText(raw?.nodeVersion ?? raw?.node?.version ?? process.version, { currentUserName: userName }),
    gitVersion: redactDragonText(raw?.gitVersion ?? raw?.git?.version ?? '', { currentUserName: userName }),
    codexVersion: redactDragonText(raw?.codexVersion ?? raw?.codex?.version ?? '', { currentUserName: userName }),
    codexFound,
    loginStatus,
    windowsSandbox: redactDragonText(
      raw?.windowsSandbox ?? raw?.whitelist?.windowsSandbox ?? '',
      { currentUserName: userName }
    ),
    proxyMode: redactDragonText(
      raw?.proxyMode || crdSettings.proxyMode || 'inherit_system',
      { currentUserName: userName }
    ),
    guidance,
    warnings,
    ...(rawError ? { error: redactDragonText(rawError, { currentUserName: userName }) } : {})
  };
}

function normalizeWorkspaceName(rawName, wsHash, userName) {
  const clean = redactDragonText(String(rawName || '').trim(), { currentUserName: userName });
  if (clean) return clean.slice(0, 80);
  if (wsHash) return String(wsHash).slice(0, 12);
  return '未命名工作区';
}

function toSafeRunItem(entry, runsRoot, userName) {
  if (!entry || typeof entry !== 'object') return null;
  const rawRunId = String(entry.runId || '').trim();
  if (!SAFE_RUN_ID_RE.test(rawRunId)) return null;
  const wsHash = String(entry.wsHash || entry.workspaceKey || '').trim();
  const status = String(entry.state || entry.status || 'UNKNOWN').trim() || 'UNKNOWN';
  const round = Number.isFinite(Number(entry.currentRound ?? entry.round))
    ? Math.max(1, Math.floor(Number(entry.currentRound ?? entry.round)))
    : 1;
  const maxRounds = Number.isFinite(Number(entry.maxRounds))
    ? Math.max(1, Math.floor(Number(entry.maxRounds)))
    : 3;
  const changedFilesCount = Number.isFinite(Number(entry.changedFileCount ?? entry.changedFilesCount))
    ? Math.max(0, Math.floor(Number(entry.changedFileCount ?? entry.changedFilesCount)))
    : 0;
  const durationMs = Number.isFinite(Number(entry.durationMs))
    ? Math.max(0, Math.round(Number(entry.durationMs)))
    : 0;
  const rawArtifactsDir = typeof entry.artifactsDir === 'string' && entry.artifactsDir.trim()
    ? entry.artifactsDir.trim()
    : (wsHash ? join(runsRoot, wsHash, rawRunId) : '');

  return {
    runId: rawRunId,
    wsHash: redactDragonText(wsHash, { currentUserName: userName }),
    workspaceName: normalizeWorkspaceName(entry.workspaceName, wsHash, userName),
    round,
    maxRounds,
    status,
    workspaceMode: String(entry.workspaceMode || 'in-place'),
    sandbox: String(entry.sandbox || 'workspace-write'),
    changedFilesCount,
    durationMs,
    updatedAt: String(entry.updatedAt || entry.createdAt || ''),
    rollbackCommand: `catdragon rollback --run ${rawRunId}`,
    artifactsDir: redactDragonText(rawArtifactsDir, { currentUserName: userName }),
    summary: redactDragonText(String(entry.summary || entry.lastSummary || '').slice(0, 240), {
      currentUserName: userName
    }),
    reason: redactDragonText(String(entry.reason || '').slice(0, 120), { currentUserName: userName }),
    archived: Boolean(entry.archived)
  };
}

async function readRunsFromDiskAsync(runsRoot) {
  const indexPath = join(runsRoot, 'index.json');
  try {
    const rawIndex = await readFile(indexPath, 'utf8');
    const parsed = JSON.parse(rawIndex.replace(/^\uFEFF/, ''));
    if (parsed && Array.isArray(parsed.runs)) {
      return parsed.runs;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // 索引损坏或不可读时降级为只读扫描各运行目录的 state.json
    }
  }

  let wsEntries;
  try {
    wsEntries = await readdir(runsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const collected = [];
  for (const wsEnt of wsEntries) {
    if (!wsEnt.isDirectory()) continue;
    const wsHash = wsEnt.name;
    const wsDir = join(runsRoot, wsHash);
    let runEntries;
    try {
      runEntries = await readdir(wsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const runEnt of runEntries) {
      if (!runEnt.isDirectory() || !SAFE_RUN_ID_RE.test(runEnt.name)) continue;
      // 严禁读取 events.jsonl / *-events.jsonl：仅只读 state.json 紧凑状态元数据
      const statePath = join(wsDir, runEnt.name, 'state.json');
      try {
        const stateRaw = await readFile(statePath, 'utf8');
        const st = JSON.parse(stateRaw.replace(/^\uFEFF/, ''));
        if (st && typeof st === 'object') {
          collected.push({ ...st, wsHash: st.wsHash || wsHash });
        }
      } catch {
        // 忽略缺失或损坏的单个 state.json
      }
    }
  }

  collected.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return collected;
}

function capRunsPayloadSize(runs, meta) {
  let truncated = false;
  let list = runs.slice();
  let payload = { ok: true, runs: list, ...meta, truncated };
  let byteLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');

  if (byteLen > MAX_RUNS_RESPONSE_BYTES) {
    truncated = true;
    list = list.map((item) => ({ ...item, summary: '', reason: '' }));
    payload = { ok: true, runs: list, ...meta, truncated };
    byteLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  }

  while (byteLen > MAX_RUNS_RESPONSE_BYTES && list.length > 0) {
    truncated = true;
    list.pop();
    payload = { ok: true, runs: list, ...meta, truncated };
    byteLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  }

  return payload;
}

/**
 * 创建猫猫骑龙 RPC 处理器（供 cdp-bridge 挂载）
 */
export function createCatRideDragonRpc(ctx = {}) {
  const {
    dataDir,
    pluginRoot,
    getSettings,
    runDoctorAsync,
    createInvalidParamsError
  } = ctx;

  let doctorInFlight = false;

  function invalidParams(msg) {
    if (typeof createInvalidParamsError === 'function') {
      return createInvalidParamsError(msg);
    }
    const err = new Error(msg);
    err.code = 'INVALID_PARAMS';
    err.status = 400;
    return err;
  }

  async function handleDoctor(params = {}) {
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      throw invalidParams('参数必须为对象。');
    }

    if (doctorInFlight) {
      return {
        ok: false,
        busy: true,
        checkedAt: new Date().toISOString(),
        error: '环境自检正在进行中，请稍候完成后重试。',
        guidance: []
      };
    }

    doctorInFlight = true;
    const userName = resolveCurrentUserName();
    try {
      const resolvedDataDir = getPluginDataDir(dataDir);
      const settings = typeof getSettings === 'function' ? getSettings() : null;
      const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
      const cliPath = await resolveCliEntryPath(pluginRoot);

      if (typeof runDoctorAsync === 'function') {
        const raw = await runDoctorAsync({
          dataDir: resolvedDataDir,
          cliPath,
          workspaceRoot,
          settings
        });
        return normalizeDoctorResponse(raw || {}, settings, userName);
      }

      const args = [cliPath, 'doctor', '--data-dir', resolvedDataDir, '--json'];
      if (workspaceRoot) {
        args.push('--workspace', workspaceRoot);
      }

      let rawJson = null;
      let execError = '';
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, args, {
          timeout: DOCTOR_TIMEOUT_MS,
          windowsHide: true,
          shell: false,
          maxBuffer: DOCTOR_MAX_BUFFER_BYTES
        });
        rawJson = parseDoctorJsonFromOutput(stdout) || parseDoctorJsonFromOutput(stderr);
        if (!rawJson) {
          execError = stderr || 'Doctor 命令未返回有效的 JSON 结果。';
        }
      } catch (err) {
        rawJson = parseDoctorJsonFromOutput(err?.stdout) || parseDoctorJsonFromOutput(err?.stderr);
        if (!rawJson) {
          if (err?.killed || err?.signal === 'SIGTERM') {
            execError = '环境自检超时（15 秒），请检查本机 Codex CLI 响应或代理设置。';
          } else {
            execError = err?.stderr || err?.message || '无法启动 catdragon doctor 自检子进程。';
          }
        }
      }

      if (rawJson && typeof rawJson === 'object') {
        return normalizeDoctorResponse(rawJson, settings, userName);
      }

      return normalizeDoctorResponse({
        ok: false,
        checkedAt: new Date().toISOString(),
        nodeVersion: process.version,
        gitVersion: '',
        codexVersion: '',
        codexFound: false,
        loginStatus: 'unknown',
        windowsSandbox: '',
        proxyMode: settings?.modules?.catRideDragon?.proxyMode || 'inherit_system',
        guidance: ['确认已构建 dist/catdragon-cli.mjs 且本机已安装 @openai/codex。'],
        error: execError
      }, settings, userName);
    } finally {
      doctorInFlight = false;
    }
  }

  async function handleRuns(params = {}) {
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      throw invalidParams('参数必须为对象。');
    }

    const rawLimit = params?.limit;
    const limit = rawLimit === undefined || rawLimit === null || rawLimit === ''
      ? DEFAULT_RUNS_LIMIT
      : Math.max(MIN_RUNS_LIMIT, Math.min(MAX_RUNS_LIMIT, Math.floor(Number(rawLimit) || DEFAULT_RUNS_LIMIT)));

    const workspaceKey = typeof params?.workspaceKey === 'string' ? params.workspaceKey.trim() : '';
    const statusFilter = typeof params?.status === 'string' ? params.status.trim() : '';

    const resolvedDataDir = getPluginDataDir(dataDir);
    const runsRoot = join(resolvedDataDir, 'dragon-runs');
    const userName = resolveCurrentUserName();

    const rawEntries = await readRunsFromDiskAsync(runsRoot);
    const normalized = rawEntries
      .map((entry) => toSafeRunItem(entry, runsRoot, userName))
      .filter(Boolean);

    const filtered = normalized.filter((item) => {
      if (workspaceKey && item.wsHash !== workspaceKey) return false;
      if (statusFilter && statusFilter !== 'all' && item.status !== statusFilter) return false;
      return true;
    });

    const sliced = filtered.slice(0, limit);
    return capRunsPayloadSize(sliced, {
      total: filtered.length,
      totalAll: normalized.length,
      limit
    });
  }

  async function dispatch(method, params = {}) {
    if (method === 'panel.catRideDragonDoctor') {
      return handleDoctor(params);
    }
    if (method === 'panel.catRideDragonRuns') {
      return handleRuns(params);
    }
    const err = new Error(`不支持的猫猫骑龙方法：${String(method)}`);
    err.code = 'UNKNOWN_METHOD';
    err.status = 400;
    throw err;
  }

  return {
    handles: (method) => METHOD_SET.has(method),
    dispatch
  };
}
