/**
 * 测试辅助：拦截 node:fs 调用，记录（或按需抛错）落在指定目录前缀下的文件系统访问
 * - 修改 node:fs 的 CommonJS 导出后调用 syncBuiltinESMExports，使各模块以 ESM 具名导入的 fs 函数同步生效
 * - 覆盖同步、回调与 promises 三套接口（含 glob、statfs、openAsBlob、lutimes、chown 等少用函数）；改名、复制、链接这类
 *   两个路径的调用两个路径都检查；glob 按 cwd 选项解析模式所在的位置
 * - includeSqlite 为 true 时一并拦截 node:sqlite：DatabaseSync 打开库文件（构造时与 open()）、exec / prepare 里的
 *   VACUUM INTO 与 ATTACH 目标、backup() 目标（库文件由 SQLite 自己打开，不经 node:fs）
 * - 每次命中记录调用耗时（在被调函数外部计时）；observeAll 可观察全部调用（供子进程预载记录临时目录外的写入）
 * - 只用于断言「对某目录零创建、零读取」与模拟「目录暂时读不到」，restore() 后恢复原函数
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_FNS = [
  'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'readFileSync', 'openSync', 'opendirSync', 'mkdirSync',
  'writeFileSync', 'appendFileSync', 'realpathSync', 'accessSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync',
  'copyFileSync', 'cpSync', 'symlinkSync', 'linkSync', 'readlinkSync', 'truncateSync', 'chmodSync', 'utimesSync', 'mkdtempSync',
  'globSync', 'statfsSync', 'lutimesSync', 'chownSync', 'lchownSync', 'lchmodSync', 'mkdtempDisposableSync', 'openAsBlob',
  'createReadStream', 'createWriteStream', 'watch', 'watchFile'
];
const CALLBACK_FNS = [
  'stat', 'lstat', 'exists', 'readdir', 'readFile', 'open', 'opendir', 'mkdir', 'writeFile', 'appendFile', 'realpath', 'access',
  'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'readlink', 'truncate', 'chmod', 'utimes', 'mkdtemp',
  'glob', 'statfs', 'lutimes', 'chown', 'lchown', 'lchmod'
];
const PROMISE_FNS = [
  'stat', 'lstat', 'readdir', 'readFile', 'open', 'opendir', 'mkdir', 'writeFile', 'appendFile', 'realpath', 'access',
  'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'readlink', 'truncate', 'chmod', 'utimes', 'mkdtemp',
  'glob', 'statfs', 'lutimes', 'chown', 'lchown', 'lchmod', 'watch', 'mkdtempDisposable'
];
const TWO_PATH_FNS = new Set(['rename', 'copyFile', 'cp', 'symlink', 'link']);
const WRITE_FNS = new Set([
  'mkdir', 'writeFile', 'appendFile', 'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'truncate', 'chmod',
  'utimes', 'mkdtemp', 'createWriteStream', 'lutimes', 'chown', 'lchown', 'lchmod', 'mkdtempDisposable'
]);
// node:sqlite 的记录名：打开库文件（构造时与 open()）、VACUUM INTO 与 ATTACH 的目标、backup() 的目标
const SQLITE_OPEN = 'sqlite.open';
const SQLITE_VACUUM_INTO = 'sqlite.vacuumInto';
const SQLITE_ATTACH = 'sqlite.attach';
const SQLITE_BACKUP = 'sqlite.backup';
// SQL 文本里的落盘目标：字符串字面量（单引号或双引号，两个引号转义一个）
const SQL_TARGET_RES = [
  [SQLITE_VACUUM_INTO, /\bVACUUM\b[^;]*?\bINTO\s+(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")/gi],
  [SQLITE_ATTACH, /\bATTACH\s+(?:DATABASE\s+)?(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")/gi]
];

function baseName(fnName) {
  return String(fnName).replace(/^promises\./, '').replace(/Sync$/, '').replace(/\.native$/, '');
}

function toPathString(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof URL) {
    try {
      return fileURLToPath(arg);
    } catch {
      return '';
    }
  }
  if (Buffer.isBuffer(arg)) return arg.toString('utf8');
  return '';
}

function normalizeKey(p) {
  return resolve(p).replace(/\\/g, '/').toLowerCase();
}

/**
 * glob 的模式按 cwd 选项（缺省为进程当前目录）解析成位置；模式可以是数组
 */
function globPaths(pattern, options) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const cwd = toPathString(opts.cwd) || process.cwd();
  return (Array.isArray(pattern) ? pattern : [pattern])
    .map((p) => (typeof p === 'string' && p ? resolve(cwd, p) : ''))
    .filter(Boolean);
}

/**
 * SQLite 的库位置：普通路径原样；file: URI 去掉查询串后转成路径；内存库与空串返回空串
 */
export function sqlitePathOf(location) {
  let p = toPathString(location);
  if (!p || p === ':memory:') return '';
  if (/^file:/i.test(p)) {
    const bare = p.split('?')[0];
    try {
      p = fileURLToPath(bare);
    } catch {
      p = bare.replace(/^file:(?:\/\/)?/i, '');
    }
    if (!p || p === ':memory:') return '';
  }
  return p;
}

function sqlTargets(sql) {
  const out = [];
  const text = typeof sql === 'string' ? sql : '';
  if (!text) return out;
  for (const [label, re] of SQL_TARGET_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const raw = m[1] !== undefined ? m[1].replace(/''/g, "'") : String(m[2] || '').replace(/""/g, '"');
      const p = sqlitePathOf(raw);
      if (p) out.push({ label, path: p, readOnly: label === SQLITE_ATTACH && /[?&]mode=ro\b/i.test(raw) });
    }
  }
  return out;
}

/**
 * 是否为写入类调用（含以写方式打开文件、以读写方式打开 SQLite 库）
 */
export function isWriteCall(fnName, args = []) {
  const label = String(fnName);
  if (label === SQLITE_OPEN || label === SQLITE_ATTACH) {
    const opts = args[1];
    return !(opts && typeof opts === 'object' && opts.readOnly === true);
  }
  if (label === SQLITE_VACUUM_INTO || label === SQLITE_BACKUP) return true;
  const base = baseName(label);
  if (WRITE_FNS.has(base)) return true;
  if (base === 'open') {
    const flags = args[1];
    if (typeof flags === 'string') return /[wa+]/.test(flags);
    if (typeof flags === 'number') return (flags & 3) !== 0;
  }
  return false;
}

/**
 * spyFsPaths(prefixes, { throwFor, observeAll, afterWriteFileSync, includeSqlite }) -> { calls: [{ fn, path, ms }], restore() }
 * afterWriteFileSync(path) 在同步写入成功后、调用方继续执行前触发，用于模拟提交前的并发手改。
 * throwFor(fnName, path) 返回 Error 时抛出该错误（模拟权限、占用等读不到的情况）
 * observeAll(fnName, paths, args) 对每次调用（不论是否命中前缀）回调一次，抛错时中止该调用
 * includeSqlite 为 true 时 node:sqlite 的打开库文件、VACUUM INTO、ATTACH、backup() 同样记录（记录名 sqlite.*）
 */
export function spyFsPaths(prefixes, { throwFor = null, observeAll = null, afterWriteFileSync = null, includeSqlite = false } = {}) {
  const keys = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean).map(normalizeKey);
  const calls = [];
  const originals = [];
  const matches = (p) => {
    if (!p || keys.length === 0) return false;
    let k;
    try {
      k = normalizeKey(p);
    } catch {
      return false;
    }
    return keys.some((prefix) => k === prefix || k.startsWith(`${prefix}/`));
  };
  // 一次调用：先交给 observeAll，再按命中的路径决定是否抛错与计时记录；run 执行原函数
  const invoke = (label, rawPaths, args, run) => {
    const paths = rawPaths.filter(Boolean);
    if (typeof observeAll === 'function') observeAll(label, paths, args);
    const hits = paths.filter((p) => matches(p));
    if (hits.length === 0) return run();
    if (typeof throwFor === 'function') {
      for (const p of hits) {
        const err = throwFor(label, p);
        if (err) {
          calls.push({ fn: label, path: p, ms: 0, threw: String(err.code || err.message || '') });
          throw err;
        }
      }
    }
    const t0 = performance.now();
    try {
      return run();
    } finally {
      const ms = performance.now() - t0;
      for (const p of hits) calls.push({ fn: label, path: p, ms });
    }
  };
  // 原子写先排他打开，再对同一描述符写入。按打开路径注入故障，关闭时立刻解除映射，避免编号复用串到别的文件。
  const opened = new Map();
  const close = fs.closeSync;
  originals.push([fs, 'closeSync', close]);
  fs.closeSync = function (fd) {
    opened.delete(fd);
    return close.call(this, fd);
  };
  const pathsOf = (label, args) => {
    const base = baseName(label);
    if (base === 'glob') return globPaths(args[0], args[1]);
    const paths = [opened.get(args[0]) || toPathString(args[0])];
    if (TWO_PATH_FNS.has(base)) paths.push(toPathString(args[1]));
    return paths;
  };
  const makeSpy = (original, label) => function spied(...args) {
    const paths = pathsOf(label, args);
    const result = invoke(label, paths, args, () => original.apply(this, args));
    if (label === 'openSync' && paths[0]) opened.set(result, resolve(paths[0]));
    if (label === 'writeFileSync' && paths[0]) afterWriteFileSync?.(paths[0]);
    return result;
  };
  const wrap = (target, name, label) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const wrapped = makeSpy(original, label);
    for (const key of Object.keys(original)) wrapped[key] = original[key];
    // util.promisify.custom 等符号属性一并保留（fs.exists、fs.read 等靠它 promisify）
    for (const sym of Object.getOwnPropertySymbols(original)) wrapped[sym] = original[sym];
    if (typeof original.native === 'function') wrapped.native = makeSpy(original.native, `${label}.native`);
    target[name] = wrapped;
    originals.push([target, name, original]);
  };
  for (const name of SYNC_FNS) wrap(fs, name, name);
  for (const name of CALLBACK_FNS) wrap(fs, name, name);
  for (const name of PROMISE_FNS) wrap(fsp, name, `promises.${name}`);
  if (includeSqlite) wrapSqlite(invoke, originals);
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      for (const [target, name, original] of originals.reverse()) target[name] = original;
      syncBuiltinESMExports();
    }
  };
}

/**
 * 拦截 node:sqlite：DatabaseSync 换成同名子类（实例仍是原类的实例），backup 换成包装函数
 */
function wrapSqlite(invoke, originals) {
  const sqlite = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return;
  const Original = sqlite.DatabaseSync;
  const opened = new WeakMap();
  const sqlCall = (sql, run) => {
    const targets = sqlTargets(sql);
    if (targets.length === 0) return run();
    // 一条 SQL 里有多个目标时逐个记录：外层目标包住内层，原语句只执行一次
    return targets.reduceRight((next, t) => () => invoke(t.label, [t.path], [t.path, { readOnly: t.readOnly }], next), run)();
  };
  class DatabaseSync extends Original {
    constructor(...args) {
      const path = sqlitePathOf(args[0]);
      const opts = args[1] && typeof args[1] === 'object' ? args[1] : {};
      // 参数原样转交（显式传 undefined 作为选项时原类会报错，不能替调用方补参数）
      if (path && opts.open !== false) invoke(SQLITE_OPEN, [path], [path, opts], () => { super(...args); });
      else super(...args);
      opened.set(this, { path, opts });
    }

    open(...args) {
      const meta = opened.get(this) || {};
      return meta.path ? invoke(SQLITE_OPEN, [meta.path], [meta.path, meta.opts], () => super.open(...args)) : super.open(...args);
    }

    exec(sql, ...rest) {
      return sqlCall(sql, () => super.exec(sql, ...rest));
    }

    prepare(sql, ...rest) {
      return sqlCall(sql, () => super.prepare(sql, ...rest));
    }
  }
  sqlite.DatabaseSync = DatabaseSync;
  originals.push([sqlite, 'DatabaseSync', Original]);
  const originalBackup = sqlite.backup;
  if (typeof originalBackup === 'function') {
    sqlite.backup = function backup(...args) {
      return invoke(SQLITE_BACKUP, [sqlitePathOf(args[1])], [args[1]], () => originalBackup.apply(this, args));
    };
    originals.push([sqlite, 'backup', originalBackup]);
  }
}
