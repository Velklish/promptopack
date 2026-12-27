import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { format } from './format.js';
import { inspectHookOwnership } from './hook-delivery.js';
import { snapshot } from './hook-journal.js';
import { assertHookOperationIdle, withHookStateLock } from './hook-operation.js';
import type { WorkspaceHookStateLocation, WorkspaceHookStateScope } from './options.js';
import { hookStatePaths, hookStateScope, physicalDirectory } from './state-location.js';
import { accountScope, canonicalAccountHome, commandTargets } from './workspace.js';

function verifyHookState(base: string, local: string) {
  assertHookOperationIdle(hookStateScope(local));
  for (const entry of readdirSync(local)) {
    const directory = path.join(local, entry);
    if (!physicalDirectory(base, directory)) throw new Error('Hook state changed during migration');
    if (entry === 'transaction') {
      for (const name of readdirSync(directory)) {
        const file = lstatSync(path.join(directory, name));
        if (name !== 'writer.lock' || !file.isFile() || file.nlink !== 1 || file.size !== 0)
          throw new Error('Unexpected file in the hook transaction directory');
      }
      continue;
    }
    const target = commandTargets.find((candidate) => candidate === entry);
    if (!target) throw new Error('Unexpected workspace hook state directory');
    const native = format(target);
    const state = path.join(directory, 'ownership.json');
    const preference = native.preferencePath?.(local);
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      if (file !== state && file !== preference) throw new Error('Unexpected workspace hook state file');
      snapshot(file);
    }
    const document = path.join(base, native.path);
    inspectHookOwnership({ target, document, state });
    if (preference && snapshot(preference) !== null) {
      const settings = snapshot(document);
      native.preferences!(local, {}).projectDocument(settings, settings);
    }
  }
}

export interface WorkspaceHookStateMigration extends WorkspaceHookStateScope {
  stateLocation: WorkspaceHookStateLocation;
  accountHome?: string;
}

export function migrateWorkspaceHookState(input: WorkspaceHookStateMigration): { changed: boolean } {
  if (input.stateLocation === undefined) throw new TypeError('Select the destination hook state location');
  const { base, local: destination, alternate: source } = hookStatePaths(input);
  const account = canonicalAccountHome(input.accountHome);
  const sourceScope = hookStateScope(source);
  const shared = accountScope(sourceScope, account);
  const preflight = () => {
    const hasSource = physicalDirectory(base, source);
    const hasDestination = physicalDirectory(base, destination);
    if (hasSource && hasDestination) throw new Error('Hook state exists at both locations');
    assertHookOperationIdle(shared);
    if (hasSource) verifyHookState(base, source);
    else if (hasDestination) verifyHookState(base, destination);
    return { hasSource, hasDestination };
  };
  const clearEmptySourceParent = () => {
    try {
      rmdirSync(path.dirname(source));
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  };
  const before = preflight();
  if (!before.hasSource) {
    if (before.hasDestination) clearEmptySourceParent();
    return { changed: false };
  }
  const move = () => {
    if (!preflight().hasSource) throw new Error('Hook state changed during migration');
    const parent = path.dirname(destination);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    physicalDirectory(base, parent);
    if (lstatSync(destination, { throwIfNoEntry: false }))
      throw new Error('Hook state exists at both locations');
    renameSync(source, destination);
    return { changed: true };
  };
  const result = withHookStateLock(
    sourceScope.directory,
    () => (account ? withHookStateLock(shared.directory, move) : move()),
    true,
  );
  clearEmptySourceParent();
  return result;
}
