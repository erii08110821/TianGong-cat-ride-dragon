/** 用户显式指令、单次逃生口共用的正文边界。零第三方与数据库依赖。 */
const HISTORY_HEADER = /^(?:#{1,6}\s*)?(?:以下是|以下为|下面是)?(?:历史(?:会话|对话|记录|消息)?|(?:会话|对话|聊天)(?:历史|记录|摘要)|上一?轮(?:会话|对话|记录|输入)|引用|示例|样例|(?:文件|日志|代码|文档|仓库|README(?:\.md)?).{0,20}(?:内容|摘录|命令|示例|原文)|conversation[ _-]?history|history|transcript|example)\s*[:：]?\s*$/i;
const ROLE_LINE = /^(?:用户|助手|系统|user|assistant|system|tool)\s*[:：]/i;
const REFERENCE = /(?:历史|上一?[轮次]|之前(?:的|说|写|用)|曾经|(?:文件|仓库|文档|代码|记录|日志|README(?:\.md)?)\s*(?:中|里|上|写|提)|引用|复述|提到|写着|原文|示例|样例|举例|例如|比如|讨论|如何使用|怎么用|什么意思|什么是|是否使用|(?:解释|说明|介绍)(?:一下|下)?\s*[:：]?$|\b(?:example|quote|previously|history|explain|what|how|why)\b)/i;
const DENIAL = /(?:禁止|不要|不用|不需要|不得|无需|不许|别|勿|不|\b(?:never|not|don't|without)\b)\s*(?:(?:再|加上?|附带|开启|启用|使用|调用|执行|输入|触发|用|写|带|use|run|add)\s*){0,3}$/i;
const QUESTION = /^(?:[?？]|是(?:什么|啥|怎么|干嘛|干什么|否)|怎么|如何|的(?:意思|用法|含义|作用|用途|逻辑|例子)|什么意思|有什么用|会不会|能否|有何作用|\b(?:meaning|usage|mean)\b)/i;
const QUOTES = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', "'": "'" };

// 不从粘贴的历史中提取内嵌 USER_REQUEST；仅识别最外层宿主封装。未闭合引用和围栏不授权后续内容。
function currentRequest(text) {
  const request = /^\s*<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
  const body = (request?.[1] ?? text).split(/<ADDITIONAL_METADATA\b/i, 1)[0]
    .replace(/<(history|conversation[_-]history|chat[_-]history|transcript|context|quote|blockquote|code|pre|file(?:_content)?|system-reminder|tool_result|user_request)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  const lines = [];
  let fence = '';
  let quote = '';
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && !line.split(fence[0]).join('')) fence = '';
      continue;
    }
    if (!quote) {
      if (/^(?: {4}|\t|\s*>)/.test(raw) || ROLE_LINE.test(line)) continue;
      fence = /^(?:`{3,}|~{3,})/.exec(line)?.[0] ?? '';
      if (fence) continue;
      if (HISTORY_HEADER.test(line)) break;
    }
    let plain = '';
    let pos = 0;
    for (const m of line.matchAll(/`+|[“”‘’「」『』"]|(?<![a-z])'|'(?![a-z])/gi)) {
      if (!quote) {
        quote = m[0][0] === '`' ? m[0] : QUOTES[m[0]];
        if (!quote) continue;
        plain += line.slice(pos, m.index) + ' ';
      } else if (m[0] === quote) {
        quote = '';
        pos = m.index + m[0].length;
      }
    }
    lines.push(quote ? plain : plain + line.slice(pos));
  }
  return lines.join('\n');
}

/** 标签仍允许中文紧邻及多个并用。斜杠命令只承认指令位置和明确要求执行的语句。 */
export function hasUserDirective(lastUserInput, token, { veto } = {}) {
  if (typeof lastUserInput !== 'string' || !token || !lastUserInput.toLowerCase().includes(token.toLowerCase())) return false;
  const body = currentRequest(lastUserInput);
  if (veto?.test(body)) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![a-z0-9_#./\\\\-])${escaped}(?![a-z0-9_/-])`, 'gi');
  for (const line of body.split('\n')) {
    for (const match of line.matchAll(pattern)) {
      const before = line.slice(0, match.index).split(/[。；！？;!?]/).at(-1).trim();
      const after = line.slice(match.index + token.length).trim();
      if (REFERENCE.test(before) || DENIAL.test(before) || QUESTION.test(after)) continue;
      if (token.startsWith('/') && before && !/(?:请|用|执行|启动|开启|启用|运行|调用|通过|切到|切换到|走|按|\b(?:use|run|start|invoke|please)|#[\w-]+|[，,。;；])\s*$/i.test(before)) continue;
      return true;
    }
  }
  return false;
}

export function hasEscapeHatch(lastUserInput, tag) {
  return hasUserDirective(lastUserInput, String(tag || ''));
}
