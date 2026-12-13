package app.hapi.companion.specimens

import android.view.View
import android.graphics.Bitmap
import android.graphics.Canvas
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.assert
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.PendingPanelHost
import app.hapi.companion.feature.chat.SessionTasksUi
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskError
import app.hapi.protocol.wire.SessionTaskItem
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The session's tasks in the pending panel as Android draws them next to the web client's own shots
 * (`_style-parity/web-ref-usage/zh-CN-{light,dark}/tasks-*.png`, 2026-12-05, `webref/tasks-shoot.cjs`): two tasks, a task in
 * each state the line under it has, the question delete asks, a read that failed, and the tab with and without its mark. The same
 * 412 × 915 viewport and the same tasks, in Chinese as on the web; the web's measurements asserted. The web's shots have its
 * "agent is not connected" notice (44 tall) under the header; here the sheet starts 44 higher, so every y is the web's less 44.
 *
 * One difference, until the task editor comes with the forms that make a task: the web's row has a fourth button (✎), so its
 * group is 146 wide and its text 162; here three buttons leave the text 200.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class SessionTasksSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private var view: View? = null

    /** A fixed clock. */
    private val now = 1_797_000_000_000L
    private val minute = 60_000L
    private val hour = 60 * minute

    /** The composer strip's height in the web reference; the tab is centred in the thread above it. */
    private val composerStrip = 130.dp

    private fun task(
        id: String,
        kind: String = SessionTask.KIND_REPEAT,
        state: String = SessionTask.STATE_ACTIVE,
        runCount: Int = 0,
        totalRuns: Int? = null,
        maxRuns: Int? = null,
        pending: Boolean = false,
        nextRunAt: Long? = now + 2 * hour,
        lastRunAt: Long? = now - 8 * minute,
        lastError: String? = null,
        items: List<String> = listOf("检查依赖有没有新的安全更新，有的话列出来"),
    ) = SessionTask(
        id = id, sessionId = "s", kind = kind, state = state, items = items.map { SessionTaskItem(it) }, intervalMs = 10 * minute,
        maxRuns = maxRuns, runCount = runCount, totalRuns = totalRuns, nextRunAt = nextRunAt, pending = pending,
        startAt = now - 3 * hour, lastRunAt = lastRunAt, lastError = lastError, createdAt = now - 3 * hour, updatedAt = now - minute,
    )

    /** Web `tasks`: a repeat task and a queue. */
    private val repeat = task("t-repeat", runCount = 3, nextRunAt = now + 2 * minute)
    private val queue = task(
        "t-queue", kind = SessionTask.KIND_QUEUE, runCount = 1, totalRuns = 3, nextRunAt = now + 6 * minute, lastRunAt = now - 4 * minute,
        items = listOf("先跑一遍测试，把失败的记下来", "看看失败的和昨天比有没有新的", "把结论写成一段话"),
    )

    /** Web `states`: paused, held up, sent and waiting, due now, starting. */
    private val states = listOf(
        task("t-paused", state = SessionTask.STATE_PAUSED, runCount = 2, nextRunAt = null),
        task("t-offline", runCount = 5, lastError = SessionTaskError.MACHINE_OFFLINE, nextRunAt = now - 20 * minute),
        task(
            "t-waiting", kind = SessionTask.KIND_QUEUE, runCount = 1, totalRuns = 2, pending = true, nextRunAt = null, lastRunAt = now - minute,
            items = listOf("把 README 里的安装步骤重写一遍", "检查链接是否都还能打开"),
        ),
        task("t-due", runCount = 9, maxRuns = 20, totalRuns = 20, nextRunAt = now - 1000),
        task("t-starting", nextRunAt = null, lastRunAt = null),
    )

    @Test fun panelLight() = capture("tasks-panel", SpecimenTheme.Light, listOf(repeat, queue))
    @Test fun panelDark() = capture("tasks-panel", SpecimenTheme.Dark, listOf(repeat, queue))
    @Test fun statesLight() = capture("tasks-states", SpecimenTheme.Light, states)
    @Test fun confirmLight() = capture("tasks-confirm", SpecimenTheme.Light, listOf(repeat), confirm = true)
    @Test fun failedLight() = capture("tasks-failed", SpecimenTheme.Light, emptyList(), failed = true)
    @Test fun tabLight() = capture("tasks-tab", SpecimenTheme.Light, listOf(task("t-repeat", runCount = 3)), open = false)
    @Test fun tabAlertLight() = capture(
        "tasks-tabalert", SpecimenTheme.Light,
        listOf(
            task("t-repeat", runCount = 3),
            task("t-offline", kind = SessionTask.KIND_QUEUE, runCount = 1, totalRuns = 3, lastError = SessionTaskError.MACHINE_OFFLINE, nextRunAt = now + 6 * hour),
        ),
        open = false,
    )

    /** Web `tasks` (Chinese, light): the section's heading, two cards 100 tall 6 apart, and the two rules under them. */
    @Test
    fun `two tasks sit where the web puts them`() {
        show(SpecimenTheme.Light, listOf(repeat, queue))

        val title = textBox("任务")
        assertClose(32.dp, title.left, "the section's name left inside bottom sheet")
        assertClose(title.top, textBox("· 2").top, "count aligns with heading")

        val first = box("task-row", 0)
        val second = box("task-row", 1)
        assertClose(12.dp, first.left, "repeat card left")
        assertClose(388.dp, first.right - first.left, "repeat card width")
        assertClose(first.bottom + 6.dp, second.top, "6dp gap between cards")

        assertEquals("下次 2分钟后", words(text("下次 2分钟后")))
        assertEquals("下次 6分钟后", words(text("下次 6分钟后")))
        assertEquals("看看失败的和昨天比有没有新的", words(text("看看失败的和昨天比有没有新的")))

        val delete = box("task-delete", 0)
        assertEquals(388.dp, delete.right)
        assertClose(32.dp, delete.right - delete.left, "delete width")
        assertClose(32.dp, delete.bottom - delete.top, "delete height")
    }

    @Test
    fun `a task in each state says the web's sentence in the web's colour`() {
        show(SpecimenTheme.Light, states)
        assertEquals(states.size, all("task-row").size)
        for (index in 1 until states.size) {
            val prev = box("task-row", index - 1)
            val card = box("task-row", index)
            assertClose(prev.bottom + 6.dp, card.top, "card $index follows previous by 6dp")
        }
        assertEquals("已暂停", words(text("已暂停")))
        assertEquals("机器上线后发送", words(text("机器上线后发送")))
        assertEquals("已发送，等待处理", words(text("已发送，等待处理")))
        assertEquals("已到时间，即将发送", words(text("已到时间，即将发送")))
        assertEquals("正在启动…", words(text("正在启动…")))
        assertEquals("已发送 1/2", words(text("已发送 1/2")))
        assertEquals("已发送 9/20", words(text("已发送 9/20")))
        assertEquals(Color(17, 24, 39), darkestOf(indexed("task-status", 1)), "the held-up line")
        assertEquals(Color(107, 114, 128), darkestOf(indexed("task-status", 0)), "the paused line")
        indexed("task-status", 4).performScrollTo()
        compose.waitForIdle()
        assertEquals(Color(107, 114, 128), darkestOf(indexed("task-status", 4)), "the starting line")
        indexed("task-run-now", 2).assertIsNotEnabled()
        indexed("task-toggle", 0).assert(hasContentDescription("继续任务"))
        indexed("task-toggle", 1).assert(hasContentDescription("暂停任务"))
    }

    @Test
    fun `the question replaces the line and two word buttons replace the icons`() {
        show(SpecimenTheme.Light, listOf(repeat), confirm = true)
        assertEquals(0, all("task-status").size, "the line under the prompt is the question now")
        val question = box("task-question")
        assertClose(24.dp, question.left, "question left")
        assertEquals("删除这个任务？尚未发送的消息会丢失。", words(text("删除这个任务？尚未发送的消息会丢失。")))
        assertEquals(0, all("task-toggle").size, "the icon buttons are gone while the question is asked")
        val delete = box("task-confirm-delete")
        assertEquals(388.dp, delete.right)
        indexed("task-keep", 0).assertHasClickAction()
        indexed("task-confirm-delete", 0).assertHasClickAction()
        assertEquals(Color(239, 68, 68), dominantOf(indexed("task-confirm-delete", 0)), "the delete answer's red")
    }

    @Test
    fun `a failed read says so under a heading without a count`() {
        show(SpecimenTheme.Light, emptyList(), failed = true)
        assertEquals(0, all("task-row").size)
        compose.onAllNodesWithText("· 0", useUnmergedTree = true).assertCountEquals(0)
        assertClose(12.dp, textBox("任务加载失败。").left, "what is said left")
        assertEquals(Color(17, 24, 39), darkestOf(text("任务加载失败。")), "in the warning colour, which reads as the foreground")
        assertClose(24.dp, box("tasks-retry").bottom - box("tasks-retry").top, "Retry height")
        indexed("tasks-retry", 0).assertHasClickAction()
        assertClose(12.dp, box("session-tasks").left, "the section left inside bottom sheet")
        assertClose(52.dp, box("session-tasks").bottom - box("session-tasks").top, "the section height")
    }

    /** Web `tab` and `tabalert`: the tab with a task's count and time, and the amber mark when a task needs a look. */
    @Test
    fun `the tab counts the tasks and carries the amber mark when one needs a look`() {
        val stage = Stage(listOf(task("t-repeat", runCount = 3)), open = false, failed = false)
        mount(stage, SpecimenTheme.Light)
        val tab = box("pending-tab")
        assertEquals(412.dp, tab.right)
        assertClose(56.dp, tab.bottom - tab.top, "44 and the 2px above the time and its 10px")
        compose.onNodeWithTag("pending-tab").assert(hasContentDescription("待处理：1 项，下一个 2小时后"))
        assertEquals(0, all("pending-tab-attention").size)

        stage.state = SessionTasksState(
            tasks = listOf(
                task("t-repeat", runCount = 3),
                task("t-offline", kind = SessionTask.KIND_QUEUE, runCount = 1, totalRuns = 3, lastError = SessionTaskError.MACHINE_OFFLINE, nextRunAt = now + 6 * hour),
            ),
            loaded = true,
        )
        compose.onNodeWithTag("pending-tab").assert(hasContentDescription("待处理：2 项，下一个 2小时后. 有任务需要你看一下"))
        val mark = box("pending-tab-attention")
        assertBox(mark, left = 400f, top = box("pending-tab").top.value + 5f, width = 8f, height = 8f, what = "8px, 4 in from the tab's right edge and 5 under its top")
        assertEquals(Color(245, 158, 11), dominantOf(indexed("pending-tab-attention", 0)), "the web's amber")
    }

    /** What the page shows; a test changes it between its phases, since a test composes once. */
    private class Stage(tasks: List<SessionTask>, open: Boolean, failed: Boolean) {
        var state by mutableStateOf(SessionTasksState(tasks = tasks, loaded = true, error = if (failed) "EIO" else null))
        var open by mutableStateOf(open)
    }

    private fun capture(name: String, theme: SpecimenTheme, tasks: List<SessionTask>, open: Boolean = true, confirm: Boolean = false, failed: Boolean = false) {
        mount(Stage(tasks, open, failed), theme)
        if (confirm) indexed("task-delete", 0).performClick()
        compose.captureSpecimen(name, theme)
    }

    private fun show(theme: SpecimenTheme, tasks: List<SessionTask>, open: Boolean = true, confirm: Boolean = false, failed: Boolean = false) {
        mount(Stage(tasks, open, failed), theme)
        if (confirm) indexed("task-delete", 0).performClick()
    }

    private fun mount(stage: Stage, theme: SpecimenTheme) {
        compose.setContent { Page(theme, stage) }
        compose.waitForIdle()
    }

    private fun all(tag: String): List<SemanticsNode> = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes()

    private fun indexed(tag: String, index: Int): SemanticsNodeInteraction = compose.onAllNodesWithTag(tag, useUnmergedTree = true)[index]

    private fun text(t: String): SemanticsNodeInteraction = compose.onAllNodesWithText(t, useUnmergedTree = true)[0]

    /** A centre falls between pixels at 3x: a third of a dp either way is rounding, not layout. */
    private fun assertClose(expected: Dp, actual: Dp, what: String = "", slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun assertBox(rect: DpRect, left: Float? = null, top: Float? = null, width: Float? = null, height: Float? = null, what: String, slack: Float = 0.8f) {
        left?.let { assertClose(it.dp, rect.left, "$what left", slack) }
        top?.let { assertClose(it.dp, rect.top, "$what top", slack) }
        width?.let { assertClose(it.dp, rect.right - rect.left, "$what width", slack) }
        height?.let { assertClose(it.dp, rect.bottom - rect.top, "$what height", slack) }
    }

    private fun box(tag: String, index: Int = 0): DpRect = boxOf(indexed(tag, index).fetchSemanticsNode())

    private fun textBox(t: String): DpRect = boxOf(text(t).fetchSemanticsNode())

    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        DpRect(
            node.positionInRoot.x.toDp(), node.positionInRoot.y.toDp(),
            (node.positionInRoot.x + node.size.width).toDp(), (node.positionInRoot.y + node.size.height).toDp(),
        )
    }

    /** What a text node says, without the whitespace around it. */
    private fun words(node: SemanticsNodeInteraction): String = node.fetchSemanticsNode().let { semantic ->
        semantic.config.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text } ?: ""
    }

    /** The darkest pixel drawn in a node: text anti-aliased on a card still has its own colour at its darkest. */
    private fun darkestOf(node: SemanticsNodeInteraction): Color {
        val sheet = pixels(node.fetchSemanticsNode())
        var best = Color.White
        var bestSum = 4f
        for (x in 0 until sheet.width) for (y in 0 until sheet.height) {
            val c = Color(sheet.getPixel(x, y))
            val sum = c.red + c.green + c.blue
            if (sum < bestSum) { bestSum = sum; best = c }
        }
        return best
    }

    /** The colour most of a node is painted with: that of its middle. */
    private fun dominantOf(node: SemanticsNodeInteraction): Color = Color(pixels(node.fetchSemanticsNode()).let { it.getPixel(it.width / 2, it.height / 2) })

    /** The node's pixels, drawn from the composition's view (not read from a recorded file). */
    private fun pixels(node: SemanticsNode): Bitmap {
        val v = checkNotNull(view)
        val sheet = Bitmap.createBitmap(v.width, v.height, Bitmap.Config.ARGB_8888)
        v.draw(Canvas(sheet))
        val x = node.positionInRoot.x.roundToInt()
        val y = node.positionInRoot.y.roundToInt()
        return Bitmap.createBitmap(sheet, x, y, minOf(node.size.width, sheet.width - x).coerceAtLeast(1), minOf(node.size.height, sheet.height - y).coerceAtLeast(1))
    }

    /**
     * The conversation page as the web reference has it, without its "agent is
     * not connected" notice: the header 64 tall, the thread under it, and —
     * while no panel is open — the composer strip 130 tall at the bottom. The
     * pending panel is drawn over the thread and the composer together.
     */
    @Composable
    private fun Page(theme: SpecimenTheme, stage: Stage) {
        val isOpen = stage.open
        view = LocalView.current
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxWidth().height(64.dp))
                    Box(Modifier.fillMaxWidth().weight(1f)) {
                        // A panel open over the conversation takes the composer's place on a phone.
                        if (!isOpen) {
                            Box(
                                Modifier.align(androidx.compose.ui.Alignment.BottomCenter).fillMaxWidth().height(composerStrip)
                                    .background(MaterialTheme.hapiTokens.secondaryBg),
                            )
                        }
                        PendingPanelHost(
                            rows = emptyList(),
                            tasks = SessionTasksUi(stage.state, { _, _ -> }, {}, {}, {}),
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
