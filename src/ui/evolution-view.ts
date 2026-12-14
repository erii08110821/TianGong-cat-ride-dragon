/**
 * 天工（TianGong）「演进与记忆」控制台：收件箱、记忆台、看板、报告、技能库、迁移与导入、审查清单、画像与策略
 *
 * 设计基线：
 * - 零受限 DOM 注入 API，全量使用 createElement / createTextNode
 * - 遵循请求 seq 竞态丢弃、150ms 延迟加载态防闪烁、四态（Normal / Loading / Empty / Error）
 * - 原生 <dialog> 共享写入确认弹窗配跨 ShadowRoot 焦点采集与关闭安全归还
 * - 记忆台、技能库、迁移与导入、审查清单各自在独立模块实现，本文件负责顶栏、子页签、收件箱与画像策略
 */

import type {
  EffectivePolicySourceEntry,
  EvolutionInboxItem,
  EvolutionInboxStatus,
  EvolutionSummaryPayload,
  EvolutionTargetKind,
  InsightsHostCaller,
  PolicySourceLayer,
  ProjectProfileName,
  WorkspacePolicySnapshot
} from './insights-types';
import {
  createButton,
  createChoiceDialog,
  extractConversationIds,
  extractQuotes
} from './evolution-common';
import { mountMemoryConsole } from './memory-console-view';
import { isReport, requiresReview, reviewDescription, renderMemoryUpdateDiff, REVIEW_GATE } from './evolution-review-view';
import { mountEvolutionActivity, type LaunchKind } from './evolution-activity';
import { createChangeReview, changeDescription, INDIVIDUAL_CHANGES, reminderLines } from './evolution-changes';
import { mountMigrationImport } from './migration-import-view';
import { mountReviewChecklist } from './review-checklist-view';
import { mountSkillLibrary } from './skill-library-view';

export type EvolutionSubtabId = 'inbox' | 'memories' | 'dashboard' | 'reports' | 'skills' | 'migration' | 'review' | 'policy';

export interface EvolutionWorkspaceOption {
  workspaceRoot: string;
  workspaceHash: string;
  name: string;
}

export interface EvolutionViewOptions {
  callHost: InsightsHostCaller;
  getRoot?: () => Document | ShadowRoot;
  onPendingCountChange?: (pendingCount: number) => void;
  onStatus?: (text: string, isError?: boolean) => void;
  onOpenSettingsSection?: (section: 'ui' | 'services' | 'agent' | 'about') => void;
  onNavigateConversation?: (conversationId: string) => void;
  onOpenEvolutionSettings?: () => void;
}

export interface EvolutionViewController {
  refresh: (opts?: { force?: boolean }) => Promise<void>;
  setActiveSubtab: (tab: EvolutionSubtabId) => void;
  setInitialSummary: (summary: EvolutionSummaryPayload | null | undefined) => void;
  notifyEvolutionUpdated: (payload?: unknown) => void;
  notifyPolicyUpdated: (payload?: unknown) => void;
  hasOpenDialog: () => boolean;
  unmount: () => void;
}

const TARGET_KIND_META: Record<EvolutionTargetKind, { label: string; tone: string; sharedPath?: string }> = {
  memory_private: { label: '项目私有记忆', tone: 'is-muted' },
  memory_shared: { label: '仓库共享记忆', tone: 'is-warn', sharedPath: '.tiangong/memory.json' },
  memory_stack: { label: '技术栈记忆', tone: 'is-info' },
  memory_global: { label: '全局记忆', tone: 'is-ok' },
  memory_update: { label: '记忆修订', tone: 'is-info' },
  tier_change: { label: '档位变更', tone: 'is-warn' },
  rule_patch: { label: '规则补丁', tone: 'is-warn' },
  hygiene_rule: { label: '仓库卫生规则', tone: 'is-warn', sharedPath: '.tiangong/hygiene.json' },
  checklist_item: { label: '审改检查项', tone: 'is-warn', sharedPath: '.tiangong/review-checklist.md' },
  skill_draft: { label: '技能草案', tone: 'is-info' },
  tiangong_calibration: { label: '天工参数校准', tone: 'is-info' },
  stale_cleanup: { label: '记忆维护', tone: 'is-muted' }
};

const MEMORY_TARGET_KINDS = new Set<EvolutionTargetKind>([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global'
]);

const REPO_SHARED_WRITE_KINDS = new Set<EvolutionTargetKind>([
  'hygiene_rule',
  'checklist_item',
  'memory_shared'
]);

const MEMORY_TARGET_SHORT_LABELS: Record<'memory_private' | 'memory_shared' | 'memory_stack' | 'memory_global', string> = {
  memory_private: '项目私有',
  memory_shared: '仓库共享',
  memory_stack: '技术栈',
  memory_global: '全局记忆'
};

const INBOX_STATUS_META: Record<EvolutionInboxStatus, { label: string; tone: string }> = {
  pending: { label: '待审批', tone: 'is-warn' },
  approved: { label: '已采纳', tone: 'is-ok' },
  rejected: { label: '已驳回', tone: 'is-muted' }
};

const DEFAULT_EVOLVE_SUGGEST_THRESHOLD = 20;

const LAUNCH_PROBLEMS: Record<string, string> = {
  CONVERSATION_API_UNAVAILABLE: '会话接口返回网页，请检查本机代理设置',
  LS_UNAVAILABLE: '本地会话接口不可用', EVOLVE_PROJECT_UNAVAILABLE: '准备演进项目失败',
  EVOLVE_EXPORT_FAILED: '导出提炼证据失败', RUN_REGISTRATION_FAILED: '登记提炼回合失败',
  CREATE_FAILED: '创建提炼会话失败', CREATE_UNCONFIRMED: '提炼会话未确认，请先查看演进项目',
  RECENTLY_UNCONFIRMED: '上一轮会话未确认，暂缓重复创建', ATTACH_FAILED: '会话已创建，绑定报告失败'
};

const POLICY_SOURCE_META: Record<PolicySourceLayer, { label: string; tone: string }> = {
  global: { label: '全局默认', tone: 'is-muted' },
  profile: { label: '项目画像', tone: 'is-info' },
  repo: { label: '仓库策略', tone: 'is-warn' },
  private: { label: '私有覆盖', tone: 'is-ok' }
};

const PROFILE_LABELS: Record<ProjectProfileName, string> = {
  heavy_engineering: '重工程模式（heavy_engineering）',
  light_mode: '轻量模式（light_mode）'
};

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatDateTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatPolicyValue(val: unknown): string {
  if (val === undefined) return '-';
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? '开启（true）' : '关闭（false）';
  if (typeof val === 'number' || typeof val === 'string') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function summarizeEvidence(evidence: Record<string, unknown> | undefined | null): string {
  if (!evidence || typeof evidence !== 'object') return '暂无附加证据摘要';
  const parts: string[] = [];
  if (typeof evidence.summary === 'string' && evidence.summary.trim()) {
    parts.push(evidence.summary.trim());
  }
  if (typeof evidence.reason === 'string' && evidence.reason.trim()) {
    parts.push(evidence.reason.trim());
  }
  if (typeof evidence.signalCount === 'number' && Number.isFinite(evidence.signalCount)) {
    parts.push(`关联摩擦信号 ${evidence.signalCount} 条`);
  } else if (Array.isArray(evidence.signalIds) && evidence.signalIds.length > 0) {
    parts.push(`关联摩擦信号 ${evidence.signalIds.length} 条`);
  }
  if (Array.isArray(evidence.files) && evidence.files.length > 0) {
    const sample = evidence.files.slice(0, 3).map((item) => String(item || '')).filter(Boolean);
    if (sample.length > 0) {
      parts.push(`涉及文件：${sample.join(', ')}${evidence.files.length > 3 ? ' 等' : ''}`);
    }
  }
  if (typeof evidence.workspaceName === 'string' && evidence.workspaceName.trim()) {
    parts.push(`工作区：${evidence.workspaceName.trim()}`);
  }
  if (parts.length > 0) return parts.join(' · ');
  const keys = Object.keys(evidence).filter((k) => evidence[k] !== undefined && evidence[k] !== null);
  if (keys.length === 0) return '暂无附加证据摘要';
  return keys
    .slice(0, 3)
    .map((k) => {
      const v = evidence[k];
      const text = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
        ? String(v)
        : (Array.isArray(v) ? `${v.length} 项` : '对象');
      return `${k}: ${text}`;
    })
    .join(' · ');
}

function extractPathTailName(rawPath: string | undefined | null): string {
  const clean = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

function resolveProposalSharedPath(
  item: EvolutionInboxItem,
  effectiveKind?: EvolutionTargetKind
): string {
  const target = effectiveKind || item.targetKind;
  if (target === 'memory_shared') {
    return '.tiangong/memory.json';
  }
  const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
  const candidates = [draft.relativePath, draft.targetPath, draft.sourceFile, draft.filePath];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim();
    }
  }
  return TARGET_KIND_META[target]?.sharedPath || '.tiangong/';
}

function isLegacyCleanup(item: EvolutionInboxItem) {
  const draft = item.draftPayload || {};
  return item.targetKind === 'stale_cleanup' &&
    !(draft.reason === 'health_idle' && draft.action === 'downgrade' ||
      draft.reason === 'health_archive' && draft.action === 'archive');
}

function missingSharedVersion(item: EvolutionInboxItem) {
  return item.targetKind === 'memory_update' && item.memoryBefore?.scope === 'project_shared' &&
    !item.evidence?.sharedVersion;
}

function batchEligible(item: EvolutionInboxItem) {
  return item.status === 'pending' && !item.commandReminders?.length && !missingSharedVersion(item) && !INDIVIDUAL_CHANGES.has(item.targetKind) && !requiresReview(item) &&
    item.evidence?.sourceKind !== 'review' && !(item.targetKind === 'stale_cleanup' && item.draftPayload?.action !== 'downgrade') &&
    !(item.targetKind === 'memory_update' && item.draftPayload?.action === 'forget');
}

function getApproveButtonMeta(kind: EvolutionTargetKind, draft?: EvolutionInboxItem['draftPayload']): {
  label: string;
  action: 'approve_private' | 'approve_shared';
} {
  switch (kind) {
    case 'memory_private':
      return { label: '采纳为项目私有', action: 'approve_private' };
    case 'memory_shared':
      return { label: '写入仓库共享', action: 'approve_shared' };
    case 'memory_stack':
      return { label: '采纳为技术栈记忆', action: 'approve_private' };
    case 'memory_global':
      return { label: '采纳为全局记忆', action: 'approve_private' };
    case 'hygiene_rule':
    case 'checklist_item':
      return { label: '写入仓库共享', action: 'approve_shared' };
    case 'skill_draft':
      return { label: '加入技能库', action: 'approve_private' };
    case 'tier_change':
      return { label: '核对档位与守卫', action: 'approve_private' };
    case 'rule_patch':
      return { label: '预览规则差异', action: 'approve_private' };
    case 'tiangong_calibration':
      return { label: '核对设置变更', action: 'approve_private' };
    case 'stale_cleanup':
      if (draft?.action === 'downgrade') return { label: '改为按需检索', action: 'approve_private' };
      return { label: '确认归档清理', action: 'approve_private' };
    default:
      return { label: '采纳提案', action: 'approve_private' };
  }
}

function buildRecommendationInfo(
  item: EvolutionInboxItem,
  projectName: string
): { summary: string; reason: string } {
  const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
  const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
  const rawReason =
    (typeof draft.scopeReason === 'string' && draft.scopeReason.trim()) ||
    (typeof draft.scope_reason === 'string' && draft.scope_reason.trim()) ||
    (typeof evidence.scopeReason === 'string' && evidence.scopeReason.trim()) ||
    '';
  const projectLabel = projectName || '当前项目';
  const stackTag = typeof draft.stackTag === 'string' ? draft.stackTag.trim() : '';

  switch (item.targetKind) {
    case 'memory_global':
      return {
        summary: '全局记忆（仅存本机 · 跨全部项目按需召回 · 不改 Git）',
        reason: rawReason
      };
    case 'memory_stack':
      return {
        summary: `技术栈记忆（${stackTag || '需技术栈标签'} · 仅存本机 · 跨同技术栈项目生效 · 不改 Git）`,
        reason: rawReason
      };
    case 'memory_private':
      return {
        summary: `项目私有记忆（${projectLabel} · 仅存本机 · 仅当前项目生效 · 不改 Git）`,
        reason: rawReason
      };
    case 'memory_shared':
      return {
        summary: `仓库共享记忆（${projectLabel} / .tiangong/memory.json · 随 Git 团队共享）`,
        reason: rawReason
      };
    case 'hygiene_rule':
      return {
        summary: `仓库卫生规则（${projectLabel} / ${resolveProposalSharedPath(item, 'hygiene_rule')} · 写入仓库随 Git 共享）`,
        reason: rawReason
      };
    case 'checklist_item':
      return {
        summary: `审改检查项（${projectLabel} / ${resolveProposalSharedPath(item, 'checklist_item')} · 写入仓库随 Git 共享）`,
        reason: rawReason
      };
    case 'skill_draft':
      return {
        summary: '技能草案（批准后进天工技能库，并在没有热缓存时生成到已启用的宿主 · 不修改仓库文件）',
        reason: rawReason
      };
    case 'memory_update': {
      if (requiresReview(item)) return { summary: reviewDescription(item).target, reason: rawReason };
      const action = draft.action === 'forget' ? '删除' : '修订';
      return {
        summary: `记忆${action}（#${String(draft.memoryId || '')} · 批准后按修订历史可撤销）`,
        reason: rawReason
      };
    }
    case 'rule_patch':
    case 'tier_change':
    case 'tiangong_calibration':
      return { summary: changeDescription(item), reason: rawReason };
    case 'stale_cleanup': {
      if (isLegacyCleanup(item)) return {
        summary: item.status === 'pending' ? '旧清理提案已失效。请驳回，天工会按当前使用情况重新评估。' : '旧版记忆清理记录',
        reason: rawReason
      };
      if (draft.action === 'downgrade') {
        return { summary: '改为按需检索。保留正文和编号，停止主动提醒。', reason: rawReason };
      }
      return { summary: '归档长期闲置的记忆。归档后仍可从修订记录恢复。', reason: rawReason };
    }
    default:
      return {
        summary: TARGET_KIND_META[item.targetKind]?.label || item.targetKind,
        reason: rawReason
      };
  }
}

function normalizeListResponse<T>(raw: unknown, keys: string[]): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as T[];
    }
  }
  return [];
}

function getDeepActiveElement(rootDoc: Document): HTMLElement | null {
  let active = rootDoc.activeElement as HTMLElement | null;
  let hops = 0;
  while (active && active.shadowRoot && active.shadowRoot.activeElement && hops < 8) {
    const next = active.shadowRoot.activeElement as HTMLElement | null;
    if (!next || next === active) break;
    active = next;
    hops += 1;
  }
  return active;
}

function isElementConnectedSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  return Boolean(typeof document !== 'undefined' && document.contains(el));
}

function isElementFocusableSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el || !isElementConnectedSafe(el)) return false;
  if ((el as HTMLButtonElement).disabled || el.hasAttribute('disabled')) return false;
  let cur: any = el;
  let hops = 0;
  while (cur && hops < 64) {
    if (cur.nodeType === 1) {
      if (
        cur.hidden ||
        cur.inert === true ||
        (typeof cur.hasAttribute === 'function' && (cur.hasAttribute('hidden') || cur.hasAttribute('inert')))
      ) {
        return false;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) {
        return false;
      }
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (cur !== el && tag === 'FIELDSET' && (cur.disabled || cur.hasAttribute('disabled'))) {
        return false;
      }
    }
    if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) break;
    cur = cur.parentNode || cur.host || null;
    hops += 1;
  }
  return true;
}

export function mountEvolutionView(
  container: HTMLElement,
  options: EvolutionViewOptions
): EvolutionViewController {
  container.textContent = '';

  let disposed = false;
  let activeSubtab: EvolutionSubtabId = 'inbox';
  let summaryData: EvolutionSummaryPayload | null = null;
  let summarySeq = 0;
  let quickTaskSeq = 0;
  let observedWorkspaces: EvolutionWorkspaceOption[] = [];
  let selectedWorkspaceRoot = '';

  // 收件箱状态（默认仅展示待审批，隐藏已采纳/已驳回）
  let inboxItems: EvolutionInboxItem[] = [];
  let inboxStatusFilter = 'pending';
  let inboxKindFilter = '';
  let linkedProposalId = 0;
  let inboxLoading = false;
  let inboxShowLoading = false;
  let inboxError = '';
  let inboxLoadedOnce = false;
  let inboxSeq = 0;
  let inboxLoadingTimer: number | null = null;
  const decidingIds = new Set<number>();
  const selectedProposalTargets = new Map<number, EvolutionTargetKind>();

  const decidingBatch = { active: false };
  const batchSelected = new Set<number>();

  // 画像与策略状态
  let policyData: WorkspacePolicySnapshot | null = null;
  let policyLoading = false;
  let policyShowLoading = false;
  let policyError = '';
  let policyLoadedOnce = false;
  let policySeq = 0;
  let policyLoadingTimer: number | null = null;
  let policyMutating = false;

  // 原生确认弹窗状态
  const dialogReturnFocusMap = new WeakMap<Element, HTMLElement>();

  // 根结构
  const root = createEl('div', 'evo-root');

  // 顶栏摘要与快捷操作
  const summaryBar = createEl('section', 'evo-summary-card card');
  summaryBar.setAttribute('aria-label', '演进与记忆总览');
  const summaryTop = createEl('div', 'evo-summary-top');
  const summaryStats = createEl('div', 'evo-summary-stats');
  const statPendingEl = createEl('span', 'inline-metric-chip evo-tabular', '待审提案 0');
  const statMemoriesEl = createEl('span', 'inline-metric-chip evo-tabular', '生效记忆 0');
  const statSignalsEl = createEl('span', 'inline-metric-chip evo-tabular', '摩擦信号 0');
  statSignalsEl.id = 'evo-stat-signals';
  const statMaintainerEl = createEl('span', 'inline-metric-chip', '维护器待命');
  summaryStats.append(statPendingEl, statMemoriesEl, statSignalsEl, statMaintainerEl);

  const quickActions = createEl('div', 'evo-quick-actions');
  const wsPickerWrap = createEl('div', 'evo-ws-picker');
  const wsLabel = createEl('label', 'evo-inline-label', '工作区');
  wsLabel.setAttribute('for', 'evo-workspace-select');
  const wsSelect = createEl('select', 'evo-select') as HTMLSelectElement;
  wsSelect.id = 'evo-workspace-select';
  wsPickerWrap.append(wsLabel, wsSelect);

  const btnMineNow = createEl('button', 'btn btn-sm btn-accent', '立即挖掘') as HTMLButtonElement;
  btnMineNow.id = 'btn-evo-mine-now';
  btnMineNow.type = 'button';
  btnMineNow.title =
    '仅运行零消耗确定性规则（高频失败修复 >=3 次且跨 >=2 会话、门禁校准、休眠与失效记忆）；命令失败与反复编辑等原始线索可点击「语义提炼」一键运行 /evolve。';

  const btnSemanticEvolve = createEl('button', 'btn btn-sm evo-tabular', '语义提炼') as HTMLButtonElement;
  btnSemanticEvolve.id = 'btn-evo-semantic-evolve';
  btnSemanticEvolve.type = 'button';
  btnSemanticEvolve.title =
    '主会话用强模型编排和裁决，flash 只做机械取证。未选工作区时自动选择一个项目。消耗模型配额，结果进入提炼报告与收件箱。';

  const btnGlobal = createButton('全局提炼', 'btn btn-sm', 'btn-evo-global');
  const btnReview = createButton('记忆复审', 'btn btn-sm', 'btn-evo-review');
  btnGlobal.title = '合并所有工作区和项目外的证据，发起一次强模型提炼，消耗模型配额。';
  btnReview.title = '复审全部工作区和全局记忆，发起一次强模型会话，消耗模型配额。';
  const btnBridgeNow = createEl('button', 'btn btn-sm btn-ghost', '同步记忆') as HTMLButtonElement;
  btnBridgeNow.id = 'btn-evo-bridge-now';
  btnBridgeNow.type = 'button';

  const btnRefreshAll = createEl('button', 'btn btn-sm', '刷新') as HTMLButtonElement;
  btnRefreshAll.id = 'btn-evo-refresh';
  btnRefreshAll.type = 'button';

  quickActions.append(wsPickerWrap, btnMineNow, btnSemanticEvolve, btnGlobal, btnReview, btnBridgeNow, btnRefreshAll);
  summaryTop.append(summaryStats, quickActions);
  const taskFeedbackEl = createEl('p', 'evo-task-feedback hint') as HTMLParagraphElement;
  taskFeedbackEl.id = 'evo-task-feedback';
  taskFeedbackEl.setAttribute('role', 'status');
  taskFeedbackEl.setAttribute('aria-live', 'polite');
  taskFeedbackEl.setAttribute('hidden', '');
  summaryBar.append(summaryTop, taskFeedbackEl);

  // 子页签导航
  const subbar = createEl('div', 'view-subbar evo-subbar');
  const subtabGroup = createEl('div', 'subtab-group');
  subtabGroup.setAttribute('role', 'tablist');
  subtabGroup.setAttribute('aria-label', '演进与记忆子视图');

  const btnSubInbox = createEl('button', 'subtab-btn') as HTMLButtonElement;
  btnSubInbox.id = 'evo-subtab-inbox';
  btnSubInbox.type = 'button';
  btnSubInbox.setAttribute('role', 'tab');
  btnSubInbox.setAttribute('aria-selected', 'true');
  btnSubInbox.setAttribute('tabindex', '0');
  const inboxSubLabel = document.createTextNode('收件箱 ');
  const inboxSubBadge = createEl('span', 'tab-badge', '0');
  inboxSubBadge.id = 'evo-subtab-inbox-badge';
  btnSubInbox.append(inboxSubLabel, inboxSubBadge);

  const btnSubMemories = createEl('button', 'subtab-btn', '记忆台') as HTMLButtonElement;
  btnSubMemories.id = 'evo-subtab-memories';
  btnSubMemories.type = 'button';
  btnSubMemories.setAttribute('role', 'tab');
  btnSubMemories.setAttribute('aria-selected', 'false');
  btnSubMemories.setAttribute('tabindex', '-1');

  const makeSubtab = (id: string, label: string) => {
    const btn = createEl('button', 'subtab-btn', label) as HTMLButtonElement;
    btn.id = id;
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('tabindex', '-1');
    return btn;
  };
  const btnSubSkills = makeSubtab('evo-subtab-skills', '技能库');
  const btnSubDashboard = makeSubtab('evo-subtab-dashboard', '演进看板');
  const btnSubReports = makeSubtab('evo-subtab-reports', '提炼报告');
  const btnSubMigration = makeSubtab('evo-subtab-migration', '迁移与导入');
  const btnSubReview = makeSubtab('evo-subtab-review', '审查清单');
  const btnSubPolicy = makeSubtab('evo-subtab-policy', '画像与策略');

  subtabGroup.append(btnSubInbox, btnSubMemories, btnSubDashboard, btnSubReports, btnSubSkills, btnSubMigration, btnSubReview, btnSubPolicy);
  subbar.appendChild(subtabGroup);

  // 子视图面板
  const panelInbox = createEl('section', 'evo-subpanel') as HTMLElement;
  panelInbox.id = 'evo-panel-inbox';
  panelInbox.setAttribute('role', 'tabpanel');
  panelInbox.setAttribute('aria-labelledby', 'evo-subtab-inbox');

  const panelMemories = createEl('section', 'evo-subpanel') as HTMLElement;
  panelMemories.id = 'evo-panel-memories';
  panelMemories.setAttribute('role', 'tabpanel');
  panelMemories.setAttribute('aria-labelledby', 'evo-subtab-memories');
  panelMemories.setAttribute('hidden', '');

  const makePanel = (id: string, labelledBy: string) => {
    const el = createEl('section', 'evo-subpanel') as HTMLElement;
    el.id = id;
    el.setAttribute('role', 'tabpanel');
    el.setAttribute('aria-labelledby', labelledBy);
    el.setAttribute('hidden', '');
    return el;
  };
  const panelSkills = makePanel('evo-panel-skills', 'evo-subtab-skills');
  const panelDashboard = makePanel('evo-panel-dashboard', 'evo-subtab-dashboard');
  const panelReports = makePanel('evo-panel-reports', 'evo-subtab-reports');
  const panelMigration = makePanel('evo-panel-migration', 'evo-subtab-migration');
  const panelReview = makePanel('evo-panel-review', 'evo-subtab-review');
  const panelPolicy = makePanel('evo-panel-policy', 'evo-subtab-policy');

  // 原生确认弹窗（用于高风险仓库写入二次确认，含跨 Shadow DOM 焦点安全归还）
  const confirmDlg = createEl('dialog', 'confirm-dialog evo-confirm-dialog') as HTMLDialogElement;
  confirmDlg.id = 'evo-confirm-dialog';
  confirmDlg.setAttribute('aria-labelledby', 'evo-confirm-title');
  const confirmTitleEl = createEl('h2', '', '确认写入仓库共享文件');
  confirmTitleEl.id = 'evo-confirm-title';
  const confirmMsgEl = createEl('p', 'evo-confirm-msg');
  confirmMsgEl.id = 'evo-confirm-message';
  const confirmPathBox = createEl('div', 'evo-confirm-path-box');
  const confirmPathLabel = createEl('span', 'evo-confirm-path-label', '目标路径');
  const confirmPathCode = createEl('code', 'evo-confirm-path-code');
  confirmPathCode.id = 'evo-confirm-path';
  confirmPathBox.append(confirmPathLabel, confirmPathCode);
  const confirmActions = createEl('div', 'dialog-actions');
  const confirmCancelBtn = createEl('button', 'btn', '取消') as HTMLButtonElement;
  confirmCancelBtn.id = 'evo-confirm-cancel';
  confirmCancelBtn.type = 'button';
  const confirmOkBtn = createEl('button', 'btn btn-danger', '确认写入') as HTMLButtonElement;
  confirmOkBtn.id = 'evo-confirm-ok';
  confirmOkBtn.type = 'button';
  confirmActions.append(confirmCancelBtn, confirmOkBtn);
  confirmDlg.append(confirmTitleEl, confirmMsgEl, confirmPathBox, confirmActions);

  const choiceDialog = createChoiceDialog('evo-choice');
  const changeReview = createChangeReview({
    callHost: options.callHost,
    dialog: choiceDialog,
    confirmProject: confirmSharedWrite,
    disposed: () => disposed,
    feedback(text, isError) {
      setTaskFeedback(text, isError);
      options.onStatus?.(text, isError);
    },
    async refresh() {
      memoryConsole.markStale();
      policyLoadedOnce = false;
      await Promise.all([loadSummary(), loadInbox()]);
    }
  });
  root.append(summaryBar, subbar, panelInbox, panelMemories, panelDashboard, panelReports, panelSkills, panelMigration, panelReview, panelPolicy, confirmDlg, choiceDialog.element);
  container.appendChild(root);

  // ---------------- 弹窗焦点管理 ----------------
  function captureDialogFocus(dlg: HTMLDialogElement) {
    const active = getDeepActiveElement(document);
    if (active && !dlg.contains(active) && isElementConnectedSafe(active)) {
      dialogReturnFocusMap.set(dlg, active);
    } else {
      dialogReturnFocusMap.delete(dlg);
    }
  }

  function restoreDialogFocus(dlg: HTMLDialogElement) {
    const trigger = dialogReturnFocusMap.get(dlg) || null;
    dialogReturnFocusMap.delete(dlg);
    if (disposed || !trigger || dlg.open || !isElementFocusableSafe(trigger)) return;
    try {
      trigger.focus({ preventScroll: true });
    } catch {
      try {
        trigger.focus();
      } catch {
        // 忽略模拟环境焦点恢复异常
      }
    }
  }

  confirmDlg.addEventListener('close', () => {
    restoreDialogFocus(confirmDlg);
  });

  function confirmSharedWrite(title: string, message: string, relPath: string): Promise<boolean> {
    if (confirmDlg.open) {
      const existing = dialogReturnFocusMap.get(confirmDlg) || null;
      confirmDlg.close();
      if (existing) dialogReturnFocusMap.set(confirmDlg, existing);
    } else {
      captureDialogFocus(confirmDlg);
    }
    confirmTitleEl.textContent = title;
    confirmMsgEl.textContent = message;
    confirmPathCode.textContent = relPath;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (confirmDlg.open) confirmDlg.close();
        resolve(ok);
      };
      const onCancel = () => finish(false);
      const onOk = () => finish(true);
      const onClose = () => finish(false);
      const cleanup = () => {
        confirmCancelBtn.removeEventListener('click', onCancel);
        confirmOkBtn.removeEventListener('click', onOk);
        confirmDlg.removeEventListener('cancel', onClose);
        confirmDlg.removeEventListener('close', onClose);
      };
      confirmCancelBtn.addEventListener('click', onCancel);
      confirmOkBtn.addEventListener('click', onOk);
      confirmDlg.addEventListener('cancel', onClose);
      confirmDlg.addEventListener('close', onClose);
      confirmDlg.showModal();
    });
  }

  // ---------------- 工具函数 ----------------
  function getSelectedWorkspaceHash(): string {
    if (!selectedWorkspaceRoot) return '';
    const match = observedWorkspaces.find((w) => w.workspaceRoot === selectedWorkspaceRoot);
    return match?.workspaceHash || '';
  }

  function getSelectedWorkspaceEffectiveRoot(): string {
    if (selectedWorkspaceRoot) return selectedWorkspaceRoot;
    return observedWorkspaces[0]?.workspaceRoot || '';
  }

  function resolveWorkspaceDisplay(
    wsHash: string | undefined | null,
    explicitName?: string,
    explicitRoot?: string
  ): { name: string; root: string; hash: string; isFallback: boolean } | null {
    const cleanHash = typeof wsHash === 'string' ? wsHash.trim() : '';
    const cleanExplicitName = typeof explicitName === 'string' ? explicitName.trim() : '';
    const cleanExplicitRoot = typeof explicitRoot === 'string' ? explicitRoot.trim() : '';
    const matched = cleanHash
      ? observedWorkspaces.find((w) => w.workspaceHash === cleanHash) || null
      : null;
    const resolvedRoot = cleanExplicitRoot || matched?.workspaceRoot || '';
    const resolvedName =
      cleanExplicitName ||
      matched?.name?.trim() ||
      extractPathTailName(resolvedRoot);
    if (resolvedName) {
      return { name: resolvedName, root: resolvedRoot, hash: cleanHash, isFallback: false };
    }
    if (cleanHash) {
      return {
        name: `项目 #${cleanHash.slice(0, 8)}`,
        root: resolvedRoot,
        hash: cleanHash,
        isFallback: true
      };
    }
    return null;
  }

  function getDecidedInboxCount(): number {
    return (
      Number(summaryData?.inboxByStatus?.approved ?? 0) +
      Number(summaryData?.inboxByStatus?.rejected ?? 0)
    );
  }

  function buildSignalsTooltip(
    breakdown: EvolutionSummaryPayload['signalsBreakdown'] | undefined,
    signalsPending: number
  ): string {
    const guide =
      '「立即挖掘」仅消费高频重复修复、注入观测与门禁校准规则；命令失败、反复编辑、门禁拦截等原始线索需在会话运行 /evolve 语义提炼。';
    if (!breakdown || typeof breakdown !== 'object') {
      return signalsPending > 0 ? `未处理信号 ${signalsPending} 条。${guide}` : guide;
    }
    const byType = breakdown.byTypeUnprocessed;
    const labels: Array<[keyof NonNullable<EvolutionSummaryPayload['signalsBreakdown']>['byTypeUnprocessed'], string]> = [
      ['cmd_fail', '命令失败'],
      ['cmd_fail_then_fix', '失败后修复'],
      ['repeat_file_edit', '反复编辑'],
      ['gate_intercept', '门禁拦截'],
      ['inject', '注入观测'],
      ['inject_outcome', '注入结果'],
      ['escape_hatch', '逃生放行'],
      ['other', '其他']
    ];
    const parts: string[] = [];
    if (byType && typeof byType === 'object') {
      for (const [key, label] of labels) {
        const cnt = Number(byType[key] || 0);
        if (cnt > 0) parts.push(`${label} ${cnt}`);
      }
    }
    const detail = parts.length > 0 ? `未处理明细：${parts.join(' / ')}。` : '';
    return `${detail}${guide}`;
  }

  type QuickTask = 'mining' | 'bridge' | LaunchKind;
  let activeQuickTaskKind: QuickTask | null = null;

  function shouldSuggestSemanticEvolve(): boolean {
    const pending = Number(summaryData?.inboxByStatus?.pending ?? 0);
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const thresholdRaw = Number(summaryData?.evolveSuggestThreshold);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw > 0
      ? Math.trunc(thresholdRaw)
      : DEFAULT_EVOLVE_SUGGEST_THRESHOLD;
    return pending === 0 && evoPending >= threshold;
  }

  function buildInboxEmptyHint(): string {
    const detPending = Number(summaryData?.signalsBreakdown?.deterministicPending || 0);
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const topWs = !selectedWorkspaceRoot ? summaryData?.topEvolveWorkspace : null;
    const topHint = topWs && topWs.name
      ? `（当前优先工作区「${topWs.name}」${topWs.evolvePending} 条）`
      : '';
    if (detPending > 0 && evoPending > 0) {
      return `收件箱暂无待审提案。当前有 ${detPending} 条确定性规则候选（达到高频门槛后由「立即挖掘」生成）和 ${evoPending} 条原始摩擦线索${topHint}。点击「语义提炼」启动强模型主会话，flash 仅做机械取证。`;
    }
    if (evoPending > 0) {
      return `收件箱暂无待审提案。当前有 ${evoPending} 条原始摩擦线索${topHint}（命令失败、反复编辑、门禁拦截等）。点击「语义提炼」启动强模型主会话，flash 仅做机械取证。`;
    }
    if (detPending > 0) {
      return `收件箱暂无待审提案。当前有 ${detPending} 条确定性规则候选，暂未跨过高频门槛（如同类修复需 >=3 次且跨 >=2 会话）；可稍后点击「立即挖掘」或点击「语义提炼」深度分析。`;
    }
    return '收件箱暂无演进提案。可点击上方「立即挖掘」执行确定性规则扫描，或点击「语义提炼」运行 /evolve 从高摩擦记录提炼提案。';
  }

  function syncQuickTaskButtons() {
    const busy = activeQuickTaskKind !== null;
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const suggest = shouldSuggestSemanticEvolve();
    btnSemanticEvolve.textContent = suggest ? `语义提炼 (${evoPending})` : '语义提炼';
    btnSemanticEvolve.classList.toggle('is-suggested', suggest);

    activity.syncBusy();
    const pairs: Array<[HTMLButtonElement, QuickTask]> = [
      [btnMineNow, 'mining'],
      [btnSemanticEvolve, 'semantic'],
      [btnReview, 'review'],
      [btnGlobal, 'global'],
      [btnBridgeNow, 'bridge']
    ];
    for (const [el, kind] of pairs) {
      el.disabled = busy;
      if (activeQuickTaskKind === kind) {
        el.setAttribute('aria-busy', 'true');
      } else {
        el.removeAttribute('aria-busy');
      }
    }

    const emptyEvolveBtn = panelInbox.querySelector('#btn-evo-empty-semantic-evolve') as HTMLButtonElement | null;
    if (emptyEvolveBtn) {
      emptyEvolveBtn.disabled = busy;
      if (activeQuickTaskKind === 'semantic') {
        emptyEvolveBtn.setAttribute('aria-busy', 'true');
      } else {
        emptyEvolveBtn.removeAttribute('aria-busy');
      }
      if (suggest) {
        emptyEvolveBtn.removeAttribute('hidden');
      } else {
        emptyEvolveBtn.setAttribute('hidden', '');
      }
    }
  }

  function updateSummaryDom() {
    const pending = Number(summaryData?.inboxByStatus?.pending ?? 0);
    const activeMem = Number(summaryData?.memoriesByStatus?.active ?? 0);
    const signalsTotal = Number(summaryData?.signalsTotal ?? 0);
    const signalsPending = Number(summaryData?.signalsUnprocessed ?? 0);
    const breakdown = summaryData?.signalsBreakdown;
    statPendingEl.textContent = `待审提案 ${pending}`;
    statPendingEl.classList.toggle('is-warn', pending > 0);
    inboxSubBadge.textContent = String(pending);
    inboxSubBadge.classList.toggle('has-items', pending > 0);
    statMemoriesEl.textContent = `生效记忆 ${activeMem}`;

    if (breakdown && typeof breakdown === 'object') {
      const detPending = Number(breakdown.deterministicPending || 0);
      const evoPending = Number(breakdown.evolvePending || 0);
      if (detPending > 0 && evoPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（规则候选 ${detPending} · 待 /evolve ${evoPending}）`;
      } else if (detPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（规则候选 ${detPending}）`;
      } else if (evoPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（待 /evolve ${evoPending}）`;
      } else if (signalsPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（待处理 ${signalsPending}）`;
      } else {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}`;
      }
    } else {
      statSignalsEl.textContent = signalsPending > 0
        ? `摩擦信号 ${signalsTotal}（待掘 ${signalsPending}）`
        : `摩擦信号 ${signalsTotal}`;
    }
    statSignalsEl.title = buildSignalsTooltip(breakdown, signalsPending);

    if (summaryData?.exclusiveLockActive) {
      statMaintainerEl.textContent = '挖掘器运行中';
      statMaintainerEl.className = 'inline-metric-chip is-warn';
    } else if (summaryData?.maintainerStatus?.lastError) {
      statMaintainerEl.textContent = '维护器异常';
      statMaintainerEl.className = 'inline-metric-chip is-warn';
      statMaintainerEl.title = summaryData.maintainerStatus.lastError;
    } else if (summaryData?.maintainerStatus?.lastMiningAt) {
      statMaintainerEl.textContent = `最近挖掘 ${formatDateTime(summaryData.maintainerStatus.lastMiningAt)}`;
      statMaintainerEl.className = 'inline-metric-chip is-positive';
    } else {
      statMaintainerEl.textContent = '维护器待命';
      statMaintainerEl.className = 'inline-metric-chip';
    }

    if (typeof options.onPendingCountChange === 'function') {
      const globalPending = Number(summaryData?.globalInboxPending ?? pending);
      options.onPendingCountChange(globalPending);
    }

    const nextWsList = Array.isArray(summaryData?.observedWorkspaces)
      ? summaryData.observedWorkspaces
      : [];
    observedWorkspaces = nextWsList.filter(
      (item): item is EvolutionWorkspaceOption => Boolean(item && typeof item.workspaceRoot === 'string' && item.workspaceRoot.trim())
    );
    const prevVal = selectedWorkspaceRoot;
    wsSelect.textContent = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = '全部观察工作区';
    wsSelect.appendChild(allOpt);
    for (const ws of observedWorkspaces) {
      const opt = document.createElement('option');
      opt.value = ws.workspaceRoot;
      opt.textContent = ws.name ? `${ws.name} (${ws.workspaceHash.slice(0, 6)})` : ws.workspaceRoot;
      opt.title = ws.workspaceRoot;
      wsSelect.appendChild(opt);
    }
    if (prevVal && observedWorkspaces.some((w) => w.workspaceRoot === prevVal)) {
      wsSelect.value = prevVal;
    } else {
      selectedWorkspaceRoot = '';
      wsSelect.value = '';
    }

    if (!inboxLoading && !inboxError && inboxItems.length === 0 && inboxStatusFilter === 'pending' && !inboxKindFilter) {
      const existingEmptyHint = panelInbox.querySelector('#evo-inbox-empty-hint');
      if (existingEmptyHint) {
        existingEmptyHint.textContent = buildInboxEmptyHint();
        const showDecidedBtn = panelInbox.querySelector('#btn-evo-show-decided-inbox') as HTMLButtonElement | null;
        if (showDecidedBtn) {
          const decidedCount = getDecidedInboxCount();
          if (decidedCount > 0) {
            showDecidedBtn.textContent = `查看已审批记录（${decidedCount}）`;
            showDecidedBtn.removeAttribute('hidden');
          } else {
            showDecidedBtn.setAttribute('hidden', '');
          }
        }
      } else {
        renderInbox();
      }
    }
    memoryConsole.updateEmptyHint();
    syncQuickTaskButtons();
  }

  function clearLoadingTimer(kind: 'inbox' | 'policy') {
    if (kind === 'inbox' && inboxLoadingTimer !== null) {
      window.clearTimeout(inboxLoadingTimer);
      inboxLoadingTimer = null;
    } else if (kind === 'policy' && policyLoadingTimer !== null) {
      window.clearTimeout(policyLoadingTimer);
      policyLoadingTimer = null;
    }
  }

  // ---------------- 收件箱渲染与请求 ----------------
  function renderInbox() {
    panelInbox.textContent = '';

    const hasFilters = Boolean(linkedProposalId || inboxStatusFilter !== 'pending' || inboxKindFilter);
    const visibleItems = inboxItems.filter((item) => {
      if (inboxStatusFilter && item.status !== inboxStatusFilter) return false;
      if (inboxKindFilter && item.targetKind !== inboxKindFilter) return false;
      return true;
    });

    const toolbar = createEl('search', 'evo-toolbar');
    toolbar.setAttribute('aria-label', '筛选演进提案收件箱');

    const filterGroup = createEl('div', 'filter-group');

    const statusItem = createEl('div', 'filter-item');
    const statusLabel = createEl('label', '', '状态');
    statusLabel.setAttribute('for', 'evo-inbox-status');
    const statusSel = createEl('select', 'evo-select') as HTMLSelectElement;
    statusSel.id = 'evo-inbox-status';
    for (const [v, lbl] of [
      ['pending', '待审批（默认）'],
      ['', '全部状态'],
      ['approved', '已采纳'],
      ['rejected', '已驳回']
    ]) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = lbl;
      statusSel.appendChild(opt);
    }
    statusSel.value = inboxStatusFilter;
    statusSel.addEventListener('change', () => {
      linkedProposalId = 0;
      inboxStatusFilter = statusSel.value;
      void loadInbox();
    });
    statusItem.append(statusLabel, statusSel);

    const kindItem = createEl('div', 'filter-item');
    const kindLabel = createEl('label', '', '目标类型');
    kindLabel.setAttribute('for', 'evo-inbox-kind');
    const kindSel = createEl('select', 'evo-select') as HTMLSelectElement;
    kindSel.id = 'evo-inbox-kind';
    const allKindOpt = document.createElement('option');
    allKindOpt.value = '';
    allKindOpt.textContent = '全部类型';
    kindSel.appendChild(allKindOpt);
    for (const [k, meta] of Object.entries(TARGET_KIND_META)) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = meta.label;
      kindSel.appendChild(opt);
    }
    kindSel.value = inboxKindFilter;
    kindSel.addEventListener('change', () => {
      linkedProposalId = 0;
      inboxKindFilter = kindSel.value;
      void loadInbox();
    });
    kindItem.append(kindLabel, kindSel);

    filterGroup.append(statusItem, kindItem);
    const metaRight = createEl('div', 'toolbar-right');
    metaRight.appendChild(createEl('span', 'events-summary evo-tabular', `当前展示 ${visibleItems.length} 条提案`));
    const pendingVisible = visibleItems.filter(batchEligible);
    for (const id of [...batchSelected]) {
      if (!pendingVisible.some((i) => i.id === id)) batchSelected.delete(id);
    }
    if (pendingVisible.length > 1) {
      const selectedCount = batchSelected.size;
      const batchBox = createEl('div', 'evo-batch-bar');
      batchBox.setAttribute('aria-label', '批量审批');
      const selAll = createEl('input') as HTMLInputElement;
      selAll.type = 'checkbox';
      selAll.id = 'evo-batch-select-all';
      selAll.checked = selectedCount > 0 && selectedCount === pendingVisible.length;
      selAll.disabled = decidingBatch.active;
      const selAllLabel = createEl('label', 'evo-inline-label', '全选可批量项');
      selAllLabel.setAttribute('for', 'evo-batch-select-all');
      selAll.addEventListener('change', () => {
        batchSelected.clear();
        if (selAll.checked) pendingVisible.forEach((i) => batchSelected.add(i.id));
        renderInbox();
      });
      const countEl = createEl('span', 'events-summary evo-tabular', `已选 ${selectedCount} 条`);
      countEl.id = 'evo-batch-count';
      const btnBatchApprove = createEl('button', 'btn btn-sm btn-accent', '批量采纳') as HTMLButtonElement;
      btnBatchApprove.id = 'btn-evo-batch-approve';
      btnBatchApprove.type = 'button';
      btnBatchApprove.disabled = selectedCount === 0 || decidingBatch.active;
      btnBatchApprove.addEventListener('click', () => { void handleBatchDecision('approve'); });
      const btnBatchReject = createEl('button', 'btn btn-sm btn-danger', '批量驳回') as HTMLButtonElement;
      btnBatchReject.id = 'btn-evo-batch-reject';
      btnBatchReject.type = 'button';
      btnBatchReject.disabled = selectedCount === 0 || decidingBatch.active;
      btnBatchReject.addEventListener('click', () => { void handleBatchDecision('reject'); });
      batchBox.append(selAll, selAllLabel, countEl, btnBatchApprove, btnBatchReject);
      metaRight.appendChild(batchBox);
    }
    toolbar.append(filterGroup, metaRight);
    panelInbox.append(toolbar);
    if (linkedProposalId) {
      const leave = createButton(`正在查看提案 #${linkedProposalId} · 返回待审列表`, 'btn btn-sm', 'btn-evo-leave-proposal');
      leave.addEventListener('click', () => {
        linkedProposalId = 0;
        inboxStatusFilter = 'pending';
        void loadInbox();
      });
      toolbar.appendChild(leave);
    } else {
      panelInbox.appendChild(changeReview.root);
    }

    if (inboxShowLoading && !inboxLoadedOnce) {
      const box = createEl('div', 'evo-state-box');
      box.appendChild(createEl('p', 'hint', '正在加载演进提案收件箱…'));
      panelInbox.appendChild(box);
      return;
    }

    if (inboxError) {
      const errBox = createEl('div', 'evo-state-box is-error');
      errBox.appendChild(createEl('p', 'evo-error-text', `收件箱加载失败：${inboxError}`));
      const retryBtn = createEl('button', 'btn btn-sm', '重试') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { void loadInbox(); });
      errBox.appendChild(retryBtn);
      panelInbox.appendChild(errBox);
      return;
    }

    if (visibleItems.length === 0) {
      const emptyBox = createEl('div', 'evo-state-box');
      const emptyHint = linkedProposalId ? '未找到关联提案，请刷新报告核对。' : hasFilters ? '当前筛选条件下无匹配演进提案。' : buildInboxEmptyHint();
      const emptyHintEl = createEl('p', 'hint', emptyHint);
      emptyHintEl.id = 'evo-inbox-empty-hint';
      emptyBox.appendChild(emptyHintEl);
      if (hasFilters) {
        const resetBtn = createEl('button', 'btn btn-sm', '清除筛选') as HTMLButtonElement;
        resetBtn.id = 'btn-evo-reset-inbox-filter';
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => {
          linkedProposalId = 0;
          inboxStatusFilter = 'pending';
          inboxKindFilter = '';
          void loadInbox().then(() => {
            const firstSel = panelInbox.querySelector('#evo-inbox-status') as HTMLElement | null;
            if (firstSel && isElementFocusableSafe(firstSel)) firstSel.focus();
          });
        });
        emptyBox.appendChild(resetBtn);
      } else {
        const emptyActions = createEl('div', 'evo-empty-actions');
        const emptyEvolveBtn = createEl('button', 'btn btn-sm is-suggested', '一键语义提炼（/evolve）') as HTMLButtonElement;
        emptyEvolveBtn.id = 'btn-evo-empty-semantic-evolve';
        emptyEvolveBtn.type = 'button';
        emptyEvolveBtn.disabled = activeQuickTaskKind !== null;
        if (activeQuickTaskKind === 'semantic') {
          emptyEvolveBtn.setAttribute('aria-busy', 'true');
        }
        if (!shouldSuggestSemanticEvolve()) {
          emptyEvolveBtn.setAttribute('hidden', '');
        }
        emptyEvolveBtn.addEventListener('click', () => {
          void runQuickTask('semantic');
        });

        const decidedCount = getDecidedInboxCount();
        const showDecidedBtn = createEl(
          'button',
          'btn btn-sm btn-ghost',
          `查看已审批记录（${decidedCount}）`
        ) as HTMLButtonElement;
        showDecidedBtn.id = 'btn-evo-show-decided-inbox';
        showDecidedBtn.type = 'button';
        if (decidedCount <= 0) {
          showDecidedBtn.setAttribute('hidden', '');
        }
        showDecidedBtn.addEventListener('click', () => {
          inboxStatusFilter = '';
          void loadInbox();
        });

        emptyActions.append(emptyEvolveBtn, showDecidedBtn);
        emptyBox.appendChild(emptyActions);
      }
      panelInbox.appendChild(emptyBox);
      return;
    }

    const list = createEl('div', 'evo-cards-list');
    for (const item of visibleItems) {
      const card = createEl('article', 'card evo-item-card');
      card.setAttribute('data-proposal-id', String(item.id));
      const wsInfo = resolveWorkspaceDisplay(item.workspaceHash, item.workspaceName, item.workspaceRoot);

      const head = createEl('div', 'evo-item-head');
      const titleWrap = createEl('div', 'evo-item-title-wrap');
      if (pendingVisible.length > 1 && pendingVisible.includes(item)) {
        const pick = createEl('input', 'evo-batch-pick') as HTMLInputElement;
        pick.type = 'checkbox';
        pick.setAttribute('data-evo-select', String(item.id));
        pick.setAttribute('aria-label', `选中提案「${item.title || item.id}」`);
        pick.checked = batchSelected.has(item.id);
        pick.disabled = decidingBatch.active;
        pick.addEventListener('change', () => {
          if (pick.checked) batchSelected.add(item.id);
          else batchSelected.delete(item.id);
          renderInbox();
        });
        titleWrap.appendChild(pick);
      }
      titleWrap.appendChild(createEl('h3', 'evo-item-title', item.title || `提案 #${item.id}`));

      const badges = createEl('div', 'evo-badges');
      const kindMeta = TARGET_KIND_META[item.targetKind] || { label: item.targetKind, tone: 'is-muted' };
      badges.appendChild(createEl('span', `status-pill ${kindMeta.tone}`, kindMeta.label));

      if (wsInfo) {
        const wsBadge = createEl('span', 'inline-metric-chip evo-project-chip', `项目：${wsInfo.name}`);
        wsBadge.setAttribute('data-proposal-project', wsInfo.name);
        wsBadge.title = wsInfo.root
          ? `关联工作区：${wsInfo.root}`
          : `关联工作区哈希：${wsInfo.hash}`;
        badges.appendChild(wsBadge);
      }

      const stMeta = INBOX_STATUS_META[item.status] || { label: item.status, tone: 'is-muted' };
      badges.appendChild(createEl('span', `status-pill ${stMeta.tone}`, stMeta.label));

      if (typeof item.estimatedTokenTax === 'number' && Number.isFinite(item.estimatedTokenTax)) {
        badges.appendChild(createEl('span', 'inline-metric-chip evo-tabular', `上下文税 ~${item.estimatedTokenTax} tok`));
      }
      head.append(titleWrap, badges);
      card.appendChild(head);

      if (item.rationale) {
        card.appendChild(createEl('p', 'evo-item-rationale', item.rationale));
      }
      if (item.targetKind === 'memory_update') {
        card.appendChild(renderMemoryUpdateDiff(item));
      }
      if (isReport(item)) {
        const links = createEl('div', 'evo-item-actions');
        const runId = Number(item.evidence.runId);
        if (Number.isSafeInteger(runId) && runId > 0) {
          const report = createButton(`查看提炼报告 #${runId}`);
          report.setAttribute('data-evo-report', String(runId));
          report.addEventListener('click', () => openReport(runId));
          links.appendChild(report);
        }
        links.appendChild(createEl('span', 'hint', '绑定原项目与落地范围'));
        const related = new Set([item.draftPayload?.memoryId, ...(Array.isArray(item.evidence.memoryIds) ? item.evidence.memoryIds : [])]);
        for (const id of related) {
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) continue;
          const memory = createButton(`记忆 #${id}`, 'btn btn-sm btn-ghost');
          memory.setAttribute('data-evo-memory', String(id));
          memory.addEventListener('click', () => openMemory(id));
          links.appendChild(memory);
        }
        card.appendChild(links);
        if (MEMORY_TARGET_KINDS.has(item.targetKind)) {
          const draft = item.draftPayload || {};
          for (const key of ['title', 'description', 'guidance', 'body', 'why', 'howToApply']) {
            if (draft[key]) card.appendChild(createEl('p', 'evo-mc-text', String(draft[key])));
          }
        }
        if (item.evidence.sourceKind === 'review' && (item.targetKind === 'rule_patch' ||
            item.targetKind === 'tier_change' && item.draftPayload?.toTier === 'T3')) {
          card.appendChild(createEl('p', 'hint', REVIEW_GATE));
        }
      }

      const rec = buildRecommendationInfo(item, wsInfo?.name || '');
      if (MEMORY_TARGET_KINDS.has(item.targetKind) && Array.isArray(item.draftPayload?.triggers)) {
        const labels: Record<string, string> = { keyword: '关键词', command: '命令', error_category: '报错', path: '路径', behavior: '行为' };
        for (const t of item.draftPayload.triggers) {
          if (t && labels[t.kind]) card.appendChild(createEl('p', 'hint', labels[t.kind] + ' · ' + t.value));
        }
      }
      const recLine = createEl('div', 'evo-recommend-line');
      recLine.setAttribute('data-proposal-recommendation', item.targetKind);
      recLine.appendChild(createEl('span', 'evo-recommend-label', isReport(item) ? '提案目标：' : '推荐落地：'));
      recLine.appendChild(createEl('span', 'evo-recommend-text', rec.summary));
      if (rec.reason) {
        recLine.appendChild(createEl('span', 'evo-recommend-reason', ` · 理由：${rec.reason}`));
      }
      card.appendChild(recLine);

      const evidenceBox = createEl('div', 'evo-evidence-line');
      evidenceBox.appendChild(createEl('span', 'evo-evidence-label', '依据摘要：'));
      evidenceBox.appendChild(createEl('span', 'evo-evidence-text', summarizeEvidence(item.evidence)));
      card.appendChild(evidenceBox);
      const evidenceDetails = renderEvidenceDetails(item);
      if (evidenceDetails) card.appendChild(evidenceDetails);

      const metaFoot = createEl('div', 'evo-item-foot');
      const timeMeta = createEl(
        'span',
        'hint evo-tabular',
        `创建于 ${formatDateTime(item.createdMs)}${item.decidedMs ? ` · 决策于 ${formatDateTime(item.decidedMs)}` : ''}`
      );
      metaFoot.appendChild(timeMeta);

      if (item.status === 'pending') {
        const actions = createEl('div', 'evo-item-actions');
        const busy = decidingIds.has(item.id);

        if (MEMORY_TARGET_KINDS.has(item.targetKind) && !isReport(item)) {
          const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
          const draftStackTag = typeof draft.stackTag === 'string' ? draft.stackTag.trim() : '';
          const canTargetProjectPrivate = Boolean(wsInfo || selectedWorkspaceRoot);
          const canTargetProjectShared = Boolean(wsInfo?.root || selectedWorkspaceRoot);
          const projectDisplay = wsInfo?.name || extractPathTailName(selectedWorkspaceRoot) || '当前项目';
          const optionsList: Array<{ value: EvolutionTargetKind; label: string }> = [];

          if (canTargetProjectPrivate || item.targetKind === 'memory_private') {
            optionsList.push({
              value: 'memory_private',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_private}（${projectDisplay}）`
            });
          }
          if (canTargetProjectShared || item.targetKind === 'memory_shared') {
            optionsList.push({
              value: 'memory_shared',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_shared}（${projectDisplay}）`
            });
          }
          if (draftStackTag || item.targetKind === 'memory_stack') {
            optionsList.push({
              value: 'memory_stack',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_stack}（${draftStackTag || 'stack'}）`
            });
          }
          optionsList.push({
            value: 'memory_global',
            label: `${MEMORY_TARGET_SHORT_LABELS.memory_global}（跨项目）`
          });

          const savedChoice = selectedProposalTargets.get(item.id);
          let chosenKind: EvolutionTargetKind = savedChoice && optionsList.some((o) => o.value === savedChoice)
            ? savedChoice
            : item.targetKind;
          if (!optionsList.some((o) => o.value === chosenKind)) {
            chosenKind = optionsList[0].value;
          }

          const pickerWrap = createEl('div', 'evo-target-picker');
          const pickerLabel = createEl('label', 'evo-inline-label', '落地范围');
          const pickerId = `evo-proposal-target-${item.id}`;
          pickerLabel.setAttribute('for', pickerId);
          const targetSel = createEl('select', 'evo-select evo-target-select') as HTMLSelectElement;
          targetSel.id = pickerId;
          targetSel.setAttribute('data-evo-target-select', String(item.id));
          targetSel.disabled = busy;
          for (const optDef of optionsList) {
            const opt = document.createElement('option');
            opt.value = optDef.value;
            opt.textContent = optDef.value === item.targetKind ? `${optDef.label} · 推荐` : optDef.label;
            targetSel.appendChild(opt);
          }
          targetSel.value = chosenKind;
          pickerWrap.append(pickerLabel, targetSel);

          const initApproveMeta = getApproveButtonMeta(chosenKind);
          const btnApprove = createEl('button', 'btn btn-sm btn-accent', initApproveMeta.label) as HTMLButtonElement;
          btnApprove.type = 'button';
          btnApprove.setAttribute('data-evo-action', initApproveMeta.action);
          btnApprove.setAttribute('data-evo-target-kind', chosenKind);
          btnApprove.disabled = busy;
          if (busy) btnApprove.setAttribute('aria-busy', 'true');

          targetSel.addEventListener('change', () => {
            const nextKind = targetSel.value as EvolutionTargetKind;
            chosenKind = nextKind;
            selectedProposalTargets.set(item.id, nextKind);
            const nextMeta = getApproveButtonMeta(nextKind);
            btnApprove.textContent = nextMeta.label;
            btnApprove.setAttribute('data-evo-action', nextMeta.action);
            btnApprove.setAttribute('data-evo-target-kind', nextKind);
          });

          btnApprove.addEventListener('click', () => {
            const activeKind = (targetSel.value as EvolutionTargetKind) || chosenKind;
            const meta = getApproveButtonMeta(activeKind);
            void handleDecideProposal(item, meta.action, btnApprove, activeKind);
          });

          const btnReject = createEl('button', 'btn btn-sm btn-danger', '驳回') as HTMLButtonElement;
          btnReject.type = 'button';
          btnReject.setAttribute('data-evo-action', 'reject');
          btnReject.disabled = busy;
          if (busy) btnReject.setAttribute('aria-busy', 'true');
          btnReject.addEventListener('click', () => {
            void handleDecideProposal(item, 'reject', btnReject);
          });

          actions.append(pickerWrap, btnApprove, btnReject);
        } else {
          const approveMeta = getApproveButtonMeta(item.targetKind, item.draftPayload);
          if (requiresReview(item)) approveMeta.label = '核对' + reviewDescription(item).label;
          const btnApprove = createEl('button', 'btn btn-sm btn-accent', approveMeta.label) as HTMLButtonElement;
          btnApprove.type = 'button';
          btnApprove.setAttribute('data-evo-action', approveMeta.action);
          btnApprove.setAttribute('data-evo-target-kind', item.targetKind);
          btnApprove.disabled = busy;
          if (busy) btnApprove.setAttribute('aria-busy', 'true');
          btnApprove.addEventListener('click', () => {
            void handleDecideProposal(item, approveMeta.action, btnApprove, item.targetKind);
          });

          const btnReject = createEl('button', 'btn btn-sm btn-danger', '驳回') as HTMLButtonElement;
          btnReject.type = 'button';
          btnReject.setAttribute('data-evo-action', 'reject');
          btnReject.disabled = busy;
          if (busy) btnReject.setAttribute('aria-busy', 'true');
          btnReject.addEventListener('click', () => {
            void handleDecideProposal(item, 'reject', btnReject);
          });

          if (missingSharedVersion(item)) {
            actions.appendChild(createEl('span', 'hint', '旧提案缺少共享原件版本。请同步仓库，在记忆台核对后重新提交。'));
          } else if (!isLegacyCleanup(item) && (!requiresReview(item) || item.memoryBefore)) {
            actions.appendChild(btnApprove);
          }
          actions.appendChild(btnReject);
        }

        metaFoot.appendChild(actions);
      }

      card.appendChild(metaFoot);
      list.appendChild(card);
    }

    panelInbox.appendChild(list);
  }


  function renderEvidenceDetails(item: EvolutionInboxItem): HTMLElement | null {
    const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
    const convIds = extractConversationIds(evidence);
    const quotes = extractQuotes(evidence);
    const keys = Object.keys(evidence).filter((k) => evidence[k] !== undefined && evidence[k] !== null);
    if (convIds.length === 0 && quotes.length === 0 && keys.length === 0) return null;
    const det = createEl('details', 'evo-evidence-details');
    det.setAttribute('data-proposal-evidence', String(item.id));
    det.appendChild(createEl('summary', 'evo-evidence-summary', `展开证据${convIds.length > 0 ? `（${convIds.length} 个会话）` : ''}`));
    for (const q of quotes) det.appendChild(createEl('blockquote', 'evo-evidence-quote', q));
    if (convIds.length > 0) {
      const row = createEl('div', 'evo-evidence-convs');
      for (const id of convIds) {
        const btn = createEl('button', 'btn btn-sm btn-ghost', `会话 ${id.slice(0, 8)}`) as HTMLButtonElement;
        btn.type = 'button';
        btn.title = id;
        btn.setAttribute('data-conversation-id', id);
        btn.disabled = typeof options.onNavigateConversation !== 'function';
        btn.addEventListener('click', () => options.onNavigateConversation?.(id));
        row.appendChild(btn);
      }
      det.appendChild(row);
    }
    const dl = createEl('dl', 'evo-evidence-fields');
    for (const k of keys.slice(0, 12)) {
      const v = evidence[k];
      let text = '';
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') text = String(v);
      else {
        try {
          text = JSON.stringify(v);
        } catch {
          text = String(v);
        }
      }
      if (text.length > 400) text = `${text.slice(0, 400)}…`;
      dl.append(createEl('dt', '', k), createEl('dd', '', text));
    }
    det.appendChild(dl);
    return det;
  }

  async function handleBatchDecision(kind: 'approve' | 'reject') {
    if (decidingBatch.active) return;
    const targets = inboxItems.filter((i) => batchSelected.has(i.id) && batchEligible(i));
    if (targets.length === 0) return;
    const plan = targets.map((item) => {
      const effectiveKind: EvolutionTargetKind = kind === 'reject' || isReport(item)
        ? item.targetKind
        : (selectedProposalTargets.get(item.id) || item.targetKind);
      const repoWrite = kind === 'approve' && (
        REPO_SHARED_WRITE_KINDS.has(effectiveKind) ||
        (effectiveKind === 'memory_update' && item.memoryBefore?.scope === 'project_shared')
      );
      const meta = getApproveButtonMeta(effectiveKind, item.draftPayload);
      return {
        item,
        effectiveKind,
        repoWrite,
        action: kind === 'reject' ? 'reject' : (repoWrite && REPO_SHARED_WRITE_KINDS.has(effectiveKind) ? 'approve_shared' : meta.action),
        path: repoWrite ? (effectiveKind === 'memory_update' ? '.tiangong/memory.json' : resolveProposalSharedPath(item, effectiveKind)) : ''
      };
    });
    if (kind === 'reject') {
      const answer = await choiceDialog.ask({
        title: '批量驳回',
        message: `驳回选中的 ${plan.length} 条提案？驳回后不再出现在待审列表。`,
        okLabel: '驳回',
        danger: true
      });
      if (!answer.ok) return;
    } else if (plan.some((p) => p.repoWrite)) {
      const paths = [...new Set(plan.filter((p) => p.repoWrite).map((p) => p.path))];
      const confirmed = await confirmSharedWrite(
        '确认批量写入仓库共享文件',
        `将批准 ${plan.length} 条提案，其中 ${plan.filter((p) => p.repoWrite).length} 条会写入以下仓库文件（随 Git 共享）：`,
        paths.join('、')
      );
      if (disposed || !confirmed) return;
    }
    decidingBatch.active = true;
    renderInbox();
    let ok = 0;
    const failed: string[] = [];
    for (const p of plan) {
      if (kind === 'approve' && isLegacyCleanup(p.item)) {
        failed.push(`${p.item.title}（旧提案已失效，请驳回）`);
        continue;
      }
      const matchedWs = p.item.workspaceHash
        ? (observedWorkspaces.find((w) => w.workspaceHash === p.item.workspaceHash)?.workspaceRoot || p.item.workspaceRoot || '')
        : '';
      try {
        const res = await options.callHost('evolution.decideProposal', {
          id: p.item.id,
          proposalId: p.item.id,
          action: p.action,
          workspaceRoot: (matchedWs || (!isReport(p.item) && selectedWorkspaceRoot)) || undefined,
          ...(kind === 'approve' && MEMORY_TARGET_KINDS.has(p.item.targetKind) ? { targetKind: p.effectiveKind } : {}),
          ...(p.repoWrite ? { confirmSharedWrite: true } : {})
        }) as Record<string, unknown> | null;
        if (res && res.requiresConfirmation === true) {
          failed.push(`${p.item.title}（需要单独确认写入路径）`);
        } else if (res?.ok !== true) {
          failed.push(`${p.item.title}（${res?.error || '未确认审批结果'}）`);
        } else {
          ok += 1;
          selectedProposalTargets.delete(p.item.id);
        }
      } catch (err: any) {
        failed.push(`${p.item.title}（${err?.message || '处理失败'}）`);
      }
      if (disposed) return;
    }
    decidingBatch.active = false;
    batchSelected.clear();
    const verb = kind === 'reject' ? '驳回' : '采纳';
    const message = failed.length > 0 ? `批量${verb}：成功 ${ok} 条，失败 ${failed.length} 条：${failed.slice(0, 3).join('；')}` : `已批量${verb} ${ok} 条提案`;
    options.onStatus?.(message, failed.length > 0);
    setTaskFeedback(message, failed.length > 0);
    memoryConsole.markStale();
    skillLibrary.markStale();
    await Promise.all([loadSummary(), loadInbox()]);
  }

  async function loadInbox() {
    const seq = ++inboxSeq;
    void changeReview.load();
    inboxLoading = true;
    inboxError = '';
    clearLoadingTimer('inbox');
    inboxLoadingTimer = window.setTimeout(() => {
      inboxLoadingTimer = null;
      if (!disposed && seq === inboxSeq && inboxLoading) {
        inboxShowLoading = true;
        renderInbox();
      }
    }, 150);

    try {
      const wsHash = getSelectedWorkspaceHash();
      const res = await options.callHost('evolution.listInbox', {
        ...(linkedProposalId ? { proposalId: linkedProposalId } : { workspaceHash: wsHash || undefined }),
        status: inboxStatusFilter || undefined,
        targetKind: inboxKindFilter || undefined,
        limit: 100
      });
      if (disposed || seq !== inboxSeq) return;
      if (res?.ok === false) throw new Error(res.error || '未能读取提案');
      inboxItems = normalizeListResponse<EvolutionInboxItem>(res, ['items', 'proposals'])
        .filter(i => !linkedProposalId || i.id === linkedProposalId);
      inboxLoadedOnce = true;
      inboxError = '';
    } catch (err: any) {
      if (disposed || seq !== inboxSeq) return;
      inboxError = err?.message || '读取收件箱失败';
    } finally {
      if (!disposed && seq === inboxSeq) {
        clearLoadingTimer('inbox');
        inboxLoading = false;
        inboxShowLoading = false;
        renderInbox();
      }
    }
  }

  async function handleDecideProposal(
    item: EvolutionInboxItem,
    action: 'approve_private' | 'approve_shared' | 'reject',
    triggerBtn: HTMLButtonElement,
    chosenTargetKind?: EvolutionTargetKind
  ) {
    if (decidingIds.has(item.id)) return;
    const matchedWs = item.workspaceHash
      ? (observedWorkspaces.find((w) => w.workspaceHash === item.workspaceHash)?.workspaceRoot || item.workspaceRoot || '')
      : '';
    const wsRoot = matchedWs || (!isReport(item) && selectedWorkspaceRoot) || '';
    if (action !== 'reject' && INDIVIDUAL_CHANGES.has(item.targetKind)) {
      decidingIds.add(item.id);
      triggerBtn.disabled = true;
      try {
        await changeReview.approve(item, matchedWs);
      } finally {
        decidingIds.delete(item.id);
        if (!disposed) renderInbox();
      }
      return;
    }
    const effectiveKind: EvolutionTargetKind = action === 'reject' || isReport(item)
      ? item.targetKind
      : (chosenTargetKind || selectedProposalTargets.get(item.id) || item.targetKind);
    const effectiveAction: 'approve_private' | 'approve_shared' | 'reject' = action === 'reject'
      ? 'reject'
      : (REPO_SHARED_WRITE_KINDS.has(effectiveKind) ? 'approve_shared' : action);
    let hasSharedWriteConfirm = false;
    let restoreActionFocusOnCancel = false;
    const predictedPath = resolveProposalSharedPath(item, effectiveKind);

    if (effectiveAction !== 'reject' && requiresReview(item)) {
      if (!item.memoryBefore || choiceDialog.isOpen()) return;
      const review = reviewDescription(item);
      const answer = await choiceDialog.ask({
        title: '确认' + review.target,
        message: review.effect,
        lines: [item.workspaceName || item.workspaceHash, item.memoryBefore.title || '', review.reason],
        danger: review.danger,
        okLabel: '批准' + review.label
      });
      if (!answer.ok || disposed) return;
    }
    if (effectiveAction !== 'reject' && REPO_SHARED_WRITE_KINDS.has(effectiveKind)) {
      if (isElementFocusableSafe(triggerBtn)) triggerBtn.focus();
      const confirmed = await confirmSharedWrite(
        '确认写入仓库共享文件',
        `将提案「${item.title}」写入仓库共享目录？该变更可能随 Git 提交给团队成员。`,
        predictedPath
      );
      if (disposed || !confirmed) return;
      hasSharedWriteConfirm = true;
    }

    const requestPayload: Record<string, unknown> = {
      id: item.id,
      proposalId: item.id,
      action: effectiveAction,
      workspaceRoot: wsRoot || undefined,
      ...(effectiveAction !== 'reject' && MEMORY_TARGET_KINDS.has(item.targetKind) ? { targetKind: effectiveKind } : {}),
      ...(hasSharedWriteConfirm ? { confirmSharedWrite: true } : {})
    };

    decidingIds.add(item.id);
    renderInbox();
    try {
      if (effectiveAction !== 'reject' && item.commandReminders?.length) {
        const result = await options.callHost('evolution.previewReminders', { proposalId: item.id, targetKind: effectiveKind });
        if (disposed || choiceDialog.isOpen()) return;
        if (JSON.stringify(result?.patterns) !== JSON.stringify(item.commandReminders)) {
          throw new Error('命令条件已变化，请刷新收件箱');
        }
        const answer = await choiceDialog.ask({
          title: '核对命令提醒范围',
          message: item.title, lines: reminderLines(result), danger: true, okLabel: '确认并批准'
        });
        if (!answer.ok || disposed) return;
      }
      let firstRes: any = await options.callHost('evolution.decideProposal', requestPayload);
      if (disposed) return;

      if (firstRes && firstRes.requiresConfirmation === true && !hasSharedWriteConfirm) {
        const targetPath = typeof firstRes.targetPath === 'string' && firstRes.targetPath.trim()
          ? firstRes.targetPath.trim()
          : predictedPath;
        const confirmed = await confirmSharedWrite(
          '确认写入仓库共享文件',
          `后端要求显式确认将提案「${item.title}」写入以下仓库相对路径：`,
          targetPath
        );
        if (disposed) return;
        if (!confirmed) {
          restoreActionFocusOnCancel = true;
          return;
        }
        firstRes = await options.callHost('evolution.decideProposal', {
          ...requestPayload,
          confirmSharedWrite: true
        });
        if (disposed) return;
      }

      if (firstRes?.ok !== true || firstRes.requiresConfirmation) {
        throw new Error(firstRes?.error || '未确认审批结果，请刷新核对');
      }
      selectedProposalTargets.delete(item.id);
      const label = effectiveAction === 'reject'
        ? '已驳回提案'
        : `已按「${TARGET_KIND_META[effectiveKind]?.label || effectiveKind}」采纳提案`;
      options.onStatus?.(`${label}：${item.title}`);
      setTaskFeedback(`${label}：${item.title}${firstRes.indexPending ? ' · 索引待更新' : ''}`);
      memoryConsole.markStale();
      skillLibrary.markStale();
      await Promise.all([loadSummary(), loadInbox()]);
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`提案处理失败：${err?.message || '请重试'}`, true);
        setTaskFeedback(`提案处理失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      decidingIds.delete(item.id);
      if (!disposed) {
        renderInbox();
        if (restoreActionFocusOnCancel) {
          const card = panelInbox.querySelector(`[data-proposal-id="${item.id}"]`);
          const nextBtn = card
            ? (card.querySelector(`[data-evo-action="${effectiveAction}"]`) || card.querySelector('[data-evo-action]'))
            : null;
          if (nextBtn && isElementFocusableSafe(nextBtn)) {
            try {
              nextBtn.focus({ preventScroll: true });
            } catch {
              try {
                nextBtn.focus();
              } catch {
                // 忽略模拟环境焦点恢复异常
              }
            }
          }
        }
      }
    }
  }

  // ---------------- 记忆台、技能库、迁移与导入、审查清单（独立模块） ----------------
  const memoryConsole = mountMemoryConsole(panelMemories, {
    callHost: options.callHost,
    getWorkspaces: () => observedWorkspaces,
    getSelectedWorkspace: () => ({ root: selectedWorkspaceRoot, hash: getSelectedWorkspaceHash() }),
    getArchivedCount: () => Number(summaryData?.memoriesByStatus?.archived ?? 0),
    resolveWorkspaceDisplay: (hash, name, rootPath) => resolveWorkspaceDisplay(hash, name, rootPath),
    dialog: choiceDialog,
    onStatus: (text, isError) => options.onStatus?.(text, isError),
    onNavigateConversation: options.onNavigateConversation,
    onOpenImportSettings: () => setActiveSubtab('migration'),
    onOpenInbox: (rules, memoryId) => {
      linkedProposalId = 0;
      if (rules) changeReview.openRules(memoryId);
      else {
        inboxStatusFilter = 'pending';
        inboxKindFilter = '';
      }
      inboxLoadedOnce = false;
      setActiveSubtab('inbox');
    },
    onOpenReport: openReport,
    onDataChanged: () => { inboxLoadedOnce = false; void loadSummary(); }
  });
  function openReport(id: number) {
    activity.selectReport(id);
    setActiveSubtab('reports');
    btnSubReports.focus();
  }
  function openMemory(id: number) {
    setActiveSubtab('memories');
    memoryConsole.showMemory(id);
  }
  const activity = mountEvolutionActivity(panelDashboard, panelReports, {
    callHost: options.callHost,
    workspaceHash: getSelectedWorkspaceHash,
    workspaceName: (hash) => resolveWorkspaceDisplay(hash)?.name || '全局',
    settings: options.onOpenEvolutionSettings,
    busy: () => activeQuickTaskKind !== null,
    conversation: options.onNavigateConversation,
    openReport,
    openMemory,
    openProposal(id) {
      linkedProposalId = id;
      inboxStatusFilter = '';
      inboxKindFilter = '';
      batchSelected.clear();
      inboxLoadedOnce = false;
      inboxItems = [];
      inboxShowLoading = true;
      renderInbox();
      setActiveSubtab('inbox');
      btnSubInbox.focus();
    },
    reconsider: (id, topic) => { void confirmLaunch('reconsider', id, topic); }
  });
  const skillLibrary = mountSkillLibrary(panelSkills, {
    callHost: options.callHost,
    dialog: choiceDialog,
    onStatus: (text, isError) => options.onStatus?.(text, isError)
  });
  const migrationImport = mountMigrationImport(panelMigration, {
    callHost: options.callHost,
    dialog: choiceDialog,
    getWorkspaces: () => observedWorkspaces,
    onStatus: (text, isError) => options.onStatus?.(text, isError),
    onDataChanged: () => {
      void loadSummary();
      memoryConsole.markStale();
    }
  });
  const reviewChecklist = mountReviewChecklist(panelReview, {
    callHost: options.callHost,
    getWorkspaceRoot: () => getSelectedWorkspaceEffectiveRoot()
  });

  // ---------------- 画像与策略渲染与请求 ----------------  // ---------------- 画像与策略渲染与请求 ----------------
  function renderPolicy() {
    panelPolicy.textContent = '';

    const activeWs = getSelectedWorkspaceEffectiveRoot();

    if (policyShowLoading && !policyLoadedOnce) {
      const box = createEl('div', 'evo-state-box');
      box.appendChild(createEl('p', 'hint', '正在解析当前工作区项目画像与生效策略…'));
      panelPolicy.appendChild(box);
      return;
    }

    if (policyError) {
      const errBox = createEl('div', 'evo-state-box is-error');
      errBox.appendChild(createEl('p', 'evo-error-text', `加载画像与策略失败：${policyError}`));
      const retryBtn = createEl('button', 'btn btn-sm', '重试') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { void loadPolicy(); });
      errBox.appendChild(retryBtn);
      panelPolicy.appendChild(errBox);
      return;
    }

    if (!policyData && !activeWs) {
      const emptyBox = createEl('div', 'evo-state-box');
      emptyBox.appendChild(createEl('p', 'hint', '暂未检测到已观察到的本机工作区；运行一次会话后将自动生成画像与生效策略视图。'));
      panelPolicy.appendChild(emptyBox);
      return;
    }

    if (!policyData) {
      const emptyBox = createEl('div', 'evo-state-box');
      emptyBox.appendChild(createEl('p', 'hint', '暂无策略快照数据。'));
      panelPolicy.appendChild(emptyBox);
      return;
    }

    // L4 一次性轻量模式建议横幅
    if (policyData.lightModeSuggestion?.shouldSuggest) {
      const banner = createEl('div', 'inline-alert evo-light-banner');
      banner.id = 'evo-light-mode-banner';
      const txtWrap = createEl('div', 'inline-alert-text');
      txtWrap.appendChild(createEl('strong', '', '建议切换为轻量模式（L4 局部提醒）'));
      txtWrap.appendChild(createEl(
        'span',
        'hint',
        policyData.lightModeSuggestion.reason || '检测到当前目录偏文档或非 Git 工程，轻量模式可减少重工程审改阻断。'
      ));

      const bannerActions = createEl('div', 'evo-item-actions');
      const btnSwitchLight = createEl('button', 'btn btn-sm btn-accent', '切换为轻量模式') as HTMLButtonElement;
      btnSwitchLight.id = 'btn-evo-accept-light';
      btnSwitchLight.type = 'button';
      btnSwitchLight.disabled = policyMutating;
      btnSwitchLight.addEventListener('click', () => {
        void handleSetProfile('light_mode');
      });

      const btnDismissLight = createEl('button', 'btn btn-sm btn-ghost', '不再提示') as HTMLButtonElement;
      btnDismissLight.id = 'btn-evo-dismiss-light';
      btnDismissLight.type = 'button';
      btnDismissLight.disabled = policyMutating;
      btnDismissLight.addEventListener('click', () => {
        void handleDismissLightSuggestion();
      });

      bannerActions.append(btnSwitchLight, btnDismissLight);
      banner.append(txtWrap, bannerActions);
      panelPolicy.appendChild(banner);
    }

    // 画像与切换卡片
    const profileCard = createEl('section', 'card card-wide evo-profile-card');
    const profileHead = createEl('div', 'card-head-bar');
    const headLeft = createEl('div', 'card-head-title');
    headLeft.appendChild(createEl('h3', 'card-heading', '项目画像与运行模式'));
    const curProfile = policyData.profile || 'heavy_engineering';
    const srcMeta = POLICY_SOURCE_META[policyData.profileSource] || { label: policyData.profileSource, tone: 'is-muted' };
    headLeft.appendChild(createEl('span', `status-pill ${srcMeta.tone}`, `当前：${PROFILE_LABELS[curProfile]} · 来源 ${srcMeta.label}`));

    const modeSwitchGroup = createEl('div', 'qh-seg-group');
    modeSwitchGroup.setAttribute('role', 'group');
    modeSwitchGroup.setAttribute('aria-label', '手动切换项目画像模式');

    const btnHeavy = createEl(
      'button',
      `qh-seg-btn${curProfile === 'heavy_engineering' ? ' is-active' : ''}`,
      '重工程模式（heavy_engineering）'
    ) as HTMLButtonElement;
    btnHeavy.id = 'btn-evo-profile-heavy';
    btnHeavy.type = 'button';
    btnHeavy.setAttribute('aria-pressed', String(curProfile === 'heavy_engineering'));
    btnHeavy.disabled = policyMutating || curProfile === 'heavy_engineering';
    btnHeavy.addEventListener('click', () => {
      void handleSetProfile('heavy_engineering');
    });

    const btnLight = createEl(
      'button',
      `qh-seg-btn${curProfile === 'light_mode' ? ' is-active' : ''}`,
      '轻量模式（light_mode）'
    ) as HTMLButtonElement;
    btnLight.id = 'btn-evo-profile-light';
    btnLight.type = 'button';
    btnLight.setAttribute('aria-pressed', String(curProfile === 'light_mode'));
    btnLight.disabled = policyMutating || curProfile === 'light_mode';
    btnLight.addEventListener('click', () => {
      void handleSetProfile('light_mode');
    });

    modeSwitchGroup.append(btnHeavy, btnLight);
    profileHead.append(headLeft, modeSwitchGroup);
    profileCard.appendChild(profileHead);

    const metaRow = createEl('div', 'evo-policy-meta');
    metaRow.appendChild(createEl('span', 'hint mono-path', `工作区：${policyData.workspaceRoot || activeWs || '-'}`));
    if (Array.isArray(policyData.stackTags) && policyData.stackTags.length > 0) {
      metaRow.appendChild(createEl('span', 'inline-metric-chip', `识别技术栈：${policyData.stackTags.join(', ')}`));
    }
    metaRow.appendChild(createEl(
      'span',
      'inline-metric-chip',
      policyData.hasRepoConfig ? `含仓库配置 ${policyData.repoConfigPath}` : '无仓库策略覆盖'
    ));
    metaRow.appendChild(createEl(
      'span',
      'inline-metric-chip',
      policyData.hasPrivateOverlay ? '含本机私有覆盖' : '无本机私有覆盖'
    ));
    profileCard.appendChild(metaRow);
    panelPolicy.appendChild(profileCard);

    // 生效策略来源逐项表格（已接入 styles.css 公共表格样式与 @container 响应式堆叠）
    const tableCard = createEl('section', 'card card-wide');
    const tHeadBar = createEl('div', 'card-head-bar');
    const tHeadLeft = createEl('div', 'card-head-title');
    tHeadLeft.appendChild(createEl('h3', 'card-heading', '生效策略来源明细'));
    tHeadLeft.appendChild(createEl('span', 'events-summary evo-tabular', `共 ${policyData.entries?.length ?? 0} 项策略`));
    tHeadBar.appendChild(tHeadLeft);
    tableCard.appendChild(tHeadBar);

    const wrapper = createEl('div', 'table-wrapper');
    wrapper.setAttribute('tabindex', '0');
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-labelledby', 'policy-effective-table-caption');

    const table = document.createElement('table');
    table.id = 'policy-effective-table';
    const caption = createEl('caption', 'visually-hidden', '当前工作区各策略配置项的最终生效值与覆盖来源层级');
    caption.id = 'policy-effective-table-caption';

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    for (const colTitle of ['配置项', '当前生效值', '生效来源', '默认值与键名']) {
      const th = createEl('th', '', colTitle);
      th.setAttribute('scope', 'col');
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);

    const tbody = document.createElement('tbody');
    tbody.id = 'policy-effective-tbody';
    const entries: EffectivePolicySourceEntry[] = Array.isArray(policyData.entries) ? policyData.entries : [];
    if (entries.length === 0) {
      const tr = createEl('tr', 'empty-row');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.textContent = '当前工作区暂无细粒度策略条目。';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const entry of entries) {
        const tr = document.createElement('tr');
        const thKey = document.createElement('th');
        thKey.setAttribute('scope', 'row');
        thKey.textContent = entry.label || entry.key;

        const tdVal = createEl('td', 'evo-tabular', formatPolicyValue(entry.value));

        const tdSrc = document.createElement('td');
        const layerMeta = POLICY_SOURCE_META[entry.source] || { label: entry.source, tone: 'is-muted' };
        tdSrc.appendChild(createEl('span', `status-pill ${layerMeta.tone}`, layerMeta.label));

        const tdDef = createEl(
          'td',
          'hint',
          `默认：${formatPolicyValue(entry.defaultValue)}（${entry.key}）`
        );

        tr.append(thKey, tdVal, tdSrc, tdDef);
        tbody.appendChild(tr);
      }
    }

    table.append(caption, thead, tbody);
    wrapper.appendChild(table);
    tableCard.appendChild(wrapper);
    panelPolicy.appendChild(tableCard);
  }

  async function loadPolicy() {
    const seq = ++policySeq;
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) {
      policyData = null;
      policyError = '';
      policyLoading = false;
      policyShowLoading = false;
      policyLoadedOnce = true;
      renderPolicy();
      return;
    }

    policyLoading = true;
    policyError = '';
    clearLoadingTimer('policy');
    policyLoadingTimer = window.setTimeout(() => {
      policyLoadingTimer = null;
      if (!disposed && seq === policySeq && policyLoading) {
        policyShowLoading = true;
        renderPolicy();
      }
    }, 150);

    try {
      const res = await options.callHost('policy.getEffective', { workspaceRoot: wsRoot });
      if (disposed || seq !== policySeq) return;
      policyData = res && typeof res === 'object' ? (res as WorkspacePolicySnapshot) : null;
      policyLoadedOnce = true;
      policyError = '';
    } catch (err: any) {
      if (disposed || seq !== policySeq) return;
      policyError = err?.message || '读取项目画像失败';
    } finally {
      clearLoadingTimer('policy');
      if (!disposed && seq === policySeq) {
        policyLoading = false;
        policyShowLoading = false;
        renderPolicy();
      }
    }
  }

  async function handleSetProfile(profile: ProjectProfileName) {
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) return;
    policyMutating = true;
    renderPolicy();
    try {
      const res = await options.callHost('policy.setProfile', { workspaceRoot: wsRoot, profile });
      if (disposed) return;
      if (res && typeof res === 'object' && 'entries' in (res as Record<string, unknown>)) {
        policyData = res as WorkspacePolicySnapshot;
      } else {
        await loadPolicy();
      }
      if (disposed) return;
      if (policyData && policyData.profile !== profile && policyData.profileSource === 'repo') {
        const lockedLabel = PROFILE_LABELS[policyData.profile] || policyData.profile;
        options.onStatus?.(
          `已保存本机私有偏好，但当前生效画像仍由仓库 .tiangong/policy.json（${lockedLabel}）优先锁定`,
          true
        );
      } else {
        options.onStatus?.(`已将当前工作区切换为${PROFILE_LABELS[profile]}`);
      }
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`切换项目画像失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      policyMutating = false;
      if (!disposed) renderPolicy();
    }
  }

  async function handleDismissLightSuggestion() {
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) return;
    policyMutating = true;
    renderPolicy();
    try {
      await options.callHost('policy.dismissLightModeSuggestion', { workspaceRoot: wsRoot });
      if (disposed) return;
      if (policyData?.lightModeSuggestion) {
        policyData = {
          ...policyData,
          lightModeSuggestion: { ...policyData.lightModeSuggestion, shouldSuggest: false }
        };
      }
      options.onStatus?.('已关闭该工作区的轻量模式推荐提示');
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`关闭提醒失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      policyMutating = false;
      if (!disposed) renderPolicy();
    }
  }

  // ---------------- 摘要与顶部快捷动作 ----------------
  async function loadSummary() {
    const seq = ++summarySeq;
    try {
      const wsRoot = selectedWorkspaceRoot;
      const wsHash = getSelectedWorkspaceHash();
      const params: Record<string, unknown> = {};
      if (wsRoot) params.workspaceRoot = wsRoot;
      if (wsHash) params.workspaceHash = wsHash;
      const res = await options.callHost('evolution.getSummary', params);
      if (disposed || seq !== summarySeq || !res || typeof res !== 'object') return;
      summaryData = res as EvolutionSummaryPayload;
      updateSummaryDom();
    } catch {
      // Fail-Open：摘要获取失败不阻断子视图
    }
  }

  function formatSkippedReason(rawReason: unknown): string {
    const clean = typeof rawReason === 'string' ? rawReason.trim() : '';
    if (!clean || clean === 'disabled') return '演进功能未启用';
    if (clean === 'exclusive_lock') return 'CLI 持有独占锁';
    if (clean === 'already_running') return '任务已在运行中';
    return clean;
  }

  function setTaskFeedback(text: string, isError = false) {
    const clean = text.trim();
    taskFeedbackEl.textContent = clean;
    taskFeedbackEl.classList.toggle('is-error', isError);
    if (clean) {
      taskFeedbackEl.removeAttribute('hidden');
    } else {
      taskFeedbackEl.setAttribute('hidden', '');
    }
  }

  async function confirmLaunch(kind: 'global' | 'review' | 'reconsider', decisionId?: number, topic?: string) {
    if (activeQuickTaskKind || choiceDialog.isOpen()) return;
    const message = kind === 'reconsider'
      ? '仅对这一个剔除主题发起定点重审。发起后原结论保持不变，只有新报告得出不同结论才记为改判。'
      : kind === 'review' ? '复审全部工作区与全局记忆，核对失守、漏送、重复或过时的证据。'
        : '汇总全部工作区和项目外的偏好与工具链证据，提议全局记忆或天工规则。';
    const answer = await choiceDialog.ask({
      title: kind === 'reconsider' ? '申请改判 · 定点重审' : kind === 'review' ? '发起记忆复审' : '发起全局提炼',
      message,
      lines: [topic ? `判断 #${decisionId} · ${topic}` : '', '会在「天工演进」启动强模型会话，消耗模型配额。提案需在收件箱审批。'],
      okLabel: '确认发起'
    });
    if (answer.ok && !disposed) await runQuickTask(kind, decisionId);
  }

  async function runQuickTask(kind: QuickTask, decisionId?: number) {
    if (activeQuickTaskKind !== null) return;
    const seq = ++quickTaskSeq;
    const launch = kind !== 'mining' && kind !== 'bridge';
    const method = kind === 'mining' ? 'evolution.runMiningNow' : kind === 'bridge' ? 'evolution.syncMemoriesNow' :
      kind === 'reconsider' ? 'evolution.reconsider' : 'evolution.runSemanticEvolveNow';
    const label = { mining: '演进挖掘', bridge: '记忆同步', semantic: '语义提炼',
      global: '全局提炼', review: '记忆复审', reconsider: '定点重审' }[kind];
    activeQuickTaskKind = kind;
    syncQuickTaskButtons();
    setTaskFeedback(`正在执行${label}…`, false);
    options.onStatus?.(`正在执行${label}…`);
    try {
      const wsRoot = selectedWorkspaceRoot;
      const params = kind === 'reconsider' ? { decisionId } : kind === 'global' || kind === 'review' ? { kind } :
        { ...(kind === 'semantic' ? { kind } : {}), workspaceRoot: wsRoot || undefined };
      const res = await options.callHost(method, params, launch ? 90_000 : undefined) as Record<string, unknown> | null;
      if (disposed) return;
      if (seq === quickTaskSeq) {
        const customSummary = typeof res?.summary === 'string' ? res.summary.trim() : '';
        const isSkipped = Boolean(res?.skipped);
        const isFailed = !isSkipped && (res?.ok === false || (launch && res?.ok !== true));
        const success = !launch ? `已完成${label}` : res?.alreadyRunning ? `${label}会话已在运行` :
          res?.runId || res?.conversationId ? `已启动${label}，等待报告` : `尚未确认${label}进度，请刷新报告`;
        let feedbackText = isFailed
          ? `${label}失败（${String(res?.reason || res?.code || '内部异常').trim() || '内部异常'}）`
          : success;
        if (customSummary) {
          feedbackText = customSummary;
        } else if (isSkipped) {
          feedbackText = `${label}已跳过（${formatSkippedReason(res?.reason || res?.code)}）`;
        }
        setTaskFeedback(feedbackText, isFailed);
        if (launch && Number.isSafeInteger(res?.runId) && Number(res?.runId) > 0) {
          const id = Number(res?.runId);
          const link = createButton(`查看报告 #${id}`, 'btn btn-sm', 'btn-evo-launched-report');
          link.addEventListener('click', () => openReport(id));
          taskFeedbackEl.appendChild(link);
        }
        if (launch && options.onNavigateConversation && typeof res?.conversationId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(res.conversationId)) {
          const id = res.conversationId;
          const link = createButton('打开会话', 'btn btn-sm', 'btn-evo-launched-session');
          link.addEventListener('click', () => options.onNavigateConversation?.(id));
          taskFeedbackEl.appendChild(link);
        }
        const fallbackShort = isFailed ? `${label}失败` : (isSkipped ? `${label}已跳过` : success);
        const problem = launch && LAUNCH_PROBLEMS[String(res?.code)];
        const shortStatus = problem ? problem + (res?.httpStatus ? `（HTTP ${res.httpStatus}）` : '')
          : feedbackText.length > 36 ? fallbackShort : feedbackText;
        options.onStatus?.(shortStatus, isFailed);
      }
      if (!launch) await refreshAllData();
      else if (activeSubtab === 'reports' || activeSubtab === 'dashboard') await activity.load(activeSubtab);
    } catch (err: any) {
      if (!disposed && seq === quickTaskSeq) {
        const errMsg = `${label}失败：${err?.message || '请重试'}`;
        setTaskFeedback(errMsg, true);
        options.onStatus?.(errMsg, true);
      }
    } finally {
      activeQuickTaskKind = null;
      if (!disposed) {
        syncQuickTaskButtons();
      }
    }
  }

  function markAllSubviewsStale() {
    inboxLoadedOnce = false;
    policyLoadedOnce = false;
    memoryConsole.markStale();
    skillLibrary.markStale();
    migrationImport.markStale();
    reviewChecklist.markStale();
  }

  async function loadActiveSubview() {
    if (activeSubtab === 'inbox') await loadInbox();
    else if (activeSubtab === 'memories') await memoryConsole.load();
    else if (activeSubtab === 'skills') await skillLibrary.load();
    else if (activeSubtab === 'migration') await migrationImport.load();
    else if (activeSubtab === 'review') await reviewChecklist.load();
    else if (activeSubtab === 'reports' || activeSubtab === 'dashboard') await activity.load(activeSubtab);
    else await loadPolicy();
  }

  async function refreshAllData() {
    await loadSummary();
    await loadActiveSubview();
  }

  function setActiveSubtab(tab: EvolutionSubtabId) {
    activeSubtab = tab;
    const pairs: Array<[EvolutionSubtabId, HTMLButtonElement, HTMLElement]> = [
      ['inbox', btnSubInbox, panelInbox],
      ['memories', btnSubMemories, panelMemories],
      ['dashboard', btnSubDashboard, panelDashboard],
      ['reports', btnSubReports, panelReports],
      ['skills', btnSubSkills, panelSkills],
      ['migration', btnSubMigration, panelMigration],
      ['review', btnSubReview, panelReview],
      ['policy', btnSubPolicy, panelPolicy]
    ];
    for (const [id, btn, panel] of pairs) {
      const active = id === tab;
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('tabindex', active ? '0' : '-1');
      if (active) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', '');
      }
    }
    if (tab === 'inbox' && !inboxLoadedOnce) {
      void loadInbox();
    } else if (tab === 'reports' || tab === 'dashboard') {
      void activity.load(tab);
    } else if (tab === 'memories' && !memoryConsole.isLoadedOnce()) {
      void memoryConsole.load();
    } else if (tab === 'skills' && !skillLibrary.isLoadedOnce()) {
      void skillLibrary.load();
    } else if (tab === 'migration' && !migrationImport.isLoadedOnce()) {
      void migrationImport.load();
    } else if (tab === 'review' && !reviewChecklist.isLoadedOnce()) {
      void reviewChecklist.load();
    } else if (tab === 'policy' && !policyLoadedOnce) {
      void loadPolicy();
    }
  }

  // 绑定顶栏与子页签事件
  const subtabBtns: Array<[EvolutionSubtabId, HTMLButtonElement]> = [
    ['inbox', btnSubInbox],
    ['memories', btnSubMemories],
    ['dashboard', btnSubDashboard],
    ['reports', btnSubReports],
    ['skills', btnSubSkills],
    ['migration', btnSubMigration],
    ['review', btnSubReview],
    ['policy', btnSubPolicy]
  ];
  for (const [id, btn] of subtabBtns) {
    btn.addEventListener('click', () => setActiveSubtab(id));
  }
  subtabBtns.forEach(([, btn], idx) => {
    btn.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        let next = idx;
        if (e.key === 'ArrowRight') next = (idx + 1) % subtabBtns.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + subtabBtns.length) % subtabBtns.length;
        else if (e.key === 'Home') next = 0;
        else next = subtabBtns.length - 1;
        setActiveSubtab(subtabBtns[next][0]);
        subtabBtns[next][1].focus();
      }
    });
  });

  wsSelect.addEventListener('change', () => {
    selectedWorkspaceRoot = wsSelect.value;
    activity.reset();
    memoryConsole.clearLink();
    if (linkedProposalId) inboxStatusFilter = 'pending';
    linkedProposalId = 0;
    selectedProposalTargets.clear();
    batchSelected.clear();
    markAllSubviewsStale();
    void refreshAllData();
  });

  btnMineNow.addEventListener('click', () => { void runQuickTask('mining'); });
  btnSemanticEvolve.addEventListener('click', () => { void runQuickTask('semantic'); });
  btnGlobal.addEventListener('click', () => { void confirmLaunch('global'); });
  btnReview.addEventListener('click', () => { void confirmLaunch('review'); });
  btnBridgeNow.addEventListener('click', () => { void runQuickTask('bridge'); });
  btnRefreshAll.addEventListener('click', () => { void refreshAllData(); });

  // 初始骨架渲染与首次加载
  updateSummaryDom();
  renderInbox();
  memoryConsole.render();
  renderPolicy();

  return {
    refresh: async (opts) => {
      if (disposed) return;
      if (opts?.force) markAllSubviewsStale();
      await refreshAllData();
    },
    setActiveSubtab,
    setInitialSummary: (summary) => {
      if (disposed || !summary || typeof summary !== 'object') return;
      if (selectedWorkspaceRoot && !summary.workspaceHash) {
        if (typeof options.onPendingCountChange === 'function') {
          const globalPending = Number(summary.globalInboxPending ?? summary.inboxByStatus?.pending ?? 0);
          options.onPendingCountChange(globalPending);
        }
        void loadSummary();
        return;
      }
      summarySeq += 1;
      summaryData = summary;
      updateSummaryDom();
    },
    notifyEvolutionUpdated: (payload) => {
      if (disposed) return;
      const action = (payload as { action?: string })?.action;
      if (action === 'evolveRun' || action === 'autoEvolveSetting') {
        if (activeSubtab === 'reports' || activeSubtab === 'dashboard') void activity.load(activeSubtab);
        return;
      }
      const candidate = payload && typeof payload === 'object' && 'summary' in (payload as Record<string, unknown>)
        ? (payload as Record<string, unknown>).summary
        : payload;
      // 已选定特定工作区时，避免用全局广播覆盖当前工作区的局部信号/线索统计，改按选定工作区重拉 summary
      if (
        !selectedWorkspaceRoot &&
        candidate &&
        typeof candidate === 'object' &&
        'inboxByStatus' in (candidate as Record<string, unknown>)
      ) {
        summarySeq += 1;
        summaryData = candidate as EvolutionSummaryPayload;
        updateSummaryDom();
      } else {
        void loadSummary();
      }
      const activeBefore = activeSubtab;
      inboxLoadedOnce = activeBefore === 'inbox' ? inboxLoadedOnce : false;
      if (activeBefore !== 'memories') memoryConsole.markStale();
      if (activeBefore !== 'skills') skillLibrary.markStale();
      if (activeBefore !== 'migration') migrationImport.markStale();
      if (activeBefore === 'inbox' || activeBefore === 'memories' || activeBefore === 'skills' || activeBefore === 'migration' ||
          activeBefore === 'reports' || activeBefore === 'dashboard') {
        void loadActiveSubview();
      }
    },
    notifyPolicyUpdated: () => {
      if (disposed) return;
      if (activeSubtab === 'policy') {
        void loadPolicy();
      } else {
        policyLoadedOnce = false;
      }
    },
    hasOpenDialog: () => Boolean(confirmDlg.open) || choiceDialog.isOpen(),
    unmount: () => {
      if (disposed) return;
      disposed = true;
      summarySeq += 1;
      inboxSeq += 1;
      policySeq += 1;
      clearLoadingTimer('inbox');
      clearLoadingTimer('policy');
      activity.reset();
      memoryConsole.dispose();
      skillLibrary.dispose();
      migrationImport.dispose();
      reviewChecklist.dispose();
      if (confirmDlg.open) confirmDlg.close();
      choiceDialog.close();
      container.textContent = '';
    }
  };
}
