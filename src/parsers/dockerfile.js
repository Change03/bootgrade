/**
 * Dockerfile reader.
 *
 * Produces the instructions with their line numbers and a per-stage view, so
 * rules can ask the questions that actually bite in production: which image
 * ships, does the container run as root, does the JVM know about the
 * container memory limit, is there a health check.
 *
 * It also reads the configuration the image bakes in, because that beats the
 * files in the repository at runtime:
 *
 *   - `ENV SPRING_JPA_SHOW_SQL=false` is an OS environment variable;
 *   - `ENTRYPOINT ["java", "-Dspring.datasource.url=...", "-jar", ...]` and a
 *     `CMD` that appends `--spring.profiles.active=prod` are the two highest
 *     layers Spring Boot reads.
 *
 * `ARG` values are substituted the way the builder does it, so
 * `ARG PROFILE=prod` + `EVN X=${PROFILE}` resolves to `prod`; an argument with
 * no default is left as an unresolved reference and reported as such.
 */
import { parseJavaCommand, readToolOptions, TOOL_OPTION_VARIABLES } from './args.js';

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

/**
 * `ENV a=1 b="two words"` and the legacy `ENV a 1`. Returns one record per
 * assignment so each keeps its line; `raw` is what the Dockerfile says before
 * ARG substitution.
 */
function parseEnvAssignments(args, line) {
  const assignments = [];
  const trimmed = args.trim();
  if (!trimmed) return assignments;
  if (!trimmed.includes('=')) {
    const parts = trimmed.match(/^(\S+)\s+([\s\S]*)$/);
    if (parts) assignments.push({ name: parts[1], raw: parts[2].trim(), line });
    return assignments;
  }
  const pattern = /([\w.-]+)\s*=\s*("([^"]*)"|'([^']*)'|(\S+))/g;
  let match;
  while ((match = pattern.exec(trimmed)) !== null) {
    assignments.push({
      name: match[1],
      raw: match[3] ?? match[4] ?? match[5] ?? '',
      line,
    });
  }
  return assignments;
}

/**
 * Substitute build arguments in an `ENV`/command value, exactly where the
 * builder would: a name with a default becomes that default, anything else is
 * unknown until build time (or runtime) and is reported as unresolved.
 */
export function expandBuildArgs(text, scope = {}) {
  let unresolved = false;
  const used = [];
  const value = String(text ?? '').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, fallback, bare) => {
    const name = braced ?? bare;
    if (Object.prototype.hasOwnProperty.call(scope, name) && scope[name] !== null && scope[name] !== undefined) {
      used.push(name);
      return scope[name];
    }
    if (fallback !== undefined) return fallback;
    unresolved = true;
    used.push(name);
    return match;
  });
  return { value, unresolved, used };
}

function parseArgAssignments(args) {
  const assignments = [];
  for (const part of args.trim().split(/\s+/)) {
    if (!part) continue;
    const equals = part.indexOf('=');
    const name = (equals === -1 ? part : part.slice(0, equals)).trim();
    if (!name) continue;
    assignments.push({
      name,
      value: equals === -1 ? null : part.slice(equals + 1).replace(/^["']|["']$/g, ''),
    });
  }
  return assignments;
}

function commandSpec(args, line) {
  const argv = parseJsonArray(args);
  return {
    text: args.trim(),
    argv: argv ?? null,
    form: argv ? 'exec' : 'shell',
    line,
  };
}

/**
 * The argv a container actually starts with: an exec-form ENTRYPOINT plus the
 * CMD arguments appended to it. A shell-form ENTRYPOINT ignores CMD.
 */
function combinedCommand(entrypoint, cmd) {
  if (entrypoint?.form === 'exec') {
    return {
      argv: [...entrypoint.argv, ...(cmd?.argv ?? [])],
      tokenLines: [
        ...entrypoint.argv.map(() => entrypoint.line),
        ...(cmd?.argv ?? []).map(() => cmd.line),
      ],
      lineOfToken: (index) => (index < entrypoint.argv.length ? entrypoint.line : cmd?.line ?? entrypoint.line),
    };
  }
  if (entrypoint?.argv) {
    return {
      argv: entrypoint.argv,
      tokenLines: entrypoint.argv.map(() => entrypoint.line),
      lineOfToken: () => entrypoint.line,
    };
  }
  if (cmd?.argv) {
    return {
      argv: cmd.argv,
      tokenLines: cmd.argv.map(() => cmd.line),
      lineOfToken: () => cmd.line,
    };
  }
  if (entrypoint?.text) {
    const tokens = entrypoint.text.match(/\S+/g) ?? [];
    return { argv: tokens, tokenLines: tokens.map(() => entrypoint.line), lineOfToken: () => entrypoint.line };
  }
  if (cmd?.text) {
    const tokens = cmd.text.match(/\S+/g) ?? [];
    return { argv: tokens, tokenLines: tokens.map(() => cmd.line), lineOfToken: () => cmd.line };
  }
  return { argv: [], tokenLines: [], lineOfToken: () => null };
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
        envAssignments: [],
        args: {},
        javaCommand: null,
        jvmFlags: {},
        entrypoint: null,
        cmd: null,
        buildArgs: {},
      };
      stages.push(current);
      continue;
    }
    if (item.instruction === 'ARG' && !current) {
      for (const arg of parseArgAssignments(item.args)) globalArgs[arg.name] = arg.value;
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
      case 'ENV': {
        for (const assignment of parseEnvAssignments(item.args, item.line)) {
          const scope = { ...globalArgs, ...current.args };
          const expanded = expandBuildArgs(assignment.raw, scope);
          // An ENV can refer to an earlier ENV in the same stage.
          const resolved = expandBuildArgs(expanded.value, { ...scope, ...current.env });
          current.env[assignment.name] = resolved.value;
          current.envAssignments.push({
            name: assignment.name,
            value: resolved.value,
            raw: assignment.raw,
            file,
            line: assignment.line,
            dynamic: expanded.unresolved || resolved.unresolved,
          });
        }
        break;
      }
      case 'ARG': {
        for (const arg of parseArgAssignments(item.args)) {
          current.args[arg.name] = arg.value;
        }
        break;
      }
      case 'ENTRYPOINT':
        current.entrypoint = commandSpec(item.args, item.line);
        break;
      case 'CMD':
        current.cmd = commandSpec(item.args, item.line);
        break;
      default:
        break;
    }
  }

  // Build-argument substitution in the start command, then the flags.
  for (const stage of stages) {
    const scope = { ...globalArgs, ...stage.args, ...stage.env };
    const command = combinedCommand(stage.entrypoint, stage.cmd);
    const argv = command.argv.map((token) => expandBuildArgs(token, scope));
    const resolvedArgv = argv.map((item) => item.value);
    const joined = resolvedArgv.join(' ');
    const toolOptions = stage.envAssignments
      .filter((assignment) => TOOL_OPTION_VARIABLES.has(assignment.name))
      .flatMap((assignment) => readToolOptions(assignment.value, {
        file,
        line: assignment.line,
        origin: assignment.name,
      }));
    stage.toolOptionProperties = toolOptions
      .flatMap((entry) => entry.systemProperties)
      .map((property) => ({ ...property, line: property.line ?? null }));
    stage.toolOptionUnreadable = toolOptions
      .filter((entry) => entry.unreadable.length > 0)
      .flatMap((entry) => entry.unreadable);
    if (/java|jvm|jar/i.test(joined)) {
      stage.javaCommand = joined;
      const parsed = parseJavaCommand(resolvedArgv, { file });
      stage.parsedCommand = parsed;
      // Which instruction a flag came from matters: a compose `command:`
      // replaces the image's CMD, and a compose `entrypoint:` replaces its
      // ENTRYPOINT. Tag each flag so the scanner can drop the replaced ones.
      const entrypointTokens = stage.entrypoint?.form === 'exec'
        ? stage.entrypoint.argv.length
        : (stage.entrypoint ? command.argv.length : 0);
      const partOf = (index) => (index < entrypointTokens ? 'ENTRYPOINT' : 'CMD');
      // A shell-wrapped command (`sh -c "java ..."`) is re-tokenized, so the
      // token index no longer maps to the instruction that wrote it; every flag
      // of such a command belongs to the instruction that starts it.
      const tokenLine = (index) => (parsed.argv.length === resolvedArgv.length
        ? command.lineOfToken(index)
        : command.lineOfToken(0));
      stage.systemProperties = parsed.systemProperties.map((property) => ({
        ...property,
        part: partOf(property.index),
        line: tokenLine(property.index),
      }));
      stage.applicationArguments = parsed.applicationArguments.map((argument) => ({
        ...argument,
        part: partOf(argument.index),
        line: tokenLine(argument.index),
      }));
      // Tokens that are nothing but a reference (`${JAVA_OPTS}`) hide an unknown
      // set of flags; a `-Dkey=${VAR}` value is read and marked dynamic instead.
      stage.unreadableOptions = [...parsed.unreadable, ...stage.toolOptionUnreadable];
      stage.entrypointLine = stage.entrypoint?.line ?? stage.cmd?.line ?? null;
    } else {
      stage.systemProperties = [];
      stage.applicationArguments = [];
      stage.unreadableOptions = stage.toolOptionUnreadable;
      stage.parsedCommand = null;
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
    envAssignments: finalStage?.envAssignments ?? [],
    systemProperties: finalStage?.systemProperties ?? [],
    applicationArguments: finalStage?.applicationArguments ?? [],
    unreadableOptions: finalStage?.unreadableOptions ?? [],
    entrypoint: finalStage?.entrypoint ?? null,
    cmd: finalStage?.cmd ?? null,
    toolOptions: (finalStage?.toolOptionProperties ?? []),
    globalArgs,
    usesAdd: usedInstructions.has('ADD'),
    usesLatest: stages.some((stage) => stage.tag === 'latest' || stage.tag === null),
    runsAsRoot: !finalStage?.user || /^(root|0)(:0)?$/.test(finalStage.user),
  };
}
