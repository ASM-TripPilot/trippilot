package com.trippilot.affiliatelink.adapter.out.persistence

import com.trippilot.affiliatelink.domain.OutboundClick
import com.trippilot.affiliatelink.domain.OutboundQuery
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import org.springframework.dao.DataIntegrityViolationException
import java.sql.SQLException
import java.time.Instant
import java.util.UUID

/** 실 DB 경로(계정 FK)는 `OutboundApiIT` 가 본다 — 여기는 **무엇에만** 다시 저장하는지를 본다. */
class AffiliateClickRepositoryAdapterTest : StringSpec({
    fun violation(sqlState: String) = DataIntegrityViolationException("x", SQLException("x", sqlState))
    fun click(accountId: UUID?) = OutboundClick(UUID.randomUUID(), accountId, "STUB:jeju-001", "web", OutboundQuery(), Instant.EPOCH)

    "계정 FK 위반이면 계정만 비우고 한 번 더 남긴다" {
        val jpa = mockk<AffiliateClickJpaRepository>()
        val saved = mutableListOf<UUID?>()
        every { jpa.save(any()) } answers {
            val e = firstArg<AffiliateClickEntity>().also { saved += it.accountId }
            if (e.accountId != null) throw violation("23503") else e
        }
        val c = click(UUID.randomUUID())

        AffiliateClickRepositoryAdapter(jpa).record(c)

        saved shouldBe listOf(c.accountId, null)
    }

    "FK 가 아닌 무결성 위반과 익명 클릭의 위반은 다시 저장하지 않는다 — 서비스가 에러 로그로 남긴다" {
        val jpa = mockk<AffiliateClickJpaRepository>()
        every { jpa.save(any()) } throws violation("23514")
        shouldThrow<DataIntegrityViolationException> { AffiliateClickRepositoryAdapter(jpa).record(click(UUID.randomUUID())) }
        verify(exactly = 1) { jpa.save(any()) }

        val anon = mockk<AffiliateClickJpaRepository>()
        every { anon.save(any()) } throws violation("23503")
        shouldThrow<DataIntegrityViolationException> { AffiliateClickRepositoryAdapter(anon).record(click(null)) }
        verify(exactly = 1) { anon.save(any()) }
    }
})
