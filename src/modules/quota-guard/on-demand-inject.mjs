/**
 * Quota Guard - PreInvocation 按需配置注入器
 *
 * 取代无条件的 SessionStart 全局广播，将动态配置按职责拆为五条按需通道：
 * 1. 通道 A（Swarm 实时配表）：根据显式指令、活跃树、绑定蓝图或当前接力阶段唤醒；
 *    按会话、角色、计划、阶段、配置及压缩代次去重，普通单会话与无关子代理零打扰。
 * 2. 通道 B（实机流程验证覆写声明）：常驻规则第 7 节默认开启且静默；仅非默认态或恢复开启时注入 1 行覆写声明
 * 3. 通道 C（日常代码审查护卫覆写声明）：默认双出口开启且静默；仅非默认态或恢复开启时注入 1 行覆写声明
 * 4. 通道 D（前端交互工艺 UI Craft）：仅顶层主会话生效；非前端/纯讨论/纯后端零注入零写盘，
 *    通过显式 /ui-craft、首轮前端意图（信号 A）或工具循环前端文件轨迹（信号 B）静默唤醒
 * 5. 通道 E（Sculta 3D 建模自触发）：仅顶层主会话生效；非 3D 会话零注入零写盘，
 *    通过显式 /sculta-3d、首轮硬表面/CAD 3D 建模意图（信号 A）或 .sculta 文件轨迹（信号 B）静默唤醒
 */

import { redactCredentialsDeep } from '../../core/privacy-redact.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readQuotaSamples } from '../../core/antigravity-db.mjs';
import { appendPendingSignal } from '../../core/friction-log.mjs';
import { isThirdPartyModel } from '../../core/models.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import {
  BLUEPRINT_STAGES,
  computeBlueprintHash,
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  getBlueprintDispatchWindow,
  getBlueprintBinding,
  readBlueprint,
  resolveWorkspaceHintFromPayload
} from '../../core/blueprint.mjs';
import { isV2Blueprint } from '../../core/blueprint-graph.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { countTranscriptCompactions, getRelayBinding, getTargetNextStage, readRelayState } from '../../core/relay.mjs';
import { hasUserDirective } from './escape-hatch.mjs';
import { liveSchedule } from '../../core/engineering-runtime.mjs';
import { observeEngineeringMetrics } from '../../core/engineering-metrics.mjs';
import { buildSwarmPlaybookAnchor } from './blueprint-guard.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  extractPathsFromTruncatedEdits,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  unwrapArray,
  unwrapBool,
  unwrapString
} from './live-verification-guard.mjs';
import {
  formatDailyReviewOverrideText,
  formatLiveVerificationOverrideText,
  formatSculta3dOverrideText,
  formatSwarmRoleTableText,
  formatUiCraftOverrideText,
  getDailyReviewMode,
  getLiveVerificationMode,
  getSculta3dMode,
  getUiCraftMode,
  hasEscapeHatch,
  isConversationInWindDown,
  isFrontendUiPath,
  isSculta3dPath
} from './helpers.mjs';

const NO_DELEGATION = /(?:单会话|单人完成|(?:禁(?:止)?|不要|不许|不得|不|别|勿|无需)\s*(?:派工|派人|分工|委派|开蜂群|(?:使用|用|开|启用|调用)?(?:子代理|子会话|蜂群|\s*\/swarm\b))|\b(?:no\s+(?:delegation|subagents?|swarm)|single[- ]session|do not delegate)\b)/i;
const UI_CRAFT_SLASH_RE = /(?:^|[\s(（【\[])\/ui-craft(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const SCULTA_SLASH_RE = /(?:^|[\s(（【\[])\/sculta(?:-3d)?(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const RIDE_DRAGON_SLASH_RE = /(?:^|[\s(（【\[])\/ride-dragon(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const RIDE_DRAGON_PHRASE_RE = /(?:骑龙|派给龙娘|codex\s*攻坚)/i;
const UI_CRAFT_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_PKG_JSON_BYTES = 256 * 1024;

const UI_READ_SINGLE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item'
]);

const UI_READ_MULTI_TOOLS = new Set([
  'read_files',
  'read_multiple_files',
  'mcp_agy-fast_fast_read_files',
  'fast_read_files',
  'mcp__agy-fast__fast_read_files'
]);

const UI_DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const UI_BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const UI_INTENT_ACTION_RE = /(?:做|改|修改|改造|重构|重写|加|新增|添加|写|编写|开发|实现|搭建|打造|优化|重做|修|修复|完善|打磨|升级|调整|美化|排版|设计|体检|精修|补齐|补全|换肤|适配|对齐|落地|\b(?:build|create|make|add|edit|update|fix|refactor|redesign|polish|optimize|style|implement|design|adjust|improve)\b)/i;
const UI_STRONG_OBJECT_RE = /(?:页面|界面|前端|组件|弹窗|模态框|对话框|抽屉|看板|大屏|样式|布局|交互|手感|丝滑|模板味|侧边栏|导航栏|动效|动画|暗黑模式|深色模式|主题色|企微|(?<![A-Za-z0-9_])(?:HUD|CSS|SCSS|Less|Vue|React|Svelte|Astro|Tailwind|PWA)(?![A-Za-z0-9_])|\.(?:tsx|jsx|vue|svelte|css|scss|sass|less)\b|\b(?:frontend|ui|ux|component|modal|drawer|dialog|sidebar|navbar|layout|styling|webpage)\b)/i;
const UI_CONTEXT_OBJECT_RE = /(?:列表|表格|筛选|表单|面板|导航|菜单|按钮|卡片|页签|标签页|工作台|控制台|仪表盘)/i;
const UI_NON_EDIT_DISCUSSION_RE = /(?:什么是|啥是|是什么|怎么看|怎么理解|如何评价|怎么评价|怎么写|如何写|怎么配|如何配置|怎么触发|如何触发|怎么判定|如何判定|讨论一下|探讨一下|聊一聊|聊聊|仅评估|只评估|先评估|仅分析|只分析|仅调研|只调研|是否可行|可行吗|要不要改|该不该|值不值得|停在方案|不要动手|先不动手|不动手|别写代码|不要写代码|别改代码|不要改代码|先不改|不改代码|\b(?:what\s+is|how\s+does|discuss|evaluate\s+only|read[- ]?only)\b)/i;
const UI_PURE_QUESTION_LEAD_RE = /^(?:请问|想问|问下|问一下|请教|为什么|如何|怎么|怎样|能否说明|能不能解释|解释一下|科普一下|介绍一下|介绍下|\s*what\s+|\s*why\s+|\s*how\s+)/i;
const UI_IMPERATIVE_DO_RE = /(?:帮我|给我|请帮|请直接|直接|动手|落地|立刻|马上|顺便帮我|帮着)/;
const UI_DOCS_HTML_RE = /(?:^|[\s`'"(（【\[/\\])docs[\\/][^\s`'"]*\.html?(?=$|[\s`'",.;:!?，。；：！？)）】\]])/i;
const UI_BACKEND_TECH_RE = /(?:后端|服务端|数据库|建表|存储过程|迁移脚本|后台服务|定时任务|单元测试|命令行|SqlSugar|EF\s*Core|Dapper|Controller|Repository|BackgroundService|OPC\s*UA|Modbus|\b(?:sql|plc|api|cli|tcp|udp|grpc|orm|redis|mysql|postgres|sqlite|dotnet)\b)/i;

const SCULTA_ACTION_RE = /(?:做|建|生成|建模|设计|修改|改造|调整|导出|渲染|出图|打样|画一个|画个|建一个|建个|做个|做一个|拼一个|转成|转换为|输出|切片|校验|检查|\b(?:build|create|make|model|generate|export|render|draw|design|edit|modify|inspect|lint|extrude|bevel)\b)/i;
const SCULTA_STRONG_OBJECT_RE = /(?:3D\s*模型|三维模型|3D\s*建模|三维建模|CAD\s*建模|参数化建模|实体建模|硬表面|机械件|结构件|机构件|法兰|齿轮|螺纹|水密网格|布尔运算|四视图|工程蓝图|\bsculta(?:-3d|-pipe)?\b|\.(?:sculta|forma)\b)/i;
const SCULTA_CONTEXT_PART_RE = /(?:支架|机架|壳体|外壳|箱体|载具)/i;
const SCULTA_3D_CONTEXT_RE = /(?:3D|三维|CAD|建模|模型|水密|布尔|四视图|蓝图|sculta|\.(?:sculta|forma|glb|stl|3mf|step|stp)\b)/i;
const SCULTA_EXPORT_FORMAT_RE = /(?:\.(?:glb|stl|3mf)\b|\b(?:glb|stl|3mf|step)\s*(?:模型|文件|导出|资产))/i;
const SCULTA_AMBIGUOUS_FORMAT_RE = /\.(?:step|stp|obj)\b/i;
const SCULTA_BUILD_OR_TEST_EXCLUDE_RE = /(?:编译|链接|linker|cmake|gcc|clang|msvc|msbuild|cargo|测试步骤|测试用例|工作流步骤|pipeline)/i;
const SCULTA_ENGINE_OR_ORGANIC_EXCLUDE_RE = /(?:shader|着色器|轨道控制|OrbitControls|Raycast|射线检测|骨骼动画|蒙皮|角色雕刻|生物雕刻|贴图烘焙|粒子系统|加载\s*(?:glb|gltf|模型)|材质球|MonoBehaviour|Update\s*\(|Three\.?js\s*(?:场景|相机|灯光|动画)|Unity\s*(?:脚本|场景|动画|碰撞))/i;
const SCULTA_BACKEND_EXCLUDE_RE = /(?:后端|服务端|数据库|建表|点位表|存储过程|调度状态机|后台服务|定时任务|单元测试|SqlSugar|EF\s*Core|Dapper|Controller|Repository|OPC\s*UA|Modbus|\b(?:sql|plc|wcs|wms|api|tcp|udp|grpc|orm|redis|mysql|postgres|sqlite|dotnet)\b)/i;

function stripCodeBlocksAndInlineCode(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

function stripFencedCodeBlocks(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ');
}

function hasFrontendPathToken(text) {
  return (String(text || '').match(/[A-Za-z0-9_.:\/\\-]+\.[A-Za-z0-9]+/g) || [])
    .some((tok) => isFrontendUiPath(tok));
}

/** 只识别当轮用户直接发出的协作指令，明确禁止派工优先。 */
export function hasSwarmSlashCommand(lastUserInput) {
  return hasUserDirective(lastUserInput, '/swarm', { veto: NO_DELEGATION });
}

function hasScultaPathToken(text) {
  return (String(text || '').match(/[A-Za-z0-9_.:\/\\-]+\.[A-Za-z0-9]+/g) || [])
    .some((tok) => isSculta3dPath(tok));
}

/**
 * 检测用户输入正文是否包含独立的 /sculta-3d 或 /sculta 斜杠指令
 */
export function hasSculta3dSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  return SCULTA_SLASH_RE.test(stripCodeBlocksAndInlineCode(lastUserInput));
}

/**
 * 检测用户输入是否命中猫猫骑龙（Channel F）显式触发信号
 */
export function hasRideDragonSignal(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const stripped = stripCodeBlocksAndInlineCode(lastUserInput);
  if (!stripped.trim()) return false;
  if (RIDE_DRAGON_SLASH_RE.test(stripped)) return true;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;
  return RIDE_DRAGON_PHRASE_RE.test(stripped);
}

/**
 * 判断用户输入（首轮 invocationNum === 0）是否表达了硬表面/CAD 3D 建模意图
 * - 排除纯讨论/问答/评估，排除纯引擎脚本（Shader/相机/加载器）与有机角色雕刻/蒙皮，避免非建模会话误唤醒
 */
export function hasSculta3dIntent(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const body = stripFencedCodeBlocks(lastUserInput).trim();
  const strippedBody = stripCodeBlocksAndInlineCode(lastUserInput).trim();
  if (!body || !strippedBody) return false;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;

  const hasScultaFile = hasScultaPathToken(body);
  // 含引擎脚本/着色器/骨骼雕刻词时（除非明确操作 .sculta 源文件）排除，防止"用 Three.js 给 sculta 导出的 model.glb 加 OrbitControls"误触发
  if (!hasScultaFile && SCULTA_ENGINE_OR_ORGANIC_EXCLUDE_RE.test(strippedBody)) {
    return false;
  }

  const hasExplicitSculta = /\bsculta(?:-3d|-pipe)?\b/i.test(strippedBody) || hasScultaFile;
  if (hasExplicitSculta && (SCULTA_ACTION_RE.test(strippedBody) || hasScultaFile)) {
    return true;
  }

  if (!SCULTA_ACTION_RE.test(strippedBody)) return false;

  const hasStrong3d = SCULTA_STRONG_OBJECT_RE.test(strippedBody);
  const hasContextPart = SCULTA_CONTEXT_PART_RE.test(strippedBody) && SCULTA_3D_CONTEXT_RE.test(body);
  const hasUnambiguousFormat = SCULTA_EXPORT_FORMAT_RE.test(body);
  const hasAmbiguousFormat = SCULTA_AMBIGUOUS_FORMAT_RE.test(body) && !SCULTA_BUILD_OR_TEST_EXCLUDE_RE.test(strippedBody);
  if (!hasStrong3d && !hasContextPart && !hasUnambiguousFormat && !hasAmbiguousFormat) return false;

  // 排除工业后端/WCS/SQL 语境（如"建一个机架点位表 SQL"、"修改 WCS 载具调度状态机"），除非带有强 3D 建模/格式信号
  if (SCULTA_BACKEND_EXCLUDE_RE.test(strippedBody) && !hasUnambiguousFormat && !/(?:3D|三维|CAD|水密|布尔|建模|四视图|sculta)/i.test(strippedBody)) {
    return false;
  }

  // 仅提到常见机械/工业词但无任何 3D/CAD/模型/导出格式上下文时防误判（如"修一下外壳样式 CSS"）
  if (!hasUnambiguousFormat && UI_STRONG_OBJECT_RE.test(strippedBody) && !/(?:3D|三维|CAD|水密|布尔|建模|四视图|蓝图)/i.test(strippedBody)) {
    return false;
  }

  return true;
}

/**
 * 检测用户输入正文是否包含独立的 /ui-craft 斜杠指令（先剥离代码块与行内反引号防讨论误触发）
 */
export function hasUiCraftSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  return UI_CRAFT_SLASH_RE.test(stripCodeBlocksAndInlineCode(lastUserInput));
}

function isReadOnlyDiscussionOrQuestion(lastUserInput) {
  const strippedBody = stripCodeBlocksAndInlineCode(String(lastUserInput || '')).trim();
  if (!strippedBody) return false;
  if (UI_NON_EDIT_DISCUSSION_RE.test(strippedBody)) return true;
  // 纯疑问句（如"如何优化 React 组件渲染？"）无动手指令时排除
  if (UI_PURE_QUESTION_LEAD_RE.test(strippedBody) && /[？?]\s*$/.test(strippedBody) && !UI_IMPERATIVE_DO_RE.test(strippedBody)) {
    return true;
  }
  return false;
}

/**
 * 判断用户输入（首轮 invocationNum === 0）是否表达了前端界面/交互改造意图
 * - 强对象词与动作词先剥离行内反引号防讨论误触发（同时保留反引号前端文件名的识别）
 * - 排除纯问答/讨论/仅评估等非动手请求，以及纯后端/PLC/SQL 无强前端信号请求
 */
export function hasFrontendUiIntent(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const body = stripFencedCodeBlocks(lastUserInput).trim();
  const strippedBody = stripCodeBlocksAndInlineCode(lastUserInput).trim();
  if (!body || !strippedBody) return false;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;

  const isDocsHtmlOnly = UI_DOCS_HTML_RE.test(body) &&
    !/(?:组件|弹窗|抽屉|Vue|React|企微|HUD|前端|侧边栏)/i.test(strippedBody);
  if (isDocsHtmlOnly) return false;

  if (!UI_INTENT_ACTION_RE.test(strippedBody)) return false;

  const hasStrongUi = UI_STRONG_OBJECT_RE.test(strippedBody);
  const hasContextUi = UI_CONTEXT_OBJECT_RE.test(strippedBody);
  const hasFrontendPath = hasFrontendPathToken(body);
  if (!hasStrongUi && !hasContextUi && !hasFrontendPath) return false;

  // 含明显后端/PLC/SQL 词且缺少强前端词（如"优化订单列表查询 SQL"）时，排除不误唤醒
  if (!hasStrongUi && !hasFrontendPath && UI_BACKEND_TECH_RE.test(strippedBody)) return false;

  return true;
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (
    envRoot &&
    (existsSync(join(envRoot, 'plugin.json')) || existsSync(join(envRoot, 'skills', 'ui-craft', 'SKILL.md')))
  ) {
    return envRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

/**
 * 解析 ui-craft 技能文档精确路径（正斜杠；优先插件根目录，兜底用户插件安装目录）
 */
export function resolveUiCraftSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/ui-craft/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'ui-craft', 'SKILL.md').replace(/\\/g, '/');
}

/**
 * 解析 sculta-3d 技能文档精确路径（正斜杠；优先插件根目录，兜底用户插件安装目录）
 */
export function resolveSculta3dSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/sculta-3d/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'sculta-3d', 'SKILL.md').replace(/\\/g, '/');
}

export function resolveRideDragonSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/ride-dragon/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'ride-dragon', 'SKILL.md').replace(/\\/g, '/');
}

export function resolveCatDragonCliPath() {
  const root = resolvePluginRootDir();
  const distCandidate = `${root}/dist/catdragon-cli.mjs`;
  if (existsSync(distCandidate)) return distCandidate;
  const srcCandidate = `${root}/src/cli/catdragon-cli.mjs`;
  if (existsSync(srcCandidate)) return srcCandidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'catdragon-cli.mjs').replace(/\\/g, '/');
}

function collectWorkspaceRoots(payload) {
  const raw = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) raw.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) {
    raw.push(payload.workspaceRoot.trim());
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    raw.push(payload.cwd.trim());
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    try {
      const abs = resolve(item);
      const key = abs.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (existsSync(abs)) out.push(abs);
      if (out.length >= 4) break;
    } catch {
      // 忽略无效工作区路径
    }
  }
  return out;
}

export function findProjectDesignSystemPath(workspaceRoots) {
  const candidates = [
    ['.tiangong', 'design-system.md'],
    ['DESIGN.md']
  ];
  for (const relParts of candidates) {
    for (const root of workspaceRoots || []) {
      try {
        const candidate = join(root, ...relParts);
        if (existsSync(candidate)) {
          return candidate.replace(/\\/g, '/');
        }
      } catch {
        // Fail-Open
      }
    }
  }
  return '';
}

function readRootPackageMeta(workspaceRoot) {
  try {
    const pkgPath = join(workspaceRoot, 'package.json');
    if (!existsSync(pkgPath)) return null;
    const st = statSync(pkgPath);
    if (!st.isFile() || st.size > MAX_PKG_JSON_BYTES) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 基于用户提示词、已读取前端路径与工作区根级配置轻量预判 4 套 Preset（零深层目录遍历）
 */
export function detectUiCraftPreset({ workspaceRoots = [], lastUserInput = '', matchedUiPaths = [] } = {}) {
  const promptAndPaths = `${String(lastUserInput || '')}\n${(matchedUiPaths || []).join('\n')}`;

  if (/(?:游戏|血条|小地图|背包|技能栏|局内|关卡|战斗界面|renderer\/|(?<![A-Za-z0-9_])(?:hud|phaser|pixi|three\.?js|unity|godot|ck3)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return '游戏HUD';
  }
  if (/(?:企微|企业微信|移动端|手机端|\bh5\b|\bpwa\b|底部导航|触控|mobile\/|(?<![A-Za-z0-9_])(?:wecom|wxwork|vant|nutui|taro|uni-app)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return '企微移动PWA';
  }
  if (/(?:ai\s*(?:工具|助手|对话|工作台)|控制台|调试台|对话流|提示词|token\s*看板|console\/|(?<![A-Za-z0-9_])(?:copilot|agent|llm|mcp|sidecar|devtools)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return 'AI工具与控制台';
  }
  if (/(?:b端|后台管理|管理后台|\b(?:erp|wms|wcs|mes|saas)\b|审批流|台账|(?<![A-Za-z0-9_])(?:workbench|backoffice|echarts)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return 'B端PC';
  }

  for (const root of workspaceRoots) {
    try {
      if (existsSync(join(root, 'project.godot')) || existsSync(join(root, 'ProjectSettings'))) {
        return '游戏HUD';
      }
    } catch {
      // Fail-Open
    }

    const pkg = readRootPackageMeta(root);
    if (pkg) {
      const deps = [
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {})
      ].join(' ').toLowerCase();
      const metaText = `${String(pkg.name || '')} ${String(pkg.description || '')} ${Array.isArray(pkg.keywords) ? pkg.keywords.join(' ') : ''}`.toLowerCase();

      if (/(?:phaser|pixi\.js|@pixi\/|three|babylonjs|kaboom|kaplay|excalibur|playcanvas|cocos)/i.test(deps) || /\b(?:game|hud|rpg|rts)\b/i.test(metaText)) {
        return '游戏HUD';
      }
      if (/(?:@wecom\/|wecom|wxwork|weixin-js-sdk|vant|@vant\/|nutui|@nutui\/|antd-mobile|tdesign-mobile|varlet|@tarojs\/|@dcloudio\/|vite-plugin-pwa|workbox)/i.test(deps) || /\b(?:wecom|wxwork|pwa|mobile|h5)\b/i.test(metaText)) {
        return '企微移动PWA';
      }
      if (/(?:@anthropic-ai\/|@google\/genai|@google\/generative-ai|openai|@ai-sdk\/|langchain|@modelcontextprotocol\/|monaco-editor|xterm|reactflow|@xyflow\/)/i.test(deps) || /\b(?:ai|agent|copilot|assistant|llm|mcp|devtools|console|sidecar)\b/i.test(metaText)) {
        return 'AI工具与控制台';
      }
      if (/(?:antd|@ant-design\/|element-plus|element-ui|naive-ui|@arco-design\/|tdesign-vue|tdesign-react|vuetify|quasar|vxe-table|@tanstack\/react-table|ag-grid|echarts)/i.test(deps) || /\b(?:admin|erp|wms|wcs|mes|crm|oa|dashboard|backoffice|workbench)\b/i.test(metaText)) {
        return 'B端PC';
      }
    }

    try {
      if (existsSync(join(root, 'manifest.webmanifest'))) {
        return '企微移动PWA';
      }
      if (existsSync(join(root, 'mcp_config.json'))) {
        return 'AI工具与控制台';
      }
    } catch {
      // Fail-Open
    }
  }

  return 'B端PC';
}

function resolveMaybeRelativePath(rawPath, cwd) {
  const p = String(rawPath || '').trim();
  if (!p) return '';
  if (cwd && !/^[A-Za-z]:[\\/]|^\//.test(p)) {
    return `${cwd.replace(/[\\/]+$/, '')}/${p}`;
  }
  return p;
}

function collectPathsFromMultiReadArgs(args) {
  const out = [];
  const cwd = unwrapString(args.cwd);
  const rawList = unwrapArray(args.paths ?? args.files ?? args.Paths ?? args.Files);
  for (const item of rawList) {
    if (typeof item === 'string') {
      const p = unwrapString(item);
      if (p) out.push(resolveMaybeRelativePath(p, cwd));
    } else if (item && typeof item === 'object') {
      const p = unwrapString(item.path ?? item.Path ?? item.filePath ?? item.AbsolutePath);
      if (p) out.push(resolveMaybeRelativePath(p, cwd));
    }
  }
  const single = unwrapString(args.Path ?? args.path ?? args.AbsolutePath ?? args.filePath ?? args.file_path);
  if (single) out.push(resolveMaybeRelativePath(single, cwd));
  return out;
}

export function extractMatchedPathsFromToolCall(toolName, rawArgs, pathPredicate) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const matched = [];
  let hasWrite = false;
  let hasTruncatedBatchEdit = false;

  if (UI_READ_SINGLE_TOOLS.has(lower) || UI_DIRECT_WRITE_TOOLS.has(lower)) {
    const cwd = unwrapString(args.cwd);
    const p = unwrapString(
      args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? args.File ?? args.file ?? args.file_path ?? args.filePath
    );
    const full = resolveMaybeRelativePath(p, cwd);
    if (full && pathPredicate(full)) {
      matched.push(full);
      if (UI_DIRECT_WRITE_TOOLS.has(lower)) hasWrite = true;
    }
    return { matched, hasWrite, hasTruncatedBatchEdit };
  }

  if (UI_READ_MULTI_TOOLS.has(lower)) {
    for (const p of collectPathsFromMultiReadArgs(args)) {
      if (pathPredicate(p)) matched.push(p);
    }
    return { matched, hasWrite: false, hasTruncatedBatchEdit };
  }

  if (UI_BATCH_EDIT_TOOLS.has(lower)) {
    if (unwrapBool(args.dryRun)) return { matched, hasWrite: false, hasTruncatedBatchEdit };
    const cwd = unwrapString(args.cwd);
    const edits = unwrapArray(args.edits);
    if (edits.length > 0) {
      for (const item of edits) {
        if (!item || typeof item !== 'object') continue;
        const p = unwrapString(item.path ?? item.Path ?? item.filePath);
        const full = resolveMaybeRelativePath(p, cwd);
        if (full && pathPredicate(full)) matched.push(full);
      }
      hasWrite = matched.length > 0;
    } else if (typeof args.edits === 'string' && args.edits.trim()) {
      const parsed = extractPathsFromTruncatedEdits(args.edits, cwd);
      if (parsed.length > 0) {
        for (const p of parsed) {
          if (pathPredicate(p)) matched.push(p);
        }
        hasWrite = matched.length > 0;
      } else {
        hasTruncatedBatchEdit = true;
      }
    }
    return { matched, hasWrite, hasTruncatedBatchEdit };
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName);
    const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);
    if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
      if (!unwrapBool(innerArgs.dryRun)) {
        const cwd = unwrapString(innerArgs.cwd);
        for (const item of unwrapArray(innerArgs.edits)) {
          const p = unwrapString(item?.path ?? item?.Path ?? item?.filePath);
          const full = resolveMaybeRelativePath(p, cwd);
          if (full && pathPredicate(full)) matched.push(full);
        }
        hasWrite = matched.length > 0;
      }
    } else if (/^(?:(?:fast_)?read_files?|read_file|view_file)$/i.test(innerTool)) {
      for (const p of collectPathsFromMultiReadArgs(innerArgs)) {
        if (pathPredicate(p)) matched.push(p);
      }
    }
  }

  return { matched, hasWrite, hasTruncatedBatchEdit };
}

function readCurrentTurnEntries(payload, ctx) {
  try {
    const transcriptPath = resolveTranscriptPath(payload, { appDataDir: ctx?.appDataDir });
    if (!transcriptPath) return [];
    const entries = readTranscriptTailEntries(transcriptPath, UI_CRAFT_TRANSCRIPT_TAIL_BYTES);
    if (entries.length === 0) return [];
    let lastUserIdx = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    return lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  } catch {
    return [];
  }
}

/**
 * 信号 B：基于当轮 transcript 尾部（复用已读条目避免重复 IO），检测本轮是否读/写了命中 pathPredicate 的文件
 */
function detectTurnFileTrailFromEntries(turnEntries, pathPredicate) {
  try {
    if (!Array.isArray(turnEntries) || turnEntries.length === 0) return { matched: [], hasWrite: false };
    const matched = [];
    const seen = new Set();
    let hasWrite = false;
    let pendingTruncatedBatchEdits = 0;

    const pushPath = (p) => {
      const key = String(p || '').replace(/\\/g, '/').toLowerCase();
      if (!key || seen.has(key)) return;
      seen.add(key);
      if (matched.length < 12) matched.push(p);
    };

    for (const entry of turnEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const typeUpper = String(entry.type || '').toUpperCase();

      if (
        pendingTruncatedBatchEdits > 0 &&
        typeUpper === 'GENERIC' &&
        typeof entry.content === 'string' &&
        entry.content.includes('Applied edits to ')
      ) {
        pendingTruncatedBatchEdits -= 1;
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          if (pathPredicate(p)) {
            pushPath(p);
            hasWrite = true;
          }
        }
        continue;
      }

      if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object' || !tc.name) continue;
        const res = extractMatchedPathsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input, pathPredicate);
        if (res.hasTruncatedBatchEdit) pendingTruncatedBatchEdits += 1;
        if (res.hasWrite) hasWrite = true;
        for (const p of res.matched) {
          pushPath(p);
        }
      }
    }
    return { matched, hasWrite };
  } catch {
    return { matched: [], hasWrite: false };
  }
}

function isLowQuotaProtectedForUiCraft(conversationId, ctx, lastUserInput, quotaSnapshot = null, modelName = '') {
  try {
    const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
    const qg = settings?.modules?.quotaGuard;
    if (!qg?.quota?.enabled) return false;
    if (hasEscapeHatch(lastUserInput, '#continue')) return false;
    const quota = quotaSnapshot ?? readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    const isByokExempt = Boolean(quota?.byok?.active) && !isThirdPartyModel(String(modelName || ''));
    if (isByokExempt) return false;
    return isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true });
  } catch {
    return false;
  }
}

// 必须先有本地绑定，再定点读取计划。普通空闲会话不探测或迁移工作区文件。
function matchesWorkspace(binding, payload) {
  if (!binding?.workspaceRoot) return false;
  const paths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const roots = paths.filter(p => typeof p === 'string' && p.trim());
  if (payload.workspaceRoot) roots.push(payload.workspaceRoot);
  if (!roots.length && payload.cwd) roots.push(payload.cwd);
  return !roots.length || roots.some(p => relative(binding.workspaceRoot, p) === '');
}

function ownsPlan(plan, binding, rootId) {
  return plan && (!plan.activeConversationId || plan.activeConversationId === rootId) &&
    (!plan.workspaceRoot || relative(binding.workspaceRoot, plan.workspaceRoot) === '');
}

/** 注入和日常审查共用同一份归属判定；待确认、暂停可提示，不代表接管。 */
export function resolveBoundActiveBlueprint(rootId, payload, ctx) {
  try {
    const binding = getBlueprintBinding(rootId, ctx);
    if (!matchesWorkspace(binding, payload)) return null;
    const bp = readBlueprint(binding.blueprintPath);
    if (!ownsPlan(bp, binding, rootId) || !['ready', 'executing', 'needs_confirmation'].includes(bp.status)) return null;
    if (bp.orchestration && bp.activeConversationId !== rootId) return null;
    return bp;
  } catch {
    return null;
  }
}

function resolveActiveSwarmRelay(rootId, payload, ctx) {
  try {
    if (ctx.settings.modules.quotaGuard.sessionRelay?.enabled === false) return null;
    const binding = getRelayBinding(rootId, ctx);
    if (!matchesWorkspace(binding, payload)) return null;
    const rs = readRelayState(binding.statePath);
    if (!ownsPlan(rs, binding, rootId) || !rs.enabled || rs.hardStopped || rs.mode !== 'swarm') return null;
    const stage = getTargetNextStage(rs);
    if (!stage || (stage.conversationId && stage.conversationId !== rootId)) return null;
    return { path: binding.statePath, root: rs.rootConversationId, hop: rs.hopCount, id: stage.id, status: stage.status };
  } catch {
    return null;
  }
}

function collectBlueprintFrontendScopes(bp) {
  const scopes = [];
  if (!bp || !Array.isArray(bp.phases)) return scopes;
  for (const phase of bp.phases) {
    const waves = phase?.stages?.build?.waves;
    if (!Array.isArray(waves)) continue;
    for (const wave of waves) {
      const slices = wave?.slices;
      if (!Array.isArray(slices)) continue;
      for (const slice of slices) {
        if (!Array.isArray(slice?.writeScopes)) continue;
        for (const s of slice.writeScopes) {
          if (isFrontendUiPath(s)) scopes.push(s);
        }
      }
    }
  }
  return scopes;
}

function buildUiCraftInjectText({
  skillPath,
  preset,
  designSystemPath = '',
  signal = 'intent',
  compacted = false
}) {
  const signalLabels = {
    command: '显式指令 /ui-craft',
    intent: '前端意图',
    file_trail: '前端文件轨迹',
    compaction: '压缩恢复'
  };
  const header = compacted
    ? `【天工压缩后锚点重注·UI Craft】（推荐 Preset：${preset}）前端交互工艺规范请按需 read_file：${skillPath}`
    : `【天工 UI Craft 唤醒】（信号：${signalLabels[signal] || '自动唤醒'} | 推荐 Preset：${preset}）前端交互工艺规范请按需 read_file：${skillPath}`;
  const lines = [header];
  if (designSystemPath) {
    lines.push(`- 项目设计系统（优先遵循）：${designSystemPath}`);
  }
  lines.push(
    `- 技能分工：基础交互原语/间距层级/状态反馈按 ui-craft（${preset}）直接落地；复杂原生 Web API 按需查 modern-web-guidance。`,
    '- 如本轮仅做纯后端逻辑或临时跳过前端工艺提示，请在消息中附带 #skip-ui-craft。'
  );
  return lines.join('\n');
}

function buildSculta3dInjectText({
  skillPath,
  signal = 'intent',
  compacted = false
}) {
  const signalLabels = {
    command: '显式指令 /sculta-3d',
    intent: '3D 建模意图',
    file_trail: '.sculta 文件轨迹',
    compaction: '压缩恢复'
  };
  const header = compacted
    ? `【天工压缩后锚点重注·Sculta 3D】无头 3D 硬表面建模规范请按需 read_file：${skillPath}`
    : `【天工 Sculta 3D 唤醒】（信号：${signalLabels[signal] || '自动唤醒'}）无头 3D 硬表面建模规范请按需 read_file：${skillPath}`;
  return [
    header,
    '- 调用方式：优先使用本机原生 `sculta`，未安装则直接运行 `npx -y sculta-3d`（首次建模先跑 `spec` 获取当前语法，导出加 `--strict --critique --scene` 并 `--render` 出图验收）。',
    '- 边界：硬表面/CAD 机械件/参数化装配体与 `.glb/.step/.stl/.3mf` 原型优先走 Sculta；有机角色雕刻或骨骼蒙皮动画退回 Blender（单次跳过请附带 #skip-3d）。'
  ].join('\n');
}

function hashText(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function resolveSafeWorkspaceHash(payload) {
  try {
    const hint = resolveWorkspaceHintFromPayload(payload);
    if (!hint) return '';
    return workspaceHash(hint, { requireExists: false });
  } catch {
    return '';
  }
}

function recordOnDemandInjectSignal(settings, { channel, signal, conversationId, wsHash, dataDir, now }) {
  try {
    const evo = settings?.modules?.quotaGuard?.evolution;
    if (evo?.enabled === false || evo?.frictionCollectionEnabled === false) return;
    appendPendingSignal({
      type: 'inject',
      signalType: 'inject',
      channel,
      conversationId,
      workspaceHash: wsHash,
      target: channel,
      fingerprint: `${channel}:${signal}`,
      payload: { channel, signal },
      ts: now
    }, { dataDir });
  } catch {
    // 注入结果回采严格 Fail-Open，绝不阻断按需注入
  }
}

/**
 * 评估本轮 PreInvocation 是否需要按需注入 Swarm 实时配表或实机流程验证非默认覆写声明
 */
export function evaluateOnDemandConfigInject(payload, ctx, { getHierarchy, quotaSnapshot = null } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  const crd = settings?.modules?.catRideDragon;
  const dragonAutoInject = Boolean(crd?.enabled && crd?.autoInjectEnabled);
  if (!settings?.enabled || (!qg?.enabled && !dragonAutoInject)) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  const isChild = Boolean(hierarchy?.self?.isChild);
  const isMonitor = Boolean(hierarchy?.self?.isMonitor);
  const isNarrator = Boolean(hierarchy?.self?.isNarrator);
  const selfKind = String(hierarchy?.self?.kind || '');
  const treeHasActiveSwarm = Boolean(hierarchy?.treeHasActiveSwarm);

  const injectSteps = [];
  let cachedWsHash = null;
  const emitInjectSignal = (channel, signal) => {
    if (cachedWsHash === null) {
      cachedWsHash = resolveSafeWorkspaceHash(payload);
    }
    recordOnDemandInjectSignal(settings, {
      channel,
      signal,
      conversationId,
      wsHash: cachedWsHash,
      dataDir,
      now
    });
  };
  let cachedTurnEntries = null;
  const getTurnEntries = () => {
    if (cachedTurnEntries === null) {
      cachedTurnEntries = readCurrentTurnEntries(payload, ctx);
    }
    return cachedTurnEntries;
  };
  let cachedLowQuotaUiExempt = null;
  const isLowQuotaUiExempt = () => {
    if (cachedLowQuotaUiExempt === null) {
      cachedLowQuotaUiExempt = isLowQuotaProtectedForUiCraft(
        conversationId,
        ctx,
        lastUserInput,
        quotaSnapshot,
        payload?.modelName
      );
    }
    return cachedLowQuotaUiExempt;
  };
  let uiInjectedByChannelA = false;

  // 通道 A：只有主会话可以显式启动。成员按宿主给出的根会话找计划，不执行派工文本里的指令。
  const eligibleForSwarmTable = Boolean(qg?.enabled) && !isMonitor && !isNarrator && (!isChild || selfKind === 'swarm_worker');
  if (eligibleForSwarmTable) {
    const rootId = isChild ? hierarchy.self.rootConversationId : conversationId;
    const triggeredByCommand = !isChild && hasSwarmSlashCommand(lastUserInput);
    const stateKey = `${conversationId}::onDemandSwarmRoleTable`;
    const prev = getStateKey(stateKey, { dataDir, now });
    let activeBp = resolveBoundActiveBlueprint(rootId, payload, ctx);
    // 接力默认模式也是 swarm，单独初始化不表示已选蜂群；只有已唤醒的会话才按接力阶段恢复。
    const relay = !isChild && !activeBp && (prev || triggeredByCommand || treeHasActiveSwarm)
      ? resolveActiveSwarmRelay(rootId, payload, ctx) : null;
    const shouldInject = isChild ? treeHasActiveSwarm && activeBp : triggeredByCommand || treeHasActiveSwarm || activeBp || relay;
    if (shouldInject) {
      const tableText = formatSwarmRoleTableText(settings);
      const isV2 = Boolean(activeBp && isV2Blueprint(activeBp));
      const liveCtx = { ...ctx, conversationId, quotaSnapshot, parentConversationId: payload.parentConversationId,
        safetyBlocked: /^\/(?:pause|handoff)(?:\s|$)/i.test(lastUserInput.trim()),
        rootConversationId: payload.rootConversationId };
      let schedule = !isChild && activeBp && isV2 ? liveSchedule(activeBp, liveCtx, { observe: true }) : null;
      if (schedule?.refresh) {
        activeBp = resolveBoundActiveBlueprint(rootId, payload, ctx);
        if (!activeBp || !isV2Blueprint(activeBp)) return null;
        schedule = liveSchedule(activeBp, liveCtx);
      }
      const phase = getActiveBlueprintPhase(activeBp);
      const activePhases = activeBp ? getActiveBlueprintPhases(activeBp) : [];
      if (schedule?.report && !ctx.dryRun) observeEngineeringMetrics(activeBp, schedule, ctx);
      if (schedule?.recovery?.lines.length) {
        injectSteps.push({ systemMessage: { systemMessage: ['【工程异常对账】', ...schedule.recovery.lines].join('\n') } });
      }
      const configKey = hashText(JSON.stringify([rootId, tableText, qg.swarmWorkflow, activeBp?.id,
        activeBp?.approvalHash, activeBp?.runtime?.generation, activeBp?.status, activeBp?.paused]));
      const role = isChild ? `工程成员 ${hierarchy.self.agentName || ''}（仅按分工执行，不接管主会话）` : '主规划者';
      // 不使用 updatedAt、活跃人数等易变噪声。子成员仅按本会话归属与代际去重，不注入全图与完整角色表。
      const fingerprint = isChild
        ? hashText(JSON.stringify([
            rootId,
            role,
            activeBp && [activeBp.workspaceRoot, activeBp.id, activeBp.paused, activeBp.status, activeBp.runtime?.generation || 1]
          ]))
        : hashText(JSON.stringify([
            rootId, role, tableText, qg.swarmWorkflow, relay,
            activeBp && [
              activeBp.workspaceRoot,
              activeBp.id,
              computeBlueprintHash(activeBp),
              activeBp.paused,
              activeBp.status,
              activeBp.relay.linked,
              isV2 ? (activeBp.runtime?.generation || 1) : 1,
              isV2 ? Boolean(activeBp.runtime?.coordinatorWriteLocked) : false,
              isV2
                ? activePhases.map(p => [p.id, p.status, BLUEPRINT_STAGES.map(k => p.stages[k]?.status)])
                : [phase?.id, phase?.status, BLUEPRINT_STAGES.map(key => phase?.stages[key]?.status)],
              isV2
                ? [schedule.ready.map(s => s.id), schedule.inProgress.map(s => s.id), schedule.inReview.map(s => [s.id, s.evidence?.outputDigest, s.evidence?.invalidated]), schedule.blocked.map(b => [b.id, b.blockedBy.map(x => [x.kind, x.nextTrigger])]),
                  schedule.batch?.map(s => s.id), schedule.report?.lines, schedule.policy?.budget?.level,
                  schedule.recovery?.items.map(item => [item.sliceId,item.kind])]
                : getBlueprintDispatchWindow(activeBp).map(s => s.id)
            ]
          ]));
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
      const compactedSinceLastInject = Boolean(prev) && compactionCount > Number(prev.compactionCount || 0);
      if (!prev || prev.fingerprint !== fingerprint || compactedSinceLastInject) {
        const playbookAnchor = buildSwarmPlaybookAnchor(payload, ctx, activeBp, {
          isChild,
          agentName: hierarchy?.self?.agentName || '', schedule
        });
        const roleLine = `- 当前角色：${role}${relay ? ` | 接力阶段：${relay.id} (${relay.status})` : ''}`;
        let uiHintLine = '';
        if (
          !isChild &&
          qg?.uiCraft?.enabled !== false &&
          qg?.uiCraft?.autoInjectEnabled !== false &&
          !hasEscapeHatch(lastUserInput, '#skip-ui-craft')
        ) {
          const uiScopes = collectBlueprintFrontendScopes(activeBp);
          if (uiScopes.length > 0 && !isLowQuotaUiExempt()) {
            const uiCraftPath = resolveUiCraftSkillPath();
            const preset = detectUiCraftPreset({
              workspaceRoots: collectWorkspaceRoots(payload),
              lastUserInput,
              matchedUiPaths: uiScopes
            });
            uiHintLine = `\n- 前端切片工艺规范（UI Craft，按需 read_file，推荐 Preset：${preset}）：${uiCraftPath}`;
            uiInjectedByChannelA = true;
            const uiKey = `${conversationId}::onDemandUiCraft`;
            markStateKey(uiKey, { preset, signal: 'swarm_blueprint', compactionCount, injectedAt: now }, { dataDir, now });
          }
        }
        const deltaOnly = schedule?.report && !compactedSinceLastInject && prev?.configKey === configKey;
        const combinedText = deltaOnly ? ['【工程调度变化】', ...schedule.report.lines,
          ...(schedule.reading?.selected.length ? ['当前资料：' + schedule.reading.selected.join('、')] : []),
          '按最新候选补齐允许的并行任务，待审先核证；占用、暂停和配额限制优先。'].join('\n') : isChild
          ? playbookAnchor
          : [tableText, roleLine, '', playbookAnchor + uiHintLine,
              ...(schedule?.experience?.length ? ['【同项目历史，非授权】', ...schedule.experience] : [])].join('\n');
        markStateKey(stateKey, { fingerprint, compactionCount, configKey }, { dataDir, now });
        const prefixNotice = compactedSinceLastInject
          ? `【天工压缩后锚点重注】检测到本会话已触发第 ${compactionCount} 次上下文压缩，重新注入${isChild ? '工程成员执行边界' : '编排配表、施工手册与蓝图路径'}：\n`
          : '';
        injectSteps.push({
          systemMessage: {
            systemMessage: `${prefixNotice}${combinedText}`
          }
        });
        const swarmSignal = compactedSinceLastInject
          ? 'compaction'
          : (prev
              ? 'config_update'
              : (triggeredByCommand ? 'command' : (treeHasActiveSwarm ? 'active_swarm' : 'blueprint')));
        emitInjectSignal('swarm_playbook', swarmSignal);
      }
    }
  }

  // 通道 B：实机流程验证非默认开关覆写声明（仅顶层主会话；默认开启态零注入、零写盘）
  if (qg?.enabled && !isChild) {
    const mode = getLiveVerificationMode(settings);
    const stateKey = `${conversationId}::onDemandLiveVerifyMode`;
    const prev = getStateKey(stateKey, { dataDir, now });
    const prevMode = typeof prev?.mode === 'string' ? prev.mode : '';

    if (mode !== 'default') {
      if (prevMode !== mode) {
        const overrideText = formatLiveVerificationOverrideText(settings);
        if (overrideText) {
          markStateKey(stateKey, { mode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevMode && prevMode !== 'default') {
      // 会话中途由关闭/仅引导重新恢复默认开启态时，补发 1 行恢复声明
      markStateKey(stateKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】实机流程验证: 已恢复开启（含 Stop 兜底门禁；按常驻规则第 7 节执行，单次跳过 #skip-verify）。'
        }
      });
    }
  }

  // 通道 C：日常代码审查护卫非默认开关覆写声明（仅顶层主会话；默认双出口开启态零注入、零写盘）
  if (qg?.enabled && !isChild) {
    const drMode = getDailyReviewMode(settings);
    const drKey = `${conversationId}::onDemandDailyReviewMode`;
    const prevDr = getStateKey(drKey, { dataDir, now });
    const prevDrMode = typeof prevDr?.mode === 'string' ? prevDr.mode : '';

    if (drMode !== 'default') {
      if (prevDrMode !== drMode) {
        const overrideText = formatDailyReviewOverrideText(settings);
        if (overrideText) {
          markStateKey(drKey, { mode: drMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevDrMode && prevDrMode !== 'default') {
      markStateKey(drKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】日常代码审查护卫: 已恢复开启（含 git commit 与 Stop 双出口审查门禁，单次跳过 #skip-review）。'
        }
      });
    }
  }

  // 通道 D：前端交互工艺（UI Craft）非默认开关覆写声明 + 零感知双信号自动唤醒（仅顶层主会话；覆写声明对齐通道 B/C，自动唤醒受低配额豁免）
  if (qg?.enabled && !isChild) {
    const ucMode = getUiCraftMode(settings);
    const ucModeKey = `${conversationId}::onDemandUiCraftMode`;
    const prevUcModeRec = getStateKey(ucModeKey, { dataDir, now });
    const prevUcMode = typeof prevUcModeRec?.mode === 'string' ? prevUcModeRec.mode : '';

    if (ucMode !== 'default') {
      if (prevUcMode !== ucMode) {
        const overrideText = formatUiCraftOverrideText(settings);
        if (overrideText) {
          markStateKey(ucModeKey, { mode: ucMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevUcMode && prevUcMode !== 'default') {
      markStateKey(ucModeKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】前端交互工艺护卫（UI Craft）: 已恢复开启（含 PreInvocation 自动唤醒与前端静态扫描并轨，单次跳过 #skip-ui-craft）。'
        }
      });
    }

    const uc = qg?.uiCraft;
    if (
      !uiInjectedByChannelA &&
      uc?.enabled !== false &&
      uc?.autoInjectEnabled !== false &&
      !hasEscapeHatch(lastUserInput, '#skip-ui-craft')
    ) {
      const uiKey = `${conversationId}::onDemandUiCraft`;
      const prevUi = getStateKey(uiKey, { dataDir, now });
      const invNum = Number(payload?.invocationNum);
      const triggeredByCommand = hasUiCraftSlashCommand(lastUserInput);
      const triggeredByIntent = invNum === 0 && hasFrontendUiIntent(lastUserInput);

      let shouldInjectUi = false;
      let compacted = false;
      let signal = '';
      let matchedPaths = [];
      let compactionCount = 0;

      if (!prevUi) {
        if (triggeredByCommand) {
          shouldInjectUi = true;
          signal = 'command';
        } else if (triggeredByIntent) {
          shouldInjectUi = true;
          signal = 'intent';
        } else if (Number.isFinite(invNum) && invNum >= 1) {
          const trail = detectTurnFileTrailFromEntries(getTurnEntries(), isFrontendUiPath);
          // 信号 B 收紧：仅存在前端写操作时唤醒，纯只读（read_file/view_file/read_files/fast_read_files）零唤醒
          if (trail.matched.length > 0 && trail.hasWrite) {
            matchedPaths = trail.matched;
            shouldInjectUi = true;
            signal = 'file_trail';
          }
        }
      } else if (!isLowQuotaUiExempt()) {
        compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        if (compactionCount > Number(prevUi?.compactionCount || 0)) {
          const trail = Number.isFinite(invNum) && invNum >= 1
            ? detectTurnFileTrailFromEntries(getTurnEntries(), isFrontendUiPath)
            : { matched: [], hasWrite: false };
          const allowFileTrail = trail.matched.length > 0 && trail.hasWrite;
          matchedPaths = allowFileTrail ? trail.matched : [];
          const hasExplicitSignal = triggeredByCommand || triggeredByIntent || allowFileTrail;
          const startedByCommand = prevUi?.signal === 'command';
          if (hasExplicitSignal || startedByCommand) {
            shouldInjectUi = true;
            compacted = true;
            signal = triggeredByCommand
              ? 'command'
              : (triggeredByIntent ? 'intent' : (allowFileTrail ? 'file_trail' : 'compaction'));
          }
        }
      }

      if (shouldInjectUi && !isLowQuotaUiExempt()) {
        if (!prevUi) {
          compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        }
        const workspaceRoots = collectWorkspaceRoots(payload);
        const preset = signal !== 'compaction' || !prevUi?.preset
          ? detectUiCraftPreset({ workspaceRoots, lastUserInput, matchedUiPaths: matchedPaths })
          : String(prevUi.preset);
        const designSystemPath = findProjectDesignSystemPath(workspaceRoots);
        const skillPath = resolveUiCraftSkillPath();
        markStateKey(uiKey, { preset, signal, compactionCount, injectedAt: now }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: buildUiCraftInjectText({
              skillPath,
              preset,
              designSystemPath,
              signal,
              compacted
            })
          }
        });
        emitInjectSignal('ui_craft', signal);
      }
    }
  }

  // 通道 E：Sculta 3D 无头建模非默认开关覆写声明 + 零感知双信号自动唤醒（仅顶层主会话；非 3D 会话零注入零写盘）
  if (qg?.enabled && !isChild) {
    const s3dMode = getSculta3dMode(settings);
    const s3dModeKey = `${conversationId}::onDemandSculta3dMode`;
    const prevS3dModeRec = getStateKey(s3dModeKey, { dataDir, now });
    const prevS3dMode = typeof prevS3dModeRec?.mode === 'string' ? prevS3dModeRec.mode : '';

    if (s3dMode !== 'default') {
      if (prevS3dMode !== s3dMode) {
        const overrideText = formatSculta3dOverrideText(settings);
        if (overrideText) {
          markStateKey(s3dModeKey, { mode: s3dMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevS3dMode && prevS3dMode !== 'default') {
      markStateKey(s3dModeKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】Sculta 3D 建模自触发: 已恢复开启（检测到 3D 硬表面建模意图或 .sculta 文件时自动唤醒，单次跳过 #skip-3d）。'
        }
      });
    }

    const s3d = qg?.sculta3d;
    if (
      s3d?.enabled !== false &&
      s3d?.autoInjectEnabled !== false &&
      !hasEscapeHatch(lastUserInput, '#skip-3d')
    ) {
      const s3dKey = `${conversationId}::onDemandSculta3d`;
      const prevS3d = getStateKey(s3dKey, { dataDir, now });
      const invNum = Number(payload?.invocationNum);
      const triggeredByCommand = hasSculta3dSlashCommand(lastUserInput);
      const triggeredByIntent = invNum === 0 && hasSculta3dIntent(lastUserInput);

      let shouldInject3d = false;
      let compacted = false;
      let signal = '';
      let compactionCount = 0;

      if (!prevS3d) {
        if (triggeredByCommand) {
          shouldInject3d = true;
          signal = 'command';
        } else if (triggeredByIntent) {
          shouldInject3d = true;
          signal = 'intent';
        } else if (Number.isFinite(invNum) && invNum >= 1) {
          const trail = detectTurnFileTrailFromEntries(getTurnEntries(), isSculta3dPath);
          const allowFileTrail = trail.matched.length > 0 &&
            (trail.hasWrite || !isReadOnlyDiscussionOrQuestion(lastUserInput));
          if (allowFileTrail) {
            shouldInject3d = true;
            signal = 'file_trail';
          }
        }
      } else if (!isLowQuotaUiExempt()) {
        compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        if (compactionCount > Number(prevS3d?.compactionCount || 0)) {
          const trail = Number.isFinite(invNum) && invNum >= 1
            ? detectTurnFileTrailFromEntries(getTurnEntries(), isSculta3dPath)
            : { matched: [], hasWrite: false };
          const allowFileTrail = trail.matched.length > 0 &&
            (trail.hasWrite || !isReadOnlyDiscussionOrQuestion(lastUserInput));
          const hasExplicitSignal = triggeredByCommand || triggeredByIntent || allowFileTrail;
          const strippedForCompaction = stripCodeBlocksAndInlineCode(lastUserInput).trim();
          const isPureNon3dTurn = isReadOnlyDiscussionOrQuestion(lastUserInput) ||
            (SCULTA_BACKEND_EXCLUDE_RE.test(strippedForCompaction) && !SCULTA_3D_CONTEXT_RE.test(lastUserInput));
          if (hasExplicitSignal || !isPureNon3dTurn) {
            shouldInject3d = true;
            compacted = true;
            signal = triggeredByCommand
              ? 'command'
              : (triggeredByIntent ? 'intent' : (allowFileTrail ? 'file_trail' : 'compaction'));
          }
        }
      }

      if (shouldInject3d && !isLowQuotaUiExempt()) {
        if (!prevS3d) {
          compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        }
        const skillPath = resolveSculta3dSkillPath();
        markStateKey(s3dKey, { signal, compactionCount, injectedAt: now }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: buildSculta3dInjectText({
              skillPath,
              signal,
              compacted
            })
          }
        });
        emitInjectSignal('sculta_3d', signal);
      }
    }
  }

  // 通道 F：猫猫骑龙（Codex 外部攻坚）按需唤醒（默认关闭；仅 enabled && autoInjectEnabled 且命中显式信号时注入 1 句锚点）
  if (!isChild && !isMonitor && !isNarrator && crd?.enabled === true && crd?.autoInjectEnabled === true) {
    if (hasRideDragonSignal(lastUserInput)) {
      const dragonKey = `${conversationId}::onDemandRideDragon`;
      const prevDragon = getStateKey(dragonKey, { dataDir, now });
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
      if (!prevDragon || compactionCount > Number(prevDragon.compactionCount || 0)) {
        const skillPath = resolveRideDragonSkillPath();
        const cliPath = resolveCatDragonCliPath();
        markStateKey(dragonKey, { compactionCount, injectedAt: now }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: `【天工猫猫骑龙唤醒】请按需 read_file 规范 ${skillPath}，经确定性 CLI（node "${cliPath}"）冻结 TaskContract 并调度 Codex 执行与审改闭环（单次跳过未审结门禁可用 #skip-dragon-guard）。`
          }
        });
        emitInjectSignal('cat_ride_dragon', 'explicit_signal');
      }
    }
  }

  if (!injectSteps.length) return null;
  const prepare = ctx.prepareInjection || ((step) => redactCredentialsDeep(step).value);
  return { injectSteps: injectSteps.map(prepare) };
}
