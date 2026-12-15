import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { guardCalibration, guardModeAllowed, verifyGuardReplay } from '../src/core/guard-calibration.mjs';
import { learnGuardPatterns, matchGuardPatterns } from '../src/core/command-guard.mjs';
import { auditCurrentGuardWindow, replayGuardCommands } from '../scripts/replay-command-guard.mjs';

const safe = 'git && :assign';
const risky = 'rg :escaped_quote';
const first = 'git status && $branch = (git branch --show-current)';
const second = 'rg -n "role=\\"button\\"" lib';
const start = Date.UTC(2025, 4, 1);
const end = start + 7 * 86400000;
function sample() {
  const calls = [
    { session: 1, order: 1, ts: start, command: first, exitCode: 1, category: 'pwsh_parser_error' },
    { session: 1, order: 2, ts: start, command: second, exitCode: 0 },
    { session: 2, order: 1, ts: start + 123, command: second, exitCode: null, worker: true },
    { session: 3, order: 1, ts: end - 1, command: 'git status', exitCode: null },
    { session: 4, order: 1, ts: end - 1, command: first, exitCode: 1, category: 'other' }
  ].map(row => ({ truncated: false, worker: false, category: '', ...row }));
  const stats = { dirs: 4, missing: 0, full: 4, short: 0, sessions: 4, calls: 5, commands: 5, invalidTime: 0,
    malformed: 0, empty: 0, truncated: 0, redacted: 0, unknownExit: 2, worker: 1, unknownWorker: 0, nonzero: 2, zero: 1 };
  return { start, end, stats, calls };
}

test('批准依据来自固定版本的校准，提案、自报结果和上次返回对象均不能放开 deny', () => {
  const proposed = { version: 1, total: 999999, deny: true, denyRisk: 0 };
  assert.equal(guardModeAllowed([safe], 'deny'), true);
  assert.equal(guardModeAllowed([risky], 'warn'), true);
  assert.equal(guardModeAllowed([safe, risky], 'deny', proposed), false);
  const a = guardCalibration([risky, safe]);
  assert.match(a.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(a, guardCalibration([safe, risky, safe]));
  assert.notEqual(a.digest, guardCalibration([safe]).digest);
  assert.ok(a.denyRisk > 0 && a.warnRisk * 100 <= a.total);
  a.deny = true;
  assert.equal(guardModeAllowed([risky, safe], 'deny'), false);
  for (const invalid of [[], null, [safe, '*'], ['.*'], [proposed], proposed]) {
    assert.equal(guardCalibration(invalid), null);
    assert.equal(guardModeAllowed(invalid, 'warn'), false);
  }
  for (const invalid of ['allow', '__proto__', 'constructor', 'DENY', null]) {
    assert.equal(guardModeAllowed([safe], invalid), false);
  }
});

test('七天全量含首毫秒、同毫秒多工具、未知回执与 worker；非同因失败保守计入', () => {
  const { summary, metrics, ledger } = replayGuardCommands(sample(), [risky, safe]);
  assert.equal(verifyGuardReplay(summary), false);
  assert.deepEqual([metrics.total, metrics.zero, metrics.nonzero, metrics.unknown], [5, 1, 2, 2]);
  assert.deepEqual([metrics.deny.hits, metrics.deny.risk, metrics.warn.hits, metrics.warn.risk], [4, 3, 3, 2]);
  assert.deepEqual(ledger.map(r => r.warn), [true, false, true, false, true]);
  assert.equal(ledger[2].hook, false);
  assert.equal(ledger[3].outcome, 'unknown');
  assert.equal(ledger[1].baseline, true);
  assert.equal(ledger[1].baselineFirst, true);
  assert.equal(ledger[0].baseline, false);
  assert.equal(replayGuardCommands(sample(), [risky]).ledger[1].warn, true);
});

test('新窗逐笔合并全局与项目的独立首拦，缺原件对账或没见过的模式不作为启用依据', () => {
  const projection = sample();
  assert.throws(() => auditCurrentGuardWindow(projection), /原始请求/);
  projection.index = { requests: 5, matched: 5, unreadable: 0, mismatched: 0 };
  for (const prop of ['requests', 'matched', 'unreadable', 'mismatched']) {
    const index = { ...projection.index, [prop]: projection.index[prop] + 1 };
    assert.throws(() => auditCurrentGuardWindow({ ...projection, index }), /原始请求/);
  }
  const result = auditCurrentGuardWindow(projection);
  assert.equal(result.conservative, false);
  assert.equal(result.subsets.unobserved.length, 7);
  assert.equal(result.subsets.pairs.checked, 6);
  assert.equal(result.subsets.pairs.aboveLimit, 6);
  assert.equal(result.subsets.pairs.unsafeAllowed, 6);
  assert.equal(result.warn, false);
  assert.equal(result.deny, false);
  assert.doesNotMatch(JSON.stringify(result), /--show-current|role=|git status/);
  assert.equal(guardModeAllowed([safe], 'deny'), true, '离线诊断不更改批准依据');
});

test('一个调用即使匹配两个模板也只拦一次，两种模板共用首次额度；立即重发只计 deny', () => {
  const projected = sample();
  projected.calls[0].command = first + '; ' + second;
  projected.calls[1].command = projected.calls[0].command;
  projected.calls[0].category = 'inline_script_syntax';
  const { metrics, ledger, summary } = replayGuardCommands(projected, [risky, safe]);
  assert.deepEqual(ledger[0].matched, [safe, risky]);
  assert.equal(ledger[0].risk, true);
  assert.deepEqual(summary.groups.filter(g => g[0] === 3), [[3, 0, 1, 1], [3, 3, 1, 1]]);
  assert.equal(metrics.warn.hits, 3);
  assert.equal(metrics.deny.hits, 4);
});

test('拒绝丢行、重复、跨窗、截断、不完整回执和宽松时间窗口', () => {
  for (const change of [
    p => p.calls.pop(), p => p.calls.push(p.calls[0]), p => { p.calls[1].order = 1; },
    p => { p.calls[0].order = 2; }, p => { p.calls[1].worker = true; p.stats.worker++; },
    p => p.end++, p => p.calls[3].ts++, p => p.calls[0].ts--, p => p.stats.zero++,
    p => { p.calls[2].exitCode = '0'; }, p => { p.calls[1].truncated = true; },
    p => { p.calls[0].command = ''; }, p => { p.stats.malformed++; }
  ]) {
    const projection = sample();
    change(projection);
    assert.throws(() => replayGuardCommands(projection, [safe, risky]));
  }
});

test('同一规则的不同写法逐条核对，反例中不存在指定的命令结构', () => {
  const cases = [
    ['git && :assign', 'git log -1 && $id = (git describe)', 'git log -1; $id = (git describe)'],
    ['node -e :unchecked_read', 'node --eval "\nrequire(\'fs\').readFileSync(\'./one\')\n"',
      'node --eval "\nif (existsSync(\'./one\')) require(\'fs\').readFileSync(\'./one\')\n"'],
    ['node :variable_redirect', 'node job.cjs > "$target"', 'node job.cjs > output.txt'],
    ['pnpm :chained_dir', 'pnpm --dir ui lint && pnpm --dir api lint', 'pnpm --dir ui lint'],
    ['pwsh -command :escaped_quote', 'pwsh -c "echo \\"x\\""', 'pwsh -c "echo 1"'],
    ['python :heredoc', 'python3 - << EOF\nprint(2)\nEOF', 'python3 script.py'],
    ['python -c :escaped_quote', 'py -c "print(\\"a\\")"', 'py -c "print(2)"'],
    ['node -e :escaped_quote', 'node --eval "String(\\"x\\")"', 'node -e "String(3)"'],
    ['rg :escaped_quote', 'rg -e "q=\\"foo\\""', 'rg -e plain']
  ];
  const all = cases.map(([pattern]) => pattern);
  for (const [pattern, positive, negative] of cases) {
    assert.deepEqual(matchGuardPatterns(all, positive), [pattern]);
    assert.deepEqual(matchGuardPatterns(all, negative), []);
  }
  assert.equal(guardModeAllowed(all, 'warn'), true);
  assert.equal(guardModeAllowed(all, 'deny'), false);
  assert.equal(guardModeAllowed([safe, 'python :heredoc'], 'deny'), true);
});

test('独立反例与差分不记原始参数、机器信息和回执正文', () => {
  const control = [
    'git status; $name = (git branch --show-current)', 'git status && git log -1',
    'rg --fixed-strings plain lib', 'Write-Output \'rg -n "a\\"b"\'',
    'node -e "console.log(1)"', 'python -c "print(42)"', '# ' + first
  ];
  for (const command of control) assert.deepEqual(learnGuardPatterns(command), []);
  assert.deepEqual(matchGuardPatterns([safe, risky], first + '; ' + second), [safe, risky]);
  const projection = sample();
  projection.calls[0].command += '; Write-Output "opaque-argument"';
  const report = JSON.stringify(replayGuardCommands(projection, [risky, safe]));
  assert.doesNotMatch(report, /opaque-argument|--show-current|role=|git status/);
});
