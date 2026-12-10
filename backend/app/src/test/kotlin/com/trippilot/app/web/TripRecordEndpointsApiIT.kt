package com.trippilot.app.web

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.archive.application.AutoVisitService
import com.trippilot.archive.domain.CheckSource
import com.trippilot.archive.domain.VisitCheck
import com.trippilot.archive.domain.VisitCheckRepository
import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.security.AccessTokenIssuer
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripRepository
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.HttpMethod
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.http.MediaType
import org.springframework.http.client.JdkClientHttpRequestFactory
import org.springframework.web.client.RestClient
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

/**
 * 여행 기록 엔드포인트의 **HTTP 계약** — 방문 사진·메모, 실제 이동 경로, 자동 방문 기록, 푸시 토큰 등록.
 *
 * 서비스 로직은 모듈 테스트가 덮지만 이 네 컨트롤러는 HTTP 로 한 번도 불린 적이 없었다(CI 커버리지 12/05: 17~33%).
 * 앱이 실제로 부르는 표면이라 깨지면 화면이 바로 깨지는데, 지키는 것이 없었다:
 * - 요청 검증 — 본문을 `!!` 로 꺼내는 칸이 많아, 검증이 빠지면 **400 대신 500** 이 난다
 * - 응답 모양 — 필드 이름이 바뀌어도 서비스 테스트는 초록이다
 * - 소유권·인증 — 남의 여행은 404, 토큰 없으면 401
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class TripRecordEndpointsApiIT : AbstractPostgresIntegrationTest() {

    @Value("\${local.server.port}")
    private var port: Int = 0

    @Autowired private lateinit var accessTokenIssuer: AccessTokenIssuer
    @Autowired private lateinit var accounts: AccountRepository
    @Autowired private lateinit var trips: TripRepository
    @Autowired private lateinit var checks: VisitCheckRepository
    @Autowired private lateinit var jdbc: JdbcTemplate

    private val json = ObjectMapper()
    private val now = Instant.parse("2026-08-11T01:00:00Z")

    private fun call(method: HttpMethod, path: String, bearer: String?, body: Any? = null): Pair<Int, JsonNode> {
        val spec = RestClient.builder()
            .requestFactory(JdkClientHttpRequestFactory())
            .baseUrl("http://localhost:$port")
            .build()
            .method(method).uri(path)
        bearer?.let { spec.header("Authorization", "Bearer $it") }
        body?.let { spec.contentType(MediaType.APPLICATION_JSON).body(if (it is String) it else json.writeValueAsString(it)) }
        val res = spec.retrieve().onStatus({ it.is4xxClientError || it.is5xxServerError }, { _, _ -> })
            .toEntity(String::class.java)
        val parsed = res.body?.takeIf { it.isNotBlank() }?.let { json.readTree(it) } ?: json.createObjectNode()
        return res.statusCode.value() to parsed
    }

    /**
     * 400 이 **어느 칸 때문에** 났는지 — 이 앱은 검증 실패든 본문 파싱 실패든 같은 VALIDATION_ERROR 400 을 낸다.
     * 상태코드만 보면 의도와 다른 이유(예: enum 오타로 파싱 실패)로 난 400 에도 초록이 된다. 파싱 실패는 fields 가 없다.
     */
    private fun invalidFields(res: Pair<Int, JsonNode>): List<String>? {
        res.first shouldBe 400
        val fields = res.second["error"]["fields"] ?: return null
        return if (fields.isNull) null else (0 until fields.size()).map { fields[it]["field"].asText() }
    }

    private fun newAccount(): Pair<UUID, String> {
        val account = accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, now))
        return account.id.value to accessTokenIssuer.issue(account.id.value.toString()).value
    }

    private fun newTrip(accountId: UUID): UUID = trips.save(
        Trip.create(
            accountId = accountId, title = "기록 계약",
            startDate = LocalDate.parse("2026-08-10"), endDate = LocalDate.parse("2026-08-12"),
            party = 1, companionType = null, budgetTotal = null,
            preferenceSnapshot = emptyMap(),
            destinations = listOf(TripDestination(0, "제주", 2)), now = now,
        ),
    ).tripId

    /** 약 55 m 짜리 인코딩 폴리라인 — 서버는 거리를 [폴리라인 길이, 물리 상한] 안으로 접으므로 보고값 1,200 m 가 그대로 남는다. */
    private val SHORT_SEGMENT = "_f{cF_ucfWcB?"

    private fun newVisit(tripId: UUID): UUID =
        checks.save(VisitCheck.arrive(tripId, "2026-08-11#${UUID.randomUUID()}", UUID.randomUUID(), CheckSource.MANUAL, now)).visitCheckId

    // ── 방문 사진·메모 ─────────────────────────────────────────────

    @Test
    fun `방문 사진을 올리고 목록·순서·메모·삭제까지 계약 모양 그대로 오간다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)
        val visit = newVisit(tripId)
        val base = "/api/v1/trips/$tripId/visits/$visit"

        val (created, photo) = call(HttpMethod.POST, "$base/photos", bearer, mapOf("localAssetId" to "asset-1", "deviceId" to "device-1"))
        created shouldBe 201
        photo["localAssetId"].asText() shouldBe "asset-1"
        photo["deviceId"].asText() shouldBe "device-1"
        val photoId = photo["visitPhotoMetaId"].asText()

        val (listed, list) = call(HttpMethod.GET, "$base/photos", bearer)
        listed shouldBe 200
        list["count"].asInt() shouldBe 1
        list["items"][0]["visitPhotoMetaId"].asText() shouldBe photoId

        call(HttpMethod.PUT, "$base/photos/order", bearer, mapOf("orderedIds" to listOf(photoId))).first shouldBe 204

        val (memoStatus, memo) = call(HttpMethod.PUT, "$base/memo", bearer, mapOf("text" to "바다가 좋았다"))
        memoStatus shouldBe 200
        memo["text"].asText() shouldBe "바다가 좋았다"

        call(HttpMethod.DELETE, "$base/photos/$photoId", bearer).first shouldBe 204
        call(HttpMethod.GET, "$base/photos", bearer).second["count"].asInt() shouldBe 0
    }

    @Test
    fun `방문 사진·메모의 빈 값은 400 이다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)
        val base = "/api/v1/trips/$tripId/visits/${newVisit(tripId)}"

        invalidFields(call(HttpMethod.POST, "$base/photos", bearer, mapOf("localAssetId" to " ", "deviceId" to "device-1"))) shouldBe listOf("localAssetId")
        invalidFields(call(HttpMethod.PUT, "$base/memo", bearer, mapOf("text" to ""))) shouldBe listOf("text")
    }

    @Test
    fun `남의 여행의 방문 사진은 404 이고 토큰이 없으면 401 이다`() {
        val (ownerId, _) = newAccount()
        val (_, strangerBearer) = newAccount()
        val tripId = newTrip(ownerId)
        val path = "/api/v1/trips/$tripId/visits/${newVisit(tripId)}/photos"

        call(HttpMethod.GET, path, strangerBearer).first shouldBe 404
        call(HttpMethod.GET, path, null).first shouldBe 401
    }

    // ── 실제 이동 경로 ─────────────────────────────────────────────

    /** 경로 저장은 L2(법정 위치 동의)와 L3(GPS 기록 옵트인)가 둘 다 켜져 있어야 한다(INV-U10-1). */
    private fun grantRouteConsent(accountId: UUID) = jdbc.update(
        "INSERT INTO location_consent_state (account_id, legal_consent, gps_recording_opt_in) VALUES (?, true, true)", accountId,
    )

    @Test
    fun `위치 동의가 없으면 경로를 저장하지 않고 409 와 동의 필요 코드를 준다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)

        val (status, body) = call(
            HttpMethod.PUT, "/api/v1/trips/$tripId/routes/2026-08-11", bearer,
            mapOf("segments" to listOf(SHORT_SEGMENT), "distanceM" to 1200, "rawPointCount" to 40),
        )

        status shouldBe 409
        body["error"]["code"].asText() shouldBe "LOCATION_CONSENT_REQUIRED" // 기기는 이 코드를 보고 원시 표본을 지우고 강등한다
        call(HttpMethod.GET, "/api/v1/trips/$tripId/routes", bearer).second["routes"].size() shouldBe 0
    }

    @Test
    fun `하루 경로를 올리면 같은 값으로 목록에 나온다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)
        grantRouteConsent(accountId)

        val (stored, day) = call(
            HttpMethod.PUT, "/api/v1/trips/$tripId/routes/2026-08-11", bearer,
            mapOf("segments" to listOf(SHORT_SEGMENT), "distanceM" to 1200, "rawPointCount" to 40),
        )
        stored shouldBe 200
        day["date"].asText() shouldBe "2026-08-11"
        day["distanceM"].asInt() shouldBe 1200
        day["distanceClamped"].asBoolean() shouldBe false

        val routes = call(HttpMethod.GET, "/api/v1/trips/$tripId/routes", bearer).second["routes"]
        routes.size() shouldBe 1
        routes[0]["segments"][0].asText() shouldBe SHORT_SEGMENT
    }

    @Test
    fun `경로의 빈 세그먼트·빠진 필수값은 500 이 아니라 400 이다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)
        grantRouteConsent(accountId) // 동의가 없으면 409 가 먼저 나서 검증 경로를 못 본다
        val path = "/api/v1/trips/$tripId/routes/2026-08-11"

        invalidFields(call(HttpMethod.PUT, path, bearer, """{"segments":[null],"distanceM":10,"rawPointCount":1}""")) shouldBe listOf("segments")
        invalidFields(call(HttpMethod.PUT, path, bearer, """{"segments":["abc"],"rawPointCount":1}""")) shouldBe listOf("distanceM")
        invalidFields(call(HttpMethod.PUT, path, bearer, """{"distanceM":10,"rawPointCount":1}""")) shouldBe listOf("segments")
    }

    // ── 자동 방문 기록 ─────────────────────────────────────────────

    @Test
    fun `자동 방문 묶음의 빈 목록 칸·빈 항목·빠진 필수값은 500 이 아니라 400 이다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)
        val path = "/api/v1/trips/$tripId/visits/auto-events"

        invalidFields(call(HttpMethod.POST, path, bearer, """{}""")) shouldBe listOf("events")
        invalidFields(call(HttpMethod.POST, path, bearer, """{"events":[null]}""")) shouldBe listOf("events")
        // 종류는 계약 값(ARRIVE) — 오타면 파싱에서 먼저 400 이 나 eventId 검증을 지나지 못한다
        invalidFields(
            call(
                HttpMethod.POST, path, bearer,
                """{"events":[{"kind":"ARRIVE","slotKey":"2026-08-11#x","poiId":"${UUID.randomUUID()}","occurredAt":"2026-08-11T02:00:00Z"}]}""",
            ),
        ) shouldBe listOf("events[0].eventId")
        // 한 번에 받는 상한(MAX_BATCH) 초과
        val event = """{"eventId":"%s","kind":"ARRIVE","slotKey":"2026-08-11#x","poiId":"${UUID.randomUUID()}","occurredAt":"2026-08-11T02:00:00Z"}"""
        val tooMany = (1..AutoVisitService.MAX_BATCH + 1).joinToString(",", "[", "]") { event.format(UUID.randomUUID()) }
        invalidFields(call(HttpMethod.POST, path, bearer, """{"events":$tooMany}""")) shouldBe listOf("events")
    }

    @Test
    fun `없는 방문의 자동 기록 되돌리기는 404 다`() {
        val (accountId, bearer) = newAccount()
        val tripId = newTrip(accountId)

        call(HttpMethod.POST, "/api/v1/trips/$tripId/visits/${UUID.randomUUID()}/revert-auto", bearer).first shouldBe 404
    }

    // ── 푸시 토큰 등록 ─────────────────────────────────────────────

    @Test
    fun `푸시 토큰을 등록하면 토큰 자체는 돌려주지 않고 기기 정보만 준다`() {
        val (_, bearer) = newAccount()

        val (status, body) = call(
            HttpMethod.POST, "/api/v1/me/push-tokens", bearer,
            mapOf("token" to "ExponentPushToken[${UUID.randomUUID()}]", "deviceId" to "device-1", "platform" to "IOS", "osPermission" to "GRANTED"),
        )

        status shouldBe 200
        body["deviceId"].asText() shouldBe "device-1"
        body["platform"].asText() shouldBe "IOS"
        body["osPermission"].asText() shouldBe "GRANTED"
        body.has("token") shouldBe false
        body.has("deliverable") shouldBe true // 계약 required
    }

    @Test
    fun `푸시 토큰 등록의 빈 토큰·빠진 플랫폼은 400 이다`() {
        val (_, bearer) = newAccount()

        invalidFields(call(HttpMethod.POST, "/api/v1/me/push-tokens", bearer, mapOf("token" to "", "platform" to "IOS"))) shouldBe listOf("token")
        // platform 은 Kotlin 비널 인자라 본문 파싱에서 막힌다(그것 말고 막는 장치가 없다) — 그래서 fields 가 없다
        invalidFields(call(HttpMethod.POST, "/api/v1/me/push-tokens", bearer, """{"token":"ExponentPushToken[x]"}""")) shouldBe null
    }
}
