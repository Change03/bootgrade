/**
 * Builds the *effective* Spring Boot configuration for one target profile.
 *
 * This is Bootgrade's core idea: a setting only matters if it survives the
 * whole Spring Boot configuration chain. We merge, in increasing precedence
 * (the order Spring Boot documents for externalized configuration):
 *
 *   1. base `application.properties` / `.xml` / `.yml` / `.yaml`
 *   2. `#---` documents scoped with `spring.config.activate.on-profile`
 *   3. `application-{profile}.*` files
 *   4. `ENV` baked into the image (Dockerfile): OS environment variables
 *   5. `.env` files and compose `env_file`
 *   6. compose `environment`
 *   7. Kubernetes `ConfigMap` / `Secret` / container `env`
 *   8. JVM system properties: `-Dkey=value` in a Dockerfile `ENTRYPOINT`/`CMD`,
 *      a compose `command`, or `JAVA_TOOL_OPTIONS`
 *   9. command-line arguments: `--key=value` in the same places
 *
 * Every value keeps the file and line it came from, plus the values it
 * overrode, so a finding can say "set at application.yml:41, overridden by
 * docker-compose.yml:22" instead of guessing.
 *
 * Values that only exist at runtime — `${DB_PASSWORD}`, `$JAVA_OPTS`, a value
 * from a secret manager — are never guessed. A key set *only* by such a value
 * is marked `dynamic` and value checks skip it; a known value that a dynamic
 * higher layer sets is marked `shadowed`, and findings say so.
 */
import { parseProperties } from './parsers/properties.js';
import { readYamlEntries } from './parsers/yaml.js';
import { isShellExpression } from './parsers/args.js';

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

/** Layers in precedence order, lowest first. */
export const LAYERS = [
  'base',
  'doc-profile',
  'file-profile',
  'dockerfile-env',
  'env',
  'compose',
  'k8s',
  'system-property',
  'command-line',
];

const LAYER_LABEL = {
  base: 'application files',
  'doc-profile': '#--- profile documents',
  'file-profile': 'profile files',
  'dockerfile-env': 'Dockerfile ENV',
  env: '.env files',
  compose: 'compose environment',
  k8s: 'ConfigMap/Secret env',
  'system-property': 'JVM system properties (-D)',
  'command-line': 'command-line arguments (--)',
};

/** Deployment layers: values set outside the repository's config files. */
export const DEPLOY_LAYERS = new Set(['dockerfile-env', 'env', 'compose', 'k8s', 'system-property', 'command-line']);

/**
 * Keys Bootgrade tracks. A `${...}` in `MYSQL_ROOT_PASSWORD` or `PATH` is not
 * a Spring Boot property, so it is not reported as a runtime-known value.
 */
const SPRING_NAMESPACE = /^(spring|server|management|logging|springdoc|actuator)(\.|$)/;

export function isSpringPropertyKey(key) {
  return SPRING_NAMESPACE.test(normalizeKey(key));
}

const LAYER_SHORT = {
  base: 'files',
  'doc-profile': '#--- docs',
  'file-profile': 'profile files',
  'dockerfile-env': 'image ENV',
  env: '.env',
  compose: 'compose',
  k8s: 'k8s env',
  'system-property': '-D',
  'command-line': '--args',
};

function layerRank(layer) {
  const index = LAYERS.indexOf(layer);
  return index === -1 ? 0 : index;
}

export function layerLabel(layer) {
  return LAYER_LABEL[layer] ?? layer;
}

export function layerShortLabel(layer) {
  return LAYER_SHORT[layer] ?? layer;
}

/** The layer an environment-style assignment belongs to. */
export function layerForSource(source) {
  switch (source) {
    case 'dockerfile': return 'dockerfile-env';
    case 'compose': return 'compose';
    case 'k8s': return 'k8s';
    case 'system-property': return 'system-property';
    case 'command-line': return 'command-line';
    default: return 'env';
  }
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

  /** True when the only value for this key is knowable at runtime, not here. */
  isDynamic(key) {
    const entry = this.get(key);
    return Boolean(entry && entry.dynamic);
  }

  /** True when a deploy-time value sets this key but cannot be read statically. */
  isShadowed(key) {
    const entry = this.get(key);
    return Boolean(entry && entry.shadowed);
  }

  /** Keys whose effective value only exists at runtime. */
  dynamicSettings() {
    const list = [];
    for (const entry of this.entries.values()) {
      if (!entry.dynamic) continue;
      list.push({
        key: entry.key,
        path: entry.path,
        value: entry.value,
        file: entry.file,
        line: entry.line,
        layer: entry.layer,
        origin: entry.origin ?? null,
      });
    }
    return list;
  }

  /** Known values that a dynamic deploy-time value also sets. */
  shadowedSettings() {
    const list = [];
    for (const entry of this.entries.values()) {
      if (!entry.shadowed) continue;
      list.push({
        key: entry.key,
        path: entry.path,
        value: entry.value,
        file: entry.file,
        line: entry.line,
        layer: entry.layer,
        overrides: entry.dynamicOverrides ?? [],
      });
    }
    return list;
  }

  /** The layers that actually set something, lowest precedence first. */
  layers() {
    const present = new Set();
    for (const entry of this.entries.values()) present.add(entry.layer);
    for (const entry of this.entries.values()) {
      for (const item of entry.overridden) present.add(item.layer);
    }
    return LAYERS.filter((layer) => present.has(layer));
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
 *   Assignments collected from .env files, Dockerfile ENV, compose, ConfigMaps,
 *   `-D` system properties and `--` arguments.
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
    const key = record.key ?? (record.propertyName ? normalizeKey(record.propertyName) : normalizeKey(record.path ?? record.name));
    const previous = entries.get(key);
    const value = toValue(record);
    const dynamic = Boolean(record.dynamic);
    const base = {
      key,
      path: record.path ?? record.name,
      value,
      type: record.type ?? 'string',
      file: record.file,
      line: record.line,
      layer: record.layer,
      origin: record.origin ?? null,
      dynamic,
      shadowed: false,
      dynamicOverrides: [],
      overridden: [],
    };
    if (!previous) {
      entries.set(key, base);
      return;
    }
    const previousRank = layerRank(previous.layer);
    if (rank < previousRank) {
      previous.overridden.push({ value, file: record.file, line: record.line, layer: record.layer, dynamic });
      return;
    }
    if (dynamic && !previous.dynamic) {
      // The deployment sets this key to something only known at runtime, so the
      // value in the repository is not necessarily the one in effect. Keep the
      // known value as the effective one (rules still see it) and record that
      // it is shadowed, instead of inventing the runtime value.
      previous.overridden.push({ value, file: record.file, line: record.line, layer: record.layer, dynamic: true });
      previous.shadowed = true;
      previous.dynamicOverrides.push({
        value,
        path: base.path,
        file: record.file,
        line: record.line,
        layer: record.layer,
        origin: base.origin,
      });
      return;
    }
    entries.set(key, {
      ...base,
      overridden: [
        ...previous.overridden,
        { value: previous.value, file: previous.file, line: previous.line, layer: previous.layer, dynamic: previous.dynamic },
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
  // Index them first so a value can be resolved against another one
  // (`SPRING_DATASOURCE_URL=jdbc:...:${DB_PORT}`).
  const envIndex = new Map();
  for (const assignment of env) {
    if (!assignment || !assignment.name) continue;
    envIndex.set(assignment.name, assignment);
  }
  for (const assignment of env) {
    if (!assignment || !assignment.name) continue;
    const layer = layerForSource(assignment.source);
    const propertyName = assignment.propertyName
      ?? (isEnvLikeName(assignment.name) ? envNameToKey(assignment.name) : assignment.name);
    const key = normalizeKey(propertyName);
    const unknowable = Boolean(assignment.dynamic) || isDynamicExpression(assignment.value, envIndex);
    apply({
      key,
      path: assignment.name,
      propertyName,
      value: assignment.value,
      type: 'string',
      file: assignment.file,
      line: assignment.line,
      layer,
      origin: assignment.origin ?? null,
      dynamic: unknowable,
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

  // Resolve ${PLACEHOLDER:default} / $NAME through the collected assignments.
  for (const entry of entries.values()) {
    const text = asString(entry.value);
    if (!text || !(text.includes('${') || /\$[A-Za-z_]/.test(text))) continue;
    const resolved = resolvePlaceholders(text, envIndex);
    entry.resolved = resolved;
    if (resolved.unresolved === 0 && resolved.value !== text) entry.resolvedValue = resolved.value;
    if (entry.dynamic && DEPLOY_LAYERS.has(entry.layer) && isSpringPropertyKey(entry.key)) {
      warnings.push({
        file: entry.file,
        line: entry.line,
        message: `${entry.path}: the value set by ${layerLabel(entry.layer)} is only known at runtime (${text}); value checks skip it`,
      });
    }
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
 * True when a value cannot be known before the process starts: an unresolved
 * `${...}` / `$NAME`, or a shell command substitution.
 */
export function isDynamicExpression(text, envIndex = new Map()) {
  if (text === null || text === undefined) return false;
  const value = String(text);
  if (isShellExpression(value)) return true;
  const resolved = resolvePlaceholders(value, envIndex);
  if (resolved.unresolved > 0) return true;
  return /\$\{|\$[A-Za-z_]/.test(resolved.value);
}

/**
 * Resolve `${VAR}` / `${VAR:default}` / `$VAR` against known assignments.
 * Unknown names are kept verbatim and marked unresolved, never invented.
 */
export function resolvePlaceholders(text, envIndex = new Map()) {
  let unresolved = 0;
  const lookup = (name) => {
    const assignment = envIndex.get(name);
    if (assignment && assignment.value !== undefined && assignment.value !== null) return String(assignment.value);
    return null;
  };
  const value = String(text).replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (match, name, fallback) => {
    const known = lookup(name);
    if (known !== null) return known;
    if (fallback !== undefined && fallback !== '') return fallback;
    unresolved += 1;
    return match;
  }).replace(/(^|[^$\\])\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, prefix, name) => {
    const known = lookup(name);
    if (known !== null) return `${prefix}${known}`;
    unresolved += 1;
    return match;
  });
  return { value, unresolved };
}
