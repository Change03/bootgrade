/**
 * Small helpers shared by the scanner, the rules and the reporters.
 *
 * Nothing here knows about Spring Boot. Keeping it dependency-free is the
 * point: Bootgrade runs on a bare Node install with no `npm install`.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

export const SEVERITY_WEIGHT = {
  critical: 15,
  high: 8,
  medium: 3,
  low: 1,
  info: 0,
};

export const SEVERITY_RANK = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export function severityRank(severity) {
  return SEVERITY_RANK[severity] ?? 0;
}

/** True when `severity` is at or above the `threshold` severity. */
export function atOrAbove(severity, threshold) {
  if (!threshold || threshold === 'none') return false;
  return severityRank(severity) >= severityRank(threshold);
}

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
};

/**
 * Colour helpers that degrade to plain strings when colour is off, so tests
 * can assert on stable text.
 */
export function makeColors(enabled) {
  const wrap = (code) => (text) => (enabled ? `${code}${text}${ANSI.reset}` : String(text));
  return {
    enabled,
    bold: wrap(ANSI.bold),
    dim: wrap(ANSI.dim),
    red: wrap(ANSI.red),
    green: wrap(ANSI.green),
    yellow: wrap(ANSI.yellow),
    blue: wrap(ANSI.blue),
    magenta: wrap(ANSI.magenta),
    cyan: wrap(ANSI.cyan),
    gray: wrap(ANSI.gray),
  };
}

export const SEVERITY_COLOR = {
  critical: 'red',
  high: 'red',
  medium: 'yellow',
  low: 'blue',
  info: 'gray',
};

export function sha256(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

/** Stable, line-independent identity for a finding, used by baselines. */
export function fingerprintOf(ruleId, file, anchor) {
  return sha256(`${ruleId}\u0000${file}\u0000${anchor ?? ''}`).slice(0, 16);
}

export function relativePath(root, absolute) {
  const rel = path.relative(root, absolute) || path.basename(absolute);
  return rel.split(path.sep).join('/');
}

export function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Depth-first walk that yields files, skipping the directories that make a
 * project scan slow and noisy (build output, dependencies, VCS metadata).
 */
export function walkFiles(root, { ignore = [], maxFiles = 20000 } = {}) {
  const skipDirs = new Set([
    'node_modules', '.git', '.gradle', '.idea', '.vscode', 'target', 'build',
    'out', 'dist', '.mvn', '.cache', '.next', 'coverage', 'bin', 'obj',
  ]);
  const ignoreSet = new Set(ignore.map((p) => p.replace(/\/+$/, '')));
  const results = [];
  const stack = [root];

  while (stack.length && results.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.env.example') {
        if (entry.isDirectory()) continue;
      }
      const full = path.join(dir, entry.name);
      const rel = relativePath(root, full);
      if (ignoreSet.has(rel) || ignoreSet.has(entry.name)) continue;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  return results;
}

export function countLines(text) {
  if (!text) return 0;
  return text.split('\n').length;
}

/** 1-based line number of `index` inside `text`. */
export function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function truncate(value, length) {
  const text = String(value ?? '');
  return text.length <= length ? text : `${text.slice(0, Math.max(0, length - 1))}…`;
}

export function plural(count, singular, pluralForm = `${singular}s`) {
  return count === 1 ? singular : pluralForm;
}

export function unique(values) {
  return [...new Set(values)];
}

/** True for values that are obviously a placeholder rather than a secret. */
export function isPlaceholder(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  if (/^\$\{.*\}$/.test(text)) return true;
  if (/^\$[A-Z_][A-Z0-9_]*$/.test(text)) return true;
  if (/^(changeme|change-me|replace-me|replace_me|your[-_ ].*|<.*>|\*\*\*+|xxx+|todo|secret|password|example|dummy|test)$/i.test(text)) {
    return true;
  }
  return text.length < 6;
}

/** Shannon entropy in bits per character; used for the secret-literal rule. */
export function entropy(value) {
  const text = String(value ?? '');
  if (!text) return 0;
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    result -= p * Math.log2(p);
  }
  return result;
}
