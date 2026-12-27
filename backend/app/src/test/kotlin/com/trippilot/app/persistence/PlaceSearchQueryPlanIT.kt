package com.trippilot.app.persistence

import com.trippilot.placedata.adapter.out.persistence.PoiJpaRepository
import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import com.trippilot.testsupport.PostgresSupport
import io.kotest.matchers.string.shouldContain
import io.kotest.matchers.string.shouldNotContain
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.jpa.repository.Query
import java.sql.DriverManager

/**
 * 장소 검색·지역 커버리지 쿼리가 **인덱스를 탈 수 있는 모양**인지 지킨다(TRIP-1843 · TRIP-1848).
 *
 * 결과가 같은지만 보는 테스트는, 누가 조건을 `substring(region_code, 1, :len)` 이나 앞 와일드카드 like 만으로 되돌려도 초록이다 —
 * 그러면 요청마다 장소 전체를 다시 훑는다(운영 p95 569 → 181 ms 로 줄인 바로 그것). 그래서 **앱이 쓰는 쿼리 글자 그대로**
 * (`@Query` 를 리플렉션으로 꺼낸다) 실제 DB 의 계획을 본다.
 *
 * - **인덱스 이름이 아니라 `Index Cond`·`Recheck Cond` 를 본다**: 작은 DB 에서 순차 스캔을 끄면 플래너가 아무 인덱스나 통째로 훑는
 *   대체 경로(조건은 Filter)를 고른다 — 이름만 보면 그것도 통과한다. 의도한 조건이 인덱스 조건으로 걸렸는지가 "탈 수 있는 모양"의 증거다
 * - **대상 인덱스 하나만 남긴다**: poi 의 부분 인덱스는 전부 `WHERE ACTIVE` 라, 순차 스캔을 끄면 플래너가 상관없는 인덱스를
 *   통째로 훑는 길을 고르기도 한다(실측). 그래서 트랜잭션 안에서 나머지 인덱스를 지우고(합성 장소 6천 건 + ANALYZE 로 규모도 맞춘다)
 *   계획을 받은 뒤 **롤백**한다. 데이터·인덱스·통계(pg_statistic)는 돌아오지만 ANALYZE 가 제자리 갱신하는 `pg_class` 행 수 추정치와
 *   죽은 튜플은 남는다(PG16 실측) — 그래서 롤백 뒤 커밋 연결로 ANALYZE 를 한 번 더 돌려 추정치를 되돌린다. 결과 값엔 영향이 없고
 *   계획에만 영향이다. 테스트는 한 JVM 에서 순서대로 돈다(maxParallelForks = 1).
 *   재는 건 속도가 아니라 모양이다
 * - **일반 계획(generic plan)으로** 본다: JDBC 는 같은 문장을 다섯 번 넘게 부르면 서버 준비문으로 바꾸고, 그때는 값을 모르는
 *   계획을 쓴다. 조건을 `(짧으면 통과 or 바이그램)` 처럼 섞으면 그 계획에서 인덱스를 못 쓴다(쿼리를 여섯으로 나눈 이유)
 */
@SpringBootTest
class PlaceSearchQueryPlanIT : AbstractPostgresIntegrationTest() {

    private fun sqlOf(method: String): String =
        PoiJpaRepository::class.java.methods.single { it.name == method }.getAnnotation(Query::class.java).value

    /** 이름 붙은 매개변수의 타입과 시험 값. `(:codes)` 는 원소 하나로 본다(Hibernate 는 원소 수만큼 펼친다). */
    private val params = linkedMapOf(
        "category" to ("varchar" to "NULL"),
        "q" to ("text" to "'카페'"),
        "afterRank" to ("int" to "-1"),
        "afterKey" to ("text" to "''"),
        "afterId" to ("uuid" to "'00000000-0000-0000-0000-000000000000'"),
        "limit" to ("int" to "21"),
        "seed" to ("text" to "''"),
        "codes" to ("varchar" to "'26440'"),
        "sidos" to ("varchar" to "'26'"),
    )

    /**
     * 앱 쿼리를 준비문으로 만들어 일반 계획을 받는다. 인덱스를 지우려면 소유자(마이그레이션 계정)여야 해서 앱 연결이 아니라
     * 별도 연결로 한 트랜잭션 안에서 넣기·인덱스 정리·계획을 하고 **롤백**한다.
     */
    private fun genericPlan(
        method: String,
        keepIndex: String,
        overrides: Map<String, String> = emptyMap(),
        rewrite: (String) -> String = { it },
    ): String {
        var sql = rewrite(sqlOf(method))
        val used = Regex(":([a-zA-Z]+)").findAll(sql).map { it.groupValues[1] }.distinct().filter { it in params }.toList()
        used.forEachIndexed { i, name -> sql = sql.replace(Regex(":$name\\b"), "\\$${i + 1}") }
        val types = used.joinToString(",") { params.getValue(it).first }
        val values = used.joinToString(",") { overrides[it] ?: params.getValue(it).second }
        val c = PostgresSupport.container
        return DriverManager.getConnection(c.jdbcUrl, "app_migrate", "app_migrate").use { conn ->
            conn.autoCommit = false
            try {
                conn.createStatement().use { st ->
                    st.execute("SET search_path = app")
                    // 실제 규모(수천 건 · 여러 지역 · 이름 다양)의 통계
                    st.execute(
                        """
                        INSERT INTO poi (poi_id, name_ko, lat, lng, category, region, region_code, data_status, source, saved_count)
                        SELECT gen_random_uuid(), '계획시험' || i || (CASE WHEN i % 97 = 0 THEN ' 카페' ELSE '' END), 37.5, 127.0, '명소', '시험',
                               (SELECT region_code FROM region ORDER BY region_code OFFSET (i % (SELECT count(*) FROM region)) LIMIT 1),
                               'ACTIVE', 'MANUAL', 0
                        FROM generate_series(1, 6000) AS i
                        """.trimIndent(),
                    )
                    // 잠금 대기를 무한이 아니라 실패로 끝낸다(어딘가 트랜잭션을 연 채 쉬는 연결이 poi 를 쥐고 있으면 DROP INDEX 가 끝없이 기다린다)
                    st.execute("SET LOCAL lock_timeout = '5s'")
                    // 제약이 아닌 poi 인덱스 중 대상 하나만 남긴다(PK·유일 제약 인덱스는 조건 컬럼과 무관하다)
                    val others = st.executeQuery(
                        """
                        SELECT indexname FROM pg_indexes
                        WHERE schemaname = 'app' AND tablename = 'poi' AND indexname <> '$keepIndex'
                          AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE conrelid = 'app.poi'::regclass)
                        """.trimIndent(),
                    ).use { rs -> generateSequence { if (rs.next()) rs.getString(1) else null }.toList() }
                    others.forEach { st.execute("DROP INDEX \"$it\"") }
                    st.execute("ANALYZE poi")
                    st.execute("SET LOCAL enable_seqscan = off")
                    // Index Only Scan 은 끈다 — 시군구 집계는 그 길도 탈 수 있는데, 같은 인덱스 조건을 캐스트 없이(`region_code = ($1)::text`)
                    // 찍어 아래 글자 대조를 벗어난다. 플래너가 그 길을 고르는지는 가시성 맵에 달렸고, 가시성 맵은 앞서 돈 IT 들이 남긴
                    // 죽은 튜플을 autovacuum 이 치운 뒤에야 찬다 — 그래서 전체 빌드에서만 가끔 빨갰다(CI 2026-12-23·24, 실측: 6만 건을 넣고 지운
                    // 뒤 표 끝을 못 자르게 둔 채 VACUUM 하면 두 단언 모두 결정적으로 빨강 — 6천 건으로는 재현 안 됨). 조건이 인덱스 조건인지는 어느 스캔이든 같다.
                    st.execute("SET LOCAL enable_indexonlyscan = off")
                    st.execute("SET LOCAL plan_cache_mode = force_generic_plan")
                    st.execute("PREPARE plan_guard($types) AS $sql")
                    st.executeQuery("EXPLAIN EXECUTE plan_guard($values)").use { rs ->
                        generateSequence { if (rs.next()) rs.getString(1) else null }.joinToString("\n")
                    }
                }
            } finally {
                // 롤백 뒤 남은 행 수 추정치를 실제 값으로 되돌린다. 정리가 실패해도(연결 끊김 등) 삼킨다 — 앞선 예외(진짜 원인)를 가리지 않게.
                runCatching {
                    conn.rollback()
                    conn.autoCommit = true
                    conn.createStatement().use { it.execute("ANALYZE app.poi") }
                }
            }
        }
    }

    private val BIGRAM_INDEX = "ix_poi_active_name_bigram" // V2.95
    private val SIDO_INDEX = "ix_poi_active_sido" // V2.95
    private val SIGUNGU_INDEX = "ix_poi_region_active" // V2.25
    private val BIGRAM_COND = "poi_name_bigrams((name_ko)::text) @>"
    private val SIDO_COND = "\"left\"((region_code)::text, 2)" // PostgreSQL 은 계획에 left 를 따옴표로 찍는다
    private val SIGUNGU_COND = "Index Cond: ((region_code)::text ="

    /** 계획에서 인덱스·비트맵 조건 줄만(Filter 줄은 뺀다) — 조건이 Filter 에만 있으면 인덱스로 좁히지 못한 것이다. */
    private fun indexConds(plan: String) = plan.lines().filter { "Index Cond" in it || "Recheck Cond" in it }.joinToString("\n")

    @Test
    fun `2글자 이상 장소 검색은 전국·시도·시군구 모두 바이그램 조건으로 인덱스를 좁힌다`() {
        listOf("findActiveByBigrams", "findActiveInSidoByBigrams", "findActiveInSigunguByBigrams").forEach { m ->
            indexConds(genericPlan(m, BIGRAM_INDEX)) shouldContain BIGRAM_COND
        }
    }

    @Test
    fun `지역 목록(검색어 없음)은 시도 접두·시군구 등호가 인덱스 조건으로 걸린다`() {
        indexConds(genericPlan("findActiveInSido", SIDO_INDEX, mapOf("q" to "''"))) shouldContain SIDO_COND
        indexConds(genericPlan("findActiveInSigungu", SIGUNGU_INDEX, mapOf("q" to "''"))) shouldContain SIGUNGU_COND
    }

    @Test
    fun `지역 커버리지 집계는 찾은 코드 조건으로 인덱스를 좁힌다`() {
        indexConds(genericPlan("countActiveInSidos", SIDO_INDEX)) shouldContain SIDO_COND
        indexConds(genericPlan("countActiveInSigungus", SIGUNGU_INDEX)) shouldContain SIGUNGU_COND
    }

    /** 코드가 여럿이면 Hibernate 가 `in ($1, $2, …)` 로 펼치고 PG 는 `= ANY(ARRAY[…])` 로 계획한다 — 그 모양도 인덱스 조건이어야 한다. */
    @Test
    fun `찾은 지역 코드가 여럿이어도 같은 인덱스 조건으로 좁힌다`() {
        fun twoOf(sql: String, param: String, extra: String): String {
            check("($param)" in sql) { "프로덕션 쿼리의 ($param) 글자가 바뀌었다 — 시험을 다시 맞출 것" }
            return sql.replace("($param)", "($param, '$extra')")
        }
        val sido = indexConds(genericPlan("countActiveInSidos", SIDO_INDEX) { twoOf(it, ":sidos", "11") })
        sido shouldContain SIDO_COND
        sido shouldContain "= ANY"
        indexConds(genericPlan("countActiveInSigungus", SIGUNGU_INDEX) { twoOf(it, ":codes", "11110") }) shouldContain "region_code)::text = ANY"
    }

    /**
     * 대조군 — 이 장치가 **퇴보를 실제로 잡는지**. 시도 조건을 예전 모양(`substring(region_code, 1, 2)`)으로 되돌리면
     * 인덱스 조건에서 사라져야 한다. 이게 통과(=조건이 남음)하면 위 단언들이 공허하다는 뜻이다.
     */
    @Test
    fun `대조군 - 시도 조건을 예전 substring 모양으로 되돌리면 인덱스 조건에서 사라진다`() {
        val regressed = indexConds(
            genericPlan("countActiveInSidos", SIDO_INDEX) { it.replace("left(p.region_code, 2)", "substring(p.region_code, 1, 2)") },
        )
        regressed shouldNotContain SIDO_COND
        regressed shouldNotContain "substring"
    }

    /** 대조군 — 시군구 등호를 식(`substring`)으로 감싸면 인덱스 조건에서 사라진다. 위 SIGUNGU_COND 단언이 공허하지 않다는 증거. */
    @Test
    fun `대조군 - 시군구 조건을 substring 으로 감싸면 인덱스 조건에서 사라진다`() {
        val eq = "p.region_code in (:codes)"
        val regressed = indexConds(
            genericPlan("countActiveInSigungus", SIGUNGU_INDEX) {
                check(eq in it) { "프로덕션 시군구 조건 글자가 바뀌었다 — 대조군을 다시 맞출 것" }
                it.replace(eq, "substring(p.region_code, 1, 5) in (:codes)")
            },
        )
        regressed shouldNotContain SIGUNGU_COND
        regressed shouldNotContain "substring"
    }

    /** 대조군 — 바이그램을 `(짧으면 통과 or 바이그램)` 으로 섞으면 일반 계획에서 인덱스로 좁히지 못한다(쿼리를 여섯으로 나눈 이유). */
    @Test
    fun `대조군 - 바이그램 조건을 짧은 검색어 통과와 or 로 섞으면 인덱스 조건에서 사라진다`() {
        val bigram = "poi_name_bigrams(p.name_ko) @> poi_name_bigrams(:q)"
        val regressed = indexConds(
            genericPlan("findActiveByBigrams", BIGRAM_INDEX) {
                check(bigram in it) { "프로덕션 바이그램 조건 글자가 바뀌었다 — 대조군을 다시 맞출 것" }
                it.replace(bigram, "(char_length(:q) < 2 or $bigram)")
            },
        )
        regressed shouldNotContain BIGRAM_COND
    }
}
