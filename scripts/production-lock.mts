import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
type Manifest = {
  name: string;
  version: string;
  license: string;
  dependencies: Record<string, string>;
  bin: Record<string, string>;
  engines: Record<string, string>;
};
type LockEntry = Record<string, unknown> & { version: string; integrity: string };
type Lock = { name: string; version: string; lockfileVersion: number; packages: Record<string, LockEntry> };
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
export function productionLock(manifest: Manifest, lock: Lock) {
  const { name, version, dependencies, license, engines, bin } = manifest;
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, name);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.deepEqual(lock.packages[''].dependencies, dependencies);
  const stable = /^\d+\.\d+\.\d+$/.test(version);
  const packages: Record<string, Manifest | LockEntry> = {
    '': { name, version, license, dependencies, bin, engines },
  };
  for (const [id, pin] of Object.entries(dependencies).sort()) {
    assert.match(pin, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
    if (stable) assert.doesNotMatch(pin, /-rc\./i);
    const key = `node_modules/${id}`;
    const row = lock.packages[key];
    assert.equal(row.version, pin);
    assert.equal(row.resolved, `https://registry.npmjs.org/${id}/-/${id}-${pin}.tgz`);
    assert.match(row.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert(
      !row.dev &&
        !row.devDependencies &&
        !row.dependencies &&
        !row.optionalDependencies &&
        !row.peerDependencies,
      'Expected leaf dependencies; review the production graph before adding transitive dependencies',
    );
    packages[key] = row;
  }
  return { name, version, lockfileVersion: 3, requires: true, packages };
}
if (import.meta.main) {
  const canonical =
    JSON.stringify(productionLock(read('package.json'), read('package-lock.json')), null, 2) + '\n';
  if (process.argv[2] === '--write') writeFileSync('production-lock.json', canonical);
  assert.equal(readFileSync('production-lock.json', 'utf8'), canonical, 'Run npm run lock');
  console.log('Production lock verified');
}
