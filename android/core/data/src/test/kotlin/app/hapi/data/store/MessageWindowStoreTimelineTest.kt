package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.INITIAL_PAGE_SIZE
import app.hapi.protocol.window.MAX_BUFFERED_BYTES
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.NewerLoadOutcome
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.PAGE_SIZE
import app.hapi.protocol.window.PersistedMessageWindow
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SingleMessageResponse
import app.hapi.protocol.wire.TruncatedContentMeta
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class MessageWindowStoreTimelineTest {

    @get:Rule
    val temp = TemporaryFolder()

    private fun row(
        seq: Long,
        text: String = seq.toString(),
        rev: Long? = null,
        truncated: TruncatedContentMeta? = null,
    ): DecryptedMessage = DecryptedMessage(
        id = "r$seq",
        seq = seq,
        createdAt = seq * 10L,
        invokedAt = OptionalField.Present(seq * 10L),
        contentRevision = rev,
        truncatedContent = truncated,
        content = buildJsonObject {
            put("role", "user")
            putJsonObject("content") {
                put("type", "text")
                put("text", text)
            }
        },
    )

    private fun numbers(start: Long, end: Long): List<Long> = (start..end).toList()

    private fun textOf(msg: app.hapi.protocol.window.WindowMessage): String? {
        val outer = msg.wire.content as? JsonObject ?: return null
        val content = outer["content"] as? JsonObject ?: return null
        return (content["text"] as? JsonPrimitive)?.contentOrNull
    }

    /** Synthetic Hub matching Web's `hub(head, payload)` test fixture. */
    private inner class FakeHub(
        var head: Long,
        private val payload: String = "",
        var epoch: Long = 1L,
        private val truncatedSeqs: Set<Long> = emptySet(),
    ) : MessagesApi {
        val queries = mutableListOf<MessagesQuery>()
        private val overrides = ArrayDeque<suspend (MessagesQuery) -> MessagesResponse>()
        var singleMessageHandler: (suspend (String) -> SingleMessageResponse?)? = null

        private fun makeRow(seq: Long): DecryptedMessage = row(
            seq = seq,
            text = payload.ifEmpty { seq.toString() },
            truncated = if (seq in truncatedSeqs) TruncatedContentMeta(9999L, listOf("text")) else null,
        )

        fun enqueueOverride(block: suspend (MessagesQuery) -> MessagesResponse) {
            overrides.addLast(block)
        }

        fun defaultRead(query: MessagesQuery): MessagesResponse {
            val upper = when (query) {
                is MessagesQuery.After -> minOf(head, query.untilSeq ?: head)
                else -> head
            }
            val limit = query.limit
            return when (query) {
                is MessagesQuery.After -> {
                    val start = query.afterSeq + 1L
                    val end = minOf(query.afterSeq + limit, upper)
                    val msgs = if (start <= end) (start..end).map(::makeRow) else emptyList()
                    MessagesResponse(
                        messages = msgs,
                        page = MessagesPage(
                            direction = "after",
                            limit = limit,
                            epoch = epoch,
                            reset = false,
                            nextAfterAt = end * 10L,
                            nextAfterSeq = end,
                            snapshotHeadAt = upper * 10L,
                            snapshotHeadSeq = upper,
                            hasMore = end < upper,
                        ),
                    )
                }
                is MessagesQuery.Before -> {
                    val end = query.beforeSeq - 1L
                    val start = maxOf(1L, end - limit + 1L)
                    val msgs = if (start <= end) (start..end).map(::makeRow) else emptyList()
                    MessagesResponse(
                        messages = msgs,
                        page = MessagesPage(
                            direction = "before",
                            limit = limit,
                            epoch = epoch,
                            reset = false,
                            nextBeforeAt = start * 10L,
                            nextBeforeSeq = start,
                            snapshotHeadAt = upper * 10L,
                            snapshotHeadSeq = upper,
                            hasMore = start > 1L,
                        ),
                    )
                }
                else -> {
                    val end = upper
                    val start = maxOf(1L, end - limit + 1L)
                    val msgs = if (start <= end) (start..end).map(::makeRow) else emptyList()
                    MessagesResponse(
                        messages = msgs,
                        page = MessagesPage(
                            direction = "latest",
                            limit = limit,
                            epoch = epoch,
                            reset = false,
                            nextBeforeAt = start * 10L,
                            nextBeforeSeq = start,
                            snapshotHeadAt = upper * 10L,
                            snapshotHeadSeq = upper,
                            hasMore = start > 1L,
                            readThroughRevision = upper,
                        ),
                    )
                }
            }
        }

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            queries += query
            if (overrides.isNotEmpty()) {
                return overrides.removeFirst().invoke(query)
            }
            return defaultRead(query)
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>) =
            QueuedStateResponse(emptyList(), emptyList())

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null

        override suspend fun getMessage(sessionId: String, messageId: String): SingleMessageResponse? =
            singleMessageHandler?.invoke(messageId)
    }

    // ----------------------------------------- 1. SSE gap does not certify --

    @Test
    fun `observing SSE ahead of verifiedThrough does not certify missed intervals for 102, 302, and 1102`() = runTest {
        for (targetHead in listOf(102L, 302L, 1102L)) {
            val hub = FakeHub(head = 100L)
            val store = MessageWindowStore("s-$targetHead", hub, backgroundScope)
            store.syncTail()
            store.setViewMode(MessageViewMode.History)

            hub.head = targetHead
            store.ingestSseMessages(listOf(row(targetHead).asWindowMessage()))
            assertTrue(store.rawState.value.messages.any { it.seq == targetHead })
            assertTrue(store.needsReconcile(), "SSE jump to $targetHead must stay provisional")
            assertNull(store.state.value.readThroughRevision)

            if (targetHead == 302L) {
                store.recoverAfterGapResume()
            } else {
                store.syncTail()
            }

            val firstCatchUp = assertIs<MessagesQuery.After>(hub.queries[1])
            assertEquals(100L, firstCatchUp.afterSeq)
            assertEquals(1000L, firstCatchUp.afterAt)
            assertEquals(numbers(81L, targetHead), store.rawState.value.messages.mapNotNull { it.seq })
            assertFalse(store.needsReconcile())
            if (targetHead > 300L) {
                val secondCatchUp = assertIs<MessagesQuery.After>(hub.queries[2])
                assertEquals(targetHead, secondCatchUp.untilSeq)
                assertEquals(targetHead * 10L, secondCatchUp.untilAt)
            }
        }
    }

    // ----------------------------------- 2. All 6 concurrent interleavings --

    @Test
    fun `all 6 older + tail + stream interleavings (OTS, OST, TOS, TSO, SOT, STO) converge cleanly`() = runTest {
        for (order in listOf("OTS", "OST", "TOS", "TSO", "SOT", "STO")) {
            val hub = FakeHub(head = 100L)
            val store = MessageWindowStore("interleave-$order", hub, backgroundScope)
            store.syncTail()
            store.setViewMode(MessageViewMode.History)

            val olderGate = CompletableDeferred<Unit>()
            val tailGate = CompletableDeferred<Unit>()
            hub.enqueueOverride { query ->
                val page = hub.defaultRead(query)
                olderGate.await()
                page
            }
            hub.enqueueOverride { query ->
                val page = hub.defaultRead(query)
                tailGate.await()
                page
            }

            val older = async { store.fetchOlder() }
            runCurrent()
            hub.head = 101L
            val tail = launch { store.syncTail() }
            runCurrent()

            for (step in order) {
                when (step) {
                    'S' -> store.ingestSseMessages(listOf(row(102L).asWindowMessage()))
                    'O' -> {
                        olderGate.complete(Unit)
                        val outcome = older.await()
                        assertIs<OlderLoadOutcome.Applied>(outcome, "order=$order older must apply")
                    }
                    'T' -> {
                        tailGate.complete(Unit)
                        tail.join()
                    }
                }
            }

            assertEquals(numbers(1L, 102L), store.rawState.value.messages.mapNotNull { it.seq }, "order=$order")
            hub.head = 102L
            store.syncTail()
            val lastAfter = assertIs<MessagesQuery.After>(hub.queries.last())
            assertEquals(101L, lastAfter.afterSeq, "order=$order must resume from verifiedThrough=101, not SSE 102")
            assertEquals(1010L, lastAfter.afterAt)
        }
    }

    // ----------------------------------------- 3. 2,000-row long history --

    @Test
    fun `2000-row long history navigates cached middle and returns with zero network calls`() = runTest {
        val hub = FakeHub(head = 2000L)
        val store = MessageWindowStore("long-2000", hub, backgroundScope)
        store.syncTail()
        store.setViewMode(MessageViewMode.History)

        repeat(10) {
            assertIs<OlderLoadOutcome.Applied>(store.fetchOlder())
        }
        assertEquals(numbers(1L, 2000L), store.rawState.value.messages.mapNotNull { it.seq })

        val firstView = store.state.value
        assertTrue(firstView.messages.size <= 800)
        assertEquals("r381", firstView.messages[380].id)
        assertTrue(firstView.hasMoreNewer)

        hub.head = 2002L
        store.ingestSseMessages(listOf(row(2002L).asWindowMessage()))
        store.syncTail()
        assertEquals("r381", store.state.value.messages[380].id)
        assertEquals(numbers(1L, 2002L), store.rawState.value.messages.mapNotNull { it.seq })

        hub.queries.clear()
        var steps = 0
        while (steps < 12 && store.state.value.hasMoreNewer) {
            steps += 1
            val current = store.state.value
            val anchor = current.messages[current.messages.size - 3].id
            val outcome = store.fetchNewer(resolvePreserveMessageId = { anchor })
            assertFalse(outcome is NewerLoadOutcome.Stopped)
            assertTrue(store.state.value.messages.any { it.id == anchor })
            assertEquals(current.historyVersion + 1L, store.state.value.historyVersion)
        }
        assertFalse(store.state.value.hasMoreNewer)
        store.setViewMode(MessageViewMode.Tail)
        assertEquals(2002L, store.state.value.messages.last().seq)

        store.setViewMode(MessageViewMode.History)
        val before = store.state.value
        var checkedVersion: Long? = null
        val older = store.fetchOlder(onBeforeApply = { v -> checkedVersion = v; true })
        assertIs<OlderLoadOutcome.Applied>(older)
        assertEquals(before.historyVersion + 1L, checkedVersion)
        assertTrue(store.state.value.messages.first().seq!! < before.messages.first().seq!!)
        assertTrue(hub.queries.isEmpty(), "cached slice navigation must make zero network calls")
    }

    // ----------------------------------------- 4. >5 MiB PinnedHistory --

    private suspend fun kotlinx.coroutines.test.TestScope.pressuredHistory(
        truncatedSeqs: Set<Long> = emptySet(),
    ): Pair<FakeHub, MessageWindowStore> {
        val hub = FakeHub(head = 2000L, payload = "x".repeat(4096), truncatedSeqs = truncatedSeqs)
        val store = MessageWindowStore("pressure", hub, backgroundScope)
        store.syncTail()
        store.setViewMode(MessageViewMode.History)
        repeat(8) {
            assertIs<OlderLoadOutcome.Applied>(store.fetchOlder())
        }
        assertNotNull(store.rawState.value.pinned, "8 pages of 4K-char rows must spill into PinnedHistory")
        assertEquals(381L, store.state.value.messages.first().seq)
        assertTrue(store.state.value.hasMoreNewer)
        hub.queries.clear()
        return hub to store
    }

    @Test
    fun `pinned history keeps reference stability across live catch-up, gap recovery, and tailOnly overflow`() = runTest {
        val (hub, store) = pressuredHistory()
        val pinnedView = store.state.value

        hub.head = 2002L
        store.ingestSseMessages(listOf(row(2002L).asWindowMessage()))
        store.syncTail()
        assertEquals(2000L, assertIs<MessagesQuery.After>(hub.queries[0]).afterSeq)
        assertEquals(listOf(2000L, 2001L, 2002L), store.rawState.value.messages.takeLast(3).mapNotNull { it.seq })

        hub.head = 2003L
        store.recoverAfterGapResume()
        val afterGap = store.state.value
        assertSame(pinnedView.messages, afterGap.messages)
        assertEquals(pinnedView.messagesVersion, afterGap.messagesVersion)
        assertNull(afterGap.readThroughRevision)
        assertFalse(afterGap.requiresLatestReset)
        assertTrue(afterGap.hasMoreNewer)

        // Long gap exceeding MAX_CATCH_UP_PAGES = 3 triggers tailOnly Latest(200) without touching pinned!
        hub.queries.clear()
        hub.head = 3100L
        store.syncTail()
        assertSame(pinnedView.messages, store.state.value.messages)
        assertEquals(3100L, store.rawState.value.messages.last().seq)
        assertEquals(4, hub.queries.size)
        assertEquals(MessagesQuery.Latest(limit = PAGE_SIZE), hub.queries[3])
        assertTrue(store.state.value.hasMoreNewer)

        // Jumping back to Tail reveals the freshly caught-up live head
        store.setViewMode(MessageViewMode.Tail)
        assertEquals(3100L, store.state.value.messages.last().seq)
    }

    @Test
    fun `pinned history pages evicted middle and zero-network stitches into verified tail`() = runTest {
        val (hub, store) = pressuredHistory()
        val beforeLast = store.state.value.messages.last().seq!!
        assertIs<OlderLoadOutcome.Applied>(store.fetchOlder())
        assertEquals(381L, assertIs<MessagesQuery.Before>(hub.queries[0]).beforeSeq)
        assertTrue(store.state.value.messages.last().seq!! < beforeLast)

        val observed = store.state.value.messages.mapNotNull { it.seq }.toMutableSet()
        for (page in 0 until 12) {
            if (!store.state.value.hasMoreNewer) break
            val msgs = store.state.value.messages
            val anchor = msgs[msgs.size - 5].id
            val reading = async { store.fetchNewer(resolvePreserveMessageId = { anchor }) }
            if (page == 0) {
                hub.head = 2002L
                store.syncTail()
            }
            val outcome = reading.await()
            assertFalse(outcome is NewerLoadOutcome.Stopped)
            val view = store.state.value
            assertTrue(view.messages.any { it.id == anchor })
            observed.addAll(view.messages.mapNotNull { it.seq })
        }
        assertFalse(store.state.value.hasMoreNewer)
        assertEquals(numbers(181L, 2002L), observed.sorted())
        // 1981..2000 were already in the verified live tail: cachedForwardPage stitched with zero GET!
        assertFalse(hub.queries.any { it is MessagesQuery.After && it.afterSeq == 1980L })
        assertTrue(hub.queries.any { it is MessagesQuery.After && it.afterSeq == 2000L })
    }

    @Test
    fun `late SSE edit and loadFullMessage update pinned rows without polluting live tail`() = runTest {
        val (hub, store) = pressuredHistory(truncatedSeqs = setOf(401L))

        val edited = row(400L, text = "corrected").asWindowMessage()
        store.ingestSseMessages(listOf(edited))
        assertEquals("corrected", textOf(store.state.value.messages.first { it.seq == 400L }))
        store.syncTail()
        assertEquals("corrected", textOf(store.state.value.messages.first { it.seq == 400L }))
        assertFalse(store.rawState.value.messages.any { it.seq == 400L })

        // Row 401 arrived truncated and spilled into pinned; loadFullMessage expands it in place!
        assertNotNull(store.state.value.messages.first { it.id == "r401" }.wire.truncatedContent)
        hub.singleMessageHandler = { id ->
            if (id == "r401") SingleMessageResponse(row(401L, text = "full-expanded-body")) else null
        }
        val expanded = store.loadFullMessage("r401")
        assertNotNull(expanded)
        assertEquals("full-expanded-body", textOf(store.state.value.messages.first { it.id == "r401" }))
        assertNull(store.state.value.messages.first { it.id == "r401" }.wire.truncatedContent)
    }

    @Test
    fun `authoritative epoch reset and explicit tail jump cancel slow pinned reader fills`() = runTest {
        val (hub1, store1) = pressuredHistory()
        val hang = CompletableDeferred<MessagesResponse>()
        hub1.enqueueOverride { hang.await() }
        hub1.enqueueOverride {
            val fresh = FakeHub(head = 4L, epoch = 2L).defaultRead(MessagesQuery.Latest(PAGE_SIZE))
            fresh.copy(page = fresh.page.copy(reset = true))
        }
        val pendingFill = async { store1.fetchNewer() }
        runCurrent()
        store1.syncTail()
        assertIs<NewerLoadOutcome.Stopped>(pendingFill.await())
        assertEquals(listOf(1L, 2L, 3L, 4L), store1.state.value.messages.mapNotNull { it.seq })
        assertNull(store1.rawState.value.pinned)

        // Explicit jump to tail cancels slow fill without losing concurrent tail update
        val (hub2, store2) = pressuredHistory()
        val hang2 = CompletableDeferred<MessagesResponse>()
        hub2.enqueueOverride { hang2.await() }
        val fill2 = async { store2.fetchNewer() }
        runCurrent()
        hub2.head = 2004L
        store2.syncTail()
        assertFalse(fill2.isCompleted, "non-exclusive tail tick must not cancel pinned fill")
        store2.setViewMode(MessageViewMode.Tail)
        assertEquals(NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated), fill2.await())
        assertEquals(2004L, store2.state.value.messages.last().seq)
    }

    // ----------------------------------------- 5. Slow REST vs fast SSE --

    @Test
    fun `fast SSE edit beats slow REST copy and keeps readThroughRevision masked while provisional`() = runTest {
        val hub = FakeHub(head = 100L)
        val store = MessageWindowStore("slow-rest", hub, backgroundScope)
        store.syncTail()

        hub.head = 101L
        val releaseRest = CompletableDeferred<Unit>()
        hub.enqueueOverride { query ->
            val stalePage = hub.defaultRead(query) // text = "101"
            releaseRest.await()
            stalePage
        }
        val sync = launch { store.syncTail() }
        runCurrent()

        store.ingestSseMessages(listOf(row(101L, text = "newer-sse", rev = 200L).asWindowMessage()))
        assertNull(store.state.value.readThroughRevision)
        releaseRest.complete(Unit)
        sync.join()

        assertEquals("newer-sse", textOf(store.state.value.messages.last()))
    }

    // ----------------------------------------- 6. WindowSnapshots throttle --

    @Test
    fun `WindowSnapshots leading-armed throttle persists under continuous streaming without starvation`() = runTest {
        val dir = temp.newFolder()
        val snapshots = WindowSnapshots(
            dir = dir,
            io = Dispatchers.Unconfined,
            scope = backgroundScope,
            debounceMs = 2_000L,
        )

        // Stream a frame every 100ms for 4,500ms (45 frames).
        // A naive trailing debounce would cancel every 100ms and write 0 times!
        // A leading-armed throttle writes at t=2000ms and t=4000ms.
        for (tick in 0 until 45) {
            snapshots.save(
                "streaming-session",
                PersistedMessageWindow(
                    messages = listOf(row(tick.toLong() + 1L).asWindowMessage()),
                    epoch = 1L,
                    verifiedThroughAt = (tick + 1L) * 10L,
                    verifiedThroughSeq = tick + 1L,
                ),
            )
            advanceTimeBy(100L)
            runCurrent()
        }
        assertEquals(2, snapshots.diskWriteCount, "continuous streaming must still persist every 2000ms")

        val diskReader = WindowSnapshots(dir = dir, io = Dispatchers.Unconfined)
        val persisted = assertNotNull(diskReader.load("streaming-session"))
        assertEquals(40L, persisted.verifiedThroughSeq)
    }

    // -------------------- 7. WarmSessionCache, Coordinator & coldPaint ----

    @Test
    fun `WarmSessionCache enforces budget, index-only hasVersion, isolation, and coldPaint`() = runTest {
        var now = 1_000L
        val root = temp.newFolder()
        val snapshotDir = root.resolve("windows")
        val warmDir = root.resolve("warm-windows")
        val snapshots = WindowSnapshots(snapshotDir, io = Dispatchers.Unconfined)
        val warmCache = WarmSessionCache(
            dir = warmDir,
            budget = WarmBudget(perScope = 3, perWindowBytes = 10_000L, totalBytes = 12_000L),
            io = Dispatchers.Unconfined,
            clockMs = { now },
        )

        // Save real snapshot in WindowSnapshots to prove isolation
        snapshots.save("real-session", PersistedMessageWindow(messages = listOf(row(1L).asWindowMessage()), epoch = 1L))

        val hub = FakeHub(head = 200L)
        val seedPage = hub.defaultRead(MessagesQuery.Before(beforeAt = 1010L, beforeSeq = 101L, limit = INITIAL_PAGE_SIZE))
            .let { it.copy(page = it.page.copy(direction = "latest")) }

        // Oversized entry (>10_000 bytes) is rejected
        val hugePage = MessagesResponse(
            messages = listOf(row(1L, text = "z".repeat(6000))),
            page = seedPage.page,
        )
        assertFalse(warmCache.save("oversized", "v1", hugePage))

        // Save valid warm page and verify index-only hasVersion does NOT read body
        assertTrue(warmCache.save("s1", "v1", seedPage))
        assertEquals(0, warmCache.bodyReadCount)
        assertTrue(warmCache.hasVersion("s1", "v1"))
        assertFalse(warmCache.hasVersion("s1", "v2"))
        assertEquals(0, warmCache.bodyReadCount, "hasVersion must read compact index only")

        // Eviction by perScope = 3
        now += 10
        assertTrue(warmCache.save("s2", "v1", MessagesResponse(listOf(row(1L)), seedPage.page)))
        now += 10
        assertTrue(warmCache.save("s3", "v1", MessagesResponse(listOf(row(1L)), seedPage.page)))
        now += 10
        assertTrue(warmCache.save("s4", "v1", MessagesResponse(listOf(row(1L)), seedPage.page)))
        assertEquals(3, warmCache.listInventory().size)
        assertFalse(warmCache.hasVersion("s1", "v1"), "oldest LRU entry must be evicted")

        // Cold paint from warm cache paints state.value without entering rawState or certifying cursors
        val paintCache = WarmSessionCache(dir = root.resolve("warm-paint"), io = Dispatchers.Unconfined)
        assertTrue(paintCache.save("cold-s", "v1", seedPage))
        val store = MessageWindowStore("cold-s", hub, backgroundScope, warmCache = paintCache)
        assertTrue(store.coldPaintFromWarmCache())
        assertEquals(81L, store.state.value.messages.first().seq)
        assertNull(store.state.value.readThroughRevision)
        assertTrue(store.rawState.value.messages.isEmpty())

        // Real first page replaces provisional warm paint
        store.syncTail()
        assertEquals(INITIAL_PAGE_SIZE, assertIs<MessagesQuery.Latest>(hub.queries.single()).limit)
        assertEquals(numbers(181L, 200L), store.rawState.value.messages.mapNotNull { it.seq })
        assertEquals(181L, store.state.value.messages.first().seq)

        // Clearing warm cache never touches WindowSnapshots
        warmCache.clear()
        assertEquals(0, warmCache.listInventory().size)
        assertNotNull(snapshots.load("real-session"))
    }

    @Test
    fun `SessionWarmupCoordinator tracks ref-counted holds, 1s tap pause, recent-5 priority, and fitsWarmPrefix`() {
        var now = 5_000L
        val coordinator = SessionWarmupCoordinator(clockMs = { now })
        assertFalse(coordinator.isForegroundBusy)

        val h1 = coordinator.hold()
        val h2 = coordinator.hold()
        assertTrue(coordinator.isForegroundBusy)
        assertEquals(2, coordinator.holdCount)
        h1.close()
        assertTrue(coordinator.isForegroundBusy)
        h2.close()
        assertFalse(coordinator.isForegroundBusy)

        // Tap pauses for 1000ms and maintains recent-5 priority newest-first
        for (i in 1..6) {
            coordinator.noteTap("s-$i")
        }
        assertTrue(coordinator.isForegroundBusy)
        assertEquals(listOf("s-6", "s-5", "s-4", "s-3", "s-2"), coordinator.recentTaps())
        coordinator.noteTap("s-3")
        assertEquals(listOf("s-3", "s-6", "s-5", "s-4", "s-2"), coordinator.recentTaps())

        now += 999L
        assertTrue(coordinator.isForegroundBusy)
        now += 1L
        assertFalse(coordinator.isForegroundBusy)

        val summary = SessionSummary(
            id = "s-1",
            updatedAt = 1234L,
            lastUserMessageAt = 5678L,
            contentRevision = 9L,
            thinking = true,
        )
        assertEquals("9:1234:5678:true", sessionWarmVersion(summary))

        val versions = linkedMapOf("a" to "v1", "b" to "v1", "c" to "v1")
        val sizes = mapOf("a" to 4L * 1024 * 1024, "b" to 3L * 1024 * 1024 + 512 * 1024)
        assertTrue(fitsWarmPrefix(versions, sizes, "a"))
        assertTrue(fitsWarmPrefix(versions, sizes, "b"))
        assertFalse(fitsWarmPrefix(versions, sizes, "c"), "7.5 MiB + 1 MiB > 8 MiB budget")
    }
}
