import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCommandRetry } from '../src/modules/quota-guard/command-retry.mjs';

const broken = 'node -e "console.log(/x=\\"([^\\"]+)\\"/.source)"';
const fixed = `node -e 'console.log(/x="([^"]+)"/.source)'`;
const parser = "ParserError: \nLine |\n1 | Missing type name after '['.";
const task = '核对这批记录，输出筛选结果。';
const evaluate = (entries, seen = new Set()) => evaluateCommandRetry(entries, seen, task);
function pair(command = broken, error = parser, { cwd = '', code = 1, step = 2, id } = {}) {
  return [
    { type: 'PLANNER_RESPONSE', step_index: step, status: 'DONE',
      tool_calls: [{ name: 'run_command', id, args: { CommandLine: command, Cwd: cwd } }] },
    { type: 'GENERIC', step_index: step + 1, status: 'DONE', tool_call_id: id,
      content: `Created At: now\nCompleted At: now\nCommand exited with code ${code}.\n\nCommand output:\n${error}` }
  ];
}

test('同根因换参数仍只提醒一次，改正、成功但输出含错误、同标签不同根因不提示', () => {
  const first = evaluate(pair());
  assert.match(first.text, /天工命令纠偏.*单引号/);
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(first).sort(), ['key', 'text']);
  assert.doesNotMatch(JSON.stringify(first), /console|Missing type|ParserError/);
  const seen = new Set([first.key]);
  assert.equal(evaluate(pair(broken.replace('-e ', '--eval ')), seen), null);
  assert.equal(evaluate(pair(fixed, 'x="([^"]+)"', { code: 0 })), null);
  assert.equal(evaluate(pair(broken, 'TypeError: not a function', { code: 0 })), null);
  assert.equal(evaluate(pair(broken, '[eval]:1\nError: ENOENT: no such file or directory')), null);
  assert.equal(evaluate(pair(fixed, parser)), null);
  assert.equal(evaluate(pair(broken, 'tests failed: example ParserError: invalid')), null);
  assert.equal(evaluate(pair(broken, 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package')), null);
});

test('首错必须是已校准的结构且解释器诊断匹配，区分引号、正则、串联赋值和重定向', () => {
  const cases = [
    ['node -e "String(\\"x\\")"', '[eval]:1\nString(\\\nSyntaxError: Invalid or unexpected token', /单引号/],
    ['python -c "print(\\"a\\")"', 'File "<string>", line 1\nSyntaxError: invalid syntax', /单引号/],
    ['git status && $x = (git branch)', "ParserError: Unexpected token '=' in expression or statement", /赋值/],
    ['python - << EOF\nprint(2)\nEOF', 'ParserError: Missing file specification after redirection operator.', /独立脚本/],
    ['rg -n "x=\\"a\\"" lib', 'rg: regex parse error:\nerror: unclosed group', /搜索表达式/]
  ];
  for (const [command, error, expected] of cases) {
    assert.match(evaluate(pair(command, error)).text, expected);
    assert.equal(evaluate(pair(command, 'Error: test_failure')), null);
  }
});

test('第二次相邻独立请求只升级一次；插入编辑、换目录、输入、诊断、退出码或调用号重放都不是空转', () => {
  const a = pair(broken, parser, { id: 'a' });
  const b = pair(broken, parser, { step: 4, id: 'b' });
  const seen = new Set([evaluate(a).key]);
  const retry = evaluate([...a, ...b], seen);
  assert.match(retry.text, /换证据/);
  assert.equal(seen.size, 1);
  seen.add(retry.key);
  assert.equal(evaluate([...b, ...pair(broken, parser, { step: 6, id: 'c' })], seen), null);
  for (const prior of [
    [...a, ...pair('node --test', 'not ok 1')], pair(broken, parser, { id: 'b' }),
    pair(broken, parser, { cwd: 'another' }), pair(broken, parser, { code: 2 }),
    pair(broken, parser, { step: 1 }), pair(fixed), pair(broken, parser + ' more')
  ]) assert.equal(evaluate([...prior, ...b], new Set([evaluate(a).key])), null);
});

test('CLI 选项、包和路径只在诊断原样重复时建议取证，不依据未知子命令猜参数', () => {
  for (const [cmd, detail, advice] of [
    ['node tool.mjs --output summary', "Error: Unknown option '--output'", /版本.*--help/],
    ['node scratch.mjs', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'demo' imported from file", /包解析/],
    ['node scratch.mjs', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './demo.mjs'", /目标文件/]
  ]) {
    const one = pair(cmd, detail);
    assert.equal(evaluate(one), null);
    const result = evaluate([...one, ...pair(cmd, detail, { step: 4 })]);
    assert.match(result.text, advice);
    assert.doesNotMatch(result.text, /demo|scratch|--output/);
    assert.equal(evaluate([...one, ...pair(cmd, detail + ' changed', { step: 4 })]), null);
  }
  for (const [cmd, detail] of [
    ['node tool.mjs --pattern a', "Error: unknown --cli command 'scan'"],
    ['node tool.mjs --query a', "Error: Unknown option '--pattern'"],
    ['node --test suite.mjs', "Error: Cannot find module './demo'"],
    ['npm test', 'AssertionError: expected 0'], ['rg word', ''], ['curl example.invalid', 'ECONNRESET'],
    ['node app.mjs', 'Error: ENOENT: no such file or directory\nnetwork error']
  ]) assert.equal(evaluate([...pair(cmd, detail), ...pair(cmd, detail, { step: 4 })]), null);
});

test('受控失败、重现错误和当轮输入不可知均保持安静，宿主元数据不算用户意图', () => {
  const calls = [...pair(), ...pair(broken, parser, { step: 4 })];
  for (const text of [undefined, '', '预期失败', '请复现这个错误', '故意执行报错命令', '做负对照', 'should fail']) {
    assert.equal(evaluateCommandRetry(calls, new Set(), text), null);
    assert.equal(evaluate([{ type: 'USER_INPUT', content: text }, ...calls]), null);
  }
  const user = { type: 'USER_INPUT', content: `<USER_REQUEST>${task}</USER_REQUEST><ADDITIONAL_METADATA>预期失败</ADDITIONAL_METADATA>` };
  assert.match(evaluateCommandRetry([user, ...calls], new Set()).text, /换证据/);
});

test('拒绝错配、并发、启动、截断、取消、读取噪声和不完整回执', () => {
  for (const change of [
    (q, r) => { r.status = 'CANCELLED'; }, (q, r) => { r.status = 'RUNNING'; },
    (q, r) => { r.content = 'Started background command\n' + r.content; },
    (q, r) => { r.content = 'Tool call denied by pre-tool hook\n' + r.content; },
    (q, r) => { r.tool_call_id = 'other'; }, (q, r) => { r.step_index++; },
    q => { q.tool_calls[0].name = 'read_file'; }, q => { q.tool_calls.push(q.tool_calls[0]); },
    q => { q.truncated_fields = ['tool_calls']; }, (q, r) => { r.truncated_fields = ['content']; },
    q => { q.tool_calls[0].args.CommandLine += '\n<truncated 10 bytes>'; }
  ]) {
    const entries = pair();
    change(...entries);
    assert.equal(evaluate(entries), null);
  }
  assert.equal(evaluate([pair()[1]]), null);
});
