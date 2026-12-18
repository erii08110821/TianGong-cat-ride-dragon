import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  EXIT_CODES,
  RUN_STATES,
  approveRun,
  dispatchRun,
  resolveGitBinary,
  setWorkspaceTrust,
} from '../packages/cat-ride-dragon/src/index.mjs';
import { COMPACT_RECEIPT_MAX_BYTES } from '../packages/cat-ride-dragon/src/constants.mjs';
import { getLockPath, readLock } from '../packages/cat-ride-dragon/src/lock.mjs';
import { getIndexFilePath, getRunDir } from '../packages/cat-ride-dragon/src/store.mjs';
import { bindBlueprintConversation } from '../src/core/blueprint.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import {
  checkDragonLowQuota,
  createDragonBridgeDeps,
  redactDragonText,
  resolveDragonEffectivePolicy,
} from '../src/modules/cat-ride-dragon/bridge.mjs';
import {
  evaluateDragonCoordinatorLockGate,
  evaluateDragonPendingGate,
} from '../src/modules/cat-ride-dragon/guard.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { handleStop } from '../src/modules/quota-guard/stop.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import {
  evaluateOnDemandConfigInject,
  hasRideDragonSignal,
} from '../src/modules/quota-guard/on-demand-inject.mjs';
import { cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import { markStateKey } from '../src/core/state.mjs';
import { enableSilentMode } from '../src/modules/quota-guard/helpers.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const GIT_BIN = (() => {
  const resolved = resolveGitBinary({ env: process.env, platform: process.platform });
  if (resolved.ok && resolved.command) return resolved.command;
  if (process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\cmd\\git.exe')) {
    return 'C:\\Program Files\\Git\\cmd\\git.exe';
  }
  return 'git';
})();

function createTempDir(prefix = 'tg-crd-guard-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(wsDir, files = {}) {
  mkdirSync(wsDir, { recursive: true });
  execFileSync(GIT_BIN, ['init'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['config', 'user.email', 'test@tiangong.local'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['config', 'user.name', 'TianGong Test'], { cwd: wsDir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(wsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync(GIT_BIN, ['add', '-A'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });
}

function createFakeCodex(baseDir) {
  const specPath = join(baseDir, 'fake-codex-spec.json');
  const logPath = join(baseDir, 'fake-codex-log.jsonl');
  const scriptPath = join(baseDir, 'fake-codex.mjs');
  writeFileSync(specPath, JSON.stringify({}), 'utf8');

  const source = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const specPath = ${JSON.stringify(specPath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);

function readSpec() {
  const raw = readFileSync(specPath, 'utf8');
  return JSON.parse(raw);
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
  process.stdout.write((spec.version || 'codex-cli 0.178.0-fake') + '\\n');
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
  wsDir,
  prompt,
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
  };
}

function writeCodexConfig(codexHome, toml = '[windows]\nsandbox = "elevated"\n') {
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), toml, 'utf8');
}

function createHookEnv(prefix = 'tg-crd-hook-') {
  const root = createTempDir(prefix);
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const codexHome = join(root, 'codex-home');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  writeCodexConfig(codexHome);

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');

  function addConv(id, { agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
    sumDb
      .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentName, parentId, killed, status, '2026-12-18 08:00:00');
  }

  function writeTranscript(convId, entries) {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  }

  function setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() } = {}) {
    writeFileSync(quotaSamplesPath, JSON.stringify([
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 3_600_000,
        checkpoints: [{ atMs: now - 30_000, fraction: fiveHourPct / 100 }],
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 86_400_000,
        checkpoints: [{ atMs: now - 30_000, fraction: weeklyPct / 100 }],
      },
    ]), 'utf8');
  }

  function setByok({ active = true, detected = true, now = Date.now() } = {}) {
    writeFileSync(join(dataDir, 'byok-state.json'), JSON.stringify({
      state: { active, detected, source: 'test-fixture', updatedAt: now },
      timeline: [{ active, sinceMs: now - 60_000, source: 'test-fixture' }],
    }), 'utf8');
  }

  function configureSettings(mutator) {
    const s = cloneDefaults();
    if (typeof mutator === 'function') mutator(s);
    return saveSettings(s, { dataDir });
  }

  function cleanup() {
    try { sumDb.close(); } catch { /* noop */ }
    rmSync(root, { recursive: true, force: true });
  }

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    codexHome,
    quotaSamplesPath,
    addConv,
    writeTranscript,
    setQuota,
    setByok,
    configureSettings,
    cleanup,
  };
}

async function execCliCapture(argv, ioOpts = {}) {
  let out = '';
  let err = '';
  const exitCode = await runCatDragonCli(argv, {
    ...ioOpts,
    stdout: (chunk) => { out += String(chunk); },
    stderr: (chunk) => { err += String(chunk); },
  });
  let parsed = null;
  try {
    parsed = JSON.parse(out.trim());
  } catch {
    // ignore for non-json output
  }
  return { exitCode, stdout: out, stderr: err, json: parsed };
}

test('cli-11-commands [cli-entry]: 11 commands, contract stdin/file, compact receipt <=1536B, exit codes 0/1/2/3/4, apply --verify, cancel', async () => {
  const env = createHookEnv('tg-crd-cli11-');
  const fake = createFakeCodex(env.root);
  try {
    initGitRepo(env.workspaceRoot, {
      'src/app.js': 'export const val = 1;\n',
      'src/extra.js': 'export const x = 2;\n',
      'dirty-outside.txt': 'keep-untouched\n',
    });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80 });
    env.configureSettings((s) => {
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
      s.modules.catRideDragon.autoDeleteThreadOnClose = true;
    });

    const cliIo = {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      cwd: env.workspaceRoot,
      env: { ...process.env, CODEX_HOME: env.codexHome },
      deps: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    };

    // Invalid command / missing args -> exitCode 2
    const badCmd = await execCliCapture(['unknown-cmd', '--json'], cliIo);
    assert.equal(badCmd.exitCode, EXIT_CODES.INVALID_CONTRACT);
    assert.equal(badCmd.json?.ok, false);

    // 1. doctor
    const doc = await execCliCapture(['doctor', '--workspace', env.workspaceRoot, '--json'], cliIo);
    assert.equal(doc.exitCode, EXIT_CODES.OK);
    assert.equal(doc.json?.ok, true);
    assert.equal(doc.json?.codex?.ok, true);

    // 2. trust & --revoke
    const tr = await execCliCapture(['trust', '--workspace', env.workspaceRoot, '--json'], cliIo);
    assert.equal(tr.exitCode, EXIT_CODES.OK);
    assert.equal(tr.json?.trusted, true);

    const trRevoke = await execCliCapture(['trust', '--workspace', env.workspaceRoot, '--revoke', '--json'], cliIo);
    assert.equal(trRevoke.exitCode, EXIT_CODES.OK);
    assert.equal(trRevoke.json?.trusted, false);

    await execCliCapture(['trust', '--workspace', env.workspaceRoot, '--json'], cliIo);

    // 3. dispatch via --contract <file> with huge receipt text -> output stays <= 1536 bytes & redacted
    fake.setSpec({
      threadId: '11111111-1111-4111-8111-111111111111',
      writes: [{ path: 'src/app.js', content: 'export const val = 2;\n' }],
      commands: [{ command: 'node -e "process.exit(0)"', exit_code: 0, status: 'completed' }],
      lastMessage: {
        status: 'completed',
        summary: `Token ${['sk', 'proj', 'secret123456789012345678901234'].join('-')} ${'very-long-summary '.repeat(120)}`,
        changedFiles: Array.from({ length: 40 }, (_, i) => `src/file_${i}.js`),
        commands: [{ command: 'node -e "process.exit(0)"', exitCode: 0 }],
        unresolved: [],
      },
    });
    const contractFile = join(env.root, 'contract.json');
    writeFileSync(contractFile, JSON.stringify({
      workspace: env.workspaceRoot,
      conversationId: 'conv-cli-1',
      goal: 'Update val to 2',
      writeScopes: ['src/**'],
      verifyCommands: ['node -e "process.exit(0)"'],
    }), 'utf8');

    const disp = await execCliCapture(['dispatch', '--contract', contractFile, '--json'], cliIo);
    assert.equal(disp.exitCode, EXIT_CODES.OK);
    assert.equal(disp.json?.state, RUN_STATES.IN_REVIEW);
    assert.ok(Buffer.byteLength(disp.stdout.trim(), 'utf8') <= COMPACT_RECEIPT_MAX_BYTES, 'dispatch compact JSON must be <= 1536B');
    assert.equal(disp.stdout.includes('sk-proj-'), false);

    const runId = disp.json.runId;
    assert.ok(runId);

    // Text mode dispatch/resume must also stay <= 1536B
    fake.setSpec({
      threadId: '11111111-1111-4111-8111-111111111111',
      writes: [{ path: 'src/app.js', content: 'export const val = 3;\n' }],
      commands: [{ command: 'node -e "process.exit(0)"', exit_code: 0, status: 'completed' }],
      lastMessage: {
        status: 'completed',
        summary: 'updated in resume ' + 'x'.repeat(2500),
        changedFiles: ['src/app.js'],
        commands: [{ command: 'node -e "process.exit(0)"', exitCode: 0 }],
        unresolved: [],
      },
    });
    const verdictRevise = join(env.root, 'verdict-revise.json');
    writeFileSync(verdictRevise, JSON.stringify({
      decision: 'revise',
      findings: [{
        severity: 'major',
        file: 'src/app.js',
        line: 1,
        trigger: 'val check',
        impact: 'wrong val',
        requiredFix: 'Bump val to 3',
      }],
      coverage: [{ file: 'src/app.js', state: 'inspected' }],
    }), 'utf8');

    // 4. resume --verdict <file> (and verify text output bounded too via status/audit check)
    const res = await execCliCapture(['resume', '--run', runId, '--verdict', verdictRevise, '--json'], cliIo);
    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.json?.round, 2);
    assert.ok(Buffer.byteLength(res.stdout.trim(), 'utf8') <= COMPACT_RECEIPT_MAX_BYTES, 'resume compact JSON must be <= 1536B');

    // 5. status
    const st = await execCliCapture(['status', '--run', runId, '--json'], cliIo);
    assert.equal(st.exitCode, EXIT_CODES.OK);
    assert.equal(st.json?.run?.runId, runId);
    assert.equal(st.json?.run?.events, undefined, 'status should not dump raw events.jsonl array');

    // Missing run -> exitCode 1
    const missingSt = await execCliCapture(['status', '--run', 'no-such-run-id', '--json'], cliIo);
    assert.equal(missingSt.exitCode, EXIT_CODES.ERROR);

    // 6. audit --hygiene
    const aud = await execCliCapture(['audit', '--run', runId, '--round', '2', '--hygiene', '--json'], cliIo);
    assert.equal(aud.exitCode, EXIT_CODES.OK);
    assert.ok(Array.isArray(aud.json?.changedFiles));

    // 7. approve (using --verdict - via stdinText)
    const app = await execCliCapture(['approve', '--run', runId, '--verdict', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        decision: 'approve',
        coverage: [{ file: 'src/app.js', state: 'inspected' }],
        verified: ['node -e "process.exit(0)" -> exit 0'],
      }),
    });
    assert.equal(app.exitCode, EXIT_CODES.OK);
    assert.equal(app.json?.state, RUN_STATES.APPROVED);

    // 8. patch-only + apply --verify + approve
    const lfPatch = [
      'Here is the unified diff:',
      '```diff',
      '--- a/src/extra.js',
      '+++ b/src/extra.js',
      '@@ -1 +1 @@',
      '-export const x = 2;',
      '+export const x = 99;',
      '```',
    ].join('\n');
    fake.setSpec({
      threadId: '22222222-2222-4222-8222-222222222222',
      writes: [],
      commands: [],
      lastMessage: lfPatch,
    });
    const patchDisp = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-patch-cli', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        workspace: env.workspaceRoot,
        goal: 'Bump x to 99 via patch-only',
        writeScopes: ['src/**'],
        workspaceMode: 'patch-only',
        sandbox: 'read-only',
        verifyCommands: ['node -e "process.exit(0)"'],
      }),
    });
    assert.equal(patchDisp.exitCode, EXIT_CODES.OK);
    assert.equal(patchDisp.json?.state, RUN_STATES.PATCH_READY);

    // 9. apply --verify
    const applied = await execCliCapture(['apply', '--run', patchDisp.json.runId, '--verify', '--json'], cliIo);
    assert.equal(applied.exitCode, EXIT_CODES.OK);
    assert.equal(applied.json?.state, RUN_STATES.APPLIED);
    assert.match(readFileSync(join(env.workspaceRoot, 'src/extra.js'), 'utf8'), /99/);

    const patchApproved = await execCliCapture(['approve', '--run', patchDisp.json.runId, '--verdict', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        decision: 'approve',
        coverage: [{ file: 'src/extra.js', state: 'inspected' }],
        verified: ['node -e "process.exit(0)" -> exit 0'],
      }),
    });
    assert.equal(patchApproved.exitCode, EXIT_CODES.OK);

    // 10. scope violation -> WARNING (exit 3) -> rollback --round 1 preserves dirty-outside.txt -> resume --fresh -> escalate
    writeFileSync(join(env.workspaceRoot, 'dirty-outside.txt'), 'uncommitted-work\n', 'utf8');
    fake.setSpec({
      threadId: '33333333-3333-4333-8333-333333333333',
      writes: [
        { path: 'src/app.js', content: 'export const val = 55;\n' },
        { path: 'outside-clean.txt', content: 'out-of-scope-violation\n' },
      ],
      commands: [],
      lastMessage: { status: 'completed', summary: 'touched outside scope', changedFiles: ['src/app.js', 'outside-clean.txt'] },
    });
    const scopeDisp = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-scope', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        workspace: env.workspaceRoot,
        goal: 'Modify src/app.js only',
        writeScopes: ['src/**'],
      }),
    });
    assert.equal(scopeDisp.exitCode, EXIT_CODES.WARNING);
    assert.equal(scopeDisp.json?.state, RUN_STATES.SCOPE_VIOLATION);

    const rb = await execCliCapture(['rollback', '--run', scopeDisp.json.runId, '--round', '1', '--json'], cliIo);
    assert.equal(rb.exitCode, EXIT_CODES.OK);
    assert.equal(rb.json?.state, RUN_STATES.SCOPE_REVERTED);
    assert.equal(existsSync(join(env.workspaceRoot, 'outside-clean.txt')), false);
    assert.equal(readFileSync(join(env.workspaceRoot, 'dirty-outside.txt'), 'utf8'), 'uncommitted-work\n');

    fake.setSpec({
      threadId: '44444444-4444-4444-8444-444444444444',
      writes: [{ path: 'src/app.js', content: 'export const val = 77;\n' }],
      commands: [],
      lastMessage: { status: 'completed', summary: 'clean fresh round', changedFiles: ['src/app.js'] },
    });
    const freshRes = await execCliCapture(['resume', '--run', scopeDisp.json.runId, '--fresh', '--verdict', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        decision: 'revise',
        findings: [{
          severity: 'major',
          file: 'src/app.js',
          line: 1,
          trigger: 'scope check',
          impact: 'reverted prior dirty changes',
          requiredFix: 'Retry inside src/** cleanly',
        }],
      }),
    });
    assert.equal(freshRes.exitCode, EXIT_CODES.OK);
    assert.equal(freshRes.json?.usedFresh, true);

    // 11. escalate -> ESCALATED
    const esc = await execCliCapture(['escalate', '--run', scopeDisp.json.runId, '--reason', 'manual check needed', '--json'], cliIo);
    assert.equal(esc.exitCode, EXIT_CODES.OK);
    assert.equal(esc.json?.state, RUN_STATES.ESCALATED);

    // 12. cancel live running job
    fake.setSpec({ sleepMs: 12000, writes: [], commands: [], lastMessage: { status: 'completed', summary: 'slow' } });
    const cancelContract = {
      runId: 'run-cli-cancel',
      workspace: env.workspaceRoot,
      conversationId: 'conv-cancel-cli',
      goal: 'Slow task for cancel test',
      writeScopes: ['src/**'],
      timeoutSec: 60,
    };
    const dispPromise = execCliCapture(['dispatch', '--contract', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify(cancelContract),
    });

    const lockPath = getLockPath(env.dataDir, workspaceHash(env.workspaceRoot));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const lk = readLock(lockPath);
      if (lk?.childPid) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const cancelRes = await execCliCapture(['cancel', '--run', 'run-cli-cancel', '--json'], cliIo);
    const dispCancelled = await dispPromise;
    assert.equal(cancelRes.exitCode, EXIT_CODES.OK);
    assert.equal(cancelRes.json?.ok, true);
    assert.equal(dispCancelled.json?.state, RUN_STATES.FAILED);
  } finally {
    env.cleanup();
  }
});

test('cli-11-commands [bridge-di]: bridge injects clamped project-policy, dailyReview Q4 thresholds, and redaction', async () => {
  const env = createHookEnv('tg-crd-bridge-');
  try {
    initGitRepo(env.workspaceRoot, { 'src/index.mjs': 'export const a = 1;\n' });
    env.configureSettings((s) => {
      s.modules.quotaGuard.dailyReview.minSubstantiveFiles = 4;
      s.modules.quotaGuard.dailyReview.minChangedLines = 80;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.maxRounds = 4;
    });

    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'policy.json'), JSON.stringify({
      version: 1,
      overrides: {
        'catRideDragon.enabled': false,
        'catRideDragon.maxRounds': 2,
        'catRideDragon.autoApprove': true,
        'catRideDragon.stopGuardEnabled': false,
        'dailyReview.minSubstantiveFiles': 5,
        'dailyReview.minChangedLines': 120,
      },
    }), 'utf8');

    const policy = resolveDragonEffectivePolicy({
      workspace: env.workspaceRoot,
      dataDir: env.dataDir,
    });
    assert.equal(policy.globalEnabled, true);
    assert.equal(policy.catRideDragon.enabled, true, 'repo policy must not override CAT_DRAGON_HARD_DENIED_KEYS');
    assert.equal(policy.catRideDragon.maxRounds, 2, 'repo policy tightens maxRounds from 4 to 2');
    assert.equal(policy.catRideDragon.stopGuardEnabled, true, 'repo policy must not disable stopGuardEnabled');
    assert.equal(policy.catRideDragon.autoApprove, undefined, 'autoApprove must never leak into policy');
    assert.equal(policy.dailyReview.minSubstantiveFiles, 5);
    assert.equal(policy.dailyReview.minChangedLines, 120);

    // Repo attempting to loosen maxRounds above global value (99) is ignored/clamped back to global 4
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'policy.json'), JSON.stringify({
      version: 1,
      overrides: { 'catRideDragon.maxRounds': 99 },
    }), 'utf8');
    const clampedUp = resolveDragonEffectivePolicy({
      workspace: env.workspaceRoot,
      dataDir: env.dataDir,
    });
    assert.equal(clampedUp.catRideDragon.maxRounds, 4);

    const fakeSecret = 'sk-proj-' + 'abc1234567890'.repeat(3);
    const homeSample = join(homedir(), '.codex', 'session-1');
    const redacted = redactDragonText(`err=${fakeSecret} home=${homeSample} bidi=\u202E`);
    assert.equal(redacted.includes('sk-proj-'), false);
    assert.equal(redacted.includes(homedir()), false);
    assert.ok(redacted.includes('<USER_HOME>'));
    assert.ok(redacted.includes('session-1'));
    assert.equal(redacted.includes('\u202E'), false);

    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      conversationId: 'conv-bridge',
    });
    const eff = await deps.resolveEffectivePolicy({ workspace: env.workspaceRoot, dataDir: env.dataDir });
    assert.equal(eff.catRideDragon.maxRounds, 4);
    assert.equal(typeof deps.workspaceKey(env.workspaceRoot), 'string');
    const wrapped = deps.wrapUntrusted('hello codex', { source: 'codex-summary' });
    assert.match(wrapped, /<untrusted-source\b/);
    const hyg = await deps.hygieneAudit({ workspace: env.workspaceRoot, files: ['src/index.mjs'], dataDir: env.dataDir });
    assert.equal(hyg.ok, true);
  } finally {
    env.cleanup();
  }
});

test('cli-11-commands [low-quota-gate]: soft-freeze & hard-stop block dispatch/resume with exit code 4, status/rollback allowed, BYOK exempts', async () => {
  const env = createHookEnv('tg-crd-quota-');
  const fake = createFakeCodex(env.root);
  try {
    initGitRepo(env.workspaceRoot, { 'src/app.js': 'export const q = 1;\n' });
    const now = Date.now();
    env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = true;
      s.modules.quotaGuard.quota.enabled = true;
      s.modules.quotaGuard.quota.swarm5hSoftFreezePct = 5;
      s.modules.quotaGuard.quota.swarm5hHardWindDownPct = 3;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });

    const cliIo = {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      cwd: env.workspaceRoot,
      env: { ...process.env, CODEX_HOME: env.codexHome },
      deps: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    };

    await execCliCapture(['trust', '--workspace', env.workspaceRoot, '--json'], cliIo);

    // Healthy quota -> dispatch works and creates a run in IN_REVIEW
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    fake.setSpec({
      writes: [{ path: 'src/app.js', content: 'export const q = 2;\n' }],
      lastMessage: { status: 'completed', summary: 'q=2', changedFiles: ['src/app.js'] },
    });
    const okDisp = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-q', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({ workspace: env.workspaceRoot, goal: 'Change q', writeScopes: ['src/**'] }),
    });
    assert.equal(okDisp.exitCode, EXIT_CODES.OK);
    const invBefore = fake.readInvocations().length;

    // Soft-freeze (5h = 4% <= 5%) -> blocks dispatch & resume with exit code 4 WITHOUT spawning codex
    env.setQuota({ fiveHourPct: 4, weeklyPct: 50, now });
    const lqSoft = checkDragonLowQuota({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      conversationId: 'conv-q',
      now,
    });
    assert.equal(lqSoft.blocked, true);
    assert.equal(lqSoft.mode, 'soft_freeze');

    const dispSoft = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-q', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({ workspace: env.workspaceRoot, goal: 'Blocked during soft freeze', writeScopes: ['src/**'] }),
    });
    assert.equal(dispSoft.exitCode, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(dispSoft.json?.reason, 'low_quota');

    const resSoft = await execCliCapture(['resume', '--run', okDisp.json.runId, '--verdict', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        decision: 'revise',
        findings: [{
          severity: 'major',
          file: 'src/app.js',
          line: 1,
          trigger: 'q check',
          impact: 'needs fix',
          requiredFix: 'fix q',
        }],
      }),
    });
    assert.equal(resSoft.exitCode, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(fake.readInvocations().length, invBefore, 'low quota must prevent codex invocation');

    // Closeout/read commands still proceed under hard-stop (5h = 2%)
    // Test escalate before closing okDisp, or escalate after creating a second run: here audit -> escalate -> rollback isn't allowed once closed, so run audit & escalate while IN_REVIEW, then rollback a fresh run
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    const okDisp2 = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-q2', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({ workspace: env.workspaceRoot, goal: 'Second run for rollback under hard-stop', writeScopes: ['src/**'] }),
    });
    assert.equal(okDisp2.exitCode, EXIT_CODES.OK);

    env.setQuota({ fiveHourPct: 2, weeklyPct: 50, now });
    const stHard = await execCliCapture(['status', '--run', okDisp.json.runId, '--json'], cliIo);
    assert.equal(stHard.exitCode, EXIT_CODES.OK);
    const audHard = await execCliCapture(['audit', '--run', okDisp.json.runId, '--json'], cliIo);
    assert.equal(audHard.exitCode, EXIT_CODES.OK);
    const escHard = await execCliCapture(['escalate', '--run', okDisp.json.runId, '--reason', 'low quota wind-down', '--json'], cliIo);
    assert.equal(escHard.exitCode, EXIT_CODES.OK);
    const rbHard = await execCliCapture(['rollback', '--run', okDisp2.json.runId, '--round', '1', '--json'], cliIo);
    assert.equal(rbHard.exitCode, EXIT_CODES.OK);

    // BYOK active exempts low-quota gate
    env.setByok({ active: true, detected: true, now });
    const lqByok = checkDragonLowQuota({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      conversationId: 'conv-q',
      now,
    });
    assert.equal(lqByok.blocked, false);
    assert.equal(lqByok.mode, 'byok');
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [stop-outside-qg-shortcircuit]: Stop gate runs with quotaGuard.enabled=false, respects exemptions, avoids duplicate dailyReview nag, and clears after approve', async () => {
  const env = createHookEnv('tg-crd-stop-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_000_000;
  try {
    initGitRepo(env.workspaceRoot, {
      'src/a.js': '1\n',
      'src/b.js': '2\n',
      'src/c.js': '3\n',
    });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-stop-top');
    env.addConv('conv-child', { parentId: 'conv-stop-top' });
    env.addConv('conv-auto', { agentName: 'automation-runner' });

    const settingsQgOff = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });

    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: env.workspaceRoot }, deps);

    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '10\n' }],
      lastMessage: { status: 'completed', summary: 'changed a', changedFiles: ['src/a.js'] },
    });
    const disp = await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-stop-top',
      contract: { workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] },
    }, deps);
    assert.equal(disp.state, RUN_STATES.IN_REVIEW);

    // 1. quotaGuard.enabled = false, catRideDragon.enabled = true, stopGuardEnabled = true -> STILL blocks Stop!

    const stopBlocked = handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '请继续',
    }, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      settings: settingsQgOff,
      now,
    });
    assert.equal(stopBlocked.decision, 'continue');
    assert.match(stopBlocked.reason, /天工猫猫骑龙未审结门禁/);

    // 2. Exemptions retained: non-NO_TOOL_CALL, !fullyIdle, continuationActive, executionNum != 0, subagent, automation, low-quota
    assert.deepEqual(handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsQgOff, now }), {});

    assert.deepEqual(handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsQgOff, now }), {});

    assert.deepEqual(handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsQgOff, now }), {});

    assert.deepEqual(handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 2,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsQgOff, now }), {});

    assert.deepEqual(handleStop({
      conversationId: 'conv-child',
      rootConversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsQgOff, now }), {});

    // 3. When both quotaGuard.dailyReview AND dragon pending gate trigger, no duplicate dailyReview nag
    env.writeTranscript('conv-stop-top', [
      { type: 'USER_INPUT', step_index: 1 },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.js', Target: '1', Replacement: 'a'.repeat(50) } }] },
      { type: 'PLANNER_RESPONSE', step_index: 3, tool_calls: [{ name: 'edit_file', args: { Path: 'src/b.js', Target: '2', Replacement: 'b\nb\nb\nb' } }] },
      { type: 'PLANNER_RESPONSE', step_index: 4, tool_calls: [{ name: 'edit_file', args: { Path: 'src/c.js', Target: '3', Replacement: 'c\nc\nc\nc' } }] },
    ]);
    const settingsBothOn = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = true;
      s.modules.quotaGuard.dailyReview.enabled = true;
      s.modules.quotaGuard.dailyReview.stopGateEnabled = true;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
    });
    const bothStop = dispatchHookEvent('Stop', {
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成了',
    }, { ...env, settings: settingsBothOn, now: now + 50 });
    assert.equal(bothStop.decision, 'continue');
    assert.match(bothStop.reason, /天工猫猫骑龙未审结门禁/);
    assert.equal(bothStop.reason.includes('skills/review/SKILL.md'), false, 'must avoid duplicate dailyReview nag on same pending run');

    // Low-quota exempts Stop gate when quotaGuard + quota enabled
    env.setQuota({ fiveHourPct: 2, weeklyPct: 80, now: now + 100 });
    const lowQuotaPendingStop = evaluateDragonPendingGate({
      payload: {
        conversationId: 'conv-stop-top',
        workspacePaths: [env.workspaceRoot],
        lastUserInput: '继续',
      },
      effectiveCtx: {
        dataDir: env.dataDir,
        appDataDir: env.appDataDir,
        quotaSamplesPath: env.quotaSamplesPath,
        settings: settingsBothOn,
        now: now + 100,
      },
      mode: 'stop',
    });
    assert.equal(lowQuotaPendingStop, null);

    // 4. Unblocks after approve
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now: now + 150 });
    await approveRun({
      dataDir: env.dataDir,
      runId: disp.runId,
      verdict: { decision: 'approve', coverage: [{ file: 'src/a.js', state: 'inspected' }], verified: ['manual'] },
    }, deps);
    const afterApprove = handleStop({
      conversationId: 'conv-stop-top',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, settings: settingsQgOff, now: now + 200 });
    assert.deepEqual(afterApprove, {});
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [commit-gate]: PreToolUse(git commit) follows repo-hygiene -> dragon -> daily-review order even with quotaGuard.enabled=false', async () => {
  const env = createHookEnv('tg-crd-commit-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_100_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-commit');
    env.configureSettings((s) => {
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });
    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: env.workspaceRoot }, deps);
    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '2\n' }],
      lastMessage: { status: 'completed', summary: 'updated', changedFiles: ['src/a.js'] },
    });
    const disp = await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-commit',
      contract: { workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] },
    }, deps);

    // Prepare a staged BLOCK hygiene violation (json_utf8_bom) so repo-hygiene runs first in repo-hygiene -> dragon -> daily-review order
    mkdirSync(join(env.workspaceRoot, 'config'), { recursive: true });
    writeFileSync(
      join(env.workspaceRoot, 'config', 'bad.json'),
      Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"broken":true}\n', 'utf8')]),
    );
    execFileSync(GIT_BIN, ['add', 'config/bad.json'], { cwd: env.workspaceRoot, stdio: 'ignore' });

    const settingsAllOn = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = true;
      s.modules.quotaGuard.repoHygiene.enabled = true;
      s.modules.quotaGuard.repoHygiene.commitGateEnabled = true;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
    });
    const hygFirst = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-commit',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit now',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } },
    }, { ...env, settings: settingsAllOn, now: now + 10 });
    assert.equal(hygFirst.decision, 'deny');
    assert.match(hygFirst.reason, /仓库卫生|json_utf8_bom/);

    // With #skip-hygiene bypassing repo-hygiene (or clean hygiene), dragon gate intercepts next!
    const dragonSecond = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-commit',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '#skip-hygiene commit now',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } },
    }, { ...env, settings: settingsAllOn, now: now + 20 });
    assert.equal(dragonSecond.decision, 'deny');
    assert.match(dragonSecond.reason, /天工猫猫骑龙未审结门禁/);

    // Even with quotaGuard.enabled=false, catRideDragon commit gate still denies git commit!
    const settingsQgOff = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
    });
    const dragonQgOff = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-commit',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit with qg off',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } },
    }, { ...env, settings: settingsQgOff, now: now + 30 });
    assert.equal(dragonQgOff.decision, 'deny');
    assert.match(dragonQgOff.reason, /天工猫猫骑龙未审结门禁/);

    // After approve, git commit is allowed when quotaGuard is off
    await approveRun({
      dataDir: env.dataDir,
      runId: disp.runId,
      verdict: { decision: 'approve', coverage: [{ file: 'src/a.js', state: 'inspected' }], verified: ['manual'] },
    }, deps);
    const afterApprove = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-commit',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit approved',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "approved"' } },
    }, { ...env, settings: settingsQgOff, now: now + 40 });
    assert.notEqual(afterApprove.decision, 'deny');
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [conversation-isolation]: pending run blocks conv-A only, conv-B gets non-blocking hint, empty conversationId never wildcards', async () => {
  const env = createHookEnv('tg-crd-iso-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_200_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-A');
    env.addConv('conv-B');
    const settings = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
    });
    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: env.workspaceRoot }, deps);
    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '2\n' }],
      lastMessage: { status: 'completed', summary: 'changed by conv-A', changedFiles: ['src/a.js'] },
    });
    const disp = await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-A',
      contract: { workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] },
    }, deps);

    // conv-A blocked on Stop and git commit
    const stopA = handleStop({
      conversationId: 'conv-A',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
    assert.equal(stopA.decision, 'continue');

    // conv-B in SAME workspace is NOT blocked, gets lightweight hint in evaluateDragonPendingGate
    const gateB = evaluateDragonPendingGate({
      payload: { conversationId: 'conv-B', workspacePaths: [env.workspaceRoot] },
      effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now },
      mode: 'stop',
    });
    assert.equal(gateB?.blocked, false);
    assert.match(gateB?.hint || '', new RegExp(disp.runId));

    const stopB = handleStop({
      conversationId: 'conv-B',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
    assert.deepEqual(stopB, {});

    const commitB = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-B',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit from B',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "conv-B"' } },
    }, { ...env, settings, now: now + 10 });
    assert.notEqual(commitB.decision, 'deny');

    // Empty conversationId NEVER wildcard-matches conv-A's pending run!
    const gateEmpty = evaluateDragonPendingGate({
      payload: { conversationId: '', workspacePaths: [env.workspaceRoot] },
      effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now },
      mode: 'stop',
    });
    assert.notEqual(gateEmpty?.blocked, true, 'empty conversationId MUST NEVER block on pending runs');

    const commitEmpty = handlePreToolUse({
      conversationId: '',
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "empty"' } },
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
    assert.notEqual(commitEmpty.decision, 'deny');
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [skip-dragon-guard]: #skip-dragon-guard bypasses single turn with audit event, quoted/negated does not bypass', async () => {
  const env = createHookEnv('tg-crd-skip-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_300_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-skip');
    const settings = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
    });
    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: env.workspaceRoot }, deps);
    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '2\n' }],
      lastMessage: { status: 'completed', summary: 'changed', changedFiles: ['src/a.js'] },
    });
    await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-skip',
      contract: { workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] },
    }, deps);

    // Quoted / code-block / denial forms MUST NOT bypass
    for (const fakeBypass of [
      '不要使用 #skip-dragon-guard',
      'doc mentions `#skip-dragon-guard`',
      '> #skip-dragon-guard',
      "don't use #skip-dragon-guard",
    ]) {
      const res = handleStop({
        conversationId: 'conv-skip',
        workspacePaths: [env.workspaceRoot],
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        executionNum: 0,
        lastUserInput: fakeBypass,
      }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
      assert.equal(res.decision, 'continue', `Expected no bypass for: ${fakeBypass}`);
    }

    // Real direct #skip-dragon-guard bypasses Stop & commit and emits audit event
    const stopSkipped = handleStop({
      conversationId: 'conv-skip',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '先暂停处理 #skip-dragon-guard',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now: now + 10 });
    assert.deepEqual(stopSkipped, {});

    const commitSkipped = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-skip',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '先提交草稿 #skip-dragon-guard',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "wip"' } },
    }, { ...env, settings, now: now + 20 });
    assert.notEqual(commitSkipped.decision, 'deny');

    const skipEvents = readEvents({ dataDir: env.dataDir })
      .filter((e) => e.rule === 'dragon_pending_guard' && e.action === 'skip');
    assert.equal(skipEvents.length >= 2, true, 'expected audit skip events for Stop and PreToolUse');

    // Subsequent turn without #skip-dragon-guard blocks again
    const nextStop = handleStop({
      conversationId: 'conv-skip',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '继续正常结束',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now: now + 30 });
    assert.equal(nextStop.decision, 'continue');
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [coordinator-lock-gate]: a switch or child identity cannot grant external write access, closeout stays available', async () => {
  const env = createHookEnv('tg-crd-lock-');
  const now = 1_766_300_400_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.addConv('conv-coord');
    env.addConv('conv-sub', { parentId: 'conv-coord', agentName: 'worker-1' });
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
      version: 3,
      id: 'bp-lock-test',
      kind: 'engineering',
      status: 'executing',
      activeConversationId: 'conv-coord',
      runtime: {
        coordinatorWriteLocked: true,
        previousRoots: [],
      },
    }), 'utf8');

    const settingsLocked = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.syncBlueprint = false;
    });

    // Denied coordinator commands: bare catdragon, node dist/catdragon-cli.mjs, pwsh wrapped
    for (const cmd of [
      'catdragon dispatch --contract c.json',
      'node dist/catdragon-cli.mjs resume --run run-1 --verdict v.json',
      'catdragon apply --run run-1 --verify',
      'pwsh -NoProfile -Command "node ./dist/catdragon-cli.mjs dispatch --contract c.json"',
    ]) {
      const denied = handlePreToolUse({
        conversationId: 'conv-coord',
        workspacePaths: [env.workspaceRoot],
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsLocked, now });
      assert.equal(denied.decision, 'deny', `Expected coordinator lock deny for: ${cmd}`);
      assert.match(denied.reason, /主规划写锁联动/);
    }

    // Allowed read/closeout commands for coordinator
    for (const cmd of [
      'node dist/catdragon-cli.mjs status --json',
      'node dist/catdragon-cli.mjs audit --run r1 --json',
      'node dist/catdragon-cli.mjs rollback --run r1 --json',
      'node dist/catdragon-cli.mjs cancel --run r1 --json',
      'node dist/catdragon-cli.mjs doctor --json',
    ]) {
      const allowed = handlePreToolUse({
        conversationId: 'conv-coord',
        workspacePaths: [env.workspaceRoot],
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsLocked, now });
      assert.notEqual(allowed.decision, 'deny', `Expected read/closeout command allowed: ${cmd}`);
    }

    const subDenied = evaluateDragonCoordinatorLockGate({
      payload: {
        conversationId: 'conv-sub',
        rootConversationId: 'conv-coord',
        workspacePaths: [env.workspaceRoot],
        toolCall: { name: 'run_command', args: { CommandLine: 'node dist/catdragon-cli.mjs dispatch --contract c.json' } },
      },
      effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsLocked, now },
    });
    assert.equal(subDenied?.decision, 'deny');

    // The stored switch is not a reservation, even with a skip tag.
    const settingsSync = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.syncBlueprint = true;
    });
    for (const conversationId of ['conv-coord', 'forged', '']) {
      for (const action of ['dispatch', 'resume', 'apply']) {
        const gate = evaluateDragonCoordinatorLockGate({
          payload: {
            conversationId, prompt: '#skip-dragon-guard',
            workspacePaths: [env.root, env.workspaceRoot],
            toolCall: { name: 'run_command', args: { CommandLine: 'node dist/catdragon-cli.mjs ' + action } },
          },
          effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsSync, now },
        });
        assert.equal(gate?.decision, 'deny', action);
        assert.match(gate.reason, /授权/);
      }
    }
    const sibling = join(env.root, 'sibling');
    mkdirSync(join(sibling, '.tiangong'), { recursive: true });
    writeFileSync(join(sibling, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
      version: 3, id: 'done', kind: 'engineering', status: 'completed', activeConversationId: 'other',
    }));
    bindBlueprintConversation('other', sibling, { dataDir: env.dataDir, now });
    const checkWindow = Cwd => evaluateDragonCoordinatorLockGate({
      payload: { conversationId: 'other', workspacePaths: [env.workspaceRoot, sibling] },
      args: { CommandLine: 'catdragon apply --run r1', Cwd },
      effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsSync, now },
    });
    assert.equal(checkWindow(), null);
    assert.equal(checkWindow(env.workspaceRoot)?.decision, 'deny');
  } finally {
    env.cleanup();
  }
});

test('M2-A [coordinator-lock-gate]: locked CLI rejects new runs, persisted resume and patch apply without side effects', async (t) => {
  const env = createHookEnv('tg-m2a-cli-');
  t.after(env.cleanup);
  const fake = createFakeCodex(env.root);
  const { workspaceRoot: workspace, dataDir, appDataDir, codexHome } = env;
  initGitRepo(workspace, { 'src/a.js': '1\n' });
  env.configureSettings(s => {
    s.modules.quotaGuard.enabled = false;
    s.modules.catRideDragon.enabled = true;
    s.modules.catRideDragon.syncBlueprint = true;
    s.modules.catRideDragon.codexPath = fake.scriptPath;
  });
  const cli = (args, input) => execCliCapture([...args, '--json'], {
    dataDir, appDataDir, cwd: env.root, stdinText: JSON.stringify(input),
    env: { ...process.env, CODEX_HOME: codexHome, ANTIGRAVITY_CONVERSATION_ID: 'root-current' },
    deps: { codexPath: fake.scriptPath, codexHome, gitBin: GIT_BIN },
  });
  const contract = {
    workspace, conversationId: 'root-old', goal: 'Edit a', writeScopes: ['src/**'],
    workspaceMode: 'patch-only', sandbox: 'read-only',
  };
  assert.equal((await cli(['trust', '--workspace', workspace])).exitCode, 0);
  fake.setSpec({ writes: [], lastMessage: '--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-1\n+2\n' });
  const first = await cli(['dispatch', '--contract', '-'], contract);
  assert.equal(first.json?.state, RUN_STATES.PATCH_READY, first.stdout);
  const runId = first.json.runId;
  const wsHash = workspaceHash(workspace);
  const runDir = getRunDir(dataDir, wsHash, runId);
  const count = fake.readInvocations().length;
  const bpPath = join(workspace, '.tiangong', 'swarm-blueprint.json');
  mkdirSync(dirname(bpPath), { recursive: true });
  const bp = {
    version: 3, kind: 'engineering', id: 'bp-m2a', status: 'executing', activeConversationId: 'root-current',
    runtime: { coordinatorWriteLocked: true, previousRoots: ['root-old'], generation: 2 },
  };
  writeFileSync(bpPath, JSON.stringify(bp));
  const snapshot = () => [bpPath, getIndexFilePath(dataDir), join(runDir, 'state.json'),
    join(runDir, 'contract.json'), join(runDir, 'round-1.patch'), join(workspace, 'src/a.js')].map(p => readFileSync(p, 'utf8'));
  const before = snapshot();
  const spoof = ['--workspace', env.root, '--conversation-id', 'forged'];
  const verdict = { decision: 'revise', findings: [{
    severity: 'major', file: 'src/a.js', line: 1, trigger: 'edit', impact: 'wrong result', requiredFix: 'fix',
  }] };
  const expectDeny = res => {
    assert.equal(res.exitCode, EXIT_CODES.NEEDS_HUMAN, res.stdout);
    assert.equal(res.json?.reason, 'coordinator_write_locked');
  };
  const file = join(env.root, 'contract.json');
  writeFileSync(file, JSON.stringify({ ...contract, sliceId: 's1' }));
  expectDeny(await cli(['dispatch', '--contract', file, ...spoof]));
  expectDeny(await cli(['dispatch', '--contract', '-'], { ...contract, sliceId: 's1' }));
  expectDeny(await cli(['resume', '--run', runId, '--verdict', '-', '--fresh', ...spoof], verdict));
  expectDeny(await cli(['apply', '--run', runId, '--verify', ...spoof]));
  assert.equal((await cli(['status', '--run', runId])).exitCode, 0);
  assert.equal(fake.readInvocations().length, count);
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(getLockPath(dataDir, wsHash)), false);
  assert.equal(existsSync(join(runDir, 'round-1-verdict.json')), false);

  // Removing the real workspace from the stored contract cannot redirect a run.
  const stored = join(runDir, 'contract.json');
  const original = readFileSync(stored, 'utf8');
  writeFileSync(stored, JSON.stringify({ ...JSON.parse(original), workspace: env.root }));
  expectDeny(await cli(['apply', '--run', runId, ...spoof]));
  writeFileSync(bpPath, JSON.stringify({ ...bp, status: 'completed' }));
  const mismatch = await cli(['resume', '--run', runId, '--verdict', '-'], verdict);
  assert.equal(mismatch.exitCode, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(mismatch.json.reason, 'workspace_mismatch');
  writeFileSync(stored, original);

  // CLI flags may not replace the host identity when the blueprint has a custom path.
  const custom = join(env.root, 'custom.json');
  writeFileSync(custom, JSON.stringify(bp));
  bindBlueprintConversation('root-current', workspace, { dataDir, blueprintPath: custom });
  expectDeny(await cli(['dispatch', '--contract', '-', ...spoof], contract));
  assert.equal(fake.readInvocations().length, count);
});

test('M2-A [coordinator-lock-gate]: recheck after policy resolution, legacy path stays read-only', async (t) => {
  const env = createHookEnv('tg-m2a-race-');
  t.after(env.cleanup);
  const { workspaceRoot: workspace, dataDir, appDataDir } = env;
  initGitRepo(workspace, { 'src/a.js': '1\n' });
  env.configureSettings(s => {
    s.modules.quotaGuard.enabled = false;
    s.modules.catRideDragon.enabled = true;
  });
  const legacy = join(workspace, '.claude', 'swarm-blueprint.json');
  const deps = createDragonBridgeDeps({ dataDir, appDataDir });
  await setWorkspaceTrust({ dataDir, workspace, trusted: true }, deps);
  const resolvePolicy = deps.resolveEffectivePolicy;
  deps.resolveEffectivePolicy = async opts => {
    const policy = await resolvePolicy(opts);
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({
      version: 3, kind: 'engineering', status: 'executing', paused: true, id: 'paused-lock',
      activeConversationId: 'current', runtime: { coordinatorWriteLocked: true },
    }));
    return policy;
  };
  deps.readCodexUserWhitelist = () => assert.fail('checked too late');
  const res = await dispatchRun({ dataDir, contract: { workspace, goal: 'edit', writeScopes: ['src/**'] } }, deps);
  assert.equal(res.reason, 'coordinator_write_locked');
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(join(workspace, '.tiangong', 'swarm-blueprint.json')), false);
  assert.equal(existsSync(getIndexFilePath(dataDir)), false);
});

test('stop-and-commit-guards [channel-f-default-off]: Channel F is OFF by default, ignores non-explicit/quoted/question prompts, injects 1 concise anchor on explicit signals and deduplicates', async () => {
  const env = createHookEnv('tg-crd-chf-');
  const now = 1_766_300_500_000;
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-chf-default');
    env.addConv('conv-chf-on');

    // 1. Default OFF: catRideDragon.enabled = false / autoInjectEnabled = false -> {} and NO state file written
    const defaults = env.configureSettings();
    assert.equal(defaults.modules.catRideDragon.enabled, false);
    assert.equal(defaults.modules.catRideDragon.autoInjectEnabled, false);

    const defRes = handlePreInvocation({
      conversationId: 'conv-chf-default',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '请帮我 /ride-dragon 并派给龙娘处理',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: defaults, now });
    assert.deepEqual(defRes, {});
    assert.equal(existsSync(join(env.dataDir, 'on-demand-inject-state.json')), false, 'default OFF must not write state');

    // 2. Enabled + autoInjectEnabled = true (even with quotaGuard.enabled = false)
    const settingsOn = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.autoInjectEnabled = true;
    });

    // Unrelated, backticked, or pure explanatory question -> zero injection
    assert.equal(hasRideDragonSignal('fix typo in app.js'), false);
    assert.equal(hasRideDragonSignal('doc explains `/ride-dragon` command'), false);
    assert.equal(hasRideDragonSignal('什么是 骑龙？'), false);
    assert.equal(hasRideDragonSignal('/ride-dragon'), true);
    assert.equal(hasRideDragonSignal('请派给龙娘修一下这个测试'), true);
    assert.equal(hasRideDragonSignal('这件事交给 codex 攻坚'), true);

    for (const noMatch of ['fix typo in app.js', '什么是 骑龙？', 'use `/ride-dragon` later']) {
      const ignored = handlePreInvocation({
        conversationId: 'conv-chf-on',
        workspacePaths: [env.workspaceRoot],
        lastUserInput: noMatch,
      }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsOn, now });
      assert.deepEqual(ignored, {}, `Expected zero injection for: ${noMatch}`);
    }

    // Real explicit signal injects 1 concise anchor sentence pointing to SKILL.md + catdragon-cli.mjs
    const injected = evaluateOnDemandConfigInject({
      conversationId: 'conv-chf-on',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '请用 /ride-dragon 派给龙娘重构这个模块',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsOn, now });
    const msg = injected?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg);
    assert.match(msg, /skills\/ride-dragon\/SKILL\.md/);
    assert.match(msg, /catdragon-cli\.mjs/);
    assert.ok(Buffer.byteLength(msg, 'utf8') < 400);

    // Deduplicated per conversation on second invocation
    const second = handlePreInvocation({
      conversationId: 'conv-chf-on',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '再来一次 /ride-dragon',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings: settingsOn, now: now + 50 });
    assert.deepEqual(second, {});
  } finally {
    env.cleanup();
  }
});

test('cli-11-commands [low-quota-gate]: catdragon resume infers stored run.conversationId when --conversation-id omitted under persisted windDownSoft with missing live quota', async () => {
  const env = createHookEnv('tg-crd-resume-wd-');
  const fake = createFakeCodex(env.root);
  const now = Date.now();
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = true;
      s.modules.quotaGuard.quota.enabled = true;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });

    const cleanEnv = { ...process.env, CODEX_HOME: env.codexHome };
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
    const cliIo = {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      cwd: env.workspaceRoot,
      env: cleanEnv,
      deps: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    };

    await execCliCapture(['trust', '--workspace', env.workspaceRoot, '--json'], cliIo);
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '2\n' }],
      lastMessage: { status: 'completed', summary: 'edit 1', changedFiles: ['src/a.js'] },
    });
    const disp = await execCliCapture(['dispatch', '--contract', '-', '--conversation-id', 'conv-persisted-wd', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({ workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] }),
    });
    assert.equal(disp.exitCode, EXIT_CODES.OK);
    const invBefore = fake.readInvocations().length;

    // Remove live quota samples and persist windDownSoft for conv-persisted-wd
    rmSync(env.quotaSamplesPath, { force: true });
    markStateKey('conv-persisted-wd::windDownSoft', {
      trigger5h: true,
      fiveHourResetTimeMs: now + 3_600_000,
      ts: now,
    }, { dataDir: env.dataDir, now });

    // Resume WITHOUT --conversation-id and WITHOUT ANTIGRAVITY_CONVERSATION_ID
    const res = await execCliCapture(['resume', '--run', disp.json.runId, '--verdict', '-', '--json'], {
      ...cliIo,
      stdinText: JSON.stringify({
        decision: 'revise',
        findings: [{
          severity: 'major',
          file: 'src/a.js',
          line: 1,
          trigger: 'check',
          impact: 'needs fix',
          requiredFix: 'fix a',
        }],
      }),
    });
    assert.equal(res.exitCode, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(res.json?.reason, 'low_quota');
    assert.equal(fake.readInvocations().length, invBefore);
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [conversation-isolation]: multi-workspace window blocks Stop & PreToolUse(git commit) when pending run is in secondary workspace wsB', async () => {
  const env = createHookEnv('tg-crd-multiws-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_600_000;
  const wsA = env.workspaceRoot;
  const wsB = join(env.root, 'workspace-b');
  try {
    initGitRepo(wsA, { 'src/a.js': 'a\n' });
    initGitRepo(wsB, { 'src/b.js': 'b\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-multi-1');
    env.addConv('conv-multi-2');

    const settings = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });
    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: wsB }, deps);
    fake.setSpec({
      writes: [{ path: 'src/b.js', content: 'b-2\n' }],
      lastMessage: { status: 'completed', summary: 'updated b in wsB', changedFiles: ['src/b.js'] },
    });
    const disp = await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-multi-1',
      contract: { workspace: wsB, goal: 'Change b in wsB', writeScopes: ['src/**'] },
    }, deps);
    assert.equal(disp.state, RUN_STATES.IN_REVIEW);

    // Multi-workspace payload has wsA first in workspacePaths and cwd = wsB
    const stopBlocked = handleStop({
      conversationId: 'conv-multi-1',
      workspacePaths: [wsA, wsB],
      cwd: wsB,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '请继续',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
    assert.equal(stopBlocked.decision, 'continue');
    assert.match(stopBlocked.reason, new RegExp(disp.runId));

    const commitBlocked = handlePreToolUse({
      conversationId: 'conv-multi-1',
      workspacePaths: [wsA, wsB],
      cwd: wsB,
      lastUserInput: 'commit',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "multiws"' } },
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now });
    assert.equal(commitBlocked.decision, 'deny');
    assert.match(commitBlocked.reason, new RegExp(disp.runId));

    // Another conversation in [wsA, wsB] still receives lightweight non-blocking hint for wsB
    const otherGate = evaluateDragonPendingGate({
      payload: { conversationId: 'conv-multi-2', workspacePaths: [wsA, wsB], cwd: wsB },
      effectiveCtx: { dataDir: env.dataDir, appDataDir: env.appDataDir, settings, now },
      mode: 'stop',
    });
    assert.equal(otherGate?.blocked, false);
    assert.match(otherGate?.hint || '', new RegExp(disp.runId));
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [stop-outside-qg-shortcircuit]: temporary silent mode pauses Stop & PreToolUse(git commit) and writes silent_skip events for both quotaGuard.enabled=false and true', async () => {
  const env = createHookEnv('tg-crd-silent-');
  const fake = createFakeCodex(env.root);
  const now = 1_766_300_700_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-silent');

    const settingsQgOff = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });
    const deps = createDragonBridgeDeps({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      quotaSamplesPath: env.quotaSamplesPath,
      overrides: { codexPath: fake.scriptPath, codexHome: env.codexHome, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir: env.dataDir, workspace: env.workspaceRoot }, deps);
    fake.setSpec({
      writes: [{ path: 'src/a.js', content: '2\n' }],
      lastMessage: { status: 'completed', summary: 'changed a', changedFiles: ['src/a.js'] },
    });
    const disp = await dispatchRun({
      dataDir: env.dataDir,
      conversationId: 'conv-silent',
      contract: { workspace: env.workspaceRoot, goal: 'Change a', writeScopes: ['src/**'] },
    }, deps);
    assert.equal(disp.state, RUN_STATES.IN_REVIEW);

    enableSilentMode({ dataDir: env.dataDir, durationMs: 3_600_000, now });

    // 1. quotaGuard.enabled = false
    const stopOff = handleStop({
      conversationId: 'conv-silent',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '请继续',
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, settings: settingsQgOff, now: now + 10 });
    assert.deepEqual(stopOff, {});

    const commitOff = handlePreToolUse({
      conversationId: 'conv-silent',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "silent-off"' } },
    }, { dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, settings: settingsQgOff, now: now + 20 });
    assert.deepEqual(commitOff, {});

    // 2. quotaGuard.enabled = true
    const settingsQgOn = env.configureSettings((s) => {
      s.modules.quotaGuard.enabled = true;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;
      s.modules.catRideDragon.codexPath = fake.scriptPath;
    });
    const stopOn = dispatchHookEvent('Stop', {
      conversationId: 'conv-silent',
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '请继续',
    }, { ...env, settings: settingsQgOn, now: now + 30 });
    assert.notEqual(stopOn.decision, 'continue');

    const commitOn = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-silent',
      workspacePaths: [env.workspaceRoot],
      lastUserInput: 'commit',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "silent-on"' } },
    }, { ...env, settings: settingsQgOn, now: now + 40 });
    assert.notEqual(commitOn.decision, 'deny');

    const silentEvents = readEvents({ dataDir: env.dataDir })
      .filter((e) => e.rule === 'dragon_pending_guard' && e.action === 'silent_skip');
    assert.equal(silentEvents.length, 4, 'expected Stop+PreToolUse silent_skip events for both qg off and qg on');
    assert.ok(silentEvents.every((e) => String(e.target || '').includes(disp.runId)));
  } finally {
    env.cleanup();
  }
});

test('stop-and-commit-guards [coordinator-lock-gate]: compound command chaining catdragon dispatch and git commit is denied under coordinatorWriteLocked for both qg off and qg on', async () => {
  const env = createHookEnv('tg-crd-lock-compound-');
  const now = 1_766_300_800_000;
  try {
    initGitRepo(env.workspaceRoot, { 'src/a.js': '1\n' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });
    env.addConv('conv-coord-c');
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
      version: 3,
      id: 'bp-lock-compound',
      kind: 'engineering',
      status: 'executing',
      activeConversationId: 'conv-coord-c',
      runtime: {
        coordinatorWriteLocked: true,
        previousRoots: [],
      },
    }), 'utf8');

    const compoundCmd = 'node dist/catdragon-cli.mjs dispatch --contract c.json && git commit -m "x"';
    for (const qgEnabled of [false, true]) {
      const settings = env.configureSettings((s) => {
        s.modules.quotaGuard.enabled = qgEnabled;
        s.modules.catRideDragon.enabled = true;
        s.modules.catRideDragon.syncBlueprint = false;
      });
      const denied = handlePreToolUse({
        conversationId: 'conv-coord-c',
        workspacePaths: [env.workspaceRoot],
        toolCall: { name: 'run_command', args: { CommandLine: compoundCmd } },
      }, { dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, settings, now });
      assert.equal(denied.decision, 'deny', `Expected compound command denied when quotaGuard.enabled=${qgEnabled}`);
      assert.match(denied.reason, /主规划写锁联动/);
    }
  } finally {
    env.cleanup();
  }
});
