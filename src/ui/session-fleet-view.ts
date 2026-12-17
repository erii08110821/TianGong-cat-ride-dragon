/**
 * 天工（TianGong）多 Agent 编队（Fleet）全景视图组件
 * - 零第三方运行时依赖，仅使用标准 DOM / SVG DOM API 与 textContent 构建全部界面
 * - 严格遵守静态安全与编码门禁：纯 DOM 构建、零 emoji、UTF-8 无 BOM
 * - 消费 `insights.fleet` 聚合数据并支持 Redux 实时推送原地刷新与角标同步
 */

import type {
  ContextBrowserStepSummary,
  FleetEdge,
  FleetMemberKind,
  FleetMemberNode,
  FleetMessageEvent,
  FleetSummaryMetrics,
  FleetSwimlaneSpan,
  FleetTaskItem,
  InsightsFleetResponse,
  InsightsHostCaller,
  LiveConversationSummary,
  PreviewDrawerRequest,
  SessionEventFlag,
  SessionTabBadgeState
} from './insights-types';
import { formatExactInt, formatTokens } from '../core/number-format.mjs';

export type FleetLiveUpdatePayload =
  | LiveConversationSummary
  | ReadonlyMap<string, LiveConversationSummary>
  | Record<string, LiveConversationSummary>
  | null;

export interface SessionFleetViewOptions {
  callHost: InsightsHostCaller;
  conversationId: string;
  onOpenPreview?: (req: PreviewDrawerRequest) => void;
  onNavigateConversation?: (conversationId: string) => void;
  onOpenContextTab?: (conversationId: string) => void;
  onBadgeUpdate?: (badge: Partial<SessionTabBadgeState>) => void;
}

export interface AgentInspectorOptions {
  member: FleetMemberNode;
  tasks?: FleetTaskItem[];
  messages?: FleetMessageEvent[];
  recentSteps?: ContextBrowserStepSummary[];
  recentEvents?: SessionEventFlag[];
  onJumpSession?: (conversationId: string) => void;
  onOpenContextTab?: (conversationId: string) => void;
}

export interface SessionFleetViewHandle {
  refresh: (opts?: { forceRefresh?: boolean }) => Promise<void>;
  setConversation: (conversationId: string) => void;
  notifyLiveUpdate?: (live: FleetLiveUpdatePayload) => void;
  rerender?: () => void;
  unmount: () => void;
}

type LaneSortOrder = 'asc' | 'desc';
type TaskStatusFilter = 'all' | 'in_progress' | 'pending' | 'done';
type MessageFilterKind = 'all' | FleetMessageEvent['kind'];

type SvgIconName =
  | 'refresh'
  | 'network'
  | 'swimlane'
  | 'tasks'
  | 'inspector'
  | 'alert'
  | 'search'
  | 'preview'
  | 'jump'
  | 'close'
  | 'plan'
  | 'info'
  | 'chevronDown'
  | 'context';

interface EffectiveModel {
  members: FleetMemberNode[];
  memberMap: Map<string, FleetMemberNode>;
  summary: FleetSummaryMetrics;
  swimlanes: FleetSwimlaneSpan[];
  edges: FleetEdge[];
  tasks: FleetTaskItem[];
  messages: FleetMessageEvent[];
  childrenById: Map<string, string[]>;
  parentById: Map<string, string>;
}

interface TaskScopeConflictInfo {
  paths: string[];
  matchedScopes: Set<string>;
  peerTaskIds: string[];
}

interface TaskFocusScope {
  task: FleetTaskItem;
  ownerMemberId: string;
  memberIds: Set<string>;
  messageIds: Set<string>;
}

interface MemberCardDomRef {
  cardEl: HTMLElement;
  statusBadgeEl: HTMLElement;
  stepsEl: HTMLElement;
}

interface LaneDomRef {
  rowEl: HTMLElement;
  barEl: HTMLElement;
  statusBadgeEl: HTMLElement;
}

interface SummaryDomRef {
  totalEl: HTMLElement;
  runningWrapEl: HTMLElement;
  runningPulseEl: HTMLElement;
  runningValEl: HTMLElement;
  idleKilledEl: HTMLElement;
}

interface EdgeDomRef {
  el: Element;
  fromId: string;
  toId: string;
  kind: 'spawn' | 'message';
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const SVG_ICON_SHAPES: Record<SvgIconName, Array<{ tag: string; attrs: Record<string, string> }>> = {
  refresh: [
    { tag: 'path', attrs: { d: 'M13.5 3.5v3.5h-3.5' } },
    { tag: 'path', attrs: { d: 'M2.5 12.5v-3.5h3.5' } },
    { tag: 'path', attrs: { d: 'M3.2 6a5.5 5.5 0 0 1 9.3-1.8l1 1.3' } },
    { tag: 'path', attrs: { d: 'M12.8 10a5.5 5.5 0 0 1-9.3 1.8l-1-1.3' } }
  ],
  network: [
    { tag: 'circle', attrs: { cx: '8', cy: '3.2', r: '1.8' } },
    { tag: 'circle', attrs: { cx: '3.4', cy: '12.2', r: '1.8' } },
    { tag: 'circle', attrs: { cx: '12.6', cy: '12.2', r: '1.8' } },
    { tag: 'path', attrs: { d: 'M7.1 4.9L4.3 10.5' } },
    { tag: 'path', attrs: { d: 'M8.9 4.9l2.8 5.6' } }
  ],
  swimlane: [
    { tag: 'line', attrs: { x1: '2.5', y1: '4.5', x2: '13.5', y2: '4.5' } },
    { tag: 'rect', attrs: { x: '4', y: '3.3', width: '5', height: '2.4', rx: '1' } },
    { tag: 'line', attrs: { x: '2.5', y1: '8.5', x2: '13.5', y2: '8.5' } },
    { tag: 'rect', attrs: { x: '7', y: '7.3', width: '5.5', height: '2.4', rx: '1' } },
    { tag: 'line', attrs: { x: '2.5', y1: '12.5', x2: '13.5', y2: '12.5' } },
    { tag: 'rect', attrs: { x: '3', y: '11.3', width: '4.2', height: '2.4', rx: '1' } }
  ],
  tasks: [
    { tag: 'rect', attrs: { x: '2.5', y: '2.5', width: '11', height: '11', rx: '1.8' } },
    { tag: 'polyline', attrs: { points: '5 8.2 7 10.2 11 6' } }
  ],
  inspector: [
    { tag: 'path', attrs: { d: 'M3 3.5h10a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.5L3.5 14v-2.3H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z' } },
    { tag: 'line', attrs: { x1: '5', y1: '6.5', x2: '11', y2: '6.5' } },
    { tag: 'line', attrs: { x1: '5', y1: '9', x2: '9', y2: '9' } }
  ],
  alert: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'line', attrs: { x1: '8', y1: '5', x2: '8', y2: '8.5' } },
    { tag: 'line', attrs: { x1: '8', y1: '11', x2: '8.01', y2: '11' } }
  ],
  search: [
    { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '10.5', x2: '14', y2: '14' } }
  ],
  preview: [
    { tag: 'rect', attrs: { x: '2', y: '3', width: '12', height: '10', rx: '1.5' } },
    { tag: 'line', attrs: { x1: '9.5', y1: '3', x2: '9.5', y2: '13' } }
  ],
  jump: [
    { tag: 'path', attrs: { d: 'M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5' } },
    { tag: 'polyline', attrs: { points: '9.5 2.5 13.5 2.5 13.5 6.5' } },
    { tag: 'line', attrs: { x1: '7.5', y1: '8.5', x2: '13.5', y2: '2.5' } }
  ],
  close: [
    { tag: 'line', attrs: { x1: '4', y1: '4', x2: '12', y2: '12' } },
    { tag: 'line', attrs: { x1: '12', y1: '4', x2: '4', y2: '12' } }
  ],
  plan: [
    { tag: 'path', attrs: { d: 'M4 2.5h5.5L13 6v7.5H4z' } },
    { tag: 'polyline', attrs: { points: '9.5 2.5 9.5 6 13 6' } },
    { tag: 'line', attrs: { x1: '6', y1: '8.5', x2: '11', y2: '8.5' } },
    { tag: 'line', attrs: { x1: '6', y1: '11', x2: '9.5', y2: '11' } }
  ],
  info: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'line', attrs: { x1: '8', y1: '7.2', x2: '8', y2: '11.2' } },
    { tag: 'line', attrs: { x1: '8', y1: '4.8', x2: '8.01', y2: '4.8' } }
  ],
  chevronDown: [
    { tag: 'polyline', attrs: { points: '4 6 8 10 12 6' } }
  ],
  context: [
    { tag: 'rect', attrs: { x: '2.5', y: '3', width: '11', height: '10', rx: '1.5' } },
    { tag: 'line', attrs: { x1: '5', y1: '6.5', x2: '11', y2: '6.5' } },
    { tag: 'line', attrs: { x1: '5', y1: '9.5', x2: '9.5', y2: '9.5' } }
  ]
};

const MESSAGE_KIND_DEFS: ReadonlyArray<{ key: MessageFilterKind; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'swarm_add', label: 'Swarm 派生' },
  { key: 'swarm_post', label: '公告板消息' },
  { key: 'invoke_subagent', label: '子代理委派' },
  { key: 'send_message', label: '定向消息' },
  { key: 'status', label: '状态变更' }
];

const TASK_STATUS_FILTER_DEFS: ReadonlyArray<{ key: TaskStatusFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'in_progress', label: '进行中' },
  { key: 'pending', label: '待处理' },
  { key: 'done', label: '已完成' }
];

function clearNode(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function createSvgEl(
  doc: Document,
  tag: string,
  attrs?: Record<string, string>
): Element {
  const el = typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
  }
  return el;
}

function makeIconWithClass(
  doc: Document,
  name: SvgIconName,
  size: number,
  wrapClass: string
): HTMLSpanElement {
  const wrap = makeEl(doc, 'span', wrapClass);
  wrap.setAttribute('aria-hidden', 'true');
  const svg = createSvgEl(doc, 'svg', {
    viewBox: '0 0 16 16',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.5',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round'
  });
  const shapes = SVG_ICON_SHAPES[name] || [];
  for (const shape of shapes) {
    svg.appendChild(createSvgEl(doc, shape.tag, shape.attrs));
  }
  wrap.appendChild(svg);
  return wrap;
}

function makeIconSpan(doc: Document, name: SvgIconName, size = 14): HTMLSpanElement {
  return makeIconWithClass(doc, name, size, 'tg-fleet-icon');
}

function makeCtxIconSpan(doc: Document, name: SvgIconName, size = 14): HTMLSpanElement {
  return makeIconWithClass(doc, name, size, 'tg-ctx-icon');
}

function toSafeNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function formatUsd(raw: unknown): string {
  const n = Math.max(0, toSafeNum(raw, 0));
  if (n === 0) return '$0.0000';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function formatPct(raw: number | null | undefined): string {
  if (raw === null || raw === undefined) return '--';
  const n = Number(raw);
  if (!Number.isFinite(n)) return '--';
  return `${n.toFixed(1)}%`;
}

function formatDuration(rawMs: unknown): string {
  if (rawMs === null || rawMs === undefined) return '--';
  const ms = Number(rawMs);
  if (!Number.isFinite(ms) || ms < 0) return '--';
  if (ms === 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  const min = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (min < 60) return `${min}m ${remSec}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${remMin}m`;
}

function formatTime(tsMs: number | null | undefined): string {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  try {
    const d = new Date(tsMs);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

function formatDateTime(tsMs: number | null | undefined): string {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  try {
    const d = new Date(tsMs);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

function roleInfo(kind: FleetMemberKind): { label: string; cls: string } {
  if (kind === 'root') return { label: '主协调者', cls: 'is-root' };
  if (kind === 'swarm_worker') return { label: 'Swarm Worker', cls: 'is-worker' };
  if (kind === 'monitor') return { label: '看门狗', cls: 'is-monitor' };
  if (kind === 'narrator') return { label: '叙事观察员', cls: 'is-narrator' };
  return { label: '子代理', cls: 'is-subagent' };
}

function memberStatusInfo(member: Pick<FleetMemberNode, 'isRunning' | 'killed'>): {
  key: 'running' | 'idle' | 'killed';
  label: string;
  badgeCls: string;
} {
  if (member.killed) return { key: 'killed', label: '已退役', badgeCls: 'is-killed' };
  if (member.isRunning) return { key: 'running', label: '运行中', badgeCls: 'is-running' };
  return { key: 'idle', label: '空闲', badgeCls: 'is-idle' };
}

function taskStatusInfo(rawStatus: string): {
  filterKey: Exclude<TaskStatusFilter, 'all'>;
  label: string;
  badgeCls: string;
} {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'running' || s === 'in_progress' || s === 'working' || s === 'active') {
    return { filterKey: 'in_progress', label: '进行中', badgeCls: 'is-running' };
  }
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') {
    return { filterKey: 'done', label: '已完成', badgeCls: 'is-done' };
  }
  if (s === 'killed' || s === 'cancelled' || s === 'canceled') {
    return { filterKey: 'done', label: '已退役', badgeCls: 'is-killed' };
  }
  if (s === 'idle') {
    return { filterKey: 'pending', label: '待继续', badgeCls: 'is-idle' };
  }
  if (s === 'blocked') {
    return { filterKey: 'pending', label: '阻塞中', badgeCls: 'is-warn' };
  }
  return { filterKey: 'pending', label: '待处理', badgeCls: 'is-pending' };
}

function messageKindInfo(kind: FleetMessageEvent['kind']): { label: string; cls: string } {
  if (kind === 'swarm_add') return { label: 'Swarm 派生', cls: 'is-worker' };
  if (kind === 'swarm_post') return { label: '公告板消息', cls: 'is-primary' };
  if (kind === 'invoke_subagent') return { label: '子代理委派', cls: 'is-subagent' };
  if (kind === 'send_message') return { label: '定向消息', cls: 'is-message' };
  return { label: '状态变更', cls: 'is-status' };
}

function memberDisplayName(member: Pick<FleetMemberNode, 'displayName' | 'agentName' | 'title' | 'conversationId'>): string {
  return member.displayName || member.agentName || member.title || member.conversationId;
}

function inferLiveMemberKind(live: LiveConversationSummary): FleetMemberKind {
  const name = String(live.agentName || live.title || '').trim().toLowerCase();
  if (name === 'monitor' || /monitor|watchdog|看门狗/.test(name)) return 'monitor';
  if (/^(?:swarm[-_])?narrator(?:[-_]?\d+)?$/i.test(name)) return 'narrator';
  if (name && !/^(research|explore|planner|plan|coder|reviewer|tester)$/.test(name)) {
    return 'swarm_worker';
  }
  return 'subagent';
}

function isSingleLiveSummary(val: unknown): val is LiveConversationSummary {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return typeof obj.conversationId === 'string' && obj.conversationId.trim().length > 0;
}

function normalizeLiveInputToMap(
  input: FleetLiveUpdatePayload,
  prevMap: Map<string, LiveConversationSummary>
): { nextMap: Map<string, LiveConversationSummary>; mode: 'single' | 'map' | 'clear' } {
  if (input === null || input === undefined) {
    return { nextMap: new Map(), mode: 'clear' };
  }
  if (isSingleLiveSummary(input)) {
    const next = new Map(prevMap);
    next.set(input.conversationId.trim(), input);
    return { nextMap: next, mode: 'single' };
  }
  const next = new Map<string, LiveConversationSummary>();
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      if (!v || typeof v !== 'object') continue;
      const cid = String(v.conversationId || k || '').trim();
      if (!cid) continue;
      next.set(cid, { ...v, conversationId: cid });
    }
    return { nextMap: next, mode: 'map' };
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as LiveConversationSummary;
      const cid = String(rec.conversationId || k || '').trim();
      if (!cid) continue;
      next.set(cid, { ...rec, conversationId: cid });
    }
    return { nextMap: next, mode: 'map' };
  }
  return { nextMap: prevMap, mode: 'single' };
}

function computeLiveOnlyFamilyStats(
  liveById: Map<string, LiveConversationSummary>,
  anchorId: string
): { familyCount: number; runningCount: number } {
  if (!anchorId || liveById.size === 0) {
    return { familyCount: 0, runningCount: 0 };
  }
  const childrenByParent = new Map<string, string[]>();
  for (const item of liveById.values()) {
    const pid = String(item.parentConversationId || '').trim();
    if (!pid) continue;
    let arr = childrenByParent.get(pid);
    if (!arr) {
      arr = [];
      childrenByParent.set(pid, arr);
    }
    arr.push(item.conversationId);
  }
  if (!liveById.has(anchorId) && !childrenByParent.has(anchorId)) {
    return { familyCount: 0, runningCount: 0 };
  }
  let rootId = anchorId;
  const seenUp = new Set<string>([rootId]);
  for (let hop = 0; hop < 8; hop++) {
    const cur = liveById.get(rootId);
    const pid = cur ? String(cur.parentConversationId || '').trim() : '';
    if (!pid || seenUp.has(pid)) break;
    seenUp.add(pid);
    rootId = pid;
  }
  const seenDown = new Set<string>([rootId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
  let runningCount = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const item = liveById.get(cur.id);
    if (item && item.isRunning && !item.killed) runningCount += 1;
    if (cur.depth >= 6) continue;
    for (const kid of childrenByParent.get(cur.id) || []) {
      if (!seenDown.has(kid)) {
        seenDown.add(kid);
        queue.push({ id: kid, depth: cur.depth + 1 });
      }
    }
  }
  return { familyCount: seenDown.size, runningCount };
}

function findMemberByOwnerOrId(
  owner: string,
  members: FleetMemberNode[]
): FleetMemberNode | null {
  const clean = String(owner || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const byId = members.find((m) => m.conversationId === clean);
  if (byId) return byId;
  if (lower === 'coordinator') {
    const root = members.find((m) => m.isRoot);
    if (root) return root;
  }
  const byAgent = members.find((m) => m.agentName && m.agentName.toLowerCase() === lower);
  if (byAgent) return byAgent;
  const byDisplay = members.find((m) => m.displayName && m.displayName.toLowerCase() === lower);
  return byDisplay || null;
}

function doesTaskMatchMember(
  task: FleetTaskItem,
  focusedMember: FleetMemberNode,
  allMembers: FleetMemberNode[]
): boolean {
  if (task.id === `subagent-${focusedMember.conversationId}`) return true;
  const ownerMatched = findMemberByOwnerOrId(task.owner, allMembers);
  if (ownerMatched) {
    return ownerMatched.conversationId === focusedMember.conversationId;
  }
  const ownerLower = String(task.owner || '').trim().toLowerCase();
  if (!ownerLower) return false;
  return (
    String(focusedMember.agentName || '').trim().toLowerCase() === ownerLower ||
    String(focusedMember.displayName || '').trim().toLowerCase() === ownerLower ||
    (focusedMember.isRoot && ownerLower === 'coordinator')
  );
}

function doesMessageMatchMember(
  msg: FleetMessageEvent,
  focusedMember: FleetMemberNode
): boolean {
  const cid = focusedMember.conversationId;
  if (msg.fromId === cid || msg.toId === cid) return true;
  const agentLower = String(focusedMember.agentName || '').trim().toLowerCase();
  const dispLower = String(focusedMember.displayName || '').trim().toLowerCase();
  const fromLower = String(msg.fromName || '').trim().toLowerCase();
  const toLower = String(msg.toName || '').trim().toLowerCase();
  if (agentLower && (fromLower === agentLower || toLower === agentLower)) return true;
  if (!msg.fromId && dispLower && fromLower === dispLower) return true;
  if (!msg.toId && dispLower && toLower === dispLower) return true;
  if (focusedMember.isRoot && (fromLower === 'coordinator' || toLower === 'coordinator')) {
    return true;
  }
  return false;
}

function collectPredecessorChain(
  taskId: string,
  taskById: Map<string, FleetTaskItem>
): string[] {
  const rootTask = taskById.get(taskId);
  if (!rootTask) return [];
  const visited = new Set<string>([taskId]);
  const ordered: string[] = [];
  const queue: string[] = [...(Array.isArray(rootTask.dependencies) ? rootTask.dependencies : [])];
  while (queue.length > 0) {
    const depId = String(queue.shift() || '').trim();
    if (!depId || visited.has(depId)) continue;
    visited.add(depId);
    ordered.push(depId);
    const depTask = taskById.get(depId);
    if (depTask && Array.isArray(depTask.dependencies)) {
      for (const nextDep of depTask.dependencies) {
        queue.push(nextDep);
      }
    }
  }
  return ordered;
}

function resolveTaskSourceKind(task: FleetTaskItem): 'swarm_plan' | 'delegation' {
  if (task.source === 'delegation') return 'delegation';
  if (task.source === 'swarm_plan') return 'swarm_plan';
  const id = String(task.id || '').trim();
  if (id.startsWith('subagent-') || id.startsWith('workflow-')) return 'delegation';
  return 'swarm_plan';
}

function taskSourceLabel(sourceKind: 'swarm_plan' | 'delegation'): string {
  return sourceKind === 'delegation' ? '子代理委派' : 'Swarm 计划';
}

const TERMINAL_TASK_STATUSES = new Set([
  'done',
  'completed',
  'complete',
  'finished',
  'killed',
  'cancelled',
  'canceled',
  'failed',
  'skipped',
  '已完成',
  '已取消',
  '已退役'
]);

function isTaskActiveForScopeCheck(rawStatus: string): boolean {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return true;
  return !TERMINAL_TASK_STATUSES.has(s);
}

interface ParsedWriteScope {
  raw: string;
  display: string;
  cmp: string;
  segs: string[];
  hasGlob: boolean;
  isWildcardAll: boolean;
  isDirCandidate: boolean;
}

function parseWriteScopeEntry(raw: string): ParsedWriteScope | null {
  const trimmed = String(raw || '').trim().replace(/^[`"']+|[`"']+$/g, '').trim();
  if (!trimmed) return null;
  const slashNorm = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const hadTrailingSlash = /\/$/.test(slashNorm);
  const norm = slashNorm
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/\.(?=\/|$)/g, '')
    .replace(/\/+$/, '');

  if (
    (!norm && (slashNorm === '/' || slashNorm === './' || /^(?:\.\/|\/)+$/.test(slashNorm))) ||
    norm === '*' ||
    norm === '**' ||
    norm === '**/*'
  ) {
    return {
      raw: trimmed,
      display: norm || '**',
      cmp: '**',
      segs: ['**'],
      hasGlob: true,
      isWildcardAll: true,
      isDirCandidate: true
    };
  }
  if (!norm) return null;

  const display = norm;
  const cmp = norm.toLowerCase();
  const segs = cmp.split('/');
  const hasGlob = segs.some((seg) => seg.includes('*') || seg.includes('?'));
  const isDirCandidate =
    hadTrailingSlash || (!hasGlob && !/\.[a-z0-9]{1,10}$/i.test(segs[segs.length - 1]));

  return {
    raw: trimmed,
    display,
    cmp,
    segs,
    hasGlob,
    isWildcardAll: false,
    isDirCandidate
  };
}

function doSingleSegmentOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a.includes('*') && !a.includes('?') && !b.includes('*') && !b.includes('?')) {
    return a === b;
  }
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const dp = new Uint8Array((m + 1) * stride);
  dp[0] = 1;
  for (let i = 1; i <= m; i++) {
    if (a[i - 1] === '*') dp[i * stride] = dp[(i - 1) * stride];
  }
  for (let j = 1; j <= n; j++) {
    if (b[j - 1] === '*') dp[j] = dp[j - 1];
  }
  for (let i = 1; i <= m; i++) {
    const ca = a[i - 1];
    const row = i * stride;
    const prevRow = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1];
      if (ca === '*' || cb === '*') {
        dp[row + j] = dp[prevRow + j] || dp[row + j - 1];
      } else if (ca === '?' || cb === '?' || ca === cb) {
        dp[row + j] = dp[prevRow + j - 1];
      }
    }
  }
  return dp[m * stride + n] === 1;
}

function doGlobSegmentsOverlap(segsA: string[], segsB: string[]): boolean {
  const m = segsA.length;
  const n = segsB.length;
  const stride = n + 1;
  const dp = new Uint8Array((m + 1) * stride);
  const segMemo = new Map<string, boolean>();
  const matchSeg = (sa: string, sb: string): boolean => {
    const key = `${sa}\0${sb}`;
    const cached = segMemo.get(key);
    if (cached !== undefined) return cached;
    const res = doSingleSegmentOverlap(sa, sb);
    segMemo.set(key, res);
    return res;
  };

  dp[0] = 1;
  for (let i = 1; i <= m; i++) {
    if (segsA[i - 1] === '**') dp[i * stride] = dp[(i - 1) * stride];
  }
  for (let j = 1; j <= n; j++) {
    if (segsB[j - 1] === '**') dp[j] = dp[j - 1];
  }
  for (let i = 1; i <= m; i++) {
    const sa = segsA[i - 1];
    const row = i * stride;
    const prevRow = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      const sb = segsB[j - 1];
      if (sa === '**' || sb === '**') {
        dp[row + j] = dp[prevRow + j] || dp[row + j - 1];
      } else if (dp[prevRow + j - 1] && matchSeg(sa, sb)) {
        dp[row + j] = 1;
      }
    }
  }
  return dp[m * stride + n] === 1;
}

function hasSegmentPrefix(segs: string[], prefix: string[]): boolean {
  return prefix.length <= segs.length && prefix.every((p, idx) => segs[idx] === p);
}

function computeWriteScopeOverlap(rawA: string, rawB: string): string | null {
  const a = parseWriteScopeEntry(rawA);
  const b = parseWriteScopeEntry(rawB);
  if (!a || !b) return null;

  if (a.isWildcardAll) return b.display;
  if (b.isWildcardAll) return a.display;
  if (a.cmp === b.cmp) return a.display;
  if (!a.hasGlob && hasSegmentPrefix(b.segs, a.segs)) return b.display;
  if (!b.hasGlob && hasSegmentPrefix(a.segs, b.segs)) return a.display;
  if (
    a.hasGlob &&
    !b.hasGlob &&
    (doGlobSegmentsOverlap(a.segs, b.segs) ||
      (b.isDirCandidate && doGlobSegmentsOverlap(a.segs, [...b.segs, '**'])))
  ) {
    return b.display;
  }
  if (
    b.hasGlob &&
    !a.hasGlob &&
    (doGlobSegmentsOverlap(b.segs, a.segs) ||
      (a.isDirCandidate && doGlobSegmentsOverlap(b.segs, [...a.segs, '**'])))
  ) {
    return a.display;
  }
  if (a.hasGlob && b.hasGlob && doGlobSegmentsOverlap(a.segs, b.segs)) {
    return a.segs.length >= b.segs.length ? a.display : b.display;
  }
  return null;
}

function detectWriteScopeConflicts(tasks: FleetTaskItem[]): Map<string, TaskScopeConflictInfo> {
  const activeWithScopes = tasks.filter(
    (t) =>
      t &&
      t.id &&
      isTaskActiveForScopeCheck(t.status) &&
      Array.isArray(t.writeScopes) &&
      t.writeScopes.length > 0
  );

  const accMap = new Map<
    string,
    { paths: Set<string>; matchedScopes: Set<string>; peerTaskIds: Set<string> }
  >();
  const ensureAcc = (taskId: string) => {
    let entry = accMap.get(taskId);
    if (!entry) {
      entry = { paths: new Set(), matchedScopes: new Set(), peerTaskIds: new Set() };
      accMap.set(taskId, entry);
    }
    return entry;
  };

  for (let i = 0; i < activeWithScopes.length; i++) {
    const taskA = activeWithScopes[i];
    const scopesA = (taskA.writeScopes || []).map((s) => String(s || '').trim()).filter(Boolean);
    for (let j = i + 1; j < activeWithScopes.length; j++) {
      const taskB = activeWithScopes[j];
      if (taskA.id === taskB.id) continue;
      const scopesB = (taskB.writeScopes || []).map((s) => String(s || '').trim()).filter(Boolean);

      for (const sA of scopesA) {
        for (const sB of scopesB) {
          const overlapPath = computeWriteScopeOverlap(sA, sB);
          if (!overlapPath) continue;
          const accA = ensureAcc(taskA.id);
          accA.paths.add(overlapPath);
          accA.matchedScopes.add(sA);
          accA.peerTaskIds.add(taskB.id);

          const accB = ensureAcc(taskB.id);
          accB.paths.add(overlapPath);
          accB.matchedScopes.add(sB);
          accB.peerTaskIds.add(taskA.id);
        }
      }
    }
  }

  const out = new Map<string, TaskScopeConflictInfo>();
  for (const [taskId, entry] of accMap.entries()) {
    out.set(taskId, {
      paths: [...entry.paths],
      matchedScopes: entry.matchedScopes,
      peerTaskIds: [...entry.peerTaskIds]
    });
  }
  return out;
}

function parseStepIndex(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function resolveMemberMatchForMessageEnd(
  rawId: string,
  rawName: string,
  members: FleetMemberNode[]
): FleetMemberNode | null {
  const cid = String(rawId || '').trim();
  if (cid) {
    const direct = members.find((m) => m.conversationId === cid);
    if (direct) return direct;
  }
  return findMemberByOwnerOrId(rawName, members);
}

function resolveTaskFocusScope(
  task: FleetTaskItem,
  model: EffectiveModel,
  rootConversationId = ''
): TaskFocusScope {
  const memberIds = new Set<string>();
  const messageIds = new Set<string>();

  let ownerMember = findMemberByOwnerOrId(task.owner, model.members);
  if (!ownerMember) {
    ownerMember = model.members.find((m) => task.id === `subagent-${m.conversationId}`) || null;
  }
  if (ownerMember) {
    memberIds.add(ownerMember.conversationId);
  }

  const taskIdClean = String(task.id || '').trim();
  const taskStep = parseStepIndex(task.stepIndex);

  for (const msg of model.messages) {
    let matched = false;
    if (ownerMember && doesMessageMatchMember(msg, ownerMember)) {
      matched = true;
    } else if (
      ownerMember &&
      taskStep !== null &&
      msg.stepIndex === taskStep &&
      ownerMember.parentConversationId &&
      msg.fromId === ownerMember.parentConversationId
    ) {
      const targetEnd = resolveMemberMatchForMessageEnd(msg.toId, msg.toName, model.members);
      if (
        (!msg.toId || msg.toId === ownerMember.conversationId) &&
        (!targetEnd || targetEnd.conversationId === ownerMember.conversationId)
      ) {
        matched = true;
      }
    } else if (
      !ownerMember &&
      taskStep !== null &&
      msg.stepIndex === taskStep &&
      (msg.kind === 'invoke_subagent' || (rootConversationId && msg.fromId === rootConversationId))
    ) {
      matched = true;
    } else if (!ownerMember && taskIdClean && msg.summary && msg.summary.includes(taskIdClean)) {
      matched = true;
    }
    if (!matched) continue;

    messageIds.add(msg.id);
    const fromMember = resolveMemberMatchForMessageEnd(msg.fromId, msg.fromName, model.members);
    const toMember = resolveMemberMatchForMessageEnd(msg.toId, msg.toName, model.members);
    if (fromMember) memberIds.add(fromMember.conversationId);
    if (toMember) memberIds.add(toMember.conversationId);
  }

  return {
    task,
    ownerMemberId: ownerMember ? ownerMember.conversationId : '',
    memberIds,
    messageIds
  };
}

function resolveMessageDirection(
  msg: FleetMessageEvent,
  member: FleetMemberNode
): { kind: 'out' | 'in' | 'both'; label: string; routeText: string; cls: string } {
  const cid = member.conversationId;
  const agentLower = String(member.agentName || '').trim().toLowerCase();
  const dispLower = String(member.displayName || '').trim().toLowerCase();
  const fromLower = String(msg.fromName || '').trim().toLowerCase();
  const toLower = String(msg.toName || '').trim().toLowerCase();

  const matchesEnd = (endId: string, endLower: string): boolean => {
    if (endId && endId === cid) return true;
    if (agentLower && endLower === agentLower) return true;
    if (!endId && dispLower && endLower === dispLower) return true;
    if (member.isRoot && endLower === 'coordinator') return true;
    return false;
  };

  const isFrom = matchesEnd(msg.fromId, fromLower);
  const isTo = matchesEnd(msg.toId, toLower);
  const fromLabel = msg.fromName || msg.fromId || '--';
  const toLabel = msg.toName || msg.toId || 'board';

  if (isFrom && !isTo) {
    return {
      kind: 'out',
      label: '发出',
      routeText: `-> ${toLabel}`,
      cls: 'tg-ctx-agent-dir-out'
    };
  }
  if (isTo && !isFrom) {
    return {
      kind: 'in',
      label: '收到',
      routeText: `<- ${fromLabel}`,
      cls: 'tg-ctx-agent-dir-in'
    };
  }
  return {
    kind: 'both',
    label: '流转',
    routeText: `${fromLabel} -> ${toLabel}`,
    cls: 'tg-ctx-agent-dir-both'
  };
}

function createAgentCollapsibleSection(
  doc: Document,
  key: string,
  title: string,
  badgeText: string,
  defaultOpen: boolean
): { section: HTMLElement; body: HTMLElement } {
  const section = makeEl(
    doc,
    'div',
    `tg-ctx-details tg-ctx-agent-section ${defaultOpen ? '' : 'tg-ctx-is-collapsed'}`.trim()
  );
  section.setAttribute('data-tg-agent-section', key);

  const toggleBtn = makeEl(doc, 'button', 'tg-ctx-details-toggle tg-ctx-agent-section-toggle') as HTMLButtonElement;
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-expanded', defaultOpen ? 'true' : 'false');

  const left = makeEl(doc, 'span', 'tg-ctx-agent-section-head-left');
  const chevron = makeCtxIconSpan(doc, 'chevronDown', 13);
  chevron.classList.add('tg-ctx-agent-chevron');
  left.appendChild(chevron);
  left.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-section-title', title));
  toggleBtn.appendChild(left);

  if (badgeText) {
    toggleBtn.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-agent-section-badge', badgeText));
  }

  const body = makeEl(doc, 'div', 'tg-ctx-details-body tg-ctx-agent-section-body');
  body.hidden = !defaultOpen;

  toggleBtn.addEventListener('click', () => {
    const nextExpanded = body.hidden;
    body.hidden = !nextExpanded;
    toggleBtn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
    section.classList.toggle('tg-ctx-is-collapsed', !nextExpanded);
  });

  section.appendChild(toggleBtn);
  section.appendChild(body);
  return { section, body };
}

function inspectorRoleCls(kind: FleetMemberKind): string {
  if (kind === 'root') return 'tg-ctx-agent-role-root';
  if (kind === 'swarm_worker') return 'tg-ctx-agent-role-worker';
  if (kind === 'monitor') return 'tg-ctx-agent-role-monitor';
  if (kind === 'narrator') return 'tg-ctx-agent-role-narrator';
  return 'tg-ctx-agent-role-subagent';
}

function inspectorStatusCls(key: 'running' | 'idle' | 'killed'): string {
  if (key === 'running') return 'tg-ctx-agent-status-running';
  if (key === 'killed') return 'tg-ctx-agent-status-killed';
  return 'tg-ctx-agent-status-idle';
}

function inspectorMsgKindCls(kind: FleetMessageEvent['kind']): string {
  if (kind === 'swarm_add') return 'tg-ctx-badge-primary';
  if (kind === 'swarm_post') return 'tg-ctx-badge-ok';
  if (kind === 'invoke_subagent') return 'tg-ctx-badge-violet';
  if (kind === 'send_message') return 'tg-ctx-badge-cyan';
  return 'tg-ctx-badge-warn';
}

/**
 * 渲染完整可复用的单成员检视面板（纯 DOM 构建，供编队内嵌展开与右侧停靠抽屉共用）
 */
export function renderAgentInspector(doc: Document, opts: AgentInspectorOptions): HTMLElement {
  const member = opts.member;
  const tasks = Array.isArray(opts.tasks) ? opts.tasks : [];
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const recentSteps = Array.isArray(opts.recentSteps) ? opts.recentSteps : [];
  const recentEvents = Array.isArray(opts.recentEvents) ? opts.recentEvents : [];

  const displayName = memberDisplayName(member);
  const role = roleInfo(member.kind);
  const st = memberStatusInfo(member);
  const unpricedCalls = Math.max(0, Math.round(toSafeNum(member.unpricedCalls, 0)));
  const isTruncated = Boolean(member.dataTruncated);

  const root = makeEl(doc, 'div', 'tg-ctx-agent-inspector');
  root.setAttribute('data-member-id', member.conversationId);

  // 1. 头部：身份信息、徽标与跨视图跳转按钮
  const head = makeEl(doc, 'div', 'tg-ctx-agent-head');
  const identity = makeEl(doc, 'div', 'tg-ctx-agent-identity');

  const titleRow = makeEl(doc, 'div', 'tg-ctx-agent-title-row');
  titleRow.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-name', displayName));
  if (member.isSelf) {
    titleRow.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-badge-primary', '当前会话'));
  }
  titleRow.appendChild(makeEl(doc, 'span', `tg-ctx-badge ${inspectorRoleCls(member.kind)}`, role.label));

  const statusBadge = makeEl(doc, 'span', `tg-ctx-badge ${inspectorStatusCls(st.key)}`);
  if (st.key === 'running') {
    statusBadge.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-pulse'));
  }
  statusBadge.appendChild(makeEl(doc, 'span', '', st.label));
  titleRow.appendChild(statusBadge);
  identity.appendChild(titleRow);

  const metaRow = makeEl(doc, 'div', 'tg-ctx-agent-meta-row');
  metaRow.appendChild(
    makeEl(doc, 'span', 'tg-ctx-agent-model tg-ctx-mono', member.modelLabel || member.model || '未知模型')
  );
  metaRow.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-cid tg-ctx-mono', member.conversationId));
  if (unpricedCalls > 0) {
    const unpricedBadge = makeEl(
      doc,
      'span',
      'tg-ctx-badge tg-ctx-badge-warn tg-ctx-agent-flag',
      `未定价 · ${unpricedCalls} 次`
    );
    unpricedBadge.setAttribute('data-tg-agent-badge', 'unpriced');
    unpricedBadge.title = `存在 ${unpricedCalls} 次调用使用未定价模型，成本仅统计已定价部分`;
    metaRow.appendChild(unpricedBadge);
  }
  if (isTruncated) {
    const truncBadge = makeEl(
      doc,
      'span',
      'tg-ctx-badge tg-ctx-badge-warn tg-ctx-agent-flag',
      '数据已裁剪'
    );
    truncBadge.setAttribute('data-tg-agent-badge', 'truncated');
    truncBadge.title = '受安全预算或单行大小上限限制，部分预览或早期消息已裁剪';
    metaRow.appendChild(truncBadge);
  }
  identity.appendChild(metaRow);

  const actions = makeEl(doc, 'div', 'tg-ctx-agent-actions');
  const contextBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm') as HTMLButtonElement;
  contextBtn.type = 'button';
  contextBtn.setAttribute('data-tg-ctx-agent-action', 'open-context');
  const hasContextCallback = typeof opts.onOpenContextTab === 'function';
  contextBtn.disabled = !hasContextCallback;
  if (!hasContextCallback) {
    contextBtn.title = '当前入口未提供上下文页签切换回调';
  }
  contextBtn.appendChild(makeCtxIconSpan(doc, 'context', 12));
  contextBtn.appendChild(makeEl(doc, 'span', '', '查看上下文'));
  contextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    opts.onOpenContextTab?.(member.conversationId);
  });

  const jumpBtn = makeEl(
    doc,
    'button',
    'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary'
  ) as HTMLButtonElement;
  jumpBtn.type = 'button';
  jumpBtn.setAttribute('data-tg-ctx-agent-action', 'jump-session');
  const hasJumpCallback = typeof opts.onJumpSession === 'function';
  jumpBtn.disabled = Boolean(member.isSelf) || !hasJumpCallback;
  if (member.isSelf) {
    jumpBtn.title = '当前已在目标会话中';
  } else if (!hasJumpCallback) {
    jumpBtn.title = '当前入口未提供会话跳转回调';
  }
  jumpBtn.appendChild(makeCtxIconSpan(doc, 'jump', 12));
  jumpBtn.appendChild(makeEl(doc, 'span', '', '跳转会话'));
  jumpBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (member.isSelf) return;
    opts.onJumpSession?.(member.conversationId);
  });

  actions.appendChild(contextBtn);
  actions.appendChild(jumpBtn);
  head.appendChild(identity);
  head.appendChild(actions);
  root.appendChild(head);

  // 2. 关键指标网格
  const metricsGrid = makeEl(doc, 'div', 'tg-ctx-agent-metrics');

  const rawFillPct = member.contextFillPct !== null && member.contextFillPct !== undefined
    ? Number(member.contextFillPct)
    : NaN;
  const fillPct = Number.isFinite(rawFillPct)
    ? Math.min(100, Math.max(0, rawFillPct))
    : null;
  const ctxCell = makeEl(doc, 'div', 'tg-ctx-agent-metric tg-ctx-agent-metric-wide');
  const ctxHead = makeEl(doc, 'div', 'tg-ctx-agent-metric-head');
  ctxHead.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-metric-label', '上下文水位'));
  const ctxMax = Math.max(0, toSafeNum(member.contextMaxTokens, 0));
  const ctxText = fillPct !== null
    ? `${fillPct.toFixed(1)}%` + (ctxMax > 0
      ? ` (${formatTokens(member.ctxTokens)}/${formatTokens(ctxMax)})`
      : '')
    : '--';
  ctxHead.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-metric-val tg-ctx-mono', ctxText));
  const ctxTrack = makeEl(doc, 'div', 'tg-ctx-agent-ctx-track');
  const ctxFillCls = fillPct !== null && fillPct >= 88
    ? 'tg-ctx-is-danger'
    : (fillPct !== null && fillPct >= 72 ? 'tg-ctx-is-warn' : '');
  const ctxFill = makeEl(doc, 'div', `tg-ctx-agent-ctx-fill ${ctxFillCls}`.trim());
  ctxFill.style.width = fillPct !== null ? `${fillPct.toFixed(1)}%` : '0%';
  ctxTrack.appendChild(ctxFill);
  ctxCell.appendChild(ctxHead);
  ctxCell.appendChild(ctxTrack);
  metricsGrid.appendChild(ctxCell);

  const stepsCount = Math.max(0, Math.round(toSafeNum(member.stepsCount, 0)));
  const turnsCount = Math.max(0, Math.round(toSafeNum(member.turnsCount, 0)));
  const unexpectedDrops = Math.max(0, Math.round(toSafeNum(member.unexpectedDrops, 0)));

  const metricPairs: Array<{ label: string; value: string; sub?: string; toneCls?: string }> = [
    { label: '缓存命中率', value: formatPct(member.cacheHitRatePct) },
    {
      label: '估算成本',
      value: formatUsd(member.estimatedCostUsd),
      sub: unpricedCalls > 0 ? `含 ${unpricedCalls} 次未定价调用` : undefined
    },
    { label: '步数 / 轮次', value: `${stepsCount} / ${turnsCount}` },
    { label: '活跃时长', value: formatDuration(member.activeDurationMs) },
    {
      label: '异常掉缓存',
      value: `${unexpectedDrops} 次`,
      toneCls: unexpectedDrops > 0 ? 'tg-ctx-is-warn' : ''
    }
  ];

  for (const item of metricPairs) {
    const cell = makeEl(doc, 'div', `tg-ctx-agent-metric ${item.toneCls || ''}`.trim());
    cell.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-metric-label', item.label));
    cell.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-metric-val tg-ctx-num', item.value));
    if (item.sub) {
      cell.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-metric-sub', item.sub));
    }
    metricsGrid.appendChild(cell);
  }
  root.appendChild(metricsGrid);

  // 3. 可折叠区块
  const sectionsWrap = makeEl(doc, 'div', 'tg-ctx-agent-sections');

  // 3.1 初始任务提示
  const promptText = String(member.initialPromptPreview || '').trim();
  const promptSec = createAgentCollapsibleSection(
    doc,
    'initial-prompt',
    '初始任务提示',
    promptText ? `${promptText.length} 字` : (isTruncated ? '已裁剪' : '暂无'),
    Boolean(promptText)
  );
  if (promptText) {
    promptSec.body.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-preview-text', promptText));
  } else {
    promptSec.body.appendChild(
      makeEl(
        doc,
        'div',
        'tg-ctx-agent-empty',
        isTruncated ? '受安全预算限制，初始任务提示已裁剪，可跳转目标会话查看完整记录。' : '暂无初始任务提示记录。'
      )
    );
  }
  sectionsWrap.appendChild(promptSec.section);

  // 3.2 最新回复摘要
  const replyText = String(member.lastReplyPreview || '').trim();
  const replySec = createAgentCollapsibleSection(
    doc,
    'last-reply',
    '最新回复摘要',
    replyText ? `${replyText.length} 字` : (isTruncated ? '已裁剪' : '暂无'),
    Boolean(replyText)
  );
  if (replyText) {
    replySec.body.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-preview-text', replyText));
  } else {
    replySec.body.appendChild(
      makeEl(
        doc,
        'div',
        'tg-ctx-agent-empty',
        isTruncated ? '受安全预算限制，最新回复摘要已裁剪，可跳转目标会话查看完整记录。' : '暂无最新回复摘要记录。'
      )
    );
  }
  sectionsWrap.appendChild(replySec.section);

  // 3.3 归属任务（含 writeScopes 与状态）
  const tasksSec = createAgentCollapsibleSection(
    doc,
    'tasks',
    '归属任务',
    `${tasks.length} 项`,
    tasks.length > 0
  );
  if (tasks.length === 0) {
    tasksSec.body.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-empty', '当前成员暂无关联任务记录。'));
  } else {
    const taskList = makeEl(doc, 'div', 'tg-ctx-agent-task-list');
    for (const task of tasks) {
      const tst = taskStatusInfo(task.status);
      const srcKind = resolveTaskSourceKind(task);
      const tRow = makeEl(doc, 'div', 'tg-ctx-agent-task-item');
      tRow.setAttribute('data-tg-agent-task-id', task.id);

      const tHead = makeEl(doc, 'div', 'tg-ctx-agent-task-head');
      const tTitleWrap = makeEl(doc, 'div', 'tg-ctx-agent-task-title-wrap');
      tTitleWrap.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-task-title', task.title || task.id));
      tTitleWrap.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', task.id));
      tTitleWrap.appendChild(
        makeEl(
          doc,
          'span',
          `tg-ctx-badge ${srcKind === 'delegation' ? 'tg-ctx-task-source-delegation' : 'tg-ctx-task-source-swarm'}`,
          taskSourceLabel(srcKind)
        )
      );
      const taskStep = parseStepIndex(task.stepIndex);
      if (taskStep !== null) {
        tTitleWrap.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `#${taskStep}`));
      }
      tHead.appendChild(tTitleWrap);

      const tStatusCls = tst.filterKey === 'done'
        ? 'tg-ctx-badge-ok'
        : (tst.filterKey === 'in_progress' ? 'tg-ctx-badge-primary' : 'tg-ctx-badge-muted');
      tHead.appendChild(makeEl(doc, 'span', `tg-ctx-badge ${tStatusCls}`, tst.label));
      tRow.appendChild(tHead);

      const scopes = Array.isArray(task.writeScopes)
        ? task.writeScopes.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (scopes.length > 0) {
        const scopeWrap = makeEl(doc, 'div', 'tg-ctx-task-scopes');
        scopeWrap.appendChild(makeEl(doc, 'span', 'tg-ctx-task-scopes-label', '写入范围：'));
        for (const sc of scopes) {
          scopeWrap.appendChild(makeEl(doc, 'span', 'tg-ctx-scope-pill tg-ctx-mono', sc));
        }
        tRow.appendChild(scopeWrap);
      }

      if (task.detail) {
        tRow.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-task-detail', task.detail));
      }
      taskList.appendChild(tRow);
    }
    tasksSec.body.appendChild(taskList);
  }
  sectionsWrap.appendChild(tasksSec.section);

  // 3.4 最近跨 Agent 通信（最新 8 条）
  const sortedMsgs = [...messages].sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));
  const latestMsgs = sortedMsgs.slice(0, 8);
  const msgBadge = sortedMsgs.length > 8
    ? `最新 ${latestMsgs.length} / 共 ${sortedMsgs.length} 条`
    : `${latestMsgs.length} 条`;
  const msgsSec = createAgentCollapsibleSection(
    doc,
    'messages',
    '最近跨 Agent 通信',
    msgBadge,
    latestMsgs.length > 0
  );
  if (latestMsgs.length === 0) {
    msgsSec.body.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-empty', '暂无与该成员相关的跨 Agent 通信记录。'));
  } else {
    const msgList = makeEl(doc, 'div', 'tg-ctx-agent-msg-list');
    for (const msg of latestMsgs) {
      const dir = resolveMessageDirection(msg, member);
      const kindInfo = messageKindInfo(msg.kind);
      const mItem = makeEl(doc, 'div', 'tg-ctx-agent-msg-item');
      mItem.setAttribute('data-tg-agent-msg-id', msg.id);
      mItem.setAttribute('data-tg-agent-msg-dir', dir.kind);

      const mHead = makeEl(doc, 'div', 'tg-ctx-agent-msg-head');
      const mLeft = makeEl(doc, 'div', 'tg-ctx-agent-msg-meta');
      mLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-mono tg-ctx-agent-msg-time', formatTime(msg.tsMs)));
      mLeft.appendChild(makeEl(doc, 'span', `tg-ctx-badge ${dir.cls}`, dir.label));
      mLeft.appendChild(makeEl(doc, 'span', `tg-ctx-badge ${inspectorMsgKindCls(msg.kind)}`, kindInfo.label));
      mLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-agent-msg-route', dir.routeText));
      mHead.appendChild(mLeft);

      if (msg.stepIndex !== null && msg.stepIndex !== undefined) {
        mHead.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `#${msg.stepIndex}`));
      }
      mItem.appendChild(mHead);
      mItem.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-msg-summary', msg.summary || '--'));
      msgList.appendChild(mItem);
    }
    msgsSec.body.appendChild(msgList);
  }
  sectionsWrap.appendChild(msgsSec.section);

  // 3.5 可选：最近步骤与事件（供停靠侧栏抽屉传入单会话明细时复用）
  if (recentSteps.length > 0 || recentEvents.length > 0) {
    const totalCount = recentSteps.length + recentEvents.length;
    const seSec = createAgentCollapsibleSection(
      doc,
      'steps-events',
      '最近步骤与事件',
      `${totalCount} 条`,
      true
    );

    if (recentEvents.length > 0) {
      const evtGroup = makeEl(doc, 'div', 'tg-ctx-agent-subblock');
      evtGroup.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-subblock-title', `上下文事件 (${recentEvents.length})`));
      const evtList = makeEl(doc, 'div', 'tg-ctx-agent-msg-list');
      const shownEvents = recentEvents.slice(-8).reverse();
      for (const evt of shownEvents) {
        const sevCls = evt.severity === 'danger'
          ? 'tg-ctx-badge-danger'
          : (evt.severity === 'warn' ? 'tg-ctx-badge-warn' : 'tg-ctx-badge-muted');
        const eRow = makeEl(doc, 'div', 'tg-ctx-agent-event-row');
        const eHead = makeEl(doc, 'div', 'tg-ctx-agent-msg-head');
        const eLeft = makeEl(doc, 'div', 'tg-ctx-agent-msg-meta');
        eLeft.appendChild(makeEl(doc, 'span', `tg-ctx-badge ${sevCls}`, evt.label || evt.type));
        if (evt.tsMs > 0) {
          eLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-mono tg-ctx-agent-msg-time', formatTime(evt.tsMs)));
        }
        eHead.appendChild(eLeft);
        if (evt.stepIndex !== null && evt.stepIndex !== undefined) {
          eHead.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `#${evt.stepIndex}`));
        }
        eRow.appendChild(eHead);
        eRow.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-msg-summary', evt.summary || '--'));
        evtList.appendChild(eRow);
      }
      evtGroup.appendChild(evtList);
      seSec.body.appendChild(evtGroup);
    }

    if (recentSteps.length > 0) {
      const stepGroup = makeEl(doc, 'div', 'tg-ctx-agent-subblock');
      stepGroup.appendChild(makeEl(doc, 'div', 'tg-ctx-agent-subblock-title', `最近步骤 (${recentSteps.length})`));
      const stepList = makeEl(doc, 'div', 'tg-ctx-agent-msg-list');
      const shownSteps = recentSteps.slice(-10).reverse();
      for (const step of shownSteps) {
        const sRow = makeEl(doc, 'div', 'tg-ctx-agent-step-row');
        const sHead = makeEl(doc, 'div', 'tg-ctx-agent-msg-head');
        const sLeft = makeEl(doc, 'div', 'tg-ctx-agent-msg-meta');
        sLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `#${step.stepIndex}`));
        sLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-badge-muted', step.role || step.category));
        if (step.hasError) {
          sLeft.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-badge-danger', '错误'));
        }
        sHead.appendChild(sLeft);
        if (step.estimatedTokens > 0) {
          sHead.appendChild(
            makeEl(doc, 'span', 'tg-ctx-mono tg-ctx-agent-msg-time', `${formatTokens(step.estimatedTokens)} tok`)
          );
        }
        sRow.appendChild(sHead);
        sRow.appendChild(
          makeEl(doc, 'div', 'tg-ctx-agent-msg-summary', step.title || step.preview || step.stepType || '--')
        );
        stepList.appendChild(sRow);
      }
      stepGroup.appendChild(stepList);
      seSec.body.appendChild(stepGroup);
    }

    sectionsWrap.appendChild(seSec.section);
  }

  root.appendChild(sectionsWrap);
  return root;
}

export function mountSessionFleetView(
  container: HTMLElement,
  options: SessionFleetViewOptions
): SessionFleetViewHandle {
  const doc = container.ownerDocument || document;
  let currentConvId = String(options.conversationId || '').trim();
  let unmounted = false;
  let loading = false;
  let refreshing = false;
  let errorText = '';
  let warnText = '';
  let data: InsightsFleetResponse | null = null;
  let requestSeq = 0;

  // 实时推送与交互状态
  let liveById = new Map<string, LiveConversationSummary>();
  let focusedMemberId = '';
  let inlineInspectorCollapsed = false;
  let lastInlineInspectorMemberId = '';
  const inlineSectionStates = new Map<string, boolean>();
  let focusedTaskId = '';
  let hoveredMemberId = '';
  let laneSortOrder: LaneSortOrder = 'asc';
  let laneSearchQuery = '';
  let hideQuietLanes = false;
  let taskGroupFilter = 'all';
  let taskStatusFilter: TaskStatusFilter = 'all';
  let selectedTaskId = '';
  let msgTypeFilter: MessageFilterKind = 'all';
  let msgSearchQuery = '';
  let selectedMessageId = '';

  // 持久 DOM 引用与原地更新缓存
  const cardRefs = new Map<string, MemberCardDomRef>();
  const laneRefs = new Map<string, LaneDomRef>();
  const edgeRefs: EdgeDomRef[] = [];
  let summaryRefs: SummaryDomRef | null = null;
  let activeTreeEl: HTMLElement | null = null;
  let activeEdgeSvg: Element | null = null;
  let inlineInspectorSlot: HTMLElement | null = null;
  let activeMemberMap = new Map<string, FleetMemberNode>();
  let activeChildrenById = new Map<string, string[]>();
  let activeParentById = new Map<string, string>();
  let activeEdges: FleetEdge[] = [];
  let activeTiers: Array<{ depth: number; members: FleetMemberNode[] }> = [];
  let activeTaskScope: TaskFocusScope | null = null;
  let pendingRafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let winResizeBound = false;

  // 泳道 / 任务 / 检查器持久容器（避免搜索输入失去焦点）
  let swimlaneBodyEl: HTMLElement | null = null;
  let laneAscBtn: HTMLButtonElement | null = null;
  let laneDescBtn: HTMLButtonElement | null = null;
  let laneSearchInput: HTMLInputElement | null = null;
  let laneQuietBtn: HTMLButtonElement | null = null;

  let tasksToolbarEl: HTMLElement | null = null;
  let tasksBodyEl: HTMLElement | null = null;

  let inspectorPillsEl: HTMLElement | null = null;
  let msgSearchInput: HTMLInputElement | null = null;
  let inspectorBodyEl: HTMLElement | null = null;

  const root = makeEl(doc, 'div', 'tg-fleet-shell');
  const headerSlot = makeEl(doc, 'div', 'tg-fleet-slot-header');
  const warnSlot = makeEl(doc, 'div', 'tg-fleet-slot-warn');
  const stateSlot = makeEl(doc, 'div', 'tg-fleet-slot-state');
  const blueprintSlot = makeEl(doc, 'div', 'tg-fleet-slot-blueprint');
  const cockpitMain = makeEl(doc, 'div', 'tg-fleet-cockpit-main');
  const cockpitRight = makeEl(doc, 'div', 'tg-fleet-cockpit-right');
  const networkSlot = makeEl(doc, 'div', 'tg-fleet-slot-network');
  const singleNoticeSlot = makeEl(doc, 'div', 'tg-fleet-slot-single');
  const swimlaneSlot = makeEl(doc, 'div', 'tg-fleet-slot-swimlanes');
  const tasksSlot = makeEl(doc, 'div', 'tg-fleet-slot-tasks');
  const inspectorSlot = makeEl(doc, 'div', 'tg-fleet-slot-inspector');

  cockpitMain.appendChild(networkSlot);
  cockpitRight.appendChild(swimlaneSlot);
  cockpitRight.appendChild(tasksSlot);
  cockpitMain.appendChild(cockpitRight);

  root.appendChild(headerSlot);
  root.appendChild(warnSlot);
  root.appendChild(stateSlot);
  root.appendChild(blueprintSlot);
  root.appendChild(cockpitMain);
  root.appendChild(singleNoticeSlot);
  root.appendChild(inspectorSlot);
  container.appendChild(root);

  function computeEffectiveModel(): EffectiveModel | null {
    if (!data || !data.found) return null;

    const baseMembers = Array.isArray(data.members) ? data.members : [];
    const baseCount = baseMembers.length;
    const baseRunningCount = baseMembers.filter((m) => !m.killed && m.isRunning).length;
    const baseIdleCount = baseMembers.filter((m) => !m.killed && !m.isRunning).length;
    const baseKilledCount = baseMembers.filter((m) => m.killed).length;

    const members: FleetMemberNode[] = baseMembers.map((raw) => {
      const lv = liveById.get(raw.conversationId);
      if (!lv) return { ...raw };
      const killed = typeof lv.killed === 'boolean' ? lv.killed : Boolean(raw.killed);
      const isRunning = killed
        ? false
        : (typeof lv.isRunning === 'boolean' ? lv.isRunning : Boolean(raw.isRunning));
      const stepsCount =
        typeof lv.stepCount === 'number' && Number.isFinite(lv.stepCount)
          ? Math.max(0, lv.stepCount)
          : raw.stepsCount;
      const lastActiveMs =
        typeof lv.lastModifiedMs === 'number' && lv.lastModifiedMs > 0
          ? Math.max(raw.lastActiveMs || 0, lv.lastModifiedMs)
          : raw.lastActiveMs;
      const agentName = lv.agentName || raw.agentName;
      const displayName = raw.displayName || lv.agentName || lv.title || raw.conversationId;
      return {
        ...raw,
        agentName,
        displayName,
        status: lv.status || raw.status,
        isRunning,
        killed,
        stepsCount,
        lastActiveMs
      };
    });

    const memberMap = new Map<string, FleetMemberNode>(
      members.map((m) => [m.conversationId, m])
    );

    // 纳入 liveById 中尚不在 RPC 成员列表内的新派生家族成员
    if (liveById.size > 0) {
      let changed = true;
      let passes = 0;
      while (changed && passes < 6) {
        changed = false;
        passes += 1;
        for (const lv of liveById.values()) {
          const cid = String(lv.conversationId || '').trim();
          const pid = String(lv.parentConversationId || '').trim();
          if (!cid || memberMap.has(cid) || !pid || !memberMap.has(pid)) continue;
          const parent = memberMap.get(pid)!;
          const killed = Boolean(lv.killed);
          const isRunning = killed ? false : Boolean(lv.isRunning);
          const synth: FleetMemberNode = {
            conversationId: cid,
            parentConversationId: pid,
            agentName: lv.agentName || '',
            displayName: lv.agentName || lv.title || cid.slice(0, 8),
            title: lv.title || '',
            kind: inferLiveMemberKind(lv),
            depth: Math.max(1, (parent.depth || 0) + 1),
            isSelf: cid === currentConvId,
            isRoot: false,
            status: lv.status || (isRunning ? 'RUNNING' : 'IDLE'),
            isRunning,
            killed,
            model: '',
            modelLabel: '',
            stepsCount: Math.max(0, Number(lv.stepCount) || 0),
            turnsCount: 0,
            ctxTokens: 0,
            contextMaxTokens: 0,
            contextFillPct: null,
            cacheHitRatePct: null,
            estimatedCostUsd: 0,
            unexpectedDrops: 0,
            startedAtMs: lv.lastModifiedMs > 0 ? lv.lastModifiedMs : null,
            lastActiveMs: lv.lastModifiedMs > 0 ? lv.lastModifiedMs : null,
            activeDurationMs: 0
          };
          members.push(synth);
          memberMap.set(cid, synth);
          changed = true;
        }
      }
    }

    const extraTotal = Math.max(0, toSafeNum(data.summary?.totalMembers, 0) - baseCount);
    const extraRunning = Math.max(0, toSafeNum(data.summary?.runningCount, 0) - baseRunningCount);
    const extraIdle = Math.max(0, toSafeNum(data.summary?.idleCount, 0) - baseIdleCount);
    const extraKilled = Math.max(0, toSafeNum(data.summary?.killedCount, 0) - baseKilledCount);

    const runningCount = members.filter((m) => !m.killed && m.isRunning).length + extraRunning;
    const idleCount = members.filter((m) => !m.killed && !m.isRunning).length + extraIdle;
    const killedCount = members.filter((m) => m.killed).length + extraKilled;
    const summary: FleetSummaryMetrics = {
      totalMembers: members.length + extraTotal,
      runningCount,
      idleCount,
      killedCount,
      totalTokens: toSafeNum(data.summary?.totalTokens, 0),
      totalCostUsd: toSafeNum(data.summary?.totalCostUsd, 0),
      avgCacheHitRatePct:
        data.summary?.avgCacheHitRatePct !== undefined ? data.summary.avgCacheHitRatePct : null,
      dataTruncated: Boolean(data.dataTruncated || data.summary?.dataTruncated)
    };

    // 父子图关系
    const childrenById = new Map<string, string[]>();
    const parentById = new Map<string, string>();
    for (const m of members) {
      const pid = String(m.parentConversationId || '').trim();
      if (!pid || pid === m.conversationId || !memberMap.has(pid)) continue;
      parentById.set(m.conversationId, pid);
      let kids = childrenById.get(pid);
      if (!kids) {
        kids = [];
        childrenById.set(pid, kids);
      }
      kids.push(m.conversationId);
    }

    // 合并谱系边与消息边
    const rawEdges = Array.isArray(data.edges) ? data.edges : [];
    const edges: FleetEdge[] = [];
    const spawnKeys = new Set<string>();
    for (const e of rawEdges) {
      if (!e || !e.fromId || !e.toId) continue;
      if (e.kind === 'spawn') {
        const key = `${e.fromId}=>${e.toId}`;
        if (!spawnKeys.has(key)) {
          spawnKeys.add(key);
          edges.push(e);
        }
      } else {
        edges.push(e);
      }
    }
    for (const m of members) {
      const pid = parentById.get(m.conversationId);
      if (!pid) continue;
      const key = `${pid}=>${m.conversationId}`;
      if (!spawnKeys.has(key)) {
        spawnKeys.add(key);
        edges.push({
          fromId: pid,
          toId: m.conversationId,
          kind: 'spawn',
          label: m.kind === 'monitor'
            ? 'monitor'
            : (m.kind === 'narrator' ? 'narrator' : (m.kind === 'swarm_worker' ? 'swarm' : 'subagent')),
          count: 1
        });
      }
    }

    // 合并泳道跨度
    const rawLanes = Array.isArray(data.swimlanes) ? data.swimlanes : [];
    const laneById = new Map<string, FleetSwimlaneSpan>();
    for (const lane of rawLanes) {
      if (lane && lane.conversationId) laneById.set(lane.conversationId, lane);
    }
    const nowFallback = Date.now();
    const swimlanes: FleetSwimlaneSpan[] = members.map((m) => {
      const existing = laneById.get(m.conversationId);
      const status: FleetSwimlaneSpan['status'] = m.killed
        ? 'killed'
        : (m.isRunning ? 'running' : 'idle');
      const startMs = existing?.startMs ?? m.startedAtMs ?? m.lastActiveMs ?? nowFallback;
      const rawEnd = Math.max(
        existing?.endMs ?? 0,
        m.lastActiveMs ?? 0,
        startMs
      );
      return {
        conversationId: m.conversationId,
        agentName: existing?.agentName || memberDisplayName(m),
        startMs,
        endMs: Math.max(startMs, rawEnd),
        status,
        label: existing?.label || (m.modelLabel ? `${memberDisplayName(m)} · ${m.modelLabel}` : memberDisplayName(m))
      };
    });

    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const messages = Array.isArray(data.messages) ? data.messages : [];

    return {
      members,
      memberMap,
      summary,
      swimlanes,
      edges,
      tasks,
      messages,
      childrenById,
      parentById
    };
  }

  function getLineageIds(memberId: string): Set<string> {
    const out = new Set<string>();
    if (!memberId || !activeMemberMap.has(memberId)) return out;
    out.add(memberId);

    // 向上回溯祖先
    let curParent = activeParentById.get(memberId) || '';
    let upGuard = 0;
    while (curParent && !out.has(curParent) && upGuard < 16) {
      out.add(curParent);
      curParent = activeParentById.get(curParent) || '';
      upGuard += 1;
    }

    // 向下遍历后代
    const queue = [memberId];
    let downGuard = 0;
    while (queue.length > 0 && downGuard < 200) {
      const id = queue.shift()!;
      downGuard += 1;
      for (const kid of activeChildrenById.get(id) || []) {
        if (!out.has(kid)) {
          out.add(kid);
          queue.push(kid);
        }
      }
    }
    return out;
  }

  function emitBadgeUpdate(model: EffectiveModel | null): void {
    if (!currentConvId || typeof options.onBadgeUpdate !== 'function') return;
    if (model) {
      options.onBadgeUpdate({
        conversationId: currentConvId,
        fleetMemberCount: model.summary.totalMembers,
        fleetRunningCount: model.summary.runningCount
      });
      return;
    }
    if (liveById.size > 0) {
      const liveStats = computeLiveOnlyFamilyStats(liveById, currentConvId);
      if (liveStats.familyCount > 0) {
        options.onBadgeUpdate({
          conversationId: currentConvId,
          fleetMemberCount: liveStats.familyCount,
          fleetRunningCount: liveStats.runningCount
        });
        return;
      }
    }
    options.onBadgeUpdate({
      conversationId: currentConvId,
      fleetMemberCount: 0,
      fleetRunningCount: 0
    });
  }

  function computeActiveTaskScope(model: EffectiveModel | null): TaskFocusScope | null {
    if (!model || !focusedTaskId) return null;
    const task = model.tasks.find((t) => t.id === focusedTaskId);
    if (!task) return null;
    const rootId = String(
      data?.rootConversationId ||
      model.members.find((m) => m.isRoot)?.conversationId ||
      ''
    ).trim();
    return resolveTaskFocusScope(task, model, rootId);
  }

  function applyNetworkHighlights(): void {
    const highlightTarget = hoveredMemberId || focusedMemberId;
    const lineage = highlightTarget ? getLineageIds(highlightTarget) : null;
    const taskMembers = !lineage && activeTaskScope ? activeTaskScope.memberIds : null;

    for (const [cid, ref] of cardRefs.entries()) {
      const isFocused = focusedMemberId === cid;
      const isTaskOwner = Boolean(activeTaskScope && activeTaskScope.ownerMemberId === cid);
      const isLineage = Boolean(
        (lineage && lineage.has(cid)) || (taskMembers && taskMembers.has(cid))
      );
      const isDimmed = Boolean(
        (lineage && !lineage.has(cid)) || (taskMembers && !taskMembers.has(cid))
      );
      ref.cardEl.classList.toggle('is-focused', isFocused);
      ref.cardEl.classList.toggle('is-lineage', isLineage);
      ref.cardEl.classList.toggle('is-dimmed', isDimmed);
      ref.cardEl.classList.toggle('tg-ctx-is-task-owner', isTaskOwner);
      ref.cardEl.setAttribute('aria-pressed', isFocused ? 'true' : 'false');
    }

    for (const edgeRef of edgeRefs) {
      const inLineage = Boolean(
        lineage && lineage.has(edgeRef.fromId) && lineage.has(edgeRef.toId)
      );
      const inTask = Boolean(
        taskMembers && taskMembers.has(edgeRef.fromId) && taskMembers.has(edgeRef.toId)
      );
      const isActive = inLineage || inTask;
      const isDimmed = Boolean((lineage && !inLineage) || (taskMembers && !inTask));
      const classes = ['tg-fleet-edge', edgeRef.kind === 'message' ? 'is-message' : 'is-spawn'];
      if (isActive) classes.push('is-active');
      if (isDimmed) classes.push('is-dimmed');
      edgeRef.el.setAttribute('class', classes.join(' '));
    }
  }

  function buildTopologicalEdgePath(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    offsetX = 0
  ): string {
    const sx = x1 + offsetX;
    const tx = x2 + offsetX;
    if (Math.abs(y2 - y1) < 12) {
      const arcY = y1 - 24;
      return `M ${sx} ${y1} C ${sx} ${arcY}, ${tx} ${arcY}, ${tx} ${y2}`;
    }
    const midY = (y1 + y2) / 2;
    return `M ${sx} ${y1} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${y2}`;
  }

  function renderSvgPedigreeEdges(preserveFallback: boolean): void {
    if (!activeEdgeSvg || !activeTreeEl) return;
    while (activeEdgeSvg.firstChild) {
      activeEdgeSvg.removeChild(activeEdgeSvg.firstChild);
    }
    edgeRefs.length = 0;

    if (activeTiers.length === 0 || activeEdges.length === 0) return;

    // 优先检测真实浏览器渲染后的像素坐标（Mock DOM 全部返回相同矩形时跳过以保留规范拓扑路径）
    let useMeasuredCoords = false;
    const measuredBoxes = new Map<string, { top: number; bottom: number; cx: number; cy: number }>();

    if (
      !preserveFallback &&
      typeof activeTreeEl.getBoundingClientRect === 'function' &&
      cardRefs.size > 1
    ) {
      try {
        const treeRect = activeTreeEl.getBoundingClientRect();
        if (treeRect && treeRect.width > 20 && treeRect.height > 20) {
          const sigs = new Set<string>();
          for (const [cid, ref] of cardRefs.entries()) {
            if (typeof ref.cardEl.getBoundingClientRect !== 'function') continue;
            const cr = ref.cardEl.getBoundingClientRect();
            if (cr && cr.width > 0 && cr.height > 0) {
              const left = cr.left - treeRect.left;
              const top = cr.top - treeRect.top;
              const bottom = top + cr.height;
              const cx = left + cr.width / 2;
              const cy = top + cr.height / 2;
              measuredBoxes.set(cid, { top, bottom, cx, cy });
              sigs.add(`${Math.round(left)}:${Math.round(top)}`);
            }
          }
          if (sigs.size > 1 && measuredBoxes.size === cardRefs.size) {
            useMeasuredCoords = true;
            activeEdgeSvg.setAttribute(
              'viewBox',
              `0 0 ${Math.round(treeRect.width)} ${Math.round(treeRect.height)}`
            );
            activeEdgeSvg.removeAttribute('preserveAspectRatio');
          }
        }
      } catch {
        useMeasuredCoords = false;
      }
    }

    const logicalPos = new Map<string, { cx: number; top: number; bottom: number; tierIdx: number }>();
    if (!useMeasuredCoords) {
      const rowH = 180;
      const totalH = Math.max(160, activeTiers.length * rowH);
      activeEdgeSvg.setAttribute('viewBox', `0 0 1000 ${totalH}`);
      activeEdgeSvg.setAttribute('preserveAspectRatio', 'none');
      activeTiers.forEach((tier, tierIdx) => {
        const count = Math.max(1, tier.members.length);
        tier.members.forEach((m, idx) => {
          logicalPos.set(m.conversationId, {
            cx: ((idx + 0.5) / count) * 1000,
            top: tierIdx * rowH + 16,
            bottom: tierIdx * rowH + 136,
            tierIdx
          });
        });
      });
    }

    for (const edge of activeEdges) {
      if (!activeMemberMap.has(edge.fromId) || !activeMemberMap.has(edge.toId)) continue;
      let d = '';
      if (useMeasuredCoords) {
        const fromBox = measuredBoxes.get(edge.fromId);
        const toBox = measuredBoxes.get(edge.toId);
        if (!fromBox || !toBox) continue;
        const offsetX = edge.kind === 'message' ? 14 : 0;
        const goingDown = toBox.top >= fromBox.bottom - 4;
        const y1 = goingDown ? fromBox.bottom : fromBox.cy;
        const y2 = goingDown ? toBox.top : toBox.cy;
        d = buildTopologicalEdgePath(fromBox.cx, y1, toBox.cx, y2, offsetX);
      } else {
        const fromPos = logicalPos.get(edge.fromId);
        const toPos = logicalPos.get(edge.toId);
        if (!fromPos || !toPos) continue;
        const offsetX = edge.kind === 'message' ? 16 : 0;
        const goingDown = toPos.tierIdx > fromPos.tierIdx;
        const y1 = goingDown ? fromPos.bottom : fromPos.top;
        const y2 = toPos.top;
        d = buildTopologicalEdgePath(fromPos.cx, y1, toPos.cx, y2, offsetX);
      }

      const pathEl = createSvgEl(doc, 'path', {
        class: `tg-fleet-edge ${edge.kind === 'message' ? 'is-message' : 'is-spawn'}`,
        d,
        'data-from': edge.fromId,
        'data-to': edge.toId,
        'data-edge-kind': edge.kind
      });
      activeEdgeSvg.appendChild(pathEl);
      edgeRefs.push({
        el: pathEl,
        fromId: edge.fromId,
        toId: edge.toId,
        kind: edge.kind
      });
    }

    applyNetworkHighlights();
  }

  function scheduleEdgeGeometrySync(): void {
    if (unmounted) return;
    if (typeof requestAnimationFrame !== 'function') return;
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId);
    }
    pendingRafId = requestAnimationFrame(() => {
      pendingRafId = null;
      if (unmounted) return;
      renderSvgPedigreeEdges(false);
    });
  }

  function detachGeometryObservers(): void {
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {
        // 忽略清理异常
      }
      resizeObserver = null;
    }
    if (winResizeBound && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', scheduleEdgeGeometrySync);
      winResizeBound = false;
    }
  }

  function attachGeometryObservers(treeEl: HTMLElement): void {
    detachGeometryObservers();
    if (typeof ResizeObserver === 'function') {
      try {
        resizeObserver = new ResizeObserver(() => {
          scheduleEdgeGeometrySync();
        });
        resizeObserver.observe(treeEl);
      } catch {
        resizeObserver = null;
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleEdgeGeometrySync);
      winResizeBound = true;
    }
  }

  function syncFocusedViews(model: EffectiveModel): void {
    activeTaskScope = computeActiveTaskScope(model);
    renderHeader(model);
    applyNetworkHighlights();
    renderInlineInspector(model);
    renderSwimlanesBody(model);
    renderTasksToolbar(model);
    renderTasksBody(model);
    renderInspectorPills(model);
    renderInspectorBody(model);
  }

  function setFocusedMember(memberId: string): void {
    const clean = String(memberId || '').trim();
    const nextFocused = focusedMemberId === clean ? '' : clean;
    if (nextFocused !== lastInlineInspectorMemberId) {
      inlineSectionStates.clear();
    }
    focusedMemberId = nextFocused;
    inlineInspectorCollapsed = false;
    const model = computeEffectiveModel();
    if (!model) return;
    syncFocusedViews(model);
  }

  function clearFocus(): void {
    if (!focusedMemberId) return;
    focusedMemberId = '';
    inlineInspectorCollapsed = false;
    inlineSectionStates.clear();
    const model = computeEffectiveModel();
    if (!model) return;
    syncFocusedViews(model);
  }

  function setFocusedTask(taskId: string): void {
    const clean = String(taskId || '').trim();
    focusedTaskId = focusedTaskId === clean ? '' : clean;
    const model = computeEffectiveModel();
    if (!model) return;
    syncFocusedViews(model);
  }

  function clearTaskFocus(): void {
    if (!focusedTaskId) return;
    focusedTaskId = '';
    const model = computeEffectiveModel();
    if (!model) return;
    syncFocusedViews(model);
  }

  /* --------------------------------------------------------------------------
   * 渲染：顶部编队摘要条
   * -------------------------------------------------------------------------- */
  function renderHeader(model: EffectiveModel | null): void {
    clearNode(headerSlot);
    summaryRefs = null;

    const pulseHead = makeEl(doc, 'div', 'tg-fleet-pulse-head');
    const toolbar = makeEl(doc, 'div', 'tg-fleet-toolbar');
    const titleWrap = makeEl(doc, 'div', 'tg-fleet-title-wrap');
    const titleRow = makeEl(doc, 'div', 'tg-fleet-title-row');
    titleRow.appendChild(makeIconSpan(doc, 'network', 15));
    titleRow.appendChild(makeEl(doc, 'h2', 'tg-fleet-title', 'Agent 编队全景'));

    if (data && data.found) {
      const planBadge = makeEl(
        doc,
        'span',
        `tg-fleet-badge ${data.hasSwarmPlan ? 'is-plan-ready' : 'is-plan-none'}`,
        data.hasSwarmPlan ? 'Swarm 计划已加载' : '无 Swarm 计划'
      );
      if (data.swarmPlanPath) {
        planBadge.title = data.swarmPlanPath;
      }
      planBadge.setAttribute('data-tg-fleet-plan', data.hasSwarmPlan ? 'true' : 'false');
      titleRow.appendChild(planBadge);
    }

    titleWrap.appendChild(titleRow);

    const metaRow = makeEl(doc, 'div', 'tg-fleet-subtitle');
    const anchorText = currentConvId ? `当前锚点：${currentConvId}` : '未定位会话';
    const rootText = data && data.found && data.rootConversationId && data.rootConversationId !== currentConvId
      ? ` · 根会话：${data.rootConversationId}`
      : '';
    metaRow.appendChild(makeEl(doc, 'span', 'tg-fleet-mono', anchorText + rootText));
    const hasSwarmFamily = Boolean(
      data?.hasSwarmPlan ||
      model?.members.some((m) => m.kind === 'swarm_worker' || m.kind === 'monitor' || m.kind === 'narrator')
    );
    const scopeHintText = hasSwarmFamily
      ? '聚焦全家族（含普通子代理）Token、成本与缓存透视；实时公告板与 @mention 图谱可配合右侧原生 Swarm 面板查看'
      : '聚焦全家族（含普通子代理与工作流）Token、成本与缓存命中率透视';
    const scopeHint = makeEl(doc, 'div', 'tg-fleet-scope-hint', scopeHintText);
    scopeHint.setAttribute('data-tg-fleet-scope-hint', hasSwarmFamily ? 'swarm' : 'family');
    titleWrap.appendChild(metaRow);
    titleWrap.appendChild(scopeHint);

    const actions = makeEl(doc, 'div', 'tg-fleet-actions');

    if (model && focusedMemberId) {
      const focused = model.memberMap.get(focusedMemberId);
      const focusName = focused ? memberDisplayName(focused) : focusedMemberId;
      const focusPill = makeEl(doc, 'div', 'tg-fleet-focus-pill');
      focusPill.setAttribute('data-tg-fleet-focus-pill', focusedMemberId);
      focusPill.appendChild(makeEl(doc, 'span', '', `仅看成员：${focusName}`));
      const clearBtn = makeEl(doc, 'button', 'tg-fleet-focus-clear', '清除聚焦') as HTMLButtonElement;
      clearBtn.type = 'button';
      clearBtn.setAttribute('data-tg-fleet-action', 'clear-focus');
      clearBtn.addEventListener('click', () => clearFocus());
      focusPill.appendChild(clearBtn);
      actions.appendChild(focusPill);
    }

    if (model && focusedTaskId) {
      const focusedTask = model.tasks.find((t) => t.id === focusedTaskId);
      if (focusedTask) {
        const taskPill = makeEl(doc, 'div', 'tg-ctx-task-focus-pill');
        taskPill.setAttribute('data-tg-fleet-task-pill', focusedTask.id);
        taskPill.appendChild(makeEl(doc, 'span', '', `聚焦任务：${focusedTask.title || focusedTask.id}`));
        const clearTaskBtn = makeEl(doc, 'button', 'tg-ctx-task-focus-clear', '清除任务聚焦') as HTMLButtonElement;
        clearTaskBtn.type = 'button';
        clearTaskBtn.setAttribute('data-tg-fleet-action', 'clear-task-focus');
        clearTaskBtn.addEventListener('click', () => clearTaskFocus());
        taskPill.appendChild(clearTaskBtn);
        actions.appendChild(taskPill);
      }
    }

    const refreshBtn = makeEl(doc, 'button', 'tg-fleet-btn tg-fleet-btn-sm') as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('data-tg-fleet-action', 'refresh');
    refreshBtn.disabled = loading || refreshing || !currentConvId;
    const iconWrap = makeIconSpan(doc, 'refresh', 13);
    if (loading || refreshing) {
      iconWrap.classList.add('tg-fleet-spinning');
    }
    refreshBtn.appendChild(iconWrap);
    refreshBtn.appendChild(makeEl(doc, 'span', '', loading || refreshing ? '刷新中' : '强制刷新'));
    refreshBtn.addEventListener('click', () => {
      void refresh({ forceRefresh: true });
    });
    actions.appendChild(refreshBtn);

    toolbar.appendChild(titleWrap);
    toolbar.appendChild(actions);
    pulseHead.appendChild(toolbar);
    headerSlot.appendChild(pulseHead);

    if (!model) return;

    const kpis = makeEl(doc, 'div', 'tg-fleet-kpis');

    // 1. 总成员数
    const kpiTotal = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiTotal.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '总成员数'));
    const totalEl = makeEl(doc, 'span', 'tg-fleet-kpi-val', String(model.summary.totalMembers));
    kpiTotal.appendChild(totalEl);
    kpis.appendChild(kpiTotal);

    // 2. 运行中（带绿脉冲点）
    const kpiRun = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiRun.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '运行中'));
    const runningWrapEl = makeEl(
      doc,
      'span',
      `tg-fleet-kpi-val tg-fleet-kpi-inline ${model.summary.runningCount > 0 ? 'is-running' : ''}`.trim()
    );
    const runningPulseEl = makeEl(doc, 'span', 'tg-fleet-pulse');
    runningPulseEl.hidden = model.summary.runningCount <= 0;
    const runningValEl = makeEl(doc, 'span', '', String(model.summary.runningCount));
    runningWrapEl.appendChild(runningPulseEl);
    runningWrapEl.appendChild(runningValEl);
    kpiRun.appendChild(runningWrapEl);
    kpis.appendChild(kpiRun);

    // 3. 空闲 / 已退役
    const kpiIdle = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiIdle.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '空闲 / 已退役'));
    const idleKilledEl = makeEl(
      doc,
      'span',
      'tg-fleet-kpi-val',
      `${model.summary.idleCount} / ${model.summary.killedCount}`
    );
    kpiIdle.appendChild(idleKilledEl);
    kpis.appendChild(kpiIdle);

    // 4. 总计费 Token
    const kpiTok = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiTok.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '总计费 Token'));
    const tokVal = makeEl(doc, 'span', 'tg-fleet-kpi-val', formatTokens(model.summary.totalTokens));
    tokVal.title = `${formatExactInt(model.summary.totalTokens)} tokens`;
    kpiTok.appendChild(tokVal);
    kpis.appendChild(kpiTok);

    // 5. 预估总成本
    const kpiCost = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiCost.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '预估总成本'));
    kpiCost.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-val', formatUsd(model.summary.totalCostUsd)));
    kpis.appendChild(kpiCost);

    // 6. 平均缓存命中率
    const kpiCache = makeEl(doc, 'div', 'tg-fleet-kpi');
    kpiCache.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', '平均缓存命中率'));
    kpiCache.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-val', formatPct(model.summary.avgCacheHitRatePct)));
    kpis.appendChild(kpiCache);

    pulseHead.appendChild(kpis);
    summaryRefs = {
      totalEl,
      runningWrapEl,
      runningPulseEl,
      runningValEl,
      idleKilledEl
    };

    const isDataTruncated = Boolean(
      data?.dataTruncated || data?.summary?.dataTruncated || model.summary.dataTruncated
    );
    if (isDataTruncated) {
      const truncBanner = makeEl(doc, 'div', 'tg-ctx-fleet-truncation-banner');
      truncBanner.setAttribute('data-tg-fleet-truncated', 'true');
      truncBanner.appendChild(makeCtxIconSpan(doc, 'info', 13));
      truncBanner.appendChild(
        makeEl(
          doc,
          'span',
          'tg-ctx-fleet-truncation-text',
          '超大编队已按 4MB 安全预算窗口化展示最新协作记录，统计汇总仍覆盖已扫描成员'
        )
      );
      headerSlot.appendChild(truncBanner);
    }
  }

  function renderBlueprintSection(): void {
    clearNode(blueprintSlot);
    const bp = data?.blueprint;
    if (!bp || !Array.isArray(bp.phases)) return;
    const sch = bp.scheduleSummary;
    const engineering = bp.kind === 'engineering';
    const lines = engineering && Array.isArray(sch?.lines) ? sch.lines : [];
    if (!bp.phases.length && !lines.length) return;
    const noProof = engineering && !lines.length;
    const unverified = engineering && (noProof || !bp.phases.length || bp.phases.some(p => p.status !== 'completed'));

    const card = makeEl(doc, 'section', 'tg-fleet-section tg-fleet-blueprint');
    const head = makeEl(doc, 'div', 'tg-fleet-section-head tg-fleet-bp-head');
    const titleWrap = makeEl(doc, 'div', 'tg-fleet-section-title');
    titleWrap.appendChild(makeIconSpan(doc, 'plan', 14));
    titleWrap.appendChild(makeEl(doc, 'span', '', `全链路施工蓝图 · ${bp.projectTitle || bp.id}`));
    head.appendChild(titleWrap);

    const badges = makeEl(doc, 'div', 'tg-fleet-bp-badges');
    const statusMap: Record<string, { label: string; cls: string }> = {
      draft: { label: '草稿', cls: 'tg-ctx-badge-muted' },
      needs_confirmation: { label: '待用户确认', cls: 'tg-ctx-badge-warn' },
      ready: { label: '体检就绪', cls: 'tg-ctx-badge-primary' },
      executing: { label: '执行中', cls: 'tg-ctx-badge-cyan' },
      completed: unverified ? { label: '已结束 · 未核验', cls: 'tg-ctx-badge-warn' } : { label: '已闭环', cls: 'tg-ctx-badge-ok' },
      abandoned: { label: '已中止', cls: 'tg-ctx-badge-danger' }
    };
    const stMeta = statusMap[bp.status] || { label: bp.status, cls: 'tg-ctx-badge-muted' };
    badges.appendChild(makeEl(doc, 'span', `tg-fleet-badge ${stMeta.cls}`, stMeta.label));
    badges.appendChild(
      makeEl(doc, 'span', 'tg-fleet-badge tg-ctx-badge-muted', bp.kind === 'research' ? '只读调研' : `工程 (${bp.workspaceMode})`)
    );
    if (bp.relayLinked) {
      badges.appendChild(makeEl(doc, 'span', 'tg-fleet-badge tg-ctx-badge-violet', '自动接力已联动'));
    }
    if (bp.coordinatorWriteLocked) {
      badges.appendChild(makeEl(doc, 'span', 'tg-fleet-badge tg-ctx-badge-primary', '主规划写锁生效'));
    }
    head.appendChild(badges);
    card.appendChild(head);

    if (bp.goal) {
      card.appendChild(makeEl(doc, 'div', 'tg-fleet-bp-goal', bp.goal));
    }

    const activePhaseIds = new Set(
      Array.isArray(bp.activePhaseIds) && bp.activePhaseIds.length > 0
        ? bp.activePhaseIds
        : (bp.activePhaseId ? [bp.activePhaseId] : [])
    );
    const activePhase = bp.phases.find((p) => p.id === bp.activePhaseId) || bp.phases[0];

    if (bp.phases.length > 1) {
      const phaseRow = makeEl(doc, 'div', 'tg-fleet-bp-phases');
      for (const p of bp.phases) {
        const isActive = activePhaseIds.has(p.id);
        const reviewHint = p.inReviewSliceCount && p.inReviewSliceCount > 0 ? ` · ${p.inReviewSliceCount}待审` : '';
        const pendingProof = p.status === 'unverified' || (noProof && p.status === 'completed');
        const progress = pendingProof ? '（未核验）'
          : p.sliceCount > 0 && !noProof ? ` (${engineering ? '验收 ' : ''}${p.completedSliceCount}/${p.sliceCount}${reviewHint})` : '';
        const pill = makeEl(
          doc,
          'span',
          `tg-fleet-bp-phase-pill is-${pendingProof ? 'unverified' : p.status}${isActive ? ' is-active' : ''}`,
          `${p.id} ${p.title}${progress}`
        );
        phaseRow.appendChild(pill);
      }
      card.appendChild(phaseRow);
    }

    for (const line of lines) {
      card.appendChild(makeEl(doc, 'div', 'tg-fleet-bp-goal', line));
    }
    if (sch && bp.status !== 'completed' && bp.status !== 'abandoned') {
      const summaryParts: string[] = [];
      if (sch.inProgress?.length) {
        summaryParts.push(`实施中：${sch.inProgress.slice(0, 4).map((s) => `${s.id}(${s.owner})`).join('、')}`);
      }
      if (!lines.length && sch.ready?.length) {
        summaryParts.push(`可派就绪 ${sch.ready.length}：${sch.ready.slice(0, 4).map((s) => `${s.id}[${s.phaseId}]`).join('、')}`);
      }
      if (!lines.length && sch.inReview?.length) {
        summaryParts.push(`待独立复核 ${sch.inReview.length}：${sch.inReview.slice(0, 4).map((s) => s.id).join('、')}`);
      }
      if (sch.frozenContracts?.length) {
        summaryParts.push(`已冻结契约：${sch.frozenContracts.slice(0, 4).join('、')}`);
      }
      if (sch.activeResources?.length) {
        summaryParts.push(`资源锁：${sch.activeResources.slice(0, 3).map((r) => `${r.resource}@${r.holderId}`).join('、')}`);
      }
      if (summaryParts.length > 0) {
        card.appendChild(makeEl(doc, 'div', 'tg-fleet-bp-goal', summaryParts.join(' | ')));
      }
      if (sch.blocked?.length) {
        const blockedText = sch.blocked
          .slice(0, 3)
          .map((b) => `${b.id}[${b.phaseId}]: ${b.reason}`)
          .join('；');
        card.appendChild(makeEl(doc, 'div', 'tg-fleet-bp-goal', `阻塞原因：${blockedText}`));
      }
    }

    if (activePhase) {
      const stageBar = makeEl(doc, 'div', 'tg-fleet-bp-stages');
      const stageDefs: Array<{ key: keyof typeof activePhase.stages; label: string }> = [
        { key: 'freeze', label: '1. 冻结' },
        { key: 'build', label: '2. 实施' },
        { key: 'review', label: '3. 独立终审' },
        { key: 'verify', label: '4. 验证' },
        { key: 'land', label: '5. 落地' }
      ];
      const stageStateLabel: Record<string, string> = {
        pending: '待执行',
        in_progress: '进行中',
        completed: '已完成',
        unverified: '未核验',
        skipped: '已跳过'
      };
      for (const def of stageDefs) {
        const status = activePhase.stages?.[def.key] || 'pending';
        const stVal = noProof && status === 'completed' ? 'unverified' : status;
        const step = makeEl(doc, 'div', `tg-fleet-bp-stage is-${stVal}`);
        step.appendChild(makeEl(doc, 'span', 'tg-fleet-bp-stage-name', def.label));
        let subText = stageStateLabel[stVal] || stVal;
        if (!noProof && stVal !== 'unverified' && def.key === 'build' && activePhase.sliceCount > 0) {
          subText = `${activePhase.completedSliceCount}/${activePhase.sliceCount} ${engineering ? '已验收' : '切片'}`;
        } else if (!noProof && stVal !== 'unverified' && def.key === 'review' && activePhase.reviewRounds > 0) {
          subText = activePhase.reviewCleanZero ? `${activePhase.reviewRounds} 轮清零` : `第 ${activePhase.reviewRounds} 轮`;
        } else if (def.key === 'verify' && activePhase.verifyMode === 'degraded') {
          subText = `${subText} · 降级`;
        }
        step.appendChild(makeEl(doc, 'span', 'tg-fleet-bp-stage-state', subText));
        stageBar.appendChild(step);
      }
      card.appendChild(stageBar);
    }

    const alerts: string[] = [];
    if (bp.status === 'needs_confirmation' && bp.confirmationReasons.length > 0) {
      alerts.push(`待确认：${bp.confirmationReasons.join('；')}`);
    }
    if (bp.envGaps.length > 0) {
      alerts.push(`真机环境缺口：${bp.envGaps.join('、')}`);
    }
    if (bp.scopeAudit && bp.scopeAudit.outOfScopeCount > 0) {
      alerts.push(
        `片外改动预警（${bp.scopeAudit.outOfScopeCount} 个文件超出 ${bp.scopeAudit.phaseId} 声明 writeScopes）：${bp.scopeAudit.outOfScope.slice(0, 4).join('、')}`
      );
    }
    if (alerts.length > 0) {
      const alertBox = makeEl(doc, 'div', 'tg-fleet-bp-alert');
      alertBox.appendChild(makeIconSpan(doc, 'alert', 13));
      alertBox.appendChild(makeEl(doc, 'span', 'tg-fleet-bp-alert-text', alerts.join(' | ')));
      card.appendChild(alertBox);
    }

    blueprintSlot.appendChild(card);
  }

  function renderWarnBanner(): void {
    clearNode(warnSlot);
    if (!warnText) return;
    const banner = makeEl(doc, 'div', 'tg-fleet-warn-banner');
    banner.appendChild(makeIconSpan(doc, 'alert', 13));
    banner.appendChild(makeEl(doc, 'span', '', `最近一次刷新失败（已保留上次数据）：${warnText}`));
    warnSlot.appendChild(banner);
  }

  function renderStateScreen(kind: 'loading' | 'error' | 'empty', title: string, desc: string): void {
    clearNode(stateSlot);
    const box = makeEl(
      doc,
      'div',
      kind === 'loading'
        ? 'tg-fleet-loading'
        : (kind === 'error' ? 'tg-fleet-error' : 'tg-fleet-empty')
    );
    const icon = kind === 'loading'
      ? makeIconSpan(doc, 'refresh', 18)
      : (kind === 'error' ? makeIconSpan(doc, 'alert', 18) : makeIconSpan(doc, 'network', 18));
    if (kind === 'loading') icon.classList.add('tg-fleet-spinning');
    box.appendChild(icon);
    box.appendChild(makeEl(doc, 'div', 'tg-fleet-state-title', title));
    box.appendChild(makeEl(doc, 'div', 'tg-fleet-state-desc', desc));
    if (kind !== 'loading' && currentConvId) {
      const retryBtn = makeEl(doc, 'button', 'tg-fleet-btn tg-fleet-btn-primary', '重新加载') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => {
        void refresh({ forceRefresh: true });
      });
      box.appendChild(retryBtn);
    }
    stateSlot.appendChild(box);
  }

  /* --------------------------------------------------------------------------
   * 渲染：区块 1 - Agent 网络（家族全景）
   * -------------------------------------------------------------------------- */
  function fillStatusBadgeDom(
    badgeEl: HTMLElement,
    member: Pick<FleetMemberNode, 'isRunning' | 'killed'>
  ): void {
    clearNode(badgeEl);
    const st = memberStatusInfo(member);
    badgeEl.className = `tg-fleet-badge ${st.badgeCls}`;
    if (st.key === 'running') {
      badgeEl.appendChild(makeEl(doc, 'span', 'tg-fleet-pulse'));
    }
    badgeEl.appendChild(makeEl(doc, 'span', '', st.label));
  }

  function buildMemberCard(member: FleetMemberNode, memberOrderIndex = 0): HTMLElement {
    const st = memberStatusInfo(member);
    const role = roleInfo(member.kind);
    const isCurrent = Boolean(member.isSelf || member.conversationId === currentConvId);
    const displayName = memberDisplayName(member);

    const cardClasses = ['tg-fleet-card'];
    if (isCurrent) cardClasses.push('is-self');
    if (st.key === 'running') cardClasses.push('is-running');
    if (st.key === 'killed') cardClasses.push('is-killed');
    if (focusedMemberId === member.conversationId) cardClasses.push('is-focused');

    const card = makeEl(doc, 'div', cardClasses.join(' '));
    const accentHue = Math.round((memberOrderIndex * 137.508 + 214) % 360);
    if (card.style && typeof card.style.setProperty === 'function') {
      card.style.setProperty('--tg-member-accent', `hsl(${accentHue} 62% 52%)`);
    }
    card.setAttribute('data-member-id', member.conversationId);
    card.setAttribute('data-member-depth', String(member.depth || 0));
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-pressed', focusedMemberId === member.conversationId ? 'true' : 'false');

    // 卡片头部：显示名 + 实时状态徽标
    const head = makeEl(doc, 'div', 'tg-fleet-card-head');
    const nameGroup = makeEl(doc, 'div', 'tg-fleet-card-name-wrap');
    nameGroup.appendChild(makeEl(doc, 'div', 'tg-fleet-card-name', displayName));
    if (isCurrent) {
      nameGroup.appendChild(makeEl(doc, 'span', 'tg-fleet-badge is-self', '当前会话'));
    }
    const statusBadge = makeEl(doc, 'span', 'tg-fleet-badge');
    fillStatusBadgeDom(statusBadge, member);
    head.appendChild(nameGroup);
    head.appendChild(statusBadge);
    card.appendChild(head);

    // 角色徽标 + 模型标签 + 异常掉缓存标
    const metaRow = makeEl(doc, 'div', 'tg-fleet-card-meta');
    metaRow.appendChild(makeEl(doc, 'span', `tg-fleet-badge ${role.cls}`, role.label));
    metaRow.appendChild(
      makeEl(doc, 'span', 'tg-fleet-model-chip', member.modelLabel || member.model || '未知模型')
    );
    if (member.unexpectedDrops > 0) {
      metaRow.appendChild(
        makeEl(doc, 'span', 'tg-fleet-badge is-drop', `异常掉缓存 x${member.unexpectedDrops}`)
      );
    }
    const unpricedCalls = Math.max(0, Math.round(toSafeNum(member.unpricedCalls, 0)));
    if (unpricedCalls > 0) {
      const unpricedBadge = makeEl(
        doc,
        'span',
        'tg-ctx-badge tg-ctx-badge-warn tg-ctx-member-flag',
        `未定价 x${unpricedCalls}`
      );
      unpricedBadge.setAttribute('data-tg-member-flag', 'unpriced');
      unpricedBadge.title = `存在 ${unpricedCalls} 次调用使用未定价模型`;
      metaRow.appendChild(unpricedBadge);
    }
    if (member.dataTruncated) {
      const truncBadge = makeEl(
        doc,
        'span',
        'tg-ctx-badge tg-ctx-badge-muted tg-ctx-member-flag',
        '数据已裁剪'
      );
      truncBadge.setAttribute('data-tg-member-flag', 'truncated');
      truncBadge.title = '受安全预算或单行大小上限限制，部分预览或早期消息已裁剪';
      metaRow.appendChild(truncBadge);
    }
    card.appendChild(metaRow);

    // 上下文水位条与百分比
    const rawFillPct = member.contextFillPct !== null && member.contextFillPct !== undefined
      ? Number(member.contextFillPct)
      : NaN;
    const fillPct = Number.isFinite(rawFillPct)
      ? Math.min(100, Math.max(0, rawFillPct))
      : null;
    const meterWrap = makeEl(doc, 'div', 'tg-fleet-ctx-meter');
    const meterHead = makeEl(doc, 'div', 'tg-fleet-ctx-meter-head');
    meterHead.appendChild(makeEl(doc, 'span', '', '上下文水位'));
    const ctxMax = Math.max(0, toSafeNum(member.contextMaxTokens, 0));
    const pctText = fillPct !== null
      ? `${fillPct.toFixed(1)}%` + (ctxMax > 0
        ? ` (${formatTokens(member.ctxTokens)}/${formatTokens(ctxMax)})`
        : '')
      : '--';
    meterHead.appendChild(makeEl(doc, 'span', 'tg-fleet-mono', pctText));
    const meterTrack = makeEl(doc, 'div', 'tg-fleet-ctx-bar');
    const meterFill = makeEl(
      doc,
      'div',
      `tg-fleet-ctx-fill ${fillPct !== null && fillPct >= 88 ? 'is-danger' : (fillPct !== null && fillPct >= 72 ? 'is-warn' : '')}`.trim()
    );
    meterFill.style.width = fillPct !== null ? `${fillPct.toFixed(1)}%` : '0%';
    meterTrack.appendChild(meterFill);
    meterWrap.appendChild(meterHead);
    meterWrap.appendChild(meterTrack);
    card.appendChild(meterWrap);

    // 指标网格：缓存命中率 / 预估成本 / 步数 / 活跃时长
    const statsRow = makeEl(doc, 'div', 'tg-fleet-card-stats');
    statsRow.appendChild(
      makeEl(doc, 'div', 'tg-fleet-stat-cell', `缓存命中：${formatPct(member.cacheHitRatePct)}`)
    );
    statsRow.appendChild(
      makeEl(doc, 'div', 'tg-fleet-stat-cell', `预估成本：${formatUsd(member.estimatedCostUsd)}`)
    );
    const stepsEl = makeEl(
      doc,
      'div',
      'tg-fleet-stat-cell',
      `步数：${String(member.stepsCount || 0)}`
    );
    statsRow.appendChild(stepsEl);
    statsRow.appendChild(
      makeEl(doc, 'div', 'tg-fleet-stat-cell', `活跃时长：${formatDuration(member.activeDurationMs)}`)
    );
    card.appendChild(statsRow);

    // 底部双操作按钮：停靠预览 / 跳转会话
    const cardActions = makeEl(doc, 'div', 'tg-fleet-card-actions');
    const previewBtn = makeEl(doc, 'button', 'tg-fleet-btn tg-fleet-btn-sm') as HTMLButtonElement;
    previewBtn.type = 'button';
    previewBtn.setAttribute('data-tg-fleet-action', 'preview');
    previewBtn.disabled = typeof options.onOpenPreview !== 'function';
    previewBtn.appendChild(makeIconSpan(doc, 'preview', 12));
    previewBtn.appendChild(makeEl(doc, 'span', '', '停靠预览'));
    previewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      options.onOpenPreview?.({
        kind: 'agent',
        title: displayName,
        conversationId: currentConvId,
        targetConversationId: member.conversationId
      });
    });

    const jumpBtn = makeEl(
      doc,
      'button',
      `tg-fleet-btn tg-fleet-btn-sm ${isCurrent ? '' : 'tg-fleet-btn-primary'}`.trim()
    ) as HTMLButtonElement;
    jumpBtn.type = 'button';
    jumpBtn.setAttribute('data-tg-fleet-action', 'jump');
    jumpBtn.disabled = isCurrent || typeof options.onNavigateConversation !== 'function';
    if (isCurrent) {
      jumpBtn.title = '当前已在目标会话中';
    }
    jumpBtn.appendChild(makeIconSpan(doc, 'jump', 12));
    jumpBtn.appendChild(makeEl(doc, 'span', '', isCurrent ? '当前会话' : '跳转会话'));
    jumpBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isCurrent) return;
      options.onNavigateConversation?.(member.conversationId);
    });

    cardActions.appendChild(previewBtn);
    cardActions.appendChild(jumpBtn);
    card.appendChild(cardActions);

    // 点击卡片聚焦 / 悬停高亮同谱系节点
    card.addEventListener('click', (e) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt && typeof tgt.closest === 'function' && tgt.closest('button')) return;
      setFocusedMember(member.conversationId);
    });
    card.addEventListener('keydown', (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt && typeof tgt.closest === 'function' && tgt.closest('button')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setFocusedMember(member.conversationId);
      }
    });
    card.addEventListener('mouseenter', () => {
      hoveredMemberId = member.conversationId;
      applyNetworkHighlights();
    });
    card.addEventListener('mouseleave', () => {
      if (hoveredMemberId === member.conversationId) {
        hoveredMemberId = '';
        applyNetworkHighlights();
      }
    });

    cardRefs.set(member.conversationId, {
      cardEl: card,
      statusBadgeEl: statusBadge,
      stepsEl
    });
    return card;
  }

  function applyInlineSectionStates(containerEl: HTMLElement, states: Map<string, boolean>): void {
    if (states.size === 0) return;
    const secs = containerEl.querySelectorAll('[data-tg-agent-section]');
    for (const sec of secs) {
      const key = sec.getAttribute('data-tg-agent-section');
      if (!key || !states.has(key)) continue;
      const expanded = Boolean(states.get(key));
      const toggle = sec.querySelector('.tg-ctx-agent-section-toggle');
      const body = sec.querySelector('.tg-ctx-agent-section-body') as HTMLElement | null;
      if (toggle) toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      if (body) body.hidden = !expanded;
      sec.classList.toggle('tg-ctx-is-collapsed', !expanded);
    }
  }

  function renderInlineInspector(model: EffectiveModel): void {
    if (!inlineInspectorSlot) return;
    clearNode(inlineInspectorSlot);

    if (!focusedMemberId) {
      lastInlineInspectorMemberId = '';
      return;
    }
    const member = model.memberMap.get(focusedMemberId);
    if (!member) {
      lastInlineInspectorMemberId = '';
      return;
    }

    const displayName = memberDisplayName(member);
    const isCurrent = Boolean(member.isSelf || member.conversationId === currentConvId);

    if (inlineInspectorCollapsed) {
      const collapsedBar = makeEl(doc, 'div', 'tg-ctx-fleet-inline-collapsed');
      collapsedBar.setAttribute('data-tg-fleet-inline-collapsed', member.conversationId);
      collapsedBar.appendChild(
        makeEl(doc, 'span', 'tg-ctx-fleet-inline-bar-title', `已收起成员检视：${displayName}`)
      );

      const collapsedActions = makeEl(doc, 'div', 'tg-ctx-agent-actions');
      const expandBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '展开检视') as HTMLButtonElement;
      expandBtn.type = 'button';
      expandBtn.setAttribute('data-tg-fleet-action', 'inline-expand');
      expandBtn.addEventListener('click', () => {
        inlineInspectorCollapsed = false;
        const latest = computeEffectiveModel();
        if (latest) renderInlineInspector(latest);
      });

      const dockBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm') as HTMLButtonElement;
      dockBtn.type = 'button';
      dockBtn.setAttribute('data-tg-fleet-action', 'inline-dock');
      dockBtn.disabled = typeof options.onOpenPreview !== 'function';
      dockBtn.appendChild(makeCtxIconSpan(doc, 'preview', 12));
      dockBtn.appendChild(makeEl(doc, 'span', '', '停靠侧栏查看'));
      dockBtn.addEventListener('click', () => {
        options.onOpenPreview?.({
          kind: 'agent',
          title: displayName,
          conversationId: currentConvId,
          targetConversationId: member.conversationId
        });
      });

      collapsedActions.appendChild(expandBtn);
      collapsedActions.appendChild(dockBtn);
      collapsedBar.appendChild(collapsedActions);
      inlineInspectorSlot.appendChild(collapsedBar);
      lastInlineInspectorMemberId = member.conversationId;
      return;
    }

    const wrap = makeEl(doc, 'div', 'tg-ctx-fleet-inline-inspector');
    wrap.setAttribute('data-tg-fleet-inline-inspector', member.conversationId);

    const bar = makeEl(doc, 'div', 'tg-ctx-fleet-inline-bar');
    const titleBox = makeEl(doc, 'div', 'tg-ctx-fleet-inline-bar-head');
    titleBox.appendChild(makeCtxIconSpan(doc, 'inspector', 13));
    titleBox.appendChild(makeEl(doc, 'span', 'tg-ctx-fleet-inline-bar-title', `成员详情检视 · ${displayName}`));
    bar.appendChild(titleBox);

    const barActions = makeEl(doc, 'div', 'tg-ctx-agent-actions');

    const dockBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm') as HTMLButtonElement;
    dockBtn.type = 'button';
    dockBtn.setAttribute('data-tg-fleet-action', 'inline-dock');
    dockBtn.disabled = typeof options.onOpenPreview !== 'function';
    dockBtn.appendChild(makeCtxIconSpan(doc, 'preview', 12));
    dockBtn.appendChild(makeEl(doc, 'span', '', '停靠侧栏查看'));
    dockBtn.addEventListener('click', () => {
      options.onOpenPreview?.({
        kind: 'agent',
        title: displayName,
        conversationId: currentConvId,
        targetConversationId: member.conversationId
      });
    });

    const jumpBtn = makeEl(
      doc,
      'button',
      'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary'
    ) as HTMLButtonElement;
    jumpBtn.type = 'button';
    jumpBtn.setAttribute('data-tg-fleet-action', 'inline-jump');
    jumpBtn.disabled = isCurrent || typeof options.onNavigateConversation !== 'function';
    jumpBtn.appendChild(makeCtxIconSpan(doc, 'jump', 12));
    jumpBtn.appendChild(makeEl(doc, 'span', '', isCurrent ? '当前会话' : '跳转会话'));
    jumpBtn.addEventListener('click', () => {
      if (isCurrent) return;
      options.onNavigateConversation?.(member.conversationId);
    });

    const collapseBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm') as HTMLButtonElement;
    collapseBtn.type = 'button';
    collapseBtn.setAttribute('data-tg-fleet-action', 'inline-collapse');
    collapseBtn.appendChild(makeCtxIconSpan(doc, 'close', 12));
    collapseBtn.appendChild(makeEl(doc, 'span', '', '一键收起'));
    collapseBtn.addEventListener('click', () => {
      inlineInspectorCollapsed = true;
      const latest = computeEffectiveModel();
      if (latest) renderInlineInspector(latest);
    });

    barActions.appendChild(dockBtn);
    barActions.appendChild(jumpBtn);
    barActions.appendChild(collapseBtn);
    bar.appendChild(barActions);
    wrap.appendChild(bar);

    const memberTasks = model.tasks.filter((t) => doesTaskMatchMember(t, member, model.members));
    const memberMessages = model.messages.filter((msg) => doesMessageMatchMember(msg, member));

    const inspectorEl = renderAgentInspector(doc, {
      member: isCurrent && !member.isSelf ? { ...member, isSelf: true } : member,
      tasks: memberTasks,
      messages: memberMessages,
      onJumpSession: options.onNavigateConversation,
      onOpenContextTab: options.onOpenContextTab
    });
    inspectorEl.classList.add('tg-ctx-is-compact');
    applyInlineSectionStates(inspectorEl, inlineSectionStates);
    for (const sec of inspectorEl.querySelectorAll('[data-tg-agent-section]')) {
      const key = sec.getAttribute('data-tg-agent-section');
      const toggle = sec.querySelector('.tg-ctx-agent-section-toggle');
      if (key && toggle) {
        toggle.addEventListener('click', () => {
          inlineSectionStates.set(key, toggle.getAttribute('aria-expanded') === 'true');
        });
      }
    }

    const bodyWrap = makeEl(doc, 'div', 'tg-ctx-fleet-inline-body');
    bodyWrap.appendChild(inspectorEl);
    wrap.appendChild(bodyWrap);
    inlineInspectorSlot.appendChild(wrap);
    lastInlineInspectorMemberId = member.conversationId;
  }

  function renderNetworkSection(model: EffectiveModel): void {
    clearNode(networkSlot);
    cardRefs.clear();
    edgeRefs.length = 0;
    activeTreeEl = null;
    activeEdgeSvg = null;
    inlineInspectorSlot = null;
    activeTiers = [];

    const section = makeEl(doc, 'section', 'tg-fleet-section');
    const secHead = makeEl(doc, 'div', 'tg-fleet-section-head');
    const secTitleWrap = makeEl(doc, 'div', 'tg-fleet-section-title-wrap');
    secTitleWrap.appendChild(makeIconSpan(doc, 'network', 14));
    secTitleWrap.appendChild(makeEl(doc, 'h3', 'tg-fleet-section-title', 'Agent 网络（家族全景）'));
    secHead.appendChild(secTitleWrap);
    secHead.appendChild(
      makeEl(
        doc,
        'span',
        'tg-fleet-section-sub',
        `共 ${model.members.length} 个节点 · 点击卡片聚焦，悬停高亮谱系`
      )
    );
    section.appendChild(secHead);

    // 按 depth 分组，保持同父节点子代相邻以减少连线交叉
    const tierMap = new Map<number, FleetMemberNode[]>();
    for (const m of model.members) {
      const d = Math.max(0, Math.round(toSafeNum(m.depth, 0)));
      let arr = tierMap.get(d);
      if (!arr) {
        arr = [];
        tierMap.set(d, arr);
      }
      arr.push(m);
    }
    const sortedDepths = [...tierMap.keys()].sort((a, b) => a - b);
    const parentOrderIndex = new Map<string, number>();
    const tiers: Array<{ depth: number; members: FleetMemberNode[] }> = [];

    for (const d of sortedDepths) {
      const list = [...(tierMap.get(d) || [])];
      if (d > 0) {
        list.sort((a, b) => {
          const pa = parentOrderIndex.get(a.parentConversationId) ?? 9999;
          const pb = parentOrderIndex.get(b.parentConversationId) ?? 9999;
          if (pa !== pb) return pa - pb;
          const ta = a.startedAtMs ?? a.lastActiveMs ?? 0;
          const tb = b.startedAtMs ?? b.lastActiveMs ?? 0;
          if (ta !== tb) return ta - tb;
          return a.conversationId.localeCompare(b.conversationId);
        });
      }
      list.forEach((m, idx) => parentOrderIndex.set(m.conversationId, idx));
      tiers.push({ depth: d, members: list });
    }
    activeTiers = tiers;

    const treeScroll = makeEl(doc, 'div', 'tg-fleet-tree-scroll');
    const treeEl = makeEl(doc, 'div', 'tg-fleet-tree');
    const edgeSvg = createSvgEl(doc, 'svg', {
      class: 'tg-fleet-edge-svg',
      'aria-hidden': 'true'
    });
    treeEl.appendChild(edgeSvg);

    const tiersContainer = makeEl(doc, 'div', 'tg-fleet-tiers');
    let cardOrder = 0;
    for (const tier of tiers) {
      const tierEl = makeEl(doc, 'div', 'tg-fleet-tier');
      tierEl.setAttribute('data-depth', String(tier.depth));
      const tierLabel = tier.depth === 0
        ? '层级 0 · 主协调者'
        : (tier.depth === 1 ? '层级 1 · 一级 Worker / 子代理' : `层级 ${tier.depth} · 派生 Helper / 子代理`);
      const tierHead = makeEl(doc, 'div', 'tg-fleet-tier-head');
      tierHead.appendChild(makeEl(doc, 'span', 'tg-fleet-tier-label', tierLabel));
      tierHead.appendChild(makeEl(doc, 'span', 'tg-fleet-badge', `${tier.members.length} 个节点`));
      tierEl.appendChild(tierHead);

      const grid = makeEl(doc, 'div', 'tg-fleet-tier-grid');
      for (const m of tier.members) {
        grid.appendChild(buildMemberCard(m, cardOrder));
        cardOrder += 1;
      }
      tierEl.appendChild(grid);
      tiersContainer.appendChild(tierEl);
    }

    treeEl.appendChild(tiersContainer);
    treeScroll.appendChild(treeEl);
    section.appendChild(treeScroll);
    inlineInspectorSlot = makeEl(doc, 'div', 'tg-ctx-fleet-inline-slot');
    section.appendChild(inlineInspectorSlot);
    networkSlot.appendChild(section);

    activeTreeEl = treeEl;
    activeEdgeSvg = edgeSvg;
    renderSvgPedigreeEdges(true);
    renderInlineInspector(model);
    attachGeometryObservers(treeEl);
    scheduleEdgeGeometrySync();
  }

  /* --------------------------------------------------------------------------
   * 渲染：单会话无子代理优雅提示
   * -------------------------------------------------------------------------- */
  function renderSingleSessionNotice(model: EffectiveModel): void {
    clearNode(singleNoticeSlot);
    if (model.members.length !== 1) return;
    const notice = makeEl(doc, 'div', 'tg-fleet-single-notice');
    notice.appendChild(makeIconSpan(doc, 'info', 15));
    notice.appendChild(
      makeEl(
        doc,
        'span',
        '',
        '当前会话暂无派生的 Swarm Worker 或子代理，启动多代理协作后将实时呈现拓扑与消息泳道'
      )
    );
    singleNoticeSlot.appendChild(notice);
  }

  /* --------------------------------------------------------------------------
   * 渲染：区块 2 - 跨 Agent 协作泳道（Swimlanes）
   * -------------------------------------------------------------------------- */
  function syncSwimlaneToolbarState(): void {
    if (laneAscBtn) laneAscBtn.classList.toggle('is-active', laneSortOrder === 'asc');
    if (laneDescBtn) laneDescBtn.classList.toggle('is-active', laneSortOrder === 'desc');
    if (laneQuietBtn) {
      laneQuietBtn.classList.toggle('is-active', hideQuietLanes);
      laneQuietBtn.setAttribute('aria-pressed', hideQuietLanes ? 'true' : 'false');
    }
  }

  function ensureSwimlaneShell(): void {
    if (swimlaneBodyEl && swimlaneSlot.firstChild) {
      syncSwimlaneToolbarState();
      return;
    }
    clearNode(swimlaneSlot);
    const section = makeEl(doc, 'section', 'tg-fleet-section');
    const head = makeEl(doc, 'div', 'tg-fleet-section-head');
    const titleWrap = makeEl(doc, 'div', 'tg-fleet-section-title-wrap');
    titleWrap.appendChild(makeIconSpan(doc, 'swimlane', 14));
    titleWrap.appendChild(makeEl(doc, 'h3', 'tg-fleet-section-title', '跨 Agent 协作泳道'));
    head.appendChild(titleWrap);

    const controls = makeEl(doc, 'div', 'tg-fleet-controls');
    const seg = makeEl(doc, 'div', 'tg-fleet-seg');
    laneAscBtn = makeEl(doc, 'button', 'tg-fleet-seg-btn', '最早优先') as HTMLButtonElement;
    laneAscBtn.type = 'button';
    laneAscBtn.setAttribute('data-tg-fleet-sort', 'asc');
    laneAscBtn.addEventListener('click', () => {
      laneSortOrder = 'asc';
      syncSwimlaneToolbarState();
      const m = computeEffectiveModel();
      if (m) renderSwimlanesBody(m);
    });

    laneDescBtn = makeEl(doc, 'button', 'tg-fleet-seg-btn', '最新优先') as HTMLButtonElement;
    laneDescBtn.type = 'button';
    laneDescBtn.setAttribute('data-tg-fleet-sort', 'desc');
    laneDescBtn.addEventListener('click', () => {
      laneSortOrder = 'desc';
      syncSwimlaneToolbarState();
      const m = computeEffectiveModel();
      if (m) renderSwimlanesBody(m);
    });
    seg.appendChild(laneAscBtn);
    seg.appendChild(laneDescBtn);
    controls.appendChild(seg);

    const searchWrap = makeEl(doc, 'div', 'tg-fleet-search-wrap');
    searchWrap.appendChild(makeIconSpan(doc, 'search', 12));
    laneSearchInput = makeEl(doc, 'input', 'tg-fleet-input') as HTMLInputElement;
    laneSearchInput.type = 'search';
    laneSearchInput.placeholder = '按成员 / 模型 / 标题筛选泳道...';
    laneSearchInput.value = laneSearchQuery;
    laneSearchInput.setAttribute('data-tg-fleet-control', 'lane-search');
    laneSearchInput.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      laneSearchQuery = String(target ? target.value : laneSearchInput?.value || '');
      const m = computeEffectiveModel();
      if (m) renderSwimlanesBody(m);
    });
    searchWrap.appendChild(laneSearchInput);
    controls.appendChild(searchWrap);

    laneQuietBtn = makeEl(doc, 'button', 'tg-fleet-pill', '收起安静泳道') as HTMLButtonElement;
    laneQuietBtn.type = 'button';
    laneQuietBtn.setAttribute('data-tg-fleet-control', 'hide-quiet');
    laneQuietBtn.addEventListener('click', () => {
      hideQuietLanes = !hideQuietLanes;
      syncSwimlaneToolbarState();
      const m = computeEffectiveModel();
      if (m) renderSwimlanesBody(m);
    });
    controls.appendChild(laneQuietBtn);

    head.appendChild(controls);
    section.appendChild(head);

    swimlaneBodyEl = makeEl(doc, 'div', 'tg-fleet-swimlanes');
    section.appendChild(swimlaneBodyEl);
    swimlaneSlot.appendChild(section);
    syncSwimlaneToolbarState();
  }

  function buildMsgsByMember(model: EffectiveModel): Map<string, FleetMessageEvent[]> {
    const msgsByMember = new Map<string, FleetMessageEvent[]>();
    for (const m of model.members) {
      msgsByMember.set(m.conversationId, []);
    }
    for (const msg of model.messages) {
      for (const m of model.members) {
        if (doesMessageMatchMember(msg, m)) {
          msgsByMember.get(m.conversationId)!.push(msg);
        }
      }
    }
    return msgsByMember;
  }

  function isSwimlaneVisible(
    lane: FleetSwimlaneSpan,
    model: EffectiveModel,
    msgsByMember: Map<string, FleetMessageEvent[]>,
    taskScope: TaskFocusScope | null = activeTaskScope
  ): boolean {
    if (focusedMemberId && lane.conversationId !== focusedMemberId) {
      return false;
    }
    if (taskScope && !taskScope.memberIds.has(lane.conversationId)) {
      return false;
    }
    const member = model.memberMap.get(lane.conversationId);
    const rawLaneMsgs = msgsByMember.get(lane.conversationId) || [];
    const laneMsgs = taskScope
      ? rawLaneMsgs.filter((m) => taskScope.messageIds.has(m.id))
      : rawLaneMsgs;
    if (hideQuietLanes && lane.status !== 'running' && laneMsgs.length === 0) {
      return false;
    }
    const q = laneSearchQuery.trim().toLowerCase();
    if (q) {
      const hay = [
        lane.agentName,
        lane.label,
        lane.conversationId,
        member?.agentName || '',
        member?.displayName || '',
        member?.modelLabel || '',
        member?.model || '',
        member?.title || ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderSwimlanesBody(model: EffectiveModel): void {
    if (!swimlaneBodyEl) return;
    clearNode(swimlaneBodyEl);
    laneRefs.clear();

    const taskScope = computeActiveTaskScope(model);
    activeTaskScope = taskScope;

    // 为每条泳道映射相关消息事件
    const msgsByMember = buildMsgsByMember(model);

    // 计算统一时间轴范围
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const lane of model.swimlanes) {
      if (lane.startMs > 0 && lane.startMs < minMs) minMs = lane.startMs;
      if (lane.endMs > 0 && lane.endMs > maxMs) maxMs = lane.endMs;
    }
    for (const msg of model.messages) {
      if (msg.tsMs > 0 && msg.tsMs < minMs) minMs = msg.tsMs;
      if (msg.tsMs > 0 && msg.tsMs > maxMs) maxMs = msg.tsMs;
    }
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
      const now = Date.now();
      minMs = now - 60_000;
      maxMs = now;
    }
    if (maxMs <= minMs) {
      maxMs = minMs + 1000;
    }
    const spanMs = maxMs - minMs;

    // 过滤与排序泳道
    const visibleLanes = model.swimlanes.filter((lane) =>
      isSwimlaneVisible(lane, model, msgsByMember, taskScope)
    );

    visibleLanes.sort((a, b) => {
      if (laneSortOrder === 'asc') {
        if (a.startMs !== b.startMs) return a.startMs - b.startMs;
        if (a.endMs !== b.endMs) return a.endMs - b.endMs;
      } else {
        if (a.startMs !== b.startMs) return b.startMs - a.startMs;
        if (a.endMs !== b.endMs) return b.endMs - a.endMs;
      }
      return a.conversationId.localeCompare(b.conversationId);
    });

    // 顶部时间刻度尺
    const axisRow = makeEl(doc, 'div', 'tg-fleet-lane-axis');
    const axisLabelText = taskScope
      ? `成员 (${visibleLanes.length}) · 已按任务聚焦`
      : `成员 (${visibleLanes.length})`;
    axisRow.appendChild(makeEl(doc, 'span', 'tg-fleet-lane-axis-label', axisLabelText));
    const axisTicks = makeEl(doc, 'div', 'tg-fleet-lane-axis-ticks');
    axisTicks.appendChild(makeEl(doc, 'span', '', formatTime(minMs)));
    axisTicks.appendChild(makeEl(doc, 'span', '', `总跨度 ${formatDuration(spanMs)}`));
    axisTicks.appendChild(makeEl(doc, 'span', '', formatTime(maxMs)));
    axisRow.appendChild(axisTicks);
    swimlaneBodyEl.appendChild(axisRow);

    if (visibleLanes.length === 0) {
      swimlaneBodyEl.appendChild(
        makeEl(doc, 'div', 'tg-fleet-inline-empty', '当前筛选条件下暂无匹配的协作泳道。')
      );
      return;
    }

    for (const lane of visibleLanes) {
      const member = model.memberMap.get(lane.conversationId);
      const rawLaneMsgs = msgsByMember.get(lane.conversationId) || [];
      const laneMsgs = taskScope
        ? rawLaneMsgs.filter((m) => taskScope.messageIds.has(m.id))
        : rawLaneMsgs;
      const isTaskOwnerLane = Boolean(taskScope && taskScope.ownerMemberId === lane.conversationId);
      const rowClasses = ['tg-fleet-lane-row'];
      if (focusedMemberId === lane.conversationId) rowClasses.push('is-focused');
      if (taskScope) rowClasses.push('tg-ctx-is-task-lane');
      if (isTaskOwnerLane) rowClasses.push('tg-ctx-is-task-owner');
      const row = makeEl(doc, 'div', rowClasses.join(' '));
      row.setAttribute('data-lane-member-id', lane.conversationId);

      const nameCol = makeEl(doc, 'div', 'tg-fleet-lane-name-col');
      const nameBtn = makeEl(doc, 'button', 'tg-fleet-lane-name-btn') as HTMLButtonElement;
      nameBtn.type = 'button';
      nameBtn.title = lane.label;
      nameBtn.appendChild(
        makeEl(doc, 'span', 'tg-fleet-lane-name', member ? memberDisplayName(member) : lane.agentName)
      );
      if (isTaskOwnerLane) {
        nameBtn.appendChild(makeEl(doc, 'span', 'tg-ctx-badge tg-ctx-badge-primary', '任务归属'));
      }
      const laneStatus = makeEl(doc, 'span', 'tg-fleet-badge');
      fillStatusBadgeDom(laneStatus, {
        isRunning: lane.status === 'running',
        killed: lane.status === 'killed'
      });
      nameBtn.appendChild(laneStatus);
      nameCol.appendChild(nameBtn);
      nameCol.appendChild(
        makeEl(doc, 'span', 'tg-fleet-lane-msg-count', `${laneMsgs.length} 条事件`)
      );

      const track = makeEl(doc, 'div', 'tg-fleet-lane-track');
      const rawLeft = ((lane.startMs - minMs) / spanMs) * 100;
      const rawWidth = ((lane.endMs - lane.startMs) / spanMs) * 100;
      const clampedLeft = Math.min(98, Math.max(0, rawLeft));
      const clampedWidth = Math.min(100 - clampedLeft, Math.max(2, rawWidth));

      const barClasses = ['tg-fleet-lane-bar'];
      if (lane.status === 'running') barClasses.push('is-running');
      else if (lane.status === 'killed') barClasses.push('is-killed');
      else barClasses.push('is-idle');

      const bar = makeEl(doc, 'div', barClasses.join(' '));
      bar.style.left = `${clampedLeft.toFixed(2)}%`;
      bar.style.width = `${clampedWidth.toFixed(2)}%`;
      bar.title = `${lane.label} | ${formatTime(lane.startMs)} - ${formatTime(lane.endMs)}`;
      track.appendChild(bar);

      for (const msg of laneMsgs) {
        const dotLeft = Math.min(99, Math.max(1, ((msg.tsMs - minMs) / spanMs) * 100));
        const dot = makeEl(
          doc,
          'button',
          `tg-fleet-lane-dot is-kind-${msg.kind} ${selectedMessageId === msg.id ? 'is-active' : ''}`.trim()
        ) as HTMLButtonElement;
        dot.type = 'button';
        dot.style.left = `${dotLeft.toFixed(2)}%`;
        dot.setAttribute('data-msg-id', msg.id);
        dot.setAttribute('aria-label', `${msg.fromName} -> ${msg.toName}: ${msg.summary}`);
        dot.title = `${formatTime(msg.tsMs)} ${msg.fromName} -> ${msg.toName}: ${msg.summary}`;
        dot.addEventListener('click', (e) => {
          e.stopPropagation();
          selectMessageFromSwimlane(msg.id);
        });
        track.appendChild(dot);
      }

      row.appendChild(nameCol);
      row.appendChild(track);

      row.addEventListener('click', (e) => {
        const tgt = e.target as HTMLElement | null;
        if (tgt && typeof tgt.closest === 'function' && tgt.closest('.tg-fleet-lane-dot')) return;
        setFocusedMember(lane.conversationId);
      });

      swimlaneBodyEl.appendChild(row);
      laneRefs.set(lane.conversationId, {
        rowEl: row,
        barEl: bar,
        statusBadgeEl: laneStatus
      });
    }
  }

  function renderSwimlanesSection(model: EffectiveModel): void {
    const isSingleQuiet = model.members.length === 1 && model.messages.length === 0;
    if (isSingleQuiet) {
      clearNode(swimlaneSlot);
      swimlaneBodyEl = null;
      laneRefs.clear();
      return;
    }
    ensureSwimlaneShell();
    renderSwimlanesBody(model);
  }

  /* --------------------------------------------------------------------------
   * 渲染：区块 3 - 协作任务（Collaborative Tasks）
   * -------------------------------------------------------------------------- */
  function ensureTasksShell(): void {
    if (tasksBodyEl && tasksSlot.firstChild) return;
    clearNode(tasksSlot);
    const section = makeEl(doc, 'section', 'tg-fleet-section');
    const head = makeEl(doc, 'div', 'tg-fleet-section-head');
    const titleWrap = makeEl(doc, 'div', 'tg-fleet-section-title-wrap');
    titleWrap.appendChild(makeIconSpan(doc, 'tasks', 14));
    titleWrap.appendChild(makeEl(doc, 'h3', 'tg-fleet-section-title', '协作任务'));
    head.appendChild(titleWrap);
    tasksToolbarEl = makeEl(doc, 'div', 'tg-fleet-controls');
    head.appendChild(tasksToolbarEl);
    section.appendChild(head);
    tasksBodyEl = makeEl(doc, 'div', 'tg-fleet-tasks');
    section.appendChild(tasksBodyEl);
    tasksSlot.appendChild(section);
  }

  function renderTasksToolbar(model: EffectiveModel): void {
    if (!tasksToolbarEl) return;
    clearNode(tasksToolbarEl);

    const focusedMember = focusedMemberId ? (model.memberMap.get(focusedMemberId) || null) : null;
    const scopedTasks = focusedMember
      ? model.tasks.filter((t) => doesTaskMatchMember(t, focusedMember, model.members))
      : model.tasks;

    const statusCounts: Record<TaskStatusFilter, number> = {
      all: scopedTasks.length,
      in_progress: 0,
      pending: 0,
      done: 0
    };
    const groups = new Set<string>();
    for (const t of scopedTasks) {
      const st = taskStatusInfo(t.status);
      statusCounts[st.filterKey] += 1;
      const g = String(t.group || '').trim() || '未分组';
      groups.add(g);
    }

    if (taskGroupFilter !== 'all' && !groups.has(taskGroupFilter)) {
      taskGroupFilter = 'all';
    }

    const statusGroup = makeEl(doc, 'div', 'tg-fleet-pill-group');
    for (const def of TASK_STATUS_FILTER_DEFS) {
      const btn = makeEl(
        doc,
        'button',
        `tg-fleet-pill ${taskStatusFilter === def.key ? 'is-active' : ''}`.trim(),
        `${def.label} ${statusCounts[def.key]}`
      ) as HTMLButtonElement;
      btn.type = 'button';
      btn.setAttribute('data-tg-task-status', def.key);
      btn.addEventListener('click', () => {
        const latest = computeEffectiveModel();
        if (!latest) return;
        taskStatusFilter = def.key;
        renderTasksToolbar(latest);
        renderTasksBody(latest);
      });
      statusGroup.appendChild(btn);
    }
    tasksToolbarEl.appendChild(statusGroup);

    if (groups.size > 1) {
      const groupPills = makeEl(doc, 'div', 'tg-fleet-pill-group');
      const allGroupBtn = makeEl(
        doc,
        'button',
        `tg-fleet-pill ${taskGroupFilter === 'all' ? 'is-active' : ''}`.trim(),
        '全部分组'
      ) as HTMLButtonElement;
      allGroupBtn.type = 'button';
      allGroupBtn.setAttribute('data-tg-task-group', 'all');
      allGroupBtn.addEventListener('click', () => {
        const latest = computeEffectiveModel();
        if (!latest) return;
        taskGroupFilter = 'all';
        renderTasksToolbar(latest);
        renderTasksBody(latest);
      });
      groupPills.appendChild(allGroupBtn);

      for (const g of groups) {
        const gBtn = makeEl(
          doc,
          'button',
          `tg-fleet-pill ${taskGroupFilter === g ? 'is-active' : ''}`.trim(),
          g
        ) as HTMLButtonElement;
        gBtn.type = 'button';
        gBtn.setAttribute('data-tg-task-group', g);
        gBtn.addEventListener('click', () => {
          const latest = computeEffectiveModel();
          if (!latest) return;
          taskGroupFilter = taskGroupFilter === g ? 'all' : g;
          renderTasksToolbar(latest);
          renderTasksBody(latest);
        });
        groupPills.appendChild(gBtn);
      }
      tasksToolbarEl.appendChild(groupPills);
    }
  }

  function renderTasksBody(model: EffectiveModel): void {
    if (!tasksBodyEl) return;
    clearNode(tasksBodyEl);

    const focusedMember = focusedMemberId ? (model.memberMap.get(focusedMemberId) || null) : null;
    const taskById = new Map<string, FleetTaskItem>(model.tasks.map((t) => [t.id, t]));
    const scopeConflicts = detectWriteScopeConflicts(model.tasks);
    const predecessorSet = selectedTaskId
      ? new Set<string>(collectPredecessorChain(selectedTaskId, taskById))
      : new Set<string>();

    const filtered = model.tasks.filter((t) => {
      if (focusedMember && !doesTaskMatchMember(t, focusedMember, model.members)) {
        return false;
      }
      const st = taskStatusInfo(t.status);
      if (taskStatusFilter !== 'all' && st.filterKey !== taskStatusFilter) {
        return false;
      }
      const groupName = String(t.group || '').trim() || '未分组';
      if (taskGroupFilter !== 'all' && groupName !== taskGroupFilter) {
        return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      tasksBodyEl.appendChild(
        makeEl(
          doc,
          'div',
          'tg-fleet-inline-empty',
          model.tasks.length === 0
            ? '当前会话暂无 Swarm 计划任务或子代理委派记录。'
            : '当前筛选条件下暂无匹配任务。'
        )
      );
      return;
    }

    // 按分组聚合展示
    const grouped = new Map<string, FleetTaskItem[]>();
    for (const t of filtered) {
      const g = String(t.group || '').trim() || '未分组';
      let arr = grouped.get(g);
      if (!arr) {
        arr = [];
        grouped.set(g, arr);
      }
      arr.push(t);
    }

    for (const [groupName, items] of grouped.entries()) {
      const groupBox = makeEl(doc, 'div', 'tg-fleet-task-group');
      groupBox.setAttribute('data-task-group', groupName);

      const groupHead = makeEl(doc, 'div', 'tg-fleet-task-group-head');
      groupHead.appendChild(makeEl(doc, 'span', 'tg-fleet-task-group-name', groupName));
      groupHead.appendChild(makeEl(doc, 'span', 'tg-fleet-badge', `${items.length} 项`));
      groupBox.appendChild(groupHead);

      for (const task of items) {
        const st = taskStatusInfo(task.status);
        const srcKind = resolveTaskSourceKind(task);
        const conflict = scopeConflicts.get(task.id) || null;
        const isSelected = selectedTaskId === task.id;
        const isDepUpstream = predecessorSet.has(task.id);
        const isTaskFocused = focusedTaskId === task.id;
        const itemClasses = ['tg-fleet-task-item'];
        if (isSelected) itemClasses.push('is-selected');
        if (isDepUpstream) itemClasses.push('is-dep-upstream');
        if (isTaskFocused) itemClasses.push('tg-ctx-is-task-focused');
        if (conflict) itemClasses.push('tg-ctx-task-has-conflict');

        const card = makeEl(doc, 'div', itemClasses.join(' '));
        card.setAttribute('data-task-id', task.id);

        const topRow = makeEl(doc, 'div', 'tg-fleet-task-top');
        const titleGroup = makeEl(doc, 'div', 'tg-fleet-task-title-wrap');
        titleGroup.appendChild(makeEl(doc, 'span', 'tg-fleet-task-title', task.title || task.id));
        titleGroup.appendChild(makeEl(doc, 'span', 'tg-fleet-mono tg-fleet-task-id', task.id));
        const srcBadge = makeEl(
          doc,
          'span',
          `tg-ctx-badge ${srcKind === 'delegation' ? 'tg-ctx-task-source-delegation' : 'tg-ctx-task-source-swarm'}`,
          taskSourceLabel(srcKind)
        );
        srcBadge.setAttribute('data-tg-task-source', srcKind);
        titleGroup.appendChild(srcBadge);

        const taskStep = parseStepIndex(task.stepIndex);
        if (taskStep !== null) {
          const stepBadge = makeEl(
            doc,
            'span',
            'tg-ctx-badge tg-ctx-mono tg-ctx-task-step',
            `#${taskStep}`
          );
          stepBadge.setAttribute('data-tg-task-step', String(taskStep));
          titleGroup.appendChild(stepBadge);
        }

        if (isDepUpstream) {
          titleGroup.appendChild(makeEl(doc, 'span', 'tg-fleet-badge is-dep', '前置依赖'));
        }
        if (conflict) {
          const previewPaths = conflict.paths.slice(0, 2).join(', ');
          const suffix = conflict.paths.length > 2 ? ` 等 ${conflict.paths.length} 项` : '';
          const conflictBadge = makeEl(
            doc,
            'span',
            'tg-ctx-badge tg-ctx-badge-warn tg-ctx-task-conflict',
            `写入范围重叠: ${previewPaths}${suffix}`
          );
          conflictBadge.setAttribute('data-tg-task-conflict', 'true');
          conflictBadge.title = `与任务 ${conflict.peerTaskIds.join(', ')} 存在写入范围重叠：${conflict.paths.join(', ')}`;
          titleGroup.appendChild(conflictBadge);
        }
        topRow.appendChild(titleGroup);
        topRow.appendChild(makeEl(doc, 'span', `tg-fleet-badge ${st.badgeCls}`, st.label));
        card.appendChild(topRow);

        const metaRow = makeEl(doc, 'div', 'tg-fleet-task-meta');
        const matchedOwner = findMemberByOwnerOrId(task.owner, model.members);
        if (matchedOwner) {
          const ownerBtn = makeEl(
            doc,
            'button',
            'tg-fleet-owner-btn',
            `归属：${task.owner || memberDisplayName(matchedOwner)}`
          ) as HTMLButtonElement;
          ownerBtn.type = 'button';
          ownerBtn.setAttribute('data-tg-fleet-action', 'focus-owner');
          ownerBtn.setAttribute('data-owner-id', matchedOwner.conversationId);
          ownerBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            setFocusedMember(matchedOwner.conversationId);
          });
          metaRow.appendChild(ownerBtn);
        } else {
          metaRow.appendChild(makeEl(doc, 'span', 'tg-fleet-badge', `归属：${task.owner || '未指派'}`));
        }
        metaRow.appendChild(makeEl(doc, 'span', 'tg-fleet-badge', groupName));

        const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
        if (deps.length > 0) {
          const depsWrap = makeEl(doc, 'span', 'tg-fleet-task-deps');
          depsWrap.appendChild(makeEl(doc, 'span', '', '依赖：'));
          for (const depId of deps) {
            const depTask = taskById.get(depId);
            const depText = depTask ? `${depId} (${depTask.title})` : depId;
            depsWrap.appendChild(makeEl(doc, 'span', 'tg-fleet-dep-chip', depText));
          }
          metaRow.appendChild(depsWrap);
        }

        const focusTaskBtn = makeEl(
          doc,
          'button',
          `tg-ctx-btn tg-ctx-btn-sm tg-ctx-task-focus-btn ${isTaskFocused ? 'tg-ctx-is-active' : ''}`.trim(),
          isTaskFocused ? '取消聚焦泳道' : '按此任务聚焦泳道'
        ) as HTMLButtonElement;
        focusTaskBtn.type = 'button';
        focusTaskBtn.setAttribute('data-tg-fleet-action', 'focus-task');
        focusTaskBtn.setAttribute('data-task-id', task.id);
        focusTaskBtn.setAttribute('aria-pressed', isTaskFocused ? 'true' : 'false');
        focusTaskBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          setFocusedTask(task.id);
        });
        metaRow.appendChild(focusTaskBtn);
        card.appendChild(metaRow);

        const scopes = Array.isArray(task.writeScopes)
          ? task.writeScopes.map((s) => String(s || '').trim()).filter(Boolean)
          : [];
        if (scopes.length > 0) {
          const scopesRow = makeEl(doc, 'div', 'tg-ctx-task-scopes');
          scopesRow.setAttribute('data-tg-task-scopes', task.id);
          scopesRow.appendChild(makeEl(doc, 'span', 'tg-ctx-task-scopes-label', '写入范围：'));
          for (const sc of scopes) {
            const isHit = Boolean(conflict && conflict.matchedScopes.has(sc));
            const pill = makeEl(
              doc,
              'span',
              `tg-ctx-scope-pill tg-ctx-mono ${isHit ? 'tg-ctx-is-conflict' : ''}`.trim(),
              sc
            );
            pill.setAttribute('data-tg-scope-path', sc);
            scopesRow.appendChild(pill);
          }
          card.appendChild(scopesRow);
        }

        if (isSelected) {
          const detailBox = makeEl(doc, 'div', 'tg-fleet-task-detail');
          detailBox.appendChild(
            makeEl(doc, 'div', 'tg-fleet-task-detail-body', task.detail || '暂无补充任务描述。')
          );
          if (predecessorSet.size > 0) {
            const chainLabels = [...predecessorSet].map((pid) => {
              const p = taskById.get(pid);
              return p ? `${pid} (${p.title})` : pid;
            });
            detailBox.appendChild(
              makeEl(doc, 'div', 'tg-fleet-task-chain', `前置依赖链：${chainLabels.join(' -> ')}`)
            );
          }
          card.appendChild(detailBox);
        }

        card.addEventListener('click', (e) => {
          const tgt = e.target as HTMLElement | null;
          if (tgt && typeof tgt.closest === 'function' && tgt.closest('button')) return;
          const latest = computeEffectiveModel();
          if (!latest) return;
          selectedTaskId = selectedTaskId === task.id ? '' : task.id;
          renderTasksBody(latest);
        });

        groupBox.appendChild(card);
      }

      tasksBodyEl.appendChild(groupBox);
    }
  }

  function renderTasksSection(model: EffectiveModel): void {
    const isSingleQuiet = model.members.length === 1 && model.tasks.length === 0;
    if (isSingleQuiet) {
      clearNode(tasksSlot);
      tasksToolbarEl = null;
      tasksBodyEl = null;
      return;
    }
    ensureTasksShell();
    renderTasksToolbar(model);
    renderTasksBody(model);
  }

  /* --------------------------------------------------------------------------
   * 渲染：区块 4 - 事件检查（Event Inspector）
   * -------------------------------------------------------------------------- */
  function selectMessageFromSwimlane(msgId: string): void {
    const model = computeEffectiveModel();
    if (!model) return;
    const msg = model.messages.find((m) => m.id === msgId);
    if (!msg) return;
    selectedMessageId = msgId;
    if (msgTypeFilter !== 'all' && msgTypeFilter !== msg.kind) {
      msgTypeFilter = 'all';
    }
    renderSwimlanesBody(model);
    renderInspectorPills(model);
    renderInspectorBody(model);
  }

  function ensureInspectorShell(): void {
    if (inspectorBodyEl && inspectorSlot.firstChild) return;
    clearNode(inspectorSlot);
    const section = makeEl(doc, 'section', 'tg-fleet-section');
    const head = makeEl(doc, 'div', 'tg-fleet-section-head');
    const titleWrap = makeEl(doc, 'div', 'tg-fleet-section-title-wrap');
    titleWrap.appendChild(makeIconSpan(doc, 'inspector', 14));
    titleWrap.appendChild(makeEl(doc, 'h3', 'tg-fleet-section-title', '事件检查'));
    head.appendChild(titleWrap);

    const controls = makeEl(doc, 'div', 'tg-fleet-controls');
    inspectorPillsEl = makeEl(doc, 'div', 'tg-fleet-pill-group');
    controls.appendChild(inspectorPillsEl);

    const searchWrap = makeEl(doc, 'div', 'tg-fleet-search-wrap');
    searchWrap.appendChild(makeIconSpan(doc, 'search', 12));
    msgSearchInput = makeEl(doc, 'input', 'tg-fleet-input') as HTMLInputElement;
    msgSearchInput.type = 'search';
    msgSearchInput.placeholder = '检索发送方 / 接收方 / 摘要...';
    msgSearchInput.value = msgSearchQuery;
    msgSearchInput.setAttribute('data-tg-fleet-control', 'msg-search');
    msgSearchInput.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      msgSearchQuery = String(target ? target.value : msgSearchInput?.value || '');
      const m = computeEffectiveModel();
      if (m) renderInspectorBody(m);
    });
    searchWrap.appendChild(msgSearchInput);
    controls.appendChild(searchWrap);

    head.appendChild(controls);
    section.appendChild(head);

    inspectorBodyEl = makeEl(doc, 'div', 'tg-fleet-inspector-layout');
    section.appendChild(inspectorBodyEl);
    inspectorSlot.appendChild(section);
  }

  function renderInspectorPills(model: EffectiveModel): void {
    if (!inspectorPillsEl) return;
    clearNode(inspectorPillsEl);

    const focusedMember = focusedMemberId ? (model.memberMap.get(focusedMemberId) || null) : null;
    const scopedMsgs = focusedMember
      ? model.messages.filter((msg) => doesMessageMatchMember(msg, focusedMember))
      : model.messages;

    const counts: Record<MessageFilterKind, number> = {
      all: scopedMsgs.length,
      swarm_add: 0,
      swarm_post: 0,
      invoke_subagent: 0,
      send_message: 0,
      status: 0
    };
    for (const msg of scopedMsgs) {
      if (counts[msg.kind] !== undefined) counts[msg.kind] += 1;
    }

    for (const def of MESSAGE_KIND_DEFS) {
      const btn = makeEl(
        doc,
        'button',
        `tg-fleet-pill ${msgTypeFilter === def.key ? 'is-active' : ''}`.trim(),
        `${def.label} ${counts[def.key]}`
      ) as HTMLButtonElement;
      btn.type = 'button';
      btn.setAttribute('data-tg-msg-kind', def.key);
      btn.addEventListener('click', () => {
        const latest = computeEffectiveModel();
        if (!latest) return;
        msgTypeFilter = def.key;
        renderInspectorPills(latest);
        renderInspectorBody(latest);
      });
      inspectorPillsEl.appendChild(btn);
    }
  }

  function buildParticipantActions(
    model: EffectiveModel,
    msg: FleetMessageEvent
  ): HTMLElement | null {
    const participants: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    const addParticipant = (rawId: string, rawName: string) => {
      const cleanId = String(rawId || '').trim();
      if (!cleanId || seen.has(cleanId)) return;
      seen.add(cleanId);
      const member = model.memberMap.get(cleanId);
      participants.push({
        id: cleanId,
        label: member ? memberDisplayName(member) : (rawName || cleanId)
      });
    };

    addParticipant(msg.fromId, msg.fromName);
    addParticipant(msg.toId, msg.toName);
    if (participants.length === 0) return null;

    const wrap = makeEl(doc, 'div', 'tg-fleet-detail-participants');
    for (const p of participants) {
      const row = makeEl(doc, 'div', 'tg-fleet-detail-participant');
      row.appendChild(makeEl(doc, 'span', 'tg-fleet-detail-part-name', p.label));
      const btns = makeEl(doc, 'div', 'tg-fleet-actions');
      const isCurrent = p.id === currentConvId;

      const previewBtn = makeEl(doc, 'button', 'tg-fleet-btn tg-fleet-btn-sm') as HTMLButtonElement;
      previewBtn.type = 'button';
      previewBtn.setAttribute('data-tg-fleet-action', 'inspector-preview');
      previewBtn.setAttribute('data-target-id', p.id);
      previewBtn.disabled = typeof options.onOpenPreview !== 'function';
      previewBtn.appendChild(makeIconSpan(doc, 'preview', 12));
      previewBtn.appendChild(makeEl(doc, 'span', '', '停靠预览'));
      previewBtn.addEventListener('click', () => {
        options.onOpenPreview?.({
          kind: 'agent',
          title: p.label,
          conversationId: currentConvId,
          targetConversationId: p.id
        });
      });

      const jumpBtn = makeEl(
        doc,
        'button',
        `tg-fleet-btn tg-fleet-btn-sm ${isCurrent ? '' : 'tg-fleet-btn-primary'}`.trim()
      ) as HTMLButtonElement;
      jumpBtn.type = 'button';
      jumpBtn.setAttribute('data-tg-fleet-action', 'inspector-jump');
      jumpBtn.setAttribute('data-target-id', p.id);
      jumpBtn.disabled = isCurrent || typeof options.onNavigateConversation !== 'function';
      jumpBtn.appendChild(makeIconSpan(doc, 'jump', 12));
      jumpBtn.appendChild(makeEl(doc, 'span', '', isCurrent ? '当前会话' : '跳转会话'));
      jumpBtn.addEventListener('click', () => {
        if (isCurrent) return;
        options.onNavigateConversation?.(p.id);
      });

      btns.appendChild(previewBtn);
      btns.appendChild(jumpBtn);
      row.appendChild(btns);
      wrap.appendChild(row);
    }
    return wrap;
  }

  function renderInspectorBody(model: EffectiveModel): void {
    if (!inspectorBodyEl) return;
    clearNode(inspectorBodyEl);

    const focusedMember = focusedMemberId ? (model.memberMap.get(focusedMemberId) || null) : null;
    const q = msgSearchQuery.trim().toLowerCase();

    const filtered = model.messages.filter((msg) => {
      if (focusedMember && !doesMessageMatchMember(msg, focusedMember)) return false;
      if (msgTypeFilter !== 'all' && msg.kind !== msgTypeFilter) return false;
      if (q) {
        const hay = [
          msg.fromName,
          msg.toName,
          msg.fromId,
          msg.toId,
          msg.kind,
          msg.summary,
          msg.stepIndex !== null ? `#${msg.stepIndex}` : ''
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      inspectorBodyEl.classList.remove('is-split');
      inspectorBodyEl.appendChild(
        makeEl(
          doc,
          'div',
          'tg-fleet-inline-empty',
          model.messages.length === 0
            ? '当前会话家族暂未捕获跨 Agent 通信或派生事件。'
            : '当前筛选条件下暂无匹配的事件记录。'
        )
      );
      return;
    }

    const listEl = makeEl(doc, 'div', 'tg-fleet-messages');
    let selectedMsg: FleetMessageEvent | null = null;

    for (const msg of filtered) {
      const kindInfo = messageKindInfo(msg.kind);
      const isSelected = selectedMessageId === msg.id;
      if (isSelected) selectedMsg = msg;

      const row = makeEl(
        doc,
        'div',
        `tg-fleet-msg-item ${isSelected ? 'is-selected' : ''}`.trim()
      );
      row.setAttribute('data-msg-id', msg.id);
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');

      const top = makeEl(doc, 'div', 'tg-fleet-msg-top');
      const leftMeta = makeEl(doc, 'div', 'tg-fleet-msg-meta');
      leftMeta.appendChild(makeEl(doc, 'span', 'tg-fleet-mono tg-fleet-msg-time', formatTime(msg.tsMs)));
      leftMeta.appendChild(makeEl(doc, 'span', `tg-fleet-badge ${kindInfo.cls}`, kindInfo.label));
      leftMeta.appendChild(
        makeEl(
          doc,
          'span',
          'tg-fleet-msg-route',
          `${msg.fromName || msg.fromId || '--'} -> ${msg.toName || msg.toId || 'board'}`
        )
      );
      top.appendChild(leftMeta);

      if (msg.stepIndex !== null && msg.stepIndex !== undefined) {
        top.appendChild(makeEl(doc, 'span', 'tg-fleet-badge tg-fleet-mono', `#${msg.stepIndex}`));
      }
      row.appendChild(top);
      row.appendChild(makeEl(doc, 'div', 'tg-fleet-msg-summary', msg.summary || ''));

      row.addEventListener('click', () => {
        const latest = computeEffectiveModel();
        if (!latest) return;
        selectedMessageId = selectedMessageId === msg.id ? '' : msg.id;
        renderSwimlanesBody(latest);
        renderInspectorBody(latest);
      });
      row.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const latest = computeEffectiveModel();
          if (!latest) return;
          selectedMessageId = selectedMessageId === msg.id ? '' : msg.id;
          renderSwimlanesBody(latest);
          renderInspectorBody(latest);
        }
      });

      listEl.appendChild(row);
    }

    inspectorBodyEl.classList.toggle('is-split', Boolean(selectedMsg));
    inspectorBodyEl.appendChild(listEl);

    if (selectedMsg) {
      const kindInfo = messageKindInfo(selectedMsg.kind);
      const detail = makeEl(doc, 'div', 'tg-fleet-inspector-detail');
      detail.setAttribute('data-selected-msg-id', selectedMsg.id);

      const dHead = makeEl(doc, 'div', 'tg-fleet-detail-head');
      dHead.appendChild(makeEl(doc, 'div', 'tg-fleet-detail-title', '事件明细'));
      const closeBtn = makeEl(doc, 'button', 'tg-fleet-btn tg-fleet-btn-sm') as HTMLButtonElement;
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', '收起事件明细');
      closeBtn.appendChild(makeIconSpan(doc, 'close', 12));
      closeBtn.addEventListener('click', () => {
        const latest = computeEffectiveModel();
        if (!latest) return;
        selectedMessageId = '';
        renderSwimlanesBody(latest);
        renderInspectorBody(latest);
      });
      dHead.appendChild(closeBtn);
      detail.appendChild(dHead);

      const grid = makeEl(doc, 'div', 'tg-fleet-detail-grid');
      const kvRows: Array<[string, string]> = [
        ['时间', formatDateTime(selectedMsg.tsMs)],
        ['类型', `${kindInfo.label} (${selectedMsg.kind})`],
        [
          '来源会话与步骤号',
          `${selectedMsg.fromId || '--'}` +
            (selectedMsg.stepIndex !== null && selectedMsg.stepIndex !== undefined
              ? ` · 步骤 #${selectedMsg.stepIndex}`
              : '')
        ],
        [
          '发送方 -> 接收方',
          `${selectedMsg.fromName || selectedMsg.fromId || '--'} -> ${selectedMsg.toName || selectedMsg.toId || 'board'}`
        ]
      ];
      for (const [k, v] of kvRows) {
        const cell = makeEl(doc, 'div', 'tg-fleet-detail-cell');
        cell.appendChild(makeEl(doc, 'div', 'tg-fleet-detail-label', k));
        cell.appendChild(makeEl(doc, 'div', 'tg-fleet-detail-val', v));
        grid.appendChild(cell);
      }
      detail.appendChild(grid);

      const summaryBlock = makeEl(doc, 'div', 'tg-fleet-detail-summary');
      summaryBlock.appendChild(makeEl(doc, 'div', 'tg-fleet-detail-label', '完整摘要'));
      summaryBlock.appendChild(makeEl(doc, 'div', 'tg-fleet-detail-text', selectedMsg.summary || '--'));
      detail.appendChild(summaryBlock);

      const partActions = buildParticipantActions(model, selectedMsg);
      if (partActions) {
        detail.appendChild(partActions);
      }
      inspectorBodyEl.appendChild(detail);
    }
  }

  function renderInspectorSection(model: EffectiveModel): void {
    const isSingleQuiet = model.members.length === 1 && model.messages.length === 0;
    if (isSingleQuiet) {
      clearNode(inspectorSlot);
      inspectorPillsEl = null;
      msgSearchInput = null;
      inspectorBodyEl = null;
      return;
    }
    ensureInspectorShell();
    renderInspectorPills(model);
    renderInspectorBody(model);
  }

  /* --------------------------------------------------------------------------
   * 主渲染与原地实时更新
   * -------------------------------------------------------------------------- */
  function clearAllContentSlots(): void {
    detachGeometryObservers();
    clearNode(blueprintSlot);
    clearNode(networkSlot);
    clearNode(singleNoticeSlot);
    clearNode(swimlaneSlot);
    clearNode(tasksSlot);
    clearNode(inspectorSlot);
    cardRefs.clear();
    laneRefs.clear();
    edgeRefs.length = 0;
    activeTreeEl = null;
    activeEdgeSvg = null;
    inlineInspectorSlot = null;
    activeMemberMap.clear();
    activeChildrenById.clear();
    activeParentById.clear();
    activeEdges = [];
    activeTiers = [];
    activeTaskScope = null;
    swimlaneBodyEl = null;
    laneAscBtn = null;
    laneDescBtn = null;
    laneSearchInput = null;
    laneQuietBtn = null;
    tasksToolbarEl = null;
    tasksBodyEl = null;
    inspectorPillsEl = null;
    msgSearchInput = null;
    inspectorBodyEl = null;
  }

  function renderFull(): void {
    if (unmounted) return;
    const model = computeEffectiveModel();

    if (!model || model.members.length === 0) {
      focusedMemberId = '';
      inlineInspectorCollapsed = false;
      lastInlineInspectorMemberId = '';
      inlineSectionStates.clear();
      focusedTaskId = '';
      selectedTaskId = '';
      selectedMessageId = '';
      activeTaskScope = null;
    } else {
      if (focusedMemberId && !model.memberMap.has(focusedMemberId)) {
        focusedMemberId = '';
        inlineInspectorCollapsed = false;
        lastInlineInspectorMemberId = '';
        inlineSectionStates.clear();
      }
      if (focusedTaskId && !model.tasks.some((t) => t.id === focusedTaskId)) {
        focusedTaskId = '';
      }
      if (selectedTaskId && !model.tasks.some((t) => t.id === selectedTaskId)) {
        selectedTaskId = '';
      }
      if (selectedMessageId && !model.messages.some((m) => m.id === selectedMessageId)) {
        selectedMessageId = '';
      }
      activeTaskScope = computeActiveTaskScope(model);
    }

    renderHeader(model);
    renderWarnBanner();

    if (!currentConvId) {
      clearAllContentSlots();
      renderStateScreen('empty', '未关联会话', '当前页面未处于有效会话路径下，请先打开或切换到任意对话。');
      return;
    }

    if (loading && !data) {
      clearAllContentSlots();
      renderStateScreen('loading', '正在聚合多 Agent 编队...', '正在读取家族成员会话、Swarm 计划与跨 Agent 协作事件流。');
      return;
    }

    if (errorText && !data) {
      clearAllContentSlots();
      renderStateScreen('error', '编队数据加载失败', errorText);
      return;
    }

    if (!model || model.members.length === 0) {
      clearAllContentSlots();
      renderStateScreen('empty', '当前会话暂无编队记录', '本地尚未发现该会话的家族成员记录，请等待首轮响应后重试。');
      return;
    }

    clearNode(stateSlot);

    activeMemberMap = model.memberMap;
    activeChildrenById = model.childrenById;
    activeParentById = model.parentById;
    activeEdges = model.edges;

    renderBlueprintSection();
    renderNetworkSection(model);
    renderSingleSessionNotice(model);
    renderSwimlanesSection(model);
    renderTasksSection(model);
    cockpitMain.classList.toggle(
      'is-single-col',
      swimlaneSlot.childNodes.length === 0 && tasksSlot.childNodes.length === 0
    );
    renderInspectorSection(model);
  }

  function applyLiveUpdateInPlace(model: EffectiveModel): void {
    // 1. 刷新顶部汇总 KPI
    if (summaryRefs) {
      summaryRefs.totalEl.textContent = String(model.summary.totalMembers);
      summaryRefs.runningValEl.textContent = String(model.summary.runningCount);
      summaryRefs.runningPulseEl.hidden = model.summary.runningCount <= 0;
      summaryRefs.runningWrapEl.classList.toggle('is-running', model.summary.runningCount > 0);
      summaryRefs.idleKilledEl.textContent = `${model.summary.idleCount} / ${model.summary.killedCount}`;
    }

    // 2. 原地刷新成员卡片脉冲点、状态徽标与步数
    for (const member of model.members) {
      const ref = cardRefs.get(member.conversationId);
      if (!ref) continue;
      const st = memberStatusInfo(member);
      ref.cardEl.classList.toggle('is-running', st.key === 'running');
      ref.cardEl.classList.toggle('is-killed', st.key === 'killed');
      fillStatusBadgeDom(ref.statusBadgeEl, member);
      ref.stepsEl.textContent = `步数：${String(member.stepsCount || 0)}`;
    }

    if (focusedMemberId && !inlineInspectorCollapsed) {
      renderInlineInspector(model);
    }

    // 3. 原地刷新泳道状态条与状态徽标
    const taskScope = computeActiveTaskScope(model);
    activeTaskScope = taskScope;
    if (hideQuietLanes && swimlaneBodyEl) {
      const msgsByMember = buildMsgsByMember(model);
      const expectedIds = new Set<string>();
      for (const lane of model.swimlanes) {
        if (isSwimlaneVisible(lane, model, msgsByMember, taskScope)) {
          expectedIds.add(lane.conversationId);
        }
      }
      const needRebuild =
        expectedIds.size !== laneRefs.size ||
        Array.from(expectedIds).some((id) => !laneRefs.has(id));
      if (needRebuild) {
        renderSwimlanesBody(model);
        return;
      }
    }

    for (const lane of model.swimlanes) {
      const lRef = laneRefs.get(lane.conversationId);
      if (!lRef) continue;
      lRef.barEl.classList.toggle('is-running', lane.status === 'running');
      lRef.barEl.classList.toggle('is-killed', lane.status === 'killed');
      lRef.barEl.classList.toggle('is-idle', lane.status === 'idle');
      fillStatusBadgeDom(lRef.statusBadgeEl, {
        isRunning: lane.status === 'running',
        killed: lane.status === 'killed'
      });
    }
  }

  /* --------------------------------------------------------------------------
   * 对外生命周期方法
   * -------------------------------------------------------------------------- */
  async function refresh(opts?: { forceRefresh?: boolean }): Promise<void> {
    if (unmounted) return;
    if (!currentConvId) {
      requestSeq += 1;
      data = null;
      errorText = '';
      warnText = '';
      loading = false;
      refreshing = false;
      emitBadgeUpdate(null);
      renderFull();
      return;
    }

    const seq = ++requestSeq;
    const targetConv = currentConvId;
    if (!data) {
      loading = true;
    } else {
      refreshing = true;
    }
    errorText = '';
    warnText = '';
    renderFull();

    try {
      const res = await options.callHost('insights.fleet', {
        conversationId: targetConv,
        forceRefresh: Boolean(opts?.forceRefresh)
      }) as InsightsFleetResponse;
      if (unmounted || seq !== requestSeq || targetConv !== currentConvId) return;

      data = res && typeof res === 'object' ? res : null;
      loading = false;
      refreshing = false;
      errorText = '';
      warnText = '';

      const model = computeEffectiveModel();
      emitBadgeUpdate(model);
      renderFull();
    } catch (err: unknown) {
      if (unmounted || seq !== requestSeq || targetConv !== currentConvId) return;
      loading = false;
      refreshing = false;
      const msg = err instanceof Error ? err.message : '读取编队数据失败';
      if (data) {
        warnText = msg;
      } else {
        errorText = msg;
        emitBadgeUpdate(null);
      }
      renderFull();
    }
  }

  function setConversation(conversationId: string): void {
    if (unmounted) return;
    const nextId = String(conversationId || '').trim();
    if (nextId === currentConvId && data) return;
    currentConvId = nextId;
    data = null;
    errorText = '';
    warnText = '';
    focusedMemberId = '';
    inlineInspectorCollapsed = false;
    lastInlineInspectorMemberId = '';
    inlineSectionStates.clear();
    focusedTaskId = '';
    hoveredMemberId = '';
    selectedTaskId = '';
    selectedMessageId = '';
    activeTaskScope = null;
    taskGroupFilter = 'all';
    taskStatusFilter = 'all';
    msgTypeFilter = 'all';
    laneSortOrder = 'asc';
    laneSearchQuery = '';
    hideQuietLanes = false;
    msgSearchQuery = '';
    liveById.clear();
    void refresh();
  }

  function notifyLiveUpdate(live: FleetLiveUpdatePayload): void {
    if (unmounted) return;
    const normalized = normalizeLiveInputToMap(live, liveById);
    liveById = normalized.nextMap;

    const model = computeEffectiveModel();
    if (!model) {
      emitBadgeUpdate(null);
      return;
    }

    emitBadgeUpdate(model);

    // 若家族成员数量或 ID 集合有新增变化，完整重建一次视图；否则原地零闪烁刷新
    const topologyChanged =
      model.members.length !== cardRefs.size ||
      model.members.some((m) => !cardRefs.has(m.conversationId));

    if (topologyChanged) {
      renderFull();
      return;
    }

    applyLiveUpdateInPlace(model);
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;
    requestSeq += 1;
    detachGeometryObservers();
    cardRefs.clear();
    laneRefs.clear();
    edgeRefs.length = 0;
    liveById.clear();
    inlineSectionStates.clear();
    summaryRefs = null;
    activeTreeEl = null;
    activeEdgeSvg = null;
    inlineInspectorSlot = null;
    activeTaskScope = null;
    activeMemberMap.clear();
    activeChildrenById.clear();
    activeParentById.clear();
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
    clearNode(root);
  }

  renderFull();
  void refresh();

  return {
    refresh,
    setConversation,
    notifyLiveUpdate,
    rerender() {
      if (!unmounted) renderFull();
    },
    unmount
  };
}
