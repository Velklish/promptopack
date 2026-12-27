import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import pako from 'pako';

// Keep npm's tar stream intact across different system deflaters.
export function normalizeGzip(file, gzip) {
  const bytes = gzip(gunzipSync(readFileSync(file)), { level: 9 });
  bytes[9] = 255; // Unknown OS in the gzip header.
  writeFileSync(file, bytes);
  return bytes;
}

export function packRelease(destination) {
  const [{ filename }] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], {
      encoding: 'utf8',
    }),
  );
  const bytes = normalizeGzip(path.join(destination, filename), pako.gzip);
  return { filename, size: bytes.length, integrity: 'sha512-' + hash('sha512', bytes, 'base64') };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'pack-destination': { type: 'string', default: '.' },
      json: { type: 'boolean' },
    },
  });
  const pack = packRelease(values['pack-destination']);
  console.log(values.json ? JSON.stringify([pack]) : pack.filename);
}
