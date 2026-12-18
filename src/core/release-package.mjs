/**
 * 天工（TianGong）Release 安装包打包、SHA256 完整性校验与原子回滚安装模块
 * - 严格白名单文件路径，彻底防范 Zip Slip / 符号链接 / Windows 保留设备名
 * - 支持全包 SHA256 与逐文件 SHA256 双重校验
 * - 覆盖安装失败自动回滚，绝不触碰 ${PLUGIN_DATA} 用户数据目录
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { FORK_ORIGIN, isBlockedUpstreamRepo } from './fork-meta.mjs';

export const PACKAGE_ID = 'tiangong';
export const PACKAGE_FORMAT = 1;
export const MAX_BUNDLE_RAW_BYTES = 16 * 1024 * 1024;
export const MAX_BUNDLE_UNZIPPED_BYTES = 24 * 1024 * 1024;

export const DEPLOY_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'README.md',
  'CHANGELOG.md',
  'assets/logo.svg',
  'rules/AGENTS.md',
  'skills/handoff/SKILL.md',
  'skills/flow-image/SKILL.md',
  'skills/pause/SKILL.md',
  'skills/resume/SKILL.md',
  'skills/relay/SKILL.md',
  'skills/review/SKILL.md',
  'skills/sculta-3d/SKILL.md',
  'skills/swarm-playbook/SKILL.md',
  'skills/ui-craft/SKILL.md',
  'skills/ui-craft/references/lexicon.md',
  'skills/evolve/SKILL.md',
  'skills/ride-dragon/SKILL.md',
  'dist/hook-dispatch.mjs',
  'dist/mcp-server.mjs',
  'dist/sidecar.mjs',
  'dist/relaunch-worker.mjs',
  'dist/relay-cli.mjs',
  'dist/blueprint-cli.mjs',
  'dist/ui-audit-cli.mjs',
  'dist/hygiene-audit-cli.mjs',
  'dist/evolution-cli.mjs',
  'dist/catdragon-cli.mjs',
  'sidecars/native-bridge/sidecar.json',
  'sidecars/native-bridge/main.mjs',
  'sidecars/native-bridge/relaunch-antigravity.cmd'
]);

const ALLOWED_ROOT_FILES = new Set([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'CHANGELOG.md'
]);

const ALLOWED_SUBDIRS = new Set([
  'assets',
  'dist',
  'rules',
  'sidecars',
  'skills'
]);

const ALLOWED_SUBDIR_EXTS = new Set([
  '.mjs',
  '.js',
  '.json',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
  '.png',
  '.webp',
  '.cmd'
]);

export const REQUIRED_CORE_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'dist/hook-dispatch.mjs',
  'dist/mcp-server.mjs',
  'dist/sidecar.mjs',
  'dist/relaunch-worker.mjs',
  'dist/relay-cli.mjs',
  'dist/blueprint-cli.mjs',
  'dist/ui-audit-cli.mjs',
  'dist/hygiene-audit-cli.mjs',
  'dist/evolution-cli.mjs',
  'dist/catdragon-cli.mjs',
  'sidecars/native-bridge/sidecar.json',
  'sidecars/native-bridge/main.mjs',
  'sidecars/native-bridge/relaunch-antigravity.cmd'
]);

const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const BASE64_CHARS_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

function isValidBase64String(raw) {
  return typeof raw === 'string' && raw.length % 4 === 0 && BASE64_CHARS_REGEX.test(raw);
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function releaseBundleFilename(version) {
  return `${PACKAGE_ID}-v${version}.bundle.gz`;
}

export function releaseZipFilename(version) {
  return `${PACKAGE_ID}-v${version}.zip`;
}

/**
 * 校验包内相对路径是否安全且处于允许的运行时目录与扩展名白名单内
 * （与 DEPLOY_FILES 解耦，确保未来新版本新增 skill / rule / asset 时存量客户端可平滑热更）
 */
export function isSafePackagePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length >= 240) return false;
  if (relPath.includes('\\') || relPath.includes(':')) return false;
  const parts = relPath.split('/');
  const partsValid = parts.every(
    (part) =>
      part &&
      part !== '.' &&
      part !== '..' &&
      !/[ .]$/.test(part) &&
      !/[\x00-\x1f<>"|?*]/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  );
  if (!partsValid) return false;
  if (parts.length === 1) {
    return ALLOWED_ROOT_FILES.has(parts[0]);
  }
  if (!ALLOWED_SUBDIRS.has(parts[0])) return false;
  const fileName = parts[parts.length - 1].toLowerCase();
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  return ALLOWED_SUBDIR_EXTS.has(fileName.slice(dotIdx));
}

/**
 * 校验解码后的安装清单结构、逐文件 SHA256、必要文件与内部 JSON 合法性
 */
export function validateReleaseBundle(bundle, expectedVersion = '') {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('安装包结构无效');
  }
  if (bundle.format !== PACKAGE_FORMAT || bundle.id !== PACKAGE_ID) {
    throw new Error('安装包标识或格式版本不匹配');
  }
  if (bundle.forkOrigin !== FORK_ORIGIN) {
    throw new Error('安装包 Fork 来源标识不匹配（已拒绝非猫猫骑龙安装包）');
  }
  if (typeof bundle.version !== 'string' || !SEMVER_REGEX.test(bundle.version)) {
    throw new Error('安装包版本号格式无效');
  }
  if (expectedVersion && bundle.version !== expectedVersion) {
    throw new Error(`安装包版本不匹配（期望 ${expectedVersion}，实际 ${bundle.version}）`);
  }
  if (!Array.isArray(bundle.files) || bundle.files.length === 0 || bundle.files.length > 64) {
    throw new Error('安装包文件清单数量无效');
  }

  const seen = new Set();
  const decodedMap = new Map();
  let totalBytes = 0;

  for (const item of bundle.files) {
    if (!item || typeof item !== 'object') {
      throw new Error('安装包文件项无效');
    }
    if (!isSafePackagePath(item.path)) {
      throw new Error(`安装包包含非法或非白名单路径：${String(item.path || '')}`);
    }
    const key = item.path.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`安装包包含重复路径：${item.path}`);
    }
    if (!isValidBase64String(item.data)) {
      throw new Error(`安装包文件编码无效：${item.path}`);
    }
    if (typeof item.sha256 !== 'string' || !SHA256_HEX_REGEX.test(item.sha256)) {
      throw new Error(`安装包文件摘要无效：${item.path}`);
    }
    const buf = Buffer.from(item.data, 'base64');
    totalBytes += buf.length;
    if (totalBytes > MAX_BUNDLE_UNZIPPED_BYTES) {
      throw new Error('安装包解压体积超出上限');
    }
    if (sha256Hex(buf) !== item.sha256) {
      throw new Error(`安装包文件校验失败：${item.path}`);
    }
    seen.add(key);
    decodedMap.set(item.path, buf);
  }

  for (const req of REQUIRED_CORE_FILES) {
    if (!decodedMap.has(req)) {
      throw new Error(`安装包缺少必要文件：${req}`);
    }
  }

  // 可选：校验待清理废弃文件白名单（严禁越界、严禁删除本次核心或新写入文件）
  if (bundle.obsoleteFiles !== undefined) {
    if (!Array.isArray(bundle.obsoleteFiles) || bundle.obsoleteFiles.length > 64) {
      throw new Error('安装包废弃文件清单格式无效');
    }
    const reqSet = new Set(REQUIRED_CORE_FILES);
    for (const rel of bundle.obsoleteFiles) {
      if (!isSafePackagePath(rel)) {
        throw new Error(`安装包废弃清单包含非法路径：${String(rel || '')}`);
      }
      if (reqSet.has(rel) || seen.has(rel.toLowerCase())) {
        throw new Error(`安装包废弃清单与保留文件冲突：${rel}`);
      }
    }
  }

  // 校验核心 JSON 配置无 BOM 且合法
  for (const jsonName of ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/native-bridge/sidecar.json']) {
    const buf = decodedMap.get(jsonName);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      throw new Error(`安装包配置 ${jsonName} 含非法 UTF-8 BOM`);
    }
    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new Error(`安装包配置 ${jsonName} JSON 解析失败`);
    }
    if (jsonName === 'plugin.json') {
      if (parsed?.name !== PACKAGE_ID || parsed?.version !== bundle.version) {
        throw new Error('安装包内 plugin.json 名称或版本号与包头不一致');
      }
      if (isBlockedUpstreamRepo(parsed?.repository) || isBlockedUpstreamRepo(parsed?.homepage)) {
        throw new Error('安装包内 plugin.json 指向被拦截的上游仓库');
      }
    }
  }

  return bundle;
}

/**
 * 从源码/构建目录采集全部白名单运行时文件并构建校验包对象
 */
export function collectReleaseBundle(sourceRoot) {
  const pluginJsonPath = join(sourceRoot, 'plugin.json');
  const pluginMeta = JSON.parse(readFileSync(pluginJsonPath, 'utf8'));
  const version = String(pluginMeta.version || '').trim();

  const files = [];
  for (const relPath of DEPLOY_FILES) {
    const absPath = join(sourceRoot, ...relPath.split('/'));
    if (!existsSync(absPath)) {
      throw new Error(`打包失败，缺少必要产物文件：${relPath}`);
    }
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`打包失败，不支持的文件类型：${relPath}`);
    }
    const bytes = readFileSync(absPath);
    files.push({
      path: relPath,
      sha256: sha256Hex(bytes),
      data: bytes.toString('base64')
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return validateReleaseBundle({
    format: PACKAGE_FORMAT,
    id: PACKAGE_ID,
    forkOrigin: FORK_ORIGIN,
    version,
    files
  });
}

export function encodeReleaseBundle(bundle) {
  const validated = validateReleaseBundle(bundle);
  // The updater limits the entire JSON stream including base64 and metadata.
  const json = Buffer.from(JSON.stringify(validated), 'utf8');
  if (json.length > MAX_BUNDLE_UNZIPPED_BYTES) throw new Error('安装包 JSON 体积超出上限');
  const gzip = gzipSync(json, { level: 9 });
  if (gzip.length > MAX_BUNDLE_RAW_BYTES) throw new Error('安装包压缩体积超出上限');
  return gzip;
}

export function decodeReleaseBundle(gzBytes, expectedVersion = '') {
  if (!Buffer.isBuffer(gzBytes) && !(gzBytes instanceof Uint8Array)) {
    throw new Error('安装包二进制输入无效');
  }
  if (gzBytes.byteLength === 0 || gzBytes.byteLength > MAX_BUNDLE_RAW_BYTES) {
    throw new Error('安装包大小超出允许范围');
  }
  const raw = gunzipSync(gzBytes, { maxOutputLength: MAX_BUNDLE_UNZIPPED_BYTES });
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('安装包清单 JSON 解析失败');
  }
  return validateReleaseBundle(parsed, expectedVersion);
}

/**
 * 零依赖生成标准无压缩 ZIP 归档（供用户手动下载解压使用）
 */
export function buildZipFromBundle(bundle) {
  const validated = validateReleaseBundle(bundle);
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) {
        crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const item of validated.files) {
    const data = Buffer.from(item.data, 'base64');
    const nameBuf = Buffer.from(`${PACKAGE_ID}-v${validated.version}/${item.path}`, 'utf8');
    const crc = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    locals.push(localHeader, nameBuf, data);
    centrals.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(validated.files.length, 8);
  eocd.writeUInt16LE(validated.files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralDir, eocd]);
}

/**
 * 将已校验的安装包原子覆盖至插件安装目录；任何单文件写入失败时自动回滚全部已改动文件
 */
export function applyBundleToPluginDir(bundle, pluginDir, { writeFileFn = atomicWriteFileSync } = {}) {
  const validated = validateReleaseBundle(bundle);
  const resolvedRoot = resolve(pluginDir);
  mkdirSync(resolvedRoot, { recursive: true });

  // 1. 预先校验所有目标路径并快照旧文件内容（用于失败回滚）
  // 写入顺序：先写资源/规则/产物，最后写 hooks.json / mcp_config.json / sidecar.json 与 plugin.json（确保版本号文件最后落盘）
  const writePriority = (p) => {
    if (p === 'plugin.json') return 3;
    if (p === 'hooks.json' || p === 'mcp_config.json' || p === 'sidecars/native-bridge/sidecar.json') return 2;
    return 1;
  };
  const orderedFiles = validated.files.slice().sort((a, b) => {
    const diff = writePriority(a.path) - writePriority(b.path);
    return diff !== 0 ? diff : a.path.localeCompare(b.path);
  });

  const plan = [];
  for (const item of orderedFiles) {
    const destPath = resolve(resolvedRoot, ...item.path.split('/'));
    const rel = relative(resolvedRoot, destPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`目标路径越界：${item.path}`);
    }
    const existed = existsSync(destPath);
    const previousBytes = existed ? readFileSync(destPath) : null;
    const nextBytes = Buffer.from(item.data, 'base64');
    plan.push({ relPath: item.path, destPath, existed, previousBytes, nextBytes });
  }

  // 2. 准备可选的废弃文件清理计划（删除前快照，失败自动回滚恢复）
  const obsoletePlan = [];
  if (Array.isArray(validated.obsoleteFiles)) {
    for (const relPath of validated.obsoleteFiles) {
      const destPath = resolve(resolvedRoot, ...relPath.split('/'));
      const rel = relative(resolvedRoot, destPath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`废弃文件路径越界：${relPath}`);
      }
      if (existsSync(destPath)) {
        const st = lstatSync(destPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          obsoletePlan.push({ relPath, destPath, previousBytes: readFileSync(destPath) });
        }
      }
    }
  }

  // 3. 逐文件原子写入与废弃文件清理（任一步骤失败即逆序全量回滚）
  const applied = [];
  const removed = [];
  try {
    for (const step of plan) {
      mkdirSync(dirname(step.destPath), { recursive: true });
      writeFileFn(step.destPath, step.nextBytes);
      applied.push(step);
    }
    for (const obs of obsoletePlan) {
      if (existsSync(obs.destPath)) {
        unlinkSync(obs.destPath);
        removed.push(obs);
      }
    }
  } catch (err) {
    let rolledBack = true;
    for (let i = removed.length - 1; i >= 0; i--) {
      const obs = removed[i];
      try {
        mkdirSync(dirname(obs.destPath), { recursive: true });
        atomicWriteFileSync(obs.destPath, obs.previousBytes);
      } catch {
        rolledBack = false;
      }
    }
    for (let i = applied.length - 1; i >= 0; i--) {
      const step = applied[i];
      try {
        if (step.existed && step.previousBytes) {
          atomicWriteFileSync(step.destPath, step.previousBytes);
        } else if (existsSync(step.destPath)) {
          unlinkSync(step.destPath);
        }
      } catch {
        rolledBack = false;
      }
    }
    const wrapped = new Error(`覆盖插件文件失败：${err?.message || err}`);
    wrapped.rolledBack = rolledBack;
    wrapped.cause = err;
    throw wrapped;
  }

  return {
    id: PACKAGE_ID,
    version: validated.version,
    filesUpdated: applied.length,
    filesRemoved: removed.length
  };
}
