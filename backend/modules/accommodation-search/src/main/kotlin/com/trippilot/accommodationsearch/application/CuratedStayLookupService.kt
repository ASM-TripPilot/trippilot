package com.trippilot.accommodationsearch.application

import com.trippilot.accommodationsearch.api.CuratedStayFacade
import com.trippilot.accommodationsearch.api.CuratedStayView
import com.trippilot.accommodationsearch.domain.CuratedStayPort
import org.springframework.stereotype.Service

@Service
class CuratedStayLookupService(private val curated: CuratedStayPort) : CuratedStayFacade {
    override fun byRegionCode(regionCode: String?): List<CuratedStayView> =
        regionCode?.let(curated::byRegionCode).orEmpty().map {
            CuratedStayView(it.rank, "${it.key().externalSource}:${it.key().externalId}", it.name, it.address, it.imageUrl)
        }
}
