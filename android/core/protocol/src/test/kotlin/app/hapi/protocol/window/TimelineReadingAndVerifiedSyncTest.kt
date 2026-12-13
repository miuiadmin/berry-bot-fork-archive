package app.hapi.protocol.window

import app.hapi.protocol.wire.ConversationHistoryCapabilities
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.DeleteMessageRequest
import app.hapi.protocol.wire.DeleteMessageResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.OptionalField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

class TimelineReadingAndVerifiedSyncTest {

    private fun userRow(seq: Long, text: String = "m-$seq", rev: Long? = null): WindowMessage = DecryptedMessage(
        id = "r-$seq",
        seq = seq,
        createdAt = seq * 10L,
        invokedAt = OptionalField.Present(seq * 10L),
        contentRevision = rev,
        content = buildJsonObject {
            put("role", "user")
            putJsonObject("content") {
                put("type", "text")
                put("text", text)
            }
        },
    ).asWindowMessage()

    private fun queuedRow(localId: String, createdAt: Long): WindowMessage = buildOptimisticMessage(
        localId = localId,
        text = "queued-$localId",
        createdAt = createdAt,
        status = MessageStatus.Queued,
    )

    private fun toolParentRow(seq: Long, callId: String): WindowMessage = DecryptedMessage(
        id = "parent-$seq",
        seq = seq,
        createdAt = seq * 10L,
        invokedAt = OptionalField.Present(seq * 10L),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "output")
                putJsonObject("data") {
                    put("type", "assistant")
                    put("uuid", "u-parent-$seq")
                    putJsonObject("message") {
                        put("role", "assistant")
                        putJsonArray("content") {
                            add(buildJsonObject {
                                put("type", "tool_use")
                                put("id", callId)
                                put("name", "Task")
                                putJsonObject("input") { put("prompt", "subtask") }
                            })
                        }
                    }
                }
            }
        },
    ).asWindowMessage()

    private fun sidechainChildRow(seq: Long, parentToolUseId: String): WindowMessage = DecryptedMessage(
        id = "child-$seq",
        seq = seq,
        createdAt = seq * 10L,
        invokedAt = OptionalField.Present(seq * 10L),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "output")
                putJsonObject("data") {
                    put("type", "assistant")
                    put("isSidechain", true)
                    put("parentToolUseId", parentToolUseId)
                    put("uuid", "u-child-$seq")
                    putJsonObject("message") {
                        put("role", "assistant")
                        putJsonArray("content") {
                            add(buildJsonObject {
                                put("type", "text")
                                put("text", "child-output-$seq")
                            })
                        }
                    }
                }
            }
        },
    ).asWindowMessage()

    private fun latestPage(headSeq: Long, oldestSeq: Long = 1L, epoch: Long = 1L, rev: Long? = 10L) = MessagesPage(
        direction = "latest",
        limit = PAGE_SIZE,
        epoch = epoch,
        reset = false,
        nextBeforeSeq = oldestSeq,
        nextBeforeAt = oldestSeq * 10L,
        snapshotHeadSeq = headSeq,
        snapshotHeadAt = headSeq * 10L,
        hasMore = oldestSeq > 1L,
        readThroughRevision = rev,
    )

    private fun afterPage(nextAfterSeq: Long, headSeq: Long = nextAfterSeq, hasMore: Boolean = false, epoch: Long = 1L) = MessagesPage(
        direction = "after",
        limit = PAGE_SIZE,
        epoch = epoch,
        reset = false,
        nextAfterSeq = nextAfterSeq,
        nextAfterAt = nextAfterSeq * 10L,
        snapshotHeadSeq = headSeq,
        snapshotHeadAt = headSeq * 10L,
        hasMore = hasMore,
    )

    @Test
    fun `dual-cursor invariant - SSE advances newestPosition only and masks readThroughRevision until verified`() {
        val initial = MessageWindowLogic.applyLatestResponse(
            previous = MessageWindowLogic.createState("s"),
            responseMessages = (1L..10L).map { userRow(it, rev = it) },
            page = latestPage(headSeq = 10L, oldestSeq = 1L, rev = 10L),
            replaceServerRows = true,
            requestBaseline = emptyMap(),
        )
        assertEquals(MessagePosition(100L, 10L), initial.newestPosition)
        assertEquals(MessagePosition(100L, 10L), initial.verifiedThrough)
        assertFalse(MessageWindowLogic.isProvisional(initial))
        assertFalse(MessageWindowLogic.windowNeedsReconcile(initial))
        assertEquals(10L, MessageWindowLogic.projectTimelineView(initial).readThroughRevision)

        // SSE jumps to seq 15 (skipping 11..14)
        val afterSse = MessageWindowLogic.ingestIncoming(initial, listOf(userRow(15L, rev = 15L)))
        assertEquals(MessagePosition(150L, 15L), afterSse.newestPosition)
        assertEquals(MessagePosition(100L, 10L), afterSse.verifiedThrough)
        assertTrue(MessageWindowLogic.isProvisional(afterSse))
        assertTrue(MessageWindowLogic.windowNeedsReconcile(afterSse))
        assertNull(MessageWindowLogic.projectTimelineView(afterSse).readThroughRevision)

        // Paged HTTP after catches up to 15 and certifies the interval
        val verified = MessageWindowLogic.applyAfterPage(
            previous = afterSse,
            responseMessages = (11L..15L).map { userRow(it, rev = it) },
            page = afterPage(nextAfterSeq = 15L, headSeq = 15L, hasMore = false),
            nextAfter = MessagePosition(150L, 15L),
            after = MessagePosition(100L, 10L),
        )
        assertEquals(MessagePosition(150L, 15L), verified.verifiedThrough)
        assertFalse(MessageWindowLogic.isProvisional(verified))
        assertFalse(MessageWindowLogic.windowNeedsReconcile(verified))
        assertEquals(15L, MessageWindowLogic.projectTimelineView(verified).readThroughRevision)
    }

    @Test
    fun `hydrate leaves verifiedThrough null when persisted snapshot lacks it without guessing`() {
        val legacy = PersistedMessageWindow(
            messages = listOf(userRow(1L), userRow(2L)),
            hasMore = false,
            oldestPositionAt = 10L,
            oldestPositionSeq = 1L,
            newestPositionAt = 20L,
            newestPositionSeq = 2L,
            epoch = 3L,
        )
        val hydrated = MessageWindowLogic.hydrate("s", legacy)
        assertNull(hydrated.verifiedThrough)
        assertEquals(MessagePosition(20L, 2L), hydrated.newestPosition)
        assertTrue(MessageWindowLogic.isProvisional(hydrated))
        assertTrue(MessageWindowLogic.windowNeedsReconcile(hydrated))

        // Snapshot WITH verifiedThrough restores cleanly as verified
        val verifiedPersisted = legacy.copy(verifiedThroughAt = 20L, verifiedThroughSeq = 2L, bufferedHistory = true)
        val verifiedHydrated = MessageWindowLogic.hydrate("s", verifiedPersisted)
        assertEquals(MessagePosition(20L, 2L), verifiedHydrated.verifiedThrough)
        assertTrue(verifiedHydrated.bufferedHistory)
        assertFalse(MessageWindowLogic.isProvisional(verifiedHydrated))
        assertFalse(MessageWindowLogic.windowNeedsReconcile(verifiedHydrated))
    }

    @Test
    fun `readingSlice preserves queued and delivery-pending rows outside the visible slice`() {
        val rows = (1L..900L).map { userRow(it) } + queuedRow("q-1", createdAt = 9999L)
        val slice = readingSlice(rows, startId = "r-1", windowSize = OLDER_LOAD_WINDOW_SIZE)
        assertEquals(0, slice.start)
        assertEquals(OLDER_LOAD_WINDOW_SIZE, slice.end)
        assertTrue(slice.rows.any { it.id == "q-1" }, "queued row outside slice must remain visible")
        assertEquals("r-1", slice.rows.first().id)
    }

    @Test
    fun `boundReadingTimeline spills visible slice into PinnedHistory above 5 MiB and rescues subagent parent`() {
        val bigText = "x".repeat(4096)
        val rows = buildList {
            add(toolParentRow(1L, "call-sub-1"))
            for (seq in 2L..900L) {
                if (seq == 150L) add(sidechainChildRow(seq, "call-sub-1"))
                else add(userRow(seq, text = bigText))
            }
        }
        assertFalse(fitsTimelineBudget(rows, protectedRows = OLDER_LOAD_WINDOW_SIZE, maxBytes = MAX_BUFFERED_BYTES))

        val reading = MessageWindowState(
            sessionId = "s",
            messages = rows,
            viewMode = MessageViewMode.History,
            epoch = 1L,
            oldestPosition = MessagePosition(10L, 1L),
            newestPosition = MessagePosition(9000L, 900L),
            verifiedThrough = MessagePosition(9000L, 900L),
            readingStartId = "r-50",
            hasMore = false,
        )
        val bounded = MessageWindowLogic.boundReadingTimeline(reading)
        val pinned = assertNotNull(bounded.pinned)
        // Live tail trimmed to PAGE_SIZE = 200
        assertEquals(PAGE_SIZE, bounded.messages.size)
        assertEquals("r-701", bounded.messages.first().id)
        assertEquals("r-900", bounded.messages.last().id)
        assertTrue(bounded.hasMore)
        assertNull(bounded.readingStartId)
        // Pinned rows contain slice starting at r-50 PLUS rescued parent-1!
        assertTrue(pinned.rows.any { it.id == "parent-1" }, "dropped subagent parent must be rescued into PinnedHistory")
        assertTrue(pinned.rows.any { it.id == "child-150" })
        // Pinned before cursor stays at the contiguous slice edge (r-50), NOT pulled back to rescued parent-1!
        assertEquals(MessagePosition(500L, 50L), pinned.before)
        assertEquals(MessagePosition(8490L, 849L), pinned.after)
        assertTrue(pinned.hasMore)

        // Projected view hides readThroughRevision and stays reference-stable across live tail updates
        val firstView = MessageWindowLogic.projectTimelineView(bounded)
        assertNull(firstView.readThroughRevision)
        assertTrue(firstView.hasMoreNewer)
        val afterTailTick = MessageWindowLogic.ingestIncoming(bounded, listOf(userRow(901L, text = "live")))
        val secondView = MessageWindowLogic.projectTimelineView(afterTailTick, previousProjected = firstView)
        assertSame(firstView.messages, secondView.messages)
        assertEquals(firstView.messagesVersion, secondView.messagesVersion)
    }

    @Test
    fun `cachedForwardPage joins only on matching real message id inside verified tail`() {
        val tailRows = (801L..1000L).map { userRow(it) }
        val pinnedRows = (601L..850L).map { userRow(it) }
        val state = MessageWindowState(
            sessionId = "s",
            messages = tailRows,
            epoch = 2L,
            oldestPosition = MessagePosition(8010L, 801L),
            newestPosition = MessagePosition(10000L, 1000L),
            verifiedThrough = MessagePosition(10000L, 1000L),
            pinned = PinnedHistory(
                rows = pinnedRows,
                before = MessagePosition(6010L, 601L),
                after = MessagePosition(8500L, 850L),
                hasMore = true,
            ),
        )
        val page = assertNotNull(MessageWindowLogic.cachedForwardPage(state))
        assertEquals((851L..1000L).map { "r-$it" }, page.messages.map { it.id })
        assertEquals(1000L, page.page.nextAfterSeq)
        assertFalse(page.page.hasMore)

        // Refuses when pinned.after sits strictly before live tail's oldestPosition (gap exists)
        val gapped = state.copy(pinned = state.pinned!!.copy(after = MessagePosition(7500L, 750L)))
        assertNull(MessageWindowLogic.cachedForwardPage(gapped))

        // Refuses when live tail row at cursor is unverified (beyond verifiedThrough)
        val unverified = state.copy(verifiedThrough = MessagePosition(8500L, 850L))
        assertNull(MessageWindowLogic.cachedForwardPage(unverified))
    }

    @Test
    fun `non-exclusive beginTailSync preserves reader generation while exclusive bumps it`() {
        val established = MessageWindowState(
            sessionId = "s",
            epoch = 1L,
            isLoadingMore = true,
            olderGeneration = 7L,
        )
        assertFalse(MessageWindowLogic.isExclusiveTailSync(established))
        val nonExclusive = MessageWindowLogic.beginTailSync(established)
        assertEquals(7L, nonExclusive.olderGeneration)
        assertTrue(nonExclusive.isLoadingMore)
        assertTrue(nonExclusive.isSyncingTail)

        val resetState = established.copy(requiresLatestReset = true)
        assertTrue(MessageWindowLogic.isExclusiveTailSync(resetState))
        val exclusive = MessageWindowLogic.beginTailSync(resetState)
        assertEquals(8L, exclusive.olderGeneration)
        assertFalse(exclusive.isLoadingMore)
    }

    @Test
    fun `strict cursor monotonicity validators reject protocol violations`() {
        val after = MessagePosition(1000L, 100L)
        val until = MessagePosition(2000L, 200L)

        // Valid advancing page
        assertNull(MessageWindowLogic.validateAfterPageCursor(after, until, 1L, afterPage(150L, 200L, hasMore = true)))
        // Epoch changed without reset
        assertNotNull(MessageWindowLogic.validateAfterPageCursor(after, until, 1L, afterPage(150L, 200L, hasMore = false, epoch = 2L)))
        // Stalled nextAfter with hasMore=true
        assertNotNull(MessageWindowLogic.validateAfterPageCursor(after, until, 1L, afterPage(100L, 200L, hasMore = true)))
        // Regressing nextAfter < after
        assertNotNull(MessageWindowLogic.validateAfterPageCursor(after, until, 1L, afterPage(99L, 200L, hasMore = false)))
        // Overshooting snapshot bound nextAfter > until
        assertNotNull(MessageWindowLogic.validateAfterPageCursor(after, until, 1L, afterPage(201L, 200L, hasMore = false)))
        // Stalled fetchNewer cursor
        assertNotNull(MessageWindowLogic.validateNewerPageCursor(after, afterPage(100L, 200L, hasMore = true)))
    }

    @Test
    fun `delete-message wire models serialize and deserialize cleanly`() {
        val caps = HapiJson.decodeFromString(
            ConversationHistoryCapabilities.serializer(),
            """{"forkCurrent":true,"deleteMessage":true}""",
        )
        assertEquals(true, caps.forkCurrent)
        assertEquals(true, caps.deleteMessage)

        val defaultReqJson = HapiJson.parseToJsonElement(
            HapiJson.encodeToString(DeleteMessageRequest()),
        ).jsonObject
        assertEquals(JsonPrimitive("message"), defaultReqJson["mode"])
        assertNull(defaultReqJson["expectedEpoch"])
        assertNull(defaultReqJson["dryRun"])

        val turnReqJson = HapiJson.parseToJsonElement(
            HapiJson.encodeToString(DeleteMessageRequest(mode = "turn", expectedEpoch = 9L, dryRun = true)),
        ).jsonObject
        assertEquals(JsonPrimitive("turn"), turnReqJson["mode"])
        assertEquals(JsonPrimitive(9L), turnReqJson["expectedEpoch"])
        assertEquals(JsonPrimitive(true), turnReqJson["dryRun"])

        val resp = HapiJson.decodeFromString(
            DeleteMessageResponse.serializer(),
            """{"ok":true,"deletedMessageIds":["m-1","m-2"],"deletedCount":2,"epoch":10,"nativeStrategy":"on-disk","expandedReason":"paired-tool-result"}""",
        )
        assertTrue(resp.ok)
        assertEquals(listOf("m-1", "m-2"), resp.deletedMessageIds)
        assertEquals(2, resp.deletedCount)
        assertEquals(10L, resp.epoch)
        assertEquals("on-disk", resp.nativeStrategy)
        assertEquals("paired-tool-result", resp.expandedReason)
    }
}
