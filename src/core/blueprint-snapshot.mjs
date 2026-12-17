/** 蓝图的审查和执行共用同一份只读证据。缺项、不稳定或超限时不签发部分摘要。 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { REPO_PROCESS_FILE_REL_PATHS } from './repo-tiangong.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

const RUNTIME = new Set(REPO_PROCESS_FILE_REL_PATHS.flatMap(name => [name, name + '.lock']));
const LOCK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|packages\.lock\.json|go\.sum|[^/]+\.lock)$/i;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_PATHS = 10000;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// 普通卫生审计允许回退到局部路径清单，验收不能。保留 NUL 边界和原始拼写，禁止使用外部索引和可写刷新。
function gitReader(root, deadline) {
  if (!lstatSync(root).isDirectory()) throw new Error();
  const marker = lstatSync(join(root, '.git'));
  if (!marker.isFile() && !marker.isDirectory()) throw new Error();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    // Git for Windows 也识别 /dev/null，但不接受 Node 的 Windows 设备路径。
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0'
  });
  const git = (...args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error();
    const result = spawnSync('git', ['--no-optional-locks', '-C', root, '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], {
      env, timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024
    });
    // 目录不可读等警告可能伴随零退出码，不能误认作干净工作树。
    if (result.error || result.status !== 0 || result.stderr.length) throw new Error();
    return strictUtf8.decode(result.stdout);
  };
  const top = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
  if (!isAbsolute(top) || relative(realpathSync.native(root), realpathSync.native(top))) throw new Error();
  // status 可能调用本地配置的 clean/process 过滤器；不调用工作区指定的外部程序。
  const keys = git('config', '--name-only', '--null', '--list');
  if (/(?:^|\0)filter\.[^\0]+\.(?:clean|process)\0/i.test(keys)) throw new Error();
  return (...args) => {
    const output = git(...args);
    if (!output) return [];
    if (!output.endsWith('\0')) throw new Error();
    return output.slice(0, -1).split('\0');
  };
}

function checkPath(name) {
  if (/[\\:\x00-\x1f\x7f]/.test(name) || name !== name.trim() ||
      name.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) throw new Error();
}

function manifest(git, { collectTracked = false, baseHead = '' } = {}) {
  const paths = new Set();
  const required = new Set();
  const changed = new Set();
  const tracked = collectTracked ? [] : null;
  const entries = [];
  // -v 的小写、S 分别表示假定未改、跳过工作树。稀疏检出、冲突、链接及子模块均不能证明完整性。
  for (const row of git('ls-files', '-v', '--stage', '-z')) {
    const tab = row.indexOf('\t');
    if (tab < 0 || !/^H 100(?:644|755) [0-9a-f]+ 0$/.test(row.slice(0, tab))) throw new Error();
    const name = row.slice(tab + 1);
    if (collectTracked && !RUNTIME.has(name)) tracked.push(name);
    if (LOCK.test(name) && !RUNTIME.has(name)) paths.add(name);
  }
  // 禁用重命名折叠，移动表现为独立的删除和新增。v2 的普通项含 HEAD 和索引的完整对象号及各层模式。
  const rows = git('status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--no-renames',
    '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none');
  let head;
  const entryByPath = new Map();
  for (const row of rows) {
    if (row.startsWith('# branch.oid ')) {
      head = row.slice('# branch.oid '.length);
      if (head !== '(initial)' && !OID.test(head)) throw new Error();
      continue;
    }
    if (row.startsWith('# branch.')) continue;
    if (row.startsWith('! ')) {
      const name = row.slice(2);
      if (LOCK.test(name) && !RUNTIME.has(name)) {
        paths.add(name);
        required.add(name);
      }
      continue;
    }
    let name;
    let deleted = false;
    if (row.startsWith('? ')) {
      name = row.slice(2);
    } else {
      const match = /^1 ([AMDT.]{2}) N\.\.\. (?:[0-7]{6} ){3}([0-9a-f]+) ([0-9a-f]+) (.+)$/s.exec(row);
      if (!match || !OID.test(match[2]) || !OID.test(match[3])) throw new Error();
      deleted = match[1].includes('D');
      name = match[4];
    }
    if (RUNTIME.has(name)) continue;
    if (!deleted) required.add(name);
    entries.push(row);
    entryByPath.set(name, row);
    paths.add(name);
    changed.add(name);
  }
  // 强制工程相对开工前的提交跟踪差异。纯暂存、提交或跨棒不改变已核实的内容；
  // 索引与工作树同时变化时仍保留两层差异，不能用磁盘内容掩盖将提交的另一个版本。
  if (baseHead && baseHead !== '(initial)') {
    if (!OID.test(baseHead) || !head) throw new Error();
    if (head !== baseHead) {
      git('merge-base', '--is-ancestor', baseHead, head);
      for (const name of git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseHead, head, '--')) {
        if (!RUNTIME.has(name)) { changed.add(name); paths.add(name); }
      }
    }
    entries.length = 0;
    for (const name of [...changed].sort()) {
      const row = entryByPath.get(name);
      const item = row && /^1 [AMD][AMD] /.test(row) ? row : name;
      entryByPath.set(name, item);
      entries.push(item);
    }
  }
  if (!head || paths.size > MAX_PATHS) throw new Error();
  for (const path of paths) checkPath(path);
  return {
    head,
    entries,
    entryByPath,
    tracked: tracked ? tracked.sort() : [],
    paths: [...paths].sort().map(name => [name, required.has(name) || !changed.has(name)]),
    files: [...changed].sort()
  };
}

function stamp(stat) {
  return stat && [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// 时间戳只用于发现并发写入，不进入可复用摘要；同一内容重写不凭空制造新版本。
function hashFile(path, before, buffer, deadline) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = () => {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new Error();
    };
    check();
    const hash = createHash('sha256');
    let remaining = Number(before.size);
    let lines = 0, end = 0;
    while (remaining > 0) {
      if (Date.now() > deadline) throw new Error();
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error();
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      end = chunk.at(-1);
      for (let pos = chunk.indexOf(10); pos >= 0 && lines <= 500; pos = chunk.indexOf(10, pos + 1)) lines++;
      remaining -= count;
    }
    check();
    return { content: hash.digest('hex'), lines: lines + Number(before.size > 0 && end !== 10) };
  } finally {
    closeSync(fd);
  }
}

const WILDCARD_ALL_SCOPES = new Set(['.', '*', '**', './', './*']);

function hasWildcardAllScope(list) {
  if (!Array.isArray(list)) return false;
  return list.some((raw) => {
    const clean = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
    return !clean || WILDCARD_ALL_SCOPES.has(clean);
  });
}

function buildScopedManifestSlice(m, match, allMatchers) {
  const relevantChanged = [];
  const relevantEntries = [];
  const lockPaths = [];
  const lockEntries = [];
  const unrelatedChanged = [];

  for (const name of m.files) {
    if (match(name, allMatchers)) {
      relevantChanged.push(name);
      const entry = m.entryByPath.get(name);
      if (entry) relevantEntries.push(entry);
    } else {
      unrelatedChanged.push(name);
    }
  }
  const relevantTracked = m.tracked.filter((name) => match(name, allMatchers));
  for (const [name, required] of m.paths) {
    if (LOCK.test(name) && !RUNTIME.has(name)) {
      lockPaths.push([name, required]);
      const entry = m.entryByPath.get(name);
      if (entry) lockEntries.push(entry);
    }
  }
  const requiredMap = new Map(m.paths);
  const pathSet = new Set([...relevantChanged, ...relevantTracked, ...lockPaths.map(([n]) => n)]);
  const paths = [...pathSet].sort().map((name) => {
    const isChanged = m.entryByPath.has(name);
    const req = requiredMap.has(name) ? requiredMap.get(name) : !isChanged;
    return [name, req];
  });
  return {
    head: m.head,
    relevantChanged: relevantChanged.sort(),
    relevantTracked: relevantTracked.sort(),
    relevantEntries: relevantEntries.sort(),
    lockEntries: lockEntries.sort(),
    unrelatedChanged: unrelatedChanged.sort(),
    paths
  };
}

/**
 * 切片层局部快照：仅覆盖该切片的 writeScopes、只读 inputs、关联契约文件、依赖锁、HEAD 与验收定义；
 * 同仓无关切片的并发写入不会导致本切片摘要假失效；范围不可枚举或通配全仓时保守退回全仓快照。
 */
export function captureScopedBlueprintSnapshot(workspaceRoot, {
  scopes = [],
  inputs = [],
  contractFiles = [],
  environment = '',
  commands = [],
  approvalHash = '',
  coverageRequirements = [],
  baseHead = '',
  match
} = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot) ||
        typeof environment !== 'string' || !Array.isArray(commands) || commands.some(cmd => typeof cmd !== 'string') ||
        typeof approvalHash !== 'string' || !Array.isArray(coverageRequirements)) {
      return { ok: false, reason: '工作区、切片范围或验证命令格式不明确' };
    }
    const cleanScopes = Array.isArray(scopes) ? scopes.map(s => String(s || '').trim()).filter(Boolean) : [];
    const cleanInputs = Array.isArray(inputs) ? inputs.map(s => String(s || '').trim()).filter(Boolean) : [];
    const cleanContracts = Array.isArray(contractFiles) ? contractFiles.map(s => String(s || '').trim()).filter(Boolean) : [];
    const allMatchers = [...new Set([...cleanScopes, ...cleanInputs, ...cleanContracts])];

    const mustFallbackFull = typeof match !== 'function' ||
      allMatchers.length === 0 ||
      hasWildcardAllScope(allMatchers);
    if (mustFallbackFull) {
      const full = captureBlueprintSnapshot(workspaceRoot, {
        environment: createHash('sha256').update(JSON.stringify([environment, approvalHash, coverageRequirements])).digest('hex'),
        commands, baseHead
      });
      if (!full.ok) return full;
      return {
        ...full,
        scopedDigest: full.digest,
        scopedFiles: full.files,
        inputVersions: {},
        unrelatedChangedFiles: [],
        isFullFallback: true
      };
    }

    const root = resolve(workspaceRoot);
    const deadline = Date.now() + 5000;
    const git = gitReader(root, deadline);
    const rawFirst = manifest(git, { collectTracked: true, baseHead });
    const first = buildScopedManifestSlice(rawFirst, match, allMatchers);
    if (first.paths.length > MAX_PATHS) throw new Error();
    for (const [name] of first.paths) checkPath(name);

    const hash = createHash('sha256');
    hash.update(JSON.stringify([
      baseHead || first.head,
      first.relevantEntries,
      first.lockEntries,
      approvalHash,
      cleanScopes,
      cleanInputs,
      cleanContracts,
      environment,
      commands,
      coverageRequirements
    ]));

    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    const stamps = new Map();
    const revisions = new Map();
    const lineCounts = new Map();

    for (const [name, required] of first.paths) {
      const filePath = join(root, name);
      const before = assertManagedFile(root, filePath, { bigint: true });
      if (required && !before) throw new Error();
      stamps.set(filePath, stamp(before));
      bytes += Number(before?.size || 0);
      if (bytes > MAX_BYTES || Date.now() > deadline) throw new Error();
      const info = before ? hashFile(filePath, before, buffer, deadline) : null;
      const content = info?.content ?? null;
      lineCounts.set(name, info?.lines || 0);
      const record = JSON.stringify([name, Number(before?.mode || 0), content]);
      hash.update(record);
      revisions.set(name, createHash('sha256').update(record).digest('hex'));
    }

    const rawSecond = manifest(git, { collectTracked: true, baseHead });
    const second = buildScopedManifestSlice(rawSecond, match, allMatchers);
    if (JSON.stringify([second.head, second.relevantEntries, second.lockEntries, second.relevantTracked]) !==
        JSON.stringify([first.head, first.relevantEntries, first.lockEntries, first.relevantTracked])) {
      throw new Error();
    }
    for (const [filePath, expected] of stamps) {
      if (Date.now() > deadline || stamp(assertManagedFile(root, filePath, { bigint: true })) !== expected) {
        throw new Error();
      }
    }

    if (first.head !== '(initial)') {
      for (const row of git('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', baseHead || 'HEAD', '--')) {
        const [added, removed, file] = row.split('\t');
        if (lineCounts.has(file)) lineCounts.set(file, added === '-' ? 501 : Math.max(0, Number(added) - Number(removed)));
      }
    }

    const writeMatchers = [...new Set([...cleanScopes, ...cleanContracts])];
    const inputMatchers = [...new Set([...cleanInputs, ...cleanContracts])];
    const scopedFiles = first.relevantChanged.filter((name) => writeMatchers.length === 0 || match(name, writeMatchers));
    const inputVersions = new Map();
    const dependencies = [];
    const reviewVersions = new Map();
    for (const [name, rev] of revisions.entries()) {
      const input = inputMatchers.length > 0 && match(name, inputMatchers);
      if (input) inputVersions.set(name, rev);
      if (input || LOCK.test(name)) dependencies.push(name);
      // 读回磁盘文件无法证明暂存区的另一版。逐文件比较须包含与局部摘要相同的 Git 层次。
      const entry = rawFirst.entryByPath.get(name);
      reviewVersions.set(name, entry ? createHash('sha256').update(JSON.stringify([rev, entry])).digest('hex') : rev);
    }
    const scopedDigest = hash.digest('hex');
    const targets = new Set(scopedFiles);
    return {
      ok: true, head: first.head,
      digest: scopedDigest,
      scopedDigest,
      files: first.relevantChanged,
      scopedFiles,
      versions: Object.fromEntries(revisions.entries()),
      inputVersions: Object.fromEntries(inputVersions),
      review: {
        dependencies,
        context: createHash('sha256').update(JSON.stringify([
          baseHead || first.head, environment, commands, approvalHash, coverageRequirements,
          cleanScopes, cleanInputs, cleanContracts, dependencies.map(name => reviewVersions.get(name)),
          [...reviewVersions].filter(([name]) => !targets.has(name))
        ])).digest('hex'),
        versions: Object.fromEntries(scopedFiles.map(name => [name, reviewVersions.get(name)])),
        complete: !first.relevantEntries.some(entry => /^1 [AMD][AMD] /.test(entry)) &&
          inputMatchers.every(scope => dependencies.some(name => match(name, [scope])))
      },
      unrelatedChangedFiles: first.unrelatedChanged,
      lineCounts: Object.fromEntries(lineCounts.entries()),
      isFullFallback: false
    };
  } catch {
    return { ok: false, reason: '无法取得稳定、完整的切片局部快照证据，请重新核验' };
  }
}

export function captureBlueprintSnapshot(workspaceRoot, { environment = '', commands = [], baseHead = '' } = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot) ||
        typeof environment !== 'string' || !Array.isArray(commands) || commands.some(cmd => typeof cmd !== 'string')) {
      return { ok: false, reason: '工作区、验证环境或命令格式不明确' };
    }
    const root = resolve(workspaceRoot);
    const deadline = Date.now() + 5000;
    const git = gitReader(root, deadline);
    const first = manifest(git, { baseHead });
    const hash = createHash('sha256');
    hash.update(JSON.stringify([baseHead || first.head, first.entries, environment, commands]));
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    const stamps = new Map();
    const revisions = [];
    const lineCounts = new Map();
    for (const [name, required] of first.paths) {
      const path = join(root, name);
      const before = assertManagedFile(root, path, { bigint: true });
      if (required && !before) throw new Error();
      stamps.set(path, stamp(before));
      bytes += Number(before?.size || 0);
      if (bytes > MAX_BYTES || Date.now() > deadline) throw new Error();
      // 删除也要明确编码；暂存删除后同名重建时，索引删除和磁盘内容均不可丢。
      const info = before ? hashFile(path, before, buffer, deadline) : null;
      const content = info?.content ?? null;
      lineCounts.set(name, info?.lines || 0);
      const record = JSON.stringify([name, Number(before?.mode || 0), content]);
      hash.update(record);
      revisions.push(createHash('sha256').update(record).digest('hex'));
    }
    const second = manifest(git, { baseHead });
    if (JSON.stringify([second.head, second.entries, second.paths, second.files]) !==
        JSON.stringify([first.head, first.entries, first.paths, first.files])) throw new Error();
    for (const [path, expected] of stamps) {
      if (Date.now() > deadline || stamp(assertManagedFile(root, path, { bigint: true })) !== expected) throw new Error();
    }
    // 有基线时按 Git 增量计数；新文件、二进制和初始仓库采用保守上界，不放过应终审的大波次。
    if (first.head !== '(initial)') {
      for (const row of git('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', baseHead || 'HEAD', '--')) {
        const [added, removed, file] = row.split('\t');
        if (lineCounts.has(file)) lineCounts.set(file, added === '-' ? 501 : Math.max(0, Number(added) - Number(removed)));
      }
    }
    const versions = Object.fromEntries(first.paths.map(([name], i) => [name, revisions[i]]));
    return { ok: true, head: first.head, digest: hash.digest('hex'), files: first.files, versions, lineCounts: Object.fromEntries(lineCounts) };
  } catch {
    // 不回传异常正文：Git、系统错误和路径都可能夹带敏感输入。
    return { ok: false, reason: '无法取得完整、稳定的 Git 工作树证据，请重新核验' };
  }
}
