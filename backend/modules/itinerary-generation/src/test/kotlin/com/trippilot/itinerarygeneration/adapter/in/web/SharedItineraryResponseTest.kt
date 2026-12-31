package com.trippilot.itinerarygeneration.adapter.`in`.web

import com.trippilot.accommodationsearch.api.CuratedStayView
import com.trippilot.itinerarygeneration.application.SlotSurface
import com.trippilot.itinerarygeneration.domain.GenerationMode
import com.trippilot.itinerarygeneration.domain.Itinerary
import com.trippilot.itinerarygeneration.domain.ItineraryDay
import com.trippilot.itinerarygeneration.domain.SolveMode
import com.trippilot.itinerarygeneration.domain.VisitSlot
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.util.UUID
import kotlin.reflect.full.memberProperties

/**
 * 공유 열람 응답의 **개인정보 경계**. 응답은 일정 응답을 가린 것이 아니라 별도 모양이라, 필드 목록을 허용 목록으로 잠그고
 * 값이 어떻게 나가는지를 여기서 못 박는다(실 DB 흐름은 ShareApiIT).
 */
class SharedItineraryResponseTest : StringSpec({

    fun surface(name: String) = SlotSurface(name, 33.4, 126.5, "관광지", "SIGHT", null, null, null, emptyList())
    fun slot(poi: UUID, at: String, dist: String?, order: Int = 0) =
        VisitSlot.of(poi, null, order, LocalTime.parse(at), LocalTime.parse(at).plusHours(1), distanceRange = dist)
    fun itinerary(vararg days: List<VisitSlot>) = Itinerary.create(
        UUID.randomUUID(), SolveMode.FULL_AI, GenerationMode.FULLY_AI, false,
        days.mapIndexed { i, s -> ItineraryDay.of(LocalDate.parse("2026-08-01").plusDays(i.toLong()), i, s) },
        Instant.parse("2026-08-01T00:00:00Z"),
    )

    val a = UUID.randomUUID(); val b = UUID.randomUUID(); val c = UUID.randomUUID()
    val surfaces = mapOf(a to surface("A"), b to surface("B"), c to surface("C"))

    "각 날 첫 슬롯의 거리는 나가지 않는다 — 그 거리는 숙소나 현재 위치 같은 비공개 기준점에서 잰 값이다" {
        val r = SharedItineraryResponse.from(
            "제주",
            itinerary(
                listOf(slot(a, "09:00", "약 5.1km"), slot(b, "11:00", "약 1.2km", 1)),
                listOf(slot(c, "09:00", "약 7.7km")),
            ),
            surfaces, emptyList(),
        )

        r.days[0].slots.map { it.distanceRange } shouldBe listOf(null, "약 1.2km")
        r.days[1].slots.map { it.distanceRange } shouldBe listOf(null)
    }

    "공개 표면이 없어 빠진 슬롯 바로 다음 슬롯의 거리도 나가지 않는다 — 기준점이 숨은 슬롯이다" {
        val hidden = UUID.randomUUID() // surfaces 에 없다 = 사용자 지정 장소 등
        val r = SharedItineraryResponse.from(
            "제주",
            itinerary(listOf(slot(hidden, "09:00", "약 5km"), slot(a, "11:00", "약 3.3km", 1), slot(b, "13:00", "약 1.2km", 2))),
            surfaces, emptyList(),
        )

        r.days[0].slots.map { it.nameKo } shouldBe listOf("A", "B")
        r.days[0].slots.map { it.distanceRange } shouldBe listOf(null, "약 1.2km")
    }

    "슬롯 필드 목록이 허용 목록과 같다 — 새 필드는 여기서 의식적으로 열어야 한다" {
        SharedSlotResponse::class.memberProperties.map { it.name }.toSet() shouldBe setOf(
            "startAt", "endAt", "endsNextDay", "distanceRange", "nameKo", "lat", "lng", "category",
            "openingHours", "imageUrl", "imageLicense", "tags",
        )
        SharedItineraryResponse::class.memberProperties.map { it.name }.toSet() shouldBe setOf("label", "days", "stays")
    }

    "라벨은 목적지와 박수 — 하루면 당일" {
        SharedItineraryResponse.from("제주", itinerary(listOf(slot(a, "09:00", null)), listOf(slot(b, "09:00", null))), surfaces, emptyList())
            .label shouldBe "제주 1박 2일"
        SharedItineraryResponse.from("제주", itinerary(listOf(slot(a, "09:00", null))), surfaces, emptyList()).label shouldBe "제주 당일"
    }
})
