import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import pako from 'pako';

// Keep npm's tar stream intact across different system deflaters.
export function normalizeGzip(file: string, gzip: typeof pako.gzip) {
  const bytes = gzip(gunzipSync(readFileSync(file)), { level: 9 });
  bytes[9] = 255; // Unknown OS in the gzip header.
  writeFileSync(file, bytes);
  return bytes;
}

export function packRelease(destination: string) {
  const stage = mkdtempSync(path.join(tmpdir(), 'promptopack-release-'));
  try {
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
    delete manifest.devDependencies;
    delete manifest.scripts;
    writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    for (const file of [...manifest.files, 'README.md', 'LICENSE']) {
      cpSync(file, path.join(stage, file), { recursive: true });
    }
    const [{ filename }] = JSON.parse(
      execFileSync(
        'npm',
        ['pack', '--ignore-scripts', '--json', '--pack-destination', path.resolve(destination)],
        { cwd: stage, encoding: 'utf8' },
      ),
    );
    const bytes = normalizeGzip(path.join(destination, filename), pako.gzip);
    return { filename, size: bytes.length, integrity: 'sha512-' + hash('sha512', bytes, 'base64') };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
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
