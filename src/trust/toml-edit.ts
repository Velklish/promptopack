type InlineEntry = {
  start: number;
  end: number;
  eq: number;
  key: string[];
  valueStart: number;
  valueEnd: number;
};

type TomlStmt =
  | { kind: 'header'; start: number; end: number; section: string[] }
  | {
      kind: 'kv';
      start: number;
      end: number;
      section: string[];
      key: string[];
      valueStart: number;
      valueEnd: number;
    };

export const isTable = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

export function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (!isTable(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
}

function skipBasic(text: string, start: number) {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

function skipLiteral(text: string, start: number) {
  const end = text.indexOf("'", start + 1);
  return end < 0 ? text.length : end + 1;
}

function findStatementEnd(text: string, start: number) {
  let i = start;
  let depth = 0;
  let state: 'none' | 'basic' | 'literal' | 'mlbasic' | 'mlliteral' | 'comment' = 'none';
  while (i < text.length) {
    const ch = text[i];
    if (state === 'comment') {
      if (ch === '\n') {
        state = 'none';
        if (depth === 0) return i;
      }
      i += 1;
      continue;
    }
    if (state === 'mlbasic') {
      if (ch === '\\') i += 2;
      else if (text.startsWith('"""', i)) {
        state = 'none';
        i += 3;
      } else i += 1;
      continue;
    }
    if (state === 'mlliteral') {
      if (text.startsWith("'''", i)) {
        state = 'none';
        i += 3;
      } else i += 1;
      continue;
    }
    if (state === 'basic') {
      if (ch === '\\') i += 2;
      else {
        if (ch === '"') state = 'none';
        i += 1;
      }
      continue;
    }
    if (state === 'literal') {
      if (ch === "'") state = 'none';
      i += 1;
      continue;
    }
    if (ch === '#') {
      state = 'comment';
      i += 1;
      continue;
    }
    if (text.startsWith('"""', i)) {
      state = 'mlbasic';
      i += 3;
      continue;
    }
    if (text.startsWith("'''", i)) {
      state = 'mlliteral';
      i += 3;
      continue;
    }
    if (ch === '"') {
      state = 'basic';
      i += 1;
      continue;
    }
    if (ch === "'") {
      state = 'literal';
      i += 1;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === '\n' && depth === 0) return i;
    i += 1;
  }
  return text.length;
}

function parseBasicString(raw: string, start: number): [string, number] {
  let out = '';
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') return [out, i + 1];
    if (ch === '\\') {
      const esc = raw[i + 1];
      const simple: Record<string, string> = {
        b: '\b',
        t: '\t',
        n: '\n',
        f: '\f',
        r: '\r',
        '"': '"',
        '\\': '\\',
      };
      if (esc !== undefined && Object.hasOwn(simple, esc)) {
        out += simple[esc];
        i += 2;
        continue;
      }
      if (esc === 'u' || esc === 'U') {
        const width = esc === 'u' ? 4 : 8;
        const hex = raw.slice(i + 2, i + 2 + width);
        if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error('Invalid TOML escape');
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 2 + width;
        continue;
      }
      throw new Error(`Invalid TOML escape: ${esc ?? ''}`);
    }
    out += ch;
    i += 1;
  }
  throw new Error('Unterminated TOML string');
}

function parseDottedKey(raw: string) {
  const out: string[] = [];
  let i = 0;
  const skipWs = () => {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
  };
  skipWs();
  while (i < raw.length) {
    let segment: string;
    if (raw[i] === '"') {
      const [value, next] = parseBasicString(raw, i);
      segment = value;
      i = next;
    } else if (raw[i] === "'") {
      const next = raw.indexOf("'", i + 1);
      if (next < 0) throw new Error('Unterminated TOML key');
      segment = raw.slice(i + 1, next);
      i = next + 1;
    } else {
      const start = i;
      while (i < raw.length && raw[i] !== '.' && raw[i] !== ' ' && raw[i] !== '\t') i += 1;
      segment = raw.slice(start, i);
    }
    if (!segment && raw[i] === undefined) break;
    out.push(segment);
    skipWs();
    if (i < raw.length && raw[i] === '.') {
      i += 1;
      skipWs();
    } else if (i < raw.length) {
      throw new Error(`Invalid TOML key: ${raw}`);
    }
  }
  return out;
}

function findKeyEq(text: string, start: number, end: number) {
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch === '"') {
      i = skipBasic(text, i);
      continue;
    }
    if (ch === "'") {
      i = skipLiteral(text, i);
      continue;
    }
    if (ch === '=') return i;
    if (ch === '#') return -1;
    i += 1;
  }
  return -1;
}

function findValueEnd(text: string, valueStart: number, stmtEnd: number) {
  let i = valueStart;
  let depth = 0;
  let stop = stmtEnd;
  let state: 'none' | 'basic' | 'literal' | 'mlbasic' | 'mlliteral' = 'none';
  while (i < stmtEnd) {
    const ch = text[i];
    if (state === 'basic') {
      if (ch === '\\') i += 2;
      else {
        if (ch === '"') state = 'none';
        i += 1;
      }
      continue;
    }
    if (state === 'literal') {
      if (ch === "'") state = 'none';
      i += 1;
      continue;
    }
    if (state === 'mlbasic') {
      if (ch === '\\') i += 2;
      else if (text.startsWith('"""', i)) {
        state = 'none';
        i += 3;
      } else i += 1;
      continue;
    }
    if (state === 'mlliteral') {
      if (text.startsWith("'''", i)) {
        state = 'none';
        i += 3;
      } else i += 1;
      continue;
    }
    if (ch === '#' && depth === 0) {
      stop = i;
      break;
    }
    if (text.startsWith('"""', i)) {
      state = 'mlbasic';
      i += 3;
      continue;
    }
    if (text.startsWith("'''", i)) {
      state = 'mlliteral';
      i += 3;
      continue;
    }
    if (ch === '"') {
      state = 'basic';
      i += 1;
      continue;
    }
    if (ch === "'") {
      state = 'literal';
      i += 1;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    i += 1;
  }
  while (stop > valueStart && /\s/.test(text[stop - 1])) stop -= 1;
  return stop;
}

function headerInner(raw: string) {
  if (raw.startsWith('[[')) return null;
  let i = 1;
  let quote: '"' | "'" | null = null;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ']') return raw.slice(1, i);
    if (ch === '#') break;
    i += 1;
  }
  return null;
}

function scanToml(text: string) {
  const statements: TomlStmt[] = [];
  let section: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (pos >= text.length) break;
    if (text[pos] === '#') {
      while (pos < text.length && text[pos] !== '\n') pos += 1;
      continue;
    }
    const start = pos;
    const end = findStatementEnd(text, start);
    const raw = text.slice(start, end);
    if (raw.startsWith('[')) {
      const inner = headerInner(raw);
      if (inner === null) section = ['<unparsed>'];
      else {
        try {
          section = parseDottedKey(inner);
        } catch {
          section = ['<unparsed>'];
        }
      }
      statements.push({ kind: 'header', start, end, section: [...section] });
    } else {
      const eq = findKeyEq(text, start, end);
      if (eq >= 0) {
        let valueStart = eq + 1;
        while (valueStart < end && /\s/.test(text[valueStart])) valueStart += 1;
        const valueEnd = findValueEnd(text, valueStart, end);
        let key: string[] = [];
        try {
          key = parseDottedKey(text.slice(start, eq).trim());
        } catch {
          key = [];
        }
        statements.push({ kind: 'kv', start, end, section: [...section], key, valueStart, valueEnd });
      }
    }
    pos = end;
    if (text[pos] === '\n') pos += 1;
  }
  return statements;
}

function splitInlineEntries(inner: string) {
  const ranges: { start: number; end: number }[] = [];
  let i = 0;
  let start = 0;
  let depth = 0;
  const push = (a: number, b: number) => {
    let s = a;
    while (s < b && /\s/.test(inner[s])) s += 1;
    let e = b;
    while (e > s && /\s/.test(inner[e - 1])) e -= 1;
    if (e > s) ranges.push({ start: s, end: e });
  };
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"') {
      i = skipBasic(inner, i);
      continue;
    }
    if (ch === "'") {
      i = skipLiteral(inner, i);
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      push(start, i);
      start = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  push(start, inner.length);
  return ranges;
}

function inlineEntries(inner: string): InlineEntry[] {
  return splitInlineEntries(inner).flatMap(({ start, end }) => {
    const eq = findKeyEq(inner, start, end);
    if (eq < 0) return [];
    let key: string[];
    try {
      key = parseDottedKey(inner.slice(start, eq).trim());
    } catch {
      return [];
    }
    let valueStart = eq + 1;
    while (valueStart < end && /\s/.test(inner[valueStart])) valueStart += 1;
    let valueEnd = end;
    while (valueEnd > valueStart && /\s/.test(inner[valueEnd - 1])) valueEnd -= 1;
    return [{ start, end, eq, key, valueStart, valueEnd }];
  });
}

function setInlineField(inner: string, field: string, literal: string) {
  for (const entry of inlineEntries(inner)) {
    if (entry.key.length === 1 && entry.key[0] === field)
      return inner.slice(0, entry.valueStart) + literal + inner.slice(entry.valueEnd);
  }
  const addition = `${field} = ${literal}`;
  const first = inner.search(/\S/);
  if (first < 0) return ` ${addition} `;
  return inner.slice(0, first) + `${addition}, ` + inner.slice(first);
}

function setInlineProjectEntry(inner: string, key: string) {
  for (const entry of inlineEntries(inner)) {
    if (entry.key.length === 2 && entry.key[0] === key && entry.key[1] === 'trust_level')
      return inner.slice(0, entry.valueStart) + '"trusted"' + inner.slice(entry.valueEnd);
    if (entry.key.length === 1 && entry.key[0] === key) {
      const value = inner.slice(entry.valueStart, entry.valueEnd);
      if (value.startsWith('{') && value.endsWith('}')) {
        const updated = '{' + setInlineField(value.slice(1, -1), 'trust_level', '"trusted"') + '}';
        return inner.slice(0, entry.valueStart) + updated + inner.slice(entry.valueEnd);
      }
      return inner.slice(0, entry.valueStart) + '{ trust_level = "trusted" }' + inner.slice(entry.valueEnd);
    }
  }
  const dotted = inlineEntries(inner).some((entry) => entry.key.length > 1 && entry.key[0] === key);
  const addition = dotted
    ? `${JSON.stringify(key)}.trust_level = "trusted"`
    : `${JSON.stringify(key)} = { trust_level = "trusted" }`;
  const first = inner.search(/\S/);
  if (first < 0) return ` ${addition} `;
  return inner.slice(0, first) + `${addition}, ` + inner.slice(first);
}

function inlineSpan(text: string, valueStart: number, valueEnd: number) {
  if (text[valueStart] !== '{' || text[valueEnd - 1] !== '}') throw new Error('Expected inline projects table');
  return { open: valueStart, close: valueEnd - 1 };
}

export function rewriteSectionTrust(text: string, key: string) {
  const statements = scanToml(text);
  for (const stmt of statements) {
    if (stmt.kind !== 'kv') continue;
    const full = [...stmt.section, ...stmt.key];
    if (full.length === 3 && full[0] === 'projects' && full[1] === key && full[2] === 'trust_level')
      return text.slice(0, stmt.valueStart) + '"trusted"' + text.slice(stmt.valueEnd);
    if (full.length === 2 && full[0] === 'projects' && full[1] === key) {
      const { open, close } = inlineSpan(text, stmt.valueStart, stmt.valueEnd);
      return (
        text.slice(0, open + 1) +
        setInlineField(text.slice(open + 1, close), 'trust_level', '"trusted"') +
        text.slice(close)
      );
    }
    if (full.length === 1 && full[0] === 'projects') {
      const { open, close } = inlineSpan(text, stmt.valueStart, stmt.valueEnd);
      return (
        text.slice(0, open + 1) + setInlineProjectEntry(text.slice(open + 1, close), key) + text.slice(close)
      );
    }
  }
  const targetHeader = statements.find(
    (stmt): stmt is Extract<TomlStmt, { kind: 'header' }> =>
      stmt.kind === 'header' &&
      stmt.section.length === 2 &&
      stmt.section[0] === 'projects' &&
      stmt.section[1] === key,
  );
  if (targetHeader) {
    const insertion = `\ntrust_level = "trusted"${targetHeader.end >= text.length ? '\n' : ''}`;
    return text.slice(0, targetHeader.end) + insertion + text.slice(targetHeader.end);
  }
  const dotted = statements.find((stmt) => {
    if (stmt.kind !== 'kv') return false;
    const full = [...stmt.section, ...stmt.key];
    return (
      full.length >= 3 &&
      full[0] === 'projects' &&
      full[1] === key &&
      (stmt.section.length === 0 || (stmt.section.length === 1 && stmt.section[0] === 'projects'))
    );
  });
  if (dotted && dotted.kind === 'kv') {
    const prefix = dotted.section.length === 0 ? 'projects.' : '';
    const line = `${prefix}${JSON.stringify(key)}.trust_level = "trusted"`;
    const insertion = `\n${line}${dotted.end >= text.length ? '\n' : ''}`;
    return text.slice(0, dotted.end) + insertion + text.slice(dotted.end);
  }
  let base = text;
  if (base && !base.endsWith('\n')) base += '\n';
  if (base && !base.endsWith('\n\n')) base += '\n';
  return `${base}[projects.${JSON.stringify(key)}]\ntrust_level = "trusted"\n`;
}
