import { createHash } from 'node:crypto';
import { classifyToolResult, resultHeader } from './tool-result.mjs';
import { isAbsolute, relative, resolve } from 'node:path';
import { matchCommandPattern } from './memory-delivery-format.mjs';

// 只在评价时等价化已知目录下的单脚本调用。不扩张守卫模式或把复合命令的退出码借给子句。
export function matchesOperation(call, memory, workspaceRoot) {
  if (!call.command || !memory.commands.length) return false;
  const direct = memory.commands.some(p => matchCommandPattern(p, call.command));
  if (!memory.output) return direct;
  const command = /^(node|python3?|py)\s+(?:"([^"$`]+)"|'([^']+)'|([^\s'"`$;&|<>]+))$/i.exec(call.command.trim());
  if (!command || !workspaceRoot) return false;
  const file = command[2] || command[3] || command[4];
  if (!isAbsolute(file) && call.cwd && !isAbsolute(call.cwd)) return false;
  const path = relative(workspaceRoot, resolve(call.cwd || workspaceRoot, file)).replaceAll('\\', '/');
  if (!path || isAbsolute(path) || path.startsWith('..')) return false;
  return memory.commands.some(p => p === `${command[1]} ${path}`);
}

// 只识别明确、可逐行核对的字面约定。不执行记忆中的表达式，也不把正文或输出写进账本。
const hash = line => createHash('sha256').update(line).digest('hex');
export function outputContract(body) {
  const lines = new Set();
  for (const match of String(body || '').matchAll(/(?:^|[。；\n])\s*验收输出行[：:]\s*([^\n。；]{1,128})(?=[。；\n]|$)|必须退出码(?:为)?(?:零|0)且输出[ \t]+([^\n。；]{1,128}?)[ \t]+才通过(?=[。；\n]|$)/gu)) {
    const literal = (match[1] || match[2]).trim();
    if (!literal || /(?:或者|或是|任一|…|\*|\$\{)/.test(literal)) return 'ambiguous';
    lines.add(hash(literal));
  }
  if (lines.size > 1) return 'ambiguous';
  return [...lines][0] || '';
}

export function commandOutcome(entry, contract) {
  const state = classifyToolResult(entry, { command: true });
  if (state !== 'completed') return state;
  if (!contract) return 'executed';
  if (contract === 'ambiguous' || entry.truncated_fields?.includes?.('content') ||
      /The tool's output was truncated|\[output truncated\]/i.test(entry.content)) return 'unknown';
  const { body } = resultHeader(entry.content);
  const result = /^Command exited with code 0\.?\r?\n\s*Command output:\r?\n([\s\S]*)$/i.exec(body);
  if (!result) return 'unknown';
  return result[1].split(/\r?\n/).some(line => line.length <= 128 && hash(line) === contract) ? 'verified' : 'mismatch';
}
