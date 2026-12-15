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
import {
  finishDerivedRecoveryInTx, needsDerivedRecovery, recordDerivedRemovalInTx, recoveryJournal, restoreDerivedBatch
} from '../src/core/correction-journal.mjs';
import { prepareDeliveryRecovery, finishDeliveryRecovery } from '../src/core/delivery-recovery.mjs';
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

function removalFixture(t) {
  let snapshot;
  t.after(() => snapshot?.close());
  const { dataDir, db, root } = fixture(t);
  db.exec(`UPDATE memory_events SET channel='context_reminder',event_type='delivered',conversation_id='a' WHERE id=1;
    INSERT INTO memory_events(memory_id,ts,event_type,channel,conversation_id,detail_json) VALUES
    (17,110,'misdelivered','context_reminder','a','{"source":"attribution","key":"misdelivery/event/1","deliveryId":1,"relation":"session_end"}'),
    (17,120,'held','context_reminder','b','{"source":"attribution","key":"held/b"}'),
    (17,130,'delivered','dispatch_brief','','{}');`);
  const opts = { dataDir, now: 200 };
  const page = prepareDeliveryRecovery(opts);
  assert.equal(page.ok, true);
  finishDeliveryRecovery(page, opts);
  const { digest, backup: dir } = page.next;
  snapshot = new DatabaseSync(pathToFileURL(join(root, dir, 'evolution.db')).href + '?immutable=1', { readOnly: true });
  snapshot.exec('PRAGMA query_only=ON');
  const event = id => db.prepare('SELECT * FROM memory_events WHERE id=?').get(id);
  const remove = id => {
    recordDerivedRemovalInTx(db, id);
    db.prepare('DELETE FROM memory_events WHERE id=?').run(id);
  };
  db.exec('BEGIN IMMEDIATE');
  return { db, digest, event, remove, snapshot, dataDir };
}

test('回填末页后的归因撤回可整批还原原件，之后的普通删除不跟入批次', t => {
  const { db, digest, event, remove, snapshot } = removalFixture(t);
  const original = event(2);
  remove(2);
  assert.equal(needsDerivedRecovery(db), true);
  assert.throws(() => restoreDerivedBatch(db, snapshot, digest), /尚未完成/);
  finishDerivedRecoveryInTx(db);
  assert.equal(needsDerivedRecovery(db), false);
  remove(3);
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 1);
  assert.deepEqual(event(2), original);
  assert.equal(event(3), undefined);
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 0);
  db.exec('COMMIT');
});

test('恢复前核验原件、行号、同键新决定、修订与整批原子性', t => {
  const { db, digest, event, remove, snapshot, dataDir } = removalFixture(t);
  remove(2);
  remove(3);
  finishDerivedRecoveryInTx(db);
  const wrong = backup(dataDir);
  const other = new DatabaseSync(pathToFileURL(wrong.path).href + '?immutable=1', { readOnly: true });
  try {
    other.exec('PRAGMA query_only=ON');
    assert.throws(() => restoreDerivedBatch(db, other, digest), /原件/);
  } finally { other.close(); }
  for (const conflict of [
    "INSERT INTO memory_events(id,memory_id,ts,event_type) VALUES(3,18,301,'updated')",
    `INSERT INTO memory_events(memory_id,ts,event_type,detail_json) VALUES(17,301,'used','{"source":"attribution","key":"held/b"}')`,
    "INSERT INTO memory_revisions(memory_id,ts,action) VALUES(17,301,'update')",
    'UPDATE memory_revisions SET rolled_back_ms=301 WHERE memory_id=17',
    "CREATE TRIGGER reject_restore BEFORE INSERT ON memory_events WHEN NEW.id=3 BEGIN SELECT RAISE(ABORT,'不覆盖'); END"
  ]) {
    db.exec('SAVEPOINT variant; ' + conflict);
    assert.throws(() => restoreDerivedBatch(db, snapshot, digest), /不覆盖/);
    assert.equal(event(2), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_meta WHERE key GLOB 'delivery_recovery_row:*'").get().n, 2);
    db.exec('ROLLBACK TO variant; RELEASE variant');
  }
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 2);
  db.exec('COMMIT');
});

test('已记账的旧版再修订与撤回按写前摘要衔接，不吸收无关删除或篡改', t => {
  const { db, digest, event, remove, snapshot } = removalFixture(t);
  const old = event(2);
  db.exec(`UPDATE schema_meta SET value=json_remove(value,'$.journalVersion','$.attributionPending') WHERE key='delivery_recovery_v1';
    UPDATE memory_events SET event_type='related' WHERE id=2`);
  const log = recoveryJournal(db);
  log(2);
  const prior = { ...event(2), detail: JSON.parse(event(2).detail_json) };
  db.exec('SAVEPOINT changed; UPDATE memory_events SET ts=121 WHERE id=2');
  const changed = event(2);
  db.exec('UPDATE memory_events SET ts=122 WHERE id=2');
  log(2, null, changed);
  remove(2);
  assert.throws(() => restoreDerivedBatch(db, snapshot, digest), /不覆盖/);
  db.exec('ROLLBACK TO changed; RELEASE changed; UPDATE memory_events SET ts=115 WHERE id=2');
  log(2, null, prior);
  remove(2);
  remove(3);
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 1);
  assert.deepEqual(event(2), old);
  assert.equal(event(3), undefined);
  db.exec('COMMIT');
});

test('同批新增再撤回没有原件，不误插或占用其它行号', t => {
  const { db, digest, event, remove, snapshot } = removalFixture(t);
  db.exec(`UPDATE memory_events SET conversation_id='c' WHERE id=4;
    INSERT INTO memory_events(memory_id,ts,event_type,detail_json) VALUES(17,130,'used','{"source":"attribution","key":"use/c"}')`);
  const log = recoveryJournal(db);
  log(4);
  log(5, 4);
  remove(5);
  finishDerivedRecoveryInTx(db);
  assert.equal(restoreDerivedBatch(db, snapshot, digest), 1);
  assert.equal(event(4).conversation_id, '');
  assert.equal(event(5), undefined);
  db.exec('COMMIT');
});

test('旧版遗漏只认显式误送、原件、修订和对应反证，成功后留可查审核摘要', t => {
  const { db, digest, event, remove, snapshot } = removalFixture(t);
  const old = event(2);
  db.exec(`UPDATE schema_meta SET value=json_remove(value,'$.journalVersion','$.attributionPending') WHERE key='delivery_recovery_v1';
    INSERT INTO memory_events(memory_id,ts,event_type,conversation_id,detail_json)
    VALUES(17,109,'used','a','{"source":"attribution","key":"use/a","deliveryId":1}')`);
  remove(2);
  remove(3);
  assert.throws(() => restoreDerivedBatch(db, snapshot, digest), /需同批反证/);
  const request = { id: 2, revisionId: 1, proofId: 5 };
  const restore = patch => restoreDerivedBatch(db, snapshot, digest, { legacyRemovals: [{ ...request, ...patch }] });
  for (const wrong of [{ id: 3 }, { id: 1 }, { revisionId: 2 }, { proofId: 4 }]) {
    assert.throws(() => restore(wrong), /不覆盖/);
    assert.equal(event(2), undefined);
  }
  db.exec("SAVEPOINT wrong; UPDATE memory_events SET conversation_id='c' WHERE id=5");
  assert.throws(() => restore(), /不覆盖/);
  db.exec('ROLLBACK TO wrong; RELEASE wrong');
  assert.equal(restore(), 1);
  assert.deepEqual(event(2), old);
  assert.equal(event(3), undefined);
  const audit = JSON.parse(db.prepare("SELECT value FROM schema_meta WHERE key='delivery_recovery_restored:2'").get().value);
  assert.equal(audit.legacyProofId, 5);
  assert.equal(audit.batch, digest);
  assert.equal(audit.beforeHash, createHash('sha256').update(JSON.stringify(old)).digest('hex'));
  db.exec('COMMIT');
});

test('旧版无事件反证时须在同一原件的独立重放中核实撤回，缺行和未封账均不足为证', t => {
  const { db: replay, event, digest, remove, snapshot, dataDir } = removalFixture(t);
  const path = join(dataDir, 'legacy.db');
  const old = event(2);
  copyFileSync(snapshot.prepare('PRAGMA database_list').get().file, path);
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM memory_events WHERE id=2');
    const raw = replay.prepare("SELECT value FROM schema_meta WHERE key='delivery_recovery_v1'").get().value;
    db.prepare(`INSERT INTO schema_meta VALUES('delivery_recovery_v1',json_remove(?,'$.journalVersion','$.attributionPending'))`).run(raw);
    const restore = replay => restoreDerivedBatch(db, snapshot, digest, { legacyRemovals: [{ id: 2, revisionId: 1, replay }] });
    assert.throws(() => restore(snapshot), /不覆盖/);
    remove(2);
    replay.exec('COMMIT; PRAGMA query_only=ON');
    assert.throws(() => restore(replay), /不覆盖/);
    replay.exec('PRAGMA query_only=OFF; BEGIN IMMEDIATE');
    finishDerivedRecoveryInTx(replay);
    replay.exec('COMMIT; PRAGMA query_only=ON');
    assert.equal(restore(replay), 1);
    assert.deepEqual(db.prepare('SELECT * FROM memory_events WHERE id=2').get(), old);
    db.exec('COMMIT');
  } finally { db.close(); }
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
