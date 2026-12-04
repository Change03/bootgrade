/**
 * Project discovery.
 *
 * Finds the pieces Bootgrade audits — build files, Spring configuration,
 * environment sources, Docker/Kubernetes manifests and Java sources — and
 * resolves the effective configuration for the requested profile.
 */
import path from 'node:path';
import fs from 'node:fs';
import { resolveConfig } from './config.js';
import { parsePom } from './parsers/pom.js';
import { parseGradle } from './parsers/gradle.js';
import { parseDockerfile } from './parsers/dockerfile.js';
import { parseCompose, parseManifest, serviceArgv } from './parsers/compose.js';
import { parseJavaCommand, readToolOptions, TOOL_OPTION_VARIABLES } from './parsers/args.js';
import { analyzeJavaFile } from './java-scan.js';
import { isDirectory, isFile, readText, relativePath, walkFiles } from './util.js';

const CONFIG_FILE = /^application(?:[.-][\w.,-]+)?\.(ya?ml|properties)$/;
const ENV_FILE = /^(?:\.env(?:\.[\w.-]+)?|[\w.-]+\.env)$/;
const COMPOSE_FILE = /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/;
const DOCKERFILE = /^(?:Dockerfile(?:\.[\w-]+)?|[\w.-]+\.Dockerfile)$/;

function parseDotenv(text) {
  const assignments = [];
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const match = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (/^".*"$/.test(value)) value = value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"');
    else if (/^'.*'$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    assignments.push({ name: match[1], value, file: '', line: index + 1, source: 'env' });
  }
  return assignments;
}

function profileFromFilename(name) {
  const match = name.match(/^application-([\w.,-]+)\.(?:ya?ml|properties)$/);
  return match ? match[1] : null;
}

function extensionRank(name) {
  if (name.endsWith('.properties')) return 0;
  if (name.endsWith('.yml')) return 1;
  return 2;
}

function collectDependencies(pom, gradle) {
  const list = [];
  if (pom) {
    for (const dependency of pom.dependencies) {
      list.push({ ...dependency, file: pom.file, manager: 'maven' });
    }
  }
  for (const build of gradle) {
    for (const dependency of build.dependencies) {
      list.push({ ...dependency, file: build.file, manager: 'gradle' });
    }
  }
  return list;
}

/**
 * Which compose services run *this* application? Only those flags describe the
 * app's configuration; `command: mysqld --character-set-server=utf8mb4` on the
 * database service is not a Spring property source.
 */
function isApplicationService(service, { names }) {
  if (service.build) return true;
  const texts = [service.image, service.commandSpec?.text, service.entrypointSpec?.text].filter(Boolean);
  if (texts.some((text) => /java\b|\.jar\b/i.test(text))) return true;
  if (service.image && names.some((name) => name && service.image.includes(name))) return true;
  // A service that exports Spring keys is configuring a Spring application even
  // when the image name does not say so.
  if (service.environment.some((assignment) => /^(SPRING_|SERVER_|MANAGEMENT_|LOGGING_|SPRINGDOC_)/.test(assignment.name))) return true;
  return false;
}

/** Turn a parsed command into the assignment records the config engine takes. */

/**
 * @param {string} rootPath
 * @param {{profile?: string, ignore?: string[], maxJavaFiles?: number}} [options]
 */
export function scanProject(rootPath, { profile = 'prod', ignore = [], maxJavaFiles = 4000 } = {}) {
  const root = path.resolve(rootPath);
  if (!isDirectory(root)) throw new Error(`not a directory: ${rootPath}`);
  const warnings = [];
  const allFiles = walkFiles(root, { ignore });

  const buildFiles = allFiles.filter((file) => /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts))$/.test(file));

  // ---- build metadata -------------------------------------------------
  let pom = null;
  const gradles = [];
  for (const file of buildFiles) {
    const rel = relativePath(root, file);
    if (rel.endsWith('pom.xml') && !pom) pom = parsePom(readText(file), { file: rel });
    else if (/build\.gradle(?:\.kts)?$/.test(rel)) gradles.push(parseGradle(readText(file), { file: rel }));
  }
  if (!pom && gradles.length === 0) {
    warnings.push({ file: '.', message: 'no pom.xml or build.gradle found; build-level rules are skipped' });
  }
  // Names that identify the application in an image reference or a compose service.
  const applicationNames = [pom?.artifactId, ...gradles.map((gradle) => gradle.rootProjectName)].filter(Boolean);

  // ---- configuration files -------------------------------------------
  const configFiles = [];
  for (const file of allFiles) {
    const rel = relativePath(root, file);
    const base = path.basename(file);
    if (!CONFIG_FILE.test(base)) continue;
    if (rel.includes('src/test/') || rel.includes('/test/')) continue;
    const inResources = rel.includes('src/main/resources/');
    const nearRoot = !rel.includes('/');
    const inConfigDir = /(?:^|\/)config\/application[^/]*\.(?:ya?ml|properties)$/.test(rel);
    if (!inResources && !nearRoot && !inConfigDir) continue;
    const format = base.endsWith('.properties') ? 'properties' : 'yaml';
    configFiles.push({
      file: rel,
      absPath: file,
      format,
      profile: profileFromFilename(base),
      dir: path.posix.dirname(rel),
      rank: extensionRank(base),
      text: readText(file),
    });
  }
  configFiles.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir.localeCompare(b.dir);
    if (Boolean(a.profile) !== Boolean(b.profile)) return a.profile ? 1 : -1;
    return a.rank - b.rank;
  });
  if (configFiles.length === 0) {
    warnings.push({ file: '.', message: 'no application.yml or application.properties found' });
  }

  // ---- environment sources -------------------------------------------
  const envAssignments = [];
  const envFiles = [];
  for (const file of allFiles) {
    const rel = relativePath(root, file);
    const base = path.basename(file);
    if (!ENV_FILE.test(base)) continue;
    if (/\.(example|sample|template|dist)$/.test(base)) continue;
    if (rel.includes('node_modules/')) continue;
    const assignments = parseDotenv(readText(file)).map((assignment) => ({ ...assignment, file: rel }));
    envFiles.push({ file: rel, count: assignments.length });
    envAssignments.push(...assignments);
  }

  const composeFiles = [];
  const services = [];
  const appServices = [];
  for (const file of allFiles) {
    const rel = relativePath(root, file);
    const base = path.basename(file);
    if (!COMPOSE_FILE.test(base)) continue;
    const parsed = parseCompose(readText(file), { file: rel });
    composeFiles.push({ file: rel, services: parsed.services });
    services.push(...parsed.services);
    for (const service of parsed.services) {
      // Environment on the database or cache service is not this application's
      // configuration, so it does not enter the resolved model at all.
      if (!isApplicationService(service, { names: applicationNames })) continue;
      appServices.push(service);
      envAssignments.push(...parsed.envAssignments.filter((assignment) => assignment.service === service.name));
      for (const envFile of service.envFiles) {
        const resolved = path.resolve(path.dirname(file), envFile.path);
        if (!isFile(resolved)) continue;
        const assignments = parseDotenv(readText(resolved)).map((assignment) => ({
          ...assignment,
          file: relativePath(root, resolved),
          source: 'env',
        }));
        envAssignments.push(...assignments);
      }
    }
    warnings.push(...(parsed.warnings ?? []));
  }

  const manifests = [];
  for (const file of allFiles) {
    if (!/\.(ya?ml)$/.test(file)) continue;
    const rel = relativePath(root, file);
    if (configFiles.some((candidate) => candidate.file === rel)) continue;
    if (composeFiles.some((candidate) => candidate.file === rel)) continue;
    const text = readText(file);
    if (!/^kind:\s*(ConfigMap|Secret|Deployment|StatefulSet|CronJob|DaemonSet)\b/m.test(text)) continue;
    const parsed = parseManifest(text, { file: rel });
    if (parsed.kinds.length === 0) continue;
    manifests.push({ file: rel, kinds: parsed.kinds });
    envAssignments.push(...parsed.assignments);
  }

  // ---- Docker ----------------------------------------------------------
  const dockerfiles = [];
  for (const file of allFiles) {
    const rel = relativePath(root, file);
    if (!DOCKERFILE.test(path.basename(file))) continue;
    dockerfiles.push(parseDockerfile(readText(file), { file: rel }));
  }

  // What the image bakes in beats every file in the repository: `ENV` is an OS
  // environment variable, `ENTRYPOINT`/`CMD` carry `-D` and `--` flags.
  // A compose `command:` replaces the image's CMD, and `entrypoint:` replaces
  // its ENTRYPOINT. Flags from the replaced instruction never reach the process.
  const replacedParts = new Set();
  for (const service of appServices) {
    if (service.commandSpec) replacedParts.add('CMD');
    if (service.entrypointSpec) replacedParts.add('ENTRYPOINT');
  }
  for (const dockerfile of dockerfiles) {
    for (const assignment of dockerfile.envAssignments) {
      envAssignments.push({
        name: assignment.name,
        value: assignment.value,
        file: dockerfile.file,
        line: assignment.line,
        source: 'dockerfile',
        origin: 'ENV',
        dynamic: assignment.dynamic,
      });
    }
    for (const assignment of dockerfile.systemProperties ?? []) {
      if (replacedParts.has(assignment.part)) continue;
      envAssignments.push({
        name: assignment.name,
        value: assignment.value,
        file: dockerfile.file,
        line: assignment.line,
        source: 'system-property',
        origin: assignment.part ?? 'ENTRYPOINT',
      });
    }
    for (const assignment of dockerfile.applicationArguments ?? []) {
      if (replacedParts.has(assignment.part)) continue;
      envAssignments.push({
        name: assignment.name,
        value: assignment.value,
        file: dockerfile.file,
        line: assignment.line,
        source: 'command-line',
        origin: assignment.part ?? 'ENTRYPOINT',
      });
    }
    for (const property of dockerfile.toolOptions ?? []) {
      envAssignments.push({
        name: property.name,
        value: property.value,
        file: dockerfile.file,
        line: property.line,
        source: 'system-property',
        origin: property.origin ?? 'JAVA_TOOL_OPTIONS',
      });
    }
    for (const token of dockerfile.unreadableOptions ?? []) {
      warnings.push({
        file: dockerfile.file,
        line: dockerfile.entrypointLine,
        message: `${token} in the start command expands to flags Bootgrade cannot read statically; -D and -- flags passed there are not part of the effective configuration`,
      });
    }
  }

  // A compose `command`/`entrypoint` on the application service is the same two
  // layers again, and it overrides what the image declares.
  for (const service of appServices) {
    const entrypoint = service.entrypointSpec;
    const command = service.commandSpec;
    if (!entrypoint && !command) continue;
    // `entrypoint:` replaces the image's ENTRYPOINT; `command:` replaces CMD.
    for (const spec of [entrypoint, command]) {
      if (!spec) continue;
      const argv = serviceArgv(spec);
      const parsed = parseJavaCommand(argv, { file: service.file, line: spec.line });
      for (const property of parsed.systemProperties) {
        envAssignments.push({
          name: property.name,
          value: property.value,
          file: service.file,
          line: spec.line,
          source: 'system-property',
          origin: `compose ${service.name} ${entrypoint && spec === entrypoint ? 'entrypoint' : 'command'}`,
        });
      }
      for (const argument of parsed.applicationArguments) {
        envAssignments.push({
          name: argument.name,
          value: argument.value,
          file: service.file,
          line: spec.line,
          source: 'command-line',
          origin: `compose ${service.name} ${entrypoint && spec === entrypoint ? 'entrypoint' : 'command'}`,
        });
      }
      for (const token of parsed.unreadable) {
        warnings.push({
          file: service.file,
          line: spec.line,
          message: `${token} in the compose command expands to flags Bootgrade cannot read statically; -D and -- flags passed there are not part of the effective configuration`,
        });
      }
    }
  }

  // `JAVA_TOOL_OPTIONS` in a compose environment is a JVM option list too.
  for (const service of appServices) {
    for (const assignment of service.environment) {
      if (!TOOL_OPTION_VARIABLES.has(assignment.name)) continue;
      const { systemProperties } = readToolOptions(assignment.value ?? '', {
        file: service.file,
        line: assignment.line,
        origin: assignment.name,
      });
      for (const property of systemProperties) {
        envAssignments.push({
          name: property.name,
          value: property.value,
          file: service.file,
          line: assignment.line,
          source: 'system-property',
          origin: assignment.name,
        });
      }
    }
  }

  // ---- Java sources ----------------------------------------------------
  const javaFiles = [];
  for (const file of allFiles) {
    const rel = relativePath(root, file);
    if (!rel.endsWith('.java')) continue;
    if (!rel.includes('src/main/java/')) continue;
    if (javaFiles.length >= maxJavaFiles) {
      warnings.push({ file: '.', message: `Java source scan capped at ${maxJavaFiles} files` });
      break;
    }
    javaFiles.push(analyzeJavaFile(rel, readText(file)));
  }

  // ---- effective configuration ---------------------------------------
  const config = resolveConfig({
    files: configFiles.map((file) => ({
      file: file.file,
      format: file.format,
      profile: file.profile,
      text: file.text,
    })),
    profile,
    env: envAssignments,
  });
  warnings.push(...config.warnings);

  // A deployment that activates another profile than the one being audited is
  // the classic "we scanned prod, the container runs dev" gap.
  const activated = config.string('spring.profiles.active');
  if (activated && !config.isDynamic('spring.profiles.active')) {
    const active = String(activated).split(',').map((item) => item.trim()).filter(Boolean);
    if (active.length > 0 && !active.some((name) => profile.split(',').map((item) => item.trim()).includes(name))) {
      const entry = config.get('spring.profiles.active');
      warnings.push({
        file: entry.file,
        line: entry.line,
        message: `the deployment activates profile \`${active.join(',')}\` (${entry.file}:${entry.line}), not the audited \`${profile}\` — run with --profile ${active[0]} to see what the container resolves`,
      });
    }
  }

  const dependencies = collectDependencies(pom, gradles);
  const dependencyIds = new Set(dependencies.map((dependency) => dependency.artifactId).filter(Boolean));
  const bootVersion = pom?.bootVersion ?? gradles.find((gradle) => gradle.bootVersion)?.bootVersion ?? null;
  const javaVersion = pom?.javaVersion ?? gradles.find((gradle) => gradle.javaVersion)?.javaVersion ?? null;

  return {
    root,
    profile,
    buildFiles: buildFiles.map((file) => relativePath(root, file)),
    pom,
    gradles,
    configFiles: configFiles.map(({ text, ...rest }) => rest),
    config,
    configLayers: config.layers(),
    dynamicSettings: config.dynamicSettings(),
    shadowedSettings: config.shadowedSettings(),
    envFiles,
    envAssignments,
    composeFiles,
    services,
    manifests,
    dockerfiles,
    javaFiles,
    dependencies,
    dependencyIds,
    bootVersion,
    javaVersion,
    warnings,
    moduleCount: Math.max(1, (pom?.modules?.length ?? 0) + 1),
    hasActuator: dependencyIds.has('spring-boot-starter-actuator'),
    hasDevtools: dependencyIds.has('spring-boot-devtools'),
    hasJpa: [...dependencyIds].some((id) => id === 'spring-boot-starter-data-jpa' || id === 'spring-boot-starter-jdbc' || id === 'hibernate-core'),
    hasSecurity: [...dependencyIds].some((id) => id === 'spring-boot-starter-security' || id === 'spring-security-config'),
    hasFlyway: [...dependencyIds].some((id) => id === 'flyway-core'),
    hasLiquibase: [...dependencyIds].some((id) => id === 'liquibase-core'),
    hasSpringdoc: [...dependencyIds].some((id) => id === 'springdoc-openapi-starter-webmvc-ui' || id === 'springdoc-openapi-ui'),
    hasValidation: [...dependencyIds].some((id) => id === 'spring-boot-starter-validation'),
    fs: { exists: (rel) => fs.existsSync(path.join(root, rel)) },
  };
}
