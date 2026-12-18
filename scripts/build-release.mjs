/**
 * 天工（TianGong）Release 产物打包脚本
 * 输出至 release/（或 argv[2] 指定目录）：
 *   - tiangong-v<version>.bundle.gz        （后台自动更新专用校验包）
 *   - tiangong-v<version>.bundle.gz.sha256 （标准 SHA256 摘要校验文件）
 *   - tiangong-v<version>.zip              （手动下载解压包）
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDistribution } from './verify-distribution.mjs';
import {
  buildZipFromBundle,
  collectReleaseBundle,
  encodeReleaseBundle,
  releaseBundleFilename,
  releaseZipFilename,
  sha256Hex
} from '../src/core/release-package.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] || join(rootDir, 'release'));

const bundle = collectReleaseBundle(rootDir);
const gzBytes = encodeReleaseBundle(bundle);
const gzSha256 = sha256Hex(gzBytes);
const bundleName = releaseBundleFilename(bundle.version);
const zipName = releaseZipFilename(bundle.version);
const zipBytes = buildZipFromBundle(bundle);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, bundleName), gzBytes);
writeFileSync(join(outDir, `${bundleName}.sha256`), `${gzSha256}  ${bundleName}\n`, 'utf8');
writeFileSync(join(outDir, zipName), zipBytes);

const { summary } = verifyDistribution(outDir);
console.log(JSON.stringify({
  forkOrigin: summary.forkOrigin,
  jsonBytes: summary.jsonBytes,
  version: bundle.version,
  files: bundle.files.length,
  bundle: bundleName,
  bundleBytes: gzBytes.length,
  sha256: gzSha256,
  zip: zipName,
  zipBytes: zipBytes.length
}, null, 2));
