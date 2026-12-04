# The Bootgrade guide

Everything below is about one question: **is this Spring Boot application safe to deploy with the configuration it has right now?**

Version 1.1.0 · 58 rules · Node 18+ · runs offline

---

## 1. Why configuration, not code

A Spring Boot service has three sources of failure that a test suite cannot see:

1. **A value that is not what you think.** `application.yml` says one thing, `application-prod.yml` says another, the deployment sets a third, and the jar that runs uses the fourth.
2. **A default that is wrong for production.** Spring Boot's defaults are chosen to make development pleasant: Open Session in View on, Hibernate free to touch the schema, actuator exposing what you ask for, shutdown immediate.
3. **A security surface nobody chose.** CORS wildcards, `permitAll`, `/actuator/env`, stack traces in error bodies.

A linter that reads one file at a time finds some of this. It also reports `ddl-auto: update` in a base file that is overridden to `validate` in production — and after the third false positive, the team turns the linter off.

Bootgrade is built around that observation.

---

## 2. The effective configuration model

Spring Boot resolves configuration in layers. Later layers win:

| Order | Source | Example |
| --- | --- | --- |
| 1 | base files | `application.yml`, `application.properties` |
| 2 | profile documents | `#---` with `spring.config.activate.on-profile: prod` |
| 3 | profile files | `application-prod.yml` |
| 4 | image environment | `ENV SPRING_JPA_SHOW_SQL=false` in the Dockerfile |
| 5 | env files | `.env`, compose `env_file` |
| 6 | compose environment | `environment:` on the application service |
| 7 | orchestration environment | ConfigMap, Secret, container `env:` |
| 8 | JVM system properties | `-Dspring.datasource.url=...` in `ENTRYPOINT`/`CMD`, a compose `command`, or `JAVA_TOOL_OPTIONS` |
| 9 | command-line arguments | `--spring.profiles.active=prod` in the same places |

Within one layer, Bootgrade loads `application.properties` before `application.yml`, so YAML wins when both exist in the same directory — matching Spring's own file extension order.

Environment variables are mapped back to property names the way relaxed binding does it:

```
SPRING_JPA_HIBERNATE_DDL_AUTO  →  spring.jpa.hibernate.ddl-auto
MANAGEMENT_ENDPOINTS_WEB_EXPOSURE_INCLUDE  →  management.endpoints.web.exposure.include
```

The same transformation makes `${DB_PASSWORD}` placeholders resolvable when the deployment defines `DB_PASSWORD` — if it does not, the finding says *unresolved* rather than guessing a value.

### Reading the start command

A container does not run your YAML; it runs an argv. Bootgrade reads that argv from the places it is written:

```
FROM eclipse-temurin:21-jre-jammy
ARG PROFILE=prod
ENV SPRING_PROFILES_ACTIVE=${PROFILE} SPRING_JPA_SHOW_SQL=false
ENTRYPOINT ["java", "-Dspring.datasource.hikari.maximum-pool-size=24", "-jar", "/app/app.jar"]
CMD ["--server.tomcat.threads.max=200"]
```

* `ENV` becomes an environment variable (`SPRING_PROFILES_ACTIVE=prod` — the `ARG` default is substituted exactly where the builder substitutes it).
* `-D` before `-jar` becomes a JVM system property. After `-jar` it is an argument to your application, which Spring ignores, so Bootgrade ignores it too.
* everything after the jar (`CMD`, or a compose `command`) is an application argument.
* `JAVA_TOOL_OPTIONS` is read the same way, because the JVM turns its `-D` flags into system properties as well.

A compose `command:` replaces the image's `CMD`, and `entrypoint:` replaces its `ENTRYPOINT`; the replaced flags are dropped rather than mixed in.

### When a value only exists at runtime

```
ENTRYPOINT ["java", "-jar", "/app/app.jar", "--app.feature.mode=${FEATURE_MODE}"]
```

`${FEATURE_MODE}` is set by the operator, not by the repository. Bootgrade does not invent it. If no other source sets `app.feature.mode`, the key is *runtime-only* and value checks skip it; if a config file does set it, the finding reports the committed value and adds that a deploy-time value also sets the key. A token that is nothing but a reference (`${JAVA_OPTS}`) is reported as a warning, because whatever flags it expands to are not part of the resolved configuration.

### What that buys you, concretely

```
application.yml          spring.jpa.show-sql: true
docker-compose.yml       SPRING_JPA_SHOW_SQL: "false"
```

A file-by-file scanner reports "SQL logging is on". Bootgrade reports nothing, because the process that runs will have it off. Flip the compose value to `true` and the finding appears — pointing at `docker-compose.yml:22` and noting that it overrides `application.yml:9`.

That is the whole product in one behaviour.

---

## 3. Reading the report

```
Score 62/100  C  FAIL  (gate: high+)
2 findings at or above "high"
1 critical   2 high   4 medium   5 low   1 info   accepted 3
```

**Score.** Start at 100, subtract 15 per critical, 8 per high, 3 per medium, 1 per low. Accepted (baseline) findings are not subtracted. The score is a conversation starter, not a target; the gate is what CI enforces.

**Grades.** A ≥ 90 · B ≥ 80 · C ≥ 70 · D ≥ 55 · F below.

**Gate.** `--fail-on high` means: any critical or high finding that is not accepted fails the build. Exit code 1.

**Provenance.** Every finding shows `file:line`, the effective value, and — when a later layer replaced an earlier one — what it replaced.

---

## 4. Adopting it without stopping the team

Day one on a real repository produces a wall of findings. Three moves fix that:

```bash
bootgrade init .                  # policy file + CI workflow
bootgrade baseline .              # accept today's findings
git add .bootgrade.yml .bootgrade-baseline.json .github/workflows/bootgrade.yml
```

From then on the gate only sees *new* findings. Fix the accepted ones at your own pace: delete them from the baseline as you go, and the count becomes a burndown chart.

Baseline fingerprints are `rule + file + anchor`, not line numbers, so adding a comment above a setting does not resurrect it. Renaming the file does — that is intentional, it is a new decision.

---

## 5. The rule groups

### Project (BG301–BG303)

Versions that decide whether the rest of the advice applies: Spring Boot 2.x is out of open-source support, Java below 17 cannot move to Boot 3, an unpinned Java level changes with the CI image.

### Security (BG101–BG115)

The actuator surface (`include: "*"`, `env`, `heapdump`, `shutdown`), error payloads that echo stack traces or messages, the H2 console, DevTools on the runtime classpath, cookie flags, OpenAPI docs published by accident, debug logging, a dev profile pinned in the base file — and literal credentials in configuration.

On credentials, Bootgrade never prints the value. It shows the length and a masked placeholder, because a report that leaks the secret is a second incident.

### Database (BG121–BG129)

Who owns the schema. `ddl-auto: update` in production is the single most expensive line in this catalogue; `validate` plus Flyway is the fix. Also: SQL logging, Open Session in View, pool sizing tied to nothing, `spring.sql.init.mode: always` re-running data scripts on every boot.

### Runtime (BG131–BG140)

Graceful shutdown and its timeout, forwarded headers behind a proxy, the missing actuator dependency, JVM memory flags in the container entrypoint (`-XX:MaxRAMPercentage`), `-XX:+ExitOnOutOfMemoryError`, structured logs, servlet connection timeout.

### Containers (BG151–BG160)

Running as root, floating base image tags, single-stage builds that ship Maven, missing HEALTHCHECK, `ADD`, a database port published on the host, compose services without restart policies, health checks or memory limits.

### Code (BG201–BG211)

What source reveals: hardcoded credentials, CORS wildcards, `permitAll` on everything, `@Transactional` on a private method (silently ignored by the proxy), an empty `catch`, console output, HTTP clients without timeouts, the removed `WebSecurityConfigurerAdapter`, deprecated matchers, unvalidated request bodies — and `@Value("${x}")` for a property that no configuration source defines, which is a startup failure waiting for the worst possible moment.

The full catalogue with reasons and fixes is in `docs/RULES.md`.

---

## 6. Fix packs

`bootgrade fix` writes one file you can copy from:

1. a hardened `application-{profile}.yml` baseline,
2. a hardened Dockerfile runtime stage,
3. the exact snippet for each current finding.

Bootgrade does not edit your files. A tool that rewrites YAML loses comments, block scalars and key order, and the day it deletes a line someone needed is the day it gets uninstalled. Copy what applies.

---

## 7. Profiles, modules and monorepos

**Profile.** `--profile prod` (or `profile:` in `.bootgrade.yml`). Multiple profiles resolve in order: `--profile prod,eu-prod`. `spring.profiles.group` expansion is followed.

**Multi-module Maven and Gradle.** Every `src/main/resources/application*` is discovered; findings keep the module path. `src/test/resources` is never scanned.

**Monorepos.** Point at the service directory, or run once per service and merge the SARIF files in CI.

**Test-only configuration** is ignored on purpose: `application-test.yml` describes a database you do not deploy.

---

## 8. Limits, stated plainly

* Values behind `${...}` are resolved only from environment sources Bootgrade can read. A secret manager, a Config Server or `spring.config.import` target is not fetched.
* A `-D` or `--` value that comes from an unresolved reference is marked *runtime-only*; a token that is only a reference (`${JAVA_OPTS}`) is a warning, not a guess. Bootgrade reads flags, it does not execute the shell.
* `--key value` is read as `key=value` (the intent). Spring itself binds only `--key=value`.
* Environment on a compose service that is not this application (a `mysql` service's `MYSQL_*`) is not part of the resolved configuration; only a service with a build context, a `java`/`.jar` command, a matching image name, or `SPRING_*` keys counts as the app.
* Java rules are pattern-based over source text. Precision over recall: a helper that wraps `System.out.println` will not be caught.
* Kotlin sources are not scanned yet; configuration rules apply normally.
* YAML anchors, aliases and tags are not expanded. The reader warns instead of guessing.
* Bootgrade reads; it never writes to your project, database or cloud account.

---

## 9. Adding a rule

A rule is a small object. This one takes twenty lines and gets a stable id, a fix and a place in the report:

```js
import { defineConfigRule } from './helpers.js';

export const compressionOff = defineConfigRule({
  id: 'BG199',
  title: 'Response compression is disabled',
  severity: 'low',
  category: 'runtime',
  tier: 'pro',
  why: 'JSON responses over a slow uplink cost bandwidth that gzip would remove.',
  key: 'server.compression.enabled',
  test: (value) => String(value).toLowerCase() !== 'true',
  message: () => 'Response compression is disabled in this profile.',
  fix: 'server:\n  compression:\n    enabled: true',
});
```

Add it to `src/rules/runtime.js`, run `node scripts/gen-rules.mjs`, and the catalogue, the `rules` command and the reporters pick it up.

---

## 10. Command reference

```
bootgrade scan [path]            audit; 0 pass, 1 gate failed, 2 error
  -p, --profile <name>           profile to resolve (default prod)
  -f, --format <name>            pretty | json | markdown | sarif | html
  -o, --out <file>               write instead of printing
      --fail-on <sev>            critical | high | medium | low | none
      --min-score <n>            fail below this score
      --baseline <file>          accept listed fingerprints
      --config <file>            policy file
      --ignore <ids>             comma separated rule ids
      --no-color, --no-fix, -q   output control

bootgrade rules [--json]
bootgrade explain <ID>
bootgrade baseline [path] [--out <file>]
bootgrade fix [path] [--out <file>] [--format html]
bootgrade init [path] [--force]
```

Policy file keys: `profile`, `fail_on`, `min_score`, `ignore`, `severity`, `exclude`.

---

## 11. A short migration checklist

If you take one thing from this guide, take the order:

1. `ddl-auto: validate` + Flyway in the repo. (BG121)
2. Actuator: `include: health,info,metrics,prometheus`, `access.default: none`, management on its own port. (BG101, BG102, BG103)
3. `server.shutdown: graceful` and `spring.lifecycle.timeout-per-shutdown-phase: 20s`. (BG131)
4. `-XX:MaxRAMPercentage=75 -XX:+ExitOnOutOfMemoryError` in the entrypoint, `USER app` in the Dockerfile. (BG137, BG151)
5. `spring.jpa.open-in-view: false` and a deliberate `maximum-pool-size`. (BG124, BG126)
6. `permitAll` only on health, `include-stacktrace: never`, no literal secrets. (BG203, BG105, BG112)

Each of those is a one-line change with a measurable failure it prevents.
