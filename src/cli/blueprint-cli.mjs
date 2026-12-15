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

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { decodeUtf8Text } from '../core/text-file-encoding.mjs';
import {
  advanceBlueprintStage,
  setBlueprintPaused,
  reassignBlueprintSlice,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  closeBlueprint,
  getActiveBlueprintPhase,
  getIncompleteBlueprintGates,
  initBlueprint,
  readBlueprint,
  resolveBlueprintPath,
  sanitizeBlueprint,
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
  'owner'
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
  'base'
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

function emitBlueprintOutput(payload, exitCode, { compact = false, outcome = '', textLines = [], doneFields = {} } = {}) {
  const resolvedOutcome = outcome || exitCodeToOutcome(exitCode);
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
    '天工（TianGong）Swarm 5 段式全链路施工蓝图 CLI',
    '用法：node dist/blueprint-cli.mjs <init|validate|approve|pause|resume|reassign|advance|check-scope|status|render-board|close> [选项]',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --file <JSON路径>           init / validate 读取的蓝图 JSON 文件（亦可用 --stdin）',
    '  --kind <engineering|research> 快捷覆盖蓝图类型',
    '  --require-approval          强制进入 needs_confirmation 等用户拍板',
    '  --phase <ID>                advance / check-scope 指定阶段 ID（默认当前活跃 Phase）',
    '  --stage <freeze|build|review|verify|land>  advance 要推进的阶段门',
    '  --slice <ID>                advance 要推进的单个切片 ID',
    '  --status <pending|in_progress|completed|skipped> 目标状态（默认 completed）',
    '  --summary <摘要>            本段完成摘要或说明',
    '  --evidence <实证>           verify 阶段的实机验证证据',
    '  --commit <SHA>              land 阶段的基线提交号（默认自动读取 HEAD）',
    '  --rounds <N>                review 阶段累计审查轮次',
    '  --base <SHA>                check-scope 对比基准提交号',
    '  --abandoned --reason <原因> close 时标记放弃',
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
    return emitBlueprintOutput(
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

  try {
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
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      return emitBlueprintOutput({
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
      const incompleteGates = getIncompleteBlueprintGates(bp);
      const criteria = bp.acceptanceCriteria || [];
      const textLines = [
        `蓝图状态：${bp.status}（${bp.kind}），活跃阶段：${activePhase ? `${activePhase.id} ${activePhase.title}` : '无'}，未闭环门禁：${incompleteGates.length}`
      ];
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      return emitBlueprintOutput({
        ok: true,
        command: 'status',
        blueprintPath: resolved,
        status: bp.status,
        kind: bp.kind,
        relayLinked: bp.relay.linked,
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        activePhase: activePhase ? { id: activePhase.id, title: activePhase.title, status: activePhase.status, stages: activePhase.stages } : null,
        incompleteGates,
        validation,
        blueprint: bp
      }, CLI_EXIT_CODES.OK, {
        compact,
        textLines,
        doneFields: {
          status: bp.status,
          kind: bp.kind,
          activePhase: activePhase?.id || '',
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
