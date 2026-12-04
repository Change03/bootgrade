/**
 * Builds the *effective* Spring Boot configuration for one target profile.
 *
 * This is Bootgrade's core idea: a setting only matters if it survives the
 * whole Spring Boot configuration chain. We merge, in increasing precedence:
 *
 *   1. base `application.properties` / `.xml` / `.yml` / `.yaml`
 *   2. `application-{profile}.*` files and `#---` documents scoped with
 *      `spring.config.activate.on-profile`
 *   3. environment keys found in `.env` files, `docker-compose` services and
 *      Kubernetes ConfigMaps, mapped back to properties the way Spring's
 *      relaxed binding does it
 *
 * Every value keeps the file and line it came from, plus the values it
 * overrode, so a finding can say "set at application.yml:41, overridden by
 * docker-compose.yml:22" instead of guessing.
 */
import { parseProperties } from './parsers/properties.js';
import { readYamlEntries } from './parsers/yaml.js';

/** Spring accepts `ddl-auto`, `ddlAuto` and `DDL_AUTO` for the same key. */
export function normalizeKey(key) {
  return String(key)
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[-_]/g, '.')
    .replace(/\s+/g, '');
}

/** `SPRING_JPA_SHOW_SQL` -> `spring.jpa.show.sql` (then normalized). */
export function envNameToKey(name) {
  return normalizeKey(String(name).trim().replace(/_/g, '.'));
}

export function isEnvLikeName(name) {
  return /^[A-Z][A-Z0-9_]*$/.test(name);
}

function toValue(entry) {
  if (entry.type === 'list') return entry.value;
  return entry.value === undefined ? null : entry.value;
}

function asString(value) {
  if (Array.isArray(value)) return value.join(',');
  return value === null || value === undefined ? null : String(value);
}

export class ConfigModel {
  constructor({ profile, profiles, entries, files, env, warnings }) {
    this.profile = profile;
    this.profiles = profiles;
    this.entries = entries;
    this.files = files;
    this.env = env;
    this.warnings = warnings;
  }

  /** The winning entry for a property, or null. */
  get(key) {
    return this.entries.get(normalizeKey(key)) ?? null;
  }

  has(key) {
    return this.entries.has(normalizeKey(key));
  }

  /** Effective scalar value as a string, or `fallback`. */
  string(key, fallback = null) {
    const entry = this.get(key);
    if (!entry) return fallback;
    return asString(toValue(entry));
  }

  bool(key, fallback = null) {
    const value = this.string(key);
    if (value === null) return fallback;
    const lower = value.trim().toLowerCase();
    if (['true', 'yes', 'on', '1'].includes(lower)) return true;
    if (['false', 'no', 'off', '0'].includes(lower)) return false;
    return fallback;
  }

  number(key, fallback = null) {
    const value = this.string(key);
    if (value === null || value.trim() === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  list(key) {
    const entry = this.get(key);
    if (!entry) return [];
    const value = toValue(entry);
    if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
    if (value === null) return [];
    return String(value).split(',').map((item) => item.trim()).filter(Boolean);
  }

  /** All effective entries whose key starts with `prefix`. */
  withPrefix(prefix) {
    const normalized = normalizeKey(prefix);
    const result = [];
    for (const [key, entry] of this.entries) {
      if (key === normalized || key.startsWith(`${normalized}.`)) result.push(entry);
    }
    return result;
  }

  /** Where a value came from, e.g. `application-prod.yml:12`. */
  originOf(key) {
    const entry = this.get(key);
    if (!entry) return null;
    return `${entry.file}:${entry.line}`;
  }

  /** True when a higher layer replaced the value of a property. */
  isOverridden(key) {
    const entry = this.get(key);
    return Boolean(entry && entry.overridden.length > 0);
  }

  /** A copy with every key starting with `prefix` removed. */
  withoutPrefix(prefix) {
    const normalized = normalizeKey(prefix);
    const entries = new Map();
    for (const [key, entry] of this.entries) {
      if (key !== normalized && !key.startsWith(`${normalized}.`)) entries.set(key, entry);
    }
    return new ConfigModel({ ...this, entries });
  }
}

function layerRank(layer) {
  switch (layer) {
    case 'base': return 0;
    case 'doc-profile': return 1;
    case 'file-profile': return 2;
    case 'env': return 3;
    case 'compose': return 4;
    case 'k8s': return 5;
    default: return 0;
  }
}

function matchesProfile(scope, profiles) {
  if (!scope) return false;
  const wanted = String(scope)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return wanted.some((item) => item.startsWith('!') ? !profiles.includes(item.slice(1)) : profiles.includes(item));
}

/**
 * @param {object} options
 * @param {Array<{file: string, format: string, profile: string|null, text: string}>} options.files
 *   Config documents in load order (base files first).
 * @param {string} options.profile Target profile, e.g. `prod`.
 * @param {Array<{name: string, value: string, file: string, line: number, source: string}>} [options.env]
 *   Environment assignments collected from .env files, compose and ConfigMaps.
 */
export function resolveConfig({ files, profile = 'prod', env = [] }) {
  const warnings = [];
  const profiles = String(profile)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (profiles.length === 0) profiles.push('default');

  const entries = new Map();
  const fileRecords = [];

  const apply = (record) => {
    const rank = layerRank(record.layer);
    const key = record.key ?? normalizeKey(record.path);
    const previous = entries.get(key);
    const value = toValue(record);
    if (!previous) {
      entries.set(key, {
        key,
        path: record.path,
        value,
        type: record.type,
        file: record.file,
        line: record.line,
        layer: record.layer,
        overridden: [],
      });
      return;
    }
    if (rank < layerRank(previous.layer)) {
      previous.overridden.push({ value, file: record.file, line: record.line, layer: record.layer });
      return;
    }
    entries.set(key, {
      key,
      path: record.path,
      value,
      type: record.type,
      file: record.file,
      line: record.line,
      layer: record.layer,
      overridden: [
        ...previous.overridden,
        { value: previous.value, file: previous.file, line: previous.line, layer: previous.layer },
      ],
    });
  };

  for (const file of files) {
    const isProfileFile = Boolean(file.profile);
    const active = !isProfileFile || matchesProfile(file.profile, profiles);
    let parsed;
    if (file.format === 'properties') {
      parsed = parseProperties(file.text, { file: file.file });
    } else {
      parsed = readYamlEntries(file.text, { file: file.file });
    }
    warnings.push(...(parsed.warnings ?? []));
    for (const entry of parsed.entries) {
      let layer = isProfileFile ? 'file-profile' : 'base';
      if (!isProfileFile && entry.documentProfile) {
        if (!matchesProfile(entry.documentProfile, profiles)) continue;
        layer = 'doc-profile';
      }
      if (isProfileFile && !active) continue;
      apply({ ...entry, file: file.file, line: entry.line, layer });
    }
    fileRecords.push({
      file: file.file,
      format: file.format,
      profile: file.profile ?? null,
      active,
      layer: isProfileFile ? 'file-profile' : 'base',
    });
  }

  // Environment values win over every file, exactly as they do at runtime.
  const envIndex = new Map();
  for (const assignment of env) {
    if (!assignment || !assignment.name) continue;
    envIndex.set(assignment.name, assignment);
    const key = envNameToKey(assignment.name);
    apply({
      key,
      path: assignment.name,
      value: assignment.value,
      type: 'string',
      file: assignment.file,
      line: assignment.line,
      layer: assignment.source === 'k8s' ? 'k8s' : assignment.source === 'compose' ? 'compose' : 'env',
    });
  }

  // `spring.profiles.group.{name}` expands into the profiles it lists.
  const groupPrefix = 'spring.profiles.group.';
  for (const [key, entry] of [...entries]) {
    if (!key.startsWith(normalizeKey(groupPrefix))) continue;
    const groupName = key.slice(normalizeKey(groupPrefix).length);
    if (!profiles.includes(groupName)) continue;
    const members = asString(toValue(entry));
    if (!members) continue;
    for (const member of members.split(',')) {
      const name = member.trim();
      if (name && !profiles.includes(name)) profiles.push(name);
    }
  }

  // Resolve ${PLACEHOLDER:default} through the collected environment names.
  for (const entry of entries.values()) {
    const text = asString(entry.value);
    if (!text || !text.includes('${')) continue;
    entry.resolved = resolvePlaceholders(text, envIndex);
  }

  return new ConfigModel({
    profile: profiles[0],
    profiles,
    entries,
    files: fileRecords,
    env: envIndex,
    warnings,
  });
}

/**
 * Resolve `${VAR}` / `${VAR:default}` against known environment assignments.
 * Unknown names are kept verbatim and marked unresolved, never invented.
 */
export function resolvePlaceholders(text, envIndex = new Map()) {
  let unresolved = 0;
  const value = String(text).replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (match, name, fallback) => {
    const assignment = envIndex.get(name);
    if (assignment && assignment.value !== undefined) return assignment.value;
    if (fallback !== undefined && fallback !== '') return fallback;
    unresolved += 1;
    return match;
  });
  return { value, unresolved };
}
