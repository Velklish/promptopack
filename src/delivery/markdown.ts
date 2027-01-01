/** Read a level-two declaration without treating examples as active configuration. */
export function sectionLines(text: string, title: string, reportSyntax?: (detail: string) => void) {
  const body: string[] = [];
  let selected = false,
    comment = false,
    fence = '';
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (fence) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(raw)) fence = '';
      continue;
    }
    if (!comment) {
      fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1] ?? '';
      if (fence) continue;
    }
    let line = raw;
    while (comment || line.includes('<!--')) {
      const start = comment ? 0 : line.indexOf('<!--');
      const end = line.indexOf('-->', comment ? 0 : start + 4);
      comment = end < 0;
      if (comment) {
        line = line.slice(0, start);
        break;
      }
      line = line.slice(0, start) + line.slice(end + 3);
    }
    const header = /^ {0,3}(#{1,2})[ \t]+(.+?)(?:[ \t]+#+)?\s*$/.exec(line);
    if (header) {
      if (selected) break;
      selected = header[1] === '##' && header[2] === title;
    } else if (selected && !/^(?: {4}|\t| *>)/.test(line)) body.push(line);
  }
  if (comment || fence) reportSyntax?.('Unterminated Markdown block');
  return selected ? body : null;
}
function unlink(cell: string) {
  const m = cell.match(/^\[([^\]]*)\]\(([^)]+)\)$/);
  const v = m ? m[2].trim() || m[1].trim() : cell;
  return v.replace(/^`|`$/g, '').trim();
}

export function parseDeclaration(
  text: string,
  malformed?: (line: string) => void,
  reportSyntax?: (detail: string) => void,
) {
  const body = sectionLines(text, 'Required modules', reportSyntax);
  if (!body) return [];
  return declarationRows(body, ['Module', 'Version', 'Source'], malformed);
}

export function declarationRows(
  body: string[],
  columns: readonly string[],
  malformed?: (line: string) => void,
) {
  const modules = [];
  const dividerCell = /^:?-+:?$/;
  const rowWithoutLeadingPipe = /^(?:[\w.-]+|`[\w.-]+`|\[[^\]|]+\]\([^|]+\))\s*\|[^|]*\|/;
  let inTable = false;
  let afterHeader = false;
  for (const line of body) {
    const row = line.trim();
    if (!row.startsWith('|')) {
      if ((inTable && row) || rowWithoutLeadingPipe.test(row)) malformed?.(line);
      if (!row) inTable = false;
      afterHeader = false;
      continue;
    }
    // The trailing pipe is optional.
    const raw = line.split('|');
    if (raw[0].trim() === '') raw.shift();
    if (raw.length && raw[raw.length - 1].trim() === '') raw.pop();
    const cells = raw.map((c) => c.trim());
    const [name = '', version = '', source = ''] = cells;
    const header = cells.join('|').toLowerCase() === columns.join('|').toLowerCase();
    const divider = afterHeader && cells.length === 3 && cells.every((cell) => dividerCell.test(cell));
    afterHeader = !inTable && header;
    inTable = true;
    if (afterHeader || divider) continue;
    if (cells.length !== 3 || dividerCell.test(name) || header || !unlink(name) || !unlink(source)) {
      malformed?.(line);
      continue;
    }
    modules.push({ name: unlink(name), version: unlink(version) || 'latest', source: unlink(source) });
  }
  return modules;
}
