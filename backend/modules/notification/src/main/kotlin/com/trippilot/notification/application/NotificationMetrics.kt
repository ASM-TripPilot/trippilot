package com.trippilot.notification.application

import com.trippilot.notification.domain.NotificationRepository
import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component
import java.util.concurrent.atomic.AtomicLong

/**
 * U6 관측 지표(OBS-U6-02·03·04) — **계측만** 얹는다. 수집 파이프라인은 이미 있다(Micrometer OTLP push).
 *
 * ## 왜 필요한가
 *
 * 정본이 "침묵 실패 금지(INV-4)는 **관측으로 만족**한다"고 적어 두고(REL-U6-03) 사용자에게 전달 실패를
 * 보여주지 않기로 했는데, **그 관측이 0건이었다**(2026-09-12 실측). 지금은 푸시가 안 가도 아무 데서도
 * 드러나지 않는다. 야간 조용시간·발송량 상한 조정도 "관측 후 결정"으로 미뤄져 있어, 잴 도구가 없으면
 * 그 결정을 영영 못 한다.
 *
 * ## 태그는 닫힌 집합만
 *
 * 실패 사유는 벤더 응답에서 오는 **자유 문자열**이다. 그대로 태그로 쓰면 시계열이 무한히 갈라져
 * 수집기를 망가뜨린다 — 아는 값만 남기고 나머지는 [OTHER] 로 접는다.
 */
@Component
class NotificationMetrics(
    private val registry: MeterRegistry,
    private val notifications: NotificationRepository,
) {
    /**
     * 미읽음 누적(OBS-U6-04) — catch-up 건강도다. 계속 쌓이면 **전달이 아니라 소비가 깨진 것**이다.
     *
     * 게이지가 직접 DB 를 세지 않고 [AtomicLong] 을 읽는 이유: 수집 주기(15초)마다 전체 COUNT 가
     * 돌면 표가 커질수록 비싸진다. 아래 [refreshUnread] 가 1분마다 한 번만 재고, 게이지는 그 값을 본다.
     */
    private val unread = AtomicLong(0)

    init {
        Gauge.builder(UNREAD_BACKLOG) { unread.get().toDouble() }
            .description("읽지 않은 알림 누적 건수(OBS-U6-04)")
            .register(registry)
    }

    /**
     * 푸시 발송 결과(OBS-U6-02). [reason] 은 실패일 때만 의미가 있고, 닫힌 집합으로 접혀서 온다.
     *
     * [deliversExternally] 에 **기본값을 두지 않는다.** 이유는
     * [com.trippilot.notification.domain.PushPort.deliversExternally] 가 기본값을 안 둔 것과 같다 —
     * 빠뜨렸을 때 "실발송"으로 기록되는 쪽이 반대보다 위험하다. 기본값이 있으면 그 한 층 위에서
     * 같은 함정이 되살아난다(호출자가 인자를 잊어도 조용히 `delivery=real` 이 된다).
     */
    fun pushDispatched(outcome: PushOutcome, reason: String?, deliversExternally: Boolean) {
        registry.counter(
            PUSH_DISPATCH,
            "outcome", outcome.name,
            "reason", normalizeReason(reason),
            // **"보냈다"와 "보낸 척했다"를 가른다.** 기본 발송기는 아무 데도 안 보내면서 성공을
            // 보고하므로(그 판단은 옳다 — 실패로 보고하면 진짜 실패가 묻힌다), 이 태그가 없으면
            // 푸시가 꺼진 환경의 지표가 "성공률 100%" 를 그리고 운영이 그대로 읽는다.
            "delivery", if (deliversExternally) DELIVERY_REAL else DELIVERY_NONE,
        ).increment()
    }

    /**
     * 영수증 판정 결과(TRIP-1707). 발송 시점의 티켓(`SENT`)이 아니라 **15분 뒤 영수증**이 말하는 결과다 — `receipt{OK}` / 발송 `SENT`
     * 가 접수에서 도착으로 가는 깔때기다. [reason] 은 오류일 때만 의미가 있고 닫힌 집합으로 접힌다. [platform] 은 기기 종류(IOS·ANDROID).
     */
    fun pushReceipt(status: String, reason: String?, platform: String) {
        registry.counter(
            PUSH_RECEIPT,
            "outcome", status,
            "reason", normalizeReason(reason),
            "platform", platform,
        ).increment()
    }

    /**
     * 푸시가 **생략된** 수(OBS-U6-03). 발송 실패와 다른 축이다 — 이쪽은 우리가 일부러 안 보낸 것이고,
     * 그 빈도가 곧 조용시간·상한 정책을 조정할 근거가 된다.
     *
     * 가르는 기준은 **누구의 뜻인가**다. `MUTED` 는 사용자가 직접 끈 것이라 정책을 바꿀 일이 아니고,
     * 여기 모이는 것들(중복·인앱 꺼짐·상한)은 **우리 판단**이라 빈도를 보고 조정할 대상이다.
     * 그래서 종류 토글로 막힌 푸시는 여기 없고 [PUSH_DISPATCH] 의 `outcome=MUTED` 로만 센다.
     *
     * ## ⚠ 억제 총량은 두 지표를 그냥 더하면 안 된다
     *
     * 두 지표는 **다른 질문에 답한다** — [PUSH_DISPATCH] 는 "발송 시도의 결말 분포",
     * 이쪽은 "우리 정책이 몇 번 물렸나". `RATE_LIMITED` 는 양쪽 모두에 해당해 **두 곳에 다 올라간다**
     * (정책 판정이면서 동시에 하나의 결말이다). 그냥 더하면 그 사유만 두 번 세어진다.
     *
     * ```
     * 억제 총량 = SUPPRESSED(전부) + PUSH_DISPATCH{outcome=MUTED}
     * ```
     *
     * `DUPLICATE`·`IN_APP_OFF`·`IN_APP_ONLY`·`COALESCED` 는 발송 경로에 닿기 전에 걸러져 [PUSH_DISPATCH] 에
     * 아예 안 나타나므로 중복이 없다. 새 사유를 넣을 때는 **발송까지 가는 사유인지**를 먼저 보고, 간다면 이 식을 고친다.
     */
    fun suppressed(reason: SuppressReason) {
        registry.counter(SUPPRESSED, "reason", reason.name).increment()
    }

    /**
     * 1분마다 미읽음을 다시 센다. 다중 인스턴스가 각자 재도 같은 값이라 락이 필요 없다.
     *
     * **기동 직후 최대 1분은 0 이 보고된다** — 실제로 0 인 것과 구분되지 않는다. 경보를 걸 때는
     * 기동 시각을 함께 보거나 지속 시간 조건을 둔다(순간값으로 판단하지 않는다).
     */
    @Scheduled(fixedDelayString = "\${trippilot.notification.unread-gauge-delay-ms:60000}")
    fun refreshUnread() {
        unread.set(notifications.countUnread())
    }

    /** 아는 사유만 남긴다 — 벤더 자유 문자열을 그대로 태그에 실으면 시계열이 무한히 갈라진다. */
    private fun normalizeReason(reason: String?): String = when {
        reason == null -> NONE
        reason.startsWith(PUSH_ERROR_PREFIX) -> PUSH_ERROR_PREFIX
        reason in KNOWN_REASONS -> reason
        else -> OTHER
    }

    companion object {
        const val PUSH_DISPATCH = "trippilot.push.dispatch"
        const val PUSH_RECEIPT = "trippilot.push.receipt"
        const val SUPPRESSED = "trippilot.notification.suppressed"
        const val UNREAD_BACKLOG = "trippilot.notification.unread"

        /** 실제로 기기까지 나간 발송. */
        const val DELIVERY_REAL = "real"

        /** 발송기가 미발송 모드라 아무 데도 안 간 것 — 성공으로 기록되지만 전달은 아니다. */
        const val DELIVERY_NONE = "none"

        /** NO_DEVICE 의 원인 — 활성 토큰이 하나도 없다(앱이 등록을 못 했다: 빌드·APNs/FCM 설정). */
        const val REASON_NO_TOKEN = "NO_TOKEN"

        /** NO_DEVICE 의 원인 — 활성 토큰은 있는데 OS 알림 권한이 허용이 아니다(사용자 설정·권한 요청 흐름). */
        const val REASON_NOT_GRANTED = "NOT_GRANTED"

        /** MUTED 의 원인 — 삭제를 요청해 유예 중인 계정이라 어떤 종류도 푸시하지 않는다. */
        const val REASON_DELETION_PENDING = "DELETION_PENDING"

        /** MUTED 의 원인 — 전면 정지(`FULLY_SUSPENDED`)된 계정이라 어떤 종류도 푸시하지 않는다. */
        const val REASON_SUSPENDED = "SUSPENDED"

        /** MUTED 의 원인 — 이 종류의 푸시 설정이 꺼져 있다(사용자가 껐거나 종류의 기본값이 꺼짐). */
        const val REASON_PUSH_OFF = "PUSH_OFF"

        private const val NONE = "none"
        private const val OTHER = "OTHER"
        private const val PUSH_ERROR_PREFIX = "PUSH_ERROR"

        /**
         * 벤더·도메인이 아는 실패 사유. 여기 없는 것은 [OTHER] 로 접는다.
         *
         * 정본 OBS-U6-02 의 칸은 `DeviceNotRegistered`·레이트리밋·기타다 — 앞의 둘은 **Expo 어댑터가 실제로 남기는
         * 표기** 그대로다(`MessageRateExceeded` = Expo 티켓의 발송 속도 초과). 처음엔 상태 이름(`DEVICE_NOT_REGISTERED`)만
         * 있어 운영의 죽은 토큰이 전부 `OTHER` 로 세어졌다. 죽은 토큰은 `reasonOf` 가 표기 하나로 접어 상태 이름은
         * 여기까지 오지 않는다. `FAILED`·`UNKNOWN` 은 벤더 사유가 없는 실패의 상태·기본값이다.
         */
        private val KNOWN_REASONS = setOf(
            "DeviceNotRegistered", "MessageRateExceeded", "FAILED", "UNKNOWN",
            // 기기 없음의 두 원인(NO_DEVICE) — 토큰 자체가 없는가, 있는데 OS 알림 권한이 허용이 아닌가.
            REASON_NO_TOKEN, REASON_NOT_GRANTED,
            // 일부러 보내지 않음(MUTED)의 원인 — 삭제 유예 중인 계정인가, 전면 정지된 계정인가, 푸시 설정이 꺼져 있는가.
            REASON_DELETION_PENDING, REASON_SUSPENDED, REASON_PUSH_OFF,
            // 프로젝트 자격(APNs .p8 · FCM)·발신자·크기 오류 — 지금껏 OTHER 로 접혀, 가장 가능성 높은 원인(자격 누락)이 가장 안 보였다.
            "InvalidCredentials", "MismatchSenderId", "MessageTooBig",
        )
    }
}

/** 푸시를 **일부러 보내지 않은** 이유(OBS-U6-03). 닫힌 집합이라 그대로 태그가 된다. */
enum class SuppressReason {
    /** 같은 사건이 이미 적재돼 있다 — 재배달이라 푸시를 또 쏘면 두 번 울린다. */
    DUPLICATE,

    /** 사용자가 이 종류의 인앱 수신을 껐다 — 적재 자체를 하지 않는다. */
    IN_APP_OFF,

    /**
     * 계정 발송량 소프트 상한을 넘겼다(COST-U6-01). 이 수치가 곧 **상한 값을 조정할 근거**다
     * (COST-U6-03) — 한 번도 안 물리면 상한이 헐겁고, 계속 물리면 사용자가 알림을 늦게 받고 있다.
     */
    RATE_LIMITED,

    /** 사건이 푸시 대상이 아니다 — 주의·하루 상한 초과·모르는 값(BR-SA-21 ②③). 알림함에는 있다. */
    IN_APP_ONLY,

    /** 같은 묶음(같은 여행 Plan-B)의 푸시가 창(10분) 안에 이미 나갔다(BR-SA-21 ② · BR-U6-09 개정). 알림함에는 있다. */
    COALESCED,
}
