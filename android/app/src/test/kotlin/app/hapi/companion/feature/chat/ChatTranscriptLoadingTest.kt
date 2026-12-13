package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.DisconnectReason
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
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
class ChatTranscriptLoadingTest {
    @get:Rule val compose = createComposeRule()

    private val blocks = (1..30).map { i ->
        AgentTextBlock(
            id = "m-$i", localId = null, createdAt = i.toLong(), invokedAt = i.toLong(),
            text = "Reply $i. " + "Continue with the transcript. ".repeat(6), meta = null,
        )
    }
    private val state = mutableStateOf(ChatUiState(
        sessionId = "loading-test", header = ChatHeaderUi("Conversation", active = true, thinking = false),
        flavor = null, basePath = null, blocks = blocks, permissionOverrides = emptyMap(),
        hasMore = false, isSyncingTail = false, isInitialLoading = false, loadFailed = false,
        warning = null, tailRevision = 0,
    ))
    private val listState = LazyListState()
    private val reading = TranscriptReadingState(followsTail = true)
    private val paging = mutableStateOf(ChatHistoryPagingState())
    private val connectionNotice = mutableStateOf(false)
    private var olderRetries = 0

    @Test
    fun `cached tail stays on screen and only a slow sync gets an inline status with no extra lazy item`() {
        mount()
        compose.onNodeWithTag("chat-row-m-30").assertIsDisplayed()
        compose.mainClock.autoAdvance = false
        compose.runOnIdle { state.value = state.value.copy(isSyncingTail = true) }
        compose.mainClock.advanceTimeBy(600)
        tailStatus().assertDoesNotExist()
        compose.runOnIdle { state.value = state.value.copy(isSyncingTail = false) }
        compose.mainClock.advanceTimeBy(700)
        tailStatus().assertDoesNotExist()

        compose.runOnIdle { state.value = state.value.copy(isSyncingTail = true) }
        compose.mainClock.advanceTimeBy(600)
        tailStatus().assertDoesNotExist()
        compose.mainClock.advanceTimeBy(600)
        stepFrames()
        tailStatus().assertIsDisplayed()
        compose.onNodeWithTag("chat-row-m-30").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(31, listState.layoutInfo.totalItemsCount)
            assertEquals(30, listState.layoutInfo.visibleItemsInfo.last().index)
            assertTrue(reading.followsTail)
            assertFalse(listState.canScrollForward)
        }
    }

    @Test
    fun `older paging and history position never show the tail status or a second older retry`() {
        reading.followsTail = false
        paging.value = ChatHistoryPagingState(phase = ChatHistoryPagingState.Phase.Loading)
        state.value = state.value.copy(hasMore = true, isLoadingOlder = true, isSyncingTail = true)
        mount()
        compose.mainClock.autoAdvance = false
        val before = compose.runOnIdle { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
        compose.mainClock.advanceTimeBy(1_200)
        tailStatus().assertDoesNotExist()
        compose.onNodeWithText("Loading older messages…").assertIsDisplayed()
        compose.runOnIdle {
            paging.value = paging.value.copy(phase = ChatHistoryPagingState.Phase.Failed)
            state.value = state.value.copy(
                isLoadingOlder = false,
                isSyncingTail = false,
                pageLoadError = ChatPageLoadError(ChatPageLoadError.Kind.OLDER),
            )
        }
        stepFrames()
        compose.onNodeWithTag("chat-history").performClick()
        compose.runOnIdle {
            assertEquals(1, olderRetries)
            assertEquals(before, listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset)
            assertFalse(reading.followsTail)
        }
    }

    @Test
    fun `an active connection notice or a local failure immediately takes priority over quiet sync`() {
        state.value = state.value.copy(isSyncingTail = true)
        mount()
        compose.mainClock.autoAdvance = false
        compose.mainClock.advanceTimeBy(1_200)
        stepFrames()
        tailStatus().assertIsDisplayed()
        compose.runOnIdle { connectionNotice.value = true }
        stepFrames()
        tailStatus().assertDoesNotExist()
        compose.runOnIdle {
            connectionNotice.value = false
            state.value = state.value.copy(tailLoadFailed = true)
        }
        compose.mainClock.advanceTimeBy(1_200)
        tailStatus().assertDoesNotExist()
    }

    @Test
    fun `a connection card can appear and clear without shifting the current history row`() {
        reading.followsTail = false
        val topHeight = mutableStateOf(0)
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Column(Modifier.height(560.dp)) {
                    Box(Modifier.height(if (connectionNotice.value) 120.dp else 56.dp)
                        .onSizeChanged { topHeight.value = it.height })
                    ChatTranscript(
                        state = state.value, paging = paging.value, jumpToken = 0,
                        jumpingLatest = false,
                        onViewport = { _, _ -> }, onLayout = { _, _ -> },
                        onRetryHistory = {}, onJumpToLatest = {},
                        listState = listState, readingState = reading,
                        headerHeightPx = remember { { topHeight.value } },
                    )
                }
            }
        }
        compose.runOnIdle { listState.requestScrollToItem(8) }
        val row = compose.onNodeWithTag("chat-row-m-10")
        val before = row.fetchSemanticsNode().boundsInRoot.top
        compose.runOnIdle { connectionNotice.value = true }
        val during = row.fetchSemanticsNode().boundsInRoot.top
        assertEquals(before, during, absoluteTolerance = 1f)
        compose.runOnIdle { connectionNotice.value = false }
        val after = row.fetchSemanticsNode().boundsInRoot.top
        assertEquals(before, after, absoluteTolerance = 1f)
        compose.runOnIdle { assertFalse(reading.followsTail) }
    }

    @Test
    fun `only corresponding transport window errors are covered by the connection card`() {
        val offline = ChatConnectionNotice(ChatConnectionKind.OFFLINE)
        val server = ChatConnectionNotice(
            ChatConnectionKind.SERVER, ConnectionFailure(DisconnectReason.TransportError, 502),
        )
        val auth = ChatConnectionNotice(
            ChatConnectionKind.AUTH, ConnectionFailure(DisconnectReason.AuthRefreshFailure, 401),
        )
        assertTrue(chatWindowFailureCoveredByConnection("Connection reset", offline))
        assertTrue(chatWindowFailureCoveredByConnection("Request timed out", offline))
        assertTrue(chatWindowFailureCoveredByConnection("HTTP 502: Bad Gateway", server))
        assertFalse(chatWindowFailureCoveredByConnection("HTTP 503: Unavailable", server))
        assertFalse(chatWindowFailureCoveredByConnection("HTTP 403: offline operation forbidden", offline))
        assertFalse(chatWindowFailureCoveredByConnection("Failed to refresh a merged tool call", offline))
        assertFalse(chatWindowFailureCoveredByConnection("Message tail cursor did not advance", offline))
        assertFalse(chatWindowFailureCoveredByConnection("Connection reset", auth))
        assertFalse(chatWindowFailureCoveredByConnection("Connection reset", null))
        assertFalse(chatWindowFailureCoveredByConnection(null, offline))
    }

    private fun mount() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Box(Modifier.height(420.dp)) {
                    ChatTranscript(
                        state = state.value, paging = paging.value, jumpToken = 0,
                        jumpingLatest = false, higherPriorityNotice = connectionNotice.value,
                        onViewport = { _, _ -> }, onLayout = { _, _ -> },
                        onRetryHistory = { olderRetries++ }, onJumpToLatest = {},
                        listState = listState, readingState = reading,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun stepFrames() = compose.mainClock.advanceTimeBy(64)
    private fun tailStatus() = compose.onNodeWithTag("chat-tail-sync-status", useUnmergedTree = true)
}
