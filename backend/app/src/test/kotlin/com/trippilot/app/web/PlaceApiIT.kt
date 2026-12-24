package com.trippilot.app.web

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.placedata.application.PoiCollectionService
import com.trippilot.placedata.domain.Area
import com.trippilot.security.AccessTokenIssuer
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import io.kotest.matchers.collections.shouldContain
import io.kotest.matchers.collections.shouldNotContain
import io.kotest.matchers.ints.shouldBeGreaterThan
import io.kotest.matchers.ints.shouldBeLessThanOrEqual
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.http.HttpMethod
import org.springframework.http.client.JdkClientHttpRequestFactory
import org.springframework.web.client.RestClient
import java.time.Instant

/**
 * TRIP-212 — place-data 탐색 API E2E. 시드 POI 조회 + 수집 게이트(INV-1) 실증(좌표 미확보 배제) + ACTIVE-only.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class PlaceApiIT : AbstractPostgresIntegrationTest() {

    @Autowired private lateinit var cleanupJdbc: JdbcTemplate

    /**
     * **넣은 것을 치운다.** Testcontainers 는 전 IT 가 공유하는 싱글톤이고, 여기 쓰기는 트랜잭션
     * 롤백이 닿지 않는다. 수집 스텁이 만드는 행은 시드와 **이름이 같아** 후보풀에 같은 장소가 두 벌 쌓인다.
     *
     * 무서운 점은 발현 시점이다 — 테스트를 **추가하기만 해도** 실행 순서가 바뀌어 몇 달 잠복하던
     * 오염이 무관한 PR 에서 터진다(PR #241 실측).
     */
    @AfterEach
    fun cleanUpOwnRows() {
        cleanupJdbc.update("DELETE FROM poi WHERE source = 'MANUAL' AND source_ref IS NULL AND poi_id::text NOT LIKE 'e0000000-%'")
    }

    @Value("\${local.server.port}")
    private var port: Int = 0

    @Autowired private lateinit var accessTokenIssuer: AccessTokenIssuer
    @Autowired private lateinit var accounts: AccountRepository
    @Autowired private lateinit var collection: PoiCollectionService

    private val json = ObjectMapper()
    private val now = Instant.parse("2026-07-31T00:00:00Z")

    private fun call(path: String, bearer: String?): Pair<Int, JsonNode> {
        val spec = RestClient.builder()
            .requestFactory(JdkClientHttpRequestFactory())
            .baseUrl("http://localhost:$port")
            .build()
            .method(HttpMethod.GET).uri(path)
        bearer?.let { spec.header("Authorization", "Bearer $it") }
        val res = spec.retrieve().onStatus({ it.is4xxClientError || it.is5xxServerError }, { _, _ -> })
            .toEntity(String::class.java)
        val parsed = res.body?.takeIf { it.isNotBlank() }?.let { json.readTree(it) } ?: json.createObjectNode()
        return res.statusCode.value() to parsed
    }

    private fun newToken(): String {
        val account = accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, now))
        return accessTokenIssuer.issue(account.id.value.toString()).value
    }

    /** 응답이 `{items, nextCursor}` 객체다(TRIP-503) — 배열이 아니다. */
    private fun JsonNode.names() = this["items"].let { arr -> (0 until arr.size()).map { arr[it]["nameKo"].asText() } }

    private fun JsonNode.nextCursor(): String? = this["nextCursor"]?.takeIf { !it.isNull }?.asText()

    @Test
    fun `인증 없으면 401`() {
        call("/api/v1/places?region=제주", null).first shouldBe 401
    }

    @Test
    fun `시드된 제주 POI 조회(ACTIVE)`() {
        val (status, body) = call("/api/v1/places?region=제주", newToken())
        status shouldBe 200
        body.names().contains("성산일출봉") shouldBe true
        (0 until body["items"].size()).all { !body["items"][it]["category"].textValue().isNullOrBlank() } shouldBe true
    }

    @Test
    fun `수집 후 조회 — 게이트 통과분만(좌표 미확보 배제)`() {
        collection.collect(Area("부산")) // 스텁: 자갈치·해운대·감천 + 좌표없는후보(배제)
        val body = call("/api/v1/places?region=부산", newToken()).second
        val names = body.names()
        names.contains("자갈치시장") shouldBe true
        names.contains("해운대해수욕장") shouldBe true
        names.contains("좌표없는후보") shouldBe false // INV-1: 후보풀 미통과
    }

    @Test
    fun `카테고리 필터 — 부산 맛집`() {
        collection.collect(Area("부산"))
        val body = call("/api/v1/places?region=부산&category=맛집", newToken()).second
        (0 until body["items"].size()).all { body["items"][it]["category"].asText() == "맛집" } shouldBe true
        body.names().contains("자갈치시장") shouldBe true
    }
    /**
     * **동명이구가 섞이지 않는다**(TRIP-503).
     *
     * 이름(`poi.region`)으로 거르던 시절, `동구` 는 대전·대구·광주·부산에 모두 있어 네 도시가 한 목록에
     * 섞여 나왔다(실측 118건). 사용자가 대전 동구를 골라도 부산 것이 보인다 — 상한 문제가 아니라
     * **틀린 결과**다. 코드 접두사로 거르면 그 이름을 가진 지역들만 정확히 모인다.
     *
     * 실 DB 로만 확인되는 이유: 인메모리 대역은 우리가 넣은 것만 들고 있어 **섞일 다른 도시가 없다.**
     */
    @Test
    fun `같은 이름의 다른 도시 장소가 섞이지 않는다`() {
        val token = newToken()
        val 부산동구 = seedPoi("코드검증-부산동구", 35.13, 129.05, "26170")
        val 대구동구 = seedPoi("코드검증-대구동구", 35.88, 128.63, "27140")

        try {
            val 부산 = call("/api/v1/places?region=부산", token).second.names()
            val 대구 = call("/api/v1/places?region=대구", token).second.names()

            부산 shouldContain "코드검증-부산동구"
            부산 shouldNotContain "코드검증-대구동구"
            대구 shouldContain "코드검증-대구동구"
            대구 shouldNotContain "코드검증-부산동구"
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id in (?, ?)", 부산동구, 대구동구)
        }
    }

    /**
     * **시도를 고르면 그 안 시군구가 전부 잡힌다** — 코드 접두사라 성립한다.
     * 이름 일치 시절에는 적재분 `region` 이 시군구명이라 광역 조회가 거의 비었다(실측 부산 8/149).
     */
    @Test
    fun `시도로 조회하면 하위 시군구 장소까지 잡힌다`() {
        val token = newToken()
        val id = seedPoi("코드검증-해운대", 35.16, 129.16, "26350")

        try {
            call("/api/v1/places?region=부산", token).second.names() shouldContain "코드검증-해운대"
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", id)
        }
    }

    /**
     * **시군구를 고르면 그 구만이다.** 접두사 길이가 어긋나면(예: 시도 2자리로 잘라 비교) 조회가
     * 광역 전체로 조용히 번진다 — 결과가 늘어날 뿐이라 화면만 봐서는 틀린 줄 모른다.
     * 역검증에서 이 변이가 안 잡혀 추가했다.
     */
    @Test
    fun `시군구를 고르면 같은 시도의 다른 구는 안 들어온다`() {
        val token = newToken()
        val 동구 = seedPoi("코드검증-부산동구", 35.13, 129.05, "26170")
        val 해운대구 = seedPoi("코드검증-부산해운대구", 35.16, 129.16, "26350")

        try {
            val got = call("/api/v1/places?region=동구", token).second.names()

            got shouldContain "코드검증-부산동구"
            got shouldNotContain "코드검증-부산해운대구" // 같은 부산이지만 다른 구다
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id in (?, ?)", 동구, 해운대구)
        }
    }

    /** QA O2 — 서울 중구 여행의 목록에 울산·대구 중구 장소가 섞였다. 코드로 물으면 그 구만이다(TRIP-1808). */
    @Test
    fun `코드로 조회하면 동명 시군구가 섞이지 않고 이름 조회는 그대로다`() {
        val token = newToken()
        val ids = listOf("11140" to "서울", "26110" to "부산", "27110" to "대구", "30140" to "대전", "31110" to "울산")
            .map { (code, city) -> seedPoi("코드조회-${city}중구", 36.0, 127.0, code) }

        try {
            fun mine(url: String) = call(url, token).second.names().filter { it.startsWith("코드조회-") }

            mine("/api/v1/places?regionCode=11140") shouldBe listOf("코드조회-서울중구")
            // 이름이 함께 와도 코드가 이긴다 — 이름이 틀려 빈 목록이 되거나 전부로 번지면 안 된다.
            mine("/api/v1/places?regionCode=11140&region=부산") shouldBe listOf("코드조회-서울중구")
            mine("/api/v1/places?regionCode=11140&region=없는지역") shouldBe listOf("코드조회-서울중구")
            // 옛 앱 — 이름만 보내면 지금처럼 그 이름을 가진 지역 전부다.
            mine("/api/v1/places?region=중구").sorted() shouldBe
                listOf("코드조회-대구중구", "코드조회-대전중구", "코드조회-부산중구", "코드조회-서울중구", "코드조회-울산중구")
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /** 강원·경남을 열면 고성군이 둘이다(51820·48820) — 탐색을 넓히며 새로 드러나는 동명이지역. 시도 코드 롤업도 함께 본다. */
    @Test
    fun `고성군은 코드로 갈리고 시도 코드는 그 안 시군구를 잡는다`() {
        val token = newToken()
        val 강원 = seedPoi("코드조회-강원고성", 38.38, 128.46, "51820")
        val 경남 = seedPoi("코드조회-경남고성", 34.97, 128.32, "48820")

        try {
            fun mine(url: String) = call(url, token).second.names().filter { it.startsWith("코드조회-") }

            mine("/api/v1/places?regionCode=51820") shouldBe listOf("코드조회-강원고성")
            mine("/api/v1/places?regionCode=48820") shouldBe listOf("코드조회-경남고성")
            mine("/api/v1/places?regionCode=51") shouldBe listOf("코드조회-강원고성")
            mine("/api/v1/places?region=고성").sorted() shouldBe listOf("코드조회-강원고성", "코드조회-경남고성")
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id in (?, ?)", 강원, 경남)
        }
    }

    /** 지역 조건을 떨어뜨리면 전국이 나간다 — 틀린 형식은 400, 형식만 맞고 없는 코드는 빈 목록이다. */
    @Test
    fun `지역 코드 형식이 틀리면 400 이고 없는 코드는 빈 목록이다`() {
        val token = newToken()
        listOf("", "1", "111", "111400", "abcde", "11,26").forEach {
            call("/api/v1/places?regionCode=$it", token).first shouldBe 400
        }
        call("/api/v1/places?regionCode=11&regionCode=26", token).first shouldBe 400

        val (status, body) = call("/api/v1/places?regionCode=99999", token)
        status shouldBe 200
        body.names().size shouldBe 0
    }

    /**
     * **정렬이 실제로 걸려 있다.** 결정성만 보면 행이 적을 때 우연히 통과한다(역검증에서 `ORDER BY`
     * 제거가 안 잡혔다). 넣은 순서의 역순으로 심어, 서버가 다시 세우는지 본다.
     *
     * 이름은 순수 한글로 고른다 — 콜레이션과 코드포인트 순서가 갈리지 않는 구간이라
     * 이 단정이 환경에 따라 흔들리지 않는다.
     */
    @Test
    fun `이름순으로 세워서 준다`() {
        val token = newToken()
        val ids = listOf("코드검증다", "코드검증나", "코드검증가")
            .map { seedPoi(it, 35.13, 129.05, "26170") } // 심는 순서 = 다,나,가

        try {
            val got = call("/api/v1/places?region=동구", token).second.names()
                .filter { it.startsWith("코드검증") }

            got shouldBe listOf("코드검증가", "코드검증나", "코드검증다")
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /** 모르는 이름에 전국을 돌려주면 화면이 그것을 "그 지역 장소"로 표시한다 — 없다고 말하는 편이 맞다. */
    @Test
    fun `모르는 지역명은 빈 목록이다`() {
        call("/api/v1/places?region=Paris", newToken()).second.names().size shouldBe 0
    }

    /**
     * 정렬이 결정적이어야 뒤에 붙일 페이지네이션(TRIP-502)이 성립한다 — 없으면 행이 중복·누락된다.
     *
     * **자바 정렬과 같은지는 묻지 않는다.** 순서의 주인은 DB 콜레이션이고 그것은 JVM 의 코드포인트
     * 순서와 다를 수 있다(운영 glibc vs 로컬 alpine/musl). 같다고 단정하면 **로컬·CI 는 통과하고
     * 배포 환경에서만 깨지는** 테스트가 된다 — 여기서는 "매번 같은 순서인가"만 묻는다.
     */
    @Test
    fun `같은 조회는 같은 순서를 준다`() {
        val token = newToken()

        val first = call("/api/v1/places?region=제주", token).second.names()
        val second = call("/api/v1/places?region=제주", token).second.names()

        first.size shouldBeGreaterThan 1 // 순서를 논할 수 있는 규모인지 먼저 확인한다
        first shouldBe second
    }

    /** 동명이지역(코드 여러 개)도 **한 쿼리**로 돌아 같은 정렬 권한을 쓴다 — 이름에 따라 순서가 갈리지 않는다. */
    @Test
    fun `동명이지역 조회도 정렬이 결정적이다`() {
        val token = newToken()
        val a = seedPoi("코드검증-부산동구", 35.13, 129.05, "26170")
        val b = seedPoi("코드검증-대구동구", 35.88, 128.63, "27140")

        try {
            val first = call("/api/v1/places?region=동구", token).second.names()
            val second = call("/api/v1/places?region=동구", token).second.names()

            first shouldBe second
            first.size shouldBeGreaterThan 1
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id in (?, ?)", a, b)
        }
    }

    /**
     * **커서로 이어 받아도 하나도 빠지지 않는다**(TRIP-503).
     *
     * 이게 이 기능의 전부다. offset 이 아니라 지점(keyset)을 쓰는 이유가 여기 있는데,
     * **인메모리 대역으로는 확인할 수 없다** — 대역은 JVM 코드포인트 순서로 정렬하고 실 DB 는
     * 콜레이션을 쓴다. 커서 비교와 정렬이 같은 기준인지는 실 DB 에서만 드러난다.
     */
    @Test
    fun `커서로 전부 이어 받으면 한 번에 받은 것과 같다`() {
        val token = newToken()
        val ids = (1..7).map { seedPoi("페이지검증-%02d".format(it), 35.13, 129.05, "26170") }

        try {
            val whole = call("/api/v1/places?region=동구&q=페이지검증", token).second.names()
            whole.size shouldBe 7

            val paged = mutableListOf<String>()
            var cursor: String? = null
            var guard = 0
            do {
                val url = "/api/v1/places?region=동구&q=페이지검증&limit=3" +
                    (cursor?.let { "&cursor=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")
                val body = call(url, token).second
                paged += body.names()
                cursor = body.nextCursor()
                guard++
            } while (cursor != null && guard < 10) // 3장이면 끝난다 — 남으면 커서가 안 나아간 것이다

            cursor shouldBe null

            paged shouldBe whole // 빠짐도 중복도 없다
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /** 마지막 장에는 다음 지점이 없다 — 있으면 화면이 빈 장을 한 번 더 받아 온다. */
    @Test
    fun `더 없으면 다음 지점을 주지 않는다`() {
        val token = newToken()
        val ids = (1..2).map { seedPoi("끝검증-%02d".format(it), 35.13, 129.05, "26170") }

        try {
            val body = call("/api/v1/places?region=동구&q=끝검증&limit=5", token).second
            body.names().size shouldBe 2
            body.nextCursor() shouldBe null
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /**
     * **서버가 검색한다.** 클라가 받은 장 안에서만 거르면 뒷장에 있는 것이 "없다"로 보인다 —
     * 상한이 걸린 목록 위의 클라 필터는 조용히 거짓말을 한다.
     */
    @Test
    fun `이름 검색은 상한 너머의 것도 찾는다`() {
        val token = newToken()
        val ids = (1..5).map { seedPoi("검색검증-%02d".format(it), 35.13, 129.05, "26170") } +
            seedPoi("검색검증-특이한이름", 35.13, 129.05, "26170")

        try {
            // 상한 2로 좁혀도 검색어에 맞는 것을 찾아낸다(클라 필터였다면 첫 2건에 없어 0건이 된다).
            val got = call("/api/v1/places?region=동구&q=특이한이름&limit=2", token).second.names()

            got shouldBe listOf("검색검증-특이한이름")
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /** LIKE 메타문자는 글자 그대로다 — `/regions` 에서 겪은 것과 같은 자리(#251). */
    @Test
    fun `검색어의 와일드카드는 글자 그대로 취급한다`() {
        call("/api/v1/places?q=%25", newToken()).second.names().size shouldBe 0
    }

    /** 망가진 커서를 처음부터로 되돌리면 사용자는 목록이 리셋된 이유를 알 수 없다 — 거절한다. */
    @Test
    fun `망가진 커서는 400 이다`() {
        call("/api/v1/places?cursor=!!!broken!!!", newToken()).first shouldBe 400
    }

    /** 무작위 정렬(TRIP-1570) — seed 없는 random 을 이름순으로 떨어뜨리면 화면은 그것을 "섞었다"고 그린다. */
    @Test
    fun `무작위 정렬에 seed 가 없거나 깨졌거나 모르는 order 면 400 이다`() {
        val token = newToken()
        call("/api/v1/places?order=random", token).first shouldBe 400
        call("/api/v1/places?order=random&seed=%00", token).first shouldBe 400
        call("/api/v1/places?order=shuffle", token).first shouldBe 400
    }

    @Test
    fun `무작위 정렬도 커서로 전부 이어 받으면 한 번에 받은 것과 같다`() {
        val token = newToken()
        val ids = (1..7).map { seedPoi("섞기검증-%02d".format(it), 35.13, 129.05, "26170") }

        try {
            val base = "/api/v1/places?region=동구&q=섞기검증&order=random&seed=e2e-seed"
            val whole = call(base, token).second.names()
            whole.size shouldBe 7

            val paged = mutableListOf<String>()
            var cursor: String? = null
            var guard = 0
            do {
                val url = "$base&limit=3" + (cursor?.let { "&cursor=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")
                val body = call(url, token).second
                paged += body.names()
                cursor = body.nextCursor()
                guard++
            } while (cursor != null && guard < 10)

            paged shouldBe whole
        } finally {
            ids.forEach { cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", it) }
        }
    }

    /** 지역을 안 골라도 전량이 나가지 않는다 — 상한은 요청하지 않아도 걸린다(fail-safe). */
    @Test
    fun `지역을 안 골라도 상한이 걸린다`() {
        val body = call("/api/v1/places", newToken()).second

        body.names().size shouldBeLessThanOrEqual 200
    }

    /**
     * **응답에 시군구 코드(`regionCode`)가 실린다**(TRIP-1042).
     *
     * 화면은 저장 장소를 여행 목적지 코드의 접두사로 맞춰 보고, 앞 2자리로 시도 이름을 붙인다.
     * 표시용 `region`(예: `동구`)만으로는 부산 동구와 대구 동구가 갈리지 않는다.
     * 키 집합을 통째로 대조한다 — 있는 키만 골라 물으면 빠진 키는 영영 안 드러난다(anti-patterns TokenPair).
     */
    @Test
    fun `장소 응답에 regionCode 가 실리고 키 집합이 계약과 같다`() {
        val token = newToken()
        val id = seedPoi("코드응답-부산동구", 35.13, 129.05, "26170")

        try {
            val item = call("/api/v1/places?region=동구&q=코드응답", token).second["items"][0]

            item["regionCode"].asText() shouldBe "26170"
            item.fieldNames().asSequence().toSet() shouldBe setOf(
                "poiId", "nameKo", "category", "lat", "lng", "region", "regionCode",
                "address", // TRIP-1062 · 1003 F — 수집 주소 표면(null=미확보)
                "openingHours", "imageUrl",
                "imageLicense", // V2.88 — 사진의 공공누리 유형(null=모름). TYPE3 이면 앱이 자르지 않는다
                "tags", "savedCount", "dataStatus",
            )
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", id)
        }
    }

    /** 코드를 못 정한 장소는 null 로 나간다 — 서버가 지어내지 않는다(키는 남는다). */
    @Test
    fun `코드 없는 장소는 regionCode 가 null 이다`() {
        val id = seedPoi("코드없음-검증", 35.13, 129.05, null)

        try {
            val item = call("/api/v1/places?q=코드없음-검증", newToken()).second["items"][0]

            item.has("regionCode") shouldBe true
            item["regionCode"].isNull shouldBe true
        } finally {
            cleanupJdbc.update("DELETE FROM poi WHERE poi_id = ?", id)
        }
    }

    /** 지역 코드를 직접 심는다 — 수집 경로는 코드를 붙이지만 이 테스트가 보려는 것은 조회 규칙이다. */
    private fun seedPoi(name: String, lat: Double, lng: Double, regionCode: String?): java.util.UUID {
        val id = java.util.UUID.randomUUID()
        cleanupJdbc.update(
            """
            INSERT INTO poi (poi_id, name_ko, lat, lng, category, region, region_code, data_status, source)
            VALUES (?, ?, ?, ?, '명소', '동구', ?, 'ACTIVE', 'MANUAL')
            """.trimIndent(),
            id, name, lat, lng, regionCode,
        )
        return id
    }

}
