package com.trippilot.notification.application

import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe
import io.kotest.property.Arb
import io.kotest.property.arbitrary.string
import io.kotest.property.checkAll
import io.micrometer.core.instrument.simple.SimpleMeterRegistry

/**
 * U6 관측 지표(OBS-U6-02·03·04).
 *
 * 여기서만 드러나는 것 — **지표는 틀려도 아무것도 빨개지지 않는다.** 태그가 폭발하거나 값이 안 올라가도
 * 기능은 멀쩡히 돌고, 정작 필요할 때(장애·정책 조정) 근거가 없다는 사실만 뒤늦게 드러난다.
 */
class NotificationMetricsTest : StringSpec({

    fun fixture(): Pair<NotificationMetrics, SimpleMeterRegistry> {
        val registry = SimpleMeterRegistry()
        return NotificationMetrics(registry, FakeNotifications()) to registry
    }

    "발송 결과가 outcome 별로 쌓인다" {
        val (metrics, registry) = fixture()

        metrics.pushDispatched(PushOutcome.SENT, reason = null, deliversExternally = true)
        metrics.pushDispatched(PushOutcome.SENT, reason = null, deliversExternally = true)
        metrics.pushDispatched(PushOutcome.MUTED, reason = null, deliversExternally = true)

        // delivery 태그가 붙는다(TRIP-834). **인자를 이름으로 명시한다** — 기본값이 없는 것이
        // 의도이고(빠뜨리면 실발송으로 둔갑한다), 테스트가 그 의도를 흐리지 않아야 한다.
        val real = NotificationMetrics.DELIVERY_REAL
        registry.counter(NotificationMetrics.PUSH_DISPATCH, "outcome", "SENT", "reason", "none", "delivery", real)
            .count() shouldBe 2.0
        registry.counter(NotificationMetrics.PUSH_DISPATCH, "outcome", "MUTED", "reason", "none", "delivery", real)
            .count() shouldBe 1.0
    }

    "억제는 발송 실패와 다른 지표로 쌓인다 — 일부러 안 보낸 것이라 정책 조정의 근거다" {
        val (metrics, registry) = fixture()

        metrics.suppressed(SuppressReason.DUPLICATE)
        metrics.suppressed(SuppressReason.IN_APP_OFF)
        metrics.suppressed(SuppressReason.DUPLICATE)

        registry.counter(NotificationMetrics.SUPPRESSED, "reason", "DUPLICATE").count() shouldBe 2.0
        registry.counter(NotificationMetrics.SUPPRESSED, "reason", "IN_APP_OFF").count() shouldBe 1.0
    }

    "미읽음 게이지는 갱신 전 0, 갱신 후 실제 건수다" {
        val repo = FakeNotifications()
        val registry = SimpleMeterRegistry()
        val metrics = NotificationMetrics(registry, repo)
        repeat(3) {
            repo.stored += com.trippilot.notification.domain.Notification.raise(
                accountId = java.util.UUID.randomUUID(),
                kind = com.trippilot.notification.domain.NotificationKind.SYSTEM,
                title = "제목", body = "본문",
                occurredAt = java.time.Instant.parse("2026-09-14T00:00:00Z"),
            )
        }

        val before = registry.find(NotificationMetrics.UNREAD_BACKLOG).gauge()!!.value()
        metrics.refreshUnread()
        val after = registry.find(NotificationMetrics.UNREAD_BACKLOG).gauge()!!.value()

        before shouldBe 0.0
        after shouldBe 3.0
    }

    /**
     * **불변식**: 실패 사유는 벤더 응답에서 오는 자유 문자열이다. 그대로 태그가 되면 시계열이 무한히
     * 갈라져 수집기를 망가뜨린다 — 어떤 문자열이 와도 태그 값은 닫힌 집합 안이어야 한다.
     */
    "어떤 실패 사유 문자열이 와도 태그는 닫힌 집합 안이다" {
        val allowed = setOf(
            "none", "OTHER", "PUSH_ERROR", "DeviceNotRegistered", "MessageRateExceeded", "FAILED", "UNKNOWN",
            "NO_TOKEN", "NOT_GRANTED", "DELETION_PENDING", "SUSPENDED", "PUSH_OFF", "InvalidCredentials", "MismatchSenderId", "MessageTooBig",
        )

        checkAll(Arb.string()) { raw ->
            val (metrics, registry) = fixture()
            metrics.pushDispatched(PushOutcome.FAILED, reason = raw, deliversExternally = true)

            val tags = registry.find(NotificationMetrics.PUSH_DISPATCH).counters()
                .flatMap { it.id.tags }
                .filter { it.key == "reason" }
                .map { it.value }
            tags.forEach { allowed.contains(it) shouldBe true }
        }
    }

    /** 영수증 지표도 같은 닫힌 집합이다 — 벤더 자유 문자열이 태그가 되면 시계열이 무한히 갈라진다. 자격 오류는 OTHER 로 접히지 않는다. */
    "영수증 지표의 사유도 닫힌 집합이다 — 자격 오류는 그대로, 모르는 값은 OTHER" {
        val (metrics, registry) = fixture()
        metrics.pushReceipt("ERROR", "InvalidCredentials", "IOS")
        metrics.pushReceipt("ERROR", "SomethingNew", "ANDROID")
        metrics.pushReceipt("OK", null, "IOS")

        fun count(outcome: String, reason: String, platform: String) =
            registry.find(NotificationMetrics.PUSH_RECEIPT).tag("outcome", outcome).tag("reason", reason).tag("platform", platform).counter()!!.count()

        count("ERROR", "InvalidCredentials", "IOS") shouldBe 1.0
        count("ERROR", "OTHER", "ANDROID") shouldBe 1.0
        count("OK", "none", "IOS") shouldBe 1.0
    }

    /**
     * 닫힌 집합 안에 있는 것만으로는 부족하다 — **어느 칸으로 접히는지**가 맞아야 한다. 발송기 예외가
     * `OTHER` 로 접히거나 아는 사유가 `PUSH_ERROR` 로 읽히면 대시보드가 원인을 거꾸로 가리킨다.
     */
    "실패 사유는 정해진 칸으로 접힌다 — 발송기 예외는 PUSH_ERROR, 아는 사유는 그대로, 나머지는 OTHER" {
        val expected = mapOf(
            null to "none",
            "PUSH_ERROR: IllegalStateException" to "PUSH_ERROR",
            // 실 Expo 어댑터가 남기는 표기(`ExpoPushAdapter` · ExpoPushReceiptTest 가 고정) — 정본 OBS-U6-02 의 사유 이름이다.
            "DeviceNotRegistered" to "DeviceNotRegistered",
            // 정본의 '레이트리밋' 칸 — Expo 티켓의 기기별 발송 속도 초과 오류 코드다.
            "MessageRateExceeded" to "MessageRateExceeded",
            // 죽은 토큰은 표기 하나다 — 상태 이름은 reasonOf 가 Expo 표기로 접어 여기까지 오지 않는다.
            "DEVICE_NOT_REGISTERED" to "OTHER",
            "UNKNOWN" to "UNKNOWN",
            // 기기 없음의 두 원인 · 프로젝트 자격/발신자/크기 오류는 OTHER 로 접히지 않는다 — 가장 가능성 높은 원인(자격 누락)이
            // 가장 안 보이는 칸이 되면 안 된다.
            "NO_TOKEN" to "NO_TOKEN",
            "NOT_GRANTED" to "NOT_GRANTED",
            // 일부러 보내지 않음(MUTED)의 원인 — OTHER 로 접히면 "푸시가 안 와요"의 원인이 지표에서 사라진다.
            "DELETION_PENDING" to "DELETION_PENDING",
            "SUSPENDED" to "SUSPENDED",
            "PUSH_OFF" to "PUSH_OFF",
            "InvalidCredentials" to "InvalidCredentials",
            "MismatchSenderId" to "MismatchSenderId",
            "MessageTooBig" to "MessageTooBig",
            // 모르는 사유는 여전히 OTHER 다.
            "SomethingNew" to "OTHER",
        )
        expected.forEach { (raw, tag) ->
            val (metrics, registry) = fixture()
            metrics.pushDispatched(PushOutcome.FAILED, reason = raw, deliversExternally = true)

            registry.find(NotificationMetrics.PUSH_DISPATCH).counters().single().id.getTag("reason") shouldBe tag
        }
    }
})
