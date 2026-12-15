/** 历史归因纠偏前的独立快照。只读已初始化的演进库，不触发建库、迁移或清洗。 */
import { closeSync, fstatSync, fsyncSync, mkdirSync, mkdtempSync, openSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { backupContents, requireIntegrity } from './backup-integrity.mjs';
import { EVOLUTION_DB_SCHEMA_VERSION } from './evolution-contract.mjs';
import { getHomeEvolutionDbPath } from './evolution-db-location.mjs';
import { dbDigest } from './legacy-db-guard.mjs';
import { checkDatabasePaths, listContentTables, requirePlainPath, scanDatabaseSecrets, scanFileBytes } from './secret-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';

const REQUIRED_TABLES = ['schema_meta', 'friction_signals', 'project_memories', 'memory_events',
  'memory_revisions', 'memory_triggers', 'evolution_inbox', 'evolve_runs', 'evolve_decisions'];
const READ_SETTINGS = 'PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=1000;';

function check(condition) {
  if (!condition) throw new Error('纠偏前备份无法核验');
}

function backupRoot(dataDir) {
  const root = getTiangongBackupsDir(resolveTiangongHomeForData({ dataDir }));
  check(!unsafeMemoryPath(root));
  return root;
}

function sameFile(current, owned) {
  check(current.dev === owned.dev && current.ino === owned.ino && current.birthtimeMs === owned.birthtimeMs);
}

function standalone(path) {
  const main = requirePlainPath(path);
  for (const suffix of ['-wal', '-shm', '-journal']) check(!requirePlainPath(path + suffix, { optional: true }));
  return main;
}

function checkSchema(db) {
  const content = listContentTables(db);
  check(REQUIRED_TABLES.every(name => content.tables.includes(name)));
  const meta = db.prepare('SELECT value FROM schema_meta WHERE key = ?');
  check(meta.get('schema_version')?.value === String(EVOLUTION_DB_SCHEMA_VERSION));
  if (meta.get('memories_fts')?.value === 'ready') check(content.virtual.includes('memories_fts'));
  check(!db.prepare('PRAGMA foreign_key_check').get());
  return content;
}

function checkSecrets(db) {
  const scan = scanDatabaseSecrets(db, { maxFindings: 0 });
  check(scan.ok && !scan.total);
}

// 快照不得依赖任何旁文件。离线只读打开，不为校验创建 WAL 或共享内存。
function inspect(path, initial, expectedContents) {
  const bytes = scanFileBytes(path);
  check(bytes.ok && !bytes.count && bytes.bytes === initial.size);
  const db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
  try {
    db.exec(READ_SETTINGS);
    requireIntegrity(db);
    const content = checkSchema(db);
    const pages = db.prepare('PRAGMA page_count').get().page_count;
    check(pages * db.prepare('PRAGMA page_size').get().page_size === initial.size);
    // 创建时逐行比对已过敏感检查的源快照（含自增序号与全文索引活行）。重试时不依赖已变化的源库。
    if (expectedContents) check(backupContents(db, content) === expectedContents);
    else checkSecrets(db);
  } finally { db.close(); }
  const current = standalone(path);
  sameFile(current, initial);
  check(current.size === initial.size && current.mtimeMs === initial.mtimeMs);
}

export function verifyCorrectionBackup(options) {
  try {
    const { dataDir, path, digest } = options;
    if (typeof path !== 'string' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false;
    const dir = basename(dirname(path));
    if (!/^correction-\d{1,16}-[A-Za-z0-9]{6}$/.test(dir) ||
        path !== join(backupRoot(dataDir), dir, 'evolution.db') || unsafeMemoryPath(path)) return false;
    const initial = standalone(path);
    if (dbDigest(path) !== digest) return false;
    inspect(path, initial);
    return true;
  } catch { return false; }
}

export function ensureCorrectionBackup(options) {
  let src, dir, path, directory, owned;
  let success = false;
  let reason = '纠偏前备份路径或源库无法安全访问';
  try {
    const { dataDir, now = Date.now() } = options;
    const stamp = Number(now);
    check(Number.isSafeInteger(stamp) && stamp >= 0);
    const root = backupRoot(dataDir);
    const source = getHomeEvolutionDbPath({ dataDir });
    check(!unsafeMemoryPath(source));
    const original = checkDatabasePaths(source);
    requirePlainPath(root, { directory: true, optional: true });
    src = new DatabaseSync(source, { readOnly: true });
    // 活动库由 SQLite 读取已提交的 WAL，不复制日志，也不要求宿主关闭其它读写连接。
    // secure_delete 只作用于本连接，让 VACUUM 构造新页时也清零中间布局留下的空区。
    src.exec(READ_SETTINGS + ' PRAGMA secure_delete=ON; BEGIN;');
    reason = '演进库结构或完整性检查未通过';
    const version = src.prepare('PRAGMA data_version');
    const before = version.get().data_version;
    requireIntegrity(src);
    const content = checkSchema(src);
    reason = '演进库敏感内容检查未通过';
    checkSecrets(src);
    reason = '演进库记录无法核验或已变化';
    const expected = backupContents(src, content);
    src.exec('COMMIT');
    // VACUUM 不能在事务内执行；发现其它连接提交时先放弃，本轮不拿不同版本做纠偏。
    check(version.get().data_version === before);
    sameFile(checkDatabasePaths(source), original);

    reason = '无法安全创建独立纠偏备份';
    mkdirSync(root, { recursive: true, mode: 0o700 });
    requirePlainPath(root, { directory: true });
    dir = mkdtempSync(join(root, `correction-${stamp}-`));
    directory = requirePlainPath(dir, { directory: true });
    path = join(dir, 'evolution.db');
    check(!unsafeMemoryPath(path) && !checkDatabasePaths(path, { optional: true }));
    const fd = openSync(path, 'wx', 0o600);
    try {
      owned = fstatSync(fd);
      sameFile(standalone(path), owned);
      const vacuum = src.prepare('VACUUM INTO ?');
      reason = '演进库记录已变化或快照写入失败';
      check(version.get().data_version === before);
      vacuum.run(path);
      check(version.get().data_version === before);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    sameFile(checkDatabasePaths(source), original);
    src.close();
    src = null;

    reason = '纠偏备份完整性或记录比对未通过';
    const initial = standalone(path);
    sameFile(initial, owned);
    const digest = dbDigest(path);
    inspect(path, initial, expected);
    success = true;
    return { ok: true, path, digest };
  } catch {
    // 不能把异常原文（可能含路径、列值或凭据）传给调用方。
    return { ok: false, reason };
  } finally {
    try { src?.close(); } catch { /* 不影响宿主 */ }
    if (!success && directory) {
      try {
        sameFile(requirePlainPath(dir, { directory: true }), directory);
        if (owned) {
          sameFile(standalone(path), owned);
          unlinkSync(path);
        }
        rmdirSync(dir);
      } catch { /* 不递归清理，不接管已被替换的文件或目录 */ }
    }
  }
}
