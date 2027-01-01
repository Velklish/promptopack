import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isGitCheckout } from '../delivery/checkout.js';
import { entry, statOf } from '../delivery/layout-journal.js';
import { loadManifest } from '../delivery/manifest.js';
import { sectionLines } from '../delivery/markdown.js';
import { prepareWorkspaceLayout } from '../delivery/workspace.js';
import type { LayoutTarget } from '../layout/adapter.js';
import { isInside, toPosix } from '../layout/fs.js';
import { collectServers, object } from '../layout/mcp.js';
import { collectSubagents } from '../layout/subagents.js';
import {
  checkTextTree,
  resolveModuleBundle,
  type ResolveModuleBundleOptions,
  type ResolvedModuleBundle,
} from './bundle.js';
import { readModuleDeclaration } from './declaration-table.js';
import { canonicalRepo, isName } from './external-skills.js';
import { readModule, type ModuleHostPolicy, type ModuleManifest } from './manifest.js';
import { readModuleSelection } from './selection.js';
import { git, readText } from './store.js';

export interface InstallProjectOptions extends ResolveModuleBundleOptions {
  readonly checkoutDir: string;
  readonly workspaceRoot?: string;
  readonly harnesses: readonly LayoutTarget[];
  readonly bindingMode?: 'symlink' | 'copy';
  readonly excludeMode?: 'git-info-exclude' | 'none';
  readonly matchBySignals?: boolean;
  readonly dryRun?: boolean;
}
export interface InstallProjectResult extends ResolvedModuleBundle {
  readonly writes: readonly string[];
  readonly removes: readonly string[];
  readonly diagnostics: Awaited<ReturnType<typeof prepareWorkspaceLayout>>['diagnostics'];
}

function detectedTags(root: string) {
  const tags = new Set<string>();
  const has = (name: string) => statOf(path.join(root, name));
  if (has('package.json')) tags.add('node');
  if (has('pyproject.toml') || has('requirements.txt')) tags.add('python');
  if (has('Chart.yaml')) tags.add('helm');
  if (
    ['.', 'src'].some(
      (dir) =>
        has(dir)?.isDirectory() &&
        readdirSync(path.join(root, dir)).some((file) => /\.(?:csproj|sln)$/.test(file)),
    )
  )
    tags.add('dotnet');
  return tags;
}

function signalPath(root: string, workspace: string, policy?: ModuleHostPolicy) {
  if (root === workspace || isInside(workspace, root)) {
    const relative = toPosix(path.relative(workspace, root));
    return relative.startsWith('repos/') ? relative.slice('repos/'.length) : null;
  }
  if (!isGitCheckout(root)) return null;
  try {
    const origin = git(root, ['config', '--local', '--get', 'remote.origin.url']).trim();
    return new URL(canonicalRepo(origin, policy)).pathname.replace(/^\/+|\.git$/g, '');
  } catch {
    return null;
  }
}

function signalMatch(root: string, text: string, workspace: string, options: InstallProjectOptions) {
  const repoPath = signalPath(root, workspace, options.policy);
  if (!repoPath) return { requests: [], assertCurrent() {} };
  const { modules, revision } = readModuleSelection(workspace, options.policy);
  const declared = new Set(
    (options.policy?.tagHeadings ?? ['Tags'])
      .flatMap((title) => sectionLines(text, title) ?? [])
      .flatMap((line) => line.split(/[,\s`]+/))
      .filter((tag) => isName(tag) && tag === tag.toLowerCase()),
  );
  const detected = declared.size ? new Set<string>() : detectedTags(root);
  const rank = ({ tags = [], markers = [], gitlabGroups = [] }: NonNullable<ModuleManifest['appliesTo']>) => {
    const inGroup = gitlabGroups.some((group) => {
      const prefix = group.replace(/\/+$/, '');
      return repoPath === prefix || repoPath.startsWith(prefix + '/');
    });
    const scoped = !gitlabGroups.length || inGroup;
    if (scoped && tags.some((tag) => declared.has(tag))) return 1;
    if (markers.some((marker) => statOf(entry(root, marker)))) return 2;
    if (scoped && tags.some((tag) => detected.has(tag))) return 3;
    if (!tags.length && inGroup) return 4;
    return Infinity;
  };
  let best,
    priority = Infinity;
  for (const item of modules) {
    if (!item.enabled) continue;
    const dir = entry(workspace, `.agents/modules/${item.name}`);
    const meta = readModule(dir, options.policy, item.source === 'modules.local.json');
    if (meta.name !== item.name) throw Error(`Workspace module mismatch: ${item.name}`);
    if (!meta.appliesTo) continue;
    const match = rank(meta.appliesTo);
    if (match < priority) {
      best = item;
      priority = match;
    }
  }
  return {
    requests: best ? [{ name: best.name, repo: best.repo, ref: best.tag, releaseSha: best.releaseSha }] : [],
    assertCurrent() {
      if (
        signalPath(root, workspace, options.policy) !== repoPath ||
        readModuleSelection(workspace, options.policy).revision !== revision
      )
        throw Error('Stale workspace selection');
    },
  };
}

function projectContent(bundle: ResolvedModuleBundle) {
  const agents = [];
  const configs = [];
  for (const { name, dir, manifest } of bundle.modules) {
    if (manifest.workspaceOnly || manifest.machineHooks || manifest.role === 'base')
      throw Error(`Module requires a workspace: ${name}`);
    const dirAbs = path.join(dir, 'subagents');
    if (statOf(dirAbs)) {
      checkTextTree(dirAbs);
      agents.push({ source: name, dirAbs });
    }
    const file = entry(dir, 'mcp/servers.json');
    if (statOf(file)) {
      readText(dir, 'mcp/servers.json');
      configs.push({ file, label: name, provenance: name });
    }
  }
  const { servers, serverOwner } = collectServers(configs);
  return {
    skills: bundle.skills.map(({ name, dirAbs, source }) => ({ name, dirAbs, source })),
    sharedDirs: bundle.sharedDirs,
    rules: bundle.rules,
    selection: {
      requiredSkills: new Set<string>(),
      owners: new Map(bundle.modules.map((m) => [m.name, m.manifest])),
    },
    subagents: collectSubagents(agents).map(({ name, description, prompt, model, tools, source, file }) => {
      if (
        typeof name !== 'string' ||
        typeof description !== 'string' ||
        typeof prompt !== 'string' ||
        (model !== undefined && typeof model !== 'string') ||
        (tools !== undefined && !Array.isArray(tools))
      )
        throw Error(`Invalid subagent: ${file}`);
      return { name, description, prompt, model, tools, source, file };
    }),
    servers: Object.entries(servers).map(([name, definition]) => {
      if (!object(definition)) throw Error(`Invalid server: ${name}`);
      return { name, definition, source: serverOwner[name] ?? undefined };
    }),
  };
}

export async function installProject(options: InstallProjectOptions): Promise<InstallProjectResult> {
  const { checkoutDir, workspaceRoot, harnesses, policy, bindingMode = 'symlink', excludeMode } = options;
  if (bindingMode !== 'symlink' && bindingMode !== 'copy') throw Error('Unknown binding mode');
  const root = realpathSync(checkoutDir);
  if (statOf(entry(root, '.agents/workspace.json')) || statOf(path.join(root, 'modules.lock')))
    throw Error('Cannot install over a workspace');
  const declaration = () => (statOf(path.join(root, 'AGENTS.md')) ? readText(root, 'AGENTS.md') : null);
  const text = declaration();
  const declared = readModuleDeclaration(text ?? '', policy);
  const match =
    !declared && workspaceRoot && options.matchBySignals
      ? signalMatch(root, text ?? '', realpathSync(workspaceRoot), options)
      : undefined;
  const requests =
    declared?.map(({ name, version, source }) => ({ name, repo: source, ref: version })) ??
    match?.requests ??
    [];
  const bundle = await resolveModuleBundle(requests, {
    ...options,
    allowFloatingRefs: options.allowFloatingRefs ?? Boolean(match),
  });
  if (!requests.length && !loadManifest(root).moduleBindings)
    return { ...bundle, writes: [], removes: [], diagnostics: [] };
  const bindings = bindingMode === 'copy' ? {} : Object.fromEntries(bundle.modules.map((m) => [m.name, m.dir]));
  const plan = await prepareWorkspaceLayout(
    {
      root,
      targets: harnesses,
      ...projectContent(bundle),
      gitExclude: excludeMode === undefined ? isGitCheckout(root) : excludeMode === 'git-info-exclude',
    },
    bindings,
    () => {
      if (declaration() !== text) throw Error('Stale project declaration');
      match?.assertCurrent();
    },
  );
  if (!options.dryRun) await plan.apply();
  return { ...bundle, writes: plan.writes, removes: plan.removes, diagnostics: plan.diagnostics };
}
