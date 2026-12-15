/** W1 第四轮 · 首次打开、旧库迁移和归位。目录、用户文件、凭据及旧库全部为隔离夹具。 */
import './helpers/isolate-tiangong-home.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LEGACY_DB_ID_KEY, MIGRATED_FROM_KEY, ensureLegacyDbId, getHomeEvolutionDbPath, getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath, migrateLegacyEvolutionDb, repairLegacyMigrationMarkerLocked,
  resolveEvolutionDbLocation, withEvolutionDbMigrationLock
} from '../src/core/evolution-db-location.mjs';
import { acquireExclusiveLock, openEvolutionDb, releaseExclusiveLock } from '../src/core/evolution-store.mjs';
import { relocateTiangongData } from '../src/core/data-relocation.mjs';
import { scanAllSecrets, redactAllSecrets } from '../src/core/secret-maintenance.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import {
  legacy0223CreateInboxProposal, legacy0223InsertSignals, legacy0223UpsertMemory, runLegacy0223Writer
} from './helpers/legacy-0223-db.mjs';

const token = 'ghp_' + 'Ab8qJk35'.repeat(4) + 'pXyZ';
const seed = dataDir => legacy0223InsertSignals(dataDir, [{ uid: 'sample', ts: 100 }]);

function fixture(t, { fresh = false } = {}) {
  const base = fs.mkdtempSync(join(tmpdir(), 'tg-r4-db-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = join(base, 'data');
  const other = join(base, 'other');
  const legacy = getLegacyEvolutionDbPath(dataDir);
  const active = getHomeEvolutionDbPath(dataDir);
  const home = dirname(dirname(active));
  const marker = getLegacyMigrationMarkerPath(dataDir);
  fs.mkdirSync(other);
  fs.mkdirSync(home, { recursive: true });
  if (!fresh) seed(dataDir);
  return { dataDir, home, legacy, active, marker, other, move: () => relocateTiangongData({ dataDir }) };
}

function withDb(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}

function deniedOpen(f) {
  assert.equal(openEvolutionDb({ dataDir: f.dataDir, readOnly: true }), null);
  assert.throws(() => openEvolutionDb(f), { code: 'EVOLUTION_DB_DEFERRED' });
}

function intercept(method, run, hook) {
  let fired = 0;
  const spy = spyFsPaths([], { observeAll(name, [path], args) {
    if (name === method && hook(path, ...args.slice(1))) fired++;
  } });
  try {
    const result = run();
    assert.equal(fired, 1, '时序探针须实际触发');
    return result;
  } finally {
    spy.restore();
  }
}

test('W1R4-02 只处理能核实来源的副本，同前缀普通文件、孤立日志、硬链接和异库全部保留', t => {
  const f = fixture(t);
  fs.mkdirSync(dirname(f.active));
  const prefix = f.active + '.migrating-';
  const keep = [prefix + 'keep.txt', prefix + '99999-c0debabe-wal', prefix + '99999-deadbeef', prefix + '99999-01234567'];
  fs.writeFileSync(keep[0], '保留普通文本');
  fs.writeFileSync(keep[1], '保留孤立日志');
  fs.linkSync(keep[0], keep[2]);
  withDb(keep[3], db => db.exec('CREATE TABLE user_data (v TEXT)'));
  const before = keep.map(p => fs.readFileSync(p));
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  assert.equal(keep.every((p, i) => fs.existsSync(p) && fs.readFileSync(p).equals(before[i])), true);
  assert.equal(fs.statSync(keep[0]).nlink, 2);
});

test('W1R4-02 与同源快照相邻的非空未知日志不删，暂存区相似名文件不挪走', t => {
  const f = fixture(t);
  fs.mkdirSync(dirname(f.active));
  const copy = f.active + '.migrating-99999-1234aaaa';
  withDb(f.legacy, db => db.prepare('VACUUM INTO ?').run(copy));
  fs.writeFileSync(copy + '-journal', 'x');
  const stage = join(f.home, 'backups', '.relocating');
  fs.mkdirSync(stage, { recursive: true });
  const independent = join(stage, 'evolution.db.user.txt');
  fs.writeFileSync(independent, '保留');
  const migrated = migrateLegacyEvolutionDb(f);
  assert.equal(migrated.state, 'migrated');
  assert.equal(fs.readFileSync(copy + '-journal', 'utf8'), 'x');
  assert.equal(fs.existsSync(copy), true);
  assert.ok(migrated.pendingCopies >= 1);
  assert.equal(f.move().report.evolutionDb.state, 'moved');
  assert.equal(fs.readFileSync(independent, 'utf8'), '保留');
});

test('W1R4-03 迁移、位置解析和取锁拒绝目标祖先联接，外部原件不变', t => {
  const f = fixture(t);
  fs.symlinkSync(f.other, dirname(f.active), 'junction');
  const note = join(f.other, 'evolution.db.migrating-keep.txt');
  fs.writeFileSync(note, '保留');
  const before = fs.readFileSync(f.legacy);
  assert.equal(migrateLegacyEvolutionDb(f).ok, false);
  assert.throws(() => withEvolutionDbMigrationLock(f, () => true));
  deniedOpen(f);
  assert.deepEqual(fs.readdirSync(f.other), ['evolution.db.migrating-keep.txt']);
  assert.deepEqual(fs.readFileSync(f.legacy), before);
});

test('W1R4-02 暂存区同名 copying 文件没有复制依据时不删除', t => {
  const f = fixture(t);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  const file = join(f.home, 'backups', '.relocating', 'evolution.db.copying');
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, '独立文件');
  assert.equal(f.move().done, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '独立文件');
  assert.equal(fs.existsSync(f.legacy), true);
});

test('W1R4-03 旧目录是联接时不得将旧库当缺失并创建空库', t => {
  const f = fixture(t, { fresh: true });
  seed(f.other);
  fs.symlinkSync(join(f.other, 'db'), dirname(f.legacy), 'junction');
  const before = fs.readFileSync(f.legacy);
  deniedOpen(f);
  assert.deepEqual(fs.readFileSync(f.legacy), before);
  assert.equal(fs.existsSync(f.active), false);
});

for (const suffix of ['', '-wal', '-shm', '-journal', '.exclusive']) {
  test('W1R4-04 初迁前拦下旧库硬链接 ' + (suffix || '主库'), t => {
    const f = fixture(t);
    const external = join(f.other, 'original');
    if (suffix) fs.writeFileSync(f.legacy + suffix, '');
    fs.linkSync(f.legacy + suffix, external);
    const before = fs.readFileSync(f.legacy);
    assert.equal(migrateLegacyEvolutionDb(f).ok, false);
    deniedOpen(f);
    assert.deepEqual(fs.readFileSync(f.legacy), before);
    assert.equal(fs.statSync(external).nlink, 2);
    assert.equal(fs.existsSync(f.marker), false);
    assert.equal(fs.existsSync(f.active), false);
  });
}

test('W1R4-04 身份写入函数自身拒绝另名硬链接，不依赖外层迁移', t => {
  const f = fixture(t);
  fs.linkSync(f.legacy, join(f.other, 'other'));
  const before = fs.readFileSync(f.legacy);
  assert.equal(ensureLegacyDbId(f.legacy).ok, false);
  assert.deepEqual(fs.readFileSync(f.legacy), before);
});

for (const [label, content] of [
  ['语法损坏', '{"test":'], ['重复键', '{"migratedAt":"a","migratedAt":"b"}'],
  ['无效字段', '{"migratedTo":22}'], ['非 UTF-8', Buffer.from([0xff, 0xfe, 0x7b, 0x7d])],
  ['硬链接', '{"test":true}']
]) {
  test('W1R4-05 旧标记' + label + '时保留全部原件并推迟重迁', t => {
    const f = fixture(t);
    fs.writeFileSync(f.marker, content);
    if (label === '硬链接') fs.linkSync(f.marker, join(f.other, 'user.json'));
    const before = fs.readFileSync(f.legacy);
    assert.equal(migrateLegacyEvolutionDb(f).state, 'failed');
    deniedOpen(f);
    assert.deepEqual(fs.readFileSync(f.marker), Buffer.from(content));
    assert.deepEqual(fs.readFileSync(f.legacy), before);
    assert.equal(fs.statSync(f.marker).nlink, label === '硬链接' ? 2 : 1);
    assert.equal(fs.existsSync(f.active), false);
  });
}

test('W1R4-05 首次标记提交前出现同名文件时不替换，数据归位保持待处理', t => {
  const f = fixture(t);
  const user = '{"note":"保留"}';
  intercept('writeFileSync', () => migrateLegacyEvolutionDb(f), p => {
    if (!String(p).startsWith(f.marker + '.') || !String(p).endsWith('.tmp')) return false;
    fs.writeFileSync(f.marker, user);
    return true;
  });
  assert.equal(fs.readFileSync(f.marker, 'utf8'), user);
  assert.equal(f.move().done, false);
  assert.equal(fs.existsSync(f.legacy), true);
});

test('W1R4-05 旧库与新库均缺失而标记不可读时，不建空库', t => {
  const f = fixture(t, { fresh: true });
  fs.mkdirSync(dirname(f.marker));
  fs.writeFileSync(f.marker, '{');
  deniedOpen(f);
  assert.equal(fs.existsSync(f.active), false);
});

test('W1R4-05 水位超过旧库真实序号时不得遗漏线索后报完成', t => {
  const f = fixture(t);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  const marker = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
  marker.signalWatermark.id = 999;
  const invalid = JSON.stringify(marker);
  fs.writeFileSync(f.marker, invalid);
  legacy0223InsertSignals(f.dataDir, [{ uid: 'late', ts: 110 }]);
  assert.equal(f.move().done, false);
  assert.equal(fs.existsSync(f.legacy), true);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), invalid);
});

test('W1R4-05 备份发布时标记变成硬链接，不能报完成或拆掉链接', t => {
  const f = fixture(t);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  const alias = join(f.other, 'alias');
  const first = intercept('renameSync', f.move, src => {
    if (src !== join(f.home, 'backups', '.relocating', 'evolution.db')) return false;
    fs.linkSync(f.marker, alias);
    return true;
  });
  assert.equal(first.done, false);
  assert.equal(fs.statSync(f.marker).nlink, 2);
  fs.unlinkSync(alias);
  assert.equal(f.move().done, true);
  const restored = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
  assert.equal(fs.existsSync(join(restored.backedUpTo, 'evolution.db')), true);
});

for (const mode of ['首次建库', '已有库', '读转升级', '硬链接', '伴随文件']) {
  test('W1R4-06 统一打开入口拒绝链接或联接 ' + mode, t => {
    const f = fixture(t, { fresh: true });
    const original = getLegacyEvolutionDbPath(f.other);
    fs.mkdirSync(dirname(original));
    if (mode !== '首次建库') seed(f.other);
    if (mode === '硬链接' || mode === '伴随文件') {
      fs.mkdirSync(dirname(f.active));
      if (mode === '硬链接') fs.linkSync(original, f.active);
      else {
        fs.copyFileSync(original, f.active);
        fs.writeFileSync(original + '-journal', '');
        fs.linkSync(original + '-journal', f.active + '-journal');
      }
    } else fs.symlinkSync(dirname(original), dirname(f.active), 'junction');
    const before = fs.existsSync(original) && fs.readFileSync(original);
    if (mode === '读转升级') assert.equal(openEvolutionDb({ dataDir: f.dataDir, readOnly: true }), null);
    else assert.throws(() => openEvolutionDb(f), { code: 'EVOLUTION_DB_DEFERRED' });
    assert.deepEqual(fs.existsSync(original) && fs.readFileSync(original), before);
    assert.equal(resolveEvolutionDbLocation(f).state, 'legacy_fallback');
  });
}

test('W1R4-06 独占锁的父目录和文件均须独占，拒绝透过联接建锁及替换硬链接', t => {
  const f = fixture(t, { fresh: true });
  fs.symlinkSync(f.other, dirname(f.active), 'junction');
  const lock = acquireExclusiveLock(f);
  assert.equal(lock.acquired, false);
  assert.deepEqual(fs.readdirSync(f.other), []);
  fs.unlinkSync(dirname(f.active));
  const good = acquireExclusiveLock(f);
  assert.equal(good.acquired, true);
  fs.linkSync(good.lockPath, join(f.other, 'alias'));
  assert.equal(releaseExclusiveLock(good), false);
  assert.equal(fs.statSync(good.lockPath).nlink, 2);
});

test('W1R4-06 拒绝孤立日志、无主库的认领现场，不创建空库', t => {
  const f = fixture(t, { fresh: true });
  fs.mkdirSync(dirname(f.legacy));
  const claim = join(dirname(f.legacy), 'evolution.relocating.db');
  fs.writeFileSync(claim, '原件');
  deniedOpen(f);
  fs.unlinkSync(claim);
  fs.writeFileSync(f.legacy + '-journal', '待核验');
  deniedOpen(f);
  assert.equal(fs.existsSync(f.active), false);
});

for (const sink of ['主目录', '旧库身份', '旧标记', '补写来源']) {
  test('W1R4-09 不将可识别合成凭据带入迁移标记 ' + sink, t => {
    const f = fixture(t);
    const opts = { dataDir: f.dataDir };
    if (sink === '主目录') opts.tiangongHome = join(f.other, token);
    if (sink === '旧库身份') withDb(f.legacy, db => db.prepare('INSERT INTO schema_meta VALUES(?,?)').run(LEGACY_DB_ID_KEY, token));
    if (sink === '旧标记') fs.writeFileSync(f.marker, JSON.stringify({ migratedTo: join(f.other, token, 'db', 'evolution.db') }));
    if (sink === '补写来源') {
      assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
      fs.unlinkSync(f.marker);
      withDb(f.active, db => {
        const value = JSON.parse(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(MIGRATED_FROM_KEY).value);
        value.migratedAt = token;
        db.prepare('UPDATE schema_meta SET value = ? WHERE key = ?').run(JSON.stringify(value), MIGRATED_FROM_KEY);
      });
    }
    const before = fs.existsSync(f.marker) && fs.readFileSync(f.marker);
    const result = sink === '补写来源'
      ? withEvolutionDbMigrationLock(f, () => repairLegacyMigrationMarkerLocked(f))
      : migrateLegacyEvolutionDb(opts);
    assert.equal(result.ok, false);
    assert.deepEqual(fs.existsSync(f.marker) && fs.readFileSync(f.marker), before);
    assert.equal(JSON.stringify(readMigrationStatus(f.home)).includes(token), false);
    assert.equal(fs.existsSync(getHomeEvolutionDbPath(opts)), sink === '补写来源');
  });
}

test('W1R4-09 标记参与只读扫描，清洗不得重写含凭据的定位字段', t => {
  const f = fixture(t);
  const content = JSON.stringify({ migratedTo: join(f.other, token, 'db', 'evolution.db') });
  fs.writeFileSync(f.marker, content);
  const scan = scanAllSecrets(f);
  assert.equal(scan.clean, false);
  assert.equal(scan.hostCaches.files.some(e => e.file === f.marker && e.readOnly && e.count > 0), true);
  assert.equal(JSON.stringify(scan).includes(token), false);
  assert.equal(redactAllSecrets(f).ok, false);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), content);
  assert.equal(scanAllSecrets(f).clean, false);
});

for (const [table, label, sql] of [
  ['project_memories', '同编号等长更新', ''],
  ['project_memories', '删除', 'DELETE FROM project_memories WHERE id = 1'],
  ['evolution_inbox', '同编号改判', "UPDATE evolution_inbox SET status='accepted' WHERE id = 1"],
  ['friction_signals', '同编号载荷更新', "UPDATE friction_signals SET target='changed' WHERE id = 1"]
]) {
  test('W1R4-19 认领前末次提交 ' + table + ' ' + label + ' 原件保留并持续提示', t => {
    const f = fixture(t);
    assert.equal(legacy0223UpsertMemory(f.dataDir, { title: '合成记忆', guidance: '甲' }), 1);
    assert.equal(legacy0223CreateInboxProposal(f.dataDir, { title: '合成提案' }), 1);
    assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
    const result = intercept('renameSync', f.move, src => {
      if (src !== f.legacy) return false;
      if (sql) withDb(f.legacy, db => db.exec(sql));
      else assert.equal(runLegacy0223Writer(f.dataDir, 'memory', { memory: { title: '合成记忆', guidance: '乙' } }), 1);
      return true;
    });
    assert.equal(result.done, false);
    assert.equal(result.report.evolutionDb.state, 'diverged');
    assert.deepEqual(result.report.evolutionDb.changedTables, [table]);
    assert.equal(result.report.evolutionDb.legacyPath, f.legacy);
    assert.equal(fs.existsSync(f.legacy), true);
    assert.equal(readMigrationStatus(f.home).relocation.status, 'pending');
    assert.equal(f.move().report.evolutionDb.state, 'diverged');
    assert.equal(withDb(f.active, db => db.prepare('SELECT guidance FROM project_memories').get().guidance), '甲');
  });
}

test('W1R4-19 标记丢失后依旧用新库保存的初始摘要，不能因活动库已变而丢弃旧库改动', t => {
  const f = fixture(t);
  legacy0223UpsertMemory(f.dataDir, { title: '一', guidance: '初始' });
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  fs.unlinkSync(f.marker);
  withDb(f.active, db => db.exec("UPDATE project_memories SET guidance='新库'"));
  legacy0223UpsertMemory(f.dataDir, { title: '一', guidance: '旧库' });
  assert.equal(f.move().report.evolutionDb.state, 'diverged');
  assert.equal(fs.existsSync(f.legacy), true);
});

test('W1R4-19 原空表后来仅新增记忆，不计为旧行改动', t => {
  const f = fixture(t);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  legacy0223UpsertMemory(f.dataDir, { title: '新增' });
  const evo = f.move().report.evolutionDb;
  assert.equal(evo.state, 'diverged');
  assert.deepEqual(evo.rows, { project_memories: 1 });
  assert.deepEqual(evo.changedTables ?? [], []);
});

test('W1R4-19 正常对照，活动库清洗、旧库线索处理状态变更及追加不误报', t => {
  const f = fixture(t);
  legacy0223UpsertMemory(f.dataDir, { title: '一', guidance: token });
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  withDb(f.active, db => db.exec("UPDATE project_memories SET guidance='清洗后'; DELETE FROM friction_signals"));
  withDb(f.legacy, db => db.exec('UPDATE friction_signals SET processed=1'));
  legacy0223InsertSignals(f.dataDir, [{ uid: 'another', ts: 110 }]);
  const moved = f.move();
  assert.equal(moved.report.evolutionDb.state, 'moved');
  assert.equal(moved.report.evolutionDb.mergedSignals, 1);
  assert.equal(scanAllSecrets(f).clean, true);
});

test('W1R4-19 已清洗的暂存件发布失败后重试，必须核实清洗后摘要，不能误报改写', t => {
  const f = fixture(t);
  legacy0223UpsertMemory(f.dataDir, { title: '受检', guidance: token });
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  const stage = join(f.home, 'backups', '.relocating', 'evolution.db');
  const rename = fs.renameSync;
  let blocked = 0;
  try {
    fs.renameSync = (src, dest) => {
      if (src === stage) {
        blocked++;
        throw Object.assign(new Error('暂时占用'), { code: 'EBUSY' });
      }
      return rename(src, dest);
    };
    syncBuiltinESMExports();
    assert.equal(f.move().done, false);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.equal(blocked, 1);
  assert.equal(fs.readFileSync(stage).includes(token), false);
  const retried = f.move();
  assert.equal(retried.report.evolutionDb.state, 'moved');
  assert.equal(fs.readFileSync(join(retried.report.evolutionDb.backupDir, 'evolution.db')).includes(token), false);
});
