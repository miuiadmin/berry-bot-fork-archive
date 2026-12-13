package app.hapi.companion.feature.chat

import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Test

/**
 * Regressions for the four chat-entry flicker sources observed in 120fps screen capture:
 * 1) Cold entry with summary already knows title, active light, and backgroundTaskCount (SessionStatusPanel).
 * 2) Warm re-entry seeds Frame-0 ChatUiState synchronously (zero skeleton, zero hollow ring, zero +100ms status pop-in).
 * 3) Shared MarkdownRenderCache retains parsed trees across exits (zero 1-frame raw Markdown flash).
 * 4) Leaving a chat keeps its detail warm via unobserveDetail instead of wiping it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatEntryNoFlickerTest {

    private val sid = "berry-agent-p10"

    private fun summaryWithBgTasks(bgTasks: Int = 2) = SessionSummary(
        id = sid,
        active = true,
        activeAt = 2_000,
        updatedAt = 2_000,
        createdAt = 1_000,
        metadata = SessionSummaryMetadata(
            name = "berry-agent-p10",
            path = "/Users/dev/code/berry-agent",
            flavor = "claude",
            machineId = "m1",
        ),
        thinking = false,
        backgroundTaskCount = bgTasks,
    )

    private fun detailWithBgTasks(bgTasks: Int = 2) = Session(
        id = sid,
        namespace = "default",
        seq = 1,
        createdAt = 1_000,
        updatedAt = 2_000,
        active = true,
        activeAt = 2_000,
        metadata = SessionMetadata(
            name = "berry-agent-p10",
            path = "/Users/dev/code/berry-agent",
            host = "mac",
            flavor = "claude",
            machineId = "m1",
        ),
        metadataVersion = 1,
        agentState = null,
        agentStateVersion = 1,
        thinking = false,
        thinkingAt = 0,
        backgroundTaskCount = bgTasks,
    )

    private fun buildVm(
        scope: TestScope,
        api: FakeMessagesApi,
        sessionStore: FakeSessionStore,
        machineStore: FakeMachineStore,
        lastSeenStore: LastSeenStore,
        windows: MessageWindowStores,
        markdownCache: MarkdownRenderCache,
        uiSnapshots: ChatUiSnapshotCache,
    ): ChatViewModel {
        val dispatcher = StandardTestDispatcher(scope.testScheduler)
        val engine = SseEngine(
            baseUrl = "https://hub.example",
            transport = ScriptedTransport(listOf("ok")),
            tokenProvider = { "jwt" },
            scope = scope.backgroundScope,
            nowMs = { scope.testScheduler.currentTime },
        )
        return ChatViewModel(
            sessionId = sid,
            api = api,
            sessionStore = sessionStore,
            machineStore = machineStore,
            lastSeenStore = lastSeenStore,
            messageWindows = windows,
            sseEngine = engine,
            syncTargets = StoreSyncTargets(sessionStore, machineStore, scope.backgroundScope, windows),
            scope = scope.backgroundScope,
            pipelineDispatcher = dispatcher,
            pipelineIntervalMs = 0,
            uiDispatcher = dispatcher,
            wireDispatcher = dispatcher,
            markdownCache = markdownCache,
            uiSnapshots = uiSnapshots,
        )
    }

    @Test
    fun `cold entry seeds header and session status from summary before detail loads`() = runTest {
        val api = FakeMessagesApi()
        val sessionStore = FakeSessionStore().apply {
            summaries.value = listOf(summaryWithBgTasks(bgTasks = 2))
            detailToLoad = detailWithBgTasks(bgTasks = 2)
        }
        val machineStore = FakeMachineStore()
        val lastSeenStore = LastSeenStore(backgroundScope)
        val windows = MessageWindowStores(api, backgroundScope)
        val vm = buildVm(this, api, sessionStore, machineStore, lastSeenStore, windows, MarkdownRenderCache(), ChatUiSnapshotCache())

        // Synchronously on Frame 0 (before start() or GET /sessions/:id):
        val frame0 = vm.uiState.value
        assertEquals("berry-agent-p10", frame0.header.title)
        assertTrue(frame0.header.active, "Active status light must not flash hollow grey on Frame 0")
        assertEquals("claude", frame0.header.agentLabel)
        assertNotNull(frame0.sessionStatus, "SessionStatusPanel must not pop in 100ms late when summary knows backgroundTaskCount > 0")
        assertEquals(2, frame0.sessionStatus?.undiscoveredTerminalCount)
        vm.stop()
    }

    @Test
    fun `warm re-entry paints cached blocks, detail, status panel and parsed markdown on frame zero`() = runTest {
        val replyMarkdown = "- **② 设置选择器贴底落码**：进行中。\n- `0.1.1-alpha.26` 已发布。"
        val api = FakeMessagesApi().apply {
            tailResponses += MessagesResponse(
                messages = listOf(agentMessage("m-1", seq = 1, at = 1_500, text = replyMarkdown)),
                page = page("latest", hasMore = false, nextBeforeAt = 1_500, nextBeforeSeq = 1),
            )
        }
        val sessionStore = FakeSessionStore().apply {
            summaries.value = listOf(summaryWithBgTasks(bgTasks = 2))
            detailToLoad = detailWithBgTasks(bgTasks = 2)
        }
        val machineStore = FakeMachineStore()
        val lastSeenStore = LastSeenStore(backgroundScope)
        val windows = MessageWindowStores(api, backgroundScope)
        val sharedMarkdown = MarkdownRenderCache()
        val sharedSnapshots = ChatUiSnapshotCache()

        // First visit: opens chat, loads messages + detail, and renders Markdown into shared cache.
        val first = buildVm(this, api, sessionStore, machineStore, lastSeenStore, windows, sharedMarkdown, sharedSnapshots)
        first.start()
        val rendered = first.uiState.first { it.blocks.isNotEmpty() && !it.isInitialLoading && it.sessionStatus != null }
        assertFalse(rendered.isInitialLoading)
        sharedMarkdown.document(replyMarkdown, publish = true)

        // Exit chat (calls unobserveDetail, keeps detail + snapshot + markdown warm).
        first.stop()
        advanceUntilIdle()
        assertNotNull(sessionStore.currentDetail(sid), "Exiting chat must not discard warm detail")

        // Second visit (brand-new ChatViewModel, simulating Back → tap session again):
        val second = buildVm(this, api, sessionStore, machineStore, lastSeenStore, windows, sharedMarkdown, sharedSnapshots)
        // Synchronously on Frame 0 — BEFORE start() is even called:
        val frame0 = second.uiState.value
        assertFalse(frame0.isInitialLoading, "Warm re-entry must never flash ChatSkeleton")
        assertEquals(1, frame0.blocks.size)
        assertEquals("berry-agent-p10", frame0.header.title)
        assertTrue(frame0.header.active)
        assertNotNull(frame0.sessionStatus, "Warm re-entry must keep SessionStatusPanel from Frame 0")
        assertNotNull(second.markdownCache.cached(replyMarkdown), "Shared Markdown cache must hit synchronously on re-entry")
        second.stop()
    }
}
