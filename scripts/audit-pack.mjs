import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const dir = mkdtempSync(path.join(tmpdir(), 'pack-audit-'));
try {
  const [{ filename }] = JSON.parse(
    execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--json', '--pack-destination', dir], {
      encoding: 'utf8',
    }),
  );
  execFileSync(process.execPath, ['scripts/audit-public.mjs', '--tarball', path.join(dir, filename)], {
    stdio: 'inherit',
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
