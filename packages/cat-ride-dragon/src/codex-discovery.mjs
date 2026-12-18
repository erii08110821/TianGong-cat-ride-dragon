/**
 * Binary discovery for Codex CLI and Git, `.cmd`/`.bat` shim resolution (never `cmd.exe`),
 * and strict whitelist-only TOML state machine for `$CODEX_HOME/config.toml`.
 * Zero external dependencies (Node.js built-ins only).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { REASONING_EFFORTS } from './constants.mjs';
import { getEnvCaseInsensitive, hasControlChars } from './path-utils.mjs';

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_SHIM_BYTES = 64 * 1024;
const VALID_WINDOWS_SANDBOX = new Set(['elevated', 'unelevated']);
const SERVICE_TIER_RE = /^[A-Za-z0-9._-]{1,64}$/;

function isExistingFile(p, statSyncFn = statSync) {
  try {
    return statSyncFn(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Parses a single-line TOML string literal (basic `"..."` or literal `'...'`),
 * ignoring trailing `#` comments outside quotes.
 */
function parseTomlStringValue(raw) {
  const s = raw.trim();
  if (!s) return null;
  const quote = s[0];
  if (quote !== '"' && quote !== "'") return null;
  // Reject multiline opening handled by caller.
  if (s.startsWith('"""') || s.startsWith("'''")) return null;

  if (quote === "'") {
    const end = s.indexOf("'", 1);
    if (end === -1) return null;
    const rest = s.slice(end + 1).trim();
    if (rest && !rest.startsWith('#')) return null;
    return s.slice(1, end);
  }

  let out = '';
  for (let i = 1; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) return null;
      const nxt = s[i + 1];
      if (nxt === '"' || nxt === '\\') {
        out += nxt;
      } else if (nxt === 'n') {
        out += '\n';
      } else if (nxt === 'r') {
        out += '\r';
      } else if (nxt === 't') {
        out += '\t';
      } else {
        out += nxt;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      const rest = s.slice(i + 1).trim();
      if (rest && !rest.startsWith('#')) return null;
      return out;
    }
    out += ch;
  }
  return null;
}

/**
 * Checks whether a value starts an unclosed TOML multiline string (`"""` or `'''`).
 * Returns the delimiter if unclosed on this line, else null.
 */
function detectOpenMultiline(rawVal) {
  const s = rawVal.trim();
  for (const delim of ['"""', "'''"]) {
    if (!s.startsWith(delim)) continue;
    const afterOpen = s.slice(3);
    if (delim === "'''") {
      return afterOpen.includes("'''") ? null : delim;
    }
    let i = 0;
    while (i < afterOpen.length) {
      if (afterOpen[i] === '\\') {
        i += 2;
        continue;
      }
      if (afterOpen.startsWith('"""', i)) {
        return null;
      }
      i += 1;
    }
    return delim;
  }
  return null;
}

function lineClosesMultiline(line, delim) {
  if (delim === "'''") {
    return line.includes("'''");
  }
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1;
      continue;
    }
    if (line.startsWith('"""', i)) {
      return true;
    }
  }
  return false;
}

function normalizeSectionHeader(rawHeader) {
  const inner = rawHeader.trim();
  if (!inner) return '__other__';
  if (inner === 'windows' || inner === '"windows"' || inner === "'windows'") {
    return 'windows';
  }
  return '__other__';
}

function findEqualsOutsideQuotes(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#') {
        return -1;
      } else if (ch === '=') {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Whitelist-only state machine reader for `$CODEX_HOME/config.toml`.
 * Extracts ONLY:
 *   - top-level `model`
 *   - top-level `model_reasoning_effort`
 *   - top-level `service_tier`
 *   - `[windows].sandbox` (only `'elevated'` or `'unelevated'`)
 * Never reads any other section/key or any credentials file.
 */
export function readCodexUserWhitelist(opts = {}) {
  const {
    codexHome,
    env = process.env,
    homeDir = homedir(),
    existsSyncFn = existsSync,
    readFileSyncFn = readFileSync,
    statSyncFn = statSync,
  } = opts;

  const empty = {
    exists: false,
    model: '',
    modelReasoningEffort: '',
    serviceTier: '',
    windowsSandbox: '',
  };

  const baseDir = codexHome || getEnvCaseInsensitive(env, 'CODEX_HOME').value || join(homeDir, '.codex');
  if (!baseDir || typeof baseDir !== 'string') return empty;
  const configPath = join(baseDir, 'config.toml');

  try {
    if (!existsSyncFn(configPath)) return empty;
    const st = statSyncFn(configPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return empty;
  } catch {
    return empty;
  }

  let content;
  try {
    content = readFileSyncFn(configPath, 'utf8');
  } catch {
    return empty;
  }

  if (content.charCodeAt(0) === 0xFEFF) {
    content = content.slice(1);
  }

  const result = {
    exists: true,
    model: '',
    modelReasoningEffort: '',
    serviceTier: '',
    windowsSandbox: '',
  };

  let section = '';
  let openMultiline = null;
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    if (openMultiline) {
      if (lineClosesMultiline(rawLine, openMultiline)) {
        openMultiline = null;
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[[')) {
      section = '__other__';
      continue;
    }

    if (trimmed.startsWith('[')) {
      const closeIdx = trimmed.indexOf(']');
      if (closeIdx > 1) {
        section = normalizeSectionHeader(trimmed.slice(1, closeIdx));
      } else {
        section = '__other__';
      }
      continue;
    }

    const eqIdx = findEqualsOutsideQuotes(trimmed);
    if (eqIdx === -1) continue;

    const rawKey = trimmed.slice(0, eqIdx).trim();
    const rawVal = trimmed.slice(eqIdx + 1).trim();

    const ml = detectOpenMultiline(rawVal);
    if (ml) {
      openMultiline = ml;
      continue;
    }

    // Strict whitelist gate: do not parse or retain any non-whitelisted key.
    const isRootModel = section === '' && rawKey === 'model';
    const isRootEffort = section === '' && rawKey === 'model_reasoning_effort';
    const isRootTier = section === '' && rawKey === 'service_tier';
    const isWinSandbox = section === 'windows' && rawKey === 'sandbox';

    if (!isRootModel && !isRootEffort && !isRootTier && !isWinSandbox) {
      continue;
    }

    const parsed = parseTomlStringValue(rawVal);
    if (parsed === null || hasControlChars(parsed)) continue;
    const cleaned = parsed.trim();

    if (isRootModel && cleaned.length > 0 && cleaned.length <= 128) {
      result.model = cleaned;
    } else if (isRootEffort && REASONING_EFFORTS.includes(cleaned)) {
      result.modelReasoningEffort = cleaned;
    } else if (isRootTier && SERVICE_TIER_RE.test(cleaned)) {
      result.serviceTier = cleaned;
    } else if (isWinSandbox && VALID_WINDOWS_SANDBOX.has(cleaned)) {
      result.windowsSandbox = cleaned;
    }
  }

  return result;
}

/**
 * Resolves a Windows `.cmd` or `.bat` shim into its underlying `.js`/`.mjs`/`.cjs`
 * entry (launched via `nodeExecPath`) or native `.exe` (launched directly).
 * Never delegates execution to `cmd.exe`.
 */
export function parseCmdShim(shimPath, opts = {}) {
  const {
    readFileSyncFn = readFileSync,
    statSyncFn = statSync,
    nodeExecPath = process.execPath,
  } = opts;

  const absShim = resolve(shimPath);
  try {
    const st = statSyncFn(absShim);
    if (!st.isFile() || st.size > MAX_SHIM_BYTES) {
      return { ok: false, error: 'Shim file missing or too large.' };
    }
  } catch {
    return { ok: false, error: 'Shim file is not accessible.' };
  }

  let content;
  try {
    content = readFileSyncFn(absShim, 'utf8');
  } catch (err) {
    return { ok: false, error: `Failed to read shim: ${err.message}` };
  }

  const shimDir = dirname(absShim);
  const expanded = content
    .replace(/%~dp0/gi, `${shimDir}\\`)
    .replace(/%dp0%/gi, shimDir);

  const scriptCandidates = [];
  const exeCandidates = [];

  // Match quoted tokens or bare whitespace-delimited tokens containing target extensions.
  const tokenRe = /"([^"\r\n]+?\.(?:mjs|cjs|js|exe))"|([^\s"'\r\n]+?\.(?:mjs|cjs|js|exe))/gi;
  let match;
  while ((match = tokenRe.exec(expanded)) !== null) {
    // Batch syntax uses backslashes even when the shim is inspected on POSIX.
    const rawCandidate = (match[1] || match[2] || '').trim().replaceAll('\\', '/');
    if (process.platform !== 'win32' && /^(?:[a-z]:|\/\/)/i.test(rawCandidate)) continue;
    if (!rawCandidate || rawCandidate.includes('%') || rawCandidate.includes('$')) continue;
    const candidate = isAbsolute(rawCandidate) || /^[A-Za-z]:[\\/]/.test(rawCandidate)
      ? resolve(rawCandidate)
      : resolve(shimDir, rawCandidate);
    const ext = extname(candidate).toLowerCase();
    const base = basename(candidate).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      if (!scriptCandidates.includes(candidate)) scriptCandidates.push(candidate);
    } else if (ext === '.exe') {
      if (base === 'node.exe' || base === 'cmd.exe' || base === 'powershell.exe' || base === 'pwsh.exe') {
        continue;
      }
      if (!exeCandidates.includes(candidate)) exeCandidates.push(candidate);
    }
  }

  for (const scriptPath of scriptCandidates) {
    if (isExistingFile(scriptPath, statSyncFn)) {
      return {
        ok: true,
        command: nodeExecPath,
        prefixArgs: [scriptPath],
        resolvedPath: scriptPath,
        kind: 'node-script',
        dir: dirname(absShim),
      };
    }
  }

  for (const exePath of exeCandidates) {
    if (isExistingFile(exePath, statSyncFn)) {
      return {
        ok: true,
        command: exePath,
        prefixArgs: [],
        resolvedPath: exePath,
        kind: 'binary',
        dir: dirname(exePath),
      };
    }
  }

  return {
    ok: false,
    error: `Unable to resolve .cmd/.bat shim to an executable or JS entry without cmd.exe: ${basename(absShim)}`,
  };
}

function wrapExecutable(filePath, source, opts) {
  const { readFileSyncFn, statSyncFn, nodeExecPath } = opts;
  const abs = resolve(filePath);
  const ext = extname(abs).toLowerCase();

  if (ext === '.ps1') {
    return { ok: false, reason: 'ps1_unsupported', message: 'PowerShell .ps1 shims are not invoked directly.' };
  }
  if (ext === '.cmd' || ext === '.bat') {
    const parsed = parseCmdShim(abs, { readFileSyncFn, statSyncFn, nodeExecPath });
    if (!parsed.ok) {
      return { ok: false, reason: 'shim_unresolved', message: parsed.error };
    }
    return { ...parsed, source, shimPath: abs };
  }
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') {
    return {
      ok: true,
      command: nodeExecPath,
      prefixArgs: [abs],
      resolvedPath: abs,
      kind: 'node-script',
      dir: dirname(abs),
      source,
    };
  }
  return {
    ok: true,
    command: abs,
    prefixArgs: [],
    resolvedPath: abs,
    kind: 'binary',
    dir: dirname(abs),
    source,
  };
}

function findInPath(names, env, platform, statSyncFn) {
  const rawPath = getEnvCaseInsensitive(env, 'PATH').value || '';
  if (!rawPath) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = String(rawPath).split(sep);

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExistingFile(candidate, statSyncFn)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Discovers the Codex CLI executable in priority order:
 *   1. Explicit `codexPath` (when not bare `codex`/`codex.exe`)
 *   2. `PATH` lookup
 *   3. Windows MSIX `Get-AppxPackage -Name 'OpenAI.Codex'` -> `app\resources\codex.exe`
 * Resolves `.cmd`/`.bat` shims without invoking `cmd.exe`.
 */
export function resolveCodexBinary(opts = {}) {
  const {
    codexPath = 'codex',
    env = process.env,
    platform = process.platform,
    execFileSyncFn = execFileSync,
    readFileSyncFn = readFileSync,
    statSyncFn = statSync,
    nodeExecPath = process.execPath,
  } = opts;

  const wrapOpts = { readFileSyncFn, statSyncFn, nodeExecPath };
  const configured = typeof codexPath === 'string' ? codexPath.trim() : '';
  const isBareDefault = !configured || configured.toLowerCase() === 'codex' || configured.toLowerCase() === 'codex.exe';
  const hasPathSep = configured.includes('/') || configured.includes('\\') || /^[A-Za-z]:/.test(configured);

  // 1. Explicit configured path
  if (!isBareDefault) {
    if (hasPathSep) {
      const abs = resolve(configured);
      if (isExistingFile(abs, statSyncFn)) {
        return wrapExecutable(abs, 'explicit', wrapOpts);
      }
      return {
        ok: false,
        reason: 'explicit_not_found',
        message: `Configured codexPath does not exist: ${configured}`,
      };
    }
    const foundExplicit = findInPath([configured], env, platform, statSyncFn);
    if (foundExplicit) {
      return wrapExecutable(foundExplicit, 'explicit', wrapOpts);
    }
    return {
      ok: false,
      reason: 'explicit_not_found',
      message: `Configured codexPath was not found in PATH: ${configured}`,
    };
  }

  // 2. PATH lookup
  const pathNames = platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex.bat']
    : ['codex'];
  const fromPath = findInPath(pathNames, env, platform, statSyncFn);
  if (fromPath) {
    const wrapped = wrapExecutable(fromPath, 'path', wrapOpts);
    if (wrapped.ok) return wrapped;
  }

  // 3. Windows dynamic MSIX / AppX discovery (never hardcode versioned path)
  if (platform === 'win32') {
    try {
      const output = execFileSyncFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation)",
        ],
        {
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const installLocation = String(output || '').trim();
      if (installLocation) {
        const candidate = join(installLocation, 'app', 'resources', 'codex.exe');
        if (isExistingFile(candidate, statSyncFn)) {
          return wrapExecutable(candidate, 'appx', wrapOpts);
        }
      }
    } catch {
      // Ignore AppX discovery errors and report not_found.
    }
  }

  return {
    ok: false,
    reason: 'not_found',
    message: 'Codex CLI was not found. Configure codexPath, install @openai/codex, or install Codex Desktop.',
  };
}

/**
 * Discovers the Git executable: `PATH` first, then standard Windows install locations.
 */
export function resolveGitBinary(opts = {}) {
  const {
    env = process.env,
    platform = process.platform,
    statSyncFn = statSync,
  } = opts;

  const names = platform === 'win32' ? ['git.exe'] : ['git'];
  const fromPath = findInPath(names, env, platform, statSyncFn);
  if (fromPath) {
    return { ok: true, command: fromPath, source: 'path' };
  }

  if (platform === 'win32') {
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles').value || 'C:\\Program Files';
    const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)').value || 'C:\\Program Files (x86)';
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA').value || '';
    const candidates = [
      join(programFiles, 'Git', 'cmd', 'git.exe'),
      join(programFilesX86, 'Git', 'cmd', 'git.exe'),
    ];
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'));
    }
    for (const candidate of candidates) {
      if (isExistingFile(candidate, statSyncFn)) {
        return { ok: true, command: candidate, source: 'default-location' };
      }
    }
  }

  return { ok: false, reason: 'not_found', command: null };
}
