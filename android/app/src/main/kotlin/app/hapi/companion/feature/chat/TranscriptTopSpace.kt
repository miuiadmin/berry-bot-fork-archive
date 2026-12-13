package app.hapi.companion.feature.chat

import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue

/** Layout-only bookkeeping for the header and notice space above a positive-order transcript. */
internal class TranscriptTopSpace {
    private var measuredHeightPx = 0
    private var measuredViewportHeightPx = 0
    var pendingPx by mutableIntStateOf(0)

    fun measure(heightPx: Int, preserveReader: Boolean): Int {
        val delta = headerGrowthCompensation(measuredHeightPx, heightPx, followsTail = !preserveReader).toInt()
        measuredHeightPx = heightPx
        return delta
    }

    /** True when the transcript viewport shrank since the previous measure pass. */
    fun measureViewportShrink(viewportHeightPx: Int): Boolean {
        val previous = measuredViewportHeightPx
        measuredViewportHeightPx = viewportHeightPx
        return previous > 0 && viewportHeightPx > 0 && viewportHeightPx < previous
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
