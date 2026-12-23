package com.trippilot.notification.application

import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.trippilot.notification.domain.DevicePlatform
import com.trippilot.notification.domain.Notification
import com.trippilot.notification.domain.PushedCounts
import com.trippilot.notification.domain.NotificationKind
import com.trippilot.notification.domain.NotificationRepository
import com.trippilot.notification.domain.NotificationToggle
import com.trippilot.notification.domain.NotificationToggleRepository
import com.trippilot.notification.domain.OsPermission
import com.trippilot.notification.domain.PushMessage
import com.trippilot.notification.domain.PushPort
import com.trippilot.notification.domain.PushRateLimited
import com.trippilot.notification.domain.PushReceipt
import com.trippilot.notification.domain.PushStatus
import com.trippilot.notification.domain.PushToken
import com.trippilot.notification.domain.PushTokenRepository
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.collections.shouldBeEmpty
import io.kotest.matchers.collections.shouldContainExactly
import io.kotest.matchers.collections.shouldContainExactlyInAnyOrder
import io.kotest.matchers.shouldBe
import io.kotest.property.Arb
import io.kotest.property.PropTestConfig
import io.kotest.property.arbitrary.enum
import io.kotest.property.arbitrary.int
import io.kotest.property.arbitrary.list
import io.kotest.property.arbitrary.boolean
import io.kotest.property.checkAll
import org.slf4j.LoggerFactory
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID

/**
 * 푸시 채널 판정과 죽은 토큰 처리(INV-U6-02 · 06 · 07 · BR-U6-38).
 *
 * 성질로 쓰는 이유는 조합이 곱해지기 때문이다 — 기기 수 × OS 권한 × 무효화 여부 × 토글 × 발송 결과.
 * 손으로 고른 예시는 반드시 성기고, **틀린 결과가 조용하다**: 알림이 안 왔는데 오류도 로그도 없다.
 */
class PushDispatchPropertyTest : StringSpec({

    val acc = UUID.randomUUID()
    val clock: Clock = Clock.fixed(Instant.parse("2026-08-14T12:00:00Z"), ZoneOffset.UTC)

    class Tokens(initial: List<PushToken> = emptyList()) : PushTokenRepository {
        val rows = initial.toMutableList()
        val invalidated = mutableListOf<String>()
        override fun register(token: PushToken) = token.also { rows += it }
        override fun findActive(accountId: UUID) =
            rows.filter { it.accountId == accountId && it.invalidatedAt == null }
        override fun invalidate(token: String, at: Instant): Boolean {
            val i = rows.indexOfFirst { it.token == token && it.invalidatedAt == null }
            if (i < 0) return false
            rows[i] = rows[i].copy(invalidatedAt = at)
            invalidated += token
            return true
        }
        override fun invalidateIfNotSeenSince(token: String, notSeenAfter: Instant, at: Instant): Boolean {
            val i = rows.indexOfFirst { it.token == token && it.invalidatedAt == null && !it.lastSeenAt.isAfter(notSeenAfter) }
            if (i < 0) return false
            rows[i] = rows[i].copy(invalidatedAt = at)
            invalidated += token
            return true
        }
        override fun remove(accountId: UUID, token: String) = rows.removeIf { it.token == token }
    }

    class Notifications : NotificationRepository {
        val appended = mutableListOf<Notification>()

        /**
         * 발송량 상한 판정용(COST-U6-01). 대역은 **푸시가 나간 것으로 표시된** 행만 센다 —
         * 창 계산은 실 DB 가 하므로 여기서는 시각 비교만 흉내 낸다.
         */
        override fun countPushed(accountId: UUID, hourFrom: Instant, dayFrom: Instant): PushedCounts {
            val mine = appended.filter { it.accountId == accountId && it.pushSentAt != null }
            return PushedCounts(
                inHour = mine.count { it.pushSentAt!! >= hourFrom }.toLong(),
                inDay = mine.count { it.pushSentAt!! >= dayFrom }.toLong(),
            )
        }

        /** 관측 전용(OBS-U6-04) — 이 테스트는 값을 보지 않는다. */
        override fun countUnread(): Long = appended.count { it.readAt == null }.toLong()
        val pushResults = mutableListOf<Triple<UUID, Instant?, String?>>()
        override fun appendIfAbsent(notification: Notification) = true.also { appended += notification }
        override fun findByAccount(accountId: UUID, unreadOnly: Boolean, limit: Int) = appended.toList()
        override fun markRead(accountId: UUID, notificationId: UUID, at: Instant) = true

        /** 이 스펙은 '모두 읽음'을 쓰지 않는다 — 계약을 만족시키기만 한다. */
        override fun markAllRead(accountId: UUID, at: Instant): Int = 0
        override fun exists(accountId: UUID, notificationId: UUID) = true
        override fun lockPushGroup(accountId: UUID, dedupPrefix: String) = Unit // 대역은 단일 스레드
        override fun markPushResult(notificationId: UUID, sentAt: Instant?, failedReason: String?) {
            pushResults += Triple(notificationId, sentAt, failedReason)
        }
    }

    class Toggles(private val push: Boolean) : NotificationToggleRepository {
        override fun findByAccount(accountId: UUID) = NotificationToggle.TOGGLEABLE.map {
            NotificationToggle(accountId, it, pushEnabled = push, inAppEnabled = true, updatedAt = Instant.EPOCH)
        }
        override fun upsert(toggle: NotificationToggle) = toggle
    }

    /**
     * 토큰마다 결과를 정해 주는 발송기. 호출된 토큰 목록을 남겨 "전부에 보냈나"를 볼 수 있게 한다.
     * 사유는 **실 Expo 어댑터가 남기는 표기**를 쓴다(ExpoPushReceiptTest 가 고정) — 대역이 자기 어휘를 쓰면
     * 지표가 실제 사유를 `OTHER` 로 접어도 여기서는 초록이다(TRIP-1534 검수에서 그렇게 가려졌다).
     */
    class Sender(private val outcome: (String) -> PushStatus = { PushStatus.SENT }) : PushPort {
        override val deliversExternally = true

        val calls = mutableListOf<List<String>>()

        /** 나간 메시지 자체를 붙든다 — 긴급도가 실제로 실렸는지는 본문을 봐야 안다. */
        val messages = mutableListOf<PushMessage>()

        override fun send(tokens: List<String>, message: PushMessage): List<PushReceipt> {
            calls += tokens
            messages += message
            return tokens.map { PushReceipt(it, outcome(it), expoReason(outcome(it))) }
        }
    }

    fun token(deliverable: Boolean, invalidated: Boolean = false) = PushToken(
        pushTokenId = UUID.randomUUID(), accountId = acc, token = "ExponentPushToken[${UUID.randomUUID()}]",
        deviceId = null, platform = DevicePlatform.IOS,
        osPermission = if (deliverable) OsPermission.GRANTED else OsPermission.DENIED,
        lastSeenAt = Instant.EPOCH, invalidatedAt = if (invalidated) Instant.EPOCH else null,
    )

    fun notification(kind: NotificationKind = NotificationKind.TRIP_DAY) =
        Notification.raise(acc, kind, "제목", "본문", clock.instant())


    fun serviceOf(tokens: Tokens, sender: PushPort, notifications: Notifications, pushOn: Boolean = true, tickets: FakeTickets = FakeTickets()) =
        PushDispatchService(tokens, notifications, NotificationToggleService(Toggles(pushOn), clock), sender, testMetrics(notifications), PushRateLimits(), clock, tickets, NoDeletionPending)

    /**
     * **"보냈다"와 "보낸 척했다"를 지표가 가른다**(TRIP-834).
     *
     * 기본 발송기는 아무 데도 안 보내면서 성공을 보고한다 — 그 판단 자체는 옳다(실패로 보고하면
     * 진짜 실패가 묻힌다). 문제는 그 상태에서 발송 지표가 **"성공률 100%"** 를 그린다는 것이고,
     * 운영에서 그 그래프를 보면 푸시가 잘 나가고 있다고 읽는다. 태그가 그 오독을 막는다.
     */
    "미발송 모드의 성공은 delivery=none 으로 갈린다" {
        val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
        val notifications = Notifications()
        val notSending = object : PushPort {
            override val deliversExternally = false
            override fun send(tokens: List<String>, message: PushMessage) =
                tokens.map { PushReceipt(it, PushStatus.SENT) }
        }
        val svc = PushDispatchService(
            Tokens(listOf(token(deliverable = true))), notifications,
            NotificationToggleService(Toggles(true), clock), notSending,
            NotificationMetrics(registry, notifications), PushRateLimits(), clock, FakeTickets(), NoDeletionPending,
        )

        svc.dispatch(notification()) shouldBe PushOutcome.SENT

        registry.counter(
            NotificationMetrics.PUSH_DISPATCH,
            "outcome", "SENT", "reason", "none", "delivery", NotificationMetrics.DELIVERY_NONE,
        ).count() shouldBe 1.0
        // 실발송 태그로는 세지 않는다 — 두 값이 섞이면 가르는 의미가 없다.
        registry.counter(
            NotificationMetrics.PUSH_DISPATCH,
            "outcome", "SENT", "reason", "none", "delivery", NotificationMetrics.DELIVERY_REAL,
        ).count() shouldBe 0.0
    }

    /**
     * **발송량 소프트 상한**(COST-U6-01). 막지 못하면 버그 하나로 한 계정이 폭주하고, Expo 무료
     * 티어는 레이트리밋이 **계정 단위**라 그 계정 전체 발송이 죽는다.
     */
    "시간 상한을 넘기면 푸시를 생략한다 — 발송 시도 자체를 하지 않는다" {
        val notifications = Notifications()
        // 이미 10건이 나간 상태를 만든다(기본 상한 = 시간 10건).
        repeat(10) { notifications.appended += notification().copy(pushSentAt = clock.instant()) }
        val sender = Sender()
        val svc = serviceOf(Tokens(listOf(token(deliverable = true))), sender, notifications)

        val outcome = svc.dispatch(notification())

        outcome shouldBe PushOutcome.RATE_LIMITED
        // 레이트리밋을 아끼는 것이 목적이므로 **부르지 않는 것**까지가 요구다.
        sender.calls.shouldBeEmpty()
    }

    /** 일 상한은 시간 창과 따로 문다 — 한 시간에 몇 건씩 하루 종일 나가면 시간 상한만으로는 안 막힌다. */
    "일 상한을 넘기면 지난 한 시간이 비어 있어도 푸시를 생략한다" {
        val notifications = Notifications()
        // 두 시간 전에 하루 상한(기본 50건)만큼 나갔다 — 시간 창에는 0건이다.
        repeat(PushRateLimits().daily.toInt()) {
            notifications.appended += notification().copy(pushSentAt = clock.instant().minusSeconds(2 * 3600))
        }
        val sender = Sender()

        serviceOf(Tokens(listOf(token(deliverable = true))), sender, notifications).dispatch(notification()) shouldBe
            PushOutcome.RATE_LIMITED
        sender.calls.shouldBeEmpty()
    }

    "상한 아래면 평소대로 나간다 — 상한이 늘 물려 있으면 기능이 죽은 것과 같다" {
        val notifications = Notifications()
        repeat(9) { notifications.appended += notification().copy(pushSentAt = clock.instant()) }
        val sender = Sender()
        val svc = serviceOf(Tokens(listOf(token(deliverable = true))), sender, notifications)

        svc.dispatch(notification()) shouldBe PushOutcome.SENT
    }

    /**
     * **불변식**: 상한에 걸린 건은 **발송 결과를 남기지 않는다**(COST-U6-02 · INV-U6-02).
     *
     * 상한은 "버리는 것"이 아니라 "이번에 안 보내는 것"이다. 실패로 기록해 버리면 그 행은
     * **시도했다가 못 갔다**로 남아, catch-up 이 다시 집어야 할 대상인지가 흐려진다. 그래서
     * `push_sent_at`·`push_error` 가 **둘 다 null** 인 상태 — 즉 "아직 시도한 적 없음" — 로 남아야 한다.
     *
     * 앞선 판은 `appended.size` 가 안 변하는지를 봤는데 **공허했다**: `dispatch` 는 애초에 알림함에
     * 쓰지 않아(적재는 `raise` 의 몫) 상한 코드를 통째로 지워도 통과한다. 지금은 발송 결과 쪽을 본다.
     */
    "상한에 걸리면 발송 결과를 기록하지 않는다 — 시도한 적 없는 상태로 남는다" {
        checkAll(Arb.int(10..60)) { already ->
            val notifications = Notifications()
            repeat(already) { notifications.appended += notification().copy(pushSentAt = clock.instant()) }
            val svc = serviceOf(Tokens(listOf(token(deliverable = true))), Sender(), notifications)

            svc.dispatch(notification()) shouldBe PushOutcome.RATE_LIMITED

            notifications.pushResults.shouldBeEmpty()
        }
    }

    /**
     * **계측이 실제로 배선돼 있는가**(OBS-U6-02). 지표 클래스만 테스트하면 호출을 통째로 지워도
     * 아무것도 안 깨진다 — 그러면 지표는 영원히 0 이고 아무도 모른다.
     */
    "발송 결과가 지표로 흘러간다 — 계측이 호출 경로에 실제로 걸려 있다" {
        val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
        val notifications = Notifications()
        val svc = PushDispatchService(
            Tokens(), notifications, NotificationToggleService(Toggles(true), clock),
            object : PushPort {
                override val deliversExternally = true
                override fun send(tokens: List<String>, message: com.trippilot.notification.domain.PushMessage) =
                    emptyList<com.trippilot.notification.domain.PushReceipt>()
            },
            NotificationMetrics(registry, notifications), PushRateLimits(), clock, FakeTickets(), NoDeletionPending,
        )

        svc.dispatch(notification())

        // 쏠 기기가 없는 경로(NO_DEVICE)도 세어야 한다 — "안 갔다"의 사유가 지표에서 갈려야 한다.
        registry.find(NotificationMetrics.PUSH_DISPATCH).counters().sumOf { it.count() } shouldBe 1.0
    }

    /**
     * **결말이 로그에도 남는가.** 지표(OTLP)가 닿지 않는 곳에서는 `NO_DEVICE` 가 어디에도 흔적이 없어,
     * 푸시가 아무에게도 안 가도(10-30 운영: 계정 120 중 기기 2) 밖에서는 보이지 않았다. 계정은 싣지 않는다 —
     * 건수를 세려는 줄이다. 한 사람을 따라가는 건 알림함 행(`push_sent_at`·`push_failed_reason`)의 몫이다.
     */
    "발송 결말이 한 줄 로그로 남는다 — 기기가 없으면 NO_DEVICE, 나가면 SENT" {
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val logger = LoggerFactory.getLogger(PushDispatchService::class.java) as Logger
        logger.addAppender(appender)
        try {
            serviceOf(Tokens(), Sender(), Notifications()).dispatch(notification())
            serviceOf(Tokens(listOf(token(deliverable = false))), Sender(), Notifications()).dispatch(notification())
            serviceOf(Tokens(listOf(token(deliverable = true))), Sender(), Notifications()).dispatch(notification())
        } finally {
            logger.detachAppender(appender)
        }

        // "기기 없음"은 원인이 갈려 찍힌다 — 토큰 자체가 없다(NO_TOKEN) / 토큰은 있는데 OS 권한이 허용이 아니다(NOT_GRANTED).
        appender.list.map { it.formattedMessage }.filter { it.startsWith("push.dispatch ") } shouldContainExactly listOf(
            "push.dispatch outcome=NO_DEVICE kind=TRIP_DAY reason=NO_TOKEN real=true",
            "push.dispatch outcome=NO_DEVICE kind=TRIP_DAY reason=NOT_GRANTED real=true",
            "push.dispatch outcome=SENT kind=TRIP_DAY reason=- real=true",
        )
    }

    /**
     * **일부러 안 보낸 것도 이유가 갈려 찍힌다.** 푸시 설정이 꺼져 있는가(`PUSH_OFF`), 삭제 유예 중인 계정인가(`DELETION_PENDING`) —
     * 둘 다 `MUTED` 라 종전 로그(`reason=-`)로는 "푸시가 안 와요"의 원인을 못 갈랐다(11-04 08:00 운영: 21건 중 1건이 MUTED, 어느 쪽인지 모름).
     */
    "일부러 안 보낸 이유가 로그에 남는다 — 설정 끔은 PUSH_OFF, 삭제 유예는 DELETION_PENDING, 전면 정지는 SUSPENDED" {
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val logger = LoggerFactory.getLogger(PushDispatchService::class.java) as Logger
        logger.addAppender(appender)
        val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
        try {
            serviceOf(Tokens(listOf(token(deliverable = true))), Sender(), Notifications(), pushOn = false).dispatch(notification())
            val notifications = Notifications()
            PushDispatchService(
                Tokens(listOf(token(deliverable = true))), notifications, NotificationToggleService(Toggles(true), clock), Sender(),
                NotificationMetrics(registry, notifications), PushRateLimits(), clock, FakeTickets(), PendingDeletion(acc),
            ).dispatch(notification())
            PushDispatchService(
                Tokens(listOf(token(deliverable = true))), notifications, NotificationToggleService(Toggles(true), clock), Sender(),
                NotificationMetrics(registry, notifications), PushRateLimits(), clock, FakeTickets(), PendingDeletion().apply { suspended += acc },
            ).dispatch(notification())
        } finally {
            logger.detachAppender(appender)
        }

        appender.list.map { it.formattedMessage }.filter { it.startsWith("push.dispatch ") } shouldContainExactly listOf(
            "push.dispatch outcome=MUTED kind=TRIP_DAY reason=PUSH_OFF real=true",
            "push.dispatch outcome=MUTED kind=TRIP_DAY reason=DELETION_PENDING real=true",
            "push.dispatch outcome=MUTED kind=TRIP_DAY reason=SUSPENDED real=true",
        )
        // 지표 태그도 같은 이유를 싣는다 — OTHER 로 접히지 않는다.
        registry.find(NotificationMetrics.PUSH_DISPATCH).tag("outcome", "MUTED").tag("reason", "DELETION_PENDING").counter()!!.count() shouldBe 1.0
        registry.find(NotificationMetrics.PUSH_DISPATCH).tag("outcome", "MUTED").tag("reason", "SUSPENDED").counter()!!.count() shouldBe 1.0
    }

    /** **죽은 토큰만 있는 계정도 `NO_TOKEN`** — 활성 토큰이 없다는 뜻이다(무효화는 `findActive` 가 이미 뺀다). */
    "활성 토큰이 하나도 없으면(무효화된 것만 있어도) NO_TOKEN 이다" {
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val logger = LoggerFactory.getLogger(PushDispatchService::class.java) as Logger
        logger.addAppender(appender)
        try {
            serviceOf(Tokens(listOf(token(deliverable = true, invalidated = true))), Sender(), Notifications())
                .dispatch(notification())
        } finally {
            logger.detachAppender(appender)
        }

        appender.list.map { it.formattedMessage }.single { it.startsWith("push.dispatch ") } shouldBe
            "push.dispatch outcome=NO_DEVICE kind=TRIP_DAY reason=NO_TOKEN real=true"
    }

    /**
     * 발송 지점이 **종류의 긴급도를 그대로 싣는가**.
     *
     * 타입만으로는 부족하다 — 아무 값이나 넣어도 컴파일된다. 역검증에서 이 배선을 지웠을 때
     * 처음엔 아무 테스트도 안 깨졌다(당시 기본값이 있었다). 기본값을 없애 컴파일로 막았고,
     * **어느 값을 싣는지**는 이 단정이 지킨다.
     */
    "발송 본문의 긴급도는 알림 종류가 정한다" {
        NotificationKind.entries.forEach { kind ->
            val sender = Sender()
            val tokens = Tokens(listOf(token(deliverable = true)))
            serviceOf(tokens, sender, Notifications()).dispatch(notification(kind))

            sender.messages.single().urgency shouldBe kind.urgency
        }
    }

    "INV-U6-06 쏠 수 있는 기기 전부에 보낸다 — 하나만 울리면 다른 기기를 보던 사용자가 놓친다" {
        checkAll(PropTestConfig(iterations = 40), Arb.list(Arb.boolean(), 0..5), Arb.list(Arb.boolean(), 0..3)) { live, dead ->
            val rows = live.map { token(deliverable = it) } + dead.map { token(deliverable = true, invalidated = true) }
            val tokens = Tokens(rows)
            val sender = Sender()
            val expected = rows.filter { it.deliverable }.map { it.token }

            val outcome = serviceOf(tokens, sender, Notifications()).dispatch(notification())

            if (expected.isEmpty()) {
                outcome shouldBe PushOutcome.NO_DEVICE
                // 후보가 없으면 **호출 자체를 하지 않는다** — 레이트리밋을 아낀다.
                sender.calls.shouldBeEmpty()
            } else {
                outcome shouldBe PushOutcome.SENT
                sender.calls.single() shouldContainExactlyInAnyOrder expected
            }
        }
    }

    "INV-U6-07 DeviceNotRegistered 는 즉시 무효화된다 — 그 토큰만" {
        val doomed = token(deliverable = true)
        val fine = token(deliverable = true)
        val tokens = Tokens(listOf(doomed, fine))
        val sender = Sender { if (it == doomed.token) PushStatus.DEVICE_NOT_REGISTERED else PushStatus.SENT }

        val outcome = serviceOf(tokens, sender, Notifications()).dispatch(notification())

        tokens.invalidated shouldContainExactlyInAnyOrder listOf(doomed.token)
        // 하나가 죽었어도 나머지에는 갔다 — 한 기기의 실패가 다른 기기를 취소하지 않는다.
        outcome shouldBe PushOutcome.SENT
        tokens.findActive(acc).map { it.token } shouldContainExactlyInAnyOrder listOf(fine.token)
    }

    "죽은 토큰만 있으면 실패로 남기되 알림은 그대로다(BR-U6-38 · INV-U6-02)" {
        val tokens = Tokens(listOf(token(deliverable = true)))
        val notifications = Notifications()

        val n = notification()
        val outcome = serviceOf(tokens, Sender { PushStatus.DEVICE_NOT_REGISTERED }, notifications).dispatch(n)

        outcome shouldBe PushOutcome.FAILED
        // 사유를 남긴다 — 조용히 지나가면 "왜 푸시가 안 왔나"에 답할 근거가 없다.
        val (id, sentAt, reason) = notifications.pushResults.single()
        id shouldBe n.notificationId
        sentAt shouldBe null
        reason shouldBe "DeviceNotRegistered"
    }

    /**
     * **대표 사유는 가장 흔한 것이다**(컬럼 하나에 기기 여럿의 사유를 다 담으면 넘친다). 벤더 사유가 없는
     * 영수증은 상태로 센다 — 그래야 "사유 없는 실패 둘 vs 사유 있는 실패 하나"에서 다수가 남는다. 죽은 토큰은
     * 사유가 없어도 Expo 표기 `DeviceNotRegistered` 하나로 센다(원인 하나에 표기 하나).
     * 빈 문자열이나 소수 쪽이 남으면 "왜 푸시가 안 왔나"에 엉뚱한 답을 한다.
     */
    "전 기기 실패면 가장 흔한 사유를 남긴다 — 벤더 사유가 없으면 상태로, 죽은 토큰은 한 표기로 센다" {
        fun reasonFor(vararg receipts: Pair<PushStatus, String?>): String? {
            val tokens = Tokens(receipts.map { token(deliverable = true) })
            val notifications = Notifications()
            val sender = object : PushPort {
                override val deliversExternally = true
                override fun send(tokens: List<String>, message: PushMessage) =
                    tokens.zip(receipts) { t, (status, reason) -> PushReceipt(t, status, reason) }
            }
            serviceOf(tokens, sender, notifications).dispatch(notification()) shouldBe PushOutcome.FAILED
            return notifications.pushResults.single().third
        }

        reasonFor(PushStatus.FAILED to "MessageTooBig", PushStatus.FAILED to "MessageTooBig", PushStatus.FAILED to null) shouldBe "MessageTooBig"
        reasonFor(PushStatus.FAILED to null, PushStatus.FAILED to null, PushStatus.FAILED to "MessageTooBig") shouldBe "FAILED"
        // 죽은 토큰은 사유가 있든 없든 한 표기로 센다 — 두 표기로 갈리면 1:1:1 동률이 돼 맨 앞의 소수가 남는다.
        reasonFor(
            PushStatus.FAILED to "MessageTooBig",
            PushStatus.DEVICE_NOT_REGISTERED to "DeviceNotRegistered", PushStatus.DEVICE_NOT_REGISTERED to null,
        ) shouldBe "DeviceNotRegistered"
        // 소수가 맨 앞이어도 다수가 남는다 — "첫 영수증의 사유"와 구별되는 예시다.
        reasonFor(PushStatus.FAILED to "MessageTooBig", PushStatus.DEVICE_NOT_REGISTERED to "DeviceNotRegistered", PushStatus.DEVICE_NOT_REGISTERED to "DeviceNotRegistered") shouldBe
            "DeviceNotRegistered"
    }

    /** 계약(입력과 같은 수의 영수증)을 어긴 발송기라도 사유는 비지 않는다 — 고를 다수가 없으면 UNKNOWN 이다. */
    "발송기가 영수증을 하나도 안 주면 사유는 UNKNOWN 이다" {
        val notifications = Notifications()
        val silent = object : PushPort {
            override val deliversExternally = true
            override fun send(tokens: List<String>, message: PushMessage) = emptyList<PushReceipt>()
        }

        serviceOf(Tokens(listOf(token(deliverable = true))), silent, notifications).dispatch(notification()) shouldBe PushOutcome.FAILED

        notifications.pushResults.single().third shouldBe "UNKNOWN"
    }

    /**
     * 푸시는 알림함 행을 **그대로** 나른다(BR-U6-12) — 본문이 비거나 탭 목적지가 빠지면, 사용자는 빈 알림을
     * 보거나 눌러도 갈 곳이 없다. 서버 기록은 `SENT` 라 어디에도 안 드러난다.
     */
    "나가는 메시지는 알림의 제목·본문·탭 목적지를 그대로 싣는다" {
        val sender = Sender()
        val n = Notification.raise(
            acc, NotificationKind.TRIP_DAY, "오늘의 일정", "성산일출봉부터 시작해요", clock.instant(),
            actionType = "TRIP_ITINERARY", actionPayload = mapOf("tripId" to "t-1"),
        )

        serviceOf(Tokens(listOf(token(deliverable = true))), sender, Notifications()).dispatch(n) shouldBe PushOutcome.SENT

        val message = sender.messages.single()
        message.title shouldBe "오늘의 일정"
        message.body shouldBe "성산일출봉부터 시작해요"
        message.data shouldBe mapOf("actionType" to "TRIP_ITINERARY", "tripId" to "t-1")
    }

    "발송기가 통째로 터져도 예외를 올리지 않는다 — 알림함에는 이미 있다" {
        val tokens = Tokens(listOf(token(deliverable = true)))
        val notifications = Notifications()
        val broken = object : PushPort {
            override val deliversExternally = true
            override fun send(tokens: List<String>, message: PushMessage): List<PushReceipt> = error("네트워크 없음")
        }

        val outcome = serviceOf(tokens, broken, notifications).dispatch(notification())

        outcome shouldBe PushOutcome.FAILED
        // 발송기 예외는 예외 종류까지 남긴다 — 벤더 사유가 없는 자리라 이것이 유일한 단서다.
        notifications.pushResults.single().third shouldBe "PUSH_ERROR: IllegalStateException"
    }

    /**
     * **발송량 한도(429)도 같은 실패 경로다** — 예외를 올리지 않고 FAILED 로 끝나며 컬럼 기록 형식도 같다
     * (알림은 이미 알림함에 있다). 다른 것은 **지표 칸**뿐이다: 정본 OBS-U6-02 의 레이트리밋 칸으로 센다 —
     * 네트워크·5xx 와 섞이면 COST-U6-04 재평가 트리거가 가리키는 한도 도달을 지표에서 못 본다.
     */
    "발송량 한도에 걸리면 실패로 끝나고 지표는 레이트리밋 칸으로 센다 — 다른 발송기 예외는 PUSH_ERROR" {
        fun dispatchWith(failure: Throwable): Triple<PushOutcome, String?, String?> {
            val registry = io.micrometer.core.instrument.simple.SimpleMeterRegistry()
            val notifications = Notifications()
            val broken = object : PushPort {
                override val deliversExternally = true
                override fun send(tokens: List<String>, message: PushMessage): List<PushReceipt> = throw failure
            }
            val outcome = PushDispatchService(
                Tokens(listOf(token(deliverable = true))), notifications, NotificationToggleService(Toggles(true), clock), broken,
                NotificationMetrics(registry, notifications), PushRateLimits(), clock, FakeTickets(), NoDeletionPending,
            ).dispatch(notification())
            val tag = registry.find(NotificationMetrics.PUSH_DISPATCH).counters().single().id.getTag("reason")
            return Triple(outcome, notifications.pushResults.single().third, tag)
        }

        dispatchWith(PushRateLimited()) shouldBe Triple(PushOutcome.FAILED, "PUSH_ERROR: PushRateLimited", "MessageRateExceeded")
        dispatchWith(IllegalStateException("네트워크 없음")) shouldBe
            Triple(PushOutcome.FAILED, "PUSH_ERROR: IllegalStateException", "PUSH_ERROR")
    }

    "푸시를 끈 종류는 시도조차 하지 않는다 — 인앱함에는 남는다(BR-U6-36)" {
        val tokens = Tokens(listOf(token(deliverable = true)))
        val sender = Sender()

        val outcome = serviceOf(tokens, sender, Notifications(), pushOn = false).dispatch(notification())

        outcome shouldBe PushOutcome.MUTED
        sender.calls.shouldBeEmpty()
    }

    "SYSTEM 은 토글과 무관하게 나간다(INV-U6-03)" {
        val tokens = Tokens(listOf(token(deliverable = true)))
        val sender = Sender()

        val outcome = serviceOf(tokens, sender, Notifications(), pushOn = false)
            .dispatch(notification(NotificationKind.SYSTEM))

        outcome shouldBe PushOutcome.SENT
        sender.calls.single().size shouldBe 1
    }

    "OS 권한이 없으면 그 기기에는 쏘지 않는다 — 쏴도 닿지 않는다" {
        checkAll(PropTestConfig(iterations = 20), Arb.enum<OsPermission>()) { permission ->
            val row = token(deliverable = true).copy(osPermission = permission)
            val sender = Sender()

            val outcome = serviceOf(Tokens(listOf(row)), sender, Notifications()).dispatch(notification())

            if (permission == OsPermission.GRANTED) outcome shouldBe PushOutcome.SENT
            else {
                outcome shouldBe PushOutcome.NO_DEVICE
                sender.calls.shouldBeEmpty()
            }
        }
    }

    /** 시간 상한이 일 상한보다 크면 시간 창이 영원히 안 물린다 — 기동 때 거부한다. 같은 값과 1 은 허용 경계다. */
    "발송량 상한 설정은 1 ≤ 시간 ≤ 일 만 받는다" {
        PushRateLimits(hourly = 1, daily = 1).hourly shouldBe 1
        PushRateLimits(hourly = 50, daily = 50).hourly shouldBe 50
        shouldThrow<IllegalArgumentException> { PushRateLimits(hourly = 0, daily = 50) }
        shouldThrow<IllegalArgumentException> { PushRateLimits(hourly = 51, daily = 50) }
    }
})

/** `ExpoPushAdapter.toReceipt` 의 사유 — 성공은 사유가 없고, 죽은 토큰은 Expo 오류 코드 그대로다. */
private fun expoReason(status: PushStatus): String? = when (status) {
    PushStatus.SENT -> null
    PushStatus.DEVICE_NOT_REGISTERED -> "DeviceNotRegistered"
    PushStatus.FAILED -> "MessageRateExceeded"
}
