/**
 * 天工（TianGong）多阶段自动接力确定性 CLI（打包至 dist/relay-cli.mjs）
 *
 * 子命令：
 * - init           初始化 .tiangong/relay-state.json 并绑定当前会话
 * - status         查看当前接力状态、客观水位与换棒判定结果
 * - complete-stage 标记当前阶段完成并评估是否应当换棒
 * - handoff        通过安全门后按唯一票据拉起下一棒，工程等待接管回执
 * - reconcile      核对原票据并由后继宿主会话确认，不新建会话
 * - stop           结束或硬停止当前接力链
 */

import { fileURLToPath } from 'node:url';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  evaluateRelayReadiness,
  executeRelayHandoff,
  initRelayState,
  markRelayStageCompleted,
  reconcileRelayOwnership,
  stopRelayChain
} from '../core/relay.mjs';
import { loadSettings } from '../core/settings.mjs';
import {
  CLI_EXIT_CODES,
  exitCodeToOutcome,
  formatDoneLine,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';

const BOOL_FLAGS = new Set([
  'help',
  'allow-dirty',
  'force-quota',
  'force-spawn',
  'hard-stop',
  'text',
  'compact',
  'json'
]);

const VALUE_FLAGS = new Set([
  'workspace',
  'state',
  'conversation',
  'data-dir',
  'app-data-dir',
  'title',
  'stages',
  'stage',
  'charters',
  'charter',
  'board',
  'mode',
  'model',
  'tags',
  'tag',
  'group',
  'commit',
  'summary',
  'reason'
]);

const NON_EMPTY_VALUE_FLAGS = new Set([
  'workspace',
  'state',
  'stage',
  'stages',
  'board',
  'mode'
]);

const HANDOFF_DECISION_CODES = new Set([
  'LOW_QUOTA',
  'ACTIVE_WORKERS',
  'DIRTY_WORKTREE',
  'MAX_HOPS_REACHED',
  'NO_REMAINING_STAGES',
  'RELAY_STOPPED',
  'HANDOFF_PENDING',
  'HANDOFF_BINDING_INCOMPLETE',
  'BLUEPRINT_IN_PROGRESS'
]);

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  const flags = {};
  const listFlags = { stage: [], charter: [], tag: [] };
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
      if (key in listFlags) {
        listFlags[key].push(val);
      } else {
        flags[key] = val;
      }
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

  return { command, flags, listFlags, parseError };
}

function splitCsvOrList(singleVal, listArr) {
  const out = [];
  if (Array.isArray(listArr)) out.push(...listArr);
  if (typeof singleVal === 'string' && singleVal.trim()) {
    for (const part of singleVal.split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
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

function printJson(obj) {
  process.stdout.write(JSON.stringify(redactCredentialsDeep(obj).value, null, 2) + '\n');
}

function emitRelayOutput(payload, exitCode, { compact = false, outcome = '', textLines = [], doneFields = {} } = {}) {
  const resolvedOutcome = outcome || exitCodeToOutcome(exitCode);
  if (compact) {
    const lines = [];
    for (const raw of textLines) {
      const clean = sanitizeTerminalText(redactCredentialText(raw), { singleLine: true });
      if (clean) lines.push(clean);
    }
    lines.push(formatDoneLine('relay', {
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
    '天工（TianGong）多阶段自动接力 CLI',
    '用法：node dist/relay-cli.mjs <init|status|complete-stage|handoff|reconcile|stop> [选项]',
    '工程接班：在已创建的后继宿主会话中运行 reconcile --workspace <原工作区> 确认；不接受冒用 --conversation。',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --title <标题>              项目或下一棒标题',
    '  --stages <P0:底座,P1:核心>  有序阶段列表（可重复传 --stage "P0:底座"）',
    '  --charter <路径>            固定宪章/规程文档（可重复传）',
    '  --board <路径>              交接板路径（默认 .tiangong/execution-board.md）',
    '  --mode <swarm|single>       接力会话模式（默认 swarm）',
    '  --model <模型ID>            显式指定接力模型（省略则自动继承当前主会话模型）',
    '  --tag <标签>                新会话标签（可重复传）',
    '  --group <groupId>           归组到指定 conversationGroupId',
    '  --stage <ID>                complete-stage 指定要标记完成的阶段 ID',
    '  --commit <SHA>              complete-stage 指定基线提交号（默认自动读 HEAD）',
    '  --summary <摘要>            阶段完成摘要',
    '  --allow-dirty               handoff 时允许工作区存在未提交改动',
    '  --hard-stop --reason <原因> stop 时标记硬停止',
    '  --text / --compact          输出防刷屏紧凑文本与单行 tg-done 机器状态（默认 JSON）',
    '',
    '统一退出码：0=成功 | 1=运行或通信错误 | 2=参数/用法错误 | 3=已完成并建议换棒 | 4=安全门拦截需人工处理或改走 /handoff（禁盲目重试）'
  ].join('\n') + '\n');
}

export async function runRelayCli(argv = process.argv.slice(2)) {
  const { command, flags, listFlags, parseError } = parseCliArgs(argv);
  if (flags.help || !command || command === 'help') {
    printUsage();
    return CLI_EXIT_CODES.OK;
  }

  const compact = Boolean((flags.text || flags.compact) && !flags.json);
  if (parseError) {
    return emitRelayOutput(
      { ok: false, command, error: parseError },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! ${parseError}`], doneFields: { code: 'INVALID_USAGE' } }
    );
  }
  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();
  const statePath = typeof flags.state === 'string' && flags.state.trim()
    ? resolve(flags.state.trim())
    : '';
  const conversationId = String(flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const appDataDir = typeof flags['app-data-dir'] === 'string'
    ? flags['app-data-dir']
    : (process.env.ANTIGRAVITY_APP_DATA_DIR || undefined);
  const cliPath = fileURLToPath(import.meta.url);

  try {
    if (command === 'init') {
      const stages = splitCsvOrList(flags.stages, listFlags.stage);
      const charterFiles = splitCsvOrList(flags.charters, listFlags.charter);
      const tags = splitCsvOrList(flags.tags, listFlags.tag);
      const res = initRelayState({
        workspaceRoot,
        statePath,
        projectTitle: typeof flags.title === 'string' ? flags.title : '',
        charterFiles,
        boardFile: typeof flags.board === 'string' ? flags.board : '.tiangong/execution-board.md',
        stages,
        mode: typeof flags.mode === 'string' ? flags.mode : 'swarm',
        tags,
        conversationGroupId: typeof flags.group === 'string' ? flags.group : '',
        model: typeof flags.model === 'string' ? flags.model : '',
        conversationId,
        dataDir
      });
      return emitRelayOutput({ ok: true, command: 'init', ...res }, CLI_EXIT_CODES.OK, {
        compact,
        textLines: [`已初始化接力链：${res.state?.projectTitle || ''}（${(res.state?.stages || []).length} 阶段）`],
        doneFields: { stages: (res.state?.stages || []).length, statePath: res.statePath || '' }
      });
    }

    if (command === 'status') {
      const settings = loadSettings({ dataDir });
      const evalRes = evaluateRelayReadiness(conversationId, {
        settings,
        dataDir,
        appDataDir,
        workspaceRoot,
        statePath
      });
      const textLines = [
        `接力状态：active=${Boolean(evalRes.active)}，shouldRelay=${Boolean(evalRes.shouldRelay)}` +
        `${evalRes.targetStage?.id ? `，下一阶段=${evalRes.targetStage.id}` : ''}`
      ];
      if (Array.isArray(evalRes.reasons) && evalRes.reasons.length > 0) {
        textLines.push(`原因：${evalRes.reasons.join('；')}`);
      }
      return emitRelayOutput({ ok: true, command: 'status', ...evalRes }, CLI_EXIT_CODES.OK, {
        compact,
        textLines,
        doneFields: {
          active: Boolean(evalRes.active),
          shouldRelay: Boolean(evalRes.shouldRelay),
          nextStage: evalRes.targetStage?.id || '',
          blockedBy: evalRes.blockedBy || ''
        }
      });
    }

    if (command === 'complete-stage') {
      const baselineCommit = typeof flags.commit === 'string' && flags.commit.trim()
        ? flags.commit.trim()
        : tryReadGitHead(workspaceRoot);
      const done = markRelayStageCompleted({
        workspaceRoot,
        statePath,
        stageId: typeof flags.stage === 'string' ? flags.stage : (listFlags.stage[0] || ''),
        baselineCommit,
        summary: typeof flags.summary === 'string' ? flags.summary : '',
        conversationId,
        dataDir
      });
      const settings = loadSettings({ dataDir });
      const readiness = evaluateRelayReadiness(conversationId, {
        settings,
        dataDir,
        appDataDir,
        workspaceRoot,
        statePath: done.statePath
      });
      const shouldRelay = Boolean(readiness.shouldRelay);
      const exitCode = shouldRelay ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK;
      const outcome = shouldRelay ? 'relay_recommended' : '';
      const textLines = [];
      if (shouldRelay) {
        textLines.push(`[换棒告警 · 免截断] 触达换棒红线：${(readiness.reasons || []).join('；')}`);
      }
      textLines.push(`阶段 ${done.completedStage?.id || ''} 已标记完成，下一阶段：${readiness.targetStage?.id || '无'}`);
      return emitRelayOutput({
        ok: true,
        command: 'complete-stage',
        completedStage: done.completedStage,
        statePath: done.statePath,
        shouldRelay,
        reasons: readiness.reasons || [],
        blockedBy: readiness.blockedBy || '',
        nextStage: readiness.targetStage || null,
        metrics: readiness.metrics || null
      }, exitCode, {
        compact,
        outcome,
        textLines,
        doneFields: {
          stage: done.completedStage?.id || '',
          shouldRelay,
          nextStage: readiness.targetStage?.id || ''
        }
      });
    }

    if (command === 'reconcile') {
      const hostId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
      if (!hostId || conversationId !== hostId || statePath) {
        const message = '请在原宿主会话执行 reconcile --workspace <原工作区>，不能替换会话身份或指定其他登记文件。';
        return emitRelayOutput({ command, ok: false, message }, CLI_EXIT_CODES.NEEDS_DECISION,
          { compact, textLines: [message], doneFields: { code: 'HOST_ID_REQUIRED' } });
      }
      const result = reconcileRelayOwnership({ conversationId, workspaceRoot, projectId: process.env.ANTIGRAVITY_PROJECT_ID },
        { dataDir, appDataDir }, { acknowledge: true });
      const ok = result.role === 'retired' || result.role === 'active';
      const message = result.message || (ok ? `已核对工程调度权：${result.role}` : '未找到与当前会话匹配的工程交接票据。');
      return emitRelayOutput({ command, ok, ...result, message }, ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.NEEDS_DECISION,
        { compact, textLines: [message], doneFields: { role: result.role, successorId: result.successorId || '' } });
    }

    if (command === 'handoff') {
      const res = await executeRelayHandoff({
        workspaceRoot,
        statePath,
        conversationId,
        modelOverride: typeof flags.model === 'string' ? flags.model : '',
        titleOverride: typeof flags.title === 'string' ? flags.title : '',
        cliPath,
        allowDirty: Boolean(flags['allow-dirty']),
        forceQuota: Boolean(flags['force-quota']),
        forceSpawn: Boolean(flags['force-spawn']),
        dataDir,
        appDataDir
      });
      const exitCode = res.ok
        ? CLI_EXIT_CODES.OK
        : (HANDOFF_DECISION_CODES.has(res.code) ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
      const textLines = [];
      if (!res.ok) {
        const tag = exitCode === CLI_EXIT_CODES.NEEDS_DECISION ? '[安全门拦截 · 禁止盲目重试]' : '[接力失败]';
        textLines.push(`${tag} ${res.code || 'ERROR'}：${res.message || res.error || '未知原因'}`);
        if (Array.isArray(res.dirtyFiles) && res.dirtyFiles.length > 0) {
          textLines.push(`未提交文件（${res.dirtyFiles.length}）：${res.dirtyFiles.slice(0, 8).join('、')}`);
        }
        if (Array.isArray(res.activeWorkers) && res.activeWorkers.length > 0) {
          textLines.push(`活跃 worker：${res.activeWorkers.slice(0, 8).join('、')}`);
        }
        if (res.fallback === 'handoff') {
          textLines.push('建议动作：立即改走 /handoff 安全停机。');
        }
      } else {
        textLines.push(`下一棒已拉起：conversationId=${res.conversationId || ''}（runState=${res.runState || ''}）`);
      }
      return emitRelayOutput({ command: 'handoff', ...res }, exitCode, {
        compact,
        textLines,
        doneFields: {
          code: res.code || '',
          conversationId: res.conversationId || '',
          runState: res.runState || '',
          fallback: res.fallback || ''
        }
      });
    }

    if (command === 'stop' || command === 'clear') {
      const res = stopRelayChain({
        workspaceRoot,
        statePath,
        conversationId,
        hardStop: Boolean(flags['hard-stop']),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      const exitCode = res.ok === false ? CLI_EXIT_CODES.ERROR : CLI_EXIT_CODES.OK;
      return emitRelayOutput({ command: 'stop', ...res }, exitCode, {
        compact,
        textLines: [res.ok === false ? `! ${res.message || '停止接力失败'}` : '已关闭接力链并解除绑定。'],
        doneFields: { hardStop: Boolean(flags['hard-stop']) }
      });
    }

    return emitRelayOutput(
      { ok: false, command, error: `未知子命令：${command}` },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! 未知子命令：${command}`], doneFields: { code: 'UNKNOWN_COMMAND' } }
    );
  } catch (err) {
    const errMsg = err?.message || String(err);
    const maybeSandboxNetErr =
      command === 'handoff' &&
      /(?:ECONNREFUSED|EPERM|EACCES|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|fetch failed|connect|network|loopback)/i.test(errMsg);
    const hint = maybeSandboxNetErr
      ? '若本机 Antigravity 正在运行但无法访问 127.0.0.1 本地 LS 端口，请检查 Antigravity v2.39+ 终端网络沙箱是否拦截了回环地址访问，或改走 /handoff 手动交接。'
      : '';
    return emitRelayOutput({
      ok: false,
      command,
      error: errMsg,
      ...(hint ? { hint } : {})
    }, CLI_EXIT_CODES.ERROR, {
      compact,
      textLines: [`! ${errMsg}`, ...(hint ? [`提示：${hint}`] : [])],
      doneFields: { code: 'RUNTIME_ERROR' }
    });
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runRelayCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${redactCredentialText(err?.message || String(err))}\n`);
    process.exitCode = 1;
  });
}
