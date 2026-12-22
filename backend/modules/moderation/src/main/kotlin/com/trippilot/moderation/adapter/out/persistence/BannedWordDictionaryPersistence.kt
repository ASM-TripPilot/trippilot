package com.trippilot.moderation.adapter.out.persistence

import com.trippilot.moderation.domain.BannedWord
import com.trippilot.moderation.domain.BannedWordDictionary
import com.trippilot.moderation.domain.BannedWordDictionaryRepository
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.ColumnTransformer
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.slf4j.LoggerFactory
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Repository
import java.time.Instant

/**
 * banned_word_dictionary 매핑(V1.6). entries 는 jsonb [{word,category}].
 * Map 리스트로 매핑 — Hibernate FormatMapper 로 도메인 타입 직접 역직렬화는 설정 의존이라 회피
 * (location_legal_log 와 동일 방식). 도메인 [BannedWord] 변환은 포트 구현에서 방어적으로 수행.
 */
@Entity
@Table(name = "banned_word_dictionary")
class BannedWordDictionaryJpaEntity(
    @Id
    @Column(name = "dict_version")
    var dictVersion: String,

    // 원소는 `Any?` 로 받는다 — `Map<String, String>` 이면 객체가 아닌 원소·문자열이 아닌 값 하나로 Hibernate 가 적재에서 던져
    // 검사 전체가 500 이 된다. 최상위가 배열이 아니면(스칼라·객체·jsonb null) 읽는 SQL 에서 NULL 로 바꾼다 — 아래에서 '못 읽은 사전'으로 막는다.
    @JdbcTypeCode(SqlTypes.JSON)
    @ColumnTransformer(read = "CASE WHEN jsonb_typeof(entries) = 'array' THEN entries END")
    @Column(name = "entries")
    var entries: List<Any?>?,

    @Column(name = "deployed_at")
    var deployedAt: Instant,

    @Column(name = "active")
    var active: Boolean,
)

interface BannedWordDictionaryJpaRepository : JpaRepository<BannedWordDictionaryJpaEntity, String> {
    fun findFirstByActiveTrue(): BannedWordDictionaryJpaEntity?
}

/** BannedWordDictionaryRepository 포트의 JPA 구현. */
@Repository
class JpaBannedWordDictionaryRepository(
    private val jpa: BannedWordDictionaryJpaRepository,
) : BannedWordDictionaryRepository {
    override fun findActive(): BannedWordDictionary? {
        val entity = jpa.findFirstByActiveTrue() ?: return null
        val raw = entity.entries
        // 방어적 매핑 — 객체가 아니거나 word 가 없거나 공백인 항목은 스킵(매칭 불가), category 누락은 UNKNOWN.
        // 손상 항목이 500(NoSuchElementException) 나지 않게 한다.
        val entries = raw.orEmpty().mapNotNull { row ->
            val m = row as? Map<*, *> ?: return@mapNotNull null
            val word = (m["word"] as? String)?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            BannedWord(word, m["category"] as? String ?: "UNKNOWN")
        }
        // 사전을 아예 못 읽었거나(최상위가 배열이 아님) 항목이 있는데 하나도 못 읽었으면 **없는 사전**이다. 빈 사전으로 읽으면
        // 모든 입력이 통과한다(fail-open) — 미로드와 같이 null 을 돌려 서비스가 503 으로 막게 한다(INV-B2).
        if (raw == null || (raw.isNotEmpty() && entries.isEmpty())) {
            log.error("moderation.dictionary unreadable version={} — 검사를 막는다(503)", entity.dictVersion)
            return null
        }
        // 일부만 깨졌으면 그 금칙어만 조용히 빠진다(부분 fail-open) — 막지는 않되 침묵하지 않는다(INV-4).
        if (entries.size < raw.size) {
            log.warn("moderation.dictionary skipped={} of {} version={} — 깨진 항목은 검사에서 빠진다", raw.size - entries.size, raw.size, entity.dictVersion)
        }
        return BannedWordDictionary(version = entity.dictVersion, entries = entries, active = entity.active)
    }

    private companion object {
        private val log = LoggerFactory.getLogger(JpaBannedWordDictionaryRepository::class.java)
    }
}
