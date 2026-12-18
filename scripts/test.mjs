import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { pipeline } from 'node:stream/promises';
import { batches, executionWaves, planTests } from './test-plan.mjs';

const args = process.argv.slice(2);
const mode = args.includes('--related') ? 'related' : args.includes('--quick') ? 'quick' : 'full';
const rest = args.filter(arg => !['--quick', '--related', '--list'].includes(arg));
const { files, reason } = await planTests({ mode, paths: mode === 'related' ? rest : [] });
console.log('[TianGong test] ' + reason + ' · ' + files.length + ' 个文件');
if (args.includes('--list')) {
  console.log(files.join('\n'));
} else {
  const started = performance.now();
  // 全量发版流程已先构建 AG。局部回归自行刷新产物，防止读到上次开发的旧包。
  if (mode !== 'full' || !existsSync('dist/hook-dispatch.mjs')) build('scripts/build.mjs');

  // 大型回放和服务测试同时占用多个子进程，仅在并行余量充足时增加两个工作进程。
  const cpus = availableParallelism();
  const workers = Math.max(1, Math.min(cpus >= 20 ? 10 : 8, cpus - 1));
  const groups = batches(files);
  const preload = ['--import', './test/helpers/isolate-tiangong-home.mjs'];
  const options = mode === 'related' ? [] : rest;
  // 自定义 Node 选项、报告器和旧版 Node 保留原生 CLI 行为。
  const cli = options.length || process.env.NODE_OPTIONS?.includes('--test-') || Number(process.versions.node.split('.')[0]) < 24;
  const total = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const [index, batch] of groups.entries()) {
    // 全新环境验证毫秒级预算，单独调度，避免与大文件、进程树和服务测试争抢 CPU 与磁盘。
    if (groups.length > 1) console.log('[TianGong test] 第 ' + (index + 1) + '/' + groups.length + ' 批，统计按执行组输出');
    if (cli) {
      const status = runNode(['--test', '--test-concurrency=' + workers, ...preload, ...options, ...batch]);
      if (status !== 0) process.exitCode = status;
      continue;
    }
    // CLI 会对路径重新排序。显式传 files 才能让较慢的回放与其他用例并行收尾。
    for (const files of executionWaves(batch)) {
      const stream = run({ files, concurrency: workers, execArgv: preload });
      let summary;
      stream.on('test:summary', data => {
        if (!data.file) summary = data;
      });
      await pipeline(stream, new spec(), process.stdout, { end: false });
      if (!summary) throw new Error('未收到测试执行组汇总');
      if (!summary.success) process.exitCode = 1;
      for (const key of Object.keys(total)) total[key] += summary.counts[key];
    }
  }
  if (!cli) {
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`[TianGong test] 合计 ${total.tests} 条，通过 ${total.passed}，失败 ${total.failed}，取消 ${total.cancelled}，跳过 ${total.skipped}，待办 ${total.todo}，耗时 ${seconds} 秒`);
  }
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function build(script) {
  const status = runNode([script]);
  if (status !== 0) process.exit(status);
}
