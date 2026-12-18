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

// npm test prints two batches. The regular batch may contain several
// separately scheduled groups. Never accept only the first group's counters.
export function fullTestSummary(result, fileCount) {
  const text = result.stdout || '';
  const files = Number(text.match(/^\[TianGong test\] 全量测试 · (\d+) 个文件/m)?.[1]);
  const counts = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
  const totals = Object.fromEntries(counts.map(key => [key, 0]));
  const parts = text.split(/^\[TianGong test\] 第 (\d+\/\d+) 批.*$/m);
  let complete = files === fileCount && parts.length === 5 && parts[1] === '1/2' && parts[3] === '2/2';
  const batches = [parts[2], parts[4]].map(part => {
    const groups = (part || '').split(/^(?=[#ℹ] tests \d+)/m).filter(s => /^[#ℹ] tests \d+/.test(s));
    const sizes = [];
    for (const stdout of groups) {
      const summary = testSummary({ status: 0, stdout: stdout.split('[TianGong test] 合计')[0] });
      if (!summary.ok) complete = false;
      for (const key of counts) totals[key] += summary[key];
      sizes.push(summary.tests);
    }
    return sizes;
  });
  const summary = testSummary(result);
  const footer = /^\[TianGong test\] 合计 /m.test(text);
  const matches = footer ? counts.every(key => totals[key] === summary[key]) : Number(process.versions.node.split('.')[0]) < 24;
  return { ...summary, ...totals, files, batches,
    ok: complete && matches && summary.ok && batches[0].length === 1 && batches[1].length > 0 };
}

export function runVerification(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 1_800_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options, shell: false,
  });
  return { ok: result.status === 0 && !result.error, status: result.status ?? 1, stdout: result.stdout || '' };
}
