package com.trippilot.trip.adapter.out.persistence

import com.trippilot.trip.domain.CompanionType
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripDayWindow
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripRepository
import com.trippilot.trip.domain.TripStatus
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import java.time.Instant
import java.util.UUID

interface TripJpaRepository : JpaRepository<TripEntity, UUID> {
    fun findByAccountId(accountId: UUID): List<TripEntity>
    fun countByAccountIdAndCreatedAtGreaterThanEqual(accountId: UUID, since: Instant): Long

    /** 트랜잭션 범위 권고 잠금. FROM 절 형태 사유는 `GenerationSessionJpaRepository.advisoryXactLock` 주석과 같다. */
    @Query(value = "SELECT 1 FROM pg_advisory_xact_lock(:namespace, :key)", nativeQuery = true)
    fun advisoryXactLock(@Param("namespace") namespace: Int, @Param("key") key: Int): Int
}

interface TripDestinationJpaRepository : JpaRepository<TripDestinationEntity, UUID> {
    fun findByTripIdOrderBySeqAsc(tripId: UUID): List<TripDestinationEntity>

    // 즉시 실행 bulk delete — 파생 deleteBy(em.remove 큐잉)는 flush에서 INSERT 뒤로 밀려
    // 재삽입 시 ux_trip_destination_seq 중복키가 난다(anti-patterns.md).
    @Modifying
    @Query("delete from TripDestinationEntity d where d.tripId = :tripId")
    fun deleteByTripId(@Param("tripId") tripId: UUID)
}

@Component
class TripRepositoryAdapter(
    private val trips: TripJpaRepository,
    private val destinations: TripDestinationJpaRepository,
) : TripRepository {

    @Transactional
    override fun save(trip: Trip): Trip {
        trips.save(trip.toEntity())
        destinations.deleteByTripId(trip.tripId)          // 목적지 전체 교체(생성·편집 공통)
        trip.destinations.forEach {
            destinations.save(
                TripDestinationEntity(UUID.randomUUID(), trip.tripId, it.seq, it.region, it.nights, it.regionCode),
            )
        }
        return trip
    }

    @Transactional(readOnly = true)
    override fun findById(tripId: UUID): Trip? = trips.findById(tripId).orElse(null)?.toDomain()

    @Transactional(readOnly = true)
    override fun findByAccount(accountId: UUID): List<Trip> = trips.findByAccountId(accountId).map { it.toDomain() }

    @Transactional(readOnly = true)
    override fun countCreatedSince(accountId: UUID, since: Instant): Long =
        trips.countByAccountIdAndCreatedAtGreaterThanEqual(accountId, since)

    // 트랜잭션 밖에서 부르면 문장이 끝나자마자 풀려 아무것도 줄 세우지 않는다 — MANDATORY 로 그 호출을 터뜨린다.
    // UUID 를 int 로 접어 다른 계정과 키가 겹칠 수 있다 — 잠깐 같이 줄을 설 뿐 틀린 결과는 없다(일정 생성 잠금과 같다).
    @Transactional(propagation = Propagation.MANDATORY)
    override fun lockAccount(accountId: UUID) {
        trips.advisoryXactLock(LOCK_NAMESPACE, accountId.hashCode())
    }

    private fun Trip.toEntity() = TripEntity(
        tripId = tripId, accountId = accountId, title = title, startDate = startDate, endDate = endDate,
        party = party, companionType = companionType?.name, budgetTotal = budgetTotal,
        preferenceSnapshot = preferenceSnapshot.toMutableMap(), status = status.name,
        deletedAt = deletedAt, createdAt = createdAt, updatedAt = updatedAt, endedAt = endedAt,
        dayStartAt = dayWindow.dayStartAt, firstDayStartAt = dayWindow.firstDayStartAt,
        lastDayEndAt = dayWindow.lastDayEndAt, coverKey = coverKey,
    )

    private fun TripEntity.toDomain(): Trip {
        val dests = destinations.findByTripIdOrderBySeqAsc(tripId).map { TripDestination(it.seq, it.region, it.nights, it.regionCode) }
        return Trip.reconstitute(
            tripId = tripId, accountId = accountId, title = title, startDate = startDate, endDate = endDate,
            party = party, companionType = companionType?.let { CompanionType.valueOf(it) }, budgetTotal = budgetTotal,
            preferenceSnapshot = preferenceSnapshot, destinations = dests, status = TripStatus.valueOf(status),
            deletedAt = deletedAt, createdAt = createdAt, updatedAt = updatedAt, endedAt = endedAt,
            dayWindow = TripDayWindow(dayStartAt, firstDayStartAt, lastDayEndAt), coverKey = coverKey,
        )
    }
}

/** 다른 모듈의 권고 잠금 이름공간(403 생성 세션 · 816 도우미 · 828·829 회고 · 0x4E50·0x4E53 알림)과 겹치지 않게. */
private const val LOCK_NAMESPACE = 1208
