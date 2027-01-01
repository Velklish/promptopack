import { declarationRows, sectionLines } from '../delivery/markdown.js';
import { canonicalRepo, isName, sourceRef } from './external-skills.js';
import type { DeclarationHeadingSpec, ModuleHostPolicy } from './manifest.js';

export interface ModuleDeclaration {
  readonly name: string;
  readonly version: string;
  readonly source: string;
}

const standard: DeclarationHeadingSpec = {
  heading: 'Required modules',
  columns: ['Module', 'Version', 'Source'],
};

export function readModuleDeclaration(text: string, policy: ModuleHostPolicy = {}): ModuleDeclaration[] | null {
  const modules = new Map<string, ModuleDeclaration>();
  let found = false;
  const malformed = (line: string): never => {
    throw Error(`Invalid module declaration: ${line}`);
  };
  for (const { heading, columns } of policy.declarationHeadings ?? [standard]) {
    const body = sectionLines(text, heading, malformed);
    if (!body) continue;
    const lines = body.filter((line) => line.trim());
    const header = lines.findIndex((line) => line.trim().startsWith('|'));
    if (header < 0) {
      declarationRows(body, columns, malformed);
      continue;
    }
    if (found) throw Error('Multiple module declarations');
    found = true;
    const cells = lines[header]
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((cell) => cell.trim());
    if (
      cells.join('|').toLowerCase() !== columns.join('|').toLowerCase() ||
      !/^\s*\|(?:\s*:?-+:?\s*\|){2}\s*:?-+:?\s*\|?\s*$/.test(lines[header + 1] ?? '')
    )
      malformed(lines[header]);
    for (const { name, version, source } of declarationRows(body, columns, malformed)) {
      if (!isName(name)) malformed(name);
      const repo = canonicalRepo(source, policy);
      const ref = sourceRef(version.replace(/^=/, ''));
      const previous = modules.get(name);
      if (previous && (previous.version !== ref || previous.source !== repo))
        throw Error(`Conflicting declaration: ${name}`);
      modules.set(name, { name, version: ref, source: repo });
    }
  }
  return found ? [...modules.values()] : null;
}

export function renderModuleDeclaration(modules: readonly ModuleDeclaration[], policy: ModuleHostPolicy = {}) {
  const { heading, columns } = policy.declarationHeadings?.[0] ?? standard;
  const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  const text = [
    `## ${heading}`,
    '',
    row(columns),
    row(columns.map(() => '---')),
    ...modules.map(({ name, version, source }) => {
      if (!isName(name)) throw Error(`Invalid module name: ${name}`);
      return row([name, sourceRef(version), canonicalRepo(source, policy)]);
    }),
    '',
  ].join('\n');
  return text;
}
