/**
 * Command-line reader.
 *
 * Spring Boot reads configuration from two places that look like command
 * lines, and both sit above every file and every environment variable:
 *
 *   - JVM system properties: `java -Dspring.datasource.url=... -jar app.jar`
 *   - application arguments: `java -jar app.jar --spring.profiles.active=prod`
 *
 * Those flags are usually written somewhere other than a shell: in a
 * Dockerfile `ENTRYPOINT`/`CMD`, in a compose `command`/`entrypoint`, or in
 * `JAVA_TOOL_OPTIONS`. This module turns that text back into the property
 * assignments the process will run with, so the precedence engine can place
 * them where Spring puts them.
 *
 * The split matters: `-D` only counts before `-jar` (after it the JVM hands
 * the token to the application, where Spring ignores it), and `--key=value`
 * only counts after the jar or main class (before it, it is a JVM launcher
 * option such as `--enable-preview`).
 */

/** Tokens that belong to the JVM launcher, not to the application. */
const LAUNCHER_OPTIONS = new Set([
  '--enable-preview', '--enable-native-access', '--add-opens', '--add-exports',
  '--add-modules', '--add-reads', '--module-path', '--upgrade-module-path',
  '--limit-modules', '--patch-module', '--describe-module', '--list-modules',
  '--source', '--release', '--class-path', '--module', '--dry-run', '--version',
  '--show-version', '--help', '-p', '-cp', '-classpath', '-m', '-jar', '-X',
]);

/** True when a shell expansion makes the value unknowable before runtime. */
export function isShellExpression(text) {
  const value = String(text ?? '');
  return /\$\(|`/.test(value);
}

/**
 * Split a shell-ish command line into tokens, honouring quotes and escapes.
 * Exec-form arrays skip this, but `ENTRYPOINT java -jar app.jar` and a compose
 * `command: java -jar app.jar` are strings.
 */
export function tokenize(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  const input = String(text ?? '');
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) { quote = null; continue; }
      if (char === '\\' && quote === '"' && index + 1 < input.length) {
        current += input[index + 1];
        index += 1;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; started = true; continue; }
    if (/\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    if (char === '\\' && index + 1 < input.length) {
      current += input[index + 1];
      index += 1;
      started = true;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** `-Dkey=value` / `-Dkey` (which sets an empty value) from a token list. */
export function readSystemProperties(tokens, offset = 0) {
  const properties = [];
  tokens.forEach((token, index) => {
    if (typeof token !== 'string' || !/^-D\S/.test(token)) return;
    const body = token.slice(2);
    const equals = body.indexOf('=');
    const name = (equals === -1 ? body : body.slice(0, equals)).trim();
    if (!name) return;
    properties.push({
      name,
      value: equals === -1 ? '' : body.slice(equals + 1),
      raw: token,
      hasValue: equals !== -1,
      index: offset + index,
    });
  });
  return properties;
}

/**
 * `--key=value`, `--key value` and bare `--key`.
 *
 * Spring itself only binds the `=` form; a space-separated value is a
 * non-option argument to it. Bootgrade reads both, because that is what the
 * person who wrote the command meant, and marks the space form so the report
 * can be precise about it.
 */
export function readApplicationArguments(tokens, { allowBareKey = () => true, offset = 0 } = {}) {
  const args = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== 'string') continue;
    if (!token.startsWith('--') || token === '--') continue;
    const body = token.slice(2);
    if (!body) continue;
    const equals = body.indexOf('=');
    if (equals !== -1) {
      const name = body.slice(0, equals).trim();
      if (!name) continue;
      args.push({ name, value: body.slice(equals + 1), raw: token, valueSource: 'inline', index: offset + index });
      continue;
    }
    const name = body.trim();
    if (!name) continue;
    const next = tokens[index + 1];
    if (next !== undefined && !String(next).startsWith('-')) {
      args.push({ name, value: String(next), raw: `${token} ${next}`, valueSource: 'next', index: offset + index });
      index += 1;
      continue;
    }
    if (!allowBareKey(name)) continue;
    args.push({ name, value: '', raw: token, valueSource: 'flag', index: offset + index });
  }
  return args;
}

function executableIndex(tokens) {
  const index = tokens.findIndex((token) => /(^|\/)(java|javaw|jshell)$/i.test(token));
  return index === -1 ? 0 : index;
}

/**
 * Unwrap `sh -c "exec java ... "`, which several base-image templates use to
 * expand `$JAVA_OPTS` before starting the JVM. The script string is tokenized
 * again, so a `$JAVA_OPTS` in it still surfaces as an unreadable token.
 */
function unwrapShell(argv) {
  const shellIndex = argv.findIndex((token) => /(^|\/)(sh|bash|ash|dash|zsh)$/.test(token));
  if (shellIndex === -1) return null;
  const after = argv.slice(shellIndex + 1);
  const commandIndex = after.findIndex((token) => /^-[a-z]*c$/.test(token));
  if (commandIndex === -1) return null;
  const script = after[commandIndex + 1];
  if (!script) return null;
  const tokens = tokenize(script).filter((token) => token !== 'exec');
  if (tokens.length === 0) return null;
  if (!tokens.some((token) => /(^|\/)(java|javaw|jshell)$/i.test(token)) && !/\.jar$/i.test(tokens.join(' '))) return null;
  return tokens;
}

function mainClassIndex(tokens, from) {
  const CLASS_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/;
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.startsWith('-')) continue;
    if (/\.jar$/i.test(token)) return { jar: index };
    // A fully qualified class name such as com.example.ShopApplication.
    if (CLASS_NAME.test(token)) return { main: index };
  }
  return {};
}

/**
 * Split one java command into the JVM part and the application part.
 *
 * @param {string|string[]} command Exec-form argv or a shell-style command line.
 */
export function splitJavaCommand(command) {
  const argv = Array.isArray(command) ? command.map((token) => String(token)) : tokenize(command);
  const exec = executableIndex(argv);
  const rest = argv.slice(exec + 1);
  const base = exec + 1;

  const jarIndex = rest.findIndex((token) => /^-jar$/.test(token));
  if (jarIndex !== -1) {
    return {
      argv,
      jvmTokens: rest.slice(0, jarIndex),
      jvmOffset: base,
      appTokens: rest.slice(jarIndex + 2),
      appOffset: base + jarIndex + 2,
      jar: rest[jarIndex + 1] ?? null,
      mainClass: null,
    };
  }

  const located = mainClassIndex(rest, 0);
  if (located.jar !== undefined) {
    return {
      argv,
      jvmTokens: rest.slice(0, located.jar),
      jvmOffset: base,
      appTokens: rest.slice(located.jar + 1),
      appOffset: base + located.jar + 1,
      jar: rest[located.jar],
      mainClass: null,
    };
  }
  if (located.main !== undefined) {
    return {
      argv,
      jvmTokens: rest.slice(0, located.main),
      jvmOffset: base,
      appTokens: rest.slice(located.main + 1),
      appOffset: base + located.main + 1,
      jar: null,
      mainClass: rest[located.main],
    };
  }
  return { argv, jvmTokens: rest, jvmOffset: base, appTokens: [], appOffset: base, jar: null, mainClass: null };
}

/**
 * @param {string|string[]} command
 * @param {{file?: string, line?: number|null, layer?: string, origin?: string}} [meta]
 * @returns {{
 *   argv: string[],
 *   jar: string|null,
 *   systemProperties: Array<{name: string, value: string, raw: string, file: string, line: number|null, layer: string, origin: string|null}>,
 *   applicationArguments: Array<{name: string, value: string, raw: string, file: string, line: number|null, layer: string, origin: string|null}>,
 *   unreadable: string[],
 * }}
 */
export function parseJavaCommand(command, { file = null, line = null, origin = null, layer = null } = {}) {
  const rawArgv = Array.isArray(command) ? command.map((token) => String(token)) : tokenize(command);
  const split = splitJavaCommand(unwrapShell(rawArgv) ?? rawArgv);
  const meta = { file, line, origin };
  const systemProperties = readSystemProperties(split.jvmTokens, split.jvmOffset).map((property) => ({
    ...property,
    ...meta,
    layer: layer ?? 'system-property',
  }));
  const applicationArguments = readApplicationArguments(split.appTokens, { offset: split.appOffset }).map((argument) => ({
    ...argument,
    ...meta,
    layer: layer ?? 'command-line',
  }));

  // A token we cannot expand (`${JAVA_OPTS}`, `$EXTRA_ARGS`) may itself carry
  // any flag. Say so instead of pretending the command has no options.
  // A token that is nothing but a shell reference (`${JAVA_OPTS}`,
  // `$EXTRA_ARGS`) expands to an unknown number of flags. Say so instead of
  // pretending the command has no options. A `-Dkey=${VAR}` token is different:
  // the name is known, only the value is resolved later.
  const unreadable = [...split.jvmTokens, ...split.appTokens].filter((token) => /^\$\{[^}]+\}$|^\$[A-Za-z_]\w*$/.test(String(token)));
  return {
    argv: split.argv,
    jar: split.jar,
    mainClass: split.mainClass,
    jvmOffset: split.jvmOffset,
    appOffset: split.appOffset,
    systemProperties,
    applicationArguments,
    unreadable,
  };
}

/** `-D` flags from a JAVA_TOOL_OPTIONS / JDK_JAVA_OPTIONS / _JAVA_OPTIONS value. */
export function readToolOptions(text, { file = null, line = null, origin = null } = {}) {
  const tokens = tokenize(text);
  const properties = readSystemProperties(tokens).map((property) => ({
    ...property,
    file,
    line,
    origin,
    layer: 'system-property',
  }));
  const unreadable = tokens.filter((token) => /^\$\{[^}]+\}$|^\$[A-Za-z_]\w*$/.test(String(token)));
  return { tokens, systemProperties: properties, unreadable };
}

/** The environment variables whose value the JVM turns into system properties. */
export const TOOL_OPTION_VARIABLES = new Set(['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'JAVA_OPTS', 'JVM_OPTS']);
