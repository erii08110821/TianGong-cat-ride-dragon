import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexExecAdapter, rollbackRun, runDoctor, setWorkspaceTrust } from '../../packages/cat-ride-dragon/src/index.mjs';
import { isValidUuid } from '../../packages/cat-ride-dragon/src/path-utils.mjs';
import { getLockPath } from '../../packages/cat-ride-dragon/src/lock.mjs';
import { getRunDir } from '../../packages/cat-ride-dragon/src/store.mjs';
import { createDragonBridgeDeps } from '../../src/modules/cat-ride-dragon/bridge.mjs';
import { cloneDefaults, saveSettings } from '../../src/core/settings.mjs';
import { git, sha256 } from './m2-replay.mjs';

// Do not infer ownership from a cached state, resume parameter, or a list of
// user sessions. Observe only the JSONL stream of this invocation.
export function threadLedger(remove) {
  const threads = new Map();
  const outcomes = [];
  let unknown = false;
  function started(id, ephemeral, resumed) {
    if (!isValidUuid(id) || (resumed && !threads.has(id))) { unknown = true; return false; }
    if (!threads.has(id)) threads.set(id, ephemeral ? 'ephemeral' : 'pending');
    return true;
  }
  async function close(id, automatic = true) {
    if (threads.get(id) !== 'pending') return { ok: false };
    let result;
    try { result = await remove(id); } catch { result = { ok: false, exitCode: null }; }
    outcomes.push({ automatic, exitCode: result.exitCode });
    if (result.ok && result.exitCode === 0) threads.set(id, automatic ? 'automatic' : 'explicit');
    return result;
  }
  async function finish() {
    for (const [id, status] of threads) if (status === 'pending') await close(id, false);
    const count = status => [...threads.values()].filter(s => s === status).length;
    return { started: threads.size, ephemeral: count('ephemeral'), automatic: count('automatic'),
      explicit: count('explicit'), pending: count('pending'), unknown, outcomes };
  }
  return { started, close, finish, ids: () => [...threads.keys()] };
}

export function clean(c) {
  return c?.removed === true && c.locks === 0 && c.worktrees === 0 && c.children === 0 &&
    c.pending === 0 && c.unknown === false && c.started > 0 &&
    c.started === c.ephemeral + c.automatic + c.explicit;
}

// Compact receipts are enough for these tiny fixtures. Never export paths,
// model messages, arguments, or thread identifiers with the report.
export function diffEvidence(result) {
  const r = result.receipt || result;
  const files = r.changedFiles?.length;
  const number = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const d = r.diffStat;
  const diff = d && { files: number(d.filesChanged), added: number(d.added), deleted: number(d.deleted),
    modified: number(d.modified), insertions: number(d.insertions), deletions: number(d.deletions) };
  const violations = r.scopeViolations?.map(({path, reason}) => {
    const root = String(path).split(/[\\/]/)[0];
    const group = ['*', 'src', 'verify.mjs', 'outside.txt', '.gitignore', '.git', '.codex', '.agents',
      '.gemini', '.tiangong'].includes(root) ? root : 'other';
    return { group, pathSha256: sha256(String(path)),
      reason: /^(?:protected_or_sensitive_modified|outside_write_scopes|max_diff_(?:files|lines)_exceeded|after_scan_failed|worktree_unexpected_changes|patch_only_modified_workspace|invalid_patch_path)$/.test(reason) ? reason : 'other' };
  });
  return { files, diff, violations, truncated: r.truncated, discrepancy: r.commandReceiptDiscrepancy };
}

function observe(evidence, base, env, signal, spawnFn) {
  const active = new Set();
  const owned = threadLedger(id => adapter.deleteThread(id, { codexPath: 'codex', env }));
  // The project never opens the real user config. The CLI inherits its native
  // home for login. Test policy supplies the restricted Windows sandbox.
  const policy = () => ({ windowsSandbox: process.platform === 'win32' ? 'unelevated' : '' });
  const adapter = new CodexExecAdapter({
    readCodexUserWhitelistFn: policy,
    ...(spawnFn === spawn ? {} : { resolveCodexBinaryFn: () => ({ ok: true, command: 'fixture', prefixArgs: [] }) }),
    spawnFn(bin, args, opts) {
      const child = spawnFn(bin, args, { ...opts, cwd: opts.cwd || base });
      active.add(child);
      child.once('close', () => active.delete(child));
      if (args.includes('exec') && args.includes('--json')) {
        const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
        input.on('line', line => {
          let evt;
          try { evt = JSON.parse(line); } catch { return; }
          if (evt.type !== 'thread.started') return;
          if (owned.started(evt.thread_id, args.includes('--ephemeral'), args.includes('resume'))) {
            try { writeFileSync(join(base, 'local-threads.json'), JSON.stringify(owned.ids()), { mode: 0o600 }); }
            catch { evidence.failure = 'local-ledger'; }
          }
        });
      }
      return child;
    },
  });
  const invoke = mode => async opts => {
    signal.throwIfAborted();
    if (mode === 'resume' && !owned.ids().includes(opts.threadId)) throw Error('Unowned thread');
    const result = await adapter[mode]({ ...opts, signal });
    const events = result.parsedEvents;
    const failure = [ ['network', /connect|timed out|network|stream disconnected/i],
      ['sandbox', /sandbox|permission denied/i], ['model', /model .*not (available|supported)/i],
      ['quota', /quota|usage limit/i], ['login', /not logged in|unauthori[sz]ed/i] ]
      .find(([, pattern]) => pattern.test(events.turnError || result.stderrTail || ''))?.[0];
    evidence.turns.push({ mode, exitCode: result.exitCode, completed: events.turnCompleted && !events.turnFailed,
      failure: result.ok ? undefined : (failure || 'execution'),
      owned: Boolean(events.threadId && owned.ids().includes(events.threadId)),
      timedOut: result.timedOut, cancelled: result.cancelled, errors: events.errors.length,
      commands: events.commandExecutions.map(c => ({ sha256: sha256(c.command), exitCode: c.exitCode })) });
    return result;
  };
  return { active, owned, overrides: { env, gitBin: 'git', readCodexUserWhitelist: policy,
    adapter: { doctor: opts => adapter.doctor(opts), exec: invoke('exec'), resume: invoke('resume'),
      deleteThread: id => owned.close(id) } } };
}

// Use a detached Git checkout for the five legacy scenarios. Windows sandbox
// ACL changes to shared Git metadata must not be confused with file edits.
// Only the temporary seed created here is eligible for this integrity check.
function seedGuard(seed, ws) {
  const marker = join(ws, '.git');
  const pointer = readFileSync(marker, 'utf8');
  const admin = git(ws, 'rev-parse', '--absolute-git-dir');
  const snapshot = () => {
    const config = join(seed, '.git', 'config');
    const st = lstatSync(config, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) throw Error('fixture-config');
    // Git returns only a blob id for the locally generated fixture config.
    // Never inspect the user's Git or Codex configuration.
    return sha256(JSON.stringify([
      String(st.ino), String(st.mtimeNs), git(seed, 'hash-object', '--no-filters', '.git/config'),
      sha256(readFileSync(join(seed, '.git', 'index'))),
      git(seed, 'worktree', 'list', '--porcelain'),
      git(seed, '--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=normal'),
    ]));
  };
  const baseline = snapshot();
  const registered = () => lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === pointer &&
    git(ws, 'rev-parse', '--absolute-git-dir') === admin;
  return { registered, unchanged: () => registered() && snapshot() === baseline,
    lock: join(admin, 'index.lock') };
}

export async function runSample(id, scenario, { signal, model, spawnFn = spawn }) {
  if (spawnFn === spawn && (globalThis.__tiangongTestHomeIsolated || process.env.CI)) throw Error('isolated test process');
  const evidence = { assertions: [], operations: [], turns: [], checks: [], status: 'failed' };
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), 'tg-g7 中文 '));
  const ws = join(base, '源 仓'), dataDir = join(base, 'data'), appDataDir = join(base, 'host');
  const linked = /^R6-[1-5]$/.test(id);
  const seed = linked ? join(base, '临时原仓') : ws;
  const isolate = { PLUGIN_DATA: dataDir, TIANGONG_HOME: join(base, 'home'), TIANGONG_HOME_PER_DATA_DIR: '1',
    ANTIGRAVITY_APP_DATA_DIR: appDataDir, ANTIGRAVITY_CDP_PORT_FILE: join(base, 'absent.port'),
    CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_PROJECT_ID: '' };
  const prior = Object.fromEntries(Object.keys(isolate).map(k => [k, process.env[k]]));
  Object.assign(process.env, isolate);
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'CODEX_HOME', 'LANG', 'TERM']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const { active, owned, overrides } = observe(evidence, base, env, signal, spawnFn);
  const run = { dataDir, runId: 'sample-' + id.toLowerCase() };
  const contract = { workspace: ws, conversationId: 'conv-' + run.runId, runId: run.runId, timeoutSec: 240 };
  const settings = cloneDefaults();
  settings.modules.quotaGuard.enabled = false;
  settings.modules.quotaGuard.quota.enabled = false;
  Object.assign(settings.modules.catRideDragon, { enabled: true, stopGuardEnabled: true, timeoutSec: 240,
    syncBlueprint: id === 'T3', defaultModel: model, autoDeleteThreadOnClose: id !== 'R6-3' });
  const deps = createDragonBridgeDeps({ dataDir, appDataDir, conversationId: contract.conversationId,
    hostConversationId: contract.conversationId, quotaSamplesPath: join(dataDir, 'quota.json'), overrides });
  let before, guard, tree, lock, owner, stage = 'isolation';
  function check(name, ok) {
    stage = name;
    evidence.assertions.push({ id: name, status: ok ? 'passed' : 'failed' });
    if (!ok) throw Error(name);
    signal.throwIfAborted();
  }
  const write = (file, body, root = ws) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  };
  const registrations = () => git(seed, 'worktree', 'list', '--porcelain');
  const f = {
    dataDir, appDataDir, ws, settings, run, contract, deps, overrides, evidence, check, write,
    read: file => readFileSync(join(ws, file), 'utf8'), treeRead: file => readFileSync(join(tree, file), 'utf8'),
    init(files) {
      for (const [file, body] of Object.entries(files)) write(file, body, seed);
      git(seed, 'add', '--', ...Object.keys(files));
      git(seed, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'sample');
      before = registrations();
      if (linked) {
        git(seed, 'worktree', 'add', '-q', '--detach', ws, 'HEAD');
        guard = seedGuard(seed, ws);
        check('detached-fixture', !git(ws, 'branch', '--show-current') &&
          git(ws, 'rev-parse', 'HEAD') === git(seed, 'rev-parse', 'HEAD') && guard.unchanged());
      }
      const trust = setWorkspaceTrust({ dataDir, workspace: ws }, deps);
      check('trusted-only-fixture', trust.ok && trust.trusted);
      tree = f.tree = join(dataDir, 'dragon-worktrees', trust.wsHash, run.runId);
      lock = getLockPath(dataDir, trust.wsHash);
      owner = join(dataDir, 'dragon-runs', trust.wsHash, 'worktree-owner.json');
      f.runDir = getRunDir(dataDir, trust.wsHash, run.runId);
    },
    async step(operation, promise) {
      stage = operation;
      const result = await promise;
      const record = { operation, exitCode: result.exitCode, state: result.state,
        verify: result.verifyReceipts?.map(r => r.exitCode), ...diffEvidence(result) };
      if (/^[a-z_]{1,64}$/i.test(result.reason || '')) record.reason = result.reason;
      evidence.operations.push(record);
      if (guard) check('seed-unchanged', guard.unchanged());
      signal.throwIfAborted();
      return result;
    },
    verify(expected) {
      const result = spawnSync(process.execPath, ['verify.mjs'], { cwd: ws, windowsHide: true, timeout: 15000,
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } });
      evidence.checks.push({ expected, exitCode: result.status });
      check('independent-verification', !result.error && result.status === expected);
    },
  };
  try {
    for (const dir of [ws, dataDir, appDataDir]) mkdirSync(dir);
    if (linked) mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'config', '--local', 'core.autocrlf', 'false');
    saveSettings(settings, { dataDir });
    const doc = await runDoctor({ dataDir, workspace: ws }, deps);
    evidence.version = doc.codex?.version?.match(/^codex-cli [0-9.a-z-]+$/i)?.[0];
    check('cli-login', doc.ok && doc.git.ok && doc.loggedIn && evidence.version);
    check('isolated-before-trust', doc.trusted === false && !existsSync(isolate.ANTIGRAVITY_CDP_PORT_FILE) &&
      !existsSync(join(ws, '.tiangong')) && !existsSync(join(base, 'local-threads.json')));
    await scenario(f);
    check('owned-turns', evidence.turns.length > 0 && evidence.turns.every(t =>
      t.owned && t.completed && !t.cancelled && !t.timedOut && t.exitCode === 0));
  } catch {
    evidence.failure = signal.aborted ? 'interrupted' : stage;
  } finally {
    const c = evidence.cleanup = { removed: false };
    try {
      if (evidence.failure && tree && existsSync(tree) && !active.size) {
        const rollback = await rollbackRun(run, deps);
        c.recovery = rollback.exitCode;
      }
    } catch { c.recovery = 'failed'; }
    try {
      Object.assign(c, await owned.finish());
      c.children = active.size;
      c.locks = [lock, owner, guard?.lock, join(seed, '.git/index.lock')].filter(path => path && existsSync(path)).length;
      if (guard && !c.children && !c.locks && guard.registered()) {
        c.seedUnchanged = guard.unchanged();
        git(seed, 'worktree', 'remove', '--force', '--', ws);
        c.detachedRemoved = !existsSync(ws);
      }
      c.worktrees = (before && registrations() !== before) || (tree && existsSync(tree)) ? 1 : 0;
      if (!c.children && !c.pending && !c.unknown && !c.locks && !c.worktrees) {
        rmSync(base, { recursive: true, force: true, maxRetries: 4 });
        c.removed = !existsSync(base);
      }
    } catch { c.removed = false; }
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!c.removed) console.error('Local cleanup required in ' + base);
    if (linked && (!c.detachedRemoved || !c.seedUnchanged)) evidence.failure ||= 'detached-fixture';
    if (!clean(c)) evidence.failure ||= 'cleanup-unconfirmed';
    if (!evidence.failure) evidence.status = 'passed';
  }
  return evidence;
}
