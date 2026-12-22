package com.trippilot.app.moderation

import ch.qos.logback.classic.Level
import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.trippilot.core.error.ModerationUnavailable
import com.trippilot.moderation.api.TextModerationFacade
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.assertions.withClue
import io.kotest.matchers.nulls.shouldBeNull
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * TRIP-157 — 금칙어 사전 로드 IT. 시드(R__) 활성 사전의 jsonb entries 파싱 + 매칭을 실 DB 로 검증.
 */
@SpringBootTest
class ModerationDictionaryIT : AbstractPostgresIntegrationTest() {

    @Autowired lateinit var moderation: TextModerationFacade
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var txManager: PlatformTransactionManager

    /** [entries] 를 활성 사전으로 두고 [block] 을 돈다 — 한 트랜잭션 안에서만 바꾸고 되돌린다(공용 컨테이너의 시드 사전을 건드리지 않는다). */
    private fun withActiveDictionary(entries: String, block: () -> Unit) {
        TransactionTemplate(txManager).executeWithoutResult { status ->
            status.setRollbackOnly()
            jdbc.update("UPDATE banned_word_dictionary SET active = false WHERE active")
            jdbc.update("INSERT INTO banned_word_dictionary (dict_version, entries, active) VALUES ('it-broken', ?::jsonb, true)", entries)
            block()
        }
    }

    @Test
    fun `시드 활성 사전으로 금칙어를 검출한다`() {
        moderation.inspect("깨끗한닉네임").let {
            it.clean shouldBe true
            it.category.shouldBeNull()
        }
        // 시드 금칙어 '비속어예시1' 포함
        moderation.inspect("이건비속어예시1이다").let {
            it.clean shouldBe false
            it.category shouldBe "PROFANITY"
        }
    }

    /**
     * 모양이 깨진 사전(TRIP-1476 계열). 수정 전: Hibernate 적재에서 던져 금칙어 검사를 쓰는 입력이 전부 500.
     * 빈 사전으로 읽으면 모든 입력이 통과한다(fail-open) — 못 읽은 사전은 **미로드와 같이 503** 이어야 한다(INV-B2).
     */
    @Test
    fun `최상위가 배열이 아니거나 항목을 하나도 못 읽는 사전은 503 으로 막는다`() {
        for (entries in listOf("{}", "\"x\"", "null", """["x", 1, {"category":"PROFANITY"}]""")) withClue(entries) {
            withActiveDictionary(entries) {
                shouldThrow<ModerationUnavailable> { moderation.inspect("아무 말") }
            }
        }
        // 대조군 — 정말 빈 사전은 종전대로 빈 사전이다(막지 않는다).
        withActiveDictionary("[]") { moderation.inspect("아무 말").clean shouldBe true }
    }

    @Test
    fun `못 읽는 항목만 빼고 나머지 항목으로 검사한다 — 빠진 개수는 WARN 으로 남긴다`() {
        // 빠진 금칙어는 그 말만 통과시킨다(부분 fail-open) — 막지는 않으니 로그가 유일한 신호다(INV-4).
        val logger = LoggerFactory.getLogger("com.trippilot.moderation.adapter.out.persistence.JpaBannedWordDictionaryRepository") as Logger
        val captured = ListAppender<ILoggingEvent>().apply { start() }
        logger.addAppender(captured)
        try {
            withActiveDictionary("""["x", 1, {"word":{"a":1}}, {"word":"나쁜말","category":7}, {"word":"욕설","category":"PROFANITY"}]""") {
                moderation.inspect("이건나쁜말").let {
                    it.clean shouldBe false
                    it.category shouldBe "UNKNOWN"
                }
                moderation.inspect("욕설이다").category shouldBe "PROFANITY"
                moderation.inspect("괜찮은 말").clean shouldBe true
            }
        } finally {
            logger.detachAppender(captured)
        }
        captured.list.any { it.level == Level.WARN && "skipped=3 of 5" in it.formattedMessage } shouldBe true
    }
}
