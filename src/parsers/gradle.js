/**
 * Gradle build reader (Groovy and Kotlin DSL).
 *
 * Gradle files are programs, not data, so this is a targeted text reader for
 * the constructs that matter when auditing production readiness: the Spring
 * Boot plugin version, the toolchain/java level and the declared dependencies.
 * It reports the fields it could not find rather than inventing them.
 */
import { lineOf } from './pom.js';

function stripLineComments(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n');
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1] ?? match[2] ?? null;
  }
  return null;
}

const DEP_PATTERN = /(?:^|\s)(implementation|api|runtimeOnly|compileOnly|testImplementation|testRuntimeOnly|annotationProcessor|developmentOnly|kapt|compileOnlyApi)\s*[(\s]\s*(?:platform\()?\s*['"]([^'"]+)['"]/g;

export function parseGradle(text, { file = 'build.gradle' } = {}) {
  const source = stripLineComments(text);
  const dependencyMatches = [...source.matchAll(DEP_PATTERN)].map((match) => {
    const notation = match[2];
    const parts = notation.split(':');
    return {
      configuration: match[1],
      notation,
      groupId: parts[0] ?? null,
      artifactId: parts[1] ?? null,
      version: parts[2] ?? null,
      line: lineOf(text, notation),
    };
  });

  const bootVersion = firstMatch(source, [
    /id\s*\(?\s*['"]org\.springframework\.boot['"]\s*\)?\s*version\s*['"]([^'"]+)['"]/,
    /springBootVersion\s*=\s*['"]([^'"]+)['"]/,
    /spring-boot-gradle-plugin:([0-9][^'"\s)]*)/,
  ]);

  const javaVersion = firstMatch(source, [
    /languageVersion\s*=\s*JavaLanguageVersion\.of\(\s*(\d+)\s*\)/,
    /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/,
    /(?:sourceCompatibility|targetCompatibility)\s*=\s*(?:JavaVersion\.VERSION_)?['"]?(\d+)['"]?/,
    /JavaVersion\.VERSION_(\d+)/,
    /jvmToolchain\(\s*(\d+)\s*\)/,
    /jvmTarget\s*=\s*['"]?(\d+)['"]?/,
  ]);

  const hasBootPlugin = /org\.springframework\.boot/.test(source);
  const hasActuator = dependencyMatches.some((dep) => dep.artifactId === 'spring-boot-starter-actuator');

  return {
    file,
    bootVersion,
    javaVersion,
    hasBootPlugin,
    hasActuator,
    dependencies: dependencyMatches,
    managed: new Set(),
    modules: [],
  };
}
