package com.trippilot.app.web

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.auth.domain.Provider
import com.trippilot.auth.domain.SocialProfile
import com.trippilot.auth.domain.port.SocialAuthPort
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import io.kotest.assertions.withClue
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldNotBeBlank
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.http.client.JdkClientHttpRequestFactory
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.web.client.RestClient
import java.util.UUID

/**
 * TRIP-158 — 계정 삭제 라이프사이클 E2E. 로그인→GET /me→삭제요청(세션폐기·GPS파기)→철회→재요청 409→미존재 404.
 * 제공자는 Fake(D37). 소셜 로그인으로 액세스+리프레시 토큰을 얻는다.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class AccountDeletionApiIT : AbstractPostgresIntegrationTest() {

    @Value("\${local.server.port}")
    private var port: Int = 0

    private val json = ObjectMapper()

    @Autowired private lateinit var jdbc: JdbcTemplate

    private fun client() = RestClient.builder()
        .requestFactory(JdkClientHttpRequestFactory())
        .baseUrl("http://localhost:$port")
        .build()

    private fun call(method: HttpMethod, path: String, bearer: String? = null, body: String? = null): Pair<Int, JsonNode> {
        val spec = client().method(method).uri(path)
        bearer?.let { spec.header("Authorization", "Bearer $it") }
        body?.let { spec.contentType(MediaType.APPLICATION_JSON).body(it) }
        val res = spec.retrieve()
            .onStatus({ it.is4xxClientError || it.is5xxServerError }, { _, _ -> })
            .toEntity(String::class.java)
        val parsed = res.body?.takeIf { it.isNotBlank() }?.let { json.readTree(it) } ?: json.createObjectNode()
        return res.statusCode.value() to parsed
    }

    /** 신규 소셜 로그인 → (accessToken, refreshToken). */
    private fun login(): Pair<String, String> {
        val (status, body) = call(
            HttpMethod.POST, "/api/v1/auth/social/kakao", body =
            """{"authorizationCode":"c","codeVerifier":"v","redirectUri":"trippilot://auth","ageConfirmation":{"method":"SELF_DECLARED"}}""",
        )
        status shouldBe 200
        return body["accessToken"].asText() to body["refreshToken"].asText()
    }

    @Test
    fun `GET me 는 상태·소셜제공자를 반환`() {
        val (access, _) = login()
        val (status, body) = call(HttpMethod.GET, "/api/v1/me", access)
        status shouldBe 200
        body["status"].asText() shouldBe "ACTIVE"
        body["socialProviders"].map { it.asText() } shouldBe listOf("KAKAO")
    }

    @Test
    fun `삭제 요청은 유예 예약을 만들고 세션을 폐기한다`() {
        val (access, refresh) = login()

        val (status, body) = call(HttpMethod.POST, "/api/v1/me/deletion", access)
        status shouldBe 200
        body["purgeAt"].textValue().shouldNotBeBlank()
        body["cascadeSummary"]["legallyRetained"].map { it.asText() } shouldBe listOf("CONSENT_RECORD", "LOCATION_LEGAL_LOG")

        // 세션 폐기 — 리프레시 토큰으로 갱신 시 401
        call(HttpMethod.POST, "/api/v1/auth/token/refresh", body = """{"refreshToken":"$refresh"}""").first shouldBe 401

        // 상태 DELETION_PENDING (액세스 토큰은 무상태라 만료 전까지 유효)
        call(HttpMethod.GET, "/api/v1/me", access).second["status"].asText() shouldBe "DELETION_PENDING"
    }

    @Test
    fun `철회하면 ACTIVE 로 복원된다`() {
        val (access, _) = login()
        call(HttpMethod.POST, "/api/v1/me/deletion", access).first shouldBe 200

        call(HttpMethod.DELETE, "/api/v1/me/deletion", access).first shouldBe 200
        call(HttpMethod.GET, "/api/v1/me", access).second["status"].asText() shouldBe "ACTIVE"
    }

    @Test
    fun `이미 진행 중이면 재요청은 409`() {
        val (access, _) = login()
        call(HttpMethod.POST, "/api/v1/me/deletion", access).first shouldBe 200
        call(HttpMethod.POST, "/api/v1/me/deletion", access).first shouldBe 409
    }

    /**
     * 모양이 깨진 옛 고지 요약(TRIP-1476 계열). 수정 전: 값이 목록이 아니거나 최상위가 객체가 아니면 Hibernate 적재에서 던져 재요청·**철회**가 500 —
     * 철회를 못 하면 30일 뒤 계정이 파기된다. 철회 저장은 요청 때 고지한 기록을 덮지 않는다.
     */
    @Test
    fun `고지 요약이 깨져 있어도 재요청은 409, 철회는 200 이고 저장된 요약은 그대로다`() {
        for (summary in listOf("[]", "\"x\"", "null", """{"purgeScheduled":"TRIP","legallyRetained":[1,{"a":1}]}""")) withClue(summary) {
            val (access, _) = login()
            val accountId = call(HttpMethod.GET, "/api/v1/me", access).second["accountId"].asText()
            call(HttpMethod.POST, "/api/v1/me/deletion", access).first shouldBe 200
            jdbc.update("UPDATE deletion_schedule SET cascade_summary = ?::jsonb WHERE account_id = ?::uuid", summary, accountId)

            call(HttpMethod.POST, "/api/v1/me/deletion", access).first shouldBe 409
            call(HttpMethod.DELETE, "/api/v1/me/deletion", access).first shouldBe 200
            call(HttpMethod.GET, "/api/v1/me", access).second["status"].asText() shouldBe "ACTIVE"
            jdbc.queryForObject("SELECT cascade_summary::text FROM deletion_schedule WHERE account_id = ?::uuid", String::class.java, accountId)
                .let { json.readTree(it) } shouldBe json.readTree(summary)
        }
    }

    @Test
    fun `활성 예약이 없으면 철회는 404`() {
        val (access, _) = login()
        call(HttpMethod.DELETE, "/api/v1/me/deletion", access).first shouldBe 404
    }

    @TestConfiguration
    class FakeProviderConfig {
        @Bean
        @Primary
        fun fakeSocialAuthPort(): SocialAuthPort = object : SocialAuthPort {
            override fun exchange(provider: Provider, authorizationCode: String, codeVerifier: String, redirectUri: String) =
                SocialProfile(provider, "sub-${UUID.randomUUID()}", "user-${UUID.randomUUID()}@example.com")

            override fun authenticateWithAccessToken(provider: Provider, accessToken: String) =
                SocialProfile(provider, "sub-${UUID.randomUUID()}", "user-${UUID.randomUUID()}@example.com")
        }
    }
}
