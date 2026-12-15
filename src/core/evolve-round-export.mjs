/**
 * §7.5 受控导出。模型仅读本轮 scan / evidence，所有写入由正式 CLI 按登记的许可逐题复核。
 * 一次导出只使用同一批扫描结果。改判只重放指定主题的已脱敏快照，不重新扫描。
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { MAX_EVOLVE_RUN_DIRS } from './evolution-contract.mjs';
import { normalizeEvolutionPolicy, readEvolutionPolicy } from './evolution-policy.mjs';
import { automaticScope } from './evolution-scheduler-scope.mjs';
import { scanGlobalEvolution, scanWorkspaceEvolution } from './evolution-scan.mjs';
import { openEvolutionDb } from './evolution-store.mjs';
import { getEvolveRunsRoot, unsafeRoundArgument } from './evolve-workspace.mjs';
import { reviewMemories } from './memory-review.mjs';
import { redactCredentialsDeep, redactSensitiveText } from './privacy-redact.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

const EVIDENCE_ITEMS_PER_CLUSTER = 4;
const PROJECT_TARGETS = ['memory_private', 'memory_shared', 'skill_draft',
  'tiangong_calibration', 'hygiene_rule', 'checklist_item', 'rule_patch'];
const GLOBAL_TARGETS = ['memory_global', 'rule_patch'];
const RUN_NAME = /^\d{8}-\d{6}-(?:[a-f0-9]{8}|ws)-[a-f0-9]{32}$/;
const OWN_FILES = new Set(['scan.json', 'evidence.json', 'proposals.json']);

function safe(value) {
  const result = redactCredentialsDeep(value);
  if (result.failed) throw new Error();
  return result.value;
}

// 主题中会存入历史报告的文本不保留个人路径。路径型运行参数只在启动命令与本地票据使用。
function privateEvidence(value) {
  return JSON.parse(JSON.stringify(safe(value), (key, item) =>
    typeof item === 'string' ? redactSensitiveText(item) : item));
}

function newDirectory(root, now, hash) {
  if (unsafeRoundArgument(root)) throw new Error();
  if (!requirePlainPath(root, { optional: true, directory: true })) mkdirSync(root, { recursive: true, mode: 0o700 });
  requirePlainPath(root, { directory: true });
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const prefix = stamp + '-' + (hash?.slice(0, 8) || 'ws') + '-';
  const name = prefix + randomUUID().replaceAll('-', '');
  if (!RUN_NAME.test(name)) throw new Error();
  const runDir = join(root, name);
  mkdirSync(runDir, { mode: 0o700 });
  const st = requirePlainPath(runDir, { directory: true });
  function write(file, value) {
    const path = join(runDir, file);
    const check = () => {
      const actual = requirePlainPath(runDir, { directory: true });
      if (actual.dev !== st.dev || actual.ino !== st.ino || actual.birthtimeMs !== st.birthtimeMs ||
          assertManagedFile(dirname(root), path)) throw new Error();
    };
    check();
    atomicWriteFileSync(path, JSON.stringify(value, null, 2) + '\n', { beforeReplace: check });
    return path;
  }
  return { runDir, write };
}

function pruneOldRuns(root, current, dataDir) {
  let db, skippedLinks = 0;
  try {
    const dirs = [];
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isSymbolicLink()) skippedLinks++;
      else if (e.isDirectory() && RUN_NAME.test(e.name) && e.name !== basename(current)) dirs.push(e.name);
    }
    if (dirs.length < MAX_EVOLVE_RUN_DIRS) return skippedLinks;
    db = openEvolutionDb({ dataDir, readOnly: true });
    const pending = new Set(db?.prepare("SELECT json_extract(summary_json,'$.directory.name') AS name " +
      "FROM evolve_runs WHERE status='running'").all().map(r => r.name));
    for (const name of dirs.sort().reverse().slice(MAX_EVOLVE_RUN_DIRS - 1)) {
      if (pending.has(name)) continue;
      const path = join(root, name);
      requirePlainPath(path, { directory: true });
      const files = readdirSync(path);
      if (!files.includes('scan.json') || !files.includes('evidence.json') ||
          files.some(file => !OWN_FILES.has(file))) continue;
      // 只清理本版独占目录中的普通产物，保留用户新增文件、子目录、联接与旧版来源不确定的目录。
      const targets = files.map(file => join(path, file));
      if (targets.some(file => {
        const st = lstatSync(file, { throwIfNoEntry: false });
        return !st?.isFile() || st.nlink !== 1;
      })) continue;
      for (const file of targets) {
        requirePlainPath(file);
        unlinkSync(file);
      }
      rmdirSync(path);
    }
  } catch { /* 清理不能影响本轮 */ }
  finally { db?.close(); }
  return skippedLinks;
}

function scanTopic(cluster, evidence, scan, kind, policy) {
  const { key, type, signalIds, sessions, relatedMemories = [] } = cluster;
  const related = relatedMemories.filter(m => m.scope !== 'stack');
  const linked = new Set(related.flatMap(m => m.recurrences.map(e => e.signalId)));
  const covered = signalIds.every(id => linked.has(id));
  const explicit = type === 'user_feedback' || type === 'memory_intent' || type === 'user_correction';
  const enough = explicit || sessions >= policy.minEvidenceSessions;
  const grant = !covered && enough ? kind === 'global' ? (cluster.workspaceCount === 1 ? [] : GLOBAL_TARGETS) : PROJECT_TARGETS : [];
  const snapshot = privateEvidence({
    cluster, evidence, hint: scan.hints[cluster.category] || '', policy,
    basis: covered ? 'recurrence' : explicit ? 'explicit' : enough ? 'sufficient' : 'insufficient_sessions'
  });
  return {
    topicKey: key, workspaceHash: scan.workspaceHash, signalIds, eventIds: [],
    memoryIds: related.map(m => m.memoryId), allowedTargets: [...grant], snapshot
  };
}

function prepareRound(opts, kind, policy) {
  const { dataDir, now, decision: original } = opts;
  if (kind === 'reconsider') {
    if (opts.automatic) throw new Error();
    const { decision, topic, report } = original || {};
    if (!original?.ok || decision?.canReconsider !== true || decision.verdict !== 'discarded' ||
        !topic?.topicKey || topic.topicKey !== decision.topicKey || !topic.snapshot ||
        !['semantic', 'global', 'review'].includes(report?.kind)) throw new Error();
    return {
      topics: [safe(topic)],
      scan: {
        workspaceHash: topic.workspaceHash, sourceKind: report.kind, review: null,
        original: { decisionId: decision.id, verdict: 'discarded', reason: decision.reason },
        clusters: [topic.snapshot.cluster || { key: topic.topicKey }]
      },
      evidenceByCluster: { [topic.topicKey]: topic.snapshot.evidence || topic.snapshot }
    };
  }
  if (kind === 'review') {
    const result = reviewMemories({ dataDir, now, policy, automatic: opts.automatic, scope: opts.scope });
    if (!result.ok) throw new Error();
    return {
      topics: result.topics,
      scan: {
        workspaceHash: '', review: null, reviewed: result.reviewed,
        clusters: result.topics.map(({ topicKey, snapshot }) => ({
          key: topicKey, title: snapshot.memory.title, conditions: snapshot.conditions, operations: snapshot.operations
        }))
      },
      evidenceByCluster: Object.fromEntries(result.topics.map(t => [t.topicKey, t.snapshot]))
    };
  }
  if (!['semantic', 'global'].includes(kind)) throw new Error();
  if ([opts.appDataDir, dataDir, kind === 'semantic' && opts.workspaceRoot].some(unsafeRoundArgument)) throw new Error();
  const scanSource = kind === 'semantic' ? scanWorkspaceEvolution : scanGlobalEvolution;
  const { evidenceByCluster = {}, ...scan } = scanSource({ ...opts, evidenceLimit: EVIDENCE_ITEMS_PER_CLUSTER });
  const topics = scan.clusters.map(cluster => scanTopic(cluster, evidenceByCluster[cluster.key], scan, kind, policy));
  if (scan.review) {
    const command = typeof opts.reviewCommandFor === 'function' ? opts.reviewCommandFor(scan) : '';
    scan.review = { ...scan.review, command };
  }
  return { topics, scan, evidenceByCluster };
}

export function exportEvolveRound({ kind = 'semantic', now = Date.now(), ...opts } = {}) {
  try {
    const exportedAt = Math.trunc(Number(now) || Date.now());
    const policy = opts.policy ? normalizeEvolutionPolicy(opts.policy) : readEvolutionPolicy(opts);
    const scope = opts.automatic ? automaticScope(opts.dataDir) : null;
    const { topics, scan, evidenceByCluster } = prepareRound({ ...opts, scope, now: exportedAt }, kind, policy);
    const { workspaceHash } = scan;
    const summary = topics.map(({ snapshot, ...topic }) => ({ ...topic, basis: snapshot.basis }));
    const { workspaceRoot, review, ...description } = scan;
    const scanDoc = safe({ ok: true, kind, policy: kind === 'reconsider' ? topics[0].snapshot.policy || policy : policy,
      exportedAt, ...privateEvidence(description), workspaceRoot, review, topics: summary });
    const evidenceDoc = privateEvidence({ exportedAt, kind, clusters: evidenceByCluster });
    if (scope && !scope.check()) throw new Error();
    const root = getEvolveRunsRoot(opts);
    const { runDir, write } = newDirectory(root, exportedAt, workspaceHash);
    const evidenceFile = write('evidence.json', evidenceDoc);
    const scanFile = write('scan.json', scanDoc);
    const skippedLinks = pruneOldRuns(root, runDir, opts.dataDir);
    return {
      ok: true, kind, runDir, workspaceHash, clusters: topics.length, topics, scanFile, evidenceFile, skippedLinks,
      review: scanDoc.review, ...(scope ? { checkScope: scope.check } : {})
    };
  } catch {
    return { ok: false, runDir: '', clusters: 0, topics: [], error: '无法安全导出本轮证据，请检查主题许可、路径和演进库。' };
  }
}
