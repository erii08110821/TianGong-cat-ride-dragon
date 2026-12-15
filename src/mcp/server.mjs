/**
 * 天工（TianGong）MCP 服务端
 * - 暴露 5 个模型可见开发服务器协同工具：`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`
 * - 暴露 5 个即时记忆工具：`memory_save`、`memory_update`、`memory_forget`、`memory_get`、`memory_search`（按方案 §2.5 路由；
 *   memory_save 与 memory_get 在 mcp_config.json 声明为急加载）
 * - 设置与拦截日志主面板已迁移至 Sidecar 左侧栏原生注入，彻底脱离公网沙箱
 * - 进程启动后挂载 .unref() 后台静默自动更新轮询器（仅在配置启用且全部会话空闲时自动热更）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getPluginDataDir, loadSettings } from '../core/settings.mjs';
import {
  readInstalledVersion,
  startBackgroundUpdater
} from '../core/updater.mjs';
import {
  MCP_FALLBACK_MIN_INTERVAL_MS,
  MCP_FALLBACK_POLL_INTERVAL_MS,
  startQuotaSampler
} from '../core/quota-sampler.mjs';
import { hydrateRuntimePricing } from '../core/pricing-store.mjs';
import { requestSidecar } from '../core/sidecar-client.mjs';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { assertSafeServerInput, inspectServerPayload } from '../modules/dev-servers/credentials.mjs';
import { MEMORY_TYPES } from '../core/evolution-contract.mjs';
import { memoryReviewHint } from '../core/memory-delivery-format.mjs';
import {
  forgetMemory,
  getMemories,
  saveMemory,
  searchMemoryEntries,
  updateMemory
} from '../core/memory-service.mjs';
import { runProductMigration } from '../core/product-migration.mjs';
import {
  classifyDevServerLogAlert,
  estimateTokens,
  normalizePositiveInt,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';
import {
  neutralizeUntrustedFenceTags,
  wrapUntrustedContent
} from '../core/untrusted-fence.mjs';

export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.28.0';
const AGENT_TOOLS_DISABLED_MESSAGE = '天工服务器管理 Agent 协同工具当前未开启，请在左侧栏天工面板中启用。';
const DEFAULT_LOG_BODY_MAX_CHARS = 6000;
const DEFAULT_LOG_LINE_MAX_CHARS = 320;
const DEFAULT_LOG_MAX_PINNED_ALERTS = 12;
const DEFAULT_LIST_MAX_DETECTED = 10;
const DEFAULT_LIST_MAX_OTHER_RUNNING = 8;
const MEMORY_TOOLS_DISABLED_MESSAGE = '记忆未保存：天工即时记忆当前未开启（天工面板「主动演进」中的自动记忆开关）。';
const PRODUCT_MIGRATION_DELAY_MS = 5000;

function parseCliArg(flag, argv = process.argv) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  const prefix = `${flag}=`;
  const eqArg = argv.find((a) => a.startsWith(prefix));
  if (eqArg) return eqArg.slice(prefix.length);
  return undefined;
}

function resolveDefaultPluginRoot() {
  const cliRoot = parseCliArg('--plugin-root');
  if (cliRoot) return resolve(cliRoot);
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..'),
    resolve(here, '../..')
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

function checkDevServerAgentToolsEnabled(dataDir) {
  const settings = loadSettings({ dataDir });
  const devServers = settings?.modules?.devServers;
  if (!settings?.enabled || !devServers?.enabled || !devServers?.agentToolsEnabled) {
    return {
      allowed: false,
      settings,
      response: {
        isError: true,
        content: [{ type: 'text', text: AGENT_TOOLS_DISABLED_MESSAGE }],
        structuredContent: { code: 'AGENT_TOOLS_DISABLED' }
      }
    };
  }
  return { allowed: true, settings, response: null };
}

function buildSidecarErrorResult(res, fallbackMessage = 'Sidecar 请求失败', extraStructured = {}) {
  const code = res?.code || res?.data?.code || 'SIDECAR_ERROR';
  const error = res?.error || res?.data?.error || fallbackMessage;
  return {
    isError: true,
    content: [{ type: 'text', text: error }],
    structuredContent: {
      ...extraStructured,
      code,
      error
    }
  };
}


function formatSingleLogLine(line, maxLineChars = DEFAULT_LOG_LINE_MAX_CHARS) {
  const seq = line?.seq ?? '?';
  const stream = sanitizeTerminalText(line?.stream || 'stdout', { singleLine: true }) || 'stdout';
  const text = limitedServerText(line?.text, maxLineChars);
  return `#${seq} [${stream}] ${text}`;
}

function limitedServerText(value, maxChars) {
  const text = redactCredentialText(sanitizeTerminalText(value, { singleLine: true }));
  return sanitizeTerminalText(text, { singleLine: true, maxChars });
}

/**
 * 格式化 dev_server_list 紧凑摘要：异常/崩溃服务永远置顶免截断，其余按预算紧凑排列
 */
export function formatDevServerListSummary(payload, opts = {}) {
  payload = inspectServerPayload(payload).value;
  const maxDetected = normalizePositiveInt(opts.maxDetected, DEFAULT_LIST_MAX_DETECTED);
  const maxOther = normalizePositiveInt(opts.maxOtherRunning, DEFAULT_LIST_MAX_OTHER_RUNNING);

  const workspaceRoot = sanitizeTerminalText(payload?.workspaceRoot || '', { singleLine: true });
  const servers = Array.isArray(payload?.servers) ? payload.servers : [];
  const detected = Array.isArray(payload?.detected) ? payload.detected : [];
  const otherRunning = Array.isArray(payload?.otherRunning) ? payload.otherRunning : [];

  const runningCount = servers.filter((s) => s?.status === 'running' || s?.status === 'attached').length;
  const alertServers = servers.filter((s) => s?.status === 'crashed' || Boolean(s?.error));
  const normalServers = servers.filter((s) => !(s?.status === 'crashed' || Boolean(s?.error)));

  const lines = [];
  if (servers.length === 0) {
    lines.push(`工作区 ${workspaceRoot}：暂无已配置开发服务器`);
  } else {
    lines.push(
      `工作区 ${workspaceRoot}：共 ${servers.length} 个服务（运行中 ${runningCount}` +
      `${alertServers.length > 0 ? `，异常 ${alertServers.length}` : ''}）`
    );
  }

  // 异常/崩溃服务永远位于预算外置顶展示，防止被大列表淹没
  if (alertServers.length > 0) {
    lines.push(`[异常告警 · 免截断 ${alertServers.length} 项]`);
    for (const s of alertServers) {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const status = sanitizeTerminalText(s?.status || 'crashed', { singleLine: true });
      const port = s?.actualPort ? `:${s.actualPort}` : (s?.configuredPort ? `:cfg ${s.configuredPort}` : '');
      const errMsg = limitedServerText(s?.error || '进程异常退出，请调用 dev_server_logs 查看错误输出', 200);
      lines.push(`! ${name} | ${status}${port} | ${errMsg}`);
    }
  }

  if (normalServers.length > 0) {
    for (const s of normalServers) {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const status = sanitizeTerminalText(s?.status || 'stopped', { singleLine: true });
      const endpoint = s?.url
        ? sanitizeTerminalText(s.url, { singleLine: true })
        : (s?.actualPort ? `:${s.actualPort}` : (s?.configuredPort ? `cfg:${s.configuredPort}` : '-'));
      const src = s?.source ? ` | ${sanitizeTerminalText(s.source, { singleLine: true })}` : '';
      lines.push(`- ${name} | ${status} | ${endpoint}${src}`);
    }
  }

  if (detected.length > 0) {
    const shown = detected.slice(0, maxDetected).map((d) => sanitizeTerminalText(d?.name || 'unknown', { singleLine: true }));
    const extra = detected.length > maxDetected ? `（其余 ${detected.length - maxDetected} 项已省略）` : '';
    lines.push(`自动探测候选（${detected.length}）：${shown.join('、')}${extra}`);
  }

  if (otherRunning.length > 0) {
    const shown = otherRunning.slice(0, maxOther).map((s) => {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const port = s?.actualPort ? `:${s.actualPort}` : '';
      return `${name}${port}`;
    });
    const extra = otherRunning.length > maxOther ? `（其余 ${otherRunning.length - maxOther} 项已省略）` : '';
    lines.push(`其他工作区运行中（${otherRunning.length}）：${shown.join('、')}${extra}`);
  }

  const rawGroups = payload?.groups && typeof payload.groups === 'object' && !Array.isArray(payload.groups)
    ? payload.groups
    : {};
  const groupEntries = Object.entries(rawGroups).filter(
    ([gName, members]) => gName && Array.isArray(members) && members.length > 0
  );
  if (groupEntries.length > 0) {
    const formattedGroups = groupEntries.map(([gName, members]) => {
      const safeGroup = sanitizeTerminalText(gName, { singleLine: true });
      const safeMembers = members.map((m) => sanitizeTerminalText(m, { singleLine: true })).join(',');
      return `${safeGroup}[${safeMembers}]`;
    });
    lines.push(`服务组（${groupEntries.length}）：${formattedGroups.join('；')}`);
  }

  return lines.join('\n');
}

/**
 * 格式化 dev_server_logs 紧凑摘要与预算账本：
 * - 常规日志按字符预算优先保留最新尾部，并输出显式省略账本
 * - stderr 与高置信报错行在预算之外置顶保底，绝不因日志刷屏被截断丢失
 */
export function formatDevServerLogsResult(payload, opts = {}) {
  payload = inspectServerPayload(payload).value;
  const maxBodyChars = normalizePositiveInt(opts.maxBodyChars, DEFAULT_LOG_BODY_MAX_CHARS);
  const maxLineChars = normalizePositiveInt(opts.maxLineChars, DEFAULT_LOG_LINE_MAX_CHARS);
  const maxPinnedAlerts = normalizePositiveInt(opts.maxPinnedAlerts, DEFAULT_LOG_MAX_PINNED_ALERTS);

  const name = sanitizeTerminalText(payload?.name || 'unknown', { singleLine: true }) || 'unknown';
  const status = sanitizeTerminalText(payload?.status || 'stopped', { singleLine: true }) || 'stopped';
  const url = sanitizeTerminalText(payload?.url || '', { singleLine: true });
  const rawLines = Array.isArray(payload?.lines) ? payload.lines : [];
  const nextSeq = payload?.nextSeq ?? 1;
  const totalBuffered = payload?.totalBuffered ?? rawLines.length;

  const enriched = rawLines.map((line, index) => {
    const cls = classifyDevServerLogAlert(line);
    const formatted = formatSingleLogLine(line, maxLineChars);
    return {
      index,
      line,
      formatted,
      isAlert: cls.isAlert,
      priority: cls.priority
    };
  });

  const allAlerts = enriched.filter((item) => item.isAlert);
  const alertCount = allAlerts.length;

  const header = neutralizeUntrustedFenceTags(
    `[${name}] 状态：${status}${url ? `（${url}）` : ''}，返回 ${rawLines.length} 条日志` +
    `${alertCount > 0 ? `（含告警 ${alertCount} 条）` : ''}（nextSeq=${nextSeq}，缓冲共 ${totalBuffered} 条）`
  );

  if (rawLines.length === 0) {
    return {
      text: `${header}\n（暂无匹配日志）`,
      alertCount: 0,
      omittedCount: 0,
      budgetApplied: false
    };
  }

  // 从尾部向前按常规预算选取最新日志（至少保留最后 1 条）
  const keptTail = [];
  let usedChars = 0;
  for (let i = enriched.length - 1; i >= 0; i -= 1) {
    const entry = enriched[i];
    const lineCost = entry.formatted.length + (keptTail.length > 0 ? 1 : 0);
    if (keptTail.length > 0 && usedChars + lineCost > maxBodyChars) {
      break;
    }
    keptTail.push(entry);
    usedChars += lineCost;
  }
  keptTail.reverse();

  const omittedCount = enriched.length - keptTail.length;
  const budgetApplied = omittedCount > 0;

  // 只要发生预算裁剪或总日志超过 8 条，即在预算外置顶关键告警区，确保报错零丢失且短日志不重复刷屏
  const bodySections = [];
  if (alertCount > 0 && (budgetApplied || rawLines.length > 8)) {
    // 优先保留最新高优先级报错（priority=2），再由最新 stderr（priority=1）补满上限
    const highAlerts = allAlerts.filter((a) => a.priority >= 2);
    const stdErrAlerts = allAlerts.filter((a) => a.priority === 1);
    const picked = [];
    if (highAlerts.length >= maxPinnedAlerts) {
      picked.push(...highAlerts.slice(-maxPinnedAlerts));
    } else {
      picked.push(...highAlerts);
      const remain = maxPinnedAlerts - picked.length;
      if (remain > 0 && stdErrAlerts.length > 0) {
        picked.push(...stdErrAlerts.slice(-remain));
      }
    }
    picked.sort((a, b) => a.index - b.index);

    const pinnedLabel = alertCount > picked.length
      ? `[告警保底 · 免截断 已置顶最新 ${picked.length}/${alertCount} 条关键告警]`
      : `[告警保底 · 免截断 共 ${picked.length} 条]`;
    bodySections.push(pinnedLabel);
    bodySections.push(picked.map((item) => item.formatted).join('\n'));
  }

  if (budgetApplied) {
    const omittedText = enriched.slice(0, omittedCount).map((e) => e.formatted).join('\n');
    const savedTokens = estimateTokens(omittedText);
    bodySections.push(
      `[预算账本] 常规区展示最新 ${keptTail.length}/${rawLines.length} 条` +
      `（已省略较早 ${omittedCount} 条，约省 ${savedTokens} tokens；可用 sinceSeq / grep 或缩小 tail 精准拉取）`
    );
  }

  bodySections.push(keptTail.map((item) => item.formatted).join('\n'));

  // 在预算截断与告警置顶完成后整体包裹不可信围栏，保证闭合标签完整且避免日志内容突破隔离
  const fencedBody = wrapUntrustedContent(bodySections.join('\n'), {
    source: `dev-server:${name}`
  });

  return {
    text: `${header}\n${fencedBody}`,
    alertCount,
    omittedCount,
    budgetApplied
  };
}

export function formatDevServerLogsSummary(payload, opts = {}) {
  return formatDevServerLogsResult(payload, opts).text;
}

function checkMemoryToolsEnabled(dataDir) {
  const settings = loadSettings({ dataDir });
  const evolution = settings?.modules?.quotaGuard?.evolution;
  const allowed = Boolean(
    settings?.enabled !== false &&
    settings?.modules?.quotaGuard?.enabled !== false &&
    evolution?.enabled !== false &&
    evolution?.instantMemoryEnabled !== false
  );
  return allowed
    ? { allowed: true, response: null }
    : {
        allowed: false,
        response: {
          isError: true,
          content: [{ type: 'text', text: MEMORY_TOOLS_DISABLED_MESSAGE }],
          structuredContent: { ok: false, code: 'MEMORY_DISABLED' }
        }
      };
}

function memoryErrorResult(res, prefix = '记忆未保存') {
  const message = res?.message || '操作失败';
  return {
    isError: true,
    content: [{ type: 'text', text: `${prefix}：${message}` }],
    structuredContent: { ok: false, code: res?.code || 'ERROR', message, ...(res?.field ? { field: res.field } : {}) }
  };
}

function formatSimilarLines(similar) {
  if (!Array.isArray(similar) || similar.length === 0) return [];
  return similar.map((s) => `- ${s.relation === 'duplicate' ? '疑似重复' : '相关（可能冲突）'}：#${s.id} [${s.memoryType}] ${s.title}（相似度 ${s.score}）`);
}

const SCOPE_LABELS = Object.freeze({
  project_private: '项目记忆',
  project_shared: '仓库共享经验',
  global: '全局记忆',
  stack: '技术栈记忆'
});

/**
 * 格式化 memory_save 结果（成功文本以「记忆已保存」开头，供兜底补记识别本轮已记下）
 */
export function formatMemorySaveResult(res) {
  const lines = [];
  if (res.governance === 'inbox') {
    lines.push(`记忆已保存为待批提案 #${res.proposalId}（${SCOPE_LABELS[res.scope] || res.scope}，用户在天工面板收件箱批准后生效）`);
  } else {
    lines.push(`记忆已保存：项目记忆 #${res.id}（${res.action === 'update' ? '同名记忆已按新内容修订' : '当场生效'}，可在天工面板撤销）`);
    if (res.filePath) lines.push(`文件：${res.filePath}`);
    if (Array.isArray(res.superseded) && res.superseded.length > 0) {
      lines.push(`已取代：${res.superseded.map((id) => `#${id}`).join('、')}`);
    }
  }
  const similar = formatSimilarLines(res.similar);
  if (similar.length > 0) {
    lines.push('相似记忆（确认是否应改用 memory_update 修订或在 supersedes 里取代）：', ...similar);
  }
  for (const w of res.warnings || []) lines.push(`注意：${w}`);
  return lines.join('\n');
}

/**
 * 格式化 memory_get 结果
 */
export function formatMemoryGetResult(res) {
  res = redactCredentialsDeep(res).value;
  const blocks = [];
  for (const m of res.items || []) {
    const head = `#${m.id} [${m.memoryType}] ${memoryReviewHint(m)}${m.title}（${SCOPE_LABELS[m.scope] || m.scope}${m.hosts?.length ? `，宿主：${m.hosts.join('、')}` : ''}${m.sourceType === 'external' ? '，外部导入只读' : ''}${m.status !== 'active' ? `，状态：${m.status}` : ''}）`;
    const lines = [head];
    if (m.description) lines.push(`摘要：${m.description}`);
    lines.push(m.body);
    if (m.why) lines.push(`为什么：${m.why}`);
    if (m.howToApply) lines.push(`适用条件：${m.howToApply}`);
    if (m.filePath) lines.push(`文件：${m.filePath}`);
    blocks.push(lines.join('\n'));
  }
  if (Array.isArray(res.missing) && res.missing.length > 0) {
    blocks.push(`未找到：${res.missing.map((id) => `#${id}`).join('、')}`);
  }
  return blocks.join('\n\n') || '未找到任何记忆';
}

/**
 * 格式化 memory_search 结果
 */
export function formatMemorySearchResult(res, query) {
  res = redactCredentialsDeep(res).value;
  query = redactCredentialText(query);
  const items = res.items || [];
  if (items.length === 0) return `未检索到与「${query}」相关的记忆`;
  const lines = [`检索到 ${items.length} 条记忆${res.degradedLike ? '（短关键词按子串匹配）' : ''}，用 memory_get 取全文：`];
  for (const m of items) {
    lines.push(`- #${m.id} [${m.memoryType}] ${memoryReviewHint(m)}${m.title}（${SCOPE_LABELS[m.scope] || m.scope}${m.sourceType === 'external' ? '，外部' : ''}）— ${m.snippet || m.howToApply || ''}`);
  }
  return lines.join('\n');
}

function registerMemoryTools(server, dataDir) {
  const triggerSchema = z.strictObject({
    errorCategories: z.array(z.string()).optional(),
    commands: z.array(z.string()).optional(),
    paths: z.array(z.string()).optional(),
    keywords: z.array(z.string()).optional(),
    behaviors: z.array(z.string()).optional()
  }).optional().describe('情境提醒条件：errorCategories 报错类别（如 pwsh_parser_error）、commands 命令模式（按词连续匹配，* 代表任意一个词）、paths 路径 glob、keywords 关键词、behaviors 行为条件（answer_before_act：用户提问后还没回答就编辑或执行改动类命令）。修订时只替换传入的类别');
  const memoryTypeSchema = z.enum(MEMORY_TYPES);

  server.registerTool(
    'memory_save',
    {
      title: '记下一条记忆',
      description: '当场记下值得长期记住的内容：用户纠正或确认的做法、用户情况与偏好、项目决策与约束、外部资源指针、避坑经验。先 memory_search 查重，同名会被修订，矛盾时用 supersedes 取代旧条。scope：project（默认，当前工作区，当场生效）、global（跨项目，待用户批准）、repo（协作者都会踩的仓库坑，待批准）。feedback 与 project 必须写 why 与 howToApply；相对日期写成绝对日期；不记密钥、仓库或规则里已有的内容、只与本次会话有关的内容。',
      inputSchema: {
        type: memoryTypeSchema,
        title: z.string(),
        body: z.string(),
        why: z.string().optional(),
        howToApply: z.string().optional(),
        scope: z.enum(['project', 'global', 'repo']).optional(),
        workspaceRoot: z.string().optional().describe('当前工作区绝对路径（project 与 repo 必填）'),
        description: z.string().optional(),
        hosts: z.array(z.string()).optional().describe('宿主专属写法时标注，如 antigravity'),
        triggers: triggerSchema,
        supersedes: z.array(z.number().int()).optional()
      }
    },
    async (args) => {
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;
      const res = saveMemory(args, { dataDir, actor: 'model', source: 'memory_save' });
      if (!res.ok) return memoryErrorResult(res);
      return { content: [{ type: 'text', text: formatMemorySaveResult(res) }], structuredContent: res };
    }
  );

  server.registerTool(
    'memory_update',
    {
      title: '修订一条记忆',
      description: '使用即修订：用到记忆时发现不对、过时或不适用，当场修订并写明原因。项目记忆当场生效（可撤销），全局记忆与仓库共享经验生成待批提案。',
      inputSchema: {
        id: z.number().int(),
        reason: z.string(),
        title: z.string().optional(),
        body: z.string().optional(),
        why: z.string().optional(),
        howToApply: z.string().optional(),
        description: z.string().optional(),
        type: memoryTypeSchema.optional(),
        hosts: z.array(z.string()).optional(),
        triggers: triggerSchema
      }
    },
    async (args) => {
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;
      const res = updateMemory(args, { dataDir, actor: 'model', source: 'memory_update' });
      if (!res.ok) return memoryErrorResult(res, '记忆未修订');
      return { content: [{ type: 'text', text: `记忆已修订：${res.message}` }], structuredContent: res };
    }
  );

  server.registerTool(
    'memory_forget',
    {
      title: '删除一条记忆',
      description: '删除已不成立的记忆并写明原因。项目记忆当场删除（修订历史保留原文，可撤销），全局记忆与仓库共享经验生成待批提案。',
      inputSchema: {
        id: z.number().int(),
        reason: z.string()
      }
    },
    async (args) => {
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;
      const res = forgetMemory(args, { dataDir, actor: 'model', source: 'memory_forget' });
      if (!res.ok) return memoryErrorResult(res, '记忆未删除');
      return { content: [{ type: 'text', text: `记忆已删除：${res.message}` }], structuredContent: res };
    }
  );

  server.registerTool(
    'memory_get',
    {
      title: '读取记忆全文',
      description: '按编号读取记忆全文（开局索引与检索结果里的 #编号，一次最多 10 条）。用到时发现不对、过时或不适用，当场用 memory_update 或 memory_forget 修订。',
      inputSchema: {
        ids: z.array(z.number().int()).min(1).max(10)
      }
    },
    async (args) => {
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;
      const res = getMemories(args, { dataDir });
      if (!res.ok) return memoryErrorResult(res, '记忆读取失败');
      return { content: [{ type: 'text', text: formatMemoryGetResult(res) }], structuredContent: res };
    }
  );

  server.registerTool(
    'memory_search',
    {
      title: '检索记忆',
      description: '按关键词检索天工记忆（中英文子串，含已导入的外部记忆），返回编号、类型、标题与片段；写入前先查重。',
      inputSchema: {
        query: z.string(),
        workspaceRoot: z.string().optional(),
        type: memoryTypeSchema.optional(),
        limit: z.number().int().min(1).max(20).optional()
      }
    },
    async (args) => {
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;
      const res = searchMemoryEntries(args, { dataDir });
      if (!res.ok) return memoryErrorResult(res, '记忆检索失败');
      return { content: [{ type: 'text', text: formatMemorySearchResult(res, args.query) }], structuredContent: res };
    }
  );
}

// 注册信息和输入模型不变，统一保护正常、失败和分组操作的两种模型输出。
// SDK 在调用业务处理函数前就可能拒绝参数，并把原输入写进校验错误。
class TianGongMcpServer extends McpServer {
  registerTool(name, definition, handler) {
    const inspect = name.startsWith('dev_server_') ? inspectServerPayload : redactCredentialsDeep;
    return super.registerTool(name, definition, async (...args) => {
      const result = await handler(...args);
      const safe = inspect(result);
      return safe.failed ? this.createToolError('凭据检查失败，已隐藏工具结果。') : safe.value;
    });
  }

  createToolError(message) {
    // Zod 默认会在未知字段错误中列出原始键名。不要把用户输入拼进提示。
    if (/Invalid arguments for tool memory_(?:save|update)\b/i.test(message) &&
        /unrecognized_keys|unrecognized key/i.test(message)) {
      return super.createToolError('提醒条件含未知字段。triggers 支持 errorCategories、commands、paths、keywords、behaviors。');
    }
    return super.createToolError(redactCredentialText(message));
  }
}

/**
 * 构建天工 MCP Server 实例（导出供单元测试与 CLI 复用）
 */
export function createTianGongMcpServer(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir || parseCliArg('--data-dir'));
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const sidecarRequestFn = options.sidecarRequestFn || requestSidecar;
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);

  const server = new TianGongMcpServer({
    name: 'tiangong',
    version
  });

  // 以下 5 个 dev_server_* 工具对模型可见，受 settings.modules.devServers.agentToolsEnabled 实时门控
  server.registerTool(
    'dev_server_list',
    {
      title: '列出开发服务器',
      description: '列出指定工作区已配置的本地开发服务器、运行状态、可选自动探测候选及其他工作区运行中服务。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        includeDetected: z.boolean().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const res = await sidecarRequestFn('/servers/list', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          includeDetected: Boolean(args.includeDetected)
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        if (res?.code === 'SIDECAR_UNAVAILABLE') {
          const message = res.error || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';
          return {
            content: [{ type: 'text', text: message }],
            structuredContent: {
              workspaceRoot: args.workspaceRoot,
              sidecarReady: false,
              servers: [],
              detected: [],
              otherRunning: [],
              groups: {},
              code: 'SIDECAR_UNAVAILABLE',
              error: message
            }
          };
        }
        return buildSidecarErrorResult(res, '查询工作区开发服务器失败');
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const servers = Array.isArray(data.servers) ? data.servers : [];
      const groups = data.groups && typeof data.groups === 'object' && !Array.isArray(data.groups)
        ? data.groups
        : {};
      const payload = {
        workspaceRoot: data.workspaceRoot || args.workspaceRoot,
        sidecarReady: true,
        servers,
        detected: Array.isArray(data.detected) ? data.detected : [],
        otherRunning: Array.isArray(data.otherRunning) ? data.otherRunning : [],
        groups,
        ...(data.groupSources && typeof data.groupSources === 'object' ? { groupSources: data.groupSources } : {}),
        alertServersCount: servers.filter((s) => s?.status === 'crashed' || Boolean(s?.error)).length
      };
      return {
        content: [{ type: 'text', text: formatDevServerListSummary(payload) }],
        structuredContent: payload
      };
    }
  );

  server.registerTool(
    'dev_server_configure',
    {
      title: '配置开发服务器',
      description: '新增、更新或删除指定工作区的本地开发服务器配置（.tiangong/launch.json 或本机私密配置；.claude/launch.json 只读），仅校验落盘不自动启动。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        action: z.enum(['upsert', 'delete']).optional(),
        target: z.enum(['launch.json', 'private']).optional(),
        name: z.string().optional(),
        config: z.object({
          name: z.string().min(1),
          runtimeExecutable: z.string().optional(),
          runtimeArgs: z.array(z.string()).optional(),
          cwd: z.string().optional(),
          port: z.number().int().min(1).max(65535).nullable().optional(),
          autoPort: z.boolean().optional(),
          env: z.record(z.string()).optional(),
          url: z.string().optional(),
          autoVerify: z.boolean().optional(),
          dependsOn: z.array(z.string().min(1)).max(16).optional(),
          readyCheck: z.object({
            type: z.enum(['http', 'logRegex']),
            path: z.string().min(1).max(256).optional(),
            expectStatus: z.array(z.number().int().min(100).max(599)).length(2).optional(),
            pattern: z.string().min(1).max(256).optional(),
            timeoutSec: z.number().int().min(1).max(120).optional()
          }).optional(),
          autoRestart: z.object({
            enabled: z.boolean(),
            maxRetries: z.number().int().min(0).max(10).optional(),
            backoffMs: z.number().int().min(100).max(60000).optional(),
            maxBackoffMs: z.number().int().min(500).max(300000).optional()
          }).optional()
        }).optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const action = args.action || 'upsert';
      if (action === 'delete' && !(args.name?.trim() || args.config?.name?.trim())) {
        return {
          isError: true,
          content: [{ type: 'text', text: '删除开发服务器配置时必须提供服务名称 name。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (action === 'upsert' && !args.config) {
        return {
          isError: true,
          content: [{ type: 'text', text: '新增或更新开发服务器配置时必须提供 config 对象。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      // 可能仍连着旧版 Sidecar，先在本端拒绝敏感写入，不用脱敏副本替换实际参数。
      try {
        assertSafeServerInput(args);
      } catch (err) {
        return buildSidecarErrorResult({ code: err.code, error: err.message });
      }
      const res = await sidecarRequestFn('/servers/configure', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          action,
          ...(args.target !== undefined ? { target: args.target } : {}),
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.config !== undefined ? { config: args.config } : {})
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, '保存开发服务器配置失败');
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const source = data.source || args.target || 'launch.json';
      const targetPath = data.targetPath || '';
      const config = data.config ?? args.config ?? null;
      const servers = Array.isArray(data.servers)
        ? data.servers
        : (Array.isArray(data.configs) ? data.configs : []);
      const saved = data.saved !== undefined
        ? Boolean(data.saved)
        : (action === 'delete' ? Boolean(data.deleted ?? true) : true);
      const serviceName = config?.name || args.name || '';
      const summary = action === 'delete'
        ? (data.deleted === false
          ? (data.readOnly
            ? `开发服务器配置「${serviceName}」来自外部来源 .claude/launch.json（只读），天工不改写该文件。`
            : `未在 ${source} 中找到开发服务器配置「${serviceName}」。`)
          : `已从 ${source} 删除开发服务器配置「${serviceName}」。`)
        : `已将开发服务器「${serviceName}」配置保存至 ${source}${targetPath ? `（${targetPath}）` : ''}。`;

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          saved,
          targetPath,
          source,
          config,
          servers
        }
      };
    }
  );

  server.registerTool(
    'dev_server_start',
    {
      title: '启动开发服务器',
      description: '按已配置的服务名称或服务组名称启动/重启本地开发服务器，并与概览面板同步运行态与实时日志；支持通过可选 env 传入本次启动的临时环境变量覆盖（不改写持久化配置；服务已在运行时需配合 restart: true 生效）。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1).optional(),
        group: z.string().min(1).optional(),
        restart: z.boolean().optional(),
        waitForReady: z.boolean().optional(),
        timeoutSec: z.number().int().min(5).max(120).optional(),
        env: z.record(z.string(), z.string()).optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
      const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
      if (!trimmedName && !trimmedGroup) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请提供要启动的服务名称 name 或服务组名称 group。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (trimmedName && trimmedGroup) {
        return {
          isError: true,
          content: [{ type: 'text', text: '参数 name 与 group 互斥，请仅提供其中一项。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const waitForReady = trimmedGroup ? true : args.waitForReady !== false;
      const configuredReadySec = Number(gate.settings?.modules?.devServers?.readyTimeoutSec) || 30;
      const effectiveTimeoutSec = args.timeoutSec || configuredReadySec || 30;
      const timeoutMs = trimmedGroup
        ? Math.min(300, effectiveTimeoutSec * 3 + 15) * 1000
        : (effectiveTimeoutSec + 10) * 1000;

      const res = await sidecarRequestFn('/servers/start', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          ...(trimmedGroup ? { group: trimmedGroup } : { name: trimmedName }),
          restart: Boolean(args.restart),
          waitForReady,
          ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
          ...(args.env && typeof args.env === 'object' && !Array.isArray(args.env) ? { env: args.env } : {})
        },
        dataDir,
        timeoutMs
      });

      if (trimmedGroup) {
        const data = res?.data && typeof res.data === 'object' ? res.data : {};
        const hasGroupPayload = Boolean(data.failed || Array.isArray(data.started));
        if (!res?.ok && !hasGroupPayload) {
          return buildSidecarErrorResult(res, `启动服务组「${trimmedGroup}」失败`);
        }

        const groupName = sanitizeTerminalText(data.group || trimmedGroup, { singleLine: true }) || trimmedGroup;
        const order = Array.isArray(data.order) ? data.order : [];
        const started = Array.isArray(data.started) ? data.started : [];
        const failed = data.failed && typeof data.failed === 'object' ? data.failed : null;
        const remaining = Array.isArray(data.remaining) ? data.remaining : [];
        const servers = Array.isArray(data.servers) ? data.servers : [];

        if (data.ok === false || failed) {
          const failedName = sanitizeTerminalText(failed?.name || 'unknown', { singleLine: true });
          const failedCode = sanitizeTerminalText(failed?.code || 'START_FAILED', { singleLine: true });
          const failedErr = limitedServerText(failed?.error || '启动失败', 240);
          const startedText = started.length > 0
            ? started.map((s) => sanitizeTerminalText(s, { singleLine: true })).join('、')
            : '无';
          const remainingText = remaining.length > 0
            ? remaining.map((s) => sanitizeTerminalText(s, { singleLine: true })).join('、')
            : '无';
          const text = neutralizeUntrustedFenceTags(
            [
              `服务组「${groupName}」启动中止：服务「${failedName}」失败（${failedCode}：${failedErr}）`,
              `已启动（${started.length}）：${startedText}`,
              `未启动（${remaining.length}）：${remainingText}`
            ].join('\n')
          );
          return {
            isError: true,
            content: [{ type: 'text', text }],
            structuredContent: {
              ...data,
              ok: false,
              group: data.group || trimmedGroup,
              order,
              started,
              failed,
              remaining,
              servers
            }
          };
        }

        const startedSeq = started.length > 0
          ? started.map((s) => sanitizeTerminalText(s, { singleLine: true })).join(' -> ')
          : '无';
        const summary = neutralizeUntrustedFenceTags(
          `服务组「${groupName}」已全部就绪（启动顺序：${startedSeq}）。`
        );
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            ...data,
            ok: true,
            group: data.group || trimmedGroup,
            order,
            started,
            failed: null,
            remaining,
            servers
          }
        };
      }

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, `启动开发服务器「${trimmedName}」失败`);
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const serverSnapshot = data.server && typeof data.server === 'object' ? data.server : {};
      const ready = Boolean(data.ready);
      const url = data.url || serverSnapshot.url || '';
      const recentLogs = Array.isArray(data.recentLogs) ? data.recentLogs : [];
      const structured = {
        ...data,
        server: serverSnapshot,
        ready,
        url,
        recentLogs
      };

      if (serverSnapshot.status === 'crashed') {
        const errText = limitedServerText(serverSnapshot.error || '请调用 dev_server_logs 查看错误输出', 240);
        const safeName = sanitizeTerminalText(trimmedName, { singleLine: true }) || 'unknown';
        const headerLine = neutralizeUntrustedFenceTags(
          `开发服务器「${safeName}」启动后异常退出：${errText}`
        );
        let text = headerLine;
        if (recentLogs.length > 0) {
          const alertCandidates = recentLogs.filter((l) => classifyDevServerLogAlert(l).isAlert);
          const excerpt = (alertCandidates.length > 0 ? alertCandidates : recentLogs).slice(-5);
          const excerptLines = [
            `[最近异常日志 · ${excerpt.length} 条]`,
            ...excerpt.map((line) => formatSingleLogLine(line, 240))
          ];
          text = `${headerLine}\n${wrapUntrustedContent(excerptLines.join('\n'), { source: `dev-server:${safeName}` })}`;
        }
        return {
          isError: true,
          content: [{
            type: 'text',
            text
          }],
          structuredContent: structured
        };
      }

      const summary = serverSnapshot.status === 'starting'
        ? `开发服务器「${trimmedName}」正在启动中（PID：${serverSnapshot.pid ?? '待分配'}）。`
        : `开发服务器「${trimmedName}」已${args.restart ? '重启并' : ''}就绪（状态：${serverSnapshot.status || 'running'}${url ? `，地址：${url}` : (serverSnapshot.pid ? `，PID：${serverSnapshot.pid}` : '')}）。`;

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: structured
      };
    }
  );

  server.registerTool(
    'dev_server_stop',
    {
      title: '停止开发服务器',
      description: '停止指定工作区中单个、服务组或全部运行中的本地开发服务器并清理派生进程树。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().optional(),
        group: z.string().min(1).optional(),
        all: z.boolean().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
      const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
      const stopModeCount = Number(Boolean(args.all)) + Number(Boolean(trimmedName)) + Number(Boolean(trimmedGroup));
      if (stopModeCount === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请提供要停止的服务名称 name、服务组名称 group，或设置 all: true 停止工作区全部服务。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (stopModeCount > 1) {
        return {
          isError: true,
          content: [{ type: 'text', text: '参数 name、group 与 all 互斥，请仅指定一种停止方式。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const res = await sidecarRequestFn('/servers/stop', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedGroup ? { group: trimmedGroup } : {}),
          all: Boolean(args.all)
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, '停止开发服务器失败');
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      let stopped = [];
      if (Array.isArray(data.stopped)) {
        stopped = data.stopped;
      } else if (data.stopped === true && (data.server?.name || trimmedName)) {
        stopped = [data.server?.name || trimmedName];
      }
      const servers = Array.isArray(data.servers)
        ? data.servers
        : (data.server ? [data.server] : []);
      let summary;
      if (trimmedGroup) {
        const safeGroup = sanitizeTerminalText(trimmedGroup, { singleLine: true });
        summary = stopped.length > 0
          ? `已停止服务组「${safeGroup}」中的开发服务器：${stopped.join('、')}。`
          : `服务组「${safeGroup}」中暂无运行中的开发服务器。`;
      } else {
        summary = stopped.length > 0
          ? `已停止开发服务器：${stopped.join('、')}。`
          : '目标开发服务器当前未在运行。';
      }

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          stopped,
          servers
        }
      };
    }
  );

  server.registerTool(
    'dev_server_logs',
    {
      title: '读取开发服务器日志',
      description: '查询指定开发服务器的控制台日志，支持尾部条数限制、增量序号拉取、输出流筛选与关键字过滤。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1),
        tail: z.number().int().min(1).max(500).optional(),
        sinceSeq: z.number().int().min(0).optional(),
        stream: z.enum(['all', 'stdout', 'stderr']).optional(),
        grep: z.string().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const res = await sidecarRequestFn('/servers/logs', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          name: args.name,
          tail: args.tail ?? 80,
          ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
          ...(args.stream !== undefined ? { stream: args.stream } : {}),
          ...(args.grep !== undefined ? { grep: args.grep } : {})
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, `读取开发服务器「${args.name}」日志失败`);
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const basePayload = {
        ...data,
        name: data.name || args.name,
        status: data.status || 'stopped',
        actualPort: data.actualPort ?? null,
        url: data.url || '',
        nextSeq: Number.isInteger(data.nextSeq) ? data.nextSeq : 1,
        totalBuffered: Number.isInteger(data.totalBuffered) ? data.totalBuffered : lines.length,
        lines
      };
      const formatted = formatDevServerLogsResult(basePayload);
      const payload = {
        ...basePayload,
        alertCount: formatted.alertCount,
        omittedCount: formatted.omittedCount,
        budgetApplied: formatted.budgetApplied
      };

      return {
        content: [{ type: 'text', text: formatted.text }],
        structuredContent: payload
      };
    }
  );

  registerMemoryTools(server, dataDir);

  return server;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  const dataDir = getPluginDataDir(parseCliArg('--data-dir'));
  const pluginRoot = resolveDefaultPluginRoot();
  const server = createTianGongMcpServer({ dataDir, pluginRoot });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (process.env.TIANGONG_DISABLE_BG_UPDATER !== '1') {
    startBackgroundUpdater({ dataDir, pluginRoot });
  }
  if (process.env.TIANGONG_DISABLE_PRODUCT_MIGRATION !== '1') {
    // 产品迁移幂等且有跨进程锁：Sidecar 未运行时由 MCP 进程兜底执行一次
    const migrationTimer = setTimeout(() => {
      try {
        runProductMigration({ dataDir });
      } catch {
        // Fail-Open
      }
    }, PRODUCT_MIGRATION_DELAY_MS);
    if (typeof migrationTimer.unref === 'function') migrationTimer.unref();
  }
  if (process.env.TIANGONG_DISABLE_QUOTA_SAMPLER !== '1') {
    hydrateRuntimePricing({ dataDir });
    startQuotaSampler({
      dataDir,
      enableUsageObservation: true,
      resolveAccountEmail: true,
      getSettings: () => loadSettings({ dataDir }),
      pollIntervalMs: MCP_FALLBACK_POLL_INTERVAL_MS,
      minIntervalMs: MCP_FALLBACK_MIN_INTERVAL_MS,
      initialDelayMs: 5000
    });
  }
}
