/**
 * 天工（TianGong）后台静默自动更新引擎
 * - 定时轮询 GitHub Releases（支持面板开关与轮询间隔动态配置）
 * - 严格 HTTPS 域名校验 + SHA256 摘要校验 + 逐文件白名单原子覆盖与失败回滚
 * - 更新落盘后自动调用 Antigravity Language Server `RefreshMcpServers` 热重启 MCP 服务
 * - 全路径 Fail-Open，网络离线或 API 限流绝不影响插件核心功能
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  atomicWriteFileSync,
  isPidAlive,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir, loadSettings } from './settings.mjs';
import { appendEvent } from './events.mjs';
import { detectCredentialLabel, redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { hasRunningConversations } from './antigravity-db.mjs';
import {
  applyBundleToPluginDir,
  decodeReleaseBundle,
  MAX_BUNDLE_RAW_BYTES,
  releaseBundleFilename,
  sha256Hex
} from './release-package.mjs';
import { stopSidecarInstances } from './sidecar-client.mjs';
import { FORK_ORIGIN, FORK_REPOSITORY, isBlockedUpstreamRepo } from './fork-meta.mjs';

const DEFAULT_REPO = FORK_REPOSITORY;
const DEFAULT_FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.1.0';
const REPO_SLUG_REGEX = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const SEMVER_PARSE_REGEX = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_REGEX = /^[a-f0-9]{64}$/;
const MAX_RELEASE_JSON_BYTES = 1024 * 1024;
const MAX_CHECKSUM_BYTES = 4096;
const MAX_CHANGELOG_READ_BYTES = 256 * 1024;
const DEFAULT_RECENT_RELEASES_LIMIT = 12;
const STALE_IN_PROGRESS_MS = 180 * 1000;
const STARTUP_DELAY_MS = 45 * 1000;
const POLL_TICK_MS = 5 * 60 * 1000;
const CHANGELOG_HEADING_RE = /^##\s+v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)(?:\s*[（(]([^）)]+)[）)])?(?:\s*[:：\-—].*)?\s*$/;
const INCOMPATIBLE_BUNDLE_ERR_RE = /安装包标识或格式版本不匹配|安装包 Fork 来源标识不匹配|被拦截的上游仓库|安装包文件清单数量无效|安装包包含非法或非白名单路径|安装包缺少必要文件|废弃清单/;

function createForkSourceBlockedResult(currentVersion) {
  return {
    status: 'fork-source-blocked',
    currentVersion,
    latestVersion: '',
    canInstall: false,
    error: '当前为猫猫骑龙 Fork 版，已拦截上游原版更新源'
  };
}

/**
 * 标准 SemVer 版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0，任一格式非法返回 null
 */
export function compareVersions(a, b) {
  const x = String(a || '').trim().match(SEMVER_PARSE_REGEX);
  const y = String(b || '').trim().match(SEMVER_PARSE_REGEX);
  if (!x || !y) return null;

  for (let i = 1; i <= 3; i++) {
    const left = BigInt(x[i]);
    const right = BigInt(y[i]);
    if (left !== right) return left > right ? 1 : -1;
  }

  if (!x[4] && !y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;

  const leftParts = x[4].split('.');
  const rightParts = y[4].split('.');
  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++) {
    if (leftParts[i] === undefined) return -1;
    if (rightParts[i] === undefined) return 1;
    if (leftParts[i] === rightParts[i]) continue;
    const lNum = /^\d+$/.test(leftParts[i]);
    const rNum = /^\d+$/.test(rightParts[i]);
    if (lNum && rNum) return BigInt(leftParts[i]) > BigInt(rightParts[i]) ? 1 : -1;
    if (lNum !== rNum) return lNum ? -1 : 1;
    return leftParts[i] > rightParts[i] ? 1 : -1;
  }
  return 0;
}

export function parseRepositorySlug(repo) {
  if (detectCredentialLabel(repo)) return null;
  const match = String(repo || '').trim().match(REPO_SLUG_REGEX);
  if (!match) return null;
  return { owner: match[1], repo: match[2].replace(/\.git$/i, '') };
}

export function getUpdateStatePath(dataDir) {
  return join(getPluginDataDir(dataDir), 'update-state.json');
}

function getUpdateLockPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'update.lock');
}

export function readInstalledVersion(pluginRoot, fallbackVersion = '0.0.0') {
  try {
    if (pluginRoot) {
      const p = join(pluginRoot, 'plugin.json');
      if (existsSync(p)) {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        if (typeof parsed?.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    }
  } catch {
    // Fail-Open 回退默认版本
  }
  return fallbackVersion;
}

function normalizePendingReleaseNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const toVersion = String(raw.toVersion || '').trim().replace(/^v/i, '');
  if (!toVersion || compareVersions(toVersion, '0.0.0') === null) return null;
  const fromVersion = String(raw.fromVersion || '').trim().replace(/^v/i, '');
  const validFrom = fromVersion && compareVersions(fromVersion, '0.0.0') !== null ? fromVersion : '';
  const source = raw.source === 'auto' || raw.source === 'manual' || raw.source === 'external'
    ? raw.source
    : 'auto';
  return {
    fromVersion: validFrom,
    toVersion,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    source,
    releaseUrl: typeof raw.releaseUrl === 'string' ? raw.releaseUrl : '',
    notes: typeof raw.notes === 'string' ? redactCredentialText(raw.notes).slice(0, 6000) : '',
    sidecarNotice: typeof raw.sidecarNotice === 'string' ? raw.sidecarNotice : '',
    needsManualRefresh: Boolean(raw.needsManualRefresh)
  };
}

function buildReleaseTagUrl(repository, version) {
  const parsedRepo = parseRepositorySlug(repository || DEFAULT_REPO) || parseRepositorySlug(DEFAULT_REPO);
  const clean = String(version || '').trim().replace(/^v/i, '');
  if (!parsedRepo || !clean) return '';
  return `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/tag/${encodeURIComponent(`v${clean}`)}`;
}

/**
 * 解析 CHANGELOG.md 中按 `## v<version>（日期）` 组织的近期版本记录（忽略围栏代码块内的伪标题）
 */
export function parseChangelogEntries(rawMarkdown, { maxEntries = DEFAULT_RECENT_RELEASES_LIMIT } = {}) {
  if (typeof rawMarkdown !== 'string' || !rawMarkdown.trim()) return [];
  const cap = Math.max(1, Math.min(50, Math.floor(Number(maxEntries) || DEFAULT_RECENT_RELEASES_LIMIT)));
  const lines = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  let active = null;
  let inFence = false;
  let fenceChar = '';

  const flush = () => {
    if (!active) return;
    entries.push({
      version: active.version,
      tag: `v${active.version}`,
      date: redactCredentialText(active.date),
      body: redactCredentialText(active.lines.join('\n')).trim()
    });
    active = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      if (active) active.lines.push(line);
      continue;
    }

    if (!inFence) {
      const heading = line.match(CHANGELOG_HEADING_RE);
      if (heading) {
        flush();
        if (entries.length >= cap) break;
        active = {
          version: heading[1].trim(),
          date: String(heading[2] || '').trim(),
          lines: []
        };
        continue;
      }
    }

    if (active) {
      active.lines.push(line);
    }
  }
  flush();
  return entries.slice(0, cap);
}

/**
 * 读取插件目录 CHANGELOG.md 头部前缀（超过 256KB 时仅截断读取最新头部，绝不因历史增长而整本拒读）
 */
function readChangelogHeadText(pluginRoot) {
  if (!pluginRoot) return '';
  try {
    const changelogPath = join(pluginRoot, 'CHANGELOG.md');
    if (!existsSync(changelogPath)) return '';
    const st = statSync(changelogPath);
    if (!st.isFile() || st.size <= 0) return '';
    if (st.size <= MAX_CHANGELOG_READ_BYTES) {
      return readFileSync(changelogPath, 'utf8');
    }
    const fd = openSync(changelogPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(MAX_CHANGELOG_READ_BYTES);
      const bytesRead = readSync(fd, buf, 0, MAX_CHANGELOG_READ_BYTES, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lastNewline = text.lastIndexOf('\n');
      // 未读完的长行可能只留下凭据前半截，不进入展示或持久化。
      return lastNewline > 0 ? text.slice(0, lastNewline) : '';
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * 从插件目录的 CHANGELOG.md 读取指定版本更新说明正文
 */
export function readChangelogEntryForVersion(pluginRoot, version) {
  const cleanVer = String(version || '').trim().replace(/^v/i, '');
  if (!pluginRoot || !cleanVer) return '';
  try {
    const raw = readChangelogHeadText(pluginRoot);
    if (!raw) return '';
    const entries = parseChangelogEntries(raw, { maxEntries: 50 });
    const hit = entries.find((e) => compareVersions(e.version, cleanVer) === 0);
    return hit ? hit.body : '';
  } catch {
    return '';
  }
}

export function readUpdateState({ dataDir, currentVersion = '', now = Date.now() } = {}) {
  const filePath = getUpdateStatePath(dataDir);
  const empty = {
    forkOrigin: FORK_ORIGIN,
    status: 'idle',
    currentVersion,
    latestVersion: '',
    releaseUrl: '',
    notes: '',
    publishedAt: '',
    canInstall: false,
    lastCheckedAt: 0,
    lastUpdatedAt: 0,
    restarted: false,
    needsManualRefresh: false,
    sidecarNotice: '',
    lastSeenReleaseNotesVersion: '',
    pendingReleaseNotes: null,
    incompatibleVersion: '',
    error: ''
  };
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch {
    return empty;
  }
  if (raw === null) return empty;

  try {
    const parsed = redactCredentialsDeep(JSON.parse(raw.replace(/^\uFEFF/, ''))).value;
    const rawObj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    if (rawObj.forkOrigin !== FORK_ORIGIN) {
      return {
        ...empty,
        ...rawObj,
        forkOrigin: FORK_ORIGIN,
        status: 'idle',
        currentVersion: currentVersion || rawObj.currentVersion || '',
        latestVersion: '',
        canInstall: false,
        lastSeenReleaseNotesVersion: '',
        pendingReleaseNotes: null,
        incompatibleVersion: '',
        error: ''
      };
    }
    const state = {
      ...empty,
      ...rawObj,
      forkOrigin: FORK_ORIGIN,
      currentVersion: currentVersion || rawObj.currentVersion || ''
    };
    state.lastSeenReleaseNotesVersion = String(state.lastSeenReleaseNotesVersion || '').trim().replace(/^v/i, '');
    state.pendingReleaseNotes = normalizePendingReleaseNotes(state.pendingReleaseNotes);
    const inProgress = ['checking', 'downloading', 'verifying', 'installing'].includes(state.status);
    if (inProgress && now - Number(state.at || 0) > STALE_IN_PROGRESS_MS) {
      state.status = 'failed';
      state.error = '上次更新超时，已自动释放状态';
    }
    const verCmp = (state.latestVersion && state.currentVersion)
      ? compareVersions(state.currentVersion, state.latestVersion)
      : null;
    if (verCmp !== null && verCmp >= 0 && state.status === 'available') {
      state.status = 'current';
      state.canInstall = false;
    }
    return state;
  } catch {
    return empty;
  }
}

function computeReconciledReleaseNotesPatch(state, { installedVersion, pluginRoot, repository, now }) {
  if (!installedVersion || compareVersions(installedVersion, '0.0.0') === null) return null;
  if (['checking', 'downloading', 'verifying', 'installing'].includes(state.status)) {
    return null;
  }
  const seen = state.lastSeenReleaseNotesVersion || '';
  const pending = state.pendingReleaseNotes;

  if (pending) {
    if (seen && compareVersions(seen, pending.toVersion) >= 0) {
      return { pendingReleaseNotes: null };
    }
    if (compareVersions(installedVersion, pending.toVersion) > 0) {
      const nextNotes = readChangelogEntryForVersion(pluginRoot, installedVersion) || pending.notes;
      return {
        currentVersion: installedVersion,
        pendingReleaseNotes: {
          ...pending,
          toVersion: installedVersion,
          updatedAt: now,
          releaseUrl: buildReleaseTagUrl(repository, installedVersion) || pending.releaseUrl,
          notes: nextNotes
        }
      };
    }
    if (!pending.notes && pluginRoot) {
      const localNotes = readChangelogEntryForVersion(pluginRoot, pending.toVersion);
      if (localNotes) {
        return {
          pendingReleaseNotes: { ...pending, notes: localNotes }
        };
      }
    }
    return null;
  }

  if (!seen) {
    const completedUpgradeFromLegacy =
      (state.status === 'completed' || state.status === 'current') &&
      Number(state.lastUpdatedAt || 0) > 0 &&
      Boolean(state.latestVersion) &&
      compareVersions(installedVersion, state.latestVersion) === 0;

    if (completedUpgradeFromLegacy) {
      const localNotes = state.notes || readChangelogEntryForVersion(pluginRoot, installedVersion);
      return {
        currentVersion: installedVersion,
        pendingReleaseNotes: {
          fromVersion: '',
          toVersion: installedVersion,
          updatedAt: Number(state.lastUpdatedAt) || now,
          source: 'auto',
          releaseUrl: state.releaseUrl || buildReleaseTagUrl(repository, installedVersion),
          notes: localNotes,
          sidecarNotice: state.sidecarNotice || '',
          needsManualRefresh: Boolean(state.needsManualRefresh)
        }
      };
    }

    // 首次全新安装：静默记录基线版本，不误弹更新说明
    return {
      currentVersion: installedVersion,
      lastSeenReleaseNotesVersion: installedVersion
    };
  }

  if (compareVersions(installedVersion, seen) > 0) {
    const localNotes = readChangelogEntryForVersion(pluginRoot, installedVersion) || (
      state.latestVersion && compareVersions(state.latestVersion, installedVersion) === 0 ? state.notes : ''
    );
    return {
      currentVersion: installedVersion,
      pendingReleaseNotes: {
        fromVersion: seen,
        toVersion: installedVersion,
        updatedAt: now,
        source: 'external',
        releaseUrl: buildReleaseTagUrl(repository, installedVersion),
        notes: localNotes,
        sidecarNotice: '',
        needsManualRefresh: false
      }
    };
  }

  return null;
}

/**
 * 校对本地已安装版本与更新说明已读状态：
 * - 首次全新安装：记录基线版本不弹窗
 * - 刚经旧版热更新升级至新版 / 外部脚本覆盖升级：自动生成 pendingReleaseNotes 保证弹出更新说明
 * - 已读版本 >= 待读版本：自动清理残留 pendingReleaseNotes
 */
export function reconcileReleaseNotesState({
  dataDir,
  pluginRoot,
  currentVersion = '',
  repository = '',
  now = Date.now()
} = {}) {
  const installedVersion = String(currentVersion || readInstalledVersion(pluginRoot, '') || '')
    .trim()
    .replace(/^v/i, '');
  const initial = readUpdateState({ dataDir, currentVersion: installedVersion, now });
  if (!installedVersion || compareVersions(installedVersion, '0.0.0') === null) {
    return initial;
  }

  const rawRepo = repository || loadSettings({ dataDir }).autoUpdate?.repository || DEFAULT_REPO;
  const repo = isBlockedUpstreamRepo(rawRepo) ? DEFAULT_REPO : rawRepo;
  const quickPatch = computeReconciledReleaseNotesPatch(initial, {
    installedVersion,
    pluginRoot,
    repository: repo,
    now
  });
  if (!quickPatch) return initial;

  try {
    const filePath = getUpdateStatePath(dataDir);
    return withFileLockSync(`${filePath}.lock`, () => {
      const fresh = readUpdateState({ dataDir, currentVersion: installedVersion, now });
      const patch = computeReconciledReleaseNotesPatch(fresh, {
        installedVersion,
        pluginRoot,
        repository: repo,
        now
      });
      if (!patch) return fresh;
      const next = { ...fresh, ...patch, forkOrigin: FORK_ORIGIN, at: now };
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  } catch {
    return { ...initial, ...quickPatch, forkOrigin: FORK_ORIGIN };
  }
}

/**
 * 标记指定版本的更新说明为已读（跨重启与多窗口去重）
 */
export function acknowledgeReleaseNotes({ dataDir, version = '', currentVersion = '', now = Date.now() } = {}) {
  const cleanTarget = String(version || '').trim().replace(/^v/i, '');
  try {
    const filePath = getUpdateStatePath(dataDir);
    return withFileLockSync(`${filePath}.lock`, () => {
      const prev = readUpdateState({ dataDir, currentVersion, now });
      const candidate = cleanTarget || prev.pendingReleaseNotes?.toVersion || prev.currentVersion || '';
      let nextSeen = prev.lastSeenReleaseNotesVersion || '';
      if (candidate && compareVersions(candidate, '0.0.0') !== null) {
        if (!nextSeen || compareVersions(candidate, nextSeen) > 0) {
          nextSeen = candidate;
        }
      }
      let nextPending = prev.pendingReleaseNotes;
      if (nextPending && nextSeen && compareVersions(nextSeen, nextPending.toVersion) >= 0) {
        nextPending = null;
      }
      const next = {
        ...prev,
        forkOrigin: FORK_ORIGIN,
        lastSeenReleaseNotesVersion: nextSeen,
        pendingReleaseNotes: nextPending,
        at: now
      };
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  } catch {
    return readUpdateState({ dataDir, currentVersion, now });
  }
}

/**
 * 读取近期版本更新说明（优先离线读取随包分发的 CHANGELOG.md，缺失时回退 update-state.json 摘要）
 */
export function readRecentReleaseNotes({
  pluginRoot,
  dataDir,
  currentVersion = '',
  limit = DEFAULT_RECENT_RELEASES_LIMIT,
  repository = '',
  now = Date.now()
} = {}) {
  const settings = loadSettings({ dataDir });
  const rawRepoSlug = repository || settings.autoUpdate?.repository || DEFAULT_REPO;
  const repoSlug = isBlockedUpstreamRepo(rawRepoSlug) ? DEFAULT_REPO : rawRepoSlug;
  const parsedRepo = parseRepositorySlug(repoSlug) || parseRepositorySlug(DEFAULT_REPO);
  const repositoryUrl = parsedRepo
    ? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}`
    : `https://github.com/${DEFAULT_REPO}`;
  const releasesUrl = `${repositoryUrl}/releases`;
  const installedVer = String(currentVersion || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION) || '')
    .trim()
    .replace(/^v/i, '');
  const cap = Math.max(1, Math.min(30, Math.floor(Number(limit) || DEFAULT_RECENT_RELEASES_LIMIT)));

  const state = reconcileReleaseNotesState({
    dataDir,
    pluginRoot,
    currentVersion: installedVer,
    repository: repoSlug,
    now
  });

  let entries = [];
  try {
    const raw = readChangelogHeadText(pluginRoot);
    if (raw) {
      entries = parseChangelogEntries(raw, { maxEntries: cap }).map((item) => ({
        ...item,
        releaseUrl: buildReleaseTagUrl(repoSlug, item.version)
      }));
    }
  } catch {
    entries = [];
  }

  const pending = state.pendingReleaseNotes || null;
  const fallbackVer = pending?.toVersion || installedVer;
  const fallbackNotes = pending?.notes || (
    state.latestVersion && compareVersions(state.latestVersion, fallbackVer) === 0 ? state.notes : ''
  );

  if (fallbackVer && !entries.some((e) => compareVersions(e.version, fallbackVer) === 0) && fallbackNotes) {
    entries.unshift({
      version: fallbackVer,
      tag: `v${fallbackVer}`,
      date: state.publishedAt ? String(state.publishedAt).slice(0, 10) : '',
      body: fallbackNotes,
      releaseUrl: pending?.releaseUrl || buildReleaseTagUrl(repoSlug, fallbackVer)
    });
    entries = entries.slice(0, cap);
  }

  const highlightVersions = [];
  if (pending?.toVersion) {
    const fromVer = pending.fromVersion || '';
    const toVer = pending.toVersion;
    for (const entry of entries) {
      const leTo = compareVersions(entry.version, toVer);
      if (leTo === null || leTo > 0) continue;
      if (fromVer) {
        const gtFrom = compareVersions(entry.version, fromVer);
        if (gtFrom !== null && gtFrom > 0) {
          highlightVersions.push(entry.version);
        }
      } else if (leTo === 0) {
        highlightVersions.push(entry.version);
      }
    }
    if (highlightVersions.length === 0) {
      highlightVersions.push(toVer);
    }
  }

  return {
    currentVersion: installedVer,
    repositoryUrl,
    releasesUrl,
    pendingReleaseNotes: pending,
    lastSeenReleaseNotesVersion: state.lastSeenReleaseNotesVersion || '',
    highlightVersions,
    entries
  };
}

function writeUpdateState(dataDir, patch, now = Date.now()) {
  try {
    const filePath = getUpdateStatePath(dataDir);
    return withFileLockSync(`${filePath}.lock`, () => {
      const prev = readUpdateState({ dataDir, now });
      const resolved = typeof patch === 'function' ? patch(prev) : patch;
      const next = {
        ...prev,
        ...(resolved && typeof resolved === 'object' ? resolved : {}),
        forkOrigin: FORK_ORIGIN,
        at: now
      };
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  } catch {
    return typeof patch === 'function' ? {} : patch;
  }
}

function acquireUpdateLock(dataDir, now = Date.now()) {
  const dir = getPluginDataDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const lockPath = getUpdateLockPath(dir);
  const nonce = randomUUID();

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, at: now }), 'utf8');
      } finally {
        closeSync(fd);
      }
      return nonce;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
        const expired = now - Number(existing?.at || 0) > STALE_IN_PROGRESS_MS;
        if (!expired && isPidAlive(Number(existing?.pid))) {
          throw new Error('已有更新任务正在执行中');
        }
        unlinkSync(lockPath);
      } catch (innerErr) {
        if (innerErr?.message === '已有更新任务正在执行中') throw innerErr;
        try { unlinkSync(lockPath); } catch { /* noop */ }
      }
    }
  }
  throw new Error('获取更新锁失败');
}

function releaseUpdateLock(dataDir, nonce) {
  if (!nonce) return;
  const lockPath = getUpdateLockPath(dataDir);
  try {
    if (!existsSync(lockPath)) return;
    const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (existing?.nonce === nonce) {
      unlinkSync(lockPath);
    }
  } catch {
    // 清理失败忽略
  }
}

function assertAllowedDownloadUrl(rawUrl, allowRedirectHosts = false) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('更新下载地址格式无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('仅允许安全 HTTPS 更新地址');
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowRedirectHosts
    ? (host === 'github.com' || host.endsWith('.githubusercontent.com'))
    : host === 'github.com';
  if (!allowed) {
    throw new Error(`不允许的更新下载域名：${host}`);
  }
}

async function readResponseBufferWithLimit(response, maxBytes) {
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error('下载内容超出大小上限');
    return Buffer.from(ab);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('下载内容超出大小上限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function fetchGitHubAssetBytes(url, { fetcher = globalThis.fetch, maxBytes, currentVersion = DEFAULT_FALLBACK_VERSION }) {
  assertAllowedDownloadUrl(url, false);
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetcher(url, {
        headers: { 'User-Agent': `tiangong/${currentVersion}` },
        redirect: 'follow',
        signal: AbortSignal.timeout(60000)
      });
      if (!response.ok) {
        throw new Error(`下载更新文件失败（HTTP ${response.status}）`);
      }
      if (response.url) {
        assertAllowedDownloadUrl(response.url, true);
      }
      return await readResponseBufferWithLimit(response, maxBytes);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && !/HTTP 4\d\d|上限|域名|HTTPS/.test(String(err?.message || ''))) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function checkReleaseViaWebRedirect({ currentVersion, owner, repo, repository, fetcher = globalThis.fetch } = {}) {
  const rawSlug = repository || (owner && repo ? `${owner}/${repo}` : '');
  if (isBlockedUpstreamRepo(rawSlug)) {
    return createForkSourceBlockedResult(currentVersion);
  }
  const parsed = repository ? parseRepositorySlug(repository) : { owner, repo };
  const targetOwner = parsed?.owner || owner;
  const targetRepo = parsed?.repo || repo;
  if (!targetOwner || !targetRepo || isBlockedUpstreamRepo(`${targetOwner}/${targetRepo}`)) {
    return createForkSourceBlockedResult(currentVersion);
  }
  const latestUrl = `https://github.com/${targetOwner}/${targetRepo}/releases/latest`;
  const res = await fetcher(latestUrl, {
    headers: { 'User-Agent': `tiangong/${currentVersion || DEFAULT_FALLBACK_VERSION}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(15000)
  });
  const location = res?.headers?.get?.('location') || '';
  const tagMatch = location.match(/\/releases\/tag\/([^/?#]+)$/);
  if (!tagMatch) {
    if (res.status >= 300 && res.status < 400 && location.endsWith('/releases')) {
      return { status: 'no-release', currentVersion, latestVersion: '', canInstall: false };
    }
    return null;
  }

  let tag;
  try {
    tag = decodeURIComponent(tagMatch[1]);
  } catch {
    tag = tagMatch[1];
  }
  const cmp = compareVersions(tag, currentVersion);
  if (cmp === null) {
    return { status: 'unsupported-release', currentVersion, latestVersion: '', canInstall: false };
  }

  const latestVersion = tag.replace(/^v/i, '');
  const expectedAssetName = releaseBundleFilename(latestVersion);
  const expectedChecksumName = `${expectedAssetName}.sha256`;
  const downloadBase = `https://github.com/${targetOwner}/${targetRepo}/releases/download/${encodeURIComponent(tag)}/`;
  const assetUrl = downloadBase + encodeURIComponent(expectedAssetName);
  const checksumUrl = downloadBase + encodeURIComponent(expectedChecksumName);

  let canInstall = false;
  if (cmp > 0) {
    try {
      const probe = await fetcher(checksumUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': `tiangong/${currentVersion || DEFAULT_FALLBACK_VERSION}` },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000)
      });
      canInstall = Boolean(probe?.ok);
    } catch {
      canInstall = false;
    }
  }

  return {
    status: cmp > 0 ? 'available' : 'current',
    currentVersion,
    latestVersion,
    releaseUrl: `https://github.com/${targetOwner}/${targetRepo}/releases/tag/${encodeURIComponent(tag)}`,
    publishedAt: '',
    notes: '',
    canInstall,
    asset: canInstall ? { name: expectedAssetName, url: assetUrl, checksumUrl } : null
  };
}

/**
 * 查询 GitHub Releases 最新稳定版（遇 API 403/429 限流时自动降级走 github.com 免限流 302 探测）
 */
export async function checkForRelease({
  currentVersion,
  repository = DEFAULT_REPO,
  fetcher = globalThis.fetch
} = {}) {
  if (isBlockedUpstreamRepo(repository)) {
    return createForkSourceBlockedResult(currentVersion);
  }
  const parsedRepo = parseRepositorySlug(repository);
  if (!parsedRepo) {
    return { status: 'invalid-config', currentVersion, error: '仓库标识格式无效' };
  }
  if (isBlockedUpstreamRepo(`${parsedRepo.owner}/${parsedRepo.repo}`)) {
    return createForkSourceBlockedResult(currentVersion);
  }

  const apiUrl = `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}/releases/latest`;
  const response = await fetcher(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `tiangong/${currentVersion || DEFAULT_FALLBACK_VERSION}`
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  });

  if (response.status === 404) {
    return { status: 'no-release', currentVersion, latestVersion: '', canInstall: false };
  }
  if (response.status === 403 || response.status === 429) {
    try {
      const fallback = await checkReleaseViaWebRedirect({
        currentVersion,
        owner: parsedRepo.owner,
        repo: parsedRepo.repo,
        fetcher
      });
      if (fallback) return fallback;
    } catch {
      // 降级失败返回 rate-limited
    }
    return { status: 'rate-limited', currentVersion, latestVersion: '', canInstall: false };
  }
  if (!response.ok) {
    throw new Error(`GitHub Releases 接口返回 HTTP ${response.status}`);
  }

  const rawText = (await readResponseBufferWithLimit(response, MAX_RELEASE_JSON_BYTES)).toString('utf8');
  const release = JSON.parse(rawText);
  if (release?.draft || release?.prerelease) {
    return { status: 'unsupported-release', currentVersion, latestVersion: '', canInstall: false };
  }

  const tag = String(release?.tag_name || '').trim();
  const cmp = compareVersions(tag, currentVersion);
  if (cmp === null) {
    return { status: 'unsupported-release', currentVersion, latestVersion: '', canInstall: false };
  }

  const latestVersion = tag.replace(/^v/i, '');
  const expectedAssetName = releaseBundleFilename(latestVersion);
  const expectedChecksumName = `${expectedAssetName}.sha256`;
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const bundleAsset = assets.find((a) => a?.name === expectedAssetName && a?.state === 'uploaded');
  const checksumAsset = assets.find((a) => a?.name === expectedChecksumName && a?.state === 'uploaded');
  const apiDigest = String(bundleAsset?.digest || '').match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase() || '';

  const downloadBase = `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/download/${encodeURIComponent(tag)}/`;
  const asset = bundleAsset
    ? {
        name: expectedAssetName,
        url: downloadBase + encodeURIComponent(expectedAssetName),
        sha256: apiDigest || undefined,
        checksumUrl: checksumAsset ? downloadBase + encodeURIComponent(expectedChecksumName) : undefined
      }
    : null;

  return {
    status: cmp > 0 ? 'available' : 'current',
    currentVersion,
    latestVersion,
    releaseUrl: `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/tag/${encodeURIComponent(tag)}`,
    publishedAt: redactCredentialText(release?.published_at || ''),
    notes: typeof release?.body === 'string' ? redactCredentialText(release.body).slice(0, 6000) : '',
    canInstall: Boolean(asset && (asset.sha256 || asset.checksumUrl)),
    asset
  };
}

/**
 * 触发 Antigravity Language Server 热刷新/重启天工 MCP 服务
 */
export async function triggerMcpRestart({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387',
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  serverName = 'tiangong_tiangong',
  fetcher = globalThis.fetch
} = {}) {
  if (!csrfToken) {
    return { restarted: false, reason: 'missing_csrf_token' };
  }
  try {
    const response = await fetcher(
      `http://${lsAddress}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrfToken
        },
        body: JSON.stringify({ serverName }),
        signal: AbortSignal.timeout(5000)
      }
    );
    return { restarted: Boolean(response.ok), status: response.status };
  } catch (err) {
    return { restarted: false, reason: redactCredentialText(err?.message || 'rpc_error') };
  }
}

function isUpdateLockActive(dataDir, now = Date.now()) {
  const lockPath = getUpdateLockPath(dataDir);
  try {
    if (!existsSync(lockPath)) return false;
    const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
    const expired = now - Number(existing?.at || 0) > STALE_IN_PROGRESS_MS;
    return !expired && isPidAlive(Number(existing?.pid));
  } catch {
    return false;
  }
}

/**
 * 执行一次检查更新并落盘状态（供面板「检查更新」与后台轮询共用）
 */
export async function runUpdateCheck({
  dataDir,
  pluginRoot,
  currentVersion,
  repository,
  fetcher = globalThis.fetch,
  now = Date.now()
} = {}) {
  const settings = loadSettings({ dataDir });
  const version = currentVersion || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const repo = repository || settings.autoUpdate?.repository || DEFAULT_REPO;

  // 若另一进程正持有活跃更新锁（正在下载/安装），直接返回当前态，避免并发检查把安装态覆写回 available
  const existingState = readUpdateState({ dataDir, currentVersion: version, now });
  if (
    isUpdateLockActive(dataDir, now) ||
    ['downloading', 'verifying', 'installing'].includes(existingState.status)
  ) {
    return {
      result: {
        status: existingState.status,
        currentVersion: version,
        latestVersion: existingState.latestVersion || ''
      },
      state: existingState
    };
  }

  // 二次核查辅助：防范网络请求等待期间另一窗口/后台任务抢先进入安装或完成升级引发 TOCTOU 覆写
  const readActiveInstallIfTakenOver = (checkNow) => {
    const latest = readUpdateState({ dataDir, currentVersion: version, now: checkNow });
    const installedNewer = latest.status === 'completed' && compareVersions(latest.currentVersion, version) > 0;
    if (
      isUpdateLockActive(dataDir, checkNow) ||
      ['downloading', 'verifying', 'installing'].includes(latest.status) ||
      installedNewer
    ) {
      return latest;
    }
    return null;
  };

  try {
    const result = await checkForRelease({ currentVersion: version, repository: repo, fetcher });
    const postNow = Date.now();
    const takenOver = readActiveInstallIfTakenOver(Math.max(now, postNow));
    if (takenOver) {
      return {
        result: {
          status: takenOver.status,
          currentVersion: takenOver.currentVersion || version,
          latestVersion: takenOver.latestVersion || ''
        },
        state: takenOver
      };
    }
    const state = writeUpdateState(dataDir, {
      status: result.status,
      currentVersion: version,
      latestVersion: result.latestVersion || '',
      releaseUrl: result.releaseUrl || '',
      notes: result.notes || '',
      publishedAt: result.publishedAt || '',
      canInstall: Boolean(result.canInstall),
      lastCheckedAt: now,
      error: result.error || ''
    }, now);
    return { result, state };
  } catch (err) {
    const postNow = Date.now();
    const takenOver = readActiveInstallIfTakenOver(Math.max(now, postNow));
    if (takenOver) {
      return {
        result: {
          status: takenOver.status,
          currentVersion: takenOver.currentVersion || version,
          latestVersion: takenOver.latestVersion || ''
        },
        state: takenOver
      };
    }
    const error = redactCredentialText(err?.message || '检查更新失败').slice(0, 240);
    const state = writeUpdateState(dataDir, {
      status: 'failed',
      currentVersion: version,
      lastCheckedAt: now,
      error
    }, now);
    return { result: { status: 'failed', currentVersion: version, error }, state };
  }
}

/**
 * 下载、SHA256 校验、原子覆盖插件目录并在具备凭据时触发 MCP 重启
 */
export async function runUpdateInstall({
  dataDir,
  pluginRoot,
  currentVersion,
  repository,
  triggerSource = 'manual',
  isBusyFn = hasRunningConversations,
  fetcher = globalThis.fetch,
  restartFn = triggerMcpRestart,
  stopSidecarFn = stopSidecarInstances,
  onAfterRestart,
  deferRestartMs = 0,
  writeFileFn,
  now = Date.now()
} = {}) {
  if (!pluginRoot) {
    throw new Error('缺少插件安装目录（PLUGIN_ROOT），无法执行覆盖更新');
  }
  const settings = loadSettings({ dataDir });
  const version = currentVersion || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const repo = repository || settings.autoUpdate?.repository || DEFAULT_REPO;
  if (isBlockedUpstreamRepo(repo)) {
    const blocked = createForkSourceBlockedResult(version);
    const state = writeUpdateState(dataDir, {
      status: blocked.status,
      currentVersion: version,
      latestVersion: '',
      releaseUrl: '',
      notes: '',
      canInstall: false,
      lastCheckedAt: now,
      error: blocked.error
    }, now);
    return { updated: false, ...blocked, state };
  }
  const prevState = readUpdateState({ dataDir, currentVersion: version, now });
  const pendingFromVersion = prevState.pendingReleaseNotes?.fromVersion || version;

  let lockNonce = acquireUpdateLock(dataDir, now);
  let targetVersion = '';
  try {
    writeUpdateState(dataDir, { status: 'checking', currentVersion: version, error: '' }, now);
    const check = await checkForRelease({ currentVersion: version, repository: repo, fetcher });
    if (check.status !== 'available') {
      const state = writeUpdateState(dataDir, {
        status: check.status,
        currentVersion: version,
        latestVersion: check.latestVersion || '',
        releaseUrl: check.releaseUrl || '',
        notes: check.notes || '',
        canInstall: Boolean(check.canInstall),
        lastCheckedAt: now,
        error: check.error || ''
      }, now);
      return {
        updated: false,
        status: check.status,
        currentVersion: version,
        latestVersion: check.latestVersion || '',
        canInstall: Boolean(check.canInstall),
        ...(check.error ? { error: check.error } : {}),
        state
      };
    }
    if (!check.canInstall || !check.asset) {
      throw new Error(`发现新版本 v${check.latestVersion}，但 Release 缺少可校验的安装包或 SHA256 文件`);
    }

    targetVersion = check.latestVersion;
    writeUpdateState(dataDir, {
      status: 'downloading',
      currentVersion: version,
      latestVersion: targetVersion,
      releaseUrl: check.releaseUrl,
      notes: check.notes,
      lastCheckedAt: now,
      error: ''
    }, now);

    // 1. 解析期望 SHA256（优先 GitHub API digest，其次下载 .sha256 sidecar 文件）
    let expectedSha = check.asset.sha256 || '';
    if (!expectedSha && check.asset.checksumUrl) {
      const checksumText = (await fetchGitHubAssetBytes(check.asset.checksumUrl, {
        fetcher,
        maxBytes: MAX_CHECKSUM_BYTES,
        currentVersion: version
      })).toString('utf8').trim();
      const match = checksumText.match(/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i);
      if (!match || match[2].trim() !== check.asset.name) {
        throw new Error('SHA256 校验文件格式或文件名不匹配');
      }
      expectedSha = match[1].toLowerCase();
    }
    if (!SHA256_REGEX.test(expectedSha)) {
      throw new Error('缺少合法的 SHA256 摘要，已中止更新');
    }

    // 2. 下载安装包并执行全包 SHA256 + 逐文件完整性校验
    const gzBytes = await fetchGitHubAssetBytes(check.asset.url, {
      fetcher,
      maxBytes: MAX_BUNDLE_RAW_BYTES,
      currentVersion: version
    });

    writeUpdateState(dataDir, { status: 'verifying', latestVersion: targetVersion }, now);
    const actualSha = sha256Hex(gzBytes);
    if (actualSha !== expectedSha) {
      throw new Error(`安装包 SHA256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
    }

    const bundle = decodeReleaseBundle(gzBytes, targetVersion);

    // 下载和校验期间可能已有新会话启动。紧邻同步覆盖复查，保留候选供下次空闲重试。
    if (triggerSource === 'auto' && isBusyFn()) {
      writeUpdateState(dataDir, { status: 'available', latestVersion: targetVersion, canInstall: true }, now);
      return { skipped: true, updated: false, reason: 'sessions_busy', status: 'available' };
    }

    // 3. 原子覆盖插件安装目录（失败自动回滚）
    writeUpdateState(dataDir, { status: 'installing', latestVersion: targetVersion }, now);
    const applied = applyBundleToPluginDir(bundle, pluginRoot, writeFileFn ? { writeFileFn } : undefined);

    // 4. 先尝试安全停止空闲 Sidecar（存在运行中开发服务时绝不误杀，改为记录状态说明）
    const sidecarStopOutcome = typeof stopSidecarFn === 'function'
      ? await Promise.resolve().then(() => stopSidecarFn(dataDir, { onlyIfIdle: true })).catch(() => ({ stopped: 0, skippedBusy: 0 }))
      : { stopped: 0, skippedBusy: 0 };
    const sidecarSkippedBusy = Number(sidecarStopOutcome?.skippedBusy || 0);
    const sidecarNotice = sidecarSkippedBusy > 0
      ? '存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效'
      : '';

    // 5. 先落盘完成状态、审计日志并释放更新锁，再决定是否触发 MCP 热重启（避免重启杀进程残留 update.lock）
    const isDefaultRestart = restartFn === triggerMcpRestart;
    const canAutoRestart = typeof restartFn === 'function' &&
      (!isDefaultRestart || Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN));

    let restartResult = canAutoRestart
      ? { restarted: false, scheduled: false, needsManualRefresh: false }
      : { restarted: false, scheduled: false, reason: 'missing_csrf_token', needsManualRefresh: true };

    const resolvedNotes = check.notes || readChangelogEntryForVersion(pluginRoot, targetVersion);
    const pendingReleaseNotes = {
      fromVersion: pendingFromVersion,
      toVersion: targetVersion,
      updatedAt: now,
      source: triggerSource === 'auto' ? 'auto' : 'manual',
      releaseUrl: check.releaseUrl || buildReleaseTagUrl(repo, targetVersion),
      notes: resolvedNotes,
      sidecarNotice,
      needsManualRefresh: !canAutoRestart
    };

    const finishState = writeUpdateState(dataDir, {
      status: 'completed',
      currentVersion: targetVersion,
      latestVersion: targetVersion,
      releaseUrl: check.releaseUrl,
      notes: resolvedNotes,
      canInstall: false,
      lastCheckedAt: now,
      lastUpdatedAt: now,
      restarted: false,
      needsManualRefresh: !canAutoRestart,
      sidecarNotice,
      pendingReleaseNotes,
      error: ''
    }, now);

    const baseReason = canAutoRestart
      ? `已通过 SHA256 校验并更新 ${applied.filesUpdated} 个插件文件`
      : `已通过 SHA256 校验并更新 ${applied.filesUpdated} 个插件文件（Hook 与面板已生效，MCP 后端请刷新或重启客户端重载）`;

    appendEvent({
      ts: now,
      event: 'AutoUpdate',
      rule: 'auto_update',
      action: 'updated',
      conversationId: '',
      target: `v${version} -> v${targetVersion}`,
      reason: sidecarNotice ? `${baseReason}；${sidecarNotice}` : baseReason,
      estimatedSavedUsd: 0
    }, { dataDir });

    // 磁盘覆盖已全部闭环，先释放更新锁再执行可能的自重启 RPC
    releaseUpdateLock(dataDir, lockNonce);
    lockNonce = '';

    let finalState = finishState;
    const notifyAfterRestart = (outcome) => {
      if (typeof onAfterRestart === 'function') {
        try {
          onAfterRestart(outcome);
        } catch {
          // 忽略重启后回调异常
        }
      }
    };
    if (canAutoRestart) {
      const patchRestart = (ok) => (prev) => ({
        restarted: ok,
        needsManualRefresh: !ok,
        ...(prev.pendingReleaseNotes && prev.pendingReleaseNotes.toVersion === targetVersion
          ? { pendingReleaseNotes: { ...prev.pendingReleaseNotes, needsManualRefresh: !ok } }
          : {})
      });
      if (deferRestartMs > 0) {
        const timer = setTimeout(() => {
          void Promise.resolve(restartFn())
            .then((res) => {
              const ok = Boolean(res?.restarted);
              writeUpdateState(dataDir, patchRestart(ok), Date.now());
              notifyAfterRestart({ restarted: ok, needsManualRefresh: !ok });
            })
            .catch(() => {
              writeUpdateState(dataDir, patchRestart(false), Date.now());
              notifyAfterRestart({ restarted: false, needsManualRefresh: true });
            });
        }, deferRestartMs);
        timer.unref?.();
        restartResult = { restarted: false, scheduled: true, needsManualRefresh: false };
      } else {
        const res = await restartFn();
        const ok = Boolean(res?.restarted);
        restartResult = { ...res, restarted: ok, scheduled: false, needsManualRefresh: !ok };
        finalState = writeUpdateState(dataDir, patchRestart(ok), now);
        notifyAfterRestart({ restarted: ok, needsManualRefresh: !ok });
      }
    } else {
      notifyAfterRestart({ restarted: false, needsManualRefresh: true });
    }

    return {
      updated: true,
      fromVersion: version,
      toVersion: targetVersion,
      filesUpdated: applied.filesUpdated,
      restart: restartResult,
      sidecar: {
        stopped: Number(sidecarStopOutcome?.stopped || 0),
        skippedBusy: sidecarSkippedBusy,
        notice: sidecarNotice
      },
      state: {
        ...finalState,
        restarted: Boolean(restartResult?.restarted),
        needsManualRefresh: Boolean(restartResult?.needsManualRefresh)
      }
    };
  } catch (err) {
    const errorMsg = redactCredentialText(err?.message || '自动更新失败').slice(0, 240);
    const status = err?.rolledBack ? 'rolled-back' : 'failed';
    const isIncompatible = Boolean(targetVersion && INCOMPATIBLE_BUNDLE_ERR_RE.test(errorMsg));
    writeUpdateState(dataDir, {
      status,
      currentVersion: version,
      latestVersion: targetVersion,
      ...(isIncompatible ? { incompatibleVersion: targetVersion } : {}),
      error: errorMsg
    }, now);
    appendEvent({
      ts: now,
      event: 'AutoUpdate',
      rule: 'auto_update',
      action: status,
      conversationId: '',
      target: targetVersion ? `v${version} -> v${targetVersion}` : `v${version}`,
      reason: errorMsg,
      estimatedSavedUsd: 0
    }, { dataDir });
    if (err?.message && detectCredentialLabel(err.message)) {
      throw Object.assign(new Error(errorMsg), { rolledBack: Boolean(err.rolledBack) });
    }
    throw err;
  } finally {
    if (lockNonce) releaseUpdateLock(dataDir, lockNonce);
  }
}

/**
 * 单次后台静默轮询判定：
 * 1. autoCheckOnStart 开启且距上次检查达到间隔 -> 静默查询 GitHub Releases
 * 2. autoInstallOnIdle 开启且存在可安装新版本且全部会话空闲 -> 自动 SHA256 校验覆盖并在具备凭据时热刷新 MCP
 */
export async function runBackgroundPollOnce({
  dataDir,
  pluginRoot,
  appDataDir,
  currentVersion,
  fetcher = globalThis.fetch,
  restartFn = triggerMcpRestart,
  stopSidecarFn = stopSidecarInstances,
  isBusyFn = () => hasRunningConversations({ appDataDir }),
  now = Date.now()
} = {}) {
  const settings = loadSettings({ dataDir });
  if (!settings.enabled) {
    return { skipped: true, reason: 'plugin_disabled' };
  }

  const au = settings.autoUpdate || {};
  if (!au.autoCheckOnStart && !au.autoInstallOnIdle) {
    return { skipped: true, reason: 'disabled' };
  }

  const version = currentVersion || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const intervalMs = Math.max(1, Number(au.checkIntervalHours || 6)) * 3600 * 1000;
  let state = readUpdateState({ dataDir, currentVersion: version, now });
  let checkedNow = false;

  if (au.autoCheckOnStart && (state.lastCheckedAt <= 0 || now - state.lastCheckedAt >= intervalMs)) {
    const checkOut = await runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: version,
      repository: au.repository,
      fetcher,
      now
    });
    state = checkOut.state;
    checkedNow = true;
  }

  if (
    au.autoInstallOnIdle &&
    pluginRoot &&
    state.status === 'available' &&
    state.canInstall &&
    state.latestVersion &&
    compareVersions(state.latestVersion, version) > 0
  ) {
    if (state.incompatibleVersion && compareVersions(state.incompatibleVersion, state.latestVersion) === 0) {
      return {
        skipped: true,
        updated: false,
        checkedNow,
        reason: 'incompatible_bundle_manual_only',
        status: state.status
      };
    }
    if (isBusyFn()) {
      return { skipped: true, updated: false, checkedNow, reason: 'sessions_busy', status: state.status };
    }
    try {
      return await runUpdateInstall({
        dataDir,
        pluginRoot,
        currentVersion: version,
        repository: au.repository,
        triggerSource: 'auto',
        isBusyFn,
        fetcher,
        restartFn,
        stopSidecarFn,
        deferRestartMs: 0,
        now
      });
    } catch (err) {
      return { skipped: false, updated: false, checkedNow, status: 'failed', error: redactCredentialText(err?.message || err) };
    }
  }

  return {
    skipped: !checkedNow,
    updated: false,
    checkedNow,
    reason: checkedNow ? '' : 'interval_not_elapsed',
    status: state.status
  };
}

/**
 * 启动后台静默定时轮询器（全部定时器均调用 .unref()，绝不阻止进程正常退出）
 */
export function startBackgroundUpdater({
  dataDir,
  pluginRoot,
  appDataDir,
  fetcher = globalThis.fetch,
  restartFn = triggerMcpRestart,
  isBusyFn,
  startupDelayMs = STARTUP_DELAY_MS,
  tickIntervalMs = POLL_TICK_MS
} = {}) {
  let running = false;
  const trigger = async () => {
    if (running) return;
    running = true;
    try {
      await runBackgroundPollOnce({ dataDir, pluginRoot, appDataDir, fetcher, restartFn, isBusyFn });
    } catch {
      // Fail-Open 静默吞掉异常，绝不令 MCP Server 崩溃
    } finally {
      running = false;
    }
  };

  const initialTimer = setTimeout(() => { void trigger(); }, startupDelayMs);
  initialTimer.unref?.();

  const periodicTimer = setInterval(() => { void trigger(); }, tickIntervalMs);
  periodicTimer.unref?.();

  return {
    stop() {
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    },
    triggerNow: trigger
  };
}
