/**
 * 天工（TianGong）项目策略、两档画像、仓库共享层与本机私有叠加层四层合并引擎
 * 零第三方运行时依赖、严禁引入 SQLite 数据库模块，全链路 Fail-Open（Hook 单次执行预算 <= 1ms）
 */

import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { appendEvent } from './events.mjs';
import {
  CAT_DRAGON_HARD_DENIED_KEYS,
  MAX_REPO_POLICY_BYTES,
  MAX_STACK_TAG_LEN,
  MAX_STACK_TAGS,
  POLICY_HARD_DENIED_KEYS,
  POLICY_HARD_DENIED_PREFIXES,
  PROJECT_PROFILES,
  REPO_POLICY_ALLOWED_KEYS,
  REPO_POLICY_BOOL_TRUE_ONLY_KEYS,
  REPO_POLICY_ENUM_ORDER_MAP,
  REPO_POLICY_TIGHTEN_MAX_BOUNDS,
  REPO_POLICY_TIGHTEN_MAX_KEYS,
  REPO_POLICY_TIGHTEN_MIN_KEYS,
  REPO_POLICY_UNION_ARRAY_KEYS
} from './evolution-contract.mjs';
import {
  DEFAULT_SETTINGS,
  getPluginDataDir,
  sanitizeSettings
} from './settings.mjs';
import { normalizeModelId } from './models.mjs';
import { parseCheckedJson, requireCredentialFree } from './checked-json.mjs';
import { isManagedHomePath, assertManagedFile, readManagedRecord } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { REPO_TIANGONG_DIRNAME, ensureRepoTiangongMigrated, getRepoTiangongPath } from './repo-tiangong.mjs';

export const EFFECTIVE_POLICY_META_SYMBOL = Symbol.for('tiangong.projectPolicyMeta');

/**
 * 两档项目画像差异表（严格对照 B3 矩阵；不触及 repoHygiene.*、safetyFence.*、额度、缓存与记忆召回）
 */
export const PROFILE_DIFFS = Object.freeze({
  heavy_engineering: Object.freeze({
    'dailyReview.enabled': true,
    'dailyReview.commitGateEnabled': true,
    'dailyReview.stopGateEnabled': true,
    'liveVerification.enabled': true,
    'liveVerification.stopGateEnabled': true,
    'swarmWorkflow.requireBlueprintGate': true,
    'uiCraft.autoInjectEnabled': true,
    'sculta3d.autoInjectEnabled': true
  }),
  light_mode: Object.freeze({
    'dailyReview.enabled': false,
    'dailyReview.commitGateEnabled': false,
    'dailyReview.stopGateEnabled': false,
    'liveVerification.enabled': false,
    'liveVerification.stopGateEnabled': false,
    'swarmWorkflow.requireBlueprintGate': false,
    'uiCraft.autoInjectEnabled': false,
    'sculta3d.autoInjectEnabled': false
  })
});

const VALID_PROFILES_SET = new Set(PROJECT_PROFILES);
const REPO_ALLOWED_KEY_SET = new Set(REPO_POLICY_ALLOWED_KEYS);
const REPO_TIGHTEN_MIN_SET = new Set(REPO_POLICY_TIGHTEN_MIN_KEYS);
const REPO_TIGHTEN_MAX_SET = new Set(REPO_POLICY_TIGHTEN_MAX_KEYS);
const REPO_BOOL_TRUE_ONLY_SET = new Set(REPO_POLICY_BOOL_TRUE_ONLY_KEYS);
const REPO_ENUM_ORDER_KEYS = Object.keys(REPO_POLICY_ENUM_ORDER_MAP);
const REPO_ENUM_ORDER_SET = new Set(REPO_ENUM_ORDER_KEYS);
const REPO_UNION_ARRAY_SET = new Set(REPO_POLICY_UNION_ARRAY_KEYS);
const CAT_DRAGON_REPO_ALLOWED_KEYS = Object.freeze([
  ...REPO_POLICY_TIGHTEN_MAX_KEYS,
  ...REPO_POLICY_BOOL_TRUE_ONLY_KEYS,
  ...REPO_ENUM_ORDER_KEYS,
  ...REPO_POLICY_UNION_ARRAY_KEYS
]);
const CAT_DRAGON_REPO_ALLOWED_KEY_SET = new Set(CAT_DRAGON_REPO_ALLOWED_KEYS);
const CAT_DRAGON_HARD_DENIED_KEY_SET = new Set(CAT_DRAGON_HARD_DENIED_KEYS);
const PRIVATE_CAT_DRAGON_HARD_DENIED_KEY_SET = new Set(['catRideDragon.schemaVersion']);
const REPO_HARD_DENIED_KEY_SET = new Set(POLICY_HARD_DENIED_KEYS);
const REPO_HARD_DENIED_PREFIX_LIST = [...POLICY_HARD_DENIED_PREFIXES];
// 本机私有 overlay 允许调节 evolution.* 运行期开关，仍硬拒绝安全围栏、防切 3P、缓存保护、卫生硬伤、主总开关与自动更新
const PRIVATE_HARD_DENIED_PREFIX_LIST = POLICY_HARD_DENIED_PREFIXES.filter((p) => p !== 'evolution.');
const MASTER_KILLSWITCH_DENIED_KEYS = new Set([
  'enabled',
  'quotaGuard.enabled',
  'modules.quotaGuard.enabled',
  'repoHygiene.enabled',
  'modules.quotaGuard.repoHygiene.enabled'
]);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TIGHTEN_MIN_BOUNDS = Object.freeze({
  'dailyReview.minSubstantiveFiles': { min: 1, max: 50 },
  'dailyReview.minChangedLines': { min: 10, max: 5000 }
});

const DOC_ONLY_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.pdf', '.doc', '.docx', '.rtf', '.org', '.tex'
]);
const DOC_ONLY_BASENAMES = new Set(['license', 'license.txt', 'license.md', 'notice', 'copying']);
const DOC_ONLY_ALLOWED_DIRS = new Set(['docs', 'doc', 'notes', 'assets', 'images', 'img', 'media', 'attachments']);

const policyMetaMap = new WeakMap();

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hasUtf8BomBytes(buf) {
  return Boolean(buf && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf);
}

function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 某些虚拟卷不支持 native realpath，回退标准实现
    }
  }
  return realpathSync(targetPath);
}

function isInsideDir(rootDir, targetAbs) {
  const rel = relative(rootDir, targetAbs).replace(/\\/g, '/');
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function normalizePathForCompare(p) {
  const norm = String(p || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * 构建 DEFAULT_SETTINGS 叶节点映射表（短键 <-> 路径数组、全路径别名映射）
 */
function buildSettingsKeyRegistry() {
  const shortToPath = new Map();
  const aliasToShort = new Map();
  const allShortKeys = [];

  const register = (shortKey, pathParts, extraAliases = []) => {
    if (!shortToPath.has(shortKey)) {
      shortToPath.set(shortKey, pathParts);
      allShortKeys.push(shortKey);
    }
    aliasToShort.set(shortKey, shortKey);
    const fullKey = pathParts.join('.');
    aliasToShort.set(fullKey, shortKey);
    for (const alias of extraAliases) {
      aliasToShort.set(alias, shortKey);
    }
  };

  const walk = (node, pathParts) => {
    if (!isPlainObject(node)) {
      if (
        pathParts.length === 1 &&
        (pathParts[0] === 'schemaVersion' || pathParts[0] === 'forkOrigin' || pathParts[0] === 'forkSchemaVersion')
      ) {
        return;
      }
      let shortKey = pathParts.join('.');
      const extras = [];
      if (pathParts[0] === 'modules' && pathParts[1] === 'quotaGuard' && pathParts.length > 3) {
        shortKey = pathParts.slice(2).join('.');
        if (shortKey === 'quota.blockThirdPartyPool') {
          extras.push('blockThirdPartyPool');
        }
      } else if (
        pathParts[0] === 'modules' &&
        pathParts[1] === 'insights' &&
        pathParts[2] === 'reminders' &&
        pathParts.length > 3
      ) {
        shortKey = pathParts.slice(2).join('.');
        extras.push(pathParts.slice(1).join('.'));
      } else if (pathParts[0] === 'modules' && pathParts.length > 1) {
        shortKey = pathParts.slice(1).join('.');
      }
      register(shortKey, pathParts, extras);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      walk(v, [...pathParts, k]);
    }
  };

  walk(DEFAULT_SETTINGS, []);
  return { shortToPath, aliasToShort, allShortKeys };
}

const KEY_REGISTRY = buildSettingsKeyRegistry();

/**
 * 将外部键名规范化为标准短键（剥离 modules.quotaGuard. / modules. 前缀与已知别名）
 */
export function canonicalizePolicyKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return '';
  if (KEY_REGISTRY.aliasToShort.has(trimmed)) {
    return KEY_REGISTRY.aliasToShort.get(trimmed);
  }
  if (trimmed.startsWith('modules.quotaGuard.')) {
    const stripped = trimmed.slice('modules.quotaGuard.'.length);
    return KEY_REGISTRY.aliasToShort.get(stripped) || stripped;
  }
  if (trimmed.startsWith('modules.insights.reminders.')) {
    const stripped = trimmed.slice('modules.insights.'.length);
    return KEY_REGISTRY.aliasToShort.get(stripped) || stripped;
  }
  if (trimmed.startsWith('modules.')) {
    const stripped = trimmed.slice('modules.'.length);
    return KEY_REGISTRY.aliasToShort.get(stripped) || stripped;
  }
  return trimmed;
}

function getValueByPath(obj, pathParts) {
  let cur = obj;
  for (const part of pathParts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setValueByPath(obj, pathParts, val) {
  let cur = obj;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    const part = pathParts[i];
    if (FORBIDDEN_PROTO_KEYS.has(part)) return false;
    if (!isPlainObject(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part];
  }
  const leaf = pathParts[pathParts.length - 1];
  if (FORBIDDEN_PROTO_KEYS.has(leaf)) return false;
  cur[leaf] = val;
  return true;
}

function getSettingByKey(settingsObj, shortKey) {
  const pathParts = KEY_REGISTRY.shortToPath.get(shortKey);
  if (!pathParts) return undefined;
  return getValueByPath(settingsObj, pathParts);
}

function setSettingByKey(settingsObj, shortKey, val) {
  const pathParts = KEY_REGISTRY.shortToPath.get(shortKey);
  if (!pathParts) return false;
  return setValueByPath(settingsObj, pathParts, val);
}

/**
 * 展平嵌套覆盖对象为扁平点路径列表（严防原型污染与超深递归）
 */
function flattenOverrideEntries(obj, prefix = '', depth = 0, out = []) {
  if (!isPlainObject(obj) || depth > 6) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || v === undefined) continue;
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) {
      const entries = Object.entries(v);
      if (entries.length === 0) {
        out.push([nextKey, v]);
      } else {
        flattenOverrideEntries(v, nextKey, depth + 1, out);
      }
    } else {
      out.push([nextKey, v]);
    }
  }
  return out;
}

/**
 * 判断规范键是否命中硬拒绝清单（scope: 'repo' | 'private'）
 */
export function isHardDeniedPolicyKey(rawKey, { scope = 'repo' } = {}) {
  const raw = String(rawKey || '').trim();
  if (!raw) return false;
  const canon = canonicalizePolicyKey(raw);
  if (
    REPO_HARD_DENIED_KEY_SET.has(raw) ||
    REPO_HARD_DENIED_KEY_SET.has(canon) ||
    MASTER_KILLSWITCH_DENIED_KEYS.has(raw) ||
    MASTER_KILLSWITCH_DENIED_KEYS.has(canon)
  ) {
    return true;
  }
  if (scope === 'private') {
    if (PRIVATE_CAT_DRAGON_HARD_DENIED_KEY_SET.has(raw) || PRIVATE_CAT_DRAGON_HARD_DENIED_KEY_SET.has(canon)) {
      return true;
    }
  } else if (CAT_DRAGON_HARD_DENIED_KEY_SET.has(raw) || CAT_DRAGON_HARD_DENIED_KEY_SET.has(canon)) {
    return true;
  }
  const prefixes = scope === 'private' ? PRIVATE_HARD_DENIED_PREFIX_LIST : REPO_HARD_DENIED_PREFIX_LIST;
  for (const prefix of prefixes) {
    const bareGroup = prefix.slice(0, -1);
    if (canon.startsWith(prefix) || canon === bareGroup) {
      return true;
    }
  }
  return false;
}

function sanitizePolicyGlobs(rawList) {
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > 256 || /[\x00-\x1f\x7f]/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

function sanitizeStackTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const tags = [];
  const seen = new Set();
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > MAX_STACK_TAG_LEN) continue;
    const dedupKey = clean.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    tags.push(clean);
    if (tags.length >= MAX_STACK_TAGS) break;
  }
  return tags;
}

function emitPolicyEvent(rule, { action = 'deny', target = '', reason = '', dataDir, now = Date.now(), emitEvents = true } = {}) {
  if (!emitEvents || !dataDir) return;
  appendEvent({
    ts: now,
    event: 'ProjectPolicy',
    rule,
    action,
    conversationId: '',
    target: String(target || '').slice(0, 120),
    reason: String(reason || '').slice(0, 400)
  }, { dataDir });
}

function safeWorkspaceHash(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return '';
  try {
    return workspaceHash(workspaceRoot, { requireExists: false });
  } catch {
    return '';
  }
}

export function getRepoPolicyPath(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return '';
  return getRepoTiangongPath(workspaceRoot.trim(), 'policy');
}

export function getPrivatePolicyPath(workspaceRoot, { dataDir } = {}) {
  const hash = safeWorkspaceHash(workspaceRoot);
  if (!hash) return '';
  return privatePolicyPathByHash(hash, dataDir);
}

function privatePolicyPathByHash(hash, dataDir) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{16}$/.test(hash)) throw new Error('无效项目标识');
  return join(getPluginDataDir(dataDir), 'projects', hash, 'policy.json');
}

// 自动任务只持有账本里的项目标识，不能据此猜测或访问项目目录。区分未配置和读取失败。
export function readPrivatePolicyByHash(hash, { dataDir } = {}) {
  const filePath = privatePolicyPathByHash(hash, dataDir);
  const { value } = readPrivateRecord(filePath, dataDir);
  if (value?.overrides !== undefined && !isPlainObject(value.overrides)) throw new Error('私有项目策略格式有误');
  return privateOverlay(value, filePath);
}

/**
 * 读取并校验工作区共享配置 .tiangong/policy.json
 * - 严格路径防逃逸（realpathSync）、大小 <= 64KB、拒绝 UTF-8 BOM、校验 version === 1
 * - 任一合法性校验失败时整文件忽略并记录 policy_repo_invalid 事件，Fail-Open 返回 null
 */
export function loadRepoPolicyConfig(workspaceRoot, { dataDir, now = Date.now(), emitEvents = true } = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null;
    const absRoot = resolve(workspaceRoot.trim());
    if (!existsSync(absRoot)) return null;

    ensureRepoTiangongMigrated(absRoot);
    const cfgPath = getRepoTiangongPath(absRoot, 'policy');
    let hasLstat = false;
    try {
      lstatSync(cfgPath);
      hasLstat = true;
    } catch {
      // 文件不存在属正常情况，无需记错误事件
      hasLstat = false;
    }
    if (!hasLstat) {
      // 检查 .tiangong 目录本身是否为逃逸到工作区外的符号链接
      const tiangongDir = join(absRoot, REPO_TIANGONG_DIRNAME);
      try {
        const dirLstat = lstatSync(tiangongDir);
        if (dirLstat.isSymbolicLink()) {
          const realRoot = normalizePathForCompare(safeRealpath(absRoot));
          const realDir = normalizePathForCompare(safeRealpath(tiangongDir));
          if (!isInsideDir(realRoot, realDir)) {
            emitPolicyEvent('policy_repo_invalid', {
              action: 'ignore',
              target: '.tiangong/policy.json',
              reason: '工作区 .tiangong 目录存在越界符号链接，已忽略共享配置',
              dataDir,
              now,
              emitEvents
            });
          }
        }
      } catch {
        // .tiangong 不存在属常态
      }
      return null;
    }

    // 工作区内部路径与 realpath 防符号链接逃逸校验
    if (!isInsideDir(absRoot, cfgPath)) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: '共享配置文件路径越出工作区根目录，已整文件忽略',
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    let realInside = false;
    try {
      const realRoot = normalizePathForCompare(safeRealpath(absRoot));
      const realCfg = normalizePathForCompare(safeRealpath(cfgPath));
      realInside = isInsideDir(realRoot, realCfg);
    } catch {
      realInside = false;
    }
    if (!realInside || !isManagedHomePath(absRoot, cfgPath)) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: '共享配置文件存在悬空或越界符号链接，已整文件忽略',
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    const st = statSync(cfgPath);
    if (!st.isFile()) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: '共享配置目标不是常规文件，已整文件忽略',
        dataDir,
        now,
        emitEvents
      });
      return null;
    }
    if (st.size > MAX_REPO_POLICY_BYTES) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: `共享配置文件体积（${st.size} 字节）超过 ${MAX_REPO_POLICY_BYTES} 字节上限，已整文件忽略`,
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    const rawBuf = readFileSyncWithRetry(cfgPath, { encoding: null });
    if (!rawBuf) return null;
    if (rawBuf.length > MAX_REPO_POLICY_BYTES) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: `共享配置文件超过 ${MAX_REPO_POLICY_BYTES} 字节上限，已整文件忽略`,
        dataDir,
        now,
        emitEvents
      });
      return null;
    }
    if (hasUtf8BomBytes(rawBuf)) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: '共享配置文件包含 UTF-8 BOM，已整文件忽略',
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    let parsed;
    try {
      parsed = parseCheckedJson(new TextDecoder('utf8', { fatal: true }).decode(rawBuf));
    } catch {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: '共享配置含疑似凭据、编码错误或无效 JSON，已整文件忽略',
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    if (!isPlainObject(parsed) || parsed.version !== 1) {
      emitPolicyEvent('policy_repo_invalid', {
        action: 'ignore',
        target: '.tiangong/policy.json',
        reason: `共享配置文件缺少有效 version === 1（实际：${isPlainObject(parsed) ? String(parsed.version) : typeof parsed}），已整文件忽略`,
        dataDir,
        now,
        emitEvents
      });
      return null;
    }

    const rawProfile = typeof parsed.profile === 'string' ? parsed.profile.trim() : '';
    const profile = VALID_PROFILES_SET.has(rawProfile) ? rawProfile : '';
    const stackTags = sanitizeStackTags(parsed.stackTags);

    const overrides = Object.create(null);
    const deniedKeys = [];
    const ignoredKeys = [];
    if (isPlainObject(parsed.overrides)) {
      for (const [rawKey, rawVal] of flattenOverrideEntries(parsed.overrides)) {
        const canonKey = canonicalizePolicyKey(rawKey);
        if (!canonKey) continue;

        if (REPO_ALLOWED_KEY_SET.has(canonKey)) {
          if (REPO_TIGHTEN_MIN_SET.has(canonKey)) {
            if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
              overrides[canonKey] = Math.trunc(rawVal);
            } else {
              ignoredKeys.push(canonKey);
              emitPolicyEvent('policy_ignored_key', {
                action: 'ignore',
                target: canonKey,
                reason: `仓库配置白名单整数键 ${canonKey} 类型非法，已忽略`,
                dataDir,
                now,
                emitEvents
              });
            }
          } else if (typeof rawVal === 'boolean') {
            overrides[canonKey] = rawVal;
          } else {
            ignoredKeys.push(canonKey);
            emitPolicyEvent('policy_ignored_key', {
              action: 'ignore',
              target: canonKey,
              reason: `仓库配置白名单布尔键 ${canonKey} 类型非法，已忽略`,
              dataDir,
              now,
              emitEvents
            });
          }
          continue;
        }

        if (CAT_DRAGON_REPO_ALLOWED_KEY_SET.has(canonKey)) {
          if (REPO_TIGHTEN_MAX_SET.has(canonKey)) {
            if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
              overrides[canonKey] = Math.trunc(rawVal);
            } else {
              if (!ignoredKeys.includes(canonKey)) ignoredKeys.push(canonKey);
              emitPolicyEvent('policy_ignored_key', {
                action: 'ignore',
                target: canonKey,
                reason: `仓库配置白名单上限整数键 ${canonKey} 类型非法，已忽略`,
                dataDir,
                now,
                emitEvents
              });
            }
          } else if (REPO_BOOL_TRUE_ONLY_SET.has(canonKey)) {
            if (typeof rawVal === 'boolean') {
              overrides[canonKey] = rawVal;
            } else {
              if (!ignoredKeys.includes(canonKey)) ignoredKeys.push(canonKey);
              emitPolicyEvent('policy_ignored_key', {
                action: 'ignore',
                target: canonKey,
                reason: `仓库配置白名单单向布尔键 ${canonKey} 类型非法，已忽略`,
                dataDir,
                now,
                emitEvents
              });
            }
          } else if (REPO_ENUM_ORDER_SET.has(canonKey)) {
            const allowedOrder = REPO_POLICY_ENUM_ORDER_MAP[canonKey];
            const cleanEnum = typeof rawVal === 'string' ? rawVal.trim() : '';
            if (cleanEnum && allowedOrder.includes(cleanEnum)) {
              overrides[canonKey] = cleanEnum;
            } else {
              if (!ignoredKeys.includes(canonKey)) ignoredKeys.push(canonKey);
              emitPolicyEvent('policy_ignored_key', {
                action: 'ignore',
                target: canonKey,
                reason: `仓库配置白名单枚举键 ${canonKey} 取值非法，已忽略`,
                dataDir,
                now,
                emitEvents
              });
            }
          } else if (REPO_UNION_ARRAY_SET.has(canonKey)) {
            if (Array.isArray(rawVal)) {
              overrides[canonKey] = sanitizePolicyGlobs(rawVal);
            } else {
              if (!ignoredKeys.includes(canonKey)) ignoredKeys.push(canonKey);
              emitPolicyEvent('policy_ignored_key', {
                action: 'ignore',
                target: canonKey,
                reason: `仓库配置白名单数组键 ${canonKey} 类型非法，已忽略`,
                dataDir,
                now,
                emitEvents
              });
            }
          }
          continue;
        }

        if (isHardDeniedPolicyKey(rawKey, { scope: 'repo' })) {
          if (!deniedKeys.includes(canonKey)) deniedKeys.push(canonKey);
          emitPolicyEvent('policy_denied_key', {
            action: 'deny',
            target: canonKey,
            reason: `仓库共享配置尝试覆盖硬拒绝键 ${canonKey}，已拦截并忽略`,
            dataDir,
            now,
            emitEvents
          });
        } else {
          if (!ignoredKeys.includes(canonKey)) ignoredKeys.push(canonKey);
          emitPolicyEvent('policy_ignored_key', {
            action: 'ignore',
            target: canonKey,
            reason: `仓库共享配置键 ${canonKey} 不在 10 键白名单内，已忽略`,
            dataDir,
            now,
            emitEvents
          });
        }
      }
    }

    return {
      version: 1,
      profile,
      stackTags,
      overrides,
      deniedKeys,
      ignoredKeys,
      filePath: cfgPath
    };
  } catch {
    return null;
  }
}

/**
 * 读取工作区本机私有叠加层 ${PLUGIN_DATA}/projects/<hash>/policy.json（含 BOM / 超 64KB / 损坏 JSON 一律 Fail-Open 返回 null）
 */
export function loadPrivatePolicyOverlay(workspaceRoot, { dataDir } = {}) {
  try {
    const filePath = getPrivatePolicyPath(workspaceRoot, { dataDir });
    if (!filePath || !existsSync(filePath)) return null;
    return privateOverlay(readPrivateRecord(filePath, dataDir).value, filePath);
  } catch {
    return null;
  }
}

function readPrivateRecord(filePath, dataDir) {
  return readManagedRecord(getPluginDataDir(dataDir), filePath, { maxBytes: MAX_REPO_POLICY_BYTES, allowBom: false });
}

function privateOverlay(parsed, filePath) {
  if (!parsed) return null;
  if (parsed.version !== undefined && parsed.version !== 1) throw new Error('无法写回此版本的私有项目策略');

  const rawProfile = typeof parsed.profile === 'string' ? parsed.profile.trim() : '';
  const profile = VALID_PROFILES_SET.has(rawProfile) ? rawProfile : '';

  const overrides = {};
  const deniedKeys = [];
  if (isPlainObject(parsed.overrides)) {
    for (const [rawKey, rawVal] of flattenOverrideEntries(parsed.overrides)) {
      const canonKey = canonicalizePolicyKey(rawKey);
      if (!canonKey || canonKey === 'schemaVersion') continue;
      if (isHardDeniedPolicyKey(rawKey, { scope: 'private' })) {
        if (!deniedKeys.includes(canonKey)) deniedKeys.push(canonKey);
        continue;
      }
      if (KEY_REGISTRY.shortToPath.has(canonKey)) {
        overrides[canonKey] = rawVal;
      }
    }
  }

  return {
    version: 1,
    profile,
    overrides,
    deniedKeys,
    lightModeSuggestionDismissed: Boolean(parsed.lightModeSuggestionDismissed),
    updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0,
    filePath
  };
}

/**
 * 原子保存工作区本机私有叠加层 ${PLUGIN_DATA}/projects/<hash>/policy.json（自动过滤硬拒绝键与原型污染键）
 */
export function savePrivatePolicyOverlay(workspaceRoot, patch, { dataDir } = {}) {
  const filePath = getPrivatePolicyPath(workspaceRoot, { dataDir });
  if (!filePath) {
    throw new Error('保存私有项目策略失败：工作区路径不能为空。');
  }

  assertManagedFile(getPluginDataDir(dataDir), filePath + '.lock');
  requireCredentialFree(patch);
  return withFileLockSync(`${filePath}.lock`, () => {
    const record = readPrivateRecord(filePath, dataDir);
    const existing = privateOverlay(record.value, filePath);
    const nextOverrides = existing ? { ...existing.overrides } : {};
    let nextProfile = existing?.profile || '';
    let nextDismissed = Boolean(existing?.lightModeSuggestionDismissed);

    if (isPlainObject(patch)) {
      if (Object.prototype.hasOwnProperty.call(patch, 'profile')) {
        if (patch.profile === null || patch.profile === '') {
          nextProfile = '';
        } else if (typeof patch.profile === 'string' && VALID_PROFILES_SET.has(patch.profile.trim())) {
          nextProfile = patch.profile.trim();
        }
      }

      if (Object.prototype.hasOwnProperty.call(patch, 'lightModeSuggestionDismissed')) {
        nextDismissed = Boolean(patch.lightModeSuggestionDismissed);
      }

      if (isPlainObject(patch.overrides)) {
        for (const [rawKey, rawVal] of flattenOverrideEntries(patch.overrides)) {
          const canonKey = canonicalizePolicyKey(rawKey);
          if (!canonKey || canonKey === 'schemaVersion') continue;
          if (isHardDeniedPolicyKey(rawKey, { scope: 'private' })) continue;
          if (!KEY_REGISTRY.shortToPath.has(canonKey)) continue;
          if (rawVal === null) {
            delete nextOverrides[canonKey];
          } else {
            nextOverrides[canonKey] = rawVal;
          }
        }
        // 支持通过传入 explicit null（{ key: null }）清除某个私有覆盖项
        for (const [rawKey, rawVal] of Object.entries(patch.overrides)) {
          if (FORBIDDEN_PROTO_KEYS.has(rawKey) || rawVal !== null) continue;
          const canonKey = canonicalizePolicyKey(rawKey);
          if (canonKey) delete nextOverrides[canonKey];
        }
      }
    }

    const doc = {
      version: 1,
      profile: nextProfile,
      overrides: nextOverrides,
      lightModeSuggestionDismissed: nextDismissed,
      updatedAt: Date.now()
    };

    record.write({ ...record.value, ...doc });
    return {
      ...doc,
      deniedKeys: [],
      filePath
    };
  });
}

function buildInitialSources() {
  const sources = {};
  for (const key of KEY_REGISTRY.allShortKeys) {
    sources[key] = 'global';
  }
  return sources;
}

function attachPolicyMeta(settingsObj, meta) {
  policyMetaMap.set(settingsObj, meta);
  if (settingsObj && typeof settingsObj === 'object' && Object.isExtensible(settingsObj)) {
    try {
      Object.defineProperty(settingsObj, EFFECTIVE_POLICY_META_SYMBOL, {
        value: meta,
        enumerable: false,
        configurable: true,
        writable: true
      });
    } catch {
      // 不可扩展对象仅保留 WeakMap 关联，Fail-Open
    }
  }
  return settingsObj;
}

export function getEffectivePolicyMeta(effectiveSettings) {
  if (!effectiveSettings || typeof effectiveSettings !== 'object') return null;
  return policyMetaMap.get(effectiveSettings) || effectiveSettings[EFFECTIVE_POLICY_META_SYMBOL] || null;
}

function applyRepoTightenMax(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts) {
  const bounds = REPO_POLICY_TIGHTEN_MAX_BOUNDS[key];
  const candidate = Math.min(bounds.max, Math.max(bounds.min, Math.trunc(repoVal)));
  const clampedBase = typeof baseVal === 'number'
    ? Math.min(bounds.max, Math.max(bounds.min, Math.trunc(baseVal)))
    : undefined;
  const clampedCur = typeof curVal === 'number'
    ? Math.min(bounds.max, Math.max(bounds.min, Math.trunc(curVal)))
    : undefined;
  if (
    typeof baseVal === 'number' &&
    typeof curVal === 'number' &&
    repoVal <= baseVal &&
    repoVal <= curVal &&
    candidate <= clampedBase &&
    candidate <= clampedCur
  ) {
    setSettingByKey(effective, key, candidate);
    sources[key] = 'repo';
  } else {
    if (typeof baseVal === 'number') {
      setSettingByKey(effective, key, baseVal);
    }
    sources[key] = 'global';
    relaxedKeys.push(key);
    emitPolicyEvent('policy_relax_denied', {
      ...eventOpts,
      action: 'deny',
      target: key,
      reason: `仓库配置尝试放宽 ${key}（请求 ${repoVal} > 全局/当前 ${Math.min(Number(baseVal || 0), Number(curVal || 0))}），已保留严格值`
    });
  }
}

function applyRepoBoolTrueOnly(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts) {
  if (repoVal === true) {
    setSettingByKey(effective, key, true);
    sources[key] = 'repo';
  } else if (baseVal === true || curVal === true) {
    setSettingByKey(effective, key, true);
    sources[key] = 'global';
    relaxedKeys.push(key);
    emitPolicyEvent('policy_relax_denied', {
      ...eventOpts,
      action: 'deny',
      target: key,
      reason: `仓库配置尝试关闭布尔约束 ${key}，已保留严格值 true`
    });
  } else {
    sources[key] = 'global';
  }
}

function applyRepoEnumOrder(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts) {
  const order = REPO_POLICY_ENUM_ORDER_MAP[key];
  const repoIdx = order.indexOf(repoVal);
  const baseIdx = order.indexOf(baseVal);
  const curIdx = order.indexOf(curVal);
  const strictestIdx = Math.max(baseIdx, curIdx);
  if (repoIdx >= 0 && strictestIdx >= 0 && repoIdx >= strictestIdx) {
    setSettingByKey(effective, key, repoVal);
    sources[key] = 'repo';
  } else {
    const keepVal = strictestIdx >= 0 ? order[strictestIdx] : baseVal;
    if (keepVal !== undefined) {
      setSettingByKey(effective, key, keepVal);
    }
    sources[key] = 'global';
    relaxedKeys.push(key);
    emitPolicyEvent('policy_relax_denied', {
      ...eventOpts,
      action: 'deny',
      target: key,
      reason: `仓库配置尝试放宽枚举约束 ${key}（请求 ${String(repoVal)}，严格值 ${String(keepVal)}），已保留严格值`
    });
  }
}

function applyRepoUnionArray(effective, key, repoVal, baseVal, curVal, sources) {
  const baseArr = Array.isArray(baseVal) ? baseVal : [];
  const curArr = Array.isArray(curVal) ? curVal : [];
  const repoArr = Array.isArray(repoVal) ? repoVal : [];
  const merged = sanitizePolicyGlobs([...baseArr, ...curArr, ...repoArr]);
  setSettingByKey(effective, key, merged);
  const baseSet = new Set(sanitizePolicyGlobs(baseArr));
  const addedFromRepo = merged.some((item) => !baseSet.has(item));
  sources[key] = addedFromRepo ? 'repo' : 'global';
}

// The private overlay runs last. Compare against the already tightened value,
// so a rejected preference also keeps its original policy source.
function relaxesDragonPolicy(key, value, current) {
  if (key === 'catRideDragon.enabled' || key === 'catRideDragon.syncBlueprint') {
    return value === true && current !== true;
  }
  if (REPO_TIGHTEN_MAX_SET.has(key)) return value > current;
  if (REPO_BOOL_TRUE_ONLY_SET.has(key)) return current === true && value === false;
  if (REPO_ENUM_ORDER_SET.has(key)) {
    const order = REPO_POLICY_ENUM_ORDER_MAP[key];
    return order.indexOf(value) < order.indexOf(current);
  }
  return false;
}

/**
 * 执行 B4 四层合并算法并返回完整诊断视图（含最终生效设置、画像、来源映射与拒绝列表）
 */
export function resolveEffectivePolicy(baseSettings, workspaceRoot, { dataDir, now = Date.now(), emitEvents = true } = {}) {
  const safeBase = isPlainObject(baseSettings) ? baseSettings : DEFAULT_SETTINGS;
  const globalProfileRaw = safeBase?.modules?.projectPolicy?.defaultProfile;
  const globalDefaultProfile = VALID_PROFILES_SET.has(globalProfileRaw) ? globalProfileRaw : 'heavy_engineering';
  const wsHash = safeWorkspaceHash(workspaceRoot);
  const sources = buildInitialSources();

  if (!safeBase?.modules?.projectPolicy?.enabled || !wsHash) {
    const meta = {
      profile: globalDefaultProfile,
      workspaceHash: wsHash,
      stackTags: [],
      sources,
      hasRepoConfig: false,
      hasPrivateOverlay: false,
      deniedKeys: [],
      relaxedKeys: [],
      ignoredKeys: []
    };
    return {
      settings: safeBase,
      ...meta,
      repoConfig: null,
      privateOverlay: null
    };
  }

  // 第 4 层：全局用户配置
  let effective = structuredClone(safeBase);
  const allowRepoOverride = safeBase?.modules?.projectPolicy?.allowRepoOverride !== false;

  const repoConfig = loadRepoPolicyConfig(workspaceRoot, { dataDir, now, emitEvents });
  const privateOverlay = loadPrivatePolicyOverlay(workspaceRoot, { dataDir });

  // 画像来源优先级：仓库 profile > 私有 policy.json.profile > 全局 defaultProfile
  const repoProfile = allowRepoOverride && repoConfig?.profile ? repoConfig.profile : '';
  const privateProfile = privateOverlay?.profile || '';
  const profileName = repoProfile || privateProfile || globalDefaultProfile;
  const hasExplicitProfile = Boolean(repoProfile || privateProfile);

  // 第 3 层：画像差异（仅当当前值仍等于内置默认值时才覆盖，尊重用户显式改过的全局配置）
  const profileDiff = PROFILE_DIFFS[profileName] || PROFILE_DIFFS.heavy_engineering;
  for (const [key, profVal] of Object.entries(profileDiff)) {
    const curVal = getSettingByKey(effective, key);
    const defVal = getSettingByKey(DEFAULT_SETTINGS, key);
    if (curVal === defVal) {
      setSettingByKey(effective, key, profVal);
      if (profVal !== curVal || hasExplicitProfile) {
        sources[key] = 'profile';
      }
    }
  }

  const deniedKeys = repoConfig ? [...repoConfig.deniedKeys] : [];
  const ignoredKeys = repoConfig ? [...repoConfig.ignoredKeys] : [];
  const relaxedKeys = [];

  // 第 2 层：仓库共享层（.tiangong/policy.json 10 键白名单，整数只允许按最小值方向收紧）
  if (repoConfig && allowRepoOverride) {
    for (const key of REPO_POLICY_ALLOWED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(repoConfig.overrides, key)) continue;
      const repoVal = repoConfig.overrides[key];
      const globalVal = getSettingByKey(safeBase, key);
      const currentVal = getSettingByKey(effective, key);

      if (REPO_TIGHTEN_MIN_SET.has(key)) {
        const bounds = TIGHTEN_MIN_BOUNDS[key];
        const candidate = Math.min(bounds.max, Math.max(bounds.min, Math.trunc(repoVal)));
        if (
          typeof globalVal === 'number' &&
          typeof currentVal === 'number' &&
          repoVal >= globalVal &&
          repoVal >= currentVal &&
          candidate >= globalVal &&
          candidate >= currentVal
        ) {
          setSettingByKey(effective, key, candidate);
          sources[key] = 'repo';
        } else {
          // 违反方向时保留全局值并记 policy_relax_denied
          if (typeof globalVal === 'number') {
            setSettingByKey(effective, key, globalVal);
          }
          sources[key] = 'global';
          relaxedKeys.push(key);
          emitPolicyEvent('policy_relax_denied', {
            action: 'deny',
            target: key,
            reason: `仓库配置尝试放宽 ${key}（请求 ${repoVal} < 全局/当前 ${Math.max(Number(globalVal || 0), Number(currentVal || 0))}），已保留全局值`,
            dataDir,
            now,
            emitEvents
          });
        }
      } else if (typeof repoVal === 'boolean') {
        setSettingByKey(effective, key, repoVal);
        sources[key] = 'repo';
      }
    }

    const eventOpts = { dataDir, now, emitEvents };
    for (const key of CAT_DRAGON_REPO_ALLOWED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(repoConfig.overrides, key)) continue;
      const repoVal = repoConfig.overrides[key];
      const defVal = getSettingByKey(DEFAULT_SETTINGS, key);
      const rawGlobal = getSettingByKey(safeBase, key);
      const rawCurrent = getSettingByKey(effective, key);
      const baseVal = rawGlobal !== undefined ? rawGlobal : defVal;
      const curVal = rawCurrent !== undefined ? rawCurrent : defVal;

      if (REPO_TIGHTEN_MAX_SET.has(key)) {
        applyRepoTightenMax(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts);
      } else if (REPO_BOOL_TRUE_ONLY_SET.has(key)) {
        applyRepoBoolTrueOnly(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts);
      } else if (REPO_ENUM_ORDER_SET.has(key)) {
        applyRepoEnumOrder(effective, key, repoVal, baseVal, curVal, sources, relaxedKeys, eventOpts);
      } else if (REPO_UNION_ARRAY_SET.has(key)) {
        applyRepoUnionArray(effective, key, repoVal, baseVal, curVal, sources);
      }
    }
  }

  // 第 1 层：本机私有 overlay（最后应用，不能放宽猫猫骑龙的执行权限）
  const prePrivateEffective = structuredClone(effective);
  const prePrivateSources = { ...sources };
  const privateAppliedKeys = [];
  if (privateOverlay) {
    for (const deniedKey of privateOverlay.deniedKeys) {
      if (!deniedKeys.includes(deniedKey)) deniedKeys.push(deniedKey);
      emitPolicyEvent('policy_denied_key', {
        action: 'deny',
        target: deniedKey,
        reason: `私有策略叠加层尝试覆盖硬拒绝键 ${deniedKey}，已拦截并忽略`,
        dataDir,
        now,
        emitEvents
      });
    }

    for (const [key, privVal] of Object.entries(privateOverlay.overrides)) {
      if (isHardDeniedPolicyKey(key, { scope: 'private' })) {
        if (!deniedKeys.includes(key)) deniedKeys.push(key);
        emitPolicyEvent('policy_denied_key', {
          action: 'deny',
          target: key,
          reason: `私有策略叠加层尝试覆盖硬拒绝键 ${key}，已拦截并忽略`,
          dataDir,
          now,
          emitEvents
        });
        continue;
      }
      // 严格基础类型门禁：不合法类型直接跳过，防止后续 sanitizeSettings 覆写前序有效层
      const defVal = getSettingByKey(DEFAULT_SETTINGS, key);
      const typeValid = (
        (typeof defVal === 'boolean' && typeof privVal === 'boolean') ||
        (typeof defVal === 'number' && typeof privVal === 'number' && Number.isFinite(privVal)) ||
        (typeof defVal === 'string' && typeof privVal === 'string') ||
        (Array.isArray(defVal) &&
          Array.isArray(privVal) &&
          privVal.filter((item) => typeof item === 'string' && item.trim() !== '').length > 0)
      );
      if (!typeValid) continue;

      const current = getSettingByKey(prePrivateEffective, key) ?? defVal;
      if (relaxesDragonPolicy(key, privVal, current)) {
        if (!relaxedKeys.includes(key)) relaxedKeys.push(key);
        emitPolicyEvent('policy_relax_denied', {
          action: 'deny', target: key, reason: `私有策略尝试放宽 ${key}，已保留原约束`,
          dataDir, now, emitEvents
        });
        continue;
      }
      const next = REPO_UNION_ARRAY_SET.has(key)
        ? sanitizePolicyGlobs([...current, ...privVal])
        : privVal;
      if (setSettingByKey(effective, key, next)) {
        sources[key] = 'private';
        privateAppliedKeys.push({ key, privVal });
      }
    }
  }

  // 若应用了仓库或私有覆写，通过 sanitizeSettings 做全量边界消毒（保留无私有/仓库干预时原 mock 测试精度）
  if (privateOverlay || (repoConfig && allowRepoOverride)) {
    effective = sanitizeSettings(effective, { dataDir });
    // 若私有 overlay 传入非法枚举/模型/快捷键并被 sanitizeSettings 回退为内置默认，恢复前序层有效值与来源
    for (const { key, privVal } of privateAppliedKeys) {
      const defVal = getSettingByKey(DEFAULT_SETTINGS, key);
      if (typeof defVal !== 'string') continue;
      const sanitizedVal = getSettingByKey(effective, key);
      const isRoleModel = key.startsWith('modelRouting.roles.');
      if (
        sanitizedVal === defVal &&
        privVal.trim().toLowerCase() !== String(defVal).toLowerCase() &&
        (!isRoleModel || normalizeModelId(privVal) !== defVal)
      ) {
        setSettingByKey(effective, key, getSettingByKey(prePrivateEffective, key));
        sources[key] = prePrivateSources[key];
      }
    }
    // 若 sanitize 夹紧了第 2 层整数，确保仍不低于全局阈值（tightenMin）且不高于全局阈值（tightenMax）
    for (const key of REPO_TIGHTEN_MIN_SET) {
      if (sources[key] === 'repo') {
        const gVal = getSettingByKey(safeBase, key);
        const sVal = getSettingByKey(effective, key);
        if (typeof gVal === 'number' && typeof sVal === 'number' && sVal < gVal) {
          setSettingByKey(effective, key, gVal);
          sources[key] = 'global';
        }
      }
    }
    for (const key of REPO_TIGHTEN_MAX_SET) {
      if (sources[key] === 'repo') {
        const rawGlobal = getSettingByKey(safeBase, key);
        const gVal = rawGlobal !== undefined ? rawGlobal : getSettingByKey(DEFAULT_SETTINGS, key);
        const sVal = getSettingByKey(effective, key);
        if (typeof gVal === 'number' && typeof sVal === 'number' && sVal > gVal) {
          setSettingByKey(effective, key, gVal);
          sources[key] = 'global';
        }
      }
    }
  }

  const stackTags = repoConfig?.stackTags ? [...repoConfig.stackTags] : [];
  const meta = {
    profile: profileName,
    workspaceHash: wsHash,
    stackTags,
    sources,
    hasRepoConfig: Boolean(repoConfig),
    hasPrivateOverlay: Boolean(privateOverlay),
    deniedKeys,
    relaxedKeys,
    ignoredKeys
  };

  attachPolicyMeta(effective, meta);

  return {
    settings: effective,
    ...meta,
    repoConfig,
    privateOverlay
  };
}

/**
 * 统一合并入口：返回可直接作为 settings 使用的合并配置对象（附带不可枚举元信息）
 */
export function resolveEffectiveSettings(baseSettings, workspaceRoot, opts = {}) {
  return resolveEffectivePolicy(baseSettings, workspaceRoot, opts).settings;
}

/**
 * 一次性轻量模式建议检测（严格只读，绝不自动改动任何配置）
 * - 命中条件：工作区无 .git，或顶层仅存在 Markdown / 文档类文件
 * - 尊重私有 policy.json 中的 lightModeSuggestionDismissed 忽略标记，以及已处于 light_mode 的状态
 */
export function evaluateLightModeSuggestion(workspaceRoot, { dataDir } = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { shouldSuggest: false, reason: '' };
    }
    const absRoot = resolve(workspaceRoot.trim());
    if (!existsSync(absRoot)) {
      return { shouldSuggest: false, reason: '' };
    }
    const rootStat = statSync(absRoot);
    if (!rootStat.isDirectory()) {
      return { shouldSuggest: false, reason: '' };
    }

    const overlay = loadPrivatePolicyOverlay(absRoot, { dataDir });
    if (overlay?.lightModeSuggestionDismissed) {
      return { shouldSuggest: false, reason: 'dismissed' };
    }
    if (overlay?.profile === 'light_mode') {
      return { shouldSuggest: false, reason: 'already_light_mode' };
    }
    const repoCfg = loadRepoPolicyConfig(absRoot, { dataDir, emitEvents: false });
    if (repoCfg?.profile === 'light_mode') {
      return { shouldSuggest: false, reason: 'already_light_mode' };
    }

    if (!existsSync(join(absRoot, '.git'))) {
      return {
        shouldSuggest: true,
        code: 'no_git',
        reason: '工作区未初始化 .git 仓库，建议切换为轻量模式（light_mode）'
      };
    }

    const entries = readdirSync(absRoot, { withFileTypes: true });
    let docFileCount = 0;
    for (const entry of entries) {
      const name = String(entry.name || '');
      if (!name || name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (!DOC_ONLY_ALLOWED_DIRS.has(name.toLowerCase())) {
          return { shouldSuggest: false, reason: '' };
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const lowerName = name.toLowerCase();
      const ext = extname(lowerName);
      if (DOC_ONLY_EXTS.has(ext) || DOC_ONLY_BASENAMES.has(lowerName)) {
        docFileCount += 1;
      } else {
        return { shouldSuggest: false, reason: '' };
      }
    }

    if (docFileCount > 0) {
      return {
        shouldSuggest: true,
        code: 'docs_only',
        reason: '工作区顶层仅包含 Markdown/文档文件，建议切换为轻量模式（light_mode）'
      };
    }

    return { shouldSuggest: false, reason: '' };
  } catch {
    return { shouldSuggest: false, reason: '' };
  }
}
