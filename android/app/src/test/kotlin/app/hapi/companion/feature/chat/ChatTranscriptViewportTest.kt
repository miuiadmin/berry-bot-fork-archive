package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ChatTranscriptViewportTest {
    @get:Rule val compose = createComposeRule()

    private val blocks = (1..30).map { i ->
        AgentTextBlock("m-$i", null, i.toLong(), i.toLong(), text = "Reply $i. " + "Transcript row. ".repeat(14), meta = null)
    }
    private val state = mutableStateOf(ChatUiState(
        sessionId = "viewport-test", header = ChatHeaderUi("Conversation", active = true, thinking = false),
        flavor = null, basePath = null, blocks = blocks, permissionOverrides = emptyMap(),
        hasMore = false, isSyncingTail = false, isInitialLoading = false, loadFailed = false,
        warning = null, messageReadFailure = null, tailRevision = 0, readThroughRevision = 4L,
    ))
    private val list = LazyListState()
    private val reading = TranscriptReadingState()
    private val headerTall = mutableStateOf(false)
    private val paging = mutableStateOf(ChatHistoryPagingState())
    private val connectionCoversOlderFailure = mutableStateOf(false)
    private val headerPx = mutableIntStateOf(0)
    private val follows = mutableListOf<Boolean>()
    private val receipts = mutableListOf<Long>()
    private var firstDraw: List<Pair<String, Int>>? = null
    private var firstLayout: List<Pair<String, Int>>? = null

    @Test fun `gesture into the exact bottom never detaches or repeats a receipt`() {
        mount()
        compose.waitUntil(5_000) { !list.isScrollInProgress }
        awaitReceipt()
        compose.runOnIdle {
            assertFalse(list.canScrollForward)
            assertTrue(list.canScrollBackward)
            assertTrue(receipts.isEmpty() || receipts == listOf(4L), "receipts=$receipts")
        }
        transcript().performTouchInput {
            down(Offset(center.x, height * 0.75f))
            moveBy(Offset(0f, -height * 0.35f), delayMillis = 300)
        }
        latest().assertDoesNotExist()
        compose.runOnIdle { assertTrue(reading.followsTail) }
        transcript().performTouchInput { up() }
        latest().assertDoesNotExist()
        awaitReceipt()
        compose.runOnIdle {
            assertEquals(listOf(true), follows)
            assertTrue(receipts.isEmpty() || receipts == listOf(4L))
        }
    }

    @Test fun `moving away captures unseen new rows and a real return displays the new revision`() {
        mount()
        transcript().performTouchInput { swipeDown(startY = height * 0.2f, endY = height * 0.75f, durationMillis = 500) }
        latest().assertIsDisplayed()
        compose.runOnIdle {
            assertFalse(reading.followsTail)
            assertTrue(list.canScrollForward)
            val prompt = UserTextBlock("new", null, 31, 31, "New row", null, null, null, null)
            state.value = state.value.copy(blocks = blocks + prompt, messagesVersion = 1, readThroughRevision = 5L)
        }
        compose.onNodeWithTag("chat-latest-unseen", useUnmergedTree = true).assertIsDisplayed()
        compose.runOnIdle { assertTrue(receipts.isEmpty() || receipts == listOf(4L), "receipts=$receipts") }
        repeat(4) {
            transcript().performTouchInput { swipeUp(startY = height * 0.8f, endY = height * 0.2f, durationMillis = 450) }
        }
        latest().assertDoesNotExist()
        compose.runOnIdle {
            assertTrue(reading.followsTail)
            assertEquals(listOf(true, false, true), follows)
            assertTrue(receipts.isEmpty() || receipts == listOf(4L) || receipts == listOf(4L, 5L), "receipts=$receipts")
        }
    }

    @Test fun `an inset change during an active drag does not consume the gesture or lose compensation`() {
        reading.followsTail = false
        mount()
        compose.runOnIdle { list.requestScrollToItem(12, 20) }
        // Split the gesture: the header relayout and its correction run while a real finger is down.
        transcript().performTouchInput {
            down(Offset(center.x, height * 0.35f))
            moveBy(Offset(0f, height * 0.12f), delayMillis = 250)
        }
        val anchor = compose.runOnIdle {
            assertTrue(list.isScrollInProgress, "the finger must already own the list")
            list.layoutInfo.visibleItemsInfo[1].key
        }
        val before = rowRootOffset(anchor)
        compose.runOnIdle { headerTall.value = true }
        transcript().performTouchInput { advanceEventTime(400); up() }
        assertEquals(before, rowRootOffset(anchor), absoluteTolerance = 1f)
        compose.runOnIdle { headerTall.value = false }
        assertEquals(before, rowRootOffset(anchor), absoluteTolerance = 1f)
        compose.runOnIdle {
            assertFalse(reading.followsTail)
            assertEquals(listOf(false, false), follows)
            assertTrue(receipts.isEmpty())
        }
    }

    @Test fun `inset resize at content start exposes the first row and never creates tail intent`() {
        reading.followsTail = false
        mount()
        compose.runOnIdle { headerTall.value = true }
        compose.onNodeWithTag("chat-row-m-1").assertIsDisplayed()
        compose.runOnIdle {
            assertFalse(list.canScrollBackward)
            assertFalse(reading.followsTail)
            assertTrue(receipts.isEmpty())
        }
    }

    @Test fun `near tail inset growth and shrink preserve the root anchor without marking it read`() {
        // The reader owns a real history anchor very close to the bottom. Growing the viewport
        // on notice removal can backfill before compensation; never apply that movement twice.
        reading.followsTail = false
        headerTall.value = true
        list.requestScrollToItem(30, Int.MAX_VALUE)
        mount()
        val anchor = compose.runOnIdle { list.layoutInfo.visibleItemsInfo[1].key }
        val before = rowRootOffset(anchor)
        compose.runOnIdle { headerTall.value = false }
        assertEquals(before, rowRootOffset(anchor), absoluteTolerance = 1f)
        compose.runOnIdle { headerTall.value = true }
        assertEquals(before, rowRootOffset(anchor), absoluteTolerance = 1f)
        compose.runOnIdle {
            assertFalse(reading.followsTail)
            assertEquals(listOf(false), follows)
            assertTrue(receipts.isEmpty())
        }
    }

    @Test fun `the covered failed history action disappears without shifting the first row`() {
        reading.followsTail = false
        state.value = state.value.copy(hasMore = true)
        paging.value = ChatHistoryPagingState(phase = ChatHistoryPagingState.Phase.Failed)
        mount()
        val history = compose.onNodeWithTag("chat-history")
        history.assertIsDisplayed()
        val before = rowRootOffset("m-1")
        compose.runOnIdle { connectionCoversOlderFailure.value = true }
        history.assertDoesNotExist()
        assertEquals(before, rowRootOffset("m-1"), absoluteTolerance = 1f)
        compose.runOnIdle { connectionCoversOlderFailure.value = false }
        history.assertIsDisplayed()
        assertEquals(before, rowRootOffset("m-1"), absoluteTolerance = 1f)
    }

    @Test fun `first cached draw restores a keyed anchor in the current window before any report`() {
        val offset = with(compose.density) { 9.dp.roundToPx() }
        reading.followsTail = false
        reading.savedAnchorKey = "m-15"
        reading.savedAnchorOffsetPx = offset
        // The state is unpositioned; index zero would paint the old head.
        mount()
        compose.onNodeWithTag("chat-skeleton").assertDoesNotExist()
        compose.waitUntil(5_000) {
            val info = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == "m-15" }
            info != null
        }
        compose.runOnIdle {
            val measured = list.layoutInfo.visibleItemsInfo.map { it.key to it.offset }
            assertTrue(measured.any { it.first == "m-15" }, "Expected the saved anchor in $measured")
            assertFalse(measured.any { it.first == "m-1" }, "Old head visible in $measured")
            assertTrue(follows.isEmpty() || follows == listOf(false), "follows=$follows")
            assertTrue(receipts.isEmpty())
        }
    }

    @Test fun `tail stays pinned in the very same measure pass when a top panel appears`() {
        mount()
        compose.runOnIdle {
            assertTrue(reading.followsTail)
            assertFalse(list.canScrollForward)
        }
        val forwardSeenDuringShrink = mutableListOf<Boolean>()
        compose.mainClock.autoAdvance = false
        compose.runOnIdle { headerTall.value = true }
        // Advance a single frame (layout + draw) BEFORE any async LaunchedEffect correction can run.
        compose.mainClock.advanceTimeByFrame()
        forwardSeenDuringShrink += list.canScrollForward
        val lastItem = list.layoutInfo.visibleItemsInfo.lastOrNull()
        assertEquals("m-30", lastItem?.key, "Bottom row must stay visible on the very first shrink frame")
        assertFalse(forwardSeenDuringShrink.any { it }, "Tail must never drop below viewport on shrink: $forwardSeenDuringShrink")
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        assertFalse(list.canScrollForward)
        latest().assertDoesNotExist()
    }

    private fun mount() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Column(Modifier.height(560.dp)) {
                    Box(Modifier.height(if (headerTall.value) 120.dp else 56.dp)
                        .onSizeChanged { headerPx.intValue = it.height })
                    ChatTranscript(
                        state = state.value, paging = paging.value, jumpToken = 0,
                        jumpingLatest = false, connectionCoversOlderFailure = connectionCoversOlderFailure.value,
                        onViewport = { following, _ -> follows.add(following) },
                        onLayout = { _, _ -> if (firstLayout == null) firstLayout = visibleOffsets() },
                        onRetryHistory = {}, onJumpToLatest = {}, listState = list, readingState = reading,
                        onTailDisplayed = { revision, _ -> revision?.let(receipts::add) },
                        onFirstContentDraw = { if (firstDraw == null) firstDraw = visibleOffsets() },
                        headerHeightPx = remember { { headerPx.intValue } },
                    )
                }
            }
        }
        compose.waitUntil(5_000) { firstDraw != null || firstLayout != null }
        compose.waitForIdle()
    }

    private fun awaitReceipt() {
        compose.mainClock.advanceTimeBy(64)
        compose.waitForIdle()
    }

    private fun visibleOffsets(): List<Pair<String, Int>> =
        list.layoutInfo.visibleItemsInfo.mapNotNull { info -> (info.key as? String)?.let { it to info.offset } }

    private fun rowRootOffset(key: Any): Float {
        // This fixture's transcript starts at the measured header; padding is invariant.
        compose.waitForIdle()
        return compose.runOnIdle {
            (headerPx.intValue + list.layoutInfo.visibleItemsInfo.first { it.key == key }.offset).toFloat()
        }
    }

    private fun transcript() = compose.onNodeWithTag("chat-transcript")
    private fun latest() = compose.onNodeWithTag("chat-latest")
}
