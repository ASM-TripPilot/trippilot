package com.trippilot.app.web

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
import com.trippilot.placedata.api.DestinationCheck
import com.trippilot.placedata.api.DestinationFacade
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.test.annotation.DirtiesContext
import org.springframework.test.context.TestPropertySource
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Instant
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 하루 여행 생성 상한은 **동시 요청에도** 정확해야 한다 — 운영 12/8 공격이 병렬이었다(2분에 1,142건).
 * 세기와 저장 사이가 열려 있으면 같은 수를 본 요청이 함께 통과한다(검수 실측: 동시 60건 → 201 이 59건).
 * 단일 스레드 테스트로는 원리적으로 안 보이는 경합이라 실 HTTP·실 DB 로 동시에 쏜다.
 *
 * 설정 셋의 이유:
 * - **풀을 동시 요청 수보다 크게** — 테스트 기본 풀(4)이면 트랜잭션이 넷씩만 돌아 잠금이 없어도 넘는 수가 0~3건으로
 *   들쭉날쭉하다(실측: 잠금을 빼도 정확히 상한만큼 나와 통과한 판이 있었다). 잠금이 있으면 풀이 커도 줄을 선다.
 * - **상한을 3 으로** — 동시 요청이 상한보다 충분히 많아야 잠금 없는 판이 매번 넘는다. 상한 20 으로 그러려면 풀이 60 을
 *   넘는데, 컨테이너 하나(max_connections 100)를 캐시된 컨텍스트 전부가 나눠 써 뒤 IT 의 기동이 커넥션 슬롯을 못 얻었다(실측).
 * - **[DirtiesContext]** — 이 컨텍스트는 다른 IT 와 설정이 달라 재사용되지 않는다. 캐시에 남으면 큰 풀을 쥔 채 남는다.
 *
 * 목적지 판정은 [TxRecordingDestinations] 로 바꿔 둔다 — 판정이 트랜잭션 밖에서 도는지를 같은 실 배선에서 본다.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@TestPropertySource(
    properties = [
        "spring.datasource.hikari.maximum-pool-size=${CONCURRENT_REQUESTS + 5}",
        "trippilot.trip.daily-create-limit=$DAILY_LIMIT_FOR_TEST",
    ],
)
@DirtiesContext
@Import(TripCreateLimitConcurrencyIT.RecordingDestinationsConfig::class)
class TripCreateLimitConcurrencyIT : AbstractPostgresIntegrationTest() {

    @Value("\${local.server.port}")
    private var port: Int = 0

    @Autowired private lateinit var accessTokenIssuer: AccessTokenIssuer
    @Autowired private lateinit var accounts: AccountRepository
    @Autowired private lateinit var destinations: TxRecordingDestinations

    private val client: HttpClient = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()

    private fun newToken(): String {
        val account = accounts.save(
            Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, Instant.parse("2026-08-01T00:00:00Z")),
        )
        return accessTokenIssuer.issue(account.id.value.toString()).value
    }

    private fun createTrip(token: String): Int = client.send(
        HttpRequest.newBuilder(URI.create("http://localhost:$port/api/v1/trips"))
            .header("Authorization", "Bearer $token").header("Content-Type", "application/json")
            .POST(
                HttpRequest.BodyPublishers.ofString(
                    """{"startDate":"2027-01-10","endDate":"2027-01-12","party":2,"destinations":[{"seq":0,"region":"제주","nights":2}]}""",
                ),
            ).build(),
        HttpResponse.BodyHandlers.discarding(),
    ).statusCode()

    @Test
    fun `한 계정이 동시에 보낸 생성은 하루 상한만큼만 201 이고 나머지는 429 다`() {
        val token = newToken()
        val start = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(CONCURRENT)
        val codes = try {
            (1..CONCURRENT).map { pool.submit<Int> { start.await(); createTrip(token) } }
                .also { start.countDown() }
                .map { it.get(60, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }

        withClue(codes.groupingBy { it }.eachCount()) {
            codes.count { it == 201 } shouldBe DAILY_LIMIT
            codes.count { it == 429 } shouldBe CONCURRENT - DAILY_LIMIT
        }
    }

    /**
     * 카탈로그 밖 이름이면 판정이 지오코딩 HTTP(연결 3초 + 읽기 5초)를 부른다 — 트랜잭션 안에서 돌면 그동안 DB 연결을 쥐어
     * 엉터리 지역명 몇 건으로 풀(운영 10)이 벤더 지연에 묶인다(검수 확정, `DestinationService` 주석이 경고하는 함정).
     */
    @Test
    fun `목적지 판정은 트랜잭션 밖에서 돈다 — 지오코딩을 기다리는 동안 DB 연결을 쥐지 않게`() {
        destinations.inTransaction.clear()

        createTrip(newToken()) shouldBe 201

        destinations.inTransaction.toList() shouldBe listOf(false)
    }

    /** 판정마다 그때 실제 트랜잭션이 열려 있었는지 남긴다. 판정 결과는 늘 지원 지역이다. */
    class TxRecordingDestinations : DestinationFacade {
        val inTransaction = ConcurrentLinkedQueue<Boolean>()

        override fun check(region: String): DestinationCheck {
            inTransaction += TransactionSynchronizationManager.isActualTransactionActive()
            return DestinationCheck.SUPPORTED
        }
    }

    @TestConfiguration
    class RecordingDestinationsConfig {
        @Bean
        @Primary
        fun recordingDestinations() = TxRecordingDestinations()
    }

    private companion object {
        const val CONCURRENT = CONCURRENT_REQUESTS
        const val DAILY_LIMIT = DAILY_LIMIT_FOR_TEST
    }
}

// 어노테이션 인자에서도 읽도록 최상위에 둔다.
private const val CONCURRENT_REQUESTS = 20
private const val DAILY_LIMIT_FOR_TEST = 3
