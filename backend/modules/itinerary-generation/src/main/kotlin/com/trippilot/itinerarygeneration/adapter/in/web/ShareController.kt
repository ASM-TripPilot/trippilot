package com.trippilot.itinerarygeneration.adapter.`in`.web

import com.trippilot.accommodationsearch.api.CuratedStayView
import com.trippilot.itinerarygeneration.application.ShareLinkService
import com.trippilot.itinerarygeneration.application.SlotSurface
import com.trippilot.itinerarygeneration.domain.Itinerary
import org.springframework.http.CacheControl
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import java.security.Principal
import java.time.Instant
import java.time.LocalTime
import java.util.UUID

/**
 * 일정 공유 — 소유자용 켜기/끄기/상태(`/trips/{id}/share`)와 **비로그인 열람**(`/shared/{token}`).
 *
 * 열람 응답은 [SharedItineraryResponse] 라는 **별도 모양**이다. `ItineraryResponse` 를 가리는 방식이 아니라서
 * 일정 응답에 필드가 늘어도 공유로 새지 않는다(`SharedItineraryResponseTest` 가 필드 목록을 잠그고, `ShareApiIT` 가 실 응답을 단언한다).
 */
@RestController
@RequestMapping("/api/v1")
class ShareController(private val service: ShareLinkService) {

    @PostMapping("/trips/{tripId}/share")
    @ResponseStatus(HttpStatus.CREATED)
    fun enable(principal: Principal, @PathVariable tripId: UUID): ShareLinkResponse {
        val (token, row) = service.enable(principal.accountId(), tripId)
        return ShareLinkResponse(token, row.createdAt)
    }

    @DeleteMapping("/trips/{tripId}/share")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun disable(principal: Principal, @PathVariable tripId: UUID) = service.disable(principal.accountId(), tripId)

    @GetMapping("/trips/{tripId}/share")
    fun status(principal: Principal, @PathVariable tripId: UUID): ShareStatusResponse =
        service.status(principal.accountId(), tripId).let { ShareStatusResponse(it != null, it?.createdAt) }

    /** 비로그인. 검색 노출·캐시·Referer 로 토큰이 새는 길을 응답 헤더로 막는다. */
    @GetMapping("/shared/{token}")
    fun view(
        @PathVariable token: String,
        @RequestParam(required = false) src: String?,
        @RequestParam(name = "utm_source", required = false) utmSource: String?,
        @RequestParam(name = "utm_medium", required = false) utmMedium: String?,
        @RequestParam(name = "utm_campaign", required = false) utmCampaign: String?,
    ): ResponseEntity<SharedItineraryResponse> {
        val v = service.view(token)
        service.recordView(v.shareId, src, utmSource, utmMedium, utmCampaign)
        return ResponseEntity.ok()
            .header("X-Robots-Tag", "noindex, nofollow, noarchive")
            .header("Referrer-Policy", "no-referrer")
            .cacheControl(CacheControl.noStore())
            .body(SharedItineraryResponse.from(v.destinationLabel, v.itinerary, v.surfaces, v.stays))
    }
}

data class ShareLinkResponse(val token: String, val createdAt: Instant)
data class ShareStatusResponse(val enabled: Boolean, val createdAt: Instant?)

/**
 * 공유용 슬롯 — 이름은 **장소 원본**(`nameKo`)이다. 이 여행 전용 표시 이름(`displayName`)은 사용자 입력이라 싣지 않는다.
 * 싣지 않는 것: poiId·placementReason(AI 가 취향을 녹일 수 있다)·alternatives·위반·isFixed·표시 덮어쓰기.
 */
data class SharedSlotResponse(
    val startAt: LocalTime,
    val endAt: LocalTime,
    val endsNextDay: Boolean,
    val distanceRange: String?,
    val nameKo: String,
    val lat: Double,
    val lng: Double,
    val category: String,
    val openingHours: String?,
    val imageUrl: String?,
    val imageLicense: String?,
    val tags: List<String>,
)

data class SharedDayResponse(val day: Int, val slots: List<SharedSlotResponse>)

data class SharedStayResponse(val rank: Int, val stayId: String, val name: String, val address: String?, val imageUrl: String)

data class SharedItineraryResponse(
    val label: String,
    val days: List<SharedDayResponse>,
    val stays: List<SharedStayResponse>,
) {
    companion object {
        fun from(destination: String, i: Itinerary, surfaces: Map<UUID, SlotSurface>, stays: List<CuratedStayView>): SharedItineraryResponse {
            val n = i.days.size
            val label = if (n <= 1) "$destination 당일" else "$destination ${n - 1}박 ${n}일"
            return SharedItineraryResponse(
                label = label,
                // 달력 날짜는 싣지 않는다 — Day N 만. 공개 장소 표면이 없는 슬롯(사용자 지정 장소 등)은 빠진다.
                days = i.days.mapIndexed { idx, d ->
                    // 거리 문자열은 "직전 지점에서" 잰 값이다. 각 날 첫 슬롯의 직전 지점은 그 날의 기준점 — 생성에서는 숙소,
                    // 재계획에서는 사용자의 현재 위치다. 둘 다 비공개라, 여러 날의 첫 슬롯 거리를 겹치면 위치를 좁힐 수 있다.
                    // 그래서 첫 슬롯과, 직전 슬롯이 공개 표면이 없어 빠진(=기준점이 숨은) 슬롯의 거리는 싣지 않는다.
                    var prevShown = false
                    val slots = d.slots.mapNotNull { s ->
                        val f = surfaces[s.sourcePoiId]
                        if (f == null) {
                            prevShown = false
                            return@mapNotNull null
                        }
                        SharedSlotResponse(
                            startAt = s.startAt, endAt = s.endAt, endsNextDay = s.endsNextDay,
                            distanceRange = if (prevShown) s.distanceRange else null,
                            nameKo = f.nameKo, lat = f.lat, lng = f.lng, category = f.category,
                            openingHours = f.openingHours, imageUrl = f.imageUrl, imageLicense = f.imageLicense,
                            tags = f.tags,
                        ).also { prevShown = true }
                    }
                    // 달력 날짜는 싣지 않는다 — Day N 만. 공개 장소 표면이 없는 슬롯(사용자 지정 장소 등)은 빠진다.
                    SharedDayResponse(day = idx + 1, slots = slots)
                },
                stays = stays.map { SharedStayResponse(it.rank, it.stayId, it.name, it.address, it.imageUrl) },
            )
        }
    }
}
