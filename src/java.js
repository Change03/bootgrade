/**
 * Java source helpers for the code-level rules.
 *
 * Rules need to look at code without tripping over comments, and they need
 * string literals separately (that is where hardcoded credentials live). One
 * pass produces both views while keeping every character offset intact, so a
 * match can still be reported on its real line.
 */

const CODE_STATES = { NORMAL: 'normal', LINE_COMMENT: 'line', BLOCK_COMMENT: 'block', STRING: 'string', TEXT_BLOCK: 'text', CHAR: 'char' };

/**
 * @returns {{
 *   code: string,
 *   strings: Array<{value: string, line: number, offset: number}>,
 *   comments: Array<{value: string, line: number}>,
 *   newlineOffsets: number[]
 * }}
 */
export function stripCommentsAndStrings(source) {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const out = text.split('');
  const plain = text.split('');
  const strings = [];
  const comments = [];
  const newlineOffsets = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') newlineOffsets.push(i + 1);

  let state = CODE_STATES.NORMAL;
  let start = 0;

  const lineOf = (offset) => {
    let low = 0;
    let high = newlineOffsets.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (newlineOffsets[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    switch (state) {
      case CODE_STATES.NORMAL:
        if (char === '/' && next === '/') {
          state = CODE_STATES.LINE_COMMENT;
          start = i;
          out[i] = ' ';
          out[i + 1] = ' ';
          plain[i] = ' ';
          plain[i + 1] = ' ';
          i += 1;
        } else if (char === '/' && next === '*') {
          state = CODE_STATES.BLOCK_COMMENT;
          start = i;
          out[i] = ' ';
          out[i + 1] = ' ';
          plain[i] = ' ';
          plain[i + 1] = ' ';
          i += 1;
        } else if (text.startsWith('"""', i)) {
          state = CODE_STATES.TEXT_BLOCK;
          start = i;
          out[i] = ' ';
          out[i + 1] = ' ';
          out[i + 2] = ' ';
          i += 2;
        } else if (char === '"') {
          state = CODE_STATES.STRING;
          start = i;
          out[i] = ' ';
        } else if (char === "'") {
          state = CODE_STATES.CHAR;
          out[i] = ' ';
        }
        break;
      case CODE_STATES.LINE_COMMENT:
        if (char === '\n') {
          comments.push({ value: text.slice(start, i), line: lineOf(start) });
          state = CODE_STATES.NORMAL;
        } else {
          out[i] = ' ';
          plain[i] = ' ';
        }
        break;
      case CODE_STATES.BLOCK_COMMENT:
        if (char === '*' && next === '/') {
          comments.push({ value: text.slice(start, i + 2), line: lineOf(start) });
          out[i] = ' ';
          out[i + 1] = ' ';
          plain[i] = ' ';
          plain[i + 1] = ' ';
          i += 1;
          state = CODE_STATES.NORMAL;
        } else if (char !== '\n') {
          out[i] = ' ';
          plain[i] = ' ';
        }
        break;
      case CODE_STATES.STRING:
        if (char === '\\') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 1;
        } else if (char === '"') {
          strings.push({ value: text.slice(start + 1, i), line: lineOf(start), offset: start });
          out[i] = ' ';
          state = CODE_STATES.NORMAL;
        } else if (char !== '\n') {
          out[i] = ' ';
        } else {
          out[i] = ' ';
          state = CODE_STATES.NORMAL;
        }
        break;
      case CODE_STATES.TEXT_BLOCK:
        if (text.startsWith('"""', i)) {
          strings.push({ value: text.slice(start + 3, i), line: lineOf(start), offset: start });
          out[i] = ' ';
          out[i + 1] = ' ';
          out[i + 2] = ' ';
          i += 2;
          state = CODE_STATES.NORMAL;
        } else if (char !== '\n') {
          out[i] = ' ';
        }
        break;
      case CODE_STATES.CHAR:
        if (char === '\\') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 1;
        } else if (char === "'") {
          out[i] = ' ';
          state = CODE_STATES.NORMAL;
        } else {
          out[i] = ' ';
        }
        break;
      default:
        break;
    }
  }
  if (state === CODE_STATES.LINE_COMMENT) comments.push({ value: text.slice(start), line: lineOf(start) });

  return { code: out.join(''), plain: plain.join(''), strings, comments, newlineOffsets, lineOf };
}

export function lineForOffset(newlineOffsets, offset) {
  let low = 0;
  let high = newlineOffsets.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (newlineOffsets[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** Every match of `pattern` in `code`, with its 1-based line. */
export function matchAll(code, newlineOffsets, pattern) {
  const regex = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  const matches = [];
  let match;
  while ((match = regex.exec(code)) !== null) {
    matches.push({ match, index: match.index, line: lineForOffset(newlineOffsets, match.index) });
    if (match.index === regex.lastIndex) regex.lastIndex += 1;
  }
  return matches;
}

/** Import statements, used to tell whether a class is even on the classpath. */
export function importsOf(code) {
  return [...code.matchAll(/^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/gm)].map((match) => match[1]);
}

/** Text of the method or block that starts at `offset`, to a rough brace depth. */
export function blockAt(code, offset, maxLength = 1200) {
  const slice = code.slice(offset, offset + maxLength);
  const open = slice.indexOf('{');
  if (open === -1) return slice;
  let depth = 0;
  for (let i = open; i < slice.length; i += 1) {
    if (slice[i] === '{') depth += 1;
    else if (slice[i] === '}') {
      depth -= 1;
      if (depth === 0) return slice.slice(0, i + 1);
    }
  }
  return slice;
}
