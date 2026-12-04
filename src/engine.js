/**
 * The audit engine: run the rules, apply the project's policy, score the
 * result and decide whether the gate passes.
 */
import { allRules, rulesById } from './rules/index.js';
import {
  SEVERITIES,
  SEVERITY_WEIGHT,
  atOrAbove,
  fingerprintOf,
  severityRank,
} from './util.js';

export const GRADE_THRESHOLDS = [
  { grade: 'A', min: 90 },
  { grade: 'B', min: 80 },
  { grade: 'C', min: 70 },
  { grade: 'D', min: 55 },
  { grade: 'F', min: 0 },
];

export function gradeFor(score) {
  return GRADE_THRESHOLDS.find((entry) => score >= entry.min)?.grade ?? 'F';
}

function normalizeBaseline(baseline) {
  if (!baseline) return new Set();
  if (Array.isArray(baseline)) return new Set(baseline);
  if (Array.isArray(baseline.fingerprints)) return new Set(baseline.fingerprints);
  return new Set();
}

/**
 * @param {object} ctx Project context from scanProject().
 * @param {object} [policy]
 * @param {string[]} [policy.ignore] Rule ids to skip.
 * @param {Record<string,string>} [policy.severities] Severity overrides by rule id.
 * @param {string[]|{fingerprints: string[]}} [policy.baseline] Accepted findings.
 * @param {string} [policy.failOn] Severity that fails the gate.
 * @param {number} [policy.minScore] Score under which the gate fails.
 * @param {boolean} [policy.pro] Include Pro-tier rules.
 */
export function runAudit(ctx, policy = {}) {
  const {
    ignore = [],
    severities = {},
    baseline = null,
    failOn = 'high',
    minScore = 0,
    pro = true,
    rules = allRules,
  } = policy;

  const ignoredRules = new Set(ignore.map((id) => String(id).toUpperCase()));
  const accepted = normalizeBaseline(baseline);
  const findings = [];
  const seen = new Set();
  const errors = [];
  let rulesRun = 0;

  for (const rule of rules) {
    if (ignoredRules.has(rule.id)) continue;
    if (!pro && rule.tier !== 'core') continue;
    rulesRun += 1;
    let produced;
    try {
      produced = rule.check(ctx) ?? [];
    } catch (error) {
      errors.push({ ruleId: rule.id, message: error.message });
      continue;
    }
    const severity = severities[rule.id] ?? rule.severity;
    for (const raw of produced) {
      const fingerprint = fingerprintOf(rule.id, raw.file ?? '', raw.anchor ?? raw.message);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      findings.push({
        id: rule.id,
        title: rule.title,
        severity: raw.severity ?? severity,
        category: rule.category,
        tier: rule.tier,
        why: rule.why,
        refs: rule.refs ?? [],
        fix: raw.fix ?? rule.fix ?? null,
        file: raw.file ?? null,
        line: raw.line ?? null,
        message: raw.message,
        evidence: raw.evidence ?? null,
        fingerprint,
        baseline: accepted.has(fingerprint),
      });
    }
  }

  findings.sort((a, b) => {
    const bySeverity = severityRank(b.severity) - severityRank(a.severity);
    if (bySeverity !== 0) return bySeverity;
    if (a.id !== b.id) return a.id.localeCompare(b.id);
    return String(a.file).localeCompare(String(b.file));
  });

  const active = findings.filter((item) => !item.baseline);
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  for (const item of active) counts[item.severity] = (counts[item.severity] ?? 0) + 1;

  const penalty = active.reduce((sum, item) => sum + (SEVERITY_WEIGHT[item.severity] ?? 0), 0);
  const score = Math.max(0, Math.min(100, Math.round(100 - Math.min(100, penalty))));
  const blockers = active.filter((item) => atOrAbove(item.severity, failOn));
  const decision = blockers.length === 0 && score >= minScore ? 'pass' : 'fail';

  const byCategory = {};
  for (const item of active) byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;

  return {
    findings,
    active,
    suppressed: findings.filter((item) => item.baseline),
    summary: {
      score,
      grade: gradeFor(score),
      counts,
      total: active.length,
      suppressed: findings.length - active.length,
      blockers: blockers.length,
      decision,
      failOn,
      minScore,
      byCategory,
      rulesRun,
      rulesTotal: rulesById.size,
    },
    errors,
  };
}

/** A short, deterministic list of the findings worth fixing first. */
export function topFixes(audit, limit = 3) {
  const weights = { critical: 3, high: 2, medium: 1 };
  const byRule = new Map();
  for (const finding of audit.active) {
    const entry = byRule.get(finding.id) ?? { finding, count: 0, weight: weights[finding.severity] ?? 0 };
    entry.count += 1;
    byRule.set(finding.id, entry);
  }
  return [...byRule.values()]
    .sort((a, b) => b.weight - a.weight || b.count - a.count || a.finding.id.localeCompare(b.finding.id))
    .slice(0, limit)
    .map((entry) => ({ ...entry.finding, occurrences: entry.count }));
}
