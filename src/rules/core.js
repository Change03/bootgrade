/**
 * The free rule pack.
 *
 * These are the checks that catch the failures people hit first. The Pro build
 * adds 36 more rules across containers, the JVM, Kubernetes and source code,
 * plus the HTML/Markdown/SARIF reports, baselines, fix packs and `init`.
 */
import { entropy, isPlaceholder } from '../util.js';
import { configFinding, defineConfigRule, finding, isTrue, javaFinding, missingConfigFinding } from './helpers.js';

const ACTUATOR_EXPOSURE = 'management.endpoints.web.exposure.include';

const SECRET_KEY = /(password|passwd|secret|token|api[-_.]?key|access[-_.]?key|private[-_.]?key|credential)/i;

const PLACEHOLDER = /^(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^>]+>|changeme|change-me|replace.*|example.*|.*(?:YOUR|MY)_[A-Z_]+.*|x{4,}|\*{3,})$/i;

const actuatorWildcard = defineConfigRule({
  id: 'BG101',
  title: 'Actuator exposes every endpoint',
  severity: 'critical',
  category: 'security',
  tier: 'core',
  why: '`include: "*"` turns on env, heapdump, threaddump, loggers and shutdown. On a reachable port that is remote configuration read/write and a memory dump of your process.',
  refs: ['https://docs.spring.io/spring-boot/reference/actuator/endpoints.html'],
  key: ACTUATOR_EXPOSURE,
  test: (value) => asList(value).includes('*'),
  message: () => 'Actuator exposes all endpoints (`*`), including env, heapdump, threaddump and shutdown.',
  fix: `management:
  endpoints:
    web:
      exposure:
        include: health,info,metrics,prometheus   # never "*"
    access:
      default: none
  endpoint:
    env:
      enabled: false
    heapdump:
      enabled: false`,
});

const stackTrace = defineConfigRule({
  id: 'BG105',
  title: 'Error responses include stack traces',
  severity: 'high',
  category: 'security',
  tier: 'core',
  why: 'A stack trace names your classes, libraries and often absolute paths, and hands an attacker a map of the application.',
  refs: ['https://docs.spring.io/spring-boot/reference/web/servlet.html#web.servlet.spring-mvc.error-handling'],
  key: 'server.error.include-stacktrace',
  test: (value) => ['always', 'on_param', 'on-trace-param'].includes(String(value).toLowerCase()),
  message: (value) => `Errors include stack traces (\`include-stacktrace: ${value}\`).`,
  fix: `server:
  error:
    include-stacktrace: never
    include-message: never
    include-binding-errors: never`,
});

const h2Console = defineConfigRule({
  id: 'BG108',
  title: 'H2 console is enabled',
  severity: 'high',
  category: 'security',
  tier: 'core',
  why: 'The H2 web console accepts SQL from a browser. It has no place in a deployed service and is a direct path to the database.',
  key: 'spring.h2.console.enabled',
  test: (value) => isTrue(value),
  message: () => 'The H2 web console is enabled in this profile.',
  fix: `spring:
  h2:
    console:
      enabled: false   # or remove the h2 dependency from runtime scope`,
});

const plaintextSecret = {
  id: 'BG112',
  title: 'A credential is committed in configuration',
  severity: 'critical',
  category: 'security',
  tier: 'core',
  why: 'A literal password or token in application.yml is in git history forever, in every clone and every CI log. Rotating it is the only fix; referencing an env var prevents the next one.',
  refs: ['https://12factor.net/config'],
  fix: `# application.yml
spring:
  datasource:
    password: \${DB_PASSWORD}

# deploy time
DB_PASSWORD=<from your secret manager>`,
  check(ctx) {
    const findings = [];
    const reported = new Set();
    for (const entry of ctx.config.entries.values()) {
      if (entry.layer === 'k8s' || entry.layer === 'env') continue; // deployment secrets, not repo config
      if (!SECRET_KEY.test(entry.path)) continue;
      const value = Array.isArray(entry.value) ? entry.value.join(',') : entry.value;
      if (!value || String(value).trim() === '') continue;
      if (PLACEHOLDER.test(String(value).trim())) continue;
      if (String(value).length < 4) continue;
      reported.add(`${entry.file}:${entry.key}`);
      findings.push(configFinding(ctx, entry, `Literal credential in \`${entry.path}\` (${entry.file}:${entry.line}).`, {
        evidence: `${entry.path}: ${'*'.repeat(Math.min(12, String(value).length))} (${String(value).length} chars)`,
        fix: plaintextSecret.fix,
      }));
    }
    // A password for a database or cache service is not the application's
    // configuration, so it never reaches the resolved model — but it is still
    // committed to the repository, and that is worth a finding.
    for (const service of ctx.services ?? []) {
      for (const assignment of service.environment ?? []) {
        if (!SECRET_KEY.test(assignment.name)) continue;
        const key = normalizeKey(assignment.name);
        if (reported.has(`${service.file}:${key}`)) continue;
        const value = String(assignment.value ?? '');
        if (value.trim() === '' || PLACEHOLDER.test(value.trim()) || value.length < 4) continue;
        reported.add(`${service.file}:${key}`);
        findings.push(finding({
          file: service.file,
          line: assignment.line,
          anchor: key,
          message: `Literal credential in compose service \`${service.name}\` (${service.file}:${assignment.line}).`,
          evidence: `${assignment.name}: ${'*'.repeat(Math.min(12, value.length))} (${value.length} chars)`,
          fix: plaintextSecret.fix,
        }));
      }
    }
    return findings;
  },
};

const ddlAuto = defineConfigRule({
  id: 'BG121',
  title: 'Hibernate manages the production schema',
  severity: 'critical',
  category: 'database',
  tier: 'core',
  why: '`ddl-auto: update` (or create/create-drop) lets Hibernate alter tables at startup. It drops columns it does not know, adds no migrations to review, and takes a lock while it introspects. Production schema changes belong in Flyway or Liquibase.',
  refs: ['https://docs.spring.io/spring-boot/how-to/data-initialization.html'],
  key: 'spring.jpa.hibernate.ddl-auto',
  test: (value) => ['create', 'create-drop', 'update'].includes(String(value).toLowerCase()),
  message: (value) => `Hibernate runs \`ddl-auto: ${value}\` for this profile.`,
  fix: `spring:
  jpa:
    hibernate:
      ddl-auto: validate   # let Flyway/Liquibase own the schema`,
});

const showSql = defineConfigRule({
  id: 'BG123',
  title: 'SQL is logged on every statement',
  severity: 'medium',
  category: 'database',
  tier: 'core',
  why: '`show-sql` prints every statement to stdout, bypassing your logging pipeline and writing parameters at scale. It also hides N+1 queries instead of surfacing them as metrics.',
  key: 'spring.jpa.show-sql',
  test: (value) => isTrue(value),
  message: () => 'Every SQL statement is printed to the console.',
  fix: `spring:
  jpa:
    show-sql: false

logging:
  level:
    org.hibernate.SQL: info`,
});

const openInView = {
  id: 'BG124',
  title: 'Open Session in View is enabled',
  severity: 'medium',
  category: 'database',
  tier: 'core',
  why: 'OSIV keeps the Hibernate session open for the whole request, so a lazy load in the view layer silently issues queries after the transaction ended. It also holds a connection longer than needed, which shows up as pool exhaustion under load.',
  refs: ['https://docs.spring.io/spring-boot/reference/data/sql.html#data.sql.jpa-and-spring-data'],
  key: 'spring.jpa.open-in-view',
  fix: `spring:
  jpa:
    open-in-view: false`,
  check(ctx) {
    if (!ctx.hasJpa) return [];
    const entry = ctx.config.get('spring.jpa.open-in-view');
    if (entry && !isTrue(entry.value)) return [];
    if (entry) return [configFinding(ctx, entry, 'Open Session in View is explicitly enabled.', { fix: openInView.fix })];
    if (!ctx.config.get('spring.datasource.url')) return [];
    return [missingConfigFinding(ctx, 'spring.jpa.open-in-view',
      'Open Session in View is on by default and not disabled.', {
        evidence: 'spring.jpa.open-in-view: not set (defaults to true)',
        fix: openInView.fix,
      })];
  },
};

const gracefulShutdown = defineConfigRule({
  id: 'BG131',
  title: 'Shutdown is not graceful',
  severity: 'medium',
  category: 'runtime',
  tier: 'core',
  why: 'Without graceful shutdown the JVM exits while requests are in flight. Every rolling deploy then returns a burst of 502s for traffic that was already accepted.',
  refs: ['https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html'],
  key: 'server.shutdown',
  test: (value) => String(value).toLowerCase() !== 'graceful',
  message: (value) => `\`server.shutdown: ${value}\` — in-flight requests are cut on stop.`,
  fix: `server:
  shutdown: graceful

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s`,
});

const actuatorMissing = {
  id: 'BG135',
  title: 'No health endpoint dependency',
  severity: 'medium',
  category: 'observability',
  tier: 'core',
  why: 'Without actuator there is no liveness/readiness signal for Docker, Kubernetes or a load balancer, and no metric to alert on. The orchestrator can only guess whether the process is healthy.',
  refs: ['https://docs.spring.io/spring-boot/reference/actuator/index.html'],
  fix: `<!-- pom.xml -->
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>`,
  check(ctx) {
    if (ctx.hasActuator) return [];
    const buildFile = ctx.pom?.file ?? ctx.gradles[0]?.file;
    if (!buildFile) return [];
    return [finding({
      file: buildFile,
      line: null,
      anchor: 'spring-boot-starter-actuator',
      message: 'The project has no spring-boot-starter-actuator dependency.',
      evidence: 'no health, metrics or info endpoint is exposed',
      fix: actuatorMissing.fix,
    })];
  },
};

const runsAsRoot = {
  id: 'BG151',
  title: 'The container runs as root',
  severity: 'high',
  category: 'docker',
  tier: 'core',
  why: 'Root inside the container is root on the mounted volumes and, with a kernel or runtime escape, root on the node. A non-root user costs one instruction.',
  fix: `RUN addgroup --system app && adduser --system --ingroup app app
USER app`,
  check(ctx) {
    const findings = [];
    for (const dockerfile of ctx.dockerfiles) {
      if (!dockerfile.runsAsRoot) continue;
      findings.push(dockerfileFinding(
        dockerfile,
        'user',
        dockerfile.user ? `The final stage runs as \`${dockerfile.user}\`.` : 'The final stage never sets USER, so the process runs as root.',
        dockerfile.user ?? 'no USER instruction in the final stage',
        runsAsRoot.fix,
        dockerfile.userLine ?? dockerfile.lastLine,
      ));
    }
    return findings;
  },
};

const hardcodedSecret = {
  id: 'BG201',
  title: 'A credential is hardcoded in Java source',
  severity: 'critical',
  category: 'code',
  tier: 'core',
  why: 'A literal in source is compiled into the jar and stays in git history. Anyone with the artifact has the credential, and rotating it means a code change and a deploy.',
  fix: `@Value("\${app.jwt.secret}")
private String jwtSecret;

// or
private final String apiKey;

public Client(@Value("\${app.api-key}") String apiKey) {
  this.apiKey = apiKey;
}`,
  check(ctx) {
    const findings = [];
    for (const file of ctx.javaFiles) {
      for (const literal of file.strings) {
        const value = literal.value.trim();
        if (value.length < 8 || value.includes('${') || isPlaceholder(value)) continue;
        if (/\s/.test(value)) continue;
        if (entropy(value) < 2.6) continue;
        const before = file.code.slice(Math.max(0, literal.offset - 160), literal.offset);
        const assignment = before.match(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/);
        if (!assignment) continue;
        const variable = assignment[1];
        if (!SECRET_NAME.test(variable)) continue;
        findings.push(javaFinding(file, literal.offset, `${variable}`, `\`${variable}\` is assigned a literal credential.`, {
          evidence: `${variable} = "${'*'.repeat(Math.min(10, value.length))}" (${value.length} chars)`,
          fix: hardcodedSecret.fix,
        }));
      }
    }
    return findings;
  },
};

const permitAll = {
  id: 'BG203',
  title: 'Every request is permitted',
  severity: 'critical',
  category: 'code',
  tier: 'core',
  why: '`anyRequest().permitAll()` (or `requestMatchers("/**").permitAll()`) removes authentication from the whole application, including endpoints added later. It is the single most common way a Spring Security config loses its protection.',
  refs: ['https://docs.spring.io/spring-security/reference/servlet/authorization/authorize-http-requests.html'],
  fix: `http
    .authorizeHttpRequests(auth -> auth
        .requestMatchers("/actuator/health/**").permitAll()
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated());`,
  check(ctx) {
    const findings = [];
    const patterns = [
      /anyRequest\s*\(\s*\)\s*\.\s*permitAll\s*\(\s*\)/g,
      /(?:requestMatchers|antMatchers|mvcMatchers)\s*\(\s*"(?:\/\*\*|\/)"\s*\)\s*\.\s*permitAll\s*\(\s*\)/g,
    ];
    for (const file of ctx.javaFiles) {
      for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(file.plain)) !== null) {
          findings.push(javaFinding(file, match.index, 'permit-all', 'A security rule permits every request.', {
            evidence: match[0].replace(/\s+/g, ' ').trim(),
            fix: permitAll.fix,
          }));
        }
      }
    }
    return findings;
  },
};

const consoleOutput = {
  id: 'BG206',
  title: 'The code writes to the console',
  severity: 'medium',
  category: 'code',
  tier: 'core',
  why: 'System.out and printStackTrace bypass your logger: no levels, no correlation id, no JSON, no way to turn it off in production.',
  fix: `private static final Logger log = LoggerFactory.getLogger(OrderService.class);

log.warn("Retrying payment for order {}", orderId, ex);`,
  check(ctx) {
    const findings = [];
    for (const file of ctx.javaFiles) {
      const pattern = /(System\.(?:out|err)\.print\w*\s*\(|\.printStackTrace\s*\(\s*\))/g;
      let match;
      while ((match = pattern.exec(file.code)) !== null) {
        findings.push(javaFinding(file, match.index, 'console-output', 'Output goes to stdout/stderr instead of the logger.', {
          evidence: match[1],
          fix: consoleOutput.fix,
        }));
      }
    }
    return findings;
  },
};

const springBoot2 = {
  id: 'BG301',
  title: 'Spring Boot 2.x is out of support',
  severity: 'high',
  category: 'project',
  tier: 'core',
  why: 'Open source support for Spring Boot 2.7 ended in November 2023. There are no more public security fixes, and the 3.x line changed the namespace (javax → jakarta), so every month of delay makes the migration larger.',
  refs: ['https://spring.io/projects/spring-boot#support'],
  fix: `<!-- pom.xml -->
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>3.5.6</version>
</parent>`,
  check(ctx) {
    const major = majorOf(ctx.bootVersion);
    if (major === null || major >= 3) return [];
    return [finding({
      file: ctx.pom?.file ?? ctx.gradles[0]?.file ?? 'pom.xml',
      line: null,
      anchor: `boot:${ctx.bootVersion}`,
      message: `Spring Boot ${ctx.bootVersion} is past its open-source support window.`,
      evidence: `spring-boot ${ctx.bootVersion}`,
      fix: springBoot2.fix,
    })];
  },
};

export const coreRules = [actuatorWildcard, stackTrace, h2Console, plaintextSecret, ddlAuto, showSql, openInView, gracefulShutdown, actuatorMissing, runsAsRoot, hardcodedSecret, permitAll, consoleOutput, springBoot2];
