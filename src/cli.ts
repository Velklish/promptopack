import {
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isHookTarget } from './hooks/format.js';
import type { HookTarget } from './hooks/hook-plan.js';
import {
  applyLayout,
  applyWorkspaceHooks,
  inspectWorkspaceHookOperation,
  inspectWorkspaceHookOwnership,
  migrateWorkspaceHookState,
  parseLayout,
  planWorkspaceHooks,
  readLayoutState,
  recoverWorkspaceHooks,
  type LayoutPlan,
  type WorkspaceHookBatch,
  type WorkspaceHookInput,
  type WorkspaceHookReconciliation,
} from './index.js';

const usage = `promptopack plan --config FILE
promptopack apply --config FILE --state FILE
promptopack <hooks-plan|hooks-apply|hooks-inspect|hooks-recover|hooks-migrate> --config FILE
plan previews paths; apply requires a trusted state file outside the workspace.
Hook commands accept single-target or batch selections for claude, codex, cursor and antigravity.
Use hooks-inspect --evidence for an orphaned operation and hooks-recover --reconcile FILE with verified evidence.`;
const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function apply(plan: LayoutPlan, file: string, config: string) {
  const root = realpathSync(plan.root);
  const state = path.join(realpathSync(path.dirname(path.resolve(file))), path.basename(file));
  const relative = path.relative(root, state);
  if (
    (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) ||
    state === realpathSync(config)
  )
    throw Error('Select a separate trusted ownership file outside the workspace');
  const lock = state + '.lock';
  let fd: number | undefined = openSync(lock, 'wx', 0o600);
  let lockMoved = false;
  let ownershipPublished = false;
  try {
    const readOwnership = () => {
      const stat = lstatSync(state, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a regular ownership file');
      return { bytes: readFileSync(state), mode: stat.mode };
    };
    const original = readOwnership();
    let previous;
    if (original) {
      const saved: unknown = JSON.parse(original.bytes.toString('utf8'));
      if (!record(saved) || saved.root !== root || !record(saved.state))
        throw Error('Invalid ownership file for this workspace');
      previous = readLayoutState(saved.state);
    }
    const result = await applyLayout(plan, previous, {
      publishOwnership: (next) => {
        writeFileSync(fd!, JSON.stringify({ root, state: next }) + '\n');
        const written = fd!;
        fd = undefined;
        closeSync(written);
        const current = readOwnership();
        if (
          original === null
            ? current !== null
            : !current || original.mode !== current.mode || !original.bytes.equals(current.bytes)
        ) {
          throw Error('Ownership file changed during layout apply');
        }
        if (original) {
          renameSync(lock, state);
          lockMoved = true;
        } else {
          try {
            linkSync(lock, state);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              throw Error('Ownership file changed during layout apply', { cause: error });
            throw error;
          }
        }
        ownershipPublished = true;
      },
    });
    return { written: result.written, updated: result.updated, removed: result.removed };
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!lockMoved) {
      try {
        unlinkSync(lock);
      } catch (error) {
        if (ownershipPublished) {
          throw Error(
            'Layout and ownership were published, but the ownership lock could not be removed. Verify it links to the published state before clearing it.',
            { cause: error },
          );
        }
        throw error;
      }
    }
  }
}
type HookCommand = 'hooks-plan' | 'hooks-apply' | 'hooks-inspect' | 'hooks-recover' | 'hooks-migrate';
class HookCliError extends Error {}

function hookConfig(file: string) {
  let input: unknown;
  try {
    input = json(file);
  } catch {
    throw new HookCliError('Cannot read hook configuration as JSON');
  }
  if (!record(input) || typeof input.root !== 'string' || !path.isAbsolute(input.root))
    throw new HookCliError('Hook configuration requires an absolute workspace root');
  const selections = 'selections' in input ? input.selections : [input];
  if (!Array.isArray(selections) || !selections.length)
    throw new HookCliError('Expected at least one hook selection');
  const batchAccount = 'selections' in input ? input.accountHome : undefined;
  if (batchAccount !== undefined && (typeof batchAccount !== 'string' || !path.isAbsolute(batchAccount)))
    throw new HookCliError('Hook configuration requires an absolute account home');
  const targets: HookTarget[] = selections.map((selection) => {
    if (!record(selection)) throw new HookCliError('Expected a hook selection object');
    const { target } = selection;
    if (target === 'opencode')
      throw new HookCliError('OpenCode uses plugins and does not support command hooks');
    if (!isHookTarget(target))
      throw new HookCliError('Select Claude Code, Codex, Cursor or Antigravity for command hooks');
    return target;
  });
  if (new Set(targets).size !== targets.length) throw new HookCliError('Expected distinct hook targets');
  return {
    input: input as unknown as WorkspaceHookInput | WorkspaceHookBatch,
    targets,
    accountHome: batchAccount,
  };
}

function runHookCommand(command: HookCommand, args: string[]) {
  const options = {
    config: { type: 'string' },
    evidence: { type: 'boolean' },
    reconcile: { type: 'string' },
  } as const;
  const { values } = (() => {
    try {
      return parseArgs({ args, options });
    } catch {
      throw new HookCliError(usage);
    }
  })();
  if (
    !values.config ||
    (values.evidence && command !== 'hooks-inspect') ||
    (values.reconcile !== undefined && command !== 'hooks-recover')
  )
    throw new HookCliError(usage);
  const { input, targets, accountHome } = hookConfig(values.config);
  if (command === 'hooks-plan') return planWorkspaceHooks(input);
  if (command === 'hooks-apply') return applyWorkspaceHooks(input);

  const { root, stateLocation } = input;
  if (command === 'hooks-migrate') {
    if (stateLocation === undefined) throw new HookCliError('Select a destination stateLocation for migration');
    return migrateWorkspaceHookState({ root, stateLocation, accountHome });
  }
  const pending = inspectWorkspaceHookOperation({
    root,
    stateLocation,
    accountHome,
    evidence: values.evidence || values.reconcile !== undefined,
  });
  if (command === 'hooks-inspect') {
    if (pending.pending || pending.blockedBy) return pending;
    const ownership = targets.map((target) => {
      const receipt = inspectWorkspaceHookOwnership({ root, stateLocation, target });
      return {
        target,
        ownership: receipt && { owners: receipt.owners.length, released: receipt.released.length },
      };
    });
    return { ...pending, ownership };
  }

  if (!pending.pending) {
    if (pending.blockedBy) throw new HookCliError('An account hook operation is pending in another workspace');
    if (values.reconcile !== undefined) throw new HookCliError('No pending hook operation to reconcile');
    return { recovered: false };
  }
  if (
    Boolean(pending.accountScoped) !== Boolean(accountHome) ||
    pending.targets.length !== targets.length ||
    !pending.targets.every((target) => targets.some((selected) => selected === target))
  )
    throw new HookCliError('Recovery requires the original hook targets and account. See hooks-inspect.');
  let reconcile: WorkspaceHookReconciliation | undefined;
  if (values.reconcile !== undefined) {
    if (!pending.reconciliation?.supported)
      throw new HookCliError('Expected a verified orphaned hook operation');
    if (pending.reconciliation.participantRequired)
      throw new HookCliError(
        'Use the JavaScript API with the original participant to reconcile this operation',
      );
    try {
      reconcile = json(values.reconcile) as WorkspaceHookReconciliation;
    } catch {
      throw new HookCliError('Cannot read hook reconciliation evidence as JSON');
    }
  }
  recoverWorkspaceHooks({ root, stateLocation, targets, accountHome, reconcile });
  return { recovered: true };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === 'help') {
    console.log(usage);
    return 0;
  }
  if (
    command === 'hooks-plan' ||
    command === 'hooks-apply' ||
    command === 'hooks-inspect' ||
    command === 'hooks-recover' ||
    command === 'hooks-migrate'
  ) {
    try {
      console.log(JSON.stringify(runHookCommand(command, args)));
      return 0;
    } catch (error) {
      // Adapter and I/O errors can contain user-supplied commands, settings, or paths.
      console.error(
        error instanceof HookCliError
          ? error.message
          : `${command} failed. Check the configuration and workspace state. Use hooks-inspect to check for a pending operation.`,
      );
      return 1;
    }
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { config: { type: 'string' }, state: { type: 'string' } },
  });
  if (!values.config || !command) throw Error(usage);
  const cfg = json(values.config);
  if (command === 'plan' || command === 'apply') {
    if (positionals.length || (command === 'apply') !== Boolean(values.state)) throw Error(usage);
    const plan = parseLayout(cfg);
    console.log(
      JSON.stringify(
        command === 'plan'
          ? { files: plan.files.map((f) => f.path), requiredVars: plan.requiredVars }
          : await apply(plan, values.state!, values.config),
      ),
    );
    return 0;
  }
  throw Error(usage);
}
try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
