package app.hapi.protocol.window

import app.hapi.protocol.chat.NormalizedAgentContent
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.hasExplicitNullInvokedAt
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Pure state transitions of the message window — a function-for-function port
 * of `web/src/lib/message-window-store.ts` (with the async orchestration
 * stripped out; `:core:data`'s `MessageWindowStore` re-adds it). Every
 * function takes the previous [MessageWindowState] and returns the next one;
 * nothing here touches clocks, I/O, or coroutines, so the whole surface is
 * fixture-comparable.
 */
object MessageWindowLogic {

    enum class TrimMode { Append, Prepend }

    fun createState(sessionId: String): MessageWindowState = MessageWindowState(sessionId = sessionId)

    // -------------------------------------------------------------- helpers --

    private fun deriveSeqBounds(messages: List<WindowMessage>): Pair<Long?, Long?> {
        var oldestSeq: Long? = null
        var newestSeq: Long? = null
        for (message in messages) {
            val seq = message.seq ?: continue
            oldestSeq = if (oldestSeq == null) seq else minOf(oldestSeq, seq)
            newestSeq = if (newestSeq == null) seq else maxOf(newestSeq, seq)
        }
        return oldestSeq to newestSeq
    }

    /** Web `sameRows`: exact same row instances in the exact same order. */
    fun sameRows(left: List<WindowMessage>, right: List<WindowMessage>): Boolean =
        left.size == right.size && left.indices.all { left[it] === right[it] }

    /**
     * Web `isLocallyHeldRow`: a row the client owns rather than the server's
     * page — optimistic (`id == localId`), sending, failed, or unconfirmed
     * delivery. Server-acknowledged queued rows (`id != localId`) are not
     * locally held here (`isQueuedForInvocation` handles them separately).
     */
    fun isLocallyHeldRow(message: WindowMessage): Boolean =
        message.isOptimistic
            || message.status == MessageStatus.Sending
            || message.status == MessageStatus.Failed
            || message.deliveryPending
            || message.deliveryUnconfirmed

    /** Web `buildState`: swap the messages list, re-derive seq bounds, bump the version on identity change. */
    private fun MessageWindowState.withMessages(messages: List<WindowMessage>): MessageWindowState {
        if (messages === this.messages) return this
        val (oldestSeq, newestSeq) = deriveSeqBounds(messages)
        return copy(
            messages = messages,
            oldestSeq = oldestSeq,
            newestSeq = newestSeq,
            messagesVersion = messagesVersion + 1,
        )
    }

    // ------------------------------------------------ dual-cursor & reading --

    /**
     * Dual-cursor provisional predicate: true when the observed head
     * ([MessageWindowState.newestPosition]) sits ahead of server-verified
     * coverage ([MessageWindowState.verifiedThrough]), or coverage is absent.
     * Live SSE rows advance [MessageWindowState.newestPosition] only, so any
     * SSE gap makes the window provisional until paged HTTP catches up.
     */
    fun isProvisional(state: MessageWindowState): Boolean {
        val head = state.newestPosition ?: return false
        val verified = state.verifiedThrough ?: return true
        return head > verified
    }

    /**
     * Web `windowNeedsReconcile`: true when the window has not been verified
     * current — warning, pending reset/gap recovery, cold epoch, provisional
     * SSE head ahead of [MessageWindowState.verifiedThrough], or messages
     * present without a [MessageWindowState.verifiedThrough] cursor.
     */
    fun windowNeedsReconcile(state: MessageWindowState): Boolean {
        if (state.warning != null || state.requiresLatestReset) return true
        if (state.isSyncingTail) {
            return state.epoch == null
        }
        if (state.epoch == null || state.pendingGapRecovery) return true
        if (isProvisional(state)) return true
        return state.verifiedThrough == null && state.messages.isNotEmpty()
    }

    /**
     * Web `isReadingTimeline`: true when the window holds a connected,
     * server-backed timeline that retains both ends in memory (not a detached
     * [PinnedHistory], not a search/context jump, not reset-marked, not
     * target-locked).
     */
    fun isReadingTimeline(state: MessageWindowState, isTargetLocked: Boolean = false): Boolean =
        state.pinned == null
            && (state.viewMode == MessageViewMode.History || state.bufferedHistory)
            && state.epoch != null
            && !state.requiresLatestReset
            && state.contextNewestPosition == null
            && !isTargetLocked

    /** First visible row id for the reading-slice projection (web `visibleStart`). */
    fun visibleStart(state: MessageWindowState): String? =
        if (state.viewMode == MessageViewMode.Tail) {
            state.messages.getOrNull(state.messages.size - OLDER_LOAD_WINDOW_SIZE)?.id
        } else {
            state.readingStartId
        }

    /**
     * True when a tail sync must hold exclusive ownership of the window (cold
     * start, structural reset, or cached re-entry activation) and therefore
     * cancels concurrent reader paging. An ordinary incremental tail sync on an
     * established epoch is non-exclusive and runs alongside reader paging.
     */
    fun isExclusiveTailSync(state: MessageWindowState): Boolean =
        state.epoch == null || state.requiresLatestReset || state.preferLatestOnActivation

    /**
     * Web `getTimelineView`: projects the internal store state into the view
     * consumed by the UI renderer:
     * - hides `readThroughRevision = null` whenever [isProvisional] or
     *   `state.pinned != null` (or when the reading slice stops short of tail);
     * - when `state.pinned != null`, renders `pinned.rows` merged with live
     *   local/queued rows while preserving [previousProjected]'s `messages`
     *   reference and `messagesVersion` if the visible rows are unchanged;
     * - when [isReadingTimeline] and `messages.size > OLDER_LOAD_WINDOW_SIZE`,
     *   projects [readingSlice] plus rescued dropped subagent parent tool-call
     *   rows, also memoized against [previousProjected] for reference stability.
     */
    fun projectTimelineView(
        state: MessageWindowState,
        previousProjected: MessageWindowState? = null,
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        val provisional = isProvisional(state)
        val paged = isReadingTimeline(state, isTargetLocked) && state.messages.size > OLDER_LOAD_WINDOW_SIZE
        if (state.pinned == null && !paged && !provisional) return state

        val reader = state.pinned
        if (reader != null) {
            val extra = state.messages.filter { isLocallyHeldRow(it) || it.isQueuedForInvocation }
            val rows = if (extra.isNotEmpty()) MessageMerge.mergeMessages(reader.rows, extra) else reader.rows
            val unchanged = previousProjected != null && sameRows(previousProjected.messages, rows)
            val effectiveRows = if (unchanged) previousProjected!!.messages else rows
            val (oldestSeq, newestSeq) = deriveSeqBounds(effectiveRows)
            val head = state.newestPosition
            val hasMoreNewer = head == null || reader.after == null || reader.after < head
            return state.copy(
                messages = effectiveRows,
                oldestSeq = oldestSeq,
                newestSeq = newestSeq,
                messagesVersion = if (unchanged) previousProjected!!.messagesVersion else state.messagesVersion,
                readThroughRevision = null,
                hasMore = reader.hasMore,
                hasMoreNewer = hasMoreNewer,
            )
        }

        if (!paged) {
            return state.copy(readThroughRevision = null)
        }

        val slice = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
        val parents = if (slice.start > 0) {
            findDroppedSubagentParents(slice.rows, state.messages.subList(0, slice.start))
        } else {
            emptyList()
        }
        val rows = if (parents.isNotEmpty()) MessageMerge.mergeMessages(slice.rows, parents) else slice.rows
        val unchanged = previousProjected != null && sameRows(previousProjected.messages, rows)
        val effectiveRows = if (unchanged) previousProjected!!.messages else rows
        val (oldestSeq, newestSeq) = deriveSeqBounds(effectiveRows)
        return state.copy(
            messages = effectiveRows,
            oldestSeq = oldestSeq,
            newestSeq = newestSeq,
            messagesVersion = if (unchanged) previousProjected!!.messagesVersion else state.messagesVersion,
            hasMore = slice.start > 0 || state.hasMore,
            hasMoreNewer = slice.end < state.messages.size,
            readThroughRevision = if (provisional || slice.end < state.messages.size) null else state.readThroughRevision,
        )
    }

    /**
     * Web `boundReadingTimeline`: enforces the [MAX_BUFFERED_BYTES] (5 MiB)
     * memory ceiling on a reading timeline. When exceeded while the reader is
     * scrolled away from the live tail (`slice.end < messages.size`), spills
     * the visible slice (plus rescued subagent parents) into [PinnedHistory]
     * and trims the live tail to [PAGE_SIZE]. When the reader is at the tail,
     * trims the buffered timeline to [OLDER_LOAD_WINDOW_SIZE].
     */
    fun boundReadingTimeline(
        state: MessageWindowState,
        isTargetLocked: Boolean = false,
        maxBytes: Int = MAX_BUFFERED_BYTES,
    ): MessageWindowState {
        if (!isReadingTimeline(state, isTargetLocked) ||
            fitsTimelineBudget(state.messages, OLDER_LOAD_WINDOW_SIZE, maxBytes)
        ) {
            return state
        }
        val slice = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
        val visible = state.messages.subList(slice.start, slice.end)
            .filter { !it.isQueuedForInvocation && !isLocallyHeldRow(it) }
        val oldest = derivePosition(visible, PositionEnd.Oldest) ?: return state
        val newest = derivePosition(visible, PositionEnd.Newest) ?: return state
        val detach = slice.end < state.messages.size
        val parents = if (slice.start > 0) {
            findDroppedSubagentParents(visible, state.messages.subList(0, slice.start))
        } else {
            emptyList()
        }
        val pinned = if (detach) {
            val verified = state.verifiedThrough
            val after = if (verified != null && newest > verified) verified else newest
            PinnedHistory(
                rows = if (parents.isNotEmpty()) MessageMerge.mergeMessages(visible, parents) else visible,
                before = if (slice.start > 0) oldest else state.oldestPosition,
                after = after,
                hasMore = state.hasMore || slice.start > 0,
            )
        } else {
            null
        }
        val trim = trimPreservingQueued(
            state.messages,
            regularLimit = if (detach) PAGE_SIZE else OLDER_LOAD_WINDOW_SIZE,
            mode = TrimMode.Append,
        )
        return state.withMessages(trim.kept).copy(
            pinned = pinned,
            readingStartId = null,
            hasMore = true,
            oldestPosition = trim.oldest,
        )
    }

    /**
     * Web `pagingWindow`: presents a detached [PinnedHistory] segment as a
     * standalone context-paging window so older/newer paging operates solely
     * on the reader's segment without mutating the live tail's cursors.
     */
    fun pagingWindow(state: MessageWindowState): MessageWindowState {
        val reader = state.pinned ?: return state
        return state.copy(
            pinned = null,
            messages = reader.rows,
            hasMore = reader.hasMore,
            oldestPosition = reader.before,
            contextNewestPosition = reader.after,
            requiresLatestReset = true,
            hasMoreNewer = true,
        )
    }

    /**
     * Web `applyReadingPage`: folds a paged result computed against
     * [pagingWindow] back into `live.pinned` while keeping the independently
     * advancing live tail intact.
     */
    fun applyReadingPage(live: MessageWindowState, page: MessageWindowState): MessageWindowState {
        val currentPinned = live.pinned ?: return page
        return live.copy(
            newestPosition = maxPosition(live.newestPosition, page.newestPosition),
            pinned = PinnedHistory(
                rows = page.messages,
                before = page.oldestPosition,
                after = page.contextNewestPosition ?: currentPinned.after,
                hasMore = page.hasMore,
            ),
            isLoadingMore = false,
            historyVersion = page.historyVersion,
            messagesVersion = live.messagesVersion + 1,
            warning = if (live.loadFailed) live.warning else null,
        )
    }

    /**
     * Web `cachedForwardPage`: zero-network forward stitch when a pinned
     * reading segment overlaps the verified live tail on an actual real
     * message ID (never on consecutive seq numbers or unverified SSE rows).
     */
    fun cachedForwardPage(
        state: MessageWindowState,
        after: MessagePosition? = state.pinned?.after,
    ): MessagesResponse? {
        val reader = state.pinned ?: return null
        val cursor = after ?: return null
        val epoch = state.epoch ?: return null
        val through = state.verifiedThrough ?: return null
        val first = state.oldestPosition ?: return null
        if (cursor < first || cursor >= through) return null
        val overlap = reader.rows.firstOrNull { row ->
            val pos = messagePosition(row)
            pos != null && pos == cursor && !isLocallyHeldRow(row) && !row.isQueuedForInvocation
        } ?: return null
        if (state.messages.none { it.id == overlap.id }) return null
        val messages = state.messages.mapNotNull { row ->
            val pos = messagePosition(row)
            if (pos != null && !isLocallyHeldRow(row) && !row.isQueuedForInvocation && pos > cursor && pos <= through) {
                row.wire
            } else {
                null
            }
        }
        return MessagesResponse(
            messages = messages,
            page = MessagesPage(
                direction = "after",
                limit = PAGE_SIZE,
                epoch = epoch,
                reset = false,
                nextBeforeSeq = null,
                nextBeforeAt = null,
                nextAfterSeq = through.seq,
                nextAfterAt = through.at,
                snapshotHeadSeq = through.seq,
                snapshotHeadAt = through.at,
                hasMore = false,
            ),
        )
    }

    /** Zero-network backward slice step inside a buffered reading timeline. */
    data class CachedOlderStep(
        val state: MessageWindowState,
        val historyVersion: Long,
        val hasMore: Boolean,
        val addedRenderableCount: Int,
    )

    fun applyCachedOlderSlice(state: MessageWindowState, isTargetLocked: Boolean = false): CachedOlderStep? {
        if (!isReadingTimeline(state, isTargetLocked) || state.isLoadingMore) return null
        val startId = visibleStart(state) ?: return null
        val slice = readingSlice(state.messages, startId, OLDER_LOAD_WINDOW_SIZE)
        if (slice.start <= 0) return null
        val offset = maxOf(0, slice.start - PAGE_SIZE)
        val nextHistoryVersion = state.historyVersion + 1
        val nextState = state.copy(
            viewMode = MessageViewMode.History,
            readingStartId = if (offset > 0) state.messages[offset].id else null,
            historyVersion = nextHistoryVersion,
            messagesVersion = state.messagesVersion + 1,
        )
        return CachedOlderStep(
            state = nextState,
            historyVersion = nextHistoryVersion,
            hasMore = offset > 0 || state.hasMore,
            addedRenderableCount = slice.start - offset,
        )
    }

    /** Zero-network forward slice step inside a buffered reading timeline. */
    sealed interface CachedNewerStep {
        data object Blocked : CachedNewerStep
        data class Applied(
            val state: MessageWindowState,
            val historyVersion: Long,
            val added: Int,
            val caughtUp: Boolean,
        ) : CachedNewerStep
    }

    fun applyCachedNewerSlice(
        state: MessageWindowState,
        preserveMessageId: String? = null,
        isTargetLocked: Boolean = false,
    ): CachedNewerStep? {
        if (!isReadingTimeline(state, isTargetLocked) ||
            state.viewMode != MessageViewMode.History ||
            state.isLoadingMore
        ) {
            return null
        }
        val slice = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
        if (slice.end >= state.messages.size) return null
        val anchorIndex = if (preserveMessageId != null) {
            state.messages.indexOfFirst { it.id == preserveMessageId || it.localId == preserveMessageId }
        } else {
            -1
        }
        val maxOffset = state.messages.size - OLDER_LOAD_WINDOW_SIZE
        val anchorCap = if (anchorIndex >= slice.start) anchorIndex else Int.MAX_VALUE
        val offset = minOf(slice.start + PAGE_SIZE, maxOffset, anchorCap)
        if (offset <= slice.start) return CachedNewerStep.Blocked
        val nextHistoryVersion = state.historyVersion + 1
        val nextState = state.copy(
            readingStartId = state.messages[offset].id,
            historyVersion = nextHistoryVersion,
            messagesVersion = state.messagesVersion + 1,
        )
        return CachedNewerStep.Applied(
            state = nextState,
            historyVersion = nextHistoryVersion,
            added = offset - slice.start,
            caughtUp = offset + OLDER_LOAD_WINDOW_SIZE >= state.messages.size,
        )
    }

    // ----------------------------------------- strict cursor monotonicity --

    /**
     * Validates an `after` tail catch-up page response for epoch continuity
     * and strict cursor monotonicity within the snapshot bound. Returns a
     * non-null error message on protocol violation, or `null` when valid.
     */
    fun validateAfterPageCursor(
        after: MessagePosition,
        until: MessagePosition?,
        expectedEpoch: Long,
        page: MessagesPage,
    ): String? {
        if (!page.reset && page.direction == "after" && page.epoch != expectedEpoch) {
            return "Message tail epoch changed without a reset"
        }
        if (page.reset || page.direction == "latest") return null
        val nextAfter = pagePosition(page.nextAfterAt, page.nextAfterSeq)
        if (page.hasMore && (nextAfter == null || nextAfter <= after)) {
            return "Message tail cursor did not advance"
        }
        val effectiveUntil = until ?: pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
        if (nextAfter != null && (nextAfter < after || (effectiveUntil != null && nextAfter > effectiveUntil))) {
            return "Message tail cursor outside snapshot"
        }
        return null
    }

    /**
     * Validates a `before` older-page response for strict backward cursor
     * advancement. Returns a non-null error message on violation, or `null`.
     */
    fun validateBeforePageCursor(before: MessagePosition, page: MessagesPage): String? {
        val nextBefore = pagePosition(page.nextBeforeAt, page.nextBeforeSeq)
        if (page.hasMore && (nextBefore == null || nextBefore >= before)) {
            return "Older message cursor did not advance"
        }
        return null
    }

    /**
     * Validates a forward `after` page response (`fetchNewer`) for strict
     * forward cursor advancement. Returns a non-null error message on violation.
     */
    fun validateNewerPageCursor(after: MessagePosition, page: MessagesPage): String? {
        val nextAfter = pagePosition(page.nextAfterAt, page.nextAfterSeq)
        if (page.hasMore && (nextAfter == null || nextAfter <= after)) {
            return "Newer message cursor did not advance"
        }
        return null
    }

    /**
     * Filters out slow REST rows whose id already received a newer in-memory
     * copy (e.g. a faster SSE edit) while the REST request was in flight.
     */
    fun filterSlowRestRows(
        currentMessages: List<WindowMessage>,
        incoming: List<WindowMessage>,
        requestBaseline: Map<String, WindowMessage>,
    ): List<WindowMessage> {
        if (incoming.isEmpty() || currentMessages.isEmpty()) return incoming
        val held = currentMessages.associateBy { it.id }
        return incoming.filter { row ->
            val incumbent = held[row.id]
            incumbent == null || incumbent === requestBaseline[row.id]
        }
    }

    /** A row's compound position; rows without a server `seq` have none. */
    fun messagePosition(message: WindowMessage): MessagePosition? {
        val seq = message.seq ?: return null
        return MessagePosition(at = message.positionAt, seq = seq)
    }

    /**
     * Swap one row's content in place (gap-recovery sweep or on-demand full
     * message expansion): updates `pinned.rows` when the row resides in a
     * detached [PinnedHistory], and updates `messages` when present in the live
     * window (or when not pinned).
     */
    fun mergeRefreshedRow(previous: MessageWindowState, row: WindowMessage): MessageWindowState {
        val pinned = previous.pinned
        val inPinned = pinned != null && pinned.rows.any { it.id == row.id }
        val inTail = previous.messages.any { it.id == row.id }
        var next = previous
        if (inPinned) {
            next = next.copy(
                pinned = pinned.copy(rows = MessageMerge.mergeMessages(pinned.rows, listOf(row))),
                messagesVersion = next.messagesVersion + 1,
            )
        }
        if (inTail || !inPinned) {
            next = next.withMessages(MessageMerge.mergeMessages(next.messages, listOf(row)))
        }
        return next
    }

    enum class PositionEnd { Oldest, Newest }

    fun derivePosition(messages: List<WindowMessage>, end: PositionEnd): MessagePosition? {
        var selected: MessagePosition? = null
        for (message in messages) {
            val candidate = messagePosition(message) ?: continue
            val current = selected
            if (current == null) {
                selected = candidate
                continue
            }
            val comparison = candidate.compareTo(current)
            if ((end == PositionEnd.Oldest && comparison < 0) || (end == PositionEnd.Newest && comparison > 0)) {
                selected = candidate
            }
        }
        return selected
    }

    /** Pairwise page cursor (`pagePosition` in the web): both halves or nothing. */
    fun pagePosition(at: Long?, seq: Long?): MessagePosition? =
        if (at != null && seq != null) MessagePosition(at, seq) else null

    private fun maxPosition(a: MessagePosition?, b: MessagePosition?): MessagePosition? = when {
        a == null -> b
        b == null -> a
        a >= b -> a
        else -> b
    }

    // ---------------------------------------------------------------- trims --

    private data class SliceTrim(val kept: List<WindowMessage>, val dropped: List<WindowMessage>)

    private data class Trim(
        val kept: List<WindowMessage>,
        val dropped: List<WindowMessage>,
        val oldest: MessagePosition?,
    )

    private fun sliceForTrim(items: List<WindowMessage>, limit: Int, mode: TrimMode): SliceTrim {
        if (items.size <= limit) return SliceTrim(items, emptyList())
        if (limit <= 0) return SliceTrim(emptyList(), items)
        return when (mode) {
            TrimMode.Prepend -> SliceTrim(items.subList(0, limit).toList(), items.subList(limit, items.size).toList())
            TrimMode.Append -> SliceTrim(
                items.subList(items.size - limit, items.size).toList(),
                items.subList(0, items.size - limit).toList(),
            )
        }
    }

    private data class ToolLinks(val parent: String?, val calls: List<String>)

    private fun toolLinks(row: WindowMessage): ToolLinks {
        val normalized = normalizeDecryptedMessage(row.wire) as? NormalizedMessage.Agent
            ?: return ToolLinks(parent = null, calls = emptyList())
        val parent = if (normalized.isSidechain) normalized.parentToolUseId?.takeIf { it.isNotEmpty() } else null
        val calls = normalized.content.mapNotNull { (it as? NormalizedAgentContent.ToolUse)?.id }
        return ToolLinks(parent = parent, calls = calls)
    }

    /**
     * Web `findDroppedSubagentParents`: pick the dropped Agent/Task tool-call
     * rows that spawned sidechain rows still inside [kept]. The tracer can only
     * attach sidechain rows to their parent card, so trimming the parent away
     * would hide every row of a long subagent run.
     */
    internal fun findDroppedSubagentParents(
        kept: List<WindowMessage>,
        dropped: List<WindowMessage>,
    ): List<WindowMessage> {
        if (dropped.isEmpty()) return emptyList()
        val parentToolUseIds = HashSet<String>()
        for (message in kept) {
            toolLinks(message).parent?.let { parentToolUseIds.add(it) }
        }
        if (parentToolUseIds.isEmpty()) return emptyList()
        return dropped.filter { row -> toolLinks(row).calls.any { it in parentToolUseIds } }
    }

    /**
     * Codex background-agent trace rows (`agent-run-*`) get their own trim
     * bucket so long traces do not evict chat (web `isCodexAgentRunMessage`).
     */
    fun isCodexAgentRunMessage(message: WindowMessage): Boolean {
        val outer = message.wire.content as? JsonObject ?: return false
        if (outer["role"].stringOrNull != "agent") return false
        val content = outer["content"] as? JsonObject ?: return false
        if (content["type"].stringOrNull != "codex") return false
        val data = content["data"] as? JsonObject ?: return false
        val type = data["type"].stringOrNull
        return type == "agent-run-start" || type == "agent-run-update" || type == "agent-run-trace"
    }

    /**
     * Web `getReasoningStreamId`: the stream a reasoning row belongs to, or
     * null for anything else. Unrecognised shapes read as null, which means
     * "keep it".
     */
    private fun reasoningStreamId(message: WindowMessage): String? {
        val outer = message.wire.content as? JsonObject ?: return null
        if (outer["role"].stringOrNull != "agent") return null
        val content = outer["content"] as? JsonObject ?: return null
        if (content["type"].stringOrNull != "codex") return null
        val data = content["data"] as? JsonObject ?: return null
        if (data["type"].stringOrNull != "reasoning") return null
        val id = data["id"].stringOrNull ?: return null
        return id.takeIf { it.isNotBlank() }
    }

    /**
     * Web `getTextLiveStreamId`: the stream id of a replaceable live text
     * snapshot (`role == "agent"`, `content.type == "codex"`,
     * `data.type == "message"`, `data.live == true`, non-blank `data.id`), or
     * null for anything else (including settled text messages).
     */
    private fun liveTextStreamId(message: WindowMessage): String? {
        val outer = message.wire.content as? JsonObject ?: return null
        if (outer["role"].stringOrNull != "agent") return null
        val content = outer["content"] as? JsonObject ?: return null
        if (content["type"].stringOrNull != "codex") return null
        val data = content["data"] as? JsonObject ?: return null
        if (data["type"].stringOrNull != "message") return null
        if (data["live"] != JsonPrimitive(true)) return null
        val id = data["id"].stringOrNull ?: return null
        return id.takeIf { it.isNotBlank() }
    }

    private fun snapshotStreamKey(message: WindowMessage): String? {
        reasoningStreamId(message)?.let { return "reasoning:$it" }
        liveTextStreamId(message)?.let { return "live-text:$it" }
        return null
    }

    /**
     * Web `dropSupersededSnapshots`: collapse reasoning streams and live text
     * streams to the one newest snapshot per stream id. The CLI re-sends a
     * growing buffer under a stable stream id every few hundred milliseconds
     * and the timeline folds those rows into a single block, so spending window
     * budget on the older ones pushes the surrounding conversation out of
     * reach. Rows with no matching stream id are left alone.
     */
    private fun dropSupersededSnapshots(messages: List<WindowMessage>): List<WindowMessage> {
        val newestByStream = LinkedHashMap<String, WindowMessage>()
        for (message in messages) {
            val streamKey = snapshotStreamKey(message) ?: continue
            val incumbent = newestByStream[streamKey]
            if (incumbent == null) {
                newestByStream[streamKey] = message
                continue
            }
            // Fall back to arrival order when either row predates seq
            // numbering: `messages` is kept in display order, so later still
            // means newer.
            val challengerAt = messagePosition(message)
            val incumbentAt = messagePosition(incumbent)
            val newer = if (challengerAt != null && incumbentAt != null) {
                challengerAt >= incumbentAt
            } else {
                true
            }
            if (newer) newestByStream[streamKey] = message
        }
        if (newestByStream.isEmpty()) return messages
        val survivors = newestByStream.values.mapTo(HashSet()) { it.id }
        return messages.filter { snapshotStreamKey(it) == null || it.id in survivors }
    }

    /**
     * Trim to [regularLimit] while never dropping queued rows: superseded
     * reasoning and live text snapshots are collapsed first, the regular budget
     * shrinks by the queued count, `agent-run-*` rows trim against their own
     * [AGENT_RUN_WINDOW_SIZE] bucket, and queued rows are re-merged afterwards
     * (web `trimPreservingQueued`).
     */
    private fun trimPreservingQueued(incoming: List<WindowMessage>, regularLimit: Int, mode: TrimMode): Trim {
        val messages = dropSupersededSnapshots(incoming)
        val queued = messages.filter { it.isQueuedForInvocation }
        val queuedIds = queued.mapTo(HashSet()) { it.id }
        val nonQueued = messages.filter { it.id !in queuedIds }
        val agentRuns = nonQueued.filter { isCodexAgentRunMessage(it) }
        val regular = nonQueued.filter { !isCodexAgentRunMessage(it) }
        val regularTrim = sliceForTrim(regular, maxOf(0, regularLimit - queued.size), mode)
        val agentRunTrim = sliceForTrim(agentRuns, AGENT_RUN_WINDOW_SIZE, mode)
        val kept = MessageMerge.mergeMessages(regularTrim.kept + agentRunTrim.kept, queued)
        val parents = findDroppedSubagentParents(regularTrim.kept, regularTrim.dropped)
        val parentIds = parents.mapTo(HashSet()) { it.id }
        return Trim(
            kept = if (parents.isNotEmpty()) MessageMerge.mergeMessages(kept, parents) else kept,
            dropped = regularTrim.dropped.filter { it.id !in parentIds } + agentRunTrim.dropped,
            // Pinned parents sit outside the contiguous window; paging older
            // must resume from the window edge, not from them, or the gap is skipped.
            oldest = derivePosition(kept, PositionEnd.Oldest),
        )
    }

    // ------------------------------------------------------------ retention --

    /** Web `shouldRetainWindowMessage`: queued, or renderable by the chat pipeline. */
    fun shouldRetainWindowMessage(message: WindowMessage): Boolean =
        message.isQueuedForInvocation || MessageRetention.isRenderable(message.wire.content)

    /**
     * How many of [incoming] would add a NEW renderable row (not already
     * represented by id or localId) — feeds the `applied` older-load outcome.
     */
    fun countNewRenderableMessages(previous: MessageWindowState, incoming: List<WindowMessage>): Int {
        val representedIds = previous.messages.mapTo(HashSet()) { it.id }
        val representedLocalIds = previous.messages.mapNotNullTo(HashSet()) { it.localId }
        var count = 0
        for (message in incoming) {
            if (!shouldRetainWindowMessage(message)) continue
            if (message.id in representedIds) continue
            val localId = message.localId
            if (localId != null && localId in representedLocalIds) continue
            count += 1
            representedIds.add(message.id)
            if (localId != null) representedLocalIds.add(localId)
        }
        return count
    }

    // ---------------------------------------------------------------- merge --

    /**
     * Merge [incoming] into the window, trim per mode/limit, and repair
     * cursors/flags on overflow (web `mergeIntoWindow`): an append-side trim
     * flips `hasMore` and recomputes the older cursor from the oldest kept
     * row; a prepend-side trim drops tail rows, so the window no longer
     * reaches the live bottom — flag `requiresLatestReset` and, for an
     * ordinary history window, pull the newest cursor back to the newest kept
     * row (a context window instead keeps the live head in `newestPosition`
     * and clamps its forward cursor; see below).
     */
    /**
     * Protects a locally cached untruncated message from being downgraded back
     * to a `previewMode=1` truncated copy when a refresh returns the exact same
     * row version (matching `rowHash`, or matching `seq` + `createdAt` when
     * `rowHash` is absent on either side).
     */
    fun preserveLocalFullRow(local: WindowMessage?, incoming: WindowMessage): WindowMessage {
        if (local == null) return incoming
        if (local.isOptimistic || local.wire.truncatedContent != null) return incoming
        if (incoming.wire.truncatedContent == null) return incoming
        val localHash = local.wire.rowHash
        val incomingHash = incoming.wire.rowHash
        val sameVersion = when {
            localHash != null && incomingHash != null -> localHash == incomingHash
            else -> local.seq != null && local.seq == incoming.seq && local.createdAt == incoming.createdAt &&
                (local.wire.contentRevision == null || incoming.wire.contentRevision == null ||
                    local.wire.contentRevision == incoming.wire.contentRevision)
        }
        if (!sameVersion) return incoming
        val nextInvokedAt = if (incoming.invokedAtOrNull != null) incoming.wire.invokedAt else local.wire.invokedAt
        return local.copy(
            wire = local.wire.copy(
                rowHash = incomingHash ?: localHash,
                contentRevision = incoming.wire.contentRevision ?: local.wire.contentRevision,
                invokedAt = nextInvokedAt,
                deliveryState = incoming.wire.deliveryState,
                deliveryPending = incoming.wire.deliveryPending,
            ),
            status = incoming.status ?: local.status,
            steered = incoming.steered || local.steered,
        )
    }

    fun mergeIntoWindow(
        previous: MessageWindowState,
        incoming: List<WindowMessage>,
        mode: TrimMode? = null,
        regularLimit: Int? = null,
        advanceTailRevision: Boolean = false,
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        val previousById = if (previous.messages.isEmpty()) emptyMap() else previous.messages.associateBy { it.id }
        val retainedIncoming = incoming
            .filter { shouldRetainWindowMessage(it) }
            .map { preserveLocalFullRow(previousById[it.id], it) }
        if (retainedIncoming.isEmpty()) {
            return previous
        }
        // Store retention and view projection are separate. Only a connected,
        // server-backed history (not a search window) retains both directions.
        if (isReadingTimeline(previous, isTargetLocked)) {
            val messages = dropSupersededSnapshots(MessageMerge.mergeMessages(previous.messages, retainedIncoming))
            val stable = if (sameRows(messages, previous.messages)) previous.messages else messages
            val next = previous.withMessages(stable)
            return if (advanceTailRevision) next.copy(tailRevision = previous.tailRevision + 1) else next
        }
        val effectiveMode = when {
            previous.pinned != null -> TrimMode.Append
            mode != null -> mode
            previous.viewMode == MessageViewMode.History -> TrimMode.Prepend
            else -> TrimMode.Append
        }
        val effectiveLimit = when {
            previous.pinned != null -> PAGE_SIZE
            regularLimit != null -> regularLimit
            previous.viewMode == MessageViewMode.History -> previous.historyRetentionLimit
            else -> VISIBLE_WINDOW_SIZE
        }
        val merged = MessageMerge.mergeMessages(previous.messages, retainedIncoming)
        val trim = trimPreservingQueued(merged, effectiveLimit, effectiveMode)
        var next = previous.withMessages(trim.kept)
        if (advanceTailRevision) {
            next = next.copy(tailRevision = previous.tailRevision + 1)
        }
        if (trim.dropped.isEmpty()) {
            return next
        }
        if (effectiveMode == TrimMode.Append) {
            return next.copy(
                hasMore = true,
                oldestPosition = trim.oldest ?: next.oldestPosition,
            )
        }
        val forwardCursor = previous.contextNewestPosition
        if (forwardCursor != null) {
            val contiguousNewest = derivePosition(
                trim.kept.filter { !it.isQueuedForInvocation && !it.isOptimistic },
                PositionEnd.Newest,
            )
            val clamped =
                if (contiguousNewest != null && contiguousNewest < forwardCursor) contiguousNewest else forwardCursor
            val head = previous.newestPosition
            return next.copy(
                requiresLatestReset = true,
                contextNewestPosition = clamped,
                hasMoreNewer = head != null && clamped < head,
            )
        }
        val newest = derivePosition(trim.kept, PositionEnd.Newest)
        return next.copy(
            requiresLatestReset = true,
            newestPosition = newest,
        )
    }

    // -------------------------------------------------------- latest replace --

    /**
     * Apply a `latest` page (cold start, activation refresh, or a reset
     * response). With [replaceServerRows] the page is authoritative: every
     * server row captured in [requestBaseline] (by **reference**) is
     * discarded, while optimistic rows and rows that changed since the
     * request left (concurrent SSE, excluding [olderPageRows]) survive the
     * swap (web `applyLatestResponse`).
     *
     * When [tailOnly] is true and `previous.pinned != null` under the same
     * non-reset epoch, only the live tail is replaced while the reader's
     * detached [PinnedHistory] stays intact.
     */
    fun applyLatestResponse(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        replaceServerRows: Boolean,
        requestBaseline: Map<String, WindowMessage>,
        trimLimit: Int = VISIBLE_WINDOW_SIZE,
        tailOnly: Boolean = false,
        olderPageRows: Set<WindowMessage> = emptySet(),
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        val previousById = if (previous.messages.isEmpty()) emptyMap() else previous.messages.associateBy { it.id }
        val retainedResponseMessages = responseMessages
            .filter { shouldRetainWindowMessage(it) }
            .map { incoming ->
                preserveLocalFullRow(previousById[incoming.id] ?: requestBaseline[incoming.id], incoming)
            }
        fun isConcurrent(message: WindowMessage): Boolean =
            message !in olderPageRows && requestBaseline[message.id] !== message

        val concurrentServerRows = previous.messages.filter { message ->
            !message.isOptimistic && isConcurrent(message)
        }
        val preserved = if (replaceServerRows) {
            previous.messages.filter { message ->
                message.isOptimistic || isConcurrent(message)
            }
        } else {
            previous.messages
        }
        val authoritative = MessageMerge.mergeMessages(preserved, retainedResponseMessages)
        val incoming = MessageMerge.mergeMessages(authoritative, concurrentServerRows)
        val preserveReading = !replaceServerRows && isReadingTimeline(previous, isTargetLocked)
        val trim = if (preserveReading) {
            Trim(kept = dropSupersededSnapshots(incoming), dropped = emptyList(), oldest = null)
        } else {
            trimPreservingQueued(incoming, trimLimit, TrimMode.Append)
        }
        val messages = if (sameRows(trim.kept, previous.messages)) previous.messages else trim.kept
        val snapshotHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
            ?: derivePosition(responseMessages, PositionEnd.Newest)
        // A row streamed while this request was in flight is visible, not proof
        // the server page included every row up to it.
        val newestKept = derivePosition(messages, PositionEnd.Newest)
        val newest = maxPosition(snapshotHead, newestKept)
        val responseOldest = pagePosition(page.nextBeforeAt, page.nextBeforeSeq)
        val oldest = when {
            trim.dropped.isNotEmpty() -> trim.oldest
            replaceServerRows -> responseOldest
            responseOldest == null -> previous.oldestPosition
            previous.oldestPosition == null -> responseOldest
            // An upsert keeps rows older than the response page, so the
            // older-paging cursor must stay on whichever side is older
            // instead of jumping to the response page's own bound.
            responseOldest <= previous.oldestPosition!! -> responseOldest
            else -> previous.oldestPosition
        }
        val keepReader = tailOnly && previous.pinned != null && !page.reset && previous.epoch == page.epoch
        val epochChanged = previous.epoch != null && page.epoch != previous.epoch
        val replaceReader = (replaceServerRows && !keepReader) || (previous.pinned != null && (page.reset || epochChanged))
        val nextPinned = if (replaceReader) null else previous.pinned
        val base = previous.withMessages(messages)
        val movedVersion = if (nextPinned !== previous.pinned && base.messagesVersion == previous.messagesVersion) {
            base.messagesVersion + 1
        } else {
            base.messagesVersion
        }
        return base.copy(
            messagesVersion = movedVersion,
            readThroughRevision = maxOf(
                previous.readThroughRevision ?: 0,
                page.readThroughRevision ?: 0,
                messages.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0,
            ),
            hasMore = page.hasMore || (!replaceServerRows && previous.hasMore) || trim.dropped.isNotEmpty(),
            epoch = page.epoch,
            verifiedThrough = snapshotHead,
            oldestPosition = oldest,
            newestPosition = newest,
            tailRevision = previous.tailRevision + 1,
            requiresLatestReset = false,
            pinned = nextPinned,
            // An authoritative latest window replaces the context/reader entirely.
            contextNewestPosition = if (replaceReader) null else previous.contextNewestPosition,
            hasMoreNewer = if (replaceReader) false else previous.hasMoreNewer,
            readingStartId = if (replaceReader) null else previous.readingStartId,
            bufferedHistory = if (replaceReader) false else previous.bufferedHistory,
            isLoadingMore = if (replaceReader) false else previous.isLoadingMore,
            olderGeneration = if (replaceReader) previous.olderGeneration + 1 else previous.olderGeneration,
            warning = null,
        )
    }

    // --------------------------------------------------------- invalidations --

    /**
     * Web `markMessageWindowForLatestReset`: the window is no longer the
     * session's history, and the next tail sync must replace it with an
     * authoritative latest page.
     */
    fun beginLatestReset(previous: MessageWindowState, messages: List<WindowMessage>): MessageWindowState =
        previous.withMessages(messages).copy(
            epoch = null,
            contextNewestPosition = null,
            hasMoreNewer = false,
            oldestPosition = null,
            newestPosition = null,
            verifiedThrough = null,
            pinned = null,
            readingStartId = null,
            bufferedHistory = false,
            requiresLatestReset = true,
            preferLatestOnActivation = false,
            pendingGapRecovery = false,
            isSyncingTail = true,
            isLoadingMore = false,
            warning = null,
            loadFailed = false,
            tailFailure = null,
            syncGeneration = previous.syncGeneration + 1,
            olderGeneration = previous.olderGeneration + 1,
        )

    /**
     * Web `rewindMessageWindow`'s local effect: the boundary row and everything
     * after it are gone (the hub removed them; the reader asked for the cut),
     * so only the prefix before [boundaryIndex] is left to show, and it is
     * marked for the authoritative latest replacement.
     *
     * The prefix keeps its position in the transcript — the view mode, the
     * history anchor and the row instances are untouched — so a reader who was
     * inside the kept rows stays where they were while the hub's snapshot
     * arrives. [boundaryIndex] is the index of the first removed row; a
     * boundary that is not in the window is the caller's to handle (it clears).
     */
    fun applyRewind(previous: MessageWindowState, boundaryIndex: Int): MessageWindowState {
        if (boundaryIndex <= 0) {
            // Nothing before the boundary: an empty reset, not a kept prefix.
            return beginLatestReset(previous, emptyList())
        }
        val keep = boundaryIndex.coerceAtMost(previous.messages.size)
        if (keep == previous.messages.size) {
            // The boundary is not in this window — the caller is expected to
            // have checked; keeping every row would claim a cut that never landed.
            return previous
        }
        return beginLatestReset(previous, previous.messages.subList(0, keep).toList())
    }

    // ------------------------------------------------------------ tail sync --

    /**
     * Web `beginTailSync`: claim a new sync generation. When the sync is
     * non-exclusive (`epoch != null && !requiresLatestReset && !preferLatestOnActivation`)
     * and [keepReader] is true, `olderGeneration` and `isLoadingMore` are
     * preserved so background tail catch-up does not cancel concurrent reader
     * paging.
     */
    fun beginTailSync(
        previous: MessageWindowState,
        keepReader: Boolean = !isExclusiveTailSync(previous),
    ): MessageWindowState = previous.copy(
        syncGeneration = previous.syncGeneration + 1,
        olderGeneration = if (keepReader) previous.olderGeneration else previous.olderGeneration + 1,
        isSyncingTail = true,
        isLoadingMore = if (keepReader) previous.isLoadingMore else false,
        warning = null,
    )

    /**
     * Web `finishTailSync`: settle the attempt [generation]. [warning] is
     * this attempt's own verdict, so it also decides
     * [MessageWindowState.loadFailed] — a warning failed the load, no warning
     * retried it successfully (rows and all).
     */
    fun finishTailSync(
        previous: MessageWindowState,
        generation: Long,
        warning: String?,
        failure: MessageReadFailure? = null,
    ): MessageWindowState = if (previous.syncGeneration != generation) {
        previous
    } else {
        previous.copy(isSyncingTail = false, warning = warning, loadFailed = warning != null, tailFailure = failure)
    }

    /**
     * Loop body of the after-cursor catch-up (web `runTailSync` inner
     * updater): filter slow REST rows superseded by concurrent SSE, merge the
     * page, adopt its epoch, advance [MessageWindowState.verifiedThrough] to
     * `nextAfter ?: after`, and advance the observed head
     * [MessageWindowState.newestPosition] to `max(current, nextAfter)`.
     */
    fun applyAfterPage(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        nextAfter: MessagePosition?,
        after: MessagePosition? = previous.verifiedThrough ?: previous.newestPosition,
        requestBaseline: Map<String, WindowMessage>? = null,
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        val fresh = if (requestBaseline != null) {
            filterSlowRestRows(previous.messages, responseMessages, requestBaseline)
        } else {
            responseMessages
        }
        val merged = mergeIntoWindow(previous, fresh, advanceTailRevision = true, isTargetLocked = isTargetLocked)
        if (merged.requiresLatestReset) {
            return merged.copy(epoch = page.epoch, warning = null)
        }
        val newest = maxPosition(nextAfter, merged.newestPosition)
        return merged.copy(
            verifiedThrough = nextAfter ?: after,
            readThroughRevision = maxOf(
                merged.readThroughRevision ?: 0,
                page.readThroughRevision ?: 0,
                merged.messages.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0,
            ),
            epoch = page.epoch,
            newestPosition = newest,
            warning = null,
        )
    }

    // ------------------------------------------------------------ view mode --

    /**
     * Re-enter tail mode (web `enterTailMode`): for a verified reading
     * timeline, only the projection moves to the end (`bufferedHistory = true`)
     * so reversing direction reuses cached rows without network. Otherwise
     * release any detached [PinnedHistory], trim to [VISIBLE_WINDOW_SIZE], and
     * drop cursors/epoch when [MessageWindowState.requiresLatestReset] is set.
     */
    fun enterTailMode(previous: MessageWindowState, isTargetLocked: Boolean = false): MessageWindowState {
        if (isReadingTimeline(previous, isTargetLocked) && previous.verifiedThrough != null) {
            val moved = previous.readingStartId != null ||
                (previous.messages.size > OLDER_LOAD_WINDOW_SIZE && previous.viewMode == MessageViewMode.History)
            return previous.copy(
                viewMode = MessageViewMode.Tail,
                bufferedHistory = true,
                readingStartId = null,
                messagesVersion = if (moved) previous.messagesVersion + 1 else previous.messagesVersion,
            )
        }
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        val forceLatest = previous.requiresLatestReset
        val oldest = if (trim.dropped.isNotEmpty()) {
            trim.oldest ?: derivePosition(trim.kept, PositionEnd.Oldest)
        } else {
            previous.oldestPosition
        }
        val releaseReader = previous.pinned != null
        val base = previous.withMessages(trim.kept)
        val moved = releaseReader || previous.readingStartId != null
        val messagesVersion = if (moved && base.messagesVersion == previous.messagesVersion) {
            base.messagesVersion + 1
        } else {
            base.messagesVersion
        }
        return base.copy(
            messagesVersion = messagesVersion,
            hasMore = previous.hasMore || trim.dropped.isNotEmpty(),
            viewMode = MessageViewMode.Tail,
            pinned = null,
            readingStartId = null,
            bufferedHistory = false,
            epoch = if (forceLatest) null else previous.epoch,
            oldestPosition = oldest,
            verifiedThrough = if (forceLatest) null else previous.verifiedThrough,
            newestPosition = if (forceLatest) null else previous.newestPosition,
            // An explicit jump to tail retires any in-flight read of a detached segment.
            isLoadingMore = if (releaseReader) false else previous.isLoadingMore,
            olderGeneration = if (releaseReader && previous.isLoadingMore) {
                previous.olderGeneration + 1
            } else {
                previous.olderGeneration
            },
            contextNewestPosition = null,
            hasMoreNewer = false,
        )
    }

    fun setViewMode(
        previous: MessageWindowState,
        mode: MessageViewMode,
        isTargetLocked: Boolean = false,
    ): MessageWindowState = when {
        previous.viewMode == mode -> previous
        mode == MessageViewMode.History -> {
            val start = visibleStart(previous)
            val moved = start != previous.readingStartId
            previous.copy(
                viewMode = MessageViewMode.History,
                readingStartId = start,
                messagesVersion = if (moved) previous.messagesVersion + 1 else previous.messagesVersion,
            )
        }
        else -> enterTailMode(previous, isTargetLocked)
    }

    data class Activation(val state: MessageWindowState, val requestedLatest: Boolean)

    /**
     * Session (re-)activation (web `activateMessageWindow`): trim back to the
     * visible window, and when a usable verified cursor exists, flag
     * `preferLatestOnActivation`.
     */
    fun activate(previous: MessageWindowState): Activation {
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        val forceLatest = previous.requiresLatestReset
        val hasUsableCursor = previous.verifiedThrough != null && previous.epoch != null && !forceLatest
        val preferLatestOnActivation = hasUsableCursor && trim.kept.isNotEmpty()
        val requestedLatest = preferLatestOnActivation && !previous.preferLatestOnActivation
        val invalidateRunningSync = requestedLatest && previous.isSyncingTail

        fun MessageWindowState.withActivationUpdates(): MessageWindowState {
            if (!preferLatestOnActivation) return this
            val flagged = copy(preferLatestOnActivation = true)
            return if (invalidateRunningSync) {
                flagged.copy(
                    syncGeneration = flagged.syncGeneration + 1,
                    olderGeneration = flagged.olderGeneration + 1,
                )
            } else {
                flagged
            }
        }

        if (
            previous.viewMode == MessageViewMode.Tail
            && previous.pinned == null
            && trim.kept.size == previous.messages.size
            && !forceLatest
        ) {
            val state = if (preferLatestOnActivation) previous.withActivationUpdates() else previous
            return Activation(state, requestedLatest)
        }
        val next = enterTailMode(previous)
        val state = if (preferLatestOnActivation) next.withActivationUpdates() else next
        return Activation(state, requestedLatest)
    }

    // ---------------------------------------------------------- older pages --

    sealed interface OlderPrecheck {
        data class Proceed(val before: MessagePosition) : OlderPrecheck
        data class Stop(val reason: OlderLoadOutcome.StopReason) : OlderPrecheck
    }

    fun olderLoadPrecheck(state: MessageWindowState): OlderPrecheck {
        val reader = pagingWindow(state)
        val before = reader.oldestPosition
        val exclusiveSync = state.isSyncingTail && isExclusiveTailSync(state)
        if (exclusiveSync || state.isLoadingMore) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Busy)
        }
        if (!reader.hasMore) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Exhausted)
        }
        if (before == null) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable)
        }
        return OlderPrecheck.Proceed(before)
    }

    fun beginOlderLoad(previous: MessageWindowState, generation: Long): MessageWindowState =
        previous.copy(olderGeneration = generation, isLoadingMore = true, warning = null)

    /**
     * An older page answered with a different epoch: every cursor is
     * meaningless. Drop epoch + cursors + pinned reader and flag the latest
     * reset; the caller then runs a tail sync and reports `stopped/epoch-reset`.
     */
    fun applyOlderEpochMismatch(previous: MessageWindowState, generation: Long): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(
                isLoadingMore = false,
                epoch = null,
                oldestPosition = null,
                newestPosition = null,
                verifiedThrough = null,
                pinned = null,
                readingStartId = null,
                bufferedHistory = false,
                contextNewestPosition = null,
                hasMoreNewer = false,
                requiresLatestReset = true,
            )
        }

    /** The `onBeforeApply` veto path: invalidate this load, keep the window. */
    fun rejectOlderApply(previous: MessageWindowState): MessageWindowState = previous.copy(
        olderGeneration = previous.olderGeneration + 1,
        isLoadingMore = false,
        warning = null,
    )

    fun applyOlderResponse(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        historyVersion: Long,
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        val window = pagingWindow(previous)
        val merged = mergeIntoWindow(
            window,
            responseMessages,
            mode = TrimMode.Prepend,
            regularLimit = OLDER_LOAD_WINDOW_SIZE,
            isTargetLocked = isTargetLocked,
        )
        val paged = merged.copy(
            hasMore = page.hasMore,
            epoch = page.epoch,
            oldestPosition = pagePosition(page.nextBeforeAt, page.nextBeforeSeq),
            isLoadingMore = false,
            historyVersion = historyVersion,
            warning = null,
        )
        return applyReadingPage(previous, paged)
    }

    fun failOlderLoad(previous: MessageWindowState, generation: Long, warning: String): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(isLoadingMore = false, warning = warning)
        }

    fun cancelOlderLoad(previous: MessageWindowState): MessageWindowState =
        if (!previous.isLoadingMore) {
            previous
        } else {
            previous.copy(
                olderGeneration = previous.olderGeneration + 1,
                isLoadingMore = false,
                warning = null,
            )
        }

    // ---------------------------------------------------------- newer pages --

    sealed interface NewerPrecheck {
        data class Proceed(val after: MessagePosition) : NewerPrecheck
        data class Stop(val reason: OlderLoadOutcome.StopReason) : NewerPrecheck
    }

    /**
     * Web `fetchNewerMessages`'s guard ladder. In pinned mode, forward paging
     * runs concurrently alongside non-exclusive tail ticks and walks from
     * `state.pinned.after`. In context-jump mode, it walks from
     * `state.contextNewestPosition` and yields to tail syncs.
     */
    fun newerLoadPrecheck(state: MessageWindowState, isTargetLocked: Boolean = false): NewerPrecheck {
        if ((state.isSyncingTail && state.pinned == null) || state.isLoadingMore) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Busy)
        }
        if (!projectTimelineView(state, isTargetLocked = isTargetLocked).hasMoreNewer) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Exhausted)
        }
        val after = state.pinned?.after ?: state.contextNewestPosition
        if (after == null || state.epoch == null) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable)
        }
        return NewerPrecheck.Proceed(after)
    }

    /** Claim the shared page-load slot for a forward page (web `olderGeneration` bump + `isLoadingMore`). */
    fun beginNewerLoad(previous: MessageWindowState, generation: Long): MessageWindowState =
        previous.copy(olderGeneration = generation, isLoadingMore = true, warning = null)

    fun applyNewerResponse(
        previous: MessageWindowState,
        retained: List<WindowMessage>,
        page: MessagesPage,
        historyVersion: Long,
        preserveMessageId: String?,
        transitionToTailOnCaughtUp: Boolean = previous.pinned == null,
    ): MessageWindowState {
        val reader = pagingWindow(previous)
        val merged = MessageMerge.mergeMessages(reader.messages, retained)
        val anchorIndex = if (preserveMessageId == null) {
            -1
        } else {
            merged.indexOfFirst { it.id == preserveMessageId || it.localId == preserveMessageId }
        }
        val trimLimit = if (anchorIndex >= 0) maxOf(HISTORY_WINDOW_SIZE, merged.size - anchorIndex) else HISTORY_WINDOW_SIZE
        val trim = trimPreservingQueued(merged, trimLimit, TrimMode.Append)
        val kept = trim.kept
        val oldest = trim.oldest ?: derivePosition(kept, PositionEnd.Oldest)
        val nextAfter = pagePosition(page.nextAfterAt, page.nextAfterSeq)
        val contextNewest = nextAfter
            ?: derivePosition(retained, PositionEnd.Newest)
            ?: reader.contextNewestPosition
        val responseHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
        val head = maxPosition(responseHead, previous.newestPosition)
        val caughtUp = !page.hasMore
        val paged = reader.withMessages(kept).copy(
            isLoadingMore = false,
            hasMore = reader.hasMore || kept.size < merged.size,
            oldestPosition = oldest ?: reader.oldestPosition,
            contextNewestPosition = contextNewest ?: reader.contextNewestPosition,
            newestPosition = head ?: previous.newestPosition,
            hasMoreNewer = !caughtUp,
            historyVersion = historyVersion,
            warning = null,
        )
        if (previous.pinned != null) {
            return applyReadingPage(previous, paged)
        }
        return if (caughtUp && transitionToTailOnCaughtUp) enterTailAfterCaughtUp(paged) else paged
    }

    fun enterTailAfterCaughtUp(previous: MessageWindowState): MessageWindowState {
        if (previous.viewMode == MessageViewMode.Tail &&
            !previous.hasMoreNewer &&
            previous.contextNewestPosition == null &&
            !previous.requiresLatestReset
        ) {
            return previous
        }
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        return previous.withMessages(trim.kept).copy(
            viewMode = MessageViewMode.Tail,
            hasMore = previous.hasMore || trim.dropped.isNotEmpty(),
            oldestPosition = if (trim.dropped.isNotEmpty()) {
                trim.oldest ?: derivePosition(trim.kept, PositionEnd.Oldest) ?: previous.oldestPosition
            } else {
                previous.oldestPosition
            },
            verifiedThrough = previous.contextNewestPosition ?: previous.verifiedThrough ?: previous.newestPosition,
            contextNewestPosition = null,
            hasMoreNewer = false,
            requiresLatestReset = false,
        )
    }

    // -------------------------------------------------------- context loads --

    /**
     * The web's literal warning when a searched message no longer resolves
     * (`loadMessageContext`, message-window-store.ts): the store keeps the
     * English literal for parity; the app layer localizes it.
     */
    const val CONTEXT_TARGET_UNAVAILABLE_WARNING = "The searched message is no longer available"

    /**
     * A `200 null` context response, or one whose target row is missing from
     * the retained set (web `loadMessageContext`'s two unavailable paths).
     * The cached window may predate appends or a rewind, so force the next
     * tail sync to replace it instead of leaving a stale suffix rendered
     * behind the dismissed jump — but only when there are rows to replace.
     * [warning] is null for the bare-null response and
     * [CONTEXT_TARGET_UNAVAILABLE_WARNING] for the missing target.
     */
    fun finishContextLoadUnavailable(
        previous: MessageWindowState,
        generation: Long,
        warning: String?,
    ): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(
                requiresLatestReset = previous.messages.isNotEmpty() || previous.requiresLatestReset,
                isLoadingMore = false,
                warning = warning,
            )
        }

    /**
     * Replace the server portion of the window with a bounded context around
     * a search hit (web `loadMessageContext`'s apply updater). [retained] is
     * the response's rows already filtered by [shouldRetainWindowMessage] and
     * verified to contain the target row.
     *
     * Merge order: local optimistic/queued rows survive, then the retained
     * context, then rows whose **identity** changed since [requestBaseline]
     * (concurrent SSE) — merged after the retained block — and the result is
     * trimmed to [OLDER_LOAD_WINDOW_SIZE] from the newest end.
     *
     * Cursor split: `oldestPosition` takes the page's `nextBefore` (older
     * paging), `newestPosition` stays on the page's snapshot head (tail sync),
     * and [contextNewestPosition] derives from the contiguous context rows
     * only — queued/optimistic rows and rows that arrived while the request
     * was in flight must not advance the forward cursor, or the history in
     * between would be stranded past it.
     */
    fun applyMessageContextResponse(
        previous: MessageWindowState,
        retained: List<WindowMessage>,
        page: MessageContextPage,
        requestBaseline: Map<String, WindowMessage>,
    ): MessageWindowState {
        val preservedLocalMessages = previous.messages.filter { it.isOptimistic || it.isQueuedForInvocation }
        val concurrentMessages = previous.messages.filter { requestBaseline[it.id] !== it }
        val merged = MessageMerge.mergeMessages(
            MessageMerge.mergeMessages(preservedLocalMessages, retained),
            concurrentMessages,
        )
        val kept = trimPreservingQueued(merged, OLDER_LOAD_WINDOW_SIZE, TrimMode.Prepend).kept
        val contiguous = retained.filter { !it.isQueuedForInvocation && !it.isOptimistic }
        val contextNewest = derivePosition(contiguous, PositionEnd.Newest)
        val snapshotHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
        return previous.withMessages(kept).copy(
            hasMore = page.hasMore,
            epoch = page.epoch,
            viewMode = MessageViewMode.History,
            oldestPosition = pagePosition(page.nextBeforeAt, page.nextBeforeSeq),
            newestPosition = snapshotHead,
            verifiedThrough = null,
            pinned = null,
            readingStartId = null,
            bufferedHistory = false,
            contextNewestPosition = contextNewest,
            hasMoreNewer = contextNewest != null && snapshotHead != null && contextNewest < snapshotHead,
            requiresLatestReset = true,
            isLoadingMore = false,
            historyVersion = previous.historyVersion + 1,
            warning = null,
        )
    }

    // ------------------------------------------------------------ live rows --

    /**
     * SSE `message-received` ingest (web `ingestIncomingMessages`): merge,
     * then — when an epoch is cached and no reset is pending — advance the
     * observed head ([MessageWindowState.newestPosition]) ONLY (NEVER
     * [MessageWindowState.verifiedThrough]), **including rows the pipeline
     * hides**. Edits to rows residing in a detached [PinnedHistory] update
     * `pinned.rows` in place without leaking those historical rows back into
     * the live tail.
     */
    fun ingestIncoming(
        previous: MessageWindowState,
        incoming: List<WindowMessage>,
        isTargetLocked: Boolean = false,
    ): MessageWindowState {
        if (incoming.isEmpty()) return previous
        var base = previous
        var tail = incoming
        val pinned = previous.pinned
        if (pinned != null) {
            val pinnedIds = pinned.rows.mapTo(HashSet()) { it.id }
            val edits = incoming.filter { it.id in pinnedIds }
            if (edits.isNotEmpty()) {
                val retainedEdits = edits.filter { shouldRetainWindowMessage(it) }
                if (retainedEdits.isNotEmpty()) {
                    val pinnedById = pinned.rows.associateBy { it.id }
                    val preservedEdits = retainedEdits.map { preserveLocalFullRow(pinnedById[it.id], it) }
                    base = base.copy(
                        pinned = pinned.copy(rows = MessageMerge.mergeMessages(pinned.rows, preservedEdits)),
                        messagesVersion = base.messagesVersion + 1,
                    )
                }
                val tailIds = base.messages.mapTo(HashSet()) { it.id }
                val editIds = edits.mapTo(HashSet()) { it.id }
                tail = incoming.filter { it.id !in editIds || it.id in tailIds }
            }
        }
        val merged = mergeIntoWindow(base, tail, advanceTailRevision = true, isTargetLocked = isTargetLocked)
        if (merged.epoch == null || merged.requiresLatestReset) {
            return merged
        }
        val incomingNewest = derivePosition(incoming, PositionEnd.Newest)
        val currentNewest = merged.newestPosition
        val newest = if (incomingNewest != null && (currentNewest == null || incomingNewest > currentNewest)) {
            incomingNewest
        } else {
            currentNewest
        }
        return merged.copy(
            newestPosition = newest,
            // Dual-cursor invariant: verifiedThrough is NEVER advanced by SSE ingest.
            readThroughRevision = merged.readThroughRevision?.let { revision ->
                maxOf(revision, incoming.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0)
            },
        )
    }

    /** Optimistic append (web `appendOptimisticMessage`): never advances the newest cursor. */
    fun appendOptimistic(previous: MessageWindowState, message: WindowMessage): MessageWindowState =
        mergeIntoWindow(
            previous,
            listOf(message),
            mode = if (previous.viewMode == MessageViewMode.History) TrimMode.Prepend else TrimMode.Append,
            advanceTailRevision = true,
        )

    /**
     * A client word for its own send (web `updateMessageStatus`): the answer
     * of a POST, a watchdog failure, or a heal that learns the request
     * reached the hub after all.
     *
     * The authoritative delivery word sits on the wire row; older windows
     * also represent it as an Indeterminate status. Neither representation
     * may be replaced by a successful POST, and an invocation is terminal.
     * Failure remains the local display priority, without erasing the wire
     * verdict.
     */
    fun updateStatus(previous: MessageWindowState, localId: String, status: MessageStatus): MessageWindowState {
        if (localId.isEmpty()) return previous
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId != localId || message.status == status) {
                message
            } else if (status != MessageStatus.Failed && (message.deliveryUnconfirmed || message.invokedAtOrNull != null)) {
                message
            } else {
                changed = true
                message.copy(status = status)
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    /** Mark a row's native delivery outcome as unknown without invoking it (web `markMessagesIndeterminate`). */
    fun markIndeterminate(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState = markUnconfirmedDelivery(previous, localIds, dispatching = false, onlyIf = onlyIf)

    /**
     * Mark rows as "delivery pending" (web `markMessagesDispatching`): a live
     * dispatch is under way (SSE `messages-indeterminate {dispatching:true}`,
     * a `steered` answer, or the hub's `delivery_state = 'dispatching'`). The
     * row stays uninvoked and offers no manual retry — it is on its way, not
     * lost. Rows already invoked never flip back, and a row already in the
     * requested state is left as it is (reference-stable no-op).
     */
    fun markDispatching(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState = markUnconfirmedDelivery(previous, localIds, dispatching = true, onlyIf = onlyIf)

    /** Try a local Steer receipt's hold on a row still awaiting ordinary delivery. */
    fun holdSteeredDelivery(previous: MessageWindowState, localId: String): MessageWindowState {
        val current = previous.messages.firstOrNull { it.localId == localId } ?: return previous
        if (!current.isQueuedForInvocation || current.deliveryUnconfirmed) return previous
        return markUnconfirmedDelivery(
            previous, listOf(localId), dispatching = true, onlyIf = mapOf(localId to current), steerReceiptHold = true,
        )
    }

    /**
     * Web `markUnconfirmedDelivery`: put the row into the `indeterminate`
     * delivery state, with [dispatching] saying whether a live dispatch is
     * still unconfirmed (`deliveryPending`). Already-invoked rows are left
     * alone — a late non-terminal snapshot never overrides a newer consume.
     *
     * [onlyIf] (null on the SSE path) carries the row instances a
     * queued-state verdict was computed against: the web's marks are
     * synchronous, so its `unchanged` check and the write are one step; here
     * each mark is a suspend update and SSE can land between the check and
     * the write, so a verdict applies only to rows that are still the very
     * instances it read. A non-terminal verdict then can never overwrite a
     * newer SSE word, however the interleaving falls.
     */
    private fun markUnconfirmedDelivery(
        previous: MessageWindowState,
        localIds: List<String>,
        dispatching: Boolean,
        onlyIf: Map<String, WindowMessage>? = null,
        steerReceiptHold: Boolean = false,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val ids = localIds.toSet()
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId == null
                || message.localId !in ids
                || message.invokedAtOrNull != null
                || (onlyIf != null && message !== onlyIf[message.localId])
                || (message.deliveryUnconfirmed && message.deliveryPending == dispatching &&
                    message.steerReceiptHold == steerReceiptHold)
            ) {
                message
            } else {
                changed = true
                message.copy(
                    status = if (message.status == MessageStatus.Failed) MessageStatus.Failed else MessageStatus.Indeterminate,
                    wire = message.wire.copy(deliveryState = "indeterminate", deliveryPending = if (dispatching) true else null),
                    steerReceiptHold = steerReceiptHold,
                )
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    fun markRequeued(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val ids = localIds.toSet()
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId == null
                || message.localId !in ids
                || !message.deliveryUnconfirmed
                || (onlyIf != null && message !== onlyIf[message.localId])
            ) {
                message
            } else {
                changed = true
                message.copy(
                    status = if (message.status == MessageStatus.Indeterminate) MessageStatus.Queued else message.status,
                    wire = message.wire.copy(deliveryState = null, deliveryPending = null),
                    steerReceiptHold = false,
                )
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    /** `message-cancelled` / optimistic DELETE removal: matches localId OR id; idempotent. */
    fun removeByLocalIdOrId(previous: MessageWindowState, localId: String): MessageWindowState {
        if (localId.isEmpty()) return previous
        val messages = previous.messages.filter { it.localId != localId && it.id != localId }
        return if (messages.size == previous.messages.size) previous else previous.withMessages(messages)
    }

    /**
     * SSE `messages-consumed` (web `markMessagesConsumed`): stamp `invokedAt`
     * and flip status to `sent` on matching rows (skip `failed`), then
     * re-sort — the row moves from its enqueue position to its invocation
     * position. Never advances the newest cursor. [steered] additionally
     * stamps the live-only marker (badge stays until the row leaves).
     */
    fun markConsumed(
        previous: MessageWindowState,
        localIds: List<String>,
        invokedAt: Long,
        steered: Boolean = false,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val idSet = localIds.toSet()
        var changed = false
        val updated = previous.messages.map { message ->
            val localId = message.localId
            if (localId == null || localId !in idSet || message.status == MessageStatus.Failed) {
                return@map message
            }
            val needsStatus = message.status != MessageStatus.Sent
            val needsInvokedAt = message.wire.hasExplicitNullInvokedAt
            val needsSteered = steered && !message.steered
            val needsClearDelivery = message.deliveryUnconfirmed || message.steerReceiptHold
            if (!needsStatus && !needsInvokedAt && !needsSteered && !needsClearDelivery) return@map message
            changed = true
            var next = message
            if (needsStatus) next = next.copy(status = MessageStatus.Sent)
            if (needsInvokedAt) next = next.withInvokedAt(invokedAt)
            if (needsSteered) next = next.copy(steered = true)
            // Web `markMessagesConsumed` strips the client hold (deliveryState,
            // deliveryPending): a consume outranks every unsettled-delivery word.
            if (needsClearDelivery) next = next.copy(
                wire = next.wire.copy(deliveryState = null, deliveryPending = null),
                steerReceiptHold = false,
            )
            next
        }
        if (!changed) return previous
        return previous
            .withMessages(MessageMerge.mergeMessages(emptyList(), updated))
            .copy(tailRevision = previous.tailRevision + 1)
    }

    // -------------------------------------------------- queued reconciliation --

    /** Web `isQueuedReconcileCandidate`. */
    private fun isQueuedReconcileCandidate(message: WindowMessage): Boolean {
        if (message.localId == null || !message.isQueuedForInvocation) return false
        if (!message.isOptimistic) return true
        return message.status == MessageStatus.Queued || message.status == MessageStatus.Sent
    }

    /** Candidate localIds for the queued-state round trip, in window order. */
    fun queuedReconcileCandidateLocalIds(state: MessageWindowState): List<String> {
        val localIds = LinkedHashSet<String>()
        for (message in state.messages) {
            if (isQueuedReconcileCandidate(message)) {
                localIds.add(message.localId!!)
            }
        }
        return localIds.toList()
    }

    /**
     * Apply the queued-state verdict (web `reconcileQueuedLocalIds`): drop
     * candidates that are in neither the still-queued list nor (post
     * `markConsumed`) invoked — they were deleted server-side.
     */
    fun reconcileQueuedLocalIds(
        previous: MessageWindowState,
        candidateLocalIds: List<String>,
        queuedLocalIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState {
        if (candidateLocalIds.isEmpty()) return previous
        val candidates = candidateLocalIds.toSet()
        val queued = queuedLocalIds.toSet()
        val messages = previous.messages.filter { message ->
            val localId = message.localId
            if (localId == null || localId !in candidates) return@filter true
            // A row the verdict no longer recognizes as held is dropped — but
            // only the row the verdict read: one an SSE word replaced in the
            // meantime is the newer truth, and stays (see [markUnconfirmedDelivery]'s onlyIf).
            if (onlyIf != null && message !== onlyIf[localId]) return@filter true
            localId in queued || !isQueuedReconcileCandidate(message)
        }
        return if (messages.size == previous.messages.size) previous else previous.withMessages(messages)
    }

    // ---------------------------------------------------------- persistence --

    /**
     * A live context/history window ([applyMessageContextResponse] left its
     * forward cursor set): its rows deliberately stop short of the head
     * recorded in `newestPosition`. [PersistedMessageWindow] can carry
     * neither that forward cursor nor the reset flag, so [toPersisted]
     * degrades the persisted head for such a window — hydration then demands
     * an authoritative latest page (which also replaces the stale context
     * rows) instead of a cursor catch-up that would strand the skipped
     * interval. The rows themselves stay durable throughout: local sends,
     * queued state and removals must survive a kill mid-context.
     */
    fun isContextHistoryWindow(state: MessageWindowState): Boolean =
        state.contextNewestPosition != null

    /** Web `shouldPersistState`. */
    fun shouldPersist(state: MessageWindowState): Boolean =
        state.messages.isNotEmpty()
            || state.hasMore
            || state.epoch != null
            || state.oldestPosition != null
            || state.newestPosition != null

    /** Tail cap for persisted cold-start snapshots — paints the first screen instantly while cutting write amplification. */
    const val PERSISTED_TAIL_LIMIT = 80

    fun toPersisted(state: MessageWindowState): PersistedMessageWindow {
        val durable = state.messages.filterNot { it.id.startsWith("live-stream:") }
        val trimmed = durable.size > PERSISTED_TAIL_LIMIT
        val persistedMessages = if (trimmed) durable.takeLast(PERSISTED_TAIL_LIMIT) else durable
        val oldest = if (trimmed) {
            derivePosition(persistedMessages, PositionEnd.Oldest) ?: state.oldestPosition
        } else {
            state.oldestPosition
        }
        // A context window's rows stop short of the head it records in
        // newestPosition; persisting that head would rehydrate as an ordinary
        // tail window whose After catch-up starts past the skipped interval,
        // stranding the rows in between. Degrade the head to null so
        // hydration demands the authoritative latest page instead — while the
        // rows themselves (local sends, queued state, removals) persist.
        val newest = if (isContextHistoryWindow(state)) null else state.newestPosition
        val verified = if (isContextHistoryWindow(state)) null else state.verifiedThrough
        return PersistedMessageWindow(
            messages = persistedMessages,
            hasMore = state.hasMore || trimmed,
            oldestPositionAt = oldest?.at,
            oldestPositionSeq = oldest?.seq,
            newestPositionAt = newest?.at,
            newestPositionSeq = newest?.seq,
            epoch = state.epoch,
            verifiedThroughAt = verified?.at,
            verifiedThroughSeq = verified?.seq,
            bufferedHistory = state.bufferedHistory || isReadingTimeline(state),
        )
    }

    /**
     * Rebuild a state from a persisted snapshot (web `hydrateState`):
     * interrupted `sending` rows restore to `queued`/`sent`, and a snapshot
     * with rows but no usable cursor/epoch starts flagged for a latest reset.
     *
     * Dual-cursor invariant: when the persisted snapshot lacks
     * `verifiedThroughAt/Seq`, `verifiedThrough` stays `null` (never guessed
     * from `newestPosition`), so the window stays provisional until verified
     * by a server page.
     */
    fun hydrate(sessionId: String, persisted: PersistedMessageWindow): MessageWindowState {
        val restored = persisted.messages.map { message ->
            if (message.status != MessageStatus.Sending) {
                message
            } else {
                message.copy(
                    status = if (message.wire.hasExplicitNullInvokedAt) MessageStatus.Queued else MessageStatus.Sent,
                )
            }
        }
        val oldest = pagePosition(persisted.oldestPositionAt, persisted.oldestPositionSeq)
        val newest = pagePosition(persisted.newestPositionAt, persisted.newestPositionSeq)
        val verified = pagePosition(persisted.verifiedThroughAt, persisted.verifiedThroughSeq)
        val epoch = persisted.epoch?.takeIf { it >= 0 }
        return createState(sessionId)
            .withMessages(MessageMerge.mergeMessages(emptyList(), restored))
            .copy(
                hasMore = persisted.hasMore,
                oldestPosition = oldest,
                newestPosition = newest,
                verifiedThrough = verified,
                bufferedHistory = persisted.bufferedHistory,
                epoch = epoch,
                requiresLatestReset = persisted.messages.isNotEmpty() && (newest == null || epoch == null),
            )
    }

    // ---------------------------------------------------------------- seed --

    /**
     * Seed a fresh window from another session's (web
     * `seedMessageWindowFromSession`) — resume/reopen may hand back a
     * different session id; the old rows render instantly while
     * `requiresLatestReset` forces a fresh latest page underneath. Cursor
     * epoch and newest position are NOT carried over.
     */
    fun seededState(source: MessageWindowState, target: MessageWindowState): MessageWindowState =
        createState(target.sessionId)
            .withMessages(source.messages.map { it.copy(wire = it.wire.copy(contentRevision = null)) })
            .copy(
                hasMore = source.hasMore,
                tailRevision = source.tailRevision,
                oldestPosition = source.oldestPosition,
                requiresLatestReset = true,
                syncGeneration = target.syncGeneration + 1,
                olderGeneration = target.olderGeneration + 1,
            )
}
