package app.hapi.companion.ui.components

import android.view.accessibility.AccessibilityManager
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.hapi.companion.ui.theme.BerrySurfaceSpec
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensDark
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.HapiTokensOled
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Top card layout, single-slot queue, real touch gestures, and accessibility actions. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class HapiToastTest {
    @get:Rule val compose = createComposeRule()

    /** The web's clock for the toasts, turned by hand: what it has been asked to run, and when. */
    private class FakeTimer : HapiToastTimer {
        var now = 0L
            private set
        private val pending = ArrayList<Pair<Long, () -> Unit>>()

        override fun after(delayMs: Long, action: () -> Unit): () -> Unit {
            val entry = now + delayMs to action
            pending.add(entry)
            return { pending.remove(entry) }
        }

        fun advanceBy(ms: Long) {
            val until = now + ms
            while (true) {
                val next = pending.filter { it.first <= until }.minByOrNull { it.first } ?: break
                pending -= next
                now = next.first
                next.second()
            }
            now = until
        }
    }

    private class TestOwner : LifecycleOwner {
        override val lifecycle = LifecycleRegistry(this)
    }

    private fun mount(timer: HapiToastTimer? = null, owner: LifecycleOwner? = null): HapiToastHostState {
        val state = if (timer is FakeTimer) HapiToastHostState(timer) { timer.now }
        else HapiToastHostState(timer ?: HapiToastTimer.Main)
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        val lifecycleOwner = owner ?: LocalLifecycleOwner.current
                        CompositionLocalProvider(LocalLifecycleOwner provides lifecycleOwner) {
                            HapiToastHost(state, Modifier.align(Alignment.TopCenter))
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        return state
    }

    /** In dp, to a hundredth: a pixel is a third of one at 3x. */
    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        fun Float.dp100() = Dp(kotlin.math.round(this * 100f) / 100f)
        DpRect(
            node.positionInRoot.x.toDp().value.dp100(), node.positionInRoot.y.toDp().value.dp100(),
            (node.positionInRoot.x + node.size.width).toDp().value.dp100(), (node.positionInRoot.y + node.size.height).toDp().value.dp100(),
        )
    }

    private fun box(tag: String) = boxOf(compose.onAllNodesWithTag(tag, useUnmergedTree = true)[0].fetchSemanticsNode())

    private fun up(tag: String) = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().size

    @Test
    fun `with nothing up the strip draws nothing`() {
        val state = mount()
        compose.onAllNodesWithTag("toast", useUnmergedTree = true).assertCountEquals(0)

        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        compose.onAllNodesWithTag("toast", useUnmergedTree = true).assertCountEquals(1)
    }

    @Test
    fun `one with nothing under its title stands where the web's does`() {
        val state = mount()
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()

        // As wide as the screen less its 12px margins allow, at most 384: centred, so 14 in on a 412 screen.
        val card = box("toast")
        assertEquals(14.dp, card.left)
        assertEquals(16.dp, card.top)
        assertEquals(384.dp, card.right - card.left)
        assertEquals(50.dp, card.bottom - card.top)
        // The 1px border is inside: the title starts 13 in, and as far down.
        val title = box("toast-title")
        assertEquals(27.dp, title.left)
        assertEquals(29.dp, title.top)
        assertEquals(20.dp, title.bottom - title.top)
        // Nothing under it: the web keeps an empty block there, so the toast is 24 within its padding.
        assertEquals(0, up("toast-body"))
        // No "x": a drag up (or accessibility's dismiss) closes a toast of the strip.
        assertEquals(0, up("toast-close"))
        assertEquals(0, up("toast-action"))
    }

    @Test
    fun `one that says why is taller, with that under its title`() {
        val state = mount()
        state.show(HapiToastWords(title = "Could not cancel — the message is still there", body = "Failed to fetch"))
        compose.waitForIdle()

        assertEquals(66.dp, box("toast").bottom - box("toast").top)
        val body = box("toast-body")
        assertEquals(27.dp, body.left)
        // 4 under the title, as the web's `mt-1`.
        assertEquals(53.dp, body.top)
        assertEquals(16.dp, body.bottom - body.top)
    }

    @Test
    fun `two are shown one at a time and the second starts with its full timeout`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Cancelled"))
        state.show(HapiToastWords(title = "Task completed"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        assertEquals("Cancelled", title())

        clock.advanceBy(6_000)
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        assertEquals("Task completed", title())
        assertEquals(16.dp, box("toast").top)
        clock.advanceBy(5_999)
        assertEquals(1, up("toast"))
        clock.advanceBy(1)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a toast stays six seconds, then goes`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up")

        clock.advanceBy(2)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `shown again under the same name it takes the other's place, and its time starts over`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Cancelling…", key = "this send"))
        compose.waitForIdle()
        clock.advanceBy(4_000)

        state.show(HapiToastWords(title = "Cancelled", key = "this send"))
        compose.waitForIdle()
        assertEquals(1, up("toast"), "one toast, not a line of them")
        assertEquals(16.dp, box("toast").top)
        assertEquals("Cancelled", title())

        // Six seconds from the second showing — at 4 seconds, so gone at 10 — not from the first.
        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up: the first showing's time would have been up at 6")
        clock.advanceBy(1)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    /** What the first toast up says. */
    private fun title() = compose.onAllNodesWithTag("toast-title", useUnmergedTree = true)[0]
        .fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text

    @Test
    fun `one shown until it is closed stays past any time, and goes when its name is dismissed`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null))
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        clock.advanceBy(60_000)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "the persistent notice remains at the front")
        assertEquals("Stopping", title())

        state.dismiss("a name nothing was shown under")
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        state.dismiss("the stop")
        assertEquals("Cancelled", title())
        clock.advanceBy(6_000)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a timer that went off as its toast was shown again takes nothing down`() {
        // A clock that runs what it was asked only when told, after the toast was shown again meanwhile.
        val fired = mutableListOf<() -> Unit>()
        val state = HapiToastHostState(
            HapiToastTimer { _, action ->
                fired.add(action)
                // Not written as a bare block after the call: that would be read as the call's own last argument.
                val cancel: () -> Unit = { fired.remove(action) }
                cancel
            },
        )
        state.show(HapiToastWords(title = "Stopping", key = "the stop"))
        val firstTimer = fired.single()
        state.show(HapiToastWords(title = "Stopped", key = "the stop", durationMs = null))
        assertEquals(1, state.toasts.size)

        firstTimer()
        assertEquals("Stopped", state.toasts.single().words.title, "the old timer's going off takes nothing down")
    }

    @Test
    fun `handle and body meet contrast on elevated light dark and OLED cards`() {
        for (tokens in listOf(HapiTokensLight, HapiTokensDark, HapiTokensOled)) {
            val surface = BerrySurfaceSpec.elevatedSurface(tokens)
            for (minimum in listOf(3f, 4.5f)) {
                val ink = toastContrastInk(tokens.hint, tokens.fg, surface, minimum).compositeOver(surface).luminance()
                val fill = surface.luminance()
                val ratio = (maxOf(ink, fill) + 0.05f) / (minOf(ink, fill) + 0.05f)
                assertTrue(ratio >= minimum, "${tokens.isDark} must meet $minimum contrast (got $ratio)")
            }
        }
        assertEquals(Color.Black, toastContrastInk(Color.LightGray, Color.Black, Color.White, 3f))
    }

    @Test
    fun `a deliberate touch on it or its word takes it down - and what the touch did is heard of`() {
        val state = mount()
        var acted = 0
        var touched = 0
        state.show(HapiToastWords(title = "Sent", action = HapiToastAction("Open") { acted += 1 }, onClick = { touched += 1 }))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        // The word: the toast goes, then the word does what it says.
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertEquals(1, acted)

        // A touch on the card: it goes, and that touch is heard of.
        state.show(HapiToastWords(title = "Sent", onClick = { touched += 1 }))
        compose.waitForIdle()
        compose.onNodeWithTag("toast-title", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertEquals(1, touched)
    }

    @Test
    fun `a drag that starts on the word to press neither presses it nor opens anything`() {
        val state = mount()
        var acted = 0
        var touched = 0
        state.show(HapiToastWords(title = "Sent", action = HapiToastAction("Open") { acted += 1 }, onClick = { touched += 1 }))
        compose.waitForIdle()

        // The word takes a finger over the whole height of the card beside what it says —
        // a drag begun there is still the card's drag, not the word's press.
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold, and still on the screen at the end.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, acted, "the word is not pressed by a drag")
        assertEquals(0, touched, "nothing is opened either")
        assertEquals(0, up("toast"), "and the toast is taken away all the same")
    }

    @Test
    fun `a touch that has moved is not the touch that opens it - sideways or down`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onOpen = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center + Offset(40.dp.toPx(), 0f), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag sideways opens nothing")
        assertEquals(1, up("toast"), "and takes nothing down")
        assertEquals(16.dp, box("toast").top, "the card never moved sideways")

        // Enough upward travel to dismiss if direction were ignored, but the
        // main motion is horizontal. It must not dismiss or navigate.
        compose.onNodeWithTag("toast").performTouchInput {
            val start = Offset(center.x, bottom - 3.dp.toPx())
            swipe(start, start + Offset(92.dp.toPx(), -45.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, touched)
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top)

        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center + Offset(0f, 20.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag down opens nothing either")
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top, "the card is held where it was")
    }

    @Test
    fun `a drag straight up takes it away, without opening anything`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onOpen = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold of the tallest card, still on the screen.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag is not a touch")
        assertEquals(0, up("toast"), "the toast is gone")
    }

    @Test
    fun `a drag that lifts too little neither takes it away nor opens it, and the card comes back`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onOpen = { touched += 1 }))
        compose.waitForIdle()

        // Past the touch slop, but under a third of the card lifted.
        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center - Offset(0f, 26.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag that lifted too little still opens nothing")
        assertEquals(1, up("toast"))
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()
        assertEquals(16.dp, box("toast").top, "the card came back to where it stands")
    }

    @Test
    fun `dragging the visible card away advances the queue without opening it`() {
        val state = mount(FakeTimer())
        var opened = 0
        state.show(HapiToastWords(title = "Claude needs your input", onOpen = { opened++ }))
        state.show(HapiToastWords(title = "Task completed"))
        assertEquals(1, up("toast"))

        compose.onNodeWithTag("toast").performTouchInput {
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        assertEquals(0, opened)
        assertEquals(1, up("toast"))
        assertEquals("Task completed", title())
    }

    @Test
    fun `only a conversation card has a handle and a drag down opens on release`() {
        val state = mount(FakeTimer())
        var opened = 0
        val card = compose.onNodeWithTag("toast")
        state.show(HapiToastWords(title = "Task result", dismissOnTap = false))
        assertEquals(0, up("toast-handle"))
        card.assertHasNoClickAction()
        card.performTouchInput { swipe(center, center + Offset(0f, 95.dp.toPx())) }
        assertEquals(1, up("toast"))
        card.performSemanticsAction(SemanticsActions.Dismiss)

        state.show(HapiToastWords(title = "Claude needs your input", onOpen = { opened++ }))
        assertEquals(1, up("toast-handle"))
        val handle = box("toast-handle")
        assertEquals(30.dp, handle.right - handle.left)
        assertEquals(3.dp, handle.bottom - handle.top)
        card.performTouchInput { swipe(center, center + Offset(0f, 30.dp.toPx())) }
        assertEquals(0, opened)
        assertEquals(1, up("toast"))

        val from = card.fetchSemanticsNode().positionInRoot
        card.performTouchInput {
            down(center)
            moveBy(Offset(0f, 95.dp.toPx()))
        }
        assertEquals(0, opened, "crossing the threshold alone doesn't open")
        assertTrue(card.fetchSemanticsNode().positionInRoot.y > from.y)
        card.performTouchInput { up() }
        assertEquals(1, opened)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `retreating below the threshold or cancelling does not open`() {
        val state = mount(FakeTimer())
        var opened = 0
        state.show(HapiToastWords(title = "Claude needs your input", onOpen = { opened++ }))
        val card = compose.onNodeWithTag("toast")
        card.performTouchInput {
            down(center)
            moveBy(Offset(0f, 95.dp.toPx()))
            moveBy(Offset(0f, -72.dp.toPx()))
            up()
        }
        assertEquals(0, opened)
        assertEquals(1, up("toast"))
        card.performTouchInput {
            down(center)
            moveBy(Offset(0f, 95.dp.toPx()))
            cancel()
        }
        assertEquals(0, opened)
        assertEquals(1, up("toast"))
        card.performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(1, opened)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `press pauses the remaining timeout even before crossing the touch slop`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Network notice", dismissOnTap = false))
        clock.advanceBy(5_000)
        val card = compose.onNodeWithTag("toast")
        card.performTouchInput { down(center) }
        clock.advanceBy(30_000)
        assertEquals(1, up("toast"))
        card.performTouchInput { up() }
        clock.advanceBy(999)
        assertEquals(1, up("toast"))
        clock.advanceBy(1)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `replacement and actionable preemption wait for a finger to leave`() {
        val state = mount(FakeTimer())
        state.show(HapiToastWords(title = "Original", key = "ready", priority = HapiToastPriority.Routine, dismissOnTap = false))
        val card = compose.onNodeWithTag("toast")
        card.performTouchInput { down(center) }
        state.show(HapiToastWords(title = "Replacement", key = "ready", priority = HapiToastPriority.Routine, dismissOnTap = false))
        assertEquals("Original", title())
        card.performTouchInput { up() }
        assertEquals("Replacement", title())

        card.performTouchInput { down(center) }
        state.show(HapiToastWords(title = "Permission Request", priority = HapiToastPriority.Actionable))
        assertEquals("Replacement", title())
        card.performTouchInput { up() }
        assertEquals("Permission Request", title())
        assertEquals(1, up("toast"))
    }

    @Test
    fun `what replaces a toast under the same name starts where it stands - a drag does not carry over`() {
        val state = mount()
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null))
        compose.waitForIdle()

        // Lifted, but not enough to be taken away.
        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center - Offset(0f, 26.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        state.show(HapiToastWords(title = "Stopped", key = "the stop", durationMs = null))
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top, "the new one stands in the old one's place, not lifted by its drag")
        assertEquals("Stopped", title())

        // And it is a deliberate touch's target as ever.
        compose.onNodeWithTag("toast-title", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"), "a fresh card is still taken down by a deliberate touch")
    }

    @Test
    fun `a toast dragged away stops its own time - one shown again under the name is not taken down by it`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Stopping", key = "the stop"))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold of the tallest card, still on the screen.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, up("toast"))

        // Its time was up long since: nothing it left behind takes the new one down.
        clock.advanceBy(60_000)
        compose.waitForIdle()
        state.show(HapiToastWords(title = "Stopped", key = "the stop"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up")
        clock.advanceBy(2)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `accessibility can dismiss it without opening anything`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onOpen = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performSemanticsAction(SemanticsActions.Dismiss)
        compose.waitForIdle()
        assertEquals(0, touched, "dismissing is not the touch that opens it")
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a word may be told to leave the toast up - the notice of a stop says the next thing in its place`() {
        val state = mount()
        var forced = 0
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null, actionDismisses = false, action = HapiToastAction("Force stop") { forced += 1 }))
        compose.waitForIdle()
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(1, forced)
        assertEquals(1, up("toast"))
    }

    @Test
    fun `a persistent stop is parked during actionable alerts and resumes with its latest action`() {
        val clock = FakeTimer()
        val state = mount(clock)
        var forced = 0
        fun stop(title: String, action: HapiToastAction) = HapiToastWords(
            title = title, key = "stop", durationMs = null, actionDismisses = false, action = action,
        )
        state.show(stop("Stopping", HapiToastAction("Force stop") { forced += 1 }))
        state.show(HapiToastWords(title = "Permission request", priority = HapiToastPriority.Actionable))
        assertEquals("Permission request", title())
        state.show(stop("Still stopping", HapiToastAction("Force stop") { forced += 2 }))

        compose.onNodeWithTag("toast-review").performClick()
        compose.onNodeWithText("Still stopping").assertIsDisplayed()
        compose.onNodeWithText("Force stop").performClick()
        assertEquals(2, forced)
        assertEquals("Permission request", title())

        clock.advanceBy(6_000)
        assertEquals("Still stopping", title())
        assertEquals(0, up("toast-review"))
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        assertEquals(4, forced)
    }

    @Test
    fun `an actionable burst keeps FIFO and shows bounded overflow review with a source shortcut`() {
        val state = mount(FakeTimer())
        var opened = -1
        var sourceOpened = 0
        val source = HapiToastOverflowSource("hub:overflow") { sourceOpened++ }
        fun alert(number: Int, title: String = "Alert $number") = HapiToastWords(
            title = title, key = "hub:$number", priority = HapiToastPriority.Actionable,
            onOpen = { opened = number }, overflowSource = source,
        )
        for (number in 0..32) state.show(alert(number))
        state.show(alert(32, "Updated alert 32"))
        assertEquals("Alert 0", title())
        assertEquals(1, up("toast"))
        compose.onNodeWithTag("toast-review").performClick()
        assertEquals(16, state.reviewNotices.size)
        assertEquals(8, state.overflowGroups.single().count)
        assertEquals("Updated alert 32", state.reviewNotices.first().words.title)
        compose.onNodeWithText("Open sessions").performClick()
        assertEquals(1, sourceOpened)
        assertEquals(8, state.overflowGroups.single().count, "navigating does not silently clear the summary")

        compose.onNodeWithTag("toast-review").performClick()
        compose.onAllNodesWithTag("toast-review-open")[0].performClick()
        assertEquals(32, opened)
        assertEquals(15, state.reviewNotices.size)
        compose.onNodeWithTag("toast").performSemanticsAction(SemanticsActions.Dismiss)
        assertEquals("Alert 1", title())
        state.dismissMatching { it.startsWith("hub:") }
        assertEquals(0, up("toast-review"), "changing Hub purges its overflow and recovery callbacks")
    }

    @Test
    fun `a stop arriving under queue pressure is not an overflow eviction victim`() {
        val clock = FakeTimer()
        val state = mount(clock)
        repeat(20) { state.show(HapiToastWords(title = "Urgent $it", priority = HapiToastPriority.Actionable)) }
        var forced = false
        state.show(HapiToastWords(
            title = "Stopping", key = "stop", durationMs = null, action = HapiToastAction("Force stop") { forced = true },
        ))
        repeat(20) { state.show(HapiToastWords(title = "Urgent later $it", priority = HapiToastPriority.Actionable)) }
        assertEquals("Stopping", state.parked?.words?.title)
        assertEquals("Urgent 0", title())
        clock.advanceBy(54_000)
        assertEquals("Stopping", title())
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        assertTrue(forced)
    }

    @Test
    fun `lifecycle pauses the front and keeps the queued timeout whole`() {
        val clock = FakeTimer()
        val owner = TestOwner()
        val state = mount(clock, owner)
        compose.runOnIdle { owner.lifecycle.currentState = Lifecycle.State.RESUMED }
        state.show(HapiToastWords(title = "Front"))
        state.show(HapiToastWords(title = "Queued", priority = HapiToastPriority.Actionable))
        clock.advanceBy(4_000)
        compose.runOnIdle { owner.lifecycle.currentState = Lifecycle.State.CREATED }
        clock.advanceBy(120_000)
        assertEquals("Front", title())

        compose.runOnIdle { owner.lifecycle.currentState = Lifecycle.State.RESUMED }
        clock.advanceBy(1_999)
        assertEquals("Front", title())
        clock.advanceBy(1)
        assertEquals("Queued", title())
        clock.advanceBy(5_999)
        assertEquals("Queued", title())
        clock.advanceBy(1)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `keyboard focus pauses a persistent stop without starving a waiting actionable`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Stopping", durationMs = null, action = HapiToastAction("Force stop") {}))
        compose.onNodeWithTag("toast").performSemanticsAction(SemanticsActions.RequestFocus)
        state.show(HapiToastWords(title = "Permission request", priority = HapiToastPriority.Actionable))
        clock.advanceBy(29_999)
        assertEquals("Stopping", title())
        clock.advanceBy(1)
        assertEquals("Permission request", title())
    }

    @Test
    fun `Android accessibility timeout extension does not restart elapsed display time`() {
        val clock = FakeTimer()
        val owner = TestOwner()
        val state = mount(clock, owner)
        val manager = RuntimeEnvironment.getApplication().getSystemService(AccessibilityManager::class.java)!!
        compose.runOnIdle { owner.lifecycle.currentState = Lifecycle.State.RESUMED }
        state.show(HapiToastWords(title = "Permission request", priority = HapiToastPriority.Actionable))
        clock.advanceBy(4_000)
        compose.runOnIdle {
            owner.lifecycle.currentState = Lifecycle.State.CREATED
            shadowOf(manager).setInteractiveUiTimeout(15_000)
            owner.lifecycle.currentState = Lifecycle.State.RESUMED
        }
        clock.advanceBy(10_999)
        assertEquals("Permission request", title())
        clock.advanceBy(1)
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a repeated actionable does not extend the turn ahead of another actionable`() {
        val clock = FakeTimer()
        val state = mount(clock)
        fun actionable(title: String, key: String) = HapiToastWords(title = title, key = key, priority = HapiToastPriority.Actionable)
        state.show(actionable("First", "first"))
        state.show(actionable("Second", "second"))
        clock.advanceBy(5_999)
        state.show(actionable("First updated", "first"))
        assertEquals("First updated", title())
        clock.advanceBy(1)
        assertEquals("Second", title())
    }

    @Test
    fun `dismissAll takes the strip down`() {
        val state = mount()
        state.show(HapiToastWords(title = "One", key = "a"))
        state.show(HapiToastWords(title = "Two"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        state.dismissAll()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertTrue(state.toasts.isEmpty())
    }
}
