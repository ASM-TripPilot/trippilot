// app — 유일한 Spring Boot 애플리케이션. 각 모듈을 스프링 컨텍스트에 조립한다(R4).
plugins {
    alias(libs.plugins.kotlin.spring)
    alias(libs.plugins.spring.boot)
    alias(libs.plugins.spring.dependencyManagement)
    // 전 모듈 커버리지 합산 — `implementation(project(...))` 로 조립한 모듈의 test 실행 데이터를 모아
    // `:app:testCodeCoverageReport` 하나로 낸다. 하한선 검사는 scripts/coverage_gate.py(CI).
    `jacoco-report-aggregation`
}

// Boot 4.0.11 BOM 의 kafka-clients 4.1.2 에 CRITICAL CVE 셋(2026-110985·111108·111115)이 있고 4.1.x 수정판은 없다.
// 셋 다 고친 가장 가까운 판으로 올린다. Boot 4.0.x BOM 이 4.2.2 이상을 관리하게 되면 이 줄을 지운다.
// app 전용이다 — io.spring.dependency-management 플러그인에서만 먹고, 다른 모듈은 platform(BOM) 이라 무시한다.
// Kafka 의존을 다른 모듈로 옮기면 4.1.2 로 돌아간다.
extra["kafka.version"] = "4.2.2"

dependencies {
    // 조립 대상: 공통 플랫폼 + U1 기능 모듈 (app → modules → common, R5)
    implementation(project(":common:core"))
    implementation(project(":common:security"))
    implementation(project(":modules:auth"))
    implementation(project(":modules:profile"))
    implementation(project(":modules:moderation"))
    implementation(project(":modules:accommodation-search"))
    implementation(project(":modules:saved-accommodation"))
    implementation(project(":modules:trip"))
    implementation(project(":modules:place-data"))
    implementation(project(":modules:itinerary-generation"))
    implementation(project(":modules:weather-context"))
    implementation(project(":modules:planb-detection"))
    implementation(project(":modules:itinerary-recalculation"))
    implementation(project(":modules:change-log"))
    implementation(project(":modules:archive"))
    implementation(project(":modules:reflection"))
    implementation(project(":modules:notification"))
    implementation(project(":modules:affiliate-link"))
    implementation(project(":modules:assistant"))

    implementation(libs.spring.boot.starter.web)
    implementation(libs.spring.boot.starter.actuator)
    // 아웃박스 릴레이 분산 락(TRIP-539) — 다중 인스턴스에서 같은 이벤트를 두 번 배달하지 않게.
    implementation(libs.shedlock.spring)
    implementation(libs.shedlock.jdbc)
    implementation(libs.spring.boot.starter.kafka)      // 아웃박스 → Kafka(TRIP-1469) — EVENT_BROKER=kafka 일 때만 연결한다
    implementation(libs.spring.boot.starter.oauth2.resource.server) // 보안 필터체인(R6) — Bearer JWT 검증
    implementation(libs.spring.boot.starter.data.jpa)   // @EnableJpaRepositories·JPA autoconfig (jdbc 포함)
    implementation(libs.jackson.module.kotlin)
    implementation(libs.jackson.datatype.jsr310)
    implementation(libs.kotlin.reflect)
    implementation(libs.logstash.logback.encoder)

    // 관측성(TRIP-218) — 로그·메트릭·트레이스를 OTLP 로 내보낸다.
    //
    // opentelemetry-spring-boot-starter 는 쓰지 않는다. 2.14.0 이 Spring Boot 3 의
    // RestClientAutoConfiguration 을 참조하는데 Boot 4 에서 그 클래스가 사라져
    // ClassNotFoundException 으로 스프링 컨텍스트가 통째로 깨진다(실측).
    //
    // 대신 담당을 나눈다:
    //   로그    = logback appender (아래 의존성, MaskingAppender 래퍼 경유)
    //   메트릭  = Micrometer OTLP push (Boot 자체 자동설정)
    //   트레이스 = OTel Java 에이전트 (-javaagent, 프레임워크 버전 무관)
    implementation(libs.opentelemetry.logback.appender)
    implementation(libs.micrometer.registry.otlp)
    implementation(libs.spring.boot.flyway)
    implementation(libs.flyway.core)
    implementation(libs.swagger.ui)                     // Swagger UI 정적 자산(/webjars/**)
    runtimeOnly(libs.flyway.database.postgresql)
    runtimeOnly(libs.postgresql)

    testImplementation(project(":common:test-support"))
    testImplementation(libs.spring.boot.starter.test)
    testImplementation(libs.spring.boot.testcontainers)
    testImplementation(libs.testcontainers.postgresql)
    testImplementation(libs.testcontainers.junit.jupiter)
    testImplementation(libs.testcontainers.kafka)
    testImplementation(libs.bundles.kotest)
    testImplementation(libs.mockk)
    testImplementation(libs.archunit.junit5)   // 아키텍처 경계 게이트(R1·R4·R5)
    testImplementation(libs.konsist)            // 소스 레벨 규칙(R2 domain 순수성)
    testImplementation(libs.spring.boot.starter.validation) // 요청 DTO 문자열 상한 게이트(TRIP-1473) — @Size·@Valid 를 타입으로 읽는다
}

// 실행은 bootJar(실행 가능 jar)만 사용 — plain jar 비활성화(Docker COPY 시 jar 하나로 고정)
tasks.named<Jar>("jar") { enabled = false }

// 설계-우선 스펙 단일 소스: docs/design/openapi.yaml 을 정적 리소스로 복사 → /openapi.yaml 서빙 + 계약 테스트가 읽음.
// (커밋된 중복 없음. 정본은 docs/design, 빌드 시 classpath 로 복사.)
tasks.named<Copy>("processResources") {
    from(rootProject.file("docs/design/openapi.yaml")) { into("static") }
}

// `AppleClientIdWiringTest` 는 **리포 밖 파일**(compose·Helm·배포 스크립트·.env.example)을 읽어
// "env 가 앱까지 도달하는 통로"를 검사한다. 선언하지 않으면 Gradle 이 그 파일들을 입력으로 보지 않아
// **통로만 끊긴 변경에서 `:app:test` 가 UP-TO-DATE 로 건너뛴다** — 즉 회귀가 일어난 바로 그 순간에
// 가드가 안 돈다(실측: compose 에서 APPLE_CLIENT_ID 줄을 지워도 `BUILD SUCCESSFUL in 299ms`).
// CI 경로 필터에도 같은 파일들이 들어가 있어야 한다(`.github/workflows/backend-ci.yml`) — 둘은 독립이다.
// `PoiIngestComposeWiringTest` 는 compose 의 poi-ingest 가 부르는 적재 스크립트의 CLI 도 읽는다.
tasks.named<Test>("test") {
    inputs.files(
        rootProject.file("../docker-compose.yml"),
        rootProject.file("../.env.example"),
        rootProject.file("../deploy/eks/chart/templates/backend.yaml"),
        rootProject.file("../deploy/eks/runtime_secrets.py"),
        rootProject.file("scripts/ingest_pois.py"),
    ).withPropertyName("배선통로파일").withPathSensitivity(PathSensitivity.RELATIVE)
    // `PoiProposalRealDocumentIT` 가 읽는 실문서 — 같은 이유다. 문서만 바뀐 PR 에서 계약 IT 가 안 돌았다
    // (실측 2026-11-07: 지역 문서만 고쳐도 `:app:test UP-TO-DATE`, 397ms).
    inputs.files(
        rootProject.file("../ai/data/collected_pois.json"),
        rootProject.file("../ai/data/collected_pois_regions.json"),
    ).withPropertyName("실문서").withPathSensitivity(PathSensitivity.RELATIVE)
}

// 합산 리포트는 기본이 HTML 뿐이다 — 하한선 스크립트(scripts/coverage_gate.py)가 읽을 XML 을 켠다.
tasks.withType<JacocoReport>().configureEach { reports.xml.required = true }

// 커버리지 하한선 — 판정은 scripts/coverage_gate.py(전체·모듈별 바닥과 요약 표·실패 사유를 한 곳에서 낸다).
// 리포트 XML 위치를 **여기서 정해** 리포트 태스크와 판정이 같은 provider 를 본다 — 위치를 두 곳에 적으면 갈린다.
// (리포트 태스크의 outputLocation 에서 파생하면 구성 시점에 그 태스크를 실현해야 한다 — layout 에서 정하면 안 그렇다.)
val coverageReport = tasks.named<JacocoReport>("testCodeCoverageReport")
val coverageXml = layout.buildDirectory.file("reports/jacoco/coverage.xml")
val coverageHtml = layout.buildDirectory.dir("reports/jacoco/testCodeCoverageReport/html")   // 플러그인 기본 위치 그대로 — 옮기면 옛 위치의 HTML 이 남는다
// 옛 산출물을 먼저 지운다 — 실행 데이터가 없으면 리포트 태스크가 SKIPPED 되고 옛 XML·HTML 이 남아
// 그것으로 판정되거나 현재 수치로 읽힌다.
val clearCoverageReport = tasks.register<Delete>("clearCoverageReport") {
    delete(coverageXml, coverageHtml)
}
coverageReport.configure {
    reports.xml.outputLocation.set(coverageXml)
    reports.html.outputLocation.set(coverageHtml)
    mustRunAfter(clearCoverageReport)
}
tasks.register<Exec>("coverageGate") {
    dependsOn(clearCoverageReport, coverageReport)
    workingDir = rootDir
    // layout provider 라 지금 풀어도 리포트 태스크를 실현하지 않는다. 람다(argumentProviders)는 구성 캐시가
    // 스크립트 참조를 직렬화하지 못해 실패했다(실측).
    commandLine("python3", "scripts/coverage_gate.py", coverageXml.get().asFile.absolutePath)
}
