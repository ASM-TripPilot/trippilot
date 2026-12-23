package com.trippilot.auth.application

import com.trippilot.auth.domain.Account
import com.trippilot.auth.domain.AccountId
import com.trippilot.auth.domain.AccountStatus
import com.trippilot.auth.domain.AgeMethod
import com.trippilot.auth.domain.CascadeSummary
import com.trippilot.auth.domain.DeletionSchedule
import com.trippilot.auth.domain.RefreshSession
import com.trippilot.auth.domain.consent.ConsentRecord
import com.trippilot.auth.domain.location.LocationConsent
import com.trippilot.auth.domain.location.LocationLegalEvent
import com.trippilot.auth.domain.location.LocationLegalEventType
import com.trippilot.auth.domain.port.AccountRepository
import com.trippilot.auth.domain.port.ConsentRecordRepository
import com.trippilot.auth.domain.port.DeletionScheduleRepository
import com.trippilot.auth.domain.port.LocationConsentStateRepository
import com.trippilot.auth.domain.port.LocationLegalLogRepository
import com.trippilot.auth.domain.port.RefreshSessionRepository
import com.trippilot.auth.domain.port.TermsVersionRepository
import com.trippilot.core.error.ConflictDetected
import com.trippilot.core.error.ResourceNotFound
import com.trippilot.core.event.DomainEvent
import com.trippilot.core.event.DomainEventPublisher
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.nulls.shouldNotBeNull
import io.kotest.matchers.shouldBe
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID

private class FakeAccounts : AccountRepository {
    override fun findActiveByEmail(email: String): Account? = null
    override fun purgeDue(now: Instant, revocationGrace: Duration, limit: Int): List<AccountId> = emptyList()
    val stored = mutableMapOf<AccountId, Account>()
    override fun findById(id: AccountId) = stored[id]
    override fun save(account: Account) = account.also { stored[it.id] = it }
}

private class FakeSchedules : DeletionScheduleRepository {
    val saved = mutableMapOf<UUID, DeletionSchedule>() // deletionId 로 upsert(실제 PK 의미)
    override fun findActive(accountId: AccountId) = saved.values.lastOrNull { it.accountId == accountId && it.active }
    override fun save(schedule: DeletionSchedule) = schedule.also { saved[it.deletionId] = it }
}

private class FakeSessions : RefreshSessionRepository {
    var revokedAccount: AccountId? = null
    override fun save(session: RefreshSession) = session
    override fun findByTokenHash(tokenHash: String): RefreshSession? = null
    override fun revokeChain(chainId: UUID, now: Instant) = 0
    override fun revokeByAccount(accountId: AccountId, now: Instant): Int {
        revokedAccount = accountId; return 1
    }
}

private class FakeLegalLog : LocationLegalLogRepository {
    val events = mutableListOf<LocationLegalEvent>()
    override fun append(event: LocationLegalEvent) { events.add(event) }
    override fun purgeExpired(): Int = 0 // 보존기간 파기는 DB 함수 소관(V2.49) — 단위 대역에선 지울 것이 없다
}

private class FakeStateRepo : LocationConsentStateRepository {
    override fun find(accountId: AccountId): LocationConsent? = null
    override fun save(state: LocationConsent) = state
    override fun lockRouteRecordingConsent(accountId: AccountId) = false
}

private class EmptyTerms : TermsVersionRepository {
    override fun findCurrent(termsType: com.trippilot.auth.domain.consent.TermsType, at: Instant) = null
    override fun findAllCurrent(at: Instant) = emptyList<com.trippilot.auth.domain.consent.TermsVersion>()
}

private class NoopConsentRecords : ConsentRecordRepository {
    override fun append(record: ConsentRecord) {}
    override fun findByAccount(accountId: AccountId) = emptyList<ConsentRecord>()
    override fun lockAccount(accountId: AccountId) {}
}

private class CapturingPublisher : DomainEventPublisher {
    val events = mutableListOf<DomainEvent>()
    override fun publish(event: DomainEvent) { events.add(event) }
}

class AccountDeletionServiceTest : StringSpec({

    val now = Instant.parse("2026-07-19T00:00:00Z")
    val clock = Clock.fixed(now, ZoneOffset.UTC)

    fun fixture(): Triple<AccountDeletionService, FakeAccounts, Triple<FakeSchedules, FakeSessions, CapturingPublisher>> {
        val accounts = FakeAccounts()
        val schedules = FakeSchedules()
        val sessions = FakeSessions()
        val legalLog = FakeLegalLog()
        val publisher = CapturingPublisher()
        val location = LocationConsentService(FakeStateRepo(), legalLog, EmptyTerms(), NoopConsentRecords(), publisher, clock)
        val svc = AccountDeletionService(accounts, schedules, sessions, location, publisher, clock)
        return Triple(svc, accounts, Triple(schedules, sessions, publisher))
    }

    fun activeAccount(accounts: FakeAccounts): AccountId {
        val account = accounts.save(Account.registerViaSocial("u@e.com", AgeMethod.SELF_DECLARED, null, now))
        return account.id
    }

    "삭제 요청 — DELETION_PENDING + 유예 예약 + 세션 폐기 + 이벤트" {
        val (svc, accounts, rest) = fixture()
        val (schedules, sessions, publisher) = rest
        val id = activeAccount(accounts)

        val result = svc.requestDeletion(id)

        accounts.findById(id)!!.status shouldBe AccountStatus.DELETION_PENDING
        result.purgeAt shouldBe now.plus(AccountDeletionService.GRACE_PERIOD)
        result.cascadeSummary.legallyRetained shouldBe listOf("CONSENT_RECORD", "LOCATION_LEGAL_LOG")
        schedules.findActive(id).shouldNotBeNull()
        sessions.revokedAccount shouldBe id // 전 기기 세션 폐기
        // 파기 신호가 **먼저** 나간다 — 계정이 지워지기 전에 저장된 위치정보를 지우라는 뜻이다(INV-L4).
        publisher.events.map { it.eventType } shouldBe
            listOf("auth.GpsRecordingOptOut", "auth.AccountDeletionRequested")
    }

    "삭제 요청 시 GPS 파기(PURGE) 로그가 남는다" {
        val accounts = FakeAccounts()
        val legalLog = FakeLegalLog()
        val location = LocationConsentService(FakeStateRepo(), legalLog, EmptyTerms(), NoopConsentRecords(), CapturingPublisher(), clock)
        val svc = AccountDeletionService(accounts, FakeSchedules(), FakeSessions(), location, CapturingPublisher(), clock)
        val id = activeAccount(accounts)

        svc.requestDeletion(id)

        legalLog.events.single().eventType shouldBe LocationLegalEventType.PURGE
    }

    "이미 삭제 진행 중이면 409" {
        val (svc, accounts, _) = fixture()
        val id = activeAccount(accounts)
        svc.requestDeletion(id)

        shouldThrow<ConflictDetected> { svc.requestDeletion(id) }
    }

    "계정은 ACTIVE 인데 활성 예약이 남아 있으면(데이터 어긋남) 409 이고 계정을 건드리지 않는다" {
        val (svc, accounts, rest) = fixture()
        val (schedules, sessions, _) = rest
        val id = activeAccount(accounts)
        schedules.save(DeletionSchedule.create(id, now, now.plus(AccountDeletionService.GRACE_PERIOD), CascadeSummary.forAccount()))

        shouldThrow<ConflictDetected> { svc.requestDeletion(id) }

        // 선검사가 없으면 상태가 먼저 바뀌고 두 번째 예약 INSERT 로 간다 — 실 DB 에선 유니크 위반이 그걸 되돌리지만 여기선 막을 것이 없다.
        accounts.findById(id)!!.status shouldBe AccountStatus.ACTIVE
        schedules.saved.values.count { it.accountId == id } shouldBe 1
        sessions.revokedAccount shouldBe null
    }

    "철회 — DELETION_PENDING → ACTIVE + 예약 취소 + 이벤트" {
        val (svc, accounts, rest) = fixture()
        val (schedules, _, publisher) = rest
        val id = activeAccount(accounts)
        svc.requestDeletion(id)
        publisher.events.clear()

        svc.cancelDeletion(id)

        accounts.findById(id)!!.status shouldBe AccountStatus.ACTIVE
        schedules.findActive(id) shouldBe null // 더 이상 활성 예약 없음
        publisher.events.map { it.eventType } shouldBe listOf("auth.AccountDeletionCancelled")
    }

    "활성 예약이 없으면 철회는 404" {
        val (svc, accounts, _) = fixture()
        val id = activeAccount(accounts)
        shouldThrow<ResourceNotFound> { svc.cancelDeletion(id) }
    }
})
