import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ensureCorrectionBackup, verifyCorrectionBackup } from '../src/core/correction-backup.mjs';
import { recoveryJournal, restoreDerivedBatch } from '../src/core/correction-journal.mjs';
import { pathToFileURL } from 'node:url';
import { getHomeEvolutionDbPath } from '../src/core/evolution-db-location.mjs';
import { openEvolutionDb } from '../src/core/evolution-store.mjs';
import { scanDirectorySecrets } from '../src/core/secret-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-correction-'));
  const source = getHomeEvolutionDbPath({ dataDir });
  const root = getTiangongBackupsDir(resolveTiangongHomeForData({ dataDir }));
  const db = openEvolutionDb({ dataDir });
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  db.exec(`
    PRAGMA wal_autocheckpoint=0;
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO friction_signals(uid, ts, signal_type) VALUES ('signal-a', 100, 'correction');
    INSERT INTO memory_events(memory_id, ts, event_type) VALUES (17, 101, 'injected');
    INSERT INTO memory_revisions(memory_id, ts, action) VALUES (17, 102, 'created');
  `);
  return { dataDir, source, root, db };
}

function digestOf(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function backup(dataDir) {
  const result = ensureCorrectionBackup({ dataDir, now: 123456789 });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.digest, digestOf(result.path));
  assert.equal(verifyCorrectionBackup({ dataDir, ...result }), true);
  return { dataDir, ...result };
}

test('活动库仅带入 WAL 中已提交的记录，单文件可恢复至另一演进库并续写', t => {
  const { dataDir, source, db, root } = fixture(t);
  assert.ok(statSync(source + '-wal').size > 0);
  db.exec('BEGIN IMMEDIATE; UPDATE friction_signals SET processed=1');
  const snapshot = backup(dataDir);
  assert.equal(dirname(dirname(snapshot.path)), root);
  assert.deepEqual(readdirSync(dirname(snapshot.path)), ['evolution.db']);
  if (typeof DatabaseSync.prototype.deserialize === 'function') {
    const audit = scanDirectorySecrets(root);
    assert.equal(audit.ok, true);
    assert.equal(audit.total, 0);
  }
  if (process.platform !== 'win32') {
    assert.equal(statSync(snapshot.path).mode & 0o077, 0);
    assert.equal(statSync(dirname(snapshot.path)).mode & 0o077, 0);
  }
  db.exec('COMMIT');
  const restoreDir = join(dataDir, 'restored');
  const dest = getHomeEvolutionDbPath({ dataDir: restoreDir });
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(snapshot.path, dest);
  const restored = openEvolutionDb({ dataDir: restoreDir });
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(restored.prepare('SELECT processed FROM friction_signals').get().processed, 0);
    assert.equal(restored.prepare('SELECT event_type FROM memory_events WHERE memory_id=17').get().event_type, 'injected');
    assert.equal(restored.prepare('SELECT action FROM memory_revisions WHERE memory_id=17').get().action, 'created');
    assert.equal(restored.prepare("INSERT INTO friction_signals(uid,ts,signal_type) VALUES ('b',1,'test')").run().lastInsertRowid, 2);
  } finally { restored.close(); }
  assert.equal(db.prepare('SELECT processed FROM friction_signals').get().processed, 1);
  assert.equal(verifyCorrectionBackup(snapshot), true);
});

test('纠偏按批恢复：不跨越行变更或后续修订，重复恢复无变化，无关事件保留', t => {
  let snapshot;
  t.after(() => snapshot?.close());
  const { dataDir, db } = fixture(t);
  const { digest, path } = backup(dataDir);
  snapshot = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
  snapshot.exec('PRAGMA query_only=ON');
  db.prepare("INSERT INTO schema_meta VALUES('delivery_recovery_v1', ?)").run(JSON.stringify({
    since: 1, until: 200, end: 1, digest, done: true
  }));
  db.exec("BEGIN IMMEDIATE; UPDATE memory_events SET event_type='related' WHERE id=1");
  const log = recoveryJournal(db);
  log(1);
  db.exec(`INSERT INTO memory_events(memory_id, ts, event_type,detail_json) VALUES (17, 102, 'used', '{"source":"attribution"}')`);
  log(2, 1);
  db.exec("INSERT INTO memory_events(memory_id,ts,event_type) VALUES (18,201,'updated'); COMMIT");
  for (const change of ["UPDATE memory_events SET ts=151 WHERE id=2",
    "INSERT INTO memory_revisions(memory_id,ts,action) VALUES (17,202,'update')"]) {
    db.exec('BEGIN IMMEDIATE; ' + change);
    assert.throws(() => restoreDerivedBatch(db, snapshot, digest), /不覆盖/);
    assert.equal(db.prepare('SELECT event_type FROM memory_events WHERE id=1').get().event_type, 'related');
    db.exec('ROLLBACK');
  }
  db.exec('BEGIN IMMEDIATE');
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 2);
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 0);
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('SELECT event_type FROM memory_events ORDER BY id').all().map(x => x.event_type), ['injected', 'updated']);
});

test('相同时间多轮生成不覆盖，跨轮校验不依赖源库存在', t => {
  const { dataDir, db, source } = fixture(t);
  const first = backup(dataDir);
  db.exec('UPDATE friction_signals SET processed=1');
  const second = backup(dataDir);
  assert.notEqual(first.path, second.path);
  assert.notEqual(first.digest, second.digest);
  db.close();
  renameSync(source, source + '.away');
  assert.equal(verifyCorrectionBackup(first), true);
  assert.equal(verifyCorrectionBackup(second), true);
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  assert.equal(existsSync(source), false);
});

test('校验拒绝错摘要、额外日志、损坏及重算摘要后的残缺库', t => {
  const { dataDir } = fixture(t);
  const snapshot = backup(dataDir);
  const { path } = snapshot;
  assert.equal(verifyCorrectionBackup({ ...snapshot, digest: '0'.repeat(64) }), false);
  for (const suffix of ['-wal', '-journal', '-shm']) {
    writeFileSync(path + suffix, 'side');
    assert.equal(verifyCorrectionBackup(snapshot), false);
    unlinkSync(path + suffix);
  }
  const partial = new DatabaseSync(path);
  try { partial.exec('DROP TABLE memory_events'); } finally { partial.close(); }
  assert.equal(verifyCorrectionBackup({ ...snapshot, digest: digestOf(path) }), false);
  writeFileSync(path, 'broken');
  assert.equal(verifyCorrectionBackup(snapshot), false);
  assert.equal(verifyCorrectionBackup({ ...snapshot, digest: digestOf(path) }), false);
});

test('只认本目录的独立快照，拒绝其他目录、硬链接与目录联接', t => {
  const { dataDir, root } = fixture(t);
  const snapshot = backup(dataDir);
  assert.equal(verifyCorrectionBackup({ ...snapshot, dataDir: join(dataDir, 'other') }), false);
  const outside = join(dataDir, 'outside.db');
  linkSync(snapshot.path, outside);
  assert.equal(verifyCorrectionBackup(snapshot), false);
  unlinkSync(outside);
  const moved = join(dataDir, 'moved');
  renameSync(root, moved);
  symlinkSync(moved, root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(verifyCorrectionBackup(snapshot), false);
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  assert.equal(readdirSync(moved).length, 1);
});

test('源库日志硬链接或主库损坏时保留原件，不创建备份', t => {
  const { dataDir, db, source, root } = fixture(t);
  const link = join(dataDir, 'linked');
  linkSync(source + '-wal', link);
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  unlinkSync(link);
  db.close();
  writeFileSync(source, 'not a database');
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  assert.equal(readFileSync(source, 'utf8'), 'not a database');
  assert.equal(existsSync(root), false);
});

test('敏感内容不落副本，错误不含路径与原文', t => {
  const { dataDir, db, root } = fixture(t);
  const secret = 'ghp_' + 'q4Y2'.repeat(9);
  db.prepare('UPDATE friction_signals SET payload_json=?').run(JSON.stringify({ value: secret }));
  const result = ensureCorrectionBackup({ dataDir });
  assert.equal(result.ok, false);
  assert.ok(result.reason && !result.reason.includes(secret) && !result.reason.includes(dataDir));
  assert.equal(existsSync(root), false);
  assert.equal(JSON.parse(db.prepare('SELECT payload_json FROM friction_signals').get().payload_json).value, secret);
});

test('副本记录被等量替换时，即使 SQLite 完整也不发布', t => {
  const { dataDir, db, root } = fixture(t);
  const original = DatabaseSync.prototype.prepare;
  let replaced = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function(sql, ...args) {
    const stmt = original.call(this, sql, ...args);
    if (!/^VACUUM INTO/.test(sql)) return stmt;
    hook.mock.restore();
    return { run(path) {
      stmt.run(path);
      const other = new DatabaseSync(path);
      try {
        other.exec('UPDATE friction_signals SET processed=1');
        replaced = other.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
      } finally { other.close(); }
    } };
  });
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  assert.equal(replaced, true);
  assert.equal(db.prepare('SELECT processed FROM friction_signals').get().processed, 0);
  assert.deepEqual(readdirSync(root), []);
});

test('扫描后并发等量改写：不得错认旧记录，撤销本次副本并保留旧备份', t => {
  const { dataDir, db, root } = fixture(t);
  const first = backup(dataDir);
  const original = DatabaseSync.prototype.prepare;
  const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function(sql, ...args) {
    if (/^VACUUM INTO/.test(sql)) {
      hook.mock.restore();
      db.exec('UPDATE friction_signals SET processed=1');
    }
    return original.call(this, sql, ...args);
  });
  assert.equal(ensureCorrectionBackup({ dataDir }).ok, false);
  assert.equal(db.prepare('SELECT processed FROM friction_signals').get().processed, 1);
  assert.equal(readdirSync(root).length, 1);
  assert.equal(verifyCorrectionBackup(first), true);
});
