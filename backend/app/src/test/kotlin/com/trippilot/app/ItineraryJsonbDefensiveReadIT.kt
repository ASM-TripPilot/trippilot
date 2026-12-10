package com.trippilot.app

import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.itinerarygeneration.domain.CandidatesSummary
import com.trippilot.itinerarygeneration.domain.GenerationMode
import com.trippilot.itinerarygeneration.domain.GenerationState
import com.trippilot.itinerarygeneration.domain.Itinerary
import com.trippilot.itinerarygeneration.domain.ItineraryDay
import com.trippilot.itinerarygeneration.domain.ItineraryRepository
import com.trippilot.itinerarygeneration.domain.SlotAlternative
import com.trippilot.itinerarygeneration.domain.SolveMode
import com.trippilot.itinerarygeneration.domain.UnplacedMustVisit
import com.trippilot.itinerarygeneration.domain.UnplacedReason
import com.trippilot.itinerarygeneration.domain.VisitSlot
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripRepository
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.util.UUID

/**
 * 일정 jsonb 칸의 **방어적 읽기**를 실 DB 로 지킨다(ItineraryRepositoryAdapter).
 *
 * 차선책·미배치 보고·후보 충분성은 "형태가 바뀌면 옛 행 조회가 영구히 깨진다"며 깨진 한 건만 버리게 짜여 있다.
 * 그런데 그 방어를 지나는 테스트가 없었다(CI 커버리지 12/05: 분기 55%). 방어가 사라져도 정상 행만 쓰는 테스트는
 * 초록이고, 깨지면 **그 여행의 일정 조회 전체가 500** 이 된다 — 11월에 다른 표면에서 같은 모양을 세 번 고쳤다(TRIP-1476).
 * 대역(Map)은 직렬화를 안 타서 원리적으로 못 본다 — DB 에 직접 망가진 값을 넣고 읽는다.
 */
@SpringBootTest
class ItineraryJsonbDefensiveReadIT : AbstractPostgresIntegrationTest() {

    @Autowired private lateinit var itineraries: ItineraryRepository
    @Autowired private lateinit var trips: TripRepository
    @Autowired private lateinit var accounts: AccountRepository
    @Autowired private lateinit var jdbc: JdbcTemplate

    private val now = Instant.parse("2026-08-11T01:00:00Z")
    private val day = LocalDate.parse("2026-08-11")

    private fun newTrip(): UUID {
        val accountId = accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, now)).id.value
        return trips.save(
            Trip.create(
                accountId = accountId, title = null,
                startDate = LocalDate.parse("2026-08-10"), endDate = LocalDate.parse("2026-08-12"),
                party = 2, companionType = null, budgetTotal = null,
                preferenceSnapshot = emptyMap(),
                destinations = listOf(TripDestination(0, "제주", 2)), now = now,
            ),
        ).tripId
    }

    private fun itinerary(tripId: UUID, state: GenerationState = GenerationState.COMPLETE) = Itinerary.create(
        tripId, SolveMode.DETERMINISTIC, GenerationMode.FULLY_AI, isFallback = false,
        days = listOf(
            ItineraryDay.of(
                day, 0,
                listOf(
                    VisitSlot.of(
                        UUID.randomUUID(), null, 0, LocalTime.of(10, 0), LocalTime.of(11, 0),
                        alternatives = listOf(SlotAlternative(UUID.randomUUID(), "정상 후보", null)),
                    ),
                ),
            ),
        ),
        now = now,
        generationState = state,
        candidatesSummary = CandidatesSummary("SUFFICIENT", 10, emptyList()),
        unplacedMustVisits = listOf(UnplacedMustVisit(UUID.randomUUID(), UnplacedReason.OUT_OF_RANGE)),
    )

    private fun read(tripId: UUID) = itineraries.findByTrip(tripId).single()

    @Test
    fun `차선책의 깨진 원소는 그 한 건만 버린다 - id 가 UUID 가 아니거나 이유가 없으면`() {
        val tripId = newTrip()
        val saved = itineraries.save(itinerary(tripId))
        val good = UUID.randomUUID()
        jdbc.update(
            """
            UPDATE visit_slot SET alternatives = ?::jsonb
            WHERE itinerary_day_id IN (SELECT itinerary_day_id FROM itinerary_day WHERE itinerary_id = ?)
            """.trimIndent(),
            """[{"poiId":"not-a-uuid","rationale":"x"},{"poiId":"${UUID.randomUUID()}"},{"poiId":"$good","rationale":"살아남는 후보"}]""",
            saved.itineraryId,
        )

        read(tripId).days.single().slots.single().alternatives shouldBe listOf(SlotAlternative(good, "살아남는 후보", null))
    }

    @Test
    fun `미배치 보고의 깨진 id 는 버리고 모르는 사유는 UNKNOWN 으로 접는다`() {
        val tripId = newTrip()
        val saved = itineraries.save(itinerary(tripId))
        val kept = UUID.randomUUID()
        jdbc.update(
            "UPDATE itinerary SET unplaced_must_visits = ?::jsonb WHERE itinerary_id = ?",
            """[{"poiId":"bad","reasonCode":"OUT_OF_RANGE"},{"poiId":"$kept","reasonCode":"NEW_REASON_FROM_AI"}]""",
            saved.itineraryId,
        )

        read(tripId).unplacedMustVisits shouldBe listOf(UnplacedMustVisit(kept, UnplacedReason.UNKNOWN))
    }

    @Test
    fun `후보 충분성의 형태가 틀린 칸은 모름으로 읽고 단계가 없으면 요약 전체를 모름으로 둔다`() {
        val tripId = newTrip()
        val saved = itineraries.save(itinerary(tripId))
        jdbc.update(
            "UPDATE itinerary SET candidates_summary = ?::jsonb WHERE itinerary_id = ?",
            """{"level":"SHORT","poolSize":"many","shortfallCategories":[1,"FOOD",null]}""",
            saved.itineraryId,
        )

        read(tripId).candidatesSummary shouldBe CandidatesSummary("SHORT", null, listOf("FOOD"))

        jdbc.update(
            "UPDATE itinerary SET candidates_summary = ?::jsonb WHERE itinerary_id = ?",
            """{"poolSize":3}""", saved.itineraryId,
        )
        read(tripId).candidatesSummary shouldBe null
    }

    @Test
    fun `교체 조건이 어긋나면 아무것도 쓰지 않는다 - 그 사이 다른 생성이 이미 자리를 바꿨을 때`() {
        val tripId = newTrip()
        val current = itineraries.save(itinerary(tripId, GenerationState.PARTIAL))

        // 기대한 일정이 아니다(엉뚱한 id) → false, 지금 일정은 그대로
        itineraries.replaceIfCurrent(tripId, UUID.randomUUID(), itinerary(tripId)) shouldBe false
        read(tripId).itineraryId shouldBe current.itineraryId

        // 기대한 id 지만 이미 완료로 넘어갔다(PARTIAL 아님) → false
        jdbc.update("UPDATE itinerary SET generation_state = 'COMPLETE' WHERE itinerary_id = ?", current.itineraryId)
        itineraries.replaceIfCurrent(tripId, current.itineraryId, itinerary(tripId)) shouldBe false
        read(tripId).itineraryId shouldBe current.itineraryId
    }

    /** 안티패턴 DB 절 첫 줄 — 원소 타입까지 박아 매핑하면 원소 하나가 객체가 아닐 때 어댑터 방어까지 가지도 못한다. */
    @Test
    fun `배열에 객체가 아닌 원소가 섞여도 일정 조회가 깨지지 않고 그 원소만 버린다`() {
        val tripId = newTrip()
        val saved = itineraries.save(itinerary(tripId))
        val alt = UUID.randomUUID()
        val un = UUID.randomUUID()
        jdbc.update(
            """
            UPDATE visit_slot SET alternatives = ?::jsonb
            WHERE itinerary_day_id IN (SELECT itinerary_day_id FROM itinerary_day WHERE itinerary_id = ?)
            """.trimIndent(),
            """["junk",null,{"poiId":"$alt","rationale":"살아남는 후보"}]""", saved.itineraryId,
        )
        jdbc.update(
            "UPDATE itinerary SET unplaced_must_visits = ?::jsonb WHERE itinerary_id = ?",
            """[3,{"poiId":"$un","reasonCode":"OUT_OF_RANGE"}]""", saved.itineraryId,
        )
        jdbc.update(
            "UPDATE itinerary SET degradations = ?::jsonb WHERE itinerary_id = ?",
            """["PREFERENCE_TIMEOUT",{"x":1},null]""", saved.itineraryId,
        )

        val read = read(tripId)
        read.days.single().slots.single().alternatives shouldBe listOf(SlotAlternative(alt, "살아남는 후보", null))
        read.unplacedMustVisits shouldBe listOf(UnplacedMustVisit(un, UnplacedReason.OUT_OF_RANGE))
        read.scoring.degradations shouldBe listOf("PREFERENCE_TIMEOUT")
    }
}
