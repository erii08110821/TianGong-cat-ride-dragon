import { isDeepStrictEqual } from 'node:util';

// The fork changes its own version only. Preserve every dependency, optional
// platform package, integrity hash and install flag from the audited base.
export function verifyReleaseLock(pkg, current, baseline) {
  const root = current?.packages?.[''];
  if (!root || !pkg.version || current.version !== pkg.version || root.version !== pkg.version ||
      current.name !== pkg.name || root.name !== pkg.name) throw new Error('Lockfile version or identity drift');
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!isDeepStrictEqual(root[key], pkg[key])) throw new Error('Lockfile manifest mismatch');
  }
  const expected = structuredClone(baseline);
  expected.version = expected.packages[''].version = pkg.version;
  if (!isDeepStrictEqual(current, expected)) throw new Error('Lockfile dependency graph changed');
  return true;
}
