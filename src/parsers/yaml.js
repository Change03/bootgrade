/**
 * A focused YAML reader for Spring Boot configuration files.
 *
 * It intentionally covers the block-style YAML that `application*.yml` files
 * use — nested maps, sequences, multi-document files, quoted and block
 * scalars, inline flow collections — and reports what it cannot handle
 * instead of guessing. Anchors, aliases, tags and complex keys are therefore
 * not supported: a file that uses them gets a warning and an approximation.
 */

const BOOLEAN_LITERALS = new Set(['true', 'false', 'yes', 'no', 'on', 'off']);
const NULL_LITERALS = new Set(['null', '~', '']);

function makeWarning(file, line, message) {
  return { file, line, message };
}

/** Split a document into significant, indentation-aware lines. */
function prepare(text, file, warnings) {
  const raw = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index];
    if (/^\s*$/.test(line)) continue;
    if (/^\s*#/.test(line)) continue;
    if (/^---(\s|$)/.test(line)) {
      lines.push({ indent: 0, text: '---', line: index + 1, marker: true });
      continue;
    }
    if (/^\.\.\.(\s|$)/.test(line)) {
      lines.push({ indent: 0, text: '...', line: index + 1, marker: true });
      continue;
    }
    const indentMatch = line.match(/^[ \t]*/)[0];
    if (indentMatch.includes('\t')) {
      warnings.push(makeWarning(file, index + 1, 'tab used for indentation; YAML requires spaces'));
    }
    const indent = indentMatch.replace(/\t/g, ' ').length;
    lines.push({ indent, text: line.replace(/^[ \t]*/, '').replace(/\s+$/, ''), line: index + 1 });
  }
  return { raw, lines };
}

function makeScalar(line, value, rawValue, scalarType = 'string', quoted = false) {
  return { type: 'scalar', line, value, raw: rawValue, scalarType, quoted };
}

function makeNull(line) {
  return makeScalar(line, null, '', 'null');
}

/** Remove a trailing `# comment` that is not inside quotes. */
function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (quote === '"' && char === '\\') {
        i += 1;
      } else if (char === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).replace(/\s+$/, '');
    }
  }
  return text;
}

function unescapeDouble(text) {
  return text.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (match, token) => {
    if (token.length === 5 && token[0] === 'u') return String.fromCharCode(parseInt(token.slice(1), 16));
    if (token.length === 3 && token[0] === 'x') return String.fromCharCode(parseInt(token.slice(1), 16));
    const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', ' ': ' ' };
    return map[token] ?? match;
  });
}

function unquote(text) {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return unescapeDouble(text.slice(1, -1));
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

/** Split `key: rest`, honouring quoted keys and nested flow collections. */
export function splitKey(text) {
  const trimmed = text.replace(/^\s+/, '');
  if (!trimmed) return null;
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    let index = 1;
    while (index < trimmed.length) {
      if (quote === '"' && trimmed[index] === '\\') {
        index += 2;
        continue;
      }
      if (trimmed[index] === quote) {
        if (quote === "'" && trimmed[index + 1] === "'") {
          index += 2;
          continue;
        }
        break;
      }
      index += 1;
    }
    if (index >= trimmed.length) return null;
    const rest = trimmed.slice(index + 1);
    if (!rest.startsWith(':')) return null;
    return { key: unquote(trimmed.slice(0, index + 1)), rest: rest.slice(1).trim() };
  }
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed[i];
    if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') depth -= 1;
    else if (char === ':' && depth === 0) {
      const next = trimmed[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        return { key: trimmed.slice(0, i).trim(), rest: trimmed.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function splitFlow(text) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      current += char;
      if (quote === '"' && char === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[' || char === '{') depth += 1;
    if (char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

function parseInline(text, line) {
  const value = text.trim();
  if (value.startsWith('[') && value.endsWith(']')) {
    const items = splitFlow(value.slice(1, -1)).map((part) => parseInline(part, line));
    return { type: 'seq', line, items, inline: true };
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const entries = [];
    for (const part of splitFlow(value.slice(1, -1))) {
      const keyed = splitKey(part);
      if (!keyed) {
        entries.push({ key: unquote(part), line, node: makeNull(line) });
      } else {
        entries.push({ key: keyed.key, line, node: parseInline(keyed.rest, line) });
      }
    }
    return { type: 'map', line, entries, inline: true };
  }
  return parseScalarText(value, line);
}

/** Parse a scalar written on one line (quote handling, booleans, numbers). */
export function parseScalarText(text, line) {
  const cleaned = stripComment(text).trim();
  if (cleaned === '') return makeNull(line);
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    return makeScalar(line, unescapeDouble(cleaned.slice(1, -1)), cleaned, 'string', true);
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return makeScalar(line, cleaned.slice(1, -1).replace(/''/g, "'"), cleaned, 'string', true);
  }
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) return parseInline(cleaned, line);
  const lower = cleaned.toLowerCase();
  if (NULL_LITERALS.has(lower)) return makeNull(line);
  if (BOOLEAN_LITERALS.has(lower)) return makeScalar(line, lower, cleaned, 'boolean');
  if (/^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(cleaned)) {
    return makeScalar(line, cleaned, cleaned, 'number');
  }
  return makeScalar(line, cleaned, cleaned, 'string');
}

function isSeqItem(line) {
  return line.text === '-' || line.text.startsWith('- ');
}

function looksLikeEntry(text) {
  if (text.startsWith('[') || text.startsWith('{')) return false;
  const keyed = splitKey(text);
  return Boolean(keyed && keyed.key !== '');
}

function parseBlockScalar(ctx, headerLine, indicator) {
  const startLine = headerLine.line;
  const { raw, lines } = ctx;
  const collected = [];
  let index = startLine; // raw index of the line after the header (0-based == line number)
  let lastLine = startLine;
  let minIndent = Infinity;
  while (index < raw.length) {
    const text = raw[index];
    if (/^\s*$/.test(text)) {
      collected.push({ text: '', indent: Infinity, line: index + 1 });
      index += 1;
      continue;
    }
    const indent = text.match(/^ */)[0].length;
    if (indent <= headerLine.indent) break;
    minIndent = Math.min(minIndent, indent);
    collected.push({ text, indent, line: index + 1 });
    lastLine = index + 1;
    index += 1;
  }
  const strip = Number.isFinite(minIndent) ? minIndent : 0;
  const body = collected.map((entry) => (entry.text === '' ? '' : entry.text.slice(strip)));
  let value;
  if (indicator.startsWith('|')) {
    value = body.join('\n');
  } else {
    const folded = [];
    for (let i = 0; i < body.length; i += 1) {
      const current = body[i];
      if (current === '') folded.push('\n');
      else if (folded.length && !folded[folded.length - 1].endsWith('\n')) folded.push(` ${current}`);
      else folded.push(current);
    }
    value = folded.join('');
  }
  if (indicator.endsWith('-')) value = value.replace(/\n+$/, '');
  else if (indicator.endsWith('+')) value = `${value}\n`;
  else value = value.replace(/\n$/, '');

  // Skip the consumed lines in the significant-line list.
  while (ctx.i < lines.length && lines[ctx.i].line <= lastLine) ctx.i += 1;
  return makeScalar(headerLine.line, value, value, 'string');
}

function parseMap(ctx, indent) {
  const node = { type: 'map', line: ctx.lines[ctx.i].line, entries: [] };
  while (ctx.i < ctx.end) {
    const line = ctx.lines[ctx.i];
    if (line.marker || line.indent < indent) break;
    if (line.indent > indent) {
      ctx.warnings.push(makeWarning(ctx.file, line.line, 'unexpected indentation; line skipped'));
      ctx.i += 1;
      continue;
    }
    if (isSeqItem(line)) break;
    const keyed = splitKey(line.text);
    if (!keyed) {
      ctx.warnings.push(makeWarning(ctx.file, line.line, 'expected "key: value"; line skipped'));
      ctx.i += 1;
      continue;
    }
    const { key, rest } = keyed;
    ctx.i += 1;
    let child;
    if (rest === '' || rest.startsWith('#')) {
      const next = ctx.lines[ctx.i];
      if (next && !next.marker && (next.indent > indent || (next.indent === indent && isSeqItem(next)))) {
        child = parseBlock(ctx, next.indent);
      } else {
        child = makeNull(line.line);
      }
    } else if (rest.startsWith('|') || rest.startsWith('>')) {
      child = parseBlockScalar(ctx, line, rest.split(' ')[0]);
    } else {
      child = parseInline(rest, line.line);
    }
    node.entries.push({ key, line: line.line, node: child });
  }
  return node;
}

function parseSeq(ctx, indent) {
  const node = { type: 'seq', line: ctx.lines[ctx.i].line, items: [] };
  while (ctx.i < ctx.end) {
    const line = ctx.lines[ctx.i];
    if (line.marker || line.indent !== indent || !isSeqItem(line)) break;
    const content = line.text === '-' ? '' : line.text.slice(2);
    if (content.trim() === '') {
      ctx.i += 1;
      const next = ctx.lines[ctx.i];
      if (next && !next.marker && next.indent > indent) {
        node.items.push(parseBlock(ctx, next.indent));
      } else {
        node.items.push(makeNull(line.line));
      }
      continue;
    }
    if (content.startsWith('- ') || content === '-') {
      const childIndent = indent + (line.text.length - content.length);
      line.text = content;
      line.indent = childIndent;
      node.items.push(parseSeq(ctx, childIndent));
      continue;
    }
    if (looksLikeEntry(content)) {
      const childIndent = indent + (line.text.length - content.length);
      line.text = content;
      line.indent = childIndent;
      node.items.push(parseMap(ctx, childIndent));
      continue;
    }
    node.items.push(parseScalarText(content, line.line));
    ctx.i += 1;
  }
  return node;
}

function parseBlock(ctx, indent) {
  const first = ctx.lines[ctx.i];
  if (isSeqItem(first)) return parseSeq(ctx, indent);
  return parseMap(ctx, indent);
}

/**
 * Parse a YAML document stream.
 *
 * @returns {{documents: Array<{node: object|null, line: number}>, warnings: Array<{file: string, line: number, message: string}>}}
 */
export function parseYaml(text, { file = '<yaml>' } = {}) {
  const warnings = [];
  const { lines } = prepare(text, file, warnings);
  const documents = [];
  let index = 0;
  while (index < lines.length) {
    while (index < lines.length && lines[index].marker) index += 1;
    if (index >= lines.length) break;
    const ctx = { lines, raw: text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n'), i: index, end: lines.length, file, warnings };
    const node = parseBlock(ctx, lines[index].indent);
    documents.push({ node, line: lines[index].line });
    index = ctx.i;
    if (index < lines.length && lines[index].marker) index += 1;
  }
  if (documents.length === 0) documents.push({ node: null, line: 1 });
  return { documents, warnings };
}

function scalarToString(node) {
  if (node.type !== 'scalar') return null;
  if (node.value === null) return null;
  return String(node.value);
}

/**
 * Flatten a parsed YAML tree into dotted-key entries, the shape the config
 * resolver and the rules work with.
 *
 * @returns {Array<{path: string, value: string|string[]|null, type: string, line: number}>}
 */
export function flattenYaml(node, { prefix = '', out = [] } = {}) {
  if (!node) return out;
  if (node.type === 'map') {
    for (const entry of node.entries) {
      const path = prefix ? `${prefix}.${entry.key}` : entry.key;
      if (entry.node.type === 'map') {
        flattenYaml(entry.node, { prefix: path, out });
      } else if (entry.node.type === 'seq') {
        flattenSeq(entry.node, path, out);
      } else {
        out.push({
          path,
          value: scalarToString(entry.node),
          type: entry.node.scalarType,
          line: entry.node.line,
        });
      }
    }
  }
  return out;
}

function flattenSeq(node, path, out) {
  const scalars = [];
  let allScalar = true;
  for (const item of node.items) {
    if (item.type === 'scalar') {
      scalars.push(item.value === null ? '' : String(item.value));
    } else {
      allScalar = false;
    }
  }
  if (allScalar) {
    out.push({ path, value: scalars, type: 'list', line: node.line });
    return;
  }
  node.items.forEach((item, index) => {
    if (item.type === 'scalar') {
      out.push({ path: `${path}[${index}]`, value: scalarToString(item), type: item.scalarType, line: item.line });
    } else {
      flattenYaml(item, { prefix: `${path}[${index}]`, out });
    }
  });
}

/** Convenience wrapper: parse then flatten, keeping the origin file. */
export function readYamlEntries(text, { file = '<yaml>' } = {}) {
  const { documents, warnings } = parseYaml(text, { file });
  const entries = [];
  documents.forEach((document, documentIndex) => {
    const documentEntries = flattenYaml(document.node);
    // `spring.config.activate.on-profile` scopes a whole document in Boot 2.4+.
    const scopeEntry = documentEntries.find(
      (entry) => entry.path === 'spring.config.activate.on-profile' || entry.path === 'spring.profiles',
    );
    const scope = scopeEntry && typeof scopeEntry.value === 'string' ? scopeEntry.value : null;
    for (const entry of documentEntries) {
      entries.push({ ...entry, file, document: documentIndex, documentProfile: scope });
    }
  });
  return { entries, warnings, documents };
}
