package com.trippilot.itinerarygeneration.application

import com.trippilot.accommodationsearch.api.CuratedStayFacade
import com.trippilot.accommodationsearch.api.CuratedStayView
import com.trippilot.auth.api.AccountStatusFacade
import com.trippilot.core.error.ConflictDetected
import com.trippilot.core.error.ResourceNotFound
import com.trippilot.itinerarygeneration.domain.GenerationState
import com.trippilot.itinerarygeneration.domain.Itinerary
import com.trippilot.itinerarygeneration.domain.ItineraryRepository
import com.trippilot.itinerarygeneration.domain.ShareRow
import com.trippilot.itinerarygeneration.domain.ShareStore
import com.trippilot.trip.api.TripFacade
import com.trippilot.trip.api.TripOwnerFacade
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

/** 공유 열람에 필요한 재료 — 응답 모양은 웹 계층이 만든다. [shareId] 는 열람 집계용이다. */
data class SharedView(
    val shareId: UUID,
    val destinationLabel: String,
    val itinerary: Itinerary,
    val surfaces: Map<UUID, SlotSurface>,
    val stays: List<CuratedStayView>,
)

/**
 * 일정 공유 링크 — 켜기(재발급)·끄기·상태·비로그인 열람.
 *
 * 토큰은 128비트 난수를 base64url(22자)로 내고 **해시만 저장**한다. 없는 토큰·끈 링크·삭제된 여행·생성이 끝나지 않은 일정은
 * 전부 같은 404 다 — 링크가 한때 존재했는지를 열람자가 알 수 없다.
 */
@Service
class ShareLinkService(
    private val trips: TripFacade,
    private val tripOwners: TripOwnerFacade,
    private val itineraries: ItineraryRepository,
    private val surfaces: SlotSurfaceAssembler,
    private val curated: CuratedStayFacade,
    private val shares: ShareStore,
    private val accounts: AccountStatusFacade,
) {
    /** @return 토큰 원문(이 호출에서만 존재)과 행. */
    @Transactional
    fun enable(accountId: UUID, tripId: UUID): Pair<String, ShareRow> {
        val ctx = trips.findGenerationContext(accountId, tripId) ?: throw ResourceNotFound() // 소유·존재(404 은닉)
        val itinerary = itineraries.findByTrip(tripId).firstOrNull() ?: throw ResourceNotFound("생성된 일정이 없습니다.")
        if (itinerary.generationState != GenerationState.COMPLETE) {
            throw ConflictDetected(message = "일정 생성이 끝난 뒤에 공유할 수 있습니다.")
        }
        val refs = ctx.destinationRefs
        val label = when {
            refs.isEmpty() -> "여행"
            refs.size == 1 -> refs[0].name
            else -> "${refs[0].name} 외 ${refs.size - 1}곳"
        }.take(MAX_LABEL)
        val token = newToken()
        return token to shares.replace(tripId, sha256(token), label, refs.firstOrNull()?.regionCode)
    }

    @Transactional
    fun disable(accountId: UUID, tripId: UUID) {
        trips.findPeriod(accountId, tripId) ?: throw ResourceNotFound()
        shares.delete(tripId)
    }

    @Transactional(readOnly = true)
    fun status(accountId: UUID, tripId: UUID): ShareRow? {
        trips.findPeriod(accountId, tripId) ?: throw ResourceNotFound()
        return shares.findByTrip(tripId)
    }

    @Transactional(readOnly = true)
    fun view(token: String): SharedView {
        if (!TOKEN.matches(token)) throw ResourceNotFound()
        val share = shares.findByHash(sha256(token)) ?: throw ResourceNotFound()
        val owned = tripOwners.findOwnedPeriod(share.tripId) ?: throw ResourceNotFound() // 소프트 삭제된 여행
        // 탈퇴를 요청하면 세션은 즉시 폐기되는데 공개 링크만 유예 30일 동안 살아 있으면 안 된다. 정지 계정도 같다.
        // 풀리면(철회·정지 해제) 링크는 그대로 다시 열린다 — 행을 지우지 않는다.
        if (accounts.isDeletionPending(owned.accountId) || accounts.isFullySuspended(owned.accountId)) throw ResourceNotFound()
        val itinerary = itineraries.findByTrip(share.tripId).firstOrNull()
            ?.takeIf { it.generationState == GenerationState.COMPLETE } ?: throw ResourceNotFound()
        return SharedView(
            shareId = share.shareId,
            destinationLabel = share.destinationLabel,
            itinerary = itinerary,
            surfaces = surfaces.assemble(itinerary),
            stays = curated.byRegionCode(share.regionCode),
        )
    }

    /** 열람 집계 — 실패해도 열람은 그대로다(fail-open). 모양이 틀린 값은 버린다(DB CHECK 가 마지막 방어선). */
    fun recordView(shareId: UUID, src: String?, utmSource: String?, utmMedium: String?, utmCampaign: String?) {
        runCatching {
            shares.recordView(shareId, tag(src, 30), tag(utmSource, 40), tag(utmMedium, 40), tag(utmCampaign, 40))
        }.onFailure { log.error("공유 열람 집계 실패 — 열람은 계속한다. shareId={}", shareId, it) }
    }

    private fun tag(raw: String?, max: Int): String? =
        raw?.trim()?.lowercase()?.takeIf { it.length <= max && TAG.matches(it) }

    private fun newToken(): String {
        val bytes = ByteArray(16).also { RANDOM.nextBytes(it) }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    private companion object {
        private val log = LoggerFactory.getLogger(ShareLinkService::class.java)
        private val RANDOM = SecureRandom()
        private val TOKEN = Regex("^[A-Za-z0-9_-]{22}$")
        private val TAG = Regex("^[a-z0-9_-]+$")
        private const val MAX_LABEL = 100 // varchar(120) 안에서 여유

        fun sha256(token: String): String =
            MessageDigest.getInstance("SHA-256").digest(token.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
