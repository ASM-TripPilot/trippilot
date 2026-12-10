package com.trippilot.affiliatelink.application

import com.trippilot.accommodationsearch.api.StayLookupFacade
import com.trippilot.affiliatelink.adapter.out.external.WebSearchFallbackAdapter
import com.trippilot.affiliatelink.domain.OutboundClick
import com.trippilot.affiliatelink.domain.OutboundClickPort
import com.trippilot.affiliatelink.domain.OutboundQuery
import com.trippilot.core.error.ResourceNotFound
import com.trippilot.core.error.ValidationFailed
import com.trippilot.placedata.api.RegionCenter
import com.trippilot.placedata.api.RegionLookupFacade
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldStartWith
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID

private class FakeLookup(private val names: Map<String, String>) : StayLookupFacade {
    override fun findName(stayId: String): String? = names[stayId]
}

/** 카탈로그 대역 — 선택 가능: 포항(47110)·서울(11)·세종(36110) / 선택 불가: 경기도(41)·포항시 북구(47113). */
private class FakeRegions : RegionLookupFacade {
    private val byName = mapOf(
        "포항" to listOf("47110"), "서울" to listOf("11"), "세종" to listOf("36110"),
        "경기도" to listOf("41"), "포항시 북구" to listOf("47113"),
    )
    private val selectable = setOf("47110", "11", "36110")
    override fun codesOf(regionName: String) = byName[regionName] ?: emptyList()
    override fun isSelectableCode(regionCode: String) = regionCode in selectable
    override fun centerOf(regionName: String): RegionCenter? = null
    override fun centerOfCode(regionCode: String): RegionCenter? = null
}

private class RecordingClicks : OutboundClickPort {
    val recorded = mutableListOf<OutboundClick>()
    override fun record(click: OutboundClick) { recorded += click }
}

private class BrokenClicks : OutboundClickPort {
    override fun record(click: OutboundClick) = error("DB down")
}

/**
 * 아웃바운드 302 (칸 1 · BR-U1-29~32).
 *
 * **이 스펙이 지키는 것은 셋이다.**
 *
 * 하나, **클릭이 남는다.** 계약 전부터 쌓이는 클릭이 어필리에이트 심사("운영 중인 매체")의
 * 근거다 — 기록이 조용히 빠지면 이 트랙의 존재 이유가 사라진다.
 *
 * 둘, **기록 실패가 이동을 막지 않는다.** 막으면 사용자에겐 "예약 버튼이 안 눌리는" 장애가 된다.
 *
 * 셋, **없는 숙소는 404 다.** 이름 없이는 폴백 URL 조차 만들 수 없다 — 지어내지 않는다.
 */
class OutboundServiceTest : StringSpec({

    val account = UUID.randomUUID()
    val now = Instant.parse("2026-09-27T03:00:00Z")
    val stayId = "STUB:jeju-001"

    fun svc(clicks: OutboundClickPort) = OutboundService(
        stays = FakeLookup(mapOf(stayId to "제주 오션 리조트")),
        deeplink = WebSearchFallbackAdapter(),
        clicks = clicks,
        regions = FakeRegions(),
        clock = Clock.fixed(now, ZoneOffset.UTC),
    )

    "클릭 한 건이 남고 목적지는 웹검색 폴백이다" {
        val clicks = RecordingClicks()
        val query = OutboundQuery(LocalDate.parse("2026-10-01"), LocalDate.parse("2026-10-03"), 2)

        val link = svc(clicks).outbound(account, stayId, query)

        link.url shouldBe "https://www.google.com/search?q=" +
            URLEncoder.encode("제주 오션 리조트 예약", StandardCharsets.UTF_8)
        link.vendor shouldBe WebSearchFallbackAdapter.VENDOR
        val c = clicks.recorded.single()
        c.accountId shouldBe account
        c.stayId shouldBe stayId
        c.vendor shouldBe WebSearchFallbackAdapter.VENDOR
        c.query shouldBe query
        c.clickedAt shouldBe now
    }

    "익명 클릭도 남는다 — 계정만 null 이다(브라우저가 열어 토큰을 못 싣는 경로)" {
        val clicks = RecordingClicks()

        svc(clicks).outbound(null, stayId, OutboundQuery())

        val c = clicks.recorded.single()
        c.accountId shouldBe null
        c.stayId shouldBe stayId
    }

    "기록 실패해도 302 는 산다 — 클릭 유실이 이동 실패보다 싸다" {
        val link = svc(BrokenClicks()).outbound(account, stayId, OutboundQuery())

        link.url shouldStartWith "https://www.google.com/search?q="
    }

    "없는 숙소는 404 — 폴백조차 만들 이름이 없다" {
        val clicks = RecordingClicks()

        shouldThrow<ResourceNotFound> {
            svc(clicks).outbound(account, "STUB:no-such", OutboundQuery())
        }
        clicks.recorded shouldBe emptyList()
    }
    "지역 전체 보기도 클릭을 남긴다 — stay_id 자리에 REGION:{코드}" {
        val clicks = RecordingClicks()
        val link = svc(clicks).regionOutbound(account, "47110", " 포항 ", OutboundQuery())

        link.url shouldBe "https://www.google.com/search?q=" + URLEncoder.encode("포항 숙소 예약", StandardCharsets.UTF_8)
        clicks.recorded.single().stayId shouldBe "REGION:47110"
    }

    "코드가 없으면 이름으로 남긴다" {
        val clicks = RecordingClicks()
        svc(clicks).regionOutbound(null, null, "세종", OutboundQuery())
        clicks.recorded.single().stayId shouldBe "REGION:세종"
    }

    "빈 이름·너무 긴 이름·숫자 아닌 코드는 400 — 클릭도 안 남는다" {
        val clicks = RecordingClicks()
        shouldThrow<ValidationFailed> { svc(clicks).regionOutbound(null, null, "  ", OutboundQuery()) }
        shouldThrow<ValidationFailed> { svc(clicks).regionOutbound(null, null, "가".repeat(41), OutboundQuery()) }
        shouldThrow<ValidationFailed> { svc(clicks).regionOutbound(null, "47110' or 1=1", "포항", OutboundQuery()) }
        clicks.recorded shouldBe emptyList()
    }

    "선택 불가 코드도 이름이 그 코드를 가리키면 통과 — 이름으로 만든 여행에 저장된 도·구 코드" {
        val clicks = RecordingClicks()
        svc(clicks).regionOutbound(null, "41", "경기도", OutboundQuery())
        svc(clicks).regionOutbound(null, "47113", "포항시 북구", OutboundQuery())
        clicks.recorded.map { it.stayId } shouldBe listOf("REGION:41", "REGION:47113")
    }

    "선택 불가 코드에 다른 이름을 붙이면 400 — 짝이 안 맞는 요청" {
        shouldThrow<ValidationFailed> { svc(RecordingClicks()).regionOutbound(null, "41", "포항", OutboundQuery()) }
    }

    "카탈로그에 없는 코드·이름은 400 — 익명 경로가 자유 문자열로 클릭 지표를 오염시키지 않는다" {
        val clicks = RecordingClicks()
        shouldThrow<ValidationFailed> { svc(clicks).regionOutbound(null, "9999999", "포항", OutboundQuery()) }
        shouldThrow<ValidationFailed> { svc(clicks).regionOutbound(null, null, "아무말", OutboundQuery()) }
        clicks.recorded shouldBe emptyList()
    }

    "출처(src)는 클릭에 남는다 — 대소문자·앞뒤 공백은 접는다" {
        val clicks = RecordingClicks()
        svc(clicks).outbound(account, stayId, OutboundQuery(), source = " Itinerary ")
        svc(clicks).regionOutbound(null, "11", "서울", OutboundQuery(), source = "push")
        svc(clicks).outbound(account, stayId, OutboundQuery())
        clicks.recorded.map { it.source } shouldBe listOf("itinerary", "push", null)
    }

    "모양이 틀린 출처는 버리고 이동은 그대로다 — 화면 이름 오타가 예약 버튼을 죽이지 않는다" {
        val clicks = RecordingClicks()
        listOf("", "  ", "a".repeat(31), "탐색", "x' or 1=1", "a b").forEach {
            svc(clicks).outbound(account, stayId, OutboundQuery(), source = it).url shouldStartWith "https://www.google.com/"
        }
        clicks.recorded.map { it.source } shouldBe List(6) { null }
    }

    "지역 이동도 기록 실패가 이동을 막지 않는다" {
        svc(BrokenClicks()).regionOutbound(null, "11", "서울", OutboundQuery()).url shouldStartWith "https://www.google.com/"
    }
})
