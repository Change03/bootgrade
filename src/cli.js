/**
 * Command line interface.
 *
 * `main()` returns an exit code instead of calling process.exit, so the whole
 * CLI is testable in-process:
 *   0  the audit passed (or the command succeeded)
 *   1  the gate failed
 *   2  a usage or environment error
 */
import fs from 'node:fs';
import path from 'node:path';
import { runAudit } from './engine.js';
import { scanProject } from './scan.js';
import { loadProjectConfig } from './project-config.js';
import { renderPretty } from './report/pretty.js';
import { renderJson } from './report/json.js';
import { allRules, ruleById } from './rules/index.js';
import { HOMEPAGE, PRO, VERSION } from './features.js';
import { isDirectory, isFile, makeColors, SEVERITIES } from './util.js';

const FORMATS = ['pretty', 'json', 'markdown', 'sarif', 'html'];
const PRO_FORMATS = new Set(['markdown', 'sarif', 'html']);

const HELP = `bootgrade ${VERSION} — production configuration audit for Spring Boot

Usage
  bootgrade scan [path] [options]     audit a project (the default command)
  bootgrade explain <RULE_ID>         what a rule checks and how to fix it
  bootgrade rules                     list every rule
  bootgrade baseline [path]           write the accepted-findings baseline
  bootgrade fix [path]                print a fix pack for the current findings
  bootgrade init [path]               write .bootgrade.yml and a GitHub Actions workflow

Options
  -p, --profile <name>    Spring profile to resolve (default: .bootgrade.yml, else prod)
  -f, --format <name>     ${FORMATS.join(' | ')}  (default pretty)
  -o, --out <file>        write the report to a file instead of stdout
      --fail-on <sev>     ${SEVERITIES.join(' | ')} | none   (default high)
      --min-score <n>     also fail when the score is below n
      --baseline <file>   findings listed here are accepted and not scored
      --config <file>     policy file (default .bootgrade.yml)
      --ignore <ids>      comma separated rule ids to skip
      --no-color          do not use ANSI colour
      --no-fix            hide fix snippets in the terminal report
  -q, --quiet             print nothing but errors
  -h, --help              this help
  -v, --version           print the version

Examples
  bootgrade scan --profile prod
  bootgrade scan . --fail-on medium --format markdown --out bootgrade.md
  bootgrade scan . --format html --out report.html
  bootgrade baseline . && git add .bootgrade-baseline.json

Every value is resolved through Spring Boot's own precedence: base files,
profile files, then environment keys from .env, compose and ConfigMaps.
A setting that is overridden at deploy time is not reported.`;

function parseArgs(argv) {
  const options = { _: [] };
  const takesValue = new Set([
    'profile', 'format', 'out', 'fail-on', 'min-score', 'baseline', 'config', 'ignore',
  ]);
  const flags = new Set(['no-color', 'no-fix', 'quiet', 'help', 'version', 'json', 'force', 'write', 'strict']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      options._.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const [rawName, inlineValue] = arg.slice(2).split(/=(.*)/s);
      const name = rawName;
      if (takesValue.has(name)) {
        const value = inlineValue ?? argv[index + 1];
        if (inlineValue === undefined) index += 1;
        if (value === undefined) {
          options.error = `--${name} needs a value`;
          break;
        }
        options[name] = value;
      } else if (flags.has(name)) {
        options[name] = true;
      } else {
        options.error = `unknown option --${name}`;
        break;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1 && arg !== '-') {
      const short = arg.slice(1);
      const map = { p: 'profile', f: 'format', o: 'out', q: 'quiet', h: 'help', v: 'version' };
      const name = map[short];
      if (!name) {
        options.error = `unknown option -${short}`;
        break;
      }
      if (takesValue.has(name)) {
        const value = argv[index + 1];
        index += 1;
        if (value === undefined) {
          options.error = `-${short} needs a value`;
          break;
        }
        options[name] = value;
      } else {
        options[name] = true;
      }
      continue;
    }
    options._.push(arg);
  }
  return options;
}

function proGate(feature) {
  return `\n${feature} is part of Bootgrade Pro — ${HOMEPAGE}\nThe free core covers the terminal and JSON reports and ${allRules.filter((rule) => rule.tier === 'core').length} rules.\n`;
}

function resolveTarget(options) {
  const target = options._[1] ?? '.';
  const absolute = path.resolve(target);
  if (!isDirectory(absolute)) throw new Error(`not a directory: ${target}`);
  return absolute;
}

function writeOutput(outPath, content) {
  const absolute = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
  return absolute;
}

function auditOnce(root, options, overrides = {}) {
  const config = loadProjectConfig(root, options.config ?? null);
  const profile = overrides.profile ?? options.profile ?? config.profile ?? 'prod';
  const ctx = scanProject(root, { profile, ignore: config.exclude });
  const failOn = overrides.failOn ?? options['fail-on'] ?? config.failOn ?? 'high';
  const minScore = overrides.minScore ?? (options['min-score'] !== undefined ? Number(options['min-score']) : config.minScore ?? 0);
  const ignore = [...config.ignore, ...(options.ignore ? options.ignore.split(',').map((id) => id.trim()) : [])];
  const baselinePath = options.baseline ?? (isFile(path.join(root, '.bootgrade-baseline.json')) ? path.join(root, '.bootgrade-baseline.json') : null);
  let baseline = null;
  if (baselinePath) {
    if (!isFile(baselinePath)) throw new Error(`baseline not found: ${baselinePath}`);
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  }
  const audit = runAudit(ctx, {
    ignore,
    severities: config.severity,
    baseline,
    failOn,
    minScore,
    pro: PRO,
  });
  return { ctx, audit, config, profile, failOn, minScore, ignore, baselinePath };
}

/**
 * Pro-only modules are imported on demand: the free core build does not ship
 * them, and a scan that only needs the terminal report should not pay for
 * loading the HTML renderer.
 */
async function proModule(name) {
  switch (name) {
    case 'markdown': return (await import('./report/markdown.js')).renderMarkdown;
    case 'sarif': return (await import('./report/sarif.js')).renderSarif;
    case 'html': return (await import('./report/html.js')).renderHtml;
    case 'fix': return await import('./fix.js');
    case 'init': return (await import('./init.js')).initProject;
    default: throw new Error(`unknown pro module ${name}`);
  }
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  const options = parseArgs(argv);
  const write = (text) => stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  const color = options['no-color'] ? false : Boolean(stdout.isTTY) && !process.env.NO_COLOR;

  if (options.error) {
    stderr.write(`bootgrade: ${options.error}\n\n${HELP}\n`);
    return 2;
  }
  if (options.help && options._.length === 0) {
    write(HELP);
    return 0;
  }
  if (options.version) {
    write(VERSION);
    return 0;
  }

  const command = options._[0] ?? 'scan';

  if (command === 'help' || options.help) {
    write(HELP);
    return 0;
  }

  if (command === 'rules') {
    const rules = PRO ? allRules : allRules.filter((rule) => rule.tier === 'core');
    if (options.json) {
      write(JSON.stringify(rules.map((rule) => ({
        id: rule.id,
        title: rule.title,
        severity: rule.severity,
        category: rule.category,
        tier: rule.tier,
      })), null, 2));
      return 0;
    }
    const c = makeColors(color);
    const lines = [''];
    lines.push(`${c.bold(`${rules.length} rules`)}${PRO ? '' : c.gray(' (free core — Pro adds the rest)')}`);
    lines.push('');
    lines.push(`  ${'ID'.padEnd(7)} ${'SEVERITY'.padEnd(9)} ${'TIER'.padEnd(5)} ${'CATEGORY'.padEnd(14)} TITLE`);
    for (const rule of rules) {
      lines.push(`  ${rule.id.padEnd(7)} ${rule.severity.padEnd(9)} ${rule.tier.padEnd(5)} ${rule.category.padEnd(14)} ${rule.title}`);
    }
    lines.push('');
    lines.push(c.gray('  bootgrade explain BG121   for the reasoning and the fix'));
    lines.push('');
    write(lines.join('\n'));
    return 0;
  }

  if (command === 'explain') {
    const id = options._[1];
    if (!id) {
      stderr.write('bootgrade: explain needs a rule id, e.g. bootgrade explain BG121\n');
      return 2;
    }
    const rule = ruleById(id);
    if (!rule) {
      if (!PRO) {
        stderr.write(proGate(`Rule ${String(id).toUpperCase()}`));
        return 2;
      }
      stderr.write(`bootgrade: no rule ${id}\n`);
      return 2;
    }
    if (!PRO && rule.tier !== 'core') {
      stderr.write(proGate(`Rule ${rule.id}`));
      return 2;
    }
    if (options.json) {
      write(JSON.stringify({
        id: rule.id,
        title: rule.title,
        severity: rule.severity,
        category: rule.category,
        tier: rule.tier,
        why: rule.why,
        refs: rule.refs ?? [],
        fix: rule.fix ?? null,
      }, null, 2));
      return 0;
    }
    const c = makeColors(color);
    const lines = [
      '',
      `${c.bold(rule.id)}  ${c.bold(rule.title)}`,
      `${c.gray('severity')} ${rule.severity}   ${c.gray('category')} ${rule.category}   ${c.gray('tier')} ${rule.tier}`,
      '',
      rule.why,
    ];
    if (rule.fix) {
      lines.push('', c.green('Fix'));
      for (const line of String(rule.fix).split('\n')) lines.push(`  ${line}`);
    }
    if ((rule.refs ?? []).length) {
      lines.push('', c.gray('References'));
      for (const ref of rule.refs) lines.push(`  ${ref}`);
    }
    lines.push('');
    write(lines.join('\n'));
    return 0;
  }

  if (command === 'init') {
    if (!PRO) {
      stderr.write(proGate('bootgrade init'));
      return 2;
    }
    const root = path.resolve(options._[1] ?? '.');
    if (!isDirectory(root)) {
      stderr.write(`bootgrade: not a directory: ${options._[1]}\n`);
      return 2;
    }
    const initProject = await proModule('init');
    const config = loadProjectConfig(root, options.config ?? null);
    const profile = options.profile ?? config.profile ?? 'prod';
    const failOn = options['fail-on'] ?? config.failOn ?? 'high';
    const result = initProject(root, { profile, failOn, force: Boolean(options.force), version: VERSION });
    const c = makeColors(color);
    if (!options.quiet) {
      for (const file of result.written) write(`${c.green('wrote')} ${file}`);
      for (const file of result.skipped) write(`${c.yellow('skipped')} ${file} (exists — use --force)`);
      if (result.written.length) write(c.gray('\nRun bootgrade scan to see where the project stands.'));
    }
    return 0;
  }

  if (command === 'baseline') {
    if (!PRO) {
      stderr.write(proGate('Baselines'));
      return 2;
    }
    const root = resolveTarget(options);
    const { audit, profile } = auditOnce(root, { ...options, baseline: undefined }, {});
    const outPath = options.out ?? path.join(root, '.bootgrade-baseline.json');
    const payload = {
      tool: 'bootgrade',
      version: VERSION,
      generatedAt: new Date().toISOString(),
      profile,
      count: audit.findings.length,
      fingerprints: audit.findings.map((finding) => finding.fingerprint).sort(),
    };
    const absolute = writeOutput(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    if (!options.quiet) {
      write(`Accepted ${audit.findings.length} findings for profile ${profile}.`);
      write(`Wrote ${absolute}`);
      write('Commit this file: the next scan scores only new findings.');
    }
    return 0;
  }

  if (command === 'fix') {
    if (!PRO) {
      stderr.write(proGate('Fix packs'));
      return 2;
    }
    const root = resolveTarget(options);
    const { ctx, audit } = auditOnce(root, options);
    const fix = await proModule('fix');
    const html = options.format === 'html';
    const content = html ? fix.renderFixPackHtml(audit, ctx) : fix.renderFixPack(audit, ctx);
    if (options.out) {
      const absolute = writeOutput(options.out, content);
      if (!options.quiet) write(`Wrote ${absolute}`);
      return 0;
    }
    write(content);
    return 0;
  }

  if (command !== 'scan') {
    stderr.write(`bootgrade: unknown command ${command}\n\n${HELP}\n`);
    return 2;
  }

  const format = options.format ?? 'pretty';
  if (!FORMATS.includes(format)) {
    stderr.write(`bootgrade: unknown format ${format} (expected ${FORMATS.join(', ')})\n`);
    return 2;
  }
  if (!PRO && PRO_FORMATS.has(format)) {
    stderr.write(proGate(`The ${format} report`));
    return 2;
  }

  let root;
  try {
    root = resolveTarget(options);
  } catch (error) {
    stderr.write(`bootgrade: ${error.message}\n`);
    return 2;
  }
  if (options['min-score'] !== undefined && Number.isNaN(Number(options['min-score']))) {
    stderr.write('bootgrade: --min-score needs a number\n');
    return 2;
  }
  if (options['fail-on'] && ![...SEVERITIES, 'none'].includes(options['fail-on'])) {
    stderr.write(`bootgrade: --fail-on expects one of ${[...SEVERITIES, 'none'].join(', ')}\n`);
    return 2;
  }

  let result;
  try {
    result = auditOnce(root, options);
  } catch (error) {
    stderr.write(`bootgrade: ${error.message}\n`);
    return 2;
  }
  const { ctx, audit } = result;
  const generatedAt = new Date().toISOString();

  let output;
  if (format === 'json') output = renderJson(audit, ctx, { version: VERSION, generatedAt });
  else if (format === 'pretty') output = renderPretty(audit, ctx, { color, version: VERSION, showFixes: !options['no-fix'] });
  else {
    const render = await proModule(format);
    output = render(audit, ctx, { version: VERSION, generatedAt });
  }

  if (options.out) {
    const absolute = writeOutput(options.out, output);
    if (!options.quiet) {
      const c = makeColors(color);
      write(`${c.green('wrote')} ${absolute}`);
      if (format !== 'pretty') {
        write(`Score ${audit.summary.score}/100 (${audit.summary.grade}) · ${audit.summary.decision.toUpperCase()} · ${audit.summary.total} findings`);
      }
    }
  } else if (!options.quiet) {
    stdout.write(output);
  }

  if (audit.summary.decision === 'fail') {
    if (!options.quiet && format === 'pretty' && !options.out) {
      // the pretty report already ends with a blank line
    }
    return 1;
  }
  return 0;
}
