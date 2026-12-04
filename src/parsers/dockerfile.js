/**
 * Dockerfile reader.
 *
 * Produces the instructions with their line numbers and a per-stage view, so
 * rules can ask the questions that actually bite in production: which image
 * ships, does the container run as root, does the JVM know about the
 * container memory limit, is there a health check.
 */

function joinContinuations(text) {
  const raw = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const joined = [];
  let buffer = null;
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index];
    if (buffer === null && /^\s*#/.test(line)) continue;
    if (buffer === null && /^\s*$/.test(line)) continue;
    const startLine = buffer === null ? index + 1 : buffer.line;
    const current = buffer === null ? line : `${buffer.text} ${line.trim()}`;
    if (current.replace(/\s+$/, '').endsWith('\\')) {
      buffer = { text: current.replace(/\\\s*$/, ''), line: startLine };
      continue;
    }
    joined.push({ text: current.trim(), line: startLine });
    buffer = null;
  }
  if (buffer) joined.push({ text: buffer.text.trim(), line: buffer.line });
  return joined;
}

function parseJsonArray(value) {
  const text = value.trim();
  if (!text.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    const inner = text.replace(/^\[|\]$/g, '');
    return inner.split(',').map((item) => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
}

function parseEnvPairs(args) {
  const pairs = {};
  const trimmed = args.trim();
  if (!trimmed) return pairs;
  if (trimmed.includes('=')) {
    const pattern = /([\w.-]+)\s*=\s*("([^"]*)"|'([^']*)'|\S+)/g;
    let match;
    while ((match = pattern.exec(trimmed)) !== null) {
      pairs[match[1]] = match[3] ?? match[4] ?? match[2];
    }
    return pairs;
  }
  const spaceIndex = trimmed.search(/\s/);
  if (spaceIndex > 0) pairs[trimmed.slice(0, spaceIndex)] = trimmed.slice(spaceIndex).trim();
  return pairs;
}

export function parseImageReference(reference) {
  if (!reference) return { image: null, tag: null, digest: null };
  if (reference.includes('@')) {
    const [image] = reference.split('@');
    return { image, tag: null, digest: reference.split('@')[1] };
  }
  const withoutPlatform = reference.replace(/^--platform=\S+\s+/, '');
  const lastColon = withoutPlatform.lastIndexOf(':');
  const lastSlash = withoutPlatform.lastIndexOf('/');
  if (lastColon > lastSlash) {
    return { image: withoutPlatform.slice(0, lastColon), tag: withoutPlatform.slice(lastColon + 1), digest: null };
  }
  return { image: withoutPlatform, tag: null, digest: null };
}

export function parseDockerfile(text, { file = 'Dockerfile' } = {}) {
  const instructions = [];
  for (const { text: line, line: lineNumber } of joinContinuations(text)) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*([\s\S]*)$/);
    if (!match) continue;
    instructions.push({ instruction: match[1].toUpperCase(), args: match[2].trim(), line: lineNumber });
  }

  const stages = [];
  let current = null;
  const globalArgs = {};
  for (const item of instructions) {
    if (item.instruction === 'FROM') {
      const parts = item.args.split(/\s+/).filter(Boolean);
      const ref = parseImageReference(parts[0]);
      const aliasIndex = parts.findIndex((part) => part.toUpperCase() === 'AS');
      current = {
        image: ref.image,
        tag: ref.tag,
        digest: ref.digest,
        alias: aliasIndex === -1 ? null : parts[aliasIndex + 1] ?? null,
        fromLine: item.line,
        fromIndex: instructions.indexOf(item),
        instructions: [item],
        user: null,
        userLine: null,
        hasHealthcheck: false,
        healthcheckLine: null,
        entrypointLine: null,
        addLine: null,
        runLine: null,
        lastLine: item.line,
        env: {},
        args: {},
        javaCommand: null,
        jvmFlags: {},
      };
      stages.push(current);
      continue;
    }
    if (!current) continue;
    current.instructions.push(item);
    current.lastLine = item.line;
    switch (item.instruction) {
      case 'USER':
        current.user = item.args.trim();
        current.userLine = item.line;
        break;
      case 'HEALTHCHECK':
        current.hasHealthcheck = !/^\s*NONE/i.test(item.args);
        current.healthcheckLine = item.line;
        break;
      case 'ADD':
        current.addLine = item.line;
        break;
      case 'RUN':
        if (!current.runLine) current.runLine = item.line;
        break;
      case 'ENV':
        Object.assign(current.env, parseEnvPairs(item.args));
        break;
      case 'ARG': {
        const [name, value] = item.args.split('=');
        if (name) current.args[name.trim()] = value === undefined ? null : value.trim().replace(/^["']|["']$/g, '');
        break;
      }
      case 'ENTRYPOINT':
      case 'CMD': {
        const argv = parseJsonArray(item.args);
        const command = argv ? argv.join(' ') : item.args;
        if (/java|jvm|jar/i.test(command)) {
          current.javaCommand = command;
          current.entrypointLine = item.line;
        }
        break;
      }
      default:
        break;
    }
  }

  const finalStage = stages[stages.length - 1] ?? null;
  const command = finalStage?.javaCommand ?? null;
  const envText = finalStage ? Object.entries(finalStage.env).map(([key, value]) => `${key}=${value}`).join(' ') : '';
  const commandText = `${command ?? ''} ${envText}`;

  const jvmFlags = {
    maxRamPercentage: /-XX:MaxRAMPercentage=/.test(commandText),
    maxRAM: /-XX:MaxRAM(?!Percentage)=/.test(commandText),
    xmx: /(^|\s)-Xmx\d/.test(commandText),
    initialRAMPercentage: /-XX:InitialRAMPercentage=/.test(commandText),
    useContainerSupport: /-XX:[-+]UseContainerSupport/.test(commandText),
  };

  const usedInstructions = new Set(instructions.map((item) => item.instruction));
  return {
    file,
    instructions,
    stages,
    finalStage,
    isMultiStage: stages.length > 1,
    baseImage: finalStage?.image ?? null,
    baseTag: finalStage?.tag ?? null,
    user: finalStage?.user ?? null,
    userLine: finalStage?.userLine ?? null,
    healthcheckLine: finalStage?.healthcheckLine ?? null,
    entrypointLine: finalStage?.entrypointLine ?? null,
    addLine: finalStage?.addLine ?? null,
    runLine: finalStage?.runLine ?? null,
    lastLine: finalStage?.lastLine ?? null,
    hasHealthcheck: Boolean(finalStage?.hasHealthcheck),
    javaCommand: command,
    jvmFlags,
    env: finalStage?.env ?? {},
    globalArgs,
    usesAdd: usedInstructions.has('ADD'),
    usesLatest: stages.some((stage) => stage.tag === 'latest' || stage.tag === null),
    runsAsRoot: !finalStage?.user || /^(root|0)(:0)?$/.test(finalStage.user),
  };
}
