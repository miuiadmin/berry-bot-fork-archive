package app.hapi.companion.specimens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.PendingPanelHost
import app.hapi.companion.feature.chat.QueuedRowUi
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The pending panel against the web's measurements (`PendingPanel.tsx`,
 * `ThreadSidePanel.tsx`, `WaitingRow.tsx`; references shot on a phone 412
 * wide: the header 64 tall, the composer strip 130 tall under the thread).
 * Fake data, no hub. The messages are the ones the web reference was shot
 * with, in English as on it.
 *
 * Three kinds of waiting row, as the session stands: plain (`pending-panel`),
 * with ⚡ while the agent runs a turn that takes steering
 * (`pending-steer-panel`), with ↑ where nothing is running to deliver into
 * (`pending-idle-panel`, whose sheet starts 64 lower under the web's "agent
 * is not connected" banner), and parked — "Stopped. Not sent yet" with its
 * send as a button in words (`pending-parked-panel`, the same 64 lower).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class PendingPanelSpecimenTest {
    @get:Rule val compose = createComposeRule()

    /** A fixed clock: the send an hour ahead reads the same on every run. */
    private val now = 1_797_000_000_000L

    /** The composer strip's height in the web reference; the tab is centred in the thread above it. */
    private val composerStrip = 130.dp

    private fun waiting() = listOf(
        QueuedRowUi("m1", "l1", "Also add the missing tests", emptyList(), null, canAct = true, canSteer = false),
        QueuedRowUi("m2", "l2", "Check whether the README is out of date", emptyList(), null, canAct = true, canSteer = false),
    )

    private fun scheduled() = listOf(
        QueuedRowUi("m3", "l3", "Remind me to release next weekday morning", emptyList(), now + 3_600_000L, canAct = true, canSteer = false),
    )

    private fun steerable() = listOf(
        QueuedRowUi("m1", "l1", "Also add the missing tests", emptyList(), null, canAct = true, canSteer = true),
        QueuedRowUi("m2", "l2", "Check whether the README is out of date", emptyList(), null, canAct = true, canSteer = true),
    )

    /** Rows an abort left behind in an idle session: each is sent by hand. */
    private fun stranded() = listOf(
        QueuedRowUi("m2", "l2", "Check whether the README is out of date", emptyList(), null, canAct = true, canSteer = false, canDeliverNow = true),
        QueuedRowUi("m3", "l3", "Remind me to release next weekday morning", emptyList(), null, canAct = true, canSteer = false, canDeliverNow = true),
    )

    /** Those rows once they count as parked, in a session that is offline: "Resume and send" in words. */
    private fun parked() = stranded().map { it.copy(parked = true, resumeToSend = true) }

    @Test fun tabLight() = capture("pending-tab", SpecimenTheme.Light, open = false, scheduled = false)
    @Test fun tabDark() = capture("pending-tab", SpecimenTheme.Dark, open = false, scheduled = false)
    @Test fun panelLight() = capture("pending-panel", SpecimenTheme.Light, open = true, scheduled = false)
    @Test fun panelDark() = capture("pending-panel", SpecimenTheme.Dark, open = true, scheduled = false)
    @Test fun scheduledTabLight() = capture("pending-tab-scheduled", SpecimenTheme.Light, open = false, scheduled = true)
    @Test fun scheduledTabDark() = capture("pending-tab-scheduled", SpecimenTheme.Dark, open = false, scheduled = true)
    @Test fun scheduledPanelLight() = capture("pending-panel-scheduled", SpecimenTheme.Light, open = true, scheduled = true)
    @Test fun scheduledPanelDark() = capture("pending-panel-scheduled", SpecimenTheme.Dark, open = true, scheduled = true)
    @Test fun steerPanelLight() = capture("pending-panel-steer", SpecimenTheme.Light, steerable())
    @Test fun steerPanelDark() = capture("pending-panel-steer", SpecimenTheme.Dark, steerable())
    @Test fun sendNowPanelLight() = capture("pending-panel-send-now", SpecimenTheme.Light, stranded())
    @Test fun sendNowPanelDark() = capture("pending-panel-send-now", SpecimenTheme.Dark, stranded())
    @Test fun parkedPanelLight() = capture("pending-panel-parked", SpecimenTheme.Light, parked())
    @Test fun parkedPanelDark() = capture("pending-panel-parked", SpecimenTheme.Dark, parked())

    /** Coordinates are the page's: the canvas is the whole 412×915 window, as the web reference's. */
    @Test fun theTabAndTheOpenSheetSitWhereTheWebPutsThem() {
        val stage = Stage(open = false, rows = waiting())
        mount(stage)

        // At the right edge, centred in the thread above the composer:
        // (64 + 785) / 2 = 424.5. As wide as its 16px clock, 4 on either side and its left hairline.
        val tab = box("pending-tab")
        assertEquals(412.dp, tab.right)
        assertEquals(25.dp, tab.right - tab.left)
        assertEquals(44.dp, tab.bottom - tab.top)
        assertClose(424.5.dp, (tab.top + tab.bottom) / 2)
        // What it says about itself: how many things wait behind it.
        compose.onNodeWithTag("pending-tab").assert(hasContentDescription("Pending: 2"))

        stage.open = true
        compose.waitForIdle()

        // Berry Design bottom slide-up sheet: spans the bottom edge cleanly without
        // collapsing the composer or shifting the transcript behind it.
        val sheet = box("pending-panel")
        assertEquals(0.dp, sheet.left)
        assertEquals(412.dp, sheet.right)
        assertEquals(915.dp, sheet.bottom)
        assertTrue(sheet.top > 64.dp, "bottom sheet leaves breathing room below header")
        // The scrim covers what the header leaves.
        val scrim = box("thread-side-panel-scrim")
        assertEquals(0.dp, scrim.left)
        assertEquals(64.dp, scrim.top)
        assertEquals(412.dp, scrim.right)
        assertEquals(915.dp, scrim.bottom)
        // 16 in from the bottom sheet's right edge: a 36px ✕.
        val close = box("thread-side-panel-close")
        assertEquals(360.dp, close.left)
        assertEquals(36.dp, close.right - close.left)
        assertEquals(36.dp, close.bottom - close.top)

        val first = box("pending-row", 0)
        val second = box("pending-row", 1)
        assertEquals(12.dp, first.left)
        assertEquals(388.dp, first.right - first.left)
        assertEquals(60.dp, first.bottom - first.top)
        assertEquals(first.bottom + 6.dp, second.top)
        // The buttons stand on the row's first line: 32px squares 6 apart, the last at the row's end.
        assertEquals(32.dp, box("pending-row-edit", 0).bottom - box("pending-row-edit", 0).top)
        val cancel = box("pending-row-cancel", 0)
        assertEquals(32.dp, cancel.right - cancel.left)
        assertEquals(388.dp, cancel.right)
    }

    /** With a send due in an hour the tab grows a 10px line, the header a second line, and a second section follows 16 below. */
    @Test fun aScheduledSendAddsItsTimeToTheTabAndItsSectionToTheSheet() {
        val stage = Stage(open = false, rows = waiting() + scheduled())
        mount(stage)
        val tab = box("pending-tab")
        assertEquals(56.dp, tab.bottom - tab.top)
        assertClose(424.5.dp, (tab.top + tab.bottom) / 2)
        assertEquals(412.dp, tab.right)
        assertTrue(tab.right - tab.left > 40.dp, "the tab grew for its time: ${tab.right - tab.left}")
        compose.onNodeWithTag("pending-tab").assert(hasContentDescription("Pending: 3, next in 1h"))

        stage.open = true
        compose.waitForIdle()

        val header = box("thread-side-panel-header")
        assertTrue(header.bottom - header.top >= 36.dp)
        assertEquals(3, compose.onAllNodesWithTag("pending-row", useUnmergedTree = true).fetchSemanticsNodes().size)
        val secondRow = box("pending-row", 1)
        val scheduledRow = box("pending-row", 2)
        assertTrue(scheduledRow.top > secondRow.bottom + 16.dp)
    }

    /** While the agent runs a turn that takes steering, ⚡ comes before the ✎ and the ✕. */
    @Test
    fun `a steerable turn puts steer before edit and cancel`() {
        mount(Stage(open = true, rows = steerable()))

        val first = box("pending-row", 0)
        assertEquals(60.dp, first.bottom - first.top)
        val second = box("pending-row", 1)
        assertEquals(first.bottom + 6.dp, second.top)
        val steer = box("pending-row-steer", 1)
        assertEquals(32.dp, steer.right - steer.left)
        assertEquals(32.dp, steer.bottom - steer.top)
        assertTrue(steer.right < box("pending-row-edit", 1).left)
        assertTrue(box("pending-row-edit", 1).right < box("pending-row-cancel", 1).left)
        val text = textBox("Check whether the README is out of date")
        assertTrue(text.right < steer.left)
    }

    /** With nothing running to deliver into, ↑ takes ⚡'s place. */
    @Test
    fun `a row nothing is running for offers send now where a steerable one offers steer`() {
        mount(Stage(open = true, rows = stranded()))

        assertEquals(0, compose.onAllNodesWithTag("pending-row-steer", useUnmergedTree = true).fetchSemanticsNodes().size)
        val first = box("pending-row", 0)
        assertEquals(first.bottom + 6.dp, box("pending-row", 1).top)
        val sendNow = box("pending-row-deliver-now", 0)
        assertEquals(32.dp, sendNow.right - sendNow.left)
        assertEquals(32.dp, sendNow.bottom - sendNow.top)
        assertTrue(sendNow.right < box("pending-row-edit", 0).left)
        assertTrue(box("pending-row-edit", 0).right < box("pending-row-cancel", 0).left)
        val arrow = textBox("↑")
        assertEquals(14.dp, arrow.bottom - arrow.top)
    }

    /** Parked: the row says the agent is free and has not taken it, and its send is a button in words. */
    @Test
    fun `a parked row says so and offers its send in words`() {
        mount(Stage(open = true, rows = parked()))

        compose.onAllNodesWithTag("pending-row-deliver-now", useUnmergedTree = true).assertCountEquals(0)
        val first = box("pending-row-parked-send", 0)
        assertEquals(312.dp, first.right)
        assertEquals(32.dp, first.bottom - first.top)
        assertEquals(box("pending-row-edit", 0).top, first.top)
        assertEquals(318.dp, box("pending-row-edit", 0).left)
        assertEquals(356.dp, box("pending-row-cancel", 0).left)
        assertEquals(388.dp, box("pending-row-cancel", 0).right)
        val row = box("pending-row", 0)
        assertEquals(row.bottom + 6.dp, box("pending-row", 1).top)
        val words = text("Stopped. Not sent yet")
        assertTrue(words.top > row.top && words.bottom <= row.bottom)
    }

    /** What the page shows; a test changes it between its phases, since a test composes once. */
    private class Stage(open: Boolean, rows: List<QueuedRowUi>) {
        var open by mutableStateOf(open)
        var rows by mutableStateOf(rows)
    }

    private fun mount(stage: Stage, theme: SpecimenTheme = SpecimenTheme.Light) {
        compose.setContent { Page(theme, stage) }
        compose.waitForIdle()
    }

    private fun capture(name: String, theme: SpecimenTheme, open: Boolean, scheduled: Boolean) =
        capture(name, theme, waiting() + if (scheduled) scheduled() else emptyList(), open)

    private fun capture(name: String, theme: SpecimenTheme, rows: List<QueuedRowUi>, open: Boolean = true) {
        mount(Stage(open, rows), theme)
        compose.captureSpecimen(name, theme)
    }

    /** A text's box in the page's dp. */
    private fun text(t: String): DpRect = with(compose.density) {
        val node = compose.onAllNodesWithText(t, useUnmergedTree = true)[0].fetchSemanticsNode()
        DpRect(
            node.positionInRoot.x.toDp(), node.positionInRoot.y.toDp(),
            (node.positionInRoot.x + node.size.width).toDp(), (node.positionInRoot.y + node.size.height).toDp(),
        )
    }

    /** A centre falls between pixels at 3x: a third of a dp either way is rounding, not layout. */
    private fun assertClose(expected: Dp, actual: Dp) {
        assertTrue(kotlin.math.abs(expected.value - actual.value) <= 0.5f, "expected $expected, was $actual")
    }

    /** A node's box in the page's dp: where it starts in the window and how big it is. */
    private fun box(tag: String, index: Int = 0): DpRect = boxOf(
        compose.onAllNodesWithTag(tag, useUnmergedTree = true)[index].fetchSemanticsNode(),
    )

    private fun textBox(text: String): DpRect = boxOf(compose.onAllNodesWithText(text, useUnmergedTree = true)[0].fetchSemanticsNode())

    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        DpRect(
            node.positionInRoot.x.toDp(), node.positionInRoot.y.toDp(),
            (node.positionInRoot.x + node.size.width).toDp(), (node.positionInRoot.y + node.size.height).toDp(),
        )
    }

    /**
     * The conversation page as the web reference has it: the header 64 tall,
     * the thread under it, and — while no panel is open — the composer strip
     * 130 tall at the bottom. The pending panel is drawn over the thread and
     * the composer together.
     */
    @Composable
    private fun Page(theme: SpecimenTheme, stage: Stage) {
        val isOpen = stage.open
        val rows = stage.rows
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxWidth().height(64.dp))
                    Box(Modifier.fillMaxWidth().weight(1f)) {
                        // A panel open over the conversation takes the composer's place on a phone.
                        if (!isOpen) {
                            Box(
                                Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(composerStrip)
                                    .background(MaterialTheme.hapiTokens.secondaryBg),
                            )
                        }
                        PendingPanelHost(
                            rows = rows,
                            open = isOpen,
                            onOpenChange = { stage.open = it },
                            onSteer = {},
                            onDeliverNow = {},
                            onRetry = {},
                            onEdit = {},
                            onCancel = {},
                            composerHeight = { composerStrip },
                            modifier = Modifier.fillMaxSize(),
                            now = { now },
                        )
                    }
                }
            }
        }
    }
}
