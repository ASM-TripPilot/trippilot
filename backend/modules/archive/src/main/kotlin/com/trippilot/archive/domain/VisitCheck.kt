package com.trippilot.archive.domain

import com.trippilot.core.error.ConflictDetected
import com.trippilot.archive.api.VisitConflictState
import com.trippilot.core.error.ErrorCode
import java.time.Duration
import java.time.Instant
import java.util.UUID

/**
 * 방문 실적(C12 Travel Archive · U5 정본 §2 · DEC-U5-2) — `actual` 계층의 첫 조각.
 * U4 가 최소 형태로 정의했고(DEC-U4-10 · 테이블은 V2.21 그대로) 소유만 U5 로 옮겨 왔다.
 *
 * 계획(`visit_slot`)과 **덮어쓰지 않는다.** 계획은 "가기로 한 것", 여기는 "실제로 간 것"이라
 * 둘이 달라도 그 자체가 사실이다(늦게 도착했다·건너뛰었다).
 *
 * **INV-U4-04**: 완료된 방문의 슬롯은 재계획에서 **불변**이다 — 이미 다녀온 곳의 시각을 바꾸면
 * 사용자가 겪은 사실과 어긋난다. 재계획(C10)은 그 판정을 [com.trippilot.archive.api.ArchiveFacade] 로
 * 읽는다 — 이 모듈이 U4 를 되부르지 않아야 순환이 생기지 않는다(BR-U5-10).
 *
 * ⚠ 사진·메모는 여기 두지 않는다 — 별도 테이블(`visit_photo_meta` · `visit_memo`)로 붙는다.
 * (번호는 적지 않는다. 정본이 제안한 V2.28 은 그 사이 `outbox_schema_version` 이 가져갔다 —
 * 마이그레이션 번호는 **머지 시점에 열린 PR 을 보고** 정하는 값이라 주석에 박아 두면 반드시 어긋난다.)
 * 메모를 이 행에 매달면 메모 편집마다 [updatedAt] 이 갱신돼 오프라인 충돌 판정이 오염된다(U5 정본 §3.2).
 */
data class VisitCheck(
    val visitCheckId: UUID,
    val tripId: UUID,
    /** 슬롯 경계 키. **즉석 방문(계획에 없던 곳)이면 null**. */
    val slotKey: String?,
    val poiId: UUID,
    val arrivedAt: Instant?,
    val completedAt: Instant?,
    /**
     * 건너뜀(취소). U4 정본 §3.1 최소 집합의 **확장**이다 — TRIP-118 이 "방문 완료/취소"를 요구하고,
     * 요약 스키마 문서도 `completed`/`skipped` 를 나눈다.
     *
     * **INV-U5-01**: 이관하면서 `status` enum 으로 흡수하지 **않는다.** 상태는 세 timestamp 에서
     * 파생한다 — 저장하면 timestamp 와 어긋날 수 있고, 어긋난 쪽이 무엇인지 나중에 알 수 없다.
     */
    val skippedAt: Instant?,
    /** **도착** 출처(DEC-U10-6 — 컬럼 이름은 그대로 두고 뜻을 좁혀 읽는다). 완료 출처는 [completionSource] 다. */
    val source: CheckSource,
    val createdAt: Instant,
    val updatedAt: Instant,
    /** 완료 출처. **완료가 있을 때만 있다**(INV-U10-3) — 체류 초과(`DELAY`)가 완료를 추정으로 봐야 하는지 가른다. */
    val completionSource: CompletionSource? = null,
    /** 자동 도착을 되돌린 시각(INV-U10-10). 이 표식만 남은 행은 방문이 아니다 — 목록·집계에서 뺀다(G-U10-12). */
    val autoSuppressedAt: Instant? = null,
) {
    companion object {
        /** `visit_check.slot_key` 컬럼 상한과 같아야 한다 — 요청이 이를 넘기면 저장 시점에 22001 → 500 이다(TRIP-1473). */
        const val SLOT_KEY_MAX = 100

        /** 도착 체크. 지오펜스가 깨웠거나 사용자가 직접 눌렀다. */
        fun arrive(tripId: UUID, slotKey: String?, poiId: UUID, source: CheckSource, at: Instant) =
            VisitCheck(UUID.randomUUID(), tripId, slotKey, poiId, at, null, null, source, at, at)

        /**
         * **도착 전 건너뜀**(TRIP-1029) — 계획 슬롯을 가 보지도 않고 접는 경로. 종전에는 도착으로
         * 생긴 레코드에만 skip 을 걸 수 있어 도착 전 슬롯은 접을 방법이 없었다(FE 1021 D11 이 이 칸 대기).
         * 계획 슬롯 전용이라 slotKey 가 필수다 — 즉석 방문에는 "안 간 계획"이라는 개념이 없다.
         * 항상 사용자 행위(MANUAL)다 — 지오펜스는 건너뛰기를 만들지 않는다.
         */
        fun skipPlanned(tripId: UUID, slotKey: String, poiId: UUID, at: Instant) =
            VisitCheck(UUID.randomUUID(), tripId, slotKey, poiId, null, null, at, CheckSource.MANUAL, at, at)

        fun reconstitute(
            visitCheckId: UUID, tripId: UUID, slotKey: String?, poiId: UUID,
            arrivedAt: Instant?, completedAt: Instant?, skippedAt: Instant?, source: CheckSource,
            createdAt: Instant, updatedAt: Instant,
            completionSource: CompletionSource? = null, autoSuppressedAt: Instant? = null,
        ) = VisitCheck(
            visitCheckId, tripId, slotKey, poiId, arrivedAt, completedAt, skippedAt, source, createdAt, updatedAt,
            completionSource, autoSuppressedAt,
        )
    }

    /**
     * 방문 완료. 도착 없이 완료할 수 없다 — 그러면 [dwellMinutes] 가 계산되지 않아
     * `DELAY` 트리거 입력이 비고, "얼마나 머물렀나"를 U5 가 승계할 재료도 사라진다.
     */
    fun complete(at: Instant, by: CompletionSource = CompletionSource.MANUAL): VisitCheck {
        val arrived = arrivedAt ?: throw ConflictDetected(message = "도착 체크 없이 완료할 수 없습니다.")
        requireOpen(VisitOutcome.COMPLETED)
        if (at < arrived) throw ConflictDetected(message = "완료 시각이 도착보다 앞설 수 없습니다.")
        return copy(completedAt = at, completionSource = by, updatedAt = at)
    }

    /**
     * 건너뜀(취소). **도착 없이도 가능하다** — 계획에 있었지만 아예 안 간 경우가 그것이다.
     * 완료와 동시에 참일 수 없다(DB CHECK 도 같은 규칙) — 둘 다 있으면 "갔나 안 갔나"가 갈린다.
     */
    fun skip(at: Instant): VisitCheck {
        requireOpen(VisitOutcome.SKIPPED)
        return copy(skippedAt = at, updatedAt = at)
    }

    /**
     * 실제 시각 보정(TRIP-118 — 자동 기록하되 **수정 가능**).
     * 기기 시각이 어긋났거나 체크를 늦게 눌렀을 때 사용자가 바로잡는 경로다.
     *
     * **null 은 "변경 없음"이다. 지우는 뜻이 아니다.** 보내지 않은 필드를 지움으로 읽으면,
     * 도착 시각만 고치려던 요청이 **완료 기록을 함께 지워** 재계획 잠금(INV-U4-04)이 풀린다.
     * 기록을 되돌리는 경로는 이 티켓의 범위가 아니라 두지 않는다.
     */
    fun adjustTimes(arrivedAt: Instant?, completedAt: Instant?, at: Instant): VisitCheck {
        val newArrived = arrivedAt ?: this.arrivedAt
        val newCompleted = completedAt ?: this.completedAt
        // 건너뛴 방문은 완료가 될 수 없다 — [complete] 와 같은 409 다. 막지 않으면 DB CHECK(chk_visit_check_outcome)에 걸려
        // 저장에서 500 이었다(퍼징 2026-12-23). 도착 시각 보정은 막지 않는다.
        if (newCompleted != null && skippedAt != null) requireOpen(VisitOutcome.COMPLETED)
        if (newCompleted != null && newArrived == null) {
            throw ConflictDetected(message = "완료 시각만 남길 수 없습니다 — 도착 시각이 필요합니다.")
        }
        if (newCompleted != null && newArrived != null && newCompleted < newArrived) {
            throw ConflictDetected(message = "완료 시각이 도착보다 앞설 수 없습니다.")
        }
        // 시각을 고쳐도 출처는 그대로다(DEC-U10-6). 보정으로 **처음** 완료가 생기면 그 완료는 사람이 적은 것이다 —
        // 출처 없이 남기면 INV-U10-3(완료 ⇔ 출처)이 깨진다.
        val newSource = completionSource ?: CompletionSource.MANUAL.takeIf { newCompleted != null }
        return copy(arrivedAt = newArrived, completedAt = newCompleted, completionSource = newSource, updatedAt = at)
    }

    /**
     * **억제 표식만 남은 행**(자동 도착을 되돌린 자리)에 도착을 다시 남긴다 — 수동 도착은 그 행을 재사용한다(BR-U10-32).
     * 표식은 지우지 않는다: 그날 그 슬롯의 자동 쓰기는 계속 막혀야 한다(INV-U10-10). 기록이 있는 행에는 쓰지 않는다.
     */
    fun arriveAgain(source: CheckSource, at: Instant): VisitCheck {
        check(!isRecorded) { "기록이 있는 행에 도착을 다시 쓰지 않는다" }
        return copy(arrivedAt = at, source = source, updatedAt = at)
    }

    /**
     * 자동 기록 되돌리기(U10 BR-U10-31) — **자동 출처 부분만** 연다. 자동 완료면 완료만 비우고(도착 유지), 자동 도착(완료 없음)이면
     * 도착을 비우고 그날 자동 쓰기를 막는 표식을 남긴다. 수동 기록은 [com.trippilot.core.error.ErrorCode.VISIT_NOT_AUTO].
     * 완료를 비우면 그 슬롯의 재계획 잠금(INV-U4-04)도 풀린다 — 화면이 되돌리기 전에 그것을 고지한다.
     */
    fun revertAuto(at: Instant): Pair<VisitCheck, RevertedPart> = when {
        // 출처가 **자동일 때만** — null 은 롤링 배포 창에 옛 파드가 쓴 수동 완료다(V2.67 1단계, CHECK 없음). 비우면 사람이 남긴 완료와
        // 재계획 잠금이 사라진다. V2.70(CHECK) 이후로는 그런 행이 없지만, 조건은 그대로 자동 출처만 연다.
        completedAt != null && completionSource in AUTO_COMPLETIONS ->
            copy(completedAt = null, completionSource = null, updatedAt = at) to RevertedPart.COMPLETION
        completedAt == null && skippedAt == null && arrivedAt != null && source == CheckSource.AUTO_GEOFENCE ->
            copy(arrivedAt = null, autoSuppressedAt = at, updatedAt = at) to RevertedPart.ARRIVAL
        else -> throw ConflictDetected(
            current = VisitConflictState(visitCheckId, updatedAt),
            message = "되돌릴 자동 기록이 없습니다.", errorCode = ErrorCode.VISIT_NOT_AUTO,
        )
    }

    /**
     * 아직 결과가 정해지지 않았는가(완료도 건너뜀도 아님).
     *
     * **왜 두 코드로 갈리나(BR-U5-20).** 오프라인 큐 재생에서 409 는 실패가 아니다 — 원하던 상태가
     * 이미 서버에 있으면 클라이언트는 그 항목을 `SYNCED` 로 수렴시켜야 한다. 그런데 사유 없이 409 만
     * 주면 "이미 됐다"와 "다른 결과가 기록돼 있다"를 구분할 수 없어, 클라이언트는 둘 다 충돌 화면으로
     * 띄우거나 둘 다 조용히 성공 처리한다. 어느 쪽이든 틀린다.
     *
     * @param intended 지금 만들려는 결과. 이미 그 결과면 [ErrorCode.VISIT_ALREADY_RECORDED](수렴 가능),
     *   다른 결과가 기록돼 있으면 [ErrorCode.VISIT_CONFLICT](사용자 해소 필요).
     */
    private fun requireOpen(intended: VisitOutcome) {
        if (completedAt == null && skippedAt == null) return
        val recorded = if (completedAt != null) VisitOutcome.COMPLETED else VisitOutcome.SKIPPED
        val sameState = recorded == intended
        throw ConflictDetected(
            current = VisitConflictState(visitCheckId, updatedAt),
            message = if (sameState) "이미 ${recorded.label}된 방문입니다." else "서버에는 ${recorded.label}으로 기록돼 있습니다.",
            errorCode = if (sameState) ErrorCode.VISIT_ALREADY_RECORDED else ErrorCode.VISIT_CONFLICT,
        )
    }

    /** 재계획에서 잠글 대상인가(INV-U4-04). 건너뛴 방문은 잠그지 않는다 — 안 갔으니 바꿔도 된다. */
    val isCompleted: Boolean get() = completedAt != null

    /** 계획에 없던 곳인가(즉석 방문, TRIP-118). */
    val isSpontaneous: Boolean get() = slotKey == null

    /**
     * 방문으로 셀 것이 있는가 — 도착도 건너뜀도 없으면 자동 되돌림이 남긴 억제 표식뿐인 행이다(G-U10-12 · BR-U10-32).
     * 그 행은 같은 날 자동 쓰기를 막는 데만 쓰이고, 목록·통계·요약에는 나오지 않는다.
     */
    val isRecorded: Boolean get() = arrivedAt != null || skippedAt != null

    /**
     * 실제 체류 시간(분) — **파생값이다. 저장하지 않는다.**
     * 저장하면 두 시각과 어긋날 수 있고, 어긋났을 때 어느 쪽이 사실인지 알 수 없다.
     *
     * **INV-U4-03**: 이 값은 사용자 화면에 체류 시간으로 **표시하지 않는다** —
     * `DELAY` 트리거의 입력과 U5 기록의 재료로만 쓴다(INV-3 과 경계를 흐리지 않게).
     */
    val dwellMinutes: Long?
        get() = if (arrivedAt != null && completedAt != null) {
            Duration.between(arrivedAt, completedAt).toMinutes()
        } else {
            null
        }
}

/** 도착 감지 방식(DEC-U4-6). 권한이 없거나 정확도가 낮으면 수동으로 대체된다(BR-U4-36). */
enum class CheckSource { AUTO_GEOFENCE, MANUAL }

/**
 * 완료 출처(DEC-U10-6). 이탈 감지 · 다음 슬롯 자동 도착으로 미뤄 본 완료(체류에 이동이 섞인다 — BR-U10-24) · 수동.
 */
enum class CompletionSource { AUTO_GEOFENCE_EXIT, AUTO_NEXT_ARRIVAL, MANUAL }

interface VisitCheckRepository {
    fun save(check: VisitCheck): VisitCheck

    fun findById(visitCheckId: UUID): VisitCheck?

    /** 그 여행의 방문 실적. **억제 표식뿐인 행은 빠진다**([VisitCheck.isRecorded]) — 방문이 아니다. */
    fun findByTrip(tripId: UUID): List<VisitCheck>

    /** 같은 슬롯의 실적. 중복 체크인을 막는 데 쓴다 — 둘이면 "완료됐나"가 갈린다. */
    fun findBySlot(tripId: UUID, slotKey: String): VisitCheck?

    /** [findBySlot] + 행 잠금(트랜잭션 끝까지) — 읽고 고쳐 쓰는 사이 다른 쓰기(수동 완료·건너뜀)가 끼어들어 덮이지 않게. */
    fun findBySlotForUpdate(tripId: UUID, slotKey: String): VisitCheck? = findBySlot(tripId, slotKey)
}

private val AUTO_COMPLETIONS = setOf(CompletionSource.AUTO_GEOFENCE_EXIT, CompletionSource.AUTO_NEXT_ARRIVAL)

/** 자동 되돌리기가 비운 부분. */
enum class RevertedPart { COMPLETION, ARRIVAL }

/** 방문의 최종 결과. 재생 시 "원하던 것"과 "기록된 것"을 견주는 데만 쓴다. */
enum class VisitOutcome(val label: String) { COMPLETED("완료"), SKIPPED("건너뜀") }

/**
 * **지나온 순서** — 도착 시각, 도착한 적이 없으면(도착 전 건너뛰기) 기록된 시각.
 *
 * 화면이 이 순서로 "몇 번째 방문"을 매긴다(TRIP-1315). 허브(`/visits/days/{day}`)와 기록(`/records`)이
 * 각자 정렬하면 같은 방문이 두 화면에서 다른 번호를 받는다 — 실제로 한쪽은 저장소 순서(최신 먼저)를
 * 그대로 내보내고 있었다. 순서를 정하는 자리는 여기 하나다.
 *
 * 시각이 같으면 기록된 순, 그것도 같으면 id — **동점에서 번호가 요청마다 뒤집히지 않게** 한다.
 * 사용자가 시각을 손으로 고치면(`adjustTimes`) 같은 분의 방문이 실제로 생긴다.
 */
fun List<VisitCheck>.inVisitOrder(): List<VisitCheck> =
    sortedWith(compareBy({ it.arrivedAt ?: it.createdAt }, { it.createdAt }, { it.visitCheckId }))
