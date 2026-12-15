/** 只读当前轮最后两次请求和回执。输出固定文案和去重摘要，不拦截、不续写记忆。 */
import { createHash } from 'node:crypto';
import { learnGuardPatterns } from '../../core/command-guard.mjs';
import { calibratedGuardPatterns } from '../../core/guard-calibration.mjs';
import { classifyToolResult, commandExitCode, resultHeader, toolCallKey } from '../../core/tool-result.mjs';
import { parseToolArgsObject, unwrapString } from './live-verification-guard.mjs';

const calibrated = new Set(calibratedGuardPatterns());
const complete = entry => !entry.truncated_fields?.length && !entry.truncated && !entry.error &&
  !entry.is_error && !entry.isError && !entry.cancelled && !entry.canceled && entry.ok !== false &&
  (!entry.status || /^(?:DONE|COMPLETED|SUCCESS|SUCCEEDED)$/i.test(entry.status));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// 无编号只有相邻、单调用且单终态才可配对。并行同错、执行中、补发、截断等均不猜测。
function failure(request, receipt) {
  if (request?.type !== 'PLANNER_RESPONSE' || receipt?.type !== 'GENERIC' ||
      request.tool_calls?.length !== 1 || !complete(request) || !complete(receipt)) return null;
  const call = request.tool_calls[0];
  if (call?.name !== 'run_command' || !complete(call)) return null;
  const id = toolCallKey(call.id ?? call.tool_call_id ?? call.toolCallId);
  if (id !== toolCallKey(receipt.tool_call_id ?? receipt.toolCallId)) return null;
  if (request.step_index != null && receipt.step_index !== request.step_index + 1) return null;
  if (typeof receipt.content !== 'string' || receipt.content.length > 16_384 ||
      classifyToolResult(receipt, { command: true }) !== 'failed') return null;
  const { body } = resultHeader(receipt.content);
  if (!(commandExitCode(body) > 0) || /<truncated \d+ bytes>|The tool's output was truncated/i.test(receipt.content)) return null;
  const args = parseToolArgsObject(call.args ?? call.arguments ?? call.input);
  const raw = args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? args.cmd ?? args.script;
  const cwd = args.Cwd ?? args.cwd ?? '';
  if (typeof raw !== 'string' || raw.length > 32768 || /<truncated \d+ bytes>/.test(raw) || typeof cwd !== 'string') return null;
  const command = unwrapString(raw);
  if (!command.trim()) return null;
  const output = body.replace(/^Command exited with code \d+\.?\s*(?:Command output:\s*)?/i, '')
    .replace(/\x1b\[[0-9;]*m/g, '').trim();
  return { id, command, cwd, output, code: commandExitCode(body) };
}

// 首错只认校准过的语法；必须同时有本次命令结构和解释器的直接诊断。
export function guardCorrection(pattern) {
  if (pattern === 'git && :assign') return '把赋值拆到新语句，确认上一条 Git 命令成功后再取结果。';
  if (pattern === 'node -e :unchecked_read') return '先确认工作目录和目标文件是否存在，再读取文件并处理读取异常。';
  if (pattern === 'node :variable_redirect') return '先展开并核对输出路径，确认目录存在，再将结果写入文件。';
  if (pattern === 'pnpm :chained_dir') return '先核对各个 --dir 目录，给路径加引号，分开执行并逐一检查退出码。';
  if (pattern === 'rg :escaped_quote') return '用单引号包住搜索表达式，或把模式写入文件后用 -f 读取。';
  if (pattern === 'python :heredoc') return 'PowerShell 不支持 Bash 的 << 写法。将代码保存为独立脚本再执行。';
  return 'PowerShell 中反斜杠不能转义外层引号；可将内联代码保存为独立的脚本文件，或用单引号包裹并将内部单引号写两次。';
}

function syntaxAdvice({ command, output }) {
  const patterns = learnGuardPatterns(command);
  if (patterns.length !== 1 || !calibrated.has(patterns[0])) return null;
  const [pattern] = patterns;
  const parser = /^ParserError\s*:/i.test(output);
  if (pattern === 'git && :assign') {
    if (!parser || !/unexpected token ['"]=['"]/i.test(output)) return null;
  } else if (pattern === 'python :heredoc') {
    if (!parser || !/redirection operator|reserved for future use/i.test(output)) return null;
  } else if (pattern === 'rg :escaped_quote') {
    if (!parser && !/^rg: regex parse error:/i.test(output)) return null;
  } else {
    const inline = /^(?:\[eval\d*\]|file:\/\/\/[^\n]+\/\[eval\d*\]|File "<string>", line )/i.test(output) &&
      /(?:^|\n)SyntaxError:/i.test(output);
    if (!pattern.endsWith(':escaped_quote') || (!parser && !inline)) return null;
  }
  return [pattern, guardCorrection(pattern)];
}

// 仅对实返、重复的诊断建议补证，不根据工具名推测版本，也不将其升级为新的语法守卫。
function repeatedAdvice({ command, output }) {
  if (/\b(?:--test|test|pytest|jest|vitest|build|lint|check|expect|assert)\b/i.test(command) ||
      /(?:AssertionError|ECONN|ETIMEDOUT|timed out|network error|not ok \d)/i.test(output)) return null;
  const option = /^(?:Error:\s*)?(?:unknown|unrecognized|invalid) (?:option|flag|argument)[:\s]+['"]?(-{1,2}[a-z][\w-]*)\b/i.exec(output)?.[1];
  if (option && command.split(/\s+/).some(w => w === option || w.startsWith(option + '='))) {
    return ['option', '先查实际工具版本和对应子命令的 --help，再核对选项名、层级与参数格式。'];
  }
  if (/^(?:node:[^\n]+\n[\s\S]{0,500})?Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package /m.test(output)) {
    return ['package', '按脚本所在目录核对包解析位置。临时模块不会自动从工作目录找包，先确认项目依赖与导入地址。'];
  }
  if (/^(?:Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find module ['"](?:\.|[a-z]:[\\/]|\/)|Error: ENOENT: no such file or directory|Get-Content: Cannot find path )/im.test(output)) {
    return ['path', '核对工作目录、脚本相对路径和目标文件是否存在，不要把缺文件当作缺包。'];
  }
  return null;
}

// 明确受控失败或取不到本轮任务时保持安静。只看用户请求，不让宿主附带的计划、示例替代用户意图。
function ordinaryTask(entries, lastUserInput) {
  const user = entries.findLast(e => e?.type === 'USER_INPUT');
  const raw = user ? user.content : lastUserInput;
  if (typeof raw !== 'string' || raw.length > 65536 || user && !complete(user)) return false;
  const text = (raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? raw.split('<ADDITIONAL_METADATA>', 1)[0]).trim();
  return text && !/(?:预期|预计|故意|刻意|复现|重现|模拟|制造|应当|应该|必须|观察|验证).{0,16}(?:失败|报错|出错|错误|异常|非零|不通过|抛错)|(?:负例|反例|负向测试|负对照|故障注入|先红后绿|红灯测试)|(?:expected?|intentional(?:ly)?|deliberate(?:ly)?|reproduce|simulate|should|must).{0,30}(?:fail|error|non[- ]?zero|throw)|negative (?:test|control|case)/i.test(text);
}

export function evaluateCommandRetry(entries, seen, lastUserInput) {
  try {
    if (!Array.isArray(entries) || entries.length < 2) return null;
    const last = failure(entries.at(-2), entries.at(-1));
    if (!last || !ordinaryTask(entries, lastUserInput)) return null;
    const prior = failure(entries.at(-4), entries.at(-3));
    const repeated = prior && (!last.id || last.id !== prior.id) && prior.command === last.command &&
      prior.cwd === last.cwd && prior.output === last.output && prior.code === last.code &&
      (entries.at(-3).step_index == null || entries.at(-3).step_index + 1 === entries.at(-2).step_index);
    const advice = syntaxAdvice(last) || (repeated && repeatedAdvice(last));
    if (!advice) return null;
    const [cause, text] = advice;
    const key = digest(repeated ? ['retry', cause, last.cwd, last.command, last.output] : ['syntax', cause, last.cwd]);
    if (seen.has(key)) return null;
    const prefix = repeated ? '连续两次相同命令返回同一诊断，先换证据或换方法，避免原样重试。' : '';
    return { key, text: '【天工命令纠偏】' + prefix + text };
  } catch { return null; }
}
