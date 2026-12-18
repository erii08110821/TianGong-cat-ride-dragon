import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_DENY_READ_GLOBS,
  CodexExecAdapter,
  EXIT_CODES,
  PENDING_GATE_STATES,
  PROTECTED_WRITE_GLOBS,
  RUN_STATES,
  applyPatchRun,
  applyUnifiedDiff,
  approveRun,
  auditRun,
  buildChildEnv,
  buildCodexExecArgs,
  cancelRun,
  clampContractToPolicy,
  createDefaultDeps,
  dispatchRun,
  escalateRun,
  extractUnifiedDiff,
  getRunStatus,
  isDeniedReadPath,
  isProtectedWritePath,
  isWorkspaceTrusted,
  listPendingRuns,
  listRecentRuns,
  matchGlob,
  parseCmdShim,
  parseCodexJsonl,
  parseLoginStatusOutput,
  readCodexUserWhitelist,
  resolveCodexBinary,
  resolveGitBinary,
  resolveModelSettings,
  resumeRun,
  rollbackRun,
  runDoctor,
  setWorkspaceTrust,
  validatePatchPaths,
  validateTaskContract,
} from '../packages/cat-ride-dragon/src/index.mjs';
import { acquireLock, getLockPath, readLock } from '../packages/cat-ride-dragon/src/lock.mjs';
import { captureBaseline, diffBaselineAndAfter, rollbackRound, scanWorkspaceAfter } from '../packages/cat-ride-dragon/src/snapshot.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const CORE_ROOT = join(REPO_ROOT, 'packages', 'cat-ride-dragon');
const GIT_BIN = resolveGitBinary().command || 'git';

function createTempDir(prefix = 'crd-core-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runGit(cwd, args) {
  return execFileSync(GIT_BIN, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'test-user']);
  runGit(dir, ['config', 'user.email', 'test@example.invalid']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-m', 'init']);
}

/**
 * Creates a pure-Node fake `codex` script driven by a JSON behavior spec file.
 * Logs every invocation (argv, cwd, env subset, stdin prompt) to `invocations.jsonl`.
 */
function createFakeCodex(baseDir) {
  const scriptPath = join(baseDir, 'fake-codex.mjs');
  const specPath = join(baseDir, 'fake-codex-spec.json');
  const logPath = join(baseDir, 'fake-codex-invocations.jsonl');

  const source = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const specPath = ${JSON.stringify(specPath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);

function readSpec() {
  if (!existsSync(specPath)) return {};
  return JSON.parse(readFileSync(specPath, 'utf8'));
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function findArgValue(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : '';
}

const spec = readSpec();

if (args.includes('--version')) {
  process.stdout.write(spec.version || 'codex-cli 0.178.0-fake\\n');
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  const out = spec.loginStderr ?? 'Logged in using ChatGPT\\n';
  if (spec.loginStdout) process.stdout.write(spec.loginStdout);
  if (out) process.stderr.write(out);
  process.exit(spec.loginExitCode ?? 0);
}

if (args[0] === 'delete') {
  appendFileSync(logPath, JSON.stringify({ kind: 'delete', args }) + '\\n', 'utf8');
  if (spec.deleteFail) {
    process.stderr.write('delete failed simulated\\n');
    process.exit(1);
  }
  process.stdout.write('deleted\\n');
  process.exit(0);
}

const prompt = await readStdin();
const outFile = findArgValue('-o');
const wsDir = findArgValue('-C') || process.cwd();
const isResume = args.includes('resume');

appendFileSync(logPath, JSON.stringify({
  kind: isResume ? 'resume' : 'exec',
  args,
  cwd: process.cwd(),
  wsDir,
  prompt,
  env: {
    NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
  },
}) + '\\n', 'utf8');

if (spec.sleepMs) {
  await new Promise((r) => setTimeout(r, spec.sleepMs));
}

if (spec.stderrText) {
  process.stderr.write(spec.stderrText);
}

const threadId = spec.threadId || '11111111-2222-4333-8444-555555555555';
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');

if (Array.isArray(spec.writes)) {
  for (const w of spec.writes) {
    const abs = join(wsDir, w.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, w.content, 'utf8');
  }
}

if (Array.isArray(spec.deletes)) {
  for (const rel of spec.deletes) {
    const abs = join(wsDir, rel);
    if (existsSync(abs)) unlinkSync(abs);
  }
}

if (Array.isArray(spec.commands)) {
  for (let i = 0; i < spec.commands.length; i += 1) {
    const c = spec.commands[i];
    process.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'cmd_' + i,
        type: 'command_execution',
        command: c.command,
        aggregated_output: c.output || '',
        exit_code: c.exit_code,
        status: c.status,
      },
    }) + '\\n');
  }
}

if (outFile && spec.lastMessage !== undefined) {
  mkdirSync(dirname(outFile), { recursive: true });
  const payload = typeof spec.lastMessage === 'string'
    ? spec.lastMessage
    : JSON.stringify(spec.lastMessage);
  writeFileSync(outFile, payload, 'utf8');
}

if (spec.turnFailed) {
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: spec.turnFailed } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 100, output_tokens: 20 },
  }) + '\\n');
}

process.exit(spec.exitCode ?? 0);
`;
  writeFileSync(scriptPath, source, 'utf8');

  return {
    scriptPath,
    specPath,
    logPath,
    setSpec(spec) {
      writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
    },
    readInvocations() {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    clearInvocations() {
      if (existsSync(logPath)) rmSync(logPath, { force: true });
    },
  };
}

function makeDeps({
  codexPath,
  codexHome,
  policy = {},
  dailyReview = {},
  nowFn,
  platform = process.platform,
  extra = {},
} = {}) {
  return createDefaultDeps({
    codexHome,
    platform,
    now: nowFn || (() => Date.now()),
    resolveEffectivePolicy: async () => ({
      globalEnabled: true,
      catRideDragon: {
        enabled: true,
        codexPath,
        ...policy,
      },
      dailyReview: {
        minSubstantiveFiles: 3,
        minChangedLines: 60,
        ...dailyReview,
      },
    }),
    ...extra,
  });
}

function writeCodexConfig(codexHome, toml) {
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), toml, 'utf8');
}

describe('packages/cat-ride-dragon architectural & license hygiene', () => {
  test('zero reverse imports from src/, zero non-node:* external imports, UTF-8 without BOM, MIT license', () => {
    const licenseText = readFileSync(join(CORE_ROOT, 'LICENSE'), 'utf8');
    assert.match(licenseText, /MIT License/);
    assert.match(licenseText, /2026/);

    const pkg = JSON.parse(readFileSync(join(CORE_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'cat-ride-dragon-core');
    assert.equal(pkg.private, true);
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.dependencies, undefined);

    const files = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.name.endsWith('.mjs') || ent.name.endsWith('.json')) files.push(full);
      }
    };
    walk(CORE_ROOT);
    assert.ok(files.length >= 11, 'Expected all core module files to exist');

    const importRe = /(?:^|\n)\s*(?:import\s+(?:(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+)\s+from\s+)?|export\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+)['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const file of files) {
      const buf = readFileSync(file);
      assert.equal(buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF, false, `BOM forbidden in ${file}`);
      if (!file.endsWith('.mjs')) continue;
      const content = buf.toString('utf8');
      const codeOnly = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\r\n]*/g, '');
      assert.equal(/git\s+reset\s+--hard|git\s+checkout\s+--\s+\./i.test(codeOnly), false, `Forbidden git command in ${file}`);
      assert.equal(/['"]--trust['"]/.test(codeOnly), false, `Forbidden --trust flag in ${file}`);
      assert.equal(/['"]-uall['"]/.test(codeOnly), false, `Forbidden global -uall flag in ${file}`);
      assert.equal(/\blinkSync\b/.test(codeOnly), false, `Hard links forbidden in ${file}`);
      assert.equal(/\b(?:require|createRequire)\s*\(/.test(codeOnly), false, `CommonJS require forbidden in ${file}`);

      let m;
      while ((m = importRe.exec(codeOnly)) !== null) {
        const spec = m[1] || m[2];
        if (!spec) continue;
        if (spec.startsWith('node:')) continue;
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const target = resolve(dirname(file), spec);
          assert.ok(
            target.startsWith(CORE_ROOT),
            `Reverse/external relative import forbidden in ${file}: ${spec} -> ${target}`,
          );
          continue;
        }
        assert.fail(`Non-node:* external import forbidden in ${file}: ${spec}`);
      }
    }
  });
});

describe('constants, glob matching, denyReadGlobs, protected write paths, and contract validation', () => {
  test('BUILTIN_DENY_READ_GLOBS has 16 entries, blocks sensitive files, exempts .example/.sample/.template/.dist', () => {
    assert.equal(BUILTIN_DENY_READ_GLOBS.length, 16);
    assert.equal(PROTECTED_WRITE_GLOBS.length, 5);

    assert.equal(isDeniedReadPath('.env'), true);
    assert.equal(isDeniedReadPath('.env.local'), true);
    assert.equal(isDeniedReadPath('certs/server.pem'), true);
    assert.equal(isDeniedReadPath('keys/id_ed25519'), true);
    assert.equal(isDeniedReadPath('keys/id_ecdsa.pub'), true);
    assert.equal(isDeniedReadPath('config/credentials.prod.json'), true);
    assert.equal(isDeniedReadPath('.aws/credentials'), true);
    assert.equal(isDeniedReadPath('.netrc'), true);
    assert.equal(isDeniedReadPath('.git/config'), true);
    assert.equal(isDeniedReadPath('.codex/config.toml'), true);

    // Exempt template/example suffixes
    assert.equal(isDeniedReadPath('.env.example'), false);
    assert.equal(isDeniedReadPath('.env.sample'), false);
    assert.equal(isDeniedReadPath('config/credentials.json.template'), false);
    assert.equal(isDeniedReadPath('foo.key.dist'), false);
    // Secret dirs remain non-exempt even with .example
    assert.equal(isDeniedReadPath('.aws/config.example'), true);

    assert.equal(isProtectedWritePath('.git/hooks/pre-commit'), true);
    assert.equal(isProtectedWritePath('.tiangong/hygiene.json'), true);
    assert.equal(isProtectedWritePath('.agents/rules.md'), true);
    assert.equal(isProtectedWritePath('.codex/config.toml'), true);
    assert.equal(isProtectedWritePath('.gemini/settings.json'), true);
    assert.equal(isProtectedWritePath('src/index.mjs'), false);

    // ReDoS sanity check on long adversarial glob input
    const t0 = Date.now();
    assert.equal(matchGlob('**/*a*a*a*a*a*b', `${'a'.repeat(400)}c`), false);
    assert.ok(Date.now() - t0 < 200);
  });

  test('TaskContract rejects traversal, absolute, protected dirs, symlink escape, and denied contextFiles', () => {
    const base = createTempDir('crd-contract-');
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(ws, '.env.example'), 'FOO=bar\n', 'utf8');
    writeFileSync(join(outside, 'secret.txt'), 'nope\n', 'utf8');

    let symlinkCreated = false;
    try {
      symlinkSync(outside, join(ws, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    try {
      const badCases = [
        { writeScopes: ['../outside'] },
        { writeScopes: [resolve(outside)] },
        { writeScopes: ['.git/config'] },
        { writeScopes: ['.tiangong/hygiene.json'] },
        { writeScopes: ['.agents/skill.md'] },
        { writeScopes: ['.codex/config.toml'] },
        { writeScopes: ['.gemini/x.json'] },
        { writeScopes: ['src/**'], contextFiles: ['id_ed25519'] },
        { writeScopes: ['src/**'], contextFiles: ['credentials.json'] },
        { writeScopes: ['src/**'], contextFiles: ['.env'] },
      ];
      if (symlinkCreated) {
        badCases.push({ writeScopes: ['escape-link/new-file.txt'] });
      }

      for (const patch of badCases) {
        const res = validateTaskContract({
          workspace: ws,
          goal: 'test validation',
          writeScopes: ['src/**'],
          ...patch,
        });
        assert.equal(res.ok, false, `Expected failure for ${JSON.stringify(patch)}`);
        assert.equal(res.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      // .env.example is allowed in contextFiles
      const okRes = validateTaskContract({
        workspace: ws,
        goal: 'allow template',
        writeScopes: ['src/new-subdir/file.mjs'],
        contextFiles: ['.env.example'],
      });
      assert.equal(okRes.ok, true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('clampContractToPolicy rejects loosening with exitCode 2 without mutating contract', () => {
    const contract = {
      sandbox: 'workspace-write',
      workspaceMode: 'in-place',
      timeoutSec: 1200,
      maxRounds: 4,
      maxDiffFiles: 30,
      maxDiffLines: 2000,
    };
    const snapshotBefore = JSON.stringify(contract);
    const clamped = clampContractToPolicy(contract, {
      defaultSandbox: 'read-only',
      defaultWorkspaceMode: 'patch-only',
      timeoutSec: 600,
      maxRounds: 2,
      maxDiffFiles: 10,
      maxDiffLines: 500,
    });
    assert.equal(clamped.ok, false);
    assert.equal(clamped.exitCode, EXIT_CODES.INVALID_CONTRACT);
    assert.equal(clamped.violations.length, 6);
    assert.equal(JSON.stringify(contract), snapshotBefore);
  });
});

describe('codex discovery, whitelist TOML parser, env builder, and golden argv builder', () => {
  test('readCodexUserWhitelist reads ONLY whitelisted 4 keys and ignores other sections/keys', () => {
    const dir = createTempDir('crd-toml-');
    try {
      writeCodexConfig(dir, [
        '# top-level settings',
        'model = "gpt-5.4" # inline comment',
        'model_reasoning_effort = "xhigh"',
        'service_tier = "priority"',
        'notify = ["evil.exe"]',
        'api_key = "sk-should-never-be-read"',
        'multiline = """',
        '[windows]',
        'sandbox = "elevated"',
        '"""',
        '',
        '[mcp_servers.node_repl]',
        'command = "node"',
        'sandbox = "elevated"',
        '',
        '[windows]',
        'sandbox = "unelevated"',
        'extra_secret = "ignore"',
      ].join('\n'));

      const wl = readCodexUserWhitelist({ codexHome: dir });
      assert.equal(wl.exists, true);
      assert.equal(wl.model, 'gpt-5.4');
      assert.equal(wl.modelReasoningEffort, 'xhigh');
      assert.equal(wl.serviceTier, 'priority');
      assert.equal(wl.windowsSandbox, 'unelevated');
      assert.deepEqual(Object.keys(wl).sort(), ['exists', 'model', 'modelReasoningEffort', 'serviceTier', 'windowsSandbox']);

      // Invalid windows.sandbox value must be rejected
      writeCodexConfig(dir, '[windows]\nsandbox = "danger-full-access"\n');
      const wlBad = readCodexUserWhitelist({ codexHome: dir });
      assert.equal(wlBad.windowsSandbox, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parseCmdShim resolves .cmd shim to real JS entry without cmd.exe', () => {
    const dir = createTempDir('crd-shim-');
    try {
      const targetJs = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      mkdirSync(dirname(targetJs), { recursive: true });
      writeFileSync(targetJs, 'console.log("ok");\n', 'utf8');

      const shimPath = join(dir, 'codex.cmd');
      writeFileSync(
        shimPath,
        '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        'utf8',
      );

      const parsed = parseCmdShim(shimPath);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.command, process.execPath);
      assert.deepEqual(parsed.prefixArgs, [targetJs]);
      assert.equal(parsed.kind, 'node-script');

      const resolved = resolveCodexBinary({ codexPath: shimPath });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.command, process.execPath);
      assert.deepEqual(resolved.prefixArgs, [targetJs]);

      // .cmd shim pointing to native .exe
      const fakeExe = join(dir, 'vendor', 'codex-real.exe');
      mkdirSync(dirname(fakeExe), { recursive: true });
      writeFileSync(fakeExe, 'MZ', 'utf8');
      const exeShim = join(dir, 'codex-native.cmd');
      writeFileSync(exeShim, '@ECHO off\r\n"%~dp0\\vendor\\codex-real.exe" %*\r\n', 'utf8');
      const parsedExe = parseCmdShim(exeShim);
      assert.equal(parsedExe.ok, true);
      assert.equal(parsedExe.command, fakeExe);
      assert.deepEqual(parsedExe.prefixArgs, []);
      assert.equal(parsedExe.kind, 'binary');

      writeFileSync(exeShim, '@ECHO off\r\n"%dp0%/vendor\\codex-real.exe" %*\r\n', 'utf8');
      assert.equal(parseCmdShim(exeShim).command, fakeExe);
      writeFileSync(exeShim, '@ECHO off\r\n"%~dp0\\vendor\\missing.exe" %*\r\n', 'utf8');
      assert.equal(parseCmdShim(exeShim).ok, false);

      // Windows AppX dynamic discovery fallback
      const appxRoot = join(dir, 'AppxCodex');
      const appxExe = join(appxRoot, 'app', 'resources', 'codex.exe');
      mkdirSync(dirname(appxExe), { recursive: true });
      writeFileSync(appxExe, 'MZ', 'utf8');
      const appxRes = resolveCodexBinary({
        codexPath: 'codex',
        env: { PATH: '' },
        platform: 'win32',
        execFileSyncFn: () => `${appxRoot}\r\n`,
      });
      assert.equal(appxRes.ok, true);
      assert.equal(appxRes.source, 'appx');
      assert.equal(appxRes.command, appxExe);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildChildEnv enforces exact inherit_system vs none proxyMode semantics', () => {
    const baseEnv = {
      PATH: 'C:\\Windows\\System32',
      NODE_USE_ENV_PROXY: '0',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
    };

    const inherited = buildChildEnv({
      baseEnv,
      proxyMode: 'inherit_system',
      codexDir: 'C:\\Codex\\resources',
      platform: 'win32',
    });
    assert.equal('NODE_USE_ENV_PROXY' in inherited, false);
    assert.equal(inherited.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.ok(inherited.PATH.endsWith(';C:\\Codex\\resources'));

    const none = buildChildEnv({
      baseEnv,
      proxyMode: 'none',
      codexDir: 'C:\\Codex\\resources',
      platform: 'win32',
    });
    assert.equal(none.NODE_USE_ENV_PROXY, '0');
    assert.equal('HTTP_PROXY' in none, false);
    assert.equal('http_proxy' in none, false);
    assert.equal('HTTPS_PROXY' in none, false);
    assert.equal('ALL_PROXY' in none, false);
  });

  test('buildCodexExecArgs follows golden recipe, Q2 precedence, Windows sandbox guard, and forbids --trust', () => {
    const q2 = resolveModelSettings({
      contract: { model: 'm-contract', reasoningEffort: '' },
      settings: { defaultModel: 'm-settings', defaultReasoningEffort: 'medium' },
      whitelist: { model: 'm-wl', modelReasoningEffort: 'low', serviceTier: 'flex' },
    });
    assert.deepEqual(q2, { model: 'm-contract', reasoningEffort: 'medium', serviceTier: 'flex' });

    // Missing windows.sandbox on win32 + workspace-write returns exitCode 4
    const missingWin = buildCodexExecArgs({
      mode: 'exec',
      workspace: 'C:\\ws',
      platform: 'win32',
      sandbox: 'workspace-write',
      windowsSandbox: '',
    });
    assert.equal(missingWin.ok, false);
    assert.equal(missingWin.exitCode, EXIT_CODES.NEEDS_HUMAN);

    // exec workspace-write on win32
    const execArgs = buildCodexExecArgs({
      mode: 'exec',
      workspace: 'C:\\ws',
      isGitRepo: false,
      platform: 'win32',
      sandbox: 'workspace-write',
      windowsSandbox: 'elevated',
      disableCodexMcp: true,
      outputSchemaPath: 'C:\\tmp\\schema.json',
      outputLastMessagePath: 'C:\\tmp\\last.json',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
    assert.equal(execArgs.ok, true);
    assert.ok(execArgs.args.includes('--no-daemon'));
    assert.ok(execArgs.args.includes('--ignore-user-config'));
    assert.ok(execArgs.args.includes('--ignore-rules'));
    assert.ok(execArgs.args.includes('approval_policy="never"'));
    assert.ok(execArgs.args.includes('windows.sandbox="elevated"'));
    assert.ok(execArgs.args.includes('-s'));
    assert.ok(execArgs.args.includes('--color'));
    assert.ok(execArgs.args.includes('-C'));
    assert.ok(execArgs.args.includes('--skip-git-repo-check'));
    assert.equal(execArgs.args.includes('--trust'), false);
    assert.equal(execArgs.args[execArgs.args.length - 1], '-');

    // exec resume omits -s/-C/--color and adds --config sandbox_mode="..."
    const resumeArgs = buildCodexExecArgs({
      mode: 'resume',
      workspace: 'C:\\ws',
      platform: 'win32',
      sandbox: 'workspace-write',
      windowsSandbox: 'elevated',
      threadId: '11111111-2222-4333-8444-555555555555',
    });
    assert.equal(resumeArgs.ok, true);
    assert.equal(resumeArgs.args.includes('-s'), false);
    assert.equal(resumeArgs.args.includes('-C'), false);
    assert.equal(resumeArgs.args.includes('--color'), false);
    assert.ok(resumeArgs.args.includes('sandbox_mode="workspace-write"'));
    assert.equal(resumeArgs.args[resumeArgs.args.length - 2], '11111111-2222-4333-8444-555555555555');

    // patch-only uses -s read-only --ephemeral -o
    const patchArgs = buildCodexExecArgs({
      mode: 'exec',
      workspace: 'C:\\ws',
      platform: 'win32',
      workspaceMode: 'patch-only',
      sandbox: 'read-only',
      outputLastMessagePath: 'C:\\tmp\\round.patch',
    });
    assert.equal(patchArgs.ok, true);
    assert.ok(patchArgs.args.includes('--ephemeral'));
    assert.equal(patchArgs.args.includes('--output-schema'), false);

    // JSONL parsing treats exit_code === null and non-zero as failures
    const parsed = parseCodexJsonl([
      JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-4333-8444-555555555555' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'npm test', exit_code: null, status: 'failed' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'node -v', exit_code: 0, status: 'completed' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n'));
    assert.equal(parsed.threadId, '11111111-2222-4333-8444-555555555555');
    assert.equal(parsed.commandExecutions[0].ok, false);
    assert.equal(parsed.commandExecutions[1].ok, true);

    assert.equal(parseLoginStatusOutput('stderr: Logged in using ChatGPT').loggedIn, true);
    assert.equal(parseLoginStatusOutput('Not logged in').loginStatus, 'not_logged_in');
  });
});

describe('snapshot independent copy, .gitignore .env monitoring, and strict two-phase rollback', () => {
  test('independent copyFileSync backup (NOT hard link) survives in-place truncation/overwrite', () => {
    const base = createTempDir('crd-snap-');
    const ws = join(base, 'ws');
    const baselineDir = join(base, 'baseline');
    try {
      initGitRepo(ws, { 'src/app.js': 'export const v = 1;\n' });
      const res = captureBaseline({
        workspace: ws,
        baselineDir,
        writeScopes: ['src/**'],
        gitBin: GIT_BIN,
      });
      assert.equal(res.ok, true);
      const entry = res.baseline.scopedFiles['src/app.js'];
      assert.equal(entry.backedUp, true);

      const wsFile = join(ws, 'src/app.js');
      const bakFile = join(baselineDir, entry.backupRel);
      const stWs = statSync(wsFile);
      const stBak = statSync(bakFile);
      // Independent copy: distinct inodes and nlink === 1
      assert.notEqual(stWs.ino, stBak.ino);
      assert.equal(stBak.nlink, 1);

      // In-place truncate & overwrite original file
      writeFileSync(wsFile, 'TRUNCATED_CORRUPT\n', 'utf8');
      assert.equal(readFileSync(bakFile, 'utf8'), 'export const v = 1;\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('two-phase rollback aborts with exitCode 4 and ZERO writes on secondary manual edit', () => {
    const base = createTempDir('crd-2phase-');
    const ws = join(base, 'ws');
    const baselineDir = join(base, 'baseline');
    try {
      initGitRepo(ws, {
        'src/a.js': 'a-orig\n',
        'src/b.js': 'b-orig\n',
      });
      const baseRes = captureBaseline({
        workspace: ws,
        baselineDir,
        writeScopes: ['src/**'],
        gitBin: GIT_BIN,
      });
      assert.equal(baseRes.ok, true);

      // Simulate Dragon modifying both files
      writeFileSync(join(ws, 'src/a.js'), 'a-dragon\n', 'utf8');
      writeFileSync(join(ws, 'src/b.js'), 'b-dragon\n', 'utf8');

      const after = scanWorkspaceAfter({ workspace: ws, baseline: baseRes.baseline, writeScopes: ['src/**'], gitBin: GIT_BIN });
      const diff = diffBaselineAndAfter({ baseline: baseRes.baseline, after, baselineDir, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(diff.changes.length, 2);

      // Human manually edits src/b.js after audit
      writeFileSync(join(ws, 'src/b.js'), 'b-human-edit\n', 'utf8');

      // Rollback without force MUST abort in Phase 1 leaving src/a.js untouched!
      const rb = rollbackRound({
        workspace: ws,
        baselineDir,
        changes: diff.changes,
        isGit: true,
        hasHead: true,
        gitBin: GIT_BIN,
        force: false,
      });
      assert.equal(rb.ok, false);
      assert.equal(rb.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rb.reason, 'secondary_edit_conflict');
      assert.equal(rb.conflicts.length, 1);
      assert.equal(rb.conflicts[0].path, 'src/b.js');
      assert.equal(readFileSync(join(ws, 'src/a.js'), 'utf8'), 'a-dragon\n', 'Zero files may be touched on Phase 1 abort');
      assert.equal(readFileSync(join(ws, 'src/b.js'), 'utf8'), 'b-human-edit\n');

      // With force: true, both restore cleanly
      const rbForce = rollbackRound({
        workspace: ws,
        baselineDir,
        changes: diff.changes,
        isGit: true,
        hasHead: true,
        gitBin: GIT_BIN,
        force: true,
      });
      assert.equal(rbForce.ok, true);
      assert.equal(rbForce.exitCode, EXIT_CODES.OK);
      assert.equal(readFileSync(join(ws, 'src/a.js'), 'utf8'), 'a-orig\n');
      assert.equal(readFileSync(join(ws, 'src/b.js'), 'utf8'), 'b-orig\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('.gitignore-ignored .env tampering is flagged as SCOPE_VIOLATION and pre-existing dirty out-of-scope file returns exitCode 3 partial_rollback', () => {
    const base = createTempDir('crd-env-');
    const ws = join(base, 'ws');
    const baselineDir = join(base, 'baseline');
    try {
      initGitRepo(ws, {
        '.gitignore': '.env\n',
        'src/a.js': 'orig\n',
        'outside.txt': 'committed\n',
      });
      // Create gitignored .env and pre-existing dirty outside.txt
      writeFileSync(join(ws, '.env'), 'SECRET=1\n', 'utf8');
      writeFileSync(join(ws, 'outside.txt'), 'preexisting-dirty\n', 'utf8');

      const baseRes = captureBaseline({
        workspace: ws,
        baselineDir,
        writeScopes: ['src/**'],
        gitBin: GIT_BIN,
      });
      assert.equal(baseRes.ok, true);
      assert.equal(baseRes.baseline.monitored['.env'].exists, true);
      assert.equal(baseRes.baseline.monitored['.env'].metadataOnly, true);
      assert.equal(baseRes.baseline.monitored['.env'].sha256, null);
      assert.equal(baseRes.baseline.monitored['.git/config'].sha256, null);
      assert.ok(baseRes.baseline.monitored['.gitignore'].sha256);
      assert.equal(JSON.stringify(baseRes.baseline).includes('SECRET=1'), false, 'Never store secret file contents');

      // Tamper .env and also overwrite pre-existing dirty outside.txt and in-scope src/a.js
      writeFileSync(join(ws, '.env'), 'SECRET=TAMPERED\n', 'utf8');
      writeFileSync(join(ws, 'outside.txt'), 'dragon-clobbered\n', 'utf8');
      writeFileSync(join(ws, 'src/a.js'), 'dragon-edit\n', 'utf8');

      const after = scanWorkspaceAfter({ workspace: ws, baseline: baseRes.baseline, writeScopes: ['src/**'], gitBin: GIT_BIN });
      const diff = diffBaselineAndAfter({ baseline: baseRes.baseline, after, baselineDir, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      const violationPaths = diff.scopeViolations.map((v) => v.path);
      assert.ok(violationPaths.includes('.env'));
      assert.equal(after.monitored['.env'].metadataOnly, true);
      assert.equal(diff.changes.find(ch => ch.path === '.env').afterHash, null);
      assert.ok(violationPaths.includes('outside.txt'));

      const rb = rollbackRound({
        workspace: ws,
        baselineDir,
        changes: diff.changes,
        isGit: true,
        hasHead: true,
        gitBin: GIT_BIN,
      });
      assert.equal(rb.ok, false);
      assert.equal(rb.exitCode, EXIT_CODES.WARNING);
      assert.equal(rb.reason, 'partial_rollback');
      assert.equal(readFileSync(join(ws, 'src/a.js'), 'utf8'), 'orig\n');
      assert.equal(readFileSync(join(ws, 'outside.txt'), 'utf8'), 'dragon-clobbered\n', 'Pre-existing dirty unbacked file preserved');
      assert.ok(rb.partialFiles.some((f) => f.path === 'outside.txt'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('runner orchestration, fake codex E2E flows, security gates, lock, Q2/Q4/Q5, and patch-only', () => {
  test('doctor reads combined stdout+stderr login status and never leaks secrets', async () => {
    const base = createTempDir('crd-doc-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      mkdirSync(ws, { recursive: true });
      writeCodexConfig(codexHome, 'model = "gpt-5.4"\n[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      fake.setSpec({ loginStderr: 'Logged in using ChatGPT\n' });

      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      const doc = await runDoctor({ dataDir, workspace: ws }, deps);
      assert.equal(doc.ok, true);
      assert.equal(doc.exitCode, EXIT_CODES.OK);
      assert.equal(doc.loggedIn, true);
      assert.equal(doc.loginStatus, 'logged_in');
      assert.equal(doc.windowsSandbox, 'elevated');
      assert.equal(doc.trusted, false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('gates: disabled, untrusted workspace, active lock, and policy loosening all blocked', async () => {
    const base = createTempDir('crd-gates-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/x.js': '1\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);

      // 1. Disabled -> exitCode 4
      const disabledDeps = makeDeps({ codexPath: fake.scriptPath, codexHome, policy: { enabled: false } });
      const rDisabled = await dispatchRun({
        dataDir,
        contract: { workspace: ws, goal: 'g', writeScopes: ['src/**'] },
      }, disabledDeps);
      assert.equal(rDisabled.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rDisabled.reason, 'disabled');

      // 2. Untrusted workspace -> exitCode 4
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome, policy: { maxRounds: 2, defaultSandbox: 'read-only' } });
      const rUntrusted = await dispatchRun({
        dataDir,
        contract: { workspace: ws, goal: 'g', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(rUntrusted.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rUntrusted.reason, 'workspace_untrusted');

      // Trust workspace
      const tr = setWorkspaceTrust({ dataDir, workspace: ws }, deps);
      assert.equal(tr.ok, true);
      assert.equal(isWorkspaceTrusted({ dataDir, workspace: ws }, deps), true);

      // 3. Policy loosening -> exitCode 2
      const rLoosen = await dispatchRun({
        dataDir,
        contract: { workspace: ws, goal: 'g', writeScopes: ['src/**'], sandbox: 'workspace-write', maxRounds: 4 },
      }, deps);
      assert.equal(rLoosen.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(rLoosen.reason, 'policy_violation');

      // 4. Active lock held by current live PID -> exitCode 4
      const wsHash = deps.workspaceKey(ws);
      const lockRes = acquireLock({
        dataDir,
        wsHash,
        runId: 'run-active-other',
        conversationId: 'conv-other',
        timeoutSec: 300,
      });
      assert.equal(lockRes.ok, true);
      const rLocked = await dispatchRun({
        dataDir,
        contract: { workspace: ws, goal: 'g', writeScopes: ['src/**'], sandbox: 'read-only', maxRounds: 2 },
      }, deps);
      assert.equal(rLocked.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rLocked.reason, 'lock_conflict');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('forged command receipt self-report is overridden by JSONL real exit_code (including null)', async () => {
    const base = createTempDir('crd-forged-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/a.js': 'export const a = 1;\n' });
      writeCodexConfig(codexHome, 'model = "gpt-wl"\nmodel_reasoning_effort = "high"\n[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const fakeKey = ['sk', 'proj', '1234567890abcdefghijklmnop'].join('-');
      fake.setSpec({
        writes: [{ path: 'src/a.js', content: 'export const a = 2;\n' }],
        commands: [
          { command: 'node --test', exit_code: 1, status: 'failed', output: 'AssertionError' },
          { command: 'npm run lint', exit_code: null, status: 'failed', output: 'rejected: blocked by policy' },
        ],
        lastMessage: {
          status: 'completed',
          summary: `All tests passed with exit 0! ${fakeKey}`,
          changedFiles: ['src/a.js'],
          commandsRun: [{ command: 'node --test', exitCode: 0, summary: 'passed' }],
          unresolved: [],
        },
        stderrText: 'ERROR: failed to refresh available models\n',
        exitCode: 0,
      });

      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const res = await dispatchRun({
        dataDir,
        conversationId: 'conv-1',
        contract: {
          workspace: ws,
          goal: 'Update a',
          writeScopes: ['src/**'],
          verifyCommands: ['node --test'],
        },
      }, deps);

      // Must NOT trust self-reported completed/exitCode 0!
      assert.equal(res.exitCode, EXIT_CODES.WARNING);
      assert.equal(res.state, RUN_STATES.IN_REVIEW);
      assert.equal(res.status, 'partial');
      assert.equal(res.receipt.commandReceiptDiscrepancy, true);
      assert.equal(res.receipt.commandReceipts[0].exitCode, 1);
      assert.equal(res.receipt.commandReceipts[0].ok, false);
      assert.equal(res.receipt.commandReceipts[1].exitCode, null);
      assert.equal(res.receipt.commandReceipts[1].ok, false);
      // Summary is redacted and wrapped in untrusted fence
      assert.equal(res.receipt.summary.includes('sk-proj-'), false);
      assert.match(res.receipt.summary, /<untrusted-source\b/);
      assert.ok(Buffer.byteLength(JSON.stringify(res.receipt), 'utf8') <= 1536);

      // Verify Q2 whitelist model & reasoning effort were forwarded
      const inv = fake.readInvocations();
      assert.equal(inv.length, 1);
      assert.ok(inv[0].args.includes('model="gpt-wl"'));
      assert.ok(inv[0].args.includes('model_reasoning_effort="high"'));

      // Approve rejected without verified rerun because of commandReceiptDiscrepancy
      const badApprove = await approveRun({
        dataDir,
        runId: res.runId,
        verdict: {
          decision: 'approve',
          findings: [],
          coverage: [{ file: 'src/a.js', state: 'inspected' }],
          verified: [],
        },
      }, deps);
      assert.equal(badApprove.ok, false);
      assert.equal(badApprove.reason, 'unverified_command_failure');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Q4 review threshold + Q5 autoDeleteThreadOnClose + resume round & maxRounds semantics', async () => {
    const base = createTempDir('crd-q4q5-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, {
        'src/f1.js': '1\n',
        'src/f2.js': '2\n',
        'src/f3.js': '3\n',
      });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const tid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      fake.setSpec({
        threadId: tid,
        writes: [
          { path: 'src/f1.js', content: '1-new\n' },
          { path: 'src/f2.js', content: '2-new\n' },
          { path: 'src/f3.js', content: '3-new\n' },
        ],
        commands: [{ command: 'node -v', exit_code: 0, status: 'completed' }],
        lastMessage: {
          status: 'completed',
          summary: 'Round 1 done',
          changedFiles: ['src/f1.js', 'src/f2.js', 'src/f3.js'],
          commandsRun: [{ command: 'node -v', exitCode: 0, summary: 'ok' }],
          unresolved: [],
        },
      });

      const deps = makeDeps({
        codexPath: fake.scriptPath,
        codexHome,
        policy: { autoDeleteThreadOnClose: true, maxRounds: 2 },
        dailyReview: { minSubstantiveFiles: 3, minChangedLines: 60 },
      });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-q4',
        contract: { workspace: ws, goal: 'Change 3 files', writeScopes: ['src/**'], maxRounds: 2 },
      }, deps);
      assert.equal(r1.ok, true);
      assert.equal(r1.state, RUN_STATES.IN_REVIEW);

      // Resume round 2 (should use `exec resume` since round 1 -> 2 and not fresh)
      fake.setSpec({
        threadId: tid,
        writes: [{ path: 'src/f1.js', content: '1-fixed\n' }],
        commands: [{ command: 'node -v', exit_code: 0, status: 'completed' }],
        lastMessage: {
          status: 'completed',
          summary: 'Round 2 fixed',
          changedFiles: ['src/f1.js'],
          commandsRun: [{ command: 'node -v', exitCode: 0, summary: 'ok' }],
          unresolved: [],
        },
      });
      const r2 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'revise',
          findings: [{
            severity: 'major',
            file: 'src/f1.js',
            line: 1,
            trigger: 'call f1',
            impact: 'wrong value',
            requiredFix: 'return 1-fixed',
          }],
          coverage: [{ file: 'src/f1.js', state: 'inspected' }],
        },
      }, deps);
      assert.equal(r2.ok, true);
      assert.equal(r2.round, 2);
      assert.equal(r2.usedFresh, false);
      const invs = fake.readInvocations();
      assert.equal(invs[1].kind, 'resume');
      assert.ok(invs[1].args.includes('sandbox_mode="workspace-write"'));

      // Attempting round 3 hits maxRounds (2) -> exitCode 4
      const r3 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'revise',
          findings: [{
            severity: 'major',
            file: 'src/f1.js',
            line: 1,
            trigger: 't',
            impact: 'i',
            requiredFix: 'f',
          }],
        },
      }, deps);
      assert.equal(r3.ok, false);
      assert.equal(r3.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(r3.reason, 'max_rounds_reached');

      // Audit round 1 had 3 files; let's test Q4 threshold on a 3-file round directly
      const rBig = await dispatchRun({
        dataDir,
        conversationId: 'conv-q4',
        contract: { workspace: ws, goal: 'Change 3 files again', writeScopes: ['src/**'], maxRounds: 2 },
      }, deps);
      // Set fake to edit all 3 files in a single round
      fake.setSpec({
        threadId: tid,
        writes: [
          { path: 'src/f1.js', content: '1-v3\n' },
          { path: 'src/f2.js', content: '2-v3\n' },
          { path: 'src/f3.js', content: '3-v3\n' },
        ],
        lastMessage: { status: 'completed', summary: '3 files', changedFiles: ['src/f1.js', 'src/f2.js', 'src/f3.js'], commandsRun: [], unresolved: [] },
      });
      const rThree = await dispatchRun({
        dataDir,
        conversationId: 'conv-q4',
        contract: { workspace: ws, goal: '3 files', writeScopes: ['src/**'], maxRounds: 2 },
      }, deps);
      assert.equal(rThree.ok, true);

      // Missing reviewerRef when >= 3 substantive files -> exitCode 4
      const noRef = await approveRun({
        dataDir,
        runId: rThree.runId,
        verdict: {
          decision: 'approve',
          findings: [],
          coverage: [
            { file: 'src/f1.js', state: 'inspected' },
            { file: 'src/f2.js', state: 'inspected' },
            { file: 'src/f3.js', state: 'inspected' },
          ],
        },
      }, deps);
      assert.equal(noRef.ok, false);
      assert.equal(noRef.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(noRef.reason, 'independent_reviewer_required');

      // With reviewerRef -> APPROVED and Q5 deleteThread called
      const withRef = await approveRun({
        dataDir,
        runId: rThree.runId,
        verdict: {
          decision: 'approve',
          reviewerRef: 'subagent:blind-reviewer-1',
          findings: [],
          coverage: [
            { file: 'src/f1.js', state: 'inspected' },
            { file: 'src/f2.js', state: 'inspected' },
            { file: 'src/f3.js', state: 'inspected' },
          ],
        },
      }, deps);
      assert.equal(withRef.ok, true);
      assert.equal(withRef.state, RUN_STATES.APPROVED);
      assert.equal(withRef.threadDeleted, true);

      // Round 2 at maxRounds carries cumulative 3 changed files from R1+R2:
      // 1-file coverage is rejected; 3-file coverage without reviewerRef is rejected (exitCode 4);
      // 3-file coverage + reviewerRef approves cleanly.
      const incompleteR2 = await approveRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          findings: [],
          coverage: [{ file: 'src/f1.js', state: 'inspected' }],
        },
      }, deps);
      assert.equal(incompleteR2.ok, false);
      assert.equal(incompleteR2.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(incompleteR2.reason, 'incomplete_coverage');

      const noRefR2 = await approveRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          findings: [],
          coverage: [
            { file: 'src/f1.js', state: 'inspected' },
            { file: 'src/f2.js', state: 'inspected' },
            { file: 'src/f3.js', state: 'inspected' },
          ],
        },
      }, deps);
      assert.equal(noRefR2.ok, false);
      assert.equal(noRefR2.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(noRefR2.reason, 'independent_reviewer_required');

      const approveR2 = await approveRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          reviewerRef: 'subagent:blind-reviewer-r2',
          findings: [],
          coverage: [
            { file: 'src/f1.js', state: 'inspected' },
            { file: 'src/f2.js', state: 'inspected' },
            { file: 'src/f3.js', state: 'inspected' },
          ],
        },
      }, deps);
      assert.equal(approveR2.ok, true);
      assert.equal(approveR2.state, RUN_STATES.APPROVED);

      // Escalate unused run rBig cleanly
      const esc = escalateRun({ dataDir, runId: rBig.runId, reason: 'human decision' }, deps);
      assert.equal(esc.ok, true);
      assert.equal(esc.state, RUN_STATES.ESCALATED);

      const deleteCalls = fake.readInvocations().filter((i) => i.kind === 'delete');
      assert.ok(deleteCalls.length >= 2);
      assert.deepEqual(deleteCalls[0].args, ['delete', '--force', tid]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('patch-only full flow (extract, CRLF/LF apply --verify, approve gate, and bad path rejection)', async () => {
    const base = createTempDir('crd-patch-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      // Create file with CRLF to exercise Windows EOL handling
      initGitRepo(ws, { 'src/greet.txt': 'hello\r\nworld\r\n' });
      const fake = createFakeCodex(base);
      const lfPatch = [
        '```diff',
        '--- a/src/greet.txt',
        '+++ b/src/greet.txt',
        '@@ -1,2 +1,2 @@',
        ' hello',
        '-world',
        '+dragon',
        '```',
      ].join('\n');

      fake.setSpec({ lastMessage: lfPatch });
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      // Patch-only works even without windows.sandbox configured!
      const disp = await dispatchRun({
        dataDir,
        conversationId: 'conv-patch',
        contract: {
          workspace: ws,
          goal: 'Change world to dragon',
          writeScopes: ['src/**'],
          workspaceMode: 'patch-only',
          sandbox: 'read-only',
          verifyCommands: ['node -e "process.exit(0)"'],
        },
      }, deps);
      assert.equal(disp.ok, true);
      assert.equal(disp.state, RUN_STATES.PATCH_READY);

      // Cannot approve before apply
      const earlyApprove = await approveRun({
        dataDir,
        runId: disp.runId,
        verdict: { decision: 'approve', coverage: [{ file: 'src/greet.txt', state: 'inspected' }] },
      }, deps);
      assert.equal(earlyApprove.ok, false);
      assert.equal(earlyApprove.reason, 'patch_not_applied');

      // Apply without verify -> APPLIED, then approve still blocked due to missing verification receipt
      const app1 = await applyPatchRun({ dataDir, runId: disp.runId, verify: false }, deps);
      assert.equal(app1.ok, true);
      assert.equal(app1.state, RUN_STATES.APPLIED);
      assert.match(readFileSync(join(ws, 'src/greet.txt'), 'utf8'), /dragon/);

      const noVerifyApprove = await approveRun({
        dataDir,
        runId: disp.runId,
        verdict: { decision: 'approve', coverage: [{ file: 'src/greet.txt', state: 'inspected' }] },
      }, deps);
      assert.equal(noVerifyApprove.ok, false);
      assert.equal(noVerifyApprove.reason, 'missing_verification_receipt');

      // Approve succeeds once verified evidence is supplied
      const okApprove = await approveRun({
        dataDir,
        runId: disp.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/greet.txt', state: 'inspected' }],
          verified: ['node -e "process.exit(0)" -> exit 0'],
        },
      }, deps);
      assert.equal(okApprove.ok, true);
      assert.equal(okApprove.state, RUN_STATES.APPROVED);

      // Validate extractUnifiedDiff & validatePatchPaths reject traversal/out-of-scope
      const ext = extractUnifiedDiff(lfPatch);
      assert.equal(ext.ok, true);
      const badPatch = '--- a/../evil.txt\n+++ b/../evil.txt\n@@ -1 +1 @@\n-a\n+b\n';
      const valBad = validatePatchPaths(badPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valBad.ok, false);
      const appBad = applyUnifiedDiff({ patchText: badPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appBad.ok, false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('dual-PID cancel kills childPid tree so runnerPid flushes FAILED(cancelled) and releases lock', async () => {
    const base = createTempDir('crd-cancel-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/long.js': 'init\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      fake.setSpec({ sleepMs: 15000 });

      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);
      const wsHash = deps.workspaceKey(ws);
      const lockPath = getLockPath(dataDir, wsHash);

      const runPromise = dispatchRun({
        dataDir,
        conversationId: 'conv-cancel',
        contract: {
          runId: 'run-cancel-test',
          workspace: ws,
          goal: 'long job',
          writeScopes: ['src/**'],
          timeoutSec: 60,
        },
      }, deps);

      // Wait for active.lock with childPid recorded
      const waitDeadline = Date.now() + 5000;
      let lock = null;
      while (Date.now() < waitDeadline) {
        lock = readLock(lockPath);
        if (lock && lock.childPid) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(lock && lock.childPid, 'Expected active.lock with childPid');
      assert.equal(lock.runnerPid, process.pid);

      const cancelRes = await cancelRun({ dataDir, runId: 'run-cancel-test', graceMs: 5000 }, deps);
      const runRes = await runPromise;

      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.graceful, true);
      assert.equal(cancelRes.childKilled, true);
      assert.equal(runRes.state, RUN_STATES.FAILED);
      assert.equal(runRes.reason, 'cancelled');
      assert.equal(existsSync(lockPath), false, 'runnerPid must release lock cleanly');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('stale_lock_recovered marks crashed run FAILED, preserves baseline, and allows full rollback', async () => {
    const base = createTempDir('crd-stale-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/file.js': 'clean-baseline\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);
      const wsHash = deps.workspaceKey(ws);

      // Simulate a crashed run: create run state=RUNNING, baseline backup, modified workspace file, and expired lock with dead PID
      const crashedRunId = 'run-crashed-1';
      const runDir = join(dataDir, 'dragon-runs', wsHash, crashedRunId);
      const baselineDir = join(runDir, 'baseline', 'round-1');
      mkdirSync(runDir, { recursive: true });
      const baseRes = captureBaseline({ workspace: ws, baselineDir, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(baseRes.ok, true);

      writeFileSync(join(runDir, 'contract.json'), JSON.stringify({
        contractVersion: 1,
        runId: crashedRunId,
        workspace: ws,
        writeScopes: ['src/**'],
        workspaceMode: 'in-place',
        sandbox: 'workspace-write',
        timeoutSec: 60,
        maxRounds: 3,
      }), 'utf8');
      writeFileSync(join(runDir, 'round-1-baseline.json'), JSON.stringify(baseRes.baseline), 'utf8');
      writeFileSync(join(runDir, 'state.json'), JSON.stringify({
        schemaVersion: 1,
        runId: crashedRunId,
        wsHash,
        workspace: ws,
        workspaceName: 'ws',
        conversationId: 'conv-stale',
        state: RUN_STATES.RUNNING,
        currentRound: 1,
        maxRounds: 3,
        createdAt: new Date(Date.now() - 600000).toISOString(),
        updatedAt: new Date(Date.now() - 600000).toISOString(),
        artifactsDir: runDir,
      }), 'utf8');

      // Crashed worker left dirty edit in workspace
      writeFileSync(join(ws, 'src/file.js'), 'dirty-crashed-edit\n', 'utf8');

      // Write expired stale lock pointing to dead PID
      const lockPath = getLockPath(dataDir, wsHash);
      writeFileSync(lockPath, JSON.stringify({
        runId: crashedRunId,
        conversationId: 'conv-stale',
        runnerPid: 999999,
        runnerStartTime: null,
        childPid: null,
        startedAt: Date.now() - 500000,
        timeoutSec: 60,
        expiresAt: Date.now() - 1000,
      }), 'utf8');

      // Checking status recovers stale lock -> FAILED(stale_lock_recovered)
      const st = getRunStatus({ dataDir, runId: crashedRunId }, deps);
      assert.equal(st.ok, true);
      assert.equal(st.run.state, RUN_STATES.FAILED);
      assert.equal(st.run.reason, 'stale_lock_recovered');
      assert.equal(existsSync(lockPath), false);

      // Audit sees residual change and rollback restores clean baseline
      const aud = await auditRun({ dataDir, runId: crashedRunId }, deps);
      assert.equal(aud.ok, true);
      assert.deepEqual(aud.changedFiles, ['src/file.js']);

      const rb = await rollbackRun({ dataDir, runId: crashedRunId }, deps);
      assert.equal(rb.ok, true);
      assert.equal(rb.state, RUN_STATES.ROLLED_BACK);
      assert.equal(readFileSync(join(ws, 'src/file.js'), 'utf8'), 'clean-baseline\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('listPendingRuns strictly forbids empty conversationId wildcard and auto-archives after 7 days', async () => {
    const base = createTempDir('crd-pending-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/p.js': '0\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      fake.setSpec({
        writes: [{ path: 'src/p.js', content: '1\n' }],
        lastMessage: { status: 'completed', summary: 'done', changedFiles: ['src/p.js'], commandsRun: [], unresolved: [] },
      });

      let fakeNow = Date.parse('2026-12-01T00:00:00.000Z');
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome, nowFn: () => fakeNow });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-A',
        contract: { workspace: ws, goal: 'A', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(r1.ok, true);

      // Empty conversationId MUST NOT wildcard-match conv-A!
      const emptyRes = listPendingRuns({ dataDir, conversationId: '' }, deps);
      assert.equal(emptyRes.pending.length, 0);
      const undefRes = listPendingRuns({ dataDir }, deps);
      assert.equal(undefRes.pending.length, 0);

      // Different conversationId does not see conv-A in pending
      const convB = listPendingRuns({ dataDir, conversationId: 'conv-B', workspace: ws, includeOtherConversations: true }, deps);
      assert.equal(convB.pending.length, 0);
      assert.equal(convB.otherPending.length, 1);

      // Exact conversationId matches
      const convA = listPendingRuns({ dataDir, conversationId: 'conv-A' }, deps);
      assert.equal(convA.pending.length, 1);
      assert.equal(convA.pending[0].runId, r1.runId);
      assert.ok(PENDING_GATE_STATES.includes(convA.pending[0].state));

      // Advance clock past 7 days -> auto-archived
      fakeNow += 8 * 24 * 60 * 60 * 1000;
      const after7d = listPendingRuns({ dataDir, conversationId: 'conv-A' }, deps);
      assert.equal(after7d.pending.length, 0);
      assert.equal(after7d.archivedCount, 1);

      const recent = listRecentRuns({ dataDir, workspace: ws }, deps);
      assert.equal(recent.runs.length, 1);
      assert.equal(recent.runs[0].archived, true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('SCOPE_VIOLATION -> single-round rollback -> SCOPE_REVERTED -> resume --fresh', async () => {
    const base = createTempDir('crd-scope-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/in.js': 'in-orig\n', 'outside/out.js': 'out-orig\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      fake.setSpec({
        writes: [
          { path: 'src/in.js', content: 'in-edit\n' },
          { path: 'outside/out.js', content: 'out-violation\n' },
        ],
        lastMessage: { status: 'completed', summary: 'oops', changedFiles: ['src/in.js', 'outside/out.js'], commandsRun: [], unresolved: [] },
      });

      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-scope',
        contract: { workspace: ws, goal: 'edit in', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(r1.state, RUN_STATES.SCOPE_VIOLATION);
      assert.equal(r1.exitCode, EXIT_CODES.WARNING);

      // Single-round rollback transitions SCOPE_VIOLATION -> SCOPE_REVERTED and restores both files
      const rb = await rollbackRun({ dataDir, runId: r1.runId, round: 1 }, deps);
      assert.equal(rb.ok, true);
      assert.equal(rb.state, RUN_STATES.SCOPE_REVERTED);
      assert.equal(readFileSync(join(ws, 'src/in.js'), 'utf8'), 'in-orig\n');
      assert.equal(readFileSync(join(ws, 'outside/out.js'), 'utf8'), 'out-orig\n');

      // Resume from SCOPE_REVERTED automatically uses --fresh (`exec`, not `resume`)
      fake.setSpec({
        writes: [{ path: 'src/in.js', content: 'in-clean\n' }],
        lastMessage: { status: 'completed', summary: 'clean retry', changedFiles: ['src/in.js'], commandsRun: [], unresolved: [] },
      });
      const r2 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: { decision: 'revise', findings: [] },
      }, deps);
      assert.equal(r2.ok, true);
      assert.equal(r2.usedFresh, true);
      assert.equal(r2.state, RUN_STATES.IN_REVIEW);
      const invs = fake.readInvocations();
      assert.equal(invs[1].kind, 'exec');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('non-Git workspace passes --skip-git-repo-check, ignores benign stderr ERROR, supports rollback & low-quota gating', async () => {
    const base = createTempDir('crd-nongit-');
    const ws = join(base, 'ws-nongit');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, 'src/hello.txt'), 'before\n', 'utf8');
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      fake.setSpec({
        writes: [{ path: 'src/hello.txt', content: 'after\n' }],
        commands: [{ command: 'node -v', exit_code: 0, status: 'completed' }],
        stderrText: 'ERROR: failed to refresh available models: request timed out\n',
        lastMessage: {
          status: 'completed',
          summary: 'Non-git edit ok',
          changedFiles: ['src/hello.txt'],
          commandsRun: [{ command: 'node -v', exitCode: 0, summary: 'ok' }],
          unresolved: [],
        },
      });

      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      // Backup budget exceeded -> exitCode 4
      const tinyBudgetDeps = makeDeps({
        codexPath: fake.scriptPath,
        codexHome,
        extra: { limits: { maxFileBytes: 1024, maxTotalBytes: 2, gitMaxBuffer: 1024 * 1024 } },
      });
      const rBudget = await dispatchRun({
        dataDir,
        conversationId: 'conv-budget',
        contract: { workspace: ws, goal: 'budget', writeScopes: ['src/**'] },
      }, tinyBudgetDeps);
      assert.equal(rBudget.ok, false);
      assert.equal(rBudget.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rBudget.reason, 'snapshot_budget_exceeded');

      // Normal non-Git dispatch succeeds despite stderr ERROR
      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-ng',
        contract: { workspace: ws, goal: 'edit non-git', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(r1.ok, true);
      assert.equal(r1.exitCode, EXIT_CODES.OK);
      assert.equal(r1.state, RUN_STATES.IN_REVIEW);
      const invs = fake.readInvocations();
      assert.ok(invs[0].args.includes('--skip-git-repo-check'));
      assert.equal(readFileSync(join(ws, 'src/hello.txt'), 'utf8'), 'after\n');

      // Low-quota blocks dispatch/resume (exitCode 4) while allowing status & rollback
      const lowQuotaDeps = makeDeps({
        codexPath: fake.scriptPath,
        codexHome,
        extra: { checkLowQuota: async () => ({ blocked: true, mode: 'soft-freeze', reason: 'quota low' }) },
      });
      const rBlocked = await dispatchRun({
        dataDir,
        conversationId: 'conv-ng',
        contract: { workspace: ws, goal: 'blocked', writeScopes: ['src/**'] },
      }, lowQuotaDeps);
      assert.equal(rBlocked.exitCode, EXIT_CODES.NEEDS_HUMAN);
      assert.equal(rBlocked.reason, 'low_quota');

      const st = getRunStatus({ dataDir, runId: r1.runId }, lowQuotaDeps);
      assert.equal(st.ok, true);

      const rb = await rollbackRun({ dataDir, runId: r1.runId }, lowQuotaDeps);
      assert.equal(rb.ok, true);
      assert.equal(rb.state, RUN_STATES.ROLLED_BACK);
      assert.equal(readFileSync(join(ws, 'src/hello.txt'), 'utf8'), 'before\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('patch-only apply --verify executes verifyCommands and allows direct approve', async () => {
    const base = createTempDir('crd-patch-verify-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/val.txt': 'v1\n' });
      const fake = createFakeCodex(base);
      fake.setSpec({
        lastMessage: '--- a/src/val.txt\n+++ b/src/val.txt\n@@ -1 +1 @@\n-v1\n+v2\n',
      });
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const disp = await dispatchRun({
        dataDir,
        conversationId: 'conv-pv',
        contract: {
          workspace: ws,
          goal: 'bump v1->v2',
          writeScopes: ['src/**'],
          workspaceMode: 'patch-only',
          sandbox: 'read-only',
          verifyCommands: ['node -e "process.exit(0)"'],
        },
      }, deps);
      assert.equal(disp.ok, true);
      assert.equal(disp.state, RUN_STATES.PATCH_READY);

      const app = await applyPatchRun({ dataDir, runId: disp.runId, verify: true }, deps);
      assert.equal(app.ok, true);
      assert.equal(app.state, RUN_STATES.APPLIED);
      assert.equal(app.patchVerified, true);
      assert.equal(app.verifyReceipts.length, 1);
      assert.equal(app.verifyReceipts[0].ok, true);

      const appr = await approveRun({
        dataDir,
        runId: disp.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/val.txt', state: 'inspected' }],
        },
      }, deps);
      assert.equal(appr.ok, true);
      assert.equal(appr.state, RUN_STATES.APPROVED);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 review regressions (Critical-1/2, Major-1..5)', () => {
  test('Critical-1: Git C-style octal escaped sensitive paths are rejected (exitCode 2) while valid UTF-8 octal paths succeed', () => {
    const base = createTempDir('crd-c1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/.env': 'ORIG_ENV=1\n',
        'src/secret.key': 'ORIG_KEY\n',
        'src/猫.txt': 'meow-1\n',
      });

      const envAttackPatch = [
        'diff --git "a/src/\\056env" "b/src/\\056env"',
        '--- "a/src/\\056env"',
        '+++ "b/src/\\056env"',
        '@@ -1 +1 @@',
        '-ORIG_ENV=1',
        '+PWNED_ENV=1',
        '',
      ].join('\n');

      const valEnv = validatePatchPaths(envAttackPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valEnv.ok, false);
      assert.equal(valEnv.exitCode, EXIT_CODES.INVALID_CONTRACT);
      const appEnv = applyUnifiedDiff({ patchText: envAttackPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appEnv.ok, false);
      assert.equal(appEnv.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'src/.env'), 'utf8'), 'ORIG_ENV=1\n');

      const keyAttackPatch = [
        '--- "a/src/secret.\\153ey"',
        '+++ "b/src/secret.\\153ey"',
        '@@ -1 +1 @@',
        '-ORIG_KEY',
        '+PWNED_KEY',
        '',
      ].join('\n');
      const appKey = applyUnifiedDiff({ patchText: keyAttackPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appKey.ok, false);
      assert.equal(appKey.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'src/secret.key'), 'utf8'), 'ORIG_KEY\n');

      // Unknown escape, unterminated quote, and control-char escape must be rejected with exitCode 2
      for (const badHeader of [
        '--- "a/src/\\x2eenv"\n+++ "b/src/\\x2eenv"\n@@ -1 +1 @@\n-a\n+b\n',
        '--- "a/src/unterminated\n+++ "b/src/unterminated\n@@ -1 +1 @@\n-a\n+b\n',
        '--- "a/src/bad\\000name"\n+++ "b/src/bad\\000name"\n@@ -1 +1 @@\n-a\n+b\n',
        '--- "a/src/bad\\nname"\n+++ "b/src/bad\\nname"\n@@ -1 +1 @@\n-a\n+b\n',
      ]) {
        const res = validatePatchPaths(badHeader, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(res.ok, false);
        assert.equal(res.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      // Valid Git octal UTF-8 encoded filename ("猫" = \347\214\253) decodes and applies cleanly
      const utf8Patch = [
        'diff --git "a/src/\\347\\214\\253.txt" "b/src/\\347\\214\\253.txt"',
        '--- "a/src/\\347\\214\\253.txt"',
        '+++ "b/src/\\347\\214\\253.txt"',
        '@@ -1 +1 @@',
        '-meow-1',
        '+meow-2',
        '',
      ].join('\n');
      const valUtf8 = validatePatchPaths(utf8Patch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valUtf8.ok, true);
      assert.deepEqual(valUtf8.files, ['src/猫.txt']);
      const appUtf8 = applyUnifiedDiff({ patchText: utf8Patch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appUtf8.ok, true);
      assert.equal(readFileSync(join(ws, 'src/猫.txt'), 'utf8'), 'meow-2\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Critical-2: single-level glob writeScopes (`src/*`) catches nested untracked escape file and rollback prunes empty dir', () => {
    const base = createTempDir('crd-c2-');
    const ws = join(base, 'ws');
    const baselineDir = join(base, 'baseline');
    try {
      initGitRepo(ws, { 'src/top.js': 'export const top = 1;\n' });
      const baseRes = captureBaseline({
        workspace: ws,
        baselineDir,
        writeScopes: ['src/*'],
        gitBin: GIT_BIN,
      });
      assert.equal(baseRes.ok, true);

      // Create untracked nested file outside `src/*`
      const nestedFile = join(ws, 'src', 'nested', 'escape.js');
      mkdirSync(dirname(nestedFile), { recursive: true });
      writeFileSync(nestedFile, 'export const escaped = true;\n', 'utf8');

      const after = scanWorkspaceAfter({
        workspace: ws,
        baseline: baseRes.baseline,
        writeScopes: ['src/*'],
        gitBin: GIT_BIN,
      });
      const diff = diffBaselineAndAfter({
        baseline: baseRes.baseline,
        after,
        baselineDir,
        workspace: ws,
        writeScopes: ['src/*'],
        gitBin: GIT_BIN,
      });

      assert.ok(diff.changedFiles.includes('src/nested/escape.js'));
      assert.ok(
        diff.scopeViolations.some((v) => v.path === 'src/nested/escape.js' && v.reason === 'outside_write_scopes'),
        'Expected outside_write_scopes violation for src/nested/escape.js',
      );

      const rb = rollbackRound({
        workspace: ws,
        baselineDir,
        changes: diff.changes,
        isGit: true,
        hasHead: true,
        gitBin: GIT_BIN,
      });
      assert.equal(rb.ok, true);
      assert.equal(existsSync(nestedFile), false);
      assert.equal(existsSync(join(ws, 'src', 'nested')), false, 'Empty nested dir should be pruned');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Major-1 & Major-2 (Case B): R1 clean + R2 scope-reverted keeps activeBaseRound=1, skips R2 in approve & rollback', async () => {
    const base = createTempDir('crd-m1m2-caseb-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, {
        'src/a.js': 'a-0\n',
        'src/b.js': 'b-0\n',
        'src/c.js': 'c-0\n',
        'outside/o.js': 'o-0\n',
      });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const deps = makeDeps({
        codexPath: fake.scriptPath,
        codexHome,
        policy: { maxRounds: 3 },
        dailyReview: { minSubstantiveFiles: 3, minChangedLines: 60 },
      });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      // R1: clean edit of 2 files (src/a.js, src/b.js)
      fake.setSpec({
        writes: [
          { path: 'src/a.js', content: 'a-1\n' },
          { path: 'src/b.js', content: 'b-1\n' },
        ],
        lastMessage: { status: 'completed', summary: 'R1', changedFiles: ['src/a.js', 'src/b.js'], commandsRun: [], unresolved: [] },
      });
      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-caseb',
        contract: { workspace: ws, goal: 'multi-round', writeScopes: ['src/**'], maxRounds: 3 },
      }, deps);
      assert.equal(r1.state, RUN_STATES.IN_REVIEW);

      // R2: scope violation touching outside/o.js
      fake.setSpec({
        writes: [{ path: 'outside/o.js', content: 'o-bad\n' }],
        lastMessage: { status: 'completed', summary: 'R2 bad', changedFiles: ['outside/o.js'], commandsRun: [], unresolved: [] },
      });
      const r2 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'revise',
          findings: [{ severity: 'major', file: 'src/a.js', line: 1, trigger: 't', impact: 'i', requiredFix: 'f' }],
        },
      }, deps);
      assert.equal(r2.state, RUN_STATES.SCOPE_VIOLATION);

      // Revert ONLY round 2 -> SCOPE_REVERTED, activeBaseRound MUST stay 1, revertedRounds=[2]
      const rb2 = await rollbackRun({ dataDir, runId: r1.runId, round: 2 }, deps);
      assert.equal(rb2.ok, true);
      assert.equal(rb2.state, RUN_STATES.SCOPE_REVERTED);
      const stAfterRb2 = getRunStatus({ dataDir, runId: r1.runId }, deps);
      assert.equal(stAfterRb2.run.activeBaseRound, 1);
      assert.deepEqual(stAfterRb2.run.revertedRounds, [2]);
      assert.equal(readFileSync(join(ws, 'outside/o.js'), 'utf8'), 'o-0\n');
      assert.equal(readFileSync(join(ws, 'src/a.js'), 'utf8'), 'a-1\n');

      // Re-rolling back already reverted round 2 is rejected as invalid_round
      const dupRb2 = await rollbackRun({ dataDir, runId: r1.runId, round: 2 }, deps);
      assert.equal(dupRb2.ok, false);
      assert.equal(dupRb2.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(dupRb2.reason, 'invalid_round');

      // User edits outside/o.js after R2 was reverted (must never be clobbered by whole-run rollback)
      writeFileSync(join(ws, 'outside/o.js'), 'o-user-legit\n', 'utf8');

      // R3: clean edit of src/c.js -> cumulative net changes across R1 + R3 = 3 files (src/a.js, src/b.js, src/c.js)
      fake.setSpec({
        writes: [{ path: 'src/c.js', content: 'c-3\n' }],
        lastMessage: { status: 'completed', summary: 'R3', changedFiles: ['src/c.js'], commandsRun: [], unresolved: [] },
      });
      const r3 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: { decision: 'revise', findings: [] },
      }, deps);
      assert.equal(r3.state, RUN_STATES.IN_REVIEW);

      // Coverage with only src/c.js fails (must include R1's a.js & b.js, NOT reverted R2's outside/o.js)
      const badCov = await approveRun({
        dataDir,
        runId: r1.runId,
        verdict: { decision: 'approve', coverage: [{ file: 'src/c.js', state: 'inspected' }] },
      }, deps);
      assert.equal(badCov.reason, 'incomplete_coverage');
      assert.deepEqual(badCov.missingFiles.sort(), ['src/a.js', 'src/b.js']);

      // Whole-run rollback restores R1 + R3 while skipping reverted R2 and preserving user's edit to outside/o.js
      const rbAll = await rollbackRun({ dataDir, runId: r1.runId }, deps);
      assert.equal(rbAll.ok, true);
      assert.equal(rbAll.exitCode, EXIT_CODES.OK);
      assert.equal(rbAll.state, RUN_STATES.ROLLED_BACK);
      assert.equal(readFileSync(join(ws, 'src/a.js'), 'utf8'), 'a-0\n');
      assert.equal(readFileSync(join(ws, 'src/b.js'), 'utf8'), 'b-0\n');
      assert.equal(readFileSync(join(ws, 'src/c.js'), 'utf8'), 'c-0\n');
      assert.equal(readFileSync(join(ws, 'outside/o.js'), 'utf8'), 'o-user-legit\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Major-2 (Case A): R1 SCOPE_REVERTED -> clean R2 -> whole-run rollback skips R1, restores R2, preserves outside edit', async () => {
    const base = createTempDir('crd-m2-casea-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/in.js': 'in-0\n', 'outside/out.js': 'out-0\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      // R1 violates scope
      fake.setSpec({
        writes: [
          { path: 'src/in.js', content: 'in-1\n' },
          { path: 'outside/out.js', content: 'out-bad\n' },
        ],
        lastMessage: { status: 'completed', summary: 'bad', changedFiles: ['src/in.js', 'outside/out.js'], commandsRun: [], unresolved: [] },
      });
      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-m2',
        contract: { workspace: ws, goal: 'fix', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(r1.state, RUN_STATES.SCOPE_VIOLATION);

      // Revert R1 -> SCOPE_REVERTED, activeBaseRound advances to 2
      const rb1 = await rollbackRun({ dataDir, runId: r1.runId, round: 1 }, deps);
      assert.equal(rb1.ok, true);
      assert.equal(rb1.state, RUN_STATES.SCOPE_REVERTED);
      const st1 = getRunStatus({ dataDir, runId: r1.runId }, deps);
      assert.equal(st1.run.activeBaseRound, 2);
      assert.deepEqual(st1.run.revertedRounds, [1]);

      // User legitimately edits outside/out.js after R1 revert
      writeFileSync(join(ws, 'outside/out.js'), 'out-user\n', 'utf8');

      // R2 cleanly edits src/in.js
      fake.setSpec({
        writes: [{ path: 'src/in.js', content: 'in-2\n' }],
        lastMessage: { status: 'completed', summary: 'clean', changedFiles: ['src/in.js'], commandsRun: [], unresolved: [] },
      });
      const r2 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: { decision: 'revise', findings: [] },
      }, deps);
      assert.equal(r2.ok, true);
      assert.equal(r2.state, RUN_STATES.IN_REVIEW);

      // Explicit rollback of round 1 (< activeBaseRound) rejected with invalid_round
      const badRound = await rollbackRun({ dataDir, runId: r1.runId, round: 1 }, deps);
      assert.equal(badRound.ok, false);
      assert.equal(badRound.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(badRound.reason, 'invalid_round');

      // Whole-run rollback succeeds cleanly (exitCode 0), restores src/in.js, leaves outside/out.js untouched
      const rbAll = await rollbackRun({ dataDir, runId: r1.runId }, deps);
      assert.equal(rbAll.ok, true);
      assert.equal(rbAll.exitCode, EXIT_CODES.OK);
      assert.equal(rbAll.state, RUN_STATES.ROLLED_BACK);
      assert.equal(readFileSync(join(ws, 'src/in.js'), 'utf8'), 'in-0\n');
      assert.equal(readFileSync(join(ws, 'outside/out.js'), 'utf8'), 'out-user\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Major-3 & Major-4: patch-only resume forces --fresh/--ephemeral exec, and rollback after R1 apply + R2 PATCH_READY restores disk', async () => {
    const base = createTempDir('crd-m3m4-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/a.txt': 'v1\n' });
      const fake = createFakeCodex(base);
      const deps = makeDeps({ codexPath: fake.scriptPath, codexHome });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      // R1 patch-only produces patch v1 -> v2 (with threadId emitted by JSONL)
      fake.setSpec({
        threadId: '22222222-3333-4444-8555-666666666666',
        lastMessage: '--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-v1\n+v2\n',
      });
      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-m3m4',
        contract: {
          workspace: ws,
          goal: 'patch v1->v2',
          writeScopes: ['src/**'],
          workspaceMode: 'patch-only',
          sandbox: 'read-only',
        },
      }, deps);
      assert.equal(r1.ok, true);
      assert.equal(r1.state, RUN_STATES.PATCH_READY);

      // Apply R1 patch -> disk now has v2, state.applied === true
      const app1 = await applyPatchRun({ dataDir, runId: r1.runId, verify: false }, deps);
      assert.equal(app1.ok, true);
      assert.equal(app1.state, RUN_STATES.APPLIED);
      assert.equal(readFileSync(join(ws, 'src/a.txt'), 'utf8'), 'v2\n');

      // Major-4: resumeRun WITHOUT `fresh: true` MUST force fresh `exec` with `--ephemeral` and `-s read-only`
      fake.setSpec({
        threadId: '33333333-4444-4555-8666-777777777777',
        lastMessage: '--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-v2\n+v3\n',
      });
      const r2 = await resumeRun({
        dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'revise',
          findings: [{ severity: 'major', file: 'src/a.txt', line: 1, trigger: 'read', impact: 'need v3', requiredFix: 'change v2 to v3' }],
        },
      }, deps);
      assert.equal(r2.ok, true);
      assert.equal(r2.usedFresh, true);
      assert.equal(r2.state, RUN_STATES.PATCH_READY);
      const invs = fake.readInvocations();
      assert.equal(invs[1].kind, 'exec');
      assert.ok(invs[1].args.includes('--ephemeral'));
      assert.ok(invs[1].args.includes('-s'));
      assert.ok(invs[1].args.includes('read-only'));

      // Major-3: rollbackRun while in PATCH_READY with state.applied === true MUST restore R1 disk change!
      const rb = await rollbackRun({ dataDir, runId: r1.runId }, deps);
      assert.equal(rb.ok, true);
      assert.equal(rb.exitCode, EXIT_CODES.OK);
      assert.equal(rb.state, RUN_STATES.ROLLED_BACK);
      assert.deepEqual(rb.restored, ['src/a.txt']);
      assert.equal(readFileSync(join(ws, 'src/a.txt'), 'utf8'), 'v1\n');
      const finalSt = getRunStatus({ dataDir, runId: r1.runId }, deps);
      assert.equal(finalSt.run.applied, false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Major-5: hunk lines starting with `--- ` or `+++ ` are not parsed as file headers and preserve CRLF', () => {
    const base = createTempDir('crd-m5-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/query.sql': '-- old comment\r\nSELECT 1;\r\n-- keep\r\n',
      });

      // Unified diff deletes `-- old comment` (rendered as `--- old comment`) and adds `++ note` (`+++ note`)
      const sqlPatch = [
        'diff --git a/src/query.sql b/src/query.sql',
        '--- a/src/query.sql',
        '+++ b/src/query.sql',
        '@@ -1,3 +1,3 @@',
        '--- old comment',
        '+++ note',
        ' SELECT 1;',
        ' -- keep',
        '',
      ].join('\n');

      const val = validatePatchPaths(sqlPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(val.ok, true, `Unexpected validation errors: ${JSON.stringify(val.errors)}`);
      assert.deepEqual(val.files, ['src/query.sql']);

      const app = applyUnifiedDiff({
        patchText: sqlPatch,
        workspace: ws,
        writeScopes: ['src/**'],
        gitBin: GIT_BIN,
      });
      assert.equal(app.ok, true, `Unexpected apply error: ${app.error}`);
      const disk = readFileSync(join(ws, 'src/query.sql'), 'utf8');
      assert.equal(disk, '++ note\r\nSELECT 1;\r\n-- keep\r\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 recheck regressions (R2 Critical-1/2, Major-1, Minor-1..3)', () => {
  test('R2 Critical-1: non-a/b patch prefixes are rejected (exitCode 2) while valid a/b, /dev/null, and rename from/to pass', () => {
    const base = createTempDir('crd-r2-c1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        '.tiangong/policy.json': '{"locked":true}\n',
        'outside/target.txt': 'orig-outside\n',
        'a/old.txt': 'hello\n',
      });

      const protectedAttack = [
        '--- src/.tiangong/policy.json',
        '+++ src/.tiangong/policy.json',
        '@@ -1 +1 @@',
        '-{"locked":true}',
        '+{"locked":false}',
        '',
      ].join('\n');
      const valProt = validatePatchPaths(protectedAttack, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valProt.ok, false);
      assert.equal(valProt.exitCode, EXIT_CODES.INVALID_CONTRACT);
      const appProt = applyUnifiedDiff({ patchText: protectedAttack, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appProt.ok, false);
      assert.equal(appProt.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, '.tiangong/policy.json'), 'utf8'), '{"locked":true}\n');

      const outsideAttack = [
        '--- src/outside/target.txt',
        '+++ src/outside/target.txt',
        '@@ -1 +1 @@',
        '-orig-outside',
        '+pwned-outside',
        '',
      ].join('\n');
      const appOut = applyUnifiedDiff({ patchText: outsideAttack, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appOut.ok, false);
      assert.equal(appOut.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'outside/target.txt'), 'utf8'), 'orig-outside\n');

      // Valid rename of literal `a/old.txt` -> `b/new.txt` keeps raw rename paths intact
      const renamePatch = [
        'diff --git a/a/old.txt b/b/new.txt',
        'similarity index 100%',
        'rename from a/old.txt',
        'rename to b/new.txt',
        '',
      ].join('\n');
      const valRen = validatePatchPaths(renamePatch, { workspace: ws, writeScopes: ['a/**', 'b/**'] });
      assert.equal(valRen.ok, true, `Unexpected rename errors: ${JSON.stringify(valRen.errors)}`);
      assert.deepEqual(valRen.files.sort(), ['a/old.txt', 'b/new.txt']);
      const appRen = applyUnifiedDiff({ patchText: renamePatch, workspace: ws, writeScopes: ['a/**', 'b/**'], gitBin: GIT_BIN });
      assert.equal(appRen.ok, true, `Unexpected rename apply error: ${appRen.error}`);
      assert.equal(readFileSync(join(ws, 'b/new.txt'), 'utf8'), 'hello\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R2 Critical-2: non-BMP surrogate pairs in quoted patch paths decode accurately and lone surrogates are rejected', () => {
    const base = createTempDir('crd-r2-c2-');
    const ws = join(base, 'ws');
    const dragonChar = '\u{1F409}';
    try {
      initGitRepo(ws, {
        [`src/${dragonChar}.txt`]: 'dragon-1\n',
      });

      const nonBmpPatch = [
        `--- "a/src/${dragonChar}.txt"`,
        `+++ "b/src/${dragonChar}.txt"`,
        '@@ -1 +1 @@',
        '-dragon-1',
        '+dragon-2',
        '',
      ].join('\n');

      // Denied via extraDenyReadGlobs MUST be blocked (exitCode 2) and leave disk untouched
      const deniedVal = validatePatchPaths(nonBmpPatch, {
        workspace: ws,
        writeScopes: ['src/**'],
        extraDenyReadGlobs: [`**/${dragonChar}*`],
      });
      assert.equal(deniedVal.ok, false);
      assert.equal(deniedVal.exitCode, EXIT_CODES.INVALID_CONTRACT);
      const deniedApp = applyUnifiedDiff({
        patchText: nonBmpPatch,
        workspace: ws,
        writeScopes: ['src/**'],
        extraDenyReadGlobs: [`**/${dragonChar}*`],
        gitBin: GIT_BIN,
      });
      assert.equal(deniedApp.ok, false);
      assert.equal(deniedApp.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, `src/${dragonChar}.txt`), 'utf8'), 'dragon-1\n');

      // Exact writeScope matching the non-BMP filename MUST decode accurately and apply cleanly
      const exactVal = validatePatchPaths(nonBmpPatch, {
        workspace: ws,
        writeScopes: [`src/${dragonChar}.txt`],
      });
      assert.equal(exactVal.ok, true, `Unexpected non-BMP errors: ${JSON.stringify(exactVal.errors)}`);
      assert.deepEqual(exactVal.files, [`src/${dragonChar}.txt`]);
      const exactApp = applyUnifiedDiff({
        patchText: nonBmpPatch,
        workspace: ws,
        writeScopes: [`src/${dragonChar}.txt`],
        gitBin: GIT_BIN,
      });
      assert.equal(exactApp.ok, true, `Unexpected apply error: ${exactApp.error}`);
      assert.equal(readFileSync(join(ws, `src/${dragonChar}.txt`), 'utf8'), 'dragon-2\n');

      // Unpaired high or low surrogate code units in quoted paths MUST fail with exitCode 2
      for (const badChar of ['\uD83D', '\uDC09', '\uD83Dx']) {
        const badPatch = `--- "a/src/${badChar}.txt"\n+++ "b/src/${badChar}.txt"\n@@ -1 +1 @@\n-a\n+b\n`;
        const res = validatePatchPaths(badPatch, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(res.ok, false);
        assert.equal(res.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R2 Major-1: real git diff with spaced filenames passes while malformed/ambiguous diff --git headers fail-closed', () => {
    const base = createTempDir('crd-r2-m1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/my file.txt': 'line-1\n' });
      writeFileSync(join(ws, 'src/my file.txt'), 'line-2\n', 'utf8');
      const realDiff = runGit(ws, ['diff']);
      // Reset workspace file to committed state before applying realDiff
      writeFileSync(join(ws, 'src/my file.txt'), 'line-1\n', 'utf8');

      const valSpaced = validatePatchPaths(realDiff, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valSpaced.ok, true, `Unexpected spaced diff errors: ${JSON.stringify(valSpaced.errors)}`);
      assert.deepEqual(valSpaced.files, ['src/my file.txt']);
      const appSpaced = applyUnifiedDiff({ patchText: realDiff, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appSpaced.ok, true, `Unexpected spaced apply error: ${appSpaced.error}`);
      assert.equal(readFileSync(join(ws, 'src/my file.txt'), 'utf8'), 'line-2\n');

      // Missing space after closing quote, trailing garbage, ambiguous ` b/`, and spaced out-of-scope all fail (exitCode 2)
      for (const badPatch of [
        'diff --git "a/src/a.txt"b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-1\n+2\n',
        'diff --git "a/src/a.txt" "b/src/a.txt"extra\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-1\n+2\n',
        'diff --git a/src/x b/y.txt b/src/z.txt\n--- a/src/x.txt\n+++ b/src/z.txt\n@@ -1 +1 @@\n-1\n+2\n',
        'diff --git a/outside/my file.txt b/outside/my file.txt\n--- a/outside/my file.txt\n+++ b/outside/my file.txt\n@@ -1 +1 @@\n-1\n+2\n',
      ]) {
        const res = validatePatchPaths(badPatch, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(res.ok, false);
        assert.equal(res.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R2 Minor-1: rollbackRun with round: null performs whole-run ROLLED_BACK (not SCOPE_REVERTED) and runs Q5 cleanup', async () => {
    const base = createTempDir('crd-r2-min1-');
    const ws = join(base, 'ws');
    const dataDir = join(base, 'data');
    const codexHome = join(base, 'codex-home');
    try {
      initGitRepo(ws, { 'src/in.js': 'in-0\n', 'outside/out.js': 'out-0\n' });
      writeCodexConfig(codexHome, '[windows]\nsandbox = "elevated"\n');
      const fake = createFakeCodex(base);
      const tid = '44444444-5555-4666-8777-888888888888';
      fake.setSpec({
        threadId: tid,
        writes: [
          { path: 'src/in.js', content: 'in-1\n' },
          { path: 'outside/out.js', content: 'out-1\n' },
        ],
        lastMessage: { status: 'completed', summary: 'scope viol', changedFiles: ['src/in.js', 'outside/out.js'], commandsRun: [], unresolved: [] },
      });

      const deps = makeDeps({
        codexPath: fake.scriptPath,
        codexHome,
        policy: { autoDeleteThreadOnClose: true },
      });
      setWorkspaceTrust({ dataDir, workspace: ws }, deps);

      const r1 = await dispatchRun({
        dataDir,
        conversationId: 'conv-null-round',
        contract: { workspace: ws, goal: 'edit', writeScopes: ['src/**'] },
      }, deps);
      assert.equal(r1.state, RUN_STATES.SCOPE_VIOLATION);

      const rb = await rollbackRun({ dataDir, runId: r1.runId, round: null }, deps);
      assert.equal(rb.ok, true);
      assert.equal(rb.state, RUN_STATES.ROLLED_BACK);
      assert.equal(rb.threadDeleted, true);
      assert.equal(readFileSync(join(ws, 'src/in.js'), 'utf8'), 'in-0\n');
      assert.equal(readFileSync(join(ws, 'outside/out.js'), 'utf8'), 'out-0\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R2 Minor-2: multi-file patch without diff --git headers resets CRLF state on --- so new LF file stays pure LF', () => {
    const base = createTempDir('crd-r2-min2-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/crlf.txt': 'lineA\r\nlineB\r\n' });

      const multiFilePatch = [
        '--- a/src/crlf.txt',
        '+++ b/src/crlf.txt',
        '@@ -1,2 +1,2 @@',
        ' lineA',
        '-lineB',
        '+lineC',
        '--- /dev/null',
        '+++ b/src/new-lf.txt',
        '@@ -0,0 +1,2 @@',
        '+hello',
        '+world',
        '',
      ].join('\n');

      const app = applyUnifiedDiff({ patchText: multiFilePatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(app.ok, true, `Unexpected multi-file apply error: ${app.error}`);
      assert.equal(readFileSync(join(ws, 'src/crlf.txt'), 'utf8'), 'lineA\r\nlineC\r\n');
      assert.equal(readFileSync(join(ws, 'src/new-lf.txt'), 'utf8'), 'hello\nworld\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R2 Minor-3: truncated or malformed hunk body lines are rejected by validatePatchPaths with exitCode 2', () => {
    const base = createTempDir('crd-r2-min3-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/ok.txt': 'a\n' });

      const truncatedHunkPatch = [
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        '@@ -1,20 +1,20 @@',
        '--- a/.env',
        '+++ b/.env',
        '',
      ].join('\n');
      const resTrunc = validatePatchPaths(truncatedHunkPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(resTrunc.ok, false);
      assert.equal(resTrunc.exitCode, EXIT_CODES.INVALID_CONTRACT);

      const nonBodyInsideHunk = [
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1,5 +1,5 @@',
        'diff --git a/.env b/.env',
        '--- a/.env',
        '+++ b/.env',
        '',
      ].join('\n');
      const resNonBody = validatePatchPaths(nonBodyInsideHunk, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(resNonBody.ok, false);
      assert.equal(resNonBody.exitCode, EXIT_CODES.INVALID_CONTRACT);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 final-audit adversarial regressions (R3 Critical-1/2, Major-1)', () => {
  test('R3 Critical-1: UTF-8 BOM (octal \\357\\273\\277 and literal \\uFEFF) in quoted paths is preserved and rejected (exitCode 2)', () => {
    const base = createTempDir('crd-r3-c1-');
    const ws = join(base, 'ws');
    const bom = '\uFEFF';
    try {
      initGitRepo(ws, {
        'src/base.txt': 'base-1\n',
        [`${bom}src/secret.txt`]: 'bom-secret\n',
      });

      const bomVectors = [
        [
          'diff --git a/src/base.txt "b/src/base.txt"',
          'similarity index 100%',
          'rename from src/base.txt',
          'rename to "\\357\\273\\277src/escape.txt"',
          '',
        ].join('\n'),
        [
          'diff --git a/src/base.txt "b/src/base.txt"',
          'similarity index 100%',
          'rename from src/base.txt',
          `rename to "${bom}src/literal-bom.txt"`,
          '',
        ].join('\n'),
        [
          'diff --git a/src/base.txt b/src/out.txt',
          'similarity index 100%',
          'rename from "\\357\\273\\277src/secret.txt"',
          'rename to src/out.txt',
          '',
        ].join('\n'),
        [
          '--- a/src/base.txt',
          '+++ "\\357\\273\\277/dev/null"',
          '@@ -1 +0,0 @@',
          '-base-1',
          '',
        ].join('\n'),
      ];

      for (const patchText of bomVectors) {
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected BOM vector rejection in validatePatchPaths: ${patchText}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected BOM vector rejection in applyUnifiedDiff: ${patchText}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/base.txt'), 'utf8'), 'base-1\n');
      assert.equal(readFileSync(join(ws, `${bom}src/secret.txt`), 'utf8'), 'bom-secret\n');
      assert.equal(existsSync(join(ws, `${bom}src/escape.txt`)), false);
      assert.equal(existsSync(join(ws, `${bom}src/literal-bom.txt`)), false);
      assert.equal(existsSync(join(ws, 'src/out.txt')), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R3 Critical-2: double-space / leading-space / tab vectors fail-closed (exitCode 2) while real git diff with spaced non-ASCII + trailing tab passes', () => {
    const base = createTempDir('crd-r3-c2-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/ok.txt': 'ok-1\n',
        'src/a.txt': 'a-1\n',
        'src/my 猫.txt': 'cat-1\n',
      });

      const whitespaceVectors = [
        'diff --git a/src/ok.txt b/src/ok.txt\nsimilarity index 100%\ncopy from src/ok.txt\ncopy to  src/leak.txt\n',
        'diff --git a/src/ok.txt b/src/ok.txt\nsimilarity index 100%\nrename from src/ok.txt\nrename to  src/b.txt\n',
        'diff --git a/src/ok.txt b/src/ok.txt\nsimilarity index 100%\nrename from  src/secret.txt\nrename to src/ok.txt\n',
        '--- a/src/ok.txt\n+++  /dev/null\n@@ -1 +0,0 @@\n-ok-1\n',
        '---  /dev/null\n+++ b/src/ok.txt\n@@ -0,0 +1 @@\n+ok-2\n',
        'diff --git a/src/ok.txt b/src/ok.txt\nsimilarity index 100%\nrename from src/ok.txt\nrename to src/ok.txt\t2026-01-01\n',
        'diff --git  a/src/ok.txt b/src/ok.txt\n--- a/src/ok.txt\n+++ b/src/ok.txt\n@@ -1 +1 @@\n-ok-1\n+ok-2\n',
        'diff --git "a/src/a.txt"  "b/src/a.txt"\n--- "a/src/a.txt"\n+++ "b/src/a.txt"\n@@ -1 +1 @@\n-a-1\n+a-2\n',
        'diff --git a/src/x "b/y "b/z.txt"\n--- a/src/ok.txt\n+++ b/src/ok.txt\n@@ -1 +1 @@\n-ok-1\n+ok-2\n',
      ];

      for (const patchText of whitespaceVectors) {
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected whitespace/tab rejection in validatePatchPaths: ${patchText}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected whitespace/tab rejection in applyUnifiedDiff: ${patchText}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/ok.txt'), 'utf8'), 'ok-1\n');
      assert.equal(readFileSync(join(ws, 'src/a.txt'), 'utf8'), 'a-1\n');

      // Real git diff on spaced non-ASCII file (emits quoted octal path with optional trailing \t on ---/+++) passes
      writeFileSync(join(ws, 'src/my 猫.txt'), 'cat-2\n', 'utf8');
      const realSpacedUnicodeDiff = runGit(ws, ['diff']);
      writeFileSync(join(ws, 'src/my 猫.txt'), 'cat-1\n', 'utf8');
      // Also test explicit trailing tab timestamp on --- / +++ lines
      const withTabTimestamp = realSpacedUnicodeDiff
        .replace(/^(--- .+)$/m, '$1\t2026-12-18 00:00:00 +0000')
        .replace(/^(\+\+\+ .+)$/m, '$1\t2026-12-18 00:00:00 +0000');

      const valReal = validatePatchPaths(withTabTimestamp, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valReal.ok, true, `Unexpected real spaced non-ASCII diff errors: ${JSON.stringify(valReal.errors)}`);
      assert.deepEqual(valReal.files, ['src/my 猫.txt']);
      const appReal = applyUnifiedDiff({ patchText: withTabTimestamp, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appReal.ok, true, `Unexpected apply error: ${appReal.error}`);
      assert.equal(readFileSync(join(ws, 'src/my 猫.txt'), 'utf8'), 'cat-2\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R3 Major-1: symlink rewrite via `index <oid>..<oid> 120000` is rejected (exitCode 2) leaving disk unchanged', () => {
    const base = createTempDir('crd-r3-m1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/link.txt': 'target-old\n' });
      const symlinkRewritePatch = [
        'diff --git a/src/link.txt b/src/link.txt',
        'index 1111111..2222222 120000',
        '--- a/src/link.txt',
        '+++ b/src/link.txt',
        '@@ -1 +1 @@',
        '-target-old',
        '+../.env',
        '',
      ].join('\n');

      const val = validatePatchPaths(symlinkRewritePatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(val.ok, false);
      assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
      const app = applyUnifiedDiff({ patchText: symlinkRewritePatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(app.ok, false);
      assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'src/link.txt'), 'utf8'), 'target-old\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 final2 dual-layer regressions (R4 Critical-1/2/3 + Git oracle)', () => {
  test('R4 Critical-1: overflowing @@ headers and orphan @@ outside file sections are rejected (exitCode 2) leaving disk unchanged', () => {
    const base = createTempDir('crd-r4-c1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/ok.txt': 'ok-1\n',
        '.env': 'SECRET=1\n',
      });

      const rawOverflowOld = [
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '',
        '@@ -18446744073709551616,1 +1,1 @@',
        '--- a/.env',
        '+++ b/.env',
        '@@ -1 +1 @@',
        '-SECRET=1',
        '+PWNED=1',
        '',
      ].join('\n');

      const rawOverflowNew = [
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '',
        '@@ -1,1 +18446744073709551616,1 @@',
        '--- a/.env',
        '+++ b/.env',
        '@@ -1 +1 @@',
        '-SECRET=1',
        '+PWNED=1',
        '',
      ].join('\n');

      const fencedLeadingOverflowRaw = [
        '```diff',
        '@@ -99999999999999999999999,1 +1,1 @@',
        '--- /dev/null',
        '+++ b/.tiangong/pwned.json',
        '@@ -0,0 +1 @@',
        '+{"pwned":true}',
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '```',
      ].join('\n');
      const extractedFenced = extractUnifiedDiff(fencedLeadingOverflowRaw);
      assert.equal(extractedFenced.ok, true);

      const orphanHunk = [
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '--- a/src/ok.txt',
        '+++ b/src/ok.txt',
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '',
      ].join('\n');

      for (const patchText of [rawOverflowOld, rawOverflowNew, extractedFenced.patch, orphanHunk]) {
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected R4 Critical-1 rejection in validatePatchPaths: ${patchText}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected R4 Critical-1 rejection in applyUnifiedDiff: ${patchText}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/ok.txt'), 'utf8'), 'ok-1\n');
      assert.equal(readFileSync(join(ws, '.env'), 'utf8'), 'SECRET=1\n');
      assert.equal(existsSync(join(ws, '.tiangong/pwned.json')), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R4 Critical-2 & backslash: space-separated traditional timestamps and backslash paths are rejected (exitCode 2) while git diff & tab-timestamp patches pass', () => {
    const base = createTempDir('crd-r4-c2-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/ok.txt': 'ok-1\n',
        'src/my file.txt': 'space-1\n',
        'src/secret.pem': 'PEM-ORIG\n',
        'src/.env': 'ENV-ORIG=1\n',
        'src/secret.txt': 'TXT-ORIG\n',
      });

      const vectors = [
        {
          patchText: [
            '--- a/src/secret.pem 2026-01-01',
            '+++ b/src/secret.pem 2026-01-01',
            '@@ -1 +1 @@',
            '-PEM-ORIG',
            '+PEM-PWNED',
            '',
          ].join('\n'),
          extraDenyReadGlobs: [],
        },
        {
          patchText: [
            '--- /dev/null',
            '+++ b/src/evil.pem 2026-01-01',
            '@@ -0,0 +1 @@',
            '+EVIL-PEM',
            '',
          ].join('\n'),
          extraDenyReadGlobs: [],
        },
        {
          patchText: [
            'diff --git a/src/ok.txt b/src/ok.txt',
            '--- a/src/ok.txt',
            '+++ b/src/ok.txt',
            '@@ -1 +1 @@',
            '-ok-1',
            '+ok-2',
            '--- a/src/.env 2026-01-01 00:00:00',
            '+++ b/src/.env 2026-01-01 00:00:00',
            '@@ -1 +1 @@',
            '-ENV-ORIG=1',
            '+ENV-PWNED=1',
            '',
          ].join('\n'),
          extraDenyReadGlobs: [],
        },
        {
          patchText: [
            '--- a/src/secret.txt 2026-01-01',
            '+++ b/src/secret.txt 2026-01-01',
            '@@ -1 +1 @@',
            '-TXT-ORIG',
            '+TXT-PWNED',
            '',
          ].join('\n'),
          extraDenyReadGlobs: ['src/secret.txt'],
        },
        {
          patchText: [
            '--- /dev/null',
            '+++ "b/src\\\\esc.txt"',
            '@@ -0,0 +1 @@',
            '+BACKSLASH',
            '',
          ].join('\n'),
          extraDenyReadGlobs: [],
        },
      ];

      for (const { patchText, extraDenyReadGlobs } of vectors) {
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'], extraDenyReadGlobs });
        assert.equal(val.ok, false, `Expected R4 Critical-2 rejection in validatePatchPaths: ${patchText}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({
          patchText,
          workspace: ws,
          writeScopes: ['src/**'],
          extraDenyReadGlobs,
          gitBin: GIT_BIN,
        });
        assert.equal(app.ok, false, `Expected R4 Critical-2 rejection in applyUnifiedDiff: ${patchText}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/secret.pem'), 'utf8'), 'PEM-ORIG\n');
      assert.equal(readFileSync(join(ws, 'src/.env'), 'utf8'), 'ENV-ORIG=1\n');
      assert.equal(readFileSync(join(ws, 'src/secret.txt'), 'utf8'), 'TXT-ORIG\n');
      assert.equal(readFileSync(join(ws, 'src/ok.txt'), 'utf8'), 'ok-1\n');
      assert.equal(existsSync(join(ws, 'src/evil.pem')), false);

      // Positive 1: real git diff on spaced filename still passes Layer 1 + Layer 2 oracle
      writeFileSync(join(ws, 'src/my file.txt'), 'space-2\n', 'utf8');
      const spacedGitDiff = runGit(ws, ['diff']);
      writeFileSync(join(ws, 'src/my file.txt'), 'space-1\n', 'utf8');
      const appSpaced = applyUnifiedDiff({ patchText: spacedGitDiff, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appSpaced.ok, true, `Unexpected spaced git diff failure: ${appSpaced.error}`);
      assert.equal(readFileSync(join(ws, 'src/my file.txt'), 'utf8'), 'space-2\n');

      // Positive 2: traditional patch with tab-separated timestamp still passes Layer 1 + Layer 2 oracle
      const tabTimestampPatch = [
        '--- a/src/ok.txt\t2026-01-01 00:00:00 +0000',
        '+++ b/src/ok.txt\t2026-01-01 00:00:00 +0000',
        '@@ -1 +1 @@',
        '-ok-1',
        '+ok-2',
        '',
      ].join('\n');
      const appTab = applyUnifiedDiff({ patchText: tabTimestampPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appTab.ok, true, `Unexpected tab-timestamp patch failure: ${appTab.error}`);
      assert.equal(readFileSync(join(ws, 'src/ok.txt'), 'utf8'), 'ok-2\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R4 Critical-3: mode whitelist rejects octal/permission/whitespace/+/submodule variants while allowing 100644/100755 & bare index', () => {
    const base = createTempDir('crd-r4-c3-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/existing.txt': 'orig\n' });

      const badNewFileModes = [
        '0120000',
        '120777',
        '120644',
        ' 120000',
        '\t120000',
        '+120000',
        '160000',
      ];
      for (const badMode of badNewFileModes) {
        const patchText = [
          'diff --git a/src/sym.txt b/src/sym.txt',
          `new file mode ${badMode}`,
          '--- /dev/null',
          '+++ b/src/sym.txt',
          '@@ -0,0 +1 @@',
          '+../.env',
          '',
        ].join('\n');
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected rejection for new file mode ${JSON.stringify(badMode)}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected apply rejection for new file mode ${JSON.stringify(badMode)}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      const deletedModePatch = [
        'diff --git a/src/existing.txt b/src/existing.txt',
        'deleted file mode 0120000',
        '--- a/src/existing.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-orig',
        '',
      ].join('\n');
      assert.equal(validatePatchPaths(deletedModePatch, { workspace: ws, writeScopes: ['src/**'] }).exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(applyUnifiedDiff({ patchText: deletedModePatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN }).exitCode, EXIT_CODES.INVALID_CONTRACT);

      for (const badIndexSuffix of [' 0120000', ' 120777', '  120000', '\t120000']) {
        const patchText = [
          'diff --git a/src/existing.txt b/src/existing.txt',
          `index 1111111..2222222${badIndexSuffix}`,
          '--- a/src/existing.txt',
          '+++ b/src/existing.txt',
          '@@ -1 +1 @@',
          '-orig',
          '+../.env',
          '',
        ].join('\n');
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected rejection for index suffix ${JSON.stringify(badIndexSuffix)}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected apply rejection for index suffix ${JSON.stringify(badIndexSuffix)}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/existing.txt'), 'utf8'), 'orig\n');
      assert.equal(existsSync(join(ws, 'src/sym.txt')), false);

      // Positive: valid 100644, 100755, and bare `index <oid>..<oid>` (no mode suffix) pass cleanly
      const goodPatch = [
        'diff --git a/src/reg644.txt b/src/reg644.txt',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/src/reg644.txt',
        '@@ -0,0 +1 @@',
        '+hello-644',
        'diff --git a/src/exec755.sh b/src/exec755.sh',
        'new file mode 100755',
        'index 0000000..2222222',
        '--- /dev/null',
        '+++ b/src/exec755.sh',
        '@@ -0,0 +1 @@',
        '+#!/bin/sh',
        '',
      ].join('\n');
      const valGood = validatePatchPaths(goodPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valGood.ok, true, `Unexpected good mode errors: ${JSON.stringify(valGood.errors)}`);
      const appGood = applyUnifiedDiff({ patchText: goodPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appGood.ok, true, `Unexpected good mode apply error: ${appGood.error}`);
      assert.equal(readFileSync(join(ws, 'src/reg644.txt'), 'utf8'), 'hello-644\n');
      assert.equal(readFileSync(join(ws, 'src/exec755.sh'), 'utf8'), '#!/bin/sh\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 final3 closed-grammar & summary-oracle regressions (R5 Critical-1/2, Major-1)', () => {
  test('R5 Critical-1: rename old/new and unrecognized non-hunk lines are rejected (exitCode 2) while all valid rename/copy forms pass summary oracle', () => {
    const base = createTempDir('crd-r5-c1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        '.env': 'TOP_SECRET=1\n',
        '.tiangong/policy.json': '{"strict":true}\n',
        'src/ok.txt': 'ok-1\n',
        'src/a.txt': 'same-dir\n',
        'src/old/f.txt': 'nested-file\n',
        'src/m.txt': 'move-into-sub\n',
        'a/x.txt': 'cross-dir\n',
        'src/my 猫.txt': 'unicode-space\n',
        'src/c1.txt': 'copy-src\n',
        'src/rmode.sh': 'echo hi\n',
      });

      const attackVectors = [
        // Fenced diff with `rename old .env`
        [
          '--- a/src/ok.txt',
          '+++ b/src/ok.txt',
          '@@ -1 +1 @@',
          '-ok-1',
          '+ok-2',
          'diff --git a/src/ok.txt b/src/exfil.txt',
          'similarity index 100%',
          'rename old .env',
          'rename new src/exfil.txt',
          '',
        ].join('\n'),
        // Quoted `rename old ".env"` without similarity index
        [
          'diff --git a/src/ok.txt b/src/exfil2.txt',
          'rename old ".env"',
          'rename new src/exfil2.txt',
          '',
        ].join('\n'),
        // Octal escaped `rename old "\056env"`
        [
          'diff --git a/src/ok.txt b/src/exfil3.txt',
          'similarity index 100%',
          'rename old "\\056env"',
          'rename new src/exfil3.txt',
          '',
        ].join('\n'),
        // `rename old .tiangong/policy.json`
        [
          'diff --git a/src/ok.txt b/src/pwn2.json',
          'similarity index 100%',
          'rename old .tiangong/policy.json',
          'rename new src/pwn2.json',
          '',
        ].join('\n'),
        // Unrecognized stray non-hunk line (closed-grammar enforcement)
        [
          'some random prose header',
          '--- a/src/ok.txt',
          '+++ b/src/ok.txt',
          '@@ -1 +1 @@',
          '-ok-1',
          '+ok-2',
          '',
        ].join('\n'),
        // Git metadata header outside diff --git section
        [
          'rename from src/a.txt',
          'rename to src/b.txt',
          '',
        ].join('\n'),
      ];

      for (const patchText of attackVectors) {
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected R5 Critical-1 rejection in validatePatchPaths: ${patchText}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected R5 Critical-1 rejection in applyUnifiedDiff: ${patchText}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, '.env'), 'utf8'), 'TOP_SECRET=1\n');
      assert.equal(readFileSync(join(ws, '.tiangong/policy.json'), 'utf8'), '{"strict":true}\n');
      assert.equal(existsSync(join(ws, 'src/exfil.txt')), false);
      assert.equal(existsSync(join(ws, 'src/pwn2.json')), false);

      // Positive checks: all valid rename/copy forms + rename with 100644 => 100755 mode change
      const validRenamesPatch = [
        // 1. Same-dir rename -> summary `src/{a.txt => b.txt} (100%)`
        'diff --git a/src/a.txt b/src/b.txt',
        'similarity index 100%',
        'rename from src/a.txt',
        'rename to src/b.txt',
        // 2. Nested-dir rename -> summary `src/{old => new}/f.txt (100%)`
        'diff --git a/src/old/f.txt b/src/new/f.txt',
        'similarity index 100%',
        'rename from src/old/f.txt',
        'rename to src/new/f.txt',
        // 3. Move into subdir (empty oldMid) -> summary `src/{ => sub}/m.txt (100%)`
        'diff --git a/src/m.txt b/src/sub/m.txt',
        'similarity index 100%',
        'rename from src/m.txt',
        'rename to src/sub/m.txt',
        // 4. Cross-dir rename -> summary `a/x.txt => b/y.txt (100%)`
        'diff --git a/a/x.txt b/b/y.txt',
        'similarity index 100%',
        'rename from a/x.txt',
        'rename to b/y.txt',
        // 5. Spaced non-ASCII rename
        'diff --git "a/src/my \\347\\214\\253.txt" "b/src/my \\351\\276\\231.txt"',
        'similarity index 100%',
        'rename from "src/my \\347\\214\\253.txt"',
        'rename to "src/my \\351\\276\\231.txt"',
        // 6. Copy
        'diff --git a/src/c1.txt b/src/c2.txt',
        'similarity index 100%',
        'copy from src/c1.txt',
        'copy to src/c2.txt',
        // 7. Rename + mode change 100644 => 100755 (triggers filename-less `mode change 100644 => 100755`)
        'diff --git a/src/rmode.sh b/src/rmode-exec.sh',
        'old mode 100644',
        'new mode 100755',
        'similarity index 100%',
        'rename from src/rmode.sh',
        'rename to src/rmode-exec.sh',
        '',
      ].join('\n');

      const scopes = ['src/**', 'a/**', 'b/**'];
      const valGood = validatePatchPaths(validRenamesPatch, { workspace: ws, writeScopes: scopes });
      assert.equal(valGood.ok, true, `Unexpected valid rename errors: ${JSON.stringify(valGood.errors)}`);
      const appGood = applyUnifiedDiff({ patchText: validRenamesPatch, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appGood.ok, true, `Unexpected valid rename apply error: ${appGood.error}`);
      assert.equal(readFileSync(join(ws, 'src/b.txt'), 'utf8'), 'same-dir\n');
      assert.equal(readFileSync(join(ws, 'src/new/f.txt'), 'utf8'), 'nested-file\n');
      assert.equal(readFileSync(join(ws, 'src/sub/m.txt'), 'utf8'), 'move-into-sub\n');
      assert.equal(readFileSync(join(ws, 'b/y.txt'), 'utf8'), 'cross-dir\n');
      assert.equal(readFileSync(join(ws, 'src/my 龙.txt'), 'utf8'), 'unicode-space\n');
      assert.equal(readFileSync(join(ws, 'src/c2.txt'), 'utf8'), 'copy-src\n');
      assert.equal(readFileSync(join(ws, 'src/rmode-exec.sh'), 'utf8'), 'echo hi\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R5 Critical-2: non-canonical `index` header variants with 120000 are rejected (exitCode 2) leaving disk unchanged', () => {
    const base = createTempDir('crd-r5-c2-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/link.txt': 'src/ok.txt\n' });

      const badIndexLines = [
        'index  1111111..2222222 120000',
        'index \t1111111..2222222 120000',
        'index z..z 120000',
        'index .. 120000',
        'index 1111111...2222222 120000',
        'index 111 ..222 120000',
      ];

      for (const badIndex of badIndexLines) {
        const patchText = [
          'diff --git a/src/link.txt b/src/link.txt',
          badIndex,
          '--- a/src/link.txt',
          '+++ b/src/link.txt',
          '@@ -1 +1 @@',
          '-src/ok.txt',
          '+../.env',
          '',
        ].join('\n');
        const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
        assert.equal(val.ok, false, `Expected R5 Critical-2 rejection for ${JSON.stringify(badIndex)}`);
        assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
        const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
        assert.equal(app.ok, false, `Expected R5 Critical-2 apply rejection for ${JSON.stringify(badIndex)}`);
        assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
      }

      assert.equal(readFileSync(join(ws, 'src/link.txt'), 'utf8'), 'src/ok.txt\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R5 Major-1: CRLF-encoded no-hunk mode-change and empty create/delete patches fall back safely to lf strategy while malicious CRLF mode change is rejected', () => {
    const base = createTempDir('crd-r5-m1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/script.sh': 'echo 1\n',
        'src/empty.txt': '',
      });

      const crlfModeChange = [
        'diff --git a/src/script.sh b/src/script.sh',
        'old mode 100644',
        'new mode 100755',
        '',
      ].join('\r\n');
      const resMode = applyUnifiedDiff({ patchText: crlfModeChange, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(resMode.ok, true, `Unexpected CRLF mode change error: ${resMode.error}`);
      assert.equal(resMode.exitCode, EXIT_CODES.OK);
      assert.equal(resMode.strategy, 'lf');

      const crlfCreateEmpty = [
        'diff --git a/src/brand.txt b/src/brand.txt',
        'new file mode 100644',
        'index 0000000..e69de29',
        '',
      ].join('\r\n');
      const resCreate = applyUnifiedDiff({ patchText: crlfCreateEmpty, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(resCreate.ok, true, `Unexpected CRLF empty create error: ${resCreate.error}`);
      assert.equal(resCreate.exitCode, EXIT_CODES.OK);
      assert.equal(resCreate.strategy, 'lf');
      assert.equal(existsSync(join(ws, 'src/brand.txt')), true);

      const crlfDeleteEmpty = [
        'diff --git a/src/empty.txt b/src/empty.txt',
        'deleted file mode 100644',
        'index e69de29..0000000',
        '',
      ].join('\r\n');
      const resDelete = applyUnifiedDiff({ patchText: crlfDeleteEmpty, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(resDelete.ok, true, `Unexpected CRLF empty delete error: ${resDelete.error}`);
      assert.equal(resDelete.exitCode, EXIT_CODES.OK);
      assert.equal(resDelete.strategy, 'lf');
      assert.equal(existsSync(join(ws, 'src/empty.txt')), false);

      // Malicious CRLF mode change 100644 => 120000 MUST still be rejected with exitCode 2
      const crlfEvilMode = [
        'diff --git a/src/script.sh b/src/script.sh',
        'old mode 100644',
        'new mode 120000',
        '',
      ].join('\r\n');
      const resEvil = applyUnifiedDiff({ patchText: crlfEvilMode, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(resEvil.ok, false);
      assert.equal(resEvil.exitCode, EXIT_CODES.INVALID_CONTRACT);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('L1 final4 regressions (R6 Critical-1, Major-1, Minor-1)', () => {
  test('R6 Critical-1: existing workspace symlinks & symlinked dirs are rejected (exitCode 2) across all zero-120000 patch forms', () => {
    const base = createTempDir('crd-r6-c1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, {
        'src/ok.txt': 'ok-1\n',
        'docs/note.txt': 'doc-orig\n',
      });

      let fileSymlinkCreated = false;
      try {
        symlinkSync('ok.txt', join(ws, 'src', 'sym'), 'file');
        fileSymlinkCreated = true;
      } catch (err) {
        if (!err || err.code !== 'EPERM') throw err;
      }

      let dirSymlinkCreated = false;
      try {
        symlinkSync(join(ws, 'docs'), join(ws, 'src', 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
        dirSymlinkCreated = true;
      } catch (err) {
        if (!err || err.code !== 'EPERM') throw err;
      }

      assert.ok(dirSymlinkCreated, 'Expected directory symlink/junction creation to succeed');

      if (fileSymlinkCreated) {
        const zeroModeVectors = [
          // 1. diff --git without index line
          'diff --git a/src/sym b/src/sym\n--- a/src/sym\n+++ b/src/sym\n@@ -1 +1 @@\n-ok.txt\n+../.env\n',
          // 2. diff --git with bare index <hex>..<hex> (no mode)
          'diff --git a/src/sym b/src/sym\nindex 1111111..2222222\n--- a/src/sym\n+++ b/src/sym\n@@ -1 +1 @@\n-ok.txt\n+../.env\n',
          // 3. traditional ---/+++ without diff --git
          '--- a/src/sym\n+++ b/src/sym\n@@ -1 +1 @@\n-ok.txt\n+../.env\n',
          // 4. rename + hunk targeting symlink
          'diff --git a/src/sym b/src/sym-renamed\nsimilarity index 50%\nrename from src/sym\nrename to src/sym-renamed\n--- a/src/sym\n+++ b/src/sym-renamed\n@@ -1 +1 @@\n-ok.txt\n+../.env\n',
          // 5. copy + hunk from symlink
          'diff --git a/src/sym b/src/sym-copy\nsimilarity index 50%\ncopy from src/sym\ncopy to src/sym-copy\n--- a/src/sym\n+++ b/src/sym-copy\n@@ -1 +1 @@\n-ok.txt\n+../.env\n',
        ];
        for (const patchText of zeroModeVectors) {
          const val = validatePatchPaths(patchText, { workspace: ws, writeScopes: ['src/**'] });
          assert.equal(val.ok, false, `Expected R6 Critical-1 rejection in validatePatchPaths: ${patchText}`);
          assert.equal(val.exitCode, EXIT_CODES.INVALID_CONTRACT);
          const app = applyUnifiedDiff({ patchText, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
          assert.equal(app.ok, false, `Expected R6 Critical-1 rejection in applyUnifiedDiff: ${patchText}`);
          assert.equal(app.exitCode, EXIT_CODES.INVALID_CONTRACT);
        }
        assert.equal(readlinkSync(join(ws, 'src', 'sym')), 'ok.txt');
      }

      // Writing through symlinked directory `src/linkdir -> ../docs` MUST fail with exitCode 2
      const throughDirLinkPatch = [
        'diff --git a/src/linkdir/note.txt b/src/linkdir/note.txt',
        '--- a/src/linkdir/note.txt',
        '+++ b/src/linkdir/note.txt',
        '@@ -1 +1 @@',
        '-doc-orig',
        '+doc-pwned',
        '',
      ].join('\n');
      const valDir = validatePatchPaths(throughDirLinkPatch, { workspace: ws, writeScopes: ['src/**'] });
      assert.equal(valDir.ok, false);
      assert.equal(valDir.exitCode, EXIT_CODES.INVALID_CONTRACT);
      const appDir = applyUnifiedDiff({ patchText: throughDirLinkPatch, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appDir.ok, false);
      assert.equal(appDir.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'docs/note.txt'), 'utf8'), 'doc-orig\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R6 Major-1: real git diff -B (rewrite) and rewrite + 100644=>100755 pass summary oracle while rewrite + 120000 is rejected', () => {
    const base = createTempDir('crd-r6-m1-');
    const ws = join(base, 'ws');
    try {
      const oldBody = Array.from({ length: 30 }, (_, i) => `export const oldLegacyVariableName_${i} = "previous_payload_${i}";`).join('\n') + '\n';
      const newBody = Array.from({ length: 30 }, (_, i) => `function rewrittenModernImplementation_${i}() { return ${i * 97}; }`).join('\n') + '\n';
      initGitRepo(ws, { 'src/rewrite.js': oldBody });

      // Generate real `git diff -B` (produces `dissimilarity index 100%` and `--summary` `rewrite src/rewrite.js (100%)`)
      writeFileSync(join(ws, 'src/rewrite.js'), newBody, 'utf8');
      const rewriteDiff = runGit(ws, ['diff', '-B']);
      writeFileSync(join(ws, 'src/rewrite.js'), oldBody, 'utf8');
      assert.match(rewriteDiff, /dissimilarity index \d+%/);

      const appRewrite = applyUnifiedDiff({ patchText: rewriteDiff, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appRewrite.ok, true, `Unexpected rewrite apply error: ${appRewrite.error}`);
      assert.equal(appRewrite.exitCode, EXIT_CODES.OK);
      assert.equal(readFileSync(join(ws, 'src/rewrite.js'), 'utf8'), newBody);

      // Reset and test rewrite + mode change 100644 => 100755
      writeFileSync(join(ws, 'src/rewrite.js'), oldBody, 'utf8');
      const rewriteMode755 = rewriteDiff.replace(
        /^diff --git a\/src\/rewrite\.js b\/src\/rewrite\.js\r?\n/,
        'diff --git a/src/rewrite.js b/src/rewrite.js\nold mode 100644\nnew mode 100755\n',
      );
      const appRewrite755 = applyUnifiedDiff({ patchText: rewriteMode755, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appRewrite755.ok, true, `Unexpected rewrite+755 apply error: ${appRewrite755.error}`);
      assert.equal(appRewrite755.exitCode, EXIT_CODES.OK);

      // Reset and test rewrite + disallowed mode 120000 MUST fail with exitCode 2
      writeFileSync(join(ws, 'src/rewrite.js'), oldBody, 'utf8');
      const rewriteMode120000 = rewriteDiff.replace(
        /^diff --git a\/src\/rewrite\.js b\/src\/rewrite\.js\r?\n/,
        'diff --git a/src/rewrite.js b/src/rewrite.js\nold mode 100644\nnew mode 120000\n',
      );
      const appEvil = applyUnifiedDiff({ patchText: rewriteMode120000, workspace: ws, writeScopes: ['src/**'], gitBin: GIT_BIN });
      assert.equal(appEvil.ok, false);
      assert.equal(appEvil.exitCode, EXIT_CODES.INVALID_CONTRACT);
      assert.equal(readFileSync(join(ws, 'src/rewrite.js'), 'utf8'), oldBody);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('R6 Minor-1: traditional create/delete diffs for mode/app.js, mode.js, mode-helper.js, and mode pass while new file mode 120000 fails', () => {
    const base = createTempDir('crd-r6-min1-');
    const ws = join(base, 'ws');
    try {
      initGitRepo(ws, { 'src/keep.txt': 'keep\n' });
      const scopes = ['mode/**', 'mode.js', 'mode-helper.js', 'mode', 'src/**'];

      // 1. Create mode/app.js, mode.js, mode-helper.js via traditional unified diff (emits `create mode/...` in --summary)
      const createThree = [
        '--- /dev/null',
        '+++ b/mode/app.js',
        '@@ -0,0 +1 @@',
        '+export const m = 1;',
        '--- /dev/null',
        '+++ b/mode.js',
        '@@ -0,0 +1 @@',
        '+export const m2 = 2;',
        '--- /dev/null',
        '+++ b/mode-helper.js',
        '@@ -0,0 +1 @@',
        '+export const m3 = 3;',
        '',
      ].join('\n');
      const appCreateThree = applyUnifiedDiff({ patchText: createThree, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appCreateThree.ok, true, `Unexpected mode* create error: ${appCreateThree.error}`);
      assert.equal(readFileSync(join(ws, 'mode/app.js'), 'utf8'), 'export const m = 1;\n');
      assert.equal(readFileSync(join(ws, 'mode.js'), 'utf8'), 'export const m2 = 2;\n');
      assert.equal(readFileSync(join(ws, 'mode-helper.js'), 'utf8'), 'export const m3 = 3;\n');

      // Delete all 3 via traditional unified diff (emits `delete mode/...` in --summary)
      const deleteThree = [
        '--- a/mode/app.js',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-export const m = 1;',
        '--- a/mode.js',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-export const m2 = 2;',
        '--- a/mode-helper.js',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-export const m3 = 3;',
        '',
      ].join('\n');
      const appDeleteThree = applyUnifiedDiff({ patchText: deleteThree, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appDeleteThree.ok, true, `Unexpected mode* delete error: ${appDeleteThree.error}`);
      assert.equal(existsSync(join(ws, 'mode/app.js')), false);
      assert.equal(existsSync(join(ws, 'mode.js')), false);
      assert.equal(existsSync(join(ws, 'mode-helper.js')), false);

      // 2. Create & delete bare file literally named `mode` (once `mode/` dir is removed)
      if (existsSync(join(ws, 'mode'))) rmSync(join(ws, 'mode'), { recursive: true, force: true });
      const createBareMode = '--- /dev/null\n+++ b/mode\n@@ -0,0 +1 @@\n+bare-mode\n';
      const appBareCreate = applyUnifiedDiff({ patchText: createBareMode, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appBareCreate.ok, true, `Unexpected bare mode create error: ${appBareCreate.error}`);
      assert.equal(readFileSync(join(ws, 'mode'), 'utf8'), 'bare-mode\n');

      const deleteBareMode = '--- a/mode\n+++ /dev/null\n@@ -1 +0,0 @@\n-bare-mode\n';
      const appBareDelete = applyUnifiedDiff({ patchText: deleteBareMode, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appBareDelete.ok, true, `Unexpected bare mode delete error: ${appBareDelete.error}`);
      assert.equal(existsSync(join(ws, 'mode')), false);

      // 3. Disallowed `new file mode 120000` still rejected with exitCode 2
      const badSym = [
        'diff --git a/src/bad b/src/bad',
        'new file mode 120000',
        '--- /dev/null',
        '+++ b/src/bad',
        '@@ -0,0 +1 @@',
        '+../.env',
        '',
      ].join('\n');
      const appBadSym = applyUnifiedDiff({ patchText: badSym, workspace: ws, writeScopes: scopes, gitBin: GIT_BIN });
      assert.equal(appBadSym.ok, false);
      assert.equal(appBadSym.exitCode, EXIT_CODES.INVALID_CONTRACT);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
