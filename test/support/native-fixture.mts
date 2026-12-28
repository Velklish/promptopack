import type { TestContext } from 'node:test';
import type { WorkspaceHook, WorkspaceHookInput } from 'promptopack';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { applyWorkspaceHooks } from 'promptopack';
import { scratch } from './fixtures.mts';

export function assertNative(
  t: TestContext,
  target: WorkspaceHookInput['target'],
  file: string,
  hooks: WorkspaceHook[],
  expected: unknown,
) {
  const root = scratch(t);
  applyWorkspaceHooks({ root, target, enabled: true, hooks });
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, file), 'utf8')), expected);
}
