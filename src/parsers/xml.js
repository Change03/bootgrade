/**
 * A very small XML reader. It is not a validating parser — it produces the
 * element tree that Maven POMs and similar build files need, and refuses to
 * guess when the document is malformed.
 */

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

function parseAttributes(text) {
  const attrs = {};
  const pattern = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    attrs[match[1]] = decodeEntities(match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/**
 * @returns {{root: object|null, error: string|null}}
 */
export function parseXml(text) {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let index = 0;
  let error = null;

  while (index < source.length) {
    const lt = source.indexOf('<', index);
    if (lt === -1) {
      stack[stack.length - 1].text += decodeEntities(source.slice(index));
      break;
    }
    if (lt > index) stack[stack.length - 1].text += decodeEntities(source.slice(index, lt));

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) {
        error = 'unterminated comment';
        break;
      }
      index = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end === -1) {
        error = 'unterminated CDATA section';
        break;
      }
      stack[stack.length - 1].text += source.slice(lt + 9, end);
      index = end + 3;
      continue;
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith('<!', lt)) {
      const end = source.indexOf('>', lt + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('</', lt)) {
      const end = source.indexOf('>', lt + 2);
      if (end === -1) {
        error = 'unterminated closing tag';
        break;
      }
      const name = source.slice(lt + 2, end).trim();
      const current = stack.pop();
      if (!current || current.name !== name) {
        error = `unexpected closing tag </${name}>`;
        break;
      }
      index = end + 1;
      continue;
    }

    const end = source.indexOf('>', lt + 1);
    if (end === -1) {
      error = 'unterminated tag';
      break;
    }
    let body = source.slice(lt + 1, end);
    const selfClosing = body.endsWith('/');
    if (selfClosing) body = body.slice(0, -1);
    const spaceIndex = body.search(/[\s]/);
    const name = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).trim();
    const attrs = spaceIndex === -1 ? {} : parseAttributes(body.slice(spaceIndex));
    if (!name) {
      index = end + 1;
      continue;
    }
    const node = { name, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    index = end + 1;
  }

  if (!error && stack.length > 1) error = `unclosed element <${stack[stack.length - 1].name}>`;
  return { root: root.children[0] ?? null, error };
}

export function child(node, name) {
  if (!node) return null;
  return node.children.find((candidate) => candidate.name === name) ?? null;
}

export function children(node, name) {
  if (!node) return [];
  return node.children.filter((candidate) => candidate.name === name);
}

export function childText(node, name) {
  const found = child(node, name);
  if (!found) return null;
  const text = found.text.trim();
  return text === '' ? null : text;
}

/** All descendants with the given name (depth first). */
export function descendants(node, name, out = []) {
  if (!node) return out;
  for (const candidate of node.children) {
    if (candidate.name === name) out.push(candidate);
    descendants(candidate, name, out);
  }
  return out;
}
