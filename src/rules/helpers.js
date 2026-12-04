/**
 * Helpers shared by the rule packs.
 *
 * A rule is a plain object:
 *   { id, title, severity, category, tier, why, refs, fix, check(ctx) }
 * `check` returns findings without the rule metadata, which the engine fills
 * in. That keeps each rule short enough to read in one screen.
 */
import { fingerprintOf } from '../util.js';

export function isTrue(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  return ['true', 'yes', 'on', '1'].includes(value.trim().toLowerCase());
}

export function asList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (value === null || value === undefined) return [];
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

export function finding({ file, line, anchor, message, evidence = null, fix = null, severity }) {
  return { file, line: line ?? null, anchor: anchor ?? null, message, evidence, fix, severity: severity ?? null };
}

/**
 * Build a finding for a configuration entry that is in effect for the target
 * profile, including where the value came from and what it replaced.
 *
 * When a deploy-time value (`-D`, `--`, an env var) also sets the key but its
 * value is only known at runtime, the finding says so: the value below is the
 * one the repository states, not necessarily the one the process will run
 * with. Bootgrade does not invent the runtime value.
 */
export function configFinding(ctx, entry, message, { fix = null, evidence = null } = {}) {
  const provenance = !entry.shadowed && entry.overridden.length
    ? ` (overrides ${entry.overridden.map((item) => `${item.file}:${item.line}`).join(', ')})`
    : '';
  const shadow = entry.shadowed
    ? ` (also set at deploy time by ${(entry.dynamicOverrides ?? []).map((item) => `${item.file}:${item.line}`).join(', ')}, value not statically resolvable)`
    : '';
  return finding({
    file: entry.file,
    line: entry.line,
    anchor: entry.key,
    message: `${message}${provenance}${shadow}`,
    evidence: evidence ?? `${entry.path}: ${formatValue(entry.value)}`,
    fix,
  });
}

export function formatValue(value) {
  if (Array.isArray(value)) return value.join(', ');
  if (value === null || value === undefined) return '(empty)';
  return String(value);
}

/**
 * A finding for a property that is *not* set, so the default applies. It
 * points at the base configuration file without inventing a line number.
 */
export function missingConfigFinding(ctx, key, message, { fix = null, evidence = null } = {}) {
  const base = ctx.configFiles.find((file) => !file.profile) ?? ctx.configFiles[0];
  return finding({
    file: base?.file ?? 'application.yml',
    line: null,
    anchor: key,
    message,
    evidence: evidence ?? `${key}: not set (default applies)`,
    fix,
  });
}

/** A rule driven by one configuration property. */
export function defineConfigRule({ id, title, severity, category, tier, why, refs = [], key, test, message, fix, keys }) {
  const propertyKeys = keys ?? [key];
  return {
    id,
    title,
    severity,
    category,
    tier,
    why,
    refs,
    fix,
    key: propertyKeys[0],
    check(ctx) {
      const findings = [];
      for (const propertyKey of propertyKeys) {
        const entry = ctx.config.get(propertyKey);
        if (!entry) continue;
        // The key is set, but only by a value that exists at runtime. Say
        // nothing rather than judge a value we cannot read.
        if (entry.dynamic) continue;
        if (!test(entry.value, entry, ctx)) continue;
        findings.push(configFinding(ctx, entry, message(entry.value, entry, ctx), { fix }));
      }
      return findings;
    },
  };
}

/** Find all `pattern` matches in every Java file of the project. */
export function javaMatches(ctx, pattern) {
  const results = [];
  for (const file of ctx.javaFiles) {
    const regex = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
    let match;
    while ((match = regex.exec(file.code)) !== null) {
      results.push({ file, match, index: match.index, line: file.lineOf(match.index) });
      if (match.index === regex.lastIndex) regex.lastIndex += 1;
    }
  }
  return results;
}

export function javaFinding(file, index, anchor, message, { fix = null, evidence = null } = {}) {
  return finding({
    file: file.file,
    line: file.lineOf(index),
    anchor,
    message,
    evidence,
    fix,
  });
}

export function dependencyOf(ctx, artifactId) {
  return ctx.dependencies.find((dependency) => dependency.artifactId === artifactId) ?? null;
}

export function severityFor(profile, mapping) {
  return mapping[profile] ?? mapping.default;
}

export { fingerprintOf };
