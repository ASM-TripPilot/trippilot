package com.trippilot.app.web

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.security.AccessTokenIssuer
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import io.kotest.assertions.withClue
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.web.client.RestClient
import java.time.Instant

/**
 * 지운 여행은 **주인에게도** 다른 모듈 경로에서 없다(404). 소프트 삭제라 행이 남아, 이 판정은 `TripPeriodFacade` 의
 * `deletedAt` 검사 하나에 달려 있다 — 뮤테이션(2026-12-23)으로 그 검사를 빼도 app IT 가 하나도 안 깨졌다.
 * 타 계정 404(IDOR)는 모듈별 IT 가 이미 본다. 여기는 주인·삭제 축이다.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class DeletedTripAccessIT : AbstractPostgresIntegrationTest() {

    @Value("\${local.server.port}")
    private var port: Int = 0

    @Autowired private lateinit var accessTokenIssuer: AccessTokenIssuer
    @Autowired private lateinit var accounts: AccountRepository

    private val json = ObjectMapper()

    private fun call(method: HttpMethod, path: String, bearer: String, body: String? = null): Pair<Int, JsonNode> {
        val spec = RestClient.builder().baseUrl("http://localhost:$port").build().method(method).uri(path)
            .header("Authorization", "Bearer $bearer")
        body?.let { spec.contentType(MediaType.APPLICATION_JSON).body(it) }
        val res = spec.retrieve().onStatus({ it.is4xxClientError || it.is5xxServerError }, { _, _ -> })
            .toEntity(String::class.java)
        val parsed = res.body?.takeIf { it.isNotBlank() }?.let { json.readTree(it) } ?: json.createObjectNode()
        return res.statusCode.value() to parsed
    }

    private fun newToken(): String {
        val account = accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, Instant.parse("2026-08-01T00:00:00Z")))
        return accessTokenIssuer.issue(account.id.value.toString()).value
    }

    @Test
    fun `지운 여행은 주인에게도 이력·일정·기록·방문 경로에서 404 다`() {
        val token = newToken()
        val body = """{"startDate":"2026-08-01","endDate":"2026-08-01","party":2,
            "destinations":[{"seq":0,"region":"제주","nights":0}],"preferenceSnapshot":{}}""".trimIndent()
        val trip = call(HttpMethod.POST, "/api/v1/trips", token, body).second["tripId"].asText()
        call(HttpMethod.POST, "/api/v1/trips/$trip/itinerary", token).first shouldBe 201
        // 퍼사드(findPeriod)를 거치는 다른 모듈 경로들 — 지우기 전에는 전부 200 이어야 판정이 의미 있다.
        val paths = listOf(
            "/api/v1/trips/$trip/change-log",          // change-log
            "/api/v1/trips/$trip/itinerary",           // itinerary-generation
            "/api/v1/trips/$trip/records",             // archive
            "/api/v1/trips/$trip/visits/days/2026-08-01", // archive
        )
        paths.forEach { withClue("삭제 전 $it") { call(HttpMethod.GET, it, token).first shouldBe 200 } }

        call(HttpMethod.DELETE, "/api/v1/trips/$trip", token).first shouldBe 204

        paths.forEach { withClue("삭제 후 $it") { call(HttpMethod.GET, it, token).first shouldBe 404 } }
    }
}
