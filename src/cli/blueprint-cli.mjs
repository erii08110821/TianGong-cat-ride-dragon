/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图确定性 CLI（打包至 dist/blueprint-cli.mjs）
 *
 * 子命令：
 * - init         读取蓝图 JSON（--file / --stdin）或参数，体检落盘 .tiangong/swarm-blueprint.json、渲染执行板并按需联动 /relay
 * - validate     对已有或待导入蓝图运行确定性代码体检（writeScopes 重叠 / DAG 环 / 5 段完整性）
 * - approve      解除 needs_confirmation 锁，解锁 swarm.add 派工
 * - advance      推进指定 Phase 的 freeze/build/review/verify/land 或单切片状态（完成 land 时自动联动 /relay）
 * - check-scope  对照 git 改动核查实际改动文件是否越出蓝图声明的 writeScopes
 * - status       查看蓝图当前状态、活跃 Phase 5 段进展与未闭环门禁
 * - render-board 按当前蓝图重新渲染 .tiangong/execution-board.md
 * - close        标记蓝图完结或放弃，并同步清理绑定与关联接力链
 */

import { liveSchedule } from '../core/engineering-runtime.mjs';
import { abortDragonReservation, reserveDragon } from '../modules/cat-ride-dragon/blueprint.mjs';
import { readEngineeringMetrics } from '../core/engineering-metrics.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPluginDataDir } from '../core/settings.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { decodeUtf8Text } from '../core/text-file-encoding.mjs';
import { checkBlueprintDelivery } from '../core/blueprint-evidence.mjs';
import {
  advanceBlueprintStage, computeBlueprintHash, matchPathToScopes,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  closeBlueprint,
  confirmBlueprintAttempt,
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  getBlueprintSchedule,
  getIncompleteBlueprintGates,
  grantSliceRepair,
  initBlueprint,
  invalidateBlueprintTarget,
  manageBlueprintResource,
  migrateBlueprint,
  readBlueprint,
  reassignBlueprintSlice, reviseBlueprint,
  resolveBlueprintPath,
  sanitizeBlueprint,
  setBlueprintPaused,
  syncExecutionBoardFile,
  validateBlueprint
} from '../core/blueprint.mjs';
import {
  CLI_EXIT_CODES,
  exitCodeToOutcome,
  formatDoneLine,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const BOOL_FLAGS = new Set([
  'help',
  'require-approval',
  'save-draft',
  'dry-run',
  'reject-degradation',
  'clean-zero',
  'abandoned',
  'keep-relay',
  'stdin',
  'text',
  'compact'
]);

const VALUE_FLAGS = new Set([
  'workspace',
  'file',
  'kind',
  'title',
  'blueprint',
  'conversation',
  'data-dir',
  'app-data-dir',
  'phase',
  'stage',
  'slice',
  'status',
  'summary',
  'evidence',
  'commit',
  'rounds',
  'base',
  'reason',
  'owner',
  'member',
  'model',
  'attempt',
  'identity',
  'action',
  'resource',
  'scope',
  'holder',
  'contract'
]);

const NON_EMPTY_VALUE_FLAGS = new Set([
  'workspace',
  'file',
  'blueprint',
  'rounds',
  'phase',
  'stage',
  'slice',
  'status',
  'base',
  'attempt',
  'resource',
  'action'
]);

function parseBoolLiteral(rawVal) {
  const lower = String(rawVal ?? '').trim().toLowerCase();
  if (lower === 'false' || lower === '0') return false;
  if (lower === 'true' || lower === '1') return true;
  return null;
}

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  const flags = {};
  let parseError = '';
  let startIdx = 0;

  if (list.length > 0 && !String(list[0]).startsWith('-')) {
    command = redactCredentialText(list[0]).trim().toLowerCase();
    startIdx = 1;
  }

  for (let i = startIdx; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) continue;

    const eqIdx = token.indexOf('=');
    const hasInline = eqIdx > 2;
    const key = hasInline ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = hasInline ? token.slice(eqIdx + 1) : '';

    if (key === 'json') {
      if (hasInline) {
        const asBool = parseBoolLiteral(inlineVal);
        flags.json = asBool !== null ? asBool : inlineVal;
      } else {
        const next = list[i + 1];
        const canConsumePayload = (command === 'init' || command === 'validate') &&
          next !== undefined &&
          !String(next).startsWith('-');
        if (canConsumePayload) {
          const asBool = parseBoolLiteral(next);
          flags.json = asBool !== null ? asBool : String(next);
          i += 1;
        } else {
          flags.json = true;
        }
      }
      continue;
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
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          if (!parseError) parseError = `参数 --${key} 缺少值`;
          continue;
        }
        val = String(next);
        i += 1;
      }
      if (NON_EMPTY_VALUE_FLAGS.has(key) && !val.trim()) {
        if (!parseError) parseError = `参数 --${key} 不能为空`;
        continue;
      }
      flags[key] = val;
      continue;
    }

    // 兼容未列举扩展参数
    if (hasInline) {
      flags[key] = inlineVal;
    } else {
      const next = list[i + 1];
      if (next !== undefined && !String(next).startsWith('--') && String(next) !== '-h') {
        flags[key] = String(next);
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags, parseError };
}

function tryReadGitHead(workspaceRoot) {
  if (!workspaceRoot) return '';
  try {
    return execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
  } catch {
    return '';
  }
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolveStdin(raw));
    process.stdin.on('error', () => resolveStdin(''));
  });
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(redactCredentialsDeep(obj).value, null, 2) + '\n');
}

function appendAcceptanceCriteriaTextLines(textLines, criteria) {
  if (!Array.isArray(criteria) || criteria.length === 0) return;
  textLines.push(`原始验收锚点（${criteria.length} 项）：`);
  for (const item of criteria) {
    textLines.push(`- [ ] ${item}`);
  }
}

function outputBlueprint(payload, exitCode, { compact = false, outcome = '', textLines = [], doneFields = {} } = {}, ctx) {
  const resolvedOutcome = outcome || exitCodeToOutcome(exitCode);
  if (payload.ok && payload.blueprint?.kind === 'engineering' && !payload.schedule && payload.command !== 'validate') {
    const sch = liveSchedule(payload.blueprint, ctx, { inspectRecovery: false });
    payload.dispatch = { report: sch.report, batch: sch.batch.map(s => s.id), suggestions: sch.suggestions,
      policy: sch.policy, reading: sch.reading, experience: sch.experience, deferred: sch.deferred };
    if (compact) textLines.push(...sch.report.lines, ...(sch.experience || []));
  }
  if (compact) {
    const lines = [];
    for (const raw of textLines) {
      const clean = sanitizeTerminalText(redactCredentialText(raw), { singleLine: true });
      if (clean) lines.push(clean);
    }
    lines.push(formatDoneLine('blueprint', {
      cmd: payload.command || 'unknown',
      ok: Boolean(payload.ok),
      exit: exitCode,
      outcome: resolvedOutcome,
      ...redactCredentialsDeep(doneFields).value
    }));
    process.stdout.write(lines.join('\n') + '\n');
  } else {
    printJson({
      ...payload,
      exitCode,
      outcome: resolvedOutcome
    });
  }
  return exitCode;
}

function printUsage() {
  process.stdout.write([
    '天工（TianGong）依赖驱动工程施工蓝图 CLI（v3 / v1、v2 只读迁移）',
    '用法：node dist/blueprint-cli.mjs <init|validate|approve|migrate|revise|pause|resume|reassign|grant-repair|reserve-dragon|abort-dragon|confirm|resource|invalidate|advance|check-scope|check-acceptance|status|render-board|close> [选项]',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --file <JSON路径>           init / validate 读取的蓝图 JSON 文件（亦可用 --stdin）',
    '  --kind <engineering|research> 快捷覆盖蓝图类型',
    '  --require-approval          强制进入 needs_confirmation 等用户拍板',
    '  revise --dry-run --file <修订JSON>  仅调整未开工切片；根会话用户批准摘要后去掉 --dry-run 应用',
    '  migrate --dry-run [--file <验收映射JSON>]  安全点预演；去掉 --dry-run 才备份并迁移，之后须批准',
    '  --phase <ID>                advance / check-scope 指定阶段 ID（v2 切片推进自动按全图定位）',
    '  --stage <freeze|build|review|verify|land>  advance 要推进的阶段门',
    '  --slice <ID>                advance / grant-repair / confirm / invalidate 指定切片 ID',
    '  --status <pending|in_progress|in_review|accepted|blocked|completed|skipped> 目标状态',
    '  --member / --owner <名字>   reassign / grant-repair 指定目标工程师',
    '  --model <模型ID>            grant-repair 指定目标工程师模型档位',
    '  --attempt <ID> --identity <标识> confirm 确认派工回执/超时/撤销',
    '  --action <acquire|release> --resource <键> --holder <ID> resource 管理独占资源锁',
    '  --contract <ID>             invalidate 按契约 ID 失效下游证据',
    '  --summary <摘要>            本段完成摘要或说明',
    '  --evidence <实证>           verify 阶段的实机验证证据',
    '  --commit <SHA>              land 阶段的基线提交号（默认自动读取 HEAD）',
    '  --rounds <N>                review 阶段累计审查轮次',
    '  --base <SHA>                check-scope 对比基准提交号',
    '  --abandoned --reason <原因> close / invalidate / grant-repair 说明原因',
    '  --text / --compact          输出防刷屏紧凑文本与单行 tg-done 机器状态（默认 JSON）',
    '',
    '统一退出码：0=成功 | 1=运行错误或体检失败 | 2=参数/用法错误 | 3=带告警完成（如越界或建议换棒） | 4=需人工决策门禁（禁盲目重试）'
  ].join('\n') + '\n');
}

async function readBlueprintInputFromFlags(flags) {
  let rawText = '';
  if (typeof flags.file === 'string' && flags.file.trim()) {
    const abs = resolve(flags.file.trim());
    if (!existsSync(abs)) {
      throw new Error(`找不到蓝图输入文件：${abs}`);
    }
    rawText = decodeUtf8Text(readFileSync(abs));
    if (rawText === null) throw new CliUsageError('蓝图输入不是有效 UTF-8，请另存后重试');
  } else if (flags.stdin) {
    rawText = await readStdinUtf8();
  } else if (typeof flags.json === 'string' && flags.json.trim()) {
    rawText = flags.json;
  } else {
    throw new CliUsageError('请通过 --file <蓝图JSON路径> 或 --stdin 提供蓝图内容');
  }
  const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  if (typeof flags.kind === 'string' && flags.kind.trim()) {
    parsed.kind = flags.kind.trim();
  }
  if (typeof flags.title === 'string' && flags.title.trim()) {
    parsed.projectTitle = flags.title.trim();
  }
  return parsed;
}

export async function runBlueprintCli(argv = process.argv.slice(2)) {
  const { command, flags, parseError } = parseCliArgs(argv);
  if (flags.help || !command || command === 'help') {
    printUsage();
    return CLI_EXIT_CODES.OK;
  }

  const compact = Boolean((flags.text || flags.compact) && flags.json !== true);
  if (parseError) {
    return outputBlueprint(
      { ok: false, command, error: parseError },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! ${parseError}`], doneFields: { code: 'INVALID_USAGE' } }
    );
  }
  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();
  const blueprintPath = typeof flags.blueprint === 'string' && flags.blueprint.trim()
    ? resolve(flags.blueprint.trim())
    : '';
  const conversationId = String(flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const appDataDir = typeof flags['app-data-dir'] === 'string'
    ? flags['app-data-dir']
    : (process.env.ANTIGRAVITY_APP_DATA_DIR || undefined);

  const context = { dataDir, appDataDir, conversationId, workspaceRoot };
  const emitBlueprintOutput = (payload, exitCode, opts) => outputBlueprint(payload, exitCode, opts, context);
  try {
    if (process.env.ANTIGRAVITY_CONVERSATION_ID && conversationId !== process.env.ANTIGRAVITY_CONVERSATION_ID &&
        !['status','validate','check-scope'].includes(command)) throw new CliUsageError('禁止代其他会话修改工程');
    if (command === 'revise') {
      const revision = await readBlueprintInputFromFlags(flags);
      const res = reviseBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir, revision, dryRun: Boolean(flags['dry-run']) });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact, textLines: !res.ok ? ['! ' + (res.message || res.code)] : [res.before + ' → ' + res.after + '：' + res.reason,
          ...res.changes.map(c => JSON.stringify(c)), res.dryRun ? '待根会话用户单独输入：批准调度修订 ' + res.signature : '调度修订已应用。']
      });
    }
    if (command === 'migrate') {
      const mapping = flags.file || flags.stdin ? await readBlueprintInputFromFlags(flags) : {};
      const res = migrateBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir, mapping, dryRun: Boolean(flags['dry-run']) });
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (!res.dryRun && res.blueprint?.status === 'needs_confirmation' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = res.ok
        ? [res.dryRun ? ['只读预演，待核实：' + res.pending?.join('、'), ...(res.issues || [])].join('；') : res.migrated
            ? `蓝图已安全迁移至 v3（原版备份：${res.backupPath || '-'}，状态：${res.blueprint?.status || ''}）`
            : '蓝图已是 v3，无需迁移。']
        : [`! ${res.message || res.code || '蓝图迁移失败'}`];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { migrated: Boolean(res.migrated), status: res.blueprint?.status || '', code: res.code || '' }
      });
    }
    if (command === 'grant-repair') {
      const res = grantSliceRepair({
        workspaceRoot,
        blueprintPath,
        conversationId,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        memberName: typeof flags.member === 'string' ? flags.member : (typeof flags.owner === 'string' ? flags.owner : ''),
        model: typeof flags.model === 'string' ? flags.model : '',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir,
        appDataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `已向 ${flags.member || flags.owner} 授予切片 ${res.sliceId} 受控修复权（${res.attemptId}）` : `! ${res.message || res.code}`],
        doneFields: { attemptId: res.attemptId || '', sliceId: res.sliceId || '', code: res.code || '' }
      });
    }
    if (command === 'reserve-dragon' || command === 'abort-dragon') {
      if ((dataDir && resolve(dataDir) !== resolve(getPluginDataDir())) ||
          (flags['app-data-dir'] && (!process.env.ANTIGRAVITY_APP_DATA_DIR ||
            resolve(appDataDir) !== resolve(process.env.ANTIGRAVITY_APP_DATA_DIR)))) {
        return emitBlueprintOutput({ command, ok: false, code: 'DRAGON_HOST_MISMATCH' }, CLI_EXIT_CODES.NEEDS_DECISION);
      }
      const request = { ...context, hostConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
        attemptId: flags.attempt, sliceId: flags.slice };
      const res = command === 'reserve-dragon' ? reserveDragon(request) : abortDragonReservation(request);
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.NEEDS_DECISION, {
        compact, textLines: [res.ok ? res.attemptId : '! ' + res.code], doneFields: { attemptId: res.attemptId || '' },
      });
    }
    if (command === 'confirm') {
      const res = confirmBlueprintAttempt({
        workspaceRoot,
        blueprintPath,
        conversationId,
        attemptId: typeof flags.attempt === 'string' ? flags.attempt : '',
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        memberIdentity: typeof flags.identity === 'string' ? flags.identity : '',
        status: typeof flags.status === 'string' ? flags.status : 'confirmed',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `已更新派工记录 ${res.attempt?.attemptId || ''} -> ${res.attempt?.status || ''}` : `! ${res.message || res.code}`],
        doneFields: { attemptId: res.attempt?.attemptId || '', status: res.attempt?.status || '', code: res.code || '' }
      });
    }
    if (command === 'resource') {
      const res = manageBlueprintResource({
        workspaceRoot,
        blueprintPath,
        conversationId,
        action: typeof flags.action === 'string' ? flags.action : 'acquire',
        resourceKey: typeof flags.resource === 'string' ? flags.resource : '',
        holderId: typeof flags.holder === 'string' ? flags.holder : (typeof flags.owner === 'string' ? flags.owner : (typeof flags.slice === 'string' ? flags.slice : '')),
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `资源 ${flags.resource} ${flags.action || 'acquire'} 成功` : `! ${res.message || res.code}`],
        doneFields: { resource: flags.resource || '', action: flags.action || 'acquire', code: res.code || '' }
      });
    }
    if (command === 'invalidate') {
      const res = invalidateBlueprintTarget({
        workspaceRoot,
        blueprintPath,
        conversationId,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        contractId: typeof flags.contract === 'string' ? flags.contract : '',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `已按依赖图失效下游证据（受影响切片：${(res.impact?.affectedSliceIds || []).join('、') || '无'}）` : `! ${res.message || res.code}`],
        doneFields: { invalidatedSlices: (res.impact?.affectedSliceIds || []).length, code: res.code || '' }
      });
    }
    if (command === 'reassign') {
      const res = reassignBlueprintSlice({ workspaceRoot, blueprintPath, conversationId, sliceId: flags.slice,
        owner: flags.owner, reason: flags.reason, dataDir, appDataDir });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR,
        { compact, textLines: [res.ok ? '已收回原作者写权，替补只能接管原切片' : res.message] });
    }
    if (command === 'pause' || command === 'resume') {
      const res = setBlueprintPaused({ workspaceRoot, blueprintPath, conversationId, paused: command === 'pause', dataDir });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR,
        { compact, textLines: [res.ok ? (res.paused ? '暂停新派工' : '恢复前请对账在途成员') : res.message] });
    }
    if (command === 'init') {
      const input = await readBlueprintInputFromFlags(flags);
      if (conversationId && input.kind !== 'research' && !input.orchestration) {
        const current = readBlueprint(resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir }));
        if (!current || current.orchestration || ['completed', 'abandoned'].includes(current.status)) input.orchestration = 'swarm';
      }
      const res = initBlueprint(input, {
        workspaceRoot,
        blueprintPath,
        conversationId,
        requireApproval: Boolean(flags['require-approval']),
        saveDraftOnError: Boolean(flags['save-draft']),
        dataDir
      });
      const criteria = res.blueprint?.acceptanceCriteria || [];
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (res.status === 'needs_confirmation' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = [];
      if (!res.ok) {
        for (const e of (res.validation?.errors || [])) textLines.push(`! ${e}`);
        if (textLines.length === 0) textLines.push(`! ${res.message || res.code || '蓝图初始化失败'}`);
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      } else if (res.status === 'needs_confirmation') {
        textLines.push('[需人工拍板 · 禁止盲目重试]');
        for (const r of (res.validation?.confirmationReasons || res.confirmationReasons || [])) {
          textLines.push(`- ${r}`);
        }
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      } else {
        textLines.push(`蓝图初始化就绪：${res.blueprint?.projectTitle || ''}（${res.blueprint?.kind || 'engineering'}）`);
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      }
      return emitBlueprintOutput({
        command: 'init',
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        ...res
      }, exitCode, {
        compact,
        textLines,
        doneFields: {
          status: res.status || '',
          code: res.code || '',
          relayLinked: res.relayLinked,
          acceptanceCriteriaCount: criteria.length
        }
      });
    }

    if (command === 'validate') {
      let targetObj = null;
      if (flags.file || flags.stdin || (typeof flags.json === 'string' && flags.json.trim())) {
        targetObj = await readBlueprintInputFromFlags(flags);
      } else {
        const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
        targetObj = readBlueprint(resolved);
      }
      const sanitized = sanitizeBlueprint(targetObj);
      const criteria = sanitized?.acceptanceCriteria || [];
      const validation = validateBlueprint(targetObj);
      const exitCode = !validation.ok
        ? CLI_EXIT_CODES.ERROR
        : (validation.needsConfirmation ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = [];
      if (!validation.ok) {
        for (const e of (validation.errors || [])) textLines.push(`! ${e}`);
      } else if (validation.needsConfirmation) {
        textLines.push('[体检通过但需人工确认]');
        for (const r of (validation.confirmationReasons || [])) textLines.push(`- ${r}`);
      } else {
        textLines.push('蓝图确定性体检通过（无错误、无需阻塞确认）。');
      }
      const planning = validation.ok && sanitized?.kind === 'engineering' && sanitized.version === 3
        ? getBlueprintSchedule({ ...sanitized, status: 'draft' }).suggestions : [];
      for (const s of planning) textLines.push('计划建议（未批准）：' + s.summary);
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      return emitBlueprintOutput({
        ...(planning.length ? { suggestions: planning } : {}),
        ok: validation.ok,
        command: 'validate',
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        validation
      }, exitCode, {
        compact,
        textLines,
        doneFields: {
          errors: (validation.errors || []).length,
          needsConfirmation: Boolean(validation.needsConfirmation),
          acceptanceCriteriaCount: criteria.length
        }
      });
    }

    if (command === 'approve') {
      const res = approveBlueprint({
        appDataDir,
        workspaceRoot,
        blueprintPath,
        conversationId,
        acceptDegradation: flags['reject-degradation'] ? false : true,
        dataDir
      });
      const exitCode = res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
      const textLines = res.ok
        ? [`蓝图已批准解锁：status=${res.blueprint?.status || 'ready'}`]
        : [`! ${res.message || res.code || '蓝图批准失败'}`];
      return emitBlueprintOutput({ command: 'approve', ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { status: res.blueprint?.status || '', code: res.code || '' }
      });
    }

    if (command === 'advance') {
      const stage = typeof flags.stage === 'string' ? flags.stage : '';
      let rounds;
      if (flags.rounds !== undefined) {
        const parsedRounds = Number(flags.rounds);
        if (!Number.isInteger(parsedRounds) || parsedRounds < 0) {
          throw new CliUsageError(`--rounds 需要非负整数，收到：${String(flags.rounds)}`);
        }
        rounds = parsedRounds;
      }
      const commitHash = typeof flags.commit === 'string' && flags.commit.trim()
        ? flags.commit.trim()
        : (stage.toLowerCase() === 'land' ? tryReadGitHead(workspaceRoot) : '');
      const res = advanceBlueprintStage({
        workspaceRoot,
        blueprintPath,
        conversationId,
        phaseId: typeof flags.phase === 'string' ? flags.phase : '',
        stage,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        status: typeof flags.status === 'string' ? flags.status : 'completed',
        summary: typeof flags.summary === 'string' ? flags.summary : '',
        evidence: typeof flags.evidence === 'string' ? flags.evidence : '',
        commitHash,
        rounds,
        cleanZero: flags['clean-zero'] === undefined ? undefined : Boolean(flags['clean-zero']),
        dataDir,
        appDataDir
      });
      let exitCode = CLI_EXIT_CODES.OK;
      let outcome = '';
      if (!res.ok) {
        if (res.code === 'INVALID_STAGE') exitCode = CLI_EXIT_CODES.USAGE;
        else if (res.code === 'BLUEPRINT_NOT_EXECUTABLE') exitCode = CLI_EXIT_CODES.NEEDS_DECISION;
        else exitCode = CLI_EXIT_CODES.ERROR;
      } else if (res.relaySync?.shouldRelay) {
        exitCode = CLI_EXIT_CODES.OK_WITH_WARNINGS;
        outcome = 'relay_recommended';
      }
      const textLines = [];
      if (!res.ok) {
        textLines.push(`! ${res.message || res.code || '推进阶段失败'}`);
      } else {
        if (res.relaySync?.shouldRelay) {
          textLines.push(`[换棒告警 · 免截断] 阶段已完成且触达换棒红线：${(res.relaySync.reasons || []).join('；')}`);
        }
        textLines.push(`已推进阶段 ${res.phase?.id || ''}（蓝图状态：${res.blueprintStatus || ''}）`);
      }
      return emitBlueprintOutput({ command: 'advance', ...res }, exitCode, {
        compact,
        outcome,
        textLines,
        doneFields: {
          phase: res.phase?.id || '',
          blueprintStatus: res.blueprintStatus || '',
          shouldRelay: res.relaySync?.shouldRelay,
          code: res.code || ''
        }
      });
    }

    if (command === 'check-scope') {
      const res = checkBlueprintWorkspaceScope({
        workspaceRoot,
        blueprintPath,
        conversationId,
        phaseId: typeof flags.phase === 'string' ? flags.phase : '',
        baseCommit: typeof flags.base === 'string' ? flags.base : '',
        dataDir
      });
      const outOfScope = Array.isArray(res.outOfScope) ? res.outOfScope : [];
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (outOfScope.length > 0 ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
      const outcome = !res.ok ? '' : (outOfScope.length > 0 ? 'out_of_scope' : '');
      const textLines = [];
      if (!res.ok) {
        textLines.push(`! ${res.message || res.code || '范围核查失败'}`);
      } else if (outOfScope.length > 0) {
        textLines.push(`[越界告警 · 免截断 共 ${outOfScope.length} 个片外文件]`);
        for (const f of outOfScope) textLines.push(`! ${f}`);
      } else {
        textLines.push(`范围核查通过：片内 ${(res.inScope || []).length} 个文件，零越界改动。`);
      }
      return emitBlueprintOutput({ command: 'check-scope', ...res }, exitCode, {
        compact,
        outcome,
        textLines,
        doneFields: {
          inScope: (res.inScope || []).length,
          outOfScope: outOfScope.length,
          code: res.code || ''
        }
      });
    }

    if (command === 'check-acceptance') {
      const bp = readBlueprint(resolveBlueprintPath(conversationId, {workspaceRoot,blueprintPath,dataDir}));
      const phase = bp?.phases.find(p => p.id === flags.phase);
      if (!phase || bp.version !== 3 || bp.approvalHash !== computeBlueprintHash(bp) || !validateBlueprint(bp).ok ||
          !['local','production'].includes(flags.scope || 'local')) throw new CliUsageError('请核实已批准的工程、--phase 与 --scope local|production');
      const result = checkBlueprintDelivery(bp,phase,flags.scope === 'production' ? 'production' : 'verify',
        {dataDir,appDataDir,now:Date.now(),match:matchPathToScopes});
      const checks = result.checks || result.acceptance?.items || [];
      const lines = checks.map(x => x.id + '：' + x.status + '（原始 ' + x.rawStatus + '）' + (x.evidence ? ' ' + x.evidence.reportDigest : ''));
      return emitBlueprintOutput({command,scope:flags.scope || 'local',candidateDigest:phase.checkpoint?.digest, ...result},
        result.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {compact,textLines:[result.message || '当前候选核实通过',...lines]});
    }
    if (command === 'status') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        return emitBlueprintOutput(
          { ok: false, command: 'status', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved },
          CLI_EXIT_CODES.ERROR,
          { compact, textLines: [`! 未找到蓝图文件：${resolved}`], doneFields: { code: 'BLUEPRINT_NOT_FOUND' } }
        );
      }
      const validation = validateBlueprint(bp);
      const activePhase = getActiveBlueprintPhase(bp);
      const activePhases = getActiveBlueprintPhases(bp);
      const schedule = liveSchedule(bp, context, { review: true });
      const incompleteGates = getIncompleteBlueprintGates(bp);
      const criteria = bp.acceptanceCriteria || [];
      const activeIdsText = activePhases.length > 0 ? activePhases.map((p) => `${p.id}(${p.title})`).join('、') : '无';
      const textLines = [
        `蓝图状态：${bp.status}（v${bp.version || 1} ${bp.kind}），活跃阶段：${activeIdsText}，未闭环门禁：${incompleteGates.length}`
      ];
      const metrics = schedule.report ? readEngineeringMetrics(bp, { dataDir, appDataDir }) : null;
      if (schedule.report) {
        textLines.push('批准指纹：' + (bp.approvalHash || '未批准'), ...schedule.report.lines, ...metrics.lines,
          ...(schedule.recovery?.lines || []), ...(schedule.review?.lines || []), ...(schedule.experience || []));
        for (const s of schedule.suggestions) textLines.push('待批准拆分：' + s.summary);
        for (const s of schedule.deferred) textLines.push('同批暂缓 ' + s.id + '：' + s.reason + '；' + s.nextTrigger);
      } else if (schedule.globalBlockReason) textLines.push(schedule.globalBlockReason);
      if (bp.requirements?.length) textLines.push('验收要求：' + bp.requirements.map(r => r.id + '[' + r.scope + ']').join('、'));
      if (schedule.ready.length > 0) {
        textLines.push(`就绪切片（${schedule.ready.length}）：${schedule.ready.slice(0, 8).map((s) => `${s.id}[${s.phaseId}]->${s.owner}`).join('、')}`);
      }
      if (schedule.inProgress.length > 0 || schedule.inReview.length > 0) {
        textLines.push(`执行态：在途 ${schedule.inProgress.length}（${schedule.inProgress.map((s) => s.id).join('、') || '-'}） | 待复核 ${schedule.inReview.length}（${schedule.inReview.map((s) => s.id).join('、') || '-'}）`);
      }
      if (schedule.blocked.length > 0) {
        const topBlocked = schedule.blocked.slice(0, 4).map((b) => `${b.id}(${(b.blockedBy || []).map((x) => x.reason).slice(0, 1).join('')})`).join('；');
        textLines.push(`阻塞（${schedule.blocked.length}）：${topBlocked}`);
      }
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      const publicSchedule = {
        ...(schedule.report ? { batch: schedule.batch.map(s => s.id), deferred: schedule.deferred,
          suggestions: schedule.suggestions, report: schedule.report, metrics, policy: schedule.policy,
          recovery: schedule.recovery, review: schedule.review, experience: schedule.experience, reading: schedule.reading } : {}),
        ready: schedule.ready.map(({ slice, ...rest }) => rest),
        inProgress: schedule.inProgress.map(({ slice, ...rest }) => rest),
        inReview: schedule.inReview.map(({ slice, ...rest }) => rest),
        accepted: schedule.accepted.map(({ slice, ...rest }) => rest),
        blocked: schedule.blocked.map(({ slice, ...rest }) => rest),
        activeResources: schedule.activeResources || {},
        globalBlockReason: schedule.globalBlockReason || ''
      };
      return emitBlueprintOutput({
        ok: true,
        command: 'status',
        blueprintPath: resolved,
        version: bp.version || 1,
        status: bp.status,
        kind: bp.kind,
        relayLinked: bp.relay.linked,
        generation: bp.runtime?.generation || 1,
        coordinatorWriteLocked: Boolean(bp.runtime?.coordinatorWriteLocked),
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        activePhase: activePhase ? { id: activePhase.id, title: activePhase.title, status: activePhase.status, stages: activePhase.stages } : null,
        activePhases: activePhases.map((p) => ({ id: p.id, title: p.title, status: p.status, stages: p.stages })),
        schedule: publicSchedule,
        incompleteGates,
        validation,
        blueprint: bp
      }, CLI_EXIT_CODES.OK, {
        compact,
        textLines,
        doneFields: {
          version: bp.version || 1,
          status: bp.status,
          kind: bp.kind,
          activePhase: activePhase?.id || '',
          activePhases: activePhases.map((p) => p.id).join(','),
          readySlices: schedule.ready.length,
          inProgress: schedule.inProgress.length,
          inReview: schedule.inReview.length,
          blockedSlices: schedule.blocked.length,
          incompleteGates: incompleteGates.length,
          acceptanceCriteriaCount: criteria.length
        }
      });
    }

    if (command === 'render-board') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        return emitBlueprintOutput(
          { ok: false, command: 'render-board', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved },
          CLI_EXIT_CODES.ERROR,
          { compact, textLines: [`! 未找到蓝图文件：${resolved}`], doneFields: { code: 'BLUEPRINT_NOT_FOUND' } }
        );
      }
      const boardPath = syncExecutionBoardFile(bp);
      return emitBlueprintOutput(
        { ok: true, command: 'render-board', blueprintPath: resolved, boardPath },
        CLI_EXIT_CODES.OK,
        { compact, textLines: [`已渲染执行板：${boardPath}`], doneFields: { boardPath } }
      );
    }

    if (command === 'close') {
      const res = closeBlueprint({
        appDataDir,
        workspaceRoot,
        blueprintPath,
        conversationId,
        abandoned: Boolean(flags.abandoned),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        stopRelay: flags['keep-relay'] ? false : true,
        dataDir
      });
      const exitCode = res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
      const textLines = res.ok
        ? [`蓝图已收口：status=${res.blueprint?.status || 'completed'}`]
        : [`! ${res.message || res.code || '关闭蓝图失败'}`];
      return emitBlueprintOutput({ command: 'close', ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { status: res.blueprint?.status || '', code: res.code || '' }
      });
    }

    return emitBlueprintOutput(
      { ok: false, command, error: `未知子命令：${command}` },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! 未知子命令：${command}`], doneFields: { code: 'UNKNOWN_COMMAND' } }
    );
  } catch (err) {
    const isUsage = err instanceof CliUsageError;
    const exitCode = isUsage ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.ERROR;
    const errMsg = err?.message || String(err);
    return emitBlueprintOutput(
      { ok: false, command, error: errMsg },
      exitCode,
      { compact, textLines: [`! ${errMsg}`], doneFields: { code: isUsage ? 'INVALID_USAGE' : 'RUNTIME_ERROR' } }
    );
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runBlueprintCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${redactCredentialText(err?.message || String(err))}\n`);
    process.exitCode = 1;
  });
}
