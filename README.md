# bootgrade (free core)

**A production configuration audit for Spring Boot that resolves the effective config first.**

This is the free, MIT-licensed core of [Bootgrade](https://hwmich5.gumroad.com/l/bootgrade): the scanner, the effective-configuration engine and 14 rules. No dependencies, no JVM, no network. Node 18+.

```console
$ node bin/bootgrade.js scan --profile prod

bootgrade 1.1.0  · spring-boot 3.5.6  · java 21  · profile prod
/Users/you/shop-api
3 config files · 41 Java files

  Score 76/100  C  FAIL  (gate: high+)
  2 findings at or above "high"
  2 critical   0 high   1 medium   2 low

CRITICAL (2)
  BG121  Hibernate manages the production schema
        src/main/resources/application-prod.yml:14  spring.jpa.hibernate.ddl-auto: update
  BG112  A credential is committed in configuration
        src/main/resources/application.yml:7  spring.datasource.password: ************ (12 chars)
...
```

![Bootgrade terminal audit](screenshots/slide-1-terminal-1280x800.png)

## The one thing it does differently

It does not scan files. It computes what your application will actually run with for a given profile, then reports that.

```
application.yml            ─┐
application-prod.yml        ├─ merge (profile wins)  ─┐
#--- on-profile documents   │                          ├─ ENV / .env / compose /
Dockerfile ENV              │                          │  ConfigMap  → -D → --
                            ┘                          ▼
                                            effective config → rules
```

So when `SPRING_JPA_HIBERNATE_DDL_AUTO=validate` is set in `docker-compose.yml`, the `update` in your base file is not reported — it will not be in effect. And when the container's
`ENTRYPOINT ["java", "-jar", "app.jar", "--spring.jpa.show-sql=true"]` turns SQL logging back on, that is reported instead, at the line that does it. A value that only exists at runtime
(`${DDL_MODE}`) is marked as such instead of guessed.

## Install and run

```bash
git clone https://github.com/Change03/bootgrade
cd bootgrade
node bin/bootgrade.js scan /path/to/your-project --profile prod
```

No `npm install` step: the tool has no dependencies.

## The 14 rules

| ID | Severity | Checks |
| --- | --- | --- |
| BG101 | critical | actuator `include: "*"` exposes env/heapdump/shutdown |
| BG105 | high | error responses include stack traces |
| BG108 | high | H2 console enabled |
| BG112 | critical | a literal password/token/API key in configuration |
| BG121 | critical | `ddl-auto: update/create/create-drop` in production |
| BG123 | medium | `show-sql: true` on every statement |
| BG124 | medium | Open Session in View left on |
| BG131 | medium | shutdown is not graceful |
| BG135 | medium | no actuator dependency (nothing to health-check) |
| BG151 | high | the container runs as root |
| BG201 | critical | a credential hardcoded in Java source |
| BG203 | critical | `anyRequest().permitAll()` |
| BG206 | medium | `System.out` / `printStackTrace` in production code |
| BG301 | high | Spring Boot 2.x, out of open-source support |

```bash
node bin/bootgrade.js rules           # list them
node bin/bootgrade.js explain BG121   # reasoning, fix, references
node bin/bootgrade.js scan . --format json
```

Exit codes: `0` pass, `1` gate failed (`--fail-on`), `2` usage error.

![Effective configuration and provenance](screenshots/slide-2-effective-config-1280x800.png)

## What the Pro build adds

44 more rules (Docker/JVM/Kubernetes/Java source), the HTML/Markdown/SARIF reports, baselines for existing debt, the fix pack and `init` for a CI workflow, plus a 40-page hardening playbook.

→ <https://hwmich5.gumroad.com/l/bootgrade> ($29 personal / $79 team, one-time)

## Honest limits

* Configuration pulled from `spring.config.import`, a Config Server or a secret manager is not fetched — put those files in the scanned path.
* A `-D`/`--` value that comes from an unresolved reference is reported as runtime-only, never invented; a token that is only a reference (`${JAVA_OPTS}`) is a warning.
* Java rules are pattern-based over source text, tuned for precision; an exotic wrapper around `System.out` is not caught.
* It never prints a secret value; findings show a masked placeholder and the value's length.

## Licence

MIT — see [LICENSE](./LICENSE). The Pro build is sold separately under a commercial licence.
