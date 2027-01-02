package com.trippilot.accommodationsearch.api

/**
 * 인기 숙소(큐레이션) 조회 퍼사드(R1) — itinerary-generation 의 공유 열람이 목적지 도시의 줄을 같이 싣는다.
 * 내부 도메인 타입(`CuratedStay`)을 계약에 싣지 않는다. 평점·가격 필드는 의도적으로 없다(BR-U1-18 · INV-U1-05).
 */
interface CuratedStayFacade {
    /** 지역 코드(시도 2자리·시군구 5자리)가 속한 도시의 목록, 순위 오름차순. 모르는 도시·코드 없음이면 빈 목록. */
    fun byRegionCode(regionCode: String?): List<CuratedStayView>
}

/** [stayId] 는 `"TRIPCOM:{hotelId}"` — `/stays/{stayId}/outbound` 에 그대로 넘긴다. */
data class CuratedStayView(val rank: Int, val stayId: String, val name: String, val address: String?, val imageUrl: String)
