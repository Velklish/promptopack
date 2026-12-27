import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { packRelease } from './pack-release.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'pack-audit-'));
try {
  const { filename, integrity } = packRelease(dir);
  execFileSync(process.execPath, ['scripts/audit-public.mjs', '--tarball', path.join(dir, filename)], {
    stdio: 'inherit',
  });
  console.log(filename, integrity);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
