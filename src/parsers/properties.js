/**
 * Reader for `application*.properties`, following the rules of
 * java.util.Properties closely enough for configuration auditing:
 * `=` or `:` separators, whitespace separators, `#`/`!` comments,
 * backslash continuations and `\uXXXX` escapes.
 */

const ESCAPES = {
  t: '\t', n: '\n', r: '\r', f: '\f', '\\': '\\', ':': ':', '=': '=', ' ': ' ', '#': '#', '!': '!',
};

function unescapeProperties(text) {
  let result = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char !== '\\') {
      result += char;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = text.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        result += String.fromCharCode(parseInt(hex, 16));
        i += 5;
        continue;
      }
      result += next;
      i += 1;
      continue;
    }
    result += ESCAPES[next] ?? next;
    i += 1;
  }
  return result;
}

/** Number of backslashes directly before `index`. */
function trailingBackslashes(text, index) {
  let count = 0;
  for (let i = index; i >= 0 && text[i] === '\\'; i -= 1) count += 1;
  return count;
}

/**
 * Parse a .properties document into ordered entries.
 *
 * @returns {{entries: Array<{path: string, value: string|null, type: string, line: number}>, warnings: Array}}
 */
export function parseProperties(text, { file = '<properties>' } = {}) {
  const warnings = [];
  const logical = [];
  const rawLines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');

  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    if (/^\s*[#!]/.test(line) || /^\s*$/.test(line)) continue;
    let value = line;
    let startLine = index + 1;
    // A continuation is a single backslash at the end of the line.
    while (trailingBackslashes(value, value.length - 1) % 2 === 1) {
      value = value.slice(0, -1);
      index += 1;
      if (index >= rawLines.length) {
        warnings.push({ file, line: startLine, message: 'file ends with a line continuation' });
        break;
      }
      value += rawLines[index].replace(/^\s+/, '');
    }
    logical.push({ text: value, line: startLine });
  }

  const entries = [];
  for (const { text: line, line: lineNumber } of logical) {
    let index = 0;
    let key = '';
    while (index < line.length) {
      const char = line[index];
      if (char === '\\') {
        key += char + (line[index + 1] ?? '');
        index += 2;
        continue;
      }
      if (char === '=' || char === ':') break;
      if (/\s/.test(char)) {
        // Whitespace may separate the key from the value.
        let lookahead = index;
        while (lookahead < line.length && /\s/.test(line[lookahead])) lookahead += 1;
        if (lookahead < line.length && line[lookahead] !== '=' && line[lookahead] !== ':') {
          index = lookahead;
          break;
        }
        index = lookahead;
        continue;
      }
      key += char;
      index += 1;
    }
    let rest = line.slice(index);
    if (rest.startsWith('=') || rest.startsWith(':')) rest = rest.slice(1);
    rest = rest.replace(/^\s+/, '');
    const parsedKey = unescapeProperties(key.trim());
    if (!parsedKey) {
      warnings.push({ file, line: lineNumber, message: 'entry without a key; line skipped' });
      continue;
    }
    entries.push({ path: parsedKey, value: unescapeProperties(rest), type: 'string', line: lineNumber, file });
  }

  return { entries: groupIndexed(entries), warnings };
}

/**
 * `management.endpoints.web.exposure.include[0]=health` becomes one list
 * entry, matching the YAML shape so rules do not need two code paths.
 */
function groupIndexed(entries) {
  const groups = new Map();
  const result = [];
  for (const entry of entries) {
    const match = entry.path.match(/^(.*)\[(\d+)\]$/);
    if (!match) {
      result.push(entry);
      continue;
    }
    const base = match[1];
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({ index: Number(match[2]), entry });
  }
  for (const [base, items] of groups) {
    items.sort((a, b) => a.index - b.index);
    result.push({
      path: base,
      value: items.map((item) => item.entry.value ?? ''),
      type: 'list',
      line: items[0].entry.line,
      file: items[0].entry.file,
    });
  }
  return result;
}
