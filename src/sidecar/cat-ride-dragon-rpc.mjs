/**
 * 猫猫骑龙（cat-ride-dragon）Sidecar RPC 处理器
 * - panel.catRideDragonDoctor：全异步派生 catdragon doctor（禁止阻塞 Sidecar 主事件循环，单并发互斥锁，15s 超时，全面脱敏）
 * - panel.catRideDragonRuns：只读异步读取 dragon-runs/index.json（或 state.json 兜底），严禁读取 events.jsonl，响应严格封顶 <= 512 KB
 * - 零第三方运行时依赖（仅 Node.js 内置模块与天工核心脱敏模块）
 */

import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { redactCredentialText, redactSensitiveText } from '../core/privacy-redact.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, getSettingsPath } from '../core/settings.mjs';
import { countsForRuns, createDragonRunReader, readBoundedJson } from './cat-ride-dragon-runs.mjs';
import { isExpiredPending } from '../../packages/cat-ride-dragon/src/store.mjs';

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

// Only fixed labels may cross the diagnostic boundary. A model name, executable
// basename or error message is user-controlled, even after credential redaction.
export function summarizeCatRideDragonForDiagnostics(settings) {
  const defaults = DEFAULT_SETTINGS.modules.catRideDragon;
  const crd = settings?.modules?.catRideDragon || {};
  const path = typeof crd.codexPath === 'string' ? crd.codexPath.trim().replace(/\\/g, '/') : '';
  const leaf = basename(path).toLowerCase();
  const safeName = /^codex(?:\.cmd|\.exe|\.ps1)?$/.test(leaf) ? leaf : '<CUSTOM>';
  const option = (key, allowed) => allowed.includes(crd[key]) ? crd[key] : defaults[key];
  const numeric = key => Number.isSafeInteger(crd[key]) ? crd[key] : defaults[key];
  return {
    schemaVersion: numeric('schemaVersion'),
    enabled: crd.enabled === true,
    autoInjectEnabled: crd.autoInjectEnabled === true,
    stopGuardEnabled: crd.stopGuardEnabled !== false,
    adapter: defaults.adapter,
    codexPath: !path ? defaults.codexPath : path.includes('/') ? '<LOCAL_PATH>/' + safeName : safeName,
    defaultModel: crd.defaultModel ? '<CONFIGURED>' : '',
    defaultReasoningEffort: option('defaultReasoningEffort', ['', 'low', 'medium', 'high', 'xhigh']),
    proxyMode: option('proxyMode', ['inherit_system', 'none']),
    defaultSandbox: option('defaultSandbox', ['workspace-write', 'read-only']),
    defaultWorkspaceMode: option('defaultWorkspaceMode', ['in-place', 'worktree', 'patch-only']),
    disableCodexMcp: crd.disableCodexMcp !== false,
    autoDeleteThreadOnClose: crd.autoDeleteThreadOnClose === true,
    extraDenyReadGlobsCount: Array.isArray(crd.extraDenyReadGlobs) ? crd.extraDenyReadGlobs.length : 0,
    timeoutSec: numeric('timeoutSec'),
    maxRounds: numeric('maxRounds'),
    maxDiffFiles: numeric('maxDiffFiles'),
    maxDiffLines: numeric('maxDiffLines'),
    runHygieneAudit: crd.runHygieneAudit !== false,
    syncBlueprint: crd.syncBlueprint === true
  };
}

// The cross-workspace card reports global switches. Never resolve policy from
// an untrusted path in a historical run or read the full synchronous catalog.
async function readSwitches(dataDir) {
  let settings;
  try {
    settings = await readBoundedJson(getSettingsPath(dataDir), 2 * 1024 * 1024);
  } catch (err) {
    if (err.code !== 'ENOENT') return null;
  }
  const crd = settings?.modules?.catRideDragon;
  const defaults = DEFAULT_SETTINGS.modules.catRideDragon;
  const bool = (v, fallback) => typeof v === 'boolean' ? v : fallback;
  return {
    globalEnabled: bool(settings?.enabled, DEFAULT_SETTINGS.enabled),
    moduleEnabled: bool(crd?.enabled, defaults.enabled),
    stopGuardEnabled: bool(crd?.stopGuardEnabled, defaults.stopGuardEnabled),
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

function runNumber(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min ? value : min;
}

function publicRow(entry, userName, now) {
  const rawName = typeof entry.workspaceName === 'string' ? entry.workspaceName : '';
  const leaf = basename(rawName.replace(/\\/g, '/')).trim().slice(0, 256);
  const name = redactDragonText(leaf, { currentUserName: userName }).replace(/[\x00-\x1f\x7f]/g, '');
  return {
    workspaceName: name.slice(0, 80) || '未命名工作区',
    status: entry.state,
    round: runNumber(entry.currentRound, 1),
    maxRounds: runNumber(entry.maxRounds ?? 3, 1),
    changedFilesCount: runNumber(entry.changedFileCount),
    durationMs: runNumber(entry.durationMs),
    archived: entry.archived || isExpiredPending(entry, now),
  };
}

function toSafeRunItem(entry, runsRoot, userName, now) {
  const { wsHash, runId } = entry;
  const redact = (s, limit) => typeof s === 'string' ? redactDragonText(s.slice(0, limit), { currentUserName: userName }) : '';
  return {
    ...publicRow(entry, userName, now),
    runId,
    wsHash: redact(wsHash, 128),
    workspaceMode: redact(entry.workspaceMode, 32) || 'in-place',
    sandbox: redact(entry.sandbox, 32) || 'workspace-write',
    updatedAt: redact(entry.updatedAt, 48),
    rollbackCommand: 'catdragon rollback --run ' + runId,
    artifactsDir: redact(entry.artifactsDir || join(runsRoot, wsHash, runId), 32768),
    summary: redact(entry.summary, 240),
    reason: redact(entry.reason, 120),
  };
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

  if (byteLen > MAX_RUNS_RESPONSE_BYTES) {
    let used = Buffer.byteLength(JSON.stringify({ ...payload, runs: [] }));
    payload.runs = [];
    for (const row of list) {
      used += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (used > MAX_RUNS_RESPONSE_BYTES) break;
      payload.runs.push(row);
    }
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

  const runsRoot = join(getPluginDataDir(dataDir), 'dragon-runs');
  const readRuns = createDragonRunReader(runsRoot, ctx.scanLimits);

  async function handleRuns(params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        ['summaryOnly', 'refresh'].some(k => params[k] !== undefined && typeof params[k] !== 'boolean')) {
      throw invalidParams('参数必须为对象，summaryOnly 与 refresh 须为布尔值。');
    }
    const summaryOnly = params.summaryOnly === true;
    const limit = Math.max(MIN_RUNS_LIMIT, Math.min(summaryOnly ? DEFAULT_RUNS_LIMIT : MAX_RUNS_LIMIT,
      Math.floor(Number(params.limit) || DEFAULT_RUNS_LIMIT)));
    const workspace = typeof params.workspaceKey === 'string' ? params.workspaceKey.trim() : '';
    const status = typeof params.status === 'string' && params.status !== 'all' ? params.status.trim() : '';
    const [snapshot, switches] = await Promise.all([
      readRuns(params.refresh === true), summaryOnly ? readSwitches(dataDir) : null,
    ]);
    const { entries, complete } = snapshot;
    const filtered = entries.filter(row => (!workspace || row.wsHash === workspace) && (!status || row.state === status));
    const now = Date.now();
    const user = resolveCurrentUserName();
    const page = filtered.slice(0, limit);
    if (summaryOnly) {
      const { total, running, pending } = countsForRuns({ entries: filtered, complete }, now);
      return capRunsPayloadSize(page.map(row => publicRow(row, user, now)), {
        summary: { switches, scope: workspace || status ? 'filtered' : 'all-local-workspaces', total, running, pending, complete },
        limit,
      });
    }
    return capRunsPayloadSize(page.map(row => toSafeRunItem(row, runsRoot, user, now)), {
      total: filtered.length, totalAll: entries.length, limit, complete,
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
    diagnostics: async () => countsForRuns(await readRuns(true)),
    dispatch
  };
}
