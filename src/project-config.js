/**
 * `.bootgrade.yml` — the project's own policy file.
 *
 * Everything here is optional; the file exists so a team can commit one
 * decision ("prod means this profile, medium is not a blocker, these five
 * findings are accepted") instead of repeating flags in CI.
 */
import path from 'node:path';
import { readYamlEntries } from './parsers/yaml.js';
import { isFile, readText } from './util.js';

export const DEFAULT_CONFIG_FILES = ['.bootgrade.yml', '.bootgrade.yaml', 'bootgrade.yml'];

export function findConfigFile(root) {
  for (const name of DEFAULT_CONFIG_FILES) {
    const candidate = path.join(root, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function first(entries, key) {
  return entries.find((entry) => entry.path === key) ?? null;
}

/**
 * @returns {{profile: string|null, failOn: string|null, minScore: number|null, ignore: string[], severity: object, exclude: string[], file: string|null}}
 */
export function loadProjectConfig(root, explicitPath = null) {
  const file = explicitPath ? path.resolve(explicitPath) : findConfigFile(root);
  const empty = { profile: null, failOn: null, minScore: null, ignore: [], severity: {}, exclude: [], file: null };
  if (!file || !isFile(file)) return empty;
  const { entries } = readYamlEntries(readText(file), { file: path.basename(file) });
  const profile = first(entries, 'profile');
  const failOn = first(entries, 'fail_on') ?? first(entries, 'fail-on');
  const minScore = first(entries, 'min_score') ?? first(entries, 'min-score');
  const ignore = first(entries, 'ignore');
  const exclude = first(entries, 'exclude');
  const severity = {};
  for (const entry of entries) {
    const match = entry.path.match(/^severity\.(.+)$/);
    if (match) severity[match[1].toUpperCase()] = String(entry.value).toLowerCase();
  }
  return {
    profile: profile ? String(profile.value) : null,
    failOn: failOn ? String(failOn.value).toLowerCase() : null,
    minScore: minScore ? Number(minScore.value) : null,
    ignore: ignore ? (Array.isArray(ignore.value) ? ignore.value : String(ignore.value).split(',')).map((item) => item.trim().toUpperCase()).filter(Boolean) : [],
    severity,
    exclude: exclude ? (Array.isArray(exclude.value) ? exclude.value : String(exclude.value).split(',')).map((item) => item.trim()).filter(Boolean) : [],
    file,
  };
}
