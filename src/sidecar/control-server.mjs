/**
 * 天工（TianGong）Sidecar 本地环回控制 HTTP API 服务端（零第三方依赖）
 * - 强制绑定 127.0.0.1，全路由执行 Bearer Token + crypto.timingSafeEqual 常量时间鉴权（fail-closed）
 * - 请求体上限保护（512 KB），严控 URL/文件打开安全边界（禁止 shell: true）
 */

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { loadSettings } from '../core/settings.mjs';
import { assertSafeServerInput, inspectServerPayload } from '../modules/dev-servers/credentials.mjs';
import {
  deleteServerConfig,
  ensureServerConfigFile,
  saveServerGroups,
  upsertServerConfig
} from '../modules/dev-servers/config.mjs';
import {
  findPortOwner,
  killPortOwner,
  killProcessTree
} from '../modules/dev-servers/ports.mjs';
import {
  configureLaunchers,
  getLauncherStatus,
  manualLaunchCommand,
  restoreLaunchers,
  scheduleRelaunchWithDebugPort,
  verifyRelaunchStarted
} from './cdp-launcher.mjs';

const SIDECAR_ID = 'tiangong-bridge';
const MAX_BODY_BYTES = 512 * 1024;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.29.1';

function createCodedError(message, code, status = 400, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  Object.assign(err, extra);
  return err;
}

/**
 * 使用常量时间比对校验 Authorization: Bearer <token> 请求头（fail-closed）
 */
export function verifyBearerToken(authHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) return false;
  if (typeof authHeader !== 'string' || !authHeader) return false;
  const match = authHeader.match(/^Bearer ([^\s]+)$/);
  if (!match) return false;
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * 严格校验本机环回预览 URL：仅放行 http/https、环回主机、无凭据与控制字符
 */
export function validateOpenUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw createCodedError('预览地址 url 必须是字符串。', 'INVALID_URL', 400);
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    throw createCodedError('预览地址 url 包含非法控制字符。', 'INVALID_URL', 400);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw createCodedError('预览地址 url 不能为空。', 'INVALID_URL', 400);
  }
  if (/\s/.test(trimmed)) {
    throw createCodedError('预览地址 url 不允许包含空白字符。', 'INVALID_URL', 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createCodedError(`预览地址 url 格式无效：${trimmed}`, 'INVALID_URL', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createCodedError(`预览地址 url 仅允许 http 或 https 协议：${parsed.protocol}`, 'INVALID_URL', 400);
  }
  if (parsed.username || parsed.password) {
    throw createCodedError('预览地址 url 不允许包含用户名或密码凭据。', 'INVALID_URL', 400);
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw createCodedError('预览地址 url 仅允许本机环回主机（localhost / 127.0.0.1 / [::1]）。', 'INVALID_URL', 400);
  }
  assertSafeServerInput(trimmed);

  return {
    url: trimmed,
    href: parsed.href
  };
}

function spawnDetachedSafe(command, args) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false
  });
  child.on('error', () => {
    // 系统打开器进程异常不向上抛出未捕获错误
  });
  child.unref();
}

function defaultOpenUrl(href, platform = process.platform) {
  if (platform === 'win32') {
    spawnDetachedSafe('rundll32.exe', ['url.dll,FileProtocolHandler', href]);
    return;
  }
  if (platform === 'darwin') {
    spawnDetachedSafe('open', [href]);
    return;
  }
  spawnDetachedSafe('xdg-open', [href]);
}

function defaultOpenFile(filePath, platform = process.platform) {
  if (platform === 'win32') {
    spawnDetachedSafe('explorer.exe', [filePath]);
    return;
  }
  if (platform === 'darwin') {
    spawnDetachedSafe('open', [filePath]);
    return;
  }
  spawnDetachedSafe('xdg-open', [filePath]);
}

/**
 * 校验并调用系统默认浏览器打开本机环回 URL（严格 shell: false）
 */
export async function openUrlInBrowser(rawUrl, options = {}) {
  const { url, href } = validateOpenUrl(rawUrl);
  if (typeof options.openUrlFn === 'function') {
    await options.openUrlFn(url, href);
  } else {
    defaultOpenUrl(href, options.platform || process.platform);
  }
  return { opened: true, url };
}

/**
 * 严格校验外部链接：仅放行安全 https（或本机环回 http）且禁止控制字符、空白、凭据与引号
 */
export function validateExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw createCodedError('外部链接 url 必须是字符串。', 'INVALID_URL', 400);
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl) || /["'`]/.test(rawUrl)) {
    throw createCodedError('外部链接 url 包含非法字符。', 'INVALID_URL', 400);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw createCodedError('外部链接 url 不能为空或包含空白字符。', 'INVALID_URL', 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createCodedError(`外部链接 url 格式无效：${trimmed}`, 'INVALID_URL', 400);
  }

  if (parsed.username || parsed.password) {
    throw createCodedError('外部链接 url 不允许包含用户名或密码凭据。', 'INVALID_URL', 400);
  }

  const host = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && ALLOWED_LOOPBACK_HOSTS.has(host);
  if (!isHttps && !isLoopbackHttp) {
    throw createCodedError(`外部链接仅允许 https 协议或本机环回 http：${parsed.protocol}`, 'INVALID_URL', 400);
  }

  return {
    url: trimmed,
    href: parsed.href
  };
}

/**
 * 校验并调用系统默认浏览器打开安全外部链接（用于仓库、Release 页等，严格 shell: false）
 */
export async function openExternalUrlInBrowser(rawUrl, options = {}) {
  const { url, href } = validateExternalUrl(rawUrl);
  if (typeof options.openUrlFn === 'function') {
    await options.openUrlFn(url, href);
  } else {
    defaultOpenUrl(href, options.platform || process.platform);
  }
  return { opened: true, url };
}

/**
 * 定位并调用系统关联应用打开项目 launch.json 或本机私密配置文件（缺失时按需初始化空合法模板）
 */
export async function openConfigFile(workspaceRoot, source = 'launch.json', options = {}) {
  const resolvedSource = source === undefined || source === null || source === ''
    ? 'launch.json'
    : String(source).trim();
  if (resolvedSource !== 'launch.json' && resolvedSource !== 'private') {
    throw createCodedError(`不支持的配置来源：${resolvedSource}`, 'INVALID_SOURCE', 400);
  }

  let targetPath;
  try {
    targetPath = ensureServerConfigFile(workspaceRoot, resolvedSource, options.dataDir);
  } catch (err) {
    if (err?.code === 'SENSITIVE_SERVER_CONFIG') throw err;
    throw createCodedError(err?.message || '配置文件路径无效。', 'INVALID_PATH', 400);
  }

  if (typeof options.openFileFn === 'function') {
    await options.openFileFn(targetPath, resolvedSource);
  } else {
    defaultOpenFile(targetPath, options.platform || process.platform);
  }
  return { opened: true, path: targetPath };
}

function sendJson(res, statusCode, payload, req = null) {
  if (res.writableEnded) return;
  const body = JSON.stringify(statusCode >= 400 ? inspectServerPayload(payload).value : payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store'
  };
  if (statusCode === 413) {
    headers.Connection = 'close';
    if (req) {
      res.once('finish', () => {
        req.socket?.destroy();
      });
    }
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function sendServerJson(res, payload) {
  sendJson(res, 200, inspectServerPayload(payload).value);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finishError(createCodedError('请求体大小超过 512 KB 限制', 'PAYLOAD_TOO_LARGE', 413));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolvePromise({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolvePromise({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        rejectPromise(createCodedError('请求体必须为合法 JSON', 'INVALID_JSON', 400));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        rejectPromise(createCodedError('请求体必须为 JSON 对象', 'INVALID_BODY', 400));
        return;
      }
      resolvePromise(parsed);
    });

    req.on('error', (err) => {
      finishError(createCodedError(err?.message || '读取请求体失败', 'BODY_READ_ERROR', 400));
    });
  });
}

function mapErrorStatus(err) {
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
    return err.status;
  }
  switch (err?.code) {
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
    case 'PROTECTED_PROCESS':
      return 403;
    case 'SERVER_NOT_FOUND':
    case 'GROUP_NOT_FOUND':
    case 'NOT_FOUND':
    case 'PORT_NOT_OCCUPIED':
    case 'UNKNOWN_METHOD':
      return 404;
    case 'PORT_IN_USE':
    case 'PORT_OWNER_CHANGED':
    case 'EXCLUSIVE_LOCK':
      return 409;
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'KILL_FAILED':
    case 'INTERNAL_ERROR':
      return 500;
    case 'RPC_UNAVAILABLE':
      return 501;
    case 'ATTACHED_UNREACHABLE':
      return 502;
    default:
      return 400;
  }
}

function parseStrictPort(rawPort) {
  const port = typeof rawPort === 'number'
    ? rawPort
    : (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort.trim()) : NaN);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw createCodedError('端口号 port 必须为 1..65535 之间的整数。', 'INVALID_PORT', 400);
  }
  return port;
}

function parseStrictPid(rawPid, fieldName) {
  const pid = typeof rawPid === 'number'
    ? rawPid
    : (typeof rawPid === 'string' && /^\d+$/.test(rawPid.trim()) ? Number(rawPid.trim()) : NaN);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw createCodedError(`参数 ${fieldName} 必须为正整数。`, 'INVALID_PID', 400);
  }
  return pid;
}

/**
 * 查询端口占用者并归一化返回字段（同时兼容 commandLine 与 commandSummary）
 */
export async function lookupPortOwner(rawPort, { supervisor, findPortOwnerFn } = {}) {
  const port = parseStrictPort(rawPort);
  const lookupFn = typeof findPortOwnerFn === 'function'
    ? findPortOwnerFn
    : (typeof supervisor?.diagnosePortConflict === 'function'
      ? (p) => supervisor.diagnosePortConflict(p)
      : findPortOwner);
  const rawOwner = await lookupFn(port);
  const owner = rawOwner
    ? {
      port: Number(rawOwner.port || port),
      pid: Number(rawOwner.pid),
      processName: String(rawOwner.processName || ''),
      commandLine: String(rawOwner.commandLine ?? rawOwner.commandSummary ?? ''),
      commandSummary: String(rawOwner.commandSummary ?? rawOwner.commandLine ?? '')
    }
    : null;
  return {
    ok: true,
    found: Boolean(owner),
    port,
    ...(owner
      ? {
        pid: owner.pid,
        processName: owner.processName,
        commandLine: owner.commandLine,
        commandSummary: owner.commandSummary
      }
      : {}),
    owner
  };
}

/**
 * 统一执行端口占用清理校验与重试启动（供控制面 HTTP 路由与桥接 RPC 共用）
 */
export async function executeKillPortOwner(
  body = {},
  { supervisor, findPortOwnerFn, killPortOwnerFn, killProcessTreeFn } = {}
) {
  const port = parseStrictPort(body.port);
  const pid = parseStrictPid(body.pid, 'pid');
  if (body.confirmPid === undefined || body.confirmPid === null || body.confirmPid === '') {
    throw createCodedError('必须显式提供 confirmPid 完成防 TOCTOU 二次确认。', 'PID_MISMATCH', 400);
  }
  const confirmPid = parseStrictPid(body.confirmPid, 'confirmPid');
  if (pid !== confirmPid) {
    throw createCodedError('确认 PID 与目标 PID 不一致，已拒绝终止操作。', 'PID_MISMATCH', 400);
  }
  if (confirmPid < 100) {
    throw createCodedError(`拒绝终止系统保留低位进程（PID ${confirmPid}）。`, 'PROTECTED_PROCESS', 403);
  }
  if (
    confirmPid === process.pid ||
    (Number.isInteger(process.ppid) && process.ppid > 0 && confirmPid === process.ppid)
  ) {
    throw createCodedError(`拒绝终止当前或父级宿主进程（PID ${confirmPid}）。`, 'PROTECTED_PROCESS', 403);
  }

  const hasRetryTarget = Boolean(
    typeof body.workspaceRoot === 'string' &&
    body.workspaceRoot.trim() &&
    typeof body.name === 'string' &&
    body.name.trim()
  );
  const shouldRetry = body.retryStart !== false && hasRetryTarget;

  let outcome;
  if (
    typeof supervisor?.killPortOwnerAndRetry === 'function' &&
    !findPortOwnerFn &&
    !killPortOwnerFn &&
    !killProcessTreeFn
  ) {
    outcome = await supervisor.killPortOwnerAndRetry({
      workspaceRoot: typeof body.workspaceRoot === 'string' ? body.workspaceRoot : '',
      name: typeof body.name === 'string' ? body.name : '',
      port,
      pid,
      confirmPid,
      retryStart: shouldRetry,
      waitForReady: body.waitForReady !== false,
      timeoutSec: body.timeoutSec,
      ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? { env: body.env } : {})
    });
  } else {
    const killFn = typeof killPortOwnerFn === 'function' ? killPortOwnerFn : killPortOwner;
    const killRes = await killFn({
      port,
      pid,
      confirmPid,
      findPortOwnerFn: typeof findPortOwnerFn === 'function' ? findPortOwnerFn : findPortOwner,
      killProcessTreeFn: typeof killProcessTreeFn === 'function' ? killProcessTreeFn : killProcessTree
    });
    if (!killRes?.ok) {
      outcome = { ...killRes, retried: false };
    } else if (shouldRetry && typeof supervisor?.startServer === 'function') {
      try {
        const startRes = await supervisor.startServer(body.workspaceRoot, body.name.trim(), {
          waitForReady: body.waitForReady !== false,
          timeoutSec: body.timeoutSec,
          ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? { env: body.env } : {})
        });
        outcome = {
          ok: true,
          killed: true,
          port,
          pid: killRes.pid ?? confirmPid,
          processName: killRes.processName || '',
          retried: true,
          server: startRes.server,
          ready: startRes.ready,
          url: startRes.url,
          recentLogs: startRes.recentLogs
        };
      } catch (err) {
        outcome = {
          ok: false,
          killed: true,
          retried: true,
          port,
          pid: killRes.pid ?? confirmPid,
          processName: killRes.processName || '',
          code: err?.code || 'RETRY_START_FAILED',
          error: err?.message || '清理端口后重启服务失败',
          ...(err?.portOwner ? { portOwner: err.portOwner } : {})
        };
      }
    } else {
      outcome = {
        ok: true,
        killed: true,
        port,
        pid: killRes.pid ?? confirmPid,
        processName: killRes.processName || '',
        retried: false
      };
    }
  }

  if (!outcome?.ok) {
    throw createCodedError(
      outcome?.error || '终止占端口进程失败。',
      outcome?.code || 'KILL_FAILED',
      null,
      {
        port,
        ...(outcome?.current ? { current: outcome.current } : {}),
        ...(outcome?.portOwner ? { portOwner: outcome.portOwner } : {})
      }
    );
  }

  return outcome;
}

/**
 * 创建天工 Sidecar 本地环回控制 HTTP 服务器
 */
export function createControlServer(options = {}) {
  const token = typeof options.token === 'string' && options.token
    ? options.token
    : randomBytes(24).toString('hex');
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const dataDir = options.dataDir;
  const supervisor = options.supervisor;
  if (!supervisor) {
    throw new Error('createControlServer 缺少 supervisor 实例。');
  }

  const getCdpStatus = typeof options.getCdpStatus === 'function'
    ? options.getCdpStatus
    : () => ({
      connected: false,
      attachedWindows: 0,
      everConnected: false,
      lastError: '',
      portFile: ''
    });

  const getLauncherStatusFn = typeof options.getLauncherStatusFn === 'function'
    ? options.getLauncherStatusFn
    : getLauncherStatus;

  const getSettingsEnabled = typeof options.getSettingsEnabled === 'function'
    ? options.getSettingsEnabled
    : () => {
      const s = loadSettings({ dataDir });
      return Boolean(s?.enabled && s?.modules?.devServers?.enabled && s?.modules?.devServers?.overviewPanelEnabled);
    };

  const onReloadSettings = typeof options.onReloadSettings === 'function'
    ? options.onReloadSettings
    : async () => getSettingsEnabled();

  const onWorkspaceChanged = typeof options.onWorkspaceChanged === 'function'
    ? options.onWorkspaceChanged
    : () => {};

  const onRequestStop = typeof options.onRequestStop === 'function'
    ? options.onRequestStop
    : async () => {};

  const onRpc = typeof options.onRpc === 'function'
    ? options.onRpc
    : null;

  const findPortOwnerFn = typeof options.findPortOwnerFn === 'function'
    ? options.findPortOwnerFn
    : null;

  const killPortOwnerFn = typeof options.killPortOwnerFn === 'function'
    ? options.killPortOwnerFn
    : null;

  const killProcessTreeFn = typeof options.killProcessTreeFn === 'function'
    ? options.killProcessTreeFn
    : null;

  const cdpActions = {
    configureLaunchers: options.cdpActions?.configureLaunchers || configureLaunchers,
    restoreLaunchers: options.cdpActions?.restoreLaunchers || restoreLaunchers,
    manualLaunchCommand: options.cdpActions?.manualLaunchCommand || manualLaunchCommand,
    scheduleRelaunchWithDebugPort: options.cdpActions?.scheduleRelaunchWithDebugPort || scheduleRelaunchWithDebugPort,
    verifyRelaunchStarted: options.cdpActions?.verifyRelaunchStarted || verifyRelaunchStarted
  };

  const openUrlFn = options.openUrlFn;
  const openFileFn = options.openFileFn;
  const maxBodyBytes = Number.isInteger(options.maxBodyBytes) && options.maxBodyBytes > 0
    ? options.maxBodyBytes
    : MAX_BODY_BYTES;

  let stopTriggered = false;

  function computeRunningCount() {
    const runningList = typeof supervisor.listAllRunning === 'function'
      ? supervisor.listAllRunning()
      : [];
    const active = runningList.filter(
      (item) => item && (
        item.status === 'running' ||
        item.status === 'starting' ||
        item.status === 'stopping' ||
        item.status === 'attached'
      )
    ).length;
    if (active === 0 && typeof supervisor.hasRunningServers === 'function' && supervisor.hasRunningServers()) {
      return 1;
    }
    return active;
  }

  function triggerStopOnce() {
    if (stopTriggered) return;
    stopTriggered = true;
    setImmediate(() => {
      Promise.resolve(onRequestStop()).catch(() => {
        // 停机回调异常不向上抛未捕获拒绝
      });
    });
  }

  async function handleRequest(req, res) {
    if (!verifyBearerToken(req.headers.authorization, token)) {
      sendJson(res, 401, {
        error: '未授权的环回控制面请求',
        code: 'UNAUTHORIZED'
      });
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: '请求路径格式无效', code: 'INVALID_REQUEST' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const pathname = urlObj.pathname;

    try {
      if (pathname === '/health') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: '不支持的请求方法', code: 'METHOD_NOT_ALLOWED' });
          return;
        }
        const cdp = getCdpStatus() || {};
        sendJson(res, 200, {
          ok: true,
          id: SIDECAR_ID,
          version,
          pid: process.pid,
          cdp: {
            connected: Boolean(cdp.connected),
            attachedWindows: Number.isInteger(cdp.attachedWindows) ? cdp.attachedWindows : 0,
            everConnected: Boolean(cdp.everConnected),
            lastError: typeof cdp.lastError === 'string' ? cdp.lastError : '',
            portFile: typeof cdp.portFile === 'string' ? cdp.portFile : ''
          },
          launcher: getLauncherStatusFn({ dataDir }),
          runningCount: computeRunningCount(),
          settingsEnabled: Boolean(getSettingsEnabled())
        });
        return;
      }

      if (method !== 'POST') {
        sendJson(res, 405, { error: '不支持的请求方法', code: 'METHOD_NOT_ALLOWED' });
        return;
      }

      const body = await readJsonBody(req, maxBodyBytes);

      switch (pathname) {
        case '/rpc': {
          const rpcMethod = typeof body.method === 'string' ? body.method.trim() : '';
          if (!rpcMethod) {
            throw createCodedError('缺少 RPC 方法名 method。', 'INVALID_REQUEST', 400);
          }
          if (
            body.params !== undefined &&
            (!body.params || typeof body.params !== 'object' || Array.isArray(body.params))
          ) {
            throw createCodedError('参数 params 必须为 JSON 对象。', 'INVALID_PARAMS', 400);
          }
          if (!onRpc) {
            throw createCodedError('控制面未配置 RPC 分发回调。', 'RPC_UNAVAILABLE', 501);
          }
          const result = await onRpc(rpcMethod, body.params || {});
          if (rpcMethod.startsWith('servers.')) {
            sendServerJson(res, { ok: true, result });
            return;
          }
          sendJson(res, 200, { ok: true, result });
          return;
        }

        case '/runtime/stop': {
          const onlyIfIdleParam = urlObj.searchParams.get('onlyIfIdle');
          const onlyIfIdle = onlyIfIdleParam === '1' || onlyIfIdleParam === 'true' || body.onlyIfIdle === true;
          if (onlyIfIdle && typeof supervisor.hasRunningServers === 'function' && supervisor.hasRunningServers()) {
            sendJson(res, 200, {
              ok: true,
              skipped: 'busy',
              runningCount: computeRunningCount()
            });
            return;
          }
          res.once('finish', () => {
            triggerStopOnce();
          });
          sendJson(res, 200, { ok: true, stopping: true });
          return;
        }

        case '/servers/list': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          const result = await supervisor.listWorkspace(body.workspaceRoot, {
            includeDetected: Boolean(body.includeDetected)
          });
          sendServerJson(res, result);
          return;
        }

        case '/servers/all': {
          const running = supervisor.listAllRunning();
          sendServerJson(res, { running });
          return;
        }

        case '/servers/configure': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          const action = body.action || 'upsert';
          if (action === 'delete') {
            const rawName = typeof body.name === 'string' && body.name.trim()
              ? body.name.trim()
              : (typeof body.config?.name === 'string' ? body.config.name.trim() : '');
            if (!rawName) {
              throw createCodedError('待删除的服务名称 name 不能为空。', 'INVALID_REQUEST', 400);
            }
            const deletedRes = deleteServerConfig(body.workspaceRoot, rawName, {
              target: body.target || 'auto',
              dataDir
            });
            // 只在配置成功删除后停止进程，拒绝改写旧配置时不改变运行态。
            if (deletedRes.deleted) await supervisor.stopServer(body.workspaceRoot, rawName);
            const listed = await supervisor.listWorkspace(body.workspaceRoot);
            onWorkspaceChanged(listed.workspaceRoot);
            sendServerJson(res, {
              saved: true,
              deleted: deletedRes.deleted,
              source: deletedRes.source,
              servers: listed.servers
            });
            return;
          }
          if (action === 'upsert') {
            if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
              throw createCodedError('缺少合法的服务配置对象 config。', 'INVALID_REQUEST', 400);
            }
            const upserted = upsertServerConfig(body.workspaceRoot, body.config, {
              target: body.target || 'launch.json',
              dataDir
            });
            const listed = await supervisor.listWorkspace(body.workspaceRoot);
            onWorkspaceChanged(listed.workspaceRoot);
            sendServerJson(res, {
              saved: true,
              targetPath: upserted.targetPath,
              source: upserted.source,
              config: upserted.config,
              servers: listed.servers
            });
            return;
          }
          throw createCodedError(`不支持的配置操作 action：${String(action)}`, 'INVALID_ACTION', 400);
        }

        case '/servers/start': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          const trimmedName = typeof body.name === 'string' ? body.name.trim() : '';
          const trimmedGroup = typeof body.group === 'string' ? body.group.trim() : '';
          if (!trimmedName && !trimmedGroup) {
            throw createCodedError('缺少服务名称 name 或服务组名称 group。', 'INVALID_REQUEST', 400);
          }
          if (trimmedName && trimmedGroup) {
            throw createCodedError('参数 name 与 group 互斥，请仅提供其中一项。', 'INVALID_PARAMS', 400);
          }
          if (trimmedGroup) {
            const result = await supervisor.startGroup(body.workspaceRoot, trimmedGroup, {
              restart: Boolean(body.restart),
              timeoutSec: body.timeoutSec,
              ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? { env: body.env } : {})
            });
            sendServerJson(res, result);
            return;
          }
          const result = await supervisor.startServer(body.workspaceRoot, trimmedName, {
            restart: Boolean(body.restart),
            waitForReady: body.waitForReady !== false,
            timeoutSec: body.timeoutSec,
            ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? { env: body.env } : {})
          });
          sendServerJson(res, result);
          return;
        }

        case '/servers/stop': {
          const isAll = body.all === true;
          const trimmedName = typeof body.name === 'string' ? body.name.trim() : '';
          const trimmedGroup = typeof body.group === 'string' ? body.group.trim() : '';
          const stopModeCount = Number(isAll) + Number(Boolean(trimmedName)) + Number(Boolean(trimmedGroup));
          if (stopModeCount === 0) {
            throw createCodedError('缺少服务名称 name、服务组名称 group 或 all: true。', 'INVALID_REQUEST', 400);
          }
          if (stopModeCount > 1) {
            throw createCodedError('参数 name、group 与 all 互斥，请仅指定一种停止方式。', 'INVALID_PARAMS', 400);
          }

          if (isAll) {
            if (typeof body.workspaceRoot === 'string' && body.workspaceRoot.trim()) {
              const resStop = await supervisor.stopWorkspaceAll(body.workspaceRoot);
              sendServerJson(res, {
                stopped: resStop.stopped,
                servers: resStop.servers
              });
              return;
            }
            const resAll = await supervisor.stopAll();
            sendServerJson(res, {
              stopped: resAll.stopped,
              servers: []
            });
            return;
          }

          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          if (trimmedGroup) {
            const resGroup = await supervisor.stopGroup(body.workspaceRoot, trimmedGroup);
            sendServerJson(res, resGroup);
            return;
          }
          const resOne = await supervisor.stopServer(body.workspaceRoot, trimmedName);
          const listed = await supervisor.listWorkspace(body.workspaceRoot);
          sendServerJson(res, {
            stopped: resOne.stopped ? [trimmedName] : [],
            server: resOne.server,
            servers: listed.servers
          });
          return;
        }

        case '/servers/groups': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          const target = body.target ?? 'launch.json';
          const saved = saveServerGroups(body.workspaceRoot, target, body.groups, { dataDir });
          const listed = await supervisor.listWorkspace(body.workspaceRoot);
          onWorkspaceChanged(listed.workspaceRoot);
          sendServerJson(res, {
            ok: true,
            saved: true,
            targetPath: saved.targetPath,
            source: saved.source,
            targetGroups: saved.targetGroups,
            groups: listed.groups,
            groupSources: listed.groupSources,
            configs: saved.configs,
            servers: listed.servers
          });
          return;
        }

        case '/servers/find-port-owner': {
          const result = await lookupPortOwner(body.port, {
            supervisor,
            findPortOwnerFn
          });
          sendServerJson(res, result);
          return;
        }

        case '/servers/kill-port-owner': {
          const result = await executeKillPortOwner(body, {
            supervisor,
            findPortOwnerFn,
            killPortOwnerFn,
            killProcessTreeFn
          });
          if (result.retried && typeof body.workspaceRoot === 'string' && body.workspaceRoot.trim()) {
            onWorkspaceChanged(body.workspaceRoot.trim());
          }
          sendServerJson(res, result);
          return;
        }

        case '/servers/logs': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          if (typeof body.name !== 'string' || !body.name.trim()) {
            throw createCodedError('缺少服务名称 name。', 'INVALID_REQUEST', 400);
          }
          const logs = supervisor.getLogs(body.workspaceRoot, body.name, {
            sinceSeq: body.sinceSeq,
            tail: body.tail,
            stream: body.stream,
            grep: body.grep
          });
          sendServerJson(res, logs);
          return;
        }

        case '/servers/clear-logs': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          if (typeof body.name !== 'string' || !body.name.trim()) {
            throw createCodedError('缺少服务名称 name。', 'INVALID_REQUEST', 400);
          }
          const clearedRes = supervisor.clearLogs(body.workspaceRoot, body.name);
          sendServerJson(res, { cleared: Boolean(clearedRes.cleared) });
          return;
        }

        case '/servers/open-url': {
          const opened = await openUrlInBrowser(body.url, { openUrlFn });
          sendServerJson(res, opened);
          return;
        }

        case '/servers/open-config': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw createCodedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST', 400);
          }
          const opened = await openConfigFile(body.workspaceRoot, body.source, {
            dataDir,
            openFileFn
          });
          sendServerJson(res, opened);
          return;
        }

        case '/cdp/action': {
          const action = typeof body.action === 'string' ? body.action.trim() : '';
          if (action === 'patchLaunchers') {
            const resPatch = await cdpActions.configureLaunchers({ dataDir });
            sendJson(res, 200, {
              ok: true,
              action,
              ...resPatch,
              launcher: getLauncherStatusFn({ dataDir })
            });
            return;
          }
          if (action === 'restoreLaunchers') {
            const resRestore = await cdpActions.restoreLaunchers({ dataDir });
            sendJson(res, 200, {
              ok: true,
              action,
              ...resRestore,
              launcher: getLauncherStatusFn({ dataDir })
            });
            return;
          }
          if (action === 'relaunchWithCdp') {
            const scheduled = await cdpActions.scheduleRelaunchWithDebugPort({ dataDir });
            let verified = null;
            if (scheduled?.scheduled) {
              verified = await cdpActions.verifyRelaunchStarted(scheduled, { dataDir });
            }
            const ok = Boolean(scheduled?.scheduled && (verified ? verified.ok : true));
            const reason = verified?.reason || scheduled?.reason || '';
            const error = ok
              ? ''
              : (verified?.blocked || (verified && verified.ok === false)
                ? '重启器未能在预期时间内响应（可能被安全软件拦截，已暂时熔断），请改用手动启动命令。'
                : `未能调度自动重启（${reason || '未知原因'}），请改用手动启动命令。`);
            sendJson(res, 200, {
              ok,
              action,
              scheduled: Boolean(scheduled?.scheduled),
              target: scheduled?.target || '',
              launchMethod: scheduled?.launchMethod || '',
              reason,
              error,
              verified,
              manualCommand: cdpActions.manualLaunchCommand(),
              launcher: getLauncherStatusFn({ dataDir })
            });
            return;
          }
          if (action === 'getManualCommand') {
            sendJson(res, 200, {
              ok: true,
              action,
              command: cdpActions.manualLaunchCommand()
            });
            return;
          }
          throw createCodedError(`不支持的 CDP 操作：${action}`, 'INVALID_ACTION', 400);
        }

        case '/settings/reload': {
          const settingsEnabled = Boolean(await onReloadSettings());
          sendJson(res, 200, {
            ok: true,
            settingsEnabled
          });
          return;
        }

        default:
          sendJson(res, 404, {
            error: `未找到对应的控制面接口：${pathname}`,
            code: 'NOT_FOUND'
          });
          return;
      }
    } catch (err) {
      const status = mapErrorStatus(err);
      const payload = {
        ok: false,
        error: err?.message || '环回控制面处理请求失败',
        code: typeof err?.code === 'string' && err.code ? err.code : 'REQUEST_FAILED'
      };
      if (Number.isInteger(err?.port)) {
        payload.port = err.port;
      }
      if (err?.current && typeof err.current === 'object') {
        payload.current = err.current;
      }
      if (err?.portOwner && typeof err.portOwner === 'object') {
        payload.portOwner = err.portOwner;
      }
      sendJson(res, status, payload, req);
    }
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      sendJson(res, 500, {
        error: err?.message || '环回控制面内部错误',
        code: 'INTERNAL_ERROR'
      });
    });
  });

  function start(listenPort = 0) {
    return new Promise((resolvePromise, rejectPromise) => {
      const onError = (err) => {
        server.off('listening', onListening);
        rejectPromise(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolvePromise({
          server,
          host: '127.0.0.1',
          port: boundPort,
          token,
          close
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(listenPort, '127.0.0.1');
    });
  }

  function close() {
    return new Promise((resolvePromise) => {
      if (!server.listening) {
        resolvePromise();
        return;
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close(() => resolvePromise());
    });
  }

  return {
    server,
    token,
    start,
    close
  };
}
