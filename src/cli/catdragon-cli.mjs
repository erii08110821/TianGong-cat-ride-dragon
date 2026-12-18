/**
 * TianGong `catdragon` deterministic CLI entrypoint (bundled to `dist/catdragon-cli.mjs`).
 * Implements all 11 subcommands:
 *   doctor, trust, dispatch, resume, apply, status, audit, approve, escalate, rollback, cancel
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  applyPatchRun,
  approveRun,
  auditRun,
  cancelRun,
  dispatchRun,
  escalateRun,
  getRunStatus,
  resumeRun,
  rollbackRun,
  runDoctor,
  setWorkspaceTrust,
} from '../../packages/cat-ride-dragon/src/index.mjs';
import { COMPACT_RECEIPT_MAX_BYTES } from '../../packages/cat-ride-dragon/src/constants.mjs';
import {
  createDragonBridgeDeps,
  getPluginDataDir,
  redactDragonText,
} from '../modules/cat-ride-dragon/bridge.mjs';
import { redactCredentialsDeep } from '../core/privacy-redact.mjs';

const VALID_COMMANDS = new Set([
  'doctor',
  'trust',
  'dispatch',
  'resume',
  'apply',
  'status',
  'audit',
  'approve',
  'escalate',
  'rollback',
  'cancel',
]);

const VALUE_FLAGS = new Set([
  'data-dir',
  'conversation-id',
  'attempt',
  'conversation',
  'workspace',
  'contract',
  'verdict',
  'run',
  'round',
  'reason',
]);

const BOOL_FLAGS = new Set([
  'json',
  'fresh',
  'verify',
  'hygiene',
  'cleanup',
  'force',
  'revoke',
  'help',
]);

function createWriters(ioOpts = {}) {
  const writeOut = typeof ioOpts.stdout === 'function'
    ? ioOpts.stdout
    : (ioOpts.stdout && typeof ioOpts.stdout.write === 'function'
        ? (chunk) => ioOpts.stdout.write(chunk)
        : (chunk) => process.stdout.write(chunk));
  const writeErr = typeof ioOpts.stderr === 'function'
    ? ioOpts.stderr
    : (ioOpts.stderr && typeof ioOpts.stderr.write === 'function'
        ? (chunk) => ioOpts.stderr.write(chunk)
        : (chunk) => process.stderr.write(chunk));
  return { writeOut, writeErr };
}

function readStdinUtf8(ioOpts = {}) {
  if (ioOpts.stdinText !== undefined) {
    return Promise.resolve(String(ioOpts.stdinText));
  }
  const stream = ioOpts.stdin || process.stdin;
  return new Promise((resolvePromise) => {
    let raw = '';
    try {
      if (typeof stream.setEncoding === 'function') {
        stream.setEncoding('utf8');
      }
      stream.on('data', (chunk) => {
        raw += String(chunk);
      });
      stream.on('end', () => resolvePromise(raw));
      stream.on('error', () => resolvePromise(''));
    } catch {
      resolvePromise('');
    }
  });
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
      return { error: `Unexpected positional argument: ${token}`, command, flags };
    }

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
      let val = '';
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          return { error: `Missing value for --${key}`, command, flags };
        }
        val = String(next);
        i += 1;
      }
      flags[key] = val;
      continue;
    }

    return { error: `Unknown flag: --${key}`, command, flags };
  }

  return { error: '', command, flags };
}

function parsePositiveIntFlag(raw, name) {
  if (raw === undefined) return { ok: true, value: undefined };
  const s = String(raw).trim();
  if (!/^[1-9]\d*$/.test(s)) {
    return { ok: false, error: `--${name} must be a positive integer.` };
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: `--${name} is out of range.` };
  }
  return { ok: true, value: n };
}

async function readJsonArg(spec, label, { cwd, ioOpts }) {
  const clean = String(spec || '').trim();
  if (!clean) {
    return { ok: false, error: `--${label} is required.` };
  }
  let rawText = '';
  if (clean === '-') {
    rawText = await readStdinUtf8(ioOpts);
  } else {
    const absPath = resolve(cwd, clean);
    if (!existsSync(absPath)) {
      return { ok: false, error: `${label} file not found: ${absPath}` };
    }
    try {
      rawText = readFileSync(absPath, 'utf8');
    } catch (err) {
      return { ok: false, error: `Failed to read ${label} file: ${err.message}` };
    }
  }
  const cleanText = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
  if (!cleanText.trim()) {
    return { ok: false, error: `${label} JSON input is empty.` };
  }
  try {
    return { ok: true, value: JSON.parse(cleanText) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in --${label}: ${err.message}` };
  }
}

function formatUsage() {
  return [
    'TianGong catdragon CLI (Codex external execution & review gate)',
    'Usage: node dist/catdragon-cli.mjs <command> [options]',
    '',
    'Commands:',
    '  doctor   [--workspace <dir>] [--data-dir <dir>] [--json]',
    '  trust    --workspace <dir> [--revoke] [--reason <text>] [--data-dir <dir>] [--json]',
    '  dispatch --contract <file|-> [--attempt <id>] [--conversation-id <id>] [--workspace <dir>] [--data-dir <dir>] [--json]',
    '  resume   --run <id> --verdict <file|-> [--fresh] [--data-dir <dir>] [--json]',
    '  apply    --run <id> [--round <n>] [--verdict <file|->] [--verify] [--data-dir <dir>] [--json]',
    '  status   [--workspace <dir>] [--run <id>] [--conversation-id <id>] [--data-dir <dir>] [--json]',
    '  audit    --run <id> [--round <n>] [--hygiene | --cleanup] [--data-dir <dir>] [--json]',
    '  approve  --run <id> --verdict <file|-> [--data-dir <dir>] [--json]',
    '  escalate --run <id> --reason <text> [--data-dir <dir>] [--json]',
    '  rollback --run <id> [--round <n>] [--force] [--data-dir <dir>] [--json]',
    '  cancel   (--run <id> | --workspace <dir>) [--data-dir <dir>] [--json]',
    '',
    'Exit codes: 0=ok | 1=error | 2=invalid args/contract | 3=warning | 4=needs human decision',
  ].join('\n');
}

function fitCompactJsonOutput(payload) {
  const clean = redactCredentialsDeep(payload).value;
  let serialized = JSON.stringify(clean);
  if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
    return serialized;
  }

  // Progressively compact receipt payload to stay strictly <= 1.5 KB (1536 bytes).
  const compactObj = {
    ok: Boolean(clean.ok),
    exitCode: clean.exitCode,
    runId: clean.runId || '',
    round: clean.round || 1,
    state: clean.state || '',
    status: clean.status || '',
    ...(clean.reason ? { reason: clean.reason } : {}),
    ...(clean.threadId ? { threadId: clean.threadId } : {}),
    ...(clean.usedFresh !== undefined ? { usedFresh: clean.usedFresh } : {}),
    ...(clean.warnings?.length ? { warnings: clean.warnings } : {}),
    ...(clean.receipt ? { receipt: { ...clean.receipt } } : {}),
  };

  serialized = JSON.stringify(compactObj);
  if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
    return serialized;
  }

  if (compactObj.receipt && typeof compactObj.receipt === 'object') {
    const r = compactObj.receipt;
    const steps = [
      () => { r.changedFiles = (r.changedFiles || []).slice(0, 4); r.commandReceipts = (r.commandReceipts || []).slice(0, 2); },
      () => { r.summary = String(r.summary || '').slice(0, 80); r.unresolved = []; r.scopeViolations = (r.scopeViolations || []).slice(0, 2); },
      () => { r.changedFiles = []; r.commandReceipts = []; r.summary = ''; },
      () => { delete compactObj.receipt; },
    ];
    for (const step of steps) {
      step();
      serialized = JSON.stringify(compactObj);
      if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
        return serialized;
      }
    }
  }

  const minimal = {
    ok: Boolean(clean.ok),
    exitCode: clean.exitCode,
    runId: clean.runId || '',
    round: clean.round || 1,
    state: clean.state || '',
    status: clean.status || '',
    ...(clean.reason ? { reason: String(clean.reason).slice(0, 64) } : {}),
    truncated: true,
  };
  return JSON.stringify(minimal);
}

function formatTextOutput(command, result) {
  const safe = redactCredentialsDeep(result).value;
  if (command === 'dispatch' || command === 'resume') {
    const rec = safe.receipt || {};
    const files = Array.isArray(rec.changedFiles) ? rec.changedFiles.slice(0, 6).join(', ') : '';
    const lines = [
      `[${command}] runId=${safe.runId || '-'} round=${safe.round ?? '-'} state=${safe.state || '-'} status=${safe.status || '-'} exit=${safe.exitCode}`,
      ...(safe.reason ? [`reason: ${safe.reason}`] : []),
      ...(safe.message ? [`message: ${safe.message}`] : []),
      ...(safe.warnings || []),
      ...(safe.threadId ? [`threadId: ${safe.threadId}`] : []),
      ...(files ? [`changedFiles: ${files}`] : []),
      ...(safe.artifactsDir ? [`artifactsDir: ${safe.artifactsDir}`] : []),
    ];
    let text = redactDragonText(lines.join('\n'));
    while (Buffer.byteLength(text, 'utf8') > COMPACT_RECEIPT_MAX_BYTES) {
      const idx = text.lastIndexOf('\n');
      if (idx <= 0) {
        text = text.slice(0, Math.floor(COMPACT_RECEIPT_MAX_BYTES / 3));
        break;
      }
      text = text.slice(0, idx);
    }
    return text;
  }

  const header = `[catdragon ${command || 'unknown'}] ok=${Boolean(safe.ok)} exit=${safe.exitCode}${safe.state ? ` state=${safe.state}` : ''}${safe.reason ? ` reason=${safe.reason}` : ''}`;
  const details = [];
  if (safe.run?.cleanupStatus) details.push(`cleanup: ${safe.run.cleanupStatus} ${safe.run.cleanupReason || ''}`.trimEnd());
  if (safe.cleanupStatus) details.push(`cleanup: ${safe.cleanupStatus}`);
  if (safe.message) details.push(String(safe.message));
  if (Array.isArray(safe.errors) && safe.errors.length > 0) {
    details.push(`errors: ${safe.errors.slice(0, 4).map((e) => e.message || JSON.stringify(e)).join('; ')}`);
  }
  if (Array.isArray(safe.violations) && safe.violations.length > 0) {
    details.push(`violations: ${safe.violations.slice(0, 4).map((v) => v.message || JSON.stringify(v)).join('; ')}`);
  }
  if (safe.runId) details.push(`runId: ${safe.runId}`);
  if (safe.wsHash) details.push(`wsHash: ${safe.wsHash}`);
  if (safe.trusted !== undefined && safe.trusted !== null) details.push(`trusted: ${safe.trusted}`);
  if (Array.isArray(safe.runs)) details.push(`runs: ${safe.runs.length}`);
  if (Array.isArray(safe.changedFiles) && safe.changedFiles.length > 0) {
    details.push(`changedFiles (${safe.changedFiles.length}): ${safe.changedFiles.slice(0, 8).join(', ')}`);
  }
  if (safe.codex) {
    details.push(`codex: ${safe.codex.ok ? `${safe.codex.version || 'found'}` : 'missing'} | login=${safe.loginStatus || 'unknown'}`);
  }
  return redactDragonText([header, ...details].join('\n'));
}

function emitOutput(command, result, { asJson, writeOut, compactReceipt }) {
  if (asJson) {
    if (compactReceipt) {
      writeOut(`${fitCompactJsonOutput(result)}\n`);
    } else {
      const clean = redactCredentialsDeep(result).value;
      writeOut(`${JSON.stringify(clean, null, 2)}\n`);
    }
    return;
  }
  writeOut(`${formatTextOutput(command, result)}\n`);
}

function failInvalid(command, message, { asJson, writeOut }) {
  const result = {
    ok: false,
    exitCode: EXIT_CODES.INVALID_CONTRACT,
    command,
    reason: 'invalid_args',
    message: redactDragonText(message),
  };
  emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
  return EXIT_CODES.INVALID_CONTRACT;
}

/**
 * Programmatic CLI entrypoint for direct testing and binary execution.
 *
 * @param {string[]} [argv]
 * @param {{
 *   stdout?: ((text: string) => void) | { write: (text: string) => void },
 *   stderr?: ((text: string) => void) | { write: (text: string) => void },
 *   stdinText?: string,
 *   stdin?: NodeJS.ReadableStream,
 *   deps?: Record<string, unknown>,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   dataDir?: string,
 *   appDataDir?: string,
 *   quotaSamplesPath?: string,
 * }} [ioOpts]
 * @returns {Promise<number>}
 */
export async function runCatDragonCli(argv = process.argv.slice(2), ioOpts = {}) {
  const { writeOut } = createWriters(ioOpts);
  const list = Array.isArray(argv) ? argv : [];
  const cwd = ioOpts.cwd ? resolve(ioOpts.cwd) : process.cwd();
  const env = ioOpts.env || process.env;

  const { error, command, flags } = parseCliArgs(list);
  const asJson = Boolean(flags.json);

  if (flags.help || command === 'help' || (list.length === 0 && !error)) {
    if (asJson) {
      emitOutput('help', { ok: true, exitCode: EXIT_CODES.OK, usage: formatUsage() }, { asJson: true, writeOut, compactReceipt: false });
    } else {
      writeOut(`${formatUsage()}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (error) {
    return failInvalid(command || 'unknown', error, { asJson, writeOut });
  }
  if (flags.cleanup && (command !== 'audit' || flags.hygiene || flags.round !== undefined || flags.force)) {
    return failInvalid(command, 'Use audit --run <id> --cleanup without --force, --hygiene or --round.', { asJson, writeOut });
  }

  if (!VALID_COMMANDS.has(command)) {
    return failInvalid(command || 'unknown', `Unknown command: ${command || '(empty)'}`, { asJson, writeOut });
  }

  const dataDir = getPluginDataDir(
    typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
      ? resolve(cwd, flags['data-dir'].trim())
      : ioOpts.dataDir,
  );
  const flagConvId = typeof flags['conversation-id'] === 'string'
    ? flags['conversation-id'].trim()
    : (typeof flags.conversation === 'string' ? flags.conversation.trim() : '');
  const envConvId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (envConvId && flags['data-dir'] && resolve(dataDir) !== resolve(getPluginDataDir(ioOpts.dataDir)) &&
      ['dispatch', 'resume', 'apply', 'approve', 'rollback'].includes(command)) {
    return failInvalid(command, 'Host-bound operations must use the host data directory.', { asJson, writeOut });
  }
  const workspace = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(cwd, flags.workspace.trim())
    : '';

  const roundParsed = parsePositiveIntFlag(flags.round, 'round');
  if (!roundParsed.ok) {
    return failInvalid(command, roundParsed.error, { asJson, writeOut });
  }

  const buildDeps = (convIdHint = flagConvId || envConvId) => createDragonBridgeDeps({
    dataDir,
    appDataDir: ioOpts.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR,
    quotaSamplesPath: ioOpts.quotaSamplesPath,
    conversationId: convIdHint,
    // An explicit flag or contract must never hide the host's blueprint binding.
    hostConversationId: envConvId,
    overrides: {
      env,
      ...(ioOpts.deps || {}),
    },
  });

  try {
    if (command === 'doctor') {
      const report = await runDoctor(
        {
          dataDir,
          workspace: workspace || undefined,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(report?.exitCode) ? report.exitCode : EXIT_CODES.OK;
      const result = { ok: report?.ok !== false && exitCode === EXIT_CODES.OK, exitCode, ...report };
      emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'trust') {
      if (!workspace) {
        return failInvalid(command, '--workspace is required for trust.', { asJson, writeOut });
      }
      const res = setWorkspaceTrust(
        {
          dataDir,
          workspace,
          revoke: Boolean(flags.revoke),
          note: typeof flags.reason === 'string' ? flags.reason : '',
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'dispatch') {
      if (flags.contract === undefined) {
        return failInvalid(command, '--contract <file|-> is required for dispatch.', { asJson, writeOut });
      }
      const parsedContract = await readJsonArg(flags.contract, 'contract', { cwd, ioOpts });
      if (!parsedContract.ok) {
        return failInvalid(command, parsedContract.error, { asJson, writeOut });
      }
      const contract = parsedContract.value && typeof parsedContract.value === 'object' && !Array.isArray(parsedContract.value)
        ? { ...parsedContract.value }
        : parsedContract.value;
      if (contract && typeof contract === 'object' && !Array.isArray(contract)) {
        if (!contract.workspace && workspace) {
          contract.workspace = workspace;
        }
      }
      const explicitConvId = flagConvId
        ? flagConvId
        : (!contract?.conversationId && envConvId ? envConvId : undefined);
      const res = await dispatchRun(
        {
          dataDir,
          attemptId: flags.attempt,
          contract,
          conversationId: explicitConvId,
        },
        buildDeps(explicitConvId ?? contract?.conversationId ?? ''),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: true });
      return exitCode;
    }

    if (command === 'resume') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for resume.', { asJson, writeOut });
      }
      if (flags.verdict === undefined) {
        return failInvalid(command, '--verdict <file|-> is required for resume.', { asJson, writeOut });
      }
      const parsedVerdict = await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (!parsedVerdict.ok) {
        return failInvalid(command, parsedVerdict.error, { asJson, writeOut });
      }
      let resumeConvId = flagConvId || envConvId;
      if (!resumeConvId) {
        try {
          const st = getRunStatus({ dataDir, runId }, buildDeps(''));
          resumeConvId = String(st?.run?.conversationId || '').trim();
        } catch {
          resumeConvId = '';
        }
      }
      const res = await resumeRun(
        {
          dataDir,
          runId,
          verdict: parsedVerdict.value,
          fresh: Boolean(flags.fresh),
        },
        buildDeps(resumeConvId),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: true });
      return exitCode;
    }

    if (command === 'apply') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for apply.', { asJson, writeOut });
      }
      const review = flags.verdict === undefined ? null : await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (review && !review.ok) return failInvalid(command, review.error, { asJson, writeOut });
      const res = await applyPatchRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          verify: Boolean(flags.verify),
          verdict: review?.value,
          force: Boolean(flags.force),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'status') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      const res = getRunStatus(
        {
          dataDir,
          runId: runId || undefined,
          workspace: workspace || undefined,
          conversationId: flagConvId || envConvId || undefined,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'audit') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for audit.', { asJson, writeOut });
      }
      const res = await auditRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          hygiene: Boolean(flags.hygiene),
          cleanup: Boolean(flags.cleanup),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'approve') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for approve.', { asJson, writeOut });
      }
      if (flags.verdict === undefined) {
        return failInvalid(command, '--verdict <file|-> is required for approve.', { asJson, writeOut });
      }
      const parsedVerdict = await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (!parsedVerdict.ok) {
        return failInvalid(command, parsedVerdict.error, { asJson, writeOut });
      }
      const res = await approveRun(
        {
          dataDir,
          runId,
          verdict: parsedVerdict.value,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'escalate') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for escalate.', { asJson, writeOut });
      }
      const res = escalateRun(
        {
          dataDir,
          runId,
          reason: typeof flags.reason === 'string' ? flags.reason : '',
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'rollback') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for rollback.', { asJson, writeOut });
      }
      const res = await rollbackRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          force: Boolean(flags.force),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'cancel') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId && !workspace) {
        return failInvalid(command, '--run <id> or --workspace <dir> is required for cancel.', { asJson, writeOut });
      }
      const res = await cancelRun(
        {
          dataDir,
          runId: runId || undefined,
          workspace: workspace || undefined,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    return failInvalid(command, `Unsupported command: ${command}`, { asJson, writeOut });
  } catch (err) {
    const errRes = {
      ok: false,
      exitCode: EXIT_CODES.ERROR,
      command,
      reason: 'cli_error',
      message: redactDragonText(err?.message || 'Unexpected error'),
    };
    emitOutput(command, errRes, { asJson, writeOut, compactReceipt: false });
    return EXIT_CODES.ERROR;
  }
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const argPath = resolve(process.argv[1]);
    if (resolve(selfPath).toLowerCase() === argPath.toLowerCase()) return true;
    return realpathSync(selfPath).toLowerCase() === realpathSync(argPath).toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  runCatDragonCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`${redactDragonText(err?.message || 'catdragon CLI failed')}\n`);
      process.exitCode = EXIT_CODES.ERROR;
    });
}
