package com.trippilot.auth.adapter.out.persistence

import com.trippilot.auth.domain.AccountId
import com.trippilot.auth.domain.CascadeSummary
import com.trippilot.auth.domain.DeletionSchedule
import com.trippilot.auth.domain.port.DeletionScheduleRepository
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.ColumnTransformer
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.slf4j.LoggerFactory
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Repository
import java.time.Instant
import java.util.UUID

/** deletion_schedule 매핑(V1.4). cascade_summary 는 jsonb(범주 목록). 활성=cancelled_at IS NULL(INV-D1). */
@Entity
@Table(name = "deletion_schedule")
class DeletionScheduleJpaEntity(
    @Id
    @Column(name = "deletion_id")
    var deletionId: UUID,

    @Column(name = "account_id")
    var accountId: UUID,

    @Column(name = "requested_at")
    var requestedAt: Instant,

    @Column(name = "purge_at")
    var purgeAt: Instant,

    // 값은 `Any?` 로 받는다 — `List<String>` 이면 목록이 아닌 값 하나로 Hibernate 가 적재에서 던져 그 계정의 삭제 요청·**철회**가 500 이 된다
    // (철회 못 하면 30일 뒤 파기된다). 최상위가 객체가 아니면 읽는 SQL 에서 `{}` 로 바꾼다. 요청 때 고지한 기록이라 철회 저장이 덮지 않는다(updatable=false).
    @JdbcTypeCode(SqlTypes.JSON)
    @ColumnTransformer(read = "CASE WHEN jsonb_typeof(cascade_summary) = 'object' THEN cascade_summary ELSE jsonb_build_object() END")
    @Column(name = "cascade_summary", updatable = false)
    var cascadeSummary: Map<String, Any?>,

    @Column(name = "cancelled_at")
    var cancelledAt: Instant?,
)

interface DeletionScheduleJpaRepository : JpaRepository<DeletionScheduleJpaEntity, UUID> {
    fun findFirstByAccountIdAndCancelledAtIsNull(accountId: UUID): DeletionScheduleJpaEntity?
}

/** DeletionScheduleRepository 포트의 JPA 구현. */
@Repository
class JpaDeletionScheduleRepository(
    private val jpa: DeletionScheduleJpaRepository,
) : DeletionScheduleRepository {
    override fun findActive(accountId: AccountId): DeletionSchedule? =
        jpa.findFirstByAccountIdAndCancelledAtIsNull(accountId.value)?.toDomain()

    override fun save(schedule: DeletionSchedule): DeletionSchedule {
        // saveAndFlush — 동시 삭제요청 경합 시 ux_deletion_active 위반을 커밋 전 표면화(서비스가 409 로 변환).
        jpa.saveAndFlush(schedule.toEntity())
        return schedule
    }
}

private fun DeletionScheduleJpaEntity.toDomain(): DeletionSchedule =
    DeletionSchedule.reconstitute(
        deletionId = deletionId,
        accountId = AccountId(accountId),
        requestedAt = requestedAt,
        purgeAt = purgeAt,
        // 이 요약은 고지 기록일 뿐 파기 대상을 정하지 않는다(파기는 CascadeSummary.forAccount 의 목록을 쓴다) — 못 읽는 값은 비우고 남긴다.
        cascadeSummary = CascadeSummary(
            purgeScheduled = stringList("purgeScheduled"),
            legallyRetained = stringList("legallyRetained"),
        ),
        cancelledAt = cancelledAt,
    )

private fun DeletionScheduleJpaEntity.stringList(key: String): List<String> {
    val raw = cascadeSummary[key] as? List<*>
    if (raw == null || raw.any { it !is String }) {
        log.warn("deletion_schedule.cascade_summary unreadable deletionId={} key={} — 읽을 수 있는 값만 쓴다", deletionId, key)
    }
    return raw.orEmpty().filterIsInstance<String>()
}

private val log = LoggerFactory.getLogger(JpaDeletionScheduleRepository::class.java)

private fun DeletionSchedule.toEntity(): DeletionScheduleJpaEntity =
    DeletionScheduleJpaEntity(
        deletionId = deletionId,
        accountId = accountId.value,
        requestedAt = requestedAt,
        purgeAt = purgeAt,
        cascadeSummary = mapOf(
            "purgeScheduled" to cascadeSummary.purgeScheduled,
            "legallyRetained" to cascadeSummary.legallyRetained,
        ),
        cancelledAt = cancelledAt,
    )
