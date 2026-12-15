/** W1 第四轮组合回归。仅在临时目录内复现暂存库清洗、标记占用和发布中断。 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { backupLegacyEvolutionDb, LEGACY_DB_STAGING_DIRNAME } from '../src/core/data-relocation.mjs';
import {
  getLegacyEvolutionDbPath, getLegacyMigrationMarkerPath, migrateLegacyEvolutionDb
} from '../src/core/evolution-db-location.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { legacy0223InsertSignals, legacy0223UpsertMemory } from './helpers/legacy-0223-db.mjs';

const token = 'ghp_' + 'A28bhJ3k'.repeat(4) + 'pXyZ';

function withDb(file, fn) {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'tg-r4-staged-'));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  const opts = { dataDir };
  const backups = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  const stage = join(backups, LEGACY_DB_STAGING_DIRNAME, 'evolution.db');
  const marker = getLegacyMigrationMarkerPath(opts);
  const legacy = getLegacyEvolutionDbPath(opts);
  const read = () => JSON.parse(fs.readFileSync(marker, 'utf8'));
  legacy0223UpsertMemory(dataDir, { scope: 'global', title: '合成', guidance: token });
  legacy0223InsertSignals(dataDir, [{ uid: 'one', ts: 100 }]);
  assert.equal(migrateLegacyEvolutionDb(opts).state, 'migrated');
  const interrupt = () => {
    withDb(legacy, db => db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE'));
    fs.mkdirSync(dirname(stage), { recursive: true });
    fs.renameSync(legacy, stage);
  };
  return { opts, backups, stage, marker, legacy, read, interrupt };
}

// 文件写入前精确模拟标记被占用，真实 SQL、清洗、落盘与重试均由产品实现完成。
function watchMarker(f, whenWriting) {
  return spyFsPaths([], { observeAll(name, [path], args) {
    if (name === 'writeFileSync' && path?.startsWith(f.marker + '.') && path.endsWith('.tmp')) {
      whenWriting(JSON.parse(String(args[1])));
    }
  } });
}

function blockMarker(f, predicate) {
  let blocked = 0;
  const spy = watchMarker(f, marker => {
    if (predicate(marker)) {
      blocked++;
      throw Object.assign(new Error('标记暂时占用'), { code: 'EBUSY' });
    }
  });
  try {
    const result = runProductMigration(f.opts);
    assert.ok(blocked > 0, '必须到达目标故障点');
    return result;
  } finally {
    spy.restore();
  }
}

function checkRecovery(f) {
  const retry = runProductMigration(f.opts);
  assert.equal(retry.state, 'migrated');
  assert.equal(retry.report.legacyBackup.state, 'moved');
  assert.equal(runProductMigration(f.opts).state, 'already');
  const marker = f.read();
  assert.equal(marker.stagedDigest, undefined);
  assert.equal(marker.stagedContentDigest, undefined);
  const file = join(marker.backedUpTo, 'evolution.db');
  assert.equal(fs.readFileSync(file).includes(token), false);
  assert.equal(fs.existsSync(f.stage), false);
  assert.equal(withDb(file, db => db.prepare('SELECT COUNT(*) AS n FROM project_memories').get().n), 1);
  assert.equal(scanAllSecrets(f.opts).clean, true);
}

test('W1R4-19 标记持续占用时清洗回滚，产品后续普通清洗不碰暂存件，解除后只发布一次', t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.marker);
  const first = blockMarker(f, () => true);
  assert.equal(first.state, 'redaction_failed');
  assert.equal(first.report.legacyBackup.state, 'busy');
  assert.equal(fs.readFileSync(f.marker).equals(before), true);
  assert.equal(fs.readFileSync(f.stage).includes(token), true);
  assert.ok(scanAllSecrets(f.opts).backups.total > 0);
  checkRecovery(f);
});

test('W1R4-19 清洗提交后整库摘要写入失败，以事务内登记的内容恢复', t => {
  const f = fixture(t);
  const first = blockMarker(f, marker => Boolean(marker.stagedDigest));
  assert.equal(first.state, 'redaction_failed');
  assert.equal(fs.readFileSync(f.stage).includes(token), false);
  assert.equal(f.read().stagedDigest, undefined);
  assert.match(f.read().stagedContentDigest, /^[a-f0-9]{64}$/);
  checkRecovery(f);
});

test('W1R4-19 清洗事务已提交但整理失败，重试不误报分歧', t => {
  const f = fixture(t);
  const exec = DatabaseSync.prototype.exec;
  let blocked = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'VACUUM;' && this.prepare('PRAGMA database_list').get().file === f.stage) {
      blocked++;
      throw new Error('整理暂时受阻');
    }
    return exec.call(this, sql);
  };
  try {
    assert.equal(backupLegacyEvolutionDb(f.opts).state, 'failed');
    assert.equal(blocked, 1);
  } finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(fs.readFileSync(f.stage).includes(token), false);
  checkRecovery(f);
});

test('W1R4-19 中断暂存区只扫描不改写，其他备份的数据库和文本照常清洗', t => {
  const f = fixture(t);
  f.interrupt();
  const ordinary = join(f.backups, '.relocating-old');
  fs.mkdirSync(ordinary);
  const text = join(ordinary, 'old.txt');
  const other = join(ordinary, 'backup.db');
  fs.writeFileSync(text, token);
  fs.copyFileSync(f.stage, other);
  const before = fs.readFileSync(f.stage);
  assert.ok(scanAllSecrets(f.opts).backups.total >= 3);
  const cleaned = redactAllSecrets(f.opts);
  assert.equal(cleaned.ok, false);
  assert.equal(cleaned.backups.failures.some(e => e.reason === 'relocation_pending'), true);
  assert.equal(fs.readFileSync(f.stage).equals(before), true);
  assert.equal(fs.readFileSync(text).includes(token), false);
  assert.equal(fs.readFileSync(other).includes(token), false);
  assert.ok(scanAllSecrets(f.opts).backups.total > 0);
  checkRecovery(f);
});

test('W1R4-19 真实改写的中断副本不能先清洗再冒充已核实的副本', t => {
  const f = fixture(t);
  f.interrupt();
  withDb(f.stage, db => db.exec("UPDATE project_memories SET title='旧版修改'"));
  const result = runProductMigration(f.opts);
  assert.equal(result.report.legacyBackup.state, 'diverged');
  assert.equal(fs.readFileSync(f.stage).includes(token), true);
  assert.equal(runProductMigration(f.opts).report.legacyBackup.state, 'diverged');
  assert.equal(f.read().backedUpTo, undefined);
});

test('W1R4-19 已登记的清洗副本被再次修改，恢复前须复核全表，保留真实改动', t => {
  const f = fixture(t);
  const first = blockMarker(f, marker => Boolean(marker.stagedDigest));
  assert.equal(first.state, 'redaction_failed');
  assert.match(f.read().stagedContentDigest, /^[a-f0-9]{64}$/);
  withDb(f.stage, db => db.exec("UPDATE project_memories SET guidance='人工修订'"));
  assert.equal(backupLegacyEvolutionDb(f.opts).state, 'diverged');
  assert.equal(withDb(f.stage, db => db.prepare('SELECT guidance FROM project_memories').get().guidance), '人工修订');
  assert.equal(f.read().backedUpTo, undefined);
});

test('W1R4-19 整库摘要落盘前真实写入，拒绝发布过时的清洗结果', t => {
  const f = fixture(t);
  let fired = 0;
  const spy = watchMarker(f, marker => {
    if (marker.stagedDigest) {
      withDb(f.stage, db => db.exec("UPDATE project_memories SET guidance='发布前修订'"));
      fired++;
    }
  });
  try {
    const first = backupLegacyEvolutionDb(f.opts);
    assert.equal(fired, 1);
    assert.equal(first.state, 'busy');
    assert.equal(first.error, 'staged_content_changed');
  } finally {
    spy.restore();
  }
  assert.equal(backupLegacyEvolutionDb(f.opts).state, 'diverged');
  assert.equal(withDb(f.stage, db => db.prepare('SELECT guidance FROM project_memories').get().guidance), '发布前修订');
  assert.equal(f.read().backedUpTo, undefined);
});

test('W1R4-19 清洗摘要先登记但数据库未提交，仍可按原始快照恢复', t => {
  const f = fixture(t);
  const exec = DatabaseSync.prototype.exec;
  let interrupted = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'COMMIT;' && this.prepare('PRAGMA database_list').get().file === f.stage) {
      interrupted++;
      throw new Error('提交前中断');
    }
    return exec.call(this, sql);
  };
  try {
    assert.equal(backupLegacyEvolutionDb(f.opts).state, 'failed');
    assert.equal(interrupted, 1);
  } finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(fs.readFileSync(f.stage).includes(token), true);
  assert.match(f.read().stagedContentDigest, /^[a-f0-9]{64}$/);
  checkRecovery(f);
});
