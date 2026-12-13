package app.hapi.data.store

import app.hapi.data.api.asMessageReadFailure
import app.hapi.protocol.window.MessageReadFailure

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.chat.AGENT_MESSAGE_PAYLOAD_TYPE
import app.hapi.protocol.window.MessageContextLoadResult
import app.hapi.protocol.window.MessageMerge
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.MessageWindowLogic
import app.hapi.protocol.window.HISTORY_WINDOW_SIZE
import app.hapi.protocol.window.INITIAL_PAGE_SIZE
import app.hapi.protocol.window.MAX_BUFFERED_BYTES
import app.hapi.protocol.window.MAX_CATCH_UP_PAGES
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.NewerLoadOutcome
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.OLDER_LOAD_WINDOW_SIZE
import app.hapi.protocol.window.PAGE_SIZE
import app.hapi.protocol.window.VISIBLE_WINDOW_SIZE
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.SyncEvent
import java.util.Collections
import java.util.IdentityHashMap
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.yield
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** What the chat screen renders — mirror of the web `useMessages` return shape. */
data class MessageWindowUiState(
    val messages: List<WindowMessage>,
    val hasMore: Boolean,
    val isSyncingTail: Boolean,
    val isLoadingMore: Boolean,
    val warning: String?,
    val viewMode: MessageViewMode,
    val messagesVersion: Long,
    val historyVersion: Long,
    val tailRevision: Long,
    /** Newer rows exist between the loaded context window and the live head (web `hasMoreNewer`). */
    val hasMoreNewer: Boolean = false,
)

/**
 * Per-session message window orchestration — the async half of the web
 * reference `web/src/lib/message-window-store.ts`, driving the pure
 * transitions in `MessageWindowLogic` over a [StateFlow].
 *
 * Concurrency model: the web store is single-threaded JS whose interleaving
 * points are its `await`s; here every synchronous read-modify-write segment
 * between transport calls runs under [stateMutex], and the generation
 * counters + request-baseline identity checks (ported as-is) handle whatever
 * interleaves across the api calls — which are deliberately made **outside**
 * the lock. Tail syncs are single-flight per session with an optional
 * trailing re-run, exactly like the web `TailSyncController`.
 */
class MessageWindowStore(
    val sessionId: String,
    private val api: MessagesApi,
    private val scope: CoroutineScope,
    private val snapshots: WindowSnapshots? = null,
    initialState: MessageWindowState? = null,
    private val historyRetentionLimit: Int = HISTORY_WINDOW_SIZE,
    private val previewMode: Boolean = false,
    private val warmupCoordinator: SessionWarmupCoordinator? = null,
    private val warmCache: WarmSessionCache? = null,
    private val maxBufferedBytes: Int = MAX_BUFFERED_BYTES,
) {
    private val stateMutex = Mutex()
    private val seedRawState = (initialState ?: MessageWindowLogic.createState(sessionId))
        .copy(historyRetentionLimit = historyRetentionLimit)
    private val _rawState = MutableStateFlow(seedRawState)

    /** Unprojected internal window state (web `getMessageWindowState`); tests/diagnostics inspect live cursors and buffered rows here. */
    val rawState: StateFlow<MessageWindowState> = _rawState.asStateFlow()

    @Volatile
    private var lastProjectedView: MessageWindowState = MessageWindowLogic.projectTimelineView(seedRawState)
    private val _state = MutableStateFlow(lastProjectedView)

    /**
     * Projected timeline view (web `getTimelineView`): masks `readThroughRevision`
     * while provisional or pinned, serves `pinned.rows` / `readingSlice` with
     * memoized reference stability so background streaming never churns a
     * pinned/history reader's `messagesVersion` or row list.
     */
    val state: StateFlow<MessageWindowState> = _state.asStateFlow()

    /** Provisional cold-paint rows loaded from [warmCache]; never enters [_rawState] or certifies cursors. */
    private var coldPaintRows: List<WindowMessage>? = null
    private var coldPaintHasMore: Boolean = false

    /** True when the current/next tail sync requires exclusive ownership over reader paging. */
    val isExclusiveTailSync: Boolean
        get() = _rawState.value.let { it.isSyncingTail && MessageWindowLogic.isExclusiveTailSync(it) }

    /** Web `windowNeedsReconcile`: true when the window is provisional, cold, reset-marked, or errored. */
    fun needsReconcile(): Boolean = MessageWindowLogic.windowNeedsReconcile(_rawState.value)

    /**
     * Seed provisional cold-paint rows from [warmCache] when the store has no
     * live rows or epoch yet (web `hydrateMessageWindowFromIdb` warm fallback).
     * Never writes to [rawState], never sets `epoch` or `verifiedThrough`, and
     * clears automatically when the first real page lands.
     */
    suspend fun coldPaintFromWarmCache(): Boolean {
        val cache = warmCache ?: return false
        if (_rawState.value.messages.isNotEmpty() || _rawState.value.epoch != null) return false
        val payload = cache.load(sessionId) ?: return false
        val retained = payload.response.messages
            .map { it.asWindowMessage() }
            .filter { MessageWindowLogic.shouldRetainWindowMessage(it) }
        if (retained.isEmpty()) return false
        return stateMutex.withLock {
            val current = _rawState.value
            if (current.messages.isNotEmpty() || current.epoch != null) {
                false
            } else {
                coldPaintRows = retained
                coldPaintHasMore = payload.response.page.hasMore
                publishStateLocked(current)
                true
            }
        }
    }

    /**
     * UI-facing projection — the fields the web `useMessages` hook returns;
     * cursor/generation internals stay off the render path.
     */
    val uiState: Flow<MessageWindowUiState> = state
        .map { current ->
            MessageWindowUiState(
                messages = current.messages,
                hasMore = current.hasMore,
                isSyncingTail = current.isSyncingTail,
                isLoadingMore = current.isLoadingMore,
                warning = current.warning,
                viewMode = current.viewMode,
                messagesVersion = current.messagesVersion,
                historyVersion = current.historyVersion,
                tailRevision = current.tailRevision,
                hasMoreNewer = current.hasMoreNewer,
            )
        }
        .distinctUntilChanged()

    // ------------------------------------------------------- tail controller --

    private val controllerLock = Any()
    private var running: TailRun? = null
    private var trailingRequested = false

    /** Active reader page-load transport job (`fetchOlder` / `fetchNewer` / `loadMessageContext`). */
    private var activeReaderJob: Job? = null
    /** True when [activeReaderJob] is safe to run alongside a non-exclusive tail tick (`fetchOlder` or pinned `fetchNewer`). */
    private var activeReaderIsConcurrentSafe: Boolean = false

    /**
     * Identity set of row instances added by `Before` pages (web
     * `olderPageRows` `WeakSet`), guarded by [stateMutex], so old-epoch
     * historical pages are never mistaken for concurrent SSE during an
     * authoritative latest replacement.
     */
    private val olderPageRows: MutableSet<WindowMessage> = Collections.newSetFromMap(IdentityHashMap())

    /** Bumped by [clear]/[seedFrom] so a finished run stops chaining trailing runs. */
    private var controllerEpoch = 0

    /** In-flight single-message full fetches (`R3-12`), keyed by messageId to deduplicate concurrent expansions. */
    private val fullMessageInFlight = HashMap<String, Deferred<WindowMessage?>>()

    // ------------------------------------------------------- target lock --

    /**
     * The window is opened for one historical search target and nothing else
     * may reclaim it (web `messageWindowTargetLocks`): no activation trim, no
     * tail sync, no gap-recovery replacement, and no tail retry ladder — a
     * reconnect refresh landing on top of the targeted context would swap the
     * rows the reader jumped to for the session's tail.
     *
     * Volatile rather than locked: every guard reads it on a hot path (an SSE
     * frame, a viewport pump) and none of them may suspend just to look.
     */
    @Volatile
    private var targetLocked = false

    /**
     * The row the lock is held for — the searched message's id as the jump
     * named it (`null` for a target that only names a pending request). A
     * release names the row it lets go of, so a superseded jump's exit cannot
     * unlock the newer one's window.
     */
    @Volatile
    var locatedMessageId: String? = null
        private set

    /** Web `messageWindowTargetLocks.has`: whether background syncs must leave this window alone. */
    val isTargetLocked: Boolean get() = targetLocked

    /**
     * Web `setMessageWindowTargetLock`: mark the session as being opened for a
     * specific historical search target, and release it once that context has
     * rendered (or failed, or was left behind).
     *
     * A lock stops the queued tail run too: a trailing run requested before
     * the lock landed would otherwise start the moment the current one
     * finishes, past every guard. The run already in flight is *not* cut — on
     * this side of the port the locate path drains it before it asks for the
     * searched row (see [loadMessageContext]), so cutting it would only make
     * the reader wait again.
     *
     * @param locked true to hold the window, false to let background syncs
     *   resume. A release naming a row other than [locatedMessageId] is a
     *   superseded jump's exit and leaves the newer lock in force.
     */
    fun setTargetLock(locked: Boolean, locatedMessageId: String? = null) {
        if (locked) {
            this.locatedMessageId = locatedMessageId
            targetLocked = true
            synchronized(controllerLock) { trailingRequested = false }
            return
        }
        if (locatedMessageId != null && this.locatedMessageId != null &&
            this.locatedMessageId != locatedMessageId
        ) {
            return
        }
        targetLocked = false
        this.locatedMessageId = null
    }

    /** In-memory delta stream accumulators (`R3-08`), keyed by streamId; guarded by [stateMutex]. */
    private val activeStreams = HashMap<String, ActiveDeltaStream>()

    /**
     * Rewind boundaries this window has already sliced (web
     * `appliedRewindLocalIds`), guarded by [stateMutex]. The same cut arrives
     * at least twice — the frame is replayed on reconnect, and the client's
     * own forced resync after the rewind POST races it — and only the first
     * copy may remove rows: a second slice would cut again from a prefix that
     * no longer holds the boundary. Entries live with the window (web keys them
     * per session and drops them only when the window is evicted).
     */
    private val appliedRewindBoundaries = HashSet<String>()

    private data class ActiveDeltaStream(
        val streamId: String,
        val kind: String,
        val text: StringBuilder,
        val createdAt: Long,
        var lastSeq: Long,
        var expectedOffset: Int,
    )

    /**
     * True right after a cold open (no prior local cursor) lands its initial
     * short page: an immediate gap recovery (`recoverAfterGapResume`) skips
     * the empty `After` catch-up round-trip and goes straight to the latest
     * page / manifest reconcile (saving 1 RTT).
     */
    @Volatile
    private var coldOpenPendingReconcile = false

    private class TailRun(val prefersLatest: Boolean, val pendingRecovery: Boolean) {
        lateinit var job: Deferred<Unit>
    }

    private sealed interface SyncDecision {
        data class Await(val job: Deferred<Unit>) : SyncDecision
        data class Drain(val observed: Deferred<Unit>) : SyncDecision
    }

    /**
     * Run (or join) a tail sync (web `syncTailMessages`). With
     * [ensureAfterCurrent] the call drains: if a run is already in flight, a
     * trailing run is requested and awaited, so the caller returns only after
     * a sync that STARTED at or after this call.
     */
    suspend fun syncTail(ensureAfterCurrent: Boolean = false, allowingHistoryReset: Boolean = false) {
        // Web `syncTailMessages`'s first line: a window held for a searched row
        // is not read into by the tail. An authoritative history reset is the
        // one word that outranks the pause (the web clears the lock before its
        // own reset sync, this store takes the verdict as it arrives).
        if (targetLocked && !allowingHistoryReset) return
        if (allowingHistoryReset) {
            val (epoch, pending) = synchronized(controllerLock) { controllerEpoch to running?.job }
            pending?.join()
            val job = synchronized(controllerLock) {
                if (epoch != controllerEpoch) return
                startTailSyncLocked(allowingHistoryReset = true)
            }
            job.join()
            return
        }
        val decision: SyncDecision = synchronized(controllerLock) {
            val current = running
            val state = _rawState.value
            when {
                current == null -> SyncDecision.Await(startTailSyncLocked())
                state.preferLatestOnActivation || state.pendingGapRecovery ->
                    // A running sync snapshotted its mode at start; a newly
                    // requested latest reconciliation (cached re-entry or gap
                    // recovery) must not let that older run commit a plain
                    // cursor merge or a full replacement over it.
                    when {
                        current.prefersLatest && !state.pendingGapRecovery ->
                            SyncDecision.Await(current.job)
                        current.pendingRecovery && state.pendingGapRecovery ->
                            SyncDecision.Await(current.job)
                        else -> {
                            trailingRequested = false
                            SyncDecision.Await(startTailSyncLocked())
                        }
                    }
                !ensureAfterCurrent -> SyncDecision.Await(current.job)
                else -> {
                    trailingRequested = true
                    SyncDecision.Drain(current.job)
                }
            }
        }
        when (decision) {
            is SyncDecision.Await -> decision.job.join()
            is SyncDecision.Drain -> drainTailSync(decision.observed)
        }
    }

    private fun startTailSyncLocked(allowingHistoryReset: Boolean = false): Deferred<Unit> {
        val superseded = running
        val epoch = controllerEpoch
        val run = TailRun(
            prefersLatest = _rawState.value.preferLatestOnActivation,
            pendingRecovery = _rawState.value.pendingGapRecovery,
        )
        // UNDISPATCHED mirrors the web: `runTailSync` executes to its first true
        // suspension (normally the api call) before `startTailSync` returns, so
        // `beginTailSync`'s generation bump lands synchronously and an in-flight
        // run it replaces cannot commit another page in between.
        run.job = scope.async(start = CoroutineStart.UNDISPATCHED) { runTailSync(allowingHistoryReset) }
        running = run
        // Cancel the superseded sync job so its in-flight OkHttp call aborts
        // immediately instead of competing for weak-network bandwidth.
        superseded?.job?.cancel()
        run.job.invokeOnCompletion {
            synchronized(controllerLock) {
                if (controllerEpoch != epoch || running !== run) return@invokeOnCompletion
                running = null
                if (!trailingRequested) return@invokeOnCompletion
                trailingRequested = false
                startTailSyncLocked()
            }
        }
        return run.job
    }

    /** Web `waitForTailSyncDrain`: follow the chain until no newer run exists. */
    private suspend fun drainTailSync(observed: Deferred<Unit>) {
        val epoch = synchronized(controllerLock) { controllerEpoch }
        var current: Deferred<Unit>? = observed
        while (current != null) {
            current.join()
            current = synchronized(controllerLock) {
                if (controllerEpoch != epoch) return
                val next = running?.job
                if (next != null && next !== current) next else null
            }
        }
    }

    private fun isCurrentTailSync(generation: Long): Boolean =
        _rawState.value.syncGeneration == generation

    private fun cancelActiveReaderJob() {
        val job = synchronized(controllerLock) {
            val current = activeReaderJob
            activeReaderJob = null
            activeReaderIsConcurrentSafe = false
            current
        }
        job?.cancel()
    }

    private fun registerReaderJob(job: Job, concurrentSafe: Boolean) {
        val previous = synchronized(controllerLock) {
            val prev = activeReaderJob
            activeReaderJob = job
            activeReaderIsConcurrentSafe = concurrentSafe
            prev
        }
        previous?.cancel()
    }

    private fun clearReaderJob(job: Job) {
        synchronized(controllerLock) {
            if (activeReaderJob === job) {
                activeReaderJob = null
                activeReaderIsConcurrentSafe = false
            }
        }
    }

    private suspend fun runTailSync(allowingHistoryReset: Boolean) {
        val warmupHold = warmupCoordinator?.hold()
        var cancelReaderOnBegin = false
        val generation = update { previous ->
            val exclusive = MessageWindowLogic.isExclusiveTailSync(previous)
            val readerSafe = synchronized(controllerLock) { activeReaderIsConcurrentSafe }
            val keepReader = !exclusive && (!previous.isLoadingMore || readerSafe)
            if (!keepReader) cancelReaderOnBegin = true
            MessageWindowLogic.beginTailSync(previous, keepReader = keepReader)
        }.syncGeneration
        if (cancelReaderOnBegin) {
            cancelActiveReaderJob()
        }
        try {
            val initial = _rawState.value
            val initialCursor = initial.verifiedThrough
            val preferLatestOnActivation = initial.preferLatestOnActivation
            val pendingGapRecovery = initial.pendingGapRecovery
            val canIncrement = initialCursor != null
                && initial.epoch != null
                && !initial.requiresLatestReset
                // A pending gap recovery must run its cursor catch-up even
                // when a cached activation asked for a direct latest page: the
                // activation shortcut fetches only the newest rows and leaves
                // the interval between the cached tail and the page
                // unreachable below the advanced newest cursor.
                && (!preferLatestOnActivation || pendingGapRecovery)

            if (canIncrement && preferLatestOnActivation) {
                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    previous.copy(preferLatestOnActivation = false)
                }
            }

            if (!canIncrement) {
                val requestBaseline = baseline()
                val isColdFirstPage = !initial.requiresLatestReset
                    && !pendingGapRecovery
                    && initialCursor == null
                    && initial.newestPosition == null
                val latestPageSize = if (isColdFirstPage) INITIAL_PAGE_SIZE else PAGE_SIZE
                val minConversation = if (isColdFirstPage) FIRST_PAINT_MIN_CONVERSATION else null
                val latest = fetchLatestOrManifestReconcile(
                    limit = latestPageSize,
                    minConversation = minConversation,
                    knownEpoch = initial.epoch,
                    requestBaseline = requestBaseline,
                    allowManifest = !isColdFirstPage && !initial.requiresLatestReset,
                    generation = generation,
                ) ?: return
                if (!isCurrentTailSync(generation)) return
                coldOpenPendingReconcile = isColdFirstPage
                var replacedReader = false
                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    // Even truncated history must validate the server epoch:
                    // a replay gap may have hidden messages-invalidated.
                    // Preserve its reading anchor only after that validation.
                    if (!allowingHistoryReset && previous.viewMode == MessageViewMode.History &&
                        previous.requiresLatestReset && previous.epoch != null &&
                        !latest.page.reset && latest.page.epoch == previous.epoch
                    ) {
                        return@update previous
                    }
                    val replaceServerRows = initial.requiresLatestReset
                        || (preferLatestOnActivation && !pendingGapRecovery)
                        || latest.page.reset
                        || (previous.epoch != null && latest.page.epoch != previous.epoch)
                    if (replaceServerRows) {
                        replacedReader = true
                        olderPageRows.clear()
                    }
                    MessageWindowLogic.applyLatestResponse(
                        previous,
                        latest.messages,
                        latest.page,
                        replaceServerRows = replaceServerRows,
                        requestBaseline = requestBaseline,
                        olderPageRows = olderPageRows,
                        isTargetLocked = targetLocked,
                    ).copy(preferLatestOnActivation = false, pendingGapRecovery = false)
                }
                if (replacedReader) cancelActiveReaderJob()
                finishTailSync(generation, warning = null)
                return
            }

            var after: MessagePosition = initialCursor!!
            var until: MessagePosition? = null
            var catchUpReset = false
            var catchUpOverflow = false
            var pages = 0
            val skipCatchUp = pendingGapRecovery
                && coldOpenPendingReconcile
                && !MessageWindowLogic.isProvisional(initial)
                && initial.viewMode == MessageViewMode.Tail
            coldOpenPendingReconcile = false
            while (!skipCatchUp) {
                val requestBaseline = baseline()
                val response = api.getMessages(
                    sessionId,
                    MessagesQuery.After(
                        afterAt = after.at,
                        afterSeq = after.seq,
                        untilAt = until?.at,
                        untilSeq = until?.seq,
                        epoch = initial.epoch!!,
                        limit = PAGE_SIZE,
                        previewMode = previewMode,
                    ),
                )
                if (!isCurrentTailSync(generation)) return

                val cursorError = MessageWindowLogic.validateAfterPageCursor(
                    after = after,
                    until = until,
                    expectedEpoch = initial.epoch!!,
                    page = response.page,
                )
                if (cursorError != null) {
                    throw IllegalStateException(cursorError)
                }

                if (response.page.reset || response.page.direction == "latest") {
                    catchUpReset = true
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        val applied = MessageWindowLogic.applyLatestResponse(
                            previous,
                            response.windowMessages(),
                            response.page,
                            replaceServerRows = true,
                            requestBaseline = requestBaseline,
                            olderPageRows = olderPageRows,
                            isTargetLocked = targetLocked,
                        ).copy(pendingGapRecovery = false, preferLatestOnActivation = false)
                        olderPageRows.clear()
                        applied
                    }
                    cancelActiveReaderJob()
                    break
                }

                val nextAfter = MessageWindowLogic.pagePosition(response.page.nextAfterAt, response.page.nextAfterSeq)
                val snapshotHead =
                    MessageWindowLogic.pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
                if (until == null) {
                    until = snapshotHead
                }

                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    MessageWindowLogic.applyAfterPage(
                        previous = previous,
                        responseMessages = response.windowMessages(),
                        page = response.page,
                        nextAfter = nextAfter,
                        after = after,
                        requestBaseline = requestBaseline,
                        isTargetLocked = targetLocked,
                    )
                }

                val current = _rawState.value
                if (
                    current.requiresLatestReset
                    || current.preferLatestOnActivation
                    || !response.page.hasMore
                    || nextAfter == null
                ) {
                    break
                }
                pages += 1
                if (pages >= MAX_CATCH_UP_PAGES) {
                    // Cooperative budget: keep going without discarding an active
                    // connected reading timeline or reader page load, yielding
                    // between bursts; otherwise fall back to a tail-only latest page.
                    if (MessageWindowLogic.isReadingTimeline(current, targetLocked) || current.isLoadingMore) {
                        yield()
                        pages = 0
                    } else {
                        catchUpOverflow = true
                        break
                    }
                }
                after = nextAfter
            }

            if (catchUpOverflow) {
                val requestBaseline = baseline()
                val latest = api.getMessages(
                    sessionId,
                    MessagesQuery.Latest(limit = PAGE_SIZE, previewMode = previewMode),
                )
                if (!isCurrentTailSync(generation)) return
                var replacedReader = false
                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    val keepReader = previous.pinned != null && !latest.page.reset && previous.epoch == latest.page.epoch
                    if (!keepReader) {
                        replacedReader = true
                        olderPageRows.clear()
                    }
                    MessageWindowLogic.applyLatestResponse(
                        previous = previous,
                        responseMessages = latest.windowMessages(),
                        page = latest.page,
                        replaceServerRows = true,
                        requestBaseline = requestBaseline,
                        tailOnly = true,
                        olderPageRows = olderPageRows,
                        isTargetLocked = targetLocked,
                    ).copy(pendingGapRecovery = false, preferLatestOnActivation = false)
                }
                if (replacedReader) cancelActiveReaderJob()
                finishTailSync(generation, warning = null)
                return
            }

            if (pendingGapRecovery) {
                if (catchUpReset) {
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        previous.copy(pendingGapRecovery = false, preferLatestOnActivation = false)
                    }
                } else if (_rawState.value.requiresLatestReset) {
                    // Preserve reset + recovery flags for the next authoritative sync.
                } else {
                    val requestBaseline = baseline()
                    val latest = fetchLatestOrManifestReconcile(
                        limit = PAGE_SIZE,
                        minConversation = null,
                        knownEpoch = _rawState.value.epoch,
                        requestBaseline = requestBaseline,
                        allowManifest = true,
                        generation = generation,
                    ) ?: return
                    if (!isCurrentTailSync(generation)) return
                    var replacedReader = false
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        val trimLimit = minOf(
                            OLDER_LOAD_WINDOW_SIZE,
                            maxOf(VISIBLE_WINDOW_SIZE, previous.messages.size),
                        )
                        val replaceServerRows = latest.page.reset
                            || (previous.epoch != null && latest.page.epoch != previous.epoch)
                        if (replaceServerRows) {
                            replacedReader = true
                            olderPageRows.clear()
                        }
                        MessageWindowLogic.applyLatestResponse(
                            previous,
                            latest.messages,
                            latest.page,
                            replaceServerRows = replaceServerRows,
                            requestBaseline = requestBaseline,
                            trimLimit = trimLimit,
                            olderPageRows = olderPageRows,
                            isTargetLocked = targetLocked,
                        ).copy(preferLatestOnActivation = false)
                    }
                    if (replacedReader) cancelActiveReaderJob()

                    val pageOldest = MessageWindowLogic.pagePosition(latest.page.nextBeforeAt, latest.page.nextBeforeSeq)
                    if (pageOldest != null) {
                        val refreshCandidates = _rawState.value.messages
                            .filter { message ->
                                val position = MessageWindowLogic.messagePosition(message)
                                if (position == null || position >= pageOldest) return@filter false
                                if (position > initialCursor) return@filter false
                                isNonTerminalToolCallRow(message)
                            }
                            .sortedByDescending { MessageWindowLogic.messagePosition(it)!! }
                            .take(GAP_ROW_REFRESH_LIMIT)
                        for (candidate in refreshCandidates) {
                            val context = api.getMessageContext(sessionId, candidate.id)
                            if (!isCurrentTailSync(generation)) return
                            val refreshed = context?.messages?.find { it.id == candidate.id }?.asWindowMessage()
                            if (refreshed == null) {
                                finishTailSync(generation, "Failed to refresh a merged tool call")
                                return
                            }
                            if (context.page.epoch != _rawState.value.epoch) {
                                update { previous ->
                                    if (previous.syncGeneration != generation) return@update previous
                                    previous.copy(requiresLatestReset = true)
                                }
                                finishTailSync(generation, "Failed to refresh a merged tool call")
                                return
                            }
                            update { previous ->
                                if (previous.syncGeneration != generation) return@update previous
                                MessageWindowLogic.mergeRefreshedRow(previous, refreshed)
                            }
                        }
                    }

                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        previous.copy(pendingGapRecovery = false)
                    }
                }
            }

            finishTailSync(generation, warning = null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (!isCurrentTailSync(generation)) return
            finishTailSync(generation, error.message ?: "Failed to synchronize messages", error.asMessageReadFailure())
        } finally {
            warmupHold?.close()
        }
    }

    private suspend fun finishTailSync(generation: Long, warning: String?, failure: MessageReadFailure? = null) {
        update { MessageWindowLogic.finishTailSync(it, generation, warning, failure) }
        persist()
    }

    // ---------------------------------------------------------- older pages --

    /**
     * Load one older page (web `fetchOlderMessages`). Serves buffered history
     * slices with zero network calls when [MessageWindowLogic.isReadingTimeline]
     * already holds older rows; otherwise runs concurrently alongside
     * non-exclusive tail ticks. On an epoch mismatch the window is invalidated
     * and a full tail sync (`ensureAfterCurrent`) runs before returning
     * `stopped/epoch-reset`.
     */
    suspend fun fetchOlder(onBeforeApply: ((Long) -> Boolean)? = null): OlderLoadOutcome {
        // Check zero-network cached slice and reserve atomically under stateMutex.
        var cachedOutcome: OlderLoadOutcome? = null
        val (initial, precheck) = stateMutex.withLock {
            val current = _rawState.value
            val cached = MessageWindowLogic.applyCachedOlderSlice(current, isTargetLocked = targetLocked)
            if (cached != null) {
                if (onBeforeApply != null && !onBeforeApply(cached.historyVersion)) {
                    cachedOutcome = OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                } else {
                    publishStateLocked(cached.state)
                    cachedOutcome = OlderLoadOutcome.Applied(
                        historyVersion = cached.historyVersion,
                        hasMore = cached.hasMore,
                        addedRenderableCount = cached.addedRenderableCount,
                    )
                }
                return@withLock current to null
            }
            val check = MessageWindowLogic.olderLoadPrecheck(current)
            if (check is MessageWindowLogic.OlderPrecheck.Proceed) {
                publishStateLocked(MessageWindowLogic.beginOlderLoad(current, current.olderGeneration + 1))
            }
            current to check
        }
        cachedOutcome?.let { return it }

        when (val check = precheck!!) {
            is MessageWindowLogic.OlderPrecheck.Stop -> return OlderLoadOutcome.Stopped(check.reason)
            is MessageWindowLogic.OlderPrecheck.Proceed -> {
                val before = check.before
                val generation = initial.olderGeneration + 1
                val warmupHold = warmupCoordinator?.hold()
                val requestJob = scope.async(start = CoroutineStart.UNDISPATCHED) {
                    try {
                        Result.success(
                            api.getMessages(
                                sessionId,
                                MessagesQuery.Before(
                                    beforeAt = before.at,
                                    beforeSeq = before.seq,
                                    limit = PAGE_SIZE,
                                    previewMode = previewMode,
                                ),
                            ),
                        )
                    } catch (c: CancellationException) {
                        throw c
                    } catch (t: Throwable) {
                        Result.failure(t)
                    }
                }
                registerReaderJob(requestJob, concurrentSafe = true)
                return try {
                    val response = try {
                        requestJob.await().getOrThrow()
                    } catch (c: CancellationException) {
                        currentCoroutineContext().ensureActive()
                        // Store-initiated invalidation cancelled requestJob while caller stays active.
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }
                    currentCoroutineContext().ensureActive()
                    if (_rawState.value.olderGeneration != generation) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }

                    if (initial.epoch != null && response.page.epoch != initial.epoch) {
                        update { MessageWindowLogic.applyOlderEpochMismatch(it, generation) }
                        syncTail(ensureAfterCurrent = true)
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset)
                    }

                    val cursorError = MessageWindowLogic.validateBeforePageCursor(before, response.page)
                    if (cursorError != null) {
                        update {
                            MessageWindowLogic.failOlderLoad(
                                it,
                                generation,
                                "Message history cursor did not advance",
                            )
                        }
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.CursorDidNotAdvance)
                    }

                    var historyVersion = 0L
                    var addedRenderableCount = 0
                    var applyRejected = false
                    update { previous ->
                        if (previous.olderGeneration != generation) return@update previous
                        val incoming = response.windowMessages()
                        val targetWindow = MessageWindowLogic.pagingWindow(previous)
                        addedRenderableCount = MessageWindowLogic.countNewRenderableMessages(targetWindow, incoming)
                        val nextHistoryVersion = previous.historyVersion + 1
                        if (onBeforeApply != null && !onBeforeApply(nextHistoryVersion)) {
                            applyRejected = true
                            return@update MessageWindowLogic.rejectOlderApply(previous)
                        }
                        historyVersion = nextHistoryVersion
                        // Track before-page rows by identity so an authoritative latest
                        // reset never mistakes an old-epoch historical row for concurrent SSE.
                        if (previous.pinned == null) {
                            olderPageRows.addAll(incoming)
                        }
                        MessageWindowLogic.applyOlderResponse(
                            previous,
                            incoming,
                            response.page,
                            nextHistoryVersion,
                            isTargetLocked = targetLocked,
                        )
                    }
                    if (applyRejected || historyVersion == 0L) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }
                    persist()
                    OlderLoadOutcome.Applied(
                        historyVersion = historyVersion,
                        hasMore = response.page.hasMore,
                        addedRenderableCount = addedRenderableCount,
                    )
                } catch (cancellation: CancellationException) {
                    requestJob.cancel()
                    withContext(NonCancellable) {
                        update {
                            if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                        }
                    }
                    throw cancellation
                } catch (error: Throwable) {
                    if (_rawState.value.olderGeneration != generation) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }
                    update {
                        MessageWindowLogic.failOlderLoad(
                            it,
                            generation,
                            error.message ?: "Failed to load older messages",
                        )
                    }
                    OlderLoadOutcome.Failed(error)
                } finally {
                    clearReaderJob(requestJob)
                    warmupHold?.close()
                }
            }
        }
    }

    suspend fun cancelOlderLoad() {
        cancelActiveReaderJob()
        update { MessageWindowLogic.cancelOlderLoad(it) }
    }

    // ---------------------------------------------------- forward paging --

    /**
     * Load one forward page (web `fetchNewerMessages`):
     * 1. Inside a buffered reading timeline (`isReadingTimeline`), steps forward
     *    through already-cached rows with zero network calls.
     * 2. Inside a detached [PinnedHistory], checks [MessageWindowLogic.cachedForwardPage]
     *    for a zero-network stitch into the verified live tail before falling
     *    back to `GET /messages?afterAt=...`, running concurrently with
     *    non-exclusive tail ticks.
     * 3. Inside a mid-history search context jump, walks forward to the head
     *    and hands the window back to tail mode on catch-up.
     */
    suspend fun fetchNewer(resolvePreserveMessageId: (() -> String?)? = null): NewerLoadOutcome {
        var cachedOutcome: NewerLoadOutcome? = null
        val (initial, precheck) = stateMutex.withLock {
            val current = _rawState.value
            val cachedStep = MessageWindowLogic.applyCachedNewerSlice(
                current,
                preserveMessageId = resolvePreserveMessageId?.invoke(),
                isTargetLocked = targetLocked,
            )
            if (cachedStep != null) {
                cachedOutcome = when (cachedStep) {
                    MessageWindowLogic.CachedNewerStep.Blocked ->
                        NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Busy)
                    is MessageWindowLogic.CachedNewerStep.Applied -> {
                        publishStateLocked(cachedStep.state)
                        if (cachedStep.caughtUp) {
                            NewerLoadOutcome.CaughtUp(cachedStep.historyVersion, cachedStep.added)
                        } else {
                            NewerLoadOutcome.Loaded(cachedStep.historyVersion, cachedStep.added)
                        }
                    }
                }
                return@withLock current to null
            }
            val check = MessageWindowLogic.newerLoadPrecheck(current, isTargetLocked = targetLocked)
            if (check is MessageWindowLogic.NewerPrecheck.Proceed) {
                publishStateLocked(MessageWindowLogic.beginNewerLoad(current, current.olderGeneration + 1))
            }
            current to check
        }
        cachedOutcome?.let { return it }

        val after = when (val check = precheck!!) {
            is MessageWindowLogic.NewerPrecheck.Stop -> return NewerLoadOutcome.Stopped(check.reason)
            is MessageWindowLogic.NewerPrecheck.Proceed -> check.after
        }
        val generation = initial.olderGeneration + 1
        val requestBaseline = MessageWindowLogic.pagingWindow(initial).messages.associateBy { it.id }
        val warmupHold = warmupCoordinator?.hold()
        val cachedPage = MessageWindowLogic.cachedForwardPage(initial, after)
        val requestJob: Deferred<Result<MessagesResponse>>? = if (cachedPage != null) {
            null
        } else {
            scope.async(start = CoroutineStart.UNDISPATCHED) {
                try {
                    Result.success(
                        api.getMessages(
                            sessionId,
                            MessagesQuery.After(
                                afterAt = after.at,
                                afterSeq = after.seq,
                                untilAt = null,
                                untilSeq = null,
                                epoch = checkNotNull(initial.epoch),
                                limit = PAGE_SIZE,
                                previewMode = previewMode,
                            ),
                        ),
                    )
                } catch (c: CancellationException) {
                    throw c
                } catch (t: Throwable) {
                    Result.failure(t)
                }
            }.also { registerReaderJob(it, concurrentSafe = initial.pinned != null) }
        }
        return try {
            val response = if (cachedPage != null) {
                cachedPage
            } else {
                try {
                    requestJob!!.await().getOrThrow()
                } catch (c: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                }
            }
            currentCoroutineContext().ensureActive()
            if (_rawState.value.olderGeneration != generation) {
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
            }

            if (initial.epoch != null &&
                (response.page.reset || response.page.direction == "latest" || response.page.epoch != initial.epoch)
            ) {
                update { MessageWindowLogic.applyOlderEpochMismatch(it, generation) }
                syncTail(ensureAfterCurrent = true)
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset)
            }

            val cursorError = MessageWindowLogic.validateNewerPageCursor(after, response.page)
            if (cursorError != null) {
                update { MessageWindowLogic.failOlderLoad(it, generation, cursorError) }
                return NewerLoadOutcome.Failed(IllegalStateException(cursorError))
            }

            var applied = false
            var added = 0
            val next = update { previous ->
                if (previous.olderGeneration != generation) return@update previous
                val readerWindow = MessageWindowLogic.pagingWindow(previous)
                val fresh = MessageWindowLogic.filterSlowRestRows(
                    readerWindow.messages,
                    response.windowMessages(),
                    requestBaseline,
                )
                val retained = fresh.filter { MessageWindowLogic.shouldRetainWindowMessage(it) }
                added = MessageWindowLogic.countNewRenderableMessages(readerWindow, retained)
                applied = true
                MessageWindowLogic.applyNewerResponse(
                    previous,
                    retained,
                    response.page,
                    historyVersion = previous.historyVersion + 1,
                    preserveMessageId = resolvePreserveMessageId?.invoke(),
                )
            }
            persist()
            val projected = _state.value
            when {
                !applied -> NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                projected.hasMoreNewer -> NewerLoadOutcome.Loaded(next.historyVersion, added)
                else -> NewerLoadOutcome.CaughtUp(next.historyVersion, added)
            }
        } catch (cancellation: CancellationException) {
            requestJob?.cancel()
            withContext(NonCancellable) {
                update {
                    if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                }
            }
            throw cancellation
        } catch (error: Throwable) {
            if (_rawState.value.olderGeneration != generation) {
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
            }
            update {
                MessageWindowLogic.failOlderLoad(
                    it,
                    generation,
                    error.message ?: "Failed to load newer messages",
                )
            }
            persist()
            NewerLoadOutcome.Failed(error)
        } finally {
            requestJob?.let(::clearReaderJob)
            warmupHold?.close()
        }
    }

    // -------------------------------------------------------- context loads --

    private data class PreparedMessageContext(
        val page: MessageContextPage,
        val retained: List<WindowMessage>,
        /** Null for a response that cannot replace the window (target missing). */
        val baselineById: Map<String, WindowMessage>?,
    )

    /**
     * Replace the server portion of the window with a bounded context around
     * one message (web `loadMessageContext`) — a search jump lands mid-history
     * without walking hundreds of older pages, while queued/optimistic local
     * rows stay visible. Shares the older-load generation and `isLoadingMore`
     * reservation, so it is mutually exclusive with [fetchOlder] exactly like
     * the web's single `pageLoadRequests` slot.
     *
     * Waits for an in-flight tail sync to drain first (the initial `setTimeout`
     * yield the web needs for React layout effects has no coroutine
     * equivalent: callers start the tail sync before jumping). The rows are
     * only replaced on [MessageContextLoadResult.Loaded]; every other outcome
     * leaves the window untouched — [MessageContextLoadResult.Busy] while a
     * sync or page load still holds it, [MessageContextLoadResult.Unavailable]
     * for a `200 null` answer or a target row missing from the retained
     * response, [MessageContextLoadResult.Stale] when a newer generation
     * invalidated the request, [MessageContextLoadResult.Failed] on a
     * transport error.
     */
    suspend fun loadMessageContext(messageId: String): MessageContextLoadResult {
        // Web order: read the state first, then the controller — a sync that
        // starts in between is caught by either half of the condition.
        var initial = _rawState.value
        val activeRun = synchronized(controllerLock) { running?.job }
        if (initial.isSyncingTail || activeRun != null) {
            activeRun?.let { drainTailSync(it) }
            initial = _rawState.value
        }
        if (initial.isSyncingTail || initial.isLoadingMore) {
            return MessageContextLoadResult.Busy
        }

        val reservation = stateMutex.withLock {
            // Reserve atomically: a load that slipped in between the drain and
            // this lock must not be overwritten by a stale generation number.
            val state = _rawState.value
            if (state.isSyncingTail || state.isLoadingMore) {
                null
            } else {
                val generation = state.olderGeneration + 1
                publishStateLocked(MessageWindowLogic.beginOlderLoad(state, generation))
                // Capture immutable row identities in O(1). Don't index the old window
                // under the state lock or for an unavailable result.
                state.messages to generation
            }
        } ?: return MessageContextLoadResult.Busy
        val (requestBaseline, generation) = reservation
        val warmupHold = warmupCoordinator?.hold()

        try {
            // A UI-initiated jump: the request itself runs off the caller's
            // dispatcher (the gap-recovery sweep shares the endpoint but keeps
            // its existing call path).
            val prepared = withContext(Dispatchers.IO) {
                val response = api.getMessageContext(sessionId, messageId) ?: return@withContext null
                if (_rawState.value.olderGeneration != generation) return@withContext null
                var containsTarget = false
                val retained = buildList(response.messages.size) {
                    for (wire in response.messages) {
                        val row = wire.asWindowMessage()
                        if (!MessageWindowLogic.shouldRetainWindowMessage(row)) continue
                        add(row)
                        if (row.id == response.targetMessageId) containsTarget = true
                    }
                }
                PreparedMessageContext(
                    response.page,
                    retained,
                    if (containsTarget) requestBaseline.associateBy { it.id } else null,
                )
            }
            if (_rawState.value.olderGeneration != generation) {
                return MessageContextLoadResult.Stale
            }

            if (prepared == null) {
                update { MessageWindowLogic.finishContextLoadUnavailable(it, generation, warning = null) }
                persist()
                return MessageContextLoadResult.Unavailable
            }

            val baselineById = prepared.baselineById
            if (baselineById == null) {
                update {
                    MessageWindowLogic.finishContextLoadUnavailable(
                        it,
                        generation,
                        MessageWindowLogic.CONTEXT_TARGET_UNAVAILABLE_WARNING,
                    )
                }
                persist()
                return MessageContextLoadResult.Unavailable
            }

            var applied = false
            val next = update { previous ->
                if (previous.olderGeneration != generation) return@update previous
                applied = true
                olderPageRows.clear()
                MessageWindowLogic.applyMessageContextResponse(
                    previous,
                    prepared.retained,
                    prepared.page,
                    baselineById,
                )
            }
            persist()
            return if (applied) MessageContextLoadResult.Loaded(next.historyVersion)
            else MessageContextLoadResult.Stale
        } catch (cancellation: CancellationException) {
            withContext(NonCancellable) {
                update {
                    if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                }
            }
            throw cancellation
        } catch (error: Throwable) {
            if (_rawState.value.olderGeneration != generation) {
                return MessageContextLoadResult.Stale
            }
            update {
                MessageWindowLogic.failOlderLoad(
                    it,
                    generation,
                    error.message ?: "Failed to load the searched message",
                )
            }
            persist()
            return MessageContextLoadResult.Failed(error)
        } finally {
            warmupHold?.close()
        }
    }

    // ----------------------------------------------------------- SSE ingest --

    /**
     * Route one message-stream SSE event into this window (the
     * `SyncTargets.onMessageEvent` hook). `messages-invalidated` clears the
     * window and starts a fresh tail sync — except a rewind, which names the
     * boundary it cut from and therefore keeps the prefix in front of it
     * (web `rewindMessageWindow`); `scheduled-matured` re-syncs so the
     * released row (and its consumption) lands even if the
     * `message-received` frame was missed.
     */
    suspend fun onMessageEvent(event: SyncEvent) {
        when (event) {
            is SyncEvent.MessageReceived -> ingestSseMessages(listOf(event.message.asWindowMessage()))
            is SyncEvent.MessagesConsumed,
            is SyncEvent.MessagesIndeterminate,
            is SyncEvent.MessagesRequeued,
            is SyncEvent.MessageCancelled -> applyQueueDelivery(event)
            is SyncEvent.StreamDelta -> handleStreamDelta(event)
            is SyncEvent.StreamBaseline -> handleStreamBaseline(event)
            is SyncEvent.StreamEnd -> handleStreamEnd(event)
            is SyncEvent.MessagesInvalidated -> {
                val boundary = event.truncateFromLocalId
                if (event.isRewind && boundary != null) {
                    rewindTo(boundary)
                } else {
                    clear()
                }
                scope.launch { syncTail() }
            }
            is SyncEvent.ScheduledMatured -> scope.launch { syncTail(ensureAfterCurrent = true) }
            else -> Unit
        }
    }

    /**
     * Apply a queue verdict to rows present at write time. [canApply] and the
     * mutation read the same window under its lock. [onApplied] receives only
     * matched logical ids after the write, including an already-matching row.
     * A frame that beats the row's message echo has no target to acknowledge.
     */
    internal suspend fun applyQueueDelivery(
        event: SyncEvent,
        canApply: (String) -> Boolean = { true },
        onApplied: (List<String>) -> Unit = {},
    ) {
        var applied: List<String> = emptyList()
        var changed = false
        update { previous ->
            fun eligible(localIds: List<String>, accepts: (WindowMessage) -> Boolean): List<String> {
                val targets = localIds.toSet()
                return previous.messages.mapNotNull { row ->
                    val id = row.localId ?: return@mapNotNull null
                    id.takeIf { it in targets && accepts(row) && canApply(it) }
                }.distinct()
            }
            val next = when (event) {
                is SyncEvent.MessagesConsumed -> {
                    applied = eligible(event.localIds) { it.status != MessageStatus.Failed }
                    MessageWindowLogic.markConsumed(previous, applied, event.invokedAt, event.steered)
                }
                is SyncEvent.MessagesIndeterminate -> {
                    applied = eligible(event.localIds) { it.invokedAtOrNull == null }
                    if (event.dispatching) MessageWindowLogic.markDispatching(previous, applied)
                    else MessageWindowLogic.markIndeterminate(previous, applied)
                }
                is SyncEvent.MessagesRequeued -> {
                    applied = eligible(event.localIds) { it.invokedAtOrNull == null }
                    MessageWindowLogic.markRequeued(previous, applied)
                }
                is SyncEvent.MessageCancelled -> {
                    val localId = event.localId?.takeIf { it.isNotEmpty() }
                    val aliases = setOfNotNull(event.messageId.takeIf { it.isNotEmpty() }, localId)
                    val row = previous.messages.firstOrNull { it.id in aliases || it.localId in aliases }
                    val key = row?.let { localId ?: it.localId ?: it.id }
                    if (key != null && canApply(key)) {
                        applied = listOf(key)
                        aliases.fold(previous, MessageWindowLogic::removeByLocalIdOrId)
                    } else previous
                }
                else -> previous
            }
            changed = next !== previous
            next
        }
        if (applied.isNotEmpty()) onApplied(applied)
        if (changed) persist()
    }

    /** SSE `message-received` ingest (web `ingestIncomingMessages`). */
    suspend fun ingestSseMessages(messages: List<WindowMessage>) = ingestSseMessages(messages, keepDelivery = false)

    /** The slower session pipe can echo a row whose newer verdict already arrived on the global pipe. */
    internal suspend fun ingestEarlierMessageEcho(message: DecryptedMessage) =
        ingestSseMessages(listOf(message.asWindowMessage()), keepDelivery = true)

    private suspend fun ingestSseMessages(messages: List<WindowMessage>, keepDelivery: Boolean) {
        if (messages.isEmpty()) return
        update { previous ->
            var base = previous
            for (message in messages) {
                val settledStreamId = extractSettledStreamId(message) ?: continue
                activeStreams.remove(settledStreamId)
                base = MessageWindowLogic.removeByLocalIdOrId(base, "$LIVE_STREAM_ID_PREFIX$settledStreamId")
            }
            val incoming = if (!keepDelivery) messages else messages.map { echo ->
                if (echo.invokedAtOrNull != null) return@map echo
                val current = base.messages.firstOrNull {
                    it.id == echo.id || (echo.localId != null && it.localId == echo.localId)
                } ?: return@map echo
                current.copy(
                    wire = echo.wire.copy(deliveryState = current.wire.deliveryState, deliveryPending = current.wire.deliveryPending),
                )
            }
            MessageWindowLogic.ingestIncoming(base, incoming, isTargetLocked = targetLocked)
        }
        persist()
    }

    // --------------------------------------------------- true delta streaming --

    /**
     * `stream-baseline` (`R3-08`): seed or reset an in-flight stream accumulator
     * from the hub's accumulated text and synthesize the live message row.
     */
    private suspend fun handleStreamBaseline(event: SyncEvent.StreamBaseline) {
        val createdAt = event.createdAt ?: System.currentTimeMillis()
        update { previous ->
            val expectedOffset = maxOf(event.offset, event.text.length)
            activeStreams[event.streamId] = ActiveDeltaStream(
                streamId = event.streamId,
                kind = event.kind,
                text = StringBuilder(event.text),
                createdAt = createdAt,
                lastSeq = event.seq,
                expectedOffset = expectedOffset,
            )
            val liveRow = buildLiveStreamWindowMessage(
                streamId = event.streamId,
                kind = event.kind,
                text = event.text,
                createdAt = createdAt,
                live = true,
            )
            MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
        }
    }

    /**
     * `stream-delta` (`R3-08`): append an incremental chunk when `offset`
     * matches the expected position; ignore duplicate/already-applied chunks
     * idempotently; on an `offset` jump or kind mismatch, drop the partial
     * stream and trigger `syncTail()` to self-heal from the hub.
     */
    private suspend fun handleStreamDelta(event: SyncEvent.StreamDelta) {
        var needsResync = false
        update { previous ->
            val existing = activeStreams[event.streamId]
            if (existing == null) {
                if (event.offset != 0) {
                    needsResync = true
                    return@update previous
                }
                val createdAt = event.createdAt ?: System.currentTimeMillis()
                val stream = ActiveDeltaStream(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = StringBuilder(event.delta),
                    createdAt = createdAt,
                    lastSeq = event.seq,
                    expectedOffset = event.delta.length,
                )
                activeStreams[event.streamId] = stream
                val liveRow = buildLiveStreamWindowMessage(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = stream.text.toString(),
                    createdAt = createdAt,
                    live = true,
                )
                return@update MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
            }

            if (existing.kind != event.kind) {
                activeStreams.remove(event.streamId)
                needsResync = true
                return@update MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }

            // Duplicate / replayed delta already covered by our buffer (or baseline).
            if (event.offset + event.delta.length <= existing.expectedOffset) {
                return@update previous
            }

            // Offset jump / missing chunk: discard corrupted partial stream and self-heal.
            if (event.offset != existing.expectedOffset) {
                activeStreams.remove(event.streamId)
                needsResync = true
                return@update MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }

            existing.text.append(event.delta)
            existing.lastSeq = event.seq
            existing.expectedOffset = event.offset + event.delta.length
            val liveRow = buildLiveStreamWindowMessage(
                streamId = event.streamId,
                kind = event.kind,
                text = existing.text.toString(),
                createdAt = existing.createdAt,
                live = true,
            )
            MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
        }
        if (needsResync) {
            scope.launch { syncTail(ensureAfterCurrent = true) }
        }
    }

    /**
     * `stream-end` (`R3-08`): close the active accumulator. When `finalText` is
     * present, update the synthetic row with the final settled text until the
     * persisted `message-received` supersedes it; otherwise drop the ephemeral
     * live row. An `overflow` end triggers `syncTail()` to fetch the full row.
     */
    private suspend fun handleStreamEnd(event: SyncEvent.StreamEnd) {
        update { previous ->
            val removed = activeStreams.remove(event.streamId)
            val finalText = event.finalText
            if (finalText != null) {
                val createdAt = removed?.createdAt ?: System.currentTimeMillis()
                val settledRow = buildLiveStreamWindowMessage(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = finalText,
                    createdAt = createdAt,
                    live = false,
                )
                MessageWindowLogic.ingestIncoming(previous, listOf(settledRow))
            } else {
                MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }
        }
        if (event.reason == "overflow") {
            scope.launch { syncTail(ensureAfterCurrent = true) }
        }
    }

    // ----------------------------------------- on-demand full message fetch --

    /**
     * On-demand full message expansion (`R3-12`): when a row in the current
     * window carries `truncatedContent != null` (from `previewMode=1`), fetches
     * the untruncated row via `GET /api/sessions/:id/messages/:messageId` and
     * replaces it in place. Concurrent calls for the same [messageId] share one
     * in-flight request. Safe no-op when the row is already untruncated, absent,
     * or when talking to an older hub that answers 404/null.
     */
    suspend fun loadFullMessage(messageId: String): WindowMessage? {
        if (messageId.isBlank()) return null
        val raw = _rawState.value
        val existing = raw.pinned?.rows?.firstOrNull { it.id == messageId }
            ?: raw.messages.firstOrNull { it.id == messageId }
        if (existing != null && existing.wire.truncatedContent == null) {
            return existing
        }
        val (deferred, isOwner) = synchronized(controllerLock) {
            val inFlight = fullMessageInFlight[messageId]
            if (inFlight != null && inFlight.isActive) {
                inFlight to false
            } else {
                val created = scope.async { fetchAndReplaceFullMessage(messageId) }
                fullMessageInFlight[messageId] = created
                created to true
            }
        }
        return try {
            deferred.await()
        } finally {
            if (isOwner) {
                synchronized(controllerLock) {
                    if (fullMessageInFlight[messageId] === deferred) {
                        fullMessageInFlight.remove(messageId)
                    }
                }
            }
        }
    }

    private suspend fun fetchAndReplaceFullMessage(messageId: String): WindowMessage? {
        val response = api.getMessage(sessionId, messageId) ?: return null
        val fetched = response.message.asWindowMessage()
        var applied: WindowMessage? = null
        update { previous ->
            val current = previous.pinned?.rows?.firstOrNull { it.id == messageId }
                ?: previous.messages.firstOrNull { it.id == messageId }
                ?: return@update previous
            val preservedWire = if (fetched.wire.rowHash == null && current.wire.rowHash != null) {
                fetched.wire.copy(rowHash = current.wire.rowHash)
            } else {
                fetched.wire
            }
            val mergedRow = fetched.copy(
                wire = preservedWire,
                status = fetched.status ?: current.status,
                steered = fetched.steered || current.steered,
            )
            applied = mergedRow
            MessageWindowLogic.mergeRefreshedRow(previous, mergedRow)
        }
        if (applied != null) {
            persist()
        }
        return applied
    }

    /** SSE `messages-consumed` (web `markMessagesConsumed`). */
    suspend fun markConsumed(localIds: List<String>, invokedAt: Long, steered: Boolean = false) {
        if (localIds.isEmpty()) return
        // The row is the conversation's, taken: any selector dismissal of it is over.
        clearDismissedQueued(localIds)
        update { MessageWindowLogic.markConsumed(it, localIds, invokedAt, steered) }
        persist()
    }

    // ------------------------------------------------- dismissed queued rows --

    /**
     * Rows the reader took off the queued selector by cancelling one whose
     * outcome the hub could not settle (web `queueDismissed`, #1839): the row
     * stops being a *waiting* message for that list, while the conversation
     * keeps it as one whose outcome is still the reader's to resolve.
     *
     * Keyed by localId (a row's identity across its optimistic id → hub id),
     * in memory only — the mark is this screen's own bookkeeping — and a
     * consumed, requeued, or removed row drops it.
     */
    private val dismissedQueuedRows: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())

    /** Web `appendOptimisticMessage`'s `queueDismissed: true`: the row leaves the selector. */
    fun dismissQueuedRow(localId: String) {
        if (localId.isNotBlank()) dismissedQueuedRows.add(localId)
    }

    /** Web `isWaitingForAgent`'s `!msg.queueDismissed`: whether the row left the selector. */
    fun isQueuedRowDismissed(localId: String?): Boolean = localId != null && localId.isNotBlank() && localId in dismissedQueuedRows

    /** Web `markMessagesConsumed` / `markMessagesRequeued`: the row is the queue's again. */
    private fun clearDismissedQueued(localIds: Collection<String>) {
        if (localIds.isEmpty()) return
        synchronized(dismissedQueuedRows) { dismissedQueuedRows.removeAll(localIds.toSet()) }
    }

    /**
     * The rows a guarded mark actually took, keyed by localId — see
     * [markDispatching].
     */
    private suspend fun applyGuardedMark(
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>?,
        transform: (MessageWindowState, List<String>, Map<String, WindowMessage>?) -> MessageWindowState,
    ): Map<String, WindowMessage> {
        if (localIds.isEmpty()) return emptyMap()
        val wanted = localIds.toSet()
        var applied: Map<String, WindowMessage> = emptyMap()
        update {
            val previous = it
            val next = transform(previous, localIds, onlyIf)
            applied = next.messages.mapNotNull { message ->
                val id = message.localId ?: return@mapNotNull null
                if (id !in wanted) return@mapNotNull null
                val before = previous.messages.firstOrNull { row -> row.localId == id }
                if (before === message) return@mapNotNull null
                id to message
            }.toMap()
            next
        }
        persist()
        return applied
    }

    /**
     * SSE `messages-indeterminate {dispatching:false}` (web
     * `markMessagesIndeterminate`): the rows' delivery outcome is unknown —
     * unconfirmed and not dispatching, so they offer manual resolution.
     *
     * [onlyIf] is the queued-state reconciliation's (and the steer
     * read-back's) write-time guard — see [MessageWindowLogic.
     * markUnconfirmedDelivery]; null (the SSE path) applies unconditionally.
     *
     * @return the rows this write took (the written instances), keyed by
     *   localId; a row the guard refused, or a reference-stable no-op, is
     *   left out.
     */
    suspend fun markIndeterminate(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markIndeterminate)

    /**
     * SSE `messages-indeterminate {dispatching:true}` (web
     * `markMessagesDispatching`): the rows say a delivery is under way —
     * unconfirmed, but not unknown, so they offer no manual resolution.
     *
     * [onlyIf] is the queued-state reconciliation's (and the steer
     * read-back's) write-time guard — see [MessageWindowLogic.
     * markUnconfirmedDelivery]; null (the SSE path) applies unconditionally.
     *
     * @return the rows this write took, keyed by localId (the written
     *   instances; a row the guard refused, or a reference-stable no-op, is
     *   left out). A caller that needs "the row my hold left" reads it from
     *   here, never from a re-read after [persist] — an SSE word landing in
     *   that gap would otherwise be mistaken for the hold.
     */
    suspend fun markDispatching(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markDispatching)

    /** Inspect and mark in one write; the returned reference belongs to this receipt, not a later SSE. */
    suspend fun holdSteeredDelivery(localId: String): WindowMessage? =
        applyGuardedMark(listOf(localId), onlyIf = null) { current, _, _ ->
            MessageWindowLogic.holdSteeredDelivery(current, localId)
        }[localId]

    /**
     * SSE `messages-requeued` (web `markMessagesRequeued`): the rows are back
     * to plainly queued, any unconfirmed-delivery mark cleared.
     *
     * [onlyIf] as on [markIndeterminate].
     *
     * @return the rows this write took, keyed by localId.
     */
    suspend fun markRequeued(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markRequeued)
            // A row back in the queue waits again: its dismissal is spent (web
            // `markMessagesRequeued` drops `queueDismissed`).
            .also { written -> clearDismissedQueued(written.keys) }

    /** A busy cancel restores an unknown-delivery row, but never overwrites a row received while DELETE was in flight. */
    suspend fun holdAfterBusyCancel(snapshot: WindowMessage): WindowMessage? {
        val held = WindowMessage(
            wire = snapshot.wire.copy(deliveryState = "indeterminate", deliveryPending = null),
            status = MessageStatus.Indeterminate,
            steered = snapshot.steered,
        )
        val written = update { previous ->
            val exists = previous.messages.any { it.id == snapshot.id || (snapshot.localId != null && it.localId == snapshot.localId) }
            if (exists) previous else MessageWindowLogic.appendOptimistic(previous, held)
        }
        if (written.messages.none { it === held }) return null
        persist()
        return held
    }

    /** SSE `message-cancelled` / optimistic DELETE removal (web `removeOptimisticMessage`). */
    suspend fun removeMessage(localIdOrId: String) {
        clearDismissedQueued(listOf(localIdOrId))
        update { MessageWindowLogic.removeByLocalIdOrId(it, localIdOrId) }
        persist()
    }

    // ------------------------------------------------------ optimistic sends --

    /** Append a pre-built optimistic row (web `appendOptimisticMessage`). */
    suspend fun appendOptimistic(message: WindowMessage) {
        // A row (re)appended is drawn where it belongs; the page's own write
        // that holds an unknown delivery sets the dismissal afterwards.
        message.localId?.let { localId -> clearDismissedQueued(listOf(localId)) }
        update { MessageWindowLogic.appendOptimistic(it, message) }
        persist()
    }

    /**
     * Append the standard optimistic row for a send
     * (`useSendMessage.createOptimisticMessage`): status `sending` until the
     * POST settles, then [updateStatus] to `queued`/`sent`/`failed`.
     */
    suspend fun appendOptimistic(
        localId: String,
        text: String,
        attachments: List<AttachmentMetadata>? = null,
        scheduledAt: Long? = null,
        deliveryMode: String = "queue",
        createdAt: Long = System.currentTimeMillis(),
    ) {
        appendOptimistic(
            buildOptimisticMessage(
                localId = localId,
                text = text,
                createdAt = createdAt,
                attachments = attachments,
                scheduledAt = scheduledAt,
                deliveryMode = deliveryMode,
                status = MessageStatus.Sending,
            ),
        )
    }

    suspend fun updateStatus(localId: String, status: MessageStatus) {
        update { MessageWindowLogic.updateStatus(it, localId, status) }
        persist()
    }

    /**
     * A cancel DELETE answered `{"status":"invoked"}` — too late, the agent
     * consumed the row. Remove the queued snapshot and ingest the returned
     * authoritative row as `sent` (web `useCancelQueuedMessage`).
     */
    suspend fun applyCancelInvoked(localId: String, message: WindowMessage) {
        removeMessage(localId)
        appendOptimistic(message.copy(status = MessageStatus.Sent))
    }

    // ------------------------------------------------- queued reconciliation --

    fun queuedReconcileCandidateLocalIds(): List<String> =
        MessageWindowLogic.queuedReconcileCandidateLocalIds(_rawState.value)

    suspend fun reconcileQueuedLocalIds(
        candidateLocalIds: List<String>,
        queuedLocalIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ) {
        update { MessageWindowLogic.reconcileQueuedLocalIds(it, candidateLocalIds, queuedLocalIds, onlyIf) }
        persist()
    }

    suspend fun recoverAfterGapResume() {
        if (targetLocked) return
        val previous = _rawState.value
        if (previous.requiresLatestReset || previous.verifiedThrough == null || previous.epoch == null) {
            return syncTail()
        }
        update { it.copy(pendingGapRecovery = true) }
        syncTail()
    }

    /**
     * Queued-state recovery after a `resume: 'gap'` reconnect (port of
     * `web/src/lib/queued-state-reconciliation.ts`): tail-sync to the drain,
     * collect candidates, ask the hub for the verdict in ≤1000-id batches,
     * stamp invoked rows like `messages-consumed`, drop deleted candidates.
     * The window's gap recovery ([recoverAfterGapResume]) is a separate step
     * the sync-target layer runs first (web wires the two the same way).
     */
    suspend fun reconcileQueuedState() {
        syncTail(ensureAfterCurrent = true)
        val candidateLocalIds = queuedReconcileCandidateLocalIds()
        if (candidateLocalIds.isEmpty()) return
        // Reference baseline: a row is "unchanged" while the request is out
        // only if nothing (SSE, a local op) replaced its instance.
        val baseline = rowsByLocalId()
        val queuedLocalIds = mutableListOf<String>()
        val indeterminateLocalIds = mutableListOf<String>()
        val dispatchingLocalIds = mutableListOf<String>()
        val invokedLocalMessages = mutableListOf<Pair<String, Long>>()
        candidateLocalIds.chunked(QUEUED_STATE_BATCH_SIZE).forEach { batch ->
            val response = api.getQueuedState(sessionId, batch)
            queuedLocalIds += response.queuedLocalIds
            indeterminateLocalIds += response.indeterminateLocalIds
            dispatchingLocalIds += response.dispatchingLocalIds
            invokedLocalMessages += response.invokedLocalMessages.map { it.localId to it.invokedAt }
        }
        val invokedByTimestamp = LinkedHashMap<Long, MutableList<String>>()
        for ((localId, invokedAt) in invokedLocalMessages) {
            invokedByTimestamp.getOrPut(invokedAt) { mutableListOf() }.add(localId)
        }
        for ((invokedAt, localIds) in invokedByTimestamp) {
            markConsumed(localIds, invokedAt)
        }
        // Nonterminal snapshots must not overwrite newer SSE or local
        // operations (web `queued-state-reconciliation.ts`): the plain-queued
        // verdict clears stale unresolved marks, the dispatching subset is
        // marked after the unknown one so a live dispatch wins, and every
        // held id counts as known for the reconcile verdict. The web's
        // `unchanged` check and its marks are one synchronous step; here each
        // mark is a suspend write and SSE can land between a check and the
        // write, so the verdict's rows ride WITH the writes: a mark applies
        // only to a row that is still one the verdict read — the baseline, or
        // a row an earlier mark of this same verdict wrote (the web runs the
        // marks in this order over the unchanged rows, so a later mark wins
        // for a row in two lists). A terminal `invoked` needs no such guard —
        // it outranks every unsettled word anyway.
        val dispatching = dispatchingLocalIds.toSet()
        var held: Map<String, WindowMessage> = baseline
        held += markRequeued(queuedLocalIds, onlyIf = held)
        held += markIndeterminate(indeterminateLocalIds.filter { it !in dispatching }, onlyIf = held)
        held += markDispatching(dispatchingLocalIds, onlyIf = held)
        reconcileQueuedLocalIds(
            candidateLocalIds,
            queuedLocalIds + indeterminateLocalIds + dispatchingLocalIds,
            onlyIf = held,
        )
    }

    /**
     * Rows keyed by `localId` at the moment the queued-state request left
     * (identity matters — see [reconcileQueuedState]): the web's baseline
     * map, `baseline.get(id) === current.get(id)`.
     */
    private fun rowsByLocalId(): Map<String, WindowMessage> =
        _rawState.value.messages.mapNotNull { message -> message.localId?.let { it to message } }.toMap()

    // ------------------------------------------------------------ lifecycle --

    /** Switch view mode (web `setMessageViewMode`); tail re-entry cancels detached reader fills. */
    suspend fun setViewMode(mode: MessageViewMode) {
        var cancelReader = false
        update { previous ->
            if (mode == MessageViewMode.Tail && previous.pinned != null) {
                cancelReader = true
            }
            MessageWindowLogic.setViewMode(previous, mode, isTargetLocked = targetLocked)
        }
        if (cancelReader) cancelActiveReaderJob()
        persist()
    }

    /**
     * Session (re-)activation (web `activateMessageWindow`): trims back to
     * the visible window and, with usable verified state, requests a
     * fresh-latest trailing run from an in-flight sync.
     */
    suspend fun activate() {
        if (targetLocked) return
        var requestedLatest = false
        var cancelReader = false
        update { previous ->
            if (previous.pinned != null) cancelReader = true
            val activation = MessageWindowLogic.activate(previous)
            requestedLatest = activation.requestedLatest
            activation.state
        }
        if (cancelReader) cancelActiveReaderJob()
        if (requestedLatest) {
            synchronized(controllerLock) {
                if (running != null) {
                    trailingRequested = true
                }
            }
        }
    }

    /** Web `clearMessageWindow`: forget everything but keep generations poisoned. */
    suspend fun clear() {
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        snapshots?.delete(sessionId)
        update { previous ->
            activeStreams.clear()
            olderPageRows.clear()
            coldPaintRows = null
            MessageWindowLogic.createState(sessionId).copy(
                syncGeneration = previous.syncGeneration + 1,
                olderGeneration = previous.olderGeneration + 1,
            )
        }
    }

    /**
     * Apply the known local effect of a successful rewind before the hub's
     * snapshot arrives (web `rewindMessageWindow`): the boundary row and every
     * later row are gone, the rows before it stay, and the window demands an
     * authoritative latest page instead of a cursor catch-up.
     *
     * The boundary is the event's `truncateFromLocalId` — the local id of the
     * first removed row, which only the rows this client sent carry. When the
     * boundary is not in the loaded window (it scrolled out of the retained
     * range, or the window is a context jump elsewhere in the history) the
     * whole window is cleared instead: keeping rows would show history the cut
     * removed until the snapshot lands.
     *
     * A cut is applied once per boundary ([appliedRewindBoundaries]): a
     * reconnect replays frames, and the forced resync after the rewind POST
     * races the frame, so the same verdict arrives more than once and only the
     * first copy may slice. The kept prefix is written to disk before this
     * returns, so a process death between the cut and its tail sync cannot
     * resurrect the removed rows (the snapshot's nulled cursors and epoch make
     * [MessageWindowLogic.hydrate] demand a latest page).
     *
     * @return true when this call applied the cut (or its clear fallback),
     *   false when the same boundary had already been applied.
     */
    suspend fun rewindTo(boundaryLocalId: String): Boolean {
        val boundary = boundaryLocalId.takeIf { it.isNotEmpty() } ?: return false
        val fresh = stateMutex.withLock { appliedRewindBoundaries.add(boundary) }
        if (!fresh) return false
        // Authoritative: the search lock the window was holding goes with the
        // history the cut removed, and no in-flight read may commit over it.
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        var missed = false
        update { previous ->
            val boundaryIndex = previous.messages.indexOfFirst { it.localId == boundary }
            if (boundaryIndex < 0) {
                missed = true
                previous
            } else {
                MessageWindowLogic.applyRewind(previous, boundaryIndex)
            }
        }
        if (missed) {
            clear()
            return true
        }
        persist()
        return true
    }

    /**
     * Seed this window from another session's (web
     * `seedMessageWindowFromSession`) — resume/reopen can hand back a new
     * session id; the old rows render instantly and `requiresLatestReset`
     * forces a fresh latest page underneath.
     */
    suspend fun seedFrom(source: MessageWindowStore) {
        if (source.sessionId == sessionId) return
        // A seeded window is a fresh open, not the source's jump: the lock the
        // source held does not travel with its rows.
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        val sourceState = source.rawState.value
        update { target ->
            activeStreams.clear()
            olderPageRows.clear()
            coldPaintRows = null
            MessageWindowLogic.seededState(sourceState, target)
        }
        persist()
    }

    /** Immediately flush any throttled disk snapshot for this session. */
    suspend fun flushSnapshots() {
        snapshots?.flush(sessionId)
    }

    /** Fire-and-forget flush on the store's hub scope (e.g., when closing a chat screen). */
    fun flushSnapshotsAsync() {
        if (snapshots == null) return
        scope.launch { snapshots.flush(sessionId) }
    }

    // -------------------------------------------------------------- internals --

    private fun cutInFlightWork() {
        val (superseded, reader, inFlightFull) = synchronized(controllerLock) {
            controllerEpoch += 1
            val current = running
            running = null
            trailingRequested = false
            coldOpenPendingReconcile = false
            val currentReader = activeReaderJob
            activeReaderJob = null
            activeReaderIsConcurrentSafe = false
            val fullJobs = fullMessageInFlight.values.toList()
            fullMessageInFlight.clear()
            Triple(current, currentReader, fullJobs)
        }
        superseded?.job?.cancel()
        reader?.cancel()
        inFlightFull.forEach { it.cancel() }
    }

    /** Must be called while holding [stateMutex]. */
    private fun publishStateLocked(nextRaw: MessageWindowState): MessageWindowState {
        val withPolicy = nextRaw.copy(historyRetentionLimit = historyRetentionLimit)
        if (withPolicy.messages.isNotEmpty() || withPolicy.epoch != null) {
            coldPaintRows = null
            coldPaintHasMore = false
        }
        val bounded = MessageWindowLogic.boundReadingTimeline(
            withPolicy,
            isTargetLocked = targetLocked,
            maxBytes = maxBufferedBytes,
        )
        _rawState.value = bounded
        val warmRows = coldPaintRows
        val projected = if (bounded.messages.isEmpty() && bounded.epoch == null && !warmRows.isNullOrEmpty()) {
            val prev = lastProjectedView
            val unchanged = MessageWindowLogic.sameRows(prev.messages, warmRows)
            bounded.copy(
                messages = if (unchanged) prev.messages else warmRows,
                hasMore = coldPaintHasMore,
                readThroughRevision = null,
                messagesVersion = if (unchanged) prev.messagesVersion else bounded.messagesVersion + 1,
            )
        } else {
            MessageWindowLogic.projectTimelineView(
                state = bounded,
                previousProjected = lastProjectedView,
                isTargetLocked = targetLocked,
            )
        }
        lastProjectedView = projected
        _state.value = projected
        return bounded
    }

    private suspend fun update(transform: (MessageWindowState) -> MessageWindowState): MessageWindowState =
        stateMutex.withLock {
            publishStateLocked(transform(_rawState.value))
        }

    /** Identity baseline of the current rows, keyed by id (web `requestBaseline`). */
    private fun baseline(): Map<String, WindowMessage> =
        _rawState.value.messages.associateBy { it.id }

    private fun MessagesResponse.windowMessages(): List<WindowMessage> =
        messages.map { it.asWindowMessage() }

    private suspend fun persist() {
        val snapshotStore = snapshots ?: return
        val state = _rawState.value
        if (MessageWindowLogic.shouldPersist(state)) {
            snapshotStore.save(sessionId, MessageWindowLogic.toPersisted(state))
        } else {
            snapshotStore.delete(sessionId)
        }
    }

    private data class ReconciledLatestPage(
        val messages: List<WindowMessage>,
        val page: MessagesPage,
    )

    /**
     * Fetch the latest page, using the Hub's fingerprint manifest protocol
     * (`rowHashes=1&knownEpoch=<epoch>&manifestAnyEpoch=1` → `ids=...`) when
     * the window already holds labelled cached rows. Older hubs that omit
     * `page.rowHashes` transparently fall back to the full page returned in
     * that same response.
     */
    private suspend fun fetchLatestOrManifestReconcile(
        limit: Int,
        minConversation: Int?,
        knownEpoch: Long?,
        requestBaseline: Map<String, WindowMessage>,
        allowManifest: Boolean,
        generation: Long,
    ): ReconciledLatestPage? {
        val cachedHashes: Map<String, String> = if (allowManifest && limit == PAGE_SIZE && knownEpoch != null) {
            requestBaseline.values
                .mapNotNull { row -> row.wire.rowHash?.let { row.id to it } }
                .toMap()
        } else {
            emptyMap()
        }
        if (cachedHashes.isEmpty() || knownEpoch == null) {
            val response = api.getMessages(
                sessionId,
                MessagesQuery.Latest(
                    limit = limit,
                    minConversation = minConversation,
                    previewMode = previewMode,
                ),
            )
            if (!isCurrentTailSync(generation)) return null
            return ReconciledLatestPage(response.windowMessages(), response.page)
        }

        val manifestResponse = api.getMessages(
            sessionId,
            MessagesQuery.Manifest(
                limit = PAGE_SIZE,
                knownEpoch = knownEpoch,
                manifestAnyEpoch = true,
            ),
        )
        if (!isCurrentTailSync(generation)) return null

        val manifest = manifestResponse.page.rowHashes
            // Older hub or explicit reset full page: the response already carries the rows.
            ?: return ReconciledLatestPage(manifestResponse.windowMessages(), manifestResponse.page)

        val changedIds = manifest
            .filter { entry -> cachedHashes[entry.id] != entry.hash }
            .map { it.id }

        if (changedIds.size > RECONCILE_MAX_IDS) {
            val full = api.getMessages(
                sessionId,
                MessagesQuery.Latest(limit = PAGE_SIZE, previewMode = previewMode),
            )
            if (!isCurrentTailSync(generation)) return null
            return ReconciledLatestPage(full.windowMessages(), full.page)
        }

        val fetchedById: Map<String, WindowMessage> = if (changedIds.isEmpty()) {
            emptyMap()
        } else {
            val idsResponse = api.getMessages(
                sessionId,
                MessagesQuery.ByIds(
                    limit = PAGE_SIZE,
                    knownEpoch = manifestResponse.page.epoch,
                    ids = changedIds,
                    previewMode = previewMode,
                ),
            )
            if (!isCurrentTailSync(generation)) return null
            if (idsResponse.page.epoch != manifestResponse.page.epoch) {
                // Epoch moved between manifest and ByIds: hub returned the full page.
                return ReconciledLatestPage(idsResponse.windowMessages(), idsResponse.page)
            }
            idsResponse.windowMessages().associateBy { it.id }
        }

        val reconstructed = manifest.mapNotNull { entry ->
            val baselineRow = requestBaseline[entry.id]
            val fetchedRow = fetchedById[entry.id]
            when {
                fetchedRow != null -> MessageWindowLogic.preserveLocalFullRow(baselineRow, fetchedRow)
                baselineRow != null -> baselineRow
                else -> null
            }
        }
        return ReconciledLatestPage(reconstructed, manifestResponse.page)
    }

    private companion object {
        const val QUEUED_STATE_BATCH_SIZE = 1000
        const val FIRST_PAINT_MIN_CONVERSATION = 1
        const val RECONCILE_MAX_IDS = 64
        const val LIVE_STREAM_ID_PREFIX = "live-stream:"

        /** Gap recovery refreshes at most this many retained non-terminal
         *  tool-call rows through the message-context endpoint (newest
         *  first). Live calls are a handful; the bound keeps a pathological
         *  window from fanning out requests. */
        const val GAP_ROW_REFRESH_LIMIT = 20
    }

    private fun buildLiveStreamWindowMessage(
        streamId: String,
        kind: String,
        text: String,
        createdAt: Long,
        live: Boolean,
    ): WindowMessage {
        val data = buildJsonObject {
            put("type", if (kind == "text") "message" else "reasoning")
            put("id", streamId)
            put("message", text)
            if (kind == "text") put("streamSnapshot", true)
            if (live) put("live", true)
        }
        val content = buildJsonObject {
            put("role", "agent")
            put(
                "content",
                buildJsonObject {
                    put("type", AGENT_MESSAGE_PAYLOAD_TYPE)
                    put("data", data)
                },
            )
            put("meta", buildJsonObject { put("sentFrom", "cli") })
        }
        return DecryptedMessage(
            id = "$LIVE_STREAM_ID_PREFIX$streamId",
            seq = null,
            localId = null,
            content = content,
            createdAt = createdAt,
        ).asWindowMessage()
    }

    /**
     * Extracts the stream id of a settled agent text/reasoning row so an
     * incoming settled `message-received` atomically supersedes any ephemeral
     * `live-stream:<streamId>` row assembled from `stream-delta` frames.
     */
    private fun extractSettledStreamId(message: WindowMessage): String? {
        if (message.id.startsWith(LIVE_STREAM_ID_PREFIX)) return null
        val envelope = message.wire.content as? JsonObject ?: return null
        if ((envelope["role"] as? JsonPrimitive)?.contentOrNull != "agent") return null
        val payload = envelope["content"] as? JsonObject ?: return null
        if ((payload["type"] as? JsonPrimitive)?.contentOrNull != AGENT_MESSAGE_PAYLOAD_TYPE) return null
        val data = payload["data"] as? JsonObject ?: return null
        val dataType = (data["type"] as? JsonPrimitive)?.contentOrNull
        if (dataType != "message" && dataType != "reasoning") return null
        if (data["live"] == JsonPrimitive(true)) return null
        return (data["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    }

    /** A cached tool-call row that can still be enriched in place: its
     *  payload is a live `tool-call` whose merged status has not reached a
     *  terminal tier. Terminal rows are done; unknown or missing status
     *  reads as pending. */
    private fun isNonTerminalToolCallRow(message: WindowMessage): Boolean {
        val envelope = message.wire.content as? JsonObject ?: return false
        if ((envelope["role"] as? JsonPrimitive)?.contentOrNull != "agent") return false
        val payload = envelope["content"] as? JsonObject ?: return false
        if ((payload["type"] as? JsonPrimitive)?.contentOrNull != AGENT_MESSAGE_PAYLOAD_TYPE) return false
        val data = payload["data"] as? JsonObject ?: return false
        if ((data["type"] as? JsonPrimitive)?.contentOrNull != "tool-call") return false
        val status = (data["status"] as? JsonPrimitive)?.contentOrNull
        return status != "completed" && status != "failed"
    }
}
