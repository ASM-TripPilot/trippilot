# TripPilot 백엔드

TripPilot의 API 서버입니다. Kotlin과 Spring Boot로 만든 모듈러 모놀리스이고 데이터베이스는 PostgreSQL을 씁니다. 서비스 소개는 [루트 README](../README.md)에 있습니다.

## 구조

| 경로 | 내용 |
|---|---|
| `app/` | 모듈을 묶어 실행하는 Spring Boot 애플리케이션, Flyway 마이그레이션 |
| `common/core` | 도메인 이벤트 버스, 트랜잭셔널 아웃박스 |
| `common/security` | JWT 검증, 인증 필터 |
| `common/test-support` | Testcontainers 통합 테스트 지원 |
| `modules/` | 기능 모듈 17개 |

기능 모듈은 accommodation-search, affiliate-link, archive, assistant, auth, change-log, itinerary-generation, itinerary-recalculation, moderation, notification, place-data, planb-detection, profile, reflection, saved-accommodation, trip, weather-context입니다. 목록은 `settings.gradle.kts`에서 관리합니다.

모듈은 `api`, `application`, `domain`, `adapter` 계층으로 나뉘고, 다른 모듈의 코드는 `api`만 참조할 수 있습니다. ArchUnit과 Konsist 테스트가 빌드할 때 이 규칙을 검사합니다.

설계 문서는 `docs/design/`에 있습니다.

- `TripPilot-백엔드-우선순위-로드맵.md`
- `U1-DB스키마-설계.md`
- `U1-API-설계.md`
- `openapi.yaml` (API 명세)

## 기술 스택

- Kotlin, Spring Boot, PostgreSQL, Flyway, Gradle(Kotlin DSL 멀티모듈)
- 테스트: Kotest, MockK, Testcontainers, ArchUnit, Konsist

라이브러리 버전은 `gradle/libs.versions.toml`에서 관리합니다.

## 실행

자세한 내용은 [로컬 개발 컨테이너 가이드](../docs/guides/로컬-개발-컨테이너.md)에 있습니다. `.env` 값은 팀 볼트에서 받습니다.

```sh
# 레포 루트에서 PostgreSQL, Redis, 백엔드를 컨테이너로 실행
cp .env.example .env
docker compose --profile backend up -d
```

백엔드를 호스트에서 띄우려면 JDK 25가 필요합니다.

```sh
# 레포 루트에서 PostgreSQL, Redis만 실행
docker compose up -d

cd backend
./gradlew :app:bootRun

# 테스트 (Testcontainers가 PostgreSQL을 띄웁니다)
./gradlew test
```
