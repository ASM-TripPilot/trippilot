package com.trippilot.trip.adapter.`in`.web

import com.trippilot.trip.application.CreateTripCommand
import com.trippilot.trip.application.EditTripCommand
import com.trippilot.trip.domain.CompanionType
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripCounts
import com.trippilot.trip.domain.TripDayWindow
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripStatus
import jakarta.validation.Valid
import jakarta.validation.constraints.NotNull
import jakarta.validation.constraints.Pattern
import jakarta.validation.constraints.Size
import org.hibernate.validator.constraints.CodePointLength
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.util.UUID

/** `trip.title varchar(120)` — 생성·편집이 같은 상한을 쓴다. */
private const val TITLE_MAX = 120

/**
 * 한 여행의 목적지 수 상한(2026-12-14 사용자 결정). 0박 목적지는 Σ박수 검사에 걸리지 않아 개수가 무제한이었다 — 생성은
 * 목적지마다 판정(카탈로그 밖이면 지오코딩 HTTP)을 돌므로 한 요청이 그만큼 오래 서 있었다. 본문 검증이라 그 판정 **전에** 막힌다.
 */
private const val DESTINATIONS_MAX = 10

/**
 * @property regionCode 행정구역 표준코드(TRIP-859). **주면 이름 조회를 건너뛴다** — 동명이지역
 *   (고성군: 강원·경남 / 중구 5곳)에서 이름만으로는 어느 쪽인지 정할 수 없어 서버가 비워 두는데,
 *   코드가 오면 그 애매함이 애초에 생기지 않는다. 후보는 `GET /regions` 로 고른다.
 *   기존 클라이언트는 계속 이름만 보내면 된다 — 동작이 바뀌지 않는다.
 */
data class DestinationDto(
    val seq: Int,
    /**
     * 상한은 `trip_destination.region` 폭이다. 생성은 카탈로그 판정이 모르는 이름을 400 으로 막지만 **편집은 그 판정을
     * 거치지 않아**, 넘친 이름이 저장에서 22001 → 500 이었다(TRIP-1473). 두 요청의 `destinations` 에 `@Valid` 가 있어야 걸린다.
     */
    @field:CodePointLength(max = 60, message = "목적지 이름은 60자 이하입니다.") val region: String,
    val nights: Int,
    val regionCode: String? = null,
) {
    fun toDomain() = TripDestination(seq, region, nights, regionCode)
    companion object {
        fun from(d: TripDestination) = DestinationDto(d.seq, d.region, d.nights, d.regionCode)
    }
}

/**
 * 여행 생성. 국내강제·날짜·Σnights 검증은 도메인. 취향 스냅숏은 클라이언트 제공(생성 시 동결).
 * [title] 상한은 `trip.title` 컬럼 폭이다 — 없으면 넘친 제목이 22001 로 500 이 된다(TRIP-1473).
 */
data class CreateTripRequest(
    @field:CodePointLength(max = TITLE_MAX, message = "제목은 ${TITLE_MAX}자 이하입니다.") val title: String? = null,
    @field:NotNull val startDate: LocalDate?,
    @field:NotNull val endDate: LocalDate?,
    val party: Int = 1,
    val companionType: CompanionType? = null,
    val budgetTotal: Long? = null,
    val preferenceSnapshot: Map<String, Any?> = emptyMap(),
    @field:Valid @field:Size(max = DESTINATIONS_MAX, message = "목적지는 ${DESTINATIONS_MAX}곳 이하입니다.")
    val destinations: List<DestinationDto> = emptyList(),
    /**
     * 일과 창 — 하루 몇 시부터 움직이는가. 전부 생략하면 종전대로 기본 창(09:00~21:00)이다.
     *
     * `dayStartAt` 은 전 일자 공통이고, `firstDayStartAt`·`lastDayEndAt` 은 **그 날에만** 걸린다
     * (비행기·KTX 도착·출발). 첫날 값이 없으면 첫날도 `dayStartAt` 을 따른다.
     */
    val dayStartAt: LocalTime? = null,
    val firstDayStartAt: LocalTime? = null,
    val lastDayEndAt: LocalTime? = null,
) {
    fun toCommand() = CreateTripCommand(
        title, startDate!!, endDate!!, party, companionType, budgetTotal,
        preferenceSnapshot, destinations.map { it.toDomain() },
        TripDayWindow(dayStartAt, firstDayStartAt, lastDayEndAt),
    )
}

/** 여행 편집 — 가변 필드 대체. 취향 스냅숏은 불변. */
data class EditTripRequest(
    @field:CodePointLength(max = TITLE_MAX, message = "제목은 ${TITLE_MAX}자 이하입니다.") val title: String? = null,
    @field:NotNull val startDate: LocalDate?,
    @field:NotNull val endDate: LocalDate?,
    val party: Int = 1,
    val companionType: CompanionType? = null,
    val budgetTotal: Long? = null,
    @field:Valid @field:Size(max = DESTINATIONS_MAX, message = "목적지는 ${DESTINATIONS_MAX}곳 이하입니다.")
    val destinations: List<DestinationDto> = emptyList(),
    /**
     * 일과 창 — 하루 몇 시부터 움직이는가. 전부 생략하면 종전대로 기본 창(09:00~21:00)이다.
     *
     * `dayStartAt` 은 전 일자 공통이고, `firstDayStartAt`·`lastDayEndAt` 은 **그 날에만** 걸린다
     * (비행기·KTX 도착·출발). 첫날 값이 없으면 첫날도 `dayStartAt` 을 따른다.
     */
    val dayStartAt: LocalTime? = null,
    val firstDayStartAt: LocalTime? = null,
    val lastDayEndAt: LocalTime? = null,
    /** 앱 번들 지역 그림 키(TRIP-1789) — 형식만 본다. 목록은 앱이 소유하고, 모르는 키는 앱이 자동으로 폴백한다. `trip.cover_key varchar(40)`. */
    @field:Size(max = 40, message = "커버 키는 40자 이하입니다.")
    @field:Pattern(regexp = "^[A-Za-z0-9_-]+$", message = "커버 키 형식이 올바르지 않습니다.")
    val coverKey: String? = null,
    /** 기간을 바꾸며 일정을 버린다(일수가 달라도) — 사용자 결정 2026-11-06. 저장되는 값이 아니다. */
    val discardItinerary: Boolean = false,
) {
    fun toCommand() = EditTripCommand(
        title, startDate!!, endDate!!, party, companionType, budgetTotal, destinations.map { it.toDomain() },
        TripDayWindow(dayStartAt, firstDayStartAt, lastDayEndAt), coverKey, discardItinerary,
    )
}

data class TripResponse(
    val tripId: UUID,
    val title: String,
    val startDate: LocalDate,
    val endDate: LocalDate,
    val party: Int,
    val companionType: CompanionType?,
    val budgetTotal: Long?,
    val preferenceSnapshot: Map<String, Any?>,
    val destinations: List<DestinationDto>,
    val status: TripStatus,
    val createdAt: Instant,
    val updatedAt: Instant,
    /** 등록 숙소 **수**(BR-U6-22). 0 이면 화면이 `숙소 미등록` 칩을 그린다. */
    val baseCount: Int,
    /** 일정이 있는 **일수**. 0 = 아직 생성되지 않음. 개수이지 시간이 아니다(INV-3). */
    val itineraryDayCount: Int,
    /**
     * 일정 조회(`GET /trips/{id}/itinerary`)의 `status`·`generationState`·`generationMode` 와 같은 값 — 일정이 없으면 null.
     * 목록 화면이 이 넷을 알려고 여행마다 일정을 따로 부르지 않게 싣는다(10-14 개발 서버 429).
     */
    val itineraryStatus: String?,
    val itineraryGenerationState: String?,
    val itineraryGenerationMode: String?,
    /** 진행 중 생성 세션이 있는가 — 일정 조회의 `generationSessionId != null` 과 같다. */
    val itineraryGenerating: Boolean,
    /**
     * 여행이 끝난 **시점**(TRIP-826). 안 끝났으면 null.
     *
     * **분기는 [status] 로, 표시는 이 값으로.** 둘은 만들어지는 방식이 다르다 —
     * [status] 의 `ENDED` 는 날짜에서 **즉시 파생**되고(`statusAt`), 이 값은 종료 스윕이
     * **10분 주기로** 채운다. 그래서 여행이 막 끝난 직후에는 `status=ENDED` 인데 이 값이
     * 아직 null 인 창이 있다.
     *
     * 이 값의 null 로 "안 끝났다"를 판정하면 **그 창에서 끝난 여행을 진행 중으로 본다.**
     * 끝났는지는 [status], 언제 끝났는지(상대 표기·정렬)는 이 값이다.
     */
    val endedAt: Instant?,
    /**
     * 일과 창(V2.62) — 미설정이면 null 이고 서버가 기본 창(09:00~21:00)을 쓴다.
     *
     * **응답에 반드시 실어야 한다.** 편집 요청은 가변 필드를 **대체**하므로(budgetTotal 과 같은 규칙)
     * 클라이언트가 현재 값을 못 읽으면 다른 칸만 고치려다 이 값을 지운다 — "여행 편집했더니
     * 9시로 돌아갔다"가 된다. 적대적 리뷰가 잡은 자리다.
     */
    val dayStartAt: LocalTime?,
    val firstDayStartAt: LocalTime?,
    val lastDayEndAt: LocalTime?,
    /** 커버 — 편집은 대체라 [dayStartAt] 과 같은 이유로 응답에 실어야 한다(안 실으면 다른 칸을 고칠 때 지워진다). */
    val coverKey: String?,
) {
    companion object {
        /**
         * [counts] 에 **기본값을 두지 않는다.** 기본값을 두면 새 표면이 그것을 물려받아 실제로는
         * 숙소·일정이 있는 여행에 0 을 실어 보낸다 — 화면은 그 응답으로 캐시를 갱신하고 카드가
         * `숙소 미등록` 이 된다. 부르는 쪽이 매번 무엇인지 말하게 한다.
         */
        fun from(t: Trip, today: LocalDate, counts: TripCounts) = TripResponse(
            tripId = t.tripId, title = t.title, startDate = t.startDate, endDate = t.endDate,
            party = t.party, companionType = t.companionType, budgetTotal = t.budgetTotal,
            preferenceSnapshot = t.preferenceSnapshot, destinations = t.destinations.map { DestinationDto.from(it) },
            status = t.statusAt(today), createdAt = t.createdAt, updatedAt = t.updatedAt,
            baseCount = counts.baseCount, itineraryDayCount = counts.itineraryDayCount,
            itineraryStatus = counts.itineraryStatus, itineraryGenerationState = counts.itineraryGenerationState,
            itineraryGenerationMode = counts.itineraryGenerationMode, itineraryGenerating = counts.itineraryGenerating,
            endedAt = t.endedAt,
            dayStartAt = t.dayWindow.dayStartAt,
            firstDayStartAt = t.dayWindow.firstDayStartAt,
            lastDayEndAt = t.dayWindow.lastDayEndAt,
            coverKey = t.coverKey,
        )
    }
}
