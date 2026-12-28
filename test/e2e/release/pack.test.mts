import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { packRelease } from '../../../scripts/pack-release.mts';
import { scratch } from '../../support/fixtures.mts';

test('release archives contain only runtime metadata and preserve the production lock', (t) => {
  const source = readFileSync('package.json', 'utf8');
  const dir = scratch(t);
  const { filename } = packRelease(dir);
  const file = path.join(dir, filename);
  const extract = (name: string) => execFileSync('tar', ['-xOf', file, 'package/' + name]);
  const manifest = JSON.parse(extract('package.json').toString('utf8'));
  assert.equal(Object.hasOwn(manifest, 'devDependencies'), false);
  assert.equal(Object.hasOwn(manifest, 'scripts'), false);
  assert.deepEqual(manifest.dependencies, JSON.parse(source).dependencies);
  assert.doesNotMatch(
    gunzipSync(readFileSync(file)).toString('utf8'),
    /backslop|devDependencies|"scripts"\s*:|package\/scripts\//i,
  );
  assert.deepEqual(extract('production-lock.json'), readFileSync('production-lock.json'));
  assert.equal(readFileSync('package.json', 'utf8'), source);
  const second = scratch(t);
  packRelease(second);
  assert.deepEqual(readFileSync(file), readFileSync(path.join(second, filename)));
});
