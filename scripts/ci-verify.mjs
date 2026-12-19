// Only structured, bounded results go to CI logs and artifacts.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fullTestSummary, npmCommand, runVerification, testSummary } from './lib/verification.mjs';

const core = process.argv[2] === 'core';
const report = { platform: process.platform, node: process.version, sha: process.env.GITHUB_SHA, steps: [] };
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'tg-ci-'));
const env = {
  ...process.env, TIANGONG_HOME: join(scratch, 'tg'), TIANGONG_HOME_PER_DATA_DIR: '1',
  PLUGIN_DATA: join(scratch, 'plugin'), ANTIGRAVITY_APP_DATA_DIR: join(scratch, 'host'),
  ANTIGRAVITY_CDP_PORT_FILE: join(scratch, 'missing.port'), CODEX_HOME: join(scratch, 'fake-cli'),
  CLAUDE_CONFIG_DIR: join(scratch, 'no-host'),
};
const out = 'coverage/ci';
mkdirSync(out, { recursive: true });
function step(name, [command, args], summarize) {
  const result = runVerification(command, args, { env });
  const info = { name, ok: result.ok, exitCode: result.status };
  report.steps.push(info);
  if (summarize) Object.assign(info, summarize(result));
  console.log(JSON.stringify(info));
  if (!result.ok || !info.ok) throw new Error(name);
}

try {
  if (core) {
    step('core', [process.execPath, ['--import', './test/helpers/isolate-tiangong-home.mjs',
      '--test', '--test-reporter=tap', 'test/cat-ride-dragon-core.test.mjs']], testSummary);
  } else {
    step('build', npmCommand('build'));
    const files = readdirSync('test').filter(name => name.endsWith('.test.mjs')).length;
    step('test', npmCommand('test'), result => fullTestSummary(result, files));
    step('audit', [process.execPath, ['--import', './test/helpers/isolate-tiangong-home.mjs',
      'scripts/ci-audit.mjs', process.env.TG_BASE || '']], result => result.stdout ? JSON.parse(result.stdout) : {});
    step('distribution', [process.execPath, ['test/helpers/m2-acceptance-runner.mjs', '--gate', 'distribution']]);
    const g5 = JSON.parse(readFileSync('coverage/m2-reports/m2-distribution.json', 'utf8'));
    if (g5.status !== 'passed' || g5.revision.head !== report.sha) throw new Error('revision');
    report.distribution = { tests: g5.tests.tests, cleanup: g5.cleanup, ...g5.distribution };
  }
  report.status = 'passed';
} catch {
  report.status = 'failed';
  process.exitCode = 1;
} finally {
  try { rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }); }
  catch { report.status = 'cleanup failed'; process.exitCode = 1; }
  const json = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(join(out, 'summary.json'), json);
  if (process.env.GITHUB_ACTIONS === 'true') {
    // Public check annotations carry only counters, bounded test labels and
    // the checksum of the sanitized artifact, never child stdout or errors.
    const tests = report.steps.find(s => s.name === 'core' || s.name === 'test');
    const notice = {
      status: report.status, node: process.version, step: report.steps.at(-1)?.name,
      tests: tests?.tests, pass: tests?.pass, fail: tests?.fail, skipped: tests?.skipped,
      cancelled: tests?.cancelled, todo: tests?.todo, failedCases: tests?.failedCases,
      sha256: createHash('sha256').update(json).digest('hex'),
    };
    console.log('::notice title=Verification summary::' + JSON.stringify(notice));
  }
}
