/**
 * 从 CHANGELOG.md 提取指定版本（如 0.2.0 或 v0.2.0）的完整中文更新正文，
 * 供 GitHub Actions 发布 Release 时直接写入发布说明正文，避免仅附跳转链接。
 * 若 CHANGELOG.md 中未找到对应版本段，则自动从近期 Git 提交记录汇总正文兜底。
 */

import { FORK_REPOSITORY } from '../src/core/fork-meta.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function extractChangelogSection(markdown, version) {
  const cleanVer = String(version || '').trim().replace(/^v/i, '');
  if (!cleanVer || typeof markdown !== 'string') return '';

  const escaped = cleanVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 严格以行尾、空白或中英文左括号作为版本结束边界，防止 0.3.0 误匹配 0.3.0-rc.1
  const headingRe = new RegExp(`^##\\s+v?${escaped}(?:$|[\\s（(]).*$`, 'm');
  const match = markdown.match(headingRe);
  if (!match || match.index === undefined) return '';

  const start = match.index + match[0].length;
  const rest = markdown.slice(start);
  const nextHeading = rest.search(/^##\s+/m);
  const section = (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest).trim();
  return section;
}

export function buildReleaseNotes(
  version,
  { rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..'), strict = false } = {}
) {
  const cleanVer = String(version || '').trim().replace(/^v/i, '');
  const changelogPath = join(rootDir, 'CHANGELOG.md');
  if (existsSync(changelogPath)) {
    const md = readFileSync(changelogPath, 'utf8');
    const extracted = extractChangelogSection(md, cleanVer);
    if (strict && extracted && cleanVer === JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version) {
      // Older upstream sections reuse the same version numbers.
      const first = md.match(/^##[ \t]+v?(\d+\.\d+\.\d+)(?=$|[ \t（(])/m)?.[1];
      if (first !== cleanVer || !extracted.includes(FORK_REPOSITORY) || !extracted.includes('猫猫骑龙')) {
        throw new Error('CHANGELOG.md does not identify the current Fork release');
      }
    }
    if (extracted) return extracted;
  }

  if (strict) {
    throw new Error(`CHANGELOG.md 中缺少 ## v${cleanVer} 对应更新日志章节，已终止发布`);
  }

  // 兜底：汇总当前版本相对上一标签（或最近 10 条）提交正文，确保发布说明始终内联详细内容
  try {
    const log = execFileSync(
      'git',
      ['-C', rootDir, 'log', '-n', '10', '--pretty=format:### %s%n%b'],
      { encoding: 'utf8' }
    ).trim();
    if (log) return `## 更新内容（v${cleanVer}）\n\n${log}`;
  } catch {
    // 忽略 git 兜底失败
  }

  return `## 更新内容（v${cleanVer}）\n\n本次发布包含构建产物与 SHA256 校验包。`;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  const rawArgs = process.argv.slice(2);
  const strict = rawArgs.includes('--strict');
  const positional = rawArgs.filter((a) => a !== '--strict');
  const ver = positional[0] || '';
  const outFile = positional[1] || '';
  const notes = buildReleaseNotes(ver, { strict });
  if (outFile) {
    writeFileSync(outFile, notes + '\n', 'utf8');
  } else {
    process.stdout.write(notes + '\n');
  }
}
