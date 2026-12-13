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

    /** 이 계정의 여행 생성을 줄 세운 채 [block] 을 한 트랜잭션에서 돌린다 — 잠금은 커밋 때 풀린다. [block] 안에서 외부 호출 금지. */
    fun <T> withAccountLock(accountId: UUID, block: () -> T): T
}
