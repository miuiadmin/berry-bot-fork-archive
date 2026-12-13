package app.hapi.companion.feature.chat

import kotlin.math.abs

/**
 * Pure scroll/anchor models for the chat timeline viewport (port of Web
 * `timelineScrollModel.ts`, V3 Web M3 / `f40b8b329`).
 *
 * Framework-free and Compose-free so every reading-position and predictive-preload
 * invariant can be unit-tested directly on the JVM:
 * - [ReadingAnchorTracker]: keeps the row the user is reading at a fixed viewport
 *   offset while content above it resizes asynchronously (syntax highlighting,
 *   images, math, tool groups folding open).
 * - [UpwardVelocityTracker] + [predictivePreloadMarginPx] + [nextLatencyEma]:
 *   how far ahead of the top edge an older page should be requested based on
 *   measured upward scroll velocity and page-load latency EMA.
 * - [ShortWindowAutoPageBudget] / [forwardPageRequestAllowed]: bounded and
 *   de-duplicated demand for automatic page fills.
 */

/** Minimum |px| a reading-anchor drift must reach before compensating. */
const val READING_ANCHOR_COMPENSATE_MIN_PX: Float = 1f

/** Drift larger than this many viewport heights is a replaced window, not layout churn. */
const val READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS: Float = 4f

/** Base preload margin (the previous fixed trigger distance). */
const val HISTORY_PRELOAD_MARGIN_PX: Float = 200f

/** Cap for the predictive preload margin: roughly one screen. */
const val MAX_PRELOAD_MARGIN_PX: Float = 900f

/** First latency estimate before any older page has been measured. */
const val DEFAULT_PAGE_LATENCY_MS: Float = 350f

/** New upward progress required before an auto-paused coverage run may continue. */
const val MIN_COVERAGE_PROGRESS_PX: Float = 50f

/** Auto pages a short window may fill beyond the first one (V3: at most 2 extra pages). */
const val SHORT_WINDOW_AUTO_PAGE_MAX: Int = 2

/** Minimum spacing between forward-page requests that made no progress. */
const val FORWARD_PAGE_RETRY_INTERVAL_MS: Long = 800L

/** Recorded snapshot of the row currently being read and its viewport offset. */
data class ReadingAnchorSample(
    val anchorId: String,
    val anchorTopPx: Float,
    val scrollTopPx: Float,
)

/**
 * Holds the last reading anchor (the row the reader is looking at, and its
 * offset from the viewport top) together with the scrollTop it was captured at.
 * [compensationDeltaPx] distinguishes "content above resized" (compensate) from
 * "the user scrolled" (adopt the new position, never fight the reader).
 */
class ReadingAnchorTracker {
    private var recorded: ReadingAnchorSample? = null

    /** The row currently pinned, or `null` while the tail is being followed. */
    val anchorId: String?
        get() = recorded?.anchorId

    /** The full recorded sample, or `null` when cleared. */
    val currentSample: ReadingAnchorSample?
        get() = recorded

    /**
     * Record the reading anchor row [anchorId], its viewport-relative top offset
     * [anchorTopPx], and the viewport [scrollTopPx] at capture time. Passing
     * `null` for [anchorId] clears the anchor (e.g. tail following).
     */
    fun sample(anchorId: String?, anchorTopPx: Float, scrollTopPx: Float) {
        if (anchorId == null || !anchorTopPx.isFinite() || !scrollTopPx.isFinite()) {
            recorded = null
            return
        }
        recorded = ReadingAnchorSample(
            anchorId = anchorId,
            anchorTopPx = anchorTopPx,
            scrollTopPx = scrollTopPx,
        )
    }

    fun reset() {
        recorded = null
    }

    /**
     * Returns the scrollTop delta (px) that restores the recorded anchor to its
     * recorded viewport offset, or `null` when compensation must not occur:
     * - no recorded anchor,
     * - [currentAnchorId] (when supplied) does not match the recorded [anchorId],
     * - [currentScrollTopPx] changed since [sample] (user or programmatic scroll),
     * - |drift| < [READING_ANCHOR_COMPENSATE_MIN_PX] (sub-pixel noise), or
     * - |drift| > `max(1, viewportHeightPx) * READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS`
     *   (window replacement, not layout churn).
     */
    fun compensationDeltaPx(
        currentScrollTopPx: Float,
        currentAnchorTopPx: Float,
        viewportHeightPx: Int,
        currentAnchorId: String? = recorded?.anchorId,
    ): Float? {
        val prev = recorded ?: return null
        if (currentAnchorId == null || currentAnchorId != prev.anchorId) return null
        if (!currentScrollTopPx.isFinite() || !currentAnchorTopPx.isFinite()) return null
        if (currentScrollTopPx != prev.scrollTopPx) return null
        val delta = currentAnchorTopPx - prev.anchorTopPx
        val absDelta = abs(delta)
        if (absDelta < READING_ANCHOR_COMPENSATE_MIN_PX) return null
        val maxDrift = maxOf(1, viewportHeightPx) * READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS
        if (absDelta > maxDrift) return null
        return delta
    }
}

/** Tracks recent `scrollTop` samples to estimate upward scroll velocity in px/ms. */
class UpwardVelocityTracker(
    private val windowMs: Long = DEFAULT_WINDOW_MS,
    private val maxSamples: Int = DEFAULT_MAX_SAMPLES,
) {
    private data class Sample(val scrollTopPx: Float, val atMs: Long)

    private val samples = ArrayDeque<Sample>(maxSamples)

    fun push(scrollTopPx: Float, atMs: Long) {
        if (!scrollTopPx.isFinite()) return
        samples.addLast(Sample(scrollTopPx, atMs))
        while (samples.size > maxSamples) {
            samples.removeFirst()
        }
        val cutoff = atMs - windowMs
        while (samples.size > 2 && samples.first().atMs < cutoff) {
            samples.removeFirst()
        }
    }

    /** Positive px/ms while the reader is moving up (decreasing scrollTop), else `0f`. */
    fun upwardVelocityPxPerMs(nowMs: Long): Float {
        val recent = samples.filter { nowMs - it.atMs <= windowMs }
        if (recent.size < 2) return 0f
        val first = recent.first()
        val last = recent.last()
        val dt = last.atMs - first.atMs
        if (dt <= 0L) return 0f
        val velocity = (first.scrollTopPx - last.scrollTopPx) / dt.toFloat()
        return if (velocity > 0f && velocity.isFinite()) velocity else 0f
    }

    fun reset() {
        samples.clear()
    }

    companion object {
        const val DEFAULT_WINDOW_MS: Long = 320L
        const val DEFAULT_MAX_SAMPLES: Int = 24
    }
}

/** Exponential moving average of older-page request latency, clamped to `[50f, 5_000f]`. */
fun nextLatencyEma(previousMs: Float, sampleMs: Float): Float {
    val previous = if (previousMs.isFinite() && previousMs > 0f) previousMs else DEFAULT_PAGE_LATENCY_MS
    val rawSample = if (sampleMs.isFinite()) sampleMs else previous
    val clamped = rawSample.coerceIn(50f, 5_000f)
    return 0.7f * previous + 0.3f * clamped
}

/**
 * Predictive distance ahead of the top edge at which an older page should be
 * requested: at least [baseMarginPx] ([HISTORY_PRELOAD_MARGIN_PX]), growing with
 * `upwardVelocityPxPerMs * latencyEmaMs`, and capped at
 * `min(maxMarginPx, viewportHeightPx * 1.5f)` (floored at [baseMarginPx] for
 * degenerate tiny viewports).
 */
fun predictivePreloadMarginPx(
    upwardVelocityPxPerMs: Float,
    latencyEmaMs: Float,
    viewportHeightPx: Int,
    baseMarginPx: Float = HISTORY_PRELOAD_MARGIN_PX,
    maxMarginPx: Float = MAX_PRELOAD_MARGIN_PX,
): Float {
    val viewportCap = if (viewportHeightPx > 0) {
        minOf(maxMarginPx, viewportHeightPx * 1.5f)
    } else {
        maxMarginPx
    }
    val upperBound = maxOf(baseMarginPx, viewportCap)
    if (
        !upwardVelocityPxPerMs.isFinite() || upwardVelocityPxPerMs <= 0f ||
        !latencyEmaMs.isFinite() || latencyEmaMs <= 0f
    ) {
        return baseMarginPx
    }
    val predicted = upwardVelocityPxPerMs * latencyEmaMs
    return predicted.coerceIn(baseMarginPx, upperBound)
}

/**
 * Bounded auto-page budget for short windows (content shorter than viewport):
 * allows up to [maxPages] automatic fills while short, and re-arms once the
 * window becomes non-short.
 */
class ShortWindowAutoPageBudget(
    private val maxPages: Int = SHORT_WINDOW_AUTO_PAGE_MAX,
) {
    private var remaining: Int = maxPages.coerceAtLeast(0)

    val pagesLeft: Int
        get() = remaining

    fun canAutoLoad(isShortWindow: Boolean): Boolean =
        isShortWindow && remaining > 0

    /** Consumes one page from the budget if [isShortWindow] is true and budget remains. */
    fun tryConsume(isShortWindow: Boolean): Boolean {
        if (!isShortWindow || remaining <= 0) return false
        remaining -= 1
        return true
    }

    /** Re-arms the budget once the window is no longer short. */
    fun resetIfNonShort(isShortWindow: Boolean) {
        if (!isShortWindow) reset()
    }

    fun reset() {
        remaining = maxPages.coerceAtLeast(0)
    }
}

/**
 * Forward-page demand de-duplication: allows the first request (`lastVersion == null`)
 * and any request after a page applied (`historyVersion != lastVersion`), while
 * throttling no-progress retries to [retryIntervalMs] and blocking while [loading].
 */
fun forwardPageRequestAllowed(
    historyVersion: Long,
    lastVersion: Long?,
    lastRequestedAtMs: Long,
    nowMs: Long,
    retryIntervalMs: Long = FORWARD_PAGE_RETRY_INTERVAL_MS,
    loading: Boolean = false,
): Boolean {
    if (loading) return false
    if (lastVersion == null) return true
    if (historyVersion != lastVersion) return true
    return nowMs - lastRequestedAtMs >= retryIntervalMs
}
