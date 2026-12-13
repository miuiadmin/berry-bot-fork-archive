package app.hapi.companion.feature.sessions

import android.view.View
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.hapi.companion.specimens.pixelsOf
import app.hapi.companion.ui.components.LocalReducedMotion
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensDark
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SessionSummary
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class SessionRowPressHighlightTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var view: View

    private class TestOwner : LifecycleOwner {
        val registry = LifecycleRegistry(this)
        override val lifecycle: Lifecycle get() = registry
    }

    private fun row(
        id: String,
        title: String,
        active: Boolean = true,
        pinned: Boolean = false,
    ) = SessionRowUi(
        summary = SessionSummary(id = id, active = active, pinned = pinned.takeIf { it }),
        title = title,
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
    )

    private fun assertColorNear(expected: Color, actual: Color, message: String) {
        assertTrue(abs(expected.red - actual.red) <= 0.02f, "$message red: expected=${expected.red} actual=${actual.red}")
        assertTrue(abs(expected.green - actual.green) <= 0.02f, "$message green: expected=${expected.green} actual=${actual.green}")
        assertTrue(abs(expected.blue - actual.blue) <= 0.02f, "$message blue: expected=${expected.blue} actual=${actual.blue}")
    }

    @Test
    fun `single layer background prioritizes selected then pressed or opening then transparent`() {
        for (tokens in listOf(HapiTokensLight, HapiTokensDark)) {
            assertEquals(
                sessionRowSelectedBackground(tokens),
                sessionRowBackgroundColor(tokens, selected = true, pressed = false, openingHighlight = false),
            )
            assertEquals(
                sessionRowSelectedBackground(tokens),
                sessionRowBackgroundColor(tokens, selected = true, pressed = true, openingHighlight = true),
            )
            assertEquals(
                sessionRowPressedBackground(tokens),
                sessionRowBackgroundColor(tokens, selected = false, pressed = true, openingHighlight = false),
            )
            assertEquals(
                sessionRowPressedBackground(tokens),
                sessionRowBackgroundColor(tokens, selected = false, pressed = false, openingHighlight = true),
            )
            assertEquals(
                sessionRowPressedBackground(tokens),
                sessionRowBackgroundColor(tokens, selected = false, pressed = true, openingHighlight = true),
            )
            assertEquals(
                Color.Transparent,
                sessionRowBackgroundColor(tokens, selected = false, pressed = false, openingHighlight = false),
            )
        }
    }

    @Test
    fun `pressing a session row paints one uniform full-card highlight with no radial ripple split`() {
        compose.mainClock.autoAdvance = false
        compose.setContent {
            view = LocalView.current
            CompositionLocalProvider(LocalReducedMotion provides false) {
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                        SessionRows(
                            sections = listOf(
                                SessionSectionUi(
                                    SessionSectionKind.PINNED,
                                    listOf(row("s1", "First conversation"), row("s2", "Second conversation")),
                                ),
                            ),
                            previewLimit = 8,
                            nowMs = 0L,
                            onOpen = { _, _ -> },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                        )
                    }
                }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()

        val expectedPressed = sessionRowPressedBackground(HapiTokensLight).compositeOver(HapiTokensLight.bg)

        compose.onNodeWithTag("session-row-s1").performTouchInput {
            down(Offset(x = 24f, y = centerY))
        }
        compose.mainClock.advanceTimeBy(250L)
        compose.mainClock.advanceTimeByFrame()

        val pressedBitmap = compose.pixelsOf(view, "session-row-s1")
        val left = Color(pressedBitmap.getPixel(4, pressedBitmap.height / 2))
        val topCenter = Color(pressedBitmap.getPixel(pressedBitmap.width / 2, 4))
        val right = Color(pressedBitmap.getPixel(pressedBitmap.width - 5, pressedBitmap.height / 2))

        assertColorNear(expectedPressed, left, "left edge pressed fill")
        assertEquals(left, topCenter, "top-center must match left edge uniformly (no radial ripple)")
        assertEquals(left, right, "right edge must match left edge uniformly (no dual-layer split)")

        val siblingBitmap = compose.pixelsOf(view, "session-row-s2")
        val siblingFill = Color(siblingBitmap.getPixel(4, siblingBitmap.height / 2))
        assertColorNear(HapiTokensLight.bg, siblingFill, "unpressed sibling remains canvas color")

        compose.onNodeWithTag("session-row-s1").performTouchInput { cancel() }
        compose.mainClock.advanceTimeBy(350L)
        compose.mainClock.advanceTimeByFrame()

        val releasedBitmap = compose.pixelsOf(view, "session-row-s1")
        val releasedFill = Color(releasedBitmap.getPixel(4, releasedBitmap.height / 2))
        assertColorNear(HapiTokensLight.bg, releasedFill, "released row fades back to canvas color")
    }

    @Test
    fun `pressing trailing quick action does not trigger full-row highlight or open session`() {
        val opened = mutableListOf<String>()
        val quickArchived = mutableListOf<String>()
        compose.mainClock.autoAdvance = false
        compose.setContent {
            view = LocalView.current
            CompositionLocalProvider(LocalReducedMotion provides false) {
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                        SessionRows(
                            sections = listOf(
                                SessionSectionUi(
                                    SessionSectionKind.PINNED,
                                    listOf(row("s1", "Active row", active = true, pinned = true)),
                                ),
                            ),
                            previewLimit = 8,
                            nowMs = 0L,
                            onOpen = { id, _ -> opened += id },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                            onQuickArchive = { quickArchived += it.id },
                            onQuickUnpin = {},
                        )
                    }
                }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()

        compose.onNodeWithTag("session-quick-archive-s1", useUnmergedTree = true).performTouchInput {
            down(center)
        }
        compose.mainClock.advanceTimeBy(250L)
        compose.mainClock.advanceTimeByFrame()

        val rowBitmap = compose.pixelsOf(view, "session-row-s1")
        val rowLeftEdge = Color(rowBitmap.getPixel(4, rowBitmap.height / 2))
        assertColorNear(HapiTokensLight.bg, rowLeftEdge, "quick action press must not highlight parent row")

        compose.onNodeWithTag("session-quick-archive-s1", useUnmergedTree = true).performTouchInput {
            up()
        }
        compose.mainClock.advanceTimeBy(100L)
        compose.mainClock.advanceTimeByFrame()

        assertEquals(listOf("s1"), quickArchived)
        assertEquals(emptyList<String>(), opened)
    }

    @Test
    fun `returning session highlight persists across pause and fades out after resume hold`() {
        val owner = TestOwner()
        var currentReturningId: String? = null
        compose.mainClock.autoAdvance = false
        compose.runOnUiThread { owner.registry.currentState = Lifecycle.State.RESUMED }

        compose.setContent {
            view = LocalView.current
            CompositionLocalProvider(
                LocalLifecycleOwner provides owner,
                LocalReducedMotion provides false,
            ) {
                val (returningId, markReturning) = rememberReturningSessionHighlight()
                currentReturningId = returningId
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                        SessionRows(
                            sections = listOf(
                                SessionSectionUi(
                                    SessionSectionKind.PINNED,
                                    listOf(row("s1", "Returning row"), row("s2", "Other row")),
                                ),
                            ),
                            previewLimit = 8,
                            returningSessionId = returningId,
                            nowMs = 0L,
                            onOpen = { id, _ -> markReturning(id) },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                        )
                    }
                }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()

        val expectedHighlight = sessionRowPressedBackground(HapiTokensLight).compositeOver(HapiTokensLight.bg)

        compose.onNodeWithTag("session-row-s1").performClick()
        compose.mainClock.advanceTimeBy(100L)
        compose.mainClock.advanceTimeByFrame()

        assertEquals("s1", currentReturningId)
        assertColorNear(expectedHighlight, rowLeftColor("session-row-s1"), "row stays highlighted while pushing to chat")

        // Simulate push away to chat (ON_PAUSE -> ON_STOP).
        compose.runOnUiThread {
            owner.registry.currentState = Lifecycle.State.STARTED
            owner.registry.currentState = Lifecycle.State.CREATED
        }
        compose.mainClock.advanceTimeByFrame()
        assertEquals("s1", currentReturningId)

        // Simulate pop back to home (ON_START -> ON_RESUME).
        compose.runOnUiThread {
            owner.registry.currentState = Lifecycle.State.STARTED
            owner.registry.currentState = Lifecycle.State.RESUMED
        }
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()

        // During the ~120ms return hold window, highlight remains visible.
        compose.mainClock.advanceTimeBy(50L)
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()
        assertEquals("s1", currentReturningId)
        assertColorNear(expectedHighlight, rowLeftColor("session-row-s1"), "row remains highlighted during return hold")

        // Past the 120ms hold, returning id clears and the 260ms fade-out completes back to canvas.
        compose.mainClock.advanceTimeBy(120L)
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()
        assertNull(currentReturningId)

        compose.mainClock.advanceTimeBy(320L)
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()
        assertColorNear(HapiTokensLight.bg, rowLeftColor("session-row-s1"), "row fades cleanly back to canvas after resume")
    }

    @Test
    fun `returning session highlight clears immediately on resume under reduced motion`() {
        val owner = TestOwner()
        var currentReturningId: String? = null
        compose.mainClock.autoAdvance = false
        compose.runOnUiThread { owner.registry.currentState = Lifecycle.State.RESUMED }

        compose.setContent {
            view = LocalView.current
            CompositionLocalProvider(
                LocalLifecycleOwner provides owner,
                LocalReducedMotion provides true,
            ) {
                val (returningId, markReturning) = rememberReturningSessionHighlight()
                currentReturningId = returningId
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                        SessionRows(
                            sections = listOf(
                                SessionSectionUi(
                                    SessionSectionKind.PINNED,
                                    listOf(row("s1", "Reduced motion row")),
                                ),
                            ),
                            previewLimit = 8,
                            returningSessionId = returningId,
                            nowMs = 0L,
                            onOpen = { id, _ -> markReturning(id) },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                        )
                    }
                }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()

        val expectedHighlight = sessionRowPressedBackground(HapiTokensLight).compositeOver(HapiTokensLight.bg)

        compose.onNodeWithTag("session-row-s1").performClick()
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        assertEquals("s1", currentReturningId)
        assertColorNear(expectedHighlight, rowLeftColor("session-row-s1"), "row snaps to highlight under reduced motion")

        compose.runOnUiThread {
            owner.registry.currentState = Lifecycle.State.STARTED
            owner.registry.currentState = Lifecycle.State.RESUMED
        }
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()

        assertNull(currentReturningId)
        assertColorNear(HapiTokensLight.bg, rowLeftColor("session-row-s1"), "row snaps clear immediately on resume under reduced motion")
    }

    private fun rowLeftColor(tag: String): Color {
        val bitmap = compose.pixelsOf(view, tag)
        return Color(bitmap.getPixel(4, bitmap.height / 2))
    }
}
