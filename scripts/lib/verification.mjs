// The Windows shell receives a fixed script and a closed set of operations.
// Never dispatch a .cmd with shell:true or join caller-provided arguments.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const windowsScript = fileURLToPath(new URL('../verify-npm.ps1', import.meta.url));
export function npmCommand(operation, platform = process.platform) {
  if (!['build', 'test', 'build:release'].includes(operation)) throw new Error('Unknown verification operation');
  if (platform === 'win32') {
    return ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', windowsScript, operation]];
  }
  return ['npm', operation === 'test' ? ['test'] : ['run', operation]];
}

// Test titles may contain arbitrary exception text or local paths. Report only
// a static test family / file label and the line number, never child output.
export function testSummary(result) {
  const text = result.stdout || '';
  const full = text.match(/合计 (\d+) 条，通过 (\d+)，失败 (\d+)，取消 (\d+)，跳过 (\d+)，待办 (\d+)/);
  const counts = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
  const values = counts.map((key, i) => full ? Number(full[i + 1]) :
    Number(text.match(new RegExp('^[#ℹ] ' + key + ' (\\d+)', 'm'))?.[1]));
  const clean = values[0] > 0 && values[0] === values[1] && values.slice(2).every(n => n === 0);
  const labels = [...text.matchAll(/(?:^test at |^ +location: ['"]?)(?:.*[\\/])?([a-z0-9-]+\.test\.mjs:\d+)(?=:)/gm)]
    .slice(0, 8).map(m => m[1]);
  const tests = [...text.matchAll(/^\s*(?:✖|not ok \d+ -) (G[0-8] [a-z-]+|[a-z][a-z0-9-]{1,45}):/gm)]
    .slice(0, 8).map(m => m[1]);
  return { ...Object.fromEntries(counts.map((key, i) => [key, values[i]])),
    ok: clean && result.status === 0, exitCode: result.status ?? 1, failedCases: [...new Set([...tests, ...labels])] };
}

export function runVerification(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 1_800_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options, shell: false,
  });
  return { ok: result.status === 0 && !result.error, status: result.status ?? 1, stdout: result.stdout || '' };
}
