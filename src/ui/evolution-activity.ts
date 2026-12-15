/** 提炼、复审和改判共用一套回合记录。报告按回合读取，收件箱的批准结果独立展示。 */
import type { InsightsHostCaller } from './insights-types';
import { createButton, createEl, errorMessage, formatDateTime, renderStateBox } from './evolution-common';
import { renderDashboard } from './evolution-dashboard';

export type LaunchKind = 'global' | 'semantic' | 'review' | 'reconsider';
type View = 'reports' | 'dashboard';
export interface ActivityDeps {
  callHost: InsightsHostCaller;
  workspaceHash: () => string;
  workspaceName: (hash: string) => string;
  openMemory: (id: number) => void;
  openProposal: (id: number) => void;
  openReport: (id: number) => void;
  conversation?: (id: string) => void;
  settings?: () => void;
  reconsider: (id: number, topic: string) => void;
  busy: () => boolean;
}

interface Report {
  runId: number;
  kind: LaunchKind;
  workspaceHash: string;
  model: string;
  conversationId?: string;
  status: string;
  startedMs: number;
  finishedMs?: number;
  summary: {
    sourceKind: string; decisionId?: number; automatic: boolean; topicCount: number;
    accepted?: number; merged?: number; discarded?: number; proposalCount?: number; reason?: string;
  };
}
interface Decision {
  id: number;
  topicKey: string;
  verdict: string;
  reason: string;
  model: string;
  proposalIds: number[];
  proposals: Array<{ id: number; title: string; status: string }>;
  memoryId?: number;
  evidence: { workspaceHash: string; sessions: string[]; memoryIds: number[]; signalIds: number[]; eventIds: number[] };
  overturnedMs?: number;
  canReconsider: boolean;
  reconsiderRunId?: number;
  reconsiderStatus?: string;
  reconsiderReason?: string;
}

const RUN_PAGE = 10;
const TOPIC_PAGE = 20;
const kinds: Record<string, string> = { semantic: '项目语义提炼', global: '全局提炼', review: '记忆复审', reconsider: '定点改判' };
const verdicts: Record<string, string> = { accepted: '采纳', merged: '合并', discarded: '剔除', pending: '待判' };
const approvals: Record<string, string> = { pending: '待审批', approved: '已批准', rejected: '已驳回' };
const failures: Record<string, string> = {
  protocol_unavailable: '会话未加载提炼规则，已停止，未提交任何提案',
  dashboard_unavailable: '看板暂时无法读取', invalid_workspace: '工作区不可用', run_not_found: '未找到该回合',
  launch_failed: '未能启动会话', create_failed: '会话创建失败', attach_failed: '会话已创建，未能绑定报告',
  create_unconfirmed: '未能确认新会话编号，未绑定本轮。请先查看「天工演进」是否已有新会话。',
  host_busy: '宿主仍有活跃会话', idle_unknown: '无法确认宿主空闲', low_quota: '剩余配额不足',
  quota_unknown: '无法核实可用配额', auto_paused: '自动提炼条件已变化', disabled: '自动提炼已关闭',
  insufficient_evidence: '原始证据已变化或不足，无法定点重审', already_reconsidered: '已发起定点重审',
  exclusive_lock: '演进库正在维护', inbox_full: '收件箱已满', report_timeout: '等待报告超时',
  preparation_timeout: '准备时间过长，已停止等待'
};
const kindLabel = (k: string) => kinds[k] || k;
const reason = (key = '') => failures[key] || key || '暂无详情';
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;

export function mountEvolutionActivity(dashboard: HTMLElement, reports: HTMLElement, deps: ActivityDeps) {
  let sequence = 0;
  let runId = 0;
  let topicPage = 0;
  const cursors: number[] = [];

  const button = (title: string, action: () => void, attr = '', id = 0) => {
    const el = createButton(title);
    if (attr) el.setAttribute(attr, String(id));
    el.addEventListener('click', action);
    return el;
  };

  function conversationLink(id: string, title: string) {
    const link = button(title, () => deps.conversation?.(id));
    link.setAttribute('data-conversation-id', id);
    link.disabled = !deps.conversation || !/^[a-z0-9_-]{1,128}$/i.test(id);
    link.title = link.disabled ? '当前无法跳转会话' : id;
    return link;
  }

  function reportCard(r: Report, detail = false) {
    const card = createEl('article', 'card evo-item-card');
    card.setAttribute('data-evo-run', String(r.runId));
    const header = createEl('div', 'evo-item-head');
    const scope = r.workspaceHash ? deps.workspaceName(r.workspaceHash) : '跨项目';
    const title = `#${r.runId} ${kindLabel(r.kind)} · ${scope}`;
    const status = r.status === 'completed' ? '已完成' : r.status === 'running' ? '等待报告' : '未完成';
    header.append(createEl('h3', 'evo-item-title', title),
      createEl('span', 'status-pill ' + (r.status === 'completed' ? 'is-ok' : 'is-warn'), status));
    const s = r.summary;
    card.append(header, createEl('div', 'hint evo-tabular', [
      s.automatic ? '自动' : '手动', r.model, formatDateTime(r.startedMs) + (r.finishedMs ? ' — ' + formatDateTime(r.finishedMs) : ''),
      `${s.topicCount} 个主题`, s.decisionId ? `来自${kindLabel(s.sourceKind)}的判断 #${s.decisionId}` : ''
    ].filter(Boolean).join(' · ')));
    if (r.status === 'completed') {
      const stats = createEl('div', 'evo-activity-links evo-tabular');
      for (const [key, count] of [['采纳', s.accepted], ['合并', s.merged], ['剔除', s.discarded], ['关联提案', s.proposalCount]]) {
        stats.appendChild(createEl('span', 'inline-metric-chip', `${key} ${count ?? 0}`));
      }
      if (r.kind === 'reconsider') stats.appendChild(createEl('strong', '', s.discarded ? '维持原判' : '已改判'));
      card.appendChild(stats);
    } else {
      card.appendChild(createEl('p', r.status === 'running' ? 'hint' : 'evo-error-text', r.status === 'running'
        ? (r.conversationId ? '已启动强模型会话，待导入结论。稍后点击「刷新」查看结果。' : '正在等待会话绑定，尚无结论。')
        : `本轮未产生裁决。${reason(s.reason)}`));
    }
    const actions = createEl('div', 'evo-activity-links');
    if (!detail) actions.appendChild(button('查看回合', () => deps.openReport(r.runId), 'data-evo-report', r.runId));
    if (r.conversationId) actions.appendChild(conversationLink(r.conversationId, '打开提炼会话'));
    card.appendChild(actions);
    return card;
  }

  function decisionCard(d: Decision, r: Report) {
    const card = createEl('article', 'card evo-item-card');
    card.setAttribute('data-evo-decision', String(d.id));
    const header = createEl('div', 'evo-item-head');
    const tone = d.verdict === 'accepted' ? 'is-ok' : d.verdict === 'merged' ? 'is-info' : 'is-muted';
    header.append(createEl('h4', 'evo-item-title', `#${d.id} ${d.topicKey}`),
      createEl('span', 'status-pill ' + tone, verdicts[d.verdict] || d.verdict));
    const e = d.evidence;
    card.append(header, createEl('div', 'hint', `${d.model} · ${deps.workspaceName(e.workspaceHash)}`),
      createEl('p', 'evo-item-rationale', d.reason || '无附加理由'));

    const links = createEl('div', 'evo-activity-links');
    for (const id of d.proposalIds || []) {
      const p = d.proposals?.find(item => item.id === id);
      const status = p && approvals[p.status] || '状态未知';
      const link = button(`提案 #${id} · ${status}`, () => deps.openProposal(id), 'data-evo-proposal', id);
      if (p) link.title = p.title;
      links.appendChild(link);
    }
    const memories = new Set([d.memoryId, ...(e.memoryIds || [])].filter(positive));
    for (const id of memories) {
      links.appendChild(button(`记忆 #${id}`, () => deps.openMemory(id), 'data-evo-memory', id));
    }
    card.appendChild(links);
    const evidence = createEl('details', 'evo-evidence-details');
    const sessions = e.sessions || [];
    evidence.appendChild(createEl('summary', 'evo-evidence-summary',
      `证据 · ${e.signalIds.length} 条线索 · ${e.eventIds.length} 个事件 · ${sessions.length} 个会话`));
    if (e.signalIds.length) evidence.appendChild(createEl('p', 'hint', '线索 #' + e.signalIds.join('、#')));
    if (e.eventIds.length) evidence.appendChild(createEl('p', 'hint', '事件 #' + e.eventIds.join('、#')));
    if (!sessions.length) evidence.appendChild(createEl('p', 'hint', '没有可跳转的证据会话。'));
    const row = createEl('div', 'evo-activity-links');
    for (const id of sessions) row.appendChild(conversationLink(id, '会话 ' + id.slice(0, 8)));
    evidence.appendChild(row);
    card.appendChild(evidence);

    if (d.verdict === 'discarded' && r.kind !== 'reconsider') {
      const controls = createEl('div', 'evo-activity-links');
      const state = d.overturnedMs ? '已改判 · ' + formatDateTime(d.overturnedMs) :
        d.reconsiderStatus === 'completed' ? '重审后维持剔除' :
        d.reconsiderStatus === 'running' ? '重审进行中，原判未变' :
        d.canReconsider ? (d.reconsiderStatus === 'failed' ? '上次重审未完成，可重试' : '未改判') : reason(d.reconsiderReason);
      controls.appendChild(createEl('span', 'hint', state));
      if (positive(d.reconsiderRunId)) {
        const retry = d.reconsiderRunId;
        controls.appendChild(button(`重审报告 #${retry}`, () => deps.openReport(retry), 'data-evo-report', retry));
      }
      if (d.canReconsider && !d.overturnedMs) {
        const retry = button('申请改判', () => deps.reconsider(d.id, d.topicKey), 'data-evo-reconsider', d.id);
        retry.disabled = deps.busy();
        controls.append(retry, createEl('span', 'hint', '单独启动强模型定点重审，消耗模型配额。'));
      }
      card.appendChild(controls);
    }
    return card;
  }

  function reportPage(list: Report[], scope: string) {
    const view = createEl('div', 'evo-cards-list evo-activity');
    const nav = createEl('div', 'evo-activity-links');
    nav.appendChild(createEl('strong', '', `${scope} · 第 ${cursors.length + 1} 页`));
    if (cursors.length) nav.appendChild(button('上一页', () => { cursors.pop(); void load('reports'); }));
    if (list.length > RUN_PAGE) {
      nav.appendChild(button('下一页', () => { cursors.push(list[RUN_PAGE - 1].runId); void load('reports'); }));
    }
    view.append(nav, createEl('p', 'hint', '主会话用强模型编排、裁决与复审，flash 仅做机械取证。采纳和合并是模型判断，请在回合详情核对提案的实际审批状态。'));
    if (!list.length) view.appendChild(renderStateBox('当前范围暂无提炼报告。可手动发起提炼，或在演进看板查看自动调度。'));
    for (const report of list.slice(0, RUN_PAGE)) view.appendChild(reportCard(report));
    return view;
  }

  function detailPage(report: Report, decisions: Decision[]) {
    const view = createEl('div', 'evo-cards-list evo-activity');
    view.appendChild(reportCard(report, true));
    if (report.status !== 'completed') return view;
    if (!decisions.length) {
      view.appendChild(renderStateBox('本轮没有主题判断。'));
      return view;
    }
    const pages = Math.ceil(decisions.length / TOPIC_PAGE);
    topicPage = Math.min(topicPage, pages - 1);
    const nav = createEl('div', 'evo-activity-links');
    nav.appendChild(createEl('strong', '', `主题判断 · ${topicPage + 1} / ${pages}`));
    const move = (step: number) => {
      topicPage += step;
      reportBody.textContent = '';
      reportBody.appendChild(detailPage(report, decisions));
    };
    if (topicPage > 0) nav.appendChild(button('上一组主题', () => move(-1)));
    if (topicPage + 1 < pages) nav.appendChild(button('下一组主题', () => move(1)));
    view.appendChild(nav);
    for (const decision of decisions.slice(topicPage * TOPIC_PAGE, (topicPage + 1) * TOPIC_PAGE)) {
      view.appendChild(decisionCard(decision, report));
    }
    return view;
  }

  const returnBar = createEl('div', 'evo-toolbar');
  returnBar.appendChild(button('返回报告列表', () => { runId = 0; void load('reports'); }));
  const reportBody = createEl('div');
  // 详情页内部的主题翻页只重绘报告面板，保留其他子视图的未提交输入。
  async function load(view: View) {
    const seq = ++sequence;
    const hash = deps.workspaceHash();
    const scope = hash ? deps.workspaceName(hash) : '全部工作区';
    const target = view === 'reports' ? reportBody : dashboard;
    const detail = view === 'reports' && runId > 0;
    const label = view === 'dashboard' ? '演进看板' : detail ? '回合详情' : '提炼报告';
    if (view === 'reports') {
      reports.textContent = '';
      if (detail) reports.appendChild(returnBar);
      reports.appendChild(reportBody);
    }
    target.textContent = '';
    target.appendChild(renderStateBox(`正在读取${label}…`));
    const filter = hash ? { workspaceHash: hash } : {};
    try {
      const data = view === 'dashboard' ? await deps.callHost('evolution.getDashboard', filter) :
        detail ? await deps.callHost('evolution.getReport', { runId }) :
        await deps.callHost('evolution.listReports', {
          ...filter, limit: RUN_PAGE + 1, ...(cursors.length ? { beforeId: cursors[cursors.length - 1] } : {})
        });
      if (seq !== sequence) return;
      if (!data?.ok) throw new Error(data?.error || reason(data?.reason));
      if (detail && data.report?.runId !== runId) throw new Error('回合编号不一致');
      const page = view === 'dashboard' ? renderDashboard(data, deps, scope, kindLabel) :
        detail ? detailPage(data.report, data.decisions) : reportPage(data.reports, scope);
      target.textContent = '';
      target.appendChild(page);
    } catch (err) {
      if (seq !== sequence) return;
      target.textContent = '';
      target.appendChild(renderStateBox(`${label}读取失败，${errorMessage(err, '请重试')}`, {
        error: true, onRetry: () => { void load(view); }
      }));
    }
  }

  return {
    load,
    selectReport(id: number) { runId = id; topicPage = 0; },
    reset() { sequence++; cursors.length = 0; runId = topicPage = 0; },
    syncBusy() {
      for (const button of reports.querySelectorAll<HTMLButtonElement>('[data-evo-reconsider]')) {
        button.disabled = deps.busy();
      }
    }
  };
}
