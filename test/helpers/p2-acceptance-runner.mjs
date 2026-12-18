#!/usr/bin/env node
/**
 * TianGong cat-ride-dragon deterministic P2 acceptance gate runner.
 * Implements gates matching `.tiangong/swarm-blueprint.json` requirements R1-R6:
 *   cli-guards | packaging | ui-rpc | audit | full-suite | codex-e2e
 * Writes strict-schema UTF-8 (no BOM) report JSON to `coverage/p2-reports/p2-<gate>.json`,
 * prints `TG-ACCEPTANCE-V1 <sha256_of_raw_report_bytes>`, and exits 0 iff all assertions pass.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REQUIRED_CORE_FILES, DEPLOY_FILES } from '../../src/core/release-package.mjs';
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

async function runGateCodexE2e(model) {
  const { runReal } = await import('./m2-codex-e2e.mjs');
  const { legacyNames } = await import('./codex-scenarios.mjs');
  const report = await runReal({ legacy: true, model });
  return [buildCase('codex-e2e-5-flows', legacyNames.map((name, index) =>
    [name, report.cases[index]?.status === 'passed' && (index !== 4 || report.status === 'passed')]))];
}

async function main() {
  const flags = parseCliArgs(process.argv.slice(2));
  if (flags.help || !flags.gate) {
    process.stdout.write('Usage: node test/helpers/p2-acceptance-runner.mjs --gate <cli-guards|packaging|ui-rpc|audit|full-suite|codex-e2e> [--report <path>] [--model <name>]\n');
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
  else if (gate === 'codex-e2e') cases = await runGateCodexE2e(flags.model);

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
