package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TimelineScrollModelTest {

    @Test
    fun `constants match Web timelineScrollModel defaults`() {
        assertEquals(200f, HISTORY_PRELOAD_MARGIN_PX)
        assertEquals(900f, MAX_PRELOAD_MARGIN_PX)
        assertEquals(350f, DEFAULT_PAGE_LATENCY_MS)
        assertEquals(2, SHORT_WINDOW_AUTO_PAGE_MAX)
        assertEquals(50f, MIN_COVERAGE_PROGRESS_PX)
        assertEquals(800L, FORWARD_PAGE_RETRY_INTERVAL_MS)
        assertEquals(1f, READING_ANCHOR_COMPENSATE_MIN_PX)
        assertEquals(4f, READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS)
    }

    @Test
    fun `ReadingAnchorTracker returns null before any sample is recorded`() {
        val tracker = ReadingAnchorTracker()
        assertNull(tracker.anchorId)
        assertNull(tracker.compensationDeltaPx(100f, 40f, viewportHeightPx = 600))
    }

    @Test
    fun `ReadingAnchorTracker compensates growth and shrinkage above the reading row`() {
        val tracker = ReadingAnchorTracker()
        tracker.sample(anchorId = "row-8", anchorTopPx = 120f, scrollTopPx = 900f)
        assertEquals("row-8", tracker.anchorId)
        // Image / code block above finished loading: row shifted 300px down while scrollTop stayed at 900.
        assertEquals(300f, tracker.compensationDeltaPx(900f, 420f, viewportHeightPx = 600))

        tracker.sample(anchorId = "row-8", anchorTopPx = 420f, scrollTopPx = 900f)
        // Content above collapsed: negative compensation delta.
        assertEquals(-300f, tracker.compensationDeltaPx(900f, 120f, viewportHeightPx = 600))
    }

    @Test
    fun `ReadingAnchorTracker never fights a reader who scrolled since sampling`() {
        val tracker = ReadingAnchorTracker()
        tracker.sample(anchorId = "row-8", anchorTopPx = 120f, scrollTopPx = 900f)
        assertNull(tracker.compensationDeltaPx(currentScrollTopPx = 650f, currentAnchorTopPx = 420f, viewportHeightPx = 600))
    }

    @Test
    fun `ReadingAnchorTracker ignores sub-pixel noise, different row id, and window replacement drift`() {
        val tracker = ReadingAnchorTracker()
        tracker.sample(anchorId = "row-8", anchorTopPx = 120f, scrollTopPx = 900f)

        // Sub-pixel noise (< 1px)
        assertNull(tracker.compensationDeltaPx(900f, 120.4f, viewportHeightPx = 600))
        // Different row id
        assertNull(tracker.compensationDeltaPx(900f, 420f, viewportHeightPx = 600, currentAnchorId = "row-9"))
        // Drift > 4 viewports (600 * 4 = 2400) -> window replaced, do not compensate
        assertNull(tracker.compensationDeltaPx(900f, 2_600f, viewportHeightPx = 600))
        // Exact boundary (2400px) is still admissible
        assertEquals(2_400f, tracker.compensationDeltaPx(900f, 2_520f, viewportHeightPx = 600))
    }

    @Test
    fun `ReadingAnchorTracker clears on null sample and reset`() {
        val tracker = ReadingAnchorTracker()
        tracker.sample("row-8", 120f, 900f)
        tracker.sample(null, 0f, 900f)
        assertNull(tracker.anchorId)
        assertNull(tracker.compensationDeltaPx(900f, 300f, 600))

        tracker.sample("row-9", 10f, 50f)
        tracker.reset()
        assertNull(tracker.anchorId)
        assertNull(tracker.currentSample)
    }

    @Test
    fun `UpwardVelocityTracker measures upward motion and returns zero for downward or stale motion`() {
        val tracker = UpwardVelocityTracker()
        tracker.push(1000f, 0L)
        tracker.push(700f, 100L)
        tracker.push(400f, 200L)
        assertEquals(3f, tracker.upwardVelocityPxPerMs(200L))

        // Downward motion -> 0
        tracker.reset()
        tracker.push(400f, 0L)
        tracker.push(700f, 200L)
        assertEquals(0f, tracker.upwardVelocityPxPerMs(200L))

        // Stale samples (> 320ms old) -> 0
        tracker.reset()
        tracker.push(1000f, 0L)
        tracker.push(400f, 50L)
        assertEquals(0f, tracker.upwardVelocityPxPerMs(10_000L))

        // Zero dt -> 0
        tracker.reset()
        tracker.push(1000f, 100L)
        tracker.push(600f, 100L)
        assertEquals(0f, tracker.upwardVelocityPxPerMs(100L))
    }

    @Test
    fun `UpwardVelocityTracker respects 320ms window and 24-sample cap`() {
        val tracker = UpwardVelocityTracker()
        // Old fast upward movement outside the 320ms window
        tracker.push(5000f, 0L)
        tracker.push(2000f, 100L)
        // Recent slower movement inside the 320ms window: 1 px/ms
        for (i in 0 until 30) {
            val t = 1_000L + i * 10L
            tracker.push(1_000f - i * 10f, t)
        }
        val velocity = tracker.upwardVelocityPxPerMs(1_290L)
        assertEquals(1f, velocity, 0.001f)
    }

    @Test
    fun `nextLatencyEma clamps samples and blends with 0_7 and 0_3 weights`() {
        assertEquals(260f, nextLatencyEma(350f, 50f), 0.001f)
        assertEquals(260f, nextLatencyEma(350f, 10f), 0.001f)
        assertEquals(1_745f, nextLatencyEma(350f, 60_000f), 0.001f)
        assertEquals(350f, nextLatencyEma(350f, Float.NaN), 0.001f)
        assertEquals(365f, nextLatencyEma(0f, 400f), 0.001f)
    }

    @Test
    fun `predictivePreloadMarginPx scales with velocity and latency and clamps to viewport and max caps`() {
        // Zero / invalid velocity or latency returns base margin
        assertEquals(HISTORY_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(0f, DEFAULT_PAGE_LATENCY_MS, 800))
        assertEquals(HISTORY_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(2f, 0f, 800))
        assertEquals(HISTORY_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(Float.NaN, 300f, 800))

        // 2 px/ms * 300 ms = 600 px (within 900 and 1.5 * 800 = 1200)
        assertEquals(600f, predictivePreloadMarginPx(2f, 300f, 800))

        // Capped by MAX_PRELOAD_MARGIN_PX (900) when viewport * 1.5 > 900
        assertEquals(MAX_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(6f, 300f, 800))

        // Capped by viewportHeightPx * 1.5f when smaller than MAX_PRELOAD_MARGIN_PX (400 * 1.5 = 600)
        assertEquals(600f, predictivePreloadMarginPx(6f, 300f, 400))

        // Slow scroll stays at base margin
        assertEquals(HISTORY_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(0.2f, 300f, 800))

        // Degenerate tiny viewport never throws and honors base margin
        assertEquals(HISTORY_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(5f, 300f, 100))
        assertEquals(MAX_PRELOAD_MARGIN_PX, predictivePreloadMarginPx(5f, 300f, 0))
    }

    @Test
    fun `ShortWindowAutoPageBudget limits short-window auto-loads and resets on non-short`() {
        val budget = ShortWindowAutoPageBudget()
        assertEquals(SHORT_WINDOW_AUTO_PAGE_MAX, budget.pagesLeft)
        assertTrue(budget.tryConsume(isShortWindow = true))
        assertTrue(budget.tryConsume(isShortWindow = true))
        assertFalse(budget.tryConsume(isShortWindow = true))
        assertEquals(0, budget.pagesLeft)

        // Never consumes when not short
        assertFalse(budget.tryConsume(isShortWindow = false))

        // Still-short does NOT re-arm
        budget.resetIfNonShort(isShortWindow = true)
        assertEquals(0, budget.pagesLeft)

        // Becoming non-short re-arms full budget
        budget.resetIfNonShort(isShortWindow = false)
        assertEquals(SHORT_WINDOW_AUTO_PAGE_MAX, budget.pagesLeft)
        assertTrue(budget.tryConsume(isShortWindow = true))

        budget.reset()
        assertEquals(SHORT_WINDOW_AUTO_PAGE_MAX, budget.pagesLeft)
    }

    @Test
    fun `forwardPageRequestAllowed allows first and progressing requests and throttles no-progress retries`() {
        // First request (lastVersion == null)
        assertTrue(
            forwardPageRequestAllowed(
                historyVersion = 5L,
                lastVersion = null,
                lastRequestedAtMs = 0L,
                nowMs = 1_000L,
            ),
        )
        // New historyVersion applied -> immediate allow
        assertTrue(
            forwardPageRequestAllowed(
                historyVersion = 6L,
                lastVersion = 5L,
                lastRequestedAtMs = 1_000L,
                nowMs = 1_050L,
            ),
        )
        // Same version before retry interval -> blocked
        assertFalse(
            forwardPageRequestAllowed(
                historyVersion = 5L,
                lastVersion = 5L,
                lastRequestedAtMs = 1_000L,
                nowMs = 1_000L + FORWARD_PAGE_RETRY_INTERVAL_MS - 1L,
            ),
        )
        // Same version at retry interval -> allowed
        assertTrue(
            forwardPageRequestAllowed(
                historyVersion = 5L,
                lastVersion = 5L,
                lastRequestedAtMs = 1_000L,
                nowMs = 1_000L + FORWARD_PAGE_RETRY_INTERVAL_MS,
            ),
        )
        // In-flight loading blocks even if version changed
        assertFalse(
            forwardPageRequestAllowed(
                historyVersion = 6L,
                lastVersion = 5L,
                lastRequestedAtMs = 0L,
                nowMs = 10_000L,
                loading = true,
            ),
        )
    }
}
