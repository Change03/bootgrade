# Rule catalogue

Bootgrade 1.1.0 ships **58 rules**: 5 critical, 11 high, 19 medium, 19 low, 4 info.

Generated from the registry by `node scripts/gen-rules.mjs` — the table below is exactly what runs.

| ID | Severity | Tier | Category | Rule |
| --- | --- | --- | --- | --- |
| BG101 | critical | core | security | Actuator exposes every endpoint |
| BG102 | high | pro | security | Sensitive actuator endpoints are exposed |
| BG103 | medium | pro | security | Management endpoints share the application port |
| BG104 | medium | pro | security | Health details are public |
| BG105 | high | core | security | Error responses include stack traces |
| BG106 | medium | pro | security | Error responses include internal messages |
| BG107 | low | pro | security | Error responses include binding error details |
| BG108 | high | core | security | H2 console is enabled |
| BG109 | medium | pro | security | Spring Boot DevTools is on the runtime classpath |
| BG110 | medium | pro | security | Session cookies are not marked Secure |
| BG111 | low | pro | security | Session cookies have no SameSite policy |
| BG112 | critical | core | security | A credential is committed in configuration |
| BG113 | medium | pro | security | Root logging is at DEBUG or TRACE |
| BG114 | low | pro | security | OpenAPI docs are published |
| BG115 | low | pro | security | The base configuration activates a development profile |
| BG121 | critical | core | database | Hibernate manages the production schema |
| BG122 | medium | pro | database | Schema generation is left at the default |
| BG123 | medium | core | database | SQL is logged on every statement |
| BG124 | medium | core | database | Open Session in View is enabled |
| BG125 | low | pro | database | No schema migration tool is configured |
| BG126 | low | pro | database | Connection pool size is not configured |
| BG127 | high | pro | database | Startup SQL scripts run in production |
| BG128 | info | pro | database | The datasource is created without a connection test |
| BG129 | info | pro | database | No integration-test database is wired |
| BG131 | medium | core | runtime | Shutdown is not graceful |
| BG132 | medium | pro | runtime | Graceful shutdown is not enabled |
| BG133 | low | pro | runtime | No timeout for the shutdown phase |
| BG134 | low | pro | runtime | Forwarded headers are not trusted |
| BG135 | medium | core | observability | No health endpoint dependency |
| BG136 | low | pro | observability | Kubernetes probes are not enabled |
| BG137 | high | pro | runtime | The JVM is not told about the container memory limit |
| BG138 | low | pro | runtime | The JVM survives an OutOfMemoryError |
| BG139 | info | pro | observability | Logs are not structured |
| BG140 | info | pro | runtime | No request timeout for the servlet container |
| BG151 | high | core | docker | The container runs as root |
| BG152 | medium | pro | docker | The base image tag floats |
| BG153 | low | pro | docker | The build toolchain ships in the image |
| BG154 | low | pro | docker | The image has no HEALTHCHECK |
| BG155 | low | pro | docker | The Dockerfile uses ADD |
| BG156 | medium | pro | docker | A database port is published on the host |
| BG157 | medium | pro | docker | A compose service uses a floating image |
| BG158 | low | pro | docker | A compose service has no restart policy |
| BG159 | low | pro | docker | A compose service has no health check |
| BG160 | low | pro | docker | A compose service has no memory limit |
| BG201 | critical | core | code | A credential is hardcoded in Java source |
| BG202 | high | pro | code | CORS allows every origin |
| BG203 | critical | core | code | Every request is permitted |
| BG204 | medium | pro | code | @Transactional on a private method |
| BG205 | medium | pro | code | An exception is silently swallowed |
| BG206 | medium | core | code | The code writes to the console |
| BG207 | medium | pro | code | An HTTP client is created without timeouts |
| BG208 | high | pro | code | WebSecurityConfigurerAdapter is used |
| BG209 | low | pro | code | Deprecated request matchers are used |
| BG210 | low | pro | code | A request body is not validated |
| BG211 | high | pro | code | A required property is missing from every configuration source |
| BG301 | high | core | project | Spring Boot 2.x is out of support |
| BG302 | high | pro | project | The Java level is below what Spring Boot 3 supports |
| BG303 | low | pro | project | The build does not pin a Java version |

## code

### BG201 — A credential is hardcoded in Java source

**Severity** critical · **Tier** core

A literal in source is compiled into the jar and stays in git history. Anyone with the artifact has the credential, and rotating it means a code change and a deploy.

```
@Value("${app.jwt.secret}")
private String jwtSecret;

// or
private final String apiKey;

public Client(@Value("${app.api-key}") String apiKey) {
  this.apiKey = apiKey;
}
```

### BG203 — Every request is permitted

**Severity** critical · **Tier** core

`anyRequest().permitAll()` (or `requestMatchers("/**").permitAll()`) removes authentication from the whole application, including endpoints added later. It is the single most common way a Spring Security config loses its protection.

```
http
    .authorizeHttpRequests(auth -> auth
        .requestMatchers("/actuator/health/**").permitAll()
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated());
```

Reference: https://docs.spring.io/spring-security/reference/servlet/authorization/authorize-http-requests.html

### BG202 — CORS allows every origin

**Severity** high · **Tier** pro

`allowedOrigins("*")` lets any website call the API with the user's cookies. Combined with a session cookie, that is a cross-site data leak; with `allowCredentials(true)` browsers refuse the combination, which is why people reach for `allowedOriginPatterns("*")` instead — same exposure.

```
@CrossOrigin(origins = "https://app.example.com")

// or in the security chain
http.cors(cors -> cors.configurationSource(request -> {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(List.of("https://app.example.com"));
    return config;
}));
```

### BG208 — WebSecurityConfigurerAdapter is used

**Severity** high · **Tier** pro

The adapter was removed in Spring Security 6 (Spring Boot 3). It will not compile after the upgrade, and a hurried rewrite is where permissive defaults sneak in.

```
@Bean
SecurityFilterChain filterChain(HttpSecurity http) throws Exception {
  return http
      .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
      .build();
}
```

### BG211 — A required property is missing from every configuration source

**Severity** high · **Tier** pro

`@Value("${app.api-key}")` without a default makes the context fail at startup when the key is absent. Reading it from the effective configuration turns a 03:00 production crash into a build-time warning.

```
@Value("${app.api-key:}")           // explicit default, checked at use time
// or declare it and fail with a clear message:
@Value("${app.api-key}")
private String apiKey;   // add app.api-key to application-prod.yml

# application-prod.yml
app:
  api-key: ${APP_API_KEY}
```

### BG204 — @Transactional on a private method

**Severity** medium · **Tier** pro

Spring proxies cannot intercept private methods, so the annotation is silently ignored: no transaction is opened and no rollback happens. The bug only shows up when the second write fails.

```
// make it public, or move the work to a public @Transactional method
@Transactional
public void transfer(Long from, Long to) { ... }
```

### BG205 — An exception is silently swallowed

**Severity** medium · **Tier** pro

An empty catch block turns a failed write into a success response. Nothing is logged, no metric moves, and the data is simply gone.

```
catch (IOException e) {
  log.error("Failed to write report {}", reportId, e);
  throw new ReportGenerationException(reportId, e);
}
```

### BG206 — The code writes to the console

**Severity** medium · **Tier** core

System.out and printStackTrace bypass your logger: no levels, no correlation id, no JSON, no way to turn it off in production.

```
private static final Logger log = LoggerFactory.getLogger(OrderService.class);

log.warn("Retrying payment for order {}", orderId, ex);
```

### BG207 — An HTTP client is created without timeouts

**Severity** medium · **Tier** pro

The default RestTemplate waits forever. One slow upstream then holds every request thread until the pool is empty and the service stops answering.

```
RestTemplate restTemplate(RestTemplateBuilder builder) {
    return builder
        .connectTimeout(Duration.ofSeconds(2))
        .readTimeout(Duration.ofSeconds(5))
        .build();
}
```

### BG209 — Deprecated request matchers are used

**Severity** low · **Tier** pro

`antMatchers`/`mvcMatchers` are deprecated in Spring Security 6. They still work in 6.0, but the replacement (`requestMatchers`) handles both pattern types and will be the only option later.

```
http.authorizeHttpRequests(auth -> auth
    .requestMatchers("/api/public/**").permitAll()
    .anyRequest().authenticated());
```

### BG210 — A request body is not validated

**Severity** low · **Tier** pro

Without @Valid the bean validation annotations on the payload are never evaluated; nulls and out-of-range values reach the service layer.

```
public ResponseEntity<Order> create(@Valid @RequestBody CreateOrderRequest request)
```

## database

### BG121 — Hibernate manages the production schema

**Severity** critical · **Tier** core

`ddl-auto: update` (or create/create-drop) lets Hibernate alter tables at startup. It drops columns it does not know, adds no migrations to review, and takes a lock while it introspects. Production schema changes belong in Flyway or Liquibase.

```
spring:
  jpa:
    hibernate:
      ddl-auto: validate   # let Flyway/Liquibase own the schema
```

Reference: https://docs.spring.io/spring-boot/how-to/data-initialization.html

### BG127 — Startup SQL scripts run in production

**Severity** high · **Tier** pro

`spring.sql.init.mode=always` executes schema.sql and data.sql on every boot. If data.sql contains inserts, a restart either duplicates rows or fails the deployment.

```
spring:
  sql:
    init:
      mode: never
```

### BG122 — Schema generation is left at the default

**Severity** medium · **Tier** pro

With an embedded database the default is create-drop; with a real one it is none. The same jar therefore behaves differently depending on what it connects to. State it explicitly.

```
spring:
  jpa:
    hibernate:
      ddl-auto: validate
```

### BG123 — SQL is logged on every statement

**Severity** medium · **Tier** core

`show-sql` prints every statement to stdout, bypassing your logging pipeline and writing parameters at scale. It also hides N+1 queries instead of surfacing them as metrics.

```
spring:
  jpa:
    show-sql: false

logging:
  level:
    org.hibernate.SQL: info
```

### BG124 — Open Session in View is enabled

**Severity** medium · **Tier** core

OSIV keeps the Hibernate session open for the whole request, so a lazy load in the view layer silently issues queries after the transaction ended. It also holds a connection longer than needed, which shows up as pool exhaustion under load.

```
spring:
  jpa:
    open-in-view: false
```

Reference: https://docs.spring.io/spring-boot/reference/data/sql.html#data.sql.jpa-and-spring-data

### BG125 — No schema migration tool is configured

**Severity** low · **Tier** pro

Without Flyway or Liquibase, schema changes ship as manual SQL that nothing verifies, and every environment drifts.

```
# pom.xml
<dependency>
  <groupId>org.flywaydb</groupId>
  <artifactId>flyway-core</artifactId>
</dependency>
<dependency>
  <groupId>org.flywaydb</groupId>
  <artifactId>flyway-mysql</artifactId>
</dependency>
```

### BG126 — Connection pool size is not configured

**Severity** low · **Tier** pro

The default pool is 10 connections for every instance. With three replicas that is 30 connections against a database sized for far fewer, or too few for the traffic you expect. Set it deliberately and match the database max_connections.

```
spring:
  datasource:
    hikari:
      maximum-pool-size: 10
      minimum-idle: 2
      connection-timeout: 3000
      max-lifetime: 1800000
```

### BG128 — The datasource is created without a connection test

**Severity** info · **Tier** pro

A failing database at startup should stop the deployment, not produce a service that returns 500 on the first request.

```
spring:
  datasource:
    hikari:
      initialization-fail-timeout: 10000
```

### BG129 — No integration-test database is wired

**Severity** info · **Tier** pro

Tests that run against an in-memory database do not exercise the SQL your production engine accepts.

```
@Testcontainers
class OrderRepositoryTest {
  @Container
  static MySQLContainer<?> mysql = new MySQLContainer<>("mysql:8.4");
}
```

## docker

### BG151 — The container runs as root

**Severity** high · **Tier** core

Root inside the container is root on the mounted volumes and, with a kernel or runtime escape, root on the node. A non-root user costs one instruction.

```
RUN addgroup --system app && adduser --system --ingroup app app
USER app
```

### BG152 — The base image tag floats

**Severity** medium · **Tier** pro

`latest`, or no tag at all, means two builds of the same commit can ship different runtimes. Pin the tag (and ideally the digest) so a rebuild is reproducible.

```
FROM eclipse-temurin:21-jre-jammy
```

### BG156 — A database port is published on the host

**Severity** medium · **Tier** pro

Publishing 3306/5432 binds the database to 0.0.0.0 on the host. On a shared or cloud VM that is an open database.

```
services:
  db:
    ports:
      - "127.0.0.1:3306:3306"   # or drop the mapping; other services use the network
```

### BG157 — A compose service uses a floating image

**Severity** medium · **Tier** pro

A service image with no tag or `latest` changes under you on the next `docker compose pull`. Pin versions so a restart is not an upgrade.

```
services:
  api:
    image: registry.example.com/shop-api:1.4.2
```

### BG153 — The build toolchain ships in the image

**Severity** low · **Tier** pro

A single-stage build keeps Maven/Gradle, the JDK and the source cache in the runtime image. That is hundreds of megabytes of attack surface.

```
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY . .
RUN mvn -q -DskipTests package

FROM eclipse-temurin:21-jre-jammy
COPY --from=build /src/target/*.jar /app/app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

### BG154 — The image has no HEALTHCHECK

**Severity** low · **Tier** pro

Compose and some orchestrators use HEALTHCHECK to decide when a container is ready and when to restart it. Without it a half-started JVM counts as healthy.

```
HEALTHCHECK --interval=15s --timeout=3s --start-period=40s --retries=3 \
  CMD wget -qO- http://localhost:8081/actuator/health/liveness || exit 1
```

### BG155 — The Dockerfile uses ADD

**Severity** low · **Tier** pro

ADD silently unpacks archives and can fetch remote URLs. COPY does exactly what it says.

```
COPY target/app.jar /app/app.jar
```

### BG158 — A compose service has no restart policy

**Severity** low · **Tier** pro

Without a restart policy a crashed container stays down until someone notices.

```
services:
  api:
    restart: unless-stopped
```

### BG159 — A compose service has no health check

**Severity** low · **Tier** pro

Without a health check `depends_on` only waits for the process to start, not for the application to accept traffic.

```
services:
  api:
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:8081/actuator/health/readiness"]
      interval: 15s
      timeout: 3s
      retries: 3
```

### BG160 — A compose service has no memory limit

**Severity** low · **Tier** pro

An unbounded JVM can consume the whole host, which takes down the database next to it. A limit plus MaxRAMPercentage is a two-line fix.

```
services:
  api:
    deploy:
      resources:
        limits:
          memory: 768M
```

## observability

### BG135 — No health endpoint dependency

**Severity** medium · **Tier** core

Without actuator there is no liveness/readiness signal for Docker, Kubernetes or a load balancer, and no metric to alert on. The orchestrator can only guess whether the process is healthy.

```
<!-- pom.xml -->
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
```

Reference: https://docs.spring.io/spring-boot/reference/actuator/index.html

### BG136 — Kubernetes probes are not enabled

**Severity** low · **Tier** pro

With probes enabled, /actuator/health/liveness and /readiness answer separately: a slow dependency should not restart the pod, and a broken dependency should not receive traffic.

```
management:
  endpoint:
    health:
      probes:
        enabled: true

# Deployment
livenessProbe:
  httpGet: { path: /actuator/health/liveness, port: 8081 }
readinessProbe:
  httpGet: { path: /actuator/health/readiness, port: 8081 }
```

### BG139 — Logs are not structured

**Severity** info · **Tier** pro

Plain-text logs are hard to query and lose correlation ids. Spring Boot 3.4+ can emit ECS/Logstash JSON with two properties, or a logback-spring.xml encoder.

```
logging:
  structured:
    format:
      console: ecs   # Spring Boot 3.4+
  pattern:
    correlation: "[%X{traceId:-}] "
```

## project

### BG301 — Spring Boot 2.x is out of support

**Severity** high · **Tier** core

Open source support for Spring Boot 2.7 ended in November 2023. There are no more public security fixes, and the 3.x line changed the namespace (javax → jakarta), so every month of delay makes the migration larger.

```
<!-- pom.xml -->
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>3.5.6</version>
</parent>
```

Reference: https://spring.io/projects/spring-boot#support

### BG302 — The Java level is below what Spring Boot 3 supports

**Severity** high · **Tier** pro

Spring Boot 3 requires Java 17. A project still compiling at 11/8 cannot move to a supported Boot version without addressing this first, and the build error is the first thing a migration hits.

```
<properties>
  <java.version>21</java.version>
</properties>
```

### BG303 — The build does not pin a Java version

**Severity** low · **Tier** pro

Without a pinned level the build compiles with whatever JDK the CI image ships. A runner upgrade then changes your bytecode.

```
<properties>
  <java.version>21</java.version>
  <maven.compiler.release>21</maven.compiler.release>
</properties>
```

## runtime

### BG137 — The JVM is not told about the container memory limit

**Severity** high · **Tier** pro

A JVM that sizes its heap from the host rather than the container gets OOMKilled instead of throwing OutOfMemoryError with a heap dump. `-XX:MaxRAMPercentage` is the one flag that prevents it.

```
# Dockerfile
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-XX:+ExitOnOutOfMemoryError", "-jar", "/app/app.jar"]
```

Reference: https://docs.spring.io/spring-boot/reference/packaging/container-images/efficient-images.html

### BG131 — Shutdown is not graceful

**Severity** medium · **Tier** core

Without graceful shutdown the JVM exits while requests are in flight. Every rolling deploy then returns a burst of 502s for traffic that was already accepted.

```
server:
  shutdown: graceful

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

Reference: https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html

### BG132 — Graceful shutdown is not enabled

**Severity** medium · **Tier** pro

Spring Boot defaults to an immediate shutdown. A rolling deployment without graceful shutdown drops in-flight requests.

```
server:
  shutdown: graceful

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

### BG133 — No timeout for the shutdown phase

**Severity** low · **Tier** pro

Graceful shutdown waits forever by default. If a request hangs, the container is SIGKILLed by the orchestrator mid-write.

```
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

### BG134 — Forwarded headers are not trusted

**Severity** low · **Tier** pro

Behind a load balancer, the app sees http://10.x.x.x unless it reads X-Forwarded-*. Redirect URLs break, secure-cookie checks fail, and audit logs record the proxy address.

```
server:
  forward-headers-strategy: framework   # or native behind a managed proxy
```

### BG138 — The JVM survives an OutOfMemoryError

**Severity** low · **Tier** pro

After an OutOfMemoryError the process is in an undefined state. Without `-XX:+ExitOnOutOfMemoryError` it keeps serving broken responses until something else kills it.

```
ENTRYPOINT ["java", "-XX:+ExitOnOutOfMemoryError", "-jar", "/app/app.jar"]
```

### BG140 — No request timeout for the servlet container

**Severity** info · **Tier** pro

A slow client holds a thread until the socket dies. A finite connection timeout returns the thread to the pool.

```
server:
  tomcat:
    connection-timeout: 5s
```

## security

### BG101 — Actuator exposes every endpoint

**Severity** critical · **Tier** core

`include: "*"` turns on env, heapdump, threaddump, loggers and shutdown. On a reachable port that is remote configuration read/write and a memory dump of your process.

```
management:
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
      enabled: false
```

Reference: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html

### BG112 — A credential is committed in configuration

**Severity** critical · **Tier** core

A literal password or token in application.yml is in git history forever, in every clone and every CI log. Rotating it is the only fix; referencing an env var prevents the next one.

```
# application.yml
spring:
  datasource:
    password: ${DB_PASSWORD}

# deploy time
DB_PASSWORD=<from your secret manager>
```

Reference: https://12factor.net/config

### BG102 — Sensitive actuator endpoints are exposed

**Severity** high · **Tier** pro

env and configprops print configuration, heapdump dumps heap memory (secrets included), loggers lets a caller change log levels, shutdown stops the JVM.

```
management:
  endpoints:
    web:
      exposure:
        include: health,info,metrics,prometheus
  endpoint:
    env: { enabled: false }
    configprops: { enabled: false }
    heapdump: { enabled: false }
```

Reference: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html

### BG105 — Error responses include stack traces

**Severity** high · **Tier** core

A stack trace names your classes, libraries and often absolute paths, and hands an attacker a map of the application.

```
server:
  error:
    include-stacktrace: never
    include-message: never
    include-binding-errors: never
```

Reference: https://docs.spring.io/spring-boot/reference/web/servlet.html#web.servlet.spring-mvc.error-handling

### BG108 — H2 console is enabled

**Severity** high · **Tier** core

The H2 web console accepts SQL from a browser. It has no place in a deployed service and is a direct path to the database.

```
spring:
  h2:
    console:
      enabled: false   # or remove the h2 dependency from runtime scope
```

### BG103 — Management endpoints share the application port

**Severity** medium · **Tier** pro

When actuator lives on 8080 and the app is public, every exposed endpoint is public too. A separate management port (or address) is the cheapest boundary that survives a misconfigured proxy.

```
management:
  server:
    port: 8081          # not routed by the public load balancer
    address: 127.0.0.1  # or the pod IP only
```

Reference: https://docs.spring.io/spring-boot/reference/actuator/monitoring.html

### BG104 — Health details are public

**Severity** medium · **Tier** pro

`show-details: always` reveals database hosts, disk paths and component status to anyone who can reach /actuator/health.

```
management:
  endpoint:
    health:
      show-details: when-authorized
```

Reference: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html#actuator.endpoints.health

### BG106 — Error responses include internal messages

**Severity** medium · **Tier** pro

Exception messages leak SQL, table names and upstream URLs. Return a correlation id and keep the detail in the logs.

```
server:
  error:
    include-message: never
```

### BG109 — Spring Boot DevTools is on the runtime classpath

**Severity** medium · **Tier** pro

DevTools disables template caching, relaxes security on some endpoints and adds a restart classloader. It should never ship in a production artifact.

```
<!-- pom.xml -->
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-devtools</artifactId>
  <scope>runtime</scope>
  <optional>true</optional>
</dependency>
<!-- and in the plugin: -->
<configuration>
  <excludeDevtools>true</excludeDevtools>
</configuration>
```

Reference: https://docs.spring.io/spring-boot/reference/using/devtools.html

### BG110 — Session cookies are not marked Secure

**Severity** medium · **Tier** pro

Without `Secure` (and `SameSite`), a browser will send the session cookie over a plain HTTP request, which is exactly how sessions get captured on shared networks.

```
server:
  servlet:
    session:
      cookie:
        secure: true
        http-only: true
        same-site: lax
```

### BG113 — Root logging is at DEBUG or TRACE

**Severity** medium · **Tier** pro

Debug logging in production writes request bodies, SQL and tokens to disk, inflates log bills and slows the request path.

```
logging:
  level:
    root: INFO
    com.example: INFO
```

### BG107 — Error responses include binding error details

**Severity** low · **Tier** pro

Binding error details echo field names and rejected values back to the caller.

```
server:
  error:
    include-binding-errors: never
```

### BG111 — Session cookies have no SameSite policy

**Severity** low · **Tier** pro

A same-site policy blocks cross-site requests from carrying the session cookie, which is the cheap half of CSRF defence.

```
server:
  servlet:
    session:
      cookie:
        same-site: lax
```

### BG114 — OpenAPI docs are published

**Severity** low · **Tier** pro

/v3/api-docs and /swagger-ui describe every endpoint and schema to anonymous callers. Useful on staging, usually unintended in production.

```
springdoc:
  api-docs:
    enabled: false
  swagger-ui:
    enabled: false
```

### BG115 — The base configuration activates a development profile

**Severity** low · **Tier** pro

A profile pinned in `application.yml` follows the artifact into production, where it silently enables the local database and debug defaults.

```
# remove spring.profiles.active from application.yml, then set it at deploy time
SPRING_PROFILES_ACTIVE=prod
```

