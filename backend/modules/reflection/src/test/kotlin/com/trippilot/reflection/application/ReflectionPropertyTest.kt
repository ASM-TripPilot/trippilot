package com.trippilot.reflection.application

import com.trippilot.reflection.domain.DistanceSource
import com.trippilot.archive.api.ArchiveDayView
import com.trippilot.archive.api.ArchiveRecordFacade
import com.trippilot.archive.api.ArchiveVisitView
import com.trippilot.core.error.ValidationFailed
import com.trippilot.core.event.DomainEvent
import com.trippilot.core.event.DomainEventPublisher
import com.trippilot.placedata.api.FrozenPoiView
import com.trippilot.placedata.api.PoiSurfaceFacade
import com.trippilot.placedata.api.PoiSurfaceView
import com.trippilot.reflection.adapter.`in`.web.ReflectionResponse
import com.trippilot.reflection.domain.Reflection
import com.trippilot.reflection.domain.ReflectionCard
import com.trippilot.reflection.domain.ReflectionRepository
import com.trippilot.reflection.domain.ReflectionSource
import com.trippilot.testsupport.declaredFieldNames
import com.trippilot.trip.api.TripFacade
import com.trippilot.trip.api.TripPeriod
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.collections.shouldBeEmpty
import io.kotest.matchers.shouldBe
import io.kotest.matchers.shouldNotBe
import io.kotest.matchers.string.shouldNotBeBlank
import io.kotest.property.Arb
import io.kotest.property.arbitrary.arbitrary
import io.kotest.property.arbitrary.boolean
import io.kotest.property.arbitrary.int
import io.kotest.property.arbitrary.of
import io.kotest.property.arbitrary.list
import io.kotest.property.checkAll
import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID

/**
 * 회고 생성의 **블로킹 게이트**(PBT-U5-1 · PBT-U5-5).
 *
 * PBT-U5-1 이 이 유닛에서 가장 중요한 성질이다 — **입력이 무엇이든 결과가 비어 있지 않다.**
 * 예시 몇 개로는 부족하다: 방문·사진·메모·건너뜀·좌표 유무가 곱해져 손으로 고른 케이스가 늘 성긴다.
 * 그리고 실패 모습이 "빈 화면"이라 조용하다 — 예외도 로그도 없다.
 */
class ReflectionPropertyTest : StringSpec({

    val acc = UUID.randomUUID()
    val tripId = UUID.randomUUID()
    val day = LocalDate.parse("2026-08-11")
    val clock: Clock = Clock.fixed(Instant.parse("2026-08-11T12:00:00Z"), ZoneOffset.UTC)

    val trips = object : TripFacade {
        override fun findPeriod(accountId: UUID, tripId: UUID) =
            if (accountId == acc) TripPeriod(day, day.plusDays(2)) else null
        // 목적지가 있어야 AI 를 부른다(ReflectionAgentInput.callable) — AI 갈래를 재는 테스트가 그 앞에서 막히지 않게 둔다.
        override fun findGenerationContext(accountId: UUID, tripId: UUID) = com.trippilot.trip.api.TripGenerationContext(
            day, day.plusDays(2), listOf(com.trippilot.trip.api.TripDestinationRef("제주", null, 2)), null, null, emptyList(),
        )
    }

    /** AI 에 실을 방문이 하나 있는 하루 — AI 를 부르는 갈래를 잴 때 쓴다(방문 0곳이면 부르지 않는다). */
    val shown = UUID.randomUUID()
    val shownSurfaces = object : PoiSurfaceFacade {
        override fun findSurfaces(poiIds: Collection<UUID>) = poiIds.filter { it == shown }
            .associateWith { PoiSurfaceView(it, "성산일출봉", 33.4, 126.9, "자연", "NATURE", null, null, emptyList()) }
        override fun findFrozenSurfaces(poiSnapshotIds: Collection<UUID>) = emptyMap<UUID, FrozenPoiView>()
    }

    class Reflections : ReflectionRepository {
        val stored = mutableMapOf<Pair<UUID, LocalDate>, Reflection>()
        override fun upsert(reflection: Reflection) = reflection.also { stored[it.tripId to it.dayDate] = it }
        var locks = 0
        override fun find(tripId: UUID, dayDate: LocalDate) = stored[tripId to dayDate]
        override fun exists(tripId: UUID, dayDate: LocalDate) = (tripId to dayDate) in stored
        override fun findForUpdate(tripId: UUID, dayDate: LocalDate) = find(tripId, dayDate).also { locks++ }
        override fun findForRedraft(tripId: UUID, dayDate: LocalDate, draft: ReflectionCard, source: ReflectionSource) =
            find(tripId, dayDate)?.copy(draftCard = draft, source = source).also { locks++ }
        override fun findByTrip(tripId: UUID) = stored.values.filter { it.tripId == tripId }.sortedBy { it.dayDate }
    }

    fun shownDay() = object : ArchiveRecordFacade {
        override fun findDailyVisits(tripId: UUID) =
            listOf(ArchiveDayView(day, listOf(ArchiveVisitView(UUID.randomUUID(), shown, Instant.parse("2026-08-11T03:00:00Z"), null, false, 0, false))))
        override fun findRouteDistances(tripId: UUID) = emptyMap<LocalDate, Int>()
    }

    class Sink : DomainEventPublisher {
        val published = mutableListOf<DomainEvent>()
        override fun publish(event: DomainEvent) { published += event }
    }

    fun archiveOf(visits: List<ArchiveVisitView>, routeM: Int? = null) = object : ArchiveRecordFacade {
        override fun findDailyVisits(tripId: UUID) =
            if (visits.isEmpty()) emptyList() else listOf(ArchiveDayView(day, visits))
        override fun findRouteDistances(tripId: UUID) = routeM?.let { mapOf(day to it) } ?: emptyMap()
    }

    /** 좌표를 아는 POI 만 표면을 낸다 — 못 찾는 방문이 섞이는 것이 실제 상황이다. */
    /** [named] 를 주면 그 POI 의 이름을 지정한다 — 이름이 서로를 삼키는 경우를 만들 때 쓴다. */
    fun surfacesOf(known: Map<UUID, Pair<Double, Double>>, named: Map<UUID, String> = emptyMap()) = object : PoiSurfaceFacade {
        override fun findSurfaces(poiIds: Collection<UUID>) = poiIds.mapNotNull { id ->
            known[id]?.let {
                // 전체 id 로 짓는다 — 앞 4자리만 쓰면 1/65536 로 두 장소 이름이 같아져, 건너뛴 이름이 간 이름에 "삼켜져" 강등 단정이 가끔 깨졌다.
                val name = named[id] ?: "장소-$id"
                id to PoiSurfaceView(id, name, it.first, it.second, "카페", "CAFE", null, null, emptyList())
            }
        }.toMap()
        override fun findFrozenSurfaces(poiSnapshotIds: Collection<UUID>) = emptyMap<UUID, FrozenPoiView>()
    }

    /** 방문 한 건 — 건너뜀·사진·메모·좌표 유무를 전부 흔든다. */
    val visitArb: Arb<Pair<ArchiveVisitView, Pair<Double, Double>?>> = arbitrary {
        val poi = UUID.randomUUID()
        val hasCoord = Arb.boolean().bind()
        ArchiveVisitView(
            visitCheckId = UUID.randomUUID(),
            poiId = poi,
            arrivedAt = Instant.parse("2026-08-11T03:00:00Z"),
            completedAt = if (Arb.boolean().bind()) Instant.parse("2026-08-11T04:00:00Z") else null,
            skipped = Arb.boolean().bind(),
            photoCount = Arb.int(0, 5).bind(),
            hasMemo = Arb.boolean().bind(),
        ) to if (hasCoord) (33.0 + Arb.int(0, 100).bind() / 100.0) to (126.0 + Arb.int(0, 100).bind() / 100.0) else null
    }

    /**
     * AI 경계 대역 — **미배선을 값으로 말한다**(null → 규칙 카드). 기본 경로가 이것이라,
     * 이 스펙의 단정들은 폴백 아래 두 단(RULE·BASIC)을 잰다.
     */
    /** payload 가 JSON 이 아닌 카드를 주는 상대. 도메인 검사는 통과한다(제목·원문이 비지 않았다). */
    class BrokenAgent : com.trippilot.reflection.domain.port.ReflectionAgentPort {
        override val enabled = true
        override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
            com.trippilot.reflection.domain.ReflectionCard(
                "ai.daily.v1", "CARD", "제목", "부제", "이건 JSON 이 아니다",
            )
    }

    /** 계약을 어기고 예외를 던지는 상대. 폴백이 그것까지 받아야 한다. */
    class ThrowingAgent : com.trippilot.reflection.domain.port.ReflectionAgentPort {
        override val enabled = true
        override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput): Nothing =
            error("상대가 죽었다")
    }

    /** AI 가 카드를 만들어 준 경우. */
    class CardAgent(private val title: String) : com.trippilot.reflection.domain.port.ReflectionAgentPort {
        override val enabled = true
        override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
            com.trippilot.reflection.domain.ReflectionCard(
                "ai.daily.v1", "CARD", title, "부제",
                """{"template_id":"ai.daily.v1","cover":{"title":"$title"}}""",
            )
    }

    class NoAgent : com.trippilot.reflection.domain.port.ReflectionAgentPort {
        var calls = 0
        override val enabled = false
        override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
            null.also { calls++ }
    }

    /** 사용자가 보내는 카드 원문 — 편집 단위는 카드 통째다(BR-U5-35). */
    fun userCard(title: String) =
        """{"template_id":"user.edit.v1","format":"CARD","cover":{"title":"$title","subtitle":""},"scenes":[]}"""

    /** 재료 대역 — 취향도 변경 이력도 없는 계정. 재료 자체는 [ReflectionMaterialsTest] 가 잰다. */
    val noMaterials = ReflectionMaterials(
        object : com.trippilot.profile.api.PreferenceFacade {
            override fun findPreferences(accountId: UUID) =
                com.trippilot.profile.api.PreferenceSnapshot(emptyList(), emptyList(), emptyList(), emptyList(), null, emptyList(), false, null)
        },
        object : com.trippilot.changelog.api.ChangeLogFacade {
            override fun append(command: com.trippilot.changelog.api.AppendChangeLog) = Unit
            override fun findTimeline(accountId: UUID, tripId: UUID, limit: Int) = emptyList<com.trippilot.changelog.api.ChangeLogEntryView>()
        },
        RegionNames,
    )

    /** 단위 테스트에는 트랜잭션이 없다 — 쓰기 트랜잭션의 경계는 실 Postgres IT(`ReflectionMaterialsIsolationIT`)가 잰다. */
    val noTx = org.springframework.transaction.support.TransactionOperations.withoutTransaction()

    /** 계측 대역 — 지표 자체를 재는 테스트만 자기 레지스트리를 따로 본다. */
    fun testMetrics() = ReflectionMetrics(io.micrometer.core.instrument.simple.SimpleMeterRegistry())

    fun service(visits: List<ArchiveVisitView>, coords: Map<UUID, Pair<Double, Double>>, events: Sink = Sink()) =
        ReflectionService(
            trips, archiveOf(visits), surfacesOf(coords), Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), events, testMetrics(), clock, noMaterials, noTx,
        )

    // ── 폴백 3단(BR-U5-32) ────────────────────────────────────────────
    "AI 카드가 나오면 그것을 쓰고 source 는 AI 다" {
        val svc = ReflectionService(
            trips, shownDay(), shownSurfaces, Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), CardAgent("AI 가 쓴 제목"), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        val r = svc.generateDaily(acc, tripId, day)

        r.source shouldBe ReflectionSource.AI
        r.draftCard.title shouldBe "AI 가 쓴 제목"
        r.draftCard.templateId shouldBe "ai.daily.v1"
    }

    /**
     * **AI 가 못 만들면 규칙 카드로 내려간다** — 예외가 아니라 값(null)으로 온다. 이 갈래가 없으면
     * AI 가 죽는 날 회고가 통째로 사라진다(INV-4 · BR-U5-32).
     */
    "AI 가 null 을 주면 규칙 카드로 내려가고 source 는 AI 가 아니다" {
        val svc = ReflectionService(
            trips, archiveOf(emptyList()), surfacesOf(emptyMap()), Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        val r = svc.generateDaily(acc, tripId, day)

        r.source shouldBe ReflectionSource.BASIC
        r.draftCard.templateId shouldBe ReflectionNarrator.BASIC_TEMPLATE
    }

    /**
     * 꺼져 있으면 **호출조차 하지 않는다**.
     *
     * 단순한 최적화가 아니다 — 입력 조립이 여행 컨텍스트 조회를 부르는데, 기본 모드(`rule`)에서는
     * 그 조회가 **항상 null 을 줄 호출을 위해** 돈다. 회고 생성과 편집 경로가 같이 값을 치른다.
     * 이 단정이 없으면 다음 사람이 `enabled` 검사를 지워도 아무 신호가 없다.
     */
    "경계가 꺼져 있으면 generate 를 부르지 않는다" {
        val agent = NoAgent()
        val svc = ReflectionService(
            trips, shownDay(), shownSurfaces, Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), agent, Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        svc.generateDaily(acc, tripId, day)

        agent.calls shouldBe 0
    }

    /**
     * **AI 가 깨진 카드를 줘도 회고는 나온다.**
     *
     * 포트가 준 카드는 제목·원문이 비었는지만 검사받았고 `payload` 가 유효 JSON 인지는 아무도 안 본다.
     * 그대로 두면 저장 시점에 500 으로 터지고, **그때는 규칙 카드로 내려갈 기회조차 없다** — 폴백
     * (BR-U5-32)이 통째로 무력화된다.
     */
    "AI 가 깨진 payload 를 주면 규칙 카드로 내려간다 — 요청을 죽이지 않는다" {
        val svc = ReflectionService(
            trips, shownDay(), shownSurfaces, Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), BrokenAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        val r = svc.generateDaily(acc, tripId, day)

        r.source shouldBe ReflectionSource.RULE
        r.draftCard.templateId shouldBe ReflectionNarrator.RULE_TEMPLATE
    }

    "AI 가 예외를 던져도 규칙 카드로 내려간다" {
        val svc = ReflectionService(
            trips, shownDay(), shownSurfaces, Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), ThrowingAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        svc.generateDaily(acc, tripId, day).source shouldBe ReflectionSource.RULE
    }

    // ── PBT-U5-1 (블로킹) ──────────────────────────────────────────────
    "PBT-U5-1 입력이 무엇이든 회고가 비어 있지 않다" {
        checkAll(60, Arb.list(visitArb, 0..8)) { pairs ->
            val visits = pairs.map { it.first }
            val coords = pairs.mapNotNull { (v, c) -> c?.let { v.poiId to it } }.toMap()

            val r = service(visits, coords).generateDaily(acc, tripId, day)

            // PBT-U5-F1 — 표시본 카드가 비어 있지 않다. **장면 개수는 조건이 아니다**:
            // 방문 0곳이면 근거가 없어 장면을 만들 수 없고, 요구하면 지어내야 한다(BR-U5-31).
            r.draftCard.title.shouldNotBeBlank()
            r.card.title.shouldNotBeBlank()
            r.draftCard.payload.shouldNotBeBlank()
            // stats 는 비어 있을 수 없다(INV-U5-07) — 기본 카드가 이 값만으로 그려진다.
            (r.stats.visitCount >= 0) shouldBe true
            (r.stats.photoCount >= 0) shouldBe true
            (r.stats.distanceKm >= 0.0) shouldBe true
        }
    }

    "PBT-U5-1 방문 0곳이어도 기본 카드가 나온다 — 빈 화면을 그리지 않는다" {
        val r = service(emptyList(), emptyMap()).generateDaily(acc, tripId, day)

        r.source shouldBe ReflectionSource.BASIC
        r.draftCard.templateId shouldBe ReflectionNarrator.BASIC_TEMPLATE
        r.draftCard.subtitle shouldBe ReflectionNarrator.BASIC_DAILY
        r.stats.visitCount shouldBe 0
        r.stats.photoCount shouldBe 0
    }

    "근거가 있으면 RULE, 없으면 BASIC — source 가 항상 실린다(BR-U5-33)" {
        checkAll(40, Arb.list(visitArb, 0..6)) { pairs ->
            val visits = pairs.map { it.first }
            val coords = pairs.mapNotNull { (v, c) -> c?.let { v.poiId to it } }.toMap()

            val r = service(visits, coords).generateDaily(acc, tripId, day)

            val expected = if (visits.count { !it.skipped } > 0) ReflectionSource.RULE else ReflectionSource.BASIC
            r.source shouldBe expected
        }
    }

    // ── PBT-U5-5 ──────────────────────────────────────────────────────
    // INV-3 — 소요시간은 어디에도 없다. 필드 이름으로 잰다: 값이 0/null 인 것과 "칸이 없는 것"은 다르다.
    "PBT-U5-5 응답에 이동 소요시간 필드가 없다 — 거리만" {
        val names = ReflectionResponse::class.java.declaredFieldNames() +
            com.trippilot.reflection.adapter.`in`.web.ReflectionStatsResponse::class.java.declaredFieldNames()

        names.none { it.contains("duration", true) || it.contains("eta", true) || it.contains("travelTime", true) } shouldBe true
        // 거리는 있어야 한다 — 없으면 이 성질이 "아무 필드도 없다"로 공허해진다.
        names.any { it == "distanceKm" } shouldBe true
    }

    "PBT-U5-5 개별 방문의 체류도 응답에 없다(BR-U5-08)" {
        val names = com.trippilot.reflection.adapter.`in`.web.ReflectionStatsResponse::class.java.declaredFieldNames()
        names.none { it.contains("dwell", true) } shouldBe true
    }

    // ── 재생성 · 이벤트 ────────────────────────────────────────────────
    "다시 만들어도 하루 한 장이다 — 덮어쓴다(BR-U5-35)" {
        val poi = UUID.randomUUID()
        val visits = listOf(
            ArchiveVisitView(UUID.randomUUID(), poi, Instant.parse("2026-08-11T03:00:00Z"), null, false, 1, false),
        )
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(visits), surfacesOf(mapOf(poi to (33.4 to 126.5))), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)

        svc.generateDaily(acc, tripId, day)
        svc.generateDaily(acc, tripId, day)

        repo.stored.size shouldBe 1
    }

    // ── 초안·수정본 2열(INV-U5-06 · TRIP-553) ─────────────────────────
    "재생성이 사용자 수정본을 지우지 않는다 — 초안만 갈아끼운다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)
        svc.generateDaily(acc, tripId, day)
        val edited = svc.edit(acc, tripId, day, userCard("내가 쓴 제목"))

        val again = svc.generateDaily(acc, tripId, day)

        // 초안은 다시 만들 수 있지만 사용자가 고친 카드는 어디에도 없다 — 그래서 이쪽이 더 나쁜 손실이다.
        again.editedCard?.title shouldBe "내가 쓴 제목"
        again.card.title shouldBe "내가 쓴 제목"
        again.generatedAt shouldBe edited.generatedAt
        repo.stored.size shouldBe 1
    }

    "수정해도 초안은 남는다 — 2열 비교의 왼쪽(INV-U5-06)" {
        val svc = ReflectionService(
            trips, archiveOf(emptyList()), surfacesOf(emptyMap()), Reflections(), ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )
        val draft = svc.generateDaily(acc, tripId, day).draftCard.title

        val edited = svc.edit(acc, tripId, day, userCard("고친 제목"))

        edited.draftCard.title shouldBe draft
        edited.editedCard?.title shouldBe "고친 제목"
    }

    "회고가 없어도 바로 쓸 수 있다 — 기본 카드 위에 얹는다(BR-U5-36)" {
        val repo = Reflections()
        val events = Sink()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), events, testMetrics(), clock, noMaterials, noTx)

        val written = svc.edit(acc, tripId, day, userCard("생성은 실패했지만 내가 쓴다"))

        written.card.title shouldBe "생성은 실패했지만 내가 쓴다"
        written.draftCard.title.shouldNotBeBlank() // 근거 수치만으로 된 기본 카드 — 지어낸 문장이 아니다
        repo.stored.size shouldBe 1
        // 사용자가 글을 쓰는 순간에 "회고가 준비됐어요" 알림이 본인에게 가면 안 된다.
        events.published.shouldBeEmpty()
    }

    // ── 기분·한 줄 메모(TRIP-828) ─────────────────────────────────────
    "기분·한 줄만 보내면 카드는 그대로다 — 다시 들어와도 남아 있다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)
        svc.edit(acc, tripId, day, userCard("내가 쓴 제목"))

        svc.edit(acc, tripId, day, cardPayload = null, mood = "GOOD", shortMemo = "바람이 좋았다")

        val saved = repo.find(tripId, day)!!
        saved.mood shouldBe "GOOD"
        saved.shortMemo shouldBe "바람이 좋았다"
        saved.editedCard?.title shouldBe "내가 쓴 제목" // 기분을 고쳤는데 내가 쓴 카드가 사라지면 안 된다
    }

    "한쪽만 고치면 다른 쪽은 남고, 빈 문자열은 지운다 — null 과 빈 값을 뭉치면 메모 수정이 기분을 지운다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)
        svc.edit(acc, tripId, day, null, "GOOD", "처음 메모")

        svc.edit(acc, tripId, day, null, null, "고친 메모").mood shouldBe "GOOD"
        val cleared = svc.edit(acc, tripId, day, null, "", null)

        cleared.mood shouldBe null
        cleared.shortMemo shouldBe "고친 메모"
    }

    "재생성이 기분·한 줄을 지우지 않는다 — 초안은 다시 만들 수 있지만 사용자가 쓴 것은 어디에도 없다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)
        svc.edit(acc, tripId, day, null, "GOOD", "바람이 좋았다")

        val again = svc.generateDaily(acc, tripId, day)

        again.mood shouldBe "GOOD"
        again.shortMemo shouldBe "바람이 좋았다"
    }

    "한 줄은 60자까지다 — 이모지도 한 글자로 센다. 기분에는 문장을 못 넣는다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)

        svc.edit(acc, tripId, day, null, null, "😀".repeat(60)).shortMemo shouldBe "😀".repeat(60)
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, "가".repeat(61)) }
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, "오늘은 정말 좋았다", null) }
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, "A".repeat(21), null) }
    }

    "한 줄에는 줄바꿈·제어 문자를 못 넣는다 — NUL 은 DB 가 거부해 500 이 된다. 앞뒤 공백은 세지 않는다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)

        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, "첫 줄\n둘째 줄") }
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, "널\u0000문자") }
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, "줄\u2028구분자") }
        // 짝 없는 서로게이트 — 글자 수 검사는 통과하지만 UTF-8 로 옮길 수 없어 저장에서 500 이 된다.
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, "깨진\ud83d") }
        svc.edit(acc, tripId, day, null, null, "이모지🙂").shortMemo shouldBe "이모지🙂"
        svc.edit(acc, tripId, day, null, null, "  " + "가".repeat(60) + "  ").shortMemo shouldBe "가".repeat(60)
    }

    "아무것도 안 보내면 400 이다 — 조용히 200 이면 저장된 줄 안다" {
        val repo = Reflections()
        val svc = ReflectionService(trips, archiveOf(emptyList()), surfacesOf(emptyMap()), repo, ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx)

        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day, null, null, null) }
        repo.stored.size shouldBe 0
    }

    "여행 기간 밖 날짜는 거부한다 — 근거 데이터가 없는 날이다" {
        val svc = ReflectionService(
            trips, archiveOf(emptyList()), surfacesOf(emptyMap()), Reflections(), ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        shouldThrow<ValidationFailed> { svc.generateDaily(acc, tripId, day.minusDays(1)) }
        shouldThrow<ValidationFailed> { svc.edit(acc, tripId, day.plusDays(3), "여행 밖 회고") }
    }

    "완료 시 ReflectionReady 를 발행한다 — 알림은 U6 몫이다(BR-U5-37)" {
        val events = Sink()
        service(emptyList(), emptyMap(), events).generateDaily(acc, tripId, day)

        val e = events.published.single()
        e.eventType shouldBe "reflection.ReflectionReady"
        e.aggregateType shouldBe "Reflection"
    }
    // ── 환각 대조(BR-U5-31) ──────────────────────────────────────────
    //
    // 회고에서 환각은 일반 LLM 오류보다 무겁다 — 사용자가 **자기가 겪은 하루**를 읽는 화면이라,
    // 안 간 곳이 적혀 있으면 기록 자체를 못 믿게 된다. "실패하면 규칙 카드로 내려가니 안전하다"는
    // 정확하지 않다: 잃을 게 없는 쪽은 실패이고, 위험한 쪽은 **그럴듯하게 성공**하는 경우다.

    /** 카드 본문에 안 간 장소 이름을 박는 대역 — 환각을 흉내 낸다. */
    class HallucinatingAgent(private val place: String) : com.trippilot.reflection.domain.port.ReflectionAgentPort {
        override val enabled = true
        override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
            com.trippilot.reflection.domain.ReflectionCard(
                "ai.daily.v1", "CARD", "제목", "부제",
                """{"template_id":"ai.daily.v1","cover":{"title":"제목"},"scenes":[{"layout":"L","caption":"$place 에서 좋았어요"}]}""",
            )
    }

    fun visitOf(poi: UUID, skipped: Boolean) = ArchiveVisitView(
        UUID.randomUUID(), poi, Instant.parse("2026-08-11T03:00:00Z"), null, skipped, 0, false,
    )

    /** U10 FD §7.2 — 그날 실제 경로가 있으면 그 거리가 근사를 대신한다. 걸었는데 들른 곳이 없는 날도 거리는 남는다. */
    "그날 실제 경로가 있으면 그 거리와 ROUTE 출처를 싣는다" {
        val poi = UUID.randomUUID()
        fun gen(visits: List<ArchiveVisitView>, routeM: Int?) = ReflectionService(
            trips, archiveOf(visits, routeM), surfacesOf(mapOf(poi to (33.4 to 126.5))), Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        ).generateDaily(acc, tripId, day).stats

        gen(listOf(visitOf(poi, false)), 4_200).let { (it.distanceKm to it.distanceSource) shouldBe (4.2 to DistanceSource.ROUTE) }
        gen(listOf(visitOf(poi, false)), null).distanceSource shouldBe DistanceSource.VISIT_LINE
        gen(emptyList(), 900).let { (it.visitCount to it.distanceKm to it.distanceSource) shouldBe (0 to 0.9 to DistanceSource.ROUTE) }
    }

    /** 다시 만드는 동안(AI 를 기다리는 사이) 경로가 올라오면, 앞에서 센 근사값으로 덮지 않는다 — 잠근 뒤 다시 센다. */
    "회고를 다시 만드는 사이 올라온 경로를 놓치지 않는다" {
        val poi = UUID.randomUUID()
        var calls = 0
        val archive = object : com.trippilot.archive.api.ArchiveRecordFacade {
            override fun findDailyVisits(tripId: UUID) = listOf(ArchiveDayView(day, listOf(visitOf(poi, false))))
            // 첫 조회(초안을 만들 때)엔 경로가 없고, 그 뒤(잠근 뒤)엔 있다
            override fun findRouteDistances(tripId: UUID) = if (calls++ == 0) emptyMap() else mapOf(day to 6_000)
        }
        val stats = ReflectionService(
            trips, archive, surfacesOf(mapOf(poi to (33.4 to 126.5))), Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        ).generateDaily(acc, tripId, day).stats
        (stats.distanceKm to stats.distanceSource) shouldBe (6.0 to DistanceSource.ROUTE)
    }

    "경로가 올라오면 그날 회고의 통계만 다시 센다 — 카드는 그대로, 회고가 없으면 만들지 않는다" {
        val poi = UUID.randomUUID()
        val repo = Reflections()
        var routeM: Int? = null
        val archive = object : com.trippilot.archive.api.ArchiveRecordFacade {
            override fun findDailyVisits(tripId: UUID) = listOf(ArchiveDayView(day, listOf(visitOf(poi, false))))
            override fun findRouteDistances(tripId: UUID) = routeM?.let { mapOf(day to it) } ?: emptyMap()
        }
        val svc = ReflectionService(
            trips, archive, surfacesOf(mapOf(poi to (33.4 to 126.5))), repo,
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), NoAgent(), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        svc.refreshRouteStats(tripId, day)
        repo.find(tripId, day) shouldBe null

        val before = svc.generateDaily(acc, tripId, day)
        routeM = 5_000
        svc.refreshRouteStats(tripId, day)

        val after = repo.find(tripId, day)!!
        (after.stats.distanceKm to after.stats.distanceSource) shouldBe (5.0 to DistanceSource.ROUTE)
        after.copy(stats = before.stats) shouldBe before
    }

    "안 간 장소가 카드에 있으면 규칙 카드로 강등한다" {
        val went = UUID.randomUUID()
        val skippedPoi = UUID.randomUUID()
        val coords = mapOf(went to (33.4 to 126.5), skippedPoi to (33.5 to 126.6))
        val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
        val svc = ReflectionService(
            trips, archiveOf(listOf(visitOf(went, skipped = false), visitOf(skippedPoi, skipped = true))),
            surfacesOf(coords), Reflections(),
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()),
            HallucinatingAgent("장소-$skippedPoi"), Sink(),
            ReflectionMetrics(registry), clock, noMaterials, noTx,
        )

        val r = svc.generateDaily(acc, tripId, day)

        r.source shouldNotBe ReflectionSource.AI // 규칙 카드로 내려갔다
        registry.counter(ReflectionMetrics.HALLUCINATION_REJECTED, "kind", "DAILY").count() shouldBe 1.0
    }

    /**
     * **오탐**: 판정이 부분 문자열이라, 건너뛴 곳의 이름이 실제로 간 곳의 이름에 삼켜지면
     * 멀쩡한 카드가 강등된다. 한국 지명에 짧은 일반명이 흔해 드문 조합이 아니다.
     *
     * 이쪽이 안전한 실패라고 넘길 수 없는 이유: 강등은 조용히 규칙 카드로 떨어져 증상이 안 보이는데,
     * 그 사이 강등 지표는 **"AI 가 환각한다"** 로 읽힌다. 그 수치가 AI 를 계속 켤지 판단하는
     * 근거라(BR-U5-31) 오염되면 판단 자체가 틀어진다.
     */
    "건너뛴 이름이 방문한 이름에 삼켜지면 강등하지 않는다 — 오탐" {
        val skippedPoi = UUID.randomUUID() // "카페"
        val wentPoi = UUID.randomUUID() // "카페 델문도"
        val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
        val svc = ReflectionService(
            trips,
            archiveOf(listOf(visitOf(skippedPoi, skipped = true), visitOf(wentPoi, skipped = false))),
            surfacesOf(mapOf(skippedPoi to (33.4 to 126.5), wentPoi to (33.5 to 126.6)), named = mapOf(
                skippedPoi to "카페", wentPoi to "카페 델문도",
            )),
            Reflections(), ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()),
            HallucinatingAgent("카페 델문도"), Sink(), ReflectionMetrics(registry), clock, noMaterials, noTx,
        )

        val r = svc.generateDaily(acc, tripId, day)

        r.source shouldBe ReflectionSource.AI // 실제로 간 곳을 말하고 있다
        registry.counter(ReflectionMetrics.HALLUCINATION_REJECTED, "kind", "DAILY").count() shouldBe 0.0
    }

    "방문한 장소만 말하는 카드는 그대로 쓴다 — 대조가 늘 강등시키면 기능이 죽은 것과 같다" {
        val went = UUID.randomUUID()
        val svc = ReflectionService(
            trips, archiveOf(listOf(visitOf(went, skipped = false))), surfacesOf(mapOf(went to (33.4 to 126.5))),
            Reflections(), ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()),
            HallucinatingAgent("장소-$went"), Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        svc.generateDaily(acc, tripId, day).source shouldBe ReflectionSource.AI
    }

    /**
     * **불변식**: 건너뛴 장소 이름이 payload 어디에 있든 AI 카드로 채택되지 않는다. 구조를 파고들지
     * 않고 문자열 전체를 보므로 해시태그·부제에 섞여 들어와도 같이 잡힌다.
     */
    "건너뛴 장소명이 payload 에 있으면 어떤 자리든 강등된다" {
        checkAll(Arb.of("scenes", "hashtags", "cover")) { field ->
            val skippedPoi = UUID.randomUUID()
            val went = UUID.randomUUID() // 실을 방문이 있어야 AI 를 부른다 — 없으면 강등이 아니라 호출이 없어 이 단정이 공짜로 통과한다
            val name = "장소-$skippedPoi"
            val agent = object : com.trippilot.reflection.domain.port.ReflectionAgentPort {
                override val enabled = true
                override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
                    com.trippilot.reflection.domain.ReflectionCard(
                        "ai.daily.v1", "CARD", "제목", "부제",
                        """{"template_id":"ai.daily.v1","cover":{"title":"제목"},"$field":["$name"]}""",
                    )
            }
            val svc = ReflectionService(
                trips, archiveOf(listOf(visitOf(skippedPoi, skipped = true), visitOf(went, skipped = false))),
                surfacesOf(mapOf(skippedPoi to (33.5 to 126.6), went to (33.4 to 126.5))), Reflections(),
                ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), agent, Sink(), testMetrics(), clock, noMaterials, noTx,
            )

            svc.generateDaily(acc, tripId, day).source shouldNotBe ReflectionSource.AI
        }
    }

    /**
     * 행이 없는 하루의 첫 수정은 초안을 만들며 AI 를 부른다. 그 호출 **전에** 잠그면 응답을 기다리는 동안
     * (읽기 제한 21초) 같은 하루의 다른 쓰기가 전부 멈춘다 — 기분 하나 고치는 요청이 그만큼 걸린다.
     */
    "행이 없는 첫 수정은 AI 호출이 끝난 뒤에 잠근다 — 호출 동안 그 하루의 다른 쓰기를 세우지 않는다" {
        val repo = Reflections()
        var locksSeenByAgent = -1
        val agent = object : com.trippilot.reflection.domain.port.ReflectionAgentPort {
            override val enabled = true
            override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) =
                null.also { locksSeenByAgent = repo.locks }
        }
        val svc = ReflectionService(
            trips, shownDay(), shownSurfaces, repo,
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), agent, Sink(), testMetrics(), clock, noMaterials, noTx,
        )

        svc.edit(acc, tripId, day, cardPayload = null, mood = "GOOD")

        locksSeenByAgent shouldBe 0
        repo.locks shouldBe 1
    }

    /**
     * 수정본을 못 읽는 하루(TRIP-1476)는 어차피 쓰지 못한다(409). 앱은 화면을 열 때마다 생성을 보내므로, 그 판정이 AI 호출 **뒤에** 나면
     * 열 때마다 AI 호출 한 번을 버린다 — 판정이 먼저다. 초안만 못 읽는 하루는 고칠 수 있어 AI 를 부른다.
     */
    "수정본을 못 읽는 하루의 생성은 AI 를 부르지 않고 409 로 끝난다 — 초안만 못 읽으면 부른다" {
        var calls = 0
        val agent = object : com.trippilot.reflection.domain.port.ReflectionAgentPort {
            override val enabled = true
            override fun generate(input: com.trippilot.reflection.domain.port.ReflectionAgentInput) = null.also { calls++ }
        }
        fun serviceOver(repo: ReflectionRepository) = ReflectionService(
            trips, shownDay(), shownSurfaces, repo,
            ReflectionCardCodec(com.fasterxml.jackson.databind.ObjectMapper()), agent, Sink(), testMetrics(), clock, noMaterials, noTx,
        )
        val editUnreadable = object : ReflectionRepository by Reflections() {
            override fun find(tripId: UUID, dayDate: LocalDate): Reflection? =
                throw com.trippilot.core.error.ConflictDetected(errorCode = com.trippilot.core.error.ErrorCode.REFLECTION_UNREADABLE)
        }
        shouldThrow<com.trippilot.core.error.ConflictDetected> { serviceOver(editUnreadable).generateDaily(acc, tripId, day) }
        calls shouldBe 0

        val draftUnreadable = object : ReflectionRepository by Reflections() {
            override fun find(tripId: UUID, dayDate: LocalDate): Reflection? = throw com.trippilot.reflection.domain.UnreadableDraft("초안")
        }
        serviceOver(draftUnreadable).generateDaily(acc, tripId, day)
        calls shouldBe 1
    }
})
