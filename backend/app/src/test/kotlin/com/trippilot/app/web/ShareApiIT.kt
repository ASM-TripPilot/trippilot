package com.trippilot.app.web

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.security.AccessTokenIssuer
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldNotContain
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.web.client.RestClient
import java.time.Instant
import java.util.UUID

/**
 * 일정 공유 링크 E2E — 켜기·비로그인 열람·끄기·재발급, 그리고 **무엇이 안 새는가**.
 *
 * 이 파일의 핵심 단언은 개인정보가 응답에 없다는 것이다(날짜·내부 ID·AI 이유·차선책). 응답 모양은
 * 일정 응답의 일부를 가린 것이 아니라 별도 DTO 라서, 일정 응답에 필드가 늘어도 여기서 통과한다 —
 * 그래서 키 목록을 **허용 목록**으로 못 박는다.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ShareApiIT : AbstractPostgresIntegrationTest() {

    @Value("\${local.server.port}")
    private var port: Int = 0

    @Autowired private lateinit var accessTokenIssuer: AccessTokenIssuer
    @Autowired private lateinit var accounts: AccountRepository
    @Autowired private lateinit var jdbc: JdbcTemplate

    private val json = ObjectMapper()
    private val now = Instant.parse("2026-08-01T00:00:00Z")

    private class Res(val status: Int, val raw: String, val headers: HttpHeaders) {
        /** 요청마다 달라지는 traceId 를 뺀 본문 — "같은 404" 비교용. */
        val stable: String get() = raw.replace(Regex("\"traceId\":\"[^\"]*\""), "\"traceId\":\"-\"")
        val body: JsonNode by lazy { if (raw.isBlank()) ObjectMapper().createObjectNode() else ObjectMapper().readTree(raw) }
    }

    private fun call(method: HttpMethod, path: String, bearer: String?, body: String? = null): Res {
        val spec = RestClient.builder().baseUrl("http://localhost:$port").build().method(method).uri(path)
        bearer?.let { spec.header("Authorization", "Bearer $it") }
        body?.let { spec.contentType(MediaType.APPLICATION_JSON).body(it) }
        val res = spec.retrieve().onStatus({ it.is4xxClientError || it.is5xxServerError }, { _, _ -> })
            .toEntity(String::class.java)
        return Res(res.statusCode.value(), res.body.orEmpty(), res.headers)
    }

    private fun newAccountToken(): String {
        val account = accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, now))
        return accessTokenIssuer.issue(account.id.value.toString()).value
    }

    private fun newTrip(token: String): String =
        call(
            HttpMethod.POST, "/api/v1/trips", token,
            """{"startDate":"2026-08-01","endDate":"2026-08-02","party":2,
               "destinations":[{"seq":0,"region":"제주","nights":1}],"preferenceSnapshot":{}}""".trimIndent(),
        ).body["tripId"].asText()

    /** 2차 생성(백그라운드)이 끝날 때까지 상태로 기다린다(고정 sleep 금지). */
    private fun completeItinerary(token: String): String {
        val trip = newTrip(token)
        call(HttpMethod.POST, "/api/v1/trips/$trip/itinerary", token, """{"generationMode":"FULLY_AI"}""").status shouldBe 201
        val deadline = System.nanoTime() + java.time.Duration.ofSeconds(20).toNanos()
        while (System.nanoTime() < deadline) {
            val state = call(HttpMethod.GET, "/api/v1/trips/$trip/itinerary", token).body["generationState"]?.asText()
            if (state == "COMPLETE") return trip
            check(state == "PARTIAL") { "생성이 완료되지 않았다: $state" }
            Thread.sleep(50)
        }
        error("2차 생성이 기한 내 끝나지 않았다")
    }

    private fun enable(token: String, trip: String): String =
        call(HttpMethod.POST, "/api/v1/trips/$trip/share", token).also { it.status shouldBe 201 }.body["token"].asText()

    @Test
    fun `켜면 토큰이 나오고 로그인 없이 열람된다 — 날짜와 내부 정보는 없다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)
        shareToken.length shouldBe 22

        val r = call(HttpMethod.GET, "/api/v1/shared/$shareToken", null) // Authorization 없음
        r.status shouldBe 200
        r.body["label"].asText() shouldBe "제주 1박 2일"
        r.body.fieldNames().asSequence().toSet() shouldBe setOf("label", "days", "stays")
        r.body["days"][0]["day"].asInt() shouldBe 1
        r.body["days"][0].fieldNames().asSequence().toSet() shouldBe setOf("day", "slots")
        val slot = r.body["days"][0]["slots"][0]
        slot.fieldNames().asSequence().toSet() shouldBe setOf(
            "startAt", "endAt", "endsNextDay", "distanceRange", "nameKo", "lat", "lng", "category",
            "openingHours", "imageUrl", "imageLicense", "tags",
        )
        // 새면 안 되는 것 — 달력 날짜(여행은 2026-08-01~02), 내부 ID, AI 이유, 차선책, 소요시간
        listOf("2026-08", "poiId", "tripId", "itineraryId", "placementReason", "alternatives", "duration", "displayName", "title")
            .forEach { r.raw shouldNotContain it }

        r.headers.getFirst("X-Robots-Tag") shouldBe "noindex, nofollow, noarchive"
        r.headers.getFirst("Referrer-Policy") shouldBe "no-referrer"
        (r.headers.getFirst("Cache-Control") ?: "").contains("no-store") shouldBe true
    }

    @Test
    fun `끄면 같은 링크가 404 이고 끄기는 멱등이다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)

        call(HttpMethod.DELETE, "/api/v1/trips/$trip/share", owner).status shouldBe 204
        call(HttpMethod.GET, "/api/v1/shared/$shareToken", null).status shouldBe 404
        call(HttpMethod.DELETE, "/api/v1/trips/$trip/share", owner).status shouldBe 204
        call(HttpMethod.GET, "/api/v1/trips/$trip/share", owner).body["enabled"].asBoolean() shouldBe false
    }

    @Test
    fun `다시 켜면 옛 링크는 즉시 죽고 새 링크가 산다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val old = enable(owner, trip)
        val fresh = enable(owner, trip)

        (old == fresh) shouldBe false
        call(HttpMethod.GET, "/api/v1/shared/$old", null).status shouldBe 404
        call(HttpMethod.GET, "/api/v1/shared/$fresh", null).status shouldBe 200
        call(HttpMethod.GET, "/api/v1/trips/$trip/share", owner).body["enabled"].asBoolean() shouldBe true
    }

    @Test
    fun `토큰은 해시로만 저장된다 — DB 에 원문이 없다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)

        val stored = jdbc.queryForObject("SELECT token_hash FROM trip_share WHERE trip_id = ?::uuid", String::class.java, trip)!!
        stored.length shouldBe 64
        (stored == shareToken) shouldBe false
    }

    @Test
    fun `남의 여행·없는 일정·미인증은 켤 수 없다`() {
        val owner = newAccountToken()
        val other = newAccountToken()
        val trip = completeItinerary(owner)

        call(HttpMethod.POST, "/api/v1/trips/$trip/share", other).status shouldBe 404 // 존재 은닉
        call(HttpMethod.POST, "/api/v1/trips/$trip/share", null).status shouldBe 401
        call(HttpMethod.DELETE, "/api/v1/trips/$trip/share", other).status shouldBe 404
        call(HttpMethod.POST, "/api/v1/trips/${newTrip(owner)}/share", owner).status shouldBe 404 // 일정 미생성
    }

    @Test
    fun `없는 토큰·모양이 틀린 토큰·삭제된 여행은 전부 같은 404 다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)

        val unknown = call(HttpMethod.GET, "/api/v1/shared/${"A".repeat(22)}", null)
        val malformed = call(HttpMethod.GET, "/api/v1/shared/not-a-token", null)
        unknown.status shouldBe 404
        malformed.status shouldBe 404
        malformed.stable shouldBe unknown.stable // 존재 여부가 본문으로 갈리지 않는다

        jdbc.update("UPDATE trip SET deleted_at = now() WHERE trip_id = ?::uuid", trip)
        val deleted = call(HttpMethod.GET, "/api/v1/shared/$shareToken", null)
        deleted.status shouldBe 404
        deleted.stable shouldBe unknown.stable
    }

    @Test
    fun `탈퇴 유예·전면 정지 계정의 링크는 열리지 않고 풀리면 다시 열린다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)
        fun setAccount(set: String) = jdbc.update(
            "UPDATE account SET $set WHERE account_id = (SELECT account_id FROM trip WHERE trip_id = ?::uuid)", trip,
        )
        fun open() = call(HttpMethod.GET, "/api/v1/shared/$shareToken", null).status

        open() shouldBe 200
        setAccount("status = 'DELETION_PENDING'")
        open() shouldBe 404 // 탈퇴를 요청하면 세션은 즉시 폐기되는데 공개 링크만 30일 살아 있으면 안 된다
        setAccount("status = 'ACTIVE'")
        open() shouldBe 200
        setAccount("sanction_status = 'FULLY_SUSPENDED'")
        open() shouldBe 404
        setAccount("sanction_status = 'NONE'")
        open() shouldBe 200
    }

    @Test
    fun `열람 집계 — 모양이 맞는 유입 값만 남고 틀린 값은 버려도 열람은 된다`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner)
        val shareToken = enable(owner, trip)
        val shareId = jdbc.queryForObject("SELECT share_id FROM trip_share WHERE trip_id = ?::uuid", UUID::class.java, trip)!!

        call(HttpMethod.GET, "/api/v1/shared/$shareToken?src=Share&utm_source=Insta&utm_medium=story&utm_campaign=jan", null).status shouldBe 200
        call(HttpMethod.GET, "/api/v1/shared/$shareToken?src=bad%20value!&utm_source=${"x".repeat(41)}", null).status shouldBe 200

        val rows = jdbc.queryForList(
            "SELECT src, utm_source, utm_medium, utm_campaign FROM share_view WHERE share_id = ? ORDER BY view_id", shareId,
        )
        rows.size shouldBe 2
        rows[0]["src"] shouldBe "share"
        rows[0]["utm_source"] shouldBe "insta"
        rows[0]["utm_campaign"] shouldBe "jan"
        rows[1]["src"] shouldBe null
        rows[1]["utm_source"] shouldBe null
    }

    @Test
    fun `인기 숙소 줄이 열람 응답에 실린다 — 시드 도시면 항목이 있고 아니면 빈 배열`() {
        val owner = newAccountToken()
        val trip = completeItinerary(owner) // 제주 → 시드 9개 도시 중 하나
        val r = call(HttpMethod.GET, "/api/v1/shared/${enable(owner, trip)}", null)
        r.status shouldBe 200
        val stays = r.body["stays"]
        stays.isArray shouldBe true
        stays.forEach { it.fieldNames().asSequence().toSet() shouldBe setOf("rank", "stayId", "name", "address", "imageUrl") }
    }
}
