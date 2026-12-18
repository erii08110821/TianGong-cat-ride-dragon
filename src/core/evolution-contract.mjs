/**
 * 天工（TianGong）主动演进与项目策略共享契约常量
 * 零外部依赖，供 settings、Hook、Sidecar、CLI 与项目策略模块统一引用
 */

/**
 * JSON 文件（memory-index.json、workspace.json 等）的结构版本
 */
export const EVOLUTION_SCHEMA_VERSION = 1;

export const NEW_TRIGGER_GUIDE = '新建或拆分的 triggers 仅在有明确条件时填写，例如 [{"kind":"keyword","value":"关键词"}]。' +
  '支持 keyword、command、path、error_category、behavior。命令必须限定具体参数，不用程序名加通配符。禁止提交指纹、证据和内部编号。';

/** 专用工作区协议和导入失败提示共用，不拼接模型提交的字段值。 */
export const REVIEW_TRIGGER_GUIDE = '只改正文、标题、原因或适用条件时省略 patch.triggers 和 triggerKinds。' +
  '确需修改触发器时，只用数组，例如 [{"kind":"keyword","value":"关键词"}]。' +
  '可编辑类别仅有 keyword、command、path、error_category、behavior。提交某类别会替换该类别的值，须保留仍有效的值。' +
  '不得回填 fingerprint、证据、内部编号或按类别分组的对象。未提交的类别由天工保留。';

/**
 * evolution.db 的库结构版本（v2：统一记忆索引、触发器、证据账本、修订历史、提炼报告；
 * v3：外部记忆的来源状态 external_state，记忆唯一键加入 external_ref，外部记忆与同名天工记忆互不覆盖）
 */
export const EVOLUTION_DB_SCHEMA_VERSION = 3;

export const SIGNAL_TYPES = Object.freeze([
  'cmd_fail',
  'cmd_fail_then_fix',
  'repeat_file_edit',
  'gate_intercept',
  'escape_hatch',
  'inject',
  'inject_outcome',
  'memory_hit',
  'user_correction',
  'memory_intent',
  'user_feedback',
  'degrade_event',
  'memory_delivery'
]);

/**
 * 需经 /evolve 语义提炼审阅消化的原始摩擦信号类型（确定性挖掘不会消费）
 */
export const EVOLVE_SIGNAL_TYPES = Object.freeze([
  'cmd_fail',
  'repeat_file_edit',
  'gate_intercept',
  'user_feedback',
  'degrade_event',
  'memory_intent',
  'review_defect'
]);

/**
 * 一键语义提炼会话的标题前缀（仅用于会话标题展示；采集器按「天工演进」项目编号排除提炼会话）
 */
export const EVOLVE_CONVERSATION_TITLE_PREFIX = '天工语义提炼：';

/**
 * 「天工演进」专用工作区（§7.5）：AG 项目名、工作区规则文件名与本轮证据目录（均在天工目录下）
 */
export const EVOLVE_PROJECT_NAME = '天工演进';
export const EVOLVE_RULES_FILENAME = 'tiangong-evolve.md';
export const EVOLVE_RUNS_DIRNAME = 'evolve-runs';
export const MAX_EVOLVE_RUN_DIRS = 20;

export const MEMORY_SCOPES = Object.freeze([
  'project_private',
  'project_shared',
  'stack',
  'global'
]);

/**
 * 记忆来源：native 为天工自己的记忆（文件或仓库共享经验），external 为外部只读导入（如 Claude 项目记忆）
 */
export const MEMORY_SOURCE_TYPES = Object.freeze([
  'native',
  'external'
]);

/**
 * 外部记忆的来源状态（§2.7）：active 正常送达；deleted 来源文件已删除；paused 导入已关闭或来源目录已不存在；
 * unreachable 来源目录连续 7 天读不到。只有 active 的外部记忆进送达索引与检索
 */
export const EXTERNAL_MEMORY_STATES = Object.freeze([
  'active',
  'deleted',
  'paused',
  'unreachable'
]);

export const MEMORY_STATUSES = Object.freeze([
  'active',
  'stale',
  'archived'
]);

/**
 * 记忆类型（§4.1）：user / feedback / project / reference，另加天工特有的 lesson
 */
export const MEMORY_TYPES = Object.freeze([
  'user',
  'feedback',
  'project',
  'reference',
  'lesson'
]);

/**
 * 送达强度档位（§4.2）：T0–T2 为软档位（按证据自动调整），T3–T4 为硬档位（只出提案）
 */
export const MEMORY_TIERS = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4']);
export const DEFAULT_MEMORY_TIER = 'T1';

/**
 * 健康状态（§8.2）：观察中、有效、漏送、误送、守不住、有冲突、过时、闲置、归档
 */
export const MEMORY_HEALTH_STATES = Object.freeze([
  'observing',
  'effective',
  'under_delivered',
  'over_delivered',
  'not_holding',
  'conflicted',
  'outdated',
  'idle',
  'archived'
]);

/**
 * 治理方式（§4.4）：auto 为当场自动记下（项目记忆），approved 为经审批入库
 */
export const MEMORY_GOVERNANCE = Object.freeze(['auto', 'approved']);

// §6.1 在索引字节裁剪和开局条数裁剪之前使用同一优先级。旧缓存没有用到时间。
const DELIVERY_TYPE_ORDER = Object.freeze({ feedback: 0, user: 1, lesson: 2, project: 3, reference: 4 });
export function compareMemoryDeliveryPriority(a, b) {
  return Number(Boolean(b?.pinned)) - Number(Boolean(a?.pinned)) ||
    (DELIVERY_TYPE_ORDER[a?.memoryType] ?? 9) - (DELIVERY_TYPE_ORDER[b?.memoryType] ?? 9) ||
    Number(b?.rankScore || 0) - Number(a?.rankScore || 0) ||
    Number(b?.lastUsedMs ?? b?.lastHitMs ?? 0) - Number(a?.lastUsedMs ?? a?.lastHitMs ?? 0) ||
    Number(b?.updatedMs || 0) - Number(a?.updatedMs || 0) || Number(b?.id || 0) - Number(a?.id || 0);
}

/**
 * 触发器类别（§4.3）：报错类别、精确指纹、命令模式、路径、关键词、行为条件
 */
export const MEMORY_TRIGGER_KINDS = Object.freeze([
  'error_category',
  'fingerprint',
  'command',
  'path',
  'keyword',
  'behavior'
]);

/**
 * 证据账本事件（§8.1）与送达渠道（§6.6）
 */
export const MEMORY_EVENT_TYPES = Object.freeze([
  'created',
  'updated',
  'forgotten',
  'restored',
  'delivered',
  'related',
  'health_adjusted',
  'used',
  'held',
  'failed',
  'missed',
  'misdelivered',
  'corrected',
  'guard_block',
  'guard_pass',
  'guard_false_block',
  'rule_patch',
  'rule_patch_undo',
  'anchor_verified',
  'anchor_broken',
  'source_deleted',
  'source_state',
  'converted'
]);

export const MEMORY_DELIVERY_CHANNELS = Object.freeze([
  'session_start',
  'dispatch_brief',
  'context_reminder',
  'guard',
  'memory_get',
  'memory_search'
]);

export const INBOX_TARGET_KINDS = Object.freeze([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global',
  'memory_update',
  'tier_change',
  'rule_patch',
  'hygiene_rule',
  'checklist_item',
  'skill_draft',
  'tiangong_calibration',
  'stale_cleanup'
]);

export const INBOX_STATUSES = Object.freeze([
  'pending',
  'approved',
  'rejected'
]);

export const PROJECT_PROFILES = Object.freeze([
  'heavy_engineering',
  'light_mode'
]);

/**
 * 仓库共享层（.tiangong/policy.json）允许覆盖的 10 个白名单键
 */
export const REPO_POLICY_ALLOWED_KEYS = Object.freeze([
  'dailyReview.commitGateEnabled',
  'dailyReview.stopGateEnabled',
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines',
  'liveVerification.enabled',
  'liveVerification.stopGateEnabled',
  'swarmWorkflow.requireBlueprintGate',
  'uiCraft.autoInjectEnabled',
  'sculta3d.autoInjectEnabled',
  'repoHygiene.reviewAttachEnabled'
]);

/**
 * 仓库共享层仅允许按最小值方向收紧（>= 全局值）的整数键
 */
export const REPO_POLICY_TIGHTEN_MIN_KEYS = Object.freeze([
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines'
]);

/**
 * 仓库共享层硬拒绝覆盖的精确键名
 */
export const POLICY_HARD_DENIED_KEYS = Object.freeze([
  'blockThirdPartyPool',
  'quota.blockThirdPartyPool',
  'repoHygiene.commitGateEnabled',
  'repoHygiene.blockPersonalPaths',
  'repoHygiene.maxRuleWarnBytes',
  'repoHygiene.maxRuleBlockBytes'
]);

/**
 * 仓库共享层硬拒绝覆盖的键前缀
 */
export const POLICY_HARD_DENIED_PREFIXES = Object.freeze([
  'cacheProtection.',
  'safetyFence.',
  'evolution.',
  'autoUpdate.'
]);

/**
 * 猫猫骑龙（catRideDragon）仓库共享层（.tiangong/policy.json）4 类单调收紧算子与硬拒绝清单
 */
export const REPO_POLICY_TIGHTEN_MAX_KEYS = Object.freeze([
  'catRideDragon.timeoutSec',
  'catRideDragon.maxRounds',
  'catRideDragon.maxDiffFiles',
  'catRideDragon.maxDiffLines'
]);

export const REPO_POLICY_TIGHTEN_MAX_BOUNDS = Object.freeze({
  'catRideDragon.timeoutSec': Object.freeze({ min: 60, max: 3600 }),
  'catRideDragon.maxRounds': Object.freeze({ min: 1, max: 5 }),
  'catRideDragon.maxDiffFiles': Object.freeze({ min: 1, max: 200 }),
  'catRideDragon.maxDiffLines': Object.freeze({ min: 50, max: 20000 })
});

export const REPO_POLICY_BOOL_TRUE_ONLY_KEYS = Object.freeze([
  'catRideDragon.stopGuardEnabled',
  'catRideDragon.disableCodexMcp',
  'catRideDragon.runHygieneAudit'
]);

export const REPO_POLICY_ENUM_ORDER_MAP = Object.freeze({
  'catRideDragon.defaultSandbox': Object.freeze(['workspace-write', 'read-only']),
  'catRideDragon.defaultWorkspaceMode': Object.freeze(['in-place', 'worktree', 'patch-only'])
});

export const REPO_POLICY_UNION_ARRAY_KEYS = Object.freeze([
  'catRideDragon.extraDenyReadGlobs'
]);

export const CAT_DRAGON_HARD_DENIED_KEYS = Object.freeze([
  'catRideDragon.schemaVersion',
  'catRideDragon.enabled',
  'catRideDragon.autoInjectEnabled',
  'catRideDragon.adapter',
  'catRideDragon.codexPath',
  'catRideDragon.defaultModel',
  'catRideDragon.defaultReasoningEffort',
  'catRideDragon.proxyMode',
  'catRideDragon.autoDeleteThreadOnClose',
  'catRideDragon.syncBlueprint'
]);

// 信号、记忆索引、演进提案与策略文件的尺寸及数量上限
export const MAX_SIGNAL_LINE_BYTES = 4096;
export const MAX_PENDING_SIGNALS_READ_BYTES = 4 * 1024 * 1024;
export const MAX_PENDING_SIGNALS_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_MEMORY_INDEX_ENTRIES = 200;
export const MAX_MEMORY_INDEX_BYTES = 98304;
export const MAX_INDEX_GUIDANCE_CHARS = 120;
export const MAX_FULL_GUIDANCE_CHARS = 800;
export const MAX_MEMORY_TITLE_CHARS = 120;
export const MAX_PROPOSAL_RATIONALE_CHARS = 400;
export const MAX_MEMORY_GLOBS = 10;
export const MAX_MEMORY_ERROR_SIGNATURES = 10;
export const MAX_MEMORY_KEYWORDS = 10;
export const MAX_HYGIENE_RULE_PATTERN_CHARS = 256;
export const MAX_HYGIENE_RULE_MESSAGE_CHARS = 200;
export const MAX_HYGIENE_RULE_FILES = 10;
export const MAX_SKILL_DRAFT_BYTES = 65536;
export const MAX_STACK_TAGS = 8;
export const MAX_STACK_TAG_LEN = 32;
export const MAX_REPO_POLICY_BYTES = 65536;
export const MAX_ANCHOR_SNIPPET_CHARS = 80;
export const ANCHOR_MATCH_PREFIX_CHARS = 24;
export const SIGNAL_RETENTION_DAYS = 90;
export const MAX_SIGNALS_PER_WORKSPACE = 50000;

// 即时记忆（MCP memory_*）入参上限
export const MAX_MEMORY_SAVE_TITLE_CHARS = 80;
export const MAX_MEMORY_DESCRIPTION_CHARS = 200;
export const MAX_MEMORY_BODY_CHARS = 4000;
export const MAX_MEMORY_WHY_CHARS = 1000;
export const MAX_MEMORY_HOW_CHARS = 1000;
export const MAX_MEMORY_TRIGGER_VALUES = 10;
export const MAX_MEMORY_TRIGGER_VALUE_CHARS = 160;
export const MAX_MEMORY_HOSTS = 4;
export const MAX_MEMORY_REASON_CHARS = 300;
export const MEMORY_REVIEW_DAYS = 90;

/**
 * 需要定期核实的记忆类型（§8.3「核实」）：新建或修订时写入复核日期
 */
export const MEMORY_REVIEW_TYPES = Object.freeze(['project', 'reference']);

/**
 * 计算复核日期：project、reference 类为当前时间加 MEMORY_REVIEW_DAYS 天，其余类型不设
 */
export function computeMemoryReviewDueMs(memoryType, nowMs = Date.now()) {
  if (!MEMORY_REVIEW_TYPES.includes(String(memoryType || ''))) return null;
  const base = Number(nowMs);
  return (Number.isFinite(base) && base > 0 ? Math.trunc(base) : Date.now()) + MEMORY_REVIEW_DAYS * 24 * 3600 * 1000;
}

// =============================================================================
// 送达（§6）：开局补注、子会话精简版、情境提醒与送达记账
// =============================================================================

/**
 * 无工作区会话使用的全局送达索引键（插件数据目录 projects/_global/memory-index.json，只含全局记忆）
 */
export const GLOBAL_MEMORY_INDEX_KEY = '_global';

/**
 * 当前宿主标识（记忆 hosts 为空时对所有宿主送达；非空时只送达给列出的宿主）
 */
export const DELIVERY_HOST_ID = 'antigravity';

/**
 * 行为条件触发器的取值（§6.3）：answer_before_act 为「用户提问后还没回答就编辑文件或执行改动类命令」
 */
export const MEMORY_BEHAVIOR_CONDITIONS = Object.freeze(['answer_before_act']);

/**
 * 命令写法类报错类别：带这些类别触发器、且标注当前宿主的 lesson 视为宿主命令写法经验（子会话补注优先送达）
 */
export const COMMAND_WRITING_ERROR_CATEGORIES = Object.freeze(['pwsh_parser_error', 'inline_script_syntax', 'regex_parse_error']);

/**
 * 开局补注与子会话精简版预算（§6.1、§13 第 8 项）：估算公式见 memory-delivery-format.mjs 的 estimateInjectionTokens
 */
export const INJECTION_WRAPPER_TOKENS = 57;
export const SESSION_START_TOKEN_BUDGET = 2000;
export const SESSION_START_TOKEN_TARGET = 1800;
export const SESSION_START_MAX_LINES = 30;
export const SESSION_START_TITLE_CHARS = 20;
export const SESSION_START_CONDITION_CHARS = 40;
export const SUBSESSION_TOKEN_BUDGET = 800;
export const SUBSESSION_TOKEN_TARGET = 700;
export const SUBSESSION_MAX_LINES = 8;
export const SUBSESSION_TITLE_CHARS = 24;
export const SUBSESSION_CONDITION_CHARS = 60;
export const SUBSESSION_MAX_COMMAND_LESSONS = 3;

/**
 * 送达索引里没有记忆文件的条目（仓库共享经验、外部记忆）随索引携带的正文上限，供情境提醒注入全文
 */
export const MAX_INDEX_BODY_CHARS = 1200;
