package com.trippilot.trip.domain

import com.trippilot.core.error.ValidationFailed
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.collections.shouldContain
import io.kotest.matchers.shouldBe
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.util.UUID

/**
 * 생성 검증과 날짜 상태 — 요청 DTO 에 `@Min`·`@NotEmpty` 가 없어 **이 도메인 검증이 유일한 방어**인 줄들이다.
 * 뮤테이션(2026-12-23)에서 줄을 지워도 살아남았다: 기존 테스트가 다른 줄이 대신 던지는 경우만 봤거나
 * `shouldThrow<ValidationFailed>` 만 보고 어느 필드인지는 안 봤다. 그래서 여기서는 필드까지 본다 — 앱은 그 필드 옆에 문구를 띄운다.
 */
class TripValidationTest : StringSpec({

    val now = Instant.parse("2026-07-26T00:00:00Z")
    val start = LocalDate.parse("2026-08-01")

    fun create(
        startDate: LocalDate = start,
        endDate: LocalDate = start.plusDays(3),
        party: Int = 2,
        destinations: List<TripDestination> = listOf(TripDestination(0, "제주", 3)),
        dayWindow: TripDayWindow = TripDayWindow.UNSET,
    ) = Trip.create(UUID.randomUUID(), null, startDate, endDate, party, null, null, emptyMap(), destinations, now, dayWindow)

    fun fieldsOf(block: () -> Unit) = shouldThrow<ValidationFailed>(block).fieldErrors.map { it.field }

    "인원은 1명부터다 — 0명·음수는 party 로 막힌다" {
        for (party in listOf(0, -1)) fieldsOf { create(party = party) } shouldBe listOf("party")
        create(party = 1).party shouldBe 1
    }

    "목적지 없이는 못 만든다" {
        fieldsOf { create(destinations = emptyList()) } shouldBe listOf("destinations")
    }

    "음수 박수는 막힌다 — 합을 줄여 박수 합 검사(INV-U1-14)를 비켜 가므로 따로 본다" {
        // 3박 여행에 3 + (-1) = 2 — 합 검사는 통과하는 입력이다.
        val e = shouldThrow<ValidationFailed> {
            create(destinations = listOf(TripDestination(0, "제주", 3), TripDestination(1, "부산", -1)))
        }
        e.fieldErrors.map { it.reason } shouldContain "박수는 0 이상입니다."
        create(destinations = listOf(TripDestination(0, "제주", 0))).destinations.single().nights shouldBe 0
    }

    "종료일이 시작일보다 앞이면 endDate 필드다 — 박수 합 문구로 새지 않는다" {
        fieldsOf { create(endDate = start.minusDays(1), destinations = listOf(TripDestination(0, "제주", 0))) } shouldContain "endDate"
        create(endDate = start, destinations = listOf(TripDestination(0, "제주", 0))).endDate shouldBe start
    }

    "당일치기는 시작이 종료보다 빨라야 한다 — 같거나 늦으면 firstDayStartAt" {
        fun sameDay(first: String, last: String) = create(
            endDate = start,
            destinations = listOf(TripDestination(0, "제주", 0)),
            dayWindow = TripDayWindow(firstDayStartAt = LocalTime.parse(first), lastDayEndAt = LocalTime.parse(last)),
        )
        fieldsOf { sameDay("18:00", "10:00") } shouldBe listOf("firstDayStartAt")
        fieldsOf { sameDay("10:00", "10:00") } shouldBe listOf("firstDayStartAt")
        sameDay("10:00", "18:00").dayWindow.firstDayStartAt shouldBe LocalTime.parse("10:00")

        // 다일 여행은 두 값이 다른 날이라 비교하지 않는다(첫날 18시 도착 · 마지막날 10시 출발은 정상이다).
        create(dayWindow = TripDayWindow(firstDayStartAt = LocalTime.parse("18:00"), lastDayEndAt = LocalTime.parse("10:00")))
    }

    "여행 첫날부터 마지막 날까지 ACTIVE, 다음 날 ENDED, 전날은 저장값이다" {
        val trip = create()

        trip.statusAt(trip.startDate.minusDays(1)) shouldBe TripStatus.PLANNED
        trip.statusAt(trip.startDate) shouldBe TripStatus.ACTIVE
        trip.statusAt(trip.endDate) shouldBe TripStatus.ACTIVE
        trip.statusAt(trip.endDate.plusDays(1)) shouldBe TripStatus.ENDED
    }
})
