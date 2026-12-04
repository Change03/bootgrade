/**
 * Machine-readable report, the shape CI jobs and dashboards consume.
 */
export function renderJson(audit, ctx, { version = '1.0.0', generatedAt = new Date().toISOString() } = {}) {
  return `${JSON.stringify({
    tool: 'bootgrade',
    version,
    generatedAt,
    project: {
      root: ctx.root,
      profile: ctx.profile,
      profiles: ctx.config.profiles,
      bootVersion: ctx.bootVersion,
      javaVersion: ctx.javaVersion,
      modules: ctx.moduleCount,
      configFiles: ctx.configFiles.map((file) => file.file),
      configLayers: ctx.configLayers ?? [],
      dynamicSettings: ctx.dynamicSettings ?? [],
      shadowedSettings: ctx.shadowedSettings ?? [],
      buildFiles: ctx.buildFiles,
      dockerfiles: ctx.dockerfiles.map((file) => file.file),
      composeFiles: ctx.composeFiles.map((file) => file.file),
      javaFiles: ctx.javaFiles.length,
    },
    summary: audit.summary,
    findings: audit.findings.map((finding) => ({
      id: finding.id,
      title: finding.title,
      severity: finding.severity,
      category: finding.category,
      file: finding.file,
      line: finding.line,
      message: finding.message,
      evidence: finding.evidence,
      fix: finding.fix,
      why: finding.why,
      refs: finding.refs,
      fingerprint: finding.fingerprint,
      baseline: finding.baseline,
    })),
    warnings: ctx.warnings,
    errors: audit.errors,
  }, null, 2)}\n`;
}
