package com.trippilot.itinerarygeneration.adapter.out.persistence

import com.trippilot.itinerarygeneration.domain.ShareRow
import com.trippilot.itinerarygeneration.domain.ShareStore
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Repository
import java.util.UUID

/** `trip_share`·`share_view`(V2.97) — 여행당 한 행, 다시 켜면 같은 행의 토큰 해시를 갈아 끼운다. */
@Repository
class SharePersistence(private val jdbc: JdbcTemplate) : ShareStore {

    override fun replace(tripId: UUID, tokenHash: String, destinationLabel: String, regionCode: String?): ShareRow =
        jdbc.queryForObject(
            """
            INSERT INTO trip_share (trip_id, token_hash, destination_label, region_code)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (trip_id) DO UPDATE
              SET token_hash = EXCLUDED.token_hash, destination_label = EXCLUDED.destination_label,
                  region_code = EXCLUDED.region_code, created_at = now()
            RETURNING share_id, trip_id, destination_label, region_code, created_at
            """.trimIndent(),
            ROW, tripId, tokenHash, destinationLabel, regionCode,
        )!!

    override fun delete(tripId: UUID) {
        jdbc.update("DELETE FROM trip_share WHERE trip_id = ?", tripId)
    }

    override fun findByTrip(tripId: UUID): ShareRow? =
        jdbc.query("SELECT share_id, trip_id, destination_label, region_code, created_at FROM trip_share WHERE trip_id = ?", ROW, tripId)
            .firstOrNull()

    override fun findByHash(tokenHash: String): ShareRow? =
        jdbc.query("SELECT share_id, trip_id, destination_label, region_code, created_at FROM trip_share WHERE token_hash = ?", ROW, tokenHash)
            .firstOrNull()

    override fun recordView(shareId: UUID, src: String?, utmSource: String?, utmMedium: String?, utmCampaign: String?) {
        jdbc.update(
            "INSERT INTO share_view (share_id, src, utm_source, utm_medium, utm_campaign) VALUES (?, ?, ?, ?, ?)",
            shareId, src, utmSource, utmMedium, utmCampaign,
        )
    }

    private companion object {
        val ROW = org.springframework.jdbc.core.RowMapper { rs, _ ->
            ShareRow(
                shareId = rs.getObject("share_id", UUID::class.java),
                tripId = rs.getObject("trip_id", UUID::class.java),
                destinationLabel = rs.getString("destination_label"),
                regionCode = rs.getString("region_code"),
                createdAt = rs.getTimestamp("created_at").toInstant(),
            )
        }
    }
}
