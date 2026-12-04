/**
 * docker-compose and Kubernetes manifest readers.
 *
 * Both formats influence the effective configuration: a compose service can
 * export `SPRING_*` variables or point at an env file, and a ConfigMap can set
 * them in a cluster. Bootgrade reads those names so a rule does not flag a
 * value that the deployment already overrides.
 */
import { parseYaml } from './yaml.js';
import { tokenize } from './args.js';

export function mapGet(node, key) {
  if (!node || node.type !== 'map') return null;
  const entry = node.entries.find((candidate) => candidate.key === key);
  return entry ? { node: entry.node, line: entry.line } : null;
}

export function mapEntries(node) {
  if (!node || node.type !== 'map') return [];
  return node.entries;
}

export function scalarValue(node) {
  if (!node) return null;
  if (node.type === 'scalar') return node.value === null ? null : String(node.value);
  return null;
}

function seqValues(node) {
  if (!node || node.type !== 'seq') return [];
  return node.items.map((item) => ({ value: scalarValue(item), line: item.line, node: item }));
}

function parseEnvironment(node) {
  const assignments = [];
  if (!node) return assignments;
  if (node.type === 'map') {
    for (const entry of node.entries) {
      const value = scalarValue(entry.node);
      assignments.push({ name: entry.key, value: value ?? '', line: entry.line });
    }
    return assignments;
  }
  for (const item of seqValues(node)) {
    if (item.node?.type === 'map') {
      const name = scalarValue(mapGet(item.node, 'name')?.node);
      if (!name) continue;
      const value = scalarValue(mapGet(item.node, 'value')?.node);
      assignments.push({ name, value: value ?? '', line: item.line });
      continue;
    }
    if (!item.value) continue;
    const index = item.value.indexOf('=');
    if (index === -1) assignments.push({ name: item.value.trim(), value: null, line: item.line });
    else assignments.push({ name: item.value.slice(0, index).trim(), value: item.value.slice(index + 1), line: item.line });
  }
  return assignments;
}

function dependsOnOf(node) {
  if (!node) return [];
  if (node.type === 'seq') return seqValues(node).map((item) => item.value).filter(Boolean);
  return mapEntries(node).map((item) => item.key);
}

/**
 * A compose `command`/`entrypoint` is a string (run through `sh -c`) or a
 * list. Both can carry `-D` and `--key=value` flags, so keep the tokens and
 * the line each came from.
 */
function commandSpec(entry) {
  if (!entry) return null;
  const node = entry.node;
  if (node?.type === 'seq') {
    const items = seqValues(node);
    const argv = items.map((item) => item.value).filter((value) => value !== null);
    if (argv.length === 0) return null;
    return { text: argv.join(' '), argv, form: 'exec', line: items[0].line, keyLine: entry.line };
  }
  const text = scalarValue(node);
  if (text === null || text === '') return null;
  return { text, argv: null, form: 'shell', line: entry.line, keyLine: entry.line };
}

/** The argv a compose service starts with, resolving a shell string to tokens. */
export function serviceArgv(spec) {
  if (!spec) return [];
  return spec.argv ?? tokenize(spec.text);
}

/**
 * @returns {{services: Array<object>, envAssignments: Array<object>, warnings: Array}}
 */
export function parseCompose(text, { file = 'docker-compose.yml' } = {}) {
  const { documents, warnings } = parseYaml(text, { file });
  const services = [];
  const root = documents[0]?.node;
  const servicesNode = mapGet(root, 'services')?.node;
  for (const entry of mapEntries(servicesNode)) {
    const service = entry.node;
    const image = mapGet(service, 'image')?.node;
    const build = mapGet(service, 'build')?.node;
    const portsNode = mapGet(service, 'ports')?.node;
    const environmentNode = mapGet(service, 'environment')?.node;
    const envFileNode = mapGet(service, 'env_file')?.node;
    const deployNode = mapGet(service, 'deploy')?.node;
    const limitsNode = mapGet(mapGet(deployNode, 'resources')?.node, 'limits')?.node;

    const envFiles = [];
    if (envFileNode?.type === 'seq') {
      for (const item of seqValues(envFileNode)) if (item.value) envFiles.push({ path: item.value, line: item.line });
    } else if (scalarValue(envFileNode)) {
      envFiles.push({ path: scalarValue(envFileNode), line: envFileNode.line });
    }

    services.push({
      name: entry.key,
      line: entry.line,
      file,
      image: scalarValue(image),
      build: Boolean(build && build.type !== 'scalar') || Boolean(scalarValue(build)),
      ports: seqValues(portsNode).map((item) => ({ value: item.value, line: item.line })),
      environment: parseEnvironment(environmentNode),
      envFiles,
      healthcheck: Boolean(mapGet(service, 'healthcheck')),
      restart: scalarValue(mapGet(service, 'restart')?.node),
      memoryLimit: scalarValue(mapGet(limitsNode, 'memory')?.node),
      cpuLimit: scalarValue(mapGet(limitsNode, 'cpus')?.node),
      command: scalarValue(mapGet(service, 'command')?.node),
      commandSpec: commandSpec(mapGet(service, 'command')),
      entrypoint: scalarValue(mapGet(service, 'entrypoint')?.node),
      entrypointSpec: commandSpec(mapGet(service, 'entrypoint')),
      dependsOn: dependsOnOf(mapGet(service, 'depends_on')?.node),
    });
  }

  const envAssignments = [];
  for (const service of services) {
    for (const assignment of service.environment) {
      envAssignments.push({ ...assignment, file, source: 'compose', service: service.name });
    }
  }
  return { services, envAssignments, warnings };
}

/**
 * Read `kind: ConfigMap|Secret` data and container `env:` blocks from a
 * manifest. Only names that look like environment variables are collected.
 */
export function parseManifest(text, { file = 'manifest.yaml' } = {}) {
  const { documents, warnings } = parseYaml(text, { file });
  const assignments = [];
  const kinds = [];
  for (const document of documents) {
    const kind = scalarValue(mapGet(document.node, 'kind')?.node);
    if (!kind) continue;
    kinds.push(kind);
    if (kind === 'ConfigMap' || kind === 'Secret') {
      const dataNode = mapGet(document.node, 'data')?.node;
      for (const entry of mapEntries(dataNode)) {
        assignments.push({
          name: entry.key,
          value: scalarValue(entry.node) ?? '',
          file,
          line: entry.line,
          source: 'k8s',
        });
      }
    }
    if (kind === 'Deployment' || kind === 'StatefulSet' || kind === 'CronJob') {
      const spec = mapGet(document.node, 'spec')?.node
        ?? mapGet(mapGet(document.node, 'spec')?.node, 'jobTemplate')?.node;
      const templateSpec = mapGet(mapGet(mapGet(spec, 'template')?.node, 'spec')?.node, 'containers')?.node;
      const containers = templateSpec?.type === 'seq' ? templateSpec.items : [];
      for (const container of containers) {
        for (const assignment of parseEnvironment(mapGet(container, 'env')?.node)) {
          assignments.push({ ...assignment, file, source: 'k8s' });
        }
      }
    }
  }
  return { assignments, kinds, warnings };
}
