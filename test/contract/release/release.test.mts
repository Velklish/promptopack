import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { gzip } from 'pako';
import { normalizeGzip } from '../../../scripts/pack-release.mts';
import { productionLock } from '../../../scripts/production-lock.mts';
import { releaseChannel } from '../../../scripts/release-source.mts';
import { scratch } from '../../support/fixtures.mts';
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

test('release gzip preserves the tar stream and normalizes different encodings to identical bytes', (t) => {
  const file = path.join(scratch(t), 'package.tgz');
  const stream = Buffer.from('package/dist/index.js\0'.repeat(1024));
  const fast = gzipSync(stream, { level: 1 });
  fast[9] = 3;
  const dense = gzipSync(stream, { level: 9 });
  assert.notDeepEqual(fast.subarray(10), dense.subarray(10));

  const normalized = (bytes: Buffer) => {
    writeFileSync(file, bytes);
    normalizeGzip(file, gzip);
    return readFileSync(file);
  };
  const result = normalized(fast);
  assert.deepEqual(result, normalized(dense));
  assert.equal(result[9], 255);
  assert.deepEqual(gunzipSync(result), stream);
});

test('only candidates can come from release branches', () => {
  const main = ['refs/remotes/origin/main'],
    rc = ['refs/remotes/origin/rc/next'];
  assert.equal(releaseChannel('v1.0.0', '1.0.0', main), false);
  for (const refs of [main, rc]) assert.equal(releaseChannel('v1.0.0-rc.3', '1.0.0-rc.3', refs), true);
  assert.throws(() => releaseChannel('v1.0.0', '1.0.0', rc));
  assert.throws(() => releaseChannel('v1.0.0-rc.3', '1.0.0-rc.3', ['refs/remotes/fork/rc/next']));
  assert.throws(() => releaseChannel('v1.0.0', '1.0.1', main));
  assert.throws(() => releaseChannel('v1.0.0-beta', '1.0.0-beta', main));
});
test('runtime lock excludes development entries and rejects drift', () => {
  const manifest = read('package.json'),
    lock = read('package-lock.json');
  const prod = productionLock(manifest, lock);
  const devLock = structuredClone(lock);
  devLock.packages['node_modules/typescript'].version = '1.0.0-rc.7';
  assert.deepEqual(productionLock(manifest, devLock), prod);
  assert.deepEqual(Object.keys(prod.packages), ['', 'node_modules/smol-toml', 'node_modules/yaml']);
  assert.doesNotMatch(JSON.stringify(prod), /devDependencies/);
  for (const patch of [
    { integrity: 'sha512-bad' },
    { resolved: 'https://example.org' },
    { version: '1.0.0-rc.4' },
    { dev: true },
  ]) {
    const altered = structuredClone(lock);
    Object.assign(altered.packages['node_modules/yaml'], patch);
    assert.throws(() => productionLock(manifest, altered));
  }
});
