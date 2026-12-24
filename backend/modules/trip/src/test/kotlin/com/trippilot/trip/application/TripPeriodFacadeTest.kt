package com.trippilot.trip.application

import com.trippilot.trip.domain.MustVisit
import com.trippilot.trip.domain.MustVisitRepository
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripRepository
import com.trippilot.trip.domain.TripWatchRepository
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.collections.shouldBeEmpty
import io.kotest.matchers.collections.shouldContainExactly
import io.kotest.matchers.nulls.shouldBeNull
import io.kotest.matchers.nulls.shouldNotBeNull
import io.kotest.matchers.shouldBe
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

/**
 * 소유·삭제 스코프 — archive·일정·Plan-B·재계획·회고·변경 이력·숙소가 **이 퍼사드 하나로** 남의 여행을 거른다.
 * 앞단에 다른 소유 검사가 없으므로 여기서 새면 그대로 남의 기간·생성 문맥(취향 스냅숏 포함)이 나간다.
 * app IT(타 계정 404)도 지키지만, 이 모듈 테스트가 한 번도 실행하지 않아 뮤테이션에서 통째로 비어 있었다(2026-12-23).
 */
class TripPeriodFacadeTest : StringSpec({

    val now = Instant.parse("2026-07-26T00:00:00Z")
    val owner = UUID.randomUUID()
    val stranger = UUID.randomUUID()

    val trips = object : TripRepository {
        val store = mutableMapOf<UUID, Trip>()
        override fun save(trip: Trip) = trip.also { store[it.tripId] = it }
        override fun findById(tripId: UUID) = store[tripId]
        override fun findByAccount(accountId: UUID) = store.values.filter { it.accountId == accountId }
        override fun countCreatedSince(accountId: UUID, since: Instant) = error("쓰지 않습니다.")
        override fun <T> withAccountLock(accountId: UUID, block: () -> T): T = error("쓰지 않습니다.")
    }
    val noMustVisits = object : MustVisitRepository {
        override fun save(mustVisit: MustVisit) = error("쓰지 않습니다.")
        override fun findByTrip(tripId: UUID) = emptyList<MustVisit>()
        override fun findById(mustVisitId: UUID) = error("쓰지 않습니다.")
        override fun existsByTripAndSourcePoi(tripId: UUID, sourcePoiId: UUID) = error("쓰지 않습니다.")
        override fun delete(mustVisit: MustVisit) = error("쓰지 않습니다.")
    }
    val noWatch = object : TripWatchRepository {
        override fun findOverlapping(from: LocalDate, to: LocalDate, after: UUID?, limit: Int) = error("쓰지 않습니다.")
    }
    val facade = TripPeriodFacade(trips, noMustVisits, noWatch)

    fun newTrip(account: UUID = owner) = trips.save(
        Trip.create(
            account, null, LocalDate.parse("2026-08-01"), LocalDate.parse("2026-08-03"), 2, null, null,
            mapOf("pace" to "여유"), listOf(TripDestination(0, "제주", 2)), now,
        ),
    )

    "남의 여행은 기간도 생성 문맥도 null 이다 — 주인에게는 그대로 나온다" {
        val trip = newTrip()

        facade.findPeriod(stranger, trip.tripId).shouldBeNull()
        facade.findGenerationContext(stranger, trip.tripId).shouldBeNull()

        facade.findPeriod(owner, trip.tripId)!!.let {
            it.startDate shouldBe trip.startDate
            it.endDate shouldBe trip.endDate
        }
        facade.findGenerationContext(owner, trip.tripId).shouldNotBeNull().preferenceSnapshot shouldBe mapOf("pace" to "여유")
    }

    "지운 여행은 주인에게도 없다 — 파기 범위에만 남는다" {
        val me = UUID.randomUUID() // 저장소를 스펙이 같이 쓴다 — 다른 테스트의 여행이 목록에 섞이지 않게
        val gone = trips.save(newTrip(me).softDelete(now))
        val live = newTrip(me)

        facade.findPeriod(me, gone.tripId).shouldBeNull()
        facade.findGenerationContext(me, gone.tripId).shouldBeNull()
        facade.findOwnedPeriod(gone.tripId).shouldBeNull()
        facade.findTripsOf(me, 10).map { it.tripId } shouldContainExactly listOf(live.tripId)
        facade.filterLiveTrips(me, listOf(gone.tripId, live.tripId)) shouldBe setOf(live.tripId)
        // 지우는 일에서 안 보이는 여행을 빼면 그 아래 데이터가 남는다(INV-L4).
        facade.findAllTripIdsOf(me).toSet() shouldBe setOf(gone.tripId, live.tripId)

        facade.findOwnedPeriod(live.tripId)!!.accountId shouldBe me
    }

    "지운 여행만 있으면 여행이 없는 것이다" {
        val account = UUID.randomUUID()
        trips.save(newTrip(account).softDelete(now))

        facade.hasAnyTrip(account) shouldBe false
        facade.findTripsOf(account, 10).shouldBeEmpty()

        newTrip(account)
        facade.hasAnyTrip(account) shouldBe true
    }
})
