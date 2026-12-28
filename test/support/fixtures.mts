import type { TestContext } from 'node:test';
import type { LayoutInput } from 'promptopack';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
export function scratch(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
export function put(root: string, rel: string, text: string | Uint8Array) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
export const input = <T extends string>(
  root: string,
  target: T,
  extra: Partial<LayoutInput<T>> = {},
): LayoutInput<T> => ({
  root,
  target,
  skills: [],
  subagents: [],
  rules: [],
  servers: [],
  ...extra,
});
