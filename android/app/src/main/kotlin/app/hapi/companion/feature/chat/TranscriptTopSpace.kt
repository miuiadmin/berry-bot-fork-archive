package app.hapi.companion.feature.chat

import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue

/** Layout-only bookkeeping for the header and notice space above a positive-order transcript. */
internal class TranscriptTopSpace {
    private var measuredHeightPx = 0
    var pendingPx by mutableIntStateOf(0)

    fun measure(heightPx: Int, preserveReader: Boolean): Int {
        val delta = headerGrowthCompensation(measuredHeightPx, heightPx, followsTail = !preserveReader).toInt()
        measuredHeightPx = heightPx
        return delta
    }

    fun afterMeasure(delta: Int, before: LazyListLayoutInfo, after: LazyListLayoutInfo, atBottom: Boolean) {
        // An expanding viewport can itself scroll the list backwards by backfilling
        // at its end. Remove that shift from the requested correction, so notice
        // dismissal does not backfill the same pixels a second time.
        val alreadyApplied = if (delta < 0 && atBottom) {
            before.visibleItemsInfo.firstNotNullOfOrNull { old ->
                after.visibleItemsInfo.firstOrNull { it.key == old.key }?.let { new -> new.offset - old.offset }
            }?.coerceIn(0, -delta) ?: 0
        } else 0
        pendingPx += delta + alreadyApplied
    }
}
