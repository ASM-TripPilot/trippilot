package com.trippilot.placedata.adapter.out.persistence

import com.trippilot.placedata.domain.DataStatus
import com.trippilot.placedata.domain.ImageLicense
import com.trippilot.placedata.domain.Poi
import com.trippilot.placedata.domain.PoiCategory
import com.trippilot.placedata.domain.PoiCursor
import com.trippilot.placedata.domain.PoiSearchOrder
import com.trippilot.placedata.domain.PoiRepository
import com.trippilot.placedata.domain.PoiSource
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import java.time.Instant
import java.util.UUID

/** poi(V2.0) 매핑. enum은 문자열(DB CHECK와 동일 값). */
@Entity
@Table(name = "poi")
class PoiEntity(
    @Id @Column(name = "poi_id") var poiId: UUID,
    @Column(name = "name_ko") var nameKo: String,
    @Column(name = "lat") var lat: Double,
    @Column(name = "lng") var lng: Double,
    @Column(name = "category") var category: String,
    @Column(name = "region") var region: String?,
    /** V2.25 — 행정구역 표준코드. region(FK) 참조. 못 정한 행은 null. */
    @Column(name = "region_code") var regionCode: String? = null,
    @Column(name = "opening_hours") var openingHours: String?,
    @Column(name = "data_status") var dataStatus: String,
    @Column(name = "source") var source: String,
    @Column(name = "saved_count") var savedCount: Long,
    @Column(name = "created_at") var createdAt: Instant,
    @Column(name = "updated_at") var updatedAt: Instant,
    @Column(name = "image_url") var imageUrl: String? = null,
    /** V2.87 — CDN 썸네일. 배치가 채우고 Poi.refreshed 가 원본이 바뀌면 비운다. */
    @Column(name = "image_thumb_url") var imageThumbUrl: String? = null,
    /** V2.88 — 사진의 공공누리 유형(TYPE1·TYPE3). 모르면 null. */
    @Column(name = "image_license") var imageLicense: String? = null,
    // text[] 매핑은 preference_set(V1.5) 선례와 동일 — 컨버터 없이 Hibernate 네이티브 배열.
    @JdbcTypeCode(SqlTypes.ARRAY)
    @Column(name = "tags") var tags: Array<String> = emptyArray(),
    /** V2.23 — 출처 원본 식별자. 수동 등록분은 null. (source, source_ref) 부분 유니크. */
    @Column(name = "source_ref") var sourceRef: String? = null,
    /** V2.58 — 지번·도로명 주소(TRIP-1062). 미확보 null. */
    @Column(name = "address") var address: String? = null,
)

interface PoiJpaRepository : JpaRepository<PoiEntity, UUID> {
    /**
     * ACTIVE만(INV-U1-01) + 선택 카테고리·이름검색, **지점 이후**부터 상한만큼.
     *
     * ## null 대신 빈 값을 센티넬로 쓴다
     * `:q` 를 null 로 두고 `concat('%', :q, '%')` 를 태우면 드라이버가 타입을 못 정해
     * `operator does not exist: character varying ~~ bytea` 로 **500** 이 난다(실측, `/regions`).
     * 빈 문자열이면 `'%%'` 가 되어 "안 걸렀다"와 같은 뜻이 되므로 분기가 필요 없다.
     * 커서도 같다 — 빈 이름·0 UUID 는 모든 행보다 앞이라 "처음부터"가 된다.
     *
     * ## 정렬과 커서 비교는 **같은 기준**이어야 한다
     * 둘 다 DB 가 한다. 한쪽이라도 앱으로 넘어오면 콜레이션과 코드포인트 순서가 갈려
     * 커서가 가리키는 지점이 정렬 순서와 어긋나고, 행이 중복·누락된다.
     */
    // 정렬 = (관련도, 법인 접두를 뗀 이름 | seed 가 있으면 md5(seed || poi_id), id) — TRIP-1003 (A) · TRIP-1570. 식은 도메인 `PoiSearchOrder` 와
    // **같아야 한다**(커서는 그쪽이 만든다). JPQL 엔 regexp 가 없어 네이티브다. 조각은 파일 끝 상수(SEARCH_*)로 모았다 — 아래 여섯 쿼리가
    // 같은 정렬·커서 식을 쓰고, 다른 것은 거르는 조건뿐이다(TRIP-1843).
    //
    // 왜 여섯인가(TRIP-1843): 인덱스를 타려면 조건 모양이 고정돼야 한다. 검색어 조건을 `(짧으면 통과 or 바이그램)` 처럼 한 문장에
    // 섞으면 서버 준비문(generic plan)에서 플래너가 인덱스를 못 쓴다. 그래서 어댑터가 (검색어 바이그램 여부) × (지역 없음·시도·시군구)로 고른다.
    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_NAME + SEARCH_PAGE)
    fun findActive(
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_BIGRAM + SEARCH_NAME + SEARCH_PAGE)
    fun findActiveByBigrams(
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    /**
     * 지역 코드로 거른다(TRIP-503) — 시도(2자리)는 [findActiveInSido], 시군구(5자리)는 여기. `26` → 부산 전체, `26440` → 강서구만.
     *
     * 이름(`p.region`)으로 거르지 않는 이유: 시군구명은 **유일하지 않다**. `동구` 는 대전·대구·광주·부산에
     * 모두 있어 이름으로 거르면 네 도시가 한 목록에 섞인다(실측 118건). 광역명(`부산`)은 적재분에
     * 거의 없어 8건만 잡혔다(코드 기준 149건). 코드가 유일하고 접두사로 롤업까지 된다 —
     * 숙소(`StayEntity.findByRegionPrefix`)가 같은 방식이다.
     *
     * 종전 `substring(region_code, 1, :len) in (:codes)` 는 길이가 매개변수라 어떤 인덱스도 못 탔다(TRIP-1843).
     * 시군구는 코드 전체가 같아야 하므로 등호 — 기존 ix_poi_region_active(V2.25)를 탄다.
     */
    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_SIGUNGU + SEARCH_NAME + SEARCH_PAGE)
    fun findActiveInSigungu(
        @Param("codes") codes: Collection<String>,
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_SIGUNGU + SEARCH_BIGRAM + SEARCH_NAME + SEARCH_PAGE)
    fun findActiveInSigunguByBigrams(
        @Param("codes") codes: Collection<String>,
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    /** 시도(2자리 접두) — 표현식 인덱스 ix_poi_active_sido(V2.95)를 탄다. 식이 인덱스와 글자까지 같아야 한다(`left(region_code, 2)`). */
    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_SIDO + SEARCH_NAME + SEARCH_PAGE)
    fun findActiveInSido(
        @Param("codes") codes: Collection<String>,
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    @Query(nativeQuery = true, value = SEARCH_SELECT + SEARCH_SIDO + SEARCH_BIGRAM + SEARCH_NAME + SEARCH_PAGE)
    fun findActiveInSidoByBigrams(
        @Param("codes") codes: Collection<String>,
        @Param("category") category: String?,
        @Param("q") q: String,
        @Param("afterRank") afterRank: Int,
        @Param("afterKey") afterKey: String,
        @Param("afterId") afterId: UUID,
        @Param("limit") limit: Int,
        @Param("seed") seed: String,
    ): List<PoiEntity>

    @Query(
        "select p from PoiEntity p where p.dataStatus = 'ACTIVE' " +
            "and p.lat between :latMin and :latMax and p.lng between :lngMin and :lngMax",
    )
    fun findActiveInBounds(
        @Param("latMin") latMin: Double, @Param("latMax") latMax: Double,
        @Param("lngMin") lngMin: Double, @Param("lngMax") lngMax: Double,
    ): List<PoiEntity>

    fun findByPoiIdInAndDataStatus(poiIds: Collection<UUID>, dataStatus: String): List<PoiEntity>

    fun findByPoiIdIn(poiIds: Collection<UUID>): List<PoiEntity>

    /** 멱등 판정용 — 같은 출처의 원본 식별자로 이미 아는 행을 찾는다. 상태 무관(폐업분도 다시 안 만든다). */
    fun findBySourceAndSourceRefIn(source: String, sourceRefs: Collection<String>): List<PoiEntity>

    /** 미포함 정리의 대조 대상 — `(sourceRef, poiId)` 만 읽는다(행 전체를 올리지 않는다). */
    @Query(
        "select p.sourceRef, p.poiId from PoiEntity p " +
            "where p.source = :source and p.dataStatus = 'ACTIVE' and p.sourceRef is not null",
    )
    fun findActiveRefsBySource(@Param("source") source: String): List<Array<Any>>

    /** ACTIVE 인 것만 LOST 로(미포함 정리) — 영향 행 수 반환. 서비스 트랜잭션 안에서는 참여(REQUIRED)한다. */
    @Transactional
    @Modifying
    @Query(
        "update PoiEntity p set p.dataStatus = 'LOST', p.updatedAt = :now " +
            "where p.poiId in :ids and p.dataStatus = 'ACTIVE'",
    )
    fun closeActive(@Param("ids") ids: Collection<UUID>, @Param("now") now: Instant): Int

    /**
     * 지역 커버리지 집계(TRIP-359) — ACTIVE 만 센다(INV-U1-01). **찾은 지역 코드 안에서만** 센다.
     *
     * 코드별로 한 번에 모아 온 뒤 시도 롤업은 앱에서 접두사로 접는다([coverageOf]).
     * 지역마다 상관 서브쿼리를 돌리면 300행짜리 목록 한 번에 300번 센다.
     *
     * 종전엔 검색 결과와 상관없이 ACTIVE POI 전체(운영 14.7만)를 매번 셌다 — `/regions?q=홍천` 한 건에도.
     * 부하 시험에서 가장 느린 경로였다(p95 1,347 ms). 시도는 접두(V2.95 `ix_poi_active_sido`), 시군구는 등호
     * (V2.25 `ix_poi_region_active`)라 둘 다 인덱스를 탄다. 길이를 매개변수로 받지 않는 이유는 PoiEntity 의
     * 장소 검색 쿼리와 같다 — `substring(…, :len)` 은 인덱스를 못 탄다.
     */
    @Query(
        nativeQuery = true,
        value = "select p.region_code, count(*) from poi p where p.data_status = 'ACTIVE' " +
            "and left(p.region_code, 2) in (:sidos) group by p.region_code",
    )
    fun countActiveInSidos(@Param("sidos") sidos: Collection<String>): List<Array<Any>>

    @Query(
        nativeQuery = true,
        value = "select p.region_code, count(*) from poi p where p.data_status = 'ACTIVE' " +
            "and p.region_code in (:codes) group by p.region_code",
    )
    fun countActiveInSigungus(@Param("codes") codes: Collection<String>): List<Array<Any>>
}

@Component
class PoiRepositoryAdapter(
    private val jpa: PoiJpaRepository,
) : PoiRepository {

    override fun saveAll(pois: List<Poi>): List<Poi> {
        jpa.saveAll(pois.map { it.toEntity() })
        return pois
    }

    override fun findById(poiId: UUID): Poi? = jpa.findById(poiId).orElse(null)?.toDomain()

    /**
     * **정렬·커서 비교를 DB 한 곳에서만 한다.** 코드별로 나눠 조회하고 앱에서 합쳐 정렬하면 정렬
     * 구현이 둘이 되는데, 그 둘은 같지 않았다 — DB 는 콜레이션(`en_US.utf8`)을, JVM 은 코드포인트
     * 순서를 쓴다. 그러면 커서가 가리키는 지점이 정렬과 어긋나 행이 중복·누락된다.
     * (로컬·CI 의 alpine 은 musl 이라 로케일이 사실상 C 로 동작해 **이 차이가 안 드러난다** —
     * glibc 이미지나 관리형 DB 에서만 갈린다. 그래서 테스트로 잡히지 않는 종류다.)
     * TRIP-1843 부터 정렬 키에 `collate "C"`(코드포인트)를 건다 — BMP 안에서는 JVM(UTF-16) 비교와 같은 순서가 되고(보조평면 글자는
     * 둘이 갈린다), en_US 비교가 한글에서 느려
     * 첫 장 정렬이 스캔보다 비쌌던 것(실측 27 ms / 1,985행)도 함께 푼다. en_US 는 한글을 가나다순으로 놓지도 않았다
     * (공원집 → 소공원 → 가야공원).
     *
     * 한 이름이 가리키는 코드는 대개 같은 층이다(`동구` → 26170·27140). 하지만 **층이 섞이는 이름이 있다** —
     * `제주` 는 시도 별칭(50)이자 제주시 별칭(50110)이라 둘 다 온다(운영 14일 1,412회, TRIP-1723).
     * 50110 은 접두 50 안에 이미 들어 있으므로 [dropCoveredCodes] 로 빼면 한 쿼리가 되고, 정렬·커서도
     * DB 한 곳에 남는다. 덮이지 않는 혼합(다른 시도의 시군구 + 시도)만 아래 병합 경로로 간다.
     * 길이로 묶는 이유는, 시도(접두)와 시군구(등호)가 다른 쿼리이기 때문이다.
     */
    override fun findActive(
        regionCodes: List<String>,
        category: PoiCategory?,
        query: String,
        after: PoiCursor?,
        limit: Int,
        seed: String?,
    ): List<Poi> {
        // 빈 문자열 = 이름순(위 KDoc 의 센티넬 규칙 — null 바인드는 타입 추론 500). 서비스가 빈 seed 를 거절하므로 겹치지 않는다.
        val s = seed ?: ""
        // (-1, "") 은 모든 행보다 앞 — "처음부터". rank 최소값이 0 이라 -1 이 안전한 바닥이다.
        val rank = after?.rank ?: -1
        val key = after?.sortKey ?: ""
        val id = after?.poiId ?: FIRST_ID
        val c = category?.name
        val bigrams = usesBigrams(query)
        fun page(len: Int, codes: List<String>): List<PoiEntity> = when {
            len == SIDO_LENGTH && bigrams -> jpa.findActiveInSidoByBigrams(codes, c, query, rank, key, id, limit, s)
            len == SIDO_LENGTH -> jpa.findActiveInSido(codes, c, query, rank, key, id, limit, s)
            len == SIGUNGU_LENGTH && bigrams -> jpa.findActiveInSigunguByBigrams(codes, c, query, rank, key, id, limit, s)
            len == SIGUNGU_LENGTH -> jpa.findActiveInSigungu(codes, c, query, rank, key, id, limit, s)
            // 카탈로그 코드는 2·5자리뿐이다(region.region_code FK · regionCode 정규식). 다른 길이가 오면 등호 쿼리가 조용히 다른 지역을 잡는다.
            else -> error("지역 코드는 2자리 또는 5자리여야 합니다: 길이 $len")
        }
        if (regionCodes.isEmpty()) {
            val rows = if (bigrams) jpa.findActiveByBigrams(c, query, rank, key, id, limit, s)
            else jpa.findActive(c, query, rank, key, id, limit, s)
            return rows.map { it.toDomain() }
        }
        val byLength = dropCoveredCodes(regionCodes).groupBy { it.length }
        if (byLength.size == 1) {
            val (len, codes) = byLength.entries.single()
            return page(len, codes).map { it.toDomain() }
        }
        // 덮이지 않는 혼합만 남았다 — 현재 카탈로그에는 없다. 생기면 병합 정렬을 앱이 맡는다(도메인과 같은 식, 위 KDoc 의
        // 콜레이션 차이가 커서를 어긋낼 수 있다) — 로그로 드러낸다.
        log.warn("지역 코드 길이가 섞였습니다 — 병합 정렬을 앱에서 수행합니다. codes={}", regionCodes)
        return byLength.entries
            .flatMap { (len, codes) -> page(len, codes) }
            .distinctBy { it.poiId }
            .map { it.toDomain() }
            .sortedWith(compareBy({ PoiSearchOrder.rank(query, it.nameKo) }, { PoiSearchOrder.key(it.nameKo, it.poiId, seed) }, { it.poiId }))
            .take(limit)
    }

    override fun findActiveInBounds(latMin: Double, latMax: Double, lngMin: Double, lngMax: Double): List<Poi> =
        jpa.findActiveInBounds(latMin, latMax, lngMin, lngMax).map { it.toDomain() }

    override fun findActiveByIds(poiIds: List<UUID>): List<Poi> =
        if (poiIds.isEmpty()) emptyList() else jpa.findByPoiIdInAndDataStatus(poiIds, DataStatus.ACTIVE.name).map { it.toDomain() }

    override fun findByIds(poiIds: List<UUID>): List<Poi> =
        if (poiIds.isEmpty()) emptyList() else jpa.findByPoiIdIn(poiIds).map { it.toDomain() }

    // 공유본 한 문서가 6만 9천 건을 넘어 한 문장의 바인드 한도(65,535)를 넘겼다 — closeActive 처럼 나눠 읽는다.
    override fun findBySourceRefs(source: PoiSource, sourceRefs: Collection<String>): Map<String, Poi> =
        sourceRefs.chunked(IN_CHUNK)
            .flatMap { jpa.findBySourceAndSourceRefIn(source.name, it) }
            // sourceRef 가 null 인 행은 애초에 조회되지 않지만, 키가 null 이면 맵이 깨지므로 명시적으로 거른다.
            .mapNotNull { e -> e.sourceRef?.let { it to e.toDomain() } }
            .toMap()

    override fun findActiveSourceRefs(source: PoiSource): Map<String, UUID> =
        jpa.findActiveRefsBySource(source.name).associate { (ref, id) -> ref as String to id as UUID }

    // PostgreSQL JDBC 는 한 문장에 바인드 변수를 32,767개까지만 싣는다 — 출처 전량 정리도 그 아래로 나눠 보낸다.
    override fun closeActive(poiIds: Collection<UUID>, now: Instant): Int =
        poiIds.chunked(IN_CHUNK).sumOf { jpa.closeActive(it, now) }

    private fun Poi.toEntity() = PoiEntity(
        poiId = poiId, nameKo = nameKo, lat = lat, lng = lng, category = category.name, region = region,
        regionCode = regionCode,
        openingHours = openingHours, dataStatus = dataStatus.name, source = source.name,
        savedCount = savedCount, createdAt = createdAt, updatedAt = updatedAt,
        imageUrl = imageUrl, tags = tags.toTypedArray(), sourceRef = sourceRef, address = address,
        imageThumbUrl = imageThumbUrl, imageLicense = imageLicense?.name,
    )

    private fun PoiEntity.toDomain() = Poi.reconstitute(
        poiId = poiId, nameKo = nameKo, lat = lat, lng = lng, category = PoiCategory.valueOf(category), region = region,
        regionCode = regionCode,
        openingHours = openingHours, dataStatus = DataStatus.valueOf(dataStatus), source = PoiSource.valueOf(source),
        savedCount = savedCount, createdAt = createdAt, updatedAt = updatedAt,
        imageUrl = imageUrl, tags = tags.toList(), sourceRef = sourceRef, address = address,
        imageThumbUrl = imageThumbUrl, imageLicense = imageLicense?.let(ImageLicense::valueOf),
    )

    private companion object {
        private val log = LoggerFactory.getLogger("com.trippilot.placedata.poi")

        /** 모든 UUID 보다 앞 — 커서 없음을 값으로 표현한다(분기 대신). */
        private val FIRST_ID: UUID = UUID(0L, 0L)

        private const val IN_CHUNK = 1_000
    }

}

/**
 * 바이그램 인덱스(V2.95)로 좁혀도 되는 검색어인가(TRIP-1843) — 2글자 이상이고 LIKE 메타문자가 없어야 한다.
 * 1글자는 조각이 없고(빈 배열 @> 은 전부 참이라 인덱스 전체를 훑는다), `%`·`_`·`\` 는 like 에서 와일드카드·이스케이프로
 * 읽혀(검색어를 이스케이프하지 않는다) 글자 그대로의 조각과 뜻이 달라진다 — 그때는 종전 쿼리(전체 스캔)로 같은 결과를 낸다.
 */
internal fun usesBigrams(query: String): Boolean =
    // 글자 수는 코드포인트로 센다 — 이모지·확장 한자 한 글자는 UTF-16 으로 2라 DB 쪽 조각이 빈 배열이 된다.
    query.codePointCount(0, query.length) >= 2 && query.none { it == '%' || it == '_' || it == '\\' }

private const val SIDO_LENGTH = 2
private const val SIGUNGU_LENGTH = 5

// ── 탐색 목록 네이티브 쿼리 조각(TRIP-1843) — 정렬·커서 식은 도메인 PoiSearchOrder 와 같아야 한다 ──
private const val SEARCH_SELECT =
    "select p.* from poi p where p.data_status = 'ACTIVE' and (:category is null or p.category = :category) "
private const val SEARCH_BIGRAM = "and poi_name_bigrams(p.name_ko) @> poi_name_bigrams(:q) "
private const val SEARCH_SIDO = "and left(p.region_code, 2) in (:codes) "
private const val SEARCH_SIGUNGU = "and p.region_code in (:codes) "
private const val SEARCH_NAME = "and lower(p.name_ko) like lower('%' || :q || '%') escape '\\' "
private const val SEARCH_RANK =
    "(case when :q = '' then 0 when lower(p.name_ko) = lower(:q) then 0 when lower(p.name_ko) like lower(:q) || '%' escape '\\' then 1 else 2 end)"
private const val SEARCH_KEY =
    "(case when :seed = '' then coalesce(nullif(regexp_replace(p.name_ko, '^\\s*(\\([^)]*\\)|（[^）]*）|[㈜㈔㈗㈐])\\s*', ''), ''), p.name_ko) else md5(:seed || cast(p.poi_id as text)) end) collate \"C\""
private const val SEARCH_PAGE =
    "and ($SEARCH_RANK, $SEARCH_KEY, p.poi_id) > (:afterRank, :afterKey, :afterId) order by $SEARCH_RANK, $SEARCH_KEY, p.poi_id limit :limit"

/**
 * 더 짧은 코드가 접두로 덮는 코드를 뺀다(TRIP-1723). 조회가 시도 `left(region_code, 2) in (codes)` —
 * 곧 "region_code 가 그 코드로 시작한다"라서, `50110` 으로 잡히는 행은 전부 `50` 으로도 잡힌다. 빼도 합집합이 같다.
 */
internal fun dropCoveredCodes(codes: List<String>): List<String> {
    val distinct = codes.distinct()
    return distinct.filterNot { c -> distinct.any { it.length < c.length && c.startsWith(it) } }
}
