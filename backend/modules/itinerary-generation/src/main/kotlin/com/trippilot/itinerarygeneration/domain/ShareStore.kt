package com.trippilot.itinerarygeneration.domain

import java.time.Instant
import java.util.UUID

/** 일정 공유 링크 행(`trip_share`) — 여행당 하나. 토큰은 해시로만 저장한다. */
data class ShareRow(val shareId: UUID, val tripId: UUID, val destinationLabel: String, val regionCode: String?, val createdAt: Instant)

interface ShareStore {
    /** 켜기/재발급 — 이미 있으면 토큰 해시만 갈아 끼운다(옛 링크 즉시 폐기, share_id 유지). */
    fun replace(tripId: UUID, tokenHash: String, destinationLabel: String, regionCode: String?): ShareRow
    fun delete(tripId: UUID)
    fun findByTrip(tripId: UUID): ShareRow?
    fun findByHash(tokenHash: String): ShareRow?
    fun recordView(shareId: UUID, src: String?, utmSource: String?, utmMedium: String?, utmCampaign: String?)
}
