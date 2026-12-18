// Use the CLI engines with explicit lists. A clean checkout has no --git-diff
// inputs, and a single Windows command line cannot hold every tracked path.
import { execFileSync } from 'node:child_process';
import { verifyReleaseLock } from './lib/release-lock.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { auditWorkspaceHygiene } from '../src/core/repo-hygiene-audit.mjs';
import { auditFrontendFiles } from '../src/core/ui-static-audit.mjs';
import { isFrontendUiPath } from '../src/modules/quota-guard/helpers.mjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trimEnd();
}

let base = process.argv[2];
const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const local = process.argv.includes('--include-untracked');
const untracked = local ? git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean) : [];
const changed = new Set(untracked);
if (!base || /^0+$/.test(base)) {
  // New branch/tag pushes have no before SHA. Cover the whole fork delta,
  // including a local history reconstructed from the upstream ZIP.
  const upstream = '05cba78bdd0aca128de8af00f100f569b769ed3f';
  const history = git('rev-list', '--topo-order', 'HEAD').split('\n');
  base = history.includes(upstream) ? upstream : history.at(-1);
}
if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('Invalid base commit');
const paths = git('diff', '--diff-filter=ACMR', '--name-only', '-z', base, '--');
for (const path of paths.split('\0').filter(Boolean)) changed.add(path);
// Always cover shipped sources and maintenance tooling. Include tests in the
// change interval (historical test corpora contain intentionally invalid data).
const source = [...tracked, ...untracked].filter(path => !path.startsWith('test/') || changed.has(path));
const files = source.filter(path => path !== 'package-lock.json' && !/(?:^|\/)(?:\.env(?:\.|$)|auth\.json$)/i.test(path) &&
  /\.(?:[cm]?[jt]sx?|css|html|ps1|sh|cmd|md|ya?ml|json|svg)$/i.test(path));
const special = [];
const lock = 'package-lock.json';
if (source.includes(lock) || git('ls-tree', base, '--', lock)) {
  if (!source.includes(lock) || !lstatSync(lock).isFile()) throw new Error('Missing lockfile');
  const json = path => JSON.parse(readFileSync(path, 'utf8'));
  verifyReleaseLock(json('package.json'), json(lock), JSON.parse(git('show', base + ':' + lock)));
  special.push(lock);
}
// The extensionless core notice is part of the first fork delta.
const license = 'packages/cat-ride-dragon/LICENSE';
if (changed.has(license)) {
  if (!lstatSync(license).isFile()) throw new Error('Invalid core license');
  const notice = readFileSync(license, 'utf8').trim();
  if (!notice.startsWith('MIT License') || !readFileSync('README.md', 'utf8').includes(notice)) {
    throw new Error('Core license mismatch');
  }
  special.push(license);
}
const ui = files.filter(isFrontendUiPath);
const interval = [...files, ...special].filter(path => changed.has(path));
if (interval.length !== changed.size) throw new Error('Incomplete interval coverage');
if (!files.length || !ui.length || files.some(path => !lstatSync(path).isFile())) {
  throw new Error('Invalid audit inputs');
}
const hygiene = auditWorkspaceHygiene(files, { workspaceRoot: process.cwd() });
const frontend = auditFrontendFiles(ui, { cwd: process.cwd(), maxFileBytes: 1024 * 1024 });
const summary = { base, changed: changed.size, untracked: untracked.length, interval: interval.length,
  intervalUi: interval.filter(isFrontendUiPath).length, special,
  files: files.length + special.length, scanned: hygiene.scannedFiles.length + special.length,
  ui: ui.length, uiScanned: frontend.scannedFiles.length, uiFindings: frontend.findings.length,
  block: hygiene.blockCount, warn: hygiene.warnCount };
console.log(JSON.stringify(summary));
if (summary.files !== summary.scanned || summary.ui !== summary.uiScanned ||
    summary.uiFindings || summary.block || summary.warn) process.exitCode = 1;
