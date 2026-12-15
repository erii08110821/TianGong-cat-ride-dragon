/**
 * 天工（TianGong）记忆送达的纯函数层（§6.1 开局补注、子会话精简版，§6.3 情境提醒）
 * - 零 I/O、零第三方依赖：Hook、回放工具与单测共用，保证线上送达与验收回放走同一套规则
 * - token 估算按 §6.1 的校准公式（中文字符与全角标点 1 token、其他字符 0.16 token，另加注入包装），不依赖分词器
 */

import {
  COMMAND_WRITING_ERROR_CATEGORIES,
  compareMemoryDeliveryPriority,
  DELIVERY_HOST_ID,
  INJECTION_WRAPPER_TOKENS,
  SESSION_START_CONDITION_CHARS,
  SESSION_START_MAX_LINES,
  SESSION_START_TITLE_CHARS,
  SESSION_START_TOKEN_TARGET,
  SUBSESSION_CONDITION_CHARS,
  SUBSESSION_MAX_COMMAND_LESSONS,
  SUBSESSION_MAX_LINES,
  SUBSESSION_TITLE_CHARS,
  SUBSESSION_TOKEN_TARGET
} from './evolution-contract.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';

/**
 * Shell 类经验的分类名（如 powershell_quoting、bash_heredoc）：产品迁移据此为旧经验标注宿主，补注据此识别命令写法经验
 */
export const HOST_SHELL_CATEGORY_RE = /(?:^|_)(?:powershell|pwsh|shell|cmd|bash)(?:_|$)/i;
const MIN_RELEVANCE_SCORE = 2;
const DEFAULT_REMINDER_MAX_CHARS = 1200;

export const SESSION_START_HEADER = '【天工记忆索引】本会话可用的记忆（项目与全局）。按编号 memory_get 取所需全文，已给正文不重复取。当前明确要求优先，核对范围、例外和原件；冲突不明先列差异，不自行覆盖。查无项目约定不要猜测或反查其他项目、历史及插件内部：';
export const SUBAGENT_HEADER = '【天工记忆·与本任务相关】按任务和范围取用，已给正文不重复取。冲突时报告差异，不自行覆盖：';
export const DISPATCH_BRIEF_MARKER = '【天工记忆·派工补注】';
export const DISPATCH_BRIEF_HEADER = `${DISPATCH_BRIEF_MARKER}与本任务相关的记忆。你不能调用 memory_* 工具：需要全文时用 read_file 读取所附文件；要记下的新经验写进回报，由主会话代记。`;

// =============================================================================
// token 估算与文本工具
// =============================================================================

function isFullTokenCodePoint(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2ffff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp === 0x2014 || cp === 0x2026 ||
    cp === 0x2018 || cp === 0x2019 || cp === 0x201c || cp === 0x201d
  );
}

/**
 * 按 §6.1 公式估算一段注入文本的 token：中文字符与全角标点（含破折号、省略号、中文引号）按 1，其他字符按 0.16，另加注入包装
 */
export function estimateInjectionTokens(text, { wrapper = INJECTION_WRAPPER_TOKENS } = {}) {
  let full = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (isFullTokenCodePoint(ch.codePointAt(0))) full += 1;
    else other += 1;
  }
  return Math.ceil(full + other * 0.16 + Number(wrapper || 0));
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 与 memory_get 一样检查完整字段。JWT 等凭据可能要读到末尾才能确认，不能在识别前裁切。
 */
export function redactForDelivery(text) {
  return redactCredentialText(String(text ?? ''));
}

/**
 * 按字符（码点）截断，超出时保留 maxChars 个字符并加省略号
 */
export function truncateChars(text, maxChars) {
  const line = oneLine(text);
  if (!Number.isFinite(maxChars) || line.length <= maxChars) return line;
  const chars = Array.from(line.slice(0, Math.max(0, maxChars) * 2 + 1));
  if (chars.length <= maxChars) return line;
  return `${chars.slice(0, Math.max(0, maxChars)).join('').trimEnd()}…`;
}

function lowerList(list) {
  return (Array.isArray(list) ? list : []).map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean);
}

// =============================================================================
// 送达范围：宿主过滤、排序与适用条件
// =============================================================================

/**
 * 记忆是否送达给当前宿主：hosts 为空时对所有宿主送达，非空时只送达给列出的宿主
 */
export function hostAllows(entry, host = DELIVERY_HOST_ID) {
  const hosts = lowerList(entry?.hosts);
  return hosts.length === 0 || hosts.includes(String(host || '').toLowerCase());
}

/**
 * 与生成索引时共用置顶、类型、健康排序分和实际使用时间的判断。
 */
export function compareForSessionStart(a, b) {
  return compareMemoryDeliveryPriority(a, b);
}

// 单独渲染，避免标题截断时丢掉核实提示，也不把提示回写到记忆正文。
export function memoryReviewHint(entry) {
  return entry?.health === 'outdated' ? '【待核实】' : '';
}

/**
 * 索引行的「适用条件」：howToApply > description > 正文首句。
 * redact 为 true 时（送给模型的索引行）各候选先脱敏再取首句与截断
 */
export function applicabilityOf(entry, { redact = false } = {}) {
  const clean = (v) => oneLine(redact ? redactForDelivery(v) : v);
  const how = clean(entry?.howToApply);
  if (how) return how;
  const desc = clean(entry?.description);
  if (desc) return desc;
  const body = clean(entry?.guidance || entry?.bodyFull || '');
  if (!body) return '';
  const m = /^(.{4,}?)[。！？!?；;]/u.exec(body);
  return m ? m[1] : body;
}

/**
 * 格式化一行索引：#编号 [类型] 标题 — 适用条件（可选附记忆文件路径）；标题与适用条件先脱敏再截断
 */
export function formatIndexLine(entry, { titleChars = Infinity, conditionChars = Infinity, filePath = '' } = {}) {
  const title = truncateChars(redactForDelivery(entry?.title || ''), titleChars);
  const cond = truncateChars(applicabilityOf(entry, { redact: true }), conditionChars);
  const origin = entry?.sourceType === 'external' ? '【外部只读】' : entry?.scopeLabel || '';
  const head = `#${entry?.id} [${entry?.memoryType || 'lesson'}] ${memoryReviewHint(entry)}${title}${origin}`;
  const line = cond ? `${head} — ${cond}` : head;
  return filePath ? `${line}（文件：${redactForDelivery(String(filePath).replace(/\\/g, '/'))}）` : line;
}

/**
 * 开局补注（§6.1，主会话）：全量在 30 条与估算 1800 token 以内时整份注入且不截断；否则单行按 20 / 40 字截断，
 * 最多 30 条且估算不超过 1800 token，未列出的条数写在末行。返回 null 表示没有可注入的记忆
 */
export function renderSessionStartIndex(entries, {
  taskText = '',
  header = SESSION_START_HEADER,
  maxLines = SESSION_START_MAX_LINES,
  tokenTarget = SESSION_START_TOKEN_TARGET,
  titleChars = SESSION_START_TITLE_CHARS,
  conditionChars = SESSION_START_CONDITION_CHARS
} = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  const ranked = rankTaskEntries(list, taskText);
  const sorted = ranked.sort((a, b) => Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned)) ||
    compareTaskMatch(a, b) || compareForSessionStart(a.entry, b.entry)).map(s => s.entry);
  if (sorted.length === 0) return null;

  if (sorted.length <= maxLines) {
    const fullText = [header, ...sorted.map((e) => formatIndexLine(e))].join('\n');
    const fullTokens = estimateInjectionTokens(fullText);
    if (fullTokens <= tokenTarget) {
      return { text: fullText, ids: sorted.map((e) => e.id), listed: sorted.length, omitted: 0, tokens: fullTokens, mode: 'full' };
    }
  }

  const lines = [];
  const ids = [];
  const footerFor = (omitted) => (omitted > 0 ? `（另有 ${omitted} 条未列出，可用 memory_search 检索）` : '');
  for (const entry of sorted) {
    if (lines.length >= maxLines) break;
    const line = formatIndexLine(entry, { titleChars, conditionChars });
    const omittedAfter = sorted.length - (lines.length + 1);
    const candidate = [header, ...lines, line, footerFor(omittedAfter)].filter(Boolean).join('\n');
    if (estimateInjectionTokens(candidate) > tokenTarget) break;
    lines.push(line);
    ids.push(entry.id);
  }
  if (lines.length === 0) return null;
  const omitted = sorted.length - lines.length;
  const text = [header, ...lines, footerFor(omitted)].filter(Boolean).join('\n');
  return { text, ids, listed: lines.length, omitted, tokens: estimateInjectionTokens(text), mode: 'compact' };
}

// =============================================================================
// 子会话精简版：相关性与宿主命令写法经验
// =============================================================================

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'are', 'not', 'all', 'you', 'your', 'use', 'via',
  'src', 'test', 'tests', 'file', 'files', 'json', 'md', 'mjs', 'js', 'ts', 'tsx', 'vue', 'css', 'html', 'txt', 'log',
  'http', 'https', 'www', 'com', 'tmp', 'temp', 'users', 'appdata', 'local', 'true', 'false', 'null'
]);
const CJK_STOP_BIGRAMS = new Set([
  '我们', '你们', '这个', '那个', '一个', '需要', '进行', '然后', '如果', '可以', '使用', '以及', '已经', '没有', '不要', '时候',
  '文件', '代码', '任务', '实现', '完成', '工作', '问题', '目前', '当前', '所有', '相关', '内容', '情况', '要求', '注意', '这里',
  '其中', '之后', '之前', '以下', '如下', '直接', '必须', '是否', '什么', '怎么', '为了', '因为', '所以', '但是', '并且', '或者'
]);

/**
 * 从任务文本或记忆文本里抽取用于相关性比对的词项：ASCII 词（2 字以上）与中文二字组
 */
export function extractRelevanceTerms(text) {
  const terms = new Set();
  const src = String(text ?? '').toLowerCase();
  for (const m of src.matchAll(/[a-z][a-z0-9_+#-]{1,40}/g)) {
    const word = m[0].replace(/[-_+#]+$/, '');
    if (word.length >= 2 && !ASCII_STOPWORDS.has(word)) terms.add(word);
  }
  for (const run of src.match(/[㐀-䶿一-鿿]+/g) || []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const gram = chars[i] + chars[i + 1];
      if (!CJK_STOP_BIGRAMS.has(gram)) terms.add(gram);
    }
  }
  return terms;
}

/**
 * 任务文本与一条记忆的关键词重叠得分：标题、适用条件、关键词与命令触发器的词项命中各 1 分，关键词或命令原文整段出现在任务文本里各加 2 分
 */
export function scoreTaskRelevance(entry, taskText, taskTerms = null) {
  const text = String(taskText ?? '').toLowerCase();
  if (!text.trim()) return 0;
  const terms = taskTerms || extractRelevanceTerms(text);
  const memoryTerms = extractRelevanceTerms([
    entry?.title,
    applicabilityOf(entry),
    ...(Array.isArray(entry?.keywords) ? entry.keywords : []),
    ...(Array.isArray(entry?.commands) ? entry.commands : [])
  ].join(' '));
  let score = 0;
  for (const t of memoryTerms) {
    if (terms.has(t)) score += 1;
  }
  for (const phrase of [...lowerList(entry?.keywords), ...lowerList(entry?.commands)]) {
    if (Array.from(phrase).length >= 3 && text.includes(phrase)) score += 2;
  }
  return score;
}

/**
 * 是否为当前宿主的命令写法类经验：lesson、显式标注当前宿主，且带命令触发器、命令写法类报错类别或 Shell 类分类
 */
export function isHostCommandLesson(entry, host = DELIVERY_HOST_ID) {
  if (String(entry?.memoryType || '') !== 'lesson') return false;
  if (!lowerList(entry?.hosts).includes(String(host || '').toLowerCase())) return false;
  if (Array.isArray(entry?.commands) && entry.commands.length > 0) return true;
  if (lowerList(entry?.errorCategories).some((c) => COMMAND_WRITING_ERROR_CATEGORIES.includes(c))) return true;
  return HOST_SHELL_CATEGORY_RE.test(String(entry?.category || ''));
}

/**
 * 子代理类型能否执行命令（浏览器与图片生成子代理没有命令工具）
 */
export function subagentCanRunCommands(typeName) {
  const t = String(typeName || '').trim().toLowerCase();
  return !(t === 'browser' || t === 'image-generator' || t === 'image_generator');
}

/**
 * 选出子会话精简版的条目（§6.1）：任务要执行命令时先保留最多 3 条宿主命令写法经验，其余名额给与任务文本相关的记忆
 * （同分时 lesson 与 feedback 优先）；合计不超过 8 条
 */
function rankTaskEntries(entries, taskText) {
  const text = String(taskText || '').slice(0, 4000);
  const terms = extractRelevanceTerms(text);
  // 题面中的相对路径只影响排序，不证明实际编辑，更不能据此记为遵守。
  const editing = /(?:编辑|修改|写入|重构|变更|\b(?:edit|modify|write|refactor)\b)/i.test(text) &&
    !/(?:只读|仅解释|不要(?:编辑|修改)|禁止(?:编辑|修改)|read.only)/i.test(text);
  const paths = editing ? (text.match(/[a-z0-9_@.-]+(?:[\\/][a-z0-9_@.-]+)+/ig) || []).slice(0, 16) : [];
  const counts = new Map();
  const keyOf = entry => oneLine(entry.title).toLowerCase();
  for (const entry of entries) counts.set(keyOf(entry), (counts.get(keyOf(entry)) || 0) + 1);
  return entries.map(entry => {
    const pathHit = paths.length && entry.pathGlobs?.some(glob => paths.some(path => matchGlob(glob, path)));
    const scopeLabel = counts.get(keyOf(entry)) > 1
      ? ({ project_private: '【项目私有】', project_shared: '【项目共享】', global: '【全局】', stack: '【技术栈】' })[entry.scope] : '';
    return { entry: scopeLabel ? { ...entry, scopeLabel } : entry, score: scoreTaskRelevance(entry, text, terms) + (pathHit ? 8 : 0) };
  });
}

function localPriority(entry) {
  if (entry.sourceType === 'external' || entry.health === 'outdated') return 0;
  return ['project_private', 'project_shared'].includes(entry.scope) ? 2 : 1;
}

function compareTaskMatch(a, b) {
  const score = s => s.score >= MIN_RELEVANCE_SCORE ? s.score : 0;
  return score(b) - score(a) || (score(a) ? localPriority(b.entry) - localPriority(a.entry) : 0);
}

export function selectSubSessionEntries(entries, {
  taskText = '',
  canRunCommands = true,
  host = DELIVERY_HOST_ID,
  maxLines = SUBSESSION_MAX_LINES,
  maxCommandLessons = SUBSESSION_MAX_COMMAND_LESSONS
} = {}) {
  const pool = (Array.isArray(entries) ? entries : []).filter((e) => e && hostAllows(e, host));
  const scored = rankTaskEntries(pool, taskText);
  const readOnly = /(?:只读|仅解释|不运行命令|read.only)/i.test(taskText) &&
    !/(?:执行|运行|\brun\b)\s*(?:node|python|pwsh|git|npm|rg)\b/i.test(taskText);

  const picked = new Map();
  if (canRunCommands && !readOnly) {
    const commandLessons = scored
      .filter((s) => isHostCommandLesson(s.entry, host))
      .sort((a, b) => (b.score - a.score) || compareForSessionStart(a.entry, b.entry))
      .slice(0, Math.max(0, maxCommandLessons));
    for (const s of commandLessons) picked.set(s.entry.id, { ...s, reason: 'host_command' });
  }
  const typeRank = (e) => (e.memoryType === 'lesson' || e.memoryType === 'feedback' ? 0 : 1);
  const relevant = scored
    .filter((s) => s.score >= MIN_RELEVANCE_SCORE && !picked.has(s.entry.id))
    .sort((a, b) => compareTaskMatch(a, b) || (typeRank(a.entry) - typeRank(b.entry)) || compareForSessionStart(a.entry, b.entry));
  for (const s of relevant) {
    if (picked.size >= maxLines) break;
    picked.set(s.entry.id, { ...s, reason: 'relevant' });
  }
  // 先装入命中任务的约定，避免无关的通用经验耗尽派工字数。
  return Array.from(picked.values()).sort(compareTaskMatch).slice(0, maxLines);
}

/**
 * 渲染子会话精简版（invoke_subagent 子代理首轮补注或蜂群派工补注）：单行标题 24 字、适用条件 60 字，估算不超过 700 token；
 * 派工补注每条附记忆文件路径（worker 不能调用 MCP）
 */
export function renderSubSessionIndex(selected, {
  forWorker = false,
  header = forWorker ? DISPATCH_BRIEF_HEADER : SUBAGENT_HEADER,
  filePathOf = (entry) => entry?.filePath || entry?.sourceRef || '',
  tokenTarget = SUBSESSION_TOKEN_TARGET,
  titleChars = SUBSESSION_TITLE_CHARS,
  conditionChars = SUBSESSION_CONDITION_CHARS
} = {}) {
  const list = (Array.isArray(selected) ? selected : []).map((s) => s?.entry || s).filter(Boolean);
  if (list.length === 0) return null;
  const lines = [];
  const ids = [];
  for (const entry of list) {
    const line = `- ${formatIndexLine(entry, { titleChars, conditionChars, filePath: forWorker ? filePathOf(entry) : '' })}`;
    const candidate = [header, ...lines, line].join('\n');
    if (estimateInjectionTokens(candidate) > tokenTarget) break;
    lines.push(line);
    ids.push(entry.id);
  }
  if (lines.length === 0) return null;
  const text = [header, ...lines].join('\n');
  return { text, ids, listed: lines.length, tokens: estimateInjectionTokens(text) };
}

// =============================================================================
// 情境提醒
// =============================================================================

const TRIGGER_LABELS = Object.freeze({
  error_category: '命中报错类别',
  fingerprint: '命中报错指纹',
  command: '命中命令',
  path: '命中路径',
  keyword: '命中关键词',
  behavior: '命中行为条件'
});

/**
 * 情境提醒全文（§6.3）：标题行 + 正文 + 为什么 + 适用条件，按 maxChars 截断正文。
 * 送给模型前各段先脱敏再截断（与 memory_get 同一套规则，兜住旧索引原文与手工写进记忆文件的凭据）
 */
export function renderReminderBlock(entry, full = {}, { trigger = null, maxChars = DEFAULT_REMINDER_MAX_CHARS } = {}) {
  const triggerText = trigger?.kind
    ? `，${TRIGGER_LABELS[trigger.kind] || '命中'}${trigger.kind !== 'fingerprint' && trigger.value ? ` ${truncateChars(redactForDelivery(trigger.value), 60)}` : ''}`
    : '';
  const head = `#${entry?.id} [${entry?.memoryType || 'lesson'}] ${memoryReviewHint(entry)}${oneLine(redactForDelivery(entry?.title))}（${entry?.scope === 'project_private' || entry?.scope === 'project_shared' ? '项目' : '全局'}记忆${triggerText}）`;
  const budget = Math.max(120, Number(maxChars) || DEFAULT_REMINDER_MAX_CHARS);
  const body = redactForDelivery(full.body ?? entry?.bodyFull ?? entry?.guidance ?? '').trim();
  const why = oneLine(redactForDelivery(full.why ?? ''));
  const how = oneLine(redactForDelivery(full.howToApply ?? entry?.howToApply ?? ''));
  // 每个码点至多两个 UTF-16 单元，脱敏后只需展开足够判断是否截断的前缀。
  let clippedBody = body;
  if (body.length > budget) {
    const chars = Array.from(body.slice(0, budget * 2 + 1));
    if (chars.length > budget) clippedBody = `${chars.slice(0, budget).join('').trimEnd()}…`;
  }
  const lines = [head];
  if (clippedBody) lines.push(clippedBody);
  if (why) lines.push(`为什么：${truncateChars(why, 300)}`);
  if (how) lines.push(`适用条件：${truncateChars(how, 300)}`);
  return lines.join('\n');
}

export const REMINDER_HEADER = '【天工记忆提醒】只采用与当前目标和操作相符的条件。不要把同条中的其他任务追加到本次交付；遵守用户指定的输出格式。冲突或过时时先核对来源和适用范围：';

export function buildCommandDenyReason(blocks) {
  return [
    '【天工记忆提醒·执行前】本条命令命中以下记忆，已暂缓执行：',
    ...blocks,
    '请按记忆里的正确写法改写后重新调用；确认无需改写时原样重发即可放行（同一会话同一条记忆只提醒一次）。'
  ].join('\n');
}

export function buildBehaviorDenyReason(blocks) {
  return [
    '【天工记忆提醒·先回答再动手】用户最后一条消息是提问，你还没有回答就要编辑文件或执行改动类命令。相关记忆：',
    ...blocks,
    '请先用文字回答用户的问题，需要动手时在回答之后再调用工具（同一会话只提醒一次）。'
  ].join('\n');
}

// =============================================================================
// 命令模式与行为条件判定
// =============================================================================

function tokenizeCommand(command) {
  return String(command ?? '')
    .replace(/[;&|()<>{}]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^["'`]+|["'`]+$/g, '').toLowerCase())
    .filter(Boolean);
}

// 自动学到的参数约束只对实际命令生效。逐个参数向前读，不跨语句、示例字符串或注释借用特征。
function matchQuotedArgument(pattern, input) {
  const text = String(input ?? '');
  const position = pattern.length - 1;
  if (!position) return false;
  const executable = pattern[0].replace(/\.exe$/, '');
  let at = 0;
  let matches = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[;|&(){}\r\n]/.test(ch)) {
      at = 0;
      matches = true;
      i++;
      continue;
    }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '#') {
      const end = text.indexOf('\n', i);
      if (end < 0) return false;
      i = end;
      continue;
    }
    const start = i;
    let quote = '';
    let escaped = false;
    while (i < text.length) {
      const c = text[i];
      if (!quote && /[\s;|&(){}]/.test(c)) break;
      if ((c === '\\' || c === '`') && (text[i + 1] === '"' || text[i + 1] === "'")) {
        if (c === '\\' && quote) escaped = true;
        i += 2;
        continue;
      }
      if (c === '"' || c === "'") {
        if (!quote) quote = c;
        else if (quote === c) quote = '';
      }
      i++;
    }
    if (!matches) continue;
    const quoted = ch === '"' || ch === "'";
    if (at === position) {
      // 失败日志可能截断了末尾引号，已经出现的转义仍然是可核实证据。
      if (quoted && (pattern[at] === ':escaped_quote' ? escaped : !quote && text[i - 1] === ch)) return true;
      matches = false;
      continue;
    }
    let word = text.slice(start, i).toLowerCase();
    if (quoted && !quote) word = word.slice(1, -1);
    if (!at) word = word.split(/[\\/]/).at(-1).replace(/\.exe$/, '');
    const p = at === 0 ? executable : pattern[at];
    at++;
    matches = p === '*' || (p.endsWith('*') ? word.startsWith(p.slice(0, -1)) : word === p);
  }
  return false;
}

export function isBroadCommandPattern(pattern) {
  // 匹配器在任意相邻 token 上查找。单独的程序名或只有通配参数的模式会命中正常调用。
  const tokens = tokenizeCommand(pattern);
  // 保留既有的单独选项精确匹配（例如 -P），不把带通配符的选项当成精确条件。
  if (tokens.length === 1 && /^--?[a-z][\w-]*$/i.test(tokens[0])) return false;
  return tokens.length < 2 || tokens[0].endsWith('*') ||
    !tokens.slice(1).some(token => !/^[-*]+$/.test(token));
}

/**
 * 命令模式匹配：按空白切词后要求模式词序连续出现在命令里（大小写不敏感）；模式词为 * 时匹配任意一个词，
 * 以 * 结尾时按前缀匹配。末词 :quoted 匹配完整引号参数，:escaped_quote 还要求反斜杠转义引号。
 */
export function matchCommandPattern(pattern, command) {
  const patTokens = tokenizeCommand(pattern);
  if (patTokens.length === 0) return false;
  if ([':quoted', ':escaped_quote'].includes(patTokens.at(-1))) return matchQuotedArgument(patTokens, command);
  const cmdTokens = tokenizeCommand(command);
  if (cmdTokens.length < patTokens.length) return false;
  const tokenMatches = (p, c) => {
    if (p === '*') return true;
    if (p.length > 1 && p.endsWith('*')) return c.startsWith(p.slice(0, -1));
    return p === c;
  };
  for (let i = 0; i + patTokens.length <= cmdTokens.length; i += 1) {
    let ok = true;
    for (let j = 0; j < patTokens.length; j += 1) {
      if (!tokenMatches(patTokens[j], cmdTokens[i + j])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const QUESTION_END_RE = /(?:[?？]|[吗呢么](?:[。.!！~～]*)?)\s*$/u;
const ACTION_REQUEST_RE = /(?:帮我|帮忙|麻烦|请你?|给我|能不能|可不可以|可以|能否|要不要)[^？?]{0,24}?(?:改|修|加|删|换|写|实现|做|跑|执行|提交|重构|优化|处理|调整|弄|搞|生成|创建|更新|安装|部署|发布|合并|迁移|整理|补)/u;
// 以「好吗、可以吗、吧、嘛」等结尾的是请求或催促（改一下好吗？就按这个方案做吧？你直接改嘛），不是提问；
// 「是吧、对吧、了吧」是求证式提问，仍按提问处理
const REQUEST_ENDING_RE = /(?:好吗|好不好|好么|可以吗|可以么|可不可以|(?<![是对了的没])吧|嘛)[？?。.!！~～\s]*$/u;

/**
 * 用户消息是否为提问（行为条件 answer_before_act）：以问号或疑问语气词结尾，且不是「帮我改一下吗」「改一下好吗？」这类请求
 */
export function isQuestionMessage(text) {
  const clean = String(text ?? '')
    .replace(/<[A-Z_]+>[\s\S]*?<\/[A-Z_]+>/g, ' ')
    .replace(/#[a-z0-9-]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  if (REQUEST_ENDING_RE.test(clean)) return false;
  if (!QUESTION_END_RE.test(clean)) return false;
  return !ACTION_REQUEST_RE.test(clean);
}

/**
 * 同步剔除行尾注释，返回原文和把引号内容替换成等长占位的副本，便于按同一位置切分两者。
 */
function maskQuotedSpans(command, hashComments) {
  let out = '';
  let text = '';
  let start = 0;
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    // 注释内的引号不参与配对，不能吞掉下一行。参数中间的 #（如 HEAD:a#b）是正文。
    if (hashComments && !quote && ch === '#' && (i === 0 || /[\s;|&]/.test(command[i - 1]))) {
      text += command.slice(start, i);
      while (i < command.length && command[i] !== '\r' && command[i] !== '\n') i += 1;
      start = i;
      i -= 1;
      continue;
    }
    // PowerShell here-string（@' … '@、@" … "@）：整段是字符串，里面的引号不参与配对
    if (!quote && ch === '@' && (command[i + 1] === "'" || command[i + 1] === '"') && /^\r?\n/.test(command.slice(i + 2, i + 4))) {
      const q = command[i + 1];
      const closeRe = new RegExp(`\\n${q}@`, 'g');
      closeRe.lastIndex = i + 2;
      const close = closeRe.exec(command);
      const end = close ? close.index + close[0].length : command.length;
      out += `@${q}${'_'.repeat(Math.max(0, end - i - (close ? 5 : 2)))}${close ? `\n${q}@` : ''}`;
      i = end - 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = '';
        out += ch;
      } else if ((ch === '\\' || ch === '`') && quote === '"' && i + 1 < command.length) {
        out += '__';
        i += 1;
      } else {
        out += '_';
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    out += ch;
  }
  return { text: text + command.slice(start), masked: out };
}

/**
 * 按空白切词，引号包住的整段算一个词（去掉引号）
 */
function tokenizeShellWords(text, preserveQuotes = false) {
  const tokens = [];
  let cur = '';
  let quote = '';
  let started = false;
  for (const ch of String(text ?? '')) {
    if (quote) {
      if (ch === quote) {
        if (preserveQuotes) cur += ch;
        quote = '';
      }
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (preserveQuotes) cur += ch;
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur || started) tokens.push(cur);
      cur = '';
      started = false;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (cur || started) tokens.push(cur);
  return tokens;
}

const COMMAND_PREFIX_WORDS = new Set(['sudo', '&', '.', 'call', 'time', 'nohup', 'env', 'exec', 'command', 'builtin', 'start', 'invoke-expression', 'iex']);
// 表达式求值前缀：后面跟的是一段带引号的脚本时取出来再判断（iex "Remove-Item a"）
const EVAL_PREFIX_WORDS = new Set(['invoke-expression', 'iex']);
const FILE_MUTATING_WORDS = new Set([
  'rm', 'del', 'erase', 'rmdir', 'rd', 'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy', 'mkdir', 'md', 'touch', 'ren', 'rename',
  'ln', 'chmod', 'chown', 'truncate', 'unlink', 'shred', 'ni', 'ri', 'rni', 'mi', 'cpi', 'sc', 'ac', 'clc',
  'remove-item', 'move-item', 'copy-item', 'new-item', 'set-item', 'rename-item', 'clear-item', 'set-itemproperty',
  'new-itemproperty', 'remove-itemproperty', 'rename-itemproperty', 'clear-content', 'set-content', 'add-content', 'out-file',
  'export-csv', 'export-clixml', 'expand-archive', 'compress-archive', 'start-bitstransfer',
  // 装依赖（PowerShell 模块与脚本、Python 虚拟环境）
  'install-module', 'uninstall-module', 'update-module', 'save-module', 'install-package', 'uninstall-package',
  'install-script', 'uninstall-script', 'update-script', 'save-script', 'install-psresource', 'uninstall-psresource',
  'update-psresource', 'save-psresource', 'virtualenv'
]);
const PACKAGE_MUTATING = Object.freeze({
  npm: ['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'publish', 'version', 'link', 'unlink', 'ci', 'dedupe', 'prune', 'install-test', 'it', 'install-ci-test', 'cit'],
  pnpm: ['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'publish', 'link', 'unlink', 'prune', 'import'],
  yarn: ['', 'install', 'add', 'remove', 'upgrade', 'up', 'publish', 'version', 'link', 'unlink'],
  bun: ['install', 'i', 'add', 'remove', 'rm', 'update', 'upgrade', 'publish', 'link', 'unlink'],
  pip: ['install', 'uninstall'],
  pip3: ['install', 'uninstall'],
  pipx: ['install', 'uninstall', 'upgrade', 'upgrade-all', 'reinstall', 'reinstall-all', 'inject', 'uninject', 'ensurepath'],
  uv: ['add', 'remove', 'sync', 'lock', 'venv', 'init'],
  poetry: ['add', 'remove', 'install', 'update', 'lock'],
  pipenv: ['install', 'uninstall', 'update', 'lock'],
  conda: ['install', 'remove', 'uninstall', 'update', 'upgrade', 'create'],
  mamba: ['install', 'remove', 'uninstall', 'update', 'upgrade', 'create'],
  micromamba: ['install', 'remove', 'uninstall', 'update', 'upgrade', 'create'],
  dotnet: ['add', 'new', 'publish', 'remove', 'restore'],
  cargo: ['add', 'install', 'publish', 'remove', 'update'],
  go: ['get', 'install'],
  gem: ['install', 'uninstall', 'update'],
  bundle: ['install', 'update', 'add', 'remove'],
  composer: ['install', 'require', 'remove', 'update', 'create-project'],
  corepack: ['enable', 'disable', 'install', 'prepare', 'use', 'up'],
  winget: ['install', 'uninstall', 'upgrade'],
  choco: ['install', 'uninstall', 'upgrade'],
  scoop: ['install', 'uninstall', 'update'],
  brew: ['install', 'uninstall', 'upgrade', 'reinstall', 'tap', 'untap'],
  apt: ['install', 'remove', 'purge', 'upgrade', 'autoremove', 'dist-upgrade', 'full-upgrade', 'reinstall'],
  'apt-get': ['install', 'remove', 'purge', 'upgrade', 'autoremove', 'dist-upgrade', 'reinstall'],
  dnf: ['install', 'remove', 'erase', 'update', 'upgrade', 'reinstall', 'downgrade', 'autoremove'],
  yum: ['install', 'remove', 'erase', 'update', 'upgrade', 'reinstall', 'downgrade', 'autoremove'],
  snap: ['install', 'remove', 'refresh']
});
// 子命令下还要再看一级的包管理器写法（dotnet tool install、uv pip install 等）
const PACKAGE_NESTED_MUTATING = Object.freeze({
  dotnet: { tool: ['install', 'uninstall', 'update', 'restore'], workload: ['install', 'uninstall', 'update', 'restore', 'repair'] },
  uv: { pip: ['install', 'uninstall', 'sync'], tool: ['install', 'uninstall', 'upgrade'], python: ['install', 'uninstall'] },
  yarn: { global: ['add', 'remove', 'upgrade'] }
});
// 包管理器在子命令之前可以带的取值参数（pnpm -C <目录> install、npm --prefix <目录> install 等；按小写比较）
const PACKAGE_VALUE_OPTIONS = Object.freeze({
  npm: ['--prefix', '-w', '--workspace', '--registry', '--cache', '--userconfig', '--globalconfig', '--loglevel', '--location'],
  pnpm: ['-c', '--dir', '--filter', '-f', '--reporter', '--loglevel', '--store-dir', '--workspace-concurrency'],
  yarn: ['--cwd', '--registry', '--cache-folder', '--modules-folder', '--network-timeout'],
  bun: ['--cwd', '--config'],
  pip: ['--proxy', '--python', '--cache-dir', '--log', '--timeout', '--retries', '--cert', '--client-cert', '--exists-action'],
  pip3: ['--proxy', '--python', '--cache-dir', '--log', '--timeout', '--retries', '--cert', '--client-cert', '--exists-action'],
  poetry: ['-c', '--directory', '-p', '--project'],
  uv: ['--directory', '--project', '--cache-dir', '--config-file'],
  conda: ['-n', '--name', '-p', '--prefix'],
  go: ['-c']
});
const PYTHON_WORDS_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pythonw|py)$/;
// python -m 后面这些模块会创建虚拟环境或安装 pip，本身就是改动
const PYTHON_MUTATING_MODULES = new Set(['venv', 'virtualenv', 'ensurepip']);
const GIT_MUTATING_SUBCOMMANDS = new Set([
  'commit', 'push', 'add', 'reset', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'rm', 'mv', 'restore', 'clean', 'apply',
  'am', 'revert', 'pull', 'init', 'clone', 'gc', 'prune', 'notes',
  // 写对象库、引用与索引的底层命令
  'update-index', 'update-ref', 'read-tree', 'checkout-index', 'filter-branch', 'filter-repo', 'repack', 'pack-refs', 'fast-import',
  'commit-tree', 'mktree', 'mktag'
]);
// git 子命令下再看一级的写法（只读形式不算；'' 表示不带下一级时也写）
const GIT_NESTED_MUTATING = Object.freeze({
  'sparse-checkout': ['set', 'add', 'init', 'reapply', 'disable'],
  bisect: ['start', 'good', 'bad', 'new', 'old', 'skip', 'reset', 'run', 'replay'],
  lfs: ['install', 'uninstall', 'track', 'untrack', 'pull', 'fetch', 'checkout', 'push', 'migrate', 'prune', 'update'],
  maintenance: ['run', 'start', 'stop', 'register', 'unregister'],
  reflog: ['expire', 'delete'],
  bundle: ['create'],
  rerere: ['', 'clear', 'forget', 'gc']
});
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
// 只列接受「选项 空格 取值」的形式。--pretty 等可选值必须用等号，后面仍可能是真实输出选项。
const GIT_REVISION_COMMANDS = new Set(['log', 'show', 'whatchanged', 'rev-list', 'format-patch']);
const GIT_REVISION_VALUES = new Set([
  '--grep', '--grep-reflog', '--author', '--committer', '--since', '--after', '--until', '--before',
  '--since-as-filter', '--encoding', '--decorate-refs', '--decorate-refs-exclude', '--exclude', '--glob'
]);
const GIT_DIFF_COMMANDS = new Set(['diff', 'diff-tree', 'diff-index', 'diff-files']);
const GIT_DIFF_VALUES = new Set(['-G', '-S', '-O', '-I', '--ignore-matching-lines']);
// git 把结果写进文件的输出参数：diff 家族（diff、log、show、format-patch 等）的 --output，archive 与 format-patch 的 -o
const GIT_OUTPUT_FLAG_RE = /^--output(?:=|$)/;
const GIT_OUTPUT_DIR_FLAG_RE = /^(?:-o|--output-directory(?:=.*)?)$/;
const OUTPUT_FILE_FLAGS = new Set([
  '-outfile', '--outfile', '--out-file', '--output-file', '--out', '--outdir', '--out-dir', '-outputpath',
  '-redirectstandardoutput', '-redirectstandarderror'
]);

function commandWordOf(token) {
  const base = String(token || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, '');
}

/**
 * 包管理器名归一：pip3.11、pip3 这类带版本号的 pip 都按 pip 判断
 */
function packageManagerOf(word) {
  return /^pip\d+(?:\.\d+)*$/.test(word) ? 'pip' : word;
}

/**
 * 只取表里自有的数组取值（命令里的 constructor、__proto__ 之类不会查到原型链上）
 */
function ownList(table, key) {
  return table && Object.prototype.hasOwnProperty.call(table, key) && Array.isArray(table[key]) ? table[key] : null;
}

const NULL_DEVICE_RE = /^(?:nul|\$null|\/dev\/null)$/i;

/**
 * 包管理器命令是否装、删、升级依赖或改锁文件：跳过子命令前的全局参数（带值的参数连同取值一起跳过），
 * 子命令命中改动类，或「子命令 + 下一级」命中（dotnet tool install、uv pip install 等）
 */
function isPackageCommandMutating(manager, args) {
  const list = ownList(PACKAGE_MUTATING, manager);
  if (!list) return false;
  const lower = args.map((a) => a.toLowerCase());
  const valueOpts = ownList(PACKAGE_VALUE_OPTIONS, manager) || [];
  let k = 0;
  while (k < lower.length && lower[k].startsWith('-')) k += valueOpts.includes(lower[k]) ? 2 : 1;
  const sub = k < lower.length ? lower[k] : '';
  if (list.includes(sub)) return true;
  const nestedTable = Object.prototype.hasOwnProperty.call(PACKAGE_NESTED_MUTATING, manager) ? PACKAGE_NESTED_MUTATING[manager] : null;
  const nested = ownList(nestedTable, sub);
  if (!nested) return false;
  let n = k + 1;
  while (n < lower.length && lower[n].startsWith('-')) n += 1;
  return nested.includes(n < lower.length ? lower[n] : '');
}

/**
 * python / py 以 -m 运行的模块：返回 { module, rest }；-c 内联脚本、脚本文件或没有 -m 时返回 null
 */
function pythonModuleInvocationOf(args) {
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (a === '-m') return { module: String(args[k + 1] || '').toLowerCase(), rest: args.slice(k + 2) };
    if (/^-m[A-Za-z_]/.test(a)) return { module: a.slice(2).toLowerCase(), rest: args.slice(k + 1) };
    if (a === '-c' || !a.startsWith('-')) return null;
    // 带值的解释器选项（-X utf8、-W ignore）；py 启动器的版本选项（-3、-3.11、-V:3.11）不带值
    if (a === '-X' || a === '-W') k += 1;
  }
  return null;
}

const PYTHON_PACKAGE_MODULES = new Set(['pip', 'pipx', 'uv', 'poetry', 'pipenv']);

// powershell.exe（5.1）带值的启动参数（允许前缀缩写）；没有 -Command / -File / -EncodedCommand 时，其后第一个非参数词起的全部内容按命令执行
const POWERSHELL_VALUE_PARAMS = ['executionpolicy', 'windowstyle', 'inputformat', 'outputformat', 'version', 'psconsolefile', 'configurationname', 'workingdirectory', 'settingsfile', 'customshellhost'];

/**
 * 包了一层的 Shell 里的脚本文本（取不出时返回空串）：
 * powershell / pwsh -Command（含 -c 与 -com… 缩写）与 -EncodedCommand，bash / sh / zsh -c（含 -lc、-ec 等组合），cmd /c、/k；
 * powershell.exe 不带 -Command 直接跟命令（其默认参数是 -Command；pwsh 默认是 -File，脚本文件判断不了）
 * （iex / Invoke-Expression 按命令前缀处理，见 isSegmentMutating）
 */
function wrappedScriptOf(word, args, lowerArgs, command) {
  if (['powershell', 'pwsh', 'bash', 'sh', 'zsh', 'cmd'].includes(word)) {
    const isShFamily = word === 'bash' || word === 'sh' || word === 'zsh';
    const isPs = word === 'powershell' || word === 'pwsh';
    const flagIdx = lowerArgs.findIndex((a) => ['-c', '-command', '/c', '/k', '-lc', '-ic'].includes(a) ||
      (isPs && a.length >= 4 && '-command'.startsWith(a)) ||
      (isShFamily && /^-[a-z]*c[a-z]*$/.test(a)));
    if (flagIdx >= 0) {
      // cmd /c git log --format="%h->%s" 中引号属于内部参数，只有整段脚本被包起来时才剥掉外引号。
      const count = args.length - flagIdx - 1;
      if (word === 'cmd' && /^\s*\(/.test(args[flagIdx + 1])) {
        const script = tokenizeShellWords(command, true).slice(-count).join(' ');
        return script.startsWith('"') && script.endsWith('"') ? script.slice(1, -1) : script;
      }
      if ((word === 'cmd' || isPs) && count > 1 &&
          (commandWordOf(args[flagIdx + 1]) === 'git' || (isPs && /^\(/.test(args[flagIdx + 1])))) {
        return tokenizeShellWords(command, true).slice(-count).join(' ');
      }
      return args.slice(flagIdx + 1).join(' ');
    }
    if (isPs) {
      const encIdx = lowerArgs.findIndex((a) => a === '-e' || a === '-ec' || (a.length >= 4 && '-encodedcommand'.startsWith(a)));
      if (encIdx >= 0 && /^[A-Za-z0-9+/=]{4,}$/.test(String(args[encIdx + 1] || ''))) {
        try {
          return Buffer.from(String(args[encIdx + 1]), 'base64').toString('utf16le');
        } catch {
          return '';
        }
      }
    }
    if (word === 'powershell') {
      for (let k = 0; k < args.length; k += 1) {
        const a = lowerArgs[k];
        if (!a.startsWith('-') || a === '-') return args.slice(k).join(' ');
        const p = a.slice(1);
        if (p.length >= 2 && 'file'.startsWith(p)) return '';
        if (p.length >= 2 && POWERSHELL_VALUE_PARAMS.some((v) => v.startsWith(p))) k += 1;
      }
    }
    return '';
  }
  return '';
}

// Start-Process 的参数（PowerShell 允许无歧义的前缀缩写）
const START_PROCESS_VALUE_PARAMS = ['credential', 'redirectstandarderror', 'redirectstandardinput', 'redirectstandardoutput', 'windowstyle', 'workingdirectory', 'verb'];
const START_PROCESS_SWITCH_PARAMS = ['loaduserprofile', 'nonewwindow', 'passthru', 'usenewenvironment', 'wait'];

/**
 * Start-Process <程序> [-ArgumentList <参数>]：拼回「程序 参数」这条命令再判断（ArgumentList 的逗号数组按空格连接）；
 * 没有给程序时返回空串
 */
function startProcessCommandOf(args) {
  let filePath = '';
  let argList = '';
  let hasArgList = false;
  const positional = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (!a.startsWith('-') || a.length < 2) {
      positional.push(a);
      continue;
    }
    const p = a.slice(1).toLowerCase();
    if (p === 'args' || 'argumentlist'.startsWith(p)) {
      argList = String(args[k + 1] || '');
      hasArgList = true;
      k += 1;
    } else if (p === 'path' || p === 'pspath' || 'filepath'.startsWith(p)) {
      filePath = String(args[k + 1] || '');
      k += 1;
    } else if (START_PROCESS_VALUE_PARAMS.some((v) => v.startsWith(p)) && !START_PROCESS_SWITCH_PARAMS.some((v) => v.startsWith(p))) {
      k += 1;
    }
  }
  if (!filePath) filePath = String(positional.shift() || '');
  if (!hasArgList && positional.length > 0) argList = positional.join(' ');
  if (!filePath.trim()) return '';
  const program = /\s/.test(filePath) ? `"${filePath}"` : filePath;
  return `${program} ${argList.replace(/,/g, ' ')}`.trim();
}

/**
 * git 会写文件的输出参数：--output / --output=（diff、log、show 等）、archive 的 -o，format-patch 的 -o 与 --output-directory；
 * 指向空设备（NUL、$null、/dev/null）的不算
 */
function gitWritesOutputFile(sub, rest) {
  const valueOf = (k) => {
    const a = rest[k];
    const eq = a.indexOf('=');
    return eq >= 0 ? a.slice(eq + 1) : String(rest[k + 1] || '');
  };
  for (let k = 0; k < rest.length; k += 1) {
    const a = rest[k];
    const outputFile = GIT_OUTPUT_FLAG_RE.test(a);
    const outputDir = (sub === 'archive' || sub === 'format-patch') && GIT_OUTPUT_DIR_FLAG_RE.test(a);
    if ((outputFile || outputDir) && !NULL_DEVICE_RE.test(valueOf(k).trim())) return true;
  }
  // format-patch 不带 --stdout 时把补丁写成文件（当前目录或 -o 指定的目录）
  return sub === 'format-patch' && !rest.includes('--stdout');
}

// 新版 config 的 get/list 是查询。旧式按键名后的值判断，取值选项不占位置，-- 后允许值以 - 开头。
function isGitConfigMutating(rest) {
  let options = true;
  let query = false;
  let count = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (options && arg.startsWith('-')) {
      if (arg === '--') options = false;
      else if (/^(?:-f|--file|--blob|--type|--default|--comment|--value|--url)$/.test(arg)) i += 1;
      else if (/^(?:--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|--edit|-e)$/.test(arg)) return true;
      else if (/^(?:--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|--list|-l)$/.test(arg)) query = true;
      continue;
    }
    if (count === 0 && options && !query) {
      if (arg === 'get' || arg === 'list') return false;
      if (/^(?:set|unset|rename-section|remove-section|edit)$/.test(arg)) return true;
    }
    count += 1;
  }
  return !query && count >= 2;
}

function isGitMutating(args) {
  let i = 0;
  while (i < args.length) {
    const tok = args[i];
    if (GIT_VALUE_OPTIONS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }
  const sub = String(args[i] || '').toLowerCase();
  const rest = args.slice(i + 1);
  // 独立的 -- 结束选项，后面的路径即使形似 --output、-o 或 --stdout 也只是参数。
  const options = [];
  const revisions = GIT_REVISION_COMMANDS.has(sub);
  const diff = revisions || GIT_DIFF_COMMANDS.has(sub);
  for (let k = 0; k < rest.length && rest[k] !== '--'; k += 1) {
    const arg = rest[k];
    options.push(arg);
    // --grep --output=... 的第二项是匹配文本。其后的实际输出选项仍须单独检查。
    if ((revisions && GIT_REVISION_VALUES.has(arg)) || (diff && GIT_DIFF_VALUES.has(arg))) {
      if (rest[k + 1] !== '--') k += 1;
    }
  }
  const flags = options.filter((t) => t.startsWith('-'));
  const positional = rest.filter((t) => !t.startsWith('-'));
  if (GIT_MUTATING_SUBCOMMANDS.has(sub)) return true;
  if (gitWritesOutputFile(sub, options) || flags.some((f) => OUTPUT_FILE_FLAGS.has(f.toLowerCase().split('=')[0]))) return true;
  const nested = ownList(GIT_NESTED_MUTATING, sub);
  if (nested) return nested.includes(String(positional[0] || '').toLowerCase());
  // merge-file 不带 -p / --stdout 时把合并结果写回第一个文件
  if (sub === 'merge-file') return !flags.some((f) => f === '-p' || f === '--stdout');
  // replace：-l / --list 只列出，其余（建立、删除、编辑替换对象）都写引用
  if (sub === 'replace') {
    if (flags.some((f) => /^(?:-l|--list|--format)/.test(f))) return false;
    return positional.length > 0 || flags.some((f) => /^(?:-d|-e|-g|-f|--delete|--edit|--graft|--convert-graft-file|--force)$/.test(f));
  }
  // symbolic-ref：一个参数是读，两个参数或 -d 是写
  if (sub === 'symbolic-ref') return positional.length >= 2 || flags.some((f) => f === '-d' || f === '--delete');
  // hash-object 只有 -w 才写对象库
  if (sub === 'hash-object') return flags.includes('-w');
  if (sub === 'stash') return !['list', 'show'].includes(String(positional[0] || '').toLowerCase());
  if (sub === 'tag') {
    if (flags.some((f) => /^(?:-d|-a|-s|-f|-m|-F|-u|--delete|--annotate|--sign|--force|--message|--file)$/.test(f))) return true;
    if (flags.some((f) => /^(?:-l|--list|-n\d*|--contains|--no-contains|--points-at|--merged|--no-merged|--sort|--format)/.test(f))) return false;
    return positional.length > 0;
  }
  if (sub === 'branch') {
    if (flags.some((f) => /^(?:-d|-D|-m|-M|-c|-C|-f|-u|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream|--edit-description|--track)/.test(f))) return true;
    if (flags.some((f) => /^(?:-l|--list|-a|--all|-r|--remotes|-v|-vv|--show-current|--contains|--no-contains|--merged|--no-merged|--sort|--format|--points-at)/.test(f))) return false;
    return positional.length > 0;
  }
  if (sub === 'remote') return ['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'prune'].includes(String(positional[0] || '').toLowerCase());
  if (sub === 'submodule') return ['add', 'update', 'deinit', 'sync', 'init', 'set-url', 'set-branch'].includes(String(positional[0] || '').toLowerCase());
  if (sub === 'worktree') return ['add', 'remove', 'move', 'prune', 'repair', 'lock', 'unlock'].includes(String(positional[0] || '').toLowerCase());
  if (sub === 'config') return isGitConfigMutating(rest);
  return false;
}

// 遇到文件输出立即返回 null。合并流和空设备的重定向从命令中剔除，以免被当成 Git 参数。
function stripOutputRedirects(original, masked, git = false) {
  let text = '';
  let start = 0;
  // 引号内的空白已被占位。遇到下一个重定向或表达式结束符就停，例如 @(git diff 2>$null)。
  const redirects = git ? />>?[ \t]*(\S[^\s<>)}]*)/g : /(?<![=>-])>>?[ \t]*(\S[^\s<>)}]*)/g;
  for (const match of masked.matchAll(redirects)) {
    const end = match.index + match[0].length;
    const target = original.slice(end - match[1].length, end);
    const device = /^(["']).*\1$/.test(target) ? target.slice(1, -1) : target;
    const discard = NULL_DEVICE_RE.test(device) && !target.startsWith("'$");
    if (!/^&(?:\d+-?|-)$/.test(target) && !discard) return null;
    let pos = match.index;
    if (masked[pos - 1] === '&') pos -= 1;
    else {
      // 独立的 2>、*> 是流编号，HEAD~2> 中的 2 属于参数。
      while (pos > start && /[0-9*]/.test(masked[pos - 1])) pos -= 1;
      if (pos > start && !/\s/.test(masked[pos - 1])) pos = match.index;
    }
    text += original.slice(start, pos) + ' ';
    start = end;
  }
  return text + original.slice(start);
}

/**
 * 判断单条命令（已去掉语句分隔符）是否为改动类操作；masked 为引号内容替换成占位后的同长度文本。
 * 各类写法逐条判断，任何一条判为改动即算改动（git 只读子命令之后照样看重定向与输出参数）
 */
function isSegmentMutating(original, masked, depth) {
  // 括号分组也能紧贴命令词。只剥离引号外的开括号，保持重定向与原文的位置一致。
  const group = /^\s*\([\s(]*/.exec(masked);
  if (group) {
    let end = masked.trimEnd().length;
    for (const ch of group[0]) {
      if (ch === '(' && masked[end - 1] === ')') {
        end -= 1;
        while (end > 0 && /\s/.test(masked[end - 1])) end -= 1;
      }
    }
    original = original.slice(group[0].length, end);
    masked = masked.slice(group[0].length, end);
  }
  const command = stripOutputRedirects(original, masked);
  if (command === null) return true;
  const tokens = tokenizeShellWords(command);
  let i = 0;
  let evalPrefix = false;
  while (i < tokens.length && (COMMAND_PREFIX_WORDS.has(tokens[i].toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) {
    if (EVAL_PREFIX_WORDS.has(tokens[i].toLowerCase())) evalPrefix = true;
    i += 1;
  }
  if (i >= tokens.length) return false;
  // iex / Invoke-Expression 后面是一段脚本文本：整段取出来按命令再判断（iex "Remove-Item a"、iex 'ri . -r -fo'）
  if (evalPrefix && depth < 2) {
    const script = tokens.slice(i).filter((t) => !/^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(t)).join(' ');
    if (script && isLikelyMutatingCommandInternal(script, depth + 1)) return true;
  }
  const word = commandWordOf(tokens[i]);
  const args = tokens.slice(i + 1);
  const lowerArgs = args.map((a) => a.toLowerCase());

  // 包了一层的 Shell 与 Start-Process：取出里面的命令再判断一次
  if (depth < 2) {
    const script = wrappedScriptOf(word, args, lowerArgs, command);
    // cmd /c 内的 # 是普通参数；脚本的参数由内部命令解释，外层不再把路径当作输出选项。
    if (script) return isLikelyMutatingCommandInternal(script, depth + 1, word !== 'cmd');
    if (word === 'start-process' || word === 'saps') {
      const inner = startProcessCommandOf(args);
      if (inner && isLikelyMutatingCommandInternal(inner, depth + 1)) return true;
    }
  }
  if (FILE_MUTATING_WORDS.has(word)) return true;
  if (word === 'git') {
    // Git 参数末尾的 - 或 = 不会转义紧随其后的 >。只在确认命令后处理，避免误判脚本里的箭头。
    if (/[=-]>/.test(masked)) {
      const stripped = stripOutputRedirects(original, masked, true);
      return stripped === null || isGitMutating(tokenizeShellWords(stripped).slice(i + 1));
    }
    return isGitMutating(args);
  }
  const manager = packageManagerOf(word);
  if (ownList(PACKAGE_MUTATING, manager) && isPackageCommandMutating(manager, args)) return true;
  if (PYTHON_WORDS_RE.test(word)) {
    // python -m pip install …、py -3 -m pip uninstall …、python -m venv .venv 等
    const inv = pythonModuleInvocationOf(args);
    if (inv) {
      if (PYTHON_MUTATING_MODULES.has(inv.module)) return true;
      if (PYTHON_PACKAGE_MODULES.has(inv.module) && isPackageCommandMutating(packageManagerOf(inv.module), inv.rest)) return true;
    }
  }
  if ((word === 'sed' || word === 'perl') && lowerArgs.some((a) => /^-[a-z]*i/.test(a) || a === '--in-place' || a.startsWith('--in-place='))) return true;
  if (word === 'curl') {
    // -o / --output 后面是空设备（NUL、/dev/null）时不写文件
    const outIdx = args.findIndex((a) => /^(?:-o|-O|--output|--remote-name|--output-document)$/.test(a) || /^-[A-Za-z]*[oO]$/.test(a));
    if (outIdx >= 0 && !NULL_DEVICE_RE.test(String(args[outIdx + 1] || ''))) return true;
  }
  if (word === 'wget') {
    // wget 默认把下载内容存成文件；-O - 或 -O 空设备、--spider 只检查不落盘
    if (lowerArgs.includes('--spider')) return false;
    const outIdx = args.findIndex((a) => /^(?:-O|--output-document)$/.test(a));
    const outVal = outIdx >= 0 ? String(args[outIdx + 1] || '') : (args.find((a) => a.startsWith('--output-document=')) || '').split('=').slice(1).join('=');
    if (!(outVal === '-' || NULL_DEVICE_RE.test(outVal))) return true;
  }
  if (word === 'tar' || word === 'bsdtar') {
    // 打包与解包都写文件；只列内容（-t / --list）不算
    const modes = lowerArgs.filter((a) => /^-?[a-z]+$/.test(a) && !a.startsWith('--')).join('');
    const listOnly = lowerArgs.includes('--list') || (/t/.test(modes) && !/[cxru]/.test(modes));
    if (!listOnly && (/[cxru]/.test(modes) || lowerArgs.some((a) => /^--(?:create|extract|get|append|update)$/.test(a)))) return true;
  }
  if (word === 'unzip' && !lowerArgs.some((a) => /^-[a-z]*[lvtzp]/.test(a))) return true;
  if (['7z', '7za', '7zr'].includes(word) && ['a', 'x', 'e', 'u', 'd', 'rn'].includes(lowerArgs.find((a) => !a.startsWith('-')) || '')) return true;
  if (lowerArgs.some((a) => OUTPUT_FILE_FLAGS.has(a.split('=')[0]))) return true;
  if ((word === 'tee-object' || word === 'tee') && args.some((a) => !a.startsWith('-'))) return true;
  return false;
}

// PowerShell 静态调用可嵌在赋值、条件和表达式里。只看未加引号的调用，方法引用、说明文字不算。
const PS_IO_CALL_RE = /\[\s*(?:system\.)?io\.(file|directory|streamwriter)\s*\]\s*::\s*(\w+)\s*\(/gi;
const PS_FILE_WRITE_RE = /^(?:write\w*|append\w*|copy|replace|create(?:text|symboliclink|hardlink)?|openwrite|setattributes|encrypt|decrypt)$/i;
const PS_PATH_WRITE_RE = /^(?:move|delete|set(?:accesscontrol|(?:creation|lastaccess|lastwrite)time(?:utc)?))$/i;
const PS_NEW_WRITER_RE = /(?:^|[\s=({;|&])new-object\s+(?:-typename\s+)?(?:system\.)?io\.streamwriter(?=[\s(,;|)]|$)/i;

function isLikelyMutatingCommandInternal(command, depth, hashComments = true) {
  const { text, masked } = maskQuotedSpans(String(command ?? ''), hashComments);
  if (!text.trim()) return false;
  if (/io\.(?:file|directory|streamwriter)/i.test(masked)) {
    if (PS_NEW_WRITER_RE.test(masked)) return true;
    for (const [, type, method] of masked.matchAll(PS_IO_CALL_RE)) {
      if (type.toLowerCase() === 'streamwriter') {
        if (/^new$/i.test(method)) return true;
      } else if (PS_PATH_WRITE_RE.test(method)) return true;
      else if (type.toLowerCase() === 'file' ? PS_FILE_WRITE_RE.test(method) : /^create(?:directory|tempsubdirectory|symboliclink)$/i.test(method)) return true;
    }
  }
  const re = /\r?\n|;|&&|\|\||\||(?<![<>])&(?!&|>)/g;
  let start = 0;
  let m;
  const segments = [];
  while ((m = re.exec(masked)) !== null) {
    segments.push([start, m.index]);
    start = m.index + m[0].length;
  }
  segments.push([start, masked.length]);
  return segments.some(([a, b]) => b > a && isSegmentMutating(text.slice(a, b), masked.slice(a, b), depth));
}

/**
 * 命令是否像是改动类操作（Git 写操作、删改移动文件、装依赖、重定向或输出参数写文件等）；只读排查命令不算：
 * 引号里的内容不参与判断，命令词只认每条命令开头（管道、分号后的新命令同样），git 按子命令区分只读形式
 */
export function isLikelyMutatingCommand(command) {
  return isLikelyMutatingCommandInternal(command, 0);
}
