import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { REPO_PROCESS_FILE_REL_PATHS, REPO_REL } from '../src/core/repo-tiangong.mjs';
import { captureBlueprintSnapshot } from '../src/core/blueprint-snapshot.mjs';

// 所有索引、对象和 HEAD 都只写入一次性的合成仓库，不继承宿主的 Git 目录或索引。
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'tg-snapshot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, '工作树');
  fs.mkdirSync(root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = join(dir, 'empty.gitconfig');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  }).trim();
  git('init', '-q');
  const put = (file, bytes) => {
    const path = join(root, file);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, bytes);
  };
  const stage = (...files) => git('update-index', '--add', '--remove', '--', ...files);
  const head = (message = 'base') => git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', message));
  const snap = options => {
    const result = captureBlueprintSnapshot(root, options);
    assert.equal(result.ok, true, result.reason);
    return result;
  };
  return { dir, root, git, put, stage, head, snap };
}

function unverified(result) {
  assert.equal(result.ok, false);
  assert.ok(result.reason);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
}

test('无提交的空仓可验，同一文件清单、不同 HEAD 不可复用', t => {
  const { snap, head } = fixture(t);
  const empty = snap();
  assert.deepEqual(empty.files, []);
  assert.deepEqual(snap(), empty);
  head();
  const base = snap();
  assert.notEqual(base.digest, empty.digest);
  head('next');
  assert.notEqual(snap().digest, base.digest);
  assert.match(base.digest, /^[0-9a-f]{64}$/);
});

test('暂存和工作树各自失效，含磁盘回到 HEAD、相同长度二进制和暂存删除后重建', t => {
  const { root, put, stage, head, snap } = fixture(t);
  const file = 'src/共享 契约[1].bin';
  const save = n => put(file, Buffer.from([0xff, 0, n]));
  save(0);
  stage(file);
  head();
  const revisions = [snap()];
  for (const n of [1, 2]) {
    save(n);
    stage(file);
    save(0);
    revisions.push(snap());
  }
  save(3);
  revisions.push(snap());
  save(4);
  revisions.push(snap());
  fs.unlinkSync(join(root, file));
  stage(file);
  revisions.push(snap());
  save(4);
  revisions.push(snap());
  assert.deepEqual(revisions[0].files, []);
  for (const snapshot of revisions.slice(1)) assert.deepEqual(snapshot.files, [file]);
  assert.equal(new Set(revisions.map(item => item.digest)).size, revisions.length);
  assert.deepEqual(snap(), revisions.at(-1));
});

test('移动核对新旧两端，删除与未跟踪目录逐文件列出，不用行分割或路径通配', t => {
  const { root, put, stage, head, snap } = fixture(t);
  const from = 'src/a.txt', to = 'lib/b.txt', removed = 'src/c.txt';
  const other = 'extra/--help [a] # 中文.txt';
  put(from, 'move');
  put(removed, 'remove');
  stage(from, removed);
  head();
  fs.mkdirSync(join(root, 'lib'));
  fs.renameSync(join(root, from), join(root, to));
  stage(from, to);
  fs.unlinkSync(join(root, removed));
  put(other, 'abc');
  const result = snap();
  assert.deepEqual(result.files, [from, to, removed, other].sort());
  put(other, 'def');
  assert.notEqual(snap().digest, result.digest);
});

test('仅跳过确切的计划状态和运行锁；策略、同名前缀、其他目录里的执行板仍算变更', t => {
  const { put, stage, snap } = fixture(t);
  const base = snap();
  for (const file of REPO_PROCESS_FILE_REL_PATHS) put(file, 'state');
  stage(...REPO_PROCESS_FILE_REL_PATHS);
  put(REPO_REL.blueprint, 'updated');
  put(REPO_REL.blueprint + '.lock', 'busy');
  assert.deepEqual(snap(), base);
  const files = [REPO_REL.policy, REPO_REL.board + '.js', 'src/' + REPO_REL.board];
  for (const file of files) put(file, 'input');
  assert.deepEqual(snap().files, files.sort());
});

test('依赖锁、环境与覆盖命令分别失效，未改动的锁和被忽略的锁不冒充作者改动', t => {
  const { put, stage, head, snap } = fixture(t);
  put('.gitignore', 'package-lock.json\n');
  put('src/yarn.lock', 'stable');
  stage('.gitignore', 'src/yarn.lock');
  head();
  const options = { environment: 'env-one', commands: ['cmd-one', 'cmd-two'] };
  const base = snap(options);
  assert.deepEqual(base.files, []);
  assert.deepEqual(snap(options), base);
  const a = snap({ ...options, environment: 'env-two' });
  const b = snap({ ...options, commands: ['cmd-one,cmd-two'] });
  put('package-lock.json', 'private-input');
  const c = snap(options);
  assert.deepEqual(c.files, []);
  put('package-lock.json', 'private-other');
  const d = snap(options);
  put('src/yarn.lock', 'changed');
  const e = snap(options);
  assert.deepEqual(e.files, ['src/yarn.lock']);
  assert.equal(new Set([base, a, b, c, d, e].map(item => item.digest)).size, 6);
  assert.doesNotMatch(JSON.stringify(c), /private-input|env-one|cmd-one/);
});

test('未绑定仓库、子目录、隐藏索引变更均不产生可复用证据', t => {
  const { dir, root, put, stage, head, git } = fixture(t);
  put('src/file', 'base');
  stage('src/file');
  head();
  for (const target of ['', dir, join(root, 'src')]) unverified(captureBlueprintSnapshot(target));
  git('update-index', '--assume-unchanged', '--', 'src/file');
  put('src/file', 'new');
  unverified(captureBlueprintSnapshot(root));
});

test('目录联接、硬链接及链接工作区一律不读作普通源码', t => {
  const { root, dir, put } = fixture(t);
  const alias = join(dir, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  unverified(captureBlueprintSnapshot(alias));
  put('source', 'x');
  fs.linkSync(join(root, 'source'), join(dir, 'link'));
  unverified(captureBlueprintSnapshot(root));
  fs.unlinkSync(join(dir, 'link'));
  const outside = join(dir, 'outside');
  fs.mkdirSync(outside);
  // Git for Windows 只报告联接内的文件，不报告空目录本身。
  fs.writeFileSync(join(outside, 'external.txt'), 'external');
  fs.symlinkSync(outside, join(root, 'alias'), 'junction');
  unverified(captureBlueprintSnapshot(root));
});

test('Git 清单截断、非法字节、路径歧义和读取失败不返回残缺摘要', t => {
  const { root, put } = fixture(t);
  put('source', 'abcd');
  const spawn = childProcess.spawnSync;
  const read = fs.readSync;
  let suffix;
  try {
    childProcess.spawnSync = (file, args, options) => {
      const result = spawn(file, args, options);
      if (args.includes('status') && suffix) result.stdout = Buffer.concat([result.stdout, suffix]);
      return result;
    };
    syncBuiltinESMExports();
    for (suffix of [Buffer.from('? cut'), Buffer.from([63, 32, 255, 0]), Buffer.from('? ../source\0'),
      Buffer.from('? sub\\source\0'), Buffer.from('? sub\nsource\0'), Buffer.from('? disappeared\0')]) {
      unverified(captureBlueprintSnapshot(root));
    }
    suffix = null;
    fs.readSync = () => 0;
    syncBuiltinESMExports();
    unverified(captureBlueprintSnapshot(root));
  } finally {
    childProcess.spawnSync = spawn;
    fs.readSync = read;
    syncBuiltinESMExports();
  }
});

test('采集中原位覆写或新增文件，即使状态码不变也不能签发混合版本', t => {
  const { root, put } = fixture(t);
  const read = fs.readSync;
  for (const target of ['a', 'new']) {
    put('a', 'abc');
    let changed = false;
    try {
      fs.readSync = (...args) => {
        const count = read(...args);
        if (!changed && count) {
          changed = true;
          put(target, 'def');
        }
        return count;
      };
      syncBuiltinESMExports();
      const result = captureBlueprintSnapshot(root);
      assert.ok(changed);
      unverified(result);
    } finally {
      fs.readSync = read;
      syncBuiltinESMExports();
    }
  }
});
