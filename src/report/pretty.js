/**
 * Terminal report. Designed to be read once, top to bottom: verdict, score,
 * then only the findings that need action, with the fix under each one.
 */
import { makeColors, plural, SEVERITY_COLOR } from '../util.js';
import { topFixes } from '../engine.js';
import { layerShortLabel } from '../config.js';

const SEVERITY_LABEL = {
  critical: 'CRITICAL',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
  info: 'INFO',
};

function location(finding) {
  if (!finding.file) return '(project)';
  return finding.line ? `${finding.file}:${finding.line}` : finding.file;
}

function scoreBar(score, width = 24) {
  const filled = Math.round((score / 100) * width);
  return `${'█'.repeat(filled)}${'·'.repeat(Math.max(0, width - filled))}`;
}

export function renderPretty(audit, ctx, { color = true, version = '1.0.0', showFixes = true, maxPerSeverity = 8 } = {}) {
  const c = makeColors(color);
  const lines = [];
  const { summary } = audit;
  const buildLabel = ctx.bootVersion ? `spring-boot ${ctx.bootVersion}` : 'no build file';
  const javaLabel = ctx.javaVersion ? `java ${ctx.javaVersion}` : null;

  lines.push('');
  lines.push(`${c.bold('bootgrade')} ${c.gray(version)}  ${c.gray('·')} ${buildLabel}${javaLabel ? `  ${c.gray('·')} ${javaLabel}` : ''}  ${c.gray('·')} profile ${c.cyan(ctx.profile)}`);
  lines.push(c.gray(`${ctx.root}`));
  const inventory = [
    `${ctx.configFiles.length} config ${plural(ctx.configFiles.length, 'file')}`,
    ctx.dockerfiles.length ? `${ctx.dockerfiles.length} Dockerfile` : null,
    ctx.services.length ? `${ctx.services.length} compose ${plural(ctx.services.length, 'service')}` : null,
    ctx.javaFiles.length ? `${ctx.javaFiles.length} Java ${plural(ctx.javaFiles.length, 'file')}` : null,
  ].filter(Boolean);
  lines.push(c.gray(inventory.join(' · ')));
  const deployedLayers = (ctx.configLayers ?? []).filter((layer) => !['base', 'doc-profile', 'file-profile'].includes(layer));
  if (deployedLayers.length > 0) {
    lines.push(c.gray(`resolved through ${(ctx.configLayers ?? []).map(layerShortLabel).join(' → ')}`));
  }
  const dynamicCount = (ctx.dynamicSettings ?? []).length;
  const shadowedCount = (ctx.shadowedSettings ?? []).length;
  if (dynamicCount > 0 || shadowedCount > 0) {
    const parts = [];
    if (dynamicCount > 0) parts.push(`${dynamicCount} ${plural(dynamicCount, 'value')} only known at runtime`);
    if (shadowedCount > 0) parts.push(`${shadowedCount} ${plural(shadowedCount, 'value')} also set at deploy time`);
    lines.push(c.gray(`${parts.join(' · ')} (--format json for the list)`));
  }
  lines.push('');

  const verdict = summary.decision === 'pass' ? c.green(c.bold('PASS')) : c.red(c.bold('FAIL'));
  const gradeColor = summary.grade === 'A' || summary.grade === 'B' ? c.green : summary.grade === 'C' ? c.yellow : c.red;
  lines.push(`  ${c.bold(`Score ${summary.score}/100`)}  ${gradeColor(c.bold(summary.grade))}  ${verdict}  ${c.gray(`(gate: ${summary.failOn}+)`)}`);
  lines.push(`  ${c.gray(scoreBar(summary.score))}`);
  if (summary.blockers > 0) {
    lines.push(`  ${c.red(`${summary.blockers} ${plural(summary.blockers, 'finding')} at or above "${summary.failOn}"`)}`);
  }
  const tally = ['critical', 'high', 'medium', 'low', 'info']
    .map((severity) => `${c[SEVERITY_COLOR[severity]](String(summary.counts[severity] ?? 0))} ${c.gray(SEVERITY_LABEL[severity].toLowerCase())}`)
    .join('   ');
  lines.push(`  ${tally}${summary.suppressed ? `   ${c.gray(`${summary.suppressed} accepted`)}` : ''}`);
  lines.push('');

  if (audit.active.length === 0) {
    lines.push(`  ${c.green('No findings for this profile.')}`);
    lines.push('');
  }

  for (const severity of ['critical', 'high', 'medium', 'low', 'info']) {
    const group = audit.active.filter((finding) => finding.severity === severity);
    if (group.length === 0) continue;
    const color = SEVERITY_COLOR[severity];
    lines.push(`${c[color](c.bold(SEVERITY_LABEL[severity]))} ${c.gray(`(${group.length})`)}`);
    const byRule = new Map();
    for (const finding of group) {
      if (!byRule.has(finding.id)) byRule.set(finding.id, []);
      byRule.get(finding.id).push(finding);
    }
    let printed = 0;
    for (const [id, findings] of byRule) {
      if (printed >= maxPerSeverity) {
        const hidden = group.length - printed;
        lines.push(`  ${c.gray(`… ${hidden} more ${plural(hidden, 'finding')} (--format json for all)`)}`);
        break;
      }
      const first = findings[0];
      lines.push(`  ${c.bold(id)}  ${first.title}${findings.length > 1 ? c.gray(`  ×${findings.length}`) : ''}`);
      lines.push(`        ${c.gray(location(first))}  ${first.evidence ?? first.message}`);
      if (findings.length > 1) {
        for (const extra of findings.slice(1, 4)) lines.push(`        ${c.gray(location(extra))}  ${extra.evidence ?? extra.message}`);
        if (findings.length > 4) lines.push(`        ${c.gray(`… ${findings.length - 4} more`)}`);
      }
      if (showFixes && first.fix) {
        const fixLines = String(first.fix).split('\n');
        lines.push(`        ${c.green('fix')} ${c.gray(fixLines[0])}`);
        for (const fixLine of fixLines.slice(1, 4)) lines.push(`            ${c.gray(fixLine)}`);
        if (fixLines.length > 4) lines.push(`            ${c.gray(`… (${fixLines.length - 4} more lines, --explain ${id})`)}`);
      }
      printed += findings.length;
    }
    lines.push('');
  }

  const next = topFixes(audit, 3);
  if (next.length > 0) {
    lines.push(c.bold('Fix these first'));
    next.forEach((finding, index) => {
      lines.push(`  ${index + 1}. ${finding.id}  ${finding.title}${finding.occurrences > 1 ? c.gray(` (${finding.occurrences} places)`) : ''}`);
    });
    lines.push('');
  }

  if (audit.errors.length > 0) {
    lines.push(c.yellow(`  ${audit.errors.length} rule(s) failed to run: ${audit.errors.map((error) => error.ruleId).join(', ')}`));
    lines.push('');
  }
  if (ctx.warnings.length > 0) {
    lines.push(c.gray(`  ${ctx.warnings.length} reader ${plural(ctx.warnings.length, 'warning')} (--format json to inspect)`));
    lines.push('');
  }
  lines.push(c.gray(`  ${summary.rulesRun} rules · ${summary.total} findings · ${summary.suppressed} accepted · grade ${summary.grade}`));
  lines.push(c.gray(`  Docs: bootgrade explain <ID>   ·   Gate in CI: bootgrade scan --fail-on ${summary.failOn}`));
  lines.push('');
  return lines.join('\n');
}
