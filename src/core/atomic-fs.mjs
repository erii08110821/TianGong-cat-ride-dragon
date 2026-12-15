/**
 * 跨平台原子文件读写与轻量文件锁工具
 * - Windows EPERM/EBUSY/EACCES 短退避重试；目标被目录占用、锁路径被目录或链接占用这类非暂时性错误立即放弃，不空等
 * - 读重试区分 ENOENT 与瞬态锁冲突，避免上层 RMW 用空对象覆盖磁盘原文件
 * - 基于 openSync('wx') 的轻量排他文件锁，防止 Swarm 多路并发覆写丢失
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sameTempFile, sameTempObject, tempOwner } from './managed-temp.mjs';

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
// 空锁的宽限期：取锁进程创建锁文件后立即写入内容，超过这个时间仍为空即视为崩溃残留
export const EMPTY_LOCK_GRACE_MS = 2000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.round(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极短回退等待
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * 带 Windows 瞬态锁重试的同步读文件
 * - 文件不存在（ENOENT）返回 null
 * - 遭遇 EPERM/EBUSY/EACCES 时短退避重试，仍失败则抛出异常（交由调用方决定 Fail-Open 或中止写回）
 */
export function readFileSyncWithRetry(targetPath, { encoding = 'utf8', maxRetries = 5 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return encoding ? readFileSync(targetPath, encoding) : readFileSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * 带 Windows 瞬态锁重试的同步追加写入
 */
export function appendFileSyncWithRetry(targetPath, content, { maxRetries = 6 } = {}) {
  const owner = tempOwner(targetPath);
  if (!owner) mkdirSync(dirname(targetPath), { recursive: true });
  const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (owner) {
        const prior = owner.verifyFile(targetPath);
        const fd = openSync(targetPath, prior ? 'a' : 'ax', 0o600);
        try {
          if (prior && !sameTempFile(fstatSync(fd, { bigint: true }), prior)) throw new Error('临时日志已变化');
          appendFileSync(fd, content);
          owner.record(targetPath, fstatSync(fd, { bigint: true }));
        } finally { closeSync(fd); }
        return;
      }
      if (isBinary) {
        appendFileSync(targetPath, content);
      } else {
        appendFileSync(targetPath, content, 'utf8');
      }
      return;
    } catch (err) {
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

// 锁路径上的非暂时性错误：等多久都不会变好，立即放弃取锁（调用方按取锁失败 Fail-Open）
const NON_TRANSIENT_LOCK_CODES = new Set(['EISDIR', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EINVAL']);
// 创建锁时连续多少次报权限错误、而锁路径确实不存在（不是别的进程正占着或正在删的锁文件）就判定为目录不可写
const LOCK_PERMISSION_STREAK_LIMIT = 3;

function lockUnusableError(lockPath, detail) {
  const err = new Error(`文件锁路径不可用（${detail}），放弃取锁：${lockPath}`);
  err.code = 'ELOCKUNUSABLE';
  return err;
}

function isDirectoryPath(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 锁路径当前是什么：missing（不存在）| file（普通文件）| unusable（目录、符号链接或其他非普通文件，带 detail）| unknown（查不到，按暂时性处理）
 */
function inspectLockPath(lockPath, noWait = false) {
  try {
    const st = noWait ? lstatSync(lockPath, { throwIfNoEntry: false }) : lstatSync(lockPath);
    if (!st) return { kind: 'missing' };
    if (st.isFile()) return st.nlink > 1 ? { kind: 'unusable', detail: '是硬链接' } : { kind: 'file', st };
    if (st.isDirectory()) return { kind: 'unusable', detail: '被目录占用' };
    if (st.isSymbolicLink()) return { kind: 'unusable', detail: '是符号链接' };
    return { kind: 'unusable', detail: '不是普通文件' };
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (NON_TRANSIENT_LOCK_CODES.has(err?.code)) return { kind: 'unusable', detail: err.code };
    return { kind: 'unknown' };
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// 只有确认可能需要回收时才竞争旁锁。旧持有者可能在 PID 探测期间正常释放并退出，
// 其他回收者也可能已清理并让下一位取锁，所以必须在旁锁内复核本代文件和原始记录。
function reapStaleLock(lockPath, st, staleMs) {
  const raw = readFileSync(lockPath, 'utf8');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { /* 空锁或残缺写入 */ }
  const pid = Number(parsed?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    // PID 被复用或权限不足时宁可本次取锁失败，也不因临界区耗时过长误夺活锁。
    if (isPidAlive(pid)) return false;
  } else {
    const at = Number(parsed?.at);
    const now = Date.now();
    if (!(st.mtimeMs > 0 && now - st.mtimeMs > EMPTY_LOCK_GRACE_MS)) return false;
    if (at > 0 && now - at <= staleMs) return false;
  }

  // 回收进程崩溃后，旁锁按同一协议回收。正常取锁、释放均不需要创建旁锁。
  return withFileLockSync(lockPath + '.reap', () => {
    const current = inspectLockPath(lockPath, true);
    if (current.kind === 'unusable') throw lockUnusableError(lockPath, current.detail);
    if (current.kind !== 'file' || !sameFile(st, current.st) || st.mtimeMs !== current.st.mtimeMs ||
        readFileSync(lockPath, 'utf8') !== raw) return false;
    unlinkSync(lockPath);
    return true;
  }, { timeoutMs: 0, staleMs });
}

// 仅在创建失败时解析现有锁、处理宽限期和退避，首次成功取锁无需编译这段逻辑。
function handleLockConflict(err, lockPath, staleMs, deadline, permissionStreak) {
  const code = err?.code;
  if (code === 'EEXIST') {
    permissionStreak = 0;
    const found = inspectLockPath(lockPath);
    if (found.kind === 'unusable') throw lockUnusableError(lockPath, found.detail);
    if (found.kind === 'file') {
      try {
        if (reapStaleLock(lockPath, found.st, staleMs)) return 0;
      } catch (readErr) {
        if (readErr?.code === 'ELOCKUNUSABLE') throw readErr;
        if (NON_TRANSIENT_LOCK_CODES.has(readErr?.code)) throw lockUnusableError(lockPath, readErr.code);
        // 其余（锁文件正在写入、刚被释放、被短暂占用）短暂等待后重试
      }
    }
    // 锁刚被释放（missing）或暂时查不到（unknown）：同样短暂等待后重试
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`获取文件锁超时：${lockPath}`), { code: 'ELOCKTIMEOUT' });
    }
    sleepSyncMs(8 + (randomBytes(1)[0] % 10));
    return permissionStreak;
  }
  if (NON_TRANSIENT_LOCK_CODES.has(code)) throw lockUnusableError(lockPath, code);
  if (RETRYABLE_CODES.has(code) && Date.now() < deadline) {
    // Windows：锁文件被别的进程短暂占用或正在删除时创建会报 EPERM / EACCES，属于暂时性；
    // 锁路径确实不存在而仍报权限错误，是锁所在目录不可写，连续几次即放弃
    permissionStreak = code !== 'EBUSY' && inspectLockPath(lockPath).kind === 'missing' ? permissionStreak + 1 : 0;
    if (permissionStreak >= LOCK_PERMISSION_STREAK_LIMIT) throw err;
    sleepSyncMs(10);
    return permissionStreak;
  }
  throw err;
}

/**
 * 轻量排他文件锁（保护跨进程短临界区 Read-Modify-Write）
 * - 有 PID 的锁仅在确认持有者退出后清理。空锁、残缺锁至少保留 2 秒，无 PID 但有时间戳时还需超过 staleMs
 * - 锁路径被目录、符号链接等非普通文件占用，或读锁时报 EISDIR 这类非暂时性错误时立即放弃（抛出 code 为 ELOCKUNUSABLE 的错误），
 *   不空转等到超时；不跟随锁路径上的链接创建或删除文件
 * - 创建锁时报权限错误而锁路径并不存在（目录不可写），连续几次即放弃，不等满超时
 */
export function withFileLockSync(lockPath, fn, options) {
  const release = acquireFileLockSync(lockPath, options);
  try {
    return fn();
  } finally {
    release();
  }
}

// 跨异步生命周期的持有者须在启动失败和正常关闭两条路径释放。旧释放器只认本代 nonce。
export function acquireFileLockSync(lockPath, { timeoutMs = 1500, staleMs = 15000 } = {}) {
  // 限时送达通常已有状态目录且锁不存在。省去重复建目录与正常缺锁的异常构造。
  const parent = dirname(lockPath);
  const owner = tempOwner(lockPath);
  if (owner?.verifyFile(lockPath)) throw lockUnusableError(lockPath, '临时锁已占用');
  const dir = timeoutMs === 0 && lstatSync(parent, { throwIfNoEntry: false });
  if (!dir) mkdirSync(parent, { recursive: true });
  else if (!dir.isDirectory() || dir.isSymbolicLink()) throw lockUnusableError(lockPath, '父目录不可用');
  const nonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let permissionStreak = 0;

  while (true) {
    // Windows 上以 wx 打开悬空的符号链接会跟随链接在目标处建文件：锁路径是链接或目录时先行放弃
    const before = inspectLockPath(lockPath, timeoutMs === 0);
    if (before.kind === 'unusable') throw lockUnusableError(lockPath, before.detail);
    const started = Date.now();
    let fd;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err) {
      if (owner) throw err; // 隔离任务不应竞争锁，不能接管或回收意外出现的锁。
      permissionStreak = handleLockConflict(err, lockPath, staleMs, deadline, permissionStreak);
      continue;
    }
    let record;
    try {
      // 锁记录只含 ASCII 数字、十六进制和固定键名。直接写入已排他打开的描述符，短写视为失败。
      record = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
      if (writeSync(fd, record) !== record.length) throw new Error('文件锁写入不完整');
      owner?.record(lockPath, fstatSync(fd, { bigint: true }));
      // 创建后若长暂停，空锁可能已被回收，或有回收者已做完删除前最后一次检查。
      // 先排除在途回收，再确认路径仍为自己所有。正常短写入不增加文件系统调用。
      if (Date.now() - started >= EMPTY_LOCK_GRACE_MS &&
          (inspectLockPath(lockPath + '.reap', true).kind !== 'missing' ||
           inspectLockPath(lockPath, true).kind !== 'file' || readFileSync(lockPath, 'utf8') !== record)) {
        throw new Error('文件锁已失效');
      }
    } catch (writeErr) {
      // 短写只清理自己仍持有的文件。若已过宽限期，路径可能正在换代，只将自己的描述符退回空锁。
      try {
        const current = inspectLockPath(lockPath, true);
        if (current.kind === 'file' && sameFile(fstatSync(fd), current.st) &&
            record?.startsWith(readFileSync(lockPath, 'utf8'))) {
          if (Date.now() - started < EMPTY_LOCK_GRACE_MS) unlinkSync(lockPath);
          else ftruncateSync(fd);
        }
      } catch { /* 保留原写入异常 */ }
      try { closeSync(fd); } catch { /* 保留原写入异常 */ }
      throw writeErr;
    }
    try {
      closeSync(fd);
    } catch (closeErr) {
      releaseFileLock(lockPath, nonce);
      throw closeErr;
    }
    break;
  }

  return () => releaseFileLock(lockPath, nonce);
}

function releaseFileLock(lockPath, nonce) {
  const owner = tempOwner(lockPath);
  if (owner) {
    try { owner.remove(lockPath); } catch { /* 保留失证现场，任务收口时再次核验 */ }
    return;
  }
  // 活 PID 不按时间回收，避免一次瞬态异常让长驻进程留下锁。重试不等待，每次重新验明身份。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = inspectLockPath(lockPath, true);
      if (current.kind === 'unknown') continue;
      if (current.kind !== 'file') return;
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (parsed?.nonce === nonce && parsed.pid === process.pid) unlinkSync(lockPath);
      return;
    } catch (err) {
      if (!RETRYABLE_CODES.has(err?.code)) return;
    }
  }
}

/**
 * 以 UTF-8（无 BOM）或原始二进制原子写入文件，避免并发读写截断与 Windows rename 锁冲突。
 * beforeReplace 在临时文件写好后、每次改名前调用，供用户文件核对原版本。抛错即停止，不替换目标。
 */
export function atomicWriteFileSync(targetPath, content, { maxRetries = 6, beforeReplace, stageDir } = {}) {
  const owner = tempOwner(targetPath);
  if (owner) owner.verifyFile(targetPath);
  else mkdirSync(dirname(targetPath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(12).toString('hex')}`;
  // 技能的临时字节暂存在同卷的管理目录，进程中止时不会被宿主当作目录附件。
  const base = stageDir ? join(stageDir, basename(targetPath)) : targetPath;
  const tmpPath = `${base}.${suffix}.tmp`;
  const folder = dirname(tmpPath);
  const directory = lstatSync(folder, { bigint: true });
  if (!directory.isDirectory() || !directory.ino) throw new Error('无法核实临时文件目录');
  let created;
  function verifyStage() {
    if (!sameTempObject(lstatSync(folder, { bigint: true }), directory) ||
        !sameTempFile(lstatSync(tmpPath, { bigint: true }), created)) throw new Error('临时文件已变化，已保留');
  }
  try {
    const fd = openSync(tmpPath, 'wx', owner ? 0o600 : 0o666);
    try {
      writeFileSync(fd, content);
      created = fstatSync(fd, { bigint: true });
    } catch (err) {
      // 排他创建后首次写就可能失败。仅回收仍为空的原对象；部分写入的字节无法核实，保留现场。
      try {
        const empty = fstatSync(fd, { bigint: true });
        if (empty.size === 0n) created = empty;
      } catch { /* 无法确认身份，保留原错误 */ }
      throw err;
    } finally { closeSync(fd); }
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      beforeReplace?.(targetPath);
      owner?.verifyFile(targetPath);
      verifyStage();
      try {
        renameSync(tmpPath, targetPath);
        break;
      } catch (err) {
        // 目标位置被目录占用时改名报 EPERM，等多久都不会变好：不再退避重试（钩子路径不空等约 250 ms）
        if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code) && !isDirectoryPath(targetPath)) {
          sleepSyncMs(12 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      if (created) {
        verifyStage();
        unlinkSync(tmpPath);
      }
    } catch { /* 失证、被替换或清理失败均保留，不掩盖原始异常 */ }
    throw err;
  }
  owner?.record(targetPath, created);
}
