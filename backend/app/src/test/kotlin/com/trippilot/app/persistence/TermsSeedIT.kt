package com.trippilot.app.persistence

import com.trippilot.testsupport.AbstractPostgresIntegrationTest
import com.trippilot.testsupport.PostgresSupport
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.ints.shouldBeGreaterThan
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import java.sql.Connection
import java.sql.DriverManager
import java.sql.SQLException

/**
 * 약관 시드 재발 잠금(TRIP-1004). "약관 본문이 전부 플레이스홀더" 가 실화면 QA 에서 **두 회차 연속**
 * 발견됐다(2026-09-25 #028 → 09-26 #003) — 시드는 고쳐도 이런 게이트가 없으면 또 조용히 돌아온다.
 *
 * R__ 시드는 체크섬이 바뀔 때 재실행되므로, 이 IT 는 "커밋된 시드가 실제로 본문을 심는다"를
 * 마이그레이션 직후 DB 에서 직접 확인한다.
 */
@SpringBootTest
class TermsSeedIT : AbstractPostgresIntegrationTest() {

    @Autowired private lateinit var jdbc: JdbcTemplate

    @Test
    fun `약관 6종 전부 실본문이 심겨 있다 - 플레이스홀더 0건`() {
        val required = setOf(
            "TERMS_OF_SERVICE", "PRIVACY_POLICY", "LOCATION_TERMS",
            "MARKETING", "GPS_RECORDING", "PERSONALIZATION",
        )
        // 판이 여럿이어도(처리방침 1.0·1.1) 모든 판을 본다 — 개정판에만 메모가 섞여 나가는 것도 막는다.
        val rows = jdbc.queryForList("SELECT terms_type, version, body FROM terms_version")
            .map { Triple(it["terms_type"] as String, it["version"] as String, it["body"] as String) }

        rows.map { it.first }.toSet() shouldBe required
        rows.forEach { (kind, version, body) ->
            val type = "$kind $version"
            // "[플레이스홀더]" 가 본문 어디에도 없어야 한다 — 접두가 아니라 전체를 훑는다(부분 방치 차단).
            body.contains("플레이스홀더") shouldBe false
            // 법무 검토용 "코드 대조표"(INV-3·TRIP-249 같은 개발 용어)가 이용자 화면에 실려 나간 적이 있다(QA 2026-10-03).
            withClue(type) { body.contains("초안 검토용") shouldBe false }
            // 개발용 메모(코드명 인용줄·"초안 vX.Y" 제목)가 설정>약관 화면에 그대로 보인 적이 있다(TRIP-1213).
            withClue(type) { body.contains("terms_type") shouldBe false }
            withClue(type) { body.contains("(초안 v") shouldBe false }
            // 실본문 하한 — 한 줄짜리 대체 문구로 게이트를 속이지 못하게. 가장 짧은 본문(광고성 수신 동의, 약 400자)도 이보다 길다 — 검토용 대조표를 뺀 뒤 500 에서 내렸다.
            withClue(type) { body.length shouldBeGreaterThan 300 }
        }
    }

    /**
     * md 정본 ↔ 시드 발효본 동기 게이트. 길이·플레이스홀더 검사는 **둘이 갈라지는 것**을 못 잡는다 —
     * 실화가 있다: #776 이 시드를 실은 다음 날 #767 이 md 에만 클릭 기록 행을 추가해, 발효본이
     * 클릭 수집을 고지하지 않는 채로 사흘 갔다(2026-10-02 발견). 수집 항목처럼 표로 적히는 내용이
     * 가장 잘 갈라지므로, **md 본문(검토용 절 이전)의 표 행 전부가 시드 본문에 그대로 있어야 한다.**
     */
    @Test
    fun `시드 발효본은 md 정본의 표 행을 전부 담는다 - 한쪽만 고치면 깨진다`() {
        val files = mapOf(
            "privacy-policy.md" to "PRIVACY_POLICY",
            "location-terms.md" to "LOCATION_TERMS",
            "terms-of-service.md" to "TERMS_OF_SERVICE",
            "gps-recording-consent.md" to "GPS_RECORDING",
            "marketing-consent.md" to "MARKETING",
            "personalization-consent.md" to "PERSONALIZATION",
        )
        // md 는 최신 판(시행 예정 포함)의 정본이다 — 타입별 시행일이 가장 늦은 판과 비교한다(처리방침 1.1, 2026-11).
        val seeded = jdbc.queryForList(
            "SELECT DISTINCT ON (terms_type) terms_type, body FROM terms_version ORDER BY terms_type, effective_at DESC",
        ).associate { it["terms_type"] as String to it["body"] as String }

        files.forEach { (file, type) ->
            val md = repoFile("backend/docs/legal/$file").readText()
                .substringBefore("[초안 검토용") // 대조표 절은 시드에 싣지 않는 것이 변환 규칙이다
            val tableRows = md.lines()
                .map(String::trim)
                .filter { it.startsWith("|") }
                // 구분선(|---|)과 머리행 장식은 내용이 아니다
                .filterNot { row -> row.all { it == '|' || it == '-' || it == ':' || it.isWhitespace() } }
            val body = seeded.getValue(type)
            tableRows.forEach { row ->
                withClue("$file 의 표 행이 시드($type)에 없다 — md 를 고쳤으면 시드도 고쳐라: $row") {
                    body.contains(row) shouldBe true
                }
            }
        }
    }

    /**
     * 시행된 판 동결. 시드가 `DO UPDATE` 로 본문을 덮던 때는 누가 1.0·1.1 문구를 고치면 배포 때 사용자가 동의한 본문이
     * 조용히 바뀌었다. 지금은 시행된 판이 다르면 시드 자체가 실패한다 — Flyway 가 멈추고 앱이 안 떠 배포가 되돌아간다.
     * 커밋된 시드 원문을 한 군데만 고쳐 **이미 시드가 심긴 이 DB 에 다시 실행**한다(배포 때 R__ 재적용과 같은 자리).
     * 트랜잭션은 롤백하므로 공유 컨테이너는 그대로다.
     */
    @Test
    fun `시행된 판의 본문을 고친 시드는 실패한다 - 동의한 본문이 배포로 조용히 바뀌지 않는다`() {
        val failure = shouldThrow<SQLException> { replaySeed(edited(seedSql(), "TERMS_OF_SERVICE", "1.0")) }
        failure.message shouldContain "$REFUSED: TERMS_OF_SERVICE 1.0 —"
    }

    @Test
    fun `시행된 판의 시행일을 옮긴 시드도 실패한다 - 어느 판이 언제 현행이었는지가 바뀐다`() {
        val failure = shouldThrow<SQLException> { replaySeed(moved(seedSql(), "TERMS_OF_SERVICE", "1.0", "2026-02-01 00:00:00+00")) }
        failure.message shouldContain "$REFUSED: TERMS_OF_SERVICE 1.0 —"
    }

    // 아래 둘은 처리방침 1.2 를 "시행 전 판"으로 세운다 — 실제 시행일(2027-01-26)이 지나도 시험의 전제가 안 바뀌게,
    // DB 행과 시드 양쪽의 시행일을 먼 미래로 옮겨 둔 뒤 잰다.

    @Test
    fun `시행 전 판은 시드로 고칠 수 있다`() {
        val body = replaySeed(edited(notYetEffective(seedSql()), "PRIVACY_POLICY", "1.2"), before = NOT_YET_EFFECTIVE) { conn ->
            conn.createStatement().use { st ->
                st.executeQuery("SELECT body FROM terms_version WHERE terms_type = 'PRIVACY_POLICY' AND version = '1.2'")
                    .use { rs -> rs.next(); rs.getString(1) }
            }
        }
        body shouldContain EDIT_MARK
    }

    @Test
    fun `시행 전 판의 시행일을 지금 이전으로 당긴 시드는 실패한다 - 공고 없이 소급 시행된다`() {
        val failure = shouldThrow<SQLException> {
            replaySeed(moved(seedSql(), "PRIVACY_POLICY", "1.2", "2026-02-01 00:00:00+00"), before = NOT_YET_EFFECTIVE)
        }
        failure.message shouldContain "$REFUSED: PRIVACY_POLICY 1.2 —"
    }

    @Test
    fun `판이 이미 있는 종류에 지난 시행일로 새 판을 넣은 시드는 실패한다 - 공고 없이 소급 시행된다`() {
        // 빈 DB 의 첫 시드는 같은 모양(지난 시행일의 새 판)이라도 통과해야 한다 — 그쪽은 모든 IT 의 컨텍스트 기동이 본다.
        val head = "INSERT INTO terms_seed (terms_type, version, body, effective_at, reconsent_required) VALUES\n"
        val sql = seedSql()
        check(head in sql) { "시드의 INSERT 머리가 바뀌었다 — 시험을 다시 맞출 것" }
        val added = sql.replace(head, head + "  ('PRIVACY_POLICY', '9.9', \$body\$소급 시험\$body\$, TIMESTAMPTZ '2026-02-01 00:00:00+00', false),\n")
        val failure = shouldThrow<SQLException> { replaySeed(added) }
        failure.message shouldContain "$REFUSED: PRIVACY_POLICY 9.9 —"
    }

    @Test
    fun `시드를 그대로 다시 돌리면 통과하고 담아 둔 표는 남지 않는다 - 배포마다 R__ 가 다시 돌아도 멈추지 않는다`() {
        // 자동 커밋으로 돌리다 중간에 멈춘 찌꺼기 표가 있어도 같다.
        val left = replaySeed(seedSql(), before = "CREATE TABLE terms_seed (leftover int)") { conn ->
            conn.createStatement().use { st ->
                st.executeQuery("SELECT to_regclass('app.terms_seed') IS NULL").use { rs -> rs.next(); rs.getBoolean(1) }
            }
        }
        left shouldBe true
    }

    private fun seedSql(): String =
        checkNotNull(javaClass.getResource("/db/migration/R__seed_reference_data.sql")).readText()

    /** `(type, version)` 판 본문 끝에 한 줄을 덧붙인 시드. */
    private fun edited(sql: String, type: String, version: String): String {
        val end = sql.indexOf("\$body\$,", rowStart(sql, type, version))
        return sql.substring(0, end) + EDIT_MARK + sql.substring(end)
    }

    /** `(type, version)` 판의 시행일을 [at] 으로 바꾼 시드. */
    private fun moved(sql: String, type: String, version: String, at: String): String {
        val from = sql.indexOf(EFFECTIVE_AT, rowStart(sql, type, version)) + EFFECTIVE_AT.length
        return sql.substring(0, from) + at + sql.substring(sql.indexOf('\'', from))
    }

    private fun notYetEffective(sql: String) = moved(sql, "PRIVACY_POLICY", "1.2", FAR_FUTURE)

    private fun rowStart(sql: String, type: String, version: String): Int =
        sql.indexOf("('$type', '$version', \$body\$").also { check(it >= 0) { "$type $version 판을 시드에서 못 찾았다 — 시드 형식이 바뀌었으면 시험을 다시 맞출 것" } }

    /** 시드를 소유자(마이그레이션 계정)로 한 트랜잭션에서 실행하고 [after] 로 결과를 본 뒤 **롤백**한다. */
    private fun <T> replaySeed(sql: String, before: String? = null, after: (Connection) -> T): T =
        DriverManager.getConnection(PostgresSupport.container.jdbcUrl, "app_migrate", "app_migrate").use { conn ->
            conn.autoCommit = false
            try {
                conn.createStatement().use { st ->
                    st.execute("SET search_path = app")
                    before?.let(st::execute)
                    st.execute(sql)
                }
                after(conn)
            } finally {
                conn.rollback()
            }
        }

    private fun replaySeed(sql: String, before: String? = null) = replaySeed(sql, before) { }

    /**
     * 리포 안 파일 — 실행 cwd 에 매이지 않게 위로 올라가며 찾는다.
     * `Paths.get("..", …)` 상대경로는 cwd 가정이 깨지는 순간 조용히 깨진다 —
     * 선례(`SeedDemoScriptIT.repoFile` · `StalePoiMigrationTest.repoRoot`)와 같은 형태로 맞췄다.
     */
    private fun repoFile(relative: String): java.io.File {
        var dir: java.io.File? = java.io.File(System.getProperty("user.dir"))
        while (dir != null) {
            val candidate = java.io.File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        error("파일을 찾지 못했습니다: $relative")
    }

    private fun withClue(clue: String, block: () -> Unit) = io.kotest.assertions.withClue(clue, block)

    private companion object {
        const val EDIT_MARK = "\n(시드 재적용 시험용 수정)"
        const val EFFECTIVE_AT = "\$body\$, TIMESTAMPTZ '"
        const val REFUSED = "약관 시드가 시행된 판을 고치거나 지금 이전 시행일을 새로 매깁니다"
        const val FAR_FUTURE = "2999-01-01 00:00:00+00"
        const val NOT_YET_EFFECTIVE =
            "UPDATE terms_version SET effective_at = TIMESTAMPTZ '$FAR_FUTURE' WHERE terms_type = 'PRIVACY_POLICY' AND version = '1.2'"
    }
}
