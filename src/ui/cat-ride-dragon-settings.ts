/**
 * 猫猫骑龙（cat-ride-dragon）设置卡片交互控制器
 * - 纯 DOM API 构建（createElement / textContent / append），零动态 HTML 字符串注入，零 emoji
 * - 完整实现 Doctor 异步探活与 Runs 只读列表的 4 态机（Normal / Loading / Empty / Error）、160ms 防闪烁加载延迟、递增 seq 竞态保护与 L3 非阻塞轻 Toast
 */

import type {
  CatRideDragonDoctorResponse,
  CatRideDragonProxyMode,
  CatRideDragonReasoningEffort,
  CatRideDragonRunItem,
  CatRideDragonRunsResponse,
  CatRideDragonSandbox,
  CatRideDragonSettings,
  CatRideDragonWorkspaceMode
} from './insights-types';

export const DEFAULT_CAT_RIDE_DRAGON_SETTINGS: CatRideDragonSettings = {
  schemaVersion: 1,
  enabled: false,
  autoInjectEnabled: false,
  stopGuardEnabled: true,
  adapter: 'codex-exec',
  codexPath: 'codex',
  defaultModel: '',
  defaultReasoningEffort: '',
  proxyMode: 'inherit_system',
  defaultSandbox: 'workspace-write',
  defaultWorkspaceMode: 'in-place',
  disableCodexMcp: true,
  autoDeleteThreadOnClose: false,
  extraDenyReadGlobs: [],
  timeoutSec: 900,
  maxRounds: 3,
  maxDiffFiles: 25,
  maxDiffLines: 1500,
  runHygieneAudit: true,
  syncBlueprint: false
};

const LOADING_DELAY_MS = 160;
const TOAST_AUTO_HIDE_MS = 2800;

const VALID_EFFORTS = new Set<string>(['', 'low', 'medium', 'high', 'xhigh']);
const VALID_PROXY_MODES = new Set<string>(['inherit_system', 'none']);
const VALID_SANDBOXES = new Set<string>(['workspace-write', 'read-only']);
const VALID_WORKSPACE_MODES = new Set<string>(['in-place', 'worktree', 'patch-only']);

export const RUN_STATUS_META: Record<string, { label: string; tagClass: string }> = {
  CONTRACT_FROZEN: { label: '契约冻结', tagClass: 'act-overwrite' },
  SNAPSHOTTED: { label: '已快照', tagClass: 'act-overwrite' },
  RUNNING: { label: '执行中', tagClass: 'act-inject' },
  AUDITED: { label: '已审计', tagClass: 'act-overwrite' },
  PATCH_READY: { label: '补丁待应用', tagClass: 'act-inject' },
  APPLIED: { label: '已写回', tagClass: 'act-inject' },
  IN_REVIEW: { label: '待审查', tagClass: 'act-inject' },
  REVISION_REQUESTED: { label: '待返修', tagClass: 'act-force_ask' },
  SCOPE_VIOLATION: { label: '越界拦截', tagClass: 'act-deny' },
  SCOPE_REVERTED: { label: '越界已回退', tagClass: 'act-force_ask' },
  APPROVED: { label: '已批准', tagClass: 'act-updated' },
  ROLLED_BACK: { label: '已回滚', tagClass: 'act-rolled-back' },
  ESCALATED: { label: '已升级人工', tagClass: 'act-force_ask' },
  FAILED: { label: '执行失败', tagClass: 'act-failed' }
};

export interface CatRideDragonControllerOptions {
  shadowRoot: ShadowRoot;
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
  copyText: (text: string) => Promise<boolean>;
  onStatus?: (message: string, isError?: boolean) => void;
  onSyncDisabledArea?: () => void;
  onScheduleSave?: (delayMs?: number, forceSync?: boolean) => void;
}

export interface CatRideDragonController {
  populate: (rawCrd: Partial<CatRideDragonSettings> | undefined | null) => void;
  collect: (curCrd?: Partial<CatRideDragonSettings> | null) => CatRideDragonSettings;
  syncNumericFields: (rawCrd: Partial<CatRideDragonSettings> | undefined | null, forceAll?: boolean) => void;
  resetToDefaults: () => void;
  ensureRunsLoaded: () => void;
  refreshRuns: (force?: boolean) => Promise<void>;
  cancelRuns: () => void;
  runDoctor: () => Promise<void>;
  dispose: () => void;
}

function sanitizeEffort(raw: unknown): CatRideDragonReasoningEffort {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (VALID_EFFORTS.has(s) ? s : '') as CatRideDragonReasoningEffort;
}

function sanitizeProxyMode(raw: unknown): CatRideDragonProxyMode {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_PROXY_MODES.has(s) ? s : 'inherit_system') as CatRideDragonProxyMode;
}

function sanitizeSandbox(raw: unknown): CatRideDragonSandbox {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_SANDBOXES.has(s) ? s : 'workspace-write') as CatRideDragonSandbox;
}

function sanitizeWorkspaceMode(raw: unknown): CatRideDragonWorkspaceMode {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_WORKSPACE_MODES.has(s) ? s : 'in-place') as CatRideDragonWorkspaceMode;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

function parseGlobsText(rawText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.length > 256 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

export function formatDurationMs(ms: number): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(Math.round(sec) / 60);
  const remSec = Math.round(sec) % 60;
  return `${mins}m ${remSec}s`;
}

function formatIsoShort(iso: string): string {
  const raw = String(iso || '').trim();
  if (!raw) return '-';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw.slice(0, 16);
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getLoginLabel(status: string): { text: string; tagClass: string } {
  if (status === 'logged_in') return { text: '已登录', tagClass: 'act-updated' };
  if (status === 'not_logged_in') return { text: '未登录', tagClass: 'act-deny' };
  return { text: '状态未知', tagClass: 'act-inject' };
}

export function createCatRideDragonController(options: CatRideDragonControllerOptions): CatRideDragonController {
  const { shadowRoot, callHost, copyText, onStatus, onSyncDisabledArea, onScheduleSave } = options;

  let disposed = false;
  let doctorSeq = 0;
  let doctorLoadingTimer: number | null = null;
  let doctorInFlight = false;
  let runsSeq = 0;
  let runsLoadingTimer: number | null = null;
  let runsLoadedOnce = false;
  let lastTotalAll = 0;
  let toastTimer: number | null = null;

  const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    shadowRoot.getElementById(id) as T | null;

  function clearDoctorTimer() {
    if (doctorLoadingTimer !== null) {
      window.clearTimeout(doctorLoadingTimer);
      doctorLoadingTimer = null;
    }
  }

  function clearRunsTimer() {
    if (runsLoadingTimer !== null) {
      window.clearTimeout(runsLoadingTimer);
      runsLoadingTimer = null;
    }
  }

  function clearToastTimer() {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function showToast(message: string, isError = false) {
    if (disposed) return;
    clearToastTimer();
    const region = byId('crd-runs-feedback');
    if (region) {
      region.textContent = message;
      region.classList.toggle('is-error', isError);
      region.classList.toggle('is-success', !isError);
      region.removeAttribute('hidden');
      toastTimer = window.setTimeout(() => {
        toastTimer = null;
        if (!disposed) {
          region.setAttribute('hidden', '');
          region.textContent = '';
        }
      }, TOAST_AUTO_HIDE_MS);
    }
    onStatus?.(message, isError);
  }

  async function copyWithToast(text: string, label: string) {
    if (!text) {
      showToast(`当前没有可复制的${label}`, true);
      return;
    }
    const ok = await copyText(text);
    if (disposed) return;
    if (ok) {
      showToast(`已复制${label}`);
    } else {
      showToast(`剪贴板不可用，请手动复制${label}：${text}`, true);
    }
  }

  function populate(rawCrd: Partial<CatRideDragonSettings> | undefined | null) {
    const crd = rawCrd && typeof rawCrd === 'object' ? rawCrd : {};
    const enabled = Boolean(crd.enabled);

    const enabledEl = byId<HTMLInputElement>('cat-ride-dragon-enabled');
    if (enabledEl) enabledEl.checked = enabled;

    const autoInjectEl = byId<HTMLInputElement>('crd-auto-inject');
    if (autoInjectEl) autoInjectEl.checked = Boolean(crd.autoInjectEnabled);

    const stopGuardEl = byId<HTMLInputElement>('crd-stop-guard');
    if (stopGuardEl) stopGuardEl.checked = crd.stopGuardEnabled !== false;

    const disableMcpEl = byId<HTMLInputElement>('crd-disable-mcp');
    if (disableMcpEl) disableMcpEl.checked = crd.disableCodexMcp !== false;

    const autoDeleteEl = byId<HTMLInputElement>('crd-auto-delete-thread');
    if (autoDeleteEl) autoDeleteEl.checked = Boolean(crd.autoDeleteThreadOnClose);

    const hygieneEl = byId<HTMLInputElement>('crd-run-hygiene');
    if (hygieneEl) hygieneEl.checked = crd.runHygieneAudit !== false;
    const syncEl = byId<HTMLInputElement>('crd-sync-blueprint');
    if (syncEl) syncEl.checked = crd.syncBlueprint === true;

    const codexPathEl = byId<HTMLInputElement>('crd-codex-path');
    if (codexPathEl) {
      codexPathEl.value = typeof crd.codexPath === 'string' && crd.codexPath.trim()
        ? crd.codexPath.trim()
        : DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath;
    }

    const defaultModelEl = byId<HTMLInputElement>('crd-default-model');
    if (defaultModelEl) {
      defaultModelEl.value = typeof crd.defaultModel === 'string' ? crd.defaultModel.trim() : '';
    }

    const effortEl = byId<HTMLSelectElement>('crd-reasoning-effort');
    if (effortEl) effortEl.value = sanitizeEffort(crd.defaultReasoningEffort);

    const proxyEl = byId<HTMLSelectElement>('crd-proxy-mode');
    if (proxyEl) proxyEl.value = sanitizeProxyMode(crd.proxyMode);

    const sandboxEl = byId<HTMLSelectElement>('crd-default-sandbox');
    if (sandboxEl) sandboxEl.value = sanitizeSandbox(crd.defaultSandbox);

    const wsModeEl = byId<HTMLSelectElement>('crd-workspace-mode');
    if (wsModeEl) wsModeEl.value = sanitizeWorkspaceMode(crd.defaultWorkspaceMode);

    const timeoutEl = byId<HTMLInputElement>('crd-timeout-sec');
    if (timeoutEl) timeoutEl.value = String(clampInt(crd.timeoutSec, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600));

    const maxRoundsEl = byId<HTMLInputElement>('crd-max-rounds');
    if (maxRoundsEl) maxRoundsEl.value = String(clampInt(crd.maxRounds, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5));

    const maxFilesEl = byId<HTMLInputElement>('crd-max-diff-files');
    if (maxFilesEl) maxFilesEl.value = String(clampInt(crd.maxDiffFiles, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200));

    const maxLinesEl = byId<HTMLInputElement>('crd-max-diff-lines');
    if (maxLinesEl) maxLinesEl.value = String(clampInt(crd.maxDiffLines, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000));

    const globsEl = byId<HTMLTextAreaElement>('crd-extra-deny-globs');
    if (globsEl) {
      const list = Array.isArray(crd.extraDenyReadGlobs) ? crd.extraDenyReadGlobs : [];
      globsEl.value = list.join('\n');
    }

    byId('cat-ride-dragon-fields-area')?.classList.toggle('is-disabled-area', !enabled);
  }

  function syncNumericFields(rawCrd: Partial<CatRideDragonSettings> | undefined | null, forceAll = false) {
    const crd = rawCrd && typeof rawCrd === 'object' ? rawCrd : {};
    const pairs: Array<[string, number]> = [
      ['crd-timeout-sec', clampInt(crd.timeoutSec, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600)],
      ['crd-max-rounds', clampInt(crd.maxRounds, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5)],
      ['crd-max-diff-files', clampInt(crd.maxDiffFiles, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200)],
      ['crd-max-diff-lines', clampInt(crd.maxDiffLines, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000)]
    ];
    for (const [id, expected] of pairs) {
      const el = byId<HTMLInputElement>(id);
      if (!el) continue;
      if (forceAll || shadowRoot.activeElement !== el) {
        const text = String(expected);
        if (el.value !== text) el.value = text;
      }
    }
  }

  function collect(curCrd?: Partial<CatRideDragonSettings> | null): CatRideDragonSettings {
    const cur = curCrd && typeof curCrd === 'object' ? curCrd : DEFAULT_CAT_RIDE_DRAGON_SETTINGS;
    const checked = (id: string, fallback: boolean) => {
      const el = byId<HTMLInputElement>(id);
      return el ? Boolean(el.checked) : fallback;
    };
    const strVal = (id: string, fallback: string) => {
      const el = byId<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
      return el ? String(el.value ?? '') : fallback;
    };
    const numVal = (id: string, fallback: number, min: number, max: number) => {
      const el = byId<HTMLInputElement>(id);
      return el ? clampInt(el.value, fallback, min, max) : fallback;
    };

    const rawCodexPath = strVal('crd-codex-path', cur.codexPath ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath).trim();
    const globsEl = byId<HTMLTextAreaElement>('crd-extra-deny-globs');
    const extraDenyReadGlobs = globsEl
      ? parseGlobsText(globsEl.value)
      : (Array.isArray(cur.extraDenyReadGlobs) ? [...cur.extraDenyReadGlobs] : []);

    return {
      schemaVersion: typeof cur.schemaVersion === 'number' ? cur.schemaVersion : DEFAULT_CAT_RIDE_DRAGON_SETTINGS.schemaVersion,
      enabled: checked('cat-ride-dragon-enabled', Boolean(cur.enabled)),
      autoInjectEnabled: checked('crd-auto-inject', Boolean(cur.autoInjectEnabled)),
      stopGuardEnabled: checked('crd-stop-guard', cur.stopGuardEnabled !== false),
      adapter: 'codex-exec',
      codexPath: rawCodexPath || DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath,
      defaultModel: strVal('crd-default-model', cur.defaultModel ?? '').trim(),
      defaultReasoningEffort: sanitizeEffort(strVal('crd-reasoning-effort', cur.defaultReasoningEffort ?? '')),
      proxyMode: sanitizeProxyMode(strVal('crd-proxy-mode', cur.proxyMode ?? 'inherit_system')),
      defaultSandbox: sanitizeSandbox(strVal('crd-default-sandbox', cur.defaultSandbox ?? 'workspace-write')),
      defaultWorkspaceMode: sanitizeWorkspaceMode(strVal('crd-workspace-mode', cur.defaultWorkspaceMode ?? 'in-place')),
      disableCodexMcp: checked('crd-disable-mcp', cur.disableCodexMcp !== false),
      autoDeleteThreadOnClose: checked('crd-auto-delete-thread', Boolean(cur.autoDeleteThreadOnClose)),
      extraDenyReadGlobs,
      timeoutSec: numVal('crd-timeout-sec', cur.timeoutSec ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600),
      maxRounds: numVal('crd-max-rounds', cur.maxRounds ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5),
      maxDiffFiles: numVal('crd-max-diff-files', cur.maxDiffFiles ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200),
      maxDiffLines: numVal('crd-max-diff-lines', cur.maxDiffLines ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000),
      runHygieneAudit: checked('crd-run-hygiene', cur.runHygieneAudit !== false),
      syncBlueprint: checked('crd-sync-blueprint', Boolean(cur.syncBlueprint))
    };
  }

  function renderDoctorEmpty() {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'empty');
    panel.textContent = '';
    const p = document.createElement('p');
    p.className = 'hint crd-state-text';
    p.textContent = '点击「一键环境自检（Doctor）」检查本机 Node、Git、Codex CLI 与登录状态。';
    panel.appendChild(p);
  }

  function renderDoctorLoading() {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'loading');
    panel.textContent = '';
    const p = document.createElement('p');
    p.className = 'hint crd-state-text';
    p.textContent = '正在异步探测本机 Node、Git、Codex CLI 与登录状态（超时上限 15s）…';
    panel.appendChild(p);
  }

  function renderDoctorError(message: string) {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'error');
    panel.textContent = '';

    const box = document.createElement('div');
    box.className = 'crd-error-box';

    const tag = document.createElement('span');
    tag.className = 'action-tag act-deny';
    tag.textContent = '自检失败';

    const msg = document.createElement('span');
    msg.className = 'crd-error-msg';
    msg.textContent = message || '环境自检未完成，请稍后重试。';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.id = 'btn-crd-doctor-retry';
    retryBtn.className = 'btn btn-sm';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      void runDoctor();
    });

    box.append(tag, msg, retryBtn);
    panel.appendChild(box);
  }

  function createDoctorMetaBox(labelText: string, valueText: string, badge?: { text: string; tagClass: string }) {
    const box = document.createElement('div');
    box.className = 'status-box';

    const label = document.createElement('span');
    label.className = 'status-label';
    label.textContent = labelText;
    box.appendChild(label);

    if (badge) {
      const tag = document.createElement('span');
      tag.className = `action-tag ${badge.tagClass}`;
      tag.textContent = badge.text;
      box.appendChild(tag);
    }

    if (valueText) {
      const val = document.createElement('span');
      val.className = 'hint num-cell';
      val.textContent = valueText;
      box.appendChild(val);
    }
    return box;
  }

  function renderDoctorNormal(res: CatRideDragonDoctorResponse) {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'normal');
    panel.textContent = '';

    const headRow = document.createElement('div');
    headRow.className = 'crd-doctor-head';

    const overallTag = document.createElement('span');
    overallTag.className = `action-tag ${res.ok ? 'act-updated' : 'act-inject'}`;
    overallTag.textContent = res.ok ? '环境就绪' : '需补齐环境';

    const timeText = document.createElement('span');
    timeText.className = 'hint num-cell';
    timeText.textContent = `检测时间：${formatIsoShort(res.checkedAt)}`;

    headRow.append(overallTag, timeText);
    panel.appendChild(headRow);

    const grid = document.createElement('div');
    grid.className = 'status-grid crd-doctor-grid';

    const loginMeta = getLoginLabel(res.loginStatus);
    grid.append(
      createDoctorMetaBox('Node 版本', res.nodeVersion || '-'),
      createDoctorMetaBox('Git 版本', res.gitVersion || '未检测到', {
        text: res.gitVersion ? '可用' : '未找到',
        tagClass: res.gitVersion ? 'act-updated' : 'act-inject'
      }),
      createDoctorMetaBox('Codex CLI', res.codexVersion || '未检测到', {
        text: res.codexFound ? '已安装' : '未安装',
        tagClass: res.codexFound ? 'act-updated' : 'act-deny'
      }),
      createDoctorMetaBox('ChatGPT 登录态', '', loginMeta),
      createDoctorMetaBox('Windows 沙箱', res.windowsSandbox || '未配置'),
      createDoctorMetaBox('代理模式', res.proxyMode || 'inherit_system')
    );
    panel.appendChild(grid);

    const guidanceList = Array.isArray(res.guidance) ? res.guidance.filter(Boolean) : [];
    if (guidanceList.length > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'crd-guidance-list';

      const title = document.createElement('span');
      title.className = 'status-label';
      title.textContent = '可复制修复指引：';
      wrap.appendChild(title);

      for (const step of guidanceList) {
        const row = document.createElement('div');
        row.className = 'crd-guidance-row';

        const code = document.createElement('code');
        code.className = 'crd-guidance-code';
        code.textContent = step;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-sm btn-ghost';
        copyBtn.textContent = '复制指引';
        copyBtn.addEventListener('click', () => {
          void copyWithToast(step, '修复指引');
        });

        row.append(code, copyBtn);
        wrap.appendChild(row);
      }
      panel.appendChild(wrap);
    }
  }

  async function runDoctor() {
    if (disposed || doctorInFlight) return;
    const btn = byId<HTMLButtonElement>('btn-crd-doctor');
    const reqSeq = ++doctorSeq;
    doctorInFlight = true;
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }

    clearDoctorTimer();
    doctorLoadingTimer = window.setTimeout(() => {
      doctorLoadingTimer = null;
      if (!disposed && reqSeq === doctorSeq) {
        renderDoctorLoading();
      }
    }, LOADING_DELAY_MS);

    try {
      const res = (await callHost('panel.catRideDragonDoctor', {}, 20_000)) as CatRideDragonDoctorResponse | null;
      clearDoctorTimer();
      if (disposed || reqSeq !== doctorSeq) return;

      if (!res || typeof res !== 'object') {
        renderDoctorError('服务端未返回自检结果。');
        return;
      }
      if (res.busy) {
        showToast(res.error || '环境自检正在进行中，请稍候…', true);
        return;
      }
      if (res.error && !res.ok) {
        renderDoctorError(res.error);
        return;
      }
      renderDoctorNormal(res);
    } catch (err: any) {
      clearDoctorTimer();
      if (disposed || reqSeq !== doctorSeq) return;
      renderDoctorError(err?.message || '无法执行环境自检，请重试。');
    } finally {
      clearDoctorTimer();
      doctorInFlight = false;
      if (!disposed && btn) {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      }
    }
  }

  function setRunsSummary(text: string) {
    const el = byId('crd-runs-summary');
    if (el) el.textContent = text;
  }

  function renderRunsMessageRow(message: string, opts: { actionLabel?: string; actionId?: string; onAction?: () => void } = {}) {
    const tbody = byId('crd-runs-tbody');
    if (!tbody) return;
    tbody.textContent = '';

    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;

    if (!opts.actionLabel || !opts.onAction) {
      td.textContent = message;
    } else {
      const box = document.createElement('div');
      box.className = 'events-empty-state';

      const msg = document.createElement('p');
      msg.className = 'events-empty-text';
      msg.textContent = message;

      const btn = document.createElement('button');
      btn.type = 'button';
      if (opts.actionId) btn.id = opts.actionId;
      btn.className = 'btn btn-sm';
      btn.textContent = opts.actionLabel;
      btn.addEventListener('click', opts.onAction);

      box.append(msg, btn);
      td.appendChild(box);
    }

    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  function renderRunsNormal(runs: CatRideDragonRunItem[], totalAll: number, activeFilter: string) {
    const tbody = byId('crd-runs-tbody');
    if (!tbody) return;
    tbody.textContent = '';

    if (runs.length === 0) {
      const isFilteredEmpty = Boolean(activeFilter) && totalAll > 0;
      if (isFilteredEmpty) {
        setRunsSummary(`当前筛选 0 条（总计 ${totalAll} 条）`);
        renderRunsMessageRow(`当前状态筛选下无匹配记录（共 ${totalAll} 条）`, {
          actionLabel: '清除筛选',
          actionId: 'btn-crd-runs-clear-filter',
          onAction: () => {
            const filterEl = byId<HTMLSelectElement>('crd-runs-status-filter');
            if (filterEl) {
              filterEl.value = '';
              if (typeof filterEl.focus === 'function') {
                try {
                  filterEl.focus({ preventScroll: true });
                } catch {
                  filterEl.focus();
                }
              }
            }
            void refreshRuns();
          }
        });
      } else {
        setRunsSummary('共 0 条记录');
        renderRunsMessageRow('暂无猫猫骑龙运行记录');
      }
      return;
    }

    setRunsSummary(`显示 ${runs.length} 条${activeFilter ? `（筛选：${activeFilter}）` : ''}`);

    for (const item of runs) {
      const tr = document.createElement('tr');

      const thRun = document.createElement('th');
      thRun.scope = 'row';

      const idEl = document.createElement('code');
      idEl.className = 'num-cell';
      idEl.textContent = item.runId;

      const wsEl = document.createElement('div');
      wsEl.className = 'hint';
      wsEl.textContent = item.workspaceName || '-';

      thRun.append(idEl, wsEl);

      const tdStatus = document.createElement('td');
      const statusMeta = RUN_STATUS_META[item.status] || { label: item.status, tagClass: 'act-overwrite' };
      const statusTag = document.createElement('span');
      statusTag.className = `action-tag ${statusMeta.tagClass}`;
      statusTag.textContent = `${statusMeta.label} (${item.status})`;
      tdStatus.appendChild(statusTag);

      const tdRound = document.createElement('td');
      tdRound.className = 'num-cell';
      tdRound.textContent = `${item.round}/${item.maxRounds ?? 3}`;

      const tdFiles = document.createElement('td');
      tdFiles.className = 'num-cell';
      tdFiles.textContent = String(item.changedFilesCount);

      const tdTime = document.createElement('td');
      tdTime.className = 'num-cell';
      tdTime.textContent = `${formatDurationMs(item.durationMs)} · ${formatIsoShort(item.updatedAt)}`;

      const tdActions = document.createElement('td');
      const actionWrap = document.createElement('div');
      actionWrap.className = 'crd-row-actions';

      const copyRollbackBtn = document.createElement('button');
      copyRollbackBtn.type = 'button';
      copyRollbackBtn.className = 'btn btn-sm btn-ghost';
      copyRollbackBtn.setAttribute('data-crd-copy-rollback', item.runId);
      copyRollbackBtn.textContent = '复制回滚命令';
      copyRollbackBtn.addEventListener('click', () => {
        void copyWithToast(item.rollbackCommand, '回滚命令');
      });

      const copyDirBtn = document.createElement('button');
      copyDirBtn.type = 'button';
      copyDirBtn.className = 'btn btn-sm btn-ghost';
      copyDirBtn.setAttribute('data-crd-copy-dir', item.runId);
      copyDirBtn.textContent = '复制目录路径';
      copyDirBtn.addEventListener('click', () => {
        void copyWithToast(item.artifactsDir, '目录路径');
      });

      actionWrap.append(copyRollbackBtn, copyDirBtn);
      tdActions.appendChild(actionWrap);

      tr.append(thRun, tdStatus, tdRound, tdFiles, tdTime, tdActions);
      tbody.appendChild(tr);
    }
  }

  async function refreshRuns(force = false) {
    if (disposed) return;
    const reqSeq = ++runsSeq;
    const filterEl = byId<HTMLSelectElement>('crd-runs-status-filter');
    const statusFilter = filterEl ? String(filterEl.value || '').trim() : '';
    const refreshBtn = byId<HTMLButtonElement>('btn-crd-runs-refresh');
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.setAttribute('aria-busy', 'true');
    }

    clearRunsTimer();
    runsLoadingTimer = window.setTimeout(() => {
      runsLoadingTimer = null;
      if (!disposed && reqSeq === runsSeq) {
        renderRunsMessageRow('正在读取最近运行记录…');
      }
    }, LOADING_DELAY_MS);

    try {
      const params: Record<string, unknown> = { limit: 20, refresh: force };
      if (statusFilter) params.status = statusFilter;
      const res = (await callHost('panel.catRideDragonRuns', params)) as CatRideDragonRunsResponse | null;
      if (disposed || reqSeq !== runsSeq) return;
      clearRunsTimer();

      runsLoadedOnce = true;
      if (res && res.ok === false) {
        setRunsSummary('读取失败');
        renderRunsMessageRow(res.error || '读取运行记录失败，请重试', {
          actionLabel: '重试',
          actionId: 'btn-crd-runs-retry',
          onAction: () => {
            void refreshRuns();
          }
        });
        return;
      }

      const runs = Array.isArray(res?.runs) ? res.runs : [];
      if (typeof res?.totalAll === 'number') {
        lastTotalAll = res.totalAll;
      } else if (!statusFilter) {
        lastTotalAll = runs.length;
      } else {
        lastTotalAll = Math.max(lastTotalAll, runs.length);
      }
      if (!res || !Array.isArray(res.runs)) throw new Error('运行记录不可用');
      if (res.complete === false && !runs.length) {
        setRunsSummary('数据不完整');
        renderRunsMessageRow('无法确认匹配记录，请刷新重试。');
      } else {
        renderRunsNormal(runs, lastTotalAll, statusFilter);
        if (res.complete === false) setRunsSummary('数据不完整，已显示 ' + runs.length + ' 条');
      }
    } catch (err: any) {
      if (disposed || reqSeq !== runsSeq) return;
      clearRunsTimer();
      setRunsSummary('读取失败');
      renderRunsMessageRow(`读取运行记录失败：${err?.message || '请重试'}`, {
        actionLabel: '重试',
        actionId: 'btn-crd-runs-retry',
        onAction: () => {
          void refreshRuns();
        }
      });
    } finally {
      if (reqSeq === runsSeq) {
        clearRunsTimer();
        if (!disposed && refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.removeAttribute('aria-busy');
        }
      }
    }
  }

  function cancelRuns() {
    const button = byId<HTMLButtonElement>('btn-crd-runs-refresh');
    if (button?.disabled) {
      runsSeq += 1;
      clearRunsTimer();
      runsLoadedOnce = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }

  function ensureRunsLoaded() {
    if (disposed || runsLoadedOnce) return;
    void refreshRuns();
  }

  function resetToDefaults() {
    populate(DEFAULT_CAT_RIDE_DRAGON_SETTINGS);
    onSyncDisabledArea?.();
    onScheduleSave?.(0, true);
    showToast('已恢复猫猫骑龙本区默认配置');
  }

  function bindEvents() {
    byId('btn-crd-doctor')?.addEventListener('click', () => {
      void runDoctor();
    });
    byId('btn-crd-runs-refresh')?.addEventListener('click', () => {
      void refreshRuns(true);
    });
    byId('crd-runs-status-filter')?.addEventListener('change', () => {
      void refreshRuns();
    });
    byId('btn-crd-reset')?.addEventListener('click', () => {
      resetToDefaults();
    });
  }

  renderDoctorEmpty();
  bindEvents();

  function dispose() {
    if (disposed) return;
    disposed = true;
    doctorSeq += 1;
    runsSeq += 1;
    clearDoctorTimer();
    clearRunsTimer();
    clearToastTimer();
  }

  return {
    populate,
    collect,
    syncNumericFields,
    resetToDefaults,
    ensureRunsLoaded,
    refreshRuns,
    cancelRuns,
    runDoctor,
    dispose
  };
}
