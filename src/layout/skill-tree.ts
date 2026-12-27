import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sha256, toPosix } from './fs.js';

// Skip generated caches only in the source tree.
function generatedPythonCache(dir: string) {
  return readdirSync(dir, { withFileTypes: true }).every((entry) => {
    const cached = /^(.+)\.cpython-\d+t?(?:\.opt-[12])?\.pyc$/.exec(entry.name);
    if (!entry.isFile() || !cached) return false;
    return lstatSync(path.join(dir, '..', cached[1] + '.py'), { throwIfNoEntry: false })?.isFile();
  });
}

export function skillTree(dir: string, mode: 'strict' | 'source' = 'strict') {
  const entries: [string, string, number][] = [];
  function visit(folder: string) {
    for (const name of readdirSync(folder).sort()) {
      const file = path.join(folder, name);
      const stat = lstatSync(file);
      const rel = toPosix(path.relative(dir, file));
      if (stat.isDirectory()) {
        if (mode === 'source' && name === '__pycache__' && generatedPythonCache(file)) continue;
        entries.push([rel, 'dir', 0]);
        visit(file);
      } else if (stat.isFile() && stat.nlink === 1)
        entries.push([rel, sha256(readFileSync(file)), stat.mode & 0o111]);
      else throw new Error('Unsupported skill entry.');
    }
  }
  try {
    visit(dir);
    return entries;
  } catch {
    return null;
  }
}
