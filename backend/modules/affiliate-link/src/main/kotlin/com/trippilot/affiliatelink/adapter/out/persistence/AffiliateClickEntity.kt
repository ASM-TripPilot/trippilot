package com.trippilot.affiliatelink.adapter.out.persistence

import com.trippilot.affiliatelink.domain.OutboundClick
import com.trippilot.affiliatelink.domain.OutboundClickPort
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.slf4j.LoggerFactory
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Component
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

/** affiliate_click 매핑(V2.59 — 개번 사유는 마이그레이션 주석). stay_id 는 합성 경계 키 — stay 테이블 FK 아님(시드 재생성이 지운다). */
@Entity
@Table(name = "affiliate_click")
class AffiliateClickEntity(
    @Id @Column(name = "click_id") var clickId: UUID,
    @Column(name = "account_id") var accountId: UUID?,
    @Column(name = "stay_id") var stayId: String,
    @Column(name = "vendor") var vendor: String,
    @Column(name = "check_in") var checkIn: LocalDate?,
    @Column(name = "check_out") var checkOut: LocalDate?,
    @Column(name = "adults") var adults: Int?,
    @Column(name = "clicked_at") var clickedAt: Instant,
    // 칸 2(포스트백 수신) 어휘 — domain-entities C5: NONE·RECEIVED. 지금은 전부 NONE.
    @Column(name = "postback_status") var postbackStatus: String,
    @Column(name = "source") var source: String?,
)

interface AffiliateClickJpaRepository : JpaRepository<AffiliateClickEntity, UUID>

@Component
class AffiliateClickRepositoryAdapter(
    private val jpa: AffiliateClickJpaRepository,
) : OutboundClickPort {
    override fun record(click: OutboundClick) {
        try {
            save(click)
        } catch (e: DataIntegrityViolationException) {
            // 토큰은 아직 유효한데 계정은 이미 없다(파기 직후) — 계정 FK 에 걸려 행째 잃으면 click_id(수수료 귀속 키)가 사라진다.
            // 익명 클릭으로 한 번 더 남긴다. 이 표의 FK 는 account_id 하나뿐이라 SQLSTATE 23503 이 곧 그 FK 다.
            if (click.accountId == null || !e.isForeignKeyViolation()) throw e
            log.warn("아웃바운드 클릭의 계정이 없어 익명으로 남긴다. clickId={}", click.clickId)
            save(click.copy(accountId = null))
        }
    }

    private fun save(click: OutboundClick) {
        jpa.save(
            AffiliateClickEntity(
                clickId = click.clickId,
                accountId = click.accountId,
                stayId = click.stayId,
                vendor = click.vendor,
                checkIn = click.query.checkIn,
                checkOut = click.query.checkOut,
                adults = click.query.adults,
                clickedAt = click.clickedAt,
                postbackStatus = "NONE",
                source = click.source,
            ),
        )
    }

    private fun DataIntegrityViolationException.isForeignKeyViolation(): Boolean =
        generateSequence<Throwable>(this) { it.cause }.filterIsInstance<java.sql.SQLException>().any { it.sqlState == FK_VIOLATION }

    private companion object {
        private val log = LoggerFactory.getLogger(AffiliateClickRepositoryAdapter::class.java)
        private const val FK_VIOLATION = "23503"
    }
}
