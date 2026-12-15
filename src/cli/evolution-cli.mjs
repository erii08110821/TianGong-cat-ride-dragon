/**
 * 天工（TianGong）主动演进与记忆 CLI（打包至 dist/evolution-cli.mjs）
 * - 零第三方运行时依赖，UTF-8 无 BOM
 * - 子命令：scan（只读）/ evidence（只读）/ report（只读）/ import-proposals（独占锁直写）/ mark-reviewed（独占锁直写）/ list（只读）/ status（只读）/
 *   migrate（产品迁移）/ migration-status（只读）/ scan-secrets（只读脱敏扫描）/ redact-secrets（独占锁清洗）/ reconcile（记忆文件对账）/
 *   import-status / import-enable / import-disable / import-sync / import-link（外部来源导入）/ convert-external / mark-duplicate /
 *   skills-status / skills-sync / skills-adopt / skills-host（技能库）/ rules-status / rules-connect / rules-disconnect（常驻规则接入）
 * - 退出码：0=成功 | 1=致命错误或全量拒绝 | 2=部分接受（既有成功也有被拒提案）
 */

import { registerVerificationWorkspace } from '../core/verification-scope.mjs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSyncWithRetry } from '../core/atomic-fs.mjs';
import { parseLosslessJson } from '../core/checked-json.mjs';
import { INBOX_STATUSES } from '../core/evolution-contract.mjs';
import { formatEvolveAppDirArgument, validateProposalInput } from '../core/evolution-engine.mjs';
import {
  getEvolutionDecision, getEvolutionReport, importEvolutionReport, listEvolutionReports
} from '../core/evolution-reports.mjs';
import { getEvolveRunsRoot } from '../core/evolve-workspace.mjs';
import { learningEvidence } from '../core/learning-evidence.mjs';
import { reviewMemories } from '../core/memory-review.mjs';
import { readEvolutionPolicy } from '../core/evolution-policy.mjs';
import { requirePlainPath } from '../core/secret-scan.mjs';
import {
  collectClusterEvidence,
  markWorkspaceEvolveReviewed,
  scanWorkspaceEvolution
} from '../core/evolution-scan.mjs';
import {
  createInboxProposal,
  getEvolutionDbPath,
  getEvolutionSummary,
  isExclusiveLockActive,
  listInboxProposals,
  recordWorkspaceMeta,
  withExclusiveLock
} from '../core/evolution-store.mjs';
import {
  convertExternalMemory,
  markMemoryDuplicate,
  reconcileMemoryFiles
} from '../core/memory-service.mjs';
import { redactAllSecrets, scanAllSecrets } from '../core/secret-maintenance.mjs';
import { redactSearchCacheEntry } from '../core/search-cache-maintenance.mjs';
import { redactCredentialsDeep, redactCredentialText } from '../core/privacy-redact.mjs';
import { unsafeMemoryPath } from '../core/tiangong-home.mjs';
import {
  EXTERNAL_SOURCE_IDS,
  getExternalSourceStatus,
  linkExternalProject,
  setExternalSourceEnabled,
  syncExternalSource
} from '../core/external-sources.mjs';
import {
  getResidentRuleStatus,
  requestResidentRuleChange
} from '../core/resident-rule-link.mjs';
import {
  SKILL_HOST_IDS,
  adoptHostSkill,
  getSkillLibraryStatus,
  setSkillHostEnabled,
  syncSkillLibrary
} from '../core/skill-library.mjs';
import { getProductMigrationStatus, runProductMigration } from '../core/product-migration.mjs';
import { relocateTiangongData } from '../core/data-relocation.mjs';
import { resolvePluginDataDir } from '../core/friction-log.mjs';
import { loadSettings } from '../core/settings.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';

export const EVOLUTION_CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  PARTIAL: 2
});

const VALID_STATUS_SET = new Set(INBOX_STATUSES);
const VALUE_FLAGS = new Set([
  'workspace',
  'run-id',
  'decision-id',
  'before-id',
  'since-days',
  'file',
  'status',
  'data-dir',
  'app-data-dir',
  'cluster',
  'signal-id',
  'expected-sha256',
  'limit',
  'until-id',
  'batch-id',
  'cutoff-ts',
  'source',
  'project',
  'id',
  'memory',
  'section',
  'note',
  'scope',
  'claude-config-dir',
  'config-root',
  'host',
  'hosts',
  'name',
  'primary',
  'overwrite',
  'scan'
]);
const BOOL_FLAGS = new Set(['json', 'help', 'force', 'clear', 'now', 'enable', 'disable', 'yes']);
const MAX_PROPOSALS_FILE_BYTES = 8 * 1024 * 1024;

function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return true;
  return false;
}

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  const flags = {};
  let startIdx = 0;

  if (list.length > 0 && !String(list[0]).startsWith('-')) {
    command = String(list[0] || '').trim().toLowerCase();
    startIdx = 1;
  }

  for (let i = startIdx; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      return { error: `未知位置参数：${token}`, command, flags };
    }

    const eqIdx = token.indexOf('=');
    const hasInline = eqIdx > 2;
    const key = hasInline ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = hasInline ? token.slice(eqIdx + 1) : '';
    if ((command === 'redact-search-cache' || command === 'redact-secrets') && Object.hasOwn(flags, key)) {
      return { error: '清洗参数不能重复', command, flags };
    }
    if (['import-proposals', 'report'].includes(command) && Object.hasOwn(flags, key)) {
      return { error: '提炼参数不能重复', command, flags };
    }

    if (BOOL_FLAGS.has(key)) {
      if (hasInline) {
        const lower = inlineVal.trim().toLowerCase();
        flags[key] = lower !== 'false' && lower !== '0';
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      let val = '';
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          return { error: `参数 --${key} 缺少值`, command, flags };
        }
        val = String(next);
        i += 1;
      }
      if (!val.trim()) {
        return { error: `参数 --${key} 不能为空`, command, flags };
      }
      flags[key] = val;
      continue;
    }

    return { error: `未知参数：--${key}`, command, flags };
  }

  return { error: '', command, flags };
}

function createWriters(opts = {}) {
  const writeOut = typeof opts?.stdout === 'function'
    ? opts.stdout
    : (text) => process.stdout.write(text);
  const writeErr = typeof opts?.stderr === 'function'
    ? opts.stderr
    : (text) => process.stderr.write(text);
  return { writeOut, writeErr };
}

function emitJson(writeOut, payload) {
  writeOut(`${JSON.stringify(redactCredentialsDeep(payload).value, null, 2)}\n`);
}

/**
 * 输出顶层缩进、指定数组逐项单行的 JSON。复发明细较长时展开该项，保留每笔证据。
 */
function emitJsonCompactArrays(writeOut, raw, compactKeys) {
  const payload = redactCredentialsDeep(raw).value;
  const keys = Object.keys(payload);
  const lines = ['{'];
  keys.forEach((key, idx) => {
    const value = payload[key];
    const tail = idx < keys.length - 1 ? ',' : '';
    if (compactKeys.has(key) && Array.isArray(value) && value.length > 0) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      value.forEach((item, i) => {
        const compact = JSON.stringify(item);
        const text = Buffer.byteLength(compact) < 8192 - 5
          ? compact : JSON.stringify(item, null, 2).replaceAll('\n', '\n    ');
        lines.push(`    ${text}${i < value.length - 1 ? ',' : ''}`);
      });
      lines.push(`  ]${tail}`);
    } else {
      const body = JSON.stringify(value, null, 2).split('\n').join('\n  ');
      lines.push(`  ${JSON.stringify(key)}: ${body}${tail}`);
    }
  });
  lines.push('}');
  writeOut(`${lines.join('\n')}\n`);
}

function resolveSelfCliPath() {
  try {
    return fileURLToPath(import.meta.url).replace(/\\/g, '/');
  } catch {
    return 'dist/evolution-cli.mjs';
  }
}

function parseSinceDaysFlag(flags) {
  if (flags['since-days'] === undefined) return 7;
  const parsedDays = Number(flags['since-days']);
  if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
    throw new Error(`--since-days 必须为正数，收到：${String(flags['since-days'])}`);
  }
  return parsedDays;
}

function emitUsage(writeOut) {
  const lines = [
    '天工（TianGong）主动演进与记忆 CLI',
    '用法：node dist/evolution-cli.mjs <command> [选项]',
    '',
    '子命令：',
    '  scan              --workspace <abs> [--since-days 7] [--app-data-dir <dir>] [--data-dir <dir>] [--json]',
    '  evidence          --workspace <abs> --cluster <聚类键> [--signal-id <线索编号>] [--since-days 7] [--limit 4] [--app-data-dir <dir>] [--data-dir <dir>] [--json]',
    '  import-proposals  --workspace <abs> --file <proposals.json> [--data-dir <dir>] [--json]',
    '  import-proposals  --run-id <回合编号> --file <本轮目录/proposals.json> [--workspace <abs>] [--data-dir <dir>] [--json]',
    '                    具名回合整批提交 {runId,decisions,proposals}。每个主题一条 {topicKey,verdict,reason,proposalIndexes?,memoryId?}。',
    '                    verdict 为 accepted、merged 或 discarded。提案下标从 0 开始，证据由天工核对并补入。',
    '  report            [--workspace <abs>] [--before-id <回合编号>] [--limit 30] [--data-dir <dir>] [--json]',
    '  report            (--run-id <回合编号> | --decision-id <判断编号>) [--data-dir <dir>] [--json]',
    '  isolate-verification --workspace <abs> --yes [--data-dir <dir>] [--json] 将独立验收工程的历史及后续证据排除出正式学习，保留审计',
    '  learning          --workspace <abs> --memory <编号> [--since-days 7] [--app-data-dir <dir>] [--data-dir <dir>] [--json] 只读核对命令与编辑机会、送达、尝试和输出',
    '  review-memories   [--workspace <abs>] [--data-dir <dir>] [--json]  只读复审线索与建议，不发起会话或写入提案',
    '  mark-reviewed     --workspace <abs> --until-id <n> --cutoff-ts <ms> [--batch-id <批次编号>] [--app-data-dir <dir>] [--data-dir <dir>] [--json]',
    '  list              --workspace <abs> [--status pending] [--data-dir <dir>] [--json]',
    '  status            [--data-dir <dir>] [--json]',
    '  migrate           [--force] [--data-dir <dir>] [--json]        执行产品迁移（天工目录、记忆文件、存量脱敏）',
    '  migration-status  [--data-dir <dir>] [--json]                  查看迁移结果',
    '  relocate          [--data-dir <dir>] [--json]                  数据归位：旧库与旧技能草案移入天工目录备份（migrate 已包含）',
    '  scan-secrets      [--workspace <abs>] [--data-dir <dir>] [--json] 只读扫描存量库、记忆文件、备份、宿主缓存和显式指定的仓库（未扫全退出码 1，有命中退出码 2）',
    '  redact-secrets    [--workspace <abs>] [--data-dir <dir>] [--json] 清洗凭据并重建索引（独占锁），指定仓库的文件仅报告',
    '  redact-search-cache --data-dir <abs> --id <正整数> --expected-sha256 <原字段摘要> [--json]',
    '                    只清洗指定搜索文档的命令或报错字段并同步全文索引。操作前请备份，校验摘要须与原字段的 UTF-8 字节一致。',
    '  reconcile         [--data-dir <dir>] [--json]                  记忆文件与索引对账',
    '  import-status     [--source claude] [--data-dir <dir>] [--json]  外部来源导入状态（已导入、已跳过、未关联、读取失败）',
    '  import-enable     [--source claude] [--workspace <abs>] [--data-dir <dir>] [--json]  开启导入并立即同步一轮',
    '  import-disable    [--source claude] [--data-dir <dir>] [--json]  关闭导入（已导入的外部记忆停止送达）',
    '  import-sync       [--source claude] [--workspace <abs>] [--data-dir <dir>] [--json]  立即同步一轮',
    '  import-link       --project <编码目录名> (--workspace <abs> | --clear) [--source claude] [--data-dir <dir>] [--json]  手动指定工作区',
    '  convert-external  --id <n> [--scope project|global] [--workspace <abs>] [--data-dir <dir>] [--json]  外部记忆转为天工记忆',
    '  mark-duplicate    --id <n> (--memory <外部记忆编号> | --file <abs> [--section <小节标题>] | --clear) [--note <说明>] [--data-dir <dir>] [--json]',
    '  skills-status     [--scan claude] [--data-dir <dir>] [--json]  技能库、各宿主生成状态、冲突与可收归技能（--scan 显式扫描未开启的宿主）',
    '  skills-host       --host antigravity|claude (--enable | --disable) [--data-dir <dir>] [--json]  开关某宿主的技能生成',
    '  skills-sync       [--now] [--host <宿主>] [--name <技能>] [--overwrite <技能>] [--data-dir <dir>] [--json]',
    '                    生成到已启用的宿主；不带 --now 时改变技能列表的只在没有热缓存时写；--now 立即写（运行中的会话下一轮重建一次缓存）',
    '  skills-adopt      --name <技能> --hosts antigravity,claude [--primary <宿主>] --yes [--data-dir <dir>] [--json]  收归宿主已有技能',
    '  rules-status      [--data-dir <dir>] [--json]                  常驻规则接入状态',
    '  rules-connect     --yes [--now] [--data-dir <dir>] [--json]    在宿主用户级规则末尾加一行引用 ~/.tiangong/rules/global.md',
    '  rules-disconnect  --yes [--now] [--data-dir <dir>] [--json]    只删除这一行引用',
    '  （宿主目录可用 --app-data-dir / --config-root / --claude-config-dir 指定，缺省为本机默认位置）',
    '',
    '退出码：0=成功 | 1=致命错误或全量拒绝 | 2=部分接受'
  ];
  writeOut(`${lines.join('\n')}\n`);
}

function resolveEffectiveDataDir(flags, opts) {
  const flagDir = typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
    ? flags['data-dir'].trim()
    : '';
  if (flagDir) return resolve(flagDir);
  if (typeof opts?.dataDir === 'string' && opts.dataDir.trim()) {
    return resolve(opts.dataDir.trim());
  }
  return resolvePluginDataDir();
}

function resolveRequiredWorkspace(flags) {
  const raw = typeof flags.workspace === 'string' ? flags.workspace.trim() : '';
  if (!raw) {
    throw new Error('缺少必需参数：--workspace <abs>');
  }
  const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
  if (unsafeMemoryPath(raw) || unsafeMemoryPath(normRoot)) throw new Error('工作区路径含疑似凭据，已取消操作');
  const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
  return { normRoot, wsHash };
}

function positiveId(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('编号和条数必须为正整数');
  return Number(value);
}

function readProposalsJsonFile(rawPath, dataDir) {
  const cleanPath = String(rawPath || '').trim();
  if (!cleanPath) {
    throw new Error('缺少必需参数：--file <proposals.json>');
  }
  const absPath = resolve(cleanPath);
  const rel = relative(getEvolveRunsRoot({ dataDir }), absPath);
  if (!rel.startsWith('..' + sep) && !isAbsolute(rel)) {
    throw new Error('本轮目录中的结果必须带 --run-id 提交');
  }
  if (unsafeMemoryPath(absPath)) throw new Error('提案路径含疑似凭据，已取消操作');
  const st = requirePlainPath(absPath);
  if (st.size > MAX_PROPOSALS_FILE_BYTES) {
    throw new Error(`提案文件超过 ${MAX_PROPOSALS_FILE_BYTES} 字节上限`);
  }
  const buf = readFileSyncWithRetry(absPath, { encoding: null });
  const after = requirePlainPath(absPath);
  if (!buf || buf.length !== st.size || st.dev !== after.dev || st.ino !== after.ino || st.mtimeMs !== after.mtimeMs) {
    throw new Error('提案文件读取失败或已变化');
  }
  if (hasBomPrefix(buf)) {
    throw new Error(`提案文件包含 UTF-8/UTF-16 BOM，已拒绝读取：${absPath}`);
  }
  let parsed;
  try {
    parsed = parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {
    throw new Error('提案文件 JSON 解析失败，请检查编码、重复键和数值');
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.proposals)) {
    if (Object.hasOwn(parsed, 'runId') || Object.hasOwn(parsed, 'decisions')) {
      throw new Error('提交本轮结果必须指定 --run-id');
    }
    return parsed.proposals;
  }
  throw new Error('提案文件根节点必须为 JSON 数组（或包含 proposals 数组的对象）');
}

/**
 * 可单测 CLI 主入口
 * @param {string[]} argv
 * @param {{ dataDir?: string, now?: number, stdout?: (text: string) => void, stderr?: (text: string) => void }} [opts]
 * @returns {Promise<number>}
 */
export async function runEvolutionCli(argv = process.argv.slice(2), opts = {}) {
  const { writeOut } = createWriters(opts);
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    emitUsage(writeOut);
    return EVOLUTION_CLI_EXIT_CODES.OK;
  }

  const { error, command, flags } = parseCliArgs(list);
  if (flags.help) {
    emitUsage(writeOut);
    return EVOLUTION_CLI_EXIT_CODES.OK;
  }
  if (error) {
    const cleaning = command === 'redact-search-cache' || command === 'redact-secrets';
    emitJson(writeOut, { ok: false, command: command || '', error: cleaning ? '清洗参数无效，请核对命令帮助' : error });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }
  if (!command) {
    emitJson(writeOut, { ok: false, command: '', error: '缺少子命令（运行 --help 查看全部子命令）' });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }

  const dataDir = resolveEffectiveDataDir(flags, opts);
  const nowMs = Number.isFinite(Number(opts?.now)) && Number(opts.now) > 0
    ? Math.trunc(Number(opts.now))
    : Date.now();

  try {
    if (unsafeMemoryPath(dataDir)) throw new Error('数据目录含疑似凭据，已取消操作');
    const appRoot = flags['app-data-dir'] || opts?.appDataDir;
    const appDataDir = typeof appRoot === 'string' && appRoot.trim() ? resolve(appRoot.trim()) : undefined;
    if (['scan', 'evidence', 'learning', 'mark-reviewed', 'import-proposals'].includes(command) && appDataDir && unsafeMemoryPath(appDataDir)) {
      throw new Error('会话目录含疑似凭据，已取消操作');
    }
    if (command === 'learning') {
      const { wsHash } = resolveRequiredWorkspace(flags);
      const result = learningEvidence({ dataDir, appDataDir, wsHash, memoryId: positiveId(flags.memory),
        sinceDays: parseSinceDaysFlag(flags), now: nowMs });
      emitJson(writeOut, result);
      return result.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }
    if (command === 'scan') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      const sinceDays = parseSinceDaysFlag(flags);
      const scanRes = scanWorkspaceEvolution({
        dataDir,
        appDataDir,
        workspaceRoot: normRoot,
        sinceDays,
        now: nowMs
      });
      const cliPath = resolveSelfCliPath();
      if (unsafeMemoryPath(cliPath)) throw new Error('命令路径含疑似凭据，已取消操作');
      const dataDirArg = typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
        ? ` --data-dir "${dataDir.replace(/\\/g, '/')}"`
        : '';
      const appArg = formatEvolveAppDirArgument(appDataDir);
      const review = scanRes.review
        ? {
            ...scanRes.review,
            command: `node "${cliPath}" mark-reviewed --workspace "${scanRes.workspaceRoot}" --until-id ${scanRes.review.untilId} --cutoff-ts ${scanRes.review.cutoffTs} --batch-id ${scanRes.review.batchId}${appArg}${dataDirArg} --json`
          }
        : null;
      emitJsonCompactArrays(
        writeOut,
        {
          ok: true,
          ...scanRes,
          review,
          evidenceCommand: `node "${cliPath}" evidence --workspace "${scanRes.workspaceRoot}" --since-days ${scanRes.sinceDays} --cluster "<聚类键>"${appArg}${dataDirArg} --json`
        },
        new Set(['clusters', 'coverage', 'staleAnchors'])
      );
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'evidence') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      const sinceDays = parseSinceDaysFlag(flags);
      const clusterKey = typeof flags.cluster === 'string' ? flags.cluster.trim() : '';
      if (!clusterKey) {
        throw new Error('缺少必需参数：--cluster <聚类键>');
      }
      let limit = 4;
      if (flags.limit !== undefined) {
        limit = Number(flags.limit);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new Error(`--limit 必须为正整数，收到：${String(flags.limit)}`);
        }
      }
      const evidence = collectClusterEvidence({
        dataDir,
        appDataDir,
        signalId: flags['signal-id'] === undefined ? null : Number(flags['signal-id']),
        workspaceRoot: normRoot,
        clusterKey,
        sinceDays,
        limit,
        now: nowMs
      });
      emitJsonCompactArrays(writeOut, { ok: evidence.found, ...evidence }, new Set(['items', 'availableKeys']));
      return evidence.found ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'mark-reviewed') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      if (flags['until-id'] === undefined || flags['cutoff-ts'] === undefined) {
        throw new Error('缺少必需参数：--until-id <n> 与 --cutoff-ts <ms>（请原样执行 scan 输出的 review.command）');
      }
      const untilId = Number(flags['until-id']);
      const cutoffTs = Number(flags['cutoff-ts']);
      const summary = withExclusiveLock(
        () => markWorkspaceEvolveReviewed({
          dataDir,
          appDataDir,
          workspaceRoot: normRoot,
          untilId,
          cutoffTs,
          batchId: flags['batch-id'],
          now: nowMs
        }),
        { dataDir, now: nowMs }
      );
      emitJson(writeOut, { ok: true, ...summary });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'isolate-verification') {
      if (!flags.yes) throw new Error('仅限独立验收工程；将排除该工作区历史及后续学习证据，确认后加 --yes');
      resolveRequiredWorkspace(flags);
      const result = registerVerificationWorkspace(flags.workspace.trim(), { dataDir, now: nowMs });
      emitJson(writeOut, result);
      return result.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }
    if (command === 'review-memories') {
      const result = reviewMemories({
        dataDir, now: nowMs, policy: readEvolutionPolicy({ dataDir }),
        workspaceHash: flags.workspace ? resolveRequiredWorkspace(flags).wsHash : undefined
      });
      emitJson(writeOut, result);
      return result.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }
    if (command === 'report') {
      const runId = flags['run-id'];
      const decisionId = flags['decision-id'];
      if (runId && decisionId || (runId || decisionId) && (flags.workspace || flags.limit || flags['before-id'])) {
        throw new Error('报告列表和详情请分开查询，每次只指定一个回合或判断编号');
      }
      const result = runId ? getEvolutionReport({ dataDir, runId: positiveId(runId) })
        : decisionId ? getEvolutionDecision({ dataDir, decisionId: positiveId(decisionId) })
        : listEvolutionReports({
            dataDir, workspaceHash: flags.workspace ? resolveRequiredWorkspace(flags).wsHash : undefined,
            limit: flags.limit ? positiveId(flags.limit) : undefined,
            beforeId: flags['before-id'] ? positiveId(flags['before-id']) : undefined
          });
      emitJson(writeOut, result);
      return result.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'import-proposals') {
      if (flags['decision-id'] || flags['before-id']) throw new Error('提交提炼结果请指定 --run-id');
      if (typeof flags.file !== 'string' || !flags.file.trim()) {
        throw new Error('缺少必需参数：--file <proposals.json>');
      }
      const settings = loadSettings({ dataDir });
      const inboxSoftCap = Number(settings?.modules?.quotaGuard?.evolution?.inboxSoftCap) || 100;
      if (flags['run-id']) {
        const result = importEvolutionReport({
          dataDir, appDataDir, now: nowMs, inboxSoftCap, file: flags.file, runId: positiveId(flags['run-id']),
          workspaceHash: flags.workspace ? resolveRequiredWorkspace(flags).wsHash : undefined
        });
        emitJson(writeOut, result);
        return result.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      const { normRoot, wsHash } = resolveRequiredWorkspace(flags);
      const items = readProposalsJsonFile(flags.file, dataDir);

      const summary = withExclusiveLock(
        () => {
          let accepted = 0;
          let deduplicated = 0;
          const rejected = [];

          for (let index = 0; index < items.length; index += 1) {
            const rawItem = items[index];
            if (rawItem?.evidence?.source === 'evolve_report' || rawItem?.runId !== undefined ||
                rawItem?.decisions !== undefined) {
              rejected.push({ index, reason: '具名回合必须带 --run-id 提交，证据由天工核对并补入' });
              continue;
            }
            const v = validateProposalInput(rawItem);
            if (!v.ok) {
              rejected.push({ index, reason: v.reason });
              continue;
            }
            if (v.value.workspaceHash && v.value.workspaceHash !== wsHash) {
              rejected.push({ index, reason: 'workspaceHash 与 --workspace 不匹配' });
              continue;
            }
            const proposal = {
              ...v.value,
              workspaceHash: wsHash
            };
            const res = createInboxProposal(proposal, {
              dataDir,
              inboxSoftCap,
              skipIfLocked: false,
              now: nowMs
            });
            if (res.rejected) {
              rejected.push({ index, reason: res.reason || 'rejected' });
            } else if (res.deduplicated) {
              deduplicated += 1;
            } else if (res.id) {
              accepted += 1;
            } else {
              rejected.push({ index, reason: 'insert_failed' });
            }
          }

          return { accepted, deduplicated, rejected };
        },
        { dataDir, now: nowMs }
      );

      const totalOk = summary.accepted + summary.deduplicated;
      if (totalOk > 0) {
        recordWorkspaceMeta(wsHash, { workspaceRoot: normRoot, dataDir, now: nowMs });
      }
      let exitCode = EVOLUTION_CLI_EXIT_CODES.OK;
      if (items.length > 0) {
        if (summary.rejected.length === 0) {
          exitCode = EVOLUTION_CLI_EXIT_CODES.OK;
        } else if (totalOk > 0) {
          exitCode = EVOLUTION_CLI_EXIT_CODES.PARTIAL;
        } else {
          exitCode = EVOLUTION_CLI_EXIT_CODES.ERROR;
        }
      }

      emitJson(writeOut, {
        ok: exitCode !== EVOLUTION_CLI_EXIT_CODES.ERROR,
        workspaceHash: wsHash,
        accepted: summary.accepted,
        deduplicated: summary.deduplicated,
        rejected: summary.rejected
      });
      return exitCode;
    }

    if (command === 'list') {
      const { wsHash } = resolveRequiredWorkspace(flags);
      let status = '';
      if (flags.status !== undefined) {
        const cleanStatus = String(flags.status).trim().toLowerCase();
        if (!VALID_STATUS_SET.has(cleanStatus)) {
          throw new Error(`--status 仅允许 pending | approved | rejected，收到：${String(flags.status)}`);
        }
        status = cleanStatus;
      }

      const proposals = listInboxProposals({
        dataDir,
        workspaceHash: wsHash,
        ...(status ? { status } : {})
      });
      emitJson(writeOut, {
        ok: true,
        workspaceHash: wsHash,
        status: status || 'all',
        count: proposals.length,
        proposals
      });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'status') {
      const dbPath = getEvolutionDbPath(dataDir);
      const summary = getEvolutionSummary({ dataDir });
      const lockState = isExclusiveLockActive({ dataDir, now: nowMs });
      emitJson(writeOut, {
        ok: true,
        dataDir,
        dbPath,
        dbExists: summary.dbExists,
        summary,
        exclusiveLock: lockState
      });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'migrate') {
      const res = runProductMigration({ dataDir, now: nowMs, force: Boolean(flags.force) });
      const relocation = res.ok !== false ? relocateTiangongData({ dataDir, now: nowMs }) : null;
      // 产品标记不代表所有旧件已安全归位，独立复扫后才对外报告完成。
      const finalScan = relocation?.done ? scanAllSecrets({ dataDir }) : null;
      const verification = finalScan ? { ok: finalScan.ok, clean: finalScan.clean, total: finalScan.total } : null;
      const ok = res.ok !== false && relocation?.ok === true && verification?.clean === true;
      emitJson(writeOut, { ...res, ok, relocation, verification });
      return ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'relocate') {
      const res = relocateTiangongData({ dataDir, now: nowMs });
      const ok = res.ok && res.done;
      emitJson(writeOut, { ...res, ok });
      return ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'migration-status') {
      emitJson(writeOut, { ok: true, ...getProductMigrationStatus({ dataDir }) });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'scan-secrets') {
      // 严格只读：不迁移旧库、不升级库结构；范围含数据库（含字节级残留）、记忆文件、备份与宿主缓存
      const workspaceRoot = flags.workspace === undefined ? '' : resolveRequiredWorkspace(flags).normRoot;
      const res = scanAllSecrets({ dataDir, workspaceRoot });
      if (!res.ok || res.database?.error || res.memoryFiles?.failed) {
        emitJson(writeOut, { ...res, ok: false, clean: false });
        return EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      emitJson(writeOut, res);
      return res.clean && res.total === 0 ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.PARTIAL;
    }

    if (command === 'redact-search-cache') {
      // 不走全局锁和维护入口。单库的路径、内容版本及排他锁由维护函数核实。
      const id = Number(flags.id);
      const expectedSha256 = String(flags['expected-sha256'] || '').toLowerCase();
      if (Object.keys(flags).some(k => !['data-dir', 'id', 'expected-sha256', 'json'].includes(k)) ||
          !isAbsolute(flags['data-dir'] || '') || !/^[1-9]\d*$/.test(flags.id || '') ||
          !Number.isSafeInteger(id) || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
        emitJson(writeOut, { ok: false, error: '需指定数据目录绝对路径、文档编号和原字段的 SHA-256 摘要' });
        return EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      const res = redactSearchCacheEntry({ dataDir: flags['data-dir'], id, expectedSha256 });
      emitJson(writeOut, res);
      return res.ok && res.verified ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'redact-secrets') {
      if (Object.keys(flags).some(k => !['data-dir', 'workspace', 'json'].includes(k))) {
        emitJson(writeOut, { ok: false, error: '全量清洗不支持指定范围。未执行清洗，请核对命令帮助。' });
        return EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      const workspaceRoot = flags.workspace === undefined ? '' : resolveRequiredWorkspace(flags).normRoot;
      const res = withExclusiveLock(
        () => redactAllSecrets({ dataDir, workspaceRoot, skipIfLocked: false, now: nowMs }),
        { dataDir, now: nowMs }
      );
      emitJson(writeOut, { ...res, ok: res.ok !== false });
      return res.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'reconcile') {
      const res = reconcileMemoryFiles({ dataDir, now: nowMs });
      emitJson(writeOut, { ...res, ok: res.ok !== false });
      return res.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command.startsWith('import-')) {
      const sourceId = typeof flags.source === 'string' && flags.source.trim() ? flags.source.trim() : 'claude';
      if (!EXTERNAL_SOURCE_IDS.includes(sourceId)) throw new Error(`未知的外部来源：${sourceId}`);
      const adapterOpts = typeof flags['claude-config-dir'] === 'string' && flags['claude-config-dir'].trim()
        ? { claudeConfigDir: resolve(flags['claude-config-dir'].trim()) }
        : (typeof opts?.claudeConfigDir === 'string' && opts.claudeConfigDir.trim() ? { claudeConfigDir: opts.claudeConfigDir.trim() } : {});
      const workspaceRoots = typeof flags.workspace === 'string' && flags.workspace.trim() ? [resolveRequiredWorkspace(flags).normRoot] : [];
      const base = { dataDir, now: nowMs, adapterOpts, workspaceRoots };
      if (command === 'import-status') {
        emitJson(writeOut, { ok: true, source: getExternalSourceStatus(sourceId, base) });
        return EVOLUTION_CLI_EXIT_CODES.OK;
      }
      if (command === 'import-enable' || command === 'import-disable') {
        const enable = command === 'import-enable';
        if (enable && !getExternalSourceStatus(sourceId, { ...base, detect: false }).available) {
          throw new Error(`未检测到 ${sourceId} 配置目录，不能开启导入`);
        }
        const switched = setExternalSourceEnabled(sourceId, enable, base);
        if (!switched.ok) throw new Error(switched.message || '修改导入开关失败');
        const sync = enable ? syncExternalSource(sourceId, base) : null;
        emitJson(writeOut, { ok: sync?.ok !== false, enabled: enable, sync, source: getExternalSourceStatus(sourceId, base) });
        return sync?.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : EVOLUTION_CLI_EXIT_CODES.OK;
      }
      if (command === 'import-sync') {
        const sync = syncExternalSource(sourceId, base);
        emitJson(writeOut, { ok: sync.ok !== false, sync, source: getExternalSourceStatus(sourceId, base) });
        return sync.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : EVOLUTION_CLI_EXIT_CODES.OK;
      }
      if (command === 'import-link') {
        const projectKey = typeof flags.project === 'string' ? flags.project.trim() : '';
        if (!projectKey) throw new Error('缺少必需参数：--project <编码目录名>');
        if (!flags.clear && !(typeof flags.workspace === 'string' && flags.workspace.trim())) {
          throw new Error('缺少参数：--workspace <abs>（取消手动关联用 --clear）');
        }
        const linked = linkExternalProject(sourceId, projectKey, flags.clear ? '' : flags.workspace.trim(), { dataDir });
        if (!linked.ok) throw new Error(linked.message || '手动关联失败');
        const sync = syncExternalSource(sourceId, base);
        emitJson(writeOut, { ok: sync.ok !== false, linked, sync });
        return sync.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : EVOLUTION_CLI_EXIT_CODES.OK;
      }
    }

    if (command.startsWith('skills-') || command.startsWith('rules-')) {
      const hostOpts = {
        dataDir,
        now: nowMs,
        ...(typeof flags['app-data-dir'] === 'string' && flags['app-data-dir'].trim() ? { appDataDir: resolve(flags['app-data-dir'].trim()) } : {}),
        ...(typeof flags['config-root'] === 'string' && flags['config-root'].trim() ? { configRoot: resolve(flags['config-root'].trim()) } : {}),
        ...(typeof flags['claude-config-dir'] === 'string' && flags['claude-config-dir'].trim()
          ? { claudeConfigDir: resolve(flags['claude-config-dir'].trim()) }
          : (typeof opts?.claudeConfigDir === 'string' && opts.claudeConfigDir.trim() ? { claudeConfigDir: opts.claudeConfigDir.trim() } : {})),
        ...(opts?.cacheStateFn ? { cacheStateFn: opts.cacheStateFn } : {}),
        settings: loadSettings({ dataDir })
      };
      const listFlag = (key) => (typeof flags[key] === 'string' ? flags[key].split(',').map((x) => x.trim()).filter(Boolean) : null);
      if (command === 'skills-status') {
        const scanHosts = listFlag('scan');
        if (scanHosts) scanHosts.forEach((h) => { if (!SKILL_HOST_IDS.includes(h)) throw new Error(`未知的宿主：${h}`); });
        emitJson(writeOut, { ok: true, ...getSkillLibraryStatus({ ...hostOpts, ...(scanHosts ? { scanHosts } : {}) }) });
        return EVOLUTION_CLI_EXIT_CODES.OK;
      }
      if (command === 'skills-host') {
        const host = typeof flags.host === 'string' ? flags.host.trim() : '';
        if (!SKILL_HOST_IDS.includes(host)) throw new Error(`--host 仅允许 ${SKILL_HOST_IDS.join(' | ')}`);
        if (Boolean(flags.enable) === Boolean(flags.disable)) throw new Error('需要 --enable 或 --disable 之一');
        const res = setSkillHostEnabled(host, Boolean(flags.enable), hostOpts);
        emitJson(writeOut, res);
        return res.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      if (command === 'skills-sync') {
        const hosts = listFlag('host');
        if (hosts) hosts.forEach((h) => { if (!SKILL_HOST_IDS.includes(h)) throw new Error(`未知的宿主：${h}`); });
        const res = syncSkillLibrary({
          ...hostOpts,
          mode: flags.now ? 'now' : 'auto',
          ...(hosts ? { hosts } : {}),
          ...(listFlag('name') ? { names: listFlag('name') } : {}),
          force: listFlag('overwrite') || []
        });
        emitJson(writeOut, res);
        return res.ok === false ? EVOLUTION_CLI_EXIT_CODES.ERROR : (res.conflicts > 0 ? EVOLUTION_CLI_EXIT_CODES.PARTIAL : EVOLUTION_CLI_EXIT_CODES.OK);
      }
      if (command === 'skills-adopt') {
        if (!flags.yes) throw new Error('收归会把宿主副本改为由天工生成（原副本先备份），确认后加 --yes 执行');
        const name = typeof flags.name === 'string' ? flags.name.trim() : '';
        const hosts = listFlag('hosts') || [];
        const res = adoptHostSkill({ name, hosts, primaryHost: typeof flags.primary === 'string' ? flags.primary.trim() : '' }, hostOpts);
        emitJson(writeOut, res);
        return res.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
      if (command === 'rules-status') {
        emitJson(writeOut, { ok: true, ...getResidentRuleStatus(hostOpts) });
        return EVOLUTION_CLI_EXIT_CODES.OK;
      }
      if (command === 'rules-connect' || command === 'rules-disconnect') {
        if (!flags.yes) throw new Error('会修改宿主用户级规则文件，确认后加 --yes 执行');
        const res = requestResidentRuleChange(command === 'rules-connect' ? 'connect' : 'disconnect', { ...hostOpts, mode: flags.now ? 'now' : 'auto' });
        emitJson(writeOut, { ...res, status: getResidentRuleStatus(hostOpts) });
        return res.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
      }
    }

    if (command === 'convert-external') {
      const id = Number(flags.id);
      if (!Number.isInteger(id) || id <= 0) throw new Error('缺少必需参数：--id <n>');
      const res = convertExternalMemory({
        id,
        scope: flags.scope === 'global' ? 'global' : 'project',
        workspaceRoot: typeof flags.workspace === 'string' ? flags.workspace.trim() : ''
      }, { dataDir, now: nowMs, actor: 'cli' });
      emitJson(writeOut, res);
      return res.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'mark-duplicate') {
      const id = Number(flags.id);
      if (!Number.isInteger(id) || id <= 0) throw new Error('缺少必需参数：--id <n>');
      let target = null;
      if (!flags.clear) {
        const memoryId = Number(flags.memory);
        const filePath = typeof flags.file === 'string' ? flags.file.trim() : '';
        if (!(Number.isInteger(memoryId) && memoryId > 0) && !filePath) {
          throw new Error('需要 --memory <外部记忆编号> 或 --file <abs>（清除标注用 --clear）');
        }
        target = {
          ...(Number.isInteger(memoryId) && memoryId > 0 ? { memoryId } : { filePath: resolve(filePath) }),
          ...(typeof flags.section === 'string' ? { section: flags.section } : {}),
          ...(typeof flags.note === 'string' ? { note: flags.note } : {})
        };
      }
      const res = markMemoryDuplicate({ id, target }, { dataDir, now: nowMs, actor: 'cli' });
      emitJson(writeOut, res);
      return res.ok ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    emitJson(writeOut, { ok: false, command, error: `未知子命令：${command}` });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  } catch (err) {
    emitJson(writeOut, {
      ok: false,
      command,
      error: String(err?.message || err || 'unknown_error')
    });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runEvolutionCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${redactCredentialText(err?.message || String(err))}\n`);
    process.exitCode = EVOLUTION_CLI_EXIT_CODES.ERROR;
  });
}
