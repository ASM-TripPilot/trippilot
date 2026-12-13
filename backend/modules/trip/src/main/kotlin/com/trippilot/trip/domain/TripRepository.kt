package com.trippilot.trip.domain

import java.time.Instant
import java.util.UUID

/** 여행 영속 포트. 소프트삭제는 save(deletedAt 설정)로. 소유 스코프 인가는 서비스가 판정. */
interface TripRepository {
    fun save(trip: Trip): Trip
    fun findById(tripId: UUID): Trip?
    fun findByAccount(accountId: UUID): List<Trip>

    /** [since] 이후에 만든 여행 수 — **지운 여행도 센다**(만들고 지우기를 되풀이해 상한을 비켜 가지 못하게). */
    fun countCreatedSince(accountId: UUID, since: Instant): Long
}
