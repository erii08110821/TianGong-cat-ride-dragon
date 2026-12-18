// Verify the exact store-only ZIP dialect emitted by buildZipFromBundle.
// No archive path is used on disk before both directories and every byte agree.
import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, gunzipSync } from 'node:zlib';
import { FORK_ORIGIN, FORK_REPOSITORY_URL } from '../src/core/fork-meta.mjs';
import {
  PACKAGE_ID, DEPLOY_FILES, REQUIRED_CORE_FILES, MAX_BUNDLE_RAW_BYTES, MAX_BUNDLE_UNZIPPED_BYTES,
  releaseBundleFilename, releaseZipFilename, sha256Hex, isSafePackagePath, decodeReleaseBundle,
} from '../src/core/release-package.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function check(ok, label) {
  if (!ok) throw new Error('Distribution check failed: ' + label);
}

export function releaseVersion() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
  check(pkg.name === PACKAGE_ID && plugin.name === PACKAGE_ID && pkg.version === plugin.version &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pkg.version), 'version');
  check(plugin.repository === FORK_REPOSITORY_URL && plugin.homepage === FORK_REPOSITORY_URL, 'repository');
  return pkg.version;
}

export function verifyZip(zip, bundle) {
  const u16 = i => zip.readUInt16LE(i);
  const u32 = i => zip.readUInt32LE(i);
  const end = zip.length - 22;
  check(end > 0 && u32(end) === 0x06054b50 && !u32(end + 4) && !u16(end + 20), 'ZIP trailer');
  check(u16(end + 8) === bundle.files.length && u16(end + 10) === bundle.files.length, 'ZIP count');
  const start = u32(end + 16);
  check(start + u32(end + 12) === end, 'central directory length');
  const prefix = PACKAGE_ID + '-v' + bundle.version + '/';
  const expected = new Map(bundle.files.map(f => [f.path, f.sha256]));
  const files = new Map();
  const seen = new Set();
  let local = 0, central = start;
  while (central < end) {
    check(u32(central) === 0x02014b50 && u32(central + 42) === local &&
      u32(local) === 0x04034b50 && local < start, 'ZIP offsets');
    // Forbid descriptors, compression, extra fields, attributes (including
    // symlinks), split archives and alternate names in the local record.
    check(u16(central + 4) === 20 && u16(central + 6) === 20 && u16(central + 8) === 0x800 &&
      !u16(central + 10) && !u32(central + 32) && !u16(central + 36) && !u32(central + 38) &&
      !u16(central + 30) && zip.subarray(local + 4, local + 30).equals(zip.subarray(central + 6, central + 32)),
    'ZIP headers');
    const n = u16(central + 28);
    const name = zip.subarray(central + 46, central + 46 + n);
    check(name.length === n && name.equals(zip.subarray(local + 30, local + 30 + n)), 'ZIP names');
    const full = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(name);
    const path = full.slice(prefix.length);
    check(full.startsWith(prefix) && isSafePackagePath(path), 'ZIP path');
    check(!seen.has(path.toLowerCase()), 'ZIP collision');
    seen.add(path.toLowerCase());
    const size = u32(central + 20);
    const dataStart = local + 30 + n;
    check(u32(central + 24) === size && dataStart + size <= start, 'ZIP size');
    const bytes = zip.subarray(dataStart, dataStart + size);
    check(crc32(bytes) === u32(central + 16) && sha256Hex(bytes) === expected.get(path), 'ZIP content');
    files.set(path, bytes);
    local = dataStart + size;
    central += 46 + n;
  }
  check(local === start && central === end && files.size === expected.size, 'ZIP coverage');
  return files;
}

function readAsset(path, max) {
  const st = lstatSync(path);
  check(st.isFile() && st.size > 0 && st.size <= max, 'asset type or size');
  return readFileSync(path);
}

export function verifyDistribution(dir) {
  const version = releaseVersion();
  const name = releaseBundleFilename(version);
  const zipName = releaseZipFilename(version);
  const gz = readAsset(join(dir, name), MAX_BUNDLE_RAW_BYTES);
  const digest = readAsset(join(dir, name + '.sha256'), 256);
  check(digest.toString() === sha256Hex(gz) + '  ' + name + '\n', 'checksum');
  const jsonBytes = gunzipSync(gz, { maxOutputLength: MAX_BUNDLE_UNZIPPED_BYTES }).length;
  const bundle = decodeReleaseBundle(gz, version);
  check(bundle.forkOrigin === FORK_ORIGIN && bundle.id === PACKAGE_ID && !bundle.obsoleteFiles, 'identity');
  const paths = bundle.files.map(f => f.path);
  assert.deepEqual(paths.sort(), [...DEPLOY_FILES].sort(), 'distribution manifest');
  check(REQUIRED_CORE_FILES.every(path => paths.includes(path)), 'core manifest');
  const zip = readAsset(join(dir, zipName), MAX_BUNDLE_UNZIPPED_BYTES);
  const files = verifyZip(zip, bundle);
  const plugin = JSON.parse(files.get('plugin.json'));
  check(plugin.repository === FORK_REPOSITORY_URL && plugin.homepage === FORK_REPOSITORY_URL, 'target repository');
  for (const [path, bytes] of files) {
    check(bytes.equals(readAsset(join(root, path), MAX_BUNDLE_UNZIPPED_BYTES)), 'stale build: ' + path);
  }
  const assets = [[name, gz], [name + '.sha256', digest], [zipName, zip]]
    .map(([name, data]) => ({ name, bytes: data.length, sha256: sha256Hex(data) }));
  return { files, summary: { version, forkOrigin: bundle.forkOrigin, fileCount: files.size, jsonBytes, assets } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(verifyDistribution(resolve(process.argv[2] || 'release')).summary));
}
