package app.hapi.protocol.window

import app.hapi.protocol.wire.OptionalField
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Timeline reading-slice projection and 5 MiB in-memory byte budget — faithful
 * port of `web/src/lib/timelineReading.ts` (commit `f40b8b329`).
 *
 * The scroll surface renders a bounded slice ([OLDER_LOAD_WINDOW_SIZE] rows)
 * while the store buffers contiguous history in memory up to
 * [MAX_BUFFERED_BYTES]. Cold rows are not UI nodes, but still hold heap memory
 * — especially for chats containing large tool outputs. Once buffered history
 * exceeds [MAX_BUFFERED_BYTES], [MessageWindowLogic.boundReadingTimeline]
 * spills the visible reading interval into [PinnedHistory] and trims the live
 * tail to [PAGE_SIZE].
 */

/** Maximum estimated structured UTF-16 byte footprint of buffered timeline rows (5 MiB). */
const val MAX_BUFFERED_BYTES: Int = 5 * 1024 * 1024

/** Visible window slice returned by [readingSlice]. */
data class ReadingSlice(
    val start: Int,
    val end: Int,
    val rows: List<WindowMessage>,
)

/**
 * Estimates the structured in-memory byte footprint of one [WindowMessage],
 * mirroring Web `estimateStructuredBytes` (UTF-16 string bytes + fixed scalar
 * and container overhead), short-circuiting once [cap] is exceeded.
 */
fun estimateRowBytes(row: WindowMessage, cap: Int = MAX_BUFFERED_BYTES + 1): Int {
    var total = 16 // outer WindowMessage/wire object
    val wire = row.wire
    total += 4 + wire.id.length * 2 // "id"
    if (wire.seq != null) total += 6 + 8
    wire.localId?.let { total += 14 + it.length * 2 }
    total += 18 + 8 // "createdAt"
    if (wire.invokedAt is OptionalField.Present) total += 18 + 8
    if (wire.scheduledAt != null) total += 22 + 8
    wire.deliveryState?.let { total += 26 + it.length * 2 }
    if (wire.deliveryPending == true) total += 30 + 8
    if (wire.contentRevision != null) total += 30 + 8
    wire.rowHash?.let { total += 14 + it.length * 2 }
    wire.truncatedContent?.let { meta ->
        total += 32 + 16 + 8
        for (field in meta.fields) {
            total += field.length * 2
            if (total > cap) return total
        }
    }
    row.status?.let { total += 12 + it.wire.length * 2 }
    if (row.steered) total += 14 + 8
    if (total > cap) return total
    total += 14 // "content" key
    total = estimateJsonBytes(wire.content, total, cap, depth = 0)
    return total
}

/** Recursive structured byte estimator for arbitrary [JsonElement] payloads. */
fun estimateJsonElementBytes(element: JsonElement, cap: Int = MAX_BUFFERED_BYTES + 1): Int =
    estimateJsonBytes(element, current = 0, cap = cap, depth = 0)

private fun estimateJsonBytes(element: JsonElement, current: Int, cap: Int, depth: Int): Int {
    if (current > cap || depth > 16) return current
    return when (element) {
        JsonNull -> current
        is JsonPrimitive -> if (element.isString) current + element.content.length * 2 else current + 8
        is JsonArray -> {
            var n = current + 16
            for (item in element) {
                n = estimateJsonBytes(item, n, cap, depth + 1)
                if (n > cap) return n
            }
            n
        }
        is JsonObject -> {
            var n = current + 16
            for ((key, value) in element) {
                n += key.length * 2
                n = estimateJsonBytes(value, n, cap, depth + 1)
                if (n > cap) return n
            }
            n
        }
    }
}

/**
 * Returns `true` when [rows] fits within [maxBytes], or has at most
 * [protectedRows] entries (a single oversized payload never evicts a rendered
 * reading page).
 */
fun fitsTimelineBudget(
    rows: List<WindowMessage>,
    protectedRows: Int = OLDER_LOAD_WINDOW_SIZE,
    maxBytes: Int = MAX_BUFFERED_BYTES,
): Boolean {
    if (rows.size <= protectedRows) return true
    var used = 0L
    val limit = maxBytes.toLong()
    for (row in rows) {
        used += estimateRowBytes(row, maxBytes + 1).toLong()
        if (used > limit) return false
    }
    return true
}

/**
 * Slices [rows] starting at [startId] (or index 0 when absent/unmatched) for
 * up to [windowSize] rows, always preserving pending/queued/sending/failed/
 * deliveryPending/indeterminate rows so the compose and delivery surfaces stay
 * live regardless of scroll position.
 */
fun readingSlice(
    rows: List<WindowMessage>,
    startId: String?,
    windowSize: Int = OLDER_LOAD_WINDOW_SIZE,
): ReadingSlice {
    val rawStart = if (startId != null) rows.indexOfFirst { it.id == startId } else 0
    val start = maxOf(0, rawStart)
    val end = minOf(rows.size, start + windowSize)
    if (start == 0 && end == rows.size) {
        return ReadingSlice(start = start, end = end, rows = rows)
    }
    val visible = ArrayList<WindowMessage>(end - start + 8)
    for (index in rows.indices) {
        val row = rows[index]
        if (index in start until end || isLiveDeliverySurfaceRow(row)) {
            visible.add(row)
        }
    }
    return ReadingSlice(start = start, end = end, rows = visible)
}

private fun isLiveDeliverySurfaceRow(row: WindowMessage): Boolean =
    row.isQueuedForInvocation
        || row.status == MessageStatus.Queued
        || row.status == MessageStatus.Sending
        || row.status == MessageStatus.Failed
        || row.status == MessageStatus.Indeterminate
        || row.deliveryPending
        || row.deliveryUnconfirmed
