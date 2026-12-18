/**
 * Unified diff extraction, strict path validation, and `git apply --check` / apply
 * with CRLF/LF compatibility for `patch-only` mode.
 * Zero external dependencies (Node.js built-ins only).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { resolveGitBinary } from './codex-discovery.mjs';
import { EXIT_CODES, isDeniedReadPath, isProtectedWritePath } from './constants.mjs';
import { matchWriteScope } from './contract.mjs';
import {
  hasParentTraversal,
  isExplicitAbsolute,
  isPathInside,
  normalizeRelPath,
  realpathWithParent,
  toPosix,
} from './path-utils.mjs';

function ensureTrailingNewline(text) {
  return text.endsWith('\n') ? text : `${text}\n`;
}

function looksLikeUnifiedDiff(text) {
  const hasHeaders = /^--- [^\r\n]+/m.test(text) && /^\+\+\+ [^\r\n]+/m.test(text);
  const hasHunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text);
  return hasHeaders && hasHunk;
}

/**
 * Extracts a unified diff from raw `-o` output (accepts raw diff or a single fenced ```diff block).
 */
export function extractUnifiedDiff(rawText) {
  const text = String(rawText ?? '');
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Patch output is empty.' };
  }

  if ((trimmed.startsWith('diff --git ') || trimmed.startsWith('--- ')) && looksLikeUnifiedDiff(trimmed)) {
    return { ok: true, patch: ensureTrailingNewline(trimmed), fenced: false };
  }

  const fenceRe = /```(?:diff|patch)?[ \t]*\r?\n([\s\S]*?)```/gi;
  const matches = [];
  let m;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    matches.push(m[1]);
  }

  if (matches.length === 1) {
    const inner = matches[0].replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
    if (looksLikeUnifiedDiff(inner)) {
      return { ok: true, patch: ensureTrailingNewline(inner), fenced: true };
    }
  }

  return { ok: false, error: 'No valid single unified diff found in patch output.' };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:$|[ \t])/;
const MAX_HUNK_INT = 0x7fffffff;
const GIT_MODE_HEADER_RE = /^(?:new file mode|old mode|new mode|deleted file mode) (?:100644|100755)$/;
const GIT_INDEX_HEADER_RE = /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: (?:100644|100755))?$/;
const GIT_SIMILARITY_HEADER_RE = /^(?:similarity|dissimilarity) index (?:100|[1-9]?\d)%$/;
const UTF8_DECODER_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseHunkHeader(line) {
  const hm = HUNK_HEADER_RE.exec(line);
  if (!hm) return { ok: false };
  const rawOldStart = hm[1];
  const rawOldCount = hm[2] !== undefined ? hm[2] : '1';
  const rawNewStart = hm[3];
  const rawNewCount = hm[4] !== undefined ? hm[4] : '1';
  if (
    rawOldStart.length > 10
    || rawOldCount.length > 10
    || rawNewStart.length > 10
    || rawNewCount.length > 10
  ) {
    return { ok: false };
  }
  const oldStart = Number(rawOldStart);
  const oldCount = Number(rawOldCount);
  const newStart = Number(rawNewStart);
  const newCount = Number(rawNewCount);
  if (
    !Number.isSafeInteger(oldStart)
    || !Number.isSafeInteger(oldCount)
    || !Number.isSafeInteger(newStart)
    || !Number.isSafeInteger(newCount)
    || oldStart > MAX_HUNK_INT
    || oldCount > MAX_HUNK_INT
    || newStart > MAX_HUNK_INT
    || newCount > MAX_HUNK_INT
    || oldStart + oldCount > MAX_HUNK_INT
    || newStart + newCount > MAX_HUNK_INT
  ) {
    return { ok: false };
  }
  return { ok: true, oldStart, oldCount, newStart, newCount };
}
const C_SINGLE_ESCAPES = Object.freeze({
  '"': 0x22,
  '\\': 0x5c,
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
});

/**
 * Strictly decodes a Git C-style quoted path (`unquote_c_style` in Git's quote.c).
 * Decodes standard C escapes and 3-digit octal UTF-8 byte sequences (`\[0-3][0-7]{2}`).
 * Rejects unterminated quotes, unknown escapes, invalid UTF-8, NUL bytes, and control chars.
 */
function decodeGitQuotedPath(quotedToken) {
  const s = String(quotedToken ?? '');
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') {
    return { ok: false, error: `Unterminated or malformed quoted path in patch: ${s}` };
  }

  const bytes = [];
  const end = s.length - 1;
  for (let i = 1; i < end; i += 1) {
    const ch = s[i];
    if (ch === '"') {
      return { ok: false, error: `Unescaped quote inside quoted patch path: ${s}` };
    }
    if (ch === '\\') {
      if (i + 1 >= end) {
        return { ok: false, error: `Dangling backslash escape in quoted patch path: ${s}` };
      }
      const nxt = s[i + 1];
      if (Object.prototype.hasOwnProperty.call(C_SINGLE_ESCAPES, nxt)) {
        bytes.push(C_SINGLE_ESCAPES[nxt]);
        i += 1;
        continue;
      }
      if (nxt >= '0' && nxt <= '3') {
        if (i + 3 >= end) {
          return { ok: false, error: `Truncated octal escape in quoted patch path: ${s}` };
        }
        const d1 = s[i + 2];
        const d2 = s[i + 3];
        if (d1 < '0' || d1 > '7' || d2 < '0' || d2 > '7') {
          return { ok: false, error: `Invalid octal escape in quoted patch path: ${s}` };
        }
        const byteVal = parseInt(s.slice(i + 1, i + 4), 8);
        bytes.push(byteVal);
        i += 3;
        continue;
      }
      return { ok: false, error: `Unknown escape sequence \\${nxt} in quoted patch path: ${s}` };
    }

    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 >= end) {
        return { ok: false, error: 'Invalid surrogate code unit in quoted patch path.' };
      }
      const low = s.charCodeAt(i + 1);
      if (low < 0xDC00 || low > 0xDFFF) {
        return { ok: false, error: 'Invalid surrogate code unit in quoted patch path.' };
      }
      const encoded = Buffer.from(s.slice(i, i + 2), 'utf8');
      for (const b of encoded) bytes.push(b);
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return { ok: false, error: 'Invalid surrogate code unit in quoted patch path.' };
    } else {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }

  let decoded;
  try {
    decoded = UTF8_DECODER_FATAL.decode(Uint8Array.from(bytes));
  } catch {
    return { ok: false, error: `Invalid UTF-8 byte sequence in quoted patch path: ${s}` };
  }

  if (/[\x00-\x1f\x7f]/.test(decoded)) {
    return { ok: false, error: 'Decoded quoted patch path contains NUL or control characters.' };
  }

  return { ok: true, value: decoded };
}

/**
 * Finds the index of the closing unescaped `"` for a quoted token starting at `startIdx`.
 * Returns -1 if unterminated.
 */
function findClosingQuote(str, startIdx) {
  for (let i = startIdx + 1; i < str.length; i += 1) {
    if (str[i] === '\\') {
      i += 1;
      continue;
    }
    if (str[i] === '"') {
      return i;
    }
  }
  return -1;
}

function stripDiffPrefix(rawToken, side, { allowTimestamp = false, inGitHeader = false } = {}) {
  const raw = String(rawToken ?? '');
  if (!raw) {
    return { ok: false, error: 'Empty path token in patch header.' };
  }

  let token;
  if (raw[0] === '"') {
    const closeIdx = findClosingQuote(raw, 0);
    if (closeIdx === -1) {
      return { ok: false, error: `Unterminated quoted path in patch header: ${raw}` };
    }
    const afterQuote = raw.slice(closeIdx + 1);
    if (allowTimestamp) {
      if (afterQuote.length > 0 && !afterQuote.startsWith('\t')) {
        return { ok: false, error: `Unexpected trailing characters after quoted path: ${raw}` };
      }
    } else if (afterQuote.length > 0) {
      return { ok: false, error: `Unexpected trailing characters after quoted path: ${raw}` };
    }
    const decoded = decodeGitQuotedPath(raw.slice(0, closeIdx + 1));
    if (!decoded.ok) {
      return { ok: false, error: decoded.error };
    }
    token = decoded.value;
    if (token.includes('\\')) {
      return { ok: false, error: 'Backslash is forbidden in unified diff patch paths.' };
    }
  } else {
    token = raw;
    if (allowTimestamp) {
      // Strip optional tab-separated timestamp from `--- a/foo\t2026-...` without trimming spaces.
      const tabIdx = token.indexOf('\t');
      if (tabIdx !== -1) {
        token = token.slice(0, tabIdx);
      } else if (!inGitHeader && token.includes(' ')) {
        return {
          ok: false,
          error: `Space-separated path or timestamp in non-git header is forbidden (use diff --git, C-quoting, or tab timestamp): ${raw}`,
        };
      }
    }
    if (!token) {
      return { ok: false, error: 'Empty path token in patch header.' };
    }
    if (/[\x00-\x1f\x7f]/.test(token)) {
      return { ok: false, error: 'Patch path contains NUL or control characters.' };
    }
    if (typeof token.isWellFormed === 'function' && !token.isWellFormed()) {
      return { ok: false, error: 'Invalid surrogate code unit in patch path.' };
    }
    if (token.includes('\\')) {
      return { ok: false, error: 'Backslash is forbidden in unified diff patch paths.' };
    }
  }

  if (side === 'raw') {
    return { ok: true, path: token };
  }
  if (token === '/dev/null') return { ok: true, path: null };
  if (side === 'a') {
    if (!token.startsWith('a/')) {
      return { ok: false, error: `Patch header path for side "a" must start with "a/" or be "/dev/null": ${token}` };
    }
    return { ok: true, path: token.slice(2) };
  }
  if (side === 'b') {
    if (!token.startsWith('b/')) {
      return { ok: false, error: `Patch header path for side "b" must start with "b/" or be "/dev/null": ${token}` };
    }
    return { ok: true, path: token.slice(2) };
  }
  return { ok: false, error: `Invalid patch header side: ${side}` };
}

function parseDiffGitHeaderTokens(rest) {
  const s = String(rest ?? '');
  if (!s) return { ok: false, error: 'Empty diff --git header.' };

  if (s[0] === '"') {
    const closeIdx = findClosingQuote(s, 0);
    if (closeIdx === -1) {
      return { ok: false, error: `Unterminated quoted path in diff --git header: ${s}` };
    }
    if (closeIdx + 1 >= s.length || s[closeIdx + 1] !== ' ') {
      return { ok: false, error: `Missing single space separator after quoted path in diff --git header: ${s}` };
    }
    const first = s.slice(0, closeIdx + 1);
    const second = s.slice(closeIdx + 2);
    if (!second) return { ok: false, error: `Missing second path in diff --git header: ${s}` };
    if (second[0] === '"' && findClosingQuote(second, 0) !== second.length - 1) {
      return { ok: false, error: `Malformed second quoted path in diff --git header: ${s}` };
    }
    return { ok: true, first, second };
  }

  // Unquoted first path followed by a unique ` "b/` quoted second path; fail-closed if ambiguous.
  const quotedBBoundaries = [];
  let qFrom = 0;
  while (qFrom < s.length) {
    const idx = s.indexOf(' "b/', qFrom);
    if (idx === -1) break;
    quotedBBoundaries.push(idx);
    qFrom = idx + 1;
  }
  if (quotedBBoundaries.length > 1) {
    return { ok: false, error: `Ambiguous quoted second path in diff --git header: ${s}` };
  }
  if (quotedBBoundaries.length === 1) {
    const quotedBIdx = quotedBBoundaries[0];
    const candidateSecond = s.slice(quotedBIdx + 1);
    if (findClosingQuote(candidateSecond, 0) === candidateSecond.length - 1) {
      const first = s.slice(0, quotedBIdx);
      if (first) {
        return { ok: true, first, second: candidateSecond };
      }
    }
  }

  // Symmetric same-path form: `a/<path> b/<path>` (unambiguously supports spaces in `<path>`).
  if (s.startsWith('a/') && (s.length - 1) % 2 === 0) {
    const mid = (s.length - 1) / 2;
    if (s[mid] === ' ' && s.slice(mid + 1) === `b/${s.slice(2, mid)}`) {
      return { ok: true, first: s.slice(0, mid), second: s.slice(mid + 1) };
    }
  }

  // Unique ` b/` boundary for unquoted renames/copies; fail-closed on 0 or multiple matches.
  const boundaries = [];
  let searchFrom = 0;
  while (searchFrom < s.length) {
    const idx = s.indexOf(' b/', searchFrom);
    if (idx === -1) break;
    boundaries.push(idx);
    searchFrom = idx + 1;
  }
  if (boundaries.length === 1) {
    const idx = boundaries[0];
    const first = s.slice(0, idx);
    const second = s.slice(idx + 1);
    if (first && second) {
      return { ok: true, first, second };
    }
  }

  return { ok: false, error: `Ambiguous or malformed unquoted diff --git header: ${s}` };
}

function stepHunkLine(line, oldRem, newRem) {
  if (line.startsWith('\\')) {
    return { oldRem, newRem, isBody: true, isNoNewline: true };
  }
  if (line.startsWith(' ') || line === '') {
    if (oldRem <= 0 || newRem <= 0) {
      return { oldRem, newRem, isBody: false, isNoNewline: false };
    }
    return {
      oldRem: oldRem - 1,
      newRem: newRem - 1,
      isBody: true,
      isNoNewline: false,
    };
  }
  if (line.startsWith('-')) {
    if (oldRem <= 0) {
      return { oldRem, newRem, isBody: false, isNoNewline: false };
    }
    return {
      oldRem: oldRem - 1,
      newRem,
      isBody: true,
      isNoNewline: false,
    };
  }
  if (line.startsWith('+')) {
    if (newRem <= 0) {
      return { oldRem, newRem, isBody: false, isNoNewline: false };
    }
    return {
      oldRem,
      newRem: newRem - 1,
      isBody: true,
      isNoNewline: false,
    };
  }
  return { oldRem, newRem, isBody: false, isNoNewline: false };
}

/**
 * Parses all touched paths from a unified diff and checks them against
 * traversal, symlink escape, `PROTECTED_WRITE_GLOBS`, `denyReadGlobs`, and `writeScopes`.
 */
export function validatePatchPaths(patchText, opts = {}) {
  const {
    workspace,
    writeScopes = [],
    extraDenyReadGlobs = [],
    platform = process.platform,
  } = opts;

  const errors = [];
  const rawPaths = [];
  const rawNormalized = String(patchText ?? '').replace(/\r?\n$/, '');
  const lines = rawNormalized.length > 0 ? rawNormalized.split(/\r?\n/) : [];

  let oldRem = 0;
  let newRem = 0;
  let sawMinusHeader = false;
  let sawPlusHeader = false;
  let canAcceptHunk = false;
  let inGitHeader = false;
  let justFinishedHunk = false;

  const resetSectionState = () => {
    sawMinusHeader = false;
    sawPlusHeader = false;
    canAcceptHunk = false;
    inGitHeader = false;
    justFinishedHunk = false;
  };

  const resetNonGitHeaderState = () => {
    sawMinusHeader = false;
    sawPlusHeader = false;
    canAcceptHunk = false;
    justFinishedHunk = false;
  };

  const pushHeaderPath = (rawToken, side, headerOpts) => {
    const res = stripDiffPrefix(rawToken, side, headerOpts);
    if (!res.ok) {
      errors.push({ path: String(rawToken || '*').trim() || '*', message: res.error });
      return;
    }
    if (res.path !== null) rawPaths.push(res.path);
  };

  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      const stepped = stepHunkLine(line, oldRem, newRem);
      if (!stepped.isBody) {
        errors.push({
          path: '*',
          message: `Malformed hunk body line while expecting ${oldRem} old / ${newRem} new remaining lines.`,
        });
        oldRem = 0;
        newRem = 0;
        resetSectionState();
      } else {
        oldRem = stepped.oldRem;
        newRem = stepped.newRem;
        if (oldRem === 0 && newRem === 0) {
          justFinishedHunk = true;
        }
        continue;
      }
    }

    if (line === '') {
      resetSectionState();
      continue;
    }

    if (justFinishedHunk && line.startsWith('\\')) {
      justFinishedHunk = false;
      continue;
    }

    if (line.startsWith('@@')) {
      inGitHeader = false;
      justFinishedHunk = false;
      if (!canAcceptHunk) {
        errors.push({ path: '*', message: `Unexpected hunk header outside active file section: ${line}` });
        sawMinusHeader = false;
        sawPlusHeader = false;
        continue;
      }
      const parsedHunk = parseHunkHeader(line);
      if (!parsedHunk.ok) {
        errors.push({ path: '*', message: `Invalid or overflowing hunk header: ${line}` });
        sawMinusHeader = false;
        sawPlusHeader = false;
        canAcceptHunk = false;
        continue;
      }
      oldRem = parsedHunk.oldCount;
      newRem = parsedHunk.newCount;
      if (oldRem === 0 && newRem === 0) {
        justFinishedHunk = true;
      }
      continue;
    }

    if (line.startsWith('diff --git ')) {
      inGitHeader = true;
      resetNonGitHeaderState();
      const parsed = parseDiffGitHeaderTokens(line.slice(11));
      if (!parsed.ok) {
        errors.push({ path: '*', message: parsed.error });
      } else {
        pushHeaderPath(parsed.first, 'a', { allowTimestamp: false });
        pushHeaderPath(parsed.second, 'b', { allowTimestamp: false });
      }
    } else if (
      GIT_MODE_HEADER_RE.test(line)
      || GIT_INDEX_HEADER_RE.test(line)
      || GIT_SIMILARITY_HEADER_RE.test(line)
    ) {
      if (!inGitHeader) {
        resetSectionState();
        errors.push({ path: '*', message: `Git metadata header outside diff --git section: ${line}` });
      } else {
        resetNonGitHeaderState();
      }
    } else if (line.startsWith('rename from ')) {
      if (!inGitHeader) {
        resetSectionState();
        errors.push({ path: '*', message: `Git rename header outside diff --git section: ${line}` });
      } else {
        resetNonGitHeaderState();
        pushHeaderPath(line.slice(12), 'raw', { allowTimestamp: false });
      }
    } else if (line.startsWith('rename to ')) {
      if (!inGitHeader) {
        resetSectionState();
        errors.push({ path: '*', message: `Git rename header outside diff --git section: ${line}` });
      } else {
        resetNonGitHeaderState();
        pushHeaderPath(line.slice(10), 'raw', { allowTimestamp: false });
      }
    } else if (line.startsWith('copy from ')) {
      if (!inGitHeader) {
        resetSectionState();
        errors.push({ path: '*', message: `Git copy header outside diff --git section: ${line}` });
      } else {
        resetNonGitHeaderState();
        pushHeaderPath(line.slice(10), 'raw', { allowTimestamp: false });
      }
    } else if (line.startsWith('copy to ')) {
      if (!inGitHeader) {
        resetSectionState();
        errors.push({ path: '*', message: `Git copy header outside diff --git section: ${line}` });
      } else {
        resetNonGitHeaderState();
        pushHeaderPath(line.slice(8), 'raw', { allowTimestamp: false });
      }
    } else if (line.startsWith('--- ')) {
      sawMinusHeader = true;
      sawPlusHeader = false;
      canAcceptHunk = false;
      justFinishedHunk = false;
      pushHeaderPath(line.slice(4), 'a', { allowTimestamp: true, inGitHeader });
    } else if (line.startsWith('+++ ')) {
      sawPlusHeader = true;
      canAcceptHunk = sawMinusHeader;
      justFinishedHunk = false;
      pushHeaderPath(line.slice(4), 'b', { allowTimestamp: true, inGitHeader });
      inGitHeader = false;
    } else {
      resetSectionState();
      errors.push({
        path: '*',
        message: `Unrecognized or unsupported patch line outside hunk: ${line.slice(0, 120)}`,
      });
    }
  }

  if (oldRem > 0 || newRem > 0) {
    errors.push({
      path: '*',
      message: `Truncated hunk in patch (${oldRem} old / ${newRem} new lines remaining at EOF).`,
    });
  }

  const deduped = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    if (!seen.has(raw)) {
      seen.add(raw);
      deduped.push(raw);
    }
  }

  if (deduped.length === 0) {
    errors.push({ path: '*', message: 'Patch contains no target file paths.' });
  }

  const wsReal = workspace ? realpathWithParent(workspace) : '';
  const files = [];

  for (const raw of deduped) {
    if (!raw || raw.includes('\0')) {
      errors.push({ path: raw, message: 'Patch path is empty or contains null byte.' });
      continue;
    }
    if (isExplicitAbsolute(raw)) {
      errors.push({ path: raw, message: `Absolute path is forbidden in patch: ${raw}` });
      continue;
    }
    if (hasParentTraversal(raw)) {
      errors.push({ path: raw, message: `Parent traversal (..) is forbidden in patch: ${raw}` });
      continue;
    }
    const norm = normalizeRelPath(raw);
    if (!norm || norm === '.') {
      errors.push({ path: raw, message: 'Invalid normalized patch path.' });
      continue;
    }
    if (isProtectedWritePath(norm)) {
      errors.push({ path: norm, message: `Protected path is forbidden in patch: ${norm}` });
      continue;
    }
    if (isDeniedReadPath(norm, extraDenyReadGlobs)) {
      errors.push({ path: norm, message: `Sensitive path is forbidden in patch: ${norm}` });
      continue;
    }
    if (!matchWriteScope(norm, writeScopes, platform)) {
      errors.push({ path: norm, message: `Patch path is outside writeScopes: ${norm}` });
      continue;
    }
    if (wsReal) {
      let symlinkOrStatFailed = false;
      let cur = wsReal;
      for (const seg of norm.split('/')) {
        cur = join(cur, seg);
        let lst;
        try {
          lst = lstatSync(cur);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            break;
          }
          errors.push({ path: norm, message: `Unable to inspect path segment for ${norm}: ${err.message}` });
          symlinkOrStatFailed = true;
          break;
        }
        if (lst.isSymbolicLink()) {
          errors.push({ path: norm, message: `Symbolic link path is forbidden in patch: ${norm}` });
          symlinkOrStatFailed = true;
          break;
        }
      }
      if (symlinkOrStatFailed) continue;

      try {
        const resolved = realpathWithParent(join(wsReal, norm));
        if (!isPathInside(resolved, wsReal, platform)) {
          errors.push({ path: norm, message: `Patch path escapes workspace via symlink: ${norm}` });
          continue;
        }
        const resolvedRel = toPosix(relative(wsReal, resolved));
        if (resolvedRel && (isProtectedWritePath(resolvedRel) || isDeniedReadPath(resolvedRel, extraDenyReadGlobs))) {
          errors.push({ path: norm, message: `Patch symlink resolves to protected/sensitive path: ${norm}` });
          continue;
        }
        if (resolvedRel && !matchWriteScope(resolvedRel, writeScopes, platform)) {
          errors.push({ path: norm, message: `Resolved patch path is outside writeScopes: ${norm}` });
          continue;
        }
      } catch (err) {
        errors.push({ path: norm, message: `Unable to resolve patch path ${norm}: ${err.message}` });
        continue;
      }
    }
    if (!files.includes(norm)) files.push(norm);
  }

  if (errors.length > 0) {
    return { ok: false, exitCode: EXIT_CODES.INVALID_CONTRACT, errors, files };
  }
  return { ok: true, files, errors: [] };
}

function fileUsesCrlf(absPath) {
  try {
    if (!existsSync(absPath)) return null;
    const buf = readFileSync(absPath);
    const text = buf.toString('utf8');
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/(?<!\r)\n/g) || []).length;
    if (crlf === 0 && lf === 0) return null;
    return crlf >= lf;
  } catch {
    return null;
  }
}

/**
 * Adapts hunk line endings per file section to match the target file's existing EOL on disk.
 */
function adaptPatchEolToWorkspace(patchText, wsReal) {
  const lf = patchText.replace(/\r\n/g, '\n');
  const lines = lf.split('\n');
  // Preserve trailing newline sentinel by dropping the final empty split element.
  const hadTrailing = lf.endsWith('\n');
  if (hadTrailing) lines.pop();

  let currentCrlf = false;
  let oldRem = 0;
  let newRem = 0;
  let sawMinusHeader = false;
  let sawPlusHeader = false;
  let canAcceptHunk = false;
  let inGitHeader = false;
  let justFinishedHunk = false;
  const out = [];

  const resetSectionState = () => {
    sawMinusHeader = false;
    sawPlusHeader = false;
    canAcceptHunk = false;
    inGitHeader = false;
    justFinishedHunk = false;
  };

  const resetNonGitHeaderState = () => {
    sawMinusHeader = false;
    sawPlusHeader = false;
    canAcceptHunk = false;
    justFinishedHunk = false;
  };

  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      const stepped = stepHunkLine(line, oldRem, newRem);
      oldRem = stepped.oldRem;
      newRem = stepped.newRem;
      if (oldRem === 0 && newRem === 0) {
        justFinishedHunk = true;
      }
      if (stepped.isBody && !stepped.isNoNewline) {
        out.push(currentCrlf ? `${line}\r\n` : `${line}\n`);
      } else {
        out.push(`${line}\n`);
      }
      continue;
    }

    if (justFinishedHunk && line.startsWith('\\')) {
      justFinishedHunk = false;
      out.push(`${line}\n`);
      continue;
    }

    if (line.startsWith('@@')) {
      inGitHeader = false;
      justFinishedHunk = false;
      const parsedHunk = canAcceptHunk ? parseHunkHeader(line) : { ok: false };
      if (parsedHunk.ok) {
        oldRem = parsedHunk.oldCount;
        newRem = parsedHunk.newCount;
        if (oldRem === 0 && newRem === 0) {
          justFinishedHunk = true;
        }
      } else {
        sawMinusHeader = false;
        sawPlusHeader = false;
        canAcceptHunk = false;
      }
      out.push(`${line}\n`);
      continue;
    }

    if (line.startsWith('diff --git ')) {
      currentCrlf = false;
      inGitHeader = true;
      resetNonGitHeaderState();
      out.push(`${line}\n`);
    } else if (
      inGitHeader && (
        GIT_MODE_HEADER_RE.test(line)
        || GIT_INDEX_HEADER_RE.test(line)
        || GIT_SIMILARITY_HEADER_RE.test(line)
        || line.startsWith('rename from ')
        || line.startsWith('rename to ')
        || line.startsWith('copy from ')
        || line.startsWith('copy to ')
      )
    ) {
      resetNonGitHeaderState();
      out.push(`${line}\n`);
    } else if (line.startsWith('--- ')) {
      currentCrlf = false;
      sawMinusHeader = true;
      sawPlusHeader = false;
      canAcceptHunk = false;
      justFinishedHunk = false;
      const res = stripDiffPrefix(line.slice(4), 'a', { allowTimestamp: true, inGitHeader });
      if (res.ok && res.path) {
        const norm = normalizeRelPath(res.path);
        const flag = norm ? fileUsesCrlf(join(wsReal, norm)) : null;
        if (flag !== null) currentCrlf = flag;
      }
      out.push(`${line}\n`);
    } else if (line.startsWith('+++ ')) {
      sawPlusHeader = true;
      canAcceptHunk = sawMinusHeader;
      justFinishedHunk = false;
      const res = stripDiffPrefix(line.slice(4), 'b', { allowTimestamp: true, inGitHeader });
      inGitHeader = false;
      if (res.ok && res.path && !currentCrlf) {
        const norm = normalizeRelPath(res.path);
        const flag = norm ? fileUsesCrlf(join(wsReal, norm)) : null;
        if (flag !== null) currentCrlf = flag;
      }
      out.push(`${line}\n`);
    } else {
      resetSectionState();
      out.push(`${line}\n`);
    }
  }

  return out.join('');
}

function runGitApply(gitCmd, args, workspace, input, gitGlobalArgs = []) {
  const res = spawnSync(gitCmd, [...gitGlobalArgs, 'apply', '-p1', ...args, '-'], {
    cwd: workspace,
    input: Buffer.from(input, 'utf8'),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || res.error?.message || '').trim(),
  };
}

function joinRenameParts(prefix, mid, suffix) {
  if (mid) return `${prefix}${mid}${suffix}`;
  if (prefix.endsWith('/') && suffix.startsWith('/')) {
    return `${prefix}${suffix.slice(1)}`;
  }
  if (!prefix && suffix.startsWith('/')) {
    return suffix.slice(1);
  }
  return `${prefix}${suffix}`;
}

/**
 * Expands a `git apply --summary` rename/copy body (`old => new` or Git's `pprint_rename`
 * brace-compressed `prefix{oldMid => newMid}suffix`) into candidate `[oldPath, newPath]` pairs.
 */
function expandSummaryRenameCandidates(body) {
  const parts = String(body ?? '').split(' => ');
  if (parts.length !== 2) return null;
  const [left, right] = parts;
  const candidates = [[left, right]];

  const openPositions = [];
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] === '{' && (i === 0 || left[i - 1] === '/')) {
      openPositions.push(i);
    }
  }
  const closePositions = [];
  for (let j = 0; j < right.length; j += 1) {
    if (right[j] === '}' && (j === right.length - 1 || right[j + 1] === '/')) {
      closePositions.push(j);
    }
  }

  for (const openIdx of openPositions) {
    const prefix = left.slice(0, openIdx);
    const oldMid = left.slice(openIdx + 1);
    for (const closeIdx of closePositions) {
      const newMid = right.slice(0, closeIdx);
      const suffix = right.slice(closeIdx + 1);
      candidates.push([
        joinRenameParts(prefix, oldMid, suffix),
        joinRenameParts(prefix, newMid, suffix),
      ]);
    }
  }
  return candidates;
}

/**
 * Layer 2 defense-in-depth: asks `git apply -p1` itself (`--numstat -z` and `--summary`)
 * to parse the exact patch bytes and verifies every target path, rename/copy source+dest,
 * and mode against Layer 1.
 */
function verifyWithGitApplyOracle(gitCmd, wsReal, patchInput, authorizedFiles) {
  const authorizedSet = new Set(Array.isArray(authorizedFiles) ? authorizedFiles : []);

  // 1. Cross-check every path Git itself will touch via `git apply -p1 --numstat -z -`.
  const numstatRes = runGitApply(gitCmd, ['--numstat', '-z'], wsReal, patchInput);
  if (!numstatRes.ok) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      parseFailed: true,
      error: `git apply --numstat oracle failed: ${numstatRes.stderr || `exit ${numstatRes.status}`}`,
      files: authorizedFiles,
    };
  }

  const rawOut = numstatRes.stdout;
  const tokens = rawOut.endsWith('\0') ? rawOut.slice(0, -1).split('\0') : (rawOut ? rawOut.split('\0') : []);
  const oraclePaths = [];

  for (let i = 0; i < tokens.length;) {
    const entry = tokens[i];
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(entry);
    if (!m) {
      return {
        ok: false,
        exitCode: EXIT_CODES.INVALID_CONTRACT,
        parseFailed: false,
        error: `Malformed git apply --numstat -z entry: ${entry}`,
        files: authorizedFiles,
      };
    }
    if (m[1] === '-' || m[2] === '-') {
      return {
        ok: false,
        exitCode: EXIT_CODES.INVALID_CONTRACT,
        parseFailed: false,
        error: 'Binary patch rejected by git apply --numstat oracle.',
        files: authorizedFiles,
      };
    }
    if (m[3] === '') {
      // `-z` rename/copy entry: `added\tdeleted\t\0oldPath\0newPath\0`
      if (i + 2 >= tokens.length || !tokens[i + 1] || !tokens[i + 2]) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: 'Malformed rename/copy entry in git apply --numstat -z output.',
          files: authorizedFiles,
        };
      }
      oraclePaths.push(tokens[i + 1], tokens[i + 2]);
      i += 3;
    } else {
      oraclePaths.push(m[3]);
      i += 1;
    }
  }

  if (oraclePaths.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      parseFailed: false,
      error: 'git apply --numstat oracle reported zero target paths.',
      files: authorizedFiles,
    };
  }

  const oraclePathSet = new Set();
  for (const gitPath of oraclePaths) {
    if (
      !gitPath
      || gitPath.includes('\\')
      || normalizeRelPath(gitPath) !== gitPath
      || !authorizedSet.has(gitPath)
    ) {
      return {
        ok: false,
        exitCode: EXIT_CODES.INVALID_CONTRACT,
        parseFailed: false,
        error: `git apply oracle detected unauthorized or mismatched path: ${gitPath}`,
        files: authorizedFiles,
      };
    }
    oraclePathSet.add(gitPath);
  }

  // 2. Cross-check all file modes & rename/copy source+dest paths via `git -c core.quotePath=false apply -p1 --summary -`.
  const summaryRes = runGitApply(gitCmd, ['--summary'], wsReal, patchInput, ['-c', 'core.quotePath=false']);
  if (!summaryRes.ok) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      parseFailed: true,
      error: `git apply --summary oracle failed: ${summaryRes.stderr || `exit ${summaryRes.status}`}`,
      files: authorizedFiles,
    };
  }

  const isAllowedMode = (mode) => mode === '100644' || mode === '100755';
  const isAuthorizedOraclePath = (p) => (
    Boolean(p)
    && !p.includes('\\')
    && normalizeRelPath(p) === p
    && authorizedSet.has(p)
    && oraclePathSet.has(p)
  );
  const summaryLines = summaryRes.stdout.split(/\r?\n/);
  for (const rawLine of summaryLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const createOrDeleteWithMode = /^(?:create|delete) mode (\S+) (.+)$/.exec(trimmed);
    if (createOrDeleteWithMode) {
      const modeToken = createOrDeleteWithMode[1];
      const modePath = createOrDeleteWithMode[2];
      if (isAllowedMode(modeToken) && isAuthorizedOraclePath(modePath)) {
        continue;
      }
      if (/^[0-7]{6}$/.test(modeToken)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected disallowed mode "${modeToken}": ${trimmed}`,
          files: authorizedFiles,
        };
      }
    }

    const bareCreateOrDelete = /^(?:create|delete) (.+)$/.exec(trimmed);
    if (bareCreateOrDelete) {
      const barePath = bareCreateOrDelete[1];
      if (!isAuthorizedOraclePath(barePath)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected unauthorized create/delete path: ${trimmed}`,
          files: authorizedFiles,
        };
      }
      continue;
    }

    const modeChange = /^mode change (\S+)\s*=>\s*(\S+)(?:\s+(.+))?$/.exec(trimmed);
    if (modeChange) {
      if (!isAllowedMode(modeChange[1]) || !isAllowedMode(modeChange[2])) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected disallowed mode change "${modeChange[1]} => ${modeChange[2]}": ${trimmed}`,
          files: authorizedFiles,
        };
      }
      if (modeChange[3] !== undefined && !isAuthorizedOraclePath(modeChange[3])) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected unauthorized mode change path: ${trimmed}`,
          files: authorizedFiles,
        };
      }
      continue;
    }

    const rewriteLine = /^rewrite (.+) \(\d+%\)$/.exec(trimmed);
    if (rewriteLine) {
      const rewritePath = rewriteLine[1];
      if (!isAuthorizedOraclePath(rewritePath)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected unauthorized rewrite path: ${trimmed}`,
          files: authorizedFiles,
        };
      }
      continue;
    }

    const renameOrCopy = /^(?:rename|copy) (.+) \(\d+%\)$/.exec(trimmed);
    if (renameOrCopy) {
      const candidates = expandSummaryRenameCandidates(renameOrCopy[1]);
      const matched = Array.isArray(candidates) && candidates.some(([oldPath, newPath]) => (
        Boolean(oldPath && newPath)
        && !oldPath.includes('\\')
        && !newPath.includes('\\')
        && normalizeRelPath(oldPath) === oldPath
        && normalizeRelPath(newPath) === newPath
        && authorizedSet.has(oldPath)
        && authorizedSet.has(newPath)
        && oraclePathSet.has(newPath)
      ));
      if (!matched) {
        return {
          ok: false,
          exitCode: EXIT_CODES.INVALID_CONTRACT,
          parseFailed: false,
          error: `git apply --summary oracle rejected unauthorized or unverified rename/copy: ${trimmed}`,
          files: authorizedFiles,
        };
      }
      continue;
    }

    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_CONTRACT,
      parseFailed: false,
      error: `git apply --summary oracle rejected unrecognized summary line: ${trimmed}`,
      files: authorizedFiles,
    };
  }

  return { ok: true, oraclePaths };
}

/**
 * Validates paths, cross-verifies with Git's own parser oracle (`--numstat -z` + `--summary`),
 * runs `git apply --check` (with CRLF/LF fallback strategies),
 * and optionally applies the unified diff to `workspace`.
 */
export function applyUnifiedDiff(opts = {}) {
  const {
    patchText,
    workspace,
    writeScopes = [],
    extraDenyReadGlobs = [],
    gitBin,
    checkOnly = false,
    platform = process.platform,
  } = opts;

  const validated = validatePatchPaths(patchText, { workspace, writeScopes, extraDenyReadGlobs, platform });
  if (!validated.ok) {
    return validated;
  }

  const gitCmd = gitBin || (resolveGitBinary().command);
  if (!gitCmd) {
    return {
      ok: false,
      exitCode: EXIT_CODES.ERROR,
      error: 'Git executable is required to run `git apply`.',
      files: validated.files,
    };
  }

  const wsReal = realpathWithParent(workspace);
  const raw = ensureTrailingNewline(String(patchText));
  const lf = ensureTrailingNewline(raw.replace(/\r\n/g, '\n'));
  const adapted = ensureTrailingNewline(adaptPatchEolToWorkspace(raw, wsReal));

  // Layer 2 oracle verification on adapted patch BEFORE any `git apply --check`.
  const oracleVerifiedInputs = new Set();
  const adaptedOracle = verifyWithGitApplyOracle(gitCmd, wsReal, adapted, validated.files);
  if (!adaptedOracle.ok) {
    return adaptedOracle;
  }
  oracleVerifiedInputs.add(adapted);

  const strategies = [
    { name: 'exact', args: ['--whitespace=nowarn'], input: raw },
    { name: 'lf', args: ['--whitespace=nowarn'], input: lf },
    { name: 'eol-adapted', args: ['--whitespace=nowarn'], input: adapted },
    { name: 'ignore-space-change', args: ['--whitespace=nowarn', '--ignore-space-change'], input: lf },
  ];

  const seenInputs = new Set();
  let chosen = null;
  let lastError = '';

  for (const strat of strategies) {
    const key = `${strat.args.join(' ')}\0${strat.input}`;
    if (seenInputs.has(key)) continue;
    seenInputs.add(key);

    if (!oracleVerifiedInputs.has(strat.input)) {
      const stratOracle = verifyWithGitApplyOracle(gitCmd, wsReal, strat.input, validated.files);
      if (!stratOracle.ok) {
        if (strat.name === 'exact' && raw !== lf && stratOracle.parseFailed === true) {
          lastError = stratOracle.error;
          continue;
        }
        return stratOracle;
      }
      oracleVerifiedInputs.add(strat.input);
    }

    const check = runGitApply(gitCmd, ['--check', ...strat.args], wsReal, strat.input);
    if (check.ok) {
      chosen = strat;
      break;
    }
    lastError = check.stderr;
  }

  if (!chosen) {
    return {
      ok: false,
      exitCode: EXIT_CODES.ERROR,
      error: `git apply --check failed: ${lastError}`,
      files: validated.files,
    };
  }

  if (checkOnly) {
    return { ok: true, exitCode: EXIT_CODES.OK, applied: false, files: validated.files, strategy: chosen.name };
  }

  const applied = runGitApply(gitCmd, chosen.args, wsReal, chosen.input);
  if (!applied.ok) {
    return {
      ok: false,
      exitCode: EXIT_CODES.ERROR,
      error: `git apply failed after passing --check: ${applied.stderr}`,
      files: validated.files,
      strategy: chosen.name,
    };
  }

  return { ok: true, exitCode: EXIT_CODES.OK, applied: true, files: validated.files, strategy: chosen.name };
}
