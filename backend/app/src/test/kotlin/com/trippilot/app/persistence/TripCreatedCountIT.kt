package com.trippilot.app.persistence

import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import com.trippilot.trip.domain.Trip
import com.trippilot.trip.domain.TripDestination
import com.trippilot.trip.domain.TripRepository
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

/**
 * 하루 여행 생성 상한이 세는 수(`countCreatedSince`)의 실 DB 왕복 — 파생 쿼리 이름이 실제 컬럼에 닿는지,
 * **지운 여행도 세는지**(소프트 삭제 필터가 끼면 만들고 지우기로 상한을 비켜 간다)는 대역으로 못 본다.
 */
@SpringBootTest
class TripCreatedCountIT : AbstractPostgresIntegrationTest() {

    @Autowired private lateinit var trips: TripRepository

    @Autowired private lateinit var accounts: AccountRepository

    private val since: Instant = Instant.parse("2026-12-14T15:00:00Z")

    /** trip.account_id 는 account 를 FK 로 건다. */
    private fun newAccountId(): UUID =
        accounts.save(Account.registerViaSocial(null, AgeMethod.SELF_DECLARED, null, since)).id.value

    private fun saveTrip(accountId: UUID, createdAt: Instant): Trip = trips.save(
        Trip.create(
            accountId, "상한", LocalDate.parse("2027-01-10"), LocalDate.parse("2027-01-12"),
            2, null, null, emptyMap(), listOf(TripDestination(0, "제주", 2)), createdAt,
        ),
    )

    @Test
    fun `since 이후에 만든 여행만 세고 지운 여행도 센다`() {
        val acc = newAccountId()
        saveTrip(acc, since.minusSeconds(1))                                   // 경계 직전 — 안 센다
        saveTrip(acc, since)                                                   // 경계 그 시각 — 센다
        trips.save(saveTrip(acc, since.plusSeconds(60)).softDelete(since.plusSeconds(120)))  // 지웠어도 센다
        saveTrip(newAccountId(), since.plusSeconds(60))                        // 다른 계정 — 안 센다

        trips.countCreatedSince(acc, since) shouldBe 2
    }
}
