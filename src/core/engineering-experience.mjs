/** 工程历史只保存有限的结构化事实。推进时核本地凭据，决策只读，提案由离线采集器处理。 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { sliceEvidenceKey } from './blueprint-evidence.mjs';
import { collectBlueprintGraph, hasAcceptedSlice, requiresMigration } from './blueprint-graph.mjs';
import { resolvePluginDataDir, safeSignalIdentifier } from './friction-log.mjs';
import { readPrivatePolicyByHash } from './project-policy.mjs';
import { loadSettings } from './settings.mjs';
import { loadState } from './state.mjs';
import { assertManagedFile, resolveTiangongHomeForData } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';

const TTL = 90 * 86400_000;
const LIMIT = 256;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const fresh = (at, now) => positive(at) && at <= now && now - at < TTL;
const folder = dir => join(dir, 'engineering-experience');
const pathFor = (dir, key) => join(folder(dir), key + '.json');
const exclusionFile = home => join(home, 'db', 'verification-hashes.json');

// 仅登记事务与离线采集事务调用；同一个天工目录下的不同插件数据目录共用登记口径。
export function syncEngineeringExclusions(hashes, dataDir) {
  const home = resolveTiangongHomeForData(dataDir);
  const file = exclusionFile(home);
  const raw = JSON.stringify([...hashes].sort());
  const stat = assertManagedFile(home, file);
  if (stat?.size !== raw.length || readFileSync(file, 'utf8') !== raw) atomicWriteFileSync(file, raw);
}

function allowed(dataDir, physical, project) {
  const home = resolveTiangongHomeForData(dataDir);
  const file = exclusionFile(home);
  const stat = assertManagedFile(home, file);
  // 旧安装还没有登记镜像时等离线采集补齐；全新安装连库目录也没有，必无历史登记。
  if (!stat) return ![home, dataDir].some(root => lstatSync(join(root, 'db'), { throwIfNoEntry: false }));
  if (stat.size > 256 * 1024) return false;
  const hashes = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(hashes) && hashes.every(h => typeof h === 'string' && /^[a-f0-9]{16}$/.test(h)) &&
    !hashes.includes(physical) && !hashes.includes(project);
}

// 仓库共享策略不能改学习开关。按摘要读取本机私有覆盖，避免只读查询触发项目文件迁移。
function learningEnabled(settings, overrides = {}, draft = false) {
  const guard = settings.modules.quotaGuard;
  const gates = ['enabled', 'frictionCollectionEnabled', 'autoEvolveEnabled'];
  if (draft) gates.push('instantMemoryEnabled');
  return settings.enabled && guard.enabled && gates.every(k => guard.evolution?.[k] === true &&
    (overrides['evolution.' + k] ?? true) === true);
}

function context(bp, ctx) {
  if (bp?.kind !== 'engineering' || !isAbsolute(bp.workspaceRoot)) return null;
  const dataDir = resolvePluginDataDir(ctx), now = ctx.now ?? Date.now();
  if (!isAbsolute(dataDir) || !positive(now)) return null;
  const key = workspaceHash(bp.workspaceRoot, { collapseWorktree: false });
  const project = workspaceHash(bp.workspaceRoot);
  if (!allowed(dataDir, key, project)) return null;
  const enabled = ctx.settings ? learningEnabled(ctx.settings) : learningEnabled(loadSettings({ dataDir, throwOnIoError: true }),
    readPrivatePolicyByHash(project, { dataDir })?.overrides);
  return { dataDir, now, key, project, file: pathFor(dataDir, key), enabled };
}

// 只按任务结构匹配，不把编号、所有者、派工档位或字面目录作为相似性依据。
const KINDS = ['实施', '冻结', '集成', '验证'];
const AREAS = ['通用', '测试', '界面', '文档', '配置', '混合'];
function area(scope) {
  if (/(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|\.(?:spec|test)\./i.test(scope)) return 1;
  if (/(?:^|\/)(?:ui|views?|components?)(?:\/|$)|\.(?:[jt]sx|vue|svelte|css|scss|html|xaml)$/i.test(scope)) return 2;
  if (/(?:^|\/)docs?\/|\.(?:md|rst)$/i.test(scope)) return 3;
  if (/\.(?:ya?ml|toml|json|ini|config)$/i.test(scope)) return 4;
  return 0;
}
function feature(s) {
  const kind = ['implementation', 'freeze', 'integration', 'verification'].indexOf(s.kind ?? 'implementation');
  const scopes = s.writeScopes || [], areas = new Set(scopes.map(area));
  if (kind < 0 || !scopes.length) return null;
  return [kind, areas.size > 1 ? 5 : area(scopes[0]), Math.min(3, scopes.length),
    Number(!!(s.dependsOn?.length || s.requires?.length)), Number(!!s.producesContracts?.length),
    Number(!!s.resources?.length)].join('');
}
const validFeature = f => typeof f === 'string' && /^[0-3][0-5][1-3][01]{3}$/.test(f);
function describe(f) {
  return `${AREAS[f[1]]}${KINDS[f[0]]}，${f[2] === '3' ? '至少3' : f[2]}个写点${f[3] === '1' ? '，有前置' : ''}${f[4] === '1' ? '，产出契约' : ''}${f[5] === '1' ? '，独占资源' : ''}`;
}

function load({ dataDir, file, now, key, project }, writing = false) {
  const stat = assertManagedFile(dataDir, file);
  if (!stat) return { rows: [], clocks: [] };
  if (stat.size > 192 * 1024) throw Error();
  const state = JSON.parse(readFileSync(file, 'utf8'));
  if (state?.version !== 1 || state.workspace !== key || !/^[a-f0-9]{16}$/.test(state.policy) || (project && state.policy !== project) ||
      !Array.isArray(state.rows) || state.rows.length > LIMIT || !Array.isArray(state.clocks)) throw Error();
  if (writing && state.clocks.some(c => c.at > now)) throw Error();
  const rows = [], ids = new Set();
  for (const { project, id, feature, at, repairs, tier, ms, blocked, split } of state.rows) {
    if (!fresh(at, now) || !validHash(project) || !validHash(id) || ids.has(id) || !validFeature(feature) ||
        !(repairs === null ? blocked === true : Number.isSafeInteger(repairs) && repairs >= 0) ||
        ![null, 'L1', 'L2'].includes(tier) || !(ms === null || positive(ms)) || typeof blocked !== 'boolean' ||
        !(split === null || validFeature(split))) continue;
    ids.add(id);
    rows.push({ project, id, feature, at, repairs, tier, ms, blocked, split });
  }
  const clocks = state.clocks.slice(0, 64).filter(c => validHash(c?.project) && fresh(c.at, now) && positive(c.generation))
    .map(({ project, at, generation }) => ({ project, at, generation }));
  return { workspace: key, policy: state.policy, rows, clocks };
}

// 计划档位和派工请求均不能证明实际模型；只信验收核过真实写回执的非返修成员。
function accepted(bp, slice, record, attempts, now) {
  const ev = bp.runtime.sliceEvidence[slice.id];
  if (!hasAcceptedSlice(bp, slice) || !record || record.receiptRef !== ev.receiptRef ||
      record.checkpoint?.digest !== ev.outputDigest || record.checkpoint.repairs !== ev.repairs ||
      !Number.isSafeInteger(ev.repairs) || ev.repairs < 0 || !fresh(ev.verifyAt, now) || ev.verifyAt < bp.createdAt ||
      record.ts !== ev.verifyAt || !ev.authors.every(validHash) ||
      hash([bp.id, slice.id, ev.outputDigest, ev.authors, ev.reviewers, slice.verifyCmd]) !== ev.receiptRef) return null;
  const writers = Object.entries(record.writerTiers || {}).filter(([id]) => ev.authors.includes(id));
  const tiers = new Set(writers.map(([, tier]) => tier));
  const tier = tiers.size === 1 && ['L1', 'L2'].includes(writers[0][1]) ? writers[0][1] : null;
  // 只计算实施成员确认至交回写权，不含预占、等审和返修；多作者无法唯一归因时留空。
  const work = attempts.filter(a => ['freeze', 'implement'].includes(a.mode) && a.status === 'handed_back' &&
    !a.needsReconciliation && a.memberIdentity === writers[0]?.[0] && validHash(a.snapshotAfter) &&
    (ev.repairs > 0 || a.snapshotAfter === ev.outputDigest) && positive(a.requestedAt) && a.requestedAt >= bp.createdAt &&
    positive(a.confirmedAt) && a.confirmedAt >= a.requestedAt && positive(a.endedAt) && a.endedAt > a.confirmedAt && a.endedAt <= ev.verifyAt);
  const ms = writers.length === 1 && work.length === 1 ? work[0].endedAt - work[0].confirmedAt : null;
  return { at: ev.verifyAt, repairs: ev.repairs, tier, ms };
}

// 修订记录、独立拆出波次、原片合流依赖和两份有效验收同时存在，才为原规模任务留一条拆分经验。
function markSplits(bp, graph, current) {
  for (const revision of bp.runtime.revisions || []) {
    if (!validHash(revision.signature) || !Array.isArray(revision.targets)) continue;
    for (const [i, id] of revision.targets.entries()) {
      const child = graph.slicesById.get(id), parent = graph.slicesById.get(revision.targets[i - 1]);
      if (!parent || child?.waveId !== 'split-' + id || child.phaseId !== parent.phaseId || !parent.slice.dependsOn.includes(id)) continue;
      const row = current.get(parent.slice.id), other = current.get(id);
      if (row?.repairs == null || other?.repairs == null || !(revision.at >= bp.createdAt && revision.at <= other.at && other.at <= row.at)) continue;
      row.split = feature({ ...parent.slice, writeScopes: [...parent.slice.writeScopes, ...child.slice.writeScopes],
        dependsOn: parent.slice.dependsOn.filter(dep => dep !== id) });
    }
  }
}

/** 在成功提交蓝图后更新本工程的整组样本，旧根、过期快照和重复推进不能增加权重。 */
export function observeEngineeringExperience(bp, ctx = {}) {
  try {
    const scope = context(bp, ctx);
    if (!scope || !bp.id || !positive(bp.createdAt) || bp.createdAt > scope.now || requiresMigration(bp) || !bp.runtime) return;
    const { dataDir, file, now } = scope;
    const project = hash([scope.key, bp.id, bp.createdAt]), generation = bp.runtime.generation || 1, at = bp.updatedAt || now;
    if (!positive(generation) || !fresh(at, now)) return;
    const graph = collectBlueprintGraph(bp);
    if (graph.allSlices.length > 1024 || graph.slicesById.size !== graph.allSlices.length) return;
    const attempts = new Map();
    for (const a of bp.runtime.attempts || []) {
      if (!attempts.has(a.sliceId)) attempts.set(a.sliceId, []);
      attempts.get(a.sliceId).push(a);
    }
    const current = new Map(), continuing = new Set();
    let keys;
    if (scope.enabled && bp.status !== 'abandoned') for (const { slice } of graph.allSlices) {
      const shape = feature(slice);
      if (!shape) continue;
      if (!['accepted', 'blocked'].includes(slice.status)) {
        if (!bp.runtime.sliceEvidence?.[slice.id]?.invalidated) continuing.add(hash([project, slice.id]));
        continue;
      }
      const blocked = slice.status === 'blocked';
      let result = { at, repairs: null, tier: null, ms: null };
      if (!blocked) {
        const key = sliceEvidenceKey(bp, slice);
        keys ??= loadState({ dataDir, now, key }).keys;
        result = accepted(bp, slice, keys[safeSignalIdentifier(key)], attempts.get(slice.id) || [], now);
        if (!result) continue;
      }
      current.set(slice.id, { project, id: hash([project, slice.id]), feature: shape, ...result, blocked, split: null });
    }
    markSplits(bp, graph, current);
    if (!assertManagedFile(dataDir, file) && !current.size) return;
    withFileLockSync(file + '.lock', () => {
      if (!allowed(dataDir, scope.key, scope.project)) return;
      const state = load(scope, true), prior = state.clocks.find(c => c.project === project);
      if (prior && (prior.generation > generation || prior.at > at)) return;
      const old = new Map(state.rows.filter(r => r.project === project).map(r => [r.id, r]));
      if (!current.size && !old.size) return;
      for (const r of current.values()) {
        const prev = old.get(r.id);
        if (r.blocked && prev?.blocked) r.at = prev.at;
        if (prev?.blocked) r.blocked = true;
      }
      const retained = state.rows.filter(r => r.project !== project || (r.repairs === null && continuing.has(r.id)));
      const rows = [...current.values(), ...retained].sort((a, b) => b.at - a.at).slice(0, LIMIT);
      const clocks = [{ project, at, generation }, ...state.clocks.filter(c => c.project !== project)].slice(0, 64);
      const raw = JSON.stringify({ version: 1, workspace: scope.key, policy: scope.project, rows, clocks });
      if (raw !== JSON.stringify({ version: 1, ...state })) atomicWriteFileSync(file, raw, { maxRetries: 0 });
    }, { timeoutMs: 0 });
  } catch { /* 不让采样影响工程推进。 */ }
}

function summarize(rows, shape) {
  const matching = rows.filter(r => r.feature === shape);
  const outcomes = matching.filter(r => r.repairs !== null);
  const times = outcomes.map(r => r.ms).filter(positive).sort((a, b) => a - b);
  const rate = list => list.length ? list.filter(r => r.repairs > 0).length / list.length : null;
  const l1 = outcomes.filter(r => r.tier === 'L1'), l2 = outcomes.filter(r => r.tier === 'L2');
  const splits = rows.filter(r => r.split === shape && r.repairs !== null);
  const projects = list => new Set(list.map(r => r.project)).size;
  return { samples: outcomes.length, projects: projects(outcomes), repairRate: rate(outcomes),
    repairs: outcomes.reduce((n, r) => n + r.repairs, 0), timedSamples: times.length,
    medianMs: times.length ? (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2 : null,
    l1Samples: l1.length, l1RepairRate: rate(l1), l1Projects: projects(l1),
    l2Samples: l2.length, l2RepairRate: rate(l2), l2Projects: projects(l2),
    blocked: matching.filter(r => r.blocked).length, successfulSplits: splits.length, splitProjects: projects(splits) };
}

function summaryLine(shape, s) {
  const parts = [];
  if (s.samples) parts.push(`${s.projects}个工程验收${s.samples}片，返修占${Math.round(100 * s.repairRate)}%（共${s.repairs}次）`);
  if (s.timedSamples) parts.push(`确认至交回中位${s.medianMs}毫秒（${s.timedSamples}片）`);
  if (s.blocked) parts.push(`曾受阻${s.blocked}片`);
  if (s.successfulSplits) parts.push(`拆分合流通过${s.successfulSplits}次`);
  return `${describe(shape)}：${parts.join('，')}`;
}

/** 同步只读。新工程无需运行态；编号仅用作本次返回值索引。 */
export function readEngineeringExperience(bp, ctx = {}) {
  const lines = [], bySlice = Object.create(null);
  try {
    const scope = context(bp, ctx);
    if (!scope?.enabled) return { lines, bySlice };
    const { rows } = load(scope), cache = new Map();
    for (const { slice } of collectBlueprintGraph(bp).allSlices) {
      const shape = feature(slice);
      if (!shape) continue;
      if (!cache.has(shape)) {
        const stats = summarize(rows, shape);
        cache.set(shape, stats);
        if (lines.length < 3 && ((stats.samples >= 5 && stats.projects >= 2) || (stats.successfulSplits >= 3 && stats.splitProjects >= 2))) {
          lines.push(summaryLine(shape, stats));
        }
      }
      bySlice[slice.id] = cache.get(shape);
    }
  } catch { /* 只读缺证不猜测。 */ }
  return { lines, bySlice };
}

/** 离线读取与决策同源的数字；只生成固定模板的项目私有待审草稿，不携带蓝图内容。 */
export function engineeringDrafts(dataDir, now, excluded, onlyWorkspace = null) {
  const drafts = [], settings = loadSettings({ dataDir, throwOnIoError: true });
  assertManagedFile(dataDir, pathFor(dataDir, 'probe'));
  if (!lstatSync(folder(dataDir), { throwIfNoEntry: false })) return drafts;
  const names = onlyWorkspace ? [onlyWorkspace + '.json'] : readdirSync(folder(dataDir));
  for (const name of names) {
    if (!/^[a-f0-9]{16}\.json$/.test(name)) continue;
    const key = name.slice(0, 16), file = pathFor(dataDir, key);
    try {
      const { rows, policy } = load({ dataDir, file, now, key });
      if (excluded.has(key) || excluded.has(policy)) {
        if (!onlyWorkspace && assertManagedFile(dataDir, file)) unlinkSync(file);
        continue;
      }
      if (!rows.length || !allowed(dataDir, key, policy) ||
          !learningEnabled(settings, readPrivatePolicyByHash(policy, { dataDir })?.overrides, true)) continue;
      for (const shape of new Set(rows.flatMap(r => [r.feature, r.split]).filter(Boolean))) {
        const s = summarize(rows, shape);
        const split = s.successfulSplits >= 3 && s.splitProjects >= 2;
        const repair = s.samples >= 5 && s.projects >= 2 && s.repairRate >= 0.6;
        const clean = s.l2Samples >= 5 && s.l2Projects >= 2 && s.l2RepairRate === 0 && !s.blocked;
        if (!split && !repair && !clean) continue;
        const action = split ? '拆分后合流' : repair ? '提前核实返修风险' : '常规实施人选';
        const guidance = split ? '写点能独立验证时，可拆出独立切片，保留原切片的合流验收责任。' : repair ?
          '派工前核对输入契约与验证条件，优先明确容易返修的边界，再决定实施人选。' :
          '同类低风险任务有多次 L2 免返修验收记录。边界和验证条件明确时可考虑 L2，仍需独立审查。';
        const sampleDigest = hash(rows.filter(r => r.feature === shape || r.split === shape).sort((a, b) => a.id.localeCompare(b.id)));
        drafts.push({ workspaceHash: key, targetKind: 'memory_private', title: `工程经验：${describe(shape)}，${action}`,
          dedupeKey: hash(['engineering', key, shape, action]), rationale: summaryLine(shape, s),
          evidence: { source: 'engineering_experience', routeKind: 'engineering', shape, sampleDigest, ...s },
          draftPayload: { category: 'engineering', guidance: `${describe(shape)}的任务：${guidance}`, keywords: ['工程蓝图', '切片派工'] } });
      }
    } catch { /* 异常工作区不提供提案依据。 */ }
  }
  return drafts;
}
