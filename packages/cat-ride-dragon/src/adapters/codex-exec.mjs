/**
 * CodexExecAdapter implementing the verified Windows/cross-platform golden invocation recipe.
 * - UTF-8 stdin + stdin.end()
 * - spawn(..., { shell: false })
 * - Never passes `--trust`
 * - Parses JSONL events (treats command_execution exit_code === null | !== 0 | status !== 'completed' as failure)
 * - Reads `login status` across stdout + stderr combined
 * - Never blindly trusts stderr ERROR lines or process exitCode === 0
 * Zero external dependencies (Node.js built-ins only).
 */

import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  resolveCodexBinary,
  resolveGitBinary,
  readCodexUserWhitelist,
} from '../codex-discovery.mjs';
import { EXIT_CODES, REASONING_EFFORTS } from '../constants.mjs';
import { buildChildEnv } from '../env.mjs';
import { hasControlChars, isValidUuid } from '../path-utils.mjs';
import { DragonAdapter } from './base.mjs';

const STDERR_TAIL_MAX_CHARS = 32 * 1024;
const VALID_WINDOWS_SANDBOX = new Set(['elevated', 'unelevated']);
const SERVICE_TIER_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Resolves Q2 model/effort/serviceTier priority: contract > settings > codexUserWhitelist.
 */
export function resolveModelSettings({ contract = {}, settings = {}, whitelist = {} } = {}) {
  const model = String(contract.model || settings.defaultModel || whitelist.model || '').trim();
  const rawEffort = String(
    contract.reasoningEffort || settings.defaultReasoningEffort || whitelist.modelReasoningEffort || '',
  ).trim();
  const reasoningEffort = REASONING_EFFORTS.includes(rawEffort) ? rawEffort : '';
  const rawTier = String(whitelist.serviceTier || '').trim();
  const serviceTier = SERVICE_TIER_RE.test(rawTier) ? rawTier : '';
  return { model, reasoningEffort, serviceTier };
}

/**
 * Builds the exact argv array (excluding binary & shim prefixArgs) following docs/codex-cli-compat.md.
 */
export function buildCodexExecArgs(opts = {}) {
  const {
    mode = 'exec',
    workspace,
    isGitRepo = true,
    workspaceMode = 'in-place',
    sandbox = 'workspace-write',
    disableCodexMcp = true,
    outputSchemaPath = '',
    outputLastMessagePath = '',
    threadId = '',
    platform = process.platform,
    windowsSandbox = '',
    model = '',
    reasoningEffort = '',
    serviceTier = '',
  } = opts;

  if (mode !== 'exec' && mode !== 'resume') {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      reason: 'invalid_mode',
      message: `Unsupported mode: ${mode}`,
    };
  }

  if (mode === 'resume' && !String(threadId || '').trim()) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      reason: 'missing_thread_id',
      message: 'resume mode requires a non-empty threadId.',
    };
  }

  const effectiveSandbox = workspaceMode === 'patch-only' ? 'read-only' : sandbox;
  const args = ['--no-daemon', 'exec'];

  if (mode === 'resume') {
    args.push('resume');
  }

  if (disableCodexMcp !== false) {
    args.push('--ignore-user-config');
  }

  // Always isolate repository rules from unintended overrides.
  args.push('--ignore-rules');
  args.push('--config', 'approval_policy="never"');

  if (platform === 'win32') {
    if (VALID_WINDOWS_SANDBOX.has(windowsSandbox)) {
      args.push('--config', `windows.sandbox="${windowsSandbox}"`);
    } else if (effectiveSandbox === 'workspace-write') {
      return {
        ok: false,
        exitCode: EXIT_CODES.NEEDS_HUMAN,
        reason: 'windows_sandbox_missing',
        message: 'Windows workspace-write requires [windows].sandbox = "elevated" or "unelevated" in Codex config.toml, or switch to patch-only.',
      };
    }
  }

  if (mode === 'resume') {
    // exec resume does not accept -s, -C, or --color; pass sandbox_mode via --config and workspace via spawn cwd.
    args.push('--config', `sandbox_mode="${effectiveSandbox}"`);
  } else {
    args.push('-s', effectiveSandbox);
    if (workspaceMode === 'patch-only') {
      args.push('--ephemeral');
    }
    args.push('--color', 'never');
  }

  const cleanModel = String(model || '').trim();
  if (cleanModel && !hasControlChars(cleanModel)) {
    args.push('--config', `model=${JSON.stringify(cleanModel)}`);
  }

  const cleanEffort = String(reasoningEffort || '').trim();
  if (REASONING_EFFORTS.includes(cleanEffort)) {
    args.push('--config', `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
  }

  const cleanTier = String(serviceTier || '').trim();
  if (cleanTier && SERVICE_TIER_RE.test(cleanTier)) {
    args.push('--config', `service_tier=${JSON.stringify(cleanTier)}`);
  }

  args.push('--json');

  if (outputSchemaPath && workspaceMode !== 'patch-only') {
    args.push('--output-schema', outputSchemaPath);
  }

  if (outputLastMessagePath) {
    args.push('-o', outputLastMessagePath);
  }

  if (mode === 'exec' && workspace) {
    args.push('-C', workspace);
  }

  if (!isGitRepo) {
    args.push('--skip-git-repo-check');
  }

  if (mode === 'resume') {
    args.push(String(threadId).trim());
  }

  // Read UTF-8 prompt from stdin.
  args.push('-');

  return { ok: true, args, effectiveSandbox };
}

/**
 * Creates a mutable accumulator for incremental JSONL parsing.
 */
export function createJsonlAccumulator() {
  return {
    threadId: '',
    turnStarted: false,
    turnCompleted: false,
    turnFailed: false,
    turnError: '',
    usage: null,
    commandExecutions: [],
    fileChanges: [],
    agentMessages: [],
    errors: [],
    eventCount: 0,
    malformedLines: 0,
  };
}

/**
 * Parses a single JSONL line and merges it into `acc`.
 */
export function parseCodexJsonlLine(line, acc) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return;
  let evt;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    acc.malformedLines += 1;
    return;
  }
  if (!evt || typeof evt !== 'object') {
    acc.malformedLines += 1;
    return;
  }

  acc.eventCount += 1;
  const type = evt.type;

  if (type === 'thread.started' && typeof evt.thread_id === 'string') {
    acc.threadId = evt.thread_id.trim();
  } else if (type === 'turn.started') {
    acc.turnStarted = true;
  } else if (type === 'turn.completed') {
    acc.turnCompleted = true;
    if (evt.usage && typeof evt.usage === 'object') {
      acc.usage = evt.usage;
    }
  } else if (type === 'turn.failed') {
    acc.turnFailed = true;
    const msg = typeof evt.error === 'string'
      ? evt.error
      : (evt.error?.message || evt.message || 'turn.failed');
    acc.turnError = String(msg);
  } else if (type === 'error') {
    const msg = typeof evt.message === 'string'
      ? evt.message
      : (evt.error?.message || JSON.stringify(evt));
    acc.errors.push(String(msg));
  } else if (type === 'item.completed' && evt.item && typeof evt.item === 'object') {
    const item = evt.item;
    if (item.type === 'command_execution') {
      const exitCode = item.exit_code === undefined ? null : item.exit_code;
      const status = typeof item.status === 'string' ? item.status : '';
      const ok = exitCode !== null && exitCode === 0 && status === 'completed';
      acc.commandExecutions.push({
        id: typeof item.id === 'string' ? item.id : '',
        command: typeof item.command === 'string' ? item.command : '',
        exitCode,
        status,
        ok,
        output: typeof item.aggregated_output === 'string'
          ? item.aggregated_output.slice(0, 4096)
          : '',
      });
    } else if (item.type === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      acc.fileChanges.push({
        id: typeof item.id === 'string' ? item.id : '',
        status: typeof item.status === 'string' ? item.status : '',
        changes,
      });
    } else if (item.type === 'agent_message') {
      acc.agentMessages.push({
        id: typeof item.id === 'string' ? item.id : '',
        phase: typeof item.phase === 'string' ? item.phase : '',
        text: typeof item.text === 'string' ? item.text : '',
      });
    }
  }
}

/**
 * Parses a full JSONL text payload into a structured summary.
 */
export function parseCodexJsonl(content) {
  const acc = createJsonlAccumulator();
  const lines = String(content ?? '').split(/\r?\n/);
  for (const line of lines) {
    parseCodexJsonlLine(line, acc);
  }
  return acc;
}

/**
 * Parses combined `stdout + stderr` from `codex login status`.
 * Never extracts tokens or email addresses.
 */
export function parseLoginStatusOutput(combinedOutput) {
  const text = String(combinedOutput ?? '');
  if (/not\s+logged\s+in|logged\s+out|unauthenticated|no\s+active\s+session/i.test(text)) {
    return { loggedIn: false, loginStatus: 'not_logged_in' };
  }
  if (/logged\s+in/i.test(text)) {
    return { loggedIn: true, loginStatus: 'logged_in' };
  }
  return { loggedIn: false, loginStatus: 'unknown' };
}

/**
 * Terminates a process and its entire descendant tree without using a shell.
 */
export function killProcessTree(pid, opts = {}) {
  const { platform = process.platform, execFileSyncFn = execFileSync } = opts;
  if (!Number.isInteger(pid) || pid <= 0) return false;

  if (platform === 'win32') {
    try {
      execFileSyncFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 10000,
      });
      return true;
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    }
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return false;
    }
  }

  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, 500).unref();
  return true;
}

function appendBounded(current, chunk, maxChars) {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function runQuickCommand(command, args, opts = {}) {
  const { env, timeoutMs = 5000, spawnFn = spawn } = opts;
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawnFn(command, args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolvePromise({ ok: false, exitCode: null, stdout: '', stderr: err.message, spawnError: err.message });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout = appendBounded(stdout, d.toString('utf8'), 16 * 1024);
    });
    child.stderr?.on('data', (d) => {
      stderr = appendBounded(stderr, d.toString('utf8'), 16 * 1024);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ok: false, exitCode: null, stdout, stderr: err.message, spawnError: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, exitCode: code, stdout, stderr });
    });
  });
}

function closeStreamPromise(stream) {
  if (!stream) return Promise.resolve();
  return new Promise((resolvePromise) => {
    if (stream.writableFinished || stream.destroyed) {
      resolvePromise();
      return;
    }
    stream.once('finish', resolvePromise);
    stream.once('error', resolvePromise);
    stream.end();
  });
}

export class CodexExecAdapter extends DragonAdapter {
  constructor(opts = {}) {
    super();
    this._spawn = opts.spawnFn || spawn;
    this._resolveCodex = opts.resolveCodexBinaryFn || resolveCodexBinary;
    this._resolveGit = opts.resolveGitBinaryFn || resolveGitBinary;
    this._readWhitelist = opts.readCodexUserWhitelistFn || readCodexUserWhitelist;
  }

  get name() {
    return 'codex-exec';
  }

  async doctor(opts = {}) {
    const {
      codexPath = 'codex',
      proxyMode = 'inherit_system',
      env = process.env,
      codexHome,
      homeDir,
      platform = process.platform,
    } = opts;

    const warnings = [];
    const remediation = [];

    const gitInfo = this._resolveGit({ env, platform });
    let gitVersion = '';
    if (gitInfo.ok) {
      const gv = await runQuickCommand(gitInfo.command, ['--version'], { env, spawnFn: this._spawn });
      gitVersion = (gv.stdout || gv.stderr).trim();
    } else {
      warnings.push('Git executable not found in PATH or default install locations.');
      remediation.push('Install Git for Windows or add Git\\cmd to PATH.');
    }

    const whitelist = this._readWhitelist({ codexHome, env, homeDir });
    const codexInfo = this._resolveCodex({ codexPath, env, platform });

    if (!codexInfo.ok) {
      warnings.push(codexInfo.message || 'Codex CLI not found.');
      remediation.push('Install @openai/codex (`npm.cmd install -g @openai/codex`) or install Codex Desktop and configure codexPath.');
      return {
        ok: false,
        exitCode: EXIT_CODES.NEEDS_HUMAN,
        adapter: this.name,
        node: { ok: true, version: process.version },
        git: { ok: gitInfo.ok, version: gitVersion, source: gitInfo.source || null },
        codex: { ok: false, version: '', source: null, kind: null, reason: codexInfo.reason },
        loggedIn: false,
        loginStatus: 'unknown',
        windowsSandbox: whitelist.windowsSandbox,
        proxyMode,
        whitelist: {
          exists: whitelist.exists,
          model: whitelist.model,
          modelReasoningEffort: whitelist.modelReasoningEffort,
          serviceTier: whitelist.serviceTier,
          windowsSandbox: whitelist.windowsSandbox,
        },
        warnings,
        remediation,
      };
    }

    const childEnv = buildChildEnv({
      baseEnv: env,
      proxyMode,
      codexDir: codexInfo.dir || '',
      platform,
    });

    const verRes = await runQuickCommand(
      codexInfo.command,
      [...codexInfo.prefixArgs, '--version'],
      { env: childEnv, spawnFn: this._spawn },
    );
    const codexVersion = `${verRes.stdout}\n${verRes.stderr}`.trim().split(/\r?\n/)[0] || '';

    const loginRes = await runQuickCommand(
      codexInfo.command,
      [...codexInfo.prefixArgs, 'login', 'status'],
      { env: childEnv, spawnFn: this._spawn },
    );
    // Combine stdout + stderr because Codex CLI prints login status to stderr on Windows.
    const { loggedIn, loginStatus } = parseLoginStatusOutput(`${loginRes.stdout}\n${loginRes.stderr}`);

    if (!loggedIn) {
      warnings.push(`Codex CLI login status is ${loginStatus}.`);
      remediation.push('Run `codex login` to authenticate with your ChatGPT account.');
    }

    if (platform === 'win32' && !whitelist.windowsSandbox) {
      warnings.push('Windows [windows].sandbox is not configured in Codex config.toml; workspace-write will be blocked.');
      remediation.push('Initialize Windows sandbox in Codex Desktop/CLI ("elevated" or "unelevated"), or use patch-only mode.');
    }

    const ok = verRes.ok && loggedIn;
    return {
      ok,
      exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.NEEDS_HUMAN,
      adapter: this.name,
      node: { ok: true, version: process.version },
      git: { ok: gitInfo.ok, version: gitVersion, source: gitInfo.source || null },
      codex: {
        ok: verRes.ok,
        version: codexVersion,
        source: codexInfo.source,
        kind: codexInfo.kind,
        resolvedPath: codexInfo.resolvedPath,
      },
      loggedIn,
      loginStatus,
      windowsSandbox: whitelist.windowsSandbox,
      proxyMode,
      whitelist: {
        exists: whitelist.exists,
        model: whitelist.model,
        modelReasoningEffort: whitelist.modelReasoningEffort,
        serviceTier: whitelist.serviceTier,
        windowsSandbox: whitelist.windowsSandbox,
      },
      warnings,
      remediation,
    };
  }

  async exec(opts) {
    return this._run({ ...opts, mode: 'exec' });
  }

  async resume(opts) {
    return this._run({ ...opts, mode: 'resume' });
  }

  async _run(opts) {
    const {
      mode,
      codexPath = 'codex',
      proxyMode = 'inherit_system',
      env = process.env,
      codexHome,
      homeDir,
      platform = process.platform,
      workspace,
      isGitRepo = true,
      workspaceMode = 'in-place',
      sandbox = 'workspace-write',
      disableCodexMcp = true,
      outputSchemaPath = '',
      outputLastMessagePath = '',
      eventsPath = '',
      stderrPath = '',
      threadId = '',
      prompt = '',
      timeoutSec = 900,
      model = '',
      reasoningEffort = '',
      serviceTier = '',
      windowsSandbox,
      onSpawn,
      signal,
    } = opts;

    const codexInfo = this._resolveCodex({ codexPath, env, platform });
    if (!codexInfo.ok) {
      return {
        ok: false,
        exitCode: null,
        spawnError: codexInfo.message || 'Codex binary not found.',
        reason: codexInfo.reason || 'not_found',
        timedOut: false,
        cancelled: false,
        args: [],
        parsedEvents: createJsonlAccumulator(),
        stderrTail: '',
        durationMs: 0,
      };
    }

    const effectiveWinSandbox = windowsSandbox !== undefined
      ? windowsSandbox
      : this._readWhitelist({ codexHome, env, homeDir }).windowsSandbox;

    const built = buildCodexExecArgs({
      mode,
      workspace,
      isGitRepo,
      workspaceMode,
      sandbox,
      disableCodexMcp,
      outputSchemaPath,
      outputLastMessagePath,
      threadId,
      platform,
      windowsSandbox: effectiveWinSandbox,
      model,
      reasoningEffort,
      serviceTier,
    });

    if (!built.ok) {
      return {
        ok: false,
        exitCode: null,
        configError: built.message,
        configExitCode: built.exitCode,
        reason: built.reason,
        timedOut: false,
        cancelled: false,
        args: [],
        parsedEvents: createJsonlAccumulator(),
        stderrTail: '',
        durationMs: 0,
      };
    }

    const childEnv = buildChildEnv({
      baseEnv: env,
      proxyMode,
      codexDir: codexInfo.dir || '',
      platform,
    });

    const fullArgs = [...codexInfo.prefixArgs, ...built.args];
    const startedAt = Date.now();

    let eventsStream = null;
    if (eventsPath) {
      mkdirSync(dirname(eventsPath), { recursive: true });
      eventsStream = createWriteStream(eventsPath, { encoding: 'utf8' });
    }
    let stderrStream = null;
    if (stderrPath) {
      mkdirSync(dirname(stderrPath), { recursive: true });
      stderrStream = createWriteStream(stderrPath, { encoding: 'utf8' });
    }

    return new Promise((resolvePromise) => {
      const acc = createJsonlAccumulator();
      const stdoutDecoder = new StringDecoder('utf8');
      let lineBuf = '';
      let stderrTail = '';
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let child;

      const finish = async (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        const tail = stdoutDecoder.end();
        if (tail) lineBuf += tail;
        if (lineBuf.trim()) {
          parseCodexJsonlLine(lineBuf, acc);
          lineBuf = '';
        }
        await Promise.all([closeStreamPromise(eventsStream), closeStreamPromise(stderrStream)]);
        resolvePromise({
          ...result,
          args: built.args,
          effectiveSandbox: built.effectiveSandbox,
          parsedEvents: acc,
          stderrTail,
          timedOut,
          cancelled,
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      };

      let timer = null;
      let onAbort = null;

      try {
        child = this._spawn(codexInfo.command, fullArgs, {
          cwd: workspace,
          env: childEnv,
          shell: false,
          windowsHide: true,
          detached: platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({ ok: false, exitCode: null, spawnError: err.message, pid: null });
        return;
      }

      if (child.pid && typeof onSpawn === 'function') {
        try {
          onSpawn(child.pid);
        } catch {
          // Do not abort execution if onSpawn hook throws.
        }
      }

      if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          if (child.pid) killProcessTree(child.pid, { platform });
        }, timeoutSec * 1000);
      }

      if (signal) {
        onAbort = () => {
          cancelled = true;
          if (child.pid) killProcessTree(child.pid, { platform });
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(Buffer.from(String(prompt ?? ''), 'utf8'));
        child.stdin.end();
      }

      child.stdout?.on('data', (chunk) => {
        if (eventsStream) eventsStream.write(chunk);
        const text = stdoutDecoder.write(chunk);
        lineBuf += text;
        let idx;
        while ((idx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 1);
          parseCodexJsonlLine(line, acc);
        }
      });

      child.stderr?.on('data', (chunk) => {
        if (stderrStream) stderrStream.write(chunk);
        stderrTail = appendBounded(stderrTail, chunk.toString('utf8'), STDERR_TAIL_MAX_CHARS);
      });

      child.on('error', (err) => {
        finish({ ok: false, exitCode: null, spawnError: err.message, pid: child.pid || null });
      });

      child.on('close', (code, termSignal) => {
        finish({
          ok: code === 0 && !timedOut && !cancelled && !acc.turnFailed,
          exitCode: code,
          signal: termSignal || null,
          pid: child.pid || null,
        });
      });
    });
  }

  async deleteThread(threadId, opts = {}) {
    const {
      codexPath = 'codex',
      proxyMode = 'inherit_system',
      env = process.env,
      platform = process.platform,
    } = opts;

    const trimmed = String(threadId || '').trim();
    if (!isValidUuid(trimmed)) {
      return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, error: 'threadId must be a valid UUID.' };
    }

    const codexInfo = this._resolveCodex({ codexPath, env, platform });
    if (!codexInfo.ok) {
      return { ok: false, exitCode: null, error: codexInfo.message || 'Codex binary not found.' };
    }

    const childEnv = buildChildEnv({
      baseEnv: env,
      proxyMode,
      codexDir: codexInfo.dir || '',
      platform,
    });

    const res = await runQuickCommand(
      codexInfo.command,
      [...codexInfo.prefixArgs, 'delete', '--force', trimmed],
      { env: childEnv, timeoutMs: 15000, spawnFn: this._spawn },
    );

    return {
      ok: res.ok,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
    };
  }
}
