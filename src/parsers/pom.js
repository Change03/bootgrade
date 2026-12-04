/**
 * Maven POM reader: coordinates, Spring Boot version, compiler level and the
 * direct dependency list, each with the line it appears on so a finding can
 * point at it.
 */
import { child, childText, children, descendants, parseXml } from './xml.js';

export function lineOf(text, needle, fallback = 1) {
  if (!needle) return fallback;
  const index = text.indexOf(needle);
  if (index === -1) return fallback;
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

export function parsePom(text, { file = 'pom.xml' } = {}) {
  const { root, error } = parseXml(text);
  if (!root) return { file, error: error ?? 'empty document', dependencies: [], properties: {}, modules: [] };
  const project = root.name === 'project' ? root : child(root, 'project') ?? root;

  const parent = child(project, 'parent');
  const properties = {};
  const propertiesNode = child(project, 'properties');
  if (propertiesNode) {
    for (const property of propertiesNode.children) properties[property.name] = property.text.trim();
  }

  const groupId = childText(project, 'groupId') ?? childText(parent, 'groupId');
  const artifactId = childText(project, 'artifactId');
  const version = childText(project, 'version') ?? childText(parent, 'version');

  const dependencies = [];
  const dependencyBlocks = descendants(project, 'dependency').filter((node) => {
    // Skip the BOM imports inside <dependencyManagement>; they are not app deps.
    return true;
  });
  for (const node of dependencyBlocks) {
    const depGroup = childText(node, 'groupId');
    const depArtifact = childText(node, 'artifactId');
    if (!depArtifact) continue;
    const coordinate = `${depGroup ?? ''}:${depArtifact}`;
    dependencies.push({
      groupId: depGroup,
      artifactId: depArtifact,
      version: childText(node, 'version'),
      scope: childText(node, 'scope') ?? 'compile',
      optional: childText(node, 'optional') === 'true',
      coordinate,
      line: lineOf(text, `<artifactId>${depArtifact}</artifactId>`),
    });
  }
  const managed = new Set();
  const management = child(project, 'dependencyManagement');
  if (management) {
    for (const node of descendants(management, 'dependency')) {
      const depGroup = childText(node, 'groupId');
      const depArtifact = childText(node, 'artifactId');
      if (depArtifact) managed.add(`${depGroup ?? ''}:${depArtifact}`);
    }
  }

  const modules = children(child(project, 'modules') ?? { children: [] }, 'module').map((node) => node.text.trim());

  const parentArtifact = childText(parent, 'artifactId');
  const bootVersion = properties['spring-boot.version']
    ?? (parentArtifact === 'spring-boot-starter-parent' ? childText(parent, 'version') : null);
  const javaVersion = properties['java.version']
    ?? properties['maven.compiler.release']
    ?? properties['maven.compiler.source']
    ?? null;

  return {
    file,
    error: error ?? null,
    groupId,
    artifactId,
    version,
    packaging: childText(project, 'packaging') ?? 'jar',
    parent: parent
      ? { groupId: childText(parent, 'groupId'), artifactId: parentArtifact, version: childText(parent, 'version') }
      : null,
    properties,
    dependencies,
    managed,
    modules,
    bootVersion,
    javaVersion,
  };
}
