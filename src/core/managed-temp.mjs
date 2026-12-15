/** 只跟踪当前同步探测创建的对象。没有存盘清单，不凭目录前缀或过期时间接管遗留文件。 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const active = new Map();
const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function check(ok) {
  if (!ok) throw new Error('临时对象边界、身份或内容无法核实，已停止操作');
}

// Windows 文件编号可能超出安全整数；仅凭编号也不能排除对象销毁后的编号复用。
export function sameTempObject(now, owned) {
  return !!(now && owned && owned.ino && now.ino === owned.ino && now.dev === owned.dev &&
    now.birthtimeNs === owned.birthtimeNs && now.isDirectory() === owned.isDirectory());
}

export function sameTempFile(now, owned) {
  return sameTempObject(now, owned) && now.isFile() && now.nlink === 1n &&
    now.size === owned.size && now.mtimeNs === owned.mtimeNs && now.ctimeNs === owned.ctimeNs;
}

// 所有权在写入端由排他创建时的描述符建立，不能等清理时枚举文件再认领。
export function tempOwner(path) {
  return active.size ? active.get(dirname(resolve(path))) : undefined;
}

export function withProbeDirectory(work) {
  const base = tmpdir();
  check(isAbsolute(base));
  const parent = stat(base);
  check(parent?.isDirectory() && parent.ino);
  const canonical = realpathSync.native(base);
  const root = mkdtempSync(join(canonical, 'tg-silent-probe-'));
  const state = join(root, 'state');
  const dirs = new Map([[root, stat(root)]]);
  const files = new Map();
  function verifyDir(path) {
    check(sameTempObject(stat(base), parent) && realpathSync.native(base) === canonical);
    for (const dir of path === root ? [root] : [root, state]) {
      check(dirs.get(dir)?.isDirectory() && sameTempObject(stat(dir), dirs.get(dir)) && realpathSync.native(dir) === dir);
    }
  }
  verifyDir(root);
  mkdirSync(state, { mode: 0o700 });
  dirs.set(state, stat(state));
  verifyDir(state);

  function verifyFile(path) {
    const folder = dirname(path);
    check(dirs.has(folder));
    verifyDir(folder);
    const owned = files.get(path);
    const current = stat(path);
    check(owned ? sameTempFile(current, owned) : !current);
    return owned;
  }
  const owner = {
    verifyFile,
    remove(path) {
      check(verifyFile(path));
      unlinkSync(path);
      files.delete(path);
    },
    record(path, created) {
      verifyDir(dirname(path));
      const current = stat(path);
      // rename 会更新 ctime；这里比对原始描述符和安装后的文件身份，再保存新的变更时间。
      check(dirs.has(dirname(path)) && sameTempObject(current, created) && current.isFile() &&
        current.nlink === 1n && current.size === created.size && current.mtimeNs === created.mtimeNs);
      files.set(path, current);
    }
  };
  function verifyAll() {
    for (const dir of dirs.keys()) {
      verifyDir(dir);
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        check(path === state || files.has(path));
      }
    }
    for (const path of files.keys()) verifyFile(path);
  }
  for (const dir of dirs.keys()) active.set(dir, owner);
  try {
    const result = work(root, verifyAll);
    // 先整组核验，再逐个复核。发生异常或出现未登记对象时保留现场，绝不递归删除。
    verifyAll();
    for (const path of files.keys()) owner.remove(path);
    verifyDir(state);
    rmdirSync(state);
    verifyDir(root);
    rmdirSync(root);
    return result;
  } finally {
    for (const dir of dirs.keys()) active.delete(dir);
  }
}
