package com.trippilot.auth.adapter.out.external

import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.longs.shouldBeLessThan
import io.kotest.matchers.shouldBe
import io.kotest.matchers.types.shouldBeInstanceOf
import org.springframework.web.client.ResourceAccessException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.time.Duration
import kotlin.concurrent.thread
import kotlin.system.measureTimeMillis

/**
 * OAuth 클라이언트용 공유 빌더의 타임아웃 — **실 소켓으로만 드러난다**(`MockRestServiceServer` 는 소켓을 타지 않는다).
 *
 * IdP 가 죽으면 연결 거부로 즉시 실패하지만, **느려지기만 하면** 타임아웃이 없는 한 로그인 요청 스레드가
 * 무한히 물린다. 로그인은 사용자가 기다리는 동기 경로라 이 상태가 그대로 체감된다.
 */
class AuthExternalConfigurationTest : StringSpec({

    "응답하지 않는 IdP 에 로그인 스레드가 물리지 않는다" {
        val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
        val held = mutableListOf<Socket>()
        // 연결은 받아주고 한 바이트도 쓰지 않는다.
        val accepter = thread(isDaemon = true) { runCatching { while (true) held += server.accept() } }
        try {
            val client = AuthExternalConfiguration().restClientBuilder(SHORT, SHORT).build()

            lateinit var thrown: ResourceAccessException
            val elapsed = measureTimeMillis {
                thrown = shouldThrow<ResourceAccessException> {
                    client.get()
                        .uri(URI.create("http://127.0.0.1:${server.localPort}/oauth2/token"))
                        .retrieve()
                        .body(String::class.java)
                }
            }

            thrown.cause.shouldBeInstanceOf<SocketTimeoutException>()
            elapsed shouldBeLessThan UPPER_BOUND_MS
        } finally {
            held.forEach { runCatching { it.close() } }
            server.close()
            accepter.interrupt()
        }
    }

    /**
     * Apple JWKS 조회는 **다른 클라이언트**를 탄다 — `NimbusJwtDecoder` 가 `RestOperations` 만 받아
     * 위 `RestClient.Builder` 를 못 쓰기 때문이다. 그래서 같은 실패가 그쪽에 따로 열려 있다:
     * Apple 이 연결은 받고 응답을 안 주면 애플 로그인 스레드가 무한히 물린다.
     *
     * 이 테스트가 없던 동안 `appleJwksRestTemplate` 의 타임아웃은 지워도 전 빌드가 초록이었다
     * (적대적 리뷰 실측 — KDoc 은 "테스트가 같은 코드를 태운다"고 적고 있었지만 호출자가 0이었다).
     */
    "Apple JWKS 조회도 응답하지 않는 서버에 물리지 않는다" {
        val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
        val held = mutableListOf<Socket>()
        val accepter = thread(isDaemon = true) { runCatching { while (true) held += server.accept() } }
        try {
            val jwks = AuthExternalConfiguration().appleJwksRestTemplate(SHORT, SHORT)

            lateinit var thrown: ResourceAccessException
            val elapsed = measureTimeMillis {
                thrown = shouldThrow<ResourceAccessException> {
                    jwks.getForObject(
                        URI.create("http://127.0.0.1:${server.localPort}/auth/keys"),
                        String::class.java,
                    )
                }
            }

            thrown.cause.shouldBeInstanceOf<SocketTimeoutException>()
            elapsed shouldBeLessThan UPPER_BOUND_MS
        } finally {
            held.forEach { runCatching { it.close() } }
            server.close()
            accepter.interrupt()
        }
    }

    /**
     * 위 테스트는 `internal` 2-인자 오버로드를 태운다 — **Spring 이 실제로 부르는 것은 인자 없는
     * `@Bean`** 이고, 둘을 잇는 줄에는 단언이 없었다. 그래서 `@Bean` 본문을 `RestTemplate()` 으로
     * 바꾸면 타임아웃이 둘 다 사라지는데 전 빌드가 초록이었다(적대적 리뷰 실측).
     *
     * 느린 이유가 곧 재는 내용이다 — **운영 상수(5초)로 실제로 끊기는지**를 보므로 이 테스트는
     * 그만큼 걸린다. 짧은 값으로 바꾸면 위 테스트와 같은 것을 두 번 재게 된다.
     */
    "운영 @Bean 이 실제로 타임아웃을 달고 나온다 — 인자 없는 경로" {
        val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
        val held = mutableListOf<Socket>()
        val accepter = thread(isDaemon = true) { runCatching { while (true) held += server.accept() } }
        try {
            val jwks = AuthExternalConfiguration().appleJwksRestTemplate()

            lateinit var thrown: ResourceAccessException
            val elapsed = measureTimeMillis {
                thrown = shouldThrow<ResourceAccessException> {
                    jwks.getForObject(
                        URI.create("http://127.0.0.1:${server.localPort}/auth/keys"),
                        String::class.java,
                    )
                }
            }

            thrown.cause.shouldBeInstanceOf<SocketTimeoutException>()
            // 운영 READ_TIMEOUT(5초)으로 끊겼는지 — 무한도 아니고 다른 값도 아니다.
            elapsed shouldBeLessThan AuthExternalConfiguration.READ_TIMEOUT.toMillis() * 2
        } finally {
            held.forEach { runCatching { it.close() } }
            server.close()
            accepter.interrupt()
        }
    }

    "운영 상수는 3초·5초다" {
        AuthExternalConfiguration.CONNECT_TIMEOUT shouldBe Duration.ofSeconds(3)
        AuthExternalConfiguration.READ_TIMEOUT shouldBe Duration.ofSeconds(5)
    }
}) {
    private companion object {
        private val SHORT: Duration = Duration.ofMillis(300)
        private const val UPPER_BOUND_MS = 5_000L
    }
}
