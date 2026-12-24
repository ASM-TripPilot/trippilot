package com.trippilot.itinerarygeneration.adapter.out.persistence

import com.trippilot.itinerarygeneration.domain.DaySnapshot
import com.trippilot.itinerarygeneration.domain.ItineraryRevision
import com.trippilot.itinerarygeneration.domain.ItineraryRevisionRepository
import com.trippilot.itinerarygeneration.domain.ItineraryRevisionSummary
import com.trippilot.itinerarygeneration.domain.ItinerarySnapshot
import com.trippilot.itinerarygeneration.domain.NewRevision
import com.trippilot.itinerarygeneration.domain.RevisionActor
import com.trippilot.itinerarygeneration.domain.RevisionKind
import com.trippilot.itinerarygeneration.domain.SlotSnapshot
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.ColumnTransformer
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.util.UUID

/** itinerary_revision 매핑(V2.14). app_user 는 UPDATE/DELETE 권한 없음 — 되돌리기는 새 행을 쌓는다. */
@Entity
@Table(name = "itinerary_revision")
class ItineraryRevisionEntity(
    @Id @Column(name = "revision_id") var revisionId: UUID,
    @Column(name = "trip_id") var tripId: UUID,
    @Column(name = "itinerary_id") var itineraryId: UUID,
    @Column(name = "seq") var seq: Int,
    @Column(name = "actor") var actor: String,
    @Column(name = "kind") var kind: String,
    @Column(name = "summary") var summary: String,
    @Column(name = "detail") var detail: String?,
    // 스냅숏은 Map 으로 jsonb 매핑 — 문자열을 미리 직렬화해 넘기면 이중 인코딩된다.
    // 최상위가 객체가 아닌 옛 행(`[]`·스칼라·jsonb null)은 **읽는 SQL 에서** `{}` 로 바꾼다 — 그대로면 Hibernate 가 엔티티를 적재하는 순간
    // 던져, 그 여행의 리비전 목록 전체가 500 이 된다(목록도 엔티티를 읽는다). `{}` 는 `days` 가 없어 복원 불가(409)로 읽힌다(TRIP-1476 과 같은 방식).
    @JdbcTypeCode(SqlTypes.JSON)
    @ColumnTransformer(read = "CASE WHEN jsonb_typeof(snapshot) = 'object' THEN snapshot ELSE jsonb_build_object() END")
    @Column(name = "snapshot") var snapshot: Map<String, Any>,
    @Column(name = "created_at") var createdAt: Instant,
)

interface ItineraryRevisionJpaRepository : JpaRepository<ItineraryRevisionEntity, UUID> {
    fun findByTripIdOrderBySeqDesc(tripId: UUID, pageable: Pageable): List<ItineraryRevisionEntity>
    fun existsByTripId(tripId: UUID): Boolean
    fun findFirstByTripIdOrderBySeqDesc(tripId: UUID): ItineraryRevisionEntity?
}

@Component
class ItineraryRevisionRepositoryAdapter(
    private val jpa: ItineraryRevisionJpaRepository,
) : ItineraryRevisionRepository {

    /**
     * seq = 현재 최대+1. 동시 기록이 같은 seq 를 집으면 UNIQUE 제약(ux_itinerary_revision_seq)이 막는다 —
     * 앱에서 몰래 덮어쓰는 것보다 실패로 드러나는 편이 낫다(INV-U3-06).
     */
    @Transactional
    override fun append(revision: NewRevision): ItineraryRevision {
        val nextSeq = (jpa.findFirstByTripIdOrderBySeqDesc(revision.tripId)?.seq ?: 0) + 1
        val entity = ItineraryRevisionEntity(
            revisionId = UUID.randomUUID(),
            tripId = revision.tripId,
            itineraryId = revision.itineraryId,
            seq = nextSeq,
            actor = revision.actor.name,
            kind = revision.kind.name,
            summary = revision.summary,
            detail = revision.detail,
            snapshot = revision.snapshot.toMap(),
            createdAt = revision.createdAt,
        )
        return jpa.save(entity).toDomain()
    }

    override fun findSummaries(tripId: UUID, limit: Int): List<ItineraryRevisionSummary> =
        jpa.findByTripIdOrderBySeqDesc(tripId, PageRequest.of(0, limit)).map {
            ItineraryRevisionSummary(
                it.revisionId, it.seq, RevisionActor.valueOf(it.actor), RevisionKind.valueOf(it.kind),
                it.summary, it.detail, it.createdAt,
            )
        }

    override fun existsForTrip(tripId: UUID): Boolean = jpa.existsByTripId(tripId)

    override fun findById(revisionId: UUID): ItineraryRevision? =
        jpa.findById(revisionId).orElse(null)?.toDomain()

    private fun ItineraryRevisionEntity.toDomain() = ItineraryRevision(
        revisionId, tripId, itineraryId, seq, RevisionActor.valueOf(actor), RevisionKind.valueOf(kind),
        summary, detail, snapshot.toSnapshot(), createdAt,
    )

    // ---- 스냅숏 ↔ jsonb(Map). 저장 형식이 계약이라 필드명을 여기서 고정한다.
    private fun ItinerarySnapshot.toMap(): Map<String, Any> = mapOf(
        "days" to days.map { d ->
            mapOf(
                "date" to d.date.toString(),
                "slots" to d.slots.map { s ->
                    buildMap {
                        put("poiId", s.poiId.toString())
                        put("startAt", s.startAt.toString())
                        put("endAt", s.endAt.toString())
                        put("isFixed", s.isFixed)
                        put("endsNextDay", s.endsNextDay)
                        s.distanceRange?.let { put("distanceRange", it) }
                        s.placementReason?.let { put("placementReason", it) }
                        s.displayName?.let { put("displayName", it) }
                        s.displayCategory?.let { put("displayCategory", it) }
                    }
                },
            )
        },
    )

    /**
     * 스냅숏은 **복원(파괴적 쓰기)의 입력**이라 부분 파싱을 허용하지 않는다 — 조각 하나라도 못 읽으면
     * 빈 스냅숏을 돌려주고, 서비스가 그것을 "복원 불가"로 막는다(INV-4: 조용히 일부만 적용 금지).
     * 목록 조회는 엔티티를 읽지만 이 해석은 타지 않는다 — 최상위 모양은 읽는 SQL([ItineraryRevisionEntity.snapshot])이 거른다.
     * 원소는 하나씩 객체인지 본다: `as? List<Map<..>>` 는 타입 소거로 "리스트인가"만 확인해, 객체가 아닌 원소가 다음 줄에서 500 이 됐다.
     */
    private fun Map<String, Any>.toSnapshot(): ItinerarySnapshot {
        val rawDays = this["days"] as? List<*> ?: return ItinerarySnapshot(emptyList())
        val days = rawDays.map { raw ->
            val d = raw as? Map<*, *> ?: return ItinerarySnapshot(emptyList())
            val date = (d["date"] as? String)?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                ?: return ItinerarySnapshot(emptyList()) // 하나라도 못 읽으면 전체를 못 읽은 것으로 본다
            val rawSlots = d["slots"] as? List<*> ?: return ItinerarySnapshot(emptyList())
            val slots = rawSlots.map { (it as? Map<*, *>)?.toSlot() ?: return ItinerarySnapshot(emptyList()) }
            DaySnapshot(date, slots)
        }
        return ItinerarySnapshot(days)
    }

    private fun Map<*, *>.toSlot(): SlotSnapshot? {
        val poiId = (this["poiId"] as? String)?.let { runCatching { UUID.fromString(it) }.getOrNull() } ?: return null
        val startAt = (this["startAt"] as? String)?.let { runCatching { LocalTime.parse(it) }.getOrNull() } ?: return null
        val endAt = (this["endAt"] as? String)?.let { runCatching { LocalTime.parse(it) }.getOrNull() } ?: return null
        return SlotSnapshot(
            poiId, startAt, endAt,
            this["isFixed"] as? Boolean ?: false,
            this["endsNextDay"] as? Boolean ?: false,
            this["distanceRange"] as? String,
            this["placementReason"] as? String,
            this["displayName"] as? String,
            this["displayCategory"] as? String,
        )
    }
}
