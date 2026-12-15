import './helpers/isolate-tiangong-home.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from '../src/core/atomic-fs.mjs';
import { appendEvent } from '../src/core/events.mjs';
import { getStatePath, updateStateKey } from '../src/core/state.mjs';
import { runWithSilentProbeDataDir } from '../src/modules/quota-guard/helpers.mjs';

const cid = 'probe-test';
const log = dir => join(dir, 'events.jsonl');
const linkDir = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
const create = path => writeFileSync(path, '非任务文件', { flag: 'wx' });
const inode = path => lstatSync(path, { bigint: true }).ino;
const record = dataDir => assert.ok(appendEvent({ rule: 'probe', event: 'Stop', conversationId: cid }, { dataDir }));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-owned-test-'));
  const env = ['TMPDIR', 'TEMP', 'TMP', 'PLUGIN_DATA'].map(k => [k, process.env[k]]);
  t.after(() => {
    for (const [k, v] of env) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'host');
  const scratch = join(root, 'scratch');
  for (const dir of [dataDir, appDataDir, scratch]) mkdirSync(dir);
  process.env.PLUGIN_DATA = dataDir;
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = scratch;
  function probe(visit) {
    let path, caught;
    const output = runWithSilentProbeDataDir({ dataDir, appDataDir }, cid, ctx => {
      path = ctx.dataDir;
      // 被测入口会吞掉异常，夹具断言必须在外部再次抛出。
      try { visit(path); } catch (err) { caught = err; throw err; }
      return 'ok';
    });
    if (caught) throw caught;
    assert.ok(path);
    return { path, output };
  }
  return { root, dataDir, appDataDir, scratch, probe };
}

test('探测：同会话嵌套独立、重复写状态与追加回执可清理，不消耗源状态', t => {
  const { probe, dataDir, scratch } = fixture(t);
  const key = `${cid}::flag`;
  assert.ok(updateStateKey(key, () => ({ count: 0 }), { dataDir }));
  const source = readFileSync(getStatePath(dataDir, key));
  const { output } = probe(outer => {
    const inner = probe(record);
    assert.notEqual(inner.path, outer);
    assert.equal(existsSync(inner.path), false);
    assert.equal(inner.output.events.length, 1);
    for (let count = 1; count <= 3; count++) {
      assert.ok(updateStateKey(key, () => ({ count }), { dataDir: outer }));
      record(outer);
    }
  });
  assert.equal(output.result, 'ok');
  assert.deepEqual(output.events.map(e => e.rule), ['probe', 'probe', 'probe']);
  assert.deepEqual(readFileSync(getStatePath(dataDir, key)), source);
  assert.equal(existsSync(log(dataDir)), false);
  assert.deepEqual(readdirSync(scratch), []);
});

test('探测：任务异常保留现场，临时根不存在时不执行探测也不抛出', t => {
  const { dataDir, appDataDir, scratch } = fixture(t);
  let path;
  const ctx = { dataDir, appDataDir };
  const empty = { result: null, events: [] };
  assert.deepEqual(runWithSilentProbeDataDir(ctx, cid, probe => {
    path = probe.dataDir;
    record(path);
    throw new Error('合成失败');
  }), empty);
  assert.ok(existsSync(log(path)));
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = join(scratch, 'missing');
  let called = false;
  assert.deepEqual(runWithSilentProbeDataDir(ctx, cid, () => { called = true; }), empty);
  assert.equal(called, false);
});

for (const kind of ['外来文件', '外来回执', '原地修改回执', '替换根', '替换状态目录', '同内容替换回执', '同内容替换锁', '硬链接', '子目录联接', '根联接']) {
  test(`探测：${kind}保留失证对象，不采信回执`, t => {
    const { root, probe } = fixture(t);
    const outside = join(root, 'outside');
    const saved = join(root, 'original');
    mkdirSync(outside);
    create(join(outside, 'keep'));
    let retained;
    const { output } = probe(path => {
      retained = log(path);
      if (kind === '外来回执') {
        writeFileSync(retained, '{"rule":"other"}\n', { flag: 'wx' });
        return;
      }
      record(path);
      if (kind === '外来文件') {
        retained = join(path, 'unknown');
        create(retained);
      } else if (kind === '原地修改回执') {
        appendFileSync(retained, '{"rule":"other"}\n');
      } else if (kind === '替换根' || kind === '替换状态目录') {
        retained = kind === '替换根' ? path : join(path, 'state');
        const id = inode(retained);
        renameSync(retained, saved);
        mkdirSync(retained);
        assert.notEqual(inode(retained), id);
      } else if (kind === '同内容替换回执' || kind === '同内容替换锁') {
        const swap = () => {
          const id = inode(retained);
          renameSync(retained, saved);
          copyFileSync(saved, retained);
          assert.notEqual(inode(retained), id);
        };
        if (kind === '同内容替换锁') {
          retained = join(path, 'sample.lock');
          withFileLockSync(retained, swap);
        } else swap();
      } else if (kind === '硬链接') {
        linkSync(retained, saved);
      } else if (kind === '子目录联接') {
        retained = join(path, 'junction');
        linkDir(outside, retained);
      } else {
        record(outside);
        retained = path;
        renameSync(path, saved);
        linkDir(outside, path);
      }
    });
    assert.deepEqual(output, { result: null, events: [] });
    assert.ok(lstatSync(retained));
    assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), '非任务文件');
    if (kind === '硬链接') assert.equal(inode(saved), inode(retained));
  });
}

test('原子暂存：描述符写入被占用时只清空本轮创建的空文件，不删同名替换文件', t => {
  const { root, dataDir } = fixture(t);
  const target = join(dataDir, 'published');
  for (const replace of [false, true]) {
    let staged;
    const busy = Object.assign(new Error('占用'), { code: 'EBUSY' });
    const spy = spyFsPaths([dataDir], { throwFor(fn, path) {
      if (fn !== 'writeFileSync' || !path.endsWith('.tmp') || staged) return null;
      staged = path;
      if (replace) {
        renameSync(path, join(root, 'original'));
        create(path);
      }
      return busy;
    } });
    try {
      assert.throws(() => atomicWriteFileSync(target, '未完成'), err => err === busy);
    } finally { spy.restore(); }
    assert.ok(staged);
    assert.equal(existsSync(target), false);
    if (replace) assert.equal(readFileSync(staged, 'utf8'), '非任务文件');
    else assert.equal(existsSync(staged), false);
  }
});

for (const kind of ['普通中止', '替换后中止', '替换后继续', '目录联接重定向']) {
  test(`原子暂存：${kind}不误删、不发布陌生文件`, t => {
    const { root, dataDir } = fixture(t);
    const stageDir = join(root, 'stage');
    const target = join(dataDir, 'published');
    const saved = join(root, 'saved');
    mkdirSync(stageDir);
    let file;
    assert.throws(() => atomicWriteFileSync(target, '任务内容', {
      stageDir,
      beforeReplace() {
        file = join(stageDir, readdirSync(stageDir)[0]);
        if (kind === '普通中止') throw new Error('取消');
        if (kind === '目录联接重定向') {
          renameSync(stageDir, saved);
          linkDir(dataDir, stageDir);
        } else renameSync(file, saved);
        create(file);
        if (kind === '替换后中止') throw new Error('取消');
      }
    }), kind.endsWith('中止') ? /取消/ : /临时文件已变化/);
    assert.equal(existsSync(target), false);
    if (kind === '普通中止') assert.equal(existsSync(file), false);
    else assert.equal(readFileSync(file, 'utf8'), '非任务文件');
  });
}
