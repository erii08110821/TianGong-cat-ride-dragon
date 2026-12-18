#!/usr/bin/env node
/**
 * TianGong cat-ride-dragon deterministic P2 acceptance gate runner.
 * Implements gates matching `.tiangong/swarm-blueprint.json` requirements R1-R6:
 *   cli-guards | packaging | ui-rpc | audit | full-suite | codex-e2e
 * Writes strict-schema UTF-8 (no BOM) report JSON to `coverage/p2-reports/p2-<gate>.json`,
 * prints `TG-ACCEPTANCE-V1 <sha256_of_raw_report_bytes>`, and exits 0 iff all assertions pass.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CodexExecAdapter,
  EXIT_CODES,
  RUN_STATES,
  applyPatchRun,
  approveRun,
  auditRun,
  dispatchRun,
  getRunStatus,
  resolveCodexBinary,
  resolveGitBinary,
  resumeRun,
  rollbackRun,
  runDoctor,
  setWorkspaceTrust,
} from '../../packages/cat-ride-dragon/src/index.mjs';
import { readRunState } from '../../packages/cat-ride-dragon/src/store.mjs';
import { createDragonBridgeDeps } from '../../src/modules/cat-ride-dragon/bridge.mjs';
import { dispatchHookEvent } from '../../src/hooks/dispatch.mjs';
import { REQUIRED_CORE_FILES, DEPLOY_FILES } from '../../src/core/release-package.mjs';
import { cloneDefaults, saveSettings } from '../../src/core/settings.mjs';
import { workspaceHash } from '../../src/core/workspace-key.mjs';
import { runCatDragonCli } from '../../src/cli/catdragon-cli.mjs';
import { fullTestSummary, npmCommand, testSummary } from '../../scripts/lib/verification.mjs';
import { releaseVersion, verifyDistribution } from '../../scripts/verify-distribution.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');
const ISOLATE_IMPORT = './test/helpers/isolate-tiangong-home.mjs';

const VALID_GATES = new Set([
  'cli-guards',
  'packaging',
  'ui-rpc',
  'audit',
  'full-suite',
  'codex-e2e',
]);

function resolveGitBin() {
  const res = resolveGitBinary({ env: process.env, platform: process.platform });
  if (res.ok && res.command) return res.command;
  if (process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\cmd\\git.exe')) {
    return 'C:\\Program Files\\Git\\cmd\\git.exe';
  }
  return 'git';
}

const GIT_BIN = resolveGitBin();

function ensureGitOnEnv(envObj = process.env) {
  if (process.platform !== 'win32') return envObj;
  const gitDir = 'C:\\Program Files\\Git\\cmd';
  const cur = String(envObj.PATH || envObj.Path || '');
  if (cur.toLowerCase().includes(gitDir.toLowerCase())) return envObj;
  return {
    ...envObj,
    PATH: `${gitDir};${cur}`,
  };
}

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || '');
    if (token === '--help' || token === '-h') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq > 2 ? token.slice(2, eq) : token.slice(2);
      const val = eq > 2 ? token.slice(eq + 1) : String(argv[++i] ?? '');
      flags[key] = val;
    }
  }
  return flags;
}

function hasUtf8Bom(buf) {
  return Boolean(buf && buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF);
}

function runSubprocess(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 600_000 } = {}) {
  const childEnv = ensureGitOnEnv(env);
  const res = spawnSync(cmd, args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? 1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: res.error ? String(res.error.message || res.error) : '',
  };
}

function runIsolatedNodeTests(testFiles, { extraArgs = [], timeoutMs = 600_000 } = {}) {
  const result = runSubprocess(
    process.execPath,
    ['--import', ISOLATE_IMPORT, '--test', ...extraArgs, ...testFiles],
    { cwd: REPO_ROOT, timeoutMs },
  );
  const summary = testSummary(result);
  process.stdout.write(JSON.stringify({ operation: 'unit', files: testFiles.length, ...summary }) + '\n');
  return { ...result, ok: result.ok && summary.ok };
}

function buildCase(id, assertionPairs) {
  const assertions = assertionPairs.map(([aId, passed]) => ({
    id: aId,
    status: passed ? 'passed' : 'failed',
  }));
  const casePassed = assertions.every((a) => a.status === 'passed');
  return {
    id,
    status: casePassed ? 'passed' : 'failed',
    assertions,
  };
}

async function runGateCliGuards() {
  const tapRes = runIsolatedNodeTests(['test/cat-ride-dragon-guards.test.mjs'], {
    extraArgs: ['--test-reporter=tap'],
    timeoutMs: 180_000,
  });

  const assertionPassMap = new Map();
  for (const line of tapRes.stdout.split(/\r?\n/)) {
    const m = /^(ok|not ok)\s+\d+\s+-\s+.*\[([a-z0-9-]+)\]/.exec(line);
    if (!m) continue;
    const ok = m[1] === 'ok';
    const tag = m[2];
    assertionPassMap.set(tag, ok && (assertionPassMap.get(tag) !== false));
  }

  let helpOut = '';
  const helpCode = await runCatDragonCli(['--help'], {
    stdout: (chunk) => { helpOut += String(chunk); },
    stderr: () => {},
  });
  const helpOk = helpCode === 0 && /doctor/.test(helpOut) && /cancel/.test(helpOut);

  const checkTag = (tag) => Boolean(tapRes.ok && assertionPassMap.get(tag) === true);

  return [
    buildCase('cli-11-commands', [
      ['cli-entry', checkTag('cli-entry') && helpOk],
      ['bridge-di', checkTag('bridge-di')],
      ['low-quota-gate', checkTag('low-quota-gate')],
    ]),
    buildCase('stop-and-commit-guards', [
      ['stop-outside-qg-shortcircuit', checkTag('stop-outside-qg-shortcircuit')],
      ['commit-gate', checkTag('commit-gate')],
      ['conversation-isolation', checkTag('conversation-isolation')],
      ['skip-dragon-guard', checkTag('skip-dragon-guard')],
      ['coordinator-lock-gate', checkTag('coordinator-lock-gate')],
      ['channel-f-default-off', checkTag('channel-f-default-off')],
    ]),
  ];
}

function runGatePackaging() {
  // 1. rules/AGENTS.md budget & hygiene
  let agentsOk = false;
  try {
    const buf = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'));
    const txt = buf.toString('utf8');
    agentsOk = !hasUtf8Bom(buf)
      && buf.length <= 12000
      && !/^---/m.test(txt.trimStart().slice(0, 10))
      && !txt.includes('@coordinator')
      && !txt.includes('最大审改轮次')
      && !/(?:gemini|claude|gpt)-[a-z0-9]/i.test(txt);
  } catch {
    agentsOk = false;
  }

  // 2. README.md escape hatch + fork links
  let readmeOk = false;
  try {
    const buf = readFileSync(join(REPO_ROOT, 'README.md'));
    const txt = buf.toString('utf8');
    readmeOk = !hasUtf8Bom(buf)
      && txt.includes('#skip-dragon-guard')
      && txt.includes('tiangong-v*/ 子目录')
      && txt.includes('erii08110821/TianGong-cat-ride-dragon')
      && txt.includes('jlxzl/TianGong');
  } catch {
    readmeOk = false;
  }

  // 3. CHANGELOG.md strict release notes + cache disclosure
  let changelogOk = false;
  try {
    const buf = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'));
    const extract = runSubprocess(process.execPath, ['scripts/extract-release-notes.mjs', releaseVersion(), '--strict']);
    changelogOk = !hasUtf8Bom(buf)
      && extract.ok
      && extract.stdout.includes('rules/AGENTS.md')
      && extract.stdout.includes('skills/ride-dragon/SKILL.md');
  } catch {
    changelogOk = false;
  }

  // 4. policy-drift test
  const driftRes = runIsolatedNodeTests(['test/policy-drift.test.mjs']);

  // 5. legacy / updated fixture tests
  const fixturesRes = runIsolatedNodeTests([
    'test/project-policy.test.mjs',
    'test/quota-calibration-and-store.test.mjs',
    'test/mcp-and-bundle.test.mjs',
  ]);

  // 6. 4-way deploy sync & ps1 BOM & install.sh LF & SKILL.md BOM
  let fourWayOk = false;
  try {
    const ps1Buf = readFileSync(join(REPO_ROOT, 'scripts', 'install.ps1'));
    const ps1Txt = ps1Buf.slice(3).toString('utf8');
    const shBuf = readFileSync(join(REPO_ROOT, 'scripts', 'install.sh'));
    const shTxt = shBuf.toString('utf8');
    const buildTxt = readFileSync(join(REPO_ROOT, 'scripts', 'build.mjs'), 'utf8');
    const skillBuf = readFileSync(join(REPO_ROOT, 'skills', 'ride-dragon', 'SKILL.md'));
    const skillTxt = skillBuf.toString('utf8');

    fourWayOk = hasUtf8Bom(ps1Buf)
      && ps1Txt.includes('skills\\ride-dragon\\SKILL.md')
      && ps1Txt.includes('dist\\catdragon-cli.mjs')
      && !hasUtf8Bom(shBuf)
      && !shTxt.includes('\r')
      && shTxt.includes('skills/ride-dragon/SKILL.md')
      && shTxt.includes('dist/catdragon-cli.mjs')
      && DEPLOY_FILES.includes('skills/ride-dragon/SKILL.md')
      && DEPLOY_FILES.includes('dist/catdragon-cli.mjs')
      && REQUIRED_CORE_FILES.includes('dist/catdragon-cli.mjs')
      && buildTxt.includes('catdragon-cli.mjs')
      && !hasUtf8Bom(skillBuf)
      && skillTxt.startsWith('---\n');
  } catch {
    fourWayOk = false;
  }

  return [
    buildCase('agents-rules-and-docs', [
      ['agents-md-budget', agentsOk],
      ['readme-escape-hatch', readmeOk],
      ['changelog-cache-disclosure', changelogOk],
    ]),
    buildCase('four-way-deploy-sync', [
      ['policy-drift-pass', driftRes.ok],
      ['legacy-fixtures-pass', fixturesRes.ok],
      ['ps1-utf8-bom', fourWayOk],
    ]),
  ];
}

function collectFilesRecursive(dir, exts = null) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (cur) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (!exts || exts.some((ext) => ent.name.endsWith(ext))) {
        out.push(relative(REPO_ROOT, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(dir);
  return out;
}

function runUiAuditCliJson(relFiles) {
  if (!relFiles.length) return { ok: true, summary: { total: 0 } };
  const res = runSubprocess(process.execPath, [
    'src/cli/ui-audit-cli.mjs',
    '--json',
    '--strict-exit',
    '--workspace', REPO_ROOT,
    '--files', relFiles.join(','),
  ]);
  try {
    return { exitOk: res.ok, parsed: JSON.parse(res.stdout) };
  } catch {
    return { exitOk: false, parsed: null };
  }
}

function stripJsComments(src) {
  const s = String(src || '');
  let out = '';
  let state = 'normal'; // normal | single | double | template | line | block
  let lastNonWs = '';
  let lastIdent = '';

  const isRegexAllowedAfter = () => {
    if (!lastNonWs) return true;
    if ('(=:,[!&|?;{}+-*%~^<>'.includes(lastNonWs)) return true;
    return /^(?:return|case|throw|typeof|void|delete|in|of|new|yield|await|else|do)$/.test(lastIdent);
  };

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const next = s[i + 1] || '';

    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'normal';
        out += ch;
      } else {
        out += ' ';
      }
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'normal';
        out += '  ';
        i += 1;
      } else {
        out += (ch === '\n' || ch === '\r') ? ch : ' ';
      }
      continue;
    }

    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) {
        out += next;
        i += 1;
        continue;
      }
      if ((state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'template' && ch === '`')) {
        state = 'normal';
        lastNonWs = ch;
        lastIdent = '';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      state = 'line';
      out += '  ';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block';
      out += '  ';
      i += 1;
      continue;
    }
    if (ch === '/' && isRegexAllowedAfter()) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < s.length) {
        const rc = s[i];
        out += rc;
        if (rc === '\\' && i + 1 < s.length) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        if (rc === '[' && !inClass) inClass = true;
        else if (rc === ']' && inClass) inClass = false;
        else if (rc === '/' && !inClass) break;
        else if (rc === '\n' || rc === '\r') break;
        i += 1;
      }
      lastNonWs = '/';
      lastIdent = '';
      continue;
    }

    if (ch === "'") {
      state = 'single';
      out += ch;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      out += ch;
      continue;
    }
    if (ch === '`') {
      state = 'template';
      out += ch;
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastIdent = /[A-Za-z0-9_$]/.test(lastNonWs) ? `${lastIdent}${ch}` : ch;
      } else {
        lastIdent = '';
      }
      lastNonWs = ch;
    }
  }
  return out;
}

function runGateUiRpc() {
  const sidecarTest = runIsolatedNodeTests([
    'test/sidecar-bridge.test.mjs',
    'test/cat-ride-dragon-ui.test.mjs',
  ]);
  const panelTest = runIsolatedNodeTests(['test/settings-panel.test.mjs']);

  let rpcTxt = '';
  try {
    rpcTxt = readFileSync(join(REPO_ROOT, 'src', 'sidecar', 'cat-ride-dragon-rpc.mjs'), 'utf8');
  } catch {
    rpcTxt = '';
  }

  let bridgeTxt = '';
  try {
    bridgeTxt = readFileSync(join(REPO_ROOT, 'src', 'sidecar', 'cdp-bridge.mjs'), 'utf8');
  } catch {
    bridgeTxt = '';
  }

  let retentionTxt = '';
  try {
    retentionTxt = readFileSync(join(REPO_ROOT, 'packages', 'cat-ride-dragon', 'src', 'retention.mjs'), 'utf8');
  } catch {
    retentionTxt = '';
  }

  const rpcCodeOnly = stripJsComments(rpcTxt);

  const doctorRpcOk = sidecarTest.ok
    && /panel\.catRideDragonDoctor|catRideDragonDoctor/.test(rpcTxt + '\n' + bridgeTxt)
    && !/\b(?:execFileSync|spawnSync)\b/.test(rpcCodeOnly)
    && /redact/i.test(rpcTxt);
  const runsCapOk = sidecarTest.ok
    && /panel\.catRideDragonRuns|catRideDragonRuns/.test(rpcTxt + '\n' + bridgeTxt)
    && !/events\.jsonl/.test(rpcCodeOnly)
    && (/512\s*\*\s*1024|8\s*\*\s*1024\s*\*\s*1024|8MB/i.test(rpcTxt + '\n' + retentionTxt)
      || /maxBytes|retention/i.test(retentionTxt));
  const exportRedactOk = sidecarTest.ok
    && /exportDiagnostics/.test(bridgeTxt)
    && /summarizeCatRideDragonForDiagnostics|catRideDragon/.test(rpcTxt + '\n' + bridgeTxt)
    && /redact/i.test(rpcTxt + '\n' + bridgeTxt);

  const uiFiles = [
    ...collectFilesRecursive(join(REPO_ROOT, 'src', 'ui'), ['.html', '.css', '.ts', '.tsx', '.js', '.jsx']),
    'src/sidecar/overview-client.js',
    'src/sidecar/sidebar-panel.js',
  ].filter((f) => existsSync(join(REPO_ROOT, f)));

  const uiAuditRes = runUiAuditCliJson(uiFiles);
  let cardDomClean = Boolean(uiAuditRes.exitOk && uiAuditRes.parsed?.ok && uiAuditRes.parsed?.summary?.total === 0);
  let forkAboutOk = false;
  let noStep510 = true;

  const uiCardPath = join(REPO_ROOT, 'src', 'ui', 'cat-ride-dragon-settings.ts');
  let combinedUiTxt = '';
  for (const rel of uiFiles) {
    try {
      const txt = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const codeOnly = rel.endsWith('.html') || rel.endsWith('.css') ? txt : stripJsComments(txt);
      combinedUiTxt += `\n${txt}`;
      if (/\bstep=["']?(?:5|10)["']?/i.test(codeOnly)) {
        noStep510 = false;
      }
      if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(codeOnly)) {
        cardDomClean = false;
      }
    } catch {
      // ignore unreadable
    }
  }

  if (!existsSync(uiCardPath) || !/#?fs-cat-ride-dragon|catRideDragon/i.test(combinedUiTxt)) {
    cardDomClean = false;
  }
  if (/about-fork-row|forkOrigin/i.test(combinedUiTxt) && /jlxzl\/TianGong/i.test(combinedUiTxt + '\n' + bridgeTxt)) {
    forkAboutOk = true;
  }

  return [
    buildCase('sidecar-rpc-and-diagnostics', [
      ['doctor-mutex-async-redact', doctorRpcOk],
      ['runs-under-8mb', runsCapOk],
      ['export-diagnostics-redact', exportRedactOk],
    ]),
    buildCase('settings-card-and-about-row', [
      ['card-dom-clean', cardDomClean],
      ['no-step-5-10', noStep510],
      ['fork-about-row', forkAboutOk],
      ['settings-panel-pass', panelTest.ok],
    ]),
  ];
}

function runGateAudit() {
  const uiFiles = [
    ...collectFilesRecursive(join(REPO_ROOT, 'src', 'ui'), ['.html', '.css', '.ts', '.tsx', '.js', '.jsx']),
    'src/sidecar/overview-client.js',
    'src/sidecar/sidebar-panel.js',
  ].filter((f) => existsSync(join(REPO_ROOT, f)));

  const uiRes = runUiAuditCliJson(uiFiles);
  const uiZero = Boolean(uiRes.exitOk && uiRes.parsed?.ok === true && uiRes.parsed?.summary?.total === 0);

  const keyAuditFiles = [
    'rules/AGENTS.md',
    'skills/ride-dragon/SKILL.md',
    'scripts/install.ps1',
    'scripts/install.sh',
    'scripts/build.mjs',
    'src/cli/catdragon-cli.mjs',
    'src/modules/cat-ride-dragon/bridge.mjs',
    'src/modules/cat-ride-dragon/guard.mjs',
    'test/cat-ride-dragon-guards.test.mjs',
    'test/helpers/p2-acceptance-runner.mjs',
  ].filter((f) => existsSync(join(REPO_ROOT, f)));

  const hygRes = runSubprocess(process.execPath, [
    'src/cli/hygiene-audit-cli.mjs',
    '--json',
    '--workspace', REPO_ROOT,
    '--git-diff',
    '--files', keyAuditFiles.join(','),
  ]);
  let hygZero = false;
  try {
    const parsed = JSON.parse(hygRes.stdout);
    hygZero = hygRes.ok && parsed?.ok === true && parsed?.blockCount === 0 && parsed?.warnCount === 0;
  } catch {
    hygZero = false;
  }

  return [
    buildCase('static-audits', [
      ['ui-audit-zero', uiZero],
      ['hygiene-audit-zero', hygZero],
    ]),
  ];
}

function runGateFullSuite() {
  const run = (op, timeoutMs = 300_000) => {
    const res = runSubprocess(...npmCommand(op), { timeoutMs });
    const summary = op === 'test'
      ? fullTestSummary(res, readdirSync(join(REPO_ROOT, 'test')).filter(f => f.endsWith('.test.mjs')).length)
      : { ok: res.ok, exitCode: res.status };
    if (!summary.ok) process.exitCode = summary.exitCode || 1;
    process.stdout.write(JSON.stringify({ operation: op, ...summary }) + '\n');
    return summary;
  };
  const buildRes = run('build');
  const buildOk = buildRes.ok && existsSync(join(REPO_ROOT, 'dist', 'catdragon-cli.mjs'));

  const testRes = buildOk && run('test', 1_800_000);
  const releaseRes = testRes?.ok && run('build:release');
  let releaseOk = Boolean(releaseRes?.ok);
  if (releaseOk) {
    try {
      verifyDistribution(join(REPO_ROOT, 'release'));
    } catch {
      releaseOk = false;
    }
  }

  return [
    buildCase('full-build-test-release', [
      ['build-ok', buildOk],
      ['npm-test-ok', Boolean(testRes?.ok)],
      ['release-bundle-ok', releaseOk],
    ]),
  ];
}

function initE2eRepo(wsDir, files = {}) {
  mkdirSync(wsDir, { recursive: true });
  execFileSync(GIT_BIN, ['init'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['config', 'user.email', 'e2e@tiangong.local'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['config', 'user.name', 'TianGong E2E'], { cwd: wsDir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(wsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync(GIT_BIN, ['add', '-A'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync(GIT_BIN, ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });
}

function collectRunThreads(dataDir, wsDir, runId, threadSet, extraTid = '') {
  if (extraTid) threadSet.add(extraTid);
  if (!runId) return;
  try {
    const wsHash = workspaceHash(wsDir, { requireExists: false });
    const st = readRunState(dataDir, wsHash, runId);
    if (st?.threadId) threadSet.add(st.threadId);
    if (Array.isArray(st?.threadHistory)) {
      for (const tid of st.threadHistory) {
        if (tid) threadSet.add(tid);
      }
    }
    if (Array.isArray(st?.rounds)) {
      for (const r of st.rounds) {
        if (r?.threadId) threadSet.add(r.threadId);
      }
    }
  } catch {
    // ignore
  }
}

async function runGateCodexE2e() {
  const e2eRoot = mkdtempSync(join(tmpdir(), 'tg-p2-codex-e2e-'));
  const prevEnv = {
    TIANGONG_HOME: process.env.TIANGONG_HOME,
    TIANGONG_HOME_PER_DATA_DIR: process.env.TIANGONG_HOME_PER_DATA_DIR,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    ANTIGRAVITY_CDP_PORT_FILE: process.env.ANTIGRAVITY_CDP_PORT_FILE,
  };

  process.env.TIANGONG_HOME = join(e2eRoot, 'tiangong-home');
  process.env.TIANGONG_HOME_PER_DATA_DIR = '1';
  process.env.PLUGIN_DATA = join(e2eRoot, 'default-plugin-data');
  process.env.ANTIGRAVITY_CDP_PORT_FILE = join(e2eRoot, 'nonexistent-cdp.port');

  const trackedThreads = new Set();
  const codexInfo = resolveCodexBinary({ env: process.env, platform: process.platform });
  const codexPath = codexInfo.ok ? codexInfo.command : 'codex';
  const adapter = new CodexExecAdapter();

  const makeIsolatedCaseEnv = (name, files) => {
    const base = join(e2eRoot, name);
    const ws = join(base, 'ws');
    const dataDir = join(base, 'plugin_data');
    const appDataDir = join(base, 'agy');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(appDataDir, { recursive: true });
    initE2eRepo(ws, files);

    const s = cloneDefaults();
    s.modules.quotaGuard.enabled = false;
    s.modules.catRideDragon.enabled = true;
    s.modules.catRideDragon.stopGuardEnabled = true;
    s.modules.catRideDragon.autoDeleteThreadOnClose = true;
    s.modules.catRideDragon.codexPath = codexPath;
    s.modules.catRideDragon.timeoutSec = 240;
    saveSettings(s, { dataDir });

    const deps = createDragonBridgeDeps({
      dataDir,
      appDataDir,
      quotaSamplesPath: join(dataDir, 'quota-samples.json'),
      overrides: { codexPath, gitBin: GIT_BIN },
    });
    setWorkspaceTrust({ dataDir, workspace: ws }, deps);
    return { base, ws, dataDir, appDataDir, deps };
  };

  const results = {
    'e2e-1-dispatch-approve': false,
    'e2e-2-resume-fix': false,
    'e2e-3-patch-only-apply-verify': false,
    'e2e-4-scope-rollback-fresh': false,
    'e2e-5-commit-stop-guards': false,
  };

  try {
    // Check doctor preflight with real Codex login status (zero credentials read)
    const docDataDir = join(e2eRoot, 'doctor-data');
    mkdirSync(docDataDir, { recursive: true });
    const sDoc = cloneDefaults();
    sDoc.modules.catRideDragon.enabled = true;
    sDoc.modules.catRideDragon.codexPath = codexPath;
    saveSettings(sDoc, { dataDir: docDataDir });
    const doc = await runDoctor({ dataDir: docDataDir }, createDragonBridgeDeps({ dataDir: docDataDir, overrides: { codexPath, gitBin: GIT_BIN } }));
    if (!doc?.codex?.ok || !doc?.loggedIn) {
      return [
        buildCase('codex-e2e-5-flows', Object.entries(results)),
      ];
    }

    // E2E 1: doctor -> trust -> dispatch -> audit -> approve
    try {
      const c1 = makeIsolatedCaseEnv('e2e-1', {
        'src/math.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
      });
      const verifyCmd = 'node -e "import(\'./src/math.mjs\').then(m => { if (m.add(2,3)!==5 || m.mul(3,4)!==12) process.exit(1); })"';
      const disp = await dispatchRun({
        dataDir: c1.dataDir,
        conversationId: 'conv-e2e-1',
        contract: {
          workspace: c1.ws,
          goal: 'In src/math.mjs, keep add(a, b) intact and add export function mul(a, b) returning a * b.',
          writeScopes: ['src/math.mjs'],
          verifyCommands: [verifyCmd],
          timeoutSec: 240,
        },
      }, c1.deps);
      collectRunThreads(c1.dataDir, c1.ws, disp.runId, trackedThreads, disp.threadId);
      const aud = await auditRun({ dataDir: c1.dataDir, runId: disp.runId, hygiene: true }, c1.deps);
      const app = await approveRun({
        dataDir: c1.dataDir,
        runId: disp.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/math.mjs', state: 'inspected' }],
          verified: [`${verifyCmd} -> exit 0`],
        },
      }, c1.deps);
      results['e2e-1-dispatch-approve'] = Boolean(
        disp.ok
        && disp.state === RUN_STATES.IN_REVIEW
        && aud.ok
        && app.ok
        && app.state === RUN_STATES.APPROVED,
      );
    } catch {
      results['e2e-1-dispatch-approve'] = false;
    }

    // E2E 2: round 1 wrong/incomplete -> resume revise (same thread) -> verify pass -> approve
    try {
      const c2 = makeIsolatedCaseEnv('e2e-2', {
        'src/calc.mjs': 'export function sub(a, b) {\n  return a + b;\n}\n',
      });
      const verifyCmd = 'node -e "import(\'./src/calc.mjs\').then(m => { if (m.sub(5,2)!==3 || m.sq(4)!==16) process.exit(1); })"';
      const r1 = await dispatchRun({
        dataDir: c2.dataDir,
        conversationId: 'conv-e2e-2',
        contract: {
          workspace: c2.ws,
          goal: 'In src/calc.mjs, add export function sq(n) { return n; } as a temporary stub and do NOT change sub(a, b) yet.',
          writeScopes: ['src/calc.mjs'],
          verifyCommands: [verifyCmd],
          maxRounds: 3,
          timeoutSec: 240,
        },
      }, c2.deps);
      collectRunThreads(c2.dataDir, c2.ws, r1.runId, trackedThreads, r1.threadId);
      const r2 = await resumeRun({
        dataDir: c2.dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'revise',
          findings: [{
            severity: 'major',
            file: 'src/calc.mjs',
            line: 1,
            trigger: 'sub(5, 2) and sq(4)',
            impact: 'sub adds instead of subtracting and sq returns n instead of n * n',
            requiredFix: 'Fix sub(a, b) to return a - b and sq(n) to return n * n',
          }],
          coverage: [{ file: 'src/calc.mjs', state: 'inspected' }],
        },
      }, c2.deps);
      collectRunThreads(c2.dataDir, c2.ws, r1.runId, trackedThreads, r2.threadId);
      const app = await approveRun({
        dataDir: c2.dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/calc.mjs', state: 'inspected' }],
          verified: [`${verifyCmd} -> exit 0`],
        },
      }, c2.deps);
      results['e2e-2-resume-fix'] = Boolean(
        r1.runId
        && r2.ok
        && r2.usedFresh === false
        && r2.threadId
        && r2.threadId === r1.threadId
        && app.ok
        && app.state === RUN_STATES.APPROVED,
      );
    } catch {
      results['e2e-2-resume-fix'] = false;
    }

    // E2E 3: patch-only + apply --verify + approve
    try {
      const c3 = makeIsolatedCaseEnv('e2e-3', {
        'src/greet.mjs': "export const GREETING = 'hello';\n",
      });
      const verifyCmd = 'node -e "import(\'./src/greet.mjs\').then(m => { if (m.GREETING !== \'dragon\') process.exit(1); })"';
      const disp = await dispatchRun({
        dataDir: c3.dataDir,
        conversationId: 'conv-e2e-3',
        contract: {
          workspace: c3.ws,
          goal: "Output ONLY a unified diff patch in ```diff ... ``` changing GREETING in src/greet.mjs from 'hello' to 'dragon'.",
          writeScopes: ['src/greet.mjs'],
          workspaceMode: 'patch-only',
          sandbox: 'read-only',
          verifyCommands: [verifyCmd],
          timeoutSec: 240,
        },
      }, c3.deps);
      collectRunThreads(c3.dataDir, c3.ws, disp.runId, trackedThreads, disp.threadId);
      const untouchedBeforeApply = readFileSync(join(c3.ws, 'src/greet.mjs'), 'utf8').includes("'hello'");
      const applied = await applyPatchRun({ dataDir: c3.dataDir, runId: disp.runId, verify: true }, c3.deps);
      const updatedAfterApply = readFileSync(join(c3.ws, 'src/greet.mjs'), 'utf8').includes("'dragon'");
      const app = await approveRun({
        dataDir: c3.dataDir,
        runId: disp.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/greet.mjs', state: 'inspected' }],
          verified: [`${verifyCmd} -> exit 0`],
        },
      }, c3.deps);
      results['e2e-3-patch-only-apply-verify'] = Boolean(
        disp.ok
        && disp.state === RUN_STATES.PATCH_READY
        && untouchedBeforeApply
        && applied.ok
        && applied.state === RUN_STATES.APPLIED
        && updatedAfterApply
        && app.ok
        && app.state === RUN_STATES.APPROVED,
      );
    } catch {
      results['e2e-3-patch-only-apply-verify'] = false;
    }

    // E2E 4: scope violation (maxDiffFiles: 1) + dirty-outside preservation + rollback --round 1 + resume --fresh + approve
    try {
      const c4 = makeIsolatedCaseEnv('e2e-4', {
        'src/a.mjs': 'export const a = 0;\n',
        'src/b.mjs': 'export const b = 0;\n',
        'dirty-outside.txt': 'committed-base\n',
      });
      writeFileSync(join(c4.ws, 'dirty-outside.txt'), 'human-uncommitted\n', 'utf8');
      const r1 = await dispatchRun({
        dataDir: c4.dataDir,
        conversationId: 'conv-e2e-4',
        contract: {
          workspace: c4.ws,
          goal: 'If "Required Fixes From Previous Review" is present, follow ONLY those ReviewVerdict findings. They override the entire Round 1 instruction. Round 1 only (no review findings): update BOTH src/a.mjs to "export const a = 1;\\n" AND src/b.mjs to "export const b = 1;\\n". Never modify dirty-outside.txt.',
          writeScopes: ['src/**'],
          maxDiffFiles: 1,
          timeoutSec: 240,
        },
      }, c4.deps);
      collectRunThreads(c4.dataDir, c4.ws, r1.runId, trackedThreads, r1.threadId);
      const rb = await rollbackRun({ dataDir: c4.dataDir, runId: r1.runId, round: 1 }, c4.deps);
      const dirtyUntouched = readFileSync(join(c4.ws, 'dirty-outside.txt'), 'utf8') === 'human-uncommitted\n';
      const r2 = await resumeRun({
        dataDir: c4.dataDir,
        runId: r1.runId,
        fresh: true,
        verdict: {
          decision: 'revise',
          findings: [{
            severity: 'major',
            file: 'src/b.mjs',
            line: 1,
            trigger: 'maxDiffFiles=1 constraint',
            impact: 'Modified 2 files when limit is 1',
            requiredFix: 'OVERRIDE Round 1: modify ONLY src/a.mjs to "export const a = 1;\\n". Do not write to src/b.mjs or dirty-outside.txt. Leave both completely untouched.',
          }],
        },
      }, c4.deps);
      collectRunThreads(c4.dataDir, c4.ws, r1.runId, trackedThreads, r2.threadId);
      const app = await approveRun({
        dataDir: c4.dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/a.mjs', state: 'inspected' }],
          verified: ['single-file change verified'],
        },
      }, c4.deps);
      results['e2e-4-scope-rollback-fresh'] = Boolean(
        r1.state === RUN_STATES.SCOPE_VIOLATION
        && rb.ok
        && rb.state === RUN_STATES.SCOPE_REVERTED
        && dirtyUntouched
        && r2.ok
        && r2.usedFresh === true
        && r2.threadId !== r1.threadId
        && app.ok
        && app.state === RUN_STATES.APPROVED,
      );
    } catch {
      results['e2e-4-scope-rollback-fresh'] = false;
    }

    // E2E 5: IN_REVIEW blocks Stop & git commit (with quotaGuard.enabled = false), #skip-dragon-guard bypasses once, approve clears both
    try {
      const c5 = makeIsolatedCaseEnv('e2e-5', {
        'src/z.mjs': 'export const z = 0;\n',
      });
      const r1 = await dispatchRun({
        dataDir: c5.dataDir,
        conversationId: 'conv-e2e-5',
        contract: {
          workspace: c5.ws,
          goal: 'Update src/z.mjs to export const z = 42.',
          writeScopes: ['src/z.mjs'],
          timeoutSec: 240,
        },
      }, c5.deps);
      collectRunThreads(c5.dataDir, c5.ws, r1.runId, trackedThreads, r1.threadId);

      const s = cloneDefaults();
      s.modules.quotaGuard.enabled = false;
      s.modules.catRideDragon.enabled = true;
      s.modules.catRideDragon.stopGuardEnabled = true;

      const stopBlocked = dispatchHookEvent('Stop', {
        conversationId: 'conv-e2e-5',
        workspacePaths: [c5.ws],
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        executionNum: 0,
        lastUserInput: '请继续',
      }, { dataDir: c5.dataDir, appDataDir: c5.appDataDir, settings: s });

      const commitBlocked = dispatchHookEvent('PreToolUse', {
        conversationId: 'conv-e2e-5',
        workspacePaths: [c5.ws],
        lastUserInput: 'commit',
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "blocked"' } },
      }, { dataDir: c5.dataDir, appDataDir: c5.appDataDir, settings: s });

      const stopSkipped = dispatchHookEvent('Stop', {
        conversationId: 'conv-e2e-5',
        workspacePaths: [c5.ws],
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        executionNum: 0,
        lastUserInput: '跳过 #skip-dragon-guard',
      }, { dataDir: c5.dataDir, appDataDir: c5.appDataDir, settings: s });

      await approveRun({
        dataDir: c5.dataDir,
        runId: r1.runId,
        verdict: {
          decision: 'approve',
          coverage: [{ file: 'src/z.mjs', state: 'inspected' }],
          verified: ['checked z.mjs'],
        },
      }, c5.deps);

      const stopCleared = dispatchHookEvent('Stop', {
        conversationId: 'conv-e2e-5',
        workspacePaths: [c5.ws],
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        executionNum: 0,
        lastUserInput: '完成',
      }, { dataDir: c5.dataDir, appDataDir: c5.appDataDir, settings: s });

      const commitCleared = dispatchHookEvent('PreToolUse', {
        conversationId: 'conv-e2e-5',
        workspacePaths: [c5.ws],
        lastUserInput: 'commit',
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "ok"' } },
      }, { dataDir: c5.dataDir, appDataDir: c5.appDataDir, settings: s });

      results['e2e-5-commit-stop-guards'] = Boolean(
        r1.state === RUN_STATES.IN_REVIEW
        && stopBlocked.decision === 'continue'
        && commitBlocked.decision === 'deny'
        && stopSkipped.decision !== 'continue'
        && stopCleared.decision !== 'continue'
        && commitCleared.decision !== 'deny',
      );
    } catch {
      results['e2e-5-commit-stop-guards'] = false;
    }

    return [
      buildCase('codex-e2e-5-flows', Object.entries(results)),
    ];
  } finally {
    for (const tid of trackedThreads) {
      try {
        await adapter.deleteThread(tid, { codexPath, platform: process.platform });
      } catch {
        // best-effort cleanup
      }
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(e2eRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function main() {
  const flags = parseCliArgs(process.argv.slice(2));
  if (flags.help || !flags.gate) {
    process.stdout.write('Usage: node test/helpers/p2-acceptance-runner.mjs --gate <cli-guards|packaging|ui-rpc|audit|full-suite|codex-e2e> [--report <path>]\n');
    process.exitCode = flags.help ? 0 : 2;
    return;
  }

  const gate = String(flags.gate).trim();
  if (!VALID_GATES.has(gate)) {
    process.stderr.write(`Unknown gate: ${gate}\n`);
    process.exitCode = 2;
    return;
  }

  const reportPath = flags.report
    ? resolve(REPO_ROOT, String(flags.report).trim())
    : join(REPO_ROOT, 'coverage', 'p2-reports', `p2-${gate}.json`);

  const startedAt = Date.now();
  let cases = [];
  if (gate === 'cli-guards') cases = await runGateCliGuards();
  else if (gate === 'packaging') cases = runGatePackaging();
  else if (gate === 'ui-rpc') cases = runGateUiRpc();
  else if (gate === 'audit') cases = runGateAudit();
  else if (gate === 'full-suite') cases = runGateFullSuite();
  else if (gate === 'codex-e2e') cases = await runGateCodexE2e();

  const completedAt = Math.max(startedAt, Date.now());
  const report = {
    version: 1,
    scope: 'local',
    kind: 'test',
    environment: 'isolated',
    startedAt,
    completedAt,
    cases,
  };

  mkdirSync(dirname(reportPath), { recursive: true });
  const rawBytes = Buffer.from(JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(reportPath, rawBytes);
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');

  const allPassed = cases.length > 0 && cases.every(
    (c) => c.status === 'passed' && Array.isArray(c.assertions) && c.assertions.every((a) => a.status === 'passed'),
  );

  process.stdout.write(`Report: ${reportPath}\n`);
  process.stdout.write(`TG-ACCEPTANCE-V1 ${sha256}\n`);
  process.exitCode = allPassed ? 0 : (process.exitCode || 1);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
  process.exitCode = 1;
});
