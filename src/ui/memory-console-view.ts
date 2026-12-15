/**
 * 天工（TianGong）统一记忆台（方案 §9）：天工目录里的全部记忆与已导入的外部记忆
 * - 顶部：自动记忆开关、外部来源一次性提示、「最近记下」与「最近自动调整」（均可撤销）
 * - 列表：按作用域与类型分组，每条显示类型、来源、档位、健康状态、最近用到；可按工作区、类型、健康状态、最近变化等筛选，
 *   关键词检索走后端全文检索
 * - 详情：正文、为什么、适用条件、文件路径、保存时间、来源原话与会话、档位、健康状态、触发器及证据、时间线；
 *   可编辑、删除、置顶、调整软档位（T0–T2）、撤销修订；外部记忆可「转为天工记忆」；可标注与外部来源重复
 * - 零受限 DOM 注入 API，全量使用 createElement / textContent
 */

import type { EvolutionMemoryItem, EvolutionMemoryScope, InsightsHostCaller } from './insights-types';
import { createConstraintSection } from './memory-constraints';
import { REVIEW_LABELS } from './evolution-review-view';
import {
  ACTOR_LABELS,
  CHANNEL_LABELS,
  EVENT_TYPE_LABELS,
  EXTERNAL_STATE_LABELS,
  HEALTH_LABELS,
  MEMORY_TYPE_HINTS,
  MEMORY_TYPE_LABELS,
  MEMORY_TYPE_ORDER,
  REVISION_ACTION_LABELS,
  TIER_LABELS,
  createButton,
  createEl,
  errorMessage,
  formatDate,
  formatDateTime,
  formatLastUsed,
  renderStateBox,
  type ChoiceDialogController
} from './evolution-common';

export interface ConsoleWorkspaceOption {
  workspaceRoot: string;
  workspaceHash: string;
  name: string;
}

export interface ConsoleWorkspaceDisplay {
  name: string;
  root: string;
  hash: string;
  isFallback: boolean;
}

export interface MemoryConsoleDeps {
  callHost: InsightsHostCaller;
  getWorkspaces: () => ConsoleWorkspaceOption[];
  getSelectedWorkspace: () => { root: string; hash: string };
  getArchivedCount: () => number;
  resolveWorkspaceDisplay: (hash: string | undefined | null, name?: string, root?: string) => ConsoleWorkspaceDisplay | null;
  dialog: ChoiceDialogController;
  onStatus?: (text: string, isError?: boolean) => void;
  onNavigateConversation?: (conversationId: string) => void;
  onOpenImportSettings?: () => void;
  onOpenInbox: (rules: boolean, memoryId?: number) => void;
  onOpenReport: (runId: number) => void;
  onDataChanged?: () => void;
}

export interface MemoryConsoleController {
  showMemory: (id: number) => void;
  clearLink: () => void;
  load: () => Promise<void>;
  isLoadedOnce: () => boolean;
  markStale: () => void;
  updateEmptyHint: () => void;
  render: () => void;
  dispose: () => void;
}

interface RecentRevision {
  revisionId: number;
  memoryId: number;
  ts: number;
  action: string;
  actor: string;
  reason: string;
  rolledBackMs: number | null;
  memoryExists: boolean;
  title: string;
  scope: string;
  workspaceHash: string;
  memoryType: string;
}

interface MemoryFileIssue {
  memoryId: number;
  code: string;
  path: string;
  hash: string;
  detected: string;
  backupPath: string;
  backupFailed: boolean;
  priorLoss: boolean;
}

interface ConsoleState {
  instantMemoryEnabled: boolean;
  recentSaved: RecentRevision[];
  recentAuto: RecentRevision[];
  externalHints: Array<{ sourceId: string; label: string; projects: number }>;
  fileIssues: MemoryFileIssue[];
}

interface DetailRevision {
  evidence?: { operation?: string; group?: number[]; runId?: number };
  id: number;
  ts: number;
  action: string;
  actor: string;
  reason: string;
  rolledBackMs: number | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

interface DetailEvent {
  id: number;
  ts: number;
  eventType: string;
  evolveExcluded?: boolean;
  verificationOnly?: boolean;
  channel: string;
  conversationId: string;
  isSubsession: boolean;
  detail: Record<string, unknown>;
}

interface MemoryDetail {
  memory: EvolutionMemoryItem;
  file: { exists: boolean; path: string; body?: string; why?: string; howToApply?: string } | null;
  revisions: DetailRevision[];
  events: DetailEvent[];
  duplicateTarget: { id: number; title: string; sourceType: string; externalRef: string } | null;
  external: { importer: string; state: string; sourceFile: string; path: string; projectKey: string } | null;
}

interface DetailSlot {
  loading: boolean;
  error: string;
  data: MemoryDetail | null;
}

const SCOPE_LABELS: Record<EvolutionMemoryScope, string> = {
  project_private: '项目私有（private）',
  project_shared: '仓库共享（shared）',
  stack: '技术栈（stack）',
  global: '全局（global）'
};

const SCOPE_DESCRIPTIONS: Record<EvolutionMemoryScope, string> = {
  project_private: '存在天工目录的项目记忆文件，只在当前仓库送达，不提交 Git',
  project_shared: '写入仓库 .tiangong/memory.json，随 Git 团队共享，仅当前仓库生效',
  stack: '仅存本机，绑定技术栈标签后跨仓库对同类项目生效',
  global: '存在天工目录的全局记忆文件，跨所有仓库送达'
};

const TRIGGER_KIND_LABELS: Record<string, string> = {
  error_category: '报错类别',
  fingerprint: '精确指纹',
  command: '命令',
  path: '路径',
  keyword: '关键词',
  behavior: '行为条件'
};

const TRIGGER_FROM_LABELS: Record<string, string> = {
  missed: '从漏送记录补充',
  memory_save: '即时记忆',
  fingerprint_signal: '命令失败线索补出',
  error_signature: '旧版报错签名',
  error_signature_text: '旧版报错原文',
  legacy_path_globs: '旧版路径',
  legacy_keywords: '旧版关键词',
  'import:claude': 'Claude 导入'
};

const TIMELINE_EVENT_TYPES = new Set([
  'delivered', 'used', 'held', 'failed', 'missed', 'misdelivered', 'corrected',
  'guard_block', 'guard_pass', 'guard_false_block', 'anchor_verified', 'anchor_broken',
  'rule_patch', 'rule_patch_undo',
  'source_deleted', 'source_state', 'health_adjusted', 'related'
]);

const CONTENT_KEYS = ['title', 'body', 'why', 'howToApply', 'description', 'memoryType'];
const SOFT_TIERS = ['T0', 'T1', 'T2'];
const RULE_REVISIONS = new Set(['rule_patch', 'rule_patch_undo']);
const GUARD_REVISIONS = new Set(['tier_change', 'tier_rollback', 'guard_narrow']);
const DAY_MS = 24 * 3600 * 1000;

function scopeOf(mem: EvolutionMemoryItem): EvolutionMemoryScope {
  return (mem.scope || 'project_private') as EvolutionMemoryScope;
}

function typeOf(mem: EvolutionMemoryItem): string {
  const t = String(mem.memoryType || '').trim();
  return MEMORY_TYPE_LABELS[t] ? t : 'lesson';
}

function sourceLabel(mem: EvolutionMemoryItem): string {
  if (mem.sourceType === 'external') {
    const importer = String((mem.sourceEvidence as Record<string, unknown> | undefined)?.importer || '');
    return importer === 'claude' ? 'Claude' : '外部';
  }
  if (mem.scope === 'project_shared') return '仓库共享';
  return '天工';
}

function contentChanged(rev: DetailRevision): boolean {
  if (!rev.before || !rev.after) return true;
  return CONTENT_KEYS.some((k) => JSON.stringify(rev.before?.[k] ?? null) !== JSON.stringify(rev.after?.[k] ?? null));
}

export function mountMemoryConsole(panel: HTMLElement, deps: MemoryConsoleDeps): MemoryConsoleController {
  let disposed = false;
  let items: EvolutionMemoryItem[] = [];
  let loading = false;
  let showLoading = false;
  let loadError = '';
  let loadedOnce = false;
  let seq = 0;
  let loadingTimer: number | null = null;
  let consoleState: ConsoleState | null = null;
  let consoleSeq = 0;

  const filters = {
    scope: '',
    type: '',
    health: '',
    recent: '',
    source: '',
    status: 'not_archived',
    query: ''
  };

  const expanded = new Set<number>();
  const details = new Map<number, DetailSlot>();
  // 同一详情在筛选、展开其他卡片或接收广播时可能重绘。保留未提交的表单，记忆有修订时重新取守卫。
  const constraints = new Map<number, { key: string; element: HTMLElement }>();
  const busy = new Set<number>();
  let editingId = 0;
  let linkedMemoryId = 0;

  let addOpen = false;
  let addSubmitting = false;
  let addError = '';
  const defaultDraft = () => ({
    scope: 'project_private' as EvolutionMemoryScope,
    workspaceRoot: deps.getSelectedWorkspace().root || deps.getWorkspaces()[0]?.workspaceRoot || '',
    stackTag: '',
    memoryType: 'lesson',
    title: '',
    guidance: '',
    why: '',
    howToApply: ''
  });
  let addDraft = defaultDraft();

  const topBox = createEl('section', 'card evo-mc-top');
  topBox.setAttribute('aria-label', '自动记忆与最近变化');
  const toolbarBox = createEl('div', 'evo-mc-toolbar-box');
  const formBox = createEl('div', 'evo-mc-form-box');
  const listBox = createEl('div', 'evo-mc-list-box');

  // ---------------- 顶部：自动记忆开关、一次性提示、最近记下与最近自动调整 ----------------
  function renderTop() {
    topBox.textContent = '';
    const row = createEl('div', 'evo-mc-top-row');
    const switchLabel = createEl('label', 'evo-mc-switch-label', '自动记忆');
    switchLabel.setAttribute('for', 'evo-mc-instant');
    const sw = createEl('input') as HTMLInputElement;
    sw.type = 'checkbox';
    sw.id = 'evo-mc-instant';
    sw.setAttribute('switch', '');
    sw.setAttribute('aria-describedby', 'evo-mc-instant-hint');
    sw.checked = consoleState ? consoleState.instantMemoryEnabled : true;
    sw.disabled = !consoleState;
    const swHint = createEl(
      'span',
      'hint',
      '会话中由模型当场记下（memory_* 工具）与「记一下」兜底补记；关闭后线索照常采集，只是不再当场写入'
    );
    swHint.id = 'evo-mc-instant-hint';
    sw.addEventListener('change', () => {
      void handleInstantToggle(sw);
    });
    row.append(switchLabel, sw, swHint);
    topBox.appendChild(row);

    for (const issue of consoleState?.fileIssues || []) {
      const banner = createEl('div', 'evo-mc-hint');
      banner.setAttribute('role', 'note');
      const linked = issue.code === 'FILE_LINKED';
      const reason = linked ? '路径含自管链接或不可用，请改用普通目录和文件。'
        : `文件不是 UTF-8（疑似编码为 ${issue.detected}），请另存为 UTF-8。`;
      const backup = linked ? '' : issue.backupPath ? `原件备份在 ${issue.backupPath}。`
        : issue.backupFailed ? '备份失败，原件已保留。' : '检测到疑似凭据，已保留原件，未复制明文。';
      const warning = issue.priorLoss ? '此前可能按错误编码同步过，请核对原件。' : '';
      banner.appendChild(createEl('span', '', `${issue.path} 已暂停同步与改写。${reason}${warning}${backup}`));
      const resync = createButton(linked ? '重新同步' : '已另存为 UTF-8，重新同步', 'btn btn-sm btn-accent');
      resync.addEventListener('click', () => {
        void runMemoryAction(issue.memoryId, 'evolution.resyncMemoryFiles', {}, '已重新检查记忆文件，请核对待处理提示');
      });
      banner.appendChild(resync);
      if (!linked && issue.memoryId && issue.backupPath) {
        const discard = createButton('放弃文件里的修改', 'btn btn-sm btn-ghost');
        discard.addEventListener('click', async () => {
          const answer = await deps.dialog.ask({
            title: '用库内版本覆盖文件？',
            message: `将把记忆 #${issue.memoryId} 写回 ${issue.path}。文件里的修改只保留在备份 ${issue.backupPath}。`,
            okLabel: '放弃文件里的修改',
            danger: true
          });
          if (answer.ok && !disposed) await runMemoryAction(issue.memoryId, 'evolution.discardMemoryFileEdit', {
            id: issue.memoryId, hash: issue.hash, confirm: true
          }, '已用库内版本恢复记忆文件，原件备份已保留');
        });
        banner.appendChild(discard);
      }
      topBox.appendChild(banner);
    }

    for (const hint of consoleState?.externalHints || []) {
      const banner = createEl('div', 'evo-mc-hint');
      banner.id = `evo-mc-external-hint-${hint.sourceId}`;
      banner.setAttribute('role', 'note');
      banner.appendChild(createEl('span', '', `检测到 ${hint.projects} 个项目的 ${hint.label} 记忆，可在「迁移与导入」中开启导入（只读、单向，不往 ${hint.label} 写入）。`));
      const openBtn = createButton('去开启', 'btn btn-sm btn-accent');
      openBtn.setAttribute('data-evo-hint-action', 'open');
      openBtn.addEventListener('click', () => deps.onOpenImportSettings?.());
      const dismissBtn = createButton('不再提示', 'btn btn-sm btn-ghost');
      dismissBtn.setAttribute('data-evo-hint-action', 'dismiss');
      dismissBtn.addEventListener('click', () => {
        void dismissHint(hint.sourceId);
      });
      banner.append(openBtn, dismissBtn);
      topBox.appendChild(banner);
    }

    const grid = createEl('div', 'evo-mc-recent-grid');
    grid.append(
      renderRecentList('evo-mc-recent-saved', '最近记下', consoleState?.recentSaved || [], '近 14 天没有当场记下的项目记忆。'),
      renderRecentList('evo-mc-recent-auto', '最近自动调整', consoleState?.recentAuto || [], '近 30 天没有自动调整（升降档、补触发器等）。')
    );
    topBox.appendChild(grid);
  }

  function renderRecentList(id: string, title: string, list: RecentRevision[], emptyText: string): HTMLElement {
    const box = createEl('div', 'evo-mc-recent');
    box.id = id;
    box.appendChild(createEl('h4', 'evo-mc-recent-title', `${title}（${list.length}）`));
    if (list.length === 0) {
      box.appendChild(createEl('p', 'hint', emptyText));
      return box;
    }
    const ul = createEl('ul', 'evo-mc-recent-list');
    for (const rev of list.slice(0, 8)) {
      const li = createEl('li', 'evo-mc-recent-item');
      li.setAttribute('data-revision-id', String(rev.revisionId));
      const ws = rev.workspaceHash ? deps.resolveWorkspaceDisplay(rev.workspaceHash) : null;
      const label = `#${rev.memoryId} ${rev.title || '（无标题）'}`;
      const titleBtn = createButton(label, 'btn-link evo-mc-recent-link');
      titleBtn.disabled = !rev.memoryExists;
      titleBtn.addEventListener('click', () => openDetailById(rev.memoryId));
      li.appendChild(titleBtn);
      const metaText = [
        REVISION_ACTION_LABELS[rev.action] || rev.action,
        ws ? ws.name : '',
        rev.reason && rev.actor !== 'model' ? rev.reason : '',
        formatDateTime(rev.ts)
      ].filter(Boolean).join(' · ');
      li.appendChild(createEl('span', 'hint evo-tabular', metaText));
      if (rev.rolledBackMs) {
        li.appendChild(createEl('span', 'status-pill is-muted', '已撤销'));
      } else if (RULE_REVISIONS.has(rev.action)) {
        li.appendChild(createEl('span', 'hint', '请在收件箱的规则记录中管理'));
      } else if (rev.action === 'review_rollback') {
        li.appendChild(createEl('span', 'hint', '撤销记录'));
      } else {
        const undoBtn = createButton('撤销', 'btn btn-sm btn-ghost');
        undoBtn.setAttribute('data-evo-undo-revision', String(rev.revisionId));
        undoBtn.addEventListener('click', () => {
          void undoRevision(rev.revisionId, rev.memoryId, `撤销「${rev.title}」的这次${REVISION_ACTION_LABELS[rev.action] || '修改'}？`, rev.action === 'create'
            ? '撤销新建会删除这条记忆，修订历史保留原文，可再次撤销恢复。'
            : rev.action === 'review' ? '这次复审影响的记忆将整组还原。拆分新增的记忆将移除。'
            : '记忆恢复为修改前的内容，修订历史保留这次修改。');
        });
        li.appendChild(undoBtn);
      }
      ul.appendChild(li);
    }
    box.appendChild(ul);
    return box;
  }

  async function handleInstantToggle(sw: HTMLInputElement) {
    const next = sw.checked;
    sw.disabled = true;
    try {
      await deps.callHost('panel.saveSettings', {
        patch: { modules: { quotaGuard: { evolution: { instantMemoryEnabled: next } } } }
      });
      if (disposed) return;
      if (consoleState) consoleState.instantMemoryEnabled = next;
      deps.onStatus?.(next ? '已开启自动记忆' : '已关闭自动记忆（线索照常采集）');
    } catch (err) {
      if (disposed) return;
      sw.checked = !next;
      deps.onStatus?.(`保存自动记忆开关失败：${errorMessage(err, '请重试')}`, true);
    } finally {
      if (!disposed) sw.disabled = false;
    }
  }

  async function dismissHint(sourceId: string) {
    try {
      await deps.callHost('external.dismissHint', { sourceId });
      if (disposed || !consoleState) return;
      consoleState.externalHints = consoleState.externalHints.filter((h) => h.sourceId !== sourceId);
      renderTop();
    } catch (err) {
      deps.onStatus?.(`操作失败：${errorMessage(err, '请重试')}`, true);
    }
  }

  async function loadConsoleState() {
    const mySeq = ++consoleSeq;
    try {
      const res = await deps.callHost('evolution.getConsoleState', {
        workspaceHash: deps.getSelectedWorkspace().hash || undefined
      }) as Partial<ConsoleState> | null;
      if (disposed || mySeq !== consoleSeq) return;
      consoleState = {
        instantMemoryEnabled: res?.instantMemoryEnabled !== false,
        recentSaved: Array.isArray(res?.recentSaved) ? res!.recentSaved as RecentRevision[] : [],
        recentAuto: Array.isArray(res?.recentAuto) ? res!.recentAuto as RecentRevision[] : [],
        externalHints: Array.isArray(res?.externalHints) ? res!.externalHints : [],
        fileIssues: Array.isArray(res?.fileIssues) ? res!.fileIssues : []
      };
    } catch {
      if (disposed || mySeq !== consoleSeq) return;
      consoleState = { instantMemoryEnabled: true, recentSaved: [], recentAuto: [], externalHints: [], fileIssues: [] };
    }
    renderTop();
  }

  // ---------------- 工具条与筛选 ----------------
  function makeSelect(id: string, label: string, options: Array<[string, string]>, value: string, onChange: (v: string) => void, title = '') {
    const item = createEl('div', 'filter-item');
    const lbl = createEl('label', '', label);
    lbl.setAttribute('for', id);
    const sel = createEl('select', 'evo-select') as HTMLSelectElement;
    sel.id = id;
    if (title) {
      sel.title = title;
      lbl.title = title;
    }
    for (const [v, t] of options) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = t;
      sel.appendChild(opt);
    }
    sel.value = value;
    sel.addEventListener('change', () => {
      clearLink();
      onChange(sel.value);
    });
    item.append(lbl, sel);
    return item;
  }

  function renderToolbar(visibleCount: number) {
    toolbarBox.textContent = '';
    const toolbar = createEl('search', 'evo-toolbar');
    toolbar.setAttribute('aria-label', '筛选与检索记忆台');
    const group = createEl('div', 'filter-group');
    group.append(
      makeSelect('evo-mem-scope', '作用域', [
        ['', '全部作用域'],
        ['project_private', '项目私有'],
        ['project_shared', '仓库共享'],
        ['stack', '技术栈'],
        ['global', '全局']
      ], filters.scope, (v) => { filters.scope = v; void loadMemories(); },
      '项目私有：只在本机当前仓库送达；仓库共享：写入仓库随 Git 共享；技术栈：跨仓库按技术栈生效；全局：跨全部仓库送达'),
      makeSelect('evo-mem-type', '类型', [['', '全部类型'], ...MEMORY_TYPE_ORDER.map((t) => [t, `${MEMORY_TYPE_LABELS[t]}（${t}）`] as [string, string])],
        filters.type, (v) => { filters.type = v; void loadMemories(); }),
      makeSelect('evo-mem-health', '健康状态', [['', '全部'], ...Object.entries(HEALTH_LABELS).map(([k, m]) => [k, m.label] as [string, string])],
        filters.health, (v) => { filters.health = v; void loadMemories(); }),
      makeSelect('evo-mem-recent', '最近变化', [['', '不限'], ['1', '1 天内'], ['7', '7 天内'], ['30', '30 天内']],
        filters.recent, (v) => { filters.recent = v; void loadMemories(); }, '按正文更新、送达调整或最近使用时间筛选'),
      makeSelect('evo-mem-source', '来源', [['', '全部来源'], ['native', '天工'], ['external', '外部导入']],
        filters.source, (v) => { filters.source = v; void loadMemories(); }),
      makeSelect('evo-mem-status', '状态', [
        ['not_archived', '生效中与待复核（默认）'],
        ['active', '仅生效中'],
        ['stale', '仅待复核'],
        ['archived', '已归档'],
        ['', '全部状态（含已归档）']
      ], filters.status, (v) => { filters.status = v; void loadMemories(); })
    );
    const queryItem = createEl('div', 'filter-item');
    const qLabel = createEl('label', '', '关键词');
    qLabel.setAttribute('for', 'evo-mem-query');
    const qInput = createEl('input', 'evo-input-sm') as HTMLInputElement;
    qInput.id = 'evo-mem-query';
    qInput.type = 'search';
    qInput.placeholder = '全文检索标题、正文、触发器（3 字及以上走全文索引）';
    qInput.value = filters.query;
    qInput.addEventListener('input', () => { filters.query = qInput.value; });
    qInput.addEventListener('change', () => {
      clearLink();
      filters.query = qInput.value.trim();
      void loadMemories();
    });
    queryItem.append(qLabel, qInput);
    group.appendChild(queryItem);

    const right = createEl('div', 'toolbar-right');
    right.appendChild(createEl('span', 'events-summary evo-tabular', `共 ${visibleCount} 条记忆`));
    const toggleAddBtn = createButton(addOpen ? '收起新增表单' : '新增记忆', 'btn btn-sm btn-accent', 'btn-evo-toggle-add-memory');
    toggleAddBtn.setAttribute('aria-expanded', String(addOpen));
    toggleAddBtn.addEventListener('click', () => {
      addOpen = !addOpen;
      addError = '';
      if (addOpen && !addDraft.workspaceRoot) {
        addDraft.workspaceRoot = deps.getSelectedWorkspace().root || deps.getWorkspaces()[0]?.workspaceRoot || '';
      }
      render();
    });
    right.appendChild(toggleAddBtn);
    toolbar.append(group, right);
    toolbarBox.appendChild(toolbar);
  }

  // ---------------- 新增记忆 ----------------
  function renderAddForm() {
    formBox.textContent = '';
    if (!addOpen) return;
    const workspaces = deps.getWorkspaces();
    const form = createEl('form', 'card evo-add-memory-form') as HTMLFormElement;
    form.id = 'evo-add-memory-form';
    form.setAttribute('novalidate', '');
    form.appendChild(createEl('h3', 'evo-form-heading', '新增记忆'));
    const grid = createEl('div', 'evo-form-grid');

    const field = (labelText: string, control: HTMLElement, id: string, extra?: HTMLElement) => {
      const col = createEl('div', 'field-col');
      const lbl = createEl('label', '', labelText);
      lbl.setAttribute('for', id);
      col.append(lbl, control);
      if (extra) col.appendChild(extra);
      return col;
    };

    const sScope = createEl('select', 'evo-select') as HTMLSelectElement;
    sScope.id = 'evo-new-mem-scope';
    sScope.name = 'scope';
    for (const [v, lbl] of Object.entries(SCOPE_LABELS)) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = lbl;
      opt.title = SCOPE_DESCRIPTIONS[v as EvolutionMemoryScope];
      sScope.appendChild(opt);
    }
    const scopeHint = createEl('span', 'hint evo-scope-hint', SCOPE_DESCRIPTIONS[addDraft.scope] || '');
    scopeHint.id = 'evo-new-mem-scope-hint';

    const sWorkspace = createEl('select', 'evo-select') as HTMLSelectElement;
    sWorkspace.id = 'evo-new-mem-workspace';
    sWorkspace.name = 'workspaceRoot';
    if (workspaces.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无已观察工作区';
      sWorkspace.appendChild(opt);
    } else {
      for (const ws of workspaces) {
        const opt = document.createElement('option');
        opt.value = ws.workspaceRoot;
        opt.textContent = ws.name ? `${ws.name} (${ws.workspaceHash.slice(0, 6)})` : ws.workspaceRoot;
        opt.title = ws.workspaceRoot;
        sWorkspace.appendChild(opt);
      }
    }
    const preferredWs = (addDraft.workspaceRoot && workspaces.some((w) => w.workspaceRoot === addDraft.workspaceRoot) ? addDraft.workspaceRoot : '') ||
      deps.getSelectedWorkspace().root || workspaces[0]?.workspaceRoot || '';
    addDraft.workspaceRoot = preferredWs;
    sWorkspace.value = preferredWs;
    const wsField = field('归属项目（项目级作用域生效）', sWorkspace, 'evo-new-mem-workspace');
    wsField.id = 'evo-new-mem-workspace-field';
    const isProjectScoped = (sc: string) => sc === 'project_private' || sc === 'project_shared';
    if (!isProjectScoped(addDraft.scope)) wsField.setAttribute('hidden', '');

    const iStack = createEl('input', 'evo-input') as HTMLInputElement;
    iStack.id = 'evo-new-mem-stack';
    iStack.type = 'text';
    iStack.placeholder = '例如 typescript / dotnet / unity';

    const sType = createEl('select', 'evo-select') as HTMLSelectElement;
    sType.id = 'evo-new-mem-type';
    for (const t of MEMORY_TYPE_ORDER) {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = `${MEMORY_TYPE_LABELS[t]}（${t}）`;
      opt.title = MEMORY_TYPE_HINTS[t] || '';
      sType.appendChild(opt);
    }

    grid.append(
      field('作用域', sScope, 'evo-new-mem-scope', scopeHint),
      wsField,
      field('技术栈标签（作用域为技术栈时必填）', iStack, 'evo-new-mem-stack'),
      field('类型', sType, 'evo-new-mem-type')
    );

    const iTitle = createEl('input', 'evo-input') as HTMLInputElement;
    iTitle.id = 'evo-new-mem-title';
    iTitle.type = 'text';
    iTitle.placeholder = '一句话说清这条记忆';
    const tBody = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tBody.id = 'evo-new-mem-guidance';
    tBody.rows = 3;
    tBody.placeholder = '正文：要记住的事实或做法';
    const tWhy = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tWhy.id = 'evo-new-mem-why';
    tWhy.rows = 2;
    tWhy.placeholder = '为什么（反馈与项目类型必填）';
    const tHow = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tHow.id = 'evo-new-mem-how';
    tHow.rows = 2;
    tHow.placeholder = '适用条件：什么时候用到（反馈与项目类型必填）';

    sScope.value = addDraft.scope;
    iStack.value = addDraft.stackTag;
    sType.value = addDraft.memoryType;
    iTitle.value = addDraft.title;
    tBody.value = addDraft.guidance;
    tWhy.value = addDraft.why;
    tHow.value = addDraft.howToApply;
    sScope.addEventListener('change', () => {
      addDraft.scope = sScope.value as EvolutionMemoryScope;
      scopeHint.textContent = SCOPE_DESCRIPTIONS[addDraft.scope] || '';
      if (isProjectScoped(addDraft.scope)) wsField.removeAttribute('hidden');
      else wsField.setAttribute('hidden', '');
    });
    sWorkspace.addEventListener('change', () => { addDraft.workspaceRoot = sWorkspace.value; });
    iStack.addEventListener('input', () => { addDraft.stackTag = iStack.value; });
    sType.addEventListener('change', () => { addDraft.memoryType = sType.value; });
    iTitle.addEventListener('input', () => { addDraft.title = iTitle.value; });
    tBody.addEventListener('input', () => { addDraft.guidance = tBody.value; });
    tWhy.addEventListener('input', () => { addDraft.why = tWhy.value; });
    tHow.addEventListener('input', () => { addDraft.howToApply = tHow.value; });

    const errLine = createEl('p', 'evo-error-text', addError);
    errLine.id = 'evo-new-mem-error';
    if (!addError) errLine.setAttribute('hidden', '');
    const showError = (msg: string, focusEl: HTMLElement) => {
      addError = msg;
      errLine.textContent = msg;
      errLine.removeAttribute('hidden');
      focusEl.focus();
    };

    const foot = createEl('div', 'evo-form-actions');
    const submitBtn = createEl('button', 'btn btn-sm btn-accent', addSubmitting ? '提交中…' : '保存记忆') as HTMLButtonElement;
    submitBtn.id = 'btn-evo-submit-memory';
    submitBtn.type = 'submit';
    if (addSubmitting) {
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
    }
    const cancelBtn = createButton('取消', 'btn btn-sm btn-ghost');
    cancelBtn.addEventListener('click', () => {
      addOpen = false;
      addError = '';
      addDraft = defaultDraft();
      render();
    });
    foot.append(submitBtn, cancelBtn);

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      addDraft = {
        scope: sScope.value as EvolutionMemoryScope,
        workspaceRoot: sWorkspace.value,
        stackTag: iStack.value,
        memoryType: sType.value || 'lesson',
        title: iTitle.value,
        guidance: tBody.value,
        why: tWhy.value,
        howToApply: tHow.value
      };
      const scope = addDraft.scope;
      if (isProjectScoped(scope) && !sWorkspace.value.trim() && !deps.getSelectedWorkspace().root && !deps.getWorkspaces()[0]) {
        showError('项目级记忆需要选定一个归属项目；当前尚未检测到已观察工作区。', sWorkspace);
        return;
      }
      if (scope === 'stack' && !iStack.value.trim()) {
        showError('作用域为技术栈时必须填写技术栈标签（stackTag）。', iStack);
        return;
      }
      if (!iTitle.value.trim()) {
        showError('请填写记忆标题。', iTitle);
        return;
      }
      if (!tBody.value.trim()) {
        showError('请填写记忆正文。', tBody);
        return;
      }
      if ((addDraft.memoryType === 'feedback' || addDraft.memoryType === 'project') && (!tWhy.value.trim() || !tHow.value.trim())) {
        showError('反馈与项目类型需要写清「为什么」与「适用条件」。', tWhy.value.trim() ? tHow : tWhy);
        return;
      }
      addError = '';
      errLine.setAttribute('hidden', '');
      void submitNewMemory();
    });

    form.append(grid,
      field('标题', iTitle, 'evo-new-mem-title'),
      field('正文', tBody, 'evo-new-mem-guidance'),
      field('为什么', tWhy, 'evo-new-mem-why'),
      field('适用条件', tHow, 'evo-new-mem-how'),
      errLine,
      foot);
    formBox.appendChild(form);
  }

  async function submitNewMemory() {
    addSubmitting = true;
    render();
    try {
      const scope = addDraft.scope;
      const isProject = scope === 'project_private' || scope === 'project_shared';
      const wsRoot = isProject ? (addDraft.workspaceRoot || deps.getSelectedWorkspace().root || deps.getWorkspaces()[0]?.workspaceRoot || '') : '';
      const matched = wsRoot ? deps.getWorkspaces().find((w) => w.workspaceRoot === wsRoot) : null;
      const wsHash = isProject ? (matched?.workspaceHash || deps.getSelectedWorkspace().hash) : '';
      await deps.callHost('evolution.upsertMemory', {
        scope,
        workspaceHash: wsHash || undefined,
        workspaceRoot: wsRoot || undefined,
        stackTag: scope === 'stack' ? (addDraft.stackTag.trim() || undefined) : undefined,
        memoryType: addDraft.memoryType,
        title: addDraft.title.trim(),
        guidance: addDraft.guidance.trim(),
        why: addDraft.why.trim() || undefined,
        howToApply: addDraft.howToApply.trim() || undefined
      });
      if (disposed) return;
      const savedTitle = addDraft.title.trim();
      addOpen = false;
      addError = '';
      addDraft = defaultDraft();
      deps.onStatus?.(`已保存记忆：${savedTitle}`);
      deps.onDataChanged?.();
      await loadMemories();
    } catch (err) {
      if (!disposed) addError = errorMessage(err, '保存记忆失败，请重试');
    } finally {
      addSubmitting = false;
      if (!disposed) render();
    }
  }

  // ---------------- 列表 ----------------
  function groupKeyOf(mem: EvolutionMemoryItem): { key: string; order: number; label: string } {
    const scope = scopeOf(mem);
    if (mem.sourceType === 'external') {
      const ws = mem.workspaceHash ? deps.resolveWorkspaceDisplay(mem.workspaceHash, mem.workspaceName, mem.workspaceRoot) : null;
      return { key: `ext:${mem.workspaceHash || ''}`, order: 4, label: `外部记忆（${sourceLabel(mem)}）· ${ws ? ws.name : '未关联工作区'}` };
    }
    if (scope === 'global') return { key: 'global', order: 0, label: '全局记忆' };
    if (scope === 'stack') return { key: `stack:${mem.stackTag || ''}`, order: 1, label: `技术栈记忆 · ${mem.stackTag || '未标注'}` };
    const ws = deps.resolveWorkspaceDisplay(mem.workspaceHash, mem.workspaceName, mem.workspaceRoot);
    if (scope === 'project_shared') return { key: `shared:${mem.workspaceHash}`, order: 3, label: `仓库共享经验 · ${ws ? ws.name : '未关联'}` };
    return { key: `project:${mem.workspaceHash}`, order: 2, label: `项目记忆 · ${ws ? ws.name : '未关联'}` };
  }

  function sortWithinGroup(a: EvolutionMemoryItem, b: EvolutionMemoryItem): number {
    const ta = MEMORY_TYPE_ORDER.indexOf(typeOf(a));
    const tb = MEMORY_TYPE_ORDER.indexOf(typeOf(b));
    if (ta !== tb) return ta - tb;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const rank = Number(b.rankScore || 0) - Number(a.rankScore || 0);
    if (rank) return rank;
    const la = Number(a.lastUsedMs ?? a.lastHitMs ?? 0);
    const lb = Number(b.lastUsedMs ?? b.lastHitMs ?? 0);
    if (la !== lb) return lb - la;
    return Number(b.updatedMs || 0) - Number(a.updatedMs || 0) || a.id - b.id;
  }

  function visibleItems(): EvolutionMemoryItem[] {
    return items.filter((m) => {
      if (filters.status === 'not_archived') {
        if (m.status === 'archived') return false;
      } else if (filters.status && m.status !== filters.status) {
        return false;
      }
      if (filters.scope && m.scope !== filters.scope) return false;
      return true;
    });
  }

  function renderList() {
    if (editingId && listBox.querySelector(`#evo-mc-edit-${editingId}`)) return;
    listBox.textContent = '';
    if (linkedMemoryId) {
      const id = linkedMemoryId;
      const leave = createButton(`查看关联记忆 #${id} · 返回筛选列表`, 'btn btn-sm', 'btn-evo-leave-memory');
      leave.addEventListener('click', () => {
        if (editingId) {
          deps.onStatus?.('请先完成或取消编辑', true);
          return;
        }
        linkedMemoryId = 0;
        expanded.delete(id);
        renderList();
      });
      listBox.appendChild(leave);
      const detail = details.get(id);
      listBox.appendChild(detail?.data ? renderRow(detail.data.memory) : renderDetail({ id } as EvolutionMemoryItem));
      return;
    }
    if (showLoading && !loadedOnce) {
      listBox.appendChild(renderStateBox('正在加载记忆台…'));
      return;
    }
    if (loadError) {
      listBox.appendChild(renderStateBox(`记忆台加载失败：${loadError}`, { error: true, onRetry: () => { void loadMemories(); } }));
      return;
    }
    const visible = visibleItems();
    if (visible.length === 0) {
      const hasFilters = Boolean(filters.scope || filters.type || filters.health || filters.recent || filters.source ||
        filters.status !== 'not_archived' || filters.query.trim());
      const archivedCount = deps.getArchivedCount();
      const box = renderStateBox(
        hasFilters
          ? '当前筛选或检索条件下没有匹配的记忆。'
          : (archivedCount > 0
            ? `当前没有生效中或待复核的记忆，另有 ${archivedCount} 条已归档记忆默认隐藏。`
            : '当前工作区还没有记忆。模型会在会话中当场记下，也可以点击右上角「新增记忆」。'),
        { id: 'evo-mem-empty-hint' }
      );
      if (hasFilters) {
        const clearBtn = createButton('清除筛选', 'btn btn-sm', 'btn-evo-reset-mem-filter');
        clearBtn.addEventListener('click', () => {
          filters.scope = '';
          filters.type = '';
          filters.health = '';
          filters.recent = '';
          filters.source = '';
          filters.status = 'not_archived';
          filters.query = '';
          void loadMemories();
        });
        box.appendChild(clearBtn);
      } else {
        const showArchived = createButton(`查看已归档（${archivedCount}）`, 'btn btn-sm btn-ghost', 'btn-evo-show-archived-memories');
        if (archivedCount <= 0) showArchived.setAttribute('hidden', '');
        showArchived.addEventListener('click', () => {
          filters.status = 'archived';
          void loadMemories();
        });
        box.appendChild(showArchived);
      }
      listBox.appendChild(box);
      return;
    }

    const groups = new Map<string, { order: number; label: string; items: EvolutionMemoryItem[] }>();
    for (const m of visible) {
      const g = groupKeyOf(m);
      if (!groups.has(g.key)) groups.set(g.key, { order: g.order, label: g.label, items: [] });
      groups.get(g.key)!.items.push(m);
    }
    const sortedGroups = [...groups.entries()].sort((a, b) => a[1].order - b[1].order || a[1].label.localeCompare(b[1].label));
    for (const [key, group] of sortedGroups) {
      const section = createEl('section', 'evo-mc-group');
      section.setAttribute('data-memory-group', key);
      section.appendChild(createEl('h3', 'evo-mc-group-title', `${group.label}（${group.items.length}）`));
      group.items.sort(sortWithinGroup);
      let lastType = '';
      const list = createEl('div', 'evo-cards-list');
      for (const mem of group.items) {
        const t = typeOf(mem);
        if (t !== lastType) {
          lastType = t;
          list.appendChild(createEl('p', 'evo-mc-type-label', `${MEMORY_TYPE_LABELS[t]}（${t}）`));
        }
        list.appendChild(renderRow(mem));
      }
      section.appendChild(list);
      listBox.appendChild(section);
    }
  }

  function renderRow(mem: EvolutionMemoryItem): HTMLElement {
    const card = createEl('article', 'card evo-item-card evo-mc-row');
    card.setAttribute('data-memory-id', String(mem.id));
    const scope = scopeOf(mem);
    const isProjectScoped = scope === 'project_private' || scope === 'project_shared';
    const ws = (isProjectScoped || Boolean(mem.workspaceHash))
      ? deps.resolveWorkspaceDisplay(mem.workspaceHash, mem.workspaceName, mem.workspaceRoot)
      : null;

    const head = createEl('div', 'evo-item-head');
    const titleWrap = createEl('div', 'evo-item-title-wrap');
    const isOpen = expanded.has(mem.id);
    const titleBtn = createButton(`#${mem.id} ${mem.title || '（无标题）'}`, 'btn-link evo-mc-title-btn');
    titleBtn.setAttribute('aria-expanded', String(isOpen));
    titleBtn.setAttribute('aria-controls', `evo-mc-detail-${mem.id}`);
    titleBtn.setAttribute('data-memory-toggle', String(mem.id));
    titleBtn.addEventListener('click', () => toggleDetail(mem.id));
    titleWrap.appendChild(createEl('h3', 'evo-item-title')).appendChild(titleBtn);

    const badges = createEl('div', 'evo-badges');
    const t = typeOf(mem);
    const typePill = createEl('span', 'status-pill is-info', MEMORY_TYPE_LABELS[t]);
    typePill.title = MEMORY_TYPE_HINTS[t] || '';
    typePill.setAttribute('data-memory-type', t);
    badges.appendChild(typePill);
    const src = createEl('span', `status-pill ${mem.sourceType === 'external' ? 'is-warn' : 'is-muted'}`, sourceLabel(mem));
    src.setAttribute('data-memory-source', mem.sourceType === 'external' ? 'external' : 'native');
    badges.appendChild(src);
    if (ws) {
      const chip = createEl('span', 'inline-metric-chip evo-project-chip', `项目：${ws.name}`);
      chip.setAttribute('data-memory-project', ws.name);
      chip.title = ws.root ? `归属项目路径：${ws.root}` : `归属项目哈希：${ws.hash}`;
      badges.appendChild(chip);
    } else if (isProjectScoped && mem.sourceType !== 'external') {
      const chip = createEl('span', 'inline-metric-chip evo-project-chip', '项目：未关联');
      chip.setAttribute('data-memory-project', '');
      badges.appendChild(chip);
    }
    if (mem.stackTag) badges.appendChild(createEl('span', 'inline-metric-chip', mem.stackTag));
    const tier = String(mem.tier || 'T1');
    const tierChip = createEl('span', 'inline-metric-chip evo-tabular', tier);
    tierChip.title = TIER_LABELS[tier] || tier;
    tierChip.setAttribute('data-memory-tier', tier);
    badges.appendChild(tierChip);
    const health = HEALTH_LABELS[String(mem.health || 'observing')] || { label: String(mem.health || ''), tone: 'is-muted' };
    const healthPill = createEl('span', `status-pill ${health.tone}`, health.label);
    healthPill.setAttribute('data-memory-health', String(mem.health || 'observing'));
    badges.appendChild(healthPill);
    if (mem.status && mem.status !== 'active') {
      badges.appendChild(createEl('span', `status-pill ${mem.status === 'stale' ? 'is-warn' : 'is-muted'}`, mem.status === 'stale' ? '待复核' : '已归档'));
    }
    if (mem.sourceType === 'external' && mem.externalState && mem.externalState !== 'active') {
      const st = EXTERNAL_STATE_LABELS[mem.externalState] || { label: mem.externalState, tone: 'is-muted' };
      const stPill = createEl('span', `status-pill ${st.tone}`, st.label);
      stPill.setAttribute('data-memory-source-state', mem.externalState);
      badges.appendChild(stPill);
    }
    if (mem.pinned) badges.appendChild(createEl('span', 'status-pill is-ok', '置顶'));
    if (mem.duplicateOf) {
      const dup = createEl('span', 'status-pill is-muted', '与外部来源重复');
      dup.setAttribute('data-memory-duplicate', '1');
      badges.appendChild(dup);
    }
    head.append(titleWrap, badges);
    card.appendChild(head);

    const summary = mem.snippet || mem.description || mem.howToApply || mem.guidance || '';
    if (summary) card.appendChild(createEl('p', 'evo-item-rationale evo-mc-summary', summary));
    const foot = createEl('div', 'evo-item-foot');
    foot.appendChild(createEl('span', 'hint evo-tabular', `${formatLastUsed(mem.lastUsedMs ?? mem.lastHitMs)} · 更新于 ${formatDateTime(mem.updatedMs)}`));
    card.appendChild(foot);

    if (isOpen) card.appendChild(renderDetail(mem));
    return card;
  }

  // ---------------- 详情 ----------------
  function toggleDetail(id: number) {
    if (id === linkedMemoryId) {
      if (editingId) return;
      linkedMemoryId = 0;
    }
    if (expanded.has(id)) {
      expanded.delete(id);
      details.delete(id);
      constraints.delete(id);
      if (editingId === id) editingId = 0;
      renderList();
      return;
    }
    expanded.add(id);
    renderList();
    void loadDetail(id);
  }

  function openDetailById(id: number) {
    if (editingId) {
      deps.onStatus?.('请先完成或取消正在编辑的记忆', true);
      return;
    }
    if (linkedMemoryId && linkedMemoryId !== id) expanded.delete(linkedMemoryId);
    linkedMemoryId = id;
    expanded.add(id);
    details.delete(id);
    void loadDetail(id);
    renderList();
    listBox.scrollIntoView?.({ block: 'nearest' });
  }

  function clearLink() {
    if (linkedMemoryId && !editingId) {
      expanded.delete(linkedMemoryId);
      linkedMemoryId = 0;
    }
  }

  async function loadDetail(id: number, redraw = true) {
    const request: DetailSlot = { loading: true, error: '', data: details.get(id)?.data || null };
    details.set(id, request);
    try {
      const res = await deps.callHost('evolution.getMemoryDetail', { id }) as Partial<MemoryDetail> | null;
      if (disposed || details.get(id) !== request) return;
      if (!res || !res.memory || res.memory.id !== id) {
        details.set(id, { loading: false, error: '记忆详情为空', data: null });
      } else {
        details.set(id, {
          loading: false,
          error: '',
          data: {
            memory: res.memory as EvolutionMemoryItem,
            file: res.file || null,
            revisions: Array.isArray(res.revisions) ? res.revisions : [],
            events: Array.isArray(res.events) ? res.events : [],
            duplicateTarget: res.duplicateTarget || null,
            external: res.external || null
          }
        });
      }
    } catch (err) {
      if (disposed || details.get(id) !== request) return;
      details.set(id, { loading: false, error: errorMessage(err, '读取记忆详情失败'), data: null });
    }
    if (redraw && !disposed && expanded.has(id)) renderList();
  }

  function renderDetail(mem: EvolutionMemoryItem): HTMLElement {
    const box = createEl('section', 'evo-mc-detail');
    box.id = `evo-mc-detail-${mem.id}`;
    box.setAttribute('aria-label', `记忆 #${mem.id} 详情`);
    const slot = details.get(mem.id);
    if (!slot || (slot.loading && !slot.data)) {
      box.appendChild(createEl('p', 'hint', '正在读取记忆详情…'));
      return box;
    }
    if (slot.error && !slot.data) {
      box.appendChild(renderStateBox(`读取记忆详情失败：${slot.error}`, { error: true, onRetry: () => { void loadDetail(mem.id); } }));
      return box;
    }
    const d = slot.data!;
    const m = d.memory;
    const isExternal = m.sourceType === 'external';
    const hard = m.tier === 'T3' || m.tier === 'T4';

    if (editingId === m.id && !isExternal) {
      box.appendChild(renderEditForm(m, d));
      return box;
    }

    const dl = createEl('dl', 'evo-mc-fields');
    const addField = (label: string, value: string | HTMLElement, attr = '') => {
      if (typeof value === 'string' && !value.trim()) return;
      const dt = createEl('dt', '', label);
      const dd = createEl('dd');
      if (attr) dd.setAttribute('data-detail-field', attr);
      if (typeof value === 'string') dd.textContent = value;
      else dd.appendChild(value);
      dl.append(dt, dd);
    };
    const body = d.file?.body || m.guidance || '';
    const why = d.file?.why || m.why || '';
    const how = d.file?.howToApply || m.howToApply || '';
    addField('正文', createEl('div', 'evo-mc-text', body || '-'), 'body');
    addField('为什么', why, 'why');
    addField('适用条件', how, 'howToApply');
    addField('摘要', m.description || '', 'description');
    if (isExternal && d.external) {
      const st = EXTERNAL_STATE_LABELS[d.external.state] || { label: d.external.state, tone: 'is-muted' };
      addField('来源', `${d.external.importer === 'claude' ? 'Claude' : '外部'}：${d.external.sourceFile || d.external.path}（${st.label}）`, 'source');
      addField('来源文件', d.external.path, 'sourcePath');
    } else {
      addField('来源', m.scope === 'project_shared' ? '仓库共享经验（仓库 .tiangong/memory.json）' : '天工', 'source');
      if (d.file) addField('文件路径', d.file.exists ? d.file.path : `${d.file.path}（文件缺失，下次对账时处理）`, 'filePath');
    }
    addField('保存时间', `创建 ${formatDateTime(m.createdMs)} · 更新 ${formatDateTime(m.updatedMs)}`, 'savedAt');
    if (m.reviewDueMs) addField('复核日期', formatDate(m.reviewDueMs), 'reviewDue');
    const evidence = (m.sourceEvidence || {}) as Record<string, unknown>;
    const quote = typeof evidence.quote === 'string' ? evidence.quote : '';
    const conv = typeof evidence.conversationId === 'string' ? evidence.conversationId : '';
    if (quote || conv) {
      const wrap = createEl('div', 'evo-mc-origin');
      if (quote) wrap.appendChild(createEl('q', 'evo-mc-quote', quote));
      if (conv) wrap.appendChild(renderConversationLink(conv));
      addField('来源原话与会话', wrap, 'origin');
    }
    addField('健康状态', (HEALTH_LABELS[String(m.health || 'observing')] || { label: String(m.health || '') }).label, 'health');
    addField('最近用到', `${formatLastUsed(m.lastUsedMs ?? m.lastHitMs)}（累计命中 ${m.hitCount ?? 0} 次）`, 'lastUsed');
    if (m.duplicateOf) {
      const dup = m.duplicateOf;
      const text = dup.memoryId
        ? `外部记忆 #${dup.memoryId}${d.duplicateTarget ? `「${d.duplicateTarget.title}」` : ''}`
        : `${dup.filePath || ''}${dup.section ? ` · 小节「${dup.section}」` : ''}`;
      addField('与外部来源重复', `${text}${dup.note ? `（${dup.note}）` : ''}`, 'duplicate');
    }
    box.appendChild(dl);

    // 档位
    const tierRow = createEl('div', 'evo-mc-tier-row');
    const tierLabel = createEl('label', 'evo-inline-label', '档位');
    tierLabel.setAttribute('for', `evo-mc-tier-${m.id}`);
    const tierSel = createEl('select', 'evo-select') as HTMLSelectElement;
    tierSel.id = `evo-mc-tier-${m.id}`;
    for (const tier of ['T0', 'T1', 'T2', 'T3', 'T4']) {
      const opt = document.createElement('option');
      opt.value = tier;
      opt.textContent = TIER_LABELS[tier];
      if (!SOFT_TIERS.includes(tier)) {
        opt.disabled = true;
        opt.title = '硬档位只出升档提案，批准后生效';
      }
      tierSel.appendChild(opt);
    }
    tierSel.value = String(m.tier || 'T1');
    tierSel.disabled = busy.has(m.id) || !SOFT_TIERS.includes(String(m.tier || 'T1'));
    tierSel.addEventListener('change', () => {
      if (tierSel.disabled || !SOFT_TIERS.includes(tierSel.value)) {
        tierSel.value = m.tier || 'T1';
        return;
      }
      void runMemoryAction(m.id, 'evolution.setMemoryTier', { id: m.id, tier: tierSel.value }, `已把 #${m.id} 调到 ${tierSel.value}`);
    });
    tierRow.append(tierLabel, tierSel, createEl('span', 'hint', hard
      ? '硬约束生效期间，请先降档或撤销，再编辑、归档或删除记忆。'
      : 'T0 仅检索，T1 开局索引，T2 另加情境提醒。T3 命令守卫与 T4 常驻规则需逐项审批。'));
    box.appendChild(tierRow);
    if (!isExternal) {
      const key = [m.createdMs, m.updatedMs, m.tier, m.status, m.health, d.revisions[0]?.id].join('/');
      if (constraints.get(m.id)?.key !== key) {
        const element = createConstraintSection(m, body, deps.callHost, message => {
          if (!disposed) {
            deps.onStatus?.(message);
            deps.onDataChanged?.();
          }
        }, deps.onOpenInbox);
        constraints.set(m.id, { key, element });
      }
      box.appendChild(constraints.get(m.id)!.element);
    }
    if (m.tier === 'T3') {
      const recent = d.events.filter(e => ['guard_block', 'guard_pass', 'guard_false_block'].includes(e.eventType))
        .sort((a, b) => b.ts - a.ts).slice(0, 3);
      const log = createEl('div', 'evo-mc-triggers');
      log.appendChild(createEl('h4', 'evo-mc-subtitle', '最近的守卫动作'));
      if (!recent.length) log.appendChild(createEl('p', 'hint', '近期没有拦截、放行或误拦记录。'));
      for (const event of recent) {
        const row = createEl('div', 'evo-sk-host');
        row.appendChild(createEl('span', '', [formatDateTime(event.ts), EVENT_TYPE_LABELS[event.eventType],
          event.detail?.passKind === 'once' ? '单次放行' : event.detail?.passKind === 'retry' ? '重试放行' : '',
          Array.isArray(event.detail?.patterns) ? event.detail.patterns.join('、') : ''
        ].filter(Boolean).join(' · ')));
        if (event.conversationId) row.appendChild(renderConversationLink(event.conversationId));
        log.appendChild(row);
      }
      box.appendChild(log);
    }

    // 触发器
    const triggers = Array.isArray(m.triggers) ? m.triggers : [];
    const trigBox = createEl('div', 'evo-mc-triggers');
    trigBox.appendChild(createEl('h4', 'evo-mc-subtitle', `触发器（${triggers.length}）`));
    if (triggers.length === 0) {
      trigBox.appendChild(createEl('p', 'hint', hard ? '没有普通提醒触发器。' : '没有触发器：只在开局索引或检索时出现。'));
    } else {
      const ul = createEl('ul', 'evo-mc-trigger-list');
      for (const tr of triggers.slice(0, 60)) {
        const evidence = tr.evidence as Record<string, unknown> | undefined;
        const from = String(evidence?.from || '');
        const signals = Array.isArray(evidence?.signalIds) ? evidence.signalIds.filter(Number.isSafeInteger) : [];
        const origins = signals.slice(0, 5).map(id => `#${id}`).join('、');
        const source = [TRIGGER_FROM_LABELS[from] || from, origins ? `线索 ${origins}${signals.length > 5 ? ' 等' : ''}` : ''].filter(Boolean);
        ul.appendChild(createEl('li', '', `${TRIGGER_KIND_LABELS[tr.kind] || tr.kind} · ${tr.value}${source.length ? `（${source.join(' · ')}）` : ''}`));
      }
      trigBox.appendChild(ul);
    }
    box.appendChild(trigBox);

    // 时间线
    box.appendChild(renderTimeline(m, d));

    // 外部重复标注
    if (!isExternal) box.appendChild(renderDuplicateForm(m));

    // 操作
    const actions = createEl('div', 'evo-item-actions evo-mc-actions');
    const isBusy = busy.has(m.id);
    if (isExternal) {
      const convBtn = createButton('转为天工记忆', 'btn btn-sm btn-accent');
      convBtn.setAttribute('data-mem-action', 'convert');
      convBtn.disabled = isBusy;
      convBtn.addEventListener('click', () => { void handleConvert(m); });
      actions.appendChild(convBtn);
      actions.appendChild(createEl('span', 'hint', '外部记忆只读，跟随来源文件；需要修改时先转为天工记忆'));
    } else {
      const editBtn = createButton('编辑', 'btn btn-sm');
      editBtn.setAttribute('data-mem-action', 'edit');
      editBtn.disabled = isBusy || hard;
      editBtn.addEventListener('click', () => {
        editingId = m.id;
        renderList();
      });
      actions.appendChild(editBtn);
    }
    const pinBtn = createButton(m.pinned ? '取消置顶' : '置顶', 'btn btn-sm btn-ghost');
    pinBtn.setAttribute('data-mem-action', m.pinned ? 'unpin' : 'pin');
    pinBtn.disabled = isBusy;
    pinBtn.addEventListener('click', () => {
      void runMemoryAction(m.id, 'evolution.setMemoryPinned', { id: m.id, pinned: !m.pinned }, m.pinned ? `已取消置顶 #${m.id}` : `已置顶 #${m.id}`);
    });
    actions.appendChild(pinBtn);
    const nextStatus = m.status === 'archived' ? 'active' : 'archived';
    const statusBtn = createButton(nextStatus === 'active' ? '恢复生效' : '归档', 'btn btn-sm btn-ghost');
    statusBtn.setAttribute('data-mem-action', nextStatus === 'active' ? 'restore' : 'archive');
    statusBtn.disabled = isBusy || hard;
    statusBtn.addEventListener('click', () => {
      void runMemoryAction(m.id, 'evolution.updateMemoryStatus', { id: m.id, status: nextStatus }, nextStatus === 'archived' ? `已归档 #${m.id}` : `已恢复 #${m.id}`);
    });
    actions.appendChild(statusBtn);
    if (!isExternal) {
      const delBtn = createButton('删除', 'btn btn-sm btn-danger');
      delBtn.setAttribute('data-mem-action', 'delete');
      delBtn.disabled = isBusy || hard;
      delBtn.addEventListener('click', () => { void handleDelete(m); });
      actions.appendChild(delBtn);
    }
    box.appendChild(actions);
    return box;
  }

  function renderConversationLink(conversationId: string): HTMLElement {
    const btn = createButton(`会话 ${conversationId.slice(0, 8)}`, 'btn btn-sm btn-ghost');
    btn.setAttribute('data-conversation-id', conversationId);
    btn.title = conversationId;
    btn.disabled = typeof deps.onNavigateConversation !== 'function';
    btn.addEventListener('click', () => deps.onNavigateConversation?.(conversationId));
    return btn;
  }

  function renderTimeline(m: EvolutionMemoryItem, d: MemoryDetail): HTMLElement {
    const box = createEl('div', 'evo-mc-timeline');
    type Entry = { ts: number; kind: 'revision' | 'event'; rev?: DetailRevision; ev?: DetailEvent };
    const entries: Entry[] = [];
    for (const rev of d.revisions) entries.push({ ts: rev.ts, kind: 'revision', rev });
    for (const ev of d.events) {
      if (TIMELINE_EVENT_TYPES.has(ev.eventType)) entries.push({ ts: ev.ts, kind: 'event', ev });
    }
    entries.sort((a, b) => b.ts - a.ts);
    box.appendChild(createEl('h4', 'evo-mc-subtitle', `时间线（${entries.length}）`));
    if (entries.length === 0) {
      box.appendChild(createEl('p', 'hint', '还没有送达、修订或升降档记录。'));
      return box;
    }
    const ol = createEl('ol', 'evo-mc-timeline-list');
    for (const e of entries.slice(0, 60)) {
      const li = createEl('li', 'evo-mc-timeline-item');
      li.appendChild(createEl('span', 'hint evo-tabular', formatDateTime(e.ts)));
      if (e.kind === 'revision' && e.rev) {
        const rev = e.rev;
        li.setAttribute('data-revision-id', String(rev.id));
        const tierChange = rev.before?.tier !== rev.after?.tier && rev.before && rev.after ? `（档位 ${rev.before.tier} -> ${rev.after.tier}）` : '';
        li.appendChild(createEl('span', 'evo-mc-timeline-text', `${REVISION_ACTION_LABELS[rev.action] || rev.action} · ${ACTOR_LABELS[rev.actor] || rev.actor}${rev.reason ? ` · ${rev.reason}` : ''}${tierChange}`));
        const review = rev.action === 'review' || rev.action === 'review_rollback';
        const group = review && Array.isArray(rev.evidence?.group) ? rev.evidence.group : [];
        const affected = group.map(id => '#' + id).join('、');
        if (review) {
          const op = REVIEW_LABELS[rev.evidence?.operation || ''] || '修订';
          li.appendChild(createEl('span', 'hint', [op, affected].filter(Boolean).join(' · ')));
          const runId = Number(rev.evidence?.runId);
          if (Number.isSafeInteger(runId) && runId > 0) {
            const link = createButton(`报告 #${runId}`, 'btn btn-sm btn-ghost');
            link.addEventListener('click', () => deps.onOpenReport(runId));
            li.appendChild(link);
          }
        }
        const undoable = !rev.rolledBackMs && rev.action !== 'review_rollback' && rev.actor !== 'import' && rev.action !== 'convert' && m.sourceType !== 'external' &&
          !RULE_REVISIONS.has(rev.action) && m.tier !== 'T4' && (m.tier !== 'T3' || GUARD_REVISIONS.has(rev.action)) &&
          !(m.scope === 'project_shared' && contentChanged(rev));
        if (rev.rolledBackMs) {
          li.appendChild(createEl('span', 'status-pill is-muted', '已撤销'));
        } else if (undoable) {
          const undoBtn = createButton('撤销', 'btn btn-sm btn-ghost');
          undoBtn.setAttribute('data-evo-undo-revision', String(rev.id));
          undoBtn.addEventListener('click', () => {
            void undoRevision(rev.id, m.id, `撤销这次${REVISION_ACTION_LABELS[rev.action] || '修改'}？`,
              review && group.length > 1 ? `将整组还原 ${affected}。${rev.evidence?.operation === 'split' ? '拆分新增的记忆也将移除。' : '合并时归档的记忆也会恢复。'}` :
              GUARD_REVISIONS.has(rev.action) ? `恢复到 ${rev.before?.tier || '原档位'} 及当时的守卫设置，可能重新拦截命令。`
                : '记忆恢复为这次修改之前的内容，撤销也会记入修订历史。');
          });
          li.appendChild(undoBtn);
        }
      } else if (e.ev) {
        const ev = e.ev;
        const trigger = ev.detail && typeof ev.detail === 'object' ? (ev.detail as Record<string, unknown>).trigger as Record<string, unknown> | undefined : undefined;
        const triggerText = trigger && trigger.kind ? ` · 命中${TRIGGER_KIND_LABELS[String(trigger.kind)] || trigger.kind}「${String(trigger.value || '')}」` : '';
        const stateText = ev.eventType === 'source_state' && ev.detail ? ` · ${String((ev.detail as Record<string, unknown>).state || '')}` : '';
        const detail = ev.detail || {};
        const cause = ev.eventType === 'health_adjusted' && Array.isArray(detail.conditions)
          ? detail.conditions.map(key => HEALTH_LABELS[String(key)]?.label).filter(Boolean).join('、')
          : '';
        const review = detail.correction as { state?: string; original?: string; dependent?: boolean } | undefined;
        const pending = review?.state === 'review'
          ? `原${review.original === 'missed' ? '漏送' : '误送'}待复核，不参与计分${review.dependent ? '，请核对相关调整或提案' : ''}`
          : detail.receiptConflict ? '读取回执冲突，待复核'
          : detail.dispatchPending || detail.deliveryPending ? '送达待核实'
          : detail.source === 'receipt_history' ? '旧回执已核实，不重复计分' : '';
        const proof = Number.isSafeInteger(detail.signalId) ? `线索 #${detail.signalId}` : '';
        const activity = [
          EVENT_TYPE_LABELS[ev.eventType] || ev.eventType,
          ev.channel ? CHANNEL_LABELS[ev.channel] || ev.channel : '',
          ev.isSubsession ? '子会话' : '',
          ev.eventType === 'delivered' && ev.evolveExcluded ? '提炼会话，不计入健康统计' : '',
          ev.verificationOnly ? '验收工程，仅供核对，不参与学习' : '',
          ev.eventType === 'used' && ['memory_get', 'memory_file'].includes(String(detail.relation)) ? '已读取，尚不能证明遵守' : '',
          detail.mode === 'warn' ? '警告' : detail.mode === 'deny' ? '严格' : '',
          detail.passKind === 'once' ? '单次放行' : detail.passKind === 'retry' ? '重试放行' : '',
          Array.isArray(detail.patterns) ? detail.patterns.join('、') : '',
          Number.isSafeInteger(detail.proposalId) ? `提案 #${detail.proposalId}` : '',
          cause, proof, pending
        ].filter(Boolean).join(' · ');
        li.appendChild(createEl('span', 'evo-mc-timeline-text', activity + triggerText + stateText));
        if (ev.conversationId) li.appendChild(renderConversationLink(ev.conversationId));
      }
      ol.appendChild(li);
    }
    box.appendChild(ol);
    return box;
  }

  function renderDuplicateForm(m: EvolutionMemoryItem): HTMLElement {
    const box = createEl('div', 'evo-mc-dup');
    box.appendChild(createEl('h4', 'evo-mc-subtitle', '与外部来源重复'));
    const row = createEl('div', 'evo-mc-dup-row');
    const target = createEl('input', 'evo-input-sm') as HTMLInputElement;
    target.id = `evo-mc-dup-target-${m.id}`;
    target.type = 'text';
    target.placeholder = '外部记忆编号（如 #12）或外部文件绝对路径';
    target.setAttribute('aria-label', '重复的外部记忆编号或文件路径');
    const section = createEl('input', 'evo-input-sm') as HTMLInputElement;
    section.id = `evo-mc-dup-section-${m.id}`;
    section.type = 'text';
    section.placeholder = '小节标题（可选）';
    section.setAttribute('aria-label', '重复内容所在的小节标题');
    const markBtn = createButton('标注重复', 'btn btn-sm');
    markBtn.setAttribute('data-mem-action', 'mark-duplicate');
    markBtn.addEventListener('click', () => {
      const raw = target.value.trim();
      if (!raw) {
        deps.onStatus?.('请填写外部记忆编号或文件路径', true);
        target.focus();
        return;
      }
      const idMatch = /^#?(\d+)$/.exec(raw);
      const params: Record<string, unknown> = idMatch
        ? { id: m.id, memoryId: Number(idMatch[1]) }
        : { id: m.id, filePath: raw, ...(section.value.trim() ? { section: section.value.trim() } : {}) };
      void runMemoryAction(m.id, 'evolution.markExternalDuplicate', params, `已标注 #${m.id} 与外部来源重复`);
    });
    row.append(target, section, markBtn);
    if (m.duplicateOf) {
      const clearBtn = createButton('清除标注', 'btn btn-sm btn-ghost');
      clearBtn.setAttribute('data-mem-action', 'clear-duplicate');
      clearBtn.addEventListener('click', () => {
        void runMemoryAction(m.id, 'evolution.markExternalDuplicate', { id: m.id, clear: true }, `已清除 #${m.id} 的重复标注`);
      });
      row.appendChild(clearBtn);
    }
    box.appendChild(row);
    box.appendChild(createEl('p', 'hint', '只做标注，不改正文、不影响送达；可在时间线里撤销。'));
    return box;
  }

  function renderEditForm(m: EvolutionMemoryItem, d: MemoryDetail): HTMLElement {
    const form = createEl('form', 'evo-mc-edit-form') as HTMLFormElement;
    form.id = `evo-mc-edit-${m.id}`;
    form.setAttribute('novalidate', '');
    const mk = (label: string, el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, key: string) => {
      const col = createEl('div', 'field-col');
      el.id = `evo-mc-edit-${key}-${m.id}`;
      const lbl = createEl('label', '', label);
      lbl.setAttribute('for', el.id);
      col.append(lbl, el);
      return col;
    };
    const iTitle = createEl('input', 'evo-input') as HTMLInputElement;
    iTitle.type = 'text';
    iTitle.value = m.title || '';
    const sType = createEl('select', 'evo-select') as HTMLSelectElement;
    for (const t of MEMORY_TYPE_ORDER) {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = `${MEMORY_TYPE_LABELS[t]}（${t}）`;
      sType.appendChild(opt);
    }
    sType.value = typeOf(m);
    const iDesc = createEl('input', 'evo-input') as HTMLInputElement;
    iDesc.type = 'text';
    iDesc.value = m.description || '';
    const tBody = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tBody.rows = 5;
    tBody.value = d.file?.body || m.guidance || '';
    const tWhy = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tWhy.rows = 2;
    tWhy.value = d.file?.why || m.why || '';
    const tHow = createEl('textarea', 'evo-textarea') as HTMLTextAreaElement;
    tHow.rows = 2;
    tHow.value = d.file?.howToApply || m.howToApply || '';
    const errLine = createEl('p', 'evo-error-text');
    errLine.setAttribute('hidden', '');
    const foot = createEl('div', 'evo-form-actions');
    const saveBtn = createEl('button', 'btn btn-sm btn-accent', '保存修改') as HTMLButtonElement;
    saveBtn.type = 'submit';
    saveBtn.id = `btn-evo-mc-save-${m.id}`;
    const cancelBtn = createButton('取消', 'btn btn-sm btn-ghost');
    cancelBtn.addEventListener('click', () => {
      editingId = 0;
      renderList();
    });
    foot.append(saveBtn, cancelBtn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const patch: Record<string, unknown> = {};
      if (iTitle.value.trim() !== (m.title || '')) patch.title = iTitle.value.trim();
      if (sType.value !== typeOf(m)) patch.type = sType.value;
      if (iDesc.value.trim() !== (m.description || '')) patch.description = iDesc.value.trim();
      if (tBody.value.trim() !== (d.file?.body || m.guidance || '').trim()) patch.body = tBody.value.trim();
      if (tWhy.value.trim() !== (d.file?.why || m.why || '').trim()) patch.why = tWhy.value.trim();
      if (tHow.value.trim() !== (d.file?.howToApply || m.howToApply || '').trim()) patch.howToApply = tHow.value.trim();
      if (Object.keys(patch).length === 0) {
        errLine.textContent = '没有改动。';
        errLine.removeAttribute('hidden');
        return;
      }
      void saveEdit(m, patch, saveBtn, errLine);
    });
    form.append(
      mk('标题', iTitle, 'title'),
      mk('类型', sType, 'type'),
      mk('摘要', iDesc, 'description'),
      mk('正文', tBody, 'body'),
      mk('为什么', tWhy, 'why'),
      mk('适用条件', tHow, 'how'),
      createEl('p', 'hint', m.scope === 'project_shared'
        ? '仓库共享经验的修改会写回仓库 .tiangong/memory.json，保存前会确认路径。'
        : '直接修改天工目录里的记忆文件，并写入修订历史（可撤销）。'),
      errLine,
      foot
    );
    return form;
  }

  async function withRepoConfirm(method: string, params: Record<string, unknown>, verb: string): Promise<Record<string, unknown> | null> {
    let res = await deps.callHost(method, params) as Record<string, unknown> | null;
    if (res && res.requiresConfirmation === true) {
      const answer = await deps.dialog.ask({
        title: `确认${verb}仓库共享经验`,
        message: String(res.message || `${verb}会改写仓库文件，改动留在工作区由你提交。`),
        lines: [String(res.targetPath || '.tiangong/memory.json')],
        okLabel: `确认${verb}`,
        danger: verb === '删除'
      });
      if (!answer.ok) return null;
      // 仅使用开始编辑时看到的版本，确认弹窗不能拿更新后的版本代替。
      const version = params.sharedVersion;
      res = await deps.callHost(method, { ...params, ...(version ? { sharedVersion: version } : {}), confirmSharedWrite: true }) as Record<string, unknown> | null;
    }
    return res;
  }

  async function saveEdit(m: EvolutionMemoryItem, patch: Record<string, unknown>, btn: HTMLButtonElement, errLine: HTMLElement) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      const res = await withRepoConfirm('evolution.editMemory', {
        id: m.id, ...patch, ...(m.sharedVersion ? { sharedVersion: m.sharedVersion } : {}), reason: '面板编辑'
      }, '修改');
      if (disposed || !res) return;
      editingId = 0;
      deps.onStatus?.(`已保存 #${m.id} 的修改`);
      await afterChange();
    } catch (err) {
      if (disposed) return;
      errLine.textContent = errorMessage(err, '保存失败');
      errLine.removeAttribute('hidden');
    } finally {
      if (!disposed) {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      }
    }
  }

  async function handleDelete(m: EvolutionMemoryItem) {
    const answer = await deps.dialog.ask({
      title: '删除这条记忆？',
      message: `删除「${m.title}」后它不再送达；记忆文件移除，修订历史保留原文，可在时间线里撤销恢复。`,
      okLabel: '删除',
      danger: true
    });
    if (!answer.ok) return;
    busy.add(m.id);
    renderList();
    try {
      const res = await withRepoConfirm('evolution.deleteMemory', {
        id: m.id, ...(m.sharedVersion ? { sharedVersion: m.sharedVersion } : {}), reason: '面板删除'
      }, '删除');
      if (disposed || !res) return;
      expanded.delete(m.id);
      deps.onStatus?.(`已删除 #${m.id}`);
      deps.onDataChanged?.();
      await Promise.all([loadMemories(), loadConsoleState()]);
    } catch (err) {
      deps.onStatus?.(`删除失败：${errorMessage(err, '请重试')}`, true);
    } finally {
      busy.delete(m.id);
      if (!disposed) renderList();
    }
  }

  async function handleConvert(m: EvolutionMemoryItem) {
    const linked = Boolean(m.workspaceHash);
    const choices = linked
      ? [
          { value: 'project', label: '转为项目记忆', hint: '只在这个工作区送达' },
          { value: 'global', label: '转为全局记忆', hint: '跨全部工作区送达' }
        ]
      : [{ value: 'global', label: '转为全局记忆', hint: '这条外部记忆还没有关联工作区；也可以先在「迁移与导入」里指定工作区' }];
    const answer = await deps.dialog.ask({
      title: '转为天工记忆',
      message: `把「${m.title}」复制成天工自己的记忆文件；之后不再跟随来源文件，来源标记改为天工。`,
      choices,
      okLabel: '转为天工记忆'
    });
    if (!answer.ok) return;
    await runMemoryAction(m.id, 'evolution.convertExternalMemory', { id: m.id, scope: answer.choice === 'global' ? 'global' : 'project' }, `已把 #${m.id} 转为天工记忆`);
  }

  async function runMemoryAction(id: number, method: string, params: Record<string, unknown>, okText: string) {
    busy.add(id);
    renderList();
    try {
      await deps.callHost(method, params);
      if (disposed) return;
      deps.onStatus?.(okText);
      await afterChange();
    } catch (err) {
      if (!disposed) deps.onStatus?.(`操作失败：${errorMessage(err, '请重试')}`, true);
    } finally {
      busy.delete(id);
      if (!disposed) renderList();
    }
  }

  async function undoRevision(revisionId: number, memoryId: number, title: string, message: string) {
    const answer = await deps.dialog.ask({ title, message, okLabel: '撤销' });
    if (!answer.ok) return;
    try {
      const result = await deps.callHost('evolution.rollbackRevision', { revisionId, memoryId });
      if (disposed) return;
      if (result?.ok === false) throw new Error(result.error || '未确认撤销结果，请刷新核对');
      deps.onStatus?.(`已撤销修订 #${revisionId}${result?.permitPending ? ' · 守卫许可待同步' : ''}${result?.indexPending ? ' · 索引待更新' : ''}`);
      await afterChange();
    } catch (err) {
      if (!disposed) deps.onStatus?.(`撤销失败：${errorMessage(err, '请重试')}`, true);
    }
  }

  async function afterChange() {
    deps.onDataChanged?.();
    await Promise.all([loadMemories(), loadConsoleState()]);
  }

  // ---------------- 加载 ----------------
  function clearTimer() {
    if (loadingTimer !== null) {
      window.clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  }

  async function loadMemories() {
    const mySeq = ++seq;
    loading = true;
    loadError = '';
    clearTimer();
    loadingTimer = window.setTimeout(() => {
      loadingTimer = null;
      if (!disposed && mySeq === seq && loading) {
        showLoading = true;
        render();
      }
    }, 150);
    try {
      const sel = deps.getSelectedWorkspace();
      const excludeArchived = filters.status === 'not_archived';
      const explicitStatus = filters.status && filters.status !== 'not_archived' ? filters.status : undefined;
      const recentDays = Number(filters.recent);
      const res = await deps.callHost('evolution.listMemories', {
        workspaceHash: sel.hash || undefined,
        scope: filters.scope || undefined,
        status: explicitStatus,
        ...(excludeArchived ? { excludeArchived: true } : {}),
        memoryType: filters.type || undefined,
        health: filters.health || undefined,
        sourceType: filters.source || undefined,
        ...(recentDays > 0 ? { changedSinceMs: Date.now() - recentDays * DAY_MS } : {}),
        query: filters.query.trim() || undefined,
        limit: 500
      }) as { items?: EvolutionMemoryItem[]; memories?: EvolutionMemoryItem[] } | EvolutionMemoryItem[] | null;
      if (disposed || mySeq !== seq) return;
      items = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res!.items! : (Array.isArray(res?.memories) ? res!.memories! : []));
      const open = items.filter(m => expanded.has(m.id) && editingId !== m.id).map(m => m.id);
      if (linkedMemoryId && editingId !== linkedMemoryId && !open.includes(linkedMemoryId)) open.push(linkedMemoryId);
      if (open.length) await Promise.all(open.map(id => loadDetail(id, false)));
      if (disposed || mySeq !== seq) return;
      loadedOnce = true;
      loadError = '';
    } catch (err) {
      if (disposed || mySeq !== seq) return;
      loadError = errorMessage(err, '读取记忆台失败');
    } finally {
      clearTimer();
      if (!disposed && mySeq === seq) {
        loading = false;
        showLoading = false;
        render();
      }
    }
  }

  function render() {
    if (disposed) return;
    if (!topBox.parentNode) {
      panel.textContent = '';
      panel.append(topBox, toolbarBox, formBox, listBox);
      renderTop();
    }
    renderToolbar(visibleItems().length);
    renderAddForm();
    renderList();
  }

  return {
    showMemory: openDetailById,
    clearLink,
    load: async () => {
      if (disposed) return;
      render();
      await Promise.all([loadConsoleState(), loadMemories()]);
    },
    isLoadedOnce: () => loadedOnce,
    markStale: () => {
      loadedOnce = false;
    },
    updateEmptyHint: () => {
      if (disposed || loading || loadError || items.length > 0) return;
      const hint = listBox.querySelector('#evo-mem-empty-hint');
      if (hint && filters.status === 'not_archived' && !filters.scope && !filters.query.trim()) {
        renderList();
      }
    },
    render,
    dispose: () => {
      disposed = true;
      seq += 1;
      consoleSeq += 1;
      clearTimer();
    }
  };
}
